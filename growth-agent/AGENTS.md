# growth-agent — agent rules

Cron-only Scaleway Function (TypeScript, `@fretchen/agent-kit`) running the growth pipeline as an
**agentic x402 buyer** (daily ingest+publish; Monday LLM loop). See [`README.md`](./README.md) for
the architecture, commands and deployment.

- Secrets (`SCW_ACCESS_KEY`, `SCW_SECRET_KEY`, `GROWTH_AGENT_BUYER_PRIVATE_KEY`,
  `MASTODON_ACCESS_TOKEN`, `BLUESKY_APP_PASSWORD`) are configured in the Scaleway Console only —
  never in `serverless.yml` values. The buyer key is a **dedicated wallet** (funded with >= 0.50
  EURe on Base, USDC as fallback) — never the agent wallet (it is the sellers' `payTo`), never a
  personal key.
- The `growth-agent/` state prefix is shared with the `growthapi` function in `scw_js/` and the
  website approval UI: `models.ts` Zod schemas must stay **byte-compatible** with those readers
  (`z.looseObject`, no parse-time defaults except `strategy.json`) — `test/parity.test.ts` guards
  it. Writes are private by ACL omission, exactly like the growthapi writes.
- The buyer's channel context lives under `growth-internal/channels/` and must stay **private**.
- `shared/*` are `file:` dependencies: build them in order (chain-utils → s3-utils → notes →
  agent-kit) before `npm install`/build here (CI does this in `test-growth-agent.yml`).
- `dev.ts` is a local-run helper, not a tsdown entry — keep it out of `tsdown.config.ts` `entry`
  and out of `serverless.yml`. Monday local runs spend **real money** (bounded by the 0.25/run
  cap).
- The spend cap (0.25/run, `GROWTH_AGENT_SPEND_CAP` env override for local test runs) and the
  deposit floor (0.50) are contract, not tuning knobs — raise them only with the user's explicit
  say-so. Whole units of the paid token (EURe preferred, USDC fallback, chosen per run from the
  wallet's balances); token facts come from `@fretchen/chain-utils`, never hardcoded.
- Publishing is never model-callable: the LLM loop only commits drafts (pending_approval,
  commit_drafts) and the weekly insights (commit_insights); the publish node releases
  approved drafts. Do not add a publish tool to the loop.
- `pageMeta.ts` enforces an https + same-origin (fretchen.eu) allowlist on every outbound fetch —
  keep it; it is the SSRF defense-in-depth recorded in SECURITY.md.
- The function is cron-only: no HTTP endpoint, so no CORS headers (same as `ot_digest`).
