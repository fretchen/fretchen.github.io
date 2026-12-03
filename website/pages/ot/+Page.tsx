import React from "react";
import { css } from "../../styled-system/css";
import { titleBar } from "../../layouts/shared";
import { Link } from "../../components/Link";
import { useIsMounted } from "../../hooks/useIsMounted";
import { useOtFindings } from "../../hooks/useOtFindings";
import type { OtFinding, OtWeakness } from "../../utils/otApi";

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

const headline = css({ fontSize: "3xl", fontWeight: "bold", color: "text", lineHeight: "tight" });

const subline = css({ fontSize: "sm", color: "textMuted", marginBottom: "md" });

const statusLine = css({ fontSize: "sm", color: "textMuted", marginBottom: "lg" });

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

const fleetNote = css({ color: "brand", fontSize: "xs" });

const caveat = css({ color: "warning", fontSize: "xs", fontStyle: "italic" });

const summary = css({ fontSize: "sm", color: "gray.600" });

// ===== Content =====

const WEAKNESS_LABELS: Record<OtWeakness, string> = {
  identity: "Identity / Auth",
  ota: "Update path",
  cloud: "Cloud platform",
  local: "Local interfaces",
  exposure: "Internet exposure",
  unknown: "Unknown",
};

/** Only web links render as anchors — a finding url is model output shaped by fetched web
 *  content (prompt injection), and a `javascript:`-style href would be stored XSS. */
const isHttpUrl = (url: string): boolean => /^https?:\/\//.test(url);

function Finding({ finding }: { finding: OtFinding }) {
  const linkable = !finding.urlIsListing && isHttpUrl(finding.url);
  return (
    <article className={item}>
      {linkable ? (
        <a className={itemTitle} href={finding.url}>
          {finding.title}
        </a>
      ) : (
        <>
          <div className={itemTitle}>{finding.title}</div>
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
        <span className={chip}>{finding.date}</span>
        <span className={chip}>{finding.source}</span>
        <span className={chip}>{WEAKNESS_LABELS[finding.weakness]}</span>
        {finding.fleetScenario === true && <span className={fleetNote}>coordinated fleet scenario conceivable</span>}
      </div>
      <p className={summary}>{finding.summary}</p>
    </article>
  );
}

export default function Page() {
  // The page is prerendered statically; the store is fetched in the browser only.
  // The mounted guard keeps the prerendered HTML and the first client render
  // identical instead of flashing the fetched state (analytics-page pattern).
  const hasMounted = useIsMounted();
  const { data: store, isPending, error } = useOtFindings();

  const findings = store?.findings ?? [];

  return (
    <div className={container}>
      <h1 className={titleBar.title}>OT Security Digest</h1>
      <div className={headline}>PV-inverter security findings</div>
      <p className={subline}>
        A bi-weekly digest of new CVEs, advisories and lab reports around solar inverters, storage and monitoring clouds
        — researched and written by an autonomous agent that{" "}
        <Link href="/blog/40/">pays for its own LLM and web-search calls</Link>.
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

          {isPending ? (
            <p className={infoBox}>Loading digest...</p>
          ) : (
            <>
              <div className={statusLine}>
                {findings.length} {findings.length === 1 ? "finding" : "findings"} in the catalog · updated{" "}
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
