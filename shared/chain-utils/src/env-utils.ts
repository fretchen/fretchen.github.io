// Node-only helpers that read `process.env`. Kept together (rather than one file per
// function) because the Node/browser split is the distinction that actually matters
// here: `website/` imports this package too, but only the isomorphic parts, and must
// use its own `import.meta.env.PUBLIC_ENV__*` convention instead of anything below.
//
// Minimal type shim — avoids taking @types/node as a library dependency.
declare const process: { env: Record<string, string | undefined> } | undefined;

/**
 * Read and validate a 64-hex-character private key from an environment variable.
 * Tolerates an optional `0x`/`0X` prefix and surrounding whitespace (Scaleway secrets
 * frequently arrive with a trailing newline).
 *
 * @param envVarName - Name of the environment variable holding the key.
 * @returns The key, normalized to a `0x`-prefixed lowercase-prefix hex string.
 * @throws If the variable is unset/blank, or is not exactly 64 hex characters.
 */
export function loadPrivateKey(envVarName: string): `0x${string}` {
  const raw = process?.env[envVarName];
  const trimmed = raw?.trim();
  if (!trimmed) throw new Error(`${envVarName} not configured`);
  const hex = trimmed.replace(/^0x/i, "");
  if (!/^[0-9a-fA-F]{64}$/.test(hex))
    throw new Error(`${envVarName} invalid: must be 64 hex characters`);
  return `0x${hex}`;
}

/**
 * Per-network RPC endpoint, read from `RPC_URL_<NETWORK>` — e.g.
 * `RPC_URL_EIP155_8453` for Base mainnet, `RPC_URL_EIP155_84532` for Base Sepolia.
 * When the env is unset, degrades to that network's publicnode endpoint (verified
 * live), NEVER to viem's official public defaults — Base's `https://mainnet.base.org`
 * is aggressively rate-limited and drops whole methods ("rejected due to request
 * filter settings"), which surfaced as the digest feedback txs silently failing with
 * a 401 (2027-01-01 run). The same throttling made a single batch-settlement deposit
 * come back `over rate limit` (surfaced as the generic `..._deposit_transaction_failed`
 * even though nothing was ever submitted on-chain). Note that write paths in this
 * repo sign locally and broadcast `eth_sendRawTransaction`, so the only thing an RPC
 * must accept is standard reads + raw broadcasts — `eth_sendTransaction` is never
 * sent (see postFeedback's wire-policy test).
 *
 * **Configure `RPC_URL_<NETWORK>` with a professional provider (e.g. Alchemy) for any
 * network carrying real traffic** — the fallback is a safety net, not the intended path.
 * Node-only: the website frontend never reads this (isomorphic imports only), so the
 * browser keeps its own public wagmi endpoints.
 *
 * @param network - CAIP-2 network identifier, e.g. `"eip155:8453"`.
 * @returns The configured RPC URL, or the network's publicnode fallback, or undefined for
 *          an unknown network.
 */
const RPC_FALLBACKS: Record<string, string> = {
  "eip155:8453": "https://base-rpc.publicnode.com",
  "eip155:10": "https://optimism-rpc.publicnode.com",
  "eip155:84532": "https://base-sepolia-rpc.publicnode.com",
  "eip155:11155420": "https://optimism-sepolia-rpc.publicnode.com",
};

export function getRpcUrl(network: string): string | undefined {
  const key = `RPC_URL_${network.replace(/[:-]/g, "_").toUpperCase()}`;
  return process?.env[key] || RPC_FALLBACKS[network];
}

/**
 * Redacts this network's RPC endpoint — and any credential embedded in it (the Alchemy
 * API key sits in the URL path) — from a log-bound string. viem's RPC error messages
 * embed the full URL ("URL: https://base-mainnet.g.alchemy.com/v2/<KEY>"), and logging
 * those verbatim leaks the key into Cockpit/Loki (CWE-532: it happened on the 2027-01-02
 * feedback failure, whose printed message contained the live key). Log the return value,
 * never the raw message, wherever a chain error reaches a console/logger call.
 */
export function redactRpcUrl(text: string, network: string): string {
  const url = getRpcUrl(network);
  // split/join, not replaceAll: this package's tsc target predates ES2021, and the
  // replacement must be literal (the URL is plain data, never a regex).
  return url ? text.split(url).join("[rpc-url]") : text;
}
