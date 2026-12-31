/**
 * The reputation line on the agent root pages: read from the public `reputation.json` snapshot
 * in the shared S3 bucket that scw_js's llmx402cron refreshes every run (12-hourly) from the
 * ERC-8004 Reputation Registry's `getSummary` — one cheap S3 read per root-page hit, cached in
 * the isolate for 5 minutes, so the edge never calls an RPC on the discovery hot path.
 *
 * Display only, never a gate: the on-chain data is early and unvetted (Sybil-prone), so the line
 * says so. Absent/unreadable snapshot → no section at all (the page stays valid without it).
 */

import { getS3Object } from "@fretchen/s3-utils";
import type { AgentServiceId } from "@fretchen/chain-utils";

/** The public-read snapshot object llmx402cron writes. */
export const REPUTATION_SNAPSHOT_KEY = "reputation.json";

interface ReputationSnapshot {
  updatedAt: string;
  agents: Partial<Record<AgentServiceId, { count: number; average: number | null }>>;
}

/** Display name per agent service for the line. */
const AGENT_LABEL: Record<AgentServiceId, string> = {
  genimg: "imagegen-agent",
  llm: "llm-agent",
  search: "web-agent",
};

const CACHE_TTL_MS = 5 * 60_000;
let cache: { at: number; body: string | null } | null = null;

async function snapshot(): Promise<ReputationSnapshot | null> {
  if (cache && Date.now() - cache.at < CACHE_TTL_MS) {
    return parse(cache.body);
  }
  // S3 down → null → the section is omitted, never fails the page.
  const body = await getS3Object(REPUTATION_SNAPSHOT_KEY).catch(() => null);
  cache = { at: Date.now(), body };
  return parse(body);
}

function parse(body: string | null): ReputationSnapshot | null {
  if (!body) {
    return null;
  }
  try {
    const parsed = JSON.parse(body) as ReputationSnapshot;
    if (typeof parsed.updatedAt === "string" && typeof parsed.agents === "object") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * One line per requested agent, or [] when there is no snapshot — buildRootPage omits the
 * Reputation section for an empty array.
 */
export async function reputationLines(services: AgentServiceId[]): Promise<string[]> {
  const snap = await snapshot();
  if (!snap) {
    return [];
  }
  return services.flatMap((service) => {
    const entry = snap.agents[service];
    if (!entry) {
      return [];
    }
    const avg = entry.average === null ? "—" : String(entry.average);
    return [
      `${AGENT_LABEL[service]}: ERC-8004 on-chain reputation (x402 bucket) — ${entry.count} review` +
        `${entry.count === 1 ? "" : "s"}, avg ${avg}/100. Early signal, reviewers unvetted.`,
    ];
  });
}
