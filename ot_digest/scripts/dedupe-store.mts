#!/usr/bin/env npx tsx
/**
 * One-time catalog correction (2026-12-08): merges duplicate store entries the url-keyed era
 * left behind — the same CVE stored under its NVD, CVE.org and DIVD CSIRT urls. Newest fields
 * win, the oldest firstSeen survives, the id union is kept. NOT part of the cron (the
 * catalog's "nothing is deleted" rule stands; this is an approved data correction) — same
 * dev-script pattern as dev.ts: never in tsdown's entry, never in serverless.yml. Idempotent:
 * a second run finds nothing and writes nothing.
 *
 *   npm run dedupe                          # OT catalog, real S3 (SCW creds from the environment)
 *   npm run dedupe:fi                       # FI catalog, real S3
 *   OT_STORAGE=file npm run dedupe          # OT catalog, local state/ (dry-run against dev data)
 */
import "dotenv/config";
import { defaultStore, dedupeCatalog, loadStore, storeKeys, STORE_PUT_OPTS, type OtStore } from "../store.js";
import { digestConfigs, type DigestId } from "../digest-config.js";

const id = (process.argv[2] ?? "ot") as DigestId;
const config = digestConfigs[id];
if (!config) {
  console.error(`unknown digest "${id}" — expected one of: ${Object.keys(digestConfigs).join(", ")}`);
  process.exit(1);
}

const keys = storeKeys(config.id);
const store = await loadStore(defaultStore, keys.storeKey);
const { findings, removed } = dedupeCatalog(store.findings);

if (removed.length === 0) {
  console.log(`${config.id}: ${findings.length} findings, no duplicates — nothing written`);
} else {
  const next: OtStore = { updatedAt: new Date().toISOString(), findings };
  await defaultStore.put(keys.storeKey, JSON.stringify(next, null, 2) + "\n", STORE_PUT_OPTS);
  console.log(`${config.id}: ${findings.length} findings, ${removed.length} duplicates removed:`);
  for (const f of removed) {
    console.log(`  - ${f.title.slice(0, 90)} (${f.url})`);
  }
}
