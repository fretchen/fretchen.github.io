# ot_digest — agent rules

Cron-only Scaleway Functions running the **two agentic security digests** — bi-weekly OT
(PV inverters, `ot/`) and monthly FI (KfW client financial institutions, `fi/`) — as the repo's
**backend x402 buyers**. One engine (buyer, loop, store, merge), two configs
(`digest-config.ts`), two prompts (`prompts/`), two cron entries. See [`README.md`](./README.md)
for the data layout, schedule, commands and deployment.

- Secrets (`SCW_ACCESS_KEY`, `SCW_SECRET_KEY`, `OT_DIGEST_BUYER_PRIVATE_KEY`) are configured
  in the Scaleway Console only — never in `serverless.yml` values. The buyer key is a
  **dedicated wallet shared by both digests** (funded with >= 0.50 EURe on Base, USDC as
  fallback) — never the agent wallet (it is the sellers' `payTo`), never a personal key.
- The `ot/` prefix in the bucket is **public-read by design** (the website and llms.txt read
  `ot/findings.json` from the browser). `fi/` is public-read the same way (no reader yet, but
  the data is prepared for one). Do not tighten either ACL. The buyer's channel context
  lives under `ot-internal/` and must stay **private** — one wallet, one channel, so the
  prefix is shared even with the FI digest.
- The store grows unboundedly by design (catalog semantics) — never add deletion/eviction
  logic. (The one-time `dedupe` scripts are an approved data correction, never cron logic.)
- Adding a digest = a prompt (`prompts/<name>.md` + compiled `*.generated.ts` via
  `npm run compile-prompt`), a `DigestConfig` entry in `digest-config.ts` (id/prefix, window,
  listing-URL gate, labels, enum validation, `report_finding` tool schema), an entry file
  (`fi.ts` is the pattern), a `serverless.yml` function, and a `dev`/`dedupe` script pair.
  Nothing else — the engine is sector-agnostic and must stay that way. Findings ride the free
  `report_finding` tool during research (one call per finding, no cap); the final answer is
  narrative-only — never reintroduce a findings array in the final answer or a `maxFindings`
  cap; that single-shot contract was why large windows hit the seller's 40 s completion bound.
- `shared/notes` and `shared/s3-utils` are `file:` dependencies: run `npm run build` there
  before `npm ci`/build here (CI does this in `test-ot-digest.yml`).
- `dev.ts` and `scripts/*.mts` are local-run helpers, not tsdown entries — keep them out of
  `tsdown.config.ts` `entry` and out of `serverless.yml`. Local runs spend **real money**
  (bounded by the 0.25/run cap, per digest).
- The spend cap (0.25/run per digest) and the deposit floor (0.50 escrow, once for the shared
  channel) are contract, not tuning knobs — raise them only with the user's explicit say-so.
  Both are in whole units of the paid token (EURe preferred, USDC fallback, chosen per run
  from the wallet's balances); token facts come from `@fretchen/chain-utils`, never hardcoded
  — EURe has 18 decimals, and a 6-decimal figure silently vetoes it or misreads it by 10^12.
- `notebooks/ot_digest_buyer.ipynb` is the PoC this package ports; its builder script lives
  outside the repo (session tooling). Keep the notebook's prompt and caps in sync with the
  OT config when either changes.
- Both functions are cron-only: no HTTP endpoint, so no CORS headers (same as
  `analytics/rollup.ts`). If an HTTP endpoint is ever added, the root AGENTS.md CORS rule
  applies.
