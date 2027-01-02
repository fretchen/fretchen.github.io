/**
 * ERC-8004 reputation for the backend buyers (ot_digest today, growth-agent later).
 *
 * Two halves:
 *
 * - `postRunFeedback` — after a run, post one on-chain feedback entry per seller the run paid,
 *   scored on the 0–100 reference scale (value = paid-call success ratio; only posted when at
 *   least one call settled — a run with zero settles carries no signal). The evidence is the
 *   run's own public artifact: `feedbackURI` = its S3 URL, `feedbackHash` = keccak256 of the
 *   bytes. Idempotent per run id (the store remembers the last posted run) and failure-isolated:
 *   a failed post is logged and never fails the run.
 *
 * - `readReputationSnapshot` — reads the public `reputation.json` snapshot that scw_js's
 *   llmx402cron refreshes (12-hourly) from on-chain `getSummary`. Consumed by the sellers' root
 *   pages (bunny_js) to display the line; here for agents that want it in-process.
 *
 * The buyer wallet is the signer — never the agent owner, so the contract's self-feedback
 * guard never trips. See shared/chain-utils/src/erc8004.ts for the registry/ABI.
 */

import type { Hex } from "viem";
import { keccak256, toHex } from "viem";
import {
  ERC8004_AGENT_IDS,
  REPUTATION_MAX,
  postFeedback,
  redactRpcUrl,
  type AgentServiceId,
  type ReputationSummary,
} from "@fretchen/chain-utils";
import { getS3BaseUrl } from "@fretchen/s3-utils";
import type { KeyValueStore } from "./store.js";

/** The public-read snapshot object in the shared bucket, written by llmx402cron. */
export const REPUTATION_SNAPSHOT_KEY = "reputation.json";

export interface ReputationSnapshot {
  updatedAt: string;
  agents: Partial<Record<AgentServiceId, ReputationSummary>>;
}

/** Public URL of an object in the shared bucket (for feedbackURI evidence links). */
export function publicObjectUrl(key: string): string {
  return `${getS3BaseUrl()}${key}`;
}

/** Store key remembering the last run whose feedback was posted (idempotency). */
const FEEDBACK_STATE_KEY = "reputation/feedback-state.json";

interface FeedbackState {
  lastRunId: string | null;
}

/** keccak256 of a feedback file's bytes — the on-chain `feedbackHash`. */
export function feedbackFileHash(bytes: Uint8Array | string): Hex {
  return keccak256(toHex(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes));
}

export interface SellerHit {
  service: AgentServiceId;
  /** The route the run paid, e.g. https://web-agent.fretchen.eu/search. */
  endpoint: string;
}

export interface PostRunFeedbackOpts {
  store: KeyValueStore;
  /** The buyer wallet's wallet client (Base) — the feedback signer. Must carry the
   * LOCAL buyer account (`privateKeyToAccount`): postFeedback signs client-side and
   * broadcasts `eth_sendRawTransaction`, which every RPC accepts. When a run posts
   * several entries back-to-back, wire viem's shared `nonceManager` on the account —
   * re-querying the pending nonce races the just-broadcast first tx (see ot_digest). */
  walletClient: Parameters<typeof postFeedback>[0];
  /** Stable id of this run (digest window/asOf) — re-running it never double-posts. */
  runId: string;
  /** Sellers the run actually paid, with the endpoint used. */
  sellers: SellerHit[];
  paidCalls: number;
  settledCalls: number;
  /** Public URL of the run's artifact (the digest JSON) — the feedback evidence. */
  feedbackURI: string;
  /** keccak256 of that artifact's bytes — see feedbackFileHash. */
  feedbackHash: Hex;
  network?: keyof typeof import("@fretchen/chain-utils").ERC8004_REGISTRIES;
}

export type PostRunFeedbackResult =
  | { status: "posted"; agents: string[]; errors: string[] }
  | { status: "skipped"; reason: "no-paid-calls" | "already-posted" };

/**
 * Post per-seller feedback for one run. Never throws: store/chain failures — including a
 * corrupt state file — are collected into `errors` (or reported as a skip), because reputation
 * is a side signal and must not break a digest run.
 *
 * The run id is recorded only when at least one post succeeded: a run whose every post failed
 * (RPC outage, no ETH for gas) stays unrecorded, so the next invocation retries instead of
 * silently burning that window's feedback. Partial success counts as consumed.
 */
export async function postRunFeedback(opts: PostRunFeedbackOpts): Promise<PostRunFeedbackResult> {
  const network = opts.network ?? "eip155:8453";

  if (opts.paidCalls <= 0) return { status: "skipped", reason: "no-paid-calls" };

  // Parse-safe on purpose: a corrupt state file reads as "nothing posted yet" (worst case one
  // extra feedback entry — same class as the state-write failure below), never a throw.
  const stateRaw = await opts.store.get(FEEDBACK_STATE_KEY);
  let state: FeedbackState = { lastRunId: null };
  if (stateRaw) {
    try {
      state = JSON.parse(stateRaw) as FeedbackState;
    } catch {
      state = { lastRunId: null };
    }
  }
  if (state.lastRunId === opts.runId) return { status: "skipped", reason: "already-posted" };

  // 0–100 reference scale: the run's paid-call success ratio.
  const value = Math.round((REPUTATION_MAX * Math.min(opts.settledCalls, opts.paidCalls)) / opts.paidCalls);

  const posted: string[] = [];
  const errors: string[] = [];
  for (const seller of opts.sellers) {
    try {
      await postFeedback(opts.walletClient, network, {
        agentId: ERC8004_AGENT_IDS[seller.service],
        value,
        tag1: "x402",
        tag2: "batch-settlement",
        endpoint: seller.endpoint,
        feedbackURI: opts.feedbackURI,
        feedbackHash: opts.feedbackHash,
      });
      posted.push(seller.service);
    } catch (err) {
      // Redacted, never raw: viem chain errors embed the full RPC URL — credential
      // included (CWE-532; see chain-utils' redactRpcUrl) — and these strings go to logs.
      errors.push(`${seller.service}: ${redactRpcUrl(String((err as Error).message), network)}`);
    }
  }

  // Record the run id only when at least one post succeeded — see the doc comment above.
  if (posted.length > 0) {
    try {
      await opts.store.put(FEEDBACK_STATE_KEY, JSON.stringify({ lastRunId: opts.runId } satisfies FeedbackState), {
        contentType: "application/json",
      });
    } catch (err) {
      // Not fatal: worst case the next run re-posts one extra feedback entry.
      errors.push(`state: ${(err as Error).message}`);
    }
  }

  console.warn(
    `[reputation] run ${opts.runId}: posted feedback for [${posted.join(", ")}] value=${value}` +
      (errors.length ? ` errors=[${errors.join("; ")}]` : ""),
  );
  return { status: "posted", agents: posted, errors };
}

/**
 * Read the cron-refreshed reputation snapshot. Returns null when the object is absent or
 * unparseable — callers (root pages) omit the line rather than fail.
 */
export async function readReputationSnapshot(store: KeyValueStore): Promise<ReputationSnapshot | null> {
  try {
    const raw = await store.get(REPUTATION_SNAPSHOT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as ReputationSnapshot;
    if (typeof parsed.updatedAt !== "string" || typeof parsed.agents !== "object") return null;
    return parsed;
  } catch {
    return null;
  }
}
