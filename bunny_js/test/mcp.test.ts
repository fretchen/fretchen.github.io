/**
 * Pins the stateless MCP endpoint (docs.x402.org → MCP; modelcontextprotocol.io spec):
 * the JSON-RPC surface a no-session server must answer, and the translation layer that
 * relays tools/call to the REAL twin routers — so these tests exercise the actual challenge
 * configs, cost rules, and payment paths of `searchapi_routes.ts` / `llm_routes.ts`, not a
 * parallel implementation. The x402 SDK surface is mocked the way the handlers' own
 * suites mock it (S3 and secrets stay out); everything between the MCP request and the
 * SDK — event synthesis, the payment-header encoding, the 402/200 translation — is REAL.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

const USDC_TESTNET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
/** The seller's own address (`NFT_WALLET_PUBLIC_KEY`) — Anvil account #2, as elsewhere. */
const RECEIVER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";

const {
  mockVerifyPayment,
  mockSettlePayment,
  mockCreatePaymentRequiredResponse,
  mockEnhancePaymentRequirements,
  mockCreateLLMResourceServer,
  mockReleaseLock,
  mockCallLLMAPI,
  mockSearchWeb,
  mockGetS3Object,
} = vi.hoisted(() => ({
  mockGetS3Object: vi.fn().mockResolvedValue(null),
  mockVerifyPayment: vi.fn(),
  mockSettlePayment: vi.fn(),
  mockCreatePaymentRequiredResponse: vi.fn(),
  // Echoes the base requirements back, as the handlers' own suites do — enough for the
  // REAL createBatchSettlementPaymentRequirements to build accepts from the real config.
  mockEnhancePaymentRequirements: vi.fn(),
  mockCreateLLMResourceServer: vi.fn(),
  mockReleaseLock: vi.fn(),
  mockCallLLMAPI: vi.fn(),
  mockSearchWeb: vi.fn(),
}));

// The seller SDK surface is mocked exactly as far as the handlers need (the resource
// server wants S3 and a receiver-authorizer key); everything else in x402_server.ts —
// createBatchSettlementPaymentRequirements, create402Response, extractPaymentPayload,
// createSettlementHeaders — runs REAL, so the challenge configs that flow through the
// translation are the production ones.
vi.mock("@fretchen/s3-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fretchen/s3-utils")>();
  return { ...actual, getS3Object: mockGetS3Object };
});

vi.mock("@fretchen/x402-server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fretchen/x402-server")>();
  return {
    ...actual,
    createLLMResourceServer: mockCreateLLMResourceServer,
    releaseLock: mockReleaseLock,
  };
});

vi.mock("../src/llm_service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/llm_service.js")>();
  return {
    ...actual,
    callLLMAPI: mockCallLLMAPI,
    // Real formula (matches llm_service.ts's actual tokensToCost — see
    // test/sc_llm_x402.test.ts's mock for the rationale): the settlement-amount tests
    // depend on it computing, not on a fixed stub.
    tokensToCost: (
      usage: {
        prompt_tokens: bigint | number | string;
        completion_tokens: bigint | number | string;
      },
      provider: string,
      symbol: "USDC" | "EURC" | "EURe",
      decimals: number,
    ) => {
      const RATES: Record<string, Record<string, { in: bigint; out: bigint; den: bigint }>> = {
        mistral: {
          USDC: { in: 50n, out: 150n, den: 100n },
          EURC: { in: 44n, out: 150n, den: 100n },
          EURe: { in: 44n, out: 150n, den: 100n },
        },
      };
      const rate = RATES[provider]?.[symbol];
      if (!rate) throw new Error(`Unknown LLM provider: ${provider}`);
      const p = BigInt(usage.prompt_tokens);
      const c = BigInt(usage.completion_tokens);
      const base = (p * rate.in + c * rate.out) / rate.den;
      return decimals === 6 ? base : base * 10n ** BigInt(decimals - 6);
    },
  };
});

vi.mock("../src/search_service.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/search_service.js")>();
  return { ...actual, searchWeb: mockSearchWeb };
});

type JsonRpcResponse = import("../src/mcp_routes.js").JsonRpcResponse;

describe("mcp_routes (stateless paid MCP endpoint)", () => {
  let handle: typeof import("../src/mcp_routes.js").handleMCPRequest;

  beforeAll(async () => {
    process.env.NFT_WALLET_PUBLIC_KEY = RECEIVER;
    ({ handleMCPRequest: handle } = await import("../src/mcp_routes.js"));
  });

  beforeEach(() => {
    vi.clearAllMocks();
    applyMocks();
  });

  /** POST one JSON-RPC message through the native handler. */
  async function rpc(message: unknown, meta?: Record<string, unknown>): Promise<JsonRpcResponse> {
    const body =
      typeof message === "string"
        ? message
        : JSON.stringify(
            typeof meta === "object" && message !== null && typeof message === "object"
              ? { ...message, params: { ...(message as { params?: object }).params, _meta: meta } }
              : message,
          );
    const res = await handle(
      new Request("https://mcp-agent.fretchen.eu/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
      }),
    );
    expect(res.status).toBe(200);
    return JSON.parse(await res.text()) as JsonRpcResponse;
  }

  const INIT = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "t", version: "0" },
    },
  };

  describe("transport surface (stateless Streamable HTTP)", () => {
    it("answers OPTIONS with CORS", async () => {
      const res = await handle(
        new Request("https://mcp-agent.fretchen.eu/mcp", { method: "OPTIONS" }),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
    });

    /**
     * The DECIDED deviation from the scw original: GET answers like a normal origin
     * instead of a blanket 405 — 404 with the honest stateless notice for paths with no
     * content, 200 agent-facing root page at the root (unconditional), and DELETE
     * keeps 405 (session termination is genuinely not a thing here, per the MCP spec).
     */
    /**
     * GET /mcp: the Streamable HTTP spec's answer for a stateless server without the
     * optional GET SSE stream — 405 Allow: POST. 404 here read as "endpoint does not
     * exist" to 8004scan's health probe (marked healthy-POST-serving endpoint unhealthy).
     */
    it("answers GET on the MCP endpoint with 405 Allow: POST, not 404", async () => {
      const res = await handle(new Request("https://mcp-agent.fretchen.eu/mcp", { method: "GET" }));
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
      const body = JSON.parse(await res.text()) as { error: string };
      expect(body.error).toContain("POST only");
    });

    it("answers GET on a contentless path with the honest 404 + notice", async () => {
      const res = await handle(
        new Request("https://mcp-agent.fretchen.eu/other", { method: "GET" }),
      );
      expect(res.status).toBe(404);
      const body = JSON.parse(await res.text()) as { error: string };
      expect(body.error).toContain("POST only");
    });

    // The EIP's optional endpoint-domain proof: 8004scan's verification fetches this file on
    // the MCP service domain and matches registrations against the on-chain agents — the 404
    // it got before kept is_endpoint_verified false for both agents.
    it("serves the ERC-8004 registration file for both relayed agents on GET and HEAD", async () => {
      const res = await handle(
        new Request("https://mcp-agent.fretchen.eu/.well-known/agent-registration.json"),
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      const file = JSON.parse(await res.text()) as {
        type: string;
        name: string;
        registrations: { agentId: number; agentRegistry: string }[];
        services: { name: string; endpoint: string }[];
        supportedTrust: string[];
      };
      expect(file.type).toBe("https://eips.ethereum.org/EIPS/eip-8004#registration-v1");
      expect(file.name).toBe("Fretchen MCP Gateway");
      // One registration per on-chain agent whose tools this origin relays — the domain
      // proof matches either agent against the Base mainnet registry.
      expect(file.registrations).toEqual([
        { agentId: 97599, agentRegistry: "eip155:8453:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" },
        { agentId: 97600, agentRegistry: "eip155:8453:0x8004A169FB4a3325136EB29fA0ceB6D2e539a432" },
      ]);
      expect(file.services).toContainEqual({
        name: "MCP",
        endpoint: "https://mcp-agent.fretchen.eu/mcp",
        version: "2025-06-18",
      });
      expect(file.supportedTrust).toEqual(["reputation", "crypto-economic"]);

      const head = await handle(
        new Request("https://mcp-agent.fretchen.eu/.well-known/agent-registration.json", {
          method: "HEAD",
        }),
      );
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
    });

    /** The root page is the agent-facing gateway README, served unconditionally — agents
     *  send "Accept: star-slash" too. x402scan still gets its <link rel="icon"> first. */
    it("serves the agent-facing gateway page at the origin root regardless of the Accept header", async () => {
      for (const headers of [undefined, { Accept: "*/*" }, { Accept: "text/html" }]) {
        const res = await handle(
          new Request("https://mcp-agent.fretchen.eu/", { method: "GET", headers }),
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toContain("text/html");
        const body = await res.text();
        // x402scan parses <link rel="icon"> from this document — it must stay first.
        expect(body.indexOf('rel="icon"')).toBeLessThan(body.indexOf("<title>"));
        expect(body).toContain("Fretchen MCP Gateway");
        // The gateway points at the two sellers, its domain-proof registration doc, and
        // the free first look: initialize and tools/list respond unpaid.
        expect(body).toContain("https://llm-agent.fretchen.eu/");
        expect(body).toContain("https://web-agent.fretchen.eu/");
        // /fetch is REST-only (no MCP tool) — the page must still name the seller's
        // most-called route and where it lives, or an MCP-only agent never finds it.
        expect(body).toContain("GET /fetch");
        expect(body).toContain("single-page fetch");
        expect(body).toContain(".well-known/agent-registration.json");
        expect(body).toContain("https://mcp-agent.fretchen.eu/mcp");
        expect(body).toContain("tools/list");
        expect(body).toContain("402");
      }
    });

    it("answers DELETE with 405 Allow: POST — no sessions to terminate", async () => {
      const res = await handle(
        new Request("https://mcp-agent.fretchen.eu/mcp", { method: "DELETE" }),
      );
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
    });

    it("answers a parse failure with JSON-RPC error -32700", async () => {
      const res = await rpc("not json{");
      if (!("error" in res)) throw new Error("expected error response");
      expect(res.error.code).toBe(-32700);
      expect(res.id).toBeNull();
    });

    /**
     * The wrapper reads the POST body capped: an oversized message is refused with 413
     * before it is fully buffered, parsed, or paid for. This exercises the STREAM path
     * (no Content-Length, so the per-chunk accounting is what trips the cap).
     */
    it("refuses a streamed POST body over the 1 MB cap with 413, CORS intact", async () => {
      const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < 17; i++) {
            // 17 x 64 KB = 1,088,000 bytes — past the 1,000,000-byte cap mid-stream.
            controller.enqueue(chunk);
          }
          controller.close();
        },
      });
      const res = await handle(
        new Request("https://mcp-agent.fretchen.eu/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: stream,
          // undici requires it for a streamed body; the edge runtime does not send one.
          duplex: "half",
        } as RequestInit),
      );
      expect(res.status).toBe(413);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
    });

    it("rejects JSON-RPC batches — this server speaks single messages", async () => {
      const res = await rpc([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
      if (!("error" in res)) throw new Error("expected error response");
      expect(res.error.code).toBe(-32600);
    });

    it("answers a notification with 202 and an empty body", async () => {
      const res = await handle(
        new Request("https://mcp-agent.fretchen.eu/mcp", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        }),
      );
      expect(res.status).toBe(202);
      expect(await res.text()).toBe("");
    });
  });

  describe("initialize", () => {
    it("negotiates a supported protocol version and announces tool capability", async () => {
      const res = await rpc(INIT);
      if ("error" in res) throw new Error("expected result");
      expect(res.result.protocolVersion).toBe("2025-06-18");
      expect(res.result.capabilities).toEqual({ tools: {} });
      expect(res.result.serverInfo).toEqual({ name: "fretchen-mcp", version: "1.0.0" });
    });

    it("falls back to its own version for an unknown client version", async () => {
      const res = await rpc({ ...INIT, params: { ...INIT.params, protocolVersion: "1999-01-01" } });
      if ("error" in res) throw new Error("expected result");
      expect(res.result.protocolVersion).toBe("2025-06-18");
    });
  });

  describe("tools/list", () => {
    it("lists chat_completion and web_search with the real API's input schemas", async () => {
      const res = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
      if ("error" in res) throw new Error("expected result");
      const tools = res.result.tools as Array<{
        name: string;
        inputSchema: Record<string, unknown>;
      }>;
      expect(tools.map((t) => t.name).sort()).toEqual(["chat_completion", "web_search"]);
      const llm = tools.find((t) => t.name === "chat_completion");
      const search = tools.find((t) => t.name === "web_search");
      expect(Object.keys((llm?.inputSchema.properties ?? {}) as object)).toContain("messages");
      expect(Object.keys((search?.inputSchema.properties ?? {}) as object)).toEqual(["q"]);
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  // The translation layer: tools/call relays to the REAL handlers, so the security and
  // cost rules below are the handlers' own, flowing through the real challenge configs.
  // ════════════════════════════════════════════════════════════════════════════

  describe("tools/call — the payment gate (no free path, by the real handlers)", () => {
    it("answers an unpaid web_search with the real demands and never touches Brave", async () => {
      const res = await rpc({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "web_search", arguments: { q: "x402" } },
      });
      if ("error" in res)
        throw new Error(`expected result, got: ${JSON.stringify(res).slice(0, 300)}`);
      const result = res.result as {
        isError: boolean;
        structuredContent: { x402Version: number; accepts: Array<{ network: string }> };
      };
      expect(result.isError).toBe(true);
      expect(result.structuredContent.x402Version).toBe(2);
      expect(result.structuredContent.accepts.length).toBeGreaterThan(0);
      // Mainnets plus Base Sepolia — testnet is offered because a testnet payment buys the
      // MARKED STAND-IN, never metered Brave. A translation layer that minted its own
      // accepts broke the network pin once; it cannot anymore.
      for (const accept of result.structuredContent.accepts) {
        expect(["eip155:10", "eip155:8453", "eip155:84532"]).toContain(accept.network);
      }
      expect(mockSearchWeb).not.toHaveBeenCalled();
    });

    it("answers an unpaid chat_completion with demands that DO include testnet", async () => {
      const res = await rpc({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "chat_completion",
          arguments: { model: "mistral-large-latest", messages: [{ role: "user", content: "hi" }] },
        },
      });
      if ("error" in res)
        throw new Error(`expected result, got: ${JSON.stringify(res).slice(0, 300)}`);
      const result = res.result as {
        isError: boolean;
        structuredContent: { accepts: Array<{ network: string }> };
      };
      expect(result.isError).toBe(true);
      // The intentional asymmetry: the chat offers testnet because completions mock there.
      expect(result.structuredContent.accepts.map((a) => a.network)).toContain("eip155:84532");
      expect(mockCallLLMAPI).not.toHaveBeenCalled();
    });

    it("runs and settles a paid chat_completion on testnet via the handler's own mock rule", async () => {
      const res = await rpc(
        {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: {
            name: "chat_completion",
            arguments: {
              model: "mistral-large-latest",
              messages: [{ role: "user", content: "hi" }],
            },
          },
        },
        paymentMeta("eip155:84532", USDC_TESTNET),
      );
      if ("error" in res)
        throw new Error(`expected result, got: ${JSON.stringify(res).slice(0, 300)}`);
      expect(mockVerifyPayment).toHaveBeenCalledTimes(1);
      expect(mockSettlePayment).toHaveBeenCalledTimes(1);
      // The REAL testnet-mock rule, exercised through MCP: a worthless-coin payment
      // must buy a mock completion, never real Mistral spend.
      expect(mockCallLLMAPI.mock.calls[0][1]).toBe(true);
      // And the REAL usage-derived settlement: the mock completion's usage (5 prompt +
      // 7 completion tokens) settles for (5*50 + 7*150)/100 = 13 atomic USDC, not the
      // advertised ceiling — the parity the REST chat has, inherited by construction.
      const settleRequirements = mockSettlePayment.mock.calls[0][1] as { amount: string };
      expect(settleRequirements.amount).toBe("13");
      const result = res.result as {
        isError?: boolean;
        structuredContent: { choices: Array<{ message: { content: string } }> };
        _meta: Record<string, unknown>;
      };
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent.choices[0].message.content).toBeDefined();
      // The settlement receipt, decoded from the handler's Payment-Response header.
      expect(result._meta["x402/payment-response"]).toMatchObject({ success: true });
    });

    it("runs and settles a paid web_search on testnet via the handler's own stand-in rule", async () => {
      const res = await rpc(
        {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "web_search", arguments: { q: "x402" } },
        },
        paymentMeta("eip155:84532", USDC_TESTNET),
      );
      if ("error" in res)
        throw new Error(`expected result, got: ${JSON.stringify(res).slice(0, 300)}`);
      expect(mockVerifyPayment).toHaveBeenCalledTimes(1);
      expect(mockSettlePayment).toHaveBeenCalledTimes(1);
      // The REAL testnet-stand-in rule, exercised through MCP: a worthless-coin payment
      // must buy the marked mock answer, never metered Brave.
      expect(mockSearchWeb).not.toHaveBeenCalled();
      const result = res.result as {
        isError?: boolean;
        structuredContent: { results: Array<{ title: string; text: string }> };
        _meta: Record<string, unknown>;
      };
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent.results[0].title).toContain("testnet mock");
      expect(result.structuredContent.results[0].text).toContain("testnet mock");
      // The settlement receipt, decoded from the handler's Payment-Response header.
      expect(result._meta["x402/payment-response"]).toMatchObject({ success: true });
    });

    it("runs and settles a paid web_search on mainnet and returns the receipt", async () => {
      const res = await rpc(
        {
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: { name: "web_search", arguments: { q: "x402" } },
        },
        paymentMeta("eip155:8453", USDC_BASE),
      );
      if ("error" in res)
        throw new Error(`expected result, got: ${JSON.stringify(res).slice(0, 300)}`);
      expect(mockVerifyPayment).toHaveBeenCalledTimes(1);
      expect(mockSearchWeb).toHaveBeenCalledWith("x402");
      expect(mockSettlePayment).toHaveBeenCalledTimes(1);
      const result = res.result as {
        isError?: boolean;
        structuredContent: { results: unknown[] };
        _meta: Record<string, unknown>;
      };
      expect(result.isError).not.toBe(true);
      expect(Array.isArray(result.structuredContent.results)).toBe(true);
      expect(result._meta["x402/payment-response"]).toMatchObject({ success: true });
    });

    it("answers a call for an unknown tool with -32602", async () => {
      const res = await rpc({
        jsonrpc: "2.0",
        id: 8,
        method: "tools/call",
        params: { name: "no_such_tool", arguments: {} },
      });
      if (!("error" in res)) throw new Error("expected error");
      expect(res.error.code).toBe(-32602);
    });
  });
});

/** The canonical PaymentPayload shape, as the official client puts it in `_meta` and the
 * REST buyers put in the PAYMENT-SIGNATURE header (accepted at the top level — see the
 * handlers' own `payment()` fixtures). */
function paymentMeta(network: string, asset: string): Record<string, unknown> {
  return {
    "x402/payment": {
      x402Version: 2,
      accepted: { network, asset },
      payload: { type: "voucher", voucher: "0xsigned" },
    },
  };
}

/** Re-applies every mock implementation clearAllMocks() wipes. */
function applyMocks(): void {
  mockVerifyPayment.mockImplementation(async () => ({
    isValid: true,
    payer: "0x742d35Cc6634C0532925a3b844Bc9e7595f0bEb7",
  }));
  mockSettlePayment.mockImplementation(async () => ({ success: true, transaction: "0xsettled" }));
  mockCreatePaymentRequiredResponse.mockImplementation((accepts: unknown[]) => ({
    x402Version: 2,
    resource: { url: "test://x" },
    accepts,
    error: "Payment verification failed",
  }));
  mockEnhancePaymentRequirements.mockImplementation(async (base: unknown) => base);
  mockCreateLLMResourceServer.mockImplementation(() => ({
    resourceServer: {
      verifyPayment: mockVerifyPayment,
      settlePayment: mockSettlePayment,
      createPaymentRequiredResponse: mockCreatePaymentRequiredResponse,
      createPaymentCancellationDispatcher: vi.fn(() => ({ cancel: async () => ({}) })),
    },
    scheme: { enhancePaymentRequirements: mockEnhancePaymentRequirements },
    schemeFor: vi.fn(),
    claimSchemeFor: vi.fn(),
  }));
  mockCallLLMAPI.mockImplementation(async () => ({
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 1_760_000_000,
    model: "mistral-large-latest",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
  }));
  mockSearchWeb.mockImplementation(async (q: string) => ({
    results: [{ title: q, url: "https://example.com/", content: "…" }],
  }));
}
applyMocks();
