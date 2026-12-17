/**
 * 記録の全体の reducer と再生の不変の条件（`docs/mainnet-public-i1-design.md` §2.4・§8 の「記録」、`docs/mainnet-public-i1-records.md` §3・§4・§8、タスク P-T4b）。
 *
 * - 行を作る側はまだ無いので、**組み立てた行だけ**で確かめる（行は store の追記の口か、journal の生の追記で書く）。
 * - 鎖の違反（欠け・順序・重複・版・印の欠けた `created`・前の行の無い決着）、欄の表、時刻の 10 進の文字列と数値の境界、停止と解除、別名の一括の更新、
 *   2 つの作業の列、述語の各時点の答え。
 * - 対称性: 走っている間に 1 行ずつ足した状態と、その時点の行を新しく再生した状態が、全ての途中で同じ（いろいろな正しい行の列で）。
 * - 起動: 受けられない行のある journal は、回復の書き込み（控えを進める）と照合の行の前に拒み、1 バイトも書かない。各境・決着の後の再起動で同じ状態。
 * - testnet の journal の再生は変わらない（P-T4b の前の版で控えた値と比べる）。
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { generatePrivateKey } from "viem/accounts";
import { afterEach, describe, expect, test, vi } from "vitest";

import { approvedHandoverLimitsOf } from "../../src/config.js";
import { mainnetJournalIdentityOf, resolvedMainnetManagedStorageOf, type MainnetRuntimeConfig } from "../../src/config-mainnet.js";
import { checkpointTextOf, openJournal, openMainnetJournal, type Journal, type JournalRecord, type MainnetJournal } from "../../src/core/journal.js";
import { fingerprintOf, stableJson, type InternalStatus } from "../../src/core/intent.js";
import {
  DEPLOYMENT_ROW_ID,
  ESCALATION_REASON_CODES,
  EVIDENCE_ROW_RULES,
  MAX_OBSERVED_ALIASES,
  authKeyOf,
  emptyMarkedLedger,
  issuanceReservationKeyOf,
  reduceMarkedRow,
  type MarkedLedger,
  type MarkedViolation,
} from "../../src/core/mainnet-records.js";
import {
  IntentStore,
  MarkedRowRefusedError,
  handoverBindingOf,
  handoverCreatedPatch,
  markedIntentPatchOf,
  openCheckedMainnetJournal,
  type HandoverCreatedInput,
} from "../../src/core/store.js";
import { openMainnetRouter } from "../../src/main.js";
import { eip3009SigningDigestOf } from "../../src/shared/eip3009.js";
import { createRealEvmCapability } from "../../tools/real-evm-capability.js";
import { initMainnetJournal } from "../../tools/journal-init.js";
import { MAINNET_NETWORK, MAINNET_USDC, TEST_HANDOVER_RECIPIENT, TEST_MAINNET_SHAPE_CONSTANTS, syntheticMainnetRuntimeConfig } from "../fixtures/mainnet-shape-config.js";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mainnet-record-reducer-"));
  tempDirs.push(dir);
  return dir;
}
const opened: Journal[] = [];
afterEach(async () => {
  for (const journal of opened.splice(0)) await journal.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const AT = "2026-12-17T00:00:00.000Z";

// ───────────────────────── testnet の journal（印の無い journal）の再生は変わらない

const T_NETWORK = "eip155:84532";
const T_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const T_UPSTREAM = { scheme: "exact", network: T_NETWORK, asset: T_USDC, amount: "10000", payTo: "0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1", maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" } };

function testnetCreated(n: number, orderDigest: string): Record<string, unknown> {
  const gen = "0123456789abcdef0123456789abcdef";
  const input: HandoverCreatedInput = {
    quoteId: `0xho-quote-${n}`,
    principalId: "alice",
    requestId: `ho:${orderDigest}:${gen}`,
    source: {
      amount: "11000",
      asset: T_USDC,
      network: T_NETWORK,
      offer: { scheme: "exact", network: T_NETWORK, asset: T_USDC, amount: "11000", payTo: "0xhandover-recipient", maxTimeoutSeconds: 60, extra: { entry: "handover", challengeNonce: `0xho-quote-${n}`, expiresAt: 1_800_000_110, routeBinding: handoverBindingOf("ho-usdc", "https://provider.test/v1", orderDigest, gen) } } as HandoverCreatedInput["source"]["offer"],
    },
    destination: { quoted: "10000", asset: T_USDC, network: T_NETWORK },
    quoteFingerprint: `sha256:${"0".repeat(64)}`,
    approvalDeadlineMs: 1_800_000_050_000,
    handover: { orderDigest, pay: "usdc", profileId: "ho-usdc", url: "https://provider.test/v1", gen, upstreamOffer: T_UPSTREAM, pricing: { upstreamAmount: "10000", converted: "10000", fee: "1000", total: "11000" }, acceptBy: 1_800_000_050_000, issueBy: 1_800_000_080_000, termsFingerprint: `sha256:${"7".repeat(64)}` },
  };
  return handoverCreatedPatch(input) as Record<string, unknown>;
}

/** testnet の journal の行（今の書き方。P-T4b で足した名前の行も、印の無い journal では今までどおり読み飛ばされる）。 */
function testnetRows(): Array<{ paymentId: string; event: string; patch: Record<string, unknown> }> {
  const a = "a".repeat(64);
  const b = "b".repeat(64);
  const c = "c".repeat(64);
  return [
    { paymentId: "t-1", event: "created", patch: testnetCreated(1, a) },
    { paymentId: "t-1", event: "source_credential_bound", patch: { digest: "d".repeat(64), payer: "0x1111111111111111111111111111111111111111", validBefore: 1_800_000_100 } },
    { paymentId: "t-1", event: "source_pending", patch: {} },
    { paymentId: "t-1", event: "handover_budget_reserved", patch: { reservation: { legs: [{ network: T_NETWORK, asset: T_USDC, amount: "11000" }, { network: T_NETWORK, asset: T_USDC, amount: "10000" }] } } },
    { paymentId: "t-1", event: "source_acknowledged", patch: { ackTxRef: `0x${"1".repeat(64)}`, kind: "success" } },
    { paymentId: "t-1", event: "source_settled", patch: { txRef: `0x${"1".repeat(64)}`, eventId: `0x${"2".repeat(64)}`, rv: 2, payer: "0x1111111111111111111111111111111111111111" } },
    { paymentId: "t-1", event: "handover_issuance_reserved", patch: { orderDigest: a, inboundIdentity: `x402|${T_NETWORK}|0x${"1".repeat(64)}|0x${"2".repeat(64)}` } },
    { paymentId: "t-1", event: "handover_issued", patch: { headerName: "PAYMENT-SIGNATURE", headerSha256: "e".repeat(64), expiresAtMs: 1_800_000_200_000, storedBytes: 612 } },
    { paymentId: "t-1", event: "source_displaced", patch: { lost: "x" } },
    { paymentId: "t-2", event: "created", patch: testnetCreated(2, b) },
    { paymentId: "t-2", event: "source_failed", patch: { outcome: "not_sent", reason: "verify_failed", mayStillSettleUntil: 1_800_000_100 } },
    { paymentId: "t-2", event: "handover_closed", patch: { reason: "expired_unsettled" } },
    { paymentId: "t-3", event: "created", patch: testnetCreated(3, c) },
    { paymentId: "t-3", event: "source_credential_bound", patch: { digest: "f".repeat(64), payer: "0x3333333333333333333333333333333333333333", validBefore: "1800000100" } },
    { paymentId: "t-3", event: "unknown", patch: { outcome: "none", reason: "source_verify_unavailable" } },
    { paymentId: "t-3", event: "source_reconciled", patch: { outcome: "paid_finalized" } },
    { paymentId: "@deployment", event: "deployment_halted", patch: { reason: "source_evidence_assumption" } },
    { paymentId: "t-9", event: "source_pending", patch: {} },
  ];
}

/** 再生した store の、外から読める値の全て（時刻の欄は除かない: 行の時刻は固定）。 */
function testnetViewOf(store: IntentStore): string {
  return stableJson({
    all: store.all(),
    interrupted: store.interrupted(),
    handoverIntents: store.handoverIntents(),
    settled: [...store.settledSourceTxRefs],
    facts: store.all().map((intent) => store.factsOf(intent.paymentId)),
    consumed: [`x402|${T_NETWORK}|0x${"1".repeat(64)}|0x${"2".repeat(64)}`].map((key) => store.hasConsumedInbound(key)),
    orders: ["a", "b", "c"].map((ch) => store.handoverByOrderDigest(ch.repeat(64))),
  });
}

describe("testnet の journal の再生は変わらない", () => {
  test("印の無い journal の固定の行を再生した結果が、P-T4b の前と同じ（値の sha256 を前の版で控えた）", async () => {
    const dir = tempDir();
    const journalPath = path.join(dir, "journal.ndjson");
    writeFileSync(journalPath, testnetRows().map((row, index) => `${JSON.stringify({ seq: index + 1, at: AT, paymentId: row.paymentId, event: row.event, patch: row.patch })}\n`).join(""));
    const journal = await openJournal({ journalPath });
    opened.push(journal);
    const readOnly = testnetViewOf(IntentStore.replayReadOnly(journal.records));
    expect(createHash("sha256").update(readOnly).digest("hex")).toBe("91126103e47db9d951fbfc6aea11ebe24b91faf9135fdde4c2ddcd09184e590d");
    // 起動の道（`IntentStore.load`）も同じ値で、照合の行を 1 行も書かない（この行の列には途中で止まった注文が無い）。
    const before = journal.records.length;
    expect(testnetViewOf(await IntentStore.load(journal))).toBe(readOnly);
    expect(journal.records.length).toBe(before);
  });

  test("testnet の journal の store は印のある journal の記録を持たない（新しい名前の行も今までどおり飛ばす）", async () => {
    const store = IntentStore.replayReadOnly(testnetRows().map((row, index) => ({ seq: index + 1, at: AT, ...row })));
    expect(store.markedLedger).toBeUndefined();
    expect(store.issuanceBlockersFor("t-1")).toBeUndefined();
    expect(store.markedWitnessQueue()).toBeUndefined();
    expect(store.statusOf("t-1")).toBe("credential_issued");
  });
});

// ───────────────────────── 印のある journal の行（組み立てた行）

const NET = MAINNET_NETWORK;
const USDC = MAINNET_USDC.toLowerCase();
const PAY_TO = TEST_HANDOVER_RECIPIENT.toLowerCase();
const URL_A = "https://upstream.example/v1/paid";
const GEN = "0123456789abcdef0123456789abcdef";
const SIGNER = "0x9999999999999999999999999999999999999999";
/** 試験の束の承認の値から計算した上限（段階 A。タスク P-T8）。 */
const TEST_STAGE_A_LIMITS = approvedHandoverLimitsOf({
  network: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.network,
  asset: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.usdc.asset,
  maxPurchases: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.limits.maxPurchases,
  maxUpstreamAmount: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.limits.maxUpstreamAmount,
  fee: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.fee,
});
const IMPLEMENTATION = `0x${"ab".repeat(20)}`;
const UPSTREAM = { scheme: "exact", network: NET, asset: MAINNET_USDC, amount: "100000", payTo: "0x2222222222222222222222222222222222222222", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };

const hex = (label: string): string => createHash("sha256").update(label).digest("hex");
const orderDigestOf = (n: number): string => hex(`order-${n}`);
const fromOf = (n: number): string => `0x${hex(`from-${n}`).slice(0, 40)}`;
const nonceOf = (n: number): string => `0x${hex(`nonce-${n}`)}`;
const txOf = (n: number, k: number): string => `0x${hex(`tx-${n}-${k}`)}`;
const blockHashOf = (label: string): string => `0x${hex(`block-${label}`)}`;
const pid = (n: number): string => `m-${n}`;

interface Row {
  readonly paymentId: string;
  readonly event: string;
  readonly patch: Record<string, unknown>;
}

function markedCreated(n: number, mark: unknown = 1): Record<string, unknown> {
  const orderDigest = orderDigestOf(n);
  const input: HandoverCreatedInput = {
    quoteId: `0xq-${n}`,
    principalId: "alice",
    requestId: `ho:${orderDigest}:${GEN}`,
    source: {
      amount: "103000",
      asset: MAINNET_USDC,
      network: NET,
      offer: { scheme: "exact", network: NET, asset: MAINNET_USDC, amount: "103000", payTo: TEST_HANDOVER_RECIPIENT, maxTimeoutSeconds: 60, extra: { entry: "usdc", challengeNonce: `0xq-${n}`, expiresAt: 1_800_000_110, routeBinding: handoverBindingOf("usdc-base", URL_A, orderDigest, GEN) } } as HandoverCreatedInput["source"]["offer"],
    },
    destination: { quoted: "100000", asset: MAINNET_USDC, network: NET },
    // 選んだ上流の offer の指紋（印のある journal の再生は計算し直して照らす: 設計 §7.2、P-T5d）。
    quoteFingerprint: fingerprintOf(UPSTREAM),
    approvalDeadlineMs: 1_800_000_050_000,
    handover: { orderDigest, pay: "usdc", profileId: "usdc-base", url: URL_A, gen: GEN, upstreamOffer: UPSTREAM, pricing: { upstreamAmount: "100000", converted: "100000", fee: "3000", total: "103000" }, acceptBy: 1_800_000_050_000, issueBy: 1_800_000_080_000, termsFingerprint: `sha256:${"7".repeat(64)}` },
  };
  const patch = handoverCreatedPatch(input) as Record<string, unknown>;
  // 印のある `created` は、この注文で署名に使う署名者を持つ（P-T4c）。
  const handover: Record<string, unknown> = { ...(patch["handover"] as Record<string, unknown>), outboundSigner: SIGNER };
  if (mark !== undefined) handover["evidence"] = mark;
  return { ...patch, handover };
}

/** 署名の前の記録の行（P-T4c: 署名する文の全体と、その digest）。`change` は行の欄、`domain` は domain の欄を置き換える。digest は置き換えた後の文から計算する。 */
function authorizationPatch(n: number, change: Record<string, unknown> = {}, domain: Record<string, unknown> = {}): Record<string, unknown> {
  const row: Record<string, unknown> = {
    orderDigest: orderDigestOf(n),
    authKey: authKeyOf({ network: NET, asset: USDC, from: fromOf(n), nonce: nonceOf(n) }),
    network: NET,
    asset: USDC,
    from: SIGNER,
    to: UPSTREAM.payTo,
    value: UPSTREAM.amount,
    validAfter: "0",
    validBefore: "1800000200",
    nonce: `0x${hex(`out-${n}`)}`,
    domain: { name: UPSTREAM.extra.name, version: UPSTREAM.extra.version, chainId: NET.slice("eip155:".length), verifyingContract: USDC, ...domain },
    ...change,
  };
  const d = row["domain"] as Record<string, string>;
  const digest = eip3009SigningDigestOf({ domain: { name: d["name"]!, version: d["version"]!, chainId: d["chainId"]!, verifyingContract: d["verifyingContract"]! }, message: { from: row["from"] as string, to: row["to"] as string, value: row["value"] as string, validAfter: row["validAfter"] as string, validBefore: row["validBefore"] as string, nonce: row["nonce"] as string } });
  return { signingDigest: digest ?? `0x${"0".repeat(64)}`, ...row };
}

/** 注文 `n` の正しい署名の前の記録の digest（発行の行が持つ値）。 */
const signingDigestOf = (n: number): string => authorizationPatch(n)["signingDigest"] as string;

function boundPatch(n: number, change: Record<string, unknown> = {}): Record<string, unknown> {
  return { digest: hex(`digest-${n}`), payer: fromOf(n), network: NET, asset: USDC, from: fromOf(n), to: PAY_TO, value: "103000", validAfter: "0", validBefore: "1800000100", nonce: nonceOf(n), ...change };
}

function inclusionOf(n: number, k: number): Record<string, string> {
  return { txRef: txOf(n, k), blockNumber: String(100 + k), blockHash: blockHashOf(`${n}-${k}`), logIndex: "3" };
}

function settledPatch(n: number, change: { evidence?: Record<string, unknown>; [key: string]: unknown } = {}): Record<string, unknown> {
  const { evidence, ...rest } = change;
  return {
    txRef: txOf(n, 0),
    eventId: nonceOf(n),
    rv: 3,
    payer: fromOf(n),
    evidence: { inclusion: { blockNumber: "100", blockHash: blockHashOf(`${n}-0`), logIndex: "3" }, observedHead: { number: "120", hash: blockHashOf("head") }, confirmations: "20", observed: [], ...evidence },
    ...rest,
  };
}

const r = (n: number, event: string, patch: Record<string, unknown> = {}): Row => ({ paymentId: pid(n), event, patch });

/** 1 つの注文の、発行までの正しい行（`upto` 番目まで）。 */
const HAPPY = ["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_acknowledged", "source_settled", "handover_issuance_reserved", "handover_authorization", "handover_issued"] as const;

function happyRow(n: number, event: (typeof HAPPY)[number]): Row {
  switch (event) {
    case "created":
      return r(n, "created", markedCreated(n));
    case "source_credential_bound":
      return r(n, event, boundPatch(n));
    case "source_pending":
      return r(n, event);
    case "handover_budget_reserved":
      return r(n, event, { reservation: { legs: [{ network: NET, asset: MAINNET_USDC, amount: "103000" }, { network: NET, asset: MAINNET_USDC, amount: "100000" }] } });
    case "source_acknowledged":
      return r(n, event, { ackTxRef: txOf(n, 0), kind: "success" });
    case "source_settled":
      return r(n, event, settledPatch(n));
    case "handover_issuance_reserved":
      return r(n, event, { orderDigest: orderDigestOf(n), inboundIdentity: issuanceReservationKeyOf({ network: NET, asset: USDC, from: fromOf(n), nonce: nonceOf(n) }) });
    case "handover_authorization":
      return r(n, event, authorizationPatch(n));
    case "handover_issued":
      return r(n, event, { headerName: "PAYMENT-SIGNATURE", headerSha256: "e".repeat(64), expiresAtMs: 1_800_000_200_000, storedBytes: 612, signingDigest: signingDigestOf(n) });
  }
}

/** 注文 `n` の、`last` の行までの正しい行。 */
function happyTo(n: number, last: (typeof HAPPY)[number]): Row[] {
  return HAPPY.slice(0, HAPPY.indexOf(last) + 1).map((event) => happyRow(n, event));
}

const haltRow = (paymentId?: string): Row => ({
  paymentId: DEPLOYMENT_ROW_ID,
  event: "deployment_halted",
  patch: { reason: "source_evidence_assumption", cause: "upgraded_log", block: { number: "200", hash: blockHashOf("halt") }, expectedImplementation: IMPLEMENTATION, ...(paymentId === undefined ? {} : { paymentId }) },
});
const releaseRow = (haltSeq: number): Row => ({
  paymentId: DEPLOYMENT_ROW_ID,
  event: "deployment_halt_released",
  patch: { haltSeq, reason: "operator verified the implementation", expectedImplementation: IMPLEMENTATION, verifiedAt: { number: "300", hash: blockHashOf("verified") } },
});
const reconciledRow = (n: number, outcome: string, inclusion?: Record<string, string>): Row =>
  r(n, "source_reconciled", { outcome, finalizedAnchor: { number: "500", hash: blockHashOf("final") }, ...(inclusion === undefined ? {} : { inclusion }) });

function recordsOf(rows: readonly Row[]): JournalRecord[] {
  return rows.map((row, index) => ({ seq: index + 1, at: AT, paymentId: row.paymentId, event: row.event, patch: JSON.parse(JSON.stringify(row.patch)) as Record<string, unknown> }));
}

function replay(rows: readonly Row[]): IntentStore {
  return IntentStore.replayMarked(recordsOf(rows));
}

/** 再生が、最後の行で `violation` の理由で拒むこと（その前の行までは受けること）。 */
function expectRefusedAtLast(rows: readonly Row[], violation: MarkedViolation): void {
  expect(() => replay(rows.slice(0, -1))).not.toThrow();
  let error: unknown;
  try {
    replay(rows);
  } catch (caught) {
    error = caught;
  }
  expect(error, `${rows.at(-1)?.event} should be refused`).toBeInstanceOf(MarkedRowRefusedError);
  expect((error as MarkedRowRefusedError).violation).toBe(violation);
}

/** store の、行だけから決まる状態の全て（記録・注文・述語の答え・2 つの列）。 */
function markedStateOf(store: IntentStore): unknown {
  const ledger = store.markedLedger!;
  const ids = [...ledger.orders.keys()];
  return {
    ledger,
    intents: store.all(),
    issuance: ids.map((id) => store.issuanceBlockersFor(id)),
    admission: ids.map((id) => store.settlementBlockersFor(id, "admission")),
    continuation: ids.map((id) => store.settlementBlockersFor(id, "continuation")),
    issuanceQueue: store.markedIssuanceQueue(),
    witnessQueue: store.markedWitnessQueue(),
  };
}

describe("鎖の違反（設計 §8 の「記録」）", () => {
  test("正しい行の列は受ける（発行まで）", () => {
    const store = replay(happyTo(1, "handover_issued"));
    expect(store.statusOf(pid(1))).toBe("credential_issued");
    expect(store.markedLedger!.orders.get(pid(1))!.rows).toEqual([...HAPPY]);
  });

  test("settled before acknowledged", () => {
    // 順序: 受け付け（`source_acknowledged`）の無い `source_settled`。
    expectRefusedAtLast([...happyTo(1, "handover_budget_reserved"), happyRow(1, "source_settled")], "missing_predecessor");
  });

  test("欠け: 束縛の無い pending、予約の無い署名の前の記録、署名の前の記録の無い発行", () => {
    expectRefusedAtLast([...happyTo(1, "created"), happyRow(1, "source_pending")], "missing_predecessor");
    expectRefusedAtLast([...happyTo(1, "source_settled"), happyRow(1, "handover_authorization")], "missing_predecessor");
    expectRefusedAtLast([...happyTo(1, "handover_issuance_reserved"), happyRow(1, "handover_issued")], "missing_predecessor");
  });

  test("重複: 1 度だけの行の 2 つ目、同じ注文の 2 つ目の created", () => {
    expectRefusedAtLast([...happyTo(1, "source_pending"), happyRow(1, "source_pending")], "duplicate");
    expectRefusedAtLast([...happyTo(1, "created"), happyRow(1, "created")], "duplicate");
  });

  test("版: rv が 3 でない source_settled", () => {
    for (const rv of [2, 1, "3", undefined]) {
      expectRefusedAtLast([...happyTo(1, "source_acknowledged"), r(1, "source_settled", settledPatch(1, { rv }))], rv === undefined ? "fields" : "version");
    }
  });

  test("印の欠けた created（無い・1 でない・文字列）と、印はあるが読めない created", () => {
    for (const mark of [null, 2, "1", true, 0]) expectRefusedAtLast([r(1, "created", markedCreated(1, mark))], "created_unmarked");
    const withoutMark = markedCreated(1);
    delete (withoutMark["handover"] as Record<string, unknown>)["evidence"];
    expectRefusedAtLast([r(1, "created", withoutMark)], "created_unmarked");
    const { handover: _dropped, ...withoutHandover } = markedCreated(1);
    expectRefusedAtLast([r(1, "created", withoutHandover)], "created_unmarked");
    const unreadable = markedCreated(1);
    (unreadable["handover"] as Record<string, unknown>)["gen"] = "not-hex";
    expectRefusedAtLast([r(1, "created", unreadable)], "created_unreadable");
  });

  test("前の行の無い決着・格上げ・閉じる行（束縛の前）", () => {
    expectRefusedAtLast([happyRow(1, "created"), reconciledRow(1, "unused_after_expiry")], "missing_predecessor");
    expectRefusedAtLast([happyRow(1, "created"), r(1, "source_reconcile_escalated", { reason: "search_incomplete" })], "missing_predecessor");
    expectRefusedAtLast([happyRow(1, "created"), r(1, "handover_closed", { reason: "expired_unsettled" })], "missing_predecessor");
    // 決着の 2 つ目、決着の後の格上げ。
    expectRefusedAtLast([...happyTo(1, "source_credential_bound"), reconciledRow(1, "unused_after_expiry"), reconciledRow(1, "canceled")], "duplicate");
    expectRefusedAtLast([...happyTo(1, "source_credential_bound"), reconciledRow(1, "unused_after_expiry"), r(1, "source_reconcile_escalated", { reason: "search_not_found" })], "forbidden_predecessor");
  });

  test("決着の条件: finalized は source_settled が要り、paid_finalized は source_settled が無いこと", () => {
    expectRefusedAtLast([...happyTo(1, "source_acknowledged"), reconciledRow(1, "finalized", inclusionOf(1, 0))], "reconcile_condition");
    expectRefusedAtLast([...happyTo(1, "source_settled"), reconciledRow(1, "paid_finalized", inclusionOf(1, 0))], "reconcile_condition");
    // finalized は、外れていない注文では今の取り込みの確定だけ（別の取り込みは受けない）。
    expectRefusedAtLast([...happyTo(1, "source_settled"), reconciledRow(1, "finalized", inclusionOf(1, 1))], "reconcile_condition");
    // P-T5c の決め: 外れた注文の finalized は、確定した取り込み（どの位置でも）を受け、別名をその取り込みに付け替えるが、外れたまま（発行は止まったまま）。
    const displacedFinal = replay([...happyTo(1, "source_settled"), r(1, "source_displaced", { lost: inclusionOf(1, 0) }), reconciledRow(1, "finalized", inclusionOf(1, 1))]);
    expect(displacedFinal.markedOrderOf(pid(1))?.displaced).toBe(true);
    expect(displacedFinal.markedOrderOf(pid(1))?.alias?.txRef).toBe(inclusionOf(1, 1).txRef);
    expect(displacedFinal.issuanceBlockersFor(pid(1))).toContain("displaced");
    expect(displacedFinal.sourceDisclosureFor(pid(1))).toBe("unresolved");
    expect(() => replay([...happyTo(1, "source_settled"), r(1, "source_displaced", { lost: inclusionOf(1, 0) }), reconciledRow(1, "finalized", inclusionOf(1, 0))])).not.toThrow();
    expect(() => replay([...happyTo(1, "source_settled"), reconciledRow(1, "finalized", inclusionOf(1, 0))])).not.toThrow();
    expect(() => replay([...happyTo(1, "source_acknowledged"), reconciledRow(1, "paid_finalized", inclusionOf(1, 0))])).not.toThrow();
    // 取り込みの欄: finalized・paid_finalized は必須、ほかは持たない。確定の anchor は取り込みより前でない。
    expectRefusedAtLast([...happyTo(1, "source_settled"), reconciledRow(1, "finalized")], "fields");
    expectRefusedAtLast([...happyTo(1, "source_settled"), reconciledRow(1, "canceled", inclusionOf(1, 0))], "fields");
    expectRefusedAtLast([...happyTo(1, "source_settled"), r(1, "source_reconciled", { outcome: "finalized", inclusion: inclusionOf(1, 0), finalizedAnchor: { number: "99", hash: blockHashOf("final") } })], "evidence_inconsistent");
    expectRefusedAtLast([...happyTo(1, "source_settled"), reconciledRow(1, "settled")], "fields");
    expectRefusedAtLast([...happyTo(1, "source_settled"), r(1, "source_reconciled", { outcome: "canceled" })], "fields");
    // 欄はあるが値の形が違う（確定の anchor・取り込み）。
    expectRefusedAtLast([...happyTo(1, "source_settled"), r(1, "source_reconciled", { outcome: "canceled", finalizedAnchor: { number: "0500", hash: blockHashOf("final") } })], "fields");
    expectRefusedAtLast([...happyTo(1, "source_settled"), r(1, "source_reconciled", { outcome: "finalized", finalizedAnchor: { number: "500", hash: blockHashOf("final") }, inclusion: { ...inclusionOf(1, 0), txRef: "0x12" } })], "fields");
  });

  test("知らない行・注文の無い行・@deployment の使い方", () => {
    expectRefusedAtLast([...happyTo(1, "created"), r(1, "source_mystery")], "unknown_event");
    // testnet の流れだけの行（印のある journal には無い）も、知らない行として拒む。
    for (const event of ["destination_pending", "delivered", "handover_tempo_authorization", "private_issuance_reserved", "inbound_claim", "source_released"]) expectRefusedAtLast([...happyTo(1, "created"), r(1, event)], "unknown_event");
    expectRefusedAtLast([r(2, "source_pending")], "orphan_row");
    // 知らない行は、注文の有無より先に知らない行として拒む。
    expectRefusedAtLast([r(2, "source_mystery")], "unknown_event");
    expectRefusedAtLast([{ paymentId: DEPLOYMENT_ROW_ID, event: "created", patch: markedCreated(1) }], "row_id");
    expectRefusedAtLast([{ ...haltRow(), paymentId: pid(1) }], "row_id");
    expectRefusedAtLast([{ paymentId: pid(1), event: "handover_recipient_registered", patch: { network: NET, asset: MAINNET_USDC, payTo: TEST_HANDOVER_RECIPIENT } }], "row_id");
    expect(() => replay([{ paymentId: "handover:recipient", event: "handover_recipient_registered", patch: { network: NET, asset: MAINNET_USDC, payTo: TEST_HANDOVER_RECIPIENT } }])).not.toThrow();
  });

  test("欄の表は閉じている（知らない欄・形の違う値を拒む）", () => {
    expectRefusedAtLast([...happyTo(1, "source_acknowledged"), r(1, "source_settled", { ...settledPatch(1), extra: 1 })], "fields");
    expectRefusedAtLast([...happyTo(1, "handover_budget_reserved"), r(1, "source_acknowledged", { ackTxRef: txOf(1, 0).toUpperCase().replace("0X", "0x"), kind: "success" })], "fields");
    expectRefusedAtLast([...happyTo(1, "handover_budget_reserved"), r(1, "source_acknowledged", { ackTxRef: txOf(1, 0), kind: "accepted" })], "fields");
    expectRefusedAtLast([...happyTo(1, "handover_budget_reserved"), r(1, "source_acknowledged", { ackTxRef: txOf(1, 0) })], "fields");
    expectRefusedAtLast([...happyTo(1, "handover_budget_reserved"), r(1, "source_acknowledged", { ackTxRef: txOf(1, 0), kind: "success", extra: 1 })], "fields");
    expectRefusedAtLast([...happyTo(1, "source_credential_bound"), r(1, "source_pending", { note: "x" })], "fields");
    expectRefusedAtLast([...happyTo(1, "created"), r(1, "source_credential_bound", { ...boundPatch(1), extra: "x" })], "fields");
    expectRefusedAtLast([...happyTo(1, "created"), r(1, "source_credential_bound", boundPatch(1, { from: fromOf(1).toUpperCase().replace("0X", "0x") }))], "fields");
    expectRefusedAtLast([...happyTo(1, "created"), r(1, "source_credential_bound", boundPatch(1, { digest: "zz" }))], "fields");
    expectRefusedAtLast([...happyTo(1, "created"), r(1, "source_credential_bound", boundPatch(1, { payer: 7 }))], "fields");
    expectRefusedAtLast([...happyTo(1, "source_settled"), r(1, "handover_issuance_reserved", { ...happyRow(1, "handover_issuance_reserved").patch, extra: 1 })], "fields");
    expectRefusedAtLast([...happyTo(1, "source_settled"), r(1, "handover_issuance_reserved", { orderDigest: orderDigestOf(1), inboundIdentity: 7 })], "fields");
    expectRefusedAtLast([...happyTo(1, "source_settled"), r(1, "source_reconcile_escalated", { reason: "Has Spaces" })], "fields");
    expectRefusedAtLast([...happyTo(1, "source_settled"), r(1, "source_reconcile_escalated", {})], "fields");
    expectRefusedAtLast([...happyTo(1, "source_settled"), r(1, "handover_closed", { reason: "because" })], "fields");
    expectRefusedAtLast([...happyTo(1, "source_credential_bound"), r(1, "handover_closed", { reason: "expired_unsettled", at: 1 })], "fields");
    expectRefusedAtLast([...happyTo(1, "source_settled"), r(1, "source_reconcile_escalated", { reason: "search_not_found", extra: 1 })], "fields");
    expectRefusedAtLast([...happyTo(1, "source_settled"), r(1, "source_displaced", { lost: { ...inclusionOf(1, 0), blockNumber: "0100" } })], "fields");
    expectRefusedAtLast([...happyTo(1, "source_settled"), r(1, "source_displaced", { lost: inclusionOf(1, 0), extra: 1 })], "fields");
    expectRefusedAtLast([...happyTo(1, "handover_issued"), r(1, "handover_credential_expired", { at: 1 })], "fields");
  });
});

describe("前の行と重複の規則（表の 1 つの規則ごとに 1 つの試験）", () => {
  const upto = (last: (typeof HAPPY)[number], without?: (typeof HAPPY)[number]): Row[] => happyTo(1, last).filter((row) => row.event !== without);
  const closedRow = r(1, "handover_closed", { reason: "expired_unsettled" });
  const escalatedRow = r(1, "source_reconcile_escalated", { reason: "search_incomplete" });

  // 前の行（after）: その前の行だけを抜いた列の最後の行を、`missing_predecessor` で拒む。
  test.each([
    ["source_pending ← source_credential_bound", [...upto("created"), happyRow(1, "source_pending")]],
    ["handover_budget_reserved ← source_pending", [...upto("source_credential_bound"), happyRow(1, "handover_budget_reserved")]],
    ["source_acknowledged ← handover_budget_reserved", [...upto("source_pending"), happyRow(1, "source_acknowledged")]],
    ["source_settled ← source_acknowledged", [...upto("handover_budget_reserved"), happyRow(1, "source_settled")]],
    ["handover_issuance_reserved ← source_settled", [...upto("source_acknowledged"), happyRow(1, "handover_issuance_reserved")]],
    ["handover_authorization ← handover_issuance_reserved", [...upto("source_settled"), happyRow(1, "handover_authorization")]],
    ["handover_issued ← handover_authorization", [...upto("handover_issuance_reserved"), happyRow(1, "handover_issued")]],
    ["source_displaced ← source_settled", [...upto("source_acknowledged"), r(1, "source_displaced", { lost: inclusionOf(1, 0) })]],
    ["source_realiased ← source_settled", [...upto("source_acknowledged"), r(1, "source_realiased", { inclusion: inclusionOf(1, 1), previous: inclusionOf(1, 0) })]],
    ["handover_closed ← source_credential_bound", [...upto("created"), closedRow]],
    ["source_reconciled ← source_credential_bound", [...upto("created"), reconciledRow(1, "canceled")]],
    ["source_reconcile_escalated ← source_credential_bound", [...upto("created"), escalatedRow]],
  ] as Array<[string, Row[]]>)("after: %s", (_name, rows) => {
    expectRefusedAtLast(rows, "missing_predecessor");
  });

  // 1 度だけ（once）: 同じ行の 2 つ目を `duplicate` で拒む。
  test.each([
    ["created", [happyRow(1, "created"), happyRow(1, "created")]],
    ["source_credential_bound", [...upto("source_credential_bound"), happyRow(1, "source_credential_bound")]],
    ["source_pending", [...upto("source_pending"), happyRow(1, "source_pending")]],
    ["handover_budget_reserved", [...upto("handover_budget_reserved"), happyRow(1, "handover_budget_reserved")]],
    ["source_acknowledged", [...upto("source_acknowledged"), happyRow(1, "source_acknowledged")]],
    ["source_settled", [...upto("source_settled"), happyRow(1, "source_settled")]],
    ["handover_issuance_reserved", [...upto("handover_issuance_reserved"), happyRow(1, "handover_issuance_reserved")]],
    ["handover_authorization", [...upto("handover_authorization"), happyRow(1, "handover_authorization")]],
    ["handover_issued", [...upto("handover_issued"), happyRow(1, "handover_issued")]],
    ["handover_closed", [...upto("source_credential_bound"), closedRow, closedRow]],
    ["source_reconciled", [...upto("source_credential_bound"), reconciledRow(1, "canceled"), reconciledRow(1, "canceled")]],
    ["source_reconcile_escalated", [...upto("source_credential_bound"), escalatedRow, escalatedRow]],
  ] as Array<[string, Row[]]>)("once: %s", (_name, rows) => {
    expectRefusedAtLast(rows, "duplicate");
  });

  test("格上げの理由: 閉じた一覧（ESCALATION_REASON_CODES）の符号だけを受け、一覧の外は字の形が正しくても拒む", () => {
    const escalate = (reason: unknown): Row[] => [...upto("source_credential_bound"), r(1, "source_reconcile_escalated", { reason })];
    for (const reason of ESCALATION_REASON_CODES) expect(() => replay(escalate(reason))).not.toThrow();
    for (const reason of [`a${"b".repeat(63)}`, "search_incomplete_2", "late", "recheck_conflict", `a${"b".repeat(64)}`, "Search", "1st", "_x", "a-b", "a b", "", 3]) expectRefusedAtLast(escalate(reason), "fields");
  });

  // 無いこと（absent）: 前にあってはならない行の後を `forbidden_predecessor` で拒む。
  test("absent: handover_closed は handover_issuance_reserved の後に無い", () => {
    expectRefusedAtLast([...upto("handover_issuance_reserved"), closedRow], "forbidden_predecessor");
  });
  test("absent: source_reconcile_escalated は source_reconciled の後に無い", () => {
    expectRefusedAtLast([...upto("source_credential_bound"), reconciledRow(1, "canceled"), escalatedRow], "forbidden_predecessor");
  });

  /*
   * 上の試験が無い 2 つの規則は、他の検査が先に拒むので、それだけを外しても答えが変わらない（同値の変異）:
   * - bound の after: created（`created` の無い注文の行は、注文の無い行として先に拒む）。
   * - handover_issuance_reserved の absent: handover_closed（閉じた注文は決済の行を持てない: 閉じるのは決済の前か、発行しない決着の後だけ。
   *   予約の after: source_settled が先に拒む）。
   */
  test("表の規則の数（after 13・once 12・absent 3）", () => {
    expect(EVIDENCE_ROW_RULES.flatMap((rule) => rule.after.map((after) => `${rule.event}<${after}`))).toHaveLength(13);
    expect(EVIDENCE_ROW_RULES.filter((rule) => rule.repeat === "once")).toHaveLength(12);
    expect(EVIDENCE_ROW_RULES.flatMap((rule) => rule.absent)).toHaveLength(3);
    expectRefusedAtLast([...upto("source_credential_bound"), closedRow, happyRow(1, "handover_issuance_reserved")], "missing_predecessor");
  });
});

describe("行ごとの条件", () => {
  test("束縛の行: 足した欄が offer の受取先・額・資産・network と、払った者が from と同じ", () => {
    for (const change of [{ to: SIGNER }, { value: "103001" }, { asset: SIGNER }, { network: "eip155:84532" }, { payer: SIGNER }]) {
      expectRefusedAtLast([...happyTo(1, "created"), r(1, "source_credential_bound", boundPatch(1, change))], "value_mismatch");
    }
    // 払った者は正準の形（小文字の hex）だけ: `0X`・大文字を含む形は読み替えずに拒む。受けた行の既存の欄（`boundCredential`）は空にならない。
    for (const payer of [fromOf(1).toUpperCase().replace("0X", "0x"), fromOf(1).replace("0x", "0X"), fromOf(1).replace(/[a-f]/, (letter) => letter.toUpperCase())]) {
      expectRefusedAtLast([...happyTo(1, "created"), r(1, "source_credential_bound", boundPatch(1, { payer }))], "fields");
    }
    const bound = replay(happyTo(1, "source_credential_bound")).byPaymentId(pid(1))!.boundCredential;
    expect(bound).toEqual({ digest: hex("digest-1"), payer: fromOf(1), validBefore: 1_800_000_100 });
  });

  test("created: 受信の値の 2 つの所（source の欄と、買い手が署名する offer）が同じ", () => {
    const changed = (mutate: (patch: { source: Record<string, unknown> & { offer: Record<string, unknown> } }) => void): Row => {
      const patch = JSON.parse(JSON.stringify(markedCreated(1))) as { source: Record<string, unknown> & { offer: Record<string, unknown> } };
      mutate(patch);
      return r(1, "created", patch);
    };
    expectRefusedAtLast([changed((p) => (p.source.offer.asset = SIGNER))], "value_mismatch");
    expectRefusedAtLast([changed((p) => (p.source.asset = SIGNER))], "value_mismatch");
    expectRefusedAtLast([changed((p) => (p.source.offer.network = "eip155:1"))], "value_mismatch");
    expectRefusedAtLast([changed((p) => (p.source.network = "eip155:1"))], "value_mismatch");
    expectRefusedAtLast([changed((p) => (p.source.amount = "103001"))], "value_mismatch");
    // offer の額は既存の読み取り（価格の合計と同じ）が先に読めない注文にする。
    expectRefusedAtLast([changed((p) => (p.source.offer.amount = "103001"))], "created_unreadable");
    // 大文字・小文字の違いだけの資産は同じ資産。
    expect(() => replay([changed((p) => (p.source.offer.asset = MAINNET_USDC.toLowerCase()))])).not.toThrow();
  });

  test("注文の digest は 1 つの注文だけ（再生でも、走っている間と同じく拒む）", () => {
    const second = markedCreated(1);
    expectRefusedAtLast([happyRow(1, "created"), { paymentId: pid(2), event: "created", patch: { ...second, quoteId: "0xq-other", requestId: (second["requestId"] as string) } }], "order_digest_taken");
  });

  test("予算の予約: 2 つの足（受信の合計と上流の元本）", () => {
    const legs = (amounts: string[]): Record<string, unknown> => ({ reservation: { legs: amounts.map((amount) => ({ network: NET, asset: MAINNET_USDC, amount })) } });
    expectRefusedAtLast([...happyTo(1, "source_pending"), r(1, "handover_budget_reserved", legs(["103000", "100000", "1"]))], "fields");
    expectRefusedAtLast([...happyTo(1, "source_pending"), r(1, "handover_budget_reserved", legs(["103000", "1e5"]))], "fields");
    const good = legs(["103000", "100000"]) as { reservation: { legs: Array<Record<string, unknown>> } };
    const withLeg = (index: number, leg: Record<string, unknown>): Record<string, unknown> => ({ reservation: { legs: good.reservation.legs.map((each, k) => (k === index ? leg : each)) } });
    for (const leg of [{ ...good.reservation.legs[0], bucket: "x" }, { ...good.reservation.legs[0], network: 8453 }, { ...good.reservation.legs[0], asset: null }, { amount: "103000", asset: MAINNET_USDC }]) {
      expectRefusedAtLast([...happyTo(1, "source_pending"), r(1, "handover_budget_reserved", withLeg(0, leg))], "fields");
    }
    expectRefusedAtLast([...happyTo(1, "source_pending"), r(1, "handover_budget_reserved", { ...good, extra: 1 })], "fields");
    expectRefusedAtLast([...happyTo(1, "source_pending"), r(1, "handover_budget_reserved", { reservation: { ...good.reservation, extra: 1 } })], "fields");
    expectRefusedAtLast([...happyTo(1, "source_pending"), r(1, "handover_budget_reserved", legs(["100000", "103000"]))], "value_mismatch");
    expectRefusedAtLast([...happyTo(1, "source_pending"), r(1, "handover_budget_reserved", legs(["103000", "99999"]))], "value_mismatch");
  });

  test("source_settled: 払った者・eventId・受け付けの hash・証拠の中の値", () => {
    const prefix = happyTo(1, "source_acknowledged");
    expectRefusedAtLast([...prefix, r(1, "source_settled", settledPatch(1, { payer: SIGNER }))], "value_mismatch");
    // 払った者は正準の形（小文字の hex）だけ（束縛の行と同じ。読み替えない）。
    expectRefusedAtLast([...prefix, r(1, "source_settled", settledPatch(1, { payer: fromOf(1).replace(/[a-f]/, (letter) => letter.toUpperCase()) }))], "fields");
    expectRefusedAtLast([...prefix, r(1, "source_settled", settledPatch(1, { eventId: nonceOf(2) }))], "value_mismatch");
    // 取り込みの hash が受け付けの hash と違い、受け付けの hash が観測した別の hash にも無い。
    expectRefusedAtLast([...prefix, r(1, "source_settled", settledPatch(1, { txRef: txOf(1, 5) }))], "value_mismatch");
    // 受け付けの hash が観測した別の hash にあれば受ける（載り直し）。
    expect(() => replay([...prefix, r(1, "source_settled", settledPatch(1, { txRef: txOf(1, 5), evidence: { observed: [txOf(1, 0)] } }))])).not.toThrow();
    const inconsistent: Array<Record<string, unknown>> = [
      { confirmations: "0" },
      { confirmations: "22" },
      { observedHead: { number: "99", hash: blockHashOf("head") } },
      { observed: [txOf(1, 7), txOf(1, 7)] },
      { observed: [txOf(1, 0)] },
    ];
    for (const evidence of inconsistent) expectRefusedAtLast([...prefix, r(1, "source_settled", settledPatch(1, { evidence }))], "evidence_inconsistent");
    // 深さはちょうど頭までの数まで受ける。
    expect(() => replay([...prefix, r(1, "source_settled", settledPatch(1, { evidence: { confirmations: "21" } }))])).not.toThrow();
    const malformed: Array<Record<string, unknown>> = [
      { observed: Array.from({ length: MAX_OBSERVED_ALIASES + 1 }, (_, k) => txOf(9, k)) },
      { observed: ["0x1234"] },
      { observed: "none" },
      { confirmations: 20 },
      { inclusion: { blockNumber: "100", blockHash: blockHashOf("1-0") } },
      { observedHead: { number: "120" } },
      { extra: true },
    ];
    for (const evidence of malformed) expectRefusedAtLast([...prefix, r(1, "source_settled", settledPatch(1, { evidence }))], "fields");
    expectRefusedAtLast([...prefix, r(1, "source_settled", settledPatch(1, { txRef: "0x12" }))], "fields");
    expectRefusedAtLast([...prefix, r(1, "source_settled", settledPatch(1, { eventId: 5 }))], "fields");
    expectRefusedAtLast([...prefix, r(1, "source_settled", settledPatch(1, { payer: 5 }))], "fields");
    expectRefusedAtLast([...prefix, r(1, "source_settled", { ...settledPatch(1), evidence: "x" })], "fields");
  });

  test("発行の予約: 鍵は束縛の行から計算した形（取引の hash を含まない）、注文は created の注文", () => {
    const prefix = happyTo(1, "source_settled");
    expectRefusedAtLast([...prefix, r(1, "handover_issuance_reserved", { orderDigest: orderDigestOf(1), inboundIdentity: `x402|${NET}|${txOf(1, 0)}|${nonceOf(1)}` })], "value_mismatch");
    expectRefusedAtLast([...prefix, r(1, "handover_issuance_reserved", { orderDigest: orderDigestOf(2), inboundIdentity: issuanceReservationKeyOf({ network: NET, asset: USDC, from: fromOf(1), nonce: nonceOf(1) }) })], "value_mismatch");
  });

  test("block の組: 同じ高さなら同じ hash、違う高さなら違う hash（取り込み・頭・確定の anchor・記録した組）", () => {
    const prefix = happyTo(1, "source_acknowledged");
    // 取り込みと頭が同じ高さで違う hash（confirmations が 1 でも）。
    expectRefusedAtLast([...prefix, r(1, "source_settled", settledPatch(1, { evidence: { observedHead: { number: "100", hash: blockHashOf("other") }, confirmations: "1" } }))], "evidence_inconsistent");
    expect(() => replay([...prefix, r(1, "source_settled", settledPatch(1, { evidence: { observedHead: { number: "100", hash: blockHashOf("1-0") }, confirmations: "1" } }))])).not.toThrow();
    // 違う高さで同じ hash。
    expectRefusedAtLast([...prefix, r(1, "source_settled", settledPatch(1, { evidence: { observedHead: { number: "120", hash: blockHashOf("1-0") } } }))], "evidence_inconsistent");
    const settled = happyTo(1, "source_settled");
    // 確定の anchor と取り込みが同じ高さで違う hash。
    expectRefusedAtLast([...settled, r(1, "source_reconciled", { outcome: "finalized", inclusion: inclusionOf(1, 0), finalizedAnchor: { number: "100", hash: blockHashOf("other") } })], "evidence_inconsistent");
    expect(() => replay([...settled, r(1, "source_reconciled", { outcome: "finalized", inclusion: inclusionOf(1, 0), finalizedAnchor: { number: "100", hash: blockHashOf("1-0") } })])).not.toThrow();
    // 確定の anchor と、記録した頭（120）が同じ高さで違う hash。違う高さで同じ hash。
    expectRefusedAtLast([...settled, r(1, "source_reconciled", { outcome: "finalized", inclusion: inclusionOf(1, 0), finalizedAnchor: { number: "120", hash: blockHashOf("other") } })], "evidence_inconsistent");
    expectRefusedAtLast([...settled, r(1, "source_reconciled", { outcome: "canceled", finalizedAnchor: { number: "130", hash: blockHashOf("head") } })], "evidence_inconsistent");
    // 運用者の示した取り込みと anchor（記録の無い注文）。
    expectRefusedAtLast([...prefix, r(1, "source_reconciled", { outcome: "paid_finalized", inclusion: inclusionOf(1, 0), finalizedAnchor: { number: "100", hash: blockHashOf("other") } })], "evidence_inconsistent");
    // 外れた後は、外れた chain の組とは照らさない（載り直しの chain では、同じ高さで hash が違ってよい）。
    const reorged: Record<string, string> = { ...inclusionOf(1, 1), blockNumber: "100" };
    expect(() =>
      replay([...settled, r(1, "source_displaced", { lost: inclusionOf(1, 0) }), r(1, "source_realiased", { inclusion: reorged, previous: inclusionOf(1, 0) }), r(1, "source_reconciled", { outcome: "finalized", inclusion: reorged, finalizedAnchor: { number: "120", hash: blockHashOf("other") } })]),
    ).not.toThrow();
    // 外れている間の決着（取り込みの無い結果）の anchor も、外れた chain の組とは照らさない。
    expect(() => replay([...settled, r(1, "source_displaced", { lost: inclusionOf(1, 0) }), r(1, "source_reconciled", { outcome: "canceled", finalizedAnchor: { number: "100", hash: blockHashOf("other") } })])).not.toThrow();
    // 載り直しの後は、新しい取り込みと照らす（取り込みを持たない決着の anchor も）。
    expectRefusedAtLast(
      [...settled, r(1, "source_displaced", { lost: inclusionOf(1, 0) }), r(1, "source_realiased", { inclusion: reorged, previous: inclusionOf(1, 0) }), r(1, "source_reconciled", { outcome: "canceled", finalizedAnchor: { number: "100", hash: blockHashOf("other") } })],
      "evidence_inconsistent",
    );
    expectRefusedAtLast(
      [...settled, r(1, "source_displaced", { lost: inclusionOf(1, 0) }), r(1, "source_realiased", { inclusion: reorged, previous: inclusionOf(1, 0) }), r(1, "source_reconciled", { outcome: "finalized", inclusion: reorged, finalizedAnchor: { number: "200", hash: reorged.blockHash } })],
      "evidence_inconsistent",
    );
  });

  test("取り込みの持ち主: 1 つの log の位置は 1 つの注文だけ（決済・載り直し・運用者の決着）。同じ取引の別の log の位置は別の注文でよい", () => {
    const first = happyTo(1, "source_settled");
    // 注文 2 が、注文 1 の取り込みと同じ block・log の位置（別の取引の hash でも）。
    const sameBlockLog = { ...inclusionOf(1, 0), txRef: txOf(2, 0) };
    const settleAt = (inclusion: Record<string, string>): Row =>
      r(2, "source_settled", settledPatch(2, { txRef: inclusion["txRef"], evidence: { inclusion: { blockNumber: inclusion["blockNumber"], blockHash: inclusion["blockHash"], logIndex: inclusion["logIndex"] } } }));
    const second = (last: Row, ack = last.patch["txRef"] as string): Row[] => [...happyTo(2, "handover_budget_reserved"), r(2, "source_acknowledged", { ackTxRef: ack, kind: "success" }), last];
    expectRefusedAtLast([...first, ...second(settleAt(sameBlockLog))], "alias_collision");
    // 同じ取引・同じ log の位置でも、block が別なら別の位置（`logIndex` は block の中の位置。取引との組は鍵にしない）。
    expect(() => replay([...first, ...second(settleAt({ ...inclusionOf(1, 0), blockHash: blockHashOf("2-0") }))])).not.toThrow();
    // 同じ取引の、別の log の位置は受ける。
    const otherLog = { ...inclusionOf(1, 0), logIndex: "4" };
    const both = replay([...first, ...second(settleAt(otherLog))]);
    expect(both.markedLedger!.aliasIndex.get(txOf(1, 0))).toEqual([pid(1), pid(2)]);
    // 載り直し: 注文 2 が外れて、今も注文 1 の取り込みである位置に載り直す。
    const displaced2 = [...first, ...second(settleAt(otherLog)), r(2, "source_displaced", { lost: otherLog })];
    expectRefusedAtLast([...displaced2, r(2, "source_realiased", { inclusion: inclusionOf(1, 0), previous: otherLog })], "alias_collision");
    // 運用者の示した取引での決着（`paid_finalized`）。
    expectRefusedAtLast([...first, ...happyTo(2, "source_credential_bound"), reconciledRow(2, "paid_finalized", inclusionOf(1, 0))], "alias_collision");
    // 持ち主は今の取り込みだけ: 外れた位置は放す（別の注文が持てる）。載り直した新しい位置を持つ。
    const realiased1 = [...first, r(1, "source_displaced", { lost: inclusionOf(1, 0) }), r(1, "source_realiased", { inclusion: inclusionOf(1, 1), previous: inclusionOf(1, 0) })];
    const owners = replay(realiased1).markedLedger!.inclusionOwners;
    expect([...owners]).toEqual([[`${blockHashOf("1-1")}|3`, pid(1)]]);
    expect(() => replay([...realiased1, ...happyTo(2, "source_credential_bound"), reconciledRow(2, "paid_finalized", inclusionOf(1, 0))])).not.toThrow();
    expectRefusedAtLast([...realiased1, ...happyTo(2, "source_credential_bound"), reconciledRow(2, "paid_finalized", inclusionOf(1, 1))], "alias_collision");
    // 外れている間に別の注文が持った位置へ、元の取り込みと同じまま戻る載り直しは拒む（空いていれば受ける: 別の試験）。
    const displaced1 = [...first, r(1, "source_displaced", { lost: inclusionOf(1, 0) })];
    expect(replay(displaced1).markedLedger!.inclusionOwners.size).toBe(0);
    expectRefusedAtLast(
      [...displaced1, ...happyTo(2, "source_credential_bound"), reconciledRow(2, "paid_finalized", inclusionOf(1, 0)), r(1, "source_realiased", { inclusion: inclusionOf(1, 0), previous: inclusionOf(1, 0) })],
      "alias_collision",
    );
  });

  test("reorg で同じ取引の 2 つの authorization の位置が入れ替わる（別の block に載り直す）のは受ける", () => {
    const tx = txOf(1, 0);
    const at = (blockLabel: string, blockNumber: string, logIndex: string): Record<string, string> => ({ txRef: tx, blockNumber, blockHash: blockHashOf(blockLabel), logIndex });
    const settleAt = (n: number, inclusion: Record<string, string>): Row =>
      r(n, "source_settled", settledPatch(n, { txRef: tx, evidence: { inclusion: { blockNumber: inclusion["blockNumber"], blockHash: inclusion["blockHash"], logIndex: inclusion["logIndex"] } } }));
    const toSettled = (n: number, inclusion: Record<string, string>): Row[] => [...happyTo(n, "handover_budget_reserved"), r(n, "source_acknowledged", { ackTxRef: tx, kind: "success" }), settleAt(n, inclusion)];
    const rows = [
      ...toSettled(1, at("b0", "100", "3")),
      ...toSettled(2, at("b0", "100", "4")),
      r(1, "source_displaced", { lost: at("b0", "100", "3") }),
      r(2, "source_displaced", { lost: at("b0", "100", "4") }),
      // 新しい block では、注文 2 が前の注文 1 の位置（3）に、注文 1 が 4 に来る。
      r(2, "source_realiased", { inclusion: at("b1", "101", "3"), previous: at("b0", "100", "4") }),
      r(1, "source_realiased", { inclusion: at("b1", "101", "4"), previous: at("b0", "100", "3") }),
    ];
    const ledger = replay(rows).markedLedger!;
    expect(ledger.orders.get(pid(1))!.alias).toEqual(at("b1", "101", "4"));
    expect(ledger.orders.get(pid(2))!.alias).toEqual(at("b1", "101", "3"));
    expect(new Map(ledger.inclusionOwners)).toEqual(new Map([[`${blockHashOf("b1")}|3`, pid(2)], [`${blockHashOf("b1")}|4`, pid(1)]]));
    // 同じ block・同じ log の位置の 2 つの注文は拒む。
    expectRefusedAtLast([...rows.slice(0, -1), r(1, "source_realiased", { inclusion: at("b1", "101", "3"), previous: at("b0", "100", "3") })], "alias_collision");
  });

  test("consumed reservation survives replay", async () => {
    // 消費した予約の鍵は、再生の後も消費したまま: 同じ鍵の 2 つ目の予約は `reservation_consumed`。
    // 2 つの注文が同じ authorization を持つ記録は、store の口からは作れない（持ち主の索引が 2 つ目の束縛を拒む。P-T4c）。そこで、journal の行で
    // 鍵を消費し（注文 1 の予約）、別の authorization で決済した注文 2 を書き、**再生で作った記録**の上で、注文 2 の束縛だけを注文 1 のものに
    // 置き換えた記録を手で組む（索引とは別の守り: 予約の鍵の消費そのものを確かめる）。
    const KEY = issuanceReservationKeyOf({ network: NET, asset: USDC, from: fromOf(1), nonce: nonceOf(1) });
    const reserve = r(2, "handover_issuance_reserved", { orderDigest: orderDigestOf(2), inboundIdentity: KEY });
    /** 再生・追記で作った記録の、注文 2 の束縛を注文 1 のものにした記録の上で、注文 2 が同じ鍵を予約しようとした答え。 */
    const secondReservation = (ledger: MarkedLedger) => {
      const shared = { ...ledger.orders.get(pid(2))!, bound: ledger.orders.get(pid(1))!.bound! };
      return reduceMarkedRow({ ...ledger, orders: new Map([...ledger.orders, [pid(2), shared]]) }, { seq: 99, ...reserve }, { status: "source_settled", refundHeld: () => false });
    };
    const { config, journal } = await freshMarked();
    const store = await loadLive(journal);
    for (const row of [...happyTo(1, "handover_issuance_reserved"), ...happyTo(2, "source_settled")]) await store.append(row.paymentId, row.event, row.patch);
    // 走っている間の記録。
    expect(secondReservation(store.markedLedger!)).toEqual({ ok: false, violation: "reservation_consumed" });
    await journal.close();
    const reopened = await openMarked(config);
    // 再生（開き直した journal の行だけから）: 鍵は消費したままで、2 つ目の予約を拒む。
    const restored = IntentStore.replayMarked(reopened.records);
    expect(restored.markedLedger!.consumed.has(KEY)).toBe(true);
    expect(secondReservation(restored.markedLedger!)).toEqual({ ok: false, violation: "reservation_consumed" });
    // 対照: 鍵を消費した行（注文 1 の予約）の無い再生では、同じ記録の同じ予約は通る（拒む理由は、消費だけ）。
    const unconsumed = IntentStore.replayMarked(recordsOf([...happyTo(1, "source_settled"), ...happyTo(2, "source_settled")]));
    expect(unconsumed.markedLedger!.consumed.has(KEY)).toBe(false);
    expect(secondReservation(unconsumed.markedLedger!).ok).toBe(true);
    // 起動の道（照合の行を書いた後）でも、鍵は消費したままで、追記は 1 バイトも書かずに断る。
    const loaded = await IntentStore.load(reopened);
    expect(secondReservation(loaded.markedLedger!)).toEqual({ ok: false, violation: "reservation_consumed" });
    const bytes = readFileSync(config.journalPath).toString("hex");
    expect(loaded.statusOf(pid(2))).toBe("paid_undelivered");
    await expect(loaded.append(reserve.paymentId, reserve.event, reserve.patch)).rejects.toThrow(MarkedRowRefusedError);
    expect(readFileSync(config.journalPath).toString("hex")).toBe(bytes);
  });

  test("終わった注文（終端）の後に、発行の道の行を足さない。見届けの行は足せる", () => {
    expectRefusedAtLast([...happyTo(1, "source_pending"), r(1, "unknown", { outcome: "none", reason: "x" }), happyRow(1, "handover_budget_reserved")], "order_finished");
    expectRefusedAtLast([...happyTo(1, "source_acknowledged"), r(1, "unknown", { outcome: "none", reason: "x" }), happyRow(1, "source_settled")], "order_finished");
    expectRefusedAtLast([...happyTo(1, "created"), r(1, "source_failed", { outcome: "not_sent", reason: "x" }), happyRow(1, "source_credential_bound")], "order_finished");
    expectRefusedAtLast([...happyTo(1, "source_pending"), r(1, "unknown", { outcome: "none" }), r(1, "unknown", { outcome: "none" })], "order_finished");
    expect(() => replay([...happyTo(1, "source_settled"), r(1, "unknown", {}), r(1, "source_displaced", { lost: inclusionOf(1, 0) }), r(1, "source_reconcile_escalated", { reason: "search_not_found" })])).not.toThrow();
  });

  test("既存の終わりの行の条件: 受け付けの後の拒否、予約の後・決済の前の paid_undelivered", () => {
    expectRefusedAtLast([...happyTo(1, "source_acknowledged"), r(1, "source_failed", { outcome: "rejected" })], "status_conflict");
    expectRefusedAtLast([...happyTo(1, "handover_issuance_reserved"), r(1, "paid_undelivered", { outcome: "not_sent" })], "status_conflict");
    expectRefusedAtLast([...happyTo(1, "source_acknowledged"), r(1, "paid_undelivered", { outcome: "not_sent" })], "status_conflict");
    expect(() => replay([...happyTo(1, "source_settled"), r(1, "paid_undelivered", { outcome: "not_sent" })])).not.toThrow();
  });

  test("署名の期限の行は、発行の後に 1 度だけ", () => {
    expectRefusedAtLast([...happyTo(1, "handover_authorization"), r(1, "handover_credential_expired")], "missing_predecessor");
    expectRefusedAtLast([...happyTo(1, "handover_issued"), r(1, "handover_credential_expired"), r(1, "handover_credential_expired")], "duplicate");
  });

  test("閉じる行: 予約の後は無い、期限で閉じるのは決済の無い注文、決着で閉じるのは発行しない決着の後。閉じた後は決済に進まない", () => {
    expectRefusedAtLast([...happyTo(1, "handover_issuance_reserved"), r(1, "handover_closed", { reason: "expired_unsettled" })], "forbidden_predecessor");
    expectRefusedAtLast([...happyTo(1, "source_settled"), r(1, "handover_closed", { reason: "expired_unsettled" })], "status_conflict");
    // P-T5c: 受け付けた（`source_acknowledged`）注文も期限では閉じない（払われたかもしれない。見届けの決着の後に `reconciled_without_settlement` で閉じる）。
    expectRefusedAtLast([...happyTo(1, "source_acknowledged"), r(1, "handover_closed", { reason: "expired_unsettled" })], "status_conflict");
    expectRefusedAtLast([...happyTo(1, "source_credential_bound"), r(1, "handover_closed", { reason: "reconciled_without_settlement" })], "status_conflict");
    expectRefusedAtLast([...happyTo(1, "source_settled"), reconciledRow(1, "finalized", inclusionOf(1, 0)), r(1, "handover_closed", { reason: "reconciled_without_settlement" })], "status_conflict");
    expect(() => replay([...happyTo(1, "source_credential_bound"), reconciledRow(1, "canceled"), r(1, "handover_closed", { reason: "reconciled_without_settlement" })])).not.toThrow();
    // 閉じた注文は終端（`closed`）: 決済の行も、2 つ目の終わり（再起動の照合の unknown など）も受けない。見届けの行（決着）は受ける。
    expectRefusedAtLast([...happyTo(1, "source_credential_bound"), r(1, "handover_closed", { reason: "expired_unsettled" }), happyRow(1, "source_pending")], "order_finished");
    expectRefusedAtLast([...happyTo(1, "source_credential_bound"), r(1, "handover_closed", { reason: "expired_unsettled" }), r(1, "unknown", { outcome: "none", reason: "interrupted_at_restart" })], "order_finished");
    expect(() => replay([...happyTo(1, "source_credential_bound"), r(1, "handover_closed", { reason: "expired_unsettled" }), reconciledRow(1, "unused_after_expiry")])).not.toThrow();
    // 終端の注文は閉じない（2 つ目の終わりを作らない）。
    expectRefusedAtLast([...happyTo(1, "source_credential_bound"), r(1, "source_failed", { outcome: "not_sent", reason: "verify_failed" }), r(1, "handover_closed", { reason: "expired_unsettled" })], "status_conflict");
    const closed = replay([...happyTo(1, "source_credential_bound"), r(1, "handover_closed", { reason: "expired_unsettled" })]);
    expect(closed.statusOf(pid(1))).toBe("closed");
    expect(closed.markedWitnessQueue()).toEqual({ settlement: [pid(1)], closing: [] });
    expect(closed.markedIssuanceQueue()).toEqual([]);
    expectRefusedAtLast([...happyTo(1, "source_credential_bound"), r(1, "handover_closed", { reason: "expired_unsettled" }), r(1, "handover_closed", { reason: "expired_unsettled" })], "duplicate");
  });

  test("決着の後は決済に進まない（続き）。発行しない決着の後は発行の述語が偽", () => {
    expectRefusedAtLast([...happyTo(1, "source_pending"), reconciledRow(1, "unused_after_expiry"), happyRow(1, "handover_budget_reserved")], "settlement_blocked");
    expectRefusedAtLast([...happyTo(1, "source_acknowledged"), reconciledRow(1, "paid_finalized", inclusionOf(1, 0)), happyRow(1, "source_settled")], "issuance_blocked");
  });

  test("署名の前の記録は、述語が偽なら書かない（外れている間）", () => {
    expectRefusedAtLast([...happyTo(1, "handover_issuance_reserved"), r(1, "source_displaced", { lost: inclusionOf(1, 0) }), happyRow(1, "handover_authorization")], "issuance_blocked");
  });

  test("返金の保留は発行の述語を偽にする（store の側の事実として渡る）", () => {
    const ledger = ledgerAfter(happyTo(1, "source_settled"));
    const reserve = { seq: 7, ...happyRow(1, "handover_issuance_reserved") };
    const asked: Array<readonly string[]> = [];
    const held = (txRefs: readonly string[]): boolean => {
      asked.push(txRefs);
      return true;
    };
    expect(reduceMarkedRow(ledger, reserve, { status: "source_settled", refundHeld: held })).toEqual({ ok: false, violation: "issuance_blocked" });
    // 保留は、この注文の別名と受け付けの hash で探す。
    expect(asked.at(-1)).toEqual([txOf(1, 0)]);
    expect(reduceMarkedRow(ledger, reserve, { status: "source_settled", refundHeld: () => false }).ok).toBe(true);
    // reducer は純粋: 渡した記録を書き換えない。
    expect(ledger.consumed.size).toBe(0);
  });

  test("store が返す記録は写し（裏の Map・Set を書き換えても store の状態は変わらない）", () => {
    const store = replay(happyTo(1, "source_settled"));
    const before = markedStateOf(store);
    const view = store.markedLedger!;
    (view.orders as Map<string, unknown>).delete(pid(1));
    (view.aliasIndex as Map<string, unknown>).clear();
    (view.inclusionOwners as Map<string, unknown>).clear();
    (view.orderDigests as Map<string, unknown>).clear();
    (view.consumed as Set<string>).add("x");
    expect(markedStateOf(store)).toEqual(before);
  });

  test("source_settled の直前の状態は source_acknowledged（状態そのものの検査）", () => {
    const ledger = ledgerAfter(happyTo(1, "source_acknowledged"));
    const settled = { seq: 6, ...happyRow(1, "source_settled") };
    expect(reduceMarkedRow(ledger, settled, { status: "source_pending", refundHeld: () => false })).toEqual({ ok: false, violation: "status_conflict" });
    expect(reduceMarkedRow(ledger, settled, { status: "source_acknowledged", refundHeld: () => false }).ok).toBe(true);
  });

  test("store の返金の予定（保留）は、store から reducer の述語へ渡る", () => {
    const held = replay([...happyTo(1, "source_settled"), refundRow(1, txOf(1, 0))]);
    expect(held.issuanceBlockersFor(pid(1))).toEqual(["refund_hold"]);
    expect(held.markedIssuanceQueue()).toEqual([{ paymentId: pid(1), blockers: ["refund_hold"] }]);
    expectRefusedAtLast([...happyTo(1, "source_settled"), refundRow(1, txOf(1, 0)), happyRow(1, "handover_issuance_reserved")], "issuance_blocked");
  });

  test("hold before settlement: 決済の前に、これから取り込む hash に置いた保留も source_settled を止める", () => {
    expectRefusedAtLast([...happyTo(1, "source_acknowledged"), refundRow(1, txOf(1, 0)), happyRow(1, "source_settled")], "issuance_blocked");
    // 決済の前の問い合わせも、受け付けの hash の保留を理由に挙げる。
    expect(replay([...happyTo(1, "source_acknowledged"), refundRow(1, txOf(1, 0))]).issuanceBlockersFor(pid(1))).toContain("refund_hold");
    // 観測した別の hash（載り直しの前の hash）の保留も同じ。
    const replaced = r(1, "source_settled", settledPatch(1, { txRef: txOf(1, 5), evidence: { observed: [txOf(1, 0)] } }));
    expectRefusedAtLast([...happyTo(1, "source_acknowledged"), refundRow(1, txOf(1, 0)), replaced], "issuance_blocked");
    // 行が新しく持ち込む取り込みの hash（受け付けの hash と違う）に置いた保留。
    expectRefusedAtLast([...happyTo(1, "source_acknowledged"), refundRow(1, txOf(1, 5)), replaced], "issuance_blocked");
    // 観測した、受け付けの hash でもない別の hash の保留も同じ。
    const observedOther = r(1, "source_settled", settledPatch(1, { txRef: txOf(1, 5), evidence: { observed: [txOf(1, 0), txOf(1, 6)] } }));
    expectRefusedAtLast([...happyTo(1, "source_acknowledged"), refundRow(1, txOf(1, 6)), observedOther], "issuance_blocked");
    // 決済の後: 観測した別の hash（受け付けの hash でも取り込みでもない）に置いた保留も、述語・列・予約・署名の前の記録を止める（観測した hash は注文に残る）。
    const settledObserved = [...happyTo(1, "source_acknowledged"), r(1, "source_settled", settledPatch(1, { evidence: { observed: [txOf(1, 6)] } }))];
    const heldObserved = replay([...settledObserved, refundRow(1, txOf(1, 6))]);
    expect(heldObserved.issuanceBlockersFor(pid(1))).toEqual(["refund_hold"]);
    expect(heldObserved.markedIssuanceQueue()).toEqual([{ paymentId: pid(1), blockers: ["refund_hold"] }]);
    expect(heldObserved.markedLedger!.orders.get(pid(1))!.identities).toEqual([txOf(1, 0), txOf(1, 6)]);
    expectRefusedAtLast([...settledObserved, refundRow(1, txOf(1, 6)), happyRow(1, "handover_issuance_reserved")], "issuance_blocked");
    expectRefusedAtLast([...settledObserved, happyRow(1, "handover_issuance_reserved"), refundRow(1, txOf(1, 6)), happyRow(1, "handover_authorization")], "issuance_blocked");
    // 決済の後: 取り込みと違う、受け付けの hash（観測した別の hash）に置いた保留も、予約を止める。
    expectRefusedAtLast([...happyTo(1, "source_acknowledged"), replaced, refundRow(1, txOf(1, 0)), happyRow(1, "handover_issuance_reserved")], "issuance_blocked");
  });

  test("hold on replacement hash: 載り直しの後の hash に置いた保留は、予約と署名の前の記録を止める", () => {
    const realiased = [...happyTo(1, "source_settled"), r(1, "source_displaced", { lost: inclusionOf(1, 0) }), r(1, "source_realiased", { inclusion: inclusionOf(1, 1), previous: inclusionOf(1, 0) })];
    expect(replay([...realiased, refundRow(1, txOf(1, 1))]).issuanceBlockersFor(pid(1))).toEqual(["refund_hold"]);
    expectRefusedAtLast([...realiased, refundRow(1, txOf(1, 1)), happyRow(1, "handover_issuance_reserved")], "issuance_blocked");
    expectRefusedAtLast([...realiased, happyRow(1, "handover_issuance_reserved"), refundRow(1, txOf(1, 1), 2), happyRow(1, "handover_authorization")], "issuance_blocked");
  });

  test("hold on previous alias: 前の別名（外れた取り込みの hash）に置いた保留も止める", () => {
    const realiased = [...happyTo(1, "source_settled"), r(1, "source_displaced", { lost: inclusionOf(1, 0) }), r(1, "source_realiased", { inclusion: inclusionOf(1, 1), previous: inclusionOf(1, 0) })];
    expectRefusedAtLast([...realiased, refundRow(1, txOf(1, 0)), happyRow(1, "handover_issuance_reserved")], "issuance_blocked");
    // 受け付けの hash でも今の別名でもない、途中の別名（2 度目の載り直しの前の hash）。
    const twice = [...realiased, r(1, "source_displaced", { lost: inclusionOf(1, 1) }), r(1, "source_realiased", { inclusion: inclusionOf(1, 2), previous: inclusionOf(1, 1) })];
    expect(replay([...twice, refundRow(1, txOf(1, 1))]).issuanceBlockersFor(pid(1))).toEqual(["refund_hold"]);
    expectRefusedAtLast([...twice, refundRow(1, txOf(1, 1)), happyRow(1, "handover_issuance_reserved")], "issuance_blocked");
  });
});

describe("返金の保留の答えは 1 つ（述語・発行の列・refundHeldPayment・予約の結果）", () => {
  const ack = happyTo(1, "source_acknowledged");
  const displace = (k: number): Row => r(1, "source_displaced", { lost: inclusionOf(1, k) });
  const realias = (from: number, to: number): Row => r(1, "source_realiased", { inclusion: inclusionOf(1, to), previous: inclusionOf(1, from) });
  const cases: Array<[string, Row[], string]> = [
    ["受け付けの hash（取り込みと違う）", [...ack, r(1, "source_settled", settledPatch(1, { txRef: txOf(1, 5), evidence: { observed: [txOf(1, 0)] } }))], txOf(1, 0)],
    ["取り込みの hash（受け付けと違う）", [...ack, r(1, "source_settled", settledPatch(1, { txRef: txOf(1, 5), evidence: { observed: [txOf(1, 0)] } }))], txOf(1, 5)],
    ["観測した別の hash", [...ack, r(1, "source_settled", settledPatch(1, { evidence: { observed: [txOf(1, 6)] } }))], txOf(1, 6)],
    ["前の別名（受け付けの hash でない）", [...happyTo(1, "source_settled"), displace(0), realias(0, 1), displace(1), realias(1, 2)], txOf(1, 1)],
    ["今の別名（載り直しの後）", [...happyTo(1, "source_settled"), displace(0), realias(0, 1)], txOf(1, 1)],
  ];

  test.each(cases)("%s", async (_kind, rows, held) => {
    const free = replay(rows);
    expect(free.issuanceBlockersFor(pid(1))).toEqual([]);
    expect(free.refundHeldPayment(pid(1))).toBe(false);
    const store = replay([...rows, refundRow(1, held)]);
    expect(store.issuanceBlockersFor(pid(1))).toEqual(["refund_hold"]);
    expect(store.markedIssuanceQueue()).toEqual([{ paymentId: pid(1), blockers: ["refund_hold"] }]);
    expect(store.refundHeldPayment(pid(1))).toBe(true);
    expect(await store.reserveHandoverIssuance(pid(1), orderDigestOf(1), issuanceReservationKeyOf({ network: NET, asset: USDC, from: fromOf(1), nonce: nonceOf(1) }))).toBe("held");
    expectRefusedAtLast([...rows, refundRow(1, held), happyRow(1, "handover_issuance_reserved")], "issuance_blocked");
  });
});

/** 返金の予定の行（保留を作る）。`inboundKey` は network と取引の hash。 */
function refundRow(n: number, txRef: string, id = 1): Row {
  return r(n, "refund_planned", {
    refundId: `00000000-0000-4000-8000-00000000000${String(id)}`,
    inboundKey: `${NET}|${txRef}`,
    to: fromOf(n),
    amount: "103000",
    asset: MAINNET_USDC,
    network: NET,
    reason: "not_sent",
    evidence: { inbound: { block: { number: "100", hash: blockHashOf(`${n}-0`) }, amount: "103000", payTo: TEST_HANDOVER_RECIPIENT } },
    // 印のある journal の予定は、Router が chain で読んだ対象を持つ（P-T5d）。ここは取引の hash の保留だけを試すので、集合はこの注文と関係の無い
    // authorization 1 つだけ（`authKey` の保留がこの注文に効かないようにする）。
    observed: { authKey: unrelatedAuthKey, logIndex: "4", authKeys: [unrelatedAuthKey], anchor: { number: "130", hash: blockHashOf("refund-anchor") } },
  });
}

const unrelatedAuthKey = authKeyOf({ network: NET, asset: USDC, from: fromOf(900), nonce: nonceOf(900) });

/** 純粋な reducer だけで行を当てはめた記録（状態は store の再生から取る）。 */
function ledgerAfter(rows: readonly Row[]): MarkedLedger {
  let ledger: MarkedLedger = emptyMarkedLedger();
  for (const [index, row] of rows.entries()) {
    const before = replay(rows.slice(0, index));
    const step = reduceMarkedRow(ledger, { seq: index + 1, ...row }, {
      status: before.statusOf(row.paymentId),
      refundHeld: () => false,
      ...(row.event === "created" ? { created: replay([row]).markedLedger!.orders.get(row.paymentId)!.created } : {}),
    });
    if (!step.ok) throw new Error(`unexpected refusal ${step.violation}`);
    ledger = step.ledger;
  }
  return ledger;
}

describe("束縛の行の時刻（10 進の文字列）と数値の境界", () => {
  test.each([
    ["先頭の 0", "01800000100"],
    ["符号 +", "+1800000100"],
    ["符号 -", "-1800000100"],
    ["前の空白", " 1800000100"],
    ["後の空白", "1800000100 "],
    ["指数", "18e8"],
    ["小数点", "1800000100.0"],
    ["16 進", "0x6b49d264"],
    ["空", ""],
    ["数（文字列でない）", 1_800_000_100],
    ["null", null],
  ])("validBefore が %s なら拒む", (_name, validBefore) => {
    expectRefusedAtLast([...happyTo(1, "created"), r(1, "source_credential_bound", boundPatch(1, { validBefore }))], "fields");
  });

  test("validAfter も 10 進の文字列だけ。validAfter < validBefore", () => {
    expectRefusedAtLast([...happyTo(1, "created"), r(1, "source_credential_bound", boundPatch(1, { validAfter: "00" }))], "fields");
    expectRefusedAtLast([...happyTo(1, "created"), r(1, "source_credential_bound", boundPatch(1, { validAfter: "1800000100" }))], "fields");
  });

  test("安全な整数（2^53 − 1）を超える時刻は、uint256 の範囲でも数値の境界で拒む（丸めない）", () => {
    const max = String(Number.MAX_SAFE_INTEGER);
    const store = replay([...happyTo(1, "created"), r(1, "source_credential_bound", boundPatch(1, { validBefore: max }))]);
    // 既存の欄（number）へは検査つきで変換した値。
    expect(store.byPaymentId(pid(1))!.boundCredential).toEqual({ digest: hex("digest-1"), payer: fromOf(1), validBefore: Number.MAX_SAFE_INTEGER });
    expect(store.markedLedger!.orders.get(pid(1))!.bound!.validBefore).toBe(max);
    for (const beyond of [String(Number.MAX_SAFE_INTEGER + 1), "9007199254740993", ((1n << 256n) - 1n).toString()]) {
      expectRefusedAtLast([...happyTo(1, "created"), r(1, "source_credential_bound", boundPatch(1, { validBefore: beyond }))], "time_out_of_range");
    }
    // 既存の欄への変換そのものも検査つき（reducer の後ろの二重の守り。丸めずに投げる）。
    expect(markedIntentPatchOf("source_credential_bound", boundPatch(1, { validBefore: max }))["validBefore"]).toBe(Number.MAX_SAFE_INTEGER);
    for (const bad of [String(Number.MAX_SAFE_INTEGER + 1), "01", "", 5]) expect(() => markedIntentPatchOf("source_credential_bound", boundPatch(1, { validBefore: bad }))).toThrow(/safe integer range/);
    // uint256 を超える値は形の違い。
    expectRefusedAtLast([...happyTo(1, "created"), r(1, "source_credential_bound", boundPatch(1, { validBefore: (1n << 256n).toString() }))], "fields");
  });
});

describe("配備の全体の停止と解除", () => {
  test("停止の中は、束縛・pending・予算の予約（決済）と、source_settled・予約・署名の前の記録（発行）を受けない。受け付けと発行の記録は書ける", () => {
    expectRefusedAtLast([happyRow(1, "created"), haltRow(), happyRow(1, "source_credential_bound")], "settlement_blocked");
    expectRefusedAtLast([...happyTo(1, "source_credential_bound"), haltRow(), happyRow(1, "source_pending")], "settlement_blocked");
    expectRefusedAtLast([...happyTo(1, "source_pending"), haltRow(), happyRow(1, "handover_budget_reserved")], "settlement_blocked");
    expectRefusedAtLast([...happyTo(1, "source_acknowledged"), haltRow(), happyRow(1, "source_settled")], "issuance_blocked");
    expectRefusedAtLast([...happyTo(1, "source_settled"), haltRow(), happyRow(1, "handover_issuance_reserved")], "issuance_blocked");
    expectRefusedAtLast([...happyTo(1, "handover_issuance_reserved"), haltRow(), happyRow(1, "handover_authorization")], "issuance_blocked");
    // 受け付けた応答と、鍵を呼んだ後の発行の記録は、停止の中でも事実として書ける。
    expect(() => replay([...happyTo(1, "handover_budget_reserved"), haltRow(), happyRow(1, "source_acknowledged")])).not.toThrow();
    expect(() => replay([...happyTo(1, "handover_authorization"), haltRow(), happyRow(1, "handover_issued")])).not.toThrow();
  });

  test("別の注文で見た停止は、この注文の述語も偽にする。解除の後は進める", () => {
    const rows = [...happyTo(1, "source_settled"), happyRow(2, "created"), haltRow(pid(2))];
    const halted = replay(rows);
    expect(halted.issuanceBlockersFor(pid(1))).toEqual(["assumption_broken"]);
    expect(halted.settlementBlockersFor(pid(2), "admission")).toEqual(["assumption_broken"]);
    const released = replay([...rows, releaseRow(rows.length)]);
    expect(released.issuanceBlockersFor(pid(1))).toEqual([]);
    expect(() => replay([...rows, releaseRow(rows.length), happyRow(1, "handover_issuance_reserved")])).not.toThrow();
  });

  test("停止の行の違反: 停止の中の 2 つ目、効いていない停止の解除、違う haltSeq、形の違い、知らない注文の名指し", () => {
    expectRefusedAtLast([haltRow(), haltRow()], "deployment_row");
    expectRefusedAtLast([releaseRow(1)], "deployment_row");
    expectRefusedAtLast([happyRow(1, "created"), haltRow(), releaseRow(1)], "deployment_row");
    expectRefusedAtLast([{ ...haltRow(), patch: { ...haltRow().patch, cause: "rpc_timeout" } }], "deployment_row");
    expectRefusedAtLast([haltRow(pid(7))], "orphan_row");
  });

  test("通常の起動は停止を解かない（再起動をまたいで停止が続く）", async () => {
    const { config, journal } = await freshMarked();
    const store = await loadLive(journal);
    for (const row of [happyRow(1, "created"), haltRow()]) await store.append(row.paymentId, row.event, row.patch);
    await journal.close();
    const reloaded = await IntentStore.load(await openMarked(config));
    expect(reloaded.markedLedger!.halt.halted).toBe(2);
    expect(reloaded.settlementBlockersFor(pid(1), "admission")).toEqual(["assumption_broken"]);
  });
});

describe("別名の一括の更新", () => {
  test("source_settled → 外れ → 載り直し: 今の取り込み・注文の別名・全体の索引が 1 つの行で変わる", () => {
    const base = happyTo(1, "source_settled");
    const settled = replay(base).markedLedger!;
    expect(settled.orders.get(pid(1))!.alias).toEqual(inclusionOf(1, 0));
    expect([...settled.aliasIndex]).toEqual([[txOf(1, 0), [pid(1)]]]);
    const displaced = [...base, r(1, "source_displaced", { lost: inclusionOf(1, 0) })];
    expect(replay(displaced).issuanceBlockersFor(pid(1))).toEqual(["displaced"]);
    const realiased = replay([...displaced, r(1, "source_realiased", { inclusion: inclusionOf(1, 1), previous: inclusionOf(1, 0) })]);
    const order = realiased.markedLedger!.orders.get(pid(1))!;
    expect({ alias: order.alias, aliases: order.aliases, displaced: order.displaced }).toEqual({ alias: inclusionOf(1, 1), aliases: [txOf(1, 0), txOf(1, 1)], displaced: false });
    expect([...realiased.markedLedger!.aliasIndex]).toEqual([
      [txOf(1, 0), [pid(1)]],
      [txOf(1, 1), [pid(1)]],
    ]);
    expect(realiased.issuanceBlockersFor(pid(1))).toEqual([]);
    // 同じ取引が別の block に載り直した場合（hash は同じ）: 別名は増えず、今の取り込みだけが変わる。
    const same = { ...inclusionOf(1, 0), blockNumber: "101", blockHash: blockHashOf("1-0b") };
    const rehomed = replay([...displaced, r(1, "source_realiased", { inclusion: same, previous: inclusionOf(1, 0) })]).markedLedger!.orders.get(pid(1))!;
    expect({ alias: rehomed.alias, aliases: rehomed.aliases }).toEqual({ alias: same, aliases: [txOf(1, 0)] });
  });

  test("外れ・載り直しの違反: 外れていないのに載り直し、2 度の外れ、前の取り込みの違い、決着の後（元の取り込みへ戻るのは受ける）", () => {
    const base = happyTo(1, "source_settled");
    const displaced = [...base, r(1, "source_displaced", { lost: inclusionOf(1, 0) })];
    expectRefusedAtLast([...base, r(1, "source_realiased", { inclusion: inclusionOf(1, 1), previous: inclusionOf(1, 0) })], "displacement_state");
    expectRefusedAtLast([...displaced, r(1, "source_displaced", { lost: inclusionOf(1, 0) })], "displacement_state");
    expectRefusedAtLast([...base, r(1, "source_displaced", { lost: inclusionOf(1, 1) })], "value_mismatch");
    expectRefusedAtLast([...displaced, r(1, "source_realiased", { inclusion: inclusionOf(1, 2), previous: inclusionOf(1, 1) })], "value_mismatch");
    // 元の取り込みへ戻る載り直し（reorg が戻った）は受ける。
    const restored = replay([...displaced, r(1, "source_realiased", { inclusion: inclusionOf(1, 0), previous: inclusionOf(1, 0) })]).markedLedger!.orders.get(pid(1))!;
    expect(restored.alias).toEqual(inclusionOf(1, 0));
    expect(restored.displaced).toBe(false);
    expectRefusedAtLast([...base, reconciledRow(1, "finalized", inclusionOf(1, 0)), r(1, "source_displaced", { lost: inclusionOf(1, 0) })], "displacement_state");
    expectRefusedAtLast([...displaced, reconciledRow(1, "unused_after_expiry"), r(1, "source_realiased", { inclusion: inclusionOf(1, 1), previous: inclusionOf(1, 0) })], "displacement_state");
    expectRefusedAtLast([...happyTo(1, "created"), r(1, "source_displaced", { lost: inclusionOf(1, 0) })], "missing_predecessor");
    // 載り直しの行の形（閉じた欄の表、取り込みの形）。
    expectRefusedAtLast([...displaced, r(1, "source_realiased", { inclusion: inclusionOf(1, 1), previous: inclusionOf(1, 0), extra: 1 })], "fields");
    expectRefusedAtLast([...displaced, r(1, "source_realiased", { inclusion: { ...inclusionOf(1, 1), logIndex: "+3" }, previous: inclusionOf(1, 0) })], "fields");
    expectRefusedAtLast([...displaced, r(1, "source_realiased", { inclusion: inclusionOf(1, 1) })], "fields");
  });

  test("運用者の示した取引での決着（paid_finalized）も索引に入る。1 つの取引の別の log の位置なら複数の注文", () => {
    const otherLog = { ...inclusionOf(1, 0), logIndex: "7" };
    const rows = [...happyTo(1, "source_acknowledged"), reconciledRow(1, "paid_finalized", inclusionOf(1, 0)), ...happyTo(2, "source_acknowledged"), reconciledRow(2, "paid_finalized", otherLog)];
    const ledger = replay(rows).markedLedger!;
    expect(ledger.aliasIndex.get(txOf(1, 0))).toEqual([pid(1), pid(2)]);
    expect(ledger.orders.get(pid(2))!.alias).toEqual(otherLog);
    // 同じ log の位置は 1 つの注文だけ（拒んで、何も変えない）。
    expectRefusedAtLast([...happyTo(1, "source_acknowledged"), reconciledRow(1, "paid_finalized", inclusionOf(1, 0)), ...happyTo(2, "source_acknowledged"), reconciledRow(2, "paid_finalized", inclusionOf(1, 0))], "alias_collision");
  });
});

describe("2 つの作業の列（発行の続きと見届け）", () => {
  test("行から別々に作り直す。見届けの 2 つの仕事は互いに独立", () => {
    const rows = [
      ...happyTo(1, "source_settled"),
      ...happyTo(2, "source_credential_bound"),
      ...happyTo(3, "handover_issued"),
      ...happyTo(4, "source_credential_bound"),
      reconciledRow(4, "canceled"),
      ...happyTo(5, "source_credential_bound"),
      r(5, "handover_closed", { reason: "expired_unsettled" }),
      happyRow(6, "created"),
    ];
    const store = replay(rows);
    expect(store.markedIssuanceQueue()).toEqual([{ paymentId: pid(1), blockers: [] }]);
    // 決着: 束縛があり決着の無い注文（発行済みの 3 も、閉じた 5 も残る）。閉じる: 束縛があり、閉じる行・予約が無く、終端でない注文（決着の出た 4 も残る）。
    expect(store.markedWitnessQueue()).toEqual({ settlement: [pid(1), pid(2), pid(3), pid(5)], closing: [pid(1), pid(2), pid(4)] });
    const after = replay([...rows, r(4, "handover_closed", { reason: "reconciled_without_settlement" }), r(1, "source_displaced", { lost: inclusionOf(1, 0) })]);
    expect(after.markedIssuanceQueue()).toEqual([{ paymentId: pid(1), blockers: ["displaced"] }]);
    expect(after.markedWitnessQueue()).toEqual({ settlement: [pid(1), pid(2), pid(3), pid(5)], closing: [pid(1), pid(2)] });
  });

  test("述語の各時点の答えを、再生が再現する", () => {
    const rows = [
      ...happyTo(1, "source_settled"),
      r(1, "source_reconcile_escalated", { reason: "search_incomplete" }),
      reconciledRow(1, "finalized", inclusionOf(1, 0)),
      happyRow(1, "handover_issuance_reserved"),
    ];
    const expected: Array<readonly string[]> = [
      ["evidence_missing"],
      ["evidence_missing"],
      ["evidence_missing"],
      ["evidence_missing"],
      ["evidence_missing"],
      [],
      ["escalated"],
      [],
      [],
    ];
    for (let k = 1; k <= rows.length; k += 1) expect(replay(rows.slice(0, k)).issuanceBlockersFor(pid(1)), `after ${rows[k - 1]!.event}`).toEqual(expected[k - 1]);
  });
});

// ───────────────────────── 実際の journal（印のある journal のファイル）

async function freshMarked(): Promise<{ config: MainnetRuntimeConfig; journal: MainnetJournal }> {
  const dir = tempDir();
  const base = syntheticMainnetRuntimeConfig();
  const config: MainnetRuntimeConfig = {
    ...base,
    http: { ...base.http, port: 0, refundOperatorPort: 0 },
    journalPath: path.join(dir, "journal.ndjson"),
    checkpointPath: path.join(dir, "journal.checkpoint.json"),
    router: { ...base.router, handover: { ...base.router.handover, vaultDir: path.join(dir, "vault") } },
  };
  await initMainnetJournal(config, TEST_MAINNET_SHAPE_CONSTANTS, { now: () => Date.parse(AT) });
  return { config, journal: await openMarked(config) };
}

/** 印のある journal を開く。既定は本番と同じ検査つきの道（`openCheckedMainnetJournal`）。`checked: false` は journal の形だけの低い層。 */
async function openMarked(config: MainnetRuntimeConfig, checked = true): Promise<MainnetJournal> {
  const managedStorage = (await resolvedMainnetManagedStorageOf(config)).managedStorage;
  const options = { journalPath: config.journalPath, checkpointPath: config.checkpointPath, expect: mainnetJournalIdentityOf(config), managedStorage };
  const journal = checked ? await openCheckedMainnetJournal(options) : await openMainnetJournal(options);
  opened.push(journal);
  return journal;
}

/** 生きた追記をする store（今の設定の署名者を置く。P-T4c: 置かない store は、署名者に結び付いた行を書かない）。 */
async function loadLive(journal: Journal): Promise<IntentStore> {
  const store = await IntentStore.load(journal);
  // 配備の合成と同じく、予算の上限（段階 A）を置く（タスク P-T8: 置かない store は予算の予約の行を書かない）。
  store.setMarkedLimits(TEST_STAGE_A_LIMITS);
  store.setLiveOutboundSigner(SIGNER);
  return store;
}

function bytesOf(config: MainnetRuntimeConfig): { journal: string; checkpoint: string } {
  return { journal: readFileSync(config.journalPath).toString("hex"), checkpoint: readFileSync(config.checkpointPath).toString("hex") };
}

describe("走っている間の追記", () => {
  test("受けない行は 1 バイトも書かずに断り、状態も変えない。断りは行の連番を持つ", async () => {
    const { config, journal } = await freshMarked();
    const store = await loadLive(journal);
    for (const row of happyTo(1, "handover_budget_reserved")) await store.append(row.paymentId, row.event, row.patch);
    const before = { bytes: bytesOf(config), state: markedStateOf(store), rows: journal.records.length };
    for (const row of [happyRow(1, "source_settled"), r(1, "source_mystery"), r(9, "source_pending"), r(1, "source_acknowledged", { ackTxRef: txOf(1, 0) })]) {
      const refused = await store.append(row.paymentId, row.event, row.patch).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refused).toBeInstanceOf(MarkedRowRefusedError);
      expect((refused as MarkedRowRefusedError).seq).toBe(before.rows + 1);
    }
    expect({ bytes: bytesOf(config), state: markedStateOf(store), rows: journal.records.length }).toEqual(before);
    // 断った後も、正しい行は書ける（断りは writer を止めない）。
    await store.append(pid(1), "source_acknowledged", happyRow(1, "source_acknowledged").patch);
    expect(store.statusOf(pid(1))).toBe("source_acknowledged");
  });

  test("store の既存の行の検査（保管の記録の形・受取先など）も書く前の遷移の中: 0 バイトで断り、以後も書け、journal は開き直せる", async () => {
    const { config, journal } = await freshMarked();
    const store = await loadLive(journal);
    for (const row of happyTo(1, "handover_authorization")) await store.append(row.paymentId, row.event, row.patch);
    const before = { bytes: bytesOf(config), state: markedStateOf(store), rows: journal.records.length };
    // 発行の記録の形（保管の記録）は store の既存の検査が持つ。
    await expect(store.append(pid(1), "handover_issued", { headerName: "PAYMENT-SIGNATURE", signingDigest: signingDigestOf(1) })).rejects.toThrow("journal: malformed handover_issued row");
    // 返金の予定の形（store の既存の検査）。
    await expect(store.append(pid(1), "refund_planned", { refundId: "not-a-uuid" })).rejects.toThrow();
    expect({ bytes: bytesOf(config), state: markedStateOf(store), rows: journal.records.length }).toEqual(before);
    await store.append(pid(2), "created", markedCreated(2));
    const live = markedStateOf(store);
    await journal.close();
    // 開き直せる（検査つき）。再起動の照合の行の前の状態は、走っていた状態と同じ。
    expect(markedStateOf(IntentStore.replayMarked((await openMarked(config)).records))).toEqual(live);
  });

  test("書くのは、遷移を作った正準の写しのバイト列（呼ぶ側の object を後で変えても、書いた行と状態は同じ）", async () => {
    const { config, journal } = await freshMarked();
    const store = await loadLive(journal);
    const patch = markedCreated(1);
    let reads = 0;
    // 読むたびに値の変わる欄（2 度直列化すると、確かめた行と書く行が違う）。
    Object.defineProperty(patch, "requestId", {
      enumerable: true,
      get: () => (reads++ === 0 ? (markedCreated(1)["requestId"] as string) : "changed-after-check"),
    });
    await store.append(pid(1), "created", patch);
    expect(reads).toBe(1);
    const live = markedStateOf(store);
    await journal.close();
    expect(readFileSync(config.journalPath, "utf8")).not.toContain("changed-after-check");
    expect(markedStateOf(await IntentStore.load(await openMarked(config)))).toEqual(live);
  });

  test("遷移を作った後に書けなければ（journal を閉じた）、状態は前のまま（遷移の後の状態は書けた時だけ公開する）", async () => {
    const { journal } = await freshMarked();
    const store = await loadLive(journal);
    for (const row of happyTo(1, "source_acknowledged")) await store.append(row.paymentId, row.event, row.patch);
    const before = markedStateOf(store);
    await journal.close();
    await expect(store.append(pid(1), "source_settled", happyRow(1, "source_settled").patch)).rejects.toThrow();
    expect(markedStateOf(store)).toEqual(before);
    expect(store.statusOf(pid(1))).toBe("source_acknowledged");
  });

  test("同時に呼んだ追記は 1 つずつ（遷移と書き込みが重ならない）: 両方の状態が正しく、書いたバイト列の再生と同じ", async () => {
    const { config, journal } = await freshMarked();
    const store = await loadLive(journal);
    const rows = [happyRow(1, "created"), happyRow(2, "created"), r(1, "source_mystery"), happyRow(1, "source_credential_bound"), happyRow(2, "source_credential_bound")];
    const results = await Promise.allSettled(rows.map((row) => store.append(row.paymentId, row.event, row.patch)));
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled", "rejected", "fulfilled", "fulfilled"]);
    expect(journal.records.map((record) => [record.seq, record.paymentId, record.event])).toEqual([
      [1, pid(1), "created"],
      [2, pid(2), "created"],
      [3, pid(1), "source_credential_bound"],
      [4, pid(2), "source_credential_bound"],
    ]);
    const live = markedStateOf(store);
    expect(markedStateOf(IntentStore.replayMarked(journal.records))).toEqual(live);
    await journal.close();
    expect(markedStateOf(IntentStore.replayMarked((await openMarked(config)).records))).toEqual(live);
  });

  test("store の既存の検査が、索引を一部変えた後に投げても、状態は前と同じで 0 バイト", async () => {
    const { config, journal } = await freshMarked();
    const store = await loadLive(journal);
    await store.append(pid(1), "created", markedCreated(1));
    const before = { bytes: bytesOf(config), state: markedStateOf(store), rows: journal.records.length, quote: store.byQuoteId("0xq-2") };
    // `created` の反映は、注文の表を足した後に、見積りの索引を足す。後の方で投げさせる（索引の一部だけが変わった状態で失敗する）。
    const originalSet = Map.prototype.set;
    const spy = vi.spyOn(Map.prototype, "set").mockImplementation(function (this: Map<unknown, unknown>, key: unknown, value: unknown) {
      if (key === "0xq-2") throw new Error("validator failed after a partial update");
      return originalSet.call(this, key, value);
    });
    try {
      await expect(store.append(pid(2), "created", markedCreated(2))).rejects.toThrow("validator failed after a partial update");
    } finally {
      spy.mockRestore();
    }
    expect({ bytes: bytesOf(config), state: markedStateOf(store), rows: journal.records.length, quote: store.byQuoteId("0xq-2") }).toEqual(before);
    expect(store.byPaymentId(pid(2))).toBeUndefined();
    // 失敗の後も書ける。
    await store.append(pid(2), "created", markedCreated(2));
    expect(store.byPaymentId(pid(2))).toBeDefined();
  });

  test("写しは作った journal で、作った時の連番でだけ書ける", async () => {
    const { config, journal } = await freshMarked();
    const first = journal.prepareRow({ paymentId: pid(1), event: "created", patch: markedCreated(1) });
    const second = journal.prepareRow({ paymentId: pid(2), event: "created", patch: markedCreated(2) });
    await journal.appendPrepared(first);
    const bytes = bytesOf(config);
    await expect(journal.appendPrepared(second)).rejects.toMatchObject({ cause: { message: expect.stringMatching(/advanced/) } });
    await expect(journal.appendPrepared(first)).rejects.toMatchObject({ cause: { message: expect.stringMatching(/not prepared/) } });
    await expect(journal.appendPrepared({ record: first.record })).rejects.toMatchObject({ cause: { message: expect.stringMatching(/not prepared/) } });
    expect(bytesOf(config)).toEqual(bytes);
  });

  test("検査なしで開いた印のある journal は、store が受けない（本番の道は検査を省けない）", async () => {
    const { config, journal } = await freshMarked();
    await journal.close();
    opened.pop();
    const unchecked = await openMarked(config, false);
    await expect(IntentStore.load(unchecked)).rejects.toThrow(/row check/);
    await unchecked.close();
    // 何もしない callback を渡して開いても、検査つきの開き方の代わりにはならない。
    const managedStorage = (await resolvedMainnetManagedStorageOf(config)).managedStorage;
    const noOp = await openMainnetJournal({ journalPath: config.journalPath, checkpointPath: config.checkpointPath, expect: mainnetJournalIdentityOf(config), managedStorage, beforeRecovery: () => undefined });
    opened.push(noOp);
    await expect(IntentStore.load(noOp)).rejects.toThrow(/row check/);
  });

  test("書いた行の反映は、書く前の確かめと同じ reducer（予約の口も同じ道）", async () => {
    const { journal } = await freshMarked();
    const store = await loadLive(journal);
    for (const row of happyTo(1, "source_settled")) await store.append(row.paymentId, row.event, row.patch);
    // 既存の予約の口は、行の形を自分で作る（印のある journal の鍵の形でない）: reducer が断り、`unavailable`。
    expect(await store.reserveHandoverIssuance(pid(1), orderDigestOf(1), `x402|${NET}|${txOf(1, 0)}|${nonceOf(1)}`)).toBe("unavailable");
    expect(store.markedLedger!.consumed.size).toBe(0);
    expect(await store.reserveHandoverIssuance(pid(1), orderDigestOf(1), issuanceReservationKeyOf({ network: NET, asset: USDC, from: fromOf(1), nonce: nonceOf(1) }))).toBe("reserved");
    expect(store.markedLedger!.consumed.size).toBe(1);
  });
});

/** 決まった種から作る乱数（mulberry32）。 */
function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface OrderModel {
  readonly n: number;
  stage: number;
  terminal: boolean;
  displaced: boolean;
  reconciled: string | undefined;
  escalated: boolean;
  closed: boolean;
  expired: boolean;
  aliasK: number;
  /** reducer とは別に書いた、行ごとの状態の模型。 */
  status: InternalStatus;
}

/** 行の後の状態（reducer・store とは別に書いた模型。書いていない行は状態を変えない）。 */
const MODEL_STATUS: Partial<Record<string, InternalStatus>> = {
  created: "created",
  source_pending: "source_pending",
  source_acknowledged: "source_acknowledged",
  source_settled: "source_settled",
  handover_issued: "credential_issued",
  unknown: "unknown",
  source_failed: "source_failed",
  paid_undelivered: "paid_undelivered",
  handover_closed: "closed",
};
const MODEL_TERMINAL = new Set<InternalStatus>(["credential_issued", "unknown", "source_failed", "paid_undelivered", "closed"]);

/** 模型から作る 2 つの列と状態（store の答えと照らす）。 */
function modelViewOf(orders: readonly OrderModel[]): unknown {
  return {
    statuses: orders.map((o) => o.status),
    issuance: orders.filter((o) => o.status === "source_settled" && o.stage < 8).map((o) => pid(o.n)),
    settlement: orders.filter((o) => o.stage >= 1 && o.reconciled === undefined).map((o) => pid(o.n)),
    closing: orders.filter((o) => o.stage >= 1 && o.stage < 6 && !o.closed && !MODEL_TERMINAL.has(o.status)).map((o) => pid(o.n)),
  };
}

function storeViewOf(store: IntentStore, orders: readonly OrderModel[]): unknown {
  const witness = store.markedWitnessQueue()!;
  return {
    statuses: orders.map((o) => store.statusOf(pid(o.n))),
    issuance: store.markedIssuanceQueue()!.map((work) => work.paymentId),
    settlement: witness.settlement,
    closing: witness.closing,
  };
}

/** 受けられない行の候補（違反の種類つき）。どれも、書かずに断り、状態を変えないこと。 */
function invalidCandidatesOf(orders: readonly OrderModel[], halted: number | undefined): Array<{ kind: string; row: Row }> {
  const out: Array<{ kind: string; row: Row }> = [{ kind: "orphan", row: r(9, "source_pending") }, { kind: "halt_state", row: halted === undefined ? releaseRow(1) : haltRow() }];
  // P-T4c: 署名者の無い `created`、今の設定の署名者と違う署名者の `created`（生きた追記の決まり）。
  const unsigned = markedCreated(8);
  delete (unsigned["handover"] as Record<string, unknown>)["outboundSigner"];
  out.push({ kind: "created_without_signer", row: r(8, "created", unsigned) });
  const rotated = markedCreated(8);
  (rotated["handover"] as Record<string, unknown>)["outboundSigner"] = fromOf(8);
  out.push({ kind: "created_other_signer", row: r(8, "created", rotated) });
  for (const o of orders) {
    out.push({ kind: "duplicate_created", row: happyRow(o.n, "created") }, { kind: "unknown_event", row: r(o.n, "source_mystery") });
    if (o.stage === 0) out.push({ kind: "non_canonical_payer", row: r(o.n, "source_credential_bound", boundPatch(o.n, { payer: fromOf(o.n).toUpperCase().replace("0X", "0x") })) });
    if (o.stage >= 5) out.push({ kind: "repeat_settled", row: happyRow(o.n, "source_settled") });
    if (o.stage >= 1 && o.stage < 5) out.push({ kind: "reserve_before_settled", row: happyRow(o.n, "handover_issuance_reserved") });
    if (o.stage >= 5 && !o.displaced && o.reconciled === undefined) out.push({ kind: "realias_not_displaced", row: r(o.n, "source_realiased", { inclusion: inclusionOf(o.n, o.aliasK + 1), previous: inclusionOf(o.n, o.aliasK) }) });
    if (o.stage === 7 && !o.terminal) out.push({ kind: "store_shape", row: r(o.n, "handover_issued", { headerName: "PAYMENT-SIGNATURE", signingDigest: signingDigestOf(o.n) }) });
    if (o.closed) out.push({ kind: "after_closed", row: r(o.n, "unknown", { outcome: "none", reason: "interrupted_at_restart" }) });
    // P-T4c の行: 持ち主のいる authorization の束縛、取引の hash で作った予約の鍵、文と合わない digest、別の署名者の文、署名の前の記録と違う発行の digest。
    const authOwner = orders.find((p) => p !== o && p.stage >= 1);
    if (authOwner !== undefined && o.stage === 0) out.push({ kind: "credential_conflict", row: r(o.n, "source_credential_bound", boundPatch(o.n, { from: fromOf(authOwner.n), payer: fromOf(authOwner.n), nonce: nonceOf(authOwner.n) })) });
    if (o.stage === 5 && !o.terminal) out.push({ kind: "tx_hash_identity", row: r(o.n, "handover_issuance_reserved", { orderDigest: orderDigestOf(o.n), inboundIdentity: `x402|${NET}|${txOf(o.n, o.aliasK)}|${nonceOf(o.n)}` }) });
    if (o.stage === 6 && !o.terminal) {
      out.push({ kind: "signing_digest", row: r(o.n, "handover_authorization", authorizationPatch(o.n, { signingDigest: `0x${hex("other-digest")}` })) });
      out.push({ kind: "signer_mismatch", row: r(o.n, "handover_authorization", authorizationPatch(o.n, { from: fromOf(o.n) })) });
    }
    if (o.stage === 7 && !o.terminal) out.push({ kind: "issued_digest", row: r(o.n, "handover_issued", { ...happyRow(o.n, "handover_issued").patch, signingDigest: `0x${hex("other-digest")}` }) });
    // 持ち主は今の取り込みだけ（外れている注文の位置は空いている）。
    const owner = orders.find((p) => p !== o && p.stage >= 5 && !p.displaced);
    if (owner !== undefined && o.stage >= 1 && o.stage < 5 && o.reconciled === undefined) out.push({ kind: "alias_collision", row: reconciledRow(o.n, "paid_finalized", inclusionOf(owner.n, owner.aliasK)) });
  }
  return out;
}

/** 正しい行の候補（行の表のとおり。reducer とは別に書いた模型）。 */
function candidatesOf(orders: OrderModel[], halted: number | undefined): Array<{ row: Row; weight: number; apply: () => void }> {
  const out: Array<{ row: Row; weight: number; apply: () => void }> = [];
  const add = (row: Row, weight: number, apply: () => void): void => {
    out.push({ row, weight, apply });
  };
  for (const o of orders) {
    const blockedSettle = halted !== undefined || o.closed || o.reconciled !== undefined;
    const issuable = halted === undefined && !o.closed && !o.displaced && (o.reconciled === undefined || o.reconciled === "finalized") && !(o.escalated && o.reconciled !== "finalized");
    const nextHappy = HAPPY[o.stage + 1];
    const advance = (): void => {
      o.stage += 1;
      o.status = MODEL_STATUS[HAPPY[o.stage]!] ?? o.status;
      if (HAPPY[o.stage] === "handover_issued") o.terminal = true;
    };
    const end = (status: InternalStatus) => (): void => {
      o.terminal = true;
      o.status = status;
    };
    if (!o.terminal && nextHappy !== undefined) {
      const stage = nextHappy;
      const ok =
        stage === "source_credential_bound" || stage === "source_pending" || stage === "handover_budget_reserved"
          ? !blockedSettle
          : stage === "source_settled"
            ? issuable && o.reconciled === undefined
            : stage === "handover_issuance_reserved" || stage === "handover_authorization"
              ? issuable
              : true;
      if (ok) add(happyRow(o.n, stage), 6, advance);
    }
    if (!o.terminal) add(r(o.n, "unknown", { outcome: "none", reason: "interrupted_at_restart" }), 1, end("unknown"));
    if (!o.terminal && o.stage <= 3) add(r(o.n, "source_failed", { outcome: "not_sent", reason: "verify_failed" }), 1, end("source_failed"));
    if (!o.terminal && o.stage === 5) add(r(o.n, "paid_undelivered", { outcome: "not_sent", reason: "interrupted_at_restart" }), 1, end("paid_undelivered"));
    if (o.stage >= 5 && !o.displaced && o.reconciled === undefined) add(r(o.n, "source_displaced", { lost: inclusionOf(o.n, o.aliasK) }), 2, () => (o.displaced = true));
    if (o.displaced && o.reconciled === undefined) {
      add(r(o.n, "source_realiased", { inclusion: inclusionOf(o.n, o.aliasK + 1), previous: inclusionOf(o.n, o.aliasK) }), 3, () => {
        o.displaced = false;
        o.aliasK += 1;
      });
    }
    if (o.stage >= 1 && !o.escalated && o.reconciled === undefined) add(r(o.n, "source_reconcile_escalated", { reason: "search_incomplete" }), 1, () => (o.escalated = true));
    if (o.stage >= 1 && o.reconciled === undefined) {
      if (o.stage >= 5 && !o.displaced) add(reconciledRow(o.n, "finalized", inclusionOf(o.n, o.aliasK)), 1, () => (o.reconciled = "finalized"));
      // P-T5c: 外れた注文の finalized は、確定した別の取り込みを受けて別名を付け替える（外れたまま）。
      if (o.stage >= 5 && o.displaced) {
        add(reconciledRow(o.n, "finalized", inclusionOf(o.n, o.aliasK + 1)), 1, () => {
          o.reconciled = "finalized";
          o.aliasK += 1;
        });
      }
      if (o.stage < 5) add(reconciledRow(o.n, "paid_finalized", inclusionOf(o.n, 0)), 1, () => (o.reconciled = "paid_finalized"));
      add(reconciledRow(o.n, "unused_after_expiry"), 1, () => (o.reconciled = "unused_after_expiry"));
    }
    // 閉じる行は終端の注文には無い（閉じた注文は状態が `closed` の終端。2 つ目の終わりは無い）。
    if (o.stage >= 1 && !o.closed && !o.terminal && o.stage < 6) {
      const close = (): void => {
        o.closed = true;
        end("closed")();
      };
      // P-T5c: 期限で閉じるのは受け付け（`source_acknowledged`、段 4）の前だけ（受け付けた注文は見届けで決着してから閉じる）。
      if (o.stage < 4) add(r(o.n, "handover_closed", { reason: "expired_unsettled" }), 1, close);
      if (o.reconciled !== undefined && o.reconciled !== "finalized") add(r(o.n, "handover_closed", { reason: "reconciled_without_settlement" }), 1, close);
    }
    if (o.stage === 8 && !o.expired) add(r(o.n, "handover_credential_expired"), 1, () => (o.expired = true));
  }
  if (halted === undefined) add(haltRow(), 1, () => undefined);
  else add(releaseRow(halted), 2, () => undefined);
  return out;
}

describe("対称性: 1 行ずつ足した状態 = その時点の行の再生（全ての途中で）", () => {
  test("いろいろな正しい行の列と、途中に混ぜた受けられない行（0 バイトで断り、状態は変わらず、journal は同じ状態に開き直せる）", async () => {
    const invalidSeen = new Set<string>();
    const validSeen = new Set<string>();
    for (let seed = 1; seed <= 8; seed += 1) {
      const random = rng(seed);
      const { config, journal } = await freshMarked();
      const store = await loadLive(journal);
      const orders: OrderModel[] = [];
      let halted: number | undefined;
      const seen = new Set<string>();
      for (let step = 0; step < 40; step += 1) {
        const tryInvalid = async (bad: { kind: string; row: Row }): Promise<void> => {
          const before = { bytes: bytesOf(config), state: markedStateOf(store), rows: journal.records.length };
          await expect(store.append(bad.row.paymentId, bad.row.event, bad.row.patch), `seed ${seed} step ${step} invalid ${bad.kind}`).rejects.toThrow();
          expect({ bytes: bytesOf(config), state: markedStateOf(store), rows: journal.records.length }, `seed ${seed} step ${step} invalid ${bad.kind}`).toEqual(before);
          invalidSeen.add(bad.kind);
        };
        if (orders.length > 0 && random() < 0.35) {
          const all = invalidCandidatesOf(orders, halted);
          // まだ試していない種類を先に（全ての種類を通すため）。
          const fresh = all.filter((entry) => !invalidSeen.has(entry.kind));
          const invalid = fresh.length > 0 ? fresh : all;
          await tryInvalid(invalid[Math.floor(random() * invalid.length)]!);
        }
        // まだ試していない種類は、初めて作れる段になった時に必ず試す（乱数を使わない: 予約の後・署名の前の記録の後など、短い段だけの行を逃さない）。
        for (const bad of invalidCandidatesOf(orders, halted)) {
          if (orders.length > 0 && !invalidSeen.has(bad.kind)) await tryInvalid(bad);
        }
        const nextSeq = journal.records.length + 1;
        const candidates = candidatesOf(orders, halted);
        if (orders.length < 4) {
          candidates.push({
            row: happyRow(orders.length + 1, "created"),
            weight: orders.length === 0 ? 50 : 2,
            apply: () => void orders.push({ n: orders.length + 1, stage: 0, terminal: false, displaced: false, reconciled: undefined, escalated: false, closed: false, expired: false, aliasK: 0, status: "created" }),
          });
        }
        const total = candidates.reduce((sum, entry) => sum + entry.weight, 0);
        let pick = random() * total;
        const chosen = candidates.find((entry) => (pick -= entry.weight) < 0) ?? candidates.at(-1)!;
        await store.append(chosen.row.paymentId, chosen.row.event, chosen.row.patch);
        chosen.apply();
        if (chosen.row.event === "deployment_halted") halted = nextSeq;
        if (chosen.row.event === "deployment_halt_released") halted = undefined;
        seen.add(chosen.row.event);
        validSeen.add(chosen.row.event);
        const where = `seed ${seed} step ${step} (${chosen.row.event})`;
        expect(markedStateOf(IntentStore.replayMarked(journal.records)), where).toEqual(markedStateOf(store));
        // reducer とは別の模型（状態と 2 つの列）とも照らす。
        expect(storeViewOf(store, orders), where).toEqual(modelViewOf(orders));
      }
      expect(seen.size, `seed ${seed} covers several kinds of rows`).toBeGreaterThan(3);
      const live = markedStateOf(store);
      await journal.close();
      const reopened = await openMarked(config);
      expect(markedStateOf(IntentStore.replayMarked(reopened.records)), `seed ${seed} reopens`).toEqual(live);
      await reopened.close();
    }
    // 全ての種で、行の種類と違反の種類の大半を通る。
    expect(validSeen.size, `kinds of rows: ${[...validSeen].join(",")}`).toBeGreaterThan(14);
    expect([...invalidSeen].sort(), "kinds of invalid rows tried").toEqual(
      [
        "after_closed",
        "alias_collision",
        "duplicate_created",
        "halt_state",
        "non_canonical_payer",
        "orphan",
        "realias_not_displaced",
        "repeat_settled",
        "reserve_before_settled",
        "store_shape",
        "unknown_event",
        // P-T4c で足した行の違反。
        "created_other_signer",
        "created_without_signer",
        "credential_conflict",
        "issued_digest",
        "signer_mismatch",
        "signing_digest",
        "tx_hash_identity",
      ].sort(),
    );
  }, 180_000);
});

describe("起動: 再生の検査は、回復の書き込みと照合の行の前", () => {
  /** 正しい行（途中で止まった注文を含む）の後に、受けられない行を journal へ生で書く（store を通さない）。 */
  async function journalWithViolation(): Promise<{ config: MainnetRuntimeConfig }> {
    const { config, journal } = await freshMarked();
    const store = await loadLive(journal);
    for (const row of [...happyTo(1, "source_pending"), ...happyTo(2, "handover_budget_reserved")]) await store.append(row.paymentId, row.event, row.patch);
    const bad = happyRow(2, "source_settled");
    await journal.append({ paymentId: bad.paymentId, event: bad.event, patch: bad.patch });
    await journal.close();
    return { config };
  }

  test("検査つきの開き方は、照合の行（途中で止まった注文の unknown）を書く前に拒む。断りは行の連番を持つ", async () => {
    const { config } = await journalWithViolation();
    const before = bytesOf(config);
    const rowCount = readFileSync(config.journalPath, "utf8").split("\n").length - 2;
    await expect(openMarked(config)).rejects.toThrow(expect.objectContaining({ violation: "missing_predecessor", seq: rowCount }));
    expect(bytesOf(config)).toEqual(before);
  });

  test("journal を開く時の検査（beforeRecovery）と本番の起動は、控えを進める回復の前に拒む", async () => {
    const { config } = await journalWithViolation();
    // 控えを 1 行前に戻す（`ahead`: 検査が無ければ、開く時に控えを進める）。
    const rowCount = readFileSync(config.journalPath, "utf8").split("\n").length - 2;
    const stale = checkpointTextOf(checkpointAt(config, rowCount - 1));
    writeFileSync(config.checkpointPath, stale);
    const before = bytesOf(config);
    await expect(openMarked(config)).rejects.toThrow(expect.objectContaining({ violation: "missing_predecessor" }));
    expect(bytesOf(config)).toEqual(before);
    // 本番の起動（`openMainnetRouter`）も同じ検査を渡す。
    const capabilities = { evmSigning: createRealEvmCapability(generatePrivateKey()).capability("eip155:8453") };
    const env = { ROUTER_REFUND_OPERATOR_TOKEN: "test-refund-operator-token-0123456789abcdef", ROUTER_INBOUND_FACILITATOR_TOKEN: "test-inbound-facilitator-token-0123456789abcdef", ROUTER_INBOUND_EVIDENCE_RPC_URL: "https://evidence-rpc.example/v1/test-key" };
    await expect(openMainnetRouter(config, TEST_MAINNET_SHAPE_CONSTANTS, capabilities, env, () => {})).rejects.toThrow(MarkedRowRefusedError);
    expect(bytesOf(config)).toEqual(before);
    // 対照: 検査を渡さずに開くと、同じ journal で控えを進める（= 上の拒否は回復の書き込みの前だった）。
    const unchecked = await openMarked(config, false);
    expect(unchecked.startup).toBe("ahead");
    expect(bytesOf(config).checkpoint).not.toBe(before.checkpoint);
  });
});

/** `seq` までの行の連鎖の digest を持つ控え（記録の文書 §2 の式）。 */
function checkpointAt(config: MainnetRuntimeConfig, seq: number): { readonly v: 1; readonly deploymentId: string; readonly seq: number; readonly digest: string } {
  const lines = readFileSync(config.journalPath, "utf8").split("\n");
  let digest = createHash("sha256").update("subetha-router journal chain v1\n", "utf8").update(lines[0]!, "utf8").digest("hex");
  for (let index = 1; index <= seq; index += 1) digest = createHash("sha256").update(Buffer.from(digest, "hex")).update(lines[index]!, "utf8").digest("hex");
  return { v: 1, deploymentId: config.router.deploymentId, seq, digest };
}

describe("再起動: 各境・決着の後で同じ状態", () => {
  const expectedAfterRestart: Record<(typeof HAPPY)[number], InternalStatus> = {
    created: "created",
    source_credential_bound: "created",
    source_pending: "unknown",
    handover_budget_reserved: "unknown",
    // タスク P-T5b（2 回目のレビューの後の決定）: 証拠の確かめの途中で落ちた注文は、再起動の照合が閉じない。状態は `source_acknowledged` のまま残り、
    // 確かめ直しが済むまで配備は回復の柵の中（`recoveryPending`。結果の行は確かめ直しが書く。試験は `mainnet-accept-issue.test.ts`）。
    source_acknowledged: "source_acknowledged",
    source_settled: "paid_undelivered",
    handover_issuance_reserved: "unknown",
    handover_authorization: "unknown",
    handover_issued: "credential_issued",
  };

  test.each([...HAPPY])("%s の後で落ちた注文: 設計 §2.4 の再起動の表のとおりで、もう一度起動しても同じ（行を足さない）", async (last) => {
    const { config, journal } = await freshMarked();
    const store = await loadLive(journal);
    for (const row of happyTo(1, last)) await store.append(row.paymentId, row.event, row.patch);
    await journal.close();
    const first = await IntentStore.load(await openMarked(config));
    expect(first.statusOf(pid(1))).toBe(expectedAfterRestart[last]);
    const rowsAfterFirst = readFileSync(config.journalPath, "utf8");
    await opened.pop()!.close();
    const secondJournal = await openMarked(config);
    const second = await IntentStore.load(secondJournal);
    expect(readFileSync(config.journalPath, "utf8")).toBe(rowsAfterFirst);
    expect(markedStateOf(second)).toEqual(markedStateOf(first));
    // 起動の境の等しさ（タスク P-T5b）: 回復の柵は、起動した store だけが立てる（行だけの写し `replayMarked` は柵を持たない）。柵のもとは、
    // 同じ行の列の写しの `recoveryCandidates` と同じ: 購入の確かめの途中だった注文（`source_acknowledged`）と、決済が済んで決着の無い注文
    // （取り込みの見直しの対象。発行済みも含む）。その時だけ、起動した store の述語の答えに `recovery_pending` が加わる。それを除けば、写しと同じ。
    const replay = IntentStore.replayMarked(secondJournal.records);
    // P-T5c のレビュー: 束縛の行があり決着の無い注文（見届けが観測する注文。回復の柵の (c)）も柵のもとに入る。
    const interrupted = HAPPY.indexOf(last) >= HAPPY.indexOf("source_credential_bound");
    expect(replay.recoveryCandidates).toEqual(interrupted ? [pid(1)] : []);
    expect(replay.recoveryPending).toBe(false);
    expect(replay.openObservations).toEqual([]);
    expect(second.recoveryCandidates).toEqual(replay.recoveryCandidates);
    expect(second.openObservations).toEqual(replay.recoveryCandidates);
    expect(second.recoveryPending).toBe(interrupted);
    const withoutRecovery = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_key, v: unknown) => (typeof v === "bigint" ? v.toString() : Array.isArray(v) ? v.filter((entry) => entry !== "recovery_pending") : v)));
    const replayed = markedStateOf(replay);
    if (interrupted) {
      expect(markedStateOf(second)).not.toEqual(replayed);
      expect(withoutRecovery(markedStateOf(second))).toEqual(withoutRecovery(replayed));
    } else {
      expect(markedStateOf(second)).toEqual(replayed);
    }
  });

  test("決着の後の再起動（発行済み・未発行・発行しない決着）", async () => {
    const { config, journal } = await freshMarked();
    const store = await loadLive(journal);
    const rows = [
      ...happyTo(1, "handover_issued"),
      reconciledRow(1, "finalized", inclusionOf(1, 0)),
      ...happyTo(2, "source_settled"),
      reconciledRow(2, "finalized", inclusionOf(2, 0)),
      ...happyTo(3, "source_acknowledged"),
      reconciledRow(3, "paid_finalized", inclusionOf(3, 0)),
      r(3, "handover_closed", { reason: "reconciled_without_settlement" }),
    ];
    for (const row of rows) await store.append(row.paymentId, row.event, row.patch);
    const live = markedStateOf(store);
    await journal.close();
    const reloaded = await IntentStore.load(await openMarked(config));
    // 閉じた注文（3）は終端の `closed`: 再起動の照合は 2 つ目の終わり（unknown）を書かない。公開の状態は unknown。
    expect([1, 2, 3].map((n) => reloaded.statusOf(pid(n)))).toEqual(["credential_issued", "paid_undelivered", "closed"]);
    expect(reloaded.byPaymentId(pid(3))!.status).toBe("closed");
    expect(readFileSync(config.journalPath, "utf8").split("\n").filter((line) => line.includes(`"${pid(3)}"`) && line.includes('"unknown"'))).toEqual([]);
    const ledger = reloaded.markedLedger!;
    expect((live as { ledger: MarkedLedger }).ledger.aliasIndex).toEqual(ledger.aliasIndex);
    expect([1, 2, 3].map((n) => ledger.orders.get(pid(n))!.reconciled)).toEqual(["finalized", "finalized", "paid_finalized"]);
    expect(reloaded.markedWitnessQueue()).toEqual({ settlement: [], closing: [] });
    expect(reloaded.issuanceBlockersFor(pid(3))).toEqual(["evidence_missing", "reconciled_paid_finalized", "closed"]);
  });
});
