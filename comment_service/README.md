# Comment Service

Serverless blog comment backend for [fretchen.eu](https://www.fretchen.eu).  
Deployed as a **Scaleway Function** (Node 22) – comments are stored as JSON objects in Scaleway S3 and an email notification is sent via Scaleway TEM on every new submission.

## Features

| Feature                     | Details                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Anonymous comments**      | No login required; optional display name (default "Anonymous")                                                                                                                                                                                                                                                                                                                                                                       |
| **Honeypot spam detection** | Hidden `website` field **plus sitemap canary** – submissions to pages not in the official `sitemap.xml` (or with the hidden field filled) are stored with `suspectedAgent: true` under an `agent-` key marker, capped at 100 stored per page (further ones get 201 but are not stored — still logged); GET fetches only the newest 10 per page (key-marker filtered, bounded read cost). Fails open if the sitemap cannot be fetched |
| **Agent intel**             | Flagged comments carry a capped `agentMeta` block (user-agent, IP header, selected request headers, honeypot value, ≤ 1 KB) and emit a full-header `suspected-agent` log line — queryable via `observability/scripts/logs.ts`                                                                                                                                                                                                        |
| **Rate limiting**           | 3 comments / minute / IP (in-memory, resets on cold start)                                                                                                                                                                                                                                                                                                                                                                           |
| **Email notification**      | Via Scaleway Transactional Email for human comments only; suspected-agent posts are logged, not emailed                                                                                                                                                                                                                                                                                                                              |
| **Input sanitisation**      | HTML tag stripping, length limits (name 100, text 2 000 chars)                                                                                                                                                                                                                                                                                                                                                                       |

## API

**Base URL** `https://comments.fretchen.eu`

### `GET /?page=/blog/my-post`

Returns `{ comments: Comment[] }` sorted oldest-first.

### `POST /`

```json
{ "name": "Alice", "text": "Great post!", "page": "/blog/my-post" }
```

Returns `201` with `{ comment: Comment }`. The response exposes only the public fields
(`id`, `name`, `text`, `page`, `timestamp`) — `suspectedAgent` and `agentMeta` are stored
server-side only, so a flagged poster cannot tell from the response that it was flagged.
`GET` returns `suspectedAgent` (for the 🤖 badge) but never `agentMeta`.

### `OPTIONS /`

CORS preflight (origin `https://www.fretchen.eu`).

## Development

```bash
npm install
npm test              # run tests (vitest)
npm run test:coverage # with coverage report
npm run lint          # eslint
npm run build         # tsdown → dist/
```

## Deployment

Secrets (`SCW_ACCESS_KEY`, `SCW_SECRET_KEY`, `NOTIFICATION_EMAIL`, `TEM_PROJECT_ID`) must be set in the Scaleway Console.

```bash
npm run deploy        # serverless deploy
```

## Environment variables

| Variable             | Scope  | Description                         |
| -------------------- | ------ | ----------------------------------- |
| `SCW_ACCESS_KEY`     | secret | Scaleway API / S3 credential        |
| `SCW_SECRET_KEY`     | secret | Scaleway API / S3 credential        |
| `NOTIFICATION_EMAIL` | secret | Recipient for comment notifications |
| `TEM_PROJECT_ID`     | secret | Scaleway TEM project ID for emails  |
