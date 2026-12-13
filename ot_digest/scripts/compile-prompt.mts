#!/usr/bin/env npx tsx
/**
 * Compiles every prompts/*.md into its committed *.generated.ts module — one prompt per
 * digest (digest.md -> OT, fi-digest.md -> FI).
 *
 * Each prompt lives in Markdown (SKILL.md-shaped: `name`/`description` frontmatter above the
 * body), like the website assistant's prompts in website/prompts/ — but this package's toolchain
 * (tsx dev, tsdown bundle, Node cron) does not support vite-style `?raw` imports, so the file is
 * compiled to a plain TS string literal instead. Run after editing any markdown:
 *
 *   npm run compile-prompt
 *
 * A body line of the form `{{> fragment-name}}` is replaced by the fragment's markdown body
 * (see shared/agent-kit/prompts/fragments/ — resolved recursively, cycle-checked, missing
 * fragment = compile error). Placeholders like ${KNOWN} inside fragments are left untouched;
 * fillPrompt runs on the compiled string later.
 *
 * test/prompt.test.ts regenerates each file in memory and compares, so a committed
 * generated module can never drift from its markdown (fails CI otherwise).
 *
 * Mirrored by growth-agent/scripts/compile-prompt.mts — keep the two in sync.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));

/** Where `{{> name}}` fragments are looked up: the package's own prompts/fragments/ first,
 *  then the shared agent-kit fragments (compile-time assets, read via the repo-relative path —
 *  never via node_modules). */
const DEFAULT_FRAGMENT_DIRS = [
  path.join(here, "..", "prompts", "fragments"),
  path.join(here, "..", "..", "shared", "agent-kit", "prompts", "fragments"),
];

/** A line that is exactly an include directive: `{{> fragment-name}}`. */
const INCLUDE_LINE = /^\s*\{\{>\s*([a-zA-Z0-9-]+)\s*\}\}\s*$/;

/** Every digest prompt: markdown source -> committed generated module + exported name. */
const PROMPTS = [
  { md: "prompts/digest.md", out: "prompt.generated.ts", exportName: "DIGEST_PROMPT_MD" },
  { md: "prompts/fi-digest.md", out: "fi-prompt.generated.ts", exportName: "FI_DIGEST_PROMPT_MD" },
  {
    md: "prompts/vendor-deepdive.md",
    out: "vendor-deepdive-prompt.generated.ts",
    exportName: "VENDOR_DEEPDIVE_PROMPT_MD",
  },
] as const;

export interface PromptFile {
  name: string;
  description: string;
  body: string;
}

/**
 * Strict single-purpose frontmatter parser, mirrored from website/utils/prompts.ts: exactly
 * `name` and `description` as single-line values between `---` fences. Anything else throws
 * with the source path, so a malformed file fails at compile time, never ships its frontmatter
 * as prompt text.
 */
export function parsePromptFile(raw: string, source: string): PromptFile {
  const lines = raw.split("\n");
  if (lines[0] !== "---") throw new Error(`Prompt file ${source}: missing opening ---`);
  const closing = lines.indexOf("---", 1);
  if (closing === -1) throw new Error(`Prompt file ${source}: missing closing ---`);

  const fields = new Map<string, string>();
  for (const line of lines.slice(1, closing)) {
    const match = /^([a-zA-Z]+): (.+)$/.exec(line);
    if (!match) throw new Error(`Prompt file ${source}: malformed frontmatter line "${line}"`);
    if (fields.has(match[1])) throw new Error(`Prompt file ${source}: duplicate field "${match[1]}"`);
    fields.set(match[1], match[2]);
  }
  if (fields.size !== 2 || !fields.has("name") || !fields.has("description")) {
    throw new Error(`Prompt file ${source}: expected exactly name and description`);
  }
  for (const [key, value] of fields) {
    if (!value.trim()) throw new Error(`Prompt file ${source}: empty ${key}`);
  }

  const body = lines
    .slice(closing + 1)
    .join("\n")
    .trim();
  if (!body) throw new Error(`Prompt file ${source}: empty body`);

  return { name: fields.get("name")!, description: fields.get("description")!, body };
}

/**
 * Resolve line-based `{{> name}}` includes in a prompt body: each include line is replaced by
 * the fragment's body, recursively. A cycle or a missing fragment throws with the chain, so a
 * broken prompt fails at compile time, never ships half-resolved.
 */
export function resolveIncludes(
  body: string,
  source: string,
  fragmentDirs: string[] = DEFAULT_FRAGMENT_DIRS,
  seen: string[] = [],
): string {
  return body
    .split("\n")
    .map((line) => {
      const match = INCLUDE_LINE.exec(line);
      if (!match) return line;
      const name = match[1];
      if (seen.includes(name)) {
        throw new Error(`Prompt include cycle: ${[...seen, name].join(" -> ")} (included from ${source})`);
      }
      const file = fragmentDirs.map((dir) => path.join(dir, `${name}.md`)).find((f) => existsSync(f));
      if (!file) {
        throw new Error(
          `Prompt include {{> ${name}}} not found in: ${fragmentDirs.join(", ")} (included from ${source})`,
        );
      }
      const fragment = readFileSync(file, "utf8").trim();
      return resolveIncludes(fragment, file, fragmentDirs, [...seen, name]);
    })
    .join("\n");
}

/** The prompt body (includes resolved) as a committed TS module (JSON.stringify escapes
 *  backticks/quotes safely). */
export function compilePrompt(
  raw: string,
  source: string,
  exportName: string,
  fragmentDirs: string[] = DEFAULT_FRAGMENT_DIRS,
): string {
  const { body } = parsePromptFile(raw, source);
  const resolved = resolveIncludes(body, source, fragmentDirs);
  return (
    `// GENERATED by scripts/compile-prompt.mts from ${source} — do not edit by hand.\n` +
    `// After editing the markdown, regenerate with: npm run compile-prompt\n` +
    `export const ${exportName} = ${JSON.stringify(resolved)};\n`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const { md, out, exportName } of PROMPTS) {
    const raw = readFileSync(path.join(here, "..", md), "utf8");
    const outPath = path.join(here, "..", out);
    writeFileSync(outPath, compilePrompt(raw, md, exportName));
    console.log(`wrote ${outPath} from ${md}`);
  }
}
