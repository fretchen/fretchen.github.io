/**
 * The per-digest configuration — the package's engine (buyer.ts, agent.ts, store.ts,
 * digest.ts) is sector-agnostic; everything sector-specific lives here as a DigestConfig.
 * Adding a digest = adding a prompt (prompts/<name>.md), a config entry and an entry file —
 * the OT digest (bi-weekly, solar) and the FI digest (monthly, KfW client financial
 * institutions) are the two current instances.
 */
import { fillPrompt } from "./prompt.js";
import { DIGEST_PROMPT_MD } from "./prompt.generated.js";
import { FI_DIGEST_PROMPT_MD } from "./fi-prompt.generated.js";
import type { DigestFinding } from "./store.js";

export interface DigestConfig {
  /** The digest's id — the S3 prefix (`<id>/`), the store keys and the log name. */
  id: "ot" | "fi";
  /** The rendered digest's title, e.g. "PV Inverter Security Digest". */
  title: string;
  /** Reporting window in days (bi-weekly: 14, monthly: 30). */
  windowDays: number;
  /** Bounds the final answer for the LLM seller's 40 s completion limit. */
  maxFindings: number;
  /** The listing-URL gate (agent.ts): index pages a finding must not cite as its entry. */
  listingUrls: Set<string>;
  /** Plain-language render labels for the digest's weakness enum (raw values are jargon). */
  weaknessLabels: Record<string, string>;
  /** Sector-specific render tags appended to a finding's tag line (fi: layer, region,
   *  evidence quality; the base tags — weakness label, severity, fleet, exploited — are
   *  generic). Null for digests without extras. */
  extraTags?: (f: DigestFinding) => string[];
  /** The fully-filled system prompt (template + today + known-catalog context). */
  fillPrompt: (today: string, known?: string) => string;
  /** Sector-specific required-field validation, run at ingest after the generic shape
   *  checks — throws on a finding the artifact must not accept. */
  validateFinding: (f: DigestFinding) => void;
}

// --- The OT digest (bi-weekly, PV inverter / solar) --------------------------------------------

/** Plain-language label for the OT weakness classes — the raw enum is jargon for the audience. */
export const OT_WEAKNESS_LABELS: Record<string, string> = {
  identity: "authentication",
  ota: "firmware/update path",
  cloud: "cloud platform",
  local: "local interface",
  exposure: "internet exposure",
  unknown: "uncategorized",
};

const OT_LISTING_URLS = new Set([
  "https://www.forescout.com/blog",
  "https://www.forescout.com/research-labs",
  "https://www.bitdefender.com/blog/labs",
  "https://jakkaru.de/de/insights",
  "https://www.cisa.gov/news-events/ics-advisories",
  "https://www.cisa.gov/known-exploited-vulnerabilities-catalog",
  "https://www.bsi.bund.de",
]);

export const otConfig: DigestConfig = {
  id: "ot",
  title: "PV Inverter Security Digest",
  windowDays: 14,
  maxFindings: 10,
  listingUrls: OT_LISTING_URLS,
  weaknessLabels: OT_WEAKNESS_LABELS,
  fillPrompt: (today, known) => fillPrompt(DIGEST_PROMPT_MD, today, 14, 10, known),
  // The OT contract's required fields are the generic shape digest.ts already checks.
  validateFinding: () => {},
};

// --- The FI digest (monthly, KfW client financial institutions) -------------------------------

/** The FI-specific finding fields — bounded enums from the prompt's JSON contract. */
export interface FiFinding extends DigestFinding {
  layer: "transfer-rail" | "client-software" | "institution-incident" | "vendor-report";
  region: "africa" | "south-east-east-asia" | "eastern-europe-eap" | "mena" | "latin-america" | "global";
  institutionType: "commercial-bank" | "mfi" | "psp" | "fintech" | "mobile-money" | "transfer-rail" | "multiple";
  evidenceQuality: "verified-advisory" | "press-report";
  systemicScenario: "fraudulent-disbursement" | "correlated-vendor-risk" | "portfolio-outage" | "none" | "unclear";
  /** One plain sentence — what this means for a typical KfW client institution. */
  portfolioRelevance?: string;
}

const FI_LAYERS: FiFinding["layer"][] = ["transfer-rail", "client-software", "institution-incident", "vendor-report"];
const FI_REGIONS: FiFinding["region"][] = [
  "africa",
  "south-east-east-asia",
  "eastern-europe-eap",
  "mena",
  "latin-america",
  "global",
];
const FI_INSTITUTION_TYPES: FiFinding["institutionType"][] = [
  "commercial-bank",
  "mfi",
  "psp",
  "fintech",
  "mobile-money",
  "transfer-rail",
  "multiple",
];
const FI_EVIDENCE: FiFinding["evidenceQuality"][] = ["verified-advisory", "press-report"];
const FI_SYSTEMIC: FiFinding["systemicScenario"][] = [
  "fraudulent-disbursement",
  "correlated-vendor-risk",
  "portfolio-outage",
  "none",
  "unclear",
];

/** Plain-language render labels — the fi enums' raw values are for machines. */
const FI_LAYER_LABELS: Record<FiFinding["layer"], string> = {
  "transfer-rail": "transfer rail",
  "client-software": "client software stack",
  "institution-incident": "institution incident",
  "vendor-report": "vendor/threat-actor report",
};
const FI_REGION_LABELS: Record<FiFinding["region"], string> = {
  africa: "Africa",
  "south-east-east-asia": "South/Southeast/East Asia",
  "eastern-europe-eap": "Eastern Europe/Eastern Partnership",
  mena: "MENA",
  "latin-america": "Latin America",
  global: "global",
};
const FI_EVIDENCE_LABELS: Record<FiFinding["evidenceQuality"], string> = {
  "verified-advisory": "verified advisory",
  "press-report": "press report",
};

const FI_LISTING_URLS = new Set([
  "https://www.cisa.gov/news-events/ics-advisories",
  "https://www.cisa.gov/known-exploited-vulnerabilities-catalog",
  "https://www.bsi.bund.de",
  // Press homepages are index pages by definition — the model must cite the article.
  "https://www.techcabal.com",
  "https://technext24.com",
  "https://www.thedailystar.net",
]);

export const fiConfig: DigestConfig = {
  id: "fi",
  title: "KfW Client FI Security Digest",
  windowDays: 30,
  maxFindings: 10,
  listingUrls: FI_LISTING_URLS,
  weaknessLabels: {
    identity: "identity/access",
    software: "update/software path",
    "third-party": "third-party/cloud",
    protocol: "protocol/switch",
    fraud: "fraud/business logic",
  },
  extraTags: (f) => {
    const fi = f as FiFinding;
    const tags = [];
    if (fi.layer) {
      tags.push(FI_LAYER_LABELS[fi.layer] ?? fi.layer);
    }
    if (fi.region) {
      tags.push(FI_REGION_LABELS[fi.region] ?? fi.region);
    }
    if (fi.evidenceQuality) {
      tags.push(FI_EVIDENCE_LABELS[fi.evidenceQuality] ?? fi.evidenceQuality);
    }
    return tags;
  },
  fillPrompt: (today, known) => fillPrompt(FI_DIGEST_PROMPT_MD, today, 30, 10, known),
  validateFinding: (f) => {
    const fi = f as FiFinding;
    const required: [string, unknown[]][] = [
      ["layer", FI_LAYERS],
      ["region", FI_REGIONS],
      ["institutionType", FI_INSTITUTION_TYPES],
      ["evidenceQuality", FI_EVIDENCE],
      ["systemicScenario", FI_SYSTEMIC],
    ];
    for (const [field, allowed] of required) {
      const value = fi[field as keyof FiFinding];
      if (typeof value !== "string" || !allowed.includes(value)) {
        throw new Error(
          `fi finding has invalid ${field} "${String(value)}" — the artifact must not accept it (${JSON.stringify(f).slice(0, 200)})`,
        );
      }
    }
  },
};

/** Config lookup by digest id (dev.ts, scripts, cron entries). */
export const digestConfigs = { ot: otConfig, fi: fiConfig } as const;
export type DigestId = keyof typeof digestConfigs;
