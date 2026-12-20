// P-T14b の b5（レビュー 1 回目の後）: 証拠の読み手（journal・買い手の答え・上流の答え・印）と、記録の書き方。相手は loopback と一時のファイルだけ。
import http from "node:http";
import type { AddressInfo } from "node:net";
import { closeSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { REFUND_EVENTS } from "../../src/core/refund-eligibility.js";
import { buyerMarkerOf, deliveryOf, oneShotBuyerSigner, payOnce } from "../live/buyer.js";
import { facilitatorEvidenceOf, ledgerConsistencyOf, ledgerHistoryOf, neverAdmittedOf, purchaseRecordProblemOf, routerEvidenceOf, type LedgerHistory, type PurchaseRecord } from "../live/driver.js";
import { writeFileAtomic, writeFully, type DurableOps } from "../live/durable-write.js";
import { LINK_NAMES, PRESENTED_NOTE, UNREADABLE, type Authorization } from "../live/reconcile.js";
import { readRetirementMarker, retirementFileOf, retirementSignalOf, UNREADABLE_RETIREMENT, writeRetirementMarker } from "../live/retirement.js";
import type { LiveScope } from "../live/scope.js";
import { blockHashOf, boundPatch, happyTo, inclusionOf, pid, r, recordsOf, replay } from "./mainnet-signing-helpers.js";

const USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const BUYER = `0x${"b1".repeat(20)}`;
const RECIPIENT = `0x${"c2".repeat(20)}`;
const ROUTER = `0x${"d3".repeat(20)}`;
const GAS = `0x${"e4".repeat(20)}`;
const PAY_TO = `0x${"f5".repeat(20)}`;
const SOURCE = `0x${"aa".repeat(32)}`;
const BLOCK = `0x${"cc".repeat(32)}`;
const PAYMENT_ID = "0b0e7a52-6c1f-4d7e-9a53-1f2e3d4c5b6a";
/** 秘密に見える長い文字列（答えが、欄に入れて返してくる値）。 */
const SECRET = `sk_live_${"Zx9".repeat(40)}`;
const signed: Authorization = { from: BUYER, to: RECIPIENT, value: "13000", validAfter: "0", validBefore: "2000", nonce: `0x${"11".repeat(32)}` };
const issuedAuth: Authorization = { from: ROUTER, to: PAY_TO, value: "10000", validAfter: "0", validBefore: "2060", nonce: `0x${"22".repeat(32)}` };

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function tmp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "b5-evidence-"));
  dirs.push(dir);
  return dir;
}
const lines = (rows: readonly unknown[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

function routerRows(patch: { settled?: Record<string, unknown>; witness?: Record<string, unknown>; paymentId?: string } = {}): Record<string, unknown>[] {
  const paymentId = patch.paymentId ?? PAYMENT_ID;
  return [
    // journal の頭の行（最初の 1 行だけ）。
    { journal_feature: { name: "inbound-evidence", v: 1 }, deploymentId: "0123456789abcdef0123456789abcdef", network: "eip155:84532" },
    { seq: 1, at: 1, paymentId, event: "source_credential_bound", patch: { ...signed } },
    { seq: 2, at: 2, paymentId, event: "source_settled", patch: { txRef: SOURCE, eventId: signed.nonce, payer: BUYER, evidence: { inclusion: { blockNumber: "100", blockHash: BLOCK } }, ...(patch.settled ?? {}) } },
    { seq: 3, at: 3, paymentId, event: "handover_authorization", patch: { ...issuedAuth } },
    { seq: 4, at: 4, paymentId, event: "handover_issued", patch: { headerSha256: "ab".repeat(32), expiresAtMs: 2_060_000 } },
    { seq: 5, at: 5, paymentId, event: "source_reconciled", patch: { outcome: "finalized", inclusion: { txRef: SOURCE, blockNumber: "100", blockHash: BLOCK }, ...(patch.witness ?? {}) } },
  ];
}
function facilitatorRows(patch: { intent?: Record<string, unknown>; settled?: Record<string, unknown> } = {}): Record<string, unknown>[] {
  return [
    { type: "gas_cap_init", capWei: "1" },
    { type: "submit_intent", key: "k-1", ...signed, txHash: SOURCE, txNonce: 4, gasLimit: "100000", gasReservedWei: "583247321026", ...(patch.intent ?? {}) },
    { type: "submitted", key: "k-1" },
    { type: "settled", key: "k-1", hash: SOURCE, blockNumber: "100", gasUsedWei: "400001000000", ...(patch.settled ?? {}) },
  ];
}

describe("Router の journal の読み方", () => {
  function file(text: string): string {
    const p = path.join(tmp(), "journal.ndjson");
    writeFileSync(p, text);
    return p;
  }

  test("そろった行: 注文（結びつけ・決済・発行・見届け）と、配備の停止が無いこと", () => {
    const out = routerEvidenceOf(file(lines(routerRows())), signed);
    expect(out.halted).toEqual({ s: "present", v: false });
    expect(out.order).toMatchObject({ s: "present", v: { orders: 1, bindings: 1, paymentId: PAYMENT_ID, bound: signed, settled: { txRef: SOURCE, eventId: signed.nonce, payer: BUYER, blockNumber: "100", blockHash: BLOCK }, authorizations: [issuedAuth], issued: [{ headerSha256: "ab".repeat(32), expiresAtMs: 2_060_000 }], witness: { outcome: "finalized", txRef: SOURCE, blockNumber: "100", blockHash: BLOCK } } });
  });

  // レビュー 3 回目の M1: 使われずに期限が切れた署名の見届けの行（`source_reconciled`・`unused_after_expiry`）。行は、手で考えた形ではなく、
  // **本番の reducer が受ける行**（本番の試験の助け `mainnet-signing-helpers.ts` の行を、本番の再生 `IntentStore.replayMarked` に通して確かめる。
  // 中身は、本番の `expiryReconciledPayloadOf` が作る 2 欄: `outcome` と `finalizedAnchor { number, hash }`。取り込みの欄は無い）。
  test("本番の形の見届けの行 `unused_after_expiry`（取り込みは無く、確定の anchor だけ）を読む", () => {
    const anchor = { number: "500", hash: blockHashOf("final") };
    const rows = [...happyTo(1, "source_credential_bound"), r(1, "source_reconciled", { outcome: "unused_after_expiry", finalizedAnchor: anchor })];
    // 本番の再生が、この行の列を受ける（決着は `unused_after_expiry`）。
    expect(replay(rows).markedOrderOf(pid(1))?.reconciled).toBe("unused_after_expiry");
    // 欄を 1 つ足した行・anchor の無い行は、本番の再生が拒む（= 上の形が、本番の形そのもの）。
    expect(() => replay([...rows.slice(0, -1), r(1, "source_reconciled", { outcome: "unused_after_expiry", finalizedAnchor: anchor, inclusion: inclusionOf(1, 0) })])).toThrow();
    expect(() => replay([...rows.slice(0, -1), r(1, "source_reconciled", { outcome: "unused_after_expiry" })])).toThrow();
    const bound = boundPatch(1) as Record<string, string>;
    const own: Authorization = { from: bound["from"]!, to: bound["to"]!, value: bound["value"]!, validAfter: bound["validAfter"]!, validBefore: bound["validBefore"]!, nonce: bound["nonce"]! };
    const journal = [{ journal_feature: { name: "inbound-evidence", v: 1 }, deploymentId: "0123456789abcdef0123456789abcdef", network: "eip155:8453" }, ...recordsOf(rows)];
    const out = routerEvidenceOf(file(lines(journal)), own);
    expect(out.halted).toEqual({ s: "present", v: false });
    expect(out.order).toMatchObject({ s: "present", v: { orders: 1, bindings: 1, bound: own, authorizations: [], issued: [], witness: { outcome: "unused_after_expiry", anchor } } });
    expect((out.order as { v: { settled?: unknown } }).v.settled).toBeUndefined();
    // 取り込みのある見届け（`finalized`）は、前と同じ（anchor があれば、それも読む）。
    const finalized = routerEvidenceOf(file(lines(routerRows({ witness: { finalizedAnchor: anchor } }))), signed);
    expect((finalized.order as { v: { witness: unknown } }).v.witness).toEqual({ outcome: "finalized", txRef: SOURCE, blockNumber: "100", blockHash: BLOCK, anchor });
    // anchor の形が違えば、決まった符号（値は残らない）。
    const bad = routerEvidenceOf(file(lines(routerRows({ witness: { finalizedAnchor: { number: "0x1f4", hash: SECRET } } }))), signed);
    expect((bad.order as { v: { witness: { anchor: unknown } } }).v.witness.anchor).toEqual({ number: "invalid_amount", hash: "invalid_hash" });
  });

  // レビュー 1 回目の should-fix 1: 切れた最後の行・形の違う行は「読めない」。「無い」にしない（停止の行が、切れた所にあるかもしれない）。
  test.each([
    ["最後の行が途中で切れている", (full: string) => `${full}{"seq":6,"at":6,"event":"deployment_hal`],
    ["最後の行に改行が無い（書いている途中）", (full: string) => `${full}${JSON.stringify({ seq: 6, at: 6, event: "deployment_halted", patch: {} })}`],
    ["途中の行が JSON でない", (full: string) => `not json\n${full}`],
    ["行が object でない", (full: string) => `${full}[1,2]\n`],
    ["`event` の無い行", (full: string) => `${full}${JSON.stringify({ seq: 6, at: 6 })}\n`],
    ["最後の行に改行が無い（行そのものは JSON として完全: 書いている途中かもしれない）", (full: string) => full.slice(0, -1)],
    ["頭の行（`journal_feature`）が、最初でない所にある", (full: string) => `${full}${JSON.stringify({ journal_feature: { name: "inbound-evidence", v: 1 } })}\n`],
    ["`seq` の無い停止の行", (full: string) => `${full}${JSON.stringify({ at: 6, event: "deployment_halted", patch: {} })}\n`],
    ["どの停止かを書いていない、停止を解く行", (full: string) => `${full}${JSON.stringify({ seq: 7, at: 7, event: "deployment_halt_released", patch: {} })}\n`],
    ["空の行が途中にある", (full: string) => `\n${full}`],
  ])("%s: 注文も停止も「読めない」", (_label, make) => {
    const out = routerEvidenceOf(file(make(lines(routerRows()))), signed);
    expect(out.order).toBe(UNREADABLE);
    expect(out.halted).toBe(UNREADABLE);
    // 署名の身元が無い時（購入に結びつかない読み方）も同じ。
    expect(routerEvidenceOf(file(make(lines(routerRows()))), undefined).halted).toBe(UNREADABLE);
  });

  // レビュー 2 回目の should-fix 4（b5 の期待の変更）: 空の journal は「読めない」。前は「停止は無い」と読んだ。
  test("ファイルが無い・空: どちらも「読めない」（停止が無いとは言わない）。頭の行だけの journal は「停止は無い」", () => {
    expect(routerEvidenceOf(path.join(tmp(), "none.ndjson"), signed).halted).toBe(UNREADABLE);
    expect(routerEvidenceOf(file(""), signed)).toEqual({ order: UNREADABLE, halted: UNREADABLE });
    expect(routerEvidenceOf(file(""), undefined)).toEqual({ order: UNREADABLE, halted: UNREADABLE });
    expect(routerEvidenceOf(file(lines(routerRows().slice(0, 1))), signed)).toEqual({ order: { s: "absent" }, halted: { s: "present", v: false } });
  });

  // レビュー 2 回目の should-fix 4: 核が受ける行いの名前だけを受ける。知らない名前の行があれば「読めない」（停止の行の綴り違いを「停止は無い」にしない）。
  test("知らない行いの名前の行があれば「読めない」。核の受ける名前（返金・受取先の登録・保管の期限・状態を終える行）は読める", () => {
    const known = [
      { seq: 6, at: 6, paymentId: "handover:recipient", event: "handover_recipient_registered", patch: {} },
      { seq: 7, at: 7, paymentId: PAYMENT_ID, event: "handover_credential_expired", patch: {} },
      { seq: 8, at: 8, paymentId: PAYMENT_ID, event: "unknown", patch: {} },
      { seq: 9, at: 9, paymentId: PAYMENT_ID, event: "source_failed", patch: {} },
      { seq: 10, at: 10, paymentId: PAYMENT_ID, event: "paid_undelivered", patch: {} },
      { seq: 11, at: 11, paymentId: PAYMENT_ID, event: "source_pending", patch: {} },
      ...[...REFUND_EVENTS].map((event, index) => ({ seq: 12 + index, at: 12, paymentId: PAYMENT_ID, event, patch: {} })),
    ];
    expect(routerEvidenceOf(file(lines([...routerRows(), ...known])), signed).halted).toEqual({ s: "present", v: false });
    for (const event of ["deployment_halt", "Deployment_Halted", "deployment_halted ", "deploymentHalted", "x", ""]) {
      const out = routerEvidenceOf(file(lines([...routerRows(), { seq: 6, at: 6, paymentId: "@deployment", event, patch: {} }])), signed);
      expect([event, out.order, out.halted]).toEqual([event, UNREADABLE, UNREADABLE]);
      // 配備の行の id を名乗らない行でも同じ（名前の検査だけで「読めない」になる。守りを外す確かめで、上の形だけでは落ちなかったので足した）。
      const plain = routerEvidenceOf(file(lines([...routerRows(), { seq: 6, at: 6, paymentId: PAYMENT_ID, event, patch: {} }])), signed);
      expect([event, plain.order, plain.halted]).toEqual([event, UNREADABLE, UNREADABLE]);
    }
  });

  test("配備の行は `@deployment` の行だけ。ほかの行が `@deployment` を名乗る・配備の行がほかの id を名乗る journal は「読めない」", () => {
    const halt = { seq: 6, at: 6, paymentId: "@deployment", event: "deployment_halted", patch: {} };
    expect(routerEvidenceOf(file(lines([...routerRows(), halt])), signed).halted).toEqual({ s: "present", v: true });
    expect(routerEvidenceOf(file(lines([...routerRows(), { ...halt, paymentId: PAYMENT_ID }])), signed).halted).toBe(UNREADABLE);
    expect(routerEvidenceOf(file(lines([...routerRows(), { seq: 6, at: 6, paymentId: "@deployment", event: "source_failed", patch: {} }])), signed).halted).toBe(UNREADABLE);
    expect(routerEvidenceOf(file(lines([...routerRows(), { seq: 6, at: 6, event: "deployment_halted", patch: {} }])), signed).halted).toBe(UNREADABLE);
  });

  test("停止の行は、その `seq` を名指して解いた行がある時だけ、解けている", () => {
    // レビュー 2 回目の後: 配備の行は、核と同じ行の id（`@deployment`）を持つ（前の試験の行には、id が無かった）。
    const halt = { seq: 6, at: 6, paymentId: "@deployment", event: "deployment_halted", patch: {} };
    expect(routerEvidenceOf(file(lines([...routerRows(), halt])), signed).halted).toEqual({ s: "present", v: true });
    expect(routerEvidenceOf(file(lines([...routerRows(), halt, { seq: 7, at: 7, paymentId: "@deployment", event: "deployment_halt_released", patch: { haltSeq: 5 } }])), signed).halted).toEqual({ s: "present", v: true });
    expect(routerEvidenceOf(file(lines([...routerRows(), halt, { seq: 7, at: 7, paymentId: "@deployment", event: "deployment_halt_released", patch: { haltSeq: 6 } }])), signed).halted).toEqual({ s: "present", v: false });
  });

  // レビュー 1 回目の M4: 1 つの支払いの id に、署名を結びつけた行が 2 つ。
  test("1 つの支払いの id に、結びつけの行が 2 つあれば、その数を返す（照らし合わせが食い違いにする）", () => {
    const other = { seq: 9, at: 9, paymentId: PAYMENT_ID, event: "source_credential_bound", patch: { ...signed, nonce: `0x${"12".repeat(32)}` } };
    const out = routerEvidenceOf(file(lines([...routerRows(), other])), signed);
    expect(out.order).toMatchObject({ s: "present", v: { orders: 1, bindings: 2 } });
  });

  // レビュー 1 回目の M6。
  test("欄に長い文字列が入っていても、証拠には残らない（欄ごとの決まった符号になる）", () => {
    const rows = routerRows({ settled: { txRef: SECRET, payer: SECRET, eventId: SECRET, evidence: { inclusion: { blockNumber: SECRET, blockHash: SECRET } } }, witness: { outcome: SECRET, inclusion: { txRef: SECRET, blockNumber: SECRET, blockHash: SECRET } } });
    rows[3]!["patch"] = { ...issuedAuth, to: SECRET, value: SECRET, validBefore: SECRET };
    rows[4]!["patch"] = { headerSha256: SECRET, expiresAtMs: SECRET };
    const out = routerEvidenceOf(file(lines(rows)), signed);
    expect(JSON.stringify(out)).not.toContain("sk_live");
    expect(out.order).toMatchObject({ s: "present", v: { settled: { txRef: "invalid_hash", eventId: "invalid_hash", payer: "invalid_address", blockNumber: "invalid_amount", blockHash: "invalid_hash" }, authorizations: [{ to: "invalid_address", value: "invalid_amount", validBefore: "invalid_amount" }], issued: [{ headerSha256: "invalid_digest", expiresAtMs: 0 }], witness: { outcome: "invalid_status", txRef: "invalid_hash", blockNumber: "invalid_amount", blockHash: "invalid_hash" } } });
    // 支払いの id の形が違う注文。
    const odd = routerEvidenceOf(file(lines(routerRows({ paymentId: SECRET }))), signed);
    expect(JSON.stringify(odd)).not.toContain("sk_live");
    expect(odd.order).toMatchObject({ s: "present", v: { paymentId: "invalid_payment_id" } });
  });
});

describe("facilitator の journal の読み方", () => {
  function file(text: string): string {
    const p = path.join(tmp(), "journal.ndjson");
    writeFileSync(p, text);
    return p;
  }

  test("そろった行: 送信の行（取引の hash・nonce・予約）と、決済の行（hash・block・費用）", () => {
    const out = facilitatorEvidenceOf(file(lines(facilitatorRows())), signed);
    expect(out.held).toEqual({ s: "present", v: false });
    expect(out.send).toEqual({ s: "present", v: { intents: [{ authorization: signed, txHash: SOURCE, txNonce: "4", reservedWei: "583247321026" }], settled: { hash: SOURCE, blockNumber: "100", costWei: "400001000000" }, aborted: false } });
  });

  // レビュー 2 回目の必須 3: 失敗した取引の費用の行（核の `reverted` の行）を読む。
  test("失敗した取引の費用の行: hash・実費（block の番号は、行にあれば）。決済の行は無い", () => {
    const rows = facilitatorRows();
    rows[3] = { type: "reverted", key: "k-1", hash: SOURCE, via: "receipt", gasUsedWei: "400001000000", executionWei: "400000000000", l1FeeWei: "1000000", blockNumber: "100" };
    expect(facilitatorEvidenceOf(file(lines(rows)), signed).send).toEqual({ s: "present", v: { intents: [{ authorization: signed, txHash: SOURCE, txNonce: "4", reservedWei: "583247321026" }], reverted: { hash: SOURCE, blockNumber: "100", costWei: "400001000000" }, aborted: false } });
    delete rows[3]!["blockNumber"];
    expect(facilitatorEvidenceOf(file(lines(rows)), signed).send).toMatchObject({ s: "present", v: { reverted: { hash: SOURCE, costWei: "400001000000" } } });
    rows[3] = { ...rows[3], hash: SECRET, gasUsedWei: SECRET };
    const odd = facilitatorEvidenceOf(file(lines(rows)), signed);
    expect(JSON.stringify(odd)).not.toContain("sk_live");
    expect(odd.send).toMatchObject({ s: "present", v: { reverted: { hash: "invalid_hash", costWei: "invalid_amount" } } });
  });

  // レビュー 2 回目の should-fix 4: 止める・退役の判断が頼る journal の構造を、全て確かめる。合わなければ「読めない」（「無い」にしない）。
  test("空の journal は「読めない」（保留が無いとは言わない）", () => {
    expect(facilitatorEvidenceOf(file(""), signed)).toEqual({ send: UNREADABLE, held: UNREADABLE });
    expect(facilitatorEvidenceOf(file(""), undefined)).toEqual({ send: UNREADABLE, held: UNREADABLE });
  });

  test("知らない種類の行があれば「読めない」。核の書く種類は、全て読める", () => {
    const known = [
      { type: "aborted_before_send", key: "k-9", reason: "x" },
      { type: "resolved_by_operator", key: "k-9", reason: "x" },
      { type: "gas_cap_raise", network: "eip155:84532", addWei: "5" },
    ];
    expect(facilitatorEvidenceOf(file(lines([...facilitatorRows(), ...known])), signed).held).toEqual({ s: "present", v: false });
    for (const type of ["gas_cap_raised", "GAS_CAP_RAISE", "hold", "", "settled "]) {
      const out = facilitatorEvidenceOf(file(lines([...facilitatorRows(), { type, key: "k-1" }])), signed);
      expect([type, out.send, out.held]).toEqual([type, UNREADABLE, UNREADABLE]);
    }
  });

  test("保留の行（`gas_cap_raise`）の形: 保留の行は 3 つの残高の欄が全てあり、足す額が 0。訂正の行は、範囲の欄が無く、0 でない額がある。違えば「読めない」", () => {
    const hold = { type: "gas_cap_raise", network: "eip155:84532", addWei: "0", observedBalanceWei: "10", expectedLowWei: "20", expectedHighWei: "30" };
    const fix = { type: "gas_cap_raise", network: "eip155:84532", addWei: "0", lossWei: "10" };
    const heldOf = (...rows: Record<string, unknown>[]) => facilitatorEvidenceOf(file(lines([...facilitatorRows(), ...rows])), signed).held;
    expect(heldOf(hold)).toEqual({ s: "present", v: true });
    expect(heldOf({ ...hold, unsentKey: "k-1" })).toEqual({ s: "present", v: true });
    // 範囲の端は、負のことがある（核は、符号つきの整数で書く）。
    expect(heldOf({ ...hold, expectedLowWei: "-5" })).toEqual({ s: "present", v: true });
    // 保留は解けない（核は、保留の後の上限の行を 1 つも受けない）: 保留の後に上限の行がある journal は「読めない」。
    expect(heldOf(hold, fix)).toBe(UNREADABLE);
    expect(heldOf(hold, hold)).toBe(UNREADABLE);
    // 保留の後の、ほかの種類の行は、保留のまま。
    expect(heldOf(hold, { type: "aborted_before_send", key: "k-9", reason: "x" })).toEqual({ s: "present", v: true });
    expect(heldOf(fix)).toEqual({ s: "present", v: false });
    expect(heldOf({ type: "gas_cap_raise", network: "eip155:84532", addWei: "0", addFundedWei: "7" })).toEqual({ s: "present", v: false });
    const { expectedLowWei: _low, ...noLow } = hold;
    const { expectedHighWei: _high, ...noHigh } = hold;
    const { observedBalanceWei: _observed, ...noObserved } = hold;
    const bad: Record<string, unknown>[] = [
      // 範囲の下の欄が無い保留の行（前は「保留でない」と読んだ: レビュー 2 回目の指摘）。
      noLow,
      noHigh,
      noObserved,
      { ...hold, expectedLowWei: 20 },
      { ...hold, expectedHighWei: "0x1e" },
      { ...hold, expectedLowWei: "-0" },
      { ...hold, observedBalanceWei: "-1" },
      { ...hold, addWei: "1" },
      { ...hold, lossWei: "1" },
      { ...hold, addFundedWei: "1" },
      // 額が全て 0 の訂正の行・額の欄の形が違う行・network の無い行。
      { type: "gas_cap_raise", network: "eip155:84532", addWei: "0" },
      { type: "gas_cap_raise", network: "eip155:84532" },
      { type: "gas_cap_raise", network: "eip155:84532", addWei: "-1" },
      { type: "gas_cap_raise", addWei: "5" },
    ];
    for (const [index, row] of bad.entries()) expect([index, heldOf(row)]).toEqual([index, UNREADABLE]);
  });

  test.each([
    ["最後の行が途中で切れている", (full: string) => `${full}{"type":"gas_cap_ra`],
    ["最後の行に改行が無い", (full: string) => `${full}${JSON.stringify({ type: "gas_cap_raise", expectedLowWei: "1" })}`],
    ["`type` の無い行", (full: string) => `${full}${JSON.stringify({ key: "k-1" })}\n`],
    ["行が object でない", (full: string) => `${full}"x"\n`],
  ])("%s: 送信も保留も「読めない」（保留の行が、切れた所にあるかもしれない）", (_label, make) => {
    const out = facilitatorEvidenceOf(file(make(lines(facilitatorRows()))), signed);
    expect(out.send).toBe(UNREADABLE);
    expect(out.held).toBe(UNREADABLE);
  });

  test("欄に長い文字列が入っていても、証拠には残らない", () => {
    const out = facilitatorEvidenceOf(file(lines(facilitatorRows({ intent: { txHash: SECRET, txNonce: SECRET, gasReservedWei: SECRET, to: SECRET }, settled: { hash: SECRET, blockNumber: SECRET, gasUsedWei: SECRET } }))), signed);
    expect(JSON.stringify(out)).not.toContain("sk_live");
    expect(out.send).toMatchObject({ s: "present", v: { intents: [{ authorization: { to: "invalid_address" }, txHash: "invalid_hash", txNonce: "invalid_amount", reservedWei: "invalid_amount" }], settled: { hash: "invalid_hash", blockNumber: "invalid_amount", costWei: "invalid_amount" } } });
  });
});

describe("上流の答えを記録の形にする（`deliveryOf`）", () => {
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64");
  const body = new TextEncoder().encode("paid body");
  const receipt = { success: true, network: "eip155:84532", transaction: SOURCE, payer: ROUTER };

  test("正しい領収: 4 つの欄と、本文の sha256。払い手は「短い形 + sha256」。`presentedSha256` は写しだと書く", () => {
    const out = deliveryOf({ status: 200, paymentResponse: encode(receipt), body }, "ab".repeat(32));
    expect(out).toMatchObject({ status: 200, presentedSha256: "ab".repeat(32), presentedNote: PRESENTED_NOTE, bodyBytes: 9, receipt: { success: true, network: "eip155:84532", transaction: SOURCE, payer: { short: `${ROUTER.slice(0, 6)}…${ROUTER.slice(-4)}` } } });
    expect(JSON.stringify(out)).not.toContain(ROUTER);
    expect(out.receiptProblem).toBeUndefined();
  });

  test.each([
    ["success", "receipt_success_invalid"],
    ["network", "receipt_network_invalid"],
    ["transaction", "receipt_transaction_invalid"],
    ["payer", "receipt_payer_invalid"],
  ])("領収の `%s` に長い文字列: 領収は残さず、決まった符号 `%s` だけを残す", (field, code) => {
    const out = deliveryOf({ status: 200, paymentResponse: encode({ ...receipt, [field]: SECRET }), body }, "ab".repeat(32));
    expect(out.receipt).toBeUndefined();
    expect(out.receiptProblem).toBe(code);
    expect(JSON.stringify(out)).not.toContain("sk_live");
  });

  test("領収が無い・読めない: 符号だけ", () => {
    expect(deliveryOf({ status: 200, paymentResponse: undefined, body }, "ab".repeat(32))).toMatchObject({ receiptProblem: "receipt_missing" });
    expect(deliveryOf({ status: 200, paymentResponse: SECRET, body }, "ab".repeat(32))).toMatchObject({ receiptProblem: "receipt_missing" });
    expect(JSON.stringify(deliveryOf({ status: 200, paymentResponse: SECRET, body }, "ab".repeat(32)))).not.toContain("sk_live");
  });
});

describe("買い手の印の読み方（レビュー 1 回目の C の注記）", () => {
  function permits(): string {
    const dir = path.join(tmp(), "permits");
    mkdirSync(dir, { mode: 0o700 });
    return dir;
  }
  test("空の印（作った直後に落ちた = 署名の前）は「使った・身元なし」。中身が壊れた印は「読めない」（署名していないとは言えない）", () => {
    const dir = permits();
    writeFileSync(path.join(dir, "buyer_sign.a-1.used"), "", { mode: 0o600 });
    expect(buyerMarkerOf(dir, "a-1")).toEqual({ state: "used" });
    writeFileSync(path.join(dir, "buyer_sign.a-2.used"), '{"v":1,"authorization":{"from":"0x', { mode: 0o600 });
    expect(buyerMarkerOf(dir, "a-2")).toEqual({ state: "unreadable" });
    writeFileSync(path.join(dir, "buyer_sign.a-3.used"), `${JSON.stringify({ v: 1, authorization: { ...signed, value: "x" } })}\n`, { mode: 0o600 });
    expect(buyerMarkerOf(dir, "a-3")).toEqual({ state: "unreadable" });
    writeFileSync(path.join(dir, "buyer_sign.a-4.used"), `${JSON.stringify({ v: 1, authorization: signed })}\n`, { mode: 0o600 });
    expect(buyerMarkerOf(dir, "a-4")).toEqual({ state: "used", authorization: signed });
  });
});

describe("買い手の要求（`payOnce`）", () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) await new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve())));
  });
  async function serve(handler: (request: http.IncomingMessage, response: http.ServerResponse) => void): Promise<{ url: string; hits: string[] }> {
    const hits: string[] = [];
    const server = http.createServer((request, response) => {
      hits.push(`${request.method ?? ""} ${request.url ?? ""} ${request.headers["payment-signature"] === undefined ? "unpaid" : "paid"}`);
      handler(request, response);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`, hits };
  }
  const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64");
  function world() {
    const dir = path.join(tmp(), "permits");
    mkdirSync(dir, { mode: 0o700 });
    const key = generatePrivateKey();
    const account = privateKeyToAccount(key);
    const scope = { chain: 84532, publicOrigin: "https://router.example", addresses: { buyer: account.address.toLowerCase(), recipient: RECIPIENT, routerSigner: ROUTER, gasSigner: GAS }, amounts: { buyerPayment: "13000", upstream: "10000", fee: "3000" }, upstream: { origin: "https://provider.test", path: "/v1/paid", payTo: PAY_TO, amount: "10000" } } as unknown as LiveScope;
    const signer = oneShotBuyerSigner({ key, attempt: "a-1", permitDir: dir, scope, usdc: USDC, nowSeconds: () => Math.floor(Date.now() / 1000) });
    const offer = { x402Version: 2, resource: { url: "https://router.example/x402/v1/handover/usdc" }, accepts: [{ scheme: "exact", network: "eip155:84532", asset: USDC, amount: "13000", payTo: RECIPIENT, maxTimeoutSeconds: 120, extra: { name: "USDC", version: "2" } }] };
    return { scope, signer, offer, account, dir };
  }
  const offering = (offer: unknown, paid: (response: http.ServerResponse) => void) => (request: http.IncomingMessage, response: http.ServerResponse) => {
    if (request.headers["payment-signature"] === undefined) {
      response.writeHead(402, { "payment-required": encode(offer), "content-type": "application/json" });
      response.end("{}");
      return;
    }
    paid(response);
  };

  // レビュー 1 回目の should-fix 7。
  test("払っていない要求への redirect は追わない: 行き先には 1 回も届かず、署名もしない", async () => {
    const { scope, signer, dir } = world();
    const elsewhere = await serve((_request, response) => response.end("other"));
    const gate = await serve((_request, response) => (response.writeHead(302, { location: `${elsewhere.url}/x` }), response.end()));
    const out = await payOnce({ url: `${gate.url}/pay`, scope, usdc: USDC, signer, signal: new AbortController().signal });
    expect(out).toMatchObject({ unpaidSent: true, paidSent: false, failed: true, paidStatus: undefined });
    expect(gate.hits).toEqual(["GET /pay unpaid"]);
    expect(elsewhere.hits).toEqual([]);
    expect(buyerMarkerOf(dir, "a-1").state).toBe("unused");
  });

  test("払う要求への redirect は追わない: 署名した header は、行き先には届かない。結果は「答えなし」", async () => {
    const { scope, signer, offer, dir } = world();
    const elsewhere = await serve((_request, response) => response.end("other"));
    const gate = await serve(offering(offer, (response) => (response.writeHead(307, { location: `${elsewhere.url}/x` }), response.end())));
    const out = await payOnce({ url: `${gate.url}/pay`, scope, usdc: USDC, signer, signal: new AbortController().signal });
    expect(out).toMatchObject({ unpaidSent: true, paidSent: true, failed: true, paidStatus: undefined, issued: undefined });
    expect(gate.hits).toEqual(["GET /pay unpaid", "GET /pay paid"]);
    expect(elsewhere.hits).toEqual([]);
    expect(buyerMarkerOf(dir, "a-1").state).toBe("used");
  });

  // レビュー 1 回目の M4・M6。
  test("正しい答え: 支払いの id・領収の 4 つの欄（success・network・取引・払い手）を、形を確かめてから返す", async () => {
    const { scope, signer, offer, account } = world();
    const receipt = { success: true, network: "eip155:84532", transaction: SOURCE, payer: account.address };
    const gate = await serve(offering(offer, (response) => (response.writeHead(200, { "payment-response": encode(receipt), "content-type": "application/json" }), response.end(JSON.stringify({ paymentId: PAYMENT_ID, status: "credential_issued" })))));
    const out = await payOnce({ url: `${gate.url}/pay`, scope, usdc: USDC, signer, signal: new AbortController().signal });
    expect(out).toMatchObject({ paidStatus: 200, paymentId: PAYMENT_ID, receiptSuccess: true, receiptNetwork: "eip155:84532", receiptTx: SOURCE, receiptPayer: account.address.toLowerCase(), invalid: [] });
  });

  test("答えの欄ごとに長い文字列が入っていても、結果には残らない（決まった符号の一覧だけ）", async () => {
    const { scope, signer, offer } = world();
    const receipt = { success: SECRET, network: SECRET, transaction: SECRET, payer: SECRET };
    const gate = await serve(offering(offer, (response) => (response.writeHead(200, { "payment-response": encode(receipt), "content-type": "application/json" }), response.end(JSON.stringify({ paymentId: SECRET, status: SECRET, upstream: { url: SECRET, method: SECRET }, expiresAt: SECRET })))));
    const out = await payOnce({ url: `${gate.url}/pay`, scope, usdc: USDC, signer, signal: new AbortController().signal });
    expect(JSON.stringify(out)).not.toContain("sk_live");
    expect(out).toMatchObject({ paidStatus: 200, paymentId: undefined, receiptSuccess: undefined, receiptNetwork: undefined, receiptTx: undefined, receiptPayer: undefined });
    expect(out.invalid).toEqual(["payment_id_invalid", "receipt_success_invalid", "receipt_network_invalid", "receipt_transaction_invalid", "receipt_payer_invalid"]);
    // 200 文字までの短い値でも同じ（前は、200 文字までの文字列をそのまま残していた）。
    const short = "sk_live_short_value";
    const gate2 = await serve(offering(world().offer, (response) => (response.writeHead(200, { "payment-response": encode({ success: true, network: "eip155:84532", transaction: short, payer: short }), "content-type": "application/json" }), response.end(JSON.stringify({ paymentId: short })))));
    const again = world();
    const out2 = await payOnce({ url: `${gate2.url}/pay`, scope: again.scope, usdc: USDC, signer: again.signer, signal: new AbortController().signal });
    expect(JSON.stringify(out2)).not.toContain("sk_live");
    expect(out2.invalid).toEqual(["payment_id_invalid", "receipt_transaction_invalid", "receipt_payer_invalid"]);
  });
});

// レビュー 1 回目の should-fix 6。
describe("記録の書き方（`durable-write.ts`）", () => {
  test("`writeFully`: 途中までしか書けなければ、残りを書く。1 byte も進まなければ投げる", () => {
    const chunks: string[] = [];
    const data = "x".repeat(10);
    writeFully(7, data, (_fd, buffer, offset, length) => {
      const n = Math.min(3, length);
      chunks.push(Buffer.from(buffer.buffer, buffer.byteOffset + offset, n).toString("utf8"));
      return n;
    });
    expect(chunks.join("")).toBe(data);
    expect(chunks.length).toBe(4);
    expect(() => writeFully(7, data, () => 0)).toThrow("short write");
  });

  test("`writeFileAtomic`: 別名に全部書く → fsync → 閉じる → rename → directory を fsync（この順）", () => {
    const dir = tmp();
    const target = path.join(dir, "a.json");
    const steps: string[] = [];
    const fds = new Map<number, string>();
    let next = 10;
    const ops: DurableOps = {
      open: (file, flags) => {
        const fd = (next += 1);
        fds.set(fd, file);
        steps.push(`open ${path.basename(file) || "dir"} ${flags}`);
        return fd;
      },
      write: (fd, buffer, offset, length) => (steps.push(`write ${path.basename(fds.get(fd)!)} ${String(length)}`), void buffer, void offset, length),
      fsync: (fd) => void steps.push(`fsync ${fds.get(fd) === dir ? "dir" : path.basename(fds.get(fd)!)}`),
      close: (fd) => void steps.push(`close ${fds.get(fd) === dir ? "dir" : path.basename(fds.get(fd)!)}`),
      rename: (from, to) => void steps.push(`rename ${path.basename(from)} ${path.basename(to)}`),
    };
    writeFileAtomic(target, "hello", ops);
    expect(steps).toEqual(["open a.json.tmp w", "write a.json.tmp 5", "fsync a.json.tmp", "close a.json.tmp", "rename a.json.tmp a.json", `open ${path.basename(dir)} r`, "fsync dir", "close dir"]);
    // directory の fsync が失敗したら、書けたとは言わない。
    expect(() => writeFileAtomic(target, "hello", { ...ops, fsync: (fd) => { if (fds.get(fd) === dir) throw new Error("fsync failed"); } })).toThrow();
  });

  test("本物のファイルに書ける（中身・mode）", () => {
    const target = path.join(tmp(), "b.json");
    writeFileAtomic(target, "{}\n");
    expect(readFileSync(target, "utf8")).toBe("{}\n");
  });
});

// レビュー 2 回目の必須 2・should-fix 1・2。
// レビュー 3 回目の should-fix: 実施を終える印（再開できる止めた行が効いている間に見つかった、実施を終える理由）。
describe("実施を終える印（`retirement.ts`）", () => {
  const stopHash = "cd".repeat(32);
  test("場所は、数の記録の隣の `records/retirement.json`。書いた印を読める（別名に書いて rename: 途中の別名は残らない）", () => {
    const dir = tmp();
    const file = retirementFileOf(path.join(dir, "ledger.ndjson"));
    expect(file).toBe(path.join(dir, "records", "retirement.json"));
    expect(readRetirementMarker(file)).toBeUndefined();
    mkdirSync(path.dirname(file));
    writeRetirementMarker(file, { reason: "reconciliation_mismatch_gas", stopHash }, 1_700_000_000_000);
    expect(readRetirementMarker(file)).toEqual({ reason: "reconciliation_mismatch_gas", stopHash });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ v: 1, reason: "reconciliation_mismatch_gas", stopHash, atMs: 1_700_000_000_000 });
    // 形の合わない理由は、決まった理由にする（印そのものは、必ず残す）。
    writeRetirementMarker(file, { reason: "Not A Reason", stopHash }, 1);
    expect(readRetirementMarker(file)).toEqual({ reason: "driver_stop", stopHash });
  });

  test.each<[string, string]>([
    ["切れた JSON", "{"],
    ["空", ""],
    ["配列", "[]"],
    ["版が違う", JSON.stringify({ v: 2, reason: "driver_stop", stopHash, atMs: 1 })],
    ["理由の形が違う", JSON.stringify({ v: 1, reason: "Driver Stop", stopHash, atMs: 1 })],
    ["止めた行の hash の形が違う", JSON.stringify({ v: 1, reason: "driver_stop", stopHash: "cd", atMs: 1 })],
    ["欄が足りない", JSON.stringify({ v: 1, reason: "driver_stop", stopHash })],
    ["知らない欄", JSON.stringify({ v: 1, reason: "driver_stop", stopHash, atMs: 1, cleared: true })],
  ])("読めない印・形の違う印は、終える側（印が無い扱いにしない）: %s", (_name, text) => {
    const file = path.join(tmp(), "retirement.json");
    writeFileSync(file, text);
    expect(readRetirementMarker(file)).toEqual(UNREADABLE_RETIREMENT);
  });

  // レビュー 4 回目の M3 (a): 書き込みが投げたら、失敗（directory の fsync の失敗を含む。ファイルが読めても）。
  test("印の書き込みは、directory の fsync が失敗したら投げる（rename が済んで、印が読めても、書けたことにしない）", () => {
    const dir = tmp();
    const file = path.join(dir, "retirement.json");
    let renamed = false;
    const failing = (target: string, text: string): void =>
      writeFileAtomic(target, text, {
        open: openSync,
        write: writeSync,
        close: closeSync,
        rename: (from, to) => (renameSync(from, to), void (renamed = true)),
        fsync: (fd) => {
          if (renamed) throw new Error("directory fsync failed");
          fsyncSync(fd);
        },
      });
    expect(() => writeRetirementMarker(file, { reason: "driver_stop", stopHash }, 1, failing)).toThrow("directory fsync failed");
    expect(readRetirementMarker(file)).toEqual({ reason: "driver_stop", stopHash });
  });

  // レビュー 4 回目の M2: 2 つ目の、独立した残し方（試みの記録の `retirementPending`）。印か、どれかの試みの記録にあれば、終える側。
  test("実施を終える理由の読み方（`retirementSignalOf`）: 印が先。印が無ければ、試みの記録の `retirementPending`。形の違う欄は、終える側。どちらも無ければ、無い", () => {
    const records = path.join(tmp(), "records");
    expect(retirementSignalOf(records)).toBeUndefined();
    mkdirSync(records);
    expect(retirementSignalOf(records)).toBeUndefined();
    writeFileSync(path.join(records, "limits.json"), JSON.stringify({ retired: false }));
    writeFileSync(path.join(records, "a-1.json"), JSON.stringify({ v: 1, attempt: "a-1", status: "finished" }));
    writeFileSync(path.join(records, "notes.txt"), JSON.stringify({ retirementPending: { reason: "driver_stop", stopHash } }));
    expect(retirementSignalOf(records)).toBeUndefined();
    // レビュー 5 回目の M1: **読めない・JSON として読めない記録は、終える側**（その記録に、理由が残っているかもしれない）。
    writeFileSync(path.join(records, "a-0.json"), "{");
    expect(retirementSignalOf(records)).toEqual(UNREADABLE_RETIREMENT);
    // 開いた後の道具の読み方（`"skip"`）は、飛ばす（道具自身の数え上げが、数の記録に残る止める行で止める）。形の違う欄は、こちらでも終える側。
    expect(retirementSignalOf(records, "skip")).toBeUndefined();
    rmSync(path.join(records, "a-0.json"));
    expect(retirementSignalOf(records)).toBeUndefined();
    // 一時の読みの失敗: 中に理由が残っている記録が読めない間は、終える側。読めるようになれば、その理由。読めない形は、権限に頼らずに
    // 作る（root では、権限を落としても読めてしまう）: その名前の所に、一時、directory を置く（読むと `EISDIR`）。
    writeFileSync(path.join(records, "a-3.json"), JSON.stringify({ v: 1, attempt: "a-3", retirementPending: { reason: "reconciliation_mismatch_gas", stopHash } }));
    renameSync(path.join(records, "a-3.json"), path.join(records, "a-3.away"));
    mkdirSync(path.join(records, "a-3.json"));
    expect(retirementSignalOf(records)).toEqual(UNREADABLE_RETIREMENT);
    rmSync(path.join(records, "a-3.json"), { recursive: true });
    renameSync(path.join(records, "a-3.away"), path.join(records, "a-3.json"));
    expect(retirementSignalOf(records)).toEqual({ reason: "reconciliation_mismatch_gas", stopHash });
    rmSync(path.join(records, "a-3.json"));
    // `.json` の名前の directory（読めない）も、終える側。
    mkdirSync(path.join(records, "a-4.json"));
    expect(retirementSignalOf(records)).toEqual(UNREADABLE_RETIREMENT);
    rmSync(path.join(records, "a-4.json"), { recursive: true });
    expect(retirementSignalOf(records)).toBeUndefined();
    writeFileSync(path.join(records, "a-2.json"), JSON.stringify({ v: 1, attempt: "a-2", status: "finished", retirementPending: { reason: "reconciliation_mismatch_gas", stopHash } }));
    expect(retirementSignalOf(records)).toEqual({ reason: "reconciliation_mismatch_gas", stopHash });
    for (const bad of [{ reason: "Bad Reason", stopHash }, { reason: "driver_stop" }, { reason: "driver_stop", stopHash, extra: 1 }, "x", null]) {
      writeFileSync(path.join(records, "a-2.json"), JSON.stringify({ v: 1, attempt: "a-2", retirementPending: bad }));
      expect(retirementSignalOf(records)).toEqual(UNREADABLE_RETIREMENT);
    }
    // 印があれば、印が先。
    writeRetirementMarker(path.join(records, "retirement.json"), { reason: "paid_without_delivery", stopHash }, 1);
    expect(retirementSignalOf(records)).toEqual({ reason: "paid_without_delivery", stopHash });
  });

  test("印の場所が読めない（directory）時も、終える側", () => {
    const file = path.join(tmp(), "retirement.json");
    mkdirSync(file);
    expect(readRetirementMarker(file)).toEqual(UNREADABLE_RETIREMENT);
  });
});

describe("数の記録の履歴（`ledgerHistoryOf`）・始める前に拒まれた試み（`neverAdmittedOf`）",() => {
  const ledgerOf = (rows: readonly Record<string, unknown>[]): string => {
    const file = path.join(tmp(), "ledger.ndjson");
    writeFileSync(file, lines(rows));
    return file;
  };
  const reserve = (attempt: string, kind: string): Record<string, unknown> => ({ type: "reserve", attempt, kind });
  const result = (attempt: string, kind: string, outcome: string, type = "result"): Record<string, unknown> => ({ type, attempt, kind, outcome });

  test("試みごとの承認は、購入の予約の行を書いた時に効いていた承認（行の順）。再開の後の試みは、再開の承認", () => {
    const history = ledgerHistoryOf(
      ledgerOf([
        { type: "init", approvalId: "ap-1" },
        reserve("a-1", "purchase"),
        { type: "stop", reason: "gas_actual_over_reserved", hash: "h1" },
        { type: "resume", approvalId: "ap-2", stopHash: "h1" },
        result("a-1", "purchase", "succeeded", "reconcile"),
        reserve("a-2", "purchase"),
        reserve("constructor", "purchase"),
      ]),
    )!;
    expect({ ...history.approvalOf }).toEqual({ "a-1": "ap-1", "a-2": "ap-2", constructor: "ap-2" });
    expect(history.attempts).toEqual(["a-1", "a-2", "constructor"]);
    expect(history.stops).toEqual([{ reason: "gas_actual_over_reserved", hash: "h1", resumedBy: "ap-2" }]);
  });

  test("予約が全て「行われなかった」で、許しの行が無い試みだけが「始める前に拒まれた」", () => {
    const rolledBack = [reserve("a-1", "purchase"), reserve("a-1", "buyer_sign"), reserve("a-1", "router_sign"), reserve("a-1", "send"), result("a-1", "send", "not_performed"), result("a-1", "router_sign", "not_performed"), result("a-1", "buyer_sign", "not_performed"), result("a-1", "purchase", "not_performed")];
    const of = (rows: readonly Record<string, unknown>[]): boolean => neverAdmittedOf(ledgerHistoryOf(ledgerOf([{ type: "init", approvalId: "ap-1" }, ...rows]))!, "a-1");
    expect(of(rolledBack)).toBe(true);
    // 許しの行がある（門を通った）。
    expect(of([...rolledBack, { type: "grant", attempt: "a-1", kind: "send" }])).toBe(false);
    // 結果の無い予約が残っている・「行われなかった」でない結果がある。
    expect(of(rolledBack.slice(0, -1))).toBe(false);
    expect(of([...rolledBack.slice(0, -1), result("a-1", "purchase", "failed")])).toBe(false);
    expect(of([...rolledBack, reserve("a-1", "gas"), result("a-1", "gas", "unknown")])).toBe(false);
    // 予約が 1 つも無い試み（数の記録に居ない）は、ここでは「拒まれた」と言わない。
    expect(of([])).toBe(false);
  });
});

describe("記録のファイルの形の検査（`purchaseRecordProblemOf`）と、数の記録との突き合わせ（`ledgerConsistencyOf`）", () => {
  const SCOPE = "5c".repeat(32);
  const begun = { gas: { gasLimitCeiling: "150000", maxFeePerGasCeilingWei: "100", l1ReserveWei: "1", allInWei: "15000001", estimateMaxFeePerGas: "50" }, gasSigner: { balance: "1000", nonce: 0 } };
  const preparing = (): Record<string, any> => ({ v: 1, attempt: "a-1", orderDigest: "0d".repeat(32), approvalId: "ap-1", scopeSha256: SCOPE, status: "preparing", begun, timings: { startedAtMs: 1 } });
  const decisions = (purchase: string): Record<string, unknown> => Object.fromEntries(["purchase", "buyer_sign", "router_sign", "send", "gas"].map((kind) => [kind, { outcome: kind === "purchase" ? purchase : "succeeded", evidence: ["code"] }]));
  const markers = { buyer: { state: "used" }, routerSign: "used", send: "used" };
  const evidence = (): Record<string, unknown> => ({ attempt: "a-1", markers, ...Object.fromEntries(["buyer", "router", "facilitator", "sourceTx", "sourceUsed", "delivery", "upstreamTx", "gas", "accounts", "finalized", "facilitatorHeld", "deploymentHalted"].map((name) => [name, { s: "unreadable" }])) });
  const links = (state: string): unknown[] => LINK_NAMES.map((link) => ({ link, state, code: "c" }));
  const settled = (status: string, purchase: string, state = "ok"): Record<string, any> => ({ ...preparing(), status, finish: { barrier: "settled", recorded: { purchase: "unknown" } }, decisions: decisions(purchase), links: links(state), evidence: evidence() });

  test("形の合う記録は通る（準備中・始めた後・成功・失敗・見届け待ち・止めた・始める前に拒まれた）", () => {
    const good = [preparing(), { ...preparing(), status: "begun" }, settled("reconciled", "succeeded"), settled("failed", "failed", "pending"), settled("awaiting_witness", "succeeded", "pending"), { ...settled("stopped", "unknown", "mismatch"), stop: "paid_without_delivery", recovery: "retires_exercise" }, { ...preparing(), status: "refused_before_admission", refused: "attempt/limit_reached" }];
    expect(good.map((record) => purchaseRecordProblemOf(record, "a-1"))).toEqual(good.map(() => undefined));
    const { begun: _begun, ...early } = preparing();
    expect(purchaseRecordProblemOf(early, "a-1")).toBeUndefined();
  });

  // レビュー 4 回目: 凍った起動が残す診断の欄（`settlementSkipped`）と、実施を終える理由の 2 つ目の残し方（`retirementPending`）。
  test("記録の診断の欄: `settlementSkipped`（照らし合わせを行わなかった理由）と `retirementPending`（理由と、止めた行の hash）は通る。形の違うものは通らない", () => {
    const base = { ...preparing(), status: "finished", finish: { barrier: "settled", recorded: { withheld: "stop_not_recorded" } } };
    const pending = { reason: "reconciliation_mismatch_gas", stopHash: "cd".repeat(32) };
    expect(purchaseRecordProblemOf({ ...base, settlementSkipped: "stop_not_recorded:reconciliation_mismatch_gas", retirementPending: pending }, "a-1")).toBeUndefined();
    expect(purchaseRecordProblemOf({ ...base, settlementSkipped: "operator_hold_not_recorded:facilitator_not_ready" }, "a-1")).toBeUndefined();
    for (const bad of [{ settlementSkipped: "Not A Code" }, { settlementSkipped: 1 }, { retirementPending: { reason: "driver_stop" } }, { retirementPending: { ...pending, extra: 1 } }, { retirementPending: { reason: "Bad Reason", stopHash: pending.stopHash } }, { retirementPending: { reason: "driver_stop", stopHash: "cd" } }]) {
      expect(purchaseRecordProblemOf({ ...base, ...bad }, "a-1")).toBeDefined();
    }
  });

  // レビュー 3 回目の M1: 保存した証拠の、Router の見届けの欄。確定の anchor（あれば、番号と hash の 2 欄だけ）を持てる。
  test("保存した証拠の見届けの欄: 確定の anchor があっても通る（本番の `unused_after_expiry` の行を読んだ後の記録を、開き直せる）。形の違う anchor・知らない欄は通らない", () => {
    const auth = { from: { short: "0x1111…1111", sha256: "ab".repeat(32) }, to: { short: "0x2222…2222", sha256: "cd".repeat(32) }, value: "13000", validAfter: "0", validBefore: "2000", nonce: `0x${"11".repeat(32)}` };
    const withWitness = (witness: unknown): Record<string, any> => {
      const record = settled("failed", "failed", "pending");
      record["evidence"] = { ...evidence(), router: { s: "present", v: { orders: 1, bindings: 1, paymentId: "p-1", bound: auth, authorizations: [], issued: [], witness } } };
      return record;
    };
    const base = { outcome: "unused_after_expiry", txRef: "invalid_hash", blockNumber: "invalid_amount", blockHash: "invalid_hash" };
    expect(purchaseRecordProblemOf(withWitness(base), "a-1")).toBeUndefined();
    expect(purchaseRecordProblemOf(withWitness({ ...base, anchor: { number: "500", hash: `0x${"f1".repeat(32)}` } }), "a-1")).toBeUndefined();
    for (const bad of [{ ...base, anchor: { number: "500" } }, { ...base, anchor: { number: "500", hash: `0x${"f1".repeat(32)}`, extra: 1 } }, { ...base, anchor: { number: 500, hash: `0x${"f1".repeat(32)}` } }, { ...base, anchor: "x" }, { ...base, note: "x" }]) {
      expect(purchaseRecordProblemOf(withWitness(bad), "a-1")).toBeDefined();
    }
  });

  test.each<[string, (r: Record<string, any>) => void, string]>([
    ["知らない欄", (r) => (r["note"] = "x"), "unknown_field"],
    ["別の試みの id", (r) => (r["attempt"] = "a-2"), "identity"],
    ["版", (r) => (r["v"] = 2), "identity"],
    ["注文の sha256 の形", (r) => (r["orderDigest"] = "not-a-digest"), "order_digest"],
    ["注文の sha256 が無い", (r) => delete r["orderDigest"], "order_digest"],
    ["承認の id の形", (r) => (r["approvalId"] = "a b"), "approval_fields"],
    ["範囲の sha256 の形", (r) => (r["scopeSha256"] = "5c"), "approval_fields"],
    ["知らない状態", (r) => (r["status"] = "done"), "status"],
    ["時刻", (r) => (r["timings"] = { begun: "1" }), "timings"],
    ["止めた理由の形", (r) => (r["stop"] = "Stop Now"), "codes"],
    ["立ち直りの分類の形", (r) => (r["recovery"] = 1), "codes"],
    ["始める前の控え", (r) => (r["begun"] = { gas: {}, gasSigner: {} }), "begun"],
    ["買い手の答えの知らない欄", (r) => (r["buyer"] = { secret: "x" }), "buyer"],
    ["買い手の答えの領収の取引", (r) => (r["buyer"] = { receiptTx: "0x1" }), "buyer"],
    ["上流の答え", (r) => (r["delivery"] = { status: 200 }), "delivery"],
    ["終えた時の控え", (r) => (r["finish"] = { barrier: "settled", recorded: { purchase: 1 } }), "finish"],
    ["決めた結果の種類が足りない", (r) => (r["decisions"] = { purchase: { outcome: "succeeded", evidence: [] } }), "decisions"],
    ["決めた結果の知らない語", (r) => (r["decisions"] = decisions("done")), "decisions"],
    ["輪の知らない名前", (r) => (r["links"] = [{ link: "extra", state: "ok", code: "c" }]), "links"],
    ["拒まれた種類", (r) => (r["ledgerRefused"] = ["other"]), "ledger_refused"],
    ["証拠の試みの id", (r) => (r["evidence"] = { ...evidence(), attempt: "a-2" }), "evidence"],
    ["証拠の印の知らない語", (r) => (r["evidence"] = { ...evidence(), markers: { ...markers, send: "maybe" } }), "evidence"],
    ["証拠の欄の形", (r) => (r["evidence"] = { ...evidence(), sourceTx: { s: "present", v: { hash: "0x1" } } }), "evidence"],
    ["証拠の知らない欄", (r) => (r["evidence"] = { ...evidence(), extra: { s: "absent" } }), "evidence"],
  ])("形の違い: %s", (_name, change, code) => {
    const record = settled("stopped", "unknown", "mismatch");
    record["stop"] = "paid_without_delivery";
    change(record);
    expect(purchaseRecordProblemOf(record, "a-1")).toBe(code);
  });

  test("状態と中身の組み合わせ: 成功は、成功の結果と全て合った輪。失敗は、失敗の結果。止めた記録は、止めた理由。始める前に拒まれた記録は、理由があり、後の段の欄が無い", () => {
    expect(purchaseRecordProblemOf(settled("reconciled", "failed"), "a-1")).toBe("status_reconciled");
    expect(purchaseRecordProblemOf(settled("reconciled", "succeeded", "pending"), "a-1")).toBe("status_reconciled");
    expect(purchaseRecordProblemOf({ ...settled("reconciled", "succeeded"), links: links("ok").slice(1) }, "a-1")).toBe("status_reconciled");
    expect(purchaseRecordProblemOf({ ...preparing(), status: "reconciled" }, "a-1")).toBe("status_reconciled");
    expect(purchaseRecordProblemOf(settled("awaiting_witness", "unknown"), "a-1")).toBe("status_awaiting_witness");
    expect(purchaseRecordProblemOf(settled("failed", "succeeded"), "a-1")).toBe("status_failed");
    expect(purchaseRecordProblemOf(settled("stopped", "unknown"), "a-1")).toBe("status_stopped");
    expect(purchaseRecordProblemOf({ ...preparing(), status: "refused_before_admission" }, "a-1")).toBe("status_refused");
    expect(purchaseRecordProblemOf({ ...preparing(), status: "refused_before_admission", refused: "x", finish: { barrier: "settled", recorded: {} } }, "a-1")).toBe("status_refused");
    const { begun: _begun, ...noBegun } = { ...preparing(), status: "begun" } as Record<string, any>;
    expect(purchaseRecordProblemOf(noBegun, "a-1")).toBe("status_without_begun");
  });

  const historyOf = (patch: Partial<LedgerHistory> = {}): LedgerHistory => ({ originalApprovalId: "ap-1", approvals: ["ap-1", "ap-2"], stops: [], attempts: ["a-1"], purchases: {}, approvalOf: { "a-1": "ap-1" }, kinds: { "a-1": { purchase: "open" } }, granted: ["a-1"], ...patch });
  const all = (outcome: string, purchase = outcome): Record<string, string> => ({ purchase, buyer_sign: outcome, router_sign: outcome, send: outcome, gas: outcome });

  test("範囲・数の記録に居ること・**その試みの承認**（数の記録のどれかの承認、ではない）", () => {
    const record = preparing() as PurchaseRecord;
    expect(ledgerConsistencyOf(record, historyOf(), SCOPE)).toEqual({});
    expect(ledgerConsistencyOf(record, historyOf(), "00".repeat(32))).toEqual({ problem: "scope" });
    expect(ledgerConsistencyOf(record, historyOf({ attempts: [] }), SCOPE)).toEqual({ problem: "attempt_not_in_ledger" });
    // 記録の承認は、数の記録にある承認（再開の承認）だが、この試みの予約を書いた時の承認ではない。
    expect(ledgerConsistencyOf({ ...record, approvalId: "ap-2" }, historyOf(), SCOPE)).toEqual({ problem: "approval" });
    expect(ledgerConsistencyOf({ ...record, approvalId: "ap-2" }, historyOf({ approvalOf: { "a-1": "ap-2" } }), SCOPE)).toEqual({});
  });

  test("状態と、数の記録の購入の結果: 合う・古い（書き直す前）・合わない", () => {
    const of = (record: Record<string, any>, patch: Partial<LedgerHistory>): unknown => ledgerConsistencyOf(record as PurchaseRecord, historyOf(patch), SCOPE);
    const succeeded = { purchases: { "a-1": "succeeded" }, kinds: { "a-1": all("succeeded") } };
    expect(of(settled("reconciled", "succeeded"), succeeded)).toEqual({});
    // 決めた結果が、数の記録の種類ごとの結果と違う。
    expect(of(settled("reconciled", "succeeded"), { ...succeeded, kinds: { "a-1": { ...all("succeeded"), gas: "unknown" } } })).toEqual({ problem: "decisions_vs_ledger" });
    expect(of(settled("awaiting_witness", "succeeded"), succeeded)).toEqual({ stale: true });
    expect(of({ ...preparing(), status: "finished" }, succeeded)).toEqual({ stale: true });
    expect(of(settled("failed", "failed"), succeeded)).toEqual({ problem: "status_vs_ledger" });
    expect(of(preparing(), succeeded)).toEqual({ problem: "status_vs_ledger" });
    const failed = { purchases: { "a-1": "failed" }, kinds: { "a-1": all("not_performed", "failed") } };
    expect(of(settled("failed", "failed"), failed)).toEqual({});
    expect(of({ ...preparing(), status: "begun" }, failed)).toEqual({ stale: true });
    expect(of(settled("reconciled", "succeeded"), failed)).toEqual({ problem: "status_vs_ledger" });
    // 行われなかった: 始める前に拒まれた試み（予約は全て「行われなかった」・許しの行が無い）だけ。
    const rolledBack = { purchases: { "a-1": "not_performed" }, kinds: { "a-1": all("not_performed") }, granted: [] };
    expect(of({ ...preparing(), status: "refused_before_admission", refused: "attempt/limit_reached" }, rolledBack)).toEqual({});
    expect(of(preparing(), rolledBack)).toEqual({ stale: true });
    expect(of({ ...preparing(), status: "begun" }, rolledBack)).toEqual({ problem: "status_vs_ledger" });
    expect(of({ ...preparing(), status: "refused_before_admission", refused: "x" }, { ...rolledBack, granted: ["a-1"] })).toEqual({ problem: "not_performed_but_admitted" });
    // 決着していない購入: 終わりの状態の記録は、合わない。
    expect(of({ ...preparing(), status: "begun" }, {})).toEqual({});
    expect(of(settled("stopped", "unknown"), {})).toEqual({});
    expect(of(settled("reconciled", "succeeded"), {})).toEqual({ problem: "status_vs_ledger" });
    expect(of({ ...preparing(), status: "refused_before_admission", refused: "x" }, {})).toEqual({ problem: "status_vs_ledger" });
  });
});
