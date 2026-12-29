/**
 * Zod schemas for the facilitator's wire contracts.
 *
 * These are the single source for both the response types used internally and the
 * generated `openapi.json` (see `scripts/generate-openapi.ts`) — a shape change here
 * is a type error everywhere it's inconsistent, and a `npm run generate:openapi` away
 * from being documented. Before this file existed, the OpenAPI spec was a hand-written
 * second description of the same shapes with nothing keeping the two in sync; that's
 * exactly how `/supported`'s `facilitatorFees` ended up documented as a bare
 * `{"type": "object"}` while the real disclosure grew a dozen fields across two
 * fee-model phases.
 *
 * Scope is deliberately response-only. The request body (`PaymentRequestSchema`) stays
 * shallow, matching what the facilitator has always done: `exact` and
 * `batch-settlement` payloads have genuinely different shapes that `@x402/evm`
 * validates internally, and re-modeling that here would just be re-implementing the
 * SDK's own validation.
 *
 * Because that request schema is a deliberately *partial* view of a payload we forward rather than
 * own, it must publish as **permissive** — hence `z.looseObject`, not `z.object`. `z.object` only
 * strips unknown keys at parse time, but `z.toJSONSchema` renders it as
 * `additionalProperties: false`, and that shipped: the published `PaymentRequest` declared closed
 * while every real payload carries `x402Version`, `resource`, `payload`, and an `accepted` with
 * `amount`/`asset`/`payTo`/`maxTimeoutSeconds`/`extra`. A client trimming its payload to match the
 * spec would have produced an unverifiable payment — the spec described a request that could not be
 * paid with.
 *
 * Responses stay `z.object`: those are assembled field by field below, so closed is true of them.
 * `test/openapi_generation.test.ts` asserts both directions, because nothing else does.
 *
 * `/verify` and `/settle` hand-assemble their response bodies in `x402_facilitator.ts`
 * rather than serializing an internal result object directly (deliberately — internal
 * types like `SettleResult` carry fields, e.g. `errorMessage`, that must never reach
 * the wire). `VerifyResponseSchema`/`SettleResponseSchema` model exactly what gets
 * assembled there; `x402_facilitator.ts` annotates those object literals with the
 * matching `z.infer<>` type so the compiler catches the two ever falling out of sync.
 * `/supported`, by contrast, serializes its result object unfiltered
 * (`JSON.stringify(capabilities)`), so `SupportedResponseSchema` models
 * `getSupportedCapabilities()`'s full return shape directly.
 */

import { z } from "zod";

// ── Request (shared by /verify and /settle) ──

const AcceptedSchema = z.looseObject({
  network: z.string().optional().describe("CAIP-2 network id, e.g. eip155:10."),
  scheme: z.string().optional().describe("e.g. exact, batch-settlement."),
});

export const PaymentRequestSchema = z
  .looseObject({
    paymentPayload: z
      .looseObject({ accepted: AcceptedSchema })
      .describe(
        "The x402 v2 PaymentPayload the buyer produced — includes accepted.network, " +
          "accepted.scheme, and the signed authorization. Passed through as received; " +
          "the facilitator does not re-derive it.",
      ),
    paymentRequirements: z
      .looseObject({
        amount: z.string().optional().describe("Atomic units of the payment asset."),
      })
      .describe("The x402 v2 PaymentRequirements the seller advertised in its 402 response."),
  })
  .describe("Identical shape for /verify and /settle.");

// ── /verify ──

export const VerifyResponseSchema = z.object({
  isValid: z.boolean(),
  payer: z.string().optional().describe("The buyer's address, when known."),
  invalidReason: z.string().optional().describe("Present when isValid is false."),
  remainingSettlements: z
    .number()
    .int()
    .optional()
    .describe(
      "How many more settlements the seller's current approval (in the payment's token) for this facilitator " +
        "still covers. Present only when a fee is configured and the allowance could be " +
        "read — an early warning before it hits zero.",
    ),
  /**
   * Scheme-specific state, forwarded from the scheme verifier untouched.
   *
   * Omitting it is not cosmetic — it corrupts the seller's channel store. The seller's SDK
   * writes its cached channel record straight from this field, WHOLESALE, with zero defaults:
   *
   *     const ex = result.extra ?? {};
   *     const balance     = readExtraString(ex, "balance", "0");
   *     const refundNonce = readExtraNumber(ex, "refundNonce", 0);
   *
   * A response without `extra` therefore does not leave the record alone, it overwrites the
   * real balance and nonce with zeros on every verify — and stamps `onchainSyncedAt`, marking
   * the poisoned record fresh so later local verifies copy the zeros forward. That was the
   * September incident: "payment channel too low" on funded channels, and refunds reverting on
   * a consumed nonce while escrow sat unrecoverable.
   *
   * Never rebuild it field by field here: verify reads flat keys, settle reads a nested
   * `channelState`, and hand-assembling either is how it was lost in the first place.
   */
  extra: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Scheme-specific state from the verifier, passed through verbatim. For " +
        "batch-settlement this carries the on-chain channel state (balance, totalClaimed, " +
        "refundNonce, withdrawRequestedAt) that the seller caches — omitting it makes the " +
        "seller cache zeros.",
    ),
});

export type VerifyResponseBody = z.infer<typeof VerifyResponseSchema>;

// ── /settle ──

export const FeeStatusSchema = z.enum(["collected", "pending", "failed"]);

/** Facilitator fee receipt per x402 Fee Disclosure proposal (x402-foundation/x402#1016, draft PR #1015). */
export const FacilitatorFeePaidSchema = z.object({
  version: z.string(),
  facilitatorFeePaid: z
    .string()
    .describe("Fee ASSESSED for this payment. Never varies with the collection outcome."),
  asset: z
    .string()
    .describe(
      "Fee token contract address (plain address per draft #1015; the network is the " +
        "top-level `network` field of the SettleResponse).",
    ),
  facilitatorId: z
    .string()
    .describe(
      "URL identifying the facilitator that processed the payment, e.g. https://facilitator.fretchen.eu.",
    ),
  model: z.string(),
  collection: z.object({
    status: FeeStatusSchema,
    txHash: z.string().optional(),
  }),
});

export const SettleResponseSchema = z.object({
  success: z.boolean(),
  payer: z.string().optional(),
  transaction: z
    .string()
    .optional()
    .describe(
      "On-chain settlement tx hash. Empty string on a terminal failure; on " +
        "errorReason settlement_pending it carries the broadcast-but-unconfirmed hash to reconcile.",
    ),
  network: z.string().optional().describe("CAIP-2 network id the settlement ran on."),
  amount: z
    .string()
    .optional()
    .describe(
      "Present only on confirmed batch-settlement claim and settle commands: the value " +
        "this settlement actually moved on-chain, in atomic units of the settled token " +
        "(6 decimals USDC, 18 EURe). For claims that is each channel's cumulative target " +
        "minus its on-chain already-claimed total; for settle commands the swept value. " +
        "Absent for deposits, vouchers and refunds (their SDK amounts are escrow or " +
        "payer-bound refunds — the opposite direction of a charge), for every failure " +
        "(settlement_pending included: the outcome is unknown), and when a transient " +
        "read failure made the claim amount underivable.",
    ),
  errorReason: z.string().optional().describe("Present when success is false."),
  fee: z
    .object({
      collected: z.boolean().describe('True only when status is "collected".'),
      status: FeeStatusSchema,
      txHash: z.string().optional().describe("Fee-collection tx hash, when one was sent."),
      error: z.string().optional(),
    })
    .optional()
    .describe("Present only when a fee is configured for this network."),
  extensions: z
    .object({
      facilitatorFees: z
        .object({
          info: FacilitatorFeePaidSchema,
        })
        .optional(),
    })
    .optional()
    .describe(
      "x402 v2 extensions. facilitatorFees, when present, discloses the fee assessed for " +
        "this payment per the #1016 disclosure proposal — see /supported for the full fee model.",
    ),
  extra: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      "Scheme-specific extras passed through from the underlying scheme (e.g. batch-settlement channel state).",
    ),
});

export type SettleResponseBody = z.infer<typeof SettleResponseSchema>;

// ── /supported ──

/**
 * Facilitator fee disclosure, per x402 Fee Disclosure proposal (coinbase/x402#1016).
 *
 * Wire-format note: the base x402 `SupportedResponse.extensions` is `string[]` (a list
 * of extension KEY names). We advertise the key `"facilitatorFees"` in that array and
 * carry the machine-readable detail in this top-level sibling object — mirroring the
 * `/settle` response, whose `extensions` map also nests a `facilitatorFees` receipt.
 * This keeps `/supported` conformant with the SDK type while still disclosing the fee
 * model for fee-aware multi-facilitator routing.
 */
export const FacilitatorFeesDisclosureSchema = z.object({
  version: z.string(),
  model: z.string(),
  asset: z
    .string()
    .describe(
      '"settled": the fee is charged in the token the payment settles in (USDC; EURC and EURe on Base).',
    ),
  flatFee: z
    .string()
    .describe(
      "The nominal fee in `decimals` units. Tokens with more decimals are charged the same " +
        "nominal amount in their own units — see `assets` for each token's exact atomic figure.",
    ),
  decimals: z.number().int(),
  recipient: z
    .string()
    .describe("Facilitator address that collects the fee (fee recipient / approval spender)."),
  networks: z.array(z.string()).describe("CAIP-2 networks this fee model applies to."),
  fee: z.object({
    amount: z.string(),
    description: z.string(),
    collection: z.string(),
  }),
  setup: z.object({
    description: z.string(),
    function: z.string(),
    spender: z.string(),
    recommended_amount: z.string(),
  }),
  assets: z
    .array(
      z.object({
        network: z.string().describe("CAIP-2 network id."),
        asset: z.string().describe("Token contract address."),
        symbol: z.string(),
        decimals: z.number().int(),
        flatFee: z.string().describe("The fee in this token's atomic units."),
        recommended_amount: z
          .string()
          .describe("Recommended approve() amount in this token's atomic units (1 token)."),
      }),
    )
    .describe(
      "Every token the fee is charged in, per network, with the exact atomic fee and approval. " +
        "EURe has 18 decimals, so its 0.01 fee is 10000000000000000, not the 10000 of USDC/EURC.",
    ),
});

export type FacilitatorFeesDisclosure = z.infer<typeof FacilitatorFeesDisclosureSchema>;

/**
 * Shape of the `/supported` response. Matches `x402Facilitator.getSupported()` (whose
 * `extensions` is `string[]`) plus the optional top-level `facilitatorFees` disclosure.
 * `network` is `string` here to match the SDK class's return type; the base SDK
 * `SupportedResponse` narrows it to `Network`, but that distinction is irrelevant to
 * this response and forcing it would require casting the base return.
 */
export const SupportedResponseSchema = z.object({
  kinds: z
    .array(
      z.object({
        x402Version: z.number().int(),
        scheme: z.string(),
        network: z.string().describe("CAIP-2 network id."),
        extra: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .describe("Every supported (network, scheme) pair."),
  extensions: z
    .array(z.string())
    .describe("Advertised extension keys, e.g. facilitatorFees when a fee is configured."),
  signers: z
    .record(z.string(), z.array(z.string()))
    .describe("Facilitator address(es) per network."),
  facilitatorFees: FacilitatorFeesDisclosureSchema.optional().describe(
    "The full fee model disclosure (amount, recipient, recommended per-token approval) — " +
      "present only when a fee is configured.",
  ),
  /**
   * Onward paths for a caller that has just discovered `/supported` and has nowhere else
   * to go — an agent doing facilitator discovery, or a human who followed a link from a
   * listing. Always present, unlike `facilitatorFees`: it doesn't depend on a fee being
   * configured.
   */
  links: z.object({
    documentation: z.string(),
    source: z.string(),
    openapi: z.string(),
  }),
});

export type SupportedResponseBody = z.infer<typeof SupportedResponseSchema>;

// ── /x402/fee-quote ──

/**
 * Signed facilitator fee quote, per the x402 Fee Disclosure draft
 * (x402-foundation/x402#1016, reference implementation in PR #1015 — not yet merged).
 * The `signature` is an eip191 personal_sign over the RFC 8785 canonical JSON of the quote
 * fields without `signature`/`signatureScheme`; verify by recovering the signer and
 * comparing to `facilitatorAddress`.
 */
export const FacilitatorFeeQuoteSchema = z.object({
  quoteId: z.string().describe("Unique identifier for this quote."),
  facilitatorAddress: z
    .string()
    .describe("Facilitator address that signed the quote (ecrecover target)."),
  network: z.string().describe("CAIP-2 network id the quote applies to."),
  model: z
    .enum(["flat", "bps", "tiered", "hybrid"])
    .describe("Fee model. This facilitator charges `flat`."),
  asset: z.string().describe("Fee token contract address."),
  flatFee: z.string().optional().describe("Flat fee in the asset's atomic units (flat model)."),
  bps: z.number().optional().describe("Basis points (bps model only)."),
  minFee: z.string().optional(),
  maxFee: z.string().optional(),
  expiry: z
    .number()
    .int()
    .describe(
      "Unix timestamp (seconds) when the quote expires; must be ≥ the payment's validBefore.",
    ),
  signature: z.string().describe("eip191 personal_sign over the canonical quote JSON."),
  signatureScheme: z.string().describe('"eip191" for EVM networks.'),
});

export const FeeQuoteResponseSchema = z.object({
  facilitatorFeeQuote: FacilitatorFeeQuoteSchema,
});

export const FeeQuoteErrorSchema = z.object({
  error: z
    .string()
    .describe(
      "UNSUPPORTED_NETWORK | UNSUPPORTED_ASSET | INVALID_AMOUNT | FACILITATOR_NOT_CONFIGURED",
    ),
  message: z.string(),
});

export type FeeQuoteResponseBody = z.infer<typeof FeeQuoteResponseSchema>;
