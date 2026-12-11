/**
 * The digest agent loop — generic across digests (the sector prompt arrives filled via
 * `deps.systemPrompt`, window and cap via the config): run as a client-side tool loop against
 * the paid LLM seller — the same shape as the website assistant (chat-tools): the endpoint
 * forwards `tools` and returns `tool_calls`, it never executes one; the buyer runs the loop
 * and pays per hop.
 *
 * Three loop policies are ported from website/utils/toolLoop.ts because they are what makes a
 * budget-limited run degrade gracefully instead of breaking:
 *
 * - **Compaction** — a paid tool's raw result is replaced by a stub two steps after it arrived;
 *   the model sees the raw text for one step, takes notes, and only the notes are re-billed.
 * - **Stop & answer** — when the spend cap or the research deadline ends the research, the
 *   wrap-up phase takes over: a flush hop (free tools, so deferred report_finding commits are
 *   not lost) and a tool-less narrative hop. Either guard produces an `incomplete` artifact,
 *   never a crashed run.
 * - **notes ride along** — `note_findings` (shared/notes) is free and local; its findings live
 *   in the conversation as the call's own arguments.
 *
 * Pure logic: the two paid primitives (`chat`, `execPaid`) are injected, so the whole loop is
 * testable without network or money.
 */
import {
  noteFindingsTool,
  readFindings,
  validateFindings,
  type AgentTool,
  type Finding as NoteFinding,
} from "@fretchen/notes";
import type { DigestFinding, RunStatus, StopReason } from "./store.js";

export const TOOL_RESULT_CHARS = 6000; // truncate each tool result before replaying it to the model
/** Loop-mechanics defaults (OT cadence) — the digest config overrides them per sector. */
export const WINDOW_DAYS = 14;
/**
 * The wall-clock bound on the research phase. The two guards of a run are the spend cap
 * (digest.ts, 0.25) and this deadline — hop counters were removed as derived complexity: a
 * runaway loop is bounded by money anyway, and the only dimension they covered that money
 * does not is time. Must fit the Scaleway function timeout (serverless.yml: 900s) with room
 * for the wrap-up phase (flush + narrative, worst case ~2 min on 40 s timeouts) and the S3
 * writes.
 */
export const RESEARCH_DEADLINE_MS = 8 * 60_000;

// --- Seller-facing types (OpenAI shape, as forwarded by bunny_js/src/llm_routes.ts) ----------

export interface ToolCall {
  id: string;
  function: { name: string; arguments: string };
}

export interface AssistantMsg {
  role: "assistant";
  content: string | null;
  tool_calls?: ToolCall[];
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

// --- Tool menu -------------------------------------------------------------------------------

export const PAID_TOOLS: AgentTool[] = [
  {
    type: "function",
    function: {
      name: "search_web",
      description:
        "Search the live web (Brave) and get extracted page content, not just links. Use for anything current or external. Always cite the urls you rely on.",
      parameters: {
        type: "object",
        properties: { q: { type: "string", description: "Search query, max 600 chars." } },
        required: ["q"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fetch_url",
      description: "Read the full text of one https page by url — a search result, or a link the analysis relies on.",
      parameters: {
        type: "object",
        properties: { url: { type: "string", description: "Absolute https url of the page." } },
        required: ["url"],
      },
    },
  },
];
const TOOLS_ALL: AgentTool[] = [...PAID_TOOLS, noteFindingsTool];

// Compaction, ported from website/utils/toolLoop.ts: a paid tool's raw result is replaced by this
// stub two hops after it arrived — every hop re-sends the whole conversation as input tokens.
const COMPACTED_RESULT = JSON.stringify({
  status: "ok",
  compacted: true,
  hint: "Raw text dropped to save space; rely on your notes, or fetch again if you need it.",
});

// --- Prompt ---------------------------------------------------------------------------------

// --- Final answer ----------------------------------------------------------------------------

/**
 * The final answer's contract: the narrative only. Findings do NOT ride the final answer —
 * they are committed during research, one per `report_finding` call (deps.findingTool), so
 * the completion's size is decoupled from the finding count and the LLM seller's 40 s bound
 * can no longer sink a large window.
 */
export interface DigestResult {
  narrative: string;
}

export interface RunResult {
  digest: DigestResult;
  /** Every finding accepted through report_finding, in report order — floors keep them. */
  findings: DigestFinding[];
  status: RunStatus;
  stoppedAt: StopReason;
  notes: NoteFinding[];
}

/** Parses the model's final answer — strict JSON, fences tolerated defensively. */
export function parseFinal(content: unknown): DigestResult {
  const raw = typeof content === "string" ? content : "";
  const cleaned = raw
    .replace(/^```(?:json)?/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  return JSON.parse(cleaned) as DigestResult;
}

// --- Listing-URL gate ------------------------------------------------------------------------

/**
 * Free, client-side: a finding citing one of the digest's index pages could not be pinned to
 * its exact entry — the artifact marks it (`urlIsListing`) rather than trusting or dropping it
 * silently. The set is per digest (digest-config.ts); URLs normalized: no trailing slash,
 * lowercase.
 */
export function isListingUrl(url: string, listingUrls: Set<string>): boolean {
  return listingUrls.has(url.replace(/\/+$/, "").toLowerCase());
}

/** Marks every finding citing a listing page. Returns how many were marked. */
export function markListingUrls(findings: DigestFinding[], listingUrls: Set<string>): number {
  let marked = 0;
  for (const f of findings) {
    if (isListingUrl(f.url, listingUrls)) {
      f.urlIsListing = true;
      marked++;
    }
  }
  return marked;
}

// --- The loop ---------------------------------------------------------------------------------

export interface AgentDeps {
  /** One metered LLM hop over the current conversation. Throws on hard seller errors. */
  chat: (messages: ChatMessage[], tools: AgentTool[] | undefined) => Promise<AssistantMsg>;
  /** Executes a paid search/fetch call and returns its (truncated) result content. Records spend. */
  execPaid: (call: ToolCall) => Promise<string>;
  /** Whether the per-run spend cap is reached — read before every paid call. */
  spendCapped: () => boolean;
  today: string;
  /** The digest's system prompt, fully filled (digest-config.ts fillPrompt — window, cap,
   *  known-list context all in). The loop itself stays sector-agnostic. */
  systemPrompt: string;
  /** Loop mechanics with OT-cadence defaults — the digest config overrides them per sector. */
  windowDays?: number;
  /** The per-digest report_finding tool (digest-config.ts). Offered on every tools menu
   *  alongside the notepad; absent = a sector without a finding contract. */
  findingTool?: AgentTool;
  /** Parses ONE report_finding call's arguments and validates it strictly (digest.ts wiring:
   *  generic shape + the config's sector rules). Returns the finding, or throws with the
   *  reason — the loop feeds the reason back to the model instead of accumulating. */
  validateFindingCall?: (args: unknown) => DigestFinding;
  /** Wall clock in ms, for the research deadline — injectable so tests can time-travel.
   *  Default: Date.now. */
  clock?: () => number;
  /** Called after EVERY accepted report_finding commit — digest.ts persists the finding to
   *  the catalog immediately (write-ahead: a hard kill must not lose committed findings). */
  onFinding?: (finding: DigestFinding) => void | Promise<void>;
}

/** A paid tool result's compaction anchor: the conversation step it arrived in. */
interface PaidResultRef {
  message: ChatMessage;
  step: number;
}

/** What the wrap-up phase and the research loop share: the run's accumulations. */
interface RunAccumulators {
  notes: NoteFinding[];
  findings: DigestFinding[];
}

/**
 * The tool result for a free tool call (note_findings / report_finding), or null when the call
 * is not one of them. Mutates the run's accumulators on success.
 */
async function freeToolResult(tc: ToolCall, deps: AgentDeps, acc: RunAccumulators): Promise<string | null> {
  if (tc.function.name === "note_findings") {
    // free and local — the findings live in the conversation as this call's own arguments
    let result: ReturnType<typeof validateFindings>;
    let args: Record<string, unknown> | undefined;
    try {
      args = JSON.parse(tc.function.arguments) as Record<string, unknown>;
      result = validateFindings(args);
    } catch (err) {
      result = { status: "invalid", reason: String((err as Error).message).slice(0, 300) };
    }
    if (result.status === "ok" && args) {
      acc.notes.push(...readFindings(args));
    }
    return JSON.stringify(result);
  }
  if (deps.findingTool && tc.function.name === deps.findingTool.function.name) {
    if (!deps.validateFindingCall) {
      return JSON.stringify({ status: "invalid", reason: "finding validation is not wired" });
    }
    // Free and local — the batched { findings: [...] } shape (up to 3, the schema's maxItems)
    // and, defensively, a single finding object are both accepted; each item is validated
    // strictly and an invalid one is fed back with its reason so the model can correct it.
    let items: unknown[];
    try {
      const args = JSON.parse(tc.function.arguments) as { findings?: unknown };
      items = Array.isArray(args?.findings) ? (args.findings as unknown[]) : [args];
    } catch (err) {
      return JSON.stringify({ status: "invalid", reason: String((err as Error).message).slice(0, 300) });
    }
    const reasons: string[] = [];
    for (const item of items) {
      try {
        const finding = deps.validateFindingCall(item);
        acc.findings.push(finding);
        // WAL: persist the accepted commit immediately — a hard kill (timeout, crash) must
        // not lose it. Best effort per commit: the run-end merge is still authoritative.
        try {
          await deps.onFinding?.(finding);
        } catch (err) {
          console.warn(`commit persistence failed (kept in memory): ${String((err as Error).message).slice(0, 200)}`);
        }
      } catch (err) {
        reasons.push(String((err as Error).message).slice(0, 120));
      }
    }
    if (reasons.length === 0) {
      return JSON.stringify({ status: "ok", recorded: acc.findings.length });
    }
    if (acc.findings.length === 0 || items.length === reasons.length) {
      return JSON.stringify({ status: "invalid", reasons: reasons.slice(0, 3) });
    }
    return JSON.stringify({ status: "ok", recorded: acc.findings.length, rejected: reasons.length });
  }
  return null;
}

/**
 * One log line per tool call. Free calls (note_findings, report_finding) are invisible in the
 * paid ledger log, so without this you cannot tell whether the model commits at all — with it,
 * every commit attempt and every validation rejection shows up in the run output.
 */
function logToolCall(label: string, tc: ToolCall, content: string): void {
  let outcome: string;
  try {
    const r = JSON.parse(content) as {
      status?: string;
      recorded?: number;
      rejected?: number;
      reason?: string;
      reasons?: string[];
      hint?: string;
    };
    const why = r.reason ? String(r.reason).slice(0, 120) : r.reasons?.[0]?.slice(0, 120);
    outcome =
      r.status === "ok"
        ? `ok${r.recorded !== undefined ? ` recorded=${r.recorded}` : ""}${r.rejected !== undefined ? ` rejected=${r.rejected}` : ""}`
        : `${r.status ?? "?"}${why ? ` (${why})` : ""}${r.hint ? ` — ${r.hint}` : ""}`;
  } catch {
    outcome = content.slice(0, 80);
  }
  let title = "";
  if (tc.function.name === "report_finding") {
    try {
      const args = JSON.parse(tc.function.arguments) as { title?: string; findings?: { title?: string }[] };
      const titles = (Array.isArray(args?.findings) ? args.findings.map((f) => f.title ?? "") : [args?.title ?? ""])
        .filter(Boolean)
        .slice(0, 2)
        .join(" | ");
      if (titles) {
        title = ` — ${titles.slice(0, 120)}`;
      }
    } catch {
      /* malformed args — the invalid outcome already says so */
    }
  }
  console.log(`[${label}] ${tc.function.name} ${outcome}${title}`);
}

/** The final answer of the run, parsed — or the unparseable floor when it is not JSON. */
function finalAnswer(content: string | null, reason: StopReason): { digest: DigestResult; stoppedAt: StopReason } {
  try {
    return { digest: parseFinal(content), stoppedAt: reason };
  } catch (err) {
    if (err instanceof SyntaxError) {
      return { digest: unparseableFloor(err), stoppedAt: "unparseable-answer" };
    }
    throw err;
  }
}

/** The floor for a wrap-up-phase hop that fails: the flush and narrative hops owe nothing that
 *  a retry could save — findings and notes are kept by the loop, and the floor keeps the run
 *  from crashing. A failed hop settles nothing, so nothing is lost but the attempt. */
function wrapUpFloor(err: unknown): { digest: DigestResult; stoppedAt: StopReason } {
  if (String((err as Error).message).includes("40 s bound")) {
    return { digest: WRAP_UP_TIMEOUT_FLOOR, stoppedAt: "wrap-up-timeout" };
  }
  return { digest: wrapUpFailedFloor(err), stoppedAt: "wrap-up-failed" };
}

/** Bounded runaway guard for the wrap-up phase: it commits and synthesizes, it does not
 *  re-research. One finding per hop (the message demands exactly that), so this is also the
 *  upper bound of findings the wrap-up can rescue — the overshoot past the spend cap is bounded
 *  by this hop count (~0.03). */
export const MAX_WRAPUP_HOPS = 5;
/**
 * The wrap-up's fetch budget: verification (not discovery) is deliberately allowed past the
 * spend cap — this counter is what bounds that overshoot deterministically (~0.01 worst case)
 * instead of relying on the model's good behavior (an injected page could otherwise steer
 * dozens of fetches per hop).
 */
export const MAX_WRAPUP_FETCHES = 10;

/** fetch_url, lifted out of PAID_TOOLS for the wrap-up menu: verification of a note's url is
 *  allowed after research ends; search_web (new discovery) is not. */
const FETCH_URL_TOOL = PAID_TOOLS[1];

/**
 * The wrap-up phase, run when a research guard fires (spend cap or wall-clock deadline) — a
 * FRESH, small conversation, not the research transcript:
 *
 * - The input is data: the system prompt (audience/narrative rules still apply), the research
 *   notes verbatim, and the committed findings' titles. The research conversation — 50+ messages
 *   by then — is discarded: raw results are compaction stubs anyway, and a big input is what
 *   blew the seller's 40 s bound on the single-big-completion wrap-ups.
 * - **Commit hops (safety net, never the primary path)** — findings belong in report_finding
 *   the moment they consolidate, during research. If a verified note was never committed, the
 *   model can commit it here (fetch_url is offered so the citation rule stays satisfiable;
 *   search_web is answered off — verification, not discovery). Natural termination: an answer
 *   without tool calls IS the final answer, so nothing-to-commit degenerates to a single hop.
 * - **Forced final hop** — if the hop limit is spent committing, one tool-less hop closes the
 *   narrative.
 *
 * Every hop is a metered LLM call, deliberately allowed past the spend cap; the overshoot is
 * bounded by MAX_WRAPUP_HOPS.
 */
async function wrapUp(
  deps: AgentDeps,
  acc: RunAccumulators,
  reason: "spend-cap" | "deadline",
): Promise<{ digest: DigestResult; stoppedAt: StopReason }> {
  const notes =
    acc.notes.length > 0
      ? acc.notes.map((n) => `- ${n.claim}${n.source_url ? ` (${n.source_url})` : ""}`).join("\n")
      : "(none)";
  const committed = acc.findings.length > 0 ? acc.findings.map((f) => `- ${f.title}`).join("\n") : "(none)";
  const menu: AgentTool[] = deps.findingTool
    ? [noteFindingsTool, FETCH_URL_TOOL, deps.findingTool]
    : ([noteFindingsTool, FETCH_URL_TOOL] as AgentTool[]);
  const messages: ChatMessage[] = [
    { role: "system", content: deps.systemPrompt },
    {
      role: "user",
      content:
        `The research phase is over (${reason}). Your research notes and the findings already ` +
        "committed are below. If a note describes a verified finding that was never committed, " +
        "commit UP TO THREE of the most important now with report_finding — one call, no more " +
        "(I will ask again); you may verify a url with fetch_url first " +
        "(search_web is not available anymore; do not re-research). " +
        'When nothing is left to commit, answer with the final JSON: {"narrative": "..."} — ' +
        "the narrative only, from your notes.\n\n" +
        `Research notes:\n${notes}\n\nAlready committed findings (do not re-report):\n${committed}`,
    },
  ];
  // Compaction for the wrap-up too: a fetched verification page is raw input for one hop,
  // then a stub — without this, each commit hop re-bills every earlier fetch's ~6000 chars,
  // and the later hops creep toward the seller's 40 s bound (observed 2026-12-11).
  const wrapPaidResults: PaidResultRef[] = [];
  let wrapFetches = 0;
  for (let hop = 1; hop <= MAX_WRAPUP_HOPS; hop++) {
    for (const r of wrapPaidResults) {
      if (hop - r.step >= 2) {
        r.message.content = COMPACTED_RESULT;
      }
    }
    let msg: AssistantMsg;
    try {
      msg = await deps.chat(messages, menu);
    } catch (err) {
      return wrapUpFloor(err);
    }
    messages.push(msg);
    const calls = msg.tool_calls ?? [];
    if (calls.length === 0) {
      // natural termination: the model's answer without tool calls IS the final answer
      return finalAnswer(msg.content, reason);
    }
    for (const tc of calls) {
      const free = await freeToolResult(tc, deps, acc);
      let content: string;
      if (free !== null) {
        content = free;
      } else if (tc.function.name === "fetch_url" && wrapFetches < MAX_WRAPUP_FETCHES) {
        // verification stays possible after research — the citation rule survives the wrap-up
        wrapFetches++;
        content = await deps.execPaid(tc);
      } else {
        content = JSON.stringify({
          status: "off",
          hint: "research is over — verification only, no new searches; the verification budget is exhausted",
        });
      }
      logToolCall(`wrap-up ${hop}`, tc, content);
      const message: ChatMessage = { role: "tool", tool_call_id: tc.id, content };
      messages.push(message);
      if (free === null && tc.function.name === "fetch_url") {
        wrapPaidResults.push({ message, step: hop });
      }
    }
  }
  // the forced final hop answers from the notes — no raw fetch text needed anymore
  for (const r of wrapPaidResults) {
    r.message.content = COMPACTED_RESULT;
  }
  messages.push({
    role: "user",
    content:
      "Answer NOW with the JSON object — the narrative only; your findings are already reported (report_finding).",
  });
  let msg: AssistantMsg;
  try {
    msg = await deps.chat(messages, undefined);
  } catch (err) {
    return wrapUpFloor(err);
  }
  return finalAnswer(msg.content, reason);
}

/** Floor for a wrap-up that still hits the twin's 40 s bound twice (nothing charged): keep the
 *  notes and the stop reason instead of crashing the run. Reported findings are kept by the
 *  loop — the wrap-up only ever owed the narrative. */
export const WRAP_UP_TIMEOUT_FLOOR: DigestResult = {
  narrative:
    "The final answer exceeded the LLM seller's 40-second limit twice (nothing was charged). " +
    "The research notes are preserved in this run artifact; re-run the digest.",
};

/** Floor for a final answer that is not valid JSON (nothing further charged): same contract —
 *  the run ends in an artifact with the notes, instead of crashing and losing them. */
function unparseableFloor(err: unknown): DigestResult {
  const detail = String((err as Error).message).slice(0, 200);
  return {
    narrative:
      `The model's final answer was not valid JSON (${detail}). Nothing further was charged. ` +
      "The research notes are preserved in this run artifact; re-run the digest.",
  };
}

/** Floor for a wrap-up hop that failed on the seller side (e.g. upstream 5xx): nothing was
 *  settled, and the notes are kept instead of crashing the run. */
function wrapUpFailedFloor(err: unknown): DigestResult {
  const detail = String((err as Error).message).slice(0, 200);
  return {
    narrative:
      `The final wrap-up call failed on the seller side (${detail}). Nothing further was charged. ` +
      "The research notes are preserved in this run artifact; re-run the digest.",
  };
}

export async function runAgent(deps: AgentDeps): Promise<RunResult> {
  const clock = deps.clock ?? Date.now;
  const startedAt = clock();
  // Two guards bound the research phase: the spend cap (deps.spendCapped, read before every
  // paid call) and the wall-clock deadline (RESEARCH_DEADLINE_MS) — it also catches free-tool
  // loops money would never stop. Both end in the wrap-up phase, never a crash.
  const deadlineHit = () => clock() - startedAt >= RESEARCH_DEADLINE_MS;
  const toolsAll = deps.findingTool ? [...TOOLS_ALL, deps.findingTool] : TOOLS_ALL;
  const messages: ChatMessage[] = [
    { role: "system", content: deps.systemPrompt },
    {
      role: "user",
      content: `Produce the digest for the last ${deps.windowDays ?? WINDOW_DAYS} days ending ${deps.today}. Use search_web and fetch_url for the research.`,
    },
  ];
  const acc: RunAccumulators = {
    notes: [],
    findings: [], // report_finding commits, in report order
  };
  const paidResults: PaidResultRef[] = []; // compaction targets
  let step = 0;

  // The loop runs until the model answers, the spend cap is hit or the deadline passes —
  // the deadline is the hard bound, so no hop counter is needed.
  while (true) {
    step++;
    // Compaction: raw paid results survive one full step, then drop (website/utils/toolLoop.ts).
    for (const r of paidResults) {
      if (step - r.step >= 2) {
        r.message.content = COMPACTED_RESULT;
      }
    }
    if (deps.spendCapped()) {
      const w = await wrapUp(deps, acc, "spend-cap");
      return {
        digest: w.digest,
        findings: acc.findings,
        status: "incomplete",
        stoppedAt: w.stoppedAt,
        notes: acc.notes,
      };
    }
    if (deadlineHit()) {
      const w = await wrapUp(deps, acc, "deadline");
      return {
        digest: w.digest,
        findings: acc.findings,
        status: "incomplete",
        stoppedAt: w.stoppedAt,
        notes: acc.notes,
      };
    }
    // The literature's remedy for under-calling consequential tools is an explicit "call it
    // now" instruction — injected at the decision point, because static prompt wording
    // saturates. Every 3rd step with noted candidates but zero commits, remind the model.
    if (step % 3 === 0 && acc.findings.length === 0 && acc.notes.length > 0) {
      messages.push({
        role: "user",
        content:
          `You have noted ${acc.notes.length} findings but committed none yet. Commit the verified ` +
          "ones NOW with report_finding — up to 3 per call — before searching further. Do not defer: " +
          "the budget will end.",
      });
    }
    const msg = await deps.chat(messages, toolsAll);
    messages.push(msg);
    const toolCalls = msg.tool_calls ?? [];
    if (toolCalls.length === 0) {
      let digest: DigestResult;
      try {
        digest = parseFinal(msg.content);
      } catch (err) {
        // Prose instead of the contracted JSON: floor the run (notes kept), do not crash.
        if (!(err instanceof SyntaxError)) {
          throw err;
        }
        return {
          digest: unparseableFloor(err),
          findings: acc.findings,
          status: "incomplete",
          stoppedAt: "unparseable-answer",
          notes: acc.notes,
        };
      }
      return {
        digest,
        findings: acc.findings,
        status: "complete",
        stoppedAt: "done",
        notes: acc.notes,
      };
    }
    for (const tc of toolCalls) {
      const free = await freeToolResult(tc, deps, acc);
      if (free !== null) {
        logToolCall(`step ${step}`, tc, free);
        messages.push({ role: "tool", tool_call_id: tc.id, content: free });
        continue;
      }
      // Cap check per paid call, not per step: a step can carry many searches, and the
      // ledger updates with every settlement — the cap binds as soon as it is reached.
      const content = deps.spendCapped()
        ? JSON.stringify({ status: "off", hint: "spend cap reached" })
        : await deps.execPaid(tc);
      logToolCall(`step ${step}`, tc, content);
      const message: ChatMessage = { role: "tool", tool_call_id: tc.id, content };
      messages.push(message);
      paidResults.push({ message, step });
    }
  }
}
