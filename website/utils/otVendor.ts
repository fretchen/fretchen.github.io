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

/** Vendor → count over the catalog, for the "which vendor to watch" summary line. */
export function vendorCounts(titles: string[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const title of titles) {
    const vendor = vendorFromTitle(title);
    if (vendor) {
      counts.set(vendor, (counts.get(vendor) ?? 0) + 1);
    }
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]);
}
