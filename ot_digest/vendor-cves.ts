/**
 * Deterministic CVE seed for a vendor deep-dive: the NVD API's full CVE list for a vendor
 * since 2019, compacted to `{id, published, severity, summary}` — the exhaustive backbone the
 * agent then verifies/enriches (keywordSearch recall is imperfect; the agent's web search
 * fills the gaps). NVD is public, so this runs with a plain fetch — no x402, no spend.
 *
 *   npx tsx scripts/vendor-cves.mts Sungrow     # prints the compact JSON list
 */
export interface VendorCve {
  id: string;
  published: string; // YYYY-MM-DD
  severity: string;
  summary: string;
}

const NVD = "https://services.nvd.nist.gov/rest/json/cves/2.0";
const SINCE = "2019-01-01T00:00:00.000";

export async function fetchVendorCves(vendor: string, fetchImpl: typeof fetch = fetch): Promise<VendorCve[]> {
  const out: VendorCve[] = [];
  const pageSize = 2000; // NVD max
  let startIndex = 0;
  for (;;) {
    // No pubStartDate/pubEndDate params: combined with keywordSearch they 404 this API
    // version — so fetch the vendor's whole keyword result set and filter by published date
    // client-side (SINCE) instead.
    const url =
      `${NVD}?keywordSearch=${encodeURIComponent(vendor)}` + `&resultsPerPage=${pageSize}&startIndex=${startIndex}`;
    const res = await fetchImpl(url, { headers: { "User-Agent": "ot-digest-deepdive-seed" } });
    if (!res.ok) {
      throw new Error(`NVD ${res.status} for ${url.slice(0, 120)}`);
    }
    const body = (await res.json()) as {
      totalResults: number;
      vulnerabilities: {
        cve: {
          id: string;
          published: string;
          descriptions?: { lang: string; value: string }[];
          metrics?: Record<string, { cvssData?: { baseSeverity?: string } }[]>;
        };
      }[];
    };
    for (const v of body.vulnerabilities) {
      const cve = v.cve;
      if (cve.published.slice(0, 10) < SINCE.slice(0, 10)) {
        continue; // client-side date filter
      }
      const summary = cve.descriptions?.find((d) => d.lang === "en")?.value ?? "";
      const severity =
        Object.values(cve.metrics ?? {})
          .flat()
          .map((m) => m.cvssData?.baseSeverity)
          .find((s) => typeof s === "string") ?? "unknown";
      out.push({
        id: cve.id,
        published: cve.published.slice(0, 10),
        severity: String(severity).toLowerCase(),
        summary: summary.replace(/\s+/g, " ").slice(0, 200),
      });
    }
    startIndex += body.vulnerabilities.length;
    if (startIndex >= body.totalResults || body.vulnerabilities.length === 0) {
      break;
    }
  }
  return out.sort((a, b) => a.published.localeCompare(b.published));
}

/** One compact line per CVE for the deep-dive task message. */
export function renderCandidates(cves: VendorCve[]): string {
  return cves.length > 0 ? cves.map((c) => `${c.id} (${c.published}, ${c.severity}): ${c.summary}`).join("\n") : "none";
}
