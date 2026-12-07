/**
 * Tests for comments.ts – blog comment system
 */

import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import type { ScalewayEvent, HandlerResponse } from "../comments";

// Mock the shared S3 client
const mockListObjects = vi.fn();
const mockGetS3Object = vi.fn();
const mockPutS3Object = vi.fn();

vi.mock("@fretchen/s3-utils", () => ({
  listObjects: mockListObjects,
  getS3Object: mockGetS3Object,
  putS3Object: mockPutS3Object,
}));

// Mock global fetch for email notifications
global.fetch = vi.fn() as any;

const SITEMAP_XML = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  "<url><loc>https://www.fretchen.eu/</loc></url>",
  "<url><loc>https://www.fretchen.eu/blog/test/</loc></url>",
  "</urlset>",
].join("");

function mockFetchWithSitemap(sitemapXml: string | null): void {
  (global.fetch as any).mockImplementation((url: string) => {
    if (url.includes("sitemap.xml")) {
      return sitemapXml === null
        ? Promise.reject(new Error("sitemap unavailable"))
        : Promise.resolve({ ok: true, text: async () => sitemapXml });
    }
    return Promise.resolve({ ok: true });
  });
}

function fetchCallsTo(fragment: string): any[][] {
  return (global.fetch as any).mock.calls.filter(([url]: [string]) => url.includes(fragment));
}

describe("comments.ts", () => {
  let handle: (event: ScalewayEvent, context: unknown) => Promise<HandlerResponse>;

  beforeEach(async () => {
    process.env.SCW_ACCESS_KEY = "test-access-key";
    process.env.SCW_SECRET_KEY = "test-secret-key";
    process.env.NOTIFICATION_EMAIL = "test@example.com";
    process.env.TEM_PROJECT_ID = "test-project-id";

    vi.clearAllMocks();
    // Fresh module per test: resets the in-memory rate-limit store and sitemap cache.
    vi.resetModules();
    handle = (await import("../comments")).handle;
    mockListObjects.mockResolvedValue([]);
    mockGetS3Object.mockResolvedValue(null);
    mockPutS3Object.mockResolvedValue(undefined);
    mockFetchWithSitemap(SITEMAP_XML);
  });

  afterEach(() => {
    delete process.env.SCW_ACCESS_KEY;
    delete process.env.SCW_SECRET_KEY;
    delete process.env.NOTIFICATION_EMAIL;
    delete process.env.TEM_PROJECT_ID;
  });

  // ===== CORS =====

  describe("CORS", () => {
    test("OPTIONS returns 200 with CORS headers", async () => {
      const res = await handle({ httpMethod: "OPTIONS" }, {});

      expect(res.statusCode).toBe(200);
      expect(res.headers["Access-Control-Allow-Origin"]).toBe("https://www.fretchen.eu");
      expect(res.headers["Access-Control-Allow-Methods"]).toBe("GET, POST, OPTIONS");
    });

    test("OPTIONS returns localhost origin when requested from localhost", async () => {
      const res = await handle(
        {
          httpMethod: "OPTIONS",
          headers: { origin: "http://localhost:3000" },
        },
        {},
      );

      expect(res.statusCode).toBe(200);
      expect(res.headers["Access-Control-Allow-Origin"]).toBe("http://localhost:3000");
    });

    test("OPTIONS handles capitalized Origin header", async () => {
      const res = await handle(
        {
          httpMethod: "OPTIONS",
          headers: { Origin: "http://localhost:3000" },
        },
        {},
      );

      expect(res.statusCode).toBe(200);
      expect(res.headers["Access-Control-Allow-Origin"]).toBe("http://localhost:3000");
    });

    test("OPTIONS falls back to production origin for unknown origins", async () => {
      const res = await handle(
        {
          httpMethod: "OPTIONS",
          headers: { origin: "https://evil.com" },
        },
        {},
      );

      expect(res.statusCode).toBe(200);
      expect(res.headers["Access-Control-Allow-Origin"]).toBe("https://www.fretchen.eu");
    });

    test("unsupported method returns 405", async () => {
      const res = await handle({ httpMethod: "DELETE" }, {});

      expect(res.statusCode).toBe(405);
    });
  });

  // ===== GET =====

  describe("GET comments", () => {
    test("returns 400 when page parameter is missing", async () => {
      const res = await handle(
        {
          httpMethod: "GET",
          queryStringParameters: {},
        },
        {},
      );

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe("Missing page parameter");
    });

    test("returns empty array when no comments exist", async () => {
      mockListObjects.mockResolvedValueOnce([]);

      const res = await handle(
        {
          httpMethod: "GET",
          queryStringParameters: { page: "/blog/test" },
        },
        {},
      );

      expect(res.statusCode).toBe(200);
      expect(JSON.parse(res.body).comments).toEqual([]);
    });

    test("returns comments sorted by timestamp", async () => {
      const comment1 = {
        id: "1",
        name: "Alice",
        text: "First",
        page: "/blog/test",
        timestamp: "2026-03-20T10:00:00.000Z",
        suspectedAgent: false,
      };
      const comment2 = {
        id: "2",
        name: "Bob",
        text: "Second",
        page: "/blog/test",
        timestamp: "2026-03-21T10:00:00.000Z",
        suspectedAgent: false,
      };

      const key1 = "comments/abc/2026-03-20T10:00:00.000Z-1.json";
      const key2 = "comments/abc/2026-03-21T10:00:00.000Z-2.json";
      const stored: Record<string, string> = {
        [key1]: JSON.stringify(comment1),
        [key2]: JSON.stringify(comment2),
      };

      // Listed newest-first, so the handler has to sort them itself.
      mockListObjects.mockResolvedValueOnce([key2, key1]);
      mockGetS3Object.mockImplementation((key: string) => Promise.resolve(stored[key] ?? null));

      const res = await handle(
        {
          httpMethod: "GET",
          queryStringParameters: { page: "/blog/test" },
        },
        {},
      );

      expect(res.statusCode).toBe(200);
      const data = JSON.parse(res.body);
      expect(data.comments).toHaveLength(2);
      expect(data.comments[0].name).toBe("Alice");
      expect(data.comments[1].name).toBe("Bob");
    });

    test("fetches only the newest 10 agent comments and all normal ones (bounded read cost)", async () => {
      const stored: Record<string, string> = {};

      for (let i = 0; i < 12; i++) {
        const day = String(i + 1).padStart(2, "0");
        const key = `comments/abc/agent-2026-03-${day}T10:00:00.000Z-${i}.json`;
        stored[key] = JSON.stringify({
          id: `agent-${i}`,
          name: "Bot",
          text: `Spam ${i}`,
          page: "/blog/test",
          timestamp: `2026-03-${day}T10:00:00.000Z`,
          suspectedAgent: true,
          agentMeta: { userAgent: "x", ip: "1.2.3.4", headers: {}, honeypot: "", bytes: 1 },
        });
      }
      for (let i = 0; i < 2; i++) {
        const day = String(i + 15).padStart(2, "0");
        const key = `comments/abc/2026-03-${day}T10:00:00.000Z-normal-${i}.json`;
        stored[key] = JSON.stringify({
          id: `normal-${i}`,
          name: "Human",
          text: `Real ${i}`,
          page: "/blog/test",
          timestamp: `2026-03-${day}T10:00:00.000Z`,
          suspectedAgent: false,
        });
      }

      // S3 lists keys lexicographically: ISO-timestamped normal keys ("2…") sort
      // before agent keys ("a…"), and agent keys sort chronologically among themselves.
      mockListObjects.mockResolvedValueOnce(Object.keys(stored).sort());
      mockGetS3Object.mockImplementation((key: string) => Promise.resolve(stored[key] ?? null));

      const res = await handle(
        {
          httpMethod: "GET",
          queryStringParameters: { page: "/blog/test" },
        },
        {},
      );

      const data = JSON.parse(res.body);
      expect(data.comments).toHaveLength(12);
      const agentIds = data.comments.filter((c: any) => c.suspectedAgent).map((c: any) => c.id);
      expect(agentIds).toHaveLength(10);
      // the two oldest agent comments are the ones dropped
      expect(agentIds).not.toContain("agent-0");
      expect(agentIds).not.toContain("agent-1");
      // read cost is bounded: 10 agent + 2 normal fetches, not all 14 objects
      expect(mockGetS3Object).toHaveBeenCalledTimes(12);
      // agentMeta never leaves the API
      expect(data.comments.every((c: any) => c.agentMeta === undefined)).toBe(true);
    });

    test("GET response strips agentMeta but keeps suspectedAgent", async () => {
      const stored: Record<string, string> = {
        "comments/abc/a.json": JSON.stringify({
          id: "a",
          name: "Bot",
          text: "spam",
          page: "/blog/test",
          timestamp: "2026-03-20T10:00:00.000Z",
          suspectedAgent: true,
          agentMeta: {
            userAgent: "BotUA/1.0",
            ip: "1.2.3.4",
            headers: { "x-forwarded-for": "1.2.3.4" },
            honeypot: "",
            bytes: 42,
          },
        }),
        "comments/abc/b.json": JSON.stringify({
          id: "b",
          name: "Human",
          text: "hi",
          page: "/blog/test",
          timestamp: "2026-03-21T10:00:00.000Z",
          suspectedAgent: false,
        }),
      };
      mockListObjects.mockResolvedValueOnce(Object.keys(stored));
      mockGetS3Object.mockImplementation((key: string) => Promise.resolve(stored[key] ?? null));

      const res = await handle(
        {
          httpMethod: "GET",
          queryStringParameters: { page: "/blog/test" },
        },
        {},
      );

      expect(res.statusCode).toBe(200);
      const data = JSON.parse(res.body);
      const bot = data.comments.find((c: any) => c.id === "a");
      const human = data.comments.find((c: any) => c.id === "b");
      expect(bot.suspectedAgent).toBe(true);
      expect(bot.agentMeta).toBeUndefined();
      expect(human.suspectedAgent).toBe(false);
      expect(human.agentMeta).toBeUndefined();
    });
  });

  // ===== POST =====

  describe("POST comment", () => {
    test("creates a comment and returns 201", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.0.1" },
          body: JSON.stringify({
            name: "Alice",
            text: "Great article!",
            page: "/blog/test",
          }),
        },
        {},
      );

      expect(res.statusCode).toBe(201);
      const data = JSON.parse(res.body);
      expect(data.comment.name).toBe("Alice");
      expect(data.comment.text).toBe("Great article!");
      expect(data.comment.page).toBe("/blog/test");
      // The 201 response exposes only the public shape — never suspectedAgent/agentMeta.
      expect(Object.keys(data.comment).sort()).toEqual(["id", "name", "page", "text", "timestamp"]);
      expect(data.comment.id).toBeDefined();
      expect(data.comment.timestamp).toBeDefined();
    });

    test("stores comment in S3", async () => {
      await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.0.2" },
          body: JSON.stringify({
            name: "Alice",
            text: "Hello",
            page: "/blog/test",
          }),
        },
        {},
      );

      expect(mockPutS3Object).toHaveBeenCalled();
      const [key, body, opts] = mockPutS3Object.mock.calls[0] as [string, string, any];
      expect(key).toContain("comments/");
      expect(opts.contentType).toBe("application/json");

      const storedComment = JSON.parse(body);
      expect(storedComment.name).toBe("Alice");
      expect(storedComment.text).toBe("Hello");
    });

    test("defaults name to Anonymous when omitted", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.0.3" },
          body: JSON.stringify({
            text: "Anonymous comment",
            page: "/blog/test",
          }),
        },
        {},
      );

      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res.body).comment.name).toBe("Anonymous");
    });

    test("returns 400 when text is missing", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.0.4" },
          body: JSON.stringify({ page: "/blog/test" }),
        },
        {},
      );

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe("Missing required fields");
    });

    test("returns 400 when page is missing", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.0.5" },
          body: JSON.stringify({ text: "Hello" }),
        },
        {},
      );

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe("Missing required fields");
    });

    test("returns 400 when text is only whitespace after sanitization", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.0.6" },
          body: JSON.stringify({
            text: "   ",
            page: "/blog/test",
          }),
        },
        {},
      );

      expect(res.statusCode).toBe(400);
      expect(JSON.parse(res.body).error).toBe("Comment text is empty");
    });

    test("strips HTML tags but keeps text content", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.0.12" },
          body: JSON.stringify({
            text: "<script>alert('xss')</script>",
            page: "/blog/test",
          }),
        },
        {},
      );

      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res.body).comment.text).toBe("alert('xss')");
    });

    test("strips HTML tags from name and text", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.0.7" },
          body: JSON.stringify({
            name: "<b>Bold</b> Name",
            text: "Hello <script>evil</script> world",
            page: "/blog/test",
          }),
        },
        {},
      );

      expect(res.statusCode).toBe(201);
      const comment = JSON.parse(res.body).comment;
      expect(comment.name).toBe("Bold Name");
      expect(comment.text).toBe("Hello evil world");
    });

    test("truncates text at MAX_TEXT_LENGTH", async () => {
      const longText = "a".repeat(3000);
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.0.8" },
          body: JSON.stringify({
            text: longText,
            page: "/blog/test",
          }),
        },
        {},
      );

      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res.body).comment.text).toHaveLength(2000);
    });

    test("truncates name at MAX_NAME_LENGTH", async () => {
      const longName = "a".repeat(200);
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.0.9" },
          body: JSON.stringify({
            name: longName,
            text: "Hello",
            page: "/blog/test",
          }),
        },
        {},
      );

      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res.body).comment.name).toHaveLength(100);
    });

    test("parses body as string when body is a string", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.0.10" },
          body: JSON.stringify({ text: "Hello", page: "/blog/test" }),
        },
        {},
      );

      expect(res.statusCode).toBe(201);
    });

    test("handles body as object when already parsed", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.0.11" },
          body: { text: "Hello", page: "/blog/test" },
        },
        {},
      );

      expect(res.statusCode).toBe(201);
    });
  });

  // ===== HONEYPOT / SUSPECTED AGENT =====

  describe("honeypot / suspected agent", () => {
    test("flags comment as suspectedAgent when honeypot is filled", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.1.1" },
          body: JSON.stringify({
            name: "Bot",
            text: "Buy cheap watches",
            page: "/blog/test",
            website: "http://spam.com",
          }),
        },
        {},
      );

      expect(res.statusCode).toBe(201);
      // The 201 response must not disclose the detection to the poster…
      expect(JSON.parse(res.body).comment.suspectedAgent).toBeUndefined();
      // …but the stored object is flagged.
      const stored = JSON.parse(mockPutS3Object.mock.calls[0][1] as string);
      expect(stored.suspectedAgent).toBe(true);
    });

    test("stores honeypot comment in S3", async () => {
      await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.1.2" },
          body: JSON.stringify({
            text: "Spam",
            page: "/blog/test",
            website: "http://spam.com",
          }),
        },
        {},
      );

      expect(mockPutS3Object).toHaveBeenCalled();
      const storedComment = JSON.parse(mockPutS3Object.mock.calls[0][1] as string);
      expect(storedComment.suspectedAgent).toBe(true);
    });

    test("normal comment has suspectedAgent: false", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.1.3" },
          body: JSON.stringify({
            text: "Normal comment",
            page: "/blog/test",
          }),
        },
        {},
      );

      expect(JSON.parse(res.body).comment.suspectedAgent).toBeUndefined();
      const stored = JSON.parse(mockPutS3Object.mock.calls[0][1] as string);
      expect(stored.suspectedAgent).toBe(false);
    });

    test("empty website field is not flagged", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "100.0.1.4" },
          body: JSON.stringify({
            text: "Normal",
            page: "/blog/test",
            website: "",
          }),
        },
        {},
      );

      expect(JSON.parse(res.body).comment.suspectedAgent).toBeUndefined();
      const stored = JSON.parse(mockPutS3Object.mock.calls[0][1] as string);
      expect(stored.suspectedAgent).toBe(false);
    });
  });

  // ===== RATE LIMITING =====

  describe("rate limiting", () => {
    test("returns 429 after exceeding rate limit", async () => {
      const event = {
        httpMethod: "POST",
        headers: { "x-forwarded-for": "1.2.3.4" },
        body: JSON.stringify({ text: "Hello", page: "/blog/test" }),
      };

      for (let i = 0; i < 3; i++) {
        const res = await handle(event, {});
        expect(res.statusCode).toBe(201);
      }

      const res = await handle(event, {});
      expect(res.statusCode).toBe(429);
      expect(JSON.parse(res.body).error).toBe("Too many comments. Please wait.");
    });

    test("different IPs have separate rate limits", async () => {
      const event1 = {
        httpMethod: "POST",
        headers: { "x-forwarded-for": "10.0.0.1" },
        body: JSON.stringify({ text: "Hello", page: "/blog/test" }),
      };
      const event2 = {
        httpMethod: "POST",
        headers: { "x-forwarded-for": "10.0.0.2" },
        body: JSON.stringify({ text: "Hello", page: "/blog/test" }),
      };

      for (let i = 0; i < 3; i++) {
        await handle(event1, {});
      }

      const res = await handle(event2, {});
      expect(res.statusCode).toBe(201);
    });

    test("rate limit keys on a capitalized X-Forwarded-For header (the LB sends capitalized names)", async () => {
      const event = {
        httpMethod: "POST",
        headers: { "X-Forwarded-For": "203.0.113.21" },
        body: JSON.stringify({ text: "Hello", page: "/blog/test" }),
      };

      for (let i = 0; i < 3; i++) {
        const res = await handle(event, {});
        expect(res.statusCode).toBe(201);
      }

      const res = await handle(event, {});
      expect(res.statusCode).toBe(429);
    });

    test("different capitalized X-Forwarded-For values have separate rate limits", async () => {
      const mk = (ip: string) => ({
        httpMethod: "POST",
        headers: { "X-Forwarded-For": ip },
        body: JSON.stringify({ text: "Hello", page: "/blog/test" }),
      });

      for (let i = 0; i < 3; i++) {
        await handle(mk("203.0.113.21"), {});
      }

      const res = await handle(mk("203.0.113.22"), {});
      expect(res.statusCode).toBe(201);
    });

    test("rate limit keys on the first XFF entry — the LB appends varying hops to the chain", async () => {
      const mk = (xff: string) => ({
        httpMethod: "POST",
        headers: { "X-Forwarded-For": xff },
        body: JSON.stringify({ text: "Hello", page: "/blog/test" }),
      });

      for (let i = 0; i < 3; i++) {
        await handle(mk(`198.51.100.77, 10.0.0.${i}`), {});
      }

      // Same client entry, different appended hops: must still hit the limit.
      const res = await handle(mk("198.51.100.77, 10.0.0.99"), {});
      expect(res.statusCode).toBe(429);
    });

    test("rate limit keys on x-envoy-external-address — XFF rotation cannot bypass it", async () => {
      const mk = (xff: string) => ({
        httpMethod: "POST",
        headers: { "X-Forwarded-For": xff, "X-Envoy-External-Address": "64.118.143.19" },
        body: JSON.stringify({ text: "Hello", page: "/blog/test" }),
      });

      // A bot rotating fake first entries (as the real ones did: 203.0.113.21/.22/.23)
      for (let i = 0; i < 3; i++) {
        const res = await handle(mk(`203.0.113.2${i}`), {});
        expect(res.statusCode).toBe(201);
      }

      const res = await handle(mk("203.0.113.99"), {});
      expect(res.statusCode).toBe(429);
    });
  });

  // ===== EMAIL NOTIFICATION =====

  describe("email notification", () => {
    test("sends email on new comment", async () => {
      await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "5.5.5.5" },
          body: JSON.stringify({
            name: "Alice",
            text: "Great post!",
            page: "/blog/test",
          }),
        },
        {},
      );

      const temCalls = fetchCallsTo("transactional-email");
      expect(temCalls).toHaveLength(1);
      const [url, options] = temCalls[0];
      expect(url).toContain("transactional-email");
      const emailBody = JSON.parse(options.body);
      expect(emailBody.to[0].email).toBe("test@example.com");
      expect(emailBody.subject).toContain("/blog/test");
      expect(emailBody.text).toContain("Alice");
      expect(emailBody.text).toContain("Great post!");
    });

    test("does not send an email for suspected agents", async () => {
      await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "6.6.6.6" },
          body: JSON.stringify({
            text: "Spam",
            page: "/blog/test",
            website: "http://spam.com",
          }),
        },
        {},
      );

      expect(fetchCallsTo("transactional-email")).toHaveLength(0);
    });

    test("comment is stored even if email fails", async () => {
      (global.fetch as any).mockImplementation((url: string) =>
        url.includes("transactional-email")
          ? Promise.reject(new Error("Network error"))
          : Promise.resolve({ ok: true, text: async () => SITEMAP_XML }),
      );

      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "7.7.7.7" },
          body: JSON.stringify({
            text: "Hello",
            page: "/blog/test",
          }),
        },
        {},
      );

      expect(res.statusCode).toBe(201);
      expect(mockPutS3Object).toHaveBeenCalled();
    });
  });

  // ===== SITEMAP CANARY =====

  describe("sitemap canary", () => {
    test("flags posts to pages not listed in the sitemap", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "9.9.9.1" },
          body: JSON.stringify({ name: "t1", text: "rate test 1", page: "/i2421-rl-214087571" }),
        },
        {},
      );

      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res.body).comment.suspectedAgent).toBeUndefined();
      const stored = JSON.parse(mockPutS3Object.mock.calls[0][1] as string);
      expect(stored.suspectedAgent).toBe(true);
    });

    test("does not flag pages listed in the sitemap (trailing slash normalized)", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "9.9.9.2" },
          body: JSON.stringify({ text: "Hello", page: "/blog/test" }),
        },
        {},
      );

      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res.body).comment.suspectedAgent).toBeUndefined();
      const stored = JSON.parse(mockPutS3Object.mock.calls[0][1] as string);
      expect(stored.suspectedAgent).toBe(false);
    });

    test("fails open when the sitemap cannot be fetched", async () => {
      mockFetchWithSitemap(null);
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "9.9.9.3" },
          body: JSON.stringify({ text: "Hello", page: "/unknown-page" }),
        },
        {},
      );

      expect(res.statusCode).toBe(201);
      expect(JSON.parse(res.body).comment.suspectedAgent).toBeUndefined();
      const stored = JSON.parse(mockPutS3Object.mock.calls[0][1] as string);
      expect(stored.suspectedAgent).toBe(false);
    });

    test("fetches the sitemap only once across posts (cache)", async () => {
      const mk = (ip: string) => ({
        httpMethod: "POST",
        headers: { "x-forwarded-for": ip },
        body: JSON.stringify({ text: "Hello", page: "/blog/test" }),
      });
      await handle(mk("9.9.9.4"), {});
      await handle(mk("9.9.9.5"), {});

      expect(fetchCallsTo("sitemap.xml")).toHaveLength(1);
    });

    test("sitemap fetch carries an abort signal (timeout)", async () => {
      await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "9.9.9.6" },
          body: JSON.stringify({ text: "Hello", page: "/blog/test" }),
        },
        {},
      );

      const sitemapCalls = fetchCallsTo("sitemap.xml");
      expect(sitemapCalls).toHaveLength(1);
      expect(sitemapCalls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    });
  });

  // ===== AGENT META =====

  describe("agentMeta on suspected agents", () => {
    test("stores capped agentMeta on flagged comments, omits it on normal ones", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: {
            "x-forwarded-for": "8.8.8.8",
            "user-agent": "BotUA/1.0",
            "x-custom": "abc",
            cookie: "session=xyz",
          },
          body: JSON.stringify({ text: "hi", page: "/blog/test", website: "http://spam.example" }),
        },
        {},
      );

      // The response must not expose the detection or the metadata…
      const comment = JSON.parse(res.body).comment;
      expect(comment.suspectedAgent).toBeUndefined();
      expect(comment.agentMeta).toBeUndefined();
      // …but the stored object carries the full capped agentMeta.
      const stored = JSON.parse(mockPutS3Object.mock.calls[0][1] as string);
      expect(stored.suspectedAgent).toBe(true);
      expect(stored.agentMeta).toBeDefined();
      expect(stored.agentMeta.ip).toBe("8.8.8.8");
      expect(stored.agentMeta.userAgent).toBe("BotUA/1.0");
      expect(stored.agentMeta.headers["x-custom"]).toBe("abc");
      expect(stored.agentMeta.headers["cookie"]).toBeUndefined();
      expect(stored.agentMeta.honeypot).toBe("http://spam.example");
      expect(stored.agentMeta.bytes).toBeGreaterThan(0);
      expect(JSON.stringify(stored.agentMeta).length).toBeLessThanOrEqual(1024);
    });

    test("captures capitalized request headers (HTTP header names are case-insensitive)", async () => {
      await handle(
        {
          httpMethod: "POST",
          headers: {
            "X-Forwarded-For": "203.0.113.21",
            "User-Agent": "BotUA/1.0",
            "X-Envoy-External-Address": "64.118.143.19",
          },
          body: JSON.stringify({ text: "hi", page: "/blog/test", website: "http://spam.example" }),
        },
        {},
      );

      const stored = JSON.parse(mockPutS3Object.mock.calls[0][1] as string);
      // agentMeta.ip is the unspoofable gateway address, not the injected XFF entry
      expect(stored.agentMeta.ip).toBe("64.118.143.19");
      expect(stored.agentMeta.userAgent).toBe("BotUA/1.0");
      expect(stored.agentMeta.headers["x-forwarded-for"]).toBe("203.0.113.21");
      expect(stored.agentMeta.headers["x-envoy-external-address"]).toBe("64.118.143.19");
    });

    test("agentMeta.ip falls back to the first XFF entry without an envoy address", async () => {
      await handle(
        {
          httpMethod: "POST",
          headers: { "X-Forwarded-For": "198.51.100.77, 64.118.143.19, 100.96.4.183" },
          body: JSON.stringify({ text: "hi", page: "/blog/test", website: "http://spam.example" }),
        },
        {},
      );

      const stored = JSON.parse(mockPutS3Object.mock.calls[0][1] as string);
      expect(stored.agentMeta.ip).toBe("198.51.100.77");
    });

    test("normal comments carry no agentMeta", async () => {
      const res = await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "8.8.8.9", "user-agent": "Human/1.0" },
          body: JSON.stringify({ text: "hi", page: "/blog/test" }),
        },
        {},
      );

      expect(JSON.parse(res.body).comment.agentMeta).toBeUndefined();
      const stored = JSON.parse(mockPutS3Object.mock.calls[0][1] as string);
      expect(stored.agentMeta).toBeUndefined();
    });

    test("caps a huge x-forwarded-for in the stored agentMeta", async () => {
      await handle(
        {
          httpMethod: "POST",
          headers: { "x-forwarded-for": "1.2.3.4, ".repeat(200) },
          body: JSON.stringify({ text: "hi", page: "/blog/test", website: "http://spam.example" }),
        },
        {},
      );

      const stored = JSON.parse(mockPutS3Object.mock.calls[0][1] as string);
      expect(stored.agentMeta.ip.length).toBeLessThanOrEqual(500);
      expect(JSON.stringify(stored.agentMeta).length).toBeLessThanOrEqual(1024);
    });

    test("logs the full header set for suspected agents", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await handle(
          {
            httpMethod: "POST",
            headers: { "x-forwarded-for": "8.8.8.10", cookie: "session=xyz" },
            body: JSON.stringify({ text: "hi", page: "/blog/test", website: "http://spam.example" }),
          },
          {},
        );

        expect(warn).toHaveBeenCalled();
        const logged = JSON.parse(warn.mock.calls[0][0] as string);
        expect(logged.msg).toBe("suspected-agent");
        expect(logged.headers.cookie).toBe("session=xyz");
        expect(logged.headers["x-forwarded-for"]).toBe("8.8.8.10");
      } finally {
        warn.mockRestore();
      }
    });
  });

  // ===== WRITE-SIDE CAP =====

  describe("write-side cap for agent comments", () => {
    const flaggedEvent = (ip: string) => ({
      httpMethod: "POST",
      headers: { "x-forwarded-for": ip },
      body: JSON.stringify({ text: "spam", page: "/blog/test", website: "http://spam.example" }),
    });

    test("stores flagged comments under an agent- marked key", async () => {
      await handle(flaggedEvent("7.7.7.1"), {});
      expect(mockPutS3Object).toHaveBeenCalled();
      const [key] = mockPutS3Object.mock.calls[0] as [string, string, any];
      expect(key).toContain("/agent-");
    });

    test("acknowledges 201 but stops storing beyond 100 agent comments per page", async () => {
      mockListObjects.mockResolvedValue(
        Array.from(
          { length: 100 },
          (_, i) => `comments/abc/agent-2026-01-${String(i).padStart(3, "0")}T00:00:00.000Z-id.json`,
        ),
      );

      const res = await handle(flaggedEvent("7.7.7.2"), {});

      expect(res.statusCode).toBe(201);
      expect(mockPutS3Object).not.toHaveBeenCalled();
      expect(fetchCallsTo("transactional-email")).toHaveLength(0);
    });

    test("stores the 100th agent comment", async () => {
      mockListObjects.mockResolvedValue(
        Array.from(
          { length: 99 },
          (_, i) => `comments/abc/agent-2026-01-${String(i).padStart(3, "0")}T00:00:00.000Z-id.json`,
        ),
      );

      const res = await handle(flaggedEvent("7.7.7.3"), {});

      expect(res.statusCode).toBe(201);
      expect(mockPutS3Object).toHaveBeenCalled();
    });
  });
});
