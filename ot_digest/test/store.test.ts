import { describe, it, expect } from "vitest";
import {
  dedupeCatalog,
  digestJsonKey,
  digestMdKey,
  extractIds,
  normalizeUrlKey,
  loadStore,
  mergeFindings,
  STORE_KEY,
  type DigestFinding,
  type OtStore,
} from "../store.js";
import { MemoryStore } from "./memoryStore.js";

const finding = (url: string, extra: Partial<DigestFinding> = {}): DigestFinding => ({
  title: "Sungrow iSolarCloud admin bypass",
  source: "NVD",
  url,
  date: "2026-10-07",
  weakness: "identity",
  fleetScenario: "unclear",
  summary: "Admin bypass in the cloud platform.",
  ...extra,
});

describe("key helpers", () => {
  it("sanitizes colons out of the run stamp", () => {
    const runAt = "2026-11-28T13:45:15.628Z";
    expect(digestJsonKey(runAt)).toBe("ot/digests/2026-11-28T13-45-15.628Z.json");
    expect(digestMdKey(runAt)).toBe("ot/digests/2026-11-28T13-45-15.628Z.md");
  });
});

describe("mergeFindings", () => {
  const empty: OtStore = { updatedAt: "", findings: [] };

  it("stamps firstSeen and updates the stand", () => {
    const { next, added } = mergeFindings(
      empty,
      [finding("https://nvd.nist.gov/vuln/detail/CVE-2026-80304")],
      "2026-11-28T10:00:00Z",
    );
    expect(added).toHaveLength(1);
    expect(next.updatedAt).toBe("2026-11-28T10:00:00Z");
    expect(next.findings[0].firstSeen).toBe("2026-11-28T10:00:00Z");
  });

  it("dedupes by url across runs — a repeated finding is not new", () => {
    const first = mergeFindings(empty, [finding("https://nvd.nist.gov/vuln/detail/CVE-1")], "2026-11-01T08:00:00Z");
    const second = mergeFindings(
      first.next,
      [
        finding("https://nvd.nist.gov/vuln/detail/CVE-1", { title: "same CVE, later wording" }),
        finding("https://jakkaru.de/de/insights/report"),
      ],
      "2026-11-15T08:00:00Z",
    );
    expect(second.added).toHaveLength(1);
    expect(second.added[0].url).toBe("https://jakkaru.de/de/insights/report");
    expect(second.next.findings).toHaveLength(2);
    // the older finding keeps its original firstSeen
    expect(second.next.findings[0].firstSeen).toBe("2026-11-01T08:00:00Z");
  });

  it("extracts advisory ids as identity keys: uppercase, deduped, in order", () => {
    expect(extractIds("CVE-2026-80304 and cve-2026-80305, again CVE-2026-80304 (CVE-2026-80310)")).toEqual([
      "CVE-2026-80304",
      "CVE-2026-80305",
      "CVE-2026-80310",
    ]);
    expect(extractIds("no ids here https://example.org/report")).toEqual([]);
  });

  it("extracts the non-CVE advisory families (VDE, ICSA, DIVD, GHSA, CIAD) too", () => {
    expect(extractIds("VDE-2025-010, ICSA-25-072-12, DIVD-2026-00009, GHSA-abcd-1234-wxyz and ciad-2026-0062")).toEqual(
      ["VDE-2025-010", "ICSA-25-072-12", "DIVD-2026-00009", "GHSA-ABCD-1234-WXYZ", "CIAD-2026-0062"],
    );
    // near-misses must not match (no false identity keys)
    expect(extractIds("CVE-2026-803 (too short), VDE-2025-1x, GHSA-short")).toEqual([]);
  });

  it("normalizes url keys: lowercase host, tracking params and fragment dropped, trailing slash — but the identity query kept", () => {
    expect(normalizeUrlKey("HTTPS://WWW.Example.ORG/report?utm_source=x#frag")).toBe("https://www.example.org/report/");
    expect(normalizeUrlKey("https://example.org")).toBe("https://example.org/");
    // the query can BE the identity (cve.org/CVERecord?id=…, cert-in …?VLCODE=…) — keep it
    expect(normalizeUrlKey("https://www.cve.org/CVERecord?id=CVE-2021-4459")).toBe(
      "https://www.cve.org/CVERecord/?id=CVE-2021-4459",
    );
    expect(normalizeUrlKey("https://www.cve.org/CVERecord?id=CVE-2021-4459")).not.toBe(
      normalizeUrlKey("https://www.cve.org/CVERecord?id=CVE-2026-80306"),
    );
    expect(
      normalizeUrlKey(
        "https://www.cert-in.org.in/s2cMainServlet?VLCODE=CIAD-2026-0058&utm_source=x&pageid=PUBVLNOTES02",
      ),
    ).toBe("https://www.cert-in.org.in/s2cMainServlet/?VLCODE=CIAD-2026-0058&pageid=PUBVLNOTES02");
    expect(normalizeUrlKey("not a url")).toBe("not a url");
  });

  it("keeps distinct query-identity permalinks as distinct entities (cve.org CVERecord)", () => {
    const a = finding("https://www.cve.org/CVERecord?id=CVE-2021-4459", {
      title: "VDE-2025-066 — SMA Sunny Boy traversal",
    });
    const b = finding("https://www.cve.org/CVERecord?id=CVE-2026-80306", { title: "CVE-2026-80306 — Sungrow logger" });
    const { next } = mergeFindings(empty, [a, b], "2026-12-13T08:00:00Z");
    expect(next.findings).toHaveLength(2); // NOT merged — different records
  });

  it("dedupes id-less findings by normalized url (utm/trailing-slash variants merge)", () => {
    const first = mergeFindings(
      empty,
      [finding("https://www.forescout.com/blog/report?utm_source=newsletter")],
      "2026-11-28T08:00:00Z",
    );
    const second = mergeFindings(
      first.next,
      [finding("https://www.forescout.com/blog/report/", { summary: "Updated wording." })],
      "2026-12-06T08:00:00Z",
    );
    expect(second.added).toHaveLength(0);
    expect(second.updated).toHaveLength(1);
    expect(second.next.findings).toHaveLength(1);
    expect(second.next.findings[0].summary).toBe("Updated wording.");
  });

  it("treats the same advisory id under different canonical urls as one entity (VDE)", () => {
    const first = mergeFindings(
      empty,
      [
        finding("https://certvde.com/en/advisories/VDE-2025-010", {
          title: "VDE-2025-010 — SMA portal demo escalation",
        }),
      ],
      "2026-11-28T08:00:00Z",
    );
    const second = mergeFindings(
      first.next,
      [finding("https://example.org/mirror/advisory", { title: "VDE-2025-010 — mirrored advisory" })],
      "2026-12-06T08:00:00Z",
    );
    expect(second.added).toHaveLength(0);
    expect(second.next.findings).toHaveLength(1);
    expect(second.next.findings[0].cveIds).toEqual(["VDE-2025-010"]);
  });

  it("treats the same CVE under a different canonical url as the same entity, not a new card", () => {
    const first = mergeFindings(
      empty,
      [
        finding("https://nvd.nist.gov/vuln/detail/CVE-2026-80304", {
          title: "CVE-2026-80304: Sungrow logger auth bypass",
          vendor: "Sungrow",
          severity: "serious",
        }),
      ],
      "2026-11-28T08:00:00Z",
    );
    // the DIVD CSIRT permalink of the same record — the observed duplicate
    const second = mergeFindings(
      first.next,
      [
        finding("https://csirt.divd.nl/cves/CVE-2026-80304/", {
          title: "CVE-2026-80304 — Sungrow EYE-SV600 logger auth bypass",
          vendor: "Sungrow",
          product: "EYE-SV600 data logger",
          severity: "serious",
          summary: "Newer assessment of the same record.",
        }),
      ],
      "2026-12-06T08:00:00Z",
    );
    expect(second.added).toHaveLength(0);
    expect(second.updated).toHaveLength(1);
    expect(second.next.findings).toHaveLength(1);
    // newest wins, except firstSeen (the original report)
    expect(second.next.findings[0].summary).toBe("Newer assessment of the same record.");
    expect(second.next.findings[0].firstSeen).toBe("2026-11-28T08:00:00Z");
    expect(second.next.findings[0].url).toBe("https://csirt.divd.nl/cves/CVE-2026-80304/");
  });

  it("merges a batch that partially overlaps a catalogued card, unioning the ids", () => {
    const first = mergeFindings(
      empty,
      [finding("https://nvd.nist.gov/vuln/detail/CVE-2026-80304", { title: "CVE-2026-80304: Sungrow logger" })],
      "2026-11-28T08:00:00Z",
    );
    const second = mergeFindings(
      first.next,
      [
        finding("https://csirt.divd.nl/cves/CVE-2026-80304/", {
          title: "CVE-2026-80304, CVE-2026-80306: Sungrow logger batch",
        }),
      ],
      "2026-12-06T08:00:00Z",
    );
    expect(second.next.findings).toHaveLength(1);
    expect(second.next.findings[0].cveIds).toEqual(["CVE-2026-80304", "CVE-2026-80306"]);
  });

  it("keeps the url fallback for id-less findings (research reports)", () => {
    const first = mergeFindings(empty, [finding("https://www.forescout.com/blog/report")], "2026-11-28T08:00:00Z");
    const second = mergeFindings(
      first.next,
      [finding("https://www.forescout.com/blog/report", { summary: "Updated wording." })],
      "2026-12-06T08:00:00Z",
    );
    expect(second.added).toHaveLength(0);
    expect(second.updated).toHaveLength(1);
    expect(second.next.findings[0].summary).toBe("Updated wording.");
  });
});

describe("dedupeCatalog", () => {
  /** The observed live-store shape: the DIVD batch stored twice, under NVD urls first
   *  (2026-11-28 run) and under CVE.org/DIVD urls later (2026-12-06 run), plus one
   *  ICSA advisory. */
  const cve = (id: string, url: string, firstSeen: string, over: Partial<DigestFinding> = {}): DigestFinding => ({
    title: `${id}: Sungrow EYE-SV600 logger issue`,
    vendor: "Sungrow",
    product: "EYE-SV600 data logger",
    source: "NVD",
    url,
    date: "2026-11-30",
    weakness: "local",
    fleetScenario: "unclear",
    summary: `Assessment of ${id}.`,
    firstSeen,
    ...over,
  });

  it("merges duplicate entries: newest fields win, oldest firstSeen survives", () => {
    const catalog: DigestFinding[] = [
      cve("CVE-2026-80304", "https://nvd.nist.gov/vuln/detail/CVE-2026-80304", "2026-11-28T08:00:00Z"),
      cve("CVE-2026-80305", "https://nvd.nist.gov/vuln/detail/CVE-2026-80305", "2026-11-28T08:00:00Z"),
      cve("CVE-2026-80304", "https://csirt.divd.nl/cves/CVE-2026-80304/", "2026-12-06T08:00:00Z", {
        summary: "Newer assessment of 80304.",
      }),
      {
        title: "ICSA-26-323-03: Integer underflow in libumqtt (CVE-2026-12517)",
        source: "CISA ICS",
        url: "https://www.cisa.gov/news-events/ics-advisories/icsa-26-323-03",
        date: "2026-11-19",
        weakness: "local",
        fleetScenario: "unclear",
        summary: "Advisory.",
        firstSeen: "2026-11-28T08:00:00Z",
      },
    ];
    const { findings, removed } = dedupeCatalog(catalog);
    expect(findings).toHaveLength(3); // 80304 merged, 80305, ICSA
    expect(removed).toHaveLength(1);
    expect(removed[0].url).toBe("https://csirt.divd.nl/cves/CVE-2026-80304/");
    const merged = findings.find((f) => f.cveIds?.includes("CVE-2026-80304"))!;
    expect(merged.summary).toBe("Newer assessment of 80304."); // newest wins
    expect(merged.firstSeen).toBe("2026-11-28T08:00:00Z"); // oldest survives
    expect(merged.url).toBe("https://csirt.divd.nl/cves/CVE-2026-80304/");
    // id-less entries with distinct urls stay untouched
    const icsa = findings.find((f) => f.url.includes("icsa-26-323-03"))!;
    expect(icsa.cveIds).toEqual(["ICSA-26-323-03", "CVE-2026-12517"]); // advisory + CVE id from the title
  });

  it("is idempotent — a second pass finds nothing", () => {
    const catalog = [
      cve("CVE-2026-80304", "https://nvd.nist.gov/vuln/detail/CVE-2026-80304", "2026-11-28T08:00:00Z"),
      cve("CVE-2026-80304", "https://csirt.divd.nl/cves/CVE-2026-80304/", "2026-12-06T08:00:00Z"),
    ];
    const once = dedupeCatalog(catalog);
    const twice = dedupeCatalog(once.findings);
    expect(twice.removed).toHaveLength(0);
    expect(twice.findings).toHaveLength(1);
  });
});

describe("loadStore", () => {
  it("returns an empty store when nothing is persisted", async () => {
    expect(await loadStore(new MemoryStore())).toEqual({ updatedAt: "", findings: [] });
  });

  it("round-trips a persisted store", async () => {
    const store = new MemoryStore({
      [STORE_KEY]: { updatedAt: "2026-11-01T08:00:00Z", findings: [finding("https://x.example/1")] },
    });
    const loaded = await loadStore(store);
    expect(loaded.updatedAt).toBe("2026-11-01T08:00:00Z");
    expect(loaded.findings).toHaveLength(1);
  });
});
