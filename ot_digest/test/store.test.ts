import { describe, it, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  channelKey,
  dedupeCatalog,
  digestJsonKey,
  digestMdKey,
  extractCveIds,
  loadStore,
  mergeFindings,
  FileStore,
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

  it("lowercases channel ids into the private prefix", () => {
    expect(channelKey("0xTokenC0de", "0xABCdef")).toBe("ot-internal/channels/0xtokenc0de/0xabcdef.json");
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

  it("extracts CVE ids as identity keys: uppercase, deduped, in order", () => {
    expect(extractCveIds("CVE-2026-80304 and cve-2026-80305, again CVE-2026-80304 (CVE-2026-80310)")).toEqual([
      "CVE-2026-80304",
      "CVE-2026-80305",
      "CVE-2026-80310",
    ]);
    expect(extractCveIds("no ids here https://example.org/report")).toEqual([]);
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
    expect(icsa.cveIds).toEqual(["CVE-2026-12517"]); // id from the title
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

describe("FileStore (local state/)", () => {
  it("lists the entries inside a trailing-slash prefix — the channel hydrate must never read a directory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "ot-filestore-"));
    try {
      const store = new FileStore(root);
      await store.put("ot-internal/channels/0xtoken/0xchannel.json", "{}");
      // the exact listing the buyer's hydrate makes against an EXISTING token dir — this
      // returned the directory itself and made get() EISDIR on the first fi dev run
      const keys = await store.list("ot-internal/channels/0xtoken/");
      expect(keys).toEqual(["ot-internal/channels/0xtoken/0xchannel.json"]);
      expect(await store.get(keys[0])).toBe("{}");
      // unknown token: empty list, no throw
      expect(await store.list("ot-internal/channels/0xunknown/")).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
