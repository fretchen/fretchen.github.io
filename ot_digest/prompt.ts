/**
 * Loads a digest system prompt from its markdown source: `prompts/*.md` is the source of
 * truth, `*.generated.ts` the compiled copy the toolchain can bundle (tsx/tsdown/vitest all
 * choke on `?raw` imports — verified), and test/prompt.test.ts keeps the two in sync.
 *
 * Placeholders in the markdown are literal text (`${TODAY}`, `${WINDOW_DAYS}`,
 * `${MAX_FINDINGS}`, `${KNOWN}`) and are filled here at call time, over the template the
 * digest config supplies (digest-config.ts).
 */
export function fillPrompt(
  template: string,
  today: string,
  windowDays: number,
  maxFindings: number,
  known = "nothing yet",
): string {
  return template
    .replaceAll("${TODAY}", today)
    .replaceAll("${WINDOW_DAYS}", String(windowDays))
    .replaceAll("${MAX_FINDINGS}", String(maxFindings))
    .replaceAll("${KNOWN}", known);
}
