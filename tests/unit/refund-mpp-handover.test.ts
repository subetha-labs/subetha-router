/**
 * 返金 × 上流が MPP の受け渡し（`docs/handover-mpp-upstream-tasks.md` M-T11、要件 AC-M10・FR-M15、設計 `docs/handover-mpp-upstream-design.md` §7）。
 *
 * - never R: 発行の予約まで進んだ MPP の注文（`mppHandoverReserved`）の兄弟が 1 件でもあれば、一覧は U、返金の予定は `mpp_handover_reserved`。どの根拠でも外せない
 * - store が印を付ける範囲: 予約・署名の前の記録・発行のどれか。予約の前に終わった MPP の注文は印なし（x402 と同じ）。x402 の注文には付けない
 * - hold at authorization: 返金の保留中は、署名の前の記録を書かない（`held`）。core は鍵を呼ばず `unknown` で終わる
 * - 開示: 方針 `manual` の配備でも、MPP の入口は `handoverDisclosuresOf(pay, "mpp")` のまま（手作業の返金の文は混ざらない）
 *
 * 純粋な関数・実 journal（一時ファイル）・core の harness（偽物は rail と時計だけ）。鍵・資金・ネットワークは使わない。
 */
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { HANDOVER_DISCLOSURES, HANDOVER_MANUAL_REFUND_DISCLOSURE, createHandoverCore, handoverDisclosuresOf } from "../../src/core/handover.js";
import type { HandoverCore } from "../../src/core/handover-types.js";
import { openJournal, type Journal } from "../../src/core/journal.js";
import { classifyRefundCandidate, decideRefund, type RefundContext, type RefundSibling } from "../../src/core/refund-eligibility.js";
import { EMPTY_FACTS, type AuthorizationFact, type PurchaseFacts } from "../../src/core/refund.js";
import { HANDOVER_TEMPO_AUTHORIZATION_EVENT, IntentStore, handoverBindingOf, handoverCreatedPatch, type HandoverCreatedInput, type RefundEnv } from "../../src/core/store.js";
import { HANDOVER_TEMPO_ABSENT_FIELDS, type HandoverTempoAuthorizationRecord, type PreparedTempoTransfer, type SignTempoOptions, type SignTempoOutcome } from "../../src/ports/handover-outbound.js";
import { HANDOVER_REFUND_SCOPE_DISCLOSURE, allHandoverDisclosuresOf } from "../../src/http/handover-entry.js";
import { REFUND_POLICY_MPP_HANDOVER_TERM, REFUND_POLICY_TERMS, refundPolicyListingOf, routeListBody } from "../../src/http/projection.js";
import { listRefunds } from "../../tools/refunds.js";
import { ORDER_A, ORDER_B, PROVIDER_PAY_TO, URL_A, makeWorkDir, presentedFor, removeWorkDir } from "./handover-core-helpers.js";
import { USDC_MPP_ENTRY, ZUSDC_MPP_ENTRY, mppCreatedPatch, openMppHarness, type MppHarness } from "./handover-mpp-core-helpers.js";

const NET = "eip155:84532";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const PAY_TO = `0x${"11".repeat(20)}`;
const PAYER = `0x${"Cd".repeat(20)}`;
const SIGNER = `0x${"ee".repeat(20)}`;
const TX = `0x${"ab".repeat(32)}`;
const TX2 = `0x${"cd".repeat(32)}`;
const KEY = `${NET}|${TX}`;
const KEY2 = `${NET}|${TX2}`;
const NONCE = `0x${"01".repeat(32)}`;
const BLOCK = { number: "123", hash: `0x${"be".repeat(32)}` };
const MANUAL_ID = HANDOVER_MANUAL_REFUND_DISCLOSURE.id;

// ---------------------------------------------------------------------------------------------------------------------
// 純粋な関数: classifyRefundCandidate・decideRefund
// ---------------------------------------------------------------------------------------------------------------------

const facts = (patch: Partial<PurchaseFacts> = {}): PurchaseFacts => ({ ...EMPTY_FACTS, rv: true, inboundKey: KEY, ...patch });
const authz: AuthorizationFact = { network: NET, asset: USDC, from: SIGNER, nonce: NONCE, validBefore: "1800000300", source: "handover_authorization" };
function sibling(patch: Partial<RefundSibling> = {}): RefundSibling {
  return { paymentId: "pay-1", kind: "static", sourceRail: "x402", status: "paid_undelivered", destinationOutcome: "not_sent", source: { network: NET, asset: USDC, amount: "1500", payTo: PAY_TO, payer: PAYER }, destinationRecorded: true, facts: facts(), ...patch };
}

/** 終端の状態ごとの、署名を返す形の注文（発行の予約まで進んだ）。発行済みは署名の行も持つ（印が無ければ根拠で通る形）。 */
const TERMINALS: readonly [string, Partial<RefundSibling>][] = [
  ["unknown（予約の後の失敗）", { status: "unknown", destinationOutcome: "unknown", facts: facts({ handoverReserved: true }) }],
  ["paid_undelivered", { status: "paid_undelivered", destinationOutcome: "not_sent", facts: facts({ handoverReserved: true }) }],
  ["credential_issued", { status: "credential_issued", destinationOutcome: "unknown", facts: facts({ handoverReserved: true, authorizations: [authz] }) }],
];
const handoverSibling = (base: Partial<RefundSibling>, reserved: boolean, patch: Partial<RefundSibling> = {}): RefundSibling =>
  sibling({ kind: "handover", destinationRecorded: false, ...base, ...(reserved ? { mppHandoverReserved: true } : {}), ...patch });

const UNUSED_EXPIRY = { network: NET, asset: USDC, from: SIGNER, nonce: NONCE, result: "unused_after_expiry", block: { ...BLOCK, time: "1800000300" } };
const UNUSED_CANCELLED = { network: NET, asset: USDC, from: SIGNER, nonce: NONCE, result: "cancelled_without_transfer", block: BLOCK };
const OUTBOUND = { paymentId: "pay-1", basis: "Tempo nonce key history: no transfer from the Router key for this order" };
const LEGACY = { basis: "row written by the current version" };
const PAYER_BASIS = { from: PAYER, basis: "payer of the inbound transfer" };
const ALL_EVIDENCE = { unused: [UNUSED_EXPIRY, UNUSED_CANCELLED], outbound: [OUTBOUND, { ...OUTBOUND, paymentId: "pay-2" }], legacy: LEGACY, payer: PAYER_BASIS };

const evidence = (patch: Record<string, unknown> = {}) => ({ inbound: { block: BLOCK, amount: "1500", payTo: PAY_TO }, ...patch });
const request = (patch: Record<string, unknown> = {}) => ({ inboundKey: KEY, paymentId: "pay-1", to: PAYER, amount: "1500", asset: USDC, network: NET, reason: "not_sent", evidence: evidence(), ...patch });
const context = (siblings: RefundSibling[]): RefundContext => ({ policy: "manual", siblings, held: false, claimRecorded: false, inProgress: [], activePurchases: 0, knownRecipients: [], unindexedSettlements: [] });

describe("never R（純粋な関数、AC-M10）: 予約まで進んだ MPP の注文は、一覧で U、予定はどの根拠でも mpp_handover_reserved", () => {
  test.each(TERMINALS)("never R: %s → 一覧は U（mpp_handover_reserved）", (_name, base) => {
    const got = classifyRefundCandidate([handoverSibling(base, true)], [], true);
    expect(got.class).toBe("U");
    expect(got.notes).toContain("mpp_handover_reserved");
  });

  const variants: [string, Record<string, unknown>][] = [
    ["根拠なし", {}],
    ["unused（期限の後の未使用）", { unused: [UNUSED_EXPIRY] }],
    ["unused（送金なしの取り消し）", { unused: [UNUSED_CANCELLED] }],
    ["unused（両方）", { unused: [UNUSED_EXPIRY, UNUSED_CANCELLED] }],
    ["outbound（その購入の名前）", { outbound: [OUTBOUND] }],
    ["legacy", { legacy: LEGACY }],
    ["payer", { payer: PAYER_BASIS }],
    ["全部", ALL_EVIDENCE],
  ];
  test.each(variants)("never R: 根拠 %s を付けても mpp_handover_reserved（どの終端でも）", (_name, patch) => {
    for (const [status, base] of TERMINALS) {
      expect(decideRefund(request({ evidence: evidence(patch) }), context([handoverSibling(base, true)])), status).toEqual({ ok: false, code: "mpp_handover_reserved" });
    }
  });

  test("対照（印なし）: 印だけを外した同じ兄弟は、全部の根拠で通る。発行の前の終端は根拠なしでも通り、一覧は R", () => {
    for (const [status, base] of TERMINALS) {
      expect(decideRefund(request({ evidence: evidence(ALL_EVIDENCE) }), context([handoverSibling(base, false)])).ok, status).toBe(true);
      expect(handoverSibling(base, false)).not.toHaveProperty("mppHandoverReserved");
    }
    for (const [status, base] of TERMINALS.slice(0, 2)) {
      expect(decideRefund(request(), context([handoverSibling(base, false)])).ok, status).toBe(true);
      expect(classifyRefundCandidate([handoverSibling(base, false)], [], true), status).toEqual({ class: "R", notes: ["inbound_confirmation_required"] });
    }
    // `false` の印は印なしと同じ（`true` の時だけ断る）。
    expect(decideRefund(request(), context([handoverSibling(TERMINALS[0]![1], false, { mppHandoverReserved: false })])).ok).toBe(true);
  });

  test("never R: 返せる兄弟と同じ受信の支払いに MPP の兄弟が 1 件でもあれば、どちらを対象にしても断る。一覧も U", () => {
    const plain = sibling({ paymentId: "pay-2" });
    for (const [status, base] of TERMINALS) {
      const reserved = handoverSibling(base, true);
      const siblings = [plain, reserved];
      for (const paymentId of ["pay-1", "pay-2"]) {
        expect(decideRefund(request({ paymentId, evidence: evidence(ALL_EVIDENCE) }), context(siblings)), `${status} ${paymentId}`).toEqual({ ok: false, code: "mpp_handover_reserved" });
      }
      const got = classifyRefundCandidate(siblings, [], true);
      expect(got.class, status).toBe("U");
      expect(got.notes, status).toContain("mpp_handover_reserved");
      // 対照: 返せる兄弟だけなら通る。
      expect(decideRefund(request({ paymentId: "pay-2" }), context([plain])).ok).toBe(true);
    }
  });

  // レビュー R-i M1: 「常に U」は、他のどの区分より先（対象外・進行中・受取先が使用中・提供済みと組でも U）。
  const precedence: [string, RefundSibling[], RefundContext["inProgress"], string][] = [
    ["zUSDC で払った MPP の注文（印なしなら out_of_scope）", [handoverSibling(TERMINALS[0]![1], true, { sourceRail: "subetha-exact" })], [], "out_of_scope"],
    ["予約の直後で終端でない（印なしなら in_progress）", [handoverSibling({ status: "source_settled", destinationOutcome: "unknown", facts: facts({ handoverReserved: true }) }, true)], [], "in_progress"],
    ["同じ受取先に進行中の購入がある（印なしなら in_progress）", [handoverSibling(TERMINALS[0]![1], true)], [{ network: NET, asset: USDC, payTo: PAY_TO }], "in_progress"],
    ["提供済みの兄弟と組（印なしなら N）", [sibling({ paymentId: "pay-2", status: "delivered", destinationOutcome: "paid" }), handoverSibling(TERMINALS[0]![1], true)], [], "N"],
    ["秘匿購入の兄弟と組（印なしなら out_of_scope）", [sibling({ paymentId: "pay-2", kind: "private" }), handoverSibling(TERMINALS[0]![1], true)], [], "out_of_scope"],
  ];
  test.each(precedence)("never R: %s → 印があれば U（mpp_handover_reserved）が先", (_name, siblings, inProgress, without) => {
    expect(classifyRefundCandidate(siblings, inProgress, true)).toEqual({ class: "U", notes: ["mpp_handover_reserved"] });
    // 対照: 印だけを外すと、元の区分。
    const unmarked = siblings.map(({ mppHandoverReserved: _dropped, ...rest }) => rest as RefundSibling);
    expect(classifyRefundCandidate(unmarked, inProgress, true).class).toBe(without);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// store: 行の事実から印を付ける
// ---------------------------------------------------------------------------------------------------------------------

const TEMPO = "eip155:42431";
const PATH_USD = "0x20c0000000000000000000000000000000000000";
const SENDER = "0x1111111111111111111111111111111111111111";
const RECIPIENT = "0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1";
const URL = "https://provider.test/v1/paid?x=1";
const GEN = "0123456789abcdef0123456789abcdef";
const TERMS = `sha256:${"7".repeat(64)}`;
const ACCEPT_BY = 1_800_000_050_000;
const ISSUE_BY = 1_800_000_080_000;
const MEMO = `0x${"5a".repeat(32)}`;
const ISSUED = { headerName: "Authorization", headerSha256: "e".repeat(64), expiresAtMs: 1_800_000_200_000, storedBytes: 1400 };
const DIGESTS = ["a".repeat(64), "b".repeat(64), "c".repeat(64)];
const ESTIMATE = { gas: "59290", maxFeePerGas: "48000000001", bound: "2846", atMs: 1_800_000_000_000 };
const UPSTREAM_OFFER = { scheme: "tempo/charge", network: TEMPO, asset: PATH_USD, amount: "10000", payTo: RECIPIENT, extra: { realm: "provider.test" } };
const X402_OFFER = { scheme: "exact", network: NET, asset: USDC, amount: "10000", payTo: RECIPIENT, maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" } };
const TOTAL = { mpp: "13000", x402: "11000" } as const;

/** 署名を返す形の注文の `created`（受取先は EVM の address）。 */
function createdPatch(n: number, mpp: boolean): Record<string, unknown> {
  const orderDigest = DIGESTS[n - 1]!;
  const total = mpp ? TOTAL.mpp : TOTAL.x402;
  const profileId = mpp ? "ho-usdc-mpp" : "ho-usdc";
  const input: HandoverCreatedInput = {
    quoteId: `0xho-quote-${String(n)}`,
    principalId: "alice",
    requestId: `ho:${orderDigest}:${GEN}`,
    source: {
      amount: total,
      asset: USDC,
      network: NET,
      offer: { scheme: "exact", network: NET, asset: USDC, amount: total, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { entry: "handover", challengeNonce: `0xho-quote-${String(n)}`, expiresAt: 1_800_000_110, routeBinding: handoverBindingOf(profileId, URL, orderDigest, GEN) } },
    } as never,
    destination: mpp ? { quoted: "10000", asset: PATH_USD, network: TEMPO } : { quoted: "10000", asset: USDC, network: NET },
    quoteFingerprint: `sha256:${"0".repeat(64)}`,
    approvalDeadlineMs: ACCEPT_BY,
    handover: mpp
      ? { orderDigest, pay: "usdc", entry: "usdc-mpp", rail: "mpp", profileId, url: URL, gen: GEN, upstreamOffer: UPSTREAM_OFFER, pricing: { upstreamAmount: "10000", converted: "10000", fee: "3000", total: "13000", maxFee: "3000", estimate: ESTIMATE }, acceptBy: ACCEPT_BY, issueBy: ISSUE_BY, termsFingerprint: TERMS }
      : { orderDigest, pay: "usdc", profileId, url: URL, gen: GEN, upstreamOffer: X402_OFFER, pricing: { upstreamAmount: "10000", converted: "10000", fee: "1000", total: "11000" }, acceptBy: ACCEPT_BY, issueBy: ISSUE_BY, termsFingerprint: TERMS },
  } as HandoverCreatedInput;
  return handoverCreatedPatch(input) as Record<string, unknown>;
}

/** 形どおりの、署名の前の記録。 */
function tempoRecord(): HandoverTempoAuthorizationRecord {
  const data = `0x95777d59${"0".repeat(24)}${RECIPIENT.slice(2).toLowerCase()}${(10000).toString(16).padStart(64, "0")}${MEMO.slice(2)}`;
  return {
    rv: 1,
    network: TEMPO,
    chainId: 42431,
    from: SENDER,
    to: PATH_USD,
    data,
    value: "0",
    feeToken: PATH_USD,
    gas: "59290",
    maxFeePerGas: "48000000001",
    maxPriorityFeePerGas: "1",
    nonce: "0",
    nonceKey: `0x${"f".repeat(64)}`,
    validBefore: 1_800_000_240,
    absent: [...HANDOVER_TEMPO_ABSENT_FIELDS],
    unsigned: `0x76${"ab".repeat(200)}`,
    signPayload: `0x${"c".repeat(64)}`,
    challengeId: "challenge-1",
    challengeExpiresAtMs: 1_800_000_300_000,
    recipient: RECIPIENT,
    amount: "10000",
    memo: MEMO,
  } as HandoverTempoAuthorizationRecord;
}

let dir: string;
let ids = 0;
const opened: Journal[] = [];
const env = (patch: Partial<RefundEnv> = {}): RefundEnv => ({ policy: "manual", sourceRailOf: () => "x402", recipients: [], nextRefundId: () => `00000000-0000-4000-8000-${String((ids += 1)).padStart(12, "0")}`, ...patch });
const journalFile = (): string => path.join(dir, "journal.ndjson");

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "refund-mpp-handover-"));
  ids = 0;
});
afterEach(async () => {
  for (const journal of opened.splice(0)) await journal.close().catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});
async function load(): Promise<{ store: IntentStore; journal: Journal }> {
  const journal = await openJournal({ journalPath: journalFile() });
  opened.push(journal);
  return { store: await IntentStore.load(journal), journal };
}
async function reload(): Promise<{ store: IntentStore; journal: Journal }> {
  for (const journal of opened.splice(0)) await journal.close();
  return load();
}

/** `source_settled` まで進める（受信の取引は `tx`。返金先の記録あり）。 */
async function settled(store: IntentStore, n: number, tx: string, mpp = true): Promise<string> {
  const id = `pay-${String(n)}`;
  await store.append(id, "created", createdPatch(n, mpp));
  await store.append(id, "source_credential_bound", { digest: "d".repeat(64), payer: PAYER, validBefore: 1_800_000_100 });
  await store.append(id, "source_pending", {});
  await store.append(id, "source_settled", { txRef: tx, eventId: `0xnonce-${String(n)}`, rv: 1, payer: PAYER });
  return id;
}

/** 全部の根拠を付けた予定（受信の確認は購入の値と合う）。 */
const fullPlan = (paymentId: string, inboundKey = KEY, tx = TX, amount: string = TOTAL.mpp) => ({
  inboundKey,
  paymentId,
  to: PAYER,
  amount,
  asset: USDC,
  network: NET,
  reason: "not_sent",
  evidence: {
    inbound: { block: BLOCK, amount, payTo: PAY_TO, tx, asset: USDC, from: PAYER },
    payer: PAYER_BASIS,
    legacy: LEGACY,
    unused: [{ network: TEMPO, asset: PATH_USD, from: SENDER, nonce: NONCE, result: "cancelled_without_transfer", block: BLOCK }],
    outbound: [{ paymentId, basis: "Tempo nonce key history: no transfer" }],
  },
});
const plainPlan = (paymentId: string, inboundKey: string, amount: string) => ({ inboundKey, paymentId, to: PAYER, amount, asset: USDC, network: NET, reason: "not_sent", evidence: { inbound: { block: BLOCK, amount, payTo: PAY_TO } } });
const candidateOf = (store: IntentStore, key: string) => store.refundCandidates(env()).find((row) => row.inboundKey === key);
const refundRows = (journal: Journal) => journal.records.filter((row) => row.event.startsWith("refund_"));

describe("never R（store、AC-M10）: 予約まで進んだ MPP の注文に印を付ける", () => {
  const stages: [string, (store: IntentStore, id: string) => Promise<void>, string][] = [
    [
      "予約の後に失敗（unknown）",
      async (store, id) => {
        expect(await store.reserveHandoverIssuance(id, DIGESTS[0]!, "inbound-1")).toBe("reserved");
        await store.append(id, "unknown", { outcome: "unknown", reason: "handover_issue_failed" });
      },
      "unknown",
    ],
    [
      "署名の前の記録の後に失敗（unknown）",
      async (store, id) => {
        expect(await store.reserveHandoverIssuance(id, DIGESTS[0]!, "inbound-1")).toBe("reserved");
        expect(await store.recordHandoverTempoAuthorization(id, tempoRecord())).toBe("recorded");
        await store.append(id, "unknown", { outcome: "unknown", reason: "handover_issue_failed" });
      },
      "unknown",
    ],
    [
      "発行済み",
      async (store, id) => {
        expect(await store.reserveHandoverIssuance(id, DIGESTS[0]!, "inbound-1")).toBe("reserved");
        expect(await store.recordHandoverTempoAuthorization(id, tempoRecord())).toBe("recorded");
        expect(await store.recordHandoverIssued(id, ISSUED)).toBe("recorded");
      },
      "credential_issued",
    ],
  ];

  test.each(stages)("never R: %s → 一覧は U（mpp_handover_reserved）、全部の根拠の予定も断る。開き直しても同じ", async (_name, advance, status) => {
    let { store, journal } = await load();
    const id = await settled(store, 1, TX);
    await advance(store, id);
    expect(store.byPaymentId(id)?.status).toBe(status);
    const check = async (target: IntentStore, targetJournal: Journal): Promise<void> => {
      const row = candidateOf(target, KEY)!;
      expect(row).toMatchObject({ paymentIds: [id], class: "U" });
      expect(row.notes).toContain("mpp_handover_reserved");
      expect(await target.planRefund(fullPlan(id), env())).toEqual({ ok: false, code: "mpp_handover_reserved" });
      expect(await target.planRefund({ ...fullPlan(id), evidence: plainPlan(id, KEY, TOTAL.mpp).evidence }, env())).toEqual({ ok: false, code: "mpp_handover_reserved" });
      expect(refundRows(targetJournal)).toEqual([]);
      expect(target.refundHeld(KEY)).toBe(false);
    };
    await check(store, journal);
    ({ store, journal } = await reload());
    expect(store.byPaymentId(id)?.status).toBe(status);
    await check(store, journal);
    // 読むだけの道具（設定なし）でも印は出る。
    const listed = listRefunds(await readFile(journalFile(), "utf8"), undefined, Date.now()).find((row) => row.inboundKey === KEY)!;
    expect(listed.class).toBe("U");
    expect(listed.notes).toContain("mpp_handover_reserved");
  });

  test("never R: 予約の後で止まった注文（再起動で unknown に閉じる）も印が付く", async () => {
    let { store } = await load();
    const id = await settled(store, 1, TX);
    expect(await store.reserveHandoverIssuance(id, DIGESTS[0]!, "inbound-1")).toBe("reserved");
    ({ store } = await reload());
    expect(store.byPaymentId(id)?.status).toBe("unknown");
    expect(candidateOf(store, KEY)?.notes).toContain("mpp_handover_reserved");
    expect(await store.planRefund(fullPlan(id), env())).toEqual({ ok: false, code: "mpp_handover_reserved" });
  });

  test("never R: 署名の前の記録の行があれば、注文の欄が読めなくても印が付く", async () => {
    const { store, journal } = await load();
    const id = await settled(store, 1, TX);
    await store.append(id, "paid_undelivered", { outcome: "not_sent", reason: "offer_unavailable" });
    // 「送っていない」終端の後に記録の行（再生で注文は読めなくなり、unknown に閉じる）。
    await journal.append({ paymentId: id, event: HANDOVER_TEMPO_AUTHORIZATION_EVENT, patch: { orderDigest: DIGESTS[0], inboundIdentity: "inbound-1", authorization: tempoRecord() } });
    const again = await reload();
    expect(again.store.byPaymentId(id)?.handoverInvalid).toBe(true);
    const row = candidateOf(again.store, KEY)!;
    expect(row.class).toBe("U");
    expect(row.notes).toContain("mpp_handover_reserved");
  });

  test("never R: 返せる兄弟と同じ受信の支払いに、予約まで進んだ MPP の注文がある → 兄弟を対象にしても断る", async () => {
    const { store, journal } = await load();
    const id = await settled(store, 1, TX);
    expect(await store.reserveHandoverIssuance(id, DIGESTS[0]!, "inbound-1")).toBe("reserved");
    await store.append(id, "unknown", { outcome: "unknown", reason: "handover_issue_failed" });
    // 同じ受信の取引を参照する、予約の前に終わった x402 の注文。
    const other = await settled(store, 2, TX, false);
    await store.append(other, "paid_undelivered", { outcome: "not_sent", reason: "offer_unavailable" });
    const row = candidateOf(store, KEY)!;
    expect(row).toMatchObject({ paymentIds: [id, other], class: "U" });
    expect(row.notes).toContain("mpp_handover_reserved");
    expect(await store.planRefund(fullPlan(other, KEY, TX, TOTAL.x402), env())).toEqual({ ok: false, code: "mpp_handover_reserved" });
    expect(refundRows(journal)).toEqual([]);
  });
});

describe("store: 印を付けない注文（今の扱いのまま）", () => {
  test("予約の前に終わった MPP の注文は印なし: 同じ形の x402 の注文と同じ区分・同じ判定（開き直しても）", async () => {
    let { store } = await load();
    const mpp = await settled(store, 1, TX);
    await store.append(mpp, "paid_undelivered", { outcome: "not_sent", reason: "offer_unavailable" });
    const x402 = await settled(store, 2, TX2, false);
    await store.append(x402, "paid_undelivered", { outcome: "not_sent", reason: "offer_unavailable" });
    const compare = async (target: IntentStore): Promise<void> => {
      const a = candidateOf(target, KEY)!;
      const b = candidateOf(target, KEY2)!;
      expect([a.class, a.notes]).toEqual([b.class, b.notes]);
      expect(a.notes).not.toContain("mpp_handover_reserved");
    };
    await compare(store);
    ({ store } = await reload());
    await compare(store);
    // どちらも R で、根拠なしの予定が実際に書ける（両方とも断られて「同じ」になる形を通さない）。
    expect(candidateOf(store, KEY)?.class).toBe("R");
    expect(candidateOf(store, KEY2)?.class).toBe("R");
    expect(await store.planRefund(plainPlan(mpp, KEY, TOTAL.mpp), env())).toMatchObject({ ok: true, refund: { paymentId: mpp, state: "planned" } });
    expect(await store.planRefund(plainPlan(x402, KEY2, TOTAL.x402), env())).toMatchObject({ ok: true, refund: { paymentId: x402, state: "planned" } });
  });

  // `rail` の欄を落とした MPP の行。上流の offer の方式が残っている場合（tempo/charge）と、方式も落ちた場合。
  test.each([
    ["方式は tempo/charge のまま", "keep"],
    ["方式の欄も無い", "drop"],
    ["方式を exact に書き換え（宛先は Tempo のまま）", "exact"],
    ["方式を exact に書き換え、行の宛先の network と asset も無い", "exact-no-destination"],
    ["方式を exact に書き換え、行の宛先を x402 の network に書き換え（上流の offer と食い違う）", "exact-other-destination"],
  ])("never R: `rail` の欄を落とした MPP の行（%s）は x402 として読まない。予約の後は U で、予定も、既にある予定への署名の印も断る（レビュー R-i M2・S1）", async (_name, variant) => {
    const dropScheme = variant === "drop";
    let { store, journal } = await load();
    const id = "pay-1";
    const patch = createdPatch(1, true);
    const handover = { ...(patch["handover"] as Record<string, unknown>) };
    const pricing = { ...(handover["pricing"] as Record<string, unknown>) };
    delete handover["rail"];
    delete pricing["maxFee"];
    delete pricing["estimate"];
    if (dropScheme) {
      const offer = { ...(handover["upstreamOffer"] as Record<string, unknown>) };
      delete offer["scheme"];
      handover["upstreamOffer"] = offer;
    }
    let destination = { ...(patch["destination"] as Record<string, unknown>) };
    if (variant.startsWith("exact")) {
      // 上流の offer と、行の宛先に写してある同じ offer の両方を書き換える（2 つが食い違う行は今までも読まない）。
      const offer = { ...(handover["upstreamOffer"] as Record<string, unknown>), scheme: "exact" };
      handover["upstreamOffer"] = offer;
      destination = { ...destination, selectedOffer: offer };
      if (variant === "exact-no-destination") {
        delete destination["network"];
        delete destination["asset"];
      }
      if (variant === "exact-other-destination") destination = { ...destination, network: NET, asset: USDC };
    }
    await journal.append({ paymentId: id, event: "created", patch: { ...patch, destination, handover: { ...handover, pricing } } });
    ({ store, journal } = await reload());
    expect(store.byPaymentId(id)).toMatchObject({ handoverInvalid: true });
    expect(store.byPaymentId(id)?.handover).toBeUndefined();
    await store.append(id, "source_credential_bound", { digest: "d".repeat(64), payer: PAYER, validBefore: 1_800_000_100 });
    await store.append(id, "source_pending", {});
    await store.append(id, "source_settled", { txRef: TX, eventId: "0xnonce-1", rv: 1, payer: PAYER });
    await journal.append({ paymentId: id, event: "handover_issuance_reserved", patch: { orderDigest: DIGESTS[0], inboundIdentity: "inbound-1" } });
    await journal.append({ paymentId: id, event: "unknown", patch: { outcome: "unknown", reason: "handover_issue_failed" } });
    ({ store, journal } = await reload());
    expect(store.byPaymentId(id)?.status).toBe("unknown");
    const row = candidateOf(store, KEY)!;
    expect(row.class).toBe("U");
    expect(row.notes).toContain("unreadable");
    expect(await store.planRefund(fullPlan(id), env())).toEqual({ ok: false, code: "sibling_unreadable" });
    expect(refundRows(journal)).toEqual([]);
    // 既にある予定（回復の場面。行を直接置く）にも、署名の印は付けられない。保留は残り、取り消せる。
    await store.append(id, "refund_planned", plannedRow());
    ({ store, journal } = await reload());
    expect(await store.markRefundSigned(REFUND_ID)).toEqual({ ok: false, code: "mpp_handover_reserved" });
    expect(journal.records.filter((entry) => entry.event === "refund_signed")).toEqual([]);
    expect(store.refundHeld(KEY)).toBe(true);
    expect(await store.cancelRefund(REFUND_ID)).toMatchObject({ ok: true, refund: { state: "cancelled" } });
  });

  const MPP_LEGS = [{ network: NET, asset: USDC, amount: TOTAL.mpp }, { network: TEMPO, asset: PATH_USD, amount: "10000" }, { network: TEMPO, asset: PATH_USD, amount: "3000" }];
  const ONE_LEG = [{ network: NET, asset: USDC, amount: TOTAL.mpp }];
  test.each<[string, string, unknown[][]]>([
    ["x402 の network（Base Sepolia）、予約は元の 3 区分", NET, [MPP_LEGS]],
    ["表に無い network、予約は元の 3 区分", "eip155:999999", [MPP_LEGS]],
    ["予約は Tempo を含む 2 区分", NET, [MPP_LEGS.slice(0, 2)]],
    ["予約は Base の 3 区分", NET, [[ONE_LEG[0]!, ONE_LEG[0]!, ONE_LEG[0]!]]],
    ["予約のガス代の額の形が違う", NET, [[MPP_LEGS[0]!, MPP_LEGS[1]!, { ...MPP_LEGS[2]!, amount: "x" }]]],
    ["1 区分の予約の後に、元の MPP の予約", NET, [ONE_LEG, MPP_LEGS]],
  ])("never R: 注文の欄を全部 x402 らしく書き換えても（%s）、MPP の予算の予約の跡が残っていれば読めない注文。U で、予定も署名の印も断る（レビュー R-i M2 の 4・5 回目）", async (_name, network, reservations) => {
    let { store, journal } = await load();
    const id = "pay-1";
    const patch = createdPatch(1, true);
    const handover = { ...(patch["handover"] as Record<string, unknown>) };
    const pricing = { ...(handover["pricing"] as Record<string, unknown>) };
    delete handover["rail"];
    delete pricing["maxFee"];
    delete pricing["estimate"];
    const offer = { ...(handover["upstreamOffer"] as Record<string, unknown>), scheme: "exact", network };
    handover["upstreamOffer"] = offer;
    const destination = { ...(patch["destination"] as Record<string, unknown>), network, selectedOffer: offer };
    await journal.append({ paymentId: id, event: "created", patch: { ...patch, destination, handover: { ...handover, pricing } } });
    ({ store, journal } = await reload());
    // ここまでは x402 の行と見分けが付かない（読める）。
    expect(store.byPaymentId(id)?.handover).toBeDefined();
    await store.append(id, "source_credential_bound", { digest: "d".repeat(64), payer: PAYER, validBefore: 1_800_000_100 });
    await store.append(id, "source_pending", {});
    // MPP の注文の予算の予約: 受信・上流の元本・ガス代の上限の 3 区分（後ろの 2 つは Tempo）。
    for (const legs of reservations) await journal.append({ paymentId: id, event: "handover_budget_reserved", patch: { reservation: { legs } } });
    await journal.append({ paymentId: id, event: "source_settled", patch: { txRef: TX, eventId: "0xnonce-1", rv: 1, payer: PAYER } });
    await journal.append({ paymentId: id, event: "handover_issuance_reserved", patch: { orderDigest: DIGESTS[0], inboundIdentity: "inbound-1" } });
    await journal.append({ paymentId: id, event: "unknown", patch: { outcome: "unknown", reason: "handover_issue_failed" } });
    ({ store, journal } = await reload());
    expect(store.byPaymentId(id)).toMatchObject({ status: "unknown", handoverInvalid: true });
    expect(store.byPaymentId(id)?.handover).toBeUndefined();
    const row = candidateOf(store, KEY);
    expect(row).toBeDefined();
    expect(row!.class).toBe("U");
    expect(await store.planRefund(fullPlan(id), env())).toEqual({ ok: false, code: "sibling_unreadable" });
    await store.append(id, "refund_planned", plannedRow());
    ({ store, journal } = await reload());
    expect(await store.markRefundSigned(REFUND_ID)).toEqual({ ok: false, code: "mpp_handover_reserved" });
    expect(journal.records.filter((entry) => entry.event === "refund_signed")).toEqual([]);
  });

  test.each<[string, unknown[] | undefined]>([
    ["予算の予約の行なし", undefined],
    ["予算の予約は 1 区分", [{ network: NET, asset: USDC, amount: TOTAL.x402 }]],
    ["予算の予約は 2 区分（受信と上流の元本）", [{ network: NET, asset: USDC, amount: TOTAL.x402 }, { network: NET, asset: USDC, amount: "10000" }]],
  ])("対照: 形どおりの x402 の行（方式は exact、%s）は今までどおり読める。予約まで進んで unknown で終わった注文は R で、予定も署名の印も通る", async (_name, legs) => {
    let { store } = await load();
    const id = "pay-1";
    await store.append(id, "created", createdPatch(1, false));
    await store.append(id, "source_credential_bound", { digest: "d".repeat(64), payer: PAYER, validBefore: 1_800_000_100 });
    await store.append(id, "source_pending", {});
    if (legs !== undefined) await store.append(id, "handover_budget_reserved", { reservation: { legs } });
    await store.append(id, "source_settled", { txRef: TX, eventId: "0xnonce-1", rv: 1, payer: PAYER });
    expect(await store.reserveHandoverIssuance(id, DIGESTS[0]!, "inbound-1")).toBe("reserved");
    await store.append(id, "unknown", { outcome: "unknown", reason: "handover_issue_failed" });
    ({ store } = await reload());
    expect(store.byPaymentId(id)?.handoverInvalid).not.toBe(true);
    expect(store.byPaymentId(id)?.handover).toBeDefined();
    const row = candidateOf(store, KEY);
    expect(row).toBeDefined();
    expect(row!.class).toBe("R");
    const planned = await store.planRefund(plainPlan(id, KEY, TOTAL.x402), env());
    expect(planned).toMatchObject({ ok: true, refund: { paymentId: id, state: "planned" } });
    if (!planned.ok) throw new Error(planned.code);
    expect(await store.markRefundSigned(planned.refund.refundId)).toMatchObject({ ok: true, refund: { state: "signed" } });
  });

  test("予約まで進んだ x402 の注文には mpp_handover_reserved を付けない（今の扱い）", async () => {
    let { store } = await load();
    const id = await settled(store, 1, TX, false);
    expect(await store.reserveHandoverIssuance(id, DIGESTS[0]!, "inbound-1")).toBe("reserved");
    await store.append(id, "unknown", { outcome: "unknown", reason: "handover_issue_failed" });
    for (let round = 0; round < 2; round += 1) {
      expect(store.factsOf(id).handoverReserved).toBe(true);
      expect(candidateOf(store, KEY)?.notes).not.toContain("mpp_handover_reserved");
      // 判定だけを見る（id の形が違うので、判定が通っても行は書かず `unavailable`。保留を作らない）。
      expect(await store.planRefund(fullPlan(id, KEY, TX, TOTAL.x402), env({ nextRefundId: () => "not-a-uuid" }))).toEqual({ ok: false, code: "unavailable" });
      ({ store } = await reload());
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 保留と、署名の前の記録
// ---------------------------------------------------------------------------------------------------------------------

const REFUND_ID = "00000000-0000-4000-8000-0000000000aa";
const plannedRow = (inboundKey = KEY) => ({ refundId: REFUND_ID, inboundKey, to: PAYER, amount: TOTAL.mpp, asset: USDC, network: NET, reason: "operator_hold", evidence: { inbound: { block: BLOCK, amount: TOTAL.mpp, payTo: PAY_TO } } });
const tempoRows = (journal: Journal) => journal.records.filter((row) => row.event === HANDOVER_TEMPO_AUTHORIZATION_EVENT);

describe("hold at authorization（store）: 保留中は署名の前の記録を書かない", () => {
  // 予定の判定は兄弟が全て終端であることを要るので、予約の後の（進行中の）注文の保留は、予定の行を直接書いて作る。
  test("hold at authorization: 取り消されていない予定がある → held（1 バイトも書かない）。取り消せば recorded", async () => {
    const { store, journal } = await load();
    const id = await settled(store, 1, TX);
    expect(await store.reserveHandoverIssuance(id, DIGESTS[0]!, "inbound-1")).toBe("reserved");
    await store.append(id, "refund_planned", plannedRow());
    expect(store.refundHeldPayment(id)).toBe(true);
    const before = journal.records.length;
    expect(await store.recordHandoverTempoAuthorization(id, tempoRecord())).toBe("held");
    expect(journal.records.length).toBe(before);
    expect(tempoRows(journal)).toEqual([]);
    expect(store.byPaymentId(id)?.handover?.tempoAuthorization).toBeUndefined();
    expect(store.byPaymentId(id)?.status).toBe("source_settled");
    // もう一度頼んでも同じ。
    expect(await store.recordHandoverTempoAuthorization(id, tempoRecord())).toBe("held");
    expect(await store.cancelRefund(REFUND_ID)).toMatchObject({ ok: true, refund: { state: "cancelled" } });
    expect(await store.recordHandoverTempoAuthorization(id, tempoRecord())).toBe("recorded");
    expect(tempoRows(journal)).toHaveLength(1);
  });

  test("hold at authorization: 送金済み（refund_sent）も保留 → held", async () => {
    const { store, journal } = await load();
    const id = await settled(store, 1, TX);
    expect(await store.reserveHandoverIssuance(id, DIGESTS[0]!, "inbound-1")).toBe("reserved");
    await store.append(id, "refund_planned", plannedRow());
    // 署名の印は、予約まで進んだ MPP の購入が結び付く予定には付けられない（下の試験）。過去の journal にある形として、行を直接書く。
    await store.append(id, "refund_signed", { refundId: REFUND_ID });
    expect(await store.recordRefundSent(REFUND_ID, `0x${"9a".repeat(32)}`)).toMatchObject({ ok: true, refund: { state: "sent" } });
    expect(await store.recordHandoverTempoAuthorization(id, tempoRecord())).toBe("held");
    expect(tempoRows(journal)).toEqual([]);
  });

  test("never R: 予約まで進んだ MPP の購入が結び付く予定には、署名の印を付けられない（mpp_handover_reserved）。保留は残り、取り消せる。開き直しても同じ（レビュー R-i S1）", async () => {
    let { store, journal } = await load();
    const id = await settled(store, 1, TX);
    expect(await store.reserveHandoverIssuance(id, DIGESTS[0]!, "inbound-1")).toBe("reserved");
    await store.append(id, "unknown", { outcome: "unknown", reason: "handover_issue_failed" });
    // 一貫した journal では書けない組（予定の判定が断る）。回復の場面として、予定の行を直接置く。
    await store.append(id, "refund_planned", plannedRow());
    for (let round = 0; round < 2; round += 1) {
      expect(await store.markRefundSigned(REFUND_ID)).toEqual({ ok: false, code: "mpp_handover_reserved" });
      expect(journal.records.filter((row) => row.event === "refund_signed")).toEqual([]);
      expect(store.refundHeld(KEY)).toBe(true);
      ({ store, journal } = await reload());
    }
    expect(await store.cancelRefund(REFUND_ID)).toMatchObject({ ok: true, refund: { state: "cancelled" } });
    expect(store.refundHeld(KEY)).toBe(false);
  });

  test("対照: x402 の購入が結び付く予定は、今までどおり署名の印を付けられる", async () => {
    const { store } = await load();
    const id = await settled(store, 1, TX, false);
    await store.append(id, "paid_undelivered", { outcome: "not_sent", reason: "offer_unavailable" });
    const planned = await store.planRefund(plainPlan(id, KEY, TOTAL.x402), env());
    if (!planned.ok) throw new Error(planned.code);
    expect(await store.markRefundSigned(planned.refund.refundId)).toMatchObject({ ok: true, refund: { state: "signed" } });
  });

  test("対照（別の支払いの保留）: 別の受信の支払いの予定では止めない", async () => {
    const { store, journal } = await load();
    const id = await settled(store, 1, TX);
    expect(await store.reserveHandoverIssuance(id, DIGESTS[0]!, "inbound-1")).toBe("reserved");
    await store.append("pay-other", "refund_planned", plannedRow(KEY2));
    expect(store.refundHeld(KEY2)).toBe(true);
    expect(store.refundHeldPayment(id)).toBe(false);
    expect(await store.recordHandoverTempoAuthorization(id, tempoRecord())).toBe("recorded");
    expect(tempoRows(journal)).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// core: 予約と署名の間に保留が入る / 開示
// ---------------------------------------------------------------------------------------------------------------------

const ALICE = "alice";
const WIDE = { purchasesPerMinutePerSource: 100, purchasesPerMinuteGlobal: 100, quotesPerMinutePerSource: 100, quotesPerMinuteGlobal: 100, perHostPerMinute: 100 } as const;

let workDir: string;
let harnesses: MppHarness[];
let cores: HandoverCore[];
let keyCalls: number;

function coreRecordOf(nowMs: number): HandoverTempoAuthorizationRecord {
  const data = `0x95777d59${"0".repeat(24)}${PROVIDER_PAY_TO.slice(2).toLowerCase()}${(10000).toString(16).padStart(64, "0")}${MEMO.slice(2)}`;
  return { ...tempoRecord(), data, recipient: PROVIDER_PAY_TO, gas: "64290", validBefore: Math.floor(nowMs / 1000) + 240, challengeExpiresAtMs: nowMs + 300_000 } as HandoverTempoAuthorizationRecord;
}

function preparedOf(h: MppHarness): PreparedTempoTransfer {
  const nowMs = h.clock.now();
  const record = coreRecordOf(nowMs);
  return Object.freeze({
    profileId: "ho-usdc-mpp",
    transaction: Object.freeze({}) as never,
    sender: SENDER,
    signPayload: record.signPayload as `0x${string}`,
    unsigned: record.unsigned as `0x${string}`,
    challenge: Object.freeze({}),
    challengeId: record.challengeId,
    challengeExpiresAtMs: record.challengeExpiresAtMs,
    expiresAtMs: nowMs + 240_000,
    block: Object.freeze({ timestamp: Math.floor(nowMs / 1000), readAtWallMs: nowMs, readAtMonotonicMs: 0 }),
    sizeBound: 1500,
    record,
  }) as PreparedTempoTransfer;
}

/** 偽の Tempo の rail（本物の署名口と同じ順: 記録 → 鍵。記録が投げれば鍵は呼ばない）。`beforeSignPort` は署名口に入った直後に呼ぶ。 */
function wire(h: MppHarness, beforeSignPort?: (prepared: PreparedTempoTransfer) => Promise<void>): void {
  h.tempo.prepareImpl = async () => ({ ok: true, prepared: preparedOf(h) });
  h.tempo.signImpl = async (prepared: PreparedTempoTransfer, sign: SignTempoOptions): Promise<SignTempoOutcome> => {
    await beforeSignPort?.(prepared);
    try {
      await sign.beforeSign(prepared.record);
    } catch {
      return { ok: false, reason: "handover_sign_record_failed", signed: false };
    }
    keyCalls += 1;
    return { ok: true, issued: { name: "Authorization", value: `Payment ${"A".repeat(1392)}`, expiresAtMs: prepared.expiresAtMs, expectedRef: `0x${"9".repeat(64)}` } };
  };
}

async function startCore(): Promise<MppHarness> {
  const h = await openMppHarness(workDir, { limits: WIDE });
  harnesses.push(h);
  return h;
}

const coreEvents = (h: MppHarness): string[] =>
  readFileSync(h.journalPath, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => (JSON.parse(line) as { event: string }).event);

describe("core", () => {
  beforeEach(async () => {
    workDir = await makeWorkDir("refund-mpp-handover-");
    harnesses = [];
    cores = [];
    keyCalls = 0;
  });
  afterEach(async () => {
    for (const core of cores) await core.close();
    for (const h of harnesses) await h.close();
    await removeWorkDir(workDir);
  });

  test("hold at authorization（core）: 予約と署名の間に保留が入る → 鍵 0 回、記録の行なし、unknown（handover_issue_failed）", async () => {
    const h = await startCore();
    const recordSpy = vi.spyOn(h.store, "recordHandoverTempoAuthorization");
    let heldAtPort: boolean | undefined;
    wire(h, async () => {
      // 予約の行の後・署名の前の記録の前に、返金の予定が書かれる。
      const paymentId = h.store.handoverIntents().at(-1)!.paymentId;
      const inboundKey = h.store.factsOf(paymentId).inboundKey;
      if (inboundKey === undefined) throw new Error("inbound key missing");
      const source = h.store.byPaymentId(paymentId)!.source;
      await h.store.append(paymentId, "refund_planned", { refundId: REFUND_ID, inboundKey, to: PAYER, amount: source.amount, asset: source.asset, network: source.network, reason: "operator_hold", evidence: { inbound: { block: BLOCK, amount: source.amount, payTo: PAY_TO } } });
      heldAtPort = h.store.refundHeldPayment(paymentId);
    });
    const created = await h.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A });
    if (created.kind !== "created") throw new Error("order was not created");
    const result = await h.core.purchase({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A, presented: presentedFor(created.offer, h.clock.now()) });
    expect(heldAtPort).toBe(true);
    expect(recordSpy).toHaveBeenCalledTimes(1);
    expect(await recordSpy.mock.results[0]!.value).toBe("held");
    expect(keyCalls).toBe(0);
    expect(h.tempo.calls.sign).toBe(1);
    expect(coreEvents(h)).not.toContain(HANDOVER_TEMPO_AUTHORIZATION_EVENT);
    expect(coreEvents(h)).toContain("handover_issuance_reserved");
    expect(result).toMatchObject({ kind: "paid_no_credential", view: { status: "unknown", terminalReason: "handover_issue_failed" } });
    expect(JSON.stringify(result)).not.toContain("Payment ");
  });

  /** 用意（予約の前）の中で、その購入の受信の支払いに返金の予定を書く。 */
  const holdInPrepare = (h: MppHarness): void => {
    h.tempo.prepareImpl = async () => {
      const paymentId = h.store.handoverIntents().at(-1)!.paymentId;
      const inboundKey = h.store.factsOf(paymentId).inboundKey;
      if (inboundKey === undefined) throw new Error("inbound key missing");
      const source = h.store.byPaymentId(paymentId)!.source;
      await h.store.append(paymentId, "refund_planned", { refundId: REFUND_ID, inboundKey, to: PAYER, amount: source.amount, asset: source.asset, network: source.network, reason: "operator_hold", evidence: { inbound: { block: BLOCK, amount: source.amount, payTo: PAY_TO } } });
      return { ok: true, prepared: preparedOf(h) };
    };
  };

  test("保留（MPP、予約の境界）: 取引を用意した後でも、保留中なら発行を予約しない → 署名口 0 回、予約・記録の行なし、paid_undelivered / refund_hold（レビュー R-i S3）", async () => {
    const h = await startCore();
    wire(h);
    holdInPrepare(h);
    const created = await h.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A });
    if (created.kind !== "created") throw new Error("order was not created");
    const result = await h.core.purchase({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A, presented: presentedFor(created.offer, h.clock.now()) });
    const paymentId = h.store.handoverIntents().at(-1)!.paymentId;
    expect(h.tempo.calls.prepare).toBe(1);
    expect(h.tempo.calls.sign).toBe(0);
    expect(keyCalls).toBe(0);
    expect(coreEvents(h)).not.toContain("handover_issuance_reserved");
    expect(coreEvents(h)).not.toContain(HANDOVER_TEMPO_AUTHORIZATION_EVENT);
    expect(h.store.byPaymentId(paymentId)).toMatchObject({ status: "paid_undelivered", terminalReason: "refund_hold" });
    expect(result).toMatchObject({ kind: "paid_no_credential", view: { terminalReason: "refund_hold", legs: { source: "settled", issuance: "none" } } });
    // 予約まで進んでいないので印は付かない（x402 と同じ扱い）。
    const candidate = h.store.refundCandidates(env()).find((row) => row.paymentIds.includes(paymentId));
    expect(candidate).toBeDefined();
    expect(candidate!.notes).not.toContain("mpp_handover_reserved");
  });

  test("開示: 記録が読めない `created` の注文の拒否（order_unreadable）も、方針 manual の配備で手作業の返金を約束しない。x402 の入口から出し直しても同じ（レビュー R-i M3）", async () => {
    const h = await startCore();
    const journalPath = h.journalPath;
    const patch = mppCreatedPatch({ n: 1, principalId: ALICE, order: ORDER_A, url: URL_A, acceptBy: h.clock.now() + 120_000, issueBy: h.clock.now() + 150_000, termsFingerprint: TERMS });
    const offer = (patch["source"] as { offer: Parameters<typeof presentedFor>[0] }).offer;
    await h.close();
    harnesses.splice(harnesses.indexOf(h), 1);
    // MPP の注文の `created` 行から `rail` を落とす（読めない注文になる）。
    const handover = { ...(patch["handover"] as Record<string, unknown>) };
    delete handover["rail"];
    const journal = await openJournal({ journalPath });
    await journal.append({ paymentId: "pay-unreadable", event: "created", patch: { ...patch, handover } });
    await journal.close();
    const h2 = await startCore();
    wire(h2);
    expect(h2.store.byPaymentId("pay-unreadable")).toMatchObject({ status: "created", handoverInvalid: true });
    const manual = createHandoverCore({ ...h2.deps, refundsManual: true });
    cores.push(manual);
    const presented = presentedFor(offer, h2.clock.now());
    const viaX402 = await manual.purchase({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A, presented });
    const viaMpp = await manual.purchase({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A, presented });
    expect(viaX402).toMatchObject({ kind: "payment_not_accepted", reason: "order_unreadable" });
    expect(viaMpp).toMatchObject({ kind: "payment_not_accepted", reason: "order_unreadable" });
    expect((viaX402 as { disclosures: unknown }).disclosures).toEqual(handoverDisclosuresOf("usdc", false));
    expect((viaMpp as { disclosures: unknown }).disclosures).toEqual(handoverDisclosuresOf("usdc", "mpp"));
    for (const result of [viaX402, viaMpp]) expect(JSON.stringify(result)).not.toContain(MANUAL_ID);
    // 対照: 同じ配備の、読める x402 の USDC の注文には手作業の文が出る（方針は効いている）。
    const readable = await manual.open({ principalId: ALICE, pay: "usdc", order: "ab".repeat(32), url: URL_A });
    expect(JSON.stringify(readable)).toContain(MANUAL_ID);
    expect(keyCalls).toBe(0);
  });

  test("開示: 記録が読めない注文には、方針 manual の配備でも手作業の返金を約束しない（状態の応答と購入の出し直し。レビュー R-i M3）", async () => {
    const h = await startCore();
    wire(h);
    holdInPrepare(h);
    const created = await h.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A });
    if (created.kind !== "created") throw new Error("order was not created");
    const presented = presentedFor(created.offer, h.clock.now());
    await h.core.purchase({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A, presented });
    const paymentId = h.store.handoverIntents().at(-1)!.paymentId;
    // 「送っていない」終端の後に署名の前の記録の行（矛盾した journal）→ 再生で注文の欄は読めなくなる。
    await h.store.append(paymentId, HANDOVER_TEMPO_AUTHORIZATION_EVENT, { orderDigest: DIGESTS[0], inboundIdentity: "inbound-1", authorization: coreRecordOf(h.clock.now()) }).catch(() => undefined);
    await h.close();
    harnesses.splice(harnesses.indexOf(h), 1);
    const journal = await openJournal({ journalPath: h.journalPath });
    if (!journal.records.some((row) => row.event === HANDOVER_TEMPO_AUTHORIZATION_EVENT)) {
      await journal.append({ paymentId, event: HANDOVER_TEMPO_AUTHORIZATION_EVENT, patch: { orderDigest: DIGESTS[0], inboundIdentity: "inbound-1", authorization: coreRecordOf(h.clock.now()) } });
    }
    await journal.close();
    const h2 = await startCore();
    wire(h2);
    expect(h2.store.byPaymentId(paymentId)).toMatchObject({ handoverInvalid: true });
    expect(h2.store.byPaymentId(paymentId)?.handover).toBeUndefined();
    const manual = createHandoverCore({ ...h2.deps, refundsManual: true });
    cores.push(manual);
    const state = await manual.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A });
    const again = await manual.purchase({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A, presented });
    for (const result of [state, again]) {
      expect(result.kind).toBe("paid_no_credential");
      const list = (result as { disclosures?: readonly { id: string }[] }).disclosures ?? [];
      expect(list.map((entry) => entry.id)).toContain("no_refund");
      expect(JSON.stringify(result)).not.toContain(MANUAL_ID);
    }
    expect(keyCalls).toBe(0);
  });

  test("開示の和と一覧: MPP の入口と手作業の返金の入口が同じ配備にあるときだけ、入口ごとの違いの文を足す（レビュー R-i M4）", async () => {
    const h = await startCore();
    const manual = createHandoverCore({ ...h.deps, refundsManual: true });
    cores.push(manual);
    const described = manual.describe();
    const union = allHandoverDisclosuresOf(described.profiles);
    expect(union[0]).toEqual(HANDOVER_REFUND_SCOPE_DISCLOSURE);
    expect(union.map((entry) => entry.id)).toEqual(expect.arrayContaining([MANUAL_ID, "no_refund_mpp"]));
    // 足さない場合: 方針 none の配備、x402 だけ（manual）、MPP だけ。
    const plain = h.core.describe();
    expect(allHandoverDisclosuresOf(plain.profiles).map((entry) => entry.id)).not.toContain(HANDOVER_REFUND_SCOPE_DISCLOSURE.id);
    const x402Only = described.profiles.filter((profile) => profile.upstreamRail === undefined);
    const mppOnly = described.profiles.filter((profile) => profile.upstreamRail === "mpp");
    expect(allHandoverDisclosuresOf(x402Only).map((entry) => entry.id)).not.toContain(HANDOVER_REFUND_SCOPE_DISCLOSURE.id);
    expect(allHandoverDisclosuresOf(x402Only).map((entry) => entry.id)).toContain(MANUAL_ID);
    expect(allHandoverDisclosuresOf(mppOnly).map((entry) => entry.id)).not.toContain(HANDOVER_REFUND_SCOPE_DISCLOSURE.id);
    // 一覧の返金の案内: MPP の入口がある配備だけ 1 文多い。無い配備は今までの文のまま。
    expect(refundPolicyListingOf("refunds@example.test")["terms"]).toBe(REFUND_POLICY_TERMS);
    expect(refundPolicyListingOf("refunds@example.test", true)["terms"]).toEqual([...REFUND_POLICY_TERMS, REFUND_POLICY_MPP_HANDOVER_TERM]);
    const config = { routes: [], refunds: { policy: "manual", contact: "refunds@example.test" } } as never;
    const termsOf = (body: unknown): unknown => ((body as Record<string, unknown>)["refunds"] as Record<string, unknown>)["terms"];
    expect(termsOf(routeListBody(config, "https://router.test", undefined, described))).toEqual([...REFUND_POLICY_TERMS, REFUND_POLICY_MPP_HANDOVER_TERM]);
    expect(termsOf(routeListBody(config, "https://router.test", undefined, { ...described, profiles: x402Only }))).toBe(REFUND_POLICY_TERMS);
    expect(termsOf(routeListBody(config, "https://router.test"))).toBe(REFUND_POLICY_TERMS);
  });

  test("開示: 方針 manual の配備でも、MPP の入口は handoverDisclosuresOf(pay, \"mpp\")（no_refund_mpp、手作業の返金の文なし）。x402 の USDC には手作業の文", async () => {
    const h = await startCore();
    wire(h);
    const manual = createHandoverCore({ ...h.deps, refundsManual: true });
    cores.push(manual);
    const ids = (list: readonly { id: string }[]): string[] => list.map((entry) => entry.id);
    const assertMpp = (list: readonly { id: string }[], pay: "usdc" | "zusdc"): void => {
      expect(list).toEqual(handoverDisclosuresOf(pay, "mpp"));
      expect(ids(list)).toContain("no_refund_mpp");
      expect(ids(list)).not.toContain(MANUAL_ID);
      expect(ids(list)).not.toContain("no_refund");
    };

    // 説明の応答。
    const described = manual.describe();
    for (const profile of described.profiles) {
      if (profile.upstreamRail === "mpp") assertMpp(profile.disclosures, profile.pay);
    }
    expect(described.profiles.filter((profile) => profile.upstreamRail === "mpp").map((profile) => profile.pay)).toEqual(["usdc", "zusdc"]);
    const x402Usdc = described.profiles.find((profile) => profile.upstreamRail === undefined && profile.pay === "usdc")!;
    expect(x402Usdc.disclosures).toEqual(handoverDisclosuresOf("usdc", true));
    expect(ids(x402Usdc.disclosures)).toContain(MANUAL_ID);
    expect(described.profiles.find((profile) => profile.upstreamRail === undefined && profile.pay === "zusdc")!.disclosures).toEqual(HANDOVER_DISCLOSURES);
    // 方針に依らない: `none` の配備（harness の既定）と同じ集合。
    expect(h.core.describe().profiles.filter((profile) => profile.upstreamRail === "mpp").map((profile) => profile.disclosures)).toEqual(described.profiles.filter((profile) => profile.upstreamRail === "mpp").map((profile) => profile.disclosures));

    // 作った注文。
    const usdc = await manual.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A });
    const zusdc = await manual.open({ principalId: ALICE, pay: ZUSDC_MPP_ENTRY, order: ORDER_B, url: URL_A });
    if (usdc.kind !== "created" || zusdc.kind !== "created") throw new Error("orders were not created");
    assertMpp(usdc.disclosures, "usdc");
    assertMpp(zusdc.disclosures, "zusdc");
    const x402Order = await manual.open({ principalId: ALICE, pay: "usdc", order: "ab".repeat(32), url: URL_A });
    if (x402Order.kind !== "created") throw new Error("x402 order was not created");
    expect(ids(x402Order.disclosures)).toContain(MANUAL_ID);

    // 発行の結果。
    const issued = await manual.purchase({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A, presented: presentedFor(usdc.offer, h.clock.now()) });
    if (issued.kind !== "issued") throw new Error(`not issued: ${issued.kind}`);
    assertMpp(issued.disclosures, "usdc");
    expect(keyCalls).toBe(1);
  });
});
