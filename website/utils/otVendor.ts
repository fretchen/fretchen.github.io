/**
 * Display-only vendor extraction from a finding title — the finding schema has no vendor
 * field (deliberately, for now), but the model puts the vendor in the title
 * ("CVE-2026-80304: Sungrow EYE-SV600 …"). The list mirrors the vendor PSIRT list in the
 * digest agent's prompt (ot_digest/agent.ts) — if that list grows, grow this one too.
 * No match → null → the page renders no chip (harmless).
 */
const KNOWN_VENDORS = [
  "Sungrow",
  "Huawei",
  "Fronius",
  "SMA",
  "Growatt",
  "Deye",
  "APsystems",
  "Hoymiles",
  "GoodWe",
  "Ginlong",
  "Solis",
  "Solarman",
] as const;

export function vendorFromTitle(title: string): string | null {
  const lower = title.toLowerCase();
  for (const vendor of KNOWN_VENDORS) {
    if (lower.includes(vendor.toLowerCase())) {
      return vendor;
    }
  }
  return null;
}

/** The finding's vendor: schema-v2 field first, title heuristic as fallback for older entries. */
export function vendorOf(f: { vendor?: string; title: string }): string | null {
  return f.vendor ?? vendorFromTitle(f.title);
}

export interface VendorStat {
  vendor: string;
  count: number;
  /** YYYY-MM-DD of the vendor's newest finding in the catalog. */
  latest: string;
  /** Distinct affected products, when the findings carry them. */
  products: string[];
}

/** Per-vendor roll-up over the whole catalog — the "is this a pattern for this vendor?" answer
 *  lives on the /ot page, not in the agent's narrative (keeps the agent lean). */
export function vendorStats(
  findings: { vendor?: string; title: string; date: string; product?: string }[],
): VendorStat[] {
  const byVendor = new Map<string, VendorStat>();
  for (const f of findings) {
    const vendor = vendorOf(f);
    if (!vendor) continue;
    const stat = byVendor.get(vendor) ?? { vendor, count: 0, latest: "", products: [] };
    stat.count++;
    if (f.date > stat.latest) stat.latest = f.date;
    if (f.product && !stat.products.includes(f.product)) stat.products.push(f.product);
    byVendor.set(vendor, stat);
  }
  return [...byVendor.values()].sort((a, b) => b.count - a.count || b.latest.localeCompare(a.latest));
}
