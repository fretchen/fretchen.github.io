/**
 * Local single run of the digest — not a build entry, never deployed:
 *   npm run dev        # file storage under state/ (channel context included)
 *   npm run dev:live   # real S3
 *
 * WARNING: either way this spends REAL MONEY — the sellers are paid per call, bounded by the
 * $0.25 per-run spend cap. Needs OT_DIGEST_BUYER_PRIVATE_KEY in .env (a wallet with >= $0.50
 * USDC on Base mainnet for the channel escrow).
 */
import "dotenv/config";
import { runDigest } from "./digest.js";
import { defaultStore, loadStore } from "./store.js";

const privateKey = process.env.OT_DIGEST_BUYER_PRIVATE_KEY;
if (!privateKey) {
  console.error("missing OT_DIGEST_BUYER_PRIVATE_KEY in .env");
  process.exit(1);
}

const prev = await loadStore(defaultStore);
const { artifact, added } = await runDigest(prev, { privateKey, store: defaultStore });

console.log(
  `run ${artifact.runAt}: ${artifact.findings.length} findings (+${added} new), status ${artifact.status}${artifact.status === "incomplete" ? ` (${artifact.stoppedAt})` : ""}, spend ${artifact.spend.toFixed(4)} ${artifact.token} (${artifact.paidCalls} paid calls)`,
);
