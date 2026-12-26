import { VENDOR_NAMES } from "./vendors.js";

/**
 * Loads a digest system prompt from its markdown source: `prompts/*.md` is the source of
 * truth, `*.generated.ts` the compiled copy the toolchain can bundle (tsx/tsdown/vitest all
 * choke on `?raw` imports — verified), and test/prompt.test.ts keeps the two in sync.
 *
 * Placeholders in the markdown are literal text (`${TODAY}`, `${WINDOW_DAYS}`, `${KNOWN}`,
 * `${MEMORY}`, `${VENDOR_LIST}`, and for the vendor deep-dive `${VENDOR}`) and are filled
 * here at call time, over the template the digest config supplies (digest-config.ts).
 */
export function fillPrompt(
  template: string,
  today: string,
  windowDays: number,
  known = "nothing yet",
  memory = "",
  vendor?: string,
  subjectArea?: string,
): string {
  let out = template
    .replaceAll("${TODAY}", today)
    .replaceAll("${WINDOW_DAYS}", String(windowDays))
    .replaceAll("${KNOWN}", known)
    .replaceAll("${MEMORY}", memory)
    .replaceAll("${VENDOR_LIST}", VENDOR_NAMES);
  if (vendor !== undefined) {
    out = out.replaceAll("${VENDOR}", vendor);
  }
  if (subjectArea !== undefined) {
    out = out.replaceAll("${SUBJECT_AREA}", subjectArea);
  }
  return out;
}
