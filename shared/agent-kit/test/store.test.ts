import { describe, it, expect } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { channelKey, createStore, FileStore, PRIVATE_PUT_OPTS } from "../src/index.js";

describe("channelKey", () => {
  it("lowercases token and channel into the given prefix, adding a missing trailing slash", () => {
    expect(channelKey("test-internal/channels/", "0xTokenC0de", "0xABCdef")).toBe(
      "test-internal/channels/0xtokenc0de/0xabcdef.json",
    );
    expect(channelKey("test-internal/channels", "0xTokenC0de", "0xABCdef")).toBe(
      "test-internal/channels/0xtokenc0de/0xabcdef.json",
    );
  });
});

describe("createStore", () => {
  it("prefixes every key when a prefix is given (one agent's namespace in a shared store)", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "agent-kit-store-"));
    try {
      const store = createStore({ backend: "file", fileDir: root, prefix: "growth-agent" });
      await store.put("findings.json", "{}", PRIVATE_PUT_OPTS);
      expect(await store.get("findings.json")).toBe("{}");
      expect(await store.list("")).toEqual(["growth-agent/findings.json"]);
      // the file really landed under the prefixed path
      expect(await new FileStore(root).get("growth-agent/findings.json")).toBe("{}");
      await store.delete("findings.json");
      expect(await store.get("findings.json")).toBeNull();
      expect(await store.list("growth-agent/")).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("passes full keys through untouched without a prefix", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "agent-kit-store-"));
    try {
      const store = createStore({ backend: "file", fileDir: root });
      await store.put("ot/findings.json", "{}", PRIVATE_PUT_OPTS);
      expect(await new FileStore(root).get("ot/findings.json")).toBe("{}");
      expect(await store.list("ot/")).toEqual(["ot/findings.json"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("FileStore (local dev storage)", () => {
  it("lists the entries inside a trailing-slash prefix — the channel hydrate must never read a directory", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "agent-kit-filestore-"));
    try {
      const store = new FileStore(root);
      await store.put("test-internal/channels/0xtoken/0xchannel.json", "{}");
      // the exact listing the buyer's hydrate makes against an EXISTING token dir — this
      // returned the directory itself and made get() EISDIR on the first run against an
      // existing channel dir
      const keys = await store.list("test-internal/channels/0xtoken/");
      expect(keys).toEqual(["test-internal/channels/0xtoken/0xchannel.json"]);
      expect(await store.get(keys[0])).toBe("{}");
      // unknown token: empty list, no throw
      expect(await store.list("test-internal/channels/0xunknown/")).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
