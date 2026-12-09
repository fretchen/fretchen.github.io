/**
 * The prompt pipeline: prompts/digest.md is the source of truth, prompt.generated.ts the
 * compiled copy this toolchain can bundle (tsx/tsdown/vitest reject `?raw` imports), and this
 * test is the sync guard — the committed generated file must equal a fresh compile of the
 * markdown, so the two can never drift.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compilePrompt, parsePromptFile } from "../scripts/compile-prompt.mjs";
import { fillPrompt } from "../prompt.js";
import { DIGEST_PROMPT_MD } from "../prompt.generated.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const mdRaw = readFileSync(path.join(root, "prompts/digest.md"), "utf8");
const generatedRaw = readFileSync(path.join(root, "prompt.generated.ts"), "utf8");

describe("parsePromptFile", () => {
  it("strips frontmatter and keeps the body", () => {
    const parsed = parsePromptFile(mdRaw, "prompts/digest.md");
    expect(parsed.name).toBe("ot-digest");
    expect(parsed.description.length).toBeGreaterThan(10);
    expect(parsed.body.startsWith("You are a security researcher")).toBe(true);
    expect(parsed.body).not.toContain("---");
  });

  it("rejects malformed frontmatter loudly", () => {
    expect(() => parsePromptFile("no fences", "x.md")).toThrow(/missing opening/);
    expect(() => parsePromptFile("---\nname: t\n---\nbody", "x.md")).toThrow(/exactly name and description/);
    expect(() => parsePromptFile("---\nname: t\ndescription: d\nbogus line\n---\nbody", "x.md")).toThrow(/malformed/);
    expect(() => parsePromptFile("---\nname: t\ndescription: d\n---\n", "x.md")).toThrow(/empty body/);
  });
});

describe("prompt compilation sync", () => {
  it("prompt.generated.ts equals a fresh compile of prompts/digest.md", () => {
    expect(generatedRaw).toBe(compilePrompt(mdRaw, "prompts/digest.md"));
  });

  it("the generated module exports the parsed body", () => {
    expect(DIGEST_PROMPT_MD).toBe(parsePromptFile(mdRaw, "prompts/digest.md").body);
  });
});

describe("fillPrompt", () => {
  it("fills today, window and cap placeholders", () => {
    const filled = fillPrompt("2026-12-15", 14, 10);
    expect(filled).toContain("ending 2026-12-15");
    expect(filled).toContain("last 14 days");
    expect(filled).toContain("At most 10 findings");
    expect(filled).not.toContain("${TODAY}");
    expect(filled).not.toContain("${WINDOW_DAYS}");
    expect(filled).not.toContain("${MAX_FINDINGS}");
    expect(filled).not.toContain("${KNOWN}");
  });

  it("injects the known-catalog context and defaults it to 'nothing yet'", () => {
    const known = "- CVE-2026-80304 — Sungrow, EYE-SV600 data logger, published 2026-11-30";
    const filled = fillPrompt("2026-12-15", 14, 10, known);
    expect(filled).toContain("Already in the catalog");
    expect(filled).toContain(known);
    expect(filled).not.toContain("nothing yet");
    // the report-vs-catalog rule rides along
    expect(filled).toContain("the digest reports the window's events");
    // default: an empty catalog renders as "nothing yet"
    expect(fillPrompt("2026-12-15", 14, 10)).toContain("nothing yet");
  });

  it("carries the audience, narrative and schema rules", () => {
    const filled = fillPrompt("2026-12-15", 14, 10);
    expect(filled).toContain("NOT security experts");
    expect(filled).toContain("big picture");
    expect(filled).toContain("no signs of");
    expect(filled).toContain("3-5 short blocks");
    expect(filled).toContain("www.fretchen.eu/ot");
    expect(filled).toContain("no CVSS scores");
    expect(filled).toContain("ONE finding");
    expect(filled).toContain('"vendor"');
    expect(filled).toContain('"product"');
    expect(filled).toContain('"severity"');
    expect(filled).toContain('"exploited"');
  });
});
