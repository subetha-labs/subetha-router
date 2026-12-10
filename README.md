# SubEtha Router

A Router for when **the payment method an agent holds** does not match
**the payment method an API provider demands**.

**Hold only x402? You can still use a provider that accepts only MPP.**

```
caller ──(1) x402 / Base Sepolia USDC──> Router ──(2) MPP / Tempo pathUSD──> Provider
```

The 2 legs are **independent payments, not an exchange and not a bridge**. There is no FX conversion.

**Official page: https://subethalabs.com/router/ — agent guide (read this first if you are an AI agent): https://subethalabs.com/router/llms.txt.**
Those two pages are the current onboarding for Claude Code, OpenAI Codex CLI and Grok Build (registration, discovery
without a wallet, the local payer, when funds move). This README is the developer view of the same system.

## For judges and reviewers: 5 minutes or 15 minutes

**5 minutes, no wallet.** Register the hosted Router in Claude Code and look at what it offers:

```sh
claude mcp add --scope user --transport http subetha-router https://router.subethalabs.com/mcp
```

Ask for `subetha_router_list_routes`: ten static routes and fifty-six dynamic profiles, each a pair of
"what you pay with" and "what the provider accepts" across x402 (Base Sepolia, Arc testnet, Solana
devnet, and since 2026-10-14 Robinhood Chain testnet, Arbitrum Sepolia and HyperEVM testnet) and MPP (Tempo, Solana devnet). Taking a quote (`subetha_router_quote` with a listed `routeId` and any fresh
`requestId`) pays nothing and shows the human-readable `subject` an agent must present before a
purchase. Then read [`docs/public-brief-2026-10-08.md`](docs/public-brief-2026-10-08.md) (all 20
cross-rail pairs settled on testnets, with transaction hashes) and
[`docs/mainnet-first-route.md`](docs/mainnet-first-route.md) (one bounded mainnet purchase, 2026-10-10,
Router run on the owner's machine). The hackathon claim/source matrix is
[`docs/colosseum-submission.md`](docs/colosseum-submission.md) §5.

**15 minutes, testnet funds (macOS 14+, Node 22).** Make one real cross-rail purchase through the
published payer: `npm i -g @subetha/payer`, create a disposable wallet, fund it with a little Base
Sepolia USDC from a faucet, start `subetha-payer daemon` in your own terminal, register the shim with
`claude mcp add --scope user subetha-payer -- subetha-payer mcp`, and ask Claude Code for the ETH
reference price while holding only Base Sepolia USDC. You approve the purchase in the daemon's native
dialog (check your security phrase, enter your passphrase); the Router pays the MPP-only provider on
Tempo from its own balance and the data comes back. Step-by-step:
[`packages/payer/README.md`](packages/payer/README.md). Since 0.2.0 the payer pays on every inbound rail
the Router offers, for all static routes and for provider URLs (dynamic profiles); the developer signing path
below is for working from a checkout.

## Try it now

The recommended agent payment path is the [local SubEtha Payer](packages/payer/README.md):
install → encrypted wallet → owner faucet funding → human-started daemon → user-scope
Claude registration → quote → native human approval → purchase → saved status/recovery.
It is **macOS 14+ / Node 22 / testnets only**; 0.2.0 pays with Base Sepolia USDC, Arc testnet USDC,
Solana devnet USDC (x402 or MPP) and Tempo testnet pathUSD, on every static route and dynamic profile.

**Release gate: `@subetha/payer@0.2.0` is on npm** (0.1.0 published 2026-10-10, G-A1; a funded
owner purchase through 0.1.0 was `delivered` the same day, G-A2; 0.1.2 accepted with a cancel test, G-F;
0.2.0 published 2026-10-12 and accepted with a funded purchase on each rail, G-R1/G-R2 in
`docs/payer-rails-design.md` §6). Install it with `npm i -g @subetha/payer`. The payer README
also gives a locally built tarball path. The Router results below are not payer acceptance results.
This source repository is **public under the MIT license** (`LICENSE`; made public on 2026-10-10).

### Wallet-free hosted discovery

The existing hosted MCP endpoint can be registered without a clone or wallet:

```sh
claude mcp add --scope user --transport http subetha-router https://router.subethalabs.com/mcp
```

Ask for `subetha_router_list_routes` to discover the hosted Router's ten static
routes and fifty-six dynamic profiles (trust the current listing). Discovery does
not pay, fund a wallet or authorize purchase. This hosted low-level API is
separate from the local payer's five tools and native confirmation flow.

### Developer-only clone and signing path

Developers can clone the repository and use the existing low-level
signing workflow below. Its plaintext key handling is a developer path, not the
payer onboarding path. It requires a separate disposable
wallet and explicit human approval; do not use payer secrets here.

```sh
git clone https://github.com/subetha-labs/subetha-router.git
cd subetha-router
npm install --legacy-peer-deps --ignore-scripts --no-audit --no-fund
npm rebuild fs-ext --foreground-scripts --no-audit --no-fund

# Register the low-level remote Router
claude mcp add --scope user --transport http subetha-router https://router.subethalabs.com/mcp
```

The developer signing tools require separately provisioned disposable credentials;
never reuse payer secrets here. Credential provisioning is outside this guide.

Permission to run `npm run sign` is in `.claude/settings.json` (included in the clone).
**Without it the agent stops at the signing step**, so do not delete it.

Then start Claude Code **in this directory** and ask it something like:

> I only have Base Sepolia USDC. What's the reference price of ETH?

**Say what you hold, not which tool to use.** The agent reads the routes and works out that
the provider it needs takes only pathUSD on Tempo, which you do not have — and that the
Router will pay the independent outbound leg. Naming the tool works too, but then you have made the interesting
decision for it.

The agent takes a quote, **asks for approval**, creates a signature from your local key with
`npm run sign`, and proceeds through purchase (the steps are written in `CLAUDE.md`).

**Why the clone is needed**: to create the inbound leg signature **on your own machine**.
The Router does not hold the caller's key, so the signing capability has to be local.
**The key does not go out over the network** (only the signed `credential` does).

**Measured** (historical developer signing procedure against the production endpoint):

| Leg | Real tx |
|---|---|
| Inbound (x402 / Base Sepolia) | `0x61434be7...4a3a` (block 47308787) |
| Outbound (MPP / Tempo Moderato) | `0x703ea3c0...a582` |

### Notes

- **Leave a few seconds between payments.** The public x402 facilitator hits nonce collisions on
  back-to-back runs (measured: 2/20 failures at 0ms spacing, 0/15 with 3 seconds of spacing).
- **`paid_data_unavailable` can come back.** This is the state where the payment went through but
  fetching the data failed, and **the funds have moved**. The Router **does not auto-retry** (to
  avoid double payment). **A new purchase is a new payment**: it needs a **new quote and a new human
  approval** (never reuse the old `requestId`). The same holds for `unknown` and `awaiting_payment`:
  none of them proves that nothing was paid. **This is not rare**: there is a real case from another
  environment where a real settlement **hit this on the first attempt** (`delivered` on a new purchase).
- **Pass the `quote` object back into purchase.** The remote Router is **stateless** and does not
  retain the quote. `quoteId` alone gives you `quote_required`.
  You pass **5 things**: `quoteId` / `requestId` / `approval` / `quote` / `credential`
  (if you do not put the approved `quoteId` into `approval`, it stops with `approval_required`).
- **Build the `credential` with `npm run sign`. Do not assemble it by hand.** Same for remote use.
  Assembling by hand stops with `invalid_payment_header` (both `accepted` and
  `payload.challengeNonce` are required). The shape is as below, but **the signature has to be made
  with your local key**, so going through this tool is faster anyway:

  ```
  { x402Version: 2, accepted: <the quote's source.offer as-is>,
    payload: { challengeNonce, signature, authorization } }
  ```
- **The quote is valid for 10 minutes.** The approval window is also 10 minutes, and **the shorter
  one wins**. If it expires, take a new one and **get approval again**.
- **If it stops with `bucket_limit`, the cap was reached.** Stopping is itself the safety mechanism.

## What is working

| Item | Status |
|---|---|
| x402 inbound -> MPP outbound (P4) | **Settled on a real chain** |
| **MPP inbound -> x402 outbound (P5)** | **Settled on a real chain** |
| Outbound leg A (x402 / Base Sepolia) | **Settled for real** |
| Outbound leg B (MPP / Tempo) | **Settled for real** |
| MCP (local stdio / remote HTTP) | **Settled for real on both** |
| Real API reach for Providers A/B | **Reached** (real data fetched) |

### Both directions work

"Pay with the method you have, and you get bridged to the method the Provider requires" holds
**in both directions**:

| Route | Inbound tx | Outbound tx |
|---|---|---|
| x402 -> MPP | `0x239b6019…74a2` (block 47309247) | `0xe4477dfa…d491` (block 36922546) |
| **MPP -> x402** | `0xcbe845e4…d698` (block 36967307) | `0xb7ba21dc…b381` (block 47322681) |

Both are real settlements against the **hosted version** (`router.subethalabs.com`), and the outbound
leg is paid **by the operator wallet out of its own funds**.

**A note when checking in an explorer**: for x402 txs, `tx.from` is the **facilitator**
(measured `0xd407e409…`, the same no matter who pays). That is because with EIP-3009 the facilitator
submits and pays the gas. **Look at the Transfer log for the address that actually paid**
(for the outbound leg above, `0x5d78cbd6…` -> Provider A). Looking only at `tx.from` makes it look
like someone else's payment.

The hosted Router lists **ten static routes and fifty-six dynamic profiles** (since 2026-10-14: the 36 added ones pay or reach Robinhood Chain testnet USDG, Arbitrum Sepolia USDC or HyperEVM testnet USDC over x402, see `docs/DEPLOY.md` §2g; trust the current listing). The original two:

| routeId | Inbound | Outbound |
|---|---|---|
| `md-mpp-eth-snapshot` | x402 (Base Sepolia USDC) | MPP (`subetha-provider-mpp`) |
| `md-x402-eth-snapshot` | MPP (Tempo pathUSD) | x402 (`subetha-provider-x402`) |

**Two more inbound rails are enabled on the hosted Router since 2026-10-07** (G-4;
`RAILS_ACTIVATION` in `tools/remote-mcp-config.ts` with `arc.inbound` and `solana.inbound` set to `true`; the switch is a code constant,
not an env, and setting them back to `false` removes them from the listing again):

| routeId | Inbound | Outbound |
|---|---|---|
| `md-mpp-eth-snapshot-arc` | x402 (Arc testnet USDC, facilitator: Circle) | MPP (`subetha-provider-mpp`) |
| `md-x402-eth-snapshot-sol` | x402 (Solana devnet USDC, facilitator: x402.org, SVM `exact`) | x402 (`subetha-provider-x402`) |

**Outbound rails** (paying providers that accept only Arc or Solana) sit behind the same one-constant switch, per direction
(`RAILS_ACTIVATION = { arc: { inbound, outbound }, solana: { inbound, outbound } }`); **outbound was switched on at G-4′ (2026-10-08)** after six acceptance purchases
to the operator's own Arc and Solana providers (Cloudflare Workers, `providers/x402-workers/`); the hosted Router carries it from the image swap recorded in `docs/DEPLOY.md` §2c. The Arc outbound routes
(`md-arc-eth-snapshot`, `dyn-x402-to-arc`, `dyn-mpp-to-arc`) and the Solana outbound routes (`md-sol-eth-snapshot-mpp`: Tempo pathUSD in, Solana devnet USDC out through the x402
SVM `exact` scheme signed by the Router's own ed25519 key; `dyn-x402-to-sol`, `dyn-mpp-to-sol`) are in the listing while the switch is on. The Solana path builds the transfer
transaction itself (fixed shape: compute budget, SPL `TransferChecked`, memo), checks the compiled message independently of the builder, reserves its hash in the journal before
signing so the same message is never signed twice (also across a crash and restart), verifies the signature and the wire before the single send, and keeps a per-purchase balance
pre-check; all of this is covered by fixture tests including child-process SIGKILL interruption tests, and by two independent signing-boundary reviews.

**MPP on Solana, both directions, is on the hosted Router since 2026-10-08** (G-4″; `RAILS_ACTIVATION.solanaMpp`, the same one-constant
switch, per direction; design `docs/mpp-solana-design.md`, rollout `docs/DEPLOY.md` §2d). The hosted listing has 10 routes and 20 profiles (the last two, `dyn-arc-to-sol` / `dyn-sol-to-arc`, since the G-4⁗ swap of 2026-10-08 18:52Z recorded in `docs/DEPLOY.md` §2c-2). Inbound: the caller pays
**Solana devnet USDC over MPP** (`solana/charge`); the Router issues the challenge itself, verifies the fully-signed transaction the caller
hands it (structure, amount, Memo, signature; no chain read), broadcasts it once at purchase and follows the confirmation
(`md-x402-eth-snapshot-solmpp`, `md-mpp-eth-snapshot-solmpp`, `dyn-solmpp-to-*`). Outbound: the Router pays a provider that accepts only
that (`md-solmpp-eth-snapshot`, `md-solmpp-eth-snapshot-mpp`, `dyn-*-to-solmpp`) with its own Solana key, rebuilding the transfer from the
approved values, reserving the message hash before signing and verifying the provider's receipt against the chain; the provider's fee payer
broadcasts, so the Router pays no chain fee on that leg. Covered by fixture tests (real `@solana/pay-kit` client and server in the fixtures,
in-process and child-process interruption tests) and by independent reviews per task. The operator's Solana MPP provider (`providers/mpp-solana-workers/`,
a Cloudflare Worker wrapping `@solana/pay-kit`'s server, `docs/provider-mpp-solana-workers.md`) runs at `provider-mpp-sol.subethalabs.com`, and the
**G-3″ acceptance purchases of 2026-10-08** (three inbound over MPP on Solana, three outbound to that provider, all `delivered`, all six Solana transactions
finalized; records in `docs/DEPLOY.md` §2d) preceded the switch-on.

What is verified for them: fixture tests of the whole path (in-process, no chain), **one live `/verify` each** against Circle and
x402.org with disposable keys, and the **G-3 acceptance purchases of 2026-10-07** with disposable payers in the production environment
(Arc static and dynamic → Tempo: delivered; Solana static and dynamic → Base: delivered with finalized signatures; records in
`docs/DEPLOY.md` §2c). `npm run sign` handles both offers (EIP-3009 on Arc; a
partially-signed Solana transaction that the facilitator's fee payer submits), and refuses any offer whose network or asset is not in the
Router's table. `npm run wallet:new:solana` creates a Solana key; `npm run wallet:balance` shows Base Sepolia USDC only.

**A note when paying with MPP**: with x402 the facilitator submits and pays the gas, but
**with MPP the caller broadcasts themselves and pays the fee too**.
That fee **is not determined by the payment amount and is not predictable**. For the exact same
payment of 10000, we have measured **505 / 945 / 2283 / 23370** (about a 50x spread).
**Do not estimate from these numbers.**
**A payment that fails after broadcast does not come back.**
If you are just trying it once, x402 is easier.

Because of that, **the meaning of `npm run sign` changes with the rail**:

| Inbound rail | `npm run sign` |
|---|---|
| x402 (`md-mpp-eth-snapshot`) | **Signs only.** No funds move yet |
| MPP (`md-x402-eth-snapshot`) | **Sends funds on the spot.** Get approval **before this** |
| x402 on Arc or Solana (when enabled) | **Signs only.** On Solana the facilitator's fee payer submits and pays the fee; your key never pays SOL |
| MPP on Solana (`md-*-solmpp`, when enabled) | **Signs only** (a fully-signed transaction). The Router broadcasts it at purchase; **your key pays the fee, so you need devnet SOL**. Call purchase right away: the blockhash lives about a minute |

A defect found while adding that row: since 2026-10-07 the sign tool's common nonce check accepted only the `0x` hex form, which is
what the x402 adapters issue, while both MPP adapters (Tempo and Solana) use the mppx challenge id (base64url). `npm run sign` therefore
refused every Tempo MPP offer with "no well-formed challengeNonce". Fixed on 2026-10-08 (M6) with a regression test that signs a real
adapter's offer.

**Not verified yet**:

- **Real settlement of the SubEtha inbound leg** (still the synthetic facilitator). -> **AC-4 is not met**
- Same-protocol, different chain: x402 -> x402 is covered by the Solana -> Base acceptance purchases (G-3, 2026-10-07) and MPP -> MPP by the Solana devnet <-> Tempo MPP acceptance purchases (2026-10-08); **same-protocol on the same chain (e.g. MPP Tempo -> MPP Tempo) is not a route and is not verified**
- **MPP on Solana (both directions): only the acceptance purchases recorded on 2026-10-08** (static and dynamic in each direction, testnets; `docs/public-brief-2026-10-08.md` has the full list); no sustained operation yet
- **Arc and Solana inbound: only the four acceptance cases** (static and dynamic on each rail, testnets, 2026-10-07; six attempts in
  total, five delivered and one `unknown` whose payment settled on chain without delivery, which led to the SVM follow-up in
  `docs/DEPLOY.md` §2c); no sustained operation yet, and the hosted entry does not forward the child Router's stderr (§2c says what to look at instead)
- **Replay prevention for MPP inbound across restarts, on a real chain**. The SDK's replay state is in-process
  and is lost on restart. The Router now refuses an MPP credential whose embedded challenge is not the one
  issued for that quote, and a quote runs at most once (journal). Fixture tests cover the adapter's refusal
  of another quote's credential; the check keeps no state, so it does not depend on the process surviving.
  Replay across a restart has not been exercised end to end with real receipts or real funds, and the SDK
  binds a transfer to its challenge through a 56-bit memo tag, not the full challenge id
- finality is not determined by the Router itself (results report `onChainFinality: not_checked`); the acceptance records and `docs/mainnet-first-route.md` verified finality afterwards by reading the chains
- **Real UI integration** with the existing chat (integration with the execution layer is confirmed. T5)

Payments on the hosted Router are **testnet only**. One owner-run mainnet purchase (Tempo mainnet USDC.e over MPP → an x402-only API on Base mainnet, 2026-10-10) was made with the same code bound to loopback; see `docs/mainnet-first-route.md`. The market data reads mainnet reference values, but **these are not
tradable quotes**. Providers A/B are **hosted by us**, and this is not a claim that Hyperliquid or
Uniswap support these payment methods.

## Dynamic upstream URLs (fifty-six profiles enabled on the hosted Router)

A caller can name **its own upstream URL** (a third-party x402 or MPP provider) and pay for it over the
other rail: pay in Base Sepolia USDC (x402) for an MPP upstream, or in Tempo pathUSD (MPP) for an x402
upstream. The Router selects the first offer that passes the profile's checks, prices it (upstream amount +
the Router's fee; for an MPP upstream the fee is set per quote from a gas-cost estimate of that very transfer,
read from the chain without signing, so the caller always prepays at least the chain-fee cap the Router will
sign under -- `docs/dynamic-gas-fee-design.md`), issues the inbound offer, and only after the inbound payment is verified does it pay the
upstream — rebuilding the signed EIP-3009 authorization or the Tempo transaction itself from the approved
values, so the SDK and the upstream can only propose, never widen, what the operator's key signs.

What is in place: anonymous use behind rate limits (per source, global, per destination host and address),
a quote ledger that keeps unpaid quotes out of the journal, an `ownerKey` that makes a dynamic quote
readable and executable only by whoever took it, the SSRF defences applied to every dynamic connection
(no loopback, DNS deadline, header and body caps, the Router's own dependencies denied as destinations by
hostname — another name resolving to the same service is not denied, a limitation the design accepts),
and a dynamic budget counted separately from the static routes. All of this is covered by unit, wire and
integration tests that run the product wiring with real keys and real SDKs against local fixtures
(`tests/wire/dynamic-integration.test.ts`), on macOS and Linux.

Real-network check (testnet, 2026-10-06, a local Router built from the production config with the
feature enabled): one dynamic purchase in each direction against the operator's providers **settled on
both chains** (x402→MPP: inbound `0x40c42b34…c4f` on Base Sepolia, outbound `0x4b117218…1a2` on Tempo
with a 29 base-unit fee; MPP→x402: inbound `0xff82c44f…d8b`, outbound `0x64f7acde…a88`), and the quote
step succeeded for 11 of 21 third-party Base Sepolia providers with unpaid reads.

On the hosted Router (since 2026-10-06) both profiles are enabled: `dyn-mpp-to-x402` (pay in Tempo
pathUSD for any x402 upstream on Base Sepolia) and `dyn-x402-to-mpp` (pay in Base Sepolia USDC for any
MPP upstream on Tempo). For the MPP-outbound profile the fee is set per quote from a gas-cost estimate
and the Router chooses the fee price itself (priority 1 wei, `maxFeePerGas` from the latest baseFee);
the chain-fee bound was established from the Tempo fee specification and the v1.16.0 node source
(`docs/dynamic-gas-fee-design.md` §7–§8).
The design and the task record live in `docs/dynamic-upstream-*.md`.

## Not verified yet

**Real settlement is reached for all four legs in use** -- x402 inbound, MPP inbound, x402 outbound and MPP
outbound -- and each has been verified independently on chain (see the txs above). However, the hosted Router is
**testnet only** (the one mainnet purchase of 2026-10-10 was made on the owner's machine, `docs/mainnet-first-route.md`),
and the following remain behind separate gates, **not done**.

- **Real settlement of the SubEtha inbound leg.** The inbound side is still the synthetic facilitator, and the
  real facilitator is only in a state where it can be run locally (anvil chainId 31337). -> **AC-4 is not met.**
  Note that U-01/U-02 (schema, field names) are settled from the implementation source, and
  **the remaining obstacle is not the schema but deployment to a public testnet**.
- **Real UI integration** with the existing chat (operation in the browser, `server.mts` / `ui.js`).
  Real TCP integration with the chat's **execution layer** (`createRouterChatExecution`), and R4 re-fetch and
  reopen through it, are confirmed (T5). Causality on the real UI is a separate gate.
  Note that the chat contract requires `rail === 'subetha'`, so **the x402 inbound route cannot be used from chat**.
- **Confirmation of finality by the Router itself** (it reports `not_checked`); the acceptance records verified finality afterwards by reading the chains.
- **Reproduction from a clean install.** clone -> build -> startup on EC2 has been done, but other environments
  (non-Linux, different architectures) are not verified.
- MPP's `pull` mode (server-side broadcast) is **not verified**. The adapter refuses before credential generation
  **only when the capability explicitly states `mode: "pull"`**; if `mode` is omitted, the choice is left to the
  SDK, and depending on the challenge's `supportedModes` and the account type, `pull` can be chosen. That path is
  **not confirmed** (it cannot be said that there is a guard).
- **Same-rail coverage** (x402 -> x402 / MPP -> MPP) is **not verified**. Both *cross*-rail directions are
  settled on a real chain -- see the table above.
- **Dynamic upstream URLs over MPP outbound** (paying an MPP upstream with USDC) are enabled in
  production since 2026-10-06 on the **testnet** assumption that a 1-wei priority fee is included (block
  utilization is far below capacity); it is not a mainnet assumption. Gates are
  recorded in `docs/dynamic-upstream-tasks.md`.
- **Private purchases (zkTLS)** -- the Router issues the outbound credential without seeing the request or response body and
  verifies, through the lab's TLSNotary/UltraHonk `delivery` binary, that the approved request reached the approved Provider
  (`docs/zktls-router-design.md`). Wired end to end against the real binary with a fixture CA (`tests/wire/private-x402.test.ts`,
  synthetic evidence). Live acceptance was run by the owner on a local Router (`docs/zktls-router-acceptance.md`): the lab's
  testnet Providers (2026-10-21), third-party public-GET x402 Providers after an unpaid pre-check (`docs/zktls-router-thirdparty.md`,
  2026-10-22) and, with the SubEtha V2 burn-sale as the inbound rail, two joint runs with the V2 facilitator (`docs/zktls-router-v2-inbound.md`
  §11 synthetic inbound transport, §12 real composition over a public tunnel, 2026-10-22). **The hosted Router does not enable it.**
  **TLS mode (increment v1.5, `docs/zktls-router-proxy-requirements.md`).** Private profiles default to TLSNotary **proxy mode**:
  the Router's Verifier connects to the Provider and relays the TLS ciphertext (it still cannot read the body or the response),
  the Provider sees the Router's IP address, and the claim additionally trusts the network path between the Router and the Provider.
  The quote's `private.tls.mode` and three `private.disclosures` flags say so before approval. List a profile in
  `private.mpcProfiles` to keep **MPC-TLS** for it (unchanged behaviour and fingerprint). A Router with any proxy-mode profile refuses
  to start unless `delivery capabilities` declares `proxy`; **until the lab ships a proxy-capable `delivery`, list every private
  profile in `private.mpcProfiles`**.

## Inbound as a Provider of the SubEtha v2 facilitator (`subetha-exact`, testnet)

**On the hosted Router** this rail runs as a **capped demonstration** (when `subetha_router_list_routes` shows the route
`md-zusdc-eth-snapshot` with a `demonstration` field; if it is missing, it does not exist for you). You pay zUSDC on Base
Sepolia and reach the x402 provider. Since 2026-11-26 the route carries `pricing`: **the amount is set per quote (or per 402)** from the
settlement cost, at most the listed `source.amount` (0.02 zUSDC), and is fixed once quoted. New quotes stop with an error while the cost
or the operator's ETH price cannot be used, or when the price would exceed the maximum. Two ways to buy: the usual MCP steps (quote, approval, `npm run sign`, purchase), or a standard
x402 client on the public URL in `x402Url` (no Router token, no quote; see "Buying with a standard x402 client" below). The
demonstration has hard limits (a purchase count, a total number of orders, and per-source limits): when they are reached new quotes
and new 402 offers stop with `503` or `429` and do not come back by themselves; `demonstration.acceptingNewOffers: false` means it is
stopped. Orders already issued can still be paid and read. Operator procedure and the limits: `docs/DEPLOY.md` §2i.

The rest of this section describes running the rail on your own **local** Router.

Since 2026-11-20 a **local** Router can take **standard x402 `exact` (EIP-3009) payments in zUSDC on Base Sepolia** as a
registered Provider (tenant) of the multi-tenant SubEtha v2 facilitator: the quote creates a facilitator order (the
burn address is the order's `payTo`), the buyer signs it with `npm run sign` as usual (funds move at purchase, not at
sign), and the Router settles, releases and completes the order before and after paying the upstream. Set
`sourceRail: "subetha-exact"` on a route (no `payTo`, amount at most 20,000), point `ROUTER_SUBETHA_EXACT_FACILITATOR_URL`
at your tenant and `ROUTER_SUBETHA_EXACT_TOKEN_FILE` at a 0600 file holding the Provider token. Design and
requirements: `docs/subetha-exact-inbound-design.md`, `docs/subetha-exact-inbound-requirements.md`; the registration and
the funded run are separate owner gates recorded in `docs/subetha-exact-inbound-acceptance.md`.

Since 2026-11-22 the SubEtha facilitator no longer sends payments, so **the Router submits the buyer's authorization
itself**: it binds the order at SubEtha, sends the authorization **at most once** to an x402 facilitator of the operator's
choice (never with the Provider token), and takes the result only from SubEtha's chain reconciliation. The default is
`https://www.x402.org/facilitator` (a free third-party testnet service; its fees and gas, if it ever charges, are the
operator's). `ROUTER_SUBETHA_EXACT_SETTLE_FACILITATOR_URL` overrides it within an allowlist of hosts. The SubEtha
facilitator must serve the `bind` route (protocol `b02b249` or later); against an older one nothing is sent and every
purchase ends `unknown`. Design: `docs/subetha-exact-provider-settle-design.md`.

The Router can also be pointed at **SubEtha's own settle facilitator** (testnet): set
`ROUTER_SUBETHA_EXACT_SETTLE_FACILITATOR_URL=https://settle-testnet.subethalabs.com` together with
`ROUTER_SUBETHA_EXACT_SETTLE_TOKEN_FILE` (a 0600 file holding 64 lowercase hex characters; a token of its own, never the
Provider token; the facilitator's operator receives only its sha256). The Router refuses to start on any other pairing of
host and token. Still at most one submission per order and the result only from SubEtha's reconciliation; `settle_pending`
and `settle_failed:*` only make the Router keep reconciling within the same 60 seconds. Not the default; the
hosted Router uses it since 2026-11-24 (`docs/DEPLOY.md` §2i). Design: `docs/exact-settle-facilitator-design.md`.

A `subetha-exact` route can also be **priced by cost** instead of a fixed amount (`pricing` on the route; off by default and off
on the hosted Router). The received amount is then decided once per quote (or per 402) from the settle facilitator's recorded
costs, an operator-set ETH price with an expiry, a withdrawal share, a take and the 0.35% protocol share. The listing's
`source.amount` becomes the **maximum**; the quote's `subject` shows the exact amount and its breakdown, and the amount never
changes after that. New offers stop (503 `pricing_unavailable`, `pricing_over_limit` or `offer_daily_cap_reached`) while the
costs cannot be read, the ETH price is missing or expired, a ceiling is exceeded, or the daily count is used up; offers already
issued stay payable. It needs the settle facilitator token, `offerCap`, and `ROUTER_SUBETHA_EXACT_ETH_PRICE` (base units per
ETH) with `ROUTER_SUBETHA_EXACT_ETH_PRICE_AT` (UTC). It is an estimate, not a guarantee of profit. Design:
`docs/exact-pricing-design.md`.

Since the same change, on **every** rail, a quote that was already used for a purchase attempt is no longer re-presented
for signing: re-quoting its `requestId` returns `closed: true` with the current `status` and without `source.offer`, and
`npm run sign` refuses such a document (take a new quote with a new `requestId`).

Two things a buyer must know: a refused, failed, `awaiting_payment` or `unknown` purchase **is not proof that nothing was
paid** (the signed authorization stays valid until `validBefore`; the response carries `mayStillSettleUntil` and
`awaitingPaymentDoesNotMeanUnpaid: true`), and the operator can list every order and compare it with the facilitator
with `npm run subetha-exact:inspect -- --remote` (read-only; `--abandon` is the only write and needs the Router stopped).

### Buying with a standard x402 client (`GET /x402/v1/routes/{routeId}/resource`)

A `subetha-exact` route also has an entry that an unmodified x402 v2 client can use: the first `GET` answers **402** with a
`PAYMENT-REQUIRED` header (one `exact` requirement: zUSDC on Base Sepolia, the facilitator order's `payTo`), the client signs
EIP-3009 and resends with `PAYMENT-SIGNATURE`, and the Router settles, pays the upstream provider and answers **200** with the
upstream JSON and a `PAYMENT-RESPONSE` header. `GET /v1/routes` shows the URL as `x402Url`. Design and requirements:
`docs/x402-standard-entry-design.md`, `docs/x402-standard-entry-requirements.md`. Testnet only.

On the **hosted** Router the same entry is public at `https://router.subethalabs.com/x402/v1/routes/md-zusdc-eth-snapshot/resource`
while the demonstration is listed: **no Router principal headers are needed there** (the example below shows a local Router, which
requires them), and the hosted limits apply (`429` per source, `503` when the demonstration's limits are reached).

```ts
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";

const client = x402Client.fromConfig({
  schemes: [{ network: "eip155:84532", client: new ExactEvmScheme(account) }],
  // zUSDC is not one of the client's default assets: the buyer has to allow it explicitly (and should cap it).
  spendControls: { allowedAssets: [{ network: "eip155:84532", asset: "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f", maxAmountPerPayment: "20000" }] },
});
const response = await wrapFetchWithPayment(fetch, client)(x402Url, { headers: { "x-router-principal": principalId, authorization: `Bearer ${routerToken}` } });
```

What is different from the quote-first entry, and what to know before using it:

- **On a route with `pricing`, the amount is decided when the 402 is created** and differs from one 402 to the next; cap it with `maxAmountPerPayment` (it never exceeds the listed `source.amount`).
- **The Router's principal headers are still required** (`x-router-principal` and `Authorization: Bearer …`, as on every Router entry; the client resends the request headers unchanged).
- **There is no approval step on the Router.** Whether to pay is the client's own policy (`spendControls`).
- **Every `GET` without a payment creates a new facilitator order** and uses one unresolved slot until that order expires, and one
  slot of the total limit for good. With the default limits (3 unresolved) three unpaid `GET`s make the entry answer
  **503 + `Retry-After`** (never 402), and the quote-first entry shares the same limits.
- **A response to a request that carries `PAYMENT-SIGNATURE` is never a 402** and never carries `PAYMENT-REQUIRED`. Anything other
  than a delivery is **409** with `paymentId`, the public status and, while the payment is not settled, `mayStillSettleUntil` and
  `awaitingPaymentDoesNotMeanUnpaid: true`. A refused or unanswered verify or settle is **not proof that nothing was paid**.
  `paid_no_data` means the payment settled and the data was not delivered.
- **One order takes one credential.** Sending the same `PAYMENT-SIGNATURE` again returns the recorded result (the body again when
  delivered) and never settles twice; a different authorization for the same order is `409 credential_conflict` and is not forwarded.
- **A new `GET` after a failure is a new purchase** (a new order and a new signature). The Router never asks for a second signature in
  its responses, but it cannot stop an application from calling again, and it cannot stop a client that installed its own recovery hooks.
- Sign promptly: the client sets `validBefore = now + maxTimeoutSeconds`, and an authorization that outlives the order is refused
  locally (`409 payment_not_accepted`, not forwarded).
- Keep the `X-Router-Payment-Id` response header (or `paymentId` in the body) to read the result later with `GET /v1/purchases/{paymentId}`.
- x402 v1 (`X-PAYMENT`) is refused with 400. `@subetha/payer` does not list or pay this route.

## Credential handover: the Router returns a payment header, the buyer calls the upstream (`GET /x402/v1/handover/...`, local, testnet)

On every entry above the Router pays the upstream provider and returns the body. On this entry it does **not** call the provider
with a payment: the buyer pays the Router, the Router signs an x402 `exact` (EIP-3009) payment for the upstream with its own outbound
key, and returns that **header** to the buyer, who then sends the request to the upstream directly. The Router reads the upstream's
price (unpaid requests only) and never sees the paid response. Off unless `router.handover` is in the config; it works without
`router.dynamic` and `router.private`. Not on the hosted Router. Upstream: x402 on an EVM network, `GET` only.

```
GET /x402/v1/handover                                  description: profiles, fee rule, deadlines, disclosures
GET /x402/v1/handover/{usdc|zusdc}/{order}/{target}    the order
```

- `usdc` is paid with Base Sepolia USDC (standard x402), `zusdc` with Base Sepolia zUSDC (`subetha-exact`, SubEtha v2).
- `order` is 64 lowercase hex characters **created by the buyer** (random, one per purchase). It is the only thing that lets someone
  read the result later, so treat it like a secret. `target` is the upstream URL in base64url.
- A standard x402 v2 client (`@x402/fetch`) works unchanged: the first `GET` answers **402** with one `exact` requirement
  (upstream price + the Router's fee), the client signs and resends the same URL, and the answer is **200** with
  `{ paymentId, status: "credential_issued", upstream: { url, method }, header: { name, value }, expiresAt }`.
  Send `header` to `upstream.url` yourself before `expiresAt`. zUSDC needs `spendControls.allowedAssets` as in the example above.
- A plain `GET` of the same URL afterwards returns the same header again (no new payment, no new signature) until it expires
  (**410** `handover_credential_expired`). Nothing is refunded if the upstream refuses the header or it expires unused
  (testnet deployments never refund; a deployment whose route list carries a `refunds` block follows the terms listed there).
- A response to a request that carries `PAYMENT-SIGNATURE` is never a 402. Anything other than an issued header is **409** with the
  public status; `payment_unresolved` and `payment_not_completed` are **not proof that nothing was paid**.
- The returned header is a bearer value: the Router keeps it only in a private directory (`handover.vaultDir`, 0600 files) until it
  expires, and never writes it, or the `order` value, to the journal or logs.
- **Operators: never reuse a recipient address across entry kinds.** The USDC profile's `source.payTo` must be an address that no
  route or dynamic profile receives at, now or in the past; the Router refuses to start otherwise.

Config, local steps, the response table and the operating rule: `docs/credential-handover-acceptance.md`. Requirements and design:
`docs/credential-handover-requirements.md`, `docs/credential-handover-design.md`.

## Where the detail went

This file is the entry point. The working records live next to it:

| Document | What is in it |
|---|---|
| [`docs/ENGINEERING.md`](docs/ENGINEERING.md) | HTTP contract, purchase lifecycle, journal, env wiring, commands, settlement evidence with transaction hashes, MCP tool reference, running it locally |
| [`docs/DEPLOY.md`](docs/DEPLOY.md) | Deploying the hosted Router (EC2 + Docker + TLS) |
| [`CLAUDE.md`](CLAUDE.md) | The steps an agent follows to pay through this Router |
| [`docs/zktls-router-requirements.md`](docs/zktls-router-requirements.md), [`docs/zktls-router-design.md`](docs/zktls-router-design.md), [`docs/zktls-router-tasks.md`](docs/zktls-router-tasks.md), [`docs/zktls-router-acceptance.md`](docs/zktls-router-acceptance.md) | Private purchases (zkTLS): requirements, design (+§14 implementation deltas), task record, owner-run acceptance procedure (Japanese) |
| [`docs/zktls-router-proxy-requirements.md`](docs/zktls-router-proxy-requirements.md), [`docs/zktls-router-proxy-design.md`](docs/zktls-router-proxy-design.md), [`docs/zktls-router-proxy-tasks.md`](docs/zktls-router-proxy-tasks.md) | Private purchases over TLSNotary proxy mode (increment v1.5): default proxy with `private.mpcProfiles` opt-out, capability gate, Provider address pinned before inbound verify, lab contract LX-1..LX-7 (Japanese) |
| [`docs/zktls-router-thirdparty.md`](docs/zktls-router-thirdparty.md) | Private purchases against a third-party public-GET x402 Provider: compatibility conditions, unpaid pre-check tool (`tools/private-provider-precheck.ts`), `--provider-file` input path, owner gate (Japanese) |
| [`docs/zktls-router-v2-inbound.md`](docs/zktls-router-v2-inbound.md) | Private purchases paid over the SubEtha V2 burn-sale inbound (`sourceRail: subetha`, settle `eventId` as the issuance identity, payer tool `--burn-tx-hash`, V2 zUSDC table row, joint live records §11/§12) (Japanese) |
| [`zktls/README.md`](zktls/README.md), [`docs/zktls-public-import.md`](docs/zktls-public-import.md) | Source of the zkTLS `delivery` binary (pre-existing private work, imported 2026-12-05 with layout/build changes only): build, test, SRS, third-party licences, verification record |
| [`docs/zktls-router-open-items.md`](docs/zktls-router-open-items.md) | Open items with the zkTLS lab (704 B payload cap, framing; lab's answers §A-4) and the V2 facilitator boundary (§B, agreements and joint-run outcomes) (Japanese) |
| [`docs/credential-handover-requirements.md`](docs/credential-handover-requirements.md), [`docs/credential-handover-design.md`](docs/credential-handover-design.md), [`docs/credential-handover-tasks.md`](docs/credential-handover-tasks.md), [`docs/credential-handover-acceptance.md`](docs/credential-handover-acceptance.md) | Credential handover (the Router returns an upstream x402 payment header instead of calling the provider): requirements, design, task record, local steps and operating rule (Japanese) |
| [`docs/`](docs/) | Requirements and design per phase (Japanese) |

## Sources and license

- The source in this repository was newly written, and no code from the earlier `subetha-payment-router` PoC was
  copied. The PoC's results do not count as verification of this submission.
- The official `@zerc20/sdk` and the BUSL sources are neither vendored nor redistributed.
- `fs-ext` (MIT) is only fetched as an external dependency, and is not taken into the repository.
- The Router and payer code in this repository is licensed under the MIT license ([`LICENSE`](LICENSE)).
  Dependencies keep their own licenses.

