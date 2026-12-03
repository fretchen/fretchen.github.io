# @fretchen/notes

The research notepad (`note_findings`) shared by every agentic x402 buyer in this repo: the
website assistant's web research (via `website/utils/toolLoop.ts`) and the `ot_digest` cron
agent. Pure TypeScript, zero dependencies — the tool definition, `readFindings` (what was
noted) and `validateFindings` (was a batch usable). Free and local by design: the notes live
in the conversation as the tool call's own arguments, so this module stores nothing.

## Build before dependents

Local `file:` dependency — run `npm run build` here before installing/rebuilding any
dependent package (`website/`, `ot_digest/`). CI does this per package.

```bash
npm install
npm run check   # lint + format + test:coverage
npm run build   # tsc -> dist/
```
