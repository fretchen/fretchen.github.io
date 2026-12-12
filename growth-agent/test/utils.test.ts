/**
 * The shared URL rule: every outbound page fetch and every LLM-committed page URL must be an
 * https URL on the site's own hosts — pageMeta's SSRF gate and the commit tools' validation
 * (drafts' page_url, insights' best_pages_for_social) share one allowlist.
 */
import { describe, expect, it } from "vitest";
import { isAllowedPageUrl } from "../utils.js";

describe("isAllowedPageUrl", () => {
  it("accepts https URLs on the site's own hosts", () => {
    expect(isAllowedPageUrl("https://www.fretchen.eu/blog/30/")).toBe(true);
    expect(isAllowedPageUrl("https://fretchen.eu/")).toBe(true);
  });

  it("rejects other schemes, other hosts, and non-URLs", () => {
    expect(isAllowedPageUrl("http://fretchen.eu/x")).toBe(false); // http, not https
    expect(isAllowedPageUrl("https://evil.com/x")).toBe(false);
    expect(isAllowedPageUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedPageUrl("not a url")).toBe(false);
  });
});
