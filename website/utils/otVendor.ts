/**
 * Display-only vendor data. VENDOR_SITES is MIRRORED from ot_digest/vendors.ts (VENDORS) —
 * the single source lives there (prompt vendor list + deep-dive slugs); keep the two in sync,
 * no cross-package import by design. The finding schema has no vendor field (deliberately,
 * for now), but the model puts the vendor in the title ("CVE-2026-80304: Sungrow EYE-SV600 …"),
 * so titles are matched against the vendor keywords. No match → null → the page renders no
 * chip (harmless).
 */
export const VENDOR_SITES: Record<string, string> = {
  Sungrow: "https://www.sungrowpower.com/",
  SMA: "https://www.sma.de/",
  Huawei: "https://solar.huawei.com/",
  Growatt: "https://www.growatt.com/",
  Deye: "https://www.deyeinverter.com/",
  APsystems: "https://www.apsystems.com/",
  Hoymiles: "https://www.hoymiles.com/",
  Fronius: "https://www.fronius.com/",
  GoodWe: "https://www.goodwe.com/",
  "Ginlong Solis": "https://www.ginlong.com/",
  Solarman: "https://www.solarmanpv.com/",
};

/** Title keyword (lowercase, one word) -> canonical vendor name. Multi-word vendors match on
 *  any of their words, so "Ginlong Solis" still matches a title saying only "Solis". */
const VENDOR_BY_KEYWORD = new Map<string, string>();
for (const name of Object.keys(VENDOR_SITES)) {
  for (const word of name.split(" ")) {
    VENDOR_BY_KEYWORD.set(word.toLowerCase(), name);
  }
}

export function vendorFromTitle(title: string): string | null {
  const lower = title.toLowerCase();
  for (const [keyword, name] of VENDOR_BY_KEYWORD) {
    if (lower.includes(keyword)) {
      return name;
    }
  }
  return null;
}

/** The finding's vendor: schema-v2 field first, title heuristic as fallback for older entries. */
export function vendorOf(f: { vendor?: string; title: string }): string | null {
  return f.vendor ?? vendorFromTitle(f.title);
}

/** The vendor's official website (corporate domain), or null when the vendor is unknown. */
export function vendorSite(vendor: string | null): string | null {
  return vendor ? (VENDOR_SITES[vendor] ?? null) : null;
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
