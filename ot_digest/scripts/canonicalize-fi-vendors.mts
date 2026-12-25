#!/usr/bin/env npx tsx
/**
 * One-time catalog correction (2026-12-23): canonicalizes the vendor free text of every FI
 * finding through the subject registry (subjects.ts) — the live catalog predates the alias
 * map and carries 14 unique vendor spellings incl. aliases ("BoG") that fragment the atlas's
 * slug-grouped /finance monographs. NOT part of the cron (approved data correction — the
 * store's "nothing is deleted" rule stands; only the vendor field is rewritten in place,
 * per the MVP overwrite decision). Idempotent: a second run finds nothing and writes nothing.
 *
 *   npm run canonicalize-fi                  # FI catalog, real S3 (SCW creds from the environment)
 *   OT_STORAGE=file npm run canonicalize-fi  # FI catalog, local state/ (dry-run against dev data)
 */
import "dotenv/config";
import { defaultStore, loadStore, storeKeys, STORE_PUT_OPTS, type OtStore } from "../store.js";
import { canonicalFiVendor } from "../subjects.js";

const keys = storeKeys("fi");
const store: OtStore = await loadStore(defaultStore, keys.storeKey);

const changed: { title: string; from: string; to: string }[] = [];
const findings = store.findings.map((f) => {
  const canonical = canonicalFiVendor(f.vendor ?? "");
  if (canonical !== (f.vendor ?? "")) {
    changed.push({ title: f.title, from: f.vendor ?? "", to: canonical });
    return { ...f, vendor: canonical };
  }
  return f;
});

if (changed.length === 0) {
  console.log(`fi: ${findings.length} findings, all vendors canonical — nothing written`);
} else {
  const next: OtStore = { updatedAt: new Date().toISOString(), findings };
  await defaultStore.put(keys.storeKey, JSON.stringify(next, null, 2) + "\n", STORE_PUT_OPTS);
  console.log(`fi: ${findings.length} findings, ${changed.length} vendor fields canonicalized:`);
  for (const c of changed) {
    console.log(`  - "${c.from}" -> "${c.to}"  (${c.title.slice(0, 70)})`);
  }
}
