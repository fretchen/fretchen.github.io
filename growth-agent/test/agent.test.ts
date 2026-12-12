/**
 * The Monday LLM loop, tested without network or money: the buyer's `fetchWithPayment` is
 * faked at the HTTP level (the llm seller returns scripted chat completions, the web seller
 * canned results), the stores are in-memory, and the spend ledger reads the fake
 * X-Payment-Response headers.
 */
import { describe, expect, it, vi } from "vitest";
import { StoreChannelStorage, type Buyer } from "@fretchen/agent-kit";
import type { SettlementTokenInfo } from "@fretchen/chain-utils";
import { commitDraftsTool, GROWTH_MEMORY_KEY, normalizeHashtags, runGrowthLoop, validateCommit } from "../agent.js";
import { contentQueueSchema, insightsSchema, type ContentPlan, type Strategy } from "../models.js";
import { KEYS } from "../store.js";
import { MemoryStore } from "./memoryStore.js";

const NOW = new Date("2026-06-01T08:00:00Z"); // a Monday

const USDC = {
  address: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
  decimals: 6,
  symbol: "USDC",
} as unknown as SettlementTokenInfo;

interface ScriptedMsg {
  content?: string | null;
  tool_calls?: { id: string; function: { name: string; arguments: string } }[];
}

/** A fake buyer whose fetchWithPayment routes llm/web seller URLs to scripted responses. */
function fakeBuyer(chatScript: ScriptedMsg[], opts: { chargeAtomic?: string } = {}) {
  const calls: string[] = [];
  let chatIdx = 0;
  const storage = new StoreChannelStorage(new MemoryStore(), USDC.address, "growth-internal/channels/");
  const fetchWithPayment = vi.fn(async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    const headers = { "x-payment-response": JSON.stringify({ amount: opts.chargeAtomic ?? "1000" }) };
    if (url.startsWith("https://llm-agent.fretchen.eu")) {
      const msg = chatScript[Math.min(chatIdx++, chatScript.length - 1)];
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", ...msg } }] }), {
        status: 200,
        headers,
      });
    }
    if (url.startsWith("https://web-agent.fretchen.eu")) {
      return new Response(JSON.stringify({ results: [{ title: "t", url: "https://www.fretchen.eu/blog/7/" }] }), {
        status: 200,
        headers,
      });
    }
    throw new Error(`unexpected url ${url}`);
  });
  const buyer: Buyer = {
    fetchWithPayment: fetchWithPayment as never,
    address: "0x1111111111111111111111111111111111111111",
    token: USDC,
    storage,
  };
  return { buyer, calls };
}

const strategy = {
  content_pillars: ["p"],
  channels: ["mastodon", "bluesky"],
  tone: "t",
  target_audience: "a",
  website_url: "https://fretchen.eu",
} as Strategy;

const plan: ContentPlan = {
  items: [
    {
      page_url: "https://www.fretchen.eu/blog/7/",
      page_title: "Post 7",
      page_description: "desc",
      channel: "mastodon",
      scheduled_at: "2026-06-02T07:00:00.000Z",
    },
  ],
  diagnostics: {},
};

const finalAnswer = JSON.stringify({ narrative: "Posted one draft." });

const insightsArgs = {
  growth_opportunities: ["one", "two", "three", "four", "five"],
  best_pages_for_social: [
    { url: "https://www.fretchen.eu/blog/7/", title: "Post 7", reason: "r", selection_type: "proven" },
  ],
};

function commitInsightsCall(id: string): ScriptedMsg {
  return { tool_calls: [{ id, function: { name: "commit_insights", arguments: JSON.stringify(insightsArgs) } }] };
}

function commitCall(id: string, findings: unknown[]): ScriptedMsg {
  return {
    tool_calls: [{ id, function: { name: "commit_drafts", arguments: JSON.stringify({ findings }) } }],
  };
}

const validDraft = {
  page_url: "https://www.fretchen.eu/blog/7/",
  page_title: "Post 7",
  channel: "mastodon",
  content: "A hook. https://www.fretchen.eu/blog/7/",
  hashtags: ["gametheory", "#x402"],
  scheduled_at: "2026-06-02T07:00:00.000Z",
};

function setup() {
  const stateStore = new MemoryStore();
  const rootStore = new MemoryStore();
  stateStore.seed(KEYS.queue, { drafts: [], approved: [], published: [], rejected: [] });
  return { stateStore, rootStore };
}

describe("validateCommit", () => {
  it("throws a field-oriented error the model can correct in one hop", () => {
    let message = "";
    try {
      validateCommit({ channel: "mastodon", content: "x" }, NOW); // page_url missing
    } catch (err) {
      message = String((err as Error).message);
    }
    expect(message).toContain("commit_drafts item invalid");
    expect(message).toContain("page_url");
    expect(message).toContain("Each item needs:");
    expect(message).not.toMatch(/"code": "invalid_type"/); // no raw zod JSON
  });

  it("stamps id/created/status/link deterministically and normalizes hashtags", () => {
    const d = validateCommit(validDraft, NOW);
    expect(d.id).toMatch(/^draft_mastodon_en_20260601080000_\d+$/);
    expect(d.created).toBe(NOW.toISOString());
    expect(d.status).toBe("pending_approval");
    expect(d.link).toBe("https://www.fretchen.eu/blog/7/?utm_source=mastodon&utm_campaign=growth-agent");
    expect(d.hashtags).toEqual(["#gametheory", "#x402"]);
    expect(d.source_blog_post).toBe("Post 7");
  });

  it("rejects a page_url that is not the site's own https page (prompt-injection hardening)", () => {
    expect(() => validateCommit({ ...validDraft, page_url: "javascript:alert(1)" }, NOW)).toThrowError(/page_url/);
    expect(() => validateCommit({ ...validDraft, page_url: "javascript:alert(1)" }, NOW)).toThrowError(/fretchen\.eu/);
    expect(() => validateCommit({ ...validDraft, page_url: "https://evil.com/x" }, NOW)).toThrowError(/page_url/);
  });
});

describe("normalizeHashtags", () => {
  it("prefixes, dedupes case-insensitively, preserves order", () => {
    expect(normalizeHashtags(["a", "#A", " b ", "", "#c"])).toEqual(["#a", "#b", "#c"]);
    expect(normalizeHashtags(undefined)).toEqual([]);
  });
});

describe("runGrowthLoop", () => {
  it("complete run: commits drafts via WAL, writes insights + llm_analysis, answers JSON", async () => {
    const { stateStore, rootStore } = setup();
    const { buyer } = fakeBuyer([
      { tool_calls: [{ id: "t1", function: { name: "read_analytics", arguments: "{}" } }] },
      commitCall("t2", [{ ...validDraft, content: undefined }]), // invalid: content required
      commitCall("t3", [
        validDraft,
        { ...validDraft, channel: "bluesky", page_url: "https://www.fretchen.eu/blog/28/" },
      ]),
      commitInsightsCall("ti"),
      { content: finalAnswer },
    ]);
    const res = await runGrowthLoop({
      stateStore,
      rootStore,
      buyer,
      plan,
      strategy,
      now: NOW,
    });
    expect(res.status).toBe("complete");
    expect(res.stoppedAt).toBe("done");
    expect(res.drafts).toHaveLength(2);

    // WAL: both drafts are in the queue, pending approval
    const queue = contentQueueSchema.parse(stateStore.readJson(KEYS.queue));
    expect(queue.drafts).toHaveLength(2);
    expect(queue.drafts!.every((d) => d.status === "pending_approval")).toBe(true);
    expect(queue.drafts![0].link).toContain("utm_source=mastodon");

    // the invalid commit was fed back, not silently dropped: the tool result for t2 said invalid
    // (the loop logged it; assert via the second draft's content being the valid one)
    expect(queue.drafts!.every((d) => d.content.length > 0)).toBe(true);

    // insights.json projection + the kit memory doc, both written by commit_insights (WAL, during the loop)
    const insights = insightsSchema.parse(stateStore.readJson(KEYS.insights));
    expect(insights.growth_opportunities).toHaveLength(5);
    expect(insights.best_pages_for_social).toHaveLength(1);
    expect(insights.last_analysis).toBe(NOW.toISOString());
    const mem = stateStore.readJson(GROWTH_MEMORY_KEY) as {
      rounds: number;
      data: { growth_opportunities: string[] };
    };
    expect(mem.rounds).toBe(1);
    expect(mem.data.growth_opportunities).toHaveLength(5);
    expect(stateStore.readJson("llm_analysis.json")).toBeNull(); // the duplicate is gone

    // the answer is narrative-only
    expect(res.answer.narrative).toBe("Posted one draft.");
  });

  it("spend cap ends in an incomplete wrap-up, not a crash", async () => {
    const { stateStore, rootStore } = setup();
    // each paid call charges 0.20 USDC → after two calls the 0.25 cap is hit
    const { buyer } = fakeBuyer(
      [
        { tool_calls: [{ id: "t1", function: { name: "search_web", arguments: JSON.stringify({ q: "x402 news" }) } }] },
        { tool_calls: [{ id: "t2", function: { name: "search_web", arguments: JSON.stringify({ q: "more" }) } }] },
        // wrap-up hop: answer directly
        { content: finalAnswer },
      ],
      { chargeAtomic: "200000" },
    );
    const res = await runGrowthLoop({ stateStore, rootStore, buyer, plan, strategy, now: NOW });
    expect(res.status).toBe("incomplete");
    expect(res.stoppedAt).toBe("spend-cap");
    expect(res.answer.narrative).toBe("Posted one draft.");
    expect(res.spend).toBeGreaterThanOrEqual(0.25);
  });

  it("a prose final answer floors the run instead of crashing — and does NOT clobber prior insights", async () => {
    const { stateStore, rootStore } = setup();
    // last week's insights are already stored; the floored run must leave them untouched
    stateStore.seed(KEYS.insights, {
      social_metrics: { mastodon: { followers: 412 } },
      growth_opportunities: ["keep me"],
      last_analysis: "2026-05-25T08:00:00Z",
    });
    const { buyer } = fakeBuyer([{ content: "here is your digest, in prose…" }]);
    const res = await runGrowthLoop({ stateStore, rootStore, buyer, plan, strategy, now: NOW });
    expect(res.status).toBe("incomplete");
    expect(res.stoppedAt).toBe("unparseable-answer");
    expect(res.answer.narrative).toContain("not valid JSON");
    const insights = insightsSchema.parse(stateStore.readJson(KEYS.insights));
    expect(insights.growth_opportunities).toEqual(["keep me"]);
    expect(insights.last_analysis).toBe("2026-05-25T08:00:00Z");
    expect(insights.social_metrics?.mastodon?.followers).toBe(412);
    expect(stateStore.readJson("llm_analysis.json")).toBeNull();
  });

  it("commit_insights with an empty opportunities list is rejected (anti-clobber guard)", async () => {
    const { stateStore, rootStore } = setup();
    stateStore.seed(KEYS.insights, { social_metrics: {}, growth_opportunities: ["keep me"] });
    const { buyer } = fakeBuyer([
      {
        tool_calls: [
          { id: "ti", function: { name: "commit_insights", arguments: JSON.stringify({ growth_opportunities: [] }) } },
        ],
      },
      { content: finalAnswer },
    ]);
    const res = await runGrowthLoop({ stateStore, rootStore, buyer, plan, strategy, now: NOW });
    expect(res.status).toBe("complete");
    const insights = insightsSchema.parse(stateStore.readJson(KEYS.insights));
    expect(insights.growth_opportunities).toEqual(["keep me"]); // unchanged — the empty commit was rejected
    expect(stateStore.readJson("llm_analysis.json")).toBeNull();
  });

  it("commit_insights with a non-site URL is rejected (prompt-injection hardening), prior insights survive", async () => {
    const { stateStore, rootStore } = setup();
    stateStore.seed(KEYS.insights, { social_metrics: {}, growth_opportunities: ["keep me"] });
    const { buyer } = fakeBuyer([
      {
        tool_calls: [
          {
            id: "ti",
            function: {
              name: "commit_insights",
              arguments: JSON.stringify({
                growth_opportunities: ["attacker text"],
                best_pages_for_social: [{ url: "javascript:alert(1)", title: "t", reason: "r" }],
              }),
            },
          },
        ],
      },
      { content: finalAnswer },
    ]);
    const res = await runGrowthLoop({ stateStore, rootStore, buyer, plan, strategy, now: NOW });
    expect(res.status).toBe("complete");
    const insights = insightsSchema.parse(stateStore.readJson(KEYS.insights));
    expect(insights.growth_opportunities).toEqual(["keep me"]); // unchanged — the invalid commit was rejected
    expect(stateStore.readJson("llm_analysis.json")).toBeNull();
  });

  it("requires a buyer or key", async () => {
    const { stateStore, rootStore } = setup();
    await expect(runGrowthLoop({ stateStore, rootStore, plan, strategy, now: NOW })).rejects.toThrow(
      /privateKey or an injected buyer/,
    );
  });
});

describe("commit_drafts tool shape", () => {
  it("is the finding tool with a batched max-3 findings array", () => {
    expect(commitDraftsTool.function.name).toBe("commit_drafts");
    const params = commitDraftsTool.function.parameters as { properties: { findings: { maxItems: number } } };
    expect(params.properties.findings.maxItems).toBe(3);
  });
});
