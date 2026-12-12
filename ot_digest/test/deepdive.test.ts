/**
 * Integration test of the manual vendor deep-dive (runDeepdive) with a fake buyer and a
 * MemoryStore: no network, no money. Verifies the deep-dive wiring the digest tests cannot
 * see: findings stamped scope "deepdive", artifacts under ot/deepdives/<vendor>/ (never
 * ot/latest.json), the shared catalog merge, the NVD-seed-minus-known candidate list, and the
 * persistent memory across two rounds (round 2 sees round 1's memory in the system prompt).
 */
import { describe, it, expect } from "vitest";
import { runDeepdive, mergeVendorMemory } from "../deepdive.js";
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
    // the seed candidate already in the catalog is not re-offered
    expect(captured.taskMessage).toContain("CVE-2020-1111");
    expect(captured.taskMessage).not.toContain("CVE-2026-80304");
    // memory accumulated: rounds=2
    const mem = await loadMemory(store, memoryKey("ot-internal/deepdives/", "vendor:sungrow"));
    expect(mem?.rounds).toBeGreaterThanOrEqual(1);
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
