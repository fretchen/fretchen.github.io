# Security Policy

## Reporting a Vulnerability

Please **do not open a public GitHub issue** for security vulnerabilities.

Report privately via [GitHub Security Advisories](https://github.com/fretchen/fretchen.github.io/security/advisories/new). You will receive a response within 7 days.

---

## Scope

The `growth-agent/` cron function (TypeScript, `@fretchen/agent-kit`, x402 buyer) and its interaction with the `growth-agent/` S3 state and the website's Growth UI. See [../.github/THREAT_MODEL.md](../.github/THREAT_MODEL.md) for the full threat model, asset inventory, and blast radius analysis.

---

## Known Open Issues

Unfixed issues are tracked privately via GitHub Security Advisories where warranted. The table below lists accepted risks without attack-vector detail.

| Area                             | Description                                                                                                                                                                                                                                                             | Severity | Status                                               |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- | ---------------------------------------------------- |
| `content_queue.json` two writers | The cron function and the `growthapi` approval function both write the queue. The agent commits drafts by fresh read-modify-write appends (WAL), so a simultaneous approval write can still be lost — a narrow, pre-existing race (same as the former container agent). | Low      | Accepted — narrow race, self-healing on the next run |

---

## Resolved in the TS port

| Area                                                           | Resolution                                                                                                                                                                                                                                                                            |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pageMeta.ts` outbound fetches (formerly `agent/page_meta.py`) | **Resolved.** Every fetched URL must be `https:` and same-origin (`fretchen.eu` / `www.fretchen.eu`) — `assertAllowedPageUrl` refuses anything else before any request is made, so a compromised registry/sitemap can no longer redirect the agent to e.g. a cloud metadata endpoint. |

---

## Mitigations in Place

- `registry_clean.json` is only written by the agent's own ingest process (S3/local state, not externally writable), and `sitemap.xml` is generated at build time from the site's own static output, every URL same-origin by construction (`website/utils/generateSitemap.ts`).
- The LLM loop can only commit drafts with status `pending_approval` — publishing requires human approval through the growth admin UI (`/growth`), whose mutating actions (`approveDraft`, `rejectDraft`, `updateDraft`) are gated server-side in `scw_js/growth_service.ts` via wallet-signature ownership verification. The model never gets a publish tool.
- The buyer wallet (`GROWTH_AGENT_BUYER_PRIVATE_KEY`) is dedicated and spend-capped (0.25/run); compromise drains only that wallet's balance.
- Channel context (`growth-internal/channels/`) is private by ACL omission.
