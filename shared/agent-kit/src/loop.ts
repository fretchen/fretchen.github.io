/**
 * The generic backend-agent tool loop — run as a client-side loop against the paid LLM
 * seller (llm-agent.fretchen.eu): the endpoint forwards `tools` and returns `tool_calls`,
 * it never executes one; the agent runs the loop and pays per hop. The same shape as the
 * website assistant (chat-tools).
 *
 * Three loop policies make a budget-limited run degrade gracefully instead of breaking:
 *
 * - **Compaction** — a paid tool's raw result is replaced by a stub two steps after it
 *   arrived; the model sees the raw text for one step, takes notes, and only the notes are
 *   re-billed.
 * - **Stop & answer** — when the spend cap or the research deadline ends the research, the
 *   wrap-up phase takes over: a flush hop (free tools, so deferred finding commits are not
 *   lost) and a tool-less narrative hop. Either guard produces an `incomplete` result,
 *   never a crashed run. A hard seller error mid-research floors the same way (nothing was
 *   settled on a failed hop; notes and committed findings are kept).
 * - **notes ride along** — `note_findings` (@fretchen/notes) is free and local, wired in
 *   here as a provided free tool; its findings live in the conversation as the call's own
 *   arguments.
 *
 * The tool split is caller-decided: the notepad and the finding tool (deps.findingTool) are
 * free and handled here; every other call goes to `deps.execTool`, and `deps.isPaidTool`
 * (default: everything is paid) says whether it is metered — spend-capped before execution
 * and compacted afterwards. A caller can add free domain tools (read_analytics, …) via
 * `deps.freeTools`; they ride every menu and execute without the cap or compaction.
 *
 * Pure logic: the two chat primitives (`chat`, `execTool`) are injected, so the whole loop
 * is testable without network or money. The wrap-up's framing message and floor narratives
 * are caller-supplied (deps.wrapUpMessage / onWrapUpFailure / unparseableFloor) — they are
 * the agent's own voice, not loop mechanics.
 */
import {
  noteFindingsTool,
  readFindings,
  validateFindings,
  type AgentTool,
  type Finding as NoteFinding,
} from "@fretchen/notes";
import { FETCH_URL_TOOL, PAID_TOOLS } from "./webtools.js";
import { parseFinal, type FinalAnswer } from "./parse.js";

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

export type RunStatus = "complete" | "incomplete";
/** Why a run ended. "deadline" is the wall-clock research bound below; "tool-cap" and
 *  "max-hops" are legacy values from runs made before the hop budgets were removed — old
 *  artifacts in a bucket may still carry them. */
export type StopReason =
  | "done"
  | "spend-cap"
  | "deadline"
  | "tool-cap"
  | "max-hops"
  | "wrap-up-timeout"
  | "wrap-up-failed"
  | "unparseable-answer"
  /** Narrative-only rerun (deps.skipResearch): the research phase was skipped on purpose —
   *  a successful formulation reports "done", exactly like a completed research run. */
  | "renarrate";

/**
 * The wall-clock bound on the research phase (default). The two guards of a run are the spend
 * cap (deps.spendCapped, read before every paid call) and this deadline — hop counters were
 * removed as derived complexity: a runaway loop is bounded by money anyway, and the only
 * dimension they covered that money does not is time. The caller must fit it inside the
 * function timeout with room for the wrap-up phase and the store writes.
 */
export const RESEARCH_DEADLINE_MS = 8 * 60_000;
/** Bounded runaway guard for the wrap-up phase (default): it commits and synthesizes, it
 *  does not re-research. One finding per hop, so this is also the upper bound of findings
 *  the wrap-up can rescue — the overshoot past the spend cap is bounded by this hop count. */
export const MAX_WRAPUP_HOPS = 5;
/**
 * The wrap-up's paid-call budget (default): verification (not discovery) is deliberately
 * allowed past the spend cap — this counter is what bounds that overshoot deterministically
 * instead of relying on the model's good behavior.
 */
export const MAX_WRAPUP_FETCHES = 10;

/**
 * Size cap on one free tool call's arguments (note_findings). Free results are not compacted,
 * and the assistant message carrying the arguments stays in the conversation for the whole
 * run — an oversized call (a fetched page can steer the model to note huge batches) would
 * otherwise grow the conversation toward the seller's ~196 KB messages cap. Rejected calls
 * are fed back with the reason, so the model splits into smaller batches.
 */
export const TOOL_ARGS_MAX_CHARS = 4_000;

// Compaction: a paid tool's raw result is replaced by this stub two hops after it arrived —
// every hop re-sends the whole conversation as input tokens.
const COMPACTED_RESULT = JSON.stringify({
  status: "ok",
  compacted: true,
  hint: "Raw text dropped to save space; rely on your notes, or fetch again if you need it.",
});

// --- Deps -------------------------------------------------------------------------------------

/** What a wrap-up hop failure produces: the floor answer plus the stop reason. */
export interface WrapUpFailure {
  answer: FinalAnswer;
  stoppedAt: StopReason;
}

export interface AgentDeps<F = unknown> {
  /** One metered LLM hop over the current conversation. Throws on hard seller errors. */
  chat: (messages: ChatMessage[], tools: AgentTool[] | undefined) => Promise<AssistantMsg>;
  /** Executes one tool call that is neither the notepad nor the finding tool, and returns
   *  its result content (already truncated where applicable). */
  execTool: (call: ToolCall) => Promise<string>;
  /** Whether a tool call is paid (metered: spend-capped before execution, compacted after).
   *  Default: every non-free tool is paid. */
  isPaidTool?: (call: ToolCall) => boolean;
  /** Whether the per-run spend cap is reached — read before every paid call. */
  spendCapped: () => boolean;
  /** The research instruction — the loop's first user message (window, task, … all in). */
  taskMessage: string;
  /** The agent's system prompt, fully filled. The loop itself stays agent-agnostic. */
  systemPrompt: string;
  /** The agent's finding tool (e.g. report_finding). Offered on every tools menu alongside
   *  the notepad; absent = an agent without a finding contract. */
  findingTool?: AgentTool;
  /** Parses ONE finding-tool call's arguments and validates it strictly. Returns the
   *  finding, or throws with the reason — the loop feeds the reason back to the model. */
  validateFindingCall?: (args: unknown) => F;
  /** Called after EVERY accepted finding commit — persist immediately (write-ahead: a hard
   *  kill must not lose committed findings). */
  onFinding?: (finding: F) => void | Promise<void>;
  /** Extra free tools of this agent (read_analytics, …): on every menu, executed via
   *  execTool without the spend cap or compaction (isPaidTool must answer false for them). */
  freeTools?: AgentTool[];
  /** Wall clock in ms, for the research deadline — injectable so tests can time-travel.
   *  Default: Date.now. */
  clock?: () => number;
  /** Loop mechanics, overridable per agent (defaults above). */
  researchDeadlineMs?: number;
  maxWrapUpHops?: number;
  maxWrapUpFetches?: number;
  /** Narrative-only rerun: skip the research loop entirely and formulate (wrap-up) from
   *  this already-collected state — e.g. a stored run's notes + committed findings. The
   *  wrap-up still may commit findings (WAL) and verify urls; search stays off. */
  skipResearch?: { notes: NoteFinding[]; findings: F[] };
  /** Tools offered in the wrap-up menu besides the notepad and the free tools — default
   *  [fetch_url]: verification, not discovery. Paid wrap-up calls are budgeted by maxWrapUpFetches. */
  wrapUpTools?: AgentTool[];
  /** The wrap-up's framing message (the run's data as input: notes + committed findings). */
  wrapUpMessage?: (ctx: { reason: string; notes: string; committed: string }) => string;
  /** The forced final hop's message when the wrap-up keeps committing past the hop limit. */
  forcedFinalMessage?: string;
  /** Floor for a seller-side chat failure — in the wrap-up AND mid-research (nothing was
   *  settled): the run ends in a floored result keeping notes + committed findings. */
  onWrapUpFailure?: (err: unknown, reason?: StopReason) => WrapUpFailure;
  /** Floor for a final answer that is not valid JSON (nothing further charged). */
  unparseableFloor?: (err: unknown) => FinalAnswer;
  /** The strict retry instruction sent when the final answer was prose instead of the
   *  contracted JSON — one tool-less retry hop runs before the floor. */
  retryFinalMessage?: string;
}

export interface RunResult<F = unknown> {
  answer: FinalAnswer;
  /** Every finding accepted through the finding tool, in report order — floors keep them. */
  findings: F[];
  status: RunStatus;
  stoppedAt: StopReason;
  notes: NoteFinding[];
}

// --- The loop ---------------------------------------------------------------------------------

/** A paid tool result's compaction anchor: the conversation step it arrived in. */
interface PaidResultRef {
  message: ChatMessage;
  step: number;
}

/** What the wrap-up phase and the research loop share: the run's accumulations. */
interface RunAccumulators<F> {
  notes: NoteFinding[];
  findings: F[];
}

/**
 * The tool result for a free tool call (note_findings / the finding tool), or null when the
 * call is not one of them. Mutates the run's accumulators on success.
 */
async function freeToolResult<F>(tc: ToolCall, deps: AgentDeps<F>, acc: RunAccumulators<F>): Promise<string | null> {
  if (tc.function.name === "note_findings") {
    // free and local — the findings live in the conversation as this call's own arguments
    if (tc.function.arguments.length > TOOL_ARGS_MAX_CHARS) {
      return JSON.stringify({
        status: "invalid",
        reason:
          `note_findings call too large (${tc.function.arguments.length} chars, max ${TOOL_ARGS_MAX_CHARS}) — ` +
          "split into smaller batches of 1-3 claims",
      });
    }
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
 * One log line per tool call. Free calls (note_findings, the finding tool) are invisible in the
 * paid ledger log, so without this you cannot tell whether the model commits at all — with it,
 * every commit attempt and every validation rejection shows up in the run output.
 */
function logToolCall<F>(label: string, tc: ToolCall, content: string, deps: AgentDeps<F>): void {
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
  if (deps.findingTool && tc.function.name === deps.findingTool.function.name) {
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

// --- Default wrap-up texts (the agent's voice is overridable via deps) ------------------------

const defaultWrapUpMessage =
  <F>(deps: AgentDeps<F>, wrapUpTools: AgentTool[]) =>
  (ctx: { reason: string; notes: string; committed: string }): string => {
    const findingName = deps.findingTool?.function.name ?? "report_finding";
    const verify = wrapUpTools.map((t) => t.function.name).join(", ");
    const offTools = PAID_TOOLS.filter((t) => !wrapUpTools.includes(t)).map((t) => t.function.name);
    const off =
      offTools.length > 0
        ? ` (${offTools.join(", ")} ${offTools.length > 1 ? "are" : "is"} not available anymore; do not re-research)`
        : "";
    return (
      `The research phase is over (${ctx.reason}). Your research notes and the findings already ` +
      "committed are below. If a note describes a verified finding that was never committed, " +
      `commit UP TO THREE of the most important now with ${findingName} — one call, no more ` +
      "(I will ask again); " +
      `you may verify a url with ${verify} first${off}. ` +
      'When nothing is left to commit, answer with the final JSON: {"narrative": "..."} — ' +
      "the narrative only, from your notes.\n\n" +
      `Research notes:\n${ctx.notes}\n\nAlready committed findings (do not re-report):\n${ctx.committed}`
    );
  };

const defaultForcedFinalMessage = <F>(deps: AgentDeps<F>): string => {
  const findingName = deps.findingTool?.function.name ?? "report_finding";
  return `Answer NOW with the JSON object — the narrative only; your findings are already reported (${findingName}).`;
};

/** Default floor for a final answer that is not valid JSON (nothing further charged): the run
 *  ends in a result with the notes, instead of crashing and losing them. */
const defaultUnparseableFloor = (err: unknown): FinalAnswer => {
  const detail = String((err as Error).message).slice(0, 200);
  return {
    narrative:
      `The model's final answer was not valid JSON (${detail}). Nothing further was charged. ` +
      "The research notes are preserved in this run artifact; re-run the agent.",
  };
};

/** Default floor for a wrap-up hop that failed on the seller side (e.g. the LLM seller's
 *  40 s completion bound or an upstream 5xx): nothing was settled, and the notes are kept
 *  instead of crashing the run. */
const defaultOnWrapUpFailure = (err: unknown): WrapUpFailure => {
  const detail = String((err as Error).message).slice(0, 200);
  if (String((err as Error).message).includes("40 s bound")) {
    return {
      answer: {
        narrative:
          "The final answer exceeded the LLM seller's 40-second limit twice (nothing was charged). " +
          "The research notes are preserved in this run artifact; re-run the agent.",
      },
      stoppedAt: "wrap-up-timeout",
    };
  }
  return {
    answer: {
      narrative:
        `The final wrap-up call failed on the seller side (${detail}). Nothing further was charged. ` +
        "The research notes are preserved in this run artifact; re-run the agent.",
    },
    stoppedAt: "wrap-up-failed",
  };
};

/** The final answer of the run, parsed — or the unparseable floor when it is not JSON. */
function finalAnswer<F>(content: string | null, reason: StopReason, deps: AgentDeps<F>): WrapUpFailure {
  try {
    return { answer: parseFinal(content), stoppedAt: reason };
  } catch (err) {
    if (err instanceof SyntaxError) {
      return { answer: deps.unparseableFloor?.(err) ?? defaultUnparseableFloor(err), stoppedAt: "unparseable-answer" };
    }
    throw err;
  }
}

const defaultRetryFinalMessage =
  "Your last message was not valid JSON. Answer again with ONLY the final JSON object " +
  '(e.g. {"narrative": "..."}) — no prose, no markdown fences, nothing outside the JSON.';

/** Parse the final answer; on prose (SyntaxError) run ONE strict tool-less retry hop before
 *  flooring. Long narratives drift into prose on the last hop — the retry is the cheap fix
 *  (one call) and the floor stays as the backstop. In the research loop the retry respects
 *  the spend cap; in the wrap-up it may overshoot like every wrap-up hop. */
async function parseFinalWithRetry<F>(
  deps: AgentDeps<F>,
  messages: ChatMessage[],
  content: string | null,
  reason: StopReason,
  allowOvershoot: boolean,
): Promise<WrapUpFailure> {
  try {
    return { answer: parseFinal(content), stoppedAt: reason };
  } catch (err) {
    if (!(err instanceof SyntaxError)) {
      throw err;
    }
    if (!allowOvershoot && deps.spendCapped()) {
      return {
        answer: deps.unparseableFloor?.(err) ?? defaultUnparseableFloor(err),
        stoppedAt: "unparseable-answer",
      };
    }
    messages.push({ role: "user", content: deps.retryFinalMessage ?? defaultRetryFinalMessage });
    let msg: AssistantMsg;
    try {
      msg = await deps.chat(messages, undefined);
    } catch (err) {
      // the retry hop failed on the seller side — floor like any other seller failure
      return deps.onWrapUpFailure?.(err, reason) ?? defaultOnWrapUpFailure(err);
    }
    messages.push(msg);
    // a second prose answer floors for good
    return finalAnswer(msg.content, reason, deps);
  }
}

/**
 * The wrap-up phase, run when a research guard fires (spend cap or wall-clock deadline) — a
 * FRESH, small conversation, not the research transcript:
 *
 * - The input is data: the system prompt, the research notes verbatim, and the committed
 *   findings' titles. The research conversation is discarded: raw results are compaction
 *   stubs anyway, and a big input is what blew the seller's 40 s bound on the
 *   single-big-completion wrap-ups.
 * - **Commit hops (safety net, never the primary path)** — findings belong in the finding
 *   tool the moment they consolidate, during research. If a verified note was never
 *   committed, the model can commit it here (deps.wrapUpTools is offered so the citation
 *   rule stays satisfiable; the other paid tools are answered off — verification, not
 *   discovery). Natural termination: an answer without tool calls IS the final answer, so
 *   nothing-to-commit degenerates to a single hop.
 * - **Forced final hop** — if the hop limit is spent committing, one tool-less hop closes
 *   the narrative.
 *
 * Every wrap-up hop is a metered LLM call, deliberately allowed past the spend cap; the
 * overshoot is bounded by the hop limit and the paid-call budget.
 */
async function wrapUp<F>(deps: AgentDeps<F>, acc: RunAccumulators<F>, reason: StopReason): Promise<WrapUpFailure> {
  const maxWrapUpHops = deps.maxWrapUpHops ?? MAX_WRAPUP_HOPS;
  const maxWrapUpFetches = deps.maxWrapUpFetches ?? MAX_WRAPUP_FETCHES;
  const wrapUpTools = deps.wrapUpTools ?? [FETCH_URL_TOOL];
  const wrapUpToolNames = new Set(wrapUpTools.map((t) => t.function.name));
  const notes =
    acc.notes.length > 0
      ? acc.notes.map((n) => `- ${n.claim}${n.source_url ? ` (${n.source_url})` : ""}`).join("\n")
      : "(none)";
  const committed =
    acc.findings.length > 0
      ? acc.findings.map((f) => `- ${(f as { title?: string }).title ?? ""}`).join("\n")
      : "(none)";
  const menu: AgentTool[] = [noteFindingsTool, ...wrapUpTools, ...(deps.freeTools ?? [])];
  if (deps.findingTool) {
    menu.push(deps.findingTool);
  }
  const wrapUpMessage = deps.wrapUpMessage ?? defaultWrapUpMessage(deps, wrapUpTools);
  const messages: ChatMessage[] = [
    { role: "system", content: deps.systemPrompt },
    { role: "user", content: wrapUpMessage({ reason, notes, committed }) },
  ];
  // Compaction for the wrap-up too: a fetched verification page is raw input for one hop,
  // then a stub — without this, each commit hop re-bills every earlier fetch's ~6000 chars,
  // and the later hops creep toward the seller's 40 s bound.
  const wrapPaidResults: PaidResultRef[] = [];
  let wrapPaidCalls = 0;
  for (let hop = 1; hop <= maxWrapUpHops; hop++) {
    for (const r of wrapPaidResults) {
      if (hop - r.step >= 2) {
        r.message.content = COMPACTED_RESULT;
      }
    }
    let msg: AssistantMsg;
    try {
      msg = await deps.chat(messages, menu);
    } catch (err) {
      return deps.onWrapUpFailure?.(err, reason) ?? defaultOnWrapUpFailure(err);
    }
    messages.push(msg);
    const calls = msg.tool_calls ?? [];
    if (calls.length === 0) {
      // natural termination: the model's answer without tool calls IS the final answer
      return parseFinalWithRetry(deps, messages, msg.content, reason, true);
    }
    for (const tc of calls) {
      const free = await freeToolResult(tc, deps, acc);
      let content: string;
      if (free !== null) {
        content = free;
      } else if (wrapUpToolNames.has(tc.function.name) && wrapPaidCalls < maxWrapUpFetches) {
        // verification stays possible after research — the citation rule survives the wrap-up
        wrapPaidCalls++;
        content = await deps.execTool(tc);
      } else {
        content = JSON.stringify({
          status: "off",
          hint: "research is over — verification only, no new searches; the verification budget is exhausted",
        });
      }
      logToolCall(`wrap-up ${hop}`, tc, content, deps);
      const message: ChatMessage = { role: "tool", tool_call_id: tc.id, content };
      messages.push(message);
      if (free === null && wrapUpToolNames.has(tc.function.name)) {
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
    content: deps.forcedFinalMessage ?? defaultForcedFinalMessage(deps),
  });
  let msg: AssistantMsg;
  try {
    msg = await deps.chat(messages, undefined);
  } catch (err) {
    return deps.onWrapUpFailure?.(err, reason) ?? defaultOnWrapUpFailure(err);
  }
  return parseFinalWithRetry(deps, messages, msg.content, reason, true);
}

export async function runAgent<F>(deps: AgentDeps<F>): Promise<RunResult<F>> {
  const clock = deps.clock ?? Date.now;
  const startedAt = clock();
  const researchDeadlineMs = deps.researchDeadlineMs ?? RESEARCH_DEADLINE_MS;
  // Narrative-only rerun: no research loop at all — the wrap-up formulates from the given
  // state (a stored run's notes + committed findings). A clean formulation is "complete".
  if (deps.skipResearch) {
    const acc: RunAccumulators<F> = { notes: deps.skipResearch.notes, findings: deps.skipResearch.findings };
    const w = await wrapUp(deps, acc, "renarrate");
    const done = w.stoppedAt === "renarrate"; // the wrap-up reports the phase name on success
    return {
      answer: w.answer,
      findings: acc.findings,
      status: done ? "complete" : "incomplete",
      stoppedAt: done ? "done" : w.stoppedAt,
      notes: acc.notes,
    };
  }
  // Two guards bound the research phase: the spend cap (deps.spendCapped, read before every
  // paid call) and the wall-clock deadline — it also catches free-tool loops money would
  // never stop. Both end in the wrap-up phase, never a crash.
  const deadlineHit = () => clock() - startedAt >= researchDeadlineMs;
  const toolsAll: AgentTool[] = [...PAID_TOOLS, noteFindingsTool, ...(deps.freeTools ?? [])];
  if (deps.findingTool) {
    toolsAll.push(deps.findingTool);
  }
  const messages: ChatMessage[] = [
    { role: "system", content: deps.systemPrompt },
    { role: "user", content: deps.taskMessage },
  ];
  const acc: RunAccumulators<F> = {
    notes: [],
    findings: [], // finding-tool commits, in report order
  };
  const paidResults: PaidResultRef[] = []; // compaction targets
  let step = 0;

  // The loop runs until the model answers, the spend cap is hit or the deadline passes —
  // the deadline is the hard bound, so no hop counter is needed.
  while (true) {
    step++;
    // Compaction: raw paid results survive one full step, then drop.
    for (const r of paidResults) {
      if (step - r.step >= 2) {
        r.message.content = COMPACTED_RESULT;
      }
    }
    if (deps.spendCapped()) {
      const w = await wrapUp(deps, acc, "spend-cap");
      return {
        answer: w.answer,
        findings: acc.findings,
        status: "incomplete",
        stoppedAt: w.stoppedAt,
        notes: acc.notes,
      };
    }
    if (deadlineHit()) {
      const w = await wrapUp(deps, acc, "deadline");
      return {
        answer: w.answer,
        findings: acc.findings,
        status: "incomplete",
        stoppedAt: w.stoppedAt,
        notes: acc.notes,
      };
    }
    // The literature's remedy for under-calling consequential tools is an explicit "call it
    // now" instruction — injected at the decision point, because static prompt wording
    // saturates. Every 3rd step with noted candidates but zero commits, remind the model.
    if (deps.findingTool && step % 3 === 0 && acc.findings.length === 0 && acc.notes.length > 0) {
      messages.push({
        role: "user",
        content:
          `You have noted ${acc.notes.length} findings but committed none yet. Commit the verified ` +
          `ones NOW with ${deps.findingTool.function.name} — up to 3 per call — before searching further. Do not defer: ` +
          "the budget will end.",
      });
    }
    let msg: AssistantMsg;
    try {
      msg = await deps.chat(messages, toolsAll);
    } catch (err) {
      // A hard seller error mid-research floors instead of crashing the run: the result
      // keeps the notes and every committed finding (WAL-persisted by the caller), and the
      // run ends incomplete with the failure recorded — nothing was settled on a failed hop.
      const w = deps.onWrapUpFailure?.(err) ?? defaultOnWrapUpFailure(err);
      return {
        answer: w.answer,
        findings: acc.findings,
        status: "incomplete",
        stoppedAt: w.stoppedAt,
        notes: acc.notes,
      };
    }
    messages.push(msg);
    const toolCalls = msg.tool_calls ?? [];
    if (toolCalls.length === 0) {
      // natural termination: the model's answer without tool calls IS the final answer —
      // with one strict JSON-only retry hop before the unparseable floor (prose happens)
      const final = await parseFinalWithRetry(deps, messages, msg.content, "done", false);
      return {
        answer: final.answer,
        findings: acc.findings,
        status: final.stoppedAt === "done" ? "complete" : "incomplete",
        stoppedAt: final.stoppedAt,
        notes: acc.notes,
      };
    }
    for (const tc of toolCalls) {
      const free = await freeToolResult(tc, deps, acc);
      if (free !== null) {
        logToolCall(`step ${step}`, tc, free, deps);
        messages.push({ role: "tool", tool_call_id: tc.id, content: free });
        continue;
      }
      // Cap check per paid call, not per step: a step can carry many searches, and the
      // ledger updates with every settlement — the cap binds as soon as it is reached.
      const paid = deps.isPaidTool?.(tc) ?? true;
      const content =
        paid && deps.spendCapped()
          ? JSON.stringify({ status: "off", hint: "spend cap reached" })
          : await deps.execTool(tc);
      logToolCall(`step ${step}`, tc, content, deps);
      const message: ChatMessage = { role: "tool", tool_call_id: tc.id, content };
      messages.push(message);
      if (paid) {
        paidResults.push({ message, step });
      }
    }
  }
}
