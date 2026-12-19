/**
 * 証拠の候補の確かめと、載り直しの探索（`src/core/mainnet-evidence.ts`。設計 `docs/mainnet-public-i1-design.md` §2.3・§2.4・§8 の「証拠」、タスク P-T5a）。
 *
 * - chain は合成の JSON-RPC の stub（`tests/fixtures/chain-rpc.ts`）と、本物の読み手（`EvmEvidenceReader`）。本物の RPC・ネットワーク・鍵には触れない。
 * - 読み手が作れない答え（読み手の不具合・食い違う候補・数の上限）は、台本の読み手（`ScriptedReader`）で与える。
 * - 公開の面は目的ごとの操作だけ（`confirmSettlement`・`verifyFinalized`）。途中の分類・判断・比べを組み合わせて受け入れを作る道が無いことを、公開の名前の一覧と、
 *   届く範囲で最も近い誤用で示す（レビューの M1〜M3）。
 * - 作れる全ての行の中身が、印のある journal の再生（reducer と store）にそのまま受けられ、発行してはいけない結果では述語が止まったままであることを示す。
 * - sabotage（タスク書の P-T5a）: 不完全な探索を完全として受ける → 「incomplete replacement search」、失敗の receipt と一致する log を受ける →
 *   「failed receipt with matching log」。
 */
import { describe, expect, test } from "vitest";

import { EvmEvidenceReader } from "../../src/adapters/chain/evm-evidence-reader.js";
import type { InboundEvidenceConfig } from "../../src/config-mainnet.js";
import * as evidenceModule from "../../src/core/mainnet-evidence.js";
import {
  EVIDENCE_UNKNOWN_REASONS,
  EVIDENCE_UNRESOLVED_CODES,
  MAX_SEARCH_CANDIDATES,
  confirmSettlement,
  escalationPayloadOf,
  haltPayloadOf,
  pureEvidenceClassification,
  realiasedPayloadOf,
  reconciledPayloadOf,
  settledPayloadOf,
  settlementExpectationOf,
  unknownPayloadOf,
  unknownReasonOf,
  verifyFinalized,
  type ConfirmedSettlement,
  type EvidenceClassification,
  type FinalizedSettlement,
  type OrderRef,
  type SettlementExpectation,
  type SettlementOutcome,
} from "../../src/core/mainnet-evidence.js";
import { DEPLOYMENT_HALT_CAUSES, DEPLOYMENT_ROW_ID, ESCALATION_REASON_CODES, MAX_OBSERVED_ALIASES, boundAuthorizationOf, type BoundAuthorization, type MarkedInclusion } from "../../src/core/mainnet-records.js";
import type {
  AnchorKind,
  AuthorizationBinding,
  AuthorizationUse,
  EvidenceNotYetReason,
  EvidenceReader,
  ImplementationBreak,
  SearchHint,
  SearchIncompleteReason,
  SearchResult,
  TransactionObservation,
  TransactionObservationResult,
  VerifiedAncestor,
} from "../../src/ports/evidence.js";
import {
  ChainRpcStub,
  OTHER,
  OTHER_NONCE,
  STUB_IMPLEMENTATION,
  StubChain,
  addressOf,
  authorizationTx,
  canceledLog,
  fillerTx,
  hashOf,
  transferLog,
  upgradedLog,
  usedLog,
  type StubBlock,
  type StubTx,
} from "../fixtures/chain-rpc.js";
import { TEST_MAINNET_SHAPE_CONSTANTS, syntheticMainnetRuntimeConfig } from "../fixtures/mainnet-shape-config.js";
import { PAY_TO as RECIPIENT, boundPatch, fromOf, happyTo, hex, nonceOf, pid, r, replay, violationAtLast, type Row } from "./mainnet-signing-helpers.js";

const SHAPE = TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!;
const CONFIG: InboundEvidenceConfig = (() => {
  const { rpcUrlEnv: _unused, ...rest } = syntheticMainnetRuntimeConfig().inboundEvidence;
  return rest;
})();
/** 束縛の行（`boundPatch(1)`）と同じ値で chain を組む（行の受け入れを store で確かめるため）。 */
const FROM = fromOf(1);
const NONCE = nonceOf(1);
const VALUE = 103_000n;
const DEPLOYMENT = hex("deployment").slice(0, 32);
const BOUND: BoundAuthorization = boundAuthorizationOf(boundPatch(1))!;
const ORDER: OrderRef = { deploymentId: DEPLOYMENT, paymentId: pid(1), bound: BOUND };
const SETTINGS = { confirmations: CONFIG.confirmations, logWindowBlocks: CONFIG.logWindowBlocks };
const EXPECT: SettlementExpectation = settlementExpectationOf(ORDER, SETTINGS);
const far = (): number => performance.now() + 60_000;
const hexOf = (n: bigint): string => `0x${n.toString(16)}`;
const classifyPure = pureEvidenceClassification.classifyObservation;

// ───────────────────────── 合成の chain と本物の読み手

function readerFor(stub: ChainRpcStub): EvmEvidenceReader {
  return new EvmEvidenceReader({ config: CONFIG, shape: SHAPE, transport: stub.transport(), wallClockMs: () => Number(stub.node("a").head().timestamp) * 1000 });
}

function payTx(label: string, change: { from?: string; to?: string; value?: bigint; nonce?: string; status?: "0x1" | "0x0" } = {}): StubTx {
  return authorizationTx({ label, from: change.from ?? FROM, to: change.to ?? RECIPIENT, value: change.value ?? VALUE, nonce: change.nonce ?? NONCE, ...(change.status === undefined ? {} : { status: change.status }) });
}

function txWith(label: string, logs: StubTx["logs"], extra: Partial<StubTx> = {}): StubTx {
  return { hash: hashOf(`tx:${label}`), status: "0x1", logs, marksUsed: [[FROM, NONCE]], ...extra };
}

interface World {
  readonly chain: StubChain;
  readonly stub: ChainRpcStub;
  readonly reader: EvmEvidenceReader;
  /** 取り込みの block（各組の取引は、無関係の取引の後に入る）。 */
  readonly blocks: StubBlock[];
}

/** 5 block → `groups` の各組の block → `after` block。 */
function world(groups: readonly (readonly StubTx[])[], options: { after?: number; spec?: (index: number) => { implementation?: string } } = {}): World {
  const chain = new StubChain();
  chain.mineMany(5);
  const blocks = groups.map((txs, index) => chain.mine({ txs: [fillerTx(`g${index}`), ...txs], ...(options.spec?.(index) ?? {}) }));
  chain.mineMany(options.after ?? 25);
  const stub = new ChainRpcStub(chain);
  return { chain, stub, blocks, reader: readerFor(stub) };
}

/** 本物の読み手で `latest` の観測をして、純粋な分類に通す。 */
async function classify(w: World, tx: string, expectation: SettlementExpectation = EXPECT): Promise<EvidenceClassification> {
  const raw = await w.reader.observeTransaction({ transaction: tx, binding: { from: expectation.from, nonce: expectation.nonce }, anchor: "latest", deadlineAt: far() });
  return classifyPure(tx, raw, expectation);
}

/** 本物の読み手の前に、n 回目の観測の直前に chain を動かす口を挟む。 */
class HookedReader implements EvidenceReader {
  observeCount = 0;
  readonly identity: EvidenceReader["identity"];
  constructor(
    readonly inner: EvidenceReader,
    readonly beforeObserve: (count: number) => void,
  ) {
    this.identity = inner.identity;
  }
  startupCheck(deadlineAt: number): ReturnType<EvidenceReader["startupCheck"]> {
    return this.inner.startupCheck(deadlineAt);
  }
  readAnchor(kind: AnchorKind, deadlineAt: number): ReturnType<EvidenceReader["readAnchor"]> {
    return this.inner.readAnchor(kind, deadlineAt);
  }
  readImplementation(request: Parameters<EvidenceReader["readImplementation"]>[0]): ReturnType<EvidenceReader["readImplementation"]> {
    return this.inner.readImplementation(request);
  }
  readAuthorizationState(request: Parameters<EvidenceReader["readAuthorizationState"]>[0]): ReturnType<EvidenceReader["readAuthorizationState"]> {
    return this.inner.readAuthorizationState(request);
  }
  searchAuthorizationEvents(request: Parameters<EvidenceReader["searchAuthorizationEvents"]>[0]): ReturnType<EvidenceReader["searchAuthorizationEvents"]> {
    return this.inner.searchAuthorizationEvents(request);
  }
  readCanonicalBlock(request: Parameters<EvidenceReader["readCanonicalBlock"]>[0]): ReturnType<EvidenceReader["readCanonicalBlock"]> {
    return this.inner.readCanonicalBlock(request);
  }
  observeTransaction(request: Parameters<EvidenceReader["observeTransaction"]>[0]): ReturnType<EvidenceReader["observeTransaction"]> {
    this.observeCount += 1;
    this.beforeObserve(this.observeCount);
    return this.inner.observeTransaction(request);
  }
}

// ───────────────────────── 台本の読み手

interface ReaderCall {
  readonly method: "observe" | "search";
  readonly deadlineAt: number;
  readonly transaction?: string;
  readonly binding: AuthorizationBinding;
  readonly anchor?: AnchorKind;
  readonly resumeFrom?: VerifiedAncestor;
}

class ScriptedReader implements EvidenceReader {
  readonly calls: ReaderCall[] = [];
  identity: EvidenceReader["identity"] = Object.freeze({ network: BOUND.network, asset: BOUND.asset, expectedImplementation: STUB_IMPLEMENTATION });
  constructor(
    readonly observations: Map<string, TransactionObservationResult[]>,
    readonly search: SearchResult = completeSearch([]),
  ) {}
  async startupCheck(): Promise<never> {
    throw new Error("not scripted");
  }
  async readAnchor(): Promise<never> {
    throw new Error("not scripted");
  }
  async readImplementation(): Promise<never> {
    throw new Error("not scripted");
  }
  async readAuthorizationState(): Promise<never> {
    throw new Error("not scripted");
  }
  async readCanonicalBlock(): Promise<never> {
    throw new Error("not scripted");
  }
  async observeTransaction(request: { readonly transaction: string; readonly binding?: AuthorizationBinding; readonly anchor: AnchorKind; readonly deadlineAt: number; readonly resumeFrom?: VerifiedAncestor }): Promise<TransactionObservationResult> {
    this.calls.push({ method: "observe", deadlineAt: request.deadlineAt, transaction: request.transaction, binding: request.binding!, anchor: request.anchor, ...(request.resumeFrom === undefined ? {} : { resumeFrom: request.resumeFrom }) });
    const queue = this.observations.get(request.transaction);
    if (queue === undefined || queue.length === 0) return { kind: "not_yet", reason: "receipt_absent" };
    return queue.length === 1 ? queue[0]! : queue.shift()!;
  }
  async searchAuthorizationEvents(request: { readonly binding: AuthorizationBinding; readonly deadlineAt: number }): Promise<SearchResult> {
    this.calls.push({ method: "search", deadlineAt: request.deadlineAt, binding: request.binding });
    return this.search;
  }
  observedTransactions(): string[] {
    return this.calls.filter((call) => call.method === "observe").map((call) => call.transaction!);
  }
}

const scripted = (entries: Record<string, TransactionObservationResult | TransactionObservationResult[]>, search?: SearchResult): ScriptedReader =>
  new ScriptedReader(new Map(Object.entries(entries).map(([tx, value]) => [tx, Array.isArray(value) ? [...value] : [value]])), search);

const T = hashOf("tx:original");
const T2 = hashOf("tx:replacement");
const T3 = hashOf("tx:third");
const T4 = hashOf("tx:fourth");
const HEAD = 1_000_400n;

function use(change: Partial<AuthorizationUse> = {}, transfer: { from?: string; to?: string; value?: bigint } = {}): AuthorizationUse {
  return { logIndex: 2, authorizer: FROM, nonce: NONCE, next: { kind: "transfer", transfer: { logIndex: 3, from: transfer.from ?? FROM, to: transfer.to ?? RECIPIENT, value: transfer.value ?? VALUE } }, ...change };
}

/** 受け入れ候補になる観測（`change` で 1 つずつ壊す）。 */
function observation(tx: string, change: Partial<TransactionObservation> = {}): TransactionObservation {
  const u = use();
  const transfer = u.next.kind === "transfer" ? u.next.transfer : undefined;
  return {
    kind: "observed",
    anchor: { kind: "latest", number: HEAD, hash: hashOf(`anchor:${HEAD}`), parentHash: hashOf(`anchor:${HEAD - 1n}`), timestamp: 1_800_000_400n },
    transaction: tx,
    status: "success",
    inclusion: { number: 1_000_100n, hash: hashOf(`block:${tx}`), transactionIndex: 1 },
    depth: HEAD - 1_000_100n + 1n,
    depthSufficient: true,
    ancestry: "parent_hash_walk",
    implementationVerified: true,
    logs: { wellFormed: true, uses: [u], cancels: [], transfers: [transfer!] },
    authorizationUsed: true,
    matched: { uses: [u], cancels: [] },
    ...change,
  };
}

const finalizedObservation = (tx: string, change: Partial<TransactionObservation> = {}): TransactionObservation =>
  observation(tx, { anchor: { kind: "finalized", number: 1_000_101n, hash: hashOf("finalized:1000101"), parentHash: hashOf("finalized:1000100"), timestamp: 1_800_000_101n }, depth: 2n, depthSufficient: true, ...change });

/** 一致する event の無い観測（分類 c）。 */
const unrelated = (tx: string): TransactionObservation => observation(tx, { logs: { wellFormed: true, uses: [], cancels: [], transfers: [] }, matched: { uses: [], cancels: [] } });

function hint(tx: string, change: Partial<SearchHint> = {}): SearchHint {
  return { kind: "hint", event: "used", transaction: tx, blockNumber: 1_000_100n, blockHash: hashOf(`block:${tx}`), logIndex: 2, ...change };
}

function completeSearch(hints: readonly SearchHint[], change: { fromBlock?: bigint; toBlock?: bigint; anchorNumber?: bigint } = {}): SearchResult {
  const anchorNumber = change.anchorNumber ?? HEAD;
  return {
    kind: "search",
    complete: true,
    anchor: { kind: "latest", number: anchorNumber, hash: hashOf(`anchor:${anchorNumber}`), parentHash: hashOf(`anchor:${anchorNumber - 1n}`), timestamp: 1_800_000_400n },
    fromBlock: change.fromBlock ?? 0n,
    toBlock: change.toBlock ?? anchorNumber,
    hints,
  };
}

const incompleteSearch = (reason: SearchIncompleteReason, hints: readonly SearchHint[]): SearchResult => ({ kind: "search", complete: false, reason, hints });

/** 最初の hash `T` が読めない（d）まま、探索を求める（`search: "now"`）。 */
const searchOutcome = (reader: EvidenceReader, original = T, expectation = EXPECT): Promise<SettlementOutcome> => confirmSettlement(reader, expectation, { transaction: original, deadlineAt: far(), search: "now" });
const settle = (reader: EvidenceReader, transaction: string, expectation = EXPECT): Promise<SettlementOutcome> => confirmSettlement(reader, expectation, { transaction, deadlineAt: far() });

const show = (value: unknown): string => JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));

function confirmedOf(outcome: SettlementOutcome): ConfirmedSettlement {
  if (outcome.kind !== "confirmed") throw new Error(`expected confirmed, got ${show(outcome)}`);
  return outcome.evidence;
}

// ───────────────────────── 印のある journal の行

/** 受け付け（`ackTxRef` は facilitator の成功の応答の hash）まで。 */
const acknowledgedRows = (ack: string): Row[] => [...happyTo(1, "handover_budget_reserved"), r(1, "source_acknowledged", { ackTxRef: ack, kind: "success" })];

function expectAccepted(rows: readonly Row[]): void {
  expect(violationAtLast(rows)).toBeUndefined();
}

const blockersAfter = (rows: readonly Row[]): readonly string[] | undefined => replay(rows).issuanceBlockersFor(pid(1));
const haltRowOf = (patch: Record<string, unknown>): Row => ({ paymentId: DEPLOYMENT_ROW_ID, event: "deployment_halted", patch });

// ═════════════════════════ 公開の面

describe("公開の面: 目的ごとの操作だけ（途中の分類・判断・比べを組み合わせる道が無い）", () => {
  test("値として出す名前の一覧は閉じている。分類は純粋な名前空間の 1 つだけで、その結果を受ける公開の関数は無い", () => {
    expect(Object.keys(evidenceModule).sort()).toEqual(
      [
        "EVIDENCE_UNKNOWN_REASONS",
        "EVIDENCE_UNRESOLVED_CODES",
        "MAX_SEARCH_CANDIDATES",
        // P-T5c（3 回目のレビュー）: 外れの積極的な証拠（目的ごとの 1 つの操作）。
        "confirmDisplacement",
        "confirmSettlement",
        "escalationPayloadOf",
        // P-T5c: 見届けの共通の決着（目的ごとの 1 つの操作）と、その証拠からだけ作る行の中身。
        "expiryReconciledPayloadOf",
        "witnessReconciliation",
        "haltPayloadOf",
        "pureEvidenceClassification",
        // P-T5d: 返金の側の読み取り（受信の側・送信の側の 2 つの操作）と、1 回の操作の結果を 1 度だけ渡す封。
        "readRefundInbound",
        "readRefundOutbound",
        // P-T5d（2 回目のレビュー）: 封の送信の側の確かめを問う口（封は値だけで振る舞いを持たない）。
        "refundChainOutboundCleared",
        "sealRefundChainEvidence",
        "takeRefundChainEvidence",
        "realiasedPayloadOf",
        "reconciledPayloadOf",
        "settledPayloadOf",
        "settlementExpectationOf",
        "unknownPayloadOf",
        "unknownReasonOf",
        "verifyFinalized",
      ].sort(),
    );
    expect(Object.keys(pureEvidenceClassification)).toEqual(["classifyObservation"]);
    expect(Object.isFrozen(pureEvidenceClassification)).toBe(true);
  });

  test("M1: 1 回の観測では確かめ直しを通らない。受け入れ候補は必ず新しく観測し直され、2 回目が読めなければ書かない", async () => {
    const reader = scripted({ [T]: [observation(T), { kind: "not_yet", reason: "rpc_error" }] });
    expect(await settle(reader, T)).toEqual({ kind: "pending", stage: "recheck", reason: "rpc_error" });
    expect(reader.observedTransactions()).toEqual([T, T]);
    // 2 回とも b で同じなら確かめた（読み手の操作はちょうど 2 回）。
    const twice = scripted({ [T]: observation(T) });
    expect((await settle(twice, T)).kind).toBe("confirmed");
    expect(twice.observedTransactions()).toEqual([T, T]);
    // 届く範囲で最も近い誤用: 確かめた証拠の写し（登録の無い同じ形の値）からは行を作らない。
    const evidence = confirmedOf(await settle(scripted({ [T]: observation(T) }), T));
    expect(() => settledPayloadOf({ ...evidence }, ORDER)).toThrow(RangeError);
    expect(() => realiasedPayloadOf(JSON.parse(show(evidence)) as ConfirmedSettlement, ORDER, { txRef: T, blockNumber: "1", blockHash: hashOf("b"), logIndex: "2" })).toThrow(RangeError);
  });

  test("M3: 最初の hash が不完全な探索の中に b として現れても、受け入れない（探索の候補は外に出ない）", async () => {
    // 最初の観測は読めない（d）、探索は不完全で、その中の最初の hash は b。
    const reader = scripted({ [T]: [{ kind: "not_yet", reason: "rpc_error" }, observation(T)] }, incompleteSearch("range_refused", [hint(T)]));
    expect(await searchOutcome(reader)).toEqual({ kind: "unresolved", code: "search_incomplete", shortfalls: ["range_refused"] });
    // 探索の後に確かめ直し（3 回目の観測）は無い。
    expect(reader.observedTransactions()).toEqual([T, T]);
  });
});

// ═════════════════════════ 分類（読み手の結果 → X・a〜d）

describe("分類: 本物の読み手と合成の chain", () => {
  test("b: 成功の receipt・状態が真・一致する use がちょうど 1 つ・直後の Transfer が from → payTo・value・深さが足りる。着いた block の番号は取り込みの block の番号", async () => {
    const tx = payTx("pay");
    const w = world([[tx]]);
    const result = await classify(w, tx.hash);
    expect(result.class).toBe("b");
    if (result.class !== "b") return;
    expect(result.accepted.inclusion.number).toBe(w.blocks[0]!.number);
    expect(result.accepted.inclusion.hash).toBe(w.blocks[0]!.hash);
    // 無関係の取引の 2 つの log の後: use は 2、Transfer は 3。
    expect(result.accepted.use.logIndex).toBe(2);
    expect(result.accepted.transfer).toEqual({ logIndex: 3, from: FROM, to: RECIPIENT, value: VALUE });
  });

  test("failed receipt with matching log: 失敗の receipt に一致する log がある（状態は別の取引で真）→ a。最初の hash でも探索の候補でも発行に進まない", async () => {
    const first = payTx("first");
    const reverted = txWith("reverted", [usedLog(FROM, NONCE), transferLog(FROM, RECIPIENT, VALUE)], { status: "0x0", marksUsed: [] });
    const w = world([[first], [reverted]]);
    expect(await classify(w, reverted.hash)).toEqual({ class: "a", transaction: reverted.hash, conflict: "reverted_with_event" });
    expect(await settle(w.reader, reverted.hash)).toEqual({ kind: "unresolved", code: "evidence_conflict", conflict: "reverted_with_event" });
    // 探索は 2 つの取引を見つけ、片方が a なので受け入れない（もう片方が b でも）。
    expect(await searchOutcome(w.reader, hashOf("tx:lost"))).toEqual({ kind: "unresolved", code: "evidence_conflict", conflict: "reverted_with_event" });
  });

  test("c: 失敗の receipt で一致する event が無い。成功の receipt で一致する event が無い（状態が真でも）。最初の hash が c なら探索する", async () => {
    const real = payTx("real");
    const revertedPlain = txWith("reverted-plain", [], { status: "0x0", marksUsed: [] });
    const w = world([[real, revertedPlain]]);
    expect(await classify(w, revertedPlain.hash)).toEqual({ class: "c", transaction: revertedPlain.hash });
    const filler = fillerTx("g0");
    expect(await classify(w, filler.hash)).toEqual({ class: "c", transaction: filler.hash });
    const evidence = confirmedOf(await settle(w.reader, filler.hash));
    expect(evidence.transaction).toBe(real.hash);
    expect(evidence.observed).toEqual([filler.hash]);
  });

  test("正しい受取先への Transfer でも、authorization の nonce・払った者が違えば c、額・受取先・Transfer の送り手が違えば a", async () => {
    const otherNonce = payTx("other-nonce", { nonce: OTHER_NONCE });
    const otherPayer = txWith("other-payer", [usedLog(OTHER, NONCE), transferLog(OTHER, RECIPIENT, VALUE)], { marksUsed: [[OTHER, NONCE]] });
    const wrongValue = payTx("wrong-value", { value: VALUE - 1n });
    const wrongTo = payTx("wrong-to", { to: addressOf("elsewhere") });
    const wrongSender = txWith("wrong-sender", [usedLog(FROM, NONCE), transferLog(OTHER, RECIPIENT, VALUE)]);
    for (const [tx, expected] of [
      [otherNonce, { class: "c" }],
      [otherPayer, { class: "c" }],
      [wrongValue, { class: "a", conflict: "transfer_mismatch" }],
      [wrongTo, { class: "a", conflict: "transfer_mismatch" }],
      [wrongSender, { class: "a", conflict: "transfer_mismatch" }],
    ] as const) {
      const w = world([[tx]]);
      expect(await classify(w, tx.hash)).toEqual({ transaction: tx.hash, ...expected });
    }
  });

  test("a: 一致する use の直後の Transfer が無い・別の event", async () => {
    const missing = txWith("no-transfer", [usedLog(FROM, NONCE)]);
    const other = txWith("other-event", [usedLog(FROM, NONCE), usedLog(OTHER, OTHER_NONCE), transferLog(FROM, RECIPIENT, VALUE)]);
    for (const tx of [missing, other]) {
      const w = world([[tx]]);
      expect(await classify(w, tx.hash)).toEqual({ class: "a", transaction: tx.hash, conflict: "transfer_mismatch" });
    }
  });

  test("a: 取り消しの log・一致する use が 2 つ・状態が偽なのに一致する log・receipt の log の形の崩れ", async () => {
    const canceled = txWith("canceled", [canceledLog(FROM, NONCE)]);
    const twice = txWith("twice", [usedLog(FROM, NONCE), transferLog(FROM, RECIPIENT, VALUE), usedLog(FROM, NONCE), transferLog(FROM, RECIPIENT, VALUE)]);
    const unused = txWith("unused", [usedLog(FROM, NONCE), transferLog(FROM, RECIPIENT, VALUE)], { marksUsed: [] });
    const removed = txWith("removed", [{ ...usedLog(FROM, NONCE), receiptExtra: { removed: true } }, transferLog(FROM, RECIPIENT, VALUE)]);
    for (const [tx, conflict] of [
      [canceled, "canceled"],
      [twice, "multiple_uses"],
      [unused, "state_unused_with_event"],
      [removed, "logs_malformed"],
    ] as const) {
      const w = world([[tx]]);
      expect(await classify(w, tx.hash)).toEqual({ class: "a", transaction: tx.hash, conflict });
    }
  });

  test("深さ: confirmations ちょうどで b、1 つ足りなければ d（depth_insufficient）。a の観測は深さが足りなくても a", async () => {
    const tx = payTx("depth");
    expect((await classify(world([[tx]], { after: CONFIG.confirmations - 1 }), tx.hash)).class).toBe("b");
    expect(await classify(world([[tx]], { after: CONFIG.confirmations - 2 }), tx.hash)).toEqual({ class: "d", transaction: tx.hash, reason: "depth_insufficient" });
    const canceled = txWith("canceled-shallow", [canceledLog(FROM, NONCE)]);
    expect((await classify(world([[canceled]], { after: 2 }), canceled.hash)).class).toBe("a");
  });

  test("d: receipt が無い（log はあっても）。receipt の block がその取引を含まない（着いた block の番号の違い）", async () => {
    const w = world([[payTx("pay")]]);
    expect(await classify(w, hashOf("tx:nowhere"))).toEqual({ class: "d", transaction: hashOf("tx:nowhere"), reason: "receipt_absent" });
    // 取り込みの 1 つ前の block を名指す receipt。
    const chain = new StubChain();
    chain.mineMany(5);
    const before = chain.head();
    const lying = { ...payTx("lying"), receiptPatch: { blockHash: before.hash, blockNumber: hexOf(before.number) } };
    chain.mine({ txs: [fillerTx("l"), lying] });
    chain.mineMany(25);
    const stub = new ChainRpcStub(chain);
    expect((await classify({ chain, stub, blocks: [], reader: readerFor(stub) }, lying.hash)).class).toBe("d");
  });

  test("X: 取り込みの block に proxy の Upgraded がある・実装が承認した値と違う。停止の行と unknown の行を reducer が受ける", async () => {
    const tx = payTx("upgraded");
    const upgrade: StubTx = { hash: hashOf("tx:upgrade"), status: "0x1", logs: [upgradedLog(STUB_IMPLEMENTATION)] };
    const w1 = world([[tx, upgrade]]);
    const changed = payTx("changed");
    const w2 = world([[changed]], { spec: () => ({ implementation: OTHER }) });
    for (const [w, hash] of [
      [w1, tx.hash],
      [w2, changed.hash],
    ] as const) {
      expect((await classify(w, hash)).class).toBe("X");
      const outcome = await settle(w.reader, hash);
      expect(outcome.kind).toBe("halt");
      if (outcome.kind !== "halt") continue;
      const row = haltPayloadOf(outcome.halt, { expectedImplementation: STUB_IMPLEMENTATION, paymentId: pid(1) });
      expect(row.kind).toBe("as_reported");
      if (row.kind === "unwritable") continue;
      const rows = [...acknowledgedRows(T), haltRowOf(row.patch), r(1, "unknown", unknownPayloadOf(unknownReasonOf(outcome)))];
      expectAccepted(rows);
      expect(blockersAfter(rows)).toContain("assumption_broken");
    }
  });
});

describe("分類: 読み手の答えの全ての形（台本の読み手）", () => {
  const ALL_NOT_YET: readonly EvidenceNotYetReason[] = [
    "rpc_timeout",
    "rpc_error",
    "transport_failed",
    "malformed_response",
    "response_too_large",
    "budget_exhausted",
    "stale_head",
    "head_regressed",
    "receipt_absent",
    "not_included_by_anchor",
    "ancestry_unreachable",
    "ancestry_mismatch",
    "anchor_moved",
    "reads_disagree",
  ];

  test.each(ALL_NOT_YET)("「まだ」（%s）は d で、c・a・X にならず、最初の hash では「もう一度観測」（探索しない）", async (reason) => {
    expect(classifyPure(T, { kind: "not_yet", reason }, EXPECT)).toEqual({ class: "d", transaction: T, reason });
    const reader = scripted({ [T]: { kind: "not_yet", reason } }, completeSearch([hint(T2)]));
    expect(await settle(reader, T)).toEqual({ kind: "pending", stage: "original", reason });
    expect(reader.calls.map((call) => call.method)).toEqual(["observe"]);
  });

  test("assumption_broken は X（唯一の出どころ）", () => {
    const brk = { cause: "implementation_malformed" as const, block: { number: 5n, hash: hashOf("b5") } };
    expect(classifyPure(T, { kind: "assumption_broken", break: brk }, EXPECT)).toEqual({ class: "X", transaction: T, break: brk });
  });

  test("観測の形が照らす値と合わない → d（observation_malformed）: 別の取引・求めた種類でない anchor・正準でない hash・束縛の答えが無い・束縛と違う一致の log", () => {
    expect(classifyPure(T, observation(T), EXPECT).class).toBe("b");
    const cases: TransactionObservation[] = [
      observation(T2),
      finalizedObservation(T),
      observation(T, { inclusion: { number: 1_000_100n, hash: hashOf("x").toUpperCase().replace("0X", "0x"), transactionIndex: 1 } }),
      observation(T, { anchor: { ...observation(T).anchor, hash: "0x12" } }),
      (({ matched: _m, ...rest }) => rest as TransactionObservation)(observation(T)),
      (({ authorizationUsed: _a, ...rest }) => rest as TransactionObservation)(observation(T)),
      observation(T, { matched: { uses: [use({ authorizer: OTHER })], cancels: [] } }),
      observation(T, { matched: { uses: [use({ nonce: OTHER_NONCE })], cancels: [] } }),
      observation(T, { matched: { uses: [], cancels: [{ logIndex: 2, authorizer: OTHER, nonce: NONCE }] } }),
    ];
    for (const value of cases) expect(classifyPure(T, value, EXPECT)).toEqual({ class: "d", transaction: T, reason: "observation_malformed" });
    // 確定の anchor を求めた分類に latest の観測。
    expect(classifyPure(T, observation(T), EXPECT, "finalized")).toEqual({ class: "d", transaction: T, reason: "observation_malformed" });
  });

  test("照らす値は settlementExpectationOf だけが作る。注文・束縛・設定の値は正準の形だけ（呼ぶ側の誤りは RangeError）", async () => {
    expect(EXPECT).toMatchObject({ deploymentId: DEPLOYMENT, paymentId: pid(1), from: FROM, nonce: NONCE, payTo: RECIPIENT, value: "103000", confirmations: CONFIG.confirmations });
    expect(Object.isFrozen(EXPECT)).toBe(true);
    for (const order of [
      { ...ORDER, deploymentId: DEPLOYMENT.toUpperCase() },
      { ...ORDER, paymentId: "" },
      { ...ORDER, paymentId: DEPLOYMENT_ROW_ID },
      { ...ORDER, bound: { ...BOUND, from: FROM.toUpperCase().replace("0X", "0x") } },
      { ...ORDER, bound: { ...BOUND, value: "0" } },
    ]) {
      expect(() => settlementExpectationOf(order, SETTINGS)).toThrow(RangeError);
    }
    for (const settings of [
      { ...SETTINGS, confirmations: 0 },
      { ...SETTINGS, confirmations: 1.5 },
      { ...SETTINGS, logWindowBlocks: 0 },
      { ...SETTINGS, logWindowBlocks: 1.5 },
    ]) {
      expect(() => settlementExpectationOf(ORDER, settings)).toThrow(RangeError);
    }
    const reader = scripted({ [T]: observation(T) });
    // 手で作った照らす値（同じ値の写し）は受けない。
    await expect(settle(reader, T, { ...EXPECT })).rejects.toThrow(RangeError);
    await expect(verifyFinalized(reader, { ...EXPECT }, { transaction: T, deadlineAt: far() })).rejects.toThrow(RangeError);
    await expect(settle(reader, T.toUpperCase().replace("0X", "0x"))).rejects.toThrow(RangeError);
    await expect(verifyFinalized(reader, EXPECT, { transaction: "0x12", deadlineAt: far() })).rejects.toThrow(RangeError);
    await expect(confirmSettlement(reader, EXPECT, { transaction: T, deadlineAt: far(), search: "always" as never })).rejects.toThrow(RangeError);
    expect(reader.calls).toEqual([]);
  });
});

// ═════════════════════════ 載り直しの探索

describe("載り直しの探索", () => {
  const REASONS: readonly SearchIncompleteReason[] = ["anchor_unavailable", "range_refused", "rpc_unavailable", "malformed_response", "budget_exhausted", "search_disagreement", "anchor_moved", "too_many_hints"];

  test("incomplete replacement search: 読み手が不完全と答えた探索は、受け入れ候補がちょうど 1 つでも受け入れない（全ての理由）。本物の読み手の範囲の拒否も同じ", async () => {
    for (const reason of REASONS) {
      const reader = scripted({ [T2]: observation(T2) }, incompleteSearch(reason, [hint(T2)]));
      expect(await searchOutcome(reader)).toEqual({ kind: "unresolved", code: "search_incomplete", shortfalls: [reason] });
      // 候補は観測し直された（b）が、確かめ直しには進まない。
      expect(reader.observedTransactions()).toEqual([T, T2]);
    }
    const replacement = payTx("replacement");
    const w = world([[replacement]]);
    w.stub.logRangeLimit = 100;
    expect(await searchOutcome(w.reader)).toEqual({ kind: "unresolved", code: "search_incomplete", shortfalls: ["range_refused"] });
  });

  test("完全な探索で受け入れ候補がちょうど 1 つ → 確かめた。取り込みは T′、最初の hash は観測として残る（最初の hash の receipt が無い・無関係のどちらでも）", async () => {
    const replacement = payTx("replacement");
    const w = world([[replacement]]);
    const lost = hashOf("tx:lost");
    expect(await settle(w.reader, lost)).toEqual({ kind: "pending", stage: "original", reason: "receipt_absent" });
    const evidence = confirmedOf(await searchOutcome(w.reader, lost));
    expect(evidence.transaction).toBe(replacement.hash);
    expect(evidence.observed).toEqual([lost]);
    const filler = fillerTx("g0").hash;
    expect(confirmedOf(await searchOutcome(w.reader, filler)).observed).toEqual([filler]);
  });

  test("log はあるが receipt が無い候補（古い履歴を持たない node）→ まだ決まらない候補（search_candidate_pending）。無いとは読まない", async () => {
    const replacement = payTx("replacement");
    const w = world([[replacement]]);
    w.chain.receiptsFrom = w.chain.head().number;
    expect(await searchOutcome(w.reader)).toEqual({ kind: "unresolved", code: "search_candidate_pending" });
  });

  test("重複: 同じ取引が 2 度（同じ位置の重複・別の位置）見つかっても候補は 1 つで、観測は 1 回（と確かめ直しの 1 回）", async () => {
    const reader = scripted({ [T2]: observation(T2) }, completeSearch([hint(T2), hint(T2), hint(T2, { logIndex: 5 })]));
    expect(confirmedOf(await searchOutcome(reader)).transaction).toBe(T2);
    expect(reader.observedTransactions()).toEqual([T, T2, T2]);
    // 最初の hash そのものが候補（無関係）として見つかっても、observed に 1 度だけ。
    const again = scripted({ [T]: unrelated(T), [T2]: observation(T2) }, completeSearch([hint(T), hint(T2)]));
    expect(confirmedOf(await settle(again, T)).observed).toEqual([T]);
  });

  test("食い違う候補: 受け入れ候補が 2 つ → search_candidates_conflict。a・X・d の候補があれば、b があっても受け入れない", async () => {
    const both = completeSearch([hint(T2), hint(T3)]);
    expect(await searchOutcome(scripted({ [T2]: observation(T2), [T3]: observation(T3) }, both))).toEqual({ kind: "unresolved", code: "search_candidates_conflict" });
    const canceledObs = observation(T3, { matched: { uses: [], cancels: [{ logIndex: 2, authorizer: FROM, nonce: NONCE }] } });
    expect(await searchOutcome(scripted({ [T2]: observation(T2), [T3]: canceledObs }, both))).toEqual({ kind: "unresolved", code: "evidence_conflict", conflict: "canceled" });
    expect(await searchOutcome(scripted({ [T2]: observation(T2), [T3]: { kind: "not_yet", reason: "rpc_error" } }, both))).toEqual({ kind: "unresolved", code: "search_candidate_pending" });
    const brk = { cause: "upgraded_log" as const, block: { number: 1_000_100n, hash: hashOf(`block:${T3}`) }, observedImplementation: STUB_IMPLEMENTATION };
    expect(await searchOutcome(scripted({ [T2]: observation(T2), [T3]: { kind: "assumption_broken", break: brk } }, both))).toEqual({ kind: "halt", halt: { transaction: T3, reported: brk } });
    // X は探索が不完全でも停止（前提の崩れは探索の完全さによらない）。
    expect(await searchOutcome(scripted({ [T3]: { kind: "assumption_broken", break: brk } }, incompleteSearch("range_refused", [hint(T3)])))).toEqual({ kind: "halt", halt: { transaction: T3, reported: brk } });
  });

  test("X は見た時点で返す: 残りの候補を観測しない", async () => {
    const brk = { cause: "implementation_mismatch" as const, block: { number: 1_000_100n, hash: hashOf("bx") }, observedImplementation: OTHER };
    const reader = scripted({ [T2]: observation(T2), [T3]: { kind: "assumption_broken", break: brk }, [T4]: observation(T4) }, completeSearch([hint(T3), hint(T2), hint(T4)]));
    expect(await searchOutcome(reader)).toEqual({ kind: "halt", halt: { transaction: T3, reported: brk } });
    expect(reader.observedTransactions()).toEqual([T, T3]);
  });

  test("候補が無い・無関係だけの完全な探索 → search_not_found", async () => {
    expect(await searchOutcome(scripted({}, completeSearch([])))).toEqual({ kind: "unresolved", code: "search_not_found" });
    expect(await searchOutcome(scripted({ [T2]: unrelated(T2) }, completeSearch([hint(T2)])))).toEqual({ kind: "unresolved", code: "search_not_found" });
  });

  test("候補の上限: 越えた探索は観測せずに不完全（読み手の理由があれば両方を残す）。上限ちょうどは全て観測し、observed は reducer の上限の内", async () => {
    expect(MAX_SEARCH_CANDIDATES + 1).toBeLessThanOrEqual(MAX_OBSERVED_ALIASES);
    const many = Array.from({ length: MAX_SEARCH_CANDIDATES + 1 }, (_, k) => hashOf(`tx:many-${k}`));
    const over = scripted({}, completeSearch(many.map((tx) => hint(tx))));
    expect(await searchOutcome(over)).toEqual({ kind: "unresolved", code: "search_incomplete", shortfalls: ["too_many_candidates"] });
    expect(over.observedTransactions()).toEqual([T]);
    const overAndCut = scripted({}, incompleteSearch("budget_exhausted", many.map((tx) => hint(tx))));
    expect(await searchOutcome(overAndCut)).toEqual({ kind: "unresolved", code: "search_incomplete", shortfalls: ["budget_exhausted", "too_many_candidates"] });
    const atCap = many.slice(0, MAX_SEARCH_CANDIDATES);
    const reader = scripted(Object.fromEntries(atCap.map((tx, k) => [tx, k === 0 ? observation(tx) : unrelated(tx)])), completeSearch(atCap.map((tx) => hint(tx))));
    const evidence = confirmedOf(await searchOutcome(reader));
    expect(reader.observedTransactions()).toHaveLength(1 + MAX_SEARCH_CANDIDATES + 1);
    expect(evidence.observed).toEqual([T, ...atCap.slice(1)]);
    // 上限ちょうどの観測を持つ行も、印のある journal がそのまま受ける。
    expectAccepted([...acknowledgedRows(T), r(1, "source_settled", settledPayloadOf(evidence, ORDER))]);
  });

  test("core の確かめ: 範囲が足りない・頭が anchor と違う・手がかりの形・範囲の外・同じ位置で中身の違う手がかり → 不完全", async () => {
    const window = BigInt(CONFIG.logWindowBlocks);
    const cases: Array<[string, SearchResult]> = [
      ["range_short", completeSearch([hint(T2)], { anchorNumber: 1_005_000n, fromBlock: 1_005_000n - window + 1n })],
      ["range_short", completeSearch([hint(T2)], { toBlock: HEAD - 1n })],
      ["hint_malformed", completeSearch([hint(T2, { event: "transfer" as SearchHint["event"] })])],
      ["hint_malformed", completeSearch([hint(T2), hint(T3.toUpperCase().replace("0X", "0x"))])],
      ["hint_malformed", completeSearch([hint(T2, { blockHash: "0x12" })])],
      ["hint_malformed", completeSearch([hint(T2, { logIndex: -1 })])],
      ["hint_malformed", completeSearch([hint(T2, { logIndex: 1.5 })])],
      ["hint_out_of_range", completeSearch([hint(T2, { blockNumber: HEAD + 1n })])],
      ["hint_out_of_range", completeSearch([hint(T2, { blockNumber: 1_002_999n })], { anchorNumber: 1_005_000n, fromBlock: 1_005_000n - window })],
      ["hint_conflict", completeSearch([hint(T2), hint(T3, { blockHash: hashOf(`block:${T2}`) })])],
      ["hint_conflict", completeSearch([hint(T2), hint(T2, { event: "canceled" })])],
      ["hint_conflict", completeSearch([hint(T2), hint(T2, { blockNumber: 1_000_101n })])],
    ];
    for (const [reason, result] of cases) {
      const reader = scripted({ [T2]: observation(T2), [T3]: unrelated(T3) }, result);
      expect(await searchOutcome(reader)).toEqual({ kind: "unresolved", code: "search_incomplete", shortfalls: [reason] });
    }
    // 範囲がちょうど足りる探索（下端が頭 − logWindowBlocks）は完全。
    const exact = scripted({ [T2]: observation(T2) }, completeSearch([hint(T2, { blockNumber: 1_004_999n })], { anchorNumber: 1_005_000n, fromBlock: 1_005_000n - window }));
    expect((await searchOutcome(exact)).kind).toBe("confirmed");
  });

  test("期限: 呼ぶ側の deadlineAt を、全ての読み取りにそのまま渡す。束縛と anchor は照らす値と latest", async () => {
    const reader = scripted({ [T2]: observation(T2), [T3]: unrelated(T3) }, completeSearch([hint(T2), hint(T3)]));
    await confirmSettlement(reader, EXPECT, { transaction: T, deadlineAt: 12_345, search: "now" });
    expect(reader.calls.map((call) => call.method)).toEqual(["observe", "search", "observe", "observe", "observe"]);
    expect(reader.calls.map((call) => call.deadlineAt)).toEqual([12_345, 12_345, 12_345, 12_345, 12_345]);
    expect(reader.calls.every((call) => call.binding.from === FROM && call.binding.nonce === NONCE)).toBe(true);
    expect(reader.calls.filter((call) => call.method === "observe").every((call) => call.anchor === "latest")).toBe(true);
  });
});

// ═════════════════════════ 書く直前の確かめ直し

describe("書く直前の確かめ直し（confirmSettlement の中の新しい観測）", () => {
  test("同じ取り込み・同じ log → 確かめた。行の頭は 2 回目の観測の anchor（間に block が進んだ）", async () => {
    const tx = payTx("pay");
    const w = world([[tx]]);
    const firstHead = w.chain.head();
    const reader = new HookedReader(w.reader, (count) => {
      if (count === 2) w.chain.mineMany(3);
    });
    const evidence = confirmedOf(await settle(reader, tx.hash));
    expect(evidence.observedHead).toEqual({ number: firstHead.number + 3n, hash: w.chain.head().hash });
    expect(settledPayloadOf(evidence, ORDER)["evidence"]).toMatchObject({ observedHead: { number: w.chain.head().number.toString(), hash: w.chain.head().hash } });
  });

  test("書く直前に正規でなくなる（同じ取引が同じ高さの別の block へ）→ 食い違い（recheck_conflict）", async () => {
    const tx = payTx("pay");
    const w = world([[tx]]);
    const reader = new HookedReader(w.reader, (count) => {
      if (count === 2) w.chain.reorg(w.blocks[0]!.number, (_n, old) => ({ txs: old?.txs ?? [] }));
    });
    expect(await settle(reader, tx.hash)).toEqual({ kind: "unresolved", code: "recheck_conflict" });
  });

  test("2 回目の読み取りで log が変わる・取り込みの番号・hash・位置が変わる・b でなくなる → 食い違い", async () => {
    const base = observation(T);
    const logs = base.logs as Extract<TransactionObservation["logs"], { wellFormed: true }>;
    const changed: TransactionObservation[] = [
      observation(T, { logs: { ...logs, transfers: [] } }),
      // ほかの authorization の use・取り消しが現れる（一致する log は同じ）。
      observation(T, { logs: { ...logs, uses: [...logs.uses, use({ logIndex: 9, authorizer: OTHER, nonce: OTHER_NONCE })] } }),
      observation(T, { logs: { ...logs, cancels: [{ logIndex: 9, authorizer: OTHER, nonce: OTHER_NONCE }] } }),
      observation(T, { inclusion: { ...base.inclusion, number: base.inclusion.number - 1n } }),
      observation(T, { inclusion: { ...base.inclusion, hash: hashOf("other-block") } }),
      observation(T, { inclusion: { ...base.inclusion, transactionIndex: 0 } }),
      unrelated(T),
      observation(T, { status: "reverted" }),
    ];
    for (const second of changed) expect(await settle(scripted({ [T]: [base, second] }), T)).toEqual({ kind: "unresolved", code: "recheck_conflict" });
  });

  test("確かめ直しが読めない（d）→ まだ（食い違いにしない）。頭が後戻り → まだ。X → 停止", async () => {
    expect(await settle(scripted({ [T]: [observation(T), { kind: "not_yet", reason: "rpc_error" }] }), T)).toEqual({ kind: "pending", stage: "recheck", reason: "rpc_error" });
    const lower = observation(T, { anchor: { ...observation(T).anchor, number: HEAD - 1n, hash: hashOf("lower") } });
    expect(await settle(scripted({ [T]: [observation(T), lower] }), T)).toEqual({ kind: "pending", stage: "recheck", reason: "head_regressed" });
    const brk = { cause: "implementation_mismatch" as const, block: { number: HEAD, hash: hashOf("h") }, observedImplementation: OTHER };
    expect(await settle(scripted({ [T]: [observation(T), { kind: "assumption_broken", break: brk }] }), T)).toEqual({ kind: "halt", halt: { transaction: T, reported: brk } });
  });
});

// ═════════════════════════ 証拠は注文に縛る（M2）

describe("証拠は注文に縛る: 確かめた時の照らす値と違う注文の行は作らない", () => {
  test("M2: 別の nonce の支払いを確かめた証拠から、この注文の source_settled は作れない（本物の読み手）", async () => {
    const otherBound: BoundAuthorization = { ...BOUND, nonce: OTHER_NONCE };
    const otherOrder: OrderRef = { ...ORDER, bound: otherBound };
    const otherExpect = settlementExpectationOf(otherOrder, SETTINGS);
    const tx = payTx("other-nonce", { nonce: OTHER_NONCE });
    const w = world([[tx]]);
    const evidence = confirmedOf(await settle(w.reader, tx.hash, otherExpect));
    expect(evidence.expectation).toBe(otherExpect);
    expect(() => settledPayloadOf(evidence, ORDER)).toThrow(RangeError);
    // 照らす値が同じ注文には作れる（行の nonce・払った者は証拠から）。
    expect(settledPayloadOf(evidence, otherOrder)).toMatchObject({ eventId: OTHER_NONCE, payer: FROM });
    // この注文の照らす値では、その取引は c（探索しても無い）。
    expect(await settle(w.reader, tx.hash)).toEqual({ kind: "unresolved", code: "search_not_found" });
  });

  test("注文 A の証拠は、注文 B の行の関数（source_settled・source_realiased・source_reconciled）が全て拒む。注文の欄のどれか 1 つが違えば拒む", async () => {
    const evidence = confirmedOf(await settle(scripted({ [T]: observation(T) }), T));
    const finalized = await verifyFinalized(scripted({ [T]: finalizedObservation(T) }), EXPECT, { transaction: T, deadlineAt: far() });
    if (finalized.kind !== "finalized") throw new Error(show(finalized));
    const previous: MarkedInclusion = { txRef: T, blockNumber: "1000100", blockHash: hashOf(`block:${T}`), logIndex: "2" };
    const orderB: OrderRef = { ...ORDER, paymentId: pid(2), bound: boundAuthorizationOf(boundPatch(2))! };
    const variants: OrderRef[] = [
      orderB,
      { ...ORDER, paymentId: pid(2) },
      { ...ORDER, deploymentId: hex("other-deployment").slice(0, 32) },
      { ...ORDER, bound: { ...BOUND, network: "eip155:1" } },
      { ...ORDER, bound: { ...BOUND, asset: OTHER } },
      { ...ORDER, bound: { ...BOUND, from: OTHER } },
      { ...ORDER, bound: { ...BOUND, to: OTHER } },
      { ...ORDER, bound: { ...BOUND, value: "103001" } },
      { ...ORDER, bound: { ...BOUND, nonce: OTHER_NONCE } },
    ];
    for (const order of variants) {
      expect(() => settledPayloadOf(evidence, order)).toThrow(RangeError);
      expect(() => realiasedPayloadOf(evidence, order, previous)).toThrow(RangeError);
      expect(() => reconciledPayloadOf(finalized.evidence, order, "finalized")).toThrow(RangeError);
    }
    // 同じ注文（束縛の値の写し）なら作れる。
    const same: OrderRef = { deploymentId: DEPLOYMENT, paymentId: pid(1), bound: boundAuthorizationOf(boundPatch(1))! };
    expect(() => settledPayloadOf(evidence, same)).not.toThrow();
    expect(() => realiasedPayloadOf(evidence, same, previous)).not.toThrow();
    expect(() => reconciledPayloadOf(finalized.evidence, same, "finalized")).not.toThrow();
  });
});

describe("読み手の network と資産は、照らす値と同じでなければ読まない（配線の誤りは RangeError）", () => {
  const wrongNetwork = settlementExpectationOf({ ...ORDER, bound: { ...BOUND, network: "eip155:1" } }, SETTINGS);
  const wrongAsset = settlementExpectationOf({ ...ORDER, bound: { ...BOUND, asset: OTHER } }, SETTINGS);

  test("本物の読み手: network 違い・資産違いは、confirmSettlement・verifyFinalized のどちらも断り、RPC は 0 回", async () => {
    const tx = payTx("pay");
    const w = world([[tx]]);
    w.chain.tags.finalized = w.chain.head().number;
    expect(w.reader.identity).toEqual({ network: BOUND.network, asset: BOUND.asset, expectedImplementation: STUB_IMPLEMENTATION });
    expect(Object.isFrozen(w.reader.identity)).toBe(true);
    for (const [expectation, message] of [
      [wrongNetwork, "another network"],
      [wrongAsset, "another asset"],
    ] as const) {
      await expect(settle(w.reader, tx.hash, expectation)).rejects.toThrow(message);
      await expect(confirmSettlement(w.reader, expectation, { transaction: tx.hash, deadlineAt: far(), search: "now" })).rejects.toThrow(RangeError);
      await expect(verifyFinalized(w.reader, expectation, { transaction: tx.hash, deadlineAt: far() })).rejects.toThrow(message);
    }
    expect(w.stub.calls).toEqual([]);
    // 同じ読み手・この注文の照らす値では、どちらも通る。
    expect((await settle(w.reader, tx.hash)).kind).toBe("confirmed");
    expect((await verifyFinalized(w.reader, EXPECT, { transaction: tx.hash, deadlineAt: far() })).kind).toBe("finalized");
  });

  test("形の崩れた identity（無い・文字列でない・小文字でないアドレス）も同じく断り、読み手の操作は 0 回。identity は 1 回の操作で 1 度だけ読む", async () => {
    for (const identity of [undefined, null, "x", { network: BOUND.network }, { network: 8453, asset: BOUND.asset }, { network: BOUND.network, asset: BOUND.asset.toUpperCase().replace("0X", "0x") }]) {
      const reader = scripted({ [T]: observation(T) });
      reader.identity = identity as never;
      await expect(settle(reader, T)).rejects.toThrow(RangeError);
      await expect(verifyFinalized(reader, EXPECT, { transaction: T, deadlineAt: far() })).rejects.toThrow(RangeError);
      expect(reader.calls).toEqual([]);
    }
    // getter を数える: 1 回の操作で 1 度だけ。
    const counted = scripted({ [T]: observation(T) });
    let reads = 0;
    const real = counted.identity;
    Object.defineProperty(counted, "identity", {
      get: () => {
        reads += 1;
        return real;
      },
    });
    await settle(counted, T);
    expect(reads).toBe(1);
    await verifyFinalized(counted, EXPECT, { transaction: T, deadlineAt: far() });
    expect(reads).toBe(2);
  });
});

// ═════════════════════════ 確定の anchor での確かめ（設計 §2.4）

describe("確定の anchor での確かめ（verifyFinalized）", () => {
  test("深さを掛けない: latest では深さが足りない取り込みも、確定の anchor では確かめられる", async () => {
    const tx = payTx("shallow");
    const w = world([[tx]], { after: 2 });
    w.chain.tags.finalized = w.chain.head().number;
    expect(await settle(w.reader, tx.hash)).toEqual({ kind: "pending", stage: "original", reason: "depth_insufficient" });
    const outcome = await verifyFinalized(w.reader, EXPECT, { transaction: tx.hash, deadlineAt: far() });
    expect(outcome.kind).toBe("finalized");
    if (outcome.kind !== "finalized") return;
    expect(outcome.evidence.inclusion).toEqual({ number: w.blocks[0]!.number, hash: w.blocks[0]!.hash, transactionIndex: 1, logIndex: 2 });
    expect(outcome.evidence.finalizedAnchor).toEqual({ number: w.chain.head().number, hash: w.chain.head().hash });
  });

  test("確定の証拠は発行の道の証拠の代わりにならず、確かめ直しの証拠は決着の行を作らない", async () => {
    const finalized = await verifyFinalized(scripted({ [T]: finalizedObservation(T) }), EXPECT, { transaction: T, deadlineAt: far() });
    if (finalized.kind !== "finalized") throw new Error(show(finalized));
    const previous: MarkedInclusion = { txRef: T, blockNumber: "1000100", blockHash: hashOf(`block:${T}`), logIndex: "2" };
    expect(() => settledPayloadOf(finalized.evidence as unknown as ConfirmedSettlement, ORDER)).toThrow(RangeError);
    expect(() => realiasedPayloadOf(finalized.evidence as unknown as ConfirmedSettlement, ORDER, previous)).toThrow(RangeError);
    const confirmed = confirmedOf(await settle(scripted({ [T]: observation(T) }), T));
    expect(() => reconciledPayloadOf(confirmed as unknown as FinalizedSettlement, ORDER, "finalized")).toThrow(RangeError);
    expect(() => reconciledPayloadOf({ ...finalized.evidence }, ORDER, "finalized")).toThrow(RangeError);
    expect(() => reconciledPayloadOf(finalized.evidence, ORDER, "canceled" as never)).toThrow(RangeError);
    expect(reconciledPayloadOf(finalized.evidence, ORDER, "paid_finalized")).toEqual({
      outcome: "paid_finalized",
      inclusion: previous,
      finalizedAnchor: { number: "1000101", hash: hashOf("finalized:1000101") },
    });
  });

  test("祖先の確かめの続き: 読み手の progress を返し、次の呼び出しの resumeFrom をそのまま読み手に渡す。anchor は finalized", async () => {
    const progress: VerifiedAncestor = { kind: "verified_ancestor", number: 1_000_050n, hash: hashOf("ancestor"), anchor: { number: 1_000_101n, hash: hashOf("finalized:1000101") } };
    const reader = scripted({ [T]: [{ kind: "not_yet", reason: "ancestry_unreachable", progress }, finalizedObservation(T)] });
    expect(await verifyFinalized(reader, EXPECT, { transaction: T, deadlineAt: 777 })).toEqual({ kind: "pending", reason: "ancestry_unreachable", progress });
    expect((await verifyFinalized(reader, EXPECT, { transaction: T, deadlineAt: 778, resumeFrom: progress })).kind).toBe("finalized");
    expect(reader.calls.map((call) => [call.anchor, call.deadlineAt, call.resumeFrom])).toEqual([
      ["finalized", 777, undefined],
      ["finalized", 778, progress],
    ]);
    expect(await verifyFinalized(scripted({ [T]: { kind: "not_yet", reason: "rpc_error" } }), EXPECT, { transaction: T, deadlineAt: far() })).toEqual({ kind: "pending", reason: "rpc_error" });
  });

  test("確定の anchor での a・c・d・X", async () => {
    const at = async (result: TransactionObservationResult): Promise<unknown> => verifyFinalized(scripted({ [T]: result }), EXPECT, { transaction: T, deadlineAt: far() });
    expect(await at(finalizedObservation(T, { status: "reverted" }))).toEqual({ kind: "conflict", conflict: "reverted_with_event" });
    expect(await at(finalizedObservation(T, { logs: { wellFormed: true, uses: [], cancels: [], transfers: [] }, matched: { uses: [], cancels: [] } }))).toEqual({ kind: "unrelated" });
    expect(await at(observation(T))).toEqual({ kind: "pending", reason: "observation_malformed" });
    const brk = { cause: "implementation_malformed" as const, block: { number: 5n, hash: hashOf("b5") } };
    expect(await at({ kind: "assumption_broken", break: brk })).toEqual({ kind: "halt", halt: { transaction: T, reported: brk } });
  });
});

// ═════════════════════════ 行の中身と reducer

describe("作れる行の中身は、印のある journal がそのまま受け、発行しない結果では述語が止まる", () => {
  test("最初の hash の受け入れ: source_settled を受け、述語は発行してよい", async () => {
    const tx = payTx("pay");
    const w = world([[tx]]);
    const payload = settledPayloadOf(confirmedOf(await settle(w.reader, tx.hash)), ORDER);
    expect(payload).toEqual({
      txRef: tx.hash,
      eventId: NONCE,
      rv: 3,
      payer: FROM,
      evidence: { inclusion: { blockNumber: w.blocks[0]!.number.toString(), blockHash: w.blocks[0]!.hash, logIndex: "2" }, observedHead: { number: w.chain.head().number.toString(), hash: w.chain.head().hash }, confirmations: "20", observed: [] },
    });
    const rows = [...acknowledgedRows(tx.hash), r(1, "source_settled", payload)];
    expectAccepted(rows);
    expect(blockersAfter(rows)).toEqual([]);
  });

  test("探索の受け入れ: 取り込みは T′、facilitator の hash は observed。行を受ける", async () => {
    const replacement = payTx("replacement");
    const w = world([[replacement]]);
    const lost = hashOf("tx:lost");
    const rows = [...acknowledgedRows(lost), r(1, "source_settled", settledPayloadOf(confirmedOf(await searchOutcome(w.reader, lost)), ORDER))];
    expectAccepted(rows);
    expect(blockersAfter(rows)).toEqual([]);
  });

  test("外れ → 別の block への載り直し、または元の載り方への復帰。どちらも source_realiased を受け、述語が戻る", async () => {
    const tx = payTx("pay");
    const w = world([[tx]]);
    const settled = settledPayloadOf(confirmedOf(await settle(w.reader, tx.hash)), ORDER);
    const inclusion = (settled["evidence"] as { inclusion: Omit<MarkedInclusion, "txRef"> }).inclusion;
    const previous: MarkedInclusion = { txRef: tx.hash, ...inclusion };
    const displaced = [...acknowledgedRows(tx.hash), r(1, "source_settled", settled), r(1, "source_displaced", { lost: previous })];
    expect(blockersAfter(displaced)).toContain("displaced");
    // 元の載り方への復帰（同じ取引・同じ block・同じ log の位置）。
    const back = realiasedPayloadOf(confirmedOf(await confirmSettlement(w.reader, EXPECT, { transaction: tx.hash, deadlineAt: far(), search: "now" })), ORDER, previous);
    expect(back["inclusion"]).toEqual(previous);
    const backRows = [...displaced, r(1, "source_realiased", back)];
    expectAccepted(backRows);
    expect(blockersAfter(backRows)).toEqual([]);
    // 別の block への載り直し（同じ高さの兄弟の block）。
    w.chain.reorg(w.blocks[0]!.number, (_n, old) => ({ txs: old?.txs ?? [] }));
    const movedPayload = realiasedPayloadOf(confirmedOf(await confirmSettlement(w.reader, EXPECT, { transaction: tx.hash, deadlineAt: far(), search: "now" })), ORDER, previous);
    expect((movedPayload["inclusion"] as MarkedInclusion).blockHash).not.toBe(previous.blockHash);
    const movedRows = [...displaced, r(1, "source_realiased", movedPayload)];
    expectAccepted(movedRows);
    expect(blockersAfter(movedRows)).toEqual([]);
  });

  test("人の手を借りた置き換えの列（端から端まで）: 外れ → 探索で見つからない → 格上げ → 運用者の hash（手がかり → 観測 → b → 確かめ直し）→ 載り直し → 確定 → 決着", async () => {
    const tx = payTx("pay");
    const w = world([[tx]]);
    const settled = settledPayloadOf(confirmedOf(await settle(w.reader, tx.hash)), ORDER);
    const previous: MarkedInclusion = { txRef: tx.hash, ...(settled["evidence"] as { inclusion: Omit<MarkedInclusion, "txRef"> }).inclusion };
    // 取り込みの block が、取引を含まない兄弟に置き換わる（取引は chain から消える）。
    w.chain.reorg(w.blocks[0]!.number, (n, old) => (n === w.blocks[0]!.number ? { txs: [fillerTx("g0")] } : { txs: old?.txs ?? [] }));
    let rows: Row[] = [...acknowledgedRows(tx.hash), r(1, "source_settled", settled), r(1, "source_displaced", { lost: previous })];
    // Router の探索: 最初の hash は読めず、探索の範囲に一致する event が無い。
    const searched = await confirmSettlement(w.reader, EXPECT, { transaction: tx.hash, deadlineAt: far(), search: "now" });
    expect(searched).toEqual({ kind: "unresolved", code: "search_not_found" });
    if (searched.kind !== "unresolved") return;
    // 格上げ（決着の条件の確かめは P-T5c。ここでは行の列だけ）。
    rows = [...rows, r(1, "source_reconcile_escalated", escalationPayloadOf(searched.code as (typeof ESCALATION_REASON_CODES)[number]))];
    expectAccepted(rows);
    expect(blockersAfter(rows)).toEqual(expect.arrayContaining(["displaced", "escalated"]));
    // 同じ取引が後の block に入り直す。運用者がその hash を示す（手がかりとしてだけ使い、観測して b、確かめ直しを通す）。
    w.chain.mine({ txs: [fillerTx("again"), tx] });
    w.chain.mineMany(CONFIG.confirmations);
    const operator = confirmedOf(await confirmSettlement(w.reader, EXPECT, { transaction: tx.hash, deadlineAt: far() }));
    expect(operator.inclusion.number).toBeGreaterThan(BigInt(previous.blockNumber));
    const realiased = realiasedPayloadOf(operator, ORDER, previous);
    rows = [...rows, r(1, "source_realiased", realiased)];
    expectAccepted(rows);
    // 格上げは確定の決着まで解けない。
    expect(blockersAfter(rows)).toContain("escalated");
    // 確定の anchor で確かめ、決着を書く。
    w.chain.tags.finalized = w.chain.head().number;
    const finalized = await verifyFinalized(w.reader, EXPECT, { transaction: tx.hash, deadlineAt: far() });
    if (finalized.kind !== "finalized") throw new Error(show(finalized));
    const reconciled = reconciledPayloadOf(finalized.evidence, ORDER, "finalized");
    expect(reconciled["inclusion"]).toEqual(realiased["inclusion"]);
    rows = [...rows, r(1, "source_reconciled", reconciled)];
    expectAccepted(rows);
    expect(blockersAfter(rows)).toEqual([]);
  });

  test("unknown の行: 全ての理由の符号を受け、述語は発行を止める（証拠が無い）", () => {
    for (const reason of EVIDENCE_UNKNOWN_REASONS) {
      const rows = [...acknowledgedRows(T), r(1, "unknown", unknownPayloadOf(reason))];
      expectAccepted(rows);
      expect(blockersAfter(rows)).toContain("evidence_missing");
    }
    expect(() => unknownPayloadOf("late" as never)).toThrow(RangeError);
  });

  test("発行に進めない全ての結果は unknown の理由に写る", () => {
    const brk = { cause: "upgraded_log" as const, block: { number: 9n, hash: hashOf("b9") } };
    const outcomes: Array<Extract<SettlementOutcome, { kind: "halt" | "unresolved" }>> = [{ kind: "halt", halt: { transaction: T, reported: brk } }, ...EVIDENCE_UNRESOLVED_CODES.map((code) => ({ kind: "unresolved" as const, code }))];
    expect(new Set(outcomes.map(unknownReasonOf))).toEqual(new Set(EVIDENCE_UNKNOWN_REASONS));
  });

  test("格上げの行: 全ての符号を、束縛の後・決済の後で受け、決済の後は述語を止める。一覧は reducer と同じ定数", () => {
    for (const reason of ESCALATION_REASON_CODES) {
      expectAccepted([...happyTo(1, "source_credential_bound"), r(1, "source_reconcile_escalated", escalationPayloadOf(reason))]);
      const settledRows = [...happyTo(1, "source_settled"), r(1, "source_reconcile_escalated", escalationPayloadOf(reason))];
      expectAccepted(settledRows);
      expect(blockersAfter(settledRows)).toContain("escalated");
    }
    expect(() => escalationPayloadOf("recheck_conflict" as never)).toThrow(RangeError);
  });

  test("停止の行: 読み手の崩れ方と見た値をそのまま書く。組が合わなければ停止は書ける形にして読み手の答えを残す。block が読めなければ書かないが停止のまま", () => {
    const block = { number: 1_000_100n, hash: hashOf("b") };
    const consistent: ImplementationBreak[] = [
      { cause: "implementation_mismatch", block, observedImplementation: OTHER },
      { cause: "upgraded_log", block, observedImplementation: STUB_IMPLEMENTATION },
      { cause: "upgraded_log", block },
      { cause: "implementation_malformed", block },
    ];
    expect(new Set(consistent.map((b) => b.cause))).toEqual(new Set(DEPLOYMENT_HALT_CAUSES));
    const context = { expectedImplementation: STUB_IMPLEMENTATION, paymentId: pid(1) };
    for (const reported of consistent) {
      const row = haltPayloadOf({ transaction: T, reported }, context);
      expect(row.kind).toBe("as_reported");
      if (row.kind === "unwritable") continue;
      expect(row.patch).toEqual({
        reason: "source_evidence_assumption",
        cause: reported.cause,
        block: { number: "1000100", hash: hashOf("b") },
        expectedImplementation: STUB_IMPLEMENTATION,
        ...(reported.observedImplementation === undefined ? {} : { observedImplementation: reported.observedImplementation }),
        paymentId: pid(1),
      });
      const rows = [...acknowledgedRows(T), haltRowOf(row.patch)];
      expectAccepted(rows);
      expect(blockersAfter(rows)).toContain("assumption_broken");
    }
    const inconsistent: ImplementationBreak[] = [
      { cause: "implementation_mismatch", block },
      { cause: "implementation_mismatch", block, observedImplementation: STUB_IMPLEMENTATION },
      { cause: "implementation_malformed", block, observedImplementation: OTHER },
      { cause: "upgraded_log", block, observedImplementation: OTHER.toUpperCase().replace("0X", "0x") },
      { cause: "mystery" as never, block },
    ];
    for (const reported of inconsistent) {
      const row = haltPayloadOf({ transaction: T, reported }, context);
      expect(row).toEqual({ kind: "reported_inconsistent", reported, patch: { reason: "source_evidence_assumption", cause: "implementation_malformed", block: { number: "1000100", hash: hashOf("b") }, expectedImplementation: STUB_IMPLEMENTATION, paymentId: pid(1) } });
      if (row.kind !== "reported_inconsistent") continue;
      const rows = [...acknowledgedRows(T), haltRowOf(row.patch)];
      expectAccepted(rows);
      expect(blockersAfter(rows)).toContain("assumption_broken");
    }
    for (const bad of [{ number: -1n, hash: hashOf("b") }, { number: 5n, hash: "0x12" }, { number: 5 as unknown as bigint, hash: hashOf("b") }]) {
      const reported: ImplementationBreak = { cause: "implementation_malformed", block: bad };
      expect(haltPayloadOf({ transaction: T, reported }, context)).toEqual({ kind: "unwritable", reported });
    }
    // 呼ぶ側の値の誤りは別に扱う。
    expect(() => haltPayloadOf({ transaction: T, reported: consistent[0]! }, { ...context, expectedImplementation: STUB_IMPLEMENTATION.toUpperCase().replace("0X", "0x") })).toThrow(RangeError);
    expect(() => haltPayloadOf({ transaction: T, reported: consistent[0]! }, { ...context, paymentId: "" })).toThrow(RangeError);
    expect(() => haltPayloadOf({ transaction: T, reported: consistent[0]! }, { ...context, paymentId: DEPLOYMENT_ROW_ID })).toThrow(RangeError);
  });
});

// ═════════════════════════ 見届けの共通の決着（witnessReconciliation。P-T5c のレビューの 4）

describe("見届けの共通の決着: 確定の anchor だけ・取り消しの食い違い・全ての候補を見てから決める", () => {
  /** `validBefore` の後まで掘り、確定の anchor を頭に置いた chain（本物の読み手）。`patch` で読み手の答えを差し替える。 */
  function witnessWorld(groups: readonly (readonly StubTx[])[]): World {
    const w = world(groups, { after: 120 });
    w.chain.tags.finalized = w.chain.head().number;
    return w;
  }
  type Patch = {
    state?: (real: Awaited<ReturnType<EvidenceReader["readAuthorizationState"]>>) => Awaited<ReturnType<EvidenceReader["readAuthorizationState"]>>;
    observe?: (transaction: string, real: TransactionObservationResult) => TransactionObservationResult;
    search?: (real: SearchResult) => SearchResult;
  };
  function patched(inner: EvidenceReader, patch: Patch): EvidenceReader {
    return {
      identity: inner.identity,
      startupCheck: (deadlineAt) => inner.startupCheck(deadlineAt),
      readAnchor: (kind, deadlineAt) => inner.readAnchor(kind, deadlineAt),
      readCanonicalBlock: (request) => inner.readCanonicalBlock(request),
      readImplementation: (request) => inner.readImplementation(request),
      readAuthorizationState: async (request) => (patch.state ?? ((real) => real))(await inner.readAuthorizationState(request)),
      observeTransaction: async (request) => (patch.observe ?? ((_t, real) => real))(request.transaction, await inner.observeTransaction(request)),
      searchAuthorizationEvents: async (request) => (patch.search ?? ((real) => real))(await inner.searchAuthorizationEvents(request)),
    };
  }
  const witness = (reader: EvidenceReader, known: readonly string[]) => evidenceModule.witnessReconciliation(reader, EXPECT, ORDER, { knownTransactions: known, deadlineAt: far() });

  test("基準: 確定した取り込みは finalized、取り消しだけの取引は canceled", async () => {
    const pay = payTx("w-pay");
    expect((await witness(witnessWorld([[pay]]).reader, [pay.hash])).kind).toBe("finalized");
    const cancel = txWith("w-cancel", [canceledLog(FROM, NONCE)]);
    expect(await witness(witnessWorld([[cancel]]).reader, [cancel.hash])).toMatchObject({ kind: "expired", evidence: { outcome: "canceled" } });
  });

  test("(i) 状態の答えの anchor が確定のものでない → まだ（使われていない、と答えても決着しない）", async () => {
    const w = witnessWorld([]);
    expect(await witness(w.reader, [])).toMatchObject({ kind: "expired", evidence: { outcome: "unused_after_expiry" } });
    const latest = patched(w.reader, { state: (real) => (real.kind === "observed" ? { ...real, anchor: { ...real.anchor, kind: "latest" } } : real) });
    expect(await witness(latest, [])).toEqual({ kind: "pending", reason: "state_malformed" });
  });

  test("(ii) 巻き戻った receipt・同じ anchor の状態が「使われていない」と答える取り消しは、canceled にしない", async () => {
    const cancel = txWith("w-cancel-2", [canceledLog(FROM, NONCE)]);
    const w = witnessWorld([[cancel]]);
    const reverted = patched(w.reader, { observe: (_t, real) => (real.kind === "observed" ? { ...real, status: "reverted" } : real) });
    expect(await witness(reverted, [cancel.hash])).not.toMatchObject({ kind: "expired" });
    const unused = patched(w.reader, { observe: (_t, real) => (real.kind === "observed" ? { ...real, authorizationUsed: false } : real) });
    expect(await witness(unused, [cancel.hash])).not.toMatchObject({ kind: "expired" });
  });

  test("(iii) 知っている候補は全て観測してから決める: 先の b の後の食い違い → 格上げ、後のまだ → まだ", async () => {
    const pay = payTx("w-pay-3");
    const wrongValue = payTx("w-wrong", { value: VALUE - 1n, nonce: NONCE });
    const w = witnessWorld([[pay], [wrongValue]]);
    expect(await witness(w.reader, [pay.hash, wrongValue.hash])).toEqual({ kind: "escalate", reason: "evidence_conflict" });
    const observed: string[] = [];
    const later = patched(w.reader, {
      observe: (transaction, real) => {
        observed.push(transaction);
        return transaction === wrongValue.hash ? { kind: "not_yet", reason: "rpc_timeout" } : real;
      },
    });
    expect(await witness(later, [pay.hash, wrongValue.hash])).toEqual({ kind: "pending", reason: "rpc_timeout" });
    expect(observed).toEqual([pay.hash, wrongValue.hash]);
  });

  test("観測する取引は合計 32 まで（知っている 20 + 新しい手がかり 13 → 手がかりは観測せずに、まだ）", async () => {
    const w = witnessWorld([]);
    const known = Array.from({ length: 20 }, (_, index) => hashOf(`known-${index}`));
    const fresh = Array.from({ length: 13 }, (_, index) => hashOf(`fresh-${index}`));
    const observed: string[] = [];
    const reader = patched(w.reader, {
      state: (real) => (real.kind === "observed" ? { ...real, used: true } : real),
      observe: (transaction, real) => {
        observed.push(transaction);
        return real;
      },
      search: (real) => (real.complete ? { ...real, hints: fresh.map((transaction, index) => ({ kind: "hint" as const, event: "used" as const, transaction, blockNumber: real.toBlock, blockHash: hashOf(`hint-block-${index}`), logIndex: index })) } : real),
    });
    expect(await witness(reader, known)).toEqual({ kind: "pending", reason: "too_many_transactions" });
    expect(observed).toEqual(known);
  });

  test("不完全は食い違いより先: 探索が不完全なら、食い違う候補があっても格上げしない（まだ）", async () => {
    const pay = payTx("w-pay-4");
    const wrongValue = payTx("w-wrong-4", { value: VALUE - 1n, nonce: NONCE });
    const w = witnessWorld([[pay], [wrongValue]]);
    const incomplete = patched(w.reader, { search: () => ({ kind: "search", complete: false, reason: "range_refused", hints: [] }) });
    expect(await witness(incomplete, [pay.hash, wrongValue.hash])).toEqual({ kind: "pending", reason: "range_refused" });
  });

  // ── 2 回目のレビュー: 1 つの確定の block への固定と、使用・取り消しの全体での一意さ

  test("全ての読み取りは状態を読んだ確定の block に固定される（観測・探索に `pin` を渡す）", async () => {
    const pay = payTx("w-pin");
    const w = witnessWorld([[pay]]);
    const pins: unknown[] = [];
    const spy: EvidenceReader = {
      ...patched(w.reader, {}),
      observeTransaction: (request) => {
        pins.push(request.pin);
        return w.reader.observeTransaction(request);
      },
      searchAuthorizationEvents: (request) => {
        pins.push(request.pin);
        return w.reader.searchAuthorizationEvents(request);
      },
    };
    expect((await witness(spy, [pay.hash])).kind).toBe("finalized");
    const head = w.chain.head();
    expect(pins).toEqual([{ number: head.number, hash: head.hash }, { number: head.number, hash: head.hash }]);
  });

  test("同じ高さの別の block の答え（観測・探索の anchor の hash が状態の anchor と違う）→ まだ（使用を受け入れない）", async () => {
    const pay = payTx("w-fork");
    const w = witnessWorld([[pay]]);
    const other = hashOf("same-height-other-block");
    const forkedObservation = patched(w.reader, { observe: (_t, real) => (real.kind === "observed" ? { ...real, anchor: { ...real.anchor, hash: other } } : real) });
    expect(await witness(forkedObservation, [pay.hash])).toEqual({ kind: "pending", reason: "reads_disagree" });
    const forkedSearch = patched(w.reader, { search: (real) => (real.complete ? { ...real, anchor: { ...real.anchor, hash: other } } : real) });
    expect(await witness(forkedSearch, [pay.hash])).toEqual({ kind: "pending", reason: "reads_disagree" });
  });

  test("載らなかった T と、T′ の 1 つの使用 → T′ で決まる。ただし探索が T そのものを一致する event として挙げれば、まだ", async () => {
    const absent = hashOf("tx:never-landed");
    const pay = payTx("w-replacement");
    const w = witnessWorld([[pay]]);
    expect(await witness(w.reader, [absent, pay.hash])).toMatchObject({ kind: "finalized", evidence: { transaction: pay.hash } });
    const listsT = patched(w.reader, { search: (real) => (real.complete ? { ...real, hints: [...real.hints, { ...real.hints[0]!, transaction: absent, logIndex: real.hints[0]!.logIndex + 50 }] } : real) });
    expect(await witness(listsT, [absent, pay.hash])).toEqual({ kind: "pending", reason: "receipt_absent" });
  });

  test("使用と取り消しの一意さは全体で: 使用 1 + 取り消し 1 → 格上げ、別々の取り消し 2 → 格上げ。T が載らず取り消し 1 だけ → canceled", async () => {
    const pay = payTx("w-u");
    const cancel = txWith("w-c", [canceledLog(FROM, NONCE)]);
    const both = witnessWorld([[pay], [cancel]]);
    expect(await witness(both.reader, [pay.hash, cancel.hash])).toEqual({ kind: "escalate", reason: "evidence_conflict" });
    // 探索だけが取り消しを見つけた場合も同じ（全体で数える）。
    expect(await witness(both.reader, [pay.hash])).toEqual({ kind: "escalate", reason: "evidence_conflict" });
    const second = txWith("w-c2", [canceledLog(FROM, NONCE)]);
    const twoCancels = witnessWorld([[cancel], [second]]);
    expect(await witness(twoCancels.reader, [cancel.hash, second.hash])).toEqual({ kind: "escalate", reason: "evidence_conflict" });
    const onlyCancel = witnessWorld([[cancel]]);
    expect(await witness(onlyCancel.reader, [hashOf("tx:never-landed-2"), cancel.hash])).toMatchObject({ kind: "expired", evidence: { outcome: "canceled" } });
  });

  test("3 回目のレビュー: receipt の無さは、答えの anchor が固定した確定の block の時だけ例外の材料（固定を無視する読み手・anchor の無い答え → まだ）", async () => {
    const absent = hashOf("tx:never-landed-3");
    const pay = payTx("w-replacement-3");
    const w = witnessWorld([[pay]]);
    const head = w.chain.head();
    const latestAnchor = { kind: "latest" as const, number: head.number, hash: head.hash, parentHash: head.parentHash, timestamp: head.timestamp };
    const ignoresPin = patched(w.reader, { observe: (t, real) => (t === absent && real.kind === "not_yet" ? { kind: "not_yet", reason: "receipt_absent", anchor: latestAnchor } : real) });
    expect(await witness(ignoresPin, [absent, pay.hash])).toEqual({ kind: "pending", reason: "reads_disagree" });
    const noAnchor = patched(w.reader, { observe: (t, real) => (t === absent && real.kind === "not_yet" ? { kind: "not_yet", reason: "receipt_absent" } : real) });
    expect(await witness(noAnchor, [absent, pay.hash])).toEqual({ kind: "pending", reason: "reads_disagree" });
    // 対照: 本物の読み手（答えの anchor が固定した block）なら T′ で決まる。
    expect(await witness(w.reader, [absent, pay.hash])).toMatchObject({ kind: "finalized", evidence: { transaction: pay.hash } });
  });
});
