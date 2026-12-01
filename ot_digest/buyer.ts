/**
 * The digest's x402 buyer: one batch-settlement channel on Base mainnet (USDC), paying the
 * repo's own sellers (llm-agent.fretchen.eu, web-agent.fretchen.eu). This is the repo's first
 * *backend* buyer — same SDK pattern as website/utils/x402PaidFetch.ts, but server-side:
 *
 * - The channel context lives in the same S3 bucket as the digest artifacts, under the private
 *   `ot-internal/channels/` prefix (store.ts), so an open channel survives deploys — without it,
 *   every run would open a fresh channel and escrow a fresh $0.50 deposit.
 * - No delegate voucher signer: the backend signs vouchers with the buyer wallet itself. One
 *   fewer secret than the website, which needs one only to keep deposits behind the wallet UI.
 * - USDC only, no spend-controls overrides: the SDK's default asset registry covers USDC on
 *   Base mainnet, so the sellers' Base preference (EURe first) is skipped.
 *
 * Cost accounting: the channel record's `chargedCumulativeAmount` is the LIFETIME charge on the
 * channel, and the channel persists across runs — so the per-run spend cap is enforced against
 * a baseline snapshotted when the run starts (SpendLedger below).
 */
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { toClientEvmSigner } from "@x402/evm";
import {
  BatchSettlementEvmScheme,
  type BatchSettlementClientContext,
  type BatchSettlementDepositStrategyContext,
  type ClientChannelStorage,
} from "@x402/evm/batch-settlement/client";
import { createPublicClient, http } from "viem";
import { base } from "viem/chains";
import { privateKeyToAccount } from "viem/accounts";
import { channelKey, CHANNEL_PREFIX, PRIVATE_PUT_OPTS, type KeyValueStore } from "./store.js";

/** A `fetch` that retries 402s with a signed payment (deposit or voucher). */
export type PaidFetch = (input: string, init?: RequestInit) => Promise<Response>;

export const NETWORK = "eip155:8453"; // Base mainnet
export const USDC_DECIMALS = 6;
/** Deposit floor: $0.50 of ESCROW (refundable via withdraw), not spend. */
export const MINIMUM_DEPOSIT_ATOMIC = 500_000n;
/** HARD SPEND STOP per run: actual charges (not the escrow deposit) may not exceed this. */
export const SPEND_CAP_USD = 0.25;

function depositStrategy(context: BatchSettlementDepositStrategyContext): string {
  const required = BigInt(context.minimumDepositAmount);
  return (required > MINIMUM_DEPOSIT_ATOMIC ? required : MINIMUM_DEPOSIT_ATOMIC).toString();
}

/**
 * `ClientChannelStorage` backed by the digest's KeyValueStore (S3 in production, state/ in dev
 * runs). Mirrors website's WebStorageClientChannelStorage: channel context is all strings, so
 * plain JSON round-trips cleanly. Also keeps an in-memory copy, so the spend ledger can read
 * the current `chargedCumulativeAmount` without a GET per paid call.
 */
export class StoreChannelStorage implements ClientChannelStorage {
  private readonly contexts = new Map<string, BatchSettlementClientContext>();

  constructor(private readonly store: KeyValueStore) {}

  /** Loads every persisted channel context — call once before the first paid call. */
  async hydrate(): Promise<void> {
    for (const key of await this.store.list(CHANNEL_PREFIX)) {
      const raw = await this.store.get(key);
      if (!raw) {
        continue;
      }
      const channelId = key
        .split("/")
        .pop()!
        .replace(/\.json$/, "");
      this.contexts.set(channelId, JSON.parse(raw) as BatchSettlementClientContext);
    }
  }

  get(key: string): Promise<BatchSettlementClientContext | undefined> {
    return Promise.resolve(this.contexts.get(key.toLowerCase()));
  }

  async set(key: string, context: BatchSettlementClientContext): Promise<void> {
    const id = key.toLowerCase();
    this.contexts.set(id, context);
    await this.store.put(channelKey(id), JSON.stringify(context), PRIVATE_PUT_OPTS);
  }

  async delete(key: string): Promise<void> {
    const id = key.toLowerCase();
    this.contexts.delete(id);
    await this.store.delete(channelKey(id));
  }

  /** Lifetime charge across all channels, USDC atomic — the ledger's source of truth. */
  chargedTotalAtomic(): bigint {
    let total = 0n;
    for (const ctx of this.contexts.values()) {
      total += BigInt((ctx as { chargedCumulativeAmount?: string }).chargedCumulativeAmount ?? "0");
    }
    return total;
  }
}

export interface Buyer {
  /** A `fetch` that retries 402s with a signed payment (deposit or voucher). */
  fetchWithPayment: PaidFetch;
  /** The buyer wallet's address — logged at run start so the paying wallet is identifiable. */
  address: string;
  storage: StoreChannelStorage;
}

export interface BuyerOpts {
  privateKey: string;
  store: KeyValueStore;
  /** RPC override; defaults to a public Base endpoint. */
  rpcUrl?: string;
}

export async function createBuyer(opts: BuyerOpts): Promise<Buyer> {
  const account = privateKeyToAccount(`0x${opts.privateKey.replace(/^0x/, "")}`);
  const rpcUrl = opts.rpcUrl ?? "https://base-rpc.publicnode.com";
  // No type annotation: `base` carries formatters, and viem's `PublicClient` default generic
  // is `Chain` — an annotation makes the two nominally-unrelated `Chain` types collide.
  const publicClient = createPublicClient({ chain: base, transport: http(rpcUrl) });

  // toClientEvmSigner composes a full client signer (readContract included — batch-settlement's
  // corrective-402 recovery needs it); see website/utils/x402PaidFetch.ts for the reasoning.
  const signer = toClientEvmSigner(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument -- viem/x402 signer interfaces differ slightly
    { address: account.address, signTypedData: (args: any) => account.signTypedData(args) },
    publicClient,
  );

  const storage = new StoreChannelStorage(opts.store);
  await storage.hydrate();

  const scheme = new BatchSettlementEvmScheme(signer, { storage, depositStrategy });
  const client = new x402Client();
  client.register(NETWORK, scheme);
  return { fetchWithPayment: wrapFetchWithPayment(fetch, client), address: account.address, storage };
}

/**
 * Per-run spend accounting against the channel's lifetime cumulative. The cap is a wrap-up
 * signal, not an error: the loop treats `spendCapped()` as "answer now from your notes"
 * (the assistant's Stop & answer pattern), and a single metered wrap-up call may overshoot
 * by its own price — bounded, deliberate.
 */
export class SpendLedger {
  private readonly baseline: bigint;
  private last: bigint;
  paidCalls = 0;

  constructor(private readonly storage: StoreChannelStorage) {
    this.baseline = storage.chargedTotalAtomic();
    this.last = this.baseline;
  }

  runSpendUsd(): number {
    return Number(this.storage.chargedTotalAtomic() - this.baseline) / 10 ** USDC_DECIMALS;
  }

  spendCapped(): boolean {
    return this.runSpendUsd() >= SPEND_CAP_USD;
  }

  /** Records one paid call's charge and logs the run's one-line cost line. */
  record(kind: string): void {
    const cum = this.storage.chargedTotalAtomic();
    const deltaUsd = Number(cum - this.last) / 10 ** USDC_DECIMALS;
    this.last = cum;
    this.paidCalls++;
    console.log(
      `[${this.paidCalls}] ${kind}  +$${deltaUsd.toFixed(4)}  (run $${this.runSpendUsd().toFixed(4)} / $${SPEND_CAP_USD})`,
    );
  }
}
