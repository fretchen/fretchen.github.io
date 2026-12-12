/**
 * The Monday LLM loop — the growth agent's only paid part. Runs the agent kit's generic
 * `runAgent` against the repo's llm seller (llm-agent.fretchen.eu, mistral-large-latest,
 * tools forwarded, never executed server-side) with the web seller's search_web/fetch_url
 * as paid tools and the free local domain tools (read_analytics, read_former_posts) beside
 * the notepad.
 *
 * Results commit through the `commit_drafts` finding tool (batched, zod-validated) with a
 * write-ahead `onFinding`: every accepted draft is appended to content_queue.json by a
 * fresh read-modify-write, so a hard kill never loses committed drafts and the agent never
 * holds a stale queue across the growthapi approval writer. The weekly insights commit the
 * same way through the free `commit_insights` tool (WAL to insights.json/llm_analysis.json)
 * — so the final answer is the narrative only: one field, truncation-proof against the
 * seller's per-message output ceiling, and a floored answer cannot clobber the insights.
 *
 * Pure logic at the edges: `chat`/`execTool`/the buyer are injectable, so the loop is
 * testable without network or money.
 */
import type { AgentTool } from "@fretchen/notes";
import {
  createMemoryTool,
  makeLlmChat,
  makeWebExec,
  memoryKey,
  runAgent,
  wrapSellerFetch,
  type FinalAnswer,
  type KeyValueStore,
  type MemoryDoc,
  type ToolCall,
  type WrapUpFailure,
} from "@fretchen/agent-kit";
import { createBuyer, SpendLedger, SPEND_CAP, type Buyer } from "./buyer.js";
import { ZodError } from "zod";
import {
  contentQueueSchema,
  emptyQueue,
  growthAnswerSchema,
  insightsCommitSchema,
  insightsSchema,
  performanceSchema,
  proposedDraftSchema,
  type ContentPlan,
  type Draft,
  type GrowthAnswer,
  type PageForSocial,
  type ProposedDraft,
  type Strategy,
} from "./models.js";
import { fillPrompt, planBlock, strategyBlock } from "./prompt.js";
import { GROWTH_PROMPT_MD } from "./prompt.generated.js";
import { loadModel, saveModel, KEYS, STATE_PREFIX } from "./store.js";
import { normalizeUrl, toDate, utcStamp } from "./utils.js";

export const LLM_SELLER = "https://llm-agent.fretchen.eu"; // POST / — Mistral chat completions, metered per request
export const WEB_SELLER = "https://web-agent.fretchen.eu"; // GET /search?q=…, GET /fetch?url=… — flat $0.005/call
export const MODEL = "mistral-large-latest"; // the only model the llm seller serves

// --- The commit_drafts finding tool -----------------------------------------------------------

/** The finding tool the loop commits drafts with — batched (max 3 per call), validated by
 *  `validateCommit` below. Descriptions stay terse: the serialized tool menu is byte-capped
 *  by the llm seller (MAX_TOOLS_BYTES). */
export const commitDraftsTool: AgentTool = {
  type: "function",
  function: {
    name: "commit_drafts",
    description:
      "Commit finished draft posts — up to 3 per call, in the same message as the research that produced them, never deferred: there is no write-up phase. Drafts ride this tool, never the final answer.",
    parameters: {
      type: "object",
      properties: {
        findings: {
          type: "array",
          maxItems: 3,
          items: {
            type: "object",
            properties: {
              page_url: {
                type: "string",
                description: "The blog page to promote (from the plan) — https on fretchen.eu or www.fretchen.eu.",
              },
              page_title: { type: "string", description: "The page's title (from the plan)." },
              channel: { type: "string", enum: ["mastodon", "bluesky"] },
              language: { type: "string", description: "ISO language code, default en." },
              content: { type: "string", description: "The post text (channel char limit INCLUDING the link)." },
              hashtags: {
                type: "array",
                items: { type: "string" },
                description: "Mastodon only: 2-3 hashtags, each prefixed #.",
              },
              scheduled_at: { type: "string", description: "Planned slot, ISO 8601 — copy from the plan item." },
              quality_score: { type: "number", description: "Optional self-critique score 0-100." },
              quality_issues: {
                type: "array",
                items: { type: "string" },
                description: "Optional self-critique issues.",
              },
            },
            required: ["page_url", "channel", "content"],
          },
        },
      },
      required: ["findings"],
    },
  },
};

/** Normalizes a model-provided hashtag to `#tag`, deduped, order preserved. */
export function normalizeHashtags(hashtags: string[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of hashtags ?? []) {
    let tag = raw.trim();
    if (!tag) {
      continue;
    }
    if (!tag.startsWith("#")) {
      tag = `#${tag}`;
    }
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(tag);
    }
  }
  return out;
}

let draftCounter = 0;

/** Validates one commit_drafts item and stamps it into a full queue Draft (id/created/status/
 *  link are deterministic — never model-supplied). A zod failure throws a FIELD-ORIENTED
 *  message (not the raw zod JSON) — it is fed back to the model, which corrects in one hop
 *  instead of guessing at a truncated error array. */
export function validateCommit(args: unknown, now: Date): Draft {
  let p: ProposedDraft;
  try {
    p = proposedDraftSchema.parse(args);
  } catch (err) {
    if (err instanceof ZodError) {
      const issues = err.issues.map((i) => `${i.path.join(".") || "item"}: ${i.message}`).join("; ");
      throw new Error(
        `commit_drafts item invalid (${issues}). Each item needs: page_url (string), ` +
          'channel ("mastodon"|"bluesky"), content (string); optional: page_title, language, ' +
          "hashtags, scheduled_at (ISO 8601 from the plan item), quality_score, quality_issues.",
        { cause: err },
      );
    }
    throw err;
  }
  const language = p.language ?? "en";
  const id = `draft_${p.channel}_${language}_${utcStamp(now)}_${draftCounter++}`;
  return {
    id,
    created: now.toISOString(),
    channel: p.channel,
    language,
    content: p.content,
    source_blog_post: p.page_title ?? null,
    hashtags: normalizeHashtags(p.hashtags),
    link: `${p.page_url}?utm_source=${p.channel}&utm_campaign=growth-agent`,
    status: "pending_approval",
    scheduled_at: p.scheduled_at ?? null,
    quality_score: p.quality_score ?? null,
    quality_issues: p.quality_issues,
  };
}

// --- The free domain tools ----------------------------------------------------------------------

const READ_ANALYTICS = "read_analytics";
const READ_FORMER_POSTS = "read_former_posts";
const COMMIT_INSIGHTS = "commit_insights";

export const freeTools: AgentTool[] = [
  {
    type: "function",
    function: {
      name: READ_ANALYTICS,
      description: "Social metrics, per-post engagement and trailing-30-day page traffic from the agent's own state.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: READ_FORMER_POSTS,
      description: "The N most recent published posts for one page+channel — do not repeat their hooks or claims.",
      parameters: {
        type: "object",
        properties: {
          page_url: { type: "string" },
          channel: { type: "string", enum: ["mastodon", "bluesky"] },
          n: { type: "number", description: "How many former posts (default 3)." },
        },
        required: ["page_url", "channel"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: COMMIT_INSIGHTS,
      description:
        "Commit the weekly insights — once, when your analysis is settled and before the final answer. Stored immediately.",
      parameters: {
        type: "object",
        properties: {
          growth_opportunities: {
            type: "array",
            items: { type: "string" },
            description: "Exactly 5 plain-text sentences, no markdown or bullet symbols.",
          },
          best_pages_for_social: {
            type: "array",
            maxItems: 5,
            items: {
              type: "object",
              properties: {
                url: { type: "string", description: "The page's full https URL on fretchen.eu or www.fretchen.eu." },
                title: { type: "string" },
                reason: { type: "string" },
                selection_type: { type: "string", enum: ["proven", "exploratory"] },
              },
              required: ["url", "title", "reason"],
            },
          },
        },
        required: ["growth_opportunities"],
      },
    },
  },
];

const PAID_TOOL_NAMES = new Set(["search_web", "fetch_url"]);
const FREE_TOOL_NAMES = new Set(freeTools.map((t) => t.function.name));

// --- Persistent memory (the agent kit's memory module — the one memory implementation) --------

/** The growth loop's memory payload: the weekly LLM insights, WAL-committed per commit. */
export interface GrowthMemory {
  growth_opportunities: string[];
  best_pages_for_social: PageForSocial[];
  last_analysis: string | null;
}

/** The memory doc key: `growth-agent/weekly/memory.json` — private like all agent state. */
export const GROWTH_MEMORY_KEY = memoryKey(STATE_PREFIX, "weekly");

/** Merge one commit_insights update: validated by the commit schema (min(1) opportunities —
 *  an empty commit can never clobber the previous week), newest wins, last_analysis stamped. */
function mergeGrowthMemory(update: unknown, now: Date): GrowthMemory {
  const parsed = insightsCommitSchema.parse(update);
  return {
    growth_opportunities: parsed.growth_opportunities,
    best_pages_for_social: parsed.best_pages_for_social ?? [],
    last_analysis: now.toISOString(),
  };
}

function formerPostsContext(queue: { published?: Draft[] }, pageUrl: string, channel: string, n = 3): string {
  const canonical = normalizeUrl(pageUrl);
  const matches = (queue.published ?? [])
    .filter((d) => d.channel === channel && normalizeUrl(d.link ?? "") === canonical)
    .sort((a, b) => toDate(b.published_at ?? b.created).getTime() - toDate(a.published_at ?? a.created).getTime());
  if (matches.length === 0) {
    return "";
  }
  const lines = [`Former posts for this page on ${channel} (newest first):`];
  for (const [i, d] of matches.slice(0, n).entries()) {
    const ts = toDate(d.published_at ?? d.created)
      .toISOString()
      .slice(0, 10);
    const preview = d.content.slice(0, 140) + (d.content.length > 140 ? "…" : "");
    lines.push(`${i + 1}. [${ts}] ${preview}`);
  }
  return lines.join("\n");
}

/** Executes one free domain tool against the agent's state. */
export async function execFreeTool(
  call: ToolCall,
  stateStore: KeyValueStore,
  memoryCommit?: (update: unknown) => Promise<MemoryDoc<GrowthMemory>>,
): Promise<string> {
  const args = JSON.parse(call.function.arguments || "{}") as {
    page_url?: string;
    channel?: string;
    n?: number;
  };
  switch (call.function.name) {
    case READ_ANALYTICS: {
      const insights = await loadModel(stateStore, KEYS.insights, insightsSchema, { social_metrics: {} });
      const performance = await loadModel(stateStore, KEYS.performance, performanceSchema, { posts: [] });
      const topTraffic = Object.entries(performance.page_traffic ?? {})
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20);
      const topPosts = (performance.posts ?? [])
        .slice()
        .sort((a, b) => (b.favourites ?? 0) + (b.reblogs ?? 0) - ((a.favourites ?? 0) + (a.reblogs ?? 0)))
        .slice(0, 10)
        .map((p) => ({
          id: p.id,
          channel: p.channel,
          favourites: p.favourites ?? 0,
          reblogs: p.reblogs ?? 0,
          replies: p.replies ?? 0,
        }));
      return JSON.stringify({
        social_metrics: insights.social_metrics ?? {},
        growth_opportunities: insights.growth_opportunities ?? [],
        last_analysis: insights.last_analysis ?? null,
        top_pages_by_traffic_30d: topTraffic,
        top_posts_by_engagement: topPosts,
      });
    }
    case READ_FORMER_POSTS: {
      if (!args.page_url || !args.channel) {
        return JSON.stringify({ error: "page_url and channel are required" });
      }
      const queue = await loadModel(stateStore, KEYS.queue, contentQueueSchema, emptyQueue());
      const ctx = formerPostsContext(queue, args.page_url, args.channel, args.n ?? 3);
      return JSON.stringify({ former_posts: ctx || "(none yet)" });
    }
    case COMMIT_INSIGHTS: {
      // The weekly insights commit — WAL via the agent kit's memory module (the one memory
      // implementation): written the moment the model commits, so a floored final answer
      // cannot clobber last week's insights. The commit schema's min(1) rejects an empty
      // commit. insights.json stays as the byte-compatible projection for the growthapi and
      // the /growth UI; social_metrics stay with the ingest and are preserved.
      if (!memoryCommit) {
        return JSON.stringify({ status: "invalid", reason: "commit_insights: memory is not wired" });
      }
      try {
        const update = JSON.parse(call.function.arguments || "{}") as unknown;
        const doc = await memoryCommit(update);
        const insights = await loadModel(stateStore, KEYS.insights, insightsSchema, { social_metrics: {} });
        insights.social_metrics = insights.social_metrics ?? {};
        insights.growth_opportunities = doc.data.growth_opportunities;
        insights.best_pages_for_social = doc.data.best_pages_for_social;
        insights.last_analysis = doc.data.last_analysis;
        await saveModel(stateStore, KEYS.insights, insights);
        return JSON.stringify({ status: "ok", recorded: doc.data.growth_opportunities.length });
      } catch (err) {
        if (err instanceof ZodError) {
          const issues = err.issues.map((i) => `${i.path.join(".") || "insights"}: ${i.message}`).join("; ");
          return JSON.stringify({
            status: "invalid",
            reason:
              `commit_insights: ${issues}. Expected: growth_opportunities (array of plain-text ` +
              "sentences, at least 1) and best_pages_for_social (up to 5 items: url, title, " +
              'reason, selection_type "proven"|"exploratory").',
          });
        }
        throw err;
      }
    }
    default:
      return JSON.stringify({ error: `unknown free tool ${call.function.name}` });
  }
}

// --- The loop wiring ----------------------------------------------------------------------------

export interface GrowthLoopOpts {
  stateStore: KeyValueStore;
  /** Required unless a buyer is injected (tests, dev). */
  privateKey?: string;
  buyer?: Buyer;
  rootStore: KeyValueStore;
  plan: ContentPlan;
  strategy: Strategy;
  now?: Date;
}

export interface GrowthLoopResult {
  answer: GrowthAnswer;
  drafts: Draft[];
  status: "complete" | "incomplete";
  stoppedAt: string;
  spend: number;
  token: string;
  paidCalls: number;
  notes: unknown[];
}

/** Runs the Monday loop. Writes insights.json + llm_analysis.json from the final answer;
 *  every committed draft is WAL-persisted to content_queue.json per commit (onFinding). */
export async function runGrowthLoop(opts: GrowthLoopOpts): Promise<GrowthLoopResult> {
  const now = opts.now ?? new Date();
  const today = now.toISOString().slice(0, 10);
  const stateStore = opts.stateStore;
  if (!opts.buyer && !opts.privateKey) {
    throw new Error("runGrowthLoop needs a privateKey or an injected buyer");
  }
  const buyer = opts.buyer ?? (await createBuyer({ privateKey: opts.privateKey!, store: opts.rootStore }));
  const ledger = new SpendLedger(buyer.storage, buyer.token, SPEND_CAP);

  // The sellers' client behavior — the 402 self-healing paid fetch (channel_busy backoff,
  // one-time stale-record reset) and the metered chat hop (one free 5xx retry, actionable
  // 402 messages) — lives in the agent kit, shared with the digests
  // (@fretchen/agent-kit/src/sellers.ts; its sellers.test.ts pins the texts).
  const fetchWithPayment = wrapSellerFetch(buyer);
  const chat = makeLlmChat({ sellerUrl: LLM_SELLER, model: MODEL, fetchWithPayment, ledger });
  const webExec = makeWebExec({ fetchWithPayment, sellerUrl: WEB_SELLER, ledger });

  // The one memory implementation: the kit's memory module, under the growth state prefix.
  const memory = createMemoryTool<GrowthMemory>({
    store: stateStore,
    key: GROWTH_MEMORY_KEY,
    entity: "growth:weekly",
    now: () => now.toISOString(),
    merge: (_prev, update) => mergeGrowthMemory(update, now),
    name: COMMIT_INSIGHTS,
    description:
      "Commit the weekly insights — once, when your analysis is settled and before the final answer. Stored immediately.",
  });

  const execTool = async (call: ToolCall): Promise<string> => {
    if (FREE_TOOL_NAMES.has(call.function.name)) {
      return execFreeTool(call, stateStore, memory.commit);
    }
    return webExec(call);
  };

  // WAL: every accepted commit is appended to content_queue.json by a FRESH read-modify-write
  // (never from a cached queue — the growthapi approval flow writes the same object).
  const onFinding = async (draft: Draft): Promise<void> => {
    const queue = await loadModel(stateStore, KEYS.queue, contentQueueSchema, emptyQueue());
    queue.drafts = queue.drafts ?? [];
    if (!queue.drafts.some((d) => d.id === draft.id)) {
      queue.drafts.push(draft);
      await saveModel(stateStore, KEYS.queue, queue);
    }
  };

  const systemPrompt = fillPrompt(GROWTH_PROMPT_MD, today, strategyBlock(opts.strategy), planBlock(opts.plan));
  const taskMessage =
    `Run the weekly growth pass for ${today}: read the analytics, research the planned ` +
    "pages (fetch the article content), commit one draft per plan item with commit_drafts, and " +
    "commit the weekly insights with commit_insights. Then answer with the final JSON: " +
    '{"narrative": "..."} — the narrative only; drafts and insights never ride the final answer.';

  console.log(`growth loop ${now.toISOString()} | buyer ${buyer.address} | ${buyer.token.symbol}`);
  const run = await runAgent<Draft>({
    chat,
    execTool,
    isPaidTool: (tc) => PAID_TOOL_NAMES.has(tc.function.name),
    spendCapped: () => ledger.spendCapped(),
    taskMessage,
    systemPrompt,
    findingTool: commitDraftsTool,
    validateFindingCall: (args) => validateCommit(args, now),
    onFinding,
    freeTools,
    // growth-voiced wrap-up texts (the kit's defaults are research-digest flavored)
    wrapUpMessage: ({ reason, notes, committed }) =>
      `The weekly budget is over (${reason}). Notes and committed drafts are below. If a planned page ` +
      "has no committed draft yet, commit the most important remaining one or two NOW with commit_drafts " +
      "(up to 3 per call, one call); commit the weekly insights with commit_insights if not done " +
      'yet. When nothing is left to commit, answer with the final JSON: {"narrative": "..."} — the narrative only.\n\n' +
      `Research notes:\n${notes}\n\nAlready committed drafts (do not re-commit):\n${committed}`,
    forcedFinalMessage:
      'Answer NOW with the final JSON object: {"narrative": "..."} — the narrative only; your drafts and insights are already committed.',
    onWrapUpFailure: (err): WrapUpFailure => {
      const detail = String((err as Error).message).slice(0, 200);
      return {
        answer: {
          narrative:
            `The final wrap-up call failed on the seller side (${detail}). Nothing further was charged. ` +
            "Committed drafts and notes are preserved in the run state; re-run on the next Monday.",
        },
        stoppedAt: String((err as Error).message).includes("40 s bound") ? "wrap-up-timeout" : "wrap-up-failed",
      };
    },
    unparseableFloor: (err): FinalAnswer => ({
      narrative:
        `The model's final answer was not valid JSON (${String((err as Error).message).slice(0, 200)}). ` +
        "Nothing further was charged. Committed drafts are preserved; re-run on the next Monday.",
    }),
  });

  const answer = growthAnswerSchema.parse(run.answer);

  // The weekly insights were committed during the loop (commit_insights — WAL, same as the
  // drafts), so a floored final answer cannot clobber them. Nothing else to persist here.

  return {
    answer,
    drafts: run.findings,
    status: run.status,
    stoppedAt: run.stoppedAt,
    spend: ledger.runSpend(),
    token: buyer.token.symbol,
    paidCalls: ledger.paidCalls,
    notes: run.notes,
  };
}
