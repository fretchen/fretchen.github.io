import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { getSettlementTokens } from "@fretchen/chain-utils";
import { buildStablecoinAllowedAssets } from "../hooks/x402SpendControls";
import { CURRENCY_DECIMALS, preferCurrency, type PaymentCurrency } from "../hooks/x402Currency";
// Type-only import — erased at compile time, so no @x402 runtime is pulled into SSR.
import type {
  ClientChannelStorage,
  BatchSettlementClientContext,
  BatchSettlementDepositStrategyContext,
} from "@x402/evm/batch-settlement/client";

/**
 * One x402 batch-settlement payment channel, as a `fetch`.
 *
 * Shared by everything on the site that spends, not just the chat: `/assistent`'s `search_web` and
 * `fetch_url` tools bill onto the
 * **same channel** (`bunny_js/src/searchapi_routes.ts` sells as the same receiver, and `computeChannelId`
 * hashes payer, payerAuthorizer, receiver, receiverAuthorizer, token, withdrawDelay and salt — so
 * same wallet plus same voucher signer plus same receiver means the same channel, already funded).
 *
 * React-free, so the tool modules can be handed a paid fetch without importing a hook.
 */

/**
 * Client-side `ClientChannelStorage` backed by the Web Storage API. Persists channel
 * state to `localStorage` so an open channel survives a page reload (the browser
 * equivalent of the notebook's file/localStorage storage). Channel context is all
 * strings, so plain JSON round-trips cleanly.
 */
export class WebStorageClientChannelStorage implements ClientChannelStorage {
  /**
   * `network` is ours, not the SDK's: every record is tagged with the chain it belongs to, because
   * without that a zero on-chain balance is ambiguous — see `resyncFromChain`. Optional so a caller
   * that only reads (and the storage's own unit tests) can leave it out.
   */
  constructor(
    private backend: Storage,
    private network?: string,
    private prefix = "x402-channel:",
  ) {}
  private keyFor(key: string) {
    return `${this.prefix}${key.toLowerCase()}`;
  }
  get(key: string): Promise<BatchSettlementClientContext | undefined> {
    const raw = this.backend.getItem(this.keyFor(key));
    if (!raw) {
      return Promise.resolve(undefined);
    }
    // The tag is stripped on the way out, so what the SDK sees is exactly the context it wrote.
    const stored = JSON.parse(raw) as Record<string, unknown>;
    delete stored.network;
    return Promise.resolve(stored as BatchSettlementClientContext);
  }
  set(key: string, context: BatchSettlementClientContext): Promise<void> {
    this.backend.setItem(this.keyFor(key), JSON.stringify({ ...context, network: this.network }));
    return Promise.resolve();
  }
  delete(key: string): Promise<void> {
    this.backend.removeItem(this.keyFor(key));
    return Promise.resolve();
  }
  /**
   * Re-read every cached channel's true state from the chain.
   *
   * **Never zero `balance` to force a deposit instead.** That is a one-way door:
   * `BatchSettlementEvmScheme.createPaymentPayload` decides from `balance` on THIS record and never
   * from the chain, and the SDK's only writer for it, `updateChannelFromSettle`, is **additive**
   * (`balance = previous.balance + depositAmount`). The server's settle response carries a
   * cumulative charge, never an absolute balance, so nothing can restore a zeroed figure. Meanwhile
   * `maxClaimableAmount` is lifetime-absolute, so a zeroed record keeps losing the comparison and
   * every message signs a fresh $0.50 deposit — which once locked ~$7.40 of escrow across 15
   * deposits against ~$0.10 of real usage.
   *
   * Reading the chain puts `balance` back in the same coordinate system as `maxClaimableAmount`,
   * which is the whole point.
   *
   * `chargedCumulativeAmount` keeps the local value when it is ahead. This deliberately
   * differs from the SDK's `recoverChannel`, which resets it to the on-chain `totalClaimed`:
   * settlement here is batched by `scw_js/llm_x402_cron.ts`, so `totalClaimed` legitimately
   * lags the server's cumulative, and adopting the lagging figure makes the client sign a
   * voucher below the server's state and collect `cumulative_amount_mismatch`. Floor it at
   * the chain's `totalClaimed` regardless, since a cumulative below that is never valid.
   *
   * **A zero on-chain balance is left alone**, deliberately. It reads as "this channel was opened
   * on another chain", which every network's records sharing one localStorage namespace makes the
   * normal case — and overwriting it would strand that escrow. The network tag below narrows this
   * further: another chain's record is skipped before an RPC read is even spent on it.
   *
   * Deleting such a record as fiction is the wrong instinct. When a chat refuses every request with
   * `cumulative_exceeds_balance`, the client is not the suspect — it has been right every time it
   * has been checked; `scw_js/x402_channel_sync.ts` documents why the *server's* copy drifts.
   */
  async resyncFromChain(read: (channelId: `0x${string}`) => Promise<readonly [bigint, bigint]>): Promise<void> {
    for (let i = 0; i < this.backend.length; i++) {
      const key = this.backend.key(i);
      if (!key?.startsWith(this.prefix)) continue;
      const raw = this.backend.getItem(key);
      if (!raw) continue;

      let context: BatchSettlementClientContext & { network?: string };
      try {
        context = JSON.parse(raw) as BatchSettlementClientContext & { network?: string };
      } catch {
        // Unparseable record: leave it alone. The SDK treats it as absent and recovers, which
        // is no worse than what we would write over it.
        continue;
      }

      // Another chain's record. Its escrow is real, just not visible from the chain being read —
      // and reading for it would only ever answer zero.
      if (context.network && context.network !== this.network) continue;

      const channelId = key.slice(this.prefix.length) as `0x${string}`;
      let chainBalance: bigint;
      let chainTotalClaimed: bigint;
      try {
        [chainBalance, chainTotalClaimed] = await read(channelId);
      } catch {
        // An RPC failure must not corrupt a good record.
        continue;
      }

      // Nothing on this chain for it, so there is nothing to correct from. See the note above on
      // why this is not treated as evidence that the record is wrong.
      if (chainBalance === 0n) continue;

      const localCumulative = BigInt(context.chargedCumulativeAmount ?? "0");
      const cumulative = localCumulative > chainTotalClaimed ? localCumulative : chainTotalClaimed;

      this.backend.setItem(
        key,
        JSON.stringify({
          ...context,
          // A non-zero balance on the chain just read is proof of which chain this record is for,
          // so an untagged one gets tagged here rather than waiting for the next settle.
          network: this.network ?? context.network,
          balance: chainBalance.toString(),
          totalClaimed: chainTotalClaimed.toString(),
          chargedCumulativeAmount: cumulative.toString(),
        }),
      );
    }
  }
}

/**
 * Everything this browser's channels have been charged so far, summed over every cached record,
 * in atomic units.
 *
 * Only meaningful as a difference: read it before a chat turn and again during it, and the delta
 * is exactly what that turn has cost — LLM hops and paid tools alike, since they all bill onto the
 * same channel and the SDK writes each settle's `chargedCumulativeAmount` back to the record. No
 * rate card is mirrored here, so the figure cannot drift from what was really charged.
 */
export function readChargedTotal(backend: Storage, prefix = "x402-channel:"): bigint {
  let total = 0n;
  for (let i = 0; i < backend.length; i++) {
    const key = backend.key(i);
    if (!key?.startsWith(prefix)) continue;
    try {
      const context = JSON.parse(backend.getItem(key) ?? "{}") as { chargedCumulativeAmount?: string };
      total += BigInt(context.chargedCumulativeAmount ?? "0");
    } catch {
      // An unparseable record contributes nothing; it cannot be charged against either.
    }
  }
  return total;
}

/**
 * Returns a stable, locally-generated delegate signer for voucher signing, persisted to
 * `localStorage` and keyed by the connected wallet address. Passing this as `voucherSigner`
 * to `BatchSettlementEvmScheme` means only the channel deposit (and later top-ups) prompts
 * the real wallet — every off-chain voucher after that signs in-memory, with no wallet popup.
 *
 * IMPORTANT: this key's address is baked into the channel's `payerAuthorizer` field (part of
 * the EIP-712 struct hashed into `channelId`) at deposit time. It must stay stable for the
 * life of an open channel — rotating it independently of the channel storage below would make
 * the SDK compute a different channelId and silently open an unwanted new channel. Bounded
 * risk: this key can only sign vouchers up to the currently escrowed deposit (never pull in
 * additional funds) and can request a cooperative refund, which returns funds to the real
 * wallet, not an attacker — same plaintext-localStorage trust model as the channel state above.
 */
function getOrCreateVoucherSigner(walletAddress: string) {
  const storageKey = `x402-voucher-signer:${walletAddress.toLowerCase()}`;
  let privateKey = window.localStorage.getItem(storageKey) as `0x${string}` | null;
  if (!privateKey) {
    privateKey = generatePrivateKey();
    window.localStorage.setItem(storageKey, privateKey);
  }
  return privateKeyToAccount(privateKey);
}

// Floor for channel deposits/top-ups: 0.50 of whichever token the channel is in, in that
// token's own atomic units. There is no exchange rate anywhere (prices are parallel
// per-token systems), so "0.50" means the same figure in dollars for USDC and in euros for
// EURe — only the decimals differ, and `CURRENCY_DECIMALS` carries them (6 for USDC/EURC,
// 18 for EURe). A fixed atomic number instead of this lookup was the per-search-permit bug:
// 500_000 atomic is $0.50 of USDC but 5×10⁻¹³ EURe, a no-op floor that collapsed every EURe
// deposit to exactly the current request and prompted the wallet on every paid call.
//
// The SDK's own default (depositMultiplier x per-message ceiling) tracks whatever the
// ceiling happens to be, currently ~$0.003/message, so it sizes deposits at ~1-3 cents:
// enough for only ~5 messages worst-case before another on-chain top-up (a real tx, a
// real wallet-adjacent wait) is needed. 0.50 comfortably covers a full multi-message
// session (100s of messages even at worst-case per-message pricing) while keeping the
// number small on the two axes that actually matter for this app: it's the blast radius
// of the localStorage voucher-signer above if it ever leaks (bounded to this amount,
// never more), and the capital a user has locked up if the server stops cooperating and
// they have to wait out withdrawDelay to exit unilaterally. Both are trivial at 0.50;
// neither improves by going lower, so lower just buys more top-up friction for no benefit.
//
// The paid tool calls do not move this: a search is 0.01 and a fetch 0.001 (in the
// channel token's own system) against a 0.50 escrow.
export function minimumDepositAtomic(currency: PaymentCurrency): bigint {
  return 5n * 10n ** BigInt(CURRENCY_DECIMALS[currency] - 1);
}

/**
 * Which settlement tokens this wallet could fund a *new* channel deposit in — the funding
 * facts behind `selectFundedCurrency` (hooks/x402Currency.ts). Reads `balanceOf` for every
 * token registered on `network` (three parallel reads), and a token counts as fundable when
 * the balance covers its `minimumDepositAtomic` floor — the same 0.50 the deposit itself
 * would move, so the answer cannot drift from what the SDK will actually ask for.
 *
 * A failing read (RPC down, unknown token) counts as *unfunded*, never as "try another":
 * "unknown" must not trigger a currency fallback, or a flaky RPC would silently switch the
 * token the user chose. Per-call state by design — balances are read fresh at send time,
 * never cached, matching the "in context of the action" rule of the chain switch.
 *
 * `publicClient` is `unknown` and cast inside, the file's own convention: viem's generic
 * `readContract` cannot be matched structurally, and `createPaidFetch` casts the same value
 * for the same reason (see the call at `toClientEvmSigner`).
 */
export async function readFundableTokens(
  walletAddress: `0x${string}`,
  // Unknown, cast below to the minimal shape actually called: viem's generic readContract
  // cannot be matched structurally, and `createPaidFetch` accepts the same value as unknown
  // for the same reason. The cast keeps this function any-free.
  publicClient: unknown,
  network: string,
): Promise<(currency: PaymentCurrency) => boolean> {
  const client = publicClient as { readContract: (call: unknown) => Promise<unknown> };
  const tokens = getSettlementTokens(network);
  const held = new Map<PaymentCurrency, bigint | null>();
  await Promise.all(
    tokens.map(async (token) => {
      try {
        const balance = await client.readContract({
          address: token.address,
          functionName: "balanceOf",
          args: [walletAddress],
        });
        held.set(token.symbol, typeof balance === "bigint" ? balance : null);
      } catch {
        held.set(token.symbol, null);
      }
    }),
  );
  return (currency) => {
    const balance = held.get(currency);
    return balance !== undefined && balance !== null && balance >= minimumDepositAtomic(currency);
  };
}

/**
 * Custom deposit sizing, made chain-aware: always deposit/top-up to at least
 * `minimumDepositAtomic(currency)`, regardless of the SDK's default multiplier-of-ceiling
 * formula — see that function's comment for why a fixed floor is the right lever here, not
 * `depositPolicy.depositMultiplier` (which would still scale with the ceiling rather than
 * decoupling from it). `minimumDepositAmount` is the true minimum the SDK needs for the
 * top-up in progress; the SDK requires the returned amount be >= it, so it's respected as a
 * floor of its own.
 *
 * **The chain check vetoes deposits the cap already covers.** The SDK invokes this hook
 * exactly when it has decided the cached record needs a deposit — and that decision reads
 * the cache alone, never the chain (an existing-but-stale record never triggers its
 * `recoverChannel`), while the cache's only writer, `updateChannelFromSettle`, drops the
 * whole settle update on a cumulative mismatch. A record that missed one settle response
 * is therefore wedged, and every session after that asks the user to sign a deposit the
 * channel did not need — prompt friction and parked capital, not a loss (the channel cron
 * refunds idle remainders, and real usage consumes the rest).
 *
 * Coordinates matter here, because the contract's fields are easy to misread:
 * `channels()` returns `[balance, totalClaimed]`, where `balance` is the channel's
 * **claimable cap** (deposits − refunds), not the escrow held — the escrow is
 * `cap − totalClaimed`. The seller's own voucher check is
 * `totalClaimed < maxClaimableAmount <= balance`, so a pending cumulative that fits under
 * the on-chain cap needs no deposit. When it fits, repair the record —
 * `resyncFromChain`'s semantics: adopt the chain's balance/totalClaimed, keep a leading
 * local cumulative because the facilitator claims in batches and `totalClaimed`
 * legitimately lags — and return `false`, the SDK's voucher-only skip, which builds a
 * payload with no deposit and no wallet prompt.
 *
 * - Fail-open: an RPC error answers the SDK's deposit question as asked — a flaky RPC must
 *   never block a paid call.
 * - A zero on-chain balance deposits as asked: either genuinely unfunded, or a record that
 *   belongs to another network (see `resyncFromChain` on why that is not "fiction").
 * - Wrinkle, accepted: the vetoed call's voucher is built with the pre-repair cumulative.
 *   If the record's cumulative was also stale-low, that call collects one corrective 402
 *   and self-heals (the signer below carries `readContract`); balance-only staleness
 *   succeeds outright.
 */
function depositStrategyFor(
  floor: bigint,
  chainRead: (channelId: `0x${string}`) => Promise<readonly [bigint, bigint]>,
  storage: WebStorageClientChannelStorage,
): (context: BatchSettlementDepositStrategyContext) => Promise<string | false> {
  return async (context) => {
    const required = BigInt(context.minimumDepositAmount);
    const deposit = (required > floor ? required : floor).toString();

    let chainBalance: bigint;
    let chainTotalClaimed: bigint;
    try {
      [chainBalance, chainTotalClaimed] = await chainRead(context.channelId);
    } catch {
      return deposit;
    }
    if (chainBalance === 0n) {
      return deposit;
    }
    if (chainBalance >= BigInt(context.maxClaimableAmount)) {
      const localCumulative = BigInt(context.clientContext.chargedCumulativeAmount ?? "0");
      const cumulative = localCumulative > chainTotalClaimed ? localCumulative : chainTotalClaimed;
      await storage.set(context.channelId.toLowerCase(), {
        ...context.clientContext,
        balance: chainBalance.toString(),
        totalClaimed: chainTotalClaimed.toString(),
        chargedCumulativeAmount: cumulative.toString(),
      });
      console.warn(
        `x402: skipped a ${deposit}-unit deposit the channel's on-chain cap already covers ` +
          `(cap ${chainBalance}) — the cached record said it was needed, and is now repaired.`,
      );
      return false;
    }
    return deposit;
  };
}

/**
 * The two readings of a drained channel, side by side because they describe one condition and would
 * otherwise drift apart in separate files.
 *
 * The chat's wording promises a wallet prompt, which is right there: the user resends and the SDK
 * deposits on the way. Mid-turn there is nothing to approve, so the tool wording must not send
 * someone looking for a popup that cannot appear — it states the situation and leaves the top-up to
 * the next message.
 */
export const DRAINED_CHANNEL_MESSAGE = {
  chat: "Your payment channel needs topping up. Approve the wallet signature when it appears, then send again.",
  tool: "The payment channel has no funds left for this call. It needs a top-up before the web tools work again.",
} as const;

/** The `error` code in a non-OK payment response body, or undefined when there is none. */
function errorCodeOf(body: string): string | undefined {
  try {
    return (JSON.parse(body) as { error?: string }).error;
  } catch {
    // Non-JSON body — the caller falls through to a generic message.
    return undefined;
  }
}

/**
 * Turn a non-OK payment response into a user-facing message. Batch-settlement's
 * `channel_busy` is a transient, self-healing per-channel lock — the server holds it across
 * a single message's verify→settle to serialize requests on one channel, and the x402 client
 * SDK does NOT auto-recover from it — so it warrants an actionable "wait and retry" line
 * rather than dumping the raw reason code. Any other reason keeps the informative default.
 */
function describePaymentError(status: number, body: string, currency: PaymentCurrency): string {
  const errorCode = errorCodeOf(body);
  if (errorCode?.includes("channel_busy")) {
    return "Your previous message is still being settled on-chain. Please wait a few seconds and send it again.";
  }
  // The facilitator has a separate code for an underfunded wallet (see below), so reaching this
  // one means the money is there and the deposit itself did not go through — realistically a
  // declined or dismissed signature prompt. Saying "check you have USDC" here would send people to
  // look at the one thing already known to be fine.
  if (errorCode?.includes("cumulative_exceeds_balance")) {
    return DRAINED_CHANNEL_MESSAGE.chat;
  }
  if (errorCode?.includes("insufficient_balance")) {
    // The switch hint is the actionable advice: the guarded-B fallback (useX402Chat) has
    // already moved the send to a funded token when one exists, so reaching this message
    // means either a race between the balance read and the deposit, or nothing funded — and
    // the hint points at the one in-chat fix either way, instead of "go buy <currency>".
    // Both variants are written to fit `describeFailure`'s 200-char cap: the hint is the part
    // the model must not lose, and the USDC.e note is shortened, not the hint.
    // (USDC's note is USDC's alone: bridged EURC is not a thing people end up holding by accident.)
    const switchHint = "Alternatively, switch the payment currency in the assistant's advanced settings.";
    return currency === "USDC"
      ? `Not enough USDC in your wallet to fund the payment channel. Note that only native USDC works, not USDC.e. ${switchHint}`
      : `Not enough ${currency} in your wallet to fund the payment channel. ${switchHint}`;
  }
  return `Request failed: ${status} - ${body}`;
}

/**
 * A request that could not be paid for.
 *
 * Carries the status and body rather than only a message because the two callers need different
 * things from them: the chat shows `message` to the user, while a tool maps the failure to a
 * result status the *model* reads (`tools/failure.ts`). Deriving both from one thrown value is
 * what keeps the two readings of a 402 from drifting apart.
 */
export class PaymentError extends Error {
  readonly status: number;
  readonly body: string;

  /**
   * @param currency - The token the channel is in, so an underfunded wallet is told which one it
   *   is short of. Every real call site passes it explicitly (createPaidFetch knows which channel
   *   it just paid on); the default is USDC only so a test or script that builds a bare
   *   `PaymentError` for its wire body (e.g. a `channel_busy` fixture, where the currency plays no
   *   part) does not have to name one.
   */
  constructor(status: number, body: string, currency: PaymentCurrency = "USDC") {
    super(describePaymentError(status, body, currency));
    this.name = "PaymentError";
    this.status = status;
    this.body = body;
  }

  /** The per-channel lock, held across one request's verify→settle. Transient by construction,
   *  so this is the one payment failure worth retrying rather than reporting. */
  get isChannelBusy(): boolean {
    return errorCodeOf(this.body)?.includes("channel_busy") ?? false;
  }

  /** The escrow cannot cover another call. Survives the retry in `createPaidFetch` only when the
   *  channel is genuinely out of funds, so by the time a caller sees it, it is the real thing. */
  get isDrainedChannel(): boolean {
    return isDrainedChannel(this.body);
  }

  /** The wallet itself holds too little of the token to open or top up the channel. */
  get isInsufficientBalance(): boolean {
    return errorCodeOf(this.body)?.includes("insufficient_balance") ?? false;
  }
}

/**
 * Whether a 402 body says the channel's deposit can no longer cover another message's ceiling.
 *
 * Worth singling out because the SDK *can* fix it and doesn't: `BatchSettlementEvmScheme` tops up
 * inside `createPaymentPayload`, but decides whether to from the `balance` on our own cached
 * record, so a stale record suppresses it — and its corrective-402 recovery explicitly handles
 * only `cumulative_amount_mismatch` and `cumulative_amount_below_claimed`, not this.
 */
function isDrainedChannel(body: string): boolean {
  return errorCodeOf(body)?.includes("cumulative_exceeds_balance") ?? false;
}

/** A `fetch` that pays. Throws `PaymentError` when the payment itself fails — a 402, which is what
 *  every payment failure answers with; an HTTP error from the resource behind it comes back as a
 *  non-OK `Response` for the caller to read. */
export type PaidFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface PaidFetchOptions {
  /** wagmi `WalletClient` — the real wallet, which signs deposits and nothing else. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- viem/x402 signer interfaces differ slightly
  walletClient: { account: { address: string }; signTypedData: (args: any) => Promise<`0x${string}`> };
  /** A readContract-capable client for `network`. Required, not optional — see below. */
  publicClient: unknown;
  /** CAIP-2 id of the network to pay on. Already negotiated by the caller: registering the wrong
   *  one opens a second channel on a chain the user did not mean to fund. */
  network: string;
  /** The stablecoin to pay with when the seller offers it on `network`. Part of the channel's
   *  identity: a different token computes a different `channelId`, so every paid call of one turn
   *  must pass the same value or it opens a second channel. */
  currency: PaymentCurrency;
  /** Called when a drained channel is being resynced and topped up, so a UI can say so. */
  onTopUp?: () => void;
}

export interface PaidFetchClient {
  paidFetch: PaidFetch;
  /** The settlement receipt on a paid response: a deposit tx on the call that opened the channel,
   *  `transaction: ""` for every voucher after it. Null when there is none to read. */
  readReceipt: (response: Response) => { transaction: string; network: string } | null;
}

/**
 * Build a `fetch` that pays for what it requests, on one batch-settlement channel.
 *
 * Every caller gets the drained-channel recovery below, which is why this is one function rather
 * than a bag of parts each caller assembles: the chat had it and a tool call would not have.
 */
export async function createPaidFetch({
  walletClient,
  publicClient,
  network,
  currency,
  onTopUp,
}: PaidFetchOptions): Promise<PaidFetchClient> {
  // Dynamic, browser-only: keeps the @x402 runtime out of SSR.
  const { x402Client, wrapFetchWithPayment, x402HTTPClient } = await import("@x402/fetch");
  const { toClientEvmSigner } = await import("@x402/evm");
  const { BatchSettlementEvmScheme, readChannelBalanceAndTotalClaimed } =
    await import("@x402/evm/batch-settlement/client");

  // readContract is documented as "optional" on ClientEvmSigner (only "required for extension
  // enrichment" per the SDK's own JSDoc), but batch-settlement's corrective-402 recovery
  // (processCorrectivePaymentRequired, triggered on cumulative_amount_mismatch and
  // _below_claimed) unconditionally needs it too — both recoverFromSignature and
  // recoverFromOnChainState bail out immediately with `if (!deps.signer.readContract) return
  // false`. Without it, a client/server cumulative desync surfaces as a hard 402 instead of
  // self-healing.
  // Bound: a viem client action is a closure today, but reading the method off the object and
  // calling it elsewhere is exactly the shape that breaks if that ever stops being true.
  const signerInput = {
    address: walletClient.account.address,
    signTypedData: walletClient.signTypedData.bind(walletClient),
  };
  const signer = toClientEvmSigner(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument -- viem/x402 signer interfaces differ slightly
    signerInput as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument -- wagmi public client satisfies the readContract dep
    publicClient as any,
  );

  // Tagged with the network so a zero on-chain balance can be read as "this channel is fiction"
  // rather than "this channel is on another chain" — see resyncFromChain.
  const storage = new WebStorageClientChannelStorage(window.localStorage, network);
  // One chain-read closure, shared by the deposit veto below and the drained-channel resync:
  // both are the same question — "what does the chain actually hold for this channel?"
  const chainRead = (channelId: `0x${string}`) => readChannelBalanceAndTotalClaimed(signer, channelId);
  // Delegate voucher signing to a persisted local key so only the deposit/top-up prompts the
  // real wallet — see getOrCreateVoucherSigner's doc comment. The deposit floor follows the
  // channel's currency: a USDC channel escrows $0.50, an EURe one 0.50 EURe.
  const voucherSigner = getOrCreateVoucherSigner(walletClient.account.address);
  const scheme = new BatchSettlementEvmScheme(signer, {
    storage,
    voucherSigner,
    depositStrategy: depositStrategyFor(minimumDepositAtomic(currency), chainRead, storage),
  });

  // The selector picks the entry in `currency` among what the spend controls let through (see
  // x402Currency.ts); the seller lists both tokens on Base.
  const client = new x402Client(preferCurrency(currency));
  // Explicitly allowlist every stablecoin this site pays with — the SDK's default spend controls
  // reject Optimism USDC and all EURC otherwise. See x402SpendControls.ts.
  client.setSpendControls({ allowedAssets: buildStablecoinAllowedAssets() });
  // `network` is a CAIP-2 id (e.g. "eip155:10"); register's type wants the literal
  // `${string}:${string}` shape, which every CAIP-2 value satisfies.
  client.register(network as `${string}:${string}`, scheme);

  const fetchWithPayment = wrapFetchWithPayment(fetch, client);

  const readReceipt = (response: Response) => {
    try {
      const httpClient = new x402HTTPClient(client);
      const receipt = httpClient.getPaymentSettleResponse((name: string) => response.headers.get(name));
      return receipt?.transaction ? { transaction: receipt.transaction, network: receipt.network } : null;
    } catch {
      // Receipt extraction is optional — the payment already succeeded.
      return null;
    }
  };

  const paidFetch: PaidFetch = async (input, init) => {
    // First bare request → 402 → SDK opens the channel (deposit) or signs a voucher → retries.
    let response = await fetchWithPayment(input, init);
    if (response.ok) {
      return response;
    }

    // Only a 402 is a payment failure. `bunny_js/src/searchapi_routes.ts` answers 402 for every one of them —
    // verify, settle, unsupported network — and 400/404/500 for its own refusals (a blocked url, a
    // bad query, an unsupported content type), which it raises AFTER verification and which the
    // caller is meant to read and act on. Throwing on those turned a correctable refusal into
    // "payment failed" and withdrew the tool for the rest of the turn.
    if (response.status !== 402) {
      return response;
    }

    // A Response body is single-use, so read it once here and once more after any retry.
    const errorText = await response.text();

    if (isDrainedChannel(errorText)) {
      // The SDK would have topped up on its own, but decides from the `balance` on our cached
      // record, which had drifted from the chain. Re-read the truth and let the SDK decide: if
      // the channel really is short, its own `needsTopUp` fires and the retry carries a deposit;
      // if it is not, no deposit is signed and the retry fails honestly. Not by zeroing `balance`,
      // which would force a $0.50 deposit whether one was needed or not — see resyncFromChain().
      //
      // Once only: looping here would re-read on every pass if the true problem were something
      // else.
      await storage.resyncFromChain(chainRead);
      onTopUp?.();
      response = await fetchWithPayment(input, init);
      // Same rule as above: the retry can land on the resource's own refusal just as easily.
      if (response.status === 402) {
        throw new PaymentError(response.status, await response.text(), currency);
      }
      return response;
    }

    throw new PaymentError(response.status, errorText, currency);
  };

  return { paidFetch, readReceipt };
}
