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
export const OT_FINDINGS_URL = "https://my-imagestore.s3.nl-ams.scw.cloud/ot/findings.json";

/** Weakness class of a finding — the bounded enum ot_digest's prompt contracts on. */
export type OtWeakness = "identity" | "ota" | "cloud" | "local" | "exposure" | "unknown";

export interface OtFinding {
  title: string;
  source: string;
  /** Permalink of the exact entry — a listing page instead is marked `urlIsListing`. */
  url: string;
  /** YYYY-MM-DD of the publication. */
  date: string;
  weakness: OtWeakness;
  /** Whether a coordinated fleet/blackout scenario is conceivable. */
  fleetScenario: boolean | "unclear";
  summary: string;
  /** Set by the digest's listing-URL gate: the url is an index page, not the exact entry. */
  urlIsListing?: boolean;
  /** ISO timestamp of the run that added this url to the catalog. */
  firstSeen?: string;
}

export interface OtStore {
  updatedAt: string;
  findings: OtFinding[];
}
