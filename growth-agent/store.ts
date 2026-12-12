/**
 * The growth-agent's storage: the agent kit's `KeyValueStore` over the shared Scaleway
 * bucket, namespaced under `growth-agent/` (the prefix `scw_js/growth_service.ts` and the
 * website approval UI read and write — keys and shapes must stay compatible, see models.ts).
 *
 * Two store instances:
 * - `stateStore` — prefix `growth-agent/`: all agent state (content_queue.json, insights.json,
 *   performance.json, strategy.json, content_plan.json, registry*.json, llm_analysis.json,
 *   logs/<date>.json). Written private by default (no `acl` in the put opts = bucket default),
 *   exactly like the growthapi function writes them today.
 * - `rootStore` — no prefix: bucket-root reads (the analytics service's
 *   `rollup/fretchen.eu/<YYYY-MM>.json`) and the x402 buyer's channel context under the
 *   private `growth-internal/channels/` prefix.
 *
 * `GROWTH_STORAGE=file` selects the local file backend (dev runs under `state/`,
 * overridable via `GROWTH_FILE_DIR` for the isolated test backend).
 */
import { createStore, PRIVATE_PUT_OPTS, type KeyValueStore } from "@fretchen/agent-kit";
import type { z } from "zod";

export const STATE_PREFIX = "growth-agent/";
/** The buyer channel context's prefix — private by ACL omission, outside the state prefix. */
export const CHANNEL_PREFIX = "growth-internal/channels/";

/** All growth state objects are written private (no `acl` = bucket default), matching the
 *  growthapi function's writes. */
export const JSON_PUT_OPTS = PRIVATE_PUT_OPTS;

/** State file keys (relative to the `growth-agent/` prefix). */
export const KEYS = {
  queue: "content_queue.json",
  insights: "insights.json",
  performance: "performance.json",
  strategy: "strategy.json",
  plan: "content_plan.json",
  registry: "registry.json",
  registryClean: "registry_clean.json",
  registryExcluded: "registry_excluded.json",
  llmAnalysis: "llm_analysis.json",
  log: (day: string) => `logs/${day}.json`,
} as const;

const backend = (): "s3" | "file" => (process.env.GROWTH_STORAGE === "file" ? "file" : "s3");

/** File-backend root: `state/` for dev runs. `GROWTH_FILE_DIR` points the handler test at an
 *  isolated temp dir — a test run must never read or delete a developer's real local state. */
const fileDir = process.env.GROWTH_FILE_DIR ?? "state";

/** The agent's state store (prefixed `growth-agent/`). */
export const stateStore: KeyValueStore = createStore({
  backend: backend(),
  fileDir,
  prefix: STATE_PREFIX,
});

/** Bucket-root store: analytics rollups and the buyer's channel context. */
export const rootStore: KeyValueStore = createStore({ backend: backend(), fileDir });

/** Reads and schema-validates a JSON state object; `fallback` when the key does not exist
 *  (the Python `load_model` semantics). */
export async function loadModel<S extends z.ZodType>(
  store: KeyValueStore,
  key: string,
  schema: S,
  fallback: z.infer<S>,
): Promise<z.infer<S>> {
  const raw = await store.get(key);
  if (raw === null) {
    return fallback;
  }
  return schema.parse(JSON.parse(raw));
}

/** Serializes and writes a state object (indent 2, like the Python `model_dump_json`). */
export async function saveModel(store: KeyValueStore, key: string, model: unknown): Promise<void> {
  await store.put(key, JSON.stringify(model, null, 2), JSON_PUT_OPTS);
}
