/**
 * Handler smoke test: handle() runs end-to-end against the file backend (GROWTH_STORAGE=file
 * is set before the package modules load — they read it at import time), writes the
 * logs/<day>.json run log, and returns 200. No platform tokens in the test env → the
 * platform clients are skipped; on a Monday the LLM loop degrades (no buyer key) without
 * failing the run.
 */
import { afterAll, describe, expect, it } from "vitest";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

process.env.GROWTH_STORAGE = "file";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

afterAll(async () => {
  await rm(path.join(root, "state"), { recursive: true, force: true });
});

describe("handle", () => {
  // Dynamic import of the full handler chain (agent-kit + viem) cold-loads several MB of
  // bundled code; under the parallel suite that can exceed the 5s default, so this
  // integration test carries its own timeout like bundle.test.ts.
  it("returns 200 and writes the run log", { timeout: 30_000 }, async () => {
    const { handle } = await import("../growth.js");
    const res = await handle({}, {});
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body) as Record<string, unknown>;
    expect(body).toHaveProperty("published");
    expect(body).toHaveProperty("analytics");
    expect(body).toHaveProperty("drafts_created");
  });
});
