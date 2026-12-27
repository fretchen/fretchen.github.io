/**
 * The PV vendor universe of the OT digest — SINGLE SOURCE for the vendor list the digest
 * prompt researches (${VENDOR_LIST}) and the deep-dive dossier slugs. The frontend that once
 * consumed the official-site links lives in risky-bits-atlas now; nothing here mirrors into
 * any other repo. Add a vendor here in canonical spelling.
 */

/** The vendor's slug — the dossier's S3 folder name (`ot/deepdives/<slug>/`). riskybitsatlas.eu
 *  maps catalog vendors to dossiers with the same rule. */
export const vendorSlug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, "-");

/** The universe in canonical spelling — the comma-separated list filled into the digest
 *  prompt's ${VENDOR_LIST}. */
const VENDOR_UNIVERSE: string[] = [
  "Sungrow",
  "SMA",
  "Huawei",
  "Growatt",
  "Deye",
  "APsystems",
  "Hoymiles",
  "Fronius",
  "GoodWe",
  "Ginlong Solis",
  "Solarman",
];

export const VENDOR_NAMES = VENDOR_UNIVERSE.join(", ");
