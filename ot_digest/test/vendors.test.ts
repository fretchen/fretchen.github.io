import { describe, it, expect } from "vitest";
import { VENDORS, VENDOR_NAMES, vendorSlug } from "../vendors.js";
import { fillPrompt } from "../prompt.js";
import { DIGEST_PROMPT_MD } from "../prompt.generated.js";

describe("vendors.ts — the single-source vendor universe", () => {
  it("carries the known PV vendors with unique names and slugs", () => {
    const names = VENDORS.map((v) => v.name);
    expect(new Set(names).size).toBe(names.length);
    const slugs = VENDORS.map((v) => v.slug);
    expect(new Set(slugs).size).toBe(slugs.length);
    for (const expected of ["Sungrow", "SMA", "Huawei", "Fronius", "Growatt", "Solarman"]) {
      expect(names).toContain(expected);
    }
  });

  it("derives slugs with the shared rule (lowercase, non-alphanum -> '-')", () => {
    expect(vendorSlug("Sungrow")).toBe("sungrow");
    expect(vendorSlug("Ginlong Solis")).toBe("ginlong-solis");
    expect(vendorSlug("APsystems")).toBe("apsystems");
    for (const v of VENDORS) {
      expect(v.slug).toBe(vendorSlug(v.name));
      expect(v.site).toMatch(/^https:\/\//);
    }
  });

  it("VENDOR_NAMES joins every vendor name for the prompt's ${VENDOR_LIST}", () => {
    for (const v of VENDORS) {
      expect(VENDOR_NAMES).toContain(v.name);
    }
    expect(VENDOR_NAMES.split(", ").length).toBe(VENDORS.length);
  });

  it("fillPrompt fills ${VENDOR_LIST} in the digest prompt and leaves no placeholder", () => {
    const filled = fillPrompt(DIGEST_PROMPT_MD, "2026-12-15", 14);
    expect(filled).toContain(`Vendors: ${VENDOR_NAMES}.`);
    expect(filled).toContain("Sungrow, SMA, Huawei");
    expect(filled).not.toContain("${VENDOR_LIST}");
  });
});
