# @fretchen/x402-server

The single source of the seller-side x402 core shared by `scw_js` (Scaleway, Node) and
`bunny_js` (Bunny Edge Scripts, Deno): both packages depend on it as a `file:` dependency
and import from the package root — there are no per-package copies of these modules anymore.

## What lives here

| Module                                             | Contents                                                                                                                                                                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `x402_server.ts`                                   | Resource-server construction, payment-requirement builders (incl. the batch-settlement 402 and the exact alternative), 402/settlement response helpers, channel-lock release (`releaseLock`), fee-config fetch                       |
| `x402_channel_storage.ts` / `x402_channel_sync.ts` | S3-backed batch-settlement channel records and on-chain resync (used by the sellers and by `scw_js`'s `llmx402cron`)                                                                                                                 |
| `stablecoin_pricing.ts`                            | The per-network stablecoin price registry (USDC everywhere; EURC/EURe on Base)                                                                                                                                                       |
| `fee_config.ts`                                    | The facilitator fee model (`facilitatorFeeFor` per-token math) — import-light by design so tests can use the real one under mocks                                                                                                    |
| `headers.ts`                                       | `EXPOSED_X402_HEADERS` — the one spelling of the x402 headers CORS must expose                                                                                                                                                       |
| `logger.ts`                                        | Logger bridge: the moved modules log through a facade; each runtime registers its own logger via `setX402ServerLogger()` (subpath export `@fretchen/x402-server/logger`, so test mocks of the package root don't break registration) |

## Commands

Same shape as the other `shared/` packages:

```bash
npm install
npm run build        # tsc -p tsconfig.build.json → dist/
npm run check        # eslint + prettier + vitest --coverage
```

Build order matters (root AGENTS.md → Commands): `chain-utils` → `s3-utils` →
**`x402-server`** → `notes` → `agent-kit`, before rebuilding any dependent package.
`bunny_js` bundles it with tsdown like any other dependency; the Deno edge runtime never
sees the Node-only logger because `logger.ts` is a plain facade.

## AGENTS.md

See the root [AGENTS.md](../../AGENTS.md) — the x402 payment rules (role map, OpenAPI
strictness, EIP-712 domain names) apply to everything in here.
