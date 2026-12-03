/**
 * The buyer's token choice and per-token spend math. EURe (18 decimals) is the preference,
 * USDC (6) the fallback — the failure mode these tests pin is a 6-decimal figure silently
 * applied to an 18-decimal token (a wrong-by-10^12 cap), which is exactly the trap the
 * chain-utils registry warns about.
 */
import { describe, it, expect } from "vitest";
import { getSettlementTokens, type SettlementTokenInfo } from "@fretchen/chain-utils";
import { selectBuyerToken, SpendLedger, StoreChannelStorage, DEPOSIT_FLOOR, SPEND_CAP, NETWORK } from "../buyer.js";
import { MemoryStore } from "./memoryStore.js";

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

describe("SpendLedger in an 18-decimal token", () => {
  it("converts atomic charges with the token's decimals, not an assumed 6", async () => {
    const token = eure();
    const store = new MemoryStore();
    const storage = new StoreChannelStorage(store, token.address);
    await storage.set("0xchannel", { chargedCumulativeAmount: "0" } as never);
    const ledger = new SpendLedger(storage, token);

    // one 0.01 EURe charge: 10^16 atomic — under a 6-decimal assumption this would read as ~$10,000
    await storage.set("0xchannel", { chargedCumulativeAmount: String(10n ** 16n) } as never);
    expect(ledger.runSpend()).toBeCloseTo(0.01, 10);
    expect(ledger.spendCapped()).toBe(false);

    // charges up to the cap read as capped in the token's own units
    await storage.set("0xchannel", { chargedCumulativeAmount: String(floor(token) / 2n) } as never);
    expect(ledger.runSpend()).toBeCloseTo(SPEND_CAP, 10);
    expect(ledger.spendCapped()).toBe(true);
    expect(SPEND_CAP).toBe(0.25);
    expect(DEPOSIT_FLOOR).toBe(0.5);
  });

  it("reads only this token's channel records — a USDC record never pollutes an EURe ledger", async () => {
    const [e, u] = [eure("0x" + "e".repeat(40)), usdc("0x" + "u".repeat(40))];
    const store = new MemoryStore();
    const eureStorage = new StoreChannelStorage(store, e.address);
    const usdcStorage = new StoreChannelStorage(store, u.address);
    await usdcStorage.set("0xusdcchannel", { chargedCumulativeAmount: "999999" } as never);
    await eureStorage.hydrate();
    expect(eureStorage.chargedTotalAtomic()).toBe(0n); // the USDC record stays out
  });
});
