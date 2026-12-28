/**
 * Generates `src/facilitator/openapi.facilitator.json` from the Zod schemas in `src/facilitator/x402_schemas.ts`.
 *
 * Run via `npm run generate:openapi` (also runs automatically as part of `npm run
 * build`/`predeploy`). `test/openapi_generation.test.ts` re-runs this same logic and
 * deep-equals it against the committed file — that test is what actually enforces
 * "run this after changing a schema," not this script alone.
 *
 * Only `components.schemas` is generated. `info`, `servers`, `tags`, and `paths` are
 * prose — summaries, descriptions, guidance for callers — not data shapes, so they
 * gain nothing from codegen and stay hand-written below, verbatim from the previous
 * hand-maintained `openapi.json`.
 */

import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { z } from "zod";
import {
  PaymentRequestSchema,
  VerifyResponseSchema,
  SettleResponseSchema,
  SupportedResponseSchema,
  FeeQuoteResponseSchema,
  FeeQuoteErrorSchema,
} from "../src/facilitator/x402_schemas";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUTPUT_PATH = join(__dirname, "..", "src", "facilitator", "openapi.facilitator.json");

/**
 * zod's `toJSONSchema` stamps a top-level `$schema` key (correct for a standalone JSON
 * Schema document) — meaningless nested under `components.schemas.<Name>` in an
 * OpenAPI document, which declares its schema dialect once, globally, via
 * `"openapi": "3.1.0"`. Strip it.
 */
function toComponentSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _$schema, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

export function generateOpenApiSpec(): object {
  return {
    openapi: "3.1.0",
    info: {
      title: "fretchen x402 Facilitator",
      description:
        "x402 v2 facilitator: verifies and settles USDC payments on Optimism and Base. This is protocol infrastructure a seller (resource server) integrates against, not a paid resource — a buyer never calls these endpoints directly; the seller relays a buyer's signed payment payload here to verify and settle it. The facilitator never holds funds and is not a custodian.",
      version: "1.0.0",
      "x-guidance":
        "Sellers: on receiving a request with a payment header, POST { paymentPayload, paymentRequirements } to /verify before delivering the resource, then POST the same body to /settle after delivery. GET /supported once to discover which networks, schemes, and fee model this facilitator advertises. There is no request body for /supported.",
      contact: {
        name: "fretchen",
        url: "https://www.fretchen.eu",
        email: "fretchen.dev@proton.me",
      },
    },
    servers: [{ url: "https://facilitator.fretchen.eu" }],
    tags: [{ name: "x402", description: "x402 v2 payment verification and settlement" }],
    paths: {
      "/verify": {
        post: {
          operationId: "verify",
          summary: "Verify a signed payment off-chain, before delivering the resource",
          description:
            "Called by a seller after receiving a payment header from a buyer. Checks signature validity, sufficient balance, correct recipient, and expiration. Does not move funds. Call this before delivering the resource; call /settle after.",
          tags: ["x402"],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/PaymentRequest" },
              },
            },
          },
          responses: {
            "200": {
              description:
                "Verification result. A 200 status does not imply the payment was valid — check isValid.",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/VerifyResponse" },
                },
              },
            },
            "400": {
              description:
                "Request body was not valid JSON, or was missing paymentPayload/paymentRequirements.",
            },
            "405": { description: "Method not allowed — use POST." },
          },
        },
      },
      "/settle": {
        post: {
          operationId: "settle",
          summary: "Settle a verified payment on-chain",
          description:
            "Called by a seller after delivering the resource. Executes the payment on-chain (EIP-3009 transferWithAuthorization for the exact scheme). Same request shape as /verify.",
          tags: ["x402"],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/PaymentRequest" },
              },
            },
          },
          responses: {
            "200": {
              description:
                "Settlement result. A 200 status does not imply the settlement succeeded — check success.",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/SettleResponse" },
                },
              },
            },
            "400": {
              description:
                "Request body was not valid JSON, or was missing paymentPayload/paymentRequirements.",
            },
            "405": { description: "Method not allowed — use POST." },
          },
        },
      },
      "/supported": {
        get: {
          operationId: "supported",
          summary: "Discover the networks, schemes, and fee model this facilitator advertises",
          description:
            "Called once by a seller (or a buyer's client) to learn what this facilitator supports, before ever calling /verify or /settle. No request body.",
          tags: ["x402"],
          responses: {
            "200": {
              description: "Supported capabilities.",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/SupportedResponse" },
                },
              },
            },
            "405": { description: "Method not allowed — use GET." },
          },
        },
      },
      "/x402/fee-quote": {
        get: {
          operationId: "feeQuote",
          summary:
            "Get a signed fee quote for a network/asset (x402 fee disclosure draft #1016/#1015)",
          description:
            "Returns a facilitator-signed quote of the fee this facilitator charges per settlement " +
            "in the given asset on the given network, so a seller can compare facilitators before " +
            "routing payments. The signature is eip191 over the RFC 8785 canonical JSON of the " +
            "quote fields; verify it recovers to `facilitatorAddress`. No request body.",
          tags: ["x402"],
          parameters: [
            {
              name: "network",
              in: "query",
              required: true,
              description: "CAIP-2 network id, e.g. eip155:8453.",
              schema: { type: "string" },
            },
            {
              name: "asset",
              in: "query",
              required: true,
              description: "Fee token contract address.",
              schema: { type: "string" },
            },
            {
              name: "amount",
              in: "query",
              required: false,
              description:
                "Optional payment amount in atomic units. Accepted for forwards compatibility " +
                "with bps-based fee models; does not change this facilitator's flat fee.",
              schema: { type: "string", pattern: "^[0-9]+$" },
            },
          ],
          responses: {
            "200": {
              description: "Signed fee quote.",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/FeeQuoteResponse" },
                },
              },
            },
            "400": {
              description:
                "UNSUPPORTED_NETWORK, UNSUPPORTED_ASSET, or INVALID_AMOUNT (malformed amount).",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/FeeQuoteError" },
                },
              },
            },
            "405": { description: "Method not allowed — use GET." },
            "503": {
              description: "FACILITATOR_NOT_CONFIGURED — no signing key, quotes unavailable.",
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/FeeQuoteError" },
                },
              },
            },
          },
        },
      },
      "/openapi.json": {
        get: {
          operationId: "openapiSpec",
          summary: "This document",
          tags: ["x402"],
          responses: {
            "200": {
              description: "This OpenAPI document.",
              content: { "application/json": { schema: { type: "object" } } },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        PaymentRequest: toComponentSchema(PaymentRequestSchema),
        VerifyResponse: toComponentSchema(VerifyResponseSchema),
        SettleResponse: toComponentSchema(SettleResponseSchema),
        SupportedResponse: toComponentSchema(SupportedResponseSchema),
        FeeQuoteResponse: toComponentSchema(FeeQuoteResponseSchema),
        FeeQuoteError: toComponentSchema(FeeQuoteErrorSchema),
      },
    },
  };
}

function main() {
  const spec = generateOpenApiSpec();
  // Written unformatted, then Prettier'd by the npm script — the repo's `format:check`
  // covers openapi.json, so a raw JSON.stringify here would make every regeneration
  // fail `npm run check`. The golden-file test compares parsed JSON, so formatting
  // never affects it either way.
  writeFileSync(OUTPUT_PATH, JSON.stringify(spec, null, 2) + "\n");
  console.log(`Generated ${OUTPUT_PATH}`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
