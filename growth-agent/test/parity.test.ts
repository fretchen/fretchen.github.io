/**
 * State-parity tests: the Zod schemas must round-trip the S3 state objects losslessly, so
 * `scw_js/growth_service.ts` (the growthapi approval function) and `website/types/growth.ts`
 * (the approval UI) keep reading/writing the same `growth-agent/*.json` after the TS port.
 *
 * Fixtures are hand-written snapshots of the live object shapes (all fields, including the
 * ones the website's TS types don't declare, e.g. platform_id). A parse → serialize
 * round-trip must deep-equal the original: no field dropped, added, renamed or defaulted.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { contentQueueSchema, insightsSchema, llmAnalysisSchema, performanceSchema, strategySchema } from "../models.js";

// registry_clean.json is written structurally by plan.ts (no model schema) — the parity
// check is shape-only here: urls + excluded_count survive a parse → serialize round-trip.
const registryCleanSchema = z.looseObject({
  urls: z.array(z.string()),
  excluded_count: z.number(),
});

const fixture = (name: string) => JSON.parse(readFileSync(path.join(__dirname, "fixtures", name), "utf8")) as unknown;

describe("state parity (fixtures round-trip losslessly)", () => {
  it("content_queue.json", () => {
    const original = fixture("content_queue.json");
    const parsed = contentQueueSchema.parse(original);
    expect(parsed).toEqual(original);
  });

  it("insights.json", () => {
    const original = fixture("insights.json");
    expect(insightsSchema.parse(original)).toEqual(original);
  });

  it("performance.json", () => {
    const original = fixture("performance.json");
    expect(performanceSchema.parse(original)).toEqual(original);
  });

  it("strategy.json", () => {
    const original = fixture("strategy.json");
    expect(strategySchema.parse(original)).toEqual(original);
  });

  it("registry_clean.json", () => {
    const original = fixture("registry_clean.json");
    expect(registryCleanSchema.parse(original)).toEqual(original);
  });

  it("llm_analysis.json", () => {
    const original = fixture("llm_analysis.json");
    expect(llmAnalysisSchema.parse(original)).toEqual(original);
  });

  it("serialize(parse(x)) is byte-stable (indent 2, like the Python model_dump_json)", () => {
    const original = fixture("content_queue.json");
    const once = JSON.stringify(contentQueueSchema.parse(original), null, 2);
    const twice = JSON.stringify(contentQueueSchema.parse(JSON.parse(once)), null, 2);
    expect(twice).toBe(once);
  });
});
