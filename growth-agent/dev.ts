/**
 * Local single run of the growth agent — not a build entry, never deployed:
 *   npm run dev         # file storage under state/ (GROWTH_STORAGE=file)
 *   npm run dev:live    # real S3
 *
 * WARNING: on a Monday this spends REAL MONEY on Base mainnet (the x402 sellers), bounded by
 * the 0.25 per-run spend cap; the first paid call also escrows a one-time 0.50 deposit.
 * Needs GROWTH_AGENT_BUYER_PRIVATE_KEY in .env (the dedicated growth buyer wallet, funded
 * with >= 0.50 EURe on Base — USDC works as fallback). On any other weekday the run is free:
 * ingest + publish only, no LLM calls.
 */
import "dotenv/config";
import { handle } from "./growth.js";

const result = await handle({}, {});
console.log(`growth-agent local run: HTTP ${result.statusCode}`);
console.log(result.body);
process.exit(result.statusCode === 200 ? 0 : 1);
