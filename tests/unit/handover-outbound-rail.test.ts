/**
 * credential handover の送信 rail（`docs/credential-handover-design.md` §5.4、要件 FR-H10・AC-3）: 運用者の集合に `undefined` が入らない、
 * 上流への通信は未払いの読取だけ（有料の送出 0 回）、発行は署名 1 回で fetch 0 回。
 * transport は spy（実 TCP なし）。鍵は毎回の乱数（実署名）。資金は動かない。
 */
import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { getAddress } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { describe, expect, test } from "vitest";

import { createHandoverX402Rail, handoverOperatorAddressesOf } from "../../src/adapters/outbound/x402-issue.js";
import type { HandoverProfile } from "../../src/config.js";
import type { GuardedTransport, TransportContext } from "../../src/net/guarded-fetch.js";
import type { DestinationOffer } from "../../src/ports/outbound.js";
import { createRealEvmCapability } from "../../tools/real-evm-capability.js";
import { FIXTURE_ASSET, FIXTURE_NETWORK, FIXTURE_PAY_TO, standardAccept, type X402Accept } from "../fixtures/dynamic/x402-upstream.js";

const USDC_ID = "handover-usdc";
const ZUSDC_ID = "handover-zusdc";
const DEDICATED_PAY_TO = "0x00000000000000000000000000000000000000b0";
const CONFIGURED_OPERATOR = "0x00000000000000000000000000000000000000c0";
const DESTINATION = { scheme: "exact", network: FIXTURE_NETWORK, asset: FIXTURE_ASSET, decimals: 6, tokenDomain: { name: "USDC", version: "2" } };
const COMMON = { rail: "x402", destination: DESTINATION, par: true, maxUpstreamAmount: "100000", fee: { flat: "0", bps: 0, min: "0" } } as const;
/** `usdc`: この口に専用の受取先を持つ。 */
const USDC_PROFILE: HandoverProfile = { ...COMMON, profileId: USDC_ID, entry: "usdc", pay: "usdc", sourceRail: "x402", source: { network: FIXTURE_NETWORK, asset: FIXTURE_ASSET, decimals: 6, payTo: DEDICATED_PAY_TO } };
/** `zusdc`: 受取先を持たない（注文ごとに決まる）。 */
const ZUSDC_PROFILE: HandoverProfile = { ...COMMON, profileId: ZUSDC_ID, entry: "zusdc", pay: "zusdc", sourceRail: "subetha-exact", source: { network: FIXTURE_NETWORK, asset: FIXTURE_ASSET, decimals: 6 } };
const URL_GET = "https://test-server.io/v1/paid-snapshot";
const TARGET = { url: URL_GET, method: "GET" } as const;

interface Spy {
  readonly transport: GuardedTransport;
  readonly calls: { url: string; init: RequestInit | undefined; context: TransportContext }[];
  accepts: X402Accept[];
}

function spyTransport(): Spy {
  const calls: Spy["calls"] = [];
  const spy: Spy = {
    calls,
    accepts: [standardAccept()],
    transport: {
      allowLoopback: false,
      boundsDns: true,
      report: () => {},
      fetch: async (url, init, context) => {
        calls.push({ url: String(url), init, context });
        return new Response("{}", { status: 402, headers: { "PAYMENT-REQUIRED": encodePaymentRequiredHeader({ x402Version: 2, error: "payment_required", resource: { url: String(url) }, accepts: spy.accepts } as never) } });
      },
    },
  };
  return spy;
}

/** 支払いのヘッダを持つ要求（= 有料の送出）。 */
function paidCalls(spy: Spy): Spy["calls"] {
  return spy.calls.filter((call) => {
    const names = Object.keys((call.init?.headers ?? {}) as Record<string, string>).map((name) => name.toLowerCase());
    return names.includes("payment-signature") || names.includes("x-payment") || names.includes("authorization");
  });
}

function rail(spy: Spy, now: () => number = Date.now) {
  const evm = createRealEvmCapability(generatePrivateKey());
  return {
    evm,
    rail: createHandoverX402Rail(evm.capability(FIXTURE_NETWORK), { profiles: [USDC_PROFILE, ZUSDC_PROFILE], transport: spy.transport, now, operatorAddresses: [CONFIGURED_OPERATOR] }),
  };
}

describe("運用者の集合（設計 §5.4）", () => {
  test("受取先の無いプロファイルで `undefined` が入らない。あるプロファイルでは専用の受取先が入る", () => {
    const signer = "0x00000000000000000000000000000000000000a0";
    expect(handoverOperatorAddressesOf(signer, ZUSDC_PROFILE, [CONFIGURED_OPERATOR])).toEqual([signer, CONFIGURED_OPERATOR]);
    expect(handoverOperatorAddressesOf(signer, USDC_PROFILE, [CONFIGURED_OPERATOR])).toEqual([signer, DEDICATED_PAY_TO, CONFIGURED_OPERATOR]);
    expect(handoverOperatorAddressesOf(signer, ZUSDC_PROFILE, [])).toEqual([signer]);
  });
});

describe("discover（未払いの読取だけ）", () => {
  test("`subetha-exact`（受取先なし）のプロファイル: 落ちずに、検査を通った offer を返す", async () => {
    const spy = spyTransport();
    const { rail: r } = rail(spy);
    const found = await r.discover(ZUSDC_ID, TARGET);
    expect(found.offers).toEqual([standardAccept()]);
    expect(spy.calls).toHaveLength(1);
    expect(spy.calls[0]!.url).toBe(URL_GET);
    expect(spy.calls[0]!.init).toMatchObject({ method: "GET", redirect: "error" });
    expect(spy.calls[0]!.context).toEqual({ routeId: ZUSDC_ID, operation: "challenge" });
    expect(paidCalls(spy)).toHaveLength(0);
  });
  test("Router の送信鍵・USDC の専用の受取先・設定の運用者アドレス宛の offer は候補外（上流の順は保つ）", async () => {
    const spy = spyTransport();
    const { evm, rail: r } = rail(spy);
    const third = standardAccept({ amount: "2000" });
    spy.accepts = [standardAccept({ payTo: evm.address }), standardAccept({ payTo: evm.address.toLowerCase() }), standardAccept({ payTo: DEDICATED_PAY_TO }), standardAccept({ payTo: CONFIGURED_OPERATOR }), standardAccept(), third];
    expect((await r.discover(USDC_ID, TARGET)).offers).toEqual([standardAccept(), third]);
    // 受取先を持たないプロファイルでは、専用の受取先は運用者の集合に無い（そのプロファイルのものではない）。送信鍵と設定のアドレスは外れる。
    expect((await r.discover(ZUSDC_ID, TARGET)).offers).toEqual([standardAccept({ payTo: DEDICATED_PAY_TO }), standardAccept(), third]);
    expect(paidCalls(spy)).toHaveLength(0);
  });
  test("知らないプロファイルは読まない（transport 0 回）", async () => {
    const spy = spyTransport();
    const { rail: r } = rail(spy);
    await expect(r.discover("nope", TARGET)).rejects.toThrow("no handover x402 profile for route");
    expect(spy.calls).toHaveLength(0);
  });
});

describe("issueCredential（送らない。FR-H10・AC-3）", () => {
  test.each([ZUSDC_ID, USDC_ID])("%s: 署名 1 回・発行の間の transport 0 回・全体でも有料の送出 0 回。PAYMENT-SIGNATURE と expiresAtMs を返す", async (profileId) => {
    const spy = spyTransport();
    const { evm, rail: r } = rail(spy);
    const found = await r.discover(profileId, TARGET);
    const offer = found.offers[0]!;
    const before = spy.calls.length;
    const result = await r.issueCredential({ profileId, offer, target: TARGET, challenge: found.challenge, deadlineMs: Date.now() + 60_000 });
    expect(spy.calls).toHaveLength(before);
    expect(before).toBe(1);
    expect(paidCalls(spy)).toHaveLength(0);
    expect(evm.signCount()).toBe(1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.issued.name).toBe("PAYMENT-SIGNATURE");
    expect(result.issued.expectedRef).toBeUndefined();
    const payload = decodePaymentSignatureHeader(result.issued.value) as unknown as { payload: { authorization: Record<string, string> }; accepted: unknown };
    const a = payload.payload.authorization;
    expect(getAddress(a["from"]!)).toBe(evm.address);
    expect(getAddress(a["to"]!)).toBe(getAddress(FIXTURE_PAY_TO));
    expect(a["value"]).toBe(offer.amount);
    expect(payload.accepted).toEqual(offer);
    expect(result.issued.expiresAtMs).toBe(Number(a["validBefore"]) * 1000);
    expect(result.issued.expiresAtMs).toBeGreaterThan(Date.now());
  });
  test("discover と発行の間に offer が変わった → destination_offer_changed（署名 0 回・送出 0 回）", async () => {
    const spy = spyTransport();
    const { evm, rail: r } = rail(spy);
    const first = await r.discover(ZUSDC_ID, TARGET);
    const saved = first.offers[0]!;
    // 上流が額を変えた。読み直しの handle には保存した offer が無い。
    spy.accepts = [standardAccept({ amount: "2000" })];
    const second = await r.discover(ZUSDC_ID, TARGET);
    const before = spy.calls.length;
    const deadlineMs = Date.now() + 60_000;
    expect(await r.issueCredential({ profileId: ZUSDC_ID, offer: saved, target: TARGET, challenge: second.challenge, deadlineMs })).toEqual({ ok: false, reason: "destination_offer_changed", signed: false });
    // 別の URL の handle も同じ結果。
    expect(await r.issueCredential({ profileId: ZUSDC_ID, offer: saved, target: { url: "https://test-server.io/other", method: "GET" }, challenge: first.challenge, deadlineMs })).toEqual({ ok: false, reason: "destination_offer_changed", signed: false });
    expect(evm.signCount()).toBe(0);
    expect(spy.calls).toHaveLength(before);
    expect(paidCalls(spy)).toHaveLength(0);
  });
  test("運用者宛の offer・期限切れは署名の前に止まる（受取先なしのプロファイルでも落ちない）", async () => {
    const spy = spyTransport();
    const start = Date.now();
    let clock = start;
    const { evm, rail: r } = rail(spy, () => clock);
    const found = await r.discover(ZUSDC_ID, TARGET);
    const deadlineMs = start + 60_000;
    const own: DestinationOffer = { ...found.offers[0]!, payTo: evm.address };
    expect(await r.issueCredential({ profileId: ZUSDC_ID, offer: own, target: TARGET, challenge: found.challenge, deadlineMs })).toEqual({ ok: false, reason: "destination_offer_not_allowed", signed: false });
    clock = deadlineMs;
    expect(await r.issueCredential({ profileId: ZUSDC_ID, offer: found.offers[0]!, target: TARGET, challenge: found.challenge, deadlineMs })).toEqual({ ok: false, reason: "destination_deadline", signed: false });
    expect(evm.signCount()).toBe(0);
    expect(spy.calls).toHaveLength(1);
  });
});

describe("checkReceipt と面", () => {
  test("payer = 署名者 の領収だけ ok。rail は有料の送出の関数を持たない", () => {
    const spy = spyTransport();
    const { evm, rail: r } = rail(spy);
    const offer = standardAccept() as unknown as DestinationOffer;
    const issued = { name: "PAYMENT-SIGNATURE" as const, value: "x", expiresAtMs: 0 };
    const tx = `0x${"7a".repeat(32)}`;
    const ok = encodePaymentResponseHeader({ success: true, network: FIXTURE_NETWORK, transaction: tx, payer: evm.address } as never);
    expect(r.checkReceipt(ok, offer, issued)).toEqual({ ok: true, txRef: tx, receiptRef: ok });
    expect(r.checkReceipt(encodePaymentResponseHeader({ success: true, network: FIXTURE_NETWORK, transaction: tx } as never), offer, issued)).toEqual({ ok: false, reason: "destination_receipt_payer_mismatch" });
    expect(Object.keys(r).sort()).toEqual(["checkReceipt", "discover", "issueCredential", "rail"]);
    expect(spy.calls).toHaveLength(0);
  });
  test("loopback を許す transport・署名しない capability では作らない", () => {
    const spy = spyTransport();
    const evm = createRealEvmCapability(generatePrivateKey());
    expect(() => createHandoverX402Rail(evm.capability(FIXTURE_NETWORK), { profiles: [ZUSDC_PROFILE], transport: { ...spy.transport, allowLoopback: true } })).toThrow("the handover x402 rail must not use a transport that allows loopback");
    expect(() => createHandoverX402Rail({ ...evm.capability(FIXTURE_NETWORK), kind: "non-signing-fixture" }, { profiles: [ZUSDC_PROFILE], transport: spy.transport })).toThrow("non-signing fixture");
  });
});
