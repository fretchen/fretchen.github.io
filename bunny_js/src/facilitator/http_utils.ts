/**
 * HTTP plumbing shared by the facilitator's route handlers.
 *
 * `Cache-Control: no-store` is load-bearing: the edge serves through a real CDN pull
 * zone, and no facilitator response (verify/settle/quote/supported) may ever come from
 * cache — the platform normalizes it to `no-cache`, which with no validators still
 * forces an origin hit on every request.
 */
export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};

export const jsonResponse = (status: number, body: unknown): Response =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: CORS_HEADERS,
  });
