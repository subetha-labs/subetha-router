/**
 * 返金の一覧（`docs/refund-design.md` §7.2・§8、タスク T-9）: 区分の表の全行、journal を読むだけの道具、7 日・90 日の印。
 */
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import type { RouterConfig } from "../../src/config.js";
import { openJournal, type Journal } from "../../src/core/journal.js";
import { classifyRefundCandidate, type RefundSibling } from "../../src/core/refund-eligibility.js";
import { EMPTY_FACTS, type AuthorizationFact, type PurchaseFacts } from "../../src/core/refund.js";
import { IntentStore } from "../../src/core/store.js";
import { listRefunds, main, recordsOf, type RefundsIo } from "../../tools/refunds.js";

const NET = "eip155:84532";
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const PAY_TO = `0x${"11".repeat(20)}`;
const PAYER = `0x${"Cd".repeat(20)}`;
const SIGNER = `0x${"ee".repeat(20)}`;
const TX = `0x${"ab".repeat(32)}`;
const TX2 = `0x${"cd".repeat(32)}`;
const KEY = `${NET}|${TX}`;
const NONCE = `0x${"01".repeat(32)}`;

const facts = (patch: Partial<PurchaseFacts> = {}): PurchaseFacts => ({ ...EMPTY_FACTS, rv: true, inboundKey: KEY, ...patch });
const authz: AuthorizationFact = { network: NET, asset: ASSET, from: SIGNER, nonce: NONCE, validBefore: "1800000300", source: "destination_authorization" };
function sibling(patch: Partial<RefundSibling> = {}): RefundSibling {
  return { paymentId: "pay-1", kind: "static", sourceRail: "x402", status: "paid_undelivered", destinationOutcome: "not_sent", source: { network: NET, asset: ASSET, amount: "1500", payTo: PAY_TO, payer: PAYER }, destinationRecorded: true, facts: facts(), ...patch };
}
const classOf = (siblings: RefundSibling[], busy = false, hasKey = true) => classifyRefundCandidate(siblings, busy ? [{ network: NET, asset: ASSET, payTo: PAY_TO }] : [], hasKey);

describe("区分の表（§8。上から順）", () => {
  test("R: 全員が終端で、送信・発行に進んでいない。受信の確認は要る", () => {
    expect(classOf([sibling()])).toEqual({ class: "R", notes: ["inbound_confirmation_required"] });
    // x402（EVM）の送信に進んだが、署名の行が無い（= 署名していない）。
    expect(classOf([sibling({ status: "dest_failed", destinationOutcome: "not_sent", facts: facts({ reachedDestination: true }) })]).class).toBe("R");
    // 署名を返す形で、発行の予約まで進まなかった。
    expect(classOf([sibling({ kind: "handover" })]).class).toBe("R");
    expect(classOf([sibling(), sibling({ paymentId: "pay-2" })]).class).toBe("R");
  });
  test("R でも、返金先の記録が無い・兄弟で食い違うなら印を出す（申告の経路に回す）", () => {
    const { payer: _omit, ...noPayer } = sibling().source;
    expect(classOf([sibling({ source: noPayer })])).toEqual({ class: "R", notes: ["inbound_confirmation_required", "no_payer_recorded"] });
    expect(classOf([sibling(), sibling({ paymentId: "pay-2", source: { ...sibling().source, payer: SIGNER } })])).toEqual({ class: "R", notes: ["inbound_confirmation_required", "payer_disagrees"] });
  });
  test.each([
    ["zUSDC の受信（burn-sale）", sibling({ sourceRail: "subetha" })],
    ["zUSDC の受信（exact）", sibling({ sourceRail: "subetha-exact" })],
    ["秘匿購入", sibling({ kind: "private" })],
  ])("範囲外: %s（届いていても、兄弟に R の形があっても）", (_name, other) => {
    expect(classOf([other])).toEqual({ class: "out_of_scope", notes: ["zusdc_or_private"] });
    expect(classOf([sibling(), { ...other, paymentId: "pay-2", status: "delivered" }]).class).toBe("out_of_scope");
  });
  test("進行中: 終端でない兄弟がある。または同じ受取先に進行中の購入がある", () => {
    expect(classOf([sibling(), sibling({ paymentId: "pay-2", status: "source_settled" })])).toEqual({ class: "in_progress", notes: ["not_terminal"] });
    expect(classOf([sibling({ status: "destination_pending" })]).class).toBe("in_progress");
    expect(classOf([sibling()], true)).toEqual({ class: "in_progress", notes: ["recipient_busy"] });
  });
  test.each([
    ["delivered", sibling({ status: "delivered", destinationOutcome: "paid" })],
    ["delivered_private は範囲外が先", sibling({ status: "delivered_private", kind: "static" })],
    ["上流に払った（outcome: paid）がデータなし", sibling({ status: "paid_undelivered", destinationOutcome: "paid" })],
  ])("N: %s", (_name, other) => {
    expect(classOf([sibling(), { ...other, paymentId: "pay-2" }])).toEqual({ class: "N", notes: ["delivered"] });
  });
  test.each([
    ["受信の鍵が作れない", [sibling()], false, "no_inbound_key"],
    ["古い行（rv なし）", [sibling({ facts: facts({ rv: false }) })], true, "legacy_row"],
    ["署名の記録がある（結果に依らない）", [sibling({ status: "dest_failed", destinationOutcome: "rejected", facts: facts({ reachedDestination: true, authorizations: [authz] }) })], true, "authorization_recorded"],
    ["署名を返す形の発行済み", [sibling({ kind: "handover", status: "credential_issued", facts: facts({ handoverReserved: true, authorizations: [{ ...authz, source: "handover_authorization" }] }) })], true, "authorization_recorded"],
    ["Solana・MPP の送信に進んだ", [sibling({ status: "unknown", destinationOutcome: "unknown", destinationRecorded: false, facts: facts({ reachedDestination: true }) })], true, "outbound_unrecorded_rail"],
    ["読めない intent", [sibling({ kind: "unreadable" })], true, "unreadable"],
    ["受信のレールを設定から引けない", [(({ sourceRail: _rail, ...rest }) => rest)(sibling())], true, "source_rail_unknown"],
    ["発行済みなのに署名の行が無い", [sibling({ kind: "handover", status: "credential_issued", facts: facts({ handoverReserved: true }) })], true, "unreadable"],
    ["上流が MPP の署名を返す形で、発行の予約まで進んだ（予約の後の失敗）", [sibling({ kind: "handover", status: "unknown", destinationOutcome: "unknown", destinationRecorded: false, facts: facts({ handoverReserved: true }), mppHandoverReserved: true })], true, "mpp_handover_reserved"],
    ["上流が MPP の署名を返す形の発行済み", [sibling({ kind: "handover", status: "credential_issued", destinationOutcome: "unknown", destinationRecorded: false, facts: facts({ handoverReserved: true }), mppHandoverReserved: true })], true, "mpp_handover_reserved"],
  ] as const)("U: %s", (_name, siblings, hasKey, note) => {
    const got = classOf([...siblings], false, hasKey);
    expect(got.class).toBe("U");
    expect(got.notes).toContain(note);
    // R の形の兄弟が居ても U のまま。
    expect(classOf([sibling({ paymentId: "pay-9" }), ...siblings], false, hasKey).class).toBe("U");
  });
  test("U: 申告だけの支払い（購入が journal に無い）", () => {
    expect(classOf([])).toEqual({ class: "U", notes: ["claim_only", "inbound_confirmation_required"] });
  });
  test("既定は U: 知らない種類・知らない状態が R に落ちない", () => {
    expect(classOf([sibling({ kind: "weird" as never })]).class).not.toBe("R");
    expect(classOf([sibling({ status: "weird" as never })]).class).toBe("in_progress");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 道具: journal を読むだけ
// ---------------------------------------------------------------------------------------------------------------------

let dir: string;
let journalPath: string;
const opened: Journal[] = [];
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "refund-list-"));
  journalPath = path.join(dir, "journal.ndjson");
});
afterEach(async () => {
  for (const journal of opened.splice(0)) await journal.close().catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});
async function load(): Promise<IntentStore> {
  const journal = await openJournal({ journalPath });
  opened.push(journal);
  return IntentStore.load(journal);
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
const CONFIG = {
  approvalTtlMs: 60_000,
  routes: { r: { routeId: "r", canonicalPath: "/v1/routes/r/resource", sourceRail: "x402", source: { amount: "1500", asset: ASSET, decimals: 6, network: NET, payTo: PAY_TO }, destination: { scheme: "exact", network: NET, asset: ASSET, payTo: SIGNER } } },
  budget: { maxPurchases: 10, buckets: [{ network: NET, asset: ASSET, maxTotal: "100000", maxPerPurchase: "5000" }] },
} as unknown as RouterConfig;

async function seed(): Promise<void> {
  const store = await load();
  // pay-1: 返せる形。pay-2: 届いた。pay-3: 送信の最中（開いたまま）。
  await store.append("pay-1", "created", created(1));
  await store.append("pay-1", "source_pending", {});
  await store.append("pay-1", "source_settled", { txRef: TX, rv: 1, payer: PAYER });
  await store.append("pay-1", "paid_undelivered", { outcome: "not_sent", reason: "quote_changed" });
  await store.append("pay-2", "created", created(2, { source: { ...created(2).source, offer: { ...created(2).source.offer, payTo: SIGNER } } }));
  await store.append("pay-2", "source_pending", {});
  await store.append("pay-2", "source_settled", { txRef: TX2, rv: 1, payer: PAYER });
  await store.append("pay-2", "destination_pending", { attempt: 1 });
  await store.append("pay-2", "delivered", { outcome: "paid", result: { ok: true } });
  for (const journal of opened.splice(0)) await journal.close();
}

describe("`list`: journal を読むだけ", () => {
  test("受信の支払いごとに 1 件。設定があれば R と N、無ければ静的な購入は U（受信のレールを引けない）", async () => {
    await seed();
    const text = await readFile(journalPath, "utf8");
    const before = await stat(journalPath);
    const settledAt = Date.parse(recordsOf(text).find((row) => row.event === "source_settled")!.at);
    const rows = listRefunds(text, CONFIG, settledAt + 3 * 86_400_000);
    expect(rows).toEqual([
      { inboundKey: KEY, paymentIds: ["pay-1"], class: "R", notes: ["inbound_confirmation_required"], network: NET, asset: ASSET, amount: "1500", payTo: PAY_TO, payer: PAYER, settledAt: expect.any(String), ageDays: 3 },
      { inboundKey: `${NET}|${TX2}`, paymentIds: ["pay-2"], class: "N", notes: ["delivered"], network: NET, asset: ASSET, amount: "1500", payTo: SIGNER, payer: PAYER, settledAt: expect.any(String), ageDays: 2 },
    ].map((row, index) => (index === 1 ? { ...row, ageDays: expect.any(Number) } : row)));
    expect(listRefunds(text, undefined, settledAt).map((row) => [row.class, row.notes])).toEqual([["U", ["source_rail_unknown"]], ["N", ["delivered"]]]);
    // 1 バイトも書いていない。lock のファイルも作らない（journal を開いていない）。
    const after = await stat(journalPath);
    expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);
    expect(await readFile(journalPath, "utf8")).toBe(text);
  });

  test("7 日を過ぎた R に印。送金済みなら印は付かない", async () => {
    await seed();
    const text = await readFile(journalPath, "utf8");
    const settledAt = Date.parse(recordsOf(text).find((row) => row.event === "source_settled")!.at);
    const day = 86_400_000;
    expect(listRefunds(text, CONFIG, settledAt + 7 * day)[0]).not.toHaveProperty("overdue");
    expect(listRefunds(text, CONFIG, settledAt + 7 * day + 1)[0]).toMatchObject({ class: "R", ageDays: 7, overdue: true });
    // N には付かない。
    expect(listRefunds(text, CONFIG, settledAt + 30 * day)[1]).not.toHaveProperty("overdue");
  });

  test("改行で終わっていない最後の 1 行は無視する。途中の壊れた行は失敗（黙って飛ばさない）", async () => {
    await seed();
    const text = await readFile(journalPath, "utf8");
    const whole = listRefunds(text, CONFIG, 0);
    expect(listRefunds(`${text}{"seq":99,"at":"2026-01-01T00:00:00.000Z","paymentId":"pay-1","event":"refund_pl`, CONFIG, 0)).toEqual(whole);
    const lines = text.split("\n");
    expect(() => recordsOf([lines[0], "not json", ...lines.slice(1)].join("\n"))).toThrow(/line 2 is not JSON/);
    expect(() => recordsOf(`${JSON.stringify({ seq: 1 })}\n`)).toThrow(/line 1 is not a journal row/);
    expect(recordsOf("")).toEqual([]);
  });

  test("連番は Router の読み込みと同じ: 行の欠け・重複・入れ替え・空行は失敗（欠けた行から「署名していない」と読まない）", async () => {
    const store = await load();
    await store.append("pay-1", "created", created(1));
    await store.append("pay-1", "source_pending", {});
    await store.append("pay-1", "source_settled", { txRef: TX, rv: 1, payer: PAYER });
    await store.append("pay-1", "destination_pending", { attempt: 1 });
    await store.append("pay-1", "destination_authorization", { network: NET, asset: ASSET, from: SIGNER, nonce: NONCE, validBefore: "1800000300", attempt: 1 });
    await store.append("pay-1", "unknown", { outcome: "unknown", reason: "destination_unknown" });
    for (const journal of opened.splice(0)) await journal.close();
    const text = await readFile(journalPath, "utf8");
    const lines = text.split("\n").slice(0, -1);
    expect(lines.map((line) => (JSON.parse(line) as { event: string }).event)).toEqual(["created", "source_pending", "source_settled", "destination_pending", "destination_authorization", "unknown"]);
    // そろっていれば U（署名の記録がある）。
    expect(listRefunds(text, CONFIG, 0).map((row) => [row.class, row.notes])).toEqual([["U", ["authorization_recorded"]]]);
    const join = (rows: string[]): string => `${rows.join("\n")}\n`;
    // 署名の記録の行を抜いた journal は R に見えてしまう: 連番で止める。
    expect(() => listRefunds(join([...lines.slice(0, 4), lines[5]!]), CONFIG, 0)).toThrow(/line 5 has seq 6, expected 5/);
    expect(() => listRefunds(join([...lines.slice(0, 5), lines[4]!, lines[5]!]), CONFIG, 0)).toThrow(/has seq 5, expected 6/);
    expect(() => listRefunds(join([lines[1]!, lines[0]!, ...lines.slice(2)]), CONFIG, 0)).toThrow(/line 1 has seq 2, expected 1/);
    expect(() => listRefunds(join([...lines.slice(0, 3), "", ...lines.slice(3)]), CONFIG, 0)).toThrow(/line 4 is not JSON/);
    expect(() => listRefunds(join(lines.slice(1)), CONFIG, 0)).toThrow(/expected 1/);
  });

  test("受信の settle の結果が不明のまま終わった購入は U（入金を確かめる）。settle の最中は進行中。settle しなかったと確定した購入は出さない", async () => {
    const store = await load();
    for (const n of [1, 2, 3, 4]) {
      await store.append(`pay-${n}`, "created", created(n));
      if (n !== 4) await store.append(`pay-${n}`, "source_pending", {});
    }
    await store.append("pay-1", "unknown", { outcome: "none", reason: "source_settle_unknown" });
    await store.append("pay-3", "source_failed", { outcome: "not_sent", reason: "verify_failed" });
    const env = { policy: "manual" as const, sourceRailOf: () => "x402", recipients: [] };
    expect(store.refundCandidates(env).map((row) => [row.paymentIds, row.class, row.notes])).toEqual([
      [["pay-1"], "U", ["inbound_settle_unknown", "no_inbound_key"]],
      [["pay-2"], "in_progress", ["not_terminal"]],
    ]);
    expect(store.refundCandidates(env)[0]).toMatchObject({ amount: "1500", payTo: PAY_TO, network: NET, asset: ASSET, pendingAt: expect.any(String) });
    expect(store.refundCandidates(env)[0]).not.toHaveProperty("inboundKey");
    // zUSDC の受信は範囲外のまま。
    expect(store.refundCandidates({ ...env, sourceRailOf: () => "subetha-exact" }).map((row) => row.class)).toEqual(["out_of_scope", "out_of_scope"]);
    // 止まった Router の journal から読んでも同じ（中断した購入を `unknown` に確定しないので、pay-2 は進行中のまま）。
    for (const journal of opened.splice(0)) await journal.close();
    const rows = listRefunds(await readFile(journalPath, "utf8"), CONFIG, Date.now() + 86_400_000);
    expect(rows.map((row) => [row.paymentIds, row.class])).toEqual([[["pay-1"], "U"], [["pay-2"], "in_progress"]]);
    expect(rows[0]).toMatchObject({ ageDays: 1 });
  });

  test("途中で止まった購入は進行中（`unknown` に確定しない）。返金の行は状態として出る。申告だけの支払いは U", async () => {
    const store = await load();
    await store.append("pay-1", "created", created(1));
    await store.append("pay-1", "source_pending", {});
    await store.append("pay-1", "source_settled", { txRef: TX, rv: 1, payer: PAYER });
    await store.append("pay-1", "destination_pending", { attempt: 1 });
    expect(await store.recordInboundClaim({ network: NET, asset: ASSET, payTo: PAY_TO, tx: TX2, reason: "verification_failed", rail: "mpp" })).toBe("recorded");
    const planned = await store.planRefund(
      { inboundKey: `${NET}|${TX2}`, to: PAYER, amount: "1500", asset: ASSET, network: NET, reason: "claim", evidence: { inbound: { block: { number: "1", hash: "0xab" }, amount: "1500", payTo: PAY_TO, tx: TX2, asset: ASSET, from: PAYER } } },
      { policy: "manual", sourceRailOf: () => "x402", recipients: [{ network: NET, asset: ASSET, payTo: PAY_TO }] },
    );
    // pay-1 が同じ受取先で進行中なので、予定は通らない（一覧も同じ理由を出す）。
    expect(planned).toEqual({ ok: false, code: "recipient_busy" });
    for (const journal of opened.splice(0)) await journal.close();
    const text = await readFile(journalPath, "utf8");
    const now = Date.parse(recordsOf(text).at(-1)!.at);
    const rows = listRefunds(text, CONFIG, now + 91 * 86_400_000);
    expect(rows.map((row) => [row.paymentIds, row.class, row.notes])).toEqual([
      [["pay-1"], "in_progress", ["not_terminal"]],
      [[], "U", ["claim_only", "inbound_confirmation_required"]],
    ]);
    expect(rows[1]).toMatchObject({ inboundKey: `${NET}|${TX2}`, claimWindowPassed: true });
    expect(rows[1]).not.toHaveProperty("amount");
  });
});

describe("CLI", () => {
  function io(patch: Partial<RefundsIo> = {}): { io: RefundsIo; out: string[]; err: string[]; calls: { url: string; init: RequestInit }[] } {
    const out: string[] = [];
    const err: string[] = [];
    const calls: { url: string; init: RequestInit }[] = [];
    const base: RefundsIo = {
      read: () => "",
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      env: { ROUTER_REFUND_OPERATOR_TOKEN: "t".repeat(32) },
      nowMs: () => 0,
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch,
    };
    return { io: { ...base, ...patch }, out, err, calls };
  }

  test("list: 1 件 1 行の JSON。--class で絞る。引数が足りなければ 2", async () => {
    await seed();
    const text = await readFile(journalPath, "utf8");
    const files: Record<string, string> = { j: text, c: JSON.stringify({ router: CONFIG }) };
    const h = io({ read: (file) => files[file]! });
    expect(await main(["list", "--journal", "j", "--config", "c"], h.io)).toBe(0);
    expect(h.out.map((line) => (JSON.parse(line) as { class: string }).class)).toEqual(["R", "N"]);
    h.out.length = 0;
    expect(await main(["list", "--journal", "j", "--config", "c", "--class", "R"], h.io)).toBe(0);
    expect(h.out).toHaveLength(1);
    expect(await main(["list"], h.io)).toBe(2);
    expect(await main(["list", "--journal", "j", "--class", "X"], h.io)).toBe(2);
    expect(await main(["nope"], h.io)).toBe(2);
    expect(h.calls).toEqual([]);
  });

  test("JSON として読めない入力: 失敗の文言は固定で、入力の中身を含まない。運用者の口へは送らない", async () => {
    const secret = "0xSECRETFRAGMENT";
    const files: Record<string, string> = { req: `{"to": ${secret}`, ev: `[${secret}`, c: `{${secret}`, j: "" };
    const h = io({ read: (file) => files[file]! });
    const failures: string[] = [];
    for (const argv of [
      ["plan", "--port", "8601", "--request", "req"],
      ["cancel", "--port", "8601", "--refund", "id-1", "--evidence", "ev"],
      ["list", "--journal", "j", "--config", "c"],
    ]) {
      failures.push(await main(argv, h.io).then(() => "no error", (error: unknown) => (error as Error).message));
    }
    expect(failures).toEqual(["the request file is not valid JSON", "the evidence file is not valid JSON", "the config file is not valid JSON"]);
    expect(failures.join(" ")).not.toContain("SECRET");
    expect(h.calls).toEqual([]);
  });

  test("plan・signed・sent・cancel・candidates は 127.0.0.1 の運用者の口へ、token を付けて送る", async () => {
    const files: Record<string, string> = { req: JSON.stringify({ inboundKey: KEY }), ev: JSON.stringify({ notSettled: "x" }) };
    const h = io({ read: (file) => files[file]! });
    expect(await main(["candidates", "--port", "8601"], h.io)).toBe(0);
    expect(await main(["plan", "--port", "8601", "--request", "req"], h.io)).toBe(0);
    expect(await main(["signed", "--port", "8601", "--refund", "id-1"], h.io)).toBe(0);
    expect(await main(["sent", "--port", "8601", "--refund", "id-1", "--tx", "0xdd"], h.io)).toBe(0);
    expect(await main(["cancel", "--port", "8601", "--refund", "id-1"], h.io)).toBe(0);
    expect(await main(["cancel", "--port", "8601", "--refund", "id-1", "--evidence", "ev"], h.io)).toBe(0);
    expect(h.calls.map((call) => [call.init.method, call.url, call.init.body === undefined ? undefined : JSON.parse(String(call.init.body))])).toEqual([
      ["GET", "http://127.0.0.1:8601/operator/refunds/candidates", undefined],
      ["POST", "http://127.0.0.1:8601/operator/refunds/plan", { inboundKey: KEY }],
      ["POST", "http://127.0.0.1:8601/operator/refunds/signed", { refundId: "id-1" }],
      ["POST", "http://127.0.0.1:8601/operator/refunds/sent", { refundId: "id-1", txRef: "0xdd" }],
      ["POST", "http://127.0.0.1:8601/operator/refunds/cancel", { refundId: "id-1" }],
      ["POST", "http://127.0.0.1:8601/operator/refunds/cancel", { refundId: "id-1", evidence: { notSettled: "x" } }],
    ]);
    for (const call of h.calls) {
      expect((call.init.headers as Record<string, string>)["authorization"]).toBe(`Bearer ${"t".repeat(32)}`);
      expect(call.init.redirect).toBe("error");
    }
    expect(h.out).toHaveLength(6);
  });

  test("拒否（409）は 1。口が答えなければ 1。token・port・引数が無ければ 2 で、何も送らない", async () => {
    const refused = io({ fetch: (async () => new Response(JSON.stringify({ ok: false, code: "wrong_state" }), { status: 409 })) as unknown as typeof fetch });
    expect(await main(["signed", "--port", "8601", "--refund", "id-1"], refused.io)).toBe(1);
    expect(refused.out).toEqual([JSON.stringify({ ok: false, code: "wrong_state" })]);
    const down = io({
      fetch: (async () => {
        throw new Error("ECONNREFUSED secret");
      }) as unknown as typeof fetch,
    });
    expect(await main(["signed", "--port", "8601", "--refund", "id-1"], down.io)).toBe(1);
    expect(down.err.join("")).not.toContain("secret");
    const none = io({ env: {} });
    expect(await main(["signed", "--port", "8601", "--refund", "id-1"], none.io)).toBe(2);
    for (const argv of [["signed", "--refund", "id-1"], ["signed", "--port", "0", "--refund", "id-1"], ["signed", "--port", "8601"], ["sent", "--port", "8601", "--refund", "id-1"], ["plan", "--port", "8601"], ["signed", "--port", "evil.test:80", "--refund", "x"]]) {
      expect(await main(argv, none.io), argv.join(" ")).toBe(2);
    }
    expect(none.calls).toEqual([]);
  });
});
