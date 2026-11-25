/**
 * Data model + storage for the OT digest.
 *
 * Two layers in S3, both public-read under the `ot/` prefix of the shared
 * bucket (see @fretchen/s3-utils):
 *
 * - `ot/findings.json` — the full store, overwritten every run. This is the
 *   object the website (and later llms.txt / an assistant tool) reads.
 * - `ot/digests/<runAt>.json` — append-only, one object per run, holding the
 *   delta and the verification discards. S3 versioning/history aside, these
 *   objects are the audit trail of what each run did.
 *
 * The store grows unboundedly by design — it is a catalog, nothing is deleted.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { getS3Object, putS3Object } from "@fretchen/s3-utils";

export interface Cvss {
  score: number;
  severity: string; // NVD base severity, uppercased
}

export interface Finding {
  id: string; // CVE id, e.g. "CVE-2025-48795"
  source: "nvd";
  title: string; // first sentence of the EN description
  vendor: string; // one of WATCHED_VENDORS, normalized spelling
  published: string; // ISO date from NVD
  firstSeen: string; // ISO timestamp of the run that added it
  cvss: Cvss | null; // v3.1 preferred, then v3.0, then v2; null if none
  kev: boolean; // present in the CISA KEV catalog at run time
  references: string[]; // max 3
}

export interface OtStore {
  updatedAt: string; // visible data stand, rendered by the reader
  findings: Finding[];
}

export interface Discarded {
  id: string;
  reasons: string[];
}

export interface Digest {
  runAt: string;
  windowStart: string;
  fetched: Record<string, number>; // vendor -> findings parsed from NVD
  added: Finding[]; // the delta that went into the store
  discarded: Discarded[]; // failed verification, never merged
}

export interface PutOpts {
  contentType: string;
  acl: "public-read";
  cacheControl: string;
}

export interface KeyValueStore {
  get(key: string): Promise<string | null>;
  put(key: string, body: string, opts: PutOpts): Promise<void>;
}

export const STORE_KEY = "ot/findings.json";

/** Colons are legal in S3 keys but awkward in URLs — sanitize the run timestamp. */
export const digestKey = (runAt: string): string => `ot/digests/${runAt.replaceAll(":", "-")}.json`;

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

class S3Store implements KeyValueStore {
  async get(key: string): Promise<string | null> {
    return getS3Object(key);
  }

  async put(key: string, body: string, opts: PutOpts): Promise<void> {
    await putS3Object(key, body, opts);
  }
}

/** Local stand-in for dev runs (`OT_STORAGE=file`): same keys under state/. */
class FileStore implements KeyValueStore {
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
}

/**
 * The one store the deployed function uses. `OT_STORAGE=file` selects the
 * local variant for `npm run dev` — same switch as analytics' ANALYTICS_STORAGE.
 */
export const defaultStore: KeyValueStore = process.env.OT_STORAGE === "file" ? new FileStore("state") : new S3Store();

export async function loadStore(store: KeyValueStore): Promise<OtStore> {
  const raw = await store.get(STORE_KEY);
  if (!raw) {
    return { updatedAt: "", findings: [] };
  }
  return JSON.parse(raw) as OtStore;
}
