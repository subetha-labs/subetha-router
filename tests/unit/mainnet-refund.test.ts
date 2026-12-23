/**
 * 返金とのつなぎ込み（設計 §2.6・§7.2、タスク P-T5d）: 返金の側も Router が chain を読む（受信と送信の両方）、集合の保留、衝突の決まり、受取先の履歴、
 * 実行済みの送金の記録、署名の許しの前に解く。`quoteFingerprint` の計算し直し。申告だけの対象に署名を返す形の受取先を足す。1 つの取引につき返金は 1 回。
 *
 * 道は本物（印のある journal・store・reducer・core・本物の読み手 `EvmEvidenceReader`）。chain は合成の chain（`tests/fixtures/chain-rpc.ts`）、
 * facilitator は偽物、鍵は使い捨て。網には出ない。
 */
import { randomBytes } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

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
import { MAINNET_STAGE_TIMING, approvedHandoverLimitsOfConfig, type RouterConfig } from "../../src/config.js";
import { handoverLedgerDirOf, mainnetJournalIdentityOf, resolvedMainnetManagedStorageOf, type MainnetRuntimeConfig } from "../../src/config-mainnet.js";
import { Budget } from "../../src/core/budget.js";
import { DynamicGate } from "../../src/core/dynamic-gate.js";
import { createHandoverCore } from "../../src/core/handover.js";
import type { HandoverCore, HandoverInclusionWitness, HandoverOrderCreated, HandoverPresented, HandoverStopPoint, HandoverWitnessScheduler } from "../../src/core/handover-types.js";
import { createHandoverVault } from "../../src/core/handover-vault.js";
import { nodeDurableFs, type DurableFs, type JournalRecord, type MainnetJournal } from "../../src/core/journal.js";
import { DEPLOYMENT_ROW_ID } from "../../src/core/mainnet-records.js";
import { fingerprintOf } from "../../src/core/intent.js";
import { QuoteLedger } from "../../src/core/quote-ledger.js";
import { claimPaymentIdOf, isRefundRecordVersion, settledInboundKeyOf } from "../../src/core/inbound-key.js";
import { EMPTY_FACTS, type AuthorizationFact, type PurchaseFacts } from "../../src/core/refund.js";
import { decideRefund, outboundClearKeyOf, refundTargetOf, type MarkedSiblingState, type RefundContext, type RefundPlanRequest, type RefundSibling } from "../../src/core/refund-eligibility.js";
import { refundEnvOf } from "../../src/core/refund-env.js";
import { IntentStore, markedUnpaidHandoverFieldsOf, openCheckedMainnetJournal, type RefundEnv } from "../../src/core/store.js";
import type { AuthorizationStateResult, EvidenceReader, SearchResult, TransactionObservationResult } from "../../src/ports/evidence.js";
import type { CreateOfferRequest, InboundOffer, InboundRail, InboundVerifyResult, PaymentCredential, PreflightResult, SettleResult } from "../../src/ports/inbound.js";
import type { GuardedTransport } from "../../src/net/guarded-fetch.js";
import { readRefundInbound, readRefundOutbound, refundChainOutboundCleared, sealRefundChainEvidence, settlementExpectationOf, takeRefundChainEvidence, witnessReconciliation } from "../../src/core/mainnet-evidence.js";
import { eip3009SigningDigestOf, type Eip3009Statement } from "../../src/shared/eip3009.js";
import { ChainRpcStub, StubChain, authorizationTx, canceledLog, fillerTx, hashOf, transferLog, type StubTx } from "../fixtures/chain-rpc.js";
import { MAINNET_NETWORK, MAINNET_USDC, TEST_HANDOVER_RECIPIENT, TEST_MAINNET_SHAPE_CONSTANTS } from "../fixtures/mainnet-shape-config.js";
import { presentedFor } from "./handover-core-helpers.js";
import { profileExchangeOf } from "./mainnet-profile-fake.js";
import {
  NET,
  UPSTREAM,
  URL_A,
  USDC,
  authKeyFor,
  blockHashOf,
  createSigningKit,
  createWorkspace,
  fromOf,
  happyRow,
  happyTo,
  hex,
  markedCreated,
  nonceOf,
  pid,
  r,
  replay,
  violationAtLast,
  type Row,
  type SigningKit,
} from "./mainnet-signing-helpers.js";

const SHAPE = TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!;
const NO_NETWORK = { allowLoopback: false, boundsDns: true, report: () => {}, fetch: async () => Promise.reject(new Error("no network")) } as unknown as GuardedTransport;
upstream.offers = [UPSTREAM];

// ───────────────────────── chain と時計

interface World {
  readonly chain: StubChain;
  readonly stub: ChainRpcStub;
  readonly clock: { ms: number };
  readonly wall: { ms: number };
  readonly kit: SigningKit;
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

function newWorld(kit: SigningKit = createSigningKit()): World {
  const wall = Date.now();
  const chain = new StubChain({ firstTimestamp: BigInt(Math.floor(wall / 1000)) - CHAIN_LEAD_SECONDS });
  chain.mineMany(30);
  settleTags(chain);
  return { chain, stub: new ChainRpcStub(chain), clock: { ms: 1_000 }, wall: { ms: wall }, kit };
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
const authorizationOf = (presented: HandoverPresented): Authorization => presented.authorization as unknown as Authorization;
const paymentTx = (a: Authorization, label: string): StubTx => authorizationTx({ label, from: a.from.toLowerCase(), to: a.to.toLowerCase(), value: BigInt(a.value), nonce: a.nonce.toLowerCase() });
/** 複数の authorization を 1 つの取引に入れる。 */
const bundleTx = (label: string, parts: readonly StubTx[]): StubTx => ({ hash: hashOf(`tx:${label}`), status: "0x1", logs: parts.flatMap((part) => part.logs), marksUsed: parts.flatMap((part) => part.marksUsed ?? []) });

// ───────────────────────── facilitator の偽物

class FakeFacilitator implements InboundRail {
  settleCalls = 0;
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
    return { isValid: true };
  }
  /** あれば、成功の応答にこの hash を付ける（取り込みの取引とは別の hash: 受け付けの hash と取り込みの hash が違う注文）。 */
  reportsHash: string | undefined;
  async settle(_offer: InboundOffer, credential: PaymentCredential): Promise<SettleResult> {
    this.settleCalls += 1;
    const a = credential.payload["authorization"] as Authorization;
    const tx = paymentTx(a, `pay:${a.nonce}`);
    include(this.#world, tx);
    return { outcome: "settled", txRef: this.reportsHash ?? tx.hash, eventId: a.nonce.toLowerCase() } as unknown as SettleResult;
  }
}

// ───────────────────────── 組み立て

class Crash extends Error {}

class FakeScheduler implements HandoverWitnessScheduler {
  after(): () => void {
    return () => {};
  }
}

interface Probes {
  stop?: (point: HandoverStopPoint, paymentId?: string) => void | Promise<void>;
  stateInstead?: (request: Parameters<EvidenceReader["readAuthorizationState"]>[0]) => AuthorizationStateResult | undefined;
  observeInstead?: (request: Parameters<EvidenceReader["observeTransaction"]>[0]) => TransactionObservationResult | undefined | Promise<TransactionObservationResult | undefined>;
  searchInstead?: (request: Parameters<EvidenceReader["searchAuthorizationEvents"]>[0]) => SearchResult | undefined;
  /** 署名の前の記録の行が書けた直後（鍵の呼び出しの前）。 */
  afterAuthorizationRow?: () => void;
}

interface Rig {
  readonly world: World;
  readonly config: MainnetRuntimeConfig;
  readonly journal: MainnetJournal;
  readonly store: IntentStore;
  readonly core: HandoverCore & HandoverInclusionWitness;
  readonly facilitator: FakeFacilitator;
  readonly notes: string[];
  readonly probes: Probes;
  readonly reads: { observe: number; state: number };
  /** core に渡した読み手（数える・差し替える包み）。 */
  readonly reader: EvidenceReader;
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

/** ファイルの操作の差し替え（journal と控え）: 書き込み・rename の直前と直後に試験が割り込める。 */
interface FsHooks {
  beforeRename?: (to: string) => void | Promise<void>;
  afterRename?: (to: string) => void | Promise<void>;
}
function hookedFs(hooks: FsHooks): DurableFs {
  return {
    ...nodeDurableFs,
    rename: async (from, to) => {
      await hooks.beforeRename?.(to);
      await nodeDurableFs.rename(from, to);
      await hooks.afterRename?.(to);
    },
  };
}

async function openJournal(config: MainnetRuntimeConfig, fs?: DurableFs): Promise<MainnetJournal> {
  if (fs === undefined) return ws.open(config);
  const managedStorage = (await resolvedMainnetManagedStorageOf(config)).managedStorage;
  const journal = await openCheckedMainnetJournal({ journalPath: config.journalPath, checkpointPath: config.checkpointPath, expect: mainnetJournalIdentityOf(config), managedStorage, fsForTest: fs });
  ws.track(journal);
  return journal;
}

async function build(world: World, config: MainnetRuntimeConfig, journal: MainnetJournal, initial: Probes = {}): Promise<Rig> {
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
  const rail = createHandoverX402Rail(world.kit.capability, { profiles: [profile], transport: NO_NETWORK, requireAuthorizationRecord: true });
  const notes: string[] = [];
  const probes: Probes = { ...initial };
  // 署名の前の記録の行の直後（鍵の呼び出しの前）に落とせる包み。
  const outbound: typeof rail = Object.assign(Object.create(rail) as typeof rail, {
    issueCredential: (request: Parameters<typeof rail.issueCredential>[0]) =>
      rail.issueCredential({
        ...request,
        recordAuthorization: async (...args: Parameters<NonNullable<typeof request.recordAuthorization>>) => {
          const written = await request.recordAuthorization!(...args);
          probes.afterAuthorizationRow?.();
          return written;
        },
      }),
  });
  const reads = { observe: 0, state: 0 };
  const real = new EvmEvidenceReader({ config: evidenceConfigOf(config), shape: SHAPE, transport: world.stub.transport(), now: () => world.clock.ms, wallClockMs: () => Number(world.chain.head().timestamp) * 1000 });
  const reader: EvidenceReader = {
    identity: real.identity,
    startupCheck: (deadlineAt) => real.startupCheck(deadlineAt),
    readAnchor: (kind, deadlineAt) => real.readAnchor(kind, deadlineAt),
    readCanonicalBlock: (request) => real.readCanonicalBlock(request),
    observeTransaction: async (request) => {
      reads.observe += 1;
      return (await probes.observeInstead?.(request)) ?? real.observeTransaction(request);
    },
    readImplementation: (request) => real.readImplementation(request),
    readAuthorizationState: async (request) => {
      reads.state += 1;
      return probes.stateInstead?.(request) ?? real.readAuthorizationState(request);
    },
    searchAuthorizationEvents: async (request) => probes.searchInstead?.(request) ?? real.searchAuthorizationEvents(request),
  };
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
      witness: { scheduler: new FakeScheduler(), intervalMs: 1_000, maxBackoffMs: 8_000, escalatedIntervalMs: 60_000 },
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
    notes,
    probes,
    reads,
    reader,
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

async function start(world: World = newWorld()): Promise<Rig> {
  const files = await ws.fresh();
  return build(world, files.config, files.journal);
}

async function restart(rig: Rig, options: { readonly fs?: DurableFs; readonly world?: World; readonly probes?: Probes } = {}): Promise<Rig> {
  await rig.close();
  return build(options.world ?? rig.world, rig.config, await openJournal(rig.config, options.fs), options.probes);
}

const orderInput = (n: number) => ({ principalId: "buyer", pay: "usdc", order: hex(`order-value-${n}`), url: URL_A });

async function openOrder(rig: Rig, n: number): Promise<HandoverOrderCreated> {
  const result = await rig.core.open(orderInput(n));
  if (result.kind !== "created") throw new Error(`order ${n} was not created`);
  return result;
}

const credentialFor = (rig: Rig, created: HandoverOrderCreated, n: number): HandoverPresented => presentedFor(created.offer, rig.world.wall.ms, { from: fromOf(n), nonce: nonceOf(n) });

/** 購入を、`point` で落とす（落ちなければ最後まで）。 */
async function purchaseUntil(rig: Rig, n: number, point?: HandoverStopPoint, from?: string): Promise<{ readonly paymentId: string; readonly presented: HandoverPresented }> {
  const created = await openOrder(rig, n);
  const presented = from === undefined ? credentialFor(rig, created, n) : presentedFor(created.offer, rig.world.wall.ms, { from, nonce: nonceOf(n) });
  if (point !== undefined) {
    rig.probes.stop = (at) => {
      if (at === point) throw new Crash(at);
    };
  }
  await rig.core.purchase({ ...orderInput(n), presented }).catch((error: unknown) => {
    if (!(error instanceof Crash)) throw error;
  });
  delete rig.probes.stop;
  return { paymentId: created.paymentId, presented };
}

/** 壁の時計を `validBefore`・`acceptBy`・受信の offer の期限の後へ進める（合成の chain の時刻は既に `validBefore` の後）。 */
/**
 * 壁の時計を期限の後へ進める。chain の時刻も、壁の時計との間を保ったまま進める（chain は壁の時計より前から始まる: P-T6。前の期限はどれも
 * 過ぎる。時刻の飛んだ block の上に、確定の印が届くだけの block を積む）。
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

/** 構成（`openMainnetRouter`）と同じ core の設定から作る返金の env（方針は手作業）。 */
const coreConfigOf = (rig: Rig): RouterConfig => ({ routes: {}, budget: { maxPurchases: 0, buckets: [] }, approvalTtlMs: 0, handover: rig.config.router.handover, refunds: { policy: "manual" } }) as unknown as RouterConfig;
const envOf = (rig: Rig): RefundEnv => refundEnvOf(coreConfigOf(rig));

/** 動いている store が、今ある行だけからの再生と同じ（注文・記録・述語・見せ方・返金の候補と記録）。 */
function expectRuntimeEqualsReplay(rig: Rig): void {
  const ids = [...new Set(rig.journal.records.map((record) => record.paymentId))].filter((id) => id !== DEPLOYMENT_ROW_ID);
  const replay = IntentStore.replayMarked(rig.journal.records);
  const stateOf = (store: IntentStore): unknown =>
    plain({
      halted: store.markedHalted,
      orders: ids.map((id) => [store.byPaymentId(id), store.markedOrderOf(id), store.issuanceBlockersFor(id)?.filter((b) => b !== "recovery_pending"), store.sourceDisclosureFor(id), store.refundHeldPayment(id)]),
      refunds: store.refunds,
      candidates: store.refundCandidates(refundEnvOf(undefined)),
    });
  expect(stateOf(rig.store)).toEqual(stateOf(replay));
}

/** 運用者の予定の要求（同一性・根拠は Router が chain から作り直す。ここに書いた値は使われない）。 */
function requestOf(rig: Rig, input: { readonly tx: string; readonly to: string; readonly amount: string; readonly paymentId?: string; readonly payTo?: string; readonly extra?: Record<string, unknown> }) {
  const network = MAINNET_NETWORK;
  const found = rig.world.chain.findTx(input.tx);
  return {
    inboundKey: settledInboundKeyOf(network, input.tx)!,
    ...(input.paymentId === undefined ? {} : { paymentId: input.paymentId }),
    to: input.to,
    amount: input.amount,
    asset: rig.config.router.handover.profiles[0]!.source.asset,
    network,
    reason: "paid_not_issued",
    evidence: {
      inbound: { block: { number: (found?.block.number ?? 0n).toString(), hash: found?.block.hash ?? hashOf("none") }, amount: input.amount, payTo: input.payTo ?? TEST_HANDOVER_RECIPIENT, tx: input.tx },
      ...input.extra,
    },
  };
}

/** 束縛だけを残して買い手が戻らず、第三者が authorization を使った注文（見届けで `paid_finalized`）。`reconcile` が偽なら見届けを走らせない。 */
async function paidFinalized(rig: Rig, n: number, reconcile = true): Promise<{ readonly paymentId: string; readonly presented: HandoverPresented; readonly tx: StubTx }> {
  const { paymentId, presented } = await purchaseUntil(rig, n, "purchase_after_bound");
  const tx = paymentTx(authorizationOf(presented), `third-party-${n}`);
  include(rig.world, tx);
  pastDeadlines(rig.world);
  if (reconcile) {
    await rig.core.witnessPass();
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "paid_finalized" });
  }
  return { paymentId, presented, tx };
}

/**
 * 上流用の署名の後（鍵を呼んだ後、発行の前）に落ちた注文: 再起動で `unknown`、見届けで `finalized`。署名の前の記録（`handover_authorization`）が残る
 * ので、返金には送信の側の確かめが要る。`world` を渡せば、再起動の後の世界（署名者の入れ替え）。
 */
async function signedNotIssued(
  rig: Rig,
  n: number,
  world?: World,
  crash: "issue_after_sign" | "issue_after_vault_put" | "after_authorization_row" = "issue_after_sign",
): Promise<{ readonly rig: Rig; readonly paymentId: string; readonly tx: string; readonly outbound: { readonly from: string; readonly nonce: string; readonly to: string; readonly value: string } }> {
  if (crash === "after_authorization_row") {
    rig.probes.afterAuthorizationRow = () => {
      throw new Crash("after the authorization row");
    };
  }
  const { paymentId } = await purchaseUntil(rig, n, crash === "after_authorization_row" ? undefined : crash);
  delete rig.probes.afterAuthorizationRow;
  expect(eventsOf(rig, paymentId)).toContain("handover_authorization");
  expect(eventsOf(rig, paymentId)).not.toContain("handover_issued");
  const again = await restart(rig, world === undefined ? {} : { world });
  pastDeadlines(again.world);
  await again.core.witnessPass();
  expect(rowOf(again, paymentId, "source_reconciled")).toMatchObject({ outcome: "finalized" });
  const signed = rowOf(again, paymentId, "handover_authorization")!;
  return { rig: again, paymentId, tx: rowOf(again, paymentId, "source_settled")!["txRef"] as string, outbound: { from: signed["from"] as string, nonce: signed["nonce"] as string, to: signed["to"] as string, value: signed["value"] as string } };
}

const planned = (rig: Rig): string[] => eventsOf(rig).filter((event) => event === "refund_planned");

type RefundOutboundClearLike = Parameters<typeof sealRefundChainEvidence>[1][number];

/** 注文の署名の前の記録（返金の送信の側を直接読む試験の入力）。 */
const outboundRecordOf = (rig: Rig, paymentId: string) => rig.store.markedOrderOf(paymentId)!.authorization!;
/** 記録の文の一部を変え、digest を計算し直した記録（文と digest は互いに合うが、行の記録とは違う）。 */
function alteredRecordOf(rig: Rig, paymentId: string, change: Partial<Eip3009Statement["message"]>) {
  const record = outboundRecordOf(rig, paymentId);
  const statement = { domain: record.statement.domain, message: { ...record.statement.message, ...change } };
  return { ...record, statement, signingDigest: eip3009SigningDigestOf(statement)! };
}
const outboundSettingsOf = (rig: Rig) => ({ confirmations: rig.config.inboundEvidence.confirmations, logWindowBlocks: rig.config.inboundEvidence.logWindowBlocks });

// ───────────────────────── 試験

describe("受信の側は Router が読む（要求の中の同一性・根拠は使わない）", () => {
  test("paid_finalized の注文: 予定は chain から作り、対象（authKey と log の位置）・集合・anchor を残す。署名の許し・送金の記録まで、各段で再生と同じ", async () => {
    const rig = await start();
    const { paymentId, presented, tx } = await paidFinalized(rig, 1);
    const env = envOf(rig);
    // 要求の根拠は嘘（別の block・別の額・別の受取先）でも、Router は読んだ chain から根拠を作る。
    const request = requestOf(rig, { tx: tx.hash, to: fromOf(1), amount: "103000", paymentId });
    const lying = { ...request, evidence: { inbound: { block: { number: "1", hash: hashOf("lie") }, amount: "1", payTo: `0x${"55".repeat(20)}` }, legacy: { basis: "operator says so" } } };
    const result = await rig.core.planRefund!(lying, env);
    expect(result.ok).toBe(true);
    const row = rowOf(rig, paymentId, "refund_planned")!;
    const found = rig.world.chain.findTx(tx.hash)!;
    expect(row["evidence"]).toEqual({ inbound: { block: { number: found.block.number.toString(), hash: found.block.hash }, amount: "103000", payTo: TEST_HANDOVER_RECIPIENT.toLowerCase(), tx: tx.hash, asset: expect.any(String), from: fromOf(1).toLowerCase() } });
    const observed = row["observed"] as { authKey: string; logIndex: string; authKeys: string[]; anchor: { number: string; hash: string } };
    expect(observed.authKeys).toEqual([observed.authKey]);
    expect(observed.authKey).toBe(authKeyFor(1));
    expect(observed.logIndex).toBe("3");
    expect(rig.world.chain.isCanonical(observed.anchor.hash)).toBe(true);
    expect(JSON.stringify(row)).not.toContain("operator says so");
    expect(presented.authorization.from).toBe(fromOf(1));
    expectRuntimeEqualsReplay(rig);
    const refundId = (result as { refund: { refundId: string } }).refund.refundId;
    expect(await rig.core.markRefundSigned!(refundId, env)).toMatchObject({ ok: true, refund: { state: "signed" } });
    expectRuntimeEqualsReplay(rig);
    // 実行済みの送金の記録は、chain を読まずに書ける（読み手が答えなくても）。
    rig.probes.observeInstead = () => ({ kind: "not_yet", reason: "receipt_absent" }) as unknown as TransactionObservationResult;
    const before = { ...rig.reads };
    expect(await rig.store.recordRefundSent(refundId, `0x${"ef".repeat(32)}`)).toMatchObject({ ok: true, refund: { state: "sent" } });
    expect(rig.reads).toEqual(before);
    expectRuntimeEqualsReplay(rig);
    delete rig.probes.observeInstead;
    // 2 つ目の予定は、送金の記録の保留で断る。読み込みの境（再起動）の後も同じ。
    expect(await rig.core.planRefund!(request, env)).toMatchObject({ ok: false, code: "already_planned_or_sent" });
    const again = await restart(rig);
    expectRuntimeEqualsReplay(again);
    expect(await again.core.planRefund!(request, envOf(again))).toMatchObject({ ok: false, code: "already_planned_or_sent" });
    expect(planned(again)).toHaveLength(1);
    // 運用者への答えと診断は固定の語だけ（hash・アドレス・path を出さない）。
    for (const line of [...rig.notes, ...again.notes].filter((note) => note.includes("refund"))) expect(line).not.toMatch(/0x|\//);
  });

  test("要求が同一性を省く → Router が持ち主を決める。すり替える（別の注文）→ identity_mismatch", async () => {
    const rig = await start();
    const first = await paidFinalized(rig, 1);
    const second = await paidFinalized(rig, 2);
    const env = envOf(rig);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: first.tx.hash, to: fromOf(1), amount: "103000", paymentId: second.paymentId }), env)).toMatchObject({ ok: false, code: "identity_mismatch" });
    expect(planned(rig)).toHaveLength(0);
    const omitted = await rig.core.planRefund!(requestOf(rig, { tx: first.tx.hash, to: fromOf(1), amount: "103000" }), env);
    expect(omitted).toMatchObject({ ok: true, refund: { paymentId: first.paymentId } });
    expectRuntimeEqualsReplay(rig);
  });

  test("chain に無い取引・読めない取引・失敗した取引・形の崩れた log は、予定を作らない（読めない ≠ 無い ≠ 食い違い）", async () => {
    const rig = await start();
    const { paymentId } = await paidFinalized(rig, 1);
    const env = envOf(rig);
    // receipt の無い取引: 「まだ載っていない」と区別できないので、無いとは言わず読めない（厳しい側）。
    const missing = await rig.core.planRefund!(requestOf(rig, { tx: hashOf("tx:nowhere"), to: fromOf(1), amount: "103000" }), env);
    expect(missing).toMatchObject({ ok: false, code: "inbound_unreadable" });
    // 失敗した取引（一致する log を持つ）: 無い。
    const reverted = authorizationTx({ label: "reverted", from: fromOf(70), to: TEST_HANDOVER_RECIPIENT.toLowerCase(), value: 5_000n, nonce: nonceOf(70), status: "0x0" });
    include(rig.world, reverted);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: reverted.hash, to: fromOf(70), amount: "5000", extra: {} }), env)).toMatchObject({ ok: false, code: "inbound_unconfirmed" });
    // 確定していない取引: まだ（読めない）。
    const fresh = authorizationTx({ label: "fresh", from: fromOf(71), to: TEST_HANDOVER_RECIPIENT.toLowerCase(), value: 5_000n, nonce: nonceOf(71) });
    include(rig.world, fresh, 2);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: fresh.hash, to: fromOf(71), amount: "5000" }), env)).toMatchObject({ ok: false, code: "inbound_unreadable" });
    // 使用の直後に送金の無い log・取り消しの入った取引: 食い違い。
    const noTransfer: StubTx = { hash: hashOf("tx:no-transfer"), status: "0x1", logs: [authorizationTx({ label: "x", from: fromOf(72), to: TEST_HANDOVER_RECIPIENT.toLowerCase(), value: 5_000n, nonce: nonceOf(72) }).logs[0]!], marksUsed: [[fromOf(72), nonceOf(72)]] };
    include(rig.world, noTransfer);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: noTransfer.hash, to: fromOf(72), amount: "5000" }), env)).toMatchObject({ ok: false, code: "inbound_conflict" });
    // 取り消しの log の入った取引・同じ authorization の 2 つの使用: 食い違い。
    const withCancel = bundleTx("with-cancel", [authorizationTx({ label: "c1", from: fromOf(73), to: TEST_HANDOVER_RECIPIENT.toLowerCase(), value: 5_000n, nonce: nonceOf(73) }), { hash: hashOf("tx:c2"), status: "0x1", logs: [canceledLog(fromOf(74), nonceOf(74))] }]);
    include(rig.world, withCancel);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: withCancel.hash, to: fromOf(73), amount: "5000" }), env)).toMatchObject({ ok: false, code: "inbound_conflict" });
    const twice = authorizationTx({ label: "twice", from: fromOf(75), to: TEST_HANDOVER_RECIPIENT.toLowerCase(), value: 5_000n, nonce: nonceOf(75) });
    const doubled = bundleTx("doubled", [twice, twice]);
    include(rig.world, doubled);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: doubled.hash, to: fromOf(75), amount: "5000" }), env)).toMatchObject({ ok: false, code: "inbound_conflict" });
    // 2 つ目の使用の送金が知らない受取先（対象は 1 つに見える）でも、同じ authorization の 2 つの使用は食い違い。
    const mine = authorizationTx({ label: "mine", from: fromOf(74), to: TEST_HANDOVER_RECIPIENT.toLowerCase(), value: 5_000n, nonce: nonceOf(74) });
    const elsewhere = authorizationTx({ label: "elsewhere", from: fromOf(74), to: `0x${"cd".repeat(20)}`, value: 5_000n, nonce: nonceOf(74) });
    const split = bundleTx("split", [mine, elsewhere]);
    include(rig.world, split);
    expect(await rig.core.planRefund!({ ...requestOf(rig, { tx: split.hash, to: fromOf(74), amount: "5000" }), manualClaim: true }, env)).toMatchObject({ ok: false, code: "inbound_conflict" });
    expect(planned(rig)).toHaveLength(0);
    expect(rowOf(rig, paymentId, "refund_planned")).toBeUndefined();
    expectRuntimeEqualsReplay(rig);
  });

  test("要求の形: 取引の鍵が正規でない・読み手の network でない → chain を読まずに断る。資産が読んだ proxy でない → out_of_scope", async () => {
    const rig = await start();
    const { tx } = await paidFinalized(rig, 1);
    const env = envOf(rig);
    const valid = requestOf(rig, { tx: tx.hash, to: fromOf(1), amount: "103000" });
    const reads = { ...rig.reads };
    expect(await rig.core.planRefund!({ ...valid, inboundKey: valid.inboundKey.toUpperCase() }, env)).toMatchObject({ ok: false, code: "malformed" });
    expect(await rig.core.planRefund!({ ...valid, inboundKey: `${MAINNET_NETWORK}|0x12` }, env)).toMatchObject({ ok: false, code: "malformed" });
    expect(await rig.core.planRefund!({ ...valid, network: "eip155:1", inboundKey: `eip155:1|${tx.hash}` }, env)).toMatchObject({ ok: false, code: "out_of_scope" });
    expect(rig.reads).toEqual(reads);
    expect(await rig.core.planRefund!({ ...valid, asset: `0x${"99".repeat(20)}` }, env)).toMatchObject({ ok: false, code: "out_of_scope" });
    expect(planned(rig)).toHaveLength(0);
  });

  test("封: 読み取りの結果は 1 度だけ・この取引のもの・同じ anchor のものだけ。store を直接呼ぶ偽の結果は断る", async () => {
    const rig = await start();
    const first = await paidFinalized(rig, 1);
    const second = await paidFinalized(rig, 2);
    const env = envOf(rig);
    const read = async (tx: string) => {
      const seen = await readRefundInbound(rig.reader, { network: MAINNET_NETWORK, transaction: tx, deadlineAt: rig.world.clock.ms + 30_000 });
      if (seen.kind !== "observed") throw new Error(`not observed: ${seen.kind}`);
      return seen.evidence;
    };
    const firstKey = settledInboundKeyOf(MAINNET_NETWORK, first.tx.hash)!;
    const planOf = (inboundKey: string) => ({ step: "plan", inboundKey }) as const;
    // 別の取引の読み取り: この要求のものでない。
    const otherKey = settledInboundKeyOf(MAINNET_NETWORK, second.tx.hash)!;
    const other = sealRefundChainEvidence(await read(second.tx.hash), [], planOf(firstKey));
    expect(await rig.store.planRefund(requestOf(rig, { tx: first.tx.hash, to: fromOf(1), amount: "103000" }), env, other)).toMatchObject({ ok: false, code: "chain_unverified" });
    // 使い済みの封（上で 1 度渡した）: 2 度目は使えない。
    expect(takeRefundChainEvidence(other, planOf(firstKey))).toBeUndefined();
    const mine = sealRefundChainEvidence(await read(first.tx.hash), [], planOf(firstKey));
    expect(takeRefundChainEvidence(mine, planOf(firstKey))).toBeDefined();
    expect(takeRefundChainEvidence(mine, planOf(firstKey))).toBeUndefined();
    // 同じ読み取りから 2 つ目の封は作れない（読み取りは封で使い切る）。
    const once = await read(first.tx.hash);
    expect(sealRefundChainEvidence(once, [], planOf(firstKey))).toBeDefined();
    expect(() => sealRefundChainEvidence(once, [], planOf(firstKey))).toThrow(RangeError);
    expect(() => sealRefundChainEvidence(once, [], planOf(otherKey))).toThrow(RangeError);
    // 予定の読み取りは署名の許しに使えない（別の段・別の対象の封は、受け取ると使い切られ、断られる）。
    const forPlan = sealRefundChainEvidence(await read(first.tx.hash), [], planOf(firstKey));
    expect(takeRefundChainEvidence(forPlan, { step: "sign", refundId: "00000000-0000-4000-8000-000000000001", paymentId: first.paymentId })).toBeUndefined();
    expect(takeRefundChainEvidence(forPlan, planOf(firstKey))).toBeUndefined();
    const forOther = sealRefundChainEvidence(await read(first.tx.hash), [], planOf(otherKey));
    expect(await rig.store.planRefund(requestOf(rig, { tx: first.tx.hash, to: fromOf(1), amount: "103000" }), env, forOther)).toMatchObject({ ok: false, code: "chain_unverified" });
    // 送信の側の確かめの組は外から見えず、足せない（問う口だけ）。
    const closed = sealRefundChainEvidence(await read(first.tx.hash), [], planOf(firstKey))!;
    expect(Object.keys(closed)).not.toContain("outboundClear");
    expect((closed as unknown as { outboundClear?: unknown }).outboundClear).toBeUndefined();
    expect(refundChainOutboundCleared(closed, "anything")).toBe(false);
    expect(Object.isFrozen(closed)).toBe(true);
    expect(() => Object.defineProperty(closed, "outboundCleared", { value: () => true })).toThrow(TypeError);
    expect(refundChainOutboundCleared(closed, "anything")).toBe(false);
    // 同じ形の作り物（prototype が同じ）でも、この module が作った封でなければ何も確かめていない。
    expect(refundChainOutboundCleared(Object.create(Object.getPrototypeOf(closed)) as typeof closed, "anything")).toBe(false);
    // 作り物の読み取り・作り物の送信の側の確かめは封にならない（投げる）。
    const forged = { ...(await read(first.tx.hash)) };
    expect(() => sealRefundChainEvidence(forged, [], planOf(firstKey))).toThrow(RangeError);
    const inbound = await read(first.tx.hash);
    expect(() => sealRefundChainEvidence(inbound, [{ kind: "refund_outbound_clear", key: "x", signingDigest: hashOf("x"), anchor: inbound.anchor }], planOf(firstKey))).toThrow(RangeError);
    expect(planned(rig)).toHaveLength(0);
    // 読んだ後・判定の前に止まった（同時の見届けが停止を見た）: 正しい読み取りでも、判定が断る。
    const sealed = sealRefundChainEvidence(await read(first.tx.hash), [], planOf(firstKey));
    rig.store.raiseHaltBarrier();
    expect(await rig.store.planRefund(requestOf(rig, { tx: first.tx.hash, to: fromOf(1), amount: "103000" }), env, sealed)).toMatchObject({ ok: false, code: "halted" });
  });

  test("封の振る舞いは外から変えられない: prototype を書き換えても、渡した配列を後から（読むたびに）変えても、確かめの組は変わらない", async () => {
    const { rig, paymentId, tx } = await signedNotIssued(await start(), 1);
    const inboundKey = settledInboundKeyOf(MAINNET_NETWORK, tx)!;
    const step = { step: "plan", inboundKey } as const;
    const read = async () => {
      const seen = await readRefundInbound(rig.reader, { network: MAINNET_NETWORK, transaction: tx, deadlineAt: rig.world.clock.ms + 30_000 });
      if (seen.kind !== "observed") throw new Error(`not observed: ${seen.kind}`);
      return seen.evidence;
    };
    // 送信の側の確かめの無い封の prototype に、何でも「確かめた」と答える口を足す・置き換える試み。
    const empty = sealRefundChainEvidence(await read(), [], step)!;
    const proto = Object.getPrototypeOf(empty) as Record<string, unknown>;
    const original = Object.getOwnPropertyDescriptor(proto, "outboundCleared");
    try {
      try {
        Object.defineProperty(proto, "outboundCleared", { value: () => true, configurable: true, writable: true });
      } catch {
        // 凍っていれば投げる（それでよい）。
      }
      expect(await rig.store.planRefund(requestOf(rig, { tx, to: fromOf(1), amount: "103000" }), envOf(rig), empty)).toMatchObject({ ok: false, code: "authorization_unconfirmed" });
      expect(Object.isFrozen(proto)).toBe(true);
    } finally {
      if (!Object.isFrozen(proto)) {
        if (original === undefined) delete proto["outboundCleared"];
        else Object.defineProperty(proto, "outboundCleared", original);
      }
    }
    // 読むたびに中身が変わる配列: 1 度目は本物の確かめ、2 度目からは作り物（確かめの鍵だけ別）。封は 1 度だけ写して確かめる。
    const wanted = outboundRecordOf(rig, paymentId);
    const wantedKey = outboundClearKeyOf(paymentId, wanted.statement.message.from, wanted.statement.message.nonce, wanted.signingDigest);
    const unrelatedClear = async (pin: { readonly number: bigint; readonly hash: string }) => {
      const clear = await readRefundOutbound(rig.reader, { deploymentId: rig.config.router.deploymentId, paymentId: "pay-unrelated", record: wanted }, outboundSettingsOf(rig), { deadlineAt: rig.world.clock.ms + 30_000, pin });
      if (clear.kind !== "clear") throw new Error(`not clear: ${clear.kind}`);
      return clear.evidence;
    };
    const inbound = await read();
    const clear = await unrelatedClear(inbound.anchor);
    const forged = { ...clear, key: wantedKey };
    let reads = 0;
    const shifting = new Proxy([clear], { get: (target, property, receiver) => (property === "0" ? (reads++ === 0 ? clear : forged) : Reflect.get(target, property, receiver)) });
    const sealed = sealRefundChainEvidence(inbound, shifting, step);
    expect(reads).toBe(1);
    expect(refundChainOutboundCleared(sealed!, wantedKey)).toBe(false);
    expect(await rig.store.planRefund(requestOf(rig, { tx, to: fromOf(1), amount: "103000" }), envOf(rig), sealed)).toMatchObject({ ok: false, code: "authorization_unconfirmed" });
    // 封の後に、渡した配列を変える: 封は作った時の写しのまま。
    const inbound2 = await read();
    const given: RefundOutboundClearLike[] = [await unrelatedClear(inbound2.anchor)];
    const later = sealRefundChainEvidence(inbound2, given, step)!;
    given[0] = forged;
    given.push(forged);
    expect(refundChainOutboundCleared(later, wantedKey)).toBe(false);
    expect(refundChainOutboundCleared(later, given[1]!.key)).toBe(false);
    expect(await rig.store.planRefund(requestOf(rig, { tx, to: fromOf(1), amount: "103000" }), envOf(rig), later)).toMatchObject({ ok: false, code: "authorization_unconfirmed" });
    expect(planned(rig)).toHaveLength(0);
  });

  test("見つかっていない載り直しの hash での申告: 発行した注文の authorization が別の hash に載り直した → 索引に無い hash でも持ち主から兄弟を引き、断る", async () => {
    const rig = await start();
    const created = await openOrder(rig, 1);
    const presented = credentialFor(rig, created, 1);
    expect((await rig.core.purchase({ ...orderInput(1), presented })).kind).toBe("issued");
    const settledTx = rowOf(rig, created.paymentId, "source_settled")!["txRef"] as string;
    const at = rig.world.chain.findTx(settledTx)!.block.number;
    const moved = paymentTx(authorizationOf(presented), "re-included");
    rig.world.chain.reorg(at, (number) => (number === at ? { txs: [fillerTx(moved.hash), moved] } : {}));
    rig.world.chain.mineMany(25);
    settleTags(rig.world.chain);
    // chain の時刻を、上流用の署名の期限の後へ（chain は壁の時計より前から始まる: P-T6）。
    ageChain(rig.world, BigInt(Math.floor(rig.world.wall.ms / 1000)) + 3_600n);
    expect(rig.world.chain.findTx(settledTx)).toBeUndefined();
    expect(rig.store.paymentsOfInbound(settledInboundKeyOf(MAINNET_NETWORK, moved.hash)!)).toEqual([]);
    // 要求は同一性を省く（申告だけの支払いのふり）。受取先は Router の今の受取先なので、持ち主を引かなければ申告として通ってしまう。
    const result = await rig.core.planRefund!({ ...requestOf(rig, { tx: moved.hash, to: fromOf(1), amount: "103000" }), manualClaim: true }, envOf(rig));
    expect(result).toMatchObject({ ok: false, code: "issued" });
    expect(planned(rig)).toHaveLength(0);
    expectRuntimeEqualsReplay(rig);
  });

  test("複数の authorization の入った取引: Router の対象が 2 つ → 予定を作らない。Router の対象 1 つと無関係の 1 つ → 対象は 1 つ、保留は集合の全部", async () => {
    const rig = await start();
    const one = await purchaseUntil(rig, 1, "purchase_after_bound");
    const two = await purchaseUntil(rig, 2, "purchase_after_bound");
    const both = bundleTx("both", [paymentTx(authorizationOf(one.presented), "p1"), paymentTx(authorizationOf(two.presented), "p2")]);
    include(rig.world, both);
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    const env = envOf(rig);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: both.hash, to: fromOf(1), amount: "103000" }), env)).toMatchObject({ ok: false, code: "inbound_conflict" });
    expect(planned(rig)).toHaveLength(0);

    const three = await purchaseUntil(rig, 3, "purchase_after_bound");
    const foreign = authorizationTx({ label: "foreign", from: fromOf(80), to: `0x${"cd".repeat(20)}`, value: 7n, nonce: nonceOf(80) });
    const mixed = bundleTx("mixed", [paymentTx(authorizationOf(three.presented), "p3"), foreign]);
    include(rig.world, mixed);
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    expect(rowOf(rig, three.paymentId, "source_reconciled")).toMatchObject({ outcome: "paid_finalized" });
    const result = await rig.core.planRefund!(requestOf(rig, { tx: mixed.hash, to: fromOf(3), amount: "103000" }), env);
    expect(result).toMatchObject({ ok: true, refund: { paymentId: three.paymentId } });
    const observed = rowOf(rig, three.paymentId, "refund_planned")!["observed"] as { authKey: string; authKeys: string[] };
    expect(observed.authKeys).toHaveLength(2);
    expect(observed.authKeys).toContain(observed.authKey);
    expectRuntimeEqualsReplay(rig);
  });

  test("集合が予定の行に書ける大きさ（64）を超える取引: 保留を書けないので予定を作らない（行の書き込みに進まない）", async () => {
    const rig = await start();
    const env = envOf(rig);
    const four = await purchaseUntil(rig, 4, "purchase_after_bound");
    const crowd = Array.from({ length: 64 }, (_, i) => authorizationTx({ label: `crowd-${i}`, from: fromOf(200 + i), to: `0x${"cd".repeat(20)}`, value: 7n, nonce: nonceOf(200 + i) }));
    const large = bundleTx("large", [paymentTx(authorizationOf(four.presented), "p4"), ...crowd]);
    include(rig.world, large);
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    const before = rig.journal.records.length;
    expect(await rig.core.planRefund!(requestOf(rig, { tx: large.hash, to: fromOf(4), amount: "103000" }), env)).toMatchObject({ ok: false, code: "inbound_conflict" });
    expect(rig.journal.records.slice(before).map((record) => record.event)).not.toContain("refund_planned");
  });

  test("決着の前の予定は断る（見届けが決着していない）。決着の後は通る", async () => {
    // 決済した注文（版 3 の settle）が、署名の後に落ちて `unknown` のまま、見届けがまだ: 返金の事実は揃っているが、決着が無い。
    const first = await start();
    const { paymentId } = await purchaseUntil(first, 1, "issue_after_sign");
    const rig = await restart(first);
    pastDeadlines(rig.world);
    const env = envOf(rig);
    const request = requestOf(rig, { tx: rowOf(rig, paymentId, "source_settled")!["txRef"] as string, to: fromOf(1), amount: "103000" });
    expect(rowOf(rig, paymentId, "source_reconciled")).toBeUndefined();
    expect(await rig.core.planRefund!(request, env)).toMatchObject({ ok: false, code: "sibling_unresolved" });
    await rig.core.witnessPass();
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "finalized" });
    expect(await rig.core.planRefund!(request, env)).toMatchObject({ ok: true });
    // 束縛だけの注文（決済の行が無い）の決着の前: 版の印が無いので断る（旧い例外にも入らない）。
    const abandoned = await paidFinalized(rig, 2, false);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: abandoned.tx.hash, to: fromOf(2), amount: "103000" }), env)).toMatchObject({ ok: false, code: "legacy_unconfirmed" });
  });

  test("受取先を入れ替えた後の、前の受取先への支払い: 履歴に無ければ断り、登録した受取先（過去）なら申告だけの支払いとして通る", async () => {
    const rig = await start();
    const previous = `0x${"ab".repeat(20)}`;
    const claim = authorizationTx({ label: "to-previous", from: fromOf(90), to: previous, value: 4_000n, nonce: nonceOf(90) });
    include(rig.world, claim);
    const env = envOf(rig);
    const request = { ...requestOf(rig, { tx: claim.hash, to: fromOf(90), amount: "4000", payTo: previous }), manualClaim: true };
    expect(await rig.core.planRefund!(request, env)).toMatchObject({ ok: false, code: "inbound_unconfirmed" });
    expect(await rig.store.registerHandoverRecipient({ network: MAINNET_NETWORK, asset: rig.config.router.handover.profiles[0]!.source.asset, payTo: previous })).toBe("registered");
    const result = await rig.core.planRefund!(request, env);
    expect(result).toMatchObject({ ok: true, refund: { paymentId: claimPaymentIdOf(settledInboundKeyOf(MAINNET_NETWORK, claim.hash)!), to: fromOf(90).toLowerCase() } });
    const refundId = (result as { refund: { refundId: string } }).refund.refundId;
    expect(await rig.core.markRefundSigned!(refundId, env)).toMatchObject({ ok: true });
    expectRuntimeEqualsReplay(rig);
  });

  test("設定にある署名を返す形の受取先への、購入の無い支払いは申告の対象（設計 §7.2）。受取先を知らない env では断る", async () => {
    const rig = await start();
    const claim = authorizationTx({ label: "to-current", from: fromOf(91), to: TEST_HANDOVER_RECIPIENT.toLowerCase(), value: 4_000n, nonce: nonceOf(91) });
    include(rig.world, claim);
    const request = { ...requestOf(rig, { tx: claim.hash, to: fromOf(91), amount: "4000" }), manualClaim: true };
    expect(await rig.core.planRefund!(request, { ...refundEnvOf(undefined), policy: "manual" })).toMatchObject({ ok: false, code: "inbound_unconfirmed" });
    expect(await rig.core.planRefund!(request, envOf(rig))).toMatchObject({ ok: true });
  });

  test("受取先の履歴には注文の受取先も入る: 設定にも登録にも無いが、注文が使った受取先への購入の無い支払いは申告の対象", async () => {
    const rig = await start();
    const claim = authorizationTx({ label: "to-order-recipient", from: fromOf(92), to: TEST_HANDOVER_RECIPIENT.toLowerCase(), value: 4_000n, nonce: nonceOf(92) });
    include(rig.world, claim);
    const request = { ...requestOf(rig, { tx: claim.hash, to: fromOf(92), amount: "4000" }), manualClaim: true };
    const bare: RefundEnv = { ...refundEnvOf(undefined), policy: "manual" };
    expect(await rig.core.planRefund!(request, bare)).toMatchObject({ ok: false, code: "inbound_unconfirmed" });
    // 昇格した注文（journal の `created`）の受取先。
    await paidFinalized(rig, 1);
    expect(await rig.core.planRefund!(request, bare)).toMatchObject({ ok: true });
  });

  test("読み手の答えを信じない: 別の取引の観測・使用の後の送金の送り主が違う・形の崩れた log・使用の無い取引", async () => {
    const rig = await start();
    const env = envOf(rig);
    const a = authorizationTx({ label: "a", from: fromOf(76), to: TEST_HANDOVER_RECIPIENT.toLowerCase(), value: 5_000n, nonce: nonceOf(76) });
    const b = authorizationTx({ label: "b", from: fromOf(77), to: TEST_HANDOVER_RECIPIENT.toLowerCase(), value: 5_000n, nonce: nonceOf(77) });
    include(rig.world, a);
    include(rig.world, b);
    // `a` を聞かれて `b` の観測を返す読み手。
    const bSeen = await rig.reader.observeTransaction({ transaction: b.hash, anchor: "finalized", deadlineAt: rig.world.clock.ms + 30_000 });
    expect(bSeen.kind).toBe("observed");
    rig.probes.observeInstead = (request) => (request.transaction === a.hash ? bSeen : undefined);
    expect(await rig.core.planRefund!({ ...requestOf(rig, { tx: a.hash, to: fromOf(76), amount: "5000" }), manualClaim: true }, env)).toMatchObject({ ok: false, code: "inbound_unreadable" });
    // 確定でない anchor・形の崩れた hash の観測も、読めないと同じ（そのままの観測は読める: 対照）。
    delete rig.probes.observeInstead;
    const aSeen = await rig.reader.observeTransaction({ transaction: a.hash, anchor: "finalized", deadlineAt: rig.world.clock.ms + 30_000 });
    if (aSeen.kind !== "observed" || aSeen.transaction !== a.hash) throw new Error("a not observed");
    const readA = () => readRefundInbound(rig.reader, { network: MAINNET_NETWORK, transaction: a.hash, deadlineAt: rig.world.clock.ms + 30_000 });
    rig.probes.observeInstead = (request) => (request.transaction === a.hash ? aSeen : undefined);
    expect((await readA()).kind).toBe("observed");
    for (const [label, skewed] of [
      ["latest", { ...aSeen, anchor: { ...aSeen.anchor, kind: "latest" } }],
      ["anchor hash", { ...aSeen, anchor: { ...aSeen.anchor, hash: "0xnope" } }],
      ["inclusion hash", { ...aSeen, inclusion: { ...aSeen.inclusion, hash: aSeen.inclusion.hash.toUpperCase() } }],
      ["inclusion above the finalized anchor", { ...aSeen, inclusion: { ...aSeen.inclusion, number: aSeen.anchor.number + 1n } }],
    ] as const) {
      rig.probes.observeInstead = (request) => (request.transaction === a.hash ? (skewed as TransactionObservationResult) : undefined);
      expect((await readA()).kind, label).toBe("pending");
      expect(await rig.core.planRefund!({ ...requestOf(rig, { tx: a.hash, to: fromOf(76), amount: "5000" }), manualClaim: true }, env), label).toMatchObject({ ok: false, code: "inbound_unreadable" });
    }
    delete rig.probes.observeInstead;
    const otherSender: StubTx = { hash: hashOf("tx:other-sender"), status: "0x1", logs: [authorizationTx({ label: "o", from: fromOf(78), to: TEST_HANDOVER_RECIPIENT.toLowerCase(), value: 5_000n, nonce: nonceOf(78) }).logs[0]!, transferLog(fromOf(79), TEST_HANDOVER_RECIPIENT.toLowerCase(), 5_000n)] };
    include(rig.world, otherSender);
    expect(await rig.core.planRefund!({ ...requestOf(rig, { tx: otherSender.hash, to: fromOf(78), amount: "5000" }), manualClaim: true }, env)).toMatchObject({ ok: false, code: "inbound_conflict" });
    const used = authorizationTx({ label: "m", from: fromOf(82), to: TEST_HANDOVER_RECIPIENT.toLowerCase(), value: 5_000n, nonce: nonceOf(82) });
    const malformed: StubTx = { hash: hashOf("tx:malformed"), status: "0x1", logs: [{ ...used.logs[0]!, topics: used.logs[0]!.topics.slice(0, 2) }, used.logs[1]!] };
    include(rig.world, malformed);
    expect(await rig.core.planRefund!({ ...requestOf(rig, { tx: malformed.hash, to: fromOf(82), amount: "5000" }), manualClaim: true }, env)).toMatchObject({ ok: false, code: "inbound_conflict" });
    const transferOnly: StubTx = { hash: hashOf("tx:transfer-only"), status: "0x1", logs: [transferLog(fromOf(83), TEST_HANDOVER_RECIPIENT.toLowerCase(), 5_000n)] };
    include(rig.world, transferOnly);
    expect(await rig.core.planRefund!({ ...requestOf(rig, { tx: transferOnly.hash, to: fromOf(83), amount: "5000" }), manualClaim: true }, env)).toMatchObject({ ok: false, code: "inbound_unconfirmed" });
    // 読み手が別の network を読む: 読む関数は使わせない（呼び出しの誤り）。
    await expect(readRefundInbound(rig.reader, { network: "eip155:1", transaction: a.hash, deadlineAt: rig.world.clock.ms + 1_000 })).rejects.toThrow(RangeError);
    expect(planned(rig)).toHaveLength(0);
  });

  test("受信の取引の送金が、持ち主の注文の束縛と違う（額・受取先）→ 食い違い", async () => {
    const rig = await start();
    const { presented } = await purchaseUntil(rig, 1, "purchase_after_bound");
    const a = authorizationOf(presented);
    const skewed = authorizationTx({ label: "skewed", from: a.from.toLowerCase(), to: a.to.toLowerCase(), value: BigInt(a.value) - 1n, nonce: a.nonce.toLowerCase() });
    include(rig.world, skewed);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: skewed.hash, to: fromOf(1), amount: "102999" }), envOf(rig))).toMatchObject({ ok: false, code: "inbound_conflict" });
  });
});

describe("送信の側も Router が読む", () => {
  test("署名の後に落ちた注文: Router が確定の anchor で上流用の署名を「期限の後も使われていない」と確かめた時だけ返せる", async () => {
    const { rig, paymentId, tx, outbound } = await signedNotIssued(await start(), 1);
    const states: string[] = [];
    rig.probes.stateInstead = (request) => {
      states.push(request.binding.from.toLowerCase());
      return undefined;
    };
    const result = await rig.core.planRefund!(requestOf(rig, { tx, to: fromOf(1), amount: "103000" }), envOf(rig));
    expect(result).toMatchObject({ ok: true, refund: { paymentId } });
    expect(states).toContain(outbound.from.toLowerCase());
    expectRuntimeEqualsReplay(rig);
  });

  test("unused claim alone: 発行した上流用の署名が使われている時、運用者の「使われていない」という申告だけでは放さない", async () => {
    const { rig, tx, outbound } = await signedNotIssued(await start(), 1);
    const used = authorizationTx({ label: "upstream-used", from: outbound.from.toLowerCase(), to: outbound.to.toLowerCase(), value: BigInt(outbound.value), nonce: outbound.nonce.toLowerCase() });
    include(rig.world, used);
    const claim = { unused: [{ network: MAINNET_NETWORK, asset: rig.config.router.handover.profiles[0]!.source.asset, from: outbound.from, nonce: outbound.nonce, result: "cancelled_without_transfer", block: { number: "1", hash: hashOf("claimed") } }], outbound: [{ paymentId: "x", basis: "operator says so" }] };
    const result = await rig.core.planRefund!(requestOf(rig, { tx, to: fromOf(1), amount: "103000", extra: claim }), envOf(rig));
    expect(result).toMatchObject({ ok: false, code: "outbound_used" });
    expect(planned(rig)).toHaveLength(0);
  });

  test("返金の読み取りの探索の幅は変えない（P-T13b の 3d は見届けだけ）: 2,000 block より古い取り消しは、見届けの幅（12,000）の内でも、返金では放さない", async () => {
    const old = await signedNotIssued(await start(), 1);
    expect([old.rig.config.inboundEvidence.logWindowBlocks, old.rig.config.inboundEvidence.witnessLogWindowBlocks]).toEqual([2_000, 12_000]);
    const cancelOnly: StubTx = { hash: hashOf("tx:cancel-only-old"), status: "0x1", logs: [canceledLog(old.outbound.from.toLowerCase(), old.outbound.nonce.toLowerCase())], marksUsed: [[old.outbound.from.toLowerCase(), old.outbound.nonce.toLowerCase()]] };
    // 取り消しは、確定の block より 2,100 block 以上前（返金の探索の範囲の外、見届けの幅の内）。
    include(old.rig.world, cancelOnly, 2_100);
    const windows: unknown[] = [];
    const seen = old.rig.reader.searchAuthorizationEvents.bind(old.rig.reader);
    (old.rig.reader as { searchAuthorizationEvents: EvidenceReader["searchAuthorizationEvents"] }).searchAuthorizationEvents = async (request) => {
      windows.push(request.window);
      return seen(request);
    };
    expect(await old.rig.core.planRefund!(requestOf(old.rig, { tx: old.tx, to: fromOf(1), amount: "103000" }), envOf(old.rig))).toMatchObject({ ok: false });
    expect(planned(old.rig)).toHaveLength(0);
    // 返金の読み取りは、見届けの幅を頼まない。
    expect(windows.length).toBeGreaterThan(0);
    expect(windows).not.toContain("witness");
    // 対照: 同じ取り消しが範囲の内（25 block 前）なら放す（下の試験）。
  });

  test("上流用の署名の取り消し: 送金の log が無ければ放す。取り消しの取引に送金の log があれば放さない", async () => {
    const plain = await signedNotIssued(await start(), 1);
    const cancelOnly: StubTx = { hash: hashOf("tx:cancel-only"), status: "0x1", logs: [canceledLog(plain.outbound.from.toLowerCase(), plain.outbound.nonce.toLowerCase())], marksUsed: [[plain.outbound.from.toLowerCase(), plain.outbound.nonce.toLowerCase()]] };
    include(plain.rig.world, cancelOnly);
    // 取り消しの取引の取り込みが確定の anchor より上と答える読み手（食い違い）: 取り消しにしない（放さない）。
    const skewed = async (request: Parameters<EvidenceReader["observeTransaction"]>[0]) => {
      if (request.transaction !== cancelOnly.hash) return undefined;
      delete plain.rig.probes.observeInstead;
      try {
        const real = await plain.rig.reader.observeTransaction(request);
        return real.kind === "observed" ? ({ ...real, inclusion: { ...real.inclusion, number: real.anchor.number + 1n } } as TransactionObservationResult) : real;
      } finally {
        plain.rig.probes.observeInstead = skewed;
      }
    };
    plain.rig.probes.observeInstead = skewed;
    expect(await plain.rig.core.planRefund!(requestOf(plain.rig, { tx: plain.tx, to: fromOf(1), amount: "103000" }), envOf(plain.rig))).toMatchObject({ ok: false, code: "outbound_unresolved" });
    delete plain.rig.probes.observeInstead;
    expect(await plain.rig.core.planRefund!(requestOf(plain.rig, { tx: plain.tx, to: fromOf(1), amount: "103000" }), envOf(plain.rig))).toMatchObject({ ok: true });

    const moved = await signedNotIssued(await start(), 2);
    const { from, nonce, to, value } = moved.outbound;
    const cancelWithTransfer: StubTx = { hash: hashOf("tx:cancel-transfer"), status: "0x1", logs: [canceledLog(from.toLowerCase(), nonce.toLowerCase()), transferLog(from.toLowerCase(), to.toLowerCase(), BigInt(value))], marksUsed: [[from.toLowerCase(), nonce.toLowerCase()]] };
    include(moved.rig.world, cancelWithTransfer);
    expect(await moved.rig.core.planRefund!(requestOf(moved.rig, { tx: moved.tx, to: fromOf(2), amount: "103000" }), envOf(moved.rig))).toMatchObject({ ok: false, code: "outbound_unresolved" });
    expect(planned(moved.rig)).toHaveLength(0);
  });

  for (const crash of ["after_authorization_row", "issue_after_sign", "issue_after_vault_put"] as const) {
    test(`署名の前の記録の行がある注文（${crash} で落ちた。発行の記録は無い）: 発行の記録が無いことで省かず、必ず送信の側を読む。使われていれば断り、期限の後の未使用なら返せる`, async () => {
      const used = await signedNotIssued(await start(), 1, undefined, crash);
      const seen: string[] = [];
      used.rig.probes.stateInstead = (request) => {
        seen.push(request.binding.from.toLowerCase());
        return undefined;
      };
      include(used.rig.world, authorizationTx({ label: `upstream-used-${crash}`, from: used.outbound.from.toLowerCase(), to: used.outbound.to.toLowerCase(), value: BigInt(used.outbound.value), nonce: used.outbound.nonce.toLowerCase() }));
      expect(await used.rig.core.planRefund!(requestOf(used.rig, { tx: used.tx, to: fromOf(1), amount: "103000" }), envOf(used.rig))).toMatchObject({ ok: false, code: "outbound_used" });
      expect(seen).toContain(used.outbound.from.toLowerCase());
      expect(planned(used.rig)).toHaveLength(0);

      const unused = await signedNotIssued(await start(), 1, undefined, crash);
      const reads = unused.rig.reads.state;
      const result = await unused.rig.core.planRefund!(requestOf(unused.rig, { tx: unused.tx, to: fromOf(1), amount: "103000" }), envOf(unused.rig));
      expect(result).toMatchObject({ ok: true, refund: { paymentId: unused.paymentId } });
      expect(unused.rig.reads.state).toBeGreaterThan(reads);
      const refundId = (result as { refund: { refundId: string } }).refund.refundId;
      expect(await unused.rig.core.markRefundSigned!(refundId, envOf(unused.rig))).toMatchObject({ ok: true });
      expectRuntimeEqualsReplay(unused.rig);
    });
  }

  test("まだ使える上流用の署名（確定の anchor の時刻が validBefore の前）は放さない", async () => {
    const { rig, paymentId, tx } = await signedNotIssued(await start(), 1);
    const inbound = await readRefundInbound(rig.reader, { network: MAINNET_NETWORK, transaction: tx, deadlineAt: rig.world.clock.ms + 30_000 });
    if (inbound.kind !== "observed") throw new Error("not observed");
    const record = outboundRecordOf(rig, paymentId);
    const pin = inbound.evidence.anchor;
    // 対照: 記録した文（期限は確定の anchor の時刻より前）なら放す。
    const control = await readRefundOutbound(rig.reader, { deploymentId: rig.config.router.deploymentId, paymentId, record }, outboundSettingsOf(rig), { deadlineAt: rig.world.clock.ms + 30_000, pin });
    if (control.kind !== "clear") throw new Error(`not clear: ${control.kind}`);
    // 送信の側の確かめも封で使い切る: 同じ確かめの重複は投げ、1 度封に使った確かめは別の読み取りと封にできない。
    const step = { step: "plan", inboundKey: settledInboundKeyOf(MAINNET_NETWORK, tx)! } as const;
    expect(() => sealRefundChainEvidence(inbound.evidence, [control.evidence, control.evidence], step)).toThrow(RangeError);
    expect(refundChainOutboundCleared(sealRefundChainEvidence(inbound.evidence, [control.evidence], step)!, control.evidence.key)).toBe(true);
    expect(control.evidence.signingDigest).toBe(record.signingDigest);
    const another = await readRefundInbound(rig.reader, { network: MAINNET_NETWORK, transaction: tx, deadlineAt: rig.world.clock.ms + 30_000 });
    if (another.kind !== "observed") throw new Error("not observed");
    expect(() => sealRefundChainEvidence(another.evidence, [control.evidence], step)).toThrow(RangeError);
    // 期限が確定の anchor の時刻より後の文: まだ使える（放さない）。
    const stillValid = alteredRecordOf(rig, paymentId, { validBefore: (BigInt(rig.world.chain.head().timestamp) + 86_400n).toString() });
    expect((await readRefundOutbound(rig.reader, { deploymentId: rig.config.router.deploymentId, paymentId, record: stillValid }, outboundSettingsOf(rig), { deadlineAt: rig.world.clock.ms + 30_000, pin })).kind).toBe("unresolved");
    // 記録の digest と合わない文・domain が記録の network と資産のものでない文は、読む前に投げる（照らす値を作らない）。
    const settings = outboundSettingsOf(rig);
    const at = { deadlineAt: rig.world.clock.ms + 30_000, pin };
    // 固定は、この module が確定の読み取りから作った印だけ: 同じ番号と hash の写し・確定していない正規の block の参照は投げる（決着を作らない）。
    const head = rig.world.chain.head();
    for (const plain of [{ number: pin.number, hash: pin.hash }, { number: head.number, hash: head.hash }]) {
      await expect(readRefundOutbound(rig.reader, { deploymentId: rig.config.router.deploymentId, paymentId, record }, settings, { deadlineAt: at.deadlineAt, pin: plain })).rejects.toThrow(RangeError);
    }
    // 固定を省いた・undefined の読み取りは、固定の無い決着に落とさず、読む前に投げる。
    const stateReads = rig.reads.state;
    for (const missing of [{ deadlineAt: at.deadlineAt }, { deadlineAt: at.deadlineAt, pin: undefined }]) {
      await expect(readRefundOutbound(rig.reader, { deploymentId: rig.config.router.deploymentId, paymentId, record }, settings, missing as unknown as typeof at)).rejects.toThrow(RangeError);
    }
    expect(rig.reads.state).toBe(stateReads);
    // 公開の見届けの決着は固定を受けない: 呼ぶ側が確定していない block を渡しても、決着の anchor は読み手の今の確定の block。
    const m = record.statement.message;
    const ref = { deploymentId: rig.config.router.deploymentId, paymentId, bound: { network: record.network, asset: record.asset, from: m.from, to: m.to, value: m.value, validAfter: m.validAfter, validBefore: m.validBefore, nonce: m.nonce } };
    const witnessed = await witnessReconciliation(rig.reader, settlementExpectationOf(ref, settings), ref, { knownTransactions: [], deadlineAt: at.deadlineAt, pin: { number: head.number, hash: head.hash } } as Parameters<typeof witnessReconciliation>[3]);
    expect(witnessed.kind).toBe("expired");
    expect(witnessed.kind === "expired" ? witnessed.evidence.finalizedAnchor.number : undefined).not.toBe(head.number);
    expect(head.number).toBeGreaterThan(pin.number);
    const mismatched = { ...record, statement: { ...record.statement, message: { ...record.statement.message, validBefore: "1" } } };
    await expect(readRefundOutbound(rig.reader, { deploymentId: rig.config.router.deploymentId, paymentId, record: mismatched }, settings, at)).rejects.toThrow(RangeError);
    await expect(readRefundOutbound(rig.reader, { deploymentId: rig.config.router.deploymentId, paymentId, record: { ...record, asset: `0x${"12".repeat(20)}` } }, settings, at)).rejects.toThrow(RangeError);
    await expect(readRefundOutbound(rig.reader, { deploymentId: rig.config.router.deploymentId, paymentId, record: { ...record, network: "eip155:1" } }, settings, at)).rejects.toThrow(RangeError);
    // 文と digest は互いに合うが、署名した domain（token と chain）が記録の資産・network と違う: 読まない（別の contract の署名を、記録の資産で読まない）。
    for (const domain of [{ verifyingContract: `0x${"12".repeat(20)}` }, { chainId: "1" }]) {
      const statement = { domain: { ...record.statement.domain, ...domain }, message: record.statement.message };
      const otherDomain = { ...record, statement, signingDigest: eip3009SigningDigestOf(statement)! };
      await expect(readRefundOutbound(rig.reader, { deploymentId: rig.config.router.deploymentId, paymentId, record: otherDomain }, settings, at)).rejects.toThrow(RangeError);
    }
  });

  test("送信の側の確かめは記録した文（signingDigest）に結び付く: 期限だけ変えた文で読んだ確かめでは予定しない", async () => {
    const { rig, paymentId, tx } = await signedNotIssued(await start(), 1);
    const inbound = await readRefundInbound(rig.reader, { network: MAINNET_NETWORK, transaction: tx, deadlineAt: rig.world.clock.ms + 30_000 });
    if (inbound.kind !== "observed") throw new Error("not observed");
    // 期限だけ短くした文（digest はその文から計算し直し、文と digest は合う）: 読み取りは放すが、行の記録の digest とは違う。
    const record = outboundRecordOf(rig, paymentId);
    const altered = alteredRecordOf(rig, paymentId, { validBefore: (BigInt(record.statement.message.validBefore) - 1n).toString() });
    const clear = await readRefundOutbound(rig.reader, { deploymentId: rig.config.router.deploymentId, paymentId, record: altered }, outboundSettingsOf(rig), { deadlineAt: rig.world.clock.ms + 30_000, pin: inbound.evidence.anchor });
    expect(clear.kind).toBe("clear");
    expect(clear.kind === "clear" ? clear.evidence.signingDigest : undefined).not.toBe(record.signingDigest);
    const step = { step: "plan", inboundKey: settledInboundKeyOf(MAINNET_NETWORK, tx)! } as const;
    const sealed = clear.kind === "clear" ? sealRefundChainEvidence(inbound.evidence, [clear.evidence], step) : undefined;
    const result = await rig.store.planRefund(requestOf(rig, { tx, to: fromOf(1), amount: "103000" }), envOf(rig), sealed);
    expect(result).toMatchObject({ ok: false, code: "authorization_unconfirmed" });
    expect(planned(rig)).toHaveLength(0);
  });

  test("発行した注文の上流用の署名が chain で使われた → 返さない", async () => {
    const rig = await start();
    const { paymentId } = await purchaseUntil(rig, 1);
    expect(eventsOf(rig, paymentId)).toContain("handover_issued");
    const signed = rowOf(rig, paymentId, "handover_authorization")!;
    include(rig.world, authorizationTx({ label: "issued-used", from: (signed["from"] as string).toLowerCase(), to: (signed["to"] as string).toLowerCase(), value: BigInt(signed["value"] as string), nonce: (signed["nonce"] as string).toLowerCase() }));
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    const tx = rowOf(rig, paymentId, "source_settled")!["txRef"] as string;
    const result = await rig.core.planRefund!(requestOf(rig, { tx, to: fromOf(1), amount: "103000" }), envOf(rig));
    expect(result.ok).toBe(false);
    expect(["issued", "outbound_used"]).toContain((result as { code: string }).code);
    expect(planned(rig)).toHaveLength(0);
  });

  test("署名者を入れ替えて再起動した後の、署名の後に落ちた注文: 前の署名者の署名の取り消しに送金があれば署名の許しを断り、送金の無い取り消しなら許す", async () => {
    const withTransfer = await (async () => {
      const first = await start();
      return signedNotIssued(first, 1, { ...first.world, kit: createSigningKit() });
    })();
    const env = envOf(withTransfer.rig);
    const request = requestOf(withTransfer.rig, { tx: withTransfer.tx, to: fromOf(1), amount: "103000" });
    const planned1 = await withTransfer.rig.core.planRefund!(request, env);
    expect(planned1.ok).toBe(true);
    const { from, nonce, to, value } = withTransfer.outbound;
    include(withTransfer.rig.world, { hash: hashOf("tx:rotated-cancel-transfer"), status: "0x1", logs: [canceledLog(from.toLowerCase(), nonce.toLowerCase()), transferLog(from.toLowerCase(), to.toLowerCase(), BigInt(value))], marksUsed: [[from.toLowerCase(), nonce.toLowerCase()]] });
    const id1 = (planned1 as { refund: { refundId: string } }).refund.refundId;
    expect(await withTransfer.rig.core.markRefundSigned!(id1, env)).toMatchObject({ ok: false, code: "outbound_unresolved" });
    expect(eventsOf(withTransfer.rig).filter((event) => event === "refund_signed")).toHaveLength(0);

    const cancelOnly = await (async () => {
      const first = await start();
      return signedNotIssued(first, 1, { ...first.world, kit: createSigningKit() });
    })();
    const o = cancelOnly.outbound;
    include(cancelOnly.rig.world, { hash: hashOf("tx:rotated-cancel-only"), status: "0x1", logs: [canceledLog(o.from.toLowerCase(), o.nonce.toLowerCase())], marksUsed: [[o.from.toLowerCase(), o.nonce.toLowerCase()]] });
    const env2 = envOf(cancelOnly.rig);
    const planned2 = await cancelOnly.rig.core.planRefund!(requestOf(cancelOnly.rig, { tx: cancelOnly.tx, to: fromOf(1), amount: "103000" }), env2);
    expect(planned2.ok).toBe(true);
    const again = await restart(cancelOnly.rig);
    const id2 = (planned2 as { refund: { refundId: string } }).refund.refundId;
    expect(await again.core.markRefundSigned!(id2, envOf(again))).toMatchObject({ ok: true });
    expectRuntimeEqualsReplay(again);
  });

  test("再起動の確かめ直しで支払いを確かめた注文（paid_undelivered）: 見届けの決着の後に予定し、署名の許しまで通る", async () => {
    const first = await start();
    const { paymentId } = await purchaseUntil(first, 1, "purchase_after_acknowledged");
    const rig = await restart(first);
    expect(eventsOf(rig, paymentId)).toContain("source_settled");
    expect(rig.store.byPaymentId(paymentId)?.status).toBe("paid_undelivered");
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "finalized" });
    const env = envOf(rig);
    const result = await rig.core.planRefund!(requestOf(rig, { tx: rowOf(rig, paymentId, "source_settled")!["txRef"] as string, to: fromOf(1), amount: "103000" }), env);
    expect(result).toMatchObject({ ok: true, refund: { paymentId } });
    const refundId = (result as { refund: { refundId: string } }).refund.refundId;
    expect(await rig.core.markRefundSigned!(refundId, env)).toMatchObject({ ok: true });
    expectRuntimeEqualsReplay(rig);
  });

  test("回復の柵（再起動の後の確かめ直しが済んでいない）のもとでは予定しない。確かめ直しが済めば通る", async () => {
    const first = await start();
    const { tx } = await paidFinalized(first, 1);
    await purchaseUntil(first, 2, "purchase_after_acknowledged");
    const notYet = () => ({ kind: "not_yet", reason: "rpc_unavailable" }) as unknown as TransactionObservationResult;
    const rig = await restart(first, { probes: { observeInstead: notYet } });
    expect(rig.store.recoveryPending).toBe(true);
    delete rig.probes.observeInstead;
    const request = requestOf(rig, { tx: tx.hash, to: fromOf(1), amount: "103000" });
    expect(await rig.core.planRefund!(request, envOf(rig))).toMatchObject({ ok: false, code: "recovery_pending" });
    expect(planned(rig)).toHaveLength(0);
    await rig.core.recoverObservations();
    expect(rig.store.recoveryPending).toBe(false);
    expect(await rig.core.planRefund!(request, envOf(rig))).toMatchObject({ ok: true });
  });

  test("送信の側の読み取りで停止を見たら、停止をその注文に記録して断る", async () => {
    const { rig, paymentId, tx, outbound } = await signedNotIssued(await start(), 1);
    const head = rig.world.chain.head();
    rig.probes.stateInstead = (request) =>
      request.binding.from.toLowerCase() === outbound.from.toLowerCase() ? ({ kind: "assumption_broken", break: { cause: "implementation_malformed", block: { number: head.number, hash: head.hash } } } as unknown as AuthorizationStateResult) : undefined;
    expect(await rig.core.planRefund!(requestOf(rig, { tx, to: fromOf(1), amount: "103000" }), envOf(rig))).toMatchObject({ ok: false, code: "halted" });
    expect(rig.store.markedHalted).toBe(true);
    expect(recordsOf(rig).some((record) => record.event === "deployment_halted" && JSON.stringify(record.patch).includes(paymentId))).toBe(true);
    expect(planned(rig)).toHaveLength(0);
  });

  test("上流用の署名の状態が読めない → 断る（無いとは言わない）", async () => {
    const { rig, tx, outbound } = await signedNotIssued(await start(), 1);
    rig.probes.stateInstead = (request) => (request.binding.from.toLowerCase() === outbound.from.toLowerCase() ? ({ kind: "not_yet", reason: "rpc_unavailable" } as unknown as AuthorizationStateResult) : undefined);
    expect(await rig.core.planRefund!(requestOf(rig, { tx, to: fromOf(1), amount: "103000" }), envOf(rig))).toMatchObject({ ok: false, code: "outbound_unresolved" });
    // 読み手が投げる: 同じく断る（約束を破った読み手の答えを、無いとは言わない）。
    rig.probes.stateInstead = (request) => {
      if (request.binding.from.toLowerCase() === outbound.from.toLowerCase()) throw new Error("reader failed");
      return undefined;
    };
    expect(await rig.core.planRefund!(requestOf(rig, { tx, to: fromOf(1), amount: "103000" }), envOf(rig))).toMatchObject({ ok: false, code: "outbound_unresolved" });
    expect(planned(rig)).toHaveLength(0);
  });

  test("受信の側と送信の側の確定の anchor: 送信の側の状態は受信の側の anchor に固定して読む（読む間に進んでも揃う）。揃わない答え・揃わない読み取りは封にならない", async () => {
    const { rig, paymentId, tx, outbound } = await signedNotIssued(await start(), 1);
    let moved = false;
    const pins: unknown[] = [];
    rig.probes.stateInstead = (request) => {
      if (request.binding.from.toLowerCase() === outbound.from.toLowerCase()) {
        pins.push((request as { pin?: unknown }).pin);
        if (!moved) {
          moved = true;
          rig.world.chain.mineMany(3);
          settleTags(rig.world.chain);
        }
      }
      return undefined;
    };
    const request = requestOf(rig, { tx, to: fromOf(1), amount: "103000" });
    // 送信の側の状態の読み取りは、受信の側の anchor を pin として渡す（読み手が選んだ確定の block を後で照らすのではない）。読む間に chain が進んでも揃う。
    const firstPlan = await rig.core.planRefund!(request, envOf(rig));
    expect(firstPlan).toMatchObject({ ok: true });
    expect(moved).toBe(true);
    const inboundAnchor = rowOf(rig, paymentId, "refund_planned")?.["observed"] as { anchor: { number: string; hash: string } } | undefined;
    expect(pins).toHaveLength(1);
    expect(pins[0]).toMatchObject({ hash: inboundAnchor?.anchor.hash, number: BigInt(inboundAnchor?.anchor.number ?? "0") });
    expect(await rig.store.cancelRefund((firstPlan as { refund: { refundId: string } }).refund.refundId)).toMatchObject({ ok: true });
    // 読み手が pin と違う確定の block の答えを返した: 放さない。
    rig.probes.stateInstead = (state) =>
      state.binding.from.toLowerCase() === outbound.from.toLowerCase() ? ({ kind: "observed", anchor: { kind: "finalized", number: 1n, hash: hashOf("elsewhere"), timestamp: 4_000_000_000n }, used: false } as unknown as AuthorizationStateResult) : undefined;
    expect(await rig.core.planRefund!(request, envOf(rig))).toMatchObject({ ok: false, code: "outbound_unresolved" });
    delete rig.probes.stateInstead;
    expect(planned(rig)).toHaveLength(1);
    // 封も anchor を照らす: 別の anchor の受信の側の読み取りと、送信の側の確かめは 1 つの封にならない。
    const inboundAt = async () => {
      const seen = await readRefundInbound(rig.reader, { network: MAINNET_NETWORK, transaction: tx, deadlineAt: rig.world.clock.ms + 30_000 });
      if (seen.kind !== "observed") throw new Error(`not observed: ${seen.kind}`);
      return seen.evidence;
    };
    const older = await inboundAt();
    rig.world.chain.mineMany(3);
    settleTags(rig.world.chain);
    const newer = await inboundAt();
    expect(newer.anchor.number).toBeGreaterThan(older.anchor.number);
    const clear = await readRefundOutbound(rig.reader, { deploymentId: rig.config.router.deploymentId, paymentId, record: outboundRecordOf(rig, paymentId) }, outboundSettingsOf(rig), { deadlineAt: rig.world.clock.ms + 30_000, pin: newer.anchor });
    expect(clear.kind).toBe("clear");
    expect(sealRefundChainEvidence(older, clear.kind === "clear" ? [clear.evidence] : [], { step: "plan", inboundKey: request.inboundKey })).toBeUndefined();
    expect(await rig.core.planRefund!(request, envOf(rig))).toMatchObject({ ok: true });
  });

  test("前の署名者での返金: 署名者を入れ替えて再起動した後も、注文の記録した署名者の署名を読んで判定する（使われていれば断る）", async () => {
    const first = await start();
    const rotated = { ...first.world, kit: createSigningKit() };
    const { rig, tx, outbound } = await signedNotIssued(first, 1, rotated);
    expect(outbound.from.toLowerCase()).not.toBe(rig.world.kit.address.toLowerCase());
    const states: string[] = [];
    rig.probes.stateInstead = (request) => {
      states.push(request.binding.from.toLowerCase());
      return undefined;
    };
    const env = envOf(rig);
    const request = requestOf(rig, { tx, to: fromOf(1), amount: "103000" });
    const result = await rig.core.planRefund!(request, env);
    expect(result.ok).toBe(true);
    expect(states).toContain(outbound.from.toLowerCase());
    expect(states).not.toContain(rig.world.kit.address.toLowerCase());
    expectRuntimeEqualsReplay(rig);
    // 予定の後に前の署名者の署名が使われた（chain の新しい事実）→ 署名の許しは断る。予定の保留は残る。
    const used = authorizationTx({ label: "old-signer-used", from: outbound.from.toLowerCase(), to: outbound.to.toLowerCase(), value: BigInt(outbound.value), nonce: outbound.nonce.toLowerCase() });
    include(rig.world, used);
    const refundId = (result as { refund: { refundId: string } }).refund.refundId;
    expect(await rig.core.markRefundSigned!(refundId, env)).toMatchObject({ ok: false, code: "outbound_used" });
    expect(rig.store.refunds.find((refund) => refund.refundId === refundId)?.state).toBe("planned");
    expect(eventsOf(rig).filter((event) => event === "refund_signed")).toHaveLength(0);
  });

  test("見届けと返金が同時に動く（送信の側を読む注文）: 判定と追記は store の 1 つの列で、予定は高々 1 つ。決着の前に判定された予定は断られる", async () => {
    const first = await start();
    const { paymentId } = await purchaseUntil(first, 1, "issue_after_sign");
    const rig = await restart(first);
    pastDeadlines(rig.world);
    const tx = rowOf(rig, paymentId, "source_settled")!["txRef"] as string;
    const env = envOf(rig);
    const plan = () => rig.core.planRefund!(requestOf(rig, { tx, to: fromOf(1), amount: "103000" }), env);
    const [, early, other] = await Promise.all([rig.core.witnessPass(), plan(), plan()]);
    const late = await plan();
    expect(rowOf(rig, paymentId, "source_reconciled")).toMatchObject({ outcome: "finalized" });
    const events = eventsOf(rig, paymentId);
    expect(events.filter((event) => event === "refund_planned").length).toBeLessThanOrEqual(1);
    if (events.includes("refund_planned")) expect(events.indexOf("refund_planned")).toBeGreaterThan(events.indexOf("source_reconciled"));
    expect([early, other, late].filter((result) => result.ok)).toHaveLength(1);
    expectRuntimeEqualsReplay(rig);
  });
});

describe("集合の保留と衝突（署名の許しの前に解く）", () => {
  test("hold set: 同じ authorization の集合を別の hash で申告しても、保留で断る（hash でなく集合の単位）", async () => {
    const rig = await start();
    const { presented, tx } = await paidFinalized(rig, 1);
    const env = envOf(rig);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: tx.hash, to: fromOf(1), amount: "103000" }), env)).toMatchObject({ ok: true });
    // 同じ authorization の使用を、Router の知らない別の hash で見せる（載り直しを見つけていない node の答え）。
    const again = paymentTx(authorizationOf(presented), "same-set-other-hash");
    include(rig.world, again);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: again.hash, to: fromOf(1), amount: "103000" }), env)).toMatchObject({ ok: false, code: "already_planned_or_sent" });
    expect(planned(rig)).toHaveLength(1);
    expectRuntimeEqualsReplay(rig);
  });

  test("集合の保留は、取引の無関係の authorization にも効く（同じ取引の 2 つ目の返金は無い）", async () => {
    const rig = await start();
    const three = await purchaseUntil(rig, 3, "purchase_after_bound");
    // 無関係の authorization（Router の知らない受取先への送金）と同じ取引に入った支払い。
    const foreign = { from: fromOf(81), nonce: nonceOf(81) };
    const mixed = bundleTx("mixed-2", [paymentTx(authorizationOf(three.presented), "p3"), paymentTx({ ...foreign, to: `0x${"cd".repeat(20)}`, value: "6000" }, "f")]);
    include(rig.world, mixed);
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    const env = envOf(rig);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: mixed.hash, to: fromOf(3), amount: "103000" }), env)).toMatchObject({ ok: true });
    // 同じ無関係の authorization を、別の hash で Router の受取先への申告だけの支払いとして見せる（同じ authKey）: 集合の保留で断る。
    const lone = paymentTx({ ...foreign, to: TEST_HANDOVER_RECIPIENT.toLowerCase(), value: "6000" }, "f-alone");
    include(rig.world, lone);
    expect(await rig.core.planRefund!({ ...requestOf(rig, { tx: lone.hash, to: fromOf(81), amount: "6000" }), manualClaim: true }, env)).toMatchObject({ ok: false, code: "already_planned_or_sent" });
    expect(planned(rig)).toHaveLength(1);
    expectRuntimeEqualsReplay(rig);
  });

  test("署名の許しの後の記録との衝突: 取り消し（送ったか不確か）でも保留は消えない。署名の前の取り消しだけが放す", async () => {
    const rig = await start();
    const { tx } = await paidFinalized(rig, 1);
    const env = envOf(rig);
    const request = requestOf(rig, { tx: tx.hash, to: fromOf(1), amount: "103000" });
    const first = await rig.core.planRefund!(request, env);
    const firstId = (first as { refund: { refundId: string } }).refund.refundId;
    // 署名の前の取り消し: 放す。
    expect(await rig.store.cancelRefund(firstId)).toMatchObject({ ok: true });
    expect(rig.store.refundHeld(request.inboundKey)).toBe(false);
    const second = await rig.core.planRefund!(request, env);
    expect(second.ok).toBe(true);
    const secondId = (second as { refund: { refundId: string } }).refund.refundId;
    expect(await rig.core.markRefundSigned!(secondId, env)).toMatchObject({ ok: true });
    // 署名の許しの後の取り消し（成立しないことの根拠つき）: 保留は残る（Router の外で送ったか、Router は確かめられない）。
    expect(await rig.store.cancelRefund(secondId, { notSettled: "operator: not broadcast", cannotSettleLater: "operator: nonce reused", block: { number: "1", hash: blockHashOf("cancel") } })).toMatchObject({ ok: true });
    expect(await rig.core.planRefund!(request, env)).toMatchObject({ ok: false, code: "already_planned_or_sent" });
    expect(rig.store.refundHeldPayment(rowsPaymentOf(rig, "refund_planned"))).toBe(true);
    // 予定の保留を問う口も、印のある保留を見る（返金の行が取り消しでも、保留は残っている）。
    expect(rig.store.refundHeld(request.inboundKey)).toBe(true);
    expectRuntimeEqualsReplay(rig);
    const again = await restart(rig);
    expect(await again.core.planRefund!(request, envOf(again))).toMatchObject({ ok: false, code: "already_planned_or_sent" });
    expectRuntimeEqualsReplay(again);
  });

  test("署名の許しは chain を読み直す: anchor が進んだだけなら許す。予定の後に取引の載り方（block・log の位置）が変わった → chain_stale", async () => {
    const rig = await start();
    const { tx } = await paidFinalized(rig, 1);
    const env = envOf(rig);
    const request = requestOf(rig, { tx: tx.hash, to: fromOf(1), amount: "103000" });
    const result = await rig.core.planRefund!(request, env);
    const refundId = (result as { refund: { refundId: string } }).refund.refundId;
    // 載り直し: 同じ取引が、前に別の取引を伴って同じ高さの別の block に入る（log の位置と block が変わる）。
    const at = rig.world.chain.findTx(tx.hash)!.block.number;
    rig.world.chain.reorg(at, (number) => (number === at ? { txs: [fillerTx("before-1"), fillerTx("before-2"), tx] } : {}));
    rig.world.chain.mineMany(5);
    settleTags(rig.world.chain);
    const reads = rig.reads.observe;
    expect(await rig.core.markRefundSigned!(refundId, env)).toMatchObject({ ok: false, code: "chain_stale" });
    expect(rig.reads.observe).toBeGreaterThan(reads);
    expect(eventsOf(rig).filter((event) => event === "refund_signed")).toHaveLength(0);
    // 予定は残り（保留も）、取り消して読み直した予定は、今の載り方で書ける。
    expect(await rig.store.cancelRefund(refundId)).toMatchObject({ ok: true });
    const replanned = await rig.core.planRefund!(request, env);
    const replannedId = (replanned as { refund: { refundId: string } }).refund.refundId;
    // 確定の anchor が進んだだけ（載り方は同じ）: 許す。2 つ目は無い。
    rig.world.chain.mineMany(5);
    settleTags(rig.world.chain);
    expect(await rig.core.markRefundSigned!(replannedId, env)).toMatchObject({ ok: true });
    expect(await rig.core.markRefundSigned!(replannedId, env)).toMatchObject({ ok: false, code: "wrong_state" });
    expect(eventsOf(rig).filter((event) => event === "refund_signed")).toHaveLength(1);
    expectRuntimeEqualsReplay(rig);
  });
});

/** その event の行の paymentId（最初の 1 つ）。 */
function rowsPaymentOf(rig: Rig, event: string): string {
  return rig.journal.records.find((record) => record.event === event)!.paymentId;
}

describe("別名（受け付けの hash と取り込みの hash が違う注文）", () => {
  /**
   * 注文 1 は普通に、注文 2 は facilitator が注文 1 の hash を答えた（受け付けの hash = 注文 1 の取引、取り込みは自分の取引）。どちらも見届けで finalized。
   * `samePayer` なら、2 つの注文は同じ買い手（記録の払った者が 1 つに決まる）。
   */
  async function sharedAlias(samePayer = true): Promise<{ readonly rig: Rig; readonly one: string; readonly two: string; readonly t1: string; readonly t2: string }> {
    const first = await start();
    const one = await purchaseUntil(first, 1, "issue_after_sign");
    const t1 = rowOf(first, one.paymentId, "source_settled")!["txRef"] as string;
    first.facilitator.reportsHash = t1;
    const two = await purchaseUntil(first, 2, "issue_after_sign", samePayer ? fromOf(1) : undefined);
    first.facilitator.reportsHash = undefined;
    const rig = await restart(first);
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    const t2 = rowOf(rig, two.paymentId, "source_settled")!["txRef"] as string;
    expect(t2).not.toBe(t1);
    expect(rig.store.markedOrderOf(two.paymentId)?.identities).toEqual([t1, t2]);
    // 返金の索引は別名に追従していない（注文 1 の hash の索引に注文 2 は無い）。
    expect(rig.store.paymentsOfInbound(settledInboundKeyOf(MAINNET_NETWORK, t1)!)).toEqual([one.paymentId]);
    return { rig, one: one.paymentId, two: two.paymentId, t1, t2 };
  }

  test("別名の保留: 注文 2 の予定の後、その別名（注文 1 の hash）での注文 1 の予定は断る（索引に無い別名でも兄弟）", async () => {
    const { rig, two, t1, t2 } = await sharedAlias();
    const env = envOf(rig);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: t2, to: fromOf(1), amount: "103000" }), env)).toMatchObject({ ok: true, refund: { paymentId: two } });
    expect(await rig.core.planRefund!(requestOf(rig, { tx: t1, to: fromOf(1), amount: "103000" }), env)).toMatchObject({ ok: false, code: "already_planned_or_sent" });
    expect(planned(rig)).toHaveLength(1);
    expectRuntimeEqualsReplay(rig);
  });

  test("別名の保留: 注文 1 の予定の後、別名を持つ注文 2 の予定も断る", async () => {
    const { rig, one, t1, t2 } = await sharedAlias();
    const env = envOf(rig);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: t1, to: fromOf(1), amount: "103000" }), env)).toMatchObject({ ok: true, refund: { paymentId: one } });
    expect(await rig.core.planRefund!(requestOf(rig, { tx: t2, to: fromOf(1), amount: "103000" }), env)).toMatchObject({ ok: false, code: "already_planned_or_sent" });
    expect(planned(rig)).toHaveLength(1);
  });

  /** 注文 1 と 2 の受け付けの hash が、どちらも索引に無い同じ hash X（facilitator がそれを答えた）。取り込みは A と B。払った者は同じ。 */
  async function sharedUnindexed(): Promise<{ readonly rig: Rig; readonly one: string; readonly two: string; readonly a: string; readonly b: string; readonly x: string }> {
    const first = await start();
    const x = hashOf("tx:unindexed-acknowledgement");
    first.facilitator.reportsHash = x;
    const one = await purchaseUntil(first, 1, "issue_after_sign");
    const two = await purchaseUntil(first, 2, "issue_after_sign", fromOf(1));
    first.facilitator.reportsHash = undefined;
    const rig = await restart(first);
    pastDeadlines(rig.world);
    await rig.core.witnessPass();
    const a = rowOf(rig, one.paymentId, "source_settled")!["txRef"] as string;
    const b = rowOf(rig, two.paymentId, "source_settled")!["txRef"] as string;
    expect(rig.store.markedOrderOf(one.paymentId)?.identities).toEqual([x, a]);
    expect(rig.store.markedOrderOf(two.paymentId)?.identities).toEqual([x, b]);
    expect(rig.store.paymentsOfInbound(settledInboundKeyOf(MAINNET_NETWORK, x)!)).toEqual([]);
    return { rig, one: one.paymentId, two: two.paymentId, a, b, x };
  }

  test("索引に無い同じ受け付けの hash X でつながる注文（[X,A] と [X,B]）: A の予定の後、B の予定は断る（推移的につながる組の保留）", async () => {
    const { rig, one, a, b } = await sharedUnindexed();
    const env = envOf(rig);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: a, to: fromOf(1), amount: "103000" }), env)).toMatchObject({ ok: true, refund: { paymentId: one } });
    expect(await rig.core.planRefund!(requestOf(rig, { tx: b, to: fromOf(1), amount: "103000" }), env)).toMatchObject({ ok: false, code: "already_planned_or_sent" });
    expect(planned(rig)).toHaveLength(1);
    expectRuntimeEqualsReplay(rig);
    const again = await restart(rig);
    expect(await again.core.planRefund!(requestOf(again, { tx: b, to: fromOf(1), amount: "103000" }), envOf(again))).toMatchObject({ ok: false, code: "already_planned_or_sent" });
  });

  test("X でだけつながる上流用の署名の兄弟: 注文 1 の署名が使われていれば、B の取引（注文 2）の予定も断る", async () => {
    const { rig, one, b } = await sharedUnindexed();
    const seen: string[] = [];
    rig.probes.stateInstead = (request) => {
      seen.push(request.binding.from.toLowerCase() + "|" + request.binding.nonce.toLowerCase());
      return undefined;
    };
    const signed = rowOf(rig, one, "handover_authorization")!;
    include(rig.world, authorizationTx({ label: "sibling-x-used", from: (signed["from"] as string).toLowerCase(), to: (signed["to"] as string).toLowerCase(), value: BigInt(signed["value"] as string), nonce: (signed["nonce"] as string).toLowerCase() }));
    expect(await rig.core.planRefund!(requestOf(rig, { tx: b, to: fromOf(1), amount: "103000" }), envOf(rig))).toMatchObject({ ok: false, code: "outbound_used" });
    expect(seen).toContain(`${(signed["from"] as string).toLowerCase()}|${(signed["nonce"] as string).toLowerCase()}`);
    expect(planned(rig)).toHaveLength(0);
  });

  test("つながる組が後から広がる: 予定の後に X を持つ注文が現れても、その発行は保留で止まる（予定の鍵は組の全ての鍵）", async () => {
    const { rig, one, a, x } = await sharedUnindexed();
    expect(await rig.core.planRefund!(requestOf(rig, { tx: a, to: fromOf(1), amount: "103000" }), envOf(rig))).toMatchObject({ ok: true, refund: { paymentId: one } });
    expect(rig.store.refundHeld(settledInboundKeyOf(MAINNET_NETWORK, x)!)).toBe(true);
    // 予定の後に、同じ X を受け付けの hash に持つ注文 3: 組の鍵（X）で保留に当たり、発行しない。
    // 対照: X を持たない同じ形の注文は、決済から発行の予約まで進む。
    const control = await purchaseUntil(rig, 4, undefined, fromOf(1));
    expect(eventsOf(rig, control.paymentId)).toContain("handover_issuance_reserved");
    rig.facilitator.reportsHash = x;
    const three = await purchaseUntil(rig, 3, undefined, fromOf(1));
    rig.facilitator.reportsHash = undefined;
    expect(rig.store.markedOrderOf(three.paymentId)?.identities).toContain(x);
    expect(rig.store.refundHeldPayment(three.paymentId)).toBe(true);
    expect(eventsOf(rig, three.paymentId)).not.toContain("handover_issuance_reserved");
    expect(eventsOf(rig, three.paymentId)).not.toContain("handover_issued");
    expectRuntimeEqualsReplay(rig);
  });

  test("署名の許しの後に組が 2 段広がる: X を持つ注文が X と Y をつなぐと、Y だけを共有する注文の発行も止まる（動いている時と再起動の後）", async () => {
    const { rig: base, one, a, x } = await sharedUnindexed();
    const env = envOf(base);
    const plannedA = await base.core.planRefund!(requestOf(base, { tx: a, to: fromOf(1), amount: "103000" }), env);
    expect(plannedA).toMatchObject({ ok: true, refund: { paymentId: one } });
    expect(await base.core.markRefundSigned!((plannedA as { refund: { refundId: string } }).refund.refundId, env)).toMatchObject({ ok: true });
    // 注文 3: 受け付けの hash は X（保留に当たり発行しない）。見届けが取り込みの hash Y を記録して、X と Y がつながる。
    base.facilitator.reportsHash = x;
    const three = await purchaseUntil(base, 3, undefined, fromOf(1));
    base.facilitator.reportsHash = undefined;
    pastDeadlines(base.world);
    await base.core.witnessPass();
    const identities = base.store.markedOrderOf(three.paymentId)!.identities;
    const y = identities.find((hash) => hash !== x)!;
    expect(identities).toContain(x);
    expect(y).toBeDefined();
    // 注文 4: 受け付けの hash は Y だけ（X は持たない）。今の組は X に届くので、発行しない。
    const rig = base;
    rig.facilitator.reportsHash = y;
    const four = await purchaseUntil(rig, 4, undefined, fromOf(1));
    rig.facilitator.reportsHash = undefined;
    expect(rig.store.markedOrderOf(four.paymentId)!.identities).not.toContain(x);
    expect(rig.store.refundHeldPayment(four.paymentId)).toBe(true);
    expect(eventsOf(rig, four.paymentId)).not.toContain("handover_issuance_reserved");
    expectRuntimeEqualsReplay(rig);
    // 再起動の後も同じ（組は今の行から作る）。注文 5 も Y だけを共有する。
    const again = await restart(rig);
    expect(again.store.refundHeldPayment(four.paymentId)).toBe(true);
    again.facilitator.reportsHash = y;
    const five = await purchaseUntil(again, 5, undefined, fromOf(1));
    again.facilitator.reportsHash = undefined;
    expect(again.store.refundHeldPayment(five.paymentId)).toBe(true);
    expect(eventsOf(again, five.paymentId)).not.toContain("handover_issuance_reserved");
    expectRuntimeEqualsReplay(again);
  });

  test("別名でつながる 2 つの注文の払った者が違う → 返金先が 1 つに決まらず、どちらも返さない", async () => {
    const { rig, t1, t2 } = await sharedAlias(false);
    const env = envOf(rig);
    expect(await rig.core.planRefund!(requestOf(rig, { tx: t1, to: fromOf(1), amount: "103000" }), env)).toMatchObject({ ok: false, code: "payer_mismatch" });
    expect(await rig.core.planRefund!(requestOf(rig, { tx: t2, to: fromOf(2), amount: "103000" }), env)).toMatchObject({ ok: false, code: "payer_mismatch" });
    expect(planned(rig)).toHaveLength(0);
  });
});

describe("署名の許しと控え（失敗・遅れ・不確か）と、落ちた後", () => {
  async function plannedRefund(fs?: FsHooks): Promise<{ readonly rig: Rig; readonly refundId: string; readonly env: RefundEnv }> {
    const first = await start();
    const { tx } = await paidFinalized(first, 1);
    const result = await first.core.planRefund!(requestOf(first, { tx: tx.hash, to: fromOf(1), amount: "103000" }), envOf(first));
    const refundId = (result as { refund: { refundId: string } }).refund.refundId;
    const rig = fs === undefined ? first : await restart(first, { fs: hookedFs(fs) });
    return { rig, refundId, env: envOf(rig) };
  }
  // 控えの名前（directory は実体の path に直されることがあるので、名前で比べる）。
  const isCheckpoint = (rig: Rig, to: string): boolean => path.basename(to) === path.basename(rig.config.checkpointPath);

  test("控えの書き込みの失敗: 許さない（unavailable）。再起動の後、行が残っていれば signed で、2 つ目の署名の許しは無い", async () => {
    const hooks: FsHooks & { armed?: boolean } = {};
    const { rig, refundId, env } = await plannedRefund(hooks);
    hooks.beforeRename = (to) => {
      if (hooks.armed === true && isCheckpoint(rig, to)) throw new Error("disk full");
    };
    hooks.armed = true;
    expect(await rig.core.markRefundSigned!(refundId, env)).toMatchObject({ ok: false, code: "unavailable" });
    // 同じ口をもう一度呼んでも、許さない（journal の追記は止まっている）。
    expect((await rig.core.markRefundSigned!(refundId, env)).ok).toBe(false);
    hooks.armed = false;
    const again = await restart(rig);
    const state = again.store.refunds.find((refund) => refund.refundId === refundId)!.state;
    expect(state).toBe("signed");
    expect(await again.core.markRefundSigned!(refundId, envOf(again))).toMatchObject({ ok: false, code: "wrong_state" });
    expect(await again.core.planRefund!(requestOf(again, { tx: again.store.refunds[0]!.inboundKey.split("|")[1]!, to: fromOf(1), amount: "103000" }), envOf(again))).toMatchObject({ ok: false, code: "already_planned_or_sent" });
    expectRuntimeEqualsReplay(again);
  });

  test("控えの書き込みの遅れ: 控えが進むまで許さない（答えを返さない）。同時の 2 つ目は、1 つ目の後に wrong_state", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hooks: FsHooks & { armed?: boolean } = {};
    const { rig, refundId, env } = await plannedRefund(hooks);
    let entered = false;
    hooks.beforeRename = async (to) => {
      if (hooks.armed === true && isCheckpoint(rig, to)) {
        entered = true;
        await gate;
      }
    };
    hooks.armed = true;
    let firstDone = false;
    const first = rig.core.markRefundSigned!(refundId, env).then((result) => {
      firstDone = true;
      return result;
    });
    const second = rig.core.markRefundSigned!(refundId, env);
    for (let i = 0; i < 50 && !entered; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(entered).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(firstDone).toBe(false);
    hooks.armed = false;
    release();
    expect(await first).toMatchObject({ ok: true, refund: { state: "signed" } });
    expect(await second).toMatchObject({ ok: false, code: "wrong_state" });
    expect(eventsOf(rig).filter((event) => event === "refund_signed")).toHaveLength(1);
    expectRuntimeEqualsReplay(rig);
  });

  test("控えの同期を待つ間に、別の見届けが停止の柵を立てた: 許さない（unavailable）。行は signed のまま残り、2 つ目の署名の許しは無い", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const hooks: FsHooks & { armed?: boolean } = {};
    const { rig, refundId, env } = await plannedRefund(hooks);
    let entered = false;
    hooks.beforeRename = async (to) => {
      if (hooks.armed === true && isCheckpoint(rig, to)) {
        entered = true;
        await gate;
      }
    };
    hooks.armed = true;
    const pending = rig.core.markRefundSigned!(refundId, env);
    for (let i = 0; i < 50 && !entered; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(entered).toBe(true);
    // 同期の途中で、別の見届けが前提の崩れを見た（柵は同期に立つ）。
    rig.store.raiseHaltBarrier();
    hooks.armed = false;
    release();
    expect(await pending).toMatchObject({ ok: false, code: "unavailable" });
    expect(rig.store.refunds.find((refund) => refund.refundId === refundId)?.state).toBe("signed");
    expect(eventsOf(rig).filter((event) => event === "refund_signed")).toHaveLength(1);
    expect(await rig.core.markRefundSigned!(refundId, env)).toMatchObject({ ok: false, code: "wrong_state" });
  });

  test("控えの書き込みが不確か（書けたが失敗と答えた）: 許さない。再起動の後は signed で、2 つ目の署名の許しは無い", async () => {
    const hooks: FsHooks & { armed?: boolean } = {};
    const { rig, refundId, env } = await plannedRefund(hooks);
    hooks.afterRename = (to) => {
      if (hooks.armed === true && isCheckpoint(rig, to)) throw new Error("lost acknowledgement");
    };
    hooks.armed = true;
    expect(await rig.core.markRefundSigned!(refundId, env)).toMatchObject({ ok: false, code: "unavailable" });
    hooks.armed = false;
    const again = await restart(rig);
    expect(again.store.refunds.find((refund) => refund.refundId === refundId)!.state).toBe("signed");
    expect(await again.core.markRefundSigned!(refundId, envOf(again))).toMatchObject({ ok: false, code: "wrong_state" });
    expectRuntimeEqualsReplay(again);
  });

  test("署名の許しの行を書く前に落ちる: 行は無く、再起動の後は新しく読み直して 1 度だけ許す", async () => {
    const { rig, refundId } = await plannedRefund();
    let crashed = false;
    rig.probes.observeInstead = () => {
      crashed = true;
      throw new Crash("before the row");
    };
    await expect(rig.core.markRefundSigned!(refundId, envOf(rig))).resolves.toMatchObject({ ok: false });
    expect(crashed).toBe(true);
    const again = await restart(rig);
    expect(again.store.refunds.find((refund) => refund.refundId === refundId)!.state).toBe("planned");
    const reads = again.reads.observe;
    expect(await again.core.markRefundSigned!(refundId, envOf(again))).toMatchObject({ ok: true });
    expect(again.reads.observe).toBeGreaterThan(reads);
    expect(await again.core.markRefundSigned!(refundId, envOf(again))).toMatchObject({ ok: false, code: "wrong_state" });
  });

  test("行が書けたと答えた後でも、journal の追記の失敗が残る・控えがその行まで進んでいない時は許さない（行は残り、2 つ目は無い）", async () => {
    const { rig, refundId, env } = await plannedRefund();
    const synced = rig.journal.syncedCheckpoint();
    const spy = vi.spyOn(rig.journal, "syncedCheckpoint").mockReturnValue({ ...synced, seq: synced.seq });
    expect(await rig.core.markRefundSigned!(refundId, env)).toMatchObject({ ok: false, code: "unavailable" });
    spy.mockRestore();
    expect(rig.store.refunds.find((refund) => refund.refundId === refundId)!.state).toBe("signed");
    expect(await rig.core.markRefundSigned!(refundId, env)).toMatchObject({ ok: false, code: "wrong_state" });
  });

  test("無い予定・署名の許しの済んだ予定は、chain を読まずに断る", async () => {
    const { rig, refundId, env } = await plannedRefund();
    const before = { ...rig.reads };
    expect(await rig.core.markRefundSigned!("00000000-0000-4000-8000-00000000abcd", env)).toMatchObject({ ok: false, code: "not_found" });
    expect(rig.reads).toEqual(before);
    expect(await rig.core.markRefundSigned!(refundId, env)).toMatchObject({ ok: true });
    const after = { ...rig.reads };
    expect(await rig.core.markRefundSigned!(refundId, env)).toMatchObject({ ok: false, code: "wrong_state" });
    expect(rig.reads).toEqual(after);
  });

  test("chain の読み取りの無い署名の許し（store を直接）・使い済みの読み取りは断る", async () => {
    const { rig, refundId, env } = await plannedRefund();
    expect(await rig.store.markRefundSigned(refundId, env)).toMatchObject({ ok: false, code: "chain_unverified" });
    expect(await rig.store.markRefundSigned(refundId)).toMatchObject({ ok: false, code: "chain_unverified" });
    // 正しい読み取りがあっても、受取先の履歴（env）が無ければ判定しない。
    const refund = rig.store.refunds.find((r) => r.refundId === refundId)!;
    const fresh = async () => {
      const seen = await readRefundInbound(rig.reader, { network: MAINNET_NETWORK, transaction: refund.inboundKey.slice(MAINNET_NETWORK.length + 1), deadlineAt: rig.world.clock.ms + 30_000 });
      if (seen.kind !== "observed") throw new Error(`not observed: ${seen.kind}`);
      return seen.evidence;
    };
    const signStep = { step: "sign", refundId, paymentId: refund.paymentId } as const;
    expect(await rig.store.markRefundSigned(refundId, undefined, sealRefundChainEvidence(await fresh(), [], signStep))).toMatchObject({ ok: false, code: "chain_unverified" });
    // 予定の段の読み取り・別の予定の読み取りは、署名の許しに使えない。
    expect(await rig.store.markRefundSigned(refundId, env, sealRefundChainEvidence(await fresh(), [], { step: "plan", inboundKey: refund.inboundKey }))).toMatchObject({ ok: false, code: "chain_unverified" });
    expect(await rig.store.markRefundSigned(refundId, env, sealRefundChainEvidence(await fresh(), [], { ...signStep, refundId: "00000000-0000-4000-8000-0000000000ff" }))).toMatchObject({ ok: false, code: "chain_unverified" });
    expect(await rig.store.markRefundSigned(refundId, env, sealRefundChainEvidence(await fresh(), [], { ...signStep, paymentId: "pay-other" }))).toMatchObject({ ok: false, code: "chain_unverified" });
    expect(rig.store.refunds.find((r) => r.refundId === refundId)?.state).toBe("planned");
    // 対照: その予定の署名の許しの読み取りなら通る。
    expect(await rig.store.markRefundSigned(refundId, env, sealRefundChainEvidence(await fresh(), [], signStep))).toMatchObject({ ok: true });
    expect(await rig.store.planRefund(requestOf(rig, { tx: hashOf("x"), to: fromOf(1), amount: "103000" }), env, { forged: true })).toMatchObject({ ok: false, code: "chain_unverified" });
  });
});

describe("停止・版・指紋", () => {
  test("読み取りで停止（実装の変更）を見たら、停止を記録して断る。以後の予定も halted", async () => {
    const rig = await start();
    const { tx } = await paidFinalized(rig, 1);
    rig.world.chain.mine({ implementation: `0x${"ee".repeat(20)}` });
    rig.world.chain.mineMany(25);
    settleTags(rig.world.chain);
    const request = requestOf(rig, { tx: tx.hash, to: fromOf(1), amount: "103000" });
    expect(await rig.core.planRefund!(request, envOf(rig))).toMatchObject({ ok: false, code: "halted" });
    expect(rig.store.markedHalted).toBe(true);
    // 止まった後は chain を読まない。
    const reads = { ...rig.reads };
    expect(await rig.core.planRefund!(request, envOf(rig))).toMatchObject({ ok: false, code: "halted" });
    expect(rig.reads).toEqual(reads);
    expect(planned(rig)).toHaveLength(0);
  });

  test("版: 印のある journal の版 3 だけが返金の記録の版。印の無い journal の版 3 は数えない", () => {
    expect(isRefundRecordVersion(3, true)).toBe(true);
    expect(isRefundRecordVersion(1, true)).toBe(false);
    expect(isRefundRecordVersion(2, true)).toBe(false);
    expect(isRefundRecordVersion(3)).toBe(false);
    expect(isRefundRecordVersion(1)).toBe(true);
  });

  test("offer を変えたのに指紋が同じ: 昇格した journal の `created` も、未払いの台帳の記録も読まない", () => {
    // 上流の offer の 1 つの欄だけを変える（受取先・額・domain は同じ: 指紋だけが違いを見つける）。
    const tampered = { ...UPSTREAM, maxTimeoutSeconds: 61 };
    const patch = markedCreated(1);
    const changed = markedCreated(1, undefined, tampered);
    // 変えた offer の記録に、前の offer の指紋を残す。
    const swapped = { ...changed, quoteFingerprint: patch["quoteFingerprint"] };
    expect(patch["quoteFingerprint"]).toBe(fingerprintOf(UPSTREAM));
    expect(violationAtLast([r(1, "created", swapped)])).toBe("created_unreadable");
    expect(markedUnpaidHandoverFieldsOf(swapped)).toEqual({ handoverInvalid: true });
    // 正しい指紋なら読む（両方。変えた offer でも、その offer の指紋なら）。
    for (const good of [patch, changed]) {
      expect(violationAtLast([r(1, "created", good)])).toBeUndefined();
      expect(markedUnpaidHandoverFieldsOf(good).handoverInvalid).toBeUndefined();
    }
  });
});

describe("記録の遷移（再生と同じ）", () => {
  test("集合の保留は authKey でも効く: 別の hash の予定の集合に注文の authKey があれば、その注文の発行の予約は止まる（再生と同じ）", () => {
    const rows = happyTo(1, "source_settled");
    const store = replay(rows);
    expect(store.refundHeldPayment(pid(1))).toBe(false);
    const other = `0x${hex("unrelated-tx")}`;
    const refund = r(1, "refund_planned", {
      refundId: "00000000-0000-4000-8000-000000000001",
      inboundKey: `${NET}|${other}`,
      to: fromOf(1),
      amount: "103000",
      asset: MAINNET_USDC,
      network: NET,
      reason: "not_sent",
      evidence: { inbound: { block: { number: "100", hash: blockHashOf("x") }, amount: "103000", payTo: TEST_HANDOVER_RECIPIENT } },
      observed: { authKey: authKeyFor(1), logIndex: "4", authKeys: [authKeyFor(1)], anchor: { number: "130", hash: blockHashOf("anchor") } },
    });
    const held = replay([...rows, refund]);
    expect(held.refundHeldPayment(pid(1))).toBe(true);
    expect(violationAtLast([...rows, refund, happyRow(1, "handover_issuance_reserved")])).toBe("issuance_blocked");
    // 印のある journal の予定は `observed` が要る。集合の鍵が既に保留にある予定は、再生でも受けない。
    const { observed: _dropped, ...bare } = refund.patch;
    expect(violationAtLast([...rows, r(1, "refund_planned", bare)])).toBeDefined();
    // 形の違う `observed`（集合に対象が無い・並びが違う・重複・anchor の欠け）も受けない。
    const good = refund.patch["observed"] as Record<string, unknown>;
    for (const bad of [
      { ...good, authKeys: [authKeyFor(2)] },
      { ...good, authKeys: [authKeyFor(2), authKeyFor(1)].sort().reverse() },
      { ...good, authKeys: [authKeyFor(1), authKeyFor(1)] },
      { ...good, logIndex: "x" },
      { ...good, anchor: { number: "130" } },
      { ...good, authKey: "eip3009|nope" },
      { ...good, extra: "x" },
      { ...good, authKeys: [] },
      { ...good, authKeys: Array.from({ length: 65 }, (_, i) => authKeyFor(i + 1)).sort() },
      { ...good, anchor: { ...(good["anchor"] as Record<string, unknown>), extra: "x" } },
    ]) {
      expect(violationAtLast([...rows, r(1, "refund_planned", { ...refund.patch, observed: bad })]), JSON.stringify(bad)).toBeDefined();
    }
    expect(violationAtLast([...rows, refund, r(1, "refund_planned", { ...refund.patch, refundId: "00000000-0000-4000-8000-000000000002", inboundKey: `${NET}|0x${hex("third")}` })])).toBeDefined();
  });

  test("つながる組の上限: 同じ受け付けの hash を持つ注文が 64 までなら予定の行を受け、65 なら受けない（組を決めない）", () => {
    const shared = `0x${hex("shared-acknowledgement")}`;
    const ordersTo = (count: number): Row[] =>
      Array.from({ length: count }, (_, i) => i + 1).flatMap((n) => [...happyTo(n, "handover_budget_reserved"), r(n, "source_acknowledged", { ackTxRef: shared, kind: "success" })]);
    const planOf = (refundNo: number) =>
      r(1, "refund_planned", {
        refundId: `00000000-0000-4000-8000-${String(refundNo).padStart(12, "0")}`,
        inboundKey: `${NET}|${shared}`,
        to: fromOf(1),
        amount: "103000",
        asset: MAINNET_USDC,
        network: NET,
        reason: "not_sent",
        evidence: { inbound: { block: { number: "100", hash: blockHashOf("x") }, amount: "103000", payTo: TEST_HANDOVER_RECIPIENT } },
        observed: { authKey: authKeyFor(1), logIndex: "4", authKeys: [authKeyFor(1)], anchor: { number: "130", hash: blockHashOf("anchor") } },
      });
    const within = replay([...ordersTo(64), planOf(1)]);
    expect(within.refundHeldPayment(pid(64))).toBe(true);
    expect(violationAtLast([...ordersTo(65), planOf(1)])).toBeDefined();
    // 予定の後に 65 番目の注文が組に入った（組が上限を超えた）: 組を決められない間は、その注文も保留（発行などの述語と同じ答え）。
    const grown = [...ordersTo(64), planOf(1), ...ordersTo(65).slice(-5)];
    expect(replay(grown).refundHeldPayment(pid(65))).toBe(true);
    // 組を決められない（上限を超える）注文は保留: 関係の無い保留が 1 つある時、別の受け付けの hash を共有する注文が 64 なら保留でなく、65 なら保留。
    const other = `0x${hex("other-acknowledgement")}`;
    const unrelated = [...ordersTo(1), planOf(1)];
    const sharingOther = (count: number): Row[] =>
      Array.from({ length: count }, (_, i) => i + 101).flatMap((n) => [...happyTo(n, "handover_budget_reserved"), r(n, "source_acknowledged", { ackTxRef: other, kind: "success" })]);
    expect(replay([...unrelated, ...sharingOther(64)]).refundHeldPayment(pid(164))).toBe(false);
    expect(replay([...unrelated, ...sharingOther(65)]).refundHeldPayment(pid(165))).toBe(true);
  });

  test("全ての接頭辞が再生でき、動いている store は各段で再生と同じ（予定・取り消し・予定・署名の許し・送金・再起動）", async () => {
    const rig = await start();
    const { tx } = await paidFinalized(rig, 1);
    const env = envOf(rig);
    const request = requestOf(rig, { tx: tx.hash, to: fromOf(1), amount: "103000" });
    const a = await rig.core.planRefund!(request, env);
    expectRuntimeEqualsReplay(rig);
    await rig.store.cancelRefund((a as { refund: { refundId: string } }).refund.refundId);
    expectRuntimeEqualsReplay(rig);
    const b = await rig.core.planRefund!(request, env);
    const bId = (b as { refund: { refundId: string } }).refund.refundId;
    expectRuntimeEqualsReplay(rig);
    await rig.core.markRefundSigned!(bId, env);
    expectRuntimeEqualsReplay(rig);
    await rig.store.recordRefundSent(bId, `0x${"ef".repeat(32)}`);
    expectRuntimeEqualsReplay(rig);
    const records = rig.journal.records;
    for (let length = 0; length <= records.length; length += 1) expect(() => IntentStore.replayMarked(records.slice(0, length))).not.toThrow();
    const before = plain({ refunds: rig.store.refunds, held: rig.store.refundHeldPayment(rowsPaymentOf(rig, "refund_planned")) });
    const again = await restart(rig);
    expect(plain({ refunds: again.store.refunds, held: again.store.refundHeldPayment(rowsPaymentOf(again, "refund_planned")) })).toEqual(before);
    expectRuntimeEqualsReplay(again);
  });
});

// ───────────────────────── 純粋な判定（実際の道では前の検査が先に断る条件を、1 つずつ）

describe("判定の印のある journal の決まり（単独）", () => {
  const KEY = `${NET}|0x${"ab".repeat(32)}`;
  const PAYER = `0x${"cd".repeat(20)}`;
  const SIGNER_A = `0x${"ee".repeat(20)}`;
  const NONCE_A = `0x${"01".repeat(32)}`;
  const DIGEST_A = `0x${"0a".repeat(32)}`;
  const DIGEST_B = `0x${"0b".repeat(32)}`;
  const facts = (patch: Partial<PurchaseFacts> = {}): PurchaseFacts => ({ ...EMPTY_FACTS, rv: true, inboundKey: KEY, ...patch });
  const sibling = (patch: Partial<RefundSibling> = {}): RefundSibling => ({
    paymentId: "pay-1",
    kind: "handover",
    sourceRail: "x402",
    status: "paid_undelivered",
    destinationOutcome: "not_sent",
    source: { network: NET, asset: MAINNET_USDC, amount: "103000", payTo: TEST_HANDOVER_RECIPIENT, payer: PAYER },
    destinationRecorded: true,
    facts: facts(),
    ...patch,
  });
  const request = (patch: Partial<RefundPlanRequest> = {}): RefundPlanRequest => ({ inboundKey: KEY, paymentId: "pay-1", to: PAYER, amount: "103000", asset: MAINNET_USDC, network: NET, reason: "not_sent", evidence: { inbound: { block: { number: "1", hash: blockHashOf("b") }, amount: "103000", payTo: TEST_HANDOVER_RECIPIENT } }, ...patch });
  const finalized: MarkedSiblingState = { reconciled: "paid_finalized", displaced: false, recoveryOpen: false, issued: false, signed: undefined };
  /** `state` が `null` なら、兄弟の状態を渡さない。 */
  const context = (patch: Partial<RefundContext> = {}, state: MarkedSiblingState | null = finalized, clear: readonly string[] = []): RefundContext => ({
    policy: "manual",
    siblings: [sibling()],
    held: false,
    claimRecorded: false,
    inProgress: [],
    activePurchases: 0,
    knownRecipients: [],
    unindexedSettlements: [],
    marked: { siblings: new Map(state === null ? [] : [["pay-1", state]]), outboundCleared: (key) => clear.includes(key) },
    ...patch,
  });
  const codeOf = (q: RefundPlanRequest, c: RefundContext): string => {
    const decision = decideRefund(q, c);
    return decision.ok ? "ok" : decision.code;
  };
  /** 同じ文脈の、印の無い journal（testnet）の版。 */
  const unmarked = (c: RefundContext): RefundContext => {
    const { marked: _marked, ...rest } = c;
    return rest;
  };

  test("兄弟の状態: 無い・外れた・確かめ直しの途中・発行した・決着が finalized/paid_finalized でない → 断る", () => {
    expect(codeOf(request(), context())).toBe("ok");
    expect(codeOf(request(), context({}, null))).toBe("sibling_unresolved");
    expect(codeOf(request(), context({}, { ...finalized, displaced: true }))).toBe("sibling_unresolved");
    expect(codeOf(request(), context({}, { ...finalized, recoveryOpen: true }))).toBe("sibling_unresolved");
    expect(codeOf(request(), context({}, { ...finalized, issued: true }))).toBe("issued");
    expect(codeOf(request(), context({}, { ...finalized, reconciled: "unused_after_expiry" } as MarkedSiblingState))).toBe("sibling_unresolved");
    expect(codeOf(request(), context({}, { ...finalized, reconciled: undefined } as unknown as MarkedSiblingState))).toBe("sibling_unresolved");
    expect(codeOf(request(), context({}, { ...finalized, reconciled: "finalized" }))).toBe("ok");
    // 署名の前の記録の行がある兄弟（発行の記録の有無に依らない）: 文が読めない → 断る。文の署名を Router が放していない → 断る。放した → 通る。
    const signedA = { from: SIGNER_A, nonce: NONCE_A, signingDigest: DIGEST_A };
    expect(codeOf(request(), context({}, { ...finalized, signed: "unreadable" }, [outboundClearKeyOf("pay-1", SIGNER_A, NONCE_A, DIGEST_A)]))).toBe("authorization_unconfirmed");
    expect(codeOf(request(), context({}, { ...finalized, signed: signedA }))).toBe("authorization_unconfirmed");
    expect(codeOf(request(), context({}, { ...finalized, signed: signedA }, [outboundClearKeyOf("pay-2", SIGNER_A, NONCE_A, DIGEST_A)]))).toBe("authorization_unconfirmed");
    // 同じ注文・署名者・nonce でも、記録の digest と違う文（期限を変えたものなど）の確かめでは放さない。
    expect(codeOf(request(), context({}, { ...finalized, signed: signedA }, [outboundClearKeyOf("pay-1", SIGNER_A, NONCE_A, DIGEST_B)]))).toBe("authorization_unconfirmed");
    expect(codeOf(request(), context({}, { ...finalized, signed: signedA }, [outboundClearKeyOf("pay-1", SIGNER_A, NONCE_A, DIGEST_A)]))).toBe("ok");
  });

  test("unused claim alone（単独）: 上流用の署名は、Router の確かめ（outboundClear）だけで放す。運用者の申告（unused・outbound）は数えない", () => {
    const fact: AuthorizationFact = { network: NET, asset: MAINNET_USDC, from: SIGNER_A, nonce: NONCE_A, validBefore: "1800000300", source: "handover_authorization" } as AuthorizationFact;
    const withAuth = context({ siblings: [sibling({ facts: facts({ authorizations: [fact], handoverReserved: true }) })] });
    const claim = { unused: [{ network: NET, asset: MAINNET_USDC, from: SIGNER_A, nonce: NONCE_A, result: "cancelled_without_transfer", block: { number: "1", hash: blockHashOf("b") } }] };
    const claimed = request({ evidence: { ...request().evidence as Record<string, unknown>, ...claim } });
    expect(codeOf(claimed, withAuth)).toBe("authorization_unconfirmed");
    // 印の無い journal（testnet）は今までどおり申告で放す。
    expect(codeOf(claimed, unmarked(withAuth))).toBe("ok");
    // 確かめは、その注文の署名の前の記録（文の digest）に結び付く。
    const signedA = { ...finalized, signed: { from: SIGNER_A, nonce: NONCE_A, signingDigest: DIGEST_A } };
    const clearKey = outboundClearKeyOf("pay-1", SIGNER_A, NONCE_A, DIGEST_A);
    expect(codeOf(request(), context({ siblings: withAuth.siblings }, signedA, [clearKey]))).toBe("ok");
    // 別の注文の確かめ・別の digest の確かめ・記録の文が無い注文（digest に結び付けられない）では放さない。
    expect(codeOf(request(), context({ siblings: withAuth.siblings }, signedA, [outboundClearKeyOf("pay-2", SIGNER_A, NONCE_A, DIGEST_A)]))).toBe("authorization_unconfirmed");
    expect(codeOf(request(), context({ siblings: withAuth.siblings }, signedA, [outboundClearKeyOf("pay-1", SIGNER_A, NONCE_A, DIGEST_B)]))).toBe("authorization_unconfirmed");
    expect(codeOf(request(), context({ siblings: withAuth.siblings }, finalized, [clearKey]))).toBe("authorization_unconfirmed");
    // 署名の記録（facts）の nonce が、その注文の記録の文の nonce と違う: 記録の digest に結び付けられない（確かめがあっても放さない）。
    const NONCE_B = `0x${"02".repeat(32)}`;
    const otherFact = context({ siblings: [sibling({ facts: facts({ authorizations: [{ ...fact, nonce: NONCE_B }], handoverReserved: true }) })] });
    expect(codeOf(request(), context({ siblings: otherFact.siblings }, signedA, [clearKey, outboundClearKeyOf("pay-1", SIGNER_A, NONCE_B, DIGEST_A)]))).toBe("authorization_unconfirmed");
  });

  test("送信の確認（outbound）も、印のある journal では運用者の申告で放さない（送信に進んだ静的の兄弟）", () => {
    const sent = context({ siblings: [sibling({ kind: "static", destinationRecorded: false, facts: facts({ reachedDestination: true }) })] });
    const claimed = request({ evidence: { ...request().evidence as Record<string, unknown>, outbound: [{ paymentId: "pay-1", basis: "operator says so" }] } });
    expect(codeOf(claimed, sent)).toBe("outbound_unconfirmed");
    expect(codeOf(claimed, unmarked(sent))).toBe("ok");
  });

  test("版 3 は旧い例外を通らない: 版の印の無い兄弟は、根拠 legacy を付けても印のある journal では断る", () => {
    const old = context({ siblings: [sibling({ facts: facts({ rv: false }) })] });
    const legacy = request({ evidence: { ...request().evidence as Record<string, unknown>, legacy: { basis: "checked by hand" } } });
    expect(codeOf(legacy, old)).toBe("legacy_unconfirmed");
    expect(codeOf(legacy, unmarked(old))).not.toBe("legacy_unconfirmed");
  });

  test("宛先: 印のある journal では、運用者の示した送り主（payer）で記録の払った者を代えない", () => {
    const other = `0x${"7a".repeat(20)}`;
    const { payer: _payer, ...withoutPayer } = sibling().source;
    const noPayer = context({ siblings: [sibling({ source: withoutPayer })] });
    const diverted = request({ to: other, evidence: { ...request().evidence as Record<string, unknown>, payer: { from: other, basis: "operator says so" } } });
    expect(codeOf(diverted, noPayer)).toBe("payer_mismatch");
  });

  test("対象を 1 つに決める（refundTargetOf）: 0 → inbound_unconfirmed、2 → inbound_conflict、束縛と違う送金 → inbound_conflict", () => {
    const use = (n: number, to = TEST_HANDOVER_RECIPIENT.toLowerCase(), value = "103000") => ({ authKey: authKeyFor(n), from: fromOf(n), nonce: nonceOf(n), to, value, transferLogIndex: 3 + n });
    const known = [{ network: NET, asset: MAINNET_USDC, payTo: TEST_HANDOVER_RECIPIENT }];
    const none = () => undefined;
    expect(refundTargetOf(NET, USDC, [use(1, `0x${"cd".repeat(20)}`)], none, known)).toMatchObject({ ok: false, code: "inbound_unconfirmed" });
    expect(refundTargetOf(NET, USDC, [use(1), use(2)], none, known)).toMatchObject({ ok: false, code: "inbound_conflict" });
    expect(refundTargetOf(NET, USDC, [use(1), use(2, `0x${"cd".repeat(20)}`)], none, known)).toMatchObject({ ok: true });
    const owner = (authKey: string) => (authKey === authKeyFor(1) ? { paymentId: "pay-1", bound: { network: NET, asset: USDC, from: fromOf(1), to: TEST_HANDOVER_RECIPIENT.toLowerCase(), value: "103000", validAfter: "0", validBefore: "1", nonce: nonceOf(1) } } : undefined);
    expect(refundTargetOf(NET, USDC, [use(1)], owner as never, [])).toMatchObject({ ok: true, owner: { paymentId: "pay-1" } });
    expect(refundTargetOf(NET, USDC, [use(1, TEST_HANDOVER_RECIPIENT.toLowerCase(), "1")], owner as never, [])).toMatchObject({ ok: false, code: "inbound_conflict" });
    // 束縛と違う受取先・送り主（読み手の答えが束縛と食い違う）も食い違い。受取先を知っていても通さない。
    expect(refundTargetOf(NET, USDC, [use(1, `0x${"cd".repeat(20)}`)], owner as never, known)).toMatchObject({ ok: false, code: "inbound_conflict" });
    expect(refundTargetOf(NET, USDC, [{ ...use(1), from: fromOf(9) }], owner as never, known)).toMatchObject({ ok: false, code: "inbound_conflict" });
  });
});
