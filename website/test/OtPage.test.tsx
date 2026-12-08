import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import type { OtFinding, OtLatest, OtStore } from "../utils/otApi";

const mockUseOtFindings = vi.fn();
const mockUseOtLatest = vi.fn();

vi.mock("../hooks/useOtFindings", () => ({
  useOtFindings: () => mockUseOtFindings(),
  useOtLatest: () => mockUseOtLatest(),
}));

vi.mock("../styled-system/css", () => ({
  css: () => "mock-css-class",
}));

import Page from "../pages/ot/+Page";

const finding = (over: Partial<OtFinding> = {}): OtFinding => ({
  title: "CVE-2026-80304: Sungrow EYE-SV600 logger auth bypass (CVSS 9.3 Critical)",
  source: "NVD (CNA: DIVD)",
  url: "https://nvd.nist.gov/vuln/detail/CVE-2026-80304",
  date: "2026-11-30",
  weakness: "identity",
  fleetScenario: "unclear",
  summary: "Auth bypass in the logger webserver.",
  ...over,
});

const store = (findings: OtFinding[]): OtStore => ({
  updatedAt: "2026-12-03T10:27:09.002Z",
  findings,
});

const latest: OtLatest = {
  runAt: "2026-12-03T10:27:09.002Z",
  status: "incomplete",
  stoppedAt: "spend-cap", // stays in the JSON, never rendered
  narrative: "The dominant event was DIVD's coordinated disclosure of five CVEs in Sungrow's logger.",
  digestJson: "ot/digests/2026-12-03T10-27-09.002Z.json",
  digestMd: "ot/digests/2026-12-03T10-27-09.002Z.md",
};

const findingsResult = (data: OtStore | undefined, over: Record<string, unknown> = {}) => ({
  data,
  isPending: false,
  error: null,
  ...over,
});

describe("OT digest page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUseOtFindings.mockReturnValue(findingsResult(store([finding()])));
    mockUseOtLatest.mockReturnValue({ data: latest, isPending: false, error: null });
  });

  afterEach(() => {
    cleanup();
  });

  it("leads with the AI-agent snapshot line and the latest run's narrative", () => {
    render(<Page />);
    expect(screen.getByText(/Compiled by an autonomous AI agent/)).toBeInTheDocument();
    expect(screen.getByText(/not a complete picture/)).toBeInTheDocument();
    expect(screen.getByText(/Stand: 2026-12-03/)).toBeInTheDocument();
    // the technical stop reason is never rendered
    expect(screen.queryByText(/spend-cap/)).not.toBeInTheDocument();
    // latest digest section: narrative + artifact links
    expect(screen.getByText(/DIVD's coordinated disclosure/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Full run (JSON)" })).toHaveAttribute(
      "href",
      "https://my-imagestore.s3.nl-ams.scw.cloud/ot/digests/2026-12-03T10-27-09.002Z.json",
    );
    expect(screen.getByRole("link", { name: "Markdown" })).toHaveAttribute(
      "href",
      "https://my-imagestore.s3.nl-ams.scw.cloud/ot/digests/2026-12-03T10-27-09.002Z.md",
    );
  });

  it("rolls the catalog up by vendor: count, latest date, products", () => {
    mockUseOtFindings.mockReturnValue(
      findingsResult(
        store([
          finding(),
          finding({
            title: "CVE-2026-80307: Sungrow EYE-SV600 command injection",
            url: "https://nvd.nist.gov/vuln/detail/CVE-2026-80307",
            date: "2026-11-28",
            vendor: "Sungrow",
            product: "EYE-SV600 data logger",
          }),
        ]),
      ),
    );
    render(<Page />);
    expect(screen.getByText("By vendor")).toBeInTheDocument();
    expect(screen.getAllByText("Sungrow").length).toBeGreaterThan(0); // vendor row + finding chip
    expect(screen.getByText("2 findings")).toBeInTheDocument(); // vendor row count
    expect(screen.getByText("latest 2026-11-30")).toBeInTheDocument(); // newest of the vendor
    expect(screen.getAllByText("EYE-SV600 data logger").length).toBeGreaterThan(0); // vendor row + card
    expect(screen.getByText(/2 findings in the catalog/)).toBeInTheDocument();
  });

  it("prefers the schema-v2 vendor field over the title heuristic and shows the product", () => {
    mockUseOtFindings.mockReturnValue(
      findingsResult(store([finding({ vendor: "Sungrow", product: "EYE-SV600 data logger" })])),
    );
    render(<Page />);
    expect(screen.getAllByText("Sungrow").length).toBeGreaterThan(0);
    expect(screen.getAllByText("EYE-SV600 data logger").length).toBeGreaterThan(0);
    expect(screen.getByText("1 finding")).toBeInTheDocument(); // vendor row count
  });

  it("shows the plain-word severity chip on a finding", () => {
    mockUseOtFindings.mockReturnValue(findingsResult(store([finding({ severity: "serious" })])));
    render(<Page />);
    expect(screen.getByText("serious")).toBeInTheDocument();
    // no severity chip when the stored finding predates the field
    mockUseOtFindings.mockReturnValue(findingsResult(store([finding()])));
    cleanup();
    render(<Page />);
    expect(screen.queryByText("serious")).not.toBeInTheDocument();
  });

  it("badges actively exploited findings and sorts them first even when older", () => {
    const disclosed = finding({
      title: "CVE-2026-99999: Huawei SUN2000 issue",
      url: "https://nvd.nist.gov/vuln/detail/CVE-2026-99999",
      date: "2026-12-01",
      vendor: "Huawei",
      exploited: "no",
    });
    const exploited = finding({
      title: "CVE-2026-80304: Sungrow logger auth bypass",
      url: "https://nvd.nist.gov/vuln/detail/CVE-2026-80304",
      date: "2026-11-20", // older, but exploited — must sort first
      vendor: "Sungrow",
      exploited: "yes",
    });
    mockUseOtFindings.mockReturnValue(findingsResult(store([disclosed, exploited])));
    render(<Page />);

    expect(screen.getByText(/actively exploited/)).toBeInTheDocument();
    const articles = screen.getAllByRole("article");
    expect(articles).toHaveLength(2);
    expect(articles[0].textContent).toContain("CVE-2026-80304");
    expect(articles[1].textContent).toContain("CVE-2026-99999");
  });

  it("strips the CVSS parenthetical from the displayed title but keeps the CVE id", () => {
    render(<Page />);
    const link = screen.getByRole("link", { name: "CVE-2026-80304: Sungrow EYE-SV600 logger auth bypass" });
    expect(link).toHaveAttribute("href", "https://nvd.nist.gov/vuln/detail/CVE-2026-80304");
    expect(screen.queryByText(/CVSS 9\.3/)).not.toBeInTheDocument();
  });

  it('shows the fleet badge for a boolean true and for the legacy string "true"', () => {
    mockUseOtFindings.mockReturnValue(findingsResult(store([finding({ fleetScenario: true })])));
    const { unmount } = render(<Page />);
    expect(screen.getByText(/fleet-scale risk possible/)).toBeInTheDocument();
    unmount();

    mockUseOtFindings.mockReturnValue(
      findingsResult(store([finding({ fleetScenario: "true" as unknown as boolean })])),
    );
    render(<Page />);
    expect(screen.getByText(/fleet-scale risk possible/)).toBeInTheDocument();
  });

  it("renders the plain-language impact below the summary", () => {
    mockUseOtFindings.mockReturnValue(
      findingsResult(
        store([finding({ impact: "Anyone on the internet can log into the logger and run commands on it." })]),
      ),
    );
    render(<Page />);
    const summary = screen.getByText("Auth bypass in the logger webserver.");
    const impact = screen.getByText(/Anyone on the internet can log into the logger/);
    expect(summary.compareDocumentPosition(impact)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("marks listing-page citations with the caveat instead of a link", () => {
    mockUseOtFindings.mockReturnValue({
      ...findingsResult(store([finding({ urlIsListing: true, url: "https://www.forescout.com/blog/" })])),
    });
    render(<Page />);

    expect(screen.queryByRole("link", { name: /CVE-2026-80304/ })).not.toBeInTheDocument();
    expect(screen.getByText(/Citation is an index page, not the exact entry/)).toBeInTheDocument();
  });

  it("never renders a non-http citation as a link (stored-XSS guard)", () => {
    mockUseOtFindings.mockReturnValue(findingsResult(store([finding({ url: "javascript:alert(1)" })])));
    render(<Page />);

    expect(screen.queryByRole("link", { name: /CVE-2026-80304/ })).not.toBeInTheDocument();
    expect(screen.getByText(/CVE-2026-80304/)).toBeInTheDocument();
    expect(screen.getByText(/Citation is not a web link/)).toBeInTheDocument();
  });

  it("renders the empty state when the catalog holds nothing", () => {
    mockUseOtFindings.mockReturnValue(findingsResult(store([])));
    render(<Page />);

    expect(screen.getByText(/No findings yet — the digest runs on the 1st and 15th/)).toBeInTheDocument();
    expect(screen.getByText(/0 findings in the catalog/)).toBeInTheDocument();
  });

  it("shows the error banner on a failed store request", () => {
    mockUseOtFindings.mockReturnValue(
      findingsResult(undefined, { error: new Error("Digest store request failed (403)") }),
    );
    render(<Page />);

    expect(screen.getByText(/Digest store request failed \(403\)/)).toBeInTheDocument();
  });

  it("shows the loading state while the store is being fetched", () => {
    mockUseOtFindings.mockReturnValue(findingsResult(undefined, { isPending: true }));
    render(<Page />);

    expect(screen.getByText(/Loading digest/)).toBeInTheDocument();
  });
});
