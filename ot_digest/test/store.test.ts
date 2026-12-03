import { describe, it, expect } from "vitest";
import {
  channelKey,
  digestJsonKey,
  digestMdKey,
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

  it("lowercases channel ids into the private prefix", () => {
    expect(channelKey("0xTokenC0de", "0xABCdef")).toBe("ot-internal/channels/0xtokenc0de/0xabcdef.json");
  });
});

describe("mergeFindings", () => {
  const empty: OtStore = { updatedAt: "", findings: [] };

  it("stamps firstSeen and updates the stand", () => {
    const { next, added } = mergeFindings(
      empty,
      [finding("https://nvd.nist.gov/vuln/detail/CVE-1")],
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
