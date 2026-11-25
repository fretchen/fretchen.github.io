/**
 * CISA Known Exploited Vulnerabilities catalog: one static JSON, fetched once
 * per digest run. The `kev` flag on a finding is the highest-signal field in
 * the store — exploited in the wild beats merely published.
 */
export const KEV_CATALOG_URL = "https://www.cisa.gov/sites/default/files/feeds/known_exploited_vulnerabilities.json";

interface KevCatalog {
  vulnerabilities?: { cveID?: string }[];
}

export async function fetchKevIds(fetchImpl: typeof fetch = fetch): Promise<Set<string>> {
  const res = await fetchImpl(KEV_CATALOG_URL);
  if (!res.ok) {
    throw new Error(`KEV catalog ${res.status}`);
  }
  const catalog = (await res.json()) as KevCatalog;
  return new Set(
    (catalog.vulnerabilities ?? [])
      .map((v) => v.cveID)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );
}
