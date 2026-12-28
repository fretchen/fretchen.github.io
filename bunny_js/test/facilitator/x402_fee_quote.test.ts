import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { recoverMessageAddress } from "viem";
import { USDC_ADDRESSES } from "@fretchen/chain-utils";
import {
  buildFeeQuote,
  canonicalizeQuote,
  handleFeeQuoteRequest,
  FEE_QUOTE_TTL_SECONDS,
} from "../../src/facilitator/x402_fee_quote";
import { handleFacilitatorRequest } from "../../src/facilitator/facilitator_routes";

// Hardhat account #0 — the same throwaway key the other facilitator tests use.
const TEST_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const TEST_ADDRESS = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

const BASE = "eip155:8453";
const USDC_BASE = USDC_ADDRESSES[BASE];

const ORIGINAL_KEY = process.env.FACILITATOR_WALLET_PRIVATE_KEY;

beforeEach(() => {
  process.env.FACILITATOR_WALLET_PRIVATE_KEY = TEST_KEY;
});

afterEach(() => {
  if (ORIGINAL_KEY === undefined) {
    delete process.env.FACILITATOR_WALLET_PRIVATE_KEY;
  } else {
    process.env.FACILITATOR_WALLET_PRIVATE_KEY = ORIGINAL_KEY;
  }
});

function quoteRequest(query: string, method = "GET"): Request {
  return new Request(`https://facilitator.fretchen.eu/x402/fee-quote${query}`, { method });
}

describe("GET /x402/fee-quote", () => {
  it("returns a flat, eip191-signed quote that recovers to the facilitator address", async () => {
    const res = await handleFeeQuoteRequest(quoteRequest(`?network=${BASE}&asset=${USDC_BASE}`));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      facilitatorFeeQuote: Record<string, unknown> & { signature: `0x${string}` };
    };
    const quote = body.facilitatorFeeQuote;

    expect(quote.quoteId).toBeTruthy();
    expect(quote.facilitatorAddress).toBe(TEST_ADDRESS);
    expect(quote.network).toBe(BASE);
    expect(quote.model).toBe("flat");
    expect(quote.asset).toBe(USDC_BASE);
    expect(quote.flatFee).toBe("10000"); // default 0.01 in USDC's 6 decimals
    expect(quote.expiry).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(quote.expiry).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + FEE_QUOTE_TTL_SECONDS);
    expect(quote.signatureScheme).toBe("eip191");

    // The draft's verification path: canonical JSON (sorted keys, compact) of the quote
    // fields without signature/signatureScheme, recovered against facilitatorAddress.
    const { signature, signatureScheme, ...fields } = quote;
    expect(signatureScheme).toBe("eip191");
    const message = canonicalizeQuote(fields);
    const recovered = await recoverMessageAddress({ message, signature });
    expect(recovered.toLowerCase()).toBe(TEST_ADDRESS.toLowerCase());
  });

  it("accepts an optional amount without changing the flat fee", async () => {
    const res = await handleFeeQuoteRequest(
      quoteRequest(`?network=${BASE}&asset=${USDC_BASE}&amount=123456`),
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { facilitatorFeeQuote: { flatFee: string } };
    expect(body.facilitatorFeeQuote.flatFee).toBe("10000");
  });

  it("rejects a malformed amount with INVALID_AMOUNT", async () => {
    const res = await handleFeeQuoteRequest(
      quoteRequest(`?network=${BASE}&asset=${USDC_BASE}&amount=1.5`),
    );
    expect(res.status).toBe(400);
    expect((await res.json()) as { error: string }).toEqual(
      expect.objectContaining({ error: "INVALID_AMOUNT" }),
    );
  });

  it("rejects an unsupported network with UNSUPPORTED_NETWORK", async () => {
    const res = await handleFeeQuoteRequest(quoteRequest(`?network=eip155:1&asset=${USDC_BASE}`));
    expect(res.status).toBe(400);
    expect((await res.json()) as { error: string }).toEqual(
      expect.objectContaining({ error: "UNSUPPORTED_NETWORK" }),
    );
  });

  it("rejects an asset that is not a fee token on the network with UNSUPPORTED_ASSET", async () => {
    const res = await handleFeeQuoteRequest(
      quoteRequest(`?network=${BASE}&asset=0x000000000000000000000000000000000000dEaD`),
    );
    expect(res.status).toBe(400);
    expect((await res.json()) as { error: string }).toEqual(
      expect.objectContaining({ error: "UNSUPPORTED_ASSET" }),
    );
  });

  it("answers 503 FACILITATOR_NOT_CONFIGURED when no signing key is set", async () => {
    delete process.env.FACILITATOR_WALLET_PRIVATE_KEY;
    const res = await handleFeeQuoteRequest(quoteRequest(`?network=${BASE}&asset=${USDC_BASE}`));
    expect(res.status).toBe(503);
    expect((await res.json()) as { error: string }).toEqual(
      expect.objectContaining({ error: "FACILITATOR_NOT_CONFIGURED" }),
    );
  });

  it("rejects non-GET methods and answers the CORS preflight", async () => {
    expect((await handleFeeQuoteRequest(quoteRequest("", "POST"))).status).toBe(405);
    const preflight = await handleFeeQuoteRequest(quoteRequest("", "OPTIONS"));
    expect(preflight.status).toBe(200);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(preflight.headers.get("Cache-Control")).toBe("no-store");
  });

  it("is routed by handleFacilitatorRequest and listed at the root", async () => {
    const routed = await handleFacilitatorRequest(
      quoteRequest(`?network=${BASE}&asset=${USDC_BASE}`),
    );
    expect(routed.status).toBe(200);

    const root = await handleFacilitatorRequest(new Request("https://facilitator.fretchen.eu/"));
    const rootBody = (await root.json()) as { endpoints: string[]; feeQuote: string };
    expect(rootBody.endpoints).toContain("/x402/fee-quote");
    expect(rootBody.feeQuote).toBe("/x402/fee-quote");
  });
});

describe("canonicalizeQuote", () => {
  it("sorts keys lexicographically, recursively, and emits compact JSON (RFC 8785)", () => {
    expect(canonicalizeQuote({ b: 1, a: "x", c: { y: 2, x: 1 } })).toBe(
      '{"a":"x","b":1,"c":{"x":1,"y":2}}',
    );
    // Matches the draft's example canonical payload byte-for-byte.
    expect(
      canonicalizeQuote({
        model: "flat",
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        flatFee: "1000",
        network: "eip155:8453",
        expiry: 1737400000,
        facilitatorAddress: "0x1234...",
        quoteId: "quote_abc123",
      }),
    ).toBe(
      '{"asset":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","expiry":1737400000,' +
        '"facilitatorAddress":"0x1234...","flatFee":"1000","model":"flat",' +
        '"network":"eip155:8453","quoteId":"quote_abc123"}',
    );
  });
});

describe("buildFeeQuote", () => {
  it("charges the per-token atomic fee, not the 6-decimal nominal figure", async () => {
    // EURe on Base has 18 decimals: 0.01 EURe is 10^16 atomic units.
    const { EURE_ADDRESSES } = await import("@fretchen/chain-utils");
    const result = await buildFeeQuote(BASE, EURE_ADDRESSES[BASE]);
    expect("quote" in result && result.quote.flatFee).toBe("10000000000000000");
  });
});
