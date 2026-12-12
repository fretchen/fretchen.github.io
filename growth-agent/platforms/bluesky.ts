/**
 * Minimal Bluesky AT Protocol client (posting + metrics). Plain fetch against the public
 * XRPC endpoint — no SDK.
 */

export type FetchFn = typeof fetch;

export interface BlueskyClientOpts {
  handle: string;
  appPassword: string;
  fetchFn?: FetchFn;
  baseUrl?: string;
}

interface Facet {
  index: { byteStart: number; byteEnd: number };
  features: { $type: string; uri: string }[];
}

export class BlueskyClient {
  static readonly BASE_URL = "https://bsky.social/xrpc";

  private readonly baseUrl: string;
  private readonly fetchFn: FetchFn;
  private readonly handle: string;
  private did = "";
  private accessJwt = "";

  constructor(opts: BlueskyClientOpts) {
    this.handle = opts.handle;
    this.baseUrl = opts.baseUrl ?? BlueskyClient.BASE_URL;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.appPassword = opts.appPassword;
  }

  private readonly appPassword: string;

  /** Creates and logs in (com.atproto.server.createSession), like the Python client's
   *  constructor. */
  static async create(opts: BlueskyClientOpts): Promise<BlueskyClient> {
    const client = new BlueskyClient(opts);
    await client.login();
    return client;
  }

  private async login(): Promise<void> {
    const res = await this.fetchFn(`${this.baseUrl}/com.atproto.server.createSession`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifier: this.handle, password: this.appPassword }),
    });
    if (!res.ok) {
      throw new Error(`Bluesky createSession failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    }
    const data = (await res.json()) as { did: string; accessJwt: string };
    this.did = data.did;
    this.accessJwt = data.accessJwt;
  }

  private async xrpc<T>(path: string, init?: { params?: Record<string, string | string[]> }): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(init?.params ?? {})) {
      for (const v of Array.isArray(value) ? value : [value]) {
        url.searchParams.append(key, v);
      }
    }
    const res = await this.fetchFn(url.toString(), {
      headers: { Authorization: `Bearer ${this.accessJwt}` },
    });
    if (!res.ok) {
      throw new Error(`Bluesky ${path} failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    }
    return (await res.json()) as T;
  }

  async getProfile(): Promise<Record<string, unknown>> {
    return this.xrpc<Record<string, unknown>>("/app.bsky.actor.getProfile", {
      params: { actor: this.did },
    });
  }

  /** Fetches posts by AT URI in batches of 25, returning the post objects. */
  async getPosts(uris: string[]): Promise<Record<string, unknown>[]> {
    const posts: Record<string, unknown>[] = [];
    for (let i = 0; i < uris.length; i += 25) {
      const batch = uris.slice(i, i + 25);
      const data = await this.xrpc<{ posts?: Record<string, unknown>[] }>("/app.bsky.feed.getPosts", {
        params: { uris: batch },
      });
      posts.push(...(data.posts ?? []));
    }
    return posts;
  }

  /** Posts a status (com.atproto.repo.createRecord) with an optional link facet. */
  async post(text: string, link?: string | null): Promise<Record<string, unknown>> {
    const record: Record<string, unknown> = {
      $type: "app.bsky.feed.post",
      text,
      createdAt: new Date().toISOString(),
    };
    if (link) {
      const facets = BlueskyClient.detectLinkFacet(text, link);
      if (facets.length > 0) {
        record.facets = facets;
      }
    }
    const res = await this.fetchFn(`${this.baseUrl}/com.atproto.repo.createRecord`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.accessJwt}`, "Content-Type": "application/json" },
      body: JSON.stringify({ repo: this.did, collection: "app.bsky.feed.post", record }),
    });
    if (!res.ok) {
      throw new Error(`Bluesky createRecord failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    }
    return (await res.json()) as Record<string, unknown>;
  }

  /** Creates a link facet if the link appears in the text (byte offsets, UTF-8). */
  static detectLinkFacet(text: string, link: string): Facet[] {
    const start = text.indexOf(link);
    if (start === -1) {
      return [];
    }
    const byteStart = new TextEncoder().encode(text.slice(0, start)).length;
    const byteEnd = byteStart + new TextEncoder().encode(link).length;
    return [
      {
        index: { byteStart, byteEnd },
        features: [{ $type: "app.bsky.richtext.facet#link", uri: link }],
      },
    ];
  }
}
