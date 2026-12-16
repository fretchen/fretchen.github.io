/**
 * Citation parsing for agent-written narratives (digests, dossiers). The agent's prompt
 * contract says every factual claim cites its finding inline: advisory IDs in square
 * brackets (`[CVE-2025-0731]`, batches `[CVE-2024-50690, CVE-2024-50692]`) or, for
 * findings without an advisory ID, a markdown link to the finding's permalink
 * (`[Bank of Ghana statement](https://…)`). This module turns that text into segments the
 * renderer can map to entities; unknown tokens stay plain text (old artifacts without
 * citations render unchanged).
 *
 * The advisory-id vocabulary and the URL key semantics are MIRRORED from
 * ot_digest/store.ts (ADVISORY_ID, normalizeUrlKey) — keep in sync; no cross-package
 * import by design.
 */

/**
 * URL identity key, MIRRORED from ot_digest/store.ts normalizeUrlKey — keep in sync. Unlike
 * urlUtils.normalizePageUrl (analytics semantics: query dropped) this keeps the query minus
 * tracking params, because for many permalink schemes the query IS the identity
 * (cve.org/CVERecord?id=CVE-…, cert-in …?VLCODE=CIAD-…).
 */
export function normalizeUrlKey(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname === "/" || u.pathname.endsWith("/") ? u.pathname : u.pathname + "/";
    const params = [...u.searchParams.entries()].filter(([k]) => !/^(utm($|_.*)|fbclid|gclid)$/i.test(k)).sort();
    const query = params.length > 0 ? `?${params.map(([k, v]) => `${k}=${v}`).join("&")}` : "";
    return u.origin + path + query;
  } catch {
    return url;
  }
}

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
      index.set(normalizeUrlKey(item.url), item);
    }
  }
  return index;
}

// [label](url) markdown link, or a bracketed token [ … ] (id list or plain text).
const TOKEN = /\[([^\]\n]{1,120})\]\(([^)\s]{1,2048})\)|\[([^\]\n]{1,120})\]/g;

/** Advisory ids inside a bracket label, uppercase. */
const idsOf = (label: string): string[] =>
  [...label.matchAll(new RegExp(ADVISORY_ID.source, "gi"))].map((m) => m[1].toUpperCase());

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
      // markdown link form [label](url): resolve by url, or — when the label carries advisory
      // ids (the model often writes [CVE-…](cve.org?…)) — by those ids
      const entity =
        index.get(normalizeUrlKey(url)) ??
        idsOf(label)
          .map((id) => index.get(id))
          .find((e) => e !== undefined);
      if (entity) {
        n += 1;
        segments.push({ type: "cite", id: idsOf(label).join(", ") || label, label, url, entity, n });
      } else {
        segments.push({ type: "link", text: label, url });
      }
    } else {
      // bracketed token: a citation when it holds advisory ids known to the index
      const ids = idsOf(label);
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

export interface LinkifiedCitations<T> {
  /** The narrative with every resolvable citation rewritten as a `cite:<n>` markdown link. */
  md: string;
  /** cite key -> resolved citation (entity + original label/url). */
  cites: Map<string, { entity: T; label: string; url: string | null }>;
}

/** A bare advisory id in running text — not preceded by a word char, `/` or `=` so ids inside
 *  URLs (`…/detail/CVE-…`, `?id=CVE-…`) are not touched. */
const BARE_ID = new RegExp(`(?<![\\w/=])${ADVISORY_ID.source}`, "gi");

/**
 * Rewrite a narrative's citations as `cite:` links so the whole text can go through a
 * markdown renderer (ReactMarkdown) and still render as citation chips: `[CVE-2025-0731]` ->
 * `[CVE-2025-0731](cite:0)`, a resolvable `[label](url)` -> `[label](cite:1)`, AND bare ids in
 * prose (`…the record CVE-2018-7900 shows…` -> `…the record [CVE-2018-7900](cite:2) shows…`) when
 * the id is known to the index — models often name an id without brackets. Unknown tokens stay
 * untouched (plain text / ordinary markdown link). `supLabels` renders the link text as the
 * bare citation number for the sup variant.
 */
export function linkifyCitations<T>(text: string, index: Map<string, T>, supLabels = false): LinkifiedCitations<T> {
  const cites = new Map<string, { entity: T; label: string; url: string | null }>();
  let n = 0;
  const emitCite = (label: string, entity: T, url: string | null): string => {
    const key = `cite:${n}`;
    cites.set(key, { entity, label, url });
    n += 1;
    return `[${supLabels ? String(n) : label}](${key})`;
  };
  // bare ids only in the gaps BETWEEN [..](..)/[..] tokens, so nothing is linkified twice
  const linkifyBareIds = (gap: string): string =>
    gap.replace(BARE_ID, (id) => {
      const entity = index.get(id.toUpperCase());
      return entity ? emitCite(id.toUpperCase(), entity, null) : id;
    });
  const token = new RegExp(TOKEN.source, "g");
  let md = "";
  let last = 0;
  for (const match of text.matchAll(token)) {
    md += linkifyBareIds(text.slice(last, match.index));
    const [whole, label, url, bracket] = match;
    const lab = label ?? bracket ?? "";
    const ids = idsOf(lab);
    const entity =
      url !== undefined
        ? (index.get(normalizeUrlKey(url)) ?? ids.map((id) => index.get(id)).find((e) => e !== undefined))
        : ids.map((id) => index.get(id)).find((e) => e !== undefined);
    md += entity && (url !== undefined || ids.length > 0) ? emitCite(lab, entity, url ?? null) : whole;
    last = match.index + whole.length;
  }
  md += linkifyBareIds(text.slice(last));
  return { md, cites };
}
