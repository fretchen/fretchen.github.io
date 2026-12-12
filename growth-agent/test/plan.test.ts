/**
 * Plan node tests — the deterministic Monday planner: registry handling, exclusions,
 * half-life weighted draw, schedule hole-filling, pipeline target.
 */
import { describe, expect, it, vi } from "vitest";
import {
  buildPlanItems,
  lastPublishedDays,
  pendingPipelineUrls,
  planDraftSchedule,
  planNode,
  prepareRegistryUrls,
  weightForDays,
  weightedDraw,
  PIPELINE_TARGET,
  type SelectedPage,
} from "../nodes/plan.js";
import { contentPlanSchema, type ContentQueue } from "../models.js";
import { KEYS, loadModel } from "../store.js";
import { MemoryStore } from "./memoryStore.js";

const NOW = new Date("2026-06-01T08:00:00Z"); // a Monday

/** Deterministic rng: cycles through the given values. */
function seqRng(values: number[]): () => number {
  let i = 0;
  return () => values[i++ % values.length];
}

function queueOf(partial: Partial<ContentQueue>): ContentQueue {
  return { drafts: [], approved: [], published: [], rejected: [], ...partial };
}

describe("weightForDays", () => {
  it("never-published pages get weight 1", () => {
    expect(weightForDays(null, 30)).toBe(1);
  });
  it("freshly published pages get weight 0, half-life gives 0.5", () => {
    expect(weightForDays(0, 30)).toBe(0);
    expect(weightForDays(30, 30)).toBeCloseTo(0.5);
  });
});

describe("weightedDraw", () => {
  it("draws distinct pages, needed count", () => {
    const urls = ["https://www.fretchen.eu/a/", "https://www.fretchen.eu/b/", "https://www.fretchen.eu/c/"];
    const chosen = weightedDraw(urls, new Map(), 2, 30, seqRng([0.1, 0.9]));
    expect(chosen).toHaveLength(2);
    expect(new Set(chosen.map((c) => c.page_url)).size).toBe(2);
  });
  it("falls back to uniform when all weights are zero", () => {
    const urls = ["https://www.fretchen.eu/a/", "https://www.fretchen.eu/b/"];
    const last = new Map([
      ["https://www.fretchen.eu/a/", 0],
      ["https://www.fretchen.eu/b/", 0],
    ]);
    const chosen = weightedDraw(urls, last, 2, 30, seqRng([0.5, 0.5]));
    expect(chosen).toHaveLength(2);
  });
});

describe("planDraftSchedule", () => {
  it("empty queue: one slot per day from tomorrow 07:00 UTC, alternating channels", () => {
    const schedule = planDraftSchedule(queueOf({}), 3, NOW);
    expect(schedule).toHaveLength(3);
    expect(schedule[0][1].toISOString()).toBe("2026-06-02T07:00:00.000Z");
    expect(schedule[1][1].toISOString()).toBe("2026-06-03T07:00:00.000Z");
    expect(schedule.map((s) => s[0])).toEqual(["mastodon", "bluesky", "mastodon"]);
  });

  it("fills the earliest free days around occupied days", () => {
    const queue = queueOf({
      drafts: [
        {
          id: "d1",
          created: "2026-05-30T00:00:00Z",
          channel: "mastodon",
          language: "en",
          content: "x",
          status: "pending_approval",
          scheduled_at: "2026-06-02T07:00:00.000Z", // occupies Jun 2
        },
      ],
    });
    const schedule = planDraftSchedule(queue, 2, NOW);
    expect(schedule.map((s) => s[1].toISOString().slice(0, 10))).toEqual(["2026-06-03", "2026-06-04"]);
  });

  it("zero needed returns empty", () => {
    expect(planDraftSchedule(queueOf({}), 0, NOW)).toEqual([]);
  });
});

describe("pipeline blocking", () => {
  it("pendingPipelineUrls blocks draft links and future-approved links only", () => {
    const queue = queueOf({
      drafts: [
        {
          id: "d",
          created: "2026-05-30T00:00:00Z",
          channel: "mastodon",
          language: "en",
          content: "x",
          link: "https://www.fretchen.eu/blog/7?x=1",
        },
      ],
      approved: [
        {
          id: "a1",
          created: "2026-05-30T00:00:00Z",
          channel: "bluesky",
          language: "en",
          content: "x",
          link: "https://www.fretchen.eu/blog/9/",
          scheduled_at: "2026-06-10T07:00:00Z",
        },
        {
          id: "a2",
          created: "2026-05-30T00:00:00Z",
          channel: "bluesky",
          language: "en",
          content: "x",
          link: "https://www.fretchen.eu/blog/8/",
          scheduled_at: "2026-05-30T07:00:00Z",
        }, // past → not blocking
      ],
    });
    const blocked = pendingPipelineUrls(queue, NOW);
    expect(blocked.has("https://www.fretchen.eu/blog/7/")).toBe(true); // query stripped by normalizeUrl
    expect(blocked.has("https://www.fretchen.eu/blog/9/")).toBe(true);
    expect(blocked.has("https://www.fretchen.eu/blog/8/")).toBe(false);
  });
});

describe("lastPublishedDays", () => {
  it("days since the latest publication per page", () => {
    const queue = queueOf({
      published: [
        {
          id: "p1",
          created: "2026-05-01T00:00:00Z",
          channel: "mastodon",
          language: "en",
          content: "x",
          link: "https://www.fretchen.eu/blog/7/",
          published_at: "2026-05-22T07:00:00Z",
          scheduled_at: "2026-05-22T07:00:00Z",
        },
      ],
    });
    const days = lastPublishedDays(queue, NOW);
    expect(days.get("https://www.fretchen.eu/blog/7/")).toBeCloseTo(10.0417, 2);
  });
});

describe("prepareRegistryUrls", () => {
  it("prefers an existing registry_clean.json", async () => {
    const store = new MemoryStore();
    store.seed(KEYS.registryClean, {
      source: "s",
      generated_at: "2026-06-01T00:00:00Z",
      count: 2,
      urls: ["https://www.fretchen.eu/", "https://www.fretchen.eu/blog/7/"],
      excluded_count: 5,
    });
    const res = await prepareRegistryUrls(store, { fetchFn: vi.fn() });
    expect(res.refreshed).toBe(false);
    expect(res.urls).toHaveLength(2);
    expect(res.excludedCount).toBe(5);
  });

  it("builds a fresh registry from the sitemap and applies exclusions", async () => {
    const store = new MemoryStore();
    store.seed(KEYS.registryExcluded, {
      urls: ["https://www.fretchen.eu/blog/9/"],
      prefixes: ["/blog/secret"],
    });
    const fetchFn = vi.fn(
      async () =>
        new Response(
          `<?xml version="1.0"?><urlset><url><loc>https://www.fretchen.eu/blog/7/</loc></url><url><loc>https://www.fretchen.eu/blog/9/</loc></url><url><loc>https://www.fretchen.eu/blog/secret/1/</loc></url></urlset>`,
          { status: 200 },
        ),
    ) as unknown as typeof fetch;
    const res = await prepareRegistryUrls(store, { fetchFn });
    expect(res.refreshed).toBe(true);
    expect(res.urls).toEqual(["https://www.fretchen.eu/blog/7/"]);
    expect(res.excludedCount).toBe(2);
    expect(store.readJson(KEYS.registry)).not.toBeNull();
  });
});

const sitemapFetch = vi.fn(
  async () =>
    new Response(
      `<urlset>${Array.from({ length: 12 }, (_, i) => `<url><loc>https://www.fretchen.eu/blog/${i + 1}/</loc></url>`).join("")}</urlset>`,
      { status: 200 },
    ),
) as unknown as typeof fetch;
const metaFetch = vi.fn(
  async (url: string | URL | Request) =>
    new Response(
      `<html><head><title>Post ${typeof url === "string" ? url : url instanceof URL ? url.href : url.url}</title><meta name="description" content="desc ${typeof url === "string" ? url : url instanceof URL ? url.href : url.url}"></head></html>`,
      { status: 200 },
    ),
) as unknown as typeof fetch;

describe("planNode", () => {
  it("creates a plan up to the pipeline target", async () => {
    const store = new MemoryStore();
    store.seed(KEYS.queue, queueOf({}));
    const res = await planNode({ stateStore: store, now: NOW, rng: seqRng([0.3]), fetchFn: sitemapFetch });
    expect(res.planCreated).toBe(true);
    const plan = await loadModel(store, KEYS.plan, contentPlanSchema, { items: [] });
    expect(plan.items).toHaveLength(PIPELINE_TARGET);
    expect(plan.items!.every((i) => ["mastodon", "bluesky"].includes(i.channel))).toBe(true);
    expect(plan.items![0].scheduled_at).toBe("2026-06-02T07:00:00.000Z");
  });

  it("pipeline full → no plan", async () => {
    const store = new MemoryStore();
    store.seed(
      KEYS.queue,
      queueOf({
        drafts: Array.from({ length: PIPELINE_TARGET }, (_, i) => ({
          id: `d${i}`,
          created: "2026-05-30T00:00:00Z",
          channel: "mastodon",
          language: "en",
          content: "x",
        })),
      }),
    );
    const res = await planNode({ stateStore: store, now: NOW, rng: seqRng([0.3]), fetchFn: sitemapFetch });
    expect(res.planCreated).toBe(false);
  });

  it("no registry → no plan", async () => {
    const store = new MemoryStore();
    store.seed(KEYS.queue, queueOf({}));
    const failingFetch = vi.fn(async () => new Response("nope", { status: 500 })) as unknown as typeof fetch;
    const res = await planNode({ stateStore: store, now: NOW, rng: seqRng([0.3]), fetchFn: failingFetch });
    expect(res.planCreated).toBe(false);
  });
});

describe("buildPlanItems", () => {
  it("enriches selected pages with meta and schedule", async () => {
    const selected: SelectedPage[] = [{ page_url: "https://www.fretchen.eu/blog/7/", t_days: null, weight: 1 }];
    const items = await buildPlanItems(queueOf({}), selected, { now: NOW, fetchFn: metaFetch });
    expect(items).toHaveLength(1);
    expect(items[0].page_title).toContain("Post");
    expect(items[0].page_description).toContain("desc");
    expect(items[0].channel).toBe("mastodon");
  });
});
