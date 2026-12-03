import React from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";
import type { OtFinding, OtStore } from "../utils/otApi";

const mockUseOtFindings = vi.fn();

vi.mock("../hooks/useOtFindings", () => ({
  useOtFindings: () => mockUseOtFindings(),
}));

vi.mock("../styled-system/css", () => ({
  css: () => "mock-css-class",
}));

import Page from "../pages/ot/+Page";

const finding = (over: Partial<OtFinding> = {}): OtFinding => ({
  title: "Sungrow iSolarCloud admin bypass",
  source: "NVD",
  url: "https://nvd.nist.gov/vuln/detail/CVE-2026-107194",
  date: "2026-11-20",
  weakness: "identity",
  fleetScenario: "unclear",
  summary: "Admin bypass in the cloud platform.",
  ...over,
});

const store = (findings: OtFinding[]): OtStore => ({
  updatedAt: "2026-12-03T04:55:41.592Z",
  findings,
});

describe("OT digest page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders the findings with their chips, links and summaries", () => {
    mockUseOtFindings.mockReturnValue({ data: store([finding()]), isPending: false, error: null });
    render(<Page />);

    const link = screen.getByRole("link", { name: "Sungrow iSolarCloud admin bypass" });
    expect(link).toHaveAttribute("href", "https://nvd.nist.gov/vuln/detail/CVE-2026-107194");
    expect(screen.getByText("2026-11-20")).toBeInTheDocument();
    expect(screen.getByText("NVD")).toBeInTheDocument();
    expect(screen.getByText("Identity / Auth")).toBeInTheDocument();
    expect(screen.getByText("Admin bypass in the cloud platform.")).toBeInTheDocument();
    // unclear is not a fleet scenario — the note stays hidden
    expect(screen.queryByText(/coordinated fleet scenario/)).not.toBeInTheDocument();
    expect(screen.getByText(/1 finding in the catalog/)).toBeInTheDocument();
    expect(screen.getByText(/updated 2026-12-03/)).toBeInTheDocument();
  });

  it("shows the fleet note only for a conceivable coordinated scenario", () => {
    mockUseOtFindings.mockReturnValue({
      data: store([finding({ fleetScenario: true })]),
      isPending: false,
      error: null,
    });
    render(<Page />);
    expect(screen.getByText(/coordinated fleet scenario conceivable/)).toBeInTheDocument();
  });

  it("marks listing-page citations with the caveat instead of a link", () => {
    mockUseOtFindings.mockReturnValue({
      data: store([finding({ urlIsListing: true, url: "https://www.forescout.com/blog/" })]),
      isPending: false,
      error: null,
    });
    render(<Page />);

    expect(screen.queryByRole("link", { name: "Sungrow iSolarCloud admin bypass" })).not.toBeInTheDocument();
    expect(screen.getByText(/Citation is an index page, not the exact entry/)).toBeInTheDocument();
  });

  it("never renders a non-http citation as a link (stored-XSS guard)", () => {
    mockUseOtFindings.mockReturnValue({
      data: store([finding({ url: "javascript:alert(1)" })]),
      isPending: false,
      error: null,
    });
    render(<Page />);

    expect(screen.queryByRole("link", { name: "Sungrow iSolarCloud admin bypass" })).not.toBeInTheDocument();
    expect(screen.queryByText("Sungrow iSolarCloud admin bypass")).toBeInTheDocument();
    expect(screen.getByText(/Citation is not a web link/)).toBeInTheDocument();
  });

  it("renders the empty state when the catalog holds nothing", () => {
    mockUseOtFindings.mockReturnValue({ data: store([]), isPending: false, error: null });
    render(<Page />);

    expect(screen.getByText(/No findings yet — the digest runs on the 1st and 15th/)).toBeInTheDocument();
    expect(screen.getByText(/0 findings in the catalog/)).toBeInTheDocument();
  });

  it("shows the error banner on a failed store request", () => {
    mockUseOtFindings.mockReturnValue({
      data: undefined,
      isPending: false,
      error: new Error("Digest store request failed (403)"),
    });
    render(<Page />);

    expect(screen.getByText(/Digest store request failed \(403\)/)).toBeInTheDocument();
  });

  it("shows the loading state while the store is being fetched", () => {
    mockUseOtFindings.mockReturnValue({ data: undefined, isPending: true, error: null });
    render(<Page />);

    expect(screen.getByText(/Loading digest/)).toBeInTheDocument();
  });
});
