import { describe, it, expect } from "vitest";
import { vendorFromTitle, vendorOf, vendorSite, vendorStats, VENDOR_SITES } from "../utils/otVendor";

describe("otVendor (mirror of ot_digest/vendors.ts)", () => {
  it("matches vendors in finding titles, multi-word vendors on any word", () => {
    expect(vendorFromTitle("CVE-2026-80304: Sungrow EYE-SV600 logger auth bypass")).toBe("Sungrow");
    expect(vendorFromTitle("SMA Sunny Portal RCE")).toBe("SMA");
    expect(vendorFromTitle("Solis inverter issue")).toBe("Ginlong Solis");
    expect(vendorFromTitle("Ginlong hybrid inverter")).toBe("Ginlong Solis");
    expect(vendorFromTitle("Some unknown device")).toBeNull();
  });

  it("vendorOf prefers the schema-v2 vendor field over the title heuristic", () => {
    expect(vendorOf({ vendor: "Huawei", title: "CVE-2026-99999: Sungrow issue" })).toBe("Huawei");
    expect(vendorOf({ title: "CVE-2026-80304: Sungrow logger" })).toBe("Sungrow");
  });

  it("vendorSite maps canonical vendor names to official sites, unknown -> null", () => {
    expect(vendorSite("SMA")).toBe("https://www.sma.de/");
    expect(vendorSite("Ginlong Solis")).toBe("https://www.ginlong.com/");
    expect(vendorSite("NotAVendor")).toBeNull();
    expect(vendorSite(null)).toBeNull();
    // every site is a real https URL (the term-links rule applies to our own list too)
    for (const site of Object.values(VENDOR_SITES)) {
      expect(site).toMatch(/^https:\/\//);
    }
  });

  it("vendorStats rolls the catalog up per vendor, most findings first", () => {
    const stats = vendorStats([
      { title: "CVE-1: Sungrow a", date: "2026-01-01", product: "P1" },
      { title: "CVE-2: Sungrow b", date: "2026-02-01", product: "P2" },
      { title: "CVE-3: SMA c", date: "2026-03-01" },
      { title: "no vendor here", date: "2026-04-01" },
    ]);
    expect(stats.map((s) => [s.vendor, s.count])).toEqual([
      ["Sungrow", 2],
      ["SMA", 1],
    ]);
    expect(stats[0].latest).toBe("2026-02-01");
    expect(stats[0].products).toEqual(["P1", "P2"]);
  });
});
