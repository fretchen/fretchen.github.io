/**
 * The digest run: the agent loop (agent.ts) over the paid sellers, merged into the store and
 * written as S3 artifacts (store + per-run digest object + rendered markdown).
 *
 * Cron-only handler (Scaleway schedule event) — there is deliberately no HTTP endpoint, so no
 * CORS headers (same as analytics' rollup). Single writer, so plain PUTs: no compare-and-swap
 * needed (analytics needs CAS because many beacon clients write concurrently; this runs alone
 * every two weeks).
 *
 * Every run ends in an artifact: a run stopped by the spend cap, the deadline or a seller-side
 * failure is `status: "incomplete"` with the stop reason recorded (the agent kit floors hard
 * seller errors mid-run; committed findings are WAL-persisted regardless) — the cron never
 * silently produces nothing. Only a setup failure (no buyer key, unreadable store) throws,
 * which the handler turns into a 500 with the error logged.
 */
import {
  feedbackFileHash,
  makeLlmChat,
  makeWebExec,
  postRunFeedback,
  publicObjectUrl,
  wrapSellerFetch,
} from "@fretchen/agent-kit";
import {
  base,
  createWalletClient,
  getRpcUrl,
  http,
  nonceManager,
  privateKeyToAccount,
  redactRpcUrl,
} from "@fretchen/chain-utils";
import type { AgentTool, Finding as NoteFinding } from "@fretchen/notes";
import { markListingUrls, onWrapUpFailure, runAgent, unparseableFloor } from "./agent.js";
import { otConfig, type DigestConfig } from "./digest-config.js";
import { createBuyer, NETWORK, SpendLedger, SPEND_CAP, type Buyer } from "./buyer.js";
import {
  defaultStore,
  DIGEST_MD_PUT_OPTS,
  DIGEST_PUT_OPTS,
  extractIds,
  findingIds,
  loadStore,
  mergeFindings,
  storeKeys,
  STORE_PUT_OPTS,
  type StoreKeys,
  type AdvisoryLevel,
  type DigestArtifact,
  type DigestFinding,
  type KeyValueStore,
  type OtLatest,
  type OtStore,
  ADVISORY_LEVELS,
} from "./store.js";

const LLM_SELLER = "https://llm-agent.fretchen.eu"; // POST / — Mistral chat completions, metered per request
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
  /** Store keys override — a deep-dive shares the digest's catalog (`storeKey`) but writes its
   *  artifacts and latest-pointer under its own prefix. Default: `storeKeys(config.id)`. */
  keys?: StoreKeys;
  /** Persistent memory binding (see @fretchen/agent-kit memory.ts): the tool rides every menu
   *  as a free tool, commits WAL, and `rendered` is injected into the system prompt's
   *  `${MEMORY}` placeholder. Absent = no memory, no `${MEMORY}` content. */
  memory?: MemoryBinding;
  /** Deep-dive seed candidates (CVE ids with dates) for the task message — only used when the
   *  config overrides `taskMessage`. */
  candidates?: string;
  /** Restrict the known-catalog prompt context to one vendor (deep-dives). */
  knownVendor?: string;
  /** Narrative-only rerun (`npm run renarrate`): skip the research phase entirely and
   *  formulate from a stored run's notes + committed findings (the kit's skipResearch).
   *  A renarrate re-presents a PAST window's research — the caller must pass that run's
   *  asOf/windowDays too (dev.ts does), or the fresh formulation gets stamped with the
   *  current date while presenting old findings (shipped as the mislabeled 2027-01-02
   *  FI publication). */
  narrateOnly?: { notes: NoteFinding[]; findings: DigestFinding[] };
  /** The reporting window's length in days. Default: the config's. A renarrate passes the
   *  source run's value so the re-publication keeps the window it actually covers. */
  windowDays?: number;
}

/** The memory wiring a run gets: the free tool plus its commit and its rendered prompt text. */
export interface MemoryBinding {
  tool: AgentTool;
  commit: (update: unknown) => Promise<unknown>;
  rendered: string;
}

/** Stop reasons whose final answer is a FLOOR — the kit's onWrapUpFailure/unparseable floors
 * carry an operator-facing error text as the narrative, not a dossier. A floored run never
 * publishes: the reader-facing latest.json (and the deep-dive index) keep the previous run's
 * state while the dated artifact still preserves this run's notes for forensics; re-run to
 * publish. Every other stop reason (done, spend-cap, deadline, renarrate, the legacy values)
 * carries a REAL final answer and publishes — a spend-cap run is a valid digest, not a failure. */
export const FLOOR_STOP_REASONS = ["wrap-up-failed", "wrap-up-timeout", "unparseable-answer"] as const;
export const isFlooredRun = (stoppedAt: string | undefined): boolean =>
  stoppedAt !== undefined && (FLOOR_STOP_REASONS as readonly string[]).includes(stoppedAt);

/** The advisoryReason's length guide (risky-bits-atlas DATA-CONTRACT.md): the abstract why of
 *  the level, ~160 chars. Warn-only at ingest — never sliced: a mid-word cut corrupts a public
 *  sentence, and the field is optional anyway. */
export const ADVISORY_REASON_MAX_CHARS = 160;

/** Jargon tokens never wanted on the one-line verdict fields (advisoryReason, levelReason) —
 *  the atlas audience is non-expert and the lines have no room to explain. The register rule
 *  plus glossary live in the prompts (fragments/plain-verdict.md); this is the warn-only net
 *  that makes drift visible in the run log. Deliberately without "CVE": citations are legal
 *  on levelReason (and advisoryReason bans them by rule, not by net). */
export const VERDICT_JARGON = /\b(rce|cvss|xss|sqli|idor|csrf|zero-day|in the wild)\b/gi;

/** Warn (never fail, never slice) when a verdict line carries jargon — published as-is. */
export function lintVerdictJargon(field: string, text: string | undefined): void {
  const hits = text?.match(VERDICT_JARGON) ?? [];
  if (hits.length > 0) {
    console.warn(
      `${field} carries technical jargon (${hits.join(", ")}) — the verdict lines are read by non-experts; published as-is`,
    );
  }
}

export interface RunDigestResult {
  artifact: DigestArtifact;
  store: OtStore;
  added: number;
  updated: number;
  /** The parsed final answer — the kit guarantees { narrative }; any optional keys the
   *  prompt's shape block asked for (the deep-dive's SL-C `level`, the digest's own
   *  `advisoryLevel`) ride along and are read via local casts. */
  answer: { narrative: string };
}

/** Renders the catalog's recent entities as the prompt's "already in the catalog" context:
 *  one line per finding (ids — vendor, product, publication date). 30 days by publication
 *  date cover the window overlap plus one re-run; capped at 50 lines to bound the system
 *  prompt. Id-less findings (research reports) key on their url. */
export function knownCatalog(prev: OtStore, asOf: string, vendor?: string): string {
  const cutoff = new Date(Date.parse(asOf) - 30 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const lines = prev.findings
    .filter((f) => f.date >= cutoff)
    .filter((f) => !vendor || (f.vendor ?? "").toLowerCase().includes(vendor.toLowerCase()))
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
    // Length caps on the free-text fields: they ride the public artifacts AND the next run's
    // ${KNOWN} prompt context, so an unbounded field is prompt bloat and a stored
    // prompt-injection surface at once (fetched web content shapes what the model writes).
    const caps: { field: keyof DigestFinding; cap: number }[] = [
      { field: "title", cap: 300 },
      { field: "summary", cap: 300 },
      { field: "product", cap: 120 },
      { field: "vendor", cap: 120 },
    ];
    for (const { field, cap } of caps) {
      const value = f[field];
      if (typeof value === "string" && value.length > cap) {
        throw new Error(
          `finding ${String(field)} is ${value.length} characters — cap is ${cap}; report the essentials, not the padding`,
        );
      }
    }
    config.validateFinding(f);
    // The report scope and the deep-dive vendor are stamped by the config, never trusted
    // from the model (a model-written vendor name would not match the dossier slug).
    f.scope = config.scope ?? "window";
    if (config.vendor) {
      f.vendor = config.vendor;
    }
    return f;
  };
}

export async function runDigest(prev: OtStore, opts: RunDigestOpts, config: DigestConfig): Promise<RunDigestResult> {
  const now = opts.now ?? new Date();
  const runAt = now.toISOString();
  const asOf = opts.asOf ?? runAt.slice(0, 10);
  const windowDays = opts.windowDays ?? config.windowDays;
  const keys = opts.keys ?? storeKeys(config.id);
  const store = opts.store ?? defaultStore;
  if (!opts.buyer && !opts.privateKey) {
    throw new Error("runDigest needs a privateKey or an injected buyer");
  }
  const buyer = opts.buyer ?? (await createBuyer({ privateKey: opts.privateKey!, store }));
  const ledger = new SpendLedger(buyer.storage, buyer.token, SPEND_CAP);

  // The sellers' client behavior — the 402 self-healing paid fetch (channel_busy backoff,
  // one-time stale-record reset) and the metered chat hop (one free 5xx retry, actionable
  // 402 messages) — lives in the agent kit, shared with every backend buyer
  // (@fretchen/agent-kit/src/sellers.ts; its sellers.test.ts pins these texts, and
  // test/digest.test.ts proves the run-level flow unchanged).
  const fetchWithPayment = wrapSellerFetch(buyer);
  const chat = makeLlmChat({ sellerUrl: LLM_SELLER, model: MODEL, fetchWithPayment, ledger });

  // Executes one paid search/fetch call against the web seller (the kit's web tools —
  // truncated before replaying: tool results are input tokens on every later hop, and the
  // seller caps the messages array (MAX_MESSAGES_BYTES) and the tools array (MAX_TOOLS_BYTES)),
  // recording the charge in the ledger.
  const webExec = makeWebExec({ fetchWithPayment, sellerUrl: WEB_SELLER, ledger });
  const memory = opts.memory;
  // Free tools ride execTool without the spend cap: update_memory commits the persistent
  // memory WAL-style; everything else is a paid web-seller call.
  const execTool = async (call: Parameters<typeof webExec>[0]): Promise<string> => {
    if (memory && call.function.name === memory.tool.function.name) {
      try {
        const args = JSON.parse(call.function.arguments) as { update?: unknown };
        const doc = (await memory.commit(args.update)) as { rounds?: number };
        return JSON.stringify({ status: "ok", rounds: doc?.rounds ?? 0 });
      } catch (err) {
        return JSON.stringify({ status: "invalid", reason: String((err as Error).message).slice(0, 300) });
      }
    }
    return webExec(call);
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
    const ids = f.cveIds ?? extractIds(`${f.title} ${f.url}`);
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
    execTool,
    spendCapped: () => ledger.spendCapped(),
    isPaidTool: memory ? (call) => call.function.name !== memory.tool.function.name : undefined,
    freeTools: memory ? [memory.tool] : undefined,
    taskMessage:
      config.taskMessage?.(asOf, { candidates: opts.candidates }) ??
      `Produce the digest for the last ${windowDays} days ending ${asOf}. Use search_web and fetch_url for the research.`,
    systemPrompt: config.fillPrompt(asOf, knownCatalog(prev, asOf, opts.knownVendor), memory?.rendered),
    findingTool: config.findingTool,
    validateFindingCall,
    onFinding,
    // narrative-only rerun: the kit skips the research loop and formulates from this state
    skipResearch: opts.narrateOnly,
    // the digest's own wrap-up floor narratives (the kit's defaults are generic)
    onWrapUpFailure,
    unparseableFloor,
  });

  const answer = run.answer;
  if (typeof answer.narrative !== "string") {
    throw new Error("final JSON has wrong shape: " + JSON.stringify(answer).slice(0, 300));
  }
  // A floored run with an EMPTY paid ledger died on the seller side during research too, and
  // the floor's "final wrap-up call failed" text alone misleads: the 2027-01-01 FI run had
  // every paid call refused (cumulative-amount mismatch) yet read like only the wrap-up
  // broke. Keep the stop reason (the floor taxonomy is load-bearing for the readers);
  // make the narrative say what actually happened. (paidCalls counts only LANDED calls —
  // failed 402/5xx never touch the ledger.)
  const narrative =
    isFlooredRun(run.stoppedAt) && ledger.paidCalls === 0
      ? answer.narrative +
        " No paid call succeeded in this run — the research phase failed on the seller side as well (a payment/channel problem, not a content problem); nothing was charged."
      : answer.narrative;
  // Sector advisory level + its reason (risky-bits-atlas DATA-CONTRACT.md): the model's editorial
  // judgement for the region header's verdict banner, validated against the bounded enum —
  // absent or invalid is omitted, never a run failure; the UI hides the chip when the field is
  // missing. The reason is the level's abstract WHY (evidence classes, plain text — the full
  // cited derivation lives in the narrative). The PAIR moves together, exactly like the
  // deep-dive level/levelReason upsert: a reason without a valid level dangles in the UI and is
  // dropped; a level without a reason publishes (warned — the chip renders bare); a renarrate
  // whose answer carried no level keeps the previous pair (same window), a fresh research run
  // without one omits it (stale verdict, worse than none).
  const advisoryRaw = (answer as { advisoryLevel?: unknown }).advisoryLevel;
  let advisoryLevel = ADVISORY_LEVELS.includes(advisoryRaw as AdvisoryLevel)
    ? (advisoryRaw as AdvisoryLevel)
    : undefined;
  if (advisoryRaw !== undefined && advisoryLevel === undefined) {
    console.warn(`advisoryLevel ${JSON.stringify(advisoryRaw).slice(0, 40)} is not low|elevated|high|severe — omitted`);
  }
  const advisoryReasonRaw = (answer as { advisoryReason?: unknown }).advisoryReason;
  let advisoryReason =
    typeof advisoryReasonRaw === "string" && advisoryReasonRaw.trim().length > 0 ? advisoryReasonRaw.trim() : undefined;
  if (advisoryReason !== undefined && advisoryReason.length > ADVISORY_REASON_MAX_CHARS) {
    console.warn(
      `advisoryReason is ${advisoryReason.length} chars — the contract asks for ${ADVISORY_REASON_MAX_CHARS} (published as-is)`,
    );
  }
  lintVerdictJargon("advisoryReason", advisoryReason);
  if (advisoryReason !== undefined && advisoryLevel === undefined) {
    console.warn("advisoryReason without an advisoryLevel — ignored (the UI renders the reason next to the chip)");
    advisoryReason = undefined;
  }
  if (advisoryLevel !== undefined && advisoryReason === undefined) {
    console.warn("advisoryLevel without an advisoryReason — the UI chip renders without its justification line");
  }
  if (opts.narrateOnly && advisoryLevel === undefined) {
    const prevLatestRaw = await store.get(keys.latestKey);
    // Unguarded parse would crash the renarrate mid-emission on a corrupt pointer — the
    // dated artifacts are already written by then; degrade to "nothing kept" instead (the
    // next research run republishes a fresh pointer and heals).
    let prevLatest: OtLatest | undefined;
    try {
      prevLatest = prevLatestRaw ? (JSON.parse(prevLatestRaw) as OtLatest) : undefined;
    } catch {
      console.warn("previous latest.json is not valid JSON — advisory pair NOT kept");
      prevLatest = undefined;
    }
    if (prevLatest?.advisoryLevel !== undefined) {
      advisoryLevel = prevLatest.advisoryLevel;
      advisoryReason = prevLatest.advisoryReason;
    }
  }
  // The key output's fate, always one line in the run log (floored runs log their own warn
  // below — the previous latest.json state stays published there).
  console.log(`advisoryLevel: ${advisoryLevel ?? "none emitted"}`);
  console.log(`advisoryReason: ${advisoryReason !== undefined ? `${advisoryReason.length} chars` : "none emitted"}`);
  // The summary field is retired (atlas verdict-first handover): the region pages render a
  // verdict banner, not a lede. A model still emitting one is prompt drift — warn and drop.
  if ((answer as { summary?: unknown }).summary !== undefined) {
    console.warn(
      "summary in the final answer is ignored — the field is retired, the banner needs only the level and its reason",
    );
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
    windowDays,
    status: run.status,
    stoppedAt: run.stoppedAt,
    spend: ledger.runSpend(),
    token: buyer.token.symbol,
    paidCalls: ledger.paidCalls,
    narrative,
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
  // Reader entry point: the newest run's verdict without bucket listing. Publication rule:
  // a floored run (the seller died during the wrap-up) never overwrites it — the previous
  // public state stays; this run's truth lives in its dated artifact above.
  if (isFlooredRun(artifact.stoppedAt)) {
    console.warn(
      `run floored (${artifact.stoppedAt}) — latest.json NOT overwritten (previous public state kept); ` +
        `re-run to publish`,
    );
  } else {
    const latest: OtLatest = {
      runAt,
      status: artifact.status,
      stoppedAt: artifact.stoppedAt,
      narrative: artifact.narrative,
      ...(advisoryLevel ? { advisoryLevel } : {}),
      ...(advisoryReason !== undefined ? { advisoryReason } : {}),
      digestJson: keys.digestJsonKey(runAt),
      digestMd: keys.digestMdKey(runAt),
    };
    await store.put(keys.latestKey, JSON.stringify(latest, null, 2) + "\n", STORE_PUT_OPTS);
  }

  // ERC-8004 feedback: one on-chain entry per seller this run paid, scored by the paid-call
  // success ratio, evidence = this run's public digest JSON. Best effort by design — a feedback
  // failure never fails the run; runs with an injected buyer (no key here) or zero paid calls
  // (postRunFeedback skips) post nothing.
  if (opts.privateKey) {
    try {
      // The account carries viem's shared nonceManager (the facilitator's proven pattern): a
      // run posts one giveFeedback per seller back-to-back, and re-querying the pending nonce
      // raced the first broadcast — Alchemy's view lagged, the second tx reused nonce 0 and
      // was refused ("nonce too low: next nonce 1, tx nonce 0", 2027-01-02 run). The manager
      // hands out consecutive nonces in-process and never one it has already given out.
      const account = privateKeyToAccount(`0x${opts.privateKey.replace(/^0x/, "")}`, {
        nonceManager,
      });
      const walletClient = createWalletClient({
        account,
        chain: base,
        transport: http(getRpcUrl(NETWORK)),
      });
      const artifactJson = JSON.stringify(artifact, null, 2) + "\n";
      const result = await postRunFeedback({
        store,
        walletClient,
        runId: runAt,
        sellers: [
          { service: "llm", endpoint: `${LLM_SELLER}/` },
          { service: "search", endpoint: `${WEB_SELLER}/search` },
        ],
        paidCalls: ledger.paidCalls,
        settledCalls: ledger.settledCalls,
        feedbackURI: publicObjectUrl(keys.digestJsonKey(runAt)),
        feedbackHash: feedbackFileHash(artifactJson),
      });
      console.log(
        `[reputation] ${result.status}` +
          (result.status === "posted" ? ` agents=[${result.agents.join(",")}]` : ` (${result.reason})`),
      );
    } catch (err) {
      // Redacted, never raw — viem chain errors embed the full RPC URL with the Alchemy
      // key in the path, and this line goes straight into Cockpit/Loki (CWE-532).
      console.warn(`[reputation] feedback post failed: ${redactRpcUrl(String((err as Error).message), NETWORK)}`);
    }
  }

  return { artifact, store: next, added: addedTotal, updated: updatedTotal, answer };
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
