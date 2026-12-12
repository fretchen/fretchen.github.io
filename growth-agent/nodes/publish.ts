/**
 * Publish node — publishes approved drafts whose scheduled_at has passed, to Mastodon or
 * Bluesky. Deterministic, no LLM, runs daily. A draft is only ever published after a human
 * approved it through the growthapi function — the LLM loop can propose, never publish.
 */
import type { KeyValueStore } from "@fretchen/agent-kit";
import { contentQueueSchema, type ContentQueue, type Draft } from "../models.js";
import { BlueskyClient } from "../platforms/bluesky.js";
import { MastodonClient } from "../platforms/mastodon.js";
import { loadModel, saveModel, KEYS } from "../store.js";
import { toDate } from "../utils.js";

// Keep in sync with website/types/growth.ts CHANNEL_CHAR_LIMITS
export const CHAR_LIMITS: Record<string, number> = { mastodon: 500, bluesky: 300 };

export interface PublishDeps {
  stateStore: KeyValueStore;
  mastodon?: MastodonClient;
  bluesky?: BlueskyClient;
  now?: Date;
}

/** Publishes one draft to its platform; returns the API response (id / uri). */
export async function publishDraft(
  draft: Draft,
  clients: { mastodon?: MastodonClient; bluesky?: BlueskyClient },
): Promise<Record<string, unknown>> {
  if (draft.channel === "mastodon") {
    if (!clients.mastodon) {
      throw new Error("no Mastodon client configured");
    }
    return clients.mastodon.postStatus(draft.content, {
      visibility: "public",
      language: draft.language,
    });
  }
  if (draft.channel === "bluesky") {
    if (!clients.bluesky) {
      throw new Error("no Bluesky client configured");
    }
    return clients.bluesky.post(draft.content, draft.link ?? undefined);
  }
  throw new Error(`unknown channel ${draft.channel}`);
}

/** Publishes approved drafts where scheduled_at <= now. Returns the published draft ids.
 *  Oversized drafts are skipped (left approved) — the publish-side char-limit check. */
export async function publishApprovedDrafts(deps: PublishDeps): Promise<string[]> {
  const store = deps.stateStore;
  const queue = await loadModel(store, KEYS.queue, contentQueueSchema, {
    drafts: [],
    approved: [],
    published: [],
    rejected: [],
  } satisfies ContentQueue);
  const now = deps.now ?? new Date();

  const publishedIds: string[] = [];
  const stillApproved: Draft[] = [];

  for (const draft of queue.approved ?? []) {
    if (draft.scheduled_at && toDate(draft.scheduled_at) > now) {
      stillApproved.push(draft);
      continue;
    }
    const limit = CHAR_LIMITS[draft.channel] ?? 500;
    if (draft.content.length > limit) {
      console.warn(
        `[growth] draft ${draft.id} exceeds ${draft.channel} char limit (${draft.content.length}/${limit}) — skipping`,
      );
      stillApproved.push(draft);
      continue;
    }
    try {
      const response = await publishDraft(draft, deps);
      draft.platform_id =
        draft.channel === "mastodon"
          ? String((response.id as string | undefined) ?? "")
          : String((response.uri as string | undefined) ?? "");
      draft.status = "published";
      draft.published_at = now.toISOString();
      (queue.published ?? []).push(draft);
      publishedIds.push(draft.id);
      console.log(`[growth] published draft ${draft.id} to ${draft.channel}`);
    } catch (err) {
      console.error(`[growth] failed to publish draft ${draft.id}: ${String((err as Error).message).slice(0, 300)}`);
      stillApproved.push(draft);
    }
  }

  queue.approved = stillApproved;
  await saveModel(store, KEYS.queue, queue);
  return publishedIds;
}
