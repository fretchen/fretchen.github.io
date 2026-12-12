/**
 * Ingest node tests — follower metrics into insights.json, per-post engagement merged into
 * performance.json (old posts and page_traffic preserved), best-effort per platform.
 */
import { describe, expect, it, vi } from "vitest";
import { collectPostMetrics, ingestAnalytics, METRICS_REFRESH_DAYS } from "../nodes/ingest.js";
import { KEYS } from "../store.js";
import { insightsSchema, performanceSchema, type Draft } from "../models.js";
import { MemoryStore } from "./memoryStore.js";

const NOW = new Date("2026-06-02T08:00:00Z");

function publishedDraft(partial: Partial<Draft> & { id: string }): Draft {
  return {
    created: "2026-05-01T00:00:00Z",
    channel: "mastodon",
    language: "en",
    content: "x",
    status: "published",
    published_at: "2026-06-01T07:00:00Z",
    platform_id: "999",
    ...partial,
  };
}

describe("ingestAnalytics", () => {
  it("writes follower counts per platform and returns true", async () => {
    const stateStore = new MemoryStore();
    const rootStore = new MemoryStore();
    const masto = {
      verifyCredentials: vi.fn(async () => ({ followers_count: 412 })),
      getStatus: vi.fn(),
      postStatus: vi.fn(),
    };
    const bsky = {
      getProfile: vi.fn(async () => ({ followersCount: 238 })),
      getPosts: vi.fn(async () => []),
      post: vi.fn(),
    };
    const ok = await ingestAnalytics({
      stateStore,
      rootStore,
      mastodon: masto as never,
      bluesky: bsky as never,
      now: NOW,
    });
    expect(ok).toBe(true);
    const insights = insightsSchema.parse(stateStore.readJson(KEYS.insights));
    expect(insights.social_metrics?.mastodon?.followers).toBe(412);
    expect(insights.social_metrics?.bluesky?.followers).toBe(238);
  });

  it("one platform failing does not fail the ingest", async () => {
    const stateStore = new MemoryStore();
    const masto = {
      verifyCredentials: vi.fn(async () => {
        throw new Error("down");
      }),
      getStatus: vi.fn(),
      postStatus: vi.fn(),
    };
    const bsky = {
      getProfile: vi.fn(async () => ({ followersCount: 7 })),
      getPosts: vi.fn(async () => []),
      post: vi.fn(),
    };
    const ok = await ingestAnalytics({
      stateStore,
      rootStore: new MemoryStore(),
      mastodon: masto as never,
      bluesky: bsky as never,
      now: NOW,
    });
    expect(ok).toBe(true);
    const insights = insightsSchema.parse(stateStore.readJson(KEYS.insights));
    expect(insights.social_metrics?.bluesky?.followers).toBe(7);
    expect(insights.social_metrics?.mastodon).toBeUndefined();
  });
});

describe("collectPostMetrics", () => {
  it("refreshes recent posts and preserves old posts + page_traffic", async () => {
    const stateStore = new MemoryStore();
    const recent = publishedDraft({ id: "recent-1" });
    const old = publishedDraft({
      id: "old-1",
      published_at: new Date(NOW.getTime() - (METRICS_REFRESH_DAYS + 5) * 86_400_000).toISOString(),
    });
    stateStore.seed(KEYS.queue, { drafts: [], approved: [], published: [recent, old], rejected: [] });
    stateStore.seed(KEYS.performance, {
      posts: [
        {
          id: "old-1",
          channel: "mastodon",
          published_at: old.published_at!,
          platform_id: "555",
          reblogs: 9,
          favourites: 9,
          replies: 9,
        },
      ],
      page_traffic: { "/blog/7": 100 },
    });
    const masto = {
      verifyCredentials: vi.fn(),
      postStatus: vi.fn(),
      getStatus: vi.fn(async () => ({ reblogs_count: 4, favourites_count: 31, replies_count: 2 })),
    };
    await collectPostMetrics({ stateStore, rootStore: new MemoryStore(), mastodon: masto as never }, NOW);
    const perf = performanceSchema.parse(stateStore.readJson(KEYS.performance));
    const byId = new Map(perf.posts!.map((p) => [p.id, p]));
    expect(byId.get("recent-1")?.favourites).toBe(31);
    expect(byId.get("old-1")?.favourites).toBe(9); // untouched
    expect(perf.page_traffic).toEqual({ "/blog/7": 100 }); // preserved
    expect(masto.getStatus).toHaveBeenCalledTimes(1); // only the recent post re-fetched
  });

  it("bluesky engagement maps repost/like/reply counts", async () => {
    const stateStore = new MemoryStore();
    const d = publishedDraft({ id: "bsky-1", channel: "bluesky", platform_id: "at://x/post/1" });
    stateStore.seed(KEYS.queue, { drafts: [], approved: [], published: [d], rejected: [] });
    stateStore.seed(KEYS.performance, { posts: [] });
    const bsky = {
      getProfile: vi.fn(),
      post: vi.fn(),
      getPosts: vi.fn(async () => [{ uri: "at://x/post/1", repostCount: 5, likeCount: 40, replyCount: 3 }]),
    };
    await collectPostMetrics({ stateStore, rootStore: new MemoryStore(), bluesky: bsky as never }, NOW);
    const perf = performanceSchema.parse(stateStore.readJson(KEYS.performance));
    expect(perf.posts![0]).toMatchObject({ id: "bsky-1", reblogs: 5, favourites: 40, replies: 3 });
  });
});
