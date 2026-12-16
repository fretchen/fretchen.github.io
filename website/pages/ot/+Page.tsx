import React, { useMemo, useState } from "react";
import { css } from "../../styled-system/css";
import { button } from "../../styled-system/recipes";
import { titleBar } from "../../layouts/shared";
import { Link } from "../../components/Link";
import { CitedText } from "../../components/CitedText";
import { useIsMounted } from "../../hooks/useIsMounted";
import {
  useDeepdiveIndex,
  useFiFindings,
  useFiLatest,
  useOtFindings,
  useOtLatest,
  useVendorLatest,
} from "../../hooks/useOtFindings";
import {
  OT_BASE_URL,
  OT_TOP10_LABELS,
  slugify,
  type FiFinding,
  type FiEvidenceQuality,
  type FiInstitutionType,
  type FiLayer,
  type FiRegion,
  type FiSystemicScenario,
  type OtFinding,
} from "../../utils/otApi";
import { vendorOf, vendorSite, vendorStats } from "../../utils/otVendor";
import { isHttpUrl } from "../../utils/urlUtils";
import { ADVISORY_ID, buildCitationIndex } from "../../utils/citations";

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

const topicNav = css({ display: "flex", gap: "sm", marginBottom: "md" });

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

// The narrative is rendered as markdown (CitedText) — block spacing via nested selectors,
// not whiteSpace (which would double-break around rendered <p>/<ul> blocks).
const narrativeMd = css({
  fontSize: "md",
  color: "text",
  lineHeight: "relaxed",
  "& p": { marginY: "sm" },
  "& ul, & ol": { marginY: "sm", paddingLeft: "lg" },
  // Panda's preflight resets list-style:none — restore the markers inside narratives
  "& ul": { listStyle: "disc" },
  "& ol": { listStyle: "decimal" },
  "& li": { marginY: "xs" },
  "& h1, & h2, & h3": { fontWeight: "semibold", marginY: "sm" },
  "& a": { color: "brand", textDecoration: "underline" },
});

const artifactLinks = css({ fontSize: "xs", color: "textMuted", marginTop: "sm" });

const statusLine = css({ fontSize: "sm", color: "textMuted", marginBottom: "md" });

/** One muted line for a finding's reference material — ids, product/build, source, date.
 *  Reference data is not news; it never earns a chip. */
const referenceLine = css({ fontSize: "xs", color: "textMuted", marginY: "xs" });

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

/** Same weight/size as itemTitle but with NO underline — the fake-link affordance bug: the
 *  unlinked title must not look clickable. Underline marks a real link only. */
const itemTitlePlain = css({ fontSize: "md", fontWeight: "semibold", color: "text" });

/** The vendor lead — one prose sentence with the verdict, links styled like narrative links. */
const vendorLead = css({
  fontSize: "md",
  color: "text",
  marginBottom: "lg",
  "& a": { color: "brand", textDecoration: "underline" },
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

/** CVSS scores are jargon for the audience — strip the parenthetical from the displayed
 *  title; the full title with the score stays on the linked source page. */
const displayTitle = (title: string): string => title.replace(/\s*\(CVSS[^)]*\)/i, "").trim();

/** A leading advisory-id run ("CVE-…, CVE-… — headline") is reference, not news: split it off
 *  the headline. A title without the id prefix (press findings) stays whole. */
const ID_PREFIX = new RegExp(`^${ADVISORY_ID.source}`);
const splitTitle = (title: string): { refIds: string; headline: string } => {
  if (!ID_PREFIX.test(title)) return { refIds: "", headline: title };
  const at = title.search(/[—:]/);
  // a real id run is long; no separator means no split (the ids stay in the headline)
  if (at < 8) return { refIds: "", headline: title };
  return { refIds: title.slice(0, at).trim(), headline: title.slice(at + 1).trim() };
};

/** The store contract says boolean, but early runs stored the string "true" — tolerate both. */
const isFleetRisk = (f: OtFinding): boolean => f.fleetScenario === true || (f.fleetScenario as unknown) === "true";

// FI label maps — the raw enums are jargon for the audience; the readable values mirror
// ot_digest's digest-config.ts (FI_LAYER_LABELS & co.), kept in sync manually.
const FI_LAYER_LABELS: Record<FiLayer, string> = {
  "transfer-rail": "transfer rail",
  "client-software": "client software stack",
  "institution-incident": "institution incident",
  "vendor-report": "vendor/threat-actor report",
};

const FI_REGION_LABELS: Record<FiRegion, string> = {
  africa: "Africa",
  "south-east-east-asia": "South/Southeast/East Asia",
  "eastern-europe-eap": "Eastern Europe/Eastern Partnership",
  mena: "MENA",
  "latin-america": "Latin America",
  global: "global",
};

const FI_INSTITUTION_LABELS: Record<FiInstitutionType, string> = {
  "commercial-bank": "commercial bank",
  mfi: "microfinance institution",
  psp: "payment service provider",
  fintech: "fintech",
  "mobile-money": "mobile money",
  "transfer-rail": "transfer rail",
  multiple: "multiple institution types",
};

const FI_EVIDENCE_LABELS: Record<FiEvidenceQuality, string> = {
  "verified-advisory": "verified advisory",
  "press-report": "press report",
};

const FI_SCENARIO_LABELS: Partial<Record<FiSystemicScenario, string>> = {
  "fraudulent-disbursement": "fraudulent-disbursement scenario",
  "correlated-vendor-risk": "correlated vendor risk",
  "portfolio-outage": "portfolio-wide outage scenario",
};

function OtFindingCard({ finding }: { finding: OtFinding }) {
  const linkable = !finding.urlIsListing && isHttpUrl(finding.url);
  // schema v2 carries the vendor; older stored findings fall back to deriving it from the title
  const vendor = vendorOf(finding);
  // the card's priority: who is affected, how bad, what happens — the ids/build strings are
  // reference and go to one muted line, chips carry only the decision-relevant status
  const { refIds, headline } = splitTitle(finding.title);
  const reference = [refIds || finding.cveIds?.join(", "), finding.product, finding.source, finding.date]
    .filter(Boolean)
    .join(" · ");
  return (
    <article className={item}>
      {linkable ? (
        <a className={itemTitle} href={finding.url} target="_blank" rel="noopener noreferrer">
          {displayTitle(headline)} ↗
        </a>
      ) : (
        <>
          <div className={itemTitlePlain}>{displayTitle(headline)}</div>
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
        {finding.severity && (
          <span className={finding.severity === "serious" ? fleetNote : chip}>{finding.severity}</span>
        )}
        {finding.otTop10 && (
          <span className={chip} title={`OWASP OT Top 10 2025: ${OT_TOP10_LABELS[finding.otTop10]}`}>
            {finding.otTop10} · {OT_TOP10_LABELS[finding.otTop10]}
          </span>
        )}
        {finding.exploited === "yes" && <span className={fleetNote}>actively exploited</span>}
        {isFleetRisk(finding) && <span className={fleetNote}>fleet-scale risk possible</span>}
      </div>
      {reference && <p className={referenceLine}>{reference}</p>}
      <p className={summary}>{finding.summary}</p>
      {finding.impact && <p className={impact}>{finding.impact}</p>}
    </article>
  );
}

function FiFindingCard({ finding }: { finding: FiFinding }) {
  const linkable = !finding.urlIsListing && isHttpUrl(finding.url);
  // The FI digest orders by layer/region — those stay chips (the taxonomy). Everything
  // referential (institution, product, source, date) shares one muted line, like the OT card.
  const scenario = FI_SCENARIO_LABELS[finding.systemicScenario];
  const { refIds, headline } = splitTitle(finding.title);
  const reference = [
    refIds || finding.cveIds?.join(", "),
    FI_INSTITUTION_LABELS[finding.institutionType],
    finding.product,
    finding.source,
    finding.date,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <article className={item}>
      {linkable ? (
        <a className={itemTitle} href={finding.url} target="_blank" rel="noopener noreferrer">
          {displayTitle(headline)} ↗
        </a>
      ) : (
        <>
          <div className={itemTitlePlain}>{displayTitle(headline)}</div>
          <div className={caveat}>
            {finding.urlIsListing
              ? "Citation is an index page, not the exact entry."
              : "Citation is not a web link and is shown unlinked."}
          </div>
        </>
      )}
      <div className={meta}>
        <span className={chip}>{FI_LAYER_LABELS[finding.layer]}</span>
        <span className={chip}>{FI_REGION_LABELS[finding.region]}</span>
        {finding.severity && (
          <span className={finding.severity === "serious" ? fleetNote : chip}>{finding.severity}</span>
        )}
        <span className={chip}>{FI_EVIDENCE_LABELS[finding.evidenceQuality]}</span>
        {finding.exploited === "yes" && <span className={fleetNote}>actively exploited</span>}
        {scenario && <span className={fleetNote}>{scenario}</span>}
      </div>
      {reference && <p className={referenceLine}>{reference}</p>}
      <p className={summary}>{finding.summary}</p>
      {finding.impact && <p className={impact}>{finding.impact}</p>}
      {finding.portfolioRelevance && <p className={impact}>{finding.portfolioRelevance}</p>}
    </article>
  );
}

/** Actively exploited first, then newest first. */
const byRelevance = (a: { exploited?: string; date: string }, b: { exploited?: string; date: string }): number =>
  (a.exploited === "yes" ? 0 : 1) - (b.exploited === "yes" ? 0 : 1) || b.date.localeCompare(a.date);

type Topic = "ot" | "fi";

const TOPICS: { id: Topic; label: string }[] = [
  { id: "ot", label: "Solar" },
  { id: "fi", label: "Finance" },
];

const HEADINGS: Record<Topic, { title: string; window: string; cadence: string }> = {
  ot: {
    title: "OT Security Digest",
    window: "the last 14 days",
    cadence: "runs on the 1st and 15th of each month",
  },
  fi: {
    title: "DFI Client FI Security Digest",
    window: "the last 30 days",
    cadence: "runs monthly",
  },
};

export default function Page() {
  // The page is prerendered statically; the store is fetched in the browser only.
  // The mounted guard keeps the prerendered HTML and the first client render
  // identical instead of flashing the fetched state (analytics-page pattern).
  const hasMounted = useIsMounted();
  // PoC navigation: plain client state, no URLs — topic toggle (Solar/Finance) plus the
  // vendor deep-dive view inside the solar topic.
  const [topic, setTopic] = useState<Topic>("ot");
  const [vendor, setVendor] = useState<string | null>(null);
  const otLatest = useOtLatest();
  const ot = useOtFindings();
  const fiLatest = useFiLatest();
  const fi = useFiFindings();
  const deepdiveIndex = useDeepdiveIndex();

  const isOt = topic === "ot";
  // The vendor view exists only in the solar topic (PoC); switching topics leaves it.
  const activeVendor = isOt ? vendor : null;
  const vendorLatest = useVendorLatest(activeVendor);
  const latest = activeVendor ? vendorLatest : isOt ? otLatest : fiLatest;
  const { data: store, isPending, error } = isOt ? ot : fi;
  // Citation lookup over the FULL catalog of the current topic (not the window-filtered
  // list) — a dossier narrative may cite any stored finding.
  const citationIndex = useMemo(() => buildCitationIndex<OtFinding | FiFinding>(store?.findings ?? []), [store]);
  const renderFinding = (f: OtFinding | FiFinding) =>
    isOt ? <OtFindingCard finding={f as OtFinding} /> : <FiFindingCard finding={f as FiFinding} />;
  const heading = HEADINGS[topic];
  const vendorEntry = deepdiveIndex.data?.find((e) => e.slug === activeVendor);

  // The digest view shows window findings only; deep-dive history lives in the vendor view.
  const windowFindings = (store?.findings ?? []).filter((f) => f.scope !== "deepdive");
  const findings = [...windowFindings].sort(byRelevance);
  const stats = isOt ? vendorStats(windowFindings) : [];
  // The merged vendor index — one row per vendor with window findings OR a deep-dive dossier.
  // Window counts and dossier navigation belong to the same row: two stacked vendor lists with
  // two different counts and two buttons for the same action read as noise, not as two ideas.
  const vendorRows = useMemo(() => {
    const rows = new Map<string, { vendor: string; count: number; dossier: boolean }>();
    for (const s of stats) {
      rows.set(s.vendor, { vendor: s.vendor, count: s.count, dossier: false });
    }
    for (const e of deepdiveIndex.data ?? []) {
      const row = rows.get(e.vendor);
      if (row) {
        row.dossier = true;
      } else {
        rows.set(e.vendor, { vendor: e.vendor, count: 0, dossier: true });
      }
    }
    return [...rows.values()].sort(
      (a, b) => b.count - a.count || Number(b.dossier) - Number(a.dossier) || a.vendor.localeCompare(b.vendor),
    );
  }, [stats, deepdiveIndex.data]);
  // The vendor view shows ALL of the vendor's catalog findings (window + deep-dive).
  const vendorFindings = activeVendor
    ? [...(ot.data?.findings ?? [])].filter((f) => slugify(vendorOf(f) ?? "") === activeVendor).sort(byRelevance)
    : [];
  const vendorFirstSeen = vendorFindings
    .map((f) => f.firstSeen ?? "")
    .filter(Boolean)
    .sort()[0];
  // The vendor header card's data: canonical name (index entry, else derived from a finding),
  // official site and the skim-level counts over ALL of the vendor's findings.
  const vendorName = vendorEntry?.vendor ?? (vendorFindings[0] ? vendorOf(vendorFindings[0]) : null);
  const vendorSiteUrl = vendorSite(vendorName);
  const vendorSerious = vendorFindings.filter((f) => f.severity === "serious").length;
  const vendorExploited = vendorFindings.filter((f) => f.exploited === "yes").length;
  // Deep-dive findings in the current topic's catalog — the digest view's count excludes them,
  // so the status line says both numbers instead of one unlabeled one.
  const deepdiveCount = (store?.findings ?? []).filter((f) => f.scope === "deepdive").length;

  const topicButton = (t: { id: Topic; label: string }) => (
    <button
      key={t.id}
      type="button"
      className={
        topic === t.id ? button({ visual: "primary", size: "sm" }) : button({ visual: "secondary", size: "sm" })
      }
      onClick={() => {
        setTopic(t.id);
        setVendor(null);
      }}
    >
      {t.label}
    </button>
  );

  return (
    <div className={container}>
      <div className={topicNav}>{TOPICS.map(topicButton)}</div>
      {activeVendor ? (
        <>
          <h1 className={titleBar.title}>Vendor Deep-Dive: {vendorEntry?.vendor ?? activeVendor}</h1>
          <p className={subline}>
            All-time history (since 2019) from a manual deep-dive — not the periodic {heading.window} digest.{" "}
            <button
              type="button"
              className={button({ visual: "secondary", size: "sm" })}
              onClick={() => setVendor(null)}
            >
              ← Back to digest
            </button>
          </p>
        </>
      ) : (
        <>
          <h1 className={titleBar.title}>{heading.title}</h1>
          <p className={subline}>
            Compiled by an autonomous AI agent — a snapshot of {heading.window}, not a complete picture.
            {latest.data && <> Stand: {latest.data.runAt.slice(0, 10)}.</>}
            {isOt && (
              <>
                {" "}
                <Link href="/blog/40/">How this is made</Link>: the agent pays for its own LLM and web-search calls.
              </>
            )}
          </p>
        </>
      )}

      {!hasMounted ? (
        <p className={infoBox}>Loading...</p>
      ) : (
        <>
          {error && (
            <div className={errorBanner}>
              {error instanceof Error ? error.message : "Failed to load the digest store"}
            </div>
          )}

          {activeVendor && (
            <p className={vendorLead}>
              {vendorEntry?.vendor ?? activeVendor}
              {vendorSiteUrl && isHttpUrl(vendorSiteUrl) && (
                <>
                  {" · "}
                  <a href={vendorSiteUrl} target="_blank" rel="noopener noreferrer">
                    official website ↗
                  </a>
                </>
              )}{" "}
              —{" "}
              <strong>
                {vendorFindings.length} {vendorFindings.length === 1 ? "finding" : "findings"} since 2019
              </strong>
              {vendorSerious > 0 && (
                <>
                  {", "}
                  <strong>{vendorSerious} serious</strong>
                </>
              )}
              {vendorExploited > 0 && (
                <>
                  {", "}
                  <span className={fleetNote}>{vendorExploited} known actively exploited</span>
                </>
              )}
              .
            </p>
          )}

          {latest.data && (
            <section className={latestBox}>
              <h2 className={sectionTitle}>
                {activeVendor
                  ? `Latest dossier — ${latest.data.runAt.slice(0, 10)}`
                  : `Latest digest — ${latest.data.runAt.slice(0, 10)} (${heading.window})`}
              </h2>
              <div className={narrativeMd}>
                <CitedText text={latest.data.narrative} index={citationIndex} renderEntity={renderFinding} />
              </div>
              <p className={artifactLinks}>
                <a href={OT_BASE_URL + latest.data.digestJson} target="_blank" rel="noopener noreferrer">
                  Full run (JSON)
                </a>
                {" · "}
                <a href={OT_BASE_URL + latest.data.digestMd} target="_blank" rel="noopener noreferrer">
                  Markdown
                </a>
              </p>
            </section>
          )}

          {!activeVendor && isOt && (deepdiveIndex.data?.length ?? 0) > 0 && (
            <section className={latestBox}>
              <h2 className={subSectionTitle}>Vendor deep-dives — long-term history</h2>
              {deepdiveIndex.data!.map((e) => {
                // All-time count for this vendor: window + deep-dive findings — this is what the
                // dossier view lists, and it is necessarily larger than the window counts above.
                const allTime = (ot.data?.findings ?? []).filter((f) => slugify(vendorOf(f) ?? "") === e.slug).length;
                return (
                  <div key={e.slug} className={vendorRow}>
                    <span className={vendorChip}>{e.vendor}</span>
                    <span className={chip}>
                      {allTime} {allTime === 1 ? "finding" : "findings"} (all-time)
                    </span>
                    <span className={chip}>last run {e.lastRun.slice(0, 10)}</span>
                    <button
                      type="button"
                      className={button({ visual: "secondary", size: "sm" })}
                      onClick={() => setVendor(e.slug)}
                    >
                      Open dossier →
                    </button>
                  </div>
                );
              })}
            </section>
          )}

          {!activeVendor && isOt && stats.length > 0 && (
            <section className={latestBox}>
              <h2 className={subSectionTitle}>By vendor</h2>
              {/* The scope note — without it the counts here (window) silently contradict the
                  vendor view's counts (all-time). */}
              <p className={statusLine}>Counts cover {heading.window} — the deep-dives hold the all-time history.</p>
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
                  {deepdiveIndex.data?.some((e) => e.slug === slugify(s.vendor)) && (
                    <button
                      type="button"
                      className={button({ visual: "secondary", size: "sm" })}
                      onClick={() => setVendor(slugify(s.vendor))}
                    >
                      Deep-Dive →
                    </button>
                  )}
                </div>
              ))}
            </section>
          )}

          <h2 className={sectionTitle}>
            {activeVendor
              ? `All findings for ${vendorEntry?.vendor ?? activeVendor}`
              : `All findings — ${heading.window}`}
          </h2>

          {isPending ? (
            <p className={infoBox}>Loading digest...</p>
          ) : (
            <>
              <div className={statusLine}>
                {activeVendor
                  ? `${vendorFindings.length} ${vendorFindings.length === 1 ? "finding" : "findings"} for this vendor — all-time (deep-dive plus this window) · first seen ${vendorFirstSeen?.slice(0, 10) ?? "—"}`
                  : `${findings.length} ${findings.length === 1 ? "finding" : "findings"} in ${heading.window} · the catalog holds ${store?.findings.length ?? 0}${deepdiveCount > 0 ? `, ${deepdiveCount} of them deep-dive` : ""} · updated ${store?.updatedAt.slice(0, 10) ?? "—"}`}
              </div>

              {(activeVendor ? vendorFindings.length : findings.length) === 0 ? (
                <p className={infoBox}>
                  {activeVendor
                    ? "No findings yet for this vendor."
                    : `No findings yet — the digest ${heading.cadence}.`}
                </p>
              ) : (
                <div className={list}>
                  {activeVendor
                    ? vendorFindings.map((finding) => <OtFindingCard key={finding.url} finding={finding} />)
                    : isOt
                      ? (findings as OtFinding[]).map((finding) => (
                          <OtFindingCard key={finding.url} finding={finding} />
                        ))
                      : (findings as FiFinding[]).map((finding) => (
                          <FiFindingCard key={finding.url} finding={finding} />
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
