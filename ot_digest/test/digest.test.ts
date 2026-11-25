import { describe, it, expect } from "vitest";
import { runDigest } from "../digest.js";
import { NVD_API_URL } from "../nvd.js";
import { KEV_CATALOG_URL } from "../kev.js";
import { STORE_KEY, digestKey, type OtStore } from "../store.js";
import { MemoryStore } from "./memoryStore.js";

const NOW = new Date("2026-09-15T08:00:00.000Z");
const RUN_AT = NOW.toISOString();

const EXISTING: OtStore["findings"][number] = {
  id: "CVE-2025-0001",
  source: "nvd",
  title: "Old finding already in the store.",
  vendor: "Sungrow",
  published: "2025-01-01T00:00:00.000Z",
  firstSeen: "2025-01-15T08:00:00.000Z",
  cvss: { score: 8.1, severity: "HIGH" },
  kev: false,
  references: ["https://example.com/old"],
};

const PREV: OtStore = { updatedAt: "2025-01-15T08:00:00.000Z", findings: [EXISTING] };

const SUNGRaw = {
  totalResults: 3,
  vulnerabilities: [
    // already known -> skipped
    {
      cve: {
        id: "CVE-2025-0001",
        published: "2025-01-01T00:00:00.000Z",
        descriptions: [{ lang: "en", value: "Old finding already in the store." }],
        references: [{ url: "https://example.com/old" }],
      },
    },
    // new, in KEV
    {
      cve: {
        id: "CVE-2026-2222",
        published: "2026-09-10T00:00:00.000Z",
        descriptions: [{ lang: "en", value: "Exploited Sungrow flaw. More detail." }],
        references: [{ url: "https://example.com/kev" }],
        metrics: { cvssMetricV31: [{ cvssData: { baseScore: 9.8, baseSeverity: "critical" } }] },
      },
    },
    // new, not in KEV
    {
      cve: {
        id: "CVE-2026-3333",
        published: "2026-09-11T00:00:00.000Z",
        descriptions: [{ lang: "en", value: "Plain Sungrow flaw." }],
        references: [],
      },
    },
  ],
};

const EMPTY_RAW = { totalResults: 0, vulnerabilities: [] };

const KEV_CATALOG = { vulnerabilities: [{ cveID: "CVE-2026-2222" }] };

/** Routes a stubbed fetch: CISA catalog vs NVD per keywordSearch vendor. */
function makeFetchImpl(nvdByVendor: Record<string, unknown>) {
  return (async (input: unknown) => {
    const url = String(input);
    if (url.startsWith(KEV_CATALOG_URL)) {
      return new Response(JSON.stringify(KEV_CATALOG), { status: 200 });
    }
    if (url.startsWith(NVD_API_URL)) {
      const vendor = new URL(url).searchParams.get("keywordSearch") ?? "";
      return new Response(JSON.stringify(nvdByVendor[vendor] ?? EMPTY_RAW), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}

const noSleep = async () => {};

describe("runDigest", () => {
  it("merges only the new, verified findings and writes store + digest objects", async () => {
    const store = new MemoryStore();
    const { store: next, digest } = await runDigest(PREV, {
      now: NOW,
      sleep: noSleep,
      fetchImpl: makeFetchImpl({ Sungrow: SUNGRaw }),
      store,
    });

    expect(digest.runAt).toBe(RUN_AT);
    expect(digest.windowStart).toBe(new Date(NOW.getTime() - 120 * 24 * 3600 * 1000).toISOString());
    expect(digest.fetched["Sungrow"]).toBe(3);
    expect(digest.discarded).toEqual([]);

    // delta: the two new CVEs, with pipeline fields set; the known one skipped
    expect(digest.added.map((f) => f.id)).toEqual(["CVE-2026-2222", "CVE-2026-3333"]);
    const kevFinding = digest.added[0]!;
    expect(kevFinding.kev).toBe(true);
    expect(kevFinding.cvss).toEqual({ score: 9.8, severity: "CRITICAL" });
    expect(kevFinding.source).toBe("nvd");
    expect(kevFinding.firstSeen).toBe(RUN_AT);
    expect(digest.added[1]!.kev).toBe(false);

    // store keeps existing entries untouched and appends the delta
    expect(next.updatedAt).toBe(RUN_AT);
    expect(next.findings.map((f) => f.id)).toEqual(["CVE-2025-0001", "CVE-2026-2222", "CVE-2026-3333"]);
    expect(next.findings[0]).toEqual(EXISTING);

    // both artifacts written with the right keys and cache headers
    const keys = store.puts.map((p) => p.key).sort();
    expect(keys).toEqual([STORE_KEY, digestKey(RUN_AT)].sort());
    const storePut = store.puts.find((p) => p.key === STORE_KEY)!;
    expect(storePut.opts.acl).toBe("public-read");
    expect(storePut.opts.cacheControl).toBe("public, max-age=300");
    expect(JSON.parse(store.objects.get(STORE_KEY)!)).toEqual(next);
    const digestPut = store.puts.find((p) => p.key.startsWith("ot/digests/"))!;
    expect(digestPut.opts.cacheControl).toBe("public, max-age=31536000, immutable");
    expect(JSON.parse(digestPut.body)).toEqual(digest);
  });

  it("is idempotent: a second run over the updated store adds nothing", async () => {
    const store = new MemoryStore();
    const fetchImpl = makeFetchImpl({ Sungrow: SUNGRaw });
    const first = await runDigest(PREV, { now: NOW, sleep: noSleep, fetchImpl, store });
    const second = await runDigest(first.store, { now: NOW, sleep: noSleep, fetchImpl, store });
    expect(second.digest.added).toEqual([]);
    expect(second.store.findings).toHaveLength(3);
  });

  it("discards findings that fail verification and never merges them", async () => {
    const store = new MemoryStore();
    const { digest } = await runDigest(PREV, {
      now: NOW,
      sleep: noSleep,
      fetchImpl: makeFetchImpl({ Sungrow: SUNGRaw }),
      store,
      verify: (f) => (f.id === "CVE-2026-3333" ? ["published differs from source"] : []),
    });
    expect(digest.added.map((f) => f.id)).toEqual(["CVE-2026-2222"]);
    expect(digest.discarded).toEqual([{ id: "CVE-2026-3333", reasons: ["published differs from source"] }]);
  });

  it("picks the sleep interval from the presence of an API key", async () => {
    const sleeps: number[] = [];
    const sleep = async (ms: number) => {
      sleeps.push(ms);
    };
    const store = new MemoryStore();
    await runDigest(PREV, {
      now: NOW,
      sleep,
      fetchImpl: makeFetchImpl({}),
      store,
    });
    expect(sleeps).toHaveLength(10); // one per watched vendor
    expect(new Set(sleeps)).toEqual(new Set([7000]));

    sleeps.length = 0;
    await runDigest(PREV, {
      now: NOW,
      sleep,
      apiKey: "k",
      fetchImpl: makeFetchImpl({}),
      store,
    });
    expect(new Set(sleeps)).toEqual(new Set([1200]));
  });
});
