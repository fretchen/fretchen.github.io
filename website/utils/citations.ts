/**
 * Citation parsing for agent-written narratives (digests, dossiers). The agent's prompt
 * contract says every factual claim cites its finding inline: advisory IDs in square
 * brackets (`[CVE-2025-0731]`, batches `[CVE-2024-50690, CVE-2024-50692]`) or, for
 * findings without an advisory ID, a markdown link to the finding's permalink
 * (`[Bank of Ghana statement](https://…)`). This module turns that text into segments the
 * renderer can map to entities; unknown tokens stay plain text (old artifacts without
 * citations render unchanged).
 *
 * The advisory-id vocabulary is MIRRORED from ot_digest/store.ts (ADVISORY_ID) and the URL
 * key semantics from its normalizeUrlKey — website/utils/urlUtils.ts normalizePageUrl has
 * the same semantics (lowercase host via URL, no query/fragment, trailing slash). Keep all
 * three in sync; no cross-package import by design.
 */
import { normalizePageUrl } from "./urlUtils";

/** Advisory-id families, mirrored from ot_digest/store.ts — keep in sync. */
export const ADVISORY_ID =
  /\b(CVE-\d{4}-\d{4,}|VDE-\d{4}-\d+|ICSA-\d{2}-\d{3}-\d{2}|DIVD-\d{4}-\d+|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|CIAD-\d{4}-\d+)\b/gi;

/** An entity citations can point at: advisory ids and/or a permalink url. */
export interface CitableEntity {
  cveIds?: string[];
  url: string;
}

/** One narrative chunk: plain text, a citation (always resolved to an entity, `n` = 1-based
 *  citation ordinal for the sup variant), or an external link. */
export type CitationSegment<T> =
  | { type: "text"; text: string }
  | { type: "cite"; id: string; label: string; url: string | null; entity: T; n: number }
  | { type: "link"; text: string; url: string };

/**
 * The lookup map: every advisory id (uppercase) and every normalized url points at its entity.
 * Build from the FULL catalog (not a window-filtered view) so dossier narratives may cite
 * any stored finding.
 */
export function buildCitationIndex<T extends CitableEntity>(items: T[]): Map<string, T> {
  const index = new Map<string, T>();
  for (const item of items) {
    for (const id of item.cveIds ?? []) {
      index.set(id.toUpperCase(), item);
    }
    if (item.url) {
      index.set(normalizePageUrl(item.url), item);
    }
  }
  return index;
}

// [label](url) markdown link, or a bracketed token [ … ] (id list or plain text).
const TOKEN = /\[([^\]\n]{1,120})\]\(([^)\s]{1,2048})\)|\[([^\]\n]{1,120})\]/g;

/**
 * Split a narrative into text / citation / external-link segments. A bracket token is a
 * citation when it is (a comma-separated list of) advisory id(s) with at least one known to
 * the index; a markdown link is a citation when its normalized url is in the index,
 * otherwise an external link.
 */
export function splitCitations<T>(text: string, index: Map<string, T>): CitationSegment<T>[] {
  const segments: CitationSegment<T>[] = [];
  let last = 0;
  let n = 0;
  for (const match of text.matchAll(TOKEN)) {
    const at = match.index;
    if (at > last) {
      segments.push({ type: "text", text: text.slice(last, at) });
    }
    const label = match[1] ?? match[3] ?? "";
    const url = match[2];
    if (url !== undefined) {
      // markdown link form [label](url)
      const entity = index.get(normalizePageUrl(url));
      if (entity) {
        n += 1;
        segments.push({ type: "cite", id: label, label, url, entity, n });
      } else {
        segments.push({ type: "link", text: label, url });
      }
    } else {
      // bracketed token: a citation when it holds advisory ids known to the index
      const ids = [...label.matchAll(new RegExp(ADVISORY_ID.source, "gi"))].map((m) => m[1].toUpperCase());
      const entity = ids.map((id) => index.get(id)).find((e) => e !== undefined);
      if (ids.length > 0 && entity) {
        n += 1;
        segments.push({ type: "cite", id: ids.join(", "), label, url: null, entity, n });
      } else {
        segments.push({ type: "text", text: match[0] });
      }
    }
    last = at + match[0].length;
  }
  if (last < text.length) {
    segments.push({ type: "text", text: text.slice(last) });
  }
  return segments;
}
