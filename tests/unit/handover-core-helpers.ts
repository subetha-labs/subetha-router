/**
 * credential handover の core の試験の共有の部品（`handover-core-*.test.ts` が使う）。
 *
 * 偽物は rail と時計だけ: 受信 rail（x402 の USDC、subetha-exact の zUSDC）、送信 rail（`discover`・`issueCredential`・`checkReceipt`）、時計。
 * store・journal・控え・予算・保管・門は本物（一時ディレクトリ）。「外部接続 0」は偽の rail の呼び出し回数で見る。
 */
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";

import { DEFAULT_DYNAMIC_LIMITS, type HandoverConfig, type HandoverLimits, type HandoverProfile, type HandoverTempoConfig } from "../../src/config.js";
import type { HandoverInbound } from "../../src/core/handover-types.js";
import type { HandoverTempoRail } from "../../src/ports/handover-outbound.js";
import { Budget } from "../../src/core/budget.js";
import { DynamicGate } from "../../src/core/dynamic-gate.js";
import { createHandoverCore, handoverLedgerKeyOf, handoverOrderDigestOf, type HandoverCore, type HandoverCoreDeps, type HandoverHooksForTest, type HandoverPresented } from "../../src/core/handover.js";
import { createHandoverVault, type HandoverVault } from "../../src/core/handover-vault.js";
import { stableJson } from "../../src/core/intent.js";
import { openJournal, type Journal } from "../../src/core/journal.js";
import { QuoteLedger } from "../../src/core/quote-ledger.js";
import { IntentStore } from "../../src/core/store.js";
import {
  InboundOfferError,
  type CompleteResult,
  type CreateOfferRequest,
  type InboundOffer,
  type InboundRail,
  type InboundVerifyResult,
  type PaymentCredential,
  type PreflightResult,
  type ReleaseResult,
  type SettleResult,
} from "../../src/ports/inbound.js";
import type { DestinationOffer, UpstreamTarget } from "../../src/ports/outbound.js";
import type { IssueCredentialArgs, IssueOutcome, PrivateDiscovery, PrivateOutboundRail, ReceiptCheck } from "../../src/ports/private-outbound.js";

export const runtimeRoot = path.resolve(import.meta.dirname, "../../runtime");

export const SRC_NETWORK = "eip155:84532";
export const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
export const ZUSDC = "0x5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a5a";
export const DST_NETWORK = "eip155:5042002";
export const DST_USDC = "0x3600000000000000000000000000000000000000";
/** この口に専用の USDC の受取先。 */
export const HANDOVER_PAY_TO = "0x00000000000000000000000000000000000000d1";
export const PROVIDER_PAY_TO = "0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1";
export const USDC_PROFILE_ID = "ho-usdc";
export const ZUSDC_PROFILE_ID = "ho-zusdc";
export const URL_A = "https://provider.test/v1/paid?x=1";
export const URL_B = "https://other.test/v1/paid";
export const BASE_URL = "https://router.test";
/** 秒の境界に揃えた開始時刻。 */
export const T0 = 1_800_000_000_000;
export const X402_MAX_TIMEOUT_SECONDS = 60;
/** 偽の facilitator の注文の寿命（秒）。 */
export const EXACT_ORDER_SECONDS = 900;

/** 注文の値（小文字 hex 64 字）。canary を兼ねる: 記録・診断のどこにも現れてはいけない。 */
export const ORDER_A = "c0ffee".repeat(10) + "beef";
export const ORDER_B = "0123456789abcdef".repeat(4);
/** 署名の値の canary（後の core の試験が発行に使う）。 */
export const BEARER_CANARY = "bearer-canary-eyJ4NDAyVmVyc2lvbiI6Mn0";

export const USDC_PROFILE: HandoverProfile = {
  profileId: USDC_PROFILE_ID,
  entry: "usdc",
  pay: "usdc",
  sourceRail: "x402",
  source: { network: SRC_NETWORK, asset: USDC, decimals: 6, payTo: HANDOVER_PAY_TO },
  rail: "x402",
  destination: { scheme: "exact", network: DST_NETWORK, asset: DST_USDC, decimals: 6, tokenDomain: { name: "USDC", version: "2" } },
  par: true,
  maxUpstreamAmount: "100000",
  fee: { flat: "1000", bps: 100, min: "1000" },
};

export const ZUSDC_PROFILE: HandoverProfile = {
  profileId: ZUSDC_PROFILE_ID,
  entry: "zusdc",
  pay: "zusdc",
  sourceRail: "subetha-exact",
  source: { network: SRC_NETWORK, asset: ZUSDC, decimals: 6 },
  rail: "x402",
  destination: { scheme: "exact", network: DST_NETWORK, asset: DST_USDC, decimals: 6, tokenDomain: { name: "USDC", version: "2" } },
  par: true,
  maxUpstreamAmount: "100000",
  fee: { flat: "1000", bps: 100, min: "1000" },
};

export const UPSTREAM_OFFER: DestinationOffer = { scheme: "exact", network: DST_NETWORK, asset: DST_USDC, amount: "10000", payTo: PROVIDER_PAY_TO, extra: { name: "USDC", version: "2" } };

export interface ConfigOverrides {
  readonly limits?: Partial<HandoverLimits>;
  readonly acceptSeconds?: number;
  readonly issueGraceMs?: number;
  readonly maxPerPurchase?: string;
  readonly maxTotal?: string;
  readonly maxPurchases?: number;
  readonly profiles?: readonly HandoverProfile[];
}

export function handoverConfig(vaultDir: string, overrides: ConfigOverrides = {}): HandoverConfig {
  const maxPerPurchase = overrides.maxPerPurchase ?? "200000";
  const maxTotal = overrides.maxTotal ?? "1000000";
  return {
    profiles: overrides.profiles ?? [USDC_PROFILE, ZUSDC_PROFILE],
    budget: {
      maxPurchases: overrides.maxPurchases ?? 10,
      buckets: [
        { network: SRC_NETWORK, asset: USDC, maxTotal, maxPerPurchase },
        { network: SRC_NETWORK, asset: ZUSDC, maxTotal, maxPerPurchase },
        { network: DST_NETWORK, asset: DST_USDC, maxTotal, maxPerPurchase },
      ],
    },
    limits: { ...DEFAULT_DYNAMIC_LIMITS, maxUnsettledPromotionsPerDay: 20, ...overrides.limits },
    acceptSeconds: overrides.acceptSeconds ?? 120,
    issueGraceMs: overrides.issueGraceMs ?? 30_000,
    minCredentialLifetimeMs: 10_000,
    vaultDir,
    maxStoredCredentials: 8,
    maxStoredBytes: 1_000_000,
  };
}

export class FakeClock {
  #ms: number;
  constructor(startMs: number = T0) {
    this.#ms = startMs;
  }
  readonly now = (): number => this.#ms;
  advance(ms: number): void {
    this.#ms += ms;
  }
}

function nonce(): string {
  return `0x${randomBytes(32).toString("hex")}`;
}

/** 受信 rail の偽物の共通部分: 呼び出しの記録と、後の段（verify・settle）の差し替え。 */
abstract class FakeInboundBase implements InboundRail {
  readonly offerRequests: CreateOfferRequest[] = [];
  readonly issuedOffers: InboundOffer[] = [];
  preflightCalls = 0;
  checkSignatureCalls = 0;
  verifyCalls = 0;
  settleCalls = 0;
  /** `createOffer` の差し替え（投げれば offer の発行の失敗）。 */
  createOfferImpl: ((request: CreateOfferRequest) => Promise<InboundOffer>) | undefined;
  preflightImpl: (offer: InboundOffer, credential: PaymentCredential, nowMs: number) => PreflightResult = (offer, credential) =>
    stableJson(credential.accepted) === stableJson(offer) ? { ok: true } : { ok: false, reason: "offer_mismatch" };
  checkSignatureImpl: (offer: InboundOffer, credential: PaymentCredential) => Promise<boolean> = async () => true;
  verifyImpl: (offer: InboundOffer, credential: PaymentCredential) => Promise<InboundVerifyResult> = async () => ({ isValid: true });
  settleImpl: (offer: InboundOffer, credential: PaymentCredential) => Promise<SettleResult> = async () => ({ outcome: "settled", txRef: `0x${"ab".repeat(32)}`, eventId: `0x${"cd".repeat(32)}` });

  protected abstract issue(request: CreateOfferRequest): InboundOffer;

  async createOffer(request: CreateOfferRequest): Promise<InboundOffer> {
    this.offerRequests.push(request);
    const offer = this.createOfferImpl === undefined ? this.issue(request) : await this.createOfferImpl(request);
    this.issuedOffers.push(offer);
    return offer;
  }

  preflight(offer: InboundOffer, credential: PaymentCredential, nowMs: number): PreflightResult {
    this.preflightCalls += 1;
    return this.preflightImpl(offer, credential, nowMs);
  }

  async checkSignature(offer: InboundOffer, credential: PaymentCredential): Promise<boolean> {
    this.checkSignatureCalls += 1;
    return this.checkSignatureImpl(offer, credential);
  }

  async verify(offer: InboundOffer, credential: PaymentCredential): Promise<InboundVerifyResult> {
    this.verifyCalls += 1;
    return this.verifyImpl(offer, credential);
  }

  async settle(offer: InboundOffer, credential: PaymentCredential): Promise<SettleResult> {
    this.settleCalls += 1;
    return this.settleImpl(offer, credential);
  }

  /** 外への呼び出し（facilitator）の合計。 */
  get externalCalls(): number {
    return this.verifyCalls + this.settleCalls;
  }
}

/** この口の USDC 用の x402 受信の偽物: 受取先は固定、印 `handover` の要求だけを受け、期限は呼び出し側の絶対時刻。 */
export class FakeX402Inbound extends FakeInboundBase {
  readonly maxTimeoutSeconds = X402_MAX_TIMEOUT_SECONDS;

  protected issue(request: CreateOfferRequest): InboundOffer {
    if (request.entry !== "handover") throw new Error("fake x402 inbound: only offers marked for the handover entry");
    if (request.expiresAtSeconds === undefined) throw new Error("fake x402 inbound: expiresAtSeconds is required");
    return {
      scheme: "exact",
      network: request.network,
      asset: request.asset,
      amount: request.amount,
      payTo: HANDOVER_PAY_TO,
      maxTimeoutSeconds: this.maxTimeoutSeconds,
      extra: { name: "USDC", version: "2", challengeNonce: nonce(), expiresAt: request.expiresAtSeconds, routeBinding: request.routeBinding, fundsMoveOnCredential: false, entry: "handover" },
    };
  }
}

/**
 * zUSDC 用の subetha-exact 受信の偽物: 受取先は注文ごと、期限は「facilitator の注文」の期限。
 * 同じ requester（principal + requestId）と同じ資源（`routeBinding`）の 2 回目は、本物と同じく `order_exists`。
 */
export class FakeExactInbound extends FakeInboundBase {
  readonly #orders = new Set<string>();
  readonly #now: () => number;
  releaseCalls = 0;
  completeCalls: Array<{ readonly deliveryKey: string; readonly outcome: "delivered" | "failed" }> = [];
  releaseImpl: (offer: InboundOffer) => Promise<ReleaseResult> = async () => ({ outcome: "released", deliveryKey: "dk-1", txRef: `0x${"ab".repeat(32)}`, eventId: `0x${"cd".repeat(32)}` });
  completeImpl: () => Promise<CompleteResult> = async () => ({ outcome: "completed" });

  constructor(now: () => number) {
    super();
    this.#now = now;
  }

  protected issue(request: CreateOfferRequest): InboundOffer {
    if (request.entry !== "handover") throw new Error("fake subetha-exact inbound: only offers marked for the handover entry");
    if (request.requester === undefined) throw new InboundOfferError("source_offer_refused", "requester_missing");
    const key = `${request.requester.principalId}\u0000${request.requester.requestId}\u0000${request.routeBinding}`;
    if (this.#orders.has(key)) throw new InboundOfferError("source_offer_unavailable", "order_exists");
    this.#orders.add(key);
    return {
      scheme: "exact",
      network: request.network,
      asset: request.asset,
      amount: request.amount,
      payTo: `0x${randomBytes(20).toString("hex")}`,
      maxTimeoutSeconds: 300,
      extra: { name: "zUSDC", version: "1", challengeNonce: nonce(), expiresAt: Math.floor(this.#now() / 1000) + EXACT_ORDER_SECONDS, routeBinding: request.routeBinding, fundsMoveOnCredential: false, entry: "handover" },
    };
  }

  settleWindowOf(offer: InboundOffer): number | undefined {
    return offer.extra.expiresAt;
  }

  async release(offer: InboundOffer): Promise<ReleaseResult> {
    this.releaseCalls += 1;
    return this.releaseImpl(offer);
  }

  async complete(_offer: InboundOffer, deliveryKey: string, outcome: "delivered" | "failed"): Promise<CompleteResult> {
    this.completeCalls.push({ deliveryKey, outcome });
    return this.completeImpl();
  }
}

/** 送信 rail の偽物（上流の未払いの読み取りと、送らない署名）。有料の要求を送る口は無い。 */
export class FakeOutbound implements PrivateOutboundRail {
  readonly rail = "x402" as const;
  readonly discoverCalls: Array<{ readonly profileId: string; readonly target: UpstreamTarget }> = [];
  issueCalls = 0;
  /** 呼ばれた口の名前の並び（有料の要求を送る口が 1 つも呼ばれないことを見る。要件 AC-3）。 */
  readonly calls: string[] = [];
  /** `issueCredential` に渡された引数。 */
  readonly issueArgs: IssueCredentialArgs[] = [];
  /** 上流が今出している offer（試験が書き換える）。 */
  offers: readonly DestinationOffer[] = [UPSTREAM_OFFER];
  /** `discover` の差し替え（投げれば上流が読めない）。 */
  discoverImpl: ((profileId: string, target: UpstreamTarget) => Promise<PrivateDiscovery>) | undefined;
  issueImpl: (args: IssueCredentialArgs) => Promise<IssueOutcome> = async () => ({ ok: true, issued: { name: "PAYMENT-SIGNATURE", value: BEARER_CANARY, expiresAtMs: T0 + 600_000 } });

  async discover(profileId: string, target: UpstreamTarget): Promise<PrivateDiscovery> {
    this.discoverCalls.push({ profileId, target });
    this.calls.push("discover");
    if (this.discoverImpl !== undefined) return this.discoverImpl(profileId, target);
    return { offers: this.offers, challenge: { accepts: this.offers, resource: { url: target.url } } };
  }

  async issueCredential(args: IssueCredentialArgs): Promise<IssueOutcome> {
    this.issueCalls += 1;
    this.calls.push("issueCredential");
    this.issueArgs.push(args);
    return this.issueImpl(args);
  }

  checkReceipt(): ReceiptCheck {
    this.calls.push("checkReceipt");
    return { ok: false, reason: "destination_receipt_unverified" };
  }
}

export interface HarnessOptions extends ConfigOverrides {
  readonly clock?: FakeClock;
  readonly hooksForTest?: HandoverHooksForTest;
  /** `false` なら保管の数え直しをしない（照合の前の状態）。既定は数え直す。 */
  readonly reconcileVault?: boolean;
  readonly randomBytes?: (size: number) => Uint8Array;
  readonly gateMaxKeys?: number;
  /** 上流が MPP の試験用（`handover-mpp-*.test.ts`）。省けば今と同じ。 */
  readonly outboundMpp?: HandoverTempoRail;
  /** 足す受信 rail（`profileId` → rail）。 */
  readonly extraInbound?: Readonly<Record<string, HandoverInbound>>;
  /** 足す予算のバケット。 */
  readonly extraBuckets?: readonly { readonly network: string; readonly asset: string; readonly maxTotal: string; readonly maxPerPurchase: string }[];
  readonly tempo?: HandoverTempoConfig;
  readonly maxStoredBytes?: number;
}

export interface Harness {
  readonly workDir: string;
  readonly clock: FakeClock;
  readonly config: HandoverConfig;
  readonly journal: Journal;
  readonly journalPath: string;
  readonly ledgerDir: string;
  readonly store: IntentStore;
  readonly ledger: QuoteLedger;
  readonly budget: Budget;
  readonly vault: HandoverVault;
  readonly gate: DynamicGate;
  readonly x402: FakeX402Inbound;
  readonly exact: FakeExactInbound;
  readonly outbound: FakeOutbound;
  /** core が `note` に書いた文。 */
  readonly notes: string[];
  readonly deps: HandoverCoreDeps;
  readonly core: HandoverCore;
  close(): Promise<void>;
}

export async function makeWorkDir(prefix: string): Promise<string> {
  await mkdir(runtimeRoot, { recursive: true });
  return mkdtemp(path.join(runtimeRoot, prefix));
}

export async function removeWorkDir(workDir: string): Promise<void> {
  await rm(workDir, { recursive: true, force: true });
}

/**
 * 同じ `workDir` に対して何度でも開ける（閉じてから開き直すと再起動）。偽の rail は開くたびに新しい（呼び出し回数は 0 から）。
 */
export async function openHarness(workDir: string, options: HarnessOptions = {}): Promise<Harness> {
  const clock = options.clock ?? new FakeClock();
  const journalPath = path.join(workDir, "journal.ndjson");
  const ledgerDir = path.join(workDir, "handover-ledger");
  const baseConfig = handoverConfig(path.join(workDir, "vault"), options);
  const config: HandoverConfig = {
    ...baseConfig,
    ...(options.extraBuckets === undefined ? {} : { budget: { ...baseConfig.budget, buckets: [...baseConfig.budget.buckets, ...options.extraBuckets] } }),
    ...(options.tempo === undefined ? {} : { tempo: options.tempo }),
    ...(options.maxStoredBytes === undefined ? {} : { maxStoredBytes: options.maxStoredBytes }),
  };
  const journal = await openJournal({ journalPath });
  const store = await IntentStore.load(journal);
  const ledger = await QuoteLedger.open({ dir: ledgerDir, now: clock.now, retentionDays: config.limits.ledgerRetentionDays, isPromoted: (quoteId) => store.byQuoteId(quoteId) !== undefined });
  const budget = Budget.loadHandover(config.budget, journal);
  const vault = createHandoverVault({ dir: config.vaultDir, maxStoredCredentials: config.maxStoredCredentials, maxStoredBytes: config.maxStoredBytes, now: clock.now });
  if (options.reconcileVault !== false) {
    vault.scan();
    vault.recount([]);
  }
  const gate = new DynamicGate({ limits: config.limits, now: clock.now, ...(options.gateMaxKeys === undefined ? {} : { maxKeys: options.gateMaxKeys }) });
  const x402 = new FakeX402Inbound();
  const exact = new FakeExactInbound(clock.now);
  const outbound = new FakeOutbound();
  const notes: string[] = [];
  let seq = 0;
  const deps: HandoverCoreDeps = {
    handover: config,
    canonicalBaseUrl: BASE_URL,
    store,
    budget,
    ledger,
    vault,
    gate,
    inbound: { [USDC_PROFILE_ID]: { rail: x402, maxTimeoutSeconds: X402_MAX_TIMEOUT_SECONDS }, [ZUSDC_PROFILE_ID]: { rail: exact }, ...options.extraInbound },
    outbound,
    ...(options.outboundMpp === undefined ? {} : { outboundMpp: options.outboundMpp }),
    now: clock.now,
    nextPaymentId: () => `ho-pay-${randomBytes(4).toString("hex")}-${(seq += 1)}`,
    note: (message) => notes.push(message),
    ...(options.randomBytes === undefined ? {} : { randomBytes: options.randomBytes }),
    ...(options.hooksForTest === undefined ? {} : { hooksForTest: options.hooksForTest }),
  };
  const core = createHandoverCore(deps);
  let closed = false;
  return {
    workDir,
    clock,
    config,
    journal,
    journalPath,
    ledgerDir,
    store,
    ledger,
    budget,
    vault,
    gate,
    x402,
    exact,
    outbound,
    notes,
    deps,
    core,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await core.close();
      await ledger.close();
      await journal.close();
    },
  };
}

/** 控えにある未払いの注文の行（無ければ `undefined`）。 */
export function unpaidOrderOf(harness: Harness, principalId: string, order: string) {
  const digest = handoverOrderDigestOf(principalId, order);
  return digest === undefined ? undefined : harness.ledger.byRequest(principalId, handoverLedgerKeyOf(digest));
}

/**
 * 未払いの注文を昇格させる（journal に `created` 行を書く）。core の購入が行う昇格と同じ行（控えの `record` そのもの）。
 * 購入の実装の前でも「昇格した注文」を作れるようにするための部品。
 */
export async function promoteOrder(harness: Harness, principalId: string, order: string): Promise<string> {
  const quote = unpaidOrderOf(harness, principalId, order);
  if (quote === undefined) throw new Error("no unpaid order to promote");
  await harness.store.append(quote.paymentId, "created", quote.record);
  harness.ledger.markPromoted(quote.quoteId);
  return quote.paymentId;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

/** `workDir` の下の全ファイルの中身と、`note` の文をつないだもの（canary の検査に使う）。ファイル名も含める。 */
export function everythingWritten(harness: Harness): string {
  const files = walk(harness.workDir);
  return [...files, ...files.map((file) => readFileSync(file, "utf8")), ...harness.notes].join("\n");
}

/** 保管のディレクトリにあるファイル名（並べ替え済み）。 */
export function vaultFilesOf(harness: Harness): string[] {
  return readdirSync(harness.config.vaultDir).sort();
}

/** 保管のファイルのパス。 */
export function vaultFileOf(harness: Harness, paymentId: string): string {
  return path.join(harness.config.vaultDir, `${paymentId}.json`);
}

/** `everythingWritten` から保管のファイルの中身を除いたもの（署名の値は保管の外に現れてはいけない）。 */
export function everythingWrittenOutsideVault(harness: Harness): string {
  const files = walk(harness.workDir);
  const outside = files.filter((file) => !file.startsWith(harness.config.vaultDir + path.sep));
  return [...files, ...outside.map((file) => readFileSync(file, "utf8")), ...harness.notes].join("\n");
}

/** 買い手の credential の署名の canary（65 bytes の形。journal・控え・保管・note のどこにも現れてはいけない）。 */
export const SIGNATURE_CANARY = `0x${"5e".repeat(64)}1b`;
export const PAYER = "0x00000000000000000000000000000000000000a1";

export interface PresentedOverrides {
  readonly from?: string;
  readonly to?: string;
  readonly value?: string;
  readonly validAfter?: string;
  readonly validBefore?: string;
  readonly nonce?: string;
  readonly signature?: string;
  readonly accepted?: Readonly<Record<string, unknown>>;
}

/**
 * 標準クライアントが作る形の credential（`accepted` は offer の 8 項目の写し、authorization は EIP-3009 の 6 項目）。
 * 署名は偽物（偽の受信 rail の `checkSignatureImpl` が真偽を決める）。`validBefore` の既定は今 + 60 秒。
 */
export function presentedFor(offer: InboundOffer, nowMs: number, overrides: PresentedOverrides = {}): HandoverPresented {
  return {
    accepted: overrides.accepted ?? {
      scheme: offer.scheme,
      network: offer.network,
      asset: offer.asset,
      amount: offer.amount,
      payTo: offer.payTo,
      maxTimeoutSeconds: offer.maxTimeoutSeconds,
      extra: { name: offer.extra["name"], version: offer.extra["version"] },
    },
    authorization: {
      from: overrides.from ?? PAYER,
      to: overrides.to ?? offer.payTo,
      value: overrides.value ?? offer.amount,
      validAfter: overrides.validAfter ?? "0",
      validBefore: overrides.validBefore ?? String(Math.floor(nowMs / 1000) + 60),
      nonce: overrides.nonce ?? nonce(),
    },
    signature: overrides.signature ?? SIGNATURE_CANARY,
  };
}

/** journal の行の event の並び（`paymentId` を渡せばその購入の行だけ）。 */
export function eventsOf(harness: Harness, paymentId?: string): string[] {
  return harness.journal.records.filter((record) => paymentId === undefined || record.paymentId === paymentId).map((record) => record.event);
}

/** 門に残っている枠（全部 0 なら、取った枠は全部返っている）。 */
export function heldLeases(harness: Harness, host: string): { readonly activeGlobal: number; readonly pendingQuotes: number; readonly host: number } {
  const snapshot = harness.gate.snapshot();
  return { activeGlobal: snapshot.activeGlobal, pendingQuotes: snapshot.pendingQuotes, host: harness.gate.activeOfHost(host) };
}
