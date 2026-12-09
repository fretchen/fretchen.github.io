/**
 * URL of the ot_digest store: the bi-weekly agent-researched PV-inverter security
 * digest, written public-read by the `ot_digest` Scaleway cron into its `ot/`
 * prefix. A literal like ANALYTICS_URL — the bucket and region are the s3-utils
 * defaults, and the browser needs only the GET, so no server machinery
 * (@fretchen/s3-utils) is imported into the client bundle.
 *
 * The store's shape mirrors `ot_digest/src/store.ts` (`DigestFinding`, `OtStore`)
 * and is kept in sync manually — no cross-package import by design.
 */
export const OT_BASE_URL = "https://my-imagestore.s3.nl-ams.scw.cloud/";
export const OT_FINDINGS_URL = `${OT_BASE_URL}ot/findings.json`;
/** Pointer to the newest digest run — anonymous bucket listing is disabled, so this is how
 *  a reader finds the latest narrative. */
export const OT_LATEST_URL = `${OT_BASE_URL}ot/latest.json`;

/** Weakness class of a finding — the bounded enum ot_digest's prompt contracts on. */
export type OtWeakness = "identity" | "ota" | "cloud" | "local" | "exposure" | "unknown";

export interface OtFinding {
  title: string;
  /** The manufacturer, e.g. "Sungrow" — required by the digest prompt since schema v2; older
   *  stored findings lack it and the page falls back to deriving it from the title. */
  vendor?: string;
  /** The affected product/model, e.g. "EYE-SV600 data logger". */
  product?: string;
  /** The CVE ids this finding covers — the entity key the digest dedupes on (a batch finding
   *  carries several). Absent on research reports without ids and on very old entries. */
  cveIds?: string[];
  /** Plain-language severity as a word, never a CVSS number. Optional: older stored findings
   *  lack it. */
  severity?: "serious" | "moderate" | "minor";
  source: string;
  /** Permalink of the exact entry — a listing page instead is marked `urlIsListing`. */
  url: string;
  /** YYYY-MM-DD of the publication. */
  date: string;
  weakness: OtWeakness;
  /** Whether a coordinated fleet/blackout scenario is conceivable. */
  fleetScenario: boolean | "unclear";
  /** Known active exploitation (CISA KEV / in-the-wild reports), not just a disclosure. */
  exploited?: "yes" | "no" | "unknown";
  summary: string;
  /** One plain-language sentence (no jargon) — what an attacker could do and who it affects.
   *  Optional: findings from before the field existed simply don't have it. */
  impact?: string;
  /** Set by the digest's listing-URL gate: the url is an index page, not the exact entry. */
  urlIsListing?: boolean;
  /** ISO timestamp of the run that added this url to the catalog. */
  firstSeen?: string;
}

export interface OtStore {
  updatedAt: string;
  findings: OtFinding[];
}

/** The ot/latest.json pointer: the newest run's summary plus the keys of its full artifacts. */
export interface OtLatest {
  runAt: string;
  status: "complete" | "incomplete";
  stoppedAt: string;
  narrative: string;
  /** Artifact keys relative to the bucket root. */
  digestJson: string;
  digestMd: string;
}
