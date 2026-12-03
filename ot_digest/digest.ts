/**
 * The digest run: the agent loop (agent.ts) over the paid sellers, merged into the store and
 * written as S3 artifacts (store + per-run digest object + rendered markdown).
 *
 * Cron-only handler (Scaleway schedule event) — there is deliberately no HTTP endpoint, so no
 * CORS headers (same as analytics' rollup). Single writer, so plain PUTs: no compare-and-swap
 * needed (analytics needs CAS because many beacon clients write concurrently; this runs alone
 * every two weeks).
 *
 * Every run ends in an artifact: a run stopped by the spend cap or the hop budget is
 * `status: "incomplete"` with the stop reason recorded — the cron never silently produces
 * nothing. Only a hard failure (no buyer key, seller down, unparseable final answer) throws,
 * which the handler turns into a 500 with the error logged.
 */
import type { AgentTool } from "@fretchen/notes";
import {
  MAX_FINDINGS,
  TOOL_RESULT_CHARS,
  WINDOW_DAYS,
  markListingUrls,
  runAgent,
  type AssistantMsg,
  type ChatMessage,
  type ToolCall,
} from "./agent.js";
import { createBuyer, SpendLedger, type Buyer } from "./buyer.js";
import {
  defaultStore,
  DIGEST_MD_PUT_OPTS,
  DIGEST_PUT_OPTS,
  digestJsonKey,
  digestMdKey,
  loadStore,
  mergeFindings,
  STORE_KEY,
  STORE_PUT_OPTS,
  type DigestArtifact,
  type KeyValueStore,
  type OtStore,
} from "./store.js";

const LLM_SELLER = "https://llm-agent.fretchen.eu"; // POST / — Mistral chat completions, metered per request
const WEB_SELLER = "https://web-agent.fretchen.eu"; // GET /search?q=…, GET /fetch?url=… — flat $0.01/call
const MODEL = "mistral-large-latest";

/** Renders the run as the public markdown digest (ot/digests/<runAt>.md). */
export function renderMarkdown(artifact: DigestArtifact): string {
  const day = artifact.runAt.slice(0, 10);
  return [
    `# PV Inverter Security Digest ${day}${artifact.status === "incomplete" ? ` (incomplete: ${artifact.stoppedAt})` : ""}`,
    ``,
    artifact.narrative,
    ``,
    ...artifact.findings.map(
      (f) =>
        `- **${f.title}** — ${f.source} ([link](${f.url}), ${f.date}) — class: \`${f.weakness}\`, fleet/blackout scenario: ${f.fleetScenario}${f.urlIsListing ? " — citation is a listing page, not the exact entry" : ""}\n  ${f.summary}`,
    ),
    ``,
  ].join("\n");
}

export interface RunDigestOpts {
  /** Required unless a buyer is injected (tests, dev). */
  privateKey?: string;
  buyer?: Buyer;
  store?: KeyValueStore;
  now?: Date;
}

export interface RunDigestResult {
  artifact: DigestArtifact;
  store: OtStore;
  added: number;
}

export async function runDigest(prev: OtStore, opts: RunDigestOpts): Promise<RunDigestResult> {
  const now = opts.now ?? new Date();
  const runAt = now.toISOString();
  const store = opts.store ?? defaultStore;
  if (!opts.buyer && !opts.privateKey) {
    throw new Error("runDigest needs a privateKey or an injected buyer");
  }
  const buyer = opts.buyer ?? (await createBuyer({ privateKey: opts.privateKey!, store }));
  const ledger = new SpendLedger(buyer.storage, buyer.token);

  // One paid chat hop, retried once on the twin's 40 s timeout: the bunny edge kills requests at
  // ~59 s, so the twin races the upstream completion at 40 s and answers this 500 with the lock
  // released and NOTHING SETTLED (llm_routes.ts) — a timed-out hop is free, a retry is safe.
  // tools === undefined omits the key entirely — tools: [] is NOT "no tools".
  const chat = async (messages: ChatMessage[], tools: AgentTool[] | undefined): Promise<AssistantMsg> => {
    for (let attempt = 1; ; attempt++) {
      const body = tools ? { model: MODEL, messages, tools } : { model: MODEL, messages };
      const res = await buyer.fetchWithPayment(LLM_SELLER, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      ledger.record("llm hop", res);
      if (!res.ok) {
        const text = (await res.text()).slice(0, 400);
        if (res.status === 500 && text.includes("40 s bound") && attempt < 2) {
          console.log("llm hop hit the twin's 40 s bound (settled nothing, free) — retrying once");
          continue;
        }
        if (res.status === 402 && text.includes("cumulative_exceeds_balance")) {
          throw new Error(
            `llm seller 402 cumulative_exceeds_balance: the channel record claims escrow the chain does not have — fund the buyer wallet (>= 0.50 EURe — or USDC — on Base) or reset the channel records. ${text.slice(0, 120)}`,
          );
        }
        throw new Error(`llm seller HTTP ${res.status}: ${text}`);
      }
      const parsed = (await res.json()) as { choices?: { message?: AssistantMsg }[] };
      const msg = parsed?.choices?.[0]?.message;
      if (!msg) {
        throw new Error("no choices[0].message in llm response: " + JSON.stringify(parsed).slice(0, 300));
      }
      return msg;
    }
  };

  // Executes one paid search/fetch call against the web seller and truncates before replaying:
  // tool results are input tokens on every later hop, and the seller caps the messages array
  // (MAX_MESSAGES_BYTES) and the tools array (MAX_TOOLS_BYTES).
  const execPaid = async (tc: ToolCall): Promise<string> => {
    const args = JSON.parse(tc.function.arguments) as { q?: string; url?: string };
    let res: Response;
    let kind: string;
    if (tc.function.name === "search_web") {
      kind = `search_web "${(args.q ?? "").slice(0, 60)}"`;
      res = await buyer.fetchWithPayment(`${WEB_SELLER}/search?q=${encodeURIComponent(args.q ?? "")}`);
    } else if (tc.function.name === "fetch_url") {
      kind = `fetch_url ${(args.url ?? "").slice(0, 80)}`;
      res = await buyer.fetchWithPayment(`${WEB_SELLER}/fetch?url=${encodeURIComponent(args.url ?? "")}`);
    } else {
      return JSON.stringify({ error: `unknown tool ${tc.function.name}` });
    }
    ledger.record(kind, res);
    if (!res.ok) {
      return JSON.stringify({ error: `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}` });
    }
    const body: unknown = await res.json();
    return (JSON.stringify(body) ?? "").slice(0, TOOL_RESULT_CHARS);
  };

  console.log(`ot-digest run ${runAt} | buyer ${buyer.address} | ${buyer.token.symbol}`);
  const run = await runAgent({ chat, execPaid, spendCapped: () => ledger.spendCapped(), today: runAt.slice(0, 10) });

  const digest = run.digest;
  if (typeof digest.narrative !== "string" || !Array.isArray(digest.findings)) {
    throw new Error("final JSON has wrong shape: " + JSON.stringify(digest).slice(0, 300));
  }
  for (const f of digest.findings) {
    if (!f.title || !f.url || !f.date || !f.weakness) {
      throw new Error("finding missing fields: " + JSON.stringify(f).slice(0, 200));
    }
  }
  // Cap defensively too — the prompt bounds the model, this bounds the artifact.
  const findings = digest.findings.slice(0, MAX_FINDINGS);
  const listingCount = markListingUrls(findings);
  if (listingCount > 0) {
    console.log(
      `citation warning: ${listingCount} finding(s) cite a listing page, not the exact entry (marked urlIsListing)`,
    );
  }

  const artifact: DigestArtifact = {
    runAt,
    windowDays: WINDOW_DAYS,
    status: run.status,
    stoppedAt: run.stoppedAt,
    spend: ledger.runSpend(),
    token: buyer.token.symbol,
    paidCalls: ledger.paidCalls,
    narrative: digest.narrative,
    findings,
    notes: run.notes,
  };
  const { next, added } = mergeFindings(prev, findings, runAt);

  await store.put(STORE_KEY, JSON.stringify(next, null, 2) + "\n", STORE_PUT_OPTS);
  await store.put(digestJsonKey(runAt), JSON.stringify(artifact, null, 2) + "\n", DIGEST_PUT_OPTS);
  await store.put(digestMdKey(runAt), renderMarkdown(artifact), DIGEST_MD_PUT_OPTS);

  return { artifact, store: next, added: added.length };
}

export async function handle(
  _event: unknown,
  _context: unknown,
): Promise<{ statusCode: number; headers: Record<string, string>; body: string }> {
  const headers = { "Content-Type": "application/json" };
  try {
    const privateKey = process.env.OT_DIGEST_BUYER_PRIVATE_KEY;
    if (!privateKey) {
      throw new Error("missing OT_DIGEST_BUYER_PRIVATE_KEY (Scaleway secret)");
    }
    const prev = await loadStore(defaultStore);
    const { artifact, added } = await runDigest(prev, { privateKey, store: defaultStore });
    console.log(
      "ot-digest complete",
      JSON.stringify({
        runAt: artifact.runAt,
        status: artifact.status,
        stoppedAt: artifact.stoppedAt,
        findings: artifact.findings.length,
        added,
        spend: artifact.spend,
        paidCalls: artifact.paidCalls,
      }),
    );
    return { statusCode: 200, headers, body: JSON.stringify(artifact) };
  } catch (err) {
    console.error("ot-digest failed", err);
    return { statusCode: 500, headers, body: JSON.stringify({ error: String(err) }) };
  }
}
