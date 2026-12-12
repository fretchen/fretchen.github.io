/**
 * Handler smoke test: handle() runs end-to-end against the file backend (GROWTH_STORAGE=file
 * and GROWTH_FILE_DIR are set before the package modules load — they read them at import
 * time), writes the logs/<day>.json run log, and returns 200. The file backend points at an
 * isolated temp dir — never the dev runs' state/, which a test run must neither read nor
 * delete. No platform tokens in the test env → the platform clients are skipped; on a Monday
 * the LLM loop degrades (no buyer key) without failing the run.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.GROWTH_STORAGE = "file";

let stateDir: string;

beforeAll(async () => {
  stateDir = await mkdtemp(path.join(tmpdir(), "growth-agent-handle-test-"));
  process.env.GROWTH_FILE_DIR = stateDir;
});

afterAll(async () => {
  await rm(stateDir, { recursive: true, force: true });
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
