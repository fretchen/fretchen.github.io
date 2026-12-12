/**
 * Trailing-30-day per-page traffic from the analytics service's monthly rollups, merged
 * into performance.json. Reads `rollup/<site>/<YYYY-MM>.json` at the BUCKET ROOT (an
 * unprefixed store — the analytics service's own namespace), same bucket the agent's state
 * lives in. Rollup-only: recent days the weekly compaction cron hasn't reached yet are
 * simply absent from the sum — an accepted, self-healing staleness gap of up to ~6 days.
 */
import type { KeyValueStore } from "@fretchen/agent-kit";
import { performanceSchema, type Performance } from "./models.js";
import { loadModel, saveModel, KEYS } from "./store.js";

export const ANALYTICS_SITE = "fretchen.eu"; // matches analytics/hit.ts's own hardcoded SITE
export const PAGE_TRAFFIC_WINDOW_DAYS = 30; // matches the per-post metrics refresh window

/** Mirrors analytics/hit.ts's sanitizePath (strict path charset, ≤ 200 chars): an independent
 *  re-validation, so a future source-side relaxation can never replay visitor-chosen text into
 *  the LLM's context through read_analytics. Non-safe keys are dropped at the merge; the raw
 *  rollups keep everything. */
const SAFE_PATH_KEY_RE = /^\/[\w/.\-~%]*$/;
const MAX_PATH_KEY_LENGTH = 200;

const isSafePathKey = (path: string): boolean =>
  path.length <= MAX_PATH_KEY_LENGTH && SAFE_PATH_KEY_RE.test(path);

/** Every YYYY-MM the [start, end] range touches, inclusive. */
export function monthsBetween(start: Date, end: Date): string[] {
  const months: string[] = [];
  let y = start.getUTCFullYear();
  let m = start.getUTCMonth() + 1;
  while (y < end.getUTCFullYear() || (y === end.getUTCFullYear() && m <= end.getUTCMonth() + 1)) {
    months.push(`${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return months;
}

interface Rollup {
  days?: Record<string, { pages?: Record<string, number> }>;
}

/** Parses one rollup object; absent or malformed reads as an empty rollup. */
function parseRollup(raw: string | null): Rollup {
  if (raw === null) {
    return { days: {} };
  }
  try {
    return JSON.parse(raw) as Rollup;
  } catch {
    return { days: {} };
  }
}

/** Sums each page's hits for days in [windowStart, today] across the rollup objects. */
export function sumTrailingHits(
  rollups: Record<string, Rollup>,
  windowStart: Date,
  today: Date,
): Record<string, number> {
  const hitsByPage: Record<string, number> = {};
  const startIso = windowStart.toISOString().slice(0, 10);
  const endIso = today.toISOString().slice(0, 10);
  for (const rollup of Object.values(rollups)) {
    for (const [day, bucket] of Object.entries(rollup.days ?? {})) {
      if (day >= startIso && day <= endIso) {
        for (const [path, hits] of Object.entries(bucket.pages ?? {})) {
          if (!isSafePathKey(path)) {
            continue;
          }
          hitsByPage[path] = (hitsByPage[path] ?? 0) + hits;
        }
      }
    }
  }
  return hitsByPage;
}

/** Reads the rollups and merges the trailing-30-day page traffic into performance.json. */
export async function collectPageTraffic(
  rootStore: KeyValueStore,
  stateStore: KeyValueStore,
  now: Date = new Date(),
): Promise<void> {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const windowStart = new Date(today.getTime() - (PAGE_TRAFFIC_WINDOW_DAYS - 1) * 86_400_000);
  const rollups: Record<string, Rollup> = {};
  for (const month of monthsBetween(windowStart, today)) {
    const raw = await rootStore.get(`rollup/${ANALYTICS_SITE}/${month}.json`);
    rollups[month] = parseRollup(raw);
  }
  const hitsByPage = sumTrailingHits(rollups, windowStart, today);

  const performance = await loadModel(stateStore, KEYS.performance, performanceSchema, {
    posts: [],
  } satisfies Performance);
  performance.posts = performance.posts ?? [];
  performance.page_traffic = hitsByPage;
  await saveModel(stateStore, KEYS.performance, performance);
  console.log(
    `[growth] page traffic: ${Object.keys(hitsByPage).length} pages, window ${windowStart.toISOString().slice(0, 10)}..${today.toISOString().slice(0, 10)}`,
  );
}
