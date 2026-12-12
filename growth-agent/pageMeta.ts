/**
 * Fetches page metadata (title, description) from HTML meta tags — for the blog pages the
 * agent plans to promote.
 *
 * SSRF guard (closes the accepted risk formerly noted in SECURITY.md for the Python
 * `fetch_pages_meta`): every fetched URL must be https and same-origin — host `fretchen.eu`
 * or `www.fretchen.eu`. The registry URLs come from the site's own sitemap, so this is
 * defense-in-depth, but a compromised registry can no longer redirect the agent's outbound
 * fetches to e.g. a cloud metadata endpoint.
 */
import { normalizeUrl } from "./utils.js";
import type { PageMeta } from "./models.js";

export type FetchFn = typeof fetch;

const ALLOWED_HOSTS = new Set(["fretchen.eu", "www.fretchen.eu"]);

/** Parses `url` and throws unless it is an https URL on the allowed same-origin hosts. */
export function assertAllowedPageUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`pageMeta: not a valid URL: ${url.slice(0, 120)}`);
  }
  if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(`pageMeta: refusing non-same-origin URL (${parsed.protocol}//${parsed.hostname})`);
  }
  return parsed;
}

const TITLE_RE = /<title[^>]*>([^<]+)<\/title>/i;
const DESCRIPTION_RE = /<meta\s+name=["']description["']\s+content=["']([^"']*)["']/i;
const OG_DESCRIPTION_RE = /<meta\s+property=["']og:description["']\s+content=["']([^"']*)["']/i;

/** Fetches one page and extracts title + meta description. Returns null on fetch error or
 *  when the URL is not allowlisted (logged, never fetched). */
export async function fetchPageMeta(url: string, fetchFn: FetchFn = fetch): Promise<PageMeta | null> {
  try {
    assertAllowedPageUrl(url);
  } catch (err) {
    console.warn(String((err as Error).message));
    return null;
  }
  let res: Response;
  try {
    res = await fetchFn(url, { redirect: "follow" });
    if (!res.ok) {
      return null;
    }
  } catch {
    return null;
  }
  const html = await res.text();
  const titleMatch = TITLE_RE.exec(html);
  const title = titleMatch ? titleMatch[1].trim() : "";
  const descMatch = DESCRIPTION_RE.exec(html) ?? OG_DESCRIPTION_RE.exec(html);
  const description = descMatch ? descMatch[1].trim() : null;
  return { url: normalizeUrl(url), title, description: description || null };
}

/** Fetches metadata for multiple pages, sequentially. Only successful fetches are included. */
export async function fetchPagesMeta(urls: string[], fetchFn: FetchFn = fetch): Promise<Record<string, PageMeta>> {
  const results: Record<string, PageMeta> = {};
  for (const url of urls) {
    const meta = await fetchPageMeta(url, fetchFn);
    if (meta) {
      results[meta.url] = meta;
    }
  }
  return results;
}
