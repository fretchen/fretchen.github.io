# ot_digest — agent rules

Cron-only Scaleway Function writing the OT security digest to S3. See
[`README.md`](./README.md) for the data layout, schedule, commands and
deployment.

- Secrets (`SCW_ACCESS_KEY`, `SCW_SECRET_KEY`, optional `NVD_API_KEY`) are
  configured in the Scaleway Console only — never in `serverless.yml` values.
- The `ot/` prefix in the bucket is **public-read by design** (the website and
  llms.txt read `ot/findings.json` from the browser). Do not tighten the ACL.
- The function is cron-only: no HTTP endpoint, so no CORS headers (same as
  `analytics/rollup.ts`). If an HTTP endpoint is ever added, the root
  AGENTS.md CORS rule applies.
- The store grows unboundedly by design (catalog semantics) — never add
  deletion/eviction logic.
- `shared/s3-utils` is a `file:` dependency: run `npm run build` there before
  `npm ci`/build here (CI does this in `test-ot-digest.yml`).
- `dev.ts` is a local-run helper, not a tsdown entry — keep it out of
  `tsdown.config.ts` `entry` and out of `serverless.yml`.
