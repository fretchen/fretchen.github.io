#!/usr/bin/env npx tsx
/**
 * CLI wrapper for the vendor CVE seed: `npx tsx scripts/vendor-cves.mts Sungrow` prints the
 * compact JSON list (the library lives in ../vendor-cves.ts, imported by deepdive.ts).
 */
import { fetchVendorCves } from "../vendor-cves.js";

const vendor = process.argv[2];
if (!vendor) {
  console.error("usage: npx tsx scripts/vendor-cves.mts <vendor>");
  process.exit(1);
}
const cves = await fetchVendorCves(vendor);
console.log(JSON.stringify(cves, null, 2));
console.error(`seed: ${cves.length} CVEs for "${vendor}" since 2019`);
