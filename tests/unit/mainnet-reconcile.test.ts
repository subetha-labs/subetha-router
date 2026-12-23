/**
 * 見届け（設計 §2.4、記録 §3・§4・§6、タスク P-T5c）: 共通の決着（`finalized`・`paid_finalized`・`unused_after_expiry`・`canceled`）、格上げ、
 * 閉じる行、`paid_finalized` の返金の事実、運用者の示した取引での決着、見届けの繰り返し（上限・後回し・止め方）、同じ注文の購入との直列。
 *
 * 道は本物（印のある journal・store・reducer・core・本物の読み手 `EvmEvidenceReader`）。chain は合成の chain（`tests/fixtures/chain-rpc.ts`）、
 * facilitator は偽物、鍵は使い捨て。網には出ない。壁の時計（`now`）と単調な時計は試験が進める。
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MAINNET_STAGE_TIMING, approvedHandoverLimitsOfConfig } from "../../src/config.js";

const upstream = vi.hoisted(() => ({ offers: [] as unknown[] }));
vi.mock("../../src/adapters/outbound/x402-issue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/adapters/outbound/x402-issue.js")>();
  return {
    ...actual,
    createHandoverX402Rail: (...args: Parameters<typeof actual.createHandoverX402Rail>) => {
      const rail = actual.createHandoverX402Rail(...args);
      return { ...rail, discover: async (_profileId: string, target: { readonly url: string }) => ({ offers: upstream.offers, challenge: { accepts: upstream.offers, resource: { url: target.url } } }) };
    },
  };
});

import { EvmEvidenceReader } from "../../src/adapters/chain/evm-evidence-reader.js";
import { createHandoverX402Rail } from "../../src/adapters/outbound/x402-issue.js";
import { handoverLedgerDirOf, mainnetJournalIdentityOf, resolvedMainnetManagedStorageOf, type MainnetRuntimeConfig } from "../../src/config-mainnet.js";
import { Budget } from "../../src/core/budget.js";
import { DynamicGate } from "../../src/core/dynamic-gate.js";
import { createHandoverCore } from "../../src/core/handover.js";
import type { HandoverCore, HandoverInclusionWitness, HandoverOrderCreated, HandoverPresented, HandoverPurchaseResult, HandoverStopPoint, HandoverWitnessScheduler } from "../../src/core/handover-types.js";
import { createHandoverVault } from "../../src/core/handover-vault.js";
import { JournalLockedError, nodeDurableFs, openMainnetJournal, type DurableFs, type JournalRecord, type MainnetJournal } from "../../src/core/journal.js";
import { DEPLOYMENT_ROW_ID, haltMarkerPathOf, haltMarkerTextOf, journalLockPathOf, maySaySettled, type MarkedInclusion } from "../../src/core/mainnet-records.js";
import { QuoteLedger } from "../../src/core/quote-ledger.js";
import { settledInboundKeyOf } from "../../src/core/inbound-key.js";
import { refundEnvOf } from "../../src/core/refund-env.js";
import { refundSigningDestinationSupported } from "../../src/core/refund-eligibility.js";
import { IntentStore, openCheckedMainnetJournal } from "../../src/core/store.js";
import { haltReleaseErrorTextOf, main as haltReleaseMain, releaseHalt, type HaltReleaseEvidence } from "../../tools/halt-release.js";
import type { AuthorizationStateResult, EvidenceReader, SearchResult, TransactionObservationResult } from "../../src/ports/evidence.js";
import type { CreateOfferRequest, InboundOffer, InboundRail, InboundVerifyResult, PaymentCredential, PreflightResult, SettleResult } from "../../src/ports/inbound.js";
import type { GuardedTransport } from "../../src/net/guarded-fetch.js";
import { ChainRpcStub, StubChain, authorizationTx, canceledLog, fillerTx, hashOf, transferLog, usedLog, type StubTx } from "../fixtures/chain-rpc.js";
import { TEST_HANDOVER_RECIPIENT, TEST_MAINNET_SHAPE_CONSTANTS } from "../fixtures/mainnet-shape-config.js";
import { handoverResponseOf } from "../../src/http/handover-entry.js";
import { HANDOVER_RECONCILE_PATH, startRefundOperator, type RefundOperatorOptions } from "../../src/http/refund-operator.js";
import { main as refundsMain, type RefundsIo } from "../../tools/refunds.js";
import { presentedFor } from "./handover-core-helpers.js";
import { profileExchangeOf } from "./mainnet-profile-fake.js";
import { HAPPY, SIGNER, UPSTREAM, URL_A, createSigningKit, createWorkspace, fromOf, hex, markedCreated, nonceOf, r, type SigningKit } from "./mainnet-signing-helpers.js";
import { MarkedBudgetRefusedError } from "../../src/core/budget.js";

const SHAPE = TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!;
const NO_NETWORK = { allowLoopback: false, boundsDns: true, report: () => {}, fetch: async () => Promise.reject(new Error("no network")) } as unknown as GuardedTransport;
upstream.offers = [UPSTREAM];

// ───────────────────────── chain と時計

interface World {
  readonly chain: StubChain;
  readonly stub: ChainRpcStub;
  /** 単調な時計（読み手の期限・後回し）。 */
  readonly clock: { ms: number };
  /** 壁の時計（core の `now`: `validBefore`・`acceptBy` の前の絞り込み）。 */
  readonly wall: { ms: number };
  readonly kit: SigningKit;
  /**
   * 読み手の壁の時計の出どころ（頭の新しさの検査）。既定は chain の頭の時刻（頭はいつも新しい）。`"wall"` は合成の既定（`Date.now`）と同じく
   * `wall` を読む（壁の時計が跳べば、頭は古く・未来に見える）。
   */
  readerWall?: "chain" | "wall";
}

function settleTags(chain: StubChain): void {
  chain.tags.safe = chain.head().number - 5n;
  chain.tags.finalized = chain.head().number - 10n;
}

/**
 * この組み立ての段の時間（タスク P-T6）。偽の単調な時計（`clock`）と壁の時計（`wall`）は別々に動かすので、時計の差の許容だけをこの組み立てに
 * 合わせて広げる（差の検査そのものは残る。差の検査は `mainnet-timing.test.ts` が見る）。ほかは合成と同じ値。
 */
const RIG_TIMING = Object.freeze({ ...MAINNET_STAGE_TIMING, clockSkewToleranceMs: Number.MAX_SAFE_INTEGER });
/** chain の最初の block の時刻を、壁の時計からどれだけ前にするか（秒）。settle の直前の検査は authorization の有効期間を chain の時刻と比べる。 */
const CHAIN_LEAD_SECONDS = 1_000n;

function newWorld(): World {
  const wall = Date.now();
  const chain = new StubChain({ firstTimestamp: BigInt(Math.floor(wall / 1000)) - CHAIN_LEAD_SECONDS });
  chain.mineMany(30);
  settleTags(chain);
  return { chain, stub: new ChainRpcStub(chain), clock: { ms: 1_000 }, wall: { ms: wall }, kit: createSigningKit() };
}

function include(world: World, tx: StubTx, after = 25): void {
  world.chain.mine({ txs: [fillerTx(tx.hash), tx] });
  world.chain.mineMany(after);
  settleTags(world.chain);
}

interface Authorization {
  readonly from: string;
  readonly to: string;
  readonly value: string;
  readonly nonce: string;
}
const authorizationOfPresented = (presented: HandoverPresented): Authorization => presented.authorization as unknown as Authorization;
const paymentTx = (a: Authorization, label: string): StubTx => authorizationTx({ label, from: a.from.toLowerCase(), to: a.to.toLowerCase(), value: BigInt(a.value), nonce: a.nonce.toLowerCase() });
const cancelTx = (a: Authorization, label: string): StubTx => ({ hash: hashOf(`tx:${label}`), status: "0x1", logs: [canceledLog(a.from.toLowerCase(), a.nonce.toLowerCase())], marksUsed: [[a.from.toLowerCase(), a.nonce.toLowerCase()]] });

// ───────────────────────── facilitator の偽物

class FakeFacilitator implements InboundRail {
  settleCalls = 0;
  verifyCalls = 0;
  /** 応答の決まり（版 1）の口（タスク P-T6）。下の `verify`・`settle` の結果を表の応答に写す。 */
  readonly profile = profileExchangeOf(this);
  readonly #world: World;
  constructor(world: World) {
    this.#world = world;
  }
  async createOffer(request: CreateOfferRequest): Promise<InboundOffer> {
    return {
      scheme: "exact",
      network: request.network,
      asset: request.asset,
      amount: request.amount,
      payTo: TEST_HANDOVER_RECIPIENT,
      maxTimeoutSeconds: 60,
      extra: { name: "USD Coin", version: "2", challengeNonce: `0x${randomBytes(32).toString("hex")}`, expiresAt: request.expiresAtSeconds as number, routeBinding: request.routeBinding, fundsMoveOnCredential: false, entry: "handover" },
    };
  }
  preflight(): PreflightResult {
    return { ok: true };
  }
  async checkSignature(): Promise<boolean> {
    return true;
  }
  async verify(): Promise<InboundVerifyResult> {
    this.verifyCalls += 1;
    return { isValid: true };
  }
  /** 真なら、成功の応答を返すが取引を chain に出さない（受け付けだけ）。 */
  withholds = false;
  async settle(_offer: InboundOffer, credential: PaymentCredential): Promise<SettleResult> {
    this.settleCalls += 1;
    const a = credential.payload["authorization"] as Authorization;
    const tx = paymentTx(a, `pay:${a.nonce}`);
    if (!this.withholds) include(this.#world, tx);
    return { outcome: "settled", txRef: tx.hash, eventId: a.nonce.toLowerCase() } as unknown as SettleResult;
  }
}

// ───────────────────────── 組み立て

class Crash extends Error {}

/** 偽の時計（見届けの繰り返し）: 予約された 1 つを試験が走らせる。 */
class FakeScheduler implements HandoverWitnessScheduler {
  readonly pending: { readonly ms: number; readonly run: () => void; cancelled: boolean }[] = [];
  after(ms: number, run: () => void): () => void {
    const entry = { ms, run, cancelled: false };
    this.pending.push(entry);
    return () => {
      entry.cancelled = true;
    };
  }
  get live(): number {
    return this.pending.filter((entry) => !entry.cancelled).length;
  }
  fire(): void {
    const entry = this.pending.find((candidate) => !candidate.cancelled);
    if (entry === undefined) throw new Error("nothing is scheduled");
    entry.cancelled = true;
    entry.run();
  }
}

interface Probes {
  stop?: (point: HandoverStopPoint, paymentId?: string) => void | Promise<void>;
  stateInstead?: () => AuthorizationStateResult | undefined;
  searchInstead?: (request: Parameters<EvidenceReader["searchAuthorizationEvents"]>[0]) => SearchResult | undefined;
  observeInstead?: (request: Parameters<EvidenceReader["observeTransaction"]>[0]) => TransactionObservationResult | undefined;
  beforeState?: (request: Parameters<EvidenceReader["readAuthorizationState"]>[0]) => void | Promise<void>;
  canonicalInstead?: (request: Parameters<EvidenceReader["readCanonicalBlock"]>[0]) => Awaited<ReturnType<EvidenceReader["readCanonicalBlock"]>> | undefined;
}

interface Rig {
  readonly world: World;
  readonly config: MainnetRuntimeConfig;
  readonly journal: MainnetJournal;
  readonly store: IntentStore;
  readonly core: HandoverCore & HandoverInclusionWitness;
  readonly facilitator: FakeFacilitator;
  readonly scheduler: FakeScheduler;
  readonly notes: string[];
  readonly probes: Probes;
  readonly stateReads: { count: number };
  close(): Promise<void>;
}

const ws = createWorkspace();
const rigs: Rig[] = [];
afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close().catch(() => undefined);
  await ws.cleanup();
});

function evidenceConfigOf(config: MainnetRuntimeConfig) {
  const { rpcUrlEnv: _unused, ...rest } = config.inboundEvidence;
  return rest;
}

async function build(world: World, config: MainnetRuntimeConfig, journal: MainnetJournal, witness: { maxOrdersPerPass?: number } = {}, initial: Probes = {}): Promise<Rig> {
  const handover = config.router.handover;
  const profile = handover.profiles[0]!;
  const store = await IntentStore.load(journal);
  // 配備の合成と同じく、予算の上限を store に置く（タスク P-T8）。
  store.setMarkedLimits(approvedHandoverLimitsOfConfig(handover));
  store.setLiveOutboundSigner(world.kit.address);
  const ledger = await QuoteLedger.open({ dir: handoverLedgerDirOf(config.journalPath), now: Date.now, retentionDays: handover.limits.ledgerRetentionDays, isPromoted: (quoteId) => store.byQuoteId(quoteId) !== undefined });
  const budget = Budget.loadHandover(handover.budget, journal);
  const vault = createHandoverVault({ dir: handover.vaultDir, maxStoredCredentials: handover.maxStoredCredentials, maxStoredBytes: handover.maxStoredBytes, now: Date.now });
  const gate = new DynamicGate({ limits: handover.limits, now: Date.now });
  const facilitator = new FakeFacilitator(world);
  const outbound = createHandoverX402Rail(world.kit.capability, { profiles: [profile], transport: NO_NETWORK, requireAuthorizationRecord: true });
  const notes: string[] = [];
  const probes: Probes = { ...initial };
  const stateReads = { count: 0 };
  const real = new EvmEvidenceReader({ config: evidenceConfigOf(config), shape: SHAPE, transport: world.stub.transport(), now: () => world.clock.ms, wallClockMs: () => (world.readerWall === "wall" ? world.wall.ms : Number(world.chain.head().timestamp) * 1000) });
  const reader: EvidenceReader = {
    identity: real.identity,
    startupCheck: (deadlineAt) => real.startupCheck(deadlineAt),
    readAnchor: (kind, deadlineAt) => real.readAnchor(kind, deadlineAt),
    readCanonicalBlock: async (request) => probes.canonicalInstead?.(request) ?? real.readCanonicalBlock(request),
    observeTransaction: async (request) => probes.observeInstead?.(request) ?? real.observeTransaction(request),
    readImplementation: (request) => real.readImplementation(request),
    readAuthorizationState: async (request) => {
      stateReads.count += 1;
      await probes.beforeState?.(request);
      return probes.stateInstead?.() ?? real.readAuthorizationState(request);
    },
    searchAuthorizationEvents: async (request) => probes.searchInstead?.(request) ?? real.searchAuthorizationEvents(request),
  };
  const scheduler = new FakeScheduler();
  const e = config.inboundEvidence;
  const core = createHandoverCore({
    handover,
    canonicalBaseUrl: "https://router.example",
    refundsManual: true,
    store,
    budget,
    ledger,
    vault,
    gate,
    inbound: { [profile.profileId]: { rail: facilitator, maxTimeoutSeconds: 60 } },
    outbound,
    now: () => world.wall.ms,
    nextPaymentId: () => `pay-${randomBytes(6).toString("hex")}`,
    note: (message) => notes.push(message),
    hooksForTest: { stop: (point, paymentId) => probes.stop?.(point, paymentId) },
    evidence: {
      reader,
      deploymentId: config.router.deploymentId,
      settings: { confirmations: e.confirmations, logWindowBlocks: e.logWindowBlocks, witnessLogWindowBlocks: e.witnessLogWindowBlocks, pollMs: e.pollMs, budgetMs: e.budgetMs, searchReserveMs: e.searchReserveMs, expectedImplementation: e.expectedImplementation },
      monotonicNow: () => world.clock.ms,
      sleep: async (ms: number) => {
        world.clock.ms += ms;
      },
      witness: { scheduler, intervalMs: 1_000, maxBackoffMs: 8_000, escalatedIntervalMs: 60_000, ...witness },
      timing: RIG_TIMING,
    },
  }) as HandoverCore & HandoverInclusionWitness;
  await core.reconcile();
  await core.recoverObservations();
  let closed = false;
  const rig: Rig = {
    world,
    config,
    journal,
    store,
    core,
    facilitator,
    scheduler,
    notes,
    probes,
    stateReads,
    close: async () => {
      if (closed) return;
      closed = true;
      await core.close();
      await ledger.close();
      await journal.close();
    },
  };
  rigs.push(rig);
  return rig;
}

async function start(world: World = newWorld(), witness: { maxOrdersPerPass?: number } = {}): Promise<Rig> {
  const files = await ws.fresh();
  return build(world, files.config, files.journal, witness);
}

async function restart(rig: Rig, initial: Probes = {}): Promise<Rig> {
  await rig.close();
  return build(rig.world, rig.config, await ws.open(rig.config), {}, initial);
}

const orderInput = (n: number) => ({ principalId: "buyer", pay: "usdc", order: hex(`order-value-${n}`), url: URL_A });

async function openOrder(rig: Rig, n: number): Promise<HandoverOrderCreated> {
  const result = await rig.core.open(orderInput(n));
  if (result.kind !== "created") throw new Error(`order ${n} was not created`);
  return result;
}

const credentialFor = (rig: Rig, created: HandoverOrderCreated, n: number): HandoverPresented => presentedFor(created.offer, rig.world.wall.ms, { from: fromOf(n), nonce: nonceOf(n) });

/** 束縛の行だけを残して、買い手の要求が消えた注文（「束縛して放棄」）。 */
async function boundAndAbandoned(rig: Rig, n: number): Promise<{ readonly paymentId: string; readonly presented: HandoverPresented }> {
  const created = await openOrder(rig, n);
  const presented = credentialFor(rig, created, n);
  rig.probes.stop = (point) => {
    if (point === "purchase_after_bound") throw new Crash(point);
  };
  await rig.core.purchase({ ...orderInput(n), presented }).catch((error: unknown) => {
    if (!(error instanceof Crash)) throw error;
  });
  delete rig.probes.stop;
  expect(eventsOf(rig, created.paymentId)).toEqual(["created", "source_credential_bound"]);
  return { paymentId: created.paymentId, presented };
}

async function bought(rig: Rig, n: number): Promise<{ readonly paymentId: string; readonly presented: HandoverPresented }> {
  const created = await openOrder(rig, n);
  const presented = credentialFor(rig, created, n);
  const result = await rig.core.purchase({ ...orderInput(n), presented });
  expect(result.kind).toBe("issued");
  return { paymentId: created.paymentId, presented };
}

/** 完全で何も無い探索（固定があればその block、無ければ頭で答える。範囲は 0 から）。 */
function emptySearchAt(rig: Rig): (request: Parameters<EvidenceReader["searchAuthorizationEvents"]>[0]) => SearchResult {
  return (request) => {
    const end = request.pin === undefined ? rig.world.chain.head() : rig.world.chain.at(request.pin.number)!;
    return { kind: "search", complete: true, anchor: { kind: request.pin === undefined ? "latest" : "finalized", number: end.number, hash: end.hash, parentHash: end.parentHash, timestamp: end.timestamp }, fromBlock: 0n, toBlock: end.number, hints: [] } as unknown as SearchResult;
  };
}

/**
 * 壁の時計を `validBefore`・`acceptBy`・受信の offer の期限の後へ進める。chain の時刻も、壁の時計との間を保ったまま進める（chain は壁の時計より
 * 前から始まる: P-T6。前の期限はどれも過ぎる。時刻の飛んだ block の上に、確定の印が届くだけの block を積む）。
 */
function pastDeadlines(world: World): void {
  world.wall.ms += 3_600_000;
  ageChain(world);
}

/** chain の時刻を、壁の時計より `CHAIN_LEAD_SECONDS` 前（`at` があればその秒）まで進める（既に後ろなら何もしない）。 */
function ageChain(world: World, at: bigint = BigInt(Math.floor(world.wall.ms / 1000)) - CHAIN_LEAD_SECONDS): void {
  if (world.chain.head().timestamp >= at) return;
  world.chain.mine({ timestamp: at });
  world.chain.mineMany(15);
  settleTags(world.chain);
}

const recordsOf = (rig: Rig, paymentId?: string): JournalRecord[] => rig.journal.records.filter((record) => paymentId === undefined || record.paymentId === paymentId);
const eventsOf = (rig: Rig, paymentId?: string): string[] => recordsOf(rig, paymentId).map((record) => record.event);
const rowOf = (rig: Rig, paymentId: string, event: string): Record<string, unknown> | undefined => recordsOf(rig, paymentId).find((record) => record.event === event)?.patch as Record<string, unknown> | undefined;
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v)) ?? "null");

/** 動いている store が、今ある行だけからの再生と同じ（注文・記録・述語・見せ方・返金の候補）。 */
function expectRuntimeEqualsReplay(rig: Rig): void {
  const ids = [...new Set(rig.journal.records.map((record) => record.paymentId))].filter((id) => id !== DEPLOYMENT_ROW_ID);
  const replay = IntentStore.replayMarked(rig.journal.records);
  const stateOf = (store: IntentStore): unknown =>
    plain({
      halted: store.markedHalted,
      orders: ids.map((id) => [store.byPaymentId(id), store.markedOrderOf(id), store.issuanceBlockersFor(id)?.filter((b) => b !== "recovery_pending"), store.sourceDisclosureFor(id)]),
      refunds: store.refundCandidates(refundEnvOf(undefined)),
    });
  expect(stateOf(rig.store)).toEqual(stateOf(replay));
}

/** 返金の候補のうち、その注文の受信の支払い（取り込みの hash で 1 つ）。 */
/** 束縛した払った者へ全額を返す、形の正しい返金の予定（版の印は P-T5d まで `legacy` の根拠で通す）。 */
function validPlanOf(rig: Rig, paymentId: string, presented: HandoverPresented, txHash: string, network: string, inboundKey: string) {
  const intent = rig.store.byPaymentId(paymentId)!;
  const found = rig.world.chain.findTx(txHash)!;
  return {
    inboundKey,
    paymentId,
    to: presented.authorization.from,
    amount: presented.authorization.value,
    asset: intent.source.asset,
    network,
    reason: "paid_not_issued",
    evidence: {
      inbound: { block: { number: found.block.number.toString(), hash: found.block.hash }, amount: presented.authorization.value, payTo: presented.authorization.to, tx: txHash },
      legacy: { basis: "synthetic" },
    },
  };
}

const refundCandidatesOf = (store: IntentStore, paymentId: string) => store.refundCandidates(refundEnvOf(undefined)).filter((candidate) => candidate.paymentIds.includes(paymentId));

// ───────────────────────── 試験

describe("(B) 束縛だけの注文の見届け", () => {
  test("bound and abandoned: 束縛の後に買い手が自分で払った（Router は決済していない）→ paid_finalized → 閉じる。返金の事実は 1 度だけ、発行しない", async () => {
    const rig = await start();
    const { paymentId, presented } = await boundAndAbandoned(rig, 1);
    // 第三者が authorization を使う（Router の facilitator を通らない）。
    const tx = paymentTx(authorizationOfPresented(presented), "third-party");
    include(rig.world, tx);
    // 壁の時計が `validBefore` の前は、chain を読みに行かない（前の絞り込み）。
    expect((await rig.core.witnessPass()).examined).toBe(0);
    pastDeadlines(rig.world);
    const pass = await rig.core.witnessPass();
    expect(pass).toMatchObject({ examined: 1, progressed: 1, open: 0, halted: false });
    expect(eventsOf(rig, paymentId)).toEqual(["created", "source_credential_bound", "source_reconciled", "handover_closed"]);
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "paid_finalized", inclusion: { txRef: tx.hash } });
    expect(rowOf(rig, paymentId, "handover_closed")).toEqual({ reason: "reconciled_without_settlement" });
    expect(rig.store.sourceDisclosureFor(paymentId)).toBe("paid_not_issued");
    expect(refundCandidatesOf(rig.store, paymentId)).toHaveLength(1);
    expect(rig.facilitator.settleCalls).toBe(0);
    expectRuntimeEqualsReplay(rig);
    // 2 回目の巡回は何も書かない（決着は 1 度だけ）。
    const rows = rig.journal.records.length;
    await rig.core.witnessPass();
    expect(rig.journal.records.length).toBe(rows);
    // 再起動をまたいでも、返金の事実は 1 つ（再生と追記は同じ 1 か所から作る）。
    const again = await restart(rig);
    expect(refundCandidatesOf(again.store, paymentId)).toHaveLength(1);
    expectRuntimeEqualsReplay(again);
  });

  test("買い手に見せる状態: 確定した支払いだけ → paid_no_credential、使われずに閉じた → payment_not_completed。成功の PAYMENT-RESPONSE は無い", async () => {
    const rig = await start();
    const paid = await boundAndAbandoned(rig, 1);
    const unused = await boundAndAbandoned(rig, 2);
    include(rig.world, paymentTx(authorizationOfPresented(paid.presented), "third-party"));
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    const paidState = await rig.core.retrieve(orderInput(1));
    expect(paidState.kind).toBe("paid_no_credential");
    const unusedState = await rig.core.retrieve(orderInput(2));
    expect(unusedState).toMatchObject({ kind: "payment_not_completed", reason: "reconciled_without_settlement" });
    for (const state of [paidState, unusedState]) {
      const response = handoverResponseOf(state as HandoverPurchaseResult);
      expect(Object.keys(response.headers ?? {}).map((name) => name.toLowerCase())).not.toContain("payment-response");
      expect((response.body as Record<string, unknown>)["source"]).toBeUndefined();
    }
    void unused;
  });

  test("no issue after paid_finalized: 発行の述語が止め、同じ credential の出し直しは決済も署名もしない", async () => {
    const rig = await start();
    const { paymentId, presented } = await boundAndAbandoned(rig, 1);
    include(rig.world, paymentTx(authorizationOfPresented(presented), "third-party"));
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    expect(rig.store.markedOrderOf(paymentId)?.reconciled).toBe("paid_finalized");
    expect(rig.store.issuanceBlockersFor(paymentId)).toContain("reconciled_paid_finalized");
    expect((rig.store.markedIssuanceQueue() ?? []).some((work) => work.paymentId === paymentId)).toBe(false);
    const keyCalls = rig.world.kit.calls();
    const retried = await rig.core.purchase({ ...orderInput(1), presented });
    expect(retried.kind).not.toBe("issued");
    expect(rig.world.kit.calls()).toBe(keyCalls);
    expect(rig.facilitator.settleCalls).toBe(0);
    expect(eventsOf(rig, paymentId).filter((event) => event.startsWith("handover_issu") || event === "handover_authorization")).toEqual([]);
  });

  test("使われずに期限が切れた → unused_after_expiry → 閉じる（決済していないと見せる）", async () => {
    const rig = await start();
    const { paymentId } = await boundAndAbandoned(rig, 1);
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "unused_after_expiry" });
    expect(rowOf(rig, paymentId, "handover_closed")).toEqual({ reason: "reconciled_without_settlement" });
    expect(rig.store.sourceDisclosureFor(paymentId)).toBe("not_settled");
    expect(refundCandidatesOf(rig.store, paymentId)).toHaveLength(0);
    expectRuntimeEqualsReplay(rig);
  });

  test("取り消された（AuthorizationCanceled だけの取引）→ canceled", async () => {
    const rig = await start();
    const { paymentId, presented } = await boundAndAbandoned(rig, 1);
    const tx = cancelTx(authorizationOfPresented(presented), "cancel");
    include(rig.world, tx);
    pastDeadlines(rig.world);
    // 取り消しの取引は探索で見つかる（`latest` の範囲の手がかり）。確定の anchor で観測し直してから書く。
    await rig.core.witnessPass();
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "canceled" });
    expect(rig.store.sourceDisclosureFor(paymentId)).toBe("not_settled");
    expectRuntimeEqualsReplay(rig);
  });

  test("状態は使われたのに取引が見つからない → 格上げは 1 度だけ。運用者が取引を示すと確定の検査を通って決着する", async () => {
    const rig = await start();
    const { paymentId, presented } = await boundAndAbandoned(rig, 1);
    const tx = paymentTx(authorizationOfPresented(presented), "outside-window");
    include(rig.world, tx);
    pastDeadlines(rig.world);
    // 探索の範囲の外（完全な探索で何も無い。固定された確定の block で答える）。
    rig.probes.searchInstead = emptySearchAt(rig);
    await rig.core.witnessPass();
    expect(rowOf(rig, paymentId, "source_reconcile_escalated")).toEqual({ reason: "search_not_found" });
    // 記録 §6 の表（`sourceDisclosureOf`）のまま: Router が決済していない束縛だけの注文は、格上げ中も「決済していない」。
    expect(rig.store.sourceDisclosureFor(paymentId)).toBe("not_settled");
    // 格上げの注文は低い頻度で読み続ける（すぐ次の巡回では見ない）。2 度目の格上げの行は書かない。
    rig.world.clock.ms += 1_000;
    await rig.core.witnessPass();
    expect(eventsOf(rig, paymentId).filter((event) => event === "source_reconcile_escalated")).toHaveLength(1);
    rig.world.clock.ms += 60_000;
    await rig.core.witnessPass();
    expect(eventsOf(rig, paymentId).filter((event) => event === "source_reconcile_escalated")).toHaveLength(1);
    // 2 度目を書こうとしない（reducer に断られる書き込みを試みない）。
    expect(rig.notes.filter((note) => note.includes("could not journal"))).toEqual([]);
    // 形の違う hash は断る（何も読まない）。
    expect(await rig.core.resolveWithTransaction(paymentId, "0xABC")).toEqual({ ok: false, code: "invalid" });
    expect(await rig.core.resolveWithTransaction("pay-unknown", tx.hash)).toEqual({ ok: false, code: "not_found" });
    // 関係の無い取引を示しても書かない。
    const unrelated = await rig.core.resolveWithTransaction(paymentId, hashOf("tx:nothing"));
    expect(unrelated.ok).toBe(true);
    expect(rig.store.markedOrderOf(paymentId)?.reconciled).toBeUndefined();
    const resolved = await rig.core.resolveWithTransaction(paymentId, tx.hash);
    expect(resolved).toEqual({ ok: true, outcome: "reconciled" });
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "paid_finalized", inclusion: { txRef: tx.hash } });
    // 監査の跡: 運用者の操作と結果の語（hash は出さない）。
    expect(rig.notes.some((note) => note.includes("operator resolution") && note.includes(paymentId))).toBe(true);
    expect(rig.notes.some((note) => note.includes(tx.hash))).toBe(false);
    expectRuntimeEqualsReplay(rig);
  });

  test("読めない（まだ）は何も書かず、格上げにも閉じる理由にもしない。後回しは倍々で頭打ち", async () => {
    const rig = await start();
    const { paymentId } = await boundAndAbandoned(rig, 1);
    pastDeadlines(rig.world);
    rig.probes.stateInstead = () => ({ kind: "not_yet", reason: "rpc_timeout" });
    const rows = rig.journal.records.length;
    expect((await rig.core.witnessPass()).examined).toBe(1);
    expect(rig.journal.records.length).toBe(rows + 1);
    // 書いたのは閉じる行だけ（期限で閉じる: 決着とは独立）。決着・格上げは書かない。
    expect(eventsOf(rig, paymentId)).toEqual(["created", "source_credential_bound", "handover_closed"]);
    expect(rowOf(rig, paymentId, "handover_closed")).toEqual({ reason: "expired_unsettled" });
    // 閉じる行を書いた巡回は「進んだ」: 次の巡回ですぐ見る。進まなかった後は、後回し 2s（1s×2^1）、4s、8s（頭打ち）。
    expect((await rig.core.witnessPass())).toMatchObject({ examined: 1, progressed: 0 });
    rig.world.clock.ms += 1_000;
    expect((await rig.core.witnessPass()).examined).toBe(0);
    rig.world.clock.ms += 1_500;
    expect((await rig.core.witnessPass()).examined).toBe(1);
    rig.world.clock.ms += 3_000;
    expect((await rig.core.witnessPass()).examined).toBe(0);
    rig.world.clock.ms += 1_500;
    expect((await rig.core.witnessPass()).examined).toBe(1);
    for (let i = 0; i < 4; i += 1) {
      rig.world.clock.ms += 8_000;
      expect((await rig.core.witnessPass()).examined).toBe(1);
    }
    expect(rig.journal.records.length).toBe(rows + 1);
    // 読めるようになったら決着する（閉じた注文も見届けは続く）。
    delete rig.probes.stateInstead;
    rig.world.clock.ms += 8_000;
    await rig.core.witnessPass();
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "unused_after_expiry" });
    expectRuntimeEqualsReplay(rig);
  });

  test("前提の崩れ（X）→ 停止（柵 → 印 → 行）。巡回はそこで終わる", async () => {
    const rig = await start();
    const { paymentId } = await boundAndAbandoned(rig, 1);
    pastDeadlines(rig.world);
    const head = rig.world.chain.head();
    rig.probes.stateInstead = () => ({ kind: "assumption_broken", break: { cause: "implementation_malformed", block: { number: head.number, hash: head.hash } } }) as unknown as AuthorizationStateResult;
    const pass = await rig.core.witnessPass();
    expect(pass.halted).toBe(true);
    expect(eventsOf(rig, DEPLOYMENT_ROW_ID)).toContain("deployment_halted");
    expect(existsSync(haltMarkerPathOf(rig.config.checkpointPath))).toBe(true);
    expect(rig.store.markedOrderOf(paymentId)?.reconciled).toBeUndefined();
  });

  test("配備の停止の間も、ふつうの見届けは続く（読むだけの決着・閉じる行）。停止の間に崩れをもう一度見ても、2 つ目の停止の行は書かない", async () => {
    const rig = await start();
    const first = await boundAndAbandoned(rig, 1);
    const second = await boundAndAbandoned(rig, 2);
    const third = await boundAndAbandoned(rig, 3);
    pastDeadlines(rig.world);
    const head = rig.world.chain.head();
    const broken = (): AuthorizationStateResult => ({ kind: "assumption_broken", break: { cause: "implementation_malformed", block: { number: head.number, hash: head.hash } } }) as unknown as AuthorizationStateResult;
    // 崩れは、その時に読んでいる注文が `breaking` の時だけ見える。
    let reading = "";
    let breaking = new Set<string>([first.paymentId, second.paymentId, third.paymentId].map((id) => rig.store.markedOrderOf(id)!.bound!.nonce));
    rig.probes.beforeState = (request) => {
      reading = request.binding.nonce;
    };
    rig.probes.stateInstead = () => (breaking.has(reading) ? broken() : undefined);
    expect((await rig.core.witnessPass()).halted).toBe(true);
    expect(eventsOf(rig, DEPLOYMENT_ROW_ID).filter((event) => event === "deployment_halted")).toHaveLength(1);
    // 停止の間: 注文 1・2 は読める。巡回は決着させて閉じる（決済・発行は止まったまま）。注文 3 はもう一度崩れを見る。
    breaking = new Set([rig.store.markedOrderOf(third.paymentId)!.bound!.nonce]);
    for (let pass = 0; pass < 3; pass += 1) {
      rig.world.clock.ms += 600_000;
      await rig.core.witnessPass();
    }
    expect(rig.store.markedHalted).toBe(true);
    for (const { paymentId } of [first, second]) expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "unused_after_expiry" });
    expect(rig.store.markedOrderOf(third.paymentId)?.reconciled).toBeUndefined();
    expect(eventsOf(rig, DEPLOYMENT_ROW_ID).filter((event) => event === "deployment_halted")).toHaveLength(1);
  });

  test("閉じる行の前に落ちた paid_finalized（閉じる行が書けない）: 発行の述語は決着だけで止める。出し直しは決済も署名もしない", async () => {
    const rig = await start();
    const { paymentId, presented } = await boundAndAbandoned(rig, 1);
    include(rig.world, paymentTx(authorizationOfPresented(presented), "third-party"));
    pastDeadlines(rig.world);
    const append = rig.store.append.bind(rig.store);
    rig.store.append = (async (id: string, event: string, patch: Record<string, unknown>) => {
      if (event === "handover_closed") throw new Error("closing row sabotaged");
      return append(id, event, patch as never);
    }) as typeof rig.store.append;
    await rig.core.witnessPass().catch(() => undefined);
    expect(eventsOf(rig, paymentId)).toEqual(["created", "source_credential_bound", "source_reconciled"]);
    expect(rig.store.issuanceBlockersFor(paymentId)).toContain("reconciled_paid_finalized");
    const keyCalls = rig.world.kit.calls();
    expect((await rig.core.purchase({ ...orderInput(1), presented })).kind).not.toBe("issued");
    expect(rig.world.kit.calls()).toBe(keyCalls);
    expect(rig.facilitator.settleCalls).toBe(0);
    expect(eventsOf(rig, paymentId).filter((event) => event === "source_pending" || event.startsWith("handover_issu") || event === "handover_authorization")).toEqual([]);
  });

  test("拒まれた支払い（verify が拒んだ `source_failed`）の後に第三者が authorization を使った → paid_finalized。発行しない、返金の事実は 1 つ", async () => {
    const rig = await start();
    const created = await openOrder(rig, 1);
    const presented = credentialFor(rig, created, 1);
    rig.facilitator.verify = async () => {
      rig.facilitator.verifyCalls += 1;
      return { isValid: false, invalidReason: "invalid_signature" } as unknown as InboundVerifyResult;
    };
    expect((await rig.core.purchase({ ...orderInput(1), presented })).kind).not.toBe("issued");
    expect(eventsOf(rig, created.paymentId)).toContain("source_failed");
    include(rig.world, paymentTx(authorizationOfPresented(presented), "third-party"));
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    expect(rowOf(rig, created.paymentId, "source_reconciled")).toMatchObject({ outcome: "paid_finalized" });
    expect(rig.store.issuanceBlockersFor(created.paymentId)).toContain("reconciled_paid_finalized");
    expect(refundCandidatesOf(rig.store, created.paymentId)).toHaveLength(1);
    expect(rig.facilitator.settleCalls).toBe(0);
    expectRuntimeEqualsReplay(rig);
  });

  // R-k must-fix 1（§8 A50）: 拒否の応答に、実は支払いだった取引の hash が付いて来た（食い違う応答）。
  test("拒否の応答に本物の支払いの hash（食い違い）→ `unknown`。確定の後の見届けで `paid_finalized`。発行も 2 回目の settle も無い（出し直しても）", async () => {
    const rig = await start();
    const created = await openOrder(rig, 1);
    const presented = credentialFor(rig, created, 1);
    let paidHash = "";
    const original = rig.facilitator.profile;
    (rig.facilitator as unknown as { profile: unknown }).profile = Object.freeze({
      version: 1 as const,
      verify: original.verify,
      async settle(offer: InboundOffer, credential: PaymentCredential) {
        rig.facilitator.settleCalls += 1;
        const tx = paymentTx(credential.payload["authorization"] as Authorization, "rejected-but-paid");
        include(rig.world, tx);
        paidHash = tx.hash;
        // 一覧の拒否の理由（400）だが、送った取引の hash が付いている: 表の「失敗の応答に hash」→ 不明。
        return { status: 400, body: { success: false, errorReason: "invalid_payment", network: offer.network, transaction: tx.hash, payer: (credential.payload["authorization"] as Authorization).from } };
      },
    });
    const keyCallsBefore = rig.world.kit.calls();
    expect((await rig.core.purchase({ ...orderInput(1), presented })).kind).not.toBe("issued");
    expect(rowOf(rig, created.paymentId, "unknown")).toMatchObject({ outcome: "none", reason: "source_settle_unknown" });
    expect(eventsOf(rig, created.paymentId)).not.toContain("source_failed");
    expect(paidHash).not.toBe("");
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    expect(rowOf(rig, created.paymentId, "source_reconciled")).toMatchObject({ outcome: "paid_finalized", inclusion: { txRef: paidHash } });
    expect(rig.store.issuanceBlockersFor(created.paymentId)).toContain("reconciled_paid_finalized");
    // 出し直し: 決済も署名もしない。
    expect((await rig.core.purchase({ ...orderInput(1), presented })).kind).not.toBe("issued");
    expect(rig.facilitator.settleCalls).toBe(1);
    expect(rig.world.kit.calls()).toBe(keyCallsBefore);
    expect(eventsOf(rig, created.paymentId).filter((event) => event.startsWith("handover_issu") || event === "handover_authorization")).toEqual([]);
    expectRuntimeEqualsReplay(rig);
  });

  test("探索の窓より古い取り込み（窓の外で使われた）: 完全な探索で見つからず、状態は使われた → 格上げ（paid_finalized にも期限切れにもしない）", async () => {
    const rig = await start();
    const { paymentId, presented } = await boundAndAbandoned(rig, 1);
    // 見届けの探索の幅（12,000 block。P-T13b の 3d）より古い。
    include(rig.world, paymentTx(authorizationOfPresented(presented), "old"), Number(rig.config.inboundEvidence.witnessLogWindowBlocks) + 100);
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    expect(rowOf(rig, paymentId, "source_reconcile_escalated")).toEqual({ reason: "search_not_found" });
    expect(rig.store.markedOrderOf(paymentId)?.reconciled).toBeUndefined();
    expect(rig.store.sourceDisclosureFor(paymentId)).toBe("not_settled");
  });

  test("見届けの探索に、狭い範囲（2,000）だけを「完全」と答える読み手: 範囲の不足として、決着を書かない（P-T13b の 3d の、core の側の確かめ）", async () => {
    const rig = await start();
    const { paymentId, presented } = await boundAndAbandoned(rig, 1);
    include(rig.world, paymentTx(authorizationOfPresented(presented), "narrow-answer"));
    pastDeadlines(rig.world);
    const windows: unknown[] = [];
    const covering = (blocks: bigint) => (request: Parameters<EvidenceReader["searchAuthorizationEvents"]>[0]): SearchResult | undefined => {
      windows.push(request.window);
      if (request.pin === undefined) return undefined;
      const end = rig.world.chain.at(request.pin.number)!;
      const anchor = { kind: "finalized", number: end.number, hash: end.hash, parentHash: end.parentHash, timestamp: end.timestamp };
      return { kind: "search", complete: true, anchor, fromBlock: end.number > blocks ? end.number - blocks : 0n, toBlock: end.number, hints: [] } as unknown as SearchResult;
    };
    const rows = eventsOf(rig, paymentId).length;
    rig.probes.searchInstead = covering(2_000n);
    await rig.core.witnessPass();
    expect(windows).toContain("witness");
    // 範囲の不足は「まだ」: 決着（`source_reconciled`）も格上げも書かない（書くのは、行だけで決まる閉じる行だけ）。
    expect(eventsOf(rig, paymentId).slice(rows)).toEqual(["handover_closed"]);
    // 対照: 見届けの幅（12,000）を覆う答えなら、完全な探索として扱う（状態は使われた・取引は無い → 格上げ）。
    rig.probes.searchInstead = covering(12_000n);
    await rig.core.witnessPass();
    expect(rowOf(rig, paymentId, "source_reconcile_escalated")).toEqual({ reason: "search_not_found" });
  });

  test("候補の取り込みの block の読み取りが大きすぎる（上限越え）: 見届けは「まだ」のまま。決着も格上げも書かない（何度読んでも）", async () => {
    const rig = await start();
    const { paymentId, presented } = await boundAndAbandoned(rig, 1);
    const tx = paymentTx(authorizationOfPresented(presented), "oversized");
    include(rig.world, tx);
    pastDeadlines(rig.world);
    const block = rig.world.chain.findTx(tx.hash)!.block;
    let padded = 0;
    rig.world.stub.decorate = (call, result) => {
      const filter = (call.params as { blockHash?: unknown }[])[0];
      if (call.method !== "eth_getLogs" || filter?.blockHash !== block.hash) return result;
      padded += 1;
      return (result as Record<string, unknown>[]).map((log) => ({ ...log, padding: "f".repeat(1_200_000) }));
    };
    const rows = eventsOf(rig, paymentId).length;
    await rig.core.witnessPass();
    await rig.core.witnessPass();
    expect(padded).toBeGreaterThan(0);
    const added = eventsOf(rig, paymentId).slice(rows);
    expect(added).not.toContain("source_reconciled");
    expect(added).not.toContain("source_reconcile_escalated");
    expect(rig.store.markedOrderOf(paymentId)?.reconciled).toBeUndefined();
  });

  test("決済の探索の窓（2,000）より古く、見届けの幅（12,000）の内の取り込み: 見届けが見つける（格上げにしない。P-T13b の 3d）", async () => {
    const rig = await start();
    expect([rig.config.inboundEvidence.logWindowBlocks, rig.config.inboundEvidence.witnessLogWindowBlocks]).toEqual([2_000, 12_000]);
    const { paymentId, presented } = await boundAndAbandoned(rig, 1);
    include(rig.world, paymentTx(authorizationOfPresented(presented), "old"), 2_100);
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    expect(eventsOf(rig, paymentId)).not.toContain("source_reconcile_escalated");
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "paid_finalized" });
    expect(rig.store.issuanceBlockersFor(paymentId)).toContain("reconciled_paid_finalized");
    expectRuntimeEqualsReplay(rig);
  });
});

describe("(A) 決済した注文の確定と、回復の組 (b) の縮み", () => {
  /** 受け付けの後に落ち、起動の確かめ直しが「支払いは無い」と書いた注文（`unknown`。受け付けの hash T は chain に載らなかった）。 */
  async function acknowledgedNeverLanded(): Promise<{ readonly rig: Rig; readonly paymentId: string; readonly presented: HandoverPresented; readonly t: string }> {
    const first = await start();
    const created = await openOrder(first, 1);
    const presented = credentialFor(first, created, 1);
    first.facilitator.withholds = true;
    first.probes.stop = (point) => {
      if (point === "purchase_after_acknowledged") throw new Crash(point);
    };
    await first.core.purchase({ ...orderInput(1), presented }).catch((error: unknown) => {
      if (!(error instanceof Crash)) throw error;
    });
    const rig = await restart(first);
    expect(eventsOf(rig, created.paymentId).slice(-2)).toEqual(["source_acknowledged", "unknown"]);
    expect(rig.store.recoveryPending).toBe(false);
    const a = authorizationOfPresented(presented);
    return { rig, paymentId: created.paymentId, presented, t: paymentTx(a, `pay:${a.nonce}`).hash };
  }
  const settleLater = (rig: Rig): void => {
    pastDeadlines(rig.world);
    rig.world.clock.ms += 60_000;
  };
  const boundPayerOf = (presented: HandoverPresented): string => authorizationOfPresented(presented).from.toLowerCase();

  test("受け付けの hash T が載らず、別の取引 T′ がその authorization を使った（状態は使われた・探索は完全・b は T′ だけ）→ T′ から paid_finalized。返金の事実は束縛した払った者", async () => {
    const { rig, paymentId, presented } = await acknowledgedNeverLanded();
    const used = paymentTx(authorizationOfPresented(presented), "later");
    include(rig.world, used);
    settleLater(rig);
    await rig.core.witnessPass();
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "paid_finalized", inclusion: { txRef: used.hash } });
    expect(eventsOf(rig, paymentId)).not.toContain("source_settled");
    expect(rig.store.issuanceBlockersFor(paymentId)).toContain("reconciled_paid_finalized");
    expect(refundCandidatesOf(rig.store, paymentId)[0]?.payer?.toLowerCase()).toBe(boundPayerOf(presented));
    expectRuntimeEqualsReplay(rig);
    const again = await restart(rig);
    expect(again.store.recoveryPending).toBe(false);
  });

  test("同じ形で、次の起動の確かめ直し（回復の柵の (c)）が決着させ、柵が下りる", async () => {
    const { rig, paymentId, presented } = await acknowledgedNeverLanded();
    include(rig.world, paymentTx(authorizationOfPresented(presented), "later"));
    settleLater(rig);
    const again = await restart(rig);
    // 巡回を走らせていない: 決着は起動の確かめ直しが書いた。
    expect(rowOf(again, paymentId, "source_reconciled")).toMatchObject({ outcome: "paid_finalized" });
    expect(again.store.recoveryPending).toBe(false);
    expect((await again.core.open(orderInput(5))).kind).toBe("created");
  });

  test("同じ形で、運用者が T′ を示す（resolveWithTransaction）→ 同じ 1 か所の決まりで paid_finalized", async () => {
    const { rig, paymentId, presented } = await acknowledgedNeverLanded();
    const used = paymentTx(authorizationOfPresented(presented), "later");
    include(rig.world, used);
    settleLater(rig);
    expect(await rig.core.resolveWithTransaction(paymentId, used.hash)).toEqual({ ok: true, outcome: "reconciled" });
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "paid_finalized", inclusion: { txRef: used.hash } });
  });

  test("運用者の操作で格上げを見たが、格上げの行が書けない → escalated と答えず journal_failed。書ければ escalated（P-T5c の 4 回目のレビュー）", async () => {
    // 状態は使われたのに、完全な探索に何も無い（格上げ `search_not_found`）。運用者が示すのは、この注文と無関係な取引。
    const rig = await start();
    const { paymentId, presented } = await boundAndAbandoned(rig, 1);
    const tx = paymentTx(authorizationOfPresented(presented), "outside-window-operator");
    include(rig.world, tx);
    pastDeadlines(rig.world);
    rig.probes.searchInstead = emptySearchAt(rig);
    const used = { hash: fillerTx(tx.hash).hash };
    const append = rig.store.append.bind(rig.store);
    const spy = vi.spyOn(rig.store, "append").mockImplementation(async (id, event, patch) => {
      if (event === "source_reconcile_escalated") throw new Error("the row could not be journaled");
      return append(id, event, patch);
    });
    expect(await rig.core.resolveWithTransaction(paymentId, used.hash)).toEqual({ ok: false, code: "journal_failed" });
    expect(eventsOf(rig, paymentId)).not.toContain("source_reconcile_escalated");
    spy.mockRestore();
    expect(await rig.core.resolveWithTransaction(paymentId, used.hash)).toEqual({ ok: true, outcome: "escalated" });
    expect(eventsOf(rig, paymentId)).toContain("source_reconcile_escalated");
  });

  test("対照: 状態は使われた・T′ もあるが探索が不完全 → まだ（何も書かない）", async () => {
    const { rig, paymentId, presented } = await acknowledgedNeverLanded();
    include(rig.world, paymentTx(authorizationOfPresented(presented), "later"));
    settleLater(rig);
    rig.probes.searchInstead = () => ({ kind: "search", complete: false, reason: "rpc_unavailable", hints: [] }) as unknown as SearchResult;
    const rows = rig.journal.records.length;
    await rig.core.witnessPass();
    expect(rig.journal.records.length).toBe(rows);
    expect(rig.store.markedOrderOf(paymentId)?.reconciled).toBeUndefined();
  });

  test("対照: T′ が chain にあっても、確定の anchor の状態が「使われていない」と答えた（(1) だけが欠ける）→ 期限切れの道だけ（T′ から決めない）", async () => {
    const { rig, paymentId, presented } = await acknowledgedNeverLanded();
    include(rig.world, paymentTx(authorizationOfPresented(presented), "later"));
    settleLater(rig);
    const head = rig.world.chain.head();
    rig.probes.stateInstead = () => ({ kind: "observed", used: false, anchor: { kind: "finalized", number: head.number, hash: head.hash, timestamp: head.timestamp } }) as unknown as AuthorizationStateResult;
    await rig.core.witnessPass();
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "unused_after_expiry" });
  });

  test("対照: T′ の手がかりは返ったが、探索そのものは不完全（(2) だけが欠ける）→ まだ（T′ が b でも決めない）", async () => {
    const { rig, paymentId, presented } = await acknowledgedNeverLanded();
    const used = paymentTx(authorizationOfPresented(presented), "later");
    include(rig.world, used);
    settleLater(rig);
    const found = rig.world.chain.findTx(used.hash)!;
    const log = rig.world.chain.logsOf(found.block, found.index)[0]!;
    rig.probes.searchInstead = () => ({ kind: "search", complete: false, reason: "rpc_unavailable", hints: [{ kind: "hint", event: "used", transaction: used.hash, blockNumber: found.block.number, blockHash: found.block.hash, logIndex: Number(log["logIndex"]) }] }) as unknown as SearchResult;
    const rows = rig.journal.records.length;
    await rig.core.witnessPass();
    expect(rig.journal.records.length).toBe(rows);
    expect(rig.store.markedOrderOf(paymentId)?.reconciled).toBeUndefined();
  });

  test("対照: 状態は使われたが、T′ は別の nonce の use（この authorization の b が無い）→ まだ。金額の違う T′（同じ nonce）→ 受けない（まだ）", async () => {
    const otherNonce = await acknowledgedNeverLanded();
    const a = authorizationOfPresented(otherNonce.presented);
    // 状態だけはこの nonce を「使われた」にするが、log は別の nonce（探索に一致しない）。
    include(otherNonce.rig.world, { hash: hashOf("tx:other-nonce"), status: "0x1", logs: [usedLog(a.from.toLowerCase(), `0x${"ab".repeat(32)}`), transferLog(a.from.toLowerCase(), a.to.toLowerCase(), BigInt(a.value))], marksUsed: [[a.from.toLowerCase(), a.nonce.toLowerCase()]] });
    settleLater(otherNonce.rig);
    const rows = otherNonce.rig.journal.records.length;
    await otherNonce.rig.core.witnessPass();
    expect(otherNonce.rig.journal.records.length).toBe(rows);
    expect(otherNonce.rig.store.markedOrderOf(otherNonce.paymentId)?.reconciled).toBeUndefined();

    const otherAmount = await acknowledgedNeverLanded();
    const b = authorizationOfPresented(otherAmount.presented);
    include(otherAmount.rig.world, authorizationTx({ label: "short", from: b.from.toLowerCase(), to: b.to.toLowerCase(), value: BigInt(b.value) - 1n, nonce: b.nonce.toLowerCase() }));
    settleLater(otherAmount.rig);
    const before = otherAmount.rig.journal.records.length;
    await otherAmount.rig.core.witnessPass();
    // 金額の違う T′ は食い違い（a）で b ではない: (3) が欠けるので T の d は免じず、完全さの順のまま「まだ」（食い違いより先）。
    expect(otherAmount.rig.journal.records.length).toBe(before);
    expect(otherAmount.rig.store.markedOrderOf(otherAmount.paymentId)?.reconciled).toBeUndefined();
  });

  test("対照: 状態は使われていない・T も無い → 決済の確定にしない（期限切れの道だけ: unused_after_expiry）", async () => {
    const { rig, paymentId } = await acknowledgedNeverLanded();
    settleLater(rig);
    await rig.core.witnessPass();
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "unused_after_expiry" });
  });

  test("T は載ったが巻き戻った（use の無い失敗の receipt）+ T′ の b → 3 つが揃えば T′ で決まる。探索が不完全なら、まだ", async () => {
    for (const complete of [true, false]) {
      const { rig, paymentId, presented, t } = await acknowledgedNeverLanded();
      include(rig.world, { hash: t, status: "0x0", logs: [], marksUsed: [] });
      const used = paymentTx(authorizationOfPresented(presented), "later");
      include(rig.world, used);
      settleLater(rig);
      if (!complete) rig.probes.searchInstead = () => ({ kind: "search", complete: false, reason: "rpc_unavailable", hints: [] }) as unknown as SearchResult;
      await rig.core.witnessPass();
      if (complete) expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "paid_finalized", inclusion: { txRef: used.hash } });
      else expect(rig.store.markedOrderOf(paymentId)?.reconciled).toBeUndefined();
    }
  });

  test("発行した注文 → finalized。再起動の後、確かめ直しの対象 (b) から外れる", async () => {
    const rig = await start();
    const { paymentId } = await bought(rig, 1);
    expect(eventsOf(rig, paymentId)).toEqual([...HAPPY]);
    expect(rig.store.recoveryCandidates).toContain(paymentId);
    const pass = await rig.core.witnessPass();
    expect(pass.progressed).toBe(1);
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "finalized" });
    expect(rig.store.recoveryCandidates).not.toContain(paymentId);
    expect(rig.store.sourceDisclosureFor(paymentId)).toBe("settled_finalized");
    // 発行済みの注文は閉じない（閉じる行は予約の後には無い）。
    expect(eventsOf(rig, paymentId)).not.toContain("handover_closed");
    const again = await restart(rig);
    expect(again.store.openObservations).not.toContain(paymentId);
    expectRuntimeEqualsReplay(again);
  });

  test("受け付けだけで落ちた注文（回復の柵のもと）: 確かめ直しは巡回のたびに続け、払われていなければ見届けが決着させ、柵が下りる", async () => {
    const world = newWorld();
    const rig = await start(world);
    const created = await openOrder(rig, 1);
    const presented = credentialFor(rig, created, 1);
    // facilitator は受け付けたが取引を出さなかった（受け付けの後で落ちる）。
    rig.facilitator.withholds = true;
    rig.probes.stop = (point) => {
      if (point === "purchase_after_acknowledged") throw new Crash(point);
    };
    await rig.core.purchase({ ...orderInput(1), presented }).catch((error: unknown) => {
      if (!(error instanceof Crash)) throw error;
    });
    // 起動の確かめ直しは読めない（何も書かない）。柵が上がったまま。
    const unreadable: Probes = { observeInstead: () => ({ kind: "not_yet", reason: "rpc_error" }), searchInstead: () => ({ kind: "search", complete: false, reason: "rpc_unavailable", hints: [] }), stateInstead: () => ({ kind: "not_yet", reason: "rpc_error" }) };
    const again = await restart(rig, unreadable);
    expect(again.store.openObservations).toEqual([created.paymentId]);
    expect(eventsOf(again, created.paymentId).at(-1)).toBe("source_acknowledged");
    pastDeadlines(world);
    // 読めない間の巡回も、柵のもとの注文に行を書かない（確かめずに柵を下ろさない）。
    const rows = again.journal.records.length;
    await again.core.witnessPass();
    expect(again.journal.records.length).toBe(rows);
    expect(again.store.recoveryPending).toBe(true);
    // 買い手の authorization は別の取引で使われていた（facilitator の応答の hash とは別）。読めるようになった次の巡回で、確かめ直しを続ける。
    include(world, paymentTx(authorizationOfPresented(presented), "elsewhere"));
    delete again.probes.observeInstead;
    delete again.probes.searchInstead;
    delete again.probes.stateInstead;
    world.clock.ms += 60_000;
    await again.core.witnessPass();
    expect(again.store.openObservations).not.toContain(created.paymentId);
    expect(again.store.recoveryPending).toBe(false);
    // 確かめ直し（巡回の最初）が決済を確かめ（取り込みは別の取引でも、その authorization の使用）、同じ巡回の見届けが確定まで書く。
    expect(eventsOf(again, created.paymentId).slice(5)).toEqual(["source_settled", "paid_undelivered", "source_reconciled"]);
    expect(rowOf(again, created.paymentId, "source_reconciled")).toMatchObject({ outcome: "finalized" });
    expectRuntimeEqualsReplay(again);
  });
});

describe("古い取り込みの決まり（外れた注文の確定）", () => {
  test("外れた後に同じ取引が別の block で確定した → 付け替えてから finalized（外れた注文に直接の finalized を受ける決まりは reducer の試験）", async () => {
    const rig = await start();
    const { paymentId } = await bought(rig, 1);
    const settledTx = rowOf(rig, paymentId, "source_settled")!["txRef"] as string;
    const lost = rig.store.markedOrderOf(paymentId)!.alias!;
    // 前の取り込みの見直しが外れを記録した（その時の chain では見えなかった）。行は見直しと同じ形。
    await rig.store.append(paymentId, "source_displaced", { lost: plain(lost) as Record<string, unknown> });
    expect(rig.store.markedOrderOf(paymentId)?.displaced).toBe(true);
    // 同じ取引が後の block に載り直し、確定する（取り込みの位置が前と違う）。
    const found = rig.world.chain.findTx(settledTx)!;
    const original = found.block.txs.find((tx) => tx.hash === settledTx)!;
    rig.world.chain.reorg(found.block.number, (number, old) => (number === found.block.number ? { txs: (old?.txs ?? []).filter((tx) => tx.hash !== settledTx) } : {}));
    include(rig.world, original);
    pastDeadlines(rig.world);
    rig.world.clock.ms += 600_000;
    // 載り直しの探索は不完全（見直しは付け替えを決められない）。見届けは、知っている取引を確定の anchor で観測する。
    rig.probes.searchInstead = () => ({ kind: "search", complete: false, reason: "range_refused", hints: [] });
    await rig.core.witnessPass();
    // 見届けの (A): 外れた注文は先に取り込みの見直し（同じ取引を新しい位置で観測 → 付け替え）。探索が不完全な間は、確定の決着を書かない
    // （P-T5c のレビュー: 不完全は、知っている取引の確定より先に「まだ」）。
    expect(eventsOf(rig, paymentId).slice(HAPPY.length)).toEqual(["source_displaced", "source_realiased"]);
    expect(rig.store.markedOrderOf(paymentId)?.reconciled).toBeUndefined();
    // 探索が完全になれば、今の取り込みの確定を書く。
    delete rig.probes.searchInstead;
    rig.world.clock.ms += 600_000;
    await rig.core.witnessPass();
    expect(eventsOf(rig, paymentId).slice(HAPPY.length)).toEqual(["source_displaced", "source_realiased", "source_reconciled"]);
    const order = rig.store.markedOrderOf(paymentId)!;
    expect(order.reconciled).toBe("finalized");
    expect(order.displaced).toBe(false);
    expect(order.alias?.blockNumber).toBe(rig.world.chain.findTx(settledTx)!.block.number.toString());
    expect(order.alias?.blockNumber).not.toBe(lost.blockNumber);
    expect(rig.store.sourceDisclosureFor(paymentId)).toBe("settled_finalized");
    expectRuntimeEqualsReplay(rig);
  });

  test("receipt が消え、代わりの取り込みも無い（再起動をはさむ）→ 外れを記録し、成功の receipt を見せない。期限の後は unused_after_expiry、柵は下りる", async () => {
    const rig = await start();
    const { paymentId } = await bought(rig, 1);
    const settledTx = rowOf(rig, paymentId, "source_settled")!["txRef"] as string;
    expect(maySaySettled(rig.store.sourceDisclosureFor(paymentId)!)).toBe(true);
    // 決済の取引が消える（載り直さない）。
    const found = rig.world.chain.findTx(settledTx)!;
    rig.world.chain.reorg(found.block.number, (number, old) => (number === found.block.number ? { txs: (old?.txs ?? []).filter((tx) => tx.hash !== settledTx) } : {}));
    rig.world.chain.mineMany(5);
    settleTags(rig.world.chain);
    // 再起動: 回復の (b) の確かめ直しが、receipt の無さと完全な探索の 0 件を見て外れを記録する（柵は下りる）。
    const again = await restart(rig);
    expect(eventsOf(again, paymentId).slice(HAPPY.length)).toEqual(["source_displaced"]);
    expect(again.store.recoveryPending).toBe(false);
    const disclosure = again.store.sourceDisclosureFor(paymentId)!;
    expect(maySaySettled(disclosure)).toBe(false);
    const facts = again.store.markedViewFactsFor(paymentId);
    expect(maySaySettled(facts!.disclosure)).toBe(false);
    // もう一度の再起動でも柵は（外れたまま、代わりの無さを完全に読めれば）下りる。
    const third = await restart(again);
    expect(third.store.recoveryPending).toBe(false);
    expect(eventsOf(third, paymentId).filter((event) => event === "source_displaced")).toHaveLength(1);
    // `validBefore` の後: 確定の anchor で使われていない → unused_after_expiry。
    pastDeadlines(third.world);
    third.world.clock.ms += 600_000;
    await third.core.witnessPass();
    expect(rowOf(third, paymentId, "source_reconciled")).toMatchObject({ outcome: "unused_after_expiry" });
    expect(maySaySettled(third.store.sourceDisclosureFor(paymentId)!)).toBe(false);
    expectRuntimeEqualsReplay(third);
  });

  test("receipt が消えたが探索が不完全 → 外れを書かない（記録に「無さを見たが不完全」の行は無い: 今までどおり、まだ）", async () => {
    const rig = await start();
    const { paymentId } = await bought(rig, 1);
    const settledTx = rowOf(rig, paymentId, "source_settled")!["txRef"] as string;
    const found = rig.world.chain.findTx(settledTx)!;
    rig.world.chain.reorg(found.block.number, (number, old) => (number === found.block.number ? { txs: (old?.txs ?? []).filter((tx) => tx.hash !== settledTx) } : {}));
    rig.world.chain.mineMany(5);
    settleTags(rig.world.chain);
    // 状態も読めない（回復の共通の決着も「まだ」: 3 回目のレビューで、見直しで済まない (b) は同じ操作で共通の決着を走らせる）。
    const unreadableState = (): AuthorizationStateResult => ({ kind: "not_yet", reason: "rpc_error" });
    const again = await restart(rig, { searchInstead: () => ({ kind: "search", complete: false, reason: "range_refused", hints: [] }), stateInstead: unreadableState });
    expect(eventsOf(again, paymentId).slice(HAPPY.length)).toEqual([]);
    expect(again.store.recoveryPending).toBe(true);
    // receipt が「無い」のではなく読めない（まだ）: 完全な探索の 0 件でも外れにしない。
    const third = await restart(again, { observeInstead: () => ({ kind: "not_yet", reason: "rpc_timeout" }), stateInstead: unreadableState });
    expect(eventsOf(third, paymentId).slice(HAPPY.length)).toEqual([]);
    expect(third.store.recoveryPending).toBe(true);
    // chain の時刻を `validBefore` の後へ（chain は壁の時計より前から始まる: P-T6）。
    ageChain(third.world, BigInt(rowOf(third, paymentId, "source_credential_bound")!["validBefore"] as number) + 1n);
    // 状態が読めれば（確定の anchor の時刻は `validBefore` の後・使われていない）、探索が不完全なままでも、回復の共通の決着が
    // unused_after_expiry を書いて柵が下りる（外れの行は書かない: 外れの証拠は揃っていない）。
    const fourth = await restart(third, { searchInstead: () => ({ kind: "search", complete: false, reason: "range_refused", hints: [] }) });
    expect(eventsOf(fourth, paymentId).slice(HAPPY.length)).toEqual(["source_reconciled"]);
    expect(rowOf(fourth, paymentId, "source_reconciled")).toMatchObject({ outcome: "unused_after_expiry" });
    expect(fourth.store.recoveryPending).toBe(false);
    expect(maySaySettled(fourth.store.sourceDisclosureFor(paymentId)!)).toBe(false);
    expectRuntimeEqualsReplay(fourth);
  });

  // ── 3 回目のレビュー: 外れは、記録した取り込みが正規でなくなったことの積極的な証拠（1 つの確定の anchor に固定）がある時だけ

  /** 購入した注文の決済の取引を chain から消す（載り直さない）。記録した取り込みを返す。 */
  async function settledThenLost(): Promise<{ readonly rig: Rig; readonly paymentId: string; readonly presented: HandoverPresented; readonly recorded: MarkedInclusion }> {
    const rig = await start();
    const { paymentId, presented } = await bought(rig, 1);
    const recorded = rig.store.markedOrderOf(paymentId)!.alias!;
    const settledTx = recorded.txRef;
    const found = rig.world.chain.findTx(settledTx)!;
    rig.world.chain.reorg(found.block.number, (number, old) => (number === found.block.number ? { txs: (old?.txs ?? []).filter((tx) => tx.hash !== settledTx) } : {}));
    rig.world.chain.mineMany(5);
    settleTags(rig.world.chain);
    expect(rig.world.chain.at(BigInt(recorded.blockNumber))!.hash).not.toBe(recorded.blockHash);
    return { rig, paymentId, presented, recorded };
  }
  const unreadableState = (): AuthorizationStateResult => ({ kind: "not_yet", reason: "rpc_error" });
  const anchorAt = (rig: Rig, number: bigint, kind: "finalized" | "latest" = "finalized") => {
    const block = rig.world.chain.at(number)!;
    return { kind, number: block.number, hash: block.hash, parentHash: block.parentHash, timestamp: block.timestamp };
  };

  test("回復の (b) の共通の決着は、見直しと同じ注文の期限の中だけ（見直しが期限を使い切れば、状態を読まない。4 回目のレビュー）", async () => {
    const { rig, paymentId } = await settledThenLost();
    const budgetMs = rig.config.inboundEvidence.budgetMs;
    // 対照: 見直しが読めないだけ（時間は進まない）→ 同じ操作の共通の決着が状態を読む。
    const control = await restart(rig, { observeInstead: () => ({ kind: "not_yet", reason: "rpc_timeout" }), stateInstead: unreadableState });
    expect(control.stateReads.count).toBeGreaterThan(0);
    expect(control.store.recoveryPending).toBe(true);
    // 見直しの読み取りが、注文の期限（`budgetMs`）を使い切る → 共通の決着は新しい期限を取らず、状態を読まない。
    const world = control.world;
    const spent = await restart(control, {
      observeInstead: () => {
        world.clock.ms += budgetMs + 1;
        return { kind: "not_yet", reason: "rpc_timeout" };
      },
    });
    expect(spent.stateReads.count).toBe(0);
    expect(eventsOf(spent, paymentId).slice(HAPPY.length)).toEqual([]);
    expect(spent.store.recoveryPending).toBe(true);
  });

  test("(i) 確定の anchor が取り込みの高さ + confirmations に届かない（遅れた読み手）→ 外さない（行なし）。届けば外れ", async () => {
    const { rig, paymentId, recorded } = await settledThenLost();
    // 確定の印が、取り込みの少し上で止まっている（取り込みの高さの block は既に別のもの）。
    rig.world.chain.tags.finalized = BigInt(recorded.blockNumber) + 3n;
    const again = await restart(rig, { stateInstead: unreadableState });
    expect(eventsOf(again, paymentId).slice(HAPPY.length)).toEqual([]);
    expect(again.store.recoveryPending).toBe(true);
    settleTags(again.world.chain);
    const third = await restart(again, { stateInstead: unreadableState });
    expect(eventsOf(third, paymentId).slice(HAPPY.length)).toEqual(["source_displaced"]);
    expect(third.store.recoveryPending).toBe(false);
  });

  test("(iii) 完全な探索の範囲が取り込みの高さを含まない → 外さない（行なし）", async () => {
    const { rig, paymentId, recorded } = await settledThenLost();
    const above = BigInt(recorded.blockNumber) + 1n;
    const again = await restart(rig, {
      stateInstead: unreadableState,
      searchInstead: (request) => (request.pin === undefined ? undefined : ({ kind: "search", complete: true, anchor: anchorAt(rig, request.pin.number), fromBlock: above, toBlock: request.pin.number, hints: [] } as unknown as SearchResult)),
    });
    expect(eventsOf(again, paymentId).slice(HAPPY.length)).toEqual([]);
    expect(again.store.recoveryPending).toBe(true);
    // 本物の読み手で、取り込みが窓（logWindowBlocks）より古い: 窓は完全でも取り込みの高さを含まない → 外さない。
    again.world.chain.mineMany(Number(again.config.inboundEvidence.logWindowBlocks) + 50);
    settleTags(again.world.chain);
    const third = await restart(again, { stateInstead: unreadableState });
    expect(eventsOf(third, paymentId).slice(HAPPY.length)).toEqual([]);
    expect(third.store.recoveryPending).toBe(true);
  });

  test("(ii) 固定した anchor の下で、取り込みの高さの block が記録と同じ hash（正規のまま）なのに receipt が無い（おかしな node）→ 外さない", async () => {
    const { rig, paymentId, recorded } = await settledThenLost();
    const again = await restart(rig, {
      stateInstead: unreadableState,
      canonicalInstead: (request) => ({ kind: "observed", anchor: anchorAt(rig, request.pin.number), block: { number: request.number, hash: recorded.blockHash } }),
    });
    expect(eventsOf(again, paymentId).slice(HAPPY.length)).toEqual([]);
    expect(again.store.recoveryPending).toBe(true);
  });

  test("(iv) receipt の無さの答えが固定した anchor のものでない（固定を無視する読み手）→ 外さない", async () => {
    const { rig, paymentId } = await settledThenLost();
    const again = await restart(rig, {
      stateInstead: unreadableState,
      observeInstead: () => ({ kind: "not_yet", reason: "receipt_absent", anchor: anchorAt(rig, rig.world.chain.head().number, "latest") }) as TransactionObservationResult,
    });
    expect(eventsOf(again, paymentId).slice(HAPPY.length)).toEqual([]);
    expect(again.store.recoveryPending).toBe(true);
  });

  test("取り消しが確定した（receipt が消え、代わりは取り消し。再起動をはさむ）→ 外れ、続いて canceled。成功の receipt を見せず、柵は下りる", async () => {
    const { rig, paymentId, presented } = await settledThenLost();
    include(rig.world, cancelTx(authorizationOfPresented(presented), "cancel-after-loss"));
    const again = await restart(rig);
    expect(eventsOf(again, paymentId).slice(HAPPY.length)).toEqual(["source_displaced"]);
    expect(again.store.recoveryPending).toBe(false);
    const third = await restart(again);
    pastDeadlines(third.world);
    third.world.clock.ms += 600_000;
    await third.core.witnessPass();
    expect(eventsOf(third, paymentId).slice(HAPPY.length)).toEqual(["source_displaced", "source_reconciled"]);
    expect(rowOf(third, paymentId, "source_reconciled")).toMatchObject({ outcome: "canceled" });
    expect(maySaySettled(third.store.sourceDisclosureFor(paymentId)!)).toBe(false);
    expect(maySaySettled(third.store.markedViewFactsFor(paymentId)!.disclosure)).toBe(false);
    expect(third.store.recoveryPending).toBe(false);
    expectRuntimeEqualsReplay(third);
  });

  test("取り消しが確定したが外れの証拠が揃わない（高さの block を読めない）→ 回復が同じ操作で共通の決着を走らせ canceled、柵は下りる", async () => {
    const { rig, paymentId, presented } = await settledThenLost();
    include(rig.world, cancelTx(authorizationOfPresented(presented), "cancel-unproven"));
    // chain の時刻を `validBefore` の後へ（chain は壁の時計より前から始まる: P-T6）。
    ageChain(rig.world, BigInt(presented.authorization.validBefore) + 1n);
    const again = await restart(rig, { canonicalInstead: () => ({ kind: "not_yet", reason: "rpc_timeout" }) });
    expect(eventsOf(again, paymentId).slice(HAPPY.length)).toEqual(["source_reconciled"]);
    expect(rowOf(again, paymentId, "source_reconciled")).toMatchObject({ outcome: "canceled" });
    expect(again.store.recoveryPending).toBe(false);
    expect(maySaySettled(again.store.sourceDisclosureFor(paymentId)!)).toBe(false);
    expect((await again.core.open(orderInput(5))).kind).toBe("created");
    expectRuntimeEqualsReplay(again);
  });

  test("別の使用 T′ が確定した（再起動をはさむ）→ 見直しが外れ・付け替え、見届けが T′ の finalized", async () => {
    const { rig, paymentId, presented } = await settledThenLost();
    const used = paymentTx(authorizationOfPresented(presented), "replacement-after-loss");
    include(rig.world, used);
    const again = await restart(rig);
    expect(eventsOf(again, paymentId).slice(HAPPY.length)).toEqual(["source_displaced", "source_realiased"]);
    expect(again.store.recoveryPending).toBe(false);
    const third = await restart(again);
    third.world.clock.ms += 600_000;
    await third.core.witnessPass();
    expect(eventsOf(third, paymentId).slice(HAPPY.length)).toEqual(["source_displaced", "source_realiased", "source_reconciled"]);
    expect(rowOf(third, paymentId, "source_reconciled")).toMatchObject({ outcome: "finalized", inclusion: { txRef: used.hash } });
    expectRuntimeEqualsReplay(third);
  });

  test("別の使用 T′ が確定したが見直しは決められない（latest の探索が不完全・高さの block を読めない）→ 回復の共通の決着が外れを先に書き、T′ の finalized。柵は下りる", async () => {
    const { rig, paymentId, presented } = await settledThenLost();
    const used = paymentTx(authorizationOfPresented(presented), "replacement-unproven");
    include(rig.world, used);
    // chain の時刻を `validBefore` の後へ（chain は壁の時計より前から始まる: P-T6）。
    ageChain(rig.world, BigInt(presented.authorization.validBefore) + 1n);
    const again = await restart(rig, {
      canonicalInstead: () => ({ kind: "not_yet", reason: "rpc_timeout" }),
      searchInstead: (request) => (request.pin === undefined ? ({ kind: "search", complete: false, reason: "range_refused", hints: [] } as unknown as SearchResult) : undefined),
    });
    expect(eventsOf(again, paymentId).slice(HAPPY.length)).toEqual(["source_displaced", "source_reconciled"]);
    expect(rowOf(again, paymentId, "source_reconciled")).toMatchObject({ outcome: "finalized", inclusion: { txRef: used.hash } });
    const order = again.store.markedOrderOf(paymentId)!;
    expect(order.alias?.txRef).toBe(used.hash);
    expect(again.store.recoveryPending).toBe(false);
    expectRuntimeEqualsReplay(again);
  });
});

describe("見届けの繰り返し（上限・後回し・止め方）", () => {
  test("1 回の巡回で見る注文は上限まで。偽の時計で回り、止めると次の予約は消え、走っている巡回を待つ", async () => {
    const rig = await start(newWorld(), { maxOrdersPerPass: 2 });
    for (const n of [1, 2, 3]) await boundAndAbandoned(rig, n);
    pastDeadlines(rig.world);
    rig.probes.stateInstead = () => ({ kind: "not_yet", reason: "rpc_error" });
    expect((await rig.core.witnessPass()).examined).toBe(2);
    rig.core.startWitness();
    rig.core.startWitness();
    expect(rig.scheduler.live).toBe(1);
    expect(rig.scheduler.pending[0]!.ms).toBe(1_000);
    // 予約を走らせる → 巡回 → 次の予約。
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    rig.probes.beforeState = () => gate;
    rig.world.clock.ms += 10_000;
    rig.scheduler.fire();
    const stopping = rig.core.stopWitness();
    let stopped = false;
    void stopping.then(() => (stopped = true));
    await Promise.resolve();
    expect(stopped).toBe(false);
    release();
    await stopping;
    expect(rig.scheduler.live).toBe(0);
  });

  test("注文ごとの全体の期限: 確かめ直しが budgetMs を使い切ったら、同じ注文の共通の決着は読まない（1 つの注文は budgetMs まで）", async () => {
    const rig = await start();
    const { paymentId } = await bought(rig, 1);
    pastDeadlines(rig.world);
    // 取引の観測は遅く（1 回で 20s 進む）、答えない（「まだ」）: 確定の確かめで 20s、取り込みの見直しで残りを使い切る。
    rig.probes.observeInstead = () => {
      rig.world.clock.ms += 20_000;
      return { kind: "not_yet", reason: "rpc_timeout" };
    };
    rig.probes.searchInstead = () => ({ kind: "search", complete: false, reason: "rpc_unavailable", hints: [] });
    const budget = rig.config.inboundEvidence.budgetMs;
    const before = rig.world.clock.ms;
    const reads = rig.stateReads.count;
    const rows = rig.journal.records.length;
    await rig.core.witnessPass();
    // 最後の読み取り 1 回の分（20s）だけ越えうる: 期限の後に新しい読み取りを始めない。
    expect(rig.world.clock.ms - before).toBeLessThanOrEqual(budget + 20_000);
    expect(rig.stateReads.count).toBe(reads);
    expect(rig.journal.records.length).toBe(rows);
    expect(rig.store.markedOrderOf(paymentId)?.reconciled).toBeUndefined();
    // 確定の確かめだけで期限を使い切った: 取り込みの見直しは観測を始めない。
    let observations = 0;
    rig.probes.observeInstead = () => {
      observations += 1;
      rig.world.clock.ms += budget + 5_000;
      return { kind: "not_yet", reason: "rpc_timeout" };
    };
    rig.world.clock.ms += 10_000;
    await rig.core.witnessPass();
    expect(observations).toBe(1);
  });

  test("close は繰り返しを止める（予約は残らない）", async () => {
    const rig = await start();
    rig.core.startWitness();
    expect(rig.scheduler.live).toBe(1);
    await rig.close();
    expect(rig.scheduler.live).toBe(0);
  });
});

describe("運用者の口（POST /operator/handover/reconcile）と道具（refunds reconcile）", () => {
  const TOKEN = "t".repeat(32);
  const refundsStub = {
    policy: () => "manual",
    plan: async () => ({ ok: false, code: "unavailable" }),
    signed: async () => ({ ok: false, code: "unavailable" }),
    sent: async () => ({ ok: false, code: "unavailable" }),
    cancel: async () => ({ ok: false, code: "unavailable" }),
    list: () => [],
    candidates: () => [],
  } as unknown as RefundOperatorOptions["refunds"];

  test("token が要る。hash の形が違えば断る。応答は固定の語だけ、監査の跡に hash は無い", async () => {
    const rig = await start();
    const { paymentId, presented } = await boundAndAbandoned(rig, 1);
    const tx = paymentTx(authorizationOfPresented(presented), "outside-window");
    include(rig.world, tx);
    pastDeadlines(rig.world);
    rig.probes.searchInstead = emptySearchAt(rig);
    const server = await startRefundOperator({ refunds: refundsStub, token: TOKEN, port: 0, reconcile: (id, txRef) => rig.core.resolveWithTransaction(id, txRef) });
    try {
      const url = `http://127.0.0.1:${server.port}${HANDOVER_RECONCILE_PATH}`;
      const post = (body: unknown, token = TOKEN): Promise<Response> => fetch(url, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      expect((await post({ paymentId, txRef: tx.hash }, "x".repeat(32))).status).toBe(401);
      expect((await fetch(url, { method: "POST", body: JSON.stringify({ paymentId, txRef: tx.hash }) })).status).toBe(401);
      expect(rig.store.markedOrderOf(paymentId)?.reconciled).toBeUndefined();
      const bad = await post({ paymentId, txRef: "0xABC" });
      expect(bad.status).toBe(409);
      expect(await bad.json()).toEqual({ ok: false, code: "invalid" });
      expect((await post({ paymentId, txRef: tx.hash, extra: 1 })).status).toBe(400);
      expect((await post({ paymentId })).status).toBe(400);
      const ok = await post({ paymentId, txRef: tx.hash });
      expect(ok.status).toBe(200);
      const text = await ok.text();
      expect(JSON.parse(text)).toEqual({ ok: true, outcome: "reconciled" });
      expect(text).not.toContain(tx.hash.slice(2));
      expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "paid_finalized", inclusion: { txRef: tx.hash } });
      expect(rig.notes.some((note) => note.includes("operator resolution"))).toBe(true);
      expect(rig.notes.some((note) => note.includes(tx.hash.slice(2)))).toBe(false);
    } finally {
      await server.close();
    }
    // 口が `reconcile` を持たなければ、この道は無い。
    const plain = await startRefundOperator({ refunds: refundsStub, token: TOKEN, port: 0 });
    try {
      const response = await fetch(`http://127.0.0.1:${plain.port}${HANDOVER_RECONCILE_PATH}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "{}" });
      expect(response.status).toBe(404);
    } finally {
      await plain.close();
    }
  });

  test("道具: 引数が欠ければ使い方（2）で何も送らない。揃えば 127.0.0.1 の決まった道へ 2 つの欄だけを送る", async () => {
    const sent: { url: string; init: RequestInit }[] = [];
    const out: string[] = [];
    const err: string[] = [];
    const io: RefundsIo = {
      read: () => {
        throw new Error("no file is read");
      },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
      env: { ROUTER_REFUND_OPERATOR_TOKEN: "t".repeat(32) },
      nowMs: () => 0,
      fetch: (async (url: string, init: RequestInit) => {
        sent.push({ url, init });
        return new Response(JSON.stringify({ ok: true, outcome: "pending" }), { status: 200 });
      }) as unknown as typeof fetch,
    };
    const tx = `0x${"a".repeat(64)}`;
    expect(await refundsMain(["reconcile", "--port", "4000", "--tx", tx], io)).toBe(2);
    expect(await refundsMain(["reconcile", "--port", "4000", "--payment", "pay-1"], io)).toBe(2);
    expect(await refundsMain(["reconcile", "--payment", "pay-1", "--tx", tx], io)).toBe(2);
    expect(await refundsMain(["reconcile", "--port", "70000", "--payment", "pay-1", "--tx", tx], io)).toBe(2);
    expect(sent).toHaveLength(0);
    expect(await refundsMain(["reconcile", "--port", "4000", "--payment", "pay-1", "--tx", tx], io)).toBe(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe(`http://127.0.0.1:4000${HANDOVER_RECONCILE_PATH}`);
    expect(sent[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(sent[0]!.init.body))).toEqual({ paymentId: "pay-1", txRef: tx });
    // token が無ければ送らない。
    expect(await refundsMain(["reconcile", "--port", "4000", "--payment", "pay-1", "--tx", tx], { ...io, env: {} })).toBe(2);
    expect(sent).toHaveLength(1);
  });
});

describe("同じ注文の購入と見届けは、注文の鍵で 1 つずつ", () => {
  test("購入の途中（決済の行の後・発行の前）に走った巡回は、購入が終わるまで待ち、行は混ざらない", async () => {
    const rig = await start();
    const created = await openOrder(rig, 1);
    const presented = credentialFor(rig, created, 1);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let reached!: () => void;
    const atAck = new Promise<void>((resolve) => (reached = resolve));
    rig.probes.stop = async (point) => {
      if (point === "purchase_after_settle") {
        reached();
        await gate;
      }
    };
    const purchase = rig.core.purchase({ ...orderInput(1), presented });
    await atAck;
    // 決済の行がある注文は見届けの列に入る（(A) の確定）。
    const pass = rig.core.witnessPass();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // 購入が鍵を持っている間、見届けはこの注文の行を書かない。
    expect(eventsOf(rig, created.paymentId).at(-1)).toBe("source_settled");
    release();
    expect((await purchase).kind).toBe("issued");
    await pass;
    const events = eventsOf(rig, created.paymentId);
    expect(events).toEqual([...HAPPY, "source_reconciled"]);
    expect(rowOf(rig, created.paymentId, "source_reconciled")).toMatchObject({ outcome: "finalized" });
    expectRuntimeEqualsReplay(rig);
  });

  test("返金の予定と見届けを同時に走らせても、判定と追記は store の 1 つの列で 1 つずつ（行は再生と同じ、返金の事実は 1 つ）", async () => {
    const rig = await start();
    const { paymentId, presented } = await boundAndAbandoned(rig, 1);
    const tx = paymentTx(authorizationOfPresented(presented), "third-party");
    include(rig.world, tx);
    pastDeadlines(rig.world);
    const network = rig.store.byPaymentId(paymentId)!.source.network;
    const inboundKey = settledInboundKeyOf(network, tx.hash)!;
    // P-T5d: 予定は Router が chain を読む道だけ（core の `planRefund`）。読み取りは列の外なので、見届けと同時に走った予定が、見届けの行の前・後の
    // どちらで判定されるかは決めない。決まりは: 見届けの決着の前に判定された予定は断られ、3 つの予定のうちちょうど 1 つだけが通る（ほかは保留で断る）。
    const plan = (): ReturnType<IntentStore["planRefund"]> => rig.core.planRefund!(validPlanOf(rig, paymentId, presented, tx.hash, network, inboundKey), { ...refundEnvOf(undefined), policy: "manual" });
    const [, early] = await Promise.all([rig.core.witnessPass(), plan()]);
    const [late1, late2] = await Promise.all([plan(), plan()]);
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "paid_finalized" });
    expect(eventsOf(rig, paymentId)).toContain("handover_closed");
    const plannedBeforeReconcile = eventsOf(rig, paymentId).indexOf("refund_planned") < eventsOf(rig, paymentId).indexOf("source_reconciled");
    expect(plannedBeforeReconcile).toBe(false);
    expect([early, late1, late2].filter((result) => result.ok)).toHaveLength(1);
    expect([late1, late2].filter((result) => !result.ok).every((result) => !result.ok && result.code === "already_planned_or_sent")).toBe(true);
    expect(eventsOf(rig, paymentId).filter((event) => event === "refund_planned")).toHaveLength(1);
    expect(refundCandidatesOf(rig.store, paymentId)).toHaveLength(1);
    expectRuntimeEqualsReplay(rig);
  });

  test("paid_finalized の返金の事実は、束縛した払った者を持つ。運用者の示した別の送り主では予定も署名もできない", async () => {
    const rig = await start();
    const { paymentId, presented } = await boundAndAbandoned(rig, 1);
    const tx = paymentTx(authorizationOfPresented(presented), "third-party");
    include(rig.world, tx);
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "paid_finalized" });
    const bound = presented.authorization.from.toLowerCase();
    const network = rig.store.byPaymentId(paymentId)!.source.network;
    const inboundKey = settledInboundKeyOf(network, tx.hash)!;
    const env = { ...refundEnvOf(undefined), policy: "manual" as const };
    const other = `0x${"7a".repeat(20)}`;
    const valid = validPlanOf(rig, paymentId, presented, tx.hash, network, inboundKey);
    // 別の宛先と、それを支える運用者の根拠（`evidence.payer`）: 記録した払った者と違うので断る。
    // P-T5d: 予定は Router が chain を読む道だけ（core の `planRefund`）。
    const diverted = await rig.core.planRefund!({ ...valid, to: other, evidence: { ...valid.evidence, payer: { from: other, basis: "operator says so" } } }, env);
    expect(diverted).toMatchObject({ ok: false, code: "payer_mismatch" });
    expect(refundCandidatesOf(rig.store, paymentId)[0]?.payer?.toLowerCase()).toBe(bound);
    const planned = await rig.core.planRefund!(valid, env);
    expect(planned.ok).toBe(true);
    expectRuntimeEqualsReplay(rig);
  });

  test("署名の直前の宛先の確かめ（単独）: 印のある journal では、記録の払った者が無い写しでも、運用者の示した送り主（宛先と同じ）を受けない", () => {
    const net = "eip155:8453";
    const to = `0x${"7a".repeat(20)}`;
    const operator = { from: to, basis: "operator says so" };
    // 記録の払った者が無い写し（束縛の `from` を持たない）: 印の無い journal なら運用者の根拠で通る（今までどおり）、印のある journal は断る。
    expect(refundSigningDestinationSupported(false, net, to, [undefined], operator)).toBe(true);
    expect(refundSigningDestinationSupported(true, net, to, [undefined], operator)).toBe(false);
    // 記録があれば、印の有無を問わずその払った者だけ。
    expect(refundSigningDestinationSupported(true, net, to, [to], undefined)).toBe(true);
    expect(refundSigningDestinationSupported(true, net, to, [`0x${"11".repeat(20)}`], operator)).toBe(false);
  });
});

// ───────────────────────── 回復の柵の (c): 見届けが観測する注文（P-T5c のレビューの 3）

describe("回復の柵の (c): 見届けの観測の途中で落ちた（崩れを見て、印が durable になる前）→ 再起動は、観測し直すまで止まる", () => {
  const RECOVERY_PENDING = { kind: "handover_unavailable", reason: "recovery_pending" };
  const NOT_YET_STATE = (): AuthorizationStateResult => ({ kind: "not_yet", reason: "rpc_timeout" }) as AuthorizationStateResult;

  test.each(["state", "observe", "search"] as const)("束縛だけで第三者が払った注文の観測（%s の読み取り）で落ちた: 柵・鍵 0 回・受付を断る。観測し直せば下りる", async (point) => {
    const rig = await start();
    const { paymentId, presented } = await boundAndAbandoned(rig, 1);
    include(rig.world, paymentTx(authorizationOfPresented(presented), "third-party"));
    pastDeadlines(rig.world);
    // 観測が崩れを見た瞬間にプロセスが消えた（印も行も無い）。
    const die = (): never => {
      throw new Crash(point);
    };
    if (point === "state") rig.probes.stateInstead = die;
    if (point === "observe") rig.probes.observeInstead = die;
    if (point === "search") rig.probes.searchInstead = die;
    await rig.core.witnessPass();
    expect(rig.store.markedOrderOf(paymentId)?.reconciled).toBeUndefined();
    expect(existsSync(haltMarkerPathOf(rig.config.checkpointPath))).toBe(false);
    // 再起動: 起動の確かめ直しは読めない（まだ）。柵が立ったまま。
    const again = await restart(rig, { stateInstead: NOT_YET_STATE });
    expect(again.store.openObservations).toEqual([paymentId]);
    expect(again.store.recoveryPending).toBe(true);
    const keyCalls = again.world.kit.calls();
    expect(await again.core.open(orderInput(5))).toMatchObject(RECOVERY_PENDING);
    expect(again.world.kit.calls()).toBe(keyCalls);
    // 読めるようになった巡回で観測し直す → 決着が書け、柵が下りる。
    delete again.probes.stateInstead;
    await again.core.witnessPass();
    expect(again.store.openObservations).toEqual([]);
    expect(rowOf(again, paymentId, "source_reconciled")).toMatchObject({ outcome: "paid_finalized" });
    expect((await again.core.open(orderInput(5))).kind).toBe("created");
  });

  test("期限の前の束縛だけの注文も、起動の確かめ直しが 1 度だけ確定の anchor の状態を読む（読めば柵が下りる。期限の前なら何も書かない）", async () => {
    const world = newWorld();
    // 合成の chain の時刻を `validBefore` より前に戻した世界は作れないので、壁の時計の前の絞り込みだけが期限の前（chain の答えは `not_due` か決着）。
    const rig = await start(world);
    const { paymentId } = await boundAndAbandoned(rig, 1);
    const again = await restart(rig);
    expect(again.stateReads.count).toBeGreaterThan(0);
    expect(again.store.openObservations).toEqual([]);
    expect(again.store.recoveryPending).toBe(false);
    void paymentId;
  });

  test("壁の時計が後ろへ跳んでも、見届けは止まり続けない: 間隔の上限ごとに確定の anchor を読み、決めるのは chain の時刻（P-T5c の持ち越し）", async () => {
    const rig = await start();
    const { paymentId } = await boundAndAbandoned(rig, 1);
    const validBefore = BigInt(rig.store.markedOrderOf(paymentId)!.bound!.validBefore);
    ageChain(rig.world, validBefore + 1n);
    // 壁の時計だけが大きく後ろへ（`validBefore` より前）。単調な時計は進む。
    rig.world.wall.ms -= 30 * 86_400_000;
    for (let pass = 0; pass < 3 && rig.store.markedOrderOf(paymentId)?.reconciled === undefined; pass += 1) {
      await rig.core.witnessPass();
      rig.world.clock.ms += 900_000;
    }
    expect(rig.stateReads.count).toBeGreaterThan(0);
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "unused_after_expiry" });
  });

  test("同じ跳びを、読み手の壁の時計も合成の既定（`Date.now` と同じ）で: 間隔の上限ごとに読みに行くが、頭が古く見える間は決着しない。時計が戻れば決着する", async () => {
    const rig = await start();
    const { paymentId } = await boundAndAbandoned(rig, 1);
    const validBefore = BigInt(rig.store.markedOrderOf(paymentId)!.bound!.validBefore);
    ageChain(rig.world, validBefore + 1n);
    const restored = rig.world.wall.ms;
    rig.world.wall.ms -= 30 * 86_400_000;
    rig.world.readerWall = "wall";
    const reads = rig.stateReads.count;
    for (let pass = 0; pass < 3; pass += 1) {
      await rig.core.witnessPass();
      rig.world.clock.ms += 900_000;
    }
    // 読みに行った（止まり続けない）が、頭の新しさの検査が通らないので決着しない（何も書かない）。
    expect(rig.stateReads.count).toBeGreaterThan(reads);
    expect(rig.store.markedOrderOf(paymentId)?.reconciled).toBeUndefined();
    expect(rowOf(rig, paymentId, "source_reconciled")).toBeUndefined();
    // 壁の時計が chain の時刻に追いつけば（頭が新しく見える）、決着する。
    rig.world.wall.ms = Math.max(restored, Number(rig.world.chain.head().timestamp) * 1000);
    expect(BigInt(Math.floor(rig.world.wall.ms / 1000)) >= validBefore).toBe(true);
    for (let pass = 0; pass < 3 && rig.store.markedOrderOf(paymentId)?.reconciled === undefined; pass += 1) {
      await rig.core.witnessPass();
      rig.world.clock.ms += 900_000;
    }
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "unused_after_expiry" });
  });

  test("決着した注文だけの journal は、柵なしで起動する（確かめ直しは chain を読まない）", async () => {
    const rig = await start();
    const { paymentId } = await bought(rig, 1);
    await rig.core.witnessPass();
    expect(rig.store.markedOrderOf(paymentId)?.reconciled).toBe("finalized");
    const again = await restart(rig);
    expect(again.store.recoveryCandidates).toEqual([]);
    expect(again.store.recoveryPending).toBe(false);
    expect(again.stateReads.count).toBe(0);
  });

  test("公平さ: ふつうの列に見てよい注文があれば、確かめ直しは巡回の上限の半分まで（確かめ直しが全ての巡回を取らない）", async () => {
    const rig = await start(newWorld(), { maxOrdersPerPass: 2 });
    // ふつうの列の注文: 決着は書けたが、閉じる行が書けなかった（柵のもとではない: 決着がある）。
    const closing = await boundAndAbandoned(rig, 1);
    pastDeadlines(rig.world);
    const append = rig.store.append.bind(rig.store);
    rig.store.append = (async (id: string, event: string, patch: Record<string, unknown>) => {
      if (event === "handover_closed") throw new Error("closing row sabotaged");
      return append(id, event, patch as never);
    }) as typeof rig.store.append;
    await rig.core.witnessPass().catch(() => undefined);
    rig.store.append = append as typeof rig.store.append;
    expect(rowOf(rig, closing.paymentId, "source_reconciled")).toMatchObject({ outcome: "unused_after_expiry" });
    expect(eventsOf(rig, closing.paymentId)).not.toContain("handover_closed");
    // 柵のもと (c) になる注文 2 つ（期限の前の束縛だけ。再起動の確かめ直しは読めない）。
    await boundAndAbandoned(rig, 2);
    await boundAndAbandoned(rig, 3);
    await rig.close();
    const again = await build(rig.world, rig.config, await ws.open(rig.config), { maxOrdersPerPass: 2 }, { stateInstead: NOT_YET_STATE });
    expect(again.store.openObservations).toHaveLength(2);
    expect(again.store.openObservations).not.toContain(closing.paymentId);
    // 1 回の巡回: 確かめ直しは 1 つまで、ふつうの列が 1 つ（閉じる行を書く）。
    const pass = await again.core.witnessPass();
    expect(pass.examined).toBe(2);
    expect(eventsOf(again, closing.paymentId)).toContain("handover_closed");
  });

  test("巡回の確かめ直しも上限と後回しを守り、始まりをずらす（後ろの注文が読まれ続けないことは無い）", async () => {
    const rig = await start(newWorld(), { maxOrdersPerPass: 1 });
    const one = await boundAndAbandoned(rig, 1);
    const two = await boundAndAbandoned(rig, 2);
    pastDeadlines(rig.world);
    await rig.close();
    const again = await build(rig.world, rig.config, await ws.open(rig.config), { maxOrdersPerPass: 1 }, { stateInstead: NOT_YET_STATE });
    expect(again.store.openObservations).toEqual([one.paymentId, two.paymentId]);
    const seen: string[] = [];
    again.probes.beforeState = (request) => {
      seen.push(request.binding.nonce);
    };
    // 2 回の巡回（後回しが切れるほど時計を進める）: 上限 1 で、2 つの注文がそれぞれ 1 度ずつ読まれる。
    for (let pass = 0; pass < 2; pass += 1) {
      again.world.clock.ms += 10_000_000;
      const result = await again.core.witnessPass();
      expect(result.examined).toBe(1);
    }
    expect(new Set(seen).size).toBe(2);
  });
});

// ───────────────────────── 停止を解く運用者の道具（tools/halt-release.ts）

describe("停止の解除の道具（lock → 印 → 道具だけの開き方 → 確定した anchor の実装 → 停止の行 → 解除の行 → 控え → 印を消す）", () => {
  const markerOfConfig = (config: MainnetRuntimeConfig): string => haltMarkerPathOf(config.checkpointPath);
  const evidenceFor = (world: World, config: MainnetRuntimeConfig, readImplementation?: EvidenceReader["readImplementation"]): HaltReleaseEvidence => {
    const real = new EvmEvidenceReader({ config: evidenceConfigOf(config), shape: SHAPE, transport: world.stub.transport(), now: () => world.clock.ms, wallClockMs: () => Number(world.chain.head().timestamp) * 1000 });
    const reader: EvidenceReader = {
      identity: real.identity,
      startupCheck: (deadlineAt) => real.startupCheck(deadlineAt),
      readAnchor: (kind, deadlineAt) => real.readAnchor(kind, deadlineAt),
      readCanonicalBlock: (request) => real.readCanonicalBlock(request),
      observeTransaction: (request) => real.observeTransaction(request),
      readImplementation: readImplementation ?? ((request) => real.readImplementation(request)),
      readAuthorizationState: (request) => real.readAuthorizationState(request),
      searchAuthorizationEvents: (request) => real.searchAuthorizationEvents(request),
    };
    return { reader, monotonicNow: () => world.clock.ms };
  };
  const bytes = (config: MainnetRuntimeConfig): { journal: string; checkpoint: string; marker: string | null } => ({
    journal: readFileSync(config.journalPath, "utf8"),
    checkpoint: readFileSync(config.checkpointPath, "utf8"),
    marker: existsSync(markerOfConfig(config)) ? readFileSync(markerOfConfig(config), "utf8") : null,
  });
  const rowsOf = (config: MainnetRuntimeConfig): { seq: number; paymentId: string; event: string; patch: Record<string, unknown> }[] =>
    readFileSync(config.journalPath, "utf8")
      .split("\n")
      .slice(1, -1)
      .map((line) => JSON.parse(line) as { seq: number; paymentId: string; event: string; patch: Record<string, unknown> });
  const deploymentEvents = (config: MainnetRuntimeConfig): string[] => rowsOf(config).filter((row) => row.paymentId === DEPLOYMENT_ROW_ID).map((row) => row.event);
  const recordedHaltOf = (world: World) => ({ cause: "implementation_malformed", block: { number: world.chain.head().number.toString(), hash: world.chain.head().hash } });

  /** 前提の崩れ（X）を見た Router: 印 → 停止の行（巡回が書く）。 */
  async function haltedWithRow(): Promise<{ readonly world: World; readonly config: MainnetRuntimeConfig }> {
    const rig = await start();
    await boundAndAbandoned(rig, 1);
    pastDeadlines(rig.world);
    const head = rig.world.chain.head();
    rig.probes.stateInstead = () => ({ kind: "assumption_broken", break: { cause: "implementation_malformed", block: { number: head.number, hash: head.hash } } }) as unknown as AuthorizationStateResult;
    expect((await rig.core.witnessPass()).halted).toBe(true);
    await rig.close();
    expect(existsSync(markerOfConfig(rig.config))).toBe(true);
    expect(deploymentEvents(rig.config)).toEqual(["deployment_halted"]);
    return { world: rig.world, config: rig.config };
  }

  /** 印は書けたが停止の行の前に落ち、崩れの理由の `unknown` だけが残った配備（`marker`: 印も残す。偽なら印も無い = `halt_unrecorded`）。 */
  async function haltedWithoutRow(marker: boolean): Promise<{ readonly world: World; readonly config: MainnetRuntimeConfig }> {
    const rig = await start();
    const created = await openOrder(rig, 1);
    rig.probes.stop = (point) => {
      if (point === "purchase_after_acknowledged") throw new Crash(point);
    };
    await rig.core.purchase({ ...orderInput(1), presented: credentialFor(rig, created, 1) }).catch((error: unknown) => {
      if (!(error instanceof Crash)) throw error;
    });
    delete rig.probes.stop;
    await rig.store.append(created.paymentId, "unknown", { outcome: "unknown", reason: "source_evidence_assumption" });
    await rig.close();
    if (marker) writeFileSync(markerOfConfig(rig.config), haltMarkerTextOf({ v: 1, deploymentId: rig.config.router.deploymentId, at: new Date().toISOString(), cause: "observed_row_pending" }));
    await expect(ws.open(rig.config)).rejects.toMatchObject({ reason: marker ? "halt_marker_present" : "halt_unrecorded" });
    return { world: rig.world, config: rig.config };
  }

  /** Router の起動（組み立てと同じ開き方）が上がり、新しい注文を受ける（停止が解けている）。 */
  async function routerComesUpReleased(world: World, config: MainnetRuntimeConfig): Promise<void> {
    const again = await build(world, config, await ws.open(config));
    expect(again.store.markedHalted).toBe(false);
    await openOrder(again, 9);
    await again.close();
  }

  test("印と停止の行がある配備: 解除の行を書いて控えを同期し、その後で印を消す。もう一度の実行は何も書かない", async () => {
    const { world, config } = await haltedWithRow();
    const result = await releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "implementation verified by the operator" }, evidenceFor(world, config));
    expect(result).toMatchObject({ kind: "released", haltedRowWritten: false, markerRemoved: true });
    expect(deploymentEvents(config)).toEqual(["deployment_halted", "deployment_halt_released"]);
    const release = rowsOf(config).at(-1)!;
    expect(Object.keys(release.patch).sort()).toEqual(["expectedImplementation", "haltSeq", "reason", "verifiedAt"]);
    expect(release.patch["expectedImplementation"]).toBe(config.inboundEvidence.expectedImplementation);
    expect((release.patch["verifiedAt"] as { number: string }).number).toMatch(/^(0|[1-9][0-9]*)$/);
    expect(JSON.parse(bytes(config).checkpoint)).toMatchObject({ seq: rowsOf(config).length });
    expect(existsSync(markerOfConfig(config))).toBe(false);
    const before = bytes(config);
    expect(await releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "again" }, evidenceFor(world, config))).toEqual({ kind: "nothing_to_release" });
    expect(bytes(config)).toEqual(before);
    await routerComesUpReleased(world, config);
  });

  test("承認の上限に収まらない注文がある journal: 解除の道具も Router の起動と同じ判定で拒み、何も書かない（停止は解けない。タスク P-T8）", async () => {
    const rig = await start();
    const { config, world } = rig;
    await rig.close();
    // 検査の無い低い層で、上流 100,001 の注文の行を書く（Router の道では書けない journal）。
    const managedStorage = (await resolvedMainnetManagedStorageOf(config)).managedStorage;
    const raw = await openMainnetJournal({ journalPath: config.journalPath, checkpointPath: config.checkpointPath, expect: mainnetJournalIdentityOf(config), managedStorage });
    const over = r(1, "created", markedCreated(1, SIGNER, { ...UPSTREAM, amount: "100001" }, { upstreamAmount: "100001", converted: "100001", fee: "2998", total: "102999" }));
    await raw.append({ paymentId: over.paymentId, event: over.event, patch: over.patch });
    await raw.close();
    writeFileSync(markerOfConfig(config), haltMarkerTextOf({ v: 1, deploymentId: config.router.deploymentId, at: new Date().toISOString(), cause: "observed_row_pending" }));
    const before = bytes(config);
    const refused = await releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "checked", recordedHalt: recordedHaltOf(world) }, evidenceFor(world, config)).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(MarkedBudgetRefusedError);
    expect((refused as MarkedBudgetRefusedError).reason).toBe("upstream_amount_limit");
    expect(bytes(config)).toEqual(before);
  });

  test("呼ぶ側が実行の途中で構成を書き換えても、道具は最初に写した構成で解く（await の後に呼ぶ側の構成を読み直さない）", async () => {
    const { world, config } = await haltedWithRow();
    const live = { ...config };
    const releasing = releaseHalt(live, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "implementation verified by the operator" }, evidenceFor(world, config));
    (live as { journalPath: string }).journalPath = path.join(path.dirname(config.journalPath), "elsewhere.ndjson");
    (live as { checkpointPath: string }).checkpointPath = path.join(path.dirname(config.checkpointPath), "elsewhere.checkpoint.json");
    expect(await releasing).toMatchObject({ kind: "released", markerRemoved: true });
    expect(deploymentEvents(config)).toEqual(["deployment_halted", "deployment_halt_released"]);
  });

  test("解除の後に現れた印（時刻が解除の行より前: 時計が戻った）: 印は自分の停止と解除の組を持つ。崩れ方と block が無ければ、消さずに拒む", async () => {
    const { world, config } = await haltedWithRow();
    await releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "first" }, evidenceFor(world, config));
    writeFileSync(markerOfConfig(config), haltMarkerTextOf({ v: 1, deploymentId: config.router.deploymentId, at: "2000-01-01T00:00:00.000Z", cause: "observed_row_pending" }));
    const before = bytes(config);
    await expect(releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "second" }, evidenceFor(world, config))).rejects.toMatchObject({ reason: "halt_details_required" });
    expect(bytes(config)).toEqual(before);
    const result = await releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "second", recordedHalt: recordedHaltOf(world) }, evidenceFor(world, config));
    expect(result).toMatchObject({ kind: "released", haltedRowWritten: true, markerRemoved: true });
    expect(deploymentEvents(config)).toEqual(["deployment_halted", "deployment_halt_released", "deployment_halted", "deployment_halt_released"]);
    await routerComesUpReleased(world, config);
  });

  test("印があっても、組み立ての開き方（`openCheckedMainnetJournal`・`openMainnetJournal`）は拒み続ける: 印を受けて開くのは道具の道だけ", async () => {
    const { config } = await haltedWithRow();
    const before = bytes(config);
    const managedStorage = (await resolvedMainnetManagedStorageOf(config)).managedStorage;
    const options = { journalPath: config.journalPath, checkpointPath: config.checkpointPath, expect: mainnetJournalIdentityOf(config), managedStorage };
    await expect(openCheckedMainnetJournal(options)).rejects.toMatchObject({ reason: "halt_marker_present" });
    await expect(openMainnetJournal(options)).rejects.toMatchObject({ reason: "halt_marker_present" });
    expect(bytes(config)).toEqual(before);
  });

  test("`halt_unrecorded`（印も停止の行も無い）: 崩れ方と block を示せば、停止の行と解除の行を書く。示さなければ何も書かずに拒む", async () => {
    const { world, config } = await haltedWithoutRow(false);
    const before = bytes(config);
    await expect(releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "checked" }, evidenceFor(world, config))).rejects.toMatchObject({ reason: "halt_details_required" });
    expect(bytes(config)).toEqual(before);
    const result = await releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "checked", recordedHalt: recordedHaltOf(world) }, evidenceFor(world, config));
    expect(result).toMatchObject({ kind: "released", haltedRowWritten: true, markerRemoved: false });
    expect(deploymentEvents(config)).toEqual(["deployment_halted", "deployment_halt_released"]);
    await routerComesUpReleased(world, config);
  });

  test("確定した anchor で実装を確かめられない（まだ・崩れ）: 何も書かず、印も残す", async () => {
    const { world, config } = await haltedWithRow();
    const before = bytes(config);
    for (const answer of [{ kind: "not_yet", reason: "budget_exhausted" }, { kind: "assumption_broken", break: { cause: "implementation_malformed", block: { number: 1n, hash: `0x${"ab".repeat(32)}` } } }]) {
      const evidence = evidenceFor(world, config, async () => answer as Awaited<ReturnType<EvidenceReader["readImplementation"]>>);
      await expect(releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "checked" }, evidence)).rejects.toMatchObject({ reason: "implementation_unverified" });
      expect(bytes(config)).toEqual(before);
    }
    // 読み手が確かめに使う anchor は確定したもの（`finalized`）。
    const anchors: string[] = [];
    const real = evidenceFor(world, config);
    const spied = evidenceFor(world, config, (request) => {
      anchors.push(request.anchor);
      return real.reader.readImplementation(request);
    });
    await releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "checked" }, spied);
    expect(anchors).toEqual(["finalized"]);
  });

  test("期限を過ぎて届いた成功（起動の検査・実装の読み取りのどちらでも）では解かない: 何も書かず、印も残す（P-T6 の 2 回目のレビュー）", async () => {
    const { world, config } = await haltedWithRow();
    const before = bytes(config);
    for (const which of ["startup", "implementation"] as const) {
      const base = evidenceFor(world, config);
      const real = base.reader;
      const reader: EvidenceReader = {
        ...base.reader,
        startupCheck: async (deadlineAt) => {
          const answer = await real.startupCheck(deadlineAt);
          expect(answer.ok).toBe(true);
          if (which === "startup") world.clock.ms = deadlineAt + 1;
          return answer;
        },
        readImplementation: async (request) => {
          const answer = await real.readImplementation(request);
          expect(answer.kind).toBe("observed");
          if (which === "implementation") world.clock.ms = request.deadlineAt + 1;
          return answer;
        },
      };
      await expect(releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "checked" }, { ...base, reader })).rejects.toMatchObject({ reason: "implementation_unverified" });
      expect(bytes(config)).toEqual(before);
    }
  });

  test("確かめの間に単調な時計が戻った（起動の検査・実装の読み取りのどちらでも。期限の内に見えても）: 解かず、何も書かない（P-T6 の 3 回目のレビュー）", async () => {
    const { world, config } = await haltedWithRow();
    const before = bytes(config);
    for (const which of ["startup", "implementation"] as const) {
      const base = evidenceFor(world, config);
      const real = base.reader;
      const reader: EvidenceReader = {
        ...base.reader,
        startupCheck: async (deadlineAt) => {
          const answer = await real.startupCheck(deadlineAt);
          if (which === "startup") world.clock.ms -= 1_000;
          return answer;
        },
        readImplementation: async (request) => {
          const answer = await real.readImplementation(request);
          if (which === "implementation") world.clock.ms -= 1_000;
          return answer;
        },
      };
      await expect(releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "checked" }, { ...base, reader })).rejects.toMatchObject({ reason: "implementation_unverified" });
      expect(bytes(config)).toEqual(before);
      world.clock.ms += 10_000;
    }
  });

  test("読み手が別の実装（B）を承認する形で作られている（設定は A）: 読む前に拒み、何も書かない", async () => {
    const { world, config } = await haltedWithRow();
    const before = bytes(config);
    const other = `0x${"b0".repeat(20)}`;
    const forB = new EvmEvidenceReader({
      config: { ...evidenceConfigOf(config), expectedImplementation: other },
      shape: { ...SHAPE, usdc: { ...SHAPE.usdc, expectedImplementation: other } },
      transport: world.stub.transport(),
      now: () => world.clock.ms,
      wallClockMs: () => Number(world.chain.head().timestamp) * 1000,
    });
    expect(forB.identity.expectedImplementation).toBe(other);
    const reads: string[] = [];
    const head = world.chain.head();
    // B を「確かめた」と答える読み手（実装の確かめを通してしまう読み手でも、照合で止まること）。
    const reader: EvidenceReader = {
      identity: forB.identity,
      startupCheck: async () => {
        reads.push("startup");
        return { ok: true } as Awaited<ReturnType<EvidenceReader["startupCheck"]>>;
      },
      readAnchor: (kind, deadlineAt) => forB.readAnchor(kind, deadlineAt),
      readCanonicalBlock: (request) => forB.readCanonicalBlock(request),
      observeTransaction: (request) => forB.observeTransaction(request),
      readImplementation: async () => {
        reads.push("implementation");
        return { kind: "observed", anchor: { kind: "finalized", number: head.number, hash: head.hash, parentHash: head.hash, timestamp: 0n }, implementationVerified: true };
      },
      readAuthorizationState: (request) => forB.readAuthorizationState(request),
      searchAuthorizationEvents: (request) => forB.searchAuthorizationEvents(request),
    };
    const error = await releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "checked" }, { reader, monotonicNow: () => world.clock.ms }).then(
      () => undefined,
      (failure: unknown) => failure as Error,
    );
    expect(error?.message).toMatch(/verifies a different implementation/);
    expect(reads).toEqual([]);
    expect(bytes(config)).toEqual(before);
  });

  test("Router が動いている（lock が取られている）: 何も書かずに拒み、失敗の文にパスが無い", async () => {
    const { world, config } = await haltedWithRow();
    const before = bytes(config);
    const lock = await nodeDurableFs.lock(journalLockPathOf(config.journalPath));
    try {
      const error = await releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "checked" }, evidenceFor(world, config)).then(
        () => undefined,
        (failure: unknown) => failure,
      );
      expect(error).toBeInstanceOf(JournalLockedError);
      const text = haltReleaseErrorTextOf(error);
      expect(text).toBe("halt release refused: the journal lock is held (stop the Router first)");
      expect(text).not.toContain(path.dirname(config.journalPath));
    } finally {
      await lock.close();
    }
    expect(bytes(config)).toEqual(before);
    // ほかの失敗は種類の符号だけ（生の文のパスを出さない）。
    expect(haltReleaseErrorTextOf(Object.assign(new Error(`open ${config.journalPath}`), { code: "EACCES" }))).toBe("halt release failed (EACCES)");
  });

  test("読み手の接続を閉じる口（P-T13b の 9。型だけ）: `close` を持つ読み手を渡せる。P-T13c では、道具は `close` を呼ばない（ふるまいは変えない）", async () => {
    const solved = await haltedWithoutRow(true);
    let closes = 0;
    const closing: HaltReleaseEvidence = { ...evidenceFor(solved.world, solved.config), close: async () => void (closes += 1) };
    expect(await releaseHalt(solved.config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "checked", recordedHalt: recordedHaltOf(solved.world) }, closing)).toMatchObject({ kind: "released" });
    expect(await releaseHalt(solved.config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "again" }, closing)).toEqual({ kind: "nothing_to_release" });
    expect(closes).toBe(0);
  });

  test("道具の引数: 理由が無い・停止の欄が揃わない・知らない欄は使い方（2）。読み手が渡されなければ書かない", async () => {
    const io = { env: {}, readFile: () => "", out: () => {}, err: (line: string) => void errs.push(line) };
    const errs: string[] = [];
    for (const argv of [[], ["release"], ["release", "--reason"], ["release", "--reason", "x", "--halt-cause", "implementation_malformed"], ["release", "--reason", "x", "--observed-implementation", "0x00"], ["release", "--reason", "x", "--other", "y"], ["release", "--reason", "x", "--reason", "y"]]) {
      expect(await haltReleaseMain(argv, io)).toBe(2);
    }
    expect(errs.every((line) => line.startsWith("usage: halt-release"))).toBe(true);
  });

  /**
   * 落ちる点の表: 道具の書き込み・fsync・名前の操作の k 番目で落ちる（その操作から後は全て失敗 = プロセスが消えた）。どの k でも:
   * (1) 印が消えていれば、解除の行と、それを含む控えが durable。(2) Router の起動は、拒むか（印・`halt_unrecorded`）、止まったまま上がるか、解けて上がる。
   * (3) もう一度の実行で、解除が 1 組だけで終わり、さらにもう一度は何も書かない。
   */
  test("落ちる点の表（印だけ・`unknown` の跡・停止の行なし → 停止の行・解除の行・印を消す、の全ての段）", async () => {
    // 落ちない実行で、操作の数を数える。
    const counting = crashingFs(Number.POSITIVE_INFINITY);
    {
      const { world, config } = await haltedWithoutRow(true);
      await releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "checked", recordedHalt: recordedHaltOf(world) }, evidenceFor(world, config), { fs: counting.fs });
      await counting.bury();
    }
    const total = counting.count();
    expect(total).toBeGreaterThan(20);
    const outcomes = new Map<string, number>();
    for (let at = 0; at < total; at += 1) {
      const { world, config } = await haltedWithoutRow(true);
      const crash = crashingFs(at);
      await releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "checked", recordedHalt: recordedHaltOf(world) }, evidenceFor(world, config), { fs: crash.fs }).catch(() => undefined);
      await crash.bury();
      const markerGone = !existsSync(markerOfConfig(config));
      const events = deploymentEvents(config);
      // (1) 印が消えていれば、解除の行は journal にあり、控えがそこまで進んでいる。
      if (markerGone) {
        expect(events.at(-1)).toBe("deployment_halt_released");
        expect(JSON.parse(bytes(config).checkpoint)).toMatchObject({ seq: rowsOf(config).length });
      }
      // (2) Router の起動。
      const started = await ws.open(config).then(
        async (journal) => {
          await journal.close();
          return "opened";
        },
        (error: unknown) => (error as { reason?: string }).reason ?? "error",
      );
      if (markerGone) expect(started).toBe("opened");
      else expect(started).toBe("halt_marker_present");
      outcomes.set(`${String(markerGone)}:${events.join(",")}`, (outcomes.get(`${String(markerGone)}:${events.join(",")}`) ?? 0) + 1);
      // (3) もう一度の実行で終わる。印が残っていれば、印は自分の組を持つ（解除の行の後に印が残った時だけ、余分な組が 1 つ増える）。
      const again = await releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "checked", recordedHalt: recordedHaltOf(world) }, evidenceFor(world, config));
      expect(again.kind).toBe(markerGone ? "nothing_to_release" : "released");
      const pair = ["deployment_halted", "deployment_halt_released"];
      expect(deploymentEvents(config)).toEqual(!markerGone && events.at(-1) === "deployment_halt_released" ? [...pair, ...pair] : pair);
      expect(existsSync(markerOfConfig(config))).toBe(false);
      const settled = bytes(config);
      expect(await releaseHalt(config, TEST_MAINNET_SHAPE_CONSTANTS, { reason: "checked" }, evidenceFor(world, config))).toEqual({ kind: "nothing_to_release" });
      expect(bytes(config)).toEqual(settled);
      await routerComesUpReleased(world, config);
    }
    // 表の全ての段を通った: 何も書けない・停止の行だけ・解除の行まで（印は残る）・印も消えた。
    expect([...outcomes.keys()].sort()).toEqual(["false:", "false:deployment_halted", "false:deployment_halted,deployment_halt_released", "true:deployment_halted,deployment_halt_released"]);
  }, 120_000);
});

/**
 * 落ちる fs: 書き込み・fsync・名前の操作・開く・閉じる・lock の `at` 番目から後を全て失敗させる（読むだけの操作は通す）。`bury` は、プロセスが
 * 消えた時と同じに、開いた fd と lock を全て閉じる。
 */
function crashingFs(at: number): { readonly fs: DurableFs; readonly count: () => number; readonly bury: () => Promise<void> } {
  const base = nodeDurableFs;
  let index = 0;
  let dead = false;
  const handles: FileHandle[] = [];
  const step = async <T>(run: () => Promise<T>): Promise<T> => {
    const current = index;
    index += 1;
    if (dead || current === at) {
      dead = true;
      throw Object.assign(new Error("injected crash"), { code: "EINJECTED" });
    }
    return run();
  };
  const keep = async (opening: Promise<FileHandle>): Promise<FileHandle> => {
    const handle = await opening;
    handles.push(handle);
    return handle;
  };
  const fs: DurableFs = {
    lstat: (file) => base.lstat(file),
    realpath: (file) => base.realpath(file),
    fstat: (handle) => base.fstat(handle),
    read: (handle) => base.read(handle),
    lock: (lockPath) => step(() => keep(base.lock(lockPath))),
    open: (file, mode) => step(() => keep(base.open(file, mode))),
    write: (handle, data) => step(() => base.write(handle, data)),
    fsyncFile: (handle) => step(() => base.fsyncFile(handle)),
    close: (handle) => step(() => base.close(handle)),
    fsyncDir: (directory) => step(() => base.fsyncDir(directory)),
    rename: (from, to) => step(() => base.rename(from, to)),
    link: (from, to) => step(() => base.link(from, to)),
    unlink: (file) => step(() => base.unlink(file)),
  };
  return {
    fs,
    count: () => index,
    bury: async () => {
      for (const handle of handles.splice(0)) await handle.close().catch(() => undefined);
    },
  };
}
