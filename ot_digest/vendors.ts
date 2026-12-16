/**
 * The PV vendor universe of the OT digest — SINGLE SOURCE for the vendor list the digest
 * prompt researches, the deep-dive dossier slugs, and (mirrored in website/utils/otVendor.ts)
 * the website's vendor chips and official-site links. Add a vendor here; the website mirror
 * must follow (sync comment there).
 */

/** The vendor's slug — the dossier's S3 folder name (`ot/deepdives/<slug>/`). The website
 *  mirrors this rule (website/utils/otApi.ts slugify) to map catalog vendors to dossiers. */
export const vendorSlug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, "-");

/** Official vendor websites — the corporate domains, not PSIRT pages (advisory permalinks
 *  live in the findings' urls). Never invent an entry: add only domains you verified. */
const VENDOR_SITES: Record<string, string> = {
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

export interface VendorInfo {
  name: string;
  slug: string;
  site: string;
}

export const VENDORS: VendorInfo[] = Object.entries(VENDOR_SITES).map(([name, site]) => ({
  name,
  slug: vendorSlug(name),
  site,
}));

/** The comma-separated vendor list filled into the digest prompt's ${VENDOR_LIST}. */
export const VENDOR_NAMES = VENDORS.map((v) => v.name).join(", ");
