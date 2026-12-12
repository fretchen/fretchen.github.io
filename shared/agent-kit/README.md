# @fretchen/agent-kit

The maximal code shared between this repo's **backend cron agents** — `ot_digest/` today, the
`growth-agent/` port next. A backend agent is an **x402 client (buyer)**: it runs a tool loop
against the paid LLM seller (`llm-agent.fretchen.eu`) and pays the web seller
(`web-agent.fretchen.eu`) per `search_web`/`fetch_url` call, through one batch-settlement
channel on Base (EURe preferred, USDC fallback). The sellers are the resource servers; the
facilitator only verifies/settles for them — the buyer never talks to it.

Pure TypeScript, Node 22. Four modules, one barrel:

| Module        | Exports                                                                                                                                                                                       |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `store.ts`    | `KeyValueStore`, `PutOpts`, `S3Store`, `FileStore`, `createStore({ backend, fileDir?, prefix? })`, `PRIVATE_PUT_OPTS`, `channelKey`                                                           |
| `buyer.ts`    | `createBuyer`, `Buyer`, `PaidFetch`, `StoreChannelStorage`, `SpendLedger`, `selectBuyerToken`, `NETWORK`, `DEPOSIT_FLOOR`, `SPEND_CAP`                                                        |
| `loop.ts`     | `runAgent(deps)`, `AgentDeps<F>`, `RunResult<F>`, message types, compaction + wrap-up mechanics, `RESEARCH_DEADLINE_MS`, `MAX_WRAPUP_HOPS`, `MAX_WRAPUP_FETCHES`                              |
| `webtools.ts` | `PAID_TOOLS` (`search_web`, `fetch_url`), `makeWebExec({ fetchWithPayment, sellerUrl, ledger?, toolResultChars? })`, `TOOL_RESULT_CHARS`                                                      |
| `sellers.ts`  | `wrapSellerFetch(buyer)` (402 self-healing paid fetch: channel_busy backoff, stale-record reset-once), `makeLlmChat({ sellerUrl, model, fetchWithPayment, ledger })`, `CHANNEL_BUSY_WAITS_MS` |
| `parse.ts`    | `parseFinal`, `FinalAnswer`                                                                                                                                                                   |

## Build before dependents

Local `file:` dependency — and it depends on the other local packages. Build the shared
packages **in this order** before `npm ci`/build of any dependent (CI does the same):

```bash
(cd shared/chain-utils && npm ci && npm run build)
(cd shared/s3-utils   && npm ci && npm run build)
(cd shared/notes       && npm ci && npm run build)
(cd shared/agent-kit   && npm ci && npm run build)
```

(`file:` deps are snapshotted into `node_modules` at install time, so a dependency's `dist/`
must exist before the dependent's `npm ci`.)

```bash
npm install
npm run check   # lint + format + test:coverage
npm run build   # tsc -> dist/
```

## Usage sketch (a backend cron agent)

```ts
import {
  createStore,
  createBuyer,
  SpendLedger,
  makeWebExec,
  runAgent,
  type KeyValueStore,
  type AgentDeps,
} from "@fretchen/agent-kit";

const store: KeyValueStore = createStore({
  backend: process.env.MY_AGENT_STORAGE === "file" ? "file" : "s3", // dev vs prod
  prefix: "growth-agent/", // optional namespace; the digests use full keys instead
});
const buyer = await createBuyer({
  privateKey: process.env.MY_AGENT_BUYER_PRIVATE_KEY!, // dedicated wallet, Scaleway secret
  store,
  channelPrefix: "my-agent-internal/channels/", // private channel context
});
const ledger = new SpendLedger(buyer.storage, buyer.token); // per-run spend, cap 0.25 default

const execTool = makeWebExec({
  fetchWithPayment: buyer.fetchWithPayment,
  sellerUrl: "https://web-agent.fretchen.eu",
  ledger,
});
const run = await runAgent({
  chat, // one metered hop against https://llm-agent.fretchen.eu (POST /, tools forwarded)
  execTool, // paid web tools
  spendCapped: () => ledger.spendCapped(),
  taskMessage: `Research the last 7 days ending ${today}. Use search_web and fetch_url.`,
  systemPrompt: myFilledSystemPrompt,
  findingTool, // optional free commit tool + validateFindingCall + onFinding (write-ahead)
  validateFindingCall,
  onFinding,
  // optional: freeTools (read_analytics, …), wrapUpTools, wrapUpMessage, forcedFinalMessage,
  // onWrapUpFailure, unparseableFloor, researchDeadlineMs, maxWrapUpHops, maxWrapUpFetches
});
```

The loop's guards: the spend cap is read before **every paid call**; the wall-clock research
deadline (default 8 min) bounds free-tool loops. Either guard ends in the wrap-up phase (a
fresh conversation built from the run's notes + committed findings), never a crash — the
run returns `status: "incomplete"` with the stop reason, and the caller decides what to
persist. Findings committed through `findingTool` should be persisted immediately via
`onFinding` (write-ahead log).

## Rules that are contract, not tuning

- The buyer wallet is a **dedicated wallet** (>= 0.50 of the paid token on Base for the
  escrow; EURe if funded, else USDC, else the run fails with a funding hint before spending).
  Never a personal key, never the sellers' `payTo` agent wallet. The key lives in a Scaleway
  secret / local `.env` only — never in code or files.
- The spend cap (default 0.25 per run) and the deposit floor (default 0.50 escrow) are in
  **whole units of the paid token**; token facts (address, decimals) come from
  `@fretchen/chain-utils` (`getSettlementTokens`) — never assume 6 decimals (EURe has 18).
- ACLs are the caller's: `PutOpts.acl` omitted = private (bucket default); `public-read` is a
  visible opt-in. Channel context stays private under its own prefix.
- Cron-only agents have no HTTP endpoint, so no CORS headers.
