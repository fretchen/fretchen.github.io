/**
 * GET /x402/fee-quote — signed facilitator fee quote, per the x402 Fee Disclosure draft
 * (x402-foundation/x402#1016, reference implementation in PR #1015, not yet merged).
 *
 *   GET /x402/fee-quote?network=<CAIP-2>&asset=<token address>&amount=<optional atomic units>
 *   → 200 { facilitatorFeeQuote: { quoteId, facilitatorAddress, network, model, asset,
 *       flatFee, expiry, signature, signatureScheme } }
 *   → 400 { error: "UNSUPPORTED_NETWORK" | "UNSUPPORTED_ASSET" | "INVALID_AMOUNT", message }
 *   → 503 { error: "FACILITATOR_NOT_CONFIGURED" } when no facilitator key is set (read-only)
 *
 * The quote is signed eip191 (personal_sign) over the RFC 8785 canonical JSON of the quote
 * fields (flat object → lexicographic key sort + compact JSON, which is RFC 8785-compliant
 * here per the draft's own implementation note), excluding `signature`/`signatureScheme`.
 * Verifiers recover with recoverMessageAddress({ message: canonicalJson, signature }) and
 * must check it equals `facilitatorAddress`.
 *
 * The fee model is flat: `flatFee` is the per-settlement fee in the requested token's own
 * atomic units ("0" when fees are disabled). `amount` is accepted for forwards-compat with
 * bps models but does not change a flat quote; malformed amounts are rejected INVALID_AMOUNT.
 */

import { feeAmountForToken, getFacilitatorAddress, loadFacilitatorAccount } from "./x402_fee";
import { findFeeToken, getSupportedNetworks } from "./chain_utils";
import { CORS_HEADERS, jsonResponse } from "./http_utils";
import { logger } from "../logger";

/** How long a quote stays valid, in seconds. Advisory for routing; not bound to a payment. */
export const FEE_QUOTE_TTL_SECONDS = 300;

export interface FeeQuote {
  quoteId: string;
  facilitatorAddress: string;
  network: string;
  model: "flat";
  asset: string;
  flatFee: string;
  expiry: number;
}

/** RFC 8785 canonical JSON: lexicographically sorted keys (recursively), no whitespace. */
export function canonicalizeQuote(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeQuote).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeQuote(v)}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value) as string;
}

export async function buildFeeQuote(
  network: string,
  asset: string,
): Promise<{ quote: FeeQuote; signature: `0x${string}` } | { error: string; message: string }> {
  if (!(getSupportedNetworks() as string[]).includes(network)) {
    return { error: "UNSUPPORTED_NETWORK", message: `Network ${network} is not supported` };
  }
  const feeToken = findFeeToken(network, asset);
  if (!feeToken) {
    return {
      error: "UNSUPPORTED_ASSET",
      message: `Asset ${asset} is not a fee token on ${network}`,
    };
  }
  // getFacilitatorAddress() swallows the missing-key error; loadFacilitatorAccount() throws.
  const facilitatorAddress = getFacilitatorAddress();
  if (!facilitatorAddress) {
    return {
      error: "FACILITATOR_NOT_CONFIGURED",
      message: "This facilitator has no signing key configured and cannot issue quotes",
    };
  }
  const account = loadFacilitatorAccount();
  const quote: FeeQuote = {
    quoteId: crypto.randomUUID(),
    facilitatorAddress,
    network,
    model: "flat",
    asset: feeToken.address,
    // The per-token fee in the token's own atomic units; "0" when fees are disabled.
    flatFee: (feeAmountForToken(network, feeToken.address) ?? 0n).toString(),
    expiry: Math.floor(Date.now() / 1000) + FEE_QUOTE_TTL_SECONDS,
  };
  const signature = await account.signMessage({ message: canonicalizeQuote({ ...quote }) });
  return { quote, signature };
}

/** GET /x402/fee-quote handler (web-standard Request/Response, like the other routes). */
export async function handleFeeQuoteRequest(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response("", { status: 200, headers: CORS_HEADERS });
  }
  if (req.method !== "GET") {
    return jsonResponse(405, { error: "Method not allowed. Use GET." });
  }

  const url = new URL(req.url);
  const network = url.searchParams.get("network");
  const asset = url.searchParams.get("asset");
  const amount = url.searchParams.get("amount");

  if (!network) {
    return jsonResponse(400, {
      error: "UNSUPPORTED_NETWORK",
      message: "Query parameter network is required",
    });
  }
  if (!asset) {
    return jsonResponse(400, {
      error: "UNSUPPORTED_ASSET",
      message: "Query parameter asset is required",
    });
  }
  if (amount !== null && !/^\d+$/.test(amount)) {
    return jsonResponse(400, {
      error: "INVALID_AMOUNT",
      message: `Amount must be an integer in atomic units, got "${amount}"`,
    });
  }

  const result = await buildFeeQuote(network, asset);
  if ("error" in result) {
    const status = result.error === "FACILITATOR_NOT_CONFIGURED" ? 503 : 400;
    logger.warn({ error: result.error, network, asset }, "Fee quote refused");
    return jsonResponse(status, result);
  }

  return jsonResponse(200, {
    facilitatorFeeQuote: {
      ...result.quote,
      signature: result.signature,
      signatureScheme: "eip191",
    },
  });
}
