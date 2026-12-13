/**
 * 返金の行と store（`docs/refund-design.md` §6.1〜§6.3、タスク T-6b）。
 * 判定の中身は `refund-eligibility.test.ts`。ここは、store が行の事実から判定の入力を組み立てること、行の遷移、再生、保留の集合を確かめる。
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { Budget } from "../../src/core/budget.js";
import { openJournal, type Journal } from "../../src/core/journal.js";
import { IntentStore, RefundHoldError, type RefundEnv } from "../../src/core/store.js";

const NET = "eip155:84532";
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const PAY_TO = `0x${"11".repeat(20)}`;
const PAYER = `0x${"Cd".repeat(20)}`;
const SIGNER = `0x${"ee".repeat(20)}`;
const TX = `0x${"ab".repeat(32)}`;
const TX2 = `0x${"cd".repeat(32)}`;
const KEY = `${NET}|${TX}`;
const NONCE = `0x${"01".repeat(32)}`;
const BLOCK = { number: "123", hash: `0x${"be".repeat(32)}` };
const REFUND_TX = `0x${"9a".repeat(32)}`;
const CANNOT = { notSettled: "no transfer in blocks 100-200", cannotSettleLater: "account nonce 7 consumed by a self-transfer", block: BLOCK };

let dir: string;
let ids = 0;
const opened: Journal[] = [];
const env = (patch: Partial<RefundEnv> = {}): RefundEnv => ({ policy: "manual", sourceRailOf: () => "x402", recipients: [], nextRefundId: () => `00000000-0000-4000-8000-${String((ids += 1)).padStart(12, "0")}`, ...patch });

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "refund-store-"));
  ids = 0;
});
afterEach(async () => {
  for (const journal of opened.splice(0)) await journal.close().catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});
async function load(): Promise<{ store: IntentStore; journal: Journal }> {
  const journal = await openJournal({ journalPath: path.join(dir, "journal.ndjson") });
  opened.push(journal);
  return { store: await IntentStore.load(journal), journal };
}
async function reload(): Promise<{ store: IntentStore; journal: Journal }> {
  for (const journal of opened.splice(0)) await journal.close();
  return load();
}
const created = (n: number, patch: Record<string, unknown> = {}) => ({
  quoteId: `0xq-${n}`,
  routeId: "r",
  principalId: "alice",
  requestId: `req-${n}`,
  source: { amount: "1500", asset: ASSET, network: NET, offer: { scheme: "exact", network: NET, asset: ASSET, amount: "1500", payTo: PAY_TO, maxTimeoutSeconds: 60, extra: {} } },
  destination: { quoted: "900", asset: ASSET, network: NET, selectedOffer: { scheme: "exact", network: NET, asset: ASSET, amount: "900", payTo: SIGNER } },
  createdAtMs: 1,
  approvalExpiresAtMs: 2,
  ...patch,
});
/** 受信は確定、送信に進まずに終わった購入（返せる形）。 */
async function settledUndelivered(store: IntentStore, n: number, tx = TX, payer: string | undefined = PAYER): Promise<string> {
  const id = `pay-${n}`;
  await store.append(id, "created", created(n));
  await store.append(id, "source_pending", {});
  await store.append(id, "source_settled", { txRef: tx, rv: 1, ...(payer === undefined ? {} : { payer }) });
  await store.append(id, "paid_undelivered", { outcome: "not_sent", reason: "destination_quote_changed" });
  return id;
}
const evidence = (patch: Record<string, unknown> = {}) => ({ inbound: { block: BLOCK, amount: "1500", payTo: PAY_TO }, ...patch });
const plan = (patch: Record<string, unknown> = {}) => ({ inboundKey: KEY, paymentId: "pay-1", to: PAYER, amount: "1500", asset: ASSET, network: NET, reason: "not_sent", evidence: evidence(), ...patch });

describe("planRefund", () => {
  test("条件を満たす購入に予定を 1 行。値は判定が返したもの。状態は変えない。保留に入る", async () => {
    const { store, journal } = await load();
    await settledUndelivered(store, 1);
    expect(store.refundHeld(KEY)).toBe(false);
    const result = await store.planRefund(plan(), env());
    expect(result).toMatchObject({ ok: true, refund: { refundId: "00000000-0000-4000-8000-000000000001", paymentId: "pay-1", inboundKey: KEY, to: PAYER, amount: "1500", state: "planned" } });
    const row = journal.records.at(-1)!;
    expect([row.paymentId, row.event]).toEqual(["pay-1", "refund_planned"]);
    expect(row.patch).toEqual({ refundId: "00000000-0000-4000-8000-000000000001", inboundKey: KEY, to: PAYER, amount: "1500", asset: ASSET, network: NET, reason: "not_sent", evidence: evidence() });
    expect(store.byPaymentId("pay-1")?.status).toBe("paid_undelivered");
    expect(store.refundHeld(KEY)).toBe(true);
    expect(store.refundHeld(undefined)).toBe(false);
  });

  test("同じ支払いに 2 つ目の予定は書けない（並行に頼んでも 1 つ）。取り消した後は書ける", async () => {
    const { store, journal } = await load();
    await settledUndelivered(store, 1);
    const [a, b] = await Promise.all([store.planRefund(plan(), env()), store.planRefund(plan(), env())]);
    expect([a.ok, b.ok]).toEqual([true, false]);
    expect(b).toEqual({ ok: false, code: "already_planned_or_sent" });
    expect(journal.records.filter((r) => r.event === "refund_planned")).toHaveLength(1);
    if (!a.ok) throw new Error("unreachable");
    expect(await store.cancelRefund(a.refund.refundId)).toMatchObject({ ok: true, refund: { state: "cancelled", cancelled: { why: "unsigned" } } });
    expect(store.refundHeld(KEY)).toBe(false);
    expect((await store.planRefund(plan(), env())).ok).toBe(true);
  });

  test("同じ支払いを参照する購入は、全員が判定に入る（兄弟が届けていれば拒否。兄弟が進行中なら拒否）", async () => {
    const { store } = await load();
    await settledUndelivered(store, 1);
    await store.append("pay-2", "created", created(2));
    await store.append("pay-2", "source_pending", {});
    await store.append("pay-2", "source_settled", { txRef: TX.toUpperCase().replace("0X", "0x"), rv: 1, payer: PAYER });
    expect(await store.planRefund(plan(), env())).toEqual({ ok: false, code: "sibling_not_terminal" });
    await store.append("pay-2", "destination_pending", { attempt: 1 });
    await store.append("pay-2", "delivered", { outcome: "paid", txRef: "dst", result: { body: {}, contentType: "application/json" } });
    expect(await store.planRefund(plan(), env())).toEqual({ ok: false, code: "delivered" });
  });

  test("行の事実が判定に届く: 版の印・署名の行・送信の種類・受信のレール", async () => {
    const { store } = await load();
    // 版の印の無い購入。
    await store.append("pay-1", "created", created(1));
    await store.append("pay-1", "source_pending", {});
    await store.append("pay-1", "source_settled", { txRef: TX, payer: PAYER });
    await store.append("pay-1", "paid_undelivered", { outcome: "not_sent", reason: "x" });
    expect(await store.planRefund(plan(), env())).toEqual({ ok: false, code: "legacy_unconfirmed" });
    // 署名の行のある購入（x402・EVM）。
    const tx2Key = `${NET}|${TX2}`;
    await store.append("pay-2", "created", created(2));
    await store.append("pay-2", "source_pending", {});
    await store.append("pay-2", "source_settled", { txRef: TX2, rv: 1, payer: PAYER });
    await store.append("pay-2", "destination_pending", { attempt: 1 });
    expect(await store.recordDestinationAuthorization("pay-2", { network: NET, asset: ASSET, from: SIGNER, nonce: NONCE, validBefore: "1800000300" }, 1)).toBe("recorded");
    await store.append("pay-2", "unknown", { outcome: "unknown", reason: "destination_pay_unknown" });
    const second = plan({ inboundKey: tx2Key, paymentId: "pay-2" });
    expect(await store.planRefund(second, env())).toEqual({ ok: false, code: "authorization_unconfirmed" });
    // 受信のレールが範囲外・引けない。
    expect(await store.planRefund(second, env({ sourceRailOf: () => "subetha-exact" }))).toEqual({ ok: false, code: "out_of_scope" });
    expect(await store.planRefund(second, env({ sourceRailOf: () => undefined }))).toEqual({ ok: false, code: "out_of_scope" });
    expect(await store.planRefund(second, env({ sourceRailOf: () => { throw new Error("config"); } }))).toEqual({ ok: false, code: "out_of_scope" });
    const confirmed = { ...second, evidence: evidence({ unused: [{ network: NET, asset: ASSET, from: SIGNER, nonce: NONCE, result: "unused_after_expiry", block: { ...BLOCK, time: "1800000300" } }] }) };
    expect((await store.planRefund(confirmed, env())).ok).toBe(true);
  });

  test("同じ署名者・同じ nonce でも、token やチェーンが違う署名は別々に残る（再起動の後も）。両方の確認が要る", async () => {
    let { store } = await load();
    const OTHER_TOKEN = `0x${"77".repeat(20)}`;
    await store.append("pay-1", "created", created(1));
    await store.append("pay-1", "source_pending", {});
    await store.append("pay-1", "source_settled", { txRef: TX, rv: 1, payer: PAYER });
    await store.append("pay-1", "destination_pending", { attempt: 1 });
    const sent = { network: NET, asset: ASSET, from: SIGNER, nonce: NONCE, validBefore: "1800000300" };
    expect(await store.recordDestinationAuthorization("pay-1", sent, 1)).toBe("recorded");
    expect(await store.recordDestinationAuthorization("pay-1", { ...sent, asset: OTHER_TOKEN }, 1)).toBe("recorded");
    expect(await store.recordDestinationAuthorization("pay-1", { ...sent, network: "eip155:1" }, 1)).toBe("recorded");
    // 全く同じ署名の 2 行目は 1 つにまとまる（大文字小文字の違いも）。
    expect(await store.recordDestinationAuthorization("pay-1", { ...sent, from: SIGNER.toUpperCase().replace("0X", "0x") }, 1)).toBe("recorded");
    await store.append("pay-1", "unknown", { outcome: "unknown", reason: "destination_pay_unknown" });
    ({ store } = await reload());
    expect(store.factsOf("pay-1").authorizations).toHaveLength(3);
    const confirm = (patch: Record<string, unknown>) => ({ network: NET, asset: ASSET, from: SIGNER, nonce: NONCE, result: "cancelled_without_transfer", block: BLOCK, ...patch });
    expect(await store.planRefund(plan({ evidence: evidence({ unused: [confirm({})] }) }), env())).toEqual({ ok: false, code: "authorization_unconfirmed" });
    expect(await store.planRefund(plan({ evidence: evidence({ unused: [confirm({}), confirm({ asset: OTHER_TOKEN })] }) }), env())).toEqual({ ok: false, code: "authorization_unconfirmed" });
    expect((await store.planRefund(plan({ evidence: evidence({ unused: [confirm({}), confirm({ asset: OTHER_TOKEN }), confirm({ network: "eip155:1" })] }) }), env())).ok).toBe(true);
  });

  test("Solana・MPP の送信に進んだ購入は、署名の行が無くても確認が要る", async () => {
    const { store } = await load();
    const mpp = created(1, { destination: { quoted: "900", asset: ASSET, network: "eip155:42431", selectedOffer: { scheme: "tempo/charge", network: "eip155:42431", asset: ASSET, amount: "900", payTo: SIGNER } } });
    await store.append("pay-1", "created", mpp);
    await store.append("pay-1", "source_pending", {});
    await store.append("pay-1", "source_settled", { txRef: TX, rv: 1, payer: PAYER });
    await store.append("pay-1", "destination_pending", { attempt: 1 });
    await store.append("pay-1", "unknown", { outcome: "unknown", reason: "destination_pay_unknown" });
    expect(await store.planRefund(plan(), env())).toEqual({ ok: false, code: "outbound_unconfirmed" });
    expect((await store.planRefund(plan({ evidence: evidence({ outbound: [{ paymentId: "pay-1", basis: "outbound key history: no transfer" }] }) }), env())).ok).toBe(true);
  });

  test("同じ受取先に進行中の購入がある間・プロセスの中で実行中の購入がある間は書けない", async () => {
    const { store } = await load();
    await settledUndelivered(store, 1);
    await store.append("pay-2", "created", created(2));
    expect((await store.planRefund(plan(), env())).ok).toBe(true);
    const first = store.refunds[0]!;
    await store.cancelRefund(first.refundId);
    await store.append("pay-2", "source_pending", {});
    expect(await store.planRefund(plan(), env())).toEqual({ ok: false, code: "recipient_busy" });
    await store.append("pay-2", "source_failed", { reason: "source_rejected" });
    const done = store.beginPurchase();
    expect(await store.planRefund(plan(), env())).toEqual({ ok: false, code: "purchases_active" });
    done();
    expect((await store.planRefund(plan(), env())).ok).toBe(true);
  });

  test("再生で読めない行は書かない: id の形が違う・id が重なる予定は、1 バイトも書かずに断る", async () => {
    const { store, journal } = await load();
    await settledUndelivered(store, 1);
    await settledUndelivered(store, 2, TX2);
    const rows = (): number => journal.records.length;
    const before = rows();
    expect(await store.planRefund(plan(), env({ nextRefundId: () => "not-a-uuid" }))).toEqual({ ok: false, code: "unavailable" });
    expect(rows()).toBe(before);
    const fixed = env({ nextRefundId: () => "00000000-0000-4000-8000-00000000abcd" });
    const first = await store.planRefund(plan(), fixed);
    expect(first.ok).toBe(true);
    // 別の支払いに同じ id。取り消した後に同じ id。どちらも書かない。
    const other = plan({ inboundKey: `${NET}|${TX2}`, paymentId: "pay-2" });
    expect(await store.planRefund(other, fixed)).toEqual({ ok: false, code: "unavailable" });
    await store.cancelRefund("00000000-0000-4000-8000-00000000abcd");
    expect(await store.planRefund(plan(), fixed)).toEqual({ ok: false, code: "unavailable" });
    expect(rows()).toBe(before + 2);
    // 書いた journal は読み直せる。
    const again = await reload();
    expect(again.store.refunds).toHaveLength(1);
  });

  test("方針が manual でなければ書けない。形の違う依頼は書けない", async () => {
    const { store, journal } = await load();
    await settledUndelivered(store, 1);
    expect(await store.planRefund(plan(), env({ policy: "none" }))).toEqual({ ok: false, code: "policy_off" });
    expect(await store.planRefund(plan({ inboundKey: 5 }), env())).toEqual({ ok: false, code: "malformed" });
    expect(await store.planRefund(plan({ amount: "1000" }), env())).toEqual({ ok: false, code: "amount_mismatch" });
    expect(journal.records.filter((r) => r.event.startsWith("refund_"))).toEqual([]);
  });

  test("§6.2b: 購入の無い支払いは、申告の行か manualClaim、受取先は設定か journal の受取先", async () => {
    const { store, journal } = await load();
    const seen = { block: BLOCK, amount: "1500", payTo: PAY_TO, tx: TX, asset: ASSET, from: PAYER };
    const claimPlan = { inboundKey: KEY, to: PAYER, amount: "1500", asset: ASSET, network: NET, reason: "claim", evidence: { inbound: seen } };
    expect(await store.planRefund(claimPlan, env({ recipients: [{ network: NET, asset: ASSET, payTo: PAY_TO }] }))).toEqual({ ok: false, code: "claim_not_recorded" });
    expect(await store.planRefund({ ...claimPlan, manualClaim: true }, env())).toEqual({ ok: false, code: "claim_unknown_recipient" });
    expect(await store.recordInboundClaim({ network: NET, asset: ASSET, payTo: PAY_TO, tx: TX, reason: "verification_failed", rail: "mpp" })).toBe("recorded");
    expect(await store.planRefund(claimPlan, env())).toEqual({ ok: false, code: "claim_unknown_recipient" });
    // journal の `created` の行の受取先でも通る（設定から外した後）。
    await store.append("pay-9", "created", created(9));
    const result = await store.planRefund(claimPlan, env());
    expect(result).toMatchObject({ ok: true, refund: { paymentId: `claim:${KEY}` } });
    expect(journal.records.at(-1)!.paymentId).toBe(`claim:${KEY}`);
    // 予定のある支払いと同じ取引の購入が後から settle しても、保留は鍵で効く。
    expect(store.refundHeld(KEY)).toBe(true);
  });
});

describe("settle の取引の参照が正規の形でない購入（レビュー R-n）", () => {
  const seen = { block: BLOCK, amount: "1500", payTo: PAY_TO, tx: TX, asset: ASSET, from: PAYER };
  const claimPlan = { inboundKey: KEY, to: PAYER, amount: "1500", asset: ASSET, network: NET, reason: "claim", manualClaim: true, evidence: { inbound: seen } };
  const delivered = async (store: IntentStore, n: number, txRef: string): Promise<string> => {
    const id = `pay-${n}`;
    await store.append(id, "created", created(n));
    await store.append(id, "source_pending", {});
    await store.append(id, "source_settled", { txRef, rv: 1, payer: PAYER });
    await store.append(id, "destination_pending", { attempt: 1 });
    await store.append(id, "delivered", {});
    return id;
  };

  test("`0x` の無い hash で settle した購入も同じ鍵に入る: 届けた購入の支払いを、申告だけの形で返せない。保留も鍵で効く", async () => {
    const { store, journal } = await load();
    await delivered(store, 1, TX.replace("0x", ""));
    // 正規の hash で頼んでも、その購入が兄弟として見つかる（申告の経路に落ちない）。
    expect(await store.planRefund(claimPlan, env())).toEqual({ ok: false, code: "malformed" });
    expect(await store.planRefund(plan(), env())).toEqual({ ok: false, code: "delivered" });
    expect(journal.records.filter((r) => r.event.startsWith("refund_"))).toEqual([]);
    // 一覧でも、鍵のある 1 件として出る。
    expect(store.refundCandidates(env()).map((row) => row.inboundKey)).toEqual([KEY]);
    // 再生しても同じ。
    const again = await reload();
    expect(await again.store.planRefund(claimPlan, env())).toEqual({ ok: false, code: "malformed" });
  });

  test("鍵を作れない参照で settle した購入があれば、同じ受取先への申告だけの返金は書けない（別の受取先は書ける）", async () => {
    const { store, journal } = await load();
    await delivered(store, 1, "not-a-hash");
    expect(store.refundCandidates(env()).map((row) => row.inboundKey)).toEqual([undefined]);
    expect(await store.planRefund(claimPlan, env())).toEqual({ ok: false, code: "claim_ambiguous_settlement" });
    expect(journal.records.filter((r) => r.event.startsWith("refund_"))).toEqual([]);
    const again = await reload();
    expect(await again.store.planRefund(claimPlan, env())).toEqual({ ok: false, code: "claim_ambiguous_settlement" });
    // 受取先が違えば関係しない。
    const otherPayTo = `0x${"77".repeat(20)}`;
    const other = { ...claimPlan, evidence: { inbound: { ...seen, payTo: otherPayTo } } };
    expect((await again.store.planRefund(other, env({ recipients: [{ network: NET, asset: ASSET, payTo: otherPayTo }] }))).ok).toBe(true);
  });

  test("申告の予定が先にある: 後から settle した購入は、`0x` の無い hash でも鍵で保留に入り、鍵を作れない参照でも同じ受取先なら保留に入る（再起動の後も）", async () => {
    const { store } = await load();
    expect((await store.planRefund(claimPlan, env({ recipients: [{ network: NET, asset: ASSET, payTo: PAY_TO }] }))).ok).toBe(true);
    const settle = async (target: IntentStore, n: number, txRef: string, patch: Record<string, unknown> = {}): Promise<string> => {
      const id = `pay-${n}`;
      await target.append(id, "created", created(n, patch));
      await target.append(id, "source_pending", {});
      await target.append(id, "source_settled", { txRef, rv: 1, payer: PAYER });
      return id;
    };
    // 同じ取引を `0x` なしで返した settle: 鍵が同じなので保留。送信の開始の行は書けない。
    const prefixless = await settle(store, 1, TX.replace("0x", ""));
    expect(store.refundHeldPayment(prefixless)).toBe(true);
    await expect(store.append(prefixless, "destination_pending", { attempt: 1 })).rejects.toThrow();
    // 鍵を作れない参照: 同じ受取先に予定があるので保留。
    const garbage = await settle(store, 2, "not-a-hash");
    expect(store.refundHeldPayment(garbage)).toBe(true);
    await expect(store.append(garbage, "destination_pending", { attempt: 1 })).rejects.toThrow();
    // 別の受取先の、鍵を作れない購入は保留に入らない。鍵のある別の取引の購入も入らない。
    const otherPayTo = `0x${"77".repeat(20)}`;
    const elsewhere = await settle(store, 3, "also-not-a-hash", { source: { ...created(3).source, offer: { ...created(3).source.offer, payTo: otherPayTo } } });
    expect(store.refundHeldPayment(elsewhere)).toBe(false);
    const keyed = await settle(store, 4, TX2);
    expect(store.refundHeldPayment(keyed)).toBe(false);
    const again = await reload();
    expect([prefixless, garbage, elsewhere, keyed].map((id) => again.store.refundHeldPayment(id))).toEqual([true, true, false, false]);
    // 予定を取り消せば、受取先での保留も外れる。
    const refundId = again.store.refunds[0]!.refundId;
    expect((await again.store.cancelRefund(refundId)).ok).toBe(true);
    expect([prefixless, garbage].map((id) => again.store.refundHeldPayment(id))).toEqual([false, false]);
  });

  test("範囲外の受信（zUSDC・秘匿）の購入の受取先は、申告の「知っている受取先」に数えない", async () => {
    const { store } = await load();
    await store.append("pay-9", "created", created(9));
    expect(await store.planRefund(claimPlan, env({ sourceRailOf: () => "subetha-exact" }))).toEqual({ ok: false, code: "claim_unknown_recipient" });
    expect(await store.planRefund(claimPlan, env({ sourceRailOf: () => undefined }))).toEqual({ ok: false, code: "claim_unknown_recipient" });
    expect((await store.planRefund(claimPlan, env())).ok).toBe(true);
  });

  test("一覧: 同じ返金先を大文字・小文字の違う綴りで記録した兄弟は、返金先 1 つとして出る", async () => {
    const { store } = await load();
    await settledUndelivered(store, 1, TX, PAYER);
    await settledUndelivered(store, 2, TX, PAYER.toLowerCase());
    const [row] = store.refundCandidates(env());
    expect(row).toMatchObject({ inboundKey: KEY, paymentIds: ["pay-1", "pay-2"], class: "R", notes: ["inbound_confirmation_required"], payer: PAYER });
  });
});

describe("署名の記録: 同じ範囲で期限の違う記録", () => {
  test.each([["短い方が先", ["1800000100", "1800000200"]], ["長い方が先", ["1800000200", "1800000100"]]])("%s: 遅い方の期限を残す。その前の時刻の確認では予定を書けない", async (_name, order) => {
    const { store } = await load();
    await store.append("pay-1", "created", created(1));
    await store.append("pay-1", "source_pending", {});
    await store.append("pay-1", "source_settled", { txRef: TX, rv: 1, payer: PAYER });
    await store.append("pay-1", "destination_pending", { attempt: 1 });
    for (const validBefore of order) await store.append("pay-1", "destination_authorization", { network: NET, asset: ASSET, from: SIGNER, nonce: NONCE, validBefore, attempt: 1 });
    await store.append("pay-1", "dest_failed", { outcome: "rejected", reason: "destination_rejected" });
    expect(store.factsOf("pay-1").authorizations.map((fact) => fact.validBefore)).toEqual(["1800000200"]);
    const unused = (time: string) => [{ network: NET, asset: ASSET, from: SIGNER, nonce: NONCE, result: "unused_after_expiry", block: { ...BLOCK, time } }];
    expect(await store.planRefund(plan({ evidence: evidence({ unused: unused("1800000150") }) }), env())).toEqual({ ok: false, code: "authorization_unconfirmed" });
    expect((await store.planRefund(plan({ evidence: evidence({ unused: unused("1800000200") }) }), env())).ok).toBe(true);
    // 再起動しても同じ期限。
    const again = await reload();
    expect(again.store.factsOf("pay-1").authorizations.map((fact) => fact.validBefore)).toEqual(["1800000200"]);
  });
});

describe("保留（§6.3）: 送信の開始の行", () => {
  test("保留に入った受信の支払いの購入には `destination_pending` を書かない（1 バイトも）。予定を取り消せば書ける", async () => {
    const { store, journal } = await load();
    const seen = { block: BLOCK, amount: "1500", payTo: PAY_TO, tx: TX, asset: ASSET, from: PAYER };
    const planned = await store.planRefund({ inboundKey: KEY, to: PAYER, amount: "1500", asset: ASSET, network: NET, reason: "claim", manualClaim: true, evidence: { inbound: seen } }, env({ recipients: [{ network: NET, asset: ASSET, payTo: PAY_TO }] }));
    if (!planned.ok) throw new Error(planned.code);
    await store.append("pay-1", "created", created(1));
    await store.append("pay-1", "source_pending", {});
    await store.append("pay-1", "source_settled", { txRef: TX, rv: 1, payer: PAYER });
    const before = journal.records.length;
    await expect(store.append("pay-1", "destination_pending", { attempt: 1 })).rejects.toBeInstanceOf(RefundHoldError);
    expect(journal.records.length).toBe(before);
    expect(store.byPaymentId("pay-1")?.status).toBe("source_settled");
    // 別の支払いの購入は止めない。
    await store.append("pay-2", "created", created(2));
    await store.append("pay-2", "source_pending", {});
    await store.append("pay-2", "source_settled", { txRef: TX2, rv: 1, payer: PAYER });
    await store.append("pay-2", "destination_pending", { attempt: 1 });
    await store.cancelRefund(planned.refund.refundId);
    await store.append("pay-1", "destination_pending", { attempt: 1 });
    expect(store.byPaymentId("pay-1")?.status).toBe("destination_pending");
  });

  test("申告から書いた予定に、後から返金先の記録の無い購入が結び付いても署名できる（根拠は申告の `inbound.from`）。記録した返金先が別人なら署名できない。再起動の後も同じ", async () => {
    const seen = { block: BLOCK, amount: "1500", payTo: PAY_TO, tx: TX, asset: ASSET, from: PAYER };
    const claim = { inboundKey: KEY, to: PAYER, amount: "1500", asset: ASSET, network: NET, reason: "claim", manualClaim: true, evidence: { inbound: seen } };
    const recipients = env({ recipients: [{ network: NET, asset: ASSET, payTo: PAY_TO }] });
    // (1) 後から結び付いた購入に返金先の記録が無い。
    let { store } = await load();
    const planned = await store.planRefund(claim, recipients);
    if (!planned.ok) throw new Error(planned.code);
    await store.append("pay-1", "created", created(1));
    await store.append("pay-1", "source_pending", {});
    await store.append("pay-1", "source_settled", { txRef: TX, rv: 2 });
    ({ store } = await reload());
    expect(store.paymentsOfInbound(KEY)).toEqual(["pay-1"]);
    expect(await store.markRefundSigned(planned.refund.refundId)).toMatchObject({ ok: true, refund: { state: "signed" } });
    // (2) 別の支払い: 後から結び付いた購入が、別人を返金先に記録している → 記録が優先で、署名できない。
    const KEY2 = `${NET}|${TX2}`;
    const second = await store.planRefund({ ...claim, inboundKey: KEY2, evidence: { inbound: { ...seen, tx: TX2 } } }, recipients);
    if (!second.ok) throw new Error(second.code);
    await store.append("pay-2", "created", created(2));
    await store.append("pay-2", "source_pending", {});
    await store.append("pay-2", "source_settled", { txRef: TX2, rv: 2, payer: SIGNER });
    ({ store } = await reload());
    expect(await store.markRefundSigned(second.refund.refundId)).toEqual({ ok: false, code: "payer_unverified" });
    expect(store.refundHeld(KEY2)).toBe(true);
  });
});

describe("行の遷移", () => {
  async function planned(): Promise<{ store: IntentStore; journal: Journal; refundId: string }> {
    const { store, journal } = await load();
    await settledUndelivered(store, 1);
    const result = await store.planRefund(plan(), env());
    if (!result.ok) throw new Error(result.code);
    return { store, journal, refundId: result.refund.refundId };
  }

  test("planned → signed → sent。sent は取引の参照を正規化して持つ。sent の後は保留のまま", async () => {
    const { store, journal, refundId } = await planned();
    expect(await store.recordRefundSent(refundId, REFUND_TX)).toEqual({ ok: false, code: "wrong_state" });
    expect(await store.markRefundSigned(refundId)).toMatchObject({ ok: true, refund: { state: "signed" } });
    expect(await store.markRefundSigned(refundId)).toEqual({ ok: false, code: "wrong_state" });
    expect(await store.recordRefundSent(refundId, "0x12")).toEqual({ ok: false, code: "wrong_state" });
    expect(await store.recordRefundSent(refundId, REFUND_TX.toUpperCase().replace("0X", "0x"))).toMatchObject({ ok: true, refund: { state: "sent", txRef: REFUND_TX } });
    expect(journal.records.filter((r) => r.event.startsWith("refund_")).map((r) => r.event)).toEqual(["refund_planned", "refund_signed", "refund_sent"]);
    expect(store.refundHeld(KEY)).toBe(true);
    // 送金済みはやめられない。2 つ目の予定も書けない。
    expect(await store.cancelRefund(refundId, CANNOT)).toEqual({ ok: false, code: "wrong_state" });
    expect(await store.planRefund(plan(), env())).toEqual({ ok: false, code: "already_planned_or_sent" });
    expect(await store.markRefundSigned("00000000-0000-4000-8000-999999999999")).toEqual({ ok: false, code: "not_found" });
  });

  test("やめる道は 2 つ: 署名の前は根拠なし。署名の後は、成立しておらず今後も成立しえないことの両方の根拠", async () => {
    const { store, journal, refundId } = await planned();
    // 署名の前に根拠を付けた依頼は形が違う（どちらの道かを曖昧にしない）。
    expect(await store.cancelRefund(refundId, CANNOT)).toEqual({ ok: false, code: "wrong_state" });
    await store.markRefundSigned(refundId);
    expect(await store.cancelRefund(refundId)).toEqual({ ok: false, code: "wrong_state" });
    for (const bad of [{}, { notSettled: "x", block: BLOCK }, { cannotSettleLater: "x", block: BLOCK }, { notSettled: "x", cannotSettleLater: "y" }, { ...CANNOT, extra: 1 }, { ...CANNOT, notSettled: " " }]) {
      expect(await store.cancelRefund(refundId, bad), JSON.stringify(bad)).toEqual({ ok: false, code: "wrong_state" });
    }
    expect(store.refundHeld(KEY)).toBe(true);
    expect(await store.cancelRefund(refundId, CANNOT)).toMatchObject({ ok: true, refund: { state: "cancelled", cancelled: { why: "cannot_settle", evidence: CANNOT } } });
    expect(journal.records.at(-1)!.patch).toEqual({ refundId, why: "cannot_settle", evidence: CANNOT });
    expect(store.refundHeld(KEY)).toBe(false);
    expect(await store.cancelRefund(refundId)).toEqual({ ok: false, code: "wrong_state" });
  });
});

describe("持ち主を確かめない版（rv: 1）が書いた Solana の返金先と、その予定（レビュー R-o）", () => {
  const SOL = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
  const SOL_MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
  const SOL_SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
  const SOL_PAY_TO = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
  const SOL_PAYER = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
  const SOL_KEY = `${SOL}|${SOL_SIG}`;
  const solPlan = (evidencePatch: Record<string, unknown> = {}) => ({ inboundKey: SOL_KEY, paymentId: "pay-1", to: SOL_PAYER, amount: "1500", asset: SOL_MINT, network: SOL, reason: "not_sent", evidence: { inbound: { block: BLOCK, amount: "1500", payTo: SOL_PAY_TO }, ...evidencePatch } });

  /** 今の版（rv: 2）で購入と予定を書き、journal の `source_settled` の印だけを古い版（rv: 1）に書き換えて読み直す（古い版が書いた journal の形）。 */
  async function legacyJournal(options: { signBefore?: boolean } = {}): Promise<{ store: IntentStore; journal: Journal; refundId: string }> {
    const first = await load();
    await first.store.append("pay-1", "created", created(1, { source: { amount: "1500", asset: SOL_MINT, network: SOL, offer: { payTo: SOL_PAY_TO } } }));
    await first.store.append("pay-1", "source_pending", {});
    await first.store.append("pay-1", "source_settled", { txRef: SOL_SIG, rv: 2, payer: SOL_PAYER });
    await first.store.append("pay-1", "paid_undelivered", { outcome: "not_sent", reason: "destination_quote_changed" });
    const result = await first.store.planRefund(solPlan(), env());
    if (!result.ok) throw new Error(result.code);
    if (options.signBefore === true) expect((await first.store.markRefundSigned(result.refund.refundId)).ok).toBe(true);
    for (const journal of opened.splice(0)) await journal.close();
    const file = path.join(dir, "journal.ndjson");
    const text = await readFile(file, "utf8");
    expect(text.split('"rv":2').length).toBe(2);
    await writeFile(file, text.replace('"rv":2', '"rv":1'));
    return { ...(await load()), refundId: result.refund.refundId };
  }

  test("再生で返金先は読まない。残っている予定には署名できない（保留は残る）。取り消して、運用者の根拠つきで書き直せば進む", async () => {
    const { store, journal, refundId } = await legacyJournal();
    expect(store.byPaymentId("pay-1")?.source.payer).toBeUndefined();
    expect(store.factsOf("pay-1")).toMatchObject({ rv: true, inboundKey: SOL_KEY });
    expect(store.refunds.map((refund) => [refund.refundId, refund.state, refund.to])).toEqual([[refundId, "planned", SOL_PAYER]]);
    expect(store.refundHeld(SOL_KEY)).toBe(true);
    // 宛先は委任の署名者かもしれない: 署名の印は書けない。行は増えない。
    expect(await store.markRefundSigned(refundId)).toEqual({ ok: false, code: "payer_unverified" });
    expect(journal.records.filter((r) => r.event === "refund_signed")).toEqual([]);
    expect(store.refundHeld(SOL_KEY)).toBe(true);
    // 取り消す。記録の返金先が無いので、根拠なしの予定は通らない。根拠つきなら通り、署名まで進む。
    expect(await store.cancelRefund(refundId)).toMatchObject({ ok: true, refund: { state: "cancelled" } });
    expect(await store.planRefund(solPlan(), env())).toEqual({ ok: false, code: "payer_mismatch" });
    const again = await store.planRefund(solPlan({ payer: { from: SOL_PAYER, basis: "token account owner at the settlement slot, read from an archive node" } }), env());
    if (!again.ok) throw new Error(again.code);
    expect(await store.markRefundSigned(again.refund.refundId)).toMatchObject({ ok: true, refund: { state: "signed" } });
  });

  test("既に署名済みの記録はそのまま残る（送金の記録・取り消しの道は変わらない）", async () => {
    const { store, refundId } = await legacyJournal({ signBefore: true });
    expect(store.refunds.map((refund) => refund.state)).toEqual(["signed"]);
    expect(await store.recordRefundSent(refundId, SOL_SIG.replace(/^5/, "4"))).toMatchObject({ ok: true, refund: { state: "sent" } });
  });

  test("EVM の予定は版に依らない: rv: 1 の購入の予定に署名できる", async () => {
    const { store } = await load();
    await settledUndelivered(store, 1);
    const result = await store.planRefund(plan(), env());
    if (!result.ok) throw new Error(result.code);
    expect(await store.markRefundSigned(result.refund.refundId)).toMatchObject({ ok: true, refund: { state: "signed" } });
  });
});

describe("再生", () => {
  test("再起動で、返金の記録・保留・索引が同じに戻る。返金の行は予算の数字を変えない", async () => {
    let { store, journal } = await load();
    await settledUndelivered(store, 1);
    await settledUndelivered(store, 2, TX2);
    const budgetConfig = { maxPurchases: 10, buckets: [{ network: NET, asset: ASSET, maxTotal: "100000", maxPerPurchase: "5000" }] };
    const budgetOf = (j: Journal): string => {
      const budget = Budget.load(budgetConfig, j, async () => undefined);
      return JSON.stringify([budget.purchases, budget.spentOf(NET, ASSET), budget.blocked]);
    };
    const before = budgetOf(journal);
    const first = await store.planRefund(plan(), env());
    const second = await store.planRefund(plan({ inboundKey: `${NET}|${TX2}`, paymentId: "pay-2" }), env());
    if (!first.ok || !second.ok) throw new Error("plan");
    await store.markRefundSigned(first.refund.refundId);
    await store.recordRefundSent(first.refund.refundId, REFUND_TX);
    await store.cancelRefund(second.refund.refundId);
    const snapshot = JSON.stringify(store.refunds);
    ({ store, journal } = await reload());
    expect(JSON.stringify(store.refunds)).toBe(snapshot);
    expect([store.refundHeld(KEY), store.refundHeld(`${NET}|${TX2}`)]).toEqual([true, false]);
    expect(budgetOf(journal)).toBe(before);
    expect(await store.planRefund(plan(), env())).toEqual({ ok: false, code: "already_planned_or_sent" });
  });

  test("壊れた・状態の合わない返金の行は起動を止める", async () => {
    const { store } = await load();
    await settledUndelivered(store, 1);
    const result = await store.planRefund(plan(), env());
    if (!result.ok) throw new Error(result.code);
    const refundId = result.refund.refundId;
    await store.markRefundSigned(refundId);
    for (const journal of opened.splice(0)) await journal.close();
    const file = path.join(dir, "journal.ndjson");
    const good = await readFile(file, "utf8");
    const plannedPatch = JSON.parse(good.split("\n").find((line) => line.includes('"refund_planned"'))!).patch as Record<string, unknown>;

    const cases: [string, { paymentId: string; event: string; patch: Record<string, unknown> }][] = [
      ["refund_signed", { paymentId: "pay-1", event: "refund_signed", patch: { refundId } }],
      // 別の購入の名前で書かれた続きの行。
      ["refund_sent", { paymentId: "pay-other", event: "refund_sent", patch: { refundId, txRef: REFUND_TX } }],
      ["refund_cancelled", { paymentId: "pay-other", event: "refund_cancelled", patch: { refundId, why: "cannot_settle", evidence: CANNOT } }],
      ["refund_sent", { paymentId: "pay-1", event: "refund_sent", patch: { refundId, txRef: "0x12" } }],
      ["refund_sent", { paymentId: "pay-1", event: "refund_sent", patch: { refundId: "00000000-0000-4000-8000-999999999999", txRef: REFUND_TX } }],
      ["refund_cancelled", { paymentId: "pay-1", event: "refund_cancelled", patch: { refundId, why: "unsigned" } }],
      ["refund_cancelled", { paymentId: "pay-1", event: "refund_cancelled", patch: { refundId, why: "cannot_settle" } }],
      ["refund_planned", { paymentId: "pay-1", event: "refund_planned", patch: plannedPatch }],
      ["refund_planned", { paymentId: "pay-1", event: "refund_planned", patch: { ...plannedPatch, refundId: "00000000-0000-4000-8000-000000000777" } }],
      ["refund_planned", { paymentId: "pay-1", event: "refund_planned", patch: { ...plannedPatch, refundId: "00000000-0000-4000-8000-000000000778", inboundKey: `${NET}|${TX2}`, evidence: {} } }],
      ["refund_planned", { paymentId: "pay-1", event: "refund_planned", patch: { refundId: "x" } }],
    ];
    for (const [event, entry] of cases) {
      await writeFile(file, good);
      const journal = await openJournal({ journalPath: file });
      await journal.append(entry);
      await expect(IntentStore.load(journal), JSON.stringify(entry.patch).slice(0, 80)).rejects.toThrow(`journal: malformed ${event} row`);
      await journal.close();
    }
    // 元の journal は起動できる。
    await writeFile(file, good);
    const { store: again } = await load();
    expect(again.refunds).toHaveLength(1);
    expect(again.refunds[0]!.state).toBe("signed");
  });
});
