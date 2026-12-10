/**
 * x402 Facilitator — Claimed-Amount Derivation
 *
 * The one thing the SDK's batch-settlement claim settle does NOT return is the amount it
 * moved: `executeClaimWithSignature()` broadcasts `claimWithSignature(claims, sig)` and
 * reports only the transaction hash, while a claim's `totalClaimed` is a cumulative
 * TARGET ("claim this channel up to X in total"), not the value moved. The contract reads
 * `if (vc.totalClaimed <= ch.totalClaimed) return;` — the escrow a claim moves is
 * `target − ch.totalClaimed`, the channel's on-chain already-claimed total, which is not
 * derivable from `payload.claims` alone.
 *
 * This module completes the reference implementation's own pattern on that gap. Where the
 * SDK fills the settle response's `amount`, it is always the value the transaction
 * actually moved, always from on-chain evidence: `executeSettle()` parses the `Settled`
 * event, refunds diff the channel state pre/post, and the spec (docs.x402.org →
 * SettlementResponse) defines the field as the *actual settled amount* (the `upto`
 * scheme's "server charges less than the max and reports the real charge"). Reporting
 * the cumulative target instead would double-count on every repeat sweep — the same
 * phantom-spend failure mode the field exists to prevent.
 *
 * Cost: ONE batched read per claim batch (`multicall` over the batch's distinct
 * channels) before the settlement broadcasts. The claim path is cron-only (llmx402cron,
 * ≤100 claims per batch by the SDK's maxClaimsPerBatch), so this never lands on a
 * per-request hot path. A failed read degrades to `null` — the caller then omits
 * `amount` and logs — because an informational field must never block a settlement
 * the seller's own fee gate already cleared.
 *
 * The cap below turns that "cron-only, ≤100" assumption into an enforced bound:
 * /settle is unauthenticated, and an oversized attacker-crafted claims array would
 * otherwise buy O(N) EIP-712 hashing plus an O(N)-entry multicall with a single
 * request, all wasted when the SDK's signature simulation rejects the batch right
 * after (the security review's LOW CWE-400, 2026-01). Refusing degrades the receipt
 * only — the settlement itself proceeds exactly as before.
 */

import { createPublicClient, http } from "@fretchen/chain-utils";
import { BATCH_SETTLEMENT_ADDRESS } from "@x402/evm";
import { computeChannelId } from "@x402/evm/batch-settlement/client";
import { getChainConfig, getRpcUrl } from "./chain_utils";
import { logger } from "../logger";

/**
 * The batch-settlement contract's channel-state read, minimal fragment. Same pattern as
 * ERC20_FEE_ABI in x402_fee.ts: declare only what is called, never import the SDK's
 * internal chunk (batchSettlementABI is not exported from a public entry point).
 */
const CHANNELS_ABI = [
  {
    type: "function",
    name: "channels",
    stateMutability: "view",
    inputs: [{ name: "channelId", type: "bytes32" }],
    outputs: [
      { name: "balance", type: "uint128" },
      { name: "totalClaimed", type: "uint128" },
    ],
  },
] as const;

/**
 * A batch-settlement claim as it arrives in a settle payload, read as loosely as
 * `x402_settle.ts` reads the same array (the SDK owns the strict shape; by the time this
 * runs, `classifyBatchSettlement` has already admitted the payload as a claim command).
 */
export interface ClaimInput {
  voucher?: { channel?: Record<string, unknown> };
  totalClaimed?: unknown;
}

/** The EIP-712 ChannelConfig the SDK's `computeChannelId` hashes (see its ChannelConfig type). */
type ChannelConfig = Parameters<typeof computeChannelId>[0];

/**
 * The SDK channel manager's own per-batch claim cap (`maxClaimsPerBatch`, default 100):
 * every legitimate, SDK-driven claim batch is within it, so refusing larger batches
 * costs no real caller the receipt — while an unauthenticated /settle caller loses the
 * O(N) amplification of the derivation's hashing and chain reads.
 */
const MAX_CLAIMS_FOR_AMOUNT = 100;

/**
 * The value a claim batch will move on-chain, in atomic units of the settled token:
 * Σ over the batch's distinct channels of `max(0, highest claim target − on-chain
 * totalClaimed)`.
 *
 * - "Highest target" per channel: the contract applies a batch's claims in order and
 *   no-ops any whose `totalClaimed` is not above the channel's running total, so the
 *   value moved for a channel is its highest target minus the pre-batch on-chain total
 *   — never the sum of the individual targets.
 * - Clamped at 0 per channel: a claim whose target is at or below the on-chain total is
 *   a silent no-op on-chain (it still charges the facilitator fee), and a negative
 *   "amount" is not a thing the wire type can even express.
 * - Null on ANY failure (RPC read, malformed claim): the caller omits `amount` and the
 *   settlement proceeds — a receipt's missing line must not cost the seller their claim.
 */
export async function claimedAmountForClaims(
  claims: ClaimInput[],
  network: string,
): Promise<bigint | null> {
  try {
    // Short-circuits BEFORE any hashing or reading: the whole point of the cap is that an
    // oversized batch buys nothing. Degrades to an amount-less receipt, like every other
    // failure here — the settlement itself proceeds.
    if (claims.length > MAX_CLAIMS_FOR_AMOUNT) {
      logger.warn(
        { claims: claims.length, cap: MAX_CLAIMS_FOR_AMOUNT },
        "Claim batch exceeds the amount-derivation cap — omitting amount from the settle response",
      );
      return null;
    }

    // Per-channel highest target, in first-seen order (the multicall's contract order).
    const targets = new Map<string, bigint>();
    for (const claim of claims) {
      // The SDK's own id derivation — the contract hashes the same EIP-712 struct, and a
      // local re-implementation would drift from it exactly the way the enriched-refund
      // bypass once drifted from the SDK's dispatch predicates.
      const channelId = computeChannelId(claim.voucher?.channel as ChannelConfig, network);
      const target = BigInt(claim.totalClaimed as string);
      const current = targets.get(channelId);
      if (current === undefined || target > current) {
        targets.set(channelId, target);
      }
    }

    const config = getChainConfig(network);
    const publicClient = createPublicClient({
      chain: config.chain,
      transport: http(getRpcUrl(network)),
    });

    // One round-trip for the whole batch. allowFailure: false — a partial read is worse
    // than none: half the channels' deltas would silently masquerade as the full amount.
    const states = await publicClient.multicall({
      contracts: [...targets.keys()].map((channelId) => ({
        address: BATCH_SETTLEMENT_ADDRESS,
        abi: CHANNELS_ABI,
        functionName: "channels",
        args: [channelId as `0x${string}`],
      })),
      allowFailure: false,
    });

    // Both iterations are in the Map's insertion order, which is also the multicall's
    // contract order — states[i] pairs with the i-th target by construction.
    let moved = 0n;
    let i = 0;
    for (const target of targets.values()) {
      const onchainTotalClaimed = states[i]![1] as bigint;
      if (target > onchainTotalClaimed) {
        moved += target - onchainTotalClaimed;
      }
      i++;
    }
    return moved;
  } catch (error) {
    logger.warn(
      { err: error as Error, network },
      "Could not read channel state for the claim amount — omitting amount from the settle response",
    );
    return null;
  }
}
