/**
 * Minimal Mastodon REST API client (posting + metrics). Plain fetch — no SDK.
 */

export type FetchFn = typeof fetch;

export interface MastodonClientOpts {
  instance: string;
  accessToken: string;
  fetchFn?: FetchFn;
}

export class MastodonClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly fetchFn: FetchFn;

  constructor(opts: MastodonClientOpts) {
    this.baseUrl = opts.instance.replace(/\/+$/, "");
    this.headers = { Authorization: `Bearer ${opts.accessToken}` };
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private async request(path: string, init?: RequestInit): Promise<Record<string, unknown>> {
    const res = await this.fetchFn(`${this.baseUrl}${path}`, {
      ...init,
      headers: { ...this.headers, ...(init?.headers ?? {}) },
    });
    if (!res.ok) {
      throw new Error(`Mastodon ${path} failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    }
    return (await res.json()) as Record<string, unknown>;
  }

  async verifyCredentials(): Promise<Record<string, unknown>> {
    return this.request("/api/v1/accounts/verify_credentials");
  }

  async postStatus(
    content: string,
    opts: { visibility?: string; language?: string } = {},
  ): Promise<Record<string, unknown>> {
    const body = new URLSearchParams({ status: content, visibility: opts.visibility ?? "public" });
    if (opts.language) {
      body.set("language", opts.language);
    }
    return this.request("/api/v1/statuses", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
  }

  async getStatus(statusId: string): Promise<Record<string, unknown>> {
    return this.request(`/api/v1/statuses/${encodeURIComponent(statusId)}`);
  }
}
