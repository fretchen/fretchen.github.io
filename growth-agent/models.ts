/**
 * The growth-agent state models — Zod schemas mirroring the former Python Pydantic models
 * field-for-field, snake_case, so the S3 objects under `growth-agent/` stay byte-compatible
 * with the other writers/readers of that state: `scw_js/growth_service.ts` (the growthapi
 * approval function) and `website/types/growth.ts` (the approval UI).
 *
 * Compatibility rules:
 * - `z.looseObject` everywhere: unknown fields (e.g. `platform_id`, written by this agent but
 *   absent from the website's Draft type) must survive a parse → serialize round-trip.
 * - No `.default()` on state objects: defaults are applied in code (`?? []` etc.), so a
 *   parse → serialize round-trip of an existing object is lossless. The one exception is
 *   `strategy.json`, which is static seed state and mirrors the Python model's defaults.
 * - Datetimes are plain ISO strings (`datetimeStr`): the Python side wrote Pydantic's
 *   `+00:00` offsets, this side writes `Z` — both parse with `new Date(...)`; see utils.toDate.
 */
import { z } from "zod";
import { isAllowedPageUrl } from "./utils.js";

/** ISO 8601 datetime as stored in the JSON state. */
export const datetimeStr = z.string();

export const pageMetaSchema = z.looseObject({
  url: z.string(),
  title: z.string(),
  description: z.string().nullable().optional(),
});
export type PageMeta = z.infer<typeof pageMetaSchema>;

export const socialMetricsSchema = z.looseObject({
  followers: z.number().int().nonnegative().optional(),
});
export type SocialMetrics = z.infer<typeof socialMetricsSchema>;

export const pageForSocialSchema = z.looseObject({
  url: z.string(),
  title: z.string(),
  reason: z.string(),
  selection_type: z.enum(["proven", "exploratory"]).nullable().optional(),
});
export type PageForSocial = z.infer<typeof pageForSocialSchema>;

export const llmAnalysisSchema = z.looseObject({
  best_pages_for_social: z.array(pageForSocialSchema).max(5).optional(),
  growth_opportunities: z.array(z.string()).optional(),
});
export type LLMAnalysis = z.infer<typeof llmAnalysisSchema>;

export const insightsSchema = z.looseObject({
  social_metrics: z.record(z.string(), socialMetricsSchema).optional(),
  growth_opportunities: z.array(z.string()).optional(),
  last_analysis: datetimeStr.nullable().optional(),
  best_pages_for_social: z.array(pageForSocialSchema).optional(),
});
export type Insights = z.infer<typeof insightsSchema>;

/** Content strategy state — static seed (`strategy.json`), defaults mirror the Python model. */
export const strategySchema = z.looseObject({
  content_pillars: z
    .array(z.string())
    .default([
      "Politische Ökonomie & Spieltheorie",
      "Blockchain & Web3 (NFTs, x402, Smart Contracts)",
      "Quantencomputing & QML",
      "AI-Tools & Infrastruktur",
    ]),
  channels: z.array(z.string()).default(["mastodon", "bluesky"]),
  tone: z.string().default("insightful, technical, opinionated, accessible"),
  target_audience: z.string().default("Tech-curious academics, developers, blockchain enthusiasts"),
  website_url: z.string().default("https://fretchen.eu"),
});
export type Strategy = z.infer<typeof strategySchema>;

export const draftSchema = z.looseObject({
  id: z.string(),
  created: datetimeStr,
  channel: z.string(),
  language: z.string(),
  content: z.string(),
  source_blog_post: z.string().nullable().optional(),
  hashtags: z.array(z.string()).optional(),
  link: z.string().nullable().optional(),
  status: z.string().optional(),
  scheduled_at: datetimeStr.nullable().optional(),
  // Quality evaluation fields (self-refine critique)
  quality_score: z.number().nullable().optional(),
  quality_issues: z.array(z.string()).optional(),
  // Human review fields (written by the growthapi approval flow)
  review_outcome: z.string().nullable().optional(),
  review_comment: z.string().nullable().optional(),
  reviewed_at: datetimeStr.nullable().optional(),
  // Publish fields (stamped by the publish node)
  published_at: datetimeStr.nullable().optional(),
  platform_id: z.string().nullable().optional(),
});
export type Draft = z.infer<typeof draftSchema>;

export const contentQueueSchema = z.looseObject({
  drafts: z.array(draftSchema).optional(),
  approved: z.array(draftSchema).optional(),
  published: z.array(draftSchema).optional(),
  rejected: z.array(draftSchema).optional(),
});
export type ContentQueue = z.infer<typeof contentQueueSchema>;

export function emptyQueue(): ContentQueue {
  return { drafts: [], approved: [], published: [], rejected: [] };
}

export const contentPlanItemSchema = z.looseObject({
  page_url: z.string(),
  page_title: z.string(),
  page_description: z.string(),
  channel: z.string(),
  scheduled_at: datetimeStr,
});
export type ContentPlanItem = z.infer<typeof contentPlanItemSchema>;

export const contentPlanSchema = z.looseObject({
  items: z.array(contentPlanItemSchema).optional(),
  diagnostics: z.record(z.string(), z.unknown()).optional(),
});
export type ContentPlan = z.infer<typeof contentPlanSchema>;

export function emptyPlan(): ContentPlan {
  return { items: [], diagnostics: {} };
}

export const postMetricsSchema = z.looseObject({
  id: z.string(),
  channel: z.string(),
  published_at: z.string(),
  platform_id: z.string().nullable().optional(),
  reblogs: z.number().int().nonnegative().optional(),
  favourites: z.number().int().nonnegative().optional(),
  replies: z.number().int().nonnegative().optional(),
  link_clicks: z.number().nullable().optional(),
  website_referral_sessions: z.number().int().nonnegative().optional(),
});
export type PostMetrics = z.infer<typeof postMetricsSchema>;

export const performanceSchema = z.looseObject({
  posts: z.array(postMetricsSchema).optional(),
  // Page path -> hits in the trailing 30 days, from the analytics service's monthly
  // rollups. Absent on performance.json written before this field existed.
  page_traffic: z.record(z.string(), z.number().int().nonnegative()).optional(),
});
export type Performance = z.infer<typeof performanceSchema>;

// --- The Monday LLM loop's contracts --------------------------------------------------------

/** One draft as committed through the `commit_drafts` finding tool (id/created/status/link
 *  are stamped deterministically by the agent, never by the model). page_url must be the
 *  site's own https page — the model is steerable by fetched web content (prompt injection),
 *  and a committed URL is rendered in the owner UI. */
export const proposedDraftSchema = z.looseObject({
  page_url: z.string().refine(isAllowedPageUrl, {
    message: "must be an https page on fretchen.eu or www.fretchen.eu",
  }),
  page_title: z.string().optional(),
  channel: z.enum(["mastodon", "bluesky"]),
  language: z.string().default("en"),
  content: z.string().min(1),
  hashtags: z.array(z.string()).optional(),
  scheduled_at: datetimeStr.optional(),
  quality_score: z.number().int().min(0).max(100).nullable().optional(),
  quality_issues: z.array(z.string()).optional(),
});
export type ProposedDraft = z.infer<typeof proposedDraftSchema>;

/** The loop's final answer: the narrative ONLY. Drafts commit through commit_drafts and the
 *  weekly insights through commit_insights during the loop (both WAL-persisted) — so the
 *  final answer is one field (truncation-proof against the seller's output ceiling) and a
 *  floored final answer cannot clobber the committed insights. */
export const growthAnswerSchema = z.looseObject({
  narrative: z.string(),
});
export type GrowthAnswer = z.infer<typeof growthAnswerSchema>;

/** The commit-time URL rule for one best-pages entry: the site's own https page. The STATE
 *  schema (pageForSocialSchema) stays loose for parity with the growthapi/website readers; the
 *  TOOL contract enforces — a javascript:-style URL must never persist into the owner UI. */
const commitPageForSocialSchema = pageForSocialSchema.refine((p) => isAllowedPageUrl(p.url), {
  message: "url must be an https page on fretchen.eu or www.fretchen.eu",
  path: ["url"],
});

/** One commit_insights call: the weekly growth opportunities + the best-pages candidate
 *  list. At least one opportunity is required — an empty commit is rejected, so a successful
 *  commit can never clobber the previous week's insights with nothing. */
export const insightsCommitSchema = z.looseObject({
  growth_opportunities: z.array(z.string()).min(1),
  best_pages_for_social: z.array(commitPageForSocialSchema).max(5).optional(),
});
export type InsightsCommit = z.infer<typeof insightsCommitSchema>;
