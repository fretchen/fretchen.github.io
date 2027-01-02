/**
 * Tests for the ERC-8004 reputation helpers: the 0–100 scoring, the per-seller posting, the
 * run-id idempotency, failure isolation (a failed post never throws), and the snapshot reader's
 * null-on-absent/garbage behavior.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { keccak256, toHex } from "viem";
import {
  FileStore,
  REPUTATION_SNAPSHOT_KEY,
  feedbackFileHash,
  postRunFeedback,
  readReputationSnapshot,
} from "../src/index.js";
import { ERC8004_AGENT_IDS, ERC8004_REGISTRIES } from "@fretchen/chain-utils";

async function makeStore() {
  const dir = await mkdtemp(path.join(tmpdir(), "agent-kit-reputation-"));
  return { store: new FileStore(dir), dir };
}

const baseOpts = (store: FileStore, overrides: Record<string, unknown> = {}) => ({
  store,
  walletClient: { writeContract: vi.fn().mockResolvedValue("0xtx") },
  runId: "ot/2026-12-15",
  sellers: [
    { service: "search" as const, endpoint: "https://web-agent.fretchen.eu/search" },
    { service: "llm" as const, endpoint: "https://llm-agent.fretchen.eu/" },
  ],
  paidCalls: 4,
  settledCalls: 3,
  feedbackURI: "https://s3.example/ot/2026-12-15.json",
  feedbackHash: keccak256(toHex('{"run":"2026-12-15"}')),
  ...overrides,
});

describe("feedbackFileHash", () => {
  it("is keccak256 of the file bytes (string input encoded as UTF-8)", () => {
    const bytes = new TextEncoder().encode('{"a":1}');
    expect(feedbackFileHash(bytes)).toBe(keccak256(toHex(bytes)));
    expect(feedbackFileHash('{"a":1}')).toBe(keccak256(toHex(bytes)));
  });
});

describe("postRunFeedback", () => {
  let store: FileStore;
  beforeEach(async () => {
    ({ store } = await makeStore());
  });

  it("posts one giveFeedback per paid seller, value = 0-100 success ratio (3/4 → 75)", async () => {
    const opts = baseOpts(store);
    const result = await postRunFeedback(opts);

    expect(result).toMatchObject({ status: "posted", agents: ["search", "llm"], errors: [] });
    expect(opts.walletClient.writeContract).toHaveBeenCalledTimes(2);
    for (const [i, service] of ["search", "llm"].entries()) {
      expect(opts.walletClient.writeContract).toHaveBeenNthCalledWith(
        i + 1,
        expect.objectContaining({
          address: ERC8004_REGISTRIES["eip155:8453"].reputation,
          functionName: "giveFeedback",
          args: [
            BigInt(ERC8004_AGENT_IDS[service]),
            75n,
            0,
            "x402",
            "batch-settlement",
            expect.any(String),
            opts.feedbackURI,
            opts.feedbackHash,
          ],
        }),
      );
    }
  });

  it("is idempotent per run id — a re-run of the same window posts nothing", async () => {
    const opts = baseOpts(store);
    await postRunFeedback(opts);
    const again = await postRunFeedback(baseOpts(store, { walletClient: opts.walletClient }));
    expect(again).toEqual({ status: "skipped", reason: "already-posted" });
    expect(opts.walletClient.writeContract).toHaveBeenCalledTimes(2); // unchanged
  });

  it("skips silently when the run had no paid calls", async () => {
    const result = await postRunFeedback(baseOpts(store, { paidCalls: 0, settledCalls: 0 }));
    expect(result).toEqual({ status: "skipped", reason: "no-paid-calls" });
  });

  it("never throws on a corrupt state file — garbage reads as nothing-posted", async () => {
    await store.put("reputation/feedback-state.json", "not json", { contentType: "application/json" });
    const opts = baseOpts(store);
    // Must neither throw nor skip: both sellers post despite the unreadable state.
    const result = await postRunFeedback(opts);
    expect(result).toMatchObject({ status: "posted", agents: ["search", "llm"], errors: [] });
    expect(opts.walletClient.writeContract).toHaveBeenCalledTimes(2);
  });

  it("records the run id only when at least one post succeeded — total failure retries", async () => {
    const writeContract = vi.fn().mockRejectedValue(new Error("insufficient funds for gas"));
    const opts = baseOpts(store, { walletClient: { writeContract } });

    const first = await postRunFeedback(opts);
    expect(first).toMatchObject({
      status: "posted",
      agents: [],
      errors: expect.arrayContaining([expect.stringContaining("insufficient funds")]),
    });
    expect(writeContract).toHaveBeenCalledTimes(2); // both sellers attempted

    // The failed window is NOT consumed: the same run id posts again on a retry.
    const second = await postRunFeedback(baseOpts(store, { walletClient: { writeContract } }));
    expect(second).toMatchObject({ status: "posted", agents: [], errors: expect.any(Array) });
    expect(writeContract).toHaveBeenCalledTimes(4);
  });

  it("redacts the RPC URL (credential embedded) from collected error strings — CWE-532", async () => {
    // viem chain errors carry the full endpoint URL — with the Alchemy key in the path —
    // and these strings go straight into Cockpit/Loki logs (the 2027-01-02 leak).
    const url = "https://base-mainnet.g.alchemy.com/v2/HYPEMc-SECRET";
    process.env.RPC_URL_EIP155_8453 = url;
    try {
      const writeContract = vi
        .fn()
        .mockRejectedValue(new Error(`HTTP request failed.\n\nURL: ${url}\nVersion: viem@2.58.14`));
      const { errors } = await postRunFeedback(baseOpts(store, { walletClient: { writeContract } }));
      expect(errors.join(" ")).not.toContain("HYPEMc-SECRET");
      expect(errors.join(" ")).toContain("[rpc-url]");
    } finally {
      delete process.env.RPC_URL_EIP155_8453;
    }
  });

  it("never throws: a failing seller post is collected, the others still post", async () => {
    const writeContract = vi.fn().mockRejectedValueOnce(new Error("rpc down")).mockResolvedValue("0xtx");
    const result = await postRunFeedback(baseOpts(store, { walletClient: { writeContract } }));
    expect(result).toMatchObject({ status: "posted", agents: ["llm"], errors: ["search: rpc down"] });
  });
});

describe("readReputationSnapshot", () => {
  it("returns null when the snapshot is absent", async () => {
    const { store, dir } = await makeStore();
    expect(await readReputationSnapshot(store)).toBeNull();
    await rm(dir, { recursive: true, force: true });
  });

  it("parses a valid snapshot and nulls garbage", async () => {
    const { store, dir } = await makeStore();
    await store.put(
      REPUTATION_SNAPSHOT_KEY,
      JSON.stringify({
        updatedAt: "2026-12-15T00:00:00Z",
        agents: { search: { count: 3, average: 85 } },
      }),
      { contentType: "application/json" },
    );
    expect(await readReputationSnapshot(store)).toEqual({
      updatedAt: "2026-12-15T00:00:00Z",
      agents: { search: { count: 3, average: 85 } },
    });

    await store.put(REPUTATION_SNAPSHOT_KEY, "not json", { contentType: "application/json" });
    expect(await readReputationSnapshot(store)).toBeNull();
    await rm(dir, { recursive: true, force: true });
  });
});
