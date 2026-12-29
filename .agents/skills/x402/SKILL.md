---
name: "x402"
description: "Use when: writing or reviewing anything about x402 in this repo — the /x402 pages, blog posts on payments, the facilitator, the paid Scaleway endpoints, the imagegen/assistant buyers, EIP-3009, batch-settlement, or any code touching @x402/fetch, x402_server.ts, or x402_facilitator. Carries the role vocabulary, the repo's role map, and where the official spec lives."
---

# x402 in this repo

Load this **before** writing a sentence, a diagram, or a code change that names an x402 role.
Getting a role backwards is the failure this skill exists to prevent — it has happened, in
published copy on `/x402`.

## The one thing to get right

**Roles are about direction of payment, not about who owns the code.** Everything on this site
is written by the same person, so "my service" tells you nothing about its role. Ask instead:

> Does this thing **pay** (client/buyer), **charge** (resource server/seller), or **verify and
> settle for a seller** (facilitator)?

A browser UI that spends the user's USDC is a **buyer**, even though it is "our page". A
serverless function that returns 402 is a **seller**, even though it is "our backend".

## Official vocabulary

From the spec — use these words, in this order of preference:

| Official term       | Also acceptable here | Never                                                                               |
| ------------------- | -------------------- | ----------------------------------------------------------------------------------- |
| **Client**          | buyer                | "consumer", "payer app"                                                             |
| **Resource server** | seller, server       | "vendor", "merchant" (except the facilitator's own fee code, which uses `merchant`) |
| **Facilitator**     | —                    | "gateway", "processor", "escrow"                                                    |

The facilitator **does not hold funds and is not a custodian**. It verifies signed payloads and
broadcasts transactions on the seller's behalf. Say so; do not imply custody.

**The client never talks to the facilitator.** The resource server does. If a diagram or sentence
has a buyer calling `/verify`, it is wrong.

### The flow

1. Client requests a resource with no payment.
2. Server responds **402** with a `PAYMENT-REQUIRED` header (base64 `PaymentRequired` object).
3. Client signs an authorization and **retries the same request** with a `PAYMENT-SIGNATURE`
   header (base64 `PaymentPayload`). It is a retry, not a separate payment flow.
4. Server POSTs the payload to the facilitator's `/verify`.
5. Server delivers the resource, and POSTs to the facilitator's `/settle`.
6. Server returns the resource plus a `PAYMENT-RESPONSE` header (base64 `SettlementResponse`).

**Schemes** decide _when_ value moves: `exact`, `upto`, `batch-settlement`.

## This repo's role map — verified, not guessed

| Role                         | Component                                          | Deployed as                                                         | Key files                                                                                                                                                                                                                                                                                 |
| ---------------------------- | -------------------------------------------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Client / buyer**           | `website/` — `/imagegen` and `/assistent`          | GitHub Pages                                                        | `hooks/useX402ImageGeneration.ts`, `hooks/useX402Chat.ts` — both use `wrapFetchWithPayment` from `@x402/fetch`                                                                                                                                                                            |
| **Client / buyer (backend)** | `ot_digest/` — the bi-weekly OT digest cron        | Scaleway Function (cron-only)                                       | `ot_digest/buyer.ts` — batch-settlement channel (EURe on Base, USDC fallback — token facts from `@fretchen/chain-utils`), channel context in S3 (`ot-internal/`); agent loop in `ot_digest/agent.ts` buys from the same `*-agent.fretchen.eu` sellers                                     |
| **Resource server / seller** | `scw_js/` (image) + `bunny_js/` (llm, search, mcp) | Scaleway Function + Bunny Edge Scripts                              | image: `scw_js/genimg_x402_token.ts` → `imagegen-agent.fretchen.eu`; llm/search/mcp: `bunny_js/src/llm_routes.ts`, `searchapi_routes.ts`, `mcp_routes.ts` → `llm-agent` / `web-agent` / `mcp-agent.fretchen.eu` (shared `@fretchen/x402-server`, `shared/x402-server/src/x402_server.ts`) |
| **Facilitator**              | `bunny_js/src/facilitator/`                        | Bunny Edge Script (`fretchen-facilitator`, `service="facilitator"`) | `facilitator_routes.ts` — `/verify`, `/settle`, `/supported`, `/x402/fee-quote` at `facilitator.fretchen.eu` (fee disclosure per draft x402#1016/#1015; moved from the retired Scaleway function; the weekly wallet-report cron in `x402_facilitator/` is all that remains there)         |

Plus `scw_js/llm_x402_cron.ts` — a 12-hourly cron that claims and settles accumulated
batch-settlement channels. It is seller-side infrastructure, not a fourth role.

**The trap:** `/imagegen` and `/assistent` are _buyers_. They are the site's own UIs, which makes
them feel like "the product we sell" — but they spend USDC, they do not collect it. The sellers
are the `*-agent.fretchen.eu` endpoints those pages call (image gen on Scaleway; llm, web and MCP on Bunny Edge Scripts — the `bunny_js` twins). `website/pages/x402/buyers/+Page.tsx`
states it plainly: the endpoints are _"consumed on the site by"_ the Image Generator and the
assistant. "Consumed by" identifies the client.

## Where the docs are

Official spec and guides: **https://docs.x402.org** — `core-concepts/http-402` for the flow and
headers, `core-concepts/facilitator` for the facilitator contract. Coinbase's overview:
https://docs.cdp.coinbase.com/x402/welcome. Reference implementation:
https://github.com/coinbase/x402.

Fetch the page rather than recalling it. The spec is young and the header names changed between
v1 (`X-PAYMENT`) and v2 (`PAYMENT-SIGNATURE`); this repo negotiates v2 and accepts v1 as a
fallback (see `genimg_x402_token.ts`).

## Repo-specific facts that are easy to get wrong

- **EIP-712 domain names differ by network.** Mainnet USDC is `"USD Coin"`, testnet is `"USDC"`.
  The verified per-network table is in `scw_js/README.md` → _Adding New Networks_. Never guess one.
- **The batch-settlement recipient gate is an allowance check**: the recipient (`payTo`, not the
  payer) must have `approve()`d the facilitator's wallet for the fee in the settled token; the
  only bypass is `BATCH_SETTLEMENT_TEST_WALLETS`, honored on testnets only (the old manual
  allowlist + NFT-holder branch are retired). See `bunny_js/README.md` → _Facilitator: recipient
  gating_.
- **The facilitator collects a fee** via `transferFrom(merchant, facilitator, fee)`, in the token
  the payment settled in — so the merchant needs one `approve()` **per token** it takes (USDC, and
  EURC on Base). Amounts live only in `website/pages/x402/sellers/`.
- **Three settlement tokens: USDC everywhere, EURC and EURe on Base and Base Sepolia.** They are
  three parallel price lists — every price is set in each token, never converted (see
  `scw_js/README.md` → _Stablecoins and pricing_). On Base the 402 lists EURe first
  (`STABLECOIN_PREFERENCE`); that order is the seller's preference, and the buyer's choice is
  made by its own selector and spend controls. EURe (Monerium, 18 decimals) has no EIP-3009,
  so it is paid via **Permit2** (`exact`'s and batch-settlement's `permit2Authorization`, with
  the 402 advertising `eip2612GasSponsoring`), and the 0.01 facilitator fee is `10¹⁶` atomic
  units, a seller's fee approval `10¹⁸` (1 EURe). Domain `"Monerium EURe"`, version `"1"`.
  Registered in `@fretchen/chain-utils` → `getSettlementTokens()` — the facilitator's fee
  tokens, the sellers' offers, and the website's buyer side (`getSettlementTokens`/
  `findSettlementToken`, default currency EURe with EURC and USDC one toggle away; its
  spend-control cap is per-token, `10^decimals`) all read it. `getStablecoins()` remains
  USDC+EURC only — nothing should read it for EURe. See `scw_js/README.md` → _Stablecoins
  and pricing_ and _Known EURe Domain Names_; the EURe-via-Permit2 implementation lives in
  `bunny_js/src/facilitator/` (end-to-end walkthrough:
  `bunny_js/notebooks/facilitator/x402_exact_permit2.ipynb`).

## Writing about x402 on the site

The page comment at the top of `website/pages/x402/+Page.tsx` sets the content rule, and it holds
for all four x402 pages:

> the hub teaches the concept and routes; any fact that could drift — **fee amount, endpoint URLs,
> approval mechanics** — belongs on exactly one of the two deep pages (`sellers/`, `buyers/`),
> never restated on the hub.

Before publishing any role claim, check it against the table above. If a sentence names a
component and a role together, open the file and confirm which direction the money flows.
