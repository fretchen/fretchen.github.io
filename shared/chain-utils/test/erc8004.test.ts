/**
 * Tests for the ERC-8004 reputation helpers: registry constants, the minimal ABI shape against
 * the canonical contract (erc-8004/erc-8004-contracts ReputationRegistry.json), and the
 * read/write wrappers' argument mapping (incl. the getSummary argument order — clientAddresses
 * BEFORE the tags — and the 0–100 reference-scale clamping).
 */

import { describe, test, expect, vi } from "vitest";
import { keccak256, toHex } from "viem";
import {
  ERC8004_REGISTRIES,
  ERC8004_AGENT_IDS,
  ReputationRegistryABI,
  REPUTATION_VALUE_DECIMALS,
  REPUTATION_MAX,
  readReputationSummary,
  postFeedback,
} from "../src/erc8004";

describe("registry constants", () => {
  test("pins the canonical Base mainnet deployments (erc-8004-contracts README)", () => {
    expect(ERC8004_REGISTRIES["eip155:8453"]).toEqual({
      identity: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
      reputation: "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63",
    });
    expect(ERC8004_REGISTRIES["eip155:84532"].reputation).toBe(
      "0x8004B663056A597Dffe9eCcC1965A193B7388713"
    );
  });

  test("pins the agent ids to eth/scripts/deployments/erc8004-agents-base.json", () => {
    expect(ERC8004_AGENT_IDS).toEqual({ genimg: 97598, llm: 97599, search: 97600 });
  });

  test("minimal ABI matches the canonical giveFeedback/getSummary signatures", () => {
    const give = ReputationRegistryABI.find((e) => e.name === "giveFeedback");
    expect(give?.inputs.map((i) => `${i.name}:${i.type}`)).toEqual([
      "agentId:uint256",
      "value:int128",
      "valueDecimals:uint8",
      "tag1:string",
      "tag2:string",
      "endpoint:string",
      "feedbackURI:string",
      "feedbackHash:bytes32",
    ]);
    const summary = ReputationRegistryABI.find((e) => e.name === "getSummary");
    // clientAddresses comes BEFORE the tags in the canonical ABI.
    expect(summary?.inputs.map((i) => `${i.name}:${i.type}`)).toEqual([
      "agentId:uint256",
      "clientAddresses:address[]",
      "tag1:string",
      "tag2:string",
    ]);
    expect(summary?.outputs.map((o) => `${o.name}:${o.type}`)).toEqual([
      "count:uint64",
      "summaryValue:int128",
      "summaryValueDecimals:uint8",
    ]);
  });
});

describe("readReputationSummary", () => {
  const makeClient = (ret: readonly [bigint | number, bigint, number]) => ({
    readContract: vi.fn().mockResolvedValue(ret),
  });

  test("maps the canonical return to count + 0-100 average", async () => {
    // count=4, summaryValue=340, decimals=0 → average 85.
    const client = makeClient([4n, 340n, 0]);
    const summary = await readReputationSummary(client, "eip155:8453", 97600, "x402", "");
    expect(summary).toEqual({ count: 4, average: 85 });
    expect(client.readContract).toHaveBeenCalledWith({
      address: ERC8004_REGISTRIES["eip155:8453"].reputation,
      abi: ReputationRegistryABI,
      functionName: "getSummary",
      args: [97600n, [], "x402", ""],
    });
  });

  test("no feedback → average null", async () => {
    const summary = await readReputationSummary(makeClient([0n, 0n, 0]), "eip155:8453", 97599);
    expect(summary).toEqual({ count: 0, average: null });
  });

  test("handles value decimals (summaryValueDecimals=1 → 855/10/3 ≈ 28.5)", async () => {
    const summary = await readReputationSummary(makeClient([3n, 855n, 1]), "eip155:8453", 97598);
    expect(summary).toEqual({ count: 3, average: 28.5 });
  });
});

describe("postFeedback", () => {
  const account = "0x000000000000000000000000000000000000dEaD" as const;

  test("writes giveFeedback with the 0-100 scale (valueDecimals=0) and keccak hash", async () => {
    const walletClient = { writeContract: vi.fn().mockResolvedValue("0xtx") };
    const fileBytes = new TextEncoder().encode('{"run":"2026-12-15"}');
    const hash = keccak256(toHex(fileBytes));

    const tx = await postFeedback(
      walletClient,
      "eip155:8453",
      {
        agentId: 97600,
        value: 100,
        tag1: "x402",
        tag2: "batch-settlement",
        endpoint: "https://web-agent.fretchen.eu/search",
        feedbackURI: "https://s3/…/ot/2026-12-15.json",
        feedbackHash: hash,
      },
      account
    );

    expect(tx).toBe("0xtx");
    expect(walletClient.writeContract).toHaveBeenCalledWith({
      address: ERC8004_REGISTRIES["eip155:8453"].reputation,
      abi: ReputationRegistryABI,
      functionName: "giveFeedback",
      args: [
        97600n,
        100n,
        REPUTATION_VALUE_DECIMALS,
        "x402",
        "batch-settlement",
        "https://web-agent.fretchen.eu/search",
        "https://s3/…/ot/2026-12-15.json",
        hash,
      ],
      account,
    });
  });

  test("rejects values outside the 0-100 reference scale before sending", async () => {
    const walletClient = { writeContract: vi.fn() };
    await expect(
      postFeedback(
        walletClient,
        "eip155:8453",
        {
          agentId: 1,
          value: REPUTATION_MAX + 1,
          tag1: "",
          tag2: "",
          endpoint: "",
          feedbackURI: "",
          feedbackHash: keccak256(toHex("x")),
        },
        account
      )
    ).rejects.toThrow(/outside the 0-100/);
    expect(walletClient.writeContract).not.toHaveBeenCalled();
  });
});
