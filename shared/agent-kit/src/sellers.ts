/**
 * The repo sellers' client behavior, shared by every backend buyer (ot_digest, growth-agent):
 * the paid llm chat hop and the 402 recovery wrapper around the buyer's paid fetch. Extracted
 * verbatim from ot_digest/digest.ts — this is SELLER behavior (llm-agent.fretchen.eu's contract:
 * metered per request, 5xx settles nothing, the twin's 40 s bound, batch-settlement channel
 * lock semantics), not agent behavior, so it lives here once instead of once per buyer.
 *
 * - `wrapSellerFetch(buyer)` — the buyer's `fetchWithPayment` plus the two self-healing 402
 *   cases: `channel_busy` (a seller-side claim holds the lock for a few seconds — a rejected
 *   402 settles nothing, so backoff-retries are free) and `cumulative_exceeds_balance` (the
 *   persisted channel record over-claims escrow: seller-side sweeps claim vouchers and refund
 *   the leftover on-chain, invisible to the client — reset the records once and let the SDK
 *   re-deposit; the corrective-402 flow re-syncs the true cumulative), plus
 *   `cumulative_amount_mismatch` (the in-memory context lagged the shared record — e.g. two
 *   buyers on one channel: re-read the authoritative store once, retry once; never a reset,
 *   the record itself is healthy).
 * - `makeLlmChat(opts)` — one metered chat hop, retried once on any 5xx (a failed llm hop
 *   settles nothing — settlement happens only after a completed answer), with the seller's
 *   402 errors mapped to actionable messages. `tools === undefined` omits the key entirely —
 *   `tools: []` is NOT "no tools".
 */
import type { AgentTool } from "@fretchen/notes";
import type { Buyer, PaidFetch } from "./buyer.js";
import type { AssistantMsg, ChatMessage } from "./loop.js";

/** Backoff between channel-busy retries: a seller-side claim holds the lock for seconds. */
export const CHANNEL_BUSY_WAITS_MS = [2000, 4000, 8000] as const;

/** The buyer's paid fetch with the sellers' 402 self-healing: channel_busy backoff, a
 *  one-time channel-record reset on a stale cumulative_exceeds_balance, and a one-time
 *  context resync on a cumulative_amount_mismatch (another buyer advanced the shared
 *  channel record; re-reading the store adopts the authoritative watermark). */
export function wrapSellerFetch(buyer: Buyer): PaidFetch {
  let channelResetDone = false;
  let mismatchResyncDone = false;
  return async (input, init) => {
    for (let busy = 0; ;) {
      const res = await buyer.fetchWithPayment(input, init);
      const body402 = res.status === 402 ? await res.clone().text() : "";
      if (body402.includes("channel_busy") && busy < CHANNEL_BUSY_WAITS_MS.length) {
        const waitMs = CHANNEL_BUSY_WAITS_MS[busy];
        busy++;
        console.log(
          `402 channel_busy (a seller-side claim holds the lock, nothing settled) — retrying in ${waitMs}ms (${busy}/${CHANNEL_BUSY_WAITS_MS.length})`,
        );
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }
      if (body402.includes("cumulative_amount_mismatch") && !mismatchResyncDone) {
        // The 2027-01-01 OT/FI collision: two buyers share one channel, and the second
        // process's in-memory context lagged the record the seller verified. NOT a blind
        // retry and NOT a reset (the record is healthy — the local copy is stale): re-read
        // the authoritative contexts from the store once, then retry once. A mismatch
        // that survives the resync passes through and the run floors.
        mismatchResyncDone = true;
        console.warn(
          "402 cumulative_amount_mismatch: in-memory channel context is stale (another buyer advanced the shared record) — re-reading the authoritative store, retrying once",
        );
        await buyer.storage.hydrate();
        continue;
      }
      if (body402.includes("cumulative_exceeds_balance") && !channelResetDone) {
        channelResetDone = true;
        console.warn(
          "402 cumulative_exceeds_balance: channel record over-claims escrow (seller-side claim/refund invisible locally) — resetting channel records, retrying once",
        );
        await buyer.storage.reset();
        await buyer.storage.hydrate();
        continue;
      }
      return res;
    }
  };
}

export interface LlmChatOpts {
  /** The llm seller's base url, e.g. "https://llm-agent.fretchen.eu" (POST /). */
  sellerUrl: string;
  /** The model id the seller serves, e.g. "mistral-large-latest". */
  model: string;
  /** The buyer's paid fetch (typically `wrapSellerFetch(buyer)`). */
  fetchWithPayment: PaidFetch;
  /** Records each paid call's charge (the per-run spend ledger). */
  ledger: { record: (kind: string, res: Response) => void };
}

/** Builds the loop's `chat`: one metered LLM hop against the seller, retried once on a free
 *  5xx, 402 errors mapped to actionable messages. */
export function makeLlmChat(
  opts: LlmChatOpts,
): (messages: ChatMessage[], tools: AgentTool[] | undefined) => Promise<AssistantMsg> {
  return async (messages, tools): Promise<AssistantMsg> => {
    for (let attempt = 1; ; attempt++) {
      const body = tools ? { model: opts.model, messages, tools } : { model: opts.model, messages };
      let res: Response;
      try {
        res = await opts.fetchWithPayment(opts.sellerUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      } catch (err) {
        // A network-level throw (DNS, TLS, connection reset) never surfaces an HTTP status,
        // so the 5xx retry below cannot catch it — yet it is the same free-failure class:
        // the buyer saw no answer, and the llm seller settles only after a completed answer
        // (a seller that settled anyway shows up as the stale-record 402, reset separately).
        // One retry, like the 5xx path; a throw past it propagates to the run's floor.
        if (attempt < 2) {
          console.log(
            `llm hop failed before any HTTP response (${String((err as Error).message).slice(0, 120)}) — retrying once`,
          );
          continue;
        }
        throw err;
      }
      // Accounting only for answers that actually landed: a failed 402/5xx settled nothing
      // (the seller charges only on a completed answer), and recording it would inflate
      // paidCalls AND, worse, let the fallback delta attribute another process's charges
      // to this run — both digests share one channel record, and that cross-attribution
      // is how the 2027-01-01 OT run reported 0.2997 against its 0.25 cap.
      if (res.ok) {
        opts.ledger.record("llm hop", res);
      }
      if (!res.ok) {
        const text = (await res.text()).slice(0, 400);
        // Any 5xx from the llm seller settles nothing — settlement happens only after a
        // completed answer; the twin's 40 s bound and upstream errors ("Could not reach
        // Mistral: 520") both release the channel lock without charging — so one free retry
        // per hop is safe for all of them, not just the 40 s bound.
        if (res.status >= 500 && attempt < 2) {
          console.log(
            `llm hop failed with HTTP ${res.status} (settled nothing, free) — retrying once: ${text.slice(0, 120)}`,
          );
          continue;
        }
        if (res.status === 402 && text.includes("cumulative_exceeds_balance")) {
          throw new Error(
            `llm seller 402 cumulative_exceeds_balance: the channel record claims escrow the chain does not have — fund the buyer wallet (>= 0.50 EURe — or USDC — on Base) or reset the channel records. ${text.slice(0, 120)}`,
          );
        }
        if (res.status === 402 && text.includes("channel_busy")) {
          throw new Error(
            `llm seller 402 channel_busy persists after ${CHANNEL_BUSY_WAITS_MS.length} retries — a seller-side claim keeps holding the channel lock; retry the run in a minute. ${text.slice(0, 120)}`,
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
