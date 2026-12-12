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

/** Seed queries per vendor: a bare short name like "SMA" matches thousands of unrelated CVE
 *  descriptions (connectors, antennas, …) — 6156 hits vs 14 for the real phrase. Vendors not
 *  listed fall back to the bare name. */
const VENDOR_SEED_QUERIES: Record<string, string[]> = {
  sma: ["SMA Solar Technology", "SMA Solar"],
  "ginlong solis": ["Ginlong", "Solis"],
  solis: ["Ginlong", "Solis"],
  aiswei: ["Aiswei", "Solplanet"],
};

const seedQueries = (vendor: string): string[] => VENDOR_SEED_QUERIES[vendor.toLowerCase()] ?? [vendor];

export async function fetchVendorCves(vendor: string, fetchImpl: typeof fetch = fetch): Promise<VendorCve[]> {
  const seen = new Set<string>();
  const out: VendorCve[] = [];
  for (const query of seedQueries(vendor)) {
    await collectQuery(query);
  }
  return out.sort((a, b) => a.published.localeCompare(b.published));

  async function collectQuery(query: string): Promise<void> {
    const pageSize = 2000; // NVD max
    let startIndex = 0;
    for (;;) {
      // No pubStartDate/pubEndDate params: combined with keywordSearch they 404 this API
      // version — so fetch the vendor's whole keyword result set and filter by published date
      // client-side (SINCE) instead.
      const url =
        `${NVD}?keywordSearch=${encodeURIComponent(query)}` + `&resultsPerPage=${pageSize}&startIndex=${startIndex}`;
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
        if (seen.has(cve.id)) {
          continue; // dedupe across seed queries
        }
        seen.add(cve.id);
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
  }
}

/** Hard byte cap for the candidates block in the task message — the seller rejects
 *  conversations over ~196 KB, and a huge seed (a noisy vendor name can match thousands of
 *  CVEs) must never blow up the first LLM hop. */
export const CANDIDATES_MAX_CHARS = 16_000;

/** One compact line per CVE for the deep-dive task message, capped at CANDIDATES_MAX_CHARS. */
export function renderCandidates(cves: VendorCve[]): string {
  if (cves.length === 0) {
    return "none";
  }
  const lines: string[] = [];
  let chars = 0;
  for (const c of cves) {
    const line = `${c.id} (${c.published}, ${c.severity}): ${c.summary}`;
    if (chars + line.length > CANDIDATES_MAX_CHARS) {
      break;
    }
    lines.push(line);
    chars += line.length + 1;
  }
  const suffix = cves.length > lines.length ? `\n… ${cves.length - lines.length} more (next rounds continue)` : "";
  return lines.join("\n") + suffix;
}
