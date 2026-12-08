import React from "react";
import { css } from "../../styled-system/css";
import { titleBar } from "../../layouts/shared";
import { Link } from "../../components/Link";
import { useIsMounted } from "../../hooks/useIsMounted";
import { useOtFindings, useOtLatest } from "../../hooks/useOtFindings";
import { OT_BASE_URL, type OtFinding } from "../../utils/otApi";
import { vendorOf, vendorStats } from "../../utils/otVendor";

// ===== Styles =====

const container = css({ maxWidth: "900px", mx: "auto", px: "md", pt: "md" });

const infoBox = css({ padding: "lg", textAlign: "center", color: "gray.600", fontSize: "md" });

const errorBanner = css({
  padding: "sm",
  marginBottom: "md",
  borderRadius: "sm",
  backgroundColor: "dangerSurface",
  color: "danger",
  fontSize: "sm",
});

const subline = css({ fontSize: "sm", color: "textMuted", marginBottom: "lg" });

const sectionTitle = css({ fontSize: "xl", fontWeight: "bold", color: "text", marginBottom: "sm" });

const subSectionTitle = css({ fontSize: "lg", fontWeight: "semibold", color: "text", marginBottom: "sm" });

const vendorRow = css({ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "sm", paddingY: "xs" });

const latestBox = css({
  padding: "lg",
  marginBottom: "xl",
  border: "1px solid token(colors.border)",
  borderRadius: "sm",
  backgroundColor: "surface",
});

const narrative = css({ fontSize: "md", color: "text", lineHeight: "relaxed", whiteSpace: "pre-line" });

const artifactLinks = css({ fontSize: "xs", color: "textMuted", marginTop: "sm" });

const statusLine = css({ fontSize: "sm", color: "textMuted", marginBottom: "md" });

const list = css({ display: "flex", flexDirection: "column", gap: "md" });

const item = css({
  padding: "lg",
  border: "1px solid token(colors.border)",
  borderRadius: "sm",
});

const itemTitle = css({
  fontSize: "md",
  fontWeight: "semibold",
  color: "text",
  textDecoration: "underline",
  textDecorationColor: "gray.400",
});

const meta = css({ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "sm", marginY: "xs" });

const chip = css({
  paddingX: "sm",
  paddingY: "xs",
  borderRadius: "sm",
  backgroundColor: "surface",
  border: "1px solid token(colors.border)",
  color: "textMuted",
  fontSize: "xs",
});

const vendorChip = css({
  paddingX: "sm",
  paddingY: "xs",
  borderRadius: "sm",
  backgroundColor: "surface",
  border: "1px solid token(colors.brand)",
  color: "brand",
  fontSize: "xs",
  fontWeight: "semibold",
});

const fleetNote = css({ color: "danger", fontSize: "xs", fontWeight: "semibold" });

const caveat = css({ color: "warning", fontSize: "xs", fontStyle: "italic" });

const summary = css({ fontSize: "sm", color: "gray.600" });

const impact = css({ fontSize: "sm", color: "text", marginTop: "xs" });

// ===== Content helpers =====

/** Only web links render as anchors — a finding url is model output shaped by fetched web
 *  content (prompt injection), and a `javascript:`-style href would be stored XSS. */
const isHttpUrl = (url: string): boolean => /^https?:\/\//.test(url);

/** CVSS scores are jargon for the audience — strip the parenthetical from the displayed
 *  title; the full title with the score stays on the linked source page. */
const displayTitle = (title: string): string => title.replace(/\s*\(CVSS[^)]*\)/i, "").trim();

/** The store contract says boolean, but early runs stored the string "true" — tolerate both. */
const isFleetRisk = (f: OtFinding): boolean => f.fleetScenario === true || (f.fleetScenario as unknown) === "true";

function Finding({ finding }: { finding: OtFinding }) {
  const linkable = !finding.urlIsListing && isHttpUrl(finding.url);
  // schema v2 carries the vendor; older stored findings fall back to deriving it from the title
  const vendor = vendorOf(finding);
  return (
    <article className={item}>
      {linkable ? (
        <a className={itemTitle} href={finding.url}>
          {displayTitle(finding.title)}
        </a>
      ) : (
        <>
          <div className={itemTitle}>{displayTitle(finding.title)}</div>
          <div className={caveat}>
            {finding.urlIsListing
              ? // The digest's listing-URL gate: the citation is an index page, so there
                // is no exact entry to link to.
                "Citation is an index page, not the exact entry."
              : "Citation is not a web link and is shown unlinked."}
          </div>
        </>
      )}
      <div className={meta}>
        {vendor && <span className={vendorChip}>{vendor}</span>}
        {finding.product && <span className={chip}>{finding.product}</span>}
        <span className={chip}>{finding.date}</span>
        <span className={chip}>{finding.source}</span>
        {finding.severity && (
          <span className={finding.severity === "serious" ? fleetNote : chip}>{finding.severity}</span>
        )}
        {finding.exploited === "yes" && <span className={fleetNote}>actively exploited</span>}
        {isFleetRisk(finding) && <span className={fleetNote}>fleet-scale risk possible</span>}
      </div>
      <p className={summary}>{finding.summary}</p>
      {finding.impact && <p className={impact}>{finding.impact}</p>}
    </article>
  );
}

/** Actively exploited first, then newest first. */
const byRelevance = (a: OtFinding, b: OtFinding): number =>
  (a.exploited === "yes" ? 0 : 1) - (b.exploited === "yes" ? 0 : 1) || b.date.localeCompare(a.date);

export default function Page() {
  // The page is prerendered statically; the store is fetched in the browser only.
  // The mounted guard keeps the prerendered HTML and the first client render
  // identical instead of flashing the fetched state (analytics-page pattern).
  const hasMounted = useIsMounted();
  const latest = useOtLatest();
  const { data: store, isPending, error } = useOtFindings();

  const findings = [...(store?.findings ?? [])].sort(byRelevance);
  const stats = vendorStats(store?.findings ?? []);

  return (
    <div className={container}>
      <h1 className={titleBar.title}>OT Security Digest</h1>
      <p className={subline}>
        Compiled by an autonomous AI agent — a snapshot of the last 14 days, not a complete picture.
        {latest.data && <> Stand: {latest.data.runAt.slice(0, 10)}.</>} <Link href="/blog/40/">How this is made</Link>:
        the agent pays for its own LLM and web-search calls.
      </p>

      {!hasMounted ? (
        <p className={infoBox}>Loading...</p>
      ) : (
        <>
          {error && (
            <div className={errorBanner}>
              {error instanceof Error ? error.message : "Failed to load the digest store"}
            </div>
          )}

          {latest.data && (
            <section className={latestBox}>
              <h2 className={sectionTitle}>Latest digest — {latest.data.runAt.slice(0, 10)}</h2>
              <p className={narrative}>{latest.data.narrative}</p>
              <p className={artifactLinks}>
                <a href={OT_BASE_URL + latest.data.digestJson}>Full run (JSON)</a>
                {" · "}
                <a href={OT_BASE_URL + latest.data.digestMd}>Markdown</a>
              </p>
            </section>
          )}

          {stats.length > 0 && (
            <section className={latestBox}>
              <h2 className={subSectionTitle}>By vendor</h2>
              {stats.map((s) => (
                <div key={s.vendor} className={vendorRow}>
                  <span className={vendorChip}>{s.vendor}</span>
                  <span className={chip}>
                    {s.count} {s.count === 1 ? "finding" : "findings"}
                  </span>
                  <span className={chip}>latest {s.latest}</span>
                  {s.products.map((p) => (
                    <span key={p} className={chip}>
                      {p}
                    </span>
                  ))}
                </div>
              ))}
            </section>
          )}

          <h2 className={sectionTitle}>All findings</h2>

          {isPending ? (
            <p className={infoBox}>Loading digest...</p>
          ) : (
            <>
              <div className={statusLine}>
                {findings.length} {findings.length === 1 ? "finding" : "findings"} in the catalog · store updated{" "}
                {store?.updatedAt.slice(0, 10) ?? "—"}
              </div>

              {findings.length === 0 ? (
                <p className={infoBox}>No findings yet — the digest runs on the 1st and 15th of each month.</p>
              ) : (
                <div className={list}>
                  {findings.map((finding) => (
                    <Finding key={finding.url} finding={finding} />
                  ))}
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
