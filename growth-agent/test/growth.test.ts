/**
 * The cron handler's run logic: daily = ingest + publish only (no LLM, no buyer key needed);
 * Monday additionally = plan + the x402 loop (a missing buyer key degrades to
 * insights=false, never a crashed run). handle() itself is covered by handle.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import { runGrowth } from "../growth.js";
import { contentQueueSchema, type Draft } from "../models.js";
import { KEYS } from "../store.js";
import { MemoryStore } from "./memoryStore.js";

const TUESDAY = new Date("2026-06-02T08:00:00Z");
const MONDAY = new Date("2026-06-01T08:00:00Z");

const sitemapFetch = vi.fn(
  async () =>
    new Response(
      `<urlset><url><loc>https://www.fretchen.eu/blog/7/</loc></url><url><loc>https://www.fretchen.eu/blog/28/</loc></url></urlset>`,
      { status: 200 },
    ),
) as unknown as typeof fetch;

function dueDraft(): Draft {
  return {
    id: "d1",
    created: "2026-05-30T00:00:00Z",
    channel: "mastodon",
    language: "en",
    content: "hello",
    status: "approved",
    scheduled_at: "2026-06-02T07:00:00Z",
  };
}

function setup() {
  const stateStore = new MemoryStore();
  const rootStore = new MemoryStore();
  stateStore.seed(KEYS.queue, { drafts: [], approved: [dueDraft()], published: [], rejected: [] });
  const masto = {
    verifyCredentials: vi.fn(async () => ({ followers_count: 10 })),
    getStatus: vi.fn(async () => ({ reblogs_count: 0, favourites_count: 1, replies_count: 0 })),
    postStatus: vi.fn(async () => ({ id: "777" })),
  };
  const bsky = {
    getProfile: vi.fn(async () => ({ followersCount: 5 })),
    getPosts: vi.fn(async () => []),
    post: vi.fn(),
  };
  return { stateStore, rootStore, clients: { mastodon: masto as never, bluesky: bsky as never }, masto };
}

describe("runGrowth on a non-Monday", () => {
  it("runs ingest + publish only — no plan, no LLM loop, no buyer key needed", async () => {
    const { stateStore, rootStore, clients, masto } = setup();
    const res = await runGrowth({ stateStore, rootStore, clients, now: TUESDAY, fetchFn: sitemapFetch });
    expect(res.analytics).toBe(true);
    expect(res.published).toEqual(["d1"]);
    expect(res.plan_created).toBe(false);
    expect(res.insights).toBe(false);
    expect(res.drafts_created).toBe(0);
    expect(masto.postStatus).toHaveBeenCalledTimes(1);
    // the due draft moved to published
    const queue = contentQueueSchema.parse(stateStore.readJson(KEYS.queue));
    expect(queue.published).toHaveLength(1);
    expect(queue.approved).toHaveLength(0);
  });
});

describe("runGrowth on a Monday", () => {
  it("plans and attempts the loop; without a buyer key the loop degrades gracefully", async () => {
    const { stateStore, rootStore, clients } = setup();
    const res = await runGrowth({
      stateStore,
      rootStore,
      clients,
      now: MONDAY,
      rng: () => 0.5,
      fetchFn: sitemapFetch,
      // no privateKey, no GROWTH_AGENT_BUYER_PRIVATE_KEY in the test env
    });
    expect(res.plan_created).toBe(true); // registry built from the fake sitemap, pipeline refilled
    expect(res.insights).toBe(false); // loop threw (no buyer key) and was caught
    expect(res.drafts_created).toBe(0);
    // the draft's slot (Jun 2) is still in the future on Monday Jun 1 → not published yet
    expect(res.published).toEqual([]);
    const queue = contentQueueSchema.parse(stateStore.readJson(KEYS.queue));
    expect(queue.approved).toHaveLength(1);
    // content_plan.json was written
    expect(stateStore.readJson(KEYS.plan)).not.toBeNull();
  });
});
