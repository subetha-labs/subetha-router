/**
 * 自前の facilitator の mainnet の形の gas と費用（タスク P-T9b。`docs/mainnet-public-i1-design.md` §5.2「gas の見積もり」「値段の上限」
 * 「累計の上限と残高」「記録」・§7.3、`docs/mainnet-public-i1-tasks.md` の P-T0 (5)）。
 *
 * - 送る口（P-T9c）は閉じたまま。ここでは**送信の spy**（核が閉じた送る口に着いた試み = `sendSeamArrivals`）と、**組み立てた記録の上の勘定**で示す。
 *   着いても送らない（writer の呼び出しは常に 0、意図の行も 0）。実際の送信と復旧の道での再確認は P-T9c。
 * - 鍵はその場で作る試験用の鍵だけ。chain は合成の transport（`tests/fixtures/chain-rpc.ts`）と手数料の口の答え（`tests/fixtures/mainnet-gas-oracle.ts`）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import {
  acquireFacilitatorLock,
  checkMainnetGasJournal,
  createEvmFacilitator,
  checkMainnetAppend,
  createFileJournal,
  nodeJournalFs,
  parseJournalLine,
  type FacilitatorLock,
  listenMainnetFacilitator,
  LOCKED_MESSAGE,
  MAINNET_ESTIMATE_MAX_AGE_MS,
  MAINNET_GAS_REASONS,
  MAINNET_L1_ESCALATION_BLOCKS,
  MAINNET_L1_FEE_RESERVE_MAX_WEI,
  MAINNET_L1_TX_BYTES_MAX,
  mainnetCostChangeOf,
  mainnetCostRecordOf,
  mainnetGasDecisionOf,
  mainnetGasPolicyOf,
  mainnetL1ReservationOf,
  readinessWithinSignedOf,
  StartupError,
  TRANSFER_TOPIC,
  type FacilitatorJournal,
  type FacilitatorRequest,
  type FacilitatorResponse,
  type Hex,
  type JournalRecord,
  type MainnetCostExpectation,
  type MainnetFeeForm,
  type MainnetGasFacts,
  type MainnetReservation,
  type ReceiptView,
  type VerifyResult,
} from "../../tools/evm-facilitator.js";
import { createMainnetFacilitatorForTest, MAINNET_HEAD_MAX_SKEW_SECONDS, runMainnetRaiseCapForTest, type MainnetChainReads, type MainnetFacilitatorEntryOptions } from "../../tools/evm-facilitator-mainnet.js";
import { MAINNET_FACILITATOR_ENV } from "../../src/shared/self-facilitator.js";
import { PRODUCTION_DEPLOYMENT_CONSTANTS, STAGE_A_APPROVED, type DeploymentConstants } from "../../src/deployment-constants.js";
import { readSettleReply, readVerifyReply } from "../../src/shared/facilitator-profile.js";
import { ChainRpcStub, StubChain } from "../fixtures/chain-rpc.js";
import { gasOracleOverride, gasOracleState, type GasOracleState } from "../fixtures/mainnet-gas-oracle.js";
import { MAINNET_NETWORK, MAINNET_USDC, TEST_MAINNET_SHAPE_CONSTANTS } from "../fixtures/mainnet-shape-config.js";

const NETWORK = MAINNET_NETWORK;
const NOW_S = 1_800_000_000;
const NOW_MS = NOW_S * 1000;
const LATEST = 30_000_000n;
const FROM = "0xfCea8a897Af225BD00cf815Bf41966CA6Bf60bF1";
const ROUTER_PAYTO = "0x1111111111111111111111111111111111111111";
const ROUTER_SIGNER = "0x2222222222222222222222222222222222222222";
const ROUTER_REFUND = "0x3333333333333333333333333333333333333333";
const TESTNET_SIGNER = "0x4444444444444444444444444444444444444444";
/** 目印の値（費用の記録・log・spy に出てはならない）。 */
const OP_TOKEN = "op-token-MARKER-0123456789abcdefghijklmnop";
const READY_TOKEN = "ready-token-MARKER-0123456789abcdefghijkl";
const RPC_URL = "https://send-rpc.example.invalid/v1/RPC-MARKER-KEY";
const SIGNATURE_MARKER = `0x${"5e".repeat(65)}`;
const BUNDLE_PORT = 18402;

const POLICY = mainnetGasPolicyOf();
const CAP = STAGE_A_APPROVED.gas.maxCumulativeSpendWei;
const FUNDED = STAGE_A_APPROVED.gas.maxFundedWei;
const PRICE_CAP = STAGE_A_APPROVED.gas.maxGasPriceWei;
const MAX_GAS = BigInt(STAGE_A_APPROVED.gas.maxGasPerTransaction);
const MARGIN_TXS = BigInt(STAGE_A_APPROVED.gas.readinessMarginTransactions);

/** 1.125 倍を `blocks` 回（切り上げ）。実装と独立に求める。 */
const escalated = (upper: bigint, blocks = MAINNET_L1_ESCALATION_BLOCKS): bigint => (upper * 9n ** BigInt(blocks) + 8n ** BigInt(blocks) - 1n) / 8n ** BigInt(blocks);

const nonceOf = (i: number): Hex => `0x${i.toString(16).padStart(64, "0")}`;
const hashOf = (i: number): Hex => `0x${(0xc0570000 + i).toString(16).padStart(64, "0")}`;
const keyOf = (nonce: Hex): string => [NETWORK, MAINNET_USDC.toLowerCase(), FROM.toLowerCase(), nonce].join("|");
const expectation = { network: NETWORK, payer: FROM };

/* ───────────────────────── 合成の chain（settle の読み取りと SDK の verify。値は試験の途中で変えられる） */

interface Reads {
  readonly io: MainnetChainReads;
  readonly calls: string[];
  estimate: bigint | "fail";
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint } | "fail";
  balance: bigint | "fail";
  /** 読み取りのたびに呼ぶ（時計を進める試験）。 */
  onRead: (name: string) => void;
  sdk: () => Promise<VerifyResult>;
}

function reads(): Reads {
  const r: Reads = {
    calls: [],
    estimate: 88_000n,
    fees: { maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1_000n },
    balance: 1_000_000_000_000_000n,
    onRead: () => {},
    sdk: async () => ({ isValid: true, payer: FROM }),
    io: undefined as unknown as MainnetChainReads,
  };
  const seen = (name: string): void => {
    r.calls.push(name);
    r.onRead(name);
  };
  const value = <T>(name: string, v: T | "fail"): T => {
    seen(name);
    if (v === "fail") throw new Error("rpc failed http://reads-secret.invalid/RPC-MARKER-KEY");
    return v;
  };
  (r as { io: MainnetChainReads }).io = {
    maxLogRange: 5_000n,
    reader: {
      authorizationState: async () => value("authorizationState", false),
      blockNumber: async () => value("blockNumber", LATEST),
      blockTimestamp: async (n) => value("blockTimestamp", NOW_S - Number((LATEST - n) / 5n)),
      authorizationUsedLogs: async () => value("getLogs", []),
      receipt: async () => value("receipt", undefined),
      waitForReceipt: async () => value("waitForReceipt", undefined),
      feesPerGas: async () => value("feesPerGas", r.fees),
      estimateTransferGas: async () => value("estimateGas", r.estimate),
      nativeBalance: async () => value("balance", r.balance),
    },
    verify: async () => {
      seen("sdkVerify");
      return await r.sdk();
    },
  };
  return r;
}

/* ───────────────────────── 要求 */

function body(o: { nonce?: Hex; amount?: string } = {}): Record<string, unknown> {
  const amount = o.amount ?? "100000";
  const requirements = { scheme: "exact", network: NETWORK, asset: MAINNET_USDC, amount, payTo: ROUTER_PAYTO, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
  const authorization = { from: FROM, to: ROUTER_PAYTO, value: amount, validAfter: "0", validBefore: String(NOW_S + 3_000), nonce: o.nonce ?? nonceOf(1) };
  return { x402Version: 2, paymentPayload: { x402Version: 2, accepted: requirements, payload: { authorization, signature: SIGNATURE_MARKER } }, paymentRequirements: requirements };
}

function request(method: string, url: string, payload: unknown, token: string): FacilitatorRequest {
  return {
    method,
    url,
    headers: { host: `127.0.0.1:${BUNDLE_PORT}`, "content-type": "application/json", authorization: `Bearer ${token}` },
    body: payload === undefined ? "" : JSON.stringify(payload),
  };
}

/* ───────────────────────── journal と記録の組み立て */

interface FakeJournal extends FacilitatorJournal {
  records: JournalRecord[];
}
function fakeJournal(initial: readonly JournalRecord[] = []): FakeJournal {
  const j: FakeJournal = {
    records: [...initial],
    load: async () => [...j.records],
    append: async (record) => {
      j.records.push(record);
    },
  };
  return j;
}

/** 既定の残高（試験の合成の chain の `nativeBalance`）。 */
const DEFAULT_BALANCE = 1_000_000_000_000_000n;
/** 上限の初期の行（mainnet の形は入れた額 `fundedWei` と、その署名者 `signer` を持つ）。 */
const capInit = (capWei: bigint = CAP, fundedWei: bigint = DEFAULT_BALANCE): JournalRecord =>
  ({ type: "gas_cap_init", network: NETWORK, capWei: capWei.toString(), fundedWei: fundedWei.toString(), signer: SIGNER_LC, at: NOW_MS }) as JournalRecord;
/** 停止中の道具の行（上限・入れた額・記録した損失）。 */
const capRaise = (o: { addWei?: bigint; addFundedWei?: bigint; lossWei?: bigint; reason?: string }): JournalRecord =>
  ({
    type: "gas_cap_raise",
    network: NETWORK,
    signer: SIGNER_LC,
    addWei: (o.addWei ?? 0n).toString(),
    ...(o.addFundedWei === undefined ? {} : { addFundedWei: o.addFundedWei.toString() }),
    ...(o.lossWei === undefined ? {} : { lossWei: o.lossWei.toString() }),
    reason: o.reason ?? "owner recorded",
    at: NOW_MS,
  }) as JournalRecord;
const intentCount = (j: FakeJournal): number => j.records.filter((r) => r.type === "submit_intent").length;

/** mainnet の意図の行（予約を成分ごとに持つ）。 */
function intent(i: number, executionWei: bigint, l1Wei: bigint): JournalRecord {
  const nonce = nonceOf(1_000 + i);
  return {
    type: "submit_intent",
    key: keyOf(nonce),
    fingerprint: `sha256:${i.toString(16).padStart(64, "0")}`,
    network: NETWORK,
    asset: MAINNET_USDC,
    from: FROM,
    to: ROUTER_PAYTO,
    value: "100000",
    nonce,
    validAfter: "0",
    validBefore: String(NOW_S - 100),
    gasReservedWei: (executionWei + l1Wei).toString(),
    executionReservedWei: executionWei.toString(),
    l1ReservedWei: l1Wei.toString(),
    at: NOW_MS,
  } as JournalRecord;
}

/** 意図の行の結果（実費を成分ごとに持つ）。 */
function outcome(i: number, type: "settled" | "reverted", executionWei: bigint, l1FeeWei: bigint | undefined): JournalRecord {
  const base = { type, key: keyOf(nonceOf(1_000 + i)), hash: hashOf(i), via: "receipt", gasUsedWei: (executionWei + (l1FeeWei ?? 0n)).toString(), executionWei: executionWei.toString(), at: NOW_MS };
  const withL1 = l1FeeWei === undefined ? base : { ...base, l1FeeWei: l1FeeWei.toString() };
  return (type === "settled" ? { ...withL1, blockNumber: (LATEST - 5n).toString() } : withL1) as JournalRecord;
}

const operator = (i: number, reason: string, gasUsedWei?: bigint): JournalRecord =>
  ({ type: "resolved_by_operator", key: keyOf(nonceOf(1_000 + i)), reason, ...(gasUsedWei === undefined ? {} : { gasUsedWei: gasUsedWei.toString() }), at: NOW_MS }) as JournalRecord;

/** 合計 `totalWei` を確定の実費として持つ記録（意図 + 確定）。 */
function spentRecords(i: number, totalWei: bigint): JournalRecord[] {
  return [intent(i, totalWei - 1n, 1n), outcome(i, "settled", totalWei - 1n, 1n)];
}

/* ───────────────────────── 試験の入口の組み立て */

interface Signer {
  readonly key: Hex;
  readonly address: string;
}
function signer(): Signer {
  const key = generatePrivateKey();
  return { key, address: privateKeyToAccount(key).address };
}
/** 試験の既定の署名者（使い捨ての鍵。記録の `signer` はこの小文字のアドレス）。 */
const SIGNER = signer();
const SIGNER_LC = SIGNER.address.toLowerCase();

function mainnetEnv(s: Signer): Record<string, string> {
  return {
    [MAINNET_FACILITATOR_ENV.networks]: NETWORK,
    [MAINNET_FACILITATOR_ENV.rpcUrl]: RPC_URL,
    [MAINNET_FACILITATOR_ENV.token]: OP_TOKEN,
    [MAINNET_FACILITATOR_ENV.readinessToken]: READY_TOKEN,
    [MAINNET_FACILITATOR_ENV.key]: s.key,
    [MAINNET_FACILITATOR_ENV.expectedSigner]: s.address,
    [MAINNET_FACILITATOR_ENV.payTo]: ROUTER_PAYTO,
    [MAINNET_FACILITATOR_ENV.routerAddresses]: [ROUTER_SIGNER, ROUTER_PAYTO, ROUTER_REFUND].join(","),
    [MAINNET_FACILITATOR_ENV.testnetAddresses]: TESTNET_SIGNER,
  };
}

/** head が今の、正しい Base の USDC と、Jovian の手数料の口を見せる合成の chain。 */
function chainStub(oracle: GasOracleState): ChainRpcStub {
  const chain = new StubChain({ firstNumber: LATEST - 20n, firstTimestamp: BigInt(NOW_S - 20) });
  chain.mineMany(20);
  const stub = new ChainRpcStub(chain);
  stub.override(gasOracleOverride(oracle));
  return stub;
}

interface Harness {
  readonly s: Signer;
  readonly r: Reads;
  readonly oracle: GasOracleState;
  readonly stub: ChainRpcStub;
  readonly journal: FakeJournal;
  readonly events: Array<Readonly<Record<string, unknown>>>;
  readonly clock: { now: () => number; advance: (ms: number) => void };
  readonly created: Awaited<ReturnType<typeof createMainnetFacilitatorForTest>>;
  verify(b: unknown): Promise<FacilitatorResponse>;
  settle(b: unknown): Promise<FacilitatorResponse>;
  ready(): Promise<boolean>;
  /** 核の閉じた送る口に着いた回数（送信の spy）。 */
  arrivals(): number;
  /** 閉じた writer の呼び出し（送信そのもの。常に 0）。 */
  broadcasts(): number;
  refusals(): Array<Readonly<Record<string, unknown>>>;
  /** 起動の直後の意図の行の数。 */
  readonly intentsAtStart: number;
}

interface HarnessOptions {
  /** そのままの journal。 */
  readonly journal?: readonly JournalRecord[];
  /** 上限の初期の行を自動で前に置く記録（入れた額 = 残高 + 確定した実費。勘定の合う口座）。 */
  readonly rows?: readonly JournalRecord[];
  /** 残高（既定 `DEFAULT_BALANCE`）。 */
  readonly balance?: bigint;
  readonly ready?: boolean;
  readonly constants?: DeploymentConstants;
  readonly lock?: () => FacilitatorLock;
  /** 最初の起動の、運用者が申告した入れた額（既定 = 確かめた頭の残高。`null` = 申告なし）。 */
  readonly initialFunded?: bigint | null;
  /** 確かめた頭の署名者の残高（既定 = 残高）。 */
  readonly headBalance?: bigint;
  /** 署名者（既定 `SIGNER`）。 */
  readonly signer?: Signer;
  readonly prepare?: (h: { r: Reads; oracle: GasOracleState; stub: ChainRpcStub }) => void;
}

/** 記録の確定した実費の合計（結果の行と運用者の実費。鍵ごとに最後に記録した実費）。 */
function confirmedOf(rows: readonly JournalRecord[]): bigint {
  const per = new Map<string, bigint>();
  for (const r of rows) {
    const raw = r as unknown as Record<string, unknown>;
    if ((r.type === "settled" || r.type === "reverted" || r.type === "resolved_by_operator") && typeof raw["gasUsedWei"] === "string") per.set(r.key, BigInt(raw["gasUsedWei"]));
  }
  return [...per.values()].reduce((a, b) => a + b, 0n);
}

function optionsOf(o: HarnessOptions = {}): MainnetFacilitatorEntryOptions & { s: Signer; r: Reads; oracle: GasOracleState; stub: ChainRpcStub; journal: FakeJournal; events: Array<Readonly<Record<string, unknown>>>; clock: { now: () => number; advance: (ms: number) => void } } {
  const s = o.signer ?? SIGNER;
  const r = reads();
  const oracle = gasOracleState();
  const stub = chainStub(oracle);
  if (o.balance !== undefined) r.balance = o.balance;
  o.prepare?.({ r, oracle, stub });
  const balance = typeof r.balance === "bigint" ? r.balance : DEFAULT_BALANCE;
  oracle.accountBalance = o.headBalance ?? balance;
  const declared = o.initialFunded === null ? {} : { initialFundedWei: o.initialFunded ?? oracle.accountBalance };
  const journal = fakeJournal(o.journal ?? (o.rows === undefined ? [] : [capInit(CAP, balance + confirmedOf(o.rows)), ...o.rows]));
  const events: Array<Readonly<Record<string, unknown>>> = [];
  let now = NOW_MS;
  const clock = { now: () => now, advance: (ms: number) => void (now += ms) };
  return {
    s,
    r,
    oracle,
    stub,
    journal,
    events,
    clock,
    constants: o.constants ?? TEST_MAINNET_SHAPE_CONSTANTS,
    env: mainnetEnv(s),
    transportOf: () => stub.transport(),
    chainIoOf: () => r.io,
    log: (event) => events.push(event),
    readinessForTest: () => o.ready ?? true,
    lock: o.lock ?? (() => ({ release: () => {} })),
    ...declared,
  };
}

async function harness(o: HarnessOptions = {}): Promise<Harness> {
  const options = optionsOf(o);
  const created = await createMainnetFacilitatorForTest(options);
  return {
    s: options.s,
    r: options.r,
    oracle: options.oracle,
    stub: options.stub,
    journal: options.journal,
    events: options.events,
    clock: options.clock,
    created,
    verify: (b) => created.facilitator.handle(request("POST", "/verify", b, OP_TOKEN), created.guard),
    settle: (b) => created.facilitator.handle(request("POST", "/settle", b, OP_TOKEN), created.guard),
    ready: async () => {
      const reply = await created.facilitator.handle(request("GET", "/ready", undefined, READY_TOKEN), created.guard);
      return (reply.body as { networks: Record<string, { ready: boolean }> }).networks[NETWORK]!.ready;
    },
    arrivals: () => created.sendSeamArrivals().length,
    broadcasts: () => created.sendSeamAttempts(),
    refusals: () => options.events.filter((e) => e["event"] === "gas_refused"),
    intentsAtStart: intentCount(options.journal),
  };
}

async function startError(o: HarnessOptions): Promise<unknown> {
  return await createMainnetFacilitatorForTest(optionsOf(o)).then(
    () => undefined,
    (e: unknown) => e,
  );
}

/** 既定の流れの予約（見積もり 88,000 → gas 110,000、0.01 gwei、L1 の上限 1e9 の 1.125^N 倍）。 */
const BASE_L1 = escalated(1_000_000_000n);
const BASE_EXECUTION = 110_000n * 10_000_000n;
const BASE_WORST = BASE_EXECUTION + BASE_L1;
/** 準備の余裕の 1 件分（gas は 1 件の上限、L1 を含む）。 */
const marginUnit = (fee: bigint, l1: bigint): bigint => MAX_GAS * fee + l1;
const BASE_MARGIN = MARGIN_TXS * marginUnit(10_000_000n, BASE_L1);

/** 断った settle の形（records §5.2 の 3 行目: 400 の「未使用と読み直して断った」）と、spy・送信・意図の行が 0 であること。 */
async function expectRefused(h: Harness, reply: FacilitatorResponse, reason: string, cause: string): Promise<void> {
  expect(reply).toEqual({ status: 400, body: { success: false, errorReason: reason, network: NETWORK } });
  expect(readSettleReply(reply, expectation)).toEqual({ kind: "refused", basis: "unused_or_condition", reason });
  expect(h.refusals().at(-1)).toMatchObject({ event: "gas_refused", cause, sent: false });
  expect(h.arrivals()).toBe(0);
  expect(h.broadcasts()).toBe(0);
  // 意図の行は、この断りの前後で増えない（起動時の数と比べる）。
  expect(intentCount(h.journal)).toBe(h.intentsAtStart);
}

afterEach(() => {
  // 何も持ち越さない。
});

/* ═════════════════════════ 1. 承認した値と L1 の予約（P-T0 (5) の手段） */

describe("承認した値と、L1 の分の予約（P-T0 (5)）", () => {
  test("方針は承認した束の値（0.002 ETH・0.002 ETH・0.02 gwei・200,000・5 件）と、L1 の決めた値（460 バイト・N block・上限）", () => {
    expect(POLICY).toEqual({
      maxCumulativeSpendWei: 2_000_000_000_000_000n,
      maxFundedWei: 2_000_000_000_000_000n,
      maxGasPriceWei: 20_000_000n,
      maxGasPerTransaction: 200_000n,
      readinessMarginTransactions: 5n,
      l1FeeReserveMaxWei: MAINNET_L1_FEE_RESERVE_MAX_WEI,
      l1EscalationBlocks: MAINNET_L1_ESCALATION_BLOCKS,
      l1TxBytesMax: 460n,
    });
  });

  test("L1 の予約 = 上限の口の答え × 1.125^N（基本の分にも blob の分にも同じ倍率。切り上げ）", () => {
    expect(mainnetL1ReservationOf(1_000_000_000n)).toBe(escalated(1_000_000_000n));
    expect(mainnetL1ReservationOf(1_000_000_000n)).toBeGreaterThan(3_000_000_000n);
    expect(mainnetL1ReservationOf(8n, 1)).toBe(9n);
    expect(mainnetL1ReservationOf(9n, 1)).toBe(11n); // 10.125 → 11
    expect(mainnetL1ReservationOf(1n, 0)).toBe(1n);
  });

  test("上限の口は送る前に、署名つきの大きさの上端（460 バイト）で読む。読む先は GasPriceOracle の `getL1FeeUpperBound`", async () => {
    const h = await harness();
    await h.settle(body());
    expect(h.oracle.sizes).toEqual([MAINNET_L1_TX_BYTES_MAX]);
    expect(h.arrivals()).toBe(1);
    expect(h.created.sendSeamArrivals()[0]!.reservation).toEqual({
      gasLimit: 110_000n,
      maxFeePerGas: 10_000_000n,
      maxPriorityFeePerGas: 1_000n,
      executionWei: BASE_EXECUTION,
      l1Wei: BASE_L1,
      totalWei: BASE_WORST,
    });
  });
});

/* ═════════════════════════ 2. 送る前の検査（全て送る口の前。断れば送信 0） */

describe("送る前の検査: 全て閉じた送る口より前で、断れば送信の spy が 0", () => {
  test("全て通る時: 送る口（P-T9c まで閉じたまま）に 1 回着き、送らずに 503 `network_unavailable`。writer 0 回・意図の行 0 行", async () => {
    const h = await harness();
    const reply = await h.settle(body());
    expect(reply).toEqual({ status: 503, body: { success: false, errorReason: "network_unavailable", network: NETWORK } });
    expect(readSettleReply(reply, expectation)).toEqual({ kind: "refused", basis: "before_send", reason: "network_unavailable" });
    expect(h.arrivals()).toBe(1);
    expect(h.broadcasts()).toBe(0);
    expect(h.journal.records.filter((r) => r.type !== "gas_cap_init")).toEqual([]);
    // 送る前の読み取りは全てこの呼び出しの中で新しく読む（見積もり・手数料・残高・L1 の口）。
    for (const name of ["sdkVerify", "estimateGas", "feesPerGas", "balance"]) expect(h.r.calls).toContain(name);
  });

  test("zero broadcasts when expensive: 見積もりの `maxFeePerGas` が 0.02 gwei を 1 wei 超える → 400 `fee_too_high`、送信 0（ちょうど 0.02 gwei は通る）", async () => {
    const h = await harness();
    h.r.fees = { maxFeePerGas: PRICE_CAP + 1n, maxPriorityFeePerGas: 1n };
    await expectRefused(h, await h.settle(body()), "fee_too_high", "gas_price_over_cap");
    h.r.fees = { maxFeePerGas: PRICE_CAP, maxPriorityFeePerGas: 1n };
    await h.settle(body({ nonce: nonceOf(2) }));
    expect(h.arrivals()).toBe(1);
    expect(h.broadcasts()).toBe(0);
  });

  test("zero broadcasts when expensive: 高い間は準備なし（verify 503・/ready false。SDK の verify 0 回）", async () => {
    const h = await harness();
    expect(await h.ready()).toBe(true);
    h.r.fees = { maxFeePerGas: PRICE_CAP + 1n, maxPriorityFeePerGas: 1n };
    expect(await h.ready()).toBe(false);
    const reply = await h.verify(body());
    expect(reply).toEqual({ status: 503, body: { isValid: false, invalidReason: "facilitator_not_ready" } });
    expect(readVerifyReply(reply, expectation).kind).toBe("unavailable");
    expect(h.r.calls).not.toContain("sdkVerify");
    expect(h.arrivals()).toBe(0);
  });

  test("1 件の gas の上限: 見積もり × 1.25 が 200,000 を超える → 400 `gas_limit_too_high`（ちょうど 200,000 は通る）。見積もり 0 も断る", async () => {
    const h = await harness();
    h.r.estimate = 160_001n;
    await expectRefused(h, await h.settle(body()), "gas_limit_too_high", "gas_limit_over_cap");
    h.r.estimate = 0n;
    await expectRefused(h, await h.settle(body({ nonce: nonceOf(2) })), "gas_limit_too_high", "gas_limit_over_cap");
    h.r.estimate = 160_000n;
    await h.settle(body({ nonce: nonceOf(3) }));
    expect(h.arrivals()).toBe(1);
    expect(h.created.sendSeamArrivals()[0]!.reservation.gasLimit).toBe(200_000n);
  });

  test("見積もり・手数料・残高が読めない → それぞれ決まった理由、送信 0", async () => {
    const h = await harness();
    h.r.estimate = "fail";
    await expectRefused(h, await h.settle(body()), "gas_estimate_unavailable", "gas_estimate_unreadable");
    h.r.estimate = 88_000n;
    h.r.fees = "fail";
    await expectRefused(h, await h.settle(body({ nonce: nonceOf(2) })), "fee_estimate_unavailable", "fee_unreadable");
    h.r.fees = { maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 10_000_001n };
    await expectRefused(h, await h.settle(body({ nonce: nonceOf(3) })), "fee_estimate_unavailable", "fee_shape_invalid");
    h.r.fees = { maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1n };
    h.r.balance = "fail";
    await expectRefused(h, await h.settle(body({ nonce: nonceOf(4) })), "gas_balance_unavailable", "balance_unreadable");
  });

  test("累計の上限: 記録の累計 + この件の最悪値が上限を 1 wei 超える → 400 `gas_cap_reached`（ちょうど上限なら累計の検査は通り、準備の余裕で断る）", async () => {
    const over = await harness({ rows: spentRecords(1, CAP - BASE_WORST + 1n), balance: BASE_WORST - 1n });
    await expectRefused(over, await over.settle(body()), "gas_cap_reached", "cumulative_cap");
    const exact = await harness({ rows: spentRecords(1, CAP - BASE_WORST), balance: BASE_WORST });
    await expectRefused(exact, await exact.settle(body()), "gas_cap_reached", "readiness_margin_cap");
  });

  test("残高の不足: 残高がこの件の最悪値に 1 wei 届かない → 400 `gas_balance_low`", async () => {
    const h = await harness({ prepare: ({ r }) => void (r.balance = BASE_WORST - 1n) });
    await expectRefused(h, await h.settle(body()), "gas_balance_low", "balance_below_reservation");
  });

  test("準備の余裕は L1 を含む 5 件分: 残高 = 5 ×（200,000 × 値段 + L1 の予約）なら通り、1 wei 足りない・L1 を除いた額では断る", async () => {
    const enough = await harness({ prepare: ({ r }) => void (r.balance = BASE_MARGIN) });
    expect(await enough.ready()).toBe(true);
    await enough.settle(body());
    expect(enough.arrivals()).toBe(1);
    for (const balance of [BASE_MARGIN - 1n, MARGIN_TXS * MAX_GAS * 10_000_000n]) {
      const short = await harness({ prepare: ({ r }) => void (r.balance = balance) });
      expect(await short.ready()).toBe(false);
      await expectRefused(short, await short.settle(body()), "gas_balance_low", "readiness_margin_balance");
    }
  });

  test("準備の余裕（上限の側）: 累計 + 5 件分が上限を超える → 準備なし・400 `gas_cap_reached`", async () => {
    const spent = CAP - 2n * BASE_WORST;
    const h = await harness({ rows: spentRecords(1, spent), balance: 2n * BASE_WORST });
    expect(await h.ready()).toBe(false);
    await expectRefused(h, await h.settle(body()), "gas_cap_reached", "readiness_margin_cap");
  });

  test("説明のつかない補充（記録の外の入金）: 動いている間に残高が勘定の上端を 1 wei 超える → 準備なし・400 `gas_cap_reached`（原因 `balance_unexplained`）、送信 0", async () => {
    const spent = 1_000_000_000_000n;
    const h = await harness({ rows: spentRecords(1, spent), balance: FUNDED - spent });
    expect(await h.ready()).toBe(true);
    // 使った分を補充で戻す（残高だけを見れば枠の内）。記録の外の入金なので止める。
    h.r.balance = FUNDED - spent + 1n;
    expect(await h.ready()).toBe(false);
    await expectRefused(h, await h.settle(body()), "gas_cap_reached", "balance_unexplained");
  });

  test("L1 の口: 読めない・0・形の崩れ → `fee_estimate_unavailable`。予約が追加の分の上限を超える → `fee_too_high`。どれも送信 0", async () => {
    const h = await harness();
    h.oracle.failing.add("getL1FeeUpperBound");
    await expectRefused(h, await h.settle(body()), "fee_estimate_unavailable", "l1_fee_unreadable");
    h.oracle.failing.clear();
    h.oracle.l1UpperBound = 0n;
    await expectRefused(h, await h.settle(body({ nonce: nonceOf(2) })), "fee_estimate_unavailable", "l1_fee_unreadable");
    h.oracle.l1UpperBound = 1_000_000_000n;
    h.oracle.raw.set("getL1FeeUpperBound", "0x01");
    await expectRefused(h, await h.settle(body({ nonce: nonceOf(3) })), "fee_estimate_unavailable", "l1_fee_unreadable");
    h.oracle.raw.clear();
    // 予約（× 1.125^N）が上限を 1 wei でも超える上限の答え。
    let upper = (MAINNET_L1_FEE_RESERVE_MAX_WEI * 8n ** BigInt(MAINNET_L1_ESCALATION_BLOCKS)) / 9n ** BigInt(MAINNET_L1_ESCALATION_BLOCKS);
    while (escalated(upper) <= MAINNET_L1_FEE_RESERVE_MAX_WEI) upper += 1n;
    h.oracle.l1UpperBound = upper;
    await expectRefused(h, await h.settle(body({ nonce: nonceOf(4) })), "fee_too_high", "l1_fee_over_cap");
    h.oracle.l1UpperBound = upper - 1n;
    expect(escalated(upper - 1n)).toBeLessThanOrEqual(MAINNET_L1_FEE_RESERVE_MAX_WEI);
    await h.settle(body({ nonce: nonceOf(5) }));
    expect(h.arrivals()).toBe(1);
  });

  test("手数料の形: 起動時の形から変わった・運用者の手数料が 0 でない・読めない → `fee_estimate_unavailable`、準備なし、送信 0", async () => {
    const h = await harness();
    h.oracle.jovian = false;
    expect(await h.ready()).toBe(false);
    await expectRefused(h, await h.settle(body()), "fee_estimate_unavailable", "l1_form_changed");
    h.oracle.jovian = true;
    h.oracle.operatorFeeConstant = 1n;
    expect(await h.ready()).toBe(false);
    await expectRefused(h, await h.settle(body({ nonce: nonceOf(2) })), "fee_estimate_unavailable", "operator_fee_nonzero");
    h.oracle.operatorFeeConstant = 0n;
    h.oracle.operatorFeeScalar = 1n;
    await expectRefused(h, await h.settle(body({ nonce: nonceOf(3) })), "fee_estimate_unavailable", "operator_fee_nonzero");
    h.oracle.operatorFeeScalar = 0n;
    h.oracle.failing.add("isIsthmus");
    await expectRefused(h, await h.settle(body({ nonce: nonceOf(4) })), "fee_estimate_unavailable", "l1_form_unreadable");
    h.oracle.failing.clear();
    h.oracle.raw.set("isFjord", `0x${"0".repeat(63)}2`);
    await expectRefused(h, await h.settle(body({ nonce: nonceOf(5) })), "fee_estimate_unavailable", "l1_form_unreadable");
    h.oracle.raw.clear();
    expect(await h.ready()).toBe(true);
  });

  test("古い見積もり: 読み始めから送る口までが決めた時間を 1 ms 超える → `fee_estimate_unavailable`、送信 0（ちょうどなら通る）", async () => {
    const h = await harness();
    h.r.onRead = (name) => {
      if (name === "balance") h.clock.advance(MAINNET_ESTIMATE_MAX_AGE_MS + 1);
    };
    await expectRefused(h, await h.settle(body()), "fee_estimate_unavailable", "estimate_stale");
    h.r.onRead = (name) => {
      if (name === "balance") h.clock.advance(MAINNET_ESTIMATE_MAX_AGE_MS);
    };
    await h.settle(body({ nonce: nonceOf(2) }));
    expect(h.arrivals()).toBe(1);
  });

  test("準備の値の使い回しをしない: 準備の読み取りの直後に値段が上がれば、settle は新しく読んで断る", async () => {
    const h = await harness();
    expect(await h.ready()).toBe(true);
    h.r.fees = { maxFeePerGas: PRICE_CAP + 1n, maxPriorityFeePerGas: 1n };
    await expectRefused(h, await h.settle(body()), "fee_too_high", "gas_price_over_cap");
  });

  test("準備の口の既定（P-T9c が送る口を開けるまで）: gas の条件が全て満たされても、準備なし", async () => {
    const h = await harness({ ready: false });
    expect(await h.ready()).toBe(false);
    expect((await h.verify(body())).status).toBe(503);
  });
});

/* ═════════════════════════ 3. 検査の順と決まった理由（純粋な判定） */

describe("検査の順と決まった理由（`mainnetGasDecisionOf`）", () => {
  const FORM: MainnetFeeForm = { ecotone: true, fjord: true, isthmus: true, jovian: true, operatorFeeScalar: 0n, operatorFeeConstant: 0n };
  const facts = (patch: Partial<MainnetGasFacts> = {}): MainnetGasFacts => ({
    fees: { maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1n },
    headFresh: true,
    form: FORM,
    startForm: FORM,
    l1UpperBoundWei: 1_000_000_000n,
    balanceWei: DEFAULT_BALANCE,
    spentWei: 0n,
    exactSpentWei: 0n,
    unresolvedReservedWei: 0n,
    balanceHold: false,
    fundedWei: DEFAULT_BALANCE,
    capWei: CAP,
    ...patch,
  });
  const settleMode = (...args: [] | [bigint | undefined]) => ({ kind: "settle" as const, gasEstimate: args.length === 0 ? 88_000n : args[0] });

  test("決まった理由の表（原因 → 応答の理由。応答の理由は P-T1 の表にある既存の理由だけ）", () => {
    expect(MAINNET_GAS_REASONS).toEqual({
      gas_estimate_unreadable: "gas_estimate_unavailable",
      gas_limit_over_cap: "gas_limit_too_high",
      fee_unreadable: "fee_estimate_unavailable",
      fee_shape_invalid: "fee_estimate_unavailable",
      gas_price_over_cap: "fee_too_high",
      head_unverified: "fee_estimate_unavailable",
      l1_form_unreadable: "fee_estimate_unavailable",
      operator_fee_nonzero: "fee_estimate_unavailable",
      l1_form_changed: "fee_estimate_unavailable",
      l1_fee_unreadable: "fee_estimate_unavailable",
      l1_fee_over_cap: "fee_too_high",
      cumulative_cap: "gas_cap_reached",
      balance_unreadable: "gas_balance_unavailable",
      funded_frame_exceeded: "gas_cap_reached",
      balance_unexplained: "gas_cap_reached",
      balance_below_reservation: "gas_balance_low",
      readiness_margin_cap: "gas_cap_reached",
      readiness_margin_balance: "gas_balance_low",
      estimate_stale: "fee_estimate_unavailable",
      l1_oracle_missing: "fee_estimate_unavailable",
    });
  });

  test("全て通れば、成分ごとの予約を返す", () => {
    expect(mainnetGasDecisionOf(facts(), POLICY, settleMode())).toEqual({
      ok: true,
      reservation: { gasLimit: 110_000n, maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1n, executionWei: BASE_EXECUTION, l1Wei: BASE_L1, totalWei: BASE_WORST },
    });
  });

  // 検査の順の表。各行はその検査だけを落とす材料（それより前の検査は全て通る）。後ろの行の違反を重ねても、この行の検査が先に答える。
  const ordered: Array<[string, Partial<MainnetGasFacts>, bigint | undefined]> = [
    ["gas_estimate_unreadable", {}, undefined],
    ["gas_limit_over_cap", {}, 160_001n],
    ["fee_unreadable", { fees: undefined }, 88_000n],
    ["fee_shape_invalid", { fees: { maxFeePerGas: 0n, maxPriorityFeePerGas: 0n } }, 88_000n],
    ["gas_price_over_cap", { fees: { maxFeePerGas: PRICE_CAP + 1n, maxPriorityFeePerGas: 1n } }, 88_000n],
    ["head_unverified", { headFresh: false }, 88_000n],
    ["l1_form_unreadable", { form: undefined }, 88_000n],
    ["operator_fee_nonzero", { form: { ...FORM, operatorFeeScalar: 1n } }, 88_000n],
    ["l1_form_changed", { form: { ...FORM, isthmus: false } }, 88_000n],
    ["l1_fee_unreadable", { l1UpperBoundWei: undefined }, 88_000n],
    ["l1_fee_over_cap", { l1UpperBoundWei: MAINNET_L1_FEE_RESERVE_MAX_WEI }, 88_000n],
    ["cumulative_cap", { spentWei: CAP - BASE_WORST + 1n }, 88_000n],
    ["balance_unreadable", { balanceWei: undefined }, 88_000n],
    ["funded_frame_exceeded", { fundedWei: FUNDED + 1n }, 88_000n],
    ["balance_unexplained", { balanceWei: DEFAULT_BALANCE + 1n }, 88_000n],
    ["balance_below_reservation", { balanceWei: BASE_WORST - 1n, fundedWei: BASE_WORST - 1n }, 88_000n],
    // 未解決の予約（上端だけに入る）で累計を上げる。入れた額 = 残高（勘定の範囲の内）。
    ["readiness_margin_cap", { spentWei: CAP - BASE_MARGIN + 1n, balanceWei: BASE_MARGIN - 1n, fundedWei: BASE_MARGIN - 1n }, 88_000n],
    ["readiness_margin_balance", { balanceWei: BASE_MARGIN - 1n, fundedWei: BASE_MARGIN - 1n }, 88_000n],
  ];
  test.each(ordered.map((row, i) => [row[0], i] as const))("順 %s: それより前の検査が全て通り、この検査が落ちる → この原因（決まった理由）", (cause, i) => {
    const [, patch, estimate] = ordered[i]!;
    const decision = mainnetGasDecisionOf(facts(patch), POLICY, settleMode(estimate));
    expect(decision).toEqual({ ok: false, cause, reason: (MAINNET_GAS_REASONS as Readonly<Record<string, string>>)[cause] });
    // 後ろの検査の違反を重ねても、答えは変わらない（前の検査が先）。
    const later = Object.assign({}, ...ordered.slice(i + 1).map((row) => row[1])) as Partial<MainnetGasFacts>;
    const both = mainnetGasDecisionOf(facts({ ...later, ...patch }), POLICY, settleMode(estimate));
    expect(both).toMatchObject({ ok: false, cause });
  });

  test("上限が記録に無い（`gas_cap_init` の前）→ 累計の上限で断る。起動時の形が無い → 形の変化として断る", () => {
    expect(mainnetGasDecisionOf(facts({ capWei: undefined }), POLICY, settleMode())).toMatchObject({ ok: false, cause: "cumulative_cap" });
    expect(mainnetGasDecisionOf(facts({ startForm: undefined }), POLICY, settleMode())).toMatchObject({ ok: false, cause: "l1_form_changed" });
  });

  test("Jovian でない形は、起動時と同じでも受けない（P-T0 (5) の前提は Jovian で測った）", () => {
    const old = { ...FORM, jovian: false };
    expect(mainnetGasDecisionOf(facts({ form: old, startForm: old }), POLICY, settleMode())).toMatchObject({ ok: false, cause: "l1_form_changed" });
  });

  test("準備の判定は 1 件の gas の上限（200,000）で最悪値を取る（見積もりに依らない）", () => {
    const decision = mainnetGasDecisionOf(facts(), POLICY, { kind: "readiness" });
    expect(decision).toMatchObject({ ok: true, reservation: { gasLimit: MAX_GAS, executionWei: MAX_GAS * 10_000_000n, l1Wei: BASE_L1 } });
    expect(mainnetGasDecisionOf(facts({ balanceWei: BASE_MARGIN - 1n, fundedWei: BASE_MARGIN - 1n }), POLICY, { kind: "readiness" })).toMatchObject({ ok: false, cause: "readiness_margin_balance" });
  });

  test("勘定の範囲: 残高は [入れた額 − 確定した実費 − 未解決の予約, 入れた額 − 確定した実費] の内だけ受ける（累計の上限の数え方とは別。両端ちょうどは通り、外は 1 wei でも止める）", () => {
    const f = 1_000_000_000_000_000n;
    const exact = 1_000_000_000_000n;
    const unresolved = 4_000_000_000_000n;
    // 累計（上限の側）は控えめの最大で大きくても、範囲の幅は未解決の予約だけ。
    const at = (balanceWei: bigint) => mainnetGasDecisionOf(facts({ fundedWei: f, spentWei: 9_000_000_000_000n, exactSpentWei: exact, unresolvedReservedWei: unresolved, balanceWei }), POLICY, settleMode());
    expect(at(f - exact - unresolved)).toMatchObject({ ok: true });
    expect(at(f - exact)).toMatchObject({ ok: true });
    expect(at(f - exact - unresolved - 1n)).toMatchObject({ ok: false, cause: "balance_unexplained", reason: "gas_cap_reached" });
    expect(at(f - exact + 1n)).toMatchObject({ ok: false, cause: "balance_unexplained", reason: "gas_cap_reached" });
    // 入れた額が記録に無い → 枠の検査で断る。
    expect(mainnetGasDecisionOf(facts({ fundedWei: undefined }), POLICY, settleMode())).toMatchObject({ ok: false, cause: "funded_frame_exceeded" });
  });

  test("残高の保留（記録に残った説明のつかない残高）がある間は、残高が範囲に戻っても断る", () => {
    expect(mainnetGasDecisionOf(facts({ balanceHold: true }), POLICY, settleMode())).toMatchObject({ ok: false, cause: "balance_unexplained", reason: "gas_cap_reached" });
    expect(mainnetGasDecisionOf(facts({ balanceHold: true }), POLICY, { kind: "readiness" })).toMatchObject({ ok: false, cause: "balance_unexplained" });
  });

  test("数の欄の型を先に確かめる（bigint でない・欠けた欄・負の値は、比べる前に断る）", () => {
    const bad = <T>(v: unknown): T => v as T;
    expect(mainnetGasDecisionOf(facts({ fees: bad({ maxFeePerGas: 10_000_000n }) }), POLICY, settleMode())).toMatchObject({ ok: false, cause: "fee_shape_invalid" });
    expect(mainnetGasDecisionOf(facts({ fees: bad({ maxFeePerGas: 10_000_000, maxPriorityFeePerGas: 1n }) }), POLICY, settleMode())).toMatchObject({ ok: false, cause: "fee_shape_invalid" });
    expect(mainnetGasDecisionOf(facts({ fees: bad({ maxFeePerGas: "10000000", maxPriorityFeePerGas: "1" }) }), POLICY, settleMode())).toMatchObject({ ok: false, cause: "fee_shape_invalid" });
    expect(mainnetGasDecisionOf(facts(), POLICY, settleMode(bad<bigint>(88_000)))).toMatchObject({ ok: false, cause: "gas_estimate_unreadable" });
    expect(mainnetGasDecisionOf(facts(), POLICY, settleMode(bad<bigint>("88000")))).toMatchObject({ ok: false, cause: "gas_estimate_unreadable" });
    expect(mainnetGasDecisionOf(facts({ balanceWei: bad("1000000000000000") }), POLICY, settleMode())).toMatchObject({ ok: false, cause: "balance_unreadable" });
    expect(mainnetGasDecisionOf(facts({ balanceWei: -1n }), POLICY, settleMode())).toMatchObject({ ok: false, cause: "balance_unreadable" });
    expect(mainnetGasDecisionOf(facts({ l1UpperBoundWei: bad(1_000_000_000) }), POLICY, settleMode())).toMatchObject({ ok: false, cause: "l1_fee_unreadable" });
    expect(mainnetGasDecisionOf(facts({ form: bad({ ...FORM, jovian: "true" }) }), POLICY, settleMode())).toMatchObject({ ok: false, cause: "l1_form_unreadable" });
    expect(mainnetGasDecisionOf(facts({ form: bad({ ...FORM, operatorFeeScalar: 0 }) }), POLICY, settleMode())).toMatchObject({ ok: false, cause: "l1_form_unreadable" });
    expect(mainnetGasDecisionOf(facts({ form: bad({ ...FORM, operatorFeeConstant: undefined }) }), POLICY, settleMode())).toMatchObject({ ok: false, cause: "l1_form_unreadable" });
    expect(mainnetGasDecisionOf(facts({ fundedWei: bad(1) }), POLICY, settleMode())).toMatchObject({ ok: false, cause: "funded_frame_exceeded" });
  });
});

/* ═════════════════════════ 4. 起動: 手数料の形、入れた額の枠、上限に達した後 */

describe("起動: 手数料の形を確かめる、入れた額の枠を超えた補充の後は起動しない、上限に達した後も起動はする", () => {
  test("起動時の手数料の形は確かめた頭の block の hash に固定して読み、Jovian でない・運用者の手数料が 0 でない・読めない → 起動しない", async () => {
    const ok = optionsOf();
    await createMainnetFacilitatorForTest(ok);
    const head = ok.stub.node().head().hash;
    const atStart = ok.oracle.reads.filter((r) => r.read !== "getL1FeeUpperBound");
    expect(atStart.map((r) => r.read).sort()).toEqual(["isEcotone", "isFjord", "isIsthmus", "isJovian", "operatorFeeConstant", "operatorFeeScalar"]);
    for (const r of atStart) expect(r.block).toEqual({ blockHash: head });
    for (const prepare of [
      (o: GasOracleState) => void (o.jovian = false),
      (o: GasOracleState) => void (o.ecotone = false),
      (o: GasOracleState) => void (o.operatorFeeScalar = 7n),
      (o: GasOracleState) => void (o.operatorFeeConstant = 7n),
    ]) {
      const error = await startError({ prepare: ({ oracle }) => prepare(oracle) });
      expect(error).toBeInstanceOf(StartupError);
      expect((error as Error).message).toBe("l1_fee_form_unverified");
    }
    // P-T11（R-j 3 回目）: 読めない・形の違う答え（期限・失敗・語でない・真偽でない）は、確かめた違いと分けて一時の `l1_fee_form_unavailable`
    // （起動しないことは同じ）。この 2 つは以前 `l1_fee_form_unverified` を期待していた（名前のある期待の変更）。
    for (const prepare of [
      (o: GasOracleState) => void o.failing.add("isJovian"),
      (o: GasOracleState) => void o.raw.set("operatorFeeScalar", "0x"),
      (o: GasOracleState) => void o.raw.set("isJovian", `0x${"0".repeat(63)}2`),
    ]) {
      const error = await startError({ prepare: ({ oracle }) => prepare(oracle) });
      expect(error).toBeInstanceOf(StartupError);
      expect((error as Error).message).toBe("l1_fee_form_unavailable");
    }
  });

  test("最初の起動: 上限の初期の行に、その時の残高を入れた額（`fundedWei`）として書く。枠（0.002 ETH）を超える残高では起動しない", async () => {
    const first = await harness({ balance: FUNDED });
    expect(first.journal.records).toEqual([{ type: "gas_cap_init", network: NETWORK, capWei: CAP.toString(), fundedWei: FUNDED.toString(), signer: SIGNER_LC, at: NOW_MS }]);
    expect(((await startError({ balance: FUNDED + 1n })) as Error).message).toBe("gas_funded_over_frame");
  });

  test("最初の起動の基準: 残高と nonce は確かめた頭の hash に固定して読み、nonce 0（使っていない署名者）で、申告した入れた額と同じ時だけ書く", async () => {
    const first = await harness({ balance: 7_000n });
    const head = first.stub.node().head().hash;
    expect(first.oracle.accountReads.map((r) => r.method).sort()).toEqual(["eth_getBalance", "eth_getTransactionCount"]);
    for (const r of first.oracle.accountReads) expect(r.block).toEqual({ blockHash: head });
    expect(first.journal.records[0]).toMatchObject({ type: "gas_cap_init", fundedWei: "7000" });
    // 頭の残高が申告と違う（どちらの向きも）→ 起動しない・何も書かない。
    for (const headBalance of [6_999n, 7_001n]) {
      const o = optionsOf({ balance: 7_000n, headBalance, initialFunded: 7_000n });
      await expect(createMainnetFacilitatorForTest(o)).rejects.toThrow("initial_funding_mismatch");
      expect(o.journal.records).toEqual([]);
    }
    // 申告が無い → 起動しない。
    expect(((await startError({ initialFunded: null })) as Error).message).toBe("initial_funding_undeclared");
    // 署名者が使われている（nonce 1）→ 起動しない。
    expect(((await startError({ prepare: ({ oracle }) => void (oracle.accountNonce = 1n) })) as Error).message).toBe("signer_not_fresh");
    // 読めない → 起動しない。
    expect(((await startError({ prepare: ({ oracle }) => void oracle.accountFailing.add("eth_getBalance") })) as Error).message).toBe("gas_balance_unavailable");
    expect(((await startError({ prepare: ({ oracle }) => void oracle.accountFailing.add("eth_getTransactionCount") })) as Error).message).toBe("gas_balance_unavailable");
  });

  test("2 回目からの起動は最初の基準を読まない（申告は使わない）", async () => {
    const h = await harness({ rows: [], initialFunded: null });
    expect(h.oracle.accountReads).toEqual([]);
  });

  test("Codex R3 #3: 入れた額は署名者に結び付く。初期の行に署名者を書き、違う署名者（同じ残高・合う env）では残高も読まずに起動しない。道具も断る", async () => {
    const first = await harness({ balance: DEFAULT_BALANCE });
    expect(first.journal.records).toEqual([capInit(CAP, DEFAULT_BALANCE)]);
    const other = signer();
    const o = optionsOf({ journal: first.journal.records, balance: DEFAULT_BALANCE, signer: other });
    await expect(createMainnetFacilitatorForTest(o)).rejects.toThrow("gas_signer_mismatch");
    expect(o.r.calls).not.toContain("balance");
    expect(o.journal.records).toEqual(first.journal.records);
    // 同じ署名者なら起動する。
    const again = await harness({ journal: first.journal.records, balance: DEFAULT_BALANCE });
    expect(await again.ready()).toBe(true);
    // 停止中の道具も、鍵から求めた署名者が初期の行と違えば書かない。
    const journal = fakeJournal(first.journal.records);
    const lines: string[] = [];
    const deps = { constants: TEST_MAINNET_SHAPE_CONSTANTS, env: mainnetEnv(other), journal, lock: () => ({ release: () => {} }), out: { stdout: () => {}, stderr: (t: string) => void lines.push(t) } };
    expect(await runMainnetRaiseCapForTest(["--add-wei", "5", "--reason", "raise"], deps)).toBe(1);
    expect(lines).toEqual(["evm-facilitator-mainnet: gas_signer_mismatch\n"]);
    expect(journal.records).toEqual(first.journal.records);
  });

  test("説明のつかない残高での起動: 勘定の範囲の外（記録の外の入金・出金）→ 起動しない（`gas_balance_unexplained`。ちょうどなら起動する）", async () => {
    const spent = 5_000_000_000_000n;
    const rows = [capInit(CAP, FUNDED), ...spentRecords(1, spent)];
    for (const balance of [FUNDED - spent + 1n, FUNDED - spent - 1n]) {
      const error = await startError({ journal: rows, balance });
      expect(error).toBeInstanceOf(StartupError);
      expect((error as Error).message).toBe("gas_balance_unexplained");
    }
    const exact = await harness({ journal: rows, balance: FUNDED - spent });
    expect(exact.created.facilitator.gasSpent(NETWORK)).toBe(spent);
  });

  test("journal の入れた額が枠を超える（注入の journal）→ 起動しない", async () => {
    const error = await startError({ journal: [capInit(CAP, FUNDED + 1n)], balance: FUNDED + 1n });
    expect((error as Error).message).toBe("gas_funded_over_frame");
  });

  test("起動時（2 回目から）に残高が読めない → 起動しない（最初の起動の読めない基準は上の試験）", async () => {
    const error = await startError({ rows: [], prepare: ({ r }) => void (r.balance = "fail") });
    expect((error as Error).message).toBe("gas_balance_unavailable");
  });

  test("上限に達した後の再起動: 起動はする（Router は回復だけの状態で動く）が、準備なし・settle は送らずに断る", async () => {
    const h = await harness({ rows: spentRecords(1, CAP), balance: 0n });
    expect(h.created.facilitator.gasSpent(NETWORK)).toBe(CAP);
    expect(await h.ready()).toBe(false);
    await expectRefused(h, await h.settle(body()), "gas_cap_reached", "cumulative_cap");
  });

  test("束の gas の値が承認した値と違う → 起動しない（`mainnet_bundle_mismatch`）。上限は束からも env からも上げられない", async () => {
    const shape = TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!;
    for (const gas of [
      { ...shape.gas, maxCumulativeSpendWei: shape.gas.maxCumulativeSpendWei + 1n },
      { ...shape.gas, maxFundedWei: shape.gas.maxFundedWei + 1n },
      { ...shape.gas, maxGasPriceWei: shape.gas.maxGasPriceWei + 1n },
      { ...shape.gas, maxGasPerTransaction: shape.gas.maxGasPerTransaction + 1 },
      { ...shape.gas, readinessMarginTransactions: 4 },
    ]) {
      const constants: DeploymentConstants = { id: "test-gas-variant", mainnetShape: { ...shape, gas } };
      expect(((await startError({ constants })) as Error).message).toBe("mainnet_bundle_mismatch");
    }
    // journal の `gas_cap_init` が承認した値と違う（env・束で上げた journal）→ 起動しない。
    expect(((await startError({ journal: [capInit(CAP + 1n)] })) as Error).message).toBe(`gas_cap_env_mismatch:${NETWORK}`);
  });
});

/* ═════════════════════════ 5. 組み立てた記録の上の勘定（再起動と運用者の解決をまたぐ） */

describe("勘定: 未解決の予約と失敗した取引の実費は、再起動と運用者の解決をまたいで残る", () => {
  test("unresolved reservation counted: 未解決の意図の予約は累計に入り、network は保留（送信 0）", async () => {
    const h = await harness({ rows: [intent(1, 1_000_000_000_000n, 3_000_000_000n)] });
    expect(h.created.facilitator.gasSpent(NETWORK)).toBe(1_003_000_000_000n);
    expect(h.created.facilitator.heldNetworks()).toEqual([NETWORK]);
    expect(await h.ready()).toBe(false);
    expect(await h.settle(body())).toEqual({ status: 503, body: { success: false, errorReason: "network_held", network: NETWORK } });
    expect(h.arrivals()).toBe(0);
  });

  test("unresolved reservation counted: 運用者の解決（原因を記録）の後も予約は累計に残り、上限の判定に効く", async () => {
    const reserved = CAP - BASE_WORST + 1n;
    const rows = [intent(1, reserved - 1n, 1n), operator(1, "receipt missing: operator checked the signer nonce")];
    // 入れた額は予約以上（範囲の端が負の記録は、それ自体が食い違いで起動しない: Codex R7 #2 (a)）。
    const h = await harness({ rows, balance: reserved });
    expect(h.created.facilitator.gasSpent(NETWORK)).toBe(reserved);
    expect(h.created.facilitator.heldNetworks()).toEqual([]);
    await expectRefused(h, await h.settle(body()), "gas_cap_reached", "cumulative_cap");
    // もう一度起動しても同じ（再生で同じ値）。
    const again = await harness({ rows, balance: reserved });
    expect(again.created.facilitator.gasSpent(NETWORK)).toBe(reserved);
  });

  test("spent capacity never restored: 失敗した取引（revert）の実費は累計に残り、上限と勘定の範囲の両方に効く", async () => {
    const failedCost = CAP - BASE_WORST + 1n;
    const rows = [intent(1, failedCost - 1n, 1n), outcome(1, "reverted", failedCost - 1n, 1n)];
    const h = await harness({ rows, balance: BASE_WORST - 1n });
    expect(h.created.facilitator.gasSpent(NETWORK)).toBe(failedCost);
    await expectRefused(h, await h.settle(body()), "gas_cap_reached", "cumulative_cap");
    // 失敗で減った残高を記録の外の補充で戻す → 勘定の範囲の外として起動しない。
    const refilled = await startError({ journal: h.journal.records, balance: BASE_WORST });
    expect((refilled as Error).message).toBe("gas_balance_unexplained");
  });

  test("spent capacity never restored: 運用者の解決は累計を減らさない（実費が予約を超えた解決は大きい方で数える）", async () => {
    const lower = await harness({ rows: [intent(1, 1_000n, 10n), operator(1, "resolved after receipt review", 5n)] });
    expect(lower.created.facilitator.gasSpent(NETWORK)).toBe(1_010n);
    const higher = await harness({ rows: [intent(1, 1_000n, 10n), operator(1, "actual cost above the reservation", 5_000n)] });
    expect(higher.created.facilitator.gasSpent(NETWORK)).toBe(5_000n);
    // 運用者の解決の後に遅れて載った結果の行も、累計を減らさない。
    const late = await harness({ rows: [intent(1, 1_000n, 10n), operator(1, "resolved before the receipt was found"), outcome(1, "reverted", 500n, 5n)] });
    expect(late.created.facilitator.gasSpent(NETWORK)).toBe(1_010n);
  });

  test("鍵ごとに数える額は、記録した全ての額（予約・実費・運用者の実費）の最大で、決して減らさない（確定しても予約は戻さない）", async () => {
    const h = await harness({ rows: [intent(1, 1_100_000_000_000n, 3_000_000_000n), outcome(1, "settled", 860_000_000_000n, 2_000_000_000n)] });
    expect(h.created.facilitator.gasSpent(NETWORK)).toBe(1_103_000_000_000n);
  });

  test("Codex R2 #1: 確定した鍵は残高の勘定に実費ちょうどで入る（予約との差 241e9 wei を出金の許しにしない。1 wei の出金でも止める）", async () => {
    const rows = [intent(1, 1_100_000_000_000n, 3_000_000_000n), outcome(1, "settled", 860_000_000_000n, 2_000_000_000n)];
    const h = await harness({ rows });
    expect(await h.ready()).toBe(true);
    h.r.balance = DEFAULT_BALANCE - 1n;
    expect(await h.ready()).toBe(false);
    await expectRefused(h, await h.settle(body()), "gas_cap_reached", "balance_unexplained");
    // 起動時も同じ。
    expect(await startError({ journal: [capInit(CAP, DEFAULT_BALANCE + 862_000_000_000n), ...rows], balance: DEFAULT_BALANCE })).toBeUndefined();
    expect(((await startError({ journal: [capInit(CAP, DEFAULT_BALANCE + 862_000_000_000n + 1n), ...rows], balance: DEFAULT_BALANCE })) as Error).message).toBe("gas_balance_unexplained");
    // 運用者の実費のある鍵も、その実費ちょうど（予約の幅を持たない）。
    const op = [intent(2, 1_000_000n, 10n), operator(2, "operator checked the receipt", 400_000n)];
    const ok = await harness({ rows: op });
    ok.r.balance = DEFAULT_BALANCE - 1n;
    await expectRefused(ok, await ok.settle(body()), "gas_cap_reached", "balance_unexplained");
  });

  test("Codex の再現 (i): revert の実費 → 運用者の訂正 5,000 → 後の 2 つ目の revert 6 wei は、起動しない（1 つの鍵に終端の結果は 1 つ）", async () => {
    const rows = [intent(1, 1_000n, 10n), outcome(1, "reverted", 900n, 5n), operator(1, "operator corrected the actual cost", 5_000n), outcome(1, "reverted", 1n, 5n)];
    expect(((await startError({ rows })) as Error).message).toBe("journal_transition_invalid");
    // 2 つ目の結果の無い形では、運用者の訂正の大きい方で数える（6 wei に下がらない）。
    const h = await harness({ rows: rows.slice(0, 3) });
    expect(h.created.facilitator.gasSpent(NETWORK)).toBe(5_000n);
  });

  test("Codex の再現 (ii): 意図 → 送った（submitted）→ `aborted_before_send` は起動しない（予約を 0 にして保留を解く道を作らない）", async () => {
    const nonce = nonceOf(1_001);
    const submitted = { type: "submitted", key: keyOf(nonce), hash: hashOf(1), at: NOW_MS } as JournalRecord;
    const aborted = { type: "aborted_before_send", key: keyOf(nonce), reason: "x", at: NOW_MS } as JournalRecord;
    expect(((await startError({ rows: [intent(1, 1_000n, 10n), submitted, aborted] })) as Error).message).toBe("journal_transition_invalid");
    // 送る前の中止（submitted の無い形）は受け、予約は 0 に戻る（送っていない）。
    const h = await harness({ rows: [intent(1, 1_000n, 10n), aborted] });
    expect(h.created.facilitator.gasSpent(NETWORK)).toBe(0n);
    expect(h.created.facilitator.heldNetworks()).toEqual([]);
  });

  test.each([
    ["確定の後の revert", () => [intent(1, 1_000n, 10n), outcome(1, "settled", 900n, 5n), outcome(1, "reverted", 900n, 5n)]],
    ["結果の取引が送った取引と違う", () => [intent(1, 1_000n, 10n), { type: "submitted", key: keyOf(nonceOf(1_001)), hash: hashOf(2), at: NOW_MS } as JournalRecord, outcome(1, "settled", 900n, 5n)]],
    ["結果の後に別の取引の submitted", () => [intent(1, 1_000n, 10n), outcome(1, "settled", 900n, 5n), { type: "submitted", key: keyOf(nonceOf(1_001)), hash: hashOf(2), at: NOW_MS } as JournalRecord]],
    ["2 つ目の submitted が別の取引", () => [intent(1, 1_000n, 10n), { type: "submitted", key: keyOf(nonceOf(1_001)), hash: hashOf(1), at: NOW_MS } as JournalRecord, { type: "submitted", key: keyOf(nonceOf(1_001)), hash: hashOf(2), at: NOW_MS } as JournalRecord]],
    ["中止していない鍵の 2 つ目の意図", () => [intent(1, 1_000n, 10n), intent(1, 1_000n, 10n)]],
    ["結果の後の中止", () => [intent(1, 1_000n, 10n), outcome(1, "settled", 900n, 5n), { type: "aborted_before_send", key: keyOf(nonceOf(1_001)), reason: "x", at: NOW_MS } as JournalRecord]],
    ["運用者の解決の後の中止", () => [intent(1, 1_000n, 10n), operator(1, "resolved"), { type: "aborted_before_send", key: keyOf(nonceOf(1_001)), reason: "x", at: NOW_MS } as JournalRecord]],
    ["中止の後の結果", () => [intent(1, 1_000n, 10n), { type: "aborted_before_send", key: keyOf(nonceOf(1_001)), reason: "x", at: NOW_MS } as JournalRecord, outcome(1, "settled", 900n, 5n)]],
    ["意図の無い運用者の解決", () => [operator(1, "resolved")]],
    ["中止の後の運用者の解決", () => [intent(1, 1_000n, 10n), { type: "aborted_before_send", key: keyOf(nonceOf(1_001)), reason: "x", at: NOW_MS } as JournalRecord, operator(1, "resolved", 5_000n)]],
    ["鍵が意図の取引（asset・from・nonce）と合わない", () => [{ ...(intent(1, 1_000n, 10n) as Record<string, unknown>), nonce: nonceOf(9_999) } as unknown as JournalRecord]],
  ])("再生の遷移の違反（%s）→ 起動しない（`journal_transition_invalid`）", async (_label, rowsOf) => {
    expect(((await startError({ rows: rowsOf() })) as Error).message).toBe("journal_transition_invalid");
  });
});

/* ═════════════════════════ 6. 記録の形（起動時に確かめる。欠けは 0 と読まない） */

describe("記録の形: mainnet の費用の欄の欠け・食い違いは起動しない（`journal_cost_unverifiable`）", () => {
  const base = (): JournalRecord[] => [capInit(), intent(1, 1_000n, 10n)];
  test("missing l1 fee: 確定・revert の行に L1 の欄が無い → 起動しない（0 と読まない）", async () => {
    for (const type of ["settled", "reverted"] as const) {
      const error = await startError({ journal: [...base(), outcome(1, type, 900n, undefined)] });
      expect((error as Error).message).toBe("journal_cost_unverifiable");
    }
    expect(() => checkMainnetGasJournal([...base(), outcome(1, "settled", 900n, undefined)], NETWORK)).toThrow("journal_cost_unverifiable");
  });

  test.each([
    ["意図の行に成分が無い", () => [capInit(), { ...(intent(1, 1_000n, 10n) as Record<string, unknown>), executionReservedWei: undefined, l1ReservedWei: undefined } as unknown as JournalRecord]],
    ["意図の行の L1 の予約が 0", () => [capInit(), intent(1, 1_000n, 0n)]],
    ["意図の行の成分の和が予約と違う", () => [capInit(), { ...(intent(1, 1_000n, 10n) as Record<string, unknown>), gasReservedWei: "1011" } as unknown as JournalRecord]],
    ["結果の行の成分の和が実費と違う", () => [...base(), { ...(outcome(1, "settled", 900n, 5n) as Record<string, unknown>), gasUsedWei: "906" } as unknown as JournalRecord]],
    ["結果の行の実行の分が予約を超える", () => [...base(), outcome(1, "settled", 1_001n, 5n)]],
    ["結果の行の L1 の分が予約を超える", () => [...base(), outcome(1, "reverted", 900n, 11n)]],
    ["意図の無い結果の行", () => [capInit(), outcome(1, "settled", 900n, 5n)]],
    ["実行の分の欄が形どおりでない", () => [...base(), { ...(outcome(1, "settled", 900n, 5n) as Record<string, unknown>), executionWei: "09" } as unknown as JournalRecord]],
  ])("%s → 起動しない", async (_label, journalOf) => {
    expect(((await startError({ journal: journalOf() })) as Error).message).toBe("journal_cost_unverifiable");
  });

  test("運用者の解決の行は原因（理由）が要る。上限を上げる行も理由が要る（注入の journal でも）", async () => {
    for (const reason of ["", "   ", "line\nbreak"]) {
      expect(((await startError({ journal: [...base(), operator(1, reason)] })) as Error).message).toBe("journal_malformed");
      expect(((await startError({ journal: [capInit(), { type: "gas_cap_raise", network: NETWORK, addWei: "1", reason, at: NOW_MS }] })) as Error).message).toBe("journal_malformed");
    }
  });

  test("ほかの network の行（testnet の上限・意図）は mainnet の journal に置けない", async () => {
    const testnetInit: JournalRecord = { type: "gas_cap_init", network: "eip155:84532", capWei: "1", at: NOW_MS };
    expect(((await startError({ journal: [capInit(), testnetInit] })) as Error).message).toBe("journal_network_mismatch");
  });
});

/* ═════════════════════════ 7. 1 件ごとの費用の記録（receipt から。L1 の欄は明示して読む） */

describe("費用の記録: 成分ごと、秘密を入れない、L1 の欄の欠け・予約の超過・形の崩れは止める", () => {
  const SIGNER = "0x9999999999999999999999999999999999999999";
  const HASH = hashOf(77);
  const BLOCK_HASH = `0x${"bb".repeat(32)}`;
  const reservation: MainnetReservation = { gasLimit: 110_000n, maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1_000n, executionWei: BASE_EXECUTION, l1Wei: BASE_L1, totalWei: BASE_WORST };
  const expected: MainnetCostExpectation = { network: NETWORK, hash: HASH, signer: SIGNER, reservation };
  const receipt = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
    transactionHash: HASH,
    blockHash: BLOCK_HASH,
    blockNumber: "0x1c9c380",
    // block の中の取引の位置と宛先（JSON-RPC の receipt には必ずある。証拠の読み方は欠けを食い違いとする: P-T9c Codex 7）。
    transactionIndex: "0x1",
    from: SIGNER,
    to: MAINNET_USDC.toLowerCase(),
    status: "0x1",
    gasUsed: "0x14ff0", // 86,000
    effectiveGasPrice: "0x989680", // 10,000,000
    l1Fee: "0x3b9aca00", // 1,000,000,000
    ...patch,
  });
  const record = (patch: Record<string, unknown> = {}) => mainnetCostRecordOf({ receipt: receipt(patch), expected, latencyMs: 1_234 });

  test("成分ごとの実費（実行の分 = gasUsed × effectiveGasPrice、L1 の分 = receipt の `l1Fee`）と予約、結果・遅れ・呼び出し側", () => {
    expect(record()).toEqual({
      ok: true,
      record: {
        v: 1,
        network: NETWORK,
        caller: "router",
        transaction: HASH,
        blockNumber: "30000000",
        blockHash: BLOCK_HASH,
        outcome: "settled",
        gasUsed: "86000",
        effectiveGasPriceWei: "10000000",
        executionWei: "860000000000",
        l1FeeWei: "1000000000",
        totalWei: "861000000000",
        reservedExecutionWei: BASE_EXECUTION.toString(),
        reservedL1Wei: BASE_L1.toString(),
        latencyMs: 1_234,
      },
    });
    // 失敗した取引の実費も同じ形で記録する。
    expect(record({ status: "0x0" })).toMatchObject({ ok: true, record: { outcome: "reverted", totalWei: "861000000000" } });
    // 運用者の手数料の欄が 0 なら受ける。
    expect(record({ operatorFeeScalar: "0x0", operatorFeeConstant: "0x0" })).toMatchObject({ ok: true });
  });

  test("missing l1 fee: receipt に `l1Fee` が無い・null → 止める（`l1_fee_missing`。0 と読まない）", () => {
    const missing = receipt();
    delete missing["l1Fee"];
    expect(mainnetCostRecordOf({ receipt: missing, expected, latencyMs: 1 })).toEqual({ ok: false, cause: "l1_fee_missing" });
    expect(record({ l1Fee: null })).toEqual({ ok: false, cause: "l1_fee_missing" });
    expect(record({ l1Fee: undefined })).toEqual({ ok: false, cause: "l1_fee_missing" });
  });

  test("予約を超える実費 → 止める（`cost_above_reservation`）: 実行の分・L1 の分・gas の量・値段のそれぞれ", () => {
    expect(record({ l1Fee: `0x${(BASE_L1 + 1n).toString(16)}` })).toEqual({ ok: false, cause: "cost_above_reservation" });
    expect(record({ l1Fee: `0x${BASE_L1.toString(16)}` })).toMatchObject({ ok: true });
    expect(record({ gasUsed: `0x${(110_001n).toString(16)}`, effectiveGasPrice: "0x1" })).toEqual({ ok: false, cause: "cost_above_reservation" });
    expect(record({ effectiveGasPrice: `0x${(10_000_001n).toString(16)}`, gasUsed: "0x1" })).toEqual({ ok: false, cause: "cost_above_reservation" });
    expect(record({ gasUsed: `0x${(110_000n).toString(16)}` })).toMatchObject({ ok: true });
  });

  test("勘定の形を確かめられない → 止める: 運用者の手数料が 0 でない、欄の形の崩れ、状態の値、取引・署名者の食い違い", () => {
    expect(record({ operatorFeeScalar: "0x1" })).toEqual({ ok: false, cause: "operator_fee_nonzero" });
    expect(record({ operatorFeeConstant: "0x5" })).toEqual({ ok: false, cause: "operator_fee_nonzero" });
    for (const patch of [{ l1Fee: "0xzz" }, { l1Fee: 5 }, { gasUsed: undefined }, { effectiveGasPrice: "12" }, { status: "0x2" }, { blockHash: "0x12" }, { blockNumber: null }, { operatorFeeScalar: "x" }]) {
      expect(record(patch)).toEqual({ ok: false, cause: "receipt_shape_unverifiable" });
    }
    expect(mainnetCostRecordOf({ receipt: null, expected, latencyMs: 1 })).toEqual({ ok: false, cause: "receipt_shape_unverifiable" });
    // 予約の側の数の欄（Codex R2 should-fix (b)）: 欠け・NaN・number・負・成分の和の食い違い → 比べる前に止める（"NaN" を記録しない）。
    const bad = (patch: Record<string, unknown>) => mainnetCostRecordOf({ receipt: receipt(), expected: { ...expected, reservation: { ...reservation, ...patch } as unknown as MainnetReservation }, latencyMs: 1 });
    for (const patch of [{ gasLimit: undefined }, { maxFeePerGas: undefined }, { l1Wei: Number.NaN }, { l1Wei: 5 }, { executionWei: -1n }, { maxPriorityFeePerGas: undefined }, { totalWei: BASE_WORST + 1n }, { executionWei: BASE_EXECUTION + 1n, totalWei: BASE_WORST + 1n }, { maxPriorityFeePerGas: 10_000_001n }]) {
      expect(bad(patch)).toEqual({ ok: false, cause: "reservation_unverifiable" });
    }
    expect(record({ transactionHash: hashOf(78) })).toEqual({ ok: false, cause: "receipt_binding_mismatch" });
    expect(record({ from: ROUTER_SIGNER })).toEqual({ ok: false, cause: "receipt_binding_mismatch" });
    // 大文字小文字の違いは同じ取引・同じ署名者。
    expect(record({ transactionHash: HASH.toUpperCase().replace("0X", "0x"), from: SIGNER.toUpperCase().replace("0X", "0x") })).toMatchObject({ ok: true });
  });

  test("費用の記録に鍵・署名・token・RPC の URL を入れない（目印の値。receipt に余分な欄があっても写さない）", () => {
    const key = generatePrivateKey();
    const result = record({ input: SIGNATURE_MARKER, signature: SIGNATURE_MARKER, privateKey: key, token: OP_TOKEN, url: RPC_URL });
    expect(result.ok).toBe(true);
    const text = JSON.stringify(result);
    for (const marker of [key.slice(2), SIGNATURE_MARKER.slice(2, 40), "MARKER", OP_TOKEN, READY_TOKEN]) expect(text).not.toContain(marker);
  });

  test("receipt の取り込みや費用が後で変わった時に見抜く（取り込み・費用・L1 の欠け）", () => {
    const first = record();
    if (!first.ok) throw new Error("setup");
    expect(mainnetCostChangeOf(first.record, receipt(), expected)).toBeUndefined();
    expect(mainnetCostChangeOf(first.record, null, expected)).toBe("inclusion_changed");
    expect(mainnetCostChangeOf(first.record, receipt({ blockHash: `0x${"cc".repeat(32)}` }), expected)).toBe("inclusion_changed");
    expect(mainnetCostChangeOf(first.record, receipt({ blockNumber: "0x1c9c381" }), expected)).toBe("inclusion_changed");
    expect(mainnetCostChangeOf(first.record, receipt({ gasUsed: "0x14ff1" }), expected)).toBe("cost_changed");
    expect(mainnetCostChangeOf(first.record, receipt({ effectiveGasPrice: "0x98967f" }), expected)).toBe("cost_changed");
    // 後で読んだ実費が予約を超える → 止める（変化の中でも予約の超過は止めの原因で答える）。
    expect(mainnetCostChangeOf(first.record, receipt({ effectiveGasPrice: "0x989681" }), expected)).toBe("cost_above_reservation");
    expect(mainnetCostChangeOf(first.record, receipt({ l1Fee: "0x3b9aca01" }), expected)).toBe("cost_changed");
    expect(mainnetCostChangeOf(first.record, receipt({ status: "0x0" }), expected)).toBe("cost_changed");
    const missing = receipt();
    delete missing["l1Fee"];
    expect(mainnetCostChangeOf(first.record, missing, expected)).toBe("l1_fee_missing");
  });
});

/* ═════════════════════════ 8. 秘密: 送る前の log・spy にも出ない */

describe("秘密: 送る前の検査の log と送信の spy に、鍵・署名・token・RPC の URL が無い", () => {
  test("断った時・送る口に着いた時の全ての log と spy（目印の値）", async () => {
    const h = await harness();
    await h.settle(body());
    h.r.fees = "fail";
    await h.settle(body({ nonce: nonceOf(2) }));
    h.r.fees = { maxFeePerGas: PRICE_CAP + 1n, maxPriorityFeePerGas: 1n };
    await h.settle(body({ nonce: nonceOf(3) }));
    expect(h.refusals().length).toBe(2);
    const text = JSON.stringify({ events: h.events, arrivals: h.created.sendSeamArrivals() }, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
    for (const marker of [h.s.key.slice(2), SIGNATURE_MARKER.slice(2, 40), "MARKER", OP_TOKEN, READY_TOKEN, "reads-secret"]) expect(text).not.toContain(marker);
  });
});

/* ═════════════════════════ 9. 上限を上げるのは停止中の道具だけ */

describe("上限を上げるのは停止中の道具だけ（その行は journal に残る）", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const lockPath = (): string => {
    const dir = mkdtempSync(path.join(tmpdir(), "mainnet-gas-lock-"));
    dirs.push(dir);
    return path.join(dir, "facilitator.lock");
  };
  const out = () => {
    const lines = { stdout: [] as string[], stderr: [] as string[] };
    return { lines, io: { stdout: (t: string) => void lines.stdout.push(t), stderr: (t: string) => void lines.stderr.push(t) } };
  };
  const raiseArgs = (addWei = "1000000000000000", reason = "owner approved top-up 2026-12-17") => ["--add-wei", addWei, "--reason", reason];

  test("核の上限・値段・1 件の gas は核の方針（承認した値）。呼ぶ側の `ChainIo` の値（上限 1 wei・値段 1 wei 等）では変わらない", async () => {
    const r = reads();
    const oracleForm: MainnetFeeForm = { ecotone: true, fjord: true, isthmus: true, jovian: true, operatorFeeScalar: 0n, operatorFeeConstant: 0n };
    const arrivals: MainnetReservation[] = [];
    const io = {
      ...r.io,
      maxFeePerGas: 1n,
      gasCap: 1n,
      maxSettleGas: 1n,
      mainnetGas: { startForm: oracleForm, snapshot: async () => ({ form: oracleForm, l1UpperBoundWei: 1_000_000_000n, headTimestampSeconds: BigInt(NOW_S) }), firstStartBalance: async () => DEFAULT_BALANCE },
      mainnetSeamObserver: (a: { reservation: MainnetReservation }) => void arrivals.push(a.reservation),
      writer: { address: TESTNET_SIGNER as Hex, transferWithAuthorization: async () => hashOf(1) },
    };
    const journal = fakeJournal();
    const core = createEvmFacilitator({ networks: [NETWORK], chains: new Map([[NETWORK, io]]), journal, payToAllowlist: [ROUTER_PAYTO], clock: { now: () => NOW_MS }, frame: { kind: "mainnet", ready: () => true } });
    await core.start();
    expect(journal.records).toEqual([{ type: "gas_cap_init", network: NETWORK, capWei: CAP.toString(), fundedWei: DEFAULT_BALANCE.toString(), signer: TESTNET_SIGNER, at: NOW_MS }]);
    expect(core.gasCap(NETWORK)).toBe(CAP);
    const guard = { token: OP_TOKEN, readinessToken: READY_TOKEN, port: () => BUNDLE_PORT };
    await core.handle(request("POST", "/settle", body(), OP_TOKEN), guard);
    expect(arrivals).toEqual([{ gasLimit: 110_000n, maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1_000n, executionWei: BASE_EXECUTION, l1Wei: BASE_L1, totalWei: BASE_WORST }]);
  });

  test("動いている核に上限を上げる口は無い（口の一覧は固定）", async () => {
    const h = await harness();
    expect(Object.keys(h.created.facilitator).sort()).toEqual(["drain", "gasCap", "gasSpent", "handle", "heldNetworks", "start"]);
    expect(h.created.facilitator.gasCap(NETWORK)).toBe(CAP);
  });

  test("lock が持たれている間（facilitator が動いている）は断り、journal は変わらない", async () => {
    const lock = lockPath();
    const held = acquireFacilitatorLock(lock);
    try {
      const journal = fakeJournal([capInit()]);
      const o = out();
      expect(await runMainnetRaiseCapForTest(raiseArgs(), { constants: TEST_MAINNET_SHAPE_CONSTANTS, env: mainnetEnv(SIGNER), journal, lock: () => acquireFacilitatorLock(lock), out: o.io })).toBe(1);
      expect(o.lines.stderr).toEqual([`evm-facilitator-mainnet: ${LOCKED_MESSAGE}\n`]);
      expect(journal.records).toEqual([capInit()]);
    } finally {
      held.release();
    }
  });

  test("停止中: 理由つきの `gas_cap_raise` を 1 行足し、次の起動の上限が上がる。入れた額の枠は上がらない（承認した値では枠 = 上限なので、残高の側で断る）", async () => {
    const spent = CAP - BASE_WORST + 1n;
    const records = [capInit(CAP, FUNDED), ...spentRecords(1, spent)];
    const before = await harness({ journal: records, balance: FUNDED - spent });
    await expectRefused(before, await before.settle(body()), "gas_cap_reached", "cumulative_cap");
    const journal = fakeJournal(records);
    const o = out();
    const lock = lockPath();
    expect(await runMainnetRaiseCapForTest(raiseArgs(), { constants: TEST_MAINNET_SHAPE_CONSTANTS, env: mainnetEnv(SIGNER), journal, lock: () => acquireFacilitatorLock(lock), clock: { now: () => 42 }, out: o.io })).toBe(0);
    expect(journal.records.at(-1)).toEqual({ type: "gas_cap_raise", network: NETWORK, signer: SIGNER_LC, addWei: "1000000000000000", reason: "owner approved top-up 2026-12-17", at: 42 });
    expect(o.lines.stdout).toEqual([`${JSON.stringify({ event: "cap_raised", network: NETWORK, addWei: "1000000000000000", effectiveCapWei: (CAP + 1_000_000_000_000_000n).toString() })}\n`]);
    // 次の起動: 累計の上限では断らない。入れた額は枠のまま（補充は記録されていない）ので、残高（枠 − 累計）はこの件に足りず、残高の側で断る。
    const after = await harness({ journal: journal.records, balance: FUNDED - spent });
    expect(after.created.facilitator.gasCap(NETWORK)).toBe(CAP + 1_000_000_000_000_000n);
    await expectRefused(after, await after.settle(body()), "gas_balance_low", "balance_below_reservation");
    // 記録の外の補充では起動しない。
    expect(((await startError({ journal: journal.records, balance: FUNDED - spent + 1n })) as Error).message).toBe("gas_balance_unexplained");
    // 使った分が少なければ、上げた上限の内で送る口に着く（上限の行が効いている）。
    const small = [capInit(CAP, DEFAULT_BALANCE + 1_000_000_000_000n), capRaise({ addWei: 1n }), ...spentRecords(1, 1_000_000_000_000n)];
    const ok = await harness({ journal: small });
    expect(ok.created.facilitator.gasCap(NETWORK)).toBe(CAP + 1n);
    await ok.settle(body());
    expect(ok.arrivals()).toBe(1);
    expect(ok.broadcasts()).toBe(0);
  });

  test.each([
    ["理由が無い", ["--add-wei", "1"]],
    ["理由が空白", raiseArgs("1", "  ")],
    ["額が 0", raiseArgs("0")],
    ["額の形が違う", raiseArgs("01")],
    ["network を選ぼうとする", [...raiseArgs("1"), "--network", NETWORK]],
    ["同じ flag が 2 回", ["--add-wei", "1", "--add-wei", "2"]],
  ])("引数が違う（%s）→ 断り、lock も journal も触らない", async (_label, args) => {
    let locks = 0;
    const journal = fakeJournal([capInit()]);
    const o = out();
    expect(await runMainnetRaiseCapForTest(args, { constants: TEST_MAINNET_SHAPE_CONSTANTS, env: mainnetEnv(SIGNER), journal, lock: () => ((locks += 1), { release: () => {} }), out: o.io })).toBe(1);
    expect(locks).toBe(0);
    expect(journal.records).toEqual([capInit()]);
  });

  test("本番の束・上限の初期の行の無い journal・形の崩れた journal には書かない", async () => {
    const o = out();
    const lock = { lock: () => ({ release: () => {} }), env: mainnetEnv(SIGNER) };
    const empty = fakeJournal([]);
    expect(await runMainnetRaiseCapForTest(raiseArgs(), { constants: PRODUCTION_DEPLOYMENT_CONSTANTS, journal: empty, ...lock, out: o.io })).toBe(1);
    expect(await runMainnetRaiseCapForTest(raiseArgs(), { constants: TEST_MAINNET_SHAPE_CONSTANTS, journal: empty, ...lock, out: o.io })).toBe(1);
    const broken = fakeJournal([capInit(), intent(1, 1_000n, 10n), outcome(1, "settled", 900n, undefined)]);
    expect(await runMainnetRaiseCapForTest(raiseArgs(), { constants: TEST_MAINNET_SHAPE_CONSTANTS, journal: broken, ...lock, out: o.io })).toBe(1);
    expect(empty.records).toEqual([]);
    expect(broken.records.length).toBe(3);
  });
});

/* ═════════════════════════ 9b. 入れた額の記録と、残高の照合（Codex R1 #1） */

describe("入れた額は記録に持つ（`gas_cap_init.fundedWei` + 停止中の道具の `addFundedWei`）。残高が勘定の範囲を外れたら止める", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const out = () => {
    const lines = { stdout: [] as string[], stderr: [] as string[] };
    return { lines, io: { stdout: (t: string) => void lines.stdout.push(t), stderr: (t: string) => void lines.stderr.push(t) } };
  };
  /** 停止中の道具。`current` = 道具が新しく確かめた頭に固定して読む署名者の残高（解除だけが読む）。 */
  const stoppedTool = (journal: FakeJournal, args: string[], current: bigint = DEFAULT_BALANCE, s: Signer = SIGNER) => {
    const oracle = gasOracleState();
    oracle.accountBalance = current;
    const stub = chainStub(oracle);
    return runMainnetRaiseCapForTest(args, {
      constants: TEST_MAINNET_SHAPE_CONSTANTS,
      env: mainnetEnv(s),
      transportOf: () => stub.transport(),
      journal,
      lock: () => ({ release: () => {} }),
      clock: { now: () => NOW_MS },
      out: out().io,
    });
  };
  /** 停止中の道具の終わりの値と、道具が読んだ署名者の残高の回数（`eth_getBalance`）。 */
  const stoppedToolReads = async (journal: FakeJournal, args: string[], current: bigint) => {
    const oracle = gasOracleState();
    oracle.accountBalance = current;
    const stub = chainStub(oracle);
    const o = out();
    const code = await runMainnetRaiseCapForTest(args, {
      constants: TEST_MAINNET_SHAPE_CONSTANTS,
      env: mainnetEnv(SIGNER),
      transportOf: () => stub.transport(),
      journal,
      lock: () => ({ release: () => {} }),
      clock: { now: () => NOW_MS },
      out: o.io,
    });
    return { code, stderr: o.lines.stderr.join(""), balanceReads: oracle.accountReads.filter((r) => r.method === "eth_getBalance").length };
  };
  const holdsOf = (records: readonly JournalRecord[]) => records.filter((r) => r.type === "gas_cap_raise" && r.observedBalanceWei !== undefined);
  /** 核が書く保留の行（見た残高と、その時の範囲 [下端, 上端]）。 */
  const holdRow = (observed: bigint, low: bigint, high: bigint) => ({
    type: "gas_cap_raise",
    network: NETWORK,
    signer: SIGNER_LC,
    addWei: "0",
    observedBalanceWei: observed.toString(),
    expectedLowWei: low.toString(),
    expectedHighWei: high.toString(),
    reason: "balance_unexplained",
    at: NOW_MS,
  });

  test("Codex R6 A: 最初の食い違いで journal と署名者は使えなくなる。保留の行は 1 つだけ、再起動も道具（上限・入れた額・損失・解除）も残高を読まずに断る", async () => {
    const first = await harness({ balance: FUNDED });
    expect(await first.ready()).toBe(true);
    first.r.balance = FUNDED / 2n;
    expect(await first.ready()).toBe(false);
    await expectRefused(first, await first.settle(body()), "gas_cap_reached", "balance_unexplained");
    // 戻しても・別の値でも、行は足さない（最初の 1 行だけ）。
    for (const b of [FUNDED, FUNDED / 4n, FUNDED + 1n]) {
      first.r.balance = b;
      expect(await first.ready()).toBe(false);
    }
    expect(holdsOf(first.journal.records)).toEqual([holdRow(FUNDED / 2n, FUNDED, FUNDED)]);
    for (const b of [FUNDED, FUNDED / 2n]) expect(((await startError({ journal: first.journal.records, balance: b })) as Error).message).toBe("gas_balance_unexplained");
    const journal = fakeJournal(first.journal.records);
    for (const args of [
      ["--add-wei", "1", "--reason", "raise"],
      ["--add-loss-wei", (FUNDED / 2n).toString(), "--reason", "withdrawal"],
      ["--add-funded-wei", "1", "--reason", "deposit"],
      ["--add-loss-wei", (FUNDED / 2n).toString(), "--clear-hold", "--reason", "clear"],
    ]) {
      const reads = await stoppedToolReads(journal, args, FUNDED / 2n);
      expect(reads.code, args.join(" ")).toBe(1);
      expect(reads.balanceReads, args.join(" ")).toBe(0);
      // `--clear-hold` は引数の誤り（道具に無い）。ほかは保留の journal として断る（遷移の誤りでなく、保留の理由で）。
      expect(reads.stderr, args.join(" ")).toContain(args.includes("--clear-hold") ? "usage: raise-cap" : "gas_balance_unexplained");
    }
    expect(journal.records.length).toBe(first.journal.records.length);
    // 再生: 保留の後の上限の行（解除の欄があってもなくても）は受けない。
    const cleared = [...journal.records, { type: "gas_cap_raise", network: NETWORK, signer: SIGNER_LC, addWei: "0", lossWei: (FUNDED / 2n).toString(), observedBalanceWei: (FUNDED / 2n).toString(), clearsHold: true, reason: "clear", at: NOW_MS } as JournalRecord];
    expect(() => checkMainnetGasJournal(cleared, NETWORK)).toThrow("journal_malformed");
    expect(((await startError({ journal: cleared, balance: FUNDED / 2n })) as Error).message).toBe("journal_malformed");
    expect(() => checkMainnetGasJournal([...journal.records, capRaise({ addWei: 1n })], NETWORK)).toThrow("journal_transition_invalid");
  });

  test("Codex R6 A（finding 3）: 停止中の道具が入れた額・損失を書く時に読んだ残高が、訂正の前の範囲の外で訂正の後の範囲にも合わなければ、保留を書いて断る（以後ずっと）", async () => {
    const journal = fakeJournal([capInit(CAP, FUNDED)]);
    expect(await stoppedTool(journal, ["--add-loss-wei", "1", "--reason", "fee"], FUNDED / 2n)).toBe(1);
    expect(holdsOf(journal.records)).toEqual([holdRow(FUNDED / 2n, FUNDED, FUNDED)]);
    expect(((await startError({ journal: journal.records, balance: FUNDED })) as Error).message).toBe("gas_balance_unexplained");
    // 範囲の内の残高に合わない訂正は、書かずに断る（保留にはしない: 記録は今の chain と合っている）。
    const fine = fakeJournal([capInit(CAP, DEFAULT_BALANCE)]);
    expect(await stoppedTool(fine, ["--add-loss-wei", "1", "--reason", "not withdrawn yet"], DEFAULT_BALANCE)).toBe(1);
    expect(fine.records).toHaveLength(1);
    // 起きた動きを書く訂正は受ける（出金の後の損失・入金の後の入れた額）。
    expect(await stoppedTool(fine, ["--add-loss-wei", "1", "--reason", "withdrew 1 wei"], DEFAULT_BALANCE - 1n)).toBe(0);
    expect(await stoppedTool(fine, ["--add-funded-wei", "2", "--reason", "deposited 2 wei"], DEFAULT_BALANCE + 1n)).toBe(0);
    expect(holdsOf(fine.records)).toEqual([]);
  });

  test("準備の口（/ready）が先に説明のつかない残高を見ても保留を書き、残高が戻っても断り続ける", async () => {
    const h = await harness({ balance: FUNDED });
    h.r.balance = FUNDED - 1n;
    expect(await h.ready()).toBe(false);
    expect(h.journal.records.filter((r) => (r as Record<string, unknown>)["observedBalanceWei"] !== undefined)).toHaveLength(1);
    h.r.balance = FUNDED;
    expect(await h.ready()).toBe(false);
    await expectRefused(h, await h.settle(body()), "gas_cap_reached", "balance_unexplained");
  });

  test("Codex R5 #3: 期限を過ぎた準備の残高の読み取りが close の後に返っても、その保留の行は lock を放す前に書く", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    let holdsAtRelease: number | undefined;
    const options = optionsOf({ balance: DEFAULT_BALANCE, lock: () => ({ release: () => void (holdsAtRelease = holdsOf(options.journal.records).length) }) });
    const created = await createMainnetFacilitatorForTest(options);
    const balanceOf = options.r.io.reader.nativeBalance!;
    (options.r.io.reader as { nativeBalance: typeof balanceOf }).nativeBalance = async (address) => {
      await gate;
      options.r.balance = 0n;
      return await balanceOf(address);
    };
    const reply = await created.facilitator.handle(request("GET", "/ready", undefined, READY_TOKEN), created.guard);
    expect((reply.body as { networks: Record<string, { ready: boolean }> }).networks[NETWORK]!.ready).toBe(false);
    let closed = false;
    const closing = created.close().then(() => void (closed = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closed).toBe(false);
    expect(holdsAtRelease).toBeUndefined();
    open();
    await closing;
    expect(holdsAtRelease).toBe(1);
  }, 15_000);

  test("Codex R5 #4: 起動の後に writer の address を替えても、替えた口座を読まず、送る口に着かない（核は以後閉じる）", async () => {
    const c = bareCore({ journal: [capInit()] });
    await c.core.start();
    c.io.writer.address = TESTNET_SIGNER as Hex;
    const reply = await c.core.handle(request("POST", "/settle", body(), OP_TOKEN), { token: OP_TOKEN, readinessToken: READY_TOKEN, port: () => BUNDLE_PORT });
    expect(reply.status).toBe(503);
    for (const r of await c.all()) expect(r.status).toBe(503);
    expect(c.arrivals).toHaveLength(0);
    expect(c.balanceAddresses.map((a) => a.toLowerCase())).not.toContain(TESTNET_SIGNER.toLowerCase());
  });

  test("Codex R5 should-fix (a): 頭が 60 秒前で、読み取りに 2 秒かかった → 送る口の直前に頭の古さを見て断る（fee_estimate_unavailable）", async () => {
    const h = await harness();
    h.clock.advance(MAINNET_HEAD_MAX_SKEW_SECONDS * 1000);
    // 60 秒ちょうどは送る口に着く（対照）。
    await h.settle(body({ nonce: nonceOf(7) }));
    expect(h.arrivals()).toBe(1);
    let armed = true;
    h.stub.overrides.unshift((call) => {
      if (armed && call.method === "eth_call") {
        armed = false;
        h.clock.advance(2_000);
      }
      return undefined;
    });
    const reply = await h.settle(body({ nonce: nonceOf(8) }));
    expect(reply).toEqual({ status: 400, body: { success: false, errorReason: "fee_estimate_unavailable", network: NETWORK } });
    expect(h.refusals().at(-1)).toMatchObject({ cause: "head_unverified", sent: false });
    expect(h.arrivals()).toBe(1);
  });

  test("Codex R5 should-fix (b): 運用者の解決は記録した実費を下げられない（道具と再生）", async () => {
    const rows = [capInit(CAP, DEFAULT_BALANCE), intent(1, 1_000_000n, 1_000n), outcome(1, "reverted", 900_000n, 900n)];
    const lower = [...rows, operator(1, "corrected to zero", 0n)];
    expect(() => checkMainnetGasJournal(lower, NETWORK)).toThrow("journal_transition_invalid");
    expect(((await startError({ journal: lower, balance: DEFAULT_BALANCE })) as Error).message).toBe("journal_transition_invalid");
    expect(await stoppedTool(fakeJournal(lower), ["--add-wei", "1", "--reason", "raise"])).toBe(1);
    expect(() => checkMainnetGasJournal([...rows, operator(1, "same", 900_900n)], NETWORK)).not.toThrow();
    expect(() => checkMainnetGasJournal([...rows, operator(1, "higher", 900_901n)], NETWORK)).not.toThrow();
  });

  test("Codex R6 B: 遅れた receipt の実費が運用者の記録した実費より小さい（運用者 900 → revert 505）→ 再生も道具も断る。同じ・大きい実費は受ける", async () => {
    const base = [capInit(CAP, DEFAULT_BALANCE), intent(1, 1_000n, 10n), operator(1, "operator recorded the spend", 900n)];
    for (const type of ["reverted", "settled"] as const) {
      const late = [...base, outcome(1, type, 500n, 5n)];
      expect(() => checkMainnetGasJournal(late, NETWORK), type).toThrow("journal_transition_invalid");
      expect(((await startError({ journal: late, balance: DEFAULT_BALANCE - 505n })) as Error).message).toBe("journal_transition_invalid");
      expect(await stoppedTool(fakeJournal(late), ["--add-wei", "1", "--reason", "raise"])).toBe(1);
      expect(() => checkMainnetGasJournal([...base, outcome(1, type, 895n, 5n)], NETWORK), type).not.toThrow();
      expect(() => checkMainnetGasJournal([...base, outcome(1, type, 900n, 5n)], NETWORK), type).not.toThrow();
    }
  });

  test("Codex R5 should-fix (c): 準備が false なら settle は送る口の前に断る（503 facilitator_not_ready）", async () => {
    const h = await harness({ ready: false });
    const reply = await h.settle(body());
    expect(reply).toEqual({ status: 503, body: { success: false, errorReason: "facilitator_not_ready", network: NETWORK } });
    expect(h.arrivals()).toBe(0);
  });

  test("Codex R4 #2: 準備の読み取りが残高 0 を読んだ後、手数料の読み取りが遅れている間に、補充した残高の settle が来ても送る口に着かない（残高を読み終えた時に保留にする）", async () => {
    const h = await harness({ balance: DEFAULT_BALANCE });
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const reader = h.r.io.reader as { feesPerGas: () => Promise<unknown> };
    const fees = reader.feesPerGas;
    let first = true;
    reader.feesPerGas = async () => {
      if (first) {
        first = false;
        await gate;
      }
      return await fees();
    };
    h.r.balance = 0n;
    const readiness = h.ready();
    await new Promise((resolve) => setTimeout(resolve, 20));
    h.r.balance = DEFAULT_BALANCE;
    await expectRefused(h, await h.settle(body()), "gas_cap_reached", "balance_unexplained");
    open();
    expect(await readiness).toBe(false);
    expect(h.arrivals()).toBe(0);
    // 保留の行は最初の 1 行だけ（R6 A: 以後の観察は書かない）。
    expect(holdsOf(h.journal.records)).toEqual([holdRow(0n, DEFAULT_BALANCE, DEFAULT_BALANCE)]);
  });

  test("Codex R4 should-fix: 範囲の端を負にする訂正（入れた額を超える損失）は道具も再生も断る。負の端の保留は書かない（閉じる）", async () => {
    const journal = fakeJournal([capInit(CAP, DEFAULT_BALANCE)]);
    // 道具は書く行を先に検査し、通る時だけ残高を読む（R6 A。出金の後の残高 0 でも、断る訂正では保留を書かない）。
    expect(await stoppedTool(journal, ["--add-loss-wei", (DEFAULT_BALANCE + 1n).toString(), "--reason", "too much"], 0n)).toBe(1);
    expect(journal.records).toHaveLength(1);
    expect(await stoppedTool(journal, ["--add-loss-wei", DEFAULT_BALANCE.toString(), "--reason", "all of it"], 0n)).toBe(0);
    // 未解決の予約も端に入る: 予約 R のある journal で、損失 入れた額 − R + 1 は断る。
    const reserved = 1_003_000_000_000n;
    const withIntent = fakeJournal([capInit(CAP, DEFAULT_BALANCE), intent(1, 1_000_000_000_000n, 3_000_000_000n)]);
    expect(await stoppedTool(withIntent, ["--add-loss-wei", (DEFAULT_BALANCE - reserved + 1n).toString(), "--reason", "too much"], 0n)).toBe(1);
    expect(withIntent.records).toHaveLength(2);
    expect(await stoppedTool(withIntent, ["--add-loss-wei", (DEFAULT_BALANCE - reserved).toString(), "--reason", "exact"], 0n)).toBe(0);
    // 再生でも断る（注入の journal）。
    const injected = [capInit(CAP, DEFAULT_BALANCE), capRaise({ lossWei: DEFAULT_BALANCE + 1n })];
    expect(() => checkMainnetGasJournal(injected, NETWORK)).toThrow("gas_correction_inconsistent");
    expect(((await startError({ journal: injected, balance: 0n })) as Error).message).toBe("gas_correction_inconsistent");
    // 予約が入れた額を超える記録（下端が負）は、それ自体が食い違い: 保留の行（負の端のまま）を書いて起動しない（Codex R7 #2 (a)）。
    const over = [capInit(CAP, 10n), intent(2, 1_000n, 10n)];
    const o = optionsOf({ journal: over, balance: 20n });
    await expect(createMainnetFacilitatorForTest(o)).rejects.toThrow("gas_balance_unexplained");
    expect(holdsOf(o.journal.records)).toEqual([{ ...holdRow(20n, -1_000n, 10n), at: expect.any(Number) }]);
  });

  test("Codex R7 #1: 起動の残高の読み取りが期限を過ぎて起動が失敗し、その後に 0 を返しても、保留の行を lock を放す前に書く。残高を戻した再起動は断る", async () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const fires: Array<() => void> = [];
    let reading = false;
    let holdsAtRelease: number | undefined;
    const options = optionsOf({
      journal: [capInit(CAP, DEFAULT_BALANCE)],
      balance: DEFAULT_BALANCE,
      lock: () => ({ release: () => void (holdsAtRelease = holdsOf(options.journal.records).length) }),
      prepare: ({ r }) => {
        const balanceOf = r.io.reader.nativeBalance!;
        (r.io.reader as { nativeBalance: typeof balanceOf }).nativeBalance = async (address) => {
          reading = true;
          await gate;
          r.balance = 0n;
          return await balanceOf(address);
        };
      },
    });
    // 起動の残高の読み取りの期限（60 秒）だけを試験から鳴らす。ほかの timer は実時間。
    const timer = (fn: () => void, ms: number): (() => void) => {
      if (reading && ms >= 60_000) {
        fires.push(fn);
        return () => {};
      }
      const t = setTimeout(fn, ms);
      return () => clearTimeout(t);
    };
    const creating = createMainnetFacilitatorForTest({ ...options, timer }).then(
      () => undefined,
      (e: unknown) => e,
    );
    for (let i = 0; i < 200 && fires.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(fires).toHaveLength(1);
    fires[0]!();
    await new Promise((resolve) => setTimeout(resolve, 30));
    // 起動は期限で失敗したが、読み取りが終わるまで lock を放さない。
    expect(holdsAtRelease).toBeUndefined();
    open();
    expect(((await creating) as Error).message).toBe("gas_balance_unavailable");
    expect(holdsAtRelease).toBe(1);
    expect(holdsOf(options.journal.records)).toEqual([{ ...holdRow(0n, DEFAULT_BALANCE, DEFAULT_BALANCE), at: expect.any(Number) }]);
    expect(((await startError({ journal: options.journal.records, balance: DEFAULT_BALANCE })) as Error).message).toBe("gas_balance_unexplained");
  }, 15_000);

  /** 停止中の道具を、`eth_getBalance` の答えだけを試験が出す（取り消しを無視する）transport で動かす。 */
  const lateTool = (lateReadWaitMsForTest?: number) => {
    const D = DEFAULT_BALANCE;
    const journal = fakeJournal([capInit(CAP, D)]);
    const oracle = gasOracleState();
    oracle.accountBalance = D;
    const stub = chainStub(oracle);
    const inner = stub.transport();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const state: { asked: boolean; holdsAtRelease?: number } = { asked: false };
    const transport = {
      send: async (text: string): Promise<string> => {
        if (text.includes("eth_getBalance")) {
          state.asked = true;
          await gate;
          oracle.accountBalance = 0n;
          return await inner.send(text, new AbortController().signal);
        }
        return await inner.send(text, new AbortController().signal);
      },
    };
    const o = out();
    const running = runMainnetRaiseCapForTest(["--add-funded-wei", "1", "--reason", "deposit"], {
      constants: TEST_MAINNET_SHAPE_CONSTANTS,
      env: mainnetEnv(SIGNER),
      transportOf: () => transport,
      journal,
      lock: () => ({ release: () => void (state.holdsAtRelease = holdsOf(journal.records).length) }),
      clock: { now: () => NOW_MS },
      out: o.io,
      ...(lateReadWaitMsForTest === undefined ? {} : { lateReadWaitMsForTest }),
    });
    return { journal, state, open, running, stderr: () => o.lines.stderr.join("") };
  };
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test("Codex R8: 停止中の道具の残高の読み取りが期限（5 秒）を過ぎ、その後に 0 を返しても、保留の行を lock を放す前に書く。残高を戻した再起動は断る", async () => {
    const D = DEFAULT_BALANCE;
    const t = lateTool();
    for (let i = 0; i < 400 && !t.state.asked; i += 1) await sleep(5);
    expect(t.state.asked).toBe(true);
    await sleep(5_300);
    // 読み取りは期限を過ぎたが、答えが来るまで lock を放さない。
    expect(t.state.holdsAtRelease).toBeUndefined();
    t.open();
    expect(await t.running).toBe(1);
    expect(t.stderr()).toContain("gas_balance_unavailable");
    expect(t.state.holdsAtRelease).toBe(1);
    expect(holdsOf(t.journal.records)).toEqual([{ ...holdRow(0n, D, D), at: expect.any(Number) }]);
    expect(((await startError({ journal: t.journal.records, balance: D })) as Error).message).toBe("gas_balance_unexplained");
  }, 20_000);

  test("Codex R8: 残高の読み取りが待つ上限の内に終わらなければ、lock を放さずに shutdown_incomplete で 1。次の起動は自分で残高を範囲と比べる", async () => {
    const D = DEFAULT_BALANCE;
    const t = lateTool(200);
    expect(await t.running).toBe(1);
    expect(t.stderr()).toContain("shutdown_incomplete");
    expect(t.state.holdsAtRelease).toBeUndefined();
    expect(t.journal.records).toHaveLength(1);
    // lock は process の終わりで外れる。次の起動は残高を読んで範囲と比べる（外なら保留の行を書いて止まる、内なら起動する）。
    const outside = optionsOf({ journal: t.journal.records, balance: 0n });
    await expect(createMainnetFacilitatorForTest(outside)).rejects.toThrow("gas_balance_unexplained");
    expect(holdsOf(outside.journal.records)).toEqual([{ ...holdRow(0n, D, D), at: expect.any(Number) }]);
    expect(await startError({ journal: t.journal.records, balance: D })).toBeUndefined();
  }, 20_000);

  test("Codex R9: 待つ上限の後（process の終わりの前）に 0 が返っても、lock を持ったまま保留の行を書く。lock は放さない。残高を戻した再起動は断る", async () => {
    const D = DEFAULT_BALANCE;
    const t = lateTool(200);
    expect(await t.running).toBe(1);
    expect(t.stderr()).toContain("shutdown_incomplete");
    expect(t.journal.records).toHaveLength(1);
    t.open();
    for (let i = 0; i < 400 && holdsOf(t.journal.records).length === 0; i += 1) await sleep(5);
    expect(holdsOf(t.journal.records)).toEqual([{ ...holdRow(0n, D, D), at: expect.any(Number) }]);
    await sleep(50);
    expect(t.state.holdsAtRelease).toBeUndefined();
    expect(((await startError({ journal: t.journal.records, balance: D })) as Error).message).toBe("gas_balance_unexplained");
  }, 20_000);

  test("Codex R7 #2: 損失で予約ちょうどを残し、運用者の実費が予約を 1 wei 超える（範囲 [-1, -1]）→ 起動は保留の行を書いて止まり、後の入れた額の記録も断る", async () => {
    const D = DEFAULT_BALANCE;
    const seq = [capInit(CAP, D), intent(1, 1_000n, 10n), capRaise({ lossWei: D - 1_010n }), operator(1, "operator recorded the spend", 1_011n)];
    expect(checkMainnetGasJournal(seq, NETWORK)).toMatchObject({ retired: false, expectedLowWei: -1n, expectedHighWei: -1n });
    // 起動: 0 を見て、負の端のまま保留の行を書く（閉じるだけにしない）。
    const o = optionsOf({ journal: seq, balance: 0n });
    await expect(createMainnetFacilitatorForTest(o)).rejects.toThrow("gas_balance_unexplained");
    expect(holdsOf(o.journal.records)).toEqual([{ ...holdRow(0n, -1n, -1n), at: expect.any(Number) }]);
    expect(checkMainnetGasJournal(o.journal.records, NETWORK).retired).toBe(true);
    // 後の入れた額の記録は、何も読まずに断る。再起動も止まる。
    const after = fakeJournal(o.journal.records);
    const reads = await stoppedToolReads(after, ["--add-funded-wei", "1", "--reason", "deposit"], 0n);
    expect(reads.code).toBe(1);
    expect(reads.balanceReads).toBe(0);
    expect(reads.stderr).toContain("gas_balance_unexplained");
    expect(after.records.length).toBe(o.journal.records.length);
    expect(((await startError({ journal: after.records, balance: 1n })) as Error).message).toBe("gas_balance_unexplained");
    // 起動の前に道具が先に見ても同じ: 保留の行を書いて断る（入れた額の記録は書かない）。
    const toolFirst = fakeJournal(seq);
    const first = await stoppedToolReads(toolFirst, ["--add-funded-wei", "1", "--reason", "deposit"], 0n);
    expect(first.code).toBe(1);
    expect(first.stderr).toContain("gas_balance_unexplained");
    expect(toolFirst.records.slice(seq.length)).toEqual([{ ...holdRow(0n, -1n, -1n), at: expect.any(Number) }]);
    // 残高が負の端の範囲の内でも、端が負になった後に戻った記録でも、起動は保留の行を書いて止まる（端が負なのは、それ自体が食い違い）。
    const inside = optionsOf({ journal: [capInit(CAP, 10n), intent(2, 1_000n, 10n)], balance: 5n });
    await expect(createMainnetFacilitatorForTest(inside)).rejects.toThrow("gas_balance_unexplained");
    expect(holdsOf(inside.journal.records)).toEqual([{ ...holdRow(5n, -1_000n, 10n), at: expect.any(Number) }]);
    const back = optionsOf({ journal: [capInit(CAP, 10n), intent(2, 1_000n, 10n), operator(2, "operator checked: never sent")], balance: 10n });
    await expect(createMainnetFacilitatorForTest(back)).rejects.toThrow("gas_balance_unexplained");
    expect(holdsOf(back.journal.records)).toEqual([{ ...holdRow(10n, 10n, 10n), at: expect.any(Number) }]);
    // 再生: 負の端の後に保留の行の無い上限の行は遷移の誤り（入れた額で端を戻せない）。
    const cured = [...seq, capRaise({ addFundedWei: 1n })];
    expect(() => checkMainnetGasJournal(cured, NETWORK)).toThrow("journal_transition_invalid");
    expect(((await startError({ journal: cured, balance: 0n })) as Error).message).toBe("journal_transition_invalid");
  });

  test("Codex R7 #2 (b): 書く前の検査（核の追記と道具が使う）は、端を負にする行（運用者の実費・receipt・意図・損失）を断る。端ちょうど 0 は受ける", () => {
    const D = DEFAULT_BALANCE;
    const base = [capInit(CAP, D), intent(1, 1_000n, 10n), capRaise({ lossWei: D - 1_010n })];
    // receipt の実費は予約の成分を超えない（`journal_cost_unverifiable`）ので、receipt が端を負にすることは無い。
    expect(() => checkMainnetAppend(base, operator(1, "operator recorded the spend", 1_011n), NETWORK)).toThrow("journal_transition_invalid");
    expect(() => checkMainnetAppend(base, intent(2, 1n, 1n), NETWORK)).toThrow("journal_transition_invalid");
    expect(() => checkMainnetAppend(base, outcome(1, "reverted", 1_001n, 10n), NETWORK)).toThrow("journal_cost_unverifiable");
    expect(() => checkMainnetAppend(base, capRaise({ lossWei: 1n }), NETWORK)).toThrow("gas_correction_inconsistent");
    for (const row of [operator(1, "operator recorded the spend", 1_010n), outcome(1, "settled", 1_000n, 10n), operator(1, "no actual")]) {
      expect(() => checkMainnetAppend(base, row, NETWORK), row.type).not.toThrow();
    }
    // 負の端の記録（注入）に足せるのは保留の行だけ（退役）。
    const negative = [...base, operator(1, "operator recorded the spend", 1_011n)];
    expect(() => checkMainnetAppend(negative, capRaise({ addWei: 1n }), NETWORK)).toThrow("journal_transition_invalid");
    expect(() => checkMainnetAppend(negative, holdRow(0n, -1n, -1n) as unknown as JournalRecord, NETWORK)).not.toThrow();
  });

  test("Codex R7 should-fix: 診断の sink がある時、組み立ての後・起動の前に内側の writer の address を替えると起動しない（gas_signer_mismatch）", async () => {
    const c = bareCore({ journal: [{ ...capInit(), signer: TESTNET_SIGNER.toLowerCase() } as JournalRecord], diagnostics: true });
    c.io.writer.address = TESTNET_SIGNER as Hex;
    await expect(c.core.start()).rejects.toThrow("gas_signer_mismatch");
    expect(c.arrivals).toHaveLength(0);
  });

  /** 直接組んだ mainnet の核（送る口の spy つき）。 */
  const bareCore = (
    o: {
      journal?: readonly JournalRecord[];
      writer?: string;
      balance?: bigint | "fail";
      firstBalanceGate?: Promise<void>;
      /** 診断の sink を付ける（核は chain の I/O を包む）。 */
      diagnostics?: boolean;
      /** 準備の口（既定は true）。 */
      ready?: () => boolean;
      /** 読み取りの頭の時刻（秒。既定は今）。 */
      headTimestampSeconds?: bigint;
    } = {},
  ) => {
    let now = NOW_MS;
    const clock = { now: () => now, advance: (ms: number) => void (now += ms) };
    const r = reads();
    if (o.balance !== undefined) r.balance = o.balance;
    if (o.firstBalanceGate !== undefined) {
      const gate = o.firstBalanceGate;
      const balanceOf = r.io.reader.nativeBalance!;
      let first = true;
      (r.io.reader as { nativeBalance: typeof balanceOf }).nativeBalance = async (address) => {
        if (first) {
          first = false;
          await gate;
        }
        return await balanceOf(address);
      };
    }
    const form: MainnetFeeForm = { ecotone: true, fjord: true, isthmus: true, jovian: true, operatorFeeScalar: 0n, operatorFeeConstant: 0n };
    const arrivals: MainnetReservation[] = [];
    const balanceAddresses: string[] = [];
    const readBalance = r.io.reader.nativeBalance!;
    (r.io.reader as { nativeBalance: typeof readBalance }).nativeBalance = async (address) => {
      balanceAddresses.push(String(address));
      return await readBalance(address);
    };
    const io = {
      ...r.io,
      maxFeePerGas: 1n,
      gasCap: 1n,
      maxSettleGas: 1n,
      mainnetGas: { startForm: form, snapshot: async () => ({ form, l1UpperBoundWei: 1_000_000_000n, headTimestampSeconds: o.headTimestampSeconds ?? BigInt(NOW_S) }), firstStartBalance: async () => DEFAULT_BALANCE },
      mainnetSeamObserver: (a: { reservation: MainnetReservation }) => void arrivals.push(a.reservation),
      writer: { address: (o.writer ?? SIGNER_LC) as Hex, transferWithAuthorization: async () => hashOf(1) },
    };
    const journal = fakeJournal(o.journal ?? []);
    const core = createEvmFacilitator({
      networks: [NETWORK],
      chains: new Map([[NETWORK, io]]),
      journal,
      payToAllowlist: [ROUTER_PAYTO],
      clock,
      frame: { kind: "mainnet", ready: o.ready ?? (() => true) },
      ...(o.diagnostics === true ? { diagnostics: { emit: () => {} } } : {}),
    });
    const guard = { token: OP_TOKEN, readinessToken: READY_TOKEN, port: () => BUNDLE_PORT };
    const all = async () => [
      await core.handle(request("POST", "/settle", body(), OP_TOKEN), guard),
      await core.handle(request("POST", "/verify", body({ nonce: nonceOf(2) }), OP_TOKEN), guard),
      await core.handle(request("GET", "/ready", undefined, READY_TOKEN), guard),
      await core.handle(request("GET", "/supported", undefined, READY_TOKEN), guard),
    ];
    const settle = (b: unknown = body()) => core.handle(request("POST", "/settle", b, OP_TOKEN), guard);
    const ready = async () => ((await core.handle(request("GET", "/ready", undefined, READY_TOKEN), guard)).body as { networks: Record<string, { ready: boolean }> }).networks[NETWORK]!.ready;
    return { core, journal, arrivals, all, io, r, balanceAddresses, clock, settle, ready };
  };

  test("Codex R6 C(i): 診断の sink がある時も、送る口の直前に送る writer そのものの address を起動で確かめた署名者と比べる（包みの写しに頼らない）", async () => {
    const c = bareCore({ journal: [capInit()], diagnostics: true });
    await c.core.start();
    c.io.writer.address = TESTNET_SIGNER as Hex;
    expect((await c.settle()).status).toBe(503);
    expect(c.arrivals).toHaveLength(0);
    for (const r of await c.all()) expect(r.status).toBe(503);
  });

  test("Codex R6 C(ii): 並んだ準備の口が署名者の違いを見て核を閉じた後に address を戻しても、待っていた settle は送る口に着かない（最後の検査が閉じた状態を見る）", async () => {
    const c = bareCore({ journal: [capInit()] });
    await c.core.start();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const reader = c.io.reader as { feesPerGas: () => Promise<unknown> };
    const fees = reader.feesPerGas;
    let first = true;
    reader.feesPerGas = async () => {
      if (first) {
        first = false;
        await gate;
      }
      return await fees();
    };
    const settling = c.settle();
    await new Promise((resolve) => setTimeout(resolve, 20));
    c.io.writer.address = TESTNET_SIGNER as Hex;
    expect(await c.ready()).toBe(false);
    c.io.writer.address = SIGNER_LC as Hex;
    open();
    expect((await settling).status).not.toBe(200);
    expect(c.arrivals).toHaveLength(0);
  });

  test("Codex R6 C(ii): 読み取りの後（準備の口の callback の中）で並んだ準備が署名者の違いを見て閉じ、address を戻しても、最後の検査が閉じた状態を見て送らない", async () => {
    let armed = false;
    const holder: { c?: ReturnType<typeof bareCore> } = {};
    const c = bareCore({
      journal: [capInit()],
      ready: () => {
        if (armed) {
          armed = false;
          const h = holder.c!;
          h.io.writer.address = TESTNET_SIGNER as Hex;
          void h.ready();
          h.io.writer.address = SIGNER_LC as Hex;
        }
        return true;
      },
    });
    holder.c = c;
    await c.core.start();
    armed = true;
    expect((await c.settle()).status).toBe(503);
    expect(c.arrivals).toHaveLength(0);
    for (const r of await c.all()) expect(r.status).toBe(503);
  });

  test("Codex R6 D: 準備の口（呼ぶ側の callback）が時計を 3,100 ms 進めても、最後の検査で見積もりの古さを見て送らない", async () => {
    let armed = false;
    const holder: { advance?: (ms: number) => void } = {};
    const c = bareCore({
      journal: [capInit()],
      ready: () => {
        if (armed) {
          armed = false;
          holder.advance!(3_100);
        }
        return true;
      },
    });
    holder.advance = c.clock.advance;
    await c.core.start();
    armed = true;
    expect(await c.settle()).toEqual({ status: 400, body: { success: false, errorReason: "fee_estimate_unavailable", network: NETWORK } });
    expect(c.arrivals).toHaveLength(0);
  });

  test("Codex R6 D: 1 時間先の頭の時刻は送らない（先へのずれも ±60 秒）。準備も同じ頭の古さ・ずれを見る（should-fix (a)）", async () => {
    const future = bareCore({ journal: [capInit()], headTimestampSeconds: BigInt(NOW_S + 3_600) });
    await future.core.start();
    expect(await future.settle()).toEqual({ status: 400, body: { success: false, errorReason: "fee_estimate_unavailable", network: NETWORK } });
    expect(future.arrivals).toHaveLength(0);
    expect(await future.ready()).toBe(false);
    const old = bareCore({ journal: [capInit()], headTimestampSeconds: BigInt(NOW_S - 61) });
    await old.core.start();
    expect(await old.ready()).toBe(false);
    await old.settle();
    expect(old.arrivals).toHaveLength(0);
    // ちょうど 60 秒（先・後）は受ける。
    for (const t of [NOW_S - 60, NOW_S + 60]) {
      const edge = bareCore({ journal: [capInit()], headTimestampSeconds: BigInt(t) });
      await edge.core.start();
      expect(await edge.ready()).toBe(true);
      await edge.settle();
      expect(edge.arrivals).toHaveLength(1);
    }
  });

  test("Codex R6 should-fix (b): gas の見積もりの間に署名者が替わる → 503 facilitator_not_ready、核は以後閉じる", async () => {
    const c = bareCore({ journal: [capInit()] });
    await c.core.start();
    const reader = c.io.reader as { estimateTransferGas: (call: unknown) => Promise<bigint> };
    const estimate = reader.estimateTransferGas;
    reader.estimateTransferGas = async (call) => {
      c.io.writer.address = TESTNET_SIGNER as Hex;
      return await estimate(call);
    };
    expect(await c.settle()).toEqual({ status: 503, body: { success: false, errorReason: "facilitator_not_ready", network: NETWORK } });
    c.io.writer.address = SIGNER_LC as Hex;
    for (const r of await c.all()) expect(r.status).toBe(503);
    expect(c.arrivals).toHaveLength(0);
  });

  test("Codex R4 #3: mainnet の核は start の前は全てを断り、start が失敗すれば以後も全てを断る（署名者の違い・ほかの起動の失敗）。送る口 0 回", async () => {
    const before = bareCore();
    for (const reply of await before.all()) expect(reply.status).toBe(503);
    expect(before.arrivals).toHaveLength(0);
    const failures: Array<[string, Parameters<typeof bareCore>[0], string]> = [
      ["署名者の違い", { journal: [capInit()], writer: TESTNET_SIGNER }, "gas_signer_mismatch"],
      ["説明のつかない残高", { journal: [capInit()], balance: DEFAULT_BALANCE + 1n }, "gas_balance_unexplained"],
      ["残高が読めない", { journal: [capInit()], balance: "fail" }, "gas_balance_unavailable"],
      ["journal の形の崩れ", { journal: [{ ...capInit(), signer: undefined } as unknown as JournalRecord] }, "journal_malformed"],
      ["枠を超える入れた額", { journal: [capInit(CAP, FUNDED + 1n)] }, "gas_funded_over_frame"],
    ];
    for (const [label, o, message] of failures) {
      const c = bareCore(o);
      await expect(c.core.start(), label).rejects.toThrow(message);
      for (const reply of await c.all()) expect(reply.status, label).toBe(503);
      expect(c.arrivals, label).toHaveLength(0);
    }
    // start の途中（journal を読んだ後、起動時の残高の読み取りの間）も全てを断る。
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const during = bareCore({ journal: [capInit()], firstBalanceGate: gate });
    const starting = during.core.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const reply of await during.all()) expect(reply.status).toBe(503);
    expect(during.arrivals).toHaveLength(0);
    open();
    await starting;
    // 成功した start の後だけ受ける（送る口に着く）。
    const ok = bareCore({ journal: [capInit()] });
    await ok.core.start();
    await ok.core.handle(request("POST", "/settle", body(), OP_TOKEN), { token: OP_TOKEN, readinessToken: READY_TOKEN, port: () => BUNDLE_PORT });
    expect(ok.arrivals).toHaveLength(1);
  });

  /** ほかの断り（勘定の範囲より前に判定が落ちる条件）を作り、戻す。 */
  const otherRefusals: Array<[string, (h: Harness) => void, (h: Harness) => void]> = [
    ["値段が上限を超える", (h) => void (h.r.fees = { maxFeePerGas: PRICE_CAP + 1n, maxPriorityFeePerGas: 1_000n }), (h) => void (h.r.fees = { maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1_000n })],
    ["手数料が読めない", (h) => void (h.r.fees = "fail"), (h) => void (h.r.fees = { maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1_000n })],
    ["見積もりが大きすぎる", (h) => void (h.r.estimate = 1_000_000n), (h) => void (h.r.estimate = 88_000n)],
    ["見積もりが読めない", (h) => void (h.r.estimate = "fail"), (h) => void (h.r.estimate = 88_000n)],
    ["頭が古い", (h) => h.clock.advance((MAINNET_HEAD_MAX_SKEW_SECONDS + 1) * 1000), (h) => h.clock.advance(-(MAINNET_HEAD_MAX_SKEW_SECONDS + 1) * 1000)],
    ["手数料の形が変わった", (h) => void (h.oracle.jovian = false), (h) => void (h.oracle.jovian = true)],
    ["運用者の手数料が 0 でない", (h) => void (h.oracle.operatorFeeConstant = 1n), (h) => void (h.oracle.operatorFeeConstant = 0n)],
    ["L1 の口が読めない", (h) => void h.oracle.failing.add("getL1FeeUpperBound"), (h) => void h.oracle.failing.clear()],
    ["L1 の予約が上限を超える", (h) => void (h.oracle.l1UpperBound = MAINNET_L1_FEE_RESERVE_MAX_WEI), (h) => void (h.oracle.l1UpperBound = 1_000_000_000n)],
    [
      "見積もりが古い",
      (h) =>
        void (h.r.onRead = (name) => {
          if (name !== "balance") return;
          h.clock.advance(MAINNET_ESTIMATE_MAX_AGE_MS + 1);
          staleAdvancedMs += MAINNET_ESTIMATE_MAX_AGE_MS + 1;
        }),
      (h) => {
        h.r.onRead = () => {};
        h.clock.advance(-staleAdvancedMs);
        staleAdvancedMs = 0;
      },
    ],
  ];
  let staleAdvancedMs = 0;

  // 準備の口の「見積もりが古い」は、時計が準備の読み取りの期限も越えるので残高そのものが読めない（読めない残高は保留を書かない）。settle の道だけで見る。
  test.each(
    otherRefusals.flatMap(([label, worsen, restore]) =>
      (["settle", "ready"] as const).filter((path) => !(label === "見積もりが古い" && path === "ready")).map((path) => [label, path, worsen, restore] as const),
    ),
  )(
    "Codex R3 #1: ほかの断り（%s）の間に記録の外の出金があっても、%s の読み取りで保留を書く。条件と残高が戻っても断り続け、再起動も止まる",
    async (_label, path, worsen, restore) => {
      const h = await harness({ balance: DEFAULT_BALANCE });
      worsen(h);
      h.r.balance = DEFAULT_BALANCE - 1n;
      if (path === "settle") {
        // 断る（理由はその条件の理由か、判定の順で後の条件なら `balance_unexplained`。どちらでも送らない）。
        const reply = await h.settle(body());
        expect(reply.status).toBe(400);
        expect(h.arrivals()).toBe(0);
      } else {
        expect(await h.ready()).toBe(false);
      }
      expect(holdsOf(h.journal.records)).toEqual([{ ...holdRow(DEFAULT_BALANCE - 1n, DEFAULT_BALANCE, DEFAULT_BALANCE), at: expect.any(Number) }]);
      // 補充して条件も戻す: 準備なし・settle は断る（送る口に着かない）。
      restore(h);
      h.r.balance = DEFAULT_BALANCE;
      expect(await h.ready()).toBe(false);
      await expectRefused(h, await h.settle(body({ nonce: nonceOf(2) })), "gas_cap_reached", "balance_unexplained");
      expect(((await startError({ journal: h.journal.records, balance: DEFAULT_BALANCE })) as Error).message).toBe("gas_balance_unexplained");
    },
  );

  test("Codex R3 #1: 累計の上限で断る間の出金も保留を書く（上限の断りが先でも）", async () => {
    const spent = CAP - BASE_WORST + 1n;
    const records = [capInit(CAP, FUNDED), ...spentRecords(1, spent)];
    const h = await harness({ journal: records, balance: FUNDED - spent });
    h.r.balance = FUNDED - spent - 1n;
    await expectRefused(h, await h.settle(body()), "gas_cap_reached", "cumulative_cap");
    expect(holdsOf(h.journal.records)).toEqual([holdRow(FUNDED - spent - 1n, FUNDED - spent, FUNDED - spent)]);
  });

  test("Codex R3 should-fix (b): 保留の行が書けなければ、この process は以後全てを断る（戻さない）", async () => {
    const h = await harness({ balance: DEFAULT_BALANCE });
    h.journal.append = async () => {
      throw new Error("disk full");
    };
    h.r.balance = DEFAULT_BALANCE - 1n;
    await h.settle(body());
    expect(h.events.some((e) => e["event"] === "balance_hold_unrecorded")).toBe(true);
    h.r.balance = DEFAULT_BALANCE;
    expect(await h.created.facilitator.handle(request("GET", "/ready", undefined, READY_TOKEN), h.created.guard)).toEqual({ status: 503, body: { error: "draining" } });
    expect((await h.verify(body({ nonce: nonceOf(2) }))).status).toBe(503);
    expect((await h.settle(body({ nonce: nonceOf(3) }))).status).toBe(503);
    expect(h.arrivals()).toBe(0);
  });

  test("頼んでいない入金（1 wei）: 動いている間は準備なし・settle は断る。再起動も止まり、停止中に記録しても戻らない（R6 A）", async () => {
    const h = await harness({ balance: DEFAULT_BALANCE });
    h.r.balance = DEFAULT_BALANCE + 1n;
    expect(await h.ready()).toBe(false);
    await expectRefused(h, await h.settle(body()), "gas_cap_reached", "balance_unexplained");
    expect(((await startError({ journal: h.journal.records, balance: DEFAULT_BALANCE + 1n })) as Error).message).toBe("gas_balance_unexplained");
    const journal = fakeJournal(h.journal.records);
    expect(await stoppedTool(journal, ["--add-funded-wei", "1", "--reason", "unsolicited deposit recorded"], DEFAULT_BALANCE + 1n)).toBe(1);
    expect(journal.records.length).toBe(h.journal.records.length);
    expect(((await startError({ journal: journal.records, balance: DEFAULT_BALANCE + 1n })) as Error).message).toBe("gas_balance_unexplained");
  });

  test("記録の外の出金（1 wei）: 動いている間は準備なし・settle は断る", async () => {
    const h = await harness({ balance: DEFAULT_BALANCE });
    h.r.balance = DEFAULT_BALANCE - 1n;
    expect(await h.ready()).toBe(false);
    await expectRefused(h, await h.settle(body()), "gas_cap_reached", "balance_unexplained");
  });

  test("枠を超える入れた額の記録は断る（ちょうど枠までは受ける）", async () => {
    const journal = fakeJournal([capInit(CAP, FUNDED - 10n)]);
    expect(await stoppedTool(journal, ["--add-funded-wei", "11", "--reason", "top-up"])).toBe(1);
    expect(journal.records.length).toBe(1);
    // 入れた額の記録は、入金の後の残高（新しい範囲の内）で受ける（R6 A: 道具は入れた額・損失を書く時に残高を読む）。
    expect(await stoppedTool(journal, ["--add-funded-wei", "10", "--reason", "top-up"], FUNDED)).toBe(0);
    expect(journal.records.at(-1)).toEqual({ type: "gas_cap_raise", network: NETWORK, signer: SIGNER_LC, addWei: "0", addFundedWei: "10", reason: "top-up", at: NOW_MS });
    // 注入の journal で枠を超える記録 → 起動しない。journal の検査そのものも断る（道具が読む時にも効く）。
    expect(((await startError({ journal: [capInit(CAP, FUNDED), capRaise({ addFundedWei: 1n })], balance: FUNDED + 1n })) as Error).message).toBe("gas_funded_over_frame");
    expect(() => checkMainnetGasJournal([capInit(CAP, FUNDED), capRaise({ addFundedWei: 1n })], NETWORK)).toThrow("gas_funded_over_frame");
    expect(() => checkMainnetGasJournal([capInit(CAP, FUNDED + 1n)], NETWORK)).toThrow("gas_funded_over_frame");
    expect(() => checkMainnetGasJournal([capInit(CAP, FUNDED), capRaise({ addFundedWei: 0n, lossWei: 0n })], NETWORK)).toThrow("journal_malformed");
    expect(() => checkMainnetGasJournal([{ type: "gas_cap_init", network: NETWORK, capWei: CAP.toString(), signer: SIGNER_LC, at: NOW_MS } as JournalRecord], NETWORK)).toThrow("journal_malformed");
    // 保留の行の形（額の欄を持たない、範囲の外の見た残高、記録の範囲と同じ範囲）。
    const raise = (o: Record<string, unknown>) => ({ type: "gas_cap_raise", network: NETWORK, signer: SIGNER_LC, addWei: "0", reason: "r", at: NOW_MS, ...o }) as unknown as JournalRecord;
    const hold = (o: Record<string, unknown> = {}) => raise({ observedBalanceWei: "1", expectedLowWei: "5", expectedHighWei: "5", ...o });
    // 入れた額 5（記録の範囲 [5, 5]）の journal。
    const init5 = capInit(CAP, 5n);
    expect(() => checkMainnetGasJournal([init5, hold()], NETWORK)).not.toThrow();
    expect(() => checkMainnetGasJournal([init5, hold({ lossWei: "1" })], NETWORK)).toThrow("journal_malformed");
    expect(() => checkMainnetGasJournal([init5, hold({ addWei: "1" })], NETWORK)).toThrow("journal_malformed");
    expect(() => checkMainnetGasJournal([init5, hold({ expectedHighWei: undefined })], NETWORK)).toThrow("journal_malformed");
    expect(() => checkMainnetGasJournal([init5, hold({ observedBalanceWei: "5" })], NETWORK)).toThrow("journal_malformed");
    expect(() => checkMainnetGasJournal([init5, hold({ expectedLowWei: "6" })], NETWORK)).toThrow("journal_malformed");
    expect(() => checkMainnetGasJournal([init5, hold({ expectedLowWei: "4" })], NETWORK)).toThrow("journal_transition_invalid");
    expect(() => checkMainnetGasJournal([capInit(), hold()], NETWORK)).toThrow("journal_transition_invalid");
    // R6 A: 解除の欄は無い（形の誤り）。保留の後は上限の行（2 つ目の保留・上限・入れた額・損失）を全て受けない。
    expect(() => checkMainnetGasJournal([init5, raise({ lossWei: "4", observedBalanceWei: "1", clearsHold: true })], NETWORK)).toThrow("journal_malformed");
    expect(() => checkMainnetGasJournal([init5, hold(), raise({ lossWei: "4", observedBalanceWei: "1", clearsHold: true })], NETWORK)).toThrow("journal_malformed");
    for (const after of [hold({ observedBalanceWei: "0" }), raise({ addWei: "4" }), raise({ lossWei: "4" }), raise({ addFundedWei: "4" })]) {
      expect(() => checkMainnetGasJournal([init5, hold(), after], NETWORK)).toThrow("journal_transition_invalid");
    }
    // 保留の後でも鍵の行（記録の続き）は受ける（起動は保留で止まる）。
    expect(() => checkMainnetGasJournal([capInit(CAP, 5_000n), intent(1, 1_000n, 3n), raise({ observedBalanceWei: "1", expectedLowWei: "3997", expectedHighWei: "5000" }), outcome(1, "settled", 900n, 3n)], NETWORK)).not.toThrow();
    // 上限の行の署名者は初期の行と同じ（Codex R3 #3）。
    expect(() => checkMainnetGasJournal([capInit(), raise({ addWei: "1", signer: TESTNET_SIGNER })], NETWORK)).toThrow("gas_signer_mismatch");
    expect(() => checkMainnetGasJournal([capInit(), raise({ addWei: "1", signer: undefined })], NETWORK)).toThrow("gas_signer_mismatch");
    expect(() => checkMainnetGasJournal([init5, hold({ signer: TESTNET_SIGNER })], NETWORK)).toThrow("gas_signer_mismatch");
    expect(() => checkMainnetGasJournal([{ ...capInit(), signer: SIGNER.address } as JournalRecord], NETWORK)).toThrow("journal_malformed");
  });

  test("未解決の予約は「使ったかもしれない」: 残高が [入れた額 − 予約, 入れた額] の内なら起動し、下端より 1 wei 少ないと止まる", async () => {
    const rows = [capInit(CAP, DEFAULT_BALANCE), intent(1, 1_000_000_000_000n, 3_000_000_000n)];
    for (const balance of [DEFAULT_BALANCE, DEFAULT_BALANCE - 1_003_000_000_000n]) {
      const h = await harness({ journal: rows, balance });
      expect(h.created.facilitator.heldNetworks()).toEqual([NETWORK]);
    }
    expect(((await startError({ journal: rows, balance: DEFAULT_BALANCE - 1_003_000_000_001n })) as Error).message).toBe("gas_balance_unexplained");
  });
});

/* ═════════════════════════ 9c. 動いている facilitator は lock を持つ（Codex R1 #4） */

describe("停止中だけ: 動いている mainnet の facilitator は journal の lock を持ち、上限の道具は断られる", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test("試験の入口で起動した facilitator が動いている間は道具を断り、閉じた後は受ける。新しい上限は再起動の後だけ効く", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mainnet-gas-lock-"));
    dirs.push(dir);
    const lockFile = path.join(dir, "facilitator.lock");
    const options = optionsOf({ lock: () => acquireFacilitatorLock(lockFile) });
    const created = await createMainnetFacilitatorForTest(options);
    const lines: string[] = [];
    const deps = { constants: TEST_MAINNET_SHAPE_CONSTANTS, env: mainnetEnv(SIGNER), journal: options.journal, lock: () => acquireFacilitatorLock(lockFile), clock: { now: () => 9 }, out: { stdout: () => {}, stderr: (t: string) => void lines.push(t) } };
    const before = options.journal.records.length;
    expect(await runMainnetRaiseCapForTest(["--add-wei", "5", "--reason", "raise"], deps)).toBe(1);
    expect(lines).toEqual([`evm-facilitator-mainnet: ${LOCKED_MESSAGE}\n`]);
    expect(options.journal.records.length).toBe(before);
    expect(created.facilitator.gasCap(NETWORK)).toBe(CAP);
    await created.close();
    expect(await runMainnetRaiseCapForTest(["--add-wei", "5", "--reason", "raise"], deps)).toBe(0);
    // 動いていた核の上限は変わらない。再起動した核だけが新しい上限を読む。
    expect(created.facilitator.gasCap(NETWORK)).toBe(CAP);
    const restarted = await createMainnetFacilitatorForTest({ ...optionsOf({ journal: options.journal.records, lock: () => acquireFacilitatorLock(lockFile) }) });
    expect(restarted.facilitator.gasCap(NETWORK)).toBe(CAP + 5n);
    await restarted.close();
  });

  test("Codex R2 #3: 閉じる途中の要求がある間は lock を持ち続け、終わってから放す。閉じた後の核と listen の許可は使えない", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mainnet-gas-lock-"));
    dirs.push(dir);
    const lockFile = path.join(dir, "facilitator.lock");
    let releases = 0;
    const options = optionsOf({
      lock: () => {
        const real = acquireFacilitatorLock(lockFile);
        return { release: () => ((releases += 1), real.release()) };
      },
    });
    const created = await createMainnetFacilitatorForTest(options);
    // SDK の verify で止まる settle（処理中）。
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    options.r.sdk = async () => (await gate, { isValid: true, payer: FROM });
    const inFlight = created.facilitator.handle(request("POST", "/settle", body(), OP_TOKEN), created.guard);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const closing = created.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // 閉じる途中: 新しい要求は断り、lock はまだ持っている（道具は断られる）。
    expect((await created.facilitator.handle(request("POST", "/settle", body({ nonce: nonceOf(9) }), OP_TOKEN), created.guard)).status).toBe(503);
    expect(releases).toBe(0);
    const lines: string[] = [];
    const deps = { constants: TEST_MAINNET_SHAPE_CONSTANTS, env: mainnetEnv(SIGNER), journal: options.journal, lock: () => acquireFacilitatorLock(lockFile), clock: { now: () => 9 }, out: { stdout: () => {}, stderr: (t: string) => void lines.push(t) } };
    expect(await runMainnetRaiseCapForTest(["--add-wei", "5", "--reason", "raise"], deps)).toBe(1);
    // 処理中の要求が終わる → 閉じ終わり、lock を 1 度だけ放す。
    open();
    await inFlight;
    await closing;
    expect(releases).toBe(1);
    await created.close();
    expect(releases).toBe(1);
    expect(await runMainnetRaiseCapForTest(["--add-wei", "5", "--reason", "raise"], deps)).toBe(0);
    // 閉じた核は答えず、listen（試験の入口・核の口のどちらも）は許可が無い。
    expect((await created.facilitator.handle(request("GET", "/ready", undefined, READY_TOKEN), created.guard)).status).toBe(503);
    await expect(created.listen(0)).rejects.toThrow();
    await expect(listenMainnetFacilitator(created.facilitator, OP_TOKEN, 0, "127.0.0.1", READY_TOKEN)).rejects.toThrow();
  });

  test("Codex R2 #3: listen している核を閉じると、lock を放す前に listener も閉じる（port はもう接続を受けない）", async () => {
    let releases = 0;
    let port = 0;
    const connects = (): Promise<boolean> =>
      new Promise((resolve) => {
        const socket = connect({ host: "127.0.0.1", port });
        socket.once("connect", () => (socket.destroy(), resolve(true)));
        socket.once("error", () => resolve(false));
      });
    const options = optionsOf({ lock: () => ({ release: () => void (releases += 1) }) });
    const created = await createMainnetFacilitatorForTest(options);
    const bound = await created.listen(0);
    port = bound.port;
    expect(await connects()).toBe(true);
    await created.close();
    expect(releases).toBe(1);
    expect(await connects()).toBe(false);
  });

  test("Codex R3 should-fix (a): bind の途中の listen と同時に閉じると、bind の終わりを待って listener を閉じてから lock を放す", async () => {
    // 空いている port を 1 つ選ぶ（閉じた後に、その port が接続を受けないことを見る）。
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const connects = (): Promise<boolean> =>
      new Promise((resolve) => {
        const socket = connect({ host: "127.0.0.1", port });
        socket.once("connect", () => (socket.destroy(), resolve(true)));
        socket.once("error", () => resolve(false));
      });
    let releases = 0;
    let listenSettled = false;
    let settledAtRelease: boolean | undefined;
    const options = optionsOf({ lock: () => ({ release: () => void ((releases += 1), (settledAtRelease = listenSettled)) }) });
    const created = await createMainnetFacilitatorForTest(options);
    // listen（許可を使い、bind の直前の確かめ直しを待つ）の直後に閉じる。
    const listening = created.listen(port).then(
      () => ((listenSettled = true), "bound"),
      () => ((listenSettled = true), "refused"),
    );
    await created.close();
    expect(releases).toBe(1);
    // lock を放した時には、bind の途中の listen は終わっていた（閉じた listener を残して放さない）。
    expect(settledAtRelease).toBe(true);
    expect(await listening).toBe("refused");
    expect(await connects()).toBe(false);
  });

  test("lock が取れなければ起動しない（journal を読む前）。起動の失敗では lock を放す", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mainnet-gas-lock-"));
    dirs.push(dir);
    const lockFile = path.join(dir, "facilitator.lock");
    const held = acquireFacilitatorLock(lockFile);
    let loads = 0;
    const options = optionsOf({ lock: () => acquireFacilitatorLock(lockFile) });
    const load = options.journal.load.bind(options.journal);
    options.journal.load = async () => ((loads += 1), await load());
    await expect(createMainnetFacilitatorForTest(options)).rejects.toThrow(LOCKED_MESSAGE);
    expect(loads).toBe(0);
    held.release();
    // 起動の失敗（説明のつかない残高）: lock は放され、次の起動が取れる。
    const failing = optionsOf({ journal: [capInit(CAP, DEFAULT_BALANCE)], balance: DEFAULT_BALANCE + 1n, lock: () => acquireFacilitatorLock(lockFile) });
    await expect(createMainnetFacilitatorForTest(failing)).rejects.toThrow("gas_balance_unexplained");
    const next = acquireFacilitatorLock(lockFile);
    next.release();
  });
});

/* ═════════════════════════ 9d. 永続の journal（ファイル）の往復（Codex R1 should-fix (b)） */

describe("ファイルの journal: mainnet の行（上限・入れた額・成分・運用者の解決）を書いて読み直し、再起動をまたいで同じ勘定", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test("初期の行 → 停止中の引き上げ → 運用者の解決のある記録を、ファイルから読んで起動する", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mainnet-gas-journal-"));
    dirs.push(dir);
    const file = path.join(dir, "journal", "facilitator.ndjson");
    const first = createFileJournal(file, nodeJournalFs, { mainnetNetwork: NETWORK });
    // 1 回目の起動（ファイル）: 初期の行を書く。
    const o1 = optionsOf({ balance: DEFAULT_BALANCE });
    const c1 = await createMainnetFacilitatorForTest({ ...o1, journal: first });
    await c1.close();
    await first.close();
    // 停止中: 引き上げと、意図・運用者の解決（試験が直接書く）。
    const second = createFileJournal(file, nodeJournalFs, { mainnetNetwork: NETWORK });
    await second.load();
    await second.append(capRaise({ addWei: 7n, addFundedWei: 0n, reason: "raise" }));
    await second.append(intent(1, 1_000n, 10n));
    await second.append(operator(1, "operator resolved after review", 2_000n));
    await second.close();
    // 2 回目の起動（ファイルから読む）。残高 = 入れた額 − 運用者の実費。
    const third = createFileJournal(file, nodeJournalFs, { mainnetNetwork: NETWORK });
    const o2 = optionsOf({ balance: DEFAULT_BALANCE - 2_000n });
    const c2 = await createMainnetFacilitatorForTest({ ...o2, journal: third });
    expect(c2.facilitator.gasCap(NETWORK)).toBe(CAP + 7n);
    expect(c2.facilitator.gasSpent(NETWORK)).toBe(2_000n);
    expect(c2.facilitator.heldNetworks()).toEqual([]);
    // 動いている核が説明のつかない残高を見る → 保留の行をファイルに書く。
    o2.r.balance = DEFAULT_BALANCE;
    await c2.facilitator.handle(request("POST", "/settle", body(), OP_TOKEN), c2.guard);
    await c2.close();
    await third.close();
    // 3 回目の起動（ファイルから読む）: 残高が範囲の内に戻っていても、保留が残っているので起動しない。
    const fourth = createFileJournal(file, nodeJournalFs, { mainnetNetwork: NETWORK });
    const o3 = optionsOf({ balance: DEFAULT_BALANCE - 2_000n });
    await expect(createMainnetFacilitatorForTest({ ...o3, journal: fourth })).rejects.toThrow("gas_balance_unexplained");
    await fourth.close();
  });

  test("testnet の読み方は mainnet の行を受けない（既定のまま）。mainnet の読み方は別の network の行を受けない", () => {
    const line = JSON.stringify({ type: "gas_cap_init", network: NETWORK, capWei: "1", fundedWei: "1", signer: SIGNER_LC, at: 1 });
    expect(() => parseJournalLine(line, 1)).toThrow();
    expect(parseJournalLine(line, 1, { mainnetNetwork: NETWORK })).toMatchObject({ type: "gas_cap_init", fundedWei: "1", signer: SIGNER_LC });
    // 署名者の欠け・形の違い（大文字を含む）は読まない（Codex R3 #3）。
    expect(() => parseJournalLine(JSON.stringify({ type: "gas_cap_init", network: NETWORK, capWei: "1", fundedWei: "1", at: 1 }), 1, { mainnetNetwork: NETWORK })).toThrow();
    expect(() => parseJournalLine(JSON.stringify({ type: "gas_cap_init", network: NETWORK, capWei: "1", fundedWei: "1", signer: SIGNER.address.toUpperCase().replace("0X", "0x"), at: 1 }), 1, { mainnetNetwork: NETWORK })).toThrow();
    expect(() => parseJournalLine(JSON.stringify({ type: "gas_cap_raise", network: NETWORK, addWei: "1", reason: "r", at: 1 }), 1, { mainnetNetwork: NETWORK })).toThrow();
    expect(() => parseJournalLine(JSON.stringify({ type: "gas_cap_init", network: "eip155:84532", capWei: "1", at: 1 }), 1, { mainnetNetwork: NETWORK })).toThrow();
    expect(() => parseJournalLine(JSON.stringify({ type: "gas_cap_init", network: NETWORK, capWei: "1", at: 1 }), 1, { mainnetNetwork: NETWORK })).toThrow();
  });
});

/* ═════════════════════════ 9e. 1 つの判定の読み取りは 1 つの新しい頭に（Codex R1 should-fix (a)） */

describe("送る前と準備の読み取り: 新しい頭を 1 つ読み、手数料の形と L1 の口はその hash に固定する。止まった node・古い見積もりでは送らない", () => {
  test("実行時の手数料の形と L1 の口の読み取りは、同じ頭の hash に固定する", async () => {
    const h = await harness();
    h.oracle.reads.length = 0;
    await h.settle(body());
    expect(h.arrivals()).toBe(1);
    const head = h.stub.node().head().hash;
    expect(h.oracle.reads.length).toBe(7);
    for (const r of h.oracle.reads) expect(r.block).toEqual({ blockHash: head });
  });

  test("止まった node（頭が古い）: 速く答えても送らない（`head_unverified`）、準備なし", async () => {
    const h = await harness();
    h.clock.advance((MAINNET_HEAD_MAX_SKEW_SECONDS + 1) * 1000);
    expect(await h.ready()).toBe(false);
    await expectRefused(h, await h.settle(body()), "fee_estimate_unavailable", "head_unverified");
  });

  test("準備（verify・/ready）も見積もりの寿命を守る: 読み取りが寿命を超えれば準備なし", async () => {
    const h = await harness();
    h.r.onRead = (name) => {
      if (name === "balance") h.clock.advance(MAINNET_ESTIMATE_MAX_AGE_MS + 1);
    };
    expect(await h.ready()).toBe(false);
    expect((await h.verify(body())).status).toBe(503);
  });

  test("壊れた手数料の見積もり（優先分の欠け）は送らない（Codex R1 #3）", async () => {
    const h = await harness();
    h.r.fees = { maxFeePerGas: 10_000_000n } as unknown as Reads["fees"];
    expect(await h.ready()).toBe(false);
    await expectRefused(h, await h.settle(body()), "fee_estimate_unavailable", "fee_shape_invalid");
  });
});

/* ═════════════════════════ 10. 照合の成功は gas の検査に依らない（送らない道） */

describe("使用済みの authorization の照合は送らない道（gas の検査を通らずに答える）", () => {
  // P-T9c（Codex 9 の後の決定）: mainnet の形の核は自分でない取引の実行を成功にしない（以前は 200）。gas の検査を通らずに答えるのは同じ。
  test("値段が上限を超えていても、使用済みで一致する取引の照合は gas の検査を通らず 500 `authorization_used_unmatched`（送信 0）", async () => {
    const h = await harness();
    const receipt: ReceiptView = {
      status: "success",
      blockNumber: LATEST - 10n,
      gasUsed: 86_000n,
      effectiveGasPrice: 10_000_000n,
      logs: [{ address: MAINNET_USDC, topics: [TRANSFER_TOPIC, `0x${"0".repeat(24)}${FROM.slice(2).toLowerCase()}`, `0x${"0".repeat(24)}${ROUTER_PAYTO.slice(2)}`], data: `0x${(100_000n).toString(16).padStart(64, "0")}` }],
    };
    const io = h.r.io.reader as unknown as Record<string, unknown>;
    io["authorizationState"] = async () => true;
    io["authorizationUsedLogs"] = async () => [{ transactionHash: hashOf(9), blockNumber: LATEST - 10n }];
    io["receipt"] = async () => receipt;
    h.r.fees = { maxFeePerGas: PRICE_CAP * 10n, maxPriorityFeePerGas: 1n };
    const reply = await h.settle(body());
    expect(reply).toEqual({ status: 500, body: { success: false, errorReason: "authorization_used_unmatched", network: NETWORK } });
    expect(h.arrivals()).toBe(0);
    expect(h.broadcasts()).toBe(0);
  });
});

/* ═════════════════════════ P-T13b の 4b と 2d: L1 の値上がりを覆う block の数、その場の読み直しの比べ方 */

describe("L1 の値上がりを覆う block の数（P-T13b の 4b）", () => {
  test("18（origin の遅れ 16 + 取り込みまでの待ち 2）。係数は 9^18/8^18 で、切り上げ", () => {
    expect(MAINNET_L1_ESCALATION_BLOCKS).toBe(18);
    // 測った L1 の上限の最大（9,594,475,966 wei）の予約は、L1 の予約の上限（1e12 wei）の内。
    const reserved = mainnetL1ReservationOf(9_594_475_966n);
    expect(reserved).toBe((9_594_475_966n * 9n ** 18n + 8n ** 18n - 1n) / 8n ** 18n);
    expect(reserved).toBeLessThan(MAINNET_L1_FEE_RESERVE_MAX_WEI);
    expect(reserved).toBeGreaterThan(9_594_475_966n * 8n);
  });
});

describe("その場の読み直しの後に、署名した取引を送ってよいか（`readinessWithinSignedOf`。P-T13b の 2d）", () => {
  const reservationOf = (gasLimit: bigint, maxFeePerGas: bigint, tip: bigint, l1Wei: bigint) => ({
    gasLimit,
    maxFeePerGas,
    maxPriorityFeePerGas: tip,
    executionWei: gasLimit * maxFeePerGas,
    l1Wei,
    totalWei: gasLimit * maxFeePerGas + l1Wei,
  });
  const feesOf = (base: bigint, tip: bigint) => ({ maxFeePerGas: (base * 12n) / 10n + tip, maxPriorityFeePerGas: tip, baseFeePerGas: base });
  // 署名した値: 基本料 7,500,000・優先分 1,000 → 9,001,000。gas 110,000、L1 の予約 1,000,000。
  const signed = reservationOf(110_000n, 9_001_000n, 1_000n, 1_000_000n);
  const againOf = (fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }, l1Wei = signed.l1Wei, gasLimit = signed.gasLimit) => reservationOf(gasLimit, fees.maxFeePerGas, fees.maxPriorityFeePerGas, l1Wei);
  const base = { spentExcludingOwnWei: 0n, capWei: 10n ** 15n, balanceWei: 10n ** 15n };
  const check = (fees: Record<string, unknown>, over: Record<string, unknown> = {}): boolean =>
    readinessWithinSignedOf({ freshFees: fees, again: againOf(fees as never), signed, ...base, ...over } as never);

  test("見積もりが署名した値以下 → 通す（基本料を返さない読み取りでも）", () => {
    expect(check(feesOf(7_500_000n, 1_000n))).toBe(true);
    expect(check(feesOf(5_000_000n, 1_000n))).toBe(true);
    expect(check({ maxFeePerGas: 9_001_000n, maxPriorityFeePerGas: 1_000n })).toBe(true);
  });

  test("見積もりは越えたが、基本料 + 優先分が署名した値の内 → 通す。境は「ちょうど」まで", () => {
    expect(check(feesOf(8_000_000n, 1_000n))).toBe(true);
    // 基本料 + 優先分 = 9,001,000（ちょうど）→ 通す。1 wei 越えれば通さない。
    expect(check(feesOf(9_000_000n, 1_000n))).toBe(true);
    expect(check(feesOf(9_000_001n, 1_000n))).toBe(false);
  });

  test("優先分は、署名した値と読み直した値の大きい方で比べる", () => {
    // 読み直した優先分が小さい: 署名した優先分（1,000）で比べる。基本料 9,000,500 + 1,000 > 9,001,000 → 通さない。
    expect(check(feesOf(9_000_500n, 1n))).toBe(false);
    expect(check(feesOf(9_000_000n, 1n))).toBe(true);
    // 読み直した優先分が大きい: その値で比べる。
    expect(check(feesOf(7_500_000n, 1_501_000n))).toBe(true);
    expect(check(feesOf(7_500_000n, 1_501_001n))).toBe(false);
  });

  test("見積もりが下がっていても、基本料があれば必ず比べる: 勧めの優先分が下がり、基本料が上がった時は通さない", () => {
    // 署名した値: 基本料 5,000,000・優先分 3,000,000 → 9,000,000。
    const high = reservationOf(110_000n, 9_000_000n, 3_000_000n, 1_000_000n);
    const againFor = (fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }) => reservationOf(high.gasLimit, fees.maxFeePerGas, fees.maxPriorityFeePerGas, high.l1Wei);
    // 読み直し: 基本料 7,000,000・優先分 1,000 → 見積もり 8,401,000（下がった）。基本料 + 署名した優先分 = 10,000,000 > 9,000,000。
    const fresh = feesOf(7_000_000n, 1_000n);
    expect(fresh.maxFeePerGas).toBeLessThan(high.maxFeePerGas);
    expect(readinessWithinSignedOf({ freshFees: fresh, again: againFor(fresh), signed: high, ...base })).toBe(false);
    // 境: 基本料 6,000,000 なら、6,000,000 + 3,000,000 = 9,000,000（ちょうど）で通す。1 wei 越えれば通さない。
    expect(readinessWithinSignedOf({ freshFees: feesOf(6_000_000n, 1_000n), again: againFor(feesOf(6_000_000n, 1_000n)), signed: high, ...base })).toBe(true);
    expect(readinessWithinSignedOf({ freshFees: feesOf(6_000_001n, 1_000n), again: againFor(feesOf(6_000_001n, 1_000n)), signed: high, ...base })).toBe(false);
    // 基本料を返さない読み取りでは、見積もりどうしの比べ（今までと同じ）: 下がっていれば通す。
    const { baseFeePerGas: _omitted, ...withoutBase } = fresh;
    expect(readinessWithinSignedOf({ freshFees: withoutBase, again: againFor(fresh), signed: high, ...base })).toBe(true);
  });

  test("見積もりが越えた時に、基本料が無い・形が違う・見積もりと合わない → 通さない", () => {
    const fees = feesOf(8_000_000n, 1_000n);
    expect(check({ maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas })).toBe(false);
    for (const bad of [0n, -1n, 8_000_000, "8000000", null, fees.maxFeePerGas + 1n]) expect(check({ ...fees, baseFeePerGas: bad })).toBe(false);
    // 正の値でも、見積もりの式（基本料 × 12 / 10 の切り捨て + 優先分）と合わない基本料は使わない（小さく偽っても、送る範囲は広がらない）。
    for (const bad of [1n, 7_999_999n, 8_000_001n, 7_500_000n]) expect(check({ ...fees, baseFeePerGas: bad })).toBe(false);
    // 見積もりが署名した値以下でも、基本料があって合わなければ通さない（形の違う値も）。
    const lower = feesOf(7_000_000n, 1_000n);
    for (const bad of [1n, 6_999_999n, 0n, "7000000", null]) expect(check({ ...lower, baseFeePerGas: bad })).toBe(false);
    expect(check(lower)).toBe(true);
    // 判定に使った見積もりと、比べに使う見積もりが違う。
    expect(readinessWithinSignedOf({ freshFees: fees, again: againOf(feesOf(8_100_000n, 1_000n)), signed, ...base })).toBe(false);
    expect(readinessWithinSignedOf({ freshFees: undefined, again: againOf(fees), signed, ...base })).toBe(false);
  });

  test("L1 の予約・gas の上限は、1 でも越えたら通さない（値段が下がっていても）", () => {
    const lower = feesOf(5_000_000n, 1_000n);
    expect(readinessWithinSignedOf({ freshFees: lower, again: againOf(lower, signed.l1Wei + 1n), signed, ...base })).toBe(false);
    expect(readinessWithinSignedOf({ freshFees: lower, again: againOf(lower, signed.l1Wei, signed.gasLimit + 1n), signed, ...base })).toBe(false);
    expect(readinessWithinSignedOf({ freshFees: lower, again: againOf(lower, signed.l1Wei - 1n), signed, ...base })).toBe(true);
  });

  test("もとの予約（署名した値）が、上限と残高の内にあること（予約は 1 回だけ数える）", () => {
    const lower = feesOf(5_000_000n, 1_000n);
    // 読み直した値は安いが、署名した予約の合計は上限・残高を越える。
    expect(check(lower, { spentExcludingOwnWei: base.capWei - signed.totalWei })).toBe(true);
    expect(check(lower, { spentExcludingOwnWei: base.capWei - signed.totalWei + 1n })).toBe(false);
    expect(check(lower, { balanceWei: signed.totalWei })).toBe(true);
    expect(check(lower, { balanceWei: signed.totalWei - 1n })).toBe(false);
    for (const field of ["spentExcludingOwnWei", "capWei", "balanceWei"]) {
      for (const bad of [undefined, -1n, 1, "1"]) expect(check(lower, { [field]: bad })).toBe(false);
    }
  });

  test("成分の合わない予約は通さない", () => {
    const fees = feesOf(7_500_000n, 1_000n);
    expect(readinessWithinSignedOf({ freshFees: fees, again: { ...againOf(fees), totalWei: 1n }, signed, ...base })).toBe(false);
    expect(readinessWithinSignedOf({ freshFees: fees, again: againOf(fees), signed: { ...signed, executionWei: 1n }, ...base })).toBe(false);
  });
});
