/**
 * Local single run of a digest — not a build entry, never deployed:
 *   npm run dev                       # OT digest, file storage under state/
 *   npm run dev:live                  # OT digest, real S3
 *   npm run dev:fi                    # FI digest, file storage under state/
 *   npm run dev:fi:live               # FI digest, real S3
 *   npm run dev:live -- ot 2026-12-01 # re-run a past reporting window (asOf)
 *   npm run renarrate [-- ot|fi]      # narrative-only: re-formulate the LATEST run from its
 *                                     # stored notes + findings, WITHOUT the research phase
 *   npm run renarrate:live -- deepdive SMA
 *   npm run deepdive:fi -- <slug>     # FI subject dossier (registry-gated, subjects.ts),
 *   npm run renarrate:fi -- <slug>    # e.g. "bank-of-ghana", "temenos"
 *
 * WARNING: either way this spends REAL MONEY — the sellers are paid per call, bounded by the
 * 0.25 per-run spend cap. renarrate only pays the wrap-up hops (a few cents). Needs
 * OT_DIGEST_BUYER_PRIVATE_KEY in .env (the shared digest wallet with >= 0.50 EURe on Base
 * mainnet for the channel escrow).
 */
import "dotenv/config";
import { runDigest } from "./digest.js";
import { defaultStore, loadStore, storeKeys, type DigestArtifact, type KeyValueStore, type OtLatest } from "./store.js";
import { digestConfigs, type DigestId } from "./digest-config.js";

const privateKey = process.env.OT_DIGEST_BUYER_PRIVATE_KEY;
if (!privateKey) {
  console.error("missing OT_DIGEST_BUYER_PRIVATE_KEY in .env");
  process.exit(1);
}

// Args: [digest id (default "ot"), optional asOf date (YYYY-MM-DD) for re-running a window]
//       or: deepdive <vendor> — manual all-time vendor dossier (writes ot/deepdives/<vendor>/)
//       or: deepdive:fi <slug> — FI subject dossier (registry-gated, writes fi/deepdives/<slug>/)
//       or: renarrate [ot|fi | deepdive <vendor>] — narrative-only rerun of the latest stored run
//       or: renarrate:fi <slug> — narrative-only rerun of the latest FI dossier run
const arg = process.argv[2] ?? "ot";

/** Load the latest run's full artifact (notes + findings) via its latest pointer. */
async function loadLatestArtifact(store: KeyValueStore, latestKey: string): Promise<DigestArtifact> {
  const latestRaw = await store.get(latestKey);
  if (!latestRaw) {
    throw new Error(`no latest pointer at ${latestKey} — run the digest first`);
  }
  let latest: OtLatest;
  try {
    latest = JSON.parse(latestRaw) as OtLatest;
  } catch {
    throw new Error(`latest pointer at ${latestKey} is not valid JSON — run the digest (not renarrate) to republish`);
  }
  const artifactRaw = await store.get(latest.digestJson);
  if (!artifactRaw) {
    throw new Error(`run artifact ${latest.digestJson} missing`);
  }
  return JSON.parse(artifactRaw) as DigestArtifact;
}

if (arg === "renarrate") {
  const target = process.argv[3] ?? "ot";
  if (target === "deepdive") {
    const vendor = process.argv[4];
    if (!vendor) {
      console.error('usage: npm run renarrate -- deepdive <vendor>   (e.g. "SMA")');
      process.exit(1);
    }
    if (vendor === "ot" || vendor === "fi") {
      console.error(
        `"${vendor}" is a digest id, not a vendor — for the periodic digest use: npm run renarrate -- ${vendor}\n` +
          `for a vendor dossier: npm run renarrate -- deepdive <vendor>   (e.g. "SMA")`,
      );
      process.exit(1);
    }
    const { runDeepdive } = await import("./deepdive.js");
    const { artifact } = await runDeepdive(vendor, {
      privateKey,
      store: defaultStore,
      narrateOnly: true,
    });
    console.log(
      `renarrate deepdive ${vendor} run ${artifact.runAt} — narrative re-formulated from ${artifact.findings.length} stored findings, status ${artifact.status}${artifact.status === "incomplete" ? ` (${artifact.stoppedAt})` : ""}, spend ${artifact.spend.toFixed(4)} ${artifact.token} (${artifact.paidCalls} paid calls, wrap-up only)`,
    );
    process.exit(0);
  }
  const id = target as DigestId;
  const config = digestConfigs[id];
  if (!config) {
    console.error(`unknown digest "${id}" — expected one of: ${Object.keys(digestConfigs).join(", ")}`);
    process.exit(1);
  }
  const keys = storeKeys(config.id);
  const prev = await loadStore(defaultStore, keys.storeKey);
  const latestRun = await loadLatestArtifact(defaultStore, keys.latestKey);
  const { artifact, added, updated } = await runDigest(
    prev,
    {
      privateKey,
      store: defaultStore,
      narrateOnly: { notes: latestRun.notes, findings: latestRun.findings },
      // Re-present the source run's window, not today's: the notes/findings above ARE
      // that window's research, and stamping them with the current date published
      // December content as current (the mislabeled 2027-01-02 FI artifact).
      asOf: latestRun.asOf,
      windowDays: latestRun.windowDays,
    },
    config,
  );
  console.log(
    `renarrate ${config.id} run ${artifact.runAt} — narrative re-formulated from ${latestRun.findings.length} stored findings (+${added} new, ${updated} updated by the wrap-up), status ${artifact.status}${artifact.status === "incomplete" ? ` (${artifact.stoppedAt})` : ""}, spend ${artifact.spend.toFixed(4)} ${artifact.token} (${artifact.paidCalls} paid calls, wrap-up only)`,
  );
  process.exit(0);
}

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

if (arg === "deepdive:fi" || arg === "renarrate:fi") {
  const subjectSlug = process.argv[3];
  if (!subjectSlug) {
    console.error(`usage: npm run ${arg} -- <subject-slug>   (e.g. "bank-of-ghana", "temenos" — see subjects.ts)`);
    process.exit(1);
  }
  const { runDeepdive } = await import("./deepdive.js");
  const { artifact, added, updated } = await runDeepdive(subjectSlug, {
    privateKey,
    store: defaultStore,
    region: "fi",
    narrateOnly: arg === "renarrate:fi",
  });
  console.log(
    `${arg} fi/${subjectSlug} run ${artifact.runAt} — ${artifact.findings.length} findings (+${added} new, ${updated} updated), status ${artifact.status}${artifact.status === "incomplete" ? ` (${artifact.stoppedAt})` : ""}, spend ${artifact.spend.toFixed(4)} ${artifact.token} (${artifact.paidCalls} paid calls${arg === "renarrate:fi" ? ", wrap-up only" : ""})`,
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
