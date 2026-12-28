/**
 * The x402 response headers a browser buyer must be allowed to read cross-origin.
 *
 * Moved here from bunny_js/src/utils.ts and scw_js/utils.ts (which re-export it from
 * this package) so the 402/settlement responses built in x402_server.ts and the CORS
 * headers built beside them share one spelling.
 *
 * Header-name matching is case-insensitive, so one spelling per name is enough; these
 * match what the settlement/402 headers actually emit. Not `*`: that stops working the
 * moment a request goes credentialed.
 *
 * `Payment-Response` was the one that mattered and the one that was missing: the client
 * SDK updates its cached channel balance from it, so without it every browser buyer's
 * record went stale, the client believed its channel was unfunded, and it signed a fresh
 * deposit per message. Node buyers were unaffected — CORS does not apply there.
 */
export const EXPOSED_X402_HEADERS = "Payment-Response, X-Payment-Response, Payment-Required, X-Payment";
