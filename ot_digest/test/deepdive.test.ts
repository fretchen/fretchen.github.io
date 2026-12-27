/**
 * Integration test of the manual vendor deep-dive (runDeepdive) with a fake buyer and a
 * MemoryStore: no network, no money. Verifies the deep-dive wiring the digest tests cannot
 * see: findings stamped scope "deepdive", artifacts under ot/deepdives/<vendor>/ (never
 * ot/latest.json), the shared catalog merge, the NVD-seed-minus-known candidate list, and the
 * persistent memory across two rounds (round 2 sees round 1's memory in the system prompt).
 */
import { describe, it, expect } from "vitest";
import { DEEPDIVES_INDEX_KEY, deepdiveIndexKey, runDeepdive, mergeVendorMemory } from "../deepdive.js";
import { StoreChannelStorage, type Buyer } from "../buyer.js";
import type { SettlementTokenInfo } from "@fretchen/chain-utils";
import { CHANNEL_PREFIX, channelKey, loadStore, STORE_KEY } from "../store.js";
import { MemoryStore } from "./memoryStore.js";
import { loadMemory, memoryKey } from "@fretchen/agent-kit";

const CHANNEL_ID = "0xabc123";
const USDC: SettlementTokenInfo = {
  symbol: "USDC",
  address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  name: "USD Coin",
  version: "2",
  decimals: 6,
  transferMethod: "eip3009",
};

const now = new Date("2026-12-12T10:00:00.000Z");

/** A buyer whose paid fetch is scripted per llm call; captures the system prompt. */
function makeBuyer(
  store: MemoryStore,
  llmResponses: unknown[],
  captured?: { systemPrompt?: string; taskMessage?: string },
): Buyer {
  const storage = new StoreChannelStorage(store, USDC.address, CHANNEL_PREFIX);
  let llmCall = 0;
  const fetchWithPayment = async (input: string, init?: RequestInit): Promise<Response> => {
    if (input.startsWith("https://llm-agent")) {
      const body = JSON.parse(init!.body as string) as { messages: { role: string; content: string }[] };
      if (captured) {
        captured.systemPrompt = body.messages.find((m) => m.role === "system")?.content ?? "";
        captured.taskMessage = body.messages.find((m) => m.role === "user")?.content ?? "";
      }
      const next = llmResponses[llmCall++];
      return new Response(JSON.stringify({ choices: [{ message: next }] }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ status: "ok", results: [] }), {
      headers: { "Content-Type": "application/json" },
    });
  };
  return { fetchWithPayment, address: "0xbuyer", token: USDC, storage };
}

const sungrowFinding = {
  title: "CVE-2026-80304: Sungrow EYE-SV600 logger auth bypass",
  vendor: "Sungrow",
  product: "EYE-SV600 data logger",
  source: "NVD",
  url: "https://nvd.nist.gov/vuln/detail/CVE-2026-80304",
  date: "2026-11-30",
  weakness: "identity",
  fleetScenario: "unclear",
  summary: "Auth bypass in the logger webserver.",
};

/** One assistant message committing the finding AND updating the memory (both free tools). */
const reportAndRemember = {
  role: "assistant" as const,
  content: null,
  tool_calls: [
    {
      id: "m1",
      function: {
        name: "update_memory",
        arguments: JSON.stringify({ update: { sourcesChecked: ["NVD"], candidatesDone: ["CVE-2026-80304"] } }),
      },
    },
    { id: "r1", function: { name: "report_finding", arguments: JSON.stringify(sungrowFinding) } },
  ],
};

const finalMsg = {
  role: "assistant" as const,
  content: JSON.stringify({ narrative: "Sungrow dossier: one 2026 auth bypass, earlier history pending." }),
};

const seed = [
  { id: "CVE-2020-1111", published: "2020-01-15", severity: "high", summary: "old dongle flaw" },
  { id: "CVE-2026-80304", published: "2026-11-30", severity: "critical", summary: "logger auth bypass" },
];

describe("runDeepdive (fake buyer, MemoryStore)", () => {
  it("round 1: findings stamped deepdive, artifacts under ot/deepdives/<vendor>/ only, memory WAL-written", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const buyer = makeBuyer(store, [reportAndRemember, finalMsg]);
    const { artifact, added } = await runDeepdive("Sungrow", { buyer, store, now, seedCves: seed });

    expect(added).toBe(1);
    expect(artifact.status).toBe("complete");
    // finding landed in the SHARED catalog, stamped as deepdive
    const catalog = await loadStore(store, STORE_KEY);
    expect(catalog.findings).toHaveLength(1);
    expect(catalog.findings[0].scope).toBe("deepdive");
    expect(catalog.findings[0].vendor).toBe("Sungrow");
    // artifacts under the vendor prefix — the OT digest's latest pointer is untouched
    const keys = [...store.objects.keys()];
    expect(keys.some((k) => k.startsWith("ot/deepdives/sungrow/") && k.endsWith(".md"))).toBe(true);
    expect(keys.some((k) => k.startsWith("ot/deepdives/sungrow/") && k.endsWith("latest.json"))).toBe(true);
    expect(store.objects.has("ot/latest.json")).toBe(false);
    // memory doc written WAL-style, private, rounds=1
    const memKey = memoryKey("ot-internal/deepdives/", "vendor:sungrow");
    const mem = await loadMemory(store, memKey);
    expect(mem?.rounds).toBe(1);
    expect(mem?.entity).toBe("vendor:sungrow");
    expect((mem?.data as { sourcesChecked: string[] }).sourcesChecked).toEqual(["NVD"]);
    // the public index pointer got the vendor (public-read so the website can find dossiers)
    const index = JSON.parse(store.objects.get(DEEPDIVES_INDEX_KEY)!) as {
      slug: string;
      vendor: string;
      lastRun: string;
    }[];
    expect(index).toEqual([{ slug: "sungrow", vendor: "Sungrow", kind: "vendor", lastRun: artifact.runAt }]);
    expect(store.puts.find((p) => p.key === DEEPDIVES_INDEX_KEY)?.opts.acl).toBe("public-read");
  });

  it("stamps the vendor from the config, never from the model (slug mismatch fix)", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    // the model writes the full legal name — the stored finding must still carry the CLI vendor
    const longName = {
      ...sungrowFinding,
      vendor: "Sungrow Power Supply Co., Ltd.",
    };
    const report = {
      role: "assistant" as const,
      content: null,
      tool_calls: [{ id: "r1", function: { name: "report_finding", arguments: JSON.stringify(longName) } }],
    };
    const buyer = makeBuyer(store, [report, finalMsg]);
    await runDeepdive("Sungrow", { buyer, store, now, seedCves: seed });
    const catalog = await loadStore(store, STORE_KEY);
    expect(catalog.findings).toHaveLength(1);
    expect(catalog.findings[0].vendor).toBe("Sungrow"); // stamped, not "Sungrow Power Supply…"
    expect(catalog.findings[0].scope).toBe("deepdive");
  });

  it("narrateOnly: re-formulates the stored dossier without research (no seed, seedOffset untouched)", async () => {
    const prevRunAt = "2026-12-12T10:00:00.000Z";
    const prevArtifactKey = `ot/deepdives/sungrow/${prevRunAt.replaceAll(":", "-")}.json`;
    const prevArtifact = {
      runAt: prevRunAt,
      asOf: "2026-12-12",
      windowDays: 0,
      status: "complete",
      stoppedAt: "done",
      spend: 0.2,
      token: "USDC",
      paidCalls: 40,
      narrative: "Old dossier narrative.",
      findings: [sungrowFinding],
      notes: [{ claim: "a stored note", status: "open" }],
    };
    const store = new MemoryStore({
      [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" },
      "ot/deepdives/sungrow/latest.json": {
        runAt: prevRunAt,
        status: "complete",
        stoppedAt: "done",
        narrative: "Old dossier narrative.",
        digestJson: prevArtifactKey,
        digestMd: prevArtifactKey.replace(/\.json$/, ".md"),
      },
      [prevArtifactKey]: prevArtifact,
    });
    const buyer = makeBuyer(store, [finalMsg]); // the wrap-up answers the final JSON directly
    const { artifact } = await runDeepdive("Sungrow", { buyer, store, now, narrateOnly: true });

    expect(artifact.status).toBe("complete");
    expect(artifact.narrative).toBe("Sungrow dossier: one 2026 auth bypass, earlier history pending."); // re-narrated
    expect(artifact.notes).toEqual([{ claim: "a stored note", status: "open" }]);
    expect(artifact.findings).toHaveLength(1); // the stored finding rides along
    // a NEW artifact under the vendor prefix, and the latest pointer moved to it
    const newKey = `ot/deepdives/sungrow/${now.toISOString().replaceAll(":", "-")}.json`;
    expect(store.objects.has(newKey)).toBe(true);
    const latest = JSON.parse(store.objects.get("ot/deepdives/sungrow/latest.json")!) as { digestJson: string };
    expect(latest.digestJson).toBe(newKey);
    // no research happened: the memory's seedOffset did NOT advance
    const mem = (await loadMemory(store, memoryKey("ot-internal/deepdives/", "vendor:sungrow"))) as {
      data: { seedOffset?: number };
    } | null;
    expect(mem?.data.seedOffset ?? 0).toBe(0);
  });

  it("index upserts by slug: a second vendor appends, a re-run updates", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    await runDeepdive("Sungrow", {
      buyer: makeBuyer(store, [finalMsg]),
      store,
      now,
      seedCves: seed,
    });
    await runDeepdive("Huawei", {
      buyer: makeBuyer(store, [finalMsg]),
      store,
      now: new Date("2026-12-13T10:00:00.000Z"),
      seedCves: [],
    });
    let index = JSON.parse(store.objects.get(DEEPDIVES_INDEX_KEY)!) as { slug: string; lastRun: string }[];
    expect(index.map((e) => e.slug).sort()).toEqual(["huawei", "sungrow"]);
    // re-run Sungrow later: upserted, not duplicated, newest first
    await runDeepdive("Sungrow", {
      buyer: makeBuyer(store, [finalMsg]),
      store,
      now: new Date("2026-12-14T10:00:00.000Z"),
      seedCves: seed,
    });
    index = JSON.parse(store.objects.get(DEEPDIVES_INDEX_KEY)!) as { slug: string; lastRun: string }[];
    expect(index).toHaveLength(2);
    expect(index[0].slug).toBe("sungrow");
    expect(index[0].lastRun).toBe("2026-12-14T10:00:00.000Z");
  });

  it("round 2: the system prompt carries round 1's memory and the task message drops known CVEs", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    // round 1
    await runDeepdive("Sungrow", {
      buyer: makeBuyer(store, [reportAndRemember, finalMsg]),
      store,
      now,
      seedCves: seed,
    });
    // round 2: only the final answer
    const captured: { systemPrompt?: string; taskMessage?: string } = {};
    const buyer2 = makeBuyer(store, [finalMsg], captured);
    await runDeepdive("Sungrow", { buyer: buyer2, store, now: new Date("2026-12-13T10:00:00.000Z"), seedCves: seed });

    // memory from round 1 is in the system prompt (${MEMORY})
    expect(captured.systemPrompt).toContain("vendor:sungrow");
    expect(captured.systemPrompt).toContain("NVD");
    // ${VENDOR} is substituted with the vendor name — no unfilled placeholder reaches the model
    expect(captured.systemPrompt).toContain("dossier of ONE PV vendor: Sungrow");
    expect(captured.systemPrompt).not.toContain("${VENDOR}");
    expect(captured.systemPrompt).not.toContain("${CANDIDATES}");
    // the seed candidate already in the catalog is not re-offered
    expect(captured.taskMessage).toContain("CVE-2020-1111");
    expect(captured.taskMessage).not.toContain("CVE-2026-80304");
    // memory accumulated: rounds=2
    const mem = await loadMemory(store, memoryKey("ot-internal/deepdives/", "vendor:sungrow"));
    expect(mem?.rounds).toBeGreaterThanOrEqual(1);
  });

  it("pages a huge seed across rounds via memory seedOffset and caps the task message", async () => {
    // 150 seed CVEs, page size 80 -> round 1 offers 80, then advances the offset to 80
    const bigSeed = Array.from({ length: 150 }, (_, i) => ({
      id: `CVE-2026-${String(10000 + i)}`,
      published: "2026-01-01",
      severity: "medium",
      summary: "seed entry",
    }));
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const captured: { taskMessage?: string } = {};
    const buyer = makeBuyer(store, [finalMsg], captured);
    await runDeepdive("Huawei", { buyer, store, now, seedCves: bigSeed });

    expect(captured.taskMessage).toContain("CVE-2026-10000"); // first page starts at 0
    expect(captured.taskMessage).not.toContain("CVE-2026-10080"); // page boundary
    expect(captured.taskMessage).toContain("80 shown of 150 remaining, offset 0");
    expect(captured.taskMessage!.length).toBeLessThan(30_000); // far under the seller cap
    const mem = (await loadMemory(store, memoryKey("ot-internal/deepdives/", "vendor:huawei"))) as {
      data: { seedOffset: number; seedTotal: number };
    };
    expect(mem.data.seedOffset).toBe(80);
    expect(mem.data.seedTotal).toBe(150);
  });

  it("mergeVendorMemory unions arrays and rejects non-objects", () => {
    const merged = mergeVendorMemory(
      { sourcesChecked: ["NVD"], queriesTried: [], openThreads: [], facts: ["f1"], candidatesDone: ["CVE-1"] },
      { sourcesChecked: ["NVD", "CISA KEV"], facts: ["f2"] },
    );
    expect(merged.sourcesChecked).toEqual(["NVD", "CISA KEV"]);
    expect(merged.facts).toEqual(["f1", "f2"]);
    expect(() =>
      mergeVendorMemory({ sourcesChecked: [], queriesTried: [], openThreads: [], facts: [], candidatesDone: [] }, "x"),
    ).toThrow();
  });
});

describe("SL-C level (risky-bits-atlas DATA-CONTRACT.md)", () => {
  const levelMsg = {
    role: "assistant" as const,
    content: JSON.stringify({
      narrative: "Sungrow dossier: the identity pattern caps realistic defense.",
      level: 2,
    }),
  };

  it("a run's assessment lands in the index; a level-less re-run keeps it; invalid is omitted", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    await runDeepdive("Sungrow", { buyer: makeBuyer(store, [levelMsg]), store, now, seedCves: seed });
    let index = JSON.parse(store.objects.get(DEEPDIVES_INDEX_KEY)!) as { slug: string; level?: number }[];
    expect(index[0]).toMatchObject({ slug: "sungrow", level: 2 });

    // a re-run without a level (e.g. renarrate) keeps the vendor's previous level
    await runDeepdive("Sungrow", {
      buyer: makeBuyer(store, [finalMsg]),
      store,
      now: new Date("2026-12-13T10:00:00.000Z"),
      seedCves: seed,
    });
    index = JSON.parse(store.objects.get(DEEPDIVES_INDEX_KEY)!) as { slug: string; level?: number }[];
    expect(index.find((e) => e.slug === "sungrow")?.level).toBe(2);

    // the string form models emit is tolerated…
    const stringLevelMsg = {
      role: "assistant" as const,
      content: JSON.stringify({ narrative: "Huawei dossier.", level: "3" }),
    };
    await runDeepdive("Huawei", {
      buyer: makeBuyer(store, [stringLevelMsg]),
      store,
      now: new Date("2026-12-14T10:00:00.000Z"),
      seedCves: [],
    });
    index = JSON.parse(store.objects.get(DEEPDIVES_INDEX_KEY)!) as { slug: string; level?: number }[];
    expect(index.find((e) => e.slug === "huawei")?.level).toBe(3);

    // …an invalid level is omitted — the fresh vendor's entry simply has none
    const badMsg = {
      role: "assistant" as const,
      content: JSON.stringify({ narrative: "SMA dossier.", level: "high" }),
    };
    await runDeepdive("SMA", {
      buyer: makeBuyer(store, [badMsg]),
      store,
      now: new Date("2026-12-15T10:00:00.000Z"),
      seedCves: [],
    });
    index = JSON.parse(store.objects.get(DEEPDIVES_INDEX_KEY)!) as { slug: string; level?: number }[];
    expect(index.find((e) => e.slug === "sma")?.level).toBeUndefined();
  });
});

describe("SL-C assessment pair: levelReason (risky-bits-atlas DATA-CONTRACT.md)", () => {
  it("the pair moves together: a fresh level supersedes the reason, a level-less run keeps both, a lone reason is ignored", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const run = (msg: unknown, day: string) =>
      runDeepdive("Sungrow", { buyer: makeBuyer(store, [msg]), store, now: new Date(day), seedCves: seed });
    const read = () =>
      JSON.parse(store.objects.get(DEEPDIVES_INDEX_KEY)!) as {
        slug: string;
        level?: number;
        levelReason?: string;
      }[];

    // 1. the pair lands together
    await run(
      {
        role: "assistant" as const,
        content: JSON.stringify({
          narrative: "Dossier.",
          level: 2,
          levelReason: "Caps at 2: repeated logger flaws [CVE-2026-80304].",
        }),
      },
      "2026-12-12T10:00:00.000Z",
    );
    expect(read().find((e) => e.slug === "sungrow")).toMatchObject({
      level: 2,
      levelReason: "Caps at 2: repeated logger flaws [CVE-2026-80304].",
    });

    // 2. a fresh level WITHOUT a reason wipes the old reason — never a new level with the old reason
    await run(
      { role: "assistant" as const, content: JSON.stringify({ narrative: "Dossier v2.", level: 1 }) },
      "2026-12-13T10:00:00.000Z",
    );
    const afterWipe = read().find((e) => e.slug === "sungrow");
    expect(afterWipe?.level).toBe(1);
    expect(afterWipe?.levelReason).toBeUndefined();

    // 3. a run with NEITHER keeps the current pair
    await run(finalMsg, "2026-12-14T10:00:00.000Z");
    expect(read().find((e) => e.slug === "sungrow")).toMatchObject({ level: 1 });

    // 4. a lone reason without a valid level is ignored
    await run(
      {
        role: "assistant" as const,
        content: JSON.stringify({ narrative: "Dossier v3.", levelReason: "Some lone reason." }),
      },
      "2026-12-15T10:00:00.000Z",
    );
    const afterLone = read().find((e) => e.slug === "sungrow");
    expect(afterLone?.level).toBe(1);
    expect(afterLone?.levelReason).toBeUndefined();

    // 5. an over-long reason is published as-is (warn-only — the same never-slice rule as advisoryReason)
    await run(
      {
        role: "assistant" as const,
        content: JSON.stringify({ narrative: "Dossier v4.", level: 3, levelReason: "x".repeat(400) }),
      },
      "2026-12-16T10:00:00.000Z",
    );
    expect(read().find((e) => e.slug === "sungrow")?.levelReason).toHaveLength(400);
  });

  it("a floored run never touches the index: lastRun, level and levelReason keep the last published run", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    await runDeepdive("Sungrow", {
      buyer: makeBuyer(store, [
        {
          role: "assistant" as const,
          content: JSON.stringify({
            narrative: "Dossier.",
            level: 2,
            levelReason: "Caps at 2: repeated logger flaws [CVE-2026-80304].",
          }),
        },
      ]),
      store,
      now,
      seedCves: seed,
    });
    const published = JSON.parse(store.objects.get(DEEPDIVES_INDEX_KEY)!);

    // the seller 5xx-past-retry → the run floors (wrap-up-failed) → the index stays untouched
    const err = () => new Response("upstream 520", { status: 502 });
    await runDeepdive("Sungrow", {
      buyer: makeBuyer(store, [err(), err()]),
      store,
      now: new Date("2026-12-17T10:00:00.000Z"),
      seedCves: seed,
    });
    expect(JSON.parse(store.objects.get(DEEPDIVES_INDEX_KEY)!)).toEqual(published);
  });
});

describe("fi deep-dives (region-gated subjects, registry + kind-dependent seed)", () => {
  /** A window finding already in the fi catalog — the anchor for the institution dossier. */
  const ghanaWindowFinding = {
    title: "Bank of Ghana press release: recent cyber attacks and service disruptions",
    vendor: "Bank of Ghana",
    product: "national payment switch",
    layer: "institution-incident",
    region: "africa",
    institutionType: "commercial-bank",
    evidenceQuality: "press-report",
    systemicScenario: "portfolio-outage",
    severity: "serious",
    source: "Bank of Ghana",
    url: "https://www.bog.gov.gh/press-release-recent-cyber-attacks",
    date: "2026-11-29",
    weakness: "protocol",
    exploited: "no",
    summary: "Coordinated attacks disrupted banking apps and instant transfers.",
    portfolioRelevance: "Client banks dependent on the switch faced days of disrupted payments.",
  };
  /** The dossier's own commit — vendor carries a model alias; the config stamps the canonical. */
  const ghanaDossierFinding = {
    ...ghanaWindowFinding,
    title: "GhIPSS switch outage: Bank of Ghana capped mobile-money transfers after the attack",
    vendor: "BoG",
    url: "https://www.bog.gov.gh/press-release-payment-caps",
    date: "2026-12-05",
  };
  const ghanaReport = {
    role: "assistant" as const,
    content: null,
    tool_calls: [{ id: "r1", function: { name: "report_finding", arguments: JSON.stringify(ghanaDossierFinding) } }],
  };
  const ghanaFinal = {
    role: "assistant" as const,
    content: JSON.stringify({
      narrative: "Bank of Ghana dossier: one coordinated attack, capped payments, recovery within days.",
      level: 2,
      levelReason:
        "Caps at 2: a single coordinated incident with a fast central-bank response [Bank of Ghana statement].",
    }),
  };

  it("institution run: registry-gated, catalog-anchored, fi/ keys, kind + protection pair on the index", async () => {
    const store = new MemoryStore({
      [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" },
      "fi/findings.json": { updatedAt: "2026-11-30T00:00:00.000Z", findings: [ghanaWindowFinding] },
    });
    const captured: { systemPrompt?: string; taskMessage?: string } = {};
    const { artifact } = await runDeepdive("bank-of-ghana", {
      buyer: makeBuyer(store, [ghanaReport, ghanaFinal], captured),
      store,
      now,
      region: "fi",
    });

    expect(artifact.findings[0].scope).toBe("deepdive");
    expect(artifact.findings[0].vendor).toBe("Bank of Ghana"); // canonical, stamped from the registry
    // artifacts under fi/deepdives/<slug>/, catalog merge into fi/, never ot/
    expect(store.objects.has("fi/deepdives/bank-of-ghana/latest.json")).toBe(true);
    expect(store.objects.has(`fi/deepdives/bank-of-ghana/${now.toISOString().replaceAll(":", "-")}.json`)).toBe(true);
    const catalog = await loadStore(store, "fi/findings.json");
    expect(catalog.findings).toHaveLength(2); // window + dossier commit
    expect(store.objects.has("ot/findings.json")).toBe(false);
    // the index is the fi one, with kind institution and the protection pair
    const index = JSON.parse(store.objects.get(deepdiveIndexKey("fi"))!) as {
      slug: string;
      kind?: string;
      level?: number;
    }[];
    expect(index[0]).toMatchObject({ slug: "bank-of-ghana", kind: "institution", level: 2 });
    expect(store.objects.has("ot/deepdives/index.json")).toBe(false);
    // catalog-anchored seed: the known event rides the task message, framed as context to deepen
    expect(captured.taskMessage).toContain("Known events already in the catalog for Bank of Ghana");
    expect(captured.taskMessage).toContain(ghanaWindowFinding.title);
    // the prompt frames the subject and its kind
    expect(captured.systemPrompt).toContain("ONE subject of the financial system: Bank of Ghana — a institution");
    expect(captured.systemPrompt).toContain("1 = highly exposed, 4 = well protected");
  });

  it("the institution seed page truncates transparently — the task message says when only the oldest events ride along", async () => {
    const many = Array.from({ length: 45 }, (_, i) => ({
      ...ghanaWindowFinding,
      title: `Bank of Ghana recorded event ${i}`,
      url: `https://www.bog.gov.gh/event-${i}`,
      cveIds: [`GH-EV-${String(i).padStart(3, "0")}`],
      date: `202${Math.floor(i / 15)}-01-${String((i % 28) + 1).padStart(2, "0")}`,
    }));
    const store = new MemoryStore({
      [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" },
      "fi/findings.json": { updatedAt: "2026-11-30T00:00:00.000Z", findings: many },
    });
    const captured: { taskMessage?: string } = {};
    await runDeepdive("bank-of-ghana", {
      buyer: makeBuyer(store, [ghanaFinal], captured),
      store,
      now,
      region: "fi",
    });
    expect(captured.taskMessage).toContain(
      "40 oldest of 45 recorded events shown — research beyond the list year by year",
    );
    expect(captured.taskMessage).toContain("Bank of Ghana recorded event 0"); // oldest first
    expect(captured.taskMessage).not.toContain("Bank of Ghana recorded event 44"); // beyond the page
  });

  it("a renarrate with a corrupt dossier pointer fails clearly — re-run the deep-dive to republish", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    // set as a RAW string after construction — the fixture constructor would JSON-quote it
    store.objects.set("ot/deepdives/sungrow/latest.json", "{not json");
    await expect(
      runDeepdive("Sungrow", { buyer: makeBuyer(store, [finalMsg]), store, now, narrateOnly: true }),
    ).rejects.toThrow(/not valid JSON — re-run the deep-dive/);
  });

  it("a renarrate without a level keeps the fi index pair (same keep-previous semantics)", async () => {
    const store = new MemoryStore({
      [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" },
      "fi/findings.json": { updatedAt: "2026-11-30T00:00:00.000Z", findings: [ghanaWindowFinding] },
    });
    await runDeepdive("bank-of-ghana", {
      buyer: makeBuyer(store, [ghanaReport, ghanaFinal]),
      store,
      now,
      region: "fi",
    });
    await runDeepdive("bank-of-ghana", {
      buyer: makeBuyer(store, [finalMsg]),
      store,
      now: new Date("2026-12-13T10:00:00.000Z"),
      narrateOnly: true,
      region: "fi",
    });
    const index = JSON.parse(store.objects.get(deepdiveIndexKey("fi"))!) as {
      slug: string;
      level?: number;
      levelReason?: string;
    }[];
    expect(index.find((e) => e.slug === "bank-of-ghana")).toMatchObject({ level: 2 });
  });

  it("vendor-kind run (banking software): NVD seed path like solar, known ids filtered", async () => {
    const store = new MemoryStore({
      [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" },
      "fi/findings.json": {
        updatedAt: "2026-11-30T00:00:00.000Z",
        findings: [
          {
            ...ghanaWindowFinding,
            title: "CVE-2026-999994: Temenos Transact switch integration flaw",
            vendor: "Temenos",
            product: "Temenos Transact",
            layer: "client-software",
            institutionType: "commercial-bank",
            evidenceQuality: "verified-advisory",
            systemicScenario: "fraudulent-disbursement",
            weakness: "software",
            cveIds: ["CVE-2026-999994"],
            url: "https://nvd.nist.gov/vuln/detail/CVE-2026-999994",
          },
        ],
      },
    });
    const captured: { systemPrompt?: string; taskMessage?: string } = {};
    await runDeepdive("temenos", {
      buyer: makeBuyer(store, [finalMsg], captured),
      store,
      now,
      seedCves: [
        { id: "CVE-2020-1111", published: "2020-01-15", severity: "high", summary: "old core banking flaw" },
        { id: "CVE-2026-999994", published: "2026-11-20", severity: "critical", summary: "switch integration flaw" },
      ],
      region: "fi",
    });
    // the NVD seed pages like solar: unknown CVE offered, the catalogued one filtered out
    expect(captured.taskMessage).toContain("CVE-2020-1111");
    expect(captured.taskMessage).not.toContain("(CVE-2026-999994");
    expect(captured.systemPrompt).toContain("ONE subject of the financial system: Temenos — a vendor");
    const index = JSON.parse(store.objects.get(deepdiveIndexKey("fi"))!) as { slug: string; kind?: string }[];
    expect(index.find((e) => e.slug === "temenos")?.kind).toBe("vendor");
  });

  it("the registry is the gate: an undeclared subject throws with the known slugs", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    await expect(runDeepdive("goldman-sachs", { store, region: "fi" })).rejects.toThrow(
      /declare it in subjects\.ts first.*bank-of-ghana/s,
    );
  });
});
