# CrawlDiff for n8n

`@scriptmasterlabs/n8n-nodes-crawldiff` — compare two snapshots of pages you already crawled and get back **only what changed**, paid per comparison from prepaid EFUEL credit. No subscription, no wallet private key in n8n, no runtime dependencies.

> ## Read this first: what CrawlDiff accepts today
>
> CrawlDiff accepts **snapshots from any crawler** — Firecrawl scrape output, HTTP Request responses, generic `{url, content}` markdown/text/HTML rows — **or** genuine, complete SML URL to Markdown Reader response objects, unchanged. Buyer-supplied content is diffed exactly as supplied and labeled unverified per row (`content_authenticity_verified: false`, `sml_fetched: false`); headers and crawler metadata are dropped, snapshot URLs are never fetched, and anything claiming to be a Reader response is held to the full Reader contract. CrawlDiff does not scrape pages itself. Full buyer contract: <https://mcp-x402.onrender.com/v1/crawldiff/contract>.

## Why

Re-crawling a site and re-processing every page — re-embedding, re-summarising, re-indexing — pays full price for pages that did not move. CrawlDiff sits after the crawl: hand it the previous and current snapshot sets from your existing crawler and it returns a hash-verified, changed-only delivery, so downstream steps only touch the pages that actually changed.

One number, stated exactly: **97.36% is a 141-file benchmark delta-size figure, not a saving.** It describes the measured delta in that benchmark; it is not a promise that your costs, tokens or runtime drop by 97.36%, and your result depends on how much of your corpus actually changes between crawls.

## Operations

### Compare Snapshots

1. Validates both snapshots locally (observation constants, 1–250 per side, raw JSON ≤ 2 MiB, tier, your EFUEL ceiling). Invalid input never reaches the network.
2. Sends the exact JSON bytes **unpaid** and verifies the fresh HTTP 402 challenge: exactly one tier, the published atomic amount for that tier, Base network, USDC asset, the payee published in the CrawlDiff OpenAPI, the request-hash binding, the delivery commitment hash, and EFUEL eligibility. **Any mismatch fails closed — no debit is created.**
3. Places an EFUEL debit hold bound to the service, request hash and delivery hash, with a deterministic idempotency key derived from those hashes, so replaying the exact same bytes reuses the same hold instead of placing a second one.
4. Resubmits the **same raw bytes** with the debit id, verifies SHA-256 of the exact delivery string against the quoted commitment before parsing it, and checks the receipt binding.

Output: a plain `summary` receipt first (pages changed/unchanged, changed URLs, full vs changed bytes and the measured percentage for that call — bytes, not a promised saving), then the parsed changed-only `delivery` (passed through untouched), `receipt`, `tier`, prices, both hashes, `deliveryHashVerified`, and the EFUEL debit id.

### Get Quote

The unpaid preflight on its own: tier, price in USDC and EFUEL, network, asset, payee, and the delivery commitment for those exact bytes. No credential needed, no diff delivered, nothing debited. Use it to price a comparison or to gate a workflow before spending.

## Pricing

Tier is selected by the larger snapshot side. 1 USDC = 100 EFUEL.

| Tier | Pages per side | Price | EFUEL |
| --- | --- | --- | --- |
| Pulse | up to 5 | $0.002 | 0.200000 |
| Pro | up to 50 | $0.010 | 1.000000 |
| Bulk | up to 250 | $0.025 | 2.500000 |

The **Max EFUEL per Call** parameter (default 2.5, the bulk price) is a local safety ceiling: a comparison whose tier costs more is refused before anything is sent. Set it to 0.2 and the node can only ever run pulse comparisons.

Output modes: `text-delta`, or `vector-delta` with an embedding profile identifier.

## Paying: EFUEL first, and Pay Any Way for everything else

**[Pay Any Way — Whatever Is in Your Wallet, We Accept It](https://scriptmasterlabs.com/pay-any-way)** is the whole Script Master Labs acceptance map, and this node is its EFUEL leg: "No sale at ScriptMasterLabs dies because of the coin you're holding." Every payment error this node throws points back there. Machine mirror: <https://squeezeos-api.onrender.com/.well-known/efuel.json>.

This node pays with **EFUEL**, the closed-loop prepaid balance — fund once ($1.00–$100.00, 1 USDC = 100 EFUEL), then spend across Agent Proof, LIVEWIRE, CrawlDiff and the Truth Layer with zero per-call settlement cost. Non-transferable and non-refundable by design, no yield. The n8n credential is a prepaid balance key (password field), **never a wallet private key**: the most it can ever spend is the EFUEL already loaded onto it, and the node does no blockchain signing at all.

- Terms and live status: <https://squeezeos-api.onrender.com/api/efuel/info>
- Top-up: $1–$100 per top-up via x402 at <https://squeezeos-api.onrender.com/api/efuel/credits> (a $1 top-up is 100 EFUEL = 500 pulse comparisons)
- Unconsumed debit holds expire back to the buyer.
- Why prepaid for sub-cent calls: direct x402 settlement averages $0.00138 per call, a large share of a $0.002 price. EFUEL exists for exactly that case.

### The rail map, and the door-specific truth

Pay Any Way maps every wallet to a way in. Rails differ door by door, and **the one rule is that the live 402 challenge at the door is the price, the asset, the chain and the recipient — the challenge is the contract.**

| What you hold | The rail | For CrawlDiff specifically |
| --- | --- | --- |
| USDC on Base | Pay any paid door directly (x402) | Yes — listed in CrawlDiff's live challenge; direct via API/custom client (below), EFUEL in this node |
| A balance spent over many calls | EFUEL prepaid debit hold | Yes — this node; EFUEL eligibility is checked in the fresh challenge before any debit |
| Anything else — ETH, SOL, a token on another chain | [SwapGate](https://swapgate.scriptmasterlabs.com/) swaps/bridges it via LI.FI (0.5% integrator fee quoted before you sign), then pay direct or fund EFUEL | Yes, as the funding path: swap once at $1 or more into EFUEL |
| EURC on Base | Eleven SML doors take it directly via CDP, only when the challenge says so | Not claimed for CrawlDiff — only if its fresh challenge lists it |
| USDC on Arc | Selected doors via OMNIGATE | Not claimed for CrawlDiff — only if its fresh challenge lists it |
| RLUSD, XRPL USDC, XAH, Solana USDC | 402Proof, on the doors that list them | Not claimed for CrawlDiff — only if its fresh challenge lists it |
| A credit or debit card | Stripe at Dual Market and the field-guide store | Human stores only, **not API calls** — "Machines can't run a card checkout" |
| Nothing yet | Free shelf: 28 free Dual tools, free HIVE402 discovery | The Get Quote operation here is also free and unpaid |

Checked this run (2026-12-16), CrawlDiff's live challenge lists Base USDC direct plus the EFUEL debit hold. That does not make it "Base USDC only" in practice — EFUEL is the spend side and SwapGate is the fund side, so the coin you hold routes in — and it does not license claiming a rail the challenge does not list.

**SwapGate, with the exact economics and gap.** `POST /swap/build` returns a non-custodial, unsigned LI.FI swap transaction; you sign it in your own wallet and SML never holds your assets. Per Pay Any Way, don't use it for tiny amounts — "swap once at $1 or more into EFUEL instead of swapping per call":

- The build itself costs $0.01 in Base USDC (x402) per build, plus the 0.5% integrator fee on the swap. Bulk funding path, never something to run per $0.002 comparison.
- **Chicken-and-egg gap, stated plainly:** that $0.01 build fee is itself Base USDC, so a user holding exactly zero Base USDC cannot yet use SwapGate to get their first Base USDC. Routes also depend on what LI.FI can route for a given coin and chain. The attempt is every coin; the coverage today is not yet literally every coin.

**Direct x402 remains available** outside this node: the API speaks x402 v2 (exact scheme), and a custom client can sign the fresh 402 challenge directly — see the buyer contract and the published preflight client at <https://mcp-x402.onrender.com/v1/crawldiff/buyer-preflight.mjs>. This node deliberately uses EFUEL instead, so no private key ever lives in n8n.

## Credential setup

Get Quote needs no credential. For Compare Snapshots, fund EFUEL once (see [Pay Any Way](https://scriptmasterlabs.com/pay-any-way)), then in n8n create an **EFUEL API** credential and paste your EFUEL key into the password field. The key is a prepaid balance key, never a wallet private key; the most it can spend is the EFUEL loaded onto it. Test the credential in n8n before use — the test checks the authenticated balance endpoint and fails on a missing or invalid key.

## Example workflow

A daily changed-only re-index:

1. **Schedule Trigger** — daily.
2. **Firecrawl / HTTP Request / your crawler** — fetch today's pages with the crawler you already use.
3. **Your storage** (database, S3, a file) — load yesterday's complete snapshot set.
4. **CrawlDiff → Get Quote** (optional) — price the exact bytes; branch on tier or cost if you want a gate.
5. **CrawlDiff → Compare Snapshots** — `Previous Snapshot` = yesterday's array, `Current Snapshot` = today's array, Max EFUEL per Call set to your budget.
6. **Downstream** — re-embed / re-index / alert only on `{{$json.delivery}}`, then store today's snapshot as tomorrow's previous.

Both snapshot parameters are JSON arrays, so expressions work directly, for example `={{ $json.previousObservations }}`.

## Failure behaviour

- **202 pending** — settlement is being reconciled. The node errors with the debit id and tells you to retry the same exact request; the deterministic idempotency key reuses the hold. Never pay again for the same request.
- **400 / 404 / 409 / 413 / 422 / 429 / 503** — mapped to one actionable message each, with the server's own error text when it sends one. 422 includes an EFUEL balance below the tier price.
- **Challenge or delivery mismatch** — refused, with the reason. If SML rotates its published payment terms, this node stops paying until it is updated; that is the safe direction to fail.
- **Identical bytes are the same purchase.** Because the idempotency key is derived from the request and delivery hashes, re-running a byte-identical comparison reuses the original hold rather than buying it twice. A real new comparison has new content or timestamps, so its bytes — and its key — differ.

The credential test hits the authenticated EFUEL balance endpoint (`GET /api/efuel/balance`, `X-EFUEL-KEY`), not the public info endpoint — the public one answers without a key and would call every key valid. Verified live 2026-12-16, the ledger answers a missing or invalid key with HTTP 200 and an error body (`EFUEL_API_KEY_REQUIRED`, `charged:false`), so the credential test carries response-body rules that fail on that shape, and the node treats any such debit body as a refusal — no hold, nothing charged.

## Examples

`examples/01-free-quote.json` (free, no key) and `examples/02-compare-efuel.json` import directly into n8n.

## Install

In n8n: **Settings → Community Nodes → Install** → `@scriptmasterlabs/n8n-nodes-crawldiff`.

Requires Node.js 22+. No runtime dependencies; Node `crypto` and n8n's own HTTP helper only. No environment variables, no filesystem access.

## Development

```sh
npm install
npm run build   # n8n-node build
npm run lint    # n8n-node lint
npm test        # build + node:test unit tests (no network, no balance)
```

The money-safety logic lives in `nodes/CrawlDiff/crawldiff.ts` with no n8n imports, so validation, tiers, ceiling, 402 verification, debit shapes, delivery hashing and error mapping are all unit-tested alone.

## Links

- CrawlDiff contract: <https://mcp-x402.onrender.com/v1/crawldiff/contract>
- OpenAPI: <https://mcp-x402.onrender.com/openapi.json>
- EFUEL: <https://squeezeos-api.onrender.com/api/efuel/info>
- SwapGate: <https://swapgate.scriptmasterlabs.com/>
- Pay Any Way (every rail): <https://scriptmasterlabs.com/pay-any-way>
- Script Master Labs: <https://scriptmasterlabs.com> — bubbie@scriptmasterlabs.com

## License

MIT © Script Master Labs LLC

