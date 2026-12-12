/**
 * The growth agent's cron handler (Scaleway schedule event, daily 08:00 UTC).
 *
 * Cron-only: deliberately no HTTP endpoint, so no CORS headers (same as ot_digest).
 *
 * Daily (no LLM spend): ingest analytics + publish approved drafts.
 * Mondays additionally: plan the week's promotions (deterministic) and run the x402 LLM loop
 * (insights + draft posts) — the only paid part, bounded by the 0.25/run spend cap.
 *
 * Every run writes logs/<YYYY-MM-DD>.json with status started/completed/crashed — the same
 * log contract as the former container handler, read by the diagnose tooling.
 */
import { runGrowthLoop } from "./agent.js";
import { ingestAnalytics, platformClientsFromEnv } from "./nodes/ingest.js";
import { planNode } from "./nodes/plan.js";
import { publishApprovedDrafts } from "./nodes/publish.js";
import { loadModel, rootStore, saveModel, stateStore, KEYS } from "./store.js";
import { contentPlanSchema, strategySchema, type Strategy } from "./models.js";
import { dayKey } from "./utils.js";
import type { BlueskyClient } from "./platforms/bluesky.js";
import type { MastodonClient } from "./platforms/mastodon.js";
import type { KeyValueStore } from "@fretchen/agent-kit";

export interface RunGrowthOpts {
  stateStore?: KeyValueStore;
  rootStore?: KeyValueStore;
  now?: Date;
  /** Platform clients — created from env when omitted; tests inject fakes (pass {} to skip). */
  clients?: { mastodon?: MastodonClient; bluesky?: BlueskyClient };
  /** The buyer key — read from env when omitted (Monday runs only). */
  privateKey?: string;
  rng?: () => number;
  fetchFn?: typeof fetch;
}

export interface GrowthRunResult {
  published: string[];
  analytics: boolean;
  insights: boolean;
  plan_created: boolean;
  drafts_created: number;
}

/** One full run: ingest + publish daily; plan + the LLM loop on Mondays. */
export async function runGrowth(opts: RunGrowthOpts = {}): Promise<GrowthRunResult> {
  const now = opts.now ?? new Date();
  const store = opts.stateStore ?? stateStore;
  const root = opts.rootStore ?? rootStore;
  const isMonday = now.getUTCDay() === 1;

  const clients = opts.clients ?? (await platformClientsFromEnv());

  const analytics = await ingestAnalytics({ stateStore: store, rootStore: root, ...clients, now });
  const published = await publishApprovedDrafts({ stateStore: store, ...clients, now });

  let planCreated = false;
  let insights = false;
  let draftsCreated = 0;

  if (isMonday) {
    const planRes = await planNode({ stateStore: store, now, rng: opts.rng, fetchFn: opts.fetchFn });
    planCreated = planRes.planCreated;
    try {
      const plan = await loadModel(store, KEYS.plan, contentPlanSchema, {
        items: [],
        diagnostics: {},
      });
      const strategy: Strategy = await loadModel(store, KEYS.strategy, strategySchema, {
        content_pillars: [],
        channels: [],
        tone: "",
        target_audience: "",
        website_url: "",
      });
      const loop = await runGrowthLoop({
        stateStore: store,
        rootStore: root,
        privateKey: opts.privateKey ?? process.env.GROWTH_AGENT_BUYER_PRIVATE_KEY,
        plan,
        strategy,
        now,
      });
      draftsCreated = loop.drafts.length;
      insights = true;
      console.log(
        `[growth] monday loop ${loop.status}${loop.status === "incomplete" ? ` (${loop.stoppedAt})` : ""} — ${loop.drafts.length} drafts, spend ${loop.spend.toFixed(4)} ${loop.token} (${loop.paidCalls} paid calls)`,
      );
    } catch (err) {
      // Best-effort like the former graph nodes: a failed Monday loop must not fail the run.
      console.error(`[growth] monday loop failed: ${String((err as Error).message).slice(0, 400)}`);
    }
  }

  return { published, analytics, insights, plan_created: planCreated, drafts_created: draftsCreated };
}

/** Writes a run-log object, never throwing (a logging failure must not mask the result). */
async function writeLog(store: KeyValueStore, key: string, entry: Record<string, unknown>): Promise<void> {
  try {
    await saveModel(store, key, entry);
  } catch (err) {
    console.error(`[growth] failed to write ${key}: ${String((err as Error).message).slice(0, 200)}`);
  }
}

export async function handle(
  _event: unknown,
  _context: unknown,
): Promise<{ statusCode: number; headers: Record<string, string>; body: string }> {
  const headers = { "Content-Type": "application/json" };
  const now = new Date();
  const logKey = KEYS.log(dayKey(now));
  await writeLog(stateStore, logKey, { timestamp: now.toISOString(), status: "started" });

  try {
    const result = await runGrowth({ now });
    await writeLog(stateStore, logKey, {
      timestamp: now.toISOString(),
      status: "completed",
      result,
    });
    console.log("[growth] cron finished", JSON.stringify(result));
    return { statusCode: 200, headers, body: JSON.stringify(result) };
  } catch (err) {
    console.error("[growth] cron crashed", err);
    await writeLog(stateStore, logKey, {
      timestamp: now.toISOString(),
      status: "crashed",
      error: String(err),
    });
    return { statusCode: 500, headers, body: JSON.stringify({ error: String(err) }) };
  }
}
