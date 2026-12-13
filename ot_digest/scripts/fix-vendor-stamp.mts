#!/usr/bin/env npx tsx
/**
 * One-time catalog correction: stamp the deep-dive vendor onto findings committed before
 * the config-side vendor stamp existed. The model wrote e.g. "SMA Solar Technology AG" as the
 * vendor, which does not match the dossier slug "sma" — the website's vendor view filters by
 * slug, so those findings were invisible in the dossier. A deepdive-scope finding is matched
 * to the index entry whose slug equals slugify(vendor) or is a prefix of it
 * ("sma-solar-technology-ag" -> "sma").
 *
 * Same dev-script pattern as dedupe-store.mts: never in tsdown's entry, never in
 * serverless.yml. Idempotent: a second run finds nothing and writes nothing.
 *
 *   OT_STORAGE=file npx tsx scripts/fix-vendor-stamp.mts   # local state/ (dry-run against dev data)
 *   npx tsx scripts/fix-vendor-stamp.mts                   # OT catalog, real S3 (SCW creds from env)
 */
import "dotenv/config";
import { defaultStore, loadStore, storeKeys, STORE_PUT_OPTS, type DigestFinding, type OtStore } from "../store.js";
import { DEEPDIVES_INDEX_KEY, slug } from "../deepdive.js";

const keys = storeKeys("ot");
const store = await loadStore(defaultStore, keys.storeKey);

let index: { slug: string; vendor: string }[] = [];
try {
  const raw = await defaultStore.get(DEEPDIVES_INDEX_KEY);
  const parsed: unknown = raw ? JSON.parse(raw) : null;
  if (Array.isArray(parsed)) index = parsed as { slug: string; vendor: string }[];
} catch {
  index = [];
}

const changed: { before: string; after: string; title: string }[] = [];
const findings = store.findings.map((f: DigestFinding) => {
  if (f.scope !== "deepdive" || !f.vendor) return f;
  const s = slug(f.vendor);
  const entry = index.find((e) => s === e.slug || s.startsWith(`${e.slug}-`));
  if (entry && entry.vendor !== f.vendor) {
    changed.push({ before: f.vendor, after: entry.vendor, title: f.title.slice(0, 80) });
    return { ...f, vendor: entry.vendor };
  }
  return f;
});

if (changed.length === 0) {
  console.log(`ot: ${store.findings.length} findings, no vendor re-stamps needed — nothing written`);
} else {
  const next: OtStore = { updatedAt: new Date().toISOString(), findings };
  await defaultStore.put(keys.storeKey, JSON.stringify(next, null, 2) + "\n", STORE_PUT_OPTS);
  console.log(`ot: re-stamped ${changed.length} deepdive finding(s) to their dossier vendor:`);
  for (const c of changed) {
    console.log(`  - "${c.before}" -> "${c.after}" (${c.title})`);
  }
}
