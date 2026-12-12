/**
 * The growth agent's x402 buyer — the agent kit's `createBuyer` bound to the agent's private
 * channel prefix (`growth-internal/channels/`) and the deposit floor. The per-run spend cap
 * stays agent-side because `GROWTH_AGENT_SPEND_CAP` is an env var: `SPEND_CAP` below is the
 * deployed default with the local-test override, passed to the kit's `SpendLedger` at each
 * use site.
 *
 * Importing this module raises undici's response-header cap (the kit's buyer module does it
 * at import time) — the sellers' 402 PAYMENT-REQUIRED header does not fit Node's 16 KiB
 * default.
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
 * GROWTH_AGENT_SPEND_CAP env exists so LOCAL TEST RUNS can cost a few cents; the deployed
 * function keeps the default unless the env is set in the Scaleway Console.
 */
export const SPEND_CAP = Number(process.env.GROWTH_AGENT_SPEND_CAP ?? 0.25);

export interface BuyerOpts {
  privateKey: string;
  /** The store the channel context is persisted in — use `rootStore` (bucket root), so the
   *  `growth-internal/` prefix is not nested under the state prefix. */
  store: KeyValueStore;
  /** RPC override; defaults to a public Base endpoint. */
  rpcUrl?: string;
}

/** The growth agent's buyer: one batch-settlement channel on Base mainnet (EURe preferred,
 *  USDC fallback — token choice and facts from @fretchen/chain-utils), channel context
 *  persisted under `growth-internal/channels/<token>/` in the bucket-root store. */
export async function createBuyer(opts: BuyerOpts): Promise<Buyer> {
  return createKitBuyer({ ...opts, channelPrefix: CHANNEL_PREFIX, depositFloor: DEPOSIT_FLOOR });
}
