/**
 * The digest run: fetch NVD per watched vendor + the CISA KEV catalog, verify
 * each projection against its raw response, merge the delta into the store,
 * and write the two S3 artifacts (store + per-run digest object).
 *
 * Cron-only handler (Scaleway schedule event) — there is deliberately no HTTP
 * endpoint, so no CORS headers (same as analytics' rollup). Single writer, so
 * plain PUTs: no compare-and-swap needed (analytics needs CAS because many
 * beacon clients write concurrently; this runs alone every two weeks).
 */
import { fetchKevIds } from "./kev.js";
import { NVD_API_URL, WATCHED_VENDORS, fetchNvd, parseNvd, verifyAgainstRaw } from "./nvd.js";
import {
  DIGEST_PUT_OPTS,
  STORE_KEY,
  STORE_PUT_OPTS,
  defaultStore,
  digestKey,
  loadStore,
  type Digest,
  type Discarded,
  type Finding,
  type KeyValueStore,
  type OtStore,
} from "./store.js";

/** NVD caps the pubStartDate/pubEndDate span at 120 days; bi-weekly runs never exceed it. */
const WINDOW_DAYS = 120;
/** NVD rate limits: 5 requests / 30 s without a key, 50 / 30 s with one. */
const SLEEP_NO_KEY_MS = 7_000;
const SLEEP_WITH_KEY_MS = 1_200;

export interface RunDigestOpts {
  apiKey?: string;
  now?: Date;
  sleep?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
  store?: KeyValueStore;
  verify?: typeof verifyAgainstRaw;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function runDigest(prev: OtStore, opts: RunDigestOpts = {}): Promise<{ store: OtStore; digest: Digest }> {
  const now = opts.now ?? new Date();
  const sleep = opts.sleep ?? defaultSleep;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const verify = opts.verify ?? verifyAgainstRaw;
  const store = opts.store ?? defaultStore;

  const runAt = now.toISOString();
  const since = new Date(now.getTime() - WINDOW_DAYS * 24 * 3600 * 1000).toISOString();

  const kevIds = await fetchKevIds(fetchImpl);

  const fetched: Record<string, number> = {};
  const added: Finding[] = [];
  const discarded: Discarded[] = [];
  const known = new Set(prev.findings.map((f) => f.id));

  for (const vendor of WATCHED_VENDORS) {
    const raw = await fetchNvd(vendor, {
      apiKey: opts.apiKey,
      sinceISO: since,
      nowISO: runAt,
      fetchImpl,
    });
    const parsed = parseNvd(raw, vendor);
    fetched[vendor] = parsed.length;

    const total = raw.totalResults ?? parsed.length;
    if (total > parsed.length) {
      // Pagination is deliberately not implemented; a vendor keyword search
      // exceeding 2000 hits would mean the watchlist needs narrowing anyway.
      console.warn(`NVD ${vendor}: totalResults ${total} > returned ${parsed.length}`);
    }

    for (const p of parsed) {
      const reasons = verify(p, raw);
      if (reasons.length > 0) {
        discarded.push({ id: p.id, reasons });
        continue;
      }
      if (known.has(p.id)) {
        continue;
      }
      known.add(p.id);
      added.push({ ...p, source: "nvd", firstSeen: runAt, kev: kevIds.has(p.id) });
    }

    await sleep(opts.apiKey ? SLEEP_WITH_KEY_MS : SLEEP_NO_KEY_MS);
  }

  const next: OtStore = { updatedAt: runAt, findings: [...prev.findings, ...added] };
  const digest: Digest = { runAt, windowStart: since, fetched, added, discarded };

  await store.put(STORE_KEY, JSON.stringify(next, null, 2) + "\n", STORE_PUT_OPTS);
  await store.put(digestKey(runAt), JSON.stringify(digest, null, 2) + "\n", DIGEST_PUT_OPTS);

  return { store: next, digest };
}

export async function handle(
  _event: unknown,
  _context: unknown,
): Promise<{ statusCode: number; headers: Record<string, string>; body: string }> {
  const headers = { "Content-Type": "application/json" };
  try {
    const prev = await loadStore(defaultStore);
    const { digest } = await runDigest(prev, {
      apiKey: process.env.NVD_API_KEY || undefined,
    });
    console.log(
      "ot-digest complete",
      JSON.stringify({
        runAt: digest.runAt,
        added: digest.added.length,
        discarded: digest.discarded.length,
        fetched: digest.fetched,
      }),
    );
    return { statusCode: 200, headers, body: JSON.stringify(digest) };
  } catch (err) {
    console.error("ot-digest failed", err);
    return { statusCode: 500, headers, body: JSON.stringify({ error: String(err) }) };
  }
}

// Re-exported so tests and dev.ts can route stubbed fetches by URL prefix.
export { NVD_API_URL };
