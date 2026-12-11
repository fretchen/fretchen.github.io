/**
 * The digest agent loop lives in @fretchen/agent-kit (`runAgent` — the generic paid-tool
 * loop: compaction, spend-cap/deadline guards, wrap-up phase, notepad). This module keeps
 * the digest-specific parts and re-exports the kit's surface so the engine's call sites
 * (digest.ts, scripts, tests) keep their imports:
 *
 * - the listing-URL gate (a finding citing one of the digest's index pages is marked
 *   `urlIsListing` rather than trusted or dropped silently), and
 * - the digest wrap-up floor narratives (the kit's defaults are generic; the digests keep
 *   their exact texts, e.g. "re-run the digest").
 */
import type {
  AgentDeps as KitAgentDeps,
  FinalAnswer,
  RunResult as KitRunResult,
  WrapUpFailure,
} from "@fretchen/agent-kit";
import type { DigestFinding } from "./store.js";

export {
  MAX_WRAPUP_FETCHES,
  MAX_WRAPUP_HOPS,
  PAID_TOOLS,
  RESEARCH_DEADLINE_MS,
  TOOL_RESULT_CHARS,
  parseFinal,
  runAgent,
} from "@fretchen/agent-kit";
export type { AssistantMsg, ChatMessage, ToolCall, WrapUpFailure } from "@fretchen/agent-kit";

/** Loop-mechanics defaults (OT cadence) — the digest config overrides them per sector. */
export const WINDOW_DAYS = 14;

/** The final answer's contract: the narrative only. Findings do NOT ride the final answer —
 *  they are committed during research through report_finding, so the completion's size is
 *  decoupled from the finding count and the LLM seller's 40 s bound can no longer sink a
 *  large window. */
export type DigestResult = FinalAnswer;

export type AgentDeps = KitAgentDeps<DigestFinding>;
export type RunResult = KitRunResult<DigestFinding>;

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

// --- The digest wrap-up floor narratives --------------------------------------------------------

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
export function unparseableFloor(err: unknown): DigestResult {
  const detail = String((err as Error).message).slice(0, 200);
  return {
    narrative:
      `The model's final answer was not valid JSON (${detail}). Nothing further was charged. ` +
      "The research notes are preserved in this run artifact; re-run the digest.",
  };
}

/** Floor for a wrap-up hop that failed on the seller side (e.g. upstream 5xx): nothing was
 *  settled, and the notes are kept instead of crashing the run. */
export function wrapUpFailedFloor(err: unknown): DigestResult {
  const detail = String((err as Error).message).slice(0, 200);
  return {
    narrative:
      `The final wrap-up call failed on the seller side (${detail}). Nothing further was charged. ` +
      "The research notes are preserved in this run artifact; re-run the digest.",
  };
}

/** The digest's wrap-up failure floor, wired into the kit loop via deps.onWrapUpFailure. */
export const onWrapUpFailure = (err: unknown): WrapUpFailure =>
  String((err as Error).message).includes("40 s bound")
    ? { answer: WRAP_UP_TIMEOUT_FLOOR, stoppedAt: "wrap-up-timeout" }
    : { answer: wrapUpFailedFloor(err), stoppedAt: "wrap-up-failed" };
