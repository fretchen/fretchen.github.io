import { describe, it, expect } from "vitest";
import { NVD_API_URL, fetchNvd, parseNvd, verifyAgainstRaw, type NvdResponse } from "../nvd.js";

const CVE_FULL = {
  cve: {
    id: "CVE-2026-1001",
    published: "2026-09-01T10:00:00.000Z",
    descriptions: [
      { lang: "de", value: "Deutsche Beschreibung." },
      { lang: "en", value: "First sentence here. Second sentence follows." },
    ],
    references: [
      { url: "https://example.com/a" },
      { url: "https://example.com/b" },
      { url: "https://example.com/c" },
      { url: "https://example.com/d" },
    ],
    metrics: {
      cvssMetricV31: [{ cvssData: { baseScore: 9.8, baseSeverity: "critical" } }],
      cvssMetricV30: [{ cvssData: { baseScore: 9.1, baseSeverity: "critical" } }],
    },
  },
};

const CVE_V2_ONLY = {
  cve: {
    id: "CVE-2026-1002",
    published: "2026-09-02T00:00:00.000Z",
    descriptions: [{ lang: "en", value: "Legacy flaw." }],
    references: [],
    metrics: {
      cvssMetricV2: [{ cvssData: { baseScore: 7.5 }, baseSeverity: "high" }],
    },
  },
};

const CVE_NO_METRICS = {
  cve: {
    id: "CVE-2026-1003",
    descriptions: [{ lang: "en", value: "No metrics at all" }],
  },
};

const CVE_NO_ID = { cve: { published: "2026-09-03T00:00:00.000Z" } };

const FIXTURE: NvdResponse = {
  totalResults: 4,
  vulnerabilities: [CVE_FULL, CVE_V2_ONLY, CVE_NO_METRICS, CVE_NO_ID],
};

describe("fetchNvd", () => {
  it("builds the API 2.0 URL with the 120-day-capable window and resultsPerPage", async () => {
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    const fetchImpl = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
      seenUrl = String(input);
      seenHeaders = init?.headers ?? {};
      return new Response(JSON.stringify(FIXTURE), { status: 200 });
    }) as typeof fetch;

    const raw = await fetchNvd("Sungrow", {
      apiKey: "secret-key",
      sinceISO: "2026-05-18T00:00:00.000Z",
      nowISO: "2026-09-15T08:00:00.000Z",
      fetchImpl,
    });

    const url = new URL(seenUrl);
    expect(url.origin + url.pathname).toBe(NVD_API_URL);
    expect(url.searchParams.get("keywordSearch")).toBe("Sungrow");
    expect(url.searchParams.get("pubStartDate")).toBe("2026-05-18T00:00:00.000Z");
    expect(url.searchParams.get("pubEndDate")).toBe("2026-09-15T08:00:00.000Z");
    expect(url.searchParams.get("resultsPerPage")).toBe("2000");
    expect(seenHeaders["apiKey"]).toBe("secret-key");
    expect(raw.totalResults).toBe(4);
  });

  it("omits the apiKey header when no key is set", async () => {
    let seenHeaders: Record<string, string> = {};
    const fetchImpl = (async (_input: unknown, init?: { headers?: Record<string, string> }) => {
      seenHeaders = init?.headers ?? {};
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    await fetchNvd("SMA", { sinceISO: "2026-05-18T00:00:00.000Z", nowISO: "2026-09-15T08:00:00.000Z", fetchImpl });
    expect(seenHeaders["apiKey"]).toBeUndefined();
  });

  it("throws on a non-ok response", async () => {
    const fetchImpl = (async () => new Response("rate limited", { status: 429 })) as typeof fetch;
    await expect(
      fetchNvd("Deye", { sinceISO: "2026-05-18T00:00:00.000Z", nowISO: "2026-09-15T08:00:00.000Z", fetchImpl }),
    ).rejects.toThrow("NVD 429 for Deye");
  });
});

describe("parseNvd", () => {
  it("projects only the fields the store needs and skips entries without an id", () => {
    const parsed = parseNvd(FIXTURE, "Sungrow");
    expect(parsed.map((p) => p.id)).toEqual(["CVE-2026-1001", "CVE-2026-1002", "CVE-2026-1003"]);

    const full = parsed[0]!;
    expect(full.title).toBe("First sentence here"); // first sentence of the EN description
    expect(full.vendor).toBe("Sungrow");
    expect(full.published).toBe("2026-09-01T10:00:00.000Z");
    expect(full.references).toEqual(["https://example.com/a", "https://example.com/b", "https://example.com/c"]); // capped at 3
  });

  it("prefers CVSS v3.1 over v3.0 over v2, and null when absent", () => {
    const parsed = parseNvd(FIXTURE, "Sungrow");
    expect(parsed[0]!.cvss).toEqual({ score: 9.8, severity: "CRITICAL" });
    expect(parsed[1]!.cvss).toEqual({ score: 7.5, severity: "HIGH" });
    expect(parsed[2]!.cvss).toBeNull();
  });

  it("falls back to the id as title when there is no EN description", () => {
    const parsed = parseNvd({ vulnerabilities: [CVE_NO_METRICS] }, "SMA");
    expect(parsed[0]!.title).toBe("No metrics at all");
    const noDesc = parseNvd({ vulnerabilities: [{ cve: { id: "CVE-2026-1009" } }] }, "SMA");
    expect(noDesc[0]!.title).toBe("CVE-2026-1009");
  });
});

describe("verifyAgainstRaw", () => {
  it("accepts a faithful projection", () => {
    const [p] = parseNvd(FIXTURE, "Sungrow");
    expect(verifyAgainstRaw(p!, FIXTURE)).toEqual([]);
  });

  it("rejects an id missing from the raw response", () => {
    expect(verifyAgainstRaw({ id: "CVE-9999-0000", published: "", references: [] }, FIXTURE)).toEqual([
      "id not present in raw response",
    ]);
  });

  it("rejects a diverging published date or a reference not in the source", () => {
    const [p] = parseNvd(FIXTURE, "Sungrow");
    const reasons = verifyAgainstRaw(
      { id: p!.id, published: "1970-01-01T00:00:00.000Z", references: ["https://evil.example/x"] },
      FIXTURE,
    );
    expect(reasons).toContain("published differs from source");
    expect(reasons).toContain("reference not in source: https://evil.example/x");
  });
});
