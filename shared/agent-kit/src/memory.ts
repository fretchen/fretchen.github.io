/**
 * Persistent agent memory — the agent-agnostic core of what growth-agent's
 * `commit_insights` does specialized: one small JSON doc per entity in the caller's
 * KeyValueStore, updated through a free tool call and written through immediately (WAL),
 * then read back and rendered into the prompt on the next run.
 *
 * The kit stays vocabulary-free (AGENTS.md): the envelope (`entity`, `rounds`, …) is fixed,
 * the `data` payload and the merge semantics are the caller's. Storage is private by ACL
 * omission, like channel context — memory is client state, not a published artifact.
 *
 * Deliberately NO vector store / embeddings: in this repo every LLM or embedding call costs
 * real money (x402 sellers), and memory retrieval here is exact-match (entity key), so a
 * plain JSON doc is the KISS choice. SOTA alignment: structured entity state + episodic
 * journal in one doc, deterministic derived fields computed by the caller.
 */
import type { AgentTool } from "@fretchen/notes";
import { PRIVATE_PUT_OPTS, type KeyValueStore } from "./store.js";

/** One memory document: fixed envelope plus the caller-defined payload. */
export interface MemoryDoc<TData = Record<string, unknown>> {
  /** The entity this memory belongs to, e.g. "vendor:sungrow" — also part of the key. */
  entity: string;
  /** ISO timestamp of the last accepted update. */
  updatedAt: string;
  /** How many runs/tool calls have updated this doc. */
  rounds: number;
  /** The agent-defined payload — the kit imposes no shape. */
  data: TData;
}

/** The store key of an entity's memory doc under a prefix (private: `ot-internal/…`). */
export function memoryKey(prefix: string, entity: string): string {
  const p = prefix.endsWith("/") ? prefix : `${prefix}/`;
  return `${p}${entity}/memory.json`;
}

/** Load a memory doc; missing or corrupt content reads as null (first round / damaged doc). */
export async function loadMemory<TData = Record<string, unknown>>(
  store: KeyValueStore,
  key: string,
): Promise<MemoryDoc<TData> | null> {
  const raw = await store.get(key);
  if (!raw) return null;
  try {
    const doc = JSON.parse(raw) as MemoryDoc<TData>;
    if (!doc || typeof doc !== "object" || typeof doc.entity !== "string" || typeof doc.rounds !== "number") {
      return null;
    }
    return doc;
  } catch {
    return null;
  }
}

/** Persist a memory doc — always private (no `acl` opt-in), like channel context. */
export async function saveMemory<TData>(store: KeyValueStore, key: string, doc: MemoryDoc<TData>): Promise<void> {
  await store.put(key, JSON.stringify(doc, null, 2), PRIVATE_PUT_OPTS);
}

/** Render a memory doc as compact markdown for a `${MEMORY}` prompt placeholder. */
export function renderMemory<TData extends object>(doc: MemoryDoc<TData> | null): string {
  if (!doc) return "No memory yet for this entity — this is the first round.";
  const lines = [`Persistent memory for "${doc.entity}" (${doc.rounds} round(s), last updated ${doc.updatedAt}):`, ""];
  for (const [key, value] of Object.entries(doc.data as Record<string, unknown>)) {
    if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
      lines.push(`${key}:`);
      for (const item of value) lines.push(`- ${item}`);
    } else {
      lines.push(`${key}: ${JSON.stringify(value)}`);
    }
  }
  return lines.join("\n");
}

export interface MemoryToolOpts<TData> {
  store: KeyValueStore;
  /** The memory doc's store key — see {@link memoryKey}. */
  key: string;
  entity: string;
  /** Clock, injectable for tests. */
  now: () => string;
  /** Merge an update into the previous payload. Throw to reject the update. */
  merge: (prev: TData, update: unknown) => TData;
  /** Tool description for the model; the default is generic. */
  description?: string;
  /** Tool name — default "update_memory"; agents with an existing prompt keep their name. */
  name?: string;
}

export interface MemoryTool<TData> {
  /** The free agent tool (`update_memory`) — never touches the buyer, costs nothing. */
  tool: AgentTool;
  /** WAL commit: fresh read → merge → rounds+1 → immediate save. Throws when merge rejects. */
  commit: (update: unknown) => Promise<MemoryDoc<TData>>;
}

/**
 * Create the `update_memory` tool plus its WAL commit. Wire the tool into the agent loop and
 * call `commit(args.update)` from the runner, mapping a throw to an `invalid` tool result.
 */
export function createMemoryTool<TData = Record<string, unknown>>(opts: MemoryToolOpts<TData>): MemoryTool<TData> {
  const commit = async (update: unknown): Promise<MemoryDoc<TData>> => {
    const prev = await loadMemory<TData>(opts.store, opts.key);
    const data = opts.merge((prev?.data ?? {}) as TData, update);
    const doc: MemoryDoc<TData> = {
      entity: opts.entity,
      updatedAt: opts.now(),
      rounds: (prev?.rounds ?? 0) + 1,
      data,
    };
    await saveMemory(opts.store, opts.key, doc);
    return doc;
  };
  const tool: AgentTool = {
    type: "function",
    function: {
      name: opts.name ?? "update_memory",
      description:
        opts.description ??
        "Update this entity's persistent memory (progress so far, sources checked, queries tried, " +
          "open threads, facts). Written through immediately and read back next run — free, call it " +
          "whenever the memory content changed, never alone.",
      parameters: {
        type: "object",
        properties: {
          update: {
            type: "object",
            description: "The memory fields to set or extend — merged into the stored doc by the caller's rules.",
          },
        },
        required: ["update"],
      },
    },
  };
  return { tool, commit };
}
