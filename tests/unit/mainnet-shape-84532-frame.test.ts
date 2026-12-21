/**
 * 本物の facilitator の核を 84532（Base Sepolia の形）の試験の束で動かす、試験だけの道（タスク P-T14b の b2。`docs/mainnet-public-i1-tasks.md`）。
 *
 * - 核の組（network・chain id・資産・domain・承認した実装・network の表）は 1 組で、核が閉じた 2 つの組と値で比べる。渡すのは `tests/` の factory だけ。
 * - 84532 の組の核は、8453 の組の核と同じふるまい: 守られた復旧（`recoverAtStart`）・receipt の結び付けだけで、testnet の形の裏の復帰・古い照合をしない。
 * - 本番の道（`createMainnetFacilitatorForTest`・`startMainnetFacilitatorForTest`・停止中の道具・testnet の実行ファイル）は 84532 の束を、鍵を読む前・
 *   listen の前・送る前に拒む。env・コマンドの引数・枠の余分な欄で試験の道を選べない。
 * - journal は束をまたいで再生できない。印だけを壊した journal も拒む（印の資産は、作る時と確かめる時で同じ組の値）。
 * 鍵はその場で作る試験用の鍵だけ。chain は合成の transport。本物の RPC・listen（127.0.0.1 の使い捨ての port を除く）・送信は無い。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseTransaction } from "viem";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { STAGE_A_APPROVED, type DeploymentConstants } from "../../src/deployment-constants.js";
import { KNOWN_NETWORKS } from "../../src/shared/networks.js";
import { FACILITATOR_MAINNET_REFUSAL, MAINNET_FACILITATOR_ENV } from "../../src/shared/self-facilitator.js";
import {
  createEvmFacilitator,
  createEvmFacilitatorWithCoreFrame,
  createFileJournal,
  knownCoreFrameOf,
  RECOVERY_INTERVAL_MS,
  runCli,
  TRANSFER_TOPIC,
  type EvmFacilitatorOptions,
  type Hex,
  type JournalRecord,
  type MainnetCoreFrame,
  type ReceiptView,
} from "../../tools/evm-facilitator.js";
import {
  createMainnetFacilitatorForTest,
  createMainnetFacilitatorWithCoreFrame,
  runMainnetRaiseCapForTest,
  runMainnetResolveForTest,
  runMainnetToolCli,
  startMainnetFacilitatorForTest,
} from "../../tools/evm-facilitator-mainnet.js";
import { STUB_DOMAIN_SEPARATOR, topicOfAddress, wordOfUint } from "../fixtures/chain-rpc.js";
import {
  AMOUNT,
  body,
  broadcastsOf,
  copyOf,
  DEFAULT_BALANCE,
  DEPLOYMENT_ID,
  entryOptionsOf,
  FROM,
  LATEST,
  markRow,
  NETWORK,
  nonceOf,
  NOW_MS,
  READY_TOKEN,
  ROUTER_PAYTO,
  rowsOf,
  run,
  sentIntent,
  signer,
  txHashOf,
  world,
  type World,
} from "../fixtures/mainnet-send.js";
import { MAINNET_USDC, TEST_MAINNET_SHAPE_CONSTANTS } from "../fixtures/mainnet-shape-config.js";
import { BASE_SEPOLIA_SHAPE_CORE_FRAME, createBaseSepoliaShapeFacilitatorForTest, startBaseSepoliaShapeFacilitatorForTest } from "../fixtures/mainnet-shape-84532-factory.js";
import {
  runningOf,
  SEPOLIA_CONSTANTS,
  SEPOLIA_NETWORK,
  SEPOLIA_USDC,
  sepoliaBody,
  sepoliaEntryOptionsOf,
  sepoliaEnv,
  sepoliaKeyOf,
  sepoliaMarkRow,
  sepoliaReceiptOf,
  sepoliaRun,
  sepoliaSentIntent,
  sepoliaWorld,
} from "../fixtures/mainnet-shape-84532-rig.js";
import { TEST_BASE_SEPOLIA_IMPLEMENTATION, TEST_BASE_SEPOLIA_SHAPE_NETWORKS } from "../fixtures/mainnet-shape-host.js";

const TX = `0x${"7a".repeat(32)}` as Hex;
const COST = 80_000n * 5_000_000n + 1_000_000n;
const ZUSDC_84532 = KNOWN_NETWORKS.find((entry) => entry.network === SEPOLIA_NETWORK)!.assets[1]!;

/* ───────────────────────── 記録つきの代わり（env・transport・lock・listen） */

interface RecordingEnv {
  readonly env: NodeJS.ProcessEnv;
  /** 値を読んだ env の名前（`get` の順）。名前の一覧（`Object.keys`）は数えない。 */
  readonly reads: string[];
}
function recordingEnv(values: Record<string, string>): RecordingEnv {
  const reads: string[] = [];
  const env = new Proxy({ ...values } as NodeJS.ProcessEnv, {
    get(target, name, receiver) {
      if (typeof name === "string") reads.push(name);
      return Reflect.get(target, name, receiver) as unknown;
    },
  });
  return { env, reads };
}
const SECRET_ENV = [MAINNET_FACILITATOR_ENV.key, MAINNET_FACILITATOR_ENV.token, MAINNET_FACILITATOR_ENV.readinessToken, MAINNET_FACILITATOR_ENV.rpcUrl];

let listenSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  listenSpy = vi.spyOn(http.Server.prototype, "listen");
});
afterEach(() => {
  vi.restoreAllMocks();
});

const errorOf = async (work: () => Promise<unknown> | unknown): Promise<string | undefined> => {
  try {
    await work();
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
};

/** 何も読まれていない・何も起きていない（env の値・transport・lock・journal・送信・listen が全て 0）。 */
function expectUntouched(w: World, recorded: RecordingEnv, journalRows: number): void {
  expect(recorded.reads).toEqual([]);
  expect(w.stub.calls).toEqual([]);
  expect(w.locks).toBe(0);
  expect(w.journal.records.length).toBe(journalRows);
  expect(w.order).toEqual([]);
  expect(listenSpy).not.toHaveBeenCalled();
}

/* ═════════════════════════ 1. 84532 の組で本物の核が動く */

describe("84532 の組: 本物の核が合成の chain の上で受信・送信・receipt の結び付け・起動の復旧を通す", () => {
  test("settle: 1 回だけ送り（chain id 84532・宛先は 84532 の USDC）、receipt を結び付けて 200。印は 84532 と、その USDC（小文字）", async () => {
    const w = sepoliaWorld();
    const f = await sepoliaRun(w);
    expect(f.created.network).toBe(SEPOLIA_NETWORK);
    const reply = await f.settle(sepoliaBody());
    expect(broadcastsOf(w)).toBe(1);
    const raw = w.send.raws[0]!;
    expect(reply).toEqual({ status: 200, body: { success: true, transaction: txHashOf(raw), network: SEPOLIA_NETWORK, payer: FROM } });
    const tx = parseTransaction(raw);
    expect(tx.chainId).toBe(84532);
    expect(tx.to?.toLowerCase()).toBe(SEPOLIA_USDC.toLowerCase());
    expect(w.journal.records.map((r) => r.type)).toEqual(["gas_cap_init", "submit_intent", "submitted", "settled"]);
    // 印: 作る時の資産は組のもの（8453 の USDC ではない）。上限と方針は本番と同じ値。
    const mark = w.journal.records[0] as unknown as Record<string, unknown>;
    const productionMark = markRow(w.s) as unknown as Record<string, unknown>;
    expect(mark).toMatchObject({ network: SEPOLIA_NETWORK, asset: SEPOLIA_USDC.toLowerCase(), deploymentId: DEPLOYMENT_ID, capWei: productionMark["capWei"], policy: productionMark["policy"] });
    expect(mark["asset"]).not.toBe(MAINNET_USDC.toLowerCase());
    expect(rowsOf(w, "settled")[0]).toMatchObject({ key: sepoliaKeyOf(nonceOf(1)), hash: txHashOf(raw), blockHash: w.chain.head().hash, gasUsedWei: COST.toString(), via: "receipt" });
    expect(w.copy.value).toEqual(copyOf(w.journal.records));
    // 同じ支払いの 2 度目は journal から答えて送らない。
    expect((await f.settle(sepoliaBody())).status).toBe(200);
    expect(broadcastsOf(w)).toBe(1);
  });

  test("立て直し: 送った直後に止まった journal（意図だけ）→ 起動の復旧が finalized の自分の receipt を結び付けて `settled`（via startup）。送り直さない", async () => {
    const s = signer();
    const records = [sepoliaMarkRow(s), sepoliaSentIntent(1, 0, TX)];
    const w = sepoliaWorld({ records, s });
    w.oracle.accountNonce = 1n;
    w.send.receipts.set(TX, sepoliaReceiptOf(TX, s.address, w.chain, { hash: TX, authNonce: nonceOf(1_001) }));
    w.chain.tags.finalized = w.chain.head().number;
    w.r.balance = DEFAULT_BALANCE - COST;
    w.r.used = true;
    const f = await sepoliaRun(w);
    expect(w.events.find((e) => e["event"] === "recovered")).toMatchObject({ key: sepoliaKeyOf(nonceOf(1_001)), own: "settled", buyer: "paid_by_own_tx", buyerFinal: true });
    expect(rowsOf(w, "settled")).toHaveLength(1);
    expect(rowsOf(w, "settled")[0]).toMatchObject({ key: sepoliaKeyOf(nonceOf(1_001)), hash: TX, blockHash: w.chain.head().hash, gasUsedWei: COST.toString(), via: "startup" });
    expect(w.copy.value).toEqual(copyOf(w.journal.records));
    expect(f.created.facilitator.heldNetworks()).toEqual([]);
    expect(broadcastsOf(w)).toBe(0);
    // 古い形の照合（`resolved_at_startup`）は通っていない。
    expect(w.events.some((e) => e["event"] === "resolved_at_startup")).toBe(false);
  });

  test("8453 の組と同じふるまい: 準備の口・verify・settle の読み取りの列・書き込みの列・RPC の列・log の列が、8453 の核と 1 つも違わない", async () => {
    const script = async (w: World, f: ReturnType<typeof runningOf>, b: Record<string, unknown>): Promise<unknown> => {
      const ready = await f.ready(READY_TOKEN);
      const verify = await f.verify(b);
      const settle = await f.settle(b);
      return {
        ready: Object.values((ready.body as { networks: Record<string, unknown> }).networks),
        readyNetworks: Object.keys((ready.body as { networks: Record<string, unknown> }).networks).length,
        verify: { status: verify.status, isValid: (verify.body as Record<string, unknown>)["isValid"] },
        settle: { status: settle.status, success: (settle.body as Record<string, unknown>)["success"] },
        reads: w.r.calls,
        order: w.order,
        rpc: w.stub.methods(),
        rows: w.journal.records.map((r) => r.type),
        events: w.events.map((e) => e["event"]),
        held: f.created.facilitator.heldNetworks(),
      };
    };
    const base = world();
    const baseResult = await script(base, runningOf((await run(base)).created), body());
    const sepolia = sepoliaWorld();
    const sepoliaRunning = await sepoliaRun(sepolia);
    const sepoliaResult = await script(sepolia, sepoliaRunning, sepoliaBody());
    expect(sepoliaResult).toEqual(baseResult);
    // 準備の口は枠の network ちょうど 1 つ（testnet の形の準備の条件 `isReady` の答えで上書きしない）。
    expect(Object.keys(((await sepoliaRunning.ready(READY_TOKEN)).body as { networks: Record<string, unknown> }).networks)).toEqual([SEPOLIA_NETWORK]);
    expect((baseResult as { settle: unknown }).settle).toEqual({ status: 200, success: true });
  });

  test("84532 の表の、x402 で受けない資産（zUSDC）は 84532 の組でも受けない（`asset_not_in_table`、送信 0）", async () => {
    const w = sepoliaWorld();
    const f = await sepoliaRun(w);
    const reply = await f.settle(sepoliaBody({ asset: ZUSDC_84532.id, domain: ZUSDC_84532.domain! }));
    expect(reply.status).toBe(400);
    expect(JSON.stringify(reply.body)).toContain("asset_not_in_table");
    expect(broadcastsOf(w)).toBe(0);
  });

  test("額の上限は本番と同じ（承認した受信の上限 + 1 は `amount_out_of_range`）", async () => {
    const w = sepoliaWorld();
    const f = await sepoliaRun(w);
    const over = (BigInt(STAGE_A_APPROVED.limits.maxInboundAmount) + 1n).toString();
    const reply = await f.verify(sepoliaBody({ amount: over }));
    expect(JSON.stringify(reply.body)).toContain("amount_out_of_range");
    expect((await f.verify(sepoliaBody({ amount: STAGE_A_APPROVED.limits.maxInboundAmount }))).status).toBe(200);
  });
});

/* ═════════════════════════ 2. testnet の形の裏の復帰・古い照合は、84532 の組では動かない（b1 からの持ち越し） */

describe("84532 の組は mainnet の形のまま: 保留になっても、testnet の形の裏の復帰（`scheduleRecovery` → `reconcile`）を始めない", () => {
  /** 未解決の意図（receipt 無し・nonce は進んでいない）で起動し、network が保留になった配置。timer は全て捕まえる（自分では鳴らない）。 */
  async function heldScene(): Promise<{ readonly w: World; readonly f: Awaited<ReturnType<typeof sepoliaRun>>; readonly scheduled: Array<{ readonly fn: () => void; readonly ms: number }> }> {
    const s = signer();
    const records = [sepoliaMarkRow(s), sepoliaSentIntent(1, 0, TX)];
    const w = sepoliaWorld({ records, s });
    w.oracle.accountNonce = 0n;
    w.chain.tags.finalized = w.chain.head().number;
    const scheduled: Array<{ readonly fn: () => void; readonly ms: number }> = [];
    const f = await sepoliaRun(w, {
      timer: (fn, ms) => {
        scheduled.push({ fn, ms });
        return () => {};
      },
    });
    return { w, f, scheduled };
  }

  test("保留の後、裏の復帰の timer（15 秒）を 1 つも仕掛けない。捕まえた timer を全て鳴らしても、読み取り・行・log は増えず、保留のまま", async () => {
    const { w, f, scheduled } = await heldScene();
    expect(f.created.facilitator.heldNetworks()).toEqual([SEPOLIA_NETWORK]);
    expect(w.events.filter((e) => e["event"] === "network_held")).toHaveLength(1);
    expect(scheduled.filter((t) => t.ms === RECOVERY_INTERVAL_MS)).toEqual([]);
    // ここから先、古い形の照合が動けば「解ける」ように chain を整える（authorization は使用済み、一致する `Transfer` を持つ receipt）。
    const transfer: ReceiptView = {
      status: "success",
      blockNumber: LATEST - 5n,
      gasUsed: 80_000n,
      effectiveGasPrice: 5_000_000n,
      logs: [{ address: SEPOLIA_USDC, topics: [TRANSFER_TOPIC, topicOfAddress(FROM), topicOfAddress(ROUTER_PAYTO)], data: wordOfUint(AMOUNT) }] as unknown as ReceiptView["logs"],
    };
    w.r.used = true;
    w.r.usedLogs = [{ transactionHash: TX, blockNumber: LATEST - 5n }];
    w.r.readerReceipts.set(TX, transfer);
    const readsBefore = w.r.calls.length;
    const rpcBefore = w.stub.calls.length;
    for (let round = 0; round < 3; round += 1) {
      for (const timer of scheduled.splice(0)) timer.fn();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(w.r.calls.slice(readsBefore)).toEqual([]);
    expect(w.stub.calls.length).toBe(rpcBefore);
    expect(w.journal.records.map((r) => r.type)).toEqual(["gas_cap_init", "submit_intent"]);
    expect(w.events.some((e) => e["event"] === "resolved_at_startup" || (e["event"] === "recovered" && e["via"] !== undefined))).toBe(false);
    expect(f.created.facilitator.heldNetworks()).toEqual([SEPOLIA_NETWORK]);
    // 8453 の核と同じ: 保留の間の settle は 503 `network_held`、送らない。
    const reply = await f.settle(sepoliaBody({ nonce: nonceOf(5) }));
    expect(reply).toEqual({ status: 503, body: { success: false, errorReason: "network_held", network: SEPOLIA_NETWORK } });
    expect(broadcastsOf(w)).toBe(0);
  });

  test("対照: 同じ配置の 8453 の核も、裏の復帰の timer を仕掛けない（84532 の組は同じ）", async () => {
    const s = signer();
    const w = world({ records: [markRow(s), sentIntent(1, 0, TX)], s });
    w.oracle.accountNonce = 0n;
    w.chain.tags.finalized = w.chain.head().number;
    const scheduled: number[] = [];
    const f = await run(w, {
      timer: (_fn, ms) => {
        scheduled.push(ms);
        return () => {};
      },
    });
    expect(f.created.facilitator.heldNetworks()).toEqual([NETWORK]);
    expect(scheduled.filter((ms) => ms === RECOVERY_INTERVAL_MS)).toEqual([]);
  });
});

/* ═════════════════════════ 3. 組の検査（閉じた 2 つの組と値で比べる） */

describe("組は 1 組: 欄の余り・欠け・2 つの組の値の混ざり・すり替え・表の食い違いは、env を読む前に拒む", () => {
  const sepolia = BASE_SEPOLIA_SHAPE_CORE_FRAME;
  const frozen = (frame: Record<string, unknown>): MainnetCoreFrame => Object.freeze({ ...frame, ...(typeof frame["domain"] === "object" ? { domain: Object.freeze({ ...(frame["domain"] as object) }) } : {}) }) as unknown as MainnetCoreFrame;
  const productionFrame = frozen({ network: STAGE_A_APPROVED.network, chainId: 8453, asset: MAINNET_USDC, domain: { name: "USD Coin", version: "2" }, expectedImplementation: STAGE_A_APPROVED.usdc.expectedImplementation, networks: KNOWN_NETWORKS });
  const otherRowFlipped =Object.freeze(TEST_BASE_SEPOLIA_SHAPE_NETWORKS.map((entry) => (entry.network === "eip155:421614" ? Object.freeze({ ...entry, environment: "mainnet" as const }) : entry)));
  const assetRowChanged = Object.freeze(TEST_BASE_SEPOLIA_SHAPE_NETWORKS.map((entry) => (entry.network === SEPOLIA_NETWORK ? Object.freeze({ ...entry, assets: [{ id: SEPOLIA_USDC, decimals: 6, domain: { name: "USD Coin", version: "2" } }] }) : entry)));

  const BAD: ReadonlyArray<readonly [string, unknown]> = [
    ["余分な欄（上限の引き上げ）", frozen({ ...sepolia, maxAmount: 10n ** 12n })],
    ["余分な欄（gas の上限）", frozen({ ...sepolia, gas: { maxGasPriceWei: 10n ** 12n } })],
    ["余分な欄（除外の上書き）", frozen({ ...sepolia, excluded: [] })],
    ["余分な欄（本番の印）", frozen({ ...sepolia, production: true })],
    ["欄の欠け（表なし）", Object.freeze({ network: sepolia.network, chainId: sepolia.chainId, asset: sepolia.asset, domain: sepolia.domain, expectedImplementation: sepolia.expectedImplementation })],
    ["凍っていない object", { ...sepolia }],
    ["凍っていない domain", Object.freeze({ ...sepolia, domain: { ...sepolia.domain } })],
    ["domain の余分な欄", Object.freeze({ ...sepolia, domain: Object.freeze({ ...sepolia.domain, chainId: 84532 }) })],
    ["network の混ざり（8453 の network に 84532 の残り）", frozen({ ...sepolia, network: "eip155:8453" })],
    ["chain のすり替え（chain id 8453）", frozen({ ...sepolia, chainId: 8453 })],
    ["chain のすり替え（別の testnet）", frozen({ ...sepolia, network: "eip155:421614", chainId: 421614 })],
    ["資産のすり替え（8453 の USDC）", frozen({ ...sepolia, asset: MAINNET_USDC })],
    ["資産のすり替え（84532 の zUSDC）", frozen({ ...sepolia, asset: ZUSDC_84532.id })],
    ["資産の綴りの違い（小文字）", frozen({ ...sepolia, asset: SEPOLIA_USDC.toLowerCase() })],
    ["domain のすり替え（8453 の名前）", frozen({ ...sepolia, domain: { name: "USD Coin", version: "2" } })],
    ["domain のすり替え（版）", frozen({ ...sepolia, domain: { name: "USDC", version: "1" } })],
    ["実装のすり替え（8453 の実装）", frozen({ ...sepolia, expectedImplementation: STAGE_A_APPROVED.usdc.expectedImplementation })],
    ["実装のすり替え（前の合成の値）", frozen({ ...sepolia, expectedImplementation: "0x0000000000000000000000000000000000845320" })],
    ["表の食い違い（84532 の値に本番の表）", frozen({ ...sepolia, networks: KNOWN_NETWORKS })],
    ["表の食い違い（ほかの testnet の行も mainnet）", frozen({ ...sepolia, networks: otherRowFlipped })],
    ["表の食い違い（84532 の行の資産の domain）", frozen({ ...sepolia, networks: assetRowChanged })],
    ["表の食い違い（凍っていない写し）", frozen({ ...sepolia, networks: [...TEST_BASE_SEPOLIA_SHAPE_NETWORKS] })],
    ["表の食い違い（空）", frozen({ ...sepolia, networks: Object.freeze([]) })],
    ["本番の値に 84532 の表", frozen({ network: STAGE_A_APPROVED.network, chainId: 8453, asset: MAINNET_USDC, domain: { name: "USD Coin", version: "2" }, expectedImplementation: STAGE_A_APPROVED.usdc.expectedImplementation, networks: TEST_BASE_SEPOLIA_SHAPE_NETWORKS })],
    ["getter の欄", Object.freeze(Object.defineProperty({ ...sepolia }, "network", { enumerable: true, get: () => SEPOLIA_NETWORK }))],
    ["class の instance", Object.freeze(Object.assign(Object.create({ inherited: true }) as object, sepolia))],
    ["undefined", undefined],
    ["文字列", "base-sepolia-shape"],
  ];

  test.each(BAD)("%s → 核は組として受けない", (_label, bad) => {
    expect(() => knownCoreFrameOf(bad)).toThrow(/^core frame: not one of the known frames/);
  });

  test.each(BAD)("%s → 入口は env・transport・lock・journal・listen に触れずに拒む", async (_label, bad) => {
    const w = sepoliaWorld();
    const recorded = recordingEnv(sepoliaEnv(w.s));
    const message = await errorOf(() => createMainnetFacilitatorWithCoreFrame(sepoliaEntryOptionsOf(w, { env: recorded.env }), bad as MainnetCoreFrame));
    expect(message).toMatch(/^core frame: not one of the known frames/);
    expectUntouched(w, recorded, 0);
  });

  test("閉じた組はちょうど 2 つ: 84532 の組（試験の束から作ったもの）と、本番の値の組だけが通る。本番の組は `production`", () => {
    const sepoliaKnown = knownCoreFrameOf(sepolia);
    expect(sepoliaKnown.production).toBe(false);
    expect(sepoliaKnown.frame).toEqual(sepolia);
    expect(sepoliaKnown.frame).not.toBe(sepolia);
    expect(sepoliaKnown.excluded.includes(SEPOLIA_NETWORK)).toBe(false);
    expect(sepoliaKnown.excluded.includes("eip155:421614")).toBe(true);
    // 合った後に使う表は核の自分のもの（渡した配列ではない）。
    expect(sepoliaKnown.frame.networks).not.toBe(sepolia.networks);
    const production = knownCoreFrameOf(productionFrame);
    expect(production.production).toBe(true);
    expect(production.excluded.includes(SEPOLIA_NETWORK)).toBe(true);
    // 84532 の束の値は P-T14a で読んだ実装。
    expect(TEST_BASE_SEPOLIA_IMPLEMENTATION).toBe("0xd74cc5d436923b8ba2c179b4bca2841d8a52c5b5");
    expect(SEPOLIA_CONSTANTS.mainnetShape!.usdc.expectedImplementation).toBe(TEST_BASE_SEPOLIA_IMPLEMENTATION);
  });

  test("返る組の除外は変えられない（凍った配列。Set の口は無い）。どちらの組も、自分の選ぶ network を除外していない", () => {
    for (const known of [knownCoreFrameOf(sepolia), knownCoreFrameOf(productionFrame)]) {
      const excluded = known.excluded as unknown as string[] & { add?: unknown; delete?: unknown; clear?: unknown };
      expect(Array.isArray(excluded)).toBe(true);
      expect(Object.isFrozen(excluded)).toBe(true);
      expect(excluded.add).toBeUndefined();
      expect(excluded.delete).toBeUndefined();
      expect(excluded.clear).toBeUndefined();
      const before = [...excluded];
      expect(() => excluded.push(known.frame.network)).toThrow(TypeError);
      expect(() => excluded.splice(0, excluded.length)).toThrow(TypeError);
      expect(() => {
        "use strict";
        excluded[0] = "eip155:1";
      }).toThrow(TypeError);
      expect([...known.excluded]).toEqual(before);
      // 組そのもの・その中の値も凍っている。
      expect(Object.isFrozen(known)).toBe(true);
      expect(Object.isFrozen(known.frame)).toBe(true);
      expect(Object.isFrozen(known.frame.domain)).toBe(true);
      expect(Object.isFrozen(known.frame.networks)).toBe(true);
      // 自分の選ぶ network は除外に無い（核の `known.excluded` の検査が、正しい組を拒まないこと）。
      expect(known.excluded.includes(known.frame.network)).toBe(false);
      expect(before.length).toBeGreaterThan(0);
    }
    // 2 度呼んでも同じ組（呼ぶ側の変更が次の呼び出しに残らない）。
    expect(knownCoreFrameOf(sepolia)).toBe(knownCoreFrameOf(sepolia));
  });

  test("表の行は、素の値だけ（getter・class の instance の行は、値が同じに見えても受けない。読む時に getter を呼ばない）", () => {
    let getterCalls = 0;
    const withGetterRow = Object.freeze(
      TEST_BASE_SEPOLIA_SHAPE_NETWORKS.map((entry) =>
        entry.network === SEPOLIA_NETWORK
          ? Object.freeze(
              Object.defineProperty({ ...entry }, "environment", {
                enumerable: true,
                get: () => {
                  getterCalls += 1;
                  return "mainnet";
                },
              }),
            )
          : entry,
      ),
    );
    expect(JSON.stringify(withGetterRow)).toBe(JSON.stringify(TEST_BASE_SEPOLIA_SHAPE_NETWORKS));
    getterCalls = 0;
    expect(() => knownCoreFrameOf(frozen({ ...sepolia, networks: withGetterRow }))).toThrow(/^core frame: not one of the known frames/);
    expect(getterCalls).toBe(0);
    class Row {
      constructor(source: object) {
        Object.assign(this, source);
      }
    }
    const withInstanceRow = Object.freeze(TEST_BASE_SEPOLIA_SHAPE_NETWORKS.map((entry) => (entry.network === SEPOLIA_NETWORK ? new Row(entry) : entry)));
    expect(JSON.stringify(withInstanceRow)).toBe(JSON.stringify(TEST_BASE_SEPOLIA_SHAPE_NETWORKS));
    expect(() => knownCoreFrameOf(frozen({ ...sepolia, networks: withInstanceRow }))).toThrow(/^core frame: not one of the known frames/);
    const withToJson = Object.freeze(TEST_BASE_SEPOLIA_SHAPE_NETWORKS.map((entry) => (entry.network === SEPOLIA_NETWORK ? { network: "eip155:1", toJSON: () => entry } : entry)));
    expect(() => knownCoreFrameOf(frozen({ ...sepolia, networks: withToJson }))).toThrow(/^core frame: not one of the known frames/);
    // 対照: 値が同じ素の写し（行は凍っていなくてよい。合った後は核の自分の表を使う）は通る。
    const plainCopy = Object.freeze(JSON.parse(JSON.stringify(TEST_BASE_SEPOLIA_SHAPE_NETWORKS)) as unknown[]);
    expect(knownCoreFrameOf(frozen({ ...sepolia, networks: plainCopy })).frame.networks).not.toBe(plainCopy);
  });
});

/* ═════════════════════════ 4. 束と組の食い違い・上限の引き上げ（84532 の factory） */

describe("84532 の factory は、組と全ての値が同じ束だけを受ける（上限・gas の値も承認した値のまま）", () => {
  const shape = SEPOLIA_CONSTANTS.mainnetShape!;
  const bundleOf = (patch: Record<string, unknown>): DeploymentConstants => Object.freeze({ id: "test-only-mismatch", mainnetShape: Object.freeze({ ...shape, ...patch }) }) as DeploymentConstants;

  test.each([
    ["8453 の試験の束", TEST_MAINNET_SHAPE_CONSTANTS],
    ["network だけ 8453", bundleOf({ network: "eip155:8453" })],
    ["chain id だけ 8453", bundleOf({ chainId: 8453 })],
    ["資産が 8453 の USDC", bundleOf({ usdc: { ...shape.usdc, asset: MAINNET_USDC } })],
    ["資産の綴りが小文字", bundleOf({ usdc: { ...shape.usdc, asset: SEPOLIA_USDC.toLowerCase() } })],
    ["domain が 8453 の名前", bundleOf({ usdc: { ...shape.usdc, domain: { name: "USD Coin", version: "2" } } })],
    ["実装が 8453 の値", bundleOf({ usdc: { ...shape.usdc, expectedImplementation: STAGE_A_APPROVED.usdc.expectedImplementation } })],
    ["実装が前の合成の値", bundleOf({ usdc: { ...shape.usdc, expectedImplementation: "0x0000000000000000000000000000000000845320" } })],
    ["受信の上限の引き上げ", bundleOf({ limits: { ...shape.limits, maxInboundAmount: "1000000000" } })],
    ["上流の上限の引き上げ", bundleOf({ limits: { ...shape.limits, maxUpstreamAmount: "1000000000" } })],
    ["gas の累計の上限の引き上げ", bundleOf({ gas: { ...shape.gas, maxCumulativeSpendWei: shape.gas.maxCumulativeSpendWei * 10n } })],
    ["gas の値段の上限の引き上げ", bundleOf({ gas: { ...shape.gas, maxGasPriceWei: shape.gas.maxGasPriceWei * 10n } })],
    ["入れた額の枠の引き上げ", bundleOf({ gas: { ...shape.gas, maxFundedWei: shape.gas.maxFundedWei * 10n } })],
  ])("%s → `mainnet_bundle_mismatch`（env・transport・lock・journal・listen に触れない）", async (_label, constants) => {
    const w = sepoliaWorld();
    const recorded = recordingEnv(sepoliaEnv(w.s));
    const message = await errorOf(() => createBaseSepoliaShapeFacilitatorForTest({ ...sepoliaEntryOptionsOf(w, { env: recorded.env }), constants }));
    expect(message).toBe("mainnet_bundle_mismatch");
    expectUntouched(w, recorded, 0);
  });

  test("env の network が束と違う（8453・混ざり）→ 鍵を読む前に `mainnet_mixed_with_testnet`", async () => {
    for (const networks of ["eip155:8453", `${SEPOLIA_NETWORK},eip155:8453`, "eip155:421614"]) {
      const w = sepoliaWorld();
      const recorded = recordingEnv({ ...sepoliaEnv(w.s), [MAINNET_FACILITATOR_ENV.networks]: networks });
      const message = await errorOf(() => createBaseSepoliaShapeFacilitatorForTest(sepoliaEntryOptionsOf(w, { env: recorded.env })));
      expect(message, networks).toBe("mainnet_mixed_with_testnet");
      for (const name of SECRET_ENV) expect(recorded.reads).not.toContain(name);
      expect(w.stub.calls).toEqual([]);
      expect(w.locks).toBe(0);
    }
  });

  test("chain のすり替え（合成の chain が chain id 8453 と答える）→ 起動の確かめで止まる（`preflight_chain_id`、listen 0・送信 0・journal 0）", async () => {
    const w = sepoliaWorld();
    w.stub.override((call) => (call.method === "eth_chainId" ? { result: "0x2105" } : undefined));
    expect(await errorOf(() => startBaseSepoliaShapeFacilitatorForTest({ ...sepoliaEntryOptionsOf(w), listenPortForTest: 0 }))).toBe("preflight_chain_id");
    expect(listenSpy).not.toHaveBeenCalled();
    expect(broadcastsOf(w)).toBe(0);
    expect(w.journal.records).toEqual([]);
  });

  test("domain だけのすり替え（chain id・実装・proxy の形は 84532 の正しい値で、`DOMAIN_SEPARATOR()` だけが 8453 の USDC のもの）→ `preflight_domain`（journal 0・送信 0）", async () => {
    const w = sepoliaWorld();
    let answered = 0;
    w.stub.override((call) => {
      const first = (call.params as unknown[])[0] as { data?: unknown } | undefined;
      if (call.method !== "eth_call" || first?.data !== "0x3644e515") return undefined;
      answered += 1;
      return { result: STUB_DOMAIN_SEPARATOR };
    });
    expect(await errorOf(() => createBaseSepoliaShapeFacilitatorForTest(sepoliaEntryOptionsOf(w)))).toBe("preflight_domain");
    expect(answered).toBe(1);
    expect(w.journal.records).toEqual([]);
    expect(broadcastsOf(w)).toBe(0);
    // 対照: 差し替えなしの同じ配置は起動する。
    const good = sepoliaWorld();
    const created = await createBaseSepoliaShapeFacilitatorForTest(sepoliaEntryOptionsOf(good));
    await created.close();
  });

  test("実装のすり替え（8453 の USDC の形の chain。実装の確かめが先に止める）→ `preflight_implementation`", async () => {
    // 8453 の部品の chain（実装と domain は Base mainnet の USDC）に、chain id だけ 84532 と答えさせる。
    const base = world();
    base.stub.override((call) => (call.method === "eth_chainId" ? { result: "0x14a34" } : undefined));
    const w = sepoliaWorld();
    const options = { ...sepoliaEntryOptionsOf(w), transportOf: () => base.stub.transport() };
    expect(await errorOf(() => createBaseSepoliaShapeFacilitatorForTest(options))).toBe("preflight_implementation");
    expect(w.journal.records).toEqual([]);
    expect(broadcastsOf(base)).toBe(0);
  });
});

/* ═════════════════════════ 5. 核の入口（組を受ける中継）の検査 */

describe("核: 本番でない組は mainnet の形の枠と一緒の時だけ。network の混ざり・表の上書き・枠の余分な欄を拒む", () => {
  function coreOptions(w: World, patch: Partial<EvmFacilitatorOptions> = {}): EvmFacilitatorOptions {
    const io = {
      reader: w.r.io.reader,
      verify: w.r.io.verify,
      maxLogRange: w.r.io.maxLogRange,
      maxFeePerGas: 1n,
      gasCap: 1n,
      maxSettleGas: 1n,
      writer: { address: w.s.address as Hex, transferWithAuthorization: () => Promise.reject(new Error("send_closed")) },
    };
    return {
      networks: [SEPOLIA_NETWORK],
      chains: new Map([[SEPOLIA_NETWORK, io], ["eip155:8453", io], ["eip155:421614", io]]),
      journal: w.journal,
      payToAllowlist: [ROUTER_PAYTO],
      clock: { now: () => NOW_MS },
      frame: { kind: "mainnet", ready: () => true },
      ...patch,
    } as EvmFacilitatorOptions;
  }

  test("84532 の組 + 枠 + 84532 だけ → 組める（対照）", () => {
    expect(() => createEvmFacilitatorWithCoreFrame(coreOptions(sepoliaWorld()), BASE_SEPOLIA_SHAPE_CORE_FRAME)).not.toThrow();
  });

  test.each([
    ["8453 だけ", ["eip155:8453"]],
    ["84532 と 8453 の混ざり", [SEPOLIA_NETWORK, "eip155:8453"]],
    ["84532 とほかの testnet の混ざり", [SEPOLIA_NETWORK, "eip155:421614"]],
    ["ほかの testnet だけ", ["eip155:421614"]],
    ["空", []],
  ])("84532 の組 + network が %s → 拒む", (_label, networks) => {
    expect(() => createEvmFacilitatorWithCoreFrame(coreOptions(sepoliaWorld(), { networks }), BASE_SEPOLIA_SHAPE_CORE_FRAME)).toThrow(/^mainnet frame: the networks must be exactly/);
  });

  test("84532 の組 + 枠なし（testnet の核）→ 拒む。84532 の組 + 表の上書き → 拒む", () => {
    const w = sepoliaWorld();
    const { frame: _frame, ...withoutFrame } = coreOptions(w);
    expect(() => createEvmFacilitatorWithCoreFrame(withoutFrame as EvmFacilitatorOptions, BASE_SEPOLIA_SHAPE_CORE_FRAME)).toThrow(/^core frame: a non-production frame needs the mainnet frame/);
    for (const knownNetworks of [KNOWN_NETWORKS, TEST_BASE_SEPOLIA_SHAPE_NETWORKS]) {
      expect(() => createEvmFacilitatorWithCoreFrame(coreOptions(w, { knownNetworks }), BASE_SEPOLIA_SHAPE_CORE_FRAME)).toThrow(/^core frame: a non-production frame needs the mainnet frame/);
    }
  });

  test("中継は枠と表の上書きを 1 度だけ読み、確かめた値をそのまま使う（2 度目に違う値を返す accessor で、確かめと使う値をずらせない）", () => {
    const base = coreOptions(sepoliaWorld());
    const { frame: goodFrame, ...rest } = base;
    const tricky = (frameOf: (read: number) => unknown, tableOf: (read: number) => unknown): { readonly options: EvmFacilitatorOptions; readonly reads: { frame: number; table: number } } => {
      const reads = { frame: 0, table: 0 };
      const options = Object.defineProperties({ ...rest }, {
        frame: { enumerable: true, get: () => frameOf((reads.frame += 1)) },
        knownNetworks: { enumerable: true, get: () => tableOf((reads.table += 1)) },
      }) as EvmFacilitatorOptions;
      return { options, reads };
    };
    // (a) 1 度目は正しい枠・表の上書きなし、2 度目からは枠なし・本番の表: 1 度目の値で組み、2 度目を読まない。
    const a = tricky((read) => (read === 1 ? goodFrame : undefined), (read) => (read === 1 ? undefined : KNOWN_NETWORKS));
    expect(() => createEvmFacilitatorWithCoreFrame(a.options, BASE_SEPOLIA_SHAPE_CORE_FRAME)).not.toThrow();
    expect(a.reads).toEqual({ frame: 1, table: 1 });
    // (b) 1 度目は枠なし、2 度目からは正しい枠: 拒む（1 度目の値で決める）。
    const b = tricky((read) => (read === 1 ? undefined : goodFrame), () => undefined);
    expect(() => createEvmFacilitatorWithCoreFrame(b.options, BASE_SEPOLIA_SHAPE_CORE_FRAME)).toThrow(/^core frame: a non-production frame needs the mainnet frame/);
    expect(b.reads.frame).toBe(1);
    // (c) 1 度目は表の上書きあり、2 度目からは無し: 拒む。
    const c = tricky(() => goodFrame, (read) => (read === 1 ? TEST_BASE_SEPOLIA_SHAPE_NETWORKS : undefined));
    expect(() => createEvmFacilitatorWithCoreFrame(c.options, BASE_SEPOLIA_SHAPE_CORE_FRAME)).toThrow(/^core frame: a non-production frame needs the mainnet frame/);
    expect(c.reads.table).toBe(1);
    // (d) 1 度目は正しい枠、2 度目からは余分な欄のある枠: 1 度目の枠だけを使う（2 度目を読まない）。
    const d = tricky((read) => (read === 1 ? goodFrame : { kind: "mainnet", ready: () => true, network: "eip155:8453" }), () => undefined);
    expect(() => createEvmFacilitatorWithCoreFrame(d.options, BASE_SEPOLIA_SHAPE_CORE_FRAME)).not.toThrow();
    expect(d.reads).toEqual({ frame: 1, table: 1 });
  });

  test("本番の入口 `createEvmFacilitator` は組を選べない: 84532 の network・84532 を mainnet にした表・枠の余分な欄（network・組）のどれでも拒む", () => {
    const w = sepoliaWorld();
    // 84532 の network（本番の表では testnet）。
    expect(() => createEvmFacilitator(coreOptions(w))).toThrow(/^mainnet frame: the networks must be exactly/);
    // 表を差し替えて 84532 を mainnet に見せても、本番の組の network（8453）ではなく、除外（自前の facilitator の testnet）にも当たる。
    expect(() => createEvmFacilitator(coreOptions(w, { knownNetworks: TEST_BASE_SEPOLIA_SHAPE_NETWORKS }))).toThrow(/^mainnet frame: the networks must be exactly/);
    // 枠の余分な欄で network・組を選べない。
    for (const extra of [{ network: SEPOLIA_NETWORK }, { coreFrame: BASE_SEPOLIA_SHAPE_CORE_FRAME }, { chainId: 84532 }, { asset: SEPOLIA_USDC }, { maxAmount: 10n ** 12n }, { networks: TEST_BASE_SEPOLIA_SHAPE_NETWORKS }]) {
      const frame = { kind: "mainnet", ready: () => true, ...extra } as unknown as NonNullable<EvmFacilitatorOptions["frame"]>;
      expect(() => createEvmFacilitator(coreOptions(w, { frame })), JSON.stringify(Object.keys(extra))).toThrow(/^mainnet frame: only kind and ready may be given/);
      expect(() => createEvmFacilitatorWithCoreFrame(coreOptions(w, { frame }), BASE_SEPOLIA_SHAPE_CORE_FRAME), JSON.stringify(Object.keys(extra))).toThrow(/^mainnet frame: only kind and ready may be given/);
    }
    // 2 つ目の引数は無い（渡しても使われない: 関数は 1 つの引数だけを読む）。
    expect(createEvmFacilitator.length).toBe(1);
    expect(() => (createEvmFacilitator as unknown as (o: EvmFacilitatorOptions, f: unknown) => unknown)(coreOptions(w), BASE_SEPOLIA_SHAPE_CORE_FRAME)).toThrow(/^mainnet frame: the networks must be exactly/);
  });
});

/* ═════════════════════════ 6. 本番の道は 84532 の束を拒む（鍵の読み取り 0・listen 0・送信 0） */

describe("本番の道（組を渡さない入口・停止中の道具・testnet の実行ファイル）は、84532 の束と試験の道を選べない", () => {
  test.each([
    ["createMainnetFacilitatorForTest", (o: Parameters<typeof createMainnetFacilitatorForTest>[0]) => createMainnetFacilitatorForTest(o)],
    ["startMainnetFacilitatorForTest", (o: Parameters<typeof createMainnetFacilitatorForTest>[0]) => startMainnetFacilitatorForTest({ ...o, listenPortForTest: 0 })],
  ])("%s に 84532 の束 → `mainnet_bundle_mismatch`。env の値の読み取り 0・transport 0・lock 0・journal 0・listen 0・送信 0", async (_label, entry) => {
    const w = sepoliaWorld();
    const recorded = recordingEnv(sepoliaEnv(w.s));
    expect(await errorOf(() => entry(sepoliaEntryOptionsOf(w, { env: recorded.env })))).toBe("mainnet_bundle_mismatch");
    expectUntouched(w, recorded, 0);
    expect(broadcastsOf(w)).toBe(0);
  });

  test("本番の入口は 2 つ目の引数（組）を読まない: 84532 の組を足して呼んでも、84532 の束は `mainnet_bundle_mismatch` のまま", async () => {
    const w = sepoliaWorld();
    const recorded = recordingEnv(sepoliaEnv(w.s));
    expect(createMainnetFacilitatorForTest.length).toBe(1);
    expect(startMainnetFacilitatorForTest.length).toBe(1);
    const smuggle = createMainnetFacilitatorForTest as unknown as (o: unknown, frame: unknown) => Promise<unknown>;
    expect(await errorOf(() => smuggle(sepoliaEntryOptionsOf(w, { env: recorded.env }), BASE_SEPOLIA_SHAPE_CORE_FRAME))).toBe("mainnet_bundle_mismatch");
    // 選択肢の余分な欄でも選べない。
    const extra = { ...sepoliaEntryOptionsOf(w, { env: recorded.env }), coreFrame: BASE_SEPOLIA_SHAPE_CORE_FRAME, frame: BASE_SEPOLIA_SHAPE_CORE_FRAME, knownNetworks: TEST_BASE_SEPOLIA_SHAPE_NETWORKS };
    expect(await errorOf(() => createMainnetFacilitatorForTest(extra))).toBe("mainnet_bundle_mismatch");
    expectUntouched(w, recorded, 0);
  });

  test("8453 の束の本番の入口は、env で 84532 を選べない: network の env が 84532 → 鍵を読む前に拒む。試験の env の名前は知らない env として拒むか、無視する", async () => {
    // (a) mainnet の形の network の env に 84532。
    const a = world();
    const envA = recordingEnv({ ...sepoliaEnv(a.s) });
    expect(await errorOf(() => createMainnetFacilitatorForTest({ ...entryOptionsOf(a), env: envA.env }))).toBe("mainnet_mixed_with_testnet");
    for (const name of SECRET_ENV) expect(envA.reads).not.toContain(name);
    expect(a.stub.calls).toEqual([]);
    // (b) `EVM_FACILITATOR_MAINNET_` で始まる、組・束を選ぶつもりの名前 → 知らない env。
    for (const name of ["EVM_FACILITATOR_MAINNET_CORE_FRAME", "EVM_FACILITATOR_MAINNET_BUNDLE", "EVM_FACILITATOR_MAINNET_CHAIN_ID", "EVM_FACILITATOR_MAINNET_ASSET"]) {
      const b = world();
      const envB = recordingEnv({ ...(entryOptionsOf(b).env as Record<string, string>), [name]: "84532" });
      expect(await errorOf(() => createMainnetFacilitatorForTest({ ...entryOptionsOf(b), env: envB.env })), name).toBe("mainnet_env_unknown");
      for (const secret of SECRET_ENV) expect(envB.reads).not.toContain(secret);
      expect(b.stub.calls).toEqual([]);
    }
    // (c) 試験の harness の env の名前（束の選択）は、入口が読まない: 核は 8453 のまま。
    const c = world();
    const envC = recordingEnv({ ...(entryOptionsOf(c).env as Record<string, string>), MAINNET_SHAPE_TEST_BUNDLE: "84532", MAINNET_SHAPE_TEST_FACILITATOR: "real" });
    const created = await createMainnetFacilitatorForTest({ ...entryOptionsOf(c), env: envC.env });
    expect(created.network).toBe(NETWORK);
    expect(envC.reads.filter((name) => name.startsWith("MAINNET_SHAPE_TEST_"))).toEqual([]);
    await created.close();
  });

  describe("停止中の道具", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), "shape-84532-tools-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const outOf = (): { readonly out: { stdout(text: string): void; stderr(text: string): void }; readonly stdout: string[]; readonly stderr: string[] } => {
      const stdout: string[] = [];
      const stderr: string[] = [];
      return { out: { stdout: (text) => void stdout.push(text), stderr: (text) => void stderr.push(text) }, stdout, stderr };
    };

    test("`resolve` の入口に 84532 の束 → `mainnet_bundle_mismatch`。env の値の読み取り 0・lock 0・journal の読み書き 0・控えの読み書き 0", async () => {
      const s = signer();
      const records = [sepoliaMarkRow(s), sepoliaSentIntent(1, 0, TX)];
      const w = sepoliaWorld({ records, s });
      const recorded = recordingEnv(sepoliaEnv(s));
      const o = outOf();
      const code = await runMainnetResolveForTest(["--key", sepoliaKeyOf(nonceOf(1_001)), "--gas-used-wei", "0", "--reason", "never broadcast"], {
        constants: SEPOLIA_CONSTANTS,
        env: recorded.env,
        journal: w.journal,
        copy: w.copy,
        deploymentId: DEPLOYMENT_ID,
        lock: () => {
          w.locks += 1;
          return { release: () => {} };
        },
        out: o.out,
      });
      expect(code).toBe(1);
      expect(o.stderr).toEqual(["evm-facilitator-mainnet: mainnet_bundle_mismatch\n"]);
      expect(o.stdout).toEqual([]);
      expectUntouched(w, recorded, 2);
      expect(w.copy.writes).toEqual([]);
    });

    test("`raise-cap` の入口に 84532 の束 → `mainnet_bundle_mismatch`。env の値の読み取り 0・transport 0・lock 0・journal の読み書き 0", async () => {
      const s = signer();
      const records = [sepoliaMarkRow(s)];
      const w = sepoliaWorld({ records, s });
      const recorded = recordingEnv(sepoliaEnv(s));
      const o = outOf();
      let transports = 0;
      const code = await runMainnetRaiseCapForTest(["--add-wei", "1", "--add-funded-wei", "1", "--reason", "top up"], {
        constants: SEPOLIA_CONSTANTS,
        env: recorded.env,
        transportOf: () => {
          transports += 1;
          return w.stub.transport();
        },
        journal: w.journal,
        copy: w.copy,
        deploymentId: DEPLOYMENT_ID,
        lock: () => {
          w.locks += 1;
          return { release: () => {} };
        },
        out: o.out,
      });
      expect(code).toBe(1);
      expect(o.stderr).toEqual(["evm-facilitator-mainnet: mainnet_bundle_mismatch\n"]);
      expect(transports).toBe(0);
      expectUntouched(w, recorded, 1);
      expect(w.copy.writes).toEqual([]);
    });

    test.each([["resolve", ["--key", "k", "--gas-used-wei", "0", "--reason", "never broadcast"]], ["raise-cap", ["--add-wei", "1", "--reason", "top up"]]] as const)(
      "コマンドの入口（`runMainnetToolCli`）の `%s` に 84532 の束 → `mainnet_bundle_mismatch`。鍵・token・RPC の env を読まず、journal・控え・lock のファイルを変えない",
      async (tool, args) => {
        const s = signer();
        const journalFile = path.join(dir, "journal.ndjson");
        const checkpoint = path.join(dir, "checkpoint.json");
        const rows = [sepoliaMarkRow(s), sepoliaSentIntent(1, 0, TX)];
        const text = `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`;
        writeFileSync(journalFile, text);
        writeFileSync(checkpoint, JSON.stringify(copyOf(rows)));
        const recorded = recordingEnv({ ...sepoliaEnv(s), [MAINNET_FACILITATOR_ENV.journal]: journalFile, [MAINNET_FACILITATOR_ENV.checkpoint]: checkpoint, [MAINNET_FACILITATOR_ENV.deploymentId]: DEPLOYMENT_ID });
        const o = outOf();
        let transports = 0;
        const code = await runMainnetToolCli([tool, ...args], recorded.env, o.out, {
          constants: SEPOLIA_CONSTANTS,
          transportOf: () => {
            transports += 1;
            throw new Error("no transport");
          },
        });
        expect(code).toBe(1);
        expect(o.stderr).toEqual(["evm-facilitator-mainnet: mainnet_bundle_mismatch\n"]);
        for (const name of [...SECRET_ENV, MAINNET_FACILITATOR_ENV.networks, MAINNET_FACILITATOR_ENV.expectedSigner]) expect(recorded.reads).not.toContain(name);
        expect(transports).toBe(0);
        expect(readFileSync(journalFile, "utf8")).toBe(text);
        expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toEqual(copyOf(rows));
        expect(listenSpy).not.toHaveBeenCalled();
      },
    );

    test("コマンドの入口は、引数で束・network を選べない（本番の束のまま: env を 1 つも読む前に本番の拒否）", async () => {
      for (const argv of [
        ["resolve", "--network", SEPOLIA_NETWORK, "--key", "k", "--gas-used-wei", "0", "--reason", "x"],
        ["raise-cap", "--network", SEPOLIA_NETWORK, "--add-wei", "1", "--reason", "x"],
        ["--bundle", "84532", "resolve"],
        ["--core-frame", "base-sepolia-shape", "raise-cap"],
      ]) {
        const recorded = recordingEnv({ ...sepoliaEnv(signer()), MAINNET_SHAPE_TEST_BUNDLE: "84532" });
        const o = outOf();
        expect(await runMainnetToolCli(argv, recorded.env, o.out), argv.join(" ")).toBe(1);
        expect(o.stderr).toEqual([`evm-facilitator-mainnet: ${FACILITATOR_MAINNET_REFUSAL}\n`]);
        expect(recorded.reads).toEqual([]);
      }
    });

    test("testnet の実行ファイル（`runCli`）は、mainnet の形の env（84532 の network）を鍵を読む前に拒む: lock 0・chain の I/O 0・journal 0・listen 0", async () => {
      const s = signer();
      const recorded = recordingEnv({
        ...sepoliaEnv(s),
        EVM_FACILITATOR_KEY: s.key,
        EVM_FACILITATOR_TOKEN: "t".repeat(40),
        EVM_FACILITATOR_NETWORKS: SEPOLIA_NETWORK,
        EVM_FACILITATOR_PAYTO_ALLOWLIST: ROUTER_PAYTO,
        EVM_FACILITATOR_GAS_CAP_84532: "1000000000000000",
        EVM_FACILITATOR_JOURNAL: path.join(dir, "testnet-journal.ndjson"),
        EVM_FACILITATOR_PORT: "1",
      });
      const o = outOf();
      const touched: string[] = [];
      const code = await runCli(recorded.env, o.out, {
        lock: () => {
          touched.push("lock");
          return { release: () => {} };
        },
        chainIoOf: async () => {
          touched.push("chainIo");
          throw new Error("no chain io");
        },
        journalOf: () => {
          touched.push("journal");
          throw new Error("no journal");
        },
      });
      expect(code).toBe(1);
      expect(o.stderr).toEqual([`evm-facilitator: ${FACILITATOR_MAINNET_REFUSAL}\n`]);
      expect(touched).toEqual([]);
      for (const name of [...SECRET_ENV, "EVM_FACILITATOR_KEY", "EVM_FACILITATOR_TOKEN"]) expect(recorded.reads).not.toContain(name);
      expect(listenSpy).not.toHaveBeenCalled();
    });
  });
});

/* ═════════════════════════ 7. journal は束をまたいで再生できない。印だけを壊した journal も拒む */

describe("journal: 束をまたいだ再生と、印だけを壊した journal を拒む（送信 0・行 0）", () => {
  const startError = (work: () => Promise<unknown>): Promise<string | undefined> => errorOf(work);

  test("8453 の journal（印と控え）を 84532 の組で開く → 起動しない。逆（84532 の journal を 8453 の核で開く）も起動しない", async () => {
    const s = signer();
    const baseRecords = [markRow(s)];
    const crossed = sepoliaWorld({ records: baseRecords, s });
    const crossedError = await startError(() => sepoliaRun(crossed));
    // 最初に落ちるのは、行の network の検査（印の照合より前。chain を読む前）。
    expect(crossedError).toBe("journal_network_mismatch");
    expect(crossed.journal.records).toEqual(baseRecords);
    expect(crossed.copy.writes).toEqual([]);
    expect(broadcastsOf(crossed)).toBe(0);

    const sepoliaRecords = [sepoliaMarkRow(s)];
    const reverse = world({ records: sepoliaRecords, s });
    const reverseError = await startError(() => run(reverse));
    expect(reverseError).toBe("journal_network_mismatch");
    expect(reverse.journal.records).toEqual(sepoliaRecords);
    expect(reverse.copy.writes).toEqual([]);
    expect(broadcastsOf(reverse)).toBe(0);
    // 2 つの向きの理由は同じ（同じ 1 つの検査）。
    expect(crossedError).toBe(reverseError);
  });

  test("意図・送信の記録（`submitted`）・結果（`settled`）のある journal も、束をまたいでは開けない（どちらの向きも `journal_network_mismatch`。行・控え・送信は増えない）", async () => {
    // 自分の束で 1 件を決済し終えた journal（印・意図・`submitted`・`settled`）を、それぞれ作る。
    const s = signer();
    const baseWorld = world({ s });
    expect((await (await run(baseWorld)).settle(body())).status).toBe(200);
    const base = [...baseWorld.journal.records];
    const sepoliaSource = sepoliaWorld({ s });
    expect((await (await sepoliaRun(sepoliaSource)).settle(sepoliaBody())).status).toBe(200);
    const sepolia = [...sepoliaSource.journal.records];
    for (const rows of [base, sepolia]) expect(rows.map((r) => r.type)).toEqual(["gas_cap_init", "submit_intent", "submitted", "settled"]);

    const crossed = sepoliaWorld({ records: base, s });
    expect(await startError(() => sepoliaRun(crossed))).toBe("journal_network_mismatch");
    expect(crossed.journal.records).toEqual(base);
    expect(crossed.copy.writes).toEqual([]);
    const reverse = world({ records: sepolia, s });
    expect(await startError(() => run(reverse))).toBe("journal_network_mismatch");
    expect(reverse.journal.records).toEqual(sepolia);
    expect(reverse.copy.writes).toEqual([]);
    expect(broadcastsOf(crossed) + broadcastsOf(reverse)).toBe(0);
    // 対照: 同じ journal は、自分の束では開ける。
    sepoliaSource.oracle.accountNonce = 1n;
    sepoliaSource.r.balance = DEFAULT_BALANCE - COST;
    sepoliaSource.r.used = true;
    expect((await sepoliaRun(sepoliaSource)).created.facilitator.heldNetworks()).toEqual([]);
    expect(sepoliaSource.journal.records).toEqual(sepolia);
  });

  test("ファイルの journal の読み方も束をまたがない: 8453 の印の行は 84532 の読み方で、84532 の印の行は 8453 の読み方で、読めない", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "shape-84532-journal-"));
    try {
      const s = signer();
      const cases: Array<readonly [string, JournalRecord, string]> = [
        ["base.ndjson", markRow(s), SEPOLIA_NETWORK],
        ["sepolia.ndjson", sepoliaMarkRow(s), NETWORK],
      ];
      for (const [name, row, readAs] of cases) {
        const file = path.join(dir, name);
        writeFileSync(file, `${JSON.stringify(row)}\n`);
        const journal = createFileJournal(file, undefined, { mainnetNetwork: readAs });
        await expect(journal.load()).rejects.toThrow(/unknown network/);
        await journal.close().catch(() => {});
        // 対照: 自分の束の読み方では読める。
        const own = createFileJournal(file, undefined, { mainnetNetwork: String((row as unknown as Record<string, unknown>)["network"]) });
        expect((await own.load()).length).toBe(1);
        await own.close().catch(() => {});
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each([
    ["資産が 8453 の USDC（ほかは全て 84532 の正しい印）", { asset: MAINNET_USDC.toLowerCase() }],
    ["資産が別の address", { asset: `0x${"ab".repeat(20)}` }],
    ["方針の digest が違う", { policy: `sha256:${"0".repeat(64)}` }],
    ["配置の id が違う", { deploymentId: "fedcba9876543210fedcba9876543210" }],
  ])("84532 の journal で印だけを壊す: %s → `journal_mark_mismatch`（控えは壊した journal と合っている。行・控え・送信は増えない）", async (_label, patch) => {
    const s = signer();
    const records = [sepoliaMarkRow(s, DEFAULT_BALANCE, patch)];
    const w = sepoliaWorld({ records, s, copy: copyOf(records, (patch as { deploymentId?: string }).deploymentId ?? DEPLOYMENT_ID) });
    expect(await startError(() => sepoliaRun(w))).toBe("journal_mark_mismatch");
    expect(w.journal.records).toEqual(records);
    expect(w.copy.writes).toEqual([]);
    expect(broadcastsOf(w)).toBe(0);
  });

  test("対照と逆: 正しい 84532 の印は 84532 の組で開ける。8453 の journal で印の資産だけを 84532 の USDC にしたものは、8453 の核が拒む", async () => {
    const s = signer();
    const good = sepoliaWorld({ records: [sepoliaMarkRow(s)], s });
    const f = await sepoliaRun(good);
    expect(f.created.facilitator.heldNetworks()).toEqual([]);
    await f.created.close();
    const records = [markRow(s, DEFAULT_BALANCE, { asset: SEPOLIA_USDC.toLowerCase() })];
    const w = world({ records, s });
    expect(await startError(() => run(w))).toBe("journal_mark_mismatch");
    expect(w.journal.records).toEqual(records);
  });
});
