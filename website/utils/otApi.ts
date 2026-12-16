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

/** Public index of the manual vendor deep-dives (`ot/deepdives/index.json`, written by
 *  `npm run deepdive`) — anonymous listing is disabled, so this pointer is how a reader
 *  finds the dossiers. Mirrored from ot_digest/deepdive.ts (DeepdiveIndexEntry). */
export const DEEPDIVES_INDEX_URL = `${OT_BASE_URL}ot/deepdives/index.json`;

export interface DeepdiveIndexEntry {
  slug: string;
  vendor: string;
  lastRun: string;
}

/** The newest dossier run's pointer for one vendor (`ot/deepdives/<slug>/latest.json`). */
export const vendorLatestUrl = (slug: string): string => `${OT_BASE_URL}ot/deepdives/${slug}/latest.json`;

/** Same slug rule as ot_digest/deepdive.ts — maps a catalog vendor name to its dossier folder. */
export const slugify = (vendor: string): string => vendor.toLowerCase().replace(/[^a-z0-9]+/g, "-");

/** Weakness class of a finding — the bounded enum ot_digest's prompt contracts on. */
export type OtWeakness = "identity" | "ota" | "cloud" | "local" | "exposure" | "unknown";

/** OWASP OT Top 10 2025 category (ot.owasp.org/v/2025) — MIRRORED from
 *  ot_digest/digest-config.ts (OT_TOP10 / OT_TOP10_LABELS) — keep in sync. */
export type OtTop10 = "OT-1" | "OT-2" | "OT-3" | "OT-4" | "OT-5" | "OT-6" | "OT-7" | "OT-8" | "OT-9" | "OT-10";

/** Plain-language labels for the OT Top 10 codes — MIRRORED from ot_digest/digest-config.ts. */
export const OT_TOP10_LABELS: Record<OtTop10, string> = {
  "OT-1": "unknown assets / unmanaged external access",
  "OT-2": "devices with known vulnerabilities",
  "OT-3": "supply-chain management",
  "OT-4": "loss of availability",
  "OT-5": "insufficient access control",
  "OT-6": "missing incident detection/reaction",
  "OT-7": "broken zones and conduits",
  "OT-8": "missing awareness",
  "OT-9": "insecure components/protocols",
  "OT-10": "missing hardening",
};

export interface OtFinding {
  title: string;
  /** The manufacturer, e.g. "Sungrow" — required by the digest prompt since schema v2; older
   *  stored findings lack it and the page falls back to deriving it from the title. */
  vendor?: string;
  /** The affected product/model, e.g. "EYE-SV600 data logger". */
  product?: string;
  /** The advisory ids this finding covers — the entity key the digest dedupes on (any
   *  advisory family: CVE, VDE, ICSA, DIVD, GHSA, CIAD — not only CVEs; the field name is
   *  legacy). A batch finding carries several. Absent on reports without advisory ids
   *  (those dedupe by url). Mirrors ot_digest/store.ts DigestFinding.cveIds. */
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
  /** OWASP OT Top 10 2025 category this finding exemplifies. Optional: findings stored before
   *  the field existed don't have it. Mirrors ot_digest/store.ts DigestFinding.otTop10. */
  otTop10?: OtTop10;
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
  /** Which report produced this finding: "window" (the periodic digest) or "deepdive" (a
   *  manual vendor deep-dive). The 14-day view filters deep-dive entries out; the vendor
   *  history shows everything. Absent on entries from before the field existed (= window). */
  scope?: "window" | "deepdive";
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

/** The fi/ prefix of the same bucket: the monthly DFI client financial-institution digest
 *  written by the `fidigest` cron. Same manual-sync convention as the OT types above —
 *  shapes mirrored from `ot_digest/digest-config.ts` (`FiFinding`), no cross-package import. */
export const FI_FINDINGS_URL = `${OT_BASE_URL}fi/findings.json`;
export const FI_LATEST_URL = `${OT_BASE_URL}fi/latest.json`;

export type FiLayer = "transfer-rail" | "client-software" | "institution-incident" | "vendor-report";
export type FiRegion = "africa" | "south-east-east-asia" | "eastern-europe-eap" | "mena" | "latin-america" | "global";
export type FiInstitutionType =
  "commercial-bank" | "mfi" | "psp" | "fintech" | "mobile-money" | "transfer-rail" | "multiple";
export type FiEvidenceQuality = "verified-advisory" | "press-report";
export type FiSystemicScenario =
  "fraudulent-disbursement" | "correlated-vendor-risk" | "portfolio-outage" | "none" | "unclear";

export interface FiFinding {
  title: string;
  /** The affected institution/rail, e.g. "Bank of Ghana / GhIPSS" — free text on FI findings,
   *  often too long for a chip; the layer/region chips order the list instead. */
  vendor?: string;
  /** Advisory ids this finding covers (CVE or other advisory family, e.g. CIAD) — stamped
   *  by the digest at ingest. Mirror of OtFinding.cveIds; absent for press-only incidents
   *  (those are cited by their permalink url). */
  cveIds?: string[];
  /** The affected system, e.g. "GhIPSS payment switch and bank digital channels". */
  product?: string;
  severity?: "serious" | "moderate" | "minor";
  source: string;
  /** Permalink of the exact entry — a listing page instead is marked `urlIsListing`. */
  url: string;
  /** YYYY-MM-DD of the publication. */
  date: string;
  /** The FI vulnerability class — kept a string (not a bounded enum) mirroring the store
   *  contract (`DigestFinding.weakness`); the values in the store are the config's enums
   *  (identity, software, third-party, protocol, fraud, none, unclear). */
  weakness: string;
  /** Where in the DFI portfolio the finding sits — the FI digest's ordering principle. */
  layer: FiLayer;
  region: FiRegion;
  institutionType: FiInstitutionType;
  /** Verified advisory vs press report — the digest's evidence-quality separation. */
  evidenceQuality: FiEvidenceQuality;
  /** The systemic scenario the finding feeds, from the FI digest's portfolio assessment. */
  systemicScenario: FiSystemicScenario;
  /** Known active exploitation, not just a disclosure. */
  exploited?: "yes" | "no" | "unknown";
  summary: string;
  /** Plain-language sentence about the finding's effect. */
  impact?: string;
  /** One plain sentence — what this means for a typical client institution of a DFI. */
  portfolioRelevance?: string;
  /** Set by the digest's listing-URL gate: the url is an index page, not the exact entry. */
  urlIsListing?: boolean;
  /** ISO timestamp of the run that first added this url to the catalog. */
  firstSeen?: string;
  /** Which report produced this finding — see OtFinding.scope. */
  scope?: "window" | "deepdive";
}

export interface FiStore {
  updatedAt: string;
  findings: FiFinding[];
}

/** The fi/latest.json pointer — the same shape as the OT pointer, different prefix. */
export type FiLatest = OtLatest;
