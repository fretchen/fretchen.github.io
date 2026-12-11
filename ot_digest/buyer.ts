/**
 * The digest's x402 buyer: one batch-settlement channel on Base mainnet, paying the repo's
 * own sellers (llm-agent.fretchen.eu, web-agent.fretchen.eu) in **EURe, with USDC as
 * fallback** — the same preference the sellers' Base price list has. The token is chosen
 * once per run from the wallet's balances (>= the deposit floor in that token): EURe if
 * funded, otherwise USDC, otherwise the run fails with a funding hint before spending
 * anything. This is the repo's first *backend* buyer — same SDK pattern as
 * website/utils/x402PaidFetch.ts, but server-side:
 *
 * - The channel context lives in the same S3 bucket as the digest artifacts, under the private
 *   `ot-internal/channels/<token>/` prefix (store.ts), so an open channel survives deploys —
 *   without it, every run would open a fresh channel and escrow a fresh deposit. The prefix is
 *   namespaced by token because a channel's identity derives from the token: EURe (18
 *   decimals) and USDC (6) must never share a ledger.
 * - No delegate voucher signer: the backend signs vouchers with the buyer wallet itself. One
 *   fewer secret than the website, which needs one only to keep deposits behind the wallet UI.
 * - Token facts (address, decimals, EIP-712 domain) come from `@fretchen/chain-utils` — the
 *   one registry the facilitator, the sellers and the website's buyer side all read. EURe has
 *   no EIP-3009, so it is paid through Permit2; that is the SDK's job, triggered by the 402's
 *   `permit2Authorization`.
 *
 * Cost accounting: the channel record's `chargedCumulativeAmount` is the LIFETIME charge on
 * the channel, and the channel persists across runs — so the per-run spend cap is enforced
 * against a baseline snapshotted when the run starts (SpendLedger below).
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
import { Agent, setGlobalDispatcher } from "undici";
import { getSettlementTokens, type SettlementTokenInfo } from "@fretchen/chain-utils";
import { channelKey, CHANNEL_PREFIX, PRIVATE_PUT_OPTS, type KeyValueStore } from "./store.js";

/**
 * Node's fetch (undici) caps response headers at 16 KiB, and the sellers' 402 does not fit:
 * `PAYMENT-REQUIRED` base64-encodes the whole `PaymentRequired`, whose `accepts[]` carries
 * every token's terms — EURe's including the Permit2/EIP-2612 authorization. Without this,
 * the first paid call dies with `UND_ERR_HEADERS_OVERFLOW` before the SDK sees the 402.
 * Browsers and Deno (the notebook) enforce no such cap, which is why only the Node cron hits
 * it. 128 KiB is 8x the 16 KiB that the multi-token offer measurably exceeds.
 */
setGlobalDispatcher(new Agent({ maxHeaderSize: 128 * 1024 }));

/** A `fetch` that retries 402s with a signed payment (deposit or voucher). */
export type PaidFetch = (input: string, init?: RequestInit) => Promise<Response>;

export const NETWORK = "eip155:8453"; // Base mainnet
/** Deposit floor, in whole units of the PAID token: ESCROW (refundable via withdraw), not spend. */
export const DEPOSIT_FLOOR = 0.5;
/**
 * HARD SPEND STOP per run, in whole units of the PAID token: charges may not exceed this.
 * Contract, not a tuning knob — raising it needs the user's explicit say-so. The
 * OT_DIGEST_SPEND_CAP env exists so LOCAL TEST RUNS can cost a few cents (e.g. 0.05 in .env);
 * the deployed functions keep the default unless the env is set in the Scaleway Console.
 */
export const SPEND_CAP = Number(process.env.OT_DIGEST_SPEND_CAP ?? 0.25);

/** Whole units -> atomic, per the token's own decimals (6 for USDC, 18 for EURe). Never assume 6. */
const unitsToAtomic = (units: number, decimals: number): bigint =>
  BigInt(Math.round(units * 100)) * 10n ** BigInt(decimals - 2);

/**
 * Picks the run's payment token: the first of the preference order the wallet can fund
 * (>= the deposit floor), else a clear failure naming both options. Pure, so the
 * preference is testable without an RPC.
 */
export function selectBuyerToken(tokens: SettlementTokenInfo[], balances: Record<string, bigint>): SettlementTokenInfo {
  const preference = ["EURe", "USDC"];
  // Tokens outside the preference (e.g. EURC) sort last — indexOf's -1 would otherwise
  // put them ahead of EURe.
  const rank = (symbol: string): number => {
    const i = preference.indexOf(symbol);
    return i === -1 ? preference.length : i;
  };
  const ordered = [...tokens].sort((a, b) => rank(a.symbol) - rank(b.symbol));
  for (const token of ordered) {
    if ((balances[token.address.toLowerCase()] ?? 0n) >= unitsToAtomic(DEPOSIT_FLOOR, token.decimals)) {
      return token;
    }
  }
  throw new Error(
    `the buyer wallet is not funded on Base: it needs >= ${DEPOSIT_FLOOR} EURe (preferred) or USDC for the channel escrow`,
  );
}

function depositStrategyFor(token: SettlementTokenInfo): (context: BatchSettlementDepositStrategyContext) => string {
  const floor = unitsToAtomic(DEPOSIT_FLOOR, token.decimals);
  return (context) => {
    const required = BigInt(context.minimumDepositAmount);
    return (required > floor ? required : floor).toString();
  };
}

/**
 * `ClientChannelStorage` backed by the digest's KeyValueStore (S3 in production, state/ in dev
 * runs), namespaced by the run's token. Mirrors website's WebStorageClientChannelStorage:
 * channel context is all strings, so plain JSON round-trips cleanly. Also keeps an in-memory
 * copy, so the spend ledger can read the current `chargedCumulativeAmount` without a GET per
 * paid call.
 */
export class StoreChannelStorage implements ClientChannelStorage {
  private readonly contexts = new Map<string, BatchSettlementClientContext>();

  constructor(
    private readonly store: KeyValueStore,
    private readonly tokenAddress: string,
  ) {}

  /** Loads this token's persisted channel contexts — call once before the first paid call. */
  async hydrate(): Promise<void> {
    const prefix = `${CHANNEL_PREFIX}${this.tokenAddress.toLowerCase()}/`;
    for (const key of await this.store.list(prefix)) {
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
    await this.store.put(channelKey(this.tokenAddress, id), JSON.stringify(context), PRIVATE_PUT_OPTS);
  }

  async delete(key: string): Promise<void> {
    const id = key.toLowerCase();
    this.contexts.delete(id);
    await this.store.delete(channelKey(this.tokenAddress, id));
  }

  /** Deletes all persisted channel contexts for this token and clears the memory copy.
   *  Used when a 402 cumulative_exceeds_balance proves the record stale: seller-side
   *  claims/refunds are not pushed to the client, so the record can over-claim escrow.
   *  After a reset the SDK re-deposits and the corrective flow re-syncs the true cumulative. */
  async reset(): Promise<void> {
    const prefix = `${CHANNEL_PREFIX}${this.tokenAddress.toLowerCase()}/`;
    for (const key of await this.store.list(prefix)) {
      await this.store.delete(key);
    }
    this.contexts.clear();
  }

  /** Lifetime charge across this token's channels, in its atomic units — the ledger's source of truth. */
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
  /** The token this run pays in (EURe preferred, USDC fallback). */
  token: SettlementTokenInfo;
  storage: StoreChannelStorage;
}

export interface BuyerOpts {
  privateKey: string;
  store: KeyValueStore;
  /** RPC override; defaults to a public Base endpoint. */
  rpcUrl?: string;
}

/** Prefers the chosen token among the 402's offers, structurally typed like the website's
 *  `preferCurrency` — `PaymentRequirements` is @x402/core's, only a transitive dependency here. */
function preferAsset(token: SettlementTokenInfo) {
  return <T extends { network: string; asset: string }>(_version: number, accepts: T[]): T =>
    accepts.find((entry) => entry.asset.toLowerCase() === token.address.toLowerCase()) ?? accepts[0];
}

export async function createBuyer(opts: BuyerOpts): Promise<Buyer> {
  const account = privateKeyToAccount(`0x${opts.privateKey.replace(/^0x/, "")}`);
  const rpcUrl = opts.rpcUrl ?? "https://base-rpc.publicnode.com";
  // No type annotation: `base` carries formatters, and viem's `PublicClient` default generic
  // is `Chain` — an annotation makes the two nominally-unrelated `Chain` types collide.
  const publicClient = createPublicClient({ chain: base, transport: http(rpcUrl) });

  const tokens = getSettlementTokens(NETWORK);
  const balances: Record<string, bigint> = {};
  for (const token of tokens) {
    balances[token.address.toLowerCase()] = await publicClient.readContract({
      address: token.address,
      abi: [
        {
          inputs: [{ name: "account", type: "address" }],
          name: "balanceOf",
          outputs: [{ name: "", type: "uint256" }],
          stateMutability: "view",
          type: "function",
        },
      ],
      functionName: "balanceOf",
      args: [account.address],
    });
  }
  const token = selectBuyerToken(tokens, balances);

  // toClientEvmSigner composes a full client signer (readContract included — batch-settlement's
  // corrective-402 recovery needs it); see website/utils/x402PaidFetch.ts for the reasoning.
  const signer = toClientEvmSigner(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument -- viem/x402 signer interfaces differ slightly
    { address: account.address, signTypedData: (args: any) => account.signTypedData(args) },
    publicClient,
  );

  const storage = new StoreChannelStorage(opts.store, token.address);
  await storage.hydrate();

  const scheme = new BatchSettlementEvmScheme(signer, {
    storage,
    depositStrategy: depositStrategyFor(token),
  });
  const client = new x402Client(preferAsset(token));
  // Allowlist every settlement token on Base, one whole token per payment in its own decimals
  // — same pattern as website's x402SpendControls. EURe is not one of the SDK's default assets,
  // so without this the offer is vetoed.
  client.setSpendControls({
    allowedAssets: tokens.map((t) => ({
      network: NETWORK,
      asset: t.address,
      maxAmountPerPayment: String(10n ** BigInt(t.decimals)),
    })),
  });
  client.register(NETWORK, scheme);
  return {
    fetchWithPayment: wrapFetchWithPayment(fetch, client),
    address: account.address,
    token,
    storage,
  };
}

/**
 * Per-run spend accounting. The amount of truth is what the SELLER settled for each paid
 * call, read from the paid response's `X-Payment-Response` header (our sellers put the
 * settlement there on every settled response; its `amount` is the metered charge in the
 * token's atomic units).
 *
 * Why not diff the channel's cumulative (the first version): the channel is server-side and
 * shared across storage backends — a dev run (state/) and a live run (S3) charge the same
 * channel. A run whose local context starts empty is corrective-synced to the channel's
 * LIFETIME cumulative on its first paid call, and a cumulative-diff ledger then attributes
 * the whole channel history to that run: the 2026-12-03 run was spend-capped after a single
 * call this way, before it could research anything. Seller-reported per-call amounts are
 * immune to that divergence.
 *
 * Fallback: a response without a usable settlement header falls back to the cumulative
 * delta (the old semantics). Correct for a seller on a channel without foreign history,
 * wrong in exactly the divergent case above — logged, so it cannot pass unnoticed.
 */
export class SpendLedger {
  private spentAtomic = 0n;
  private last: bigint;
  paidCalls = 0;

  constructor(
    private readonly storage: StoreChannelStorage,
    private readonly token: SettlementTokenInfo,
  ) {
    this.last = storage.chargedTotalAtomic();
  }

  /** This run's charges in whole units of the token (escrow deposit excluded). */
  runSpend(): number {
    return Number(this.spentAtomic) / 10 ** this.token.decimals;
  }

  spendCapped(): boolean {
    return this.runSpend() >= SPEND_CAP;
  }

  /** Records one paid call's charge and logs the run's one-line cost line. */
  record(kind: string, res: Response): void {
    this.paidCalls++;
    // `last` tracks the context on EVERY record, header or fallback, so a fallback delta
    // never spans calls the header already counted.
    const cum = this.storage.chargedTotalAtomic();
    // The seller's settlement receipt (X-Payment-Response) — the primary source. The
    // facilitator reports the charge in two places: `extra.chargedAmount` on per-call
    // voucher settlements (batch-settlement moves nothing on-chain per call — the charge IS
    // the voucher delta), and top-level `amount` on claim/settle receipts (the claim cron's
    // on-chain moves). An unusable header (absent, malformed, empty fields) degrades to the
    // delta, never crashes: this runs AFTER the call was paid for, and a format quirk must
    // not lose the run.
    let amount: bigint | undefined;
    const header = res.headers.get("x-payment-response");
    if (header) {
      try {
        const settled = JSON.parse(header) as { amount?: string; extra?: { chargedAmount?: string } };
        const charged = settled.extra?.chargedAmount ?? settled.amount;
        if (typeof charged === "string" && charged !== "") {
          amount = BigInt(charged);
        }
      } catch (err) {
        console.warn(`X-Payment-Response not usable (${(err as Error).message}) — falling back to the context delta`);
      }
    }
    const basis = amount !== undefined ? "settlement" : "fallback";
    if (amount === undefined) {
      amount = cum > this.last ? cum - this.last : 0n;
    }
    this.last = cum;
    this.spentAtomic += amount;
    const charge = Number(amount) / 10 ** this.token.decimals;
    console.log(
      `[${this.paidCalls}] ${kind}  +${charge.toFixed(4)} ${this.token.symbol} (${basis})  (run ${this.runSpend().toFixed(4)} / ${SPEND_CAP} ${this.token.symbol})`,
    );
  }
}
