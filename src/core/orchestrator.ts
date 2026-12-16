/**
 * 購入ライフサイクルの合成（設計 §4 の束縛順序）。
 * core は rail 名で分岐せず、ポート越しにのみ両レールへ触る。
 */

import type { ExactPricing } from "../ports/exact-pricing.js";
import { PRICING_ISSUE_WINDOW_MS, priceConsistent, utcDayOf, type ExactPrice, type ExactPriceFailure, type ExactPriceRecord, type ExactPricingConfig } from "../shared/exact-pricing.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { dirname, join } from "node:path";

import {
  authoritativeTermsOf,
  resolveRoute,
  routeBindingOf,
  type RouteConfig,
  type RouterConfig,
} from "../config.js";
import { COMPLETE_TRANSIENT_REASONS, InboundOfferError, OFFER_REFUSAL_DETAILS, OFFER_RETRY_AFTER_MAX_MS, type InboundOffer, type InboundRail, type InboundVerifyResult, type PaymentCredential } from "../ports/inbound.js";
import type { DestinationOffer, OutboundRail } from "../ports/outbound.js";
import { Budget } from "./budget.js";
import { createDynamicCore, ownerKeyMatches, upstreamFieldsOf, upstreamTargetOf, type DynamicCore, type DynamicPricing, type DynamicQuoteFields } from "./dynamic.js";
import { DynamicGate } from "./dynamic-gate.js";
import { QuoteLedger } from "./quote-ledger.js";
import {
  fingerprintOf,
  handoverProjectionOf,
  pricingFingerprintOf,
  isTerminal,
  stableJson,
  toPublicStatus,
  type DestinationOutcome,
  type HandoverProjection,
  type Intent,
  type PublicStatus,
} from "./intent.js";
import { openJournal, type Journal, type MainnetJournal } from "./journal.js";
import { classifyTransportError } from "../net/guarded-fetch.js";
import type { DiagnosticsSink } from "../shared/diagnostics.js";
import { DISABLED_PURCHASE_DIAGNOSTICS, withPurchaseDiagnostics, type PurchaseDiagnostics } from "./purchase-diagnostics.js";
import { createPrivateCore, type AttestOutcome, type FactsOutcome, type HandoverView, type PrivateCore, type PrivateCoreOptions, type PrivateHooksForTest, type PrivateQuoteFields, type RecordOutcome } from "./private.js";
import type { PrivateOutboundRail } from "../ports/private-outbound.js";
import type { VerifierRunner } from "../private/verifier.js";
import { IntentCollisionError, IntentStore, RefundHoldError, type HandoverRecipient, type RefundCandidate, type RefundEnv, type RefundStepResult } from "./store.js";
import type { RefundPlanRequest, RefundRecord } from "./refund-eligibility.js";
import { refundEnvOf } from "./refund-env.js";
import { refundSettlePatch } from "./inbound-key.js";
import type { PurchaseFacts } from "./refund.js";

export interface QuoteRequest {
  readonly principalId: string;
  readonly requestId: string;
  /** 静的 route の ID、または動的プロファイルの ID（`upstream` があるとき）。 */
  readonly routeId: string;
  /** 動的上流 URL（設計 `docs/dynamic-upstream-design.md` §2.1）。無ければ静的の処理。 */
  readonly upstream?: { readonly url: string; readonly method?: "GET" | "POST"; readonly body?: unknown };
  /** 送信元の識別（門の鍵）。無ければ principal。 */
  readonly source?: string;
  /** 標準の x402 クライアント用の入口の quote（core の内部だけが付ける。`docs/x402-standard-entry-design.md` §3）。 */
  readonly entry?: "x402";
}

/** 標準入口の credential（HTTP 層が形を確かめたもの。設計 §4.1）。 */
export interface StandardPresented {
  readonly accepted: Readonly<Record<string, unknown>>;
  readonly authorization: { readonly from: string; readonly to: string; readonly value: string; readonly validAfter: string; readonly validBefore: string; readonly nonce: string };
  readonly signature: string;
}

export type StandardQuoteOutcome =
  | { readonly ok: true; readonly offer: InboundOffer; readonly paymentId: string; readonly quoteId: string }
  | { readonly ok: false; readonly code: string; readonly reason?: string; readonly retryAfterMs?: number };

/**
 * 標準入口の購入の結果（設計 §4、§5）。`not_found` は存在を明かさない固定の応答、`conflict` は別の credential が結び付いている、
 * `not_accepted` は最初の credential が手元の検査に落ちた（結び付けていない。`presentedValidBefore` は署名が本物のときだけ）。
 */
export type StandardPurchaseOutcome =
  | { readonly kind: "not_found" }
  | { readonly kind: "conflict"; readonly paymentId: string }
  | { readonly kind: "not_accepted"; readonly paymentId: string; readonly presentedValidBefore?: number }
  | { readonly kind: "outcome"; readonly outcome: PurchaseOutcome; readonly payer?: string };

export interface QuoteDocument {
  readonly quoteId: string;
  readonly paymentId: string;
  readonly routeId: string;
  readonly source: {
    readonly amount: string;
    readonly asset: string;
    readonly network: string;
    readonly offer: InboundOffer;
    /** 式の価格の内訳（式の route だけ。`docs/exact-pricing-design.md` §8）。 */
    readonly pricing?: ExactPriceRecord;
  };
  readonly destination: {
    readonly quoted: string;
    readonly asset: string;
    readonly network: string;
    /** 承認対象の受取先（動的では呼び出し側が毎回承認する）。 */
    readonly payTo: string;
    readonly quoteFingerprint: string;
  };
  readonly approval: {
    readonly required: true;
    readonly boundTo: string;
    readonly deadlineMs: number;
  };
  /**
   * 閉じた quote（`docs/subetha-exact-inbound-design.md` §4.1、要件 FR-4.5。全 rail）: `created` を離れた quote の再 quote にだけ付く。
   * `status` は公開の状態。core の文書には `source.offer` が残る（in-process の利用者のため）が、**公開の面（HTTP・MCP）は offer を出さない**:
   * 使用済みの quote を署名の対象として再提示しない。
   */
  readonly closed?: true;
  readonly status?: PublicStatus;
  /** 動的 quote だけ。`ownerKey` は**この応答にしか載らない**。 */
  readonly upstream?: DynamicQuoteFields["upstream"];
  readonly dynamic?: DynamicQuoteFields["dynamic"];
  readonly ownerKey?: string;
}

export type QuoteOutcome =
  | ({ readonly ok: true } & QuoteDocument)
  /** `retryAfterMs` は受信 offer の発行が一時的に断られたとき（`source_offer_unavailable`）の **quote の取り直し**の目安（`docs/subetha-exact-inbound-design.md` §4.1）。 */
  | { readonly ok: false; readonly code: string; readonly reason?: string; readonly retryAfterMs?: number };

export interface PurchaseRequest {
  readonly principalId: string;
  readonly requestId: string;
  readonly quoteId: string;
  /** R3 のパスが指す `routeId`。quote の経路と違えば別経路を実行しない。 */
  readonly routeId?: string;
  /** 承認は `quoteId` に束縛される。 */
  readonly approval?: string;
  readonly credential?: PaymentCredential;
  /** 動的 quote の持ち主の証明。静的 route では見ない。 */
  readonly ownerKey?: string;
  readonly source?: string;
  /** 標準入口からの購入（core の内部だけが付ける）。印の無い quote には使えず、印のある quote はこれが無いと買えない（設計 §6）。 */
  readonly entry?: "x402";
}

export interface PurchaseOutcome {
  readonly paymentId?: string;
  readonly status: PublicStatus | "rejected";
  readonly code?: string;
  readonly body?: unknown;
  readonly contentType?: string;
  readonly terminalReason?: string;
  /** 秘匿購入の引き渡し（`status === "awaiting_session"` のときだけ。credential の値を含む: 認証済みの応答にだけ載せる）。 */
  readonly handover?: HandoverView;
  /**
   * 「払われたかもしれない」の開示（`docs/subetha-exact-inbound-design.md` §4.2、要件 FR-4.4）: この quote への標準の署名が Router の外で実行可能でいられる上限
   * （unix 秒）。手元の検査の後は正確な `validBefore`、その前は quote のときの上限。rail が持たない・受信が settle 済みなら欄なし。出すときは
   * `awaitingPaymentDoesNotMeanUnpaid: true` と組で公開する（HTTP・MCP の射影）。
   */
  readonly mayStillSettleUntil?: number;
}

/** 秘匿 quote の文書（`docs/zktls-router-design.md` §2・§2.1）。`ownerKey` はこの応答にしか載らない。 */
export type PrivateQuoteDocument = QuoteDocument & PrivateQuoteFields;
export type PrivateQuoteOutcome = ({ readonly ok: true } & PrivateQuoteDocument) | { readonly ok: false; readonly code: string; readonly reason?: string };

export interface Projection {
  readonly paymentId: string;
  readonly routeId: string;
  readonly status: PublicStatus;
  readonly source: {
    readonly amount: string;
    readonly asset: string;
    readonly network: string;
    readonly txRef?: string;
    /** `PurchaseOutcome.mayStillSettleUntil` と同じ（status の射影）。 */
    readonly mayStillSettleUntil?: number;
  };
  readonly destination: {
    readonly quoted: string;
    readonly asset: string;
    readonly network: string;
    readonly attempt: number;
    readonly outcome: DestinationOutcome;
    readonly txRef?: string;
    readonly receiptRef?: string;
  };
  readonly quoteFingerprint: string;
  readonly terminalReason?: string;
  readonly updatedAt: string;
  readonly result?: unknown;
  /** 動的購入だけ。 */
  readonly upstream?: { readonly url: string; readonly method: "GET" | "POST"; readonly body?: string; readonly bodySha256?: string };
  readonly dynamic?: { readonly profileId: string; readonly pricing: DynamicPricing; readonly fundsMoveOnCredential: boolean; readonly promoted: boolean };
  /** 秘匿購入だけ（`docs/zktls-router-design.md` §7.3、要件 FR-Z04）。credential 値・record 本体・封筒は決して含めない。 */
  readonly private?: PrivateProjection;
  /** credential handover の購入だけ（`docs/credential-handover-design.md` §7）。署名の値・注文の値・その digest は決して含めない。 */
  readonly handover?: HandoverProjection;
  /** 返金の行がある購入だけ（`docs/refund-design.md` §9）。`signed` は `planned` として出す。宛先と根拠は含めない。 */
  readonly refund?: { readonly state: "planned" | "sent" | "cancelled"; readonly amount: string; readonly asset: string; readonly network: string; readonly txRef?: string };
}

/** core が credential handover の実体へ渡すもの（store の load の直後、受付を開く前に 1 回）。 */
export interface HandoverAttachView {
  readonly journal: Journal;
  readonly store: IntentStore;
  readonly now: () => number;
  readonly nextPaymentId: () => string;
}

/** core が credential handover の実体から受け取るもの。core は実装を import しない（合成が渡す）。 */
export interface HandoverAttachment {
  /** `GET /v1/purchases/{paymentId}` の持ち主の照合（設計 §7）: principal と注文の値の両方が記録と合うときだけ `true`。 */
  ownsPayment(paymentId: string, principalId: string, order: unknown): boolean;
  /** core の `close()` が journal を閉じる前に呼ぶ（この口の core と控えを閉じる）。 */
  close(): Promise<void>;
}

export interface PrivateProjection {
  readonly intentSha256: string;
  readonly headerSha256?: string;
  readonly outbound: { readonly issued: boolean; readonly expectedRef?: string; readonly receiptSha256?: string };
  readonly verifier?: Readonly<Record<string, unknown>>;
  readonly proof?: { readonly delivery: boolean; readonly requestBinding: boolean; readonly onChainFinality: "not_checked" };
  readonly deadlines: { readonly credentialExpiresAt?: number; readonly sessionBy?: number; readonly attestBy?: number };
  readonly artifacts: { readonly record: "none" | "available" | "expired"; readonly recordAvailableUntil?: number; readonly late?: boolean };
  readonly attest?: { readonly bundleSha256: string; readonly result: "delivered_private" | "unknown"; readonly reason?: string };
  /**
   * proxy 型の購入だけ（増分 v1.5、設計 §8、要件 FR-X13）。`providerAddr` は発行予約の後だけ。開示は常に出す。MPC 型の射影には欄が無い。
   */
  readonly tls?: { readonly mode: "proxy"; readonly providerAddr?: string; readonly disclosures: { readonly routerConnectsToProvider: true; readonly providerSeesRouterAddress: true; readonly trustsRouterProviderPath: true } };
}

/** 秘匿購入の射影の欄（§7.3）。復元した `Intent.private` だけから組む（値・record 本体・封筒は出さない）。 */
export function privateProjectionOf(intent: Intent): PrivateProjection | undefined {
  const priv = intent.private;
  if (priv === undefined) return undefined;
  const record = priv.record;
  return {
    intentSha256: priv.intentSha256,
    ...(priv.issuance === undefined ? {} : { headerSha256: priv.issuance.headerSha256 }),
    outbound: { issued: priv.issuance !== undefined, ...(priv.issuance?.expectedRef === undefined ? {} : { expectedRef: priv.issuance.expectedRef }), ...(intent.destination.receiptSha256 === undefined ? {} : { receiptSha256: intent.destination.receiptSha256 }) },
    ...(record === undefined ? {} : { verifier: { ...record.summary } }),
    ...(intent.status === "delivered_private" ? { proof: { delivery: true, requestBinding: priv.method === "POST", onChainFinality: "not_checked" as const } } : {}),
    deadlines: {
      ...(priv.issuance === undefined ? {} : { credentialExpiresAt: priv.issuance.expiresAtMs, sessionBy: priv.issuance.sessionBy }),
      ...(record?.attestBy === undefined ? {} : { attestBy: record.attestBy }),
    },
    artifacts: {
      record: record === undefined ? "none" : record.expired === true ? "expired" : "available",
      ...(record === undefined ? {} : { recordAvailableUntil: record.recordAvailableUntil }),
      ...(record?.late === true ? { late: true } : {}),
    },
    ...(priv.attest === undefined ? {} : { attest: { ...priv.attest } }),
    ...(priv.tlsMode === "proxy"
      ? {
          tls: {
            mode: "proxy" as const,
            ...(priv.reservation?.proxy === undefined ? {} : { providerAddr: priv.reservation.proxy.providerAddr }),
            disclosures: { routerConnectsToProvider: true as const, providerSeesRouterAddress: true as const, trustsRouterProviderPath: true as const },
          },
        }
      : {}),
  };
}

export interface RouterCoreOptions {
  /** 式の価格の供給（`docs/exact-pricing-design.md`）。無ければ式の route は新しい offer を出さない。 */
  readonly exactPricing?: ExactPricing;
  readonly journalPath: string;
  /**
   * journal の開き方（mainnet の形の合成だけが渡す: `openMainnetJournal`。見出し・控えの検査を通り、作らない）。
   * 省略時は今までどおり `openJournal({ journalPath })`（testnet。無ければ作る）。型は印のある journal（見出し・控えの今の所・追記の失敗の種類を持つ。
   * 後の作業が `isMainnetJournal` で見分けて使う）。
   */
  readonly openJournal?: () => Promise<MainnetJournal>;
  readonly config: RouterConfig;
  readonly inbound: InboundRail;
  readonly outbound: OutboundRail;
  readonly now?: () => number;
  /** 決定的な id 生成（テストはカウンタを注入する）。 */
  readonly nextPaymentId?: () => string;
  /**
   * 運用者向けの固定診断文。**値・URL・ホスト名・秘密は渡さない**
   * （`docs/DEPLOY.md` の「起動ログに URL を出さない」方針に合わせる）。
   * 省略時は何も出さない（core は I/O 先を知らない）。
   */
  readonly note?: (message: string) => void;
  /**
   * MPP の credential から、買い手が既に送った取引の参照を読む（`docs/refund-design.md` §5。adapter の `mppClaimRefOf`）。
   * 省略時は申告を書かない。投げてはならない（投げても core は握る）。
   */
  readonly claimRefOf?: (credential: PaymentCredential) => { readonly tx: string; readonly rail: string } | undefined;
  /**
   * 支払い元の残高（base units。送信の設計 §2.6、D-15）。`routeId`（静的）または `profileId`（動的）と送信資産で引く。
   * `undefined` を返せば「その経路に検査なし」。省略時は検査しない。throw・`bigint` でない・不足は「不足」。
   */
  readonly balanceOf?: (id: string, asset: string) => Promise<bigint | undefined>;
  /**
   * 動的上流 URL（`config.dynamic` があるときだけ使う）。控えの置き場所は省略時 `<journal のディレクトリ>/dynamic-quotes`。
   * `balanceOf` は上の `balanceOf` と同じ契約（互換のために残す。両方あれば上が勝つ）。
   */
  readonly dynamic?: {
    readonly ledgerDir?: string;
    readonly gate?: DynamicGate;
    readonly balanceOf?: (profileId: string, asset: string) => Promise<bigint | undefined>;
  };
  /**
   * store の load の直後（budget の load の前、quote／purchase を受ける前）に 1 回呼ぶ。受信 adapter が journal の消費済み署名の集合を
   * 読むための口（`docs/mpp-solana-design.md` §2.3）。読取だけ。省略時は何もしない。
   */
  readonly onStoreLoaded?: (view: {
    readonly settledSourceTxRefs: ReadonlySet<string>;
    /** 登録済みの（今または過去の）credential handover の受取先（`docs/credential-handover-design.md` §5.3）。投げれば起動しない（journal は閉じる）。 */
    readonly handoverRecipients: readonly HandoverRecipient[];
  }) => void;
  /**
   * 診断の記録（`docs/rejection-reasons-design.md` §2.3・§4.1、タスク R-2）。省略時は `NOOP`（何もしない）。core は push するだけで、
   * 記録を読まない（journal・応答・判断は sink の有無で同じ）。
   */
  readonly diagnostics?: DiagnosticsSink;
  /**
   * 秘匿購入（`docs/zktls-router-design.md`）。`config.private` と両方があるときだけ口が開く。`trust` は合成が決める（本番 `mozilla`、試験能力だけ `lab-fixture-ca`）。
   */
  readonly private?: {
    readonly rails: Readonly<Record<string, PrivateOutboundRail>>;
    readonly runner: VerifierRunner;
    readonly trust: "mozilla" | "lab-fixture-ca";
    readonly hooksForTest?: PrivateHooksForTest;
    readonly workDir?: string;
    /** proxy 型の宛先の固定（増分 v1.5、設計 §4）。proxy 型のプロファイルがあれば必須。 */
    readonly pinDestination?: PrivateCoreOptions["pinDestination"];
  };
  /**
   * credential handover（`docs/credential-handover-design.md` §7・§9）。合成が渡したときだけ。`attach` は store の load の直後（ほかの初期化・公開の前）に
   * 1 回呼ぶ: 受取先の検査、この口の core の生成、再起動の照合はこの中で済ませる。投げれば起動しない（journal を閉じて投げ直す）。
   * 無ければ、journal にあるこの口の購入はどの口からも読めない（今と同じ 404）。
   */
  readonly handover?: { readonly attach: (view: HandoverAttachView) => Promise<HandoverAttachment> };
  /**
   * 静的 route の実行の道（`docs/mainnet-public-i1-design.md` §1.1 の表の 1 行目）。`"absent"` は mainnet の形の合成だけが渡す: 静的の予算
   * （`Budget.load`）を作らず、静的の購入は settle の前に断る（mainnet の形は静的 route を持たないので、本来そこへは届かない。届いても fail closed）。
   * 省略時は今のまま（testnet）。
   */
  readonly staticPath?: "absent";
  /**
   * 試験だけの停止点（`docs/subetha-exact-inbound-design.md` §4.6。秘匿購入の `PrivateHooksForTest.stop` と同じ流儀）。実入口（`src/main.ts` の CLI）は渡さない。
   * `before_source_settle` は `source_pending` の行の後・`settle` の呼び出しの前。`after_source_settled` は `deliver()` の release の前、`after_source_released` は
   * `source_released` の行の後・送信の前、`after_terminal` は終端の行の後・complete の報告の前。
   */
  readonly hooksForTest?: { readonly stop?: (point: CoreStopPoint, paymentId: string) => Promise<void> };
}

export type CoreStopPoint = "before_source_settle" | "after_source_settled" | "after_source_released" | "after_terminal" | "after_credential_bound";

/**
 * 返金の運用の口（`docs/refund-design.md` §6・§7）。**運用者だけが届く listener と道具のための入口**で、公開の HTTP・MCP からは呼ばない。
 * 持ち主の照合をしない（運用者は全ての購入を見る）ので、買い手の要求の経路に配線しない。
 */
export interface RefundAccess {
  /** 実行中の購入の数（journal に行の無い間も数える）。 */
  activePurchases(): number;
  /** 購入ごとの、返金の判定に使う事実。 */
  factsOf(paymentId: string): PurchaseFacts;
  /** 設定の方針（`router.refunds.policy`。無指定は `none`）。 */
  policy(): "none" | "manual";
  /** 返金の予定（`docs/refund-design.md` §6.2。判定と追記は store の同じ queue の中）。 */
  plan(request: RefundPlanRequest): ReturnType<IntentStore["planRefund"]>;
  signed(refundId: string): Promise<RefundStepResult>;
  sent(refundId: string, txRef: unknown): Promise<RefundStepResult>;
  cancel(refundId: string, evidence?: unknown): Promise<RefundStepResult>;
  list(): readonly RefundRecord[];
  /** 一覧（受信の支払いごとの区分。`docs/refund-design.md` §8）。 */
  candidates(): readonly RefundCandidate[];
}

export interface RouterCore {
  readonly refunds: RefundAccess;
  quote(request: QuoteRequest): Promise<QuoteOutcome>;
  purchase(request: PurchaseRequest): Promise<PurchaseOutcome>;
  status(paymentId: string, principalId: string, ownerKey?: string): Projection | undefined;
  /**
   * 資格情報なしの R3 に対して発行済み offer を再提示するための読み取り専用アクセサ。
   * 所有 principal・経路一致・未開始の quote のときだけ返し、**journal には何も書かない**。
   */
  offerFor(quoteId: string, principalId: string, routeId?: string, ownerKey?: string): InboundOffer | undefined;
  /**
   * 資格情報なしの R3（402 の再提示）に添える「払われたかもしれない」の上限（`docs/subetha-exact-inbound-design.md` §4.2 (i)）。`disclosureOf` と同じ優先と範囲。
   * 所有 principal・経路一致のときだけ。journal には何も書かない。持たない rail は `undefined`。
   */
  disclosureFor(quoteId: string, principalId: string, routeId?: string, ownerKey?: string): number | undefined;
  /** 標準の x402 クライアント用の入口（`docs/x402-standard-entry-design.md` §3、§4）。呼ぶたびに新しい注文を作る。`source` は送信元の識別（無ければ principal）。 */
  quoteStandard(request: { readonly principalId: string; readonly routeId: string; readonly source?: string }): Promise<StandardQuoteOutcome>;
  purchaseStandard(request: { readonly principalId: string; readonly routeId: string; readonly presented: StandardPresented }): Promise<StandardPurchaseOutcome>;
  /** 秘匿購入（設計 §2）。設定が無ければ `private_disabled`。 */
  privateQuote(request: { readonly principalId: string; readonly requestId: string; readonly profileId: string; readonly intentB64: string; readonly source?: string }): Promise<PrivateQuoteOutcome>;
  privateAttest(paymentId: string, principalId: string, ownerKey: string | undefined, bundleB64: string): Promise<AttestOutcome>;
  privateRecord(paymentId: string, principalId: string, ownerKey: string | undefined): RecordOutcome;
  /**
   * The loopback facts read (`docs/witness-facts.md` §3). The Router's own purchase-read authorization (`status`) runs first; only
   * a purchase that read authorizes reaches the private core, which checks principal and owner key again.
   */
  privateFacts(paymentId: string, principalId: string, ownerKey: string | undefined): FactsOutcome;
  close(): Promise<void>;
}

function projectionOf(intent: Intent, nowMs?: number): Projection {
  const projection: Projection = {
    paymentId: intent.paymentId,
    routeId: intent.routeId,
    status: toPublicStatus(intent.status),
    source: {
      amount: intent.source.amount,
      asset: intent.source.asset,
      network: intent.source.network,
      ...(intent.source.txRef === undefined ? {} : { txRef: intent.source.txRef }),
      ...disclosureOf(intent),
    },
    destination: {
      quoted: intent.destination.quoted,
      asset: intent.destination.asset,
      network: intent.destination.network,
      attempt: intent.destination.attempt,
      outcome: intent.destination.outcome,
      ...(intent.destination.txRef === undefined ? {} : { txRef: intent.destination.txRef }),
      // receiptRef は上流が実際にレシートを返したときだけ現れる。
      ...(intent.destination.receiptRef === undefined
        ? {}
        : { receiptRef: intent.destination.receiptRef }),
    },
    quoteFingerprint: intent.quoteFingerprint,
    ...(intent.terminalReason === undefined ? {} : { terminalReason: intent.terminalReason }),
    updatedAt: intent.updatedAt,
    ...(intent.status === "delivered" && intent.result !== undefined
      ? { result: intent.result.body }
      : {}),
    ...(intent.upstream === undefined || intent.dynamic === undefined
      ? {}
      : {
          upstream: upstreamFieldsOf(intent.upstream),
          dynamic: {
            profileId: intent.dynamic.profileId,
            pricing: intent.dynamic.pricing,
            // MPP と SubEtha（burn-sale。payer が burn を送ってから credential を作る）は credential の時点で資金が動く（v1.3 FR-V5）。
            fundsMoveOnCredential: ["mpp", "subetha"].includes(String((intent.dynamic.profile as { sourceRail?: unknown })["sourceRail"])),
            promoted: intent.dynamic.reservation !== undefined,
          },
        }),
    ...(intent.private === undefined ? {} : { private: privateProjectionOf(intent)! }),
    // credential handover の購入だけ（復元した欄から組む。署名の値・注文の値は欄に無い）。
    ...(intent.handover === undefined ? {} : { handover: handoverProjectionOf(intent, nowMs)! }),
  };
  return projection;
}

/**
 * 「払われたかもしれない」の値（`docs/subetha-exact-inbound-design.md` §4.2）。**優先**: 行に書いた正確な `source.mayStillSettleUntil`（手元の検査の後）、無ければ quote のときの
 * 上限 `source.settleWindow`（行を書かない経路・(i′) の前・再起動の後）。上限の方は、受信がまだ settle していない状態（`created`・`source_pending`・`source_failed`、
 * 受信の `txRef` の無い `unknown`）でだけ出す: settle 済みの購入では authorization は消費済みで「まだ払われ得る」は成り立たない（設計の表は失敗の経路だけを挙げる）。
 * 持たない rail の intent には欄が無い。
 */
function disclosureOf(intent: Intent): { readonly mayStillSettleUntil?: number } {
  /*
   * 標準入口で credential が結び付いた intent（`docs/x402-standard-entry-design.md` §5）: 受信がまだ settle していない状態でだけ出し、値は結び付いた credential の
   * `validBefore`（後の行が注文の期限を書いても変わらない）。settle 済み・配達済みには出さない。結び付きの無い intent・印の無い intent は下の今までの規則。
   */
  if (isStandardIntent(intent)) {
    // settle が確定した購入には、どの値も出さない（結び付きの欄が壊れていても、行に正確な値が残っていても）。
    if (intent.source.txRef !== undefined) return {};
    const bound = intent.boundCredential?.validBefore;
    if (bound !== undefined) {
      return intent.status === "created" || intent.status === "source_pending" || intent.status === "source_failed" || intent.status === "unknown" ? { mayStillSettleUntil: bound } : {};
    }
  }
  if (intent.source.mayStillSettleUntil !== undefined) return { mayStillSettleUntil: intent.source.mayStillSettleUntil };
  const window = intent.source.settleWindow;
  if (window === undefined || intent.source.txRef !== undefined) return {};
  return intent.status === "created" || intent.status === "source_pending" || intent.status === "source_failed" || intent.status === "unknown" ? { mayStillSettleUntil: window } : {};
}

function quoteDocumentOf(intent: Intent): QuoteDocument {
  return {
    quoteId: intent.quoteId,
    paymentId: intent.paymentId,
    routeId: intent.routeId,
    source: {
      amount: intent.source.amount,
      asset: intent.source.asset,
      network: intent.source.network,
      offer: intent.source.offer,
      ...(intent.source.pricing === undefined ? {} : { pricing: intent.source.pricing }),
    },
    destination: {
      quoted: intent.destination.quoted,
      asset: intent.destination.asset,
      network: intent.destination.network,
      payTo: intent.destination.selectedOffer.payTo,
      quoteFingerprint: intent.quoteFingerprint,
    },
    // 承認期限は quote 時に確定した絶対時刻（journal に永続化した値）。
    approval: { required: true, boundTo: intent.quoteId, deadlineMs: intent.approvalDeadlineMs },
  };
}

/** 設定の許容集合に field 単位で一致する最初の 1 件（推測で選ばない）。 */
function selectOffer(
  offers: readonly DestinationOffer[],
  route: RouteConfig,
): DestinationOffer | undefined {
  return offers.find(
    (offer) =>
      offer.scheme === route.destination.scheme &&
      offer.network === route.destination.network &&
      offer.asset === route.destination.asset &&
      offer.payTo === route.destination.payTo,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** complete の `unreported` の理由の集合（`CompleteUnreportedReason`。journal に写すのはこの固定の token だけ）。 */
const COMPLETE_UNREPORTED_REASON_SET: ReadonlySet<string> = new Set(["conflicting_outcome", "not_authorized", "delivery_key_mismatch", "unknown_order", "unknown_tenant", "unauthorized", "invalid_request", "refused", "unavailable"]);

/**
 * 公開・永続化してよい理由コードの集合。adapter が返す任意の文字列
 * （上流 URL・トークン・例外文字列が混ざり得る）はここを通さない。
 */
const SAFE_REASONS: ReadonlySet<string> = new Set([
  "quote_changed",
  "offer_changed",
  "offer_unavailable",
  "verify_failed",
  "source_rejected",
  "source_settle_unknown",
  "source_verify_unavailable",
  "source_paid_unsettled",
  "destination_rejected",
  "destination_pay_unknown",
  "paid_data_unavailable",
  "interrupted_at_restart",
  "purchase_count_limit",
  "per_purchase_limit",
  "bucket_limit",
  "bucket_not_allowed",
  "invalid_amount",
  "invalid_budget_limit",
  "approval_expired",
  "unsupported_response",
  "response_too_large",
  // 動的 MPP 送信の cap（`docs/dynamic-gas-fee-design.md` §3.4）。
  "destination_fee_cap_invalid",
  "destination_send_refused_before_dispatch",
  // 送信 adapter の未送出の理由（送信の設計 §4.5・§5。固定文字列で、上流の内容は含まない）。journal と状態の射影にそのまま残す。
  "destination_deadline",
  "destination_offer_changed",
  "destination_offer_not_allowed",
  "destination_challenge_unreadable",
  "destination_signer_network_mismatch",
  "destination_reservation_unsupported",
  "destination_ata_missing",
  "destination_blockhash_unavailable",
  "destination_blockhash_stale",
  "destination_memo_invalid",
  "destination_message_mismatch",
  "destination_message_collision",
  "destination_message_record_unavailable",
  "destination_not_signed",
  "destination_payload_mismatch",
  "destination_receipt_unverified",
  "destination_receipt_payer_mismatch",
  // 秘匿購入（`docs/zktls-router-design.md` §7.1。固定文字列で、credential・上流の値は含まない）。
  "private_capacity",
  "private_only_profile",
  "private_disabled",
  "private_unavailable",
  "attest_foreign",
  "private_inbound_identity_missing",
  "private_issuance_duplicate",
  "private_issuance_unknown",
  "private_issue_failed",
  "private_header_invalid",
  "private_credential_lifetime",
  "private_release_unknown",
  "private_verifier_unavailable",
  "private_handover_unknown",
  "private_session_timeout",
  "private_record_unknown",
  "private_attest_timeout",
  // proxy 型（増分 v1.5、要件 FR-X13）。
  "private_proxy_dial_refused",
  "private_proxy_dial_failed",
  "private_proxy_server_name_mismatch",
  "private_proxy_limit",
  "private_attest_invalid",
  "private_receipt_mismatch",
  "private_verify_timeout",
  "interrupted_before_release",
  "interrupted_before_handover",
  "interrupted_after_release",
  // 受信レール `subetha-exact`（`docs/subetha-exact-inbound-design.md` §4.6。固定文字列で、facilitator の文章・URL・token は含まない）。
  "source_offer_unavailable",
  "source_offer_refused",
  "source_release_refused",
  "source_release_unknown",
  "source_complete_unreported",
]);

/** adapter が返してよい preflight 理由。これ以外は固定コードに置き換える。 */
const SAFE_PREFLIGHT_REASONS: ReadonlySet<string> = new Set([
  "nonce_mismatch",
  "offer_expired",
  "offer_mismatch",
  "route_binding_mismatch",
  "credential_mismatch",
]);

/** 呼び出し側の可変入力からネストを含めて切り離す（以後の変更で束縛が動かない）。 */
function snapshotInput<T>(value: T): T {
  return structuredClone(value);
}

function safeReason(value: unknown, fallback: string): string {
  return typeof value === "string" && SAFE_REASONS.has(value) ? value : fallback;
}

/** 送信元の tag（`docs/hosted-exact-enable-design.md` §3）: 生の値を記録に残さないための短い hash。 */
export function sourceTagOf(source: string): string {
  return createHash("sha256").update(`x402e-src-v1\u0000${source}`).digest("hex").slice(0, 16);
}

/**
 * offer の上限の数に入る intent か（`docs/hosted-exact-enable-design.md` §2 の表）。入らないのは「Router はこの offer で settle を始めない」と確定したものだけ:
 * 承認の期限を過ぎた `created`、`settleStarted: false` の印のある `source_failed`。分からないもの（印の無い `source_failed`・`unknown`）は入る。
 * 外れることは未払いの証明ではない（Router の持ち出しが起こらないことだけを根拠にする）。
 */
export function countsTowardOfferCap(intent: Intent, nowMs: number): boolean {
  if (intent.status === "created") return !(intent.approvalDeadlineMs > 0 && nowMs >= intent.approvalDeadlineMs);
  if (intent.status === "source_failed") return intent.source.settleStarted !== false;
  return true;
}

/** 式の価格の route の、ある日（UTC）の件数に入る記録か（設計 §5。`countsTowardOfferCap` と合わせて使う）。時刻の信用できない記録はどの日にも入れる。 */
function countsTowardDay(intent: Intent, day: number): boolean {
  if (intent.pricingInvalid === true) return true;
  return intent.source.pricing !== undefined && utcDayOf(intent.source.pricing.issuedAtMs) === day;
}

/** 記録の価格と今の route の設定が合わず、支払いに使えないか（設計 §6）。 */
function pricingBlocks(intent: Intent, route: RouteConfig): boolean {
  if (intent.pricingInvalid === true) return true;
  const recorded = intent.source.pricing;
  if (route.pricing === undefined || recorded === undefined) return (route.pricing === undefined) !== (recorded === undefined);
  return BigInt(recorded.total) > BigInt(route.pricing.maxAmount);
}

/** 標準入口の quote か（offer の印。`created` の行に残るので再起動の後も同じ）。 */
function isStandardIntent(intent: Intent): boolean {
  return intent.source.offer.extra["entry"] === "x402";
}

/**
 * credential handover の口の注文か（`docs/credential-handover-design.md` §5.3 の「印」）: offer の印 `entry: "handover"`、または記録の `handover` 欄
 * （読めなかった欄を含む）。どれも `created` の行に残るので再起動の後も同じ。既存の口はこの注文を実行も再提示もしない。
 */
function isHandoverIntent(intent: Intent): boolean {
  return intent.source.offer.extra["entry"] === "handover" || intent.handover !== undefined || intent.handoverInvalid === true;
}

const lowerHex = (value: string): string => value.toLowerCase();
/** 10 進の正規形（先頭の 0 なし）。形は HTTP 層が確かめている。 */
const canonicalDecimal = (value: string): string => BigInt(value).toString(10);

/**
 * 標準入口の credential の同一性（設計 §4.3）: authorization の 6 項目と署名を正規化し、長さ付きで連結した sha256。base64 や JSON の項目の順序に依らない。
 */
export function standardCredentialDigest(presented: StandardPresented): string {
  const a = presented.authorization;
  const parts = [lowerHex(a.from), lowerHex(a.to), canonicalDecimal(a.value), canonicalDecimal(a.validAfter), canonicalDecimal(a.validBefore), lowerHex(a.nonce), lowerHex(presented.signature)];
  const hash = createHash("sha256");
  hash.update("x402e-cred-v1");
  for (const part of parts) hash.update(`\u0000${part.length}:${part}`);
  return hash.digest("hex");
}

/** 買い手が写した `accepted` の 8 項目が、保存済みの offer と一致するか（address だけ大小を無視）。 */
function standardAcceptedMatches(accepted: Readonly<Record<string, unknown>>, offer: InboundOffer): boolean {
  const extra = accepted["extra"];
  if (typeof extra !== "object" || extra === null || Array.isArray(extra)) return false;
  const e = extra as Record<string, unknown>;
  const sameAddress = (value: unknown, expected: string): boolean => typeof value === "string" && lowerHex(value) === lowerHex(expected);
  return (
    accepted["scheme"] === offer.scheme &&
    accepted["network"] === offer.network &&
    sameAddress(accepted["asset"], offer.asset) &&
    accepted["amount"] === offer.amount &&
    sameAddress(accepted["payTo"], offer.payTo) &&
    accepted["maxTimeoutSeconds"] === offer.maxTimeoutSeconds &&
    e["name"] === offer.extra["name"] &&
    e["version"] === offer.extra["version"]
  );
}

function outcomeOf(status: PublicStatus | "rejected", code?: string): PurchaseOutcome {
  return code === undefined ? { status } : { status, code };
}

export async function createRouterCore(options: RouterCoreOptions): Promise<RouterCore> {
  // 設定は起動時にスナップショットし、以後の呼び出し側の変更で束縛が動かないようにする。
  const config: RouterConfig = structuredClone(options.config);
  const journal: Journal | MainnetJournal = options.openJournal === undefined ? await openJournal({ journalPath: options.journalPath }) : await options.openJournal();
  let store: IntentStore;
  let budget: Budget | undefined;
  try {
    store = await IntentStore.load(journal);
    options.onStoreLoaded?.({ settledSourceTxRefs: store.settledSourceTxRefs, handoverRecipients: store.handoverRecipients() });
    // 静的の予算は、静的の道がある構成だけで作る（mainnet の形では作らない）。
    budget =
      options.staticPath === "absent"
        ? undefined
        : Budget.load(config.budget, journal, (paymentId, event, patch) => store.append(paymentId, event, patch));
  } catch (error) {
    // 初期化・replay が失敗したらロックと fd を解放してから投げ直す。
    await journal.close();
    throw error;
  }
  const now = options.now ?? (() => Date.now());
  // 既定の id は再起動でリセットされない（カウンタは履歴を上書きし得る）。
  const nextPaymentId = options.nextPaymentId ?? (() => randomUUID());

  /** credential handover（合成が渡したときだけ）。ほかの初期化より先: 受取先の検査と再起動の照合が、掃き出しと公開の前に済む。 */
  let handoverAttachment: HandoverAttachment | undefined;
  if (options.handover !== undefined) {
    try {
      handoverAttachment = await options.handover.attach({ journal, store, now, nextPaymentId });
    } catch (error) {
      await journal.close();
      throw error;
    }
  }

  /** 動的上流 URL（設定にあるときだけ）。控え・動的予算・門はここで持つ。 */
  let dynamicCore: DynamicCore | undefined;
  let privateCore: PrivateCore | undefined;
  let ledger: QuoteLedger | undefined;
  let sweepTimer: NodeJS.Timeout | undefined;
  if (config.dynamic !== undefined) {
    try {
      ledger = await QuoteLedger.open({
        dir: options.dynamic?.ledgerDir ?? join(dirname(options.journalPath), "dynamic-quotes"),
        now,
        retentionDays: config.dynamic.limits.ledgerRetentionDays,
        isPromoted: (quoteId) => store.byQuoteId(quoteId) !== undefined,
      });
      const dynamicBudget = Budget.loadDynamic(config.dynamic.budget, journal);
      const gate = options.dynamic?.gate ?? new DynamicGate({ limits: config.dynamic.limits, now });
      // 秘匿購入（設定と依存の両方があるときだけ）。dynamic core の受信レグに依存を渡す。
      if (config.private !== undefined && options.private !== undefined) {
        privateCore = createPrivateCore({
          config,
          store,
          ledger,
          gate,
          inbound: options.inbound,
          rails: options.private.rails,
          runner: options.private.runner,
          trust: options.private.trust,
          now,
          nextPaymentId,
          note: options.note,
          hooksForTest: options.private.hooksForTest,
          ...(options.private.workDir === undefined ? {} : { workDir: options.private.workDir }),
          ...(options.private.pinDestination === undefined ? {} : { pinDestination: options.private.pinDestination }),
        });
      }
      dynamicCore = createDynamicCore({
        config,
        store,
        ledger,
        budget: dynamicBudget,
        gate,
        inbound: options.inbound,
        outbound: options.outbound,
        now,
        nextPaymentId,
        note: options.note,
        balanceOf: options.balanceOf ?? options.dynamic?.balanceOf,
        deliver,
        ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
        ...(privateCore === undefined ? {} : { private: privateCore.dynamicDeps }),
      });
      // 期限切れの控えと古いファイルの定期的な削除（設計 §6.1）。
      const sweeping = ledger;
      sweepTimer = setInterval(() => sweeping.sweep(), 60 * 60 * 1000);
      sweepTimer.unref();
      // 秘匿購入の再構成（起動門の取り消し → 棚卸し → record の回収 → 掃除 → 容量）。公開の前に 1 回。
      await privateCore?.start();
    } catch (error) {
      await handoverAttachment?.close().catch(() => undefined);
      await ledger?.close();
      await journal.close();
      throw error;
    }
  }

  /** キー単位の直列化。同じ quote / 同じ購入の並行要求を重ねない。 */
  const locks = new Map<string, Promise<void>>();
  function withKey<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    const started = previous.then(run, run);
    const settled = started.then(
      () => undefined,
      () => undefined,
    );
    locks.set(key, settled);
    void settled.then(() => {
      if (locks.get(key) === settled) {
        locks.delete(key);
      }
    });
    return started;
  }

  async function quoteLocked(request: QuoteRequest): Promise<QuoteOutcome> {
    const route = resolveRoute(config, request.routeId);
    if (route === undefined) {
      return { ok: false, code: "unknown_route" };
    }

    // `(principal, requestId)` → `quoteId` は確定済みなら不変。
    const existingQuoteId = store.quoteIdFor(request.principalId, request.requestId);
    if (existingQuoteId !== undefined) {
      const existing = store.byQuoteId(existingQuoteId);
      if (existing === undefined) {
        return { ok: false, code: "quote_failed" };
      }
      // 動的 quote は冪等に再取得できない（持ち主の証明が要る）。
      // 標準入口の quote は文書を返さない（2 度見せない。設計 §6）。標準入口からの要求が既存の requestId に当たった場合も作らない。
      // credential handover の注文も文書を返さない（入口をまたがない。`docs/credential-handover-design.md` §5.3）。
      if (existing.routeId !== request.routeId || existing.dynamic !== undefined || existing.dynamicInvalid === true || isStandardIntent(existing) || isHandoverIntent(existing) || request.entry === "x402") {
        return { ok: false, code: "request_id_conflict" };
      }
      // 価格の記録が合わない `created` は再提示しない（設計 §6）。
      if (existing.status === "created" && pricingBlocks(existing, route)) return { ok: false, code: "quote_failed" };
      // `created` のままなら今までどおり同じ文書。離れた後は閉じた quote（FR-4.5: 同じ注文に新しい署名を求めない）。
      return existing.status === "created" ? { ok: true, ...quoteDocumentOf(existing) } : { ok: true, ...quoteDocumentOf(existing), closed: true, status: toPublicStatus(existing.status) };
    }
    if (dynamicCore?.requestInUse(request.principalId, request.requestId) === true) {
      return { ok: false, code: "request_id_conflict" };
    }

    /*
     * offer の上限（`docs/hosted-exact-enable-design.md` §2）: 新しい offer を出す前に、**await を挟まない 1 区間**で数えて予約する（両方の入口が同じ route の数を共有する）。
     * 既存の quote の再取得（上の分岐）は対象外。予約は発行が終わるまで持ち、その時点で intent が store にあれば数に入っている。
     */
    const cap = route.offerCap?.maxCommitted;
    const pricing = route.pricing;
    if (cap === undefined) {
      // 式の route は offer の上限が必須（設定の検査と同じ。core でも閉じる）。
      return pricing === undefined ? issueQuote(request, route) : { ok: false, code: "source_offer_unavailable", reason: "pricing_unavailable" };
    }
    // 予約の時刻（1 回だけ読む）。式の route では、この時刻の UTC の日に数え、記録にも残す（発行の途中で日が変わっても同じ日の 1 件。設計 §5）。
    const reservedAtMs = now();
    const issuingNow = issuing.get(route.routeId) ?? 0;
    // 進行中の購入（`created` のまま上流の照合などを待っている）は、承認の期限を過ぎても数に残す: その後に `source_pending` → `unknown` と進んでも、枠が二重に使われない。
    const committed = store.all().filter((intent) => intent.routeId === route.routeId && intent.dynamic === undefined && (countsTowardOfferCap(intent, now()) || activePurchases.has(intent.quoteId))).length;
    if (committed + issuingNow >= cap) return { ok: false, code: "source_offer_unavailable", reason: "offer_cap_reached" };
    const day = utcDayOf(reservedAtMs);
    const dayKey = `${route.routeId}\u0000${String(day)}`;
    if (pricing !== undefined) {
      const today = store.all().filter((intent) => intent.routeId === route.routeId && intent.dynamic === undefined && countsTowardDay(intent, day) && (countsTowardOfferCap(intent, reservedAtMs) || activePurchases.has(intent.quoteId))).length;
      const issuingToday = issuingByDay.get(dayKey) ?? 0;
      if (today + issuingToday >= pricing.maxPerDay) return { ok: false, code: "source_offer_unavailable", reason: "offer_daily_cap_reached" };
      issuingByDay.set(dayKey, issuingToday + 1);
    }
    issuing.set(route.routeId, issuingNow + 1);
    try {
      return await issueQuote(request, route, reservedAtMs);
    } finally {
      if (pricing !== undefined) {
        const leftToday = (issuingByDay.get(dayKey) ?? 1) - 1;
        if (leftToday <= 0) issuingByDay.delete(dayKey);
        else issuingByDay.set(dayKey, leftToday);
      }
      const left = (issuing.get(route.routeId) ?? 1) - 1;
      if (left <= 0) issuing.delete(route.routeId);
      else issuing.set(route.routeId, left);
    }
  }

  /** 式の価格を 1 回求め、core でも検査し直す（port の型を信用しない。設計 §4）。 */
  async function priceOf(routeId: string, pricing: ExactPricingConfig, upstreamAmount: string): Promise<{ readonly ok: true; readonly price: ExactPrice } | { readonly ok: false; readonly reason: ExactPriceFailure }> {
    if (options.exactPricing === undefined) return { ok: false, reason: "pricing_unavailable" };
    try {
      const answer = await options.exactPricing.price(routeId, pricing, upstreamAmount);
      if (answer.ok !== true) return { ok: false, reason: answer.reason === "pricing_over_limit" ? "pricing_over_limit" : "pricing_unavailable" };
      const { kind, upstream, settle, withdraw, take, share, total, costsAtMs } = answer.price;
      const price: ExactPrice = { kind, upstream, settle, withdraw, take, share, total, costsAtMs };
      return priceConsistent(price, upstreamAmount, pricing) ? { ok: true, price } : { ok: false, reason: "pricing_unavailable" };
    } catch {
      return { ok: false, reason: "pricing_unavailable" };
    }
  }

  /** 発行の途中の offer の数（route ごと。offer の上限の予約）。 */
  const issuing = new Map<string, number>();
  /** 発行の途中の offer の数（式の route・予約した UTC の日ごと。設計 §5）。 */
  const issuingByDay = new Map<string, number>();
  /** 実行の途中の静的購入の quoteId（offer の上限の数え方で、期限を過ぎた `created` を「進行中」として残すため）。 */
  const activePurchases = new Set<string>();
  /**
   * settle の前に終わったことの印（`docs/hosted-exact-enable-design.md` §2）。**`subetha-exact` の route の行にだけ**付ける（ほかの rail の journal の行は今までどおり）。
   */
  const preSettleMark = (intent: Intent): { readonly settleStarted?: false } => (resolveRoute(config, intent.routeId)?.sourceRail === "subetha-exact" ? { settleStarted: false } : {});

  async function issueQuote(request: QuoteRequest, route: NonNullable<ReturnType<typeof resolveRoute>>, reservedAtMs?: number): Promise<QuoteOutcome> {
    // 先に上流を quote（純粋読取・無課金）してから受信 offer を発行する。
    const offers = await options.outbound.readChallenge(route.routeId);
    const selectedOffer = selectOffer(offers, route);
    if (selectedOffer === undefined) {
      return { ok: false, code: "quote_failed", reason: "no_matching_offer" };
    }

    // 式の価格（`docs/exact-pricing-design.md` §4）: 注文を作る前に 1 回だけ決める。固定の route は設定の額のまま。
    let price: ExactPrice | undefined;
    if (route.pricing !== undefined) {
      const priced = await priceOf(route.routeId, route.pricing, selectedOffer.amount);
      if (!priced.ok || reservedAtMs === undefined) return { ok: false, code: "source_offer_unavailable", reason: priced.ok ? "pricing_unavailable" : priced.reason };
      price = priced.price;
    }
    const sourceAmount = price?.total ?? route.source.amount;

    let sourceOffer: InboundOffer;
    try {
      sourceOffer = await options.inbound.createOffer({
        routeId: route.routeId,
        amount: sourceAmount,
        asset: route.source.asset,
        network: route.source.network,
        routeBinding: routeBindingOf(route),
        nowMs: now(),
        // quote の要求の識別（`subetha-exact` が facilitator の注文の requester を決定的に導く。他の rail は読まない。設計 §4.1）。
        // 送信元の tag は `subetha-exact` の route にだけ渡す（ほかの rail に渡す値は今までどおり）。
        requester: { principalId: request.principalId, requestId: request.requestId, ...(route.sourceRail === "subetha-exact" ? { sourceTag: sourceTagOf(request.source ?? request.principalId) } : {}) },
        ...(request.entry === "x402" ? { entry: "x402" as const } : {}),
      });
    } catch (error) {
      // 受信 offer の発行の失敗（資金は動いていない。要件 FR-2.1）: 固定の code・detail だけを写す。型は信用せず、閉じた集合と有限の値で照合する
      // （集合に無い detail は落とし、code は 2 つのどちらか、`retryAfterMs` は正の整数で 1 時間まで）。ほかの例外は今までどおり上へ。
      if (error instanceof InboundOfferError) {
        const code = error.code === "source_offer_refused" ? "source_offer_refused" : "source_offer_unavailable";
        const detail: unknown = error.detail;
        const retry: unknown = error.retryAfterMs;
        return {
          ok: false,
          code,
          ...(typeof detail === "string" && OFFER_REFUSAL_DETAILS.has(detail) ? { reason: detail } : {}),
          ...(typeof retry === "number" && Number.isSafeInteger(retry) && retry > 0 ? { retryAfterMs: Math.min(retry, OFFER_RETRY_AFTER_MAX_MS) } : {}),
        };
      }
      throw error;
    }

    // 発行された offer が設定と食い違うなら quote を成立させない
    // （adapter の型シグネチャを信用せず、実際の値を照合する）。
    const expectedBinding = routeBindingOf(route);
    if (
      sourceOffer.amount !== sourceAmount ||
      sourceOffer.asset !== route.source.asset ||
      sourceOffer.network !== route.source.network ||
      sourceOffer.extra.routeBinding !== expectedBinding
    ) {
      return { ok: false, code: "source_terms_mismatch" };
    }

    // 承認期限は絶対時刻。TTL と発行 offer の失効の早い方で切る。
    const issuedAtMs = now();
    const offerExpiryMs = sourceOffer.extra.expiresAt * 1000;
    // 式の route では、予約の時刻から記録の検査の幅（§5）を越えない。
    const approvalDeadlineMs = Math.min(issuedAtMs + config.approvalTtlMs, offerExpiryMs, ...(price === undefined || reservedAtMs === undefined ? [] : [reservedAtMs + PRICING_ISSUE_WINDOW_MS]));

    // 「この offer への標準の署名が実行可能でいられる上限」（設計 §4.2。rail が持つときだけ `created` の行に写し、以後の開示は journal から出す）。
    const settleWindow = settleWindowOf(sourceOffer);
    const pricingRecord: ExactPriceRecord | undefined = price === undefined || reservedAtMs === undefined ? undefined : { ...price, issuedAtMs: reservedAtMs };
    const paymentId = nextPaymentId();
    try {
      await store.append(paymentId, "created", {
        quoteId: sourceOffer.extra.challengeNonce,
        routeId: route.routeId,
        principalId: request.principalId,
        requestId: request.requestId,
        source: {
          amount: sourceAmount,
          asset: route.source.asset,
          network: route.source.network,
          offer: sourceOffer,
          ...(pricingRecord === undefined ? {} : { pricing: pricingRecord }),
          ...(settleWindow === undefined ? {} : { settleWindow }),
        },
        destination: {
          quoted: selectedOffer.amount,
          asset: selectedOffer.asset,
          network: selectedOffer.network,
          selectedOffer,
        },
        quoteFingerprint: fingerprintOf(selectedOffer),
        // 設定側の指紋（FR-17）。purchase 時に再計算して照合する。
        routeFingerprint: fingerprintOf(authoritativeTermsOf(route)),
        ...(pricingRecord === undefined ? {} : { pricingFingerprint: pricingFingerprintOf(sourceOffer.extra.challengeNonce, pricingRecord) }),
        approvalDeadlineMs,
      });
    } catch (error) {
      if (error instanceof IntentCollisionError) {
        return { ok: false, code: error.code };
      }
      throw error;
    }

    const created = store.byPaymentId(paymentId);
    if (created === undefined || pricingBlocks(created, route)) {
      return { ok: false, code: "quote_failed" };
    }
    if (isStandardIntent(created)) indexStandard(created);
    return { ok: true, ...quoteDocumentOf(created) };
  }

  /**
   * 標準入口の `payTo`（小文字）→ quoteId（`docs/x402-standard-entry-design.md` §4.2）。`created` の行の offer から作るので、再起動の後は store から作り直す。
   * 同じ `payTo` に 2 つの quote が現れたら null（曖昧。以後どちらも引かない = fail closed）。
   */
  const standardByPayTo = new Map<string, string | null>();
  function indexStandard(intent: Intent): void {
    const key = lowerHex(intent.source.offer.payTo);
    const known = standardByPayTo.get(key);
    if (known === undefined) standardByPayTo.set(key, intent.quoteId);
    else if (known !== intent.quoteId) standardByPayTo.set(key, null);
  }
  for (const intent of store.all()) if (isStandardIntent(intent)) indexStandard(intent);

  /** 標準入口の購入（quoteId の鍵の中。設計 §4.2〜§4.5）。 */
  async function purchaseStandardLocked(quoteId: string, input: { readonly principalId: string; readonly routeId: string; readonly presented: StandardPresented }): Promise<StandardPurchaseOutcome> {
    // 鍵の中で読み直す（鍵の前の写しで判断しない）。
    const intent = store.byQuoteId(quoteId);
    if (intent === undefined || !isStandardIntent(intent) || isHandoverIntent(intent) || intent.dynamic !== undefined || intent.dynamicInvalid === true || intent.principalId !== input.principalId || intent.routeId !== input.routeId) {
      return { kind: "not_found" };
    }
    const offer = intent.source.offer;
    const presented = input.presented;
    const digest = standardCredentialDigest(presented);
    const credential: PaymentCredential = {
      x402Version: 2,
      accepted: offer,
      payload: { challengeNonce: offer.extra.challengeNonce, authorization: { ...presented.authorization }, signature: presented.signature },
    };
    const bound = intent.boundCredential;
    if (bound !== undefined) {
      // 同じ credential かどうかを、時刻の検査より先に決める（期限を過ぎた再送でも記録を読める）。違う credential は facilitator に送らない。
      if (bound.digest === undefined || bound.digest !== digest) return { kind: "conflict", paymentId: intent.paymentId };
    } else {
      // (a) 署名が本物か（facilitator を呼ばない）。本物でなければ期限も示さない。
      let genuine = false;
      try {
        genuine = typeof options.inbound.checkSignature === "function" && (await options.inbound.checkSignature(offer, credential)) === true;
      } catch {
        genuine = false;
      }
      if (!genuine) return { kind: "not_accepted", paymentId: intent.paymentId };
      const validBefore = Number(canonicalDecimal(presented.authorization.validBefore));
      const refused: StandardPurchaseOutcome = { kind: "not_accepted", paymentId: intent.paymentId, ...(Number.isSafeInteger(validBefore) && validBefore > 0 ? { presentedValidBefore: validBefore } : {}) };
      if (!Number.isSafeInteger(validBefore) || validBefore <= 0) return refused;
      // (b) 受け付けられるか: 写しの 8 項目、rail の同期の検査（`validBefore ≤ 注文の期限` を含む）。
      if (!standardAcceptedMatches(presented.accepted, offer)) return refused;
      if (typeof options.inbound.preflight !== "function" || !options.inbound.preflight(offer, credential, now()).ok) return refused;
      // (c) 受付の期限と設定の変更（今の購入と同じ判定）。
      const currentRoute = resolveRoute(config, intent.routeId);
      if (currentRoute === undefined || intent.routeFingerprint !== fingerprintOf(authoritativeTermsOf(currentRoute)) || pricingBlocks(intent, currentRoute)) return refused;
      if (intent.approvalDeadlineMs <= 0 || now() >= intent.approvalDeadlineMs) return refused;
      // 結び付け: 外への呼び出しの前に永続にする。鍵の中なので、同時に届いた credential のうち結び付くのは 1 つ。
      await store.append(intent.paymentId, "source_credential_bound", { digest, payer: presented.authorization.from, validBefore });
      if (store.byQuoteId(quoteId)?.boundCredential?.digest !== digest) throw new Error("standard entry: credential binding was not recorded");
      await stop("after_credential_bound", intent.paymentId);
    }
    const payer = store.byQuoteId(quoteId)?.boundCredential?.payer;
    const withPayer = (outcome: PurchaseOutcome): StandardPurchaseOutcome => ({ kind: "outcome", outcome, ...(payer === undefined ? {} : { payer }) });
    const current = store.byQuoteId(quoteId);
    if (current === undefined) return { kind: "not_found" };
    // 既に実行が始まった購入は今の状態を返す（facilitator を呼ばない。期限も見ない）。
    if (current.status !== "created") return withPayer(withDisclosure(currentOutcome(current)));
    const outcome = await purchaseLocked({ principalId: input.principalId, requestId: current.requestId, quoteId, routeId: input.routeId, approval: quoteId, credential, entry: "x402" });
    /*
     * 結び付けた後に行を書かずに戻る拒否を残さない（設計 §4.4 の 5）: store から読み直して `created` のままなら、Router は verify も settle も送っていない
     * （`source_pending` は verify の前に書く）。`source_failed not_sent` で終わらせ、以後の再送は記録を返す。外で払われていないことの証明ではない（開示は残る）。
     */
    const after = store.byQuoteId(quoteId);
    if (after !== undefined && after.status === "created") {
      const reason = typeof outcome.code === "string" && /^[a-z_]{1,64}$/.test(outcome.code) ? outcome.code : "not_started";
      await store.append(after.paymentId, "source_failed", { ...preSettleMark(after), outcome: "not_sent", reason });
      const recorded = store.byQuoteId(quoteId);
      return withPayer(withDisclosure(recorded === undefined ? outcome : currentOutcome(recorded)));
    }
    return withPayer(outcome);
  }

  /** rail の同期の問い合わせ（method が無い・結果が正の整数でない → 欄なし。設計 §2 の core の契約）。 */
  function settleWindowOf(offer: InboundOffer): number | undefined {
    if (typeof options.inbound.settleWindowOf !== "function") return undefined;
    let value: unknown;
    try {
      value = options.inbound.settleWindowOf(offer);
    } catch {
      return undefined;
    }
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }

  /** 試験の停止点（設計 §4.6）。実入口は渡さない。 */
  const stop = async (point: CoreStopPoint, paymentId: string): Promise<void> => {
    await options.hooksForTest?.stop?.(point, paymentId);
  };

  /** purchase の応答に「払われたかもしれない」の欄を足す（`disclosureOf` の優先と範囲。応答の status・code は変えない。journal に無い intent はそのまま）。 */
  function withDisclosure<T extends PurchaseOutcome>(outcome: T): T {
    if (outcome.paymentId === undefined) return outcome;
    const intent = store.byPaymentId(outcome.paymentId);
    const disclosure = intent === undefined ? {} : disclosureOf(intent);
    return disclosure.mayStillSettleUntil === undefined ? outcome : { ...outcome, ...disclosure };
  }

  async function purchaseLocked(request: PurchaseRequest): Promise<PurchaseOutcome> {
    return withDisclosure(await purchaseLockedCore(request));
  }

  async function purchaseLockedCore(request: PurchaseRequest): Promise<PurchaseOutcome> {
    const intent = store.byQuoteId(request.quoteId);
    if (intent === undefined) {
      return outcomeOf("rejected", "unknown_quote");
    }
    // 購入の全体の診断の scope（§12.6）。sink が無ければ scope を作らずそのまま動かす。
    activePurchases.add(intent.quoteId);
    try {
      return await withPurchaseDiagnostics(options.diagnostics, { paymentId: intent.paymentId, quoteId: intent.quoteId, routeId: intent.routeId, promoted: true }, (diag) =>
        purchaseStatic(intent, request, diag),
      );
    } finally {
      activePurchases.delete(intent.quoteId);
    }
  }

  async function purchaseStatic(intent: Intent, request: PurchaseRequest, diag: PurchaseDiagnostics): Promise<PurchaseOutcome> {
    // 動的の intent は静的の流れで実行しない（持ち主の証明・昇格の規則が違う）。
    if (intent.dynamic !== undefined || intent.dynamicInvalid === true) {
      return outcomeOf("rejected", "unknown_quote");
    }
    // credential handover の注文は既存の口で実行しない（`docs/credential-handover-design.md` §5.3）。外への呼び出しより前、状態も返さない。
    if (isHandoverIntent(intent)) {
      return outcomeOf("rejected", "unknown_quote");
    }
    // 入口をまたがない（`docs/x402-standard-entry-design.md` §6）: 標準入口の quote は標準入口からだけ、それ以外の quote は今までの入口からだけ。
    // 下の「今の状態を返す」近道より前に置く（R3・MCP から標準入口の購入の状態も読ませない）。
    if (isStandardIntent(intent) !== (request.entry === "x402")) {
      return outcomeOf("rejected", "unknown_quote");
    }
    // 所有 principal 以外は開始も参照もできない。
    if (intent.principalId !== request.principalId) {
      return outcomeOf("rejected", "not_owner");
    }
    // R3 のパスが別経路を指していたら、その quote の経路を実行しない
    // （既存ライフサイクルの現在状態も返さない）。
    if (request.routeId !== undefined && request.routeId !== intent.routeId) {
      return outcomeOf("rejected", "route_mismatch");
    }
    // 別 requestId から同じ quote を買い直させない。
    if (intent.requestId !== request.requestId) {
      return outcomeOf("rejected", "request_id_conflict");
    }
    // 既存ライフサイクルがあれば新規購入を開始せず現在状態を返す。
    if (intent.status !== "created") {
      return currentOutcome(intent);
    }
    if (request.approval !== intent.quoteId) {
      return { paymentId: intent.paymentId, status: "rejected", code: "approval_required" };
    }
    /**
     * **設定変更の検出（FR-17）。** 送金前・credential を触る前・上流へ出る前に行う。
     *
     * 既存の照合（`readAndMatchDestination`）は **journal 保存済みの offer** を基準にするので、
     * 運用者が設定の `payTo` を変えても**旧受取先に払えてしまう**。ここで塞ぐ。
     *
     * 公開する理由は既存の `quote_changed` に寄せる（設定が変わったのか上流が変わったのかを
     * 外に出さない）。運用者向けには固定文をログに出す——値・URL・ホスト名は出さない。
     */
    const currentRoute = resolveRoute(config, intent.routeId);
    /**
     * 拒否の判定は**1 本の不等号**で足りる:
     * - 設定が変わった    → 指紋が合わない
     * - legacy（欄なし）  → `undefined !== "sha256:…"` は真
     * - 壊れた値          → store が `undefined` にするので上と同じ
     *
     * 明示的な分岐を重ねないのは、**二重に書くと片方を消してもテストが落ちず、
     * 何がこの性質を守っているのか追えなくなる**ため（sabotage 検証で発見）。
     * `routeFingerprintInvalid` は**判定には使わず、診断の区別だけに使う**。
     */
    const routeMismatch =
      currentRoute === undefined ||
      intent.routeFingerprint !== fingerprintOf(authoritativeTermsOf(currentRoute)) ||
      pricingBlocks(intent, currentRoute);
    if (routeMismatch) {
      const why =
        currentRoute === undefined
          ? "route removed"
          : intent.routeFingerprintInvalid === true
            ? "unreadable quote fingerprint"
            : intent.routeFingerprint === undefined
              ? "quote predates this check"
              : pricingBlocks(intent, currentRoute)
                ? "recorded price does not match the route"
                : "route configuration changed";
      // 固定文のみ。値・URL・ホスト名は出さない（`docs/DEPLOY.md` の方針）。
      options.note?.(`route configuration mismatch (routeId=${intent.routeId}, why=${why})`);
      return {
        paymentId: intent.paymentId,
        status: "awaiting_payment",
        code: "quote_changed",
      };
    }
    // 承認期限は quote 時に確定して journal に載せた絶対時刻。期限と等しい時刻は期限切れ。
    if (intent.approvalDeadlineMs <= 0 || now() >= intent.approvalDeadlineMs) {
      return { paymentId: intent.paymentId, status: "rejected", code: "approval_expired" };
    }
    // 以降はこの不変スナップショットだけを使う（preflight・verify・settle で同一の値）。
    const credential = request.credential;
    // 資格情報なしでは孤児レコードを作らない（journal に何も書かない）。
    if (credential === undefined) {
      return {
        paymentId: intent.paymentId,
        status: toPublicStatus(intent.status),
        code: "payment_required",
      };
    }
    // preflight を持たない adapter では有料ライフサイクルを開始しない。
    if (typeof options.inbound.preflight !== "function") {
      return { paymentId: intent.paymentId, status: "rejected", code: "preflight_unavailable" };
    }
    const preflight = options.inbound.preflight(intent.source.offer, credential, now());
    if (!preflight.ok) {
      // 任意文字列（URL・トークンを含み得る）をそのまま公開しない。
      const code =
        typeof preflight.reason === "string" && SAFE_PREFLIGHT_REASONS.has(preflight.reason)
          ? preflight.reason
          : "preflight_failed";
      return { paymentId: intent.paymentId, status: "rejected", code };
    }

    // 受信 settle の前に上流の現在の offer を読み直して照合する（未課金）。
    // 読み直せない場合もどちらのレグも開始しない。例外の文字列は記録しない
    // （上流 URL・トークン・内部ホスト名が混ざり得るため固定の理由コードだけ残す）。
    /*
     * 「払われたかもしれない」の上限（設計 §4.2 (i′)）: 手元の署名の検査より前に書く終端の行には quote のときの上限を、検査の後の行には正確な `validBefore` を写す。
     * 持たない rail では `undefined` で、行は今までどおり。
     */
    const window = intent.source.settleWindow;
    const windowPatch = window === undefined ? {} : { mayStillSettleUntil: window };
    let stillOffered: boolean;
    try {
      stillOffered = await readAndMatchDestination(intent);
    } catch {
      await store.append(intent.paymentId, "source_failed", { ...preSettleMark(intent),
        outcome: "not_sent",
        reason: "offer_unavailable",
        ...windowPatch,
      });
      return {
        paymentId: intent.paymentId,
        status: "awaiting_payment",
        code: "offer_unavailable",
      };
    }
    if (!stillOffered) {
      await store.append(intent.paymentId, "source_failed", { ...preSettleMark(intent),
        outcome: "not_sent",
        reason: "offer_changed",
        ...windowPatch,
      });
      return { paymentId: intent.paymentId, status: "awaiting_payment", code: "offer_changed" };
    }

    // 残高の事前確認（静的。送信の設計 §2.6、D-15）: 受信の verify の**前**なので資金は動いていない。
    // rail が検査を持たなければ `undefined` で通す。throw・形違い・不足は止める（journal に `source_pending` を書かない）。
    const balanceOf = options.balanceOf ?? options.dynamic?.balanceOf;
    if (balanceOf !== undefined) {
      let enough: boolean;
      try {
        const balance = await balanceOf(intent.routeId, intent.destination.asset);
        enough = balance === undefined ? true : typeof balance === "bigint" && balance >= BigInt(intent.destination.quoted);
      } catch {
        enough = false;
      }
      if (!enough) {
        await store.append(intent.paymentId, "source_failed", { ...preSettleMark(intent), outcome: "not_sent", reason: "operator_funds_unavailable", ...windowPatch });
        return { paymentId: intent.paymentId, status: "awaiting_payment", code: "operator_funds_unavailable" };
      }
    }

    await store.append(intent.paymentId, "source_pending", {});

    let verified: InboundVerifyResult;
    const verifyStartedAt = diag.start();
    try {
      verified = await diag.stage({ promoted: true }, () => options.inbound.verify(intent.source.offer, credential, { routeId: intent.routeId }));
    } catch (error) {
      // 受信レールの応答が取れない以上、課金有無を証明できない。
      await store.append(intent.paymentId, "unknown", {
        outcome: "none",
        reason: "source_verify_unavailable",
        ...windowPatch,
      });
      const elapsedMs = diag.elapsedSince(verifyStartedAt);
      diag.note(() => ({ stage: "source_verify", outcome: "threw", transport: classifyTransportError(error), code: "source_verify_unavailable", ...(elapsedMs === undefined ? {} : { elapsedMs }) }));
      return {
        paymentId: intent.paymentId,
        status: "unknown",
        terminalReason: "source_verify_unavailable",
      };
    }
    const verifyElapsedMs = diag.elapsedSince(verifyStartedAt);
    // 手元の検査の後の正確な上限（設計 §4.2 (ii)）。adapter が返さなければ quote のときの上限（持たない rail では欄なし）。実行時に形を見る。
    const preciseRaw = verified !== null && typeof verified === "object" ? verified.mayStillSettleUntil : undefined;
    const precise = typeof preciseRaw === "number" && Number.isSafeInteger(preciseRaw) && preciseRaw > 0 ? preciseRaw : window;
    const precisePatch = precise === undefined ? {} : { mayStillSettleUntil: precise };
    if (verified === null || typeof verified !== "object" || verified.isValid !== true) {
      await store.append(intent.paymentId, "source_failed", { ...preSettleMark(intent),
        outcome: "rejected",
        reason: "verify_failed",
        ...precisePatch,
      });
      diag.note(() => ({ stage: "source_verify", outcome: "invalid", code: "verify_failed", ...(verifyElapsedMs === undefined ? {} : { elapsedMs: verifyElapsedMs }) }));
      return { paymentId: intent.paymentId, status: "awaiting_payment", code: "verify_failed" };
    }
    // verify の成立の記録も控えるだけ（push は購入の終わり = 下の期限の判定の後。§12.3）。
    diag.note(() => ({ stage: "source_verify", outcome: "valid", ...(verifyElapsedMs === undefined ? {} : { elapsedMs: verifyElapsedMs }) }));

    /**
     * verify が通った credential の資金が**既に動いている**か（adapter の `fundsMoved`、無ければ offer の `fundsMoveOnCredential`）。
     * 動いているなら、ここから settle までの失敗（期限・予約）を `not_sent` = 未払いの公言にしない: 耐久的な `unknown`（`source_paid_unsettled`）。
     */
    const fundsMoved = verified.fundsMoved ?? intent.source.offer.extra["fundsMoveOnCredential"] === true;
    const paidButUnsettled = async (): Promise<PurchaseOutcome> => {
      await store.append(intent.paymentId, "unknown", { outcome: "none", reason: "source_paid_unsettled", ...precisePatch });
      return { paymentId: intent.paymentId, status: "unknown", terminalReason: "source_paid_unsettled" };
    };

    // verify 中に時間が経っていても止められるよう、settle 直前に期限を再検査する。
    const beforeSettleMs = now();
    if (
      beforeSettleMs >= intent.approvalDeadlineMs ||
      beforeSettleMs >= intent.source.offer.extra.expiresAt * 1000
    ) {
      if (fundsMoved) return paidButUnsettled();
      await store.append(intent.paymentId, "source_failed", { ...preSettleMark(intent),
        outcome: "not_sent",
        reason: "approval_expired",
        ...precisePatch,
      });
      return {
        paymentId: intent.paymentId,
        status: "awaiting_payment",
        code: "approval_expired",
      };
    }

    /**
     * 予算予約が成立しない限り受信 settle を開始しない。
     *
     * **予約は verify が成立した後、settle の直前に行う。** 予約は通算で回復しないので、
     * verify より前に置くと、**署名の無効な credential を出すだけで**（preflight は呼び出し側が
     * 写せる項目しか見ない）誰でも払わずに枠を使い切れる。settle を呼び得る経路は必ずここを
     * 通るので、「settle されたのに予約が無い」状態は作らない。期限の再検査より後に置くのは、
     * 期限切れで終わる試行にも枠を使わせないため。
     */
    // 静的の道の無い構成（mainnet の形）: 予算が無いので予約は成立しない（settle を呼ばない）。
    const reservation = budget === undefined ? { ok: false as const, reason: "static_path_absent" } : await budget.reserve({
      paymentId: intent.paymentId,
      source: {
        network: intent.source.network,
        asset: intent.source.asset,
        amount: intent.source.amount,
      },
      destination: {
        network: intent.destination.network,
        asset: intent.destination.asset,
        amount: intent.destination.quoted,
      },
    });
    if (!reservation.ok) {
      if (fundsMoved) return paidButUnsettled();
      await store.append(intent.paymentId, "source_failed", { ...preSettleMark(intent),
        outcome: "not_sent",
        reason: reservation.reason,
        ...precisePatch,
      });
      return { paymentId: intent.paymentId, status: "awaiting_payment", code: reservation.reason };
    }
    /**
     * 予約の追記（journal への待ち）の後、settle を呼ぶ**直前**にもう一度期限を見る。予約の追記が長く止まった purchase を期限の後に
     * settle へ進めない（受信 adapter は verify の証拠を offer の期限 + 猶予まで保持する: `docs/mpp-solana-design.md` §3.5。settle が期限の前にしか
     * 呼ばれないことが、その保持の根拠）。予約は戻さない（通算で回復しない: ここで止まる試行は予約を使い切ったまま終わる。保守的な側）。
     */
    const settleAtMs = now();
    if (settleAtMs >= intent.approvalDeadlineMs || settleAtMs >= intent.source.offer.extra.expiresAt * 1000) {
      if (fundsMoved) return paidButUnsettled();
      await store.append(intent.paymentId, "source_failed", { ...preSettleMark(intent), outcome: "not_sent", reason: "approval_expired", ...precisePatch });
      return { paymentId: intent.paymentId, status: "awaiting_payment", code: "approval_expired" };
    }
    await stop("before_source_settle", intent.paymentId);

    // 宣言型ではなく実際の値として扱う（相手の振る舞いは型では保証されない）。
    let settled: unknown;
    const settleStartedAt = diag.start();
    try {
      settled = await diag.stage({ promoted: true }, () => options.inbound.settle(intent.source.offer, credential, { routeId: intent.routeId }));
    } catch (error) {
      // 例外・タイムアウトは必ず `unknown`。自動再 settle はしない。
      await store.append(intent.paymentId, "unknown", {
        outcome: "none",
        reason: "source_settle_unknown",
        ...precisePatch,
      });
      const elapsedMs = diag.elapsedSince(settleStartedAt);
      diag.note(() => ({ stage: "source_settle", outcome: "threw", transport: classifyTransportError(error), code: "source_settle_unknown", ...(elapsedMs === undefined ? {} : { elapsedMs }) }));
      return {
        paymentId: intent.paymentId,
        status: "unknown",
        terminalReason: "source_settle_unknown",
      };
    }
    const settleElapsedMs = diag.elapsedSince(settleStartedAt);
    const settleNote = (outcome: "settled" | "rejected" | "unknown", code?: string): void =>
      diag.note(() => ({ stage: "source_settle", outcome, ...(code === undefined ? {} : { code }), ...(settleElapsedMs === undefined ? {} : { elapsedMs: settleElapsedMs }) }));
    // 応答は実行時に検査する（TypeScript の型は相手の振る舞いを保証しない）。
    const outcome = isRecord(settled) ? settled["outcome"] : undefined;
    if (outcome === "rejected") {
      await store.append(intent.paymentId, "source_failed", {
        outcome: "rejected",
        reason: safeReason(isRecord(settled) ? settled["reason"] : undefined, "source_rejected"),
        ...precisePatch,
      });
      // 返す code は今までどおり append の後にもう一度読んだ値（読む回数・順序は変えない）。診断はその local だけを読む（adapter の値を読み足さない）。
      const rejectedCode = safeReason(isRecord(settled) ? settled["reason"] : undefined, "source_rejected");
      settleNote("rejected", rejectedCode);
      return {
        paymentId: intent.paymentId,
        status: "awaiting_payment",
        code: rejectedCode,
      };
    }
    const txRef = isRecord(settled) ? settled["txRef"] : undefined;
    if (outcome === "settled" && typeof txRef === "string" && txRef !== "") {
      try {
        await store.append(intent.paymentId, "source_settled", { txRef, ...refundSettlePatch(settled) });
      } catch {
        /**
         * 受信は chain 上で settle 済みだが記録できなかった（journal はその後使えない）。別の行を書こうとせず `unknown` を返し、送信は始めない
         * （要件 FR-48 の表。`docs/mpp-solana-design.md` §2.3）。memory の intent は `source_pending` のまま: 再提示は現在の終端、再起動では行の有無で
         * `unknown`（行なし）か `paid_undelivered`（append は成功し fsync だけ失敗 = 行あり）。どちらも再送しない。
         */
        options.note?.(`source_settled could not be journaled (paymentId=${intent.paymentId}); answering unknown`);
        settleNote("settled", "source_settle_unknown");
        return { paymentId: intent.paymentId, status: "unknown", terminalReason: "source_settle_unknown" };
      }
      settleNote("settled");
      return deliver(intent.paymentId, diag);
    }

    // `unknown`・契約にない outcome・証跡のない `settled` は一律 `unknown`。
    // 送信レグは開始せず、自動再 settle もしない。
    await store.append(intent.paymentId, "unknown", {
      outcome: "none",
      reason: "source_settle_unknown",
      ...precisePatch,
    });
    settleNote("unknown", "source_settle_unknown");
    return {
      paymentId: intent.paymentId,
      status: "unknown",
      terminalReason: "source_settle_unknown",
    };
  }

  /** 受信成立後の送信レグ。write-ahead 予約を fsync してから送出する。 */
  async function deliver(paymentId: string, diag: PurchaseDiagnostics = DISABLED_PURCHASE_DIAGNOSTICS): Promise<PurchaseOutcome> {
    const intent = store.byPaymentId(paymentId);
    if (intent === undefined) {
      return outcomeOf("rejected", "unknown_payment");
    }
    /** 送信の段の記録（`dest_outcome`。§4.1）。控えるだけで、push は購入の終わり。 */
    const destNote = (outcome: "paid" | "paid_no_data" | "not_sent" | "rejected" | "unknown" | "threw", code: string | undefined, extra: { readonly attempt?: number; readonly elapsedMs?: number | undefined; readonly error?: unknown } = {}): void =>
      diag.note(() => ({
        stage: "dest_outcome",
        outcome,
        // 送信は受信が成立した後だけ（動的でも昇格の後）。push は購入の scope（動的の昇格の前の値）で行うので、欄で明示する。
        promoted: true,
        ...(code === undefined ? {} : { code }),
        ...(extra.attempt === undefined ? {} : { attempt: extra.attempt }),
        ...(outcome === "threw" ? { transport: classifyTransportError(extra.error) } : {}),
        ...(extra.elapsedMs === undefined ? {} : { elapsedMs: extra.elapsedMs }),
      }));

    // 送金直前にもう一度上流の現在の challenge を読み直す（手順 4 の後に起きた
    // 変更へのレース対策）。ここで外れたら署名も送信もしない。受信レグは成立済みな
    // ので終了状態は `paid_undelivered`（理由 `quote_changed`）で、再課金も再購入もしない。
    // 動的の intent で上流が読めない形なら、送信しない（読めない値で払わない）。秘匿購入の intent は静的・動的の送信レグに**決して**流さない
    // （dispatch は privateCore へ渡す。ここに届くのは到達し得ない経路。未発行なので `paid_undelivered`）。
    // 返金の保留（`docs/refund-design.md` §6.3）: この受信の支払いに返金の予定・送金済みがあれば、release・読み直し・送信のどれにも進まない。
    if (store.refundHeldPayment(paymentId)) {
      await store.append(paymentId, "paid_undelivered", { outcome: "not_sent", reason: "refund_hold" });
      destNote("not_sent", "refund_hold");
      return { paymentId, status: "paid_data_unavailable", terminalReason: "refund_hold" };
    }
    if (intent.dynamicInvalid === true || intent.dynamicCapInvalid === true || intent.private !== undefined || intent.privateInvalid === true || intent.pricingInvalid === true) {
      await store.append(paymentId, "paid_undelivered", { outcome: "not_sent", reason: "quote_changed" });
      destNote("not_sent", "quote_changed");
      return { paymentId, status: "paid_data_unavailable", terminalReason: "quote_changed" };
    }
    /*
     * facilitator の release（`docs/subetha-exact-inbound-design.md` §4.4、要件 FR-5）: settle の後・上流への支払いの前に 1 回。method を持たない rail（既存の 3 つ）と
     * wrapper の `none`（下の rail が持たない）は今までどおり送信へ。`released` だけが送信へ進み、`refused`・`unknown`・契約にない形は送信しない終端
     * （受信は成立済みなので `paid_undelivered`）。`withKey("purchase\0quoteId")` の中で 1 回だけ。再起動の後は `deliver` に戻らない（FR-7）。
     */
    if (intent.status === "source_settled" && intent.source.release === undefined && typeof options.inbound.release === "function") {
      await stop("after_source_settled", paymentId);
      let result: unknown;
      try {
        result = await options.inbound.release(intent.source.offer, { routeId: intent.routeId, deadlineMs: intent.approvalDeadlineMs, ...(intent.source.txRef === undefined ? {} : { sourceTxRef: intent.source.txRef }) });
      } catch {
        result = { outcome: "unknown", reason: "source_release_unknown" };
      }
      const releaseOutcome = isRecord(result) ? result["outcome"] : undefined;
      const deliveryKey = isRecord(result) ? result["deliveryKey"] : undefined;
      const releaseTxRef = isRecord(result) ? result["txRef"] : undefined;
      const eventId = isRecord(result) ? result["eventId"] : undefined;
      if (releaseOutcome === "none") {
        // wrapper: この rail は release を持たない。
      } else if (
        releaseOutcome === "released" &&
        typeof deliveryKey === "string" && deliveryKey !== "" &&
        typeof releaseTxRef === "string" && releaseTxRef === intent.source.txRef &&
        typeof eventId === "string" && eventId !== ""
      ) {
        await store.append(paymentId, "source_released", { deliveryKey, txRef: releaseTxRef, eventId });
        await stop("after_source_released", paymentId);
      } else {
        const reason = releaseOutcome === "refused" ? "source_release_refused" : "source_release_unknown";
        await store.append(paymentId, "paid_undelivered", { outcome: "not_sent", reason });
        destNote("not_sent", reason);
        await reportComplete(paymentId);
        return { paymentId, status: "paid_data_unavailable", terminalReason: reason };
      }
    }
    let stillOffered: boolean;
    try {
      stillOffered = await readAndMatchDestination(intent);
    } catch {
      // 受信は成立済み・送信は未実行。再送も再購入もしない終端として確定する。
      await store.append(paymentId, "paid_undelivered", {
        outcome: "not_sent",
        reason: "offer_unavailable",
      });
      destNote("not_sent", "offer_unavailable");
      await reportComplete(paymentId);
      return { paymentId, status: "paid_data_unavailable", terminalReason: "offer_unavailable" };
    }
    if (!stillOffered) {
      await store.append(paymentId, "paid_undelivered", {
        outcome: "not_sent",
        reason: "quote_changed",
      });
      destNote("not_sent", "quote_changed");
      await reportComplete(paymentId);
      return { paymentId, status: "paid_data_unavailable", terminalReason: "quote_changed" };
    }

    const attempt = intent.destination.attempt + 1;
    try {
      await store.append(paymentId, "destination_pending", { attempt });
    } catch (error) {
      // 返金の保留（`docs/refund-design.md` §6.3）: 最初の検査の後に返金の予定が書かれた。store が行を拒んだので、送信に進まずに終端にする。
      if (!(error instanceof RefundHoldError)) throw error;
      await store.append(paymentId, "paid_undelivered", { outcome: "not_sent", reason: "refund_hold" });
      destNote("not_sent", "refund_hold");
      await reportComplete(paymentId);
      return { paymentId, status: "paid_data_unavailable", terminalReason: "refund_hold" };
    }

    // 宣言型ではなく実際の値として扱う。
    let result: unknown;
    const payStartedAt = diag.start();
    try {
      result = await diag.stage({ attempt, promoted: true }, () => options.outbound.pay({
        routeId: intent.routeId,
        offer: intent.destination.selectedOffer,
        paymentId,
        attempt,
        // 承認の期限（送信の設計 §2.4、FR-36）と、署名する message の hash の予約（§2.5、FR-37）。
        deadlineMs: intent.approvalDeadlineMs,
        reserveMessage: (messageHash) => store.reserveMessage(paymentId, messageHash),
        // 上流用の署名の記録（`docs/refund-design.md` §4）: x402（EVM）の rail は署名器へ渡す直前にこれを呼び、書けなければ署名しない。
        recordAuthorization: (sent) => store.recordDestinationAuthorization(paymentId, sent, attempt),
        ...(intent.upstream === undefined ? {} : { target: upstreamTargetOf(intent.upstream) }),
        // 動的 MPP 送信: quote が決めた署名時の上限（cap）。adapter は無ければ送らない。
        ...(intent.dynamic?.pricing.maxFee === undefined ? {} : { maxFee: intent.dynamic.pricing.maxFee }),
      }));
    } catch (error) {
      // 送金有無が不明。例外文字列は残さず固定の理由コードだけ記録する。
      await store.append(paymentId, "unknown", {
        outcome: "unknown",
        reason: "destination_pay_unknown",
      });
      destNote("threw", "destination_pay_unknown", { attempt, elapsedMs: diag.elapsedSince(payStartedAt), error });
      return { paymentId, status: "unknown", terminalReason: "destination_pay_unknown" };
    }
    const payElapsedMs = diag.elapsedSince(payStartedAt);

    // `null` / `undefined` / 契約にない形も含めて、参照する前に形を検査する。
    const unknownDestination = async (reason: string): Promise<PurchaseOutcome> => {
      await store.append(paymentId, "unknown", { outcome: "unknown", reason });
      destNote("unknown", reason, { attempt, elapsedMs: payElapsedMs });
      return { paymentId, status: "unknown", terminalReason: reason };
    };
    if (!isRecord(result)) {
      return unknownDestination("destination_pay_unknown");
    }

    const receiptRef = result["receiptRef"];
    switch (result["outcome"]) {
      case "paid": {
        const contentType = result["contentType"];
        if (typeof contentType !== "string" || contentType === "") {
          // 配信された証跡が揃っていないものを `delivered` にしない。
          return unknownDestination("destination_pay_unknown");
        }
        const txRef = result["txRef"];
        // 上流 body・contentType・evidence を fsync してから応答を返す。
        await store.append(paymentId, "delivered", {
          body: result["body"],
          contentType,
          ...(typeof txRef === "string" && txRef !== "" ? { txRef } : {}),
          ...(typeof receiptRef === "string" && receiptRef !== "" ? { receiptRef } : {}),
        });
        destNote("paid", undefined, { attempt, elapsedMs: payElapsedMs });
        await reportComplete(paymentId);
        // 応答は永続化済みの結果を読み戻す（adapter 所有の可変オブジェクトを返さない）。
        const stored = store.byPaymentId(paymentId);
        return {
          paymentId,
          status: "delivered",
          body: stored?.result?.body,
          contentType: stored?.result?.contentType ?? contentType,
        };
      }
      case "paid_no_data": {
        const reason = safeReason(result["reason"], "paid_data_unavailable");
        await store.append(paymentId, "paid_undelivered", {
          outcome: "paid",
          reason,
          ...(typeof receiptRef === "string" && receiptRef !== "" ? { receiptRef } : {}),
        });
        destNote("paid_no_data", reason, { attempt, elapsedMs: payElapsedMs });
        await reportComplete(paymentId);
        return { paymentId, status: "paid_data_unavailable", terminalReason: reason };
      }
      case "not_sent":
      case "rejected": {
        const reason = safeReason(result["reason"], "destination_rejected");
        // journal に書く outcome は今までどおり append の引数を作る時点の 1 回の読み取り。診断はその local だけを読む（await の後に読み直さない）。
        const failedOutcome = result["outcome"];
        // 断られた時は、送った authorization の公開の値を残す（形どおりの時だけ。`docs/outbound-rejected-unused-check.md` U-1）。
        const authorization = failedOutcome === "rejected" ? sentAuthorizationRecordOf(result["authorization"]) : undefined;
        await store.append(paymentId, "dest_failed", {
          outcome: failedOutcome,
          reason,
          ...(authorization === undefined ? {} : { authorization }),
        });
        destNote(failedOutcome as "not_sent" | "rejected", reason, { attempt, elapsedMs: payElapsedMs });
        await reportComplete(paymentId);
        return { paymentId, status: "paid_data_unavailable", terminalReason: reason };
      }
      default:
        // `unknown` も契約にない outcome も、送金有無不明として同じ扱いにする。
        return unknownDestination(safeReason(result["reason"], "destination_pay_unknown"));
    }
  }

  /**
   * 終端の後の complete の報告（`docs/subetha-exact-inbound-design.md` §4.5、要件 FR-6）。値を返さず、例外も出さない。release の無い intent・報告済み・恒久に断られた
   * intent・`unknown`／進行中では何もしない。報告の行の追記が失敗しても終端の行は fsync 済みなので購入の応答は変えない（固定文の `note` だけ。次の起動の
   * 掃き出しが耐久の証拠から再試行する）。
   */
  async function reportComplete(paymentId: string): Promise<void> {
    const intent = store.byPaymentId(paymentId);
    const release = intent?.source.release;
    if (intent === undefined || release === undefined || release.completed !== undefined) return;
    if (release.unreported !== undefined && !(COMPLETE_TRANSIENT_REASONS as ReadonlySet<string>).has(release.unreported.reason)) return;
    const outcome: "delivered" | "failed" | undefined =
      intent.status === "delivered" ? "delivered" : intent.status === "paid_undelivered" || intent.status === "dest_failed" ? "failed" : undefined;
    if (outcome === undefined) return;
    if (typeof options.inbound.complete !== "function") return;
    try {
      await stop("after_terminal", paymentId);
      let result: unknown;
      try {
        result = await options.inbound.complete(intent.source.offer, release.deliveryKey, outcome, { routeId: intent.routeId });
      } catch {
        result = { outcome: "unreported", reason: "unavailable" };
      }
      const resultOutcome = isRecord(result) ? result["outcome"] : undefined;
      if (resultOutcome === "none") return;
      if (resultOutcome === "completed") {
        await store.append(paymentId, "source_completed", { outcome });
        return;
      }
      const reasonRaw = isRecord(result) && resultOutcome === "unreported" ? result["reason"] : undefined;
      const reason = typeof reasonRaw === "string" && COMPLETE_UNREPORTED_REASON_SET.has(reasonRaw) ? reasonRaw : "unavailable";
      await store.append(paymentId, "source_complete_unreported", { outcome, reason });
    } catch {
      options.note?.(`complete report could not be journaled (paymentId=${paymentId})`);
    }
  }

  /** 起動時の掃き出しの候補（設計 §4.5）: release あり・completed 無し・unreported 無しか一時・状態が終端の 3 つ。起動時に 1 回だけ snapshot する。 */
  const sweepCandidates: readonly Intent[] = store.all().filter((intent) => {
    // credential handover の購入の complete は、その口の core の掃き出しだけが報告する（ここで拾うと同じ報告が 2 回届く。`docs/credential-handover-design.md` §5.6・§8）。
    // 条件はその掃き出しの候補と同じ（`handover` 欄がある、または読めなかった）。
    if (intent.handover !== undefined || intent.handoverInvalid === true) return false;
    const release = intent.source.release;
    if (release === undefined || release.completed !== undefined) return false;
    if (release.unreported !== undefined && !(COMPLETE_TRANSIENT_REASONS as ReadonlySet<string>).has(release.unreported.reason)) return false;
    return intent.status === "delivered" || intent.status === "paid_undelivered" || intent.status === "dest_failed";
  });
  let sweepAbort = false;
  const sweep: Promise<void> = (async () => {
    for (const candidate of sweepCandidates) {
      if (sweepAbort) return;
      try {
        await withKey(`purchase\u0000${candidate.quoteId}`, () => reportComplete(candidate.paymentId));
      } catch {
        options.note?.(`startup complete sweep failed (paymentId=${candidate.paymentId})`);
      }
    }
  })();

  /** 送金直前・settle 直前の再照合（凍結した accepts をそのまま使わない）。 */
  async function readAndMatchDestination(intent: Intent): Promise<boolean> {
    const offers = await options.outbound.readChallenge(intent.routeId, intent.upstream === undefined ? undefined : upstreamTargetOf(intent.upstream));
    const target = stableJson(intent.destination.selectedOffer);
    return offers.some((offer) => stableJson(offer) === target);
  }

  function currentOutcome(intent: Intent): PurchaseOutcome {
    const status = toPublicStatus(intent.status);
    return {
      paymentId: intent.paymentId,
      status,
      ...(intent.status === "delivered" && intent.result !== undefined
        ? { body: intent.result.body, contentType: intent.result.contentType }
        : {}),
      ...(intent.terminalReason === undefined ? {} : { terminalReason: intent.terminalReason }),
      ...(isTerminal(intent.status) ? {} : { code: "in_progress" }),
    };
  }

  /** 動的 quote／intent の読取。持ち主の証明が無い・合わないものは存在しないのと同じ。 */
  function readable(intent: Intent | undefined, principalId: string, ownerKey: string | undefined): Intent | undefined {
    if (intent === undefined || intent.principalId !== principalId) {
      return undefined;
    }
    // credential handover の購入（`handover` 欄の有無で決める。`dynamic` に相乗りしない）: 持ち主の証明は買い手の注文の値（設計 §7）。
    // 実体が無い・欄が読めない・値が無い・合わない → 存在しないのと同じ。
    if (intent.handover !== undefined || intent.handoverInvalid === true) {
      if (intent.handover === undefined || handoverAttachment === undefined || handoverAttachment.ownsPayment(intent.paymentId, principalId, ownerKey) !== true) {
        return undefined;
      }
    }
    if (intent.dynamic !== undefined || intent.dynamicInvalid === true) {
      if (intent.dynamic === undefined || !ownerKeyMatches(ownerKey, intent.dynamic.ownerKeyHash)) {
        return undefined;
      }
    }
    return intent;
  }

  async function quoteDispatch(input: QuoteRequest): Promise<QuoteOutcome> {
    if (input.upstream === undefined) {
      return quoteLocked(input);
    }
    if (dynamicCore === undefined) {
      return { ok: false, code: "dynamic_disabled" };
    }
    const outcome = await dynamicCore.quote({
      principalId: input.principalId,
      requestId: input.requestId,
      profileId: input.routeId,
      url: input.upstream.url,
      ...(input.upstream.method === undefined ? {} : { method: input.upstream.method }),
      ...(input.upstream.body === undefined ? {} : { body: input.upstream.body }),
      source: input.source ?? input.principalId,
    });
    if (!outcome.ok) {
      return outcome;
    }
    return { ok: true, ...quoteDocumentOf(outcome.intent), ...outcome.fields };
  }

  async function purchaseDispatch(input: PurchaseRequest): Promise<PurchaseOutcome> {
    const intent = store.byQuoteId(input.quoteId);
    // credential handover の注文は、静的・動的・秘匿のどの経路にも渡さない（欄が読めず `dynamic` 欄を併せ持つ記録を含む。設計 §5.3）。
    if (intent !== undefined && isHandoverIntent(intent)) {
      return outcomeOf("rejected", "unknown_quote");
    }
    // 秘匿購入の記録も `dynamic` 欄を持つので動的の経路へ（記録のメタデータで dispatch。設計 §3.0）。
    const dynamic = intent === undefined ? dynamicCore?.ledgerIntent(input.quoteId) !== undefined : intent.dynamic !== undefined || intent.dynamicInvalid === true || intent.private !== undefined || intent.privateInvalid === true;
    if (!dynamic) {
      return purchaseLocked(input);
    }
    if (dynamicCore === undefined) {
      return outcomeOf("rejected", "unknown_quote");
    }
    const outcome = withDisclosure(await dynamicCore.purchase({ ...input, source: input.source ?? input.principalId }));
    if (outcome.status === "awaiting_session" && outcome.paymentId !== undefined && privateCore !== undefined) {
      const handover = privateCore.takeHandover(outcome.paymentId);
      return handover === undefined ? outcome : { ...outcome, handover };
    }
    return outcome;
  }

  /**
   * 返金の判定に渡す、設定から決まる値（`docs/refund-design.md` §6.2。中身は `refund-env.ts`: 運用者の道具と同じ関数）。
   */
  const refundEnv: RefundEnv = refundEnvOf(config);

  /**
   * MPP の申告の記録（`docs/refund-design.md` §5）。購入の結果が決まった後、応答を返す前に 1 回。買い手が既に送った取引の参照を credential から
   * 読めた時だけ、store に 1 行頼む。その取引が settle 済みとして記録されていれば store が書かない（成立した購入では行が増えない）。
   * `network`・`asset`・`payTo` は credential の封筒の値（買い手の申告。検証していない）。結果・状態・予算は変えない。投げない。
   */
  async function recordInboundClaim(input: PurchaseRequest, outcome: PurchaseOutcome): Promise<void> {
    try {
      if (options.claimRefOf === undefined || input.credential === undefined) return;
      const ref = options.claimRefOf(input.credential);
      if (ref === undefined) return;
      const accepted: unknown = input.credential.accepted;
      const offer = accepted !== null && typeof accepted === "object" ? (accepted as Record<string, unknown>) : {};
      const intent = store.byQuoteId(input.quoteId);
      const own = intent !== undefined && intent.principalId === input.principalId && intent.source.network === offer["network"];
      const reason = outcome.code ?? outcome.terminalReason ?? outcome.status;
      const result = await store.recordInboundClaim(
        {
          network: offer["network"],
          asset: offer["asset"],
          payTo: offer["payTo"],
          tx: ref.tx,
          ...(own ? { quoteId: input.quoteId, paymentId: intent.paymentId } : {}),
          reason: /^[a-z0-9_\-]{1,64}$/.test(reason) ? reason : "refused",
          rail: ref.rail,
        },
      );
      // 書けなかった申告は運用者向けの記録に 1 行（固定文だけ。値は出さない）。買い手への応答は変えない。
      if (result === "limited") options.note?.("refund: an inbound claim was not recorded (rate limit reached)");
      if (result === "unavailable") options.note?.("refund: an inbound claim was not recorded (journal append failed)");
    } catch {
      // 申告の記録は購入の結果に影響させない。
    }
  }

  return {
    refunds: {
      activePurchases: () => store.activePurchases,
      factsOf: (paymentId) => store.factsOf(paymentId),
      policy: () => refundEnv.policy,
      plan: (request) => store.planRefund(request, refundEnv),
      signed: (refundId) => store.markRefundSigned(refundId),
      sent: (refundId, txRef) => store.recordRefundSent(refundId, txRef),
      cancel: (refundId, evidence) => store.cancelRefund(refundId, evidence),
      list: () => store.refunds,
      candidates: () => store.refundCandidates(refundEnv),
    },
    quote(request: QuoteRequest): Promise<QuoteOutcome> {
      // キューに入る前に入力を切り離す（await 中の呼び出し側の変更を持ち込まない）。
      const input = snapshotInput(request);
      return withKey(`quote\u0000${input.principalId}\u0000${input.requestId}`, () => quoteDispatch(input));
    },
    purchase(request: PurchaseRequest): Promise<PurchaseOutcome> {
      const input = snapshotInput(request);
      // 実行中の購入の計数（`docs/refund-design.md` §6.2 の 7）: credential を受け取った処理の最初から終わりまで。journal に行の無い間も数える。
      const done = store.beginPurchase();
      // 返すのは `withKey` の Promise そのもの（今までと同じ。`.then`・`.finally` で作り直すと、結果を待たない呼び出し側での失敗の扱いが変わる）。
      return withKey(`purchase\u0000${input.quoteId}`, async () => {
        try {
          const outcome = await purchaseDispatch(input);
          await recordInboundClaim(input, outcome);
          return outcome;
        } finally {
          done();
        }
      });
    },
    status(paymentId: string, principalId: string, ownerKey?: string): Projection | undefined {
      const intent = readable(store.byPaymentId(paymentId) ?? dynamicCore?.ledgerIntentByPaymentId(paymentId), principalId, ownerKey);
      if (intent === undefined) return undefined;
      // 返金の行がある購入だけ（`docs/refund-design.md` §9）。宛先（`to`）と根拠は出さない。取り消されていない予定を優先し、無ければ最後の取り消し。
      const refunds = store.refunds.filter((refund) => refund.paymentId === intent.paymentId);
      const refund = refunds.find((entry) => entry.state !== "cancelled") ?? refunds.at(-1);
      const projection = projectionOf(intent, now());
      if (refund === undefined) return projection;
      const state = refund.state === "signed" ? "planned" : refund.state;
      return { ...projection, refund: { state, amount: refund.amount, asset: refund.asset, network: refund.network, ...(refund.state === "sent" && refund.txRef !== undefined ? { txRef: refund.txRef } : {}) } };
    },
    offerFor(quoteId: string, principalId: string, routeId?: string, ownerKey?: string): InboundOffer | undefined {
      const intent = readable(store.byQuoteId(quoteId) ?? dynamicCore?.ledgerIntent(quoteId), principalId, ownerKey);
      if (intent === undefined) {
        return undefined;
      }
      if (routeId !== undefined && intent.routeId !== routeId) {
        return undefined;
      }
      // credential handover の offer は既存の口で再提示しない（持ち主の値が合っていても。設計 §5.3）。
      if (isHandoverIntent(intent)) return undefined;
      // 既にライフサイクルが進んだ quote は再提示しない（二重支払いを誘わない）。cap の無い動的 MPP 送信の記録も
      // 再提示しない（Router が断ると分かっている記録に向けて払わせない。`docs/dynamic-gas-fee-design.md` §3.2）。
      // 標準入口の offer は R3 で再提示しない（1 つの注文を 2 度見せない。`docs/x402-standard-entry-design.md` §6）。
      if (isStandardIntent(intent)) return undefined;
      const currentRoute = resolveRoute(config, intent.routeId);
      if (intent.pricingInvalid === true || (currentRoute !== undefined && intent.dynamic === undefined && pricingBlocks(intent, currentRoute))) return undefined;
      return intent.status === "created" && intent.dynamicCapInvalid !== true ? intent.source.offer : undefined;
    },
    disclosureFor(quoteId: string, principalId: string, routeId?: string, ownerKey?: string): number | undefined {
      const intent = readable(store.byQuoteId(quoteId) ?? dynamicCore?.ledgerIntent(quoteId), principalId, ownerKey);
      if (intent === undefined || (routeId !== undefined && intent.routeId !== routeId)) return undefined;
      if (isStandardIntent(intent) || isHandoverIntent(intent)) return undefined;
      return disclosureOf(intent).mayStillSettleUntil;
    },
    async quoteStandard(request): Promise<StandardQuoteOutcome> {
      const input = snapshotInput(request);
      const route = resolveRoute(config, input.routeId);
      // 対象は `subetha-exact` の静的 route だけ。手元の署名の検査を持たない受信 port では使えない（設計 §4.4 (a)）。
      if (route === undefined || route.sourceRail !== "subetha-exact" || typeof options.inbound.checkSignature !== "function") return { ok: false, code: "unknown_route" };
      const requestId = `x402e:${randomBytes(16).toString("hex")}`;
      const outcome = await withKey(`quote\u0000${input.principalId}\u0000${requestId}`, () =>
        quoteLocked({ principalId: input.principalId, requestId, routeId: input.routeId, entry: "x402", ...(input.source === undefined ? {} : { source: input.source }) }),
      );
      if (!outcome.ok) return outcome;
      // rail が印を付けなかった offer は標準 offer として出さない（quote は残るが、どの入口からも買えない）。
      if (outcome.source.offer.extra["entry"] !== "x402") return { ok: false, code: "quote_failed" };
      return { ok: true, offer: outcome.source.offer, paymentId: outcome.paymentId, quoteId: outcome.quoteId };
    },
    purchaseStandard(request): Promise<StandardPurchaseOutcome> {
      const input = snapshotInput(request);
      // どの quote かを決めるだけ（判断は鍵の中で読み直してから。設計 §4.2）。曖昧な `payTo`（null）・知らない `payTo` は存在しないのと同じ。
      const quoteId = standardByPayTo.get(lowerHex(input.presented.authorization.to));
      if (typeof quoteId !== "string") return Promise.resolve({ kind: "not_found" });
      const done = store.beginPurchase();
      return withKey(`purchase\u0000${quoteId}`, async () => {
        try {
          return await purchaseStandardLocked(quoteId, input);
        } finally {
          done();
        }
      });
    },
    async privateQuote(request): Promise<PrivateQuoteOutcome> {
      if (privateCore === undefined) return { ok: false, code: "private_disabled" };
      const input = snapshotInput(request);
      return withKey(`quote\u0000${input.principalId}\u0000${input.requestId}`, async () => {
        if (store.quoteIdFor(input.principalId, input.requestId) !== undefined) return { ok: false, code: "request_id_conflict" };
        // 送信元の tag は private core が `subetha-exact` 受信のプロファイルの offer にだけ渡す（静的の quote と同じ値）。
        const outcome = await privateCore!.quote({ principalId: input.principalId, requestId: input.requestId, profileId: input.profileId, intentB64: input.intentB64, source: input.source ?? input.principalId, sourceTag: sourceTagOf(input.source ?? input.principalId) });
        if (!outcome.ok) return outcome;
        return { ok: true, ...quoteDocumentOf(outcome.intent), ...outcome.fields };
      });
    },
    privateAttest(paymentId, principalId, ownerKey, bundleB64): Promise<AttestOutcome> {
      if (privateCore === undefined) return Promise.resolve({ ok: false, code: "not_found" });
      return privateCore.attest(paymentId, principalId, ownerKey, bundleB64);
    },
    privateRecord(paymentId, principalId, ownerKey): RecordOutcome {
      if (privateCore === undefined) return { ok: false, code: "not_found" };
      return privateCore.record(paymentId, principalId, ownerKey);
    },
    privateFacts(paymentId, principalId, ownerKey): FactsOutcome {
      if (privateCore === undefined) return { ok: false, code: "not_found" };
      if (readable(store.byPaymentId(paymentId), principalId, ownerKey) === undefined) return { ok: false, code: "not_found" };
      return privateCore.facts(paymentId, principalId, ownerKey);
    },
    async close(): Promise<void> {
      if (sweepTimer !== undefined) clearInterval(sweepTimer);
      // 起動時の complete の掃き出し（設計 §4.5）: 進行中の 1 件を待ってから journal を閉じる。候補の残りは次の起動。
      sweepAbort = true;
      await sweep;
      await privateCore?.close();
      // credential handover の core と控え（journal を閉じる前）。無ければ await を足さない（この口の無い構成の閉じる順と間合いを変えない）。
      if (handoverAttachment !== undefined) await handoverAttachment.close();
      await ledger?.close();
      await journal.close();
    },
  };
}

const SENT_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SENT_NONCE = /^0x[0-9a-fA-F]{64}$/;
const SENT_SECONDS = /^[1-9][0-9]{0,15}$/;
const SENT_NETWORK = /^eip155:[1-9][0-9]{0,15}$/;
/** `rejected` の `authorization` を、形どおりの時だけ記録の形にする（値は adapter が送ったもの。知らない欄は落とす）。 */
function sentAuthorizationRecordOf(value: unknown): { network: string; asset: string; from: string; nonce: string; validBefore: string } | undefined {
  if (!isRecord(value)) return undefined;
  const { network, asset, from, nonce, validBefore } = value;
  if (typeof network !== "string" || !SENT_NETWORK.test(network)) return undefined;
  if (typeof asset !== "string" || !SENT_ADDRESS.test(asset) || typeof from !== "string" || !SENT_ADDRESS.test(from)) return undefined;
  if (typeof nonce !== "string" || !SENT_NONCE.test(nonce) || typeof validBefore !== "string" || !SENT_SECONDS.test(validBefore)) return undefined;
  return { network, asset, from, nonce, validBefore };
}
