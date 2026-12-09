# OT Digest

Bi-weekly **PV-inverter security digest**, deployed as a **cron-only Scaleway Function**
(Node 22). Each run is an agentic x402 buyer — the repo's only backend buyer — that researches
new CVEs, advisories and lab reports on the paid `llm-agent` / `web-agent` sellers
(`mistral-large-latest` + Brave search, EURe on Base with USDC as fallback, hard spend cap
0.25 per run) and writes
the digest to S3. The prompt and loop are ported from `notebooks/ot_digest_buyer.ipynb`;
the notepad tool is shared with the website assistant via `shared/notes`.

## Get started (first local run)

Warning: a run spends **real money** on Base mainnet, bounded by the 0.25 per-run cap in the
paid token. The first paid call also escrows a one-time 0.50 deposit (refundable via withdraw).

```bash
# 1. Build the two local file: dependencies (CI does the same, see test-ot-digest.yml)
(cd ../shared/notes && npm ci && npm run build)
(cd ../shared/s3-utils && npm ci && npm run build)

# 2. Buyer key: a dedicated wallet funded with >= 0.50 EURe on Base (USDC works too —
#    the run picks EURe when funded, else USDC, else fails with a funding hint
#    before spending anything). Never the agent wallet, never a personal key. .env is gitignored.
echo 'OT_DIGEST_BUYER_PRIVATE_KEY=0x…' >> .env

# 3. One run against local file storage (state/, gitignored)
npm ci
npm run dev
```

The run prints one cost line per paid call plus a final summary, and writes under `state/`:
`ot/findings.json` (cumulative store) and `ot/digests/<runAt>.{json,md}` (this run's artifact
and rendered digest). `npm run dev:live` runs the same against real S3 (needs
`SCW_ACCESS_KEY`/`SCW_SECRET_KEY`). `npm run dev:live -- 2026-12-01` re-runs a past reporting
window: the digest reports the 14 days ending on that date (`asOf`), no matter when the run
physically executes.

Findings are entities, keyed by CVE id (`cveIds`, stamped at ingest from title+url; url
fallback for research reports without ids). The run's merge adds new entities and
merge-updates re-reported ones (`added`/`updated` in the log) — newest facts win, `firstSeen`
and the id union are kept. The prompt carries the catalog's last 30 days as "already in the
catalog" context, so a re-run does not re-research known events from scratch. `npm run
dedupe` applies the same merge to the whole store (one-time correction for duplicates from
the url-keyed era; idempotent, writes only on change).

Every run ends in an artifact. A run stopped by the spend cap or the hop budget is
`status: "incomplete"` with the stop reason (`spend-cap`, `tool-cap`, `max-hops`,
`wrap-up-timeout`, `wrap-up-failed`, `unparseable-answer`) recorded — only hard failures (no
buyer key, a mid-loop seller outage, a final answer that is valid JSON but the wrong shape)
exit 500. LLM-seller 5xx responses settle nothing (settlement happens only after a completed
answer), so each hop retries any 5xx once for free, and a failed wrap-up is floored with the
notes kept instead of crashing the run. The finding shape
(`DigestFinding` in `store.ts`): title, source, permalink url, date, weakness class,
fleet/blackout flag, summary; findings citing a listing page instead of the exact entry are
marked `urlIsListing`.

## Data layout (bucket `my-imagestore`, region `nl-ams`)

| Key                           | ACL         | Written   | Contents                                                   |
| ----------------------------- | ----------- | --------- | ---------------------------------------------------------- |
| `ot/findings.json`            | public-read | every run | cumulative store `{ updatedAt, findings[] }`               |
| `ot/latest.json`              | public-read | every run | pointer to the newest run: narrative + artifact keys       |
| `ot/digests/<runAt>.json`     | public-read | every run | append-only run artifact: status, spend, findings, notes   |
| `ot/digests/<runAt>.md`       | public-read | every run | append-only rendered digest — the readable link            |
| `ot-internal/channels/*.json` | private     | on change | buyer channel context, so an open channel survives deploys |

The store grows unboundedly by design — it is a catalog, nothing is deleted. Reader URLs:
`getS3BaseUrl() + "ot/findings.json"` and `getS3BaseUrl() + "ot/latest.json"` from
`@fretchen/s3-utils` (anonymous bucket listing is disabled, so `ot/latest.json` is how a
reader finds the newest run).

## Development

```bash
npm test        # vitest
npm run check   # lint + format:check + typecheck + test:coverage
npm run build   # tsdown -> dist/
```

## Schedule

1st and 15th of the month, 08:00 UTC (`09:00/10:00` Europe/Berlin depending on DST) — two
literal events in `serverless.yml` because Scaleway's cron validator rejects `1,15` step
syntax. The digest window is 14 days; findings already in the store stay even if a run is
missed.

## Deployment

Secrets are set in the Scaleway Console only — never in `serverless.yml` values:

| Variable                      | Scope  | Description                                              |
| ----------------------------- | ------ | -------------------------------------------------------- |
| `SCW_ACCESS_KEY`              | secret | Scaleway API / S3 credential                             |
| `SCW_SECRET_KEY`              | secret | Scaleway API / S3 credential                             |
| `OT_DIGEST_BUYER_PRIVATE_KEY` | secret | the dedicated buyer wallet (EURe on Base, USDC fallback) |
| `OT_STORAGE`                  | env    | `file` selects local storage under `state/` (dev only)   |
| `SCW_S3_BUCKET`               | env    | bucket override (default `my-imagestore`, s3-utils)      |
| `SCW_S3_REGION`               | env    | region override (default `nl-ams`, s3-utils)             |

```bash
npm run deploy    # build + serverless deploy
npm run info      # function URL and triggers
npm run logs      # invocation logs
```

Budget: ~0.25/run x 26 runs/yr ~ 6.50 per year (EURe or USDC) plus the 0.50 escrow. When the
wallet runs dry
the first paid call fails with `402 cumulative_exceeds_balance` and the run logs a clear 500 —
fund the wallet, don't touch the code.

## Known limitations

- The digest covers what the model finds within 12 hops / 24 tool calls — a research digest,
  not an exhaustive CVE ingest. If CVE coverage proves too shallow, the documented fallback
  is a hybrid with a deterministic NVD/KEV fetcher.
- `findings.json` has no website reader yet — the page, assistant tool and llms.txt entry are
  future steps on the same store.
