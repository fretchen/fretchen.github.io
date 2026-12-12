import React from "react";
import { css } from "../styled-system/css";
import { type Insights } from "../types/growth";
import { isHttpUrl } from "../utils/urlUtils";

const insightsPanel = css({
  mt: "sm",
  mb: "md",
});

const insightsList = css({
  listStyle: "disc",
  paddingLeft: "lg",
  fontSize: "sm",
  color: "gray.700",
  lineHeight: "relaxed",
});

const sectionHeading = { fontWeight: 600, marginBottom: "4px", marginTop: "12px" } as const;

export default function InsightsSection({ insights }: { insights: Insights | null }) {
  if (!insights) return null;
  const hasLLMData = (insights.best_pages_for_social ?? []).length > 0 || insights.growth_opportunities.length > 0;
  return (
    <div className={insightsPanel}>
      <details>
        <summary style={{ cursor: "pointer", fontWeight: "bold", marginBottom: "8px" }}>Insights & Analysis</summary>

        {!hasLLMData && (
          <p style={{ fontSize: "13px", color: "#999", margin: "8px 0" }}>No analysis yet — runs every Monday.</p>
        )}

        {(insights.best_pages_for_social ?? []).length > 0 && (
          <>
            <h4 style={sectionHeading}>Posts Worth Promoting</h4>
            <ul className={insightsList}>
              {insights.best_pages_for_social!.map((page, i) => (
                <li key={i}>
                  {isHttpUrl(page.url) ? (
                    <a href={page.url} target="_blank" rel="noopener noreferrer" style={{ fontWeight: 500 }}>
                      {page.title}
                    </a>
                  ) : (
                    <span style={{ fontWeight: 500 }}>{page.title}</span>
                  )}
                  {page.selection_type && (
                    <span style={{ marginLeft: "6px", fontSize: "11px", color: "#888" }}>[{page.selection_type}]</span>
                  )}
                  <br />
                  <span style={{ fontSize: "13px", color: "#555" }}>{page.reason}</span>
                </li>
              ))}
            </ul>
          </>
        )}

        {(insights.growth_opportunities ?? []).length > 0 && (
          <>
            <h4 style={sectionHeading}>Growth Actions</h4>
            <ul className={insightsList}>
              {insights.growth_opportunities.map((opp, i) => (
                <li key={i}>{opp}</li>
              ))}
            </ul>
          </>
        )}

        {Object.entries(insights.social_metrics ?? {}).length > 0 && (
          <>
            <h4 style={sectionHeading}>Reach</h4>
            {Object.entries(insights.social_metrics).map(([platform, metrics]) => (
              <p key={platform} style={{ fontSize: "14px", color: "#555", marginTop: "4px" }}>
                <strong>{platform}:</strong> {metrics.followers} followers
              </p>
            ))}
          </>
        )}

        {insights.last_analysis && (
          <p style={{ fontSize: "12px", color: "#999", marginTop: "8px" }}>
            Last analysis: {new Date(insights.last_analysis).toLocaleString()}
          </p>
        )}
      </details>
    </div>
  );
}
