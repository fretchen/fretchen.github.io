# shared/agent-kit — agent rules

The shared backend-agent kit used by `ot_digest/` and (in a later PR) the `growth-agent/`
port. See [`README.md`](./README.md) for the module contract and a usage sketch.

- **Build before dependents:** this is a local file dependency (`"file:../shared/agent-kit"`),
  and it depends on the other local packages. Build in order — `chain-utils` → `s3-utils` →
  `notes` → `agent-kit` — before any dependent's `npm ci` (CI does this in
  `test-agent-kit.yml` / `test-ot-digest.yml`).
- **`prompts/fragments/` is a compile-time asset, not runtime code:** the `.md` fragments are
  read by the dependents' `compile-prompt.mts` scripts (via the repo-relative path, never via
  node_modules) to resolve `{{> name}}` includes in their `prompts/*.md`. `files: ["dist"]` keeps
  them out of the published package; do not import them from `src/`.
- **Secrets never in files.** The buyer private key arrives via the caller's env/Scaleway
  secret; the kit takes it as a `createBuyer` option and never reads an env var itself.
- **The buyer wallet is dedicated** — never the sellers' `payTo` agent wallet, never a
  personal key. One wallet per agent, one channel, persisted under the caller's
  `channelPrefix` (private by ACL omission).
- **Spend caps are contract, not tuning knobs:** the deposit floor (0.50) and the per-run
  spend cap (0.25) are whole units of the paid token, chosen per run from the wallet's
  balances (EURe preferred, USDC fallback). Token facts come from
  `@fretchen/chain-utils` — EURe has 18 decimals; a 6-decimal figure silently vetoes it or
  misreads it by 10^12. Callers may override the caps per agent (e.g. an env var for cheap
  local runs); changing the defaults needs the user's explicit say-so.
- **The kit stays agent-agnostic:** no digest/growth vocabulary in `src/`. Agent-specific
  texts (task message, wrap-up message and floors, finding schema) arrive via `AgentDeps`;
  storage prefixes and ACL `PutOpts` arrive via `createStore`/the call sites.
- The undici `maxHeaderSize` raise (128 KiB) is a module side effect of importing the buyer —
  the sellers' 402 `PAYMENT-REQUIRED` header does not fit Node's 16 KiB default. Keep it at
  module top, and keep `test/headers.test.ts` proving it.
- Cron-only agents have no HTTP endpoint → no CORS headers.
