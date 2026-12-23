/**
 * 受け入れと発行の直列の流れ（`docs/mainnet-public-i1-design.md` §2.3・§2.4・§8 の「数える」、タスク P-T5b）。
 *
 * 本物: 印のある journal（一時の directory）・store・控え・予算・保管・門・handover の core・証拠の core・証拠の読み手（`EvmEvidenceReader`）・
 * 送信の rail の署名（`createHandoverX402Rail`。使い捨ての鍵）。偽物: 受信の facilitator（verify・settle の応答と回数）、上流の未払いの読み取り
 * （`discover`）、chain（合成の JSON-RPC の stub）。network・本物の RPC・本物の鍵には触れない。
 *
 * 数えるもの: verify・settle・発行の予約（`handover_issuance_reserved` の行）・鍵の呼び出し・返金の予定の行。journal を開き直した後も同じこと。
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { MAINNET_STAGE_TIMING, approvedHandoverLimitsOfConfig } from "../../src/config.js";

// 上流の未払いの読み取りだけを偽物にする（署名の口 `issueCredential` は本物のまま）。合成（`openMainnetRouter`）が作る rail にも同じものが掛かる。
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
import { createHandoverCore, markedSigningBoundaryOf } from "../../src/core/handover.js";
import type { HandoverCore, HandoverHooksForTest, HandoverInclusionWitness, HandoverOrderCreated, HandoverPresented, HandoverPurchaseResult, HandoverStopPoint } from "../../src/core/handover-types.js";
import { createHandoverVault } from "../../src/core/handover-vault.js";
import { initMainnetJournalFiles, nodeDurableFs, type DurableFs, type JournalRecord, type MainnetJournal } from "../../src/core/journal.js";
import { escalationPayloadOf } from "../../src/core/mainnet-evidence.js";
import { DEPLOYMENT_HALTED_EVENT, DEPLOYMENT_ROW_ID, SOURCE_RECONCILE_ESCALATED_EVENT, SOURCE_RECONCILED_EVENT,markedUnrecordedHaltOf, haltMarkerOfText, haltMarkerPathOf, journalNamesProblemOf, managedStorageProblemOf } from "../../src/core/mainnet-records.js";
import { QuoteLedger } from "../../src/core/quote-ledger.js";
import { IntentStore, MarkedRowRefusedError, openCheckedMainnetJournal } from "../../src/core/store.js";
import { openMainnetRouter } from "../../src/main.js";
import type { EvidenceReader, TransactionObservationResult } from "../../src/ports/evidence.js";
import { initMainnetJournal } from "../../tools/journal-init.js";
import type { CreateOfferRequest, InboundOffer, InboundRail, InboundVerifyResult, PaymentCredential, PreflightResult, SettleResult } from "../../src/ports/inbound.js";
import type { GuardedTransport } from "../../src/net/guarded-fetch.js";
import { ChainRpcStub, StubChain, addressOf, authorizationTx, fillerTx, hashOf, transferLog, type StubTx } from "../fixtures/chain-rpc.js";
import { TEST_HANDOVER_RECIPIENT, TEST_MAINNET_SHAPE_CONSTANTS } from "../fixtures/mainnet-shape-config.js";
import { makeWorkDir, openHarness, presentedFor, removeWorkDir } from "./handover-core-helpers.js";
import { profileExchangeOf } from "./mainnet-profile-fake.js";
import { HAPPY, UPSTREAM, UPSTREAM_PAY_TO, URL_A, bytesOf, createSigningKit, createWorkspace, fromOf, headerOf, hex, nonceOf, signUpstream, type SigningKit } from "./mainnet-signing-helpers.js";

const SHAPE = TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!;
const PRINCIPAL = "buyer";
const OTHER_IMPLEMENTATION = addressOf("another-implementation");
const NO_NETWORK: GuardedTransport = {
  allowLoopback: false,
  boundsDns: true,
  report: () => {},
  fetch: async () => {
    throw new Error("this test must not reach the network");
  },
} as unknown as GuardedTransport;

upstream.offers = [UPSTREAM];

// ───────────────────────── chain と鍵（再起動をまたいで同じもの）

interface World {
  readonly chain: StubChain;
  readonly stub: ChainRpcStub;
  readonly clock: { ms: number };
  readonly kit: SigningKit;
}

function settleTags(chain: StubChain): void {
  chain.tags.safe = chain.head().number - 5n;
  chain.tags.finalized = chain.head().number - 10n;
}

/**
 * この組み立ての段の時間（タスク P-T6）。偽の単調な時計は core の待ちでだけ進み、壁の時計（`Date.now`）とは別に動くので、時計の差の許容だけを
 * この組み立てに合わせて広げる（差の検査そのものは残る）。ほかは合成と同じ値。時計の差の検査は `mainnet-timing.test.ts` が見る。
 */
const RIG_TIMING = Object.freeze({ ...MAINNET_STAGE_TIMING, clockSkewToleranceMs: Number.MAX_SAFE_INTEGER });
/** chain の最初の block の時刻を、壁の時計からどれだけ前にするか（秒）。 */
const CHAIN_LEAD_SECONDS = 1_000n;

function newWorld(): World {
  // chain の時刻は壁の時計より前から始める（settle の直前の検査は、authorization の有効期間を chain の時刻と比べる。タスク P-T6）。
  const chain = new StubChain({ firstTimestamp: BigInt(Math.floor(Date.now() / 1000)) - CHAIN_LEAD_SECONDS });
  chain.mineMany(30);
  settleTags(chain);
  return { chain, stub: new ChainRpcStub(chain), clock: { ms: 1_000 }, kit: createSigningKit() };
}

interface Authorization {
  readonly from: string;
  readonly to: string;
  readonly value: string;
  readonly nonce: string;
}
const authorizationOf = (credential: PaymentCredential): Authorization => credential.payload["authorization"] as Authorization;

/** 買い手の authorization を使う取引（`AuthorizationUsed` → `Transfer`）。 */
function paymentTx(a: Authorization, label: string, extraLogs: StubTx["logs"] = []): StubTx {
  const tx = authorizationTx({ label, from: a.from.toLowerCase(), to: a.to.toLowerCase(), value: BigInt(a.value), nonce: a.nonce.toLowerCase() });
  return extraLogs.length === 0 ? tx : { ...tx, logs: [...tx.logs, ...extraLogs] };
}

/** 取引を載せ、その上に `after` 個の block を積む。 */
function include(world: World, tx: StubTx, after = 25): void {
  world.chain.mine({ txs: [fillerTx(tx.hash), tx] });
  world.chain.mineMany(after);
  settleTags(world.chain);
}

// ───────────────────────── 受信の facilitator の偽物（応答と回数）

class FakeFacilitator implements InboundRail {
  verifyCalls = 0;
  settleCalls = 0;
  /** 応答の決まり（版 1）の口（タスク P-T6）。下の `verify`・`settle` の結果を表の応答に写す。 */
  readonly profile = profileExchangeOf(this);
  readonly #world: World;
  /** 既定は正直な facilitator: 取引を chain に載せ（十分な深さ）、その hash を成功として返す。 */
  settleImpl: (offer: InboundOffer, credential: PaymentCredential) => Promise<unknown>;
  verifyImpl: (offer: InboundOffer, credential: PaymentCredential) => Promise<InboundVerifyResult> = async () => ({ isValid: true });

  constructor(world: World) {
    this.#world = world;
    this.settleImpl = async (_offer, credential) => {
      const a = authorizationOf(credential);
      const tx = paymentTx(a, `pay:${a.nonce}`);
      include(this.#world, tx);
      return { outcome: "settled", txRef: tx.hash, eventId: a.nonce.toLowerCase() };
    };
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

  async verify(offer: InboundOffer, credential: PaymentCredential): Promise<InboundVerifyResult> {
    this.verifyCalls += 1;
    return this.verifyImpl(offer, credential);
  }

  async settle(offer: InboundOffer, credential: PaymentCredential): Promise<SettleResult> {
    this.settleCalls += 1;
    return (await this.settleImpl(offer, credential)) as SettleResult;
  }
}

// ───────────────────────── 1 つのプロセスの組み立て

class Crash extends Error {}

interface Rig {
  readonly world: World;
  readonly config: MainnetRuntimeConfig;
  readonly journal: MainnetJournal;
  readonly store: IntentStore;
  readonly core: HandoverCore & HandoverInclusionWitness;
  readonly facilitator: FakeFacilitator;
  readonly ledger: QuoteLedger;
  /** 読み込んだ直後に、確かめの済んでいなかった注文（回復の柵のもと）。 */
  readonly loadedOpen: readonly string[];
  /** 起動で読み込んだ行の数（再起動の照合の行を書く前）。 */
  readonly loadedRows: number;
  /** 見直しの対象だった注文のうち、このプロセスの確かめ直しが済ませたもの（確かめ直しの呼び出しの前後の差）。 */
  readonly rechecked: ReadonlySet<string>;
  readonly notes: string[];
  /** core の待ち（偽の単調な時計を進めた量）。 */
  readonly sleeps: number[];
  /** 読み手の呼び出し（順に。観測と探索に渡った期限）。 */
  readonly reads: { readonly kind: "observe" | "search"; readonly deadlineAt: number }[];
  /** 試験が差し込む点。 */
  readonly probes: {
    stop?: (point: HandoverStopPoint, paymentId?: string) => void | Promise<void>;
    beforeObserve?: (transaction: string, nth: number) => void | Promise<void>;
    /** 観測の答えの差し替え（`undefined` を返せば本物の読み手）。 */
    observeInstead?: (transaction: string, nth: number) => TransactionObservationResult | undefined;
    beforeSearch?: () => void | Promise<void>;
    onSleep?: () => void | Promise<void>;
  };
  close(): Promise<void>;
}

interface RigOptions {
  /** この配備の署名者（既定は world の鍵）。 */
  readonly kit?: SigningKit;
  /** `false` なら、証拠の道を渡さない core。 */
  readonly evidence?: boolean;
  /** `false` なら、今の設定の署名者を store に置かない。 */
  readonly liveSigner?: boolean;
  /** `false` なら、起動の後の確かめ直し（構成が受付の前に呼ぶもの）を走らせない。 */
  readonly recover?: boolean;
  /** 証拠の設定の値の差し替え。 */
  readonly settings?: Partial<{ pollMs: number; budgetMs: number; searchReserveMs: number; expectedImplementation: string }>;
  /** journal と控えのファイルの操作の差し替え（途中で失敗させる・待たせる）。 */
  readonly fs?: DurableFs;
}

/** ファイルの操作の差し替え: 書き込み・rename・link の直前に試験が割り込める（投げれば失敗、待てば保留）。 */
interface FsHooks {
  beforeWrite?: (data: string) => void | Promise<void>;
  beforeRename?: (to: string) => void | Promise<void>;
  beforeLink?: (to: string) => void | Promise<void>;
  /** 新しいファイルを排他に作る直前（一時ファイル）。 */
  beforeCreate?: (file: string) => void | Promise<void>;
}
function hookedFs(hooks: FsHooks): DurableFs {
  return {
    ...nodeDurableFs,
    open: async (file, mode) => {
      if (mode === "create") await hooks.beforeCreate?.(file);
      return nodeDurableFs.open(file, mode);
    },
    write: async (handle, data) => {
      await hooks.beforeWrite?.(data);
      return nodeDurableFs.write(handle, data);
    },
    rename: async (from, to) => {
      await hooks.beforeRename?.(to);
      return nodeDurableFs.rename(from, to);
    },
    link: async (from, to) => {
      await hooks.beforeLink?.(to);
      return nodeDurableFs.link(from, to);
    },
  };
}

/** journal を開く（本番と同じ、行の中身の検査つき）。`fs` があれば、ファイルの操作を差し替える。 */
async function openJournal(config: MainnetRuntimeConfig, fs?: DurableFs): Promise<MainnetJournal> {
  if (fs === undefined) return ws.open(config);
  const managedStorage = (await resolvedMainnetManagedStorageOf(config)).managedStorage;
  const journal = await openCheckedMainnetJournal({ journalPath: config.journalPath, checkpointPath: config.checkpointPath, expect: mainnetJournalIdentityOf(config), managedStorage, fsForTest: fs });
  ws.track(journal);
  return journal;
}

function readerOf(world: World): EvmEvidenceReader {
  return new EvmEvidenceReader({
    config: evidenceConfigOf(configs.get(world)!),
    shape: SHAPE,
    transport: world.stub.transport(),
    now: () => world.clock.ms,
    wallClockMs: () => Number(world.chain.head().timestamp) * 1000,
  });
}
const configs = new WeakMap<World, MainnetRuntimeConfig>();
function evidenceConfigOf(config: MainnetRuntimeConfig) {
  const { rpcUrlEnv: _unused, ...rest } = config.inboundEvidence;
  return rest;
}

const ws = createWorkspace();
const rigs: Rig[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const rig of rigs.splice(0)) await rig.close().catch(() => undefined);
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  await ws.cleanup();
});

async function build(world: World, config: MainnetRuntimeConfig, journal: MainnetJournal, options: RigOptions): Promise<Rig> {
  configs.set(world, config);
  const kit = options.kit ?? world.kit;
  const handover = config.router.handover;
  const profile = handover.profiles[0]!;
  const loadedRows = journal.records.length;
  const store = await IntentStore.load(journal);
  // 配備の合成と同じく、予算の上限を store に置く（タスク P-T8）。
  store.setMarkedLimits(approvedHandoverLimitsOfConfig(handover));
  if (options.liveSigner !== false) store.setLiveOutboundSigner(kit.address);
  const ledger = await QuoteLedger.open({ dir: handoverLedgerDirOf(config.journalPath), now: Date.now, retentionDays: handover.limits.ledgerRetentionDays, isPromoted: (quoteId) => store.byQuoteId(quoteId) !== undefined });
  const budget = Budget.loadHandover(handover.budget, journal);
  const vault = createHandoverVault({ dir: handover.vaultDir, maxStoredCredentials: handover.maxStoredCredentials, maxStoredBytes: handover.maxStoredBytes, now: Date.now });
  const gate = new DynamicGate({ limits: handover.limits, now: Date.now });
  const facilitator = new FakeFacilitator(world);
  const outbound = createHandoverX402Rail(kit.capability, { profiles: [profile], transport: NO_NETWORK, requireAuthorizationRecord: true });
  const notes: string[] = [];
  const sleeps: number[] = [];
  const probes: Rig["probes"] = {};
  const real = readerOf(world);
  const observed = new Map<string, number>();
  const reads: Rig["reads"] = [];
  // 読み手は本物。観測の直前に試験が chain や行を動かせるよう、観測と探索の口だけを包む。
  const reader: EvidenceReader = {
    identity: real.identity,
    startupCheck: (deadlineAt) => real.startupCheck(deadlineAt),
    readAnchor: (kind, deadlineAt) => real.readAnchor(kind, deadlineAt),
    readCanonicalBlock: (request) => real.readCanonicalBlock(request),
    observeTransaction: async (request) => {
      const nth = (observed.get(request.transaction) ?? 0) + 1;
      observed.set(request.transaction, nth);
      reads.push({ kind: "observe", deadlineAt: request.deadlineAt });
      await probes.beforeObserve?.(request.transaction, nth);
      return probes.observeInstead?.(request.transaction, nth) ?? real.observeTransaction(request);
    },
    readImplementation: (request) => real.readImplementation(request),
    readAuthorizationState: (request) => real.readAuthorizationState(request),
    searchAuthorizationEvents: async (request) => {
      reads.push({ kind: "search", deadlineAt: request.deadlineAt });
      await probes.beforeSearch?.();
      return real.searchAuthorizationEvents(request);
    },
  };
  const e = config.inboundEvidence;
  const hooksForTest: HandoverHooksForTest = { stop: (point, paymentId) => probes.stop?.(point, paymentId) };
  const rawCore = createHandoverCore({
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
    now: Date.now,
    nextPaymentId: () => `pay-${randomBytes(6).toString("hex")}`,
    note: (message) => notes.push(message),
    hooksForTest,
    ...(options.evidence === false
      ? {}
      : {
          evidence: {
            reader,
            deploymentId: config.router.deploymentId,
            settings: { confirmations: e.confirmations, logWindowBlocks: e.logWindowBlocks, witnessLogWindowBlocks: e.witnessLogWindowBlocks, pollMs: e.pollMs, budgetMs: e.budgetMs, searchReserveMs: e.searchReserveMs, expectedImplementation: e.expectedImplementation, ...options.settings },
            monotonicNow: () => world.clock.ms,
            sleep: async (ms: number) => {
              sleeps.push(ms);
              world.clock.ms += ms;
              await probes.onSleep?.();
            },
            timing: RIG_TIMING,
          },
        }),
  });
  const loadedOpen = [...store.openObservations];
  // 見直しの対象だった注文のうち、確かめ直しの呼び出しの前後で柵のもとから外れたものを数える（「変わらない」は行を書かないので、行からは数えられない）。
  const rechecked = new Set<string>();
  const core: typeof rawCore = {
    ...rawCore,
    recoverObservations: async () => {
      const before = store.openObservations.filter((id) => store.statusOf(id) !== "source_acknowledged");
      const answer = await rawCore.recoverObservations();
      for (const id of before) if (!store.openObservations.includes(id)) rechecked.add(id);
      return answer;
    },
  };
  await core.reconcile();
  // 構成（`openMainnetRouter`）と同じ: 受付を開く前に、確かめ直しを 1 度走らせる（`recover: false` なら走らせない: 柵そのものを見る試験）。
  if (options.recover !== false && options.evidence !== false) await core.recoverObservations();
  let closed = false;
  const rig: Rig = {
    world,
    config,
    journal,
    store,
    core,
    facilitator,
    ledger,
    loadedOpen,
    loadedRows,
    rechecked,
    notes,
    sleeps,
    reads,
    probes,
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

async function start(world: World = newWorld(), options: RigOptions = {}): Promise<Rig> {
  const files = await ws.fresh();
  if (options.fs === undefined) return build(world, files.config, files.journal, options);
  await files.journal.close();
  return build(world, files.config, await openJournal(files.config, options.fs), options);
}

/** 再起動: 閉じて、同じ journal・控え・保管・chain を開き直す（偽の facilitator の回数は 0 から）。 */
async function restart(rig: Rig, options: RigOptions = {}): Promise<Rig> {
  await rig.close().catch(() => undefined);
  return build(rig.world, rig.config, await openJournal(rig.config, options.fs), options);
}

/**
 * プロセスが落ちたのと同じにする: この時点から、ファイルへの書き込み・新しいファイル・rename・link が全て失敗する（何も durable にならない）。
 * この後に `restart` すれば、落ちた時点までに書けたバイトだけから起動する。
 */
function killFs(hooks: FsHooks): void {
  const dead = (): never => {
    throw new Error("the process is gone");
  };
  hooks.beforeWrite = dead;
  hooks.beforeCreate = dead;
  hooks.beforeRename = dead;
  hooks.beforeLink = dead;
}

/** 停止の後の再起動: 印が在る間は拒まれる（停止の行が在っても）。運用者が印を消した後（Router は消さない）は、残った行から起動する。 */
async function restartAfterOperatorRemovesMarker(rig: Rig): Promise<Rig> {
  expect(markerOf(rig)).toMatchObject({ v: 1, deploymentId: rig.config.router.deploymentId });
  await rig.close().catch(() => undefined);
  await expect(openJournal(rig.config)).rejects.toMatchObject({ code: "mainnet_journal_refused", reason: "halt_marker_present" });
  rmSync(markerPathOf(rig));
  return restart(rig);
}

/** 停止の印のファイル（在れば中身）。 */
const markerPathOf = (rig: Rig): string => haltMarkerPathOf(rig.config.checkpointPath);
const markerOf = (rig: Rig): ReturnType<typeof haltMarkerOfText> | "absent" => (existsSync(markerPathOf(rig)) ? haltMarkerOfText(readFileSync(markerPathOf(rig), "utf8")) : "absent");

// ───────────────────────── 注文と数え方

const orderInput = (n: number) => ({ principalId: PRINCIPAL, pay: "usdc", order: hex(`order-value-${n}`), url: URL_A });

async function openOrder(rig: Rig, n: number): Promise<HandoverOrderCreated> {
  const result = await rig.core.open(orderInput(n));
  if (result.kind !== "created") throw new Error(`order ${n} was not created: ${JSON.stringify(result)}`);
  return result;
}

const credentialFor = (created: HandoverOrderCreated, n: number): HandoverPresented => presentedFor(created.offer, Date.now(), { from: fromOf(n), nonce: nonceOf(n) });

async function buy(rig: Rig, n: number): Promise<{ readonly created: HandoverOrderCreated; readonly presented: HandoverPresented; readonly result: HandoverPurchaseResult }> {
  const created = await openOrder(rig, n);
  const presented = credentialFor(created, n);
  return { created, presented, result: await rig.core.purchase({ ...orderInput(n), presented }) };
}

const recordsOf = (rig: Rig, paymentId?: string): JournalRecord[] => rig.journal.records.filter((record) => paymentId === undefined || record.paymentId === paymentId);
const eventsOf = (rig: Rig, paymentId?: string): string[] => recordsOf(rig, paymentId).map((record) => record.event);
const rowOf = (rig: Rig, paymentId: string, event: string): Record<string, unknown> | undefined => recordsOf(rig, paymentId).find((record) => record.event === event)?.patch as Record<string, unknown> | undefined;

/** 数える（設計 §8）: verify・settle・発行の予約・鍵の呼び出し・返金の予定。 */
function counted(rig: Rig): { verify: number; settle: number; reservations: number; key: number; refunds: number } {
  const events = eventsOf(rig);
  return {
    verify: rig.facilitator.verifyCalls,
    settle: rig.facilitator.settleCalls,
    reservations: events.filter((event) => event === "handover_issuance_reserved").length,
    key: rig.world.kit.calls(),
    refunds: events.filter((event) => event.startsWith("refund")).length,
  };
}

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? v.toString() : v)) ?? "null");

/**
 * store の今の状態の写し（注文・印のある記録・発行を止める理由・停止）。回復の柵の理由（`recovery_pending`）は、行と**読み込んだ位置**で決まるので、
 * ここでは外して比べ、下で別に確かめる（走っている確かめの途中の注文は、動いている store では柵にならず、その位置から読み込んだ store では柵になる）。
 */
function stateOf(store: IntentStore, paymentIds: readonly string[]): unknown {
  return plain({ halted: store.markedHalted, orders: paymentIds.map((id) => [store.byPaymentId(id), store.markedOrderOf(id), store.issuanceBlockersFor(id)?.filter((blocker) => blocker !== "recovery_pending"), store.statusOf(id)]) });
}

/**
 * 行だけを見た模型（reducer と store を通さない）: 今落ちたら確かめの途中だったかもしれない注文。状態を変える行の最後が `source_acknowledged`、
 * または `source_settled` があって決着の行（`source_reconciled`）が無い。
 */
function candidatesModelOf(records: readonly { readonly paymentId: string; readonly event: string }[]): string[] {
  const STATUS_ROWS = new Set(["created", "source_pending", "source_acknowledged", "source_settled", "unknown", "paid_undelivered", "source_failed", "handover_issued"]);
  const last = new Map<string, string>();
  const settled = new Set<string>();
  const reconciled = new Set<string>();
  const bound = new Set<string>();
  const order: string[] = [];
  for (const record of records) {
    if (record.paymentId === DEPLOYMENT_ROW_ID) continue;
    if (!order.includes(record.paymentId)) order.push(record.paymentId);
    if (STATUS_ROWS.has(record.event)) last.set(record.paymentId, record.event);
    if (record.event === "source_settled") settled.add(record.paymentId);
    if (record.event === "source_reconciled") reconciled.add(record.paymentId);
    if (record.event === "source_credential_bound") bound.add(record.paymentId);
  }
  // (c)（P-T5c のレビュー）: 束縛の行があり決着の無い注文（見届けが観測する注文）も入る。
  return order.filter((id) => last.get(id) === "source_acknowledged" || (settled.has(id) && !reconciled.has(id)) || (bound.has(id) && !reconciled.has(id)));
}

/**
 * 動いている store の状態が、今ある行だけからの再生と同じこと。回復の柵も行から導く（行の列と、起動で読み込んだ行の数だけで決まる）。
 */
function expectRuntimeEqualsReplay(rig: Rig): void {
  const ids = [...new Set(rig.journal.records.map((record) => record.paymentId))].filter((id) => id !== DEPLOYMENT_ROW_ID);
  const replay = IntentStore.replayMarked(rig.journal.records);
  expect(stateOf(rig.store, ids)).toEqual(stateOf(replay, ids));
  // 行だけから決まる組（確かめの結果の行が無い注文）は、動いている store と写しで同じ。写しそのものは柵を持たない（行だけ）。
  const candidates = candidatesModelOf(rig.journal.records);
  expect(replay.recoveryCandidates).toEqual(candidates);
  expect(rig.store.recoveryCandidates).toEqual(candidates);
  // 写しそのものは柵を持たない（行だけ: `replayMarked` に起動の位置は無い）。
  expect(replay.recoveryPending).toBe(false);
  expect(replay.openObservations).toEqual([]);
  // 起動の境: 起動で読み込んだ行（`loadedRows` まで）の写しの組が、起動した store の柵のもと（起動と同じ答えを、写しから導ける）。
  const atLoad = IntentStore.replayMarked(rig.journal.records.slice(0, rig.loadedRows)).recoveryCandidates;
  expect(atLoad).toEqual(candidatesModelOf(rig.journal.records.slice(0, rig.loadedRows)));
  expect(rig.loadedOpen).toEqual(atLoad);
  // 今も残っているもの: 柵のもとの外には出ない。購入の確かめの途中だった注文は、結果の行が無い間は必ず残る。見直しの対象だった注文は、
  // このプロセスで確かめ直しが済ませたもの（`rig.rechecked`: 試験が数える）だけが外れる。
  const acknowledgedAtLoad = new Set(IntentStore.replayMarked(rig.journal.records.slice(0, rig.loadedRows)).recoveryCandidates.filter((id) => IntentStore.replayMarked(rig.journal.records.slice(0, rig.loadedRows)).statusOf(id) === "source_acknowledged"));
  const stillOpen = atLoad.filter((id) => (acknowledgedAtLoad.has(id) ? rig.store.statusOf(id) === "source_acknowledged" : !rig.rechecked.has(id)));
  expect(rig.store.openObservations).toEqual(stillOpen);
  expect(rig.store.recoveryPending).toBe(stillOpen.length > 0);
  for (const id of ids) expect(rig.store.issuanceBlockersFor(id)?.includes("recovery_pending")).toBe(stillOpen.length > 0);
}

/** 別の注文が見た停止を、行として書く（中身は `haltPayloadOf` と同じ形）。 */
function haltSeenBy(rig: Rig, paymentId: string): Promise<unknown> {
  const head = rig.world.chain.head();
  return rig.store.append(DEPLOYMENT_ROW_ID, DEPLOYMENT_HALTED_EVENT, {
    reason: "source_evidence_assumption",
    cause: "implementation_malformed",
    block: { number: head.number.toString(), hash: head.hash },
    expectedImplementation: rig.config.inboundEvidence.expectedImplementation,
    paymentId,
  });
}

/** 取引の載った block から先を、`rebuild` の中身で載せ直す。 */
function reorgFromTx(world: World, txHash: string, rebuild: (old: readonly StubTx[]) => readonly StubTx[]): void {
  const found = world.chain.findTx(txHash);
  if (found === undefined) throw new Error("the transaction is not on the stub chain");
  const at = found.block.number;
  world.chain.reorg(at, (number, old) => (number === at ? { txs: rebuild(old?.txs ?? []) } : {}));
  world.chain.mineMany(2);
  settleTags(world.chain);
}

const STOPS: readonly HandoverStopPoint[] = [
  "purchase_after_created",
  "purchase_after_bound",
  "purchase_after_reread",
  "purchase_after_source_pending",
  "purchase_after_verify",
  "purchase_after_budget",
  "purchase_after_acknowledged",
  "purchase_after_settle",
  "issue_after_release",
  "issue_after_reread",
  "issue_after_reservation",
  "issue_after_sign",
  "issue_after_vault_put",
  "issue_after_recorded",
];

// ───────────────────────── 試験

describe("受け入れから発行まで（実際の印のある道）", () => {
  test("正しい支払い: 行は決まった順に 1 つずつ。各段で、動いている状態は行の再生と同じ。開き直しても同じで、署名は 1 回", async () => {
    const rig = await start();
    const seen: HandoverStopPoint[] = [];
    let verifyAtBound = -1;
    rig.probes.stop = (point) => {
      seen.push(point);
      if (point === "purchase_after_bound") verifyAtBound = rig.facilitator.verifyCalls;
      expectRuntimeEqualsReplay(rig);
    };
    const { created, result } = await buy(rig, 1);
    expect(result.kind).toBe("issued");
    const id = created.paymentId;
    expect(seen.filter((point) => point.startsWith("purchase") || point.startsWith("issue"))).toEqual(STOPS);
    expect(eventsOf(rig, id)).toEqual([...HAPPY]);
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 1, key: 1, refunds: 0 });
    expectRuntimeEqualsReplay(rig);

    // 注文の行: 印と、この注文で署名に使う署名者。上流の offer と URL は、後で署名の口へ渡す値そのもの。
    const createdRow = rowOf(rig, id, "created")!["handover"] as Record<string, unknown>;
    expect(createdRow["evidence"]).toBe(1);
    expect(createdRow["outboundSigner"]).toBe(rig.world.kit.address);
    expect(createdRow["upstreamOffer"]).toEqual(UPSTREAM);
    expect(createdRow["url"]).toBe(URL_A);
    // 束縛の行: 正準の形で、verify の前に書かれている。
    expect(verifyAtBound).toBe(0);
    expect(rowOf(rig, id, "source_credential_bound")).toMatchObject({ payer: fromOf(1), from: fromOf(1), to: TEST_HANDOVER_RECIPIENT.toLowerCase(), value: "103000", nonce: nonceOf(1), network: "eip155:8453" });
    // 成功の応答だけの行と、証拠の行（rv:3。取り込みは chain の取引）。
    const ack = rowOf(rig, id, "source_acknowledged")!;
    expect(ack).toEqual({ ackTxRef: ack["ackTxRef"], kind: "success" });
    const settled = rowOf(rig, id, "source_settled")!;
    const inclusion = rig.world.chain.findTx(ack["ackTxRef"] as string)!;
    expect(settled).toMatchObject({ txRef: ack["ackTxRef"], eventId: nonceOf(1), rv: 3, payer: fromOf(1), evidence: { inclusion: { blockNumber: inclusion.block.number.toString(), blockHash: inclusion.block.hash }, confirmations: "20", observed: [] } });
    // 署名した文は、記録した上流の offer のもの。発行の行の digest は、署名の前の記録の digest。
    const authorization = rowOf(rig, id, "handover_authorization")!;
    expect(authorization).toMatchObject({ from: rig.world.kit.address, to: UPSTREAM_PAY_TO, value: UPSTREAM.amount });
    expect(rowOf(rig, id, "handover_issued")!["signingDigest"]).toBe(authorization["signingDigest"]);
    expect(JSON.stringify(rig.world.kit.seen[0], (_k, v) => (typeof v === "bigint" ? v.toString() : v))).toContain(UPSTREAM_PAY_TO);
    // 全ての接頭辞が再生できる。
    for (let length = 0; length <= rig.journal.records.length; length += 1) expect(() => IntentStore.replayMarked(rig.journal.records.slice(0, length))).not.toThrow();

    // 開き直した後: 同じ状態。同じ credential の出し直しは、verify・settle・署名を起こさない。
    const before = stateOf(rig.store, [id]);
    const again = await restart(rig);
    expect(stateOf(again.store, [id])).toEqual(before);
    const replayed = await again.core.purchase({ ...orderInput(1), presented: credentialFor(created, 1) });
    expect(["issued", "credential_conflict"]).toContain(replayed.kind);
    expect(counted(again)).toEqual({ verify: 0, settle: 0, reservations: 1, key: 1, refunds: 0 });
  });

  test.each(STOPS)("段の間で止まる（%s）: 同じ credential の出し直しも、再起動の後の出し直しも、verify・settle・署名を増やさない", async (point) => {
    const rig = await start();
    rig.probes.stop = (at) => {
      if (at === point) throw new Crash(point);
    };
    const created = await openOrder(rig, 1);
    const presented = credentialFor(created, 1);
    await rig.core.purchase({ ...orderInput(1), presented }).catch((error: unknown) => {
      if (!(error instanceof Crash)) throw error;
    });
    delete rig.probes.stop;
    const stopped = counted(rig);
    const signed = STOPS.indexOf(point) >= STOPS.indexOf("issue_after_sign") ? 1 : 0;
    expect(stopped.key).toBe(signed);
    expect(stopped.reservations).toBeLessThanOrEqual(1);
    expectRuntimeEqualsReplay(rig);
    // 同じプロセスでの出し直し: 試みの持ち主（束縛の行を書いた要求）ではないので、何も進めない。
    // 束縛の前で止まった注文（`created` だけ）には、まだ持ち主がいない: 出し直した要求が束縛の行を書いて持ち主になり、1 回だけ最後まで進む。
    const retried = await rig.core.purchase({ ...orderInput(1), presented });
    if (point === "purchase_after_created") {
      expect(retried.kind).toBe("issued");
      expect(eventsOf(rig, created.paymentId)).toEqual([...HAPPY]);
      expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 1, key: 1, refunds: 0 });
      await rig.core.purchase({ ...orderInput(1), presented });
      expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 1, key: 1, refunds: 0 });
      const reopened = await restart(rig);
      await reopened.core.purchase({ ...orderInput(1), presented });
      expect(counted(reopened)).toEqual({ verify: 0, settle: 0, reservations: 1, key: 1, refunds: 0 });
      return;
    }
    expect(counted(rig)).toEqual(stopped);
    // 再起動の後: 残った行だけで決まる。出し直しても、verify・settle・予約・署名は増えない。
    const rowsBefore = eventsOf(rig, created.paymentId);
    const again = await restart(rig);
    expect(eventsOf(again, created.paymentId).slice(0, rowsBefore.length)).toEqual(rowsBefore);
    expectRuntimeEqualsReplay(again);
    await again.core.purchase({ ...orderInput(1), presented });
    expect(counted(again)).toMatchObject({ verify: 0, settle: 0, reservations: stopped.reservations, key: signed, refunds: 0 });
    expectRuntimeEqualsReplay(again);
  });

  test("同時の要求: 同じ注文に同じ credential を 2 つ同時に出しても、verify・settle・署名は 1 回ずつ", async () => {
    const rig = await start();
    const created = await openOrder(rig, 1);
    const presented = credentialFor(created, 1);
    const results = await Promise.all([rig.core.purchase({ ...orderInput(1), presented }), rig.core.purchase({ ...orderInput(1), presented })]);
    expect(results.map((result) => result.kind)).toEqual(["issued", "issued"]);
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 1, key: 1, refunds: 0 });
    expect(eventsOf(rig, created.paymentId)).toEqual([...HAPPY]);
  });

  test("同時の要求: 同じ authorization を 2 つの注文に同時に出すと、進むのは 1 つだけ（もう 1 つは verify の前に衝突）", async () => {
    const rig = await start();
    const first = await openOrder(rig, 1);
    const second = await openOrder(rig, 2);
    // 同じ払い手・同じ nonce・同じ額と期限（offer だけが違う）。
    const shared = credentialFor(first, 1);
    const reused: HandoverPresented = { ...presentedFor(second.offer, Date.now(), { from: fromOf(1), nonce: nonceOf(1) }), authorization: shared.authorization };
    const results = await Promise.all([rig.core.purchase({ ...orderInput(1), presented: shared }), rig.core.purchase({ ...orderInput(2), presented: reused })]);
    expect(results.map((result) => result.kind).sort()).toEqual(["credential_conflict", "issued"]);
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 1, key: 1, refunds: 0 });
    expectRuntimeEqualsReplay(rig);
  });

  test("同時の要求: 別々の注文（別々の authorization）は、互いを待たせずに、それぞれ 1 回ずつ署名される", async () => {
    const rig = await start();
    const results = await Promise.all([buy(rig, 1), buy(rig, 2)]);
    expect(results.map((entry) => entry.result.kind)).toEqual(["issued", "issued"]);
    expect(counted(rig)).toEqual({ verify: 2, settle: 2, reservations: 2, key: 2, refunds: 0 });
    for (const entry of results) expect(eventsOf(rig, entry.created.paymentId)).toEqual([...HAPPY]);
    expectRuntimeEqualsReplay(rig);
  });

  test("決着した注文・発行した注文への出し直しは、続きを進めない（違う credential は衝突）", async () => {
    const rig = await start();
    const { created, presented } = await buy(rig, 1);
    const base = counted(rig);
    expect((await rig.core.purchase({ ...orderInput(1), presented })).kind).toBe("issued");
    expect((await rig.core.purchase({ ...orderInput(1), presented: credentialFor(created, 9) })).kind).toBe("credential_conflict");
    expect(counted(rig)).toEqual(base);
  });
});

describe("証拠の無い成功の応答では進まない", () => {
  test("no issuance without evidence: facilitator の成功だけ（chain に取引が無い）では、予約も鍵の呼び出しも 0 回。開き直しても同じ", async () => {
    const rig = await start();
    const ghost = hashOf("tx:never-included");
    rig.facilitator.settleImpl = async () => ({ outcome: "settled", txRef: ghost, eventId: nonceOf(1) });
    const { created, presented, result } = await buy(rig, 1);
    const id = created.paymentId;
    expect(result.kind).not.toBe("issued");
    expect(eventsOf(rig, id)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_acknowledged", "unknown"]);
    expect(rowOf(rig, id, "source_acknowledged")).toEqual({ ackTxRef: ghost, kind: "success" });
    expect(rowOf(rig, id, "unknown")).toMatchObject({ outcome: "unknown", reason: "search_not_found" });
    // 証拠は実際に読みに行った（読まずに止めたのではない）。
    expect(rig.world.stub.methods()).toContain("eth_getTransactionReceipt");
    expect(rig.world.stub.calls.some((call) => call.method === "eth_getLogs" && (call.params as { fromBlock?: string }[])[0]?.fromBlock !== undefined)).toBe(true);
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0, refunds: 0 });
    const again = await restart(rig);
    expect(again.store.statusOf(id)).toBe("unknown");
    await again.core.purchase({ ...orderInput(1), presented });
    expect(counted(again)).toEqual({ verify: 0, settle: 0, reservations: 0, key: 0, refunds: 0 });
  });

  test("facilitator の応答が、知っている成功の形でなければ `source_acknowledged` を書かない（証拠も読まない）", async () => {
    for (const [n, answer] of [
      [1, { outcome: "settled", txRef: "0xABCDEF" }],
      [2, { outcome: "settled", txRef: `0x${"AB".repeat(32)}` }],
      [3, { outcome: "unknown" }],
      [4, { outcome: "pending", txRef: hashOf("tx:x") }],
      [5, undefined],
    ] as const) {
      const rig = await start();
      // settle の直前の時刻の検査（P-T6）は anchor を読む。証拠（settle の後の読み取り）は読まない。
      let atSettle = -1;
      rig.facilitator.settleImpl = async () => {
        atSettle = rig.world.stub.calls.length;
        return answer;
      };
      const { created } = await buy(rig, n);
      expect(eventsOf(rig, created.paymentId)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "unknown"]);
      expect(rowOf(rig, created.paymentId, "unknown")).toMatchObject({ reason: "source_settle_unknown" });
      expect(rig.world.stub.calls.length).toBe(atSettle);
      expect(counted(rig)).toMatchObject({ reservations: 0, key: 0 });
    }
  });

  test("incomplete search blocks issuance: 載り直した取引を見つけても、探索が不完全なら、予約も鍵の呼び出しも 0 回", async () => {
    const rig = await start();
    const { world } = rig;
    const ghost = hashOf("tx:replaced");
    // facilitator が答えた hash は載らず、同じ authorization の別の取引が載った。
    rig.facilitator.settleImpl = async (_offer, credential) => {
      include(world, paymentTx(authorizationOf(credential), "re-included"));
      return { outcome: "settled", txRef: ghost, eventId: nonceOf(1) };
    };
    // 探索の最後の確かめ（番号で読む anchor の block）だけが落ちる: 手がかりは返るが、探索は「不完全」。
    let armed = false;
    world.stub.override((call) => {
      const params = call.params as unknown[];
      if (call.method === "eth_getLogs" && (params[0] as { toBlock?: string }).toBlock === `0x${world.chain.head().number.toString(16)}`) armed = true;
      else if (armed && call.method === "eth_getBlockByNumber" && typeof params[0] === "string" && params[0].startsWith("0x")) {
        armed = false;
        return { fail: true };
      }
      return undefined;
    });
    const { created } = await buy(rig, 1);
    const id = created.paymentId;
    expect(rowOf(rig, id, "unknown")).toMatchObject({ outcome: "unknown", reason: "search_incomplete" });
    expect(eventsOf(rig, id)).not.toContain("source_settled");
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0, refunds: 0 });
    const again = await restart(rig);
    expect(counted(again)).toMatchObject({ reservations: 0, key: 0 });
    expect(again.store.statusOf(id)).toBe("unknown");
  });

  test("non-canonical before commit: 1 回目に確かめた取り込みが、書く直前に正規でなくなったら `source_settled` を書かない", async () => {
    const rig = await start();
    const { world } = rig;
    rig.probes.beforeObserve = (transaction, nth) => {
      // 確かめ直しの直前に、同じ取引が別の block に載り直す。
      if (nth === 2) reorgFromTx(world, transaction, (old) => old);
    };
    const { created } = await buy(rig, 1);
    const id = created.paymentId;
    expect(rowOf(rig, id, "unknown")).toMatchObject({ outcome: "unknown", reason: "recheck_conflict" });
    expect(eventsOf(rig, id)).not.toContain("source_settled");
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0, refunds: 0 });
    expect(counted(await restart(rig))).toMatchObject({ reservations: 0, key: 0 });
  });

  test("2 回目の読み取りで log が変わる: 確かめ直しの log が 1 回目と違えば `source_settled` を書かない", async () => {
    const rig = await start();
    const { world } = rig;
    rig.probes.beforeObserve = (transaction, nth) => {
      // 確かめ直しの直前に、同じ hash の取引の log が変わる（Transfer が 1 つ増える）。
      if (nth === 2) reorgFromTx(world, transaction, (old) => old.map((tx) => (tx.hash === transaction ? { ...tx, logs: [...tx.logs, transferLog(fromOf(1), addressOf("elsewhere"), 1n)] } : tx)));
    };
    const { created } = await buy(rig, 1);
    const id = created.paymentId;
    expect(eventsOf(rig, id).at(-1)).toBe("unknown");
    expect(eventsOf(rig, id)).not.toContain("source_settled");
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0, refunds: 0 });
  });
});

describe("時間の決まり: 「まだ」は待って確かめ直す。観測の時間が尽きたら探索へ", () => {
  test("深さが足りない間は失敗にしない: pollMs ごとに最初から確かめ直し、足りた時に 1 回だけ進む", async () => {
    const rig = await start();
    const { world } = rig;
    rig.facilitator.settleImpl = async (_offer, credential) => {
      const tx = paymentTx(authorizationOf(credential), "shallow");
      include(world, tx, 3);
      return { outcome: "settled", txRef: tx.hash, eventId: nonceOf(1) };
    };
    rig.probes.onSleep = () => {
      world.chain.mineMany(5);
      settleTags(world.chain);
    };
    const { created, result } = await buy(rig, 1);
    expect(result.kind).toBe("issued");
    expect(rig.sleeps.length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...rig.sleeps)).toBeLessThanOrEqual(rig.config.inboundEvidence.pollMs);
    expect(eventsOf(rig, created.paymentId)).toEqual([...HAPPY]);
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 1, key: 1, refunds: 0 });
  });

  test("時間が尽きても深さが足りなければ `unknown`（再 settle も発行もしない）", async () => {
    const rig = await start();
    const { world } = rig;
    rig.facilitator.settleImpl = async (_offer, credential) => {
      const tx = paymentTx(authorizationOf(credential), "never-deep");
      include(world, tx, 3);
      return { outcome: "settled", txRef: tx.hash, eventId: nonceOf(1) };
    };
    const startedAt = world.clock.ms;
    const { created } = await buy(rig, 1);
    const e = rig.config.inboundEvidence;
    expect(world.clock.ms - startedAt).toBeGreaterThanOrEqual(e.budgetMs - e.searchReserveMs);
    expect(world.clock.ms - startedAt).toBeLessThanOrEqual(e.budgetMs + e.pollMs);
    expect(rowOf(rig, created.paymentId, "unknown")).toMatchObject({ outcome: "unknown", reason: "search_candidate_pending" });
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0, refunds: 0 });
  });

  test("確かめ直しが読めないまま時間が尽きたら `unknown`（`recheck_pending`）。待つのは budgetMs まで", async () => {
    const rig = await start();
    const { world } = rig;
    let failing = false;
    world.stub.override(() => (failing ? { fail: true } : undefined));
    // 1 回目の観測は読める。確かめ直し（偶数回目）だけが読めない。
    rig.probes.beforeObserve = (_transaction, nth) => {
      failing = nth % 2 === 0;
    };
    // 探索は読める（観測の段が終わった後の確かめは、最初の hash を観測せずに探索から始める: P-T6）。
    rig.probes.beforeSearch = () => {
      failing = false;
    };
    const startedAt = world.clock.ms;
    const { created } = await buy(rig, 1);
    failing = false;
    const e = rig.config.inboundEvidence;
    expect(rowOf(rig, created.paymentId, "unknown")).toMatchObject({ outcome: "unknown", reason: "recheck_pending" });
    expect(eventsOf(rig, created.paymentId)).not.toContain("source_settled");
    expect(world.clock.ms - startedAt).toBeGreaterThanOrEqual(e.budgetMs);
    expect(world.clock.ms - startedAt).toBeLessThanOrEqual(e.budgetMs + e.pollMs);
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0, refunds: 0 });
  });

  test("search-first:観測に使える時間（budgetMs − searchReserveMs）の間は探索しない。尽きたら、最初の hash が読めなくても探索して進む", async () => {
    const rig = await start();
    const { world } = rig;
    const ghost = hashOf("tx:replaced-by-fee-bump");
    let included = "";
    rig.facilitator.settleImpl = async (_offer, credential) => {
      const tx = paymentTx(authorizationOf(credential), "fee-bumped");
      included = tx.hash;
      include(world, tx);
      return { outcome: "settled", txRef: ghost, eventId: nonceOf(1) };
    };
    const searchedAt: number[] = [];
    world.stub.override((call) => {
      // 探索の読み取り（番号の範囲の log）。観測の log は block の hash で読むので、ここには入らない。
      if (call.method === "eth_getLogs" && (call.params as { fromBlock?: string }[])[0]?.fromBlock !== undefined) searchedAt.push(world.clock.ms);
      return undefined;
    });
    const startedAt = world.clock.ms;
    const { created, result } = await buy(rig, 1);
    const e = rig.config.inboundEvidence;
    expect(result.kind).toBe("issued");
    expect(searchedAt.length).toBeGreaterThan(0);
    expect(Math.min(...searchedAt) - startedAt).toBeGreaterThanOrEqual(e.budgetMs - e.searchReserveMs);
    expect(Math.max(...searchedAt) - startedAt).toBeLessThan(e.budgetMs);
    const id = created.paymentId;
    expect(rowOf(rig, id, "source_acknowledged")).toEqual({ ackTxRef: ghost, kind: "success" });
    expect(rowOf(rig, id, "source_settled")).toMatchObject({ txRef: included, evidence: { observed: [ghost] } });
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 1, key: 1, refunds: 0 });
  });
});

describe("発行してよい条件を 4 か所で使う（別の注文が見た停止は、次の 1 か所で全ての注文を止める）", () => {
  /** 先に 1 つ発行した注文（停止を見た側）と、これから進める注文。 */
  async function withWitness(): Promise<{ rig: Rig; witness: string; base: ReturnType<typeof counted> }> {
    const rig = await start();
    const { created, result } = await buy(rig, 7);
    expect(result.kind).toBe("issued");
    return { rig, witness: created.paymentId, base: counted(rig) };
  }

  test("predicate at settled: 証拠を確かめた後・`source_settled` を書く時に止まる", async () => {
    const { rig, witness, base } = await withWitness();
    let halted = false;
    rig.probes.beforeObserve = async (_transaction, nth) => {
      // 確かめ直しの直前（この後、証拠は通る）に、別の注文が停止を書く。
      if (nth === 2 && !halted) {
        halted = true;
        await haltSeenBy(rig, witness);
      }
    };
    const { created } = await buy(rig, 1);
    const id = created.paymentId;
    expect(halted).toBe(true);
    expect(eventsOf(rig, id)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_acknowledged", "unknown"]);
    expect(rowOf(rig, id, "unknown")).toMatchObject({ outcome: "unknown", reason: "source_evidence_assumption" });
    expect(counted(rig)).toEqual({ ...base, verify: base.verify + 1, settle: base.settle + 1 });
    expectRuntimeEqualsReplay(rig);
  });

  test("predicate at reservation: `source_settled` の後・予約を書く時に止まる（未発行の終端）", async () => {
    const { rig, witness, base } = await withWitness();
    rig.probes.stop = async (point) => {
      if (point === "issue_after_reread") await haltSeenBy(rig, witness);
    };
    const { created } = await buy(rig, 1);
    const id = created.paymentId;
    expect(eventsOf(rig, id)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_acknowledged", "source_settled", "paid_undelivered"]);
    expect(rowOf(rig, id, "paid_undelivered")).toMatchObject({ outcome: "not_sent", reason: "source_evidence_assumption" });
    expect(counted(rig)).toEqual({ ...base, verify: base.verify + 1, settle: base.settle + 1 });
    expectRuntimeEqualsReplay(rig);
  });

  test("predicate at authorization record: 予約の後・署名の前の記録を書く時に止まる", async () => {
    const { rig, witness, base } = await withWitness();
    rig.probes.stop = async (point) => {
      if (point === "issue_after_reservation") await haltSeenBy(rig, witness);
    };
    const { created } = await buy(rig, 1);
    const id = created.paymentId;
    expect(eventsOf(rig, id)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_acknowledged", "source_settled", "handover_issuance_reserved", "unknown"]);
    expect(counted(rig)).toEqual({ ...base, verify: base.verify + 1, settle: base.settle + 1, reservations: base.reservations + 1 });
    expectRuntimeEqualsReplay(rig);
  });

  test("predicate at signer: 署名の前の記録の後・鍵を呼ぶ直前に止まる", async () => {
    const { rig, witness, base } = await withWitness();
    const original = rig.store.recordHandoverAuthorization.bind(rig.store);
    vi.spyOn(rig.store, "recordHandoverAuthorization").mockImplementation(async (...args) => {
      const written = await original(...args);
      await haltSeenBy(rig, witness);
      return written;
    });
    const { created } = await buy(rig, 1);
    const id = created.paymentId;
    expect(eventsOf(rig, id)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_acknowledged", "source_settled", "handover_issuance_reserved", "handover_authorization", "unknown"]);
    expect(counted(rig)).toEqual({ ...base, verify: base.verify + 1, settle: base.settle + 1, reservations: base.reservations + 1 });
    expectRuntimeEqualsReplay(rig);
  });

  // R-k should-fix 7（§8 A138）: 停止ではなく、この注文の格上げが、署名の前の記録と鍵の呼び出しの間に入る。
  test("escalation at signer: 署名の前の記録の後・鍵を呼ぶ直前に、この注文の格上げの行が入る → 鍵は 0 回、発行しない。動いている状態は行の再生と同じ", async () => {
    const rig = await start();
    const base = counted(rig);
    const original = rig.store.recordHandoverAuthorization.bind(rig.store);
    let escalatedId: string | undefined;
    vi.spyOn(rig.store, "recordHandoverAuthorization").mockImplementation(async (...args) => {
      const written = await original(...args);
      // 署名の前の記録が書けた直後（同じ注文）。見届けが書くのと同じ行。
      escalatedId = args[0] as string;
      await rig.store.append(escalatedId, SOURCE_RECONCILE_ESCALATED_EVENT, escalationPayloadOf("search_not_found"));
      return written;
    });
    const { created, result } = await buy(rig, 1);
    const id = created.paymentId;
    expect(escalatedId).toBe(id);
    expect(result.kind).not.toBe("issued");
    const events = eventsOf(rig, id);
    expect(events.indexOf("handover_authorization")).toBeGreaterThan(-1);
    expect(events.indexOf(SOURCE_RECONCILE_ESCALATED_EVENT)).toBeGreaterThan(events.indexOf("handover_authorization"));
    expect(events).not.toContain("handover_issued");
    expect(counted(rig)).toEqual({ ...base, verify: base.verify + 1, settle: base.settle + 1, reservations: base.reservations + 1 });
    expectRuntimeEqualsReplay(rig);
  });

  test("別の注文で前提の崩れを見た直後に、鍵の直前で止まる（崩れは、別の注文の実際の証拠の道が見つける）", async () => {
    const rig = await start();
    const { world } = rig;
    const second = await openOrder(rig, 2);
    const original = rig.store.recordHandoverAuthorization.bind(rig.store);
    let other: HandoverPurchaseResult | undefined;
    vi.spyOn(rig.store, "recordHandoverAuthorization").mockImplementation(async (...args) => {
      const written = await original(...args);
      if (other === undefined) {
        // 1 つ目の注文が署名の前の記録を書いた直後: USDC の実装が替わり、2 つ目の注文の証拠の確かめがそれを見る。
        world.chain.mine({ implementation: OTHER_IMPLEMENTATION });
        other = await rig.core.purchase({ ...orderInput(2), presented: credentialFor(second, 2) });
      }
      return written;
    });
    const { created, result } = await buy(rig, 1);
    expect(result.kind).not.toBe("issued");
    expect(other?.kind).not.toBe("issued");
    // 2 つ目の注文: 止める行が先、その後に自分の `unknown`。
    const all = rig.journal.records;
    const haltAt = all.findIndex((record) => record.event === DEPLOYMENT_HALTED_EVENT);
    const unknownAt = all.findIndex((record) => record.paymentId === second.paymentId && record.event === "unknown");
    expect(haltAt).toBeGreaterThan(-1);
    expect(unknownAt).toBeGreaterThan(haltAt);
    expect(all[haltAt]!.patch).toMatchObject({ reason: "source_evidence_assumption", paymentId: second.paymentId, observedImplementation: OTHER_IMPLEMENTATION });
    expect(all[unknownAt]!.patch).toMatchObject({ reason: "source_evidence_assumption" });
    // 1 つ目の注文: 記録は書いたが、鍵は呼ばれていない。
    expect(eventsOf(rig, created.paymentId)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_acknowledged", "source_settled", "handover_issuance_reserved", "handover_authorization", "unknown"]);
    expect(counted(rig)).toEqual({ verify: 2, settle: 2, reservations: 1, key: 0, refunds: 0 });
    expectRuntimeEqualsReplay(rig);
    // 印は止める行より先に書かれ、行が書けた後も残る: 次の起動は拒まれる。運用者が印を消した後は、行から止まったまま。
    expect(markerOf(rig)).toMatchObject({ cause: "observed_row_pending" });
    const again = await restartAfterOperatorRemovesMarker(rig);
    expect(again.store.markedHalted).toBe(true);
    expect(counted(again)).toMatchObject({ reservations: 1, key: 0 });
  });
});

describe("前提の崩れ（停止）", () => {
  test("動いている間の実装の変更: 止める行を先に書き、その注文は `unknown`。停止の中では、新しい注文も、ほかの注文の決済も始めない", async () => {
    const rig = await start();
    const { world } = rig;
    const waiting = await openOrder(rig, 2);
    rig.probes.beforeObserve = (_transaction, nth) => {
      if (nth === 2) world.chain.mine({ implementation: OTHER_IMPLEMENTATION });
    };
    const { created } = await buy(rig, 1);
    const id = created.paymentId;
    expect(eventsOf(rig)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_acknowledged", DEPLOYMENT_HALTED_EVENT, "unknown"]);
    expect(rowOf(rig, DEPLOYMENT_ROW_ID, DEPLOYMENT_HALTED_EVENT)).toMatchObject({ reason: "source_evidence_assumption", paymentId: id, expectedImplementation: rig.config.inboundEvidence.expectedImplementation, observedImplementation: OTHER_IMPLEMENTATION });
    expect(rowOf(rig, id, "unknown")).toMatchObject({ outcome: "unknown", reason: "source_evidence_assumption" });
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0, refunds: 0 });
    // 停止の中: 新しい注文は作らない。未払いの注文への支払いは、何も書かず・外へ送らずに断る。
    expect(await rig.core.open(orderInput(3))).toEqual({ kind: "handover_unavailable", reason: "halted" });
    expect(await rig.core.purchase({ ...orderInput(2), presented: credentialFor(waiting, 2) })).toEqual({ kind: "handover_unavailable", reason: "halted" });
    expect(eventsOf(rig, waiting.paymentId)).toEqual([]);
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0, refunds: 0 });
    // 再起動は印で拒まれる。運用者が印を消した後も、止まったまま（行から）。
    const again = await restartAfterOperatorRemovesMarker(rig);
    expect(again.store.markedHalted).toBe(true);
    expect(await again.core.open(orderInput(4))).toEqual({ kind: "handover_unavailable", reason: "halted" });
  });

  test.each([
    ["purchase_after_reread", 0, ["created", "source_credential_bound", "source_failed"]],
    ["purchase_after_source_pending", 0, ["created", "source_credential_bound", "source_pending", "source_failed"]],
    ["purchase_after_verify", 1, ["created", "source_credential_bound", "source_pending", "source_failed"]],
    ["purchase_after_budget", 1, ["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_failed"]],
  ] as const)("進行中の決済も、次の段の前で止まる（%s の後に別の注文が停止を見た）: settle は呼ばない", async (point, verify, rows) => {
    const rig = await start();
    const witness = await buy(rig, 7);
    const base = counted(rig);
    rig.probes.stop = async (at) => {
      if (at === point) await haltSeenBy(rig, witness.created.paymentId);
    };
    const { created } = await buy(rig, 1);
    const id = created.paymentId;
    expect(eventsOf(rig, id)).toEqual([...rows]);
    expect(rowOf(rig, id, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "source_evidence_assumption" });
    expect(counted(rig)).toEqual({ ...base, verify: base.verify + verify });
    expectRuntimeEqualsReplay(rig);
  });

  test("取り込みの見直しが前提の崩れを見たら、止める行を書く（外れも付け替えも書かない）", async () => {
    const rig = await start();
    const { created } = await buy(rig, 1);
    rig.world.chain.mine({ implementation: OTHER_IMPLEMENTATION });
    expect(await rig.core.recheckInclusion(created.paymentId)).toBe("halted");
    expect(eventsOf(rig)).toEqual([...HAPPY, DEPLOYMENT_HALTED_EVENT]);
    expect(rig.store.markedHalted).toBe(true);
  });

  test("止める行が書けなくても、発行は止まる:既に `source_settled` の注文の予約も、鍵の呼び出しも 0 回", async () => {
    const rig = await start();
    const { world } = rig;
    // 1 つ目の注文は `source_settled` まで（発行の前で止まった）。
    rig.probes.stop = (point) => {
      if (point === "purchase_after_settle") throw new Crash(point);
    };
    const first = await openOrder(rig, 1);
    await rig.core.purchase({ ...orderInput(1), presented: credentialFor(first, 1) }).catch(() => undefined);
    delete rig.probes.stop;
    expect(rig.store.statusOf(first.paymentId)).toBe("source_settled");
    expect(rig.store.issuanceBlockersFor(first.paymentId)).toEqual([]);
    // 2 つ目の注文の証拠の確かめが崩れを見るが、止める行の追記が失敗する。
    const append = rig.store.append.bind(rig.store);
    vi.spyOn(rig.store, "append").mockImplementation(async (paymentId, event, patch) => {
      if (event === DEPLOYMENT_HALTED_EVENT) throw new Error("disk full");
      return append(paymentId, event, patch);
    });
    rig.probes.beforeObserve = (_transaction, nth) => {
      if (nth === 2) world.chain.mine({ implementation: OTHER_IMPLEMENTATION });
    };
    const second = await buy(rig, 2);
    expect(eventsOf(rig)).not.toContain(DEPLOYMENT_HALTED_EVENT);
    expect(rowOf(rig, second.created.paymentId, "unknown")).toMatchObject({ reason: "source_evidence_assumption" });
    expect(rig.notes.some((line) => line.includes("halt row could not be journaled"))).toBe(true);
    // 行は無いが、止まっている: 4 か所の全てが同じ答え。
    expect(rig.store.markedHalted).toBe(true);
    expect(rig.store.issuanceBlockersFor(first.paymentId)).toContain("assumption_broken");
    const boundary = markedSigningBoundaryOf(rig.store, first.paymentId);
    const orderDigest = rig.store.byPaymentId(first.paymentId)!.handover!.orderDigest;
    expect(await rig.store.reserveHandoverIssuance(first.paymentId, orderDigest, boundary.identity()!)).not.toBe("reserved");
    expect(await rig.core.open(orderInput(3))).toEqual({ kind: "handover_unavailable", reason: "halted" });
    expect(counted(rig)).toEqual({ verify: 2, settle: 2, reservations: 0, key: 0, refunds: 0 });
  });
});

/** 今の取り込みの取引を外し、同じ authorization の別の取引を載せる。 */
function reinclude(rig: Rig, paymentId: string, label: string): string {
  const bound = rig.store.markedOrderOf(paymentId)!.bound!;
  const alias = rig.store.markedOrderOf(paymentId)!.alias!;
  const tx = paymentTx({ from: bound.from, to: bound.to, value: bound.value, nonce: bound.nonce }, label);
  reorgFromTx(rig.world, alias.txRef, (old) => old.map((entry) => (entry.hash === alias.txRef ? tx : entry)));
  rig.world.chain.mineMany(25);
  settleTags(rig.world.chain);
  return tx.hash;
}

describe("載り直し（別名の付け替え）と再起動をまたいで、署名は高々 1 回", () => {
  /** 予約 → 署名の口（記録・最後の守り）→ 照らし合わせ → 発行の記録（`issue()` と同じ順。store と本物の署名の口で）。 */
  async function issueAtBoundary(rig: Rig, paymentId: string): Promise<string> {
    const boundary = markedSigningBoundaryOf(rig.store, paymentId);
    const identity = boundary.identity();
    if (identity === undefined) return "no_identity";
    const reserved = await rig.store.reserveHandoverIssuance(paymentId, rig.store.byPaymentId(paymentId)!.handover!.orderDigest, identity);
    if (reserved !== "reserved") return `reservation:${reserved}`;
    const signed = await signUpstream(rig.world.kit, { recordAuthorization: boundary.recordAuthorization, lastGuard: boundary.lastGuard });
    if (!signed.ok) return `sign:${signed.reason}`;
    const verified = await boundary.verifyIssued(headerOf(signed));
    if (!verified.ok) return `verify:${verified.problem}`;
    return rig.store.recordHandoverIssued(paymentId, { headerName: "PAYMENT-SIGNATURE", headerSha256: "e".repeat(64), expiresAtMs: Date.now() + 60_000, storedBytes: 612, signingDigest: verified.signingDigest });
  }

  test("発行した注文: 取り込みが外れて別の取引に付け替わっても、再起動しても、2 回目の予約も署名も無い", async () => {
    const rig = await start();
    const { created, presented, result } = await buy(rig, 1);
    const id = created.paymentId;
    expect(result.kind).toBe("issued");
    expect(await rig.core.recheckInclusion(id)).toBe("unchanged");
    const before = rig.store.markedOrderOf(id)!.alias!;
    const moved = reinclude(rig, id, "second-inclusion");
    expect(await rig.core.recheckInclusion(id)).toBe("realiased");
    expect(eventsOf(rig, id)).toEqual([...HAPPY, "source_displaced", "source_realiased"]);
    expect(rowOf(rig, id, "source_displaced")).toEqual({ lost: plain(before) });
    expect(rowOf(rig, id, "source_realiased")).toMatchObject({ inclusion: { txRef: moved }, previous: plain(before) });
    expect(rig.store.markedOrderOf(id)!.alias!.txRef).toBe(moved);
    expectRuntimeEqualsReplay(rig);
    expect(await issueAtBoundary(rig, id)).toMatch(/^reservation:/);
    const again = await restart(rig);
    expect(await issueAtBoundary(again, id)).toMatch(/^reservation:/);
    await again.core.purchase({ ...orderInput(1), presented });
    expect(await again.core.recheckInclusion(id)).toBe("unchanged");
    expect(counted(again)).toEqual({ verify: 0, settle: 0, reservations: 1, key: 1, refunds: 0 });
  });

  test("発行の前に付け替わった注文: 新しい取り込みで 1 回だけ署名でき、もう一度付け替わっても・再起動しても 2 回目は無い", async () => {
    const rig = await start();
    rig.probes.stop = (point) => {
      if (point === "purchase_after_settle") throw new Crash(point);
    };
    const created = await openOrder(rig, 1);
    const presented = credentialFor(created, 1);
    await rig.core.purchase({ ...orderInput(1), presented }).catch(() => undefined);
    delete rig.probes.stop;
    const id = created.paymentId;
    expect(rig.store.statusOf(id)).toBe("source_settled");
    const identity = markedSigningBoundaryOf(rig.store, id).identity();
    reinclude(rig, id, "second-inclusion");
    expect(await rig.core.recheckInclusion(id)).toBe("realiased");
    // 発行の同一性（予約の鍵）は、取り込みが替わっても同じ。
    expect(markedSigningBoundaryOf(rig.store, id).identity()).toBe(identity);
    expect(await issueAtBoundary(rig, id)).toBe("recorded");
    expect(counted(rig)).toMatchObject({ reservations: 1, key: 1 });
    reinclude(rig, id, "third-inclusion");
    expect(await rig.core.recheckInclusion(id)).toBe("realiased");
    expect(await issueAtBoundary(rig, id)).toMatch(/^reservation:/);
    const again = await restart(rig);
    expect(markedSigningBoundaryOf(again.store, id).identity()).toBe(identity);
    expect(await issueAtBoundary(again, id)).toMatch(/^reservation:/);
    await again.core.purchase({ ...orderInput(1), presented });
    expect(counted(again)).toEqual({ verify: 0, settle: 0, reservations: 1, key: 1, refunds: 0 });
    expectRuntimeEqualsReplay(again);
  });

  test("外れただけ（付け替えの確かめがまだ）の注文は、発行しない。次の見直しが続きを行う", async () => {
    const rig = await start();
    const { world } = rig;
    rig.probes.stop = (point) => {
      if (point === "purchase_after_settle") throw new Crash(point);
    };
    const created = await openOrder(rig, 1);
    await rig.core.purchase({ ...orderInput(1), presented: credentialFor(created, 1) }).catch(() => undefined);
    delete rig.probes.stop;
    const id = created.paymentId;
    const moved = reinclude(rig, id, "second-inclusion");
    // 外れの行を書いた後の確かめ直しの間だけ、node が答えない。
    let failing = false;
    world.stub.override(() => (failing ? { fail: true } : undefined));
    const append = rig.store.append.bind(rig.store);
    vi.spyOn(rig.store, "append").mockImplementation(async (paymentId, event, patch) => {
      const written = await append(paymentId, event, patch);
      if (event === "source_displaced") failing = true;
      return written;
    });
    expect(await rig.core.recheckInclusion(id)).toBe("displaced");
    failing = false;
    expect(eventsOf(rig, id).at(-1)).toBe("source_displaced");
    expect(rig.store.issuanceBlockersFor(id)).toContain("displaced");
    expect(await issueAtBoundary(rig, id)).toMatch(/^reservation:/);
    expect(counted(rig)).toMatchObject({ reservations: 0, key: 0 });
    // 再起動の後の見直しが、付け替えを書く（起動の確かめ直しを走らせずに、見直しの口そのものを見る）。
    // 起動の直後は柵のもと: 見直しの口は、確かめ直しの操作に任せる。確かめ直しが続き（付け替え）を書いて、柵が下りる。
    const again = await restart(rig, { recover: false });
    expect(again.store.openObservations).toEqual([id]);
    expect(await again.core.recheckInclusion(id)).toBe("unavailable");
    expect(eventsOf(again, id).at(-1)).toBe("paid_undelivered");
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(eventsOf(again, id).at(-1)).toBe("source_realiased");
    expect(await again.core.recheckInclusion(id)).toBe("unchanged");
    expect(again.store.markedOrderOf(id)!.alias!.txRef).toBe(moved);
    expect(again.store.issuanceBlockersFor(id)).not.toContain("displaced");
    expect(counted(again)).toMatchObject({ reservations: 0, key: 0 });
  });

  test("読めないだけでは外さない。receipt が消え、完全な探索に代わりも無い時は外れを記録する（設計 §2.4 (A)。P-T5c の 2 回目のレビュー）", async () => {
    const rig = await start();
    const { created } = await buy(rig, 1);
    const id = created.paymentId;
    const alias = rig.store.markedOrderOf(id)!.alias!;
    // 取引が消えた（どこにも載っていない）。読めない間は外さない。
    reorgFromTx(rig.world, alias.txRef, (old) => old.filter((entry) => entry.hash !== alias.txRef));
    rig.probes.observeInstead = () => ({ kind: "not_yet", reason: "rpc_timeout" });
    expect(await rig.core.recheckInclusion(id)).toBe("pending");
    expect(eventsOf(rig, id)).toEqual([...HAPPY]);
    delete rig.probes.observeInstead;
    // 確定の anchor が取り込みの高さ + confirmations にまだ届かない間は、外さない（P-T5c の 3 回目のレビュー: 積極的な証拠の (i)）。
    expect(await rig.core.recheckInclusion(id)).toBe("pending");
    expect(eventsOf(rig, id)).toEqual([...HAPPY]);
    rig.world.chain.mineMany(30);
    settleTags(rig.world.chain);
    // 確定の anchor の下で、取り込みの高さの block の hash が違い、receipt が無く、その高さを含む完全な探索に一致する候補が無い → 外れ
    // （決済済みと言わない）。代わりは無いので付け替えない。
    expect(await rig.core.recheckInclusion(id)).toBe("displaced");
    expect(eventsOf(rig, id)).toEqual([...HAPPY, "source_displaced"]);
    expect(rig.store.issuanceBlockersFor(id)).toContain("displaced");
    expect(await rig.core.recheckInclusion("no-such-order")).toBe("unavailable");
  });
});

describe("署名者の入れ替えと、証拠の道の無い core", () => {
  test("前の署名者で作った未払いの注文は、昇格させない（journal の失敗とは別の答え。何も書かず・外へ送らない）", async () => {
    const rig = await start();
    const created = await openOrder(rig, 1);
    const presented = credentialFor(created, 1);
    const again = await restart(rig, { kit: createSigningKit() });
    const result = await again.core.purchase({ ...orderInput(1), presented });
    expect(result).toMatchObject({ kind: "payment_not_accepted", reason: "quote_changed" });
    expect(eventsOf(again)).toEqual([]);
    expect(counted(again)).toEqual({ verify: 0, settle: 0, reservations: 0, key: 0, refunds: 0 });
    // 新しい署名者での新しい注文は、その署名者を記録して進む。
    const fresh = await openOrder(again, 2);
    again.probes.stop = (point) => {
      if (point === "purchase_after_bound") throw new Crash(point);
    };
    await again.core.purchase({ ...orderInput(2), presented: credentialFor(fresh, 2) }).catch(() => undefined);
    expect((rowOf(again, fresh.paymentId, "created")!["handover"] as Record<string, unknown>)["outboundSigner"]).not.toBe(rig.world.kit.address);
  });

  test("前の署名者で束縛まで進んだ注文は、署名者が替わった後、続きを進めない", async () => {
    const rig = await start();
    rig.probes.stop = (point) => {
      if (point === "purchase_after_bound") throw new Crash(point);
    };
    const created = await openOrder(rig, 1);
    const presented = credentialFor(created, 1);
    await rig.core.purchase({ ...orderInput(1), presented }).catch(() => undefined);
    // chain の時刻を `validBefore` の後へ進める（確定の anchor の時刻で期限を過ぎた状態。chain は壁の時計より前から始まる: P-T6）。
    rig.world.chain.mine({ timestamp: BigInt(presented.authorization.validBefore) + 1n });
    rig.world.chain.mineMany(15);
    settleTags(rig.world.chain);
    const again = await restart(rig, { kit: createSigningKit() });
    await again.core.purchase({ ...orderInput(1), presented });
    // 再起動の確かめ直し（回復の柵の (c)。P-T5c のレビュー）が、確定の anchor で束縛の authorization を読み、使われずに期限を過ぎていれば決着させて
    // 閉じる（chain の時刻は `validBefore` の後）。決済の続きの行（`source_pending` など）は無い。
    expect(eventsOf(again, created.paymentId)).toEqual(["created", "source_credential_bound", "source_reconciled", "handover_closed"]);
    expect(rowOf(again, created.paymentId, "source_reconciled")).toMatchObject({ outcome: "unused_after_expiry" });
    expect(counted(again)).toMatchObject({ verify: 0, settle: 0, reservations: 0 });
  });

  test("印のある journal に、証拠の道の無い core を合わせても、行は 1 つも書けない（外へも送らない）", async () => {
    const UNAVAILABLE = { kind: "handover_unavailable", reason: "inbound_unavailable" };
    // 証拠の道のある core で: 未払いの注文（1）と、束縛の後で止まった注文（2）を作る。
    const rig = await start();
    const unpaid = await openOrder(rig, 1);
    rig.probes.stop = (point) => {
      if (point === "purchase_after_bound") throw new Crash(point);
    };
    const bound = await openOrder(rig, 2);
    const boundCredential = credentialFor(bound, 2);
    await rig.core.purchase({ ...orderInput(2), presented: boundCredential }).catch(() => undefined);
    expect(eventsOf(rig)).toEqual(["created", "source_credential_bound"]);
    // 再起動: 同じ署名者、証拠の道の無い core。
    const again = await restart(rig, { evidence: false });
    const discovered = vi.spyOn(again.ledger, "put");
    // 束縛の後で止まった注文への、同じ credential の再送: 続きを進めない（`source_pending`・verify・予算の予約・settle のどれも起きない）。
    const resumed = await again.core.purchase({ ...orderInput(2), presented: boundCredential });
    expect(eventsOf(again)).toEqual(["created", "source_credential_bound"]);
    expect(counted(again)).toEqual({ verify: 0, settle: 0, reservations: 0, key: 0, refunds: 0 });
    expect(resumed).toEqual(UNAVAILABLE);
    // 新しい注文は作らない。未払いの注文への支払いも受けない。
    expect(await again.core.open(orderInput(3))).toEqual(UNAVAILABLE);
    expect(await again.core.purchase({ ...orderInput(1), presented: credentialFor(unpaid, 1) })).toEqual(UNAVAILABLE);
    expect(eventsOf(again)).toEqual(["created", "source_credential_bound"]);
    expect(discovered).not.toHaveBeenCalled();
    expect(counted(again)).toEqual({ verify: 0, settle: 0, reservations: 0, key: 0, refunds: 0 });
    // 取り込みの見直しも、証拠の道が無ければ動かない。
    expect(await again.core.recheckInclusion(bound.paymentId)).toBe("unavailable");
  });

  test("印の無い未払いの注文の控えは、印のある core では読めない注文（昇格させない・何も書かない）", async () => {
    const rig = await start();
    // 控えに書く行から印（`evidence`）だけを落とす（印の無い core が作った控えと同じ形）。core は、書いた控えを読み直して読めないので、注文を返さない。
    const put = rig.ledger.put.bind(rig.ledger);
    let offer: InboundOffer | undefined;
    vi.spyOn(rig.ledger, "put").mockImplementation(async (entry) => {
      const { evidence: _mark, ...handover } = entry.record["handover"] as Record<string, unknown>;
      offer = (entry.record["source"] as { offer: InboundOffer }).offer;
      return put({ ...entry, record: { ...entry.record, handover } });
    });
    expect(await rig.core.open(orderInput(1))).toEqual({ kind: "handover_unavailable", reason: "ledger_write_failed" });
    const presented = presentedFor(offer!, Date.now(), { from: fromOf(1), nonce: nonceOf(1) });
    const again = await restart(rig);
    expect(await again.core.purchase({ ...orderInput(1), presented })).toMatchObject({ kind: "payment_not_accepted", reason: "order_unreadable" });
    expect(eventsOf(again)).toEqual([]);
    expect(counted(again)).toMatchObject({ verify: 0, settle: 0 });
  });

  test("今の設定の署名者が store に無ければ、注文を作らない", async () => {
    const rig = await start(newWorld(), { liveSigner: false });
    expect(await rig.core.open(orderInput(1))).toEqual({ kind: "handover_unavailable", reason: "outbound_unavailable" });
  });

  test("証拠の道は、印のある journal と、正しい設定の値でだけ組める", async () => {
    await expect(start(newWorld(), { settings: { searchReserveMs: 30_000 } })).rejects.toThrow(/evidence settings/);
    await expect(start(newWorld(), { settings: { pollMs: 0 } })).rejects.toThrow(/evidence settings/);
    const workDir = await makeWorkDir("accept-issue-");
    try {
      const plainHarness = await openHarness(workDir);
      const marked = await start();
      const evidence = { reader: readerOf(marked.world), deploymentId: marked.config.router.deploymentId, settings: { ...evidenceConfigOf(marked.config) }, monotonicNow: () => 0, timing: MAINNET_STAGE_TIMING };
      expect(() => createHandoverCore({ ...plainHarness.deps, evidence })).toThrow(/marked journal/);
      await plainHarness.close();
    } finally {
      await removeWorkDir(workDir);
    }
  });

  test("数は正準の 10 進だけ:読み替えの要る credential（先頭の 0・16 進）は束縛しない", async () => {
    const rig = await start();
    const created = await openOrder(rig, 1);
    const good = credentialFor(created, 1);
    for (const change of [{ validAfter: "00" }, { validAfter: "0x0" }, { value: `0${good.authorization.value}` }]) {
      const result = await rig.core.purchase({ ...orderInput(1), presented: { ...good, authorization: { ...good.authorization, ...change } } });
      expect(result).toMatchObject({ kind: "payment_not_accepted", reason: "credential_mismatch" });
    }
    expect(eventsOf(rig)).toEqual([]);
    expect(counted(rig)).toMatchObject({ verify: 0, settle: 0 });
  });
});

/** 試験が解くまで待たせる点。 */
function deferred(): { readonly promise: Promise<void>; resolve(): void } {
  let resolve = (): void => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** 待たせる（試験が解くまで。試験が途中で落ちた時に後始末が止まらないよう、上限を置く）。 */
const held = (gate: { readonly promise: Promise<void> }): Promise<void> => Promise.race([gate.promise, new Promise<void>((resolve) => setTimeout(resolve, 3_000))]);

/** 崩れを見た block が正準の形でない答え（止める行にできない）。 */
const UNWRITABLE_BREAK = { kind: "assumption_broken", break: { cause: "implementation_malformed", block: { number: -1n, hash: "0x00" } } } as unknown as TransactionObservationResult;

describe("止める行を確かに書けなかった停止は、再起動をまたいで残る（停止の印のファイル）", () => {
  type Seen = "purchase" | "recheck";
  type Failure = "unwritable" | "unbuildable" | "refused" | "write" | "checkpoint";
  const CAUSE: Readonly<Record<Failure, string>> = { unwritable: "row_unbuildable", unbuildable: "row_unbuildable", refused: "row_refused", write: "row_write_failed", checkpoint: "checkpoint_sync_failed" };

  /** 前提の崩れを `seen` の道で見せ、止める行を `failure` の形で失敗させる。 */
  async function breakSeen(seen: Seen, failure: Failure, hooks: FsHooks = {}): Promise<{ rig: Rig; keyBefore: number }> {
    const world = newWorld();
    const rig = await start(world, {
      fs: hookedFs(hooks),
      // 止める行を作る時の値が誤っていて、行を作る関数が投げる。
      ...(failure === "unbuildable" ? { settings: { expectedImplementation: "not-an-address" } } : {}),
    });
    if (failure === "refused") {
      const append = rig.store.append.bind(rig.store);
      vi.spyOn(rig.store, "append").mockImplementation(async (paymentId, event, patch) => {
        if (event === DEPLOYMENT_HALTED_EVENT) throw new Error("refused before any byte");
        return append(paymentId, event, patch);
      });
    }
    let haltRowWritten = false;
    const beforeWrite = hooks.beforeWrite;
    hooks.beforeWrite = async (data) => {
      await beforeWrite?.(data);
      if (!data.includes(`"${DEPLOYMENT_HALTED_EVENT}"`)) return;
      if (failure === "write") throw new Error("journal device failed");
      haltRowWritten = true;
    };
    hooks.beforeRename = () => {
      // 止める行は書けたが、その行の控えの同期（rename）が失敗する。
      if (failure === "checkpoint" && haltRowWritten) throw new Error("checkpoint device failed");
    };
    const breakNow = (): void => {
      if (failure === "unwritable") rig.probes.observeInstead = () => UNWRITABLE_BREAK;
      else world.chain.mine({ implementation: OTHER_IMPLEMENTATION });
    };
    if (seen === "purchase") {
      rig.probes.beforeObserve = (_transaction, nth) => {
        if (nth === 2) breakNow();
      };
      const keyBefore = world.kit.calls();
      const outcome = await buy(rig, 1).catch(() => undefined);
      expect(outcome?.result.kind).not.toBe("issued");
      return { rig, keyBefore };
    }
    const { created, result } = await buy(rig, 1);
    expect(result.kind).toBe("issued");
    const keyBefore = world.kit.calls();
    breakNow();
    expect(await rig.core.recheckInclusion(created.paymentId)).toBe("halted");
    return { rig, keyBefore };
  }

  const CASES = (["purchase", "recheck"] as const).flatMap((seen) =>
    (["unwritable", "unbuildable", "refused", "write", "checkpoint"] as const).flatMap((failure) => (["first", "second"] as const).map((attempt) => [seen, failure, attempt] as const)),
  );

  test.each(CASES)("%s の道で崩れを見て、止める行が %s で残らない（印は %s 度目の書き込みで残る）: このプロセスは止まったまま、次の起動は拒まれる", async (seen, failure, attempt) => {
    // 印は止める行より先に書く（事情は `observed_row_pending`）。その 1 度目が失敗した時だけ、行の失敗の事情でもう 1 度書く。
    let markerLinks = 0;
    const { rig, keyBefore } = await breakSeen(seen, failure, {
      beforeLink: (to) => {
        if (!to.endsWith(".halted")) return;
        markerLinks += 1;
        if (attempt === "second" && markerLinks === 1) throw new Error("marker device failed once");
      },
    });
    expect(markerLinks).toBe(attempt === "first" ? 1 : 2);
    // 印: 正準の 1 行（版・配備の id・時刻・理由の符号だけ）。
    const marker = markerOf(rig);
    expect(marker).toMatchObject({ v: 1, deploymentId: rig.config.router.deploymentId, cause: attempt === "first" ? "observed_row_pending" : CAUSE[failure] });
    expect(Object.keys(marker as object).sort()).toEqual(["at", "cause", "deploymentId", "v"]);
    expect(rig.notes.some((line) => line.includes("a halt marker was written"))).toBe(true);
    // このプロセス: 行は公開されていないが、止まっている。
    expect(eventsOf(rig)).not.toContain(DEPLOYMENT_HALTED_EVENT);
    expect(rig.store.markedHalted).toBe(true);
    expect(await rig.core.open(orderInput(9))).toEqual({ kind: "handover_unavailable", reason: "halted" });
    expect(rig.world.kit.calls()).toBe(keyBefore);
    // 再起動: 起動時の検査が通る chain に戻っていても（実装を替えて戻した）、印がある間は起動しない。印は消えない。
    rig.world.chain.mine({ implementation: rig.config.inboundEvidence.expectedImplementation });
    await rig.close().catch(() => undefined);
    await expect(openJournal(rig.config)).rejects.toMatchObject({ code: "mainnet_journal_refused", reason: "halt_marker_present" });
    await expect(openJournal(rig.config)).rejects.toMatchObject({ reason: "halt_marker_present" });
    expect(markerOf(rig)).toEqual(marker);
  });

  test("行は durable に書けたが控えの同期が失敗した場合: 運用者が印を消した後の起動は、journal の行から停止を再生する（止まったまま）", async () => {
    const { rig } = await breakSeen("purchase", "checkpoint");
    await rig.close().catch(() => undefined);
    await expect(openJournal(rig.config)).rejects.toMatchObject({ reason: "halt_marker_present" });
    // 運用者の操作（Router を止めている間）: 印を消す。Router は消さない。
    rmSync(markerPathOf(rig));
    const again = await restart(rig);
    expect(again.journal.startup).toBe("ahead");
    expect(eventsOf(again)).toContain(DEPLOYMENT_HALTED_EVENT);
    expect(again.store.markedHalted).toBe(true);
    expect(await again.core.open(orderInput(9))).toEqual({ kind: "handover_unavailable", reason: "halted" });
    expect(markerOf(again)).toBe("absent");
  });

  test("印は止める行より先に durable になり、行が書けた後も残る: 次の起動は、停止の行が在っても拒まれる（消すのは運用者だけ）", async () => {
    const hooks: FsHooks = {};
    const rig = await start(newWorld(), { fs: hookedFs(hooks) });
    const order: string[] = [];
    hooks.beforeWrite = (data) => {
      if (data.includes(`"${DEPLOYMENT_HALTED_EVENT}"`)) order.push(`halt row (marker ${markerOf(rig) === "absent" ? "absent" : "present"})`);
    };
    rig.probes.beforeObserve = (_transaction, nth) => {
      if (nth === 2) rig.world.chain.mine({ implementation: OTHER_IMPLEMENTATION });
    };
    await buy(rig, 1);
    // 止める行の書き込みが始まった時には、印はもう在る。
    expect(order).toEqual(["halt row (marker present)"]);
    expect(eventsOf(rig)).toContain(DEPLOYMENT_HALTED_EVENT);
    const marker = markerOf(rig);
    expect(marker).toMatchObject({ v: 1, deploymentId: rig.config.router.deploymentId, cause: "observed_row_pending" });
    expect(rig.notes.some((line) => line.includes("halt marker"))).toBe(false);
    // 実装が元に戻っていても、印が在る間は起動しない。journal と控えには 1 バイトも書かない。
    rig.world.chain.mine({ implementation: rig.config.inboundEvidence.expectedImplementation });
    await rig.close();
    const before = bytesOf(rig.config);
    await expect(openJournal(rig.config)).rejects.toMatchObject({ reason: "halt_marker_present" });
    expect(bytesOf(rig.config)).toBe(before);
    expect(markerOf(rig)).toEqual(marker);
    // 運用者が印を消した後: 行から止まったまま。行は足さない。
    rmSync(markerPathOf(rig));
    const again = await restart(rig);
    expect(again.store.markedHalted).toBe(true);
    expect(eventsOf(again).filter((event) => event === DEPLOYMENT_HALTED_EVENT)).toHaveLength(1);
  });

  test("既に停止の行が効いている時にもう一度崩れを見ても、行は足さない（印は書く: 最初の 1 つが残る）", async () => {
    const rig = await start();
    const { created, result } = await buy(rig, 1);
    expect(result.kind).toBe("issued");
    await haltSeenBy(rig, created.paymentId);
    rig.world.chain.mine({ implementation: OTHER_IMPLEMENTATION });
    expect(await rig.core.recheckInclusion(created.paymentId)).toBe("halted");
    expect(eventsOf(rig).filter((event) => event === DEPLOYMENT_HALTED_EVENT)).toHaveLength(1);
    const marker = markerOf(rig);
    expect(marker).toMatchObject({ cause: "observed_row_pending" });
    // 行にできない崩れでも同じ（停止の行が効いている。印は最初の 1 つのまま）。行が効いているので、「行を残せなかった」とは言わない。
    rig.probes.observeInstead = () => UNWRITABLE_BREAK;
    expect(await rig.core.recheckInclusion(created.paymentId)).toBe("halted");
    expect(eventsOf(rig).filter((event) => event === DEPLOYMENT_HALTED_EVENT)).toHaveLength(1);
    expect(markerOf(rig)).toEqual(marker);
    expect(rig.notes.some((line) => line.includes("halt marker"))).toBe(false);
  });

  test("止める行の追記が失敗で返っても、その間に停止の行が効いていれば、「行を残せなかった」とは言わない", async () => {
    const rig = await start();
    const { created, result } = await buy(rig, 1);
    expect(result.kind).toBe("issued");
    // 追記は行を書いた後に失敗として返る（待っている間に別の注文が見た停止の行が先に書けた時と同じ: 2 つ目の行は拒まれるが、停止は行で効いている）。
    const append = rig.store.append.bind(rig.store);
    vi.spyOn(rig.store, "append").mockImplementation(async (paymentId, event, patch) => {
      await append(paymentId, event, patch);
      if (event === DEPLOYMENT_HALTED_EVENT) throw new Error("refused: already halted");
    });
    rig.world.chain.mine({ implementation: OTHER_IMPLEMENTATION });
    expect(await rig.core.recheckInclusion(created.paymentId)).toBe("halted");
    expect(eventsOf(rig).filter((event) => event === DEPLOYMENT_HALTED_EVENT)).toHaveLength(1);
    expect(markerOf(rig)).toMatchObject({ cause: "observed_row_pending" });
    expect(rig.notes.some((line) => line.includes("halt marker"))).toBe(false);
  });

  test("印の名前に管理されるディレクトリを置いた配備は、開く時も初期化の時も拒む（実際の置き場所で）", async () => {
    const rig = await start();
    await rig.close();
    const { config } = rig;
    const managedStorage = [{ name: "vault", dir: markerPathOf(rig) }];
    await expect(openCheckedMainnetJournal({ journalPath: config.journalPath, checkpointPath: config.checkpointPath, expect: mainnetJournalIdentityOf(config), managedStorage })).rejects.toMatchObject({ reason: "paths_invalid" });
    const dir = ws.tempDir();
    const checkpointPath = path.join(dir, "journal.checkpoint.json");
    await expect(
      initMainnetJournalFiles({ journalPath: path.join(dir, "journal.ndjson"), checkpointPath, identity: mainnetJournalIdentityOf(config), at: "2026-12-17T00:00:00.000Z", managedStorage: [{ name: "vault", dir: haltMarkerPathOf(checkpointPath) }] }),
    ).rejects.toMatchObject({ reason: "paths_invalid" });
    expect(readdirSync(dir)).toEqual([]);
  });

  test("印も書けなければ、止まるのはこのプロセスの間だけ（その事実を診断に出す）。止まっている間は、発行のどの所も進まない", async () => {
    const { rig, keyBefore } = await breakSeen("purchase", "refused", {
      beforeLink: (to) => {
        if (to.endsWith(".halted")) throw new Error("marker device failed");
      },
    });
    expect(markerOf(rig)).toBe("absent");
    expect(readdirSync(path.dirname(markerPathOf(rig))).some((name) => name.includes(".halted"))).toBe(false);
    expect(rig.notes.some((line) => line.includes("halt marker could not be written") && line.includes("this process only"))).toBe(true);
    expect(rig.store.markedHalted).toBe(true);
    expect(await rig.core.open(orderInput(9))).toEqual({ kind: "handover_unavailable", reason: "halted" });
    expect(rig.world.kit.calls()).toBe(keyBefore);
  });

  const MARKER_DEVICE_FAILS: FsHooks = {
    beforeLink: (to) => {
      if (to.endsWith(".halted")) throw new Error("marker device failed");
    },
  };

  test.each(["unwritable", "unbuildable", "refused"] as const)(
    "印も書けず、止める行も %s で残らない（journal は動いている）: 崩れを見た注文には何も書かない。`source_acknowledged` が跡になり、再起動の後は回復の柵が立つ",
    async (failure) => {
      const { rig, keyBefore } = await breakSeen("purchase", failure, { ...MARKER_DEVICE_FAILS });
      expect(rig.notes.some((line) => line.includes("this process only"))).toBe(true);
      expect(markerOf(rig)).toBe("absent");
      const [id] = rig.store.recoveryCandidates;
      // `unknown` を書けば、崩れを見たことの唯一の跡（`source_acknowledged` のままの注文）を自分で消す。
      expect(eventsOf(rig, id!).at(-1)).toBe("source_acknowledged");
      expect(eventsOf(rig)).not.toContain("unknown");
      expect(eventsOf(rig)).not.toContain(DEPLOYMENT_HALTED_EVENT);
      expect(rig.store.markedHalted).toBe(true);
      // journal は動いている（この後の行は書ける）。実装が元に戻って、起動時の検査が通る chain でも、再起動の後は柵が止める。
      rig.world.chain.mine({ implementation: rig.config.inboundEvidence.expectedImplementation });
      const again = await restart(rig, { recover: false });
      expect(again.loadedOpen).toEqual([id]);
      expect(again.store.markedHalted).toBe(false);
      expect(again.store.recoveryPending).toBe(true);
      expect(await again.core.open(orderInput(9))).toEqual({ kind: "handover_unavailable", reason: "recovery_pending" });
      expect(again.world.kit.calls()).toBe(keyBefore);
    },
  );

  test("印も止める行も残せなかった後で、柵に止められた別の注文が崩れの理由の行を書いた: 次の起動は拒まれる（`halt_unrecorded`。1 バイトも書かない）", async () => {
    const world = newWorld();
    const rig = await start(world, { fs: hookedFs({ ...MARKER_DEVICE_FAILS }), settings: { expectedImplementation: "not-an-address" } });
    // 別の注文は、成功の応答を記録した所（証拠の確かめの前）で待っている。
    const other = await openOrder(rig, 2);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => void (release = resolve));
    let reached!: () => void;
    const atGate = new Promise<void>((resolve) => void (reached = resolve));
    rig.probes.stop = async (point, paymentId) => {
      if (point !== "purchase_after_acknowledged" || paymentId !== other.paymentId) return;
      reached();
      await gate;
    };
    const otherDone = rig.core.purchase({ ...orderInput(2), presented: credentialFor(other, 2) });
    await atGate;
    let broke = false;
    rig.probes.beforeObserve = (_transaction, nth) => {
      if (nth !== 2 || broke) return;
      broke = true;
      world.chain.mine({ implementation: OTHER_IMPLEMENTATION });
    };
    try {
      const { created } = await buy(rig, 1);
      expect(broke).toBe(true);
      expect(eventsOf(rig, created.paymentId).at(-1)).toBe("source_acknowledged");
      expect(rig.notes.some((line) => line.includes("this process only"))).toBe(true);
      // 実装が元に戻った後、別の注文が進む: 証拠は確かめられるが、柵（見た停止）が `source_settled` を止め、崩れの理由の `unknown` で終わる。停止の行は無い。
      world.chain.mine({ implementation: rig.config.inboundEvidence.expectedImplementation });
    } finally {
      release();
      await otherDone.catch(() => undefined);
    }
    expect(eventsOf(rig, other.paymentId).at(-1)).toBe("unknown");
    expect(rowOf(rig, other.paymentId, "unknown")).toMatchObject({ reason: "source_evidence_assumption" });
    expect(eventsOf(rig)).not.toContain(DEPLOYMENT_HALTED_EVENT);
    expect(markerOf(rig)).toBe("absent");
    await rig.close();
    const before = bytesOf(rig.config);
    await expect(openJournal(rig.config)).rejects.toMatchObject({ code: "mainnet_journal_refused", reason: "halt_unrecorded" });
    expect(bytesOf(rig.config)).toEqual(before);
  });

  test.each(["跡だけ（停止の行が無い）", "停止の行が跡より前", "停止の行が跡より後"] as const)("崩れを見た注文の `unknown`（理由 `source_evidence_assumption`）が残った journal（%s）: 停止の行が効いていなければ起動しない。効いていれば、止まったまま起動する", async (order) => {
    const rig = await start();
    const interrupted = await interruptAtAcknowledged(rig, 1);
    const trace = (): Promise<unknown> => rig.store.append(interrupted.paymentId, "unknown", { outcome: "unknown", reason: "source_evidence_assumption" });
    if (order === "停止の行が跡より前") await haltSeenBy(rig, interrupted.paymentId);
    await trace();
    if (order === "停止の行が跡より後") await haltSeenBy(rig, interrupted.paymentId);
    await rig.close();
    const before = bytesOf(rig.config);
    if (order === "跡だけ（停止の行が無い）") {
      await expect(openJournal(rig.config)).rejects.toMatchObject({ code: "mainnet_journal_refused", reason: "halt_unrecorded" });
      expect(bytesOf(rig.config)).toEqual(before);
      return;
    }
    const again = await restart(rig);
    expect(again.store.markedHalted).toBe(true);
    expect(await again.core.open(orderInput(9))).toEqual({ kind: "handover_unavailable", reason: "halted" });
  });

  test("行だけの判定（`markedUnrecordedHaltOf`）: 跡と停止の行と解除の行の、どの順でも", () => {
    const trace = (event: string, reason = "source_evidence_assumption") => ({ event, patch: { reason } });
    const halted = { event: DEPLOYMENT_HALTED_EVENT, patch: {} };
    const released = { event: "deployment_halt_released", patch: {} };
    expect(markedUnrecordedHaltOf([])).toBe(false);
    for (const event of ["unknown", "source_failed", "paid_undelivered"]) {
      expect(markedUnrecordedHaltOf([trace(event)]), event).toBe(true);
      expect(markedUnrecordedHaltOf([trace(event, "search_not_found")]), event).toBe(false);
      expect(markedUnrecordedHaltOf([halted, trace(event)]), event).toBe(false);
      expect(markedUnrecordedHaltOf([trace(event), halted]), event).toBe(false);
      // 解除は、それより前の跡を解く。解除の後（停止の効いていない間）の跡は、また拒む。
      expect(markedUnrecordedHaltOf([trace(event), halted, released]), event).toBe(false);
      expect(markedUnrecordedHaltOf([halted, released, trace(event)]), event).toBe(true);
      expect(markedUnrecordedHaltOf([halted, trace(event), released, trace(event), halted]), event).toBe(false);
    }
    expect(markedUnrecordedHaltOf([trace("source_settled")])).toBe(false);
  });

  test("印は最初の 1 つが残る（上書きしない）。柵を立てずに停止を記録する呼び出しは受けない", async () => {
    const rig = await start();
    await rig.journal.writeHaltMarker("row_refused");
    const first = markerOf(rig);
    await rig.journal.writeHaltMarker("row_unbuildable");
    expect(markerOf(rig)).toEqual(first);
    expect(first).toMatchObject({ cause: "row_refused" });
    await expect(rig.store.recordDeploymentHalt(() => undefined)).rejects.toThrow(/halt barrier/);
    expect(rig.store.markedHalted).toBe(false);
  });

  test("印の名前に在るものが、この配備の正準の印でなくても起動しない（読めない印を「無い」と読まない）。journal と控えには 1 バイトも書かない", async () => {
    const rig = await start();
    await buy(rig, 1);
    await rig.close();
    const before = bytesOf(rig.config);
    const marker = markerPathOf(rig);
    const canonical = { v: 1, deploymentId: rig.config.router.deploymentId, at: "2026-12-17T00:00:00.000Z", cause: "row_refused" };
    for (const body of ["", "{}", "not json\n", JSON.stringify(canonical), `${JSON.stringify({ ...canonical, deploymentId: "ab".repeat(16) })}\n`, `${JSON.stringify({ ...canonical, cause: "something_else" })}\n`, `${JSON.stringify({ ...canonical, url: "https://example.invalid/" })}\n`]) {
      writeFileSync(marker, body);
      await expect(openJournal(rig.config), JSON.stringify(body)).rejects.toMatchObject({ reason: "halt_marker_unreadable" });
    }
    rmSync(marker);
    mkdirSync(marker);
    await expect(openJournal(rig.config)).rejects.toMatchObject({ reason: "halt_marker_unreadable" });
    rmSync(marker, { recursive: true });
    // 正準の印は、別の理由（在る）で拒む。
    writeFileSync(marker, `${JSON.stringify(canonical)}\n`);
    await expect(openJournal(rig.config)).rejects.toMatchObject({ reason: "halt_marker_present" });
    expect(bytesOf(rig.config)).toBe(before);
    rmSync(marker);
    await (await openJournal(rig.config)).close();
  });

  test("初期化の道具は、印が在る置き場所には作らない（何も書かない）", async () => {
    const base = (await start()).config;
    const dir = ws.tempDir();
    const config: MainnetRuntimeConfig = { ...base, journalPath: path.join(dir, "journal.ndjson"), checkpointPath: path.join(dir, "journal.checkpoint.json"), router: { ...base.router, handover: { ...base.router.handover, vaultDir: path.join(dir, "vault") } } };
    writeFileSync(haltMarkerPathOf(config.checkpointPath), "left by a previous journal");
    await expect(initMainnetJournal(config, TEST_MAINNET_SHAPE_CONSTANTS)).rejects.toMatchObject({ code: "journal_init_refused", reason: "halt_marker_exists" });
    expect(readdirSync(dir)).toEqual([path.basename(haltMarkerPathOf(config.checkpointPath))]);
    rmSync(haltMarkerPathOf(config.checkpointPath));
    await initMainnetJournal(config, TEST_MAINNET_SHAPE_CONSTANTS);
    expect(existsSync(config.journalPath)).toBe(true);
  });

  test("印の名前は、ほかのファイルにも、管理されるディレクトリにも使わせない", () => {
    const dir = path.join(path.sep, "data", "router");
    const checkpoint = path.join(dir, "journal.checkpoint.json");
    const marker = haltMarkerPathOf(checkpoint);
    expect(marker).toBe(path.join(dir, "journal.checkpoint.json.halted"));
    expect(journalNamesProblemOf(path.join(dir, "journal.ndjson"), checkpoint)).toBeUndefined();
    expect(journalNamesProblemOf(marker, checkpoint)).toMatch(/halt marker/);
    // 印の一時ファイルの名前の形も、journal に使わせない。
    expect(journalNamesProblemOf(`${marker}.init-0123456789abcdef.tmp`, checkpoint)).toMatch(/temporary file name/);
    expect(managedStorageProblemOf(path.join(dir, "journal.ndjson"), checkpoint, [{ name: "vault", dir: path.join(dir, "vault") }])).toBeUndefined();
    expect(managedStorageProblemOf(path.join(dir, "journal.ndjson"), checkpoint, [{ name: "vault", dir: marker }])).toMatch(/vault/);
  });
});

describe("見た停止は、止める行が書ける前から全ての注文を止める（柵）", () => {
  test("止める行の追記が列に並んでいる間に、別の注文の署名の前の記録が書き終わっても、鍵は呼ばれない", async () => {
    const hooks: FsHooks = {};
    const rig = await start(newWorld(), { fs: hookedFs(hooks) });
    const { world } = rig;
    const first = await openOrder(rig, 1);
    const second = await openOrder(rig, 2);
    const observation = deferred();
    const atObservation = deferred();
    const authorizationWrite = deferred();
    const atAuthorizationWrite = deferred();
    const haltWrite = deferred();
    const atHaltWrite = deferred();
    let paused = false;
    rig.probes.beforeObserve = async (_transaction, nth) => {
      if (nth !== 2 || paused) return;
      paused = true;
      atObservation.resolve();
      await held(observation);
    };
    hooks.beforeWrite = async (data) => {
      if (data.includes('"handover_authorization"')) {
        atAuthorizationWrite.resolve();
        await held(authorizationWrite);
      }
      if (data.includes(`"${DEPLOYMENT_HALTED_EVENT}"`)) {
        atHaltWrite.resolve();
        await held(haltWrite);
      }
    };
    // 待ち合わせは、時間ではなく出来事で行う: 柵が立った時と、1 つ目の注文の鍵の直前の述語（署名の前の記録の guard）が評価された時。
    const atBarrier = deferred();
    const raise = rig.store.raiseHaltBarrier.bind(rig.store);
    vi.spyOn(rig.store, "raiseHaltBarrier").mockImplementation(() => {
      raise();
      atBarrier.resolve();
    });
    const atGuard = deferred();
    const guardAnswers: boolean[] = [];
    const guardFor = rig.store.signingGuardFor.bind(rig.store);
    vi.spyOn(rig.store, "signingGuardFor").mockImplementation((paymentId) =>
      guardFor(paymentId).map((guard) =>
        guard.name !== "authorization_recorded" || paymentId !== first.paymentId
          ? guard
          : {
              name: guard.name,
              holds: (statement) => {
                const answer = guard.holds(statement);
                guardAnswers.push(answer);
                atGuard.resolve();
                return answer;
              },
            },
      ),
    );
    // 2 つ目の注文: 証拠の確かめ直しの直前で待つ。
    const observer = rig.core.purchase({ ...orderInput(2), presented: credentialFor(second, 2) });
    await atObservation.promise;
    // 1 つ目の注文: 署名の前の記録の行の書き込みの途中で待つ（証拠の確かめは済んでいる）。
    const signer = rig.core.purchase({ ...orderInput(1), presented: credentialFor(first, 1) });
    await atAuthorizationWrite.promise;
    expect(rig.store.issuanceBlockersFor(first.paymentId)).toEqual([]);
    // 実装が替わり、2 つ目の注文がそれを見る。止める行の追記は、1 つ目の注文の書きかけの行の後ろに並ぶ。
    world.chain.mine({ implementation: OTHER_IMPLEMENTATION });
    // 止める行の追記が呼ばれた時（印を書いた後。列では、1 つ目の注文の書きかけの行の後ろに並ぶ）。
    const atHaltAppend = deferred();
    const append = rig.store.append.bind(rig.store);
    vi.spyOn(rig.store, "append").mockImplementation((paymentId, event, patch) => {
      if (event === DEPLOYMENT_HALTED_EVENT) atHaltAppend.resolve();
      return append(paymentId, event, patch);
    });
    observation.resolve();
    await held(atBarrier);
    expect(eventsOf(rig)).not.toContain("handover_authorization");
    await held(atHaltAppend);
    expect(markerOf(rig)).toMatchObject({ cause: "observed_row_pending" });
    expect(eventsOf(rig)).not.toContain("handover_authorization");
    // 1 つ目の注文の行が書き終わる。止める行は書き込みの途中で止めておく（追記は済んでいない）。
    authorizationWrite.resolve();
    await held(atHaltWrite);
    await held(atGuard);
    // 鍵の直前の述語は、止める行がまだ無いのに「発行しない」と答えた（柵）。鍵は呼ばれていない。
    expect(guardAnswers).toEqual([false]);
    expect(world.kit.calls()).toBe(0);
    expect(eventsOf(rig, first.paymentId).at(-1)).toBe("handover_authorization");
    expect(eventsOf(rig)).not.toContain(DEPLOYMENT_HALTED_EVENT);
    expect(rig.store.markedHalted).toBe(true);
    expect(rig.store.issuanceBlockersFor(first.paymentId)).toContain("assumption_broken");
    // 止める行が書ける。
    haltWrite.resolve();
    expect((await signer).kind).not.toBe("issued");
    expect((await observer).kind).not.toBe("issued");
    expect(eventsOf(rig)).toContain(DEPLOYMENT_HALTED_EVENT);
    expect(eventsOf(rig, first.paymentId)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_acknowledged", "source_settled", "handover_issuance_reserved", "handover_authorization", "unknown"]);
    expect(counted(rig)).toEqual({ verify: 2, settle: 2, reservations: 1, key: 0, refunds: 0 });
    expect(markerOf(rig)).toMatchObject({ cause: "observed_row_pending" });
    expectRuntimeEqualsReplay(rig);
  });

  test("柵が立っている間、発行の続きの列・鍵の直前の述語・行の門・受付が、同じ答えを返す", async () => {
    const rig = await start();
    // `source_settled` まで進んで止まった注文（発行の続きの列に入る）。
    rig.probes.stop = (point) => {
      if (point === "purchase_after_settle") throw new Crash(point);
    };
    const settled = await openOrder(rig, 1);
    await rig.core.purchase({ ...orderInput(1), presented: credentialFor(settled, 1) }).catch(() => undefined);
    delete rig.probes.stop;
    const waiting = await openOrder(rig, 2);
    const id = settled.paymentId;
    expect(rig.store.markedIssuanceQueue()).toEqual([{ paymentId: id, blockers: [] }]);
    rig.store.raiseHaltBarrier();
    expect(rig.store.markedHalted).toBe(true);
    expect(rig.store.issuanceBlockersFor(id)).toEqual(["assumption_broken"]);
    expect(rig.store.markedIssuanceQueue()).toEqual([{ paymentId: id, blockers: rig.store.issuanceBlockersFor(id) }]);
    expect(rig.store.settlementBlockersFor(id, "admission")).toContain("assumption_broken");
    const boundary = markedSigningBoundaryOf(rig.store, id);
    expect(await rig.store.reserveHandoverIssuance(id, rig.store.byPaymentId(id)!.handover!.orderDigest, boundary.identity()!)).not.toBe("reserved");
    expect(await rig.core.open(orderInput(3))).toEqual({ kind: "handover_unavailable", reason: "halted" });
    expect(await rig.core.purchase({ ...orderInput(2), presented: credentialFor(waiting, 2) })).toEqual({ kind: "handover_unavailable", reason: "halted" });
    expect(eventsOf(rig, waiting.paymentId)).toEqual([]);
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0, refunds: 0 });
    // 柵は行から作る状態ではない（再生には無い）。
    expect(IntentStore.replayMarked(rig.journal.records).markedHalted).toBe(false);
  });
});

describe("探索の取り分を守る（観測の段の読み取りに、全体の期限を渡さない）", () => {
  test("観測の段の観測と確かめ直しに渡す期限は、観測に使える時間の終わりまで", async () => {
    const rig = await start();
    const e = rig.config.inboundEvidence;
    const startedAt = rig.world.clock.ms;
    const { result } = await buy(rig, 1);
    expect(result.kind).toBe("issued");
    expect(rig.reads).toEqual([
      { kind: "observe", deadlineAt: startedAt + e.budgetMs - e.searchReserveMs },
      { kind: "observe", deadlineAt: startedAt + e.budgetMs - e.searchReserveMs },
    ]);
  });

  test("遅い観測が観測の段の終わりをまたいだら、その読み取りは使わず、探索の段（全体の期限）で確かめ直す", async () => {
    const rig = await start();
    const { world } = rig;
    const e = rig.config.inboundEvidence;
    const startedAt = world.clock.ms;
    rig.probes.beforeObserve = (_transaction, nth) => {
      // 1 回目の観測が、観測に使える時間を過ぎるまで返らない。
      if (nth === 1) world.clock.ms += e.budgetMs - e.searchReserveMs + 1;
    };
    const { created, result } = await buy(rig, 1);
    expect(result.kind).toBe("issued");
    expect(rig.reads[0]).toEqual({ kind: "observe", deadlineAt: startedAt + e.budgetMs - e.searchReserveMs });
    expect(rig.reads.slice(1).every((read) => read.deadlineAt === startedAt + e.budgetMs)).toBe(true);
    expect(rig.reads.length).toBeGreaterThanOrEqual(3);
    expect(eventsOf(rig, created.paymentId)).toEqual([...HAPPY]);
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 1, key: 1, refunds: 0 });
  });

  test("観測の段の中の探索が、段の終わりに切られて不完全で終わったら、結果にしない: 探索の段でやり直して進む", async () => {
    const rig = await start();
    const { world } = rig;
    const e = rig.config.inboundEvidence;
    let included = "";
    let unrelated = "";
    // facilitator が答えた hash は、chain に在るが、この支払いと関係の無い取引（最初の hash が c → 観測の段の中で探索する）。
    rig.facilitator.settleImpl = async (_offer, credential) => {
      const tx = paymentTx(authorizationOf(credential), "elsewhere");
      included = tx.hash;
      unrelated = fillerTx(tx.hash).hash;
      include(world, tx);
      return { outcome: "settled", txRef: unrelated, eventId: nonceOf(1) };
    };
    const startedAt = world.clock.ms;
    let slow = true;
    rig.probes.beforeSearch = () => {
      // 1 回目の探索が、観測に使える時間を過ぎるまで返らない。
      if (slow) world.clock.ms += e.budgetMs - e.searchReserveMs + 1;
      slow = false;
    };
    const { created, result } = await buy(rig, 1);
    expect(result.kind).toBe("issued");
    const searches = rig.reads.filter((read) => read.kind === "search");
    expect(searches).toEqual([
      { kind: "search", deadlineAt: startedAt + e.budgetMs - e.searchReserveMs },
      { kind: "search", deadlineAt: startedAt + e.budgetMs },
    ]);
    expect(rowOf(rig, created.paymentId, "source_settled")).toMatchObject({ txRef: included, evidence: { observed: [unrelated] } });
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 1, key: 1, refunds: 0 });
  });

  test("観測の段の中の探索が、時間に関係なく不完全なら、そのまま `unknown`（やり直さない）", async () => {
    const rig = await start();
    const { world } = rig;
    rig.facilitator.settleImpl = async (_offer, credential) => {
      const tx = paymentTx(authorizationOf(credential), "elsewhere");
      include(world, tx);
      return { outcome: "settled", txRef: fillerTx(tx.hash).hash, eventId: nonceOf(1) };
    };
    world.stub.override((call) => (call.method === "eth_getLogs" && (call.params as { fromBlock?: string }[])[0]?.fromBlock !== undefined ? { fail: true } : undefined));
    const { created } = await buy(rig, 1);
    expect(rowOf(rig, created.paymentId, "unknown")).toMatchObject({ outcome: "unknown", reason: "search_incomplete" });
    expect(rig.reads.filter((read) => read.kind === "search")).toHaveLength(1);
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0, refunds: 0 });
  });
});

describe("残りの枝: facilitator の応答の一時の例外、`source_settled` が拒まれた時の理由、決着した注文、束縛の前の署名者の入れ替え", () => {
  test("core に届いた明示の拒否（応答の表は adapter が P-T6 で照らし済み）は `source_failed {rejected}`（支払いが実は載っていても、発行には進まない）", async () => {
    const rig = await start();
    const { world } = rig;
    let atSettle = -1;
    rig.facilitator.settleImpl = async (_offer, credential) => {
      atSettle = world.stub.calls.length;
      // 拒否と答えたが、取引は載っている（表に合わない応答）。
      include(world, paymentTx(authorizationOf(credential), "rejected-but-included"));
      return { outcome: "rejected", reason: "anything the facilitator says" };
    };
    const { created } = await buy(rig, 1);
    const id = created.paymentId;
    expect(eventsOf(rig, id)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_failed"]);
    expect(rowOf(rig, id, "source_failed")).toMatchObject({ outcome: "rejected", reason: "source_rejected" });
    // 拒否の後は証拠を読まない（応答の表は adapter の側で照らす）。読むのは settle の直前の時刻の検査の anchor だけ。
    expect(world.stub.calls.length).toBe(atSettle);
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0, refunds: 0 });
  });

  test("adapter が成功の形に直した応答でも、発行は chain の証拠だけが決める（別の支払いの取引では進まない）", async () => {
    const rig = await start();
    const { world } = rig;
    // 成功の形だが、hash は別の authorization の取引（表に合わない応答を成功に直したのと同じ）。
    rig.facilitator.settleImpl = async (_offer, credential) => {
      const a = authorizationOf(credential);
      const other = paymentTx({ ...a, nonce: nonceOf(99) }, "someone-else");
      include(world, other);
      return { outcome: "settled", txRef: other.hash, eventId: nonceOf(1) };
    };
    const { created, result } = await buy(rig, 1);
    expect(result.kind).not.toBe("issued");
    expect(eventsOf(rig, created.paymentId)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_acknowledged", "unknown"]);
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0, refunds: 0 });
  });

  test.each([
    ["issuance_blocked", "handover_issuance_blocked"],
    ["evidence_inconsistent", "source_evidence_refused"],
  ] as const)("証拠は通ったが `source_settled` の行が拒まれた（%s。停止ではない）: `unknown {%s}`", async (violation, reason) => {
    const rig = await start();
    const append = rig.store.append.bind(rig.store);
    vi.spyOn(rig.store, "append").mockImplementation(async (paymentId, event, patch) => {
      if (event === "source_settled") throw new MarkedRowRefusedError(violation, event, rig.journal.records.length + 1);
      return append(paymentId, event, patch);
    });
    const { created } = await buy(rig, 1);
    const id = created.paymentId;
    expect(eventsOf(rig, id)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_acknowledged", "unknown"]);
    expect(rowOf(rig, id, "unknown")).toMatchObject({ outcome: "unknown", reason });
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0, refunds: 0 });
  });

  test("証拠は通ったが `source_settled` が書けたか分からない: 別の行を書かず、発行へ進まない", async () => {
    const rig = await start();
    const append = rig.store.append.bind(rig.store);
    vi.spyOn(rig.store, "append").mockImplementation(async (paymentId, event, patch) => {
      if (event === "source_settled") throw new Error("device failed");
      return append(paymentId, event, patch);
    });
    const { created } = await buy(rig, 1);
    expect(eventsOf(rig, created.paymentId)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_acknowledged"]);
    expect(rig.notes.some((line) => line.includes("source_settled could not be journaled"))).toBe(true);
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0, refunds: 0 });
  });

  test("決着の行のある注文は、取り込みの見直しをしない（chain を読まない）", async () => {
    const rig = await start();
    const { created, result } = await buy(rig, 1);
    expect(result.kind).toBe("issued");
    const id = created.paymentId;
    const alias = rig.store.markedOrderOf(id)!.alias!;
    const head = rig.world.chain.head();
    // 手で書いた決着の行（記録の reducer を通す）。
    await rig.store.append(id, SOURCE_RECONCILED_EVENT, { outcome: "finalized", inclusion: { ...alias }, finalizedAnchor: { number: head.number.toString(), hash: head.hash } });
    expect(rig.store.markedOrderOf(id)!.reconciled).toBe("finalized");
    const readsBefore = rig.reads.length;
    expect(await rig.core.recheckInclusion(id)).toBe("unavailable");
    expect(rig.reads.length).toBe(readsBefore);
    expect(eventsOf(rig, id)).toEqual([...HAPPY, SOURCE_RECONCILED_EVENT]);
  });

  test("`created` の後・束縛の前に署名者が替わった注文は、決済を始めない（`source_pending` を書かず、外へ送らない）", async () => {
    const rig = await start();
    rig.probes.stop = (point) => {
      if (point === "purchase_after_created") throw new Crash(point);
    };
    const created = await openOrder(rig, 1);
    const presented = credentialFor(created, 1);
    await rig.core.purchase({ ...orderInput(1), presented }).catch(() => undefined);
    expect(eventsOf(rig, created.paymentId)).toEqual(["created"]);
    const again = await restart(rig, { kit: createSigningKit() });
    const result = await again.core.purchase({ ...orderInput(1), presented });
    expect(result.kind).not.toBe("issued");
    expect(eventsOf(again, created.paymentId)).toEqual(["created", "source_credential_bound", "source_failed"]);
    expect(rowOf(again, created.paymentId, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "outbound_signer_changed" });
    expect(counted(again)).toEqual({ verify: 0, settle: 0, reservations: 0, key: 0, refunds: 0 });
  });
});

/** 読み手の「まだ」（読めない）。 */
const NOT_YET = { kind: "not_yet", reason: "receipt_absent" } as TransactionObservationResult;

/** `n` の注文を、受け付けの行（`source_acknowledged`）まで進めて、そこで落とす（証拠の確かめの結果の行は無い）。 */
async function interruptAtAcknowledged(rig: Rig, n: number): Promise<HandoverOrderCreated> {
  rig.probes.stop = (point) => {
    if (point === "purchase_after_acknowledged") throw new Crash(point);
  };
  const created = await openOrder(rig, n);
  await rig.core.purchase({ ...orderInput(n), presented: credentialFor(created, n) }).catch((error: unknown) => {
    if (!(error instanceof Crash)) throw error;
  });
  delete rig.probes.stop;
  expect(eventsOf(rig, created.paymentId).at(-1)).toBe("source_acknowledged");
  return created;
}

const refusedWith = (violation: string) => ({ name: MarkedRowRefusedError.name, violation });

describe("停止の印の書き込み: 一時ファイルの名前の衝突を「印が在る」と読まない。書けたと言う前に、印を読んで確かめる", () => {
  const eexist = (): never => {
    throw Object.assign(new Error("EEXIST: file already exists"), { code: "EEXIST" });
  };

  test("一時ファイルが毎回 `EEXIST` で作れない: 上限まで新しい名前で試し、印が無いまま「書けた」とは言わない", async () => {
    const hooks: FsHooks = {};
    const rig = await start(newWorld(), { fs: hookedFs(hooks) });
    const tried: string[] = [];
    hooks.beforeCreate = (file) => {
      if (!file.includes(".halted.")) return;
      tried.push(file);
      eexist();
    };
    await expect(rig.journal.writeHaltMarker("row_refused")).rejects.toThrow(/temporary file/);
    expect(markerOf(rig)).toBe("absent");
    // 試すたびに新しい名前（同じ名前を繰り返さない）。回数には上限がある。
    expect(tried).toHaveLength(3);
    expect(new Set(tried).size).toBe(3);
  });

  test("一時ファイルの名前が 1 度だけ衝突した: 新しい名前で作り直して、印を書く", async () => {
    const hooks: FsHooks = {};
    const rig = await start(newWorld(), { fs: hookedFs(hooks) });
    let collisions = 0;
    hooks.beforeCreate = (file) => {
      if (file.includes(".halted.") && collisions++ === 0) eexist();
    };
    await rig.journal.writeHaltMarker("row_refused");
    expect(markerOf(rig)).toMatchObject({ v: 1, deploymentId: rig.config.router.deploymentId, cause: "row_refused" });
    expect(readdirSync(path.dirname(markerPathOf(rig))).filter((name) => name.includes(".halted."))).toEqual([]);
  });

  test("崩れを見た道で一時ファイルが作れない: 行も残らなければ「このプロセスの間だけ」と言い、印を書いたとは言わない", async () => {
    const hooks: FsHooks = {
      beforeCreate: (file) => {
        if (file.includes(".halted.")) eexist();
      },
      beforeWrite: (data) => {
        if (data.includes(`"${DEPLOYMENT_HALTED_EVENT}"`)) throw new Error("journal device failed");
      },
    };
    const rig = await start(newWorld(), { fs: hookedFs(hooks) });
    rig.probes.beforeObserve = (_transaction, nth) => {
      if (nth === 2) rig.world.chain.mine({ implementation: OTHER_IMPLEMENTATION });
    };
    await buy(rig, 1).catch(() => undefined);
    expect(markerOf(rig)).toBe("absent");
    expect(rig.notes.some((line) => line.includes("a halt marker was written"))).toBe(false);
    expect(rig.notes.some((line) => line.includes("halt marker could not be written") && line.includes("this process only"))).toBe(true);
    expect(rig.store.markedHalted).toBe(true);
  });

  test("印の名前への link が `EEXIST`: 在るものがこの配備の正準の印でなければ、書けたとは言わない（上書きもしない）", async () => {
    const hooks: FsHooks = {};
    const rig = await start(newWorld(), { fs: hookedFs(hooks) });
    // link の直前に、印の名前に別のものが置かれる。
    hooks.beforeLink = (to) => {
      if (to.endsWith(".halted")) writeFileSync(to, "not a marker");
    };
    await expect(rig.journal.writeHaltMarker("row_refused")).rejects.toThrow(/could not be verified/);
    expect(readFileSync(markerPathOf(rig), "utf8")).toBe("not a marker");
    // 一時ファイルは残さない。
    expect(readdirSync(path.dirname(markerPathOf(rig))).filter((name) => name.includes(".halted."))).toEqual([]);
    // link が別の理由で失敗した時は、そのまま失敗（印は無い）。
    rmSync(markerPathOf(rig));
    hooks.beforeLink = (to) => {
      if (to.endsWith(".halted")) throw Object.assign(new Error("EIO"), { code: "EIO" });
    };
    await expect(rig.journal.writeHaltMarker("row_refused")).rejects.toMatchObject({ code: "EIO" });
    expect(markerOf(rig)).toBe("absent");
  });
});

/**
 * 確かめ直しの操作の追記の口（store が `runObservationRecovery` で渡す `write`）に割り込む: 本物の `write` の代わりに `around` が呼ばれる
 * （確かめ直しの行は `store.append` を通らない: 札を持つ口だけが行の門を通る）。
 */
function interceptRecoveryWrites(rig: Rig, around: (paymentId: string, event: string, patch: Readonly<Record<string, unknown>>, write: () => Promise<void>) => Promise<void>): void {
  const original = rig.store.runObservationRecovery.bind(rig.store);
  vi.spyOn(rig.store, "runObservationRecovery").mockImplementation((paymentId, run) => original(paymentId, (kind, write) => run(kind, (event, patch) => around(paymentId, event, patch, () => write(event, patch)))));
}

/** 「崩れを見た」から「停止の印が durable」までの間の、プロセスが落ちる点。 */
type FaultPoint = "barrier_raised" | "marker_temp_create" | "marker_temp_write" | "marker_link";
const FAULT_POINTS = ["barrier_raised", "marker_temp_create", "marker_temp_write", "marker_link"] as const;

/** 次に前提の崩れを見た時、`point` でプロセスが落ちるようにする（そこから先は何も durable にならない）。 */
function dieAfterBreakSeen(rig: Rig, hooks: FsHooks, point: FaultPoint): void {
  const dieAt = (hit: boolean): void => {
    if (!hit) return;
    killFs(hooks);
    throw new Error("the process is gone");
  };
  if (point === "barrier_raised") {
    const raise = rig.store.raiseHaltBarrier.bind(rig.store);
    vi.spyOn(rig.store, "raiseHaltBarrier").mockImplementation(() => {
      raise();
      killFs(hooks);
    });
  }
  if (point === "marker_temp_create") hooks.beforeCreate = (file) => dieAt(file.includes(".halted."));
  if (point === "marker_temp_write") hooks.beforeWrite = (data) => dieAt(data.includes('"cause":"observed_row_pending"'));
  if (point === "marker_link") hooks.beforeLink = (to) => dieAt(to.endsWith(".halted"));
}

describe("回復の柵: 証拠の確かめの途中で落ちた注文が残る間は、配備の全体を止める（行から導く。余分な書き込みは無い）", () => {

  /**
   * 前のプロセス: 注文 1 は `source_settled` まで進んで止まっている。注文 3 は未払い。注文 2 の確かめ直しが前提の崩れを見た後、`point` でプロセスが
   * 落ちる（そこから先は何も durable にならない）。その後、実装は元に戻る（起動時の検査は通る）。
   */
  async function crashAfterBreakSeen(point: FaultPoint): Promise<{ rig: Rig; settled: HandoverOrderCreated; unpaid: HandoverOrderCreated; broken: HandoverOrderCreated }> {
    const hooks: FsHooks = {};
    const rig = await start(newWorld(), { fs: hookedFs(hooks) });
    rig.probes.stop = (at) => {
      if (at === "purchase_after_settle") throw new Crash(at);
    };
    const settled = await openOrder(rig, 1);
    await rig.core.purchase({ ...orderInput(1), presented: credentialFor(settled, 1) }).catch(() => undefined);
    delete rig.probes.stop;
    expect(eventsOf(rig, settled.paymentId).at(-1)).toBe("source_settled");
    const unpaid = await openOrder(rig, 3);
    const broken = await openOrder(rig, 2);
    let seen = false;
    rig.probes.beforeObserve = (_transaction, nth) => {
      if (nth === 2 && !seen) {
        seen = true;
        rig.world.chain.mine({ implementation: OTHER_IMPLEMENTATION });
      }
    };
    dieAfterBreakSeen(rig, hooks, point);
    await rig.core.purchase({ ...orderInput(2), presented: credentialFor(broken, 2) }).catch(() => undefined);
    // 落ちたプロセスの中では止まっていた（柵）。durable な跡は、注文 2 の `source_acknowledged` だけ: 印も、止める行も、`unknown` も無い。
    expect(rig.store.markedHalted).toBe(true);
    expect(markerOf(rig)).toBe("absent");
    expect(eventsOf(rig)).not.toContain(DEPLOYMENT_HALTED_EVENT);
    expect(eventsOf(rig, broken.paymentId).at(-1)).toBe("source_acknowledged");
    rig.world.chain.mine({ implementation: rig.config.inboundEvidence.expectedImplementation });
    return { rig, settled, unpaid, broken };
  }

  test.each(["barrier_raised", "marker_temp_create", "marker_temp_write", "marker_link"] as const)(
    "崩れを見た後・印が durable になる前に落ちた（%s）: 再起動の後は回復の柵が立ち、どの注文にも鍵は呼ばれない",
    async (point) => {
      const { rig, settled, unpaid, broken } = await crashAfterBreakSeen(point);
      const rowsOfBroken = eventsOf(rig, broken.paymentId);
      const again = await restart(rig, { recover: false });
      // 記録した停止ではない（印も行も無い）。回復の柵は、行だけから立つ。再起動の照合は、確かめの途中の注文に行を書かない。
      // 柵のもとは、購入の確かめの途中だった注文 2 と、取り込みの見直しの対象の注文 1（`source_settled` があり、決着が無い）。
      expect(again.store.markedHalted).toBe(false);
      expect(again.store.recoveryPending).toBe(true);
      expect(again.store.openObservations).toEqual([settled.paymentId, broken.paymentId]);
      expect(eventsOf(again, broken.paymentId)).toEqual(rowsOfBroken);
      expect(again.store.statusOf(broken.paymentId)).toBe("source_acknowledged");
      expectRuntimeEqualsReplay(again);
      // 述語の入力（鍵の直前・発行の続きの列・決済の述語）: どの注文も、別の理由（`recovery_pending`）で止まる。
      // （未払いの注文は、まだ journal に行が無い: 述語の入力が無い。下の受付と行の門が止める。）
      expect(again.store.issuanceBlockersFor(unpaid.paymentId)).toBeUndefined();
      for (const id of [settled.paymentId, broken.paymentId]) {
        expect(again.store.issuanceBlockersFor(id)).toContain("recovery_pending");
        expect(again.store.issuanceBlockersFor(id)).not.toContain("assumption_broken");
        expect(again.store.settlementBlockersFor(id, "admission")).toContain("recovery_pending");
        expect(again.store.settlementBlockersFor(id, "continuation")).toContain("recovery_pending");
      }
      for (const work of again.store.markedIssuanceQueue() ?? []) expect(work.blockers).toContain("recovery_pending");
      // 行の門: 決済の 3 行と発行の 3 行は、どの注文にも書けない（1 バイトも書かない）。確かめ直している注文の `source_settled` だけは門を通る
      // （ここでは中身が無いので、記録の reducer が別の理由で拒む）。
      const before = bytesOf(again.config);
      for (const event of ["source_credential_bound", "source_pending", "handover_budget_reserved"]) {
        await expect(again.store.append(unpaid.paymentId, event, {})).rejects.toMatchObject(refusedWith("settlement_blocked"));
      }
      for (const event of ["source_settled", "handover_issuance_reserved", "handover_authorization"]) {
        await expect(again.store.append(settled.paymentId, event, {})).rejects.toMatchObject(refusedWith("issuance_blocked"));
      }
      await expect(again.store.append(broken.paymentId, "handover_issuance_reserved", {})).rejects.toMatchObject(refusedWith("issuance_blocked"));
      // 確かめ直している注文の `source_settled` も、確かめ直しの操作の外からは書けない（門を通るのは、操作が持っている間だけ）。
      await expect(again.store.append(broken.paymentId, "source_settled", {})).rejects.toMatchObject(refusedWith("issuance_blocked"));
      // 持ち主: 柵のもとの注文の、状態を変える行・見届けの行は、確かめ直しの操作の外からは書けない（確かめずに柵を下ろさせない）。
      for (const id of [settled.paymentId, broken.paymentId]) {
        for (const event of ["unknown", "paid_undelivered", "source_failed", "handover_closed", "source_displaced", "source_realiased", "source_reconciled"]) {
          await expect(again.store.append(id, event, {}), `${event}`).rejects.toMatchObject(refusedWith("recovery_owned"));
        }
      }
      expect(again.store.openObservations).toEqual([settled.paymentId, broken.paymentId]);
      // 受付: 新しい注文も、未払いの注文への支払いも、何も書かず・外へ送らずに断る（記録した停止とは別の理由）。
      expect(await again.core.open(orderInput(9))).toEqual({ kind: "handover_unavailable", reason: "recovery_pending" });
      expect(await again.core.purchase({ ...orderInput(3), presented: credentialFor(unpaid, 3) })).toEqual({ kind: "handover_unavailable", reason: "recovery_pending" });
      expect(eventsOf(again, unpaid.paymentId)).toEqual([]);
      expect(bytesOf(again.config)).toEqual(before);
      expect(counted(again)).toMatchObject({ verify: 0, settle: 0, key: 0 });
      // もう一度起動しても同じ（行を足さない）。
      const third = await restart(again, { recover: false });
      expect(bytesOf(third.config)).toEqual(before);
      expect(third.store.openObservations).toEqual([settled.paymentId, broken.paymentId]);
    },
  );

  test("確かめ直しが前提の崩れを見た: 柵 → 印 → 止める行 → その注文の `unknown`。次の起動は印で拒まれる", async () => {
    const rig = await start();
    const broken = await interruptAtAcknowledged(rig, 1);
    const again = await restart(rig, { recover: false });
    expect(again.store.recoveryPending).toBe(true);
    again.world.chain.mine({ implementation: OTHER_IMPLEMENTATION });
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: true });
    expect(eventsOf(again).slice(-2)).toEqual([DEPLOYMENT_HALTED_EVENT, "unknown"]);
    expect(rowOf(again, DEPLOYMENT_ROW_ID, DEPLOYMENT_HALTED_EVENT)).toMatchObject({ reason: "source_evidence_assumption", paymentId: broken.paymentId, observedImplementation: OTHER_IMPLEMENTATION });
    expect(rowOf(again, broken.paymentId, "unknown")).toMatchObject({ outcome: "unknown", reason: "source_evidence_assumption" });
    expect(markerOf(again)).toMatchObject({ cause: "observed_row_pending" });
    // 回復の柵は下りた（確かめは済んだ）が、記録した停止の中。
    expect(again.store.recoveryPending).toBe(false);
    expect(await again.core.open(orderInput(9))).toEqual({ kind: "handover_unavailable", reason: "halted" });
    expect(again.world.kit.calls()).toBe(0);
    expectRuntimeEqualsReplay(again);
    again.world.chain.mine({ implementation: again.config.inboundEvidence.expectedImplementation });
    await again.close();
    await expect(openJournal(again.config)).rejects.toMatchObject({ reason: "halt_marker_present" });
  });

  test("確かめ直しが支払いを確かめた: `source_settled` と `paid_undelivered` を書き、柵が下りる。落ちた試みの発行はやり直さない", async () => {
    const rig = await start();
    const interrupted = await interruptAtAcknowledged(rig, 1);
    const id = interrupted.paymentId;
    const again = await restart(rig, { recover: false });
    expect(await again.core.open(orderInput(9))).toEqual({ kind: "handover_unavailable", reason: "recovery_pending" });
    // 各行の書き込みの直前でも、動いている状態は行の再生と同じ。
    let writes = 0;
    interceptRecoveryWrites(again, async (_paymentId, _event, _patch, write) => {
      writes += 1;
      expectRuntimeEqualsReplay(again);
      await write();
    });
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(writes).toBe(2);
    expect(eventsOf(again, id)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_acknowledged", "source_settled", "paid_undelivered"]);
    expect(rowOf(again, id, "source_settled")).toMatchObject({ rv: 3, txRef: rowOf(again, id, "source_acknowledged")!["ackTxRef"] });
    expect(rowOf(again, id, "paid_undelivered")).toEqual({ outcome: "not_sent", reason: "source_confirmed_after_restart" });
    expect(again.store.statusOf(id)).toBe("paid_undelivered");
    expect(markerOf(again)).toBe("absent");
    expect(counted(again)).toMatchObject({ verify: 0, settle: 0, reservations: 0, key: 0 });
    expectRuntimeEqualsReplay(again);
    // もう一度呼んでも何もしない。柵は下りていて、新しい注文は最後まで進む。
    const rows = eventsOf(again).length;
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(eventsOf(again)).toHaveLength(rows);
    const { result, created: second } = await buy(again, 2);
    expect(result.kind).toBe("issued");
    expect(again.world.kit.calls()).toBe(1);
    // 再起動の後: 購入の確かめは済んでいる（行に残っている）。残るのは、決着の無い 2 つの注文の取り込みの見直しだけで、起動の確かめ直しが
    // 行を足さずに済ませて、柵が下りる。
    const bytes = bytesOf(again.config);
    const third = await restart(again);
    expect(third.loadedOpen).toEqual([id, second.paymentId]);
    expect([...third.rechecked]).toEqual(third.loadedOpen);
    expect(third.store.recoveryPending).toBe(false);
    expect(bytesOf(third.config)).toEqual(bytes);
  });

  test("確かめ直しが同時に 2 つ呼ばれても、注文ごとに 1 度だけ確かめて書く（注文の鍵の中で、済んだ注文をやり直さない）", async () => {
    const rig = await start();
    const interrupted = await interruptAtAcknowledged(rig, 1);
    const again = await restart(rig, { recover: false });
    const results = await Promise.all([again.core.recoverObservations(), again.core.recoverObservations()]);
    expect(results.at(-1)).toEqual({ open: 0, halted: false });
    expect(eventsOf(again, interrupted.paymentId).slice(-3)).toEqual(["source_acknowledged", "source_settled", "paid_undelivered"]);
    // 観測と、書く直前の確かめ直しの 2 回だけ（2 つ目の呼び出しは読みに行かない）。書けなかった行も無い。
    expect(again.reads.filter((read) => read.kind === "observe")).toHaveLength(2);
    expect(again.notes.filter((line) => line.includes("observation recovery"))).toEqual([]);
  });

  test.each(["探索の候補がまだ決まらない", "探索が不完全", "確かめ直しが読めないまま時間が尽きた", "読み手が投げた"] as const)("確かめ直しが走り切らない（%s）: 何も書かず、柵は残る。読めるようになった次の確かめ直しで下りる", async (name) => {
    const rig = await start();
    const interrupted = await interruptAtAcknowledged(rig, 1);
    const again = await restart(rig, { recover: false });
    const before = bytesOf(again.config);
    // 観測は全て「まだ」。探索は、候補を見つける（候補の観測も「まだ」）か、範囲の log が読めずに不完全で終わる。
    again.probes.observeInstead = () => NOT_YET;
    let failing = true;
    const restoreReads = (): void => void (failing = false);
    if (name === "探索が不完全") again.world.stub.override((call) => (failing && call.method === "eth_getLogs" && (call.params as { fromBlock?: string }[])[0]?.fromBlock !== undefined ? { fail: true } : undefined));
    // 1 回目の観測は読める。書く直前の確かめ直し（偶数回目）だけが読めないまま、時間が尽きる（購入の時の `recheck_pending` と同じ形）。
    if (name === "確かめ直しが読めないまま時間が尽きた") {
      let unreadable = false;
      again.world.stub.override(() => (failing && unreadable ? { fail: true } : undefined));
      delete again.probes.observeInstead;
      again.probes.beforeObserve = (_transaction, nth) => {
        unreadable = nth % 2 === 0;
      };
    }
    if (name === "読み手が投げた") {
      again.probes.observeInstead = () => {
        throw new Error("reader wiring is broken");
      };
    }
    const startedAt = again.world.clock.ms;
    expect(await again.core.recoverObservations()).toEqual({ open: 1, halted: false });
    // 購入の時と同じ時間の決まり（budgetMs まで待って確かめ直す）。読み手が投げた時は、待たずに終わる。
    if (name !== "読み手が投げた") expect(again.world.clock.ms - startedAt).toBeGreaterThanOrEqual(again.config.inboundEvidence.budgetMs - again.config.inboundEvidence.searchReserveMs);
    expect(again.world.clock.ms - startedAt).toBeLessThanOrEqual(again.config.inboundEvidence.budgetMs + again.config.inboundEvidence.pollMs);
    expect(bytesOf(again.config)).toEqual(before);
    expect(again.store.openObservations).toEqual([interrupted.paymentId]);
    expect(await again.core.open(orderInput(9))).toEqual({ kind: "handover_unavailable", reason: "recovery_pending" });
    expectRuntimeEqualsReplay(again);
    delete again.probes.observeInstead;
    restoreReads();
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(eventsOf(again, interrupted.paymentId).slice(-2)).toEqual(["source_settled", "paid_undelivered"]);
  });

  test("確かめ直しが「支払いは無い」と確かめた（完全な探索で候補が 0）: 購入の時と同じ `unknown` を書き、柵が下りる", async () => {
    const rig = await start();
    const interrupted = await interruptAtAcknowledged(rig, 1);
    const id = interrupted.paymentId;
    const again = await restart(rig, { recover: false });
    reorgFromTx(again.world, rowOf(again, id, "source_acknowledged")!["ackTxRef"] as string, () => []);
    again.world.chain.mineMany(25);
    settleTags(again.world.chain);
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(eventsOf(again, id).at(-1)).toBe("unknown");
    expect(rowOf(again, id, "unknown")).toEqual({ outcome: "unknown", reason: "search_not_found" });
    expect(again.store.recoveryPending).toBe(false);
    expectRuntimeEqualsReplay(again);
  });

  test("確かめの済んでいない注文が 2 つ: 片方が済んでも、もう片方が残る間は柵が残る（済んだ注文も発行へ進めない）", async () => {
    const rig = await start();
    const one = await interruptAtAcknowledged(rig, 1);
    const two = await interruptAtAcknowledged(rig, 2);
    const again = await restart(rig, { recover: false });
    expect(again.store.openObservations).toEqual([one.paymentId, two.paymentId]);
    const txOfTwo = rowOf(again, two.paymentId, "source_acknowledged")!["ackTxRef"] as string;
    again.probes.observeInstead = (transaction) => (transaction === txOfTwo ? NOT_YET : undefined);
    // 1 つ目の注文が `source_settled` になった直後（`paid_undelivered` の前）: 柵は 2 つ目の注文で残っていて、1 つ目の予約は書けない。
    const append = again.store.append.bind(again.store);
    let checked = false;
    interceptRecoveryWrites(again, async (paymentId, event, _patch, write) => {
      if (paymentId === one.paymentId && event === "paid_undelivered") {
        checked = true;
        expect(again.store.statusOf(one.paymentId)).toBe("source_settled");
        expect(again.store.openObservations).toEqual([two.paymentId]);
        expect(again.store.issuanceBlockersFor(one.paymentId)).toEqual(["recovery_pending"]);
        expect(again.store.markedIssuanceQueue()).toEqual([{ paymentId: one.paymentId, blockers: ["recovery_pending"] }]);
        const identity = markedSigningBoundaryOf(again.store, one.paymentId).identity()!;
        await expect(append(one.paymentId, "handover_issuance_reserved", { key: identity })).rejects.toMatchObject(refusedWith("issuance_blocked"));
        expect(await again.store.reserveHandoverIssuance(one.paymentId, again.store.byPaymentId(one.paymentId)!.handover!.orderDigest, identity)).not.toBe("reserved");
      }
      await write();
    });
    expect(await again.core.recoverObservations()).toEqual({ open: 1, halted: false });
    expect(checked).toBe(true);
    expect(eventsOf(again, one.paymentId).slice(-2)).toEqual(["source_settled", "paid_undelivered"]);
    expect(eventsOf(again, two.paymentId).at(-1)).toBe("source_acknowledged");
    expect(await again.core.open(orderInput(9))).toEqual({ kind: "handover_unavailable", reason: "recovery_pending" });
    expect(again.world.kit.calls()).toBe(0);
    expectRuntimeEqualsReplay(again);
    delete again.probes.observeInstead;
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect((await again.core.open(orderInput(9))).kind).toBe("created");
  });

  test("落ちていない、ふつうの時間切れ（動いている間に `unknown` を書いた）は、柵を立てない（今も、再起動の後も）", async () => {
    const rig = await start();
    rig.probes.observeInstead = () => NOT_YET;
    const { created } = await buy(rig, 1);
    delete rig.probes.observeInstead;
    expect(eventsOf(rig, created.paymentId).slice(-2)).toEqual(["source_acknowledged", "unknown"]);
    expect(rig.store.recoveryPending).toBe(false);
    expect((await rig.core.open(orderInput(2))).kind).toBe("created");
    const again = await restart(rig);
    // P-T5c のレビュー: 束縛の行があり決着の無い注文は、柵のもと (c) に入る。起動の確かめ直しが 1 度観測し終えれば、柵は下りる。
    expect(again.loadedOpen).toEqual([created.paymentId]);
    expect(again.store.recoveryPending).toBe(false);
    expect((await buy(again, 3)).result.kind).toBe("issued");
  });

  test("このプロセスの中で確かめが走っている注文（`source_acknowledged` を自分で書いた）は、柵にならない。そこから起動し直すと柵になる", async () => {
    const rig = await start();
    const interrupted = await interruptAtAcknowledged(rig, 1);
    expect(rig.store.recoveryPending).toBe(false);
    expect(rig.store.openObservations).toEqual([]);
    expect(rig.store.recoveryCandidates).toEqual([interrupted.paymentId]);
    expectRuntimeEqualsReplay(rig);
    // 別の注文は、今までどおり最後まで進む。
    const issued = await buy(rig, 2);
    expect(issued.result.kind).toBe("issued");
    // 起動し直すと: 確かめの途中の注文と、発行済みで決着の無い注文（取り込みの見直しの対象）が、柵のもとになる。
    const again = await restart(rig, { recover: false });
    expect(again.store.openObservations).toEqual([interrupted.paymentId, issued.created.paymentId]);
  });

  test("行の列のどの長さでも、行だけから決まる「確かめの結果の行が無い注文」は、行から数えた模型と同じ（起動は、読み込んだ長さのその組を柵のもとにする）", async () => {
    const rig = await start();
    await buy(rig, 1);
    await interruptAtAcknowledged(rig, 2);
    rig.probes.observeInstead = () => NOT_YET;
    await buy(rig, 3);
    delete rig.probes.observeInstead;
    const again = await restart(rig);
    await again.core.recoverObservations();
    await interruptAtAcknowledged(again, 4);
    const third = await restart(again);
    await third.core.recoverObservations();
    const records = third.journal.records;
    // 行だけを見た模型（reducer と store を通さない）と、どの長さでも同じ。
    let sawOpen = 0;
    for (let length = 0; length <= records.length; length += 1) {
      const open = candidatesModelOf(records.slice(0, length));
      expect(IntentStore.replayMarked(records.slice(0, length)).recoveryCandidates, `length ${length}`).toEqual(open);
      if (open.length > 0) sawOpen += 1;
    }
    expect(sawOpen).toBeGreaterThan(0);
    expect(third.store.recoveryPending).toBe(false);
    expectRuntimeEqualsReplay(third);
  });
});

describe("回復の柵（取り込みの見直し）: 決済が済んで決着の無い注文は、起動のたびに、見直しが済むまで配備の全体を止める", () => {
  const RECOVERY_PENDING = { kind: "handover_unavailable", reason: "recovery_pending" };

  test.each(FAULT_POINTS)("取り込みの見直しが崩れを見た後・印が durable になる前に落ちた（%s）: 再起動の後は回復の柵が立ち、ほかのどの注文にも鍵は呼ばれない", async (point) => {
    const hooks: FsHooks = {};
    const rig = await start(newWorld(), { fs: hookedFs(hooks) });
    const { created: issued, result } = await buy(rig, 1);
    expect(result.kind).toBe("issued");
    const unpaid = await openOrder(rig, 2);
    rig.world.chain.mine({ implementation: OTHER_IMPLEMENTATION });
    dieAfterBreakSeen(rig, hooks, point);
    expect(await rig.core.recheckInclusion(issued.paymentId)).toBe("halted");
    // 落ちたプロセスの中では止まっていた（柵）。durable な跡は無い: 印も、止める行も、見直した注文の行も足されていない。
    expect(rig.store.markedHalted).toBe(true);
    expect(markerOf(rig)).toBe("absent");
    expect(eventsOf(rig)).not.toContain(DEPLOYMENT_HALTED_EVENT);
    expect(eventsOf(rig, issued.paymentId)).toEqual(HAPPY);
    rig.world.chain.mine({ implementation: rig.config.inboundEvidence.expectedImplementation });
    const again = await restart(rig, { recover: false });
    const keyBefore = again.world.kit.calls();
    // 記録した停止ではない。柵は行だけから立つ（見直しの対象だった注文 = 決済が済んで決着の無い注文）。
    expect(again.store.markedHalted).toBe(false);
    expect(again.loadedOpen).toEqual([issued.paymentId]);
    expect(again.store.recoveryPending).toBe(true);
    expect(again.store.issuanceBlockersFor(issued.paymentId)).toContain("recovery_pending");
    expectRuntimeEqualsReplay(again);
    const before = bytesOf(again.config);
    expect(await again.core.open(orderInput(9))).toEqual(RECOVERY_PENDING);
    expect(await again.core.purchase({ ...orderInput(2), presented: credentialFor(unpaid, 2) })).toEqual(RECOVERY_PENDING);
    expect(eventsOf(again, unpaid.paymentId)).toEqual([]);
    expect(bytesOf(again.config)).toEqual(before);
    expect(counted(again)).toMatchObject({ verify: 0, settle: 0 });
    expect(again.world.kit.calls()).toBe(keyBefore);
    // 確かめ直し（実装は元に戻っている）: 取り込みは変わらない → 行を足さずに済み、柵が下りる。その注文は発行済みなので、2 回目の署名は無い。
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(bytesOf(again.config)).toEqual(before);
    expect(again.world.kit.calls()).toBe(keyBefore);
    expect((await again.core.open(orderInput(9))).kind).toBe("created");
    expectRuntimeEqualsReplay(again);
  });

  test("見直しの結果「変わらない」: 行を足さずに済む（このプロセスの記憶）。次の起動でも、もう一度見直す", async () => {
    const rig = await start();
    const { created } = await buy(rig, 1);
    const again = await restart(rig, { recover: false });
    const before = bytesOf(again.config);
    expect(again.loadedOpen).toEqual([created.paymentId]);
    expect(again.reads).toEqual([]);
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(again.reads.length).toBeGreaterThan(0);
    expect([...again.rechecked]).toEqual([created.paymentId]);
    expect(bytesOf(again.config)).toEqual(before);
    // もう一度呼んでも読みに行かない。
    const reads = again.reads.length;
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(again.reads.length).toBe(reads);
    // 次の起動（構成と同じ: 受付の前に確かめ直しを 1 度）: また柵のもとに入り、見直して下りる。
    const third = await restart(again);
    expect(third.loadedOpen).toEqual([created.paymentId]);
    expect(third.reads.length).toBeGreaterThan(0);
    expect(third.store.recoveryPending).toBe(false);
    expect(bytesOf(third.config)).toEqual(before);
    expect((await buy(third, 2)).result.kind).toBe("issued");
  });

  test("見直しの結果「付け替えた」: 確かめ直しが外れと付け替えの行を書いて済む。発行済みの注文に 2 回目の署名は無い", async () => {
    const rig = await start();
    const { created } = await buy(rig, 1);
    const id = created.paymentId;
    const moved = reinclude(rig, id, "second-inclusion");
    const again = await restart(rig, { recover: false });
    const keyBefore = again.world.kit.calls();
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(eventsOf(again, id)).toEqual([...HAPPY, "source_displaced", "source_realiased"]);
    expect(again.store.markedOrderOf(id)!.alias!.txRef).toBe(moved);
    expect(again.world.kit.calls()).toBe(keyBefore);
    expectRuntimeEqualsReplay(again);
  });

  test("見直しの結果「外れた」（付け替えの確かめが読めない）: 外れの行を書いて済む。外れたままで起動した次のプロセスは、確かめが走り切るまで柵を残す", async () => {
    const rig = await start();
    const { created } = await buy(rig, 1);
    const id = created.paymentId;
    const moved = reinclude(rig, id, "second-inclusion");
    let failing = false;
    rig.world.stub.override(() => (failing ? { fail: true } : undefined));
    const again = await restart(rig, { recover: false });
    interceptRecoveryWrites(again, async (_paymentId, event, _patch, write) => {
      await write();
      if (event === "source_displaced") failing = true;
    });
    // 1 回目の確かめは走り切った（崩れは見ていない）。外れを記録して、この注文は済み。
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(eventsOf(again, id).at(-1)).toBe("source_displaced");
    expect(again.store.issuanceBlockersFor(id)).toContain("displaced");
    expectRuntimeEqualsReplay(again);
    // 次のプロセス: 外れたままの注文。確かめが 1 度も走り切らない間は、何も書かず、柵が残る。
    const third = await restart(again, { recover: false });
    const before = bytesOf(third.config);
    expect(await third.core.recoverObservations()).toEqual({ open: 1, halted: false });
    expect(bytesOf(third.config)).toEqual(before);
    expect(await third.core.open(orderInput(9))).toEqual(RECOVERY_PENDING);
    expectRuntimeEqualsReplay(third);
    failing = false;
    expect(await third.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(eventsOf(third, id).at(-1)).toBe("source_realiased");
    expect(third.store.markedOrderOf(id)!.alias!.txRef).toBe(moved);
  });

  test("見直しが外れを見たが、外れの行を書けなかった: 済みにしない（柵は残る）。書けるようになった次の確かめ直しが進める", async () => {
    const rig = await start();
    const id = (await buy(rig, 1)).created.paymentId;
    reinclude(rig, id, "second-inclusion");
    const again = await restart(rig, { recover: false });
    let refusing = true;
    interceptRecoveryWrites(again, async (_paymentId, event, _patch, write) => {
      if (refusing && event === "source_displaced") throw new Error("the row could not be journaled");
      await write();
    });
    expect(await again.core.recoverObservations()).toEqual({ open: 1, halted: false });
    expect(eventsOf(again, id)).toEqual(HAPPY);
    expect(await again.core.open(orderInput(9))).toEqual(RECOVERY_PENDING);
    refusing = false;
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(eventsOf(again, id).at(-1)).toBe("source_realiased");
  });

  test("付け替えの行を書けなかった: 今外れた注文でも、外れたままで起動した注文でも、済みにしない（柵は残る）。確かめは走り切っていても、行が書けるまで", async () => {
    const rig = await start();
    const id = (await buy(rig, 1)).created.paymentId;
    const moved = reinclude(rig, id, "second-inclusion");
    const refuseRealias = (target: Rig): { stop(): void } => {
      let refusing = true;
      interceptRecoveryWrites(target, async (_paymentId, event, _patch, write) => {
        if (refusing && event === "source_realiased") throw new Error("the row could not be journaled");
        await write();
      });
      return { stop: () => void (refusing = false) };
    };
    // 今外れた注文: 外れの行は書けたが、付け替えの行が書けない。
    const again = await restart(rig, { recover: false });
    refuseRealias(again);
    expect(await again.core.recoverObservations()).toEqual({ open: 1, halted: false });
    expect(eventsOf(again, id)).toEqual([...HAPPY, "source_displaced"]);
    expect(again.store.openObservations).toEqual([id]);
    expect(await again.core.open(orderInput(9))).toEqual(RECOVERY_PENDING);
    expect(again.notes.some((line) => line.includes("inclusion recheck could not journal a row"))).toBe(true);
    expectRuntimeEqualsReplay(again);
    // 外れたままで起動した注文: 確かめは走り切るが、付け替えの行が書けない。
    const third = await restart(again, { recover: false });
    const refusal = refuseRealias(third);
    const before = bytesOf(third.config);
    expect(await third.core.recoverObservations()).toEqual({ open: 1, halted: false });
    expect(third.reads.length).toBeGreaterThan(0);
    expect(bytesOf(third.config)).toEqual(before);
    expect(third.store.openObservations).toEqual([id]);
    expect(await third.core.open(orderInput(9))).toEqual(RECOVERY_PENDING);
    refusal.stop();
    expect(await third.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(eventsOf(third, id).at(-1)).toBe("source_realiased");
    expect(third.store.markedOrderOf(id)!.alias!.txRef).toBe(moved);
  });

  test("運用者の操作（resolveWithTransaction）でも、見直しの外れの行が書けなければそこで止める（決着を書かず、柵は残る。答えは journal_failed）", async () => {
    const rig = await start();
    const id = (await buy(rig, 1)).created.paymentId;
    const moved = reinclude(rig, id, "operator-second-inclusion");
    const again = await restart(rig, { recover: false });
    // 最初の外れの行だけを拒む（2 度目からは通す: 止めなければ、続く決着が外れと確定を書いて柵を下ろしてしまう）。
    let refusals = 0;
    interceptRecoveryWrites(again, async (_paymentId, event, _patch, write) => {
      if (event === "source_displaced" && refusals === 0) {
        refusals += 1;
        throw new Error("the row could not be journaled");
      }
      await write();
    });
    expect(await again.core.resolveWithTransaction(id, moved)).toEqual({ ok: false, code: "journal_failed" });
    expect(refusals).toBe(1);
    expect(eventsOf(again, id)).toEqual([...HAPPY]);
    expect(again.store.openObservations).toEqual([id]);
    expect(again.store.recoveryPending).toBe(true);
    expect(await again.core.open(orderInput(9))).toEqual(RECOVERY_PENDING);
    expectRuntimeEqualsReplay(again);
    // 書けるようになれば、同じ操作で進む（外れ → 付け替え。柵は下りる）。
    expect((await again.core.resolveWithTransaction(id, moved)).ok).toBe(true);
    expect(eventsOf(again, id).slice(HAPPY.length, HAPPY.length + 2)).toEqual(["source_displaced", "source_realiased"]);
    expect(again.store.openObservations).toEqual([]);
  });

  test("持ち主は呼び出しごと: 確かめ直しが証拠を待っている間に、同じ注文の id でほかの所から来た追記は通らない。確かめ直し自身の行は通る", async () => {
    const rig = await start();
    const interrupted = await interruptAtAcknowledged(rig, 1);
    const id = interrupted.paymentId;
    const again = await restart(rig, { recover: false });
    // 読み手を待たせる: 確かめ直しは、この注文の持ち主のまま、証拠を待っている。
    let release!: () => void;
    const gate = new Promise<void>((resolve) => void (release = resolve));
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => void (reached = resolve));
    again.probes.beforeObserve = async () => {
      reached();
      await gate;
    };
    const ownWrites: string[] = [];
    interceptRecoveryWrites(again, async (_paymentId, event, _patch, write) => {
      await write();
      ownWrites.push(event);
    });
    const recovery = again.core.recoverObservations();
    try {
      await waiting;
      const before = bytesOf(again.config);
      await expect(again.store.append(id, "unknown", { outcome: "unknown", reason: "source_settle_unknown" })).rejects.toMatchObject(refusedWith("recovery_owned"));
      await expect(again.store.append(id, "handover_closed", { reason: "expired_unsettled" })).rejects.toMatchObject(refusedWith("recovery_owned"));
      await expect(again.store.append(id, "source_settled", {})).rejects.toMatchObject(refusedWith("issuance_blocked"));
      expect(bytesOf(again.config)).toEqual(before);
      expect(again.store.statusOf(id)).toBe("source_acknowledged");
      expect(again.store.openObservations).toEqual([id]);
    } finally {
      release();
    }
    expect(await recovery).toEqual({ open: 0, halted: false });
    expect(ownWrites).toEqual(["source_settled", "paid_undelivered"]);
    expect(eventsOf(again, id).slice(-2)).toEqual(["source_settled", "paid_undelivered"]);
  });

  test("見直しが走り切らない（まだ読めない）: 何も書かず、柵は残る。注文が 2 つなら、片方が済んでも、もう片方が残る間は柵が残る", async () => {
    const rig = await start();
    const one = (await buy(rig, 1)).created.paymentId;
    const two = (await buy(rig, 2)).created.paymentId;
    const again = await restart(rig, { recover: false });
    const keyBefore = again.world.kit.calls();
    const before = bytesOf(again.config);
    expect(again.loadedOpen).toEqual([one, two]);
    const txOfTwo = again.store.markedOrderOf(two)!.alias!.txRef;
    again.probes.observeInstead = (transaction) => (transaction === txOfTwo ? NOT_YET : undefined);
    expect(await again.core.recoverObservations()).toEqual({ open: 1, halted: false });
    expect(again.store.openObservations).toEqual([two]);
    expect(bytesOf(again.config)).toEqual(before);
    expect(await again.core.open(orderInput(9))).toEqual(RECOVERY_PENDING);
    for (const id of [one, two]) expect(again.store.issuanceBlockersFor(id)).toContain("recovery_pending");
    expectRuntimeEqualsReplay(again);
    delete again.probes.observeInstead;
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(bytesOf(again.config)).toEqual(before);
    expect(again.world.kit.calls()).toBe(keyBefore);
    expect((await again.core.open(orderInput(9))).kind).toBe("created");
  });

  test("見直しが前提の崩れを見た: 柵 → 印 → 止める行。次の起動は印で拒まれ、運用者が印を消した後は行で止まったまま（確かめ直しは走らず、印も書き直さない）", async () => {
    const rig = await start();
    const { created } = await buy(rig, 1);
    const id = created.paymentId;
    const again = await restart(rig, { recover: false });
    const keyBefore = again.world.kit.calls();
    again.world.chain.mine({ implementation: OTHER_IMPLEMENTATION });
    expect(await again.core.recoverObservations()).toEqual({ open: 1, halted: true });
    expect(eventsOf(again).at(-1)).toBe(DEPLOYMENT_HALTED_EVENT);
    expect(rowOf(again, DEPLOYMENT_ROW_ID, DEPLOYMENT_HALTED_EVENT)).toMatchObject({ reason: "source_evidence_assumption", paymentId: id, observedImplementation: OTHER_IMPLEMENTATION });
    expect(eventsOf(again, id)).toEqual(HAPPY);
    expect(markerOf(again)).toMatchObject({ cause: "observed_row_pending" });
    expect(await again.core.open(orderInput(9))).toEqual({ kind: "handover_unavailable", reason: "halted" });
    expect(again.world.kit.calls()).toBe(keyBefore);
    expectRuntimeEqualsReplay(again);
    const third = await restartAfterOperatorRemovesMarker(again);
    expect(third.store.markedHalted).toBe(true);
    expect(third.reads).toEqual([]);
    expect(third.store.openObservations).toEqual([id]);
    expect(markerOf(third)).toBe("absent");
    expect(await third.core.open(orderInput(9))).toEqual({ kind: "handover_unavailable", reason: "halted" });
  });

  test("柵のもとになる注文が無い journal は、柵なしで起動する（確かめ直しは chain を読まず、待たない）", async () => {
    const rig = await start();
    expect(rig.loadedOpen).toEqual([]);
    // 束縛の行の無い注文だけ（未払いの注文）。束縛の行があり決着の無い注文（時間切れで `unknown` になった注文など）は、P-T5c のレビューから
    // 柵のもと (c) に入る（見届けが観測する注文）: その場合は下の別の試験。
    await openOrder(rig, 1);
    await openOrder(rig, 2);
    const again = await restart(rig);
    expect(again.loadedOpen).toEqual([]);
    expect(again.store.recoveryCandidates).toEqual([]);
    expect(again.store.recoveryPending).toBe(false);
    expect(again.reads).toEqual([]);
    expect(again.sleeps).toEqual([]);
    expect((await buy(again, 3)).result.kind).toBe("issued");
  });

  test("決着の行のある注文は、柵のもとに入らない（落ちる前に決着した注文は、見直さない）", async () => {
    const rig = await start();
    const done = (await buy(rig, 1)).created.paymentId;
    const open = (await buy(rig, 2)).created.paymentId;
    const alias = rig.store.markedOrderOf(done)!.alias!;
    const head = rig.world.chain.head();
    await rig.store.append(done, SOURCE_RECONCILED_EVENT, { outcome: "finalized", inclusion: { ...alias }, finalizedAnchor: { number: head.number.toString(), hash: head.hash } });
    expect(rig.store.recoveryCandidates).toEqual([open]);
    const again = await restart(rig, { recover: false });
    expect(again.loadedOpen).toEqual([open]);
    const txOfDone = alias.txRef;
    const observed: string[] = [];
    again.probes.beforeObserve = (transaction) => void observed.push(transaction);
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(observed.length).toBeGreaterThan(0);
    expect(observed).not.toContain(txOfDone);
  });

  test("持ち主: 柵のもとの注文の行は、確かめ直しの操作だけが書ける（期限で閉じる行も、別の理由の `unknown` も、確かめずに柵を下ろせない）", async () => {
    const rig = await start();
    const interrupted = await interruptAtAcknowledged(rig, 1);
    const issued = (await buy(rig, 2)).created.paymentId;
    const again = await restart(rig, { recover: false });
    const before = bytesOf(again.config);
    expect(again.store.openObservations).toEqual([interrupted.paymentId, issued]);
    await expect(again.store.append(interrupted.paymentId, "handover_closed", { reason: "expired_unsettled" })).rejects.toMatchObject(refusedWith("recovery_owned"));
    await expect(again.store.append(interrupted.paymentId, "unknown", { outcome: "unknown", reason: "source_settle_unknown" })).rejects.toMatchObject(refusedWith("recovery_owned"));
    await expect(again.store.append(issued, "source_displaced", { lost: { ...again.store.markedOrderOf(issued)!.alias! } })).rejects.toMatchObject(refusedWith("recovery_owned"));
    expect(bytesOf(again.config)).toEqual(before);
    expect(again.store.openObservations).toEqual([interrupted.paymentId, issued]);
    expect(again.store.statusOf(interrupted.paymentId)).toBe("source_acknowledged");
    // 見直しの口（`recheckInclusion`）も、柵のもとの注文は確かめ直しに任せる（chain を読まない）。
    expect(await again.core.recheckInclusion(issued)).toBe("unavailable");
    expect(again.reads).toEqual([]);
    // 確かめ直しの操作は書ける。済んだ後は、ふつうの決まりに戻る（同じ行が、今度は記録の reducer の答えで決まる）。
    expect(await again.core.recoverObservations()).toEqual({ open: 0, halted: false });
    expect(eventsOf(again, interrupted.paymentId).slice(-2)).toEqual(["source_settled", "paid_undelivered"]);
    const later = await again.store.append(interrupted.paymentId, "handover_closed", { reason: "expired_unsettled" }).catch((error: unknown) => error);
    expect((later as MarkedRowRefusedError).violation).toBe("status_conflict");
  });
});

describe("合成（`openMainnetRouter`）", () => {
  const ENV ={ ROUTER_REFUND_OPERATOR_TOKEN: "test-refund-operator-token-0123456789abcdef", ROUTER_INBOUND_EVIDENCE_RPC_URL: "https://evidence-rpc.example/v1/test-key", ROUTER_INBOUND_FACILITATOR_TOKEN: "test-inbound-facilitator-token-0123456789abcdef" };

  /** 本物の読み手を、そのまま呼ぶだけの写し（口を 1 つだけ差し替えるため）。 */
  const wrapped = (real: EvmEvidenceReader): EvidenceReader => ({
    identity: real.identity,
    startupCheck: (deadlineAt) => real.startupCheck(deadlineAt),
    readAnchor: (kind, deadlineAt) => real.readAnchor(kind, deadlineAt),
    readCanonicalBlock: (request) => real.readCanonicalBlock(request),
    observeTransaction: (request) => real.observeTransaction(request),
    readImplementation: (request) => real.readImplementation(request),
    readAuthorizationState: (request) => real.readAuthorizationState(request),
    searchAuthorizationEvents: (request) => real.searchAuthorizationEvents(request),
  });

  async function files(world: World): Promise<MainnetRuntimeConfig> {
    const made = await ws.fresh();
    await made.journal.close();
    configs.set(world, made.config);
    return made.config;
  }

  test("証拠の読み手を渡した合成: 起動時の検査を通し、今の署名者を store に置き、注文の控えに印と署名者を書く", async () => {
    const world = newWorld();
    const config = await files(world);
    const real = readerOf(world);
    let startupChecks = 0;
    const reader: EvidenceReader = {
      ...wrapped(real),
      startupCheck: (deadlineAt: number) => {
        startupChecks += 1;
        return real.startupCheck(deadlineAt);
      },
    };
    const router = await openMainnetRouter(config, TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: world.kit.capability, mainnetEvidence: { reader, monotonicNow: () => world.clock.ms } }, ENV, () => {});
    closers.push(() => router.close());
    expect(startupChecks).toBe(1);
    const opened = await router.handoverCore.open(orderInput(1));
    expect(opened.kind).toBe("created");
    const dir = handoverLedgerDirOf(config.journalPath);
    const ledgerText = readdirSync(dir).map((name) => readFileSync(path.join(dir, name), "utf8")).join("\n");
    expect(ledgerText).toContain(`"outboundSigner":"${world.kit.address}"`);
    expect(ledgerText).toContain('"evidence":1');
  });

  test("証拠の読み手の無い合成は、注文の作成も購入も受けない", async () => {
    const world = newWorld();
    const config = await files(world);
    const router = await openMainnetRouter(config, TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: world.kit.capability }, ENV, () => {});
    closers.push(() => router.close());
    expect(await router.handoverCore.open(orderInput(1))).toEqual({ kind: "handover_unavailable", reason: "inbound_unavailable" });
    const presented = { accepted: {}, authorization: { from: fromOf(1), to: TEST_HANDOVER_RECIPIENT, value: "1", validAfter: "0", validBefore: "1", nonce: nonceOf(1) }, signature: "0x" };
    expect(await router.handoverCore.purchase({ ...orderInput(1), presented })).toEqual({ kind: "handover_unavailable", reason: "inbound_unavailable" });
  });

  test("停止の印が在る配備は、合成の起動も拒まれる（起動時の検査が通る chain でも。受付を開く前）", async () => {
    const world = newWorld();
    const config = await files(world);
    const marker = haltMarkerPathOf(config.checkpointPath);
    writeFileSync(marker, `${JSON.stringify({ v: 1, deploymentId: config.router.deploymentId, at: "2026-12-17T00:00:00.000Z", cause: "row_refused" })}\n`);
    const before = bytesOf(config);
    const opening = openMainnetRouter(config, TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: world.kit.capability, mainnetEvidence: { reader: readerOf(world), monotonicNow: () => world.clock.ms } }, ENV, () => {});
    await expect(opening).rejects.toMatchObject({ code: "mainnet_journal_refused", reason: "halt_marker_present" });
    expect(bytesOf(config)).toBe(before);
    expect(existsSync(marker)).toBe(true);
  });

  test("起動時の検査に落ちる読み手・別の network の読み手では、起動しない", async () => {
    const broken = newWorld();
    broken.chain.mine({ implementation: OTHER_IMPLEMENTATION });
    const config = await files(broken);
    await expect(openMainnetRouter(config, TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: broken.kit.capability, mainnetEvidence: { reader: readerOf(broken), monotonicNow: () => broken.clock.ms } }, ENV, () => {})).rejects.toThrow(/startup check/);
    const world = newWorld();
    const other = await files(world);
    const real = readerOf(world);
    const foreign: EvidenceReader = { ...wrapped(real), identity: { ...real.identity, network: "eip155:1" } };
    await expect(openMainnetRouter(other, TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: world.kit.capability, mainnetEvidence: { reader: foreign, monotonicNow: () => world.clock.ms } }, ENV, () => {})).rejects.toThrow(/does not read/);
    // 別の実装を承認する読み手（P-T5c のレビュー）: 読む前に起動しない。
    const third = await files(world);
    const otherImplementation: EvidenceReader = { ...wrapped(real), identity: { ...real.identity, expectedImplementation: OTHER_IMPLEMENTATION.toLowerCase() } };
    await expect(openMainnetRouter(third, TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: world.kit.capability, mainnetEvidence: { reader: otherImplementation, monotonicNow: () => world.clock.ms } }, ENV, () => {})).rejects.toThrow(/verifies a different implementation/);
  });

  test("起動時の検査が成功で答えても、期限を過ぎて届いたなら答え無し（`no_answer`）として起動しない（P-T6 の 2 回目のレビュー）", async () => {
    const world = newWorld();
    const config = await files(world);
    const real = readerOf(world);
    const before = bytesOf(config);
    const late: EvidenceReader = {
      ...wrapped(real),
      startupCheck: async (deadlineAt: number) => {
        const answer = await real.startupCheck(deadlineAt);
        expect(answer.ok).toBe(true);
        world.clock.ms = deadlineAt + 1;
        return answer;
      },
    };
    await expect(openMainnetRouter(config, TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: world.kit.capability, mainnetEvidence: { reader: late, monotonicNow: () => world.clock.ms } }, ENV, () => {})).rejects.toThrow(/startup check \(no_answer\)/);
    expect(bytesOf(config)).toBe(before);
  });

  test("起動時の検査の間に単調な時計が戻った（期限の内に見えても）→ 答え無しとして起動しない（P-T6 の 3 回目のレビュー）", async () => {
    const world = newWorld();
    const config = await files(world);
    const real = readerOf(world);
    const before = bytesOf(config);
    world.clock.ms = 10_000;
    const regressed: EvidenceReader = {
      ...wrapped(real),
      startupCheck: async (deadlineAt: number) => {
        const answer = await real.startupCheck(deadlineAt);
        expect(answer.ok).toBe(true);
        world.clock.ms = 9_000;
        return answer;
      },
    };
    await expect(openMainnetRouter(config, TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: world.kit.capability, mainnetEvidence: { reader: regressed, monotonicNow: () => world.clock.ms } }, ENV, () => {})).rejects.toThrow(/startup check \(no_answer\)/);
    expect(bytesOf(config)).toBe(before);
  });

  test("読み手の中だけで単調な時計が戻った → 合成が運用者へ固定の警告を出す（値・path は出さない。P-T6 の 4 回目のレビュー）", async () => {
    const world = newWorld();
    const config = await files(world);
    const reader = readerOf(world);
    const notes: string[] = [];
    const router = await openMainnetRouter(config, TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: world.kit.capability, mainnetEvidence: { reader, monotonicNow: () => world.clock.ms } }, ENV, (line) => notes.push(line));
    closers.push(() => router.close());
    const warning = (line: string): boolean => line.includes("evidence reader clock check");
    expect(notes.some(warning)).toBe(false);
    // core を通さず、読み手だけが読む間に戻る。
    world.clock.ms -= 1;
    expect((await reader.readAnchor("latest", world.clock.ms + 10_000)).kind).toBe("not_yet");
    const warned = notes.filter(warning);
    expect(warned).toEqual(["evidence reader clock check: the monotonic clock went backwards; evidence reads are stopped and a restart is required"]);
    expect(notes.some((line) => line.includes("handover clock check"))).toBe(false);
  });

  /** 確かめの途中で落ちた注文が 1 つ残る journal（閉じてある）。 */
  async function interruptedFiles(): Promise<{ world: World; config: MainnetRuntimeConfig; paymentId: string }> {
    const rig = await start();
    const interrupted = await interruptAtAcknowledged(rig, 1);
    await rig.close();
    return { world: rig.world, config: rig.config, paymentId: interrupted.paymentId };
  }
  const journalRowsOf = (config: MainnetRuntimeConfig, paymentId: string): string[] =>
    readFileSync(config.journalPath, "utf8")
      .split("\n")
      .filter((line) => line.includes(`"${paymentId}"`))
      .map((line) => (JSON.parse(line) as { event: string }).event);

  test("起動の合成は、受付を開く前に、確かめの済んでいない注文の確かめ直しを 1 度行う（済めば、ふつうに受ける）", async () => {
    const { world, config, paymentId } = await interruptedFiles();
    const notes: string[] = [];
    const router = await openMainnetRouter(config, TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: world.kit.capability, mainnetEvidence: { reader: readerOf(world), monotonicNow: () => world.clock.ms } }, ENV, (line) => notes.push(line));
    closers.push(() => router.close());
    // 返った時（= 入口が開く前）には、結果の行が書かれている。
    expect(journalRowsOf(config, paymentId).slice(-3)).toEqual(["source_acknowledged", "source_settled", "paid_undelivered"]);
    expect(notes.some((line) => line.includes("observation recovery"))).toBe(false);
    expect((await router.handoverCore.open(orderInput(2))).kind).toBe("created");
  });

  test("確かめ直しが済まなければ、起動はするが、回復の柵の中のまま（新しい注文を受けない。診断に出す）", async () => {
    const { world, config, paymentId } = await interruptedFiles();
    const reader: EvidenceReader = { ...wrapped(readerOf(world)), observeTransaction: async () => NOT_YET };
    const notes: string[] = [];
    const sleep = async (ms: number): Promise<void> => {
      world.clock.ms += ms;
    };
    const router = await openMainnetRouter(config, TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: world.kit.capability, mainnetEvidence: { reader, monotonicNow: () => world.clock.ms, sleep } }, ENV, (line) => notes.push(line));
    closers.push(() => router.close());
    expect(journalRowsOf(config, paymentId).at(-1)).toBe("source_acknowledged");
    expect(notes.filter((line) => line.includes("observation recovery is not complete (open=1)"))).toHaveLength(1);
    expect(await router.handoverCore.open(orderInput(2))).toEqual({ kind: "handover_unavailable", reason: "recovery_pending" });
  });

  test("証拠の読み手の無い合成は、確かめ直しをしない（行を足さない。注文は確かめの途中のまま）", async () => {
    const { world, config, paymentId } = await interruptedFiles();
    const router = await openMainnetRouter(config, TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: world.kit.capability }, ENV, () => {});
    closers.push(() => router.close());
    expect(journalRowsOf(config, paymentId).at(-1)).toBe("source_acknowledged");
    expect(await router.handoverCore.open(orderInput(2))).toEqual({ kind: "handover_unavailable", reason: "inbound_unavailable" });
  });
});
