/**
 * Regression test for the first local EURe run: the sellers' 402 answers with a
 * `PAYMENT-REQUIRED` header (base64 PaymentRequired, one entry per accepted token — EURe's
 * including the Permit2 authorization) that exceeds undici's 16 KiB response-header cap.
 * Node's fetch then throws `UND_ERR_HEADERS_OVERFLOW` before the x402 SDK can parse the
 * payment instructions. Importing the buyer module raises the cap via a global dispatcher;
 * this test proves the raise is active by reading a 402-sized header the default cap rejects.
 */
import { createServer, type Server } from "node:http";
import { describe, it, expect, afterAll } from "vitest";
import "../src/index.js";

const BIG_HEADER = "a".repeat(40 * 1024); // 40 KiB — 2.5x undici's default cap

const server: Server = createServer((_req, res) => {
  res.writeHead(402, { "PAYMENT-REQUIRED": BIG_HEADER, "Content-Type": "application/json" });
  res.end("{}");
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe("the raised undici response-header cap", () => {
  it("reads a 402 whose PAYMENT-REQUIRED overflows undici's 16 KiB default", async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    // Throws UND_ERR_HEADERS_OVERFLOW on an undici with the default 16 KiB cap — the exact
    // failure the first EURe run showed. With the buyer module's raised cap it reads through.
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(402);
    expect(res.headers.get("PAYMENT-REQUIRED")?.length).toBe(BIG_HEADER.length);
  });
});
