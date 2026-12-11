/**
 * The digests' x402 buyer — the agent kit's `createBuyer` bound to the digests' private
 * channel prefix (`ot-internal/channels/`, shared by both digests: one wallet, one
 * channel) and the deposit floor. The per-run spend cap stays digest-side because
 * `OT_DIGEST_SPEND_CAP` is a digest env var: `SPEND_CAP` below is the deployed default with
 * the local-test override, passed to the kit's `SpendLedger` at each use site.
 *
 * Importing this module raises undici's response-header cap (the kit's buyer module does it
 * at import time) — the sellers' 402 PAYMENT-REQUIRED header does not fit Node's 16 KiB
 * default; see test/headers.test.ts.
 */
import {
  createBuyer as createKitBuyer,
  DEPOSIT_FLOOR,
  NETWORK,
  SpendLedger,
  StoreChannelStorage,
  selectBuyerToken,
  type Buyer,
  type KeyValueStore,
  type PaidFetch,
} from "@fretchen/agent-kit";
import { CHANNEL_PREFIX } from "./store.js";

export { DEPOSIT_FLOOR, NETWORK, SpendLedger, StoreChannelStorage, selectBuyerToken };
export type { Buyer, KeyValueStore, PaidFetch };

/**
 * HARD SPEND STOP per run, in whole units of the PAID token: charges may not exceed this.
 * Contract, not a tuning knob — raising it needs the user's explicit say-so. The
 * OT_DIGEST_SPEND_CAP env exists so LOCAL TEST RUNS can cost a few cents (e.g. 0.05 in .env);
 * the deployed functions keep the default unless the env is set in the Scaleway Console.
 */
export const SPEND_CAP = Number(process.env.OT_DIGEST_SPEND_CAP ?? 0.25);

export interface BuyerOpts {
  privateKey: string;
  store: KeyValueStore;
  /** RPC override; defaults to a public Base endpoint. */
  rpcUrl?: string;
}

/** The digests' buyer: one batch-settlement channel on Base mainnet (EURe preferred, USDC
 *  fallback — token choice and facts from @fretchen/chain-utils), channel context persisted
 *  under `ot-internal/channels/<token>/` in the digest's store. */
export async function createBuyer(opts: BuyerOpts): Promise<Buyer> {
  return createKitBuyer({ ...opts, channelPrefix: CHANNEL_PREFIX, depositFloor: DEPOSIT_FLOOR });
}
