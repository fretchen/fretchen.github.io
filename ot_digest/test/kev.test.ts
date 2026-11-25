import { describe, it, expect } from "vitest";
import { KEV_CATALOG_URL, fetchKevIds } from "../kev.js";

describe("fetchKevIds", () => {
  it("fetches the CISA catalog once and returns the cveID set", async () => {
    let seenUrl = "";
    const fetchImpl = (async (input: unknown) => {
      seenUrl = String(input);
      return new Response(
        JSON.stringify({
          vulnerabilities: [{ cveID: "CVE-2026-2222" }, { cveID: "CVE-2026-3333" }, { cveID: "" }, {}],
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    const ids = await fetchKevIds(fetchImpl);
    expect(seenUrl).toBe(KEV_CATALOG_URL);
    expect([...ids].sort()).toEqual(["CVE-2026-2222", "CVE-2026-3333"]);
  });

  it("throws on a non-ok response", async () => {
    const fetchImpl = (async () => new Response("down", { status: 503 })) as typeof fetch;
    await expect(fetchKevIds(fetchImpl)).rejects.toThrow("KEV catalog 503");
  });
});
