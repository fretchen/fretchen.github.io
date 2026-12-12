/**
 * Diagnose report: read-only rendering of queue/insights/performance/logs state.
 */
import { describe, expect, it } from "vitest";
import { diagnose } from "../diagnose.js";
import { KEYS } from "../store.js";
import { MemoryStore } from "./memoryStore.js";

describe("diagnose", () => {
  it("renders queue counts, upcoming schedule, insights and recent logs", async () => {
    const store = new MemoryStore();
    store.seed(KEYS.queue, {
      drafts: [
        {
          id: "d1",
          created: "2026-06-01T00:00:00Z",
          channel: "mastodon",
          language: "en",
          content: "x",
          status: "pending_approval",
          scheduled_at: "2026-06-03T07:00:00Z",
        },
      ],
      approved: [
        {
          id: "a1",
          created: "2026-05-30T00:00:00Z",
          channel: "bluesky",
          language: "en",
          content: "y",
          status: "approved",
          scheduled_at: "2026-06-02T07:00:00Z",
        },
      ],
      published: [
        {
          id: "p1",
          created: "2026-05-20T00:00:00Z",
          channel: "mastodon",
          language: "en",
          content: "z",
          status: "published",
        },
      ],
      rejected: [],
    });
    store.seed(KEYS.insights, {
      social_metrics: { mastodon: { followers: 412 } },
      growth_opportunities: ["one"],
      last_analysis: "2026-06-01T08:30:00+00:00",
    });
    store.seed(KEYS.performance, {
      posts: [{ id: "p1", channel: "mastodon", published_at: "2026-05-20T00:00:00Z" }],
      page_traffic: { "/blog/7": 512 },
    });
    store.seed(KEYS.llmAnalysis, {
      best_pages_for_social: [{ url: "u", title: "t", reason: "r", selection_type: "proven" }],
      growth_opportunities: ["one"],
    });
    store.seed(KEYS.log("2026-06-02"), { timestamp: "2026-06-02T08:00:00Z", status: "completed", result: {} });
    store.seed(KEYS.log("2026-06-01"), { timestamp: "2026-06-01T08:00:00Z", status: "crashed", error: "boom" });

    const report = await diagnose(store);
    expect(report).toContain("Pending:   1");
    expect(report).toContain("Approved:  1");
    expect(report).toContain("Published: 1");
    expect(report).toContain("2026-06-02T07:00:00Z  bluesky [approved] a1");
    expect(report).toContain("mastodon: 412 followers");
    expect(report).toContain("last_analysis: 2026-06-01T08:30:00+00:00");
    expect(report).toContain("Pages for social: 1");
    expect(report).toContain("/blog/7: 512");
    expect(report).toContain("2026-06-02.json: completed");
    expect(report).toContain("2026-06-01.json: crashed — boom");
  });

  it("handles empty state", async () => {
    const report = await diagnose(new MemoryStore());
    expect(report).toContain("Pending:   0");
    expect(report).toContain("(none)");
  });
});
