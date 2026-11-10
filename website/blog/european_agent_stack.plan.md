# Blog Post Plan: Decentral where I can, European where I must

Filename of the plan/MDX artifacts: `european_agent_stack` (`website/blog/european_agent_stack.mdx`).
The published URL is numeric — the filename is a working name, nothing public.

## Target Audience

- **Primary: blockchain-curious devs** — the audience of `x402_facilitator_imagegen`,
  `x402_llm_open_agent` and `decentral_like` (category `blockchain`). They roughly know
  what x402 and L2s are, but do **not** reliably know the 402 flow details,
  `exact` vs `batch-settlement`, EIP-3009, or the facilitator contract — so the post
  carries a short refresher (below) and links to the earlier posts instead of assuming
  fluency.
- **Secondary: the DIY webdev readers** of `tool_calling_static_site`. One
  plain-language paragraph up front (the buyer is a browser tab, link to the loop
  post); the loop's own evolution (10 hops, research mode) is a link, not a section.
- What the post teaches: one design rule applied layer by layer to a hobby AI stack —
  which layers could be made decentral (payments, identity, reputation), which fell
  back to European providers (model, image model, hosting), where the rule bottoms out
  (a US chain, a US search API) — plus the engineering the rule forced: EURe without
  EIP-3009 (Permit2 settlement), an MCP endpoint, and an edge move away from
  cold-start failures.

## Core Thesis

- One sentence: I build my services by one rule — as decentral as possible, European
  where decentral is not achievable, European where a choice exists inside the
  decentral layer — and this post walks the AI stack layer by layer under that rule,
  showing what it bought, what it cost, and the two places it bottoms out.
- The rule's public origin (continuity, not archaeology): it was already stated in the
  negative in `x402_llm_open_agent` — "I held the money… every message left a public
  trace… it was custom-made" were three violations of it, and the 8004/EURe work is
  the rule extended to layers it had not reached yet: identity, reputation, unit of
  account.
- Why care: every AI-stack discussion treats "where does it run, who holds the money,
  what is the unit, who vouches for you" as afterthoughts. This is a worked,
  layer-by-layer answer with an honest map at the end — including the residues, not a
  sovereignty victory lap. For blockchain-curious readers there is concrete new
  engineering: EURe settles without EIP-3009 via Permit2, an on-chain identity made a
  scanner-visible agent, and cold starts read as a dead agent.

## The moving parts (one short section, up front — per AUTHOR comment 2a)

- 3–4 sentences + links: a buyer in a browser tab (the [tool-loop
  post](../website/blog/tool_calling_static_site.mdx)) pays per call; the sellers are
  the `*-agent.fretchen.eu` endpoints; a facilitator verifies and settles but holds
  no funds; batch-settlement is a bar tab — one deposit, signed vouchers, periodic
  `claimAndSettle()`. Links out: `x402_llm_open_agent`, `x402_facilitator_imagegen`,
  `/x402`. Everything after this section can then use the terms without re-deriving.

## Outline

1. **The rule** (short) — state it plainly in the first paragraph, no metaphor and no
   forward promise: decentral where possible, European where not, and European where a
   choice exists inside the decentral layer. One paragraph of continuity: the
   support-button post was an early instance, the custodial-assistant criticism in
   the x402 post was the rule stated as three complaints, and this post is the rule
   applied further — to identity, reputation, and the unit of account. Name the
   stack briefly (browser buyer, agent sellers, facilitator) or fold into the
   moving-parts section — decide at draft.
2. **The moving parts** — the refresher block above.
3. **Money: the decentral layer, made European** — the payments are the layer the rule
   reached first: x402, non-custodial facilitator, channels, no accounts — decentral,
   already covered by the earlier posts (link, one sentence each, bar-tab vocabulary).
   What is new is the unit of account: USDC (and EURC) are tokens from a US issuer;
   EURe (Monerium, MiCA-regulated euro e-money) is the European choice inside the
   decentral layer. The engineering heart, kept in full: EURe has no EIP-3009, so the
   `transferWithAuthorization` path cannot move it — Permit2 settlement
   (`permit2Authorization` in `exact` and batch-settlement, the 402 advertising
   `eip2612GasSponsoring` so an EURe wallet needs no gas and no pre-approval), the
   18-vs-6 decimals trap (facilitator fee 0.01 EURe is `10¹⁶` atomic units, a
   seller's fee approval `10¹⁸`), the EIP-712 domain (`"Monerium EURe"`, version
   `"1"`). Product side: three parallel price lists (€0.06 / €0.06 / $0.07), set per
   token, never converted; sellers list EURe first on Base
   (`STABLECOIN_PREFERENCE`); buyer defaults to EURe with per-token spend caps
   (`10^decimals`). Limits named in the same paragraph: EURe is still an issuer's
   regulated token, and it lives on Base — a US-company chain (picked up again in §5).
4. **Identity and reachability: the layers the rule newly reached** — identity and
   reputation did not exist before; they were built as decentral layers. Each seller
   serves its own `/.well-known/agent-registration.json` (ERC-8004 registration-v1),
   pointing at an identity registry entry on Base (assistent 97599, search 97600);
   the chat's star ratings are written to an on-chain ReputationRegistry
   (`giveFeedback(agentId, …)`), public and uneditable. The tool that pushed this path
   further is 8004scan — a public scanner that visits registered agents, runs
   checks, and publishes a score; mine started at **5 out of 100**, named concretely
   here. Two findings, kept from the previous plan:
   - **The MCP endpoint exists for the score.** The stateless Streamable HTTP MCP
     endpoint (JSON-response mode) was added to pass 8004scan, not because the
     browser loop needed it — the loop still calls REST. What it returns: any agent
     I do not know can discover and drive the sellers. One scanner lesson: `GET /mcp`
     must answer 405 + `Allow: POST`, not 404, or a health probe reads the endpoint
     as nonexistent.
   - **Cold start read as an unhealthy agent, so the sellers moved to the edge.**
     The Scaleway functions woke slowly; the scanner's probes took the latency as a
     dead agent. Compute is a layer the rule cannot make decentral, so it fell back
     to European providers — and the scanner then forced the choice *within* Europe:
     the Bunny Edge Script twins (`bunny_js/`), single ~397 KB bundle, no cold
     start. The x402 findings, not a porting guide: batch-settlement channel state
     in S3 is shared with the Scaleway twin (same channel tuple), the
     `claimAndSettle()` cron stays on Scaleway because the edge has no cron — the
     channel store is the contract between the runtimes; and the paid-response cache
     hazard (the platform rewrites `no-store` to `no-cache` on a CDN in front of a
     paid endpoint; safe because responses carry no validators). Quick list: 1 MB
     bundle limit, 50-subrequest cap, escaped `X-Payment` header bytes.
5. **The map, and where the rule bottoms out** — a layer-by-layer table (prose
   table, no new component): payments — EURe/USDC via x402 channels (decentral;
   European unit; US-company chain); identity/reputation — ERC-8004 on Base
   (decentral layer, same chain caveat); LLM — Mistral (European fallback);
   image model — FLUX via Black Forest Labs (European fallback); hosting/channels/
   cron — Bunny edge (SK) and Scaleway (FR) (European fallback, scanner-driven
   within it); search — Brave (US residue: no fitting decentral-or-European option).
   The honest reading: the rule bottoms out exactly where no equivalent existed —
   the name of the US chain underneath both "decentral" layers and the US search
   API behind the researching assistant. Scanner scores today (verified 2026-10-31):
   44 and 30, up from 5 — Compliance 94 and Service 59 bought by engineering, while
   Engagement 14 and Momentum 16 sit where engineering cannot help. (This last
   observation is kept short and is trimmable — AUTHOR undecided on comment 5.)
6. **Where that leaves it** (short) — the rule went further than a year ago: the
   money, the identity, the reputation and the unit of account are now on the
   decentral side, the model, the image model and the hosting on the European side,
   and two named residues remain. Invitation: the assistant page, and the two
   8004scan profiles — using the agents, and rating them, moves the one score
   engineering cannot. Links to the earlier posts and `/x402`.

## Interactive Elements

- **Reuse `SequenceDiagram`** for one diagram: the EURe payment path — buyer → seller
  (402, EURe listed first) → Permit2 signature retry → `/verify` → resource + settle,
  seller → facilitator → Base. Mirrors the diagrams in both earlier x402 posts.
- The §5 map is a prose table, not a widget. No new components.

## Tone & Style

- Register: principled first-person essay with the engineering intact — the rule is
  stated, applied layer by layer, and its failures inventoried; findings register
  ("what surprised, what broke, what it cost") inside each layer. Technical depth
  after the moving-parts refresher; code snippets welcome. Closest tone references:
  `x402_llm_open_agent` (the three-complaints passage), `decentral_like` (the
  build-it-and-observe register).
- Vocabulary per the repo's x402 conventions: **buyer / seller (resource server) /
  facilitator**; the facilitator verifies and settles but never holds funds; the
  buyer never talks to the facilitator. `/assistent` and `/imagegen` are buyers —
  check every sentence naming a component and a role together.
- Prose rules (`website/AGENTS.md`): no manufactured suspense — no concede-then-swing,
  no forward promises, no meta-announcements, no withheld reveals; the rule's
  failures and the scanner results are stated where they arise. No metaphors that
  need maintaining (the "report card" framing is gone; 8004scan is named as what it
  is).
- Code: two or three short snippets max — the registration file, the 402 offer
  listing EURe first, the `permit2Authorization` shape. Under ~15 lines each, linked
  to the repo for the rest.
- Length target: ~1,700–2,200 words.

## Sources & Research

- Code as primary source: `shared/chain-utils` → `getSettlementTokens()`,
  `x402_facilitator/README.md` (_EURe via Permit2_, fee decimals, error codes),
  `scw_js/README.md` (_Stablecoins and pricing_, _Known EURe Domain Names_,
  `flux-kontext-pro` / BFL provider), `bunny_js/README.md` (edge findings, channel
  tuple, cache-rewrite observation 2026-10-18), `bunny_js/src/mcp_routes.ts` (the 405
  lesson), `website/hooks/useAgentInfo.ts`, `website/components/FeedbackWidget.tsx`.
- Earlier posts as continuity sources: `x402_llm_open_agent` (the three complaints =
  the rule in the negative; bar-tab vocabulary), `x402_facilitator_imagegen`,
  `decentral_like` (decentral-support precedent), `tool_calling_static_site`
  (courtesy link).
- Standards/docs: x402 spec (docs.x402.org), ERC-8004 (registration-v1, identity
  registry), Monerium EURe docs (MiCA status, Base deployment, 18 decimals, no
  EIP-3009), Permit2, bunny.net Edge Scripts docs.
- **Verified live 2026-10-31** (`connector_web_search.open_url`): 8004scan profiles —
  `https://8004scan.io/agents/base/97599` (overall **43.66**, 2 feedback, average
  4.0/5; breakdown Engagement 14 / Service 59 / Publisher 25 / Compliance 94 /
  Momentum 16; rank #44286) and `https://8004scan.io/agents/base/97600` (overall
  **30**, 0 feedback, rank #45526). The starting score of 5 and the fix-by-fix climb
  need a dated screenshot or scan-history evidence at draft time; re-fetch and date
  every score quoted, they drift.
- Remaining `[TODO: source]`, to verify live before publishing: bunny.net's EU
  provenance (Bratislava), Black Forest Labs' provenance (Freiburg, German), the
  ERC-8004 registry address on Base, Monerium's MiCA licence details. The rule-map
  claims are only as good as these citations.

## Consistency Notes

- The rule thesis must be consistent with the blog's own history, and it is: the
  support button (`decentral_like`) was the rule at small scale; the custodial
  assistant and its three criticisms (`x402_llm_open_agent`) were the rule violated
  and then repaired; this post is the explicit statement plus the extension to new
  layers. Do not claim the rule was always conscious — the honest framing is that
  the posts document it, this one names it.
- Reuse vocabulary exactly: **buyer**, **seller**, **facilitator**, **hop**,
  **voucher**, **bar tab**, **batch-settlement**, `claimAndSettle`,
  `permit2Authorization`, `eip2612GasSponsoring`, `STABLECOIN_PREFERENCE`. The word
  "decentral" (blog spelling, as in `decentral_like`) for the rule; "European" as the
  named fallback; "residue" only for what the rule could not reach.
- `tool_calling_static_site`'s MCP dismissal gets one honest sentence inside §4: the
  endpoint was built for the scanner, and it is defensible because agents I do not
  know can now drive the sellers — the verdict changed because the audience changed.
- Drift-prone numbers (fees, approvals, prices, scores) quoted once, each tied to the
  code file or fetch date that owns it.
- Frontmatter: `title`, `publishing_date` (undated yet), `category: "blockchain"`,
  `secondaryCategory: "ai"`, `description`, `tokenID` omitted until minted, and —
  because the post centers the Base agents — decide the token's chain early: if the
  post token mints on Base the frontmatter **must** carry `network: "eip155:8453"`
  (`website/AGENTS.md` frontmatter rules; omitting it fails the build).
- Title candidates (pick at draft): "Decentral where I can, European where I must —
  my AI stack under one rule" · "One rule for my AI agents: decentral where possible,
  European where not" · "The rule my AI stack has been following all along".
- Frontmatter `description` promises the arc: "My services have long followed one
  rule: as decentral as possible, European where that fails. Here is the AI stack
  walked layer by layer under that rule — euro payments through permissive channels
  and a Permit2 detour, on-chain identities scanned by a machine grader, European
  models and edge hosting — and the two places the rule bottoms out."
