/**
 * The Monday LLM loop — the growth agent's only paid part. Runs the agent kit's generic
 * `runAgent` against the repo's llm seller (llm-agent.fretchen.eu, mistral-large-latest,
 * tools forwarded, never executed server-side) with the web seller's search_web/fetch_url
 * as paid tools and free local domain tools (read_analytics, read_queue, read_registry,
 * read_former_posts) beside the notepad.
 *
 * Results commit through the `commit_drafts` finding tool (batched, zod-validated) with a
 * write-ahead `onFinding`: every accepted draft is appended to content_queue.json by a
 * fresh read-modify-write, so a hard kill never loses committed drafts and the agent never
 * holds a stale queue across the growthapi approval writer. The final answer carries the
 * weekly insights ({ narrative, growth_opportunities, best_pages_for_social }) for
 * insights.json / llm_analysis.json — drafts never ride the final answer.
 *
 * Pure logic at the edges: `chat`/`execTool`/the buyer are injectable, so the loop is
 * testable without network or money.
 */
import type { AgentTool } from "@fretchen/notes";
import {
  makeWebExec,
  runAgent,
  type AssistantMsg,
  type ChatMessage,
  type FinalAnswer,
  type KeyValueStore,
  type ToolCall,
  type WrapUpFailure,
} from "@fretchen/agent-kit";
import { createBuyer, SpendLedger, SPEND_CAP, type Buyer, type PaidFetch } from "./buyer.js";
import {
  contentQueueSchema,
  growthAnswerSchema,
  insightsSchema,
  llmAnalysisSchema,
  performanceSchema,
  proposedDraftSchema,
  registryCleanSchemaForTool,
  type ContentPlan,
  type Draft,
  type GrowthAnswer,
  type Strategy,
} from "./models.js";
import { fillPrompt, planBlock, strategyBlock } from "./prompt.js";
import { GROWTH_PROMPT_MD } from "./prompt.generated.js";
import { loadModel, saveModel, KEYS } from "./store.js";
import { normalizeUrl, toDate, utcStamp } from "./utils.js";

export const LLM_SELLER = "https://llm-agent.fretchen.eu"; // POST / — Mistral chat completions, metered per request
export const WEB_SELLER = "https://web-agent.fretchen.eu"; // GET /search?q=…, GET /fetch?url=… — flat $0.005/call
export const MODEL = "mistral-large-latest"; // the only model the llm seller serves

/** Backoff between channel-busy retries: a seller-side claim holds the lock for seconds. */
const CHANNEL_BUSY_WAITS_MS = [2000, 4000, 8000];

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
              page_url: { type: "string", description: "The blog page to promote (from the plan)." },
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
 *  link are deterministic — never model-supplied). */
export function validateCommit(args: unknown, now: Date): Draft {
  const p = proposedDraftSchema.parse(args);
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
const READ_QUEUE = "read_queue";
const READ_REGISTRY = "read_registry";
const READ_FORMER_POSTS = "read_former_posts";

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
      name: READ_QUEUE,
      description: "The content queue: counts per status and the upcoming scheduled posts.",
      parameters: { type: "object", properties: {} },
    },
  },
  {
    type: "function",
    function: {
      name: READ_REGISTRY,
      description: "All promotable page URLs from the sitemap registry (capped).",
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
];

const PAID_TOOL_NAMES = new Set(["search_web", "fetch_url"]);
const FREE_TOOL_NAMES = new Set(freeTools.map((t) => t.function.name));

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
export async function execFreeTool(call: ToolCall, stateStore: KeyValueStore): Promise<string> {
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
    case READ_QUEUE: {
      const queue = await loadModel(stateStore, KEYS.queue, contentQueueSchema, {
        drafts: [],
        approved: [],
        published: [],
        rejected: [],
      });
      const upcoming = [...(queue.drafts ?? []), ...(queue.approved ?? [])]
        .filter((d) => d.scheduled_at)
        .sort((a, b) => toDate(a.scheduled_at!).getTime() - toDate(b.scheduled_at!).getTime())
        .slice(0, 10)
        .map((d) => ({ id: d.id, channel: d.channel, status: d.status, scheduled_at: d.scheduled_at, link: d.link }));
      return JSON.stringify({
        counts: {
          drafts: (queue.drafts ?? []).length,
          approved: (queue.approved ?? []).length,
          published: (queue.published ?? []).length,
          rejected: (queue.rejected ?? []).length,
        },
        upcoming,
      });
    }
    case READ_REGISTRY: {
      const raw = await stateStore.get(KEYS.registryClean);
      const data = raw === null ? null : (JSON.parse(raw) as { urls?: unknown });
      const { urls } = registryCleanSchemaForTool.parse(data) as { urls: string[] };
      return JSON.stringify({ count: urls.length, urls: urls.slice(0, 50) });
    }
    case READ_FORMER_POSTS: {
      if (!args.page_url || !args.channel) {
        return JSON.stringify({ error: "page_url and channel are required" });
      }
      const queue = await loadModel(stateStore, KEYS.queue, contentQueueSchema, {
        drafts: [],
        approved: [],
        published: [],
        rejected: [],
      });
      const ctx = formerPostsContext(queue, args.page_url, args.channel, args.n ?? 3);
      return JSON.stringify({ former_posts: ctx || "(none yet)" });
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

/** One paid chat hop, with the digest-proven retry/recovery semantics: one free retry on
 *  any 5xx (a failed llm hop settles nothing), channel_busy backoff, and a one-time channel
 *  reset on a stale cumulative_exceeds_balance record. `tools === undefined` omits the key
 *  entirely — `tools: []` is NOT "no tools". */
function makeChat(fetchWithPayment: PaidFetch, ledger: SpendLedger) {
  return async (messages: ChatMessage[], tools: AgentTool[] | undefined): Promise<AssistantMsg> => {
    for (let attempt = 1; ; attempt++) {
      const body = tools ? { model: MODEL, messages, tools } : { model: MODEL, messages };
      const res = await fetchWithPayment(LLM_SELLER, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      ledger.record("llm hop", res);
      if (!res.ok) {
        const text = (await res.text()).slice(0, 400);
        if (res.status >= 500 && attempt < 2) {
          console.log(
            `llm hop failed with HTTP ${res.status} (settled nothing, free) — retrying once: ${text.slice(0, 120)}`,
          );
          continue;
        }
        if (res.status === 402 && text.includes("cumulative_exceeds_balance")) {
          throw new Error(
            `llm seller 402 cumulative_exceeds_balance: fund the buyer wallet (>= 0.50 EURe — or USDC — on Base) or reset the channel records. ${text.slice(0, 120)}`,
          );
        }
        throw new Error(`llm seller HTTP ${res.status}: ${text}`);
      }
      const parsed = (await res.json()) as { choices?: { message?: AssistantMsg }[] };
      const msg = parsed?.choices?.[0]?.message;
      if (!msg) {
        throw new Error("no choices[0].message in llm response: " + JSON.stringify(parsed).slice(0, 300));
      }
      return msg;
    }
  };
}

/** Runs the Monday loop. Writes insights.json + llm_analysis.json from the final answer and
 *  WAL-persists every committed draft to content_queue.json (via onFinding + a final
 *  idempotent pass). */
export async function runGrowthLoop(opts: GrowthLoopOpts): Promise<GrowthLoopResult> {
  const now = opts.now ?? new Date();
  const today = now.toISOString().slice(0, 10);
  const stateStore = opts.stateStore;
  if (!opts.buyer && !opts.privateKey) {
    throw new Error("runGrowthLoop needs a privateKey or an injected buyer");
  }
  const buyer = opts.buyer ?? (await createBuyer({ privateKey: opts.privateKey!, store: opts.rootStore }));
  const ledger = new SpendLedger(buyer.storage, buyer.token, SPEND_CAP);

  // Self-healing channel recovery (same as the digests): a stale over-claiming channel record
  // is reset once and retried; channel_busy waits out a seller-side claim lock.
  let channelResetDone = false;
  const fetchWithPayment: PaidFetch = async (input, init) => {
    for (let busy = 0; ;) {
      const res = await buyer.fetchWithPayment(input, init);
      const body402 = res.status === 402 ? await res.clone().text() : "";
      if (body402.includes("channel_busy") && busy < CHANNEL_BUSY_WAITS_MS.length) {
        const waitMs = CHANNEL_BUSY_WAITS_MS[busy];
        busy++;
        console.log(
          `402 channel_busy (nothing settled) — retrying in ${waitMs}ms (${busy}/${CHANNEL_BUSY_WAITS_MS.length})`,
        );
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }
      if (body402.includes("cumulative_exceeds_balance") && !channelResetDone) {
        channelResetDone = true;
        console.warn("402 cumulative_exceeds_balance: resetting channel records, retrying once");
        await buyer.storage.reset();
        await buyer.storage.hydrate();
        continue;
      }
      return res;
    }
  };

  const chat = makeChat(fetchWithPayment, ledger);
  const webExec = makeWebExec({ fetchWithPayment, sellerUrl: WEB_SELLER, ledger });

  const execTool = async (call: ToolCall): Promise<string> => {
    if (FREE_TOOL_NAMES.has(call.function.name)) {
      return execFreeTool(call, stateStore);
    }
    return webExec(call);
  };

  // WAL: every accepted commit is appended to content_queue.json by a FRESH read-modify-write
  // (never from a cached queue — the growthapi approval flow writes the same object).
  const onFinding = async (draft: Draft): Promise<void> => {
    const queue = await loadModel(stateStore, KEYS.queue, contentQueueSchema, {
      drafts: [],
      approved: [],
      published: [],
      rejected: [],
    });
    queue.drafts = queue.drafts ?? [];
    if (!queue.drafts.some((d) => d.id === draft.id)) {
      queue.drafts.push(draft);
      await saveModel(stateStore, KEYS.queue, queue);
    }
  };

  const systemPrompt = fillPrompt(GROWTH_PROMPT_MD, today, strategyBlock(opts.strategy), planBlock(opts.plan));
  const taskMessage =
    `Run the weekly growth pass for ${today}: read the analytics and queue, research the planned ` +
    "pages (fetch the article content), and commit one draft per plan item with commit_drafts. " +
    "Then answer with the final JSON (narrative, growth_opportunities, best_pages_for_social).";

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
      "(up to 3 per call, one call). When nothing is left to commit, answer with the final JSON: " +
      '{"narrative": "...", "growth_opportunities": [...], "best_pages_for_social": [...]} — drafts never ride the final answer.\n\n' +
      `Research notes:\n${notes}\n\nAlready committed drafts (do not re-commit):\n${committed}`,
    forcedFinalMessage:
      'Answer NOW with the final JSON object: {"narrative": "...", "growth_opportunities": [...], "best_pages_for_social": [...]} — your drafts are already committed.',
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

  // Final idempotent pass: every committed draft is in the queue (WAL did it; this dedupes
  // by id and covers a failed WAL write).
  const queue = await loadModel(stateStore, KEYS.queue, contentQueueSchema, {
    drafts: [],
    approved: [],
    published: [],
    rejected: [],
  });
  queue.drafts = queue.drafts ?? [];
  for (const draft of run.findings) {
    if (!queue.drafts.some((d) => d.id === draft.id)) {
      queue.drafts.push(draft);
    }
  }
  await saveModel(stateStore, KEYS.queue, queue);

  // Insights from the final answer — social_metrics are preserved (ingest owns them).
  const insights = await loadModel(stateStore, KEYS.insights, insightsSchema, { social_metrics: {} });
  insights.growth_opportunities = answer.growth_opportunities ?? [];
  insights.best_pages_for_social = answer.best_pages_for_social ?? [];
  insights.last_analysis = now.toISOString();
  await saveModel(stateStore, KEYS.insights, insights);
  const analysis = llmAnalysisSchema.parse({
    best_pages_for_social: answer.best_pages_for_social ?? [],
    growth_opportunities: answer.growth_opportunities ?? [],
  });
  await saveModel(stateStore, KEYS.llmAnalysis, analysis);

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
