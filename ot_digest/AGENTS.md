# ot_digest — agent rules

Cron-only Scaleway Function running the bi-weekly OT security digest as an **agentic x402
buyer** (the repo's only backend buyer). See [`README.md`](./README.md) for the data layout,
schedule, commands and deployment.

- Secrets (`SCW_ACCESS_KEY`, `SCW_SECRET_KEY`, `OT_DIGEST_BUYER_PRIVATE_KEY`) are configured
  in the Scaleway Console only — never in `serverless.yml` values. The buyer key is a
  **dedicated wallet** (funded with >= $0.50 USDC on Base for escrow) — never the agent
  wallet (it is the sellers' `payTo`), never a personal key.
- The `ot/` prefix in the bucket is **public-read by design** (the website and llms.txt read
  `ot/findings.json` from the browser). Do not tighten the ACL. The buyer's channel context
  lives under `ot-internal/` and must stay **private**.
- The store grows unboundedly by design (catalog semantics) — never add deletion/eviction
  logic.
- `shared/notes` and `shared/s3-utils` are `file:` dependencies: run `npm run build` there
  before `npm ci`/build here (CI does this in `test-ot-digest.yml`).
- `dev.ts` is a local-run helper, not a tsdown entry — keep it out of `tsdown.config.ts`
  `entry` and out of `serverless.yml`. Local runs spend **real money** (bounded by the
  $0.25/run cap).
- The spend cap ($0.25/run) and the deposit floor ($0.50 escrow) are contract, not tuning
  knobs — raise them only with the user's explicit say-so.
- `notebooks/ot_digest_buyer.ipynb` is the PoC this package ports; its builder script lives
  outside the repo (session tooling). Keep the notebook's prompt and caps in sync with
  `agent.ts` when either changes.
- The function is cron-only: no HTTP endpoint, so no CORS headers (same as
  `analytics/rollup.ts`). If an HTTP endpoint is ever added, the root AGENTS.md CORS rule
  applies.
