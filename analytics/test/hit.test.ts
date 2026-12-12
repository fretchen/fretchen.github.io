import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// ===== Mocks (vi.hoisted ensures these are available when vi.mock factories run) =====

const { mockGetS3ObjectWithMeta, mockPutS3ObjectConditional } = vi.hoisted(() => ({
  mockGetS3ObjectWithMeta: vi.fn(),
  mockPutS3ObjectConditional: vi.fn(),
}));

vi.mock("@fretchen/s3-utils", () => ({
  getS3ObjectWithMeta: mockGetS3ObjectWithMeta,
  putS3ObjectConditional: mockPutS3ObjectConditional,
}));

// ===== Import after mocks =====

import { handleHit, type ScalewayEvent } from "../hit.js";
import { clearSitemapCacheForTesting } from "../sitemap.js";

// ===== Helpers =====

function makeEvent(overrides: Partial<ScalewayEvent> = {}): ScalewayEvent {
  return {
    httpMethod: "POST",
    body: JSON.stringify({ site: "fretchen.eu", path: "/blog/foo" }),
    ...overrides,
  };
}

const sitemapXml = (paths: string[]) =>
  `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths
    .map((p) => `<url><loc>https://www.fretchen.eu${p}</loc></url>`)
    .join("")}</urlset>`;

/**
 * Stubs global fetch so sitemap.xml resolves to `paths` — or rejects when `paths`
 * is null (sitemap unavailable → the allowlist must fail open). Returns the spy so
 * tests can assert how often the sitemap was fetched.
 */
function stubSitemapFetch(paths: string[] | null): ReturnType<typeof vi.fn> {
  const spy = vi.fn((url: unknown) => {
    if (String(url).includes("sitemap.xml")) {
      return paths === null
        ? Promise.reject(new Error("sitemap unavailable"))
        : Promise.resolve({ ok: true, text: async () => sitemapXml(paths) } as Response);
    }
    return Promise.reject(new Error(`unexpected fetch: ${String(url)}`));
  });
  vi.stubGlobal("fetch", spy);
  return spy;
}

// ===== Tests =====

describe("hit handler", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearSitemapCacheForTesting();
    // Default: the paths the write tests below use are on the sitemap.
    stubSitemapFetch(["/", "/blog/foo", "/new-page"]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("responds to OPTIONS with CORS headers and no body", async () => {
    const res = await handleHit(makeEvent({ httpMethod: "OPTIONS", body: undefined }), {});
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe("");
    expect(mockGetS3ObjectWithMeta).not.toHaveBeenCalled();
  });

  it.each(["http://localhost:3000", "http://localhost:5173"])(
    "echoes back the whitelisted origin %s",
    async (origin) => {
      const res = await handleHit(makeEvent({ httpMethod: "OPTIONS", body: undefined, headers: { origin } }), {});
      expect(res.headers["Access-Control-Allow-Origin"]).toBe(origin);
    },
  );

  it("falls back to the canonical origin for an unknown origin", async () => {
    const res = await handleHit(
      makeEvent({ httpMethod: "OPTIONS", body: undefined, headers: { origin: "https://evil.com" } }),
      {},
    );
    expect(res.headers["Access-Control-Allow-Origin"]).toBe("https://www.fretchen.eu");
  });

  it("rejects non-POST/OPTIONS methods with 405", async () => {
    const res = await handleHit(makeEvent({ httpMethod: "GET" }), {});
    expect(res.statusCode).toBe(405);
  });

  it.each([
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    "Mozilla/5.0 (compatible; GPTBot/1.0; +https://openai.com/gptbot)",
    "ClaudeBot/1.0 (+https://www.anthropic.com)",
    "AhrefsBot/7.0 (+http://ahrefs.com/robot/)",
  ])("rejects a known-bot User-Agent with 400, without writing", async (userAgent) => {
    const res = await handleHit(makeEvent({ headers: { "user-agent": userAgent } }), {});
    expect(res.statusCode).toBe(400);
    expect(mockGetS3ObjectWithMeta).not.toHaveBeenCalled();
    expect(mockPutS3ObjectConditional).not.toHaveBeenCalled();
  });

  // Every bot the hand-rolled 12-entry list used to catch must still be caught — this
  // swap to `isbot` is meant to be strictly more coverage, never less.
  it.each([
    "googlebot",
    "bingbot",
    "ahrefsbot",
    "semrushbot",
    "mj12bot",
    "gptbot",
    "ccbot",
    "claudebot",
    "perplexitybot",
    "yandexbot",
    "petalbot",
    "bytespider",
  ])("still rejects %s, which the previous hand-rolled list caught", async (token) => {
    const res = await handleHit(makeEvent({ headers: { "user-agent": `Mozilla/5.0 (compatible; ${token}/1.0)` } }), {});
    expect(res.statusCode).toBe(400);
    expect(mockPutS3ObjectConditional).not.toHaveBeenCalled();
  });

  // The point of the swap: declared crawlers that were never on the 12-entry list.
  it.each([
    "Mozilla/5.0 (compatible; Amazonbot/0.1; +https://developer.amazon.com/support/amazonbot)",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15 Applebot/0.1",
    "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot",
    "python-requests/2.31.0",
  ])("rejects %s, which the previous list missed", async (userAgent) => {
    const res = await handleHit(makeEvent({ headers: { "user-agent": userAgent } }), {});
    expect(res.statusCode).toBe(400);
    expect(mockPutS3ObjectConditional).not.toHaveBeenCalled();
  });

  // The failure mode that matters most: a false positive silently drops a real
  // visitor's count, and nothing downstream would reveal it.
  it.each([
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120.0",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    "Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0",
  ])("does not flag an ordinary browser User-Agent as a bot: %s", async (userAgent) => {
    mockGetS3ObjectWithMeta.mockResolvedValue(null);
    mockPutS3ObjectConditional.mockResolvedValue({ ok: true, etag: '"new-etag"' });

    const res = await handleHit(makeEvent({ headers: { "user-agent": userAgent } }), {});

    expect(res.statusCode).toBe(204);
    expect(mockPutS3ObjectConditional).toHaveBeenCalled();
  });

  it("rejects a missing body with 400", async () => {
    const res = await handleHit(makeEvent({ body: undefined }), {});
    expect(res.statusCode).toBe(400);
    expect(mockGetS3ObjectWithMeta).not.toHaveBeenCalled();
  });

  it("rejects malformed JSON with 400", async () => {
    const res = await handleHit(makeEvent({ body: "{not json" }), {});
    expect(res.statusCode).toBe(400);
  });

  it("rejects a wrong or missing site with 400", async () => {
    const res = await handleHit(makeEvent({ body: JSON.stringify({ site: "evil.com", path: "/x" }) }), {});
    expect(res.statusCode).toBe(400);
    expect(mockGetS3ObjectWithMeta).not.toHaveBeenCalled();
  });

  it.each([
    ["no leading slash", "blog/foo"],
    ["unsafe characters", "/blog/<script>"],
    ["empty string", ""],
    ["not a string", 123],
  ])("rejects an invalid path (%s) with 400", async (_label, path) => {
    const res = await handleHit(makeEvent({ body: JSON.stringify({ site: "fretchen.eu", path }) }), {});
    expect(res.statusCode).toBe(400);
    expect(mockGetS3ObjectWithMeta).not.toHaveBeenCalled();
  });

  it("truncates an overlong path to MAX_PATH_LENGTH rather than rejecting it", async () => {
    mockGetS3ObjectWithMeta.mockResolvedValue(null);
    mockPutS3ObjectConditional.mockResolvedValue({ ok: true, etag: '"new-etag"' });
    // The truncated path is not on any sitemap — fail-open lets the hit through.
    stubSitemapFetch(null);

    const overlong = `/${"a".repeat(300)}`;
    const res = await handleHit(makeEvent({ body: JSON.stringify({ site: "fretchen.eu", path: overlong }) }), {});

    expect(res.statusCode).toBe(204);
    const [, body] = mockPutS3ObjectConditional.mock.calls[0];
    const written = JSON.parse(body) as { pages: Record<string, number> };
    const [storedPath] = Object.keys(written.pages);
    expect(storedPath).toHaveLength(200);
  });

  it("creates a new hour bucket with If-None-Match when none exists", async () => {
    mockGetS3ObjectWithMeta.mockResolvedValue(null);
    mockPutS3ObjectConditional.mockResolvedValue({ ok: true, etag: '"new-etag"' });

    const res = await handleHit(makeEvent(), {});

    expect(res.statusCode).toBe(204);
    const [key, body, opts] = mockPutS3ObjectConditional.mock.calls[0];
    expect(key).toMatch(/^counts\/fretchen\.eu\/\d{4}-\d{2}-\d{2}T\d{2}\.json$/);
    expect(JSON.parse(body)).toEqual({ hits: 1, landings: 0, pages: { "/blog/foo": 1 } });
    expect(opts.ifNoneMatch).toBe("*");
    expect(opts.ifMatch).toBeUndefined();
  });

  it("never writes counters with a public-read ACL", async () => {
    // The read path is authorized (owner wallet signature), and this bucket also
    // serves public-read image objects — so "private" depends entirely on this
    // call omitting an ACL. Guard it so a future edit can't silently expose traffic data.
    mockGetS3ObjectWithMeta.mockResolvedValue(null);
    mockPutS3ObjectConditional.mockResolvedValue({ ok: true, etag: '"new-etag"' });

    await handleHit(makeEvent(), {});

    const [, , opts] = mockPutS3ObjectConditional.mock.calls[0];
    expect(opts).not.toHaveProperty("acl");
  });

  it("increments an existing hour bucket with If-Match on its current etag", async () => {
    mockGetS3ObjectWithMeta.mockResolvedValue({
      body: JSON.stringify({ hits: 5, pages: { "/blog/foo": 2, "/": 3 } }),
      etag: '"etag-1"',
    });
    mockPutS3ObjectConditional.mockResolvedValue({ ok: true, etag: '"etag-2"' });

    const res = await handleHit(makeEvent(), {});

    expect(res.statusCode).toBe(204);
    const [, body, opts] = mockPutS3ObjectConditional.mock.calls[0];
    // The stored bucket predates `landings` — this also covers the backward-compat
    // default (0), not just the increment.
    expect(JSON.parse(body)).toEqual({ hits: 6, landings: 0, pages: { "/blog/foo": 3, "/": 3 } });
    expect(opts.ifMatch).toBe('"etag-1"');
  });

  it("increments landings only when the request says landing: true", async () => {
    mockGetS3ObjectWithMeta.mockResolvedValue(null);
    mockPutS3ObjectConditional.mockResolvedValue({ ok: true, etag: '"e"' });

    await handleHit(makeEvent({ body: JSON.stringify({ site: "fretchen.eu", path: "/blog/foo", landing: true }) }), {});

    const [, body] = mockPutS3ObjectConditional.mock.calls[0];
    expect(JSON.parse(body)).toMatchObject({ hits: 1, landings: 1 });
  });

  it("does not increment landings for an in-app navigation (landing: false)", async () => {
    mockGetS3ObjectWithMeta.mockResolvedValue(null);
    mockPutS3ObjectConditional.mockResolvedValue({ ok: true, etag: '"e"' });

    await handleHit(
      makeEvent({ body: JSON.stringify({ site: "fretchen.eu", path: "/blog/foo", landing: false }) }),
      {},
    );

    const [, body] = mockPutS3ObjectConditional.mock.calls[0];
    expect(JSON.parse(body)).toMatchObject({ hits: 1, landings: 0 });
  });

  it("treats a missing landing field as false rather than rejecting the request", async () => {
    mockGetS3ObjectWithMeta.mockResolvedValue(null);
    mockPutS3ObjectConditional.mockResolvedValue({ ok: true, etag: '"e"' });

    const res = await handleHit(makeEvent(), {}); // makeEvent's default body has no `landing`

    expect(res.statusCode).toBe(204);
    const [, body] = mockPutS3ObjectConditional.mock.calls[0];
    expect(JSON.parse(body)).toMatchObject({ landings: 0 });
  });

  it("keeps incrementing landings across repeat visits", async () => {
    mockGetS3ObjectWithMeta.mockResolvedValue({
      body: JSON.stringify({ hits: 4, landings: 2, pages: { "/blog/foo": 4 } }),
      etag: '"etag-1"',
    });
    mockPutS3ObjectConditional.mockResolvedValue({ ok: true, etag: '"etag-2"' });

    await handleHit(makeEvent({ body: JSON.stringify({ site: "fretchen.eu", path: "/blog/foo", landing: true }) }), {});

    const [, body] = mockPutS3ObjectConditional.mock.calls[0];
    expect(JSON.parse(body)).toMatchObject({ hits: 5, landings: 3 });
  });

  it("still increments hits but stops adding new distinct paths once the pages cap is reached", async () => {
    const pages: Record<string, number> = {};
    for (let i = 0; i < 200; i++) {
      pages[`/page-${i}`] = 1;
    }
    mockGetS3ObjectWithMeta.mockResolvedValue({
      body: JSON.stringify({ hits: 200, pages }),
      etag: '"etag-1"',
    });
    mockPutS3ObjectConditional.mockResolvedValue({ ok: true, etag: '"etag-2"' });

    const res = await handleHit(makeEvent({ body: JSON.stringify({ site: "fretchen.eu", path: "/new-page" }) }), {});

    expect(res.statusCode).toBe(204);
    const [, body] = mockPutS3ObjectConditional.mock.calls[0];
    const written = JSON.parse(body) as { hits: number; pages: Record<string, number> };
    expect(written.hits).toBe(201);
    expect(written.pages["/new-page"]).toBeUndefined();
    expect(Object.keys(written.pages)).toHaveLength(200);
  });

  it("still increments a path already tracked even when the pages cap is reached", async () => {
    const pages: Record<string, number> = { "/blog/foo": 1 };
    for (let i = 0; i < 199; i++) {
      pages[`/page-${i}`] = 1;
    }
    mockGetS3ObjectWithMeta.mockResolvedValue({
      body: JSON.stringify({ hits: 200, pages }),
      etag: '"etag-1"',
    });
    mockPutS3ObjectConditional.mockResolvedValue({ ok: true, etag: '"etag-2"' });

    const res = await handleHit(makeEvent(), {});

    expect(res.statusCode).toBe(204);
    const [, body] = mockPutS3ObjectConditional.mock.calls[0];
    const written = JSON.parse(body) as { hits: number; pages: Record<string, number> };
    expect(written.pages["/blog/foo"]).toBe(2);
  });

  it("retries from a fresh read on a 412 CAS conflict, then succeeds", async () => {
    mockGetS3ObjectWithMeta
      .mockResolvedValueOnce({ body: JSON.stringify({ hits: 1, pages: {} }), etag: '"stale"' })
      .mockResolvedValueOnce({ body: JSON.stringify({ hits: 2, pages: {} }), etag: '"fresh"' });
    mockPutS3ObjectConditional
      .mockResolvedValueOnce({ ok: false, status: 412 })
      .mockResolvedValueOnce({ ok: true, etag: '"final"' });

    const res = await handleHit(makeEvent(), {});

    expect(res.statusCode).toBe(204);
    expect(mockGetS3ObjectWithMeta).toHaveBeenCalledTimes(2);
    expect(mockPutS3ObjectConditional).toHaveBeenCalledTimes(2);
    const [, finalBody] = mockPutS3ObjectConditional.mock.calls[1];
    expect(JSON.parse(finalBody)).toEqual({ hits: 3, landings: 0, pages: { "/blog/foo": 1 } });
  });

  it("gives up silently after exceeding max CAS attempts, still returning 204", async () => {
    mockGetS3ObjectWithMeta.mockResolvedValue({ body: JSON.stringify({ hits: 1, pages: {} }), etag: '"e"' });
    mockPutS3ObjectConditional.mockResolvedValue({ ok: false, status: 412 });

    const res = await handleHit(makeEvent(), {});

    expect(res.statusCode).toBe(204);
    expect(mockGetS3ObjectWithMeta).toHaveBeenCalledTimes(3);
    expect(mockPutS3ObjectConditional).toHaveBeenCalledTimes(3);
  });

  describe("sitemap allowlist", () => {
    // The Dec 8 scanner paths, in the percent-encoded form that passes sanitizePath
    // (raw quotes/spaces are already 400'd by the path regex).
    it.each(["/%27%20OR%201%3D1", "/..%2f..%2fetc%2fpasswd", "/%00", "/i1064-probe", "/wp-login.php"])(
      "silently drops a non-sitemap probe path (%s): 204, nothing stored",
      async (path) => {
        const res = await handleHit(
          makeEvent({ body: JSON.stringify({ site: "fretchen.eu", path, landing: true }) }),
          {},
        );

        expect(res.statusCode).toBe(204);
        expect(res.body).toBe("");
        // No storage touched at all — the drop happens before the CAS read.
        expect(mockGetS3ObjectWithMeta).not.toHaveBeenCalled();
        expect(mockPutS3ObjectConditional).not.toHaveBeenCalled();
      },
    );

    it("accepts a sitemap path, trailing slash normalized on both sides", async () => {
      mockGetS3ObjectWithMeta.mockResolvedValue(null);
      mockPutS3ObjectConditional.mockResolvedValue({ ok: true, etag: '"e"' });
      // Sitemap lists "/blog/foo" without a slash; the beacon sends "/blog/foo/".
      stubSitemapFetch(["/blog/foo"]);

      const res = await handleHit(makeEvent({ body: JSON.stringify({ site: "fretchen.eu", path: "/blog/foo/" }) }), {});

      expect(res.statusCode).toBe(204);
      expect(mockPutS3ObjectConditional).toHaveBeenCalledTimes(1);
    });

    it("fails open when the sitemap cannot be fetched: hit is counted", async () => {
      mockGetS3ObjectWithMeta.mockResolvedValue(null);
      mockPutS3ObjectConditional.mockResolvedValue({ ok: true, etag: '"e"' });
      stubSitemapFetch(null);

      const res = await handleHit(
        makeEvent({ body: JSON.stringify({ site: "fretchen.eu", path: "/not-in-any-sitemap" }) }),
        {},
      );

      expect(res.statusCode).toBe(204);
      expect(mockPutS3ObjectConditional).toHaveBeenCalledTimes(1);
    });

    it("caches the sitemap: several hits cause exactly one fetch", async () => {
      mockGetS3ObjectWithMeta.mockResolvedValue(null);
      mockPutS3ObjectConditional.mockResolvedValue({ ok: true, etag: '"e"' });
      const fetchSpy = stubSitemapFetch(["/blog/foo"]);

      await handleHit(makeEvent(), {});
      await handleHit(makeEvent(), {});
      await handleHit(makeEvent(), {});

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(mockPutS3ObjectConditional).toHaveBeenCalledTimes(3);
    });
  });
});
