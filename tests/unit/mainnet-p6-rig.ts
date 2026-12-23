/**
 * 試験専用（タスク P-T6）: 印のある journal の core を、応答の決まり（版 1）の偽の facilitator・合成の chain・使い捨ての鍵・試験の時計で組む。
 *
 * - 時計は 2 つとも試験が持つ: 壁の時計（core の `now`・送信の rail の `now`）と単調な時計（読み手と core の期限）。`advance` は両方を同じだけ進める
 *   （時計の差の試験だけが片方を動かす）。待ちは使わない（遅れは deferred の約束と時計で作る）。
 * - chain の時刻は壁の時計の少し前から始める（authorization の有効期間を chain の時刻と比べる検査が、実際と同じ向きで効くように）。
 * - facilitator の偽物は `profile` の口だけを持つ（`verify`・`settle` の旧い口は呼ばれれば投げる）。応答は試験が差し替える。
 * - 段の時間は合成と同じ `MAINNET_STAGE_TIMING`（試験が差し替えられる）。
 *
 * 上流の未払いの読み取り（`discover`）の偽物は、この module を使う試験の file が `vi.mock` で差し込む（hoist は file ごと）。
 */
import { randomBytes } from "node:crypto";
import { EvmEvidenceReader } from "../../src/adapters/chain/evm-evidence-reader.js";
import { createHandoverX402Rail } from "../../src/adapters/outbound/x402-issue.js";
import { MAINNET_STAGE_TIMING, approvedHandoverLimitsOfConfig, type ApprovedHandoverLimits, type MainnetStageTiming } from "../../src/config.js";
import { handoverLedgerDirOf, mainnetJournalIdentityOf, resolvedMainnetManagedStorageOf, type MainnetRuntimeConfig } from "../../src/config-mainnet.js";
import { Budget } from "../../src/core/budget.js";
import { DynamicGate } from "../../src/core/dynamic-gate.js";
import { createHandoverCore } from "../../src/core/handover.js";
import type { HandoverCore, HandoverHooksForTest, HandoverInclusionWitness, HandoverOrderCreated, HandoverPurchaseResult, HandoverStopPoint } from "../../src/core/handover-types.js";
import { createHandoverVault } from "../../src/core/handover-vault.js";
import { nodeDurableFs, type DurableFs, type MainnetJournal } from "../../src/core/journal.js";
import { QuoteLedger } from "../../src/core/quote-ledger.js";
import { IntentStore, openCheckedMainnetJournal } from "../../src/core/store.js";
import type { AnchorResult, EvidenceReader, TransactionObservationResult } from "../../src/ports/evidence.js";
import type { CreateOfferRequest, InboundOffer, InboundProfileExchange, InboundProfileReply, InboundRail, InboundVerifyResult, PaymentCredential, PreflightResult, SettleResult } from "../../src/ports/inbound.js";
import type { GuardedTransport } from "../../src/net/guarded-fetch.js";
import { ChainRpcStub, StubChain, authorizationTx, fillerTx, type StubTx } from "../fixtures/chain-rpc.js";
import { TEST_HANDOVER_RECIPIENT, TEST_MAINNET_SHAPE_CONSTANTS } from "../fixtures/mainnet-shape-config.js";
import { presentedFor } from "./handover-core-helpers.js";
import { URL_A, createSigningKit, createWorkspace, fromOf, hex, nonceOf, type SigningKit } from "./mainnet-signing-helpers.js";

const SHAPE = TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!;
export const PRINCIPAL = "buyer";
const NO_NETWORK: GuardedTransport = {
  allowLoopback: false,
  boundsDns: true,
  report: () => {},
  fetch: async () => {
    throw new Error("this test must not reach the network");
  },
} as unknown as GuardedTransport;

/** 試験の時計（壁と単調）。 */
export interface Clocks {
  wall: number;
  mono: number;
}

export interface World {
  readonly chain: StubChain;
  readonly stub: ChainRpcStub;
  readonly clocks: Clocks;
  readonly kit: SigningKit;
}

export function settleTags(chain: StubChain): void {
  chain.tags.safe = chain.head().number - 5n;
  chain.tags.finalized = chain.head().number - 10n;
}

export function newWorld(): World {
  const wall = Date.now();
  // chain の時刻は壁の時計の 60 秒前から（30 block 積むと、頭は壁の時計の約 30 秒前）。
  const chain = new StubChain({ firstTimestamp: BigInt(Math.floor(wall / 1000) - 60) });
  chain.mineMany(30);
  settleTags(chain);
  return { chain, stub: new ChainRpcStub(chain), clocks: { wall, mono: 1_000 }, kit: createSigningKit() };
}

/** 壁と単調の時計を同じだけ進める（時計の差は生まれない）。 */
export function advance(world: World, ms: number): void {
  world.clocks.wall += ms;
  world.clocks.mono += ms;
}

interface Authorization {
  readonly from: string;
  readonly to: string;
  readonly value: string;
  readonly nonce: string;
}
const authorizationOf = (credential: PaymentCredential): Authorization => credential.payload["authorization"] as Authorization;

/** 買い手の authorization を使う取引を載せ、その上に 25 block 積む（十分な深さ）。取引の hash を返す。 */
export function includePayment(world: World, credential: PaymentCredential): string {
  const a = authorizationOf(credential);
  const tx: StubTx = authorizationTx({ label: `pay:${a.nonce}`, from: a.from.toLowerCase(), to: a.to.toLowerCase(), value: BigInt(a.value), nonce: a.nonce.toLowerCase() });
  world.chain.mine({ txs: [fillerTx(tx.hash), tx] });
  world.chain.mineMany(25);
  settleTags(world.chain);
  return tx.hash;
}

/** 応答を試験が後から決められる約束。 */
export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}
export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type ReplyImpl = (offer: InboundOffer, credential: PaymentCredential) => Promise<InboundProfileReply | undefined>;

/** 応答の決まり（版 1）の偽の facilitator。既定は正直: verify は有効、settle は取引を chain に載せて成功を返す。 */
export class ProfileFacilitator implements InboundRail {
  verifyCalls = 0;
  settleCalls = 0;
  readonly #world: World;
  verifyReply: ReplyImpl;
  settleReply: ReplyImpl;
  readonly profile: InboundProfileExchange;

  constructor(world: World) {
    this.#world = world;
    this.verifyReply = async (_offer, credential) => ({ status: 200, body: { isValid: true, payer: authorizationOf(credential).from } });
    this.settleReply = async (offer, credential) => ({ status: 200, body: { success: true, transaction: includePayment(this.#world, credential), network: offer.network, payer: authorizationOf(credential).from } });
    this.profile = Object.freeze({
      version: 1 as const,
      verify: async (offer: InboundOffer, credential: PaymentCredential) => {
        this.verifyCalls += 1;
        return this.verifyReply(offer, credential);
      },
      settle: async (offer: InboundOffer, credential: PaymentCredential) => {
        this.settleCalls += 1;
        return this.settleReply(offer, credential);
      },
    });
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
    throw new Error("the marked path must not use the legacy verify");
  }

  async settle(): Promise<SettleResult> {
    throw new Error("the marked path must not use the legacy settle");
  }
}

/** ファイルの操作の差し替え（投げれば失敗、待てば保留、`afterRename` が投げれば「済んだのに失敗と答えた」= 不確か）。 */
export interface FsHooks {
  beforeWrite?: (data: string) => void | Promise<void>;
  beforeRename?: (to: string) => void | Promise<void>;
  afterRename?: (to: string) => void | Promise<void>;
}
export function hookedFs(hooks: FsHooks): DurableFs {
  return {
    ...nodeDurableFs,
    write: async (handle, data) => {
      await hooks.beforeWrite?.(data);
      return nodeDurableFs.write(handle, data);
    },
    rename: async (from, to) => {
      await hooks.beforeRename?.(to);
      await nodeDurableFs.rename(from, to);
      await hooks.afterRename?.(to);
    },
  };
}

export interface RigOptions {
  readonly fs?: DurableFs;
  /** 段の時間（既定は合成と同じ）。`"omit"` は渡さない（組み立てを断られることの試験）。 */
  readonly timing?: MainnetStageTiming | "omit";
  readonly settings?: Partial<{ budgetMs: number; searchReserveMs: number; pollMs: number }>;
  /** anchor の読み取りの差し替え（`undefined` を返せば本物）。 */
  readonly anchorInstead?: () => AnchorResult | undefined | Promise<AnchorResult | undefined>;
  /** 組み立てる設定の差し替え（上流の一覧を替えた再起動の試験。タスク P-T7）。journal・控え・保管の場所は変えないこと。 */
  readonly configOf?: (config: MainnetRuntimeConfig) => MainnetRuntimeConfig;
  /** store に置く承認の上限（既定は構成から承認の式で計算した値。予算の昇格と store の行の門の食い違いの試験だけが替える。タスク P-T8）。 */
  readonly storeLimits?: ApprovedHandoverLimits;
}

export interface Rig {
  readonly world: World;
  readonly config: MainnetRuntimeConfig;
  readonly journal: MainnetJournal;
  readonly store: IntentStore;
  readonly core: HandoverCore & HandoverInclusionWitness;
  readonly facilitator: ProfileFacilitator;
  readonly notes: string[];
  readonly probes: {
    stop?: (point: HandoverStopPoint, paymentId?: string) => void | Promise<void>;
    beforeObserve?: () => void | Promise<void>;
    /** 本物の観測の結果を返す直前（遅れて戻る読み手を作る。結果を差し替えれば、その値を返す）。 */
    afterObserve?: (request: { readonly transaction: string; readonly deadlineAt: number }, result: TransactionObservationResult) => TransactionObservationResult | void | Promise<TransactionObservationResult | void>;
    beforeSearch?: () => void | Promise<void>;
  };
  /** 読み手の観測と探索の記録（種類・取引・期限・呼ばれた時の単調な時計）。 */
  readonly reads: { readonly kind: "observe" | "search"; readonly transaction?: string; readonly deadlineAt: number; readonly at: number }[];
  close(): Promise<void>;
}

export const ws = createWorkspace();
const rigs: Rig[] = [];

export async function closeRigs(): Promise<void> {
  for (const rig of rigs.splice(0)) await rig.close().catch(() => undefined);
  await ws.cleanup();
}

async function openJournal(config: MainnetRuntimeConfig, fs?: DurableFs): Promise<MainnetJournal> {
  if (fs === undefined) return ws.open(config);
  const managedStorage = (await resolvedMainnetManagedStorageOf(config)).managedStorage;
  const journal = await openCheckedMainnetJournal({ journalPath: config.journalPath, checkpointPath: config.checkpointPath, expect: mainnetJournalIdentityOf(config), managedStorage, fsForTest: fs });
  ws.track(journal);
  return journal;
}

async function build(world: World, baseConfig: MainnetRuntimeConfig, journal: MainnetJournal, options: RigOptions): Promise<Rig> {
  const config = options.configOf === undefined ? baseConfig : options.configOf(baseConfig);
  const handover = config.router.handover;
  const profile = handover.profiles[0]!;
  const store = await IntentStore.load(journal);
  store.setMarkedLimits(options.storeLimits ?? approvedHandoverLimitsOfConfig(handover));
  store.setLiveOutboundSigner(world.kit.address);
  const now = (): number => world.clocks.wall;
  const ledger = await QuoteLedger.open({ dir: handoverLedgerDirOf(config.journalPath), now, retentionDays: handover.limits.ledgerRetentionDays, isPromoted: (quoteId) => store.byQuoteId(quoteId) !== undefined });
  // 配備の合成と同じく、記録の reducer が受けた予約の行の写しから数える（タスク P-T8）。
  const budget = Budget.loadHandoverFrom(handover.budget, store.markedLedger!.reservations);
  const vault = createHandoverVault({ dir: handover.vaultDir, maxStoredCredentials: handover.maxStoredCredentials, maxStoredBytes: handover.maxStoredBytes, now });
  const gate = new DynamicGate({ limits: handover.limits, now });
  const facilitator = new ProfileFacilitator(world);
  const outbound = createHandoverX402Rail(world.kit.capability, { profiles: [profile], transport: NO_NETWORK, requireAuthorizationRecord: true, now });
  const notes: string[] = [];
  const probes: Rig["probes"] = {};
  const reads: Rig["reads"][number][] = [];
  const e = config.inboundEvidence;
  const real = new EvmEvidenceReader({ config: (({ rpcUrlEnv: _unused, ...rest }) => rest)(e), shape: SHAPE, transport: world.stub.transport(), now: () => world.clocks.mono, wallClockMs: () => Number(world.chain.head().timestamp) * 1000 });
  const reader: EvidenceReader = {
    identity: real.identity,
    startupCheck: (deadlineAt) => real.startupCheck(deadlineAt),
    readAnchor: async (kind, deadlineAt) => (await options.anchorInstead?.()) ?? real.readAnchor(kind, deadlineAt),
    readCanonicalBlock: (request) => real.readCanonicalBlock(request),
    observeTransaction: async (request) => {
      reads.push({ kind: "observe", transaction: request.transaction, deadlineAt: request.deadlineAt, at: world.clocks.mono });
      await probes.beforeObserve?.();
      const result = await real.observeTransaction(request);
      return (await probes.afterObserve?.(request, result)) ?? result;
    },
    readImplementation: (request) => real.readImplementation(request),
    readAuthorizationState: (request) => real.readAuthorizationState(request),
    searchAuthorizationEvents: async (request) => {
      reads.push({ kind: "search", deadlineAt: request.deadlineAt, at: world.clocks.mono });
      await probes.beforeSearch?.();
      return real.searchAuthorizationEvents(request);
    },
  };
  const hooksForTest: HandoverHooksForTest = { stop: (point, paymentId) => probes.stop?.(point, paymentId) };
  const timing = options.timing === "omit" ? (undefined as unknown as MainnetStageTiming) : (options.timing ?? MAINNET_STAGE_TIMING);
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
    now,
    nextPaymentId: () => `pay-${randomBytes(6).toString("hex")}`,
    note: (message) => notes.push(message),
    hooksForTest,
    evidence: {
      reader,
      deploymentId: config.router.deploymentId,
      settings: { confirmations: e.confirmations, logWindowBlocks: e.logWindowBlocks, witnessLogWindowBlocks: e.witnessLogWindowBlocks, pollMs: e.pollMs, budgetMs: e.budgetMs, searchReserveMs: e.searchReserveMs, expectedImplementation: e.expectedImplementation, ...options.settings },
      monotonicNow: () => world.clocks.mono,
      sleep: async (ms: number) => {
        advance(world, ms);
      },
      timing,
    },
  });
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

export async function start(world: World = newWorld(), options: RigOptions = {}): Promise<Rig> {
  const files = await ws.fresh();
  if (options.fs === undefined) return build(world, files.config, files.journal, options);
  await files.journal.close();
  return build(world, files.config, await openJournal(files.config, options.fs), options);
}

/** 再起動: 閉じて、同じ journal・控え・保管・chain を開き直す（偽の facilitator の回数は 0 から）。 */
export async function restart(rig: Rig, options: RigOptions = {}): Promise<Rig> {
  await rig.close().catch(() => undefined);
  return build(rig.world, rig.config, await openJournal(rig.config, options.fs), options);
}

/** この時点から、ファイルへの書き込み・rename が全て失敗する（プロセスが落ちたのと同じ）。 */
export function killFs(hooks: FsHooks): void {
  const dead = (): never => {
    throw new Error("the process is gone");
  };
  hooks.beforeWrite = dead;
  hooks.beforeRename = dead;
  delete hooks.afterRename;
}

export const orderInput = (n: number) => ({ principalId: PRINCIPAL, pay: "usdc", order: hex(`order-value-${n}`), url: URL_A });

export async function openOrder(rig: Rig, n: number): Promise<HandoverOrderCreated> {
  const result = await rig.core.open(orderInput(n));
  if (result.kind !== "created") throw new Error(`order ${n} was not created: ${JSON.stringify(result)}`);
  return result;
}

/** 注文を作り、壁の時計で作った credential で買う（`overrides` は authorization の欄の差し替え）。 */
export async function buy(rig: Rig, n: number, overrides: { validAfter?: string; validBefore?: string } = {}): Promise<{ readonly created: HandoverOrderCreated; readonly result: HandoverPurchaseResult }> {
  const created = await openOrder(rig, n);
  const presented = presentedFor(created.offer, rig.world.clocks.wall, { from: fromOf(n), nonce: nonceOf(n), ...overrides });
  return { created, result: await rig.core.purchase({ ...orderInput(n), presented }) };
}

export const eventsOf = (rig: Rig, paymentId?: string): string[] => rig.journal.records.filter((record) => paymentId === undefined || record.paymentId === paymentId).map((record) => record.event);
export const rowOf = (rig: Rig, paymentId: string, event: string): Record<string, unknown> | undefined => rig.journal.records.filter((record) => record.paymentId === paymentId && record.event === event).at(-1)?.patch as Record<string, unknown> | undefined;

/** 数える: verify・settle・発行の予約・鍵の呼び出し。 */
export function counted(rig: Rig): { verify: number; settle: number; reservations: number; key: number } {
  return {
    verify: rig.facilitator.verifyCalls,
    settle: rig.facilitator.settleCalls,
    reservations: eventsOf(rig).filter((event) => event === "handover_issuance_reserved").length,
    key: rig.world.kit.calls(),
  };
}

/** 結果に、発行した credential の header が出ているか（公開）。 */
export const published = (result: unknown): boolean => typeof result === "object" && result !== null && (result as Record<string, unknown>)["kind"] === "issued" && JSON.stringify(result).includes("\"header\"");
