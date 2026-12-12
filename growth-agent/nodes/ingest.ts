/**
 * Ingest node — fetches social media metrics. Deterministic, no LLM, runs daily:
 * follower counts into insights.json, per-post engagement (posts published within the last
 * 30 days) merged into performance.json, and trailing-30-day page traffic from the analytics
 * rollups. Every source is best-effort: one platform failing must not fail the run.
 */
import type { KeyValueStore } from "@fretchen/agent-kit";
import { collectPageTraffic } from "../analyticsRollup.js";
import {
  contentQueueSchema,
  insightsSchema,
  performanceSchema,
  postMetricsSchema,
  type ContentQueue,
  type Draft,
  type Performance,
  type PostMetrics,
} from "../models.js";
import { MastodonClient } from "../platforms/mastodon.js";
import { BlueskyClient } from "../platforms/bluesky.js";
import { loadModel, saveModel, KEYS } from "../store.js";
import { toDate } from "../utils.js";

/** Only re-fetch engagement for posts published within this window. */
export const METRICS_REFRESH_DAYS = 30;

export interface IngestDeps {
  stateStore: KeyValueStore;
  rootStore: KeyValueStore;
  mastodon?: MastodonClient;
  bluesky?: BlueskyClient;
  now?: Date;
}

/** Creates the platform clients from env (the production wiring); tests inject their own. */
export async function platformClientsFromEnv(): Promise<{
  mastodon?: MastodonClient;
  bluesky?: BlueskyClient;
}> {
  const out: { mastodon?: MastodonClient; bluesky?: BlueskyClient } = {};
  const mastodonToken = process.env.MASTODON_ACCESS_TOKEN;
  if (mastodonToken) {
    out.mastodon = new MastodonClient({
      instance: process.env.MASTODON_INSTANCE ?? "https://mastodon.social",
      accessToken: mastodonToken,
    });
  }
  const blueskyPassword = process.env.BLUESKY_APP_PASSWORD;
  if (blueskyPassword) {
    out.bluesky = await BlueskyClient.create({
      handle: process.env.BLUESKY_HANDLE ?? "fretchen.eu",
      appPassword: blueskyPassword,
    });
  }
  return out;
}

/** The daily ingest: follower metrics + per-post engagement + page traffic. */
export async function ingestAnalytics(deps: IngestDeps): Promise<boolean> {
  const now = deps.now ?? new Date();
  try {
    const insights = await loadModel(deps.stateStore, KEYS.insights, insightsSchema, {
      social_metrics: {},
    });
    insights.social_metrics = insights.social_metrics ?? {};

    if (deps.mastodon) {
      try {
        const creds = await deps.mastodon.verifyCredentials();
        insights.social_metrics.mastodon = {
          followers: Number(creds.followers_count ?? 0),
        };
      } catch (err) {
        console.warn(`[growth] Mastodon metrics failed: ${String((err as Error).message).slice(0, 200)}`);
      }
    }
    if (deps.bluesky) {
      try {
        const profile = await deps.bluesky.getProfile();
        insights.social_metrics.bluesky = {
          followers: Number(profile.followersCount ?? 0),
        };
      } catch (err) {
        console.warn(`[growth] Bluesky metrics failed: ${String((err as Error).message).slice(0, 200)}`);
      }
    }

    await saveModel(deps.stateStore, KEYS.insights, insights);
    console.log("[growth] analytics ingested");

    await collectPostMetrics(deps, now);
    await collectPageTraffic(deps.rootStore, deps.stateStore, now);
    return true;
  } catch (err) {
    console.error(`[growth] analytics ingest failed: ${String((err as Error).message).slice(0, 300)}`);
    return false;
  }
}

/** Fetches per-post engagement for recently published posts and merges into
 *  performance.json — posts outside the refresh window are preserved unchanged. */
export async function collectPostMetrics(deps: IngestDeps, now: Date = new Date()): Promise<void> {
  try {
    const queue = await loadModel(deps.stateStore, KEYS.queue, contentQueueSchema, {
      drafts: [],
      approved: [],
      published: [],
      rejected: [],
    } satisfies ContentQueue);
    const existing = await loadModel(deps.stateStore, KEYS.performance, performanceSchema, {
      posts: [],
    } satisfies Performance);
    const existingById = new Map((existing.posts ?? []).map((p) => [p.id, p]));
    const cutoff = new Date(now.getTime() - METRICS_REFRESH_DAYS * 86_400_000);
    const published = queue.published ?? [];

    const recent = (channel: string): Draft[] =>
      published.filter(
        (d) => d.channel === channel && d.platform_id && d.published_at && toDate(d.published_at) >= cutoff,
      );

    const updated = new Map(existingById);

    const recentMastodon = recent("mastodon");
    if (recentMastodon.length > 0 && deps.mastodon) {
      for (const draft of recentMastodon) {
        try {
          const status = await deps.mastodon.getStatus(draft.platform_id!);
          updated.set(draft.id, {
            id: draft.id,
            channel: "mastodon",
            published_at: draft.published_at ?? "",
            platform_id: draft.platform_id,
            reblogs: Number(status.reblogs_count ?? 0),
            favourites: Number(status.favourites_count ?? 0),
            replies: Number(status.replies_count ?? 0),
          });
        } catch (err) {
          console.warn(
            `[growth] failed to fetch Mastodon status ${String(draft.platform_id).slice(0, 80)}: ${String((err as Error).message).slice(0, 120)}`,
          );
        }
      }
    }

    const recentBluesky = recent("bluesky");
    if (recentBluesky.length > 0 && deps.bluesky) {
      try {
        const posts = await deps.bluesky.getPosts(recentBluesky.map((d) => d.platform_id!));
        const postsByUri = new Map(posts.map((p) => [String((p.uri as string | undefined) ?? ""), p]));
        for (const draft of recentBluesky) {
          const post = postsByUri.get(draft.platform_id!);
          if (post) {
            updated.set(draft.id, {
              id: draft.id,
              channel: "bluesky",
              published_at: draft.published_at ?? "",
              platform_id: draft.platform_id,
              reblogs: Number(post.repostCount ?? 0),
              favourites: Number(post.likeCount ?? 0),
              replies: Number(post.replyCount ?? 0),
            });
          }
        }
      } catch (err) {
        console.warn(`[growth] Bluesky per-post metrics failed: ${String((err as Error).message).slice(0, 200)}`);
      }
    }

    const refreshed = recentMastodon.length + recentBluesky.length;
    const performance: Performance = {
      posts: [...updated.values()].map((p) => postMetricsSchema.parse(p) satisfies PostMetrics),
      page_traffic: existing.page_traffic,
    };
    await saveModel(deps.stateStore, KEYS.performance, performance);
    console.log(`[growth] per-post metrics: ${updated.size} total, ${refreshed} refreshed`);
  } catch (err) {
    console.error(`[growth] per-post metrics collection failed: ${String((err as Error).message).slice(0, 300)}`);
  }
}
