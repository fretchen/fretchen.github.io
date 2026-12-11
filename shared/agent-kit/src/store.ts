/**
 * The agent kit's storage layer: one `KeyValueStore` interface with two backends — S3
 * (the shared Scaleway bucket, via @fretchen/s3-utils) in production and a local directory
 * for dev runs — plus `createStore`, which builds either backend and can prefix every key,
 * so each backend agent owns its namespace in the bucket (the digests use full keys like
 * `ot/…` and `ot-internal/…`; a future agent can pass `prefix: "growth-agent/"` and use
 * short relative keys).
 *
 * The ACL policy stays the caller's: `PutOpts` mirrors @fretchen/s3-utils (omit `acl` and
 * the object stays private, the bucket default; `public-read` is a visible opt-in), and the
 * store never adds one.
 */
import type { Dirent } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { deleteS3Object, getS3Object, listObjects, putS3Object } from "@fretchen/s3-utils";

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

/** Private by omission: no `acl` header, the bucket default applies (e.g. buyer channel
 *  context — client state, not an agent artifact). */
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

/** Local stand-in for dev runs (a `fileDir` under the working directory): same keys, same
 *  prefix semantics — exported for tests and dev scripts. Local files have no ACLs, so
 *  `put` ignores `opts`. */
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

/** Prepends a fixed prefix to every key — one agent's namespace inside a shared bucket/store. */
class PrefixedStore implements KeyValueStore {
  constructor(
    private readonly inner: KeyValueStore,
    private readonly prefix: string,
  ) {}

  private key(key: string): string {
    return this.prefix + key;
  }

  get(key: string): Promise<string | null> {
    return this.inner.get(this.key(key));
  }

  put(key: string, body: string, opts: PutOpts): Promise<void> {
    return this.inner.put(this.key(key), body, opts);
  }

  delete(key: string): Promise<void> {
    return this.inner.delete(this.key(key));
  }

  list(prefix: string): Promise<string[]> {
    return this.inner.list(this.key(prefix));
  }
}

export interface CreateStoreOpts {
  backend: "s3" | "file";
  /** Root directory of the `file` backend (default: "state"). */
  fileDir?: string;
  /** Prepended to every key (a trailing "/" is added when missing). Default: "" — full keys. */
  prefix?: string;
}

/** Builds the agent's store: S3 in production, a local directory for dev runs, optionally
 *  namespaced under `prefix`. The env-based selection (e.g. `OT_STORAGE=file`) is the
 *  caller's — the kit takes the backend explicitly. */
export function createStore(opts: CreateStoreOpts): KeyValueStore {
  const inner: KeyValueStore = opts.backend === "file" ? new FileStore(opts.fileDir ?? "state") : new S3Store();
  const prefix = opts.prefix ? (opts.prefix.endsWith("/") ? opts.prefix : `${opts.prefix}/`) : "";
  return prefix ? new PrefixedStore(inner, prefix) : inner;
}

/**
 * The buyer channel context's key: `<channelPrefix><tokenAddress>/<channelId>.json`, both
 * lowercased. The prefix is caller-chosen and namespaced by the token address: EURe (18
 * decimals) and USDC (6) must never share a ledger, and a channel's identity derives from the
 * token — so records cannot mix.
 */
export const channelKey = (channelPrefix: string, tokenAddress: string, channelId: string): string => {
  const prefix = channelPrefix.endsWith("/") ? channelPrefix : `${channelPrefix}/`;
  return `${prefix}${tokenAddress.toLowerCase()}/${channelId.toLowerCase()}.json`;
};
