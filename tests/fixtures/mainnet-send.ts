/**
 * 自前の facilitator の mainnet の形の送信と復旧の試験の部品（タスク P-T9c）。
 *
 * - 鍵はその場で作る試験用の鍵だけ。chain は合成の transport（`chain-rpc.ts`）と手数料の口の答え（`mainnet-gas-oracle.ts`）に、
 *   送る口（`eth_sendRawTransaction`）と receipt の答えを足したもの。本当の RPC・本当の鍵は使わない。
 * - journal と控えの偽物は、書いた順を 1 つの列（`order`）に積む（「行 → 控え → 読み直し → 送信」の順を試験が見る）。
 * - 控えの digest は実装と別に、Router と同じ連鎖（`chainDigestOfHeader`・`chainDigestNext`）で求める。
 */
import { keccak256, parseTransaction } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import {
  mainnetPolicyDigestOf,
  transferCalldataOf,
  type FacilitatorCopy,
  type FacilitatorJournal,
  type FacilitatorRequest,
  type FacilitatorResponse,
  type Hex,
  type JournalRecord,
  type ReceiptView,
  type VerifyResult,
} from "../../tools/evm-facilitator.js";
import { createMainnetFacilitatorForTest, type MainnetChainReads, type MainnetFacilitatorEntryOptions } from "../../tools/evm-facilitator-mainnet.js";
import { chainDigestNext, chainDigestOfHeader, type JournalCheckpoint } from "../../src/core/mainnet-records.js";
import { MAINNET_FACILITATOR_ENV } from "../../src/shared/self-facilitator.js";
import { STAGE_A_APPROVED } from "../../src/deployment-constants.js";
import { ChainRpcStub, StubChain, TOPIC_AUTHORIZATION_USED, TOPIC_TRANSFER, topicOfAddress, wordOfUint, type StubOverride } from "./chain-rpc.js";
import { gasOracleOverride, gasOracleState, type GasOracleState } from "./mainnet-gas-oracle.js";
import { MAINNET_NETWORK, MAINNET_USDC, TEST_MAINNET_SHAPE_CONSTANTS } from "./mainnet-shape-config.js";

export const NETWORK = MAINNET_NETWORK;
export const NOW_S = 1_800_000_000;
export const NOW_MS = NOW_S * 1000;
export const LATEST = 30_000_000n;
export const FROM = "0xfCea8a897Af225BD00cf815Bf41966CA6Bf60bF1";
export const ROUTER_PAYTO = "0x1111111111111111111111111111111111111111";
const ROUTER_SIGNER = "0x2222222222222222222222222222222222222222";
const ROUTER_REFUND = "0x3333333333333333333333333333333333333333";
const TESTNET_SIGNER = "0x4444444444444444444444444444444444444444";
export const OP_TOKEN = "op-token-MARKER-0123456789abcdefghijklmnop";
export const READY_TOKEN = "ready-token-MARKER-0123456789abcdefghijkl";
export const RPC_URL = "https://send-rpc.example.invalid/v1/RPC-MARKER-KEY";
/** 支払いの署名（r・s・v の目印）。 */
export const SIGNATURE_MARKER = `0x${"5e".repeat(65)}`;
export const BUNDLE_PORT = 18402;
export const DEPLOYMENT_ID = "0123456789abcdef0123456789abcdef";
export const OTHER_DEPLOYMENT_ID = "fedcba9876543210fedcba9876543210";
export const CAP = STAGE_A_APPROVED.gas.maxCumulativeSpendWei;
export const DEFAULT_BALANCE = 1_000_000_000_000_000n;
export const AMOUNT = 100_000n;

export const nonceOf = (i: number): Hex => `0x${i.toString(16).padStart(64, "0")}`;
export const keyOf = (nonce: Hex): string => [NETWORK, MAINNET_USDC.toLowerCase(), FROM.toLowerCase(), nonce].join("|");
export const txHashOf = (raw: string): Hex => keccak256(raw as Hex).toLowerCase() as Hex;

/* ───────────────────────── 合成の読み取り（settle の読み取りと SDK の verify） */

export interface Reads {
  readonly io: MainnetChainReads;
  readonly calls: string[];
  estimate: bigint | "fail";
  fees: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; baseFeePerGas?: bigint } | "fail";
  balance: bigint | "fail";
  used: boolean;
  /** `AuthorizationUsed` の log の答え（reader の `authorizationUsedLogs`）。 */
  usedLogs: Array<{ transactionHash: Hex; blockNumber: bigint }>;
  /** reader の `receipt` の答え（hash ごと。無ければ `undefined`）。 */
  readerReceipts: Map<string, ReceiptView>;
  onRead: (name: string) => void;
  sdk: () => Promise<VerifyResult>;
}

export function reads(order?: string[]): Reads {
  const r: Reads = {
    calls: [],
    estimate: 88_000n,
    fees: { maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1_000n },
    balance: DEFAULT_BALANCE,
    used: false,
    usedLogs: [],
    readerReceipts: new Map(),
    onRead: () => {},
    sdk: async () => ({ isValid: true, payer: FROM }),
    io: undefined as unknown as MainnetChainReads,
  };
  const value = <T>(name: string, v: T | "fail"): T => {
    r.calls.push(name);
    order?.push(`read:${name}`);
    r.onRead(name);
    if (v === "fail") throw new Error("rpc failed");
    return v;
  };
  (r as { io: MainnetChainReads }).io = {
    maxLogRange: 5_000n,
    reader: {
      authorizationState: async () => value("authorizationState", r.used),
      blockNumber: async () => value("blockNumber", LATEST),
      // 合成の chain（`chainOf`: 1 block 1 秒、頭 = LATEST が NOW_S）と同じ時刻（P-T9c Codex 7: reader と正規の block で時刻が合うこと）。
      blockTimestamp: async (n) => value("blockTimestamp", NOW_S - Number(LATEST - n)),
      authorizationUsedLogs: async () => value("getLogs", r.usedLogs),
      receipt: async (hash) => value("receipt", r.readerReceipts.get(hash.toLowerCase())),
      waitForReceipt: async () => value("waitForReceipt", undefined),
      feesPerGas: async () => value("feesPerGas", r.fees),
      estimateTransferGas: async () => value("estimateGas", r.estimate),
      nativeBalance: async () => value("balance", r.balance),
    },
    verify: async () => {
      r.calls.push("sdkVerify");
      return await r.sdk();
    },
  };
  return r;
}

/* ───────────────────────── 要求 */

export function body(o: { nonce?: Hex; validBefore?: number } = {}): Record<string, unknown> {
  const amount = AMOUNT.toString();
  const requirements = { scheme: "exact", network: NETWORK, asset: MAINNET_USDC, amount, payTo: ROUTER_PAYTO, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
  const authorization = { from: FROM, to: ROUTER_PAYTO, value: amount, validAfter: "0", validBefore: String(o.validBefore ?? NOW_S + 3_000), nonce: o.nonce ?? nonceOf(1) };
  return { x402Version: 2, paymentPayload: { x402Version: 2, accepted: requirements, payload: { authorization, signature: SIGNATURE_MARKER } }, paymentRequirements: requirements };
}

export function request(method: string, url: string, payload: unknown, token: string): FacilitatorRequest {
  return {
    method,
    url,
    headers: { host: `127.0.0.1:${BUNDLE_PORT}`, "content-type": "application/json", authorization: `Bearer ${token}` },
    body: payload === undefined ? "" : JSON.stringify(payload),
  };
}

/* ───────────────────────── journal と控え（書いた順を `order` に積む） */

export interface OrderedJournal extends FacilitatorJournal {
  records: JournalRecord[];
  /** 真を返した行は書かずに reject する。 */
  failWhen?: (record: JournalRecord) => boolean;
  /** promise を返した行は、それが終わるまで書き終えない（止まる書き込み）。 */
  gate?: (record: JournalRecord) => Promise<void> | undefined;
}

export function orderedJournal(order: string[], initial: readonly JournalRecord[] = []): OrderedJournal {
  // 追記は呼んだ順に 1 つずつ（本物のファイルの journal と同じ: 前の追記が終わるまで次を書かない）。
  let chain: Promise<void> = Promise.resolve();
  const j: OrderedJournal = {
    records: [...initial],
    load: async () => j.records.map((r) => JSON.parse(JSON.stringify(r)) as JournalRecord),
    append: (record) => {
      const next = chain.then(async () => {
        order.push(`row:${record.type}`);
        const gate = j.gate?.(record);
        if (gate !== undefined) await gate;
        if (j.failWhen?.(record) === true) throw new Error("journal write failed");
        j.records.push(JSON.parse(JSON.stringify(record)) as JournalRecord);
      });
      chain = next.catch(() => {});
      return next;
    },
  };
  return j;
}

export type CopyMode = "ok" | "fail" | "hang" | { readonly delayMs: number };

export interface OrderedCopy extends FacilitatorCopy {
  value: unknown;
  readonly writes: JournalCheckpoint[];
  mode: CopyMode;
  /** 書き始めた時に呼ぶ（書いている間に chain を変える試験）。 */
  onWrite?: (checkpoint: JournalCheckpoint) => void;
}

export function orderedCopy(order: string[], initial?: JournalCheckpoint): OrderedCopy {
  const c: OrderedCopy = {
    value: initial,
    writes: [],
    mode: "ok",
    read: async () => (c.value === undefined ? undefined : JSON.parse(JSON.stringify(c.value))),
    write: async (checkpoint) => {
      order.push(`copy:${checkpoint.seq}`);
      c.onWrite?.(checkpoint);
      const mode = c.mode;
      if (mode === "fail") throw new Error("copy write failed");
      if (mode === "hang") return await new Promise<void>(() => {});
      if (typeof mode === "object") await new Promise((resolve) => setTimeout(resolve, mode.delayMs));
      c.value = checkpoint;
      c.writes.push(checkpoint);
    },
  };
  return c;
}

/** 控え（実装と別に求める）: 見出し = 最初の行、seq = その後の行の数、digest = 連鎖。 */
export function copyOf(records: readonly JournalRecord[], deploymentId: string = DEPLOYMENT_ID, upTo: number = records.length - 1): JournalCheckpoint {
  let digest = chainDigestOfHeader(JSON.stringify(records[0]));
  for (let i = 1; i <= upTo; i += 1) digest = chainDigestNext(digest, JSON.stringify(records[i]));
  return { v: 1, deploymentId, seq: upTo, digest };
}

/** 印の行（最初の行。deployment id・chain・token・署名者・方針）。 */
export function markRow(s: Signer, fundedWei: bigint = DEFAULT_BALANCE, patch: Record<string, unknown> = {}): JournalRecord {
  return { type: "gas_cap_init", network: NETWORK, capWei: CAP.toString(), fundedWei: fundedWei.toString(), signer: s.address.toLowerCase(), deploymentId: DEPLOYMENT_ID, asset: MAINNET_USDC.toLowerCase(), policy: mainnetPolicyDigestOf(), at: NOW_MS, ...patch } as JournalRecord;
}

/** 送る口の意図の行（取引の nonce と hash、予約は gas 110,000 × 10,000,000 wei と L1 の分）。支払いの nonce は `nonceOf(1000 + i)`。 */
/** calldata の intrinsic gas（実装と別に数える）: 21,000 + 0 のバイト × 4 + 0 でないバイト × 16。 */
export function intrinsicGasOfData(data: string): bigint {
  let gas = 21_000n;
  for (let i = 2; i < data.length; i += 2) gas += data.slice(i, i + 2) === "00" ? 4n : 16n;
  return gas;
}

export function sentIntent(i: number, txNonce: number, txHash: string, patch: Record<string, unknown> = {}): JournalRecord {
  const nonce = nonceOf(1_000 + i);
  const executionWei = 110_000n * 10_000_000n;
  const l1Wei = 3_247_321_973n;
  // 署名した calldata の intrinsic gas（P-T9c Codex 11）。r・s が全て 0 でないバイトの署名（`0x11…`）で数える（記録は署名を持たない）。
  // 形の違う期限を渡す場面（読み方が断る）は 0 として数える。
  const uint = (v: unknown, fallback: bigint): bigint => (v === undefined ? fallback : typeof v === "string" && /^\d+$/.test(v) ? BigInt(v) : 0n);
  const data = transferCalldataOf({
    asset: MAINNET_USDC as Hex,
    from: FROM as Hex,
    to: ROUTER_PAYTO as Hex,
    value: AMOUNT,
    validAfter: uint(patch["validAfter"], 0n),
    validBefore: uint(patch["validBefore"], BigInt(NOW_S + 3_000)),
    nonce: nonce as Hex,
    signature: `0x${"11".repeat(64)}1b`,
  })!;
  return {
    type: "submit_intent",
    key: keyOf(nonce),
    // 指紋は `identify` の形（`sha256:` と 64 桁の hex。journal の読み方が確かめる: P-T9c Codex 8）。
    fingerprint: `sha256:${i.toString(16).padStart(64, "0")}`,
    network: NETWORK,
    asset: MAINNET_USDC,
    from: FROM,
    to: ROUTER_PAYTO,
    value: AMOUNT.toString(),
    nonce,
    validAfter: "0",
    // 期限は頭（NOW_S）の後（P-T9c Codex 7: 合成の chain の頭の block での実行が期限の前であること。期限の過ぎた場面は `patch` で渡す）。
    validBefore: String(NOW_S + 3_000),
    gasReservedWei: (executionWei + l1Wei).toString(),
    executionReservedWei: executionWei.toString(),
    l1ReservedWei: l1Wei.toString(),
    txNonce: String(txNonce),
    txHash,
    gasLimit: "110000",
    maxFeePerGas: "10000000",
    maxPriorityFeePerGas: "1000",
    intrinsicGas: intrinsicGasOfData(data).toString(),
    at: NOW_MS,
    ...patch,
  } as JournalRecord;
}

/* ───────────────────────── 送る口と receipt の答え */

export type SendAnswer = "ok" | "fail" | "hang" | "rpc_error" | "wrong_hash" | { readonly delayMs: number };

export interface SendState {
  answer: SendAnswer;
  /** 送られた生の取引。 */
  readonly raws: Hex[];
  /** hash（小文字）→ receipt（`null` = 無い）。 */
  readonly receipts: Map<string, Record<string, unknown> | null>;
  /** 送られた時に receipt を作る（`undefined` = 載らない）。 */
  autoReceipt?: (raw: Hex) => Record<string, unknown> | null | undefined;
  /** `false` = block の取引の一覧に自分の取引を入れない（既定は入れる: `withOwnTransactions`）。 */
  listInBlocks?: boolean;
}

/**
 * block の答えの取引の一覧（`transactions`）の、自分の receipt の位置に、その取引の hash を入れる。前の位置が空なら別の取引の hash で
 * 埋める。その位置に既に別の取引（埋めたもの以外）があれば変えない（核が食い違いと読む）。一覧の無い答え・形の違う答えは変えない。
 */
export function withOwnTransactions(result: unknown, state: SendState): unknown {
  if (typeof result !== "object" || result === null || Array.isArray(result)) return result;
  const block = result as Record<string, unknown>;
  if (typeof block["hash"] !== "string" || !Array.isArray(block["transactions"])) return result;
  const own = [...state.receipts.values()]
    .filter((r): r is Record<string, unknown> => r !== null && String(r["blockHash"]).toLowerCase() === String(block["hash"]).toLowerCase() && /^0x[0-9a-f]+$/.test(String(r["transactionIndex"])) && /^0x[0-9a-fA-F]{64}$/.test(String(r["transactionHash"])))
    .map((r) => ({ index: Number(BigInt(String(r["transactionIndex"]))), hash: String(r["transactionHash"]) }))
    .sort((a, b) => a.index - b.index);
  if (own.length === 0) return result;
  const filler = (i: number): string => `0x${"f0".repeat(31)}${i.toString(16).padStart(2, "0")}`;
  const list = [...(block["transactions"] as unknown[])];
  for (const { index, hash } of own) {
    while (list.length < index) list.push(filler(list.length));
    if (list.length === index) list.push(hash);
    else if (list[index] === filler(index)) list[index] = hash;
  }
  return { ...block, transactions: list };
}

export function sendState(): SendState {
  return { answer: "ok", raws: [], receipts: new Map() };
}

export function sendOverride(state: SendState, order: string[]): StubOverride {
  return (call) => {
    if (call.method === "eth_sendRawTransaction") {
      const raw = (call.params as unknown[])[0] as Hex;
      order.push("broadcast");
      state.raws.push(raw);
      const hash = txHashOf(raw);
      const made = state.autoReceipt?.(raw);
      if (made !== undefined) state.receipts.set(hash, made);
      const answer = state.answer;
      if (answer === "ok") return { result: hash };
      if (answer === "fail") return { fail: true };
      if (answer === "hang") return { hang: true };
      if (answer === "rpc_error") return { error: { code: -32000, message: "already known" } };
      if (answer === "wrong_hash") return { result: `0x${"ab".repeat(32)}` };
      return { delayMs: answer.delayMs, then: { result: hash } };
    }
    if (call.method === "eth_getTransactionReceipt") {
      const hash = String((call.params as unknown[])[0]).toLowerCase();
      return { result: state.receipts.get(hash) ?? null };
    }
    return undefined;
  };
}

export interface ReceiptPatch {
  readonly status?: "0x1" | "0x0";
  readonly from?: string;
  readonly hash?: string;
  readonly gasUsed?: bigint;
  readonly price?: bigint;
  /** `null` = 欄を欠く。 */
  readonly l1Fee?: bigint | null;
  readonly blockNumber?: bigint;
  readonly blockHash?: string;
  /** block の中の取引の位置（既定 `0x1`。同じ block の 2 つの取引は違う位置: P-T9c Codex 8）。 */
  readonly transactionIndex?: string;
  /** 最初の log の block の中の番号（既定 0。2 つ目の log は次の番号: P-T9c Codex 9）。 */
  readonly firstLogIndex?: number;
  /** 支払いの log を載せない（他で使われた authorization で自分の取引が失敗した）。 */
  readonly noTransfer?: boolean;
  /** 取引の型（既定 `0x2`。署名した EIP-1559 の取引: P-T9c Codex 12）。 */
  readonly type?: string;
  /** block の中のこの取引までの gas の累計（既定 gas の量 + 50,000: 前の位置の取引の分。位置 0 は gas の量ちょうど）。 */
  readonly cumulativeGasUsed?: bigint;
  /** `AuthorizationUsed` の nonce（既定は生の取引の calldata の nonce。生の取引でなければ `nonceOf(1)`）。 */
  readonly authNonce?: string;
}

/** 生の取引の calldata（`transferWithAuthorization`）の authorization の nonce（6 つ目の語）。生の取引でなければ `undefined`。 */
export function calldataNonceOf(raw: Hex): string | undefined {
  try {
    const data = parseTransaction(raw).data;
    if (data === undefined || data.length < 2 + 8 + 6 * 64) return undefined;
    return `0x${data.slice(2 + 8 + 5 * 64, 2 + 8 + 6 * 64)}`;
  } catch {
    return undefined;
  }
}

/** 生の取引の receipt（自分の署名者・成功・支払いの log つき。値は予約の内）。 */
export function receiptOf(raw: Hex, signer: string, chain: StubChain, patch: ReceiptPatch = {}): Record<string, unknown> {
  const block = patch.blockNumber === undefined ? chain.head() : chain.at(patch.blockNumber)!;
  const status = patch.status ?? "0x1";
  const transactionHash = patch.hash ?? txHashOf(raw);
  const blockHash = patch.blockHash ?? block.hash;
  const blockNumber = `0x${(patch.blockNumber ?? block.number).toString(16)}`;
  // RPC の receipt の log は、載った block と取引（block の中の取引の位置 `transactionIndex` も）と、block の中の番号（`logIndex`）を持つ。
  const transactionIndex = patch.transactionIndex ?? "0x1";
  const at = { blockNumber, blockHash, transactionHash, transactionIndex };
  const first = patch.firstLogIndex ?? 0;
  const logs =
    status === "0x1" && patch.noTransfer !== true
      ? [
          { address: MAINNET_USDC, topics: [TOPIC_AUTHORIZATION_USED, topicOfAddress(FROM), patch.authNonce ?? calldataNonceOf(raw) ?? nonceOf(1)], data: "0x", ...at, logIndex: `0x${first.toString(16)}` },
          { address: MAINNET_USDC, topics: [TOPIC_TRANSFER, topicOfAddress(FROM), topicOfAddress(ROUTER_PAYTO)], data: wordOfUint(AMOUNT), ...at, logIndex: `0x${(first + 1).toString(16)}` },
        ]
      : [];
  const receipt: Record<string, unknown> = {
    transactionHash,
    blockHash,
    blockNumber,
    transactionIndex,
    from: patch.from ?? signer.toLowerCase(),
    to: MAINNET_USDC.toLowerCase(),
    status,
    type: patch.type ?? "0x2",
    // 位置 0 の累計はその取引の gas の量ちょうど（P-T9c Codex 13）。
    cumulativeGasUsed: `0x${(patch.cumulativeGasUsed ?? (patch.gasUsed ?? 80_000n) + (transactionIndex === "0x0" ? 0n : 50_000n)).toString(16)}`,
    gasUsed: `0x${(patch.gasUsed ?? 80_000n).toString(16)}`,
    effectiveGasPrice: `0x${(patch.price ?? 5_000_000n).toString(16)}`,
    logs,
  };
  if (patch.l1Fee !== null) receipt["l1Fee"] = `0x${(patch.l1Fee ?? 1_000_000n).toString(16)}`;
  return receipt;
}

/* ───────────────────────── 試験の入口 */

export interface Signer {
  readonly key: Hex;
  readonly address: string;
}
export function signer(): Signer {
  const key = generatePrivateKey();
  return { key, address: privateKeyToAccount(key).address };
}

export function mainnetEnv(s: Signer): Record<string, string> {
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

/** 頭が今（`NOW_S`）の合成の chain（finalized は頭の 2 つ前）。 */
export function chainOf(): StubChain {
  const chain = new StubChain({ firstNumber: LATEST - 20n, firstTimestamp: BigInt(NOW_S - 20) });
  chain.mineMany(20);
  chain.tags.finalized = chain.head().number - 2n;
  return chain;
}

/** 短い期限の timer（期限を待つ試験。長い待ちを `capMs` に縮める）。 */
export const fastTimer =
  (capMs = 30) =>
  (fn: () => void, ms: number): (() => void) => {
    const handle = setTimeout(fn, Math.min(ms, capMs));
    return () => clearTimeout(handle);
  };

/** 待ちを `factor` 分の 1 に縮める timer（期限の前後の順を保つ。控えの期限と facilitator の期限のように近い 2 つを比べる試験）。 */
export const scaledTimer =
  (factor = 1_000) =>
  (fn: () => void, ms: number): (() => void) => {
    const handle = setTimeout(fn, ms / factor);
    return () => clearTimeout(handle);
  };

export interface World {
  readonly s: Signer;
  readonly order: string[];
  readonly r: Reads;
  readonly oracle: GasOracleState;
  readonly chain: StubChain;
  readonly stub: ChainRpcStub;
  readonly send: SendState;
  readonly journal: OrderedJournal;
  readonly copy: OrderedCopy;
  readonly events: Array<Readonly<Record<string, unknown>>>;
  locks: number;
  released: number;
}

/** 1 つの配置（鍵・chain・journal・控え）。再起動の試験は同じ world で入口を組み直す。 */
export function world(o: { readonly records?: readonly JournalRecord[]; readonly copy?: JournalCheckpoint | "none"; readonly s?: Signer } = {}): World {
  const order: string[] = [];
  const chain = chainOf();
  const stub = new ChainRpcStub(chain);
  const send = sendState();
  const oracle = gasOracleState();
  stub.override(sendOverride(send, order));
  stub.override(gasOracleOverride(oracle));
  // 合成の chain の block の取引の一覧には、その block に載った自分の取引（receipt の位置）を入れる（P-T9c Codex 12: 核は一覧があれば
  // receipt の位置の取引が自分の取引であることを比べる）。override の答えにも掛かる。`send.listInBlocks = false` で入れない。
  stub.decorate = (call, result) => (call.method === "eth_getBlockByNumber" && send.listInBlocks !== false ? withOwnTransactions(result, send) : result);
  const records = o.records ?? [];
  const initialCopy = o.copy === "none" ? undefined : (o.copy ?? (records.length > 0 ? copyOf(records) : undefined));
  const s = o.s ?? signer();
  // 既定: 送った取引はその場で（頭の block に）載る。
  send.autoReceipt = (raw) => receiptOf(raw, s.address, chain);
  return { s, order, r: reads(order), oracle, chain, stub, send, journal: orderedJournal(order, records), copy: orderedCopy(order, initialCopy), events: [], locks: 0, released: 0 };
}

export function entryOptionsOf(w: World, o: { readonly ready?: boolean; readonly timer?: (fn: () => void, ms: number) => () => void; readonly clock?: { now(): number }; readonly withCopy?: boolean } = {}): MainnetFacilitatorEntryOptions {
  return {
    constants: TEST_MAINNET_SHAPE_CONSTANTS,
    env: mainnetEnv(w.s),
    transportOf: () => w.stub.transport(),
    chainIoOf: () => w.r.io,
    journal: w.journal,
    clock: o.clock ?? { now: () => NOW_MS },
    log: (event) => w.events.push(event),
    readinessForTest: () => o.ready ?? true,
    lock: () => {
      w.locks += 1;
      return { release: () => void (w.released += 1) };
    },
    initialFundedWei: DEFAULT_BALANCE,
    ...(o.timer === undefined ? {} : { timer: o.timer }),
    ...(o.withCopy === false ? {} : { deploymentId: DEPLOYMENT_ID, copy: w.copy }),
  };
}

export interface Running {
  readonly created: Awaited<ReturnType<typeof createMainnetFacilitatorForTest>>;
  settle(b: unknown): Promise<FacilitatorResponse>;
}

export async function run(w: World, o: Parameters<typeof entryOptionsOf>[1] = {}): Promise<Running> {
  const created = await createMainnetFacilitatorForTest(entryOptionsOf(w, o));
  return { created, settle: (b) => created.facilitator.handle(request("POST", "/settle", b, OP_TOKEN), created.guard) };
}

/** 送られた生の取引の数（transport より下で数える）。 */
export const broadcastsOf = (w: World): number => w.stub.calls.filter((c) => c.method === "eth_sendRawTransaction").length;

export const rowsOf = (w: World, type: JournalRecord["type"]): JournalRecord[] => w.journal.records.filter((r) => r.type === type);
