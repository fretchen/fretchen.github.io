/**
 * Blog comment system – anonymous comments stored in S3 with email notification.
 * Honeypot: comments that fill the hidden `website` field or target a page not in the
 * official sitemap are stored with `suspectedAgent: true` (under an `agent-` key marker,
 * capped at MAX_STORED_AGENT_COMMENTS stored per page; GET fetches only the newest
 * MAX_DISPLAY_AGENT_COMMENTS of them), carry a capped `agentMeta` block, are logged with
 * full headers instead of emailed, and never trigger a TEM email.
 */
import { getS3Object, listObjects, putS3Object } from "@fretchen/s3-utils";
import crypto from "crypto";

// ── Types ───────────────────────────────────────────────────────────────

export interface ScalewayEvent {
  httpMethod: string;
  headers?: Record<string, string>;
  queryStringParameters?: Record<string, string>;
  body?: string | Record<string, unknown>;
}

interface AgentMeta {
  userAgent: string;
  ip: string;
  headers: Record<string, string>;
  honeypot: string;
  bytes: number;
}

interface Comment {
  id: string;
  name: string;
  text: string;
  page: string;
  timestamp: string;
  suspectedAgent: boolean;
  agentMeta?: AgentMeta;
}

interface CommentPostBody {
  name?: string;
  text?: string;
  page?: string;
  website?: string; // honeypot field
}

export interface HandlerResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

// ── Constants ───────────────────────────────────────────────────────────

const COMMENTS_PREFIX = "comments/";
const MAX_NAME_LENGTH = 100;
const MAX_TEXT_LENGTH = 2000;
const MAX_PAGE_LENGTH = 200;
const RATE_LIMIT_PER_MIN = 3;
// Write-side cap per page: bounds S3 growth from bot flooding. Cost is trivial
// (100 stored agent comments ≈ 100 KB); posts beyond it still get a 201 and are
// still logged with full headers, so no intel is lost — only structured samples.
const MAX_STORED_AGENT_COMMENTS = 100;
// GET fetches only the newest N agent objects per page (filtered by key marker),
// so the read cost stays bounded no matter how much the write cap has stored.
const MAX_DISPLAY_AGENT_COMMENTS = 10;

// Sitemap canary: pages not listed in the official sitemap don't exist, so any comment
// posted to one comes from a bot probing the API directly.
const SITEMAP_URL = "https://www.fretchen.eu/sitemap.xml";
const SITEMAP_TTL_MS = 60 * 60 * 1000;
const SITEMAP_FAILURE_TTL_MS = 60 * 1000;
const SITEMAP_FETCH_TIMEOUT_MS = 5_000;

// agentMeta size caps (the stored JSON object must stay small)
const AGENT_META_MAX_BYTES = 1024;
const AGENT_HEADER_VALUE_MAX = 500;
const HONEYPOT_MAX_LENGTH = 200;

// In-memory sitemap cache (resets on cold start, like the rate-limit store)
let sitemapCache: { pages: Set<string> | null; fetchedAt: number } | null = null;

// In-memory rate limit store (resets on cold start – acceptable for low traffic)
const rateLimitStore = new Map<string, number[]>();

const ALLOWED_ORIGINS = ["https://www.fretchen.eu", "http://localhost:3000"];

function getCorsHeaders(origin?: string): Record<string, string> {
  const allowedOrigin = ALLOWED_ORIGINS.includes(origin ?? "") ? origin! : "https://www.fretchen.eu";
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Content-Type": "application/json",
  };
}

// ── Helpers ─────────────────────────────────────────────────────────────

// Public projection: agentMeta (request metadata of flagged posters) is never
// returned by the API, and the POST 201 response must not disclose suspectedAgent
// either — the bot should believe its post went through unflagged. GET keeps the
// flag so the UI can render the 🤖 badge on other users' flagged comments.
interface PublicComment {
  id: string;
  name: string;
  text: string;
  page: string;
  timestamp: string;
  suspectedAgent?: boolean;
}

function toPublicComment(c: Comment, includeAgentFlag: boolean): PublicComment {
  const pub: PublicComment = {
    id: c.id,
    name: c.name,
    text: c.text,
    page: c.page,
    timestamp: c.timestamp,
  };
  if (includeAgentFlag) {
    pub.suspectedAgent = c.suspectedAgent;
  }
  return pub;
}

// HTTP header names are case-insensitive, but the Scaleway gateway delivers them
// capitalized (X-Forwarded-For, User-Agent, Origin) while every lookup here is
// lowercase. Normalize once at handler entry so lookups cannot silently miss.
function normalizeHeaders(headers?: Record<string, string>): Record<string, string> | undefined {
  if (!headers) {
    return headers;
  }
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (!(lk in lower)) {
      lower[lk] = v;
    }
  }
  return lower;
}

function pageHash(page: string): string {
  return crypto.createHash("sha256").update(page).digest("hex").slice(0, 16);
}

// Client IP for rate limiting and agentMeta. The gateway sets x-envoy-external-address
// (== x-real-ip) to the unspoofable connecting client IP — verified live: it stays the
// real source IP even when the client injects a fake X-Forwarded-For chain (the bots
// rotate TEST-NET addresses in XFF; their envoy address never changed). XFF's first
// entry is only the fallback: it is client-controlled, and the LB appends per-request
// internal hops, so neither the full chain nor any single XFF entry is trustworthy.
function clientIp(headers: Record<string, string>): string {
  const envoy = headers["x-envoy-external-address"]?.trim();
  if (envoy) {
    return envoy;
  }
  const first = headers["x-forwarded-for"]?.split(",")[0].trim();
  return first || "unknown";
}

function sanitize(input: string, maxLength: number): string {
  return input
    .replace(/<[^>]*>/g, "")
    .trim()
    .slice(0, maxLength);
}

function sanitizePage(page: string): string | null {
  // Strip control characters, trim, enforce length
  const clean = page
    .replace(/\p{Cc}/gu, "")
    .trim()
    .slice(0, MAX_PAGE_LENGTH);
  // Must start with / and contain only safe URL path characters
  if (!clean || !/^\/[\w/.\-~%]*$/.test(clean)) {
    return null;
  }
  return clean;
}

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (rateLimitStore.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= RATE_LIMIT_PER_MIN) {
    return true;
  }
  recent.push(now);
  rateLimitStore.set(ip, recent);
  return false;
}

// ── Sitemap canary ──────────────────────────────────────────────────────

function normalizePath(p: string): string {
  const stripped = p.replace(/\/+$/, "");
  return stripped === "" ? "/" : stripped;
}

async function loadSitemapPages(): Promise<Set<string> | null> {
  const now = Date.now();
  if (sitemapCache) {
    const ttl = sitemapCache.pages ? SITEMAP_TTL_MS : SITEMAP_FAILURE_TTL_MS;
    if (now - sitemapCache.fetchedAt < ttl) {
      return sitemapCache.pages;
    }
  }
  try {
    const res = await fetch(SITEMAP_URL, { signal: AbortSignal.timeout(SITEMAP_FETCH_TIMEOUT_MS) });
    if (!res.ok) {
      throw new Error(`sitemap fetch returned ${res.status}`);
    }
    const xml = await res.text();
    const pages = new Set<string>();
    for (const m of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) {
      try {
        pages.add(normalizePath(new URL(m[1]).pathname));
      } catch {
        // skip malformed <loc> entries
      }
    }
    sitemapCache = { pages, fetchedAt: now };
    return pages;
  } catch (err) {
    // Fail open: a sitemap outage must not flag every human comment as a bot.
    console.warn("Sitemap fetch failed, canary fail-open:", err);
    sitemapCache = { pages: null, fetchedAt: now };
    return null;
  }
}

// ── Agent metadata capture ──────────────────────────────────────────────

function buildAgentMeta(event: ScalewayEvent, honeypot: string, rawBytes: number): AgentMeta {
  const headers = event.headers ?? {};
  const selected: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const lk = k.toLowerCase();
    if (
      lk === "user-agent" ||
      lk === "host" ||
      /ip|forward|remote|via|client/.test(lk) ||
      lk.startsWith("cf-") ||
      lk.startsWith("x-")
    ) {
      selected[k] = String(v).slice(0, AGENT_HEADER_VALUE_MAX);
    }
  }
  const meta: AgentMeta = {
    userAgent: String(headers["user-agent"] ?? "").slice(0, AGENT_HEADER_VALUE_MAX),
    ip: clientIp(headers).slice(0, AGENT_HEADER_VALUE_MAX),
    headers: selected,
    honeypot: honeypot.slice(0, HONEYPOT_MAX_LENGTH),
    bytes: rawBytes,
  };
  // Cap the serialized size: drop selected headers (last in, first out), then halve
  // the remaining string fields, so the cap holds even for hostile header values.
  let truncated = false;
  while (JSON.stringify(meta).length > AGENT_META_MAX_BYTES) {
    const keys = Object.keys(meta.headers);
    if (keys.length > 0) {
      delete meta.headers[keys[keys.length - 1]];
    } else if (meta.userAgent.length > 0) {
      meta.userAgent = meta.userAgent.slice(0, Math.floor(meta.userAgent.length / 2));
    } else if (meta.honeypot.length > 0) {
      meta.honeypot = meta.honeypot.slice(0, Math.floor(meta.honeypot.length / 2));
    } else if (meta.ip.length > 0) {
      meta.ip = meta.ip.slice(0, Math.floor(meta.ip.length / 2));
    } else {
      break;
    }
    truncated = true;
  }
  if (truncated) {
    meta.headers["__truncated"] = "true";
  }
  return meta;
}

// ── Email notification ──────────────────────────────────────────────────

async function sendEmailNotification(comment: Comment): Promise<void> {
  try {
    if (!process.env.TEM_PROJECT_ID || !process.env.NOTIFICATION_EMAIL || !process.env.SCW_SECRET_KEY) {
      console.warn("Email notification skipped: TEM_PROJECT_ID, NOTIFICATION_EMAIL or SCW_SECRET_KEY not set");
      return;
    }

    const res = await fetch("https://api.scaleway.com/transactional-email/v1alpha1/regions/fr-par/emails", {
      method: "POST",
      headers: {
        "X-Auth-Token": process.env.SCW_SECRET_KEY,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        project_id: process.env.TEM_PROJECT_ID,
        from: { email: "comments@fretchen.eu", name: "Blog Comments" },
        to: [{ email: process.env.NOTIFICATION_EMAIL }],
        subject: `💬 New comment on ${comment.page}`,
        text: `From: ${comment.name}\nPage: ${comment.page}\nTime: ${comment.timestamp}\n\n${comment.text}`,
      }),
    });

    if (!res.ok) {
      console.error(`Email API returned ${res.status}: ${await res.text()}`);
    }
  } catch (err) {
    console.error("Email notification failed:", err);
  }
}

// ── GET handler ─────────────────────────────────────────────────────────

async function handleGetComments(event: ScalewayEvent, corsHeaders: Record<string, string>): Promise<HandlerResponse> {
  const rawPage = event.queryStringParameters?.page;
  if (!rawPage) {
    return {
      statusCode: 400,
      headers: corsHeaders,
      body: JSON.stringify({ error: "Missing page parameter" }),
    };
  }

  const page = sanitizePage(rawPage);
  if (!page) {
    return {
      statusCode: 400,
      headers: corsHeaders,
      body: JSON.stringify({ error: "Invalid page parameter" }),
    };
  }

  const prefix = `${COMMENTS_PREFIX}${pageHash(page)}/`;

  const keys = await listObjects(prefix);
  if (keys.length === 0) {
    return {
      statusCode: 200,
      headers: corsHeaders,
      body: JSON.stringify({ comments: [] }),
    };
  }

  // Keys carry the agent- marker and the S3 listing is lexicographic, so normal
  // keys ("2…" ISO timestamps) cluster before agent keys ("a…"), which sort
  // chronologically among themselves. Fetch all normal objects plus only the
  // newest agent objects — bounded read cost regardless of the write cap.
  const normalKeys = keys.filter((k) => !k.includes("/agent-"));
  const newestAgentKeys = keys.filter((k) => k.includes("/agent-")).slice(-MAX_DISPLAY_AGENT_COMMENTS);
  const fetched = await Promise.all([...normalKeys, ...newestAgentKeys].map((key) => getS3Object(key)));
  // A key can 404 if the object was deleted between the list and the read.
  const comments: Comment[] = fetched
    .filter((text): text is string => text !== null)
    .map((text) => JSON.parse(text) as Comment);

  // Sort by timestamp ascending (oldest first)
  comments.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

  return {
    statusCode: 200,
    headers: corsHeaders,
    body: JSON.stringify({ comments: comments.map((c) => toPublicComment(c, true)) }),
  };
}

// ── POST handler ────────────────────────────────────────────────────────

async function handlePostComment(event: ScalewayEvent, corsHeaders: Record<string, string>): Promise<HandlerResponse> {
  if (!event.body) {
    return {
      statusCode: 400,
      headers: corsHeaders,
      body: JSON.stringify({ error: "Missing request body" }),
    };
  }

  const rawBody = typeof event.body === "string" ? event.body : JSON.stringify(event.body);
  let body: CommentPostBody;
  try {
    body = JSON.parse(rawBody) as CommentPostBody;
  } catch {
    return {
      statusCode: 400,
      headers: corsHeaders,
      body: JSON.stringify({ error: "Invalid JSON in request body" }),
    };
  }

  const { name, text, page: rawPage, website } = body;
  if (!text || !rawPage) {
    return {
      statusCode: 400,
      headers: corsHeaders,
      body: JSON.stringify({ error: "Missing required fields" }),
    };
  }

  const page = sanitizePage(rawPage);
  if (!page) {
    return {
      statusCode: 400,
      headers: corsHeaders,
      body: JSON.stringify({ error: "Invalid page value" }),
    };
  }

  const cleanName = sanitize(name || "Anonymous", MAX_NAME_LENGTH);
  const cleanText = sanitize(text, MAX_TEXT_LENGTH);

  if (cleanText.length === 0) {
    return {
      statusCode: 400,
      headers: corsHeaders,
      body: JSON.stringify({ error: "Comment text is empty" }),
    };
  }

  // Rate limiting by source IP — unspoofable gateway address, XFF first entry fallback
  const ip = clientIp(event.headers ?? {});
  if (isRateLimited(ip)) {
    return {
      statusCode: 429,
      headers: corsHeaders,
      body: JSON.stringify({ error: "Too many comments. Please wait." }),
    };
  }

  // Honeypot: the hidden `website` field, or a post to a page that is not in the
  // official sitemap (i.e. a page that does not exist). Fail open if the sitemap
  // cannot be fetched. Flagged comments still get a normal 201 – the honeypot
  // stays open and the bot believes the post succeeded.
  const sitemap = await loadSitemapPages();
  const canaryHit = sitemap !== null && !sitemap.has(normalizePath(page));
  const suspectedAgent = !!website || canaryHit;

  const comment: Comment = {
    id: crypto.randomUUID(),
    name: cleanName,
    text: cleanText,
    page,
    timestamp: new Date().toISOString(),
    suspectedAgent,
  };
  if (suspectedAgent) {
    comment.agentMeta = buildAgentMeta(event, website ?? "", rawBody.length);
  }

  const hash = pageHash(page);
  const prefix = `${COMMENTS_PREFIX}${hash}/`;
  const key = `${prefix}${suspectedAgent ? "agent-" : ""}${comment.timestamp}-${comment.id.slice(0, 8)}.json`;

  // Write-side cap: bound S3 growth from bot flooding. Beyond MAX_STORED_AGENT_COMMENTS
  // stored agent comments on a page, acknowledge the post but don't store it (it is
  // still logged with full headers).
  let stored = true;
  if (suspectedAgent) {
    const keys = await listObjects(prefix);
    const agentCount = keys.filter((k) => k.includes("/agent-")).length;
    stored = agentCount < MAX_STORED_AGENT_COMMENTS;
  }
  if (stored) {
    await putS3Object(key, JSON.stringify(comment), { contentType: "application/json" });
  }

  if (!suspectedAgent) {
    await sendEmailNotification(comment);
  } else {
    // Full header set goes to the logs (queryable via observability/scripts/logs.ts)
    // so the real client-IP header behind the LB can be identified; no TEM email cost.
    console.warn(
      JSON.stringify({
        msg: "suspected-agent",
        page,
        name: cleanName,
        text: cleanText,
        stored,
        headers: event.headers ?? {},
      }),
    );
  }

  return {
    statusCode: 201,
    headers: corsHeaders,
    // Public projection only: no suspectedAgent, no agentMeta — the response must
    // not reveal to the poster that the honeypot flagged the comment.
    body: JSON.stringify({ comment: toPublicComment(comment, false) }),
  };
}

// ── Main handler ────────────────────────────────────────────────────────

export async function handle(event: ScalewayEvent, _context: unknown): Promise<HandlerResponse> {
  event = { ...event, headers: normalizeHeaders(event.headers) };
  const origin = event.headers?.origin;
  const corsHeaders = getCorsHeaders(origin);

  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 200, headers: corsHeaders, body: "" };
  }

  if (event.httpMethod === "GET") {
    return handleGetComments(event, corsHeaders);
  }

  if (event.httpMethod === "POST") {
    return handlePostComment(event, corsHeaders);
  }

  return {
    statusCode: 405,
    headers: corsHeaders,
    body: JSON.stringify({ error: "Method not allowed" }),
  };
}
