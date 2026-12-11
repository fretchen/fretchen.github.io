# OT Digest

Two agentic security digests in one package, deployed as **cron-only Scaleway Functions**
(Node 22): the **bi-weekly PV-inverter OT digest** and the **monthly DFI client FI digest**
(financial institutions in DFI markets — the readers are development finance
institutions like KfW, AFD, ADB or IFC). Each run is an agentic x402 buyer —
the repo's backend buyers — that researches new CVEs, advisories, incidents and lab reports
on the paid `llm-agent` / `web-agent` sellers (`mistral-large-latest` + Brave search, EURe on
Base with USDC as fallback, hard spend cap 0.25 per run per digest) and writes the digest to
S3. One engine (buyer, loop, store, merge), two configs (`digest-config.ts`), two prompts
(`prompts/`), two cron functions. The OT prompt and loop are ported from
`notebooks/ot_digest_buyer.ipynb`; the notepad tool is shared with the website assistant via
`shared/notes`.

## Get started (first local run)

Warning: a run spends **real money** on Base mainnet, bounded by the 0.25 per-run cap
(`OT_DIGEST_SPEND_CAP` in `.env` can lower it for cheap local tests, e.g. `0.05` — the
deployed functions keep the default) —
paid token. The first paid call also escrows a one-time 0.50 deposit (refundable via withdraw).

```bash
# 1. Build the local file: dependencies in order (CI does the same, see test-ot-digest.yml)
(cd ../shared/chain-utils && npm ci && npm run build)
(cd ../shared/s3-utils && npm ci && npm run build)
(cd ../shared/notes && npm ci && npm run build)
(cd ../shared/agent-kit && npm ci && npm run build)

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
and rendered digest). `npm run smoke` (~0.01, one paid hop) proves the report_finding commit
path end to end against the real seller — tool schema accepted, model emits the call, the
digest validator accepts the finding — before you trust a full run; `npm run smoke -- fi` for
the FI config; add `--write` to also persist the synthetic finding into the local catalog
(`state/<id>/findings.json` — allowed only with `OT_STORAGE=file`, never the public bucket).
`npm run dev:live` runs the same against real S3 (needs
`SCW_ACCESS_KEY`/`SCW_SECRET_KEY`). `npm run dev:live -- ot 2026-12-01` re-runs a past
reporting window: the digest reports the 14 days ending on that date (`asOf`), no matter when
the run physically executes. The FI digest mirrors all of it under `fi/`:
`npm run dev:fi` (local), `npm run dev:fi:live` (real S3), window 30 days, findings classified
by layer/region/institution type/evidence quality/systemic scenario (`FiFinding` in
`digest-config.ts`).

Findings are entities, keyed by CVE id (`cveIds`, stamped at ingest from title+url; url
fallback for research reports without ids). The run's merge adds new entities and
merge-updates re-reported ones (`added`/`updated` in the log) — newest facts win, `firstSeen`
and the id union are kept. The prompt carries the catalog's last 30 days as "already in the
catalog" context, so a re-run does not re-research known events from scratch. `npm run
dedupe` applies the same merge to the whole store (one-time correction for duplicates from
the url-keyed era; idempotent, writes only on change).

Every run ends in an artifact. Findings are committed step-by-step during research through the
free `report_finding` tool (up to 3 findings per call, each validated at commit time — shape,
https-only permalink url, the digest's enums — with the reason fed back on rejection; no cap on how many; a runtime nudge reminds the model every 3rd step
while notes pile up but nothing was committed — the literature's explicit "call it now"
remedy, injected at the decision point) — the final answer is the narrative only, so the
completion's size is decoupled from the finding count and a large window can no longer blow
the LLM seller's completion bound. A run stopped by one of the two guards — the spend cap
(0.25 per run) or the wall-clock research deadline (8 min, `RESEARCH_DEADLINE_MS`; the
functions run with `timeout: 900s` so the wrap-up phase and the S3 writes always fit) — is
`status: "incomplete"` with the stop reason (`spend-cap`, `deadline`,
`wrap-up-timeout`, `wrap-up-failed`, `unparseable-answer`) recorded. The cap is checked
before every paid call, so the overshoot is bounded by the wrap-up hops. When a guard fires,
the wrap-up phase runs — a FRESH conversation built from the run's data (the system prompt,
the notes verbatim, the committed findings' titles; the research transcript is discarded).
Each commit hop asks for up to three findings (a big single completion is what the seller's
40 s bound kills), up to `MAX_WRAPUP_HOPS` (5 hops x 3 findings rescue capacity); fetch_url stays available for verification up to
`MAX_WRAPUP_FETCHES` (10 per phase — the deterministic bound on the cap overshoot),
search_web is answered off — verification, not discovery. Then a forced tool-less narrative
hop. Every accepted report_finding commit is persisted to the catalog IMMEDIATELY
(write-ahead, one merge+put per finding) — a hard kill (timeout, crash, Ctrl-C) loses the
running search at worst, never a committed finding. Reported findings and notes survive
every stop; only hard failures (no buyer key, a mid-loop seller outage, a final
answer that is valid JSON but the wrong shape) exit 500. LLM-seller 5xx responses settle
nothing (settlement happens only after a completed answer), so each hop retries any 5xx once
for free, and a failed wrap-up is floored with the findings and notes kept instead of
crashing the run. The finding shape (`DigestFinding` in `store.ts`): title, source, permalink
url, date, weakness class, fleet/blackout flag, summary; findings citing a listing page
instead of the exact entry are marked `urlIsListing`.

## Data layout (bucket `my-imagestore`, region `nl-ams`)

Same shapes per digest prefix — the OT digest owns `ot/`, the FI digest `fi/` (both
public-read by design; `fi/` has no website reader yet, but the data is prepared the same way):

| Key                           | ACL                       | Written     | Contents                                                   |
| ----------------------------- | ------------------------- | ----------- | ---------------------------------------------------------- |
| `<ot                          | fi>/findings.json`        | public-read | every run                                                  | cumulative store `{ updatedAt, findings[] }`             |
| `<ot                          | fi>/latest.json`          | public-read | every run                                                  | pointer to the newest run: narrative + artifact keys     |
| `<ot                          | fi>/digests/<runAt>.json` | public-read | every run                                                  | append-only run artifact: status, spend, findings, notes |
| `<ot                          | fi>/digests/<runAt>.md`   | public-read | every run                                                  | append-only rendered digest — the readable link          |
| `ot-internal/channels/*.json` | private                   | on change   | buyer channel context, so an open channel survives deploys |

The store grows unboundedly by design — it is a catalog, nothing is deleted. Reader URLs:
`getS3BaseUrl() + "ot/findings.json"` and `getS3BaseUrl() + "ot/latest.json"` from
`@fretchen/s3-utils` (anonymous bucket listing is disabled, so `latest.json` is how a
reader finds the newest run).

## Development

```bash
npm test        # vitest
npm run check   # lint + format:check + typecheck + test:coverage
npm run build   # tsdown -> dist/ (digest.js + fi.js)
```

## Schedule

- **OT digest** — 1st and 15th of the month, 08:00 UTC (`09:00/10:00` Europe/Berlin depending
  on DST) — two literal events in `serverless.yml` because Scaleway's cron validator rejects
  `1,15` step syntax. The digest window is 14 days.
- **FI digest** — 1st of the month, 08:00 UTC, same minute as the OT digest but a separate
  function; the window is 30 days. Both buyers pay from the same wallet into the same channel —
  the runs are sequential, minutes apart.

Findings already in the store stay even if a run is missed.

## Deployment

Secrets are set in the Scaleway Console only — never in `serverless.yml` values:

| Variable                      | Scope  | Description                                                                      |
| ----------------------------- | ------ | -------------------------------------------------------------------------------- |
| `SCW_ACCESS_KEY`              | secret | Scaleway API / S3 credential                                                     |
| `SCW_SECRET_KEY`              | secret | Scaleway API / S3 credential                                                     |
| `OT_DIGEST_BUYER_PRIVATE_KEY` | secret | the shared buyer wallet — both digests pay from it (EURe on Base, USDC fallback) |
| `OT_STORAGE`                  | env    | `file` selects local storage under `state/` (dev only)                           |
| `SCW_S3_BUCKET`               | env    | bucket override (default `my-imagestore`, s3-utils)                              |
| `SCW_S3_REGION`               | env    | region override (default `nl-ams`, s3-utils)                                     |

```bash
npm run deploy    # build + serverless deploy (deploys both functions)
npm run info      # function URL and triggers
npm run logs      # invocation logs
```

Budget: ~0.25/run x 26 OT runs + 12 FI runs per year ~ 9.50 per year (EURe or USDC) plus the
0.50 escrow, all from the one shared wallet. When the wallet runs dry
the first paid call fails with `402 cumulative_exceeds_balance` and the run logs a clear 500 —
fund the wallet, don't touch the code. A transient `402 channel_busy` (a seller-side claim
sweep holding the channel lock — nothing settles on a rejected 402) is retried with backoff
(2s/4s/8s) before the run gives up with a clear message; just retry the run.

## Known limitations

- The digest covers what the model finds within the spend cap and the 8-minute research
  deadline — a research digest,
  not an exhaustive CVE ingest. If CVE coverage proves too shallow, the documented fallback
  is a hybrid with a deterministic NVD/KEV fetcher.
- `findings.json` has no website reader yet — the page, assistant tool and llms.txt entry are
  future steps on the same store.
