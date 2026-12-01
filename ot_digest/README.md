# OT Digest

Bi-weekly **PV-inverter security digest**, deployed as a **cron-only Scaleway Function**
(Node 22). Each run is an **agentic x402 buyer** — the same shape as the website assistant,
running server-side: the English digest prompt (`agent.ts`, a translation of the Mistral
worker's PV-Sicherheitsalert with a strict-JSON final-answer contract) is executed as a
client-side tool loop against the repo's own deployed sellers:

- `POST https://llm-agent.fretchen.eu/` — Mistral chat completions (`mistral-large-latest`),
  metered per request; the client runs the tool loop
- `GET https://web-agent.fretchen.eu/search?q=…` and `/fetch?url=…` — Brave search / page
  fetch, flat $0.01 per call
- `note_findings` (`shared/notes`) — the assistant's free research notepad, shared with
  `website/`

Payment is a **batch-settlement channel** on Base mainnet (USDC), via the same `@x402/evm` SDK
pattern as `website/utils/x402PaidFetch.ts` and the `notebooks/ot_digest_buyer.ipynb` PoC this
package ports. First paid call opens the channel ($0.50 **escrow deposit** — refundable via
withdraw, _not_ spend); every later call signs an off-chain voucher. **Hard spend cap $0.25
per run**, enforced client-side with a per-call cost ledger. This is the repo's first
_backend_ x402 buyer.

## How a run degrades gracefully

Ported from the website assistant's loop because a budget-limited run must end in an
artifact, not an error:

- **Compaction** (`agent.ts`) — a paid tool's raw result is stubbed two hops after arrival;
  only the notes are re-billed on later hops.
- **Stop & answer** — when the spend cap or hop budget is exhausted, one final no-tools hop
  ("answer now from your notes"), allowed one metered call past the cap.
- **Retry + floor for the 40 s bound** — the LLM twin races the upstream completion at 40 s
  and settles nothing on a timeout, so a timed-out hop is retried once for free; a wrap-up
  that still misses twice is floored (`stoppedAt: "wrap-up-timeout"`) with the notes kept.
- **Listing-URL gate** — findings citing an index page instead of the exact entry are marked
  `urlIsListing` in the artifact, not trusted.

Only hard failures (no buyer key, seller down, unparseable final answer) throw — the
handler logs and returns 500.

## Data layout (bucket `my-imagestore`, region `nl-ams`)

| Key                           | Written   | Contents                                                                            |
| ----------------------------- | --------- | ----------------------------------------------------------------------------------- |
| `ot/findings.json`            | every run | cumulative store `{ updatedAt, findings[] }`, deduped by url                        |
| `ot/digests/<runAt>.json`     | every run | append-only run artifact: status, stop reason, spend, narrative, findings, notes    |
| `ot/digests/<runAt>.md`       | every run | append-only rendered digest — the readable link per run                             |
| `ot-internal/channels/*.json` | on change | the buyer's x402 channel context — **private**, so an open channel survives deploys |

Everything under `ot/` is `public-read` (the website and llms.txt read it from the browser);
`ot-internal/` is private. `findings.json` is served with `cache-control: public, max-age=300`;
digest objects are immutable and cached forever. Reader URL: `getS3BaseUrl() + "ot/findings.json"`
from `@fretchen/s3-utils`.

## Finding schema

```ts
interface DigestFinding {
  title: string;
  source: string; // e.g. "NVD / CISA / Forescout Vedere Labs"
  url: string; // permalink of the exact entry (listing pages are marked urlIsListing)
  date: string; // YYYY-MM-DD of the publication
  weakness: "identity" | "ota" | "cloud" | "local" | "exposure" | "unknown";
  fleetScenario: boolean | "unclear"; // coordinated fleet/blackout scenario conceivable?
  summary: string; // 2-3 sentence assessment
  urlIsListing?: boolean; // set client-side by the listing-URL gate
  firstSeen?: string; // ISO timestamp of the run that added this url
}
```

The store grows unboundedly by design — it is a catalog, nothing is deleted.

## Schedule

`serverless.yml` attaches two literal schedule events to the `otdigest` function —
`0 8 1 * *` and `0 8 15 * *` (1st and 15th, 08:00 UTC; 09:00/10:00 Europe/Berlin depending
on DST). Two literal events instead of `0 8 1,15 * *` because Scaleway's cron validator
rejects the `*/N` step syntax (see the comment in `scw_js/serverless.yml`). The digest window
is 14 days, so a missed run loses at most the narrative of that fortnight — findings
already in the store stay.

## Development

```bash
npm install
npm test              # vitest
npm run check         # lint + format:check + typecheck + test:coverage
npm run build         # tsdown -> dist/
```

`shared/notes` and `shared/s3-utils` are `file:` dependencies: build them first
(CI does; see `test-ot-digest.yml`).

### Local runs (warning: real money)

```bash
npm run dev        # one run against file storage under state/ (gitignored)
npm run dev:live   # one run against real S3
```

Either way the sellers are **paid for real** (bounded by the $0.25 cap) — needs
`OT_DIGEST_BUYER_PRIVATE_KEY` in `.env` (gitignored): a dedicated wallet funded with
**>= $0.50 USDC on Base mainnet** for the escrow. `OT_STORAGE=file` selects `FileStore`
over the S3 store — same switch as analytics' `ANALYTICS_STORAGE`. `dev.ts` is not a build
entry and is never deployed; the deploy zip is `dist/**` only.

## Deployment

Secrets are set in the Scaleway Console only — never in `serverless.yml` values:

| Variable                      | Scope  | Description                                            |
| ----------------------------- | ------ | ------------------------------------------------------ |
| `SCW_ACCESS_KEY`              | secret | Scaleway API / S3 credential                           |
| `SCW_SECRET_KEY`              | secret | Scaleway API / S3 credential                           |
| `OT_DIGEST_BUYER_PRIVATE_KEY` | secret | the dedicated buyer wallet (USDC on Base, x402 buyer)  |
| `OT_STORAGE`                  | env    | `file` selects local storage under `state/` (dev only) |
| `SCW_S3_BUCKET`               | env    | bucket override (default `my-imagestore`, s3-utils)    |
| `SCW_S3_REGION`               | env    | region override (default `nl-ams`, s3-utils)           |

```bash
npm run deploy    # build + serverless deploy
npm run info      # function URL and triggers
npm run logs      # invocation logs
```

Budget: ~$0.25/run x 26 runs/yr = ~$6.50/yr, plus the one $0.50 escrow deposit
(refundable via withdraw). When the wallet runs dry the first paid call fails with
`402 cumulative_exceeds_balance` and the run logs a clear 500 — fund the wallet, don't
touch the code.

## Known limitations

- The digest covers whatever the model finds through search/fetch within 12 hops / 24 tool
  calls — it is a research digest, not an exhaustive CVE ingest. If CVE coverage proves too
  shallow, the documented fallback is a hybrid with a deterministic NVD/KEV fetcher (the
  approach this package replaced; its noise was the reason to go agentic).
- `findings.json` has no website reader yet — the page, assistant tool and llms.txt entry
  are future steps on the same store.
