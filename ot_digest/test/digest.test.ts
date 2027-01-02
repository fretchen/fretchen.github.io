/**
 * Integration test of runDigest with a fake buyer: the sellers are stubbed at the paid fetch,
 * the channel context lives in the MemoryStore — no network, no money. Verifies the wiring the
 * unit tests cannot see: the chat retry, the spend ledger, the merge, and the three artifacts.
 */
import { describe, it, expect, vi } from "vitest";

const { mockPostRunFeedback } = vi.hoisted(() => ({
  mockPostRunFeedback: vi.fn().mockResolvedValue({ status: "posted", agents: ["llm", "search"], errors: [] }),
}));

// Spy on the reputation post only; the rest of the kit stays real.
vi.mock("@fretchen/agent-kit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@fretchen/agent-kit")>();
  return { ...actual, postRunFeedback: mockPostRunFeedback };
});

import { isFlooredRun, makeFindingValidator, renderMarkdown, runDigest } from "../digest.js";
import { fiConfig, otConfig, OT_TOP10, type FiFinding } from "../digest-config.js";
import { StoreChannelStorage, type Buyer } from "../buyer.js";
import { PAID_TOOLS } from "../agent.js";
import { noteFindingsTool } from "@fretchen/notes";
import type { SettlementTokenInfo } from "@fretchen/chain-utils";
import {
  CHANNEL_PREFIX,
  channelKey,
  digestJsonKey,
  digestMdKey,
  LATEST_KEY,
  loadStore,
  storeKeys,
  STORE_KEY,
  type OtStore,
} from "../store.js";
import { MemoryStore } from "./memoryStore.js";

const CHANNEL_ID = "0xabc123";
/** USDC on Base — the fake buyer pays in the fallback token; its 6 decimals keep the charged
 * figures in the tests readable. The EURe path (18 decimals) is covered in buyer.test.ts. */
const USDC: SettlementTokenInfo = {
  symbol: "USDC",
  address: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  name: "USD Coin",
  version: "2",
  decimals: 6,
  transferMethod: "eip3009",
};
const now = new Date("2026-11-28T13:45:15.628Z");

/** A buyer whose paid fetch is scripted per seller; charges $0.01 per call into the channel. */
function makeBuyer(
  store: MemoryStore,
  llmResponses: unknown[],
  onLlm?: (body: Record<string, unknown>) => void,
): Buyer {
  const storage = new StoreChannelStorage(store, USDC.address, CHANNEL_PREFIX);
  let llmCall = 0;
  const fetchWithPayment = async (input: string, init?: RequestInit): Promise<Response> => {
    if (input.startsWith("https://llm-agent")) {
      onLlm?.(JSON.parse(init!.body as string) as Record<string, unknown>);
      const next = llmResponses[llmCall++];
      if (next instanceof Response) {
        return next;
      }
      if (next instanceof Error) {
        throw next;
      }
      return new Response(JSON.stringify({ choices: [{ message: next }] }), {
        headers: { "Content-Type": "application/json" },
      });
    }
    // web seller: a search/fetch result, $0.01
    await storage.set(CHANNEL_ID, { chargedCumulativeAmount: "10000" } as never);
    return new Response(JSON.stringify({ status: "ok", results: [{ title: "page", url: "https://example.org" }] }), {
      headers: { "Content-Type": "application/json" },
    });
  };
  return { fetchWithPayment, address: "0xbuyer", token: USDC, storage };
}

/** A finding as the model reports it through report_finding — one call, one object. */
const completeFinding = {
  title: "Sungrow iSolarCloud admin bypass",
  source: "NVD",
  url: "https://nvd.nist.gov/vuln/detail/CVE-2026-107194",
  date: "2026-11-20",
  weakness: "identity",
  fleetScenario: "unclear",
  summary: "Admin bypass in the cloud platform.",
};

/** The assistant message that commits the finding (free tool call). */
const reportCall = (finding: Record<string, unknown> = completeFinding, id = "r1") => ({
  role: "assistant" as const,
  content: null,
  tool_calls: [{ id, function: { name: "report_finding", arguments: JSON.stringify(finding) } }],
});

/** The final answer: narrative only — findings never ride it. */
const finalMsg = {
  role: "assistant" as const,
  content: JSON.stringify({ narrative: "One new advisory." }),
};

describe("runDigest (fake buyer)", () => {
  it("writes store, JSON artifact and markdown for a complete run with a reported finding", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    let charged = 0n;
    const buyer = makeBuyer(store, [reportCall(), finalMsg], () => {
      charged += 10000n; // $0.01 per metered LLM hop
      void buyer.storage.set(CHANNEL_ID, { chargedCumulativeAmount: charged.toString() } as never);
    });
    const prev: OtStore = { updatedAt: "", findings: [] };
    const { artifact, added } = await runDigest(prev, { buyer, store, now }, otConfig);

    expect(artifact.status).toBe("complete");
    expect(artifact.stoppedAt).toBe("done");
    expect(artifact.paidCalls).toBe(2); // the report hop and the final hop; the tool call itself is free
    expect(artifact.spend).toBeCloseTo(0.02, 6);
    expect(artifact.token).toBe("USDC");
    expect(added).toBe(1);

    const persisted = await loadStore(store);
    expect(persisted.findings).toHaveLength(1);
    expect(persisted.findings[0].firstSeen).toBe(now.toISOString());
    expect(persisted.updatedAt).toBe(now.toISOString());

    const digestJson = JSON.parse(store.objects.get(digestJsonKey(now.toISOString()))!);
    expect(digestJson.findings[0].weakness).toBe("identity");

    const md = store.objects.get(digestMdKey(now.toISOString()))!;
    expect(md).toContain("# PV Inverter Security Digest 2026-11-28");
    expect(md).toContain("CVE-2026-107194");

    // the latest pointer is written too — the reader's entry point without bucket listing
    const latest = JSON.parse(store.objects.get(LATEST_KEY)!);
    expect(latest.runAt).toBe(now.toISOString());
    expect(latest.narrative).toBe("One new advisory.");
    expect(latest.digestJson).toBe(digestJsonKey(now.toISOString()));
    expect(latest.digestMd).toBe(digestMdKey(now.toISOString()));

    // ACL policy: the ot/ artifacts opt into public-read; the channel context stays private
    // by omission (no acl header at all)
    for (const { key, opts } of store.puts) {
      if (key.startsWith("ot/")) {
        expect(opts.acl).toBe("public-read");
      }
      if (key.startsWith("ot-internal/")) {
        expect(opts.acl).toBeUndefined();
      }
    }
  });

  it("coerces string fleetScenario to boolean and keeps an optional impact line", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const coerceMsg = reportCall({
      title: "CVE-2026-80304: Sungrow logger auth bypass (CVSS 9.3 Critical)",
      vendor: "Sungrow",
      product: "EYE-SV600 data logger",
      source: "NVD",
      url: "https://nvd.nist.gov/vuln/detail/CVE-2026-80304",
      date: "2026-11-30",
      weakness: "identity",
      fleetScenario: "true", // models emit the string — the artifact must honor its type
      exploited: "no",
      summary: "Auth bypass in the logger webserver.",
      impact: "Anyone on the internet can log into the logger and run commands on it.",
    });
    const buyer = makeBuyer(store, [coerceMsg, finalMsg]);
    const { artifact } = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
    expect(artifact.findings[0].fleetScenario).toBe(true);
    expect(artifact.findings[0].impact).toBe("Anyone on the internet can log into the logger and run commands on it.");
    // schema v2 fields land in the artifact and the store
    expect(artifact.findings[0].vendor).toBe("Sungrow");
    expect(artifact.findings[0].product).toBe("EYE-SV600 data logger");
    expect(artifact.findings[0].exploited).toBe("no");
    expect((await loadStore(store)).findings[0].fleetScenario).toBe(true);
  });

  it("dedupes across runs and stamps firstSeen only once", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const buyer = makeBuyer(store, [reportCall(), finalMsg, reportCall(), finalMsg]);
    const first = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
    const second = await runDigest(first.store, { buyer, store, now: new Date("2026-12-12T08:00:00Z") }, otConfig);
    expect(second.added).toBe(0);
    expect(second.updated).toBe(1); // the re-report merge-updated the card, newest wins
    expect((await loadStore(store)).findings).toHaveLength(1);
  });

  it("merge-updates a re-reported CVE under a different canonical url, and anchors the window to asOf", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    // the same CVE as completeFinding, but the DIVD permalink — the observed duplicate shape
    const reReportMsg = reportCall({
      title: "CVE-2026-107194: Sungrow iSolarCloud admin bypass",
      vendor: "Sungrow",
      cveIds: ["CVE-2026-107194"],
      source: "DIVD CSIRT",
      url: "https://csirt.divd.nl/cves/CVE-2026-107194/",
      date: "2026-11-20",
      weakness: "cloud",
      fleetScenario: "unclear",
      severity: "moderate",
      summary: "Newer assessment of the same record.",
    });
    const buyer = makeBuyer(store, [
      reportCall(),
      finalMsg,
      reReportMsg,
      { ...finalMsg, content: JSON.stringify({ narrative: "Sungrow update." }) },
    ]);
    const first = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
    const second = await runDigest(
      first.store,
      {
        buyer,
        store,
        now: new Date("2026-12-20T08:00:00Z"),
        asOf: "2026-11-28", // re-run of the old window
      },
      otConfig,
    );
    expect(second.added).toBe(0);
    expect(second.updated).toBe(1);
    expect(second.artifact.asOf).toBe("2026-11-28");
    expect(second.artifact.runAt).toBe("2026-12-20T08:00:00.000Z");
    // one card, newest fields, original firstSeen
    const persisted = (await loadStore(store)).findings;
    expect(persisted).toHaveLength(1);
    expect(persisted[0].summary).toBe("Newer assessment of the same record.");
    expect(persisted[0].firstSeen).toBe(now.toISOString());
    expect(persisted[0].cveIds).toEqual(["CVE-2026-107194"]);
    // the re-run renders the anchored window, not the physical run date
    const md = store.objects.get(digestMdKey("2026-12-20T08:00:00.000Z"))!;
    expect(md).toContain("# PV Inverter Security Digest 2026-11-28");
  });

  it("marks findings that cite a listing page", async () => {
    const listingMsg = reportCall({
      title: "Forescout on TCP/IP stacks",
      source: "Forescout Vedere Labs",
      url: "https://www.forescout.com/blog/",
      date: "2026-11-19",
      weakness: "local",
      fleetScenario: "unclear",
      summary: "Embedded stack bugs.",
    });
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const buyer = makeBuyer(store, [listingMsg, finalMsg]);
    const { artifact } = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
    expect(artifact.findings[0].urlIsListing).toBe(true);
  });

  it("keeps the research notes and stop reason of an incomplete run", async () => {
    const toolMsg = {
      role: "assistant" as const,
      content: null,
      tool_calls: [
        {
          id: "n1",
          function: {
            name: "note_findings",
            arguments: JSON.stringify({ findings: [{ claim: "a claim", status: "open" }] }),
          },
        },
      ],
    };
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const buyer = makeBuyer(store, [toolMsg, finalMsg]);
    const { artifact } = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
    expect(artifact.status).toBe("complete");
    expect(artifact.notes).toEqual([{ claim: "a claim" }]);
  });

  it("retries a 40 s-bound 500 once, and turns a repeated 402 cumulative error into a clear message", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const bound500 = new Response(JSON.stringify({ error: "LLM completion exceeded the twin's 40 s bound" }), {
      status: 500,
    });
    const buyer = makeBuyer(store, [bound500, finalMsg]);
    const { artifact } = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
    expect(artifact.status).toBe("complete"); // retry succeeded

    // a 402 cumulative_exceeds_balance resets the stale channel record and retries ONCE;
    // when the retry fails with the same error, the run floors into an incomplete artifact
    // whose narrative carries the clear funding message
    const store2 = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const err402 = () =>
      new Response(JSON.stringify({ error: "invalid_batch_settlement_evm_cumulative_exceeds_balance" }), {
        status: 402,
      });
    const buyer2 = makeBuyer(store2, [err402(), err402()]);
    const { artifact: artifact2 } = await runDigest(
      { updatedAt: "", findings: [] },
      { buyer: buyer2, store: store2, now },
      otConfig,
    );
    expect(artifact2.status).toBe("incomplete");
    expect(artifact2.stoppedAt).toBe("wrap-up-failed");
    expect(artifact2.narrative).toMatch(/cumulative_exceeds_balance.*fund the buyer wallet/s);
    // the stale record was reset exactly once (deleted)
    expect(store2.deletes).toEqual([channelKey(USDC.address, CHANNEL_ID)]);
  });

  it("self-heals a stale channel record: 402 cumulative_exceeds_balance -> reset -> retry succeeds", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "999999" } });
    const err402 = new Response(JSON.stringify({ error: "invalid_batch_settlement_evm_cumulative_exceeds_balance" }), {
      status: 402,
    });
    // first paid call hits the stale record, the retry (after the reset) succeeds
    const buyer = makeBuyer(store, [err402, reportCall(), finalMsg]);
    const { artifact, added } = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);

    expect(artifact.status).toBe("complete");
    expect(added).toBe(1);
    // the stale channel record was deleted (reset) — and the artifact was written normally
    expect(store.deletes).toEqual([channelKey(USDC.address, CHANNEL_ID)]);
    expect(store.objects.has(STORE_KEY)).toBe(true);
  });

  it("retries a transient 402 channel_busy with backoff and completes the run", async () => {
    vi.useFakeTimers();
    try {
      const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
      // a seller-side claim holds the channel lock for the first two attempts; a rejected
      // 402 settles nothing, so the retries are free and the third attempt completes
      const busy402 = () =>
        new Response(JSON.stringify({ error: "invalid_batch_settlement_evm_channel_busy" }), { status: 402 });
      const buyer = makeBuyer(store, [busy402(), busy402(), finalMsg]);
      const run = runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
      await vi.advanceTimersByTimeAsync(8000); // flush the 2s + 4s backoff sleeps
      const { artifact } = await run;
      expect(artifact.status).toBe("complete");
    } finally {
      vi.useRealTimers();
    }
  });

  it("floors with a clear message when 402 channel_busy persists past the retries", async () => {
    vi.useFakeTimers();
    try {
      const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
      const busy402 = () =>
        new Response(JSON.stringify({ error: "invalid_batch_settlement_evm_channel_busy" }), { status: 402 });
      const buyer = makeBuyer(store, Array.from({ length: 5 }, busy402));
      const run = runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
      await vi.advanceTimersByTimeAsync(20000); // flush the 2s + 4s + 8s backoff sleeps
      const { artifact } = await run;
      expect(artifact.status).toBe("incomplete");
      expect(artifact.stoppedAt).toBe("wrap-up-failed");
      expect(artifact.narrative).toMatch(/channel_busy persists after 3 retries.*retry the run/s);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts spend from the seller-reported settlement header (the typical paid flow)", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    // 0.01 USDC = 10_000 atomic at 6 decimals, reported by the seller in X-Payment-Response
    const paid = new Response(JSON.stringify({ choices: [{ message: finalMsg }] }), {
      headers: { "X-Payment-Response": JSON.stringify({ success: true, amount: "10000" }) },
    });
    const buyer = makeBuyer(store, [paid]);
    const { artifact } = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
    expect(artifact.status).toBe("complete");
    expect(artifact.paidCalls).toBe(1);
    expect(artifact.spend).toBeCloseTo(0.01, 6);
  });

  it("retries any llm-seller 5xx once for free, then completes", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const upstream520 = new Response(JSON.stringify({ error: "Could not reach Mistral: 520" }), { status: 500 });
    const buyer = makeBuyer(store, [upstream520, reportCall(), finalMsg]);
    const { artifact } = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
    expect(artifact.status).toBe("complete"); // the free retry succeeded
  });

  it("floors a wrap-up whose seller calls keep failing (520) — artifact written, not crashed", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const upstream520 = () => new Response(JSON.stringify({ error: "Could not reach Mistral: 520" }), { status: 500 });
    const toolMsg = {
      role: "assistant" as const,
      content: null,
      tool_calls: [
        {
          id: "n1",
          function: { name: "note_findings", arguments: JSON.stringify({ findings: [{ claim: "a claim" }] }) },
        },
      ],
    };
    // hop 1 takes a note and pushes the run over the cap (0.26 > 0.25 USDC) → the next hop is
    // the wrap-up, whose two attempts both fail upstream
    const buyer = makeBuyer(store, [toolMsg, upstream520(), upstream520()], () => {
      void buyer.storage.set(CHANNEL_ID, { chargedCumulativeAmount: "260000" } as never);
    });
    const { artifact } = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
    expect(artifact.status).toBe("incomplete");
    expect(artifact.stoppedAt).toBe("wrap-up-failed");
    expect(artifact.narrative).toContain("seller side");
    expect(artifact.notes).toEqual([{ claim: "a claim" }]);
    expect(store.objects.has(STORE_KEY)).toBe(true); // the run ended in an artifact, not a crash
  });

  it("a floored run where NO paid call landed says the research failed too (2027-01-01 FI run)", async () => {
    // Every seller call fails with the cumulative-amount mismatch — the floor must not read
    // like only the wrap-up broke, and with honest accounting nothing was charged.
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const mismatch = () =>
      new Response(
        JSON.stringify({
          error:
            "Settlement failed: invalid_batch_settlement_evm_cumulative_amount_mismatch: Charged amount does not match the verified watermark",
        }),
        { status: 402 },
      );
    const buyer = makeBuyer(store, [mismatch(), mismatch()]);
    const { artifact } = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
    expect(artifact.status).toBe("incomplete");
    expect(artifact.stoppedAt).toBe("wrap-up-failed");
    expect(artifact.narrative).toContain("No paid call succeeded");
    expect(artifact.narrative).toContain("research phase failed");
    expect(artifact.paidCalls).toBe(0); // the failed 402s never touched the ledger
    expect(artifact.spend).toBe(0);
  });

  it("the flush commits findings the model deferred during research", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    // the observed failure case: the model researched, never called report_finding, and the
    // budget ended — the flush hop is where the deferred findings get committed
    const searchMsg = {
      role: "assistant" as const,
      content: null,
      tool_calls: [{ id: "s1", function: { name: "search_web", arguments: JSON.stringify({ q: "bank fraud" }) } }],
    };
    const buyer = makeBuyer(store, [searchMsg, reportCall(), finalMsg], () => {
      void buyer.storage.set(CHANNEL_ID, { chargedCumulativeAmount: "260000" } as never);
    });
    const { artifact, added } = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
    expect(artifact.status).toBe("incomplete");
    expect(artifact.stoppedAt).toBe("spend-cap");
    expect(artifact.findings).toHaveLength(1); // committed in the flush, written to the store
    expect(added).toBe(1);
    expect((await loadStore(store)).findings).toHaveLength(1);
  });

  it("a hard seller error after a commit floors into an incomplete artifact and keeps the finding (WAL)", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    // hop 1 commits a finding (persisted immediately); hop 2 dies with a hard seller error —
    // thrown twice, because one network-level throw is retried for free (sellers.ts) — the
    // run floors into an incomplete artifact instead of crashing, and the committed finding
    // is both in the artifact and already in the catalog
    const boom = new Error("boom: unrecoverable");
    const buyer = makeBuyer(store, [reportCall(), boom, boom]);
    const { artifact, added } = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
    expect(artifact.status).toBe("incomplete");
    expect(artifact.stoppedAt).toBe("wrap-up-failed");
    expect(artifact.narrative).toContain("boom: unrecoverable");
    expect(artifact.findings).toHaveLength(1);
    expect(added).toBe(1);
    const persisted = await loadStore(store);
    expect(persisted.findings).toHaveLength(1);
    expect(persisted.findings[0].title).toContain("Sungrow iSolarCloud admin bypass");
    expect(persisted.findings[0].cveIds).toEqual(["CVE-2026-107194"]); // entity key stamped at commit time
  });

  it("throws on a wrongly-shaped final answer without writing artifacts", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const wrongShape = { role: "assistant" as const, content: JSON.stringify({ prose: "not the contract" }) };
    const buyer = makeBuyer(store, [wrongShape]);
    await expect(runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig)).rejects.toThrow(
      /wrong shape/,
    );
    expect(store.objects.has(STORE_KEY)).toBe(false);
  });

  it("narrateOnly: formulates from the stored run's state with NO research hop (search not even offered)", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    // the wrap-up answers the final JSON directly — one llm call, no research loop
    let toolsSeen: string[] = [];
    let llmCalls = 0;
    const buyer = makeBuyer(store, [finalMsg], (body) => {
      llmCalls++;
      toolsSeen = ((body.tools as { function: { name: string } }[] | undefined) ?? []).map((t) => t.function.name);
    });
    const { artifact, added } = await runDigest(
      { updatedAt: "", findings: [] },
      {
        buyer,
        store,
        now,
        narrateOnly: { notes: [{ claim: "a claim" }], findings: [completeFinding as never] },
      },
      otConfig,
    );
    expect(llmCalls).toBe(1); // wrap-up only
    expect(toolsSeen).toContain("report_finding");
    expect(toolsSeen).not.toContain("search_web"); // research tools are not even offered
    expect(artifact.status).toBe("complete");
    expect(artifact.stoppedAt).toBe("done");
    expect(artifact.narrative).toBe("One new advisory.");
    expect(artifact.notes).toEqual([{ claim: "a claim" }]);
    expect(artifact.findings).toHaveLength(1); // the stored finding rides along
    expect(added).toBe(0); // nothing NEW committed — the run-end merge puts the stored finding into the catalog
    expect((await loadStore(store)).findings).toHaveLength(1);
  });

  it("narrateOnly: a renarrate keeps the source run's asOf/windowDays, not the current date", async () => {
    // The 2027-01-02 FI publication bug: dev.ts passed only notes/findings, the fresh
    // formulation was stamped with TODAY'S date while presenting the old window's research.
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const buyer = makeBuyer(store, [finalMsg]);
    const { artifact } = await runDigest(
      { updatedAt: "", findings: [] },
      {
        buyer,
        store,
        now, // "today" — must NOT end up on the artifact
        narrateOnly: { notes: [{ claim: "a claim" }], findings: [] },
        asOf: "2026-12-18", // the source run's window
        windowDays: 7, // ...and its length, deliberately different from the config's 14
      },
      otConfig,
    );
    expect(artifact.asOf).toBe("2026-12-18");
    expect(artifact.windowDays).toBe(7);
  });

  it("floors a non-JSON final answer into an incomplete artifact, keeping the notes", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const toolMsg = {
      role: "assistant" as const,
      content: null,
      tool_calls: [
        {
          id: "n1",
          function: {
            name: "note_findings",
            arguments: JSON.stringify({ findings: [{ claim: "a claim", status: "open" }] }),
          },
        },
      ],
    };
    const proseMsg = { role: "assistant" as const, content: "Nothing new this fortnight — see my notes." };
    // prose twice: the kit's one strict JSON-only retry hop runs between them, then floors
    const buyer = makeBuyer(store, [toolMsg, proseMsg, { ...proseMsg, content: "still prose, sorry" }]);
    const { artifact, added } = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
    expect(artifact.status).toBe("incomplete");
    expect(artifact.stoppedAt).toBe("unparseable-answer");
    expect(artifact.notes).toEqual([{ claim: "a claim" }]);
    expect(added).toBe(0);
    // the floor is an artifact, not an error: all three outputs were written
    expect(store.objects.has(STORE_KEY)).toBe(true);
    expect(store.objects.has(digestJsonKey(now.toISOString()))).toBe(true);
    expect(store.objects.get(digestMdKey(now.toISOString()))!).toContain("incomplete: unparseable-answer");
  });
});

describe("runDigest with the fi config (fake buyer)", () => {
  const fiFinding = {
    title: "CVE-2026-999994: FASTCash-style cash-out flaw in a Temenos Transact switch integration",
    vendor: "Temenos",
    product: "Temenos Transact",
    layer: "client-software",
    region: "africa",
    institutionType: "commercial-bank",
    evidenceQuality: "verified-advisory",
    systemicScenario: "fraudulent-disbursement",
    severity: "serious",
    source: "NVD",
    url: "https://nvd.nist.gov/vuln/detail/CVE-2026-999994",
    date: "2026-11-20",
    weakness: "software",
    exploited: "no",
    summary: "Update-path flaw in the ATM switch integration.",
    portfolioRelevance: "A client bank running this integration is exposed to cash-out fraud until patched.",
    impact: "An attacker with access to the bank's switch could trigger ATM cash-outs.",
  };
  const fiMsg = reportCall(fiFinding);
  const fiFinal = {
    role: "assistant" as const,
    content: JSON.stringify({
      narrative: "What happened: one advisory.\n\nNo relevant findings for the transfer rail this month.",
    }),
  };

  it("writes under the fi/ prefix with the fi fields, labels and the 30-day window", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const buyer = makeBuyer(store, [fiMsg, fiFinal]);
    const { artifact, added } = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, fiConfig);

    expect(artifact.windowDays).toBe(14);
    expect(added).toBe(1);
    expect((artifact.findings[0] as FiFinding).layer).toBe("client-software");
    expect(artifact.findings[0].cveIds).toEqual(["CVE-2026-999994"]); // entity key stamped in the fi run too
    // fi/ prefix, never ot/
    expect(store.objects.has("fi/findings.json")).toBe(true);
    expect(store.objects.has(storeKeys("fi").digestJsonKey(now.toISOString()))).toBe(true);
    expect(store.objects.has(storeKeys("fi").latestKey)).toBe(true);
    expect(store.objects.has("ot/findings.json")).toBe(false);
    // the rendered markdown uses the fi title and the config's plain labels
    const md = store.objects.get(storeKeys("fi").digestMdKey(now.toISOString()))!;
    expect(md).toContain("# DFI Client FI Security Digest 2026-11-28");
    expect(md).toContain("client software stack"); // layer label
    expect(md).toContain("Africa"); // region label
    expect(md).toContain("verified advisory"); // evidence-quality label
    expect(md).toContain("update/software path"); // fi weakness label
    expect(md).toContain("Impact: An attacker with access");
  });

  it("canonicalizes a known vendor alias at ingest so monographs group on one slug (subjects.ts)", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const aliasMsg = reportCall({
      ...fiFinding,
      title: "Bank of Ghana press release: coordinated cyber attacks disrupted banking apps",
      vendor: "BoG",
      product: "national payment switch",
      layer: "institution-incident",
      weakness: "protocol",
      evidenceQuality: "press-report",
      systemicScenario: "portfolio-outage",
      source: "Bank of Ghana",
      url: "https://www.bog.gov.gh/press-release",
      cveIds: undefined,
    });
    const buyer = makeBuyer(store, [aliasMsg, fiFinal]);
    await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, fiConfig);
    const persisted = await loadStore(store, storeKeys("fi").storeKey);
    expect(persisted.findings[0].vendor).toBe("Bank of Ghana");
  });

  it("feeds an invalid fi enum back at tool time and drops the finding, keeping the artifact", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const badMsg = reportCall({ ...fiFinding, layer: "rail-of-dreams" });
    const buyer = makeBuyer(store, [badMsg, fiFinal]);
    const { artifact, added } = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, fiConfig);
    // the invalid call was answered with its reason and never accumulated — the run completes
    expect(artifact.status).toBe("complete");
    expect(artifact.findings).toEqual([]);
    expect(added).toBe(0);
    // the run still ended in an artifact (empty catalog), and the model saw the rejection
    expect(JSON.parse(store.objects.get("fi/findings.json")!).findings).toEqual([]);
  });

  it("marks a press-homepage citation through the fi listing gate", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const pressMsg = reportCall({
      ...fiFinding,
      title: "MTN MoMo fraud wave",
      url: "https://www.techcabal.com", // press homepage — an index page, not the article
      cveIds: undefined,
      layer: "institution-incident",
      evidenceQuality: "press-report",
      systemicScenario: "unclear",
    });
    const buyer = makeBuyer(store, [pressMsg, fiFinal]);
    const { artifact } = await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, fiConfig);
    expect(artifact.findings[0].urlIsListing).toBe(true);
  });
});

describe("makeFindingValidator (the ingest gate)", () => {
  it("rejects a finding url that is not an https permalink", async () => {
    const validate = makeFindingValidator(otConfig);
    for (const bad of ["javascript:alert(1)", "http://example.org/a", "example.org/a", "data:text/html,x"]) {
      expect(() => validate({ ...completeFinding, url: bad } as never)).toThrow(/must be an https permalink/);
    }
    expect(() => validate({ ...completeFinding })).not.toThrow();
  });
});

describe("renderMarkdown", () => {
  const artifact = {
    runAt: "2026-12-06T08:00:00.000Z",
    asOf: "2026-12-06",
    windowDays: 14,
    status: "complete",
    stoppedAt: "done",
    spend: 0.1,
    token: "EURe",
    paidCalls: 5,
    narrative: "What happened…",
    findings: [
      {
        title: "CVE-2026-80304, CVE-2026-80306: Sungrow EYE-SV600 logger batch",
        vendor: "Sungrow",
        product: "EYE-SV600 data logger",
        severity: "serious",
        source: "NVD (CNA: DIVD)",
        url: "https://csirt.divd.nl/cves/CVE-2026-80304/",
        date: "2026-11-30",
        weakness: "identity",
        fleetScenario: true,
        exploited: "no",
        summary: "Auth bypass in the logger webserver.",
        impact: "Anyone on the internet can reach protected functions if the logger is internet-exposed.",
      },
    ],
    notes: [],
  } as const;

  it("renders plain labels instead of raw schema fields", () => {
    const md = renderMarkdown(artifact as never, otConfig);
    expect(md).toContain("# PV Inverter Security Digest 2026-12-06");
    expect(md).toContain("authentication"); // weakness label, not "identity"
    expect(md).toContain("severity: serious");
    expect(md).toContain("fleet-scale risk possible: yes");
    expect(md).toContain("Impact: Anyone on the internet");
    // jargon stripped from the rendered line
    expect(md).not.toContain("class:");
    expect(md).not.toContain("CNA");
    expect(md).not.toContain("fleet/blackout");
    // source keeps its name, loses the parenthetical
    expect(md).toContain("NVD ([link](https://csirt.divd.nl/cves/CVE-2026-80304/)");
    // exploitation status is not repeated per finding when not exploited
    expect(md).not.toContain("actively exploited");
  });

  it("marks actively exploited findings and omits the fleet tag when false", () => {
    const md = renderMarkdown(
      {
        ...artifact,
        findings: [{ ...artifact.findings[0], exploited: "yes", fleetScenario: false, severity: undefined }],
      } as never,
      otConfig,
    );
    expect(md).toContain("actively exploited");
    expect(md).not.toContain("fleet-scale risk");
    expect(md).not.toContain("severity:");
  });
});

describe("OT finding tool schema", () => {
  it("contracts the OWASP OT Top 10 2025 enum as an optional otTop10 field (FI stays OT-free)", () => {
    const findingProps = (config: typeof otConfig) =>
      (config.findingTool.function.parameters as any).properties.findings.items.properties as Record<
        string,
        { enum?: string[] }
      >;
    const required = (config: typeof otConfig) =>
      (config.findingTool.function.parameters as any).properties.findings.items.required as string[];
    expect(findingProps(otConfig).otTop10.enum).toEqual([...OT_TOP10]);
    expect(required(otConfig)).not.toContain("otTop10");
    expect(findingProps(fiConfig).otTop10).toBeUndefined();
  });
});

describe("tool-menu byte budget", () => {
  // The llm seller caps the serialized tools array (bunny_js/src/llm_schemas.ts
  // MAX_TOOLS_BYTES); the menu the loop actually sends is measured here, never guessed.
  const MAX_TOOLS_BYTES = 8192;

  it("every digest's full tool menu fits the seller's byte cap", () => {
    for (const config of [otConfig, fiConfig]) {
      const menu = [...PAID_TOOLS, noteFindingsTool, config.findingTool];
      const bytes = JSON.stringify(menu).length;
      expect(bytes, `${config.id} menu is ${bytes} bytes`).toBeLessThanOrEqual(MAX_TOOLS_BYTES);
    }
  });
});

describe("makeFindingValidator: free-text length caps", () => {
  // The caps bound the stored prompt-injection surface: these fields ride the public
  // artifacts AND the next run's ${KNOWN} prompt context (security review 2026-12-15, F2).
  const base = {
    title: "CVE-2026-1: Vendor product issue",
    url: "https://example.com/advisory",
    date: "2026-01-01",
    weakness: "identity",
    summary: "A factual summary.",
  } as unknown as import("../store.js").DigestFinding;
  const validate = () => makeFindingValidator(otConfig);

  it("rejects over-length title, summary, product and vendor, naming the field and cap", () => {
    const v = validate();
    expect(() => v({ ...base, title: "x".repeat(301) })).toThrow(/finding title is 301 characters — cap is 300/);
    expect(() => v({ ...base, summary: "s".repeat(301) })).toThrow(/finding summary is 301 characters — cap is 300/);
    expect(() => v({ ...base, product: "p".repeat(121) })).toThrow(/finding product is 121 characters — cap is 120/);
    expect(() => v({ ...base, vendor: "v".repeat(121) })).toThrow(/finding vendor is 121 characters — cap is 120/);
  });

  it("accepts at-cap fields and leaves uncapped optional fields alone", () => {
    const v = validate();
    expect(() => v({ ...base, title: "x".repeat(300), summary: "s".repeat(300) })).not.toThrow();
    expect(() => v({ ...base, product: "p".repeat(120), vendor: "V".repeat(120) })).not.toThrow();
    expect(() => v({ ...base, impact: "i".repeat(400) })).not.toThrow();
  });
});

describe("advisoryLevel + advisoryReason on latest.json (risky-bits-atlas DATA-CONTRACT.md)", () => {
  const advisoryMsg = (advisory?: string, reason?: string) => ({
    role: "assistant" as const,
    content: JSON.stringify({
      narrative: "One new advisory.",
      ...(advisory ? { advisoryLevel: advisory } : {}),
      ...(reason ? { advisoryReason: reason } : {}),
    }),
  });
  const mk = () => new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });

  it("stamps a valid pair; absent or invalid level stays omitted, never a run failure", async () => {
    const ok = mk();
    await runDigest(
      { updatedAt: "", findings: [] },
      { buyer: makeBuyer(ok, [advisoryMsg("elevated", "identity flaws recur [CVE-2025-0731]")]), store: ok, now },
      otConfig,
    );
    let latest = JSON.parse(ok.objects.get(LATEST_KEY)!) as { advisoryLevel?: string; advisoryReason?: string };
    expect(latest.advisoryLevel).toBe("elevated");
    expect(latest.advisoryReason).toBe("identity flaws recur [CVE-2025-0731]");

    // absent → no fields at all (the UI hides the chip)
    const none = mk();
    await runDigest(
      { updatedAt: "", findings: [] },
      { buyer: makeBuyer(none, [advisoryMsg()]), store: none, now },
      otConfig,
    );
    latest = JSON.parse(none.objects.get(LATEST_KEY)!) as { advisoryLevel?: string; advisoryReason?: string };
    expect("advisoryLevel" in latest).toBe(false);
    expect("advisoryReason" in latest).toBe(false);

    // invalid → omitted with a warning
    const bad = mk();
    await runDigest(
      { updatedAt: "", findings: [] },
      { buyer: makeBuyer(bad, [advisoryMsg("orange")]), store: bad, now },
      otConfig,
    );
    latest = JSON.parse(bad.objects.get(LATEST_KEY)!) as { advisoryLevel?: string; advisoryReason?: string };
    expect("advisoryLevel" in latest).toBe(false);
  });

  it("a renarrate over a corrupt previous pointer degrades to 'nothing kept' and republishes a valid one", async () => {
    const store = mk();
    await runDigest(
      { updatedAt: "", findings: [] },
      { buyer: makeBuyer(store, [advisoryMsg("elevated", "identity flaws recur")]), store, now },
      otConfig,
    );
    store.objects.set(LATEST_KEY, "{not json");
    await runDigest(
      { updatedAt: "", findings: [] },
      {
        buyer: makeBuyer(store, [finalMsg]),
        store,
        now: new Date("2026-11-29T10:00:00.000Z"),
        narrateOnly: { notes: [], findings: [] },
      },
      otConfig,
    );
    const latest = JSON.parse(store.objects.get(LATEST_KEY)!) as { advisoryLevel?: string };
    expect("advisoryLevel" in latest).toBe(false); // nothing kept — but the run completed and healed the pointer
  });

  it("a jargon-carrying reason publishes as-is (warn-only net — the register rule lives in the prompt)", async () => {
    const store = mk();
    await runDigest(
      { updatedAt: "", findings: [] },
      {
        buyer: makeBuyer(store, [advisoryMsg("high", "critical unauthenticated RCE, exploited in the wild")]),
        store,
        now,
      },
      otConfig,
    );
    const latest = JSON.parse(store.objects.get(LATEST_KEY)!) as { advisoryReason?: string };
    expect(latest.advisoryReason).toBe("critical unauthenticated RCE, exploited in the wild");
  });

  it("a reason without a level dangles in the UI — dropped; a level without a reason still publishes (bare chip)", async () => {
    const dangling = mk();
    await runDigest(
      { updatedAt: "", findings: [] },
      { buyer: makeBuyer(dangling, [advisoryMsg(undefined, "orphan reason")]), store: dangling, now },
      otConfig,
    );
    const latest = JSON.parse(dangling.objects.get(LATEST_KEY)!) as { advisoryLevel?: string; advisoryReason?: string };
    expect("advisoryLevel" in latest).toBe(false);
    expect("advisoryReason" in latest).toBe(false);

    const bare = mk();
    await runDigest(
      { updatedAt: "", findings: [] },
      { buyer: makeBuyer(bare, [advisoryMsg("high")]), store: bare, now },
      otConfig,
    );
    const bareLatest = JSON.parse(bare.objects.get(LATEST_KEY)!) as { advisoryLevel?: string; advisoryReason?: string };
    expect(bareLatest.advisoryLevel).toBe("high");
    expect("advisoryReason" in bareLatest).toBe(false);
  });

  it("the pair moves together on renarrate: no level keeps the previous pair, a new level supersedes it (absent reason = wipe)", async () => {
    // run 1 publishes the pair
    const store = mk();
    await runDigest(
      { updatedAt: "", findings: [] },
      { buyer: makeBuyer(store, [advisoryMsg("elevated", "old reason")]), store, now },
      otConfig,
    );

    // renarrate without a level → the previous pair survives (the meter never silently disappears)
    await runDigest(
      { updatedAt: "", findings: [] },
      {
        buyer: makeBuyer(store, [{ role: "assistant", content: JSON.stringify({ narrative: "Re-formulated." }) }]),
        store,
        now: new Date("2026-11-29T10:00:00.000Z"),
        narrateOnly: { notes: [], findings: [] },
      },
      otConfig,
    );
    let latest = JSON.parse(store.objects.get(LATEST_KEY)!) as { advisoryLevel?: string; advisoryReason?: string };
    expect(latest.advisoryLevel).toBe("elevated");
    expect(latest.advisoryReason).toBe("old reason");

    // a fresh research run without a level omits it — never the previous window's verdict
    await runDigest(
      { updatedAt: "", findings: [] },
      { buyer: makeBuyer(store, [finalMsg]), store, now: new Date("2026-12-13T10:00:00.000Z") },
      otConfig,
    );
    latest = JSON.parse(store.objects.get(LATEST_KEY)!) as { advisoryLevel?: string; advisoryReason?: string };
    expect("advisoryLevel" in latest).toBe(false);
    expect("advisoryReason" in latest).toBe(false);
  });
});

describe("publication rule: a floored run never overwrites latest.json", () => {
  it("wrap-up-failed keeps the previous latest pointer; the floored run's dated artifact is still written", async () => {
    const mk = () => new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });

    // run 1: a good run publishes
    const store = mk();
    const good = {
      role: "assistant" as const,
      content: JSON.stringify({ narrative: "Good narrative.", advisoryLevel: "elevated" }),
    };
    await runDigest({ updatedAt: "", findings: [] }, { buyer: makeBuyer(store, [good]), store, now }, otConfig);
    const latest1 = JSON.parse(store.objects.get(LATEST_KEY)!);
    expect(latest1.narrative).toBe("Good narrative.");
    expect(latest1.advisoryLevel).toBe("elevated");

    // run 2 on the same store: the seller 5xx-past-retry → floored → latest keeps run 1
    const err = () => new Response("upstream 520", { status: 502 });
    const now2 = new Date("2026-11-29T10:00:00.000Z");
    await runDigest(
      { updatedAt: "", findings: [] },
      { buyer: makeBuyer(store, [err(), err()]), store, now: now2 },
      otConfig,
    );
    expect(JSON.parse(store.objects.get(LATEST_KEY)!)).toEqual(latest1);
    // the floored run's truth still lives in its dated artifacts (forensics, never "latest")
    expect(store.objects.has(digestJsonKey(now2.toISOString()))).toBe(true);
    expect(store.objects.has(digestMdKey(now2.toISOString()))).toBe(true);
  });

  it("isFlooredRun: only the three floor reasons block publication", () => {
    expect(isFlooredRun("wrap-up-failed")).toBe(true);
    expect(isFlooredRun("wrap-up-timeout")).toBe(true);
    expect(isFlooredRun("unparseable-answer")).toBe(true);
    expect(isFlooredRun("done")).toBe(false);
    // a spend-cap run carries a REAL final answer — it publishes like any valid digest
    expect(isFlooredRun("spend-cap")).toBe(false);
    expect(isFlooredRun("deadline")).toBe(false);
    expect(isFlooredRun("renarrate")).toBe(false);
    expect(isFlooredRun(undefined)).toBe(false);
  });
});

describe("the retired summary field (atlas verdict-first handover)", () => {
  it("a summary in the final answer is ignored — the pointer carries the narrative and the advisory pair only", async () => {
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    await runDigest(
      { updatedAt: "", findings: [] },
      {
        buyer: makeBuyer(store, [
          {
            role: "assistant",
            content: JSON.stringify({
              narrative: "One new advisory.",
              advisoryLevel: "elevated",
              advisoryReason: "identity flaws recur",
              summary: "a legacy lede the model still emits",
            }),
          },
        ]),
        store,
        now,
      },
      otConfig,
    );
    const latest = JSON.parse(store.objects.get(LATEST_KEY)!) as Record<string, unknown>;
    expect("summary" in latest).toBe(false);
    expect(latest.advisoryLevel).toBe("elevated");
    expect(latest.advisoryReason).toBe("identity flaws recur");
  });
});

describe("runDigest ERC-8004 feedback", () => {
  const PRIVKEY = `0x${"11".repeat(32)}`;

  it("posts one feedback per paid seller when a private key is given (injected buyer, no network)", async () => {
    mockPostRunFeedback.mockClear();
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const buyer = makeBuyer(store, [reportCall(), finalMsg]);
    const prev: OtStore = { updatedAt: "", findings: [] };
    const { artifact } = await runDigest(prev, { buyer, privateKey: PRIVKEY, store, now }, otConfig);

    expect(mockPostRunFeedback).toHaveBeenCalledTimes(1);
    const arg = mockPostRunFeedback.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.runId).toBe(now.toISOString());
    expect(arg.paidCalls).toBe(artifact.paidCalls);
    // The fake buyer's responses carry no settlement receipt, so every paid call takes the
    // fallback (delta) basis and settledCalls stays 0 — the ratio is exercised in agent-kit's tests.
    expect(arg.settledCalls).toBe(0);
    expect(arg.paidCalls).toBeGreaterThan(0);
    expect((arg.sellers as { service: string }[]).map((s) => s.service)).toEqual(["llm", "search"]);
    expect(String(arg.feedbackURI)).toContain(digestJsonKey(now.toISOString()));
    expect(String(arg.feedbackHash)).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("posts nothing when the buyer was injected without a key (dev/test runs)", async () => {
    mockPostRunFeedback.mockClear();
    const store = new MemoryStore({ [channelKey(USDC.address, CHANNEL_ID)]: { chargedCumulativeAmount: "0" } });
    const buyer = makeBuyer(store, [reportCall(), finalMsg]);
    await runDigest({ updatedAt: "", findings: [] }, { buyer, store, now }, otConfig);
    expect(mockPostRunFeedback).not.toHaveBeenCalled();
  });
});
