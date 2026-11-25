/**
 * NVD API 2.0 source: pure fetch/parse/verify functions, no framework, directly
 * unit-testable with a stubbed fetch. Same fetch/parse split as the bundestakt
 * tool in website/tools/bundestakt.ts.
 *
 * Known limitation: `keywordSearch` is full-text over the CVE record, not a
 * vendor-field search — a vendor name mentioned anywhere (including in an
 * unrelated CVE's references) matches. v0 accepts the noise; the digest is a
 * review surface, not a classifier.
 */
import type { Cvss } from "./store.js";

export const NVD_API_URL = "https://services.nvd.nist.gov/rest/json/cves/2.0";
const RESULTS_PER_PAGE = 2000; // NVD hard cap per page

// Watchlist, deliberately small. Changes go through a normal PR to this file.
export const WATCHED_VENDORS = [
  "APsystems",
  "Sungrow",
  "Deye",
  "Solarman",
  "SMA",
  "Growatt",
  "Fronius",
  "GoodWe",
  "Hoymiles",
  "Enphase",
] as const;

// Minimal structural types over the NVD JSON — only the fields we project.
interface NvdMetricV3 {
  cvssData?: { baseScore?: number; baseSeverity?: string };
}
interface NvdMetricV2 {
  cvssData?: { baseScore?: number };
  baseSeverity?: string;
}
interface NvdCve {
  id?: string;
  published?: string;
  descriptions?: { lang: string; value: string }[];
  references?: { url: string }[];
  metrics?: {
    cvssMetricV31?: NvdMetricV3[];
    cvssMetricV30?: NvdMetricV3[];
    cvssMetricV2?: NvdMetricV2[];
  };
}
export interface NvdResponse {
  totalResults?: number;
  vulnerabilities?: { cve?: NvdCve }[];
}

/** A Finding without the pipeline-set fields (source/firstSeen/kev). */
export interface ParsedFinding {
  id: string;
  title: string;
  vendor: string;
  published: string;
  cvss: Cvss | null;
  references: string[];
}

export interface NvdFetchOpts {
  apiKey?: string;
  sinceISO: string;
  nowISO: string;
  fetchImpl?: typeof fetch;
}

export async function fetchNvd(vendor: string, opts: NvdFetchOpts): Promise<NvdResponse> {
  const url = new URL(NVD_API_URL);
  url.searchParams.set("keywordSearch", vendor);
  // NVD caps the pubStartDate/pubEndDate span at 120 days; the caller's window
  // must stay within it.
  url.searchParams.set("pubStartDate", opts.sinceISO);
  url.searchParams.set("pubEndDate", opts.nowISO);
  url.searchParams.set("resultsPerPage", String(RESULTS_PER_PAGE));
  const headers: Record<string, string> = {};
  if (opts.apiKey) {
    headers["apiKey"] = opts.apiKey;
  }
  const fetchFn = opts.fetchImpl ?? fetch;
  const res = await fetchFn(url, { headers });
  if (!res.ok) {
    throw new Error(`NVD ${res.status} for ${vendor}`);
  }
  return (await res.json()) as NvdResponse;
}

function parseCvss(cve: NvdCve): Cvss | null {
  const v31 = cve.metrics?.cvssMetricV31?.[0]?.cvssData;
  if (v31?.baseScore !== undefined) {
    return { score: v31.baseScore, severity: (v31.baseSeverity ?? "unknown").toUpperCase() };
  }
  const v30 = cve.metrics?.cvssMetricV30?.[0]?.cvssData;
  if (v30?.baseScore !== undefined) {
    return { score: v30.baseScore, severity: (v30.baseSeverity ?? "unknown").toUpperCase() };
  }
  const v2 = cve.metrics?.cvssMetricV2?.[0];
  if (v2?.cvssData?.baseScore !== undefined) {
    return {
      score: v2.cvssData.baseScore,
      severity: (v2.baseSeverity ?? "unknown").toUpperCase(),
    };
  }
  return null;
}

export function parseNvd(raw: NvdResponse, vendor: string): ParsedFinding[] {
  const out: ParsedFinding[] = [];
  for (const item of raw.vulnerabilities ?? []) {
    const cve = item?.cve;
    if (!cve?.id) {
      continue;
    }
    const desc = cve.descriptions?.find((d) => d.lang === "en")?.value ?? "";
    const firstSentence = desc.split(". ")[0] ?? "";
    out.push({
      id: cve.id,
      title: firstSentence.length > 0 ? firstSentence : cve.id,
      vendor,
      published: cve.published ?? "",
      cvss: parseCvss(cve),
      references: (cve.references ?? []).slice(0, 3).map((r) => r.url),
    });
  }
  return out;
}

/**
 * Merge-time self-check: every projected field must be backed verbatim by the
 * raw response. What cannot be backed is discarded by the caller, never
 * repaired. Only checks that can actually fail are here — the title is a
 * prefix of the EN description by construction, so checking it would be
 * tautological and is deliberately omitted.
 */
export function verifyAgainstRaw(
  f: Pick<ParsedFinding, "id" | "published" | "references">,
  raw: NvdResponse,
): string[] {
  const cve = raw.vulnerabilities?.find((v) => v?.cve?.id === f.id)?.cve;
  if (!cve) {
    return ["id not present in raw response"];
  }
  const reasons: string[] = [];
  if (f.published !== (cve.published ?? "")) {
    reasons.push("published differs from source");
  }
  const rawRefs = new Set((cve.references ?? []).map((r) => r.url));
  for (const u of f.references) {
    if (!rawRefs.has(u)) {
      reasons.push(`reference not in source: ${u}`);
    }
  }
  return reasons;
}
