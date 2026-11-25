/**
 * Local single run of the digest — not a build entry, never deployed:
 *   npm run dev        # file storage under state/
 *   npm run dev:live   # real S3 (needs SCW_ACCESS_KEY/SCW_SECRET_KEY in .env or env)
 */
import "dotenv/config";
import { runDigest } from "./digest.js";
import { defaultStore, loadStore } from "./store.js";

const prev = await loadStore(defaultStore);
const { digest } = await runDigest(prev, { apiKey: process.env.NVD_API_KEY || undefined });

console.log(`run ${digest.runAt}: +${digest.added.length} added, ${digest.discarded.length} discarded`);
for (const f of digest.added) {
  console.log(`  + ${f.id} ${f.vendor} kev=${f.kev} cvss=${f.cvss ? f.cvss.score : "-"}`);
}
for (const d of digest.discarded) {
  console.log(`  - ${d.id}: ${d.reasons.join(", ")}`);
}
