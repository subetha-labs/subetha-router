/**
 * 自前の facilitator の mainnet の形の送信（タスク P-T9c。`docs/mainnet-public-i1-design.md` §5.2「送信」「送る前の順序」「journal」）。
 *
 * - 送る口: nonce を決めて手元で署名し、hash を手元で求め、意図の行（nonce と hash）を同期 → 控えを同期 → その場で準備を読み直し →
 *   同期の最後の検査 → 1 回だけ送る。生の取引は記録しない。再送・置き換えをしない（transport の再試行もしない）。
 * - 送った数は transport より下（合成の chain に届いた `eth_sendRawTransaction`）で数える。
 * - 鍵はその場で作る試験用の鍵だけ。chain は合成（`tests/fixtures/mainnet-send.ts`）。
 */
import { parseTransaction } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { describe, expect, test } from "vitest";

import { createEvmFacilitator, mainnetPolicyDigestOf, type ChainIo, type FacilitatorResponse, type Hex, type JournalRecord, type MainnetFeeForm, type MainnetGasReads, type MainnetUnsignedTx, signedTxCheckOf, journalFileOf, createFileJournal, type JournalFs, type LogView, type ReceiptView } from "../../tools/evm-facilitator.js";
import { createMainnetFacilitatorForTest, runMainnetRaiseCapForTest } from "../../tools/evm-facilitator-mainnet.js";
import { MAINNET_USDC, TEST_MAINNET_SHAPE_CONSTANTS } from "../fixtures/mainnet-shape-config.js";
import {
  body,
  broadcastsOf,
  BUNDLE_PORT,
  CAP,
  copyOf,
  DEFAULT_BALANCE,
  DEPLOYMENT_ID,
  entryOptionsOf,
  fastTimer,
  FROM,
  keyOf,
  mainnetEnv,
  markRow,
  NETWORK,
  nonceOf,
  NOW_MS,
  NOW_S,
  OP_TOKEN,
  orderedCopy,
  orderedJournal,
  READY_TOKEN,
  reads,
  intrinsicGasOfData,
  receiptOf,
  type ReceiptPatch,
  request,
  ROUTER_PAYTO,
  rowsOf,
  run,
  scaledTimer,
  sentIntent,
  signer,
  txHashOf,
  world,
  type World,
} from "../fixtures/mainnet-send.js";
import { SELECTORS } from "../fixtures/mainnet-gas-oracle.js";

/** 既定の receipt の実費（gas 80,000 × 5,000,000 wei + L1 1,000,000 wei）。 */
const COST = 80_000n * 5_000_000n + 1_000_000n;

const success = (hash: string): FacilitatorResponse => ({ status: 200, body: { success: true, transaction: hash, network: NETWORK, payer: FROM } });
const failed = (status: number, reason: string): FacilitatorResponse => ({ status, body: { success: false, errorReason: reason, network: NETWORK } });
const intentOf = (w: World): Record<string, unknown> => rowsOf(w, "submit_intent")[0] as unknown as Record<string, unknown>;
const causesOf = (w: World): unknown[] => w.events.filter((e) => e["event"] === "send_refused").map((e) => e["cause"]);
/** 行・控え・送信の順（読み取りを除く）。 */
const writesOf = (w: World): string[] => w.order.filter((e) => e.startsWith("row:") || e.startsWith("copy:") || e === "broadcast");

/* ═════════════════════════ 1. 送る順と、送る取引 */

describe("送る順: 意図の行（nonce と hash）→ 控え → その場の読み直し → 1 回の送信 → 結果の行", () => {
  test("全て通る時: 1 回だけ送り、receipt の後に 200（hash は手元で求めた値）。行と控えは 1 行ずつ交互", async () => {
    const w = world();
    const f = await run(w);
    const reply = await f.settle(body());
    expect(broadcastsOf(w)).toBe(1);
    const raw = w.send.raws[0]!;
    expect(reply).toEqual(success(txHashOf(raw)));
    expect(writesOf(w)).toEqual(["row:gas_cap_init", "copy:0", "row:submit_intent", "copy:1", "broadcast", "row:submitted", "copy:2", "row:settled", "copy:3"]);
    // 控えの後、送る前に、準備をその場で読み直す（残高と手数料）。
    const afterCopy = w.order.slice(w.order.indexOf("copy:1"), w.order.indexOf("broadcast"));
    expect(afterCopy).toContain("read:balance");
    expect(afterCopy).toContain("read:feesPerGas");
  });

  test("署名した取引: 明示の nonce（journal から）・宛先は USDC・値 0・予約の gas と値段・Base の chain id。大きさは 400〜460 バイト", async () => {
    const w = world();
    const f = await run(w);
    await f.settle(body());
    expect(w.send.raws.length).toBe(1);
    const raw = w.send.raws[0]!;
    const tx = parseTransaction(raw as Hex);
    const intent = intentOf(w);
    expect(tx.type).toBe("eip1559");
    expect(tx.chainId).toBe(8453);
    expect(tx.nonce).toBe(0);
    expect(tx.to?.toLowerCase()).toBe(MAINNET_USDC.toLowerCase());
    expect(tx.value ?? 0n).toBe(0n);
    expect(tx.gas?.toString()).toBe(intent["gasLimit"]);
    expect(tx.maxFeePerGas?.toString()).toBe(intent["maxFeePerGas"]);
    expect(tx.maxPriorityFeePerGas?.toString()).toBe(intent["maxPriorityFeePerGas"]);
    const size = (raw.length - 2) / 2;
    expect(size).toBeGreaterThanOrEqual(400);
    expect(size).toBeLessThanOrEqual(460);
  });

  test("意図の行は nonce と hash と予約の成分を持ち、生の取引は持たない（どの行にも、控えにも、log にも生の取引が無い）", async () => {
    const w = world();
    const f = await run(w);
    await f.settle(body());
    expect(rowsOf(w, "submit_intent").length).toBe(1);
    const raw = w.send.raws[0]!;
    const intent = intentOf(w);
    expect(intent["txNonce"]).toBe("0");
    expect(intent["txHash"]).toBe(txHashOf(raw));
    expect(BigInt(intent["executionReservedWei"] as string)).toBe(BigInt(intent["gasLimit"] as string) * BigInt(intent["maxFeePerGas"] as string));
    const everything = JSON.stringify([w.journal.records, w.copy.writes, w.events]);
    expect(everything).not.toContain(raw.slice(2, 200));
    expect(everything).not.toContain(w.s.key.slice(2));
    // 結果の行は記録した hash・block の hash・成分つきの実費を持つ。
    const settled = rowsOf(w, "settled")[0] as unknown as Record<string, unknown>;
    expect(settled).toMatchObject({ hash: txHashOf(raw), blockNumber: w.chain.head().number.toString(), blockHash: w.chain.head().hash, gasUsedWei: COST.toString(), executionWei: (80_000n * 5_000_000n).toString(), l1FeeWei: "1000000" });
  });

  test("2 件目は次の nonce（1）で送り、同じ支払いの 2 度目の settle は journal から答えて送らない", async () => {
    const w = world();
    const f = await run(w);
    w.r.balance = DEFAULT_BALANCE;
    // 1 件目は頭の 1 つ前の block、2 件目は頭の block（Codex 12: block の取引の一覧は、一度見た後に増えない。同じ block に 2 件目を
    // 足すと、1 件目の時に見た一覧と食い違う）。
    w.send.autoReceipt = (raw) => receiptOf(raw, w.s.address, w.chain, { blockNumber: w.chain.head().number - 1n });
    await f.settle(body({ nonce: nonceOf(1) }));
    w.r.balance = DEFAULT_BALANCE - COST;
    // 合成の chain の nonce は自分では進まない（送った 1 件が載った後の値にする）。
    w.oracle.accountNonce = 1n;
    w.send.autoReceipt = (raw) => receiptOf(raw, w.s.address, w.chain);
    const second = await f.settle(body({ nonce: nonceOf(2) }));
    expect(second.status).toBe(200);
    expect(w.send.raws.map((raw) => parseTransaction(raw as Hex).nonce)).toEqual([0, 1]);
    // 合成の receipt の `AuthorizationUsed` の nonce は、送った取引の calldata の nonce（2 件目は nonceOf(2)）。
    const used = (w.send.receipts.get(txHashOf(w.send.raws[1]!)) as { logs: Array<{ topics: string[] }> }).logs[0]!.topics[2];
    expect(used).toBe(nonceOf(2));
    const again = await f.settle(body({ nonce: nonceOf(1) }));
    expect(again.status).toBe(200);
    expect(broadcastsOf(w)).toBe(2);
  });

  // Codex 10 #2: 送った process の結び付けは、前の要求で結び付けた自分の取引の位置・log・nonce の順も比べる（要求ごとに忘れない）。
  test.each([
    ["同じ block の同じ位置・同じ log の番号", { transactionIndex: "0x1", firstLogIndex: 0 }],
    ["同じ block の別の位置で、log の番号が重なる", { transactionIndex: "0x2", firstLogIndex: 1 }],
    ["同じ block の前の位置（nonce 1 が nonce 0 より前）", { transactionIndex: "0x0", firstLogIndex: 0 }],
  ] as Array<[string, ReceiptPatch]>)("2 件目の receipt が 1 件目と %s → 500 `submission_unresolved`、結果の行は 1 件目だけ", async (_label, patch) => {
    const w = world();
    const f = await run(w);
    expect((await f.settle(body({ nonce: nonceOf(1) }))).status).toBe(200);
    w.r.balance = DEFAULT_BALANCE - COST;
    w.oracle.accountNonce = 1n;
    w.send.autoReceipt = (raw) => receiptOf(raw, w.s.address, w.chain, patch);
    expect(await f.settle(body({ nonce: nonceOf(2) }))).toEqual(failed(500, "submission_unresolved"));
    expect(rowsOf(w, "settled").length).toBe(1);
    expect(broadcastsOf(w)).toBe(2);
  });

  // Codex 12: 送った process でも、正規の block の取引の一覧（あれば）の receipt の位置が自分の取引、base fee（あれば）と値段が合う。
  test.each([
    ["取引の一覧が空", { transactions: [] }, false, 500],
    ["base fee 1（値段 5,000,000 は base fee + 優先分 1,000 でない）", { baseFeePerGas: "0x1" }, true, 500],
    ["block の gas の量 1（receipt の累計未満）", { gasUsed: "0x1" }, true, 500],
    ["base fee 4,999,000・一覧に自分の取引・gas の量が累計以上（対照）", { baseFeePerGas: `0x${(4_999_000).toString(16)}`, gasUsed: "0x1c9c380" }, true, 200],
  ] as Array<[string, Record<string, unknown>, boolean, number]>)("送った process: 正規の block の %s", async (_label, patch, listInBlocks, status) => {
    const w = world();
    const f = await run(w);
    w.send.listInBlocks = listInBlocks;
    const head = w.chain.head();
    w.stub.override((call) => (call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === `0x${head.number.toString(16)}` ? { result: { ...w.stub.node().blockJson(head), ...patch } } : undefined));
    const answer = await f.settle(body());
    expect(answer.status).toBe(status);
    if (status === 500) expect(answer).toEqual(failed(500, "submission_unresolved"));
    expect(rowsOf(w, "settled").length).toBe(status === 200 ? 1 : 0);
    expect(broadcastsOf(w)).toBe(1);
  });

  // Codex 11: 要求をまたいでも、自分の receipt の block の続き（N と N+1 の親の hash・時刻の順）を比べる（起動の復旧と同じ）。
  // 時刻の順は「減らない」（P-T14b の b1。前は「N+1 は N より後」で、同じ時刻も拒んでいた）: 同じ時刻は受け、前の時刻は拒む。
  test.each([
    ["N+1 の親の hash が N と違う", { parentHash: `0x${"cb".repeat(32)}` }, 500],
    ["N+1 の時刻が N と同じ", { timestamp: 0n }, 200],
    ["N+1 の時刻が N と同じで、親の hash が N と違う", { timestamp: 0n, parentHash: `0x${"cb".repeat(32)}` }, 500],
    ["N+1 の時刻が N より 1 秒前", { timestamp: -1n }, 500],
    ["N+1 の時刻が N より 5 秒前", { timestamp: -5n }, 500],
    ["N+1 が N に続く（対照）", {}, 200],
  ] as Array<[string, { parentHash?: string; timestamp?: bigint }, number]>)("1 件目が block N、2 件目が N+1 で %s（違えば 500 `submission_unresolved`、結果の行は 1 件目だけ）", async (_label, child, status) => {
    const w = world();
    const n = w.chain.head().number - 1n;
    const f = await run(w);
    w.send.autoReceipt = (raw) => receiptOf(raw, w.s.address, w.chain, { blockNumber: n });
    expect((await f.settle(body({ nonce: nonceOf(1) }))).status).toBe(200);
    w.r.balance = DEFAULT_BALANCE - COST;
    w.oracle.accountNonce = 1n;
    w.send.autoReceipt = (raw) => receiptOf(raw, w.s.address, w.chain, { blockNumber: n + 1n });
    const block = w.chain.at(n + 1n)!;
    const patched = {
      ...w.stub.node().blockJson(block),
      ...(child.parentHash === undefined ? {} : { parentHash: child.parentHash }),
      ...(child.timestamp === undefined ? {} : { timestamp: `0x${(w.chain.at(n)!.timestamp + child.timestamp).toString(16)}` }),
    };
    w.stub.override((call) => (call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === `0x${(n + 1n).toString(16)}` ? { result: patched } : undefined));
    const second = await f.settle(body({ nonce: nonceOf(2) }));
    expect(second.status).toBe(status);
    if (status === 500) expect(second).toEqual(failed(500, "submission_unresolved"));
    expect(rowsOf(w, "settled").length).toBe(status === 200 ? 2 : 1);
    expect(broadcastsOf(w)).toBe(2);
  });

  // P-T14b の b1: 同じ時刻が続く chain（1 秒に 5 block）。自分の取引が N、N+1、N+3 の順に 3 件載り、どの block も同じ時刻 → 全て 200。
  // 続けて、同じ時刻の並びの後の block（頭）の時刻が 1 秒戻っていれば、その 1 件だけ拒む。
  test("同じ時刻が続く block（N、N+1、N+3）に 1 件ずつ載る → 全て 200。次の block（頭）の時刻が 1 秒戻る → 500 `submission_unresolved`", async () => {
    const w = world();
    const head = w.chain.head().number;
    const n = head - 4n;
    const base = w.chain.at(n)!.timestamp;
    // 高さ N 以上の block の答えの時刻（頭だけは 1 秒前）。番号で引いた答えにだけ掛ける（頭の tag の読み取りは変えない）。
    const inner = w.stub.decorate;
    w.stub.decorate = (call, result) => {
      const answer = inner === undefined ? result : inner(call, result);
      if (call.method !== "eth_getBlockByNumber" || answer === null || typeof answer !== "object" || !String((call.params as unknown[])[0]).startsWith("0x")) return answer;
      const number = BigInt((answer as { number: string }).number);
      return number >= n ? { ...answer, timestamp: `0x${(number === head ? base - 1n : base).toString(16)}` } : answer;
    };
    const f = await run(w);
    const at = [n, n + 1n, n + 3n, head];
    for (let i = 0; i < at.length; i += 1) {
      w.r.balance = DEFAULT_BALANCE - BigInt(i) * COST;
      w.oracle.accountNonce = BigInt(i);
      w.send.autoReceipt = (raw) => receiptOf(raw, w.s.address, w.chain, { blockNumber: at[i]! });
      const reply = await f.settle(body({ nonce: nonceOf(i + 1) }));
      if (i < 3) expect(reply.status).toBe(200);
      else expect(reply).toEqual(failed(500, "submission_unresolved"));
    }
    expect(rowsOf(w, "settled").length).toBe(3);
    expect(broadcastsOf(w)).toBe(4);
  });

  // authorization の有効な時間の境（変えていない: validAfter < 正規の block の時刻 < validBefore。既定の validBefore は NOW_S + 3,000）。
  test.each([
    ["validBefore − 1（境の内）", 2_999, 200],
    ["validBefore ちょうど", 3_000, 500],
  ] as Array<[string, number, number]>)("送った process: 正規の block の時刻が %s → %s", async (_label, offset, status) => {
    const w = world();
    const f = await run(w);
    const head = w.chain.head();
    w.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === `0x${head.number.toString(16)}` ? { result: { ...w.stub.node().blockJson(head), timestamp: `0x${(NOW_S + offset).toString(16)}` } } : undefined,
    );
    const reply = await f.settle(body());
    expect(reply.status).toBe(status);
    if (status === 500) expect(reply).toEqual(failed(500, "submission_unresolved"));
    expect(rowsOf(w, "settled").length).toBe(status === 200 ? 1 : 0);
  });

  test("費用の記録: 決まった欄だけを log に出す（鍵・token・RPC の URL を含まない）", async () => {
    const w = world();
    const f = await run(w);
    await f.settle(body());
    const cost = w.events.find((e) => e["event"] === "cost");
    expect(cost).toBeDefined();
    expect(Object.keys((cost as Record<string, unknown>)["record"] as object).sort()).toEqual(
      ["v", "network", "caller", "transaction", "blockNumber", "blockHash", "outcome", "gasUsed", "effectiveGasPriceWei", "executionWei", "l1FeeWei", "totalWei", "reservedExecutionWei", "reservedL1Wei", "latencyMs"].sort(),
    );
    expect(JSON.stringify(w.events)).not.toMatch(/MARKER/);
  });
});

/* ═════════════════════════ 2. 意図の行が先（sabotage: intent before broadcast） */

describe("intent before broadcast: 意図の行と控えが同期できなければ送らない", () => {
  test("意図の行が書けない → 送信 0、行の後に控えを書かない", async () => {
    const w = world();
    const f = await run(w);
    w.journal.failWhen = (r) => r.type === "submit_intent";
    const reply = await f.settle(body());
    expect(broadcastsOf(w)).toBe(0);
    expect(reply.status).toBeGreaterThanOrEqual(500);
    expect(writesOf(w)).toEqual(["row:gas_cap_init", "copy:0", "row:submit_intent"]);
  });

  test("控えが書けない → 送信 0。送っていないことを `aborted_before_send` に記録し、以後この process は閉じる", async () => {
    const w = world();
    const f = await run(w);
    w.copy.mode = "fail";
    const reply = await f.settle(body());
    expect(broadcastsOf(w)).toBe(0);
    expect(reply).toEqual(failed(503, "network_unavailable"));
    expect(rowsOf(w, "aborted_before_send").length).toBe(1);
    expect(await f.settle(body({ nonce: nonceOf(9) }))).toEqual({ status: 503, body: { error: "draining" } });
    expect(broadcastsOf(w)).toBe(0);
  });

  test("控えが遅い（期限の内に終わらない）・終わらない → 送信 0", async () => {
    for (const mode of ["hang", { delayMs: 200 }] as const) {
      const w = world();
      // 期限の順（控えの期限 < facilitator の期限）を保って縮める（両方を同じ長さに縮めると順が崩れる）。
      const f = await run(w, { timer: scaledTimer(200) });
      w.copy.mode = mode;
      const reply = await f.settle(body());
      expect(rowsOf(w, "submit_intent").length).toBe(1);
      expect(broadcastsOf(w)).toBe(0);
      expect(reply.status).toBe(503);
      await new Promise((resolve) => setTimeout(resolve, 250));
      expect(broadcastsOf(w)).toBe(0);
    }
  });

  test("控えの無い入口（印と控えを渡さない）は送る口を開けない: 全て通っても 503 `network_unavailable`、送信 0", async () => {
    const w = world();
    const f = await run(w, { withCopy: false });
    expect(await f.settle(body())).toEqual(failed(503, "network_unavailable"));
    expect(broadcastsOf(w)).toBe(0);
    expect(rowsOf(w, "submit_intent").length).toBe(0);
  });
});

/* ═════════════════════════ 3. 書いている間に準備が変わる（sabotage: readiness changes during write） */

describe("readiness changes during write: 控えを書いた後に読み直して、変わっていれば送らない", () => {
  const cases: Array<[string, (w: World) => void]> = [
    ["残高が勘定の範囲の外に減った", (w) => void (w.r.balance = 1n)],
    ["手数料の形が変わった（Jovian でない）", (w) => void (w.oracle.jovian = false)],
    ["値段が上限を超えた", (w) => void (w.r.fees = { maxFeePerGas: 10n ** 12n, maxPriorityFeePerGas: 1n })],
    ["L1 の上限が予約を超えた", (w) => void (w.oracle.l1UpperBound = 2_000_000_000n)],
    ["残高が読めない", (w) => void (w.r.balance = "fail")],
  ];
  test.each(cases)("%s → 送信 0、`aborted_before_send`", async (_label, change) => {
    const w = world();
    const f = await run(w);
    w.copy.onWrite = (cp) => {
      if (cp.seq === 1) change(w);
    };
    const reply = await f.settle(body());
    expect(broadcastsOf(w)).toBe(0);
    expect(reply.status).not.toBe(200);
    expect(rowsOf(w, "aborted_before_send").length).toBe(1);
  });

  /** 基本料 `base` と優先分 `tip` の見積もり（本物の読み取りと同じ式: 基本料 × 1.2 + 優先分。基本料そのものも返す）。 */
  const feesOf = (base: bigint, tip: bigint, withBase = true): { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; baseFeePerGas?: bigint } => ({
    maxFeePerGas: (base * 12n) / 10n + tip,
    maxPriorityFeePerGas: tip,
    ...(withBase ? { baseFeePerGas: base } : {}),
  });
  // 署名した値: 基本料 7,500,000、優先分 1,000 → `maxFeePerGas` 9,001,000。
  const SIGNED = feesOf(7_500_000n, 1_000n);

  test("基本料が、署名した値段の内で上がった（基本料 + 優先分 ≤ 署名した `maxFeePerGas`）→ 署名した取引をそのまま 1 回送る", async () => {
    const w = world();
    w.r.fees = SIGNED;
    const f = await run(w);
    w.copy.onWrite = (cp) => {
      // 読み直しの見積もり（9,601,000）は署名した値（9,001,000）を越えるが、基本料 + 優先分（8,001,000）は内。
      if (cp.seq === 1) w.r.fees = feesOf(8_000_000n, 1_000n);
    };
    const reply = await f.settle(body());
    expect(reply.status).toBe(200);
    expect(broadcastsOf(w)).toBe(1);
    expect(rowsOf(w, "aborted_before_send").length).toBe(0);
    // 送った取引と意図の行の値段は、署名した時の値のまま（読み直した値で作り直さない）。
    expect(parseTransaction(w.send.raws[0] as Hex).maxFeePerGas).toBe(SIGNED.maxFeePerGas);
    expect(intentOf(w)["maxFeePerGas"]).toBe(SIGNED.maxFeePerGas.toString());
  });

  const refusedRises: Array<[string, (w: World) => void]> = [
    ["基本料 + 優先分が、署名した値段を越えた", (w) => void (w.r.fees = feesOf(9_000_001n, 1_000n))],
    ["勧めの優先分が上がり、基本料 + 優先分が署名した値段を越えた", (w) => void (w.r.fees = feesOf(7_500_000n, 1_501_001n))],
    ["見積もりが上がったが、読み取りが基本料を返さない", (w) => void (w.r.fees = feesOf(8_000_000n, 1_000n, false))],
    ["基本料が見積もりと合わない（0）", (w) => void (w.r.fees = { ...feesOf(8_000_000n, 1_000n), baseFeePerGas: 0n })],
    ["L1 の上限が 1 wei でも上がった（L1 の側は今までと同じ厳しさ）", (w) => void (w.oracle.l1UpperBound += 1n)],
  ];
  test.each(refusedRises)("%s → 送信 0、`readiness_changed`", async (_label, change) => {
    const w = world();
    w.r.fees = SIGNED;
    const f = await run(w);
    w.copy.onWrite = (cp) => {
      if (cp.seq === 1) change(w);
    };
    const reply = await f.settle(body());
    expect(reply).toEqual(failed(503, "network_unavailable"));
    expect(broadcastsOf(w)).toBe(0);
    expect(causesOf(w)).toEqual(["readiness_changed"]);
    expect(rowsOf(w, "aborted_before_send").length).toBe(1);
  });

  test("勧めの優先分が下がって見積もりは下がったが、基本料が上がり、基本料 + 署名した優先分が署名した値段を越えた → 送信 0（見積もりが下がっても比べる）", async () => {
    const w = world();
    // 署名した値: 基本料 5,000,000・優先分 3,000,000 → 9,000,000。
    w.r.fees = feesOf(5_000_000n, 3_000_000n);
    const f = await run(w);
    w.copy.onWrite = (cp) => {
      // 読み直し: 基本料 7,000,000・優先分 1,000 → 見積もり 8,401,000（下がった）。基本料 + 署名した優先分 = 10,000,000 > 9,000,000。
      if (cp.seq === 1) w.r.fees = feesOf(7_000_000n, 1_000n);
    };
    expect(await f.settle(body())).toEqual(failed(503, "network_unavailable"));
    expect(broadcastsOf(w)).toBe(0);
    expect(causesOf(w)).toEqual(["readiness_changed"]);
  });

  test("見積もりの式と合わない基本料（正の値）では、送る範囲は広がらない: 見積もりが越えていれば送信 0", async () => {
    for (const base of [1n, 7_999_999n, 8_000_001n]) {
      const w = world();
      w.r.fees = SIGNED;
      const f = await run(w);
      w.copy.onWrite = (cp) => {
        if (cp.seq === 1) w.r.fees = { ...feesOf(8_000_000n, 1_000n), baseFeePerGas: base };
      };
      expect(await f.settle(body())).toEqual(failed(503, "network_unavailable"));
      expect(broadcastsOf(w)).toBe(0);
      expect(causesOf(w)).toEqual(["readiness_changed"]);
    }
  });

  test("書いている間に停止を始めた（最後の検査の閉じた状態）→ 送信 0、`aborted_before_send`", async () => {
    const w = world();
    const f = await run(w);
    w.copy.onWrite = (cp) => {
      if (cp.seq === 1) void f.created.close();
    };
    expect((await f.settle(body())).status).toBe(503);
    expect(broadcastsOf(w)).toBe(0);
    expect(rowsOf(w, "aborted_before_send").length).toBe(1);
  });

  test("準備の口が書いている間に false になった → 送信 0", async () => {
    const w = world();
    let ready = true;
    const created = await createMainnetFacilitatorForTest({ ...entryOptionsOf(w), readinessForTest: () => ready });
    w.copy.onWrite = (cp) => {
      if (cp.seq === 1) ready = false;
    };
    const reply = await created.facilitator.handle(request("POST", "/settle", body(), OP_TOKEN), created.guard);
    expect(rowsOf(w, "aborted_before_send").length).toBe(1);
    expect(broadcastsOf(w)).toBe(0);
    expect(reply.status).toBe(503);
  });
});

describe("手数料の形の 6 つと L1 の上限の口は、同じ頭の hash に固定して同時に読む（P-T13b の 2b）", () => {
  /** 手数料の口（`eth_call`）の答えを `delayMs` 遅らせ、同時に答えを待っている数の最大と、要求ごとの記録を取る。 */
  const slowOracle = (w: World, delayMs: number, o: { readonly l1Immediate?: boolean } = {}): { max: () => number; inFlight: () => number; batches: () => Array<{ read: string; block: unknown }[]> } => {
    const inner = [...w.stub.overrides];
    let inFlight = 0;
    let max = 0;
    w.stub.overrides.unshift((call) => {
      if (call.method !== "eth_call") return undefined;
      let answer;
      for (const fn of inner) {
        answer = fn(call);
        if (answer !== undefined) break;
      }
      if (answer === undefined) return undefined;
      // 読めない口（transport の失敗）は、すぐに落とす。`l1Immediate` なら、L1 の上限の口もすぐに答える。
      if ("fail" in answer) return answer;
      const data = (call.params as Array<{ data?: string }>)[0]?.data ?? "";
      if (o.l1Immediate === true && data.startsWith(SELECTORS.getL1FeeUpperBound)) return answer;
      inFlight += 1;
      max = Math.max(max, inFlight);
      setTimeout(() => void (inFlight -= 1), delayMs);
      return { delayMs, then: answer };
    });
    return {
      max: () => max,
      inFlight: () => inFlight,
      // 1 回の判定の読み取りは 7 つ（形の 6 つ + L1 の上限の口）。
      batches: () => {
        const out: Array<{ read: string; block: unknown }[]> = [];
        for (let i = 0; i < w.oracle.reads.length; i += 7) out.push(w.oracle.reads.slice(i, i + 7));
        return out;
      },
    };
  };

  test("settle の 2 回の判定（送る前・その場の読み直し）とも、7 つを同時に出す。出す順と block の固定は変わらない", async () => {
    const w = world();
    const f = await run(w);
    w.oracle.reads.length = 0;
    const slow = slowOracle(w, 40);
    const reply = await f.settle(body());
    expect(reply.status).toBe(200);
    expect(slow.max()).toBe(7);
    const batches = slow.batches();
    expect(batches.length).toBe(2);
    for (const batch of batches) {
      // 出す順は決まったまま。
      expect(batch.map((r) => r.read)).toEqual(["isEcotone", "isFjord", "isIsthmus", "isJovian", "operatorFeeScalar", "operatorFeeConstant", "getL1FeeUpperBound"]);
      // 7 つとも、同じ block の hash に固定（`latest` で読まない）。
      const blocks = new Set(batch.map((r) => JSON.stringify(r.block)));
      expect(blocks.size).toBe(1);
      expect(Object.keys(batch[0]!.block as object)).toEqual(["blockHash"]);
    }
  });

  const ALL_READS = ["isEcotone", "isFjord", "isIsthmus", "isJovian", "operatorFeeScalar", "operatorFeeConstant", "getL1FeeUpperBound"] as const;
  const gasCausesOf = (w: World): unknown[] => w.events.filter((e) => e["event"] === "gas_refused").map((e) => e["cause"]);
  const causeOf = (read: (typeof ALL_READS)[number]): string => (read === "getL1FeeUpperBound" ? "l1_fee_unreadable" : "l1_form_unreadable");

  test.each(ALL_READS)("同時に読んでも、7 つのそれぞれを検査する: %s だけが読めない → 送らない（その欄の原因で断る）", async (read) => {
    const w = world();
    const f = await run(w);
    slowOracle(w, 10);
    w.oracle.failing.add(read);
    const reply = await f.settle(body());
    expect(reply.status).not.toBe(200);
    expect(broadcastsOf(w)).toBe(0);
    expect(rowsOf(w, "submit_intent").length).toBe(0);
    expect(gasCausesOf(w)).toEqual([causeOf(read)]);
  });

  test.each(ALL_READS)("%s だけが、形の違う答え（語でない）→ 送らない（その欄の原因で断る）", async (read) => {
    const w = world();
    const f = await run(w);
    slowOracle(w, 10);
    w.oracle.raw.set(read, "0x1234");
    const reply = await f.settle(body());
    expect(reply.status).not.toBe(200);
    expect(broadcastsOf(w)).toBe(0);
    expect(gasCausesOf(w)).toEqual([causeOf(read)]);
  });

  test("真偽でない旗（2）・桁を越える係数も、同時に読んでも断る", async () => {
    for (const [read, raw] of [
      ["isFjord", `0x${"0".repeat(63)}2`],
      ["operatorFeeScalar", `0x${"0".repeat(55)}100000000`],
    ] as const) {
      const w = world();
      const f = await run(w);
      w.oracle.raw.set(read, raw);
      expect((await f.settle(body())).status).not.toBe(200);
      expect(gasCausesOf(w)).toEqual(["l1_form_unreadable"]);
      expect(broadcastsOf(w)).toBe(0);
    }
  });

  test("いくつかが同時に落ちても、捕まえられない拒否を出さない", async () => {
    const w = world();
    const f = await run(w);
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => void rejections.push(reason);
    process.on("unhandledRejection", onRejection);
    try {
      slowOracle(w, 10);
      for (const read of ["isEcotone", "isJovian", "operatorFeeConstant", "getL1FeeUpperBound"] as const) w.oracle.failing.add(read);
      const reply = await f.settle(body());
      expect(reply.status).not.toBe(200);
      expect(broadcastsOf(w)).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  test("1 つがすぐに落ち、残りが遅れて答える → 出した読み取りが全て終わるまで、判定は返らない（読み取りを置き去りにしない。停止も待つ）", async () => {
    const w = world();
    const f = await run(w);
    // 形の読み取りは 80 ms 遅れ、L1 の上限の口はすぐに答える。`isEcotone` だけ、すぐに落ちる。
    const slow = slowOracle(w, 80, { l1Immediate: true });
    w.oracle.failing.add("isEcotone");
    const started = performance.now();
    const reply = await f.settle(body());
    expect(reply.status).not.toBe(200);
    expect(gasCausesOf(w)).toEqual(["l1_form_unreadable"]);
    // 断りが返った時に、待っている読み取りは残っていない（遅れた 5 つが終わるまで待った）。
    expect(slow.inFlight()).toBe(0);
    expect(slow.max()).toBe(5);
    expect(performance.now() - started).toBeGreaterThanOrEqual(70);
    expect(f.created.facilitator.drain.outstanding()).toBe(0);
    await f.created.close();
    expect(w.released).toBe(1);
    expect(broadcastsOf(w)).toBe(0);
  });
});

/* ═════════════════════════ 4. 1 つの意図に送信は 1 回まで（sabotage: at most one broadcast） */

describe("at most one broadcast: 再送・置き換え・transport の再試行をしない", () => {
  test.each([
    ["transport の失敗", "fail"],
    ["RPC の error の答え", "rpc_error"],
  ] as const)("%s → 送信はちょうど 1 回、500 `send_outcome_unknown`、鍵は未解決で network は保留", async (_label, answer) => {
    const w = world();
    const f = await run(w);
    w.send.answer = answer;
    w.send.autoReceipt = () => undefined;
    expect(await f.settle(body())).toEqual(failed(500, "send_outcome_unknown"));
    expect(broadcastsOf(w)).toBe(1);
    // 同じ支払い・別の支払いのどちらも送らない。
    expect((await f.settle(body())).status).toBeGreaterThanOrEqual(500);
    expect(await f.settle(body({ nonce: nonceOf(7) }))).toEqual(failed(503, "network_held"));
    expect(broadcastsOf(w)).toBe(1);
  });

  test("送った後の答えが期限を過ぎる → 1 回だけ。遅れて返った hash は `submitted` に記録し（控えも）、それまで drain は終わらず lock を放さない", async () => {
    const w = world();
    const f = await run(w, { timer: fastTimer(30) });
    w.send.answer = { delayMs: 300 };
    w.send.autoReceipt = () => undefined;
    expect(await f.settle(body())).toEqual(failed(500, "send_outcome_unknown"));
    expect(f.created.facilitator.drain.outstanding()).toBeGreaterThan(0);
    const closing = f.created.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(w.released).toBe(0);
    await closing;
    expect(w.released).toBe(1);
    expect(rowsOf(w, "submitted").map((r) => (r as { hash: string }).hash)).toEqual([txHashOf(w.send.raws[0]!)]);
    expect(writesOf(w).slice(-2)).toEqual(["row:submitted", `copy:${w.journal.records.length - 1}`]);
    expect(broadcastsOf(w)).toBe(1);
  });

  test("node が別の hash を答えた → 記録しない・成功にしない（500）、鍵は未解決で保留", async () => {
    const w = world();
    const f = await run(w);
    w.send.answer = "wrong_hash";
    w.send.autoReceipt = () => undefined;
    const reply = await f.settle(body());
    expect(reply.status).toBe(500);
    expect(rowsOf(w, "submitted").length).toBe(0);
    expect(await f.settle(body({ nonce: nonceOf(7) }))).toEqual(failed(503, "network_held"));
    expect(broadcastsOf(w)).toBe(1);
  });

  test("receipt が期限の内に来ない → 500 `receipt_timeout`、鍵は未解決、再起動しても送らない", async () => {
    const w = world();
    const f = await run(w, { timer: fastTimer(5) });
    w.send.autoReceipt = () => undefined;
    expect(await f.settle(body())).toEqual(failed(500, "receipt_timeout"));
    expect(rowsOf(w, "submitted").length).toBe(1);
    expect(await f.settle(body({ nonce: nonceOf(6) }))).toEqual(failed(503, "network_held"));
    await f.created.close();
    w.oracle.accountNonce = 0n;
    const again = await run(w);
    expect(again.created.facilitator.heldNetworks()).toEqual([NETWORK]);
    expect(await again.settle(body())).toEqual(failed(503, "network_held"));
    expect(broadcastsOf(w)).toBe(1);
  });
});

/* ═════════════════════════ 5. 送る前の検査（意図の行の前） */

describe("署名者の nonce: journal から決めた次の nonce と chain の nonce が違えば送らない（意図の行の前）", () => {
  test("chain の nonce が進んでいる（自分の receipt の無い取引）→ 送信 0、行 0、以後閉じる", async () => {
    const w = world();
    const f = await run(w);
    w.oracle.accountNonce = 1n;
    expect(await f.settle(body())).toEqual(failed(503, "network_held"));
    expect(broadcastsOf(w)).toBe(0);
    expect(rowsOf(w, "submit_intent").length).toBe(0);
    expect(causesOf(w)).toContain("signer_nonce_unexplained");
    expect(await f.settle(body({ nonce: nonceOf(8) }))).toEqual({ status: 503, body: { error: "draining" } });
  });

  test("chain の nonce が読めない → 送信 0、行 0", async () => {
    const w = world();
    const f = await run(w);
    w.oracle.accountFailing.add("eth_getTransactionCount");
    expect((await f.settle(body())).status).toBe(503);
    expect(broadcastsOf(w)).toBe(0);
    expect(rowsOf(w, "submit_intent").length).toBe(0);
  });
});

/* 核を直接組む（署名の口を差し替える）: 署名した取引の確かめ。 */
const JOVIAN: MainnetFeeForm = { ecotone: true, fjord: true, isthmus: true, jovian: true, operatorFeeScalar: 0n, operatorFeeConstant: 0n };
const fixedGasReads = (): MainnetGasReads => ({ startForm: JOVIAN, snapshot: async () => ({ form: JOVIAN, l1UpperBoundWei: 1_000_000_000n, headTimestampSeconds: BigInt(NOW_S) }), firstStartBalance: async () => DEFAULT_BALANCE });

async function directCore(sign: (tx: MainnetUnsignedTx) => Promise<Hex>, o: { readonly maxLogRange?: bigint } = {}) {
  const order: string[] = [];
  const s = signer();
  const r = reads(order);
  const journal = orderedJournal(order);
  const copy = orderedCopy(order);
  const sent: Hex[] = [];
  const events: Array<Readonly<Record<string, unknown>>> = [];
  const io: ChainIo = {
    ...r.io,
    ...(o.maxLogRange === undefined ? {} : { maxLogRange: o.maxLogRange }),
    maxFeePerGas: 1n,
    gasCap: CAP,
    maxSettleGas: 1n,
    mainnetGas: fixedGasReads(),
    writer: { address: s.address as Hex, transferWithAuthorization: async () => Promise.reject(new Error("not this path")) },
    mainnetSend: {
      signerNonce: async () => ({ latest: "0x0", pending: "0x0" }),
      sign: (tx) => sign(tx),
      broadcast: async (raw) => {
        sent.push(raw);
        return txHashOf(raw);
      },
      receipt: async () => null,
      blockAt: async () => undefined,
      finalizedBlock: async () => ({ number: "0x0", hash: `0x${"00".repeat(32)}`, parentHash: `0x${"00".repeat(32)}`, timestamp: "0x0" }),
    },
  };
  const core = createEvmFacilitator({
    networks: [NETWORK],
    chains: new Map([[NETWORK, io]]),
    journal,
    payToAllowlist: [ROUTER_PAYTO],
    clock: { now: () => NOW_MS },
    // receipt の待ちを短くする（この核の receipt は常に無い）。
    timer: fastTimer(5),
    log: (e) => events.push(e),
    frame: { kind: "mainnet", ready: () => true },
    mainnetRecords: { deploymentId: DEPLOYMENT_ID, copy },
  });
  await core.start();
  const settle = () => core.handle(request("POST", "/settle", body(), OP_TOKEN), { token: OP_TOKEN, readinessToken: READY_TOKEN, port: () => BUNDLE_PORT });
  return { s, journal, sent, events, settle };
}

const signedBy = (key: Hex, patch: Partial<MainnetUnsignedTx> = {}) => (tx: MainnetUnsignedTx) => {
  const t = { ...tx, ...patch };
  return privateKeyToAccount(key).signTransaction({ type: "eip1559", chainId: t.chainId, nonce: Number(t.nonce), to: t.to, data: t.data, gas: t.gas, maxFeePerGas: t.maxFeePerGas, maxPriorityFeePerGas: t.maxPriorityFeePerGas, value: 0n }) as Promise<Hex>;
};

// P-T9c（Codex 7）: log を引く幅は正の bigint（0 は進まない、負は最新の高さを越えて引く）。違えば核を作らない。
test.each([
  ["0", 0n],
  ["負", -1n],
])("log を引く幅が %s → 核を作らない", async (_label, range) => {
  await expect(directCore(signedBy(signer().key), { maxLogRange: range })).rejects.toThrow();
});

describe("署名した取引の確かめ（意図の行の前。落ちれば送らない）", () => {
  test.each([
    ["399 バイト", 399],
    ["461 バイト", 461],
  ])("大きさが 400〜460 の外（%s）→ 送信 0、行 0、`tx_size_out_of_range`", async (_label, size) => {
    const c = await directCore(async () => `0x02${"00".repeat(size - 1)}` as Hex);
    expect((await c.settle()).status).toBe(503);
    expect(c.sent).toEqual([]);
    expect(c.journal.records.filter((r) => r.type === "submit_intent")).toEqual([]);
    expect(c.events.filter((e) => e["event"] === "send_refused").map((e) => e["cause"])).toEqual(["tx_size_out_of_range"]);
  });

  test("ほかの鍵で署名した取引 → 送信 0、`tx_unverified`", async () => {
    const other = signer();
    const c = await directCore(signedBy(other.key));
    expect((await c.settle()).status).toBe(503);
    expect(c.sent).toEqual([]);
    expect(c.events.filter((e) => e["event"] === "send_refused").map((e) => e["cause"])).toEqual(["tx_unverified"]);
  });

  test.each([
    ["nonce", { nonce: 5n }],
    ["宛先", { to: ROUTER_PAYTO as Hex }],
    ["gas", { gas: 199_999n }],
    ["値段", { maxFeePerGas: 9_999_999n }],
    ["data", { data: `0x${"00".repeat(292)}` as Hex }],
  ] as Array<[string, Partial<MainnetUnsignedTx>]>)("頼んだ取引と違う取引（%s）→ 送信 0、`tx_unverified`", async (_label, patch) => {
    // 核の署名者の鍵で署名する（署名者は合うが中身が違う）。
    const holder: { key?: Hex } = {};
    const c = await directCore(async (tx) => signedBy(holder.key!, patch)(tx));
    holder.key = c.s.key;
    expect((await c.settle()).status).toBe(503);
    expect(c.sent).toEqual([]);
    expect(c.events.filter((e) => e["event"] === "send_refused").map((e) => e["cause"])).toEqual(["tx_unverified"]);
  });

  test("正しく署名した取引は送る（対照）", async () => {
    const holder: { key?: Hex } = {};
    const c = await directCore(async (tx) => signedBy(holder.key!)(tx));
    holder.key = c.s.key;
    await c.settle();
    expect(c.sent.length).toBe(1);
  });
});

/* ═════════════════════════ 6. 送った後の receipt の結び付け（記録した hash・署名者・block） */

describe("送った後の receipt: 記録した hash・署名者・正規の block・予約の内でなければ結果にしない（未解決で保留）", () => {
  const cases: Array<[string, (w: World) => (raw: Hex) => Record<string, unknown>]> = [
    ["署名者が違う", (w) => (raw) => receiptOf(raw, "0x9999999999999999999999999999999999999999", w.chain)],
    ["L1 の欄が無い", (w) => (raw) => receiptOf(raw, w.s.address, w.chain, { l1Fee: null })],
    ["実費が予約を超える", (w) => (raw) => receiptOf(raw, w.s.address, w.chain, { gasUsed: 10n ** 9n })],
    ["block が正規でない", (w) => (raw) => receiptOf(raw, w.s.address, w.chain, { blockHash: `0x${"cd".repeat(32)}` })],
    // Codex 9: あり得ない費用（値段が署名した優先分 1,000 未満の 1 wei、gas の量が calldata の intrinsic gas 未満の 21,000）、形の違う数量。
    ["値段が 1 wei", (w) => (raw) => receiptOf(raw, w.s.address, w.chain, { price: 1n })],
    ["gas の量がちょうど 21,000", (w) => (raw) => receiptOf(raw, w.s.address, w.chain, { gasUsed: 21_000n })],
    // Codex 10 #5: 送った process は署名した calldata からちょうどの intrinsic gas（この取引は 23,000 より大きい）。
    ["gas の量が 23,000（署名した calldata の intrinsic gas 未満）", (w) => (raw) => receiptOf(raw, w.s.address, w.chain, { gasUsed: 23_000n })],
    ["`gasUsed` が `0x00`", (w) => (raw) => ({ ...receiptOf(raw, w.s.address, w.chain), gasUsed: "0x00" })],
    // Codex 12: 取引の型は署名した型（`0x2`）、block の中の累計はこの取引の gas の量以上。
    ["取引の型が `0x0`", (w) => (raw) => receiptOf(raw, w.s.address, w.chain, { type: "0x0" })],
    ["block の中の累計が 1（gas の量 80,000 未満）", (w) => (raw) => receiptOf(raw, w.s.address, w.chain, { cumulativeGasUsed: 1n })],
    // Codex 13: 位置 0 の取引の累計は gas の量ちょうど。
    ["位置 0 で累計 130,000（gas の量 80,000）", (w) => (raw) => receiptOf(raw, w.s.address, w.chain, { transactionIndex: "0x0", cumulativeGasUsed: 130_000n })],
    // Codex 11: 位置 0 の取引の log は 0 から。
    ["位置 0 で log の番号が 4 から", (w) => (raw) => receiptOf(raw, w.s.address, w.chain, { transactionIndex: "0x0", firstLogIndex: 4 })],
    // Codex 9: 1 つの receipt の log の番号は続き番号（0 と 3 は 200 にしない）。
    [
      "log の番号が 0 と 3",
      (w) => (raw) => {
        const r = receiptOf(raw, w.s.address, w.chain);
        (r["logs"] as Array<Record<string, unknown>>)[1]!["logIndex"] = "0x3";
        return r;
      },
    ],
  ];
  test.each(cases)("%s → 500 `submission_unresolved`、結果の行なし、network は保留、送信 1 回", async (_label, make) => {
    const w = world();
    const f = await run(w);
    w.send.autoReceipt = make(w);
    expect(await f.settle(body())).toEqual(failed(500, "submission_unresolved"));
    expect(rowsOf(w, "settled").length + rowsOf(w, "reverted").length).toBe(0);
    expect(await f.settle(body({ nonce: nonceOf(3) }))).toEqual(failed(503, "network_held"));
    expect(broadcastsOf(w)).toBe(1);
  });

  test("自分の取引が revert（他で先に使われた）→ 実費を記録した `reverted`、500 `submission_reverted`", async () => {
    const w = world();
    const f = await run(w);
    // 送った後に（送る前の読み直しの後に）authorization が他で使われた。
    w.send.autoReceipt = (raw) => {
      w.r.used = true;
      return receiptOf(raw, w.s.address, w.chain, { status: "0x0" });
    };
    expect(await f.settle(body())).toEqual(failed(500, "submission_reverted"));
    expect(rowsOf(w, "reverted")[0]).toMatchObject({ hash: txHashOf(w.send.raws[0]!), gasUsedWei: COST.toString(), blockHash: w.chain.head().hash });
  });
});

/* ═════════════════════════ 7. 印と控え */

describe("journal の印（最初の行）と控え", () => {
  test("最初の起動: 印 = deployment id・chain・token・署名者・方針。控えは seq 0 から行ごとに進み、Router と同じ連鎖", async () => {
    const w = world();
    const f = await run(w);
    expect(w.journal.records[0]).toMatchObject({ type: "gas_cap_init", network: NETWORK, deploymentId: DEPLOYMENT_ID, asset: MAINNET_USDC.toLowerCase(), signer: w.s.address.toLowerCase(), policy: mainnetPolicyDigestOf() });
    expect(mainnetPolicyDigestOf()).toMatch(/^sha256:[0-9a-f]{64}$/);
    await f.settle(body());
    expect(w.copy.writes.map((cp) => cp.seq)).toEqual([0, 1, 2, 3]);
    expect(w.copy.value).toEqual(copyOf(w.journal.records));
  });

  test("保留の行（説明のつかない残高）も行 → 控えの順", async () => {
    const w = world();
    const f = await run(w);
    w.r.balance = DEFAULT_BALANCE + 1n;
    await f.settle(body());
    expect(broadcastsOf(w)).toBe(0);
    expect(writesOf(w).slice(-2)).toEqual(["row:gas_cap_raise", "copy:1"]);
    expect(w.copy.value).toEqual(copyOf(w.journal.records));
  });

  test("停止中の上限の道具: 印のある journal は控えを確かめてから書き、行 → 控えの順。控えが無い・合わなければ書かない", async () => {
    const w = world();
    const f = await run(w);
    await f.created.close();
    const out = { stdout: () => {}, stderr: () => {} };
    const deps = { constants: TEST_MAINNET_SHAPE_CONSTANTS, env: mainnetEnv(w.s), journal: w.journal, lock: () => ({ release() {} }), clock: { now: () => NOW_MS }, out };
    expect(await runMainnetRaiseCapForTest(["--add-wei", "5", "--reason", "owner raised"], deps)).toBe(1);
    expect(await runMainnetRaiseCapForTest(["--add-wei", "5", "--reason", "owner raised"], { ...deps, copy: orderedCopy([], { ...copyOf(w.journal.records), digest: "0".repeat(64) }), deploymentId: DEPLOYMENT_ID })).toBe(1);
    expect(w.journal.records.length).toBe(1);
    expect(await runMainnetRaiseCapForTest(["--add-wei", "5", "--reason", "owner raised"], { ...deps, copy: w.copy, deploymentId: DEPLOYMENT_ID })).toBe(0);
    expect(writesOf(w).slice(-2)).toEqual(["row:gas_cap_raise", "copy:1"]);
    expect(w.copy.value).toEqual(copyOf(w.journal.records));
  });
});

/* ═════════════════════════ 8. P-T9b の主張を送信の道で示し直す */

// Codex 11: 意図の行は署名した calldata のちょうどの intrinsic gas を持つ（署名は持たない）。送った答えが失われた後の起動の復旧は、
// それを下限にする（r・s を 0 と数える下限では、署名した calldata に足りない gas の量を受けていた）。
describe("送った答えが失われた後の再起動: 記録した intrinsic gas が下限", () => {
  test.each([
    ["intrinsic gas − 1", -1n, false],
    ["intrinsic gas ちょうど（対照）", 0n, true],
  ])("receipt の gas の量が %s", async (_label, delta, ok) => {
    const w = world();
    const f = await run(w);
    w.send.answer = "fail";
    w.send.autoReceipt = () => undefined;
    expect((await f.settle(body())).status).not.toBe(200);
    expect(broadcastsOf(w)).toBe(1);
    const raw = w.send.raws[0]! as Hex;
    const exact = intrinsicGasOfData(parseTransaction(raw).data!);
    const intent = rowsOf(w, "submit_intent")[0] as unknown as Record<string, unknown>;
    expect(intent["intrinsicGas"]).toBe(exact.toString());
    // 署名（r‖s‖v）は行に無い（calldata の後ろの 3 語に入る署名の値を、行の全ての欄が含まない）。
    const signed = parseTransaction(raw).data!;
    expect(JSON.stringify(intent)).not.toContain(signed.slice(-64 * 2));
    await f.created.close();
    const gasUsed = exact + delta;
    w.send.receipts.set(txHashOf(raw), receiptOf(raw, w.s.address, w.chain, { gasUsed }));
    w.r.balance = DEFAULT_BALANCE - gasUsed * 5_000_000n - 1_000_000n;
    w.oracle.accountNonce = 1n;
    // 再起動の時には receipt の block（頭）が finalized（起動の復旧は finalized の receipt で結び付ける）。
    w.chain.tags.finalized = w.chain.head().number;
    w.r.used = true;
    const restarted = await run(w).then(
      () => undefined,
      (e: unknown) => (e as Error).message,
    );
    expect(restarted).toBe(ok ? undefined : "recovery_inconsistent");
    expect(rowsOf(w, "settled").length).toBe(ok ? 1 : 0);
    expect(broadcastsOf(w)).toBe(1);
  });
});

describe("P-T9b の主張（送信の道で）: 上限で送信 0、再起動と運用者の解決をまたいで勘定が同じ", () => {
  test("送った 1 件の後に再起動: 累計は同じ、次の nonce で送る", async () => {
    const w = world();
    const f = await run(w);
    // 1 件目は頭の 1 つ前の block、2 件目は頭の block（Codex 12: 見た block の取引の一覧は後から増えない）。
    w.send.autoReceipt = (raw) => receiptOf(raw, w.s.address, w.chain, { blockNumber: w.chain.head().number - 1n });
    await f.settle(body());
    const spent = f.created.facilitator.gasSpent(NETWORK);
    expect(spent).toBeGreaterThan(COST - 1n);
    await f.created.close();
    w.r.balance = DEFAULT_BALANCE - COST;
    w.oracle.accountNonce = 1n;
    const again = await run(w);
    expect(again.created.facilitator.gasSpent(NETWORK)).toBe(spent);
    w.send.autoReceipt = (raw) => receiptOf(raw, w.s.address, w.chain);
    expect((await again.settle(body({ nonce: nonceOf(2) }))).status).toBe(200);
    expect(w.send.raws.map((raw) => parseTransaction(raw as Hex).nonce)).toEqual([0, 1]);
  });

  test("運用者の解決の実費で上限の残りが 1 件の予約より小さい → 送信 0（`cumulative_cap`）。累計は運用者の実費", async () => {
    const funded = 2_000_000_000_000_000n;
    const used = funded - 1_000_000_000_000n;
    const s = signer();
    const rows: JournalRecord[] = [markRow(s, funded), sentIntent(1, 0, `0x${"aa".repeat(32)}`), { type: "resolved_by_operator", key: keyOf(nonceOf(1_001)), reason: "operator checked the receipt", gasUsedWei: used.toString(), at: NOW_MS } as JournalRecord];
    const w = world({ records: rows, s });
    w.r.balance = funded - used;
    w.oracle.accountNonce = 1n;
    const f = await run(w);
    expect(f.created.facilitator.gasSpent(NETWORK)).toBe(used);
    expect((await f.settle(body())).status).toBe(400);
    expect(broadcastsOf(w)).toBe(0);
    expect(w.events.filter((e) => e["event"] === "gas_refused").map((e) => e["cause"])).toEqual(["cumulative_cap"]);
    expect(CAP).toBe(funded);
  });
});

/* ═════════════════════════ 10. 指摘 1b への対応（Codex の 1 回目の見直し） */

describe("残高の範囲は 1 つの規則: 送っていない意図の予約は範囲を広げない（観察の全ての点で同じ）", () => {
  test("控えを書いている間に残高が 1 wei 減った → 保留の行（見た残高つき）を書き、送信 0。残高を戻して再起動しても起動しない", async () => {
    const w = world();
    const f = await run(w);
    w.copy.onWrite = (cp) => {
      if (cp.seq === 1) w.r.balance = DEFAULT_BALANCE - 1n;
    };
    expect((await f.settle(body())).status).not.toBe(200);
    expect(broadcastsOf(w)).toBe(0);
    const holds = rowsOf(w, "gas_cap_raise") as unknown as Array<Record<string, unknown>>;
    expect(holds.map((r) => r["observedBalanceWei"])).toEqual([(DEFAULT_BALANCE - 1n).toString()]);
    await f.created.close();
    w.copy.onWrite = () => {};
    w.r.balance = DEFAULT_BALANCE;
    expect(
      await run(w).then(
        () => undefined,
        (e: unknown) => (e as Error).message,
      ),
    ).toBe("gas_balance_unexplained");
    expect(broadcastsOf(w)).toBe(0);
  });
});

describe("期限: 受けた後の全ての待ちは facilitator の期限の内（止まる書き込みは drain が数え、二度と送らない）", () => {
  test("意図の行が止まる → 期限で 500、送信 0。後から書き終えても送らない（lock はそれまで放さない）", async () => {
    const w = world();
    const f = await run(w, { timer: fastTimer(20) });
    let finish: () => void = () => {};
    w.journal.gate = (record) => (record.type === "submit_intent" ? new Promise<void>((resolve) => (finish = resolve)) : undefined);
    expect(await f.settle(body())).toEqual(failed(500, "journal_timeout"));
    expect(broadcastsOf(w)).toBe(0);
    expect(f.created.facilitator.drain.outstanding()).toBeGreaterThan(0);
    const closing = f.created.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(w.released).toBe(0);
    finish();
    await closing;
    expect(w.released).toBe(1);
    expect(rowsOf(w, "submit_intent").length).toBe(1);
    expect(broadcastsOf(w)).toBe(0);
  });

  test("結果の行が止まる（receipt は正しい）→ 期限で 500、予約を数えたまま、送信は 1 回だけ、drain が数える", async () => {
    const w = world();
    const f = await run(w, { timer: fastTimer(20) });
    let finish: () => void = () => {};
    w.journal.gate = (record) => (record.type === "settled" ? new Promise<void>((resolve) => (finish = resolve)) : undefined);
    expect(await f.settle(body())).toEqual(failed(500, "journal_timeout"));
    expect(broadcastsOf(w)).toBe(1);
    const reserved = BigInt((intentOf(w) as { gasReservedWei: string }).gasReservedWei);
    expect(f.created.facilitator.gasSpent(NETWORK)).toBe(reserved);
    expect(f.created.facilitator.drain.outstanding()).toBeGreaterThan(0);
    expect(await f.settle(body({ nonce: nonceOf(8) }))).toEqual(failed(503, "network_held"));
    finish();
    await f.created.close();
    expect(broadcastsOf(w)).toBe(1);
  });

  test("中止の行が止まる → 期限で 500、送信 0、drain が数える", async () => {
    const w = world();
    const f = await run(w, { timer: fastTimer(20) });
    let finish: () => void = () => {};
    w.journal.gate = (record) => (record.type === "aborted_before_send" ? new Promise<void>((resolve) => (finish = resolve)) : undefined);
    w.copy.onWrite = (cp) => {
      if (cp.seq === 1) w.oracle.jovian = false;
    };
    expect(await f.settle(body())).toEqual(failed(500, "journal_timeout"));
    expect(broadcastsOf(w)).toBe(0);
    expect(f.created.facilitator.drain.outstanding()).toBeGreaterThan(0);
    finish();
    await f.created.close();
    expect(broadcastsOf(w)).toBe(0);
  });

  test("結果の行の控えが止まる → 期限で 500、送信は 1 回だけ、drain が数える", async () => {
    const w = world();
    const f = await run(w, { timer: fastTimer(20) });
    w.copy.onWrite = (cp) => {
      if (cp.seq === 3) w.copy.mode = "hang";
    };
    expect(await f.settle(body())).toEqual(failed(500, "journal_timeout"));
    expect(broadcastsOf(w)).toBe(1);
    expect(f.created.facilitator.drain.outstanding()).toBeGreaterThan(0);
    expect((await f.settle(body({ nonce: nonceOf(9) }))).status).toBe(503);
    expect(broadcastsOf(w)).toBe(1);
  });
});

describe("最後の検査は準備の口も見る（読み直しの await の後）", () => {
  test("2 度目の残高の読み取りの間に準備の口が false になった → `aborted_before_send`、送信 0", async () => {
    const w = world();
    let ready = true;
    const created = await createMainnetFacilitatorForTest({ ...entryOptionsOf(w), readinessForTest: () => ready });
    let balanceReads = 0;
    w.r.onRead = (name) => {
      if (name === "balance" && (balanceReads += 1) === 2) ready = false;
    };
    const reply = await created.facilitator.handle(request("POST", "/settle", body(), OP_TOKEN), created.guard);
    expect(balanceReads).toBe(2);
    expect(reply.status).toBe(503);
    expect(rowsOf(w, "aborted_before_send").length).toBe(1);
    expect(broadcastsOf(w)).toBe(0);
  });
});

/* ═════════════════════════ 11. 指摘 2 への対応（Codex の 2 回目の見直し） */

const startErrorOf = async (w: World): Promise<string | undefined> =>
  await run(w).then(
    async (f) => {
      await f.created.close();
      return undefined;
    },
    (e: unknown) => (e as Error).message,
  );

describe("保留の行は、どの順の重なりでも正しい（送っていない鍵は、未解決の間だけ範囲から外す）", () => {
  test("中止の行の控えを書いている間に /ready が 1 wei 減った残高を見た → 受かる保留の行。残高を戻して再起動しても起動しない", async () => {
    const w = world();
    const created = await createMainnetFacilitatorForTest(entryOptionsOf(w));
    let ready: Promise<FacilitatorResponse> | undefined;
    w.copy.onWrite = (cp) => {
      if (cp.seq === 1) w.oracle.jovian = false;
      if (cp.seq === 2) {
        w.r.balance = DEFAULT_BALANCE - 1n;
        w.copy.mode = { delayMs: 50 };
        ready = created.facilitator.handle(request("GET", "/ready", undefined, READY_TOKEN), created.guard);
      }
    };
    await created.facilitator.handle(request("POST", "/settle", body(), OP_TOKEN), created.guard);
    await ready;
    expect(rowsOf(w, "aborted_before_send").length).toBe(1);
    expect(broadcastsOf(w)).toBe(0);
    expect(w.events.filter((e) => e["event"] === "balance_hold_unrecorded")).toEqual([]);
    expect(rowsOf(w, "gas_cap_raise").length).toBe(1);
    // 中止を状態に写した後の保留は、その鍵を名指さない（`unsentKeys` は送っていない・未解決の鍵だけ）。
    expect(rowsOf(w, "gas_cap_raise")[0]).not.toHaveProperty("unsentKey");
    await created.close();
    w.copy.mode = "ok";
    w.copy.onWrite = () => {};
    w.r.balance = DEFAULT_BALANCE;
    w.oracle.jovian = true;
    expect(await startErrorOf(w)).toBe("gas_balance_unexplained");
  });

  test("中止の行を journal に書いている間に /ready が 1 wei 減った残高を見た → 保留の行（中止の後に並ぶ）も再生で受かり、再起動しても起動しない", async () => {
    const w = world();
    const created = await createMainnetFacilitatorForTest(entryOptionsOf(w));
    let ready: Promise<FacilitatorResponse> | undefined;
    w.copy.onWrite = (cp) => {
      if (cp.seq === 1) w.oracle.jovian = false;
    };
    w.journal.gate = (record) => {
      if (record.type !== "aborted_before_send") return undefined;
      w.r.balance = DEFAULT_BALANCE - 1n;
      ready = created.facilitator.handle(request("GET", "/ready", undefined, READY_TOKEN), created.guard);
      return new Promise<void>((resolve) => setTimeout(resolve, 50));
    };
    await created.facilitator.handle(request("POST", "/settle", body(), OP_TOKEN), created.guard);
    await ready;
    expect(w.journal.records.map((r) => r.type).slice(-2)).toEqual(["aborted_before_send", "gas_cap_raise"]);
    expect(broadcastsOf(w)).toBe(0);
    await created.close();
    w.journal.gate = () => undefined;
    w.copy.onWrite = () => {};
    w.r.balance = DEFAULT_BALANCE;
    w.oracle.jovian = true;
    expect(await startErrorOf(w)).toBe("gas_balance_unexplained");
  });
});

/* ═════════════════════════ 12. 指摘 3 への対応（Codex の 3 回目の見直し） */

describe("保留の行の中身は、journal の列の中で、前に並んだ全ての行の後の状態で決める", () => {
  test("意図の行の書き込みが遅い間に /ready が 1 wei 減った残高を見た → 再生が受け、再起動は `gas_balance_unexplained`", async () => {
    const w = world();
    const created = await createMainnetFacilitatorForTest(entryOptionsOf(w));
    let ready: Promise<FacilitatorResponse> | undefined;
    w.journal.gate = (record) => {
      if (record.type !== "submit_intent") return undefined;
      w.r.balance = DEFAULT_BALANCE - 1n;
      ready = created.facilitator.handle(request("GET", "/ready", undefined, READY_TOKEN), created.guard);
      return new Promise<void>((resolve) => setTimeout(resolve, 50));
    };
    await created.facilitator.handle(request("POST", "/settle", body(), OP_TOKEN), created.guard);
    await ready;
    expect(broadcastsOf(w)).toBe(0);
    expect(w.journal.records.map((r) => r.type)).toContain("gas_cap_raise");
    expect(w.events.filter((e) => e["event"] === "balance_hold_unrecorded" || e["event"] === "append_refused")).toEqual([]);
    await created.close();
    w.journal.gate = () => undefined;
    w.r.balance = DEFAULT_BALANCE;
    expect(await startErrorOf(w)).toBe("gas_balance_unexplained");
  });

  test("結果の行（`settled`）の書き込みが遅い間に /ready が 1 wei 増えた残高を見た → 再生が受け、再起動は `gas_balance_unexplained`", async () => {
    const w = world();
    const created = await createMainnetFacilitatorForTest(entryOptionsOf(w));
    let ready: Promise<FacilitatorResponse> | undefined;
    w.journal.gate = (record) => {
      if (record.type !== "settled") return undefined;
      w.r.balance = DEFAULT_BALANCE + 1n;
      ready = created.facilitator.handle(request("GET", "/ready", undefined, READY_TOKEN), created.guard);
      return new Promise<void>((resolve) => setTimeout(resolve, 50));
    };
    const reply = await created.facilitator.handle(request("POST", "/settle", body(), OP_TOKEN), created.guard);
    await ready;
    expect(reply.status).toBe(200);
    expect(broadcastsOf(w)).toBe(1);
    expect(w.journal.records.map((r) => r.type).slice(-2)).toEqual(["settled", "gas_cap_raise"]);
    expect(w.events.filter((e) => e["event"] === "balance_hold_unrecorded" || e["event"] === "append_refused")).toEqual([]);
    await created.close();
    w.journal.gate = () => undefined;
    // 残高は記録で説明できる値（入れた額 − 実費）に戻す: 断る理由は保留の行だけ。
    w.r.balance = DEFAULT_BALANCE - BigInt((rowsOf(w, "settled")[0] as { gasUsedWei: string }).gasUsedWei);
    w.oracle.accountNonce = 1n;
    expect(await startErrorOf(w)).toBe("gas_balance_unexplained");
  });
});

describe("journal のファイル: 終わりの改行の無いファイルは開かない", () => {
  const fileFs = (text: string, sink: string[]): JournalFs => ({
    exists: () => true,
    mkdir: () => {},
    readText: () => text,
    openAppend: async () => ({ write: async (t: string) => void sink.push(t), sync: async () => {}, close: async () => {} }),
    fsyncDir: async () => {},
  });

  test.each([
    ["終わりの改行がある（対照）", true],
    ["終わりの改行だけを取った", false],
  ])("%s", async (_label, terminated) => {
    const w = world();
    const first = await run(w);
    await first.created.close();
    const text = w.journal.records.map((r) => JSON.stringify(r)).join("\n") + (terminated ? "\n" : "");
    const sink: string[] = [];
    const journal = createFileJournal("journal.ndjson", fileFs(text, sink), { mainnetNetwork: NETWORK });
    const started = await createMainnetFacilitatorForTest({ ...entryOptionsOf(w), journal }).then(
      (c) => c,
      (e: unknown) => e as Error,
    );
    if (started instanceof Error) {
      expect(terminated).toBe(false);
    } else {
      const reply = await started.facilitator.handle(request("POST", "/settle", body(), OP_TOKEN), started.guard);
      await started.close();
      expect(terminated).toBe(true);
      expect(reply.status).toBe(200);
    }
    expect(broadcastsOf(w)).toBe(terminated ? 1 : 0);
    if (!terminated) expect(sink).toEqual([]);
  });

  // Codex 10 should-fix 2: 改行の規則は mainnet の形だけ。testnet の読み方は P-T9c の前のまま（終わりの改行の無い最後の行も読む）。
  test("testnet の読み方: 終わりの改行の無い journal も開く（最後の行も読む）", async () => {
    const sink: string[] = [];
    const row = { type: "aborted_before_send", key: "k", reason: "readiness_changed", at: NOW_MS };
    const journal = createFileJournal("journal.ndjson", fileFs(JSON.stringify(row), sink));
    expect(await journal.load()).toEqual([row]);
  });

  // Codex 11 should-fix: 一度の書き込みの失敗で以後の追記を全て断るのは mainnet の形だけ。testnet は P-T9c の前のまま（次の追記は書く）。
  test.each([
    ["testnet の読み方: 失敗の後の追記は書く", undefined, true],
    ["mainnet の形: 失敗の後の追記は断る", NETWORK, false],
  ])("%s", async (_label, mainnetNetwork, retried) => {
    const sink: string[] = [];
    let failOnce = true;
    const fs: JournalFs = {
      ...fileFs("", sink),
      openAppend: async () => ({
        write: async (t: string) => {
          if (failOnce) {
            failOnce = false;
            throw new Error("disk full");
          }
          sink.push(t);
        },
        sync: async () => {},
        close: async () => {},
      }),
    };
    const journal = createFileJournal("journal.ndjson", fs, mainnetNetwork === undefined ? {} : { mainnetNetwork });
    await journal.load();
    const row = { type: "aborted_before_send", key: "k", reason: "readiness_changed", at: NOW_MS } as JournalRecord;
    await expect(journal.append(row)).rejects.toThrow("disk full");
    if (retried) {
      await journal.append(row);
      expect(sink).toEqual([`${JSON.stringify(row)}\n`]);
    } else {
      await expect(journal.append(row)).rejects.toThrow("journal is broken");
      expect(sink).toEqual([]);
    }
  });

  test("読めない行がある → 開かない（追記 0）", async () => {
    const sink: string[] = [];
    const journal = createFileJournal("journal.ndjson", fileFs('{"type":\n', sink));
    await expect(journal.load()).rejects.toThrow();
    await expect(journal.append({ type: "aborted_before_send", key: "k", reason: "readiness_changed", at: NOW_MS } as JournalRecord)).rejects.toThrow();
    expect(sink).toEqual([]);
  });
});

describe("receipt の結び付け（送った process の中）", () => {
  test("成功の receipt の支払いの log は合うが、`AuthorizationUsed` が別の authorization の nonce → 記録しない（500、行なし、保留）", async () => {
    const w = world();
    w.send.autoReceipt = (raw) => receiptOf(raw, w.s.address, w.chain, { authNonce: nonceOf(999) });
    const f = await run(w);
    const reply = await f.settle(body());
    expect(reply.status).toBe(500);
    expect(rowsOf(w, "settled").length).toBe(0);
    expect(broadcastsOf(w)).toBe(1);
  });

  // Codex 5: token の log は topic に関わらず全て確かめる（形・取引と block の欄）。失敗の receipt には token の log が 1 つも無いこと。
  test.each([
    [
      "失敗の receipt に、関係のない topic の token の log（取引と block の欄なし）",
      (r: Record<string, unknown>) => {
        r["status"] = "0x0";
        r["logs"] = [{ address: MAINNET_USDC, topics: [`0x${"12".repeat(32)}`], data: "0x" }];
      },
    ],
    [
      "成功の receipt に、data が hex でない（別の contract の）log が 1 つ足される",
      (r: Record<string, unknown>) => {
        const at = { blockNumber: r["blockNumber"], blockHash: r["blockHash"], transactionHash: r["transactionHash"], transactionIndex: r["transactionIndex"], logIndex: "0x5" };
        (r["logs"] as unknown[]).push({ address: `0x${"77".repeat(20)}`, topics: [`0x${"12".repeat(32)}`], data: "garbage", ...at });
      },
    ],
    // Codex 6: log の番号は receipt の中で重ならない。
    [
      "成功の receipt の `Transfer` と `AuthorizationUsed` が同じ `logIndex`",
      (r: Record<string, unknown>) => {
        const logs = r["logs"] as Array<Record<string, unknown>>;
        logs[1]!["logIndex"] = logs[0]!["logIndex"];
      },
    ],
    // Codex 7: 取引の宛先は token の contract、receipt と全ての log で block の中の取引の位置が同じ。
    ["成功の receipt の宛先（`to`）が署名者", (r: Record<string, unknown>) => void (r["to"] = r["from"])],
    ["log の `transactionIndex` が 0x2、receipt は 0x1", (r: Record<string, unknown>) => void ((r["logs"] as Array<Record<string, unknown>>)[0]!["transactionIndex"] = "0x2")],
    // Codex 8: 失敗した取引は log を残さない（どの address でも）。実行の量があり得ない（gas の量 0）。
    [
      "失敗の receipt に、別の contract の形の整った log が 1 つ",
      (r: Record<string, unknown>) => {
        r["status"] = "0x0";
        const at = { blockNumber: r["blockNumber"], blockHash: r["blockHash"], transactionHash: r["transactionHash"], transactionIndex: r["transactionIndex"], logIndex: "0x0" };
        r["logs"] = [{ address: `0x${"77".repeat(20)}`, topics: [`0x${"12".repeat(32)}`], data: "0x", ...at }];
      },
    ],
    ["成功の receipt の gas の量が 0", (r: Record<string, unknown>) => void (r["gasUsed"] = "0x0")],
  ] as Array<[string, (r: Record<string, unknown>) => void]>)("%s → 結果の行を書かない（500、保留）", async (_label, edit) => {
    const w = world();
    w.send.autoReceipt = (raw) => {
      const r = receiptOf(raw, w.s.address, w.chain);
      edit(r);
      return r;
    };
    const f = await run(w);
    const reply = await f.settle(body());
    expect(reply).toEqual({ status: 500, body: { success: false, errorReason: "submission_unresolved", network: NETWORK } });
    expect(rowsOf(w, "settled").length + rowsOf(w, "reverted").length).toBe(0);
    expect(f.created.facilitator.heldNetworks()).toEqual([NETWORK]);
    expect(broadcastsOf(w)).toBe(1);
  });

  // Codex 7: 実行は authorization の期間の内（validAfter < 正規の block の時刻 < validBefore）。
  test("正規の block の時刻が validBefore の後 → 結果の行を書かない（500、保留）", async () => {
    const w = world();
    const f = await run(w);
    const head = w.chain.head();
    w.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === `0x${head.number.toString(16)}` ? { result: { ...w.stub.node().blockJson(head), timestamp: `0x${(NOW_S + 4_000).toString(16)}` } } : undefined,
    );
    const reply = await f.settle(body());
    expect(reply).toEqual({ status: 500, body: { success: false, errorReason: "submission_unresolved", network: NETWORK } });
    expect(rowsOf(w, "settled").length).toBe(0);
  });

  test("番号で引いた block が receipt の hash で、番号が違う → 結果の行を書かない（500、保留）", async () => {
    const w = world();
    const f = await run(w);
    const head = w.chain.head();
    // 起動（頭の確かめ）の後に、receipt の高さの答えを「hash は同じ、番号は 1 つ前」にする。
    w.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === `0x${head.number.toString(16)}` ? { result: { ...w.stub.node().blockJson(head), number: `0x${(head.number - 1n).toString(16)}` } } : undefined,
    );
    const reply = await f.settle(body());
    expect(reply).toEqual({ status: 500, body: { success: false, errorReason: "submission_unresolved", network: NETWORK } });
    expect(rowsOf(w, "settled").length).toBe(0);
    expect(broadcastsOf(w)).toBe(1);
  });

  // Codex 6: SDK の verify の答えも使う前に確かめる（無い・形が違う → 読めない時と同じ断り。internal_error にしない）。
  test.each([
    ["null", null],
    ["形が違う（`isValid` が文字列）", { isValid: "yes" }],
    // Codex 7: 中身も確かめる（成功なら理由なし、支払う人 = authorization の from）。
    ["成功だが支払う人が別、理由つき", { isValid: true, payer: `0x${"99".repeat(20)}`, invalidReason: "invalid_payment" }],
    ["成功だが支払う人が別", { isValid: true, payer: `0x${"99".repeat(20)}` }],
    ["成功だが理由つき", { isValid: true, payer: FROM, invalidReason: "invalid_payment" }],
    ["成功だが支払う人が無い", { isValid: true }],
  ])("SDK の verify の答えが %s → 読めない時と同じ断り、送信 0", async (_label, answer) => {
    const failing = world();
    failing.r.sdk = async () => {
      throw new Error("sdk failed");
    };
    const expected = await (await run(failing)).settle(body());
    const w = world();
    w.r.sdk = async () => answer as never;
    const f = await run(w);
    expect(await f.settle(body())).toEqual(expected);
    expect(expected.status).not.toBe(500);
    expect(broadcastsOf(w)).toBe(0);
  });

  test("`AuthorizationUsed` の log の取引の hash だけが別の取引 → 記録しない（500、行なし）", async () => {
    const w = world();
    w.send.autoReceipt = (raw) => {
      const r = receiptOf(raw, w.s.address, w.chain);
      (r["logs"] as Array<Record<string, unknown>>)[0]!["transactionHash"] = `0x${"7d".repeat(32)}`;
      return r;
    };
    const f = await run(w);
    const reply = await f.settle(body());
    expect(reply.status).toBe(500);
    expect(rowsOf(w, "settled").length).toBe(0);
    expect(broadcastsOf(w)).toBe(1);
  });
});

// Codex 9 の後の決定（範囲を狭める）: mainnet の形の核は、自分でない取引の実行を決して成功にしない（証明の道は無くした）。
// 使用済みの authorization の settle は、証拠が揃っていても、欠けていても、常に 500 `authorization_used_unmatched`。別の取引の証拠は読まない。
// 以前の「揃えば 200」「読めなければ 502」の期待はこの決定で 500 に変えた。
describe("使用済みの authorization の settle: 自分でない取引の実行は成功にしない（常に 500 `authorization_used_unmatched`）", () => {
  const OTHER = `0x${"7c".repeat(32)}` as Hex;
  /** 別の取引がこの authorization（既定の本文: nonce 1）を実行した（log の読み取り・reader の receipt・生の receipt）。 */
  const usedByOther = (w: World, patch: Parameters<typeof receiptOf>[3] = {}): Record<string, unknown> => {
    const head = w.chain.head();
    const raw = receiptOf(OTHER, "0x8888888888888888888888888888888888888888", w.chain, { hash: OTHER, authNonce: nonceOf(1), ...patch });
    w.send.receipts.set(OTHER, raw);
    w.r.used = true;
    w.r.usedLogs = [{ transactionHash: OTHER, blockNumber: head.number }];
    const view = receiptOf(OTHER, "0x8888888888888888888888888888888888888888", w.chain, { hash: OTHER, authNonce: nonceOf(1) });
    w.r.readerReceipts.set(OTHER, { status: "success", blockNumber: head.number, gasUsed: 80_000n, effectiveGasPrice: 5_000_000n, logs: view["logs"] as LogView[] } as ReceiptView);
    w.chain.tags.finalized = head.number;
    return raw;
  };
  const unmatched = { status: 500, body: { success: false, errorReason: "authorization_used_unmatched", network: NETWORK } };

  const readOther = (w: World): boolean => w.stub.calls.some((c) => c.method === "eth_getTransactionReceipt" && String((c.params as unknown[])[0]).toLowerCase() === OTHER);

  test("全ての証拠が揃い finalized・正規（以前は 200）→ 500 `authorization_used_unmatched`、送信 0、別の取引の receipt を読まない", async () => {
    const w = world();
    usedByOther(w);
    const f = await run(w);
    expect(await f.settle(body())).toEqual(unmatched);
    expect(broadcastsOf(w)).toBe(0);
    expect(readOther(w)).toBe(false);
  });

  test.each([
    // 以前は 502 `rpc_unavailable`（証拠が読めない）。
    ["生の receipt が無い", (w: World) => void w.send.receipts.delete(OTHER)],
    ["finalized の block の答えが無い", (w: World) => w.stub.override((call) => (call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "finalized" ? { result: null } : undefined))],
    // 以前も 500。
    ["見つける log の答えが `{}`", (w: World) => void (w.r.usedLogs = {} as never)],
    ["生の receipt の `AuthorizationUsed` が別の authorization の nonce", (w: World) => void ((w.send.receipts.get(OTHER) as { logs: Array<{ topics: string[] }> }).logs[0]!.topics[2] = nonceOf(999))],
    ["まだ finalized でない", (w: World) => void (w.chain.tags.finalized = w.chain.head().number - 1n)],
  ] as Array<[string, (w: World) => void]>)("%s → 500 `authorization_used_unmatched`、送信 0", async (_label, edit) => {
    const w = world();
    const f = await run(w);
    usedByOther(w);
    edit(w);
    expect(await f.settle(body())).toEqual(unmatched);
    expect(broadcastsOf(w)).toBe(0);
  });

});

describe("最後の検査: 準備の口を呼んでから時計を読む", () => {
  test("最後の準備の口の呼び出しの中で時計が 100 秒進んだ（true を返す）→ 送信 0", async () => {
    const w = world();
    let now = NOW_MS;
    let armed = 0;
    const created = await createMainnetFacilitatorForTest({
      ...entryOptionsOf(w, { clock: { now: () => now } }),
      readinessForTest: () => {
        if (armed > 0 && (armed += 1) === 3) now += 100_000;
        return true;
      },
    });
    w.copy.onWrite = (cp) => {
      if (cp.seq === 1) armed = 1;
    };
    const reply = await created.facilitator.handle(request("POST", "/settle", body(), OP_TOKEN), created.guard);
    expect(armed).toBe(3);
    expect(broadcastsOf(w)).toBe(0);
    expect(reply.status).not.toBe(200);
  });
});

describe("保留の行の書き込みも期限の内", () => {
  test("意図の控えの間に残高が減り、保留の行の控えが止まる → 期限で断る（送信 0）、drain が数える", async () => {
    const w = world();
    const f = await run(w, { timer: fastTimer(20) });
    w.copy.onWrite = (cp) => {
      if (cp.seq === 1) w.r.balance = DEFAULT_BALANCE - 1n;
      if (cp.seq === 2) w.copy.mode = "hang";
    };
    const reply = await f.settle(body());
    expect(reply.status).not.toBe(200);
    expect(broadcastsOf(w)).toBe(0);
    expect(rowsOf(w, "gas_cap_raise").length).toBe(1);
    expect(f.created.facilitator.drain.outstanding()).toBeGreaterThan(0);
  });

  test("意図の前の判定: 残高が減っていて保留の行の控えが止まる → 期限で断る（意図の行なし・送信 0）、drain が数える", async () => {
    const w = world();
    const f = await run(w, { timer: fastTimer(20) });
    w.r.balance = DEFAULT_BALANCE - 1n;
    w.copy.onWrite = (cp) => {
      if (cp.seq === 1) w.copy.mode = "hang";
    };
    const reply = await f.settle(body());
    expect(reply.status).not.toBe(200);
    expect(broadcastsOf(w)).toBe(0);
    expect(rowsOf(w, "gas_cap_raise").length).toBe(1);
    expect(rowsOf(w, "submit_intent").length).toBe(0);
    expect(f.created.facilitator.drain.outstanding()).toBeGreaterThan(0);
  });
});

// 意図した変更（testnet と mainnet の両方。Codex 12 should-fix: 既知の振る舞いの変更として記録）: P-T9c の前は 1 回の書き込みで返り、
// 短い書き込みの残りのバイトを黙って失っていた。今は残りを書き終えるまで繰り返す（耐久性の修正。testnet でも元に戻さない）。
describe("journal のファイルの書き口: 短い書き込みを残さない（意図した変更、testnet と mainnet の両方）", () => {
  /** 1 回に `limits[i]`（尽きたら最後の値）バイトまで書けるファイル。 */
  const fakeHandle = (limits: number[], sink: number[]) => {
    let call = 0;
    return {
      write: async (buffer: Uint8Array, offset: number, length: number) => {
        const limit = limits[Math.min(call, limits.length - 1)]!;
        call += 1;
        const n = Math.min(length, limit);
        sink.push(...buffer.subarray(offset, offset + n));
        return { bytesWritten: n };
      },
      sync: async () => {},
      close: async () => {},
    };
  };

  test("1 回に 7 バイトずつしか書けない → 全部を書いてから返る", async () => {
    const sink: number[] = [];
    await journalFileOf(fakeHandle([7], sink)).write("abcdefghijklmnopqrstuvwxyz\n");
    expect(Buffer.from(sink).toString("utf8")).toBe("abcdefghijklmnopqrstuvwxyz\n");
  });

  test("testnet の読み方のファイルの journal: 最初の書き込みが短い → 残りを 2 回目に書き、行は欠けずに着く（意図した変更: 以前は 1 回）", async () => {
    const sink: number[] = [];
    const writes: number[] = [];
    const handle = fakeHandle([5, 1_000], sink);
    const counted = { ...handle, write: async (b: Uint8Array, o: number, l: number) => (writes.push(l), handle.write(b, o, l)) };
    const fs: JournalFs = {
      exists: () => true,
      mkdir: () => {},
      readText: () => "",
      openAppend: async () => journalFileOf(counted),
      fsyncDir: async () => {},
    };
    const journal = createFileJournal("journal.ndjson", fs);
    await journal.load();
    const row = { type: "aborted_before_send", key: "k", reason: "readiness_changed", at: NOW_MS } as JournalRecord;
    await journal.append(row);
    expect(writes.length).toBe(2);
    expect(Buffer.from(sink).toString("utf8")).toBe(`${JSON.stringify(row)}\n`);
  });

  test("1 バイトも書けない → 失敗", async () => {
    await expect(journalFileOf(fakeHandle([0], [])).write("row\n")).rejects.toThrow();
  });

  test("ファイルの journal: 途中で書けなくなった後は、以後の追記を全て断る（部分の行の後に書き足さない）", async () => {
    const sink: number[] = [];
    const fs: JournalFs = {
      exists: () => true,
      mkdir: () => {},
      readText: () => "",
      // 1 行目は全部、2 行目は 3 バイトの後に進まない、以後はまた書ける（書ける口に戻っても、部分の行の後に書き足さない）。
      openAppend: async () => journalFileOf(fakeHandle([1_000, 3, 0, 1_000], sink)),
      fsyncDir: async () => {},
    };
    // mainnet の形の読み方（この規則は mainnet の形だけ: Codex 11。testnet は次の追記を書く）。
    const journal = createFileJournal("journal.ndjson", fs, { mainnetNetwork: NETWORK });
    await journal.load();
    const row = (i: number): JournalRecord => ({ type: "aborted_before_send", key: `k${i}`, reason: "readiness_changed", at: NOW_MS }) as JournalRecord;
    await journal.append(row(1));
    await expect(journal.append(row(2))).rejects.toThrow();
    await expect(journal.append(row(3))).rejects.toThrow();
    expect(Buffer.from(sink).toString("utf8")).not.toContain('"k3"');
  });
});

describe("優先分 0 の取引", () => {
  test("`maxPriorityFeePerGas: 0n`（viem は欄を省く）でも、頼んだ取引と同じと確かめる", async () => {
    const s = signer();
    const tx: MainnetUnsignedTx = { chainId: 8453, nonce: 0n, to: MAINNET_USDC as Hex, data: `0x${"00".repeat(292)}` as Hex, gas: 110_000n, maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 0n };
    const raw = await privateKeyToAccount(s.key).signTransaction({ type: "eip1559", chainId: tx.chainId, nonce: 0, to: tx.to, data: tx.data, gas: tx.gas, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: 0n, value: 0n });
    expect(await signedTxCheckOf(raw, tx, s.address)).toEqual({ ok: true, hash: txHashOf(raw) });
  });
});
