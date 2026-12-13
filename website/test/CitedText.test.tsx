import { describe, it, expect, vi } from "vitest";
import React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import { CitedText } from "../components/CitedText";
import { buildCitationIndex, type CitableEntity } from "../utils/citations";

vi.mock("../styled-system/css", () => ({
  css: () => "mock-css-class",
}));

interface TestEntity extends CitableEntity {
  title: string;
}

const entity: TestEntity = {
  title: "CVE-2026-80304: Sungrow logger auth bypass",
  cveIds: ["CVE-2026-80304"],
  url: "https://nvd.nist.gov/vuln/detail/CVE-2026-80304",
};

const renderCited = (text: string, variant?: "chip" | "sup") =>
  render(
    <CitedText
      text={text}
      index={buildCitationIndex([entity])}
      variant={variant}
      renderEntity={(e) => <div data-testid="entity">{e.title}</div>}
    />,
  );

describe("CitedText", () => {
  it("renders plain text without citations unchanged", () => {
    renderCited("no citations here");
    expect(screen.getByText("no citations here")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("renders a resolvable id as a chip button; clicking opens the overlay with the entity and the gated source link", () => {
    renderCited("The logger had an auth bypass [CVE-2026-80304] last month.");
    const chip = screen.getByRole("button", { name: "CVE-2026-80304" });
    fireEvent.click(chip);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByTestId("entity")).toHaveTextContent("Sungrow logger auth bypass");
    const source = screen.getByRole("link", { name: /primary source/ });
    expect(source).toHaveAttribute("href", entity.url);
    expect(source).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("closes the overlay via the modal close button", () => {
    renderCited("bypass [CVE-2026-80304]");
    fireEvent.click(screen.getByRole("button", { name: "CVE-2026-80304" }));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("sup variant renders numbered markers instead of the full id", () => {
    renderCited("one [CVE-2026-80304] two [CVE-2026-80304]", "sup");
    expect(screen.getByRole("button", { name: "1" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "2" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "CVE-2026-80304" })).not.toBeInTheDocument();
  });

  it("renders markdown constructs (bold, lists) instead of printing them raw", () => {
    const { container } = renderCited("**What happened**\n\n- first [CVE-2026-80304]\n- second");
    expect(container.querySelector("strong")).toHaveTextContent("What happened");
    const items = container.querySelectorAll("li");
    expect(items).toHaveLength(2);
    expect(items[0]).toHaveTextContent("first");
    expect(container.textContent).not.toContain("**");
    // the citation inside the list item is still a chip
    expect(screen.getByRole("button", { name: "CVE-2026-80304" })).toBeInTheDocument();
  });

  it("unknown ids stay plain text; unknown markdown links render as external anchors", () => {
    const { container } = renderCited("[CVE-1900-0001] and [label](https://external.example.org/page)");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(container.textContent).toContain("[CVE-1900-0001]");
    const link = screen.getByRole("link", { name: "label" });
    expect(link).toHaveAttribute("href", "https://external.example.org/page");
    expect(link).toHaveAttribute("target", "_blank");
  });

  it("a non-http link url is never rendered as an anchor (stored-XSS gate)", () => {
    const { container } = renderCited("[evil](javascript:alert(1))");
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    // the markdown pipeline drops the unsafe url entirely — only the label text remains
    expect(container.textContent).toContain("evil");
    expect(container.textContent).not.toContain("javascript:");
  });
});
