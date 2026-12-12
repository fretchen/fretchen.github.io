import { describe, expect, it } from "vitest";
import { isHttpUrl, normalizePageUrl } from "@utils/urlUtils";

describe("isHttpUrl", () => {
  it("accepts http and https URLs", () => {
    expect(isHttpUrl("https://www.fretchen.eu/blog/1/")).toBe(true);
    expect(isHttpUrl("http://localhost:3000/growth")).toBe(true);
  });

  it("rejects scheme-less, javascript:, data: and empty strings — the href gate", () => {
    expect(isHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isHttpUrl("data:text/html,<script>1</script>")).toBe(false);
    expect(isHttpUrl("/blog/1/")).toBe(false);
    expect(isHttpUrl("")).toBe(false);
  });
});

describe("normalizePageUrl", () => {
  it("strips UTM params — mastodon and bluesky links collapse to the same key", () => {
    const mastodon = "https://www.fretchen.eu/blog/1?utm_source=mastodon&utm_campaign=growth-agent";
    const bluesky = "https://www.fretchen.eu/blog/1?utm_source=bluesky&utm_campaign=growth-agent";
    expect(normalizePageUrl(mastodon)).toBe(normalizePageUrl(bluesky));
    expect(normalizePageUrl(mastodon)).toBe("https://www.fretchen.eu/blog/1/");
  });

  it("adds trailing slash to non-root paths that lack one", () => {
    expect(normalizePageUrl("https://www.fretchen.eu/blog/1")).toBe("https://www.fretchen.eu/blog/1/");
  });

  it("preserves the root slash", () => {
    expect(normalizePageUrl("https://www.fretchen.eu/")).toBe("https://www.fretchen.eu/");
  });

  it("keeps trailing slash when already present and strips UTM params", () => {
    const url = "https://www.fretchen.eu/blog/1/?utm_source=mastodon";
    expect(normalizePageUrl(url)).toBe("https://www.fretchen.eu/blog/1/");
  });

  it("returns the raw string unchanged for unparseable input", () => {
    expect(normalizePageUrl("(no link)")).toBe("(no link)");
  });
});
