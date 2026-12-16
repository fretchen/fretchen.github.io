# Upstream issue draft — x402-foundation/x402

> Draft of a GitHub issue for the `@x402/evm` batch-settlement **client** SDK, to be filed under
> x402-foundation/x402. Delete this file once filed; the PR description carries the link.
> Repro data is from this site's production, 2026-12-08 → 2026-12-15 (Base mainnet, EURe).
>
> Suggested title: **"batch-settlement client: one missed settle response wedges the cached
> channel record forever — the buyer then re-deposits the floor into an already-funded
> channel, once per session"**

---

## What happened, in plain words

Picture the client SDK as someone who keeps a little notebook about each payment channel:
how much escrow it holds, how much it has been charged. Before every paid call, the SDK
looks in the notebook — and _only_ the notebook — to decide whether to ask the user to sign
a new deposit. It never checks the actual account on the chain, unless the notebook page is
missing entirely.

The account, meanwhile, sends a fresh statement after every payment: each settle response
carries the server's view of the channel, including the real on-chain balance. The SDK
throws that statement away without reading it.

And one more catch turns "stale" into "stuck forever": when a number on the statement
doesn't match the notebook's own arithmetic, the SDK discards the _whole_ update — including
the balance correction it would otherwise have written.

Put together, this is a loop that runs on its own:

1. One settle response is missed — a tab closed early, a failed request, anything. The
   notebook's cumulative-charge figure is now behind the server's.
2. Every settle response after that fails the notebook's arithmetic check, so nothing is
   ever written to the notebook again. The balance freezes along with the cumulative.
3. Next session: the notebook says "no funds", the channel on-chain holds 5.28 EURe, the
   user gets a wallet prompt and signs a fresh 0.5 EURe deposit into the already-funded
   channel.
4. The deposit's own settle response is discarded by the same check (the cumulative is
   _still_ behind), so the notebook still says "no funds" — and the next session repeats
   step 3.

## What we saw on-chain (Base mainnet, EURe)

Between Dec 8 and Dec 15, 2026, one of our test wallets
(`0xC794D9F8159fd667De2d530D2c512Fd46eb67fA7`) made **13 deposits of exactly 0.5 EURe** into
the x402BatchSettlement escrow (`0x4020074e9dF2ce1deE5A9C1b5c3f541D02a10003`) — all onto
**one** channel (`0xa459c6723630cffea2cfe94a607f14c3875ce47d3ac1a93bf5d6819741003298`) that
already held 5.28 EURe. The last deposit's `Deposited` event shows `amount: 0.5`,
`newBalance: 5.783859`
([tx `0x52720a…`](https://base.blockscout.com/tx/0x52720a4a647f06928737ac6853ef0a36f37aaa2ef8acb4c779b025da84209810/logs)).
Our per-call prices are search 0.01, fetch 0.001, per-message ceiling ~0.003 — the escrow
covered hundreds of calls, and actual usage in the window was 0.049–0.240 EURe per refunded
cycle. The wallet ended at 0.216 EURe, the user gets a pointless signature prompt per
session, and ~5.78 EURe sits locked (recoverable via refund or `withdraw` — a lockup bug, not
a loss bug). The charges themselves kept working the whole time, which is exactly why
nothing else noticed: the _vouchers_ were valid, only the cached `balance` was wrong.

We have hit this class twice before in our own caches (a zeroed record once produced one
$0.50 deposit per message), so we went looking for where it comes from.

## The three parts that mess this up

We verified the relevant code is **identical in @x402/evm 2.29, 2.31, 2.33, and 2.34.0**
(batch-settlement client, `createPaymentPayload` / `updateChannelFromSettle` /
`processPaymentResponse` in the published builds):

1. **The top-up decision never asks the chain.** `createPaymentPayload` decides from
   `storage.get(channelId).balance`: `needsInitialDeposit = !balance || balance === "0"`,
   `needsTopUp = maxClaimableAmount > balance`. `recoverChannel` — which _does_ read the
   chain — runs only when the record is entirely missing. An existing-but-wrong record
   never triggers it.

2. **The only writer for `balance` ignores the balance it is sent, and drops the whole
   update on one mismatch.** `updateChannelFromSettle` computes
   `next.balance = previous.balance + depositAmount` and never reads `channelState.balance`,
   even though the server includes its on-chain-synced channel state in every settle
   response. And if
   `server.chargedCumulativeAmount !== previous.chargedCumulative + chargedAmount`, it
   returns early — discarding the balance write too. One missed response therefore freezes
   the cumulative, which makes every _later_ response mismatch as well, which keeps the
   balance frozen. The record cannot heal itself; the loop above is the direct consequence.

3. **Nothing else notices.** The corrective-402 path (`processCorrectivePaymentRequired`)
   handles only `cumulative_amount_mismatch` and `cumulative_amount_below_claimed`. A
   stale-low balance produces perfectly valid vouchers — the server is happy, the client is
   wrong — so no recovery ever fires. The only symptom is the user signing deposits nobody
   needed.

## What we suggest

1. In `updateChannelFromSettle`: read `channelState.balance` and repair the cached balance
   to it — the server already sends it, it is the authoritative figure, and it is free. On
   a cumulative mismatch, adopt the server's cumulative (the mismatch means the local copy
   is behind — exactly the case where healing matters) or at minimum never let the
   cumulative check block the balance repair.
2. In `createPaymentPayload`: when the cached record says a deposit is needed, check the
   channel's on-chain balance before signing — the `readContract` dependency already exists
   for recovery, and `recoverChannel` already contains the read.
3. Or, at minimum, document `depositStrategy` returning `false` as the sanctioned way for
   an application to veto a deposit — that is the lever we are using locally (below), and
   today it is undocumented.

## Our workaround (works, but the app is doing the SDK's bookkeeping)

We override `depositStrategy` in both our buyers: when the SDK asks us to size a deposit, we
first read the channel's on-chain state (`readChannelBalanceAndTotalClaimed`). If the
on-chain balance covers the pending cumulative, we repair our cached record and return
`false` — the SDK then builds a voucher-only payload and no deposit is signed. On RPC
failure we fail open and let the deposit proceed. We'll gladly delete this once the SDK
heals its own cache.

## Environment

`@x402/evm` 2.29 / 2.31 / 2.33 / 2.34.0 (verified identical in the relevant paths) · Base
mainnet · EURe (Monerium, 18 decimals, Permit2 deposit flow) · x402BatchSettlement at
`0x4020074e9dF2ce1deE5A9C1b5c3f541D02a10003` · durable client storage (localStorage / S3).
With the default in-memory storage the wedge self-heals on every restart — which may be why
this hides in demos and only bites in production.
