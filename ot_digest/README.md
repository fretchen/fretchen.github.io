# OT Digest

Bi-weekly security digest for networked solar inverters (OT), deployed as a
**cron-only Scaleway Function** (Node 22). Every run fetches the NVD API 2.0
for a small watchlist of inverter vendors plus the CISA KEV catalog, verifies
each projection against its raw response, merges the delta into a store, and
writes public-read JSON to Scaleway S3. No HTTP endpoint, no PRs, no git
state — S3 is the persistence.

## Data layout (bucket `my-imagestore`, region `nl-ams`, prefix `ot/`)

| Key                       | Written   | Contents                                                  |
| ------------------------- | --------- | --------------------------------------------------------- |
| `ot/findings.json`        | every run | the full store `{ updatedAt, findings[] }`, overwritten   |
| `ot/digests/<runAt>.json` | every run | append-only per-run object: delta + verification discards |

Both are `public-read` with JSON content type. `findings.json` is served with
`cache-control: public, max-age=300`; digest objects are immutable and cached
forever. The reader URL is `getS3BaseUrl() + "ot/findings.json"` from
`@fretchen/s3-utils`, e.g. `https://my-imagestore.s3.nl-ams.scw.cloud/ot/findings.json`.

## Finding schema

```ts
interface Finding {
  id: string; // CVE id
  source: "nvd";
  title: string; // first sentence of the EN description
  vendor: string; // one of WATCHED_VENDORS in nvd.ts
  published: string; // ISO date from NVD
  firstSeen: string; // ISO timestamp of the run that added it
  cvss: { score: number; severity: string } | null; // v3.1 > v3.0 > v2
  kev: boolean; // in the CISA KEV catalog at run time
  references: string[]; // max 3
}
```

The store grows unboundedly by design — it is a catalog, nothing is deleted.

## Schedule

`serverless.yml` attaches two literal schedule events to the `otdigest`
function — `0 8 1 * *` and `0 8 15 * *` (1st and 15th, 08:00 UTC; 09:00/10:00
Europe/Berlin depending on DST). Two literal events instead of `0 8 1,15 * *`
because Scaleway's cron validator rejects the `*/N` step syntax (see the
comment in `scw_js/serverless.yml`). The NVD query window is 120 days (the API
maximum), so a missed run never loses findings.

## Development

```bash
npm install
npm test              # vitest
npm run check         # lint + format:check + typecheck + test:coverage
npm run build         # tsdown -> dist/
```

### Local runs

```bash
npm run dev        # one run against file storage under state/ (gitignored)
npm run dev:live   # one run against real S3 (needs SCW_ACCESS_KEY/SCW_SECRET_KEY in .env)
```

`OT_STORAGE=file` selects `FileStore` over the S3 store — same switch as
analytics' `ANALYTICS_STORAGE`. `dev.ts` is not a build entry and is never
deployed; the deploy zip is `dist/**` only.

## Deployment

Secrets (`SCW_ACCESS_KEY`, `SCW_SECRET_KEY`, optional `NVD_API_KEY`) are set in
the Scaleway Console only — never in `serverless.yml` values. `NVD_API_KEY`
raises the NVD rate limit from 5 to 50 requests per 30 s; without it the run
sleeps 7 s between vendor calls (~90 s total, fine at this cadence).

```bash
npm run deploy    # build + serverless deploy
npm run info      # function URL and triggers
npm run logs      # invocation logs
```

## Environment variables

| Variable         | Scope  | Description                                             |
| ---------------- | ------ | ------------------------------------------------------- |
| `SCW_ACCESS_KEY` | secret | Scaleway API / S3 credential                            |
| `SCW_SECRET_KEY` | secret | Scaleway API / S3 credential                            |
| `NVD_API_KEY`    | secret | optional; NVD rate-limit bump                           |
| `OT_STORAGE`     | env    | `file` selects local storage under `state/` (dev only)  |
| `SCW_S3_BUCKET`  | env    | bucket override (default `my-imagestore`, via s3-utils) |
| `SCW_S3_REGION`  | env    | region override (default `nl-ams`, via s3-utils)        |

## Known limitations

- NVD `keywordSearch` is full-text, not vendor-scoped — some noise is expected;
  the digest is a review surface, not a classifier.
- NVD pagination (`resultsPerPage=2000`) is not implemented; exceeding it logs
  a warning in the run log.
