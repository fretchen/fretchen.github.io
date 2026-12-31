/**
 * The searchapi x402 seller's routing, natively against web-standard Request/Response —
 * the bunny twin of scw_js/search_api.ts. The payment and service layers underneath are
 * ported verbatim; this file is the only genuinely new code, a line-by-line mirror of the
 * Scaleway handler's route table, ordering rules and payment comments.
 *
 * Routing order is load-bearing and copied exactly:
 *   OPTIONS preflight → discovery (agent-registration, openapi.json, favicon.png, root
 *   HTML) → 404 for unknown paths (never a 402: a nonexistent resource has no price) →
 *   unpaid GET quotes the challenge whatever its query says → paid GET validates the
 *   query BEFORE verify/settle (verify takes the shared channel's lock; a request that
 *   fails after it never settles, orphaning the lock for MAX_TIMEOUT_SECONDS).
 */
import { logger } from "./logger.js";
import { isTestnet } from "@fretchen/chain-utils";
import { searchWeb, QueryError } from "./search_service.js";
import { fetchExternalHtml, FetchUrlError, parseHttpsUrl } from "./web_fetch_service.js";
import { standInFetch, standInSearch } from "./search_stand_in.js";
import { reputationLines } from "./reputation_page.js";
import {
  DESCRIPTION,
  FetchQuerySchema,
  PRICE_ATOMIC,
  ROUTES,
  SearchQuerySchema,
  type Route,
} from "./search_schemas.js";
import { CORS_HEADERS } from "./utils.js";
import { buildRootPage } from "./discovery.js";
import {
  AGENT_REGISTRATION_PATH,
  MCP_SERVICE,
  OASF_MANIFEST_PATH,
  buildAgentRegistration,
  buildOasfRecord,
} from "./agent_registration.js";
import { faviconBase64, faviconContentType } from "./favicon.js";
import openapiSpec from "./openapi.search.json" with { type: "json" };
import { buildSearchBazaarExtension } from "./bazaar_discovery.js";
import { toResponse } from "./response.js";
import {
  EXACT_ALTERNATIVE_AMOUNT_ATOMIC,
  EXACT_ALTERNATIVE_NETWORK,
  create402Response,
  createBatchSettlementPaymentRequirements,
  createExactAlternative,
  createLLMResourceServer,
  createResourceServer,
  createSettlementHeaders,
  extractPaymentPayload,
  formatParallelPrices,
  formatUsdcAtomicAsDecimalUsd,
  getBatchSettlementNetworks,
  offeredStablecoins,
  releaseLock,
  resolvePaidStablecoin,
  withExactAlternative,
  type SdkPaymentPayload,
  type SdkPaymentRequirements,
} from "@fretchen/x402-server";

/**
 * The batch-settlement networks, mainnet PLUS Base Sepolia — unlike the scw original, which
 * was mainnet-only. Adverting a testnet is safe now BECAUSE the paid path never touches the
 * metered upstreams there: a testnet payment gets the marked stand-in answers instead
 * (search_stand_in.ts), while the full challenge/verify/settle machinery runs for real on
 * free test tokens — the try-before-buy the agents asked for. Metered Brave/egress only
 * run for mainnet payments; the regression test pins that forever.
 */
const OFFERED_NETWORKS = getBatchSettlementNetworks();

/**
 * Advertised and verified lock TTL, a quarter of the chat's LLM_MAX_TIMEOUT_SECONDS. It
 * drives the per-channel pendingRequest lock the SDK holds from verify until settle; both
 * upstreams time out at 8 seconds, so 30 leaves ample margin — and because these routes
 * share the chat's channel, a lock orphaned by an upstream failure blocks the user's next
 * chat message. Must be identical at advertise and verify time. (Copied.)
 */
const MAX_TIMEOUT_SECONDS = 30;

/**
 * BASE URL for the advertised `resource.url`, derived from the committed spec — the same
 * pattern as the llm twin, and the published terms themselves. There is deliberately no env
 * override anymore: `SEARCH_SERVICE_URL` was a trial-period mechanism (advertise where the
 * trial was actually served) and its leftover value kept advertising the `*.bunny.run` origin
 * in production, which indexers then could not attribute to web-agent.fretchen.eu. The
 * resource url is the payment scope, not the serving origin — it keeps naming the production
 * identity wherever the script is served from.
 */
const SERVICE_URL = openapiSpec.servers[0].url;

/**
 * The agent-facing root page, generated from the same constants/files that serve the twin:
 * title/summary from the committed spec, prices from its `x-payment-info` per route, links to
 * the well-known contracts. Nothing is hand-restated — see discovery.ts.
 */
const ROOT_PAGE_INPUT = {
  title: openapiSpec.info.title,
  summary: openapiSpec.info.description,
  endpoints: [
    {
      href: `${SERVICE_URL}/openapi.json`,
      label: "OpenAPI 3.1 spec — request/response schemas and payment terms",
    },
    {
      href: `${SERVICE_URL}/${AGENT_REGISTRATION_PATH}`,
      label: "ERC-8004 registration (identity, services, wallet)",
    },
    {
      href: `${SERVICE_URL}/${OASF_MANIFEST_PATH}`,
      label: "OASF capability record (skills, domains)",
    },
    {
      href: MCP_SERVICE.endpoint,
      label: "stateless MCP endpoint — same tools as JSON-RPC 2.0 over POST (web_search)",
    },
  ],
  price: ROUTES.map(
    (route) =>
      `GET /${route} — channel call: ${formatParallelPrices(PRICE_ATOMIC[route])}; or exact: $${formatUsdcAtomicAsDecimalUsd(EXACT_ALTERNATIVE_AMOUNT_ATOMIC)} flat (USDC, Base mainnet)`,
  ),
  payment: `x402 (HTTP 402): no account, no API key. The 402 lists both schemes — batch-settlement channels first (the preferred way to pay) and an exact alternative at the end (one EIP-3009 signature per call, for clients without channel wiring). Pay in USDC (Base or Optimism) or EURC/EURe (Base); the challenge carries every token's per-network terms. Retry the same request with the payment attached.`,
  tryIt: `curl '${SERVICE_URL}/search?q=erc-8004'\n# → HTTP 402 + Payment-Required header: the terms. No wallet needed for this first look.\n# Testnet note: a payment on Base Sepolia settles in free test tokens and the answer is a marked mock — the full flow, real results on mainnet only.`,
  errors:
    "402 = unpaid (challenge in the Payment-Required header); 404 = no such route; everything else is standard HTTP. Response schemas: openapi.json.",
};

/** The root page, rebuilt per request so the cron-refreshed reputation line is current. */
async function rootPage(): Promise<string> {
  return buildRootPage({ ...ROOT_PAGE_INPUT, reputation: await reputationLines(["search"]) });
}

/** The favicon as raw bytes — web Response bodies are bytes, not Scaleway base64 strings. */
const FAVICON_BYTES = Uint8Array.from(atob(faviconBase64), (c) => c.charCodeAt(0));

function jsonResponse(statusCode: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status: statusCode, headers: CORS_HEADERS });
}

function parsePath(rawPath: string): string {
  return rawPath.replace(/^\/+/, "");
}

function isRoute(path: string): path is Route {
  return (ROUTES as readonly string[]).includes(path);
}

// --- Serving ------------------------------------------------------------------------------------

type Args = { route: "search"; q: string } | { route: "fetch"; url: string };

/**
 * Validate the query string, or throw QueryError / FetchUrlError.
 *
 * Separate from `run` below so a paid request can be rejected **before** anything is verified
 * or settled — verifyPayment takes the channel's pendingRequest lock, and a request that
 * fails after it never settles, so the lock is orphaned for MAX_TIMEOUT_SECONDS on a channel
 * the chat shares. Every check that can happen without I/O therefore happens here, including
 * the url's scheme. One parameter per route means the first issue is the error, used
 * verbatim. (Copied from scw_js/search_api.ts.)
 */
function parseArgs(route: Route, queryParams: Record<string, string>): Args {
  if (route === "search") {
    const parsed = SearchQuerySchema.safeParse(queryParams);
    if (!parsed.success) {
      throw new QueryError(parsed.error.issues[0].message);
    }
    return { route, q: parsed.data.q };
  }

  const parsed = FetchQuerySchema.safeParse(queryParams);
  if (!parsed.success) {
    throw new QueryError(parsed.error.issues[0].message);
  }
  // The schema says "a non-empty string"; parseHttpsUrl says "a url we could actually fetch",
  // and it is the same function assertPublicUrl runs later — the scheme rule has one home.
  return { route, url: parseHttpsUrl(parsed.data.url).toString() };
}

/**
 * The upstream call for one paid request — the ONE place the metered services are touched,
 * which is why the testnet gate lives here and nowhere else: a testnet payment gets the
 * marked stand-in answers (search_stand_in.ts) and the metered upstreams never run.
 */
async function run(args: Args, useMock: boolean): Promise<unknown> {
  if (useMock) {
    logger.info({ route: args.route }, "Serving stand-in answer (testnet payment)");
    return args.route === "search" ? standInSearch(args.q) : standInFetch(args.url);
  }
  return args.route === "search" ? searchWeb(args.q) : fetchExternalHtml(args.url);
}

/**
 * A bad query or an unfetchable url is the caller's fault and worth saying precisely — the
 * model corrects itself from these. Everything else is ours or the upstream's, and stays
 * generic so an internal hostname or path cannot leak through an error string. (Copied.)
 */
function errorResponseFor(err: unknown): Response {
  if (err instanceof QueryError || err instanceof FetchUrlError) {
    return jsonResponse(400, { error: err.message });
  }
  logger.error({ err }, "Request handler error");
  return jsonResponse(500, { error: "Internal server error" });
}

// --- The paid path ------------------------------------------------------------------------------

/** The network the payer built their payload against, or null if they named none. */
function acceptedNetwork(payload: Record<string, unknown>): string | null {
  const accepted = payload["accepted"] as Record<string, unknown> | undefined;
  const network = accepted?.["network"];
  return typeof network === "string" ? network : null;
}

/** The scheme the payer built their payload against, or null if they named none. */
function acceptedScheme(payload: Record<string, unknown>): string | null {
  const accepted = payload["accepted"] as Record<string, unknown> | undefined;
  const scheme = accepted?.["scheme"];
  return typeof scheme === "string" ? scheme : null;
}

/**
 * Serve one route against a payment: verify, run, and settle **only if the run succeeded**.
 * The batch-settlement path below is the original; payments carrying the exact alternative
 * (the last accepts entry of the 402, see x402_server.ts) take their own, channel-free flow.
 *
 * Settle-after-success is what makes an upstream failure free for the caller. It leaves a
 * verify without a matching settle, which holds the channel lock for MAX_TIMEOUT_SECONDS —
 * the reason that constant is 30 and not 120. (Copied from scw_js/search_api.ts.)
 */
async function servePaid(
  route: Route,
  args: Args,
  payload: Record<string, unknown>,
  receiverAddress: `0x${string}`,
): Promise<Response> {
  if (acceptedScheme(payload) === "exact") {
    return serveExact(route, args, payload, receiverAddress);
  }
  return serveBatchSettlement(route, args, payload, receiverAddress);
}

/**
 * The exact alternative's paid flow: one EIP-3009 signature per call, Base mainnet USDC,
 * flat EXACT_ALTERNATIVE_AMOUNT_ATOMIC (see x402_server.ts for why the price is what it is).
 * Deliberately resembles the batch flow (verify → run → settle-on-success → Payment-Response)
 * while touching NONE of the channel machinery: no enhancePaymentRequirements, no channel
 * lock, no releaseLock — there is no state for any of it to act on.
 */
async function serveExact(
  route: Route,
  args: Args,
  payload: Record<string, unknown>,
  receiverAddress: `0x${string}`,
): Promise<Response> {
  // The exact entry was offered on exactly one network/token; anything else is the caller
  // paying against terms we never issued.
  const network = acceptedNetwork(payload);
  const paidAsset = (payload["accepted"] as Record<string, unknown> | undefined)?.["asset"];
  const exactRequirements = createExactAlternative(receiverAddress);
  if (network !== EXACT_ALTERNATIVE_NETWORK || paidAsset !== exactRequirements.asset) {
    return jsonResponse(402, {
      error: `Unsupported exact payment terms. This endpoint's exact scheme accepts ${
        EXACT_ALTERNATIVE_NETWORK
      } and ${exactRequirements.asset} only`,
    });
  }

  const resourceServer = createResourceServer();

  let verification: {
    isValid: boolean;
    invalidReason?: string;
    invalidMessage?: string;
    payer?: string;
  };
  try {
    verification = await resourceServer.verifyPayment(
      payload as SdkPaymentPayload,
      exactRequirements,
    );
  } catch (err) {
    logger.error({ err }, "Payment verification error");
    return jsonResponse(402, { error: `Payment verification failed: ${(err as Error).message}` });
  }

  if (!verification.isValid) {
    logger.warn(
      { reason: verification.invalidReason, message: verification.invalidMessage },
      "Payment verification failed",
    );
    // A plain 402, not the batch path's corrective re-challenge: exact has no channel state
    // to resync — the client retries with a fresh signature against the challenge it has.
    return jsonResponse(402, {
      error: `Payment verification failed: ${verification.invalidReason ?? "unknown"}`,
      ...(verification.payer ? { payer: verification.payer } : {}),
    });
  }

  let data: unknown;
  try {
    // Exact is offered on Base mainnet only — the metered upstream always runs there.
    data = await run(args, false);
  } catch (err) {
    // Nothing settled and nothing to release — exact holds no locks.
    logger.warn({ err, route }, "Run failed after exact verify");
    return errorResponseFor(err);
  }

  let settlement: Record<string, unknown> & { success: boolean; errorReason?: string };
  try {
    settlement = await resourceServer.settlePayment(
      payload as SdkPaymentPayload,
      exactRequirements,
    );
  } catch (err) {
    logger.error({ err }, "Settlement error");
    return jsonResponse(402, { error: `Settlement failed: ${(err as Error).message}` });
  }

  if (!settlement.success) {
    logger.error({ settlement }, "Settlement failed");
    return jsonResponse(402, {
      error: `Settlement failed: ${settlement.errorReason ?? "unknown"}`,
    });
  }

  logger.info(
    { route, network, scheme: "exact", amount: exactRequirements.amount },
    "Served and settled",
  );
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { ...CORS_HEADERS, ...createSettlementHeaders(settlement) },
  });
}

/** The original batch-settlement flow (channels, vouchers, shared locks with the chat). */
async function serveBatchSettlement(
  route: Route,
  args: Args,
  payload: Record<string, unknown>,
  receiverAddress: `0x${string}`,
): Promise<Response> {
  const network = acceptedNetwork(payload);
  if (!network || !OFFERED_NETWORKS.includes(network)) {
    return jsonResponse(402, {
      error: `Unsupported or missing network. This endpoint accepts ${OFFERED_NETWORKS.join(", ")}`,
    });
  }
  // A testnet payment settles free test tokens and answers with the marked stand-in
  // (see run()); the metered upstreams run for mainnet payments only.
  const useMock = isTestnet(network);

  // Price the stablecoin the buyer's channel is in (see sc_llm_x402.ts) — checked before any
  // server setup, since an unoffered asset is the caller's error, not ours.
  const paidAsset = (payload["accepted"] as Record<string, unknown> | undefined)?.["asset"];
  const coin = resolvePaidStablecoin(network, paidAsset);
  if (!coin) {
    return jsonResponse(402, {
      error: `Unsupported payment asset on ${network}`,
      accepted: offeredStablecoins(network).map((offered) => offered.address),
    });
  }

  let resourceServer: ReturnType<typeof createLLMResourceServer>["resourceServer"];
  let scheme: ReturnType<typeof createLLMResourceServer>["scheme"];
  try {
    ({ resourceServer, scheme } = createLLMResourceServer(receiverAddress));
  } catch (err) {
    logger.error({ err }, "Failed to configure batch-settlement resource server");
    return jsonResponse(500, { error: "Internal server error" });
  }

  const baseRequirements: SdkPaymentRequirements = {
    scheme: "batch-settlement",
    network: network as `${string}:${string}`,
    amount: PRICE_ATOMIC[route][coin.symbol],
    asset: coin.address,
    payTo: receiverAddress,
    maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
    extra: { name: coin.name, version: coin.version },
  };
  // The ENHANCED requirements, not the base ones: the facilitator's validateChannelConfig treats
  // a missing extra.receiverAuthorizer as a mismatch rather than as "not required", so a raw
  // object here makes every deposit fail with receiver_authorizer_mismatch. (Copied.)
  const paymentRequirements = await scheme.enhancePaymentRequirements(
    baseRequirements,
    {
      x402Version: 2,
      scheme: "batch-settlement",
      network: network as `${string}:${string}`,
      extra: baseRequirements.extra,
    },
    [],
  );

  let verification: {
    isValid: boolean;
    invalidReason?: string;
    invalidMessage?: string;
    payer?: string;
  };
  try {
    verification = await resourceServer.verifyPayment(
      payload as SdkPaymentPayload,
      paymentRequirements,
    );
  } catch (err) {
    logger.error({ err }, "Payment verification error");
    return jsonResponse(402, { error: `Payment verification failed: ${(err as Error).message}` });
  }

  if (!verification.isValid) {
    logger.warn(
      { reason: verification.invalidReason, message: verification.invalidMessage },
      "Payment verification failed",
    );
    // Through the SDK rather than a hand-rolled body, so its response-time enrichment runs: for a
    // cumulative-amount mismatch this attaches channelState/voucherState, which is what the
    // client needs to resync and retry by itself instead of showing the user a dead channel.
    const paymentRequired = await resourceServer.createPaymentRequiredResponse(
      [paymentRequirements],
      {
        url: `${SERVICE_URL}/${route}`,
        description: DESCRIPTION[route],
        mimeType: "application/json",
      },
      verification.invalidReason,
      verification.payer ? { payer: verification.payer } : undefined,
      undefined,
      payload as SdkPaymentPayload,
    );
    return toResponse(create402Response(paymentRequired));
  }

  let data: unknown;
  try {
    data = await run(args, useMock);
  } catch (err) {
    // Nothing is settled: an upstream that failed is not something to charge for. But verify took
    // the channel lock, which the chat shares — release it, or the user's next message is
    // rejected with channel_busy. (Copied.)
    logger.warn({ err, route }, "Run failed after verify; lock released");
    await releaseLock(resourceServer, payload as SdkPaymentPayload, paymentRequirements);
    return errorResponseFor(err);
  }

  // Fixed price, so settle takes the same amount verify did.
  let settlement: Record<string, unknown> & { success: boolean; errorReason?: string };
  try {
    settlement = await resourceServer.settlePayment(
      payload as SdkPaymentPayload,
      paymentRequirements,
    );
  } catch (err) {
    logger.error({ err }, "Settlement error");
    return jsonResponse(402, { error: `Settlement failed: ${(err as Error).message}` });
  }

  if (!settlement.success) {
    logger.error({ settlement }, "Settlement failed");
    return jsonResponse(402, {
      error: `Settlement failed: ${settlement.errorReason ?? "unknown"}`,
    });
  }

  logger.info(
    { route, network, asset: coin.symbol, amount: baseRequirements.amount },
    "Served and settled",
  );
  return new Response(JSON.stringify(data), {
    status: 200,
    headers: { ...CORS_HEADERS, ...createSettlementHeaders(settlement) },
  });
}

/** The 402 challenge: what this route costs and where it may be paid. */
async function challenge(route: Route, receiverAddress: `0x${string}`): Promise<Response> {
  let scheme: ReturnType<typeof createLLMResourceServer>["scheme"];
  try {
    ({ scheme } = createLLMResourceServer(receiverAddress));
  } catch (err) {
    logger.error({ err }, "Failed to configure batch-settlement resource server");
    return jsonResponse(500, { error: "Internal server error" });
  }

  const paymentRequirements = await createBatchSettlementPaymentRequirements({
    // The route, not the full request: a client caches payment terms per resource url, and the
    // terms are the same whatever the query says. (Copied.)
    resourceUrl: `${SERVICE_URL}/${route}`,
    description: DESCRIPTION[route],
    mimeType: "application/json",
    price: PRICE_ATOMIC[route],
    payTo: receiverAddress,
    scheme,
    networks: OFFERED_NETWORKS,
    maxTimeoutSeconds: MAX_TIMEOUT_SECONDS,
    // One bazaar block per route: the block names the method and the query parameters, and the
    // two routes sell different things at different prices. (Copied.)
    extensions: buildSearchBazaarExtension(route),
    serviceName: "Fretchen Web Retrieval",
    tags: ["search", "web", "x402"],
    iconUrl: `${openapiSpec.servers[0].url}/favicon.png`,
  });
  // Append the exact alternative AFTER the batch entries — order is the contract (see
  // withExactAlternative): channel buyers keep their preferred entries, channel-less
  // clients fall through to the exact one.
  return toResponse(create402Response(withExactAlternative(paymentRequirements, receiverAddress)));
}

function isHexAddress(addr: unknown): addr is `0x${string}` {
  return typeof addr === "string" && /^0x[a-fA-F0-9]{40}$/.test(addr);
}

export async function handleRequest(request: Request): Promise<Response> {
  // CORS preflight, answered before anything else — a browser sends it with neither an
  // Authorization header nor a payment. (Copied ordering.)
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 200, headers: CORS_HEADERS });
  }

  // Web Request headers are lowercase; every consumer in the ported stack
  // (extractPaymentPayload) matches case-insensitively.
  const headers = Object.fromEntries(request.headers) as Record<string, string>;
  const method = request.method;
  const url = new URL(request.url);
  const path = parsePath(url.pathname);
  const queryParams = Object.fromEntries(url.searchParams) as Record<string, string>;

  // ── Discovery, answered before payment and before the route check ─────────────────────────
  // Free, unauthenticated and unpaid. A price list nobody can read is not a price list:
  // x402scan resolves an icon by fetching the origin ROOT and parsing <link rel="icon">
  // before it ever probes /favicon.png, so the root HTML is what makes the crawler index
  // this origin at all (see discovery.ts). (Copied.)
  const isGetOrHead = method === "GET" || method === "HEAD";
  const isHead = method === "HEAD";

  if (isGetOrHead && path === AGENT_REGISTRATION_PATH) {
    return new Response(
      isHead
        ? null
        : JSON.stringify(
            buildAgentRegistration(openapiSpec, "search", process.env.NFT_WALLET_PUBLIC_KEY),
          ),
      { status: 200, headers: { ...CORS_HEADERS, "Content-Type": "application/json" } },
    );
  }

  // The machine-readable OASF record the registration file's OASF entry points at.
  if (isGetOrHead && path === OASF_MANIFEST_PATH) {
    return new Response(isHead ? null : JSON.stringify(buildOasfRecord(openapiSpec, "search")), {
      status: 200,
      headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
    });
  }

  if (isGetOrHead && path === "openapi.json") {
    // Served verbatim, unlike the chat's, which rewrites its price ceiling at serve time.
    // Both prices here are constants generated from PRICE_ATOMIC, so there is nothing that
    // could drift between the document and the 402. (Copied.)
    return new Response(isHead ? null : JSON.stringify(openapiSpec), {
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

  // Paid routes are GET only. The 404 stays ahead of the 402: a resource that does not exist has
  // no price, so an unknown path must never be answered with payment requirements. (Copied.)
  if (method !== "GET" || !isRoute(path)) {
    return jsonResponse(404, { error: "Not found" });
  }

  const receiverAddress = process.env.NFT_WALLET_PUBLIC_KEY;
  if (!isHexAddress(receiverAddress)) {
    logger.error("NFT_WALLET_PUBLIC_KEY not configured or invalid");
    return jsonResponse(500, { error: "Internal server error" });
  }

  // GET routes, so the payment can only arrive in a header. (Copied.)
  const payload = extractPaymentPayload(headers);
  if (!payload) {
    // Before validation, deliberately: an unpaid request is answered with the price whatever
    // its query string says, so a client probing for terms is not first told its query is
    // malformed. (Copied.)
    return challenge(path, receiverAddress);
  }

  // A *paid* request is validated before anything is verified or settled. (Copied.)
  let args: Args;
  try {
    args = parseArgs(path, queryParams);
  } catch (err) {
    return errorResponseFor(err);
  }

  try {
    return await servePaid(path, args, payload, receiverAddress);
  } catch (err) {
    logger.error({ err }, "Paid request handler error");
    return jsonResponse(500, { error: "Internal server error" });
  }
}
