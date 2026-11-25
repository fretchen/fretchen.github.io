import type { KeyValueStore, PutOpts } from "../store.js";

/** In-memory KeyValueStore for tests; records every key written. */
export class MemoryStore implements KeyValueStore {
  readonly objects = new Map<string, string>();
  readonly puts: { key: string; body: string; opts: PutOpts }[] = [];

  constructor(seed: Record<string, unknown> = {}) {
    for (const [key, value] of Object.entries(seed)) {
      this.objects.set(key, JSON.stringify(value));
    }
  }

  async get(key: string): Promise<string | null> {
    return this.objects.get(key) ?? null;
  }

  async put(key: string, body: string, opts: PutOpts): Promise<void> {
    this.objects.set(key, body);
    this.puts.push({ key, body, opts });
  }
}
