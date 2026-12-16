/**
 * The buyer's token choice and per-token spend math. EURe (18 decimals) is the preference,
 * USDC (6) the fallback — the failure mode these tests pin is a 6-decimal figure silently
 * applied to an 18-decimal token (a wrong-by-10^12 cap), which is exactly the trap the
 * chain-utils registry warns about.
 */
import { describe, it, expect, vi } from "vitest";
import { getSettlementTokens, type SettlementTokenInfo } from "@fretchen/chain-utils";
// Type-only: erased at runtime.
import type { BatchSettlementDepositStrategyContext } from "@x402/evm/batch-settlement/client";
import {
  channelKey,
  depositStrategyFor,
  selectBuyerToken,
  SpendLedger,
  StoreChannelStorage,
  DEPOSIT_FLOOR,
  SPEND_CAP,
  NETWORK,
} from "../src/index.js";
import { MemoryStore } from "./memoryStore.js";

const CHANNEL_PREFIX = "test-internal/channels/";

const eure = (address = "0x" + "e".repeat(40)): SettlementTokenInfo => ({
  symbol: "EURe",
  address: address as `0x${string}`,
  name: "Monerium EURe",
  version: "1",
  decimals: 18,
  transferMethod: "permit2",
});

const usdc = (address = "0x" + "u".repeat(40)): SettlementTokenInfo => ({
  symbol: "USDC",
  address: address as `0x${string}`,
  name: "USD Coin",
  version: "2",
  decimals: 6,
  transferMethod: "eip3009",
});

/** EURC is in the Base registry but outside the preference — it must sort last, not first. */
const eurc = (address = "0x" + "c".repeat(40)): SettlementTokenInfo => ({
  symbol: "EURC",
  address: address as `0x${string}`,
  name: "Circle EURC",
  version: "2",
  decimals: 6,
  transferMethod: "eip3009",
});

/** 0.50 of a token in its own decimals — the deposit floor the choice is tested against. */
const floor = (token: SettlementTokenInfo): bigint => 50n * 10n ** BigInt(token.decimals - 2);

describe("the settlement-token registry (the one source of token facts)", () => {
  it("lists EURe and USDC on Base, with their real decimals", () => {
    const tokens = getSettlementTokens(NETWORK);
    const bySymbol = Object.fromEntries(tokens.map((t) => [t.symbol, t]));
    expect(bySymbol.EURe?.decimals).toBe(18);
    expect(bySymbol.EURe?.transferMethod).toBe("permit2"); // no EIP-3009 — the SDK pays via Permit2
    expect(bySymbol.USDC?.decimals).toBe(6);
    expect(bySymbol.USDC?.transferMethod).toBe("eip3009");
  });
});

describe("selectBuyerToken", () => {
  it("prefers EURe when the wallet can fund the deposit in it", () => {
    const [e, u] = [eure(), usdc()];
    const chosen = selectBuyerToken([u, e], {
      [e.address.toLowerCase()]: floor(e),
      [u.address.toLowerCase()]: floor(u),
    });
    expect(chosen.symbol).toBe("EURe");
  });

  it("falls back to USDC when only USDC is funded", () => {
    const [e, u] = [eure(), usdc()];
    const chosen = selectBuyerToken([e, u], {
      [e.address.toLowerCase()]: floor(e) - 1n, // a hair short of the floor
      [u.address.toLowerCase()]: floor(u),
    });
    expect(chosen.symbol).toBe("USDC");
  });

  it("fails with a funding hint when neither token covers the deposit", () => {
    expect(() => selectBuyerToken([eure(), usdc()], {})).toThrow(/0\.5 EURe/);
  });

  it("honors a custom deposit floor (the option createBuyer passes through)", () => {
    const [e, u] = [eure(), usdc()];
    const balances = {
      [e.address.toLowerCase()]: floor(e), // funds the default 0.50 floor…
      [u.address.toLowerCase()]: floor(u) - 1n,
    };
    expect(selectBuyerToken([e, u], balances).symbol).toBe("EURe");
    // …but not a raised 1.00 floor
    expect(() => selectBuyerToken([e, u], balances, 1.0)).toThrow(/1 EURe/);
  });

  it("prefers EURe over EURC even when both are funded (EURC is outside the preference)", () => {
    const [e, c] = [eure(), eurc()];
    const chosen = selectBuyerToken([c, e], {
      [e.address.toLowerCase()]: floor(e),
      [c.address.toLowerCase()]: floor(c),
    });
    expect(chosen.symbol).toBe("EURe");
  });

  it("picks EURC only when neither EURe nor USDC is funded", () => {
    const [e, u, c] = [eure(), usdc(), eurc()];
    const chosen = selectBuyerToken([e, u, c], {
      [e.address.toLowerCase()]: floor(e) - 1n,
      [u.address.toLowerCase()]: floor(u) - 1n,
      [c.address.toLowerCase()]: floor(c),
    });
    expect(chosen.symbol).toBe("EURC");
  });
});

/** A paid response whose seller reports the settlement: the ledger's primary source. */
const settled = (amountAtomic: bigint): Response =>
  new Response("{}", {
    headers: { "X-Payment-Response": JSON.stringify({ success: true, amount: amountAtomic.toString() }) },
  });

/** The live shape of a per-call batch-settlement voucher receipt: top-level `amount` is
 *  empty (no on-chain move per call — the charge lands when the claim cron sweeps), the
 *  per-call charge rides in `extra.chargedAmount`. Captured from a real paid web-seller
 *  call after the facilitator settle-amount deploy. */
const voucherReceipt = (chargedAtomic: string): Response =>
  new Response("{}", {
    headers: {
      "X-Payment-Response": JSON.stringify({
        success: true,
        payer: "0xc794d9f8159fd667de2d530d2c512fd46eb67fa7",
        transaction: "",
        network: "eip155:8453",
        amount: "",
        extra: {
          channelState: {
            channelId: "0xa459c6723630cffea2cfe94a607f14c3875ce47d3ac1a93bf5d6819741003298",
            balance: "1926426000000000000",
            totalClaimed: "1426426000000000000",
            chargedCumulativeAmount: "1594969000000000000",
          },
          chargedAmount: chargedAtomic,
        },
      }),
    },
  });

/** A paid response with no settlement header — the ledger falls back to the context delta. */
const bare = (): Response => new Response("{}");

describe("SpendLedger in an 18-decimal token", () => {
  it("converts seller-reported settle amounts with the token's decimals, not an assumed 6", async () => {
    const token = eure();
    const store = new MemoryStore();
    const storage = new StoreChannelStorage(store, token.address, CHANNEL_PREFIX);
    await storage.set("0xchannel", { chargedCumulativeAmount: "0" } as never);
    const ledger = new SpendLedger(storage, token);

    // one 0.01 EURe charge: 10^16 atomic — under a 6-decimal assumption this would read as ~$10,000
    ledger.record("llm hop", settled(10n ** 16n));
    expect(ledger.runSpend()).toBeCloseTo(0.01, 10);
    expect(ledger.spendCapped()).toBe(false);

    // charges up to the cap read as capped in the token's own units
    ledger.record("llm hop", settled(floor(token) / 2n - 10n ** 16n));
    expect(ledger.runSpend()).toBeCloseTo(SPEND_CAP, 10);
    expect(ledger.spendCapped()).toBe(true);
    expect(SPEND_CAP).toBe(0.25);
    expect(DEPOSIT_FLOOR).toBe(0.5);
  });

  it("honors a custom spend cap (the option the caller's env override passes through)", async () => {
    const token = eure();
    const store = new MemoryStore();
    const storage = new StoreChannelStorage(store, token.address, CHANNEL_PREFIX);
    await storage.set("0xchannel", { chargedCumulativeAmount: "0" } as never);
    const ledger = new SpendLedger(storage, token, 0.005);
    ledger.record("llm hop", settled(6n * 10n ** 15n)); // 0.006 EURe > the 0.005 cap
    expect(ledger.spendCapped()).toBe(true);
  });

  it("rejects a non-finite spend cap — a garbage env value must fail fast, not silently unbind it", async () => {
    const token = eure();
    const store = new MemoryStore();
    const storage = new StoreChannelStorage(store, token.address, CHANNEL_PREFIX);
    await storage.set("0xchannel", { chargedCumulativeAmount: "0" } as never);
    // Number("0,05") — the German-locale decimal comma — is NaN; every >= against it is
    // false, so without the guard the cap would never bind
    expect(() => new SpendLedger(storage, token, Number("0,05"))).toThrow(/spend cap/);
  });

  it("counts the voucher receipt's extra.chargedAmount — the per-call charge of a batch-settlement settlement", async () => {
    const token = eure();
    const store = new MemoryStore();
    const storage = new StoreChannelStorage(store, token.address, CHANNEL_PREFIX);
    await storage.set("0xchannel", { chargedCumulativeAmount: "0" } as never);
    const ledger = new SpendLedger(storage, token);

    // the live probe shape: top-level amount is "", extra.chargedAmount carries the 0.005
    // EURe search price (5*10^15 atomic at 18 decimals)
    ledger.record("search_web", voucherReceipt(String(5n * 10n ** 15n)));
    expect(ledger.runSpend()).toBeCloseTo(0.005, 10);

    // a BOTH-fields receipt prefers the per-call charge over the cron-style on-chain amount
    const both = new Response("{}", {
      headers: {
        "X-Payment-Response": JSON.stringify({
          amount: String(10n ** 16n),
          extra: { chargedAmount: String(2n * 10n ** 15n) },
        }),
      },
    });
    ledger.record("llm hop", both);
    expect(ledger.runSpend()).toBeCloseTo(0.007, 10);

    // empty chargedAmount AND empty amount: no usable charge → context delta, no crash
    await storage.set("0xchannel", { chargedCumulativeAmount: String(3n * 10n ** 15n) } as never);
    const emptyBoth = new Response("{}", {
      headers: { "X-Payment-Response": JSON.stringify({ amount: "", extra: { chargedAmount: "" } }) },
    });
    expect(() => ledger.record("search_web", emptyBoth)).not.toThrow();
    expect(ledger.runSpend()).toBeCloseTo(0.01, 10);
  });

  it("falls back to the context delta when the seller reports no settlement header", async () => {
    const token = eure();
    const store = new MemoryStore();
    const storage = new StoreChannelStorage(store, token.address, CHANNEL_PREFIX);
    await storage.set("0xchannel", { chargedCumulativeAmount: "0" } as never);
    const ledger = new SpendLedger(storage, token);

    // the context's charge lands before record() reads it — the delta is this call's price
    await storage.set("0xchannel", { chargedCumulativeAmount: String(10n ** 16n) } as never);
    ledger.record("search_web", bare());
    expect(ledger.runSpend()).toBeCloseTo(0.01, 10);
  });

  it("degrades to the delta on a malformed settlement header instead of crashing", async () => {
    const token = eure();
    const store = new MemoryStore();
    const storage = new StoreChannelStorage(store, token.address, CHANNEL_PREFIX);
    await storage.set("0xchannel", { chargedCumulativeAmount: "0" } as never);
    const ledger = new SpendLedger(storage, token);

    // a paid call must not be lost to a format quirk: garbage header → delta basis
    await storage.set("0xchannel", { chargedCumulativeAmount: String(10n ** 16n) } as never);
    const garbage = new Response("{}", { headers: { "X-Payment-Response": "{not json" } });
    expect(() => ledger.record("llm hop", garbage)).not.toThrow();
    expect(ledger.runSpend()).toBeCloseTo(0.01, 10);

    // same for a header whose amount is not a numeric string
    await storage.set("0xchannel", { chargedCumulativeAmount: String(2n * 10n ** 16n) } as never);
    const nonNumeric = new Response("{}", {
      headers: { "X-Payment-Response": JSON.stringify({ amount: "fifty cents" }) },
    });
    expect(() => ledger.record("search_web", nonNumeric)).not.toThrow();
    expect(ledger.runSpend()).toBeCloseTo(0.02, 10);
  });

  it("does not double-count a header-counted call in a later fallback delta", async () => {
    const token = eure();
    const store = new MemoryStore();
    const storage = new StoreChannelStorage(store, token.address, CHANNEL_PREFIX);
    await storage.set("0xchannel", { chargedCumulativeAmount: "0" } as never);
    const ledger = new SpendLedger(storage, token);

    // the SDK writes the settle back to the context before record() reads it
    await storage.set("0xchannel", { chargedCumulativeAmount: String(10n ** 15n) } as never);
    ledger.record("llm hop", settled(10n ** 15n)); // 0.001 EURe, reported by the seller
    await storage.set("0xchannel", { chargedCumulativeAmount: String(10n ** 15n + 10n ** 16n) } as never);
    ledger.record("search_web", bare()); // fallback: delta must be 0.01, not 0.011
    expect(ledger.runSpend()).toBeCloseTo(0.011, 10);
  });

  it("ignores a corrective jump of the channel's lifetime cumulative (the phantom cap)", async () => {
    const token = eure();
    const store = new MemoryStore();
    const storage = new StoreChannelStorage(store, token.address, CHANNEL_PREFIX);
    // a fresh context against a channel with history: local cumulative 0, but the first
    // paid call corrective-syncs the context to the channel's LIFETIME charges — here the
    // 0.2534 EURe a previous run charged into the same server-side channel.
    await storage.set("0xchannel", { chargedCumulativeAmount: "0" } as never);
    const ledger = new SpendLedger(storage, token);

    const lifetime = 253402n * 10n ** 12n; // 0.253402 EURe, the foreign history
    await storage.set("0xchannel", { chargedCumulativeAmount: String(lifetime + 10n ** 15n) } as never);
    ledger.record("llm hop", settled(10n ** 15n)); // this run's real charge: 0.001 EURe

    expect(ledger.runSpend()).toBeCloseTo(0.001, 10);
    expect(ledger.spendCapped()).toBe(false); // the phantom cap: lifetime >= 0.25 would have hit here
  });

  it("reads only this token's channel records — a USDC record never pollutes an EURe ledger", async () => {
    const [e, u] = [eure("0x" + "e".repeat(40)), usdc("0x" + "u".repeat(40))];
    const store = new MemoryStore();
    const eureStorage = new StoreChannelStorage(store, e.address, CHANNEL_PREFIX);
    const usdcStorage = new StoreChannelStorage(store, u.address, CHANNEL_PREFIX);
    await usdcStorage.set("0xusdcchannel", { chargedCumulativeAmount: "999999" } as never);
    await eureStorage.hydrate();
    expect(eureStorage.chargedTotalAtomic()).toBe(0n); // the USDC record stays out
  });

  it("persists channel contexts under the caller's channel prefix", async () => {
    const token = eure();
    const store = new MemoryStore();
    const storage = new StoreChannelStorage(store, token.address, CHANNEL_PREFIX);
    await storage.set("0xAAA", { chargedCumulativeAmount: "100" } as never);
    expect(store.objects.has(channelKey(CHANNEL_PREFIX, token.address, "0xaaa"))).toBe(true);
    // private by omission: no acl header at all
    expect(store.puts[0].opts.acl).toBeUndefined();
    await storage.hydrate();
    expect(storage.chargedTotalAtomic()).toBe(100n);
  });

  it("reset() deletes every persisted context of the token and clears the memory copy", async () => {
    const token = eure();
    const store = new MemoryStore();
    const storage = new StoreChannelStorage(store, token.address, CHANNEL_PREFIX);
    await storage.set("0xaaa", { chargedCumulativeAmount: "100" } as never);
    await storage.set("0xbbb", { chargedCumulativeAmount: "200" } as never);
    expect(storage.chargedTotalAtomic()).toBe(300n);

    await storage.reset();

    expect(storage.chargedTotalAtomic()).toBe(0n);
    expect(await store.list(CHANNEL_PREFIX)).toEqual([]);
    expect(store.deletes).toEqual([
      channelKey(CHANNEL_PREFIX, token.address, "0xaaa"),
      channelKey(CHANNEL_PREFIX, token.address, "0xbbb"),
    ]);
  });
});

/**
 * The chain-aware deposit veto — the twin of the website buyer's tests
 * (website/test/x402PaidFetch.test.ts, same describe there): the SDK decides top-ups from
 * the cached record alone, and its record updater drops the whole settle update on a
 * cumulative mismatch, so a wedged record re-deposits the floor onto a funded channel once
 * per session (13 × 0.5 EURe onto 5.28, Base mainnet, 2026-12). The strategy reads the chain
 * before answering the SDK's "how big a deposit?", repairs the record, and vetoes.
 */
describe("depositStrategyFor — chain truth before signing a deposit", () => {
  const CHANNEL_ID = ("0x" + "ab".repeat(32)) as `0x${string}`;
  /** 0.5 EURe, the deposit floor in this token's own 18 decimals. */
  const EURE_FLOOR = 5n * 10n ** 17n;

  /** The context the SDK passes once it has decided the cached record needs a deposit. */
  function depositContext(overrides: Record<string, unknown> = {}) {
    return {
      channelId: CHANNEL_ID,
      // Local cumulative 0.005 + a 0.001 request → the pending cumulative the seller checks.
      maxClaimableAmount: "6000000000000000",
      minimumDepositAmount: "1000000000000000",
      currentBalance: "0",
      requestAmount: "1000000000000000",
      depositAmount: EURE_FLOOR.toString(),
      clientContext: { balance: "0", totalClaimed: "0", chargedCumulativeAmount: "5000000000000000" },
      ...overrides,
    } as unknown as BatchSettlementDepositStrategyContext;
  }

  /** A storage seeded with the stale record the SDK read the context from. */
  async function seededStorage(clientContext: Record<string, string>) {
    const store = new MemoryStore();
    const storage = new StoreChannelStorage(store, eure().address, CHANNEL_PREFIX);
    await storage.set(CHANNEL_ID.toLowerCase(), clientContext as never);
    return storage;
  }

  it("vetoes the deposit when the chain already covers the pending cumulative, and repairs the record", async () => {
    // The incident's shape: cache says balance 0, chain holds 1 EURe against a 6000-atomic pending charge.
    const storage = await seededStorage({
      balance: "0",
      totalClaimed: "0",
      chargedCumulativeAmount: "5000000000000000",
    });
    const chainRead = vi.fn(() => Promise.resolve([10n ** 18n, 3n * 10n ** 15n] as const));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const strategy = depositStrategyFor(eure(), DEPOSIT_FLOOR, chainRead, storage);

    const answer = await strategy(depositContext());

    expect(answer).toBe(false); // the SDK's documented skip → voucher-only payload
    expect(chainRead).toHaveBeenCalledWith(CHANNEL_ID);
    const record = (await storage.get(CHANNEL_ID.toLowerCase())) as Record<string, string>;
    expect(record.balance).toBe((10n ** 18n).toString());
    expect(record.totalClaimed).toBe((3n * 10n ** 15n).toString());
    // The local cumulative (0.005 EURe) leads the chain's totalClaimed (0.003) — kept:
    // claims are batched by the cron, so on-chain totalClaimed legitimately lags.
    expect(record.chargedCumulativeAmount).toBe("5000000000000000");
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it("floors a below-chain cumulative when repairing — a cumulative under totalClaimed is never valid", async () => {
    const storage = await seededStorage({
      balance: "0",
      totalClaimed: "0",
      chargedCumulativeAmount: "1000000000000000",
    });
    const chainRead = vi.fn(() => Promise.resolve([10n ** 18n, 3n * 10n ** 15n] as const));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const strategy = depositStrategyFor(eure(), DEPOSIT_FLOOR, chainRead, storage);

    await strategy(
      depositContext({
        clientContext: { balance: "0", totalClaimed: "0", chargedCumulativeAmount: "1000000000000000" },
      }),
    );

    const record = (await storage.get(CHANNEL_ID.toLowerCase())) as Record<string, string>;
    expect(record.chargedCumulativeAmount).toBe((3n * 10n ** 15n).toString());
    vi.restoreAllMocks();
  });

  it("answers the floor when the chain is genuinely short of the pending cumulative", async () => {
    const storage = await seededStorage({
      balance: "0",
      totalClaimed: "0",
      chargedCumulativeAmount: "5000000000000000",
    });
    // 0.004 EURe on-chain < the 0.006 the call needs → a real top-up.
    const chainRead = vi.fn(() => Promise.resolve([4n * 10n ** 15n, 1n * 10n ** 15n] as const));
    const strategy = depositStrategyFor(eure(), DEPOSIT_FLOOR, chainRead, storage);

    const answer = await strategy(depositContext());

    expect(answer).toBe(EURE_FLOOR.toString());
    const record = (await storage.get(CHANNEL_ID.toLowerCase())) as Record<string, string>;
    expect(record.balance).toBe("0"); // no repair write — the deposit proceeds
  });

  it("fails open on an RPC error — the deposit proceeds as the SDK asked", async () => {
    const storage = await seededStorage({
      balance: "0",
      totalClaimed: "0",
      chargedCumulativeAmount: "5000000000000000",
    });
    const chainRead = vi.fn(() => Promise.reject(new Error("RPC down")));
    const strategy = depositStrategyFor(eure(), DEPOSIT_FLOOR, chainRead, storage);

    const answer = await strategy(depositContext());

    expect(answer).toBe(EURE_FLOOR.toString());
  });

  it("deposits when the chain balance is zero — the channel is genuinely unfunded", async () => {
    const storage = await seededStorage({
      balance: "0",
      totalClaimed: "0",
      chargedCumulativeAmount: "5000000000000000",
    });
    const chainRead = vi.fn(() => Promise.resolve([0n, 0n] as const));
    const strategy = depositStrategyFor(eure(), DEPOSIT_FLOOR, chainRead, storage);

    const answer = await strategy(depositContext());

    expect(answer).toBe(EURE_FLOOR.toString());
    const record = (await storage.get(CHANNEL_ID.toLowerCase())) as Record<string, string>;
    expect(record.balance).toBe("0");
  });
});
