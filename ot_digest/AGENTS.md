# ot_digest — agent rules

Cron-only Scaleway Functions running the **two agentic security digests** — bi-weekly OT
(PV inverters, `ot/`) and monthly FI (DFI client financial institutions, `fi/`) — as the repo's
**backend x402 buyers**. One engine (buyer, loop, store, merge), two configs
(`digest-config.ts`), two prompts (`prompts/`), two cron entries. See [`README.md`](./README.md)
for the data layout, schedule, commands and deployment.

- Secrets (`SCW_ACCESS_KEY`, `SCW_SECRET_KEY`, `OT_DIGEST_BUYER_PRIVATE_KEY`) are configured
  in the Scaleway Console only — never in `serverless.yml` values. The buyer key is a
  **dedicated wallet shared by both digests** (funded with >= 0.50 EURe on Base, USDC as
  fallback) — never the agent wallet (it is the sellers' `payTo`), never a personal key.
- The `ot/` prefix in the bucket is **public-read by design** (riskybitsatlas.eu — the
  risky-bits-atlas frontend — reads `ot/findings.json` from the browser). `fi/` is public-read
  the same way (riskybitsatlas.eu's /finance region reads it). Do not tighten either ACL.
  The buyer's channel context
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
- Two guards bound a run: the spend cap (0.25, checked before EVERY paid call) and the
  wall-clock research deadline (`RESEARCH_DEADLINE_MS`, 8 min — must fit the `timeout: 900s`
  in serverless.yml with the wrap-up tail). No hop/tool counters in research — they were
  derived complexity: money bounds paid runaways, the clock bounds free ones. Both guards end
  in the wrap-up phase, never a crash: a FRESH conversation from the run's data (notes +
  committed finding titles — the research transcript is discarded, that transcript is what
  blew the seller's 40 s bound on the old wrap-ups), up to MAX_WRAPUP_HOPS (5) commit hops,
  each asking for exactly ONE finding (chunked output — a big single completion is what the
  40 s bound kills; fetch_url allowed for verification, search_web answered off), then a
  forced tool-less narrative hop. The wrap-up is a safety net — findings belong in
  report_finding during research, the moment they consolidate — up to 3 findings per call
  (the batch shape mirrors note_findings; a runtime nudge in the loop reminds the model every
  3rd step while notes exist and no commit happened). **Publication rule (digest.ts
  `isFlooredRun`)**: the three floor stop reasons (`wrap-up-failed`, `wrap-up-timeout`,
  `unparseable-answer`) carry an error text as the narrative, not a dossier — such a run
  writes its dated artifact (forensics) but NEVER overwrites `latest.json` or the deep-dive
  index; the previous public state stays until a successful run publishes. Every accepted commit is persisted
  immediately (WAL via AgentDeps.onFinding — never reintroduce write-at-end for the catalog).
- `shared/agent-kit` (and, transitively, `shared/chain-utils`, `shared/s3-utils`,
  `shared/notes`) are `file:` dependencies: build them in order (chain-utils → s3-utils →
  notes → agent-kit) before `npm ci`/build here (CI does this in `test-ot-digest.yml`
  and `test-agent-kit.yml`). The store/buyer/loop engine itself lives in the kit now.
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
