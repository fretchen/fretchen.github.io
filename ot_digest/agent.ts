/**
 * The digest agent: an English PV-inverter security-digest prompt (the Mistral worker's
 * PV-Sicherheitsalert, translated), run as a client-side tool loop against the paid LLM seller —
 * the same shape as the website assistant (chat-tools): the endpoint forwards `tools` and
 * returns `tool_calls`, it never executes one; the buyer runs the loop and pays per hop.
 *
 * Three loop policies are ported from website/utils/toolLoop.ts because they are what makes a
 * budget-limited run degrade gracefully instead of breaking:
 *
 * - **Compaction** — a paid tool's raw result is replaced by a stub two hops after it arrived;
 *   the model sees the raw text for one hop, takes notes, and only the notes are re-billed.
 * - **Stop & answer** — when the spend cap or the hop budget is exhausted, one final no-tools
 *   hop ("answer now from your notes") instead of throwing. Cap exhaustion produces an
 *   `incomplete` artifact, never a crashed run.
 * - **notes ride along** — `note_findings` (shared/notes) is free and local; its findings live
 *   in the conversation as the call's own arguments.
 *
 * Pure logic: the two paid primitives (`chat`, `execPaid`) are injected, so the whole loop is
 * testable without network or money.
 */
import {
  noteFindingsTool,
  readFindings,
  validateFindings,
  type AgentTool,
  type Finding as NoteFinding,
} from "@fretchen/notes";
import type { DigestFinding, RunStatus, StopReason } from "./store.js";

export const MAX_HOPS = 12; // paid LLM calls per run
export const MAX_TOOL_CALLS = 24; // paid search/fetch calls per run
export const TOOL_RESULT_CHARS = 6000; // truncate each tool result before replaying it to the model
export const WINDOW_DAYS = 14;
/** Keeps the final answer inside the LLM seller's 40 s completion bound (bunny edge: ~59 s). */
export const MAX_FINDINGS = 10;

// --- Seller-facing types (OpenAI shape, as forwarded by bunny_js/src/llm_routes.ts) ----------

export interface ToolCall {
  id: string;
  function: { name: string; arguments: string };
}

export interface AssistantMsg {
  role: "assistant";
  content: string | null;
  tool_calls?: ToolCall[];
}

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

// --- Tool menu -------------------------------------------------------------------------------

export const PAID_TOOLS: AgentTool[] = [
  {
    type: "function",
    function: {
      name: "search_web",
      description:
        "Search the live web (Brave) and get extracted page content, not just links. Use for anything current or external. Always cite the urls you rely on.",
      parameters: {
        type: "object",
        properties: { q: { type: "string", description: "Search query, max 600 chars." } },
        required: ["q"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "fetch_url",
      description: "Read the full text of one https page by url — a search result, or a link the analysis relies on.",
      parameters: {
        type: "object",
        properties: { url: { type: "string", description: "Absolute https url of the page." } },
        required: ["url"],
      },
    },
  },
];
const TOOLS_ALL: AgentTool[] = [...PAID_TOOLS, noteFindingsTool];
// Offered once the paid budget is cut: the free notepad stays so the model can note and answer.
const TOOLS_NOTES_ONLY: AgentTool[] = [noteFindingsTool];

// Compaction, ported from website/utils/toolLoop.ts: a paid tool's raw result is replaced by this
// stub two hops after it arrived — every hop re-sends the whole conversation as input tokens.
const COMPACTED_RESULT = JSON.stringify({
  status: "ok",
  compacted: true,
  hint: "Raw text dropped to save space; rely on your notes, or fetch again if you need it.",
});

// --- Prompt ---------------------------------------------------------------------------------

/** The digest prompt: the worker's PV-Sicherheitsalert in English, plus note-taking discipline,
 *  the deep-link citation rule, and a strict-JSON final-answer contract. */
export const digestPrompt = (today: string): string =>
  `You are a security researcher focused on the IT security of networked PV inverters.

Produce the bi-weekly PV inverter security digest for the last ${WINDOW_DAYS} days (as of today ${today}). Research on the web with the tools search_web and fetch_url:
(1) New CVEs and official security advisories for solar inverters, photovoltaic systems, battery storage and associated cloud/monitoring platforms. Keywords: inverter, solar, photovoltaic, PV, solar cloud, data logger, MQTT. Vendors: Sungrow, SMA, Huawei, Growatt, Deye, APsystems, Hoymiles, Fronius, GoodWe, Ginlong Solis, Solarman. Sources: NVD (nvd.nist.gov), CISA ICS Advisories (Energy Sector), the CISA KEV catalog, BSI/CERT-Bund, vendor PSIRTs.
(2) New research reports on inverter IT security published in the last ${WINDOW_DAYS} days — especially Forescout Research - Vedere Labs, Bitdefender Labs, and Jakkaru. Find the actual report pages by searching; do not assume a section or index URL for any source.
Only include publications from the last ${WINDOW_DAYS} days.

Note what you learn with the note_findings tool while researching — in the same step as your next search or page fetch, never alone. Raw search and page results disappear from the context one step later; only your notes remain and are the basis of the answer.

Citation rule: every finding's url must be the permalink of the exact entry — the specific CVE record, advisory, PSIRT notice, or research report page. A listing or index page is not a valid source. Before a finding goes into the final JSON, verify it with fetch_url: confirm the permalink and the publication date. If you cannot pin the exact entry, drop the finding.

Answer EXCLUSIVELY with a JSON object (no markdown, no code fences), in English:
{
  "narrative": "2-4 sentences: what happened in these ${WINDOW_DAYS} days (or: no new findings — then list the sources checked)",
  "findings": [
    {
      "title": "string",
      "source": "string (the source, e.g. NVD / CISA / Forescout Vedere Labs)",
      "url": "string (permalink of the exact entry)",
      "date": "YYYY-MM-DD",
      "weakness": "identity | ota | cloud | local | exposure | unknown",
      "fleetScenario": "true | false | \\"unclear\\" — whether a coordinated fleet/blackout scenario is conceivable",
      "summary": "2-3 sentence assessment",
      "impact": "one plain sentence, no jargon — what an attacker could do and who it affects (e.g. 'anyone on the internet can log into the logger and run commands on it'). Optional; omit when the summary already says it plainly."
    }
  ]
}
Weakness classes: identity = identity/authentication, ota = update/firmware path, cloud = cloud platform/rights management, local = local interfaces, exposure = internet exposure. Cite every finding with its url. At most ${MAX_FINDINGS} findings — the most important first; that keeps the final answer short enough for the LLM seller's 40-second limit.`;

// --- Final answer ----------------------------------------------------------------------------

export interface DigestResult {
  narrative: string;
  findings: DigestFinding[];
}

export interface RunResult {
  digest: DigestResult;
  status: RunStatus;
  stoppedAt: StopReason;
  notes: NoteFinding[];
}

/** Parses the model's final answer — strict JSON, fences tolerated defensively. */
export function parseFinal(content: unknown): DigestResult {
  const raw = typeof content === "string" ? content : "";
  const cleaned = raw
    .replace(/^```(?:json)?/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  return JSON.parse(cleaned) as DigestResult;
}

// --- Listing-URL gate ------------------------------------------------------------------------

/**
 * Free, client-side: a finding citing one of these index pages could not be pinned to its exact
 * entry — the artifact marks it (`urlIsListing`) rather than trusting or dropping it silently.
 * Normalized: no trailing slash, lowercase.
 */
const LISTING_URLS = new Set([
  "https://www.forescout.com/blog",
  "https://www.forescout.com/research-labs",
  "https://www.bitdefender.com/blog/labs",
  "https://jakkaru.de/de/insights",
  "https://www.cisa.gov/news-events/ics-advisories",
  "https://www.cisa.gov/known-exploited-vulnerabilities-catalog",
  "https://www.bsi.bund.de",
]);

export function isListingUrl(url: string): boolean {
  return LISTING_URLS.has(url.replace(/\/+$/, "").toLowerCase());
}

/** Marks every finding citing a listing page. Returns how many were marked. */
export function markListingUrls(findings: DigestFinding[]): number {
  let marked = 0;
  for (const f of findings) {
    if (isListingUrl(f.url)) {
      f.urlIsListing = true;
      marked++;
    }
  }
  return marked;
}

// --- The loop ---------------------------------------------------------------------------------

export interface AgentDeps {
  /** One metered LLM hop over the current conversation. Throws on hard seller errors. */
  chat: (messages: ChatMessage[], tools: AgentTool[] | undefined) => Promise<AssistantMsg>;
  /** Executes a paid search/fetch call and returns its (truncated) result content. Records spend. */
  execPaid: (call: ToolCall) => Promise<string>;
  /** Whether the per-run spend cap is reached — read before every paid call. */
  spendCapped: () => boolean;
  today: string;
}

interface PaidResultRef {
  message: ChatMessage;
  hop: number;
}

/**
 * Stop & answer: one final no-tools hop, so an exhausted budget ends in an answer, not an error.
 * Deliberately allowed past the spend cap — overshoot bounded by one metered call. The raw paid
 * results are all compacted first (the model answers from its notes, and the smaller input is
 * faster and cheaper); the output is bounded by the prompt's MAX_FINDINGS. If the wrap-up hop
 * still fails on the twin's 40 s bound, the caller's floor keeps the notes instead of crashing.
 */
async function wrapUp(
  deps: AgentDeps,
  messages: ChatMessage[],
  paidResults: PaidResultRef[],
  reason: "spend-cap" | "max-hops",
): Promise<{ digest: DigestResult; stoppedAt: StopReason }> {
  for (const r of paidResults) {
    r.message.content = COMPACTED_RESULT;
  }
  messages.push({
    role: "user",
    content: `Research budget exhausted (${reason}). Answer NOW with the JSON object — use your noted findings (note_findings); drop anything unverified. At most ${MAX_FINDINGS} findings.`,
  });
  try {
    const msg = await deps.chat(messages, undefined);
    return { digest: parseFinal(msg.content), stoppedAt: reason };
  } catch (err) {
    if (String((err as Error).message).includes("40 s bound")) {
      return { digest: WRAP_UP_TIMEOUT_FLOOR, stoppedAt: "wrap-up-timeout" };
    }
    if (err instanceof SyntaxError) {
      // A paid-for wrap-up that answers in prose must not crash the run — floor it like a
      // wrap-up timeout: notes kept, nothing further charged.
      return { digest: unparseableFloor(err), stoppedAt: "unparseable-answer" };
    }
    throw err;
  }
}

/** Floor for a wrap-up that still hits the twin's 40 s bound twice (nothing charged): keep the
 *  notes and the stop reason instead of crashing the run. */
export const WRAP_UP_TIMEOUT_FLOOR: DigestResult = {
  narrative:
    "The final answer exceeded the LLM seller's 40-second limit twice (nothing was charged). " +
    "The research notes are preserved in this run artifact; re-run the digest.",
  findings: [],
};

/** Floor for a final answer that is not valid JSON (nothing further charged): same contract —
 *  the run ends in an artifact with the notes, instead of crashing and losing them. */
function unparseableFloor(err: unknown): DigestResult {
  const detail = String((err as Error).message).slice(0, 200);
  return {
    narrative:
      `The model's final answer was not valid JSON (${detail}). Nothing further was charged. ` +
      "The research notes are preserved in this run artifact; re-run the digest.",
    findings: [],
  };
}

export async function runAgent(deps: AgentDeps): Promise<RunResult> {
  const maxHops = MAX_HOPS;
  const messages: ChatMessage[] = [
    { role: "system", content: digestPrompt(deps.today) },
    {
      role: "user",
      content: `Produce the digest for the last ${WINDOW_DAYS} days, as of today ${deps.today}. Use search_web and fetch_url for the research.`,
    },
  ];
  const notes: NoteFinding[] = [];
  const paidResults: PaidResultRef[] = []; // compaction targets
  let toolCallsUsed = 0;

  for (let hop = 1; hop <= maxHops; hop++) {
    // Compaction: raw paid results survive one full hop, then drop (website/utils/toolLoop.ts).
    for (const r of paidResults) {
      if (hop - r.hop >= 2) {
        r.message.content = COMPACTED_RESULT;
      }
    }
    if (deps.spendCapped()) {
      const w = await wrapUp(deps, messages, paidResults, "spend-cap");
      return { digest: w.digest, status: "incomplete", stoppedAt: w.stoppedAt, notes };
    }
    // The paid tools come off the menu once their budget is cut; the notepad stays.
    const cutOff = toolCallsUsed >= MAX_TOOL_CALLS;
    const msg = await deps.chat(messages, cutOff ? TOOLS_NOTES_ONLY : TOOLS_ALL);
    messages.push(msg);
    const toolCalls = msg.tool_calls ?? [];
    if (toolCalls.length === 0) {
      let digest: DigestResult;
      try {
        digest = parseFinal(msg.content);
      } catch (err) {
        // Prose instead of the contracted JSON: floor the run (notes kept), do not crash.
        if (!(err instanceof SyntaxError)) {
          throw err;
        }
        return { digest: unparseableFloor(err), status: "incomplete", stoppedAt: "unparseable-answer", notes };
      }
      return {
        digest,
        status: cutOff ? "incomplete" : "complete",
        stoppedAt: cutOff ? "tool-cap" : "done",
        notes,
      };
    }
    for (const tc of toolCalls) {
      if (tc.function.name === "note_findings") {
        // free and local — the findings live in the conversation as this call's own arguments
        const args = JSON.parse(tc.function.arguments) as Record<string, unknown>;
        const result = validateFindings(args);
        if (result.status === "ok") {
          notes.push(...readFindings(args));
        }
        messages.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify(result) });
        continue;
      }
      // Over budget: answered, not an error (assistant pattern — a call the model makes anyway is
      // not run, and not paid).
      let content: string;
      if (toolCallsUsed >= MAX_TOOL_CALLS || deps.spendCapped()) {
        content = JSON.stringify({ status: "off", hint: "paid-tool budget exhausted" });
      } else {
        toolCallsUsed++;
        content = await deps.execPaid(tc);
      }
      const message: ChatMessage = { role: "tool", tool_call_id: tc.id, content };
      messages.push(message);
      paidResults.push({ message, hop });
    }
  }
  const w = await wrapUp(deps, messages, paidResults, "max-hops");
  return { digest: w.digest, status: "incomplete", stoppedAt: w.stoppedAt, notes };
}
