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
  TOOL_RESULT_CHARS,
  markListingUrls,
  runAgent,
  type AssistantMsg,
  type ChatMessage,
  type ToolCall,
} from "./agent.js";
import { otConfig, type DigestConfig } from "./digest-config.js";
import { createBuyer, SpendLedger, type Buyer, type PaidFetch } from "./buyer.js";
import {
  defaultStore,
  DIGEST_MD_PUT_OPTS,
  DIGEST_PUT_OPTS,
  extractCveIds,
  findingIds,
  loadStore,
  mergeFindings,
  storeKeys,
  STORE_PUT_OPTS,
  type DigestArtifact,
  type DigestFinding,
  type KeyValueStore,
  type OtLatest,
  type OtStore,
} from "./store.js";

const LLM_SELLER = "https://llm-agent.fretchen.eu"; // POST / — Mistral chat completions, metered per request
/** Backoff between channel-busy retries: a seller-side claim holds the lock for seconds. */
const CHANNEL_BUSY_WAITS_MS = [2000, 4000, 8000];
const WEB_SELLER = "https://web-agent.fretchen.eu"; // GET /search?q=…, GET /fetch?url=… — flat $0.005/call
const MODEL = "mistral-large-latest";

/** Renders the run as the public markdown digest (<prefix>/digests/<runAt>.md). Plain labels only —
 *  the raw schema fields (class, fleet/blackout, CNA parentheticals) are for machines, not readers.
 *  The title carries the reporting window's end (asOf), not the physical run time — a re-run
 *  of an old window re-renders that window, not today. */
export function renderMarkdown(artifact: DigestArtifact, config: DigestConfig): string {
  const day = artifact.asOf;
  return [
    `# ${config.title} ${day}${artifact.status === "incomplete" ? ` (incomplete: ${artifact.stoppedAt})` : ""}`,
    ``,
    artifact.narrative,
    ``,
    ...artifact.findings.map((f) => {
      // Source without parentheticals: "NVD (CNA: DIVD)" -> "NVD".
      const source = f.source
        .replace(/\s*\([^)]*\)/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      const tags = [
        ...(config.extraTags?.(f) ?? []),
        config.weaknessLabels[f.weakness] ?? f.weakness,
        f.severity ? `severity: ${f.severity}` : null,
        f.fleetScenario === true
          ? "fleet-scale risk possible: yes"
          : f.fleetScenario === "unclear"
            ? "fleet-scale risk possible: unclear"
            : null,
        f.exploited === "yes" ? "actively exploited" : null,
      ]
        .filter(Boolean)
        .join(", ");
      const lines = [
        `- **${f.title}** — ${source} ([link](${f.url}), ${f.date}) — ${tags}${f.urlIsListing ? " — citation is a listing page, not the exact entry" : ""}`,
        `  ${f.summary}`,
      ];
      if (f.impact) {
        lines.push(`  Impact: ${f.impact}`);
      }
      return lines.join("\n");
    }),
    ``,
  ].join("\n");
}

export interface RunDigestOpts {
  /** Required unless a buyer is injected (tests, dev). */
  privateKey?: string;
  buyer?: Buyer;
  store?: KeyValueStore;
  now?: Date;
  /** The reporting window's end date (YYYY-MM-DD) — the digest reports the window ending
   *  here, no matter when the run physically executes. Default: today. Pass an older date to
   *  re-run a past window (e.g. after a prompt improvement) without shifting it. */
  asOf?: string;
}

export interface RunDigestResult {
  artifact: DigestArtifact;
  store: OtStore;
  added: number;
  updated: number;
}

/** Renders the catalog's recent entities as the prompt's "already in the catalog" context:
 *  one line per finding (ids — vendor, product, publication date). 30 days by publication
 *  date cover the window overlap plus one re-run; capped at 50 lines to bound the system
 *  prompt. Id-less findings (research reports) key on their url. */
export function knownCatalog(prev: OtStore, asOf: string): string {
  const cutoff = new Date(Date.parse(asOf) - 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const lines = prev.findings
    .filter((f) => f.date >= cutoff)
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 50)
    .map((f) => {
      const ids = findingIds(f);
      const key = ids.length > 0 ? ids.join(", ") : f.url;
      return `- ${key} — ${f.vendor ?? "unknown vendor"}, ${f.product ?? "unknown product"}, published ${f.date}`;
    });
  return lines.length > 0 ? lines.join("\n") : "nothing yet";
}

/**
 * The report_finding gate: one call, one finding — the generic shape plus the digest's sector
 * rules. Run at tool time (invalid calls are fed back to the model with the reason) and again
 * over the accumulated findings at run end — belt and braces, but a finding that still fails
 * at run end is DROPPED with a warning instead of throwing: one bad finding must not cost the
 * run's whole research. Exported so the smoke script (scripts/smoke-report.mts) validates
 * exactly like a real run.
 */
export function makeFindingValidator(config: DigestConfig): (args: unknown) => DigestFinding {
  return (args: unknown): DigestFinding => {
    const f = args as DigestFinding;
    if (!f.title || !f.url || !f.date || !f.weakness || !f.summary) {
      throw new Error("finding is missing required field(s): title, url, date, weakness, summary");
    }
    // The finding url is published (catalog, markdown artifact, website link) — model output
    // shaped by fetched web content, so only real web links may pass: a javascript:-style href
    // would be stored XSS in every artifact reader the website's own isHttpUrl gate does not
    // cover. The prompt and the tool schema already say https permalink; this enforces it.
    if (!/^https:\/\//.test(f.url)) {
      throw new Error(`finding url must be an https permalink, got: ${String(f.url).slice(0, 120)}`);
    }
    // The prompt contracts `true | false | "unclear"`, but models emit the strings "true"/"false"
    // — coerce here so the artifact honors its own type (a 2026-12-03 run stored "true").
    if (f.fleetScenario === ("true" as unknown)) {
      f.fleetScenario = true;
    } else if (f.fleetScenario === ("false" as unknown)) {
      f.fleetScenario = false;
    }
    config.validateFinding(f);
    return f;
  };
}

export async function runDigest(prev: OtStore, opts: RunDigestOpts, config: DigestConfig): Promise<RunDigestResult> {
  const now = opts.now ?? new Date();
  const runAt = now.toISOString();
  const asOf = opts.asOf ?? runAt.slice(0, 10);
  const keys = storeKeys(config.id);
  const store = opts.store ?? defaultStore;
  if (!opts.buyer && !opts.privateKey) {
    throw new Error("runDigest needs a privateKey or an injected buyer");
  }
  const buyer = opts.buyer ?? (await createBuyer({ privateKey: opts.privateKey!, store }));
  const ledger = new SpendLedger(buyer.storage, buyer.token);

  // Self-healing channel recovery. A 402 cumulative_exceeds_balance means the persisted
  // channel record over-claims escrow: seller-side sweeps claim vouchers and refund the
  // leftover escrow on-chain, and the client record never sees that. The record then blocks
  // every new voucher (maxClaimable > on-chain balance) while the client believes it has
  // enough and never re-deposits. Reset the records once and retry — the SDK re-deposits
  // (deposit floor 0.50, wallet-funded) and the corrective-402 flow re-syncs the true
  // cumulative. Harmless with the seller-reported ledger: the corrective jump no longer
  // counts as run spend. A second failure with the same error reaches the caller's existing
  // "fund the buyer wallet" message, which is then honest.
  let channelResetDone = false;
  const fetchWithPayment: PaidFetch = async (input, init) => {
    // Transient 402 channel_busy: a seller-side claim (the llmx402cron sweep) holds the
    // channel lock for a few seconds. A rejected 402 settles nothing, so retries are free —
    // without them one overlapping claim sweep kills the whole run (observed 2026-12-11).
    for (let busy = 0; ;) {
      const res = await buyer.fetchWithPayment(input, init);
      const body402 = res.status === 402 ? await res.clone().text() : "";
      if (body402.includes("channel_busy") && busy < CHANNEL_BUSY_WAITS_MS.length) {
        const waitMs = CHANNEL_BUSY_WAITS_MS[busy];
        busy++;
        console.log(
          `402 channel_busy (a seller-side claim holds the lock, nothing settled) — retrying in ${waitMs}ms (${busy}/${CHANNEL_BUSY_WAITS_MS.length})`,
        );
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }
      if (body402.includes("cumulative_exceeds_balance") && !channelResetDone) {
        channelResetDone = true;
        console.warn(
          "402 cumulative_exceeds_balance: channel record over-claims escrow (seller-side claim/refund invisible locally) — resetting channel records, retrying once",
        );
        await buyer.storage.reset();
        await buyer.storage.hydrate();
        continue;
      }
      return res;
    }
  };

  // One paid chat hop, retried once on the twin's 40 s timeout: the bunny edge kills requests at
  // ~59 s, so the twin races the upstream completion at 40 s and answers this 500 with the lock
  // released and NOTHING SETTLED (llm_routes.ts) — a timed-out hop is free, a retry is safe.
  // tools === undefined omits the key entirely — tools: [] is NOT "no tools".
  const chat = async (messages: ChatMessage[], tools: AgentTool[] | undefined): Promise<AssistantMsg> => {
    for (let attempt = 1; ; attempt++) {
      const body = tools ? { model: MODEL, messages, tools } : { model: MODEL, messages };
      const res = await fetchWithPayment(LLM_SELLER, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      ledger.record("llm hop", res);
      if (!res.ok) {
        const text = (await res.text()).slice(0, 400);
        // Any 5xx from the llm seller settles nothing — settlement happens only after a
        // completed answer; the twin's 40 s bound and upstream errors ("Could not reach
        // Mistral: 520") both release the channel lock without charging — so one free retry
        // per hop is safe for all of them, not just the 40 s bound.
        if (res.status >= 500 && attempt < 2) {
          console.log(
            `llm hop failed with HTTP ${res.status} (settled nothing, free) — retrying once: ${text.slice(0, 120)}`,
          );
          continue;
        }
        if (res.status === 402 && text.includes("cumulative_exceeds_balance")) {
          throw new Error(
            `llm seller 402 cumulative_exceeds_balance: the channel record claims escrow the chain does not have — fund the buyer wallet (>= 0.50 EURe — or USDC — on Base) or reset the channel records. ${text.slice(0, 120)}`,
          );
        }
        if (res.status === 402 && text.includes("channel_busy")) {
          throw new Error(
            `llm seller 402 channel_busy persists after ${CHANNEL_BUSY_WAITS_MS.length} retries — a seller-side claim keeps holding the channel lock; retry the run in a minute. ${text.slice(0, 120)}`,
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
    // A malformed call must answer as a tool result, never crash the run with no artifact.
    let args: { q?: string; url?: string };
    try {
      args = JSON.parse(tc.function.arguments) as { q?: string; url?: string };
    } catch (err) {
      return JSON.stringify({ error: `malformed arguments: ${String((err as Error).message).slice(0, 120)}` });
    }
    let res: Response;
    let kind: string;
    if (tc.function.name === "search_web") {
      kind = `search_web "${(args.q ?? "").slice(0, 60)}"`;
      res = await fetchWithPayment(`${WEB_SELLER}/search?q=${encodeURIComponent(args.q ?? "")}`);
    } else if (tc.function.name === "fetch_url") {
      kind = `fetch_url ${(args.url ?? "").slice(0, 80)}`;
      res = await fetchWithPayment(`${WEB_SELLER}/fetch?url=${encodeURIComponent(args.url ?? "")}`);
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

  console.log(
    `${config.id}-digest run ${runAt} | window ending ${asOf} | buyer ${buyer.address} | ${buyer.token.symbol}`,
  );
  const validateFindingCall = makeFindingValidator(config);
  // WAL at store level: every accepted report_finding commit is merged into the catalog and
  // persisted IMMEDIATELY — a hard kill (function timeout, crash, Ctrl-C) must not lose a
  // committed finding, exactly as the model is told that reporting consolidates it. The
  // run-end merge below is then idempotent and only stamps the run's updatedAt.
  let catalog = prev;
  let addedTotal = 0;
  let updatedTotal = 0;
  const onFinding = async (f: DigestFinding): Promise<void> => {
    const ids = f.cveIds ?? extractCveIds(`${f.title} ${f.url}`);
    if (ids.length > 0) {
      f.cveIds = ids;
    }
    const res = mergeFindings(catalog, [f], runAt);
    catalog = res.next;
    if (res.added.length > 0) {
      addedTotal++;
    } else {
      updatedTotal++;
    }
    await store.put(keys.storeKey, JSON.stringify(catalog, null, 2) + "\n", STORE_PUT_OPTS);
  };
  const run = await runAgent({
    chat,
    execPaid,
    spendCapped: () => ledger.spendCapped(),
    today: asOf,
    systemPrompt: config.fillPrompt(asOf, knownCatalog(prev, asOf)),
    windowDays: config.windowDays,
    findingTool: config.findingTool,
    validateFindingCall,
    onFinding,
  });

  const digest = run.digest;
  if (typeof digest.narrative !== "string") {
    throw new Error("final JSON has wrong shape: " + JSON.stringify(digest).slice(0, 300));
  }
  // Every committed finding was validated and entity-stamped at commit time (the WAL persists
  // exactly that), so the run-end pass is a plain artifact build — no second validation round.
  const findings = run.findings;
  const listingCount = markListingUrls(findings, config.listingUrls);
  if (listingCount > 0) {
    console.log(
      `citation warning: ${listingCount} finding(s) cite a listing page, not the exact entry (marked urlIsListing)`,
    );
  }

  const artifact: DigestArtifact = {
    runAt,
    asOf,
    windowDays: config.windowDays,
    status: run.status,
    stoppedAt: run.stoppedAt,
    spend: ledger.runSpend(),
    token: buyer.token.symbol,
    paidCalls: ledger.paidCalls,
    narrative: digest.narrative,
    findings,
    notes: run.notes,
  };
  // Belt-and-braces pass over the accumulated findings (drop invalid with a warning), then the
  // run-end merge — the catalog already contains every commit (WAL), so this is idempotent and
  // stamps the run's updatedAt. A finding dropped here stays in the catalog (accepted at commit
  // time) but is not listed in this run's artifact.
  const { next } = mergeFindings(catalog, findings, runAt);

  await store.put(keys.storeKey, JSON.stringify(next, null, 2) + "\n", STORE_PUT_OPTS);
  await store.put(keys.digestJsonKey(runAt), JSON.stringify(artifact, null, 2) + "\n", DIGEST_PUT_OPTS);
  await store.put(keys.digestMdKey(runAt), renderMarkdown(artifact, config), DIGEST_MD_PUT_OPTS);
  // Reader entry point: the newest run's summary without bucket listing.
  const latest: OtLatest = {
    runAt,
    status: artifact.status,
    stoppedAt: artifact.stoppedAt,
    narrative: artifact.narrative,
    digestJson: keys.digestJsonKey(runAt),
    digestMd: keys.digestMdKey(runAt),
  };
  await store.put(keys.latestKey, JSON.stringify(latest, null, 2) + "\n", STORE_PUT_OPTS);

  return { artifact, store: next, added: addedTotal, updated: updatedTotal };
}

/**
 * The cron handler shared by every digest entry (digest.ts exports it as `handle` for the
 * OT function, fi.ts re-exports it for the FI function) — same secrets (one shared buyer
 * wallet), same 500-with-logged-error failure shape, config selects the digest.
 */
export async function cronHandle(
  config: DigestConfig,
  _event: unknown,
  _context: unknown,
): Promise<{ statusCode: number; headers: Record<string, string>; body: string }> {
  const headers = { "Content-Type": "application/json" };
  try {
    const privateKey = process.env.OT_DIGEST_BUYER_PRIVATE_KEY;
    if (!privateKey) {
      throw new Error("missing OT_DIGEST_BUYER_PRIVATE_KEY (Scaleway secret)");
    }
    const prev = await loadStore(defaultStore, storeKeys(config.id).storeKey);
    const { artifact, added, updated } = await runDigest(prev, { privateKey, store: defaultStore }, config);
    console.log(
      `${config.id}-digest complete`,
      JSON.stringify({
        runAt: artifact.runAt,
        asOf: artifact.asOf,
        status: artifact.status,
        stoppedAt: artifact.stoppedAt,
        findings: artifact.findings.length,
        added,
        updated,
        spend: artifact.spend,
        paidCalls: artifact.paidCalls,
      }),
    );
    return { statusCode: 200, headers, body: JSON.stringify(artifact) };
  } catch (err) {
    console.error(`${config.id}-digest failed`, err);
    return { statusCode: 500, headers, body: JSON.stringify({ error: String(err) }) };
  }
}

/** The OT function's cron handler (serverless.yml: functions.otdigest). */
export const handle = (event: unknown, context: unknown) => cronHandle(otConfig, event, context);
