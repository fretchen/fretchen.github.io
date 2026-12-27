/**
 * The per-digest configuration — the package's engine (buyer.ts, agent.ts, store.ts,
 * digest.ts) is sector-agnostic; everything sector-specific lives here as a DigestConfig.
 * Adding a digest = adding a prompt (prompts/<name>.md), a config entry and an entry file —
 * the OT digest (bi-weekly, solar) and the FI digest (bi-weekly, DFI client financial
 * institutions) are the two current instances.
 */
import type { AgentTool } from "@fretchen/notes";
import { fillPrompt } from "./prompt.js";
import { DIGEST_PROMPT_MD } from "./prompt.generated.js";
import { FI_DIGEST_PROMPT_MD } from "./fi-prompt.generated.js";
import { canonicalFiVendor } from "./subjects.js";
import type { DigestFinding } from "./store.js";

export interface DigestConfig {
  /** The digest's id — the S3 prefix (`<id>/`), the store keys and the log name. */
  id: "ot" | "fi";
  /** The rendered digest's title, e.g. "PV Inverter Security Digest". */
  title: string;
  /** Reporting window in days (bi-weekly: 14). */
  windowDays: number;
  /** The per-digest report_finding tool the agent commits findings with during research —
   *  one finding per call. Field descriptions here stay SHORT (the serialized tool menu is
   *  byte-capped by the llm seller, MAX_TOOLS_BYTES); the long semantics live in the prompt. */
  findingTool: AgentTool;
  /** The listing-URL gate (agent.ts): index pages a finding must not cite as its entry. */
  listingUrls: Set<string>;
  /** Plain-language render labels for the digest's weakness enum (raw values are jargon). */
  weaknessLabels: Record<string, string>;
  /** Sector-specific render tags appended to a finding's tag line (fi: layer, region,
   *  evidence quality; the base tags — weakness label, severity, fleet, exploited — are
   *  generic). Null for digests without extras. */
  extraTags?: (f: DigestFinding) => string[];
  /** The fully-filled system prompt (template + today + known-catalog context + memory). */
  fillPrompt: (today: string, known?: string, memory?: string) => string;
  /** Which report this config produces — stamped onto every finding at ingest ("window" for
   *  the periodic digests; "deepdive" for manual vendor deep-dives). Default "window". */
  scope?: "window" | "deepdive";
  /** The vendor of a deep-dive — stamped onto every finding at ingest, never trusted from the
   *  model: the dossier's S3 slug and the website's vendor view derive from it (a model-written
   *  "SMA Solar Technology AG" would not match the slug "sma"). Absent for the window digests. */
  vendor?: string;
  /** The research instruction (the loop's first user message). Default: the window digest's
   *  "last N days" wording; a deep-dive overrides it with its all-time dossier task. */
  taskMessage?: (asOf: string, ctx: { candidates?: string }) => string;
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

const OT_WEAKNESSES = ["identity", "ota", "cloud", "local", "exposure", "unknown"] as const;

/** OWASP OT Top 10 2025 codes (ot.owasp.org/v/2025) — the enum the OT prompt contracts on.
 *  Labels are MIRRORED in website/utils/otApi.ts (OT_TOP10_LABELS) — keep in sync. */
export const OT_TOP10 = ["OT-1", "OT-2", "OT-3", "OT-4", "OT-5", "OT-6", "OT-7", "OT-8", "OT-9", "OT-10"] as const;

/** Plain-language labels for the OT Top 10 codes — the raw codes are jargon for the audience. */
export const OT_TOP10_LABELS: Record<(typeof OT_TOP10)[number], string> = {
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

/** The OT report_finding tool — one verified finding per call, committed during research.
 *  Descriptions stay terse: the serialized tool menu must fit the llm seller's byte cap; the
 *  field semantics (plain-language rules, citation discipline) live in prompts/digest.md. */
const otFindingTool: AgentTool = {
  type: "function",
  function: {
    name: "report_finding",
    description:
      "Commit verified findings for the digest — up to 3 per call, in the same message as " +
      "the results that confirmed them, never deferred: there is no write-up phase. " +
      "Findings ride this tool, never the final answer.",
    parameters: {
      type: "object",
      properties: {
        findings: {
          type: "array",
          maxItems: 3,
          items: {
            type: "object",
            properties: {
              title: {
                type: "string",
                description:
                  "IDs verbatim first (comma-separated for a batch), then a plain headline naming vendor and product.",
              },
              vendor: {
                type: "string",
                description: 'The manufacturer, e.g. Sungrow. "multiple" only if truly mixed.',
              },
              product: { type: "string", description: 'The affected product/model, e.g. "EYE-SV600 data logger".' },
              severity: {
                type: "string",
                enum: ["serious", "moderate", "minor"],
                description: "Plain-language judgement as a word — no numbers, no CVSS.",
              },
              source: { type: "string", description: "e.g. NVD / CISA / Forescout Vedere Labs." },
              url: { type: "string", description: "Permalink of the exact entry — never a listing page." },
              date: { type: "string", description: "Publication date, YYYY-MM-DD." },
              weakness: {
                type: "string",
                enum: [...OT_WEAKNESSES],
                description: "The weakness class (see the prompt for their meanings).",
              },
              otTop10: {
                type: "string",
                enum: [...OT_TOP10],
                description:
                  "The OWASP OT Top 10 2025 category (ot.owasp.org/v/2025) this finding exemplifies — the single best fit. Optional.",
              },
              fleetScenario: {
                enum: [true, false, "unclear"],
                description: "Whether a coordinated fleet/blackout scenario is conceivable.",
              },
              exploited: {
                type: "string",
                enum: ["yes", "no", "unknown"],
                description: "Known active exploitation, not just a disclosure.",
              },
              summary: { type: "string", description: "2-3 sentence factual assessment." },
              impact: {
                type: "string",
                description: "Optional: one plain sentence — what an attacker could do, with the precondition.",
              },
            },
            required: [
              "title",
              "vendor",
              "product",
              "severity",
              "source",
              "url",
              "date",
              "weakness",
              "fleetScenario",
              "exploited",
              "summary",
            ],
          },
        },
      },
      required: ["findings"],
    },
  },
};

export const otConfig: DigestConfig = {
  id: "ot",
  title: "PV Inverter Security Digest",
  windowDays: 14,
  findingTool: otFindingTool,
  listingUrls: OT_LISTING_URLS,
  weaknessLabels: OT_WEAKNESS_LABELS,
  fillPrompt: (today, known, memory) =>
    fillPrompt(DIGEST_PROMPT_MD, today, 14, known, memory, undefined, "the sector's operators"),
  // The OT contract's required fields are the generic shape digest.ts already checks.
  validateFinding: () => {},
};

// --- The FI digest (bi-weekly, DFI client financial institutions) -------------------------------

/** The FI-specific finding fields — bounded enums from the prompt's JSON contract. */
export interface FiFinding extends DigestFinding {
  layer: "transfer-rail" | "client-software" | "institution-incident" | "vendor-report";
  region: "africa" | "south-east-east-asia" | "eastern-europe-eap" | "mena" | "latin-america" | "global";
  institutionType: "commercial-bank" | "mfi" | "psp" | "fintech" | "mobile-money" | "transfer-rail" | "multiple";
  evidenceQuality: "verified-advisory" | "press-report";
  systemicScenario: "fraudulent-disbursement" | "correlated-vendor-risk" | "portfolio-outage" | "none" | "unclear";
  /** One plain sentence — what this means for a typical client institution of a DFI. */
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

const FI_WEAKNESSES = ["identity", "software", "third-party", "protocol", "fraud"] as const;

/** The FI report_finding tool — one verified finding per call, committed during research.
 *  The fi enums are enforced here (and by fiConfig.validateFinding); the semantics of each
 *  field live in prompts/fi-digest.md. */
const fiFindingTool: AgentTool = {
  type: "function",
  function: {
    name: "report_finding",
    description:
      "Commit verified findings for the digest — up to 3 per call, in the same message as " +
      "the results that confirmed them, never deferred: there is no write-up phase. " +
      "Findings ride this tool, never the final answer.",
    parameters: {
      type: "object",
      properties: {
        findings: {
          type: "array",
          maxItems: 3,
          items: {
            type: "object",
            properties: {
              title: {
                type: "string",
                description:
                  "IDs verbatim first where they exist, then a plain headline naming organization and product.",
              },
              vendor: {
                type: "string",
                description: 'The affected organization or vendor; "multiple" only if truly mixed.',
              },
              product: {
                type: "string",
                description: 'The affected product/rail/service, e.g. "Temenos Transact", "MTN MoMo".',
              },
              layer: {
                type: "string",
                enum: [...FI_LAYERS],
                description: "Which of the four monitored layers (see the prompt).",
              },
              region: {
                type: "string",
                enum: [...FI_REGIONS],
                description: 'The affected DFI market region; "global" if not region-specific.',
              },
              institutionType: {
                type: "string",
                enum: [...FI_INSTITUTION_TYPES],
                description: "The affected institution type.",
              },
              evidenceQuality: {
                type: "string",
                enum: [...FI_EVIDENCE],
                description: "A vendor/CERT/regulator advisory is verified; press and leak trackers are press reports.",
              },
              systemicScenario: {
                type: "string",
                enum: [...FI_SYSTEMIC],
                description: "Which systemic scenario this feeds for a DFI client portfolio.",
              },
              severity: {
                type: "string",
                enum: ["serious", "moderate", "minor"],
                description: "Plain-language judgement as a word — no numbers, no CVSS.",
              },
              source: { type: "string", description: "e.g. NVD / CISA / SWIFT CSP / Group-IB / TechCabal." },
              url: { type: "string", description: "Permalink of the exact entry — never a listing page." },
              date: { type: "string", description: "Publication date, YYYY-MM-DD." },
              weakness: {
                type: "string",
                enum: [...FI_WEAKNESSES],
                description: "The vulnerability class (see the prompt for their meanings).",
              },
              exploited: {
                type: "string",
                enum: ["yes", "no", "unknown"],
                description: "Known active exploitation, not just a disclosure.",
              },
              summary: { type: "string", description: "2-3 sentence factual assessment." },
              portfolioRelevance: {
                type: "string",
                description: "One plain sentence — what this means for a typical client institution of a DFI.",
              },
              impact: {
                type: "string",
                description: "Optional: one plain sentence — what an attacker could do, with the precondition.",
              },
            },
            required: [
              "title",
              "vendor",
              "product",
              "layer",
              "region",
              "institutionType",
              "evidenceQuality",
              "systemicScenario",
              "severity",
              "source",
              "url",
              "date",
              "weakness",
              "exploited",
              "summary",
              "portfolioRelevance",
            ],
          },
        },
      },
      required: ["findings"],
    },
  },
};

export const fiConfig: DigestConfig = {
  id: "fi",
  title: "DFI Client FI Security Digest",
  windowDays: 14,
  findingTool: fiFindingTool,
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
  fillPrompt: (today, known, memory) =>
    fillPrompt(FI_DIGEST_PROMPT_MD, today, 14, known, memory, undefined, "DFI client institutions"),
  validateFinding: (f) => {
    const fi = f as FiFinding;
    // Monograph grouping (risky-bits-atlas DATA-CONTRACT.md) keys on the slugified vendor,
    // and the model writes free text — canonicalize known aliases first (subjects.ts is
    // the curated registry; unknown spellings pass through, compounds are the prompt's job).
    if (typeof fi.vendor === "string") {
      fi.vendor = canonicalFiVendor(fi.vendor);
    }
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
