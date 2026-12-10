/**
 * credential handover の core: 購入の受信レグ（設計 `docs/credential-handover-design.md` §5.1・§5.3・§5.5、要件 FR-H4〜FR-H7・FR-H11・FR-H18・FR-H19。タスク T-6b）。
 *
 * 最初の credential から `source_settled` まで。偽の rail と偽の時計で、**何が記録され、何に接続したか**を数える。
 * store・journal・控え・予算・保管・門は本物（一時ディレクトリ）。発行（T-6c）は入口に達したことだけを見る。
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { handoverLedgerKeyOf, handoverOrderDigestOf, handoverRequestIdOf, type HandoverOrderCreated, type HandoverPresented, type HandoverPurchaseResult, type HandoverStopPoint } from "../../src/core/handover.js";
import { standardCredentialDigest } from "../../src/core/orchestrator.js";
import { handoverBindingOf, handoverCreatedPatch, handoverFieldsOf } from "../../src/core/store.js";
import type { InboundOffer } from "../../src/ports/inbound.js";

import {
  DST_NETWORK,
  DST_USDC,
  FakeClock,
  ORDER_A,
  ORDER_B,
  PAYER,
  SIGNATURE_CANARY,
  SRC_NETWORK,
  T0,
  UPSTREAM_OFFER,
  URL_A,
  URL_B,
  USDC,
  USDC_PROFILE_ID,
  ZUSDC,
  eventsOf,
  everythingWritten,
  heldLeases,
  makeWorkDir,
  openHarness,
  presentedFor,
  removeWorkDir,
  unpaidOrderOf,
  type Harness,
  type HarnessOptions,
} from "./handover-core-helpers.js";

const ALICE = "alice";
const BOB = "bob";
const HOST_A = "provider.test";
const DIGEST_A = handoverOrderDigestOf(ALICE, ORDER_A)!;
const ACCEPT_BY = T0 + 120_000;
const TX_REF = `0x${"ab".repeat(32)}`;
const EVENT_ID = `0x${"cd".repeat(32)}`;
/** 門の頻度に当たらない広い上限（門の試験は自分で狭める）。 */
const WIDE = { purchasesPerMinutePerSource: 100, purchasesPerMinuteGlobal: 100, quotesPerMinutePerSource: 100, quotesPerMinuteGlobal: 100, perHostPerMinute: 100 } as const;
const SETTLED_ROWS = ["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_settled"];
/** 発行まで進んだ USDC の購入の行（発行の中身は `handover-core-issue.test.ts`）。 */
const ISSUED_ROWS = [...SETTLED_ROWS, "handover_issuance_reserved", "handover_issued"];

let workDir: string;
const opened: Harness[] = [];

beforeEach(async () => {
  workDir = await makeWorkDir("handover-core-purchase-");
});
afterEach(async () => {
  while (opened.length > 0) await opened.pop()!.close();
  await removeWorkDir(workDir);
});

async function start(options: HarnessOptions = {}): Promise<Harness> {
  const harness = await openHarness(workDir, { ...options, limits: { ...WIDE, ...options.limits } });
  opened.push(harness);
  return harness;
}

/** 閉じて、同じディレクトリで開き直す（再起動）。偽の rail は新しい（呼び出し回数は 0 から）。 */
async function restart(harness: Harness, options: HarnessOptions = {}): Promise<Harness> {
  await harness.close();
  return start({ clock: harness.clock, ...options });
}

interface Order {
  readonly created: HandoverOrderCreated;
  readonly paymentId: string;
  readonly offer: InboundOffer;
  readonly presented: HandoverPresented;
}

async function order(h: Harness, pay: "usdc" | "zusdc" = "usdc", principalId: string = ALICE, value: string = ORDER_A, url: string = URL_A): Promise<Order> {
  const result = await h.core.open({ principalId, pay, order: value, url });
  expect(result.kind).toBe("created");
  const created = result as HandoverOrderCreated;
  return { created, paymentId: created.paymentId, offer: created.offer, presented: presentedFor(created.offer, h.clock.now()) };
}

function buy(h: Harness, presented: HandoverPresented, pay: "usdc" | "zusdc" = "usdc", principalId: string = ALICE, value: string = ORDER_A, url: string = URL_A): Promise<HandoverPurchaseResult> {
  return h.core.purchase({ principalId, pay, order: value, url, presented });
}

function inboundOf(h: Harness, pay: "usdc" | "zusdc") {
  return pay === "usdc" ? h.x402 : h.exact;
}

/** 外への呼び出し（facilitator の verify・settle）の合計。 */
function facilitatorCalls(h: Harness): number {
  return h.x402.externalCalls + h.exact.externalCalls;
}

/** 取った枠が全部返っている（購入の lease・宛先ホストの lease・保管の枠）。 */
function expectAllReleased(h: Harness, stored: number = 0): void {
  expect(heldLeases(h, HOST_A)).toEqual({ activeGlobal: 0, pendingQuotes: 0, host: 0 });
  expect(h.gate.activeOfSource(ALICE)).toBe(0);
  // 発行した署名の保管だけが枠を持ち続ける。
  expect(h.vault.snapshot().count).toBe(stored);
}

function stopAt(point: HandoverStopPoint): HarnessOptions {
  return {
    hooksForTest: {
      stop: (at) => {
        if (at === point) throw new Error("stopped");
      },
    },
  };
}

function viewOf(result: HandoverPurchaseResult) {
  expect("view" in result).toBe(true);
  return (result as Extract<HandoverPurchaseResult, { view: unknown }>).view;
}

describe("最初の credential から source_settled まで（設計 §5.1）", () => {
  for (const pay of ["usdc", "zusdc"] as const) {
    test(`${pay}: 行の並びは created → 結び付け → source_pending → 予算の予約 → source_settled。発行の入口に達する`, async () => {
      const issueEntered: string[] = [];
      const h = await start({ hooksForTest: { issueEntered: (paymentId) => issueEntered.push(paymentId) } });
      const o = await order(h, pay);
      const unpaid = unpaidOrderOf(h, ALICE, ORDER_A)!;
      expect(h.journal.records.length).toBe(0);
      const result = await buy(h, o.presented, pay);

      // 受信が成立し、発行へ進む（発行の中身は `handover-core-issue.test.ts`）。ここでは受信レグの行を見る。
      expect(result.kind).toBe("issued");
      const view = viewOf(result);
      expect(view).toMatchObject({ paymentId: o.paymentId, status: "credential_issued", legs: { source: "settled", issuance: "issued" }, source: { network: SRC_NETWORK, txRef: TX_REF, payer: PAYER } });
      expect(issueEntered).toEqual([o.paymentId]);
      expect(h.store.byPaymentId(o.paymentId)?.status).toBe("credential_issued");

      expect(eventsOf(h).slice(0, SETTLED_ROWS.length)).toEqual(SETTLED_ROWS);
      const rows = h.journal.records;
      expect(rows.every((row) => row.paymentId === o.paymentId)).toBe(true);
      // `created` は控えの行そのもの（`dynamic` 欄も予算の予約も無い）。
      expect(rows[0]!.patch).toEqual(unpaid.record);
      expect(rows[0]!.patch["dynamic"]).toBeUndefined();
      expect(JSON.stringify(rows[0]!.patch)).not.toContain("reservation");
      const validBefore = Number(o.presented.authorization.validBefore);
      expect(rows[1]!.patch).toEqual({ digest: standardCredentialDigest(o.presented), payer: PAYER, validBefore });
      expect(rows[2]!.patch).toEqual({});
      expect(rows[3]!.patch).toEqual({
        reservation: {
          legs: [
            { network: SRC_NETWORK, asset: pay === "usdc" ? USDC : ZUSDC, amount: o.created.pricing.total },
            { network: DST_NETWORK, asset: DST_USDC, amount: o.created.pricing.upstreamAmount },
          ],
        },
      });
      expect(rows[4]!.patch).toEqual({ txRef: TX_REF, eventId: EVENT_ID, rv: 1 });

      // 外への呼び出し: 上流の読み取りは注文の時と読み直し 2 回の計 3 回、verify・settle は 1 回ずつ。送らない署名は 1 件。
      const inbound = inboundOf(h, pay);
      expect(h.outbound.discoverCalls.length).toBe(3);
      expect([inbound.checkSignatureCalls, inbound.preflightCalls, inbound.verifyCalls, inbound.settleCalls]).toEqual([1, 1, 1, 1]);
      expect(h.outbound.issueCalls).toBe(1);
      expect(h.budget.purchases).toBe(1);
      expect(h.budget.spentOf(SRC_NETWORK, pay === "usdc" ? USDC : ZUSDC)).toBe(o.created.pricing.total);
      // 控えからは外れ、値は昇格した注文のもの。
      expect(unpaidOrderOf(h, ALICE, ORDER_A)).toBeUndefined();
      expect(h.store.handoverByOrderDigest(DIGEST_A)).toEqual({ kind: "found", paymentId: o.paymentId });
      expectAllReleased(h, 1);
    });
  }

  test("順序: source_pending は verify の前、予算の予約は verify の後・settle の前に journal にある", async () => {
    const h = await start();
    const o = await order(h);
    let atVerify: string[] = [];
    let atSettle: string[] = [];
    let leaseAtVerify = -1;
    let vaultAtVerify = -1;
    h.x402.verifyImpl = async () => {
      atVerify = eventsOf(h);
      leaseAtVerify = h.gate.activeOfSource(ALICE);
      vaultAtVerify = h.vault.snapshot().count;
      return { isValid: true };
    };
    h.x402.settleImpl = async () => {
      atSettle = eventsOf(h);
      return { outcome: "settled", txRef: TX_REF, eventId: EVENT_ID };
    };
    await buy(h, o.presented);
    expect(atVerify).toEqual(["created", "source_credential_bound", "source_pending"]);
    expect(atSettle).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved"]);
    // verify の最中は購入の lease と保管の枠を持っている。
    expect([leaseAtVerify, vaultAtVerify]).toEqual([1, 1]);
    expectAllReleased(h, 1);
  });

  test("上流の読み直しは昇格と結び付けの後・source_pending の前で、宛先ホストの枠の中", async () => {
    const h = await start();
    const o = await order(h);
    let atReread: string[] = [];
    let hostAtReread = -1;
    h.outbound.discoverImpl = async () => {
      // 1 回目の読み直しだけを見る（2 回目は発行の直前）。
      if (atReread.length === 0) atReread = eventsOf(h);
      hostAtReread = h.gate.activeOfHost(HOST_A);
      return { offers: [UPSTREAM_OFFER], challenge: {} };
    };
    await buy(h, o.presented);
    expect(atReread).toEqual(["created", "source_credential_bound"]);
    expect(hostAtReread).toBe(1);
    expect(h.outbound.discoverCalls.at(-1)).toEqual({ profileId: USDC_PROFILE_ID, target: { url: URL_A, method: "GET" } });
  });

  test("eventId を返さない受信 rail でも source_settled は書く（欄なし）", async () => {
    const h = await start();
    const o = await order(h);
    h.x402.settleImpl = async () => ({ outcome: "settled", txRef: TX_REF });
    expect((await buy(h, o.presented)).kind).toBe("paid_no_credential");
    expect(h.journal.records.find((row) => row.event === "source_settled")!.patch).toEqual({ txRef: TX_REF, rv: 1 });
  });

  test("注文の値と署名の値は journal・控え・保管・note のどこにも現れない（canary）", async () => {
    const h = await start();
    const o = await order(h);
    await buy(h, { ...o.presented, signature: `${SIGNATURE_CANARY.slice(0, -2)}1c` }); // 最初の credential
    await buy(h, o.presented); // 違う credential（conflict）
    const b = await order(h, "usdc", ALICE, ORDER_B, URL_B);
    h.x402.verifyImpl = async () => ({ isValid: false });
    await buy(h, b.presented, "usdc", ALICE, ORDER_B, URL_B);
    const written = everythingWritten(h);
    expect(eventsOf(h).length).toBeGreaterThan(6);
    for (const canary of [ORDER_A, ORDER_B, SIGNATURE_CANARY, SIGNATURE_CANARY.slice(2), `${SIGNATURE_CANARY.slice(0, -2)}1c`]) {
      expect(written).not.toContain(canary);
    }
  });
});

describe("引けない・合わない注文（何も書かず、外へ送らない）", () => {
  test("注文の無い値は not_found、形の違う値は invalid_order、pay・上流が違えば order_mismatch", async () => {
    const h = await start();
    const o = await order(h);
    expect(await buy(h, o.presented, "usdc", ALICE, ORDER_B)).toEqual({ kind: "not_found" });
    // principal が違えば digest が違う（存在しない）。
    expect(await buy(h, o.presented, "usdc", BOB, ORDER_A)).toEqual({ kind: "not_found" });
    expect(await buy(h, o.presented, "usdc", ALICE, ORDER_A.toUpperCase())).toEqual({ kind: "invalid_order" });
    expect(await buy(h, o.presented, "zusdc")).toEqual({ kind: "order_mismatch" });
    expect(await buy(h, o.presented, "usdc", ALICE, ORDER_A, URL_B)).toEqual({ kind: "order_mismatch" });
    expect(h.journal.records.length).toBe(0);
    expect(facilitatorCalls(h)).toBe(0);
    expect(h.x402.checkSignatureCalls).toBe(0);
    expect(h.outbound.discoverCalls.length).toBe(1);
    expectAllReleased(h);
  });

  test("入口をまたがない: 印 handover の無い offer の注文は entry_mismatch（署名の検査も外への呼び出しも無い）", async () => {
    const h = await start();
    const o = await order(h);
    const source = unpaidOrderOf(h, ALICE, ORDER_A)!;
    const recorded = handoverFieldsOf(source.record).handover!;
    // 同じ形の注文を別の値に作り、受信 offer の印だけを標準入口のものにする（控えに直接置く）。
    const digestB = handoverOrderDigestOf(ALICE, ORDER_B)!;
    const gen = "ab".repeat(16);
    const foreignOffer: InboundOffer = {
      ...o.offer,
      extra: { ...o.offer.extra, challengeNonce: `0x${"77".repeat(32)}`, routeBinding: handoverBindingOf(recorded.profileId, recorded.url, digestB, gen), entry: "x402" },
    };
    const record = handoverCreatedPatch({
      quoteId: foreignOffer.extra.challengeNonce,
      principalId: ALICE,
      requestId: handoverRequestIdOf(digestB, gen),
      source: { amount: foreignOffer.amount, asset: foreignOffer.asset, network: foreignOffer.network, offer: foreignOffer },
      destination: { quoted: recorded.upstreamOffer.amount, asset: recorded.upstreamOffer.asset, network: recorded.upstreamOffer.network },
      quoteFingerprint: source.record["quoteFingerprint"] as string,
      approvalDeadlineMs: recorded.acceptBy,
      handover: { ...recorded, orderDigest: digestB, gen },
    });
    expect(handoverFieldsOf(record).handover).toBeDefined();
    await h.ledger.put({ quoteId: foreignOffer.extra.challengeNonce, paymentId: "ho-pay-foreign", principalId: ALICE, requestId: handoverLedgerKeyOf(digestB), deadlineMs: recorded.issueBy, record });

    const result = await buy(h, presentedFor(foreignOffer, h.clock.now()), "usdc", ALICE, ORDER_B);
    expect(result).toMatchObject({ kind: "payment_not_accepted", reason: "entry_mismatch" });
    expect(result).not.toHaveProperty("presentedValidBefore");
    expect(h.journal.records.length).toBe(0);
    expect([h.x402.checkSignatureCalls, h.x402.preflightCalls, facilitatorCalls(h), h.outbound.discoverCalls.length]).toEqual([0, 0, 0, 1]);
    expectAllReleased(h);
  });
});

describe("手元の検査（設計 §5.1 の 3）: 落ちれば結び付けない・何も書かない・外へ送らない", () => {
  async function expectRefused(h: Harness, o: Order, presented: HandoverPresented, reason: string, withValidBefore: boolean): Promise<void> {
    const before = { rows: h.journal.records.length, discover: h.outbound.discoverCalls.length };
    const result = await buy(h, presented);
    expect(result).toMatchObject({ kind: "payment_not_accepted", reason, paymentId: o.paymentId });
    if (withValidBefore) expect(result).toMatchObject({ presentedValidBefore: Number(presented.authorization.validBefore) });
    else expect(result).not.toHaveProperty("presentedValidBefore");
    expect((result as unknown as { disclosures: unknown[] }).disclosures.length).toBeGreaterThan(0);
    expect(h.journal.records.length).toBe(before.rows);
    expect(h.outbound.discoverCalls.length).toBe(before.discover);
    expect(facilitatorCalls(h)).toBe(0);
    expect(h.budget.purchases).toBe(0);
    // 注文は未払いのまま（結び付いていない）。
    expect(unpaidOrderOf(h, ALICE, ORDER_A)?.paymentId).toBe(o.paymentId);
    expect(h.store.handoverByOrderDigest(DIGEST_A)).toEqual({ kind: "none" });
    expectAllReleased(h);
  }

  test("(a) 署名が本物でない → signature_invalid（期限を示さない）。検査が投げても同じ", async () => {
    const h = await start();
    const o = await order(h);
    h.x402.checkSignatureImpl = async () => false;
    await expectRefused(h, o, o.presented, "signature_invalid", false);
    h.x402.checkSignatureImpl = async () => {
      throw new Error("boom");
    };
    await expectRefused(h, o, o.presented, "signature_invalid", false);
    // 同期の検査は呼ばれていない（署名の検査が先）。
    expect(h.x402.preflightCalls).toBe(0);
  });

  test("(b) accepted の 8 項目が保存した offer と違う → accepted_mismatch（署名は本物なので期限を示す）", async () => {
    const h = await start();
    const o = await order(h);
    const accepted = o.presented.accepted;
    const variants: Array<Readonly<Record<string, unknown>>> = [
      { ...accepted, amount: "1" },
      { ...accepted, payTo: "0x00000000000000000000000000000000000000ee" },
      { ...accepted, network: "eip155:1" },
      { ...accepted, maxTimeoutSeconds: 61 },
      { ...accepted, extra: { name: "USDC", version: "3" } },
      { ...accepted, extra: undefined },
    ];
    for (const variant of variants) await expectRefused(h, o, { ...o.presented, accepted: variant }, "accepted_mismatch", true);
    expect(h.x402.preflightCalls).toBe(0);
  });

  test("(c) adapter の同期の検査に落ちる → 固定の理由（知らない理由・例外は preflight_failed）", async () => {
    const h = await start();
    const o = await order(h);
    h.x402.preflightImpl = () => ({ ok: false, reason: "offer_mismatch" });
    await expectRefused(h, o, o.presented, "offer_mismatch", true);
    h.x402.preflightImpl = () => ({ ok: false, reason: "offer_expired" });
    await expectRefused(h, o, o.presented, "offer_expired", true);
    h.x402.preflightImpl = () => ({ ok: false, reason: "https://secret.example/token" });
    await expectRefused(h, o, o.presented, "preflight_failed", true);
    h.x402.preflightImpl = () => {
      throw new Error("boom");
    };
    await expectRefused(h, o, o.presented, "preflight_failed", true);
  });

  test("(c) の検査には保存した offer と、買い手の authorization・署名をそのまま渡す", async () => {
    const h = await start();
    const o = await order(h);
    let seen: unknown;
    h.x402.preflightImpl = (offer, credential, nowMs) => {
      seen = { offer, credential, nowMs };
      return { ok: true };
    };
    await buy(h, o.presented);
    expect(seen).toEqual({
      offer: o.offer,
      credential: { x402Version: 2, accepted: o.offer, payload: { challengeNonce: o.offer.extra.challengeNonce, authorization: o.presented.authorization, signature: o.presented.signature } },
      nowMs: T0,
    });
  });

  test("(d) 受付の期限（acceptBy）ちょうどから先は order_expired。1ms 前は通る", async () => {
    const h = await start();
    const o = await order(h);
    h.clock.advance(ACCEPT_BY - T0);
    const late = presentedFor(o.offer, h.clock.now());
    await expectRefused(h, o, late, "order_expired", true);
    h.clock.advance(-1);
    expect((await buy(h, late)).kind).toBe("issued");
  });

  test("(d) 設定が注文の時点から変わっていれば quote_changed", async () => {
    const h = await start();
    const o = await order(h);
    const h2 = await restart(h, { issueGraceMs: 30_001 });
    await expectRefused(h2, o, o.presented, "quote_changed", true);
  });

  test("authorization の数値が読めない credential は credential_mismatch（何も書かない）", async () => {
    const h = await start();
    const o = await order(h);
    const broken = { ...o.presented, authorization: { ...o.presented.authorization, validBefore: "soon" } };
    await expectRefused(h, o, broken, "credential_mismatch", false);
    expect(h.x402.checkSignatureCalls).toBe(0);
  });

  test("検査に落ちた後でも、正しい credential は最初の credential として結び付く", async () => {
    const h = await start();
    const o = await order(h);
    h.x402.checkSignatureImpl = async () => false;
    await buy(h, { ...o.presented, signature: `0x${"11".repeat(65)}` });
    h.x402.checkSignatureImpl = async () => true;
    expect((await buy(h, o.presented)).kind).toBe("issued");
    expect(eventsOf(h)).toEqual(ISSUED_ROWS);
  });
});

describe("上限（設計 §5.1 の 1・4、要件 FR-H18・AC-10）: 外部接続の前", () => {
  test("購入の lease: 無効な購入の繰り返しも数え、超えたら rate_limited（署名の検査もしない）", async () => {
    const h = await start({ limits: { purchasesPerMinutePerSource: 2 } });
    const o = await order(h);
    h.x402.checkSignatureImpl = async () => false;
    expect((await buy(h, o.presented)).kind).toBe("payment_not_accepted");
    expect((await buy(h, o.presented)).kind).toBe("payment_not_accepted");
    const third = await buy(h, o.presented);
    expect(third).toMatchObject({ kind: "rate_limited", reason: "rate_source" });
    expect((third as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(0);
    expect(h.x402.checkSignatureCalls).toBe(2);
    expect(h.journal.records.length).toBe(0);
    expectAllReleased(h);
  });

  test("未決済の昇格の 1 日の上限: 資金の無い本物の署名の繰り返しは予算を使わず、上限で止まり、止まった後は何も書かれない", async () => {
    // journal の行の時刻は実時刻なので、この試験の時計は実時刻から始める。
    const h = await start({ clock: new FakeClock(Math.floor(Date.now() / 1000) * 1000), limits: { maxUnsettledPromotionsPerDay: 1 } });
    const a = await order(h);
    const b = await order(h, "usdc", ALICE, ORDER_B, URL_B);
    // 資金の無い本物の署名: 手元の検査は通り、verify で落ちる。
    h.x402.verifyImpl = async () => ({ isValid: false });
    expect((await buy(h, a.presented)).kind).toBe("payment_not_completed");
    expect(h.budget.purchases).toBe(0);
    expect(h.store.unsettledHandoverPromotions(h.clock.now())).toBe(1);
    const before = { rows: h.journal.records.length, verify: h.x402.verifyCalls, discover: h.outbound.discoverCalls.length };
    const refused = await buy(h, b.presented, "usdc", ALICE, ORDER_B, URL_B);
    expect(refused).toEqual({ kind: "handover_capacity", reason: "unsettled_promotions" });
    expect(h.journal.records.length).toBe(before.rows);
    expect(h.x402.verifyCalls).toBe(before.verify);
    expect(h.outbound.discoverCalls.length).toBe(before.discover);
    // 注文 B は未払いのまま（結び付いていない）。
    expect(unpaidOrderOf(h, ALICE, ORDER_B)?.paymentId).toBe(b.paymentId);
    expectAllReleased(h);
    // 24 時間の窓を出れば（注文は期限切れなので新しい注文で）また昇格できる。上限は journal から数え直せる。
    const h2 = await restart(h, { limits: { maxUnsettledPromotionsPerDay: 1 } });
    expect(h2.store.unsettledHandoverPromotions(h2.clock.now())).toBe(1);
    h2.clock.advance(86_400_000 + 5_000);
    expect(h2.store.unsettledHandoverPromotions(h2.clock.now())).toBe(0);
  });

  test("未決済の昇格の上限は、別々の注文の同時の購入でも越えない（1 件だけが verify に届き、もう 1 件は何も書かない）", async () => {
    const h = await start({ clock: new FakeClock(Math.floor(Date.now() / 1000) * 1000), limits: { maxUnsettledPromotionsPerDay: 1 } });
    const a = await order(h);
    const b = await order(h, "usdc", ALICE, ORDER_B, URL_B);
    h.x402.verifyImpl = async () => ({ isValid: false });
    const results = await Promise.all([buy(h, a.presented), buy(h, b.presented, "usdc", ALICE, ORDER_B, URL_B)]);
    expect(results.map((result) => result.kind).sort()).toEqual(["handover_capacity", "payment_not_completed"]);
    expect(results.find((result) => result.kind === "handover_capacity")).toEqual({ kind: "handover_capacity", reason: "unsettled_promotions" });
    expect(h.x402.verifyCalls).toBe(1);
    expect(h.store.unsettledHandoverPromotions(h.clock.now())).toBe(1);
    // 断られた側は 1 行も書いていない（journal にあるのは 1 件の購入の行だけ）。
    expect(new Set(h.journal.records.map((record) => record.paymentId)).size).toBe(1);
    expectAllReleased(h);
  });

  test("昇格に至らない出口（保管の枠が無い）は、昇格の途中の数を残さない（枠が空けば上限 1 でも昇格できる）", async () => {
    const h = await start({ clock: new FakeClock(Math.floor(Date.now() / 1000) * 1000), limits: { maxUnsettledPromotionsPerDay: 1 } });
    const o = await order(h);
    for (let index = 0; index < h.config.maxStoredCredentials; index += 1) expect(h.vault.reserve(`other-${index}`)).toBe(true);
    expect(await buy(h, o.presented)).toEqual({ kind: "handover_capacity", reason: "vault_full" });
    expect(h.vault.release("other-0")).toBe(true);
    h.x402.verifyImpl = async () => ({ isValid: false });
    expect((await buy(h, o.presented)).kind).toBe("payment_not_completed");
  });

  test("保管の枠の確保が投げても、昇格の途中の数を残さない（Codex 実装レビュー 3 回目）", async () => {
    const h = await start({ clock: new FakeClock(Math.floor(Date.now() / 1000) * 1000), limits: { maxUnsettledPromotionsPerDay: 1 } });
    const o = await order(h);
    const vault = h.vault as { reserve: (paymentId: string) => boolean };
    const original = vault.reserve;
    vault.reserve = () => {
      throw new Error("reserve failed");
    };
    await buy(h, o.presented).catch(() => undefined);
    vault.reserve = original;
    expect(h.journal.records.length).toBe(0);
    // 上限 1 のまま、同じ注文が昇格できる（数が残っていれば unsettled_promotions で断られる）。
    h.x402.verifyImpl = async () => ({ isValid: false });
    expect((await buy(h, o.presented)).kind).toBe("payment_not_completed");
  });

  test("上限に余裕があれば、別々の注文の同時の購入はどれも断られない（store に入った昇格を二重に数えない）", async () => {
    const h = await start({ clock: new FakeClock(Math.floor(Date.now() / 1000) * 1000), limits: { maxUnsettledPromotionsPerDay: 2 } });
    const a = await order(h);
    const b = await order(h, "usdc", ALICE, ORDER_B, URL_B);
    h.x402.verifyImpl = async () => ({ isValid: false });
    const results = await Promise.all([buy(h, a.presented), buy(h, b.presented, "usdc", ALICE, ORDER_B, URL_B)]);
    expect(results.map((result) => result.kind)).toEqual(["payment_not_completed", "payment_not_completed"]);
    expect(h.x402.verifyCalls).toBe(2);
    expect(h.store.unsettledHandoverPromotions(h.clock.now())).toBe(2);
  });

  test("settle に至った昇格は未決済の数に入らない", async () => {
    const h = await start({ clock: new FakeClock(Math.floor(Date.now() / 1000) * 1000), limits: { maxUnsettledPromotionsPerDay: 1 } });
    const a = await order(h);
    const b = await order(h, "usdc", ALICE, ORDER_B, URL_B);
    expect(h.store.unsettledHandoverPromotions(h.clock.now())).toBe(0);
    expect((await buy(h, a.presented)).kind).toBe("issued");
    expect(h.store.unsettledHandoverPromotions(h.clock.now())).toBe(0);
    // 偽の settle は同じ txRef・eventId を返すので、2 件目は source_settled の後、発行の予約（同じ受信支払い）で止まる。上限には当たらない。
    expect((await buy(h, b.presented, "usdc", ALICE, ORDER_B, URL_B)).kind).toBe("paid_no_credential");
    expect(h.x402.settleCalls).toBe(2);
  });

  test("保管の枠が無ければ handover_capacity / vault_full（何も書かず、外へ送らない）", async () => {
    const h = await start();
    const o = await order(h);
    for (let index = 0; index < h.config.maxStoredCredentials; index += 1) expect(h.vault.reserve(`other-${index}`)).toBe(true);
    const result = await buy(h, o.presented);
    expect(result).toEqual({ kind: "handover_capacity", reason: "vault_full" });
    expect(h.journal.records.length).toBe(0);
    expect(facilitatorCalls(h)).toBe(0);
    expect(h.outbound.discoverCalls.length).toBe(1);
    expect(unpaidOrderOf(h, ALICE, ORDER_A)?.paymentId).toBe(o.paymentId);
    expect(heldLeases(h, HOST_A).activeGlobal).toBe(0);
    // 枠が空けば同じ credential で進める。
    expect(h.vault.release("other-0")).toBe(true);
    expect((await buy(h, o.presented)).kind).toBe("issued");
    // 発行した署名の保管が、空いた枠を使う。
    expect(h.vault.snapshot().count).toBe(h.config.maxStoredCredentials);
  });

  test("保管の枠を返せなかったときは固定の文を残す（枠は保たれたまま）", async () => {
    const h = await start();
    const o = await order(h);
    h.x402.verifyImpl = async () => ({ isValid: false });
    const real = h.vault.release.bind(h.vault);
    (h.vault as { release: (paymentId: string) => boolean }).release = () => false;
    await buy(h, o.presented);
    expect(h.notes.some((line) => line.includes("vault reservation could not be released") && line.includes(o.paymentId))).toBe(true);
    expect(h.vault.snapshot().count).toBe(1);
    (h.vault as { release: (paymentId: string) => boolean }).release = real;
  });
});

describe("受信レグの終端（設計 §5.1 の 6・8・9・10）", () => {
  test("読み直しで上流の条件が変わっていた → source_failed not_sent / offer_changed。verify・settle は 0 回", async () => {
    const h = await start();
    const o = await order(h);
    h.outbound.offers = [{ ...UPSTREAM_OFFER, amount: "10001" }];
    const result = await buy(h, o.presented);
    expect(result).toMatchObject({ kind: "payment_not_completed", reason: "offer_changed" });
    const view = viewOf(result);
    // 未払いとは言わない: 「払われたかもしれない」上限（買い手の署名の validBefore）を示す。
    expect(view).toMatchObject({ paymentId: o.paymentId, legs: { source: "not_settled", issuance: "none" }, mayStillSettleUntil: Number(o.presented.authorization.validBefore) });
    expect(eventsOf(h)).toEqual(["created", "source_credential_bound", "source_failed"]);
    expect(h.journal.records.at(-1)!.patch).toEqual({ outcome: "not_sent", reason: "offer_changed" });
    expect(facilitatorCalls(h)).toBe(0);
    expect(h.budget.purchases).toBe(0);
    expectAllReleased(h);
  });

  test("読み直しで上流が読めない → source_failed not_sent / offer_unavailable。verify・settle は 0 回", async () => {
    const h = await start();
    const o = await order(h, "zusdc");
    h.outbound.discoverImpl = async () => {
      throw new Error("https://provider.test/secret");
    };
    const result = await buy(h, o.presented, "zusdc");
    expect(result).toMatchObject({ kind: "payment_not_completed", reason: "offer_unavailable" });
    // zUSDC: settle を始めていない印と、注文のときの上限。
    expect(h.journal.records.at(-1)!.patch).toEqual({ settleStarted: false, outcome: "not_sent", reason: "offer_unavailable", mayStillSettleUntil: o.offer.extra.expiresAt });
    expect(facilitatorCalls(h)).toBe(0);
    expect(everythingWritten(h)).not.toContain("secret");
    expectAllReleased(h);
  });

  test("読み直しが宛先ホストの枠に入れない → 上流へ送らず source_failed not_sent", async () => {
    const h = await start({ limits: { perHostPerMinute: 1 } });
    const o = await order(h);
    const result = await buy(h, o.presented);
    expect(result).toMatchObject({ kind: "payment_not_completed", reason: "offer_unavailable" });
    expect(h.outbound.discoverCalls.length).toBe(1);
    expect(facilitatorCalls(h)).toBe(0);
    expectAllReleased(h);
  });

  test("verify の拒否 → source_failed rejected / verify_failed。settle も予算の予約も無い", async () => {
    const h = await start();
    const o = await order(h);
    h.x402.verifyImpl = async () => ({ isValid: false, mayStillSettleUntil: 1_800_000_040 });
    const result = await buy(h, o.presented);
    expect(result).toMatchObject({ kind: "payment_not_completed", reason: "verify_failed" });
    expect(viewOf(result).mayStillSettleUntil).toBe(1_800_000_040);
    expect(eventsOf(h)).toEqual(["created", "source_credential_bound", "source_pending", "source_failed"]);
    expect(h.journal.records.at(-1)!.patch).toEqual({ outcome: "rejected", reason: "verify_failed", mayStillSettleUntil: 1_800_000_040 });
    expect([h.x402.verifyCalls, h.x402.settleCalls, h.budget.purchases]).toEqual([1, 0, 0]);
    expectAllReleased(h);
  });

  test("verify の応答が取れない → 受信レグ unknown（settle しない）", async () => {
    const h = await start();
    const o = await order(h);
    h.x402.verifyImpl = async () => {
      throw new Error("timeout");
    };
    const result = await buy(h, o.presented);
    expect(result.kind).toBe("payment_unresolved");
    expect(viewOf(result)).toMatchObject({ status: "unknown", terminalReason: "source_verify_unavailable", legs: { source: "unresolved" } });
    expect(eventsOf(h)).toEqual(["created", "source_credential_bound", "source_pending", "unknown"]);
    expect(h.journal.records.at(-1)!.patch).toEqual({ outcome: "none", reason: "source_verify_unavailable" });
    expect(h.x402.settleCalls).toBe(0);
    expectAllReleased(h);
  });

  test("予算が verify の後に足りない → settle を呼ばず、settle を始めていないことを行に残す", async () => {
    const h = await start({ maxPurchases: 1 });
    const a = await order(h);
    const b = await order(h, "usdc", ALICE, ORDER_B, URL_B);
    expect((await buy(h, a.presented)).kind).toBe("issued");
    const result = await buy(h, b.presented, "usdc", ALICE, ORDER_B, URL_B);
    expect(result).toMatchObject({ kind: "payment_not_completed", reason: "budget_exhausted" });
    expect(viewOf(result)).toMatchObject({ legs: { source: "not_settled" }, mayStillSettleUntil: Number(b.presented.authorization.validBefore) });
    expect(eventsOf(h, b.paymentId)).toEqual(["created", "source_credential_bound", "source_pending", "source_failed"]);
    expect(h.journal.records.at(-1)!.patch).toEqual({ settleStarted: false, outcome: "not_sent", reason: "budget_exhausted" });
    // verify は 2 件とも送った。settle は 1 件だけ。
    expect([h.x402.verifyCalls, h.x402.settleCalls, h.budget.purchases]).toEqual([2, 1, 1]);
    expectAllReleased(h, 1);
  });

  test("予算の区分の残りが verify の後に足りない場合も同じ（bucket の理由は note にだけ）", async () => {
    const h = await start({ maxTotal: "15000" });
    const a = await order(h);
    const b = await order(h, "usdc", ALICE, ORDER_B, URL_B);
    await buy(h, a.presented);
    expect(await buy(h, b.presented, "usdc", ALICE, ORDER_B, URL_B)).toMatchObject({ kind: "payment_not_completed", reason: "budget_exhausted" });
    expect(h.x402.settleCalls).toBe(1);
    expect(h.notes.some((line) => line.includes("why=bucket_limit"))).toBe(true);
  });

  test("verify の間に期限を過ぎた → 予算を予約せず、settle を呼ばない", async () => {
    const h = await start();
    const o = await order(h);
    h.x402.verifyImpl = async () => {
      h.clock.advance(ACCEPT_BY - T0);
      return { isValid: true };
    };
    const result = await buy(h, o.presented);
    expect(result).toMatchObject({ kind: "payment_not_completed", reason: "approval_expired" });
    // 期限は予算の予約の前に見る（予約の後・settle の直前の検査は `handover-core-issue.test.ts`）。
    expect(eventsOf(h)).toEqual(["created", "source_credential_bound", "source_pending", "source_failed"]);
    expect(h.journal.records.at(-1)!.patch).toEqual({ settleStarted: false, outcome: "not_sent", reason: "approval_expired" });
    expect([h.x402.settleCalls, h.budget.purchases]).toEqual([0, 0]);
    expectAllReleased(h);
  });

  test("settle の拒否 → source_failed rejected（理由は固定の語だけ）", async () => {
    const h = await start();
    const o = await order(h);
    h.x402.settleImpl = async () => ({ outcome: "rejected", reason: "https://facilitator.example/why?token=1" });
    const result = await buy(h, o.presented);
    expect(result).toMatchObject({ kind: "payment_not_completed", reason: "source_rejected" });
    expect(eventsOf(h)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_failed"]);
    expect(h.journal.records.at(-1)!.patch).toEqual({ outcome: "rejected", reason: "source_rejected" });
    expect(h.budget.purchases).toBe(1);
    expect(everythingWritten(h)).not.toContain("facilitator.example");
    expectAllReleased(h);
  });

  test("settle の不明（unknown・例外・証跡の無い settled）→ 受信レグ unknown。再 settle しない", async () => {
    const outcomes: Array<() => Promise<never>> = [
      async () => ({ outcome: "unknown", reason: "timeout" }) as never,
      async () => {
        throw new Error("socket hang up");
      },
      async () => ({ outcome: "settled", txRef: "" }) as never,
      async () => ({ outcome: "weird" }) as never,
    ];
    for (const [index, settleImpl] of outcomes.entries()) {
      const h = await start();
      const value = index === 0 ? ORDER_A : `${String(index).repeat(64)}`;
      const o = await order(h, "usdc", ALICE, value);
      h.x402.settleImpl = settleImpl;
      const result = await buy(h, o.presented, "usdc", ALICE, value);
      expect(result.kind).toBe("payment_unresolved");
      expect(viewOf(result)).toMatchObject({ status: "unknown", terminalReason: "source_settle_unknown", legs: { source: "unresolved", issuance: "none" } });
      expect(eventsOf(h, o.paymentId)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "unknown"]);
      // 同じ credential の再送は状態を返すだけ。
      expect((await buy(h, o.presented, "usdc", ALICE, value)).kind).toBe("payment_unresolved");
      expect(h.x402.settleCalls).toBe(1);
      expectAllReleased(h);
      await h.close();
    }
  });
});

describe("違う credential と再送（設計 §5.1 の 2・§5.5）", () => {
  test("結び付いた credential と違うものは credential_conflict。外へ送らず、何も書かない（どの状態でも）", async () => {
    const h = await start();
    const o = await order(h);
    const other = presentedFor(o.offer, h.clock.now());
    await buy(h, o.presented);
    const before = { rows: h.journal.records.length, calls: facilitatorCalls(h), discover: h.outbound.discoverCalls.length, check: h.x402.checkSignatureCalls };
    for (const different of [other, { ...o.presented, signature: `0x${"22".repeat(65)}` }, { ...o.presented, authorization: { ...o.presented.authorization, validBefore: "soon" } }]) {
      const result = await buy(h, different);
      expect(result.kind).toBe("credential_conflict");
      expect(viewOf(result).paymentId).toBe(o.paymentId);
    }
    expect({ rows: h.journal.records.length, calls: facilitatorCalls(h), discover: h.outbound.discoverCalls.length, check: h.x402.checkSignatureCalls }).toEqual(before);
    expectAllReleased(h, 1);
  });

  test("同時に届いた 2 つの違う credential のうち、結び付くのは 1 つ（もう一方は conflict。verify は 1 回）", async () => {
    const h = await start();
    const o = await order(h);
    const other = presentedFor(o.offer, h.clock.now());
    const results = await Promise.all([buy(h, o.presented), buy(h, other)]);
    expect(results.map((result) => result.kind)).toEqual(["issued", "credential_conflict"]);
    expect(eventsOf(h).filter((event) => event === "source_credential_bound").length).toBe(1);
    expect([h.x402.verifyCalls, h.x402.settleCalls]).toEqual([1, 1]);
  });

  test("同じ credential の再送は今の状態を返す（verify・settle・読み直し・発行を起こさない）: 各終端", async () => {
    const cases: Array<{ readonly prepare: (h: Harness) => void; readonly kind: string }> = [
      { prepare: () => {}, kind: "issued" },
      { prepare: (h) => (h.x402.verifyImpl = async () => ({ isValid: false })), kind: "payment_not_completed" },
      { prepare: (h) => (h.outbound.offers = []), kind: "payment_not_completed" },
      { prepare: (h) => (h.x402.settleImpl = async () => ({ outcome: "unknown", reason: "x" })), kind: "payment_unresolved" },
    ];
    for (const [index, entry] of cases.entries()) {
      const issueEntered: string[] = [];
      const h = await start({ hooksForTest: { issueEntered: (paymentId) => issueEntered.push(paymentId) } });
      const value = `${String(index + 1).repeat(64)}`;
      const o = await order(h, "usdc", ALICE, value);
      entry.prepare(h);
      const first = await buy(h, o.presented, "usdc", ALICE, value);
      expect(first.kind).toBe(entry.kind);
      const before = { rows: h.journal.records.length, calls: facilitatorCalls(h), discover: h.outbound.discoverCalls.length, issued: issueEntered.length };
      // 期限（`acceptBy`・`issueBy`）を過ぎた再送でも記録を読める（時刻の検査より先に同じ credential かを決める）。発行した署名の期限（10 分）の内。
      h.clock.advance(5 * 60_000);
      const again = await buy(h, o.presented, "usdc", ALICE, value);
      expect(again).toEqual({ ...first, view: { ...viewOf(first) } });
      expect({ rows: h.journal.records.length, calls: facilitatorCalls(h), discover: h.outbound.discoverCalls.length, issued: issueEntered.length }).toEqual(before);
      expectAllReleased(h, entry.kind === "issued" ? 1 : 0);
      await h.close();
    }
  });

  test("支払いの無い再 GET・retrieve も同じ状態を返す（offer を再び見せない）", async () => {
    const h = await start();
    const o = await order(h);
    const result = await buy(h, o.presented);
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual(result);
    expect(await h.core.retrieve({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual(result);
    expect(h.x402.offerRequests.length).toBe(1);
  });
});

describe("USDC の注文どうし（設計 §5.3、要件 D-8）", () => {
  test("A のための authorization を、B の accepted・B の値・B の principal で出せば B として通る（額と期限が合えば）", async () => {
    const h = await start();
    const a = await order(h, "usdc", ALICE, ORDER_A);
    const b = await order(h, "usdc", BOB, ORDER_B);
    expect(b.offer.payTo).toBe(a.offer.payTo);
    const carried: HandoverPresented = { accepted: presentedFor(b.offer, h.clock.now()).accepted, authorization: a.presented.authorization, signature: a.presented.signature };
    const atB = await buy(h, carried, "usdc", BOB, ORDER_B);
    expect(atB.kind).toBe("issued");
    expect(viewOf(atB).paymentId).toBe(b.paymentId);
    expect(eventsOf(h, b.paymentId)).toEqual(ISSUED_ROWS);
    // その後 A に同じ署名を出す: 受信が成立するかは facilitator 次第（同じ支払いからの発行の一意性は発行の段 = T-6c）。
    const seen = new Set<string>();
    h.x402.verifyImpl = async (_offer, credential) => {
      const nonce = String((credential.payload["authorization"] as { nonce: string }).nonce);
      if (nonce === a.presented.authorization.nonce) return { isValid: false };
      seen.add(nonce);
      return { isValid: true };
    };
    const atA = await buy(h, a.presented, "usdc", ALICE, ORDER_A);
    expect(atA).toMatchObject({ kind: "payment_not_completed", reason: "verify_failed" });
    expect(h.x402.settleCalls).toBe(1);
  });

  test("facilitator が通せば、同じ authorization で両方の注文が source_settled に至る（core は余分に止めない）", async () => {
    const h = await start();
    const a = await order(h, "usdc", ALICE, ORDER_A);
    const b = await order(h, "usdc", BOB, ORDER_B);
    const carried: HandoverPresented = { accepted: presentedFor(b.offer, h.clock.now()).accepted, authorization: a.presented.authorization, signature: a.presented.signature };
    expect((await buy(h, carried, "usdc", BOB, ORDER_B)).kind).toBe("issued");
    // A も source_settled までは進む。同じ受信支払いからの 2 件目の発行は、発行の予約で止まる（`handover-core-issue.test.ts`）。
    expect((await buy(h, a.presented, "usdc", ALICE, ORDER_A)).kind).toBe("paid_no_credential");
    expect(eventsOf(h, a.paymentId)).toEqual([...SETTLED_ROWS, "unknown"]);
    expect(eventsOf(h, b.paymentId)).toEqual(ISSUED_ROWS);
  });

  test("額の違う注文には持ち込めない（手元の検査で落ち、外へ送らない）", async () => {
    const h = await start();
    const a = await order(h, "usdc", ALICE, ORDER_A);
    h.outbound.offers = [{ ...UPSTREAM_OFFER, amount: "20000" }];
    const b = await order(h, "usdc", BOB, ORDER_B);
    h.x402.preflightImpl = (offer, credential) => ((credential.payload["authorization"] as { value: string }).value === offer.amount ? { ok: true } : { ok: false, reason: "credential_mismatch" });
    const carried: HandoverPresented = { accepted: presentedFor(b.offer, h.clock.now()).accepted, authorization: a.presented.authorization, signature: a.presented.signature };
    expect(await buy(h, carried, "usdc", BOB, ORDER_B)).toMatchObject({ kind: "payment_not_accepted", reason: "credential_mismatch" });
    expect(facilitatorCalls(h)).toBe(0);
    expect(h.journal.records.length).toBe(0);
  });
});

describe("停止点と再起動（設計 §5.5・§8、要件 FR-H11）", () => {
  async function stopped(point: HandoverStopPoint, pay: "usdc" | "zusdc" = "usdc"): Promise<{ readonly h: Harness; readonly o: Order }> {
    const h = await start(stopAt(point));
    const o = await order(h, pay);
    await expect(buy(h, o.presented, pay)).rejects.toThrow("stopped");
    // 止まっても、購入の lease・宛先ホストの lease・保管の枠は返っている。
    expectAllReleased(h);
    return { h, o };
  }

  test("昇格の created の直後に止まる → 注文は開いたまま。次の credential は created を書き直さずに結び付く", async () => {
    const { h, o } = await stopped("purchase_after_created");
    expect(eventsOf(h)).toEqual(["created"]);
    expect([facilitatorCalls(h), h.outbound.discoverCalls.length]).toEqual([0, 1]);
    const h2 = await restart(h);
    expect(await h2.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_open" });
    // 結び付いていないので、別の credential でも最初の credential として扱う。
    const other = presentedFor(o.offer, h2.clock.now());
    expect((await buy(h2, other)).kind).toBe("issued");
    expect(eventsOf(h2)).toEqual(ISSUED_ROWS);
    expect(h2.journal.records[1]!.patch["digest"]).toBe(standardCredentialDigest(other));
    expect([h2.x402.checkSignatureCalls, h2.x402.verifyCalls, h2.x402.settleCalls]).toEqual([1, 1, 1]);
    expectAllReleased(h2, 1);
  });

  test("昇格の created の直後に止まった注文: 手元の検査に落ちる credential は結び付かない（再起動なしでも）", async () => {
    const { h, o } = await stopped("purchase_after_created");
    h.x402.checkSignatureImpl = async () => false;
    expect(await buy(h, o.presented)).toMatchObject({ kind: "payment_not_accepted", reason: "signature_invalid" });
    expect(eventsOf(h)).toEqual(["created"]);
    expect(facilitatorCalls(h)).toBe(0);
  });

  for (const point of ["purchase_after_bound", "purchase_after_reread"] as const) {
    test(`${point} で止まる → 再起動の後、同じ credential で再開する（違う credential は conflict）`, async () => {
      const { h, o } = await stopped(point);
      expect(eventsOf(h)).toEqual(["created", "source_credential_bound"]);
      expect(facilitatorCalls(h)).toBe(0);
      const h2 = await restart(h);
      // 再開できる注文は保管の枠を持たずに始まる。
      expect(h2.vault.snapshot().count).toBe(0);
      const conflict = await buy(h2, presentedFor(o.offer, h2.clock.now()));
      expect(conflict.kind).toBe("credential_conflict");
      expect([facilitatorCalls(h2), h2.outbound.discoverCalls.length]).toEqual([0, 0]);
      expect((await h2.core.retrieve({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).kind).toBe("payment_unresolved");
      // 同じ credential: 読み直し（6）から続ける。署名の検査はやり直さず、結び付けも書き直さない。
      expect((await buy(h2, o.presented)).kind).toBe("issued");
      expect(eventsOf(h2)).toEqual(ISSUED_ROWS);
      // 上流の読み取りは、読み直し 1 回目と発行の直前の 2 回目。
      expect([h2.x402.checkSignatureCalls, h2.outbound.discoverCalls.length, h2.x402.verifyCalls, h2.x402.settleCalls]).toEqual([0, 2, 1, 1]);
      expectAllReleased(h2, 1);
    });
  }

  test("再開の時に期限・設定・保管の枠が外れていれば source_failed not_sent（verify は 0 回）", async () => {
    const cases: Array<{ readonly options?: HarnessOptions; readonly prepare: (h: Harness) => void; readonly reason: string }> = [
      { prepare: (h) => h.clock.advance(ACCEPT_BY - T0), reason: "approval_expired" },
      { options: { issueGraceMs: 30_001 }, prepare: () => {}, reason: "quote_changed" },
      {
        prepare: (h) => {
          for (let index = 0; index < h.config.maxStoredCredentials; index += 1) h.vault.reserve(`other-${index}`);
        },
        reason: "vault_full",
      },
      { prepare: (h) => (h.x402.preflightImpl = () => ({ ok: false, reason: "offer_expired" })), reason: "offer_expired" },
    ];
    for (const entry of cases) {
      const h = await start(stopAt("purchase_after_bound"));
      const o = await order(h);
      await expect(buy(h, o.presented)).rejects.toThrow("stopped");
      const h2 = await restart(h, entry.options ?? {});
      entry.prepare(h2);
      const result = await buy(h2, o.presented);
      expect(result).toMatchObject({ kind: "payment_not_completed", reason: entry.reason });
      expect(eventsOf(h2)).toEqual(["created", "source_credential_bound", "source_failed"]);
      expect(h2.journal.records.at(-1)!.patch).toEqual({ outcome: "not_sent", reason: entry.reason });
      expect([facilitatorCalls(h2), h2.outbound.discoverCalls.length]).toEqual([0, 0]);
      expect(h2.gate.activeOfSource(ALICE)).toBe(0);
      await h2.close();
      await removeWorkDir(workDir);
      workDir = await makeWorkDir("handover-core-purchase-");
    }
  });

  test("source_pending の後に止まる → 再起動の後は受信レグ unknown。verify は再び送られない", async () => {
    const { h, o } = await stopped("purchase_after_source_pending", "zusdc");
    expect(eventsOf(h)).toEqual(["created", "source_credential_bound", "source_pending"]);
    // verify を呼ぶ前に `source_pending` が journal にある。
    expect(h.exact.verifyCalls).toBe(0);
    // 再起動の前の再送も状態を返すだけ（verify を送らない）。
    expect((await buy(h, o.presented, "zusdc")).kind).toBe("payment_unresolved");
    expect(h.exact.verifyCalls).toBe(0);

    const h2 = await restart(h);
    expect(eventsOf(h2)).toEqual(["created", "source_credential_bound", "source_pending", "unknown"]);
    expect(h2.journal.records.at(-1)!.patch).toMatchObject({ reason: "interrupted_at_restart" });
    const again = await buy(h2, o.presented, "zusdc");
    expect(again.kind).toBe("payment_unresolved");
    expect(viewOf(again)).toMatchObject({ status: "unknown", terminalReason: "interrupted_at_restart", legs: { source: "unresolved", issuance: "none" }, mayStillSettleUntil: Number(o.presented.authorization.validBefore) });
    expect((await buy(h2, presentedFor(o.offer, h2.clock.now()), "zusdc")).kind).toBe("credential_conflict");
    expect([h2.exact.verifyCalls, h2.exact.settleCalls, h2.outbound.discoverCalls.length, h2.exact.checkSignatureCalls]).toEqual([0, 0, 0, 0]);
    expect(eventsOf(h2).length).toBe(4);
    expectAllReleased(h2);
  });

  for (const [point, purchases] of [
    ["purchase_after_verify", 0],
    ["purchase_after_budget", 1],
  ] as const) {
    test(`${point} で止まる → 再起動の後は受信レグ unknown。verify・settle は送られず、予算は行から数え直す`, async () => {
      const { h, o } = await stopped(point);
      expect([h.x402.verifyCalls, h.x402.settleCalls]).toEqual([1, 0]);
      const h2 = await restart(h);
      expect(h2.store.byPaymentId(o.paymentId)).toMatchObject({ status: "unknown", terminalReason: "interrupted_at_restart" });
      expect(h2.budget.purchases).toBe(purchases);
      expect((await buy(h2, o.presented)).kind).toBe("payment_unresolved");
      expect([h2.x402.verifyCalls, h2.x402.settleCalls, h2.outbound.discoverCalls.length]).toEqual([0, 0, 0]);
      expectAllReleased(h2);
    });
  }

  test("source_settled の後に止まる → 再起動の後は未発行の終端（払ったが署名は無い）。再 settle しない", async () => {
    const issueEntered: string[] = [];
    const h = await start({ hooksForTest: { ...stopAt("purchase_after_settle").hooksForTest, issueEntered: (paymentId) => issueEntered.push(paymentId) } });
    const o = await order(h);
    await expect(buy(h, o.presented)).rejects.toThrow("stopped");
    expect(eventsOf(h)).toEqual(SETTLED_ROWS);
    expect(issueEntered).toEqual([]);
    expectAllReleased(h);
    const h2 = await restart(h);
    expect(h2.store.byPaymentId(o.paymentId)).toMatchObject({ status: "paid_undelivered", terminalReason: "interrupted_at_restart" });
    const again = await buy(h2, o.presented);
    expect(again.kind).toBe("paid_no_credential");
    expect(viewOf(again)).toMatchObject({ legs: { source: "settled", issuance: "none" }, source: { txRef: TX_REF } });
    expect([h2.x402.verifyCalls, h2.x402.settleCalls, h2.outbound.discoverCalls.length, h2.outbound.issueCalls]).toEqual([0, 0, 0, 0]);
    expect(h2.budget.purchases).toBe(1);
  });

  test("昇格した注文の値は、再起動の後も新しい注文にならない（控えからも読まない）", async () => {
    const { h } = await stopped("purchase_after_created");
    const h2 = await restart(h);
    expect(unpaidOrderOf(h2, ALICE, ORDER_A)).toBeUndefined();
    expect(h2.store.handoverByOrderDigest(DIGEST_A).kind).toBe("found");
    expect(h2.x402.offerRequests.length).toBe(0);
  });
});

describe("閉じた後・照合の前", () => {
  test("閉じた後は受け付けない", async () => {
    const h = await start();
    const o = await order(h);
    await h.core.close();
    expect(await buy(h, o.presented)).toEqual({ kind: "handover_unavailable", reason: "closed" });
    expect(h.journal.records.length).toBe(0);
  });

  test("保管の照合が済むまで購入を受け付けない", async () => {
    const h = await start();
    const o = await order(h);
    const h2 = await restart(h, { reconcileVault: false });
    expect(await buy(h2, o.presented)).toEqual({ kind: "handover_unavailable", reason: "not_reconciled" });
    expect(h2.journal.records.length).toBe(0);
    expect(h2.x402.checkSignatureCalls).toBe(0);
  });
});
