/**
 * 自前の facilitator の mainnet の形の復旧（タスク P-T9c。`docs/mainnet-public-i1-design.md` §5.2「復旧」「journal」）。
 *
 * - 起動の時に、未解決の意図ごとに 2 つを別々に決める: 買い手の支払いの結果（authorization が使われたか）と、自分の取引の結果
 *   （記録した hash の receipt。署名者・正規の finalized の block・予約の内に結び付ける）。receipt が無ければ未解決のまま（期限は解かない）。
 * - 記録した結果の行は、起動のたびに receipt を読み直して比べる（載り直し・費用の変化を見抜く）。
 * - 控え（Router と同じ形）と印（最初の行）が journal と合わなければ起動しない。
 * - 送った数は transport より下で数える。復旧は決して送らない。
 */
import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";

import { stableJson } from "../../src/core/intent.js";
import { checkMainnetGasJournal, signerNonceAnswerOf, type Hex, type JournalRecord, type LogView, type ReceiptView } from "../../tools/evm-facilitator.js";
import { runMainnetResolveForTest } from "../../tools/evm-facilitator-mainnet.js";
import { MAINNET_USDC, TEST_MAINNET_SHAPE_CONSTANTS } from "../fixtures/mainnet-shape-config.js";
import { TOPIC_AUTHORIZATION_USED, topicOfAddress } from "../fixtures/chain-rpc.js";
import {
  FROM,
  body,
  broadcastsOf,
  copyOf,
  DEFAULT_BALANCE,
  DEPLOYMENT_ID,
  keyOf,
  mainnetEnv,
  markRow,
  NETWORK,
  nonceOf,
  NOW_MS,
  LATEST,
  NOW_S,
  OTHER_DEPLOYMENT_ID,
  receiptOf,
  rowsOf,
  run,
  sentIntent,
  signer,
  world,
  type ReceiptPatch,
  type Signer,
  type World,
} from "../fixtures/mainnet-send.js";

const TX = `0x${"7a".repeat(32)}` as Hex;
const KEY = keyOf(nonceOf(1_001));
const RESERVED = 110_000n * 10_000_000n + 3_247_321_973n;
const COST = 80_000n * 5_000_000n + 1_000_000n;
const failed = (status: number, reason: string) => ({ status, body: { success: false, errorReason: reason, network: NETWORK } });
/** 記録した支払い（`sentIntent(1, …)`）の settle の本文。 */
const paid = (validBefore = NOW_S + 3_000) => body({ nonce: nonceOf(1_001), validBefore });
/** 本文の指紋（核と同じ求め方。記録した意図の行の指紋を、この本文に合わせる）。 */
const fingerprintOf = (b: Record<string, unknown>): string =>
  `sha256:${createHash("sha256").update(stableJson({ paymentPayload: b["paymentPayload"], paymentRequirements: b["paymentRequirements"] }), "utf8").digest("hex")}`;
const PAID_FP = { fingerprint: fingerprintOf(paid()) };
/** 送っていない意図（`sentIntent(1, …)`）を名指しした保留の行（範囲 [入れた額, 入れた額]、見た残高はその 1 wei 下）。 */
const unsentHold = (s: Signer): JournalRecord =>
  ({
    type: "gas_cap_raise",
    network: NETWORK,
    signer: s.address.toLowerCase(),
    addWei: "0",
    observedBalanceWei: (DEFAULT_BALANCE - 1n).toString(),
    expectedLowWei: DEFAULT_BALANCE.toString(),
    expectedHighWei: DEFAULT_BALANCE.toString(),
    unsentKey: KEY,
    reason: "balance_unexplained",
    at: NOW_MS,
  }) as JournalRecord;

interface Scene {
  readonly s: Signer;
  readonly w: World;
}

/** 印と意図（と後の行）の journal、控え、chain の nonce・receipt・残高を決めた 1 つの配置。 */
function scene(o: {
  readonly rows?: (s: Signer) => JournalRecord[];
  readonly copySeq?: number | "none";
  readonly chainNonce?: bigint;
  readonly receipt?: ReceiptPatch | "none";
  readonly finalized?: boolean;
  readonly balance?: bigint;
  readonly used?: boolean;
  readonly s?: Signer;
}): Scene {
  const s = o.s ?? signer();
  const records = o.rows?.(s) ?? [markRow(s), sentIntent(1, 0, TX)];
  const copy = o.copySeq === "none" ? "none" : copyOf(records, DEPLOYMENT_ID, o.copySeq ?? records.length - 1);
  const w = world({ records, copy, s });
  w.oracle.accountNonce = o.chainNonce ?? 0n;
  if (o.receipt !== undefined && o.receipt !== "none") w.send.receipts.set(TX, receiptOf(TX, s.address, w.chain, { hash: TX, authNonce: nonceOf(1_001), ...o.receipt }));
  if (o.finalized !== false) w.chain.tags.finalized = w.chain.head().number;
  w.r.balance = o.balance ?? DEFAULT_BALANCE;
  w.r.used = o.used ?? false;
  return { s, w };
}

const startError = async (w: World): Promise<string | undefined> =>
  await run(w).then(
    () => undefined,
    (e: unknown) => (e as Error).message,
  );

/* ═════════════════════════ 1. 期限は解かない（sabotage: expiry does not resolve） */

describe("expiry does not resolve: receipt の無い未解決は、期限を過ぎても未解決のまま（予約を数え、送らない）", () => {
  test.each([
    ["送る直前で止まった（期限の内）", NOW_S + 3_000],
    ["期限を過ぎた", NOW_S - 100],
    ["ずっと前に期限を過ぎた", NOW_S - 86_400],
  ])("%s: 起動は通り network は保留、settle は 503 `network_held`、行 0、送信 0、累計は予約", async (_label, validBefore) => {
    const { w } = scene({ rows: (s) => [markRow(s), sentIntent(1, 0, TX, { validBefore: String(validBefore) })], receipt: "none" });
    const f = await run(w);
    expect(f.created.facilitator.heldNetworks()).toEqual([NETWORK]);
    expect(f.created.facilitator.gasSpent(NETWORK)).toBe(RESERVED);
    expect(await f.settle(paid())).toEqual(failed(503, "network_held"));
    expect(await f.settle(body({ nonce: nonceOf(5) }))).toEqual(failed(503, "network_held"));
    expect(w.journal.records.length).toBe(2);
    expect(broadcastsOf(w)).toBe(0);
  });

  test("送った後（`submitted`）で receipt が無い・nonce が進んでいない → 未解決のまま", async () => {
    const { w } = scene({ rows: (s) => [markRow(s), sentIntent(1, 0, TX), { type: "submitted", key: KEY, hash: TX, at: NOW_MS } as JournalRecord], receipt: "none" });
    const f = await run(w);
    expect(f.created.facilitator.heldNetworks()).toEqual([NETWORK]);
    expect(w.journal.records.length).toBe(3);
    expect(broadcastsOf(w)).toBe(0);
  });

  test("receipt が finalized でない → 未解決のまま（行 0）", async () => {
    const { w } = scene({ receipt: {}, chainNonce: 1n, finalized: false, balance: DEFAULT_BALANCE - COST });
    const f = await run(w);
    expect(f.created.facilitator.heldNetworks()).toEqual([NETWORK]);
    expect(w.journal.records.length).toBe(2);
  });
});

/* ═════════════════════════ 2. 止まった所ごとの復旧 */

describe("止まった所ごと: 送らずに、十分な証拠で決めるか未解決のまま", () => {
  test.each([
    ["送った直後（`submitted` 無し）", (s: Signer) => [markRow(s), sentIntent(1, 0, TX, PAID_FP)]],
    ["receipt の後、記録の前（`submitted` あり）", (s: Signer) => [markRow(s), sentIntent(1, 0, TX, PAID_FP), { type: "submitted", key: KEY, hash: TX, at: NOW_MS } as JournalRecord]],
  ])("%s: finalized の receipt（成功・支払いの log）→ 記録した hash の `settled`（行 → 控え）、保留なし、同じ支払いは 200", async (_label, rows) => {
    const { w } = scene({ rows, receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    const f = await run(w);
    expect(w.events.find((e) => e["event"] === "recovered")).toMatchObject({ key: KEY, own: "settled", buyer: "paid_by_own_tx", buyerFinal: true });
    const settled = rowsOf(w, "settled");
    expect(settled.length).toBe(1);
    expect(settled[0]).toMatchObject({ key: KEY, hash: TX, blockHash: w.chain.head().hash, gasUsedWei: COST.toString(), via: "startup" });
    expect(w.copy.value).toEqual(copyOf(w.journal.records));
    expect(f.created.facilitator.heldNetworks()).toEqual([]);
    expect(await f.settle(paid())).toEqual({ status: 200, body: { success: true, transaction: TX, network: NETWORK, payer: expect.any(String) } });
    expect(broadcastsOf(w)).toBe(0);
  });

  test("意図の行と控えの間で止まった（控えが 1 行遅れ）→ 控えを進めて起動、意図は未解決のまま", async () => {
    const { w } = scene({ copySeq: 0, receipt: "none" });
    const f = await run(w);
    expect(w.copy.value).toEqual(copyOf(w.journal.records));
    expect(f.created.facilitator.heldNetworks()).toEqual([NETWORK]);
    expect(broadcastsOf(w)).toBe(0);
  });

  test("期限の後に載って失敗した → 実費の `reverted`、買い手の支払いは未使用（log）、同じ支払いは 500 `submission_reverted`", async () => {
    const { w } = scene({ rows: (s) => [markRow(s), sentIntent(1, 0, TX, { validBefore: String(NOW_S - 100), ...PAID_FP })], receipt: { status: "0x0" }, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: false });
    const f = await run(w);
    expect(rowsOf(w, "reverted")[0]).toMatchObject({ key: KEY, hash: TX, gasUsedWei: COST.toString() });
    // 未使用は、期限を finalized の block で確かめられないので決まらない（読める口が latest だけ: 厳しい読み）。
    expect(w.events.find((e) => e["event"] === "recovered")).toMatchObject({ key: KEY, own: "reverted", buyer: "unused", buyerFinal: false });
    expect(await f.settle(paid())).toEqual(failed(500, "submission_reverted"));
    expect(broadcastsOf(w)).toBe(0);
  });

  test("ほかの誰かが先に authorization を使い、自分の取引は失敗した → `reverted`（自分の費用）、買い手の支払いは使用済み（log）", async () => {
    const { w } = scene({ receipt: { status: "0x0" }, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    await run(w);
    expect(rowsOf(w, "reverted").length).toBe(1);
    // 使われたが自分の receipt に `AuthorizationUsed` が無い: 誰が実行したかは確かめない（Codex 9 の後の決定: 未確認のまま報告、final なし）。
    expect(w.events.find((e) => e["event"] === "recovered")).toMatchObject({ key: KEY, own: "reverted", buyer: "used_elsewhere_unverified" });
    expect(w.events.find((e) => e["event"] === "recovered")).not.toHaveProperty("buyerFinal");
  });

  test("買い手の支払いの読み取りが失敗した → 起動しない（`recovery_unavailable`）、結果の行なし", async () => {
    const { w } = scene({ receipt: { status: "0x0" }, chainNonce: 1n, balance: DEFAULT_BALANCE - COST });
    w.r.used = "fail" as unknown as boolean;
    expect(await startError(w)).toBe("recovery_unavailable");
    expect(w.journal.records.length).toBe(2);
    expect(broadcastsOf(w)).toBe(0);
  });

  // Codex 8 で変更: 1 回の復旧の中で同じ番号の block の 2 つ目の観測が違う → 食い違い（以前は未解決のまま保留）。結果の行なしは同じ。
  test("finalized の後に正規の列が替わった（2 つの読み取りの間の載り直し）→ 結果の行なし、起動しない（`recovery_inconsistent`）", async () => {
    const { w } = scene({ receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    let switched = false;
    let sawHeight = false;
    let sibling = false;
    const head = w.chain.head();
    const height = `0x${head.number.toString(16)}`;
    w.stub.override((call) => {
      const params = call.params as unknown[];
      // 復旧（receipt の読み取り）より前の起動の読み取りには触れない。
      if (call.method !== "eth_getBlockByNumber" || !w.stub.calls.some((c) => c.method === "eth_getTransactionReceipt")) return undefined;
      // receipt の高さの block を読んだ直後の finalized の読み取りから後、その高さは兄弟の block（別の列）を答える。
      if (switched && !sibling && params[0] === height) {
        sibling = true;
        return { result: { ...w.chain.blockJson(head), hash: `0x${"cf".repeat(32)}` } };
      }
      if (params[0] === height) sawHeight = true;
      if (!switched && sawHeight && params[0] === "finalized") switched = true;
      return undefined;
    });
    const started = await run(w).then(
      (f) => f,
      (e: unknown) => e as Error,
    );
    expect(switched).toBe(true);
    expect(rowsOf(w, "settled").length).toBe(0);
    expect(started instanceof Error ? started.message : started.created.facilitator.heldNetworks()).toBe("recovery_inconsistent");
  });

  test("買い手の証拠が食い違う（自分の receipt に `AuthorizationUsed` があるのに authorization は未使用）→ 起動しない、結果の行なし", async () => {
    const { w } = scene({ receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: false });
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(2);
  });

  test("最初の読み取りでは nonce 0（receipt 無し）、最後の確かめで 1 → 起動しない（新しく説明のつかない進み）", async () => {
    const { w } = scene({ receipt: "none" });
    Object.defineProperty(w.oracle, "accountNonce", {
      configurable: true,
      get: () => {
        const first = w.stub.calls.findIndex((c) => c.method === "eth_getTransactionReceipt");
        if (first < 0) return 0n;
        return w.stub.calls.slice(first).filter((c) => c.method === "eth_getTransactionCount").length > 2 ? 1n : 0n;
      },
    });
    // P-T11: receipt の無い取引の nonce の進み（次の観測で receipt が見えれば変わり得る）は `signer_nonce_unreceipted`（起動しないことは同じ）。
    expect(await startError(w)).toBe("signer_nonce_unreceipted");
    expect(w.journal.records.length).toBe(2);
  });

  test("未解決が保留のままでも、chain の nonce が journal の次の nonce を越えていれば起動しない", async () => {
    // 意図は nonce 0（次は 1）、receipt は結び付かない（別の署名者）、latest = pending = 2。
    const { w } = scene({ receipt: { from: "0x9999999999999999999999999999999999999999" }, chainNonce: 2n, balance: DEFAULT_BALANCE - COST });
    // P-T11: journal が説明できる上限（次の nonce）を越えた進みは、receipt が無くても確かめた食い違い（最初の観測でも恒久の理由）。
    expect(await startError(w)).toBe("signer_nonce_unexplained");
    expect(w.journal.records.length).toBe(2);
  });

  // P-T11（R-j 4 回目）: 上限の内の pending < latest は遅れた provider の観測 → 一時の `signer_nonce_lagging`（最後の確かめと同じ扱い）。
  test("receipt の無い未解決: 最初の観測で pending < latest（上限の内）→ 一時の `signer_nonce_lagging`", async () => {
    const { w } = scene({ receipt: "none", chainNonce: 0n });
    w.oracle.nonceAnswers.set("latest", "0x1");
    w.oracle.nonceAnswers.set("pending", "0x0");
    expect(await startError(w)).toBe("signer_nonce_lagging");
  });

  test("receipt の無い未解決: 最初の観測で latest が journal の次の nonce を越え、pending < latest → 恒久の `signer_nonce_unexplained`（上限が先）", async () => {
    const { w } = scene({ receipt: "none", chainNonce: 0n });
    w.oracle.nonceAnswers.set("latest", "0x2");
    w.oracle.nonceAnswers.set("pending", "0x0");
    expect(await startError(w)).toBe("signer_nonce_unexplained");
  });

  test("署名者の nonce が、自分の receipt 無しに進んだ → 起動しない（`signer_nonce_unreceipted`）、行 0、送信 0", async () => {
    const { w } = scene({ receipt: "none", chainNonce: 1n });
    expect(await startError(w)).toBe("signer_nonce_unreceipted");
    expect(w.journal.records.length).toBe(2);
    expect(broadcastsOf(w)).toBe(0);
  });

  test("未解決の無い journal で chain の nonce が journal の次の nonce と違う → 起動しない", async () => {
    const { w } = scene({ rows: (s) => [markRow(s)], chainNonce: 1n });
    expect(await startError(w)).toBe("signer_nonce_unexplained");
  });
});

/* ═════════════════════════ 3. 結び付けと変化 */

describe("receipt は記録した hash・署名者・block に結び付ける。食い違いは推測で解かない", () => {
  // 記録した hash の receipt が、自分の署名者の別の取引（別の hash）→ 自分の nonce を記録の無い取引が使った。別の署名者の receipt →
  // 自分の取引の receipt は無いのと同じ（nonce の進みを説明しない）。どちらも chain の nonce 1 > 意図の nonce 0 で起動しない（Codex 3 (b)）。
  // P-T11: 別の署名者の receipt は「自分の receipt が無い」と同じなので `signer_nonce_unreceipted`。自分の署名者の別の取引は確かめた食い違い（`signer_nonce_unexplained`）。
  test.each([
    ["別の署名者", { from: "0x9999999999999999999999999999999999999999" }, "signer_nonce_unreceipted"],
    ["別の取引の hash", { hash: `0x${"7b".repeat(32)}` }, "signer_nonce_unexplained"],
  ] as Array<[string, ReceiptPatch, string]>)("%s → 起動しない（%s。行 0）", async (_label, patch, reason) => {
    const { w } = scene({ receipt: patch, chainNonce: 1n, balance: DEFAULT_BALANCE - COST });
    expect(await startError(w)).toBe(reason);
    expect(w.journal.records.length).toBe(2);
  });

  test("自分の署名者の別の取引の receipt（nonce は進んでいない）でも起動しない", async () => {
    const { w } = scene({ receipt: { hash: `0x${"7b".repeat(32)}` }, chainNonce: 0n });
    expect(await startError(w)).toBe("signer_nonce_unexplained");
  });

  // Codex 7: 起動の復旧は全てを読んで決めてから書く（どれかで断れば行は 0）。
  test("finalized の成功の receipt（取引の nonce 0）だが署名者の nonce が latest = pending = 0 → 起動しない、`settled` を書かない", async () => {
    const { w } = scene({ receipt: {}, chainNonce: 0n, balance: DEFAULT_BALANCE - COST, used: true });
    expect(await startError(w)).toBe("signer_nonce_unexplained");
    expect(w.journal.records.length).toBe(2);
  });

  // Codex 7: finalized が receipt の次の高さなら、その親の hash が receipt の block。
  test("自分の成功の receipt が頭の 1 つ前、finalized が頭で親の hash が違う → 起動しない（`recovery_inconsistent`）", async () => {
    const { w } = scene({ receipt: { blockNumber: LATEST - 1n }, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    const head = w.chain.head();
    w.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "finalized" ? { result: { ...w.stub.node().blockJson(head), parentHash: `0x${"cd".repeat(32)}` } } : undefined,
    );
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(2);
  });

  // Codex 7: 実行は authorization の期間の内（EIP-3009: validAfter < 時刻 < validBefore。時刻は正規の block の時刻。頭 = NOW_S）。
  test.each([
    ["validBefore = その block の時刻", { validBefore: String(NOW_S) }],
    ["validBefore < その block の時刻", { validBefore: String(NOW_S - 1) }],
    ["validAfter = その block の時刻", { validAfter: String(NOW_S) }],
  ])("自分の成功の receipt: %s → 起動しない（`recovery_inconsistent`）、結果の行なし", async (_label, patch) => {
    const { w } = scene({ rows: (s) => [markRow(s), sentIntent(1, 0, TX, patch)], receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(2);
  });

  test("自分の成功の receipt: validBefore = その block の時刻 + 1（期限の境の内）→ `settled`", async () => {
    const { w } = scene({ rows: (s) => [markRow(s), sentIntent(1, 0, TX, { validBefore: String(NOW_S + 1) })], receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    await run(w);
    expect(rowsOf(w, "settled").length).toBe(1);
  });

  // Codex 7: journal の意図の行の authorization の欄は全て、再生の前に形を確かめる。
  test("意図の行の validBefore が数でない → 起動しない（`journal_malformed`）", async () => {
    const { w } = scene({ rows: (s) => [markRow(s), sentIntent(1, 0, TX, { validBefore: "invalid" })], receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    expect(await startError(w)).toBe("journal_malformed");
    expect(w.journal.records.length).toBe(2);
  });

  // Codex 8: 署名者の nonce は、証明した自分の取引の全て（保留の有無に関わらず）を説明する（latest ≥ 証明した最大の nonce + 1）。
  test("nonce 0 は finalized の成功で証明、nonce 1 は receipt 無し（保留）、latest = pending = 0 → 起動しない、行 0", async () => {
    const TX2 = `0x${"7b".repeat(32)}`;
    const { w } = scene({ rows: (s) => [markRow(s), sentIntent(1, 0, TX), sentIntent(2, 1, TX2)], receipt: {}, chainNonce: 0n, balance: DEFAULT_BALANCE - COST, used: true });
    expect(await startError(w)).toBe("signer_nonce_unexplained");
    expect(w.journal.records.length).toBe(3);
  });

  // Codex 8: 1 回の判断の中で、同じ block（番号・hash）の 2 つ目の観測は全ての欄が同じ。
  test("finalized の block が receipt の block と同じ番号・hash で時刻が違う（= validBefore）→ 起動しない（`recovery_inconsistent`）", async () => {
    const { w } = scene({ receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    const head = w.chain.head();
    w.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "finalized" ? { result: { ...w.stub.node().blockJson(head), timestamp: `0x${(NOW_S + 3_000).toString(16)}` } } : undefined,
    );
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(2);
  });

  test("番号の正規の block の 2 回目の読み取りで、同じ番号・hash の時刻が違う（= validBefore）→ 起動しない（`recovery_inconsistent`）", async () => {
    const { w } = scene({ receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    const head = w.chain.head();
    const tag = `0x${head.number.toString(16)}`;
    let reads = 0;
    w.stub.override((call) => {
      if (call.method !== "eth_getBlockByNumber" || (call.params as unknown[])[0] !== tag) return undefined;
      reads += 1;
      return reads >= 2 ? { result: { ...w.stub.node().blockJson(head), timestamp: `0x${(NOW_S + 3_000).toString(16)}` } } : undefined;
    });
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(2);
  });

  // Codex 8: 失敗した取引は log を 1 つも残さない（どの address でも）。
  test("失敗の receipt に、別の contract の形の整った log が 1 つ → 起動しない（`recovery_inconsistent`）", async () => {
    const { w } = scene({ receipt: { status: "0x0" }, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: false });
    const r = w.send.receipts.get(TX) as Record<string, unknown>;
    const at = { blockNumber: r["blockNumber"], blockHash: r["blockHash"], transactionHash: r["transactionHash"], transactionIndex: r["transactionIndex"], logIndex: "0x0" };
    r["logs"] = [{ address: `0x${"77".repeat(20)}`, topics: [`0x${"12".repeat(32)}`], data: "0x", ...at }];
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(2);
  });

  // Codex 8: あり得ない実行の量（gas の量 0・gas の上限 110,000 を超える）は費用の記録の前に食い違い。
  // Codex 9: gas の量の下限は署名した calldata の intrinsic gas（21,000 ちょうどでは空でない calldata を払えない）。値段は署名した
  // 優先分以上・署名した上限以下（1 wei は優先分 1,000 未満）。
  test.each([
    ["gas の量が 0", { gasUsed: 0n }],
    ["gas の量が gas の上限 + 1", { gasUsed: 110_001n }],
    ["gas の量がちょうど 21,000（calldata の分が無い）", { gasUsed: 21_000n }],
    ["値段が 1 wei（署名した優先分 1,000 未満）", { price: 1n }],
    ["値段が署名した上限 + 1", { price: 10_000_001n, gasUsed: 30_000n }],
  ] as Array<[string, ReceiptPatch]>)("成功の receipt の %s → 起動しない（`recovery_inconsistent`）、行なし", async (_label, patch) => {
    const { w } = scene({ receipt: patch, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(2);
  });

  test("値段がちょうど署名した優先分（1,000）・gas の量が calldata の intrinsic gas の下限を十分に越える → `settled`（対照）", async () => {
    const { w } = scene({ receipt: { price: 1_000n, gasUsed: 30_000n }, chainNonce: 1n, balance: DEFAULT_BALANCE - 30_000n * 1_000n - 1_000_000n, used: true });
    await run(w);
    expect(rowsOf(w, "settled").length).toBe(1);
  });

  // Codex 11: 起動の復旧は意図の行に記録した intrinsic gas（送る前に署名した calldata から求めた、ちょうどの値）を下限にする。
  // 試験の意図の calldata は署名のバイトが全て 0 でないと 23,572、r・s・v の下の 1 バイトを 0 と数えると 22,792（23,560 は署名に 0 の
  // バイトが 1 つ。Codex の場面）。記録の無い時の下限では 23,000 を断れなかった。
  // Codex 12: 取り得る値の端（上限 23,572・下限 23,572 − 12·65 = 22,792: r・s・v の下の 1 バイトが全て 0）は受ける。
  test.each([["23,572"], ["22,792"]])("記録した intrinsic gas %s（取り得る値の端）→ `settled`（対照）", async (label) => {
    const { w } = scene({ rows: (s) => [markRow(s), sentIntent(1, 0, TX, { intrinsicGas: label.replace(",", "") })], receipt: { gasUsed: 30_000n }, chainNonce: 1n, balance: DEFAULT_BALANCE - 30_000n * 5_000_000n - 1_000_000n, used: true });
    await run(w);
    expect(rowsOf(w, "settled").length).toBe(1);
  });
  test("試験の意図の intrinsic gas は 23,572", () => {
    expect((sentIntent(1, 0, TX) as unknown as Record<string, unknown>)["intrinsicGas"]).toBe("23572");
  });
  test.each([
    ["23,000", 23_000n, false],
    ["23,559", 23_559n, false],
    ["23,560 ちょうど（対照）", 23_560n, true],
  ])("記録した intrinsic gas 23,560、成功の receipt の gas の量が %s", async (_label, gasUsed, ok) => {
    const { w } = scene({ rows: (s) => [markRow(s), sentIntent(1, 0, TX, { intrinsicGas: "23560" })], receipt: { gasUsed }, chainNonce: 1n, balance: DEFAULT_BALANCE - gasUsed * 5_000_000n - 1_000_000n, used: true });
    if (ok) {
      await run(w);
      expect(rowsOf(w, "settled").length).toBe(1);
    } else {
      expect(await startError(w)).toBe("recovery_inconsistent");
      expect(w.journal.records.length).toBe(2);
    }
  });

  // Codex 9: 1 つの receipt の log の番号は続き番号（block の中で 1 つの取引の log は連なる。0 と 3 は間に別の log がある）。
  test("成功の receipt の log の番号が 0 と 3 → 起動しない（`recovery_inconsistent`）、行なし", async () => {
    const { w } = scene({ receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    (w.send.receipts.get(TX) as { logs: Array<Record<string, unknown>> }).logs[1]!["logIndex"] = "0x3";
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(2);
  });

  test("成功の receipt の log の番号が 1 と 0（逆順）→ 起動しない（`recovery_inconsistent`）、行なし", async () => {
    const { w } = scene({ receipt: { firstLogIndex: 0 }, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    const logs = (w.send.receipts.get(TX) as { logs: Array<Record<string, unknown>> }).logs;
    logs[0]!["logIndex"] = "0x1";
    logs[1]!["logIndex"] = "0x0";
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(2);
  });

  // Codex 9: 帳簿は同じ block の取引の log を比べる（block の hash と log の番号には取引が 1 つ、log の範囲は取引の位置の順）。
  // 自分の取引の nonce が大きいほど、後の位置（block の番号・取引の位置）に載る。
  const TX2 = `0x${"7b".repeat(32)}` as Hex;
  const two = (p1: ReceiptPatch, p2: ReceiptPatch): World => {
    const { s, w } = scene({ rows: (x) => [markRow(x), sentIntent(1, 0, TX), sentIntent(2, 1, TX2)], receipt: p1, chainNonce: 2n, balance: DEFAULT_BALANCE - 2n * COST, used: true });
    w.send.receipts.set(TX2, receiptOf(TX2, s.address, w.chain, { hash: TX2, authNonce: nonceOf(1_002), ...p2 }));
    return w;
  };
  test("同じ block の 2 つの自分の取引（nonce 0 は位置 1 の log 0・1、nonce 1 は位置 2 の log 2・3）→ どちらも `settled`（対照）", async () => {
    const w = two({ transactionIndex: "0x1", firstLogIndex: 0 }, { transactionIndex: "0x2", firstLogIndex: 2 });
    await run(w);
    expect(rowsOf(w, "settled").length).toBe(2);
  });
  test.each([
    ["2 つの取引が同じ log の番号 0・1 を持つ", { transactionIndex: "0x1", firstLogIndex: 0 }, { transactionIndex: "0x2", firstLogIndex: 0 }],
    ["後の位置の取引の log が前の位置の取引の log より前", { transactionIndex: "0x1", firstLogIndex: 2 }, { transactionIndex: "0x2", firstLogIndex: 0 }],
    ["nonce 0 が位置 3、nonce 1 が位置 2（log の順は位置のとおり）", { transactionIndex: "0x3", firstLogIndex: 2 }, { transactionIndex: "0x2", firstLogIndex: 0 }],
  ] as Array<[string, ReceiptPatch, ReceiptPatch]>)("同じ block の 2 つの自分の取引: %s → 起動しない（`recovery_inconsistent`）、行なし", async (_label, p1, p2) => {
    const w = two(p1, p2);
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(3);
  });
  // Codex 10 #4: 続く位置（1 と 2）の取引の log は続き番号（0–1 の次は 2。4–5 は間に log を出せる取引が無い）。
  test("同じ block の 2 つの自分の取引: 位置 1 の log 0–1、位置 2 の log 4–5 → 起動しない（`recovery_inconsistent`）、行なし", async () => {
    const w = two({ transactionIndex: "0x1", firstLogIndex: 0 }, { transactionIndex: "0x2", firstLogIndex: 4 });
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(3);
  });
  test("同じ block の 2 つの自分の取引: 位置 1 の log 0–1、位置 3 の log 4–5（位置 2 は見ていない）→ どちらも `settled`（対照）", async () => {
    const w = two({ transactionIndex: "0x1", firstLogIndex: 0 }, { transactionIndex: "0x3", firstLogIndex: 4 });
    await run(w);
    expect(rowsOf(w, "settled").length).toBe(2);
  });

  // Codex 11: block の最初の取引（位置 0）の log は 0 から（前に log を出せる取引が無い）。
  test.each([
    ["位置 0 の log 4–5", { transactionIndex: "0x0", firstLogIndex: 4 }, "recovery_inconsistent"],
    ["位置 0 の log 0–1（対照）", { transactionIndex: "0x0", firstLogIndex: 0 }, undefined],
  ] as Array<[string, ReceiptPatch, string | undefined]>)("自分の成功の receipt が %s", async (_label, patch, expected) => {
    const { w } = scene({ receipt: patch, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    expect(await startError(w)).toBe(expected);
  });

  // Codex 10 #5: 同じ block の、署名した値段の欄が同じ自分の取引は、実効の値段も同じ（base fee は block に 1 つ）。
  test("同じ block の 2 つの自分の取引の実効の値段が 5,000,000 と 5,000,001（署名した値段の欄は同じ）→ 起動しない（`recovery_inconsistent`）", async () => {
    const w = two({ transactionIndex: "0x1", firstLogIndex: 0, price: 5_000_000n }, { transactionIndex: "0x2", firstLogIndex: 2, price: 5_000_001n });
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(3);
  });

  // Codex 11: base fee は区間で持つ。値段が上限ちょうどの取引は base fee ≥ 上限 − 優先分、どの取引も base fee ≤ 上限。
  // A（上限 10,000,000・優先分 1,000・実効 5,000,000）で base fee = 4,999,000。B の上限 4,000,000 は base fee より小さい（載り得ない）。
  const cappedPair = (bMax: bigint, bPrice: bigint): World => {
    const exec = 110_000n * bMax;
    const l1 = 3_247_321_973n;
    const b = sentIntent(2, 1, TX2, { maxFeePerGas: bMax.toString(), executionReservedWei: exec.toString(), gasReservedWei: (exec + l1).toString() });
    const { s, w } = scene({ rows: (x) => [markRow(x), sentIntent(1, 0, TX), b], receipt: { transactionIndex: "0x1", firstLogIndex: 0, price: 5_000_000n }, chainNonce: 2n, balance: DEFAULT_BALANCE - COST - (80_000n * bPrice + 1_000_000n), used: true });
    w.send.receipts.set(TX2, receiptOf(TX2, s.address, w.chain, { hash: TX2, authNonce: nonceOf(1_002), transactionIndex: "0x2", firstLogIndex: 2, price: bPrice }));
    return w;
  };
  test("同じ block: A で base fee 4,999,000、B は上限 4,000,000 で値段も 4,000,000 → 起動しない（`recovery_inconsistent`）", async () => {
    const w = cappedPair(4_000_000n, 4_000_000n);
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(3);
  });
  test("同じ block: A で base fee 4,999,000、B は上限 5,000,000 で値段も 5,000,000（base fee + 優先分 ≥ 上限）→ どちらも `settled`（対照）", async () => {
    const w = cappedPair(5_000_000n, 5_000_000n);
    await run(w);
    expect(rowsOf(w, "settled").length).toBe(2);
  });

  // Codex 10 #3: 続く番号の block（N と N+1）は、N+1 の親の hash が N の hash。
  test("自分の取引が block N と N+1、N+1 の親の hash が N と違う（finalized は N+4）→ 起動しない（`recovery_inconsistent`）、行なし", async () => {
    const n = LATEST - 4n;
    const w = two({ blockNumber: n }, { blockNumber: n + 1n });
    const child = w.chain.at(n + 1n)!;
    w.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === `0x${(n + 1n).toString(16)}` ? { result: { ...w.stub.node().blockJson(child), parentHash: `0x${"cb".repeat(32)}` } } : undefined,
    );
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(3);
  });
  // 番号の離れた block（N < M）の時刻は減らない: 時刻(M) ≥ 時刻(N)（Codex 12 の時は 時刻(M) ≥ 時刻(N) + (M − N) だった。P-T14b の b1 で
  // 置き換えた: Base は 1 秒に 5 block で、続く正規の block が同じ時刻を持つ）。時刻が戻る組は拒む。
  test.each([
    ["N+2 の時刻が N と同じ", 0n, undefined],
    ["N+2 の時刻が N + 1（高さ 2 つに 1 秒）", 1n, undefined],
    ["N+2 の時刻が N + 2（対照）", 2n, undefined],
    ["N+2 の時刻が N より 1 秒前", -1n, "recovery_inconsistent"],
    ["N+2 の時刻が N より 5 秒前", -5n, "recovery_inconsistent"],
  ] as Array<[string, bigint, string | undefined]>)("自分の取引が block N と N+2 で %s", async (_label, gap, expected) => {
    const n = LATEST - 4n;
    const w = two({ blockNumber: n }, { blockNumber: n + 2n });
    const far = w.chain.at(n + 2n)!;
    const base = w.chain.at(n)!.timestamp;
    w.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === `0x${(n + 2n).toString(16)}` ? { result: { ...w.stub.node().blockJson(far), timestamp: `0x${(base + gap).toString(16)}` } } : undefined,
    );
    expect(await startError(w)).toBe(expected);
    if (expected === undefined) expect(rowsOf(w, "settled").length).toBe(2);
    else expect(w.journal.records.length).toBe(3);
  });
  test("自分の取引が block N と N+1（親の hash は正しい）→ どちらも `settled`（対照）", async () => {
    const n = LATEST - 4n;
    const w = two({ blockNumber: n }, { blockNumber: n + 1n });
    await run(w);
    expect(rowsOf(w, "settled").length).toBe(2);
  });
  // P-T14b の b1: 続く block（N と N+1。親の hash は正しい）が同じ時刻 → 受ける。N+1 の時刻が N より前 → 拒む。
  test.each([
    ["N+1 の時刻が N と同じ", 0n, undefined],
    ["N+1 の時刻が N より 1 秒前", -1n, "recovery_inconsistent"],
  ] as Array<[string, bigint, string | undefined]>)("自分の取引が block N と N+1 で %s", async (_label, gap, expected) => {
    const n = LATEST - 4n;
    const w = two({ blockNumber: n }, { blockNumber: n + 1n });
    const child = w.chain.at(n + 1n)!;
    const base = w.chain.at(n)!.timestamp;
    w.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === `0x${(n + 1n).toString(16)}` ? { result: { ...w.stub.node().blockJson(child), timestamp: `0x${(base + gap).toString(16)}` } } : undefined,
    );
    expect(await startError(w)).toBe(expected);
    if (expected === undefined) expect(rowsOf(w, "settled").length).toBe(2);
    else expect(w.journal.records.length).toBe(3);
  });
  /**
   * 高さ `from` 以上の block の答え（番号でも tag でも）の時刻を、全て `timestamp` にする（同じ時刻が続く chain）。`except` の高さだけは
   * その時刻にする（答えの書き換えは `override` の答えにも掛かるので、例外はここで渡す）。
   */
  const plateauFrom = (w: World, from: bigint, timestamp: bigint, except: { readonly number: bigint; readonly timestamp: bigint } | undefined = undefined): void => {
    const inner = w.stub.decorate;
    w.stub.decorate = (call, result) => {
      const answer = inner === undefined ? result : inner(call, result);
      if (call.method !== "eth_getBlockByNumber" || answer === null || typeof answer !== "object") return answer;
      const number = BigInt((answer as { number: string }).number);
      if (number < from) return answer;
      return { ...answer, timestamp: `0x${(except !== undefined && except.number === number ? except.timestamp : timestamp).toString(16)}` };
    };
  };
  // P-T14b の b1: 同じ時刻が続く（N から finalized の頭まで 5 つの block が全て同じ時刻）。自分の取引は N と N+1、N と N+3（離れた高さ）。
  test.each([
    ["N と N+1", 1n],
    ["N と N+3（離れた高さ）", 3n],
  ] as Array<[string, bigint]>)("N から頭まで全ての block が同じ時刻、自分の取引が %s → どちらも `settled`", async (_label, gap) => {
    const n = LATEST - 4n;
    const w = two({ blockNumber: n }, { blockNumber: n + gap });
    plateauFrom(w, n, w.chain.at(n)!.timestamp);
    await run(w);
    expect(rowsOf(w, "settled").length).toBe(2);
  });
  test("N から頭まで全ての block が同じ時刻で、N+3 だけ 1 秒前（自分の取引は N と N+3）→ 起動しない（`recovery_inconsistent`）、行なし", async () => {
    const n = LATEST - 4n;
    const w = two({ blockNumber: n }, { blockNumber: n + 3n });
    const base = w.chain.at(n)!.timestamp;
    plateauFrom(w, n, base, { number: n + 3n, timestamp: base - 1n });
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(3);
  });

  test("nonce 1 が nonce 0 より前の block → 起動しない（`recovery_inconsistent`）、行なし", async () => {
    const head = LATEST;
    const w = two({ transactionIndex: "0x1" }, { transactionIndex: "0x1", blockNumber: head - 1n });
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(3);
  });

  // 時の順。finalized の子（親の hash は正しい）の時刻は親より前でない（Codex 9 の時は「親より後」で、同じ時刻も食い違いだった。
  // P-T14b の b1 で「時刻は減らない」に置き換えた: 同じ時刻は受ける）。
  test("自分の成功の receipt が頭の 1 つ前、finalized の頭の時刻が親と同じ → `settled`", async () => {
    const { w } = scene({ receipt: { blockNumber: LATEST - 1n }, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    const head = w.chain.head();
    const parent = w.chain.at(LATEST - 1n)!;
    w.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "finalized" ? { result: { ...w.stub.node().blockJson(head), timestamp: w.stub.node().blockJson(parent).timestamp } } : undefined,
    );
    await run(w);
    expect(rowsOf(w, "settled").length).toBe(1);
  });
  test.each([
    ["親より 1 秒前", -1],
    ["親より 5 秒前", -5],
  ])("自分の成功の receipt が頭の 1 つ前、finalized の頭の時刻が%s → 起動しない（`recovery_inconsistent`）、行なし", async (_label, delta) => {
    const { w } = scene({ receipt: { blockNumber: LATEST - 1n }, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    const head = w.chain.head();
    const parent = w.chain.at(LATEST - 1n)!;
    const parentTs = Number(BigInt(w.stub.node().blockJson(parent).timestamp as string));
    w.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "finalized" ? { result: { ...w.stub.node().blockJson(head), timestamp: `0x${(parentTs + delta).toString(16)}` } } : undefined,
    );
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(2);
  });

  // Codex 9 (a): `pending` も保留の上限の内（latest ≤ pending ≤ 上限）。
  // P-T11: receipt の無い取引の後の pending（次の観測で変わり得る）は `signer_nonce_unreceipted`。
  test("nonce 0 の receipt が無い、latest = 0・pending = 1 → 起動しない（`signer_nonce_unreceipted`）", async () => {
    const { w } = scene({ receipt: "none", chainNonce: 0n });
    w.oracle.nonceAnswers.set("pending", "0x1");
    expect(await startError(w)).toBe("signer_nonce_unreceipted");
  });
  // Codex 10 should-fix 1: 最初の観測（receipt の無い取引を保留にする時）も latest ≤ pending ≤ 上限。
  test("nonce 0 の receipt が無い、最初の観測が latest = 0・pending = 1、後の観測が (0, 0) → 起動しない（`signer_nonce_unreceipted`）", async () => {
    const { w } = scene({ receipt: "none", chainNonce: 0n });
    const answers = w.oracle.nonceAnswers;
    const pendingAfterReceipt = (): number => {
      const first = w.stub.calls.findIndex((c) => c.method === "eth_getTransactionReceipt");
      if (first < 0) return 0;
      return w.stub.calls.slice(first).filter((c) => c.method === "eth_getTransactionCount" && (c.params as unknown[])[1] === "pending").length;
    };
    answers.has = (k: string) => k === "pending";
    // この読み取り（呼ばれた後に数える）が receipt の後の最初の pending なら 1、ほかは 0。
    answers.get = () => (pendingAfterReceipt() === 1 ? "0x1" : "0x0");
    expect(await startError(w)).toBe("signer_nonce_unreceipted");
  });

  // P-T11（R-j 4 回目）: journal の上限の内の pending < latest は、遅れた provider の観測（2 つの読み取りは別々）。起動はしないが一時の
  // `signer_nonce_lagging`（以前は `signer_nonce_unexplained` を期待していた。名前のある期待の変更）。次の観測 (1, 1) で起動する。
  test("latest = 1・pending = 0（pending が latest より小さい）→ 起動しない（一時の `signer_nonce_lagging`）。遅れが直った (1, 1) で起動する", async () => {
    const { w } = scene({ receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    w.oracle.nonceAnswers.set("pending", "0x0");
    expect(await startError(w)).toBe("signer_nonce_lagging");
    expect(w.journal.records.length).toBe(2);
    w.oracle.nonceAnswers.delete("pending");
    await run(w);
    expect(rowsOf(w, "settled").length).toBe(1);
  });

  // Codex 9 (b): 欄があって形の違う数量（先頭の 0 など）は食い違い。欄が無い時だけ読めない。
  test.each([
    ["`gasUsed` が `0x00`", "gasUsed", "0x00", "recovery_inconsistent"],
    ["`effectiveGasPrice` が `0x01`", "effectiveGasPrice", "0x01", "recovery_inconsistent"],
    ["`gasUsed` が数", "gasUsed", 80_000, "recovery_inconsistent"],
    ["`gasUsed` が無い", "gasUsed", undefined, "recovery_unavailable"],
    ["`effectiveGasPrice` が null", "effectiveGasPrice", null, "recovery_unavailable"],
    // Codex 12: 取引の型は署名した型（EIP-1559 の `0x2`）。block の中の累計は、この取引の gas の量以上。
    ["`type` が `0x0`", "type", "0x0", "recovery_inconsistent"],
    ["`type` が `0x02`", "type", "0x02", "recovery_inconsistent"],
    ["`type` が無い", "type", undefined, "recovery_unavailable"],
    ["`cumulativeGasUsed` が `0x1`（gas の量 80,000 未満）", "cumulativeGasUsed", "0x1", "recovery_inconsistent"],
    ["`cumulativeGasUsed` が 79,999", "cumulativeGasUsed", `0x${(79_999).toString(16)}`, "recovery_inconsistent"],
    ["`cumulativeGasUsed` が `0x01`", "cumulativeGasUsed", "0x01", "recovery_inconsistent"],
    ["`cumulativeGasUsed` が無い", "cumulativeGasUsed", undefined, "recovery_unavailable"],
    ["`cumulativeGasUsed` が gas の量と同じ 80,000（対照）", "cumulativeGasUsed", `0x${(80_000).toString(16)}`, undefined],
  ])("成功の receipt の %s → 起動しない", async (_label, field, value, expected) => {
    const { w } = scene({ receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    const r = w.send.receipts.get(TX) as Record<string, unknown>;
    if (value === undefined) delete r[field];
    else r[field] = value;
    expect(await startError(w)).toBe(expected);
    expect(w.journal.records.length).toBe(expected === undefined ? 3 : 2);
  });

  // Codex 13: block の最初の取引（位置 0）の累計は、その取引の gas の量ちょうど（前に取引が無い）。
  test.each([
    ["累計 130,000（gas の量 80,000）", 130_000n, "recovery_inconsistent"],
    ["累計 80,001", 80_001n, "recovery_inconsistent"],
    ["累計 80,000 = gas の量（対照）", 80_000n, undefined],
  ] as Array<[string, bigint, string | undefined]>)("位置 0 の成功の receipt の %s", async (_label, cumulativeGasUsed, expected) => {
    const { w } = scene({ receipt: { transactionIndex: "0x0", cumulativeGasUsed }, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    expect(await startError(w)).toBe(expected);
    expect(rowsOf(w, "settled").length).toBe(expected === undefined ? 1 : 0);
  });

  // Codex 12: 正規の block の答えにある欄（取引の一覧・base fee・gas の量）は receipt と合うこと。無い欄は比べない（限界）。
  // 番号の読み取りと finalized の読み取り（どちらも頭）に同じ block を返す。
  const blockPatched = (patch: Record<string, unknown>, listInBlocks = true): World => {
    const { w } = scene({ receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    w.send.listInBlocks = listInBlocks;
    const head = w.chain.head();
    const json: Record<string, unknown> = { ...w.stub.node().blockJson(head), ...patch };
    for (const [k, v] of Object.entries(patch)) if (v === undefined) delete json[k];
    w.stub.override((call) => (call.method === "eth_getBlockByNumber" && [`0x${head.number.toString(16)}`, "finalized"].includes(String((call.params as unknown[])[0])) ? { result: json } : undefined));
    return w;
  };
  const OTHER_TX = `0x${"5b".repeat(32)}`;
  test.each([
    ["取引の一覧が空（receipt は位置 1）", { transactions: [] }, false, "recovery_inconsistent"],
    ["取引の一覧の位置 1 が別の取引", { transactions: [OTHER_TX, OTHER_TX] }, false, "recovery_inconsistent"],
    ["自分の取引が一覧の位置 0（receipt は位置 1）", { transactions: [TX, OTHER_TX] }, false, "recovery_inconsistent"],
    ["取引の一覧の位置 1 が自分の取引（対照）", { transactions: [OTHER_TX, TX] }, false, undefined],
    ["取引の一覧が無い（比べない: 限界。対照）", { transactions: undefined }, false, undefined],
    ["取引の一覧の形が違う", { transactions: [OTHER_TX, "0x12"] }, false, "recovery_inconsistent"],
    ["block の gas の量 1（receipt の累計 130,000 未満）", { gasUsed: "0x1" }, true, "recovery_inconsistent"],
    ["block の gas の量 129,999", { gasUsed: `0x${(129_999).toString(16)}` }, true, "recovery_inconsistent"],
    ["block の gas の量 = receipt の累計 130,000（対照）", { gasUsed: `0x${(130_000).toString(16)}` }, true, undefined],
    // 値段 5,000,000・優先分 1,000・上限 10,000,000: 実効の値段は min(上限, base fee + 優先分) と等しいこと。
    ["base fee 1（Codex の場面）", { baseFeePerGas: "0x1" }, true, "recovery_inconsistent"],
    ["base fee 4,999,001", { baseFeePerGas: `0x${(4_999_001).toString(16)}` }, true, "recovery_inconsistent"],
    ["base fee 10,000,000（上限で 10,000,000）", { baseFeePerGas: `0x${(10_000_000).toString(16)}` }, true, "recovery_inconsistent"],
    ["base fee の形が違う", { baseFeePerGas: "0x01" }, true, "recovery_inconsistent"],
    ["base fee 4,999,000（対照）", { baseFeePerGas: `0x${(4_999_000).toString(16)}` }, true, undefined],
  ] as Array<[string, Record<string, unknown>, boolean, string | undefined]>)("正規の block の %s", async (_label, patch, listInBlocks, expected) => {
    const w = blockPatched(patch, listInBlocks);
    expect(await startError(w)).toBe(expected);
    expect(rowsOf(w, "settled").length).toBe(expected === undefined ? 1 : 0);
  });
  // 値段が上限ちょうど（10,000,000）: base fee + 優先分 ≥ 上限なら合う。
  test.each([
    ["base fee 9,999,000（ちょうど）", 9_999_000n, undefined],
    ["base fee 12,000,000（上限より高い: 載らない）", 12_000_000n, "recovery_inconsistent"],
    ["base fee 9,998,999（上限に届かない）", 9_998_999n, "recovery_inconsistent"],
  ] as Array<[string, bigint, string | undefined]>)("値段が上限ちょうどの receipt、正規の block の %s", async (_label, base, expected) => {
    const { w } = scene({ receipt: { price: 10_000_000n }, chainNonce: 1n, balance: DEFAULT_BALANCE - 80_000n * 10_000_000n - 1_000_000n, used: true });
    const head = w.chain.head();
    const json = { ...w.stub.node().blockJson(head), baseFeePerGas: `0x${base.toString(16)}` };
    w.stub.override((call) => (call.method === "eth_getBlockByNumber" && [`0x${head.number.toString(16)}`, "finalized"].includes(String((call.params as unknown[])[0])) ? { result: json } : undefined));
    expect(await startError(w)).toBe(expected);
  });

  // Codex 8: 意図の token は印の token（鍵・receipt・出来事を揃えて別の token に替えても受けない）。
  test("意図の token を別の address に替える（鍵も揃える）→ 起動しない（`journal_mark_mismatch`）", async () => {
    const asset = `0x${"5e".repeat(20)}`;
    const nonce = nonceOf(1_001);
    const key = [NETWORK, asset, FROM.toLowerCase(), nonce].join("|");
    const { w } = scene({ rows: (s) => [markRow(s), sentIntent(1, 0, TX, { asset, key })], receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    expect(await startError(w)).toBe("journal_mark_mismatch");
    expect(w.journal.records.length).toBe(2);
  });

  // Codex 8: 意図の行の指紋も再生の前に確かめる。
  test.each([
    ["null", null],
    ["形が違う", "sha256:x"],
  ])("意図の行の指紋が %s → 起動しない（`journal_malformed`）", async (_label, fingerprint) => {
    const { w } = scene({ rows: (s) => [markRow(s), sentIntent(1, 0, TX, { fingerprint })], receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    expect(await startError(w)).toBe("journal_malformed");
    expect(w.journal.records.length).toBe(2);
  });

  // 証拠の食い違い（Codex 4: 1 つの読み方 `evidenceOf` と出来事の数の規則）→ 起動しない（`recovery_inconsistent`）、結果の行なし。
  // 以前は「結び付かない（保留）」だった 3 つ（別の authorization の nonce・成功で出来事 0・finalized の高さで正規でない block）も食い違い。
  test.each([
    ["成功の receipt の `AuthorizationUsed` が別の authorization の nonce", { authNonce: nonceOf(999) }, undefined],
    ["成功だが token の出来事が無い", { noTransfer: true }, undefined],
    ["finalized の高さで、receipt の block が正規の block と違う", { blockHash: `0x${"cd".repeat(32)}` }, undefined],
    ["`AuthorizationUsed` の log の取引の hash が別の取引", {}, (r: Record<string, unknown>) => void ((r["logs"] as Array<Record<string, unknown>>)[0]!["transactionHash"] = `0x${"7d".repeat(32)}`)],
    ["`logs` の欄が無い", {}, (r: Record<string, unknown>) => void delete r["logs"]],
    ["失敗の receipt に `logs` の欄が無い（出来事 0 とは読まない）", { status: "0x0" }, (r: Record<string, unknown>) => void delete r["logs"]],
    // Codex 5: token の log は topic に関わらず全て確かめる。失敗の receipt には token の log が 1 つも無いこと。
    [
      "失敗の receipt に、関係のない topic の token の log（取引と block の欄なし）",
      { status: "0x0" },
      (r: Record<string, unknown>) => void (r["logs"] = [{ address: MAINNET_USDC, topics: [`0x${"12".repeat(32)}`], data: "0x" }]),
    ],
    // Codex 6: log の番号は receipt の中で重ならない（同じ log を 2 つの出来事に数えない）。
    ["成功の receipt の `Transfer` と `AuthorizationUsed` が同じ `logIndex`", {}, (r: Record<string, unknown>) => {
      const logs = r["logs"] as Array<Record<string, unknown>>;
      logs[1]!["logIndex"] = logs[0]!["logIndex"];
    }],
    [
      "失敗の receipt に、形の整った関係のない topic の token の log（取引と block の欄あり）",
      { status: "0x0" },
      (r: Record<string, unknown>) => {
        const at = { blockNumber: r["blockNumber"], blockHash: r["blockHash"], transactionHash: r["transactionHash"], transactionIndex: r["transactionIndex"], logIndex: "0x0" };
        r["logs"] = [{ address: MAINNET_USDC, topics: [`0x${"12".repeat(32)}`], data: "0x", ...at }];
      },
    ],
    [
      "成功の receipt に、data が hex でない（別の contract の）log が 1 つ足される",
      {},
      (r: Record<string, unknown>) => {
        const at = { blockNumber: r["blockNumber"], blockHash: r["blockHash"], transactionHash: r["transactionHash"], transactionIndex: r["transactionIndex"], logIndex: "0x5" };
        (r["logs"] as unknown[]).push({ address: `0x${"77".repeat(20)}`, topics: [`0x${"12".repeat(32)}`], data: "garbage", ...at });
      },
    ],
    ["失敗の receipt に `AuthorizationUsed` が 2 つ", { status: "0x0" }, (r: Record<string, unknown>) => {
      const at = { blockNumber: r["blockNumber"], blockHash: r["blockHash"], transactionHash: r["transactionHash"], transactionIndex: r["transactionIndex"] };
      const used = { address: MAINNET_USDC, topics: [TOPIC_AUTHORIZATION_USED, topicOfAddress(FROM), nonceOf(1_001)], data: "0x", ...at, logIndex: "0x0" };
      r["logs"] = [used, { ...used, logIndex: "0x1" }];
    }],
    // Codex 7: 取引の宛先は token の contract、receipt と全ての log で block の中の取引の位置が同じ。
    ["成功の receipt の宛先（`to`）が署名者", {}, (r: Record<string, unknown>) => void (r["to"] = r["from"])],
    ["log の `transactionIndex` が 0x2、receipt は 0x1", {}, (r: Record<string, unknown>) => void ((r["logs"] as Array<Record<string, unknown>>)[0]!["transactionIndex"] = "0x2")],
    ["receipt に `transactionIndex` が無い", {}, (r: Record<string, unknown>) => void delete r["transactionIndex"]],
  ] as Array<[string, ReceiptPatch, ((r: Record<string, unknown>) => void) | undefined]>)("%s → 起動しない（`recovery_inconsistent`）、結果の行なし", async (_label, patch, edit) => {
    const { w } = scene({ receipt: patch, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    edit?.(w.send.receipts.get(TX) as Record<string, unknown>);
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(2);
  });

  test.each([
    ["L1 の欄が無い", { l1Fee: null }],
    // Codex 8 で変更: gas の量が gas の上限を超えるのは、あり得ない量として食い違い（上の試験）。
    // Codex 9 で変更: 値段が署名した上限を超えるのも食い違い（上の試験）。予約の超過は L1 の分で作る。
    ["実費が予約を超える（L1 の分が予約を超える）", { l1Fee: 10n ** 18n }],
  ] as Array<[string, ReceiptPatch]>)("%s → 未解決のまま（行 0、保留）", async (_label, patch) => {
    const { w } = scene({ receipt: patch, chainNonce: 1n, balance: DEFAULT_BALANCE - COST });
    const f = await run(w);
    expect(w.journal.records.length).toBe(2);
    expect(f.created.facilitator.heldNetworks()).toEqual([NETWORK]);
  });

  const settledRows = (s: Signer, block: { number: bigint; hash: string }): JournalRecord[] => [
    markRow(s),
    sentIntent(1, 0, TX),
    { type: "submitted", key: KEY, hash: TX, at: NOW_MS } as JournalRecord,
    {
      type: "settled",
      key: KEY,
      hash: TX,
      blockNumber: block.number.toString(),
      blockHash: block.hash,
      via: "receipt",
      gasUsedWei: COST.toString(),
      executionWei: (80_000n * 5_000_000n).toString(),
      l1FeeWei: "1000000",
      gasUsed: "80000",
      effectiveGasPriceWei: "5000000",
      at: NOW_MS,
    } as JournalRecord,
  ];

  test("記録した結果の receipt が同じ → 起動する（対照）", async () => {
    const s = signer();
    const probe = world({ s });
    const { w } = scene({ s, rows: (x) => settledRows(x, probe.chain.head()), receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST });
    expect(await startError(w)).toBeUndefined();
  });

  // Codex 10 #1: 起動で自分の receipt に結び直した記録の結果は、同じ支払いに 200（結び直した鍵だけ）。
  test("記録した `settled` を起動で結び直した → 同じ支払いは 200（その取引）", async () => {
    const s = signer();
    const probe = world({ s });
    const rows = settledRows(s, probe.chain.head()).map((r) => (r.type === "submit_intent" ? ({ ...r, ...PAID_FP } as JournalRecord) : r));
    const { w } = scene({ s, rows: () => rows, receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    const f = await run(w);
    expect(await f.settle(paid())).toEqual({ status: 200, body: { success: true, transaction: TX, network: NETWORK, payer: expect.any(String) } });
  });

  // P-T11: 記録した receipt が今は見えない（次の観測で戻り得る）は `receipt_missing`。見えて記録と違うは `receipt_changed`（起動しないことは同じ）。
  test.each([
    ["receipt が消えた（載り直し）", "none" as const, "receipt_missing"],
    ["別の block に載り直した", { blockNumber: 30_000_000n - 1n }, "receipt_changed"],
    ["実費が変わった", { gasUsed: 81_000n }, "receipt_changed"],
    ["結果が変わった", { status: "0x0" as const }, "receipt_changed"],
  ])("記録した結果が変わった（%s）→ 起動しない（%s）", async (_label, receipt, reason) => {
    const s = signer();
    const probe = world({ s });
    const { w } = scene({ s, rows: (x) => settledRows(x, probe.chain.head()), receipt, chainNonce: 1n, balance: DEFAULT_BALANCE - COST });
    expect(await startError(w)).toBe(reason);
  });

  // P-T11（R-j 4 回目）: 記録した receipt の費用の証拠が欠けた・読めない形（次の観測で揃い得る）は一時の `receipt_incomplete`。
  // 読めて違う値（上の「実費が変わった」・L1 の分が予約を超える）は `receipt_changed` のまま。
  test.each([
    ["L1 の欄が無い", (r: Record<string, unknown>) => void delete r["l1Fee"], "receipt_incomplete"],
    ["L1 の欄が数でない", (r: Record<string, unknown>) => void (r["l1Fee"] = "abc"), "receipt_incomplete"],
    ["`gasUsed` の形が違う（`0x00`）", (r: Record<string, unknown>) => void (r["gasUsed"] = "0x00"), "receipt_incomplete"],
    ["L1 の分が予約を超える（読めて違う）", (r: Record<string, unknown>) => void (r["l1Fee"] = `0x${(10n ** 18n).toString(16)}`), "receipt_changed"],
  ] as Array<[string, (r: Record<string, unknown>) => void, string]>)("記録した receipt: %s → 起動しない（%s）", async (_label, edit, reason) => {
    const s = signer();
    const probe = world({ s });
    const { w } = scene({ s, rows: (x) => settledRows(x, probe.chain.head()), receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST });
    edit(w.send.receipts.get(TX) as Record<string, unknown>);
    expect(await startError(w)).toBe(reason);
    expect(w.journal.records.length).toBe(4);
  });

  test("記録した成功の receipt の `AuthorizationUsed` が別の authorization の nonce（支払いの log は同じ）→ 起動しない（`receipt_changed`）", async () => {
    const s = signer();
    const probe = world({ s });
    const { w } = scene({ s, rows: (x) => settledRows(x, probe.chain.head()), receipt: { authNonce: nonceOf(999) }, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    expect(await startError(w)).toBe("receipt_changed");
  });

  test("記録した成功の receipt の `AuthorizationUsed` の log の block の hash だけが違う → 起動しない（`receipt_changed`）", async () => {
    const s = signer();
    const probe = world({ s });
    const { w } = scene({ s, rows: (x) => settledRows(x, probe.chain.head()), receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    (w.send.receipts.get(TX) as { logs: Array<Record<string, unknown>> }).logs[0]!["blockHash"] = `0x${"ab".repeat(32)}`;
    expect(await startError(w)).toBe("receipt_changed");
  });

  test("記録した成功の receipt から支払いの log が消えた（hash・block・費用は同じ）→ 起動しない（`receipt_changed`）", async () => {
    const s = signer();
    const probe = world({ s });
    const { w } = scene({ s, rows: (x) => settledRows(x, probe.chain.head()), receipt: { noTransfer: true }, chainNonce: 1n, balance: DEFAULT_BALANCE - COST });
    expect(await startError(w)).toBe("receipt_changed");
  });

  test("receipt は記録と同じだが、その block が正規の列に無い（古い答え）→ 起動しない（`receipt_changed`）", async () => {
    const s = signer();
    const stale = { number: 30_000_000n, hash: `0x${"ce".repeat(32)}` };
    const { w } = scene({ s, rows: (x) => settledRows(x, stale), receipt: { blockHash: stale.hash }, chainNonce: 1n, balance: DEFAULT_BALANCE - COST });
    expect(await startError(w)).toBe("receipt_changed");
  });
});

describe("買い手の側は自分の結果と別に、起動のたびに決め直す（行は増やさない）", () => {
  const OTHER = `0x${"7c".repeat(32)}` as Hex;
  /** 別の取引が、この authorization を finalized の block で実行した（reader の log と receipt、合成の chain の receipt）。 */
  // 別の取引は、自分の取引（位置 0x1）と同じ block の別の位置（0x2）にある（Codex 8: 1 つの位置に 1 つの取引）。
  const otherExecuted = (w: World, transactionIndex = "0x2"): void => {
    const head = w.chain.head();
    const raw = receiptOf(OTHER, "0x8888888888888888888888888888888888888888", w.chain, { hash: OTHER, authNonce: nonceOf(1_001), transactionIndex });
    w.send.receipts.set(OTHER, raw);
    w.r.usedLogs = [{ transactionHash: OTHER, blockNumber: head.number }];
    w.r.readerReceipts.set(OTHER, { status: "success", blockNumber: head.number, gasUsed: 80_000n, effectiveGasPrice: 5_000_000n, logs: raw["logs"] as LogView[] } as ReceiptView);
  };
  const revertedRows = (s: Signer, block: { number: bigint; hash: string }): JournalRecord[] => [
    markRow(s),
    sentIntent(1, 0, TX, PAID_FP),
    {
      type: "reverted",
      key: KEY,
      hash: TX,
      blockNumber: block.number.toString(),
      blockHash: block.hash,
      via: "receipt",
      gasUsedWei: COST.toString(),
      executionWei: (80_000n * 5_000_000n).toString(),
      l1FeeWei: "1000000",
      gasUsed: "80000",
      effectiveGasPriceWei: "5000000",
      at: NOW_MS,
    } as JournalRecord,
  ];
  const rechecks = (w: World) => w.events.filter((e) => e["event"] === "buyer_recheck");
  const ownReverted = () => scene({ receipt: { status: "0x0" }, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
  /** 別の取引の証拠（receipt・見つける log）を読んだか（Codex 9 の後の決定: 読まない）。 */
  const readOther = (w: World): boolean => w.stub.calls.some((c) => c.method === "eth_getTransactionReceipt" && String((c.params as unknown[])[0]).toLowerCase() === OTHER);
  const otherRaw = (w: World) => w.send.receipts.get(OTHER) as { logs: Array<Record<string, unknown>> } & Record<string, unknown>;

  // Codex 9 の後の決定（範囲を狭める）: 自分でない取引の実行は mainnet で決して final と読まない。証拠は確かめず（読まず）、
  // 買い手の側は `used_elsewhere_unverified`（`buyerFinal` なし）と報告する。以前の「別の取引の証拠の食い違い → 起動しない」
  // 「finalized の別の取引 → 買い手の側は決まる」の試験はこの道と一緒に無くした。
  test("自分の取引は失敗、別の取引が証拠つきで実行した → 自分の `reverted` を書き、買い手の側は `used_elsewhere_unverified`（final なし）、別の取引は読まない", async () => {
    const { w } = ownReverted();
    otherExecuted(w);
    await run(w);
    expect(rowsOf(w, "reverted").length).toBe(1);
    const recovered = w.events.find((e) => e["event"] === "recovered")!;
    expect(recovered).toMatchObject({ key: KEY, own: "reverted", buyer: "used_elsewhere_unverified" });
    expect(recovered).not.toHaveProperty("buyerFinal");
    expect(recovered).not.toHaveProperty("buyerTx");
    expect(readOther(w)).toBe(false);
  });

  test.each([
    ["生の receipt に取引の hash が無い", (w: World) => void delete otherRaw(w)["transactionHash"]],
    ["見つける log の答えが `{}`", (w: World) => void (w.r.usedLogs = {} as never)],
    ["生の receipt が無い", (w: World) => void w.send.receipts.delete(OTHER)],
    ["同じ block の同じ位置（自分の失敗の取引と同じ）", (w: World) => void (otherRaw(w)["transactionIndex"] = "0x1")],
  ] as Array<[string, (w: World) => void]>)("別の取引の証拠が %s でも、読まないので起動は通る（`reverted`、買い手の側は未確認）", async (_label, edit) => {
    const { w } = ownReverted();
    otherExecuted(w);
    edit(w);
    await run(w);
    expect(rowsOf(w, "reverted").length).toBe(1);
    expect(w.events.find((e) => e["event"] === "recovered")).toMatchObject({ buyer: "used_elsewhere_unverified" });
  });

  test.each([
    ["答えが無い", null, "recovery_unavailable"],
    ["答えの形が違う（番号が無い）", {}, "recovery_inconsistent"],
  ])("自分の成功の receipt: finalized の block の%s → 起動しない、結果の行なし", async (_label, answer, expected) => {
    const { w } = scene({ receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    w.stub.override((call) => (call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "finalized" ? { result: answer } : undefined));
    expect(await startError(w)).toBe(expected);
    expect(w.journal.records.length).toBe(2);
  });

  // Codex 6: block の答えは全体を確かめてから使う。finalized の block と番号で引いた block は、receipt の高さで同じ hash であること。
  test("自分の成功の receipt: finalized の block が receipt と同じ高さで別の hash（番号で引いた block は receipt の hash）→ 起動しない（`recovery_inconsistent`）", async () => {
    const { w } = scene({ receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    const head = w.chain.head();
    w.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "finalized" ? { result: { ...w.stub.node().blockJson(head), hash: `0x${"cf".repeat(32)}` } } : undefined,
    );
    expect(await startError(w)).toBe("recovery_inconsistent");
    expect(w.journal.records.length).toBe(2);
  });

  // Codex 6: nonce の成分は 1 つずつ確かめる（形が違う → 食い違い）。Codex 8: 答えの object があって成分が欠ける（null）のも食い違い。
  test.each([
    ["`pending` が無い（null）", null, "recovery_inconsistent"],
    ["`pending` の形が違う", "0xzz", "recovery_inconsistent"],
  ])("署名者の nonce の答えの %s → 起動しない", async (_label, answer, expected) => {
    // 読み方そのもの（Codex 8）: 答えが無い・null だけが読めない。object があって成分が欠けるのは食い違い。
    expect(signerNonceAnswerOf({ latest: "0x0" })).toMatchObject({ kind: "inconsistent" });
    expect(signerNonceAnswerOf(null)).toEqual({ kind: "unavailable" });
    const { w } = scene({ receipt: {}, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    w.oracle.nonceAnswers.set("pending", answer);
    expect(await startError(w)).toBe(expected);
  });

  test("自分の receipt が無い、別の取引が実行した → 自分の予約は保留のまま（行なし）、買い手の側は `used_elsewhere_unverified`（final なし）", async () => {
    const { w } = scene({ receipt: "none", used: true });
    otherExecuted(w);
    const f = await run(w);
    expect(f.created.facilitator.heldNetworks()).toEqual([NETWORK]);
    expect(f.created.facilitator.gasSpent(NETWORK)).toBe(RESERVED);
    const status = w.events.filter((e) => e["event"] === "buyer_status");
    expect(status).toEqual([expect.objectContaining({ key: KEY, buyer: "used_elsewhere_unverified" })]);
    expect(status[0]).not.toHaveProperty("buyerFinal");
    expect(readOther(w)).toBe(false);
    expect(w.journal.records.length).toBe(2);
  });

  test("自分の結果の行（`reverted`）の後も、買い手の側は起動のたびに読み直して報告する（別の取引が実行しても未確認のまま）。行は増えない", async () => {
    const s = signer();
    const probe = world({ s });
    const { w } = scene({ s, rows: (x) => revertedRows(x, probe.chain.head()), receipt: { status: "0x0" }, chainNonce: 1n, balance: DEFAULT_BALANCE - COST, used: true });
    const first = await run(w);
    expect(rechecks(w)).toEqual([expect.objectContaining({ key: KEY, buyer: "used_elsewhere_unverified" })]);
    await first.created.close();
    otherExecuted(w);
    const second = await run(w);
    expect(rechecks(w).at(-1)).toMatchObject({ key: KEY, buyer: "used_elsewhere_unverified" });
    expect(rechecks(w).at(-1)).not.toHaveProperty("buyerFinal");
    await second.created.close();
    expect(w.journal.records.length).toBe(3);
  });
});

describe("再生の重さは行の数にほぼ比例する（次の nonce を前の行の全てから求め直さない）", () => {
  /** 意図と中止の対を `pairs` 組（どの意図も nonce 0）。 */
  const journalOf = (s: Signer, pairs: number): JournalRecord[] => {
    const rows: JournalRecord[] = [markRow(s)];
    for (let i = 0; i < pairs; i += 1) {
      const intent = sentIntent(2_000 + i, 0, `0x${(i + 1).toString(16).padStart(64, "0")}`);
      rows.push(intent, { type: "aborted_before_send", key: (intent as { key: string }).key, reason: "readiness_changed", at: NOW_MS } as JournalRecord);
    }
    return rows;
  };
  const fastest = (rows: readonly JournalRecord[]): number => {
    let best = Number.POSITIVE_INFINITY;
    for (let i = 0; i < 3; i += 1) {
      const t0 = performance.now();
      checkMainnetGasJournal(rows, NETWORK);
      best = Math.min(best, performance.now() - t0);
    }
    return best;
  };

  test("4 倍の行で 10 倍未満（2 乗なら約 16 倍）", () => {
    const s = signer();
    const small = journalOf(s, 2_000);
    const large = journalOf(s, 8_000);
    fastest(small);
    expect(fastest(large) / fastest(small)).toBeLessThan(10);
  });
});

describe("送る口の行の形（再生で確かめる）", () => {
  test.each([
    ["最初の取引の nonce が 0 でない", (s: Signer) => [markRow(s), sentIntent(1, 1, TX)], "journal_transition_invalid"],
    ["`submitted` の hash が意図の hash と違う", (s: Signer) => [markRow(s), sentIntent(1, 0, TX), { type: "submitted", key: KEY, hash: `0x${"7d".repeat(32)}`, at: NOW_MS } as JournalRecord], "journal_transition_invalid"],
    ["印のある journal の意図に取引の hash が無い", (s: Signer) => [markRow(s), sentIntent(1, 0, TX, { txHash: undefined })], "journal_cost_unverifiable"],
    [
      "印のある journal の意図に送る口の欄が 1 つも無い",
      (s: Signer) => [markRow(s), sentIntent(1, 0, TX, { txNonce: undefined, txHash: undefined, gasLimit: undefined, maxFeePerGas: undefined, maxPriorityFeePerGas: undefined, intrinsicGas: undefined })],
      "journal_cost_unverifiable",
    ],
    // Codex 11: 署名した calldata の intrinsic gas（10 進）。印のある journal・送る口の意図では必須、21,000 以上・gas の上限以下、
    // その authorization の calldata で取り得る範囲（r・s が全て 0 のバイト〜全て 0 でないバイト）の内。
    ["印のある journal の意図に intrinsic gas が無い", (s: Signer) => [markRow(s), sentIntent(1, 0, TX, { intrinsicGas: undefined })], "journal_cost_unverifiable"],
    ["intrinsic gas が 16 進", (s: Signer) => [markRow(s), sentIntent(1, 0, TX, { intrinsicGas: "0x5c08" })], "journal_cost_unverifiable"],
    ["intrinsic gas の頭に 0", (s: Signer) => [markRow(s), sentIntent(1, 0, TX, { intrinsicGas: "023560" })], "journal_cost_unverifiable"],
    ["intrinsic gas が 20,999", (s: Signer) => [markRow(s), sentIntent(1, 0, TX, { intrinsicGas: "20999" })], "journal_cost_unverifiable"],
    ["intrinsic gas が 21,000（その calldata の下限未満）", (s: Signer) => [markRow(s), sentIntent(1, 0, TX, { intrinsicGas: "21000" })], "journal_cost_unverifiable"],
    ["intrinsic gas がその calldata の上限を超える", (s: Signer) => [markRow(s), sentIntent(1, 0, TX, { intrinsicGas: "30000" })], "journal_cost_unverifiable"],
    // Codex 12: 取り得る値は 上限 − 12·k（k = 0 のバイトになった署名のバイトの数。r・s の 64 と v の下の 1 バイト: 0 ≤ k ≤ 65）だけ。
    ["intrinsic gas が 23,571（上限 23,572 − 1。12 の倍数で下がらない）", (s: Signer) => [markRow(s), sentIntent(1, 0, TX, { intrinsicGas: "23571" })], "journal_cost_unverifiable"],
    ["intrinsic gas が 22,780（上限 − 12·66。署名のバイトは 65）", (s: Signer) => [markRow(s), sentIntent(1, 0, TX, { intrinsicGas: "22780" })], "journal_cost_unverifiable"],
    ["intrinsic gas が gas の上限を超える", (s: Signer) => [markRow(s), sentIntent(1, 0, TX, { gasLimit: "23000", executionReservedWei: "230000000000", gasReservedWei: (230_000_000_000n + 3_247_321_973n).toString() })], "journal_cost_unverifiable"],
    ["結果の行に block の hash が無い", (s: Signer) => [markRow(s), sentIntent(1, 0, TX), { type: "reverted", key: KEY, hash: TX, blockNumber: "1", via: "receipt", gasUsedWei: COST.toString(), executionWei: (80_000n * 5_000_000n).toString(), l1FeeWei: "1000000", gasUsed: "80000", effectiveGasPriceWei: "5000000", at: NOW_MS } as JournalRecord], "journal_cost_unverifiable"],
    ["印の欄が揃っていない", (s: Signer) => [markRow(s, DEFAULT_BALANCE, { asset: undefined })], "journal_malformed"],
    // 送っていない意図を名指しした保留の行（範囲にその鍵の予約を入れない）は受けて、以後ずっと断る。
    ["送っていない鍵を名指しした保留の行", (s: Signer) => [markRow(s), sentIntent(1, 0, TX), unsentHold(s)], "gas_balance_unexplained"],
    ["その鍵に後から送った証拠の行（`submitted`）", (s: Signer) => [markRow(s), sentIntent(1, 0, TX), unsentHold(s), { type: "submitted", key: KEY, hash: TX, at: NOW_MS } as JournalRecord], "journal_transition_invalid"],
  ])("%s → 起動しない", async (_label, rows, message) => {
    const s = signer();
    const records = JSON.parse(JSON.stringify(rows(s))) as JournalRecord[];
    const w = world({ records, copy: copyOf(records), s });
    expect(await startError(w)).toBe(message);
  });

  test("印のある journal を、控えを持たない入口では使わない（`journal_copy_missing`）", async () => {
    const { w } = scene({ receipt: "none" });
    expect(
      await run(w, { withCopy: false }).then(
        () => undefined,
        (e: unknown) => (e as Error).message,
      ),
    ).toBe("journal_copy_missing");
  });
});

/* ═════════════════════════ 4. 印と控えの照合 */

describe("印と控え: journal の切り詰め・巻き戻し・別の配置を起動の時に断る", () => {
  test("行の境目で切り詰めた journal（控えより短い）→ `journal_copy_mismatch`", async () => {
    const s = signer();
    const full = [markRow(s), sentIntent(1, 0, TX), { type: "submitted", key: KEY, hash: TX, at: NOW_MS } as JournalRecord];
    const w = world({ records: full.slice(0, 2), copy: copyOf(full), s });
    expect(await startError(w)).toBe("journal_copy_mismatch");
  });

  test("同じ長さで中身を巻き戻した journal（digest が違う）→ `journal_copy_mismatch`", async () => {
    const s = signer();
    const original = [markRow(s), sentIntent(1, 0, TX)];
    const rolled = [markRow(s), sentIntent(1, 0, `0x${"7c".repeat(32)}`)];
    const w = world({ records: rolled, copy: copyOf(original), s });
    expect(await startError(w)).toBe("journal_copy_mismatch");
  });

  test("別の配置の控え → `journal_copy_mismatch`", async () => {
    const s = signer();
    const rows = [markRow(s)];
    const w = world({ records: rows, copy: copyOf(rows, OTHER_DEPLOYMENT_ID), s });
    expect(await startError(w)).toBe("journal_copy_mismatch");
  });

  test("行のある journal に控えが無い → `journal_copy_missing`", async () => {
    const { w } = scene({ copySeq: "none" });
    expect(await startError(w)).toBe("journal_copy_missing");
  });

  test.each([
    ["deployment id", { deploymentId: OTHER_DEPLOYMENT_ID }],
    ["token", { asset: "0x0000000000000000000000000000000000000001" }],
    ["方針", { policy: `sha256:${"0".repeat(64)}` }],
    ["印が無い（P-T9b の形の最初の行）", { deploymentId: undefined, asset: undefined, policy: undefined }],
  ])("印の %s が違う → `journal_mark_mismatch`", async (_label, patch) => {
    const s = signer();
    const rows = [JSON.parse(JSON.stringify(markRow(s, DEFAULT_BALANCE, patch))) as JournalRecord];
    const w = world({ records: rows, copy: copyOf(rows), s });
    expect(await startError(w)).toBe("journal_mark_mismatch");
  });
});

/* ═════════════════════════ 5. 運用者の解決の道具 */

describe("運用者の解決（停止中の道具）: 理由と実費を記録し、行 → 控えの順。鍵は二度と送らない", () => {
  const out = () => {
    const lines: string[] = [];
    return { lines, out: { stdout: (l: string) => void lines.push(l), stderr: (l: string) => void lines.push(l) } };
  };
  const depsOf = (w: World, o: { lock?: () => { release(): void } } = {}) => ({
    constants: TEST_MAINNET_SHAPE_CONSTANTS,
    env: mainnetEnv(w.s),
    journal: w.journal,
    copy: w.copy,
    deploymentId: DEPLOYMENT_ID,
    lock: o.lock ?? (() => ({ release() {} })),
    clock: { now: () => NOW_MS },
    out: out().out,
  });

  test("未解決の鍵を解く: `resolved_by_operator`（理由・実費）→ 控え。次の起動でその支払いは 500 `resolved_by_operator`、累計は予約以上、送信 0", async () => {
    const { w } = scene({ rows: (s) => [markRow(s), sentIntent(1, 0, TX, PAID_FP)], receipt: {}, chainNonce: 1n, finalized: false, balance: DEFAULT_BALANCE - COST });
    expect(await runMainnetResolveForTest(["--key", KEY, "--gas-used-wei", COST.toString(), "--reason", "operator read the receipt"], depsOf(w))).toBe(0);
    expect(w.order.slice(-2)).toEqual(["row:resolved_by_operator", "copy:2"]);
    expect(w.journal.records[2]).toMatchObject({ type: "resolved_by_operator", key: KEY, reason: "operator read the receipt", gasUsedWei: COST.toString() });
    expect(w.copy.value).toEqual(copyOf(w.journal.records));
    const f = await run(w);
    expect(f.created.facilitator.heldNetworks()).toEqual([]);
    expect(f.created.facilitator.gasSpent(NETWORK)).toBe(RESERVED);
    expect(await f.settle(paid())).toEqual(failed(500, "resolved_by_operator"));
    expect(broadcastsOf(w)).toBe(0);
  });

  test("送っていない（chain の nonce が進んでいない）鍵を解いた後は、その nonce を使い直さない: 次の起動は断る（新しい署名者と journal が要る）", async () => {
    const { w } = scene({ receipt: "none", chainNonce: 0n });
    expect(await runMainnetResolveForTest(["--key", KEY, "--gas-used-wei", "0", "--reason", "never broadcast"], depsOf(w))).toBe(0);
    expect(await startError(w)).toBe("signer_nonce_unexplained");
    expect(broadcastsOf(w)).toBe(0);
  });

  test("断る: lock が取れない・引数が無い・鍵が無い・解けた鍵・控えが合わない（行 0）", async () => {
    const { w } = scene({ receipt: "none" });
    const args = ["--key", KEY, "--gas-used-wei", "0", "--reason", "x"];
    expect(
      await runMainnetResolveForTest(
        args,
        depsOf(w, {
          lock: () => {
            throw new Error("locked");
          },
        }),
      ),
    ).toBe(1);
    expect(await runMainnetResolveForTest(["--key", KEY, "--reason", "x"], depsOf(w))).toBe(1);
    expect(await runMainnetResolveForTest(["--key", KEY, "--gas-used-wei", "0"], depsOf(w))).toBe(1);
    expect(await runMainnetResolveForTest(["--key", keyOf(nonceOf(77)), "--gas-used-wei", "0", "--reason", "x"], depsOf(w))).toBe(1);
    // 別の署名者の環境（journal の印の署名者と違う）。
    expect(await runMainnetResolveForTest(args, { ...depsOf(w), env: mainnetEnv(signer()) })).toBe(1);
    expect(w.journal.records.length).toBe(2);
    w.copy.value = { ...copyOf(w.journal.records), digest: "0".repeat(64) };
    expect(await runMainnetResolveForTest(args, depsOf(w))).toBe(1);
    expect(w.journal.records.length).toBe(2);
    w.copy.value = copyOf(w.journal.records);
    expect(await runMainnetResolveForTest(args, depsOf(w))).toBe(0);
    expect(await runMainnetResolveForTest(args, depsOf(w))).toBe(1);
    expect(w.journal.records.length).toBe(3);
  });
});
