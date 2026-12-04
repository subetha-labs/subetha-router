# Witness facts read (requirements, design and tasks) v1

Scope: task T3b of the witness design in the SubEtha Proof of Call repository (`specs/witness-design.md` sections 4.3, 4.4
and 14.1 C1/C2/C3; `specs/witness-tasks.md` T3b). The witness gateway (S) runs next to a Router on the same host and starts
the zkTLS executor for a private purchase on the requester's behalf. It needs purchase facts that the public
`GET /v1/purchases/{id}` projection does not carry (14.1 C1: no), and the exact final-order bytes the Router started its
Verifier with (C2). One independent Codex review covers this document and the diff together (section 6).

## 1. Requirements

- **R1 Payer.** A private purchase paid over x402 on an EVM network records the inbound payer — the EIP-3009 `from` of the
  authorization the Router verified and settled — on its `source_settled` row, in EIP-55 form. Other rails (Solana, MPP,
  SubEtha burn-sale) and ordinary dynamic or static purchases keep the row as it was.
- **R2 Facts read.** A loopback-only read returns, for one private purchase: payment id, public status, order id, intent
  sha256, header sha256, target (host, port, path, method), TLS mode, Verifier address, payer, profile id, request id, the
  public attest digest and result when present, and the credential and session deadlines.
- **R3 Ownership.** The read applies the Router's own purchase-read authorization (principal plus owner key, the same as
  `GET /v1/purchases/{id}`), then the private core checks principal and owner key again. Unknown and unauthorized purchases
  give the same `404 not_found`.
- **R4 Final order.** `finalOrderB64` is returned only while the purchase is `awaiting_session`, and only after the Router
  checked the work-directory file (`order_final.json`) against the journalled `headerSha256` and header name and against its
  own derivation from the journalled intent and that header. Otherwise the field is absent (the gateway fails closed;
  there is no field-comparison fallback).
- **R5 Old purchases.** A purchase with no recorded payer (made before this change, or paid without an EIP-3009 `from`)
  is refused with `409 payer_unrecorded`.
- **R6 No public change.** The public projection, the listing and every existing route are unchanged (C3: yes).
- **R7 Secrets.** `finalOrderB64` and the header inside it are bearer secrets: never logged, journalled or projected.
- **R8 Off by default, separate listener.** The route exists only on a second listener that the operator starts with
  `ROUTER_PRIVATE_FACTS_PORT=<port>`, always bound to 127.0.0.1. The main listener (the one a reverse proxy or the hosted
  ingress forwards to) never serves it. The hosted Router's generated environment does not set it.

Out of scope: the gateway itself, the slot and execution endpoints, deployment to the witness Router (owner's call), any
change to the public Router API.

## 2. Recording the payer

`src/core/dynamic.ts`, at the `source_settled` append of the purchase leg: when the intent is private, the profile's
inbound rail is `x402` and its network is `eip155:*`, the row gets `payer` = `eip3009PayerOf(credential.payload)`
(`src/shared/eip3009.ts`: the authorization shape check that the inbound adapters already use, then viem `getAddress`).
This is the credential that `verify` and `settle` just accepted, so the address is the one the facilitator settled from.
The reducer (`src/core/store.ts`) copies a well-formed `payer` into `Intent.source.payer` and drops anything else.
`privateProjectionOf` and `projectionBody` list their fields explicitly and do not read `source.payer`.

## 3. The facts read

### 3.1 Endpoint

`GET /internal/v1/private/purchases/{paymentId}/facts` on the **facts-only listener** (`127.0.0.1:<ROUTER_PRIVATE_FACTS_PORT>`).

- **Isolation (review 1 must):** a same-host reverse proxy reaches the Router over loopback too, and need not add any
  forwarding header, so a per-request loopback check alone cannot tell it from the gateway. The route therefore lives only on
  its own listener, bound to 127.0.0.1 on its own port; that listener serves nothing else (every other path `404`), and the
  main listener answers the facts path as an unknown path. Whoever can open a connection to that port on the host is trusted
  to the same degree as the gateway (the same trust as the Router's journal and work directory); do not forward it.
- **Gate, before authentication (all `404 not_found`):** the raw path is not exactly this shape (no query, dot segments,
  double slashes, trailing slash, encoding; id `[A-Za-z0-9._-]{1,64}`); the socket peer is not loopback (`127.0.0.0/8`,
  `::1`, `::ffff:127.x`); or the request carries a forwarding header (`Forwarded`, `X-Forwarded-For/Host/Proto`, `X-Real-IP`,
  `X-Router-Source`, `Via`). These are defence in depth on top of the bind.
- **Auth:** the Router's principal headers (`X-Router-Principal` + `Authorization: Bearer`, `401` otherwise) and
  `X-Router-Owner-Key`. This is the alternative form of design 4.3 (b): the internal route takes the caller's principal,
  token and owner key and applies the Router's own purchase-read authorization.
- **Method:** `GET` only (`405`).
- **Answers:** `200` with the facts; `404 not_found` (unknown, unauthorized, private purchases disabled);
  `409 facts_not_available` (no issuance or hand-over recorded yet); `409 payer_unrecorded` (R5).

### 3.2 Body

```json
{
  "paymentId": "…", "status": "awaiting_session",
  "orderId": "…", "intentSha256": "…", "headerSha256": "…",
  "finalOrderB64": "…",
  "target": { "host": "…", "port": 443, "path": "…", "method": "GET" },
  "tlsMode": "mpc",
  "verifierAddress": "127.0.0.1:…",
  "payer": "0x…",
  "profileId": "…", "requestId": "…",
  "attest": { "bundleSha256": "…", "result": "delivered_private" },
  "deadlines": { "credentialExpiresAt": 0, "sessionBy": 0 }
}
```

`finalOrderB64` only as in R4; `attest` only when recorded. `status` is the public status. `target.method` is the purchase's
method (`GET` or `POST`); the gateway accepts only `GET`.

**Final-order checks** (`checkedFinalOrderOf` in `src/core/private.ts`): read `order_final.json` (at most 64 KiB; a read
error is "not available"); parse it; the header name equals the journalled `headerName` and the sha256 of the value equals
`headerSha256`; the journalled intent bytes hash to `intentSha256` and parse; the file bytes equal
`finalOrderBytesOf(<order from the parsed intent>, header)` and `finalOrderBytesOf(<order from the journalled fields>, header)`.
A failure writes one fixed operator note with no id, path or value.

## 4. Tasks

| # | Task | Done |
|---|---|---|
| F1 | Record the payer on the private settle row (`dynamic.ts`, `store.ts`, `intent.ts`, `eip3009.ts`) | yes |
| F2 | Private core `facts` with the final-order checks; core `privateFacts` behind the read authorization | yes |
| F3 | Facts-only loopback listener, gate before auth, env port (`app.ts`, `config.ts`, `main.ts`) | yes |
| F4 | Tests (below); `npm run types`, `npm test` | yes |
| F5 | Codex review, apply must/should, record here | section 6 |

## 5. Tests

`tests/unit/private-core.test.ts`, describe "witness facts read": the settle row carries the EIP-55 payer and the facts read
returns every field with the exact work-directory bytes, while the projection and journal carry neither the payer in the
projection nor the header; ownership (other principal, missing or wrong owner key, unknown id → `not_found`); no payer →
`payer_unrecorded`; tampered header value, header name, order id, target path, a duplicated key, re-serialized, malformed,
oversized and missing files → no `finalOrderB64` (and no header in the answer), restored file → present; after the session
no `finalOrderB64`, after attest the public attest digest and result; HTTP on the facts-only listener: owner over direct
loopback gets `200`, wrong owner key / other principal `404`, bad token `401`, each forwarding header `404` with or without
credentials, path aliases, query and other API paths `404`, `POST` `405`; the main listener answers the facts path `404`, also
through a same-host proxy that adds no forwarding header; `isDirectLoopback` peers.
`tests/unit/hosted-exact-config.test.ts`: the env port values, and the hosted child env never carries it.
`tests/wire/witness-facts-listener.test.ts`: the real `src/main.ts` process starts the second listener only when configured.

## 6. Review record

Reviewer: Codex CLI (`codex exec --sandbox read-only -m gpt-6-astra`), prompt plus `git diff origin/main`.

- **Review 1 — REQUEST_CHANGES.** MUST: a same-host reverse proxy that adds no forwarding header passes the per-request
  loopback check, so the facts route must be isolated from the publicly proxied listener → applied: facts-only listener on
  its own 127.0.0.1 port (`ROUTER_PRIVATE_FACTS_PORT` replaces the `ROUTER_PRIVATE_FACTS=on` switch), main listener never
  serves the route, proxy test added. SHOULD: gate before authentication (disabled / non-loopback / forwarded answered `401`)
  → applied: the facts listener checks shape, peer and forwarding headers before authentication. SHOULD: more final-order
  negative cases and no leak of the header → applied (section 5).
- **Review 2 — APPROVE.** No MUST, SHOULD or NIT findings: the separate loopback listener resolves the proxy exposure, and
  the gate order and tampering coverage address the SHOULDs. (The reviewer's sandbox could not run vitest; the tests were run
  by the author: `npm run types` and `npm test`, see the PR.)

