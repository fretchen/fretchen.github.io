/**
 * The llmx402 seller's routing, natively against web-standard Request/Response — the bunny
 * twin of scw_js/sc_llm_x402.ts. The payment and service layers underneath are ported
 * verbatim; this file mirrors the Scaleway handler's route table, ordering rules, and the
 * payment/settlement comments (challenge-before-validation, ceiling-then-usage settle,
 * testnet-mock gate), with THREE deliberate deviations:
 *
 * 1. **The 40-second completion cap.** bunny's edge kills a request at ~59 s wall clock
 *    (measured 2026-10-18, 504 at 59.2 s), so the twin races the upstream call at
 *    LLM_COMPLETION_BOUND_SECONDS = 40. If the edge ever killed an in-flight completion,
 *    the client would get a 504 while verify-settle never finished — an orphaned channel
 *    lock; answering a timeout BEFORE the ceiling (lock released, nothing settled) is the
 *    only safe shape. The ADVERTISED maxTimeoutSeconds stays 120, scw parity
 *    (LLM_MAX_TIMEOUT_SECONDS, imported from the ported x402_server.js): the SDK derives
 *    the EIP-3009 deposit's validBefore from it (now + maxTimeoutSeconds), and that window
 *    must cover signing → transit → verify → the upstream call (up to 40 s) → settle
 *    broadcast → inclusion. 40 s was measured too tight on a real Base-mainnet USDC
 *    deposit — the facilitator's deposit() reverted with "FiatTokenV2: authorization is
 *    expired" (2026-10-20). maxTimeoutSeconds is per-route, not part of channelId, so
 *    channels funded against the scw chat's 120 s advertisement remain usable here.
 * 2. **The upstream call is raced.** scw_js's callLLMAPI has no timeout of its own — the
 *    Scaleway platform ceiling bounded it. This router adds the race explicitly.
 * 3. **openapi.json is served with the live price ceiling** — identical to scw (kept, since
 *    it is behavior, not platform).
 */
import { callLLMAPI, resolveModel, advertisedModelIds, type LLMMessage } from "./llm_service.js";
import { parseJsonBody, CORS_HEADERS } from "./utils.js";
import { z } from "zod";
import {
  LLMChatRequestSchema,
  LLMChatMessageSchema,
  LLMToolsSchema,
  REJECTED_PARAMS,
  FORWARDED_OWN_KEYS,
  MAX_MESSAGES_BYTES,
  MAX_PRICE_ATOMIC,
  getSettleAmount,
} from "./llm_schemas.js";
import { isTestnet, type SettlementTokenInfo } from "@fretchen/chain-utils";
import { logger } from "./logger.js";
import { reputationLines } from "./reputation_page.js";
import {
  offeredStablecoins,
  resolvePaidStablecoin,
  createLLMResourceServer,
  EXACT_ALTERNATIVE_AMOUNT_ATOMIC,
  EXACT_ALTERNATIVE_NETWORK,
  createBatchSettlementPaymentRequirements,
  create402Response,
  createExactAlternative,
  createResourceServer,
  extractPaymentPayload,
  createSettlementHeaders,
  formatParallelPrices,
  getBatchSettlementNetworks,
  LLM_MAX_TIMEOUT_SECONDS,
  formatUsdcAtomicAsDecimalUsd,
  releaseLock,
  withExactAlternative,
  type SdkPaymentPayload,
  type SdkPaymentRequirements,
} from "@fretchen/x402-server";
import { toResponse } from "./response.js";
import { buildRootPage } from "./discovery.js";
import {
  AGENT_REGISTRATION_PATH,
  MCP_SERVICE,
  OASF_MANIFEST_PATH,
  buildAgentRegistration,
  buildOasfRecord,
} from "./agent_registration.js";
import { faviconBase64, faviconContentType } from "./favicon.js";
import { buildLlmBazaarExtension } from "./bazaar_discovery.js";
import openapiSpec from "./openapi.llm.json" with { type: "json" };

/**
 * The completion bound for the twin — see the header's deviation 1. Bounds the upstream
 * race only; it is never advertised or verified against.
 */
export const LLM_COMPLETION_BOUND_SECONDS = 40;

/** The favicon as raw bytes — web Response bodies are bytes, not Scaleway base64 strings. */
const FAVICON_BYTES = Uint8Array.from(atob(faviconBase64), (c) => c.charCodeAt(0));

/**
 * The agent-facing root page, generated from the same constants/files that serve the twin:
 * title/summary from the committed spec, the price ceiling from the live MAX_PRICE_ATOMIC
 * constant (the static spec's x-payment-info max is a documentation baseline that is
 * overridden at serve time — the page must show the real one), links to the well-known
 * contracts. Nothing is hand-restated — see discovery.ts.
 */
const ROOT_PAGE_INPUT = {
  title: openapiSpec.info.title,
  summary: openapiSpec.info.description,
  endpoints: [
    {
      href: `${openapiSpec.servers[0].url}/openapi.json`,
      label: "OpenAPI 3.1 spec — request/response schemas and payment terms",
    },
    {
      href: `${openapiSpec.servers[0].url}/${AGENT_REGISTRATION_PATH}`,
      label: "ERC-8004 registration (identity, services, wallet)",
    },
    {
      href: `${openapiSpec.servers[0].url}/${OASF_MANIFEST_PATH}`,
      label: "OASF capability record (skills, domains)",
    },
    {
      href: MCP_SERVICE.endpoint,
      label: "stateless MCP endpoint — same tools as JSON-RPC 2.0 over POST (chat_completion)",
    },
  ],
  price: [
    `POST / — metered per request, ceiling ${formatParallelPrices(MAX_PRICE_ATOMIC)}; or exact: $${formatUsdcAtomicAsDecimalUsd(EXACT_ALTERNATIVE_AMOUNT_ATOMIC)} flat (USDC, Base mainnet)`,
  ],
  payment: `x402 (HTTP 402): no account, no API key. The 402 lists both schemes — batch-settlement channels first (the preferred way to pay: metered by real token usage under the ceiling) and an exact alternative at the end (one EIP-3009 signature per call, unmetered, for clients without channel wiring). Pay in USDC (Base or Optimism) or EURC/EURe (Base); the challenge carries every token's per-network terms. Retry the same request with the payment attached.`,
  tryIt: `curl -X POST '${openapiSpec.servers[0].url}/' -H 'Content-Type: application/json' -d '{"model":"${advertisedModelIds()[0]}","messages":[{"role":"user","content":"ping"}]}'\n# → HTTP 402 + Payment-Required header: the terms. No wallet needed for this first look.\n# Testnet note: on Base Sepolia the payment settles and the completion is a mocked answer — a free end-to-end test.`,
  errors:
    "402 = unpaid or invalid payment (challenge in the Payment-Required header); 400 = invalid request (OpenAI-shaped error body); 404 = unknown model. Response schemas: openapi.json.",
};

/** The root page, rebuilt per request so the cron-refreshed reputation line is current. */
async function rootPage(): Promise<string> {
  return buildRootPage({ ...ROOT_PAGE_INPUT, reputation: await reputationLines(["llm"]) });
}

function jsonError(statusCode: number, error: string): Response {
  return new Response(JSON.stringify({ error }), { status: statusCode, headers: CORS_HEADERS });
}

/**
 * OpenAI-shaped error body ({ error: { message, type, code } }) — same contract as scw_js's
 * openAiError, so callers reusing OpenAI response types parse our errors too.
 */
function openAiError(
  statusCode: number,
  message: string,
  type: string,
  code: string | null = null,
  param?: string,
): Response {
  return new Response(JSON.stringify({ error: { message, type, code, ...(param && { param }) } }), {
    status: statusCode,
    headers: CORS_HEADERS,
  });
}

function isHexAddress(addr: unknown): addr is `0x${string}` {
  return typeof addr === "string" && /^0x[a-fA-F0-9]{40}$/.test(addr);
}

// The request fields this endpoint consumes rather than passes on — derived from the
// schema's own shape rather than a hand-written list, exactly as in scw_js (see there).
const STRIPPED_REQUEST_KEYS = new Set(
  Object.keys(LLMChatRequestSchema.shape).filter((key) => !FORWARDED_OWN_KEYS.has(key)),
);

export async function handleLLMRequest(request: Request): Promise<Response> {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: CORS_HEADERS });
  }

  const method = request.method;
  const path = (new URL(request.url).pathname ?? "").replace(/^\/+/, "");
  const headers = Object.fromEntries(request.headers) as Record<string, string>;
  const isGetOrHead = method === "GET" || method === "HEAD";
  const isHead = method === "HEAD";

  if (isGetOrHead && path === AGENT_REGISTRATION_PATH) {
    return new Response(
      isHead
        ? null
        : JSON.stringify(
            buildAgentRegistration(openapiSpec, "llm", process.env.NFT_WALLET_PUBLIC_KEY),
          ),
      { status: 200, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  }

  // The machine-readable OASF record the registration file's OASF entry points at.
  if (isGetOrHead && path === OASF_MANIFEST_PATH) {
    return new Response(isHead ? null : JSON.stringify(buildOasfRecord(openapiSpec, "llm")), {
      status: 200,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  if (method === "GET" && path === "openapi.json") {
    // The static file's x-payment-info.price.max is a documentation-only baseline —
    // MAX_PRICE_ATOMIC is the real, live ceiling, so override it here rather than let the
    // served discovery doc silently drift from the actual runtime 402 behavior (scw parity).
    // DEVIATION from scw: the clone is a JSON round-trip, not structuredClone — the spec is
    // a JSON document (lossless by construction), and structuredClone is a Node-global the
    // bunny Deno 1.x isolate has not been verified to expose.
    const spec = JSON.parse(JSON.stringify(openapiSpec)) as typeof openapiSpec;
    spec.paths["/"].post["x-payment-info"].price.max = formatUsdcAtomicAsDecimalUsd(
      MAX_PRICE_ATOMIC.USDC,
    );
    return new Response(JSON.stringify(spec), {
      status: 200,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  if (isGetOrHead && path === "favicon.png") {
    return new Response(isHead ? null : FAVICON_BYTES, {
      status: 200,
      headers: { ...CORS_HEADERS, "Content-Type": faviconContentType },
    });
  }

  if (isGetOrHead && path === "") {
    // Unconditional on purpose: the reader is an agent, and agents send Accept: */* too.
    return new Response(isHead ? null : await rootPage(), {
      status: 200,
      headers: { ...CORS_HEADERS, "Content-Type": "text/html; charset=utf-8" },
    });
  }

  if (method !== "POST") {
    return jsonError(400, "Only POST requests are supported");
  }

  const body = parseJsonBody(await request.text());
  if (!body) {
    return openAiError(400, "Invalid JSON body", "invalid_request_error");
  }

  // ─── Payment challenge comes BEFORE request validation ─── (scw parity: an unpaid request
  // is answered with the 402 whatever its body says — the llm/v1 contract; a paid request
  // still runs the full validation below before any voucher is verified or settled.)
  const receiverAddressForChallenge = process.env.NFT_WALLET_PUBLIC_KEY;
  if (!receiverAddressForChallenge || !isHexAddress(receiverAddressForChallenge)) {
    return jsonError(
      500,
      "Service provider address not configured or invalid. Set NFT_WALLET_PUBLIC_KEY to a 0x-prefixed 40-hex-char address.",
    );
  }
  const paymentPayloadEarly = extractPaymentPayload(headers) ?? body["payment"];
  if (!paymentPayloadEarly) {
    logger.info("No payment provided, returning 402");
    let challengeScheme: ReturnType<typeof createLLMResourceServer>["scheme"];
    try {
      ({ scheme: challengeScheme } = createLLMResourceServer(receiverAddressForChallenge));
    } catch (err) {
      logger.error({ err }, "Failed to configure batch-settlement resource server");
      return jsonError(500, "Server configuration error");
    }
    const paymentRequirements = await createBatchSettlementPaymentRequirements({
      // Absolute, from the committed spec's server URL — bazaar validation rejects relative.
      resourceUrl: `${openapiSpec.servers[0].url}/`,
      description: "AI Assistant chat message",
      mimeType: "application/json",
      price: MAX_PRICE_ATOMIC,
      payTo: receiverAddressForChallenge,
      scheme: challengeScheme,
      networks: getBatchSettlementNetworks(),
      maxTimeoutSeconds: LLM_MAX_TIMEOUT_SECONDS,
      extensions: buildLlmBazaarExtension(),
      serviceName: "Fretchen LLM Inference",
      tags: ["llm", "chat", "x402"],
      iconUrl: `${openapiSpec.servers[0].url}/favicon.png`,
    });
    // Append the exact alternative AFTER the batch entries — order is the contract (see
    // withExactAlternative): channel buyers keep their preferred entries, channel-less
    // clients fall through to the exact one.
    return toResponse(
      create402Response(withExactAlternative(paymentRequirements, receiverAddressForChallenge)),
    );
  }

  // OpenAI chat-completions request body — everything we do not consume is FORWARDED to the
  // upstream model (Mistral owns the chat-param contract). The rejected list below covers
  // exactly the params that move cost past the fixed per-message ceiling (scw parity; the
  // list lives in llm_schemas.ts so the published 400s are built from the same entries).
  for (const param of REJECTED_PARAMS) {
    if (param.predicate(body[param.name])) {
      return openAiError(400, param.message, "invalid_request_error", param.code, param.errorParam);
    }
  }

  // Capped rather than refused, like scw: tool definitions are input tokens on every hop;
  // validated with the published schema so the caps a caller reads are the caps enforced.
  if (body["tools"] !== undefined) {
    const tools = LLMToolsSchema.safeParse(body["tools"]);
    if (!tools.success) {
      return openAiError(
        400,
        `Invalid 'tools': ${z.prettifyError(tools.error)}`,
        "invalid_request_error",
        "unsupported_value",
        "tools",
      );
    }
  }

  const toolChoice = body["tool_choice"];
  if (toolChoice !== undefined && toolChoice !== "auto" && toolChoice !== "none") {
    return openAiError(
      400,
      'Only tool_choice "auto" or "none" is supported by this endpoint; a forced or named choice is not.',
      "invalid_request_error",
      "unsupported_value",
      "tool_choice",
    );
  }

  const messages = body["messages"];
  if (!Array.isArray(messages) || messages.length === 0) {
    return openAiError(400, "'messages' must be a non-empty array.", "invalid_request_error");
  }
  // Capped before verifyPayment: an over-limit request must be rejected without being charged.
  const messagesBytes = Buffer.byteLength(JSON.stringify(messages), "utf8");
  if (messagesBytes > MAX_MESSAGES_BYTES) {
    return openAiError(
      400,
      `'messages' must serialize to at most ${MAX_MESSAGES_BYTES} bytes (received ${messagesBytes}). Each message is metered against a fixed per-message price ceiling, which a larger conversation would exceed.`,
      "invalid_request_error",
      "unsupported_value",
      "messages",
    );
  }
  const parsedMessages = z.array(LLMChatMessageSchema).min(1).safeParse(messages);
  if (!parsedMessages.success) {
    return openAiError(
      400,
      `Invalid 'messages': ${z.prettifyError(parsedMessages.error)}`,
      "invalid_request_error",
    );
  }
  const prompt = parsedMessages.data as LLMMessage[];

  const requestedModel = body["model"];
  if (typeof requestedModel !== "string" || !requestedModel) {
    return openAiError(400, "'model' is required.", "invalid_request_error");
  }
  const resolved = resolveModel(requestedModel);
  if (!resolved) {
    return openAiError(
      404,
      `The model '${requestedModel}' does not exist or is not served by this endpoint. Available: ${advertisedModelIds().join(", ")}.`,
      "invalid_request_error",
      "model_not_found",
    );
  }

  // `useDummyData` is the vendor extension (testnet mock control) — deliberately left
  // undefined when absent, so the testnet reject check can distinguish "not sent".
  let useDummyData: boolean | undefined;
  if (body["useDummyData"] !== undefined) {
    if (typeof body["useDummyData"] !== "boolean") {
      return openAiError(400, "Invalid useDummyData flag.", "invalid_request_error");
    }
    useDummyData = body["useDummyData"] as boolean;
  }

  const receiverAddress = process.env.NFT_WALLET_PUBLIC_KEY;
  if (!receiverAddress || !isHexAddress(receiverAddress)) {
    return jsonError(
      500,
      "Service provider address not configured or invalid. Set NFT_WALLET_PUBLIC_KEY to a 0x-prefixed 40-hex-char address.",
    );
  }

  // Non-null: the unpaid case already returned the 402 challenge above, before validation.
  const paymentPayload = paymentPayloadEarly;
  const accepted = (paymentPayload as Record<string, unknown>)["accepted"] as
    Record<string, unknown> | undefined;
  const clientNetwork = accepted?.["network"] as string | undefined;

  // ─── Scheme fork ────────────────────────────────────────────────────────────────────
  // The 402 lists the batch-settlement entries first and the exact alternative last (see
  // withExactAlternative); the payment names which one it pays against. The exact path is
  // channel-free — no enhancePaymentRequirements, no channel lock — which is also why an
  // invalid exact payment answers a plain 402 below instead of the batch path's corrective
  // resync (there is no channel state to resync).
  const isExact = accepted?.["scheme"] === "exact";

  let resourceServer: ReturnType<typeof createLLMResourceServer>["resourceServer"];
  let paymentRequirements: SdkPaymentRequirements;
  let useMock: boolean;
  let coin: SettlementTokenInfo;

  if (isExact) {
    // The exact entry was offered on exactly one (network, token); anything else is a
    // caller paying against terms we never issued.
    const exactRequirements = createExactAlternative(receiverAddress);
    if (
      clientNetwork !== EXACT_ALTERNATIVE_NETWORK ||
      accepted?.["asset"] !== exactRequirements.asset
    ) {
      return jsonError(
        402,
        `Unsupported exact payment terms. This endpoint's exact scheme accepts ${EXACT_ALTERNATIVE_NETWORK} and ${exactRequirements.asset} only`,
      );
    }
    // Mainnet-only offer, so the testnet mock branch cannot apply; only an explicit
    // useDummyData still selects the stand-in.
    useMock = useDummyData === true;
    // Guaranteed by the terms check above (the asset IS ours), but stay symmetric with the
    // batch branch rather than trust an invariant across two modules.
    const resolvedCoin = resolvePaidStablecoin(EXACT_ALTERNATIVE_NETWORK, exactRequirements.asset);
    if (!resolvedCoin) {
      logger.error(
        { network: EXACT_ALTERNATIVE_NETWORK, asset: exactRequirements.asset },
        "Config error: exact-alternative asset not offered",
      );
      return jsonError(500, "Server configuration error");
    }
    coin = resolvedCoin;
    resourceServer = createResourceServer();
    paymentRequirements = exactRequirements;
  } else {
    let scheme: ReturnType<typeof createLLMResourceServer>["scheme"];
    try {
      ({ resourceServer, scheme } = createLLMResourceServer(receiverAddress));
    } catch (err) {
      logger.error({ err }, "Failed to configure batch-settlement resource server");
      return jsonError(500, "Server configuration error");
    }

    if (!clientNetwork || !getBatchSettlementNetworks().includes(clientNetwork)) {
      return jsonError(402, "Unsupported or missing network for batch-settlement payment");
    }

    // SECURITY: testnet must never reach the real Mistral API (scw parity). An explicit
    // `useDummyData: false` on a testnet network is always a caller error — reject loudly.
    if (isTestnet(clientNetwork) && useDummyData === false) {
      return jsonError(
        400,
        "Real inference is not available on testnet — this network always returns a mocked LLM response. Omit useDummyData or set it to true, or use a mainnet network for a real completion.",
      );
    }
    // Never spend real inference budget on a valueless testnet payment (scw parity).
    useMock = useDummyData === true || isTestnet(clientNetwork);

    // Price the stablecoin the buyer's channel is in, not a fixed one (scw parity).
    const resolvedCoin = resolvePaidStablecoin(clientNetwork, accepted?.["asset"]);
    if (!resolvedCoin) {
      logger.warn({ clientNetwork, asset: accepted?.["asset"] }, "Payment asset not offered");
      return jsonError(
        402,
        `Unsupported payment asset on ${clientNetwork} — offered: ${offeredStablecoins(
          clientNetwork,
        )
          .map((offered) => `${offered.symbol} ${offered.address}`)
          .join(", ")}`,
      );
    }
    coin = resolvedCoin;
    const baseRequirements: SdkPaymentRequirements = {
      scheme: "batch-settlement",
      network: clientNetwork as `${string}:${string}`,
      amount: MAX_PRICE_ATOMIC[coin.symbol],
      asset: coin.address,
      payTo: receiverAddress,
      maxTimeoutSeconds: LLM_MAX_TIMEOUT_SECONDS,
      extra: { name: coin.name, version: coin.version },
    };
    // Must be the SAME enhanced requirements the client signed its channelConfig against —
    // a raw object here makes the facilitator reject every deposit with
    // receiver_authorizer_mismatch (scw parity; confirmed via a real Base Sepolia run).
    paymentRequirements = await scheme.enhancePaymentRequirements(
      baseRequirements,
      {
        x402Version: 2,
        scheme: "batch-settlement",
        network: clientNetwork as `${string}:${string}`,
        extra: baseRequirements.extra,
      },
      [],
    );
  }

  let verification: {
    isValid: boolean;
    invalidReason?: string;
    invalidMessage?: string;
    payer?: string;
  };
  try {
    verification = await resourceServer.verifyPayment(
      paymentPayload as SdkPaymentPayload,
      paymentRequirements,
    );
  } catch (error) {
    logger.error({ err: error }, "Payment verification error");
    return jsonError(402, `Payment verification failed: ${(error as Error).message}`);
  }

  if (!verification.isValid) {
    logger.warn(
      { reason: verification.invalidReason, message: verification.invalidMessage },
      "Payment verification failed",
    );
    if (isExact) {
      // Plain 402, not the batch corrective re-challenge: exact holds no channel state to
      // resync — the client retries with a fresh signature against the challenge it has.
      return jsonError(
        402,
        `Payment verification failed: ${verification.invalidReason ?? "unknown"}`,
      );
    }
    // Through createPaymentRequiredResponse (not a hand-rolled body) so the SDK's corrective
    // enrichment runs — channelState/voucherState for cumulative mismatches, which the client
    // SDK's processCorrectivePaymentRequired needs to resync and retry (scw parity).
    const paymentRequired = await resourceServer.createPaymentRequiredResponse(
      [paymentRequirements],
      {
        url: `${openapiSpec.servers[0].url}/`,
        description: "AI Assistant chat message",
        mimeType: "application/json",
      },
      verification.invalidReason,
      verification.payer ? { payer: verification.payer } : undefined,
      undefined,
      paymentPayload as SdkPaymentPayload,
    );
    return toResponse(create402Response(paymentRequired));
  }

  let llmData: Awaited<ReturnType<typeof callLLMAPI>>;
  try {
    if (useMock) {
      logger.info({ network: clientNetwork }, "Using mock LLM response (test mode)");
    }
    logger.debug({ prompt }, "Generating answer for prompt");
    // Forward everything we do not consume (scw parity; STRIPPED_REQUEST_KEYS is derived
    // from the schema, keeping this self-maintaining).
    const forwardedParams = Object.fromEntries(
      Object.entries(body).filter(([key]) => !STRIPPED_REQUEST_KEYS.has(key)),
    );
    // DEVIATION from scw: race the upstream call at the twin's 40 s cap — bunny's edge
    // kills the request at ~59 s wall clock, and an in-flight kill would strand the
    // channel lock. callLLMAPI itself is unbounded (the scw platform ceiling bound it).
    llmData = await Promise.race([
      callLLMAPI(prompt, useMock, resolved.provider, forwardedParams),
      new Promise<never>((_resolve, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(
                `LLM completion exceeded the twin's ${LLM_COMPLETION_BOUND_SECONDS} s bound (the bunny edge kills requests at ~59 s)`,
              ),
            ),
          LLM_COMPLETION_BOUND_SECONDS * 1000,
        ),
      ),
    ]);
  } catch (error) {
    logger.error({ err: error }, "Error during answer generation");
    // Verified but never settled: release the channel lock, or the next message waits out
    // LLM_MAX_TIMEOUT_SECONDS (the lock TTL) behind `channel_busy` for an answer that was
    // never charged. Exact holds no lock, so there is nothing to release.
    if (!isExact) {
      await releaseLock(resourceServer, paymentPayload as SdkPaymentPayload, paymentRequirements);
    }
    return jsonError(500, (error as Error).message);
  }

  // Settling with a DIFFERENT (smaller, real-usage) amount than verifyPayment() used is
  // intentional (scw parity — see getSettleAmount() in llm_schemas.ts): handleBeforeSettle
  // only checks against the voucher's signed ceiling, not against what verify saw. The
  // exact alternative has no ceiling concept — its price is the flat per-call amount, so
  // the settle amount equals the verified one.
  const settleRequirements = isExact
    ? paymentRequirements
    : { ...paymentRequirements, amount: getSettleAmount(llmData.usage, coin.symbol) };
  const settleAmount = settleRequirements.amount;

  try {
    const settlement = await resourceServer.settlePayment(
      paymentPayload as SdkPaymentPayload,
      settleRequirements,
    );
    if (!settlement.success) {
      logger.error({ settlement }, "Settlement failed");
      return jsonError(402, `Settlement failed: ${settlement.errorReason ?? "unknown"}`);
    }

    logger.info(
      { usage: llmData.usage, model: llmData.model, settleAmount },
      "Answer generated and settled",
    );
    return new Response(JSON.stringify(llmData), {
      status: 200,
      headers: { ...CORS_HEADERS, ...createSettlementHeaders(settlement) },
    });
  } catch (error) {
    logger.error({ err: error }, "Settlement error");
    return jsonError(402, `Settlement failed: ${(error as Error).message}`);
  }
}
