/**
 * Local single run of the digest — not a build entry, never deployed:
 *   npm run dev                       # file storage under state/ (channel context included)
 *   npm run dev:live                  # real S3
 *   npm run dev -- 2026-12-01         # re-run a past reporting window (asOf), same storage rules
 *
 * WARNING: either way this spends REAL MONEY — the sellers are paid per call, bounded by the
 * 0.25 per-run spend cap. Needs OT_DIGEST_BUYER_PRIVATE_KEY in .env (a wallet with >= 0.50
 * EURe on Base mainnet for the channel escrow).
 */
import "dotenv/config";
import { runDigest } from "./digest.js";
import { defaultStore, loadStore } from "./store.js";

const privateKey = process.env.OT_DIGEST_BUYER_PRIVATE_KEY;
if (!privateKey) {
  console.error("missing OT_DIGEST_BUYER_PRIVATE_KEY in .env");
  process.exit(1);
}

// Optional CLI arg: the reporting window's end date (YYYY-MM-DD). Default: today.
const asOf = process.argv[2];

const prev = await loadStore(defaultStore);
const { artifact, added, updated } = await runDigest(prev, { privateKey, store: defaultStore, asOf });

console.log(
  `run ${artifact.runAt}: window ending ${artifact.asOf} — ${artifact.findings.length} findings (+${added} new, ${updated} updated), status ${artifact.status}${artifact.status === "incomplete" ? ` (${artifact.stoppedAt})` : ""}, spend ${artifact.spend.toFixed(4)} ${artifact.token} (${artifact.paidCalls} paid calls)`,
);
