/**
 * Sitemap allowlist for `POST /hit`: a page not listed in the official sitemap does
 * not exist, so a hit for any other path comes from a bot probing the counter API
 * directly (the 2026-12-08 scan recorded SQLi/traversal payloads as paths).
 *
 * The loader mirrors comment_service's sitemap canary (`comments.ts`), with one
 * deliberate difference: a **shorter success TTL** — there the list only labels
 * comments, here it blocks hits, so a just-published page must not stay blocked for
 * an hour after a deploy.
 *
 * **Fail open, deliberately.** If the sitemap cannot be fetched, `null` is returned
 * and every hit is accepted: a sitemap/CDN outage must never silently zero the
 * pageview counter. The trade-off is that the block pauses during the outage.
 */
const SITEMAP_URL = "https://www.fretchen.eu/sitemap.xml";
/** Success cache TTL — bounds how long a just-published page can be blocked. */
const SITEMAP_TTL_MS = 5 * 60 * 1000;
/** Failure cache TTL — retry soon, but don't hammer a struggling origin on every hit. */
const SITEMAP_FAILURE_TTL_MS = 60 * 1000;
const SITEMAP_FETCH_TIMEOUT_MS = 5_000;

// In-memory cache (resets on cold start — the first hit after a cold start pays one
// sitemap fetch, same trade-off as comment_service's canary).
let sitemapCache: { pages: Set<string> | null; fetchedAt: number } | null = null;

/** Test hook: resets the in-memory cache, as a cold start would. */
export function clearSitemapCacheForTesting(): void {
  sitemapCache = null;
}

/** Strips trailing slashes so `/blog/0` and `/blog/0/` compare equal; root stays `/`. */
export function normalizePath(p: string): string {
  const stripped = p.replace(/\/+$/, "");
  return stripped === "" ? "/" : stripped;
}

/**
 * The set of normalized sitemap paths, or `null` when the sitemap could not be
 * fetched (fail-open: `null` means "no list", and the caller accepts everything).
 */
export async function loadSitemapPages(): Promise<Set<string> | null> {
  const now = Date.now();
  if (sitemapCache) {
    const ttl = sitemapCache.pages ? SITEMAP_TTL_MS : SITEMAP_FAILURE_TTL_MS;
    if (now - sitemapCache.fetchedAt < ttl) {
      return sitemapCache.pages;
    }
  }
  try {
    const res = await fetch(SITEMAP_URL, { signal: AbortSignal.timeout(SITEMAP_FETCH_TIMEOUT_MS) });
    if (!res.ok) {
      throw new Error(`sitemap fetch returned ${res.status}`);
    }
    const xml = await res.text();
    const pages = new Set<string>();
    for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) {
      try {
        pages.add(normalizePath(new URL(m[1]).pathname));
      } catch {
        // skip malformed <loc> entries
      }
    }
    sitemapCache = { pages, fetchedAt: now };
    return pages;
  } catch (err) {
    // Fail open: an outage must not flag every human hit as a probe.
    console.warn("Sitemap fetch failed, allowlist fail-open:", err);
    sitemapCache = { pages: null, fetchedAt: now };
    return null;
  }
}
