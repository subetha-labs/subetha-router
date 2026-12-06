# ZR0 — the Coordinator's public `exact/verify` and who can submit a zUSDC authorization

Read-only finding for requirement Z-16 (Proof of Call, requester-executor increment). Nothing was called, nothing was
changed. Sources, all read on 2026-12-05:

- **Router**: this repository at `ec61dc6` (paths as written).
- **Protocol** (`P:`): the SubEtha protocol repository at `6a6f185` (the files below are identical on its `origin/main`,
  `6ac6b09`). `P:multi-routes` = `apps/facilitator/src/multi/multi-routes.ts`, `P:multi-daemon` =
  `apps/facilitator/src/multi-daemon.ts`, `P:exact-routes` = `apps/facilitator/src/exact-routes.ts`, `P:limits` =
  `apps/facilitator/src/multi/limits.ts`, `P:exact-settle` = `packages/zerc20-v2-adapter/src/exact-settle.ts`,
  `P:backend` = `packages/zerc20-v2-adapter/src/burn-sale-backend.ts`, `P:settle-http` =
  `apps/settle-facilitator/src/http.ts`, `P:settle-chain` = `apps/settle-facilitator/src/chain.ts`.
- **Not available**: the source of the deployed V2 zUSDC token contract (`0x32c8…3D9f`) is not in either repository.
  Statements about the token are marked **[inferred]** and say from what.

"Verified" below means: read in the cited source line. It does not mean observed on the hosted system; the hosted
Coordinator's deployed commit and environment were not read.

## Conclusion: **rely on it**

**Scope of the conclusion: recipient and amount validation only.** A positive answer says that the signed recipient is
an order of the pinned Provider registration and that the signed value is that order's amount. It does **not** say
that the order is open or unexpired, that the Router will accept the purchase, or that the payment will lead to an
issuance; and it does not protect the authorization once it has left the requester (section 6, including the
paid-without-issuance case after a positive answer).

The requester may call `POST <origin>/p/<providerId>/exact/verify` with its signed authorization before it releases
that authorization to the Router. The call needs no token, changes nothing in the Coordinator's ledger, and gives the
Coordinator nothing it does not receive seconds later anyway: the Router sends the same body to the same endpoint as
the first step of every purchase (`src/adapters/inbound/subetha-exact.ts:514-516`). The residual exposure is stated in
section 6. Two corrections to the design are in section 7 (the answer says "an order", not "an open order").

## 1. Authentication and inputs (verified)

- **No token.** `verify` and `settle` are mounted on the public router before the Bearer middleware
  (`P:multi-routes:317-318`; the Bearer check starts at `:347`). The file header says so (`:5`). The Router calls it
  with `auth: false` (`subetha-exact.ts:516`).
- **Body**: `{ x402Version, paymentPayload, paymentRequirements }`, JSON, at most 64 KiB (`P:multi-routes:315`).
  Only `paymentPayload` (an object) is required; without it the answer is HTTP 400 `{ isValid: false, invalidReason:
  "invalid_request" }` (`:305-308`, `:321`). `paymentRequirements` is optional but, when present, must equal the
  ledger's (below).
- It takes a **signed** authorization and nothing else: the signature is checked first, before any lookup
  (`P:multi-routes:322-323`, `validlySigned` at `:96-108`: EIP-712 `TransferWithAuthorization` over the configured
  token domain, recovered address = `from`). An unsigned, dummy or wrongly signed payload gets the fixed refusal and
  tells nothing about the recipient. **The check cannot be made before signing.**

## 2. What `isValid: true` means (verified)

The answer is HTTP 200 `{ isValid: true, payer }` (`P:multi-routes:310`, `P:exact-settle:353`) only when all hold:

1. the signature is valid for the token domain (`P:multi-routes:323`; again `P:exact-settle:350`);
2. `<providerId>` is a registered, available tenant (`P:multi-routes:325-326`, `:332-333`);
3. `authorization.to` is the pay-to address of **an order in that tenant's ledger** (`P:multi-routes:338`,
   `genOfPayTo` at `:139-142`; `P:exact-settle:234-235` → `exactOrderByPayTo`, `P:backend:756-758`);
4. `paymentRequirements` (when sent) and `paymentPayload.accepted` equal the requirements rebuilt from that order:
   scheme, network, asset, **amount**, payTo, `maxTimeoutSeconds`, `extra.name`, `extra.version`
   (`P:exact-settle:236-239`; rebuilt at `:218-225`). Other `extra` keys are not compared;
5. the payer is an EOA and not the daemon's (unused) broadcaster address (`P:exact-settle:192-196`, `:247-248`);
6. the official x402 `exact` verification passes against the ledger's requirements, through a read-only signer
   (`P:exact-settle:251-256`; the signer's writes throw, `:170-178`). What that library checks (validity window,
   balance, nonce state) was **not read**; the fixture models `validBefore ≥ now + 6 s`, `validAfter ≤ now` and the
   value (`tests/fixtures/subetha-exact-facilitator.ts:468-470`).

**Not checked by verify: the order's state or expiry.** `exactOrderByPayTo` returns an order in any state
(`P:backend:756-758`) and `verify` never reads `state` or `expiresAt` (`P:exact-settle:244-257`). Those are checked
only at bind (`:623-624`). So `isValid: true` says "this recipient is an order of this Provider registration, for this
amount", **not** "an open order".

## 3. Refusals (verified)

- **Unknown `payTo`, another tenant's `payTo`, unknown provider id, bad signature, mismatching requirements**: HTTP
  200 with the one fixed body `{ isValid: false, invalidReason: "invalid_payment" }` (`P:multi-routes:90`, `:323`,
  `:326`, `:338-339`; masking set `PUBLIC_MASKED` at `P:exact-settle:28`, applied at `:352`). Another tenant's order
  is simply unknown in this tenant's ledger (`P:multi-routes:336-338`). The caller cannot tell these cases apart.
- **Not masked** (HTTP 200, `isValid: false`, with `payer`): `payer-not-eoa`, `payer-is-broadcaster`, `verify_failed`
  (the chain read failed) and the official library's own reasons (`P:exact-settle:248`, `:254-256`).
- **No answer about the recipient**: HTTP 503 `facilitator_unavailable` (tenant unavailable, `P:multi-routes:333`),
  503 with a guard's code and `Retry-After: 5` (`:239-253`, `:330`), 503 on the tenant lock timeout (`:300`), 500
  `internal` (`:302`), 429 `rate-limited` (section 5), 400 `invalid_json`, 413 `too_large` (`:392-399`).

A requester must therefore release only on HTTP 200 with the boolean `isValid === true`, treat every other 200 as
"refused" and everything else as "unavailable" — as design 14.9 step 3 already says.

## 4. Side effects of a verify call (verified)

- **Nothing is stored.** `verify` reads the ledger, reads the chain and returns (`P:exact-settle:244-257`). It does
  not record the authorization, bind it to the order, change the order's state, or count against a per-order,
  per-payer or per-source limit: the daemon's service has no budget (`noBudget`, `P:exact-settle:23-26`,
  `P:multi-daemon:243`) and no send limits (`policy: { mode: "open", maxOrders: … }` without `limits`, `:244`), so
  the limit branch at `P:exact-settle:250` reads nothing. No signature material is logged (`P:exact-settle:11`,
  `:31-33`).
- **It does not enable a later settle.** The multi-tenant daemon never broadcasts (`canBroadcast: () => false`,
  `P:multi-daemon:245`; header `:10-13`); its settle path returns from the reconcile-only branch
  (`P:exact-settle:293-296`).
- What a verify call does consume: one slot of the shared verify/settle rate window (section 5), the tenant's shared
  lock for the duration of the request (`P:multi-routes:297-298`, `:331`), and chain reads under the request guard.
- For contrast, the **public `settle`** on the same path *does* write: for an unbound order it records the presented
  authorization as "observed" (`P:exact-settle:573`, `P:backend:1164-1174`), which then blocks any other
  authorization for that order. A requester must never call `settle`.

## 5. Who can settle, and rate limits

**Through SubEtha's software, only with the Provider's bind (verified).** Bind is a Bearer route of the tenant
(`P:multi-routes:347-358`; `P:exact-routes:170-171`) and also requires the order's requester and resource digests,
which only the Router holds (`P:exact-routes:175`; the Router sends them at `subetha-exact.ts:572-577`). SubEtha's
own settle facilitator needs a caller token on every route (`P:settle-http:4`) and refuses an authorization that is
not bound to an order of the caller's tenant (`settle_not_bound`, `P:settle-http:193-194`, `:242-244`). The Router
submits at most once and only after `bound` (`subetha-exact.ts:587-604`), then decides from the Coordinator's
reconcile alone (`:613-624`). So the Coordinator cannot settle an authorization it saw at verify through any of its
own code paths, and neither can SubEtha's settle facilitator without the Router's bind.

**On chain, any holder of the signed authorization can submit it [inferred; the token source was not available].**
What supports it:

- the signature is over the EIP-3009 type `TransferWithAuthorization` (`P:multi-routes:93`, `:104`;
  `src/shared/eip3009.ts:11`, `:82`), and every submitter in source calls `transferWithAuthorization`
  (`tools/evm-facilitator.ts:2282`, `:2346-2350`; `P:settle-chain:36`, `:50`; `P:exact-settle:410`). EIP-3009's
  payee-only entry point (`receiveWithAuthorization`) uses a different signed type and appears nowhere in either
  repository's code;
- the submitters are not the payee: a facilitator's own key (`tools/evm-facilitator.ts:2346`), and SubEtha's settle
  facilitator batches through Multicall3 `aggregate3` (`P:settle-chain:56-59`), where the token's caller is the batch
  contract;
- the payee is a per-order burn address ("the sale's one-time burn address", `P:backend:755`), so a payee-only rule
  could not be met by anyone;
- the Coordinator is written for it: an authorization "may still be used by anyone until validBefore"
  (`P:exact-settle:565-566`) and a payment is admitted "whoever broadcast it" (`:495-496`, `external-broadcast` at
  `:559`, `:636`).

**Rate limits on verify (verified in code; deployed values not read).** One fixed window shared by public `verify`
and `settle`: per client IP and global, both must admit (`P:limits:81-93`); refusal is 429 `{ error: "rate-limited" }`
with `Retry-After`. Code defaults: 120 per minute per IP when the daemon is given no value (`P:multi-daemon:371`) and
3,000 per minute global (`P:limits:73`, `:251`); the operations document lists 600 / 3,000 for the deployment
(`docs/FACILITATOR-OPERATIONS.md:896` in the protocol repository). The client IP is the socket's, or
`CF-Connecting-IP` when the peer is loopback (`P:limits:22`). There is no per-order or per-payer limit on verify.

## 6. Residual exposure, precisely

From the moment the requester sends the signed authorization to the Coordinator:

1. **Who holds it.** The Coordinator's operator and whatever terminates TLS in front of it (the daemon expects a
   loopback tunnel peer, `P:limits:22`) hold a signature that is valid on chain until `validBefore`. The software
   does not keep it (section 4); a modified or logging deployment could.
2. **What a holder can do.** Submit it on chain at its own gas cost. The transfer can only be `value` (≤ 20,000 base
   units = 0.02 zUSDC, the rail cap; the requester's mandate may be lower) from the payer to the signed `to`, once
   (`(from, nonce)` is consumed), before `validBefore` (the requester signs at most 150 s ahead). It cannot be
   redirected, increased or repeated.
3. **When the check said yes: paid without issuance remains possible.** `to` is an order of the pinned Provider, and
   nothing more is established (verify checks neither the order's state nor its expiry, section 2). If a holder
   submits the authorization early, the transfer pays that order. Whether the requester then receives its call
   depends on conditions the positive answer does not cover, **all** of which must hold:
   - the purchase reaches the Router before the quote's approval deadline and the offer's expiry (the Router refuses
     a late purchase before it looks at any payment: `approval_expired`), and the requester actually sends it (a
     crash, a lost connection or its own lifetime bound can prevent that);
   - the order is still eligible at the Coordinator when the Router binds: open and unexpired, or the use already
     admitted for exactly this authorization (`P:exact-settle:596-611`, `:623-624`, `:630-638`). A use the
     Coordinator classifies as late (`late-paid`), or cannot admit yet (`pending`), is not a settled payment for the
     Router, which then records `unknown` and issues nothing (`src/adapters/inbound/subetha-exact-classify.ts:286-287`);
   - the Router's own steps after the settlement succeed (release, upstream re-read, reservation, issuance).
   Example: verify answers yes shortly before the offer expires; a holder submits the authorization; the requester's
   purchase arrives after the approval deadline. The requester has paid and gets no issuance and no refund, although
   it proceeded. **The exposure after a positive answer is therefore the same bounded amount as after a negative
   one**: the signed value, to the signed address, once, before `validBefore`. What the positive answer changes is
   only who receives it (an order of the pinned Provider) — and that the same transfer, when the conditions above
   hold, is the payment the purchase needed anyway.
4. **When the check said no, failed or timed out.** The requester does not release, but the authorization is out.
   It **cannot conclude "not paid"**: until `validBefore` the amount may still move to the quoted address, and the
   expiry does not undo a transfer made before it. Maximum loss: that one amount, to that one address.
5. **What the Coordinator learns earlier than today.** The payer's address, network address and signature, and
   that this payer is about to buy — in the case where the requester then does not purchase, it learns something
   the Router never does. In the normal case it learns the same things a few seconds later from the Router.
6. **What the answer is worth.** A statement by the Coordinator, not a proof; the provider id pinned at setup had
   nothing independent to be compared with. The check also says nothing about the order being open (section 2).

## 7. For the design (14.9, 14.6, D-6)

1. **"Open order" overstates the answer.** Every string that says the Coordinator confirmed "an open order of the
   witness Router's Provider registration" should say "an order of …". Openness and expiry are enforced later, at the
   Router's bind, not by verify.
2. **The check also covers the amount**: `isValid: true` implies the signed value and the sent requirements equal
   the order's amount. The disclosure may say so; it is not required.
3. The request must carry `paymentRequirements` with exactly `scheme, network, asset, amount, payTo,
   maxTimeoutSeconds, extra: { name, version }` taken from the quote's offer, and `paymentPayload` with
   `x402Version, scheme, network, accepted, payload` (the Router's shape, `subetha-exact.ts:436-441`, `:514`). A
   requirements object that differs in any compared field is answered with the same `invalid_payment` as a foreign
   recipient, so a formatting error on the requester's side looks like a refusal.

## 8. Request / answer pair to freeze

Recorded from the fixture Coordinator (`tests/fixtures/subetha-exact-facilitator.ts`, which models the routes above)
by `tests/unit/private-subetha-exact.test.ts`, with a throwaway test key; the file is
`tests/fixtures/private-subetha-exact/verify-pair.json` (request body exactly as the Router sends it, and the
answer). Shape:

```json
{
  "request": {
    "method": "POST",
    "path": "/p/<providerId>/exact/verify",
    "headers": { "content-type": "application/json" },
    "body": {
      "x402Version": 2,
      "paymentPayload": {
        "x402Version": 2,
        "scheme": "exact",
        "network": "eip155:84532",
        "accepted": { "…": "the quote's source.offer, unchanged" },
        "payload": {
          "challengeNonce": "<order id = quoteId>",
          "authorization": { "from": "0x…", "to": "<offer.payTo>", "value": "<offer.amount>", "validAfter": "0", "validBefore": "<unix seconds ≤ offer.extra.expiresAt>", "nonce": "<order id>" },
          "signature": "0x…"
        }
      },
      "paymentRequirements": { "scheme": "exact", "network": "eip155:84532", "asset": "0x32c8…3D9f", "amount": "<offer.amount>", "payTo": "<offer.payTo>", "maxTimeoutSeconds": 150, "extra": { "name": "zERC20 USD Coin", "version": "1" } }
    }
  },
  "answer": { "status": 200, "body": { "isValid": true, "payer": "0x…" } },
  "refusal": { "status": 200, "body": { "isValid": false, "invalidReason": "invalid_payment" } }
}
```

`maxTimeoutSeconds` is copied from the offer (the order's `floor(ttl / 2)`; 150 with the fixture's 300 s orders), never computed by the caller.
The same test asserts the three statements a requester relies on, against the fixture: no token is sent; a validly signed authorization to an
address that is not an order of the provider id, and any authorization under an unknown provider id, get the same fixed refusal; and after a
verify call the order is unchanged (`open`, no authorization bound) and the Router's purchase of it proceeds normally. The fixture models the
source of sections 1–4; it is not evidence about the hosted Coordinator.

## 9. Not verified

The token contract's source and its submission rule (section 5, inferred); what the official x402 library checks
inside verify; the hosted Coordinator's deployed commit, environment and rate values; whether anything in front of the
hosted Coordinator logs request bodies.
