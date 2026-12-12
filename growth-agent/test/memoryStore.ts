import type { KeyValueStore, PutOpts } from "@fretchen/agent-kit";

/** In-memory KeyValueStore for tests — same key semantics as the S3/file backends. */
export class MemoryStore implements KeyValueStore {
  private readonly map = new Map<string, string>();

  async get(key: string): Promise<string | null> {
    return this.map.get(key) ?? null;
  }

  async put(key: string, body: string, _opts: PutOpts): Promise<void> {
    this.map.set(key, body);
  }

  async delete(key: string): Promise<void> {
    this.map.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.map.keys()].filter((k) => k.startsWith(prefix));
  }

  /** Seeds an object as pretty-printed JSON (like saveModel writes). */
  seed(key: string, obj: unknown): void {
    this.map.set(key, JSON.stringify(obj, null, 2));
  }

  /** Reads and parses a stored object, or null. */
  readJson<T>(key: string): T | null {
    const raw = this.map.get(key);
    return raw === null || raw === undefined ? null : (JSON.parse(raw) as T);
  }
}
