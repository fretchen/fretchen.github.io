/**
 * Tests for the paid-fetch client itself.
 *
 * `useX402Chat.test.ts` drives this module through the hook; the tools' tests mock `paidFetch`
 * wholesale. Neither covers the parts below, which is a gap worth closing on its own: this is the
 * client-side cache of the very channel state whose SERVER-side copy caused the September incident
 * (a facilitator `/verify` that omitted `extra`, so the seller cached zeros and funded channels
 * reported "payment channel too low"). The recovery path here is what stands between that class of
 * drift and a user who cannot spend an escrow they already funded.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
// Type-only: erased at runtime, so the vi.mock below never runs it.
import type { BatchSettlementDepositStrategyContext } from "@x402/evm/batch-settlement/client";

const mockRegister = vi.fn();
const mockSetSpendControls = vi.fn();
const mockBatchSettlementEvmScheme = vi.fn();
/** The wrapped transport. Returning it from `wrapFetchWithPayment` lets each case script the
 *  402/200 sequence and — more to the point — COUNT the attempts. */
const mockPaidTransport = vi.fn();
const mockReadChannelBalanceAndTotalClaimed = vi.fn(async (): Promise<readonly [bigint, bigint]> => [1_000_000n, 0n]);

vi.mock("@x402/fetch", () => ({
  // vi.fn() needs a real `function`, not an arrow, to stay usable via `new`.
  x402Client: vi.fn(function MockX402Client() {
    return { register: mockRegister, setSpendControls: mockSetSpendControls };
  }),
  wrapFetchWithPayment: vi.fn(() => mockPaidTransport),
  x402HTTPClient: vi.fn(function MockX402HTTPClient() {
    return { getPaymentSettleResponse: vi.fn() };
  }),
}));

vi.mock("@x402/evm", () => ({
  toClientEvmSigner: vi.fn((...args: unknown[]) => args[0]),
}));

vi.mock("@x402/evm/batch-settlement/client", () => ({
  BatchSettlementEvmScheme: mockBatchSettlementEvmScheme,
  readChannelBalanceAndTotalClaimed: () => mockReadChannelBalanceAndTotalClaimed(),
}));

import {
  createPaidFetch,
  minimumDepositAtomic,
  PaymentError,
  WebStorageClientChannelStorage,
  readChargedTotal,
  readFundableTokens,
} from "../utils/x402PaidFetch";
import { formatSpend } from "../utils/x402Prices";

const NETWORK = "eip155:10";
const CHANNEL_ID = "0xdd9e576d5d30096bce8ed29916ee2d3faaf3a34269011b881eccfb0e082719d7";

const walletClient = {
  account: { address: "0x1234567890123456789012345678901234567890" },
  signTypedData: vi.fn(),
};

function makeClient(network = NETWORK) {
  return createPaidFetch({
    walletClient,
    publicClient: { readContract: vi.fn() },
    network,
    currency: "USDC",
  });
}

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status });
}

/** A cached channel record, shaped as `WebStorageClientChannelStorage.set` writes it. */
function seedChannel(network: string = NETWORK, overrides: Record<string, unknown> = {}) {
  window.localStorage.setItem(
    `x402-channel:${CHANNEL_ID}`,
    JSON.stringify({
      balance: "0",
      totalClaimed: "0",
      chargedCumulativeAmount: "5000",
      network,
      ...overrides,
    }),
  );
}

describe("PaymentError", () => {
  /**
   * Both getters read a reason code out of a JSON body, and the two callers act on them very
   * differently — `channel_busy` is retried by the tool loop, a drained channel is not. A
   * misclassification is therefore either a retry storm or a dead end, neither of which shows up
   * as a thrown error anywhere.
   */
  it("recognises the transient per-channel lock", () => {
    const err = new PaymentError(402, JSON.stringify({ error: "channel_busy" }));
    expect(err.isChannelBusy).toBe(true);
    expect(err.isDrainedChannel).toBe(false);
  });

  it("recognises a drained channel", () => {
    const err = new PaymentError(
      402,
      JSON.stringify({ error: "invalid_batch_settlement_evm_cumulative_exceeds_balance" }),
    );
    expect(err.isDrainedChannel).toBe(true);
    expect(err.isChannelBusy).toBe(false);
  });

  it("claims neither for an unrelated payment failure", () => {
    const err = new PaymentError(402, JSON.stringify({ error: "invalid_signature" }));
    expect(err.isChannelBusy).toBe(false);
    expect(err.isDrainedChannel).toBe(false);
  });

  /** Bodies are not guaranteed to be JSON — a gateway can return HTML. Classification must fail
   *  closed rather than throw out of a getter, which would surface as a crash instead of a
   *  payment failure. */
  it("survives a non-JSON body without throwing", () => {
    const err = new PaymentError(502, "<html>Bad Gateway</html>");
    expect(err.isChannelBusy).toBe(false);
    expect(err.isDrainedChannel).toBe(false);
    expect(err.status).toBe(502);
    expect(err.body).toBe("<html>Bad Gateway</html>");
  });
});

describe("minimumDepositAtomic", () => {
  /**
   * The floor is 0.50 in each token's own atomic units. The shipped bug hardcoded the
   * 6-decimal figure, so EURe's floor was 5×10⁻¹³ EURe — a no-op that let every deposit
   * collapse to the current request and prompted the wallet per paid call. The decimals
   * come from the registry via CURRENCY_DECIMALS, so a future token cannot silently
   * re-introduce this by having a third decimal count.
   */
  it("floors at 0.50 in each token's own atomic units", () => {
    expect(minimumDepositAtomic("USDC")).toBe(500_000n);
    expect(minimumDepositAtomic("EURC")).toBe(500_000n);
    expect(minimumDepositAtomic("EURe")).toBe(500_000_000_000_000_000n);
  });
});

describe("createPaidFetch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
    mockReadChannelBalanceAndTotalClaimed.mockResolvedValue([1_000_000n, 0n]);
  });

  /**
   * The plan called this "critical": a channel's id hashes its config, so paying on a network the
   * caller did not choose is not a slow path — it is a DIFFERENT channel, and the user is asked to
   * sign a second deposit for escrow they already have. Nothing else in the suite pins it.
   */
  it("registers the scheme on the network it was given, never renegotiating", async () => {
    await makeClient("eip155:8453");

    expect(mockRegister).toHaveBeenCalledTimes(1);
    expect(mockRegister).toHaveBeenCalledWith("eip155:8453", expect.anything());
  });

  it("returns a successful response untouched, with no recovery attempted", async () => {
    mockPaidTransport.mockResolvedValueOnce(jsonResponse(200, { ok: true }));

    const { paidFetch } = await makeClient();
    const res = await paidFetch("https://web-agent.fretchen.eu/search?q=x");

    expect(res.ok).toBe(true);
    expect(mockPaidTransport).toHaveBeenCalledTimes(1);
    expect(mockReadChannelBalanceAndTotalClaimed).not.toHaveBeenCalled();
  });

  /**
   * The contract, and the one this module got wrong: only a 402 is a payment failure. The seller
   * refuses a url or a query with a 400 AFTER the payment has verified, so throwing there told the
   * user their payment had failed when it had not, and withdrew the tool for the rest of the turn
   * over a mistake the model could have corrected in one hop. Nothing else pins this — the tools'
   * own tests stub a `paidFetch` that behaves correctly.
   */
  it("hands back the resource's own refusal instead of calling it a payment failure", async () => {
    seedChannel();
    mockPaidTransport.mockResolvedValueOnce(jsonResponse(400, { error: "url resolves to a non-public address" }));

    const { paidFetch } = await makeClient();
    const res = await paidFetch("https://web-agent.fretchen.eu/fetch?url=http://10.0.0.1/");

    expect(res.ok).toBe(false);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ error: expect.stringContaining("non-public address") });
    // Not a payment problem, so nothing on-chain is consulted and nothing is retried.
    expect(mockReadChannelBalanceAndTotalClaimed).not.toHaveBeenCalled();
    expect(mockPaidTransport).toHaveBeenCalledTimes(1);
  });

  it("hands back an upstream 500 the same way", async () => {
    seedChannel();
    mockPaidTransport.mockResolvedValueOnce(jsonResponse(500, { error: "Internal server error" }));

    const { paidFetch } = await makeClient();
    const res = await paidFetch("https://web-agent.fretchen.eu/search?q=x");

    expect(res.status).toBe(500);
    expect(mockPaidTransport).toHaveBeenCalledTimes(1);
  });

  /**
   * The drained-channel path, and the reason it exists: the SDK tops up from the `balance` on our
   * own cached record rather than from the chain, so a record that has drifted low suppresses the
   * top-up and the call fails on an escrow that is actually funded. Re-reading the chain and
   * retrying once is the fix.
   */
  it("resyncs from chain and retries once when the channel reports drained", async () => {
    seedChannel();
    mockPaidTransport
      .mockResolvedValueOnce(jsonResponse(402, { error: "invalid_batch_settlement_evm_cumulative_exceeds_balance" }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));

    const { paidFetch } = await makeClient();
    const res = await paidFetch("https://web-agent.fretchen.eu/search?q=x");

    expect(res.ok).toBe(true);
    expect(mockReadChannelBalanceAndTotalClaimed).toHaveBeenCalled();
    expect(mockPaidTransport).toHaveBeenCalledTimes(2);
  });

  /**
   * ONCE, not until it works. Looping would re-read the chain on every pass when the true problem
   * is something else entirely, turning one bad request into an RPC hammer — and the comment in
   * the implementation says so, which is worth a test rather than trust.
   */
  it("does not retry a second time when the resynced retry also fails", async () => {
    seedChannel();
    // A fresh Response per call, not one shared instance: a body is single-use, and the
    // implementation reads it on both the first attempt and the retry.
    mockPaidTransport.mockImplementation(() =>
      Promise.resolve(jsonResponse(402, { error: "invalid_batch_settlement_evm_cumulative_exceeds_balance" })),
    );

    const { paidFetch } = await makeClient();
    await expect(paidFetch("https://web-agent.fretchen.eu/search?q=x")).rejects.toThrow(PaymentError);

    expect(mockPaidTransport).toHaveBeenCalledTimes(2);
  });

  it("throws without resyncing for a payment failure that is not a drained channel", async () => {
    seedChannel();
    mockPaidTransport.mockResolvedValueOnce(jsonResponse(402, { error: "channel_busy" }));

    const { paidFetch } = await makeClient();
    const err = await paidFetch("https://web-agent.fretchen.eu/search?q=x").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PaymentError);
    expect((err as PaymentError).isChannelBusy).toBe(true);
    expect(mockPaidTransport).toHaveBeenCalledTimes(1);
    expect(mockReadChannelBalanceAndTotalClaimed).not.toHaveBeenCalled();
  });

  it("reports the top-up so a caller can say a deposit is happening", async () => {
    seedChannel();
    const onTopUp = vi.fn();
    mockPaidTransport
      .mockResolvedValueOnce(jsonResponse(402, { error: "invalid_batch_settlement_evm_cumulative_exceeds_balance" }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));

    const { paidFetch } = await createPaidFetch({
      walletClient,
      publicClient: { readContract: vi.fn() },
      network: NETWORK,
      currency: "USDC",
      onTopUp,
    });
    await paidFetch("https://web-agent.fretchen.eu/search?q=x");

    expect(onTopUp).toHaveBeenCalledTimes(1);
  });
});

/**
 * The chain-aware deposit veto. The SDK decides top-ups from the cache alone, and its
 * record updater (`updateChannelFromSettle`) drops the whole settle update on a cumulative
 * mismatch — so a record that missed one settle response is wedged and asks the user to
 * sign a deposit the channel's cap already covers, once per session. These tests pin OUR
 * half of the remedy: before the strategy answers the SDK's "how big a deposit?", it reads
 * the chain, repairs the record, and vetoes.
 */
describe("depositStrategyFor — chain truth before signing a deposit", () => {
  /** The strategy exactly as createPaidFetch wires it, captured from the mocked scheme. */
  async function buildStrategy() {
    await makeClient();
    const options = mockBatchSettlementEvmScheme.mock.calls.at(-1)![1] as {
      depositStrategy: (context: BatchSettlementDepositStrategyContext) => Promise<string | false>;
    };
    if (!options.depositStrategy) {
      throw new Error("createPaidFetch did not pass a depositStrategy");
    }
    return options.depositStrategy;
  }

  /** The context the SDK passes when it has decided the cached record needs a deposit. */
  function depositContext(overrides: Record<string, unknown> = {}) {
    return {
      channelId: CHANNEL_ID,
      // Local cumulative 5000 + a 1000-atomic request → the pending cumulative the seller checks.
      maxClaimableAmount: "6000",
      minimumDepositAmount: "1000",
      currentBalance: "0",
      requestAmount: "1000",
      depositAmount: "500000",
      clientContext: { balance: "0", totalClaimed: "0", chargedCumulativeAmount: "5000" },
      ...overrides,
    } as unknown as BatchSettlementDepositStrategyContext;
  }

  const stored = () => JSON.parse(window.localStorage.getItem(`x402-channel:${CHANNEL_ID}`)!) as Record<string, string>;

  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.clear();
  });

  it("vetoes the deposit when the chain already covers the pending cumulative, and repairs the record", async () => {
    // The wedge's shape: the cache says balance 0, the chain's cap holds 5.28 (atomic, USDC
    // decimals) — a stale record must not cost the user a deposit.
    seedChannel(NETWORK, { balance: "0", chargedCumulativeAmount: "5000" });
    mockReadChannelBalanceAndTotalClaimed.mockResolvedValueOnce([5_280_000n, 3_000n] as const);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const strategy = await buildStrategy();

    const answer = await strategy(depositContext());

    // `false` is the SDK's documented skip: the payload becomes voucher-only, no deposit.
    expect(answer).toBe(false);
    const record = stored();
    expect(record.balance).toBe("5280000");
    expect(record.totalClaimed).toBe("3000");
    // The local cumulative (5000) leads the chain's totalClaimed (3000) — kept, per
    // resyncFromChain's lag rationale (the cron claims in batches, so totalClaimed lags).
    expect(record.chargedCumulativeAmount).toBe("5000");
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("floors a below-chain cumulative when repairing — a cumulative under totalClaimed is never valid", async () => {
    // The SDK passes the record it just read as clientContext — here the seeded one says 1000.
    seedChannel(NETWORK, { balance: "0", chargedCumulativeAmount: "1000" });
    mockReadChannelBalanceAndTotalClaimed.mockResolvedValueOnce([5_280_000n, 3_000n] as const);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const strategy = await buildStrategy();

    await strategy(
      depositContext({
        clientContext: { balance: "0", totalClaimed: "0", chargedCumulativeAmount: "1000" },
      }),
    );

    expect(stored().chargedCumulativeAmount).toBe("3000");
    vi.restoreAllMocks();
  });

  it("answers the floor when the chain is genuinely short of the pending cumulative", async () => {
    seedChannel(NETWORK, { balance: "0" });
    // 4000 on-chain < the 6000 the call needs → a real top-up: answer the 0.50 floor.
    mockReadChannelBalanceAndTotalClaimed.mockResolvedValueOnce([4_000n, 1_000n] as const);
    const strategy = await buildStrategy();

    const answer = await strategy(depositContext());

    expect(answer).toBe("500000");
    expect(stored().balance).toBe("0");
  });

  it("fails open on an RPC error — the deposit proceeds as the SDK asked", async () => {
    seedChannel(NETWORK, { balance: "0" });
    mockReadChannelBalanceAndTotalClaimed.mockRejectedValueOnce(new Error("RPC down"));
    const strategy = await buildStrategy();

    const answer = await strategy(depositContext());

    expect(answer).toBe("500000");
    expect(stored().balance).toBe("0");
  });

  it("deposits when the chain balance is zero — genuinely unfunded, or another network's record", async () => {
    seedChannel(NETWORK, { balance: "0" });
    mockReadChannelBalanceAndTotalClaimed.mockResolvedValueOnce([0n, 0n] as const);
    const strategy = await buildStrategy();

    const answer = await strategy(depositContext());

    expect(answer).toBe("500000");
    expect(stored().balance).toBe("0");
  });
});

describe("WebStorageClientChannelStorage.resyncFromChain", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("writes the chain's balance over a record that had drifted low", async () => {
    seedChannel(NETWORK, { balance: "0" });
    const storage = new WebStorageClientChannelStorage(window.localStorage, NETWORK);

    await storage.resyncFromChain(() => Promise.resolve([1_000_000n, 2_000n] as const));

    const stored = JSON.parse(window.localStorage.getItem(`x402-channel:${CHANNEL_ID}`)!) as Record<string, string>;
    expect(stored.balance).toBe("1000000");
    expect(stored.totalClaimed).toBe("2000");
  });

  /**
   * `chargedCumulativeAmount` keeps the LOCAL figure when it leads. Settlement is batched by the
   * 12-hourly cron, so on-chain `totalClaimed` legitimately lags; adopting the lagging number
   * makes the next voucher sign below the server's state and collect `cumulative_amount_mismatch`.
   */
  it("keeps the local cumulative when it leads the chain's totalClaimed", async () => {
    seedChannel(NETWORK, { chargedCumulativeAmount: "5000" });
    const storage = new WebStorageClientChannelStorage(window.localStorage, NETWORK);

    await storage.resyncFromChain(() => Promise.resolve([1_000_000n, 2_000n] as const));

    const stored = JSON.parse(window.localStorage.getItem(`x402-channel:${CHANNEL_ID}`)!) as Record<string, string>;
    expect(stored.chargedCumulativeAmount).toBe("5000");
  });

  /** Another chain's escrow is real, just invisible from the chain being read — so a zero there
   *  is not evidence of anything and must not overwrite the record. */
  it("leaves a record belonging to another network alone", async () => {
    seedChannel("eip155:8453", { balance: "777" });
    const storage = new WebStorageClientChannelStorage(window.localStorage, NETWORK);
    const read = vi.fn(() => Promise.resolve([1_000_000n, 0n] as const));

    await storage.resyncFromChain(read);

    expect(read).not.toHaveBeenCalled();
    const stored = JSON.parse(window.localStorage.getItem(`x402-channel:${CHANNEL_ID}`)!) as Record<string, string>;
    expect(stored.balance).toBe("777");
  });

  /** An RPC failure corrupting a good record was the previous implementation's sin — it zeroed
   *  `balance`, which no later write could restore, and every message then signed a fresh $0.50
   *  deposit. */
  it("leaves a record untouched when the chain read throws", async () => {
    seedChannel(NETWORK, { balance: "42" });
    const storage = new WebStorageClientChannelStorage(window.localStorage, NETWORK);

    await storage.resyncFromChain(() => Promise.reject(new Error("RPC down")));

    const stored = JSON.parse(window.localStorage.getItem(`x402-channel:${CHANNEL_ID}`)!) as Record<string, string>;
    expect(stored.balance).toBe("42");
  });
});

describe("readChargedTotal", () => {
  beforeEach(() => window.localStorage.clear());

  it("sums every channel record's cumulative charge, ignoring other keys and broken records", () => {
    window.localStorage.setItem("x402-channel:0xa", JSON.stringify({ chargedCumulativeAmount: "1200" }));
    window.localStorage.setItem("x402-channel:0xb", JSON.stringify({ chargedCumulativeAmount: "300", network: "x" }));
    window.localStorage.setItem("x402-channel:0xc", "{not json");
    window.localStorage.setItem("x402-voucher-signer:0xd", "0xkey");

    expect(readChargedTotal(window.localStorage)).toBe(1500n);
  });

  it("is zero with no channel yet", () => {
    expect(readChargedTotal(window.localStorage)).toBe(0n);
  });
});

describe("formatSpend", () => {
  it("shows atomic units in the IMAGE_PRICE shape, to a tenth of a cent", () => {
    expect(formatSpend(52_340n, "USDC")).toBe("$0.052 USDC");
    expect(formatSpend(1_000n, "EURC")).toBe("€0.001 EURC");
  });
});

describe("readFundableTokens", () => {
  // Base carries all three settlement tokens; the addresses are chain-utils' own.
  const BASE_EURE = "0xbf6e2966A9C3D99C9E4D069E04f7Bdb9C8aa762C";
  const BASE_EURC = "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42";
  const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const wallet = "0x1234567890123456789012345678901234567890" as `0x${string}`;

  /** A public client that answers `balanceOf` from a per-address table. */
  function clientWith(balances: Record<string, bigint | "boom">) {
    return {
      readContract: vi.fn(async ({ address }: { address: string }) => {
        const balance = balances[address];
        if (balance === "boom") throw new Error("RPC down");
        return balance;
      }),
    };
  }

  it("funds only the tokens whose wallet balance covers the deposit floor", async () => {
    // 0 EURe, 1.00 EURC (>= 0.50), 0.10 USDC (< 0.50).
    const client = clientWith({
      [BASE_EURE]: 0n,
      [BASE_EURC]: 1_000_000n,
      [BASE_USDC]: 100_000n,
    });

    const fundable = await readFundableTokens(wallet, client, "eip155:8453");

    expect(fundable("EURe")).toBe(false);
    expect(fundable("EURC")).toBe(true);
    expect(fundable("USDC")).toBe(false);
  });

  it("treats a failing read as unfunded — unknown must not trigger a fallback", async () => {
    const client = clientWith({
      [BASE_EURE]: "boom",
      [BASE_EURC]: "boom",
      [BASE_USDC]: "boom",
    });

    const fundable = await readFundableTokens(wallet, client, "eip155:8453");

    expect(fundable("EURe")).toBe(false);
    expect(fundable("EURC")).toBe(false);
    expect(fundable("USDC")).toBe(false);
  });
});
