# Growth Agent

AI-powered social media growth pipeline for [fretchen.eu](https://fretchen.eu). Runs as a **cron-only Scaleway Function** (Node 22, TypeScript) on the shared backend-agent kit [`@fretchen/agent-kit`](../shared/agent-kit/README.md), triggered daily at 08:00 UTC.

## What it does

- **Daily (no LLM spend)**: ingests social metrics + page traffic, and publishes approved drafts whose slot has passed
- **Monday (the only paid part)**: plans the week's promotions (deterministic weighted sampling) and runs an **x402-buyer LLM loop** against the repo's sellers (`llm-agent` / `web-agent.fretchen.eu`) that analyzes engagement and commits draft posts — published only after human approval in the `/growth` UI

## Architecture

```
Cron (08:00 UTC daily) → growth.handle
  → ingest  (Mastodon/Bluesky metrics, analytics rollups → insights.json, performance.json)
  → publish (approved drafts with scheduled_at ≤ now → platform + content_queue.json)
  → Monday only: plan (sitemap registry + weighted draw → content_plan.json)
                → agent loop (runAgent from agent-kit): commit_drafts finding tool → drafts in
                  content_queue.json; commit_insights free tool → insights.json/llm_analysis.json;
                  paid search_web/fetch_url + free read_analytics/read_former_posts
                                    ↕
              growthapi (scw_js/) reads/writes the same growth-agent/ S3 state
```

State is JSON in the shared Scaleway S3 bucket (`my-imagestore`, `growth-agent/` prefix) — **byte-compatible** with what `scw_js/growth_service.ts` and `website/types/growth.ts` read/write (see `models.ts`; `test/parity.test.ts` guards it). The x402 channel context lives under the private `growth-internal/channels/` prefix.

## Stack

| Component       | Technology                                                                                            |
| --------------- | ----------------------------------------------------------------------------------------------------- |
| Runtime         | Node 22, Scaleway Serverless Function (cron-only, no HTTP endpoint)                                   |
| Agent loop      | `@fretchen/agent-kit` (`runAgent`: compaction, spend-cap/deadline wrap-up, notepad)                   |
| LLM / web       | x402 sellers `llm-agent.fretchen.eu` (mistral-large-latest) + `web-agent.fretchen.eu` — paid per call |
| Social          | Mastodon REST API, Bluesky AT Protocol (plain fetch, no SDK)                                          |
| Storage         | Scaleway S3 via `@fretchen/s3-utils` (through the kit's `KeyValueStore`)                              |
| Package manager | npm (`file:` deps on `shared/*` — build those first, see root AGENTS.md)                              |

## Development

```bash
# Build the local file: dependencies first (CI does the same, see test-growth-agent.yml)
(cd ../shared/chain-utils && npm ci && npm run build)
(cd ../shared/s3-utils && npm ci && npm run build)
(cd ../shared/notes && npm ci && npm run build)
(cd ../shared/agent-kit && npm ci && npm run build)

npm install
npm test        # vitest
npm run check   # lint + format:check + typecheck + test:coverage
npm run build   # tsdown -> dist/
```

The test suite runs the handler against its own throwaway temp dir (`GROWTH_FILE_DIR`) — it
never reads or deletes your local `state/`.

Local runs use the file backend (`state/`, gitignored):

```bash
npm run dev         # GROWTH_STORAGE=file — full run against local state
npm run dev:live    # real S3 (needs SCW_ACCESS_KEY/SCW_SECRET_KEY in .env)
```

Individual tasks (the successor of the old `run_local.py` flags) run as `npm run dev -- <task>`
(or `npm run dev:live -- <task>` against real S3 — same effect as the Scaleway cron's task):

```bash
npm run dev -- diagnose   # read-only: queue, insights, performance, recent run logs
npm run dev -- ingest     # only the analytics ingest (free — no LLM calls)
npm run dev -- publish    # only publish approved due drafts (free)
npm run dev -- plan       # only the deterministic Monday planner (free)
npm run dev -- loop       # only the Monday LLM loop — SPENDS REAL MONEY
```

Warning: the `loop` task (and a full run on a **Monday**) spends **real money** on Base mainnet, bounded by the 0.25 per-run spend cap; the first paid call also escrows a one-time 0.50 deposit. Needs `GROWTH_AGENT_BUYER_PRIVATE_KEY` in `.env`. All other tasks are free (no LLM calls).

## Deployment

Secrets are set in the Scaleway Console only — never in `serverless.yml` values:

| Variable                         | Scope  | Description                                                     |
| -------------------------------- | ------ | --------------------------------------------------------------- |
| `SCW_ACCESS_KEY`                 | secret | Scaleway API / S3 credential                                    |
| `SCW_SECRET_KEY`                 | secret | Scaleway API / S3 credential                                    |
| `GROWTH_AGENT_BUYER_PRIVATE_KEY` | secret | the dedicated buyer wallet (≥ 0.50 EURe on Base, USDC fallback) |
| `MASTODON_ACCESS_TOKEN`          | secret | Mastodon app token                                              |
| `BLUESKY_APP_PASSWORD`           | secret | Bluesky app password                                            |

```bash
npm run deploy    # build + serverless deploy
npm run info      # function URL and triggers
npm run logs      # invocation logs (also via observability/scripts/logs.ts growth)
```

Budget: only Mondays spend — 0.25/run cap × 52 runs/yr ≈ 13/yr worst case (EURe or USDC) plus the 0.50 escrow.

### Cutover checklist (from the container era)

1. Create + fund the buyer wallet; set the five secrets in the Scaleway Console.
2. `npm run deploy`; verify one run (`npm run dev:live` or the first cron) and diff `growth-agent/content_queue.json` + `logs/` against the container's output; confirm the `/growth` approval UI still works.
3. Disable the old container's cron (Scaleway Console → Containers) and destroy its resources (the old terraform state lives in the bucket; the repo files are gone).
4. Watch `npm run logs` for the first week.

## Project structure

```
growth.ts           # cron handler: daily ingest+publish, Monday plan+loop, run logs
agent.ts            # the Monday x402 loop wiring (runAgent, commit_drafts, WAL)
buyer.ts            # kit buyer bound to growth-internal/channels/, SPEND_CAP
models.ts           # Zod schemas of the S3 state (byte-compatible with scw_js/website)
store.ts            # kit store, prefix growth-agent/ (+ root store for rollups/channels)
nodes/ingest.ts     # metrics ingest (best-effort per platform)
nodes/plan.ts       # deterministic planner (registry, weighted draw, schedule)
nodes/publish.ts    # publishes approved due drafts (char-limit checked)
platforms/          # mastodon.ts, bluesky.ts (plain fetch)
pageMeta.ts         # page title/description (https + same-origin allowlist)
sitemap.ts          # fretchen.eu sitemap → registry URLs
analyticsRollup.ts  # trailing-30d page traffic from the analytics rollups
prompts/growth.md   # the Monday system prompt (source of truth)
prompt.generated.ts # compiled by npm run compile-prompt (test/prompt.test.ts syncs)
dev.ts              # local run helper: npm run dev -- [ingest|publish|plan|loop|diagnose]
diagnose.ts         # read-only state + run-log report (dev -- diagnose)
test/               # vitest: parity, plan, publish, ingest, rollup, pageMeta, agent, growth, handle, prompt, bundle
```

## Known limitations

- The Monday loop is bounded by the 0.25/run spend cap and an 8-minute research deadline; a capped run still commits its drafts and insights (both WAL) and ends `incomplete` with the stop reason logged.
- The LLM seller rejects `max_tokens`, so draft length is enforced in the prompt and again at publish time (CHAR_LIMITS, kept in sync with `website/types/growth.ts`).
- `content_queue.json` has two writers (this function and the growthapi approval flow); the agent's commits are fresh read-modify-write appends, so a simultaneous approval can still be lost — same narrow race as before.
