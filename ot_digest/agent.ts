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
 * - **Compaction** — a paid tool's raw result is replaced by a stub two hops after it arrived;
 *   the model sees the raw text for one hop, takes notes, and only the notes are re-billed.
 * - **Stop & answer** — when the spend cap or the hop budget is exhausted, one final no-tools
 *   hop ("answer now from your notes") instead of throwing. Cap exhaustion produces an
 *   `incomplete` artifact, never a crashed run.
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

export const MAX_HOPS = 12; // paid LLM calls per run
export const MAX_TOOL_CALLS = 24; // paid search/fetch calls per run
export const TOOL_RESULT_CHARS = 6000; // truncate each tool result before replaying it to the model
/** Loop-mechanics defaults (OT cadence) — the digest config overrides them per sector. */
export const WINDOW_DAYS = 14;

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
// Offered once the paid budget is cut: the free notepad stays so the model can note and answer.
const TOOLS_NOTES_ONLY: AgentTool[] = [noteFindingsTool];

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
}

interface PaidResultRef {
  message: ChatMessage;
  hop: number;
}

/**
 * Stop & answer: one final no-tools hop, so an exhausted budget ends in an answer, not an error.
 * Deliberately allowed past the spend cap — overshoot bounded by one metered call. The raw paid
 * results are all compacted first (the model answers from its notes, and the smaller input is
 * faster and cheaper); the output is the narrative alone — findings never ride the wrap-up. If the wrap-up hop
 * fails at all (twin's 40 s bound, upstream 5xx, …), the caller's floor keeps the notes instead
 * of crashing — a failed wrap-up settles nothing.
 */
async function wrapUp(
  deps: AgentDeps,
  messages: ChatMessage[],
  paidResults: PaidResultRef[],
  reason: "spend-cap" | "max-hops",
): Promise<{ digest: DigestResult; stoppedAt: StopReason }> {
  for (const r of paidResults) {
    r.message.content = COMPACTED_RESULT;
  }
  messages.push({
    role: "user",
    content: `Research budget exhausted (${reason}). Answer NOW with the JSON object — the narrative only; your findings are already reported (report_finding). Use your noted findings (note_findings); drop anything unverified.`,
  });
  try {
    const msg = await deps.chat(messages, undefined);
    return { digest: parseFinal(msg.content), stoppedAt: reason };
  } catch (err) {
    if (String((err as Error).message).includes("40 s bound")) {
      return { digest: WRAP_UP_TIMEOUT_FLOOR, stoppedAt: "wrap-up-timeout" };
    }
    if (err instanceof SyntaxError) {
      // A paid-for wrap-up that answers in prose must not crash the run — floor it like a
      // wrap-up timeout: notes kept, nothing further charged.
      return { digest: unparseableFloor(err), stoppedAt: "unparseable-answer" };
    }
    // Any other wrap-up failure (e.g. the seller's upstream 5xx, "Could not reach Mistral") also
    // settles nothing and must not crash the run: the notes are the valuable part of a
    // budget-exhausted run, so floor it the same way.
    return { digest: wrapUpFailedFloor(err), stoppedAt: "wrap-up-failed" };
  }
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
  const maxHops = MAX_HOPS;
  // The finding tool rides every menu the notepad rides — including the free menu offered
  // once the paid budget is cut (a finding reported late is still worth keeping).
  const toolsAll = deps.findingTool ? [...TOOLS_ALL, deps.findingTool] : TOOLS_ALL;
  const toolsNotesOnly = deps.findingTool ? [...TOOLS_NOTES_ONLY, deps.findingTool] : TOOLS_NOTES_ONLY;
  const messages: ChatMessage[] = [
    { role: "system", content: deps.systemPrompt },
    {
      role: "user",
      content: `Produce the digest for the last ${deps.windowDays ?? WINDOW_DAYS} days ending ${deps.today}. Use search_web and fetch_url for the research.`,
    },
  ];
  const notes: NoteFinding[] = [];
  const findings: DigestFinding[] = []; // report_finding commits, in report order
  const paidResults: PaidResultRef[] = []; // compaction targets
  let toolCallsUsed = 0;

  for (let hop = 1; hop <= maxHops; hop++) {
    // Compaction: raw paid results survive one full hop, then drop (website/utils/toolLoop.ts).
    for (const r of paidResults) {
      if (hop - r.hop >= 2) {
        r.message.content = COMPACTED_RESULT;
      }
    }
    if (deps.spendCapped()) {
      const w = await wrapUp(deps, messages, paidResults, "spend-cap");
      return { digest: w.digest, findings, status: "incomplete", stoppedAt: w.stoppedAt, notes };
    }
    // The paid tools come off the menu once their budget is cut; the notepad and the finding
    // tool stay.
    const cutOff = toolCallsUsed >= MAX_TOOL_CALLS;
    const msg = await deps.chat(messages, cutOff ? toolsNotesOnly : toolsAll);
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
          findings,
          status: "incomplete",
          stoppedAt: "unparseable-answer",
          notes,
        };
      }
      return {
        digest,
        findings,
        status: cutOff ? "incomplete" : "complete",
        stoppedAt: cutOff ? "tool-cap" : "done",
        notes,
      };
    }
    for (const tc of toolCalls) {
      if (tc.function.name === "note_findings") {
        // free and local — the findings live in the conversation as this call's own arguments
        const args = JSON.parse(tc.function.arguments) as Record<string, unknown>;
        const result = validateFindings(args);
        if (result.status === "ok") {
          notes.push(...readFindings(args));
        }
        messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(result) });
        continue;
      }
      if (deps.findingTool && tc.function.name === deps.findingTool.function.name) {
        if (!deps.validateFindingCall) {
          messages.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({ status: "invalid", reason: "finding validation is not wired" }),
          });
          continue;
        }
        // Free and local — one finding per call, strictly validated; an invalid call is fed
        // back with its reason so the model can correct it in the next hop. The accepted
        // finding lives in this run's accumulation (and in the conversation's call args).
        let result: string;
        try {
          const finding = deps.validateFindingCall(JSON.parse(tc.function.arguments));
          findings.push(finding);
          result = JSON.stringify({ status: "ok", recorded: findings.length });
        } catch (err) {
          result = JSON.stringify({ status: "invalid", reason: String((err as Error).message).slice(0, 300) });
        }
        messages.push({ role: "tool", tool_call_id: tc.id, content: result });
        continue;
      }
      // Over budget: answered, not an error (assistant pattern — a call the model makes anyway is
      // not run, and not paid).
      let content: string;
      if (toolCallsUsed >= MAX_TOOL_CALLS || deps.spendCapped()) {
        content = JSON.stringify({ status: "off", hint: "paid-tool budget exhausted" });
      } else {
        toolCallsUsed++;
        content = await deps.execPaid(tc);
      }
      const message: ChatMessage = { role: "tool", tool_call_id: tc.id, content };
      messages.push(message);
      paidResults.push({ message, hop });
    }
  }
  const w = await wrapUp(deps, messages, paidResults, "max-hops");
  return { digest: w.digest, findings, status: "incomplete", stoppedAt: w.stoppedAt, notes };
}
