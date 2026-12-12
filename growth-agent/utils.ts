/** Shared utilities for the growth agent. */

/** Canonicalize a URL: lowercase scheme/host, trailing slash on non-root paths, strip
 *  query/fragment (port of the Python `normalize_url`). */
export function normalizeUrl(url: string): string {
  const trimmed = url.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return trimmed;
  }
  let path = parsed.pathname || "/";
  if (path !== "/" && !path.endsWith("/")) {
    path = `${path}/`;
  }
  return `${parsed.protocol.toLowerCase()}//${parsed.hostname.toLowerCase()}${path}`;
}

/** Parses a stored ISO datetime; naive strings (no offset) are read as UTC, matching the
 *  Python side's `replace(tzinfo=timezone.utc)` normalization. */
export function toDate(iso: string): Date {
  const hasOffset = /([zZ]|[+-]\d{2}:?\d{2})$/.test(iso);
  const d = new Date(hasOffset ? iso : `${iso}Z`);
  return d;
}

/** `YYYYMMDDHHMMSS` in UTC — the draft-id timestamp format of the Python `_make_draft_id`. */
export function utcStamp(date: Date): string {
  const p = (n: number, len = 2) => String(n).padStart(len, "0");
  return (
    `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}` +
    `${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`
  );
}

/** The day key used for `logs/<day>.json`. */
export function dayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}
