import { describe, it, expect } from "vitest";
import { buildCitationIndex, linkifyCitations, splitCitations, type CitableEntity } from "../utils/citations";

interface TestEntity extends CitableEntity {
  title: string;
}

const finding = (over: Partial<TestEntity> = {}): TestEntity => ({
  title: "CVE-2026-80304: Sungrow logger auth bypass",
  cveIds: ["CVE-2026-80304"],
  url: "https://nvd.nist.gov/vuln/detail/CVE-2026-80304",
  ...over,
});

const press = (over: Partial<TestEntity> = {}): TestEntity => ({
  title: "Bank of Ghana statement",
  url: "https://www.bog.gov.gh/press-release.pdf",
  ...over,
});

describe("buildCitationIndex", () => {
  it("keys entities by uppercase advisory ids and by normalized url", () => {
    const index = buildCitationIndex([finding({ cveIds: ["cve-2026-80304"] }), press()]);
    expect(index.get("CVE-2026-80304")?.title).toContain("Sungrow");
    expect(index.get("https://www.bog.gov.gh/press-release.pdf/")?.title).toBe("Bank of Ghana statement");
  });
});

describe("splitCitations", () => {
  const index = buildCitationIndex([finding(), press()]);

  it("splits plain text into a single text segment", () => {
    expect(splitCitations("nothing cited here", index)).toEqual([{ type: "text", text: "nothing cited here" }]);
  });

  it("resolves a bracketed advisory id to its entity", () => {
    const segs = splitCitations("The logger had an auth bypass [CVE-2026-80304] fixed later.", index);
    expect(segs).toEqual([
      { type: "text", text: "The logger had an auth bypass " },
      {
        type: "cite",
        id: "CVE-2026-80304",
        label: "CVE-2026-80304",
        url: null,
        n: 1,
        entity: expect.objectContaining({ title: expect.stringContaining("Sungrow") }),
      },
      { type: "text", text: " fixed later." },
    ]);
  });

  it("resolves a batch id list, keeping every id in the cite id", () => {
    const batch = finding({
      title: "batch",
      cveIds: ["CVE-2024-50690", "CVE-2024-50692"],
      url: "https://example.org/batch",
    });
    const idx = buildCitationIndex([batch]);
    const segs = splitCitations("Disclosed together [CVE-2024-50690, CVE-2024-50692].", idx);
    expect(segs[1]).toMatchObject({ type: "cite", id: "CVE-2024-50690, CVE-2024-50692" });
    expect((segs[1] as { entity: TestEntity }).entity.title).toBe("batch");
  });

  it("resolves non-CVE advisory families (VDE, ICSA, CIAD, DIVD, GHSA)", () => {
    const vde = finding({
      title: "VDE advisory",
      cveIds: ["VDE-2025-010"],
      url: "https://certvde.com/en/advisories/VDE-2025-010",
    });
    const ciad = { title: "CERT-In advisory", cveIds: ["CIAD-2026-0062"], url: "https://www.cert-in.org.in/x" };
    const idx = buildCitationIndex([vde, ciad]);
    expect(splitCitations("[VDE-2025-010] and [CIAD-2026-0062]", idx).map((s) => s.type)).toEqual([
      "cite",
      "text",
      "cite",
    ]);
  });

  it("resolves a markdown link to a finding permalink (id-less findings), normalizing the url", () => {
    const segs = splitCitations(
      "See [Bank of Ghana statement](https://www.bog.gov.gh/press-release.pdf?utm=x).",
      index,
    );
    expect(segs[1]).toMatchObject({
      type: "cite",
      label: "Bank of Ghana statement",
      url: "https://www.bog.gov.gh/press-release.pdf?utm=x",
    });
    expect((segs[1] as { entity: TestEntity }).entity.title).toBe("Bank of Ghana statement");
  });

  it("resolves [CVE-…](cve.org?…)-style links by the id in the label even when the url differs", () => {
    // the finding's stored url is the NVD permalink; the narrative links cve.org — the label id wins
    const segs = splitCitations("[CVE-2026-80304](https://www.cve.org/CVERecord?id=CVE-2026-80304)", index);
    expect(segs[0]).toMatchObject({ type: "cite", id: "CVE-2026-80304" });
    expect((segs[0] as { entity: TestEntity }).entity.url).toBe("https://nvd.nist.gov/vuln/detail/CVE-2026-80304");
  });

  it("leaves unknown ids and unknown links as text/link, never as broken cites", () => {
    const segs = splitCitations(
      "[CVE-1900-0001] and [not an id] plus [label](https://external.example.org/page)",
      index,
    );
    expect(segs[0]).toEqual({ type: "text", text: "[CVE-1900-0001]" });
    expect(segs[2]).toEqual({ type: "text", text: "[not an id]" });
    expect(segs[4]).toEqual({ type: "link", text: "label", url: "https://external.example.org/page" });
  });

  it("keeps line breaks and surrounding text intact (pre-line rendering)", () => {
    const segs = splitCitations("line one\nline two [CVE-2026-80304]\nline three", index);
    expect(segs.map((s) => s.type)).toEqual(["text", "cite", "text"]);
    expect((segs[0] as { text: string }).text).toBe("line one\nline two ");
    expect((segs[2] as { text: string }).text).toBe("\nline three");
  });
});

describe("linkifyCitations", () => {
  it("rewrites resolvable citations as cite: links and keeps unknown tokens untouched", () => {
    const index = buildCitationIndex([finding(), press()]);
    const { md, cites } = linkifyCitations(
      "bypass [CVE-2026-80304] and [Bank of Ghana statement](https://www.bog.gov.gh/press-release.pdf) plus [CVE-1900-0001] and [x](https://external.example.org)",
      index,
    );
    expect(md).toBe(
      "bypass [CVE-2026-80304](cite:0) and [Bank of Ghana statement](cite:1) plus [CVE-1900-0001] and [x](https://external.example.org)",
    );
    expect(cites.get("cite:0")?.entity.title).toContain("Sungrow");
    expect(cites.get("cite:1")?.entity.title).toBe("Bank of Ghana statement");
    expect(cites.size).toBe(2);
  });

  it("supLabels renders bare numbers as the link text", () => {
    const index = buildCitationIndex([finding()]);
    const { md, cites } = linkifyCitations("a [CVE-2026-80304] b [CVE-2026-80304]", index, true);
    expect(md).toBe("a [1](cite:0) b [2](cite:1)");
    expect(cites.size).toBe(2);
  });

  it("linkifies bare advisory ids in prose when the id is in the index", () => {
    const index = buildCitationIndex([
      finding(),
      finding({ title: "CVE-2018-7900 gateway leak", cveIds: ["CVE-2018-7900"] }),
    ]);
    const { md, cites } = linkifyCitations(
      "The record CVE-2018-7900 marks the start; later CVE-2026-80304. Unknown CVE-1900-0001 stays plain.",
      index,
    );
    expect(md).toBe(
      "The record [CVE-2018-7900](cite:0) marks the start; later [CVE-2026-80304](cite:1). Unknown CVE-1900-0001 stays plain.",
    );
    expect(cites.get("cite:0")?.entity.title).toContain("CVE-2018-7900");
  });

  it("does not linkify ids inside urls or inside already-cited bracket tokens", () => {
    const index = buildCitationIndex([finding()]);
    const { md } = linkifyCitations(
      "see https://nvd.nist.gov/vuln/detail/CVE-2026-80304 and ?id=CVE-2026-80304 plus [CVE-2026-80304]",
      index,
    );
    expect(md).toBe(
      "see https://nvd.nist.gov/vuln/detail/CVE-2026-80304 and ?id=CVE-2026-80304 plus [CVE-2026-80304](cite:0)",
    );
  });
});
