/**
 * Publish node tests — approved drafts publish only when due, within char limits, and get
 * stamped with platform_id/published_at. The human approval gate is upstream (growthapi);
 * this node never publishes unapproved drafts.
 */
import { describe, expect, it, vi } from "vitest";
import { CHAR_LIMITS, publishApprovedDrafts } from "../nodes/publish.js";
import { KEYS } from "../store.js";
import { contentQueueSchema, type ContentQueue, type Draft } from "../models.js";
import { MemoryStore } from "./memoryStore.js";

const NOW = new Date("2026-06-02T08:00:00Z");

function draft(partial: Partial<Draft> & { id: string }): Draft {
  return {
    created: "2026-05-30T00:00:00Z",
    channel: "mastodon",
    language: "en",
    content: "hello",
    status: "approved",
    ...partial,
  };
}

function fakeMastodon() {
  return {
    verifyCredentials: vi.fn(async () => ({ followers_count: 100 })),
    getStatus: vi.fn(async () => ({ reblogs_count: 1, favourites_count: 2, replies_count: 3 })),
    postStatus: vi.fn(async () => ({ id: "12345" })),
  };
}

function fakeBluesky() {
  return {
    getProfile: vi.fn(async () => ({ followersCount: 50 })),
    getPosts: vi.fn(async () => []),
    post: vi.fn(async () => ({ uri: "at://did:plc:x/app.bsky.feed.post/abc" })),
  };
}

async function readQueue(store: MemoryStore): Promise<ContentQueue> {
  const raw = await store.get(KEYS.queue);
  return contentQueueSchema.parse(JSON.parse(raw!));
}

describe("publishApprovedDrafts", () => {
  it("publishes a due mastodon draft and stamps it", async () => {
    const store = new MemoryStore();
    const d = draft({ id: "d1", scheduled_at: "2026-06-02T07:00:00Z" });
    store.seed(KEYS.queue, { drafts: [], approved: [d], published: [], rejected: [] });
    const masto = fakeMastodon();
    const published = await publishApprovedDrafts({
      stateStore: store,
      mastodon: masto as never,
      now: NOW,
    });
    expect(published).toEqual(["d1"]);
    expect(masto.postStatus).toHaveBeenCalledWith("hello", { visibility: "public", language: "en" });
    const queue = await readQueue(store);
    expect(queue.approved).toHaveLength(0);
    expect(queue.published).toHaveLength(1);
    expect(queue.published![0].platform_id).toBe("12345");
    expect(queue.published![0].status).toBe("published");
    expect(queue.published![0].published_at).toBe(NOW.toISOString());
  });

  it("publishes a bluesky draft with the at:// uri as platform_id", async () => {
    const store = new MemoryStore();
    store.seed(KEYS.queue, {
      drafts: [],
      approved: [
        draft({
          id: "b1",
          channel: "bluesky",
          link: "https://www.fretchen.eu/blog/7/",
          scheduled_at: "2026-06-01T07:00:00Z",
        }),
      ],
      published: [],
      rejected: [],
    });
    const bsky = fakeBluesky();
    const published = await publishApprovedDrafts({ stateStore: store, bluesky: bsky as never, now: NOW });
    expect(published).toEqual(["b1"]);
    expect(bsky.post).toHaveBeenCalledWith("hello", "https://www.fretchen.eu/blog/7/");
    const queue = await readQueue(store);
    expect(queue.published![0].platform_id).toBe("at://did:plc:x/app.bsky.feed.post/abc");
  });

  it("skips drafts scheduled in the future", async () => {
    const store = new MemoryStore();
    store.seed(KEYS.queue, {
      drafts: [],
      approved: [draft({ id: "f1", scheduled_at: "2026-06-03T07:00:00Z" })],
      published: [],
      rejected: [],
    });
    const masto = fakeMastodon();
    const published = await publishApprovedDrafts({ stateStore: store, mastodon: masto as never, now: NOW });
    expect(published).toEqual([]);
    expect(masto.postStatus).not.toHaveBeenCalled();
    expect((await readQueue(store)).approved).toHaveLength(1);
  });

  it("publishes immediately when scheduled_at is null", async () => {
    const store = new MemoryStore();
    store.seed(KEYS.queue, {
      drafts: [],
      approved: [draft({ id: "n1", scheduled_at: null })],
      published: [],
      rejected: [],
    });
    const masto = fakeMastodon();
    expect(await publishApprovedDrafts({ stateStore: store, mastodon: masto as never, now: NOW })).toEqual(["n1"]);
  });

  it("skips oversized drafts (char limit), leaves them approved", async () => {
    const store = new MemoryStore();
    const long = "x".repeat(CHAR_LIMITS.mastodon + 1);
    store.seed(KEYS.queue, {
      drafts: [],
      approved: [draft({ id: "big", content: long, scheduled_at: "2026-06-01T07:00:00Z" })],
      published: [],
      rejected: [],
    });
    const masto = fakeMastodon();
    expect(await publishApprovedDrafts({ stateStore: store, mastodon: masto as never, now: NOW })).toEqual([]);
    expect(masto.postStatus).not.toHaveBeenCalled();
    expect((await readQueue(store)).approved).toHaveLength(1);
  });

  it("a failing platform call keeps the draft approved", async () => {
    const store = new MemoryStore();
    store.seed(KEYS.queue, {
      drafts: [],
      approved: [draft({ id: "e1", scheduled_at: "2026-06-01T07:00:00Z" })],
      published: [],
      rejected: [],
    });
    const masto = {
      ...fakeMastodon(),
      postStatus: vi.fn(async () => {
        throw new Error("500");
      }),
    };
    expect(await publishApprovedDrafts({ stateStore: store, mastodon: masto as never, now: NOW })).toEqual([]);
    expect((await readQueue(store)).approved).toHaveLength(1);
  });

  it("empty queue publishes nothing", async () => {
    const store = new MemoryStore();
    store.seed(KEYS.queue, { drafts: [], approved: [], published: [], rejected: [] });
    expect(await publishApprovedDrafts({ stateStore: store, now: NOW })).toEqual([]);
  });
});
