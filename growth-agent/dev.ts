/**
 * Local run helper — not a build entry, never deployed:
 *   npm run dev                      # full cron run (file storage under state/)
 *   npm run dev -- ingest           # only the analytics ingest
 *   npm run dev -- publish          # only publish approved due drafts
 *   npm run dev -- plan             # only the deterministic Monday planner
 *   npm run dev -- loop             # only the Monday LLM loop (SPENDS REAL MONEY)
 *   npm run dev -- diagnose         # read-only state + recent logs
 *   npm run dev:live -- <task>      # same against real S3 (needs SCW_* in .env)
 *
 * WARNING: the `loop` task (and a full run on a Monday) spends REAL MONEY on Base mainnet,
 * bounded by the 0.25 per-run spend cap; the first paid call also escrows a one-time 0.50
 * deposit. Needs GROWTH_AGENT_BUYER_PRIVATE_KEY in .env (the dedicated growth buyer wallet,
 * funded with >= 0.50 EURe on Base — USDC works as fallback). All other tasks are free.
 */
import "dotenv/config";
import { runGrowthLoop } from "./agent.js";
import { diagnose } from "./diagnose.js";
import { handle } from "./growth.js";
import { contentPlanSchema, strategySchema } from "./models.js";
import { ingestAnalytics, platformClientsFromEnv } from "./nodes/ingest.js";
import { planNode } from "./nodes/plan.js";
import { publishApprovedDrafts } from "./nodes/publish.js";
import { loadModel, rootStore, stateStore, KEYS } from "./store.js";

const task = process.argv[2];

async function clients() {
  return platformClientsFromEnv();
}

switch (task) {
  case undefined: {
    const result = await handle({}, {});
    console.log(`growth-agent local run: HTTP ${result.statusCode}`);
    console.log(result.body);
    process.exit(result.statusCode === 200 ? 0 : 1);
    break;
  }
  case "ingest": {
    const ok = await ingestAnalytics({ stateStore, rootStore, ...(await clients()), now: new Date() });
    console.log(`ingest ${ok ? "ok" : "failed"}`);
    process.exit(ok ? 0 : 1);
    break;
  }
  case "publish": {
    const published = await publishApprovedDrafts({ stateStore, ...(await clients()), now: new Date() });
    console.log(`published: ${JSON.stringify(published)}`);
    break;
  }
  case "plan": {
    const res = await planNode({ stateStore, now: new Date() });
    console.log(`plan_created: ${res.planCreated}`);
    break;
  }
  case "loop": {
    const privateKey = process.env.GROWTH_AGENT_BUYER_PRIVATE_KEY;
    if (!privateKey) {
      console.error("missing GROWTH_AGENT_BUYER_PRIVATE_KEY in .env — the loop is the paid part");
      process.exit(1);
    }
    console.warn("WARNING: the loop spends real money (0.25/run cap, 0.50 escrow on first call)");
    const plan = await loadModel(stateStore, KEYS.plan, contentPlanSchema, { items: [], diagnostics: {} });
    const strategy = await loadModel(stateStore, KEYS.strategy, strategySchema, {
      content_pillars: [],
      channels: [],
      tone: "",
      target_audience: "",
      website_url: "",
    });
    const res = await runGrowthLoop({ stateStore, rootStore, privateKey, plan, strategy, now: new Date() });
    console.log(
      `loop ${res.status}${res.status === "incomplete" ? ` (${res.stoppedAt})` : ""} — ${res.drafts.length} drafts, spend ${res.spend.toFixed(4)} ${res.token} (${res.paidCalls} paid calls)`,
    );
    console.log(`narrative: ${res.answer.narrative}`);
    break;
  }
  case "diagnose": {
    console.log(await diagnose(stateStore));
    break;
  }
  default: {
    console.error(
      `unknown task "${task}" — expected: ingest | publish | plan | loop | diagnose (or none for a full run)`,
    );
    process.exit(1);
  }
}
