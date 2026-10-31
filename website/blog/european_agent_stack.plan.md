# Blog Post Plan: A European agent stack — on-chain identity, edge reachability, euro money

Proposed slug: `european_agent_stack` (final `website/blog/european_agent_stack.mdx`)

## Target Audience

- **Primary: blockchain devs** — the audience of `x402_facilitator_imagegen` and
  `x402_llm_open_agent` (category `blockchain`). They know EIP-3009, Permit2, L2s,
  payment channels, and the 402 flow; the post does not re-teach those. What it teaches:
  what an external agent scanner (8004scan) actually grades and what that forced
  (ERC-8004 identity, an MCP endpoint, an edge runtime), and EURe as a settlement token
  (MiCA euro e-money, Monerium, Base, 18 decimals, **no EIP-3009**) and the Permit2
  path that fact requires.
- **Secondary: the DIY webdev readers** of `tool_calling_static_site`. One
  plain-language paragraph up front (the buyer is a browser tab, link to the loop
  post); the loop's own evolution (10 hops, research mode) is a link, not a section.
- What the primary reader already knows: the 402/verify/settle flow, `exact` vs
  `batch-settlement`, the facilitator contract (no custody), USDC's EIP-3009
  `transferWithAuthorization`.
- What they do NOT know: what a real ERC-8004 deployment must serve to pass a scanner,
  why an edge move was a *health* fix, and whether a euro-native stablecoin works as an
  x402 settlement token (yes — but through a second scheme).

## Core Thesis

- One sentence: making my hobby agents look like first-class on-chain agents was driven
  by one external grader — 8004scan scored them 5 out of 100, and everything this post
  reports (ERC-8004 registration, the MCP endpoint, the Bunny edge move away from
  Scaleway cold starts) was built to raise it to 44 and 30 — while the money layer,
  already non-custodial through x402, was made European where I had the choice: EURe as
  the MiCA-regulated euro unit of account.
- Why care: 8004scan is the first concrete consumer of ERC-8004, and its scorecard is a
  requirements document nobody wrote down — cold starts read as dead agents, a missing
  MCP endpoint reads as undrivable. Plus the first worked answer to "can an x402 stack
  settle in euros?" (yes, via Permit2, because EURe has no EIP-3009).

## Outline

1. **The setup: a report card nobody wrote down** (short) — recap in one paragraph with
   a link: the buyer is a browser tab (the tool-loop post), the sellers are
   `*-agent.fretchen.eu`, the facilitator verifies and settles. Then the driver:
   8004scan scans agent endpoints and publishes a score, and mine started at **5 out
   of 100**. The post is what the report card forced — and, in parallel, the European
   choices I made where a choice existed. State both threads here, plainly.
2. **Identity: ERC-8004, graded** — each seller serves its own
   `/.well-known/agent-registration.json` (registration-v1), pointing at an identity
   registry entry on Base (assistent 97599, search 97600); the chat's star ratings are
   written to an on-chain ReputationRegistry (`giveFeedback(agentId, …)`), public and
   immutable — anyone can read them on the agent's 8004scan profile, nobody can edit
   them afterwards. Report format: which fields the site reads live (`useAgentInfo`),
   and the honest cost-benefit: the identity is real and machine-readable, and the
   reputation has actual teeth because it cannot be rewritten.3. **What the scanner saw: reachability** — two scanner findings that drove real
   engineering:
   - **The MCP endpoint exists for the score.** The stateless Streamable HTTP MCP
     endpoint (JSON-response mode) was added to pass 8004scan, not because my browser
     loop needed it — the loop still calls plain REST. What it gives in return: any
     agent I do not know can discover and drive the sellers. One scanner lesson in
     detail: `GET /mcp` must answer 405 + `Allow: POST`, not 404, or a health probe
     reads the endpoint as nonexistent.
   - **Cold start read as unhealthy, so the sellers moved to the edge.** The Scaleway
     serverless function woke slowly; 8004scan's health probes saw the wake-up latency
     and marked the agent unhealthy. The fix was the Bunny Edge Script twins
     (`bunny_js/`) — same sellers, single ~397 KB bundle, no cold start. The x402
     findings from the move, not a porting guide: batch-settlement channel state in S3
     is **shared** with the Scaleway twin (same channel tuple), the cron that runs
     `claimAndSettle()` stays on Scaleway because the edge has no cron — the channel
     store is the contract between the two runtimes. Plus the paid-response cache
     hazard: the platform rewrites `Cache-Control: no-store` to `no-cache` on a CDN in
     front of a paid endpoint; safe only because responses carry no validators, so
     every hit is an origin fetch. Quick list of remaining edge facts (1 MB limit,
     50-subrequest cap, non-latin1 `X-Payment` header bytes escaped).
4. **Money: European where the choice existed** — open with the honest distinction:
   the payments were already *decentral* — x402, non-custodial facilitator, payment
   channels, no accounts — but the unit of account was still a dollar coin from a US
   issuer. EURe (Monerium, MiCA-regulated euro e-money) changes the unit, not the
   architecture. The sovereignty case stated plainly, limits included in the same
   paragraph (EURe still has an issuer; sovereign ≠ trustless). Then the engineering:
   EURe has no EIP-3009, so the `transferWithAuthorization` path cannot move it —
   Permit2 settlement (`permit2Authorization` in `exact` and batch-settlement, the 402
   advertising `eip2612GasSponsoring` so an EURe wallet needs no gas and no
   pre-approval), the 18-vs-6 decimals trap (facilitator fee 0.01 EURe is `10¹⁶` atomic
   units, a seller's fee approval is `10¹⁸`), the EIP-712 domain (`"Monerium EURe"`,
   version `"1"`). Product side: three parallel price lists (€0.06 / €0.06 / $0.07),
   set per token, never converted; sellers list EURe first on Base
   (`STABLECOIN_PREFERENCE`); buyer defaults to EURe with per-token spend caps
   (`10^decimals`).
5. **Where that leaves it** — the scores today (verified 2026-10-31): 97599 at **44**,
   97600 at **30** — up from 5, and the breakdown is the punchline: engineering bought
   **Compliance 94** and **Service 59**, while **Engagement 14**, **Momentum 16** and
   **Publisher 25** cannot be engineered — they need real use and real feedback. The
   on-chain rating widget is the one remaining lever, and a reader who rates the agent
   after chatting is doing more for the score than any deploy did. So the close is the
   stack plus its honest ceiling: a buyer in a tab paying a cent per search in EURe,
   sellers on a European edge runtime with on-chain identities and public reputations, a
   facilitator that verifies and settles but holds nothing, a cron that still lives in
   France — and the two places the choices could not be European: the registry sits on
   Base, a US-company chain, and EURe is still a regulated issuer's token. Links: the
   assistant page, the two earlier x402 posts, `/x402`, the two 8004scan profiles.

## Interactive Elements

- **Reuse `SequenceDiagram`** for one diagram: the EURe payment path — buyer → seller
  (402, EURe listed first) → Permit2 signature retry → `/verify` → resource + settle,
  seller → facilitator → Base. Mirrors the diagrams in both earlier x402 posts.
- Optional second diagram: the 8004scan loop (probe → registration file → identity
  registry → score) — only if it teaches something the text cannot; otherwise cut.
- No new components.

## Tone & Style

- Register: technical, like `x402_facilitator_imagegen` and `x402_llm_open_agent` —
  code snippets welcome, no re-teaching of EIP-3009/Permit2 basics. First-person
  findings: what the scanner marked, what surprised, what it cost.
- Vocabulary per the repo's x402 conventions: **buyer / seller (resource server) /
  facilitator**; the facilitator verifies and settles but never holds funds; the buyer
  never talks to the facilitator. `/assistent` and `/imagegen` are buyers — check every
  sentence naming a component and a role together.
- Code: two or three short snippets max — the registration file, the 402 offer listing
  EURe first, the `permit2Authorization` shape. Under ~15 lines each, linked to the
  repo for the rest.
- Prose rules: no concede-then-swing, no withheld reveals. The scanner findings and
  the sovereignty limits are stated in the sentence that raises them, not saved for a
  closing reveal.
- Length target: ~1,500–2,000 words, comparable to `x402_llm_open_agent`.

## Sources & Research

- Code as primary source: `bunny_js/src/mcp_routes.ts` (the 405 lesson, the 8004scan
  health-probe account), `bunny_js/README.md` (edge findings, channel tuple, trial
  matrix, cache-rewrite observation 2026-10-18), `website/hooks/useAgentInfo.ts` and
  `website/components/FeedbackWidget.tsx` (ERC-8004 identity + reputation),
  `x402_facilitator/README.md` (_EURe via Permit2_, fee decimals, error codes),
  `shared/chain-utils` → `getSettlementTokens()`, `scw_js/README.md` (_Stablecoins and
  pricing_, _Known EURe Domain Names_).
- Standards/docs: x402 spec (docs.x402.org), ERC-8004 (registration-v1, identity
  registry), Monerium EURe docs (MiCA status, Base deployment, 18 decimals, no
  EIP-3009), Permit2, bunny.net Edge Scripts docs.
- **Verified live 2026-10-31** (`connector_web_search.open_url`): 8004scan profiles —
  `https://8004scan.io/agents/base/97599` (overall **43.66**, 2 feedback, average
  4.0/5; breakdown Engagement 14 / Service 59 / Publisher 25 / Compliance 94 /
  Momentum 16; rank #44286, registered ~26 days before) and
  `https://8004scan.io/agents/base/97600` (overall **30**, 0 feedback, rank #45526).
  The starting score of 5 and the fix-by-fix climb (user's account: 5 → 30/42, now 44)
  needs a dated screenshot or scan-history evidence at draft time; quote the breakdown
  with the fetch date, as it drifts.
- Remaining `[TODO: source]`: EURe's Base deployment address, Monerium's MiCA licence
  details, bunny.net's EU provenance (Bratislava) if the "European infrastructure"
  claim is made explicitly.

## Consistency Notes

- Companion posts: `x402_llm_open_agent` (reuse "bar tab", "voucher",
  `claimAndSettle()`; link, do not re-derive) and `x402_facilitator_imagegen` (the
  402/verify/settle choreography and diagram style). This post extends the pair with
  the identity/reachability layer and the third settlement token; category
  `blockchain`, secondaryCategory `ai`, matching both.
- `tool_calling_static_site` is a courtesy link for the secondary audience; its arc is
  not the through-line. Its MCP dismissal gets one honest sentence inside §3: the
  endpoint was built for the scanner, and the reason it is defensible is agents I do
  not know — the verdict changed because the audience changed.
- Terminology to reuse exactly: **buyer**, **seller**, **facilitator**, **hop**,
  **voucher**, **bar tab**, **batch-settlement**, `claimAndSettle`,
  `permit2Authorization`, `eip2612GasSponsoring`, `STABLECOIN_PREFERENCE`.
- Drift-prone numbers (fees, approvals, prices) quoted once, each tied to the code file
  that owns it, dated.
- Frontmatter `description` promises the arc: "8004scan graded my AI agents — identity,
  reachability, endpoints — and the report card forced an ERC-8004 registration, an MCP
  endpoint, and a move off cold-starting Scaleway functions to an edge runtime. In
  parallel, the money went euro-native: EURe, the MiCA-regulated e-money that has no
  EIP-3009 and settles through Permit2."
