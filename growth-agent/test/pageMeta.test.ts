/**
 * pageMeta tests — title/description extraction plus the SSRF allowlist: only https URLs on
 * fretchen.eu / www.fretchen.eu are fetched (closes the accepted risk in SECURITY.md).
 */
import { describe, expect, it, vi } from "vitest";
import { assertAllowedPageUrl, fetchPageMeta, fetchPagesMeta } from "../pageMeta.js";

describe("assertAllowedPageUrl", () => {
  it("accepts https same-origin URLs", () => {
    expect(assertAllowedPageUrl("https://www.fretchen.eu/blog/7/").hostname).toBe("www.fretchen.eu");
    expect(assertAllowedPageUrl("https://fretchen.eu/").hostname).toBe("fretchen.eu");
  });
  it("rejects http and foreign hosts", () => {
    expect(() => assertAllowedPageUrl("http://fretchen.eu/")).toThrow(/non-same-origin|not a valid/);
    expect(() => assertAllowedPageUrl("https://169.254.169.254/latest/meta-data")).toThrow();
    expect(() => assertAllowedPageUrl("https://evil.example/blog/7/")).toThrow();
  });
});

describe("fetchPageMeta", () => {
  const html = `<html><head><title>My Post</title><meta name="description" content="A summary"></head><body>x</body></html>`;

  it("extracts title and description", async () => {
    const fetchFn = vi.fn(async () => new Response(html, { status: 200 })) as unknown as typeof fetch;
    const meta = await fetchPageMeta("https://www.fretchen.eu/blog/7/", fetchFn);
    expect(meta).toEqual({ url: "https://www.fretchen.eu/blog/7/", title: "My Post", description: "A summary" });
  });

  it("falls back to og:description", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(`<html><head><title>T</title><meta property="og:description" content="og desc"></head></html>`, {
          status: 200,
        }),
    ) as unknown as typeof fetch;
    const meta = await fetchPageMeta("https://fretchen.eu/blog/8/", fetchFn);
    expect(meta?.description).toBe("og desc");
  });

  it("never fetches a non-allowlisted URL", async () => {
    const fetchFn = vi.fn(async () => new Response(html, { status: 200 })) as unknown as typeof fetch;
    const meta = await fetchPageMeta("https://169.254.169.254/latest/meta-data", fetchFn);
    expect(meta).toBeNull();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("returns null on http error", async () => {
    const fetchFn = vi.fn(async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
    expect(await fetchPageMeta("https://www.fretchen.eu/blog/404/", fetchFn)).toBeNull();
  });
});

describe("fetchPagesMeta", () => {
  it("returns only successful fetches, keyed by normalized url", async () => {
    const fetchFn = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("bad")) {
        return new Response("x", { status: 500 });
      }
      return new Response(`<html><head><title>T ${url}</title></head></html>`, { status: 200 });
    }) as unknown as typeof fetch;
    const metas = await fetchPagesMeta(
      ["https://www.fretchen.eu/blog/7/", "https://www.fretchen.eu/blog/bad/", "https://evil.example/"],
      fetchFn,
    );
    expect(Object.keys(metas)).toEqual(["https://www.fretchen.eu/blog/7/"]);
  });
});
