/**
 * The FI subject registry — the finance region's pendant to vendors.ts: the curated single
 * source for dossier subjects (deepdive:fi) and the canonical spelling of institutions in
 * window findings. The atlas groups /finance monographs by the slugified `vendor`, and the
 * model writes free text — this registry is the hand-made naming stability the solar
 * universe gets for free (a manufacturer has one spelling; an institution has aliases and
 * compounds).
 *
 * Add a subject before its dossier runs (the registry is the gate, exactly like vendors.ts);
 * add an alias when drift shows up in the catalog. Exact matches only — no fuzzy matching.
 */

/** One dossier subject of the finance region. */
export interface FiSubject {
  /** The canonical name — stamped on the dossier's own findings (config.vendor) and the
   *  canonicalization target for window findings' `vendor`. */
  name: string;
  /** The dossier framing: "vendor" = banking software/rails (advisory/CVE history),
   *  "institution" = a bank, PSP or operator (incident/regulator/press history). Rides the
   *  deep-dive index entry as the optional `kind` chip. */
  kind: "institution" | "vendor";
  /** Exact-match spellings (case-insensitive) mapped to `name` at ingest. */
  aliases?: string[];
}

/** slug → subject. The slug is the dossier folder (`fi/deepdives/<slug>/`) and the atlas's
 *  monograph grouping key. */
export const FI_SUBJECTS: Record<string, FiSubject> = {
  "bank-of-ghana": {
    name: "Bank of Ghana",
    kind: "institution",
    aliases: ["BoG", "Ghana central bank"],
  },
  temenos: { name: "Temenos", kind: "vendor" },
  "mtn-momo": { name: "MTN MoMo", kind: "institution", aliases: ["MTN Mobile Money"] },
  swift: { name: "SWIFT", kind: "vendor" },
  payu: { name: "PayU", kind: "institution", aliases: ["PayU Payments", "PayU India"] },
};

/** The lookup map for window-findings canonicalization: lowercased name/alias → canonical name. */
const CANONICAL = new Map<string, string>();
for (const subject of Object.values(FI_SUBJECTS)) {
  CANONICAL.set(subject.name.toLowerCase(), subject.name);
  for (const alias of subject.aliases ?? []) {
    CANONICAL.set(alias.toLowerCase(), subject.name);
  }
}

/** Canonicalizes a window finding's `vendor`: an exact (case-insensitive) match on a known
 *  name or alias maps to the canonical spelling; everything else passes through untouched —
 *  compounds and unknown institutions are the prompt's job, not fuzzy matching here. */
export function canonicalFiVendor(vendor: string): string {
  return CANONICAL.get(vendor.trim().toLowerCase()) ?? vendor;
}

/** A dossier subject by slug — the registry is the gate: curate the entry before the run
 *  (like vendors.ts). Throws with the known slugs when the subject is undeclared. */
export function fiSubject(slug: string): { slug: string } & FiSubject {
  const subject = FI_SUBJECTS[slug];
  if (!subject) {
    throw new Error(
      `unknown fi deep-dive subject "${slug}" — declare it in subjects.ts first ` +
        `(known: ${Object.keys(FI_SUBJECTS).join(", ")})`,
    );
  }
  return { slug, ...subject };
}
