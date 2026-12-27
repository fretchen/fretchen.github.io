/**
 * Unit tests of the FI subject registry (subjects.ts): canonicalization of window findings'
 * vendor free text and the dossier-subject gate — the registry is the curated naming layer
 * behind the atlas's slugified monograph grouping (risky-bits-atlas DATA-CONTRACT.md).
 */
import { describe, expect, it } from "vitest";
import { canonicalFiVendor, fiSubject, FI_SUBJECTS } from "../subjects.js";

describe("canonicalFiVendor (the alias map applied at ingest)", () => {
  it("maps exact aliases to the canonical name, case-insensitively and trimmed", () => {
    expect(canonicalFiVendor("BoG")).toBe("Bank of Ghana");
    expect(canonicalFiVendor("bog")).toBe("Bank of Ghana");
    expect(canonicalFiVendor("  Bank of Ghana ")).toBe("Bank of Ghana");
    expect(canonicalFiVendor("MTN Mobile Money")).toBe("MTN MoMo");
    expect(canonicalFiVendor("PayU India")).toBe("PayU");
  });

  it("passes unknown spellings through untouched — no fuzzy matching", () => {
    expect(canonicalFiVendor("Crédit Mutuel Arkéa")).toBe("Crédit Mutuel Arkéa");
    expect(canonicalFiVendor("Bank of Ghana / GhIPSS and affected client banks")).toBe(
      "Bank of Ghana / GhIPSS and affected client banks",
    );
  });
});

describe("fiSubject (the dossier gate — curate before the run, like vendors.ts)", () => {
  it("resolves a declared subject with slug, canonical name and kind", () => {
    const subject = fiSubject("bank-of-ghana");
    expect(subject).toMatchObject({ slug: "bank-of-ghana", name: "Bank of Ghana", kind: "institution" });
    expect(fiSubject("temenos")).toMatchObject({ name: "Temenos", kind: "vendor" });
  });

  it("throws with the known slugs for an undeclared subject", () => {
    expect(() => fiSubject("goldman-sachs")).toThrow(/declare it in subjects\.ts first.*bank-of-ghana/s);
  });

  it("every registry entry carries the fields the dossier needs", () => {
    for (const [slug, subject] of Object.entries(FI_SUBJECTS)) {
      expect(subject.name.length, slug).toBeGreaterThan(0);
      expect(["institution", "vendor"], slug).toContain(subject.kind);
      expect(slug, subject.name).toBe(subject.name.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
    }
  });
});
