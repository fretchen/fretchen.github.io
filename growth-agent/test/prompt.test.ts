/**
 * The prompt pipeline: prompts/growth.md is the source of truth, prompt.generated.ts the
 * compiled copy this toolchain can bundle (tsx/tsdown/vitest reject `?raw` imports), and
 * this test is the sync guard — a committed generated file must equal a fresh compile of its
 * markdown, so the two can never drift.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { compilePrompt, parsePromptFile, resolveIncludes, FRAGMENT_DIRS } from "../scripts/compile-prompt.mjs";
import { fillPrompt, planBlock, strategyBlock } from "../prompt.js";
import { GROWTH_PROMPT_MD } from "../prompt.generated.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const mdRaw = readFileSync(path.join(root, "prompts/growth.md"), "utf8");
const generatedRaw = readFileSync(path.join(root, "prompt.generated.ts"), "utf8");

describe("parsePromptFile", () => {
  it("strips frontmatter and keeps the body", () => {
    const parsed = parsePromptFile(mdRaw, "prompts/growth.md");
    expect(parsed.name).toBe("growth-weekly");
    expect(parsed.description.length).toBeGreaterThan(10);
    expect(parsed.body).not.toContain("---");
  });

  it("rejects malformed frontmatter loudly", () => {
    expect(() => parsePromptFile("no fences", "x.md")).toThrow(/missing opening/);
    expect(() => parsePromptFile("---\nname: t\n---\nbody", "x.md")).toThrow(/exactly name and description/);
    expect(() => parsePromptFile("---\nname: t\ndescription: d\n---\n", "x.md")).toThrow(/empty body/);
  });
});

describe("prompt compilation sync", () => {
  it("prompt.generated.ts equals a fresh compile of prompts/growth.md", () => {
    expect(generatedRaw).toBe(compilePrompt(mdRaw, "prompts/growth.md", "GROWTH_PROMPT_MD"));
  });

  it("the generated module exports the parsed body with includes resolved", () => {
    expect(GROWTH_PROMPT_MD).toBe(
      resolveIncludes(parsePromptFile(mdRaw, "prompts/growth.md").body, "prompts/growth.md", FRAGMENT_DIRS),
    );
    expect(GROWTH_PROMPT_MD).not.toContain("{{>");
  });
});

describe("resolveIncludes", () => {
  it("inlines a shared fragment from shared/agent-kit/prompts/fragments", () => {
    const resolved = resolveIncludes("before\n{{> final-json}}\nafter", "test.md", FRAGMENT_DIRS);
    expect(resolved).toContain("before\nAnswer EXCLUSIVELY with a JSON object");
    expect(resolved).toContain("after");
    expect(resolved).not.toContain("{{>");
  });

  it("resolves nested includes and throws on cycles and missing fragments", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "frag-"));
    writeFileSync(path.join(dir, "outer.md"), "outer\n{{> inner}}");
    writeFileSync(path.join(dir, "inner.md"), "inner-leaf");
    expect(resolveIncludes("{{> outer}}", "test.md", [dir])).toBe("outer\ninner-leaf");

    writeFileSync(path.join(dir, "a.md"), "{{> b}}");
    writeFileSync(path.join(dir, "b.md"), "{{> a}}");
    expect(() => resolveIncludes("{{> a}}", "test.md", [dir])).toThrow(/cycle: a -> b -> a/);

    expect(() => resolveIncludes("{{> does-not-exist}}", "prompts/x.md", [dir])).toThrow(/not found/);
  });
});

describe("fillPrompt", () => {
  const strategy = {
    content_pillars: ["p1"],
    channels: ["mastodon"],
    tone: "t",
    target_audience: "a",
    website_url: "https://fretchen.eu",
  };
  const plan = {
    items: [
      {
        page_url: "https://www.fretchen.eu/blog/7/",
        page_title: "T",
        page_description: "d",
        channel: "mastodon",
        scheduled_at: "2026-06-02T07:00:00.000Z",
      },
    ],
    diagnostics: {},
  };

  it("fills today, strategy and plan; no placeholders remain", () => {
    const filled = fillPrompt(GROWTH_PROMPT_MD, "2026-06-01", strategyBlock(strategy), planBlock(plan));
    expect(filled).toContain("Today is 2026-06-01");
    expect(filled).toContain("https://fretchen.eu");
    expect(filled).toContain("https://www.fretchen.eu/blog/7/");
    expect(filled).not.toContain("${TODAY}");
    expect(filled).not.toContain("${STRATEGY}");
    expect(filled).not.toContain("${PLAN}");
  });

  it("planBlock renders one line per item; empty plan says the pipeline is full", () => {
    expect(planBlock(plan)).toContain("channel: mastodon");
    expect(planBlock({ items: [] })).toContain("pipeline is full");
  });

  it("the prompt carries the tool contract and the final-answer shape", () => {
    expect(GROWTH_PROMPT_MD).toContain("commit_drafts");
    expect(GROWTH_PROMPT_MD).toContain("commit_insights");
    expect(GROWTH_PROMPT_MD).toContain("read_analytics");
    expect(GROWTH_PROMPT_MD).toContain("fetch_url");
    expect(GROWTH_PROMPT_MD).toContain("growth_opportunities");
    expect(GROWTH_PROMPT_MD).toContain("best_pages_for_social");
    expect(GROWTH_PROMPT_MD).toContain("max 500 characters");
    expect(GROWTH_PROMPT_MD).toContain("NO hashtags");
    // the final answer is narrative-only; insights ride commit_insights, not the answer
    expect(GROWTH_PROMPT_MD).toContain('{"narrative": "2-4 sentences: what you posted this week and why"}');
  });
});
