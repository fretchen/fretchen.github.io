/**
 * Tests for genimg_x402_token.js - x402 v2 Token Payment Implementation
 *
 * x402 v2 Architecture (Pull Model):
 * - Server offers multiple networks in 402 response (accepts array)
 * - Client selects locally from offered networks (default: accepts[0])
 * - Server can restrict offered networks via `networks` parameter
 * - Test mode follows from the payment payload's network (isTestnet), not a body flag
 *
 * Tests the complete x402 token payment flow:
 * 1. Client requests without payment → 402 with x402 v2 payment header
 * 2. Client provides payment → Facilitator verification
 * 3. Generate image + Mint NFT to client
 * 4. Settle payment via facilitator
 */
import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";

// Import common setup
import {
  createMockContract,
  setupTestEnvironment,
  cleanupTestEnvironment,
  setupDefaultMocks,
  mockFetchResponse,
  makeMockResponse,
  mockMetadataResponse,
  mockViemFunctions,
  mockGenerateAndUploadImage,
} from "./setup.js";

// A minimal valid x-payment header — enough to clear the 402 challenge and reach
// request validation, without a facilitator mock. Used by tests that assert on
// paid-path validation errors (which must fail before verifyPayment is ever called).
const paidRequestPaymentHeader = {
  accepted: {
    network: "eip155:10",
    asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
    payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
  },
  payload: {
    authorization: {
      from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
      to: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
    },
  },
};

describe("genimg_x402_token.js - x402 v2 Token Payment Tests", () => {
  let handle: (typeof import("../genimg_x402_token.js"))["handle"];
  let create402Response: (typeof import("../genimg_x402_token.js"))["create402Response"];
  let createPaymentRequirements: (typeof import("@fretchen/x402-server"))["createPaymentRequirements"];
  let mockContract: ReturnType<typeof createMockContract>;

  beforeAll(async () => {
    // Create mock contract
    mockContract = createMockContract();

    // Setup default mocks
    setupDefaultMocks(mockContract);

    // Dynamic import after mocks
    const module = await import("../genimg_x402_token.js");
    handle = module.handle;
    create402Response = module.create402Response;

    // Import x402 helper functions
    const x402Module = await import("@fretchen/x402-server");
    createPaymentRequirements = x402Module.createPaymentRequirements;
  });

  beforeEach(() => {
    setupTestEnvironment({
      NFT_WALLET_PRIVATE_KEY: "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
      FACILITATOR_URL: "http://localhost:8080",
    });
    vi.clearAllMocks();
    setupDefaultMocks(mockContract);
    mockFetchResponse(mockMetadataResponse);
  });

  afterEach(() => {
    cleanupTestEnvironment();
  });

  // Helper function to setup successful minting flow
  // @param {number} mockTokenId - Token ID to use in mock
  // @param {string} network - CAIP-2 network ID (e.g., "eip155:10" or "eip155:11155420")
  function setupSuccessfulMintingFlow(mockTokenId = 42, network = "eip155:10") {
    // Determine contract address based on network
    const contractAddress =
      network === "eip155:11155420"
        ? "0x10827cC42a09D0BAD2d43134C69F0e776D853D85" // Sepolia
        : "0x80f95d330417a4acEfEA415FE9eE28db7A0A1Cdb"; // Mainnet

    mockContract.write.safeMint.mockResolvedValue("0xmintTx");
    mockContract.write.safeTransferFrom.mockResolvedValue("0xtransferTx");
    mockContract.read.mintPrice.mockResolvedValue(BigInt("10000000000000000"));

    const mockPublicClient = {
      getBalance: vi.fn().mockResolvedValue(BigInt("1000000000000000000")), // 1 ETH
      readContract: vi.fn().mockResolvedValue(BigInt("10000000")), // 10 USDC
      getBytecode: vi.fn().mockResolvedValue("0x1234..."), // Contract exists
      waitForTransactionReceipt: vi
        .fn()
        .mockResolvedValueOnce({
          status: "success",
          logs: [
            {
              address: contractAddress, // Use network-specific address
              topics: [
                "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
                "0x0000000000000000000000000000000000000000000000000000000000000000",
                "0x000000000000000000000000742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
                `0x${mockTokenId.toString(16).padStart(64, "0")}`,
              ],
            },
          ],
        })
        .mockResolvedValueOnce({
          status: "success",
          logs: [],
        }),
    };

    mockViemFunctions.createPublicClient.mockReturnValue(mockPublicClient);

    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(
        makeMockResponse({ isValid: true, payer: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb" }),
      )
      .mockResolvedValueOnce(makeMockResponse(mockMetadataResponse))
      .mockResolvedValueOnce(
        makeMockResponse({ success: true, transaction: "0xsettlement", network }),
      );
  }

  describe("create402Response() - x402 v2 Payment Header", () => {
    test("should create 402 response with x402 v2 payment header", () => {
      const paymentRequirements = createPaymentRequirements({
        resourceUrl: "https://api.example.com/genimg",
        description: "AI Image Generation",
        mimeType: "application/json",
        price: { USDC: "1000", EURC: "900", EURe: "900000000000000" },
        payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
      });
      const response = create402Response(paymentRequirements);

      expect(response.statusCode).toBe(402);
      expect(response.headers["X-Payment"]).toBeDefined();

      const payment = JSON.parse(response.headers["X-Payment"]);

      // x402 v2 structure
      expect(payment.x402Version).toBe(2);
      expect(payment.resource).toBeDefined();
      expect(payment.accepts).toBeInstanceOf(Array);
      expect(payment.accepts.length).toBeGreaterThan(0);

      const accept = payment.accepts[0];
      expect(accept.scheme).toBe("exact");
      expect(accept.network).toBe("eip155:11155420"); // Optimism Sepolia (jetzt ZUERST)
      expect(accept.amount).toBe("1000"); // 0.001 USDC (6 decimals)
      expect(accept.asset).toBe("0x5fd84259d66Cd46123540766Be93DFE6D43130D7"); // USDC Sepolia
      expect(accept.extra).toEqual({
        name: "USDC",
        version: "2",
      });
    });

    test("should offer multiple networks in 402 response (Sepolia first)", () => {
      const paymentRequirements = createPaymentRequirements({
        resourceUrl: "/genimg",
        description: "AI Image Generation",
        mimeType: "application/json",
        price: { USDC: "1000", EURC: "900", EURe: "900000000000000" },
        payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
      });
      const response = create402Response(paymentRequirements);
      const payment = JSON.parse(response.headers["X-Payment"]);

      expect(payment.accepts).toBeInstanceOf(Array);
      expect(payment.accepts.length).toBeGreaterThanOrEqual(2); // Multiple networks!

      // ⚠️ ORDER CHANGED: Sepolia is now FIRST in NETWORK_CONFIG
      // This matters because default x402 client selects accepts[0]

      // Optimism Sepolia - NOW FIRST
      const sepolia = payment.accepts[0];
      expect(sepolia.network).toBe("eip155:11155420");
      expect(sepolia.asset).toBe("0x5fd84259d66Cd46123540766Be93DFE6D43130D7");
      expect(sepolia.amount).toBe("1000");

      // Optimism Mainnet - NOW SECOND
      const mainnet = payment.accepts[1];
      expect(mainnet.network).toBe("eip155:10");
      expect(mainnet.asset).toBe("0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85");
      expect(mainnet.amount).toBe("1000");
    });

    test("should include CORS headers", () => {
      const paymentRequirements = createPaymentRequirements({
        resourceUrl: "/genimg",
        description: "AI Image Generation",
        mimeType: "application/json",
        price: { USDC: "1000", EURC: "900", EURe: "900000000000000" },
        payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
      });
      const response = create402Response(paymentRequirements);

      expect(response.headers["Access-Control-Allow-Origin"]).toBe("*");
      expect(response.headers["Access-Control-Allow-Headers"]).toBe("*");
      expect(response.headers["Access-Control-Allow-Methods"]).toBe("*");
      expect(response.headers["Content-Type"]).toBe("application/json");
    });

    test("should include payment in response body", () => {
      const paymentRequirements = createPaymentRequirements({
        resourceUrl: "/genimg",
        description: "AI Image Generation",
        mimeType: "application/json",
        price: { USDC: "1000", EURC: "900", EURe: "900000000000000" },
        payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
      });
      const response = create402Response(paymentRequirements);
      const body = JSON.parse(response.body);

      // x402 Client expects payment fields directly in body (not nested)
      expect(body.x402Version).toBe(2);
      expect(body.accepts).toBeDefined();
      expect(body.resource).toBeDefined();
    });

    test("should restrict to Sepolia only when networks parameter is set", () => {
      // Test server-side network restriction via networks parameter
      const paymentRequirements = createPaymentRequirements({
        resourceUrl: "/genimg",
        description: "AI Image Generation",
        mimeType: "application/json",
        price: { USDC: "1000", EURC: "900", EURe: "900000000000000" },
        payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
        networks: ["eip155:11155420"], // Only Sepolia
      });
      const response = create402Response(paymentRequirements);
      const payment = JSON.parse(response.headers["X-Payment"]);

      // Should only offer Sepolia
      expect(payment.accepts).toBeInstanceOf(Array);
      expect(payment.accepts.length).toBe(1);
      expect(payment.accepts[0].network).toBe("eip155:11155420");
      expect(payment.accepts[0].asset).toBe("0x5fd84259d66Cd46123540766Be93DFE6D43130D7");
    });

    test("should offer all networks when networks parameter is undefined", () => {
      // Test default behavior: offer all networks
      const paymentRequirements = createPaymentRequirements({
        resourceUrl: "/genimg",
        description: "AI Image Generation",
        mimeType: "application/json",
        price: { USDC: "1000", EURC: "900", EURe: "900000000000000" },
        payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
        networks: undefined, // Default: all networks
      });
      const response = create402Response(paymentRequirements);
      const payment = JSON.parse(response.headers["X-Payment"]);

      // Should offer all configured networks (Optimism + Base, Mainnet + Testnet)
      expect(payment.accepts).toBeInstanceOf(Array);
      expect(payment.accepts.length).toBeGreaterThanOrEqual(4);
    });
  });

  describe("handle() - Request without payment", () => {
    test("should return 402 when no payment provided", async () => {
      const event = {
        httpMethod: "POST",
        headers: {},
        body: JSON.stringify({
          prompt: "A beautiful sunset",
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(402);
      expect(response.headers["X-Payment"]).toBeDefined();

      const body = JSON.parse(response.body);
      // Body now contains payment fields directly (x402 v2 format)
      expect(body.x402Version).toBe(2);
      expect(body.accepts).toBeDefined();
    });

    test("should carry the bazaar discovery block and service metadata in the 402", async () => {
      const event = {
        httpMethod: "POST",
        headers: {},
        body: JSON.stringify({
          prompt: "A beautiful sunset",
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      const body = JSON.parse(response.body);

      // Bazaar discovery metadata (docs.x402.org/extensions/bazaar), metadata-only: the
      // block is advertised for cataloging, the payment terms themselves are unchanged.
      expect(body.extensions.bazaar.info.input.method).toBe("POST");
      // The example body pins Base, so a probe replaying it is offered Base only.
      expect(body.extensions.bazaar.info.input.body.network).toBe("eip155:8453");
      expect(body.resource.serviceName).toBe("Fretchen Image Generation");
      expect(body.resource.tags).toEqual(["image-generation", "x402", "nft"]);
      expect(body.resource.iconUrl).toBe("https://imagegen-agent.fretchen.eu/favicon.png");
      // The bazaar discovery validation requires an absolute resource URL — a relative
      // path keeps the route unindexable ("resource must start with 'https://'").
      expect(body.resource.url).toBe("https://imagegen-agent.fretchen.eu/imagegen");
      // Buyer-flow guard: the challenge's terms are what they were before the block —
      // all four mainnet entries, all exact-scheme.
      expect(body.accepts).toHaveLength(4);
      expect(body.accepts.every((a: { scheme: string }) => a.scheme === "exact")).toBe(true);
    });

    test("should restrict to Sepolia when network is testnet", async () => {
      const event = {
        httpMethod: "POST",
        headers: {},
        body: JSON.stringify({
          prompt: "Test image",
          network: "eip155:11155420", // Request Sepolia-only
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(402);
      const body = JSON.parse(response.body);

      // Should only offer Sepolia network
      expect(body.accepts).toBeInstanceOf(Array);
      expect(body.accepts.length).toBe(1);
      expect(body.accepts[0].network).toBe("eip155:11155420");
    });

    test("should offer Optimism and Base when network is mainnet (production mode)", async () => {
      const event = {
        httpMethod: "POST",
        headers: {},
        body: JSON.stringify({
          prompt: "Production image",
          network: "eip155:10", // Request Optimism Mainnet
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(402);
      const body = JSON.parse(response.body);

      // When specific network requested, only that network is offered
      expect(body.accepts).toBeInstanceOf(Array);
      expect(body.accepts.length).toBe(1);
      expect(body.accepts[0].network).toBe("eip155:10"); // Optimism Mainnet
    });

    test("should offer Optimism and Base when network is omitted (default: production)", async () => {
      const event = {
        httpMethod: "POST",
        headers: {},
        body: JSON.stringify({
          prompt: "Default behavior",
          // network omitted - default to all mainnet networks (Optimism + Base)
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(402);
      const body = JSON.parse(response.body);

      // Default is production mode: Optimism + Base
      expect(body.accepts).toBeInstanceOf(Array);
      // Optimism: USDC. Base: EURe first (the preference), then EURC, then USDC.
      expect(
        body.accepts.map((a: { network: string; extra: { name: string } }) => [
          a.network,
          a.extra.name,
        ]),
      ).toEqual([
        ["eip155:10", "USD Coin"],
        ["eip155:8453", "Monerium EURe"],
        ["eip155:8453", "EURC"],
        ["eip155:8453", "USD Coin"],
      ]);
    });

    test("should reject an unsupported network instead of offering mainnet", async () => {
      // REGRESSION: this used to fall through to getExpectedNetworks(false) and offer BOTH
      // MAINNETS. eip155:84532 is Base Sepolia — sc_llm_x402's testnet, but no GenImNFT is
      // deployed there — so a caller who thought they were on testnet was handed a real-money
      // offer, and the exact scheme signs for whatever it is offered. This cost real USDC once.
      const event = {
        httpMethod: "POST",
        headers: {},
        body: JSON.stringify({ prompt: "Test", network: "eip155:84532" }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(400);

      const body = JSON.parse(response.body);
      expect(body.error.param).toBe("network");
      expect(body.error.code).toBe("unsupported_network");
      expect(body.error.message).toContain("eip155:84532");
      // The point of the test: no mainnet was offered.
      expect(response.body).not.toContain("accepts");
      expect(response.headers["X-Payment"]).toBeUndefined();
    });

    test("should still answer the 402 challenge for a body it cannot otherwise satisfy", async () => {
      // The network check is the ONE thing validated before the challenge, because it decides
      // the terms. A missing prompt must NOT gate discovery — the ordering rule still holds.
      const event = {
        httpMethod: "POST",
        headers: {},
        body: JSON.stringify({ quality: "hd" }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(402);
      expect(response.headers["X-Payment"]).toBeDefined();
    });

    test("should handle OPTIONS request (CORS preflight)", async () => {
      const event = {
        httpMethod: "OPTIONS",
        headers: {},
        body: "",
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(200);
      expect(response.headers["Access-Control-Allow-Origin"]).toBe("*");
      expect(response.body).toBe("");

      // Regression guard (see #525 / genimg_x402_token.ts): the preflight allow-list
      // must cover every header @x402/fetch sets on the paid retry request, or the
      // browser blocks it with "... is not allowed by Access-Control-Allow-Headers".
      const allowedHeaders = response.headers["Access-Control-Allow-Headers"].toLowerCase();
      for (const header of [
        "content-type",
        "payment-signature",
        "x-payment",
        "access-control-expose-headers",
      ]) {
        expect(allowedHeaders).toContain(header);
      }

      // Regression guard: GET must stay allowed so GET /openapi.json passes preflight
      // for browser-based x402 discovery crawlers.
      expect(response.headers["Access-Control-Allow-Methods"]).toContain("GET");
    });

    test("should reject non-POST requests", async () => {
      const event = {
        httpMethod: "GET",
        headers: {},
        body: "",
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error).toContain("Only POST");
    });

    test("should serve the ERC-8004 registration file on GET and HEAD /.well-known/agent-registration.json", async () => {
      const get = await handle(
        { httpMethod: "GET", headers: {}, body: "", path: "/.well-known/agent-registration.json" },
        {},
      );
      expect(get.statusCode).toBe(200);
      expect(get.headers["Content-Type"]).toBe("application/json");
      expect(get.headers["Access-Control-Allow-Origin"]).toBe("*");
      expect(JSON.parse(get.body).services[0].endpoint).toBe(
        "https://imagegen-agent.fretchen.eu/openapi.json",
      );

      // The offchain agentWallet comes from NFT_WALLET_PUBLIC_KEY, the wallet the 402 pays.
      const payTo = "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C";
      const previous = process.env.NFT_WALLET_PUBLIC_KEY;
      process.env.NFT_WALLET_PUBLIC_KEY = payTo;
      try {
        const withWallet = await handle(
          {
            httpMethod: "GET",
            headers: {},
            body: "",
            path: "/.well-known/agent-registration.json",
          },
          {},
        );
        expect(JSON.parse(withWallet.body).services).toContainEqual({
          name: "agentWallet",
          endpoint: `eip155:8453:${payTo}`,
        });
      } finally {
        if (previous === undefined) delete process.env.NFT_WALLET_PUBLIC_KEY;
        else process.env.NFT_WALLET_PUBLIC_KEY = previous;
      }

      const head = await handle(
        { httpMethod: "HEAD", headers: {}, body: "", path: "/.well-known/agent-registration.json" },
        {},
      );
      expect(head.statusCode).toBe(200);
      expect(head.body).toBe("");
    });

    test("should serve the machine-readable OASF record on GET and HEAD /.well-known/oasf.json", async () => {
      const get = await handle(
        { httpMethod: "GET", headers: {}, body: "", path: "/.well-known/oasf.json" },
        {},
      );
      expect(get.statusCode).toBe(200);
      expect(get.headers["Content-Type"]).toBe("application/json");
      expect(get.headers["Access-Control-Allow-Origin"]).toBe("*");
      const record = JSON.parse(get.body);
      expect(record.schema_version).toBe("1.2.0");
      expect(record.created_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(record.skills).toContainEqual({
        name: "computer_vision/image_generation/text_to_image",
        id: 20201,
      });
      expect(record.domains).toContainEqual({
        name: "media_and_entertainment/content_creation",
        id: 130200,
      });

      const head = await handle(
        { httpMethod: "HEAD", headers: {}, body: "", path: "/.well-known/oasf.json" },
        {},
      );
      expect(head.statusCode).toBe(200);
      expect(head.body).toBe("");
    });

    test("should serve the OpenAPI discovery document on GET /openapi.json", async () => {
      const event = {
        httpMethod: "GET",
        headers: {},
        body: "",
        path: "/openapi.json",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(200);
      expect(response.headers["Content-Type"]).toBe("application/json");
      expect(response.headers["Access-Control-Allow-Origin"]).toBe("*");

      const body = JSON.parse(response.body);
      expect(body.openapi).toBe("3.1.0");
      expect(body.info.title).toBeTruthy();
      expect(body.paths["/"].post["x-payment-info"]).toEqual({
        protocols: ["x402"],
        price: { mode: "fixed", currency: "USD", amount: "0.07" },
      });
      expect(body.paths["/"].post.responses["402"]).toBeDefined();
    });

    test("should serve openapi.json without a leading slash in the path too", async () => {
      const event = {
        httpMethod: "GET",
        headers: {},
        body: "",
        path: "openapi.json",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body).openapi).toBe("3.1.0");
    });

    // /favicon.ico is swallowed by the Scaleway gateway before the function runs, so we
    // serve the icon at /favicon.png (a COMMON_FAVICON_PATHS fallback that reaches us).
    test("should serve the favicon as a base64 image on GET /favicon.png", async () => {
      const event = {
        httpMethod: "GET",
        headers: {},
        body: "",
        path: "/favicon.png",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(200);
      expect(response.headers["Content-Type"]).toBe("image/png");
      expect(response.headers["Access-Control-Allow-Origin"]).toBe("*");
      expect(response.isBase64Encoded).toBe(true);
      // Valid base64 that decodes to a PNG (signature 0x8950).
      const bytes = Buffer.from(response.body, "base64");
      expect(bytes.length).toBeGreaterThan(0);
      expect(bytes[0]).toBe(0x89);
      expect(bytes[1]).toBe(0x50);
    });

    test("should answer a HEAD /favicon.png probe with 200 and an image content-type", async () => {
      const event = {
        httpMethod: "HEAD",
        headers: {},
        body: "",
        path: "/favicon.png",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(200);
      expect(response.headers["Content-Type"]).toBe("image/png");
      expect(response.body).toBe("");
    });

    // The root page is the agent-facing README, served unconditionally — agents send
    // Accept: */* too, so gating on text/html hid the page from the reader it is for.
    // x402scan still gets its <link rel="icon"> first.
    test("should serve the agent-facing root page on GET / regardless of the Accept header", async () => {
      const headerCases: Record<string, string>[] = [
        {},
        { accept: "*/*" },
        { accept: "text/html,application/xhtml+xml" },
      ];
      for (const headers of headerCases) {
        const event = {
          httpMethod: "GET",
          headers,
          body: "",
          path: "/",
        };

        const response = await handle(event, {});

        expect(response.statusCode).toBe(200);
        expect(response.headers["Content-Type"]).toContain("text/html");
        // x402scan parses <link rel="icon"> from this document — it must stay first.
        expect(response.body.indexOf('rel="icon"')).toBeLessThan(response.body.indexOf("<title>"));
        expect(response.body).toContain("/favicon.png");
        expect(response.body).toContain("Fretchen AI Image Generation Service");
        expect(response.body).toContain("/openapi.json");
        expect(response.body).toContain(".well-known/agent-registration.json");
        expect(response.body).toContain(".well-known/oasf.json");
        // The page price is the spec's x-payment-info value, not a hand-restated one.
        // Generated per-token prices (EURe first, each token's own units) — nominal EUR
        // and USD prices differ here, which is exactly why the page must quote both.
        expect(response.body).toContain(
          "POST /imagegen — €0.06 in EURe, €0.06 in EURC, $0.07 in USDC per image",
        );
        expect(response.body).toContain(
          "curl -X POST 'https://imagegen-agent.fretchen.eu/imagegen'",
        );
        expect(response.body).toContain("402");
      }
    });

    test("should reject invalid JSON body", async () => {
      const event = {
        httpMethod: "POST",
        headers: {},
        body: "invalid json{",
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.message).toContain("Invalid JSON");
    });

    test("should reject missing prompt on a paid request", async () => {
      const event = {
        httpMethod: "POST",
        headers: { "x-payment": JSON.stringify(paidRequestPaymentHeader) },
        body: JSON.stringify({}),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.message).toContain("No prompt");
    });

    test("should return the 402 challenge for an unpaid request whatever its body says", async () => {
      // A discovery probe (or any unpaid request) must be answered with the payment terms,
      // not a validation error — even when the body is missing required fields entirely.
      const event = {
        httpMethod: "POST",
        headers: {},
        body: JSON.stringify({ size: "not-a-real-size" }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(402);
      expect(response.headers["X-Payment"]).toBeDefined();
    });
  });

  describe("handle() - Payment verification", () => {
    const validPaymentPayload = {
      x402Version: 2,
      resource: {
        url: "https://api.example.com/genimg",
        description: "AI Image Generation with NFT Certificate",
      },
      accepted: {
        scheme: "exact",
        network: "eip155:10", // Optimism Mainnet
        amount: "1000",
        asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
        payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
        maxTimeoutSeconds: 60,
        extra: {
          name: "USDC",
          version: "2",
        },
      },
      payload: {
        signature: "0x1234567890abcdef...",
        authorization: {
          from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
          to: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
          value: "1000",
          validAfter: "1700000000",
          validBefore: "9999999999",
          nonce: "0xabc123...",
        },
      },
    };

    test("should verify payment with facilitator", async () => {
      // Setup successful minting flow
      const mockTokenId = 42;
      setupSuccessfulMintingFlow(mockTokenId);

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify(validPaymentPayload),
        },
        body: JSON.stringify({
          prompt: "A beautiful sunset",
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(200);

      // Verify facilitator was called
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining("/verify"),
        expect.objectContaining({
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: expect.stringContaining("paymentPayload"),
        }),
      );

      const body = JSON.parse(response.body);
      expect(body.x_nft.owner).toBe("0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb");
      expect(body.data[0].url).toBeDefined();
      expect(body.x_nft.status).toBe("minted");
      expect(body.x_nft.token_id).toBeDefined();
      expect(body.x_nft.mint_tx).toBeDefined();
      expect(body.x_nft.transfer_tx).toBeDefined();
    });

    test("should retry the NFT transfer when the first attempt reverts with a bare execution reverted", async () => {
      // Right after a receipt-confirmed mint, a lagging public RPC answers the
      // safeTransferFrom gas estimate with a bare "execution reverted" and no
      // ERC721NonexistentToken data — so matching specific error texts misses it. After a
      // confirmed mint by the server wallet, any transfer-attempt error is transient RPC
      // state lag, and the transfer must be retried, not surfaced as mint_failed.
      const mockTokenId = 42;
      setupSuccessfulMintingFlow(mockTokenId);
      mockContract.write.safeTransferFrom
        .mockRejectedValueOnce(
          new Error("RpcRequestError: RPC Request failed. Details: execution reverted"),
        )
        .mockResolvedValueOnce("0xtransferTx");

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify(validPaymentPayload),
        },
        body: JSON.stringify({
          prompt: "A beautiful sunset",
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(200);
      expect(mockContract.write.safeTransferFrom).toHaveBeenCalledTimes(2);

      const body = JSON.parse(response.body);
      expect(body.x_nft.status).toBe("minted");
      expect(body.x_nft.token_id).toBe(mockTokenId);
      expect(body.x_nft.transfer_tx).toBeDefined();
    });

    test("should reject invalid payment", async () => {
      // Mock facilitator verification failure
      global.fetch = vi.fn().mockResolvedValueOnce(
        makeMockResponse({
          isValid: false,
          invalidReason: "invalid_exact_evm_payload_signature",
          payer: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
        }),
      );

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify(validPaymentPayload),
        },
        body: JSON.stringify({
          prompt: "A beautiful sunset",
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(402);

      const body = JSON.parse(response.body);
      expect(body.error).toBe("Payment verification failed");
      expect(body.reason).toBe("invalid_exact_evm_payload_signature");
    });

    test("should handle facilitator error", async () => {
      // Mock facilitator network error
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce(makeMockResponse("Internal Server Error", false, 500));

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify(validPaymentPayload),
        },
        body: JSON.stringify({
          prompt: "A beautiful sunset",
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(402);

      const body = JSON.parse(response.body);
      expect(body.error).toBe("Payment verification failed");
      expect(body.reason).toContain("facilitator_error");
    });

    test("should reject unauthorized recipient (not whitelisted)", async () => {
      // Mock facilitator rejection for unauthorized recipient
      global.fetch = vi.fn().mockResolvedValueOnce(
        makeMockResponse({
          isValid: false,
          invalidReason: "unauthorized_agent",
          recipient: "0xUnauthorized123",
        }),
      );

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify(validPaymentPayload),
        },
        body: JSON.stringify({
          prompt: "A beautiful sunset",
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(402);

      const body = JSON.parse(response.body);
      expect(body.error).toBe("Payment verification failed");
      expect(body.reason).toBe("unauthorized_agent");
    });
  });

  describe("handle() - Payment from body", () => {
    test("should accept payment from request body", async () => {
      const validPaymentPayload = {
        x402Version: 2,
        accepted: {
          scheme: "exact",
          network: "eip155:10",
          amount: "1000",
          asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
          payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
        },
        payload: {
          signature: "0x123...",
          authorization: {
            from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
            to: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
            value: "1000",
            validAfter: "1700000000",
            validBefore: "9999999999",
            nonce: "0xabc...",
          },
        },
      };

      const mockTokenId = 99;
      setupSuccessfulMintingFlow(mockTokenId);

      const event = {
        httpMethod: "POST",
        headers: {},
        body: JSON.stringify({
          prompt: "A beautiful sunset",
          payment: validPaymentPayload,
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.x_nft.owner).toBe("0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb");
      expect(body.x_nft.token_id).toBe(mockTokenId);
    });
  });

  describe("handle() - Size and mode parameters", () => {
    test("should accept valid size parameter", async () => {
      const mockTokenId = 77;
      setupSuccessfulMintingFlow(mockTokenId);

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify({
            accepted: {
              network: "eip155:10",
              asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
              payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
            },
            payload: {
              authorization: {
                from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
                to: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
              },
            },
          }),
        },
        body: JSON.stringify({
          prompt: "Test",
          size: "1792x1024",
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(200);

      // The envelope no longer echoes `size`, so assert it reached the generator instead —
      // which is what the caller actually pays for.
      expect(mockGenerateAndUploadImage).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        "bfl",
        "1792x1024",
        "generate",
        null,
      );
    });

    test("should reject invalid size parameter", async () => {
      const event = {
        httpMethod: "POST",
        headers: { "x-payment": JSON.stringify(paidRequestPaymentHeader) },
        body: JSON.stringify({
          prompt: "Test",
          size: "invalid",
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(400);

      const body = JSON.parse(response.body);
      expect(body.error.message).toContain("Invalid size");
    });

    test("should require referenceImage for edit mode", async () => {
      const event = {
        httpMethod: "POST",
        headers: { "x-payment": JSON.stringify(paidRequestPaymentHeader) },
        body: JSON.stringify({
          prompt: "Test",
          mode: "edit",
          // missing referenceImage
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(400);

      const body = JSON.parse(response.body);
      expect(body.error.message).toContain("referenceImage");
    });

    test("should reject a paid request that fails validation before calling the facilitator", async () => {
      const event = {
        httpMethod: "POST",
        headers: { "x-payment": JSON.stringify(paidRequestPaymentHeader) },
        body: JSON.stringify({ prompt: "Test", size: "invalid" }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(400);
      // A malformed paid request must be rejected before verify/settle — the payer is
      // not charged for a request we're about to reject anyway.
      expect(global.fetch).not.toHaveBeenCalled();
    });
  });

  describe("handle() - OpenAI request fields (strict schema)", () => {
    test("should accept an OpenAI-shaped request", async () => {
      setupSuccessfulMintingFlow(90);

      const event = {
        httpMethod: "POST",
        headers: { "x-payment": JSON.stringify(paidRequestPaymentHeader) },
        body: JSON.stringify({
          model: "flux-kontext-pro",
          prompt: "A beautiful sunset",
          size: "1024x1024",
          n: 1,
          response_format: "url",
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(200);

      const body = JSON.parse(response.body);
      expect(body.created).toEqual(expect.any(Number));
      expect(body.data).toHaveLength(1);
      expect(body.data[0].url).toBeDefined();
      expect(body.data[0].revised_prompt).toBeNull();
      expect(body.model).toBe("flux-kontext-pro");
      expect(body.x_nft.status).toBe("minted");
    });

    test("should reject n other than 1", async () => {
      const event = {
        httpMethod: "POST",
        headers: { "x-payment": JSON.stringify(paidRequestPaymentHeader) },
        body: JSON.stringify({ prompt: "Test", n: 2 }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(400);

      const body = JSON.parse(response.body);
      expect(body.error.param).toBe("n");
      expect(body.error.type).toBe("invalid_request_error");
    });

    test("should reject response_format b64_json", async () => {
      const event = {
        httpMethod: "POST",
        headers: { "x-payment": JSON.stringify(paidRequestPaymentHeader) },
        body: JSON.stringify({ prompt: "Test", response_format: "b64_json" }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error.param).toBe("response_format");
    });

    test("should reject an unadvertised model", async () => {
      const event = {
        httpMethod: "POST",
        headers: { "x-payment": JSON.stringify(paidRequestPaymentHeader) },
        body: JSON.stringify({ prompt: "Test", model: "dall-e-3" }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error.param).toBe("model");
    });

    test("should reject an unknown field on a paid request, naming it", async () => {
      const event = {
        httpMethod: "POST",
        headers: { "x-payment": JSON.stringify(paidRequestPaymentHeader) },
        body: JSON.stringify({ prompt: "Test", quality: "hd" }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(400);

      const body = JSON.parse(response.body);
      expect(body.error.param).toBe("quality");
      expect(body.error.code).toBe("unknown_parameter");
      expect(body.error.message).toContain("quality");
      // Rejected before the facilitator is ever contacted — nothing is charged.
      expect(global.fetch).not.toHaveBeenCalled();
    });

    test("should still return the 402 challenge for an UNPAID request with an unknown field", async () => {
      // Strictness must not regress the ordering rule: the payment challenge comes first,
      // so a discovery probe always gets terms rather than a validation error.
      const event = {
        httpMethod: "POST",
        headers: {},
        body: JSON.stringify({ prompt: "Test", quality: "hd" }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(402);
      expect(response.headers["X-Payment"]).toBeDefined();
    });
  });

  describe("handle() - Multi-Network Support (x402 v2 Pull Model)", () => {
    // x402 v2: Server offers networks, client selects locally
    // These tests verify that server correctly processes payments from different networks

    test("should verify Optimism Mainnet payment", async () => {
      const mockTokenId = 100;
      setupSuccessfulMintingFlow(mockTokenId);

      const mainnetPayment = {
        x402Version: 2,
        accepted: {
          scheme: "exact",
          network: "eip155:10", // Optimism Mainnet
          amount: "1000",
          asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", // Mainnet USDC
          payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
        },
        payload: {
          authorization: {
            from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
            to: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
            value: "1000",
          },
        },
        network: "eip155:10", // Client gewähltes Network
      };

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify(mainnetPayment),
        },
        body: JSON.stringify({
          prompt: "Test Mainnet",
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(200);

      // Verify facilitator was called with correct network
      const verifyCall = vi
        .mocked(global.fetch)
        .mock.calls.find((call) => String(call[0]).includes("/verify"));
      if (!verifyCall) {
        throw new Error("verify call not found");
      }

      const verifyBody = JSON.parse(String(verifyCall[1]?.body));
      expect(verifyBody.paymentRequirements.network).toBe("eip155:10");
      expect(verifyBody.paymentRequirements.asset).toBe(
        "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
      );
    });

    describe("paid in EURC on Base", () => {
      const BASE_EURC = "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42";

      function eurcEvent() {
        const payment = {
          x402Version: 2,
          accepted: {
            scheme: "exact",
            network: "eip155:8453",
            amount: "60000",
            asset: BASE_EURC,
            payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
          },
          payload: {
            authorization: {
              from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
              to: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
              value: "60000",
            },
          },
        };
        return {
          httpMethod: "POST",
          headers: { "x-payment": JSON.stringify(payment) },
          body: JSON.stringify({ prompt: "Test EURC" }),
          path: "/genimg",
        };
      }

      test("verifies against EURC requirements at the EURC price", async () => {
        setupSuccessfulMintingFlow(102, "eip155:8453");

        const response = await handle(eurcEvent(), {});
        expect(response.statusCode).toBe(200);

        const verifyCall = vi
          .mocked(global.fetch)
          .mock.calls.find((call) => String(call[0]).includes("/verify"));
        const verifyBody = JSON.parse(String(verifyCall?.[1]?.body));
        // The image's own EURC price (0.06 EURC), not its USDC price and not a conversion of it.
        expect(verifyBody.paymentRequirements).toMatchObject({
          network: "eip155:8453",
          asset: BASE_EURC,
          amount: "60000",
          extra: { name: "EURC", version: "2" },
        });
      });

      test("refuses EURC on a network without EURC, before contacting the facilitator", async () => {
        global.fetch = vi.fn();
        const event = eurcEvent();
        const payment = JSON.parse(event.headers["x-payment"]);
        payment.accepted.network = "eip155:10";
        event.headers["x-payment"] = JSON.stringify(payment);
        event.body = JSON.stringify({ prompt: "Test EURC", network: "eip155:10" });

        const response = await handle(event, {});

        expect(response.statusCode).toBe(402);
        expect(JSON.parse(response.body).reason).toBe("invalid_payment_asset");
        expect(global.fetch).not.toHaveBeenCalled();
      });
    });

    test("should verify Optimism Sepolia payment (test mode)", async () => {
      const mockTokenId = 101;
      setupSuccessfulMintingFlow(mockTokenId, "eip155:11155420"); // Specify Sepolia network

      // A testnet payment gets a mock image, so generateImage never fetches metadata — the
      // sequence is verify then settle, not verify/metadata/settle. Re-mock accordingly, since
      // settlement is awaited now and would otherwise be handed the metadata fixture.
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          makeMockResponse({ isValid: true, payer: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb" }),
        )
        .mockResolvedValueOnce(
          makeMockResponse({
            success: true,
            transaction: "0xsettlement",
            network: "eip155:11155420",
          }),
        );

      const sepoliaPayment = {
        x402Version: 2,
        accepted: {
          scheme: "exact",
          network: "eip155:11155420", // Optimism Sepolia
          amount: "1000",
          asset: "0x5fd84259d66Cd46123540766Be93DFE6D43130D7", // Sepolia USDC
          payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
        },
        payload: {
          authorization: {
            from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
            to: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
            value: "1000",
          },
        },
        network: "eip155:11155420", // Client gewähltes Network
      };

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify(sepoliaPayment),
        },
        // Test mode follows from the payment payload's network (isTestnet(clientNetwork)),
        // not from any body flag.
        body: JSON.stringify({ prompt: "Test Sepolia" }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(200);

      // Verify facilitator was called with correct network
      const verifyCall = vi
        .mocked(global.fetch)
        .mock.calls.find((call) => String(call[0]).includes("/verify"));
      if (!verifyCall) {
        throw new Error("verify call not found");
      }

      const verifyBody = JSON.parse(String(verifyCall[1]?.body));
      expect(verifyBody.paymentRequirements.network).toBe("eip155:11155420");
      expect(verifyBody.paymentRequirements.asset).toBe(
        "0x5fd84259d66Cd46123540766Be93DFE6D43130D7",
      );
    });

    test("uses the configured RPC_URL_<NETWORK> endpoint for the mint client's network", async () => {
      const rpcUrl = "https://opt-mainnet.g.alchemy.com/v2/test-key";
      setupTestEnvironment({ RPC_URL_EIP155_10: rpcUrl });
      setupSuccessfulMintingFlow(102);

      const mainnetPayment = {
        x402Version: 2,
        accepted: {
          scheme: "exact",
          network: "eip155:10",
          amount: "1000",
          asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
          payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
        },
        payload: {
          authorization: {
            from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
            to: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
            value: "1000",
          },
        },
        network: "eip155:10",
      };

      const event = {
        httpMethod: "POST",
        headers: { "x-payment": JSON.stringify(mainnetPayment) },
        body: JSON.stringify({ prompt: "Test RPC wiring" }),
        path: "/genimg",
      };

      try {
        const response = await handle(event, {});
        expect(response.statusCode).toBe(200);

        // Both the public and wallet clients must use the configured RPC endpoint,
        // not viem's rate-limited public default.
        expect(mockViemFunctions.http).toHaveBeenCalledWith(rpcUrl);
      } finally {
        // setupTestEnvironment's custom overrides aren't cleaned up by the shared
        // afterEach (which only clears the base testEnvironment keys) — clear this
        // one explicitly so it can't leak into the next test.
        cleanupTestEnvironment(["RPC_URL_EIP155_10"]);
      }
    });

    test("falls back to the public endpoint when no RPC_URL_<NETWORK> is configured", async () => {
      // No RPC_URL_EIP155_10 set — default test env from setupTestEnvironment().
      setupSuccessfulMintingFlow(103);

      const mainnetPayment = {
        x402Version: 2,
        accepted: {
          scheme: "exact",
          network: "eip155:10",
          amount: "1000",
          asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
          payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
        },
        payload: {
          authorization: {
            from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
            to: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
            value: "1000",
          },
        },
        network: "eip155:10",
      };

      const event = {
        httpMethod: "POST",
        headers: { "x-payment": JSON.stringify(mainnetPayment) },
        body: JSON.stringify({ prompt: "Test RPC fallback" }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(200);

      // Unset RPC_URL_* => getRpcUrl degrades to the network's publicnode fallback —
      // never viem's official default (rate-limited, filters eth_sendTransaction).
      expect(mockViemFunctions.http).toHaveBeenCalledWith("https://optimism-rpc.publicnode.com");
    });

    test("should reject unsupported network (production only accepts Optimism/Base)", async () => {
      const unsupportedPayment = {
        x402Version: 2,
        accepted: {
          scheme: "exact",
          network: "eip155:1", // Ethereum Mainnet (not supported)
          amount: "1000",
          asset: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
          payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
        },
        payload: {
          authorization: {
            from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
            to: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
            value: "1000",
          },
        },
        network: "eip155:1", // Unsupported network
      };

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify(unsupportedPayment),
        },
        body: JSON.stringify({
          prompt: "Test unsupported",
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(402);

      const body = JSON.parse(response.body);
      expect(body.error).toBe("Payment verification failed");
      // Ethereum Mainnet is not in any supported network list. `expected` is every chain the
      // endpoint can be paid on, testnets included — the check is "is GenImNFT deployed here",
      // not a production/test split (see validatePaymentNetwork).
      expect(body.reason).toBe("unsupported_network");
      expect(body.expected).toEqual(["eip155:10", "eip155:8453", "eip155:11155420"]);
      expect(body.received).toBe("eip155:1");
    });

    test("should reject payment when network not specified (no default to Mainnet)", async () => {
      // Payment without network field - MUST be rejected (security requirement)
      const paymentWithoutNetwork = {
        x402Version: 2,
        accepted: {
          scheme: "exact",
          amount: "1000",
          asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
          payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
        },
        payload: {
          authorization: {
            from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
            to: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
            value: "1000",
          },
        },
        // network field missing - no default allowed!
      };

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify(paymentWithoutNetwork),
        },
        body: JSON.stringify({
          prompt: "Test default",
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      // Must return 402 with missing_network error
      expect(response.statusCode).toBe(402);
      const body = JSON.parse(response.body);
      expect(body.reason).toBe("missing_network");
    });
  });

  describe("Token ID Extraction from Mint Event", () => {
    // These tests ensure the TRANSFER_EVENT_HASH bug doesn't reappear
    // Bug context: parseAbiItem().id returns undefined, not the event hash

    test("TRANSFER_EVENT_HASH should match known keccak256 hash", () => {
      // keccak256("Transfer(address,address,uint256)") = 0xddf252ad...
      // This is the well-known ERC721 Transfer event signature
      // If this changes, token ID extraction will break
      const TRANSFER_EVENT_HASH =
        "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

      // Verify the hash matches what's used in mocks and production
      expect(TRANSFER_EVENT_HASH).toBe(
        "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
      );
      expect(TRANSFER_EVENT_HASH.length).toBe(66); // 0x + 64 hex chars
      expect(TRANSFER_EVENT_HASH.startsWith("0x")).toBe(true);
    });

    test("should extract tokenId correctly from various hex formats", () => {
      // Test the parseInt(topics[3], 16) logic works for various token IDs
      const testCases = [
        { hex: "0x0000000000000000000000000000000000000000000000000000000000000001", expected: 1 },
        { hex: "0x000000000000000000000000000000000000000000000000000000000000002a", expected: 42 },
        { hex: "0x0000000000000000000000000000000000000000000000000000000000000003", expected: 3 },
        {
          hex: "0x00000000000000000000000000000000000000000000000000000000000003e8",
          expected: 1000,
        },
        {
          hex: "0x000000000000000000000000000000000000000000000000000000000000ffff",
          expected: 65535,
        },
      ];

      testCases.forEach(({ hex, expected }) => {
        const tokenId = parseInt(hex, 16);
        expect(tokenId).toBe(expected);
      });
    });

    test("should return 200 with x_nft.mint_failed when the mint event is not found", async () => {
      // Setup mock that returns logs without Transfer event from zero address
      mockContract.write.safeMint.mockResolvedValue("0xmintTx");
      mockContract.read.mintPrice.mockResolvedValue(BigInt("10000000000000000"));

      const mockPublicClient = {
        getBalance: vi.fn().mockResolvedValue(BigInt("1000000000000000000")),
        readContract: vi.fn().mockResolvedValue(BigInt("10000000")),
        getBytecode: vi.fn().mockResolvedValue("0x1234..."),
        waitForTransactionReceipt: vi.fn().mockResolvedValue({
          status: "success",
          logs: [], // Empty logs - no Transfer event
        }),
      };

      mockViemFunctions.createPublicClient.mockReturnValue(mockPublicClient);

      // Mock facilitator verification, image service response AND settlement — settlement now
      // runs BEFORE the mint, so it is reached even on this failing-mint path.
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          makeMockResponse({ isValid: true, payer: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb" }),
        )
        .mockResolvedValueOnce(makeMockResponse(mockMetadataResponse))
        .mockResolvedValueOnce(
          makeMockResponse({ success: true, transaction: "0xsettlement", network: "eip155:10" }),
        );

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify({
            accepted: {
              network: "eip155:10",
              asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
              payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
            },
            payload: { authorization: { from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb" } },
          }),
        },
        body: JSON.stringify({ prompt: "Test" }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      // The image was generated and is usable, so a 5xx would be a lie — the chain-side
      // failure is reported in the extension instead.
      expect(response.statusCode).toBe(200);

      const body = JSON.parse(response.body);
      expect(body.data[0].url).toBeDefined();
      expect(body.x_nft.status).toBe("mint_failed");
      expect(body.x_nft.reason).toContain("mint event");
      expect(body.x_nft.token_id).toBeUndefined();

      // The payment settled: settlement precedes the mint, so the caller was charged for the
      // generation they received and the Payment-Response header says so. /verify, the metadata
      // fetch and /settle — three calls, same as the fully successful flow.
      expect(response.headers["Payment-Response"]).toBeDefined();
      // Sending the header is not enough — it is not CORS-safelisted, so a cross-origin
      // browser reads null unless it is named in Expose-Headers. useX402ImageGeneration
      // calls getPaymentSettleResponse on this response and silently got nothing.
      expect(response.headers["Access-Control-Expose-Headers"]).toContain("Payment-Response");
      expect(global.fetch).toHaveBeenCalledTimes(3);
    });

    test("should still return 500 when generation itself fails", async () => {
      // The complement of the case above: nothing was produced, so nothing is owed and the
      // caller should be told the request failed.
      setupSuccessfulMintingFlow(11);
      mockGenerateAndUploadImage.mockRejectedValueOnce(new Error("BFL unreachable"));

      const event = {
        httpMethod: "POST",
        headers: { "x-payment": JSON.stringify(paidRequestPaymentHeader) },
        body: JSON.stringify({ prompt: "Test" }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(500);
      expect(JSON.parse(response.body).error).toContain("Operation failed");
    });

    test("should correctly identify mint event by zero address in topics[1]", async () => {
      // This tests that we properly filter for Transfer FROM zero address (mint)
      // vs regular transfers between addresses
      const mockTokenId = 123;
      const contractAddress = "0x80f95d330417a4acEfEA415FE9eE28db7A0A1Cdb";
      const TRANSFER_EVENT_HASH =
        "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
      const zeroAddress = "0x0000000000000000000000000000000000000000000000000000000000000000";
      const regularAddress = "0x000000000000000000000000742d35Cc6634C0532925a3b844Bc9e7595f0bEb";

      mockContract.write.safeMint.mockResolvedValue("0xmintTx");
      mockContract.write.safeTransferFrom.mockResolvedValue("0xtransferTx");
      mockContract.read.mintPrice.mockResolvedValue(BigInt("10000000000000000"));

      const mockPublicClient = {
        getBalance: vi.fn().mockResolvedValue(BigInt("1000000000000000000")),
        readContract: vi.fn().mockResolvedValue(BigInt("10000000")),
        getBytecode: vi.fn().mockResolvedValue("0x1234..."),
        waitForTransactionReceipt: vi
          .fn()
          .mockResolvedValueOnce({
            status: "success",
            logs: [
              // Regular transfer (NOT a mint) - should be skipped
              {
                address: contractAddress,
                topics: [
                  TRANSFER_EVENT_HASH,
                  regularAddress, // FROM regular address (not zero)
                  regularAddress,
                  "0x0000000000000000000000000000000000000000000000000000000000000001",
                ],
              },
              // Actual mint event (FROM zero address)
              {
                address: contractAddress,
                topics: [
                  TRANSFER_EVENT_HASH,
                  zeroAddress, // FROM zero address = MINT
                  regularAddress,
                  `0x${mockTokenId.toString(16).padStart(64, "0")}`,
                ],
              },
            ],
          })
          .mockResolvedValueOnce({ status: "success", logs: [] }),
      };

      mockViemFunctions.createPublicClient.mockReturnValue(mockPublicClient);

      global.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          makeMockResponse({ isValid: true, payer: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb" }),
        )
        .mockResolvedValueOnce(makeMockResponse(mockMetadataResponse))
        .mockResolvedValueOnce(
          makeMockResponse({ success: true, transaction: "0xsettlement", network: "eip155:10" }),
        );

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify({
            accepted: {
              network: "eip155:10",
              asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
              payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
            },
            payload: { authorization: { from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb" } },
          }),
        },
        body: JSON.stringify({ prompt: "Test" }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(200);

      const body = JSON.parse(response.body);
      expect(body.x_nft.token_id).toBe(mockTokenId); // Should pick the mint, not the regular transfer
    });
  });

  // ============================================================================
  // Pre-Flight Checks Tests (consolidated from preflight_checks.test.js)
  // ============================================================================

  describe("Pre-Flight Checks", () => {
    test("should fail BEFORE image generation when server wallet has insufficient ETH", async () => {
      // Mock publicClient with VERY LOW balance
      const mockPublicClient = {
        getBalance: vi.fn().mockResolvedValue(BigInt("100000000000000")), // 0.0001 ETH
        readContract: vi.fn().mockResolvedValue(BigInt("10000000")),
        getBytecode: vi.fn().mockResolvedValue("0x1234..."),
      };

      mockViemFunctions.createPublicClient.mockReturnValue(mockPublicClient);

      mockContract.read.mintPrice.mockResolvedValue(BigInt("10000000000000000")); // 0.01 ETH

      global.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          makeMockResponse({ isValid: true, payer: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb" }),
        );

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify({
            accepted: {
              network: "eip155:11155420",
              asset: "0x5fd84259d66Cd46123540766Be93DFE6D43130D7",
            },
            payload: { authorization: { from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb" } },
          }),
        },
        body: JSON.stringify({ prompt: "Test image" }),
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(500);
      const body = JSON.parse(response.body);
      expect(body.reason).toBe("insufficient_server_funds");
      expect(body.chain).toBe("OP Sepolia");
    });

    test("should handle RPC errors gracefully during pre-flight checks", async () => {
      const mockPublicClient = {
        getBalance: vi.fn().mockRejectedValue(new Error("RPC connection failed")),
        readContract: vi.fn().mockResolvedValue(BigInt("10000000")),
        getBytecode: vi.fn().mockResolvedValue("0x1234..."),
      };

      mockViemFunctions.createPublicClient.mockReturnValue(mockPublicClient);
      mockContract.read.mintPrice.mockResolvedValue(BigInt("10000000000000000"));

      global.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          makeMockResponse({ isValid: true, payer: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb" }),
        );

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify({
            accepted: {
              network: "eip155:11155420",
              asset: "0x5fd84259d66Cd46123540766Be93DFE6D43130D7",
            },
            payload: { authorization: { from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb" } },
          }),
        },
        body: JSON.stringify({ prompt: "Test" }),
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(500);
      const body = JSON.parse(response.body);
      expect(body.reason).toBe("preflight_check_failed");
    });
  });

  // ============================================================================
  // Security Tests (consolidated from x402_security.test.js)
  // ============================================================================

  describe("Security: Header Encoding", () => {
    test("should decode base64-encoded PAYMENT-SIGNATURE header", async () => {
      const { extractPaymentPayload } = await import("@fretchen/x402-server");

      const paymentPayload = {
        scheme: "exact",
        network: "eip155:11155420",
        authorization: { v: 27, r: "0xabc", s: "0xdef" },
      };

      const base64Encoded = Buffer.from(JSON.stringify(paymentPayload)).toString("base64");
      const headers = { "Payment-Signature": base64Encoded };

      const result = extractPaymentPayload(headers);

      if (!result) {
        throw new Error("expected a decoded payload");
      }
      expect(result.scheme).toBe("exact");
      expect(result.network).toBe("eip155:11155420");
    });

    test("should handle malformed base64 gracefully", async () => {
      const { extractPaymentPayload } = await import("@fretchen/x402-server");

      const headers = { "Payment-Signature": "not-valid-base64!!!" };
      const result = extractPaymentPayload(headers);

      expect(result).toBeNull();
    });

    test("should still support v1 X-PAYMENT header (plain JSON)", async () => {
      const { extractPaymentPayload } = await import("@fretchen/x402-server");

      const paymentPayload = { scheme: "exact", network: "eip155:11155420" };
      const headers = { "X-Payment": JSON.stringify(paymentPayload) };

      const result = extractPaymentPayload(headers);

      if (!result) {
        throw new Error("expected a decoded payload");
      }
      expect(result.network).toBe("eip155:11155420");
    });
  });

  describe("Security: Payment Requirements", () => {
    test("should create payment requirements with all supported networks", async () => {
      const { createPaymentRequirements } = await import("@fretchen/x402-server");
      const { getUSDCConfig } = await import("@fretchen/chain-utils");

      const requirements = createPaymentRequirements({
        resourceUrl: "/test",
        description: "Test Resource",
        mimeType: "application/json",
        price: { USDC: "1000", EURC: "900", EURe: "900000000000000" },
        payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
      });

      expect(requirements.x402Version).toBe(2);
      // USDC on all four networks, plus EURC and EURe on Base and Base Sepolia.
      expect(requirements.accepts).toHaveLength(8);

      const networks = requirements.accepts.map((a) => a.network);
      expect(networks).toContain("eip155:10");
      expect(networks).toContain("eip155:11155420");

      // Every network offers USDC at the USDC price.
      for (const network of new Set(networks)) {
        const usdc = requirements.accepts.find(
          (a) => a.network === network && a.asset === getUSDCConfig(network).address,
        );
        expect(usdc?.amount).toBe("1000");
      }
    });

    test("should validate all supported networks are configured", async () => {
      const { getSupportedNetworks } = await import("@fretchen/x402-server");
      const { getUSDCConfig } = await import("@fretchen/chain-utils");

      const supportedNetworks = getSupportedNetworks();

      expect(supportedNetworks).toContain("eip155:10");
      expect(supportedNetworks).toContain("eip155:11155420");

      for (const network of supportedNetworks) {
        const config = getUSDCConfig(network);
        expect(config.chainId).toBeDefined();
        expect(config.address).toBeDefined();
      }
    });

    /**
     * CRITICAL: EIP-712 Domain Name Validation
     *
     * Background on CVE-2025-12-26 (USDC Domain Name Mismatch):
     * - USDC contracts use different EIP-712 domain names on different networks
     * - Optimism Mainnet: "USD Coin" (official Circle deployment)
     * - Optimism Sepolia: "USDC" (testnet deployment)
     *
     * Why this matters:
     * 1. Client creates EIP-3009 signature using extra.name from 402 response
     * 2. Server verifies using same extra.name (off-chain, passes if both match)
     * 3. Settlement executes on-chain where contract uses its ACTUAL domain name
     *
     * If extra.name is wrong:
     * - Verification PASSES (both sides use same wrong value)
     * - Expensive operations complete (image generation, etc.)
     * - Settlement FAILS (on-chain domain mismatch)
     * - User loses money without receiving service!
     */
    test("should use correct EIP-712 domain names for USDC contracts", async () => {
      const { getUSDCConfig } = await import("@fretchen/chain-utils");

      // Optimism Mainnet uses "USD Coin" (official Circle USDC deployment)
      const mainnetConfig = getUSDCConfig("eip155:10");
      expect(mainnetConfig.usdcName).toBe("USD Coin");

      // Optimism Sepolia uses "USDC" (testnet deployment)
      const sepoliaConfig = getUSDCConfig("eip155:11155420");
      expect(sepoliaConfig.usdcName).toBe("USDC");
    });

    test("should include EIP-712 domain info in payment requirements extra field", async () => {
      const { createPaymentRequirements } = await import("@fretchen/x402-server");

      const requirements = createPaymentRequirements({
        resourceUrl: "/test",
        description: "Test",
        mimeType: "application/json",
        price: { USDC: "1000", EURC: "900", EURe: "900000000000000" },
        payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
      });

      // Find mainnet and sepolia accepts
      const mainnetAccept = requirements.accepts.find((a) => a.network === "eip155:10");
      const sepoliaAccept = requirements.accepts.find((a) => a.network === "eip155:11155420");
      if (!mainnetAccept || !sepoliaAccept) {
        throw new Error("expected both a mainnet and a sepolia accept entry");
      }

      // Verify extra field contains correct EIP-712 domain info
      expect(mainnetAccept.extra).toEqual({
        name: "USD Coin", // Critical: Must match on-chain contract domain
        version: "2",
      });

      expect(sepoliaAccept.extra).toEqual({
        name: "USDC", // Different from mainnet!
        version: "2",
      });
    });

    describe("USDC, EURC and EURe as three parallel price lists", () => {
      test("lists EURe, then EURC, then USDC on Base, and only USDC on Optimism", async () => {
        const { createPaymentRequirements } = await import("@fretchen/x402-server");

        const { accepts } = createPaymentRequirements({
          resourceUrl: "/test",
          description: "Test",
          mimeType: "application/json",
          price: { USDC: "1001", EURC: "850", EURe: "850000000000000" },
          payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
        });

        const byNetwork = (network: string) =>
          accepts.filter((a) => a.network === network).map((a) => a.extra.name);
        // The order is the preference: a stock client pays with the first entry it allows.
        expect(byNetwork("eip155:8453")).toEqual(["Monerium EURe", "EURC", "USD Coin"]);
        expect(byNetwork("eip155:84532")).toEqual(["Monerium EURe", "EURC", "USDC"]);
        expect(byNetwork("eip155:10")).toEqual(["USD Coin"]);
        expect(byNetwork("eip155:11155420")).toEqual(["USDC"]);

        const baseEure = accepts.find(
          (a) => a.network === "eip155:8453" && a.extra.name === "Monerium EURe",
        );
        const baseEurc = accepts.find(
          (a) => a.network === "eip155:8453" && a.extra.name === "EURC",
        );
        const baseUsdc = accepts.find(
          (a) => a.network === "eip155:8453" && a.extra.name === "USD Coin",
        );
        // Each entry carries its own token's price — no conversion between the three.
        expect(baseEurc?.amount).toBe("850");
        expect(baseEurc?.asset).toBe("0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42");
        expect(baseUsdc?.amount).toBe("1001");
        // EURe: the same euro price in its own 18 decimals, on its own address.
        expect(baseEure?.amount).toBe("850000000000000");
        expect(baseEure?.asset).toBe("0xbf6e2966A9C3D99C9E4D069E04f7Bdb9C8aa762C");
      });

      test("marks the EURe entry as Permit2 — and only that entry", async () => {
        const { createPaymentRequirements } = await import("@fretchen/x402-server");

        const { accepts, extensions } = createPaymentRequirements({
          resourceUrl: "/test",
          description: "Test",
          mimeType: "application/json",
          price: { USDC: "1001", EURC: "850", EURe: "850000000000000" },
          payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
        });

        const baseEure = accepts.find(
          (a) => a.network === "eip155:8453" && a.extra.name === "Monerium EURe",
        );
        // EURe has no EIP-3009; without this field the SDK client defaults to it and fails.
        expect(baseEure?.extra).toEqual({
          name: "Monerium EURe",
          version: "1",
          assetTransferMethod: "permit2",
        });
        // The EIP-3009 entries carry the field never — its absence IS the "eip3009" signal.
        for (const accept of accepts.filter((a) => a.extra.name !== "Monerium EURe")) {
          expect(accept.extra).not.toHaveProperty("assetTransferMethod");
        }
        // The challenge advertises gas sponsoring so a fresh wallet can pay EURe with no
        // approve() to Permit2: the client only signs the EIP-2612 permit when this is present.
        expect(extensions).toEqual({ eip2612GasSponsoring: {} });
      });

      test("advertises no gas-sponsoring extension when only EIP-3009 tokens are offered", async () => {
        const { createPaymentRequirements } = await import("@fretchen/x402-server");

        // Optimism only: USDC — no EURe, so no extension.
        const { accepts, extensions } = createPaymentRequirements({
          resourceUrl: "/test",
          description: "Test",
          mimeType: "application/json",
          price: { USDC: "1001", EURC: "850", EURe: "850000000000000" },
          payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
          networks: ["eip155:10"],
        });

        expect(accepts.every((a) => a.extra.name === "USD Coin")).toBe(true);
        expect(extensions).toBeUndefined();
      });

      test("merges caller-supplied extensions with the permit2 one without clobbering", async () => {
        const { createPaymentRequirements } = await import("@fretchen/x402-server");

        const { extensions } = createPaymentRequirements({
          resourceUrl: "/test",
          description: "Test",
          mimeType: "application/json",
          price: { USDC: "1001", EURC: "850", EURe: "850000000000000" },
          payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
          extensions: { bazaar: { info: {} } },
        });

        // Both keys survive the merge — the bazaar block must not clobber the gas-sponsoring
        // entry, and vice versa.
        expect(extensions).toEqual({ eip2612GasSponsoring: {}, bazaar: { info: {} } });
      });
    });
  });

  describe("isListed Parameter", () => {
    test("should pass isListed=true to safeMint when specified", async () => {
      const mockTokenId = 55;
      setupSuccessfulMintingFlow(mockTokenId);

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify({
            accepted: {
              network: "eip155:10",
              asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
              payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
            },
            payload: {
              authorization: {
                from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
              },
            },
          }),
        },
        body: JSON.stringify({
          prompt: "Test with isListed",
          isListed: true,
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(200);

      const body = JSON.parse(response.body);
      expect(body.x_nft.listed).toBe(true);
      expect(body.x_nft.token_id).toBe(mockTokenId);
    });

    test("should default isListed to false when not specified", async () => {
      const mockTokenId = 56;
      setupSuccessfulMintingFlow(mockTokenId);

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify({
            accepted: {
              network: "eip155:10",
              asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
              payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
            },
            payload: {
              authorization: {
                from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
              },
            },
          }),
        },
        body: JSON.stringify({
          prompt: "Test without isListed",
          // isListed not specified
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(200);

      const body = JSON.parse(response.body);
      expect(body.x_nft.listed).toBe(false);
    });

    test("should reject non-boolean isListed values", async () => {
      // BEHAVIOUR CHANGE: this used to be silently coerced to false (`body.isListed === true`),
      // i.e. a caller who asked for a listed NFT got an unlisted one and was still charged.
      // Rejecting is the same principle the rest of the strict schema applies — never
      // silently mishandle a field the caller clearly meant.
      const event = {
        httpMethod: "POST",
        headers: { "x-payment": JSON.stringify(paidRequestPaymentHeader) },
        body: JSON.stringify({
          prompt: "Test with string isListed",
          isListed: "true", // String instead of boolean
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(400);

      const body = JSON.parse(response.body);
      expect(body.error.param).toBe("isListed");
    });

    test("should accept x_nft.listed as an alias for isListed", async () => {
      const mockTokenId = 57;
      setupSuccessfulMintingFlow(mockTokenId);

      const event = {
        httpMethod: "POST",
        headers: { "x-payment": JSON.stringify(paidRequestPaymentHeader) },
        body: JSON.stringify({
          prompt: "Test with x_nft.listed",
          x_nft: { listed: true },
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(200);

      const body = JSON.parse(response.body);
      expect(body.x_nft.listed).toBe(true);
    });
  });

  describe("Settlement flow", () => {
    test("should settle payment via facilitator before minting", async () => {
      const mockTokenId = 88;
      setupSuccessfulMintingFlow(mockTokenId);

      const event = {
        httpMethod: "POST",
        headers: {
          "x-payment": JSON.stringify({
            accepted: {
              network: "eip155:10",
              asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85",
              payTo: "0xAAEBC1441323B8ad6Bdf6793A8428166b510239C",
            },
            payload: {
              authorization: {
                from: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb",
              },
            },
          }),
        },
        body: JSON.stringify({
          prompt: "Test",
        }),
        path: "/genimg",
      };

      const response = await handle(event, {});
      expect(response.statusCode).toBe(200);

      // Settlement is awaited, so by the time handle() resolves the facilitator's /settle has
      // been called (the 3rd fetch) and resolved.
      expect(global.fetch).toHaveBeenCalledTimes(3);

      // Verify settlement actually resolved successfully, not just that the facilitator was
      // called. Catches schema drift in the settle response (e.g. a required field missing from
      // the mock): a settle failure returns 402 with no Payment-Response header (see the next
      // test), so a 200 carrying that header already proves settlement succeeded and the NFT
      // flow ran on top of it.
      expect(response.headers["Payment-Response"]).toBeDefined();
      expect(JSON.parse(response.body).x_nft.status).toBe("minted");
    });

    test("should answer 402 and never mint when settlement fails", async () => {
      // The reason settlement moved ahead of the mint: a payer can invalidate their EIP-3009
      // authorization (cancelAuthorization, or simply moving the balance) during the minutes
      // generation takes. Settling first means that costs them the image rather than costing us
      // an NFT whose mintPrice and gas we already paid.
      const mockTokenId = 91;
      setupSuccessfulMintingFlow(mockTokenId);

      // Same verify + metadata fixtures, but the facilitator refuses to settle.
      global.fetch = vi
        .fn()
        .mockResolvedValueOnce(
          makeMockResponse({ isValid: true, payer: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb" }),
        )
        .mockResolvedValueOnce(makeMockResponse(mockMetadataResponse))
        .mockResolvedValueOnce(
          makeMockResponse({
            success: false,
            errorReason: "invalid_exact_evm_payload_authorization_valid_before",
          }),
        );

      const event = {
        httpMethod: "POST",
        headers: { "x-payment": JSON.stringify(paidRequestPaymentHeader) },
        body: JSON.stringify({ prompt: "Test" }),
        path: "/genimg",
      };

      const response = await handle(event, {});

      expect(response.statusCode).toBe(402);
      expect(JSON.parse(response.body).reason).toBe("settlement_failed");
      expect(response.headers["Payment-Response"]).toBeUndefined();

      // The whole point: no NFT was minted and nothing was transferred.
      expect(mockContract.write.safeMint).not.toHaveBeenCalled();
      expect(mockContract.write.safeTransferFrom).not.toHaveBeenCalled();
    });
  });
});
