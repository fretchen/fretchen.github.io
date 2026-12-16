import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, fireEvent, within } from "@testing-library/react";
import type { FiFinding, FiStore, OtFinding, OtLatest, OtStore } from "../utils/otApi";

const mockUseOtFindings = vi.fn();
const mockUseOtLatest = vi.fn();
const mockUseFiFindings = vi.fn();
const mockUseFiLatest = vi.fn();
const mockUseDeepdiveIndex = vi.fn();
const mockUseVendorLatest = vi.fn();

vi.mock("../hooks/useOtFindings", () => ({
  useOtFindings: () => mockUseOtFindings(),
  useOtLatest: () => mockUseOtLatest(),
  useFiFindings: () => mockUseFiFindings(),
  useFiLatest: () => mockUseFiLatest(),
  useDeepdiveIndex: () => mockUseDeepdiveIndex(),
  useVendorLatest: () => mockUseVendorLatest(),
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

const fiFinding = (over: Partial<FiFinding> = {}): FiFinding => ({
  title: "Bank of Ghana: coordinated cyber attacks disrupted banking apps",
  source: "Bank of Ghana",
  url: "https://www.bog.gov.gh/press-release.pdf",
  date: "2026-11-29",
  weakness: "identity",
  layer: "institution-incident",
  region: "africa",
  institutionType: "multiple",
  evidenceQuality: "verified-advisory",
  systemicScenario: "portfolio-outage",
  exploited: "yes",
  summary: "Coordinated attacks disrupted banking apps and instant transfers across Ghana.",
  portfolioRelevance: "Client institutions in Ghana face systemic payment-rail disruption risk.",
  ...over,
});

const fiStore = (findings: FiFinding[]): FiStore => ({
  updatedAt: "2026-12-11T16:39:59.131Z",
  findings,
});

const fiLatest: OtLatest = {
  runAt: "2026-12-11T16:39:59.131Z",
  status: "incomplete",
  stoppedAt: "spend-cap",
  narrative: "The dominant pattern is AI-assisted attacks on payment and disbursement systems.",
  digestJson: "fi/digests/2026-12-11T16-39-59.131Z.json",
  digestMd: "fi/digests/2026-12-11T16-39-59.131Z.md",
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
    mockUseFiFindings.mockReturnValue(findingsResult(fiStore([fiFinding()]) as unknown as OtStore));
    mockUseFiLatest.mockReturnValue({ data: fiLatest, isPending: false, error: null });
    mockUseDeepdiveIndex.mockReturnValue({ data: [], isPending: false, error: null });
    mockUseVendorLatest.mockReturnValue({ data: undefined, isPending: false, error: null });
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

  it("renders narrative citations as chips opening the finding overlay", () => {
    mockUseOtLatest.mockReturnValue({
      data: { ...latest, narrative: "The logger auth bypass [CVE-2026-80304] dominated the window." },
      isPending: false,
      error: null,
    });
    mockUseOtFindings.mockReturnValue(findingsResult(store([finding({ cveIds: ["CVE-2026-80304"] })])));
    render(<Page />);
    const chip = screen.getByRole("button", { name: "CVE-2026-80304" });
    fireEvent.click(chip);
    const dialog = screen.getByRole("dialog");
    // the overlay shows the finding card (CVSS parenthetical stripped by displayTitle)
    expect(within(dialog).getByText(/Sungrow EYE-SV600 logger auth bypass/)).toBeInTheDocument();
    // and a gated link to the primary source
    expect(within(dialog).getByRole("link", { name: /primary source/ })).toHaveAttribute(
      "href",
      "https://nvd.nist.gov/vuln/detail/CVE-2026-80304",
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
    expect(screen.getByText("Vendors")).toBeInTheDocument();
    expect(screen.getAllByText("Sungrow").length).toBeGreaterThan(0); // vendor row + finding chip
    // the merged row carries the window count; no dossier in this fixture → no button
    expect(screen.getByText("2 findings in this window")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Deep-Dive →" })).not.toBeInTheDocument();
    // products live in the card's muted reference line now, not in row chips
    expect(screen.getByText(/EYE-SV600 data logger ·/)).toBeInTheDocument();
    // the status line scopes its count to the window and names the catalog total
    expect(screen.getByText(/2 findings in the last 14 days/)).toBeInTheDocument();
    expect(screen.getByText(/the catalog holds 2/)).toBeInTheDocument();
  });

  it("prefers the schema-v2 vendor field over the title heuristic and shows the product", () => {
    mockUseOtFindings.mockReturnValue(
      findingsResult(store([finding({ vendor: "Sungrow", product: "EYE-SV600 data logger" })])),
    );
    render(<Page />);
    expect(screen.getAllByText("Sungrow").length).toBeGreaterThan(0);
    expect(screen.getByText(/EYE-SV600 data logger ·/)).toBeInTheDocument(); // the muted reference line
    expect(screen.getByText("1 finding in this window")).toBeInTheDocument();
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

  it("shows the OWASP OT Top 10 chip on a finding that carries otTop10", () => {
    mockUseOtFindings.mockReturnValue(findingsResult(store([finding({ otTop10: "OT-2" })])));
    render(<Page />);
    expect(screen.getByText(/OT-2 · devices with known vulnerabilities/)).toBeInTheDocument();
    // no chip when the stored finding predates the field
    mockUseOtFindings.mockReturnValue(findingsResult(store([finding()])));
    cleanup();
    render(<Page />);
    expect(screen.queryByText(/OT-\d/)).not.toBeInTheDocument();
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

  it("strips the CVSS parenthetical from the displayed title and demotes the ids to the reference line", () => {
    render(<Page />);
    // the card redesign: headline = plain-language part, ids/source/date = one muted line,
    // the title links to the primary source in a NEW tab (external-link convention, ↗)
    const link = screen.getByRole("link", { name: "Sungrow EYE-SV600 logger auth bypass ↗" });
    expect(link).toHaveAttribute("href", "https://nvd.nist.gov/vuln/detail/CVE-2026-80304");
    expect(link).toHaveAttribute("target", "_blank");
    expect(screen.getByText(/CVE-2026-80304 · NVD/)).toBeInTheDocument(); // the reference line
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
    expect(screen.getByText(/0 findings in the last 14 days/)).toBeInTheDocument();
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

  it("hides deep-dive findings from the 14-day list (scope filter)", () => {
    mockUseOtFindings.mockReturnValue(
      findingsResult(
        store([
          finding(),
          finding({
            title: "CVE-2020-1111: Sungrow SH5k-20 dongle open Wi-Fi (history)",
            url: "https://nvd.nist.gov/vuln/detail/CVE-2020-1111",
            date: "2020-01-15",
            vendor: "Sungrow",
            scope: "deepdive",
          }),
        ]),
      ),
    );
    render(<Page />);
    expect(screen.getByText(/CVE-2026-80304/)).toBeInTheDocument();
    expect(screen.queryByText(/CVE-2020-1111/)).not.toBeInTheDocument();
    // only the window one — and the status line explains where the other count lives
    expect(screen.getByText(/1 finding in the last 14 days/)).toBeInTheDocument();
    expect(screen.getByText(/the catalog holds 2, 1 of them deep-dive/)).toBeInTheDocument();
  });

  it("defaults to the solar topic: vendor section and how-this-is-made link, no FI content", () => {
    render(<Page />);
    expect(screen.getByText("OT Security Digest")).toBeInTheDocument();
    expect(screen.getByText(/snapshot of the last 14 days/)).toBeInTheDocument();
    expect(screen.getByText("Vendors")).toBeInTheDocument();
    expect(screen.getByText(/How this is made/)).toBeInTheDocument();
    expect(screen.queryByText("DFI Client FI Security Digest")).not.toBeInTheDocument();
  });

  it("switches to the finance topic: FI chips, fi artifacts, no vendor section, no blog link", () => {
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "Finance" }));

    expect(screen.getByText("DFI Client FI Security Digest")).toBeInTheDocument();
    expect(screen.getByText(/snapshot of the last 30 days/)).toBeInTheDocument();
    // FI chips from the label maps, not raw enums
    expect(screen.getByText("institution incident")).toBeInTheDocument();
    expect(screen.getByText("Africa")).toBeInTheDocument();
    expect(screen.getByText(/multiple institution types/)).toBeInTheDocument(); // muted reference line
    expect(screen.getByText("verified advisory")).toBeInTheDocument();
    expect(screen.getByText(/portfolio-wide outage scenario/)).toBeInTheDocument();
    // portfolio relevance line below the summary
    expect(screen.getByText(/Client institutions in Ghana/)).toBeInTheDocument();
    // fi/ artifacts, not ot/
    expect(screen.getByRole("link", { name: "Full run (JSON)" })).toHaveAttribute(
      "href",
      "https://my-imagestore.s3.nl-ams.scw.cloud/fi/digests/2026-12-11T16-39-59.131Z.json",
    );
    // solar-only content is gone
    expect(screen.queryByText("Vendors")).not.toBeInTheDocument();
    expect(screen.queryByText(/How this is made/)).not.toBeInTheDocument();
    expect(screen.queryByText(/fleet-scale risk/)).not.toBeInTheDocument();
  });

  it("keeps a none-scenario FI finding free of the systemic-scenario badge", () => {
    mockUseFiFindings.mockReturnValue(
      findingsResult(fiStore([fiFinding({ systemicScenario: "none" })]) as unknown as OtStore),
    );
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "Finance" }));

    expect(screen.queryByText(/portfolio-wide outage scenario/)).not.toBeInTheDocument();
    expect(screen.queryByText(/correlated vendor risk/)).not.toBeInTheDocument();
    expect(screen.queryByText(/fraudulent-disbursement scenario/)).not.toBeInTheDocument();
  });

  it("switches back to the solar topic with the toggle", () => {
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "Finance" }));
    fireEvent.click(screen.getByRole("button", { name: "Solar" }));

    expect(screen.getByText("OT Security Digest")).toBeInTheDocument();
    expect(screen.getByText("Vendors")).toBeInTheDocument();
    expect(screen.queryByText("DFI Client FI Security Digest")).not.toBeInTheDocument();
  });
});

describe("vendor deep-dive view", () => {
  const vendorLatest: OtLatest = {
    runAt: "2026-12-12T21:55:11.699Z",
    status: "complete",
    stoppedAt: "done",
    narrative: "Sungrow chronology: 2019 dongle, 2023 firmware, 2025 SUN:DOWN, 2026 admin bypass.",
    digestJson: "ot/deepdives/sungrow/2026-12-12T21-55-11.699Z.json",
    digestMd: "ot/deepdives/sungrow/2026-12-12T21-55-11.699Z.md",
  };

  beforeEach(() => {
    mockUseOtLatest.mockReturnValue({ data: latest, isPending: false, error: null });
    mockUseFiFindings.mockReturnValue(findingsResult(fiStore([fiFinding()]) as unknown as OtStore));
    mockUseFiLatest.mockReturnValue({ data: fiLatest, isPending: false, error: null });
    mockUseOtFindings.mockReturnValue(
      findingsResult(
        store([
          finding(), // window finding, Sungrow (vendor derived from title)
          finding({
            title: "CVE-2020-1111: Sungrow SH5k-20 dongle open Wi-Fi (history)",
            url: "https://nvd.nist.gov/vuln/detail/CVE-2020-1111",
            date: "2020-01-15",
            vendor: "Sungrow",
            scope: "deepdive",
            firstSeen: "2026-12-12T21:55:11.699Z",
          }),
          finding({
            title: "CVE-2026-99999: Huawei SUN2000 issue",
            url: "https://nvd.nist.gov/vuln/detail/CVE-2026-99999",
            date: "2026-12-01",
            vendor: "Huawei",
          }),
        ]),
      ),
    );
    mockUseDeepdiveIndex.mockReturnValue({
      data: [{ slug: "sungrow", vendor: "Sungrow", lastRun: "2026-12-12T21:55:11.699Z" }],
      isPending: false,
      error: null,
    });
    mockUseVendorLatest.mockReturnValue({ data: vendorLatest, isPending: false, error: null });
  });

  it("shows the merged Vendors section: window counts and dossier buttons in one row", () => {
    render(<Page />);
    expect(screen.getByText("Vendors")).toBeInTheDocument();
    // Sungrow (window finding + dossier) and Huawei (window finding only) each carry their
    // window count; only Sungrow carries the dossier button
    expect(screen.getAllByText("1 finding in this window").length).toBe(2);
    expect(screen.getAllByRole("button", { name: "Deep-Dive →" }).length).toBe(1);
    // minimal rows: no last-run and no all-time chips — the dossier view tells that story
    expect(screen.queryByText(/last run/)).not.toBeInTheDocument();
    expect(screen.queryByText(/all-time/)).not.toBeInTheDocument();
  });

  it("section entry opens the vendor view", () => {
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "Deep-Dive →" }));
    expect(screen.getByText("Vendor Deep-Dive: Sungrow")).toBeInTheDocument();
  });

  it("click opens the vendor view: dossier narrative, vendor findings only, deep-dive included", () => {
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "Deep-Dive →" }));

    expect(screen.getByText("Vendor Deep-Dive: Sungrow")).toBeInTheDocument();
    expect(screen.getByText(/not the periodic/)).toBeInTheDocument();
    expect(screen.getByText(/Latest dossier — 2026-12-12/)).toBeInTheDocument();
    expect(screen.getByText(/Sungrow chronology/)).toBeInTheDocument();
    // artifact links point at the dossier prefix
    expect(screen.getByRole("link", { name: "Full run (JSON)" })).toHaveAttribute(
      "href",
      "https://my-imagestore.s3.nl-ams.scw.cloud/ot/deepdives/sungrow/2026-12-12T21-55-11.699Z.json",
    );
    // vendor view lists both Sungrow findings (window + deepdive), not the Huawei one
    expect(screen.getByText(/CVE-2026-80304/)).toBeInTheDocument();
    expect(screen.getByText(/CVE-2020-1111/)).toBeInTheDocument();
    expect(screen.queryByText(/CVE-2026-99999/)).not.toBeInTheDocument();
    expect(
      screen.getByText(/2 findings for this vendor — all-time \(deep-dive plus this window\) · first seen 2026-12-12/),
    ).toBeInTheDocument();
    // the digest-only labels are gone in the vendor view
    expect(screen.queryByText(/All findings — the last 14 days/)).not.toBeInTheDocument();
  });

  it("vendor lead: official website link and the all-time count", () => {
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "Deep-Dive →" }));

    const site = screen.getByRole("link", { name: /official website/ });
    expect(site).toHaveAttribute("href", "https://www.sungrowpower.com/");
    expect(site).toHaveAttribute("target", "_blank");
    expect(site).toHaveAttribute("rel", expect.stringContaining("noopener"));
    // the lead sentence carries the verdict: all-time count, no zero noise
    expect(screen.getByText("2 findings since 2019")).toBeInTheDocument();
    expect(screen.queryByText(/serious/)).not.toBeInTheDocument();
    expect(screen.queryByText(/actively exploited/)).not.toBeInTheDocument();
  });

  it("vendor lead counts serious and exploited findings", () => {
    mockUseOtFindings.mockReturnValue(
      findingsResult(
        store([
          finding({ vendor: "Sungrow", severity: "serious", exploited: "yes" }),
          finding({
            title: "CVE-2020-1111: Sungrow SH5k-20 dongle open Wi-Fi (history)",
            url: "https://nvd.nist.gov/vuln/detail/CVE-2020-1111",
            date: "2020-01-15",
            vendor: "Sungrow",
            severity: "moderate",
            scope: "deepdive",
            firstSeen: "2026-12-12T21:55:11.699Z",
          }),
        ]),
      ),
    );
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "Deep-Dive →" }));

    expect(screen.getByText("2 findings since 2019")).toBeInTheDocument();
    expect(screen.getByText("1 serious")).toBeInTheDocument();
    expect(screen.getByText("1 known actively exploited")).toBeInTheDocument();
  });

  it("vendor lead omits the site link for a vendor without a site entry", () => {
    mockUseDeepdiveIndex.mockReturnValue({
      data: [{ slug: "acme", vendor: "Acme", lastRun: "2026-12-12T21:55:11.699Z" }],
      isPending: false,
      error: null,
    });
    mockUseOtFindings.mockReturnValue(
      findingsResult(store([finding({ vendor: "Acme", title: "CVE-2026-1: Acme inverter issue" })])),
    );
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "Deep-Dive →" }));

    expect(screen.getByText("Vendor Deep-Dive: Acme")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /official website/ })).not.toBeInTheDocument();
    expect(screen.getByText("1 finding since 2019")).toBeInTheDocument();
  });

  it("back button returns to the digest view with the window label", () => {
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "Deep-Dive →" }));
    fireEvent.click(screen.getByRole("button", { name: /Back to digest/ }));

    expect(screen.getByText("OT Security Digest")).toBeInTheDocument();
    expect(screen.getByText(/All findings — the last 14 days/)).toBeInTheDocument();
    // deep-dive finding hidden again in the digest list
    expect(screen.queryByText(/CVE-2020-1111/)).not.toBeInTheDocument();
    expect(screen.getByText(/CVE-2026-80304/)).toBeInTheDocument();
  });
});
