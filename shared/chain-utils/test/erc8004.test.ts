/**
 * Tests for the ERC-8004 reputation helpers: registry constants, the minimal ABI shape against
 * the canonical contract (erc-8004/erc-8004-contracts ReputationRegistry.json), and the
 * read/write wrappers' argument mapping (incl. the getSummary argument order — clientAddresses
 * BEFORE the tags — and the 0–100 reference-scale clamping).
 */

import { describe, test, expect, vi } from "vitest";
import { keccak256, toHex, createWalletClient, http, nonceManager, parseTransaction } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { base } from "viem/chains";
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
    const clients = ReputationRegistryABI.find((e) => e.name === "getClients");
    expect(clients?.inputs.map((i) => `${i.name}:${i.type}`)).toEqual(["agentId:uint256"]);
    expect(clients?.outputs.map((o) => o.type)).toEqual(["address[]"]);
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
  /** A client mock that answers getClients with `clients` and getSummary with `ret`. */
  const makeClient = (
    clients: readonly string[],
    ret: readonly [bigint | number, bigint, number]
  ) => ({
    readContract: vi.fn(async ({ functionName }: { functionName: string }) =>
      functionName === "getClients" ? clients : ret
    ),
  });

  test("clients-first: getClients, then getSummary with the resolved authors", async () => {
    // count=4, summaryValue=340, decimals=0 → average 85.
    const client = makeClient(["0xA", "0xB", "0xC", "0xD"], [4n, 340n, 0]);
    const summary = await readReputationSummary(client, "eip155:8453", 97600, "x402", "");
    expect(summary).toEqual({ count: 4, average: 85 });
    expect(client.readContract).toHaveBeenCalledWith({
      address: ERC8004_REGISTRIES["eip155:8453"].reputation,
      abi: ReputationRegistryABI,
      functionName: "getClients",
      args: [97600n],
    });
    expect(client.readContract).toHaveBeenCalledWith({
      address: ERC8004_REGISTRIES["eip155:8453"].reputation,
      abi: ReputationRegistryABI,
      functionName: "getSummary",
      // NEVER an empty list — the deployed registry reverts on one.
      args: [97600n, ["0xA", "0xB", "0xC", "0xD"], "x402", ""],
    });
  });

  test("an agent with no clients short-circuits to count 0 — no getSummary call at all", async () => {
    // The live contract reverts "clientAddresses required" on [], so zero clients must
    // never reach getSummary.
    const client = makeClient([], [0n, 0n, 0]);
    const summary = await readReputationSummary(client, "eip155:8453", 97599);
    expect(summary).toEqual({ count: 0, average: null });
    expect(client.readContract).toHaveBeenCalledTimes(1); // getClients only
  });

  test("handles value decimals (summaryValueDecimals=1 → 855/10/3 ≈ 28.5)", async () => {
    const summary = await readReputationSummary(
      makeClient(["0xA", "0xB", "0xC"], [3n, 855n, 1]),
      "eip155:8453",
      97598
    );
    expect(summary).toEqual({ count: 3, average: 28.5 });
  });
});

describe("postFeedback", () => {
  test("writes giveFeedback with the 0-100 scale (valueDecimals=0) and keccak hash", async () => {
    const walletClient = { writeContract: vi.fn().mockResolvedValue("0xtx") };
    const fileBytes = new TextEncoder().encode('{"run":"2026-12-15"}');
    const hash = keccak256(toHex(fileBytes));

    const tx = await postFeedback(walletClient, "eip155:8453", {
      agentId: 97600,
      value: 100,
      tag1: "x402",
      tag2: "batch-settlement",
      endpoint: "https://web-agent.fretchen.eu/search",
      feedbackURI: "https://s3/…/ot/2026-12-15.json",
      feedbackHash: hash,
    });

    expect(tx).toBe("0xtx");
    // No `account` override: an address string would demote the walletClient's local
    // account to a JSON-RPC account and switch the wire to eth_sendTransaction.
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
    });
  });

  test("rejects values outside the 0-100 reference scale before sending", async () => {
    const walletClient = { writeContract: vi.fn() };
    await expect(
      postFeedback(walletClient, "eip155:8453", {
        agentId: 1,
        value: REPUTATION_MAX + 1,
        tag1: "",
        tag2: "",
        endpoint: "",
        feedbackURI: "",
        feedbackHash: keccak256(toHex("x")),
      })
    ).rejects.toThrow(/outside the 0-100/);
    expect(walletClient.writeContract).not.toHaveBeenCalled();
  });

  /**
   * WIRE-POLICY TEST — the seam the old stubs hid. A real viem walletClient (local
   * account, http transport) against a strict third-party RPC that rejects
   * `eth_sendTransaction` outright, exactly like Alchemy ("Unsupported method:
   * eth_sendTransaction on BASE_MAINNET") and mainnet.base.org's request filter do.
   * Pin: the write must sign LOCALLY and broadcast `eth_sendRawTransaction` —
   * `eth_sendTransaction` may never touch the wire. This is the regression test for
   * the 2027-01-01 feedback failure (both giveFeedback txs 400-rejected by Alchemy
   * after an `account:` address override silently switched viem to node-held signing).
   */
  test("signs locally and broadcasts eth_sendRawTransaction against a strict RPC", async () => {
    const sent: { method: string; params: unknown[] }[] = [];
    const rpc = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params: unknown[];
      };
      sent.push({ method: body.method, params: body.params });
      const ok = (result: unknown) =>
        new Response(JSON.stringify({ id: body.id, jsonrpc: "2.0", result }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      const fail = (message: string) =>
        new Response(
          JSON.stringify({ id: body.id, jsonrpc: "2.0", error: { code: -32601, message } }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      switch (body.method) {
        // The strict-provider contract: node-held signing is refused.
        case "eth_sendTransaction":
          return fail("Unsupported method: eth_sendTransaction on BASE_MAINNET");
        // Standard reads every RPC answers; values only need to be plausible.
        case "eth_chainId":
          return ok("0x2105");
        case "eth_getTransactionCount":
          return ok("0x1");
        case "eth_estimateGas":
          return ok("0x33450");
        case "eth_maxPriorityFeePerGas":
          return ok("0x3b9aca00");
        case "eth_gasPrice":
          return ok("0x3b9aca00");
        case "eth_blockNumber":
          return ok("0x1");
        case "eth_getBlockByNumber":
          return ok({
            number: "0x1",
            hash: "0x" + "ab".repeat(32),
            parentHash: "0x" + "cd".repeat(32),
            nonce: "0x0000000000000000",
            sha3Uncles: "0x" + "ef".repeat(32),
            logsBloom: "0x" + "0".repeat(512),
            transactionsRoot: "0x" + "12".repeat(32),
            stateRoot: "0x" + "34".repeat(32),
            receiptsRoot: "0x" + "56".repeat(32),
            miner: "0x0000000000000000000000000000000000000000",
            difficulty: "0x0",
            extraData: "0x",
            gasLimit: "0x1c9c380",
            gasUsed: "0x0",
            timestamp: "0x68440000",
            baseFeePerGas: "0x5f5e100",
            transactions: [],
          });
        case "eth_sendRawTransaction":
          return ok("0x" + "ef".repeat(32));
        default:
          return fail(`test RPC: unexpected method ${body.method}`);
      }
    }) as unknown as typeof fetch;

    const walletClient = createWalletClient({
      account: privateKeyToAccount("0x" + "11".repeat(32)),
      chain: base,
      transport: http("https://rpc.test", { fetchFn: rpc }),
    });

    const tx = await postFeedback(walletClient, "eip155:8453", {
      agentId: 97600,
      value: 90,
      tag1: "x402",
      tag2: "batch-settlement",
      endpoint: "https://web-agent.fretchen.eu/search",
      feedbackURI: "https://s3/…/ot/2027-01-01.json",
      feedbackHash: keccak256(toHex("x")),
    });

    const methods = sent.map((r) => r.method);
    // The regression pin, both directions:
    expect(methods).not.toContain("eth_sendTransaction");
    expect(methods).toContain("eth_sendRawTransaction");
    // The broadcast carries a locally-SIGNED EIP-1559 transaction (type-2 RLP),
    // not an unsigned request object — eth_sendTransaction would have failed on it.
    const raw = sent.find((r) => r.method === "eth_sendRawTransaction")?.params[0];
    expect(raw).toMatch(/^0x02[a-f0-9]+$/);
    expect(tx).toBe("0x" + "ef".repeat(32));
  });

  /**
   * NONCE-RACE TEST — the 2027-01-02 production failure. A run posts one giveFeedback per
   * seller back-to-back from the same wallet; the second post's `eth_getTransactionCount`
   * returned a STALE pending nonce (the provider had not yet counted the first broadcast),
   * so both txs signed nonce 0 and the node refused the second ("nonce too low: next nonce
   * 1, tx nonce 0" — the same race the facilitator's fee pull hit on 2026-09-28). Pin: with
   * viem's nonceManager on the account, consecutive posts consume incrementing nonces
   * in-process even when the RPC's pending view is stale.
   */
  test("consecutive posts consume incrementing nonces against a stale pending view", async () => {
    const sent: { method: string; params: unknown[] }[] = [];
    let nextNonce = 0;
    const rpc = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
        params: unknown[];
      };
      sent.push({ method: body.method, params: body.params });
      const ok = (result: unknown) =>
        new Response(JSON.stringify({ id: body.id, jsonrpc: "2.0", result }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      const fail = (message: string) =>
        new Response(
          JSON.stringify({ id: body.id, jsonrpc: "2.0", error: { code: -32000, message } }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        );
      switch (body.method) {
        // The production race: the provider's pending view lags the mempool —
        // it keeps answering 0 even after the first broadcast.
        case "eth_getTransactionCount":
          return ok("0x0");
        case "eth_sendRawTransaction": {
          const tx = parseTransaction(body.params[0] as `0x${string}`);
          if (tx.nonce < nextNonce) {
            return fail(`nonce too low: next nonce ${nextNonce}, tx nonce ${tx.nonce}`);
          }
          nextNonce = tx.nonce + 1;
          return ok("0x" + "ef".repeat(32));
        }
        case "eth_sendTransaction":
          return fail("Unsupported method: eth_sendTransaction on BASE_MAINNET");
        case "eth_chainId":
          return ok("0x2105");
        case "eth_estimateGas":
          return ok("0x33450");
        case "eth_maxPriorityFeePerGas":
          return ok("0x3b9aca00");
        case "eth_gasPrice":
          return ok("0x3b9aca00");
        case "eth_blockNumber":
          return ok("0x1");
        case "eth_getBlockByNumber":
          return ok({
            number: "0x1",
            hash: "0x" + "ab".repeat(32),
            parentHash: "0x" + "cd".repeat(32),
            nonce: "0x0000000000000000",
            sha3Uncles: "0x" + "ef".repeat(32),
            logsBloom: "0x" + "0".repeat(512),
            transactionsRoot: "0x" + "12".repeat(32),
            stateRoot: "0x" + "34".repeat(32),
            receiptsRoot: "0x" + "56".repeat(32),
            miner: "0x0000000000000000000000000000000000000000",
            difficulty: "0x0",
            extraData: "0x",
            gasLimit: "0x1c9c380",
            gasUsed: "0x0",
            timestamp: "0x68440000",
            baseFeePerGas: "0x5f5e100",
            transactions: [],
          });
        default:
          return fail(`test RPC: unexpected method ${body.method}`);
      }
    }) as unknown as typeof fetch;

    // The module singleton, exactly as production wires it (ot_digest, facilitator):
    // its in-memory state is keyed by address+chain, and this test's throwaway key
    // differs from every other test's, so nothing leaks across them.
    const walletClient = createWalletClient({
      account: privateKeyToAccount("0x" + "22".repeat(32), { nonceManager }),
      chain: base,
      transport: http("https://rpc.test", { fetchFn: rpc }),
    });

    const feedback = (agentId: number) =>
      postFeedback(walletClient, "eip155:8453", {
        agentId,
        value: 80,
        tag1: "x402",
        tag2: "batch-settlement",
        endpoint: "https://web-agent.fretchen.eu/search",
        feedbackURI: "https://s3/…/ot/2027-01-02.json",
        feedbackHash: keccak256(toHex("x")),
      });
    await feedback(97599); // llm
    await feedback(97600); // search

    const raws = sent
      .filter((r) => r.method === "eth_sendRawTransaction")
      .map((r) => parseTransaction(r.params[0] as `0x${string}`));
    expect(raws.map((tx) => tx.nonce)).toEqual([0, 1]);
  });
});
