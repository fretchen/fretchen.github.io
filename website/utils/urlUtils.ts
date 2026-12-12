export function normalizePageUrl(raw: string): string {
  try {
    const { origin, pathname } = new URL(raw);
    const path = pathname === "/" ? pathname : pathname.endsWith("/") ? pathname : pathname + "/";
    return origin + path;
  } catch {
    return raw;
  }
}

/** Only web links render as anchors — a model-committed url (growth insights, drafts, digest
 *  citations) is output shaped by fetched web content (prompt injection), and a
 *  `javascript:`-style href would be stored XSS. */
export const isHttpUrl = (url: string): boolean => /^https?:\/\//.test(url);
