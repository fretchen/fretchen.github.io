# OT Digest

Two agentic security digests as **cron-only Scaleway Functions** (Node 22): the **bi-weekly
PV-inverter OT digest** (`ot/`) and the **bi-weekly DFI client FI digest** (`fi/`). Each run is
an agentic x402 buyer that researches CVEs, advisories, incidents and lab reports on the paid
`llm-agent` / `web-agent` sellers and writes the digest to S3 (public-read). One engine
(buyer, loop, store, merge), two configs (`digest-config.ts`), two prompts (`prompts/`), two
cron functions.

Every run spends **real money**, bounded by the 0.25 per-run spend cap plus a one-time
refundable 0.50 channel escrow, from the one shared buyer wallet. `OT_DIGEST_SPEND_CAP` in
`.env` lowers the cap for cheap local tests (the deployed functions keep the default).

## Commands

`dev`/`deepdive`/`renarrate`/`smoke` run against **local file storage** (`state/`, gitignored);
the `:live` variants run against real S3. All of them spend real money.

| Command                                              | Cost        | What it does                                                                                                                                                                                                                                      |
| ---------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run dev` / `npm run dev:fi`                     | ≤ cap       | full research run, OT / FI digest                                                                                                                                                                                                                 |
| `npm run dev:live [-- ot 2026-12-01]`                | ≤ cap       | same against real S3; the date re-runs a past window (`asOf`)                                                                                                                                                                                     |
| `npm run deepdive -- <Vendor>` / `deepdive:live`     | ≤ cap       | manual all-time vendor dossier, written under `ot/deepdives/<slug>/`                                                                                                                                                                              |
| `npm run deepdive:fi -- <slug>` / `deepdive:fi:live` | ≤ cap       | FI subject dossier — registry-gated (`subjects.ts`), written under `fi/deepdives/<slug>/`; institutions are catalog-anchored, banking software vendors get the NVD seed                                                                           |
| `npm run renarrate -- [ot\|fi]` / `renarrate:live`   | a few cents | narrative-only rerun of the LATEST stored run — no research, re-formulates from the stored notes + findings and re-stamps the narrative and the `advisoryLevel`/`advisoryReason` pair (a renarrate without an assessment keeps the previous pair) |
| `npm run renarrate -- deepdive <Vendor>` / `:live`   | a few cents | same, for one vendor dossier (`level` rides along; a run without one keeps the previous)                                                                                                                                                          |
| `npm run renarrate:fi -- <slug>` / `:live`           | a few cents | same, for one FI subject dossier (the protection `level` keeps the same pair semantics)                                                                                                                                                           |
| `npm run smoke [-- fi] [--write]`                    | ~0.01       | proves the `report_finding` path end to end; `--write` also persists the synthetic finding into the local catalog                                                                                                                                 |
| `npm run dedupe` / `dedupe:fi`                       | free        | one-time store merge correction (idempotent, writes only on change)                                                                                                                                                                               |
| `npm run canonicalize-fi`                            | free        | one-time vendor canonicalization of the FI catalog through `subjects.ts` (idempotent; MVP overwrite)                                                                                                                                              |
| `npm run compile-prompt`                             | free        | regenerates `*.generated.ts` from `prompts/*.md` (the sync guard in `test/prompt.test.ts` fails CI on drift)                                                                                                                                      |
| `npm run check`                                      | free        | lint + format:check + typecheck + test:coverage                                                                                                                                                                                                   |
| `npm test` / `npm run build`                         | free        | vitest / tsdown → `dist/` (`digest.js` + `fi.js`)                                                                                                                                                                                                 |
| `npm run deploy` / `info` / `logs`                   | —           | serverless: deploys both functions / their URLs / invocation logs                                                                                                                                                                                 |

## Get started (first local run)

```bash
# 1. Build the local file: dependencies in order (CI does the same, see test-ot-digest.yml)
(cd ../shared/chain-utils && npm ci && npm run build)
(cd ../shared/s3-utils && npm ci && npm run build)
(cd ../shared/notes && npm ci && npm run build)
(cd ../shared/agent-kit && npm ci && npm run build)

# 2. Buyer key: a dedicated wallet funded with >= 0.50 EURe on Base (USDC works too —
#    the run picks EURe when funded, else USDC, else fails with a funding hint before
#    spending anything). Never the agent wallet, never a personal key. .env is gitignored.
#    Also keep a small ETH balance on it for gas: the per-run ERC-8004 feedback txs
#    (2 per run, cents/month) are direct contract writes — the x402 channel payments
#    themselves stay gasless.
echo 'OT_DIGEST_BUYER_PRIVATE_KEY=0x…' >> .env
#    Base RPC: set a professional endpoint (e.g. https://base-mainnet.g.alchemy.com/v2/<KEY>)
#    as RPC_URL_EIP155_8453 — the digest posts its feedback txs through it. Unset, the code
#    degrades to publicnode, but Alchemy is the intended path for the deployed functions.
echo 'RPC_URL_EIP155_8453=https://base-mainnet.g.alchemy.com/v2/<KEY>' >> .env

# 3. One run against local file storage
npm ci
npm run dev
```

The run prints one cost line per paid call plus a final summary.

## Data layout (bucket `my-imagestore`, region `nl-ams`)

All digest keys are **public-read by design**; the buyer channel context stays private. The
product-level contract for readers is [risky-bits-atlas' DATA-CONTRACT.md](https://codeberg.org/fred-jen/risky-bits-atlas/src/branch/main/DATA-CONTRACT.md) — the store shapes'
source of truth is this package (`store.ts`, `digest-config.ts`, `deepdive.ts`).

| Key                                                                  | Written         | Contents                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------- | --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ot/findings.json` · `fi/findings.json`                              | every run       | cumulative store `{ updatedAt, findings[] }` — the catalog, nothing is deleted                                                                                                                                                                 |
| `ot/latest.json` · `fi/latest.json`                                  | every run       | pointer to the newest run: `narrative`, optional `advisoryLevel` (low/elevated/high/severe) with its optional `advisoryReason` (the level's abstract why — evidence classes, plain text, ≤ ~160 chars; the pair moves together), artifact keys |
| `ot/digests/<runAt>.json` · `.md` (same under `fi/`)                 | every run       | append-only run artifact (status, spend, findings, notes) and the rendered digest                                                                                                                                                              |
| `ot/deepdives/index.json` · `fi/deepdives/index.json`                | every deep-dive | public index: `slug`, `vendor`, optional `kind` (vendor/institution), `lastRun`, optional `level` (solar: IEC 62443 SL-C 1-4; fi: protection 1-4, 1 = highly exposed) + `levelReason` (the one cited sentence justifying it)                   |
| `ot/deepdives/<slug>/latest.json` + run artifacts (same under `fi/`) | every deep-dive | the dossier's pointer and append-only runs; FI subjects are registry-gated (`subjects.ts`)                                                                                                                                                     |
| `ot-internal/channels/*.json`                                        | on change       | buyer channel context (private — an open channel survives deploys)                                                                                                                                                                             |

Findings are entities keyed by CVE id (`cveIds`; url fallback for id-less reports). The
run's merge adds new entities and merge-updates re-reported ones — newest facts win,
`firstSeen` and the id union survive.

## How a run works

Research on the paid web tools; every verified finding commits immediately through the free
`report_finding` tool (write-ahead — a hard kill never loses a committed finding). Two
guards bound a run — the spend cap and the 8-minute research deadline — and a stopped run
floors into an `incomplete` artifact instead of crashing. A floored run (the seller died
during the wrap-up) never publishes: `latest.json` and the deep-dive index keep the last
published state, and a re-run overwrites them again. The final answer is the narrative
plus the run's `advisoryLevel`/`advisoryReason` pair; the deep-dive's carries the
SL-C `level`/`levelReason`. The full rules
(guards, wrap-up phase, WAL, merge semantics, dedupe policy) live in
[AGENTS.md](./AGENTS.md).

## Schedule

- **OT digest** — 1st and 15th of the month, 08:00 UTC. Window: 14 days. (Two literal cron
  events — Scaleway's validator rejects `1,15` step syntax.)
- **FI digest** — 1st and 15th of the month, 09:00 UTC — one hour behind the OT run on
  purpose: both share ONE wallet and channel, and same-minute concurrency broke them on
  2027-01-01 (cumulative-amount mismatch on the FI run's first paid call — the
  channel_busy backoff only covers the seller-side claim lock, not watermark divergence).
  Window: 14 days.

Findings already in the store stay even if a run is missed.

## Deployment

Secrets are set in the Scaleway Console only — never in `serverless.yml` values:
`SCW_ACCESS_KEY` / `SCW_SECRET_KEY` (S3), `OT_DIGEST_BUYER_PRIVATE_KEY` (the shared wallet).
Env overrides: `OT_STORAGE=file` (local dev), `SCW_S3_BUCKET`, `SCW_S3_REGION`.

```bash
npm run deploy    # build + serverless deploy (deploys both functions)
npm run info      # function URL and triggers
npm run logs      # invocation logs
```

Budget: ~9.50 per year at the default caps (26 OT + 12 FI runs) plus the 0.50 escrow. When
the wallet runs dry the first paid call fails with `402 cumulative_exceeds_balance` and a
clear 500 — fund the wallet, don't touch the code.

## Known limitations

- The digest covers what the model finds within the spend cap and the research deadline —
  a research digest, not an exhaustive CVE ingest. The documented fallback is a hybrid with
  a deterministic NVD/KEV fetcher.
- The frontend that reads the store from the browser is
  [risky-bits-atlas](https://codeberg.org/fred-jen/risky-bits-atlas) (riskybitsatlas.eu —
  see its DATA-CONTRACT.md); this repo's own /ot page is retired.
