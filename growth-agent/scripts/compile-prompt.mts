#!/usr/bin/env npx tsx
/**
 * Thin runner for the shared prompt compiler — the compiler itself (frontmatter parser +
 * `{{> fragment}}` include resolver) lives in @fretchen/agent-kit/compile-prompt as the single
 * source; this file only declares THIS package's prompt table and fragment dirs:
 *
 *   npm run compile-prompt
 *
 * prompts/growth.md compiles to the committed prompt.generated.ts module. test/prompt.test.ts
 * regenerates the file in memory and compares, so the committed generated module can never drift
 * from its markdown (fails CI otherwise).
 */
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  compilePrompt as compilePromptWithDirs,
  parsePromptFile,
  resolveIncludes,
} from "@fretchen/agent-kit/compile-prompt";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Where `{{> name}}` fragments are looked up: this package's prompts/fragments/ first, then the
 *  shared agent-kit fragments (compile-time assets, repo-relative — never via node_modules). */
export const FRAGMENT_DIRS = [
  path.join(here, "..", "prompts", "fragments"),
  path.join(here, "..", "..", "shared", "agent-kit", "prompts", "fragments"),
];

export { parsePromptFile, resolveIncludes };

/** compilePrompt with this package's fragment dirs bound (tests call the 3-arg form). */
export function compilePrompt(raw: string, source: string, exportName: string): string {
  return compilePromptWithDirs(raw, source, exportName, FRAGMENT_DIRS);
}

/** The growth prompt: markdown source -> committed generated module + exported name. */
const PROMPTS = [{ md: "prompts/growth.md", out: "prompt.generated.ts", exportName: "GROWTH_PROMPT_MD" }] as const;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const { md, out, exportName } of PROMPTS) {
    const raw = readFileSync(path.join(here, "..", md), "utf8");
    const outPath = path.join(here, "..", out);
    writeFileSync(outPath, compilePrompt(raw, md, exportName));
    console.log(`wrote ${outPath} from ${md}`);
  }
}
