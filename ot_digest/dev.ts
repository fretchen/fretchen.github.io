/**
 * Local single run of a digest — not a build entry, never deployed:
 *   npm run dev                       # OT digest, file storage under state/
 *   npm run dev:live                  # OT digest, real S3
 *   npm run dev:fi                    # FI digest, file storage under state/
 *   npm run dev:fi:live               # FI digest, real S3
 *   npm run dev:live -- ot 2026-12-01 # re-run a past reporting window (asOf)
 *
 * WARNING: either way this spends REAL MONEY — the sellers are paid per call, bounded by the
 * 0.25 per-run spend cap. Needs OT_DIGEST_BUYER_PRIVATE_KEY in .env (the shared digest wallet
 * with >= 0.50 EURe on Base mainnet for the channel escrow).
 */
import "dotenv/config";
import { runDigest } from "./digest.js";
import { defaultStore, loadStore, storeKeys } from "./store.js";
import { digestConfigs, type DigestId } from "./digest-config.js";

const privateKey = process.env.OT_DIGEST_BUYER_PRIVATE_KEY;
if (!privateKey) {
  console.error("missing OT_DIGEST_BUYER_PRIVATE_KEY in .env");
  process.exit(1);
}

// Args: [digest id (default "ot"), optional asOf date (YYYY-MM-DD) for re-running a window]
//       or: deepdive <vendor> — manual all-time vendor dossier (writes ot/deepdives/<vendor>/)
const arg = process.argv[2] ?? "ot";

if (arg === "deepdive") {
  const vendor = process.argv[3];
  if (!vendor) {
    console.error('usage: npm run deepdive -- <vendor>   (e.g. "Sungrow")');
    process.exit(1);
  }
  const { runDeepdive } = await import("./deepdive.js");
  const { artifact, added, updated } = await runDeepdive(vendor, { privateKey, store: defaultStore });
  console.log(
    `deepdive ${vendor} run ${artifact.runAt} — ${artifact.findings.length} findings (+${added} new, ${updated} updated), status ${artifact.status}${artifact.status === "incomplete" ? ` (${artifact.stoppedAt})` : ""}, spend ${artifact.spend.toFixed(4)} ${artifact.token} (${artifact.paidCalls} paid calls)`,
  );
  process.exit(0);
}

const id = arg as DigestId;
const config = digestConfigs[id];
if (!config) {
  console.error(`unknown digest "${id}" — expected one of: ${Object.keys(digestConfigs).join(", ")}`);
  process.exit(1);
}
const asOf = process.argv[3];

const keys = storeKeys(config.id);
const prev = await loadStore(defaultStore, keys.storeKey);
const { artifact, added, updated } = await runDigest(prev, { privateKey, store: defaultStore, asOf }, config);

console.log(
  `${config.id} run ${artifact.runAt}: window ending ${artifact.asOf} — ${artifact.findings.length} findings (+${added} new, ${updated} updated), status ${artifact.status}${artifact.status === "incomplete" ? ` (${artifact.stoppedAt})` : ""}, spend ${artifact.spend.toFixed(4)} ${artifact.token} (${artifact.paidCalls} paid calls)`,
);
