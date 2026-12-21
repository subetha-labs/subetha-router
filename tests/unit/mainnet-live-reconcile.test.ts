// P-T14b の b5: 証拠から結果を決める表・照らし合わせの輪・止める条件・上限の表・買い手の署名器（1 回だけ）。I/O は無い（合成の値だけ）。
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { BuyerRefusal, buyerMarkerOf, checkedOfferOf, oneShotBuyerSigner, revokeBuyerMarker } from "../live/buyer.js";
import {
  ABSENT,
  UNREADABLE,
  LINK_NAMES,
  PRESENTED_NOTE,
  STOP_RECOVERY,
  abbreviated,
  attemptRecoveryOf,
  recoveryClassOfStop,
  decideActions,
  decidePurchase,
  fieldOf,
  gasCeilingsOf,
  limitsReportOf,
  partyOf,
  present,
  reconcileLinks,
  recorded,
  recordedAuthorizationOf,
  stopReasonOf,
  type AttemptEvidence,
  type Authorization,
  type LinkName,
  type ReconcileTerms,
} from "../live/reconcile.js";
import type { LiveScope } from "../live/scope.js";

const USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const BUYER = `0x${"b1".repeat(20)}`;
const RECIPIENT = `0x${"c2".repeat(20)}`;
const ROUTER = `0x${"d3".repeat(20)}`;
const GAS = `0x${"e4".repeat(20)}`;
const PAY_TO = `0x${"f5".repeat(20)}`;
const terms: ReconcileTerms = { chainId: 84532, network: "eip155:84532", usdc: USDC, buyer: BUYER, recipient: RECIPIENT, buyerPayment: "13000", routerSigner: ROUTER, gasSigner: GAS, upstreamPayTo: PAY_TO, upstreamAmount: "10000", upstreamUrl: "https://provider.test/v1/paid" };
const buyerAuth: Authorization = { from: BUYER, to: RECIPIENT, value: "13000", validAfter: "0", validBefore: "2000", nonce: `0x${"11".repeat(32)}` };
const routerAuth: Authorization = { from: ROUTER, to: PAY_TO, value: "10000", validAfter: "0", validBefore: "2060", nonce: `0x${"22".repeat(32)}` };
const SOURCE = `0x${"aa".repeat(32)}`;
const UPSTREAM = `0x${"bb".repeat(32)}`;
const BLOCK = `0x${"cc".repeat(32)}`;
const HEADER = "ab".repeat(32);
const FINAL = `0x${"f1".repeat(32)}`;
const PAYMENT_ID = "0b0e7a52-6c1f-4d7e-9a53-1f2e3d4c5b6a";

/** 全ての輪が合う証拠。 */
function good(): AttemptEvidence {
  return {
    attempt: "a-1",
    markers: { buyer: { state: "used", authorization: buyerAuth }, routerSign: "used", send: "used" },
    buyer: present({ paidStatus: 200, paymentId: PAYMENT_ID, headerSha256: HEADER, receiptSuccess: true, receiptNetwork: "eip155:84532", receiptTx: SOURCE, receiptPayer: partyOf(BUYER), credential: recordedAuthorizationOf(routerAuth) }),
    router: present({ orders: 1, bindings: 1, paymentId: PAYMENT_ID, bound: buyerAuth, settled: { txRef: SOURCE, eventId: buyerAuth.nonce, payer: BUYER, blockNumber: "100", blockHash: BLOCK }, authorizations: [routerAuth], issued: [{ headerSha256: HEADER, expiresAtMs: 2_060_000 }], witness: { outcome: "finalized", txRef: SOURCE, blockNumber: "100", blockHash: BLOCK } }),
    facilitator: present({ intents: [{ authorization: buyerAuth, txHash: SOURCE, txNonce: "4", reservedWei: "583247321026" }], settled: { hash: SOURCE, blockNumber: "100", costWei: "400001000000" }, aborted: false }),
    sourceTx: present({ hash: SOURCE, blockNumber: "100", blockHash: BLOCK, timestamp: 1500, sender: GAS, status: "success", costWei: "400001000000", transfers: [{ from: BUYER, to: RECIPIENT, value: "13000" }], used: [{ authorizer: BUYER, nonce: buyerAuth.nonce }], finalizedBy: FINAL }),
    sourceUsed: present({ used: true, blockHash: FINAL }),
    delivery: present({ status: 200, presentedSha256: HEADER, presentedNote: PRESENTED_NOTE, bodySha256: "ef".repeat(32), bodyBytes: 29, receipt: { success: true, network: "eip155:84532", transaction: UPSTREAM, payer: partyOf(ROUTER) } }),
    upstreamTx: present({ hash: UPSTREAM, blockNumber: "121", blockHash: `0x${"dd".repeat(32)}`, timestamp: 1521, sender: `0x${"99".repeat(20)}`, status: "success", costWei: "1", transfers: [{ from: ROUTER, to: PAY_TO, value: "10000" }], used: [{ authorizer: ROUTER, nonce: routerAuth.nonce }], finalizedBy: FINAL }),
    gas: present({ balanceBefore: "500000000000000", balanceAfter: "499599999000000", nonceBefore: 4, nonceAfter: 5 }),
    accounts: present({ buyer: 0, routerSigner: 0, recipient: 0 }),
    finalized: present({ number: "150", hash: FINAL, timestamp: 1550 }),
    facilitatorHeld: present(false),
    deploymentHalted: present(false),
  };
}
const edit = (change: (e: any) => void): AttemptEvidence => {
  const e = JSON.parse(JSON.stringify(good())) as AttemptEvidence;
  change(e);
  return e;
};
const linkState = (e: AttemptEvidence, link: LinkName): string => reconcileLinks(e, terms).find((l) => l.link === link)!.state;

describe("照らし合わせの輪", () => {
  test("全ての輪が合う: 8 つとも ok、購入は成功", () => {
    const links = reconcileLinks(good(), terms);
    expect(links.map((l) => `${l.link}:${l.state}`)).toEqual(["buyer_payment:ok", "router_evidence:ok", "issuance:ok", "upstream_settlement:ok", "witness:ok", "gas:ok", "no_duplicate:ok", "accounts:ok"]);
    const purchase = decidePurchase(good(), decideActions(good()), links, "run");
    expect(purchase).toMatchObject({ outcome: "succeeded", status: "reconciled" });
  });

  // 輪ごとに、その輪だけを壊す（ほかの輪は ok のまま）。
  const breaks: readonly [LinkName, string, (e: any) => void][] = [
    ["buyer_payment", "額が違う移転", (e) => (e.sourceTx.v.transfers[0].value = "12999")],
    ["buyer_payment", "受取先が違う", (e) => (e.sourceTx.v.transfers[0].to = PAY_TO)],
    ["buyer_payment", "払い手が違う", (e) => (e.sourceTx.v.transfers[0].from = ROUTER)],
    ["buyer_payment", "署名の nonce が違う", (e) => (e.sourceTx.v.used[0].nonce = `0x${"12".repeat(32)}`)],
    ["buyer_payment", "有効な時間の外で載った", (e) => (e.sourceTx.v.timestamp = 2000)],
    ["buyer_payment", "取引が失敗", (e) => (e.sourceTx.v.status = "reverted")],
    ["buyer_payment", "買い手の受け取った領収の hash が違う", (e) => (e.buyer.v.receiptTx = UPSTREAM)],
    ["router_evidence", "Router の証拠の行の hash が違う", (e) => (e.router.v.settled.txRef = UPSTREAM)],
    ["router_evidence", "Router の証拠の行の block が違う", (e) => (e.router.v.settled.blockNumber = "101")],
    ["router_evidence", "Router が結びつけた署名の終わりが違う", (e) => (e.router.v.bound.validBefore = "2001")],
    ["issuance", "発行の署名者が違う", (e) => (e.router.v.authorizations[0].from = BUYER)],
    ["issuance", "発行の額が違う", (e) => (e.router.v.authorizations[0].value = "10001")],
    ["issuance", "発行の受取先が違う", (e) => (e.router.v.authorizations[0].to = RECIPIENT)],
    ["issuance", "買い手の受け取った credential の nonce が違う", (e) => (e.buyer.v.credential.nonce = `0x${"23".repeat(32)}`)],
    ["issuance", "買い手の受け取った header が、Router の記録と違う", (e) => (e.buyer.v.headerSha256 = "cd".repeat(32))],
    ["issuance", "発行の署名の時間が長すぎる", (e) => (e.router.v.authorizations[0].validBefore = "9000")],
    ["upstream_settlement", "上流の領収の hash が、載った取引と違う", (e) => (e.delivery.v.receipt.transaction = SOURCE)],
    ["upstream_settlement", "上流の取引の額が違う", (e) => (e.upstreamTx.v.transfers[0].value = "9999")],
    ["upstream_settlement", "上流の取引が使った nonce が違う", (e) => (e.upstreamTx.v.used[0].nonce = buyerAuth.nonce)],
    ["upstream_settlement", "上流が 200 を返さなかった", (e) => (e.delivery.v.status = 402)],
    ["upstream_settlement", "本文が空", (e) => (e.delivery.v.bodyBytes = 0)],
    ["upstream_settlement", "領収の払い手が違う", (e) => (e.delivery.v.receipt.payer = partyOf(BUYER))],
    // レビュー 1 回目の後に足した輪の検査。
    ["buyer_payment", "買い手の領収が success でない", (e) => (e.buyer.v.receiptSuccess = false)],
    ["buyer_payment", "買い手の領収の network が違う", (e) => (e.buyer.v.receiptNetwork = "eip155:8453")],
    ["buyer_payment", "買い手の領収の払い手が、短い形は同じで中が違うアドレス", (e) => (e.buyer.v.receiptPayer = partyOf(`${BUYER.slice(0, 6)}${"00".repeat(15)}${BUYER.slice(-6)}`))],
    ["issuance", "買い手の受け取った支払いの id が、Router の注文と違う", (e) => (e.buyer.v.paymentId = "0b0e7a52-6c1f-4d7e-9a53-1f2e3d4c5b6b")],
    ["issuance", "買い手の受け取った支払いの id が無い", (e) => delete e.buyer.v.paymentId],
    ["issuance", "買い手の受け取った credential の署名者が、短い形は同じで中が違うアドレス", (e) => (e.buyer.v.credential.from = partyOf(`${ROUTER.slice(0, 6)}${"00".repeat(15)}${ROUTER.slice(-6)}`))],
    ["issuance", "買い手の受け取った credential の受取先が、短い形は同じで中が違うアドレス", (e) => (e.buyer.v.credential.to = partyOf(`${PAY_TO.slice(0, 6)}${"00".repeat(15)}${PAY_TO.slice(-6)}`))],
    ["upstream_settlement", "領収の払い手が、短い形は同じで中が違うアドレス", (e) => (e.delivery.v.receipt.payer = partyOf(`${ROUTER.slice(0, 6)}${"00".repeat(15)}${ROUTER.slice(-6)}`))],
    ["upstream_settlement", "領収の network が違う", (e) => (e.delivery.v.receipt.network = "eip155:8453")],
    ["upstream_settlement", "領収が読めなかった（形の違う欄があった）", (e) => (delete e.delivery.v.receipt, (e.delivery.v.receiptProblem = "receipt_transaction_invalid"))],
    ["witness", "見届けの結果が、決まった語でない", (e) => (e.router.v.witness.outcome = "invalid_status")],
    ["gas", "facilitator の決済の行の取引が、送った取引と違う", (e) => (e.facilitator.v.settled.hash = UPSTREAM)],
    ["gas", "facilitator の決済の行の block が、receipt と違う", (e) => (e.facilitator.v.settled.blockNumber = "101")],
    ["gas", "送った取引の nonce が、始める前の gas の署名者の nonce と違う", (e) => (e.facilitator.v.intents[0].txNonce = "5")],
    ["no_duplicate", "1 つの支払いの id に、署名を結びつけた行が 2 つ", (e) => (e.router.v.bindings = 2)],
    ["witness", "見届けの結果が finalized でない", (e) => (e.router.v.witness.outcome = "reorged")],
    ["witness", "見届けの行の取引が違う", (e) => (e.router.v.witness.txRef = UPSTREAM)],
    ["gas", "receipt の費用と facilitator の記録が違う", (e) => (e.facilitator.v.settled.costWei = "400001000001")],
    ["gas", "残高の差が違う", (e) => (e.gas.v.balanceAfter = "499599999000001")],
    ["gas", "receipt の費用が違う", (e) => (e.sourceTx.v.costWei = "400001000002")],
    ["gas", "gas の署名者の nonce が 1 つ進んでいない", (e) => (e.gas.v.nonceAfter = 6)],
    ["no_duplicate", "facilitator の送信の行が 2 つ", (e) => e.facilitator.v.intents.push({ ...e.facilitator.v.intents[0], txHash: UPSTREAM, txNonce: "5" })],
    ["no_duplicate", "発行の行が 2 つ", (e) => e.router.v.issued.push(e.router.v.issued[0])],
    ["no_duplicate", "同じ署名の注文が 2 つ", (e) => (e.router.v.orders = 2)],
    ["accounts", "買い手のアドレスから取引が出ている", (e) => (e.accounts.v.buyer = 1)],
    ["accounts", "Router の署名者のアドレスから取引が出ている", (e) => (e.accounts.v.routerSigner = 1)],
  ];
  test.each(breaks)("%s だけが壊れる: %s", (link, _what, change) => {
    const e = edit(change);
    const links = reconcileLinks(e, terms);
    expect(links.find((l) => l.link === link)!.state).toBe("mismatch");
    // 購入は成功にならず、止める理由が出る。
    const purchase = decidePurchase(e, decideActions(e), links, "run");
    expect(purchase.outcome).toBe("unknown");
    expect(stopReasonOf({ links, facilitatorHeld: e.facilitatorHeld, deploymentHalted: e.deploymentHalted })).toBe(`reconciliation_mismatch_${link}`);
    // 数の記録が受ける、止める理由の形（`ledger.ts`）に合う。
    expect(`reconciliation_mismatch_${link}`).toMatch(/^[a-z][a-z0-9_]{0,63}$/);
  });

  test("読めない証拠は、食い違いでも成功でもない（未決のまま・止めない）", () => {
    for (const field of ["sourceTx", "router", "facilitator", "upstreamTx", "gas", "accounts"] as const) {
      const e = edit((x) => (x[field] = UNREADABLE));
      const links = reconcileLinks(e, terms);
      expect(links.some((l) => l.state === "unreadable"), field).toBe(true);
      expect(links.some((l) => l.state === "mismatch"), field).toBe(false);
      expect(decidePurchase(e, decideActions(e), links, "run").outcome, field).toBe("unknown");
      expect(stopReasonOf({ links, facilitatorHeld: e.facilitatorHeld, deploymentHalted: e.deploymentHalted })).toBeUndefined();
    }
  });

  test("見届けの行がまだ無い: 動いている起動では待つ。照らし合わせだけの起動では、自分で確定を確かめて「見届け待ち」の成功にする", () => {
    const e = edit((x) => delete x.router.v.witness);
    const links = reconcileLinks(e, terms);
    expect(linkState(e, "witness")).toBe("pending");
    expect(decidePurchase(e, decideActions(e), links, "run")).toMatchObject({ outcome: "unknown", status: "finished" });
    expect(decidePurchase(e, decideActions(e), links, "reconcile")).toMatchObject({ outcome: "succeeded", status: "awaiting_witness" });
    // レビュー 1 回目の M5（b5 の期待の変更）: 高さだけでは決めない。2 つの取引が、確定した block の列に載っていると（その block の hash で）
    // 確かめられていなければ、確定した block の高さ（150）が取引の高さ（100・121）を越えていても、待つ。
    for (const field of ["sourceTx", "upstreamTx"] as const) {
      const early = edit((x) => {
        delete x.router.v.witness;
        delete x[field].v.finalizedBy;
      });
      expect(decidePurchase(early, decideActions(early), reconcileLinks(early, terms), "reconcile").outcome, field).toBe("unknown");
      // 別の確定した block で確かめたもの（今の確定した block と違う hash）も、同じ。
      const other = edit((x) => {
        delete x.router.v.witness;
        x[field].v.finalizedBy = `0x${"0b".repeat(32)}`;
      });
      expect(decidePurchase(other, decideActions(other), reconcileLinks(other, terms), "reconcile").outcome, field).toBe("unknown");
    }
    // 動いている起動で、見届けの行が finalized でも、道具が 2 つの取引の確定を確かめるまでは成功にしない。
    for (const field of ["sourceTx", "upstreamTx"] as const) {
      const unproven = edit((x) => delete x[field].v.finalizedBy);
      const unprovenLinks = reconcileLinks(unproven, terms);
      expect(unprovenLinks.some((l) => l.state === "mismatch"), field).toBe(false);
      expect(decidePurchase(unproven, decideActions(unproven), unprovenLinks, "run"), field).toMatchObject({ outcome: "unknown", status: "finished" });
    }
    const blind = edit((x) => {
      delete x.router.v.witness;
      x.finalized = UNREADABLE;
    });
    expect(decidePurchase(blind, decideActions(blind), reconcileLinks(blind, terms), "reconcile").outcome).toBe("unknown");
  });
});

describe("証拠から結果を決める表", () => {
  test("全部そろった: 署名 2 つ・送信は成功、gas は実費", () => {
    const d = decideActions(good());
    expect([d.buyerSign.outcome, d.routerSign.outcome, d.send.outcome, d.gas.outcome, d.gas.wei]).toEqual(["succeeded", "succeeded", "succeeded", "succeeded", 400001000000n]);
    for (const kind of [d.buyerSign, d.routerSign, d.send, d.gas]) expect(kind.evidence.length).toBeGreaterThan(0);
  });

  test("買い手の署名: 取り消した印だけが「行われなかった」。印が無い・読めないは「分からない」", () => {
    const of = (change: (e: any) => void) => decideActions(edit(change)).buyerSign.outcome;
    expect(of((e) => (e.markers.buyer = { state: "revoked" }))).toBe("not_performed");
    expect(of((e) => (e.markers.buyer = { state: "unused" }))).toBe("unknown");
    expect(of((e) => (e.markers.buyer = { state: "unreadable" }))).toBe("unknown");
  });

  test("買い手の署名: 印はあるが、使われた証拠が無い → 期限が確定した block で過ぎ、未使用と読めた時だけ「失敗」（数は減らさない）。読めなければ「分からない」", () => {
    const bare = (change: (e: any) => void = () => {}) =>
      edit((e) => {
        e.buyer = ABSENT;
        e.facilitator = ABSENT;
        e.router = ABSENT;
        e.sourceTx = ABSENT;
        e.sourceUsed = present({ used: false, blockHash: FINAL });
        e.markers.routerSign = "revoked";
        e.markers.send = "revoked";
        change(e);
      });
    // 期限の前（確定した block の時刻 1550 < 2000）: まだ使われ得る。
    expect(decideActions(bare()).buyerSign.outcome).toBe("unknown");
    const expired = bare((e) => (e.finalized.v.timestamp = 2000));
    expect(decideActions(expired).buyerSign.outcome).toBe("failed");
    // 購入も「失敗」（払っていないと言える）。
    expect(decidePurchase(expired, decideActions(expired), reconcileLinks(expired, terms), "reconcile")).toMatchObject({ outcome: "failed", status: "failed" });
    expect(decideActions(bare((e) => ((e.finalized.v.timestamp = 2000), (e.sourceUsed = UNREADABLE)))).buyerSign.outcome).toBe("unknown");
    expect(decideActions(bare((e) => (e.finalized = UNREADABLE))).buyerSign.outcome).toBe("unknown");
    // chain で使われていれば「成功」。
    expect(decideActions(bare((e) => (e.sourceUsed = present({ used: true, blockHash: FINAL })))).buyerSign.outcome).toBe("succeeded");
    // レビュー 1 回目の M5: 「未使用」の読み取りが、期限を判じる確定した block と**同じ block**（hash）のものでなければ、切れたと言わない
    // （古い block で「未使用」と読んだ後に使われ、その後で新しい確定した block を読んだ場合）。
    const stale = bare((e) => ((e.finalized.v.timestamp = 2000), (e.sourceUsed = present({ used: false, blockHash: `0x${"0a".repeat(32)}` }))));
    expect(decideActions(stale).buyerSign.outcome).toBe("unknown");
    expect(decidePurchase(stale, decideActions(stale), reconcileLinks(stale, terms), "reconcile").outcome).toBe("unknown");
    // 中身の無い印（印を作った直後に落ちた = 署名の前）: 「失敗」（数は減らさない）。
    expect(decideActions(bare((e) => (e.markers.buyer = { state: "used" }))).buyerSign.outcome).toBe("failed");
  });

  test("Router の署名・送信: 取り消した印は「行われなかった」。使った印は、記録の行があって初めて「成功」。無い・読めないは「分からない」", () => {
    const of = (change: (e: any) => void) => decideActions(edit(change));
    expect(of((e) => (e.markers.routerSign = "revoked")).routerSign.outcome).toBe("not_performed");
    expect(of((e) => (e.markers.routerSign = "unused")).routerSign.outcome).toBe("unknown");
    expect(of((e) => (e.markers.routerSign = "unreadable")).routerSign.outcome).toBe("unknown");
    expect(of((e) => (e.router.v.authorizations = [])).routerSign.outcome).toBe("unknown");
    expect(of((e) => (e.router = UNREADABLE)).routerSign.outcome).toBe("unknown");
    expect(of((e) => (e.markers.send = "revoked")).send.outcome).toBe("not_performed");
    expect(of((e) => (e.markers.send = "revoked")).gas.outcome).toBe("not_performed");
    expect(of((e) => (e.markers.send = "unreadable")).send.outcome).toBe("unknown");
    expect(of((e) => (e.facilitator = UNREADABLE)).send.outcome).toBe("unknown");
    expect(of((e) => (e.facilitator = ABSENT)).send.outcome).toBe("unknown");
    expect(of((e) => (e.sourceTx = UNREADABLE)).send.outcome).toBe("unknown");
    expect(of((e) => (e.sourceTx = UNREADABLE)).gas.outcome).toBe("unknown");
    // 送ったが receipt がまだ無い: 「分からない」（gas の予約は残る）。
    expect(of((e) => ((e.sourceTx = ABSENT), delete e.facilitator.v.settled)).send.outcome).toBe("unknown");
    // 失敗した取引: 送信は「失敗」、gas は実費。レビュー 2 回目の必須 3（b5 の期待の変更）: 実費は、facilitator の記録の**失敗の費用の行**
    // （`reverted`）と合わせる。前は、決済の行（`settled`）しか読まなかった（核は、失敗した取引には `reverted` の行を書く）。
    const revertedTx = (e: any): void => void ((e.sourceTx.v.status = "reverted"), (e.sourceTx.v.transfers = []), (e.sourceTx.v.used = []), delete e.facilitator.v.settled, (e.facilitator.v.reverted = { hash: SOURCE, blockNumber: "100", costWei: "400001000000" }));
    const reverted = of(revertedTx);
    expect([reverted.send.outcome, reverted.gas.outcome, reverted.gas.wei]).toEqual(["failed", "succeeded", 400001000000n]);
    // 失敗の費用の行は、block の番号を持たないことがある（核の形）。
    const noBlock = of((e) => (revertedTx(e), delete e.facilitator.v.reverted.blockNumber));
    expect([noBlock.gas.outcome, noBlock.gas.wei]).toEqual(["succeeded", 400001000000n]);
    // 行の種類が receipt と合わない（失敗の receipt に決済の行・成功の receipt に失敗の行・両方の行）・費用・取引・block が違う: 「分からない」。
    const mismatches: ((e: any) => void)[] = [
      (e) => ((e.sourceTx.v.status = "reverted"), (e.sourceTx.v.transfers = []), (e.sourceTx.v.used = [])),
      (e) => (delete e.facilitator.v.settled, (e.facilitator.v.reverted = { hash: SOURCE, blockNumber: "100", costWei: "400001000000" })),
      (e) => (e.facilitator.v.reverted = { hash: SOURCE, blockNumber: "100", costWei: "400001000000" }),
      (e) => (revertedTx(e), (e.facilitator.v.reverted.costWei = "400001000001")),
      (e) => (revertedTx(e), (e.facilitator.v.reverted.hash = UPSTREAM)),
      (e) => (revertedTx(e), (e.facilitator.v.reverted.blockNumber = "101")),
      (e) => (revertedTx(e), (e.gas.v.balanceAfter = "1")),
    ];
    for (const [index, change] of mismatches.entries()) expect([index, of(change).gas.outcome, of(change).gas.wei]).toEqual([index, "unknown", undefined]);
    // 送る前にやめた行（記録にある）: 送信は「失敗」、gas は 0。
    const aborted = of((e) => ((e.facilitator.v.aborted = true), delete e.facilitator.v.settled, (e.sourceTx = ABSENT), (e.gas.v.balanceAfter = e.gas.v.balanceBefore), (e.gas.v.nonceAfter = 4)));
    expect([aborted.send.outcome, aborted.gas.outcome, aborted.gas.wei]).toEqual(["failed", "failed", 0n]);
  });

  test("gas: 3 つ（receipt・facilitator の記録・残高の差）が合った時だけ実費を書く。合わない・読めないは「分からない」", () => {
    const of = (change: (e: any) => void) => decideActions(edit(change)).gas;
    expect(of((e) => (e.gas.v.balanceAfter = "1")).outcome).toBe("unknown");
    expect(of((e) => (e.gas = UNREADABLE)).outcome).toBe("unknown");
    expect(of((e) => (e.facilitator.v.settled.costWei = "5")).outcome).toBe("unknown");
  });
});

describe("止める条件", () => {
  const base = { links: reconcileLinks(good(), terms), facilitatorHeld: present(false), deploymentHalted: present(false) };
  test("何も無ければ止めない", () => expect(stopReasonOf(base)).toBeUndefined());
  // レビュー 1 回目の後（b5 の期待の変更）: 起動側の「起動し直さない」の知らせは stderr にしか無いので、止める理由にしない
  // （道具は、facilitator の準備の口が 200 を返すまで、次を始めない）。
  test("facilitator の保留・配備の停止。stderr から読んだ知らせは、受け取らない", () => {
    expect(stopReasonOf({ ...base, facilitatorHeld: present(true) })).toBe("facilitator_retired");
    expect(stopReasonOf({ ...base, deploymentHalted: present(true) })).toBe("deployment_halted");
    expect(stopReasonOf({ ...base, permanentRefusal: true } as never)).toBeUndefined();
  });
  test("読めない記録は、止める理由にしない（次の試みは、読めるまで始めない: 道具の側）", () => {
    expect(stopReasonOf({ ...base, facilitatorHeld: UNREADABLE, deploymentHalted: UNREADABLE })).toBeUndefined();
  });
});

// レビュー 2 回目の必須 3: 止まった・決着していない試みの、閉じた分類。
describe("立ち直りの分類（閉じた表）", () => {
  /** 失敗した買い手の支払いの取引（credential は出ていない。facilitator の記録に、失敗の費用の行）。 */
  const revertedEvidence = (finalizedAt: number): AttemptEvidence =>
    edit((e) => {
      e.sourceTx.v.status = "reverted";
      e.sourceTx.v.transfers = [];
      e.sourceTx.v.used = [];
      delete e.facilitator.v.settled;
      e.facilitator.v.reverted = { hash: SOURCE, blockNumber: "100", costWei: "400001000000" };
      e.markers.routerSign = "revoked";
      e.router = present({ orders: 1, bindings: 1, paymentId: PAYMENT_ID, bound: buyerAuth, authorizations: [], issued: [] });
      e.buyer = present({ paidStatus: 502 });
      e.delivery = ABSENT;
      e.upstreamTx = ABSENT;
      e.sourceUsed = present({ used: false, blockHash: FINAL });
      e.finalized.v.timestamp = finalizedAt;
    });

  test("(a) 証拠で立ち直る: 失敗した取引（credential なし）は、食い違いにしない。gas は実費で決着し、購入は、署名の期限が確定した block で過ぎた時に「失敗」（止めない）", () => {
    const before = revertedEvidence(1550);
    const links = reconcileLinks(before, terms);
    expect(links.find((l) => l.link === "buyer_payment")).toEqual({ link: "buyer_payment", state: "pending", code: "source_reverted" });
    expect(links.some((l) => l.state === "mismatch")).toBe(false);
    expect(links.find((l) => l.link === "gas")!.state).toBe("ok");
    const actions = decideActions(before);
    expect([actions.send.outcome, actions.gas.outcome, actions.gas.wei, actions.routerSign.outcome]).toEqual(["failed", "succeeded", 400001000000n, "not_performed"]);
    expect(stopReasonOf({ links, facilitatorHeld: before.facilitatorHeld, deploymentHalted: before.deploymentHalted })).toBeUndefined();
    // 期限の前: 署名はまだ使える（別の取引で載り得る）ので、購入は「分からない」のまま。
    const waiting = decidePurchase(before, actions, links, "reconcile");
    expect([waiting.outcome, waiting.status, waiting.stop]).toEqual(["unknown", "finished", undefined]);
    // 期限の後（確定した block で未使用）: 「失敗」。
    const after = revertedEvidence(2000);
    const done = decidePurchase(after, decideActions(after), reconcileLinks(after, terms), "reconcile");
    expect([done.outcome, done.status, done.stop]).toEqual(["failed", "failed", undefined]);
  });

  // レビュー 3 回目の M1: 本番の Router は、使われずに期限が切れた署名に、見届けの行（`source_reconciled`・`unused_after_expiry`。取り込みは
  // 無く、確定の anchor だけ）を書く。行の形は、本番の reducer が受ける形（`mainnet-live-driver-evidence.test.ts` で、本番の reducer に通して
  // から読み手に渡している）。筋の通った失敗した購入では、その見届けを受ける（実施を終えない）。
  const unusedWitness = { outcome: "unused_after_expiry", txRef: "invalid_hash", blockNumber: "invalid_amount", blockHash: "invalid_hash", anchor: { number: "500", hash: FINAL } };
  const withWitness = (finalizedAt: number, change: (e: any) => void = () => {}): AttemptEvidence => {
    const e = revertedEvidence(finalizedAt) as any;
    e.router.v.witness = { ...unusedWitness };
    change(e);
    return e as AttemptEvidence;
  };
  const outcomeOf = (e: AttemptEvidence) => {
    const links = reconcileLinks(e, terms);
    const purchase = decidePurchase(e, decideActions(e), links, "reconcile");
    return { witness: links.find((l) => l.link === "witness"), mismatches: links.filter((l) => l.state === "mismatch").map((l) => l.link), stop: purchase.stop ?? stopReasonOf({ links, facilitatorHeld: e.facilitatorHeld, deploymentHalted: e.deploymentHalted }), purchase: [purchase.outcome, purchase.status] };
  };

  test("M1 筋の通った失敗した購入に、Router の見届け `unused_after_expiry` がある: 食い違いにしない。期限が確定した block で過ぎていれば、見届けの輪は合い、購入は「失敗」（止めない・終えない）", () => {
    expect(outcomeOf(withWitness(2000))).toEqual({ witness: { link: "witness", state: "ok", code: "unused_after_expiry" }, mismatches: [], stop: undefined, purchase: ["failed", "failed"] });
    // 道具の読んだ確定した block では、まだ期限が過ぎていない（Router の方が先に見た）: 待つ（止めない）。
    expect(outcomeOf(withWitness(1550))).toEqual({ witness: { link: "witness", state: "pending", code: "unused_after_expiry_unconfirmed" }, mismatches: [], stop: undefined, purchase: ["unknown", "finished"] });
    // 道具が、使われたかを読めない: 「読めない」（止めない）。
    expect(outcomeOf(withWitness(2000, (e) => (e.sourceUsed = UNREADABLE))).witness).toEqual({ link: "witness", state: "unreadable", code: "unreadable" });
  });

  test.each<[string, (e: any) => void, string]>([
    ["道具の読んだ確定した block では、署名は使われている", (e) => (e.sourceUsed = present({ used: true, blockHash: FINAL })), "unused_but_used"],
    ["見届けの行に、確定の anchor が無い", (e) => delete e.router.v.witness.anchor, "unused_anchor"],
    ["確定の anchor の形が違う", (e) => (e.router.v.witness.anchor = { number: "invalid_amount", hash: FINAL }), "unused_anchor"],
    ["credential が出ている（発行の署名の行がある）", (e) => (e.router.v.authorizations = [buyerAuth]), "outcome_unused_after_expiry"],
    ["Router の署名の許しが使われている", (e) => (e.markers.routerSign = "used"), "outcome_unused_after_expiry"],
    ["取引は成功している", (e) => ((e.sourceTx.v.status = "success"), delete e.facilitator.v.reverted, (e.facilitator.v.settled = { hash: SOURCE, blockNumber: "100", costWei: "400001000000" })), "outcome_unused_after_expiry"],
    ["失敗の費用の行が無い", (e) => delete e.facilitator.v.reverted, "outcome_unused_after_expiry"],
    ["送った者が gas の署名者でない", (e) => (e.sourceTx.v.sender = BUYER), "outcome_unused_after_expiry"],
    ["見届けの結果が、別の「払われていない」結果（取り消し）", (e) => (e.router.v.witness.outcome = "canceled"), "outcome_canceled"],
  ])("M1 食い違う証拠は、見届け `unused_after_expiry` があっても、止める（実施を終える）: %s", (_name, change, code) => {
    const out = outcomeOf(withWitness(2000, change));
    expect(out.witness).toEqual({ link: "witness", state: "mismatch", code });
    // 止める理由は、食い違い（取引が成功している件は、先に「払ったのに credential が無い」）。どちらも、実施を終える。
    expect(out.stop).toMatch(/^(reconciliation_mismatch_|paid_without_credential$)/);
    expect(recoveryClassOfStop(out.stop!)).toBe("retires_exercise");
  });

  // レビュー 4 回目の M1: 買い手の答えを記録する前に落ちた（`buyer` の証拠が無い）。「credential は出ていない」は、ほかの証拠で言える:
  // Router の記録に発行の行が無い・Router の署名の許しが取り消されている（か、使われていない）・失敗の費用が合う・確定した読みで未使用で期限切れ。
  test("M1（4 回目） 買い手の答えの記録が無い（保存する前に落ちた）筋の通った失敗: 見届け `unused_after_expiry` を受け、購入は「失敗」（止めない・終えない）。許しが「使われていない」でも同じ。見届けの行がまだ無くても、食い違いにしない", () => {
    const lost = (change: (e: any) => void = () => {}) => outcomeOf(withWitness(2000, (e) => ((e.buyer = ABSENT), change(e))));
    expect(lost()).toEqual({ witness: { link: "witness", state: "ok", code: "unused_after_expiry" }, mismatches: [], stop: undefined, purchase: ["failed", "failed"] });
    expect(lost((e) => (e.markers.routerSign = "unused")).witness).toEqual({ link: "witness", state: "ok", code: "unused_after_expiry" });
    expect(lost((e) => (e.markers.routerSign = "unused")).mismatches).toEqual([]);
    const noRow = lost((e) => delete e.router.v.witness);
    expect([noRow.mismatches, noRow.stop, noRow.purchase]).toEqual([[], undefined, ["failed", "failed"]]);
    // 期限の前は、待つ。
    expect(outcomeOf(withWitness(1550, (e) => (e.buyer = ABSENT)))).toMatchObject({ witness: { state: "pending", code: "unused_after_expiry_unconfirmed" }, mismatches: [], stop: undefined });
  });

  test.each<[string, (e: any) => void, string]>([
    ["Router の署名の許しが使われている", (e) => (e.markers.routerSign = "used"), "outcome_unused_after_expiry"],
    ["Router の署名の許しが読めない", (e) => (e.markers.routerSign = "unreadable"), "outcome_unused_after_expiry"],
    ["Router の記録に、発行の署名の行がある", (e) => (e.router.v.authorizations = [buyerAuth]), "outcome_unused_after_expiry"],
    ["Router の記録に、発行の行がある", (e) => (e.router.v.issued = [{ headerSha256: "ab".repeat(32), expiresAtMs: 1 }]), "outcome_unused_after_expiry"],
    ["失敗の費用の行が無い", (e) => delete e.facilitator.v.reverted, "outcome_unused_after_expiry"],
    ["道具の読んだ確定した block では、署名は使われている", (e) => (e.sourceUsed = present({ used: true, blockHash: FINAL })), "unused_but_used"],
    ["買い手の答えの記録が読めない", (e) => (e.buyer = UNREADABLE), "outcome_unused_after_expiry"],
  ])("M1（4 回目） 買い手の答えの記録が無くても、食い違う証拠は止める（実施を終える）: %s", (_name, change, code) => {
    const out = outcomeOf(withWitness(2000, (e) => ((e.buyer = ABSENT), change(e))));
    expect(out.witness).toEqual({ link: "witness", state: "mismatch", code });
    expect(recoveryClassOfStop(out.stop!)).toBe("retires_exercise");
  });

  test("失敗した取引でも、credential が出ていれば、食い違い（止める）", () => {
    const e = edit((x) => ((x.sourceTx.v.status = "reverted"), (x.sourceTx.v.transfers = []), (x.sourceTx.v.used = []), delete x.facilitator.v.settled, (x.facilitator.v.reverted = { hash: SOURCE, blockNumber: "100", costWei: "400001000000" })));
    const links = reconcileLinks(e, terms);
    expect(links.find((l) => l.link === "buyer_payment")).toEqual({ link: "buyer_payment", state: "mismatch", code: "tx_reverted" });
    expect(stopReasonOf({ links, facilitatorHeld: e.facilitatorHeld, deploymentHalted: e.deploymentHalted })).toBe("reconciliation_mismatch_buyer_payment");
  });

  test("止めた理由の分類: gas の実費が予約を越えた時だけ、新しい承認 1 つで再開できる。ほかは全て、この数の記録での実施を終える（知らない理由も）", () => {
    expect(recoveryClassOfStop("gas_actual_over_reserved")).toBe("resume_by_one_approval");
    const retiring = [
      ...LINK_NAMES.map((link) => `reconciliation_mismatch_${link}`),
      "paid_without_credential",
      "paid_without_delivery",
      "purchase_record_missing",
      "purchase_record_malformed",
      "purchase_record_inconsistent",
      "purchase_reverify_failed",
      "facilitator_retired",
      "deployment_halted",
      "unexpected_transaction",
      "gas_signer_nonce_mismatch",
      "driver_stop",
    ];
    for (const reason of retiring) expect([reason, recoveryClassOfStop(reason)]).toEqual([reason, "retires_exercise"]);
    // 表は閉じている: 表に無い理由は、終える側。
    expect(Object.keys(STOP_RECOVERY).sort()).toEqual(["gas_actual_over_reserved", ...retiring].sort());
    for (const reason of ["", "unknown_outcome", "gas_actual_over_reserved_2", "constructor", "toString"]) expect([reason, recoveryClassOfStop(reason)]).toEqual([reason, "retires_exercise"]);
  });

  test("試みの分類: 止めた理由があればその分類。無くて未決なら「証拠で立ち直る」。決着していれば「決着」", () => {
    expect(attemptRecoveryOf({ stop: undefined, unresolved: false })).toBe("settled");
    expect(attemptRecoveryOf({ stop: undefined, unresolved: true })).toBe("recoverable_from_evidence");
    expect(attemptRecoveryOf({ stop: "paid_without_delivery", unresolved: true })).toBe("retires_exercise");
    expect(attemptRecoveryOf({ stop: "purchase_record_missing", unresolved: false })).toBe("retires_exercise");
    expect(attemptRecoveryOf({ stop: "gas_actual_over_reserved", unresolved: false })).toBe("resume_by_one_approval");
  });

  test("上限の表は、実施を終えたことを書く（再開できない）。再開した止めた行は、終えた扱いにしない", () => {
    const base = { limits: { maxSuccesses: 3, maxAttempts: 6, maxBuyerSignatures: 6, maxRouterSignatures: 6, maxSends: 6, maxGasSpendWei: "500000000000000" }, counts: { purchaseAttempts: 1, successes: 0, buyerSignatures: 1, routerSignatures: 0, sends: 1, gasWei: 1n, unresolved: 0 }, reservations: [], approval: { id: "approval-1", scopeSha256: "ab".repeat(32), resumesStop: null }, original: { approvalId: "approval-1" } };
    const retired = limitsReportOf({ ...base, stops: [{ reason: "paid_without_delivery", hash: "cd".repeat(32) }] });
    expect(retired.retired).toBe(true);
    expect(retired.stops).toEqual([{ reason: "paid_without_delivery", hash: "cd".repeat(32), recovery: "retires_exercise" }]);
    expect(retired.text).toContain("retired: no resume is possible with this ledger");
    const resumable = limitsReportOf({ ...base, stops: [{ reason: "gas_actual_over_reserved", hash: "cd".repeat(32) }] });
    expect([resumable.retired, resumable.stops[0]!.recovery]).toEqual([false, "resume_by_one_approval"]);
    expect(resumable.text).not.toContain("retired");
    const resumed = limitsReportOf({ ...base, stops: [{ reason: "gas_actual_over_reserved", hash: "cd".repeat(32), resumedBy: "approval-2" }] });
    expect([resumed.retired, resumed.stops[0]]).toEqual([false, { reason: "gas_actual_over_reserved (resumed by approval-2)", hash: "cd".repeat(32), recovery: "resumed" }]);
    expect(limitsReportOf({ ...base, stops: [] }).retired).toBe(false);
    // レビュー 3 回目の should-fix: 再開できる止めた行（gas の越え）が効いている間に見つかった、実施を終える理由（印のファイル）が、先に立つ。
    const masked = limitsReportOf({ ...base, stops: [{ reason: "gas_actual_over_reserved", hash: "cd".repeat(32) }], retirement: { reason: "reconciliation_mismatch_upstream_settlement", stopHash: "cd".repeat(32) } });
    expect(masked.retired).toBe(true);
    expect(masked.stops).toEqual([
      { reason: "gas_actual_over_reserved", hash: "cd".repeat(32), recovery: "retires_exercise" },
      { reason: "reconciliation_mismatch_upstream_settlement (retirement marker; found while the stop above was active)", hash: "cd".repeat(32), recovery: "retires_exercise" },
    ]);
    expect(masked.text).toContain("retired: no resume is possible with this ledger");
    // レビュー 4 回目の M2: 止める行・実施を終える印・保留の印が書けなかった時は、それが表の先に立つ。再開していない止めた行は、どれも
    // 「実施を終える」（書けなかった理由が、再開できる止めた行に隠れない）。
    const failed = limitsReportOf({ ...base, stops: [{ reason: "gas_actual_over_reserved", hash: "cd".repeat(32) }], notRecorded: "stop_not_recorded:reconciliation_mismatch_gas" });
    expect([failed.retired, failed.notRecorded, failed.stops]).toEqual([true, "stop_not_recorded:reconciliation_mismatch_gas", [{ reason: "gas_actual_over_reserved", hash: "cd".repeat(32), recovery: "retires_exercise" }]]);
    expect(failed.text.split("\n")[0]).toBe("NOT RECORDED: stop_not_recorded:reconciliation_mismatch_gas (operator hold: do not resume, do not restart; tell the owner)");
    // レビュー 5 回目の nit: 書けたことが確かめられていない時は、再開は「できない」ではなく「禁じる」と書く（道具が拒むとは限らない）。
    expect(failed.text).toContain("retired: resumption is prohibited (the retirement could not be recorded, so a later start may not refuse it)");
    expect(failed.text).not.toContain("no resume is possible");
    const heldOnly = limitsReportOf({ ...base, stops: [], notRecorded: "operator_hold_not_recorded:facilitator_not_ready" });
    // 保留の印が書けなかった時は、実施を終えたとは書かない（保留。先頭の行は出る）。
    expect([heldOnly.retired, heldOnly.notRecorded, heldOnly.text.startsWith("NOT RECORDED: operator_hold_not_recorded:facilitator_not_ready")]).toEqual([false, "operator_hold_not_recorded:facilitator_not_ready", true]);
    // 止めた行が無くても、止める行が書けなかった時は、終える側。
    expect(limitsReportOf({ ...base, stops: [], notRecorded: "stop_not_recorded:paid_without_delivery" }).retired).toBe(true);
    expect(resumable.notRecorded).toBeNull();
    // 読めない印も、終える側。
    const unreadable = limitsReportOf({ ...base, stops: [{ reason: "gas_actual_over_reserved", hash: "cd".repeat(32) }], retirement: { reason: "unreadable", stopHash: "unreadable" } });
    expect([unreadable.retired, unreadable.stops[0]!.recovery]).toEqual([true, "retires_exercise"]);
  });
});

describe("gas の予約の決め方", () => {
  const caps = { maxGasPerTransaction: 200_000n, maxGasPriceWei: 1_000_000_000n, l1ReserveWei: 1_000_000_000_000n };
  test("量は束の上限、値段は見積もりの 2 倍（束の上限まで）、L1 の分は束の予約の上限", () => {
    expect(gasCeilingsOf({ maxFeePerGas: 5_800_000n }, caps)).toEqual({ ok: true, gasLimitCeiling: 200_000n, maxFeePerGasCeilingWei: 11_600_000n, l1ReserveWei: 1_000_000_000_000n, allInWei: 200_000n * 11_600_000n + 1_000_000_000_000n });
    expect(gasCeilingsOf({ maxFeePerGas: 600_000_000n }, caps)).toMatchObject({ ok: true, maxFeePerGasCeilingWei: 1_000_000_000n });
  });
  test("見積もりが束の上限を越える・0・読めない: 始めない", () => {
    expect(gasCeilingsOf({ maxFeePerGas: 1_000_000_001n }, caps)).toEqual({ ok: false, code: "fee_over_cap" });
    expect(gasCeilingsOf({ maxFeePerGas: 0n }, caps)).toEqual({ ok: false, code: "fee_unreadable" });
    expect(gasCeilingsOf(undefined, caps)).toEqual({ ok: false, code: "fee_unreadable" });
  });
});

describe("上限の表", () => {
  test("6 つの上限を、予約・消費・未決・残りに分ける。承認の id と、再開の承認を載せる", () => {
    const report = limitsReportOf({
      limits: { maxSuccesses: 3, maxAttempts: 6, maxBuyerSignatures: 6, maxRouterSignatures: 6, maxSends: 6, maxGasSpendWei: "500000000000000" },
      counts: { purchaseAttempts: 3, successes: 1, buyerSignatures: 3, routerSignatures: 2, sends: 2, gasWei: 5_400_001_000_000n, unresolved: 3 },
      reservations: [
        { kind: "purchase", state: "unresolved" },
        { kind: "buyer_sign", state: "unresolved" },
        { kind: "gas", state: "unresolved", wei: 5_000_000_000_000n },
        { kind: "purchase", state: "open" },
        { kind: "buyer_sign", state: "open" },
      ],
      approval: { id: "approval-2", scopeSha256: "ab".repeat(32), resumesStop: "cd".repeat(32) },
      original: { approvalId: "approval-1" },
      stops: [{ reason: "gas_actual_over_reserved", hash: "cd".repeat(32) }],
    });
    expect(report.rows.map((r) => [r.limit, r.max, r.consumed, r.reserved, r.unresolved, r.remaining])).toEqual([
      ["attempts", "6", "1", "1", "1", "3"],
      ["buyer_signatures", "6", "1", "1", "1", "3"],
      ["router_signatures", "6", "2", "0", "0", "4"],
      ["sends", "6", "2", "0", "0", "4"],
      ["gas_wei", "500000000000000", "400001000000", "0", "5000000000000", "494599999000000"],
      // レビュー 1 回目の後（b5 の期待の変更）: 成功の残り = 上限 − 成功した数 − 結果の無い購入（予約・未決）。前は 2。
      ["successes", "3", "1", "1", "1", "0"],
    ]);
    expect(report.approval).toEqual({ id: "approval-2", scopeSha256: "ab".repeat(32), originalApprovalId: "approval-1", resumesStop: "cd".repeat(32) });
    expect(report.text).toContain("approval-2");
    expect(report.text).toContain("resumes");
    expect(report.text.split("\n").filter((line) => line.startsWith("|")).length).toBe(8);
  });
});

describe("記録に残す形", () => {
  test("アドレスは短くする（nonce・hash はそのまま）", () => {
    const out = JSON.stringify(abbreviated(good()));
    expect(out).not.toContain(BUYER);
    expect(out).not.toContain(GAS);
    expect(out).toContain(`${BUYER.slice(0, 6)}…${BUYER.slice(-4)}`);
    expect(out).toContain(buyerAuth.nonce);
    expect(out).toContain(SOURCE);
  });

  // レビュー 1 回目の M4: 記録には、短い形の隣に、完全なアドレス（小文字）の sha256 を置く。開き直した記録は、その sha256 で比べる。
  test("記録の形（`recorded`）: アドレスは「短い形 + 完全なアドレスの sha256」。完全なアドレスは残らない", () => {
    const out = recorded(good()) as any;
    const text = JSON.stringify(out);
    for (const address of [BUYER, GAS, ROUTER, RECIPIENT, PAY_TO]) expect(text).not.toContain(address);
    const digest = createHash("sha256").update(BUYER).digest("hex");
    expect(out.markers.buyer.authorization.from).toEqual({ short: `${BUYER.slice(0, 6)}…${BUYER.slice(-4)}`, sha256: digest });
    expect(partyOf(BUYER.toUpperCase().replace("0X", "0x"))).toEqual({ short: `${BUYER.slice(0, 6)}…${BUYER.slice(-4)}`, sha256: digest });
    // 2 回かけても同じ（開き直した記録を、もう 1 度保存する）。
    expect(recorded(out)).toEqual(out);
    // `presentedSha256` は発行の値の写しで、上流に示した証明ではないと、記録に書く。
    expect(out.delivery.v.presentedNote).toBe(PRESENTED_NOTE);
    expect(PRESENTED_NOTE).toContain("copied_from_issuance");
    expect(PRESENTED_NOTE).toContain("not_proof_of_presentation");
  });
});

// レビュー 1 回目の M6: 保存する前に、欄ごとに決まった形だけを通す。形の違う値は、決まった符号に置き換える（値そのものは残さない）。
describe("欄ごとの形の検査（`fieldOf`）", () => {
  const SECRET = `sk_live_${"Zx9".repeat(40)}`;
  test.each([
    ["hash", `0x${"aB".repeat(32)}`, `0x${"ab".repeat(32)}`, "invalid_hash"],
    ["address", `0x${"Ab".repeat(20)}`, `0x${"ab".repeat(20)}`, "invalid_address"],
    ["uint", "13000", "13000", "invalid_amount"],
    ["network", "eip155:84532", "eip155:84532", "invalid_network"],
    ["sha256", "ab".repeat(32), "ab".repeat(32), "invalid_digest"],
    ["paymentId", "0b0e7a52-6c1f-4d7e-9a53-1f2e3d4c5b6a", "0b0e7a52-6c1f-4d7e-9a53-1f2e3d4c5b6a", "invalid_payment_id"],
  ] as const)("%s: 正しい形は通す。違う形は、決まった符号", (kind, valid, expected, code) => {
    expect(fieldOf[kind](valid)).toBe(expected);
    for (const bad of [SECRET, `${valid}${SECRET}`, `${SECRET}${valid}`, ` ${valid}`, `${valid}\n`, "", 7, null, undefined, { a: SECRET }, [valid]]) {
      const out = fieldOf[kind](bad);
      expect(out, String(bad)).toBe(code);
    }
  });
  test("0 で始まる数・負の数・小数・hex の数は、額として通さない", () => {
    for (const bad of ["013000", "-1", "1.5", "0x10", "1e3", "1".repeat(79)]) expect(fieldOf.uint(bad)).toBe("invalid_amount");
    expect(fieldOf.uint("0")).toBe("0");
  });
  test("決まった語（状態）: 一覧にある語だけ。ほかは `invalid_status`", () => {
    expect(fieldOf.status("finalized", ["finalized", "canceled"])).toBe("finalized");
    for (const bad of [SECRET, "Finalized", "finalized ", "", 1, null]) expect(fieldOf.status(bad, ["finalized", "canceled"])).toBe("invalid_status");
  });
});

describe("買い手の署名器（試みごとに 1 回だけ）", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const scope = { chain: 84532, publicOrigin: "https://router.example", addresses: { buyer: "", recipient: RECIPIENT, routerSigner: ROUTER, gasSigner: GAS }, amounts: { buyerPayment: "13000", upstream: "10000", fee: "3000" }, upstream: { origin: "https://provider.test", path: "/v1/paid", payTo: PAY_TO, amount: "10000" } } as unknown as LiveScope;
  function setup(now = 1000) {
    const dir = mkdtempSync(path.join(tmpdir(), "b5-buyer-"));
    dirs.push(dir);
    const permitDir = path.join(dir, "permits");
    mkdirSync(permitDir, { mode: 0o700 });
    const key = generatePrivateKey();
    const account = privateKeyToAccount(key);
    const own = { ...scope, addresses: { ...scope.addresses, buyer: account.address.toLowerCase() } } as LiveScope;
    const stages: string[] = [];
    const one = oneShotBuyerSigner({ key, attempt: "a-1", permitDir, scope: own, usdc: USDC, nowSeconds: () => now, onStage: (stage) => stages.push(stage) });
    const typed = (patch: Record<string, unknown> = {}, domain: Record<string, unknown> = {}) => ({
      domain: { name: "USDC", version: "2", chainId: 84532, verifyingContract: USDC, ...domain },
      types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
      primaryType: "TransferWithAuthorization",
      message: { from: account.address, to: RECIPIENT, value: 13000n, validAfter: 0n, validBefore: BigInt(now + 120), nonce: `0x${"11".repeat(32)}`, ...patch },
    });
    return { permitDir, one, typed, stages, account };
  }

  test("1 回目は署名し、印に署名の身元（nonce・有効な時間）を残す。2 回目は拒む（同じ値でも）。鍵・署名は印に無い", async () => {
    const { permitDir, one, typed, stages } = setup();
    const signature = await one.signer.signTypedData(typed() as never);
    expect(signature).toMatch(/^0x[0-9a-f]{130}$/);
    expect(stages).toEqual(["marked", "signed"]);
    const marker = buyerMarkerOf(permitDir, "a-1");
    expect(marker).toMatchObject({ state: "used", authorization: { value: "13000", validAfter: "0", validBefore: "1120", nonce: `0x${"11".repeat(32)}` } });
    expect(readFileSync(path.join(permitDir, "buyer_sign.a-1.used"), "utf8")).not.toContain(signature.slice(2, 40));
    await expect(one.signer.signTypedData(typed() as never)).rejects.toMatchObject({ code: "second_signature" });
    expect(one.state()).toMatchObject({ signed: true });
  });

  test("印が先にある（前の起動が置いた・取り消した）: 署名しない", async () => {
    const { permitDir, one, typed } = setup();
    expect(revokeBuyerMarker(permitDir, "a-1")).toBe("revoked");
    await expect(one.signer.signTypedData(typed() as never)).rejects.toMatchObject({ code: "second_signature" });
    expect(one.state().signed).toBe(false);
    expect(buyerMarkerOf(permitDir, "a-1").state).toBe("revoked");
  });

  test("使った印は取り消せない", async () => {
    const { permitDir, one, typed } = setup();
    await one.signer.signTypedData(typed() as never);
    expect(revokeBuyerMarker(permitDir, "a-1")).toBe("was_used");
  });

  test.each([
    ["chain が違う", {}, { chainId: 8453 }, "chain"],
    ["contract が違う", {}, { verifyingContract: PAY_TO }, "asset"],
    ["受取先が違う", { to: PAY_TO }, {}, "pay_to"],
    ["額が違う", { value: 13001n }, {}, "amount"],
    ["払い手が違う", { from: ROUTER }, {}, "payer"],
    ["有効な時間が長すぎる", { validBefore: 1000n + 601n }, {}, "validity_window"],
    ["もう切れている", { validBefore: 1000n }, {}, "validity_window"],
    ["始まりが先すぎる", { validAfter: 1006n }, {}, "validity_window"],
  ])("署名する値が範囲と違えば署名しない・印も置かない: %s", async (_name, patch, domain, code) => {
    const { permitDir, one, typed, stages } = setup();
    await expect(one.signer.signTypedData(typed(patch, domain) as never)).rejects.toBeInstanceOf(BuyerRefusal);
    await expect(one.signer.signTypedData(typed(patch, domain) as never)).rejects.toMatchObject({ code });
    expect(buyerMarkerOf(permitDir, "a-1").state).toBe("unused");
    expect(stages).toEqual([]);
  });

  test("ほかの型の署名は拒む", async () => {
    const { one, typed } = setup();
    await expect(one.signer.signTypedData({ ...typed(), primaryType: "Permit" } as never)).rejects.toMatchObject({ code: "typed_data" });
  });

  test("印の directory が本物でなければ「読めない」（無いとは言わない）", () => {
    const { permitDir } = setup();
    writeFileSync(path.join(permitDir, "x"), "");
    expect(buyerMarkerOf(path.join(permitDir, "x"), "a-1").state).toBe("unreadable");
  });

  describe("402 の offer を、署名の前に範囲と比べる", () => {
    const offer = (patch: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => ({
      x402Version: 2,
      resource: { url: "https://router.example/x402/v1/handover/usdc" },
      accepts: [{ scheme: "exact", network: "eip155:84532", asset: USDC, amount: "13000", payTo: RECIPIENT, maxTimeoutSeconds: 120, extra: { name: "USDC", version: "2" }, ...patch }],
      ...top,
    });
    const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64");
    test("範囲どおりなら通る", () => expect(checkedOfferOf(encode(offer()), scope, USDC)).toBeUndefined());
    test.each([
      ["scheme", { scheme: "upto" }, {}, "scheme"],
      ["network", { network: "eip155:8453" }, {}, "network"],
      ["asset", { asset: PAY_TO }, {}, "asset"],
      ["受取先", { payTo: PAY_TO }, {}, "pay_to"],
      ["額", { amount: "13001" }, {}, "amount"],
      ["URL", {}, { resource: { url: "https://router.example/x402/v1/handover/other" } }, "url"],
      ["版", {}, { x402Version: 1 }, "version"],
      ["offer が 2 つ", {}, { accepts: [offer().accepts[0], offer().accepts[0]] }, "accepts"],
    ])("%s が違えば、その符号で拒む", (_name, patch, top, code) => expect(checkedOfferOf(encode(offer(patch, top)), scope, USDC)).toBe(code));
    test("読めない header は拒む", () => {
      expect(checkedOfferOf(undefined, scope, USDC)).toBe("unreadable");
      expect(checkedOfferOf("%%%", scope, USDC)).toBe("unreadable");
    });
  });
});
