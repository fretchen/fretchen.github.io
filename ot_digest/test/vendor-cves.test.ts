import { describe, it, expect } from "vitest";
import { CANDIDATES_MAX_CHARS, fetchVendorCves, renderCandidates, type VendorCve } from "../vendor-cves.js";

const cve = (id: string, published = "2025-01-01") => ({
  cve: {
    id,
    published: `${published}T00:00:00.000`,
    descriptions: [{ lang: "en", value: `flaw in ${id}` }],
    metrics: { CVSS: [{ cvssData: { baseSeverity: "HIGH" } }] },
  },
});

const nvdResponse = (query: string, vulns: unknown[], total?: number) =>
  new Response(
    JSON.stringify({
      totalResults: total ?? vulns.length,
      vulnerabilities: vulns,
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );

describe("fetchVendorCves", () => {
  it("uses the vendor phrase for noisy short names (SMA -> 'SMA Solar Technology' first)", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      if (url.includes("SMA%20Solar%20Technology")) {
        return nvdResponse("q", [cve("CVE-2025-1")]);
      }
      if (url.includes("SMA%20Solar")) {
        return nvdResponse("q", [cve("CVE-2025-2")]);
      }
      return nvdResponse("q", []);
    }) as typeof fetch;
    const out = await fetchVendorCves("SMA", fetchImpl);
    expect(urls[0]).toContain("SMA%20Solar%20Technology");
    expect(out.map((c) => c.id).sort()).toEqual(["CVE-2025-1", "CVE-2025-2"]);
  });

  it("dedupes across seed queries and falls back to the bare name for unknown vendors", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      if (url.includes("Ginlong")) {
        return nvdResponse("q", [cve("CVE-2025-1"), cve("CVE-2025-2")]);
      }
      if (url.includes("Solis")) {
        return nvdResponse("q", [cve("CVE-2025-2"), cve("CVE-2025-3")]);
      }
      return nvdResponse("q", [cve("CVE-2025-9")]);
    }) as typeof fetch;
    const out = await fetchVendorCves("Ginlong Solis", fetchImpl);
    expect(out.map((c) => c.id).sort()).toEqual(["CVE-2025-1", "CVE-2025-2", "CVE-2025-3"]);
    const plain = await fetchVendorCves("Fronius", fetchImpl);
    expect(urls.at(-1)).toContain("keywordSearch=Fronius");
    expect(plain.map((c) => c.id)).toEqual(["CVE-2025-9"]);
  });

  it("filters pre-2019 publications client-side", async () => {
    const fetchImpl = (async () =>
      nvdResponse("q", [cve("CVE-2018-1", "2018-05-01"), cve("CVE-2020-1", "2020-05-01")], 2)) as typeof fetch;
    const out = await fetchVendorCves("Huawei", fetchImpl);
    expect(out.map((c) => c.id)).toEqual(["CVE-2020-1"]);
  });
});

describe("renderCandidates", () => {
  it("caps the output at CANDIDATES_MAX_CHARS with a continuation note", () => {
    const many: VendorCve[] = Array.from({ length: 500 }, (_, i) => ({
      id: `CVE-2026-${String(i).padStart(5, "0")}`,
      published: "2026-01-01",
      severity: "critical",
      summary: "x".repeat(200),
    }));
    const out = renderCandidates(many);
    expect(out.length).toBeLessThanOrEqual(CANDIDATES_MAX_CHARS + 60); // note suffix
    expect(out).toContain("more (next rounds continue)");
    expect(renderCandidates([])).toBe("none");
  });
});
