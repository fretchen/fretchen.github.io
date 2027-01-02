/**
 * The paid web tools every backend agent offers the model: `search_web` and `fetch_url`,
 * served by the repo's web seller (`web-agent.fretchen.eu` — an x402 resource server; the
 * agent is the client/buyer and pays per call through its batch-settlement channel; the
 * facilitator only verifies/settles for the seller and is never contacted by the buyer).
 *
 * `makeWebExec` builds the loop's `execTool` for them: it calls the seller, records the
 * charge in the spend ledger, and truncates the result before replaying it to the model —
 * tool results are input tokens on every later hop, and the LLM seller caps the messages
 * array (MAX_MESSAGES_BYTES) and the tools array (MAX_TOOLS_BYTES).
 */
import type { AgentTool } from "@fretchen/notes";
import type { PaidFetch } from "./buyer.js";
import type { ToolCall } from "./loop.js";

export const TOOL_RESULT_CHARS = 6000; // truncate each tool result before replaying it to the model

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
export const SEARCH_WEB_TOOL = PAID_TOOLS[0];
/** fetch_url, lifted out of PAID_TOOLS for the wrap-up menu: verification of a noted url is
 *  allowed after research ends; search_web (new discovery) is not. */
export const FETCH_URL_TOOL = PAID_TOOLS[1];

export interface WebExecOpts {
  /** The buyer's `fetch` that retries 402s with a signed payment. */
  fetchWithPayment: PaidFetch;
  /** The web seller's base url, e.g. "https://web-agent.fretchen.eu" (GET /search?q=…, GET /fetch?url=…). */
  sellerUrl: string;
  /** Records each paid call's charge (the per-run spend ledger). */
  ledger?: { record: (kind: string, res: Response) => void };
  /** Result truncation length — default TOOL_RESULT_CHARS. */
  toolResultChars?: number;
}

/**
 * Builds the loop's `execTool` for the paid web tools against one seller: `${sellerUrl}/search?q=`
 * and `${sellerUrl}/fetch?url=`, truncated to `toolResultChars`, with the spend recorded per
 * call. A malformed call answers as a tool result — never a crash.
 */
export function makeWebExec(opts: WebExecOpts): (call: ToolCall) => Promise<string> {
  const maxChars = opts.toolResultChars ?? TOOL_RESULT_CHARS;
  return async (tc: ToolCall): Promise<string> => {
    // A malformed call must answer as a tool result, never crash the run with no artifact.
    let args: { q?: string; url?: string };
    try {
      args = JSON.parse(tc.function.arguments) as { q?: string; url?: string };
    } catch (err) {
      return JSON.stringify({ error: `malformed arguments: ${String((err as Error).message).slice(0, 120)}` });
    }
    let res: Response;
    let kind: string;
    if (tc.function.name === "search_web") {
      kind = `search_web "${(args.q ?? "").slice(0, 60)}"`;
      res = await opts.fetchWithPayment(`${opts.sellerUrl}/search?q=${encodeURIComponent(args.q ?? "")}`);
    } else if (tc.function.name === "fetch_url") {
      kind = `fetch_url ${(args.url ?? "").slice(0, 80)}`;
      res = await opts.fetchWithPayment(`${opts.sellerUrl}/fetch?url=${encodeURIComponent(args.url ?? "")}`);
    } else {
      return JSON.stringify({ error: `unknown tool ${tc.function.name}` });
    }
    // Only a landed answer charged anything — a failed 402/5xx settles nothing and must
    // not touch the ledger (see sellers.ts for the cross-run attribution trap).
    if (res.ok) {
      opts.ledger?.record(kind, res);
    }
    if (!res.ok) {
      return JSON.stringify({ error: `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}` });
    }
    const body: unknown = await res.json();
    return (JSON.stringify(body) ?? "").slice(0, maxChars);
  };
}
