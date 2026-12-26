/**
 * Data model + storage for the digests.
 *
 * Three layers in the shared bucket (the KeyValueStore itself comes from
 * @fretchen/agent-kit — S3 in production, a local state/ dir when OT_STORAGE=file):
 *
 * - `ot/findings.json` (per digest prefix: `<id>/findings.json`) — the full cumulative
 *   store, overwritten every run. This is the object the website (and later llms.txt /
 *   an assistant tool) reads. Public-read by design.
 * - `<id>/digests/<runAt>.json` and `.md` — append-only, one object per run: the rendered
 *   digest and the machine-readable run artifact (status, stop reason, spend, narrative,
 *   findings, research notes). The audit trail of what each run did, and a readable digest
 *   link.
 * - `ot-internal/channels/` — the buyer's x402 channel context. Private by the ACL policy
 *   (no `acl` header, bucket default): it is client state, not a digest artifact.
 *
 * The store grows unboundedly by design — it is a catalog, nothing is deleted.
 */
import {
  channelKey as agentChannelKey,
  createStore,
  PRIVATE_PUT_OPTS,
  type KeyValueStore,
  type PutOpts,
  type RunStatus,
  type StopReason,
} from "@fretchen/agent-kit";
import type { Finding as NoteFinding } from "@fretchen/notes";

// Re-exported so the engine's call sites (digest.ts, dev.ts, scripts, tests) keep their
// imports: the storage primitives live in the agent kit now.
export { createStore, PRIVATE_PUT_OPTS };
export type { KeyValueStore, PutOpts, RunStatus, StopReason };

/** One finding as the digest agent reports it (strict-JSON final answer shape). */
export interface DigestFinding {
  title: string;
  /** The manufacturer, e.g. "Sungrow" — required by the prompt since schema v2; older stored
   *  findings lack it and readers fall back to deriving it from the title. */
  vendor?: string;
  /** The affected product/model, e.g. "EYE-SV600 data logger". */
  product?: string;
  /** The advisory ids this finding covers — the entity key that dedupes across canonical
   *  urls (NVD, CVE.org and a CSIRT's own page all permalink the same record). Any known
   *  advisory family (see ADVISORY_ID), not only CVEs. Stamped at ingest from title+url;
   *  a batch finding carries several. Absent for reports without advisory ids (those
   *  dedupe by normalized url). The field name is legacy — it holds any advisory id. */
  cveIds?: string[];
  /** Plain-language severity — the model's judgement as a word, never a CVSS number.
   *  Optional: findings from before the field existed don't have it. */
  severity?: "serious" | "moderate" | "minor";
  source: string;
  url: string;
  date: string; // YYYY-MM-DD of the publication
  /** The vulnerability class — a bounded enum per digest (the config's JSON contract fixes
   *  the values, e.g. identity/ota/cloud/local/exposure for the OT digest); the core keeps it
   *  a string so sector finding types can narrow it. */
  weakness: string;
  /** OWASP OT Top 10 2025 category (OT-1 … OT-10) — optional; findings stored before the field
   *  existed don't have it. Mirrors website/utils/otApi.ts OtFinding.otTop10. */
  otTop10?: string;
  fleetScenario: boolean | "unclear";
  /** Known active exploitation (CISA KEV / in-the-wild reports), not just a disclosure. */
  exploited?: "yes" | "no" | "unknown";
  summary: string;
  /** One plain-language sentence (no jargon) — what an attacker could do and who it affects.
   *  Optional: findings from before the field existed simply don't have it. */
  impact?: string;
  /** Set by the listing-URL gate (agent.ts) when the cited url is an index page. */
  urlIsListing?: boolean;
  /** Which report produced this finding: the periodic window digest ("window") or a manual
   *  vendor deep-dive ("deepdive"). Stamped by the digest config at ingest, never by the model;
   *  readers use it to keep the 14-day view clean while the catalog accumulates history. */
  scope?: "window" | "deepdive";
  /** ISO timestamp of the run that first added this url. Stamped on merge, never by the model. */
  firstSeen?: string;
}

export interface OtStore {
  updatedAt: string; // visible data stand, rendered by the reader
  findings: DigestFinding[];
}

/** The <id>/latest.json pointer: the newest run's summary plus the keys of its full artifacts. */
/** Sector advisory level for a digest run (risky-bits-atlas DATA-CONTRACT.md): the model's
 *  editorial judgement, travel-advisory vocabulary, its derivation in the narrative AND as
 *  the advisoryReason field. Optional — absent when the run emitted nothing valid; the UI
 *  hides the chip. */
export type AdvisoryLevel = "low" | "elevated" | "high" | "severe";

/** The bounded enum backing AdvisoryLevel — validated at ingest (digest.ts), never trusted. */
export const ADVISORY_LEVELS: AdvisoryLevel[] = ["low", "elevated", "high", "severe"];

export interface OtLatest {
  runAt: string;
  status: RunStatus;
  stoppedAt: StopReason;
  narrative: string;
  /** The run's sector advisory level — optional; absent when the final answer carried none. */
  advisoryLevel?: AdvisoryLevel;
  /** The level's derivation — ONE cited sentence (≤ ~300 chars, the same sentence as in the
   *  narrative; the UI renders it next to the advisory chip). Travels as a pair with
   * advisoryLevel: a reason without a level is dropped, and a renarrate without a level keeps
   * the previous pair (digest.ts enforces both). */
  advisoryReason?: string;
  /** The region-page lede (risky-bits-atlas DATA-CONTRACT.md): 2 plain sentences the region
   *  page renders instead of the full narrative — what happened this window + the dominant
   *  pattern, ≤ ~300 chars (warn-only at ingest, never sliced). Same window semantics as the
   *  narrative — a research run that emitted none omits it (the UI falls back to the
   *  narrative); a renarrate re-formulates the same window and keeps the previous summary
   *  when its answer carried none. */
  summary?: string;
  /** Artifact keys relative to the bucket root, e.g. "ot/digests/2026-12-03T10-27-09.002Z.json". */
  digestJson: string;
  digestMd: string;
}

/** The per-run artifact written to <id>/digests/<runAt>.json. */
export interface DigestArtifact {
  runAt: string;
  /** The reporting window's end (YYYY-MM-DD) — `runAt` is when the run physically executed,
   *  `asOf` is the window it reports. Equal in the normal cadence; differ on a re-run. */
  asOf: string;
  windowDays: number;
  status: RunStatus;
  stoppedAt: StopReason;
  /** This run's charges in whole units of `token` (escrow deposit excluded). */
  spend: number;
  /** The token the run paid in, e.g. "EURe" or "USDC". */
  token: string;
  paidCalls: number;
  narrative: string;
  findings: DigestFinding[];
  notes: NoteFinding[];
}

export const STORE_KEY = "ot/findings.json";
/** Pointer to the newest run's digest, rewritten every run — lets a reader find the latest
 *  narrative without bucket listing (anonymous listing is disabled on the bucket). */
export const LATEST_KEY = "ot/latest.json";
/** Channel context is client state, not a digest artifact — private, under its own prefix.
 *  Namespaced by the token address: EURe (18 decimals) and USDC (6) must never share a
 *  ledger, and a channel's identity derives from the token — so records cannot mix. */
export const CHANNEL_PREFIX = "ot-internal/channels/";

/** Per-digest S3 keys: each digest owns its prefix (`ot/`, `fi/`, …) under the same bucket.
 *  Same shapes as above, parameterized for the multi-digest package. */
export interface StoreKeys {
  storeKey: string;
  latestKey: string;
  digestJsonKey: (runAt: string) => string;
  digestMdKey: (runAt: string) => string;
}

export const storeKeys = (prefix: string): StoreKeys => {
  const stamp = (runAt: string): string => runAt.replaceAll(":", "-");
  return {
    storeKey: `${prefix}/findings.json`,
    latestKey: `${prefix}/latest.json`,
    digestJsonKey: (runAt: string): string => `${prefix}/digests/${stamp(runAt)}.json`,
    digestMdKey: (runAt: string): string => `${prefix}/digests/${stamp(runAt)}.md`,
  };
};

const OT_KEYS = storeKeys("ot");

/** Colons are legal in S3 keys but awkward in URLs — sanitize the run timestamp. */
export const runStamp = (runAt: string): string => runAt.replaceAll(":", "-");
export const digestJsonKey = OT_KEYS.digestJsonKey;
export const digestMdKey = OT_KEYS.digestMdKey;
/** The channel context's key under the digests' private prefix (the kit's channelKey, bound). */
export const channelKey = (tokenAddress: string, channelId: string): string =>
  agentChannelKey(CHANNEL_PREFIX, tokenAddress, channelId);

/** Changes bi-weekly: short browser/edge cache is enough. */
export const STORE_PUT_OPTS: PutOpts = {
  contentType: "application/json",
  acl: "public-read",
  cacheControl: "public, max-age=300",
};

/** Append-only: cache forever. */
export const DIGEST_PUT_OPTS: PutOpts = {
  contentType: "application/json",
  acl: "public-read",
  cacheControl: "public, max-age=31536000, immutable",
};

export const DIGEST_MD_PUT_OPTS: PutOpts = {
  contentType: "text/markdown",
  acl: "public-read",
  cacheControl: "public, max-age=31536000, immutable",
};

/**
 * The one store the deployed functions use. `OT_STORAGE=file` selects the local variant for
 * `npm run dev` — same switch as analytics' ANALYTICS_STORAGE. The store itself is the
 * agent kit's createStore with full keys (the digests own their `ot/`, `fi/` and
 * `ot-internal/` prefixes explicitly).
 */
export const defaultStore: KeyValueStore = createStore({
  backend: process.env.OT_STORAGE === "file" ? "file" : "s3",
  fileDir: "state",
});

/** Loads a digest's store — `storeKey` selects the digest's prefix (default: the OT catalog). */
export async function loadStore(store: KeyValueStore, storeKey: string = STORE_KEY): Promise<OtStore> {
  const raw = await store.get(storeKey);
  if (!raw) {
    return { updatedAt: "", findings: [] };
  }
  return JSON.parse(raw) as OtStore;
}

/**
 * Advisory ids as identity keys: the known advisory families, uppercase, deduped, in order
 * of appearance. Mirrored in the website's citation parser (website/utils/citations.ts) —
 * keep the two in sync. New advisory family = one more alternative in this regex.
 */
export const ADVISORY_ID =
  /\b(CVE-\d{4}-\d{4,}|VDE-\d{4}-\d+|ICSA-\d{2}-\d{3}-\d{2}|DIVD-\d{4}-\d+|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|CIAD-\d{4}-\d+)\b/gi;

export function extractIds(text: string): string[] {
  const ids = new Set<string>();
  for (const match of text.matchAll(ADVISORY_ID)) {
    ids.add(match[1].toUpperCase());
  }
  return [...ids];
}

/**
 * URL identity key for id-less entities: lowercase host, trailing slash on the path, fragment
 * dropped, and only TRACKING query params removed (utm_*, fbclid, gclid) — the rest of the
 * query is kept sorted, because for many permalink schemes the query IS the identity
 * (cve.org/CVERecord?id=CVE-…, cert-in …?VLCODE=CIAD-…). Mirrored in the website's citation
 * parser (website/utils/citations.ts) — keep in sync.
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

/** A finding's identity: the stamped cveIds, else extracted from title+url (older stored
 *  findings were never stamped — extraction keeps them dedupable too). */
export function findingIds(f: DigestFinding): string[] {
  return f.cveIds ?? extractIds(`${f.title} ${f.url}`);
}

/** Stamps the identity key onto a copy of the finding (no empty arrays — id-less findings
 *  stay id-less and dedupe by url). */
function stampIds(f: DigestFinding): DigestFinding {
  const ids = f.cveIds ?? extractIds(`${f.title} ${f.url}`);
  return ids.length > 0 ? { ...f, cveIds: ids } : { ...f };
}

/** Same entity: shares an advisory id, or (id-less) carries the same normalized url.
 *  NVD/CVE.org/CSIRT permalinks of one record share ids; a research report or press
 *  permalink without ids is its normalized url. */
function isSameEntity(a: DigestFinding, b: DigestFinding): boolean {
  if (normalizeUrlKey(a.url) === normalizeUrlKey(b.url)) {
    return true;
  }
  const bIds = findingIds(b);
  return bIds.length > 0 && findingIds(a).some((id) => bIds.includes(id));
}

/** Merge-update: the newer report wins in every field — except firstSeen (the original
 *  report) and cveIds (the union, so a batch keeps every id it ever covered). */
function mergeInto(prev: DigestFinding, next: DigestFinding): DigestFinding {
  const ids = [...new Set([...findingIds(prev), ...findingIds(next)])];
  const stamped = ids.length > 0 ? { ...next, cveIds: ids } : { ...next, cveIds: undefined };
  return { ...stamped, firstSeen: prev.firstSeen };
}

/**
 * Merges a run's findings into the store, keyed by entity (CVE ids, url fallback): a finding
 * that matches a catalogued entry merge-updates it (newest wins, firstSeen and the id union
 * kept) — the digest window overlaps and one CVE has several canonical urls, so a repeated
 * entity is not a new card. `firstSeen` is stamped here, never trusted from the run.
 */
export function mergeFindings(
  prev: OtStore,
  runFindings: DigestFinding[],
  runAt: string,
): { next: OtStore; added: DigestFinding[]; updated: DigestFinding[] } {
  const findings = [...prev.findings];
  const added: DigestFinding[] = [];
  const updated: DigestFinding[] = [];
  for (const f of runFindings) {
    const idx = findings.findIndex((e) => isSameEntity(e, f));
    if (idx === -1) {
      const entry = { ...stampIds(f), firstSeen: runAt };
      findings.push(entry);
      added.push(entry);
    } else {
      findings[idx] = mergeInto(findings[idx], f);
      updated.push(findings[idx]);
    }
  }
  return { next: { updatedAt: runAt, findings }, added, updated };
}

/**
 * One-time catalog correction, NOT part of the cron: merges duplicate entries the url-keyed
 * era left behind (the same CVE under its NVD, CVE.org and CSIRT urls). Oldest first, so the
 * newest card's fields win and the oldest firstSeen survives — same semantics as
 * mergeFindings, applied to the whole catalog. Pure; used by scripts/dedupe-store.mts.
 */
export function dedupeCatalog(findings: DigestFinding[]): { findings: DigestFinding[]; removed: DigestFinding[] } {
  const kept: DigestFinding[] = [];
  const removed: DigestFinding[] = [];
  const byFirstSeen = [...findings].sort((a, b) => (a.firstSeen ?? "").localeCompare(b.firstSeen ?? ""));
  for (const f of byFirstSeen) {
    const idx = kept.findIndex((e) => isSameEntity(e, f));
    if (idx === -1) {
      kept.push(stampIds(f));
    } else {
      kept[idx] = mergeInto(kept[idx], f);
      removed.push(f);
    }
  }
  return { findings: kept, removed };
}
