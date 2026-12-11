/**
 * claimedAmountForClaims — the claim batch's moved value, derived from on-chain state.
 *
 * What is pinned here is the SEMANTIC: a claim's `totalClaimed` is a cumulative target,
 * and the moved escrow is `highest target − on-chain already-claimed` per distinct
 * channel — never the sum of the targets (that would double-count on every repeat
 * sweep, the phantom-spend failure mode the settle response's `amount` exists to
 * prevent). The chain read itself is mocked (viem's createPublicClient, the same
 * pattern as x402_fee.test.ts): what matters is the one batched multicall and the
 * arithmetic on its results.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const { multicall } = vi.hoisted(() => ({ multicall: vi.fn() }));

vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    createPublicClient: vi.fn(() => ({ multicall })),
  };
});

import { claimedAmountForClaims } from "../../src/facilitator/x402_claim_amount.js";
import { BATCH_SETTLEMENT_ADDRESS } from "@x402/evm";

const NETWORK = "eip155:84532";

/** A valid EIP-712 ChannelConfig — the same struct the contract hashes into channelId. */
function channelConfig(salt: string) {
  return {
    payer: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    payerAuthorizer: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    receiver: "0x209693Bc6afc0C5328bA36FaF03C514EF312287C",
    receiverAuthorizer: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    token: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    withdrawDelay: 86400,
    salt: `0x${salt}`,
  };
}

/** One claim on the given channel config. */
function claim(config: ReturnType<typeof channelConfig>, totalClaimed: string) {
  return { voucher: { channel: config }, totalClaimed };
}

/** On-chain `channels()` returns [balance, totalClaimed] per requested channelId. */
function state(balance: bigint, totalClaimed: bigint) {
  return [balance, totalClaimed];
}

describe("claimedAmountForClaims", () => {
  beforeEach(() => {
    multicall.mockReset();
  });

  it("reports the target minus the on-chain already-claimed total for one channel", async () => {
    const config = channelConfig("01".repeat(32));
    multicall.mockResolvedValue([state(50000n, 3000n)]);

    const amount = await claimedAmountForClaims([claim(config, "12000")], NETWORK);

    expect(amount).toBe(9000n);
  });

  it("reads the whole batch in one multicall against the batch-settlement contract", async () => {
    const config = channelConfig("02".repeat(32));
    multicall.mockResolvedValue([state(50000n, 0n)]);

    await claimedAmountForClaims([claim(config, "12000")], NETWORK);

    expect(multicall).toHaveBeenCalledTimes(1);
    const call = multicall.mock.calls[0]![0] as {
      contracts: Array<{ address: string; functionName: string }>;
      allowFailure: boolean;
    };
    expect(call.contracts).toHaveLength(1);
    expect(call.contracts[0]!.address).toBe(BATCH_SETTLEMENT_ADDRESS);
    expect(call.contracts[0]!.functionName).toBe("channels");
    // A partial read must fail, not silently report half the batch's deltas.
    expect(call.allowFailure).toBe(false);
  });

  it("sums the deltas of distinct channels, in first-seen order", async () => {
    const first = channelConfig("03".repeat(32));
    const second = channelConfig("04".repeat(32));
    multicall.mockResolvedValue([state(50000n, 3000n), state(9000n, 500n)]);

    const amount = await claimedAmountForClaims(
      [claim(first, "12000"), claim(second, "8000")],
      NETWORK,
    );

    expect(amount).toBe(9000n + 7500n);
  });

  it("uses a repeated channel's highest target once — never the sum of its targets", async () => {
    // The contract applies a batch's claims in order and no-ops any target not above the
    // running total, so a channel's moved value is (highest target − pre-batch total).
    const config = channelConfig("05".repeat(32));
    multicall.mockResolvedValue([state(50000n, 3000n)]);

    const amount = await claimedAmountForClaims(
      [claim(config, "5000"), claim(config, "12000")],
      NETWORK,
    );

    expect(multicall.mock.calls[0]![0].contracts).toHaveLength(1);
    expect(amount).toBe(9000n);
  });

  it("clamps a no-op claim (target at or below the on-chain total) to zero", async () => {
    // Such a claim still charges the facilitator fee, but moves nothing on-chain —
    // the receipt must not report a negative or fabricated charge.
    const config = channelConfig("06".repeat(32));
    multicall.mockResolvedValue([state(50000n, 12000n)]);

    const amount = await claimedAmountForClaims([claim(config, "12000")], NETWORK);

    expect(amount).toBe(0n);
  });

  it("degrades to null when the chain read fails — the settlement must proceed", async () => {
    const config = channelConfig("07".repeat(32));
    multicall.mockRejectedValue(new Error("RPC unavailable"));

    const amount = await claimedAmountForClaims([claim(config, "12000")], NETWORK);

    expect(amount).toBeNull();
  });

  it("degrades to null on a malformed claim rather than throwing", async () => {
    const config = channelConfig("08".repeat(32));
    multicall.mockResolvedValue([state(50000n, 3000n)]);

    // A non-numeric totalClaimed would make BigInt() throw; the SDK's own claim
    // execution would reject the same payload, but this module must never be the
    // thing that blocks a settlement over a receipt field.
    const amount = await claimedAmountForClaims([claim(config, "not-a-number")], NETWORK);

    expect(amount).toBeNull();
  });

  it("refuses batches larger than the SDK's own per-batch claim cap — before any work", async () => {
    // Remediation for the security review's LOW CWE-400 (2026-01): /settle is
    // unauthenticated, and an oversized attacker-crafted claims array would otherwise
    // buy O(N) EIP-712 hashing plus an O(N)-entry multicall with one request, all
    // wasted when the SDK's signature simulation rejects the batch right after.
    const config = channelConfig("09".repeat(32));
    const claims = Array.from({ length: 101 }, (_, i) => claim(config, `${5000 + i}`));

    const amount = await claimedAmountForClaims(claims, NETWORK);

    expect(amount).toBeNull();
    // The refusal must short-circuit BEFORE the hashing and the chain read.
    expect(multicall).not.toHaveBeenCalled();
  });

  it("derives for a batch at exactly the cap — legitimate SDK batches are never larger", async () => {
    const config = channelConfig("0a".repeat(32));
    multicall.mockResolvedValue([state(50000n, 3000n)]);
    const claims = Array.from({ length: 100 }, (_, i) => claim(config, `${5000 + i}`));

    const amount = await claimedAmountForClaims(claims, NETWORK);

    // One distinct channel, targets 5000–5099: the highest target wins (the max
    // semantics re-pinned at the cap boundary) minus the on-chain already-claimed.
    expect(amount).toBe(5099n - 3000n);
    expect(multicall).toHaveBeenCalledTimes(1);
  });
});
