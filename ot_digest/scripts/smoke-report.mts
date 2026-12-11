/**
 * Smoke test for the report_finding commit path — ONE paid LLM hop (~0.01), real seller, real
 * model, real channel. Proves end to end that the mechanism works in practice at all:
 * the tool schema is accepted by the seller, the model emits a report_finding call, the args
 * parse, and the digest's own validator (makeFindingValidator, shared with runDigest) accepts
 * the finding. Writes nothing to S3 — the channel context lands in the local state/ (file
 * storage), so the next real run reuses the open channel.
 *
 *   npm run smoke                  # OT config, validate only
 *   npm run smoke -- fi            # FI config, validate only
 *   npm run smoke -- ot --write    # also PERSIST the finding into the catalog (local file
 *                                  # storage only — never the real public bucket)
 *
 * WARNING: spends REAL MONEY (one metered hop, ~0.01 EURe/USDC). Needs
 * OT_DIGEST_BUYER_PRIVATE_KEY in .env. Local helper — not a tsdown entry, not deployed.
 */
import "dotenv/config";
import { createBuyer, SpendLedger, SPEND_CAP } from "../buyer.js";
import { defaultStore, extractCveIds, loadStore, mergeFindings, storeKeys, STORE_PUT_OPTS } from "../store.js";
import { fiConfig, otConfig, type DigestConfig, type FiFinding } from "../digest-config.js";
import { makeFindingValidator } from "../digest.js";
import type { DigestFinding } from "../store.js";
import type { AssistantMsg } from "../agent.js";

const LLM_SELLER = "https://llm-agent.fretchen.eu";
const MODEL = "mistral-large-latest";

const write = process.argv.includes("--write");
const id = process.argv.slice(2).filter((a) => a !== "--write")[0] ?? "ot";
const config: DigestConfig = id === "fi" ? fiConfig : otConfig;
if (write && process.env.OT_STORAGE !== "file") {
  console.error(
    "--write is only allowed with OT_STORAGE=file (local state/) — a synthetic smoke finding must never reach the public bucket",
  );
  process.exit(1);
}
const privateKey = process.env.OT_DIGEST_BUYER_PRIVATE_KEY;
if (!privateKey) {
  console.error("missing OT_DIGEST_BUYER_PRIVATE_KEY in .env");
  process.exit(1);
}

/** A fully valid finding for the chosen digest (fi adds its enum fields). */
function smokeFinding(): Record<string, unknown> {
  const base: Record<string, unknown> = {
    title: "SMOKE TEST (synthetic) CVE-2026-000001: smoke-test finding",
    vendor: "SmokeVendor",
    product: "SmokeProduct 1.0",
    severity: "minor",
    source: "smoke-test",
    url: "https://example.org/CVE-2026-000001",
    date: "2026-12-11",
    weakness: "identity",
    fleetScenario: "unclear",
    exploited: "no",
    summary: "A synthetic finding used only to smoke-test the report_finding path.",
  };
  if (config.id === "fi") {
    Object.assign(base, {
      layer: "vendor-report",
      region: "global",
      institutionType: "multiple",
      evidenceQuality: "verified-advisory",
      systemicScenario: "none",
      portfolioRelevance: "None — synthetic smoke-test finding.",
    } satisfies Partial<FiFinding>);
  }
  return base;
}

const buyer = await createBuyer({ privateKey, store: defaultStore });
const ledger = new SpendLedger(buyer.storage, buyer.token, SPEND_CAP);
console.log(`smoke (${config.id}) | buyer ${buyer.address} | paying in ${buyer.token.symbol}`);

const messages = [
  {
    role: "system" as const,
    content:
      "You are a digest agent. Your only job right now: report findings with the report_finding tool. Do not search, do not answer in prose.",
  },
  {
    role: "user" as const,
    content: `Report exactly this one finding with report_finding, filling every field of the tool schema: ${JSON.stringify(smokeFinding())}`,
  },
];

// one metered hop; 5xx settles nothing, so one free retry (same rule as digest.ts chat)
let res: Response = await buyer.fetchWithPayment(LLM_SELLER, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: MODEL, messages, tools: [config.findingTool] }),
});
ledger.record("smoke llm hop", res);
if (!res.ok && res.status >= 500) {
  console.log(`smoke hop HTTP ${res.status} (settled nothing, free) — retrying once`);
  res = await buyer.fetchWithPayment(LLM_SELLER, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODEL, messages, tools: [config.findingTool] }),
  });
  ledger.record("smoke llm hop", res);
}
if (!res.ok) {
  console.error(`FAIL: seller HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  process.exit(1);
}

const parsed = (await res.json()) as { choices?: { message?: AssistantMsg }[] };
const msg = parsed?.choices?.[0]?.message;
const tc = msg?.tool_calls?.find((c) => c.function.name === "report_finding");
if (!tc) {
  console.error(`FAIL: the model did not call report_finding. message: ${JSON.stringify(msg).slice(0, 400)}`);
  process.exit(1);
}

let finding: DigestFinding;
try {
  finding = makeFindingValidator(config)(JSON.parse(tc.function.arguments));
} catch (err) {
  console.error(`FAIL: report_finding args rejected by the digest validator: ${String((err as Error).message)}`);
  console.error(`args were: ${tc.function.arguments.slice(0, 400)}`);
  process.exit(1);
}

console.log(
  `PASS: report_finding call accepted and validated — "${finding.title}" (${finding.vendor}/${finding.product})`,
);
console.log(`spend: ${ledger.runSpend().toFixed(4)} ${buyer.token.symbol} (${ledger.paidCalls} paid call)`);

if (write) {
  // stamp the entity key like a real run, then merge into the catalog — the store grows
  // unboundedly by design, and this run is local-only, so the synthetic card is harmless here
  const ids = finding.cveIds ?? extractCveIds(`${finding.title} ${finding.url}`);
  if (ids.length > 0) {
    finding.cveIds = ids;
  }
  const keys = storeKeys(config.id);
  const prev = await loadStore(defaultStore, keys.storeKey);
  const { next, added, updated } = mergeFindings(prev, [finding], new Date().toISOString());
  await defaultStore.put(keys.storeKey, JSON.stringify(next, null, 2) + "\n", STORE_PUT_OPTS);
  console.log(
    `WROTE: ${added.length} added, ${updated.length} updated -> ${keys.storeKey} (${next.findings.length} findings in the catalog)`,
  );
}
