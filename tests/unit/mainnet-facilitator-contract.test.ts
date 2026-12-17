/**
 * Router の側の facilitator の応答の決まり（`docs/mainnet-public-i1-design.md` §5.4・§8 の「facilitator と Router の間」、タスク P-T6）。
 *
 * - core が、verify と settle の応答を P-T1 の表（`src/shared/facilitator-profile.ts`）のとおりに読むこと（証拠を要る注文 = 印のある journal の注文だけ）。
 *   表の全ての行、状態と本文の食い違い、成功で hash が空、遅れて戻った応答。
 * - 成功の応答の後に facilitator が落ちる: 証拠が足りる時はちょうど 1 回だけ発行、足りない時は発行なし、どちらも決済をもう一度試みない。
 * - token は束が示す 1 つの origin の verify と settle にだけ付く（adapter）。合成は token の env を要る。
 *
 * 本物: 印のある journal・store・core・証拠の読み手（合成の chain）・送信の署名（使い捨ての鍵）。偽物: facilitator の応答、上流の読み取り。network なし。
 */
import { afterEach, describe, expect, test, vi } from "vitest";

const upstream = vi.hoisted(() => ({ offers: [] as unknown[] }));
vi.mock("../../src/adapters/outbound/x402-issue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/adapters/outbound/x402-issue.js")>();
  return {
    ...actual,
    createHandoverX402Rail: (...args: Parameters<typeof actual.createHandoverX402Rail>) => {
      const rail = actual.createHandoverX402Rail(...args);
      return { ...rail, discover: async (_profileId: string, target: { readonly url: string }) => ({ offers: upstream.offers, challenge: { accepts: upstream.offers, resource: { url: target.url } } }) };
    },
  };
});

import { generatePrivateKey } from "viem/accounts";
import { createX402Inbound, jsonHasDuplicateKeys } from "../../src/adapters/inbound/x402.js";
import { ConfigError } from "../../src/config.js";
import { composeMainnet } from "../../src/main.js";
import type { GuardedTransport } from "../../src/net/guarded-fetch.js";
import type { InboundOffer, InboundProfileReply, PaymentCredential } from "../../src/ports/inbound.js";
import { createRealEvmCapability } from "../../tools/real-evm-capability.js";
import { MAINNET_NETWORK, TEST_FACILITATOR_ORIGIN, TEST_MAINNET_SHAPE_CONSTANTS, syntheticMainnetRuntimeConfig } from "../fixtures/mainnet-shape-config.js";
import { presentedFor } from "./handover-core-helpers.js";
import { UPSTREAM, fromOf } from "./mainnet-signing-helpers.js";
import { advance, buy, closeRigs, counted, deferred, eventsOf, includePayment, openOrder, orderInput, published, restart, rowOf, start, type Rig } from "./mainnet-p6-rig.js";

upstream.offers = [UPSTREAM];
afterEach(async () => {
  vi.restoreAllMocks();
  await closeRigs();
});

const NET = MAINNET_NETWORK;
const payerOf = (credential: PaymentCredential): string => (credential.payload["authorization"] as { from: string }).from;
type Reply = (offer: InboundOffer, credential: PaymentCredential) => InboundProfileReply | undefined;

async function verifyWith(reply: Reply): Promise<{ rig: Rig; paymentId: string }> {
  const rig = await start();
  rig.facilitator.verifyReply = async (offer, credential) => reply(offer, credential);
  const { created } = await buy(rig, 1);
  return { rig, paymentId: created.paymentId };
}

async function settleWith(reply: (offer: InboundOffer, credential: PaymentCredential, rig: Rig) => InboundProfileReply | undefined): Promise<{ rig: Rig; paymentId: string; result: unknown }> {
  const rig = await start();
  rig.facilitator.settleReply = async (offer, credential) => reply(offer, credential, rig);
  const { created, result } = await buy(rig, 1);
  return { rig, paymentId: created.paymentId, result };
}

describe("verify の応答の表（core が読む）", () => {
  test("200 isValid:true（払った者つき）→ 続けて settle・証拠・発行（ちょうど 1 回ずつ）", async () => {
    const rig = await start();
    const { created, result } = await buy(rig, 1);
    expect(published(result)).toBe(true);
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 1, key: 1 });
    expect(eventsOf(rig, created.paymentId)).toContain("source_acknowledged");
    expect(rig.store.statusOf(created.paymentId)).toBe("credential_issued");
  });

  const invalid = (status: number, reason: string): Reply => (_offer, credential) => ({ status, body: { isValid: false, invalidReason: reason, payer: payerOf(credential) } });
  test.each([
    ["200 の無効（一覧の理由）", invalid(200, "invalid_exact_evm_insufficient_balance")],
    ["400 の無効（一覧の理由）", invalid(400, "recipient_mismatch")],
    ["200 の無効（払った者の欄なし）", () => ({ status: 200, body: { isValid: false, invalidReason: "invalid_exact_evm_nonce_already_used" } })],
  ])("%s → 拒否（`source_failed {rejected, verify_failed}`）。settle は 0 回", async (_name, reply) => {
    const { rig, paymentId } = await verifyWith(reply);
    expect(rowOf(rig, paymentId, "source_failed")).toMatchObject({ outcome: "rejected", reason: "verify_failed" });
    expect(counted(rig)).toEqual({ verify: 1, settle: 0, reservations: 0, key: 0 });
  });

  test("not ready is not invalid: 503 `facilitator_not_ready` は拒否ではなく、決済を始めない（`not_sent`）", async () => {
    const { rig, paymentId } = await verifyWith(invalid(503, "facilitator_not_ready"));
    expect(rowOf(rig, paymentId, "source_failed")).toMatchObject({ settleStarted: false, outcome: "not_sent", reason: "source_verify_unavailable" });
    expect(counted(rig)).toEqual({ verify: 1, settle: 0, reservations: 0, key: 0 });
  });

  test.each<[string, Reply]>([
    ["502 `verify_unavailable`", invalid(502, "verify_unavailable")],
    ["200 の無効だが一覧に無い理由", invalid(200, "invalid_exact_evm_signature")],
    ["400 の一覧に無い理由", invalid(400, "something_new")],
    ["500 の本文なし", () => ({ status: 500, body: undefined })],
    ["本文が object でない", () => ({ status: 200, body: "ok" })],
    ["知らない欄", (_o, c) => ({ status: 200, body: { isValid: true, payer: payerOf(c), extra: 1 } })],
    ["isValid が無い", (_o, c) => ({ status: 200, body: { payer: payerOf(c) } })],
    ["isValid が真偽でない", (_o, c) => ({ status: 200, body: { isValid: "true", payer: payerOf(c) } })],
    ["成功で理由つき（食い違い）", (_o, c) => ({ status: 200, body: { isValid: true, invalidReason: "x", payer: payerOf(c) } })],
    ["状態と本文の食い違い（400 で isValid:true）", (_o, c) => ({ status: 400, body: { isValid: true, payer: payerOf(c) } })],
    ["状態と本文の食い違い（503 で isValid:true）", (_o, c) => ({ status: 503, body: { isValid: true, payer: payerOf(c) } })],
    ["成功で払った者が無い", () => ({ status: 200, body: { isValid: true } })],
    ["払った者が束縛の行と違う", () => ({ status: 200, body: { isValid: true, payer: fromOf(9) } })],
    ["理由の無い無効", (_o, c) => ({ status: 200, body: { isValid: false, payer: payerOf(c) } })],
    ["応答なし", () => undefined],
  ])("%s → 決済を始めない（`not_sent`、`source_verify_unavailable`）", async (_name, reply) => {
    const { rig, paymentId } = await verifyWith(reply);
    expect(rowOf(rig, paymentId, "source_failed")).toMatchObject({ settleStarted: false, outcome: "not_sent", reason: "source_verify_unavailable" });
    expect(eventsOf(rig, paymentId)).not.toContain("unknown");
    expect(counted(rig)).toEqual({ verify: 1, settle: 0, reservations: 0, key: 0 });
  });

  test("口が投げても `not_sent`（応答なしと同じ）", async () => {
    const rig = await start();
    rig.facilitator.verifyReply = async () => {
      throw new Error("connection reset");
    };
    const { created } = await buy(rig, 1);
    expect(rowOf(rig, created.paymentId, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "source_verify_unavailable" });
    expect(counted(rig).settle).toBe(0);
  });

  test("期限（単調な時計）を過ぎて戻った成功の verify は捨てる: settle しない", async () => {
    const rig = await start();
    const held = deferred<InboundProfileReply | undefined>();
    let reached!: () => void;
    const atVerify = new Promise<void>((resolve) => (reached = resolve));
    rig.facilitator.verifyReply = async () => {
      reached();
      return held.promise;
    };
    const order = await openOrder(rig, 1);
    const purchase = rig.core.purchase({ ...orderInput(1), presented: presentedFor(order.offer, rig.world.clocks.wall, { from: fromOf(1) }) });
    await atVerify;
    advance(rig.world, 10_001);
    held.resolve({ status: 200, body: { isValid: true, payer: fromOf(1) } });
    await purchase;
    expect(rowOf(rig, order.paymentId, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "source_verify_unavailable" });
    expect(counted(rig)).toEqual({ verify: 1, settle: 0, reservations: 0, key: 0 });
  });

  test("口の無い rail（応答の決まりを持たない受信）では、証拠を要る注文の決済を始めない", async () => {
    const rig = await start();
    Object.defineProperty(rig.facilitator, "profile", { value: undefined });
    const { created } = await buy(rig, 1);
    expect(rowOf(rig, created.paymentId, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "source_verify_unavailable" });
    expect(counted(rig)).toEqual({ verify: 0, settle: 0, reservations: 0, key: 0 });
  });
});

describe("settle の応答の表（core が読む）", () => {
  const success = (transaction: (rig: Rig, c: PaymentCredential) => string, status = 200) => (offer: InboundOffer, c: PaymentCredential, rig: Rig): InboundProfileReply => ({ status, body: { success: true, transaction: transaction(rig, c), network: offer.network, payer: payerOf(c) } });
  const failure = (status: number, reason: string) => (offer: InboundOffer, c: PaymentCredential): InboundProfileReply => ({ status, body: { success: false, errorReason: reason, network: offer.network, payer: payerOf(c) } });
  const paid = (rig: Rig, c: PaymentCredential): string => includePayment(rig.world, c);

  test.each([
    ["400 の一覧の理由（未使用と読み直して断った）", failure(400, "invalid_payment")],
    ["400 の一覧の理由（条件の検査）", failure(400, "recipient_mismatch")],
    ["503 の一覧の理由（送る前に断った）", failure(503, "queue_full")],
  ])("%s → 拒否（`source_failed {rejected, source_rejected}`）。発行の道に入らない", async (_name, reply) => {
    const { rig, paymentId } = await settleWith(reply);
    expect(rowOf(rig, paymentId, "source_failed")).toMatchObject({ outcome: "rejected", reason: "source_rejected" });
    expect(eventsOf(rig, paymentId)).not.toContain("source_acknowledged");
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0 });
  });

  const unknownRows: [string, (offer: InboundOffer, c: PaymentCredential, rig: Rig) => InboundProfileReply | undefined][] = [
    ["成功の応答で hash が空", success(() => "")],
    ["成功の応答で hash が大文字", (offer, c, rig) => success((r, cc) => paid(r, cc).toUpperCase().replace("0X", "0x"))(offer, c, rig)],
    ["状態と本文の食い違い（500 で success:true）", success(paid, 500)],
    ["状態と本文の食い違い（400 で success:true）", success(paid, 400)],
    ["503 `facilitator_not_ready`（拒否の一覧に無い）", failure(503, "facilitator_not_ready")],
    ["一覧に無い 5xx（500 `internal_error`）", failure(500, "internal_error")],
    ["一覧に無い 5xx（502 `send_outcome_unknown`）", failure(502, "send_outcome_unknown")],
    ["400 の一覧に無い理由（`queue_full` は 503 の一覧）", failure(400, "queue_full")],
    ["503 の一覧に無い理由（`invalid_payment` は 400 の一覧）", failure(503, "invalid_payment")],
    ["失敗で network が無い", (_o, c) => ({ status: 400, body: { success: false, errorReason: "invalid_payment", payer: payerOf(c) } })],
    ["成功で network が違う", (offer, c, rig) => ({ status: 200, body: { success: true, transaction: paid(rig, c), network: "eip155:84532", payer: payerOf(c) } })],
    ["失敗の応答に hash（食い違い）", (offer, c) => ({ status: 400, body: { success: false, errorReason: "invalid_payment", network: offer.network, transaction: `0x${"1".repeat(64)}`, payer: payerOf(c) } })],
    ["成功で払った者が違う", (offer, c, rig) => ({ status: 200, body: { success: true, transaction: paid(rig, c), network: offer.network, payer: fromOf(9) } })],
    ["版の欄（x402Version）", (offer, c, rig) => ({ status: 200, body: { success: true, transaction: paid(rig, c), network: offer.network, payer: payerOf(c), x402Version: 2 } })],
    ["本文が object でない", () => ({ status: 200, body: [] })],
    ["応答なし", () => undefined],
  ];
  test.each(unknownRows)("%s → 不明（`unknown`、`source_settle_unknown`）。発行しない", async (_name, reply) => {
    const { rig, paymentId } = await settleWith(reply);
    expect(rowOf(rig, paymentId, "unknown")).toMatchObject({ outcome: "none", reason: "source_settle_unknown" });
    expect(eventsOf(rig, paymentId)).not.toContain("source_acknowledged");
    expect(eventsOf(rig, paymentId)).not.toContain("source_failed");
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0 });
  });

  test("unknown stays unknown: 一覧に無い 5xx は拒否ではない（`source_failed` を書かない）", async () => {
    const { rig, paymentId } = await settleWith(failure(500, "rpc_unavailable"));
    expect(rowOf(rig, paymentId, "unknown")).toMatchObject({ outcome: "none", reason: "source_settle_unknown" });
    expect(rowOf(rig, paymentId, "source_failed")).toBeUndefined();
  });

  test("期限（単調な時計）を過ぎて戻った成功の settle は捨てる: `source_acknowledged` を書かず、鍵に届かない", async () => {
    const rig = await start();
    const held = deferred<InboundProfileReply | undefined>();
    let reached!: () => void;
    const atSettle = new Promise<void>((resolve) => (reached = resolve));
    rig.facilitator.settleReply = async (offer, credential) => {
      const tx = includePayment(rig.world, credential);
      reached();
      await held.promise;
      return { status: 200, body: { success: true, transaction: tx, network: offer.network, payer: payerOf(credential) } };
    };
    const pending = buy(rig, 1);
    await atSettle;
    advance(rig.world, 20_001);
    held.resolve(undefined);
    const { created } = await pending;
    expect(rowOf(rig, created.paymentId, "unknown")).toMatchObject({ reason: "source_settle_unknown" });
    expect(eventsOf(rig, created.paymentId)).not.toContain("source_acknowledged");
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0 });
  });
});

describe("成功の応答の後に facilitator が落ちる（設計 §8、D-R8）", () => {
  test("証拠が足りる: ちょうど 1 回だけ発行し、決済をもう一度試みない（再起動の後も）", async () => {
    let rig = await start();
    rig.facilitator.settleReply = async (offer, credential) => {
      const tx = includePayment(rig.world, credential);
      // 応答の後に落ちる: 以後の呼び出しは全て接続の失敗。
      rig.facilitator.settleReply = async () => {
        throw new Error("the facilitator is gone");
      };
      rig.facilitator.verifyReply = async () => {
        throw new Error("the facilitator is gone");
      };
      return { status: 200, body: { success: true, transaction: tx, network: offer.network, payer: payerOf(credential) } };
    };
    const { created, result } = await buy(rig, 1);
    expect(published(result)).toBe(true);
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 1, key: 1 });
    rig = await restart(rig);
    const again = await rig.core.retrieve(orderInput(1));
    expect(again.kind).toBe("issued");
    expect(rig.facilitator.settleCalls).toBe(0);
    expect(rig.world.kit.calls()).toBe(1);
    expect(eventsOf(rig, created.paymentId).filter((event) => event === "handover_issued")).toHaveLength(1);
  });

  test("証拠が足りない（hash の取引が chain に無い）: 発行しない。決済をもう一度試みない（再起動の後も）", async () => {
    let rig = await start();
    rig.facilitator.settleReply = async (offer, credential) => {
      rig.facilitator.settleReply = async () => {
        throw new Error("the facilitator is gone");
      };
      return { status: 200, body: { success: true, transaction: `0x${"ab".repeat(32)}`, network: offer.network, payer: payerOf(credential) } };
    };
    const { created, result } = await buy(rig, 1);
    expect(published(result)).toBe(false);
    expect(eventsOf(rig, created.paymentId)).toContain("source_acknowledged");
    expect(eventsOf(rig, created.paymentId)).not.toContain("source_settled");
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0 });
    rig = await restart(rig);
    expect(rig.facilitator.settleCalls).toBe(0);
    expect(rig.world.kit.calls()).toBe(0);
    expect(eventsOf(rig, created.paymentId)).not.toContain("handover_issued");
  });
});

// ───────────────────────── adapter: token と宛先

interface Sent {
  readonly url: string;
  readonly init: RequestInit;
}
function captureTransport(reply: () => Response | Promise<Response>): { transport: GuardedTransport; sent: Sent[] } {
  const sent: Sent[] = [];
  const transport = {
    allowLoopback: true,
    boundsDns: true,
    report: () => {},
    fetch: async (url: string, init: RequestInit) => {
      sent.push({ url, init });
      return reply();
    },
  } as unknown as GuardedTransport;
  return { transport, sent };
}
const TOKEN = "test-inbound-facilitator-token-0123456789abcdef";
const OFFER: InboundOffer = {
  scheme: "exact",
  network: NET,
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  amount: "103000",
  payTo: "0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD",
  maxTimeoutSeconds: 120,
  extra: { name: "USD Coin", version: "2", challengeNonce: `0x${"0".repeat(64)}`, expiresAt: 4_000_000_000, routeBinding: "r", fundsMoveOnCredential: false, entry: "handover" },
} as unknown as InboundOffer;
const CREDENTIAL = { x402Version: 2, accepted: OFFER, payload: { signature: "0x", authorization: { from: fromOf(1), to: OFFER.payTo, value: "103000", validAfter: "0", validBefore: "1", nonce: `0x${"2".repeat(64)}` } } } as unknown as PaymentCredential;
const headerOf = (init: RequestInit, name: string): string | undefined => {
  const headers = init.headers as Record<string, string> | undefined;
  if (headers === undefined) return undefined;
  const key = Object.keys(headers).find((each) => each.toLowerCase() === name);
  return key === undefined ? undefined : headers[key];
};
const profiled = (transport: GuardedTransport, facilitatorUrl = TEST_FACILITATOR_ORIGIN, extra: Record<string, unknown> = {}) =>
  createX402Inbound({ facilitatorUrl, payTo: OFFER.payTo, transport, requireEntry: "handover", profile: { bearerToken: TOKEN, verifyTimeoutMs: 10_000, settleTimeoutMs: 17_000 }, ...extra });

describe("token（adapter）: 束が示す 1 つの origin の verify と settle にだけ付ける", () => {
  test("verify と settle: その origin の `/verify`・`/settle` へ、`authorization: Bearer` つき、リダイレクトは追わない。状態と本文をそのまま返す", async () => {
    const { transport, sent } = captureTransport(() => new Response(JSON.stringify({ isValid: true, payer: fromOf(1) }), { status: 200 }));
    const rail = profiled(transport);
    expect(rail.profile?.version).toBe(1);
    expect(await rail.profile!.verify(OFFER, CREDENTIAL)).toEqual({ status: 200, body: { isValid: true, payer: fromOf(1) } });
    await rail.profile!.settle(OFFER, CREDENTIAL);
    expect(sent.map((each) => each.url)).toEqual([`${TEST_FACILITATOR_ORIGIN}/verify`, `${TEST_FACILITATOR_ORIGIN}/settle`]);
    for (const each of sent) {
      expect(headerOf(each.init, "authorization")).toBe(`Bearer ${TOKEN}`);
      expect(each.init.redirect).toBe("error");
    }
  });

  test("ほかの要求には付けない: offer の作成・手元の検査は要求を出さず、旧い verify・settle の口にも token は無い", async () => {
    const { transport, sent } = captureTransport(() => new Response(JSON.stringify({ isValid: true }), { status: 200 }));
    const rail = profiled(transport);
    await rail.createOffer({ network: NET, asset: OFFER.asset, amount: "103000", routeBinding: "r", entry: "handover", expiresAtSeconds: 4_000_000_000 } as never);
    rail.preflight(OFFER, CREDENTIAL, 0);
    expect(sent).toHaveLength(0);
    await rail.verify(OFFER, CREDENTIAL).catch(() => undefined);
    await rail.settle(OFFER, CREDENTIAL).catch(() => undefined);
    expect(sent.length).toBeGreaterThan(0);
    for (const each of sent) expect(headerOf(each.init, "authorization")).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain(TOKEN);
  });

  test("応答の決まりの無い adapter（testnet の形）は token を持たず、口も無い", async () => {
    const { transport, sent } = captureTransport(() => new Response(JSON.stringify({ isValid: true }), { status: 200 }));
    const rail = createX402Inbound({ facilitatorUrl: TEST_FACILITATOR_ORIGIN, payTo: OFFER.payTo, transport, requireEntry: "handover" });
    expect(rail.profile).toBeUndefined();
    await rail.verify(OFFER, CREDENTIAL);
    expect(headerOf(sent[0]!.init, "authorization")).toBeUndefined();
  });

  test("認証を付ける先の違い: origin でない URL（path・query・userinfo）、印の無い adapter、kind `circle` では組み立てない", () => {
    const { transport } = captureTransport(() => new Response("{}", { status: 200 }));
    for (const url of [`${TEST_FACILITATOR_ORIGIN}/v1`, `${TEST_FACILITATOR_ORIGIN}/?a=1`, "http://user:pw@127.0.0.1:18402", "not a url"]) {
      expect(() => profiled(transport, url)).toThrow(/profile requires the facilitator URL to be an origin/);
    }
    expect(() => createX402Inbound({ facilitatorUrl: TEST_FACILITATOR_ORIGIN, payTo: OFFER.payTo, transport, profile: { bearerToken: TOKEN, verifyTimeoutMs: 1, settleTimeoutMs: 1 } })).toThrow(/requires requireEntry/);
    expect(() => profiled(transport, TEST_FACILITATOR_ORIGIN, { kind: "circle", sellerProof: { proofFor: async () => "p" } })).toThrow(/requires requireEntry and kind x402/);
    expect(() => createX402Inbound({ facilitatorUrl: TEST_FACILITATOR_ORIGIN, payTo: OFFER.payTo, transport, requireEntry: "handover", profile: { bearerToken: "", verifyTimeoutMs: 1, settleTimeoutMs: 1 } })).toThrow(/bearer token/);
  });

  test("応答の無い・壊れた本文: 接続の失敗は `undefined`（token を例外に出さない）、JSON でない本文は本文なし、上限を超える本文は本文なし", async () => {
    const failing = captureTransport(() => {
      throw new Error("connect refused");
    });
    expect(await profiled(failing.transport).profile!.verify(OFFER, CREDENTIAL)).toBeUndefined();
    const garbage = captureTransport(() => new Response("<html>", { status: 502 }));
    expect(await profiled(garbage.transport).profile!.settle(OFFER, CREDENTIAL)).toEqual({ status: 502, body: undefined });
    const huge = captureTransport(() => new Response(JSON.stringify({ isValid: true, payer: "x".repeat(20_000) }), { status: 200 }));
    expect(await profiled(huge.transport).profile!.verify(OFFER, CREDENTIAL)).toEqual({ status: 200, body: undefined });
  });

  test("token は診断に出ない（診断の sink に渡る全ての値を調べる）", async () => {
    const events: unknown[] = [];
    const diagnostics = { push: (event: unknown) => void events.push(event), enabled: true } as never;
    const { transport } = captureTransport(() => new Response(JSON.stringify({ success: false, errorReason: "invalid_payment", network: NET }), { status: 400 }));
    const rail = profiled(transport, TEST_FACILITATOR_ORIGIN, { diagnostics });
    await rail.profile!.verify(OFFER, CREDENTIAL);
    await rail.profile!.settle(OFFER, CREDENTIAL);
    await rail.verify(OFFER, CREDENTIAL).catch(() => undefined);
    expect(JSON.stringify(events)).not.toContain(TOKEN);
  });
});

describe("同じ名前の欄が 2 つある本文（`JSON.parse` は後の欄を黙って採る）", () => {
  const raw = (status: number, text: string) => captureTransport(() => new Response(text, { status }));

  test("503 で `success` が true と false の両方（`queue_full`）→ 本文なし。core は拒否ではなく不明（`unknown`）と読む", async () => {
    const payer = fromOf(1);
    const text = `{"success":true,"success":false,"errorReason":"queue_full","network":"${NET}","payer":"${payer}"}`;
    const reply = await profiled(raw(503, text).transport).profile!.settle(OFFER, CREDENTIAL);
    expect(reply).toEqual({ status: 503, body: undefined });
    // 同じ応答を core が受けた時（rail の口の値をそのまま渡す）。
    const { rig, paymentId } = await settleWith(() => reply);
    expect(rowOf(rig, paymentId, "unknown")).toMatchObject({ outcome: "none", reason: "source_settle_unknown" });
    expect(rowOf(rig, paymentId, "source_failed")).toBeUndefined();
  });

  test("verify の `isValid` が false と true の両方 → 本文なし。core は使えない応答と読む（決済を始めない）", async () => {
    const text = `{"isValid":false,"isValid":true,"payer":"${fromOf(1)}"}`;
    const reply = await profiled(raw(200, text).transport).profile!.verify(OFFER, CREDENTIAL);
    expect(reply).toEqual({ status: 200, body: undefined });
    const { rig, paymentId } = await verifyWith(() => reply);
    expect(rowOf(rig, paymentId, "source_failed")).toMatchObject({ settleStarted: false, outcome: "not_sent", reason: "source_verify_unavailable" });
    expect(counted(rig)).toEqual({ verify: 1, settle: 0, reservations: 0, key: 0 });
  });

  test("深い所の重複・escape で書いた同じ名前も見つける。配列の中の別々の object・値の文字列は重複でない", () => {
    expect(jsonHasDuplicateKeys(`{"a":{"b":1,"b":2}}`)).toBe(true);
    expect(jsonHasDuplicateKeys(`{"a":1,"\\u0061":2}`)).toBe(true);
    expect(jsonHasDuplicateKeys(`[{"a":1},{"a":2}]`)).toBe(false);
    expect(jsonHasDuplicateKeys(`{"a":[1,{"a":2}],"b":"a","c":{}}`)).toBe(false);
    expect(jsonHasDuplicateKeys(`{"a":[1,2],"a":3}`)).toBe(true);
    expect(jsonHasDuplicateKeys(`{"k\\"":1,"k":2}`)).toBe(false);
    expect(jsonHasDuplicateKeys(`{"success":true,"transaction":"0x","network":"${NET}"}`)).toBe(false);
  });
});

describe("合成（`composeMainnet`）: token の env と応答の決まりの口", () => {
  const SIGNER = createRealEvmCapability(generatePrivateKey());
  const ENV = { ROUTER_REFUND_OPERATOR_TOKEN: "test-refund-operator-token-0123456789abcdef", ROUTER_INBOUND_EVIDENCE_RPC_URL: "https://evidence-rpc.example/v1/test-key" };

  test("token の env が無い・短い合成は起動しない（固定の文言。値は出さない）", () => {
    for (const env of [ENV, { ...ENV, ROUTER_INBOUND_FACILITATOR_TOKEN: "short" }]) {
      expect(() => composeMainnet(syntheticMainnetRuntimeConfig(), TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: SIGNER.capability(NET) }, env, () => {})).toThrow(ConfigError);
    }
  });

  test("token があれば、受信の rail は応答の決まり（版 1）の口を持つ", () => {
    const composed = composeMainnet(syntheticMainnetRuntimeConfig(), TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: SIGNER.capability(NET) }, { ...ENV, ROUTER_INBOUND_FACILITATOR_TOKEN: TOKEN }, () => {});
    const rails = Object.values(composed.handover.inbound);
    expect(rails).toHaveLength(1);
    expect(rails[0]!.profile?.version).toBe(1);
  });
});
