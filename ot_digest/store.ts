/**
 * Data model + storage for the OT digest.
 *
 * Three layers in the shared bucket (see @fretchen/s3-utils):
 *
 * - `ot/findings.json` — the full cumulative store, overwritten every run. This is the object
 *   the website (and later llms.txt / an assistant tool) reads. Public-read by design.
 * - `ot/digests/<runAt>.json` and `.md` — append-only, one object per run: the rendered digest
 *   and the machine-readable run artifact (status, stop reason, spend, narrative, findings,
 *   research notes). The audit trail of what each run did, and a readable digest link.
 * - `ot-internal/channels/` — the buyer's x402 channel context. Private by the ACL policy
 *   (no `acl` header, bucket default): it is client state, not a digest artifact.
 *
 * The store grows unboundedly by design — it is a catalog, nothing is deleted.
 */
import type { Dirent } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { deleteS3Object, getS3Object, listObjects, putS3Object } from "@fretchen/s3-utils";
import type { Finding as NoteFinding } from "@fretchen/notes";

/** One finding as the digest agent reports it (strict-JSON final answer shape). */
export interface DigestFinding {
  title: string;
  /** The manufacturer, e.g. "Sungrow" — required by the prompt since schema v2; older stored
   *  findings lack it and readers fall back to deriving it from the title. */
  vendor?: string;
  /** The affected product/model, e.g. "EYE-SV600 data logger". */
  product?: string;
  /** The CVE ids this finding covers — the entity key that dedupes across canonical urls
   *  (NVD, CVE.org and a CSIRT's own page all permalink the same record). Stamped at ingest
   *  from title+url; a batch finding carries several. Absent for research reports without
   *  CVE ids (those dedupe by url). */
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
  fleetScenario: boolean | "unclear";
  /** Known active exploitation (CISA KEV / in-the-wild reports), not just a disclosure. */
  exploited?: "yes" | "no" | "unknown";
  summary: string;
  /** One plain-language sentence (no jargon) — what an attacker could do and who it affects.
   *  Optional: findings from before the field existed simply don't have it. */
  impact?: string;
  /** Set by the listing-URL gate (agent.ts) when the cited url is an index page. */
  urlIsListing?: boolean;
  /** ISO timestamp of the run that first added this url. Stamped on merge, never by the model. */
  firstSeen?: string;
}

export interface OtStore {
  updatedAt: string; // visible data stand, rendered by the reader
  findings: DigestFinding[];
}

/** The ot/latest.json pointer: the newest run's summary plus the keys of its full artifacts. */
export interface OtLatest {
  runAt: string;
  status: RunStatus;
  stoppedAt: StopReason;
  narrative: string;
  /** Artifact keys relative to the bucket root, e.g. "ot/digests/2026-12-03T10-27-09.002Z.json". */
  digestJson: string;
  digestMd: string;
}

export type RunStatus = "complete" | "incomplete";
/** Why a run ended. "deadline" is the wall-clock research bound (agent.ts); "tool-cap" and
 *  "max-hops" are legacy values from runs made before the hop budgets were removed — the old
 *  artifacts in the bucket still carry them. */
export type StopReason =
  | "done"
  | "spend-cap"
  | "deadline"
  | "tool-cap"
  | "max-hops"
  | "wrap-up-timeout"
  | "wrap-up-failed"
  | "unparseable-answer";

/** The per-run artifact written to ot/digests/<runAt>.json. */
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

export interface PutOpts {
  contentType: string;
  /** Same policy as @fretchen/s3-utils: omit `acl` and the object stays private (bucket
   *  default). `public-read` is the only explicit value — a visible opt-in. */
  acl?: "public-read";
  cacheControl?: string;
}

export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  put(key: string, body: string, opts: PutOpts): Promise<void>;
  delete(key: string): Promise<void>;
  list(prefix: string): Promise<string[]>;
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
export const channelKey = (tokenAddress: string, channelId: string): string =>
  `${CHANNEL_PREFIX}${tokenAddress.toLowerCase()}/${channelId.toLowerCase()}.json`;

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

/** Private by omission: no `acl` header, the bucket default applies. */
export const PRIVATE_PUT_OPTS: PutOpts = {
  contentType: "application/json",
};

class S3Store implements KeyValueStore {
  async get(key: string): Promise<string | null> {
    return getS3Object(key);
  }

  async put(key: string, body: string, opts: PutOpts): Promise<void> {
    await putS3Object(key, body, opts);
  }

  async delete(key: string): Promise<void> {
    await deleteS3Object(key);
  }

  async list(prefix: string): Promise<string[]> {
    return listObjects(prefix);
  }
}

/** Local stand-in for dev runs (`OT_STORAGE=file`): same keys under state/. Exported for
 * tests — the S3 prefix semantics must hold locally too. */
export class FileStore implements KeyValueStore {
  constructor(private readonly root: string) {}

  private file(key: string): string {
    return path.join(this.root, key);
  }

  async get(key: string): Promise<string | null> {
    try {
      return await readFile(this.file(key), "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw err;
    }
  }

  async put(key: string, body: string): Promise<void> {
    const file = this.file(key);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, body);
  }

  async delete(key: string): Promise<void> {
    await rm(this.file(key), { force: true });
  }

  async list(prefix: string): Promise<string[]> {
    // A trailing slash is S3 semantics: the entries INSIDE that directory, keyed by the full
    // prefix. Without one, the last component is a basename filter within the parent — which
    // for a trailing-slash prefix returned the directory itself and made the channel hydrate
    // readFile() a directory (EISDIR, hit by the first fi run against an existing channel dir).
    let dir: string;
    let base: string;
    let keyPrefix: string;
    if (prefix.endsWith("/")) {
      dir = path.join(this.root, prefix);
      base = "";
      keyPrefix = prefix;
    } else {
      dir = path.join(this.root, path.dirname(prefix));
      base = path.basename(prefix);
      keyPrefix = path.dirname(prefix) + "/";
    }
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    return entries.filter((e) => e.isFile() && e.name.startsWith(base)).map((e) => keyPrefix + e.name);
  }
}

/**
 * The one store the deployed function uses. `OT_STORAGE=file` selects the
 * local variant for `npm run dev` — same switch as analytics' ANALYTICS_STORAGE.
 */
export const defaultStore: KeyValueStore = process.env.OT_STORAGE === "file" ? new FileStore("state") : new S3Store();

/** Loads a digest's store — `storeKey` selects the digest's prefix (default: the OT catalog). */
export async function loadStore(store: KeyValueStore, storeKey: string = STORE_KEY): Promise<OtStore> {
  const raw = await store.get(storeKey);
  if (!raw) {
    return { updatedAt: "", findings: [] };
  }
  return JSON.parse(raw) as OtStore;
}

/** CVE ids as identity keys: uppercase, deduped, in order of appearance. */
export function extractCveIds(text: string): string[] {
  const ids = new Set<string>();
  for (const match of text.matchAll(/CVE-\d{4}-\d{4,}/gi)) {
    ids.add(match[0].toUpperCase());
  }
  return [...ids];
}

/** A finding's identity: the stamped cveIds, else extracted from title+url (older stored
 *  findings were never stamped — extraction keeps them dedupable too). */
export function findingIds(f: DigestFinding): string[] {
  return f.cveIds ?? extractCveIds(`${f.title} ${f.url}`);
}

/** Stamps the identity key onto a copy of the finding (no empty arrays — id-less findings
 *  stay id-less and dedupe by url). */
function stampIds(f: DigestFinding): DigestFinding {
  const ids = f.cveIds ?? extractCveIds(`${f.title} ${f.url}`);
  return ids.length > 0 ? { ...f, cveIds: ids } : { ...f };
}

/** Same entity: shares a CVE id, or (id-less) carries the same url. NVD/CVE.org/CSIRT
 *  permalinks of one record share ids; a research report without ids is its url. */
function isSameEntity(a: DigestFinding, b: DigestFinding): boolean {
  if (a.url === b.url) {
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
