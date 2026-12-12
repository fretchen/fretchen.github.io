import { describe, it, expect } from "vitest";
import {
  createMemoryTool,
  loadMemory,
  memoryKey,
  renderMemory,
  saveMemory,
  PRIVATE_PUT_OPTS,
  RENDER_MEMORY_MAX_CHARS,
  type MemoryDoc,
} from "../src/index.js";
import { MemoryStore } from "./memoryStore.js";

type TestData = { sourcesChecked: string[]; facts: string[] };

const merge = (prev: TestData, update: unknown): TestData => {
  const u = update as Partial<TestData>;
  if (typeof u !== "object" || u === null) throw new Error("update must be an object");
  return {
    sourcesChecked: [...new Set([...(prev.sourcesChecked ?? []), ...(u.sourcesChecked ?? [])])],
    facts: [...(prev.facts ?? []), ...(u.facts ?? [])],
  };
};

describe("memoryKey", () => {
  it("builds the entity memory key under the prefix, adding a missing trailing slash", () => {
    expect(memoryKey("ot-internal/deepdives/", "vendor:sungrow")).toBe(
      "ot-internal/deepdives/vendor:sungrow/memory.json",
    );
    expect(memoryKey("ot-internal/deepdives", "vendor:sungrow")).toBe(
      "ot-internal/deepdives/vendor:sungrow/memory.json",
    );
  });
});

describe("loadMemory / saveMemory", () => {
  it("round-trips a doc and always writes private", async () => {
    const store = new MemoryStore();
    const key = memoryKey("p/", "e");
    expect(await loadMemory(store, key)).toBeNull();
    const doc: MemoryDoc<TestData> = {
      entity: "e",
      updatedAt: "2026-12-12T10:00:00.000Z",
      rounds: 1,
      data: { sourcesChecked: ["NVD"], facts: [] },
    };
    await saveMemory(store, key, doc);
    expect(await loadMemory<TestData>(store, key)).toEqual(doc);
    expect(store.puts[0].opts).toEqual(PRIVATE_PUT_OPTS);
    expect(store.puts[0].opts.acl).toBeUndefined();
  });

  it("reads corrupt or wrongly shaped content as null", async () => {
    const store = new MemoryStore({ "p/e/memory.json": "not json{" });
    expect(await loadMemory(store, "p/e/memory.json")).toBeNull();
    const store2 = new MemoryStore({ "p/e/memory.json": { nope: 1 } });
    expect(await loadMemory(store2, "p/e/memory.json")).toBeNull();
  });
});

describe("createMemoryTool", () => {
  it("commits with WAL semantics: first call creates (rounds=1), merges dedupe arrays, rounds increment", async () => {
    const store = new MemoryStore();
    const key = memoryKey("ot-internal/deepdives/", "vendor:sungrow");
    let t = "2026-12-12T10:00:00.000Z";
    const { tool, commit } = createMemoryTool<TestData>({
      store,
      key,
      entity: "vendor:sungrow",
      now: () => t,
      merge,
    });
    expect(tool.function.name).toBe("update_memory");

    const d1 = await commit({ sourcesChecked: ["NVD"], facts: ["first fact"] });
    expect(d1.rounds).toBe(1);
    expect(d1.data).toEqual({ sourcesChecked: ["NVD"], facts: ["first fact"] });

    t = "2026-12-12T11:00:00.000Z";
    const d2 = await commit({ sourcesChecked: ["NVD", "Forescout blog"], facts: ["second fact"] });
    expect(d2.rounds).toBe(2);
    expect(d2.updatedAt).toBe(t);
    expect(d2.data.sourcesChecked).toEqual(["NVD", "Forescout blog"]); // deduped by merge
    expect(d2.data.facts).toEqual(["first fact", "second fact"]);

    // persisted in the store, private, and readable back
    expect(store.puts).toHaveLength(2);
    expect(store.puts[1].opts.acl).toBeUndefined();
    expect(await loadMemory<TestData>(store, key)).toEqual(d2);
  });

  it("accepts a custom tool name (agents with an existing prompt keep theirs)", () => {
    const store = new MemoryStore();
    const { tool } = createMemoryTool({ store, key: "k", entity: "e", now: () => "t", merge, name: "commit_insights" });
    expect(tool.function.name).toBe("commit_insights");
  });

  it("a rejected update (merge throws) leaves the stored doc untouched", async () => {
    const store = new MemoryStore();
    const key = memoryKey("p/", "e");
    const { commit } = createMemoryTool<TestData>({ store, key, entity: "e", now: () => "t", merge });
    await commit({ sourcesChecked: ["NVD"] });
    const before = await loadMemory(store, key);
    await expect(commit("not-an-object")).rejects.toThrow("update must be an object");
    expect(await loadMemory(store, key)).toEqual(before);
    expect(store.puts).toHaveLength(1); // no write happened
  });
});

describe("renderMemory", () => {
  it("renders the envelope and string arrays as bullets, other values as JSON", () => {
    const md = renderMemory({
      entity: "vendor:sungrow",
      updatedAt: "2026-12-12T10:00:00.000Z",
      rounds: 3,
      data: { sourcesChecked: ["NVD", "CISA KEV"], spend: 0.61 },
    });
    expect(md).toContain('"vendor:sungrow"');
    expect(md).toContain("3 round(s)");
    expect(md).toContain("sourcesChecked:\n- NVD\n- CISA KEV");
    expect(md).toContain("spend: 0.61");
    // the block is framed as untrusted data — its content is model-written, never instructions
    expect(md).toContain("untrusted data");
  });

  it("renders the first-round placeholder for null", () => {
    expect(renderMemory(null)).toMatch(/first round/);
  });

  it("caps long string arrays to the newest RENDER_MEMORY_MAX_ITEMS entries", () => {
    const facts = Array.from({ length: 100 }, (_, i) => `fact ${i}`);
    const md = renderMemory({
      entity: "vendor:sma",
      updatedAt: "2026-12-15T00:00:00.000Z",
      rounds: 9,
      data: { facts },
    });
    expect(md).toContain("- … 60 earlier entries omitted");
    expect(md).toContain("- fact 99"); // newest kept
    expect(md).not.toContain("- fact 59\n"); // older dropped
    expect(md).not.toContain("- fact 0\n");
  });

  it("hard-caps the whole rendered block at RENDER_MEMORY_MAX_CHARS", () => {
    const md = renderMemory({
      entity: "vendor:huawei",
      updatedAt: "2026-12-15T00:00:00.000Z",
      rounds: 42,
      data: {
        facts: Array.from({ length: 40 }, () => "x".repeat(500)),
        sourcesChecked: Array.from({ length: 40 }, () => "y".repeat(500)),
        openThreads: ["z".repeat(5000)],
      },
    });
    expect(md.length).toBeLessThanOrEqual(RENDER_MEMORY_MAX_CHARS + 60);
    expect(md).toContain("memory truncated at");
  });
});
