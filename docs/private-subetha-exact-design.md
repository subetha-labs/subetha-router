# Private purchase paid in zUSDC over `subetha-exact` — design note v1.1 (implemented on `task/private-subetha-exact`; default off; not deployed)

**Status (2026-12-05).** Sections 1–7 are the design as written before the implementation, with line references at `ec61dc6`. Section 8 records what
was built and **corrects** sections 2 and 3 where the implementation or the source reading showed them wrong; where they differ, section 8 holds.
The Coordinator's public verify endpoint (the "possible stronger check" of answer 2) is settled in `docs/private-subetha-exact-verify-finding.md`.

Goal: a zkTLS private purchase (`POST /v1/private/quotes` → `/v1/private/purchases`) paid with **zUSDC on Base Sepolia**
through the SubEtha v2 Coordinator, with the same standard x402 `exact` (EIP-3009) signature the `subetha-exact` rail
already takes for static routes and the handover entry. References are `file:line` at `ec61dc6`. "PoC" = the Proof of
Call repository (`release-0.1.2` worktree). Statements marked **[inferred]** are not stated by a document.

## 1. Requirements

In: a private profile may declare `sourceRail: "subetha-exact"` (zUSDC@84532, the one asset the table opens to that
rail, `src/shared/networks.ts:97`); quote, purchase, issuance identity, payer for the facts read, facilitator `release`
before issuance and `complete` after a known terminal. Default off: no behaviour changes unless such a profile is in
`private.profiles`.
Out: ordinary (non-private) dynamic purchases over this rail, formula pricing (`pricing` is static-route only,
`src/config.ts:796`), the standard-client entry, any Coordinator change, mainnet, the Proof of Call repository,
deployment. This lifts S-7 of `docs/subetha-exact-inbound-requirements.md:25` for private purchases only.

## 2. Size verdict

**Small, no new protocol, no Coordinator change.** The survey's blocker is wrong: the adapter already returns an
`eventId` on a settled payment (`src/adapters/inbound/subetha-exact-classify.ts:297`, the authorization nonce), and the
handover entry already issues from it (`src/core/handover.ts:805-807`). Estimate: **about 150–200 changed lines in
`src/` across 8 files**, plus 300–450 lines of tests. Nothing was edited in `src/` or `tests/` (owner's change of plan).

| File | Change |
|---|---|
| `src/config.ts` | accept the rail on a dynamic profile (`:191`, `:969-971`); table check without a recipient (`:1444-1449`); private-only, like `subetha` (`:1479-1485`); allow it in `private.profiles` (`:1578-1582`); total cap `maxUpstreamAmount + max fee ≤ 20,000` as handover does (`:1291-1293`); Coordinator env required when such a profile exists (`:1749-1752`) |
| `src/main.ts` | build the adapter when a private profile uses it (`:1474-1482`); map the profile to the single `subetha-exact` rail (`:644`); keep the decorative `source.payTo` out of the operator set (`:556`, and `private-x402.ts:34`, `private-mpp.ts:165`) |
| `src/core/dynamic.ts` | refuse non-private use (`:370`, `:570`); record `payer` for this rail too (`:842`) |
| `src/core/private.ts` | rail type (`:78`); map `InboundOfferError` from `createOffer` (`:499` has no catch today; the adapter throws on limits, `subetha-exact.ts:322-324`); require `eventId` for this rail (`:644`); `release` before the reservation (`:650`); `complete` report |
| `src/http/projection.ts` | do not list a recipient for this rail (`:28`) |

## 3. Design answers

**1. Issuance identity and what the adapter gives.** The private leg needs from the inbound rail: `preflight`,
`verify`, `settle` (`src/core/dynamic.ts:633`, `:745`, `:823`), a settled `txRef` plus `eventId`, and the payer. It
reserves issuance on `rail|network|txRef|eventId` and on the intent hash, atomically with the journal row
(`src/core/private.ts:640-651`, `src/core/store.ts:1208-1225`); the consumed-payment set is shared with the handover
entry (`store.ts:1228-1230`). `subetha-exact` already provides all of it: `settle` binds the order to the buyer's
authorization, submits at most once and decides only from the Coordinator's reconcile
(`src/adapters/inbound/subetha-exact.ts:574-624`), returning `{txRef, eventId: nonce}`. On a quote-entry offer the nonce
must equal the Coordinator's order id (`subetha-exact.ts:486`), and the order id is the quote id (`private.ts:517`).
Missing: the `eventId` requirement names only `x402`/`subetha` (`private.ts:644`); `payer` is written only for `x402`
(`dynamic.ts:842`); the dynamic leg never calls `release`/`complete` (static and handover do:
`src/core/orchestrator.ts:1472-1500`, `handover.ts:745-773`, `:895-925`).
Security argument. One payment → one order: (a) the signature covers `to` = the order's own address, `value`, and
`nonce` = order id; preflight rejects any other (`subetha-exact.ts:474-487`), so a credential signed for one quote
cannot be presented to another quote, profile or principal (the purchase also checks principal, owner key and request
id first, `dynamic.ts:558-577`). (b) The token consumes `(from, nonce)` once on chain, and the Coordinator binds one
authorization per order. (c) The Router's reservation refuses a second issuance for the same `txRef|eventId` or the
same intent, across restarts and across the handover entry. (d) The offer's `routeBinding` hashes profile, method, URL
and intent (`private.ts:498`), and the Coordinator order carries its digest (`subetha-exact.ts:373`, `:382`).
Unknown outcomes stay as they are: every post-promotion settle failure is a durable `unknown` with
`mayStillSettleUntil` (`dynamic.ts:860-867`); nothing is refunded. `release` runs before the reservation, so a refused
or unknown release ends as `paid_undelivered` (not issued) and is reported `failed`; `delivered_private` reports
`delivered`; `unknown` reports nothing (requirements FR-6). No startup sweep for `delivered_private` in v1 (the
orchestrator's sweep covers `paid_undelivered` only, `orchestrator.ts:1661-1669`); `npm run subetha-exact:inspect`
shows the rest.

**2. Quote subject.** `source.rail: "subetha-exact"`, `network: eip155:84532`, `asset: 0x32c8…3D9f` (6 decimals),
`amount` = upstream price + profile fee (fixed per quote; no settlement-cost formula), `payTo` = **the order's own
address**, `expiresAt` = min(order expiry, now + 120 s) (`subetha-exact.ts:427`; `ROUTER_SUBETHA_EXACT_OFFER_SECONDS`
widens it), `offer.extra.name/version` = `zERC20 USD Coin`/`1`, `challengeNonce` = order id = `quoteId`,
`fundsMoveOnCredential: false`; `private.inbound.payTo` repeats the address and `fundsMoveAt` stays
`router_purchase_settle_before_issuance` (`private.ts:411`, `projection.ts:249-256`). Hard cap: total ≤ 20,000 base
units = 0.02 zUSDC (`src/shared/subetha-exact.ts:12`).
Per-order recipient trust: **this repository contains nothing a buyer can check a per-order address against** (no
registry read, no published derivation; the Router itself only checks the order view against its own digests).
Residual trust, stated plainly: *the requester trusts the Router's quote for the recipient, within the mandate's amount
cap and the 0.02 zUSDC rail cap*; a wrong address loses at most that one amount. What the requester can pin at setup
instead of one recipient: network, asset, EIP-712 domain, `rail`, nonce = `quoteId`, `validBefore ≤ expiresAt`.
Possible stronger check **[inferred, unverified]**: the Coordinator's `POST /p/<tenant>/exact/verify` is called without
a Provider token (`subetha-exact.ts:516`), so a requester could pin the tenant URL and ask the Coordinator itself
whether its payload matches an order. Whether that endpoint rejects an unknown `payTo` needs the Coordinator team.

**3. Config surface.** A dynamic profile with `sourceRail: "subetha-exact"`, listed in `private.profiles`;
`source.payTo` stays a required but unused field, as for `subetha` today (`main.ts:555-556`). Host needs
`ROUTER_SUBETHA_EXACT_FACILITATOR_URL` (`https://facilitator-testnet.subethalabs.com/p/<provider-id>`) and
`ROUTER_SUBETHA_EXACT_TOKEN_FILE` (0600); optional `ROUTER_SUBETHA_EXACT_SETTLE_FACILITATOR_URL` /
`…_SETTLE_TOKEN_FILE` (required together when the settle target is SubEtha's own, `config.ts:1775-1778`).
A dedicated token is possible and is the existing pattern: each Router is its own Provider with its own id, wallet and
token (`router-local`, `router-hosted`: `docs/subetha-exact-inbound-acceptance.md:35-36`, `:48`, `docs/DEPLOY.md:880`);
the settle caller is registered per tenant list (`DEPLOY.md:962`, `:977`). So the witness Router gets a **new Provider
(e.g. `router-witness`) and a new settle-caller registration**; the hosted tokens never go to the demo host. Both
registrations are done on the Coordinator side (self-service needs an invite code).

**4. Requirements for the Proof of Call repository.** (a) The recorded payer exists once `dynamic.ts:842` includes this
rail: same EIP-3009 `from`, so the gateway's payer check and the facts read (`private.ts:1219-1220`) work unchanged.
(b) The requester must accept a per-order recipient for this rail instead of the pinned one (answer 2), and sign with
the zUSDC domain; the Router's signing helper already signs such offers from the table
(`tools/sign-classify-evm.ts:74-91`). (c) Mandate cap ≤ 20,000 base units; the upstream price plus fee must fit.
(d) Quote → purchase within ~120 s. (e) `GET /v1/witness` should publish rail/asset rather than one recipient.
(f) Caddy routes are unchanged.

**5. Local test plan (no hosted system).** Router: real mode with a private profile as in answer 3, the two env vars
above pointing at a **Provider registered for this test** (or the existing `router-local` one; token file by name
only), journal in a fresh directory, `ROUTER_PRIVATE_FACTS_PORT` optional. Payer: a throwaway key with zUSDC on Base
Sepolia (no ETH needed): mint → approve → wrap per the Provider quickstart §1 (`subetha-exact-inbound-acceptance.md:52`).
Driver: `tools/private-payer.ts` (`SUBETHA_PAYER_PRIVATE_KEY`, `PRIVATE_PAYER_TOKEN`, `--inbound-network eip155:84532
--inbound-asset <zUSDC>`, `--scope-file`); it must learn that a zUSDC offer on 84532 is a signed x402 inbound, not a
burn-sale (`tools/private-payer.ts:517`, `:594`) — a tools change, outside `src/`. Proof wanted: quote shows the
per-order address; purchase `awaiting_session`; session, `attest` → `delivered_private`; inspect shows the order
released and completed.

## 4. Tests to write (new rail, nothing weakened)

Config: accepted only in `private.profiles`; wrong asset/network refused; total above 20,000 refused; env missing
refused. Core (fixture Coordinator `tests/fixtures/subetha-exact-facilitator.ts`): happy path with `eventId`, payer and
`source_released`; replay of the same credential on a second quote (`nonce_mismatch`); wrong recipient, wrong amount,
wrong asset (`credential_mismatch`/`offer_mismatch`); expired order (`offer_expired`, `approval_expired`); Coordinator
down at quote (`source_offer_unavailable`), at verify, at bind/reconcile (`unknown`, never `not_sent`); release refused
/ unknown → `paid_undelivered`, no issuance, `failed` reported; missing `eventId` → `private_inbound_identity_missing`;
same `txRef|eventId` across private and handover → `private_issuance_duplicate`; non-private quote on the profile →
`private_only_profile`; listing carries no recipient. Then `npm run types` and the full suite.

## 5. Deployment topology today

| | Hosted Router `router.subethalabs.com` | Witness Router (PoC demo host) |
|---|---|---|
| Instance | Docker image behind Caddy → `127.0.0.1:8787` (MCP, `/healthz`), `docs/DEPLOY.md:887`, `:1164-1177` | "a separate instance with its own keys and journal", PoC `docs/ARCHITECTURE.md:42-43`; unit `poc-router`, start script `/srv/poc/start-router.sh`, PoC `live/DEPLOY.md:351-362` |
| Static routes / dynamic profiles | ten routes, fifty-six profiles, `CLAUDE.md:80` | static routes exist (config requires some, `src/config.ts:1475-1477`) but are not routed publicly: Caddy forwards only the private routes, PoC `live/deploy/witness.Caddyfile:25-36` |
| `subetha-exact` / zUSDC | on: Provider `router-hosted`, route `md-zusdc-eth-snapshot` (capped demonstration), `DEPLOY.md:824`, `:832`, `:864` | not mentioned in either repo; the env additions carry no Coordinator variable (PoC `live/deploy/poc-router.witness.env.example`) → **[inferred] off** |
| Handover | on since 2026-12-04, zUSDC profile `ho-zusdc`, `DEPLOY.md:1045-1047`; PoC `ARCHITECTURE.md:94-97`. `README.md:452` still says "Not on the hosted Router" (stale) | not mentioned → **[inferred] off**; `/x402/...` is never routed, `witness.Caddyfile:36-37` |
| Private purchases | "zkTLS の秘匿購入（設定なし）", `DEPLOY.md:803`; no later record in `DEPLOY.md` → **[inferred] still off** | on: profiles `priv-a-x402-get`, `priv-3p-x402-get`, PoC `live/DEPLOY.md:14`, `:181`; paid in Base Sepolia USDC via an x402 facilitator, `:17`, `ARCHITECTURE.md:86` |
| Facts listener | never set: `docs/witness-facts.md:29-30` | `ROUTER_PRIVATE_FACTS_PORT=8511`, loopback, never proxied; main listener 8510, PoC `live/DEPLOY.md:320-321`, `:393` |
| Principals | `judge:public`, fixed by `tools/remote-mcp.ts`, `DEPLOY.md:1525` | `owner` (the demo's, secret) and `witness-public` (token published by design), PoC `live/DEPLOY.md:393-397`, `poc-router.witness.env.example:10-13` |
| Coordinator / facilitators | Provider of `https://facilitator-testnet.subethalabs.com/p/router-hosted` (`DEPLOY.md:864`); settle caller id `router`, tenants `["router-hosted"]` (`:962`, `:977`); also hosts its own EVM facilitator under `/evm-facilitator/` (`:637`) | no relation to the Coordinator today **[inferred]**; roles as PoC `ARCHITECTURE.md:78-79` describe them |

## 6. Rollout for the witness Router (each host step needs the owner's go-ahead)

1. Register a Provider and a settle caller for the witness (Coordinator side); token files on the demo host, 0600.
2. Merge and build the Router at the new commit next to the current checkout (PoC `live/DEPLOY.md:366-372`).
3. Drain: pause demo paid work and witness admission, remove `@router_buy`, wait past every purchase's deadlines
   (PoC `live/DEPLOY.md:331-344`).
4. Add the profile and the env lines to the start script; same journal path; restart; check listing and one unpaid quote.
5. Requester change released in the PoC repository (answer 4), then one paid run, then re-open admission.

## 7. Open questions for the owner

1. Recipient trust: accept "trust the Router's quote within the cap", or ask the Coordinator team for a buyer-side check?
2. A new Provider `router-witness` and settle-caller registration: who registers, and is an invite code available?
3. The 0.02 zUSDC cap and the 120 s offer window: do the two demo APIs' prices plus fee fit, and is 120 s enough for the requester?
4. `complete` without a startup sweep for `delivered_private` in v1: acceptable for the recording?
5. Keep the unused required `source.payTo` on such profiles, or make it absent (a wider type change)?
6. Is the hosted Router's private-purchase state still "not configured" (only `DEPLOY.md:803` speaks to it)?

## 8. Implementation record and corrections (2026-12-05)

**Changed in `src/`** (about 200 added lines; no adapter, facilitator or Coordinator change):

| File | What |
|---|---|
| `src/config.ts` | `DynamicProfile.sourceRail` admits `"subetha-exact"`; such a profile must be listed in `private.profiles`; its source is checked against the table without a recipient; `maxUpstreamAmount` (converted to the source's decimals) plus the largest fee (rule, `fee.min`, and for a gas-indexed MPP destination the ceiling `destination.maxFee`) must not exceed 20,000; the Coordinator settings are required when such a profile exists; the synthetic rails refuse it |
| `src/main.ts` | the one adapter is built when a private profile uses the rail (same network and asset as every other user of it); the profile maps to the rail key `subetha-exact`; the decorative `source.payTo` stays out of the operator set; with `budgetGate`, the settle-acceptance check also covers these profiles |
| `src/adapters/outbound/private-x402.ts`, `private-mpp.ts` | the decorative `source.payTo` is not an operator address for this rail |
| `src/core/dynamic.ts` | an ordinary quote or purchase on such a profile is `private_only_profile`; the settle row of a private purchase records `payer` (the EIP-3009 `from`) for this rail too |
| `src/core/private.ts` | `InboundOfferError` from `createOffer` becomes a quote refusal; the source tag is passed to the adapter for this rail; `eventId` is required **and must equal the quote id**; `release` before the re-read and the reservation; `complete` reports |
| `src/core/orchestrator.ts` | passes the source tag to the private quote |
| `src/http/projection.ts` | the listing shows no `source.payTo` for such a profile |

`tools/private-payer.ts`: zUSDC on 84532 (the table's `subetha-exact` asset) is a signed x402 inbound: it needs the key, refuses `--burn-tx-hash`, and before
the latch the offer must pass the same table checks as `npm run sign` (domain, 20,000 cap, expiry, no funds on signing), be the asset the run was started
with, and carry `challengeNonce` = `quoteId`. `--recover --chain` reads the zUSDC leg like the USDC one.

**Corrections to sections 2–4.**

1. **Quote failure codes (section 2, table; section 4).** `createOffer` failures are mapped as the static quote maps them: `source_offer_unavailable`
   (limits, Coordinator unreachable, 5xx, 429) **or `source_offer_refused`** (the Coordinator's definite refusals, for example a rejected Provider token), each
   with the adapter's fixed detail as `reason`. The private quote entry has no `Retry-After`; both answer HTTP 502 (the entry's default; `src/http/app.ts` was
   not changed).
2. **Order of `release` (answer 1).** `release` runs first in the private leg — after the settlement, before the second upstream re-read and before the
   reservation — as the handover entry does (`src/core/handover.ts:745-773`). The note said "before the reservation" only.
3. **"Refused or unknown release … is reported `failed`" is wrong.** A completion report needs the delivery key of a successful release. A refused or
   unknown release ends as `paid_undelivered` (`source_release_refused` / `source_release_unknown`) and **reports nothing** (the static leg behaves the same,
   `orchestrator.ts:1494-1499` with `reportComplete` finding no release). `failed` is reported when the release succeeded and the purchase then ended
   without an issuance (upstream offer changed or unavailable, approval expired, identity missing, proxy pin missing, Router draining).
4. **`complete: delivered` is sent after the attest answer**, in the background under the purchase's lock (the adapter's completion budget is 35 s; the
   attest response does not wait for it). A failed report leaves `source_complete_unreported`; as stated, nothing retries it for `delivered_private`.
5. **A release whose row cannot be journaled** answers a fixed `unknown` (`source_release_unknown`) and closes private purchases until restart, like every
   other journal failure in the private leg. Nothing is issued.
6. **Identity check added.** Besides requiring `eventId`, the private leg refuses to issue when the settled `eventId` is not the quote id
   (`private_inbound_identity_missing`). On this entry nonce = order id = quote id by the adapter's preflight, so a difference means the settle result is not
   this quote's payment.
7. **Issuance identity across entries.** Both entries write `subetha-exact|<network>|<txRef>|<eventId>` into the one consumed-payment set
   (`store.ts`), where `eventId` is the authorization nonce. On the private entry the nonce is the order id, on the handover entry it is the buyer's own, so
   the two entries can only collide on the same on-chain authorization — which is the case the shared set exists for.
8. **Coordinator down at verify** (section 4) is `awaiting_payment` / `verify_failed` before anything is promoted or submitted (`unknown` begins at bind).
   With `subethaExact.unansweredVerifyIsUnknown` an unanswered verify is `source_verify_unavailable`; both are before the Router sends anything.
9. **Expired order** (section 4): the approval deadline is never later than the offer's expiry, so the core refuses first (`approval_expired`, or
   `unknown_quote` once the quote ledger dropped the lapsed quote); the adapter's `offer_expired` is reached only through `preflight` directly.
10. **Per-order recipient (answer 2).** The "possible stronger check" is no longer inferred: see the finding. `isValid: true` means the recipient is an
    order of that Provider registration for that amount; it does **not** say the order is open.
11. **Size (section 2).** About 200 added lines in `src/` across 8 files (the estimate said 150–200 across 8), one new test file of about 640 lines, and about 70 lines added to the
    payer tool's tests.

**Tests.** `tests/unit/private-subetha-exact.test.ts` (24 tests: configuration, listing, quote subject, the non-private refusal, Coordinator down at quote,
happy path with payer / identity / release / complete, replay across quotes, profiles and principals, wrong asset / recipient / amount / validity / nonce /
domain, expired offer, Coordinator down at verify, unknown at bind / submission / reconcile, release refused / unknown, released-then-not-issued, missing or
foreign payment identity, the public verify request / answer pair) and three added to `tests/unit/private-payer-burn-sale.test.ts`. The same payment across
the two entries is covered by the existing shared-set tests (`tests/unit/handover-core-issue.test.ts`, "発行の一意性"), which do not depend on the rail; no
new end-to-end test drives a handover purchase and a private purchase with one authorization.

**Recordings for the requester side** (no secret; the payer key is generated per run and discarded; the owner key in the quote is a placeholder):
`tests/fixtures/private-subetha-exact/private-quote.json` (the document `POST /v1/private/quotes` returns) and
`tests/fixtures/private-subetha-exact/verify-pair.json` (one request / answer pair of the Coordinator's public verify, and one refusal).
