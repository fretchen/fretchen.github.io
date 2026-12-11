/**
 * The final answer's contract for the kit's agents, and its parser. The narrative only:
 * structured results ride the finding tool during the loop, never the final answer, so the
 * completion's size is decoupled from the result count and the LLM seller's completion bound
 * can no longer sink a large window.
 */

export interface FinalAnswer {
  narrative: string;
}

/** Parses the model's final answer — strict JSON, fences tolerated defensively. */
export function parseFinal<T = FinalAnswer>(content: unknown): T {
  const raw = typeof content === "string" ? content : "";
  const cleaned = raw
    .replace(/^```(?:json)?/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  return JSON.parse(cleaned) as T;
}
