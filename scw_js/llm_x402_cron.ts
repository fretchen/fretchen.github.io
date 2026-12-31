import { logger } from "./logger.js";
import {
  createPublicClient,
  getSettlementTokens,
  getViemChain,
  getRpcUrl,
  http,
  ERC8004_AGENT_IDS,
  readReputationSummary,
  type SettlementTokenInfo,
} from "@fretchen/chain-utils";
import { putS3Object } from "@fretchen/s3-utils";
import {
  createLLMResourceServer,
  createFacilitatorClient,
  getBatchSettlementNetworks,
  getFacilitatorFeeConfig,
  useEnhancedRefundRequirements,
  resyncChannelState,
  // fee_config's math: the cron's test mocks @fretchen/x402-server with importOriginal, so
  // this stays the real implementation — it is the very logic under test.
  facilitatorFeeFor,
  LOW_ALLOWANCE_CLAIMS,
  type FacilitatorFeeConfig,
} from "@fretchen/x402-server";
import type { Channel } from "@x402/evm/batch-settlement/server";
import type { ScwEvent } from "./types.js";

const ERC20_ALLOWANCE_ABI = [
  {
    name: "allowance",
    type: "function",
    stateMutability: "view",
    inputs: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
    ],
    outputs: [{ name: "", type: "uint256" }],
  },
] as const;

function isHexAddress(addr: unknown): addr is `0x${string}` {
  return typeof addr === "string" && /^0x[a-fA-F0-9]{40}$/.test(addr);
}

/**
 * How long a channel must sit untouched before the cooperative refund sweep returns its
 * unspent escrow to the payer.
 *
 * Kept below WITHDRAW_DELAY_SECONDS (86400) on purpose: the buyers page promises escrow is
 * "withdrawable after ~24 hours", and that unilateral exit should be the worst case, not the
 * only way out. Sweeping at 6h means a channel that goes quiet is normally refunded long
 * before anyone needs to wait out the delay themselves.
 */
const REFUND_IDLE_SECS = Number(process.env.LLM_REFUND_IDLE_SECONDS ?? "21600");

interface NetworkResult {
  network: string;
  /** The stablecoin these channels are in — claims run once per (network, token). */
  asset: string;
  claims?: number;
  settled?: boolean;
  /** Idle channels cooperatively refunded this run. */
  refunds?: number;
  /** Set when the refund sweep failed; never masks an otherwise successful claim. */
  refundError?: string;
  /** How many more claims the current fee approval covers, when it could be read. */
  feeAllowanceClaimsLeft?: number;
  /** Cached channel records that disagreed with the chain and were corrected. Reported, not
   *  escalated: the repair is the design, but drift means something upstream is wrong. */
  driftCorrected?: number;
  /** Fully-claimed idle channel records deleted this run — the sweep's garbage collection.
   *  A repair working, not a fault: the payer has no escrow left on those channels. */
  garbageCollected?: number;
  /** Channels whose balance the payer has fully signed away in vouchers while the chain still
   *  holds money the claim did not move — neither refundable nor claimed. A fault: the run
   *  reports 500 for it. */
  anomalousChannels?: string[];
  /** Escrow this token's channels still hold (deposits minus what has been claimed out), in
   *  the token's atomic units. Context for the check below, not a condition of its own. */
  escrowHeld?: string;
  /** Channels that should have been refunded by now and were not — see assertSweptClean. */
  stuckChannels?: string[];
  /** Post-condition escrow read failed (transient S3 stall) — shown, not paged; next run re-verifies. */
  checkError?: string;
  error?: string;
}

/**
 * The sweep's own post-condition: after a run, no channel idle past `REFUND_IDLE_SECS` should
 * still be holding refundable escrow.
 *
 * This is the check that would have caught the incident this file's comments describe, and it
 * would have caught it without anyone knowing what was wrong. Refunds failed for four unrelated
 * reasons over the same period — a stale cached `balance`, a stale `refundNonce`, a
 * `refund_transaction_failed` on Base, a `withdraw_delay_mismatch` on Base Sepolia — and every one
 * of them presents identically here: escrow that should have gone home and did not. A check
 * written against the *outcome* survives the causes.
 *
 * Deliberately binary, with no threshold to tune: either the sweep did its job or it did not.
 */
function findStuckChannels(channels: Channel[]): string[] {
  const idleBefore = Date.now() - REFUND_IDLE_SECS * 1000;
  return channels
    .filter((c) => c.lastRequestTimestamp < idleBefore)
    .filter((c) => BigInt(c.balance) > BigInt(c.chargedCumulativeAmount))
    .map((c) => c.channelId);
}

/**
 * How many more claims this receiver's approval of `token` for the facilitator covers. The fee
 * is charged in the token the claim settles in, so each token has its own approval.
 *
 * Why this exists: `claim`/`settle` skip `/verify` entirely, so — unlike the `exact`
 * scheme, which gets `remainingSettlements` back from every verify — this path has no
 * built-in early warning. Without this check the approval simply runs out one day and
 * claims start failing with `insufficient_fee_allowance`, with nothing said beforehand.
 *
 * Advisory only: returns null rather than throwing on any RPC or decoding failure, so a
 * bad reading can never cost us a claim.
 */
async function readFeeAllowanceClaimsLeft(
  receiver: `0x${string}`,
  network: string,
  coin: SettlementTokenInfo,
  fee: FacilitatorFeeConfig,
): Promise<number | null> {
  const feePerClaim = facilitatorFeeFor(fee, network, coin.address, coin.decimals);
  if (feePerClaim === null) {
    // The facilitator publishes no per-token fee for this token (an old build, pre-`assets`):
    // the nominal 6-decimal figure would be 10¹² off for EURe, so no number beats a wrong one.
    return null;
  }
  try {
    const publicClient = createPublicClient({
      chain: getViemChain(network),
      transport: http(getRpcUrl(network)),
    });
    const allowance = await publicClient.readContract({
      address: coin.address,
      abi: ERC20_ALLOWANCE_ABI,
      functionName: "allowance",
      args: [receiver, fee.recipient],
    });
    return Number(allowance / feePerClaim);
  } catch (err) {
    logger.debug({ err, network }, "Could not read fee allowance — skipping the low-balance check");
    return null;
  }
}

/**
 * The public-read reputation snapshot the sellers' root pages display: one `getSummary` per
 * registered agent (tag bucket "x402"), written to the shared bucket as `reputation.json`.
 * Best effort — a failure here must never fail the claim sweep, so the caller wraps it.
 */
const REPUTATION_SNAPSHOT_KEY = "reputation.json";

async function refreshReputationSnapshot(): Promise<void> {
  const network = "eip155:8453";
  const publicClient = createPublicClient({
    chain: getViemChain(network),
    transport: http(getRpcUrl(network)),
  });
  const agents: Record<string, { count: number; average: number | null }> = {};
  for (const [service, agentId] of Object.entries(ERC8004_AGENT_IDS)) {
    try {
      agents[service] = await readReputationSummary(publicClient, network, agentId, "x402", "");
    } catch (err) {
      logger.warn({ err, service }, "Could not read reputation summary — reporting empty");
      agents[service] = { count: 0, average: null };
    }
  }
  await putS3Object(
    REPUTATION_SNAPSHOT_KEY,
    JSON.stringify({ updatedAt: new Date().toISOString(), agents }),
    { contentType: "application/json", acl: "public-read", cacheControl: "public, max-age=300" },
  );
  logger.info({ agents }, "Reputation snapshot refreshed");
}

/**
 * Scheduled sweep: claims accumulated vouchers and settles claimed funds to the
 * receiver wallet, for every batch-settlement network and every stablecoin on it. Reads the same S3
 * `ChannelStorage` that `sc_llm_x402.ts` writes to — this is the only place
 * batch-settlement channels actually move funds on-chain (per-message vouchers
 * settled by the handler are a local bookkeeping commit only, no chain tx).
 */
export async function handle(
  _: ScwEvent,
  _context: unknown,
): Promise<{ statusCode: number; headers: Record<string, string>; body: string }> {
  const headers = { "Content-Type": "application/json" };

  const receiverAddress = process.env.NFT_WALLET_PUBLIC_KEY;
  if (!receiverAddress || !isHexAddress(receiverAddress)) {
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({
        error:
          "Service provider address not configured or invalid. Set NFT_WALLET_PUBLIC_KEY to a 0x-prefixed 40-hex-char address.",
      }),
    };
  }

  let claimSchemeFor: ReturnType<typeof createLLMResourceServer>["claimSchemeFor"];
  try {
    ({ claimSchemeFor } = createLLMResourceServer(receiverAddress));
  } catch (err) {
    logger.error({ err }, "Failed to configure batch-settlement resource server");
    return {
      statusCode: 500,
      headers,
      body: JSON.stringify({ error: "Server configuration error" }),
    };
  }

  const facilitatorClient = createFacilitatorClient();
  const results: NetworkResult[] = [];

  // Null when the facilitator charges no fee (or could not be reached) — then there is no
  // allowance to run out and the check below is skipped entirely.
  const feeConfig = await getFacilitatorFeeConfig();

  // Every token the sellers offer on the network (`getSettlementTokens`: USDC, EURC and EURe
  // on Base) — each token's channels are claimed separately. A token missing here would leave
  // its channels' escrow unclaimed forever, so this must read the same list the 402s offer.
  for (const network of getBatchSettlementNetworks()) {
    for (const coin of getSettlementTokens(network)) {
      // Pass the token explicitly on EVERY network, not just Optimism. Omitting it makes
      // the SDK fall back to its `DEFAULT_STABLECOINS` registry, which still has no
      // "eip155:10" entry (see BATCH_SETTLEMENT_NETWORKS in x402_server.ts) and throws
      // "No default asset configured for network eip155:10" — and would pick USDC for a EURC
      // channel anyway.
      const token = coin.address;
      const asset = coin.symbol;

      // Checked BEFORE the claim, deliberately: if the claim is about to fail for lack of
      // allowance, this is the run where the warning is most needed.
      let claimsLeft: number | null = null;
      if (feeConfig) {
        claimsLeft = await readFeeAllowanceClaimsLeft(receiverAddress, network, coin, feeConfig);
        if (claimsLeft !== null && BigInt(claimsLeft) < LOW_ALLOWANCE_CLAIMS) {
          logger.warn(
            {
              network,
              asset,
              claimsLeft,
              receiver: receiverAddress,
              spender: feeConfig.recipient,
              token,
            },
            `Fee allowance nearly exhausted — approve more ${asset} for the facilitator, or claims ` +
              "will start failing with insufficient_fee_allowance",
          );
        }
      }

      try {
        // Per-(network, token) scheme: its storage lists only this network's prefix AND only this
        // token's channels. The manager claims every channel `list()` returns and settles them in
        // its one token, so another chain's — or another token's — channels in the batch would
        // make the whole claim revert or be refused (see S3ChannelStorage).
        const scheme = claimSchemeFor(network, token);
        const manager = scheme.createChannelManager(
          facilitatorClient,
          network as `${string}:${string}`,
          token,
        );
        const { claims, settle } = await manager.claimAndSettle();
        logger.info({ network, asset, claims, settle }, "claimAndSettle completed");

        // Cooperative refund of channels that have gone quiet, after the claim so the two
        // stay independent: refunding a channel with outstanding vouchers would otherwise be
        // submitted as an enriched refund (multicall([claim, refund])) and tangle the fee
        // accounting. Own try/catch, so a refund failure never hides a good claim.
        let refunds: number | undefined;
        let refundError: string | undefined;
        let driftCorrected: number | undefined;
        let garbageCollected: number | undefined;
        let anomalousChannels: string[] | undefined;
        try {
          // The SDK builds a refund entirely from the stored record — amount, candidate filter and
          // signing nonce — and all three are caches that have gone stale in production. A stale
          // `balance` skips a funded channel or computes a negative amount; a stale `refundNonce`
          // signs against a nonce the chain already consumed, which reverts and, because the SDK's
          // refund loop has no per-channel catch, blocks every other refund in the sweep behind it.
          // 2.08 USDC accumulated that way. See resyncChannelState.
          const synced = await resyncChannelState(scheme.getStorage(), network);
          driftCorrected = synced.filter((s) => s.corrected).length;
          if (driftCorrected > 0) {
            // Warn, not info: the repair working is the design, but a record that disagreed with
            // the chain means something upstream wrote it wrong. The stale refundNonce was being
            // corrected on every run, at info level, while refunds failed for weeks.
            logger.warn(
              { network, asset, driftCorrected, of: synced.length },
              "Cached channel state had drifted from the chain and was corrected",
            );
          }
          // The SDK builds refund requirements with `extra: {}`, which the facilitator rejects
          // as receiver_authorizer_mismatch. Applied after the claim so claim/settle are
          // untouched. See useEnhancedRefundRequirements.
          await useEnhancedRefundRequirements(scheme, manager, {
            network,
            asset: token,
            payTo: receiverAddress,
          });

          // The SDK batch below aborts on the first channel the facilitator rejects, so the
          // records it would reject are handled here, first: fully-claimed records deleted
          // (a 0-amount refund reverts ZeroRefund and stranded every refund behind it,
          // 2026-10-11), anomalous ones flagged but kept — a later claim needs their
          // vouchers. Refundable records are left to the batch, whose idle predicate runs a
          // moment later with a hair wider boundary; the one used here stays aligned with
          // findStuckChannels below.
          const storage = scheme.getStorage();
          const channels = await storage.list();
          const chainOf = new Map(synced.map((s) => [s.channelId, s]));
          const idleBefore = Date.now() - REFUND_IDLE_SECS * 1000;
          const idle = channels.filter(
            (c) => BigInt(c.balance) !== 0n && c.lastRequestTimestamp < idleBefore,
          );
          garbageCollected = 0;
          for (const channel of idle) {
            const balance = BigInt(channel.balance);
            const charged = BigInt(channel.chargedCumulativeAmount);
            // Chain figures come from the resync above. If the resync's read failed for this
            // channel (it skips bad reads, leaving no entry), fall back to the stored record —
            // the decision below then errs toward the stored state, which resync has usually
            // just corrected toward the chain anyway.
            const sync = chainOf.get(channel.channelId);
            const chainBalance = BigInt(sync?.chainBalance ?? channel.balance);
            const chainTotalClaimed = BigInt(sync?.chainTotalClaimed ?? channel.totalClaimed);

            if (balance > charged) {
              // Unspent escrow the payer can still be refunded — the SDK batch below owns it.
              continue;
            }

            if (chainBalance <= chainTotalClaimed) {
              // Fully claimed: the chain holds nothing for this channel, but the record
              // lingers with balance != 0, so every sweep would re-select it and re-submit a
              // 0-amount refund that reverts ZeroRefund forever. The record is the only thing
              // keeping that loop alive — delete it (the SDK's own delete path, CAS-safe in
              // S3ChannelStorage). Warn, not error: the repair working is the design, the
              // record's existence was the bug.
              //
              // The delete re-reads the record under CAS and only commits when it STILL says
              // fully claimed and still idle. A payment that landed since this sweep's
              // snapshot grew the balance and bumped lastRequestTimestamp, and its voucher
              // must survive for the claim that needs it — the same guarded-delete shape the
              // SDK's refundChannel uses (it refuses to delete records with live pending
              // requests). A blocked delete self-heals: the next run re-evaluates with fresh
              // chain and stored state.
              const updateResult = await storage.updateChannel(channel.channelId, (current) =>
                current &&
                BigInt(current.balance) <= BigInt(current.totalClaimed) &&
                current.lastRequestTimestamp < idleBefore
                  ? undefined
                  : current,
              );
              if (updateResult.status === "deleted") {
                garbageCollected++;
                logger.warn(
                  { network, asset, channelId: channel.channelId },
                  "Garbage-collected a fully-claimed idle channel record",
                );
              } else {
                logger.info(
                  { network, asset, channelId: channel.channelId },
                  "Skipped garbage collection — the record changed during the sweep",
                );
              }
              continue;
            }

            // Nothing refundable — the payer signed the whole balance to us in vouchers —
            // yet the chain still holds money the claim did not move. The claim step above
            // should have drained exactly this state, so reaching here means bookkeeping and
            // chain disagree in a way no sweep step repairs. Keep the record (a later claim
            // still needs its voucher) and page: the message reuses the stuck-escrow alert
            // phrase on purpose, so the existing rule fires without a yaml change.
            (anomalousChannels ??= []).push(channel.channelId);
            logger.error(
              {
                network,
                asset,
                channelId: channel.channelId,
                chainBalance: chainBalance.toString(),
                chainTotalClaimed: chainTotalClaimed.toString(),
              },
              "Fully charged idle channels still hold escrow that no claim drained — the refund sweep cannot return what the payer has signed to us",
            );
          }
          // One batched call for everything the pre-pass left in place. A failure aborts
          // this token's refunds for the run — no per-channel isolation is the tradeoff; the
          // stuckChannels post-condition still alerts.
          refunds = (await manager.refundIdleChannels({ idleSecs: REFUND_IDLE_SECS })).length;
          logger.info(
            { network, asset, refunds, garbageCollected, idle: idle.length },
            "Refund sweep completed",
          );
        } catch (err) {
          refundError = (err as Error).message;
          logger.error({ err, network, asset }, "Refund sweep failed");
        }

        // The sweep's post-condition. Only the read can fail here; a stalled S3 list must not
        // land in the outer catch as "claimAndSettle failed" (2026-11-23) — warn + checkError
        // on the row, the audit re-verifies next run. Warn, and phrased to match no alert
        // filter (pinned in test/alert_coverage.test.ts).
        let checkError: string | undefined;
        let escrowHeld: bigint | undefined;
        let stuckChannels: string[] = [];
        try {
          // `balance` is cumulative DEPOSITS — claims do not decrement it, they move funds out via
          // `totalClaimed` (the SDK validates a voucher's cumulative maxClaimable against `balance`,
          // so it has to keep growing). Summing `balance` alone therefore reports money that has
          // already been collected as still at risk, in the field printed next to the stuck-escrow
          // error. Clamped at zero so a record caught mid-drift reads as nothing held rather than a
          // negative total.
          const remaining = await scheme.getStorage().list();
          escrowHeld = remaining.reduce((sum, c) => {
            const held = BigInt(c.balance) - BigInt(c.totalClaimed);
            return sum + (held > 0n ? held : 0n);
          }, 0n);
          stuckChannels = findStuckChannels(remaining);
          if (stuckChannels.length > 0) {
            logger.error(
              { network, asset, stuckChannels, escrowHeld: escrowHeld.toString() },
              "Channels are past the refund threshold and still hold escrow — the sweep did not do its job",
            );
          }
        } catch (err) {
          checkError = (err as Error).message;
          logger.warn(
            { err, network, asset },
            "Post-sweep escrow check could not run — S3 list timed out",
          );
        }

        results.push({
          network,
          asset,
          claims: claims.length,
          settled: settle !== undefined,
          ...(refunds !== undefined && { refunds }),
          ...(refundError !== undefined && { refundError }),
          ...(driftCorrected !== undefined && { driftCorrected }),
          ...(garbageCollected !== undefined && { garbageCollected }),
          ...(anomalousChannels !== undefined && { anomalousChannels }),
          ...(claimsLeft !== null && { feeAllowanceClaimsLeft: claimsLeft }),
          ...(escrowHeld !== undefined && { escrowHeld: escrowHeld.toString() }),
          ...(checkError !== undefined && { checkError }),
          ...(stuckChannels.length > 0 && { stuckChannels }),
        });
      } catch (err) {
        logger.error({ err, network, asset }, "claimAndSettle failed");
        results.push({
          network,
          asset,
          error: (err as Error).message,
          ...(claimsLeft !== null && { feeAllowanceClaimsLeft: claimsLeft }),
        });
      }
    }
  }

  // Every way this run can have failed, not just the one that throws.
  //
  // `refundError` used to be invisible here: it is a different key from `error`, so a run that
  // claimed correctly and refunded nothing returned 200 and Scaleway recorded a successful
  // invocation. That is how a broken refund sweep ran twice a day for weeks without anyone
  // noticing. `stuckChannels` is the outcome-level version of the same signal, and catches the
  // cases where nothing threw at all.
  const hasErrors = results.some(
    (r) =>
      r.error !== undefined ||
      r.refundError !== undefined ||
      (r.stuckChannels?.length ?? 0) > 0 ||
      (r.anomalousChannels?.length ?? 0) > 0,
  );

  // Side signal, never on the critical path: a snapshot failure must not turn a good sweep red.
  try {
    await refreshReputationSnapshot();
  } catch (err) {
    logger.warn({ err }, "Reputation snapshot refresh failed");
  }

  return {
    statusCode: hasErrors ? 500 : 200,
    headers,
    body: JSON.stringify({ results }),
  };
}

if (process.env.NODE_ENV === "test") {
  (async () => {
    const dotenvModule = await import("dotenv");
    dotenvModule.config();
    const scw_fnc_node = await import("@scaleway/serverless-functions");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    scw_fnc_node.serveHandler(handle as any, 8084);
  })().catch((err) => logger.error({ err }, "Error starting local server"));
}
