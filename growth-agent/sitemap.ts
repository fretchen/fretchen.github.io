/**
 * The site's sitemap — the registry of promotable pages. The sitemap is generated at build
 * time from the site's own static output (`website/utils/generateSitemap.ts`), every URL
 * same-origin by construction, so fetching it directly (no payment) is safe.
 */
import { normalizeUrl } from "./utils.js";

export type FetchFn = typeof fetch;

export const SITEMAP_URL = "https://www.fretchen.eu/sitemap.xml";

const LOC_RE = /<loc>\s*([^<]+?)\s*<\/loc>/g;

/** Fetches the sitemap and returns the normalized, deduped page URLs. */
export async function fetchSitemapUrls(fetchFn: FetchFn = fetch, sitemapUrl = SITEMAP_URL): Promise<string[]> {
  const res = await fetchFn(sitemapUrl);
  if (!res.ok) {
    throw new Error(`sitemap fetch failed: HTTP ${res.status}`);
  }
  const xml = await res.text();
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const match of xml.matchAll(LOC_RE)) {
    const url = normalizeUrl(match[1]);
    if (url && !seen.has(url)) {
      seen.add(url);
      urls.push(url);
    }
  }
  return urls;
}
