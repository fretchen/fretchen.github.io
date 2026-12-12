/**
 * Plan node — decides which pages to promote, on which channel, at which slot.
 * Deterministic, no LLM, runs on Mondays: registry from the sitemap (+ exclusion rules),
 * half-life weighted sampling against publication history, one slot per day from tomorrow
 * 07:00 UTC with channel alternation. The result (content_plan.json) feeds the Monday LLM
 * loop, which commits the actual drafts.
 */
import type { KeyValueStore } from "@fretchen/agent-kit";
import { fetchPagesMeta, type FetchFn } from "../pageMeta.js";
import { fetchSitemapUrls } from "../sitemap.js";
import {
  contentPlanSchema,
  contentQueueSchema,
  type ContentPlan,
  type ContentPlanItem,
  type ContentQueue,
} from "../models.js";
import { loadModel, saveModel, KEYS } from "../store.js";
import { normalizeUrl, toDate } from "../utils.js";

export const PIPELINE_TARGET = 10;
export const HALF_LIFE_DAYS = 30.0;
export const DEFAULT_CHANNELS = ["mastodon", "bluesky"];
export const REGISTRY_KEY = KEYS.registry;
export const REGISTRY_CLEAN_KEY = KEYS.registryClean;
export const REGISTRY_EXCLUDED_KEY = KEYS.registryExcluded;

export interface PlanDeps {
  stateStore: KeyValueStore;
  now?: Date;
  /** Random source for the weighted draw — injectable so tests are deterministic. */
  rng?: () => number;
  fetchFn?: FetchFn;
}

export interface SelectedPage {
  page_url: string;
  t_days: number | null;
  weight: number;
}

function pageTitleFromUrl(url: string): string {
  const path = new URL(url).pathname.replace(/\/+$/, "");
  if (!path) {
    return "Home";
  }
  return path
    .split("/")
    .pop()!
    .replaceAll("-", " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function urlsFromPayload(data: unknown): string[] {
  if (typeof data !== "object" || data === null || !Array.isArray((data as { urls?: unknown }).urls)) {
    return [];
  }
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const u of (data as { urls: unknown[] }).urls) {
    if (typeof u === "string" && u.trim()) {
      const url = normalizeUrl(u);
      if (!seen.has(url)) {
        seen.add(url);
        urls.push(url);
      }
    }
  }
  return urls;
}

async function readExcludedRules(store: KeyValueStore): Promise<{ excludedUrls: Set<string>; prefixes: string[] }> {
  const raw = await store.get(REGISTRY_EXCLUDED_KEY);
  if (!raw) {
    return { excludedUrls: new Set(), prefixes: [] };
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { excludedUrls: new Set(), prefixes: [] };
  }
  if (typeof data !== "object" || data === null) {
    return { excludedUrls: new Set(), prefixes: [] };
  }
  const d = data as { urls?: unknown; prefixes?: unknown };
  const excludedUrls = new Set(
    (Array.isArray(d.urls) ? d.urls : [])
      .filter((u): u is string => typeof u === "string" && !!u.trim())
      .map(normalizeUrl),
  );
  const prefixes = (Array.isArray(d.prefixes) ? d.prefixes : []).filter(
    (p): p is string => typeof p === "string" && !!p.trim(),
  );
  return { excludedUrls, prefixes };
}

function isExcluded(url: string, excludedUrls: Set<string>, prefixes: string[]): boolean {
  if (excludedUrls.has(url)) {
    return true;
  }
  let path = "/";
  try {
    path = new URL(url).pathname || "/";
  } catch {
    return false;
  }
  return prefixes.some((prefix) => path.startsWith(prefix));
}

/** Returns cleaned registry URLs, whether the registry was rebuilt, and the excluded count. */
export async function prepareRegistryUrls(
  store: KeyValueStore,
  deps: Pick<PlanDeps, "fetchFn"> = {},
): Promise<{ urls: string[]; refreshed: boolean; excludedCount: number }> {
  const raw = await store.get(REGISTRY_CLEAN_KEY);
  let cleanData: unknown;
  try {
    cleanData = raw === null ? null : JSON.parse(raw);
  } catch {
    cleanData = null;
  }
  const cleanUrls = urlsFromPayload(cleanData);
  if (cleanUrls.length > 0) {
    const excludedCount =
      typeof cleanData === "object" &&
      cleanData !== null &&
      typeof (cleanData as { excluded_count?: unknown }).excluded_count === "number"
        ? (cleanData as { excluded_count: number }).excluded_count
        : 0;
    return { urls: cleanUrls, refreshed: false, excludedCount };
  }

  // Build a fresh registry from the sitemap.
  let registryUrls: string[];
  try {
    registryUrls = await fetchSitemapUrls(deps.fetchFn);
  } catch (err) {
    console.error(`[growth] failed to build registry from sitemap: ${String((err as Error).message).slice(0, 200)}`);
    return { urls: [], refreshed: false, excludedCount: 0 };
  }
  const { excludedUrls, prefixes } = await readExcludedRules(store);
  const clean = registryUrls.filter((url) => !isExcluded(url, excludedUrls, prefixes));
  const excludedCount = registryUrls.length - clean.length;
  const nowIso = new Date().toISOString();
  await saveModel(store, REGISTRY_KEY, {
    source: "https://www.fretchen.eu/sitemap.xml",
    generated_at: nowIso,
    count: registryUrls.length,
    urls: registryUrls,
  });
  await saveModel(store, REGISTRY_CLEAN_KEY, {
    source: "https://www.fretchen.eu/sitemap.xml",
    generated_at: nowIso,
    count: clean.length,
    urls: clean,
    excluded_count: excludedCount,
  });
  console.log(`[growth] registry rebuilt from sitemap (raw=${registryUrls.length}, clean=${clean.length})`);
  return { urls: clean, refreshed: true, excludedCount };
}

/** Days since last publication per page URL, from queue.published. */
export function lastPublishedDays(queue: ContentQueue, now: Date): Map<string, number> {
  const latestByUrl = new Map<string, Date>();
  for (const draft of queue.published ?? []) {
    if (!draft.link) {
      continue;
    }
    const pageUrl = normalizeUrl(draft.link);
    const ts = toDate(draft.scheduled_at ?? draft.created);
    const prev = latestByUrl.get(pageUrl);
    if (!prev || ts > prev) {
      latestByUrl.set(pageUrl, ts);
    }
  }
  const out = new Map<string, number>();
  for (const [url, ts] of latestByUrl) {
    out.set(url, (now.getTime() - ts.getTime()) / 86_400_000);
  }
  return out;
}

export function weightForDays(tDays: number | null, halfLifeDays: number): number {
  if (tDays === null) {
    return 1.0;
  }
  return Math.max(0, 1.0 - Math.pow(2.0, -tDays / halfLifeDays));
}

/** Weighted draw without replacement; falls back to uniform when all weights are zero. */
export function weightedDraw(
  registryUrls: string[],
  lastDaysByUrl: Map<string, number>,
  needed: number,
  halfLifeDays: number,
  rng: () => number = Math.random,
): SelectedPage[] {
  let pool: SelectedPage[] = registryUrls.map((pageUrl) => {
    const tDays = lastDaysByUrl.get(pageUrl) ?? null;
    return { page_url: pageUrl, t_days: tDays, weight: weightForDays(tDays, halfLifeDays) };
  });
  if (pool.length > 0 && pool.every((c) => c.weight <= 0)) {
    pool = pool.map((c) => ({ ...c, weight: 1.0 }));
  }
  const chosen: SelectedPage[] = [];
  const drawCount = Math.min(needed, pool.length);
  for (let i = 0; i < drawCount; i++) {
    const total = pool.reduce((sum, c) => sum + c.weight, 0);
    let pick = 0;
    if (total > 0) {
      let r = rng() * total;
      for (let j = 0; j < pool.length; j++) {
        r -= pool[j].weight;
        if (r <= 0) {
          pick = j;
          break;
        }
      }
    } else {
      pick = Math.floor(rng() * pool.length) % pool.length;
    }
    chosen.push(pool[pick]);
    pool = pool.filter((c) => c.page_url !== pool[pick].page_url);
  }
  return chosen;
}

/** URLs already represented in the pending pipeline (all drafts + future-approved). */
export function pendingPipelineUrls(queue: ContentQueue, now: Date): Set<string> {
  const blocked = new Set<string>();
  for (const draft of queue.drafts ?? []) {
    if (draft.link) {
      blocked.add(normalizeUrl(draft.link));
    }
  }
  for (const draft of queue.approved ?? []) {
    if (draft.link && draft.scheduled_at && toDate(draft.scheduled_at) > now) {
      blocked.add(normalizeUrl(draft.link));
    }
  }
  return blocked;
}

/** (channel, scheduledAt) pairs for `needed` new drafts: one slot per day, filling the
 *  earliest free calendar holes from tomorrow 07:00 UTC, alternating channels and
 *  continuing from the channel already present on occupied days. */
export function planDraftSchedule(
  queue: ContentQueue,
  needed: number,
  now: Date = new Date(),
  channels: string[] = DEFAULT_CHANNELS,
): [string, Date][] {
  if (needed <= 0) {
    return [];
  }
  const chans = channels.filter(Boolean);
  const effective = chans.length > 0 ? chans : DEFAULT_CHANNELS;

  const startSlot = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 7, 0, 0, 0));

  const occupiedDays = new Set<string>();
  const occupiedChannelByDay = new Map<string, string>();
  const dayIso = (d: Date) => d.toISOString().slice(0, 10);
  for (const [list, isApproved] of [
    [queue.drafts ?? [], false],
    [queue.approved ?? [], true],
  ] as const) {
    for (const d of list) {
      if (!d.scheduled_at) {
        continue;
      }
      const slot = toDate(d.scheduled_at);
      if (isApproved && slot <= now) {
        continue;
      }
      if (slot < startSlot) {
        continue;
      }
      const day = dayIso(slot);
      occupiedDays.add(day);
      if (!occupiedChannelByDay.has(day) && effective.includes(d.channel)) {
        occupiedChannelByDay.set(day, d.channel);
      }
    }
  }

  const schedule: [string, Date][] = [];
  let nextSlot = startSlot;
  let nextChannelIdx = 0;
  while (schedule.length < needed) {
    const day = dayIso(nextSlot);
    if (occupiedDays.has(day)) {
      const existing = occupiedChannelByDay.get(day);
      if (existing && effective.includes(existing)) {
        nextChannelIdx = (effective.indexOf(existing) + 1) % effective.length;
      }
      nextSlot = new Date(nextSlot.getTime() + 86_400_000);
      continue;
    }
    schedule.push([effective[nextChannelIdx], nextSlot]);
    nextSlot = new Date(nextSlot.getTime() + 86_400_000);
    nextChannelIdx = (nextChannelIdx + 1) % effective.length;
  }
  return schedule;
}

/** Enriches the selected pages into plan items (page meta + channel/slot schedule). */
export async function buildPlanItems(
  queue: ContentQueue,
  selectedPages: SelectedPage[],
  deps: Pick<PlanDeps, "fetchFn" | "now"> = {},
): Promise<ContentPlanItem[]> {
  if (selectedPages.length === 0) {
    return [];
  }
  const now = deps.now ?? new Date();
  const schedule = planDraftSchedule(queue, selectedPages.length, now);
  const pageUrls = selectedPages.map((c) => c.page_url);
  const pageMetas = await fetchPagesMeta(pageUrls, deps.fetchFn);

  const items: ContentPlanItem[] = [];
  for (let i = 0; i < selectedPages.length; i++) {
    const sampled = selectedPages[i];
    const [channel, slot] = schedule[i];
    const meta = pageMetas[normalizeUrl(sampled.page_url)];
    items.push({
      page_url: sampled.page_url,
      page_title: meta?.title || pageTitleFromUrl(sampled.page_url),
      page_description: meta?.description ?? "(no description)",
      channel,
      scheduled_at: slot.toISOString(),
    });
  }
  return items;
}

/** The plan node: refills the pipeline toward PIPELINE_TARGET and writes content_plan.json. */
export async function planNode(deps: PlanDeps): Promise<{ planCreated: boolean }> {
  const store = deps.stateStore;
  try {
    const queue = await loadModel(store, KEYS.queue, contentQueueSchema, {
      drafts: [],
      approved: [],
      published: [],
      rejected: [],
    } satisfies ContentQueue);
    const now = deps.now ?? new Date();

    const futureApproved = (queue.approved ?? []).filter((d) => d.scheduled_at && toDate(d.scheduled_at) > now);
    const existing = (queue.drafts ?? []).length + futureApproved.length;
    const needed = Math.max(0, PIPELINE_TARGET - existing);
    if (needed === 0) {
      console.log(`[growth] pipeline full (${existing} pending+approved), skipping planning`);
      await saveModel(store, KEYS.plan, { items: [], diagnostics: {} } satisfies ContentPlan);
      return { planCreated: false };
    }

    const registry = await prepareRegistryUrls(store, deps);
    if (registry.urls.length === 0) {
      console.log("[growth] no registry URLs found, skipping planning");
      await saveModel(store, KEYS.plan, { items: [], diagnostics: {} } satisfies ContentPlan);
      return { planCreated: false };
    }

    const blocked = pendingPipelineUrls(queue, now);
    const drawUrls = registry.urls.filter((url) => !blocked.has(url));
    const lastDays = lastPublishedDays(queue, now);
    const chosen = weightedDraw(drawUrls, lastDays, needed, HALF_LIFE_DAYS, deps.rng);
    if (chosen.length === 0) {
      console.log("[growth] no pages sampled, skipping planning");
      await saveModel(store, KEYS.plan, { items: [], diagnostics: {} } satisfies ContentPlan);
      return { planCreated: false };
    }

    const items = await buildPlanItems(queue, chosen, deps);
    const plan: ContentPlan = {
      items,
      diagnostics: {
        needed,
        existing_pipeline: existing,
        registry_total: registry.urls.length,
        registry_refreshed: registry.refreshed,
        excluded_count: registry.excludedCount,
        history_pages: lastDays.size,
        selected_items: items.length,
        selected_unique_urls: new Set(items.map((i) => i.page_url)).size,
        half_life_days: HALF_LIFE_DAYS,
        channels: DEFAULT_CHANNELS.join(","),
      },
    };
    await saveModel(store, KEYS.plan, plan);
    console.log(`[growth] content plan created with ${items.length} items (pipeline: ${existing}/${PIPELINE_TARGET})`);
    return { planCreated: items.length > 0 };
  } catch (err) {
    console.error(`[growth] plan creation failed: ${String((err as Error).message).slice(0, 300)}`);
    await saveModel(store, KEYS.plan, { items: [], diagnostics: {} } satisfies ContentPlan);
    return { planCreated: false };
  }
}

/** Loads the persisted plan (defaults to an empty one). */
export async function loadPlan(store: KeyValueStore): Promise<ContentPlan> {
  return loadModel(store, KEYS.plan, contentPlanSchema, { items: [], diagnostics: {} });
}
