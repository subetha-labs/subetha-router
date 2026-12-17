/**
 * 買い手に見せる受信レグの状態（記録 §6 の表、タスク P-T5c）: 印のある注文の写し（`handoverViewOf`）と入口の応答（`handoverResponseOf`）は、
 * 表の 1 つの関数（`sourceDisclosureOf` → `maySaySettled`）だけで「決済済み」と言うかを決める。外れ・格上げ・受け付けだけ・失われた決着・
 * 確定した支払いだけの注文は、成功の `PAYMENT-RESPONSE` も領収（`source`）も持たない。表の全ての状態で、応答と診断に秘密・URL・署名が出ない。
 */
import { describe, expect, test } from "vitest";

import { handoverViewOf } from "../../src/core/handover.js";
import type { HandoverDisclosure, HandoverPaymentView, HandoverPurchaseResult } from "../../src/core/handover-types.js";
import { maySaySettled, sourceDisclosureOf, type SourceDisclosure } from "../../src/core/mainnet-records.js";
import type { IntentStore } from "../../src/core/store.js";
import { handoverResponseOf } from "../../src/http/handover-entry.js";
import { URL_A, blockHashOf, happyTo, inclusionOf, pid, r, replay, type Row } from "./mainnet-signing-helpers.js";

const reconciled = (n: number, outcome: string, inclusion?: Record<string, string>): Row =>
  r(n, "source_reconciled", { outcome, finalizedAnchor: { number: "500", hash: blockHashOf("final") }, ...(inclusion === undefined ? {} : { inclusion }) });

/** 表の全ての状態を、行の列から作る（1 つの状態に 1 つ以上の列）。 */
const CASES: ReadonlyArray<{ readonly name: string; readonly rows: readonly Row[]; readonly expected: SourceDisclosure }> = [
  { name: "作っただけ", rows: happyTo(1, "created"), expected: "not_settled" },
  { name: "束縛だけ", rows: happyTo(1, "source_credential_bound"), expected: "not_settled" },
  { name: "決済中", rows: happyTo(1, "source_pending"), expected: "unresolved" },
  { name: "受け付けただけ", rows: happyTo(1, "source_acknowledged"), expected: "unresolved" },
  { name: "決済済み", rows: happyTo(1, "source_settled"), expected: "settled" },
  { name: "発行済み", rows: happyTo(1, "handover_issued"), expected: "settled" },
  { name: "確定済み", rows: [...happyTo(1, "source_settled"), reconciled(1, "finalized", inclusionOf(1, 0))], expected: "settled_finalized" },
  { name: "外れた", rows: [...happyTo(1, "source_settled"), r(1, "source_displaced", { lost: inclusionOf(1, 0) })], expected: "unresolved" },
  { name: "外れた（発行の後）", rows: [...happyTo(1, "handover_issued"), r(1, "source_displaced", { lost: inclusionOf(1, 0) })], expected: "unresolved" },
  { name: "付け替えた", rows: [...happyTo(1, "source_settled"), r(1, "source_displaced", { lost: inclusionOf(1, 0) }), r(1, "source_realiased", { inclusion: inclusionOf(1, 1), previous: inclusionOf(1, 0) })], expected: "settled" },
  { name: "外れ → 付け替え → 確定", rows: [...happyTo(1, "source_settled"), r(1, "source_displaced", { lost: inclusionOf(1, 0) }), r(1, "source_realiased", { inclusion: inclusionOf(1, 1), previous: inclusionOf(1, 0) }), reconciled(1, "finalized", inclusionOf(1, 1))], expected: "settled_finalized" },
  { name: "失われた決着（発行の後）", rows: [...happyTo(1, "handover_issued"), reconciled(1, "unused_after_expiry")], expected: "settlement_lost" },
  { name: "外れた後に別の位置で確定（外れたまま）", rows: [...happyTo(1, "source_settled"), r(1, "source_displaced", { lost: inclusionOf(1, 0) }), reconciled(1, "finalized", inclusionOf(1, 1))], expected: "unresolved" },
  { name: "決済済みで格上げ", rows: [...happyTo(1, "source_settled"), r(1, "source_reconcile_escalated", { reason: "search_not_found" })], expected: "unresolved" },
  { name: "失われた決着", rows: [...happyTo(1, "source_settled"), reconciled(1, "unused_after_expiry")], expected: "settlement_lost" },
  { name: "失われた決着（取り消し）", rows: [...happyTo(1, "source_settled"), reconciled(1, "canceled")], expected: "settlement_lost" },
  { name: "確定した支払いだけ（受け付けの後）", rows: [...happyTo(1, "source_acknowledged"), reconciled(1, "paid_finalized", inclusionOf(1, 0))], expected: "paid_not_issued" },
  { name: "確定した支払いだけ（束縛の後）→ 閉じた", rows: [...happyTo(1, "source_credential_bound"), reconciled(1, "paid_finalized", inclusionOf(1, 0)), r(1, "handover_closed", { reason: "reconciled_without_settlement" })], expected: "paid_not_issued" },
  { name: "使われずに期限 → 閉じた", rows: [...happyTo(1, "source_credential_bound"), reconciled(1, "unused_after_expiry"), r(1, "handover_closed", { reason: "reconciled_without_settlement" })], expected: "not_settled" },
  { name: "期限で閉じた", rows: [...happyTo(1, "source_credential_bound"), r(1, "handover_closed", { reason: "expired_unsettled" })], expected: "not_settled" },
  { name: "拒まれた", rows: [...happyTo(1, "source_credential_bound"), r(1, "source_failed", { outcome: "not_sent", reason: "verify_failed" })], expected: "not_settled" },
];

const ALL_STATUSES: readonly SourceDisclosure[] = ["not_settled", "unresolved", "settled", "settled_finalized", "settlement_lost", "paid_not_issued"];
const DISCLOSURES: readonly HandoverDisclosure[] = [];

/** 写しを包む応答の全ての種類（入口が写しを載せるもの）。 */
function resultsOf(view: HandoverPaymentView): HandoverPurchaseResult[] {
  return [
    { kind: "paid_no_credential", view, disclosures: DISCLOSURES },
    { kind: "payment_unresolved", view, disclosures: DISCLOSURES },
    { kind: "payment_not_completed", view, reason: "settlement_lost", disclosures: DISCLOSURES },
    { kind: "credential_conflict", view },
    { kind: "handover_credential_unavailable", view },
    { kind: "handover_credential_expired", view },
  ] as unknown as HandoverPurchaseResult[];
}

function headerNames(headers: Record<string, string> | undefined): string[] {
  return Object.keys(headers ?? {}).map((name) => name.toLowerCase());
}

/**
 * 応答に出てはいけないもの: 買い手自身の注文の URL（写しの `handover.upstream.url`。注文を知る者だけが引ける、今までの写しの欄）以外の URL
 * （RPC・facilitator）、署名の値（65 バイトの hex・`signature` の欄。発行の写しのヘッダの名前 `PAYMENT-SIGNATURE` は値ではない）、鍵らしい語、
 * ファイルのパス。買い手の URL は、ちょうどその値の 1 か所だけを取り除いてから調べる。
 */
const FORBIDDEN = [/https?:\/\//i, /0x[0-9a-f]{130}/i, /"signature"/i, /private/i, /secret/i, /token/i, /\/Users\//, /\/home\//, /\.ndjson/, /checkpoint/i, /rpc/i, /facilitator/i];
const withoutBuyerUrl = (text: string): string => text.replace(`"url":"${URL_A}"`, `"url":"<buyer>"`);

function storeOf(rows: readonly Row[]): IntentStore {
  return replay(rows);
}

describe("表の 1 つの関数", () => {
  test.each(CASES)("$name → $expected", ({ rows, expected }) => {
    const store = storeOf(rows);
    expect(store.sourceDisclosureFor(pid(1))).toBe(expected);
  });

  test("表の全ての状態を、上の列で作っている（増えたら列を足す）", () => {
    expect(new Set(CASES.map((entry) => entry.expected))).toEqual(new Set(ALL_STATUSES));
  });

  test("決済済みと言ってよいのは settled・settled_finalized だけ", () => {
    for (const status of ALL_STATUSES) expect(maySaySettled(status)).toBe(status === "settled" || status === "settled_finalized");
    void sourceDisclosureOf;
  });
});

describe("写しと入口の応答", () => {
  test.each(CASES)("$name: 領収と成功の PAYMENT-RESPONSE は、言ってよい時だけ。秘密・URL・署名を出さない", ({ rows, expected }) => {
    const store = storeOf(rows);
    const intent = store.byPaymentId(pid(1))!;
    const marked = store.markedViewFactsFor(pid(1))!;
    const view = handoverViewOf(intent, Date.parse("2026-12-17T00:00:00.000Z"), marked);
    expect(view.sourceDisclosure).toBe(expected);
    const may = maySaySettled(expected);
    // 領収の取引は今の取り込み（付け替えの後は新しい取引。決済の行の取引ではない）。
    const current = store.markedOrderOf(pid(1))?.alias?.txRef;
    expect(view.source !== undefined).toBe(may && typeof current === "string");
    expect(view.legs.source === "settled").toBe(may && typeof current === "string");
    if (view.source !== undefined) expect(view.source.txRef).toBe(current);
    // 決済済みと言ってよくない注文の公開の状態に「払った」の語を使わない。
    if (!may) expect(["paid", "paid_data_unavailable"]).not.toContain(view.status);
    for (const result of resultsOf(view)) {
      const response = handoverResponseOf(result);
      const names = headerNames(response.headers);
      if (!may) expect(names).not.toContain("payment-response");
      if (may && names.includes("payment-response")) {
        const receipt = JSON.parse(Buffer.from(response.headers!["payment-response"]!, "base64").toString("utf8")) as { transaction: string };
        expect(receipt.transaction).toBe(current);
      }
      if (!may) expect(["paid", "paid_data_unavailable"]).not.toContain((response.body as Record<string, unknown>)["status"]);
      expect(names).not.toContain("payment-required");
      const text = withoutBuyerUrl(JSON.stringify({ body: response.body, headers: response.headers }));
      for (const pattern of FORBIDDEN) expect(text, `${result.kind} leaks ${String(pattern)}`).not.toMatch(pattern);
      // 本文の受信の状態は表の語（決済済みでない注文の写しに、領収の欄が無い）。
      const body = response.body as Record<string, unknown>;
      expect(body["sourceDisclosure"]).toBe(expected);
      if (!may) expect(body["source"]).toBeUndefined();
    }
  });

  test("印の無い（testnet の）注文の写しは今までどおり（表の欄を持たず、取り込みの hash があれば決済済み）", () => {
    const store = storeOf(happyTo(1, "source_settled"));
    const intent = store.byPaymentId(pid(1))!;
    const view = handoverViewOf(intent, Date.now());
    expect(view.sourceDisclosure).toBeUndefined();
    expect(view.legs.source).toBe("settled");
    expect(headerNames(handoverResponseOf({ kind: "paid_no_credential", view, disclosures: DISCLOSURES } as unknown as HandoverPurchaseResult).headers)).toContain("payment-response");
  });
});
