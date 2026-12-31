/**
 * ERC-8004 reputation — the registry addresses, this repo's agent ids, a minimal ABI, and
 * thin read/write wrappers around the Reputation Registry.
 *
 * Canonical contract source: erc-8004/erc-8004-contracts (ReputationRegistry.json ABI,
 * README deployment table). Addresses below are the canonical CREATE2 deployments — the same
 * on every EVM chain that hosts the registries.
 *
 * Semantics pinned here (reference scale, per the Agent0 SDK and best-practices.8004scan.io
 * feedback standard): `value` is an int128 on a 0–100 integer scale with `valueDecimals = 0`.
 * `getSummary(agentId, clientAddresses, tag1, tag2)` — note the clientAddresses argument comes
 * BEFORE the tags — returns (count, summaryValue, summaryValueDecimals); the average is
 * summaryValue / 10^summaryValueDecimals / count.
 *
 * Who may write: any client EXCEPT the agent's owner/operator (enforced by the contract via the
 * Identity Registry). This repo writes from the dedicated ot_digest buyer wallet, which is not an
 * agent owner — sellers never self-review.
 */

import type { Address, Hex } from "viem";

/** Canonical ERC-8004 registry deployments (see erc-8004-contracts README). */
export const ERC8004_REGISTRIES = {
  "eip155:8453": {
    identity: "0x8004A169FB4a3325136EB29fA0ceB6D2e539a432",
    reputation: "0x8004BAa17C55a88189AE136b182e5fdA19dE9b63",
  },
  "eip155:84532": {
    identity: "0x8004A818BFB912233c491871b3d84c89A494BD9e",
    reputation: "0x8004B663056A597Dffe9eCcC1965A193B7388713",
  },
} as const;

/**
 * This repo's agent ids in the Base mainnet Identity Registry, from
 * `eth/scripts/deployments/erc8004-agents-base.json`. Owner: `0x1af51D…fBB20`.
 * Keep in sync with bunny_js/src/agent_registration.ts's AGENT_IDS (seller side).
 */
export const ERC8004_AGENT_IDS = {
  genimg: 97598,
  llm: 97599,
  search: 97600,
} as const;

export type AgentServiceId = keyof typeof ERC8004_AGENT_IDS;

/** Minimal ReputationRegistry ABI — only the two functions this repo calls. */
export const ReputationRegistryABI = [
  {
    name: "giveFeedback",
    type: "function",
    stateMutability: "nonpayable",
    inputs: [
      { name: "agentId", type: "uint256" },
      { name: "value", type: "int128" },
      { name: "valueDecimals", type: "uint8" },
      { name: "tag1", type: "string" },
      { name: "tag2", type: "string" },
      { name: "endpoint", type: "string" },
      { name: "feedbackURI", type: "string" },
      { name: "feedbackHash", type: "bytes32" },
    ],
    outputs: [],
  },
  {
    name: "getSummary",
    type: "function",
    stateMutability: "view",
    inputs: [
      { name: "agentId", type: "uint256" },
      { name: "clientAddresses", type: "address[]" },
      { name: "tag1", type: "string" },
      { name: "tag2", type: "string" },
    ],
    outputs: [
      { name: "count", type: "uint64" },
      { name: "summaryValue", type: "int128" },
      { name: "summaryValueDecimals", type: "uint8" },
    ],
  },
] as const;

/** The 0–100 reference scale: integer value, no decimals. */
export const REPUTATION_VALUE_DECIMALS = 0;
export const REPUTATION_MAX = 100;

export interface FeedbackParams {
  agentId: number;
  /** 0–100 score (reference scale, valueDecimals = 0). */
  value: number;
  tag1: string;
  tag2: string;
  /** The service endpoint the feedback is about (e.g. https://web-agent.fretchen.eu/search). */
  endpoint: string;
  /** URI of the off-chain feedback file (evidence), e.g. a public S3 URL. */
  feedbackURI: string;
  /** keccak256 of the feedback file's bytes. */
  feedbackHash: Hex;
}

export interface ReputationSummary {
  count: number;
  /** Average score on the 0–100 reference scale, or null when there is no feedback. */
  average: number | null;
}

/**
 * Read the on-chain summary for one agent. `clientAddresses` empty = all clients (the repo never
 * filters by reviewer — the data is too noisy to trust any filter yet, see the plan's rationale).
 * `tag1`/`tag2` empty string = untagged bucket.
 */
export async function readReputationSummary(
  publicClient: {
    readContract: (args: {
      address: Address;
      abi: typeof ReputationRegistryABI;
      functionName: "getSummary";
      args: readonly [bigint, readonly Address[], string, string];
    }) => Promise<readonly [bigint | number, bigint, number]>;
  },
  network: keyof typeof ERC8004_REGISTRIES,
  agentId: number,
  tag1 = "",
  tag2 = ""
): Promise<ReputationSummary> {
  const [count, summaryValue, summaryValueDecimals] = await publicClient.readContract({
    address: ERC8004_REGISTRIES[network].reputation,
    abi: ReputationRegistryABI,
    functionName: "getSummary",
    args: [BigInt(agentId), [], tag1, tag2],
  });
  const countNum = Number(count);
  if (countNum === 0) return { count: 0, average: null };
  // Average on the reference scale (summaryValue / 10^decimals / count), rounded to 0.1.
  const avg = Math.round((Number(summaryValue) / 10 ** summaryValueDecimals / countNum) * 10) / 10;
  return { count: countNum, average: avg };
}

/**
 * Post one feedback entry. The signer (walletClient) must not be the agent's owner — the contract
 * reverts for it. Callers are expected to isolate failures (see agent-kit's postRunFeedback).
 */
export async function postFeedback(
  walletClient: {
    writeContract: (args: {
      address: Address;
      abi: typeof ReputationRegistryABI;
      functionName: "giveFeedback";
      args: readonly [bigint, bigint, number, string, string, string, string, Hex];
      account: Address;
    }) => Promise<Hex>;
  },
  network: keyof typeof ERC8004_REGISTRIES,
  params: FeedbackParams,
  account: Address
): Promise<Hex> {
  const value = BigInt(Math.round(params.value));
  if (value < 0n || value > BigInt(REPUTATION_MAX)) {
    throw new Error(
      `feedback value ${params.value} outside the 0-${REPUTATION_MAX} reference scale`
    );
  }
  return walletClient.writeContract({
    address: ERC8004_REGISTRIES[network].reputation,
    abi: ReputationRegistryABI,
    functionName: "giveFeedback",
    args: [
      BigInt(params.agentId),
      value,
      REPUTATION_VALUE_DECIMALS,
      params.tag1,
      params.tag2,
      params.endpoint,
      params.feedbackURI,
      params.feedbackHash,
    ],
    account,
  });
}
