/**
 * Loads the digest system prompt from its markdown source: `prompts/digest.md` is the source of
 * truth, `prompt.generated.ts` is the compiled copy the toolchain can bundle (tsx/tsdown/vitest
 * all choke on `?raw` imports — verified), and test/prompt.test.ts keeps the two in sync.
 *
 * Placeholders in the markdown are literal text (`${WINDOW_DAYS}`, `${MAX_FINDINGS}`,
 * `${TODAY}`) and are filled here at call time.
 */
import { DIGEST_PROMPT_MD } from "./prompt.generated.js";

export function fillPrompt(today: string, windowDays: number, maxFindings: number, known = "nothing yet"): string {
  return DIGEST_PROMPT_MD.replaceAll("${TODAY}", today)
    .replaceAll("${WINDOW_DAYS}", String(windowDays))
    .replaceAll("${MAX_FINDINGS}", String(maxFindings))
    .replaceAll("${KNOWN}", known);
}
