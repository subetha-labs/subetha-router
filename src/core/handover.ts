/**
 * 上流用の支払いの署名を返す購入（credential handover）の core（設計 `docs/credential-handover-design.md` §4〜§8）。
 *
 * 持つもの: **注文の作成と検索**（§4・§4.1・§4.2・§4.3）、**購入の受信レグ**（§5.1・§5.3・§5.5: 最初の credential から `source_settled` まで、再送・再開）、
 * **発行**（§5.4・§6.4: release、読み直し 2 回目、発行の予約、署名、保管 → 記録、complete の報告）、**再起動の照合・期限の削除・取り直し**（§6.2・§6.3・§7・§8）:
 *
 * - 検索から記録までを注文の鍵（`"handover-order\0" + orderDigest`）で直列化する。同じ値への同時の最初の要求が作る注文は 1 つ
 * - 注文は journal（昇格した注文。永続）→ 控え（未払いの注文。期限まで）の順に引く。あれば offer を再び見せない
 * - 門（quote の受付）は I/O の前。上流の読み取りは宛先ホストの枠の中
 * - 未払いの注文は journal に書かない。控えに、昇格のときの `created` 行そのもの（`handoverCreatedPatch`）を置く
 *
 * - 発行の予約（`handover_issuance_reserved`）の後の失敗は全て `unknown`（再署名・再 settle をしない）
 * - 署名の値があるのは、発行側のメモリ・保管のファイル・`issued` の結果だけ（journal には sha256 と大きさだけ）
 *
 * **注文の値**は `orderDigestOf` に渡すだけで、変数にも記録にも残さない。
 */

import { createHash, randomBytes as cryptoRandomBytes, timingSafeEqual } from "node:crypto";

import { handoverAuthoritativeTermsOf, handoverProfileByEntryOf, handoverProfileOf, isSealedHandoverUpstreams, issueReserveMsOf, MAINNET_STAGE_TIMING, preSettleWorkMsOf, upstreamApproved, type BudgetLimits, type DynamicProfile, type HandoverProfile } from "../config.js";
import { readSettleReply, readVerifyReply } from "../shared/facilitator-profile.js";
import { parseUpstreamUrl } from "../net/upstream-url.js";
import { COMPLETE_TRANSIENT_REASONS, COMPLETE_UNREPORTED_REASONS, InboundOfferError, OFFER_REFUSAL_DETAILS, type InboundOffer, type InboundVerifyResult, type OfferRefusalDetail, type PaymentCredential } from "../ports/inbound.js";
import type { DestinationOffer, SigningGuardCheck } from "../ports/outbound.js";
import type { IssuedCredential, PrivateDiscovery } from "../ports/private-outbound.js";
import { HANDOVER_BUDGET_RESERVED_EVENT, MarkedBudgetRefusedError, type Budget, type DynamicReservation } from "./budget.js";
import type { HandoverTempoRail, IssuedTempoCredential, PreparedTempoTransfer } from "../ports/handover-outbound.js";
import { capOf, priceOf } from "./dynamic.js";
import type { GateLease, GateRejection } from "./dynamic-gate.js";
import type {
  HandoverCore,
  HandoverCoreDeps,
  HandoverDescription,
  HandoverDisclosure,
  HandoverInbound,
  HandoverInclusionRecheck,
  HandoverInclusionWitness,
  HandoverIssuedResult,
  HandoverObservationRecovery,
  HandoverOperatorResolution,
  HandoverWitnessPass,
  HandoverWitnessScheduler,
  HandoverWitnessSettings,
  HandoverNotAcceptedReason,
  HandoverOpenInput,
  HandoverOpenResult,
  HandoverOrderInput,
  HandoverOrderRefusal,
  HandoverPay,
  HandoverPaymentView,
  HandoverPresented,
  HandoverPricing,
  HandoverPurchaseInput,
  HandoverPurchaseResult,
  HandoverRetrieveResult,
  HandoverStateResult,
  HandoverStopPoint,
  HandoverUnavailable,
  HandoverEvidenceDeps,
  MarkedSigningBoundary,
} from "./handover-types.js";
import type { EvidenceNotYet, EvidenceReader } from "../ports/evidence.js";
import { HANDOVER_MAX_HEADER_VALUE_BYTES } from "./handover-vault.js";
import { fingerprintOf, handoverEntryOf, handoverProjectionOf, isTerminal, stableJson, toPublicStatus, type Intent, type IntentHandover, type PublicStatus } from "./intent.js";
import { standardCredentialDigest } from "./orchestrator.js";
import { LedgerDuplicateError, LedgerLifetimeError, LedgerRecordTooLargeError, MAX_QUOTE_LIFETIME_MS, type LedgerQuote } from "./quote-ledger.js";
import { MarkedRowRefusedError, OutboundSignerChangedError, StageDeadlineError, handoverBindingOf, handoverCreatedPatch, handoverFieldsOf, markedUnpaidHandoverFieldsOf, type IntentStore, type RefundEnv, type RefundStepResult } from "./store.js";
import { issuedCredentialProblemOf } from "../shared/eip3009.js";
import { pastDeadlineOn, trackedMonotonicClockOf, type TrackedMonotonicClock } from "../shared/monotonic-clock.js";
import { inboundKeyOf, refundSettlePatch } from "./inbound-key.js";
import {
  confirmDisplacement,
  confirmSettlement,
  escalationPayloadOf,
  expiryReconciledPayloadOf,
  haltPayloadOf,
  readRefundInbound,
  readRefundOutbound,
  realiasedPayloadOf,
  reconciledPayloadOf,
  sealRefundChainEvidence,
  settledPayloadOf,
  settlementExpectationOf,
  unknownPayloadOf,
  verifyFinalized,
  witnessReconciliation,
  type AssumptionHalt,
  type EvidenceUnknownReason,
  type OrderRef,
  type RefundOutboundClear,
  type RefundChainStep,
  type SettlementOutcome,
} from "./mainnet-evidence.js";
import type { RefundPlanRequest, RefundRefusal } from "./refund-eligibility.js";
import {
  HANDOVER_CLOSED_EVENT,
  OBSERVATION_CONFIRMED_AFTER_RESTART_REASON,
  SOURCE_ACKNOWLEDGED_EVENT,
  SOURCE_DISPLACED_EVENT,
  SOURCE_REALIASED_EVENT,
  SOURCE_RECONCILED_EVENT,
  SOURCE_RECONCILE_ESCALATED_EVENT,
  boundAuthorizationOf,
  maySaySettled,
  type MarkedInclusion,
  type SourceDisclosure,
} from "./mainnet-records.js";

export type * from "./handover-types.js";

const ORDER_PATTERN = /^[0-9a-f]{64}$/;
const AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,29})$/;
const SOURCE_TAG_PATTERN = /^[0-9a-f]{16}$/;
const ORDER_DIGEST_TAG = "handover-order-v1";
const HANDOVER_ENTRY = "handover";
/** 門の頻度の窓（`dynamic-gate.ts` と同じ 1 分）。 */
const GATE_WINDOW_MS = 60_000;
/** 同時数の拒否の再試行の目安。 */
const CONCURRENCY_RETRY_MS = 1_000;

/**
 * 証拠の読み手を段の期限で包む（設計 §3「遅れて届いた結果は捨てる」を、読み手の外の 1 か所で確かめる）。各操作の結果を使う前に、その操作の
 * `deadlineAt` を、後戻りを見張る時計 `clock`（操作ごとに 1 つ。期限を作る読みも同じ時計で）で確かめ、過ぎていれば（時計が戻っていても）「まだ」
 * （`budget_exhausted`。探索は不完全、起動の検査は答え無し）に替える。core の外では、合成の起動の検査（`main.ts`）と停止の解除の道具
 * （`tools/halt-release.ts`）だけが使う。
 */
export function stageBoundReaderOf(reader: EvidenceReader, clock: TrackedMonotonicClock): EvidenceReader {
  const past = (deadlineAt: number): boolean => pastDeadlineOn(clock, deadlineAt);
  const late: EvidenceNotYet = Object.freeze({ kind: "not_yet", reason: "budget_exhausted" });
  const bound: EvidenceReader = {
    identity: reader.identity,
    startupCheck: async (deadlineAt) => {
      const result = await reader.startupCheck(deadlineAt);
      return past(deadlineAt) ? Object.freeze({ ok: false as const, refusal: "no_answer" as const }) : result;
    },
    readAnchor: async (kind, deadlineAt) => {
      const result = await reader.readAnchor(kind, deadlineAt);
      return past(deadlineAt) ? late : result;
    },
    observeTransaction: async (request) => {
      const result = await reader.observeTransaction(request);
      return past(request.deadlineAt) ? late : result;
    },
    readImplementation: async (request) => {
      const result = await reader.readImplementation(request);
      return past(request.deadlineAt) ? late : result;
    },
    readAuthorizationState: async (request) => {
      const result = await reader.readAuthorizationState(request);
      return past(request.deadlineAt) ? late : result;
    },
    searchAuthorizationEvents: async (request) => {
      const result = await reader.searchAuthorizationEvents(request);
      return past(request.deadlineAt) ? Object.freeze({ kind: "search" as const, complete: false as const, reason: "budget_exhausted" as const, hints: Object.freeze([]) }) : result;
    },
    readCanonicalBlock: async (request) => {
      const result = await reader.readCanonicalBlock(request);
      return past(request.deadlineAt) ? late : result;
    },
  };
  return Object.freeze(bound);
}

/**
 * `orderDigest = sha256("handover-order-v1" ‖ principalId ‖ order)`（設計 §3）。小文字 hex 64 字。
 *
 * 連結は**長さを前に置く**: `tag 0x00 <principalId の UTF-8 のバイト数（10 進）> 0x00 principalId 0x00 order`。
 * principal に区切りの文字が入っていても、別の `(principalId, order)` の組が同じ入力にならない。
 * `order` が小文字 hex 64 字でなければ `undefined`（digest を作らない）。
 */
export function handoverOrderDigestOf(principalId: string, order: unknown): string | undefined {
  if (typeof principalId !== "string" || typeof order !== "string" || !ORDER_PATTERN.test(order)) return undefined;
  const hash = createHash("sha256");
  hash.update(ORDER_DIGEST_TAG, "utf8");
  hash.update("\u0000", "utf8");
  hash.update(String(Buffer.byteLength(principalId, "utf8")), "utf8");
  hash.update("\u0000", "utf8");
  hash.update(principalId, "utf8");
  hash.update("\u0000", "utf8");
  hash.update(order, "utf8");
  return hash.digest("hex");
}

/** 内部の requestId（設計 §4.1）: `ho:<orderDigest>:<gen>`。`created` 行の `requestId` と、`subetha-exact` の requester の digest の材料。 */
export function handoverRequestIdOf(orderDigest: string, gen: string): string {
  return `ho:${orderDigest}:${gen}`;
}

/**
 * 控えの中で注文を引く鍵（控えの行の `requestId` の欄）: `ho:<orderDigest>`。`gen` を含めないので、digest だけで引ける
 * （`QuoteLedger.byRequest(principalId, これ)`）。期限内の同じ鍵の 2 つ目は控えが拒む。
 */
export function handoverLedgerKeyOf(orderDigest: string): string {
  return `ho:${orderDigest}`;
}

/** 開示の固定の文（設計 §8、要件 FR-H17）。説明の応答・402 の本文・200 の本文に同じ集合を載せる。 */
export const HANDOVER_DISCLOSURES: readonly HandoverDisclosure[] = Object.freeze([
  { id: "no_refund", text: "There are no refunds." },
  { id: "may_pay_without_credential", text: "You may pay and still not receive a credential (for example when the upstream terms change, a deadline passes or the Router stops in between)." },
  { id: "credential_expires", text: "The credential has an expiry. An expired credential is neither proof that nothing was paid nor a refund." },
  { id: "binds_recipient_amount_deadline", text: "The credential fixes the recipient, the amount and the deadline. It does not fix the URL." },
  { id: "issued_once_not_executed_once", text: "The credential is issued once, but that does not mean the upstream runs once: the Router cannot prevent copies of it or its use on another resource of the same recipient." },
  { id: "router_does_not_see_upstream", text: "The Router does not see the upstream response and does not confirm delivery." },
  { id: "payer_is_router_key", text: "You connect to the upstream yourself. The payer on the upstream receipt is the Router's sending key." },
  { id: "order_value_is_secret", text: "Whoever holds the order value in this URL can retrieve the issued credential again. Do not share the URL." },
].map((entry) => Object.freeze(entry)));

/** USDC のプロファイルだけに足す開示（要件 FR-H4 の「保証しないこと」）。 */
export const HANDOVER_USDC_DISCLOSURE: HandoverDisclosure = Object.freeze({
  id: "usdc_not_bound_to_order",
  text: "With USDC the payment signature is not cryptographically bound to this order: whoever holds it can present it to another USDC order of the same amount whose order value and principal they know.",
});

/**
 * 返金の方針が `manual` の配備で、USDC で払う注文に `no_refund` の代わりに出す文（`docs/refund-requirements.md` FR-R9）。
 * zUSDC で払う注文は返金の範囲外なので、今の文のまま。
 */
export const HANDOVER_MANUAL_REFUND_DISCLOSURE: HandoverDisclosure = Object.freeze({
  id: "refund_manual_only_if_no_credential_usable",
  text: "There is no refund while a credential issued for your payment can still be used, or after it was used. If no usable credential exists for your payment, the operator refunds it by hand after checking the chain; this is not automatic, takes time, and is not guaranteed when it cannot be confirmed.",
});

/** x402 の集合のうち、上流が MPP の入口でも使う 5 つ（`docs/handover-mpp-upstream-design.md` §6）。 */
const MPP_SHARED_DISCLOSURE_IDS: ReadonlySet<string> = new Set(["may_pay_without_credential", "issued_once_not_executed_once", "router_does_not_see_upstream", "payer_is_router_key", "order_value_is_secret"]);

/**
 * 上流が MPP（Tempo の `tempo/charge`）の入口の開示（要件 FR-M13）。x402 の集合を**差し替える**（x402 の集合は変えない）:
 * 共通の 5 つ + この入口の 5 つ。
 */
export const HANDOVER_MPP_DISCLOSURES: readonly HandoverDisclosure[] = Object.freeze([
  ...HANDOVER_DISCLOSURES.filter((entry) => MPP_SHARED_DISCLOSURE_IDS.has(entry.id)),
  ...[
    { id: "no_refund_mpp", text: "There are no refunds on this entry, including where the deployment otherwise handles refund requests by hand." },
    { id: "credential_expires_minutes", text: "The credential expires a few minutes after it is issued (expiresAt). After that it cannot be used. An expired credential is neither proof that nothing was paid nor a refund." },
    { id: "bound_to_one_challenge", text: "The credential is bound to one challenge of the upstream. Whether the upstream binds that challenge to a URL or a request body depends on the upstream." },
    { id: "anyone_can_broadcast", text: "The credential contains a signed transaction that anyone can broadcast. Once broadcast the transfer takes place, but the upstream may still not return data. Do not disclose the value." },
    { id: "upstream_failure_not_proof", text: "A refusal, a lost response or a timeout from the upstream is not proof that no transfer took place. The Router does not issue a replacement credential." },
  ].map((entry) => Object.freeze(entry)),
]);

/**
 * 開示の集合。2 つ目の引数は入口の種類:
 * - 省く・`false`: x402、返金の方針 `none`（今と同じ）。
 * - `true`: x402、返金の方針 `manual`。USDC で払う注文だけ `no_refund` を手作業の返金の文に替える。
 * - `"mpp"`: 上流が MPP の入口。**配備の返金の方針に依らず同じ集合**（`no_refund_mpp`。返金を約束しない。
 *   `docs/handover-mpp-upstream-design.md` §7、要件 FR-M15）。方針を渡す口を持たないので、`manual` の文が混ざる道が無い。
 */
export function handoverDisclosuresOf(pay: HandoverPay, variant: boolean | "mpp" = false): readonly HandoverDisclosure[] {
  if (variant === "mpp") return pay === "usdc" ? [...HANDOVER_MPP_DISCLOSURES, HANDOVER_USDC_DISCLOSURE] : HANDOVER_MPP_DISCLOSURES;
  if (pay !== "usdc") return HANDOVER_DISCLOSURES;
  const base = variant ? HANDOVER_DISCLOSURES.map((entry) => (entry.id === "no_refund" ? HANDOVER_MANUAL_REFUND_DISCLOSURE : entry)) : HANDOVER_DISCLOSURES;
  return [...base, HANDOVER_USDC_DISCLOSURE];
}

/** `402` の `resource.url`（設計 §3）。入口の名前まで。注文の値と上流の URL を含まない。 */
export function handoverResourceUrlOf(canonicalBaseUrl: string, entry: string): string {
  return `${canonicalBaseUrl.replace(/\/+$/, "")}/x402/v1/handover/${entry}`;
}

/** この口の予算の予約の区分（設計 §5.1 の 9。動的の `reservationOf` と同じ見方: 受信額と上流の元本）。 */
export function handoverReservationOf(profile: HandoverProfile, pricing: HandoverPricing): DynamicReservation {
  const legs = [
    { network: profile.source.network, asset: profile.source.asset, amount: pricing.total },
    { network: profile.destination.network, asset: profile.destination.asset, amount: pricing.upstreamAmount },
  ];
  // 上流が MPP: Router の鍵が払うガス代の上限も数える（`docs/handover-mpp-upstream-design.md` §4.4）。
  // `feeAsset` は `destination.asset` と同じ資産（設定の検査は大文字・小文字を区別しない）。区分の鍵は文字列そのものなので、
  // 綴りが違っても上流の額と同じバケットに合算されるよう、`destination.asset` の綴りで数える。
  if (profile.rail === "mpp") legs.push({ network: profile.destination.network, asset: profile.destination.asset, amount: pricing.maxFee ?? profile.destination.maxFee });
  return { legs };
}

type BudgetRefusal = "bucket_not_allowed" | "per_purchase_limit" | "bucket_limit" | "purchase_count_limit" | "invalid_budget_limit";

/**
 * 1 件の上限と予算の区分の検査（設計 §4 の 5）。**検査だけ**で、予約も行の追記もしない（予約は verify の後。§5.1 の 9）。
 * 見方は `Budget` の昇格の検査と同じ（同じバケットに落ちる区分は合算）。
 */
export function handoverBudgetCheck(limits: BudgetLimits, budget: Pick<Budget, "purchases" | "spentOf">, reservation: DynamicReservation): BudgetRefusal | undefined {
  if (budget.purchases + 1 > limits.maxPurchases) return "purchase_count_limit";
  const requested = new Map<string, { network: string; asset: string; amount: bigint }>();
  for (const leg of reservation.legs) {
    const key = `${leg.network}\u0000${leg.asset}`;
    const entry = requested.get(key) ?? { network: leg.network, asset: leg.asset, amount: 0n };
    entry.amount += BigInt(leg.amount);
    requested.set(key, entry);
  }
  for (const entry of requested.values()) {
    const bucket = limits.buckets.find((candidate) => candidate.network === entry.network && candidate.asset === entry.asset);
    if (bucket === undefined) return "bucket_not_allowed";
    if (!AMOUNT_PATTERN.test(bucket.maxPerPurchase) || !AMOUNT_PATTERN.test(bucket.maxTotal)) return "invalid_budget_limit";
    if (entry.amount > BigInt(bucket.maxPerPurchase)) return "per_purchase_limit";
    if (BigInt(budget.spentOf(entry.network, entry.asset)) + entry.amount > BigInt(bucket.maxTotal)) return "bucket_limit";
  }
  return undefined;
}

/** 発行する署名のヘッダ（設計 §5.4 の 7）: 名前は固定、値は 1..=3072 B の VCHAR。 */
const ISSUED_HEADER_NAME = "PAYMENT-SIGNATURE";
const ISSUED_HEADER_VALUE = /^[\x21-\x7e]+$/;
/** 上流が MPP の credential のヘッダ（`docs/handover-mpp-upstream-design.md` §5 の 8）: 名前は `Authorization`、値は VCHAR と空白。 */
const MPP_ISSUED_HEADER_NAME = "Authorization";
const MPP_ISSUED_HEADER_VALUE = /^[\x20-\x7e]+$/;
/** 用意の失敗の理由（rail が返す固定の集合。外の値は `handover_prepare_failed` に丸める）。 */
const PREPARE_FAILURES: ReadonlySet<string> = new Set([
  "offer_unavailable",
  "destination_capability_unsupported",
  "chain_time_unavailable",
  "fee_estimate_unavailable",
  "fee_over_cap",
  "credential_lifetime",
  "credential_too_large",
]);
/** `setTimeout` の上限（これより先の期限は、鳴ったときに測り直す）。 */
const MAX_TIMER_MS = 2_147_483_647;

/** 実装前の口を呼んだ（今は使わない。型の互換のために残す）。 */
export class HandoverNotImplementedError extends Error {
  readonly code = "handover_not_implemented";

  constructor(task: string) {
    super(`handover core: not implemented in this task (${task})`);
    this.name = "HandoverNotImplementedError";
  }
}

/** adapter が返してよい preflight の理由（これ以外は固定の `preflight_failed`）。 */
const SAFE_PREFLIGHT_REASONS: ReadonlySet<string> = new Set(["offer_expired", "offer_mismatch", "route_binding_mismatch", "credential_mismatch"]);
/** settle の拒否の理由（これ以外は固定の `source_rejected`）。 */
const SAFE_SETTLE_REASONS: ReadonlySet<string> = new Set(["source_rejected", "verify_failed"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** 買い手が写した `accepted` の 8 項目が、保存済みの offer と一致するか（address だけ大小を無視。標準入口と同じ見方）。 */
function acceptedMatches(accepted: unknown, offer: InboundOffer): boolean {
  if (!isRecord(accepted) || Array.isArray(accepted)) return false;
  const extra = accepted["extra"];
  if (!isRecord(extra) || Array.isArray(extra)) return false;
  const sameAddress = (value: unknown, expected: string): boolean => typeof value === "string" && value.toLowerCase() === expected.toLowerCase();
  return (
    accepted["scheme"] === offer.scheme &&
    accepted["network"] === offer.network &&
    sameAddress(accepted["asset"], offer.asset) &&
    accepted["amount"] === offer.amount &&
    sameAddress(accepted["payTo"], offer.payTo) &&
    accepted["maxTimeoutSeconds"] === offer.maxTimeoutSeconds &&
    extra["name"] === offer.extra["name"] &&
    extra["version"] === offer.extra["version"]
  );
}

/** journal に書けなかった（実行を閉じる。設計 §8）。 */
class JournalWriteError extends Error {
  constructor() {
    super("handover: journal append failed");
    this.name = "JournalWriteError";
  }
}

/**
 * 上流が MPP: その offer の challenge の credential の長さの見積もりが、設定の上限の内か（`docs/handover-mpp-upstream-design.md` §4.2）。
 * 見積もれない（該当の challenge が無い・rail が投げる・数でない）ものは「入らない」（fail closed）。鍵も RPC も使わない。
 */
function mppCredentialFits(rail: HandoverTempoRail, profileId: string, offer: DestinationOffer, challenge: unknown, maxCredentialBytes: number): boolean {
  let size: unknown;
  try {
    size = rail.sizeBound(profileId, offer, challenge);
  } catch {
    return false;
  }
  return typeof size === "number" && Number.isSafeInteger(size) && size > 0 && size <= maxCredentialBytes;
}

// `priceOf` の引数の型は `DynamicProfile` だが、読むのは `source.decimals`・`destination.decimals`・`fee` だけ（`dynamic.ts`）。
function pricingViewOf(profile: HandoverProfile): DynamicProfile {
  return profile as unknown as DynamicProfile;
}

function retryAfterOf(reason: GateRejection, nowMs: number): number {
  return reason.startsWith("rate_") ? GATE_WINDOW_MS - (((nowMs % GATE_WINDOW_MS) + GATE_WINDOW_MS) % GATE_WINDOW_MS) : CONCURRENCY_RETRY_MS;
}

/** 印のある journal の注文の写しの材料（store の `markedViewFactsFor`。行だけから）。 */
export interface MarkedViewFacts {
  readonly disclosure: SourceDisclosure;
  /** 今の取り込みの取引（別名）。無ければ `undefined`。 */
  readonly currentTxRef?: string;
}

/** 公開の状態のうち「払った」と読める語（決済済みと言ってよくない注文には使わない）。 */
const PAID_FAMILY: ReadonlySet<PublicStatus> = new Set<PublicStatus>(["paid", "paid_data_unavailable"]);

/**
 * 公開の状態。印のある注文で、記録 §6 が決済済みと言ってよいとしない時（外れ・格上げ・失われた決着・確定した支払いだけ）は、「払った」の語の代わりに
 * `unknown`（決まっていない・言えない）。ほかは今までの表のまま。
 */
function publicStatusOf(intent: Intent, disclosure: SourceDisclosure | undefined): PublicStatus {
  const status = toPublicStatus(intent.status);
  if (disclosure !== undefined && !maySaySettled(disclosure) && PAID_FAMILY.has(status)) return "unknown";
  return status;
}

/** 購入の非秘密の写し（設計 §7 の「射影」）。 */
export function handoverViewOf(intent: Intent, nowMs: number, marked?: MarkedViewFacts): HandoverPaymentView {
  const projection = handoverProjectionOf(intent, nowMs);
  const disclosure = marked?.disclosure;
  // 印のある journal の注文（`marked` あり）: 領収の取引は今の取り込み（別名。付け替えの後は新しい取引）。決済の行の `txRef` は使わない。
  const txRef = marked === undefined ? intent.source.txRef : marked.currentTxRef;
  // 決済済みと言うか・受信の領収（`PAYMENT-RESPONSE` の材料）を載せるか・公開の状態に「払った」の語を使うかは、記録 §6 の表の 1 つの関数
  // （`sourceDisclosureOf` → `maySaySettled`）だけが決める（`txRef` があるだけでは言わない: 外れ・格上げ・失われた決着）。
  const settled = disclosure === undefined ? typeof txRef === "string" && txRef !== "" : maySaySettled(disclosure) && typeof txRef === "string" && txRef !== "";
  const bound = intent.boundCredential;
  const sourceLeg: HandoverPaymentView["legs"]["source"] =
    disclosure !== undefined
      ? settled
        ? "settled"
        : disclosure === "not_settled"
          ? "not_settled"
          : "unresolved"
      : settled
        ? "settled"
        : intent.status === "source_failed" || (intent.status === "created" && bound === undefined)
          ? "not_settled"
          : "unresolved";
  const issuance: HandoverPaymentView["legs"]["issuance"] = projection === undefined ? "none" : projection.artifact !== "none" ? "issued" : projection.issuanceReserved ? "reserved" : "none";
  const until = intent.source.mayStillSettleUntil ?? bound?.validBefore ?? intent.source.settleWindow;
  return {
    paymentId: intent.paymentId,
    status: publicStatusOf(intent, disclosure),
    ...(intent.terminalReason === undefined ? {} : { terminalReason: intent.terminalReason }),
    ...(projection === undefined ? {} : { handover: projection }),
    legs: { source: sourceLeg, issuance },
    ...(disclosure === undefined ? {} : { sourceDisclosure: disclosure }),
    ...(settled ? { source: { network: intent.source.network, txRef: txRef as string, ...(typeof bound?.payer === "string" ? { payer: bound.payer } : {}) } } : {}),
    ...(typeof until === "number" && Number.isSafeInteger(until) && until > 0 ? { mayStillSettleUntil: until } : {}),
  };
}

/**
 * 送信 rail が返した発行の結果から、header の 3 つの値を**1 度だけ**読んで、手元の凍った写しにする。検査・照らし合わせ・保管・発行の記録・応答は、
 * この写しだけを使う（rail の object は、待ちをまたいで書き換えられるかもしれない: 確かめた値と、保管・公開する値が違うものにならないように）。
 * 結果が成功の形でなければ `undefined`。3 つの値の型と形は、呼ぶ側の既存の検査が写しに対して確かめる。
 */
export function issuedSnapshotOf(outcome: unknown): { readonly name: unknown; readonly value: unknown; readonly expiresAtMs: unknown } | undefined {
  if (!isRecord(outcome) || outcome["ok"] !== true) return undefined;
  const issued = outcome["issued"];
  if (!isRecord(issued)) return undefined;
  return Object.freeze({ name: issued["name"], value: issued["value"], expiresAtMs: issued["expiresAtMs"] });
}

/**
 * 印のある journal の注文の、署名の境目（タスク P-T4c）。発行の手順（`issue`）が使う 4 つを、store の 1 つの注文に結び付けて返す。
 * ここは結び付けるだけで、決まりは持たない: 鍵の形は `markedIssuanceIdentityOf`、行の照合は記録の reducer、最後の守りの検査は store、
 * credential の照らし合わせは `issuedCredentialProblemOf`。
 */
export function markedSigningBoundaryOf(store: IntentStore, paymentId: string, extraGuard: readonly SigningGuardCheck[] = []): MarkedSigningBoundary {
  return Object.freeze({
    identity: () => store.markedIssuanceIdentityFor(paymentId),
    recordAuthorization: (sent, statement) => store.recordHandoverAuthorization(paymentId, sent, statement),
    // 列は必ず 1 つ以上の検査を持つ（store が作る）。署名の口は、渡された列が空・形の違うものなら署名しない。`extraGuard` は core が足す
    // 時刻の検査（設計 §3 の「鍵を呼ぶ」。タスク P-T6）で、store の検査の後に並ぶ。列は署名の口を組む前に、ここで 1 度だけ作る。
    lastGuard: extraGuard.length === 0 ? store.signingGuardFor(paymentId) : Object.freeze([...store.signingGuardFor(paymentId), ...extraGuard]),
    verifyIssued: async (headerValue: string) => {
      const record = store.handoverSigningRecordOf(paymentId);
      const recorded = store.byPaymentId(paymentId)?.handover;
      if (record === undefined || recorded === undefined) return { ok: false, problem: "signing_record_missing" } as const;
      // 外側の欄は、`created` に記録した上流の offer と URL と比べる。
      const problem = await issuedCredentialProblemOf(headerValue, { statement: record.statement, signingDigest: record.signingDigest, accepted: recorded.upstreamOffer, resourceUrl: recorded.url });
      return problem === undefined ? ({ ok: true, signingDigest: record.signingDigest } as const) : ({ ok: false, problem } as const);
    },
  } satisfies MarkedSigningBoundary);
}

/** 値を深く凍らせて返す（注文の条件の写し。object と配列の全ての段）。 */
function deepFrozen<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFrozen(child);
    Object.freeze(value);
  }
  return value;
}

/** 発行の予約の行（閉じる行は、予約の後には書かない）。 */
const HANDOVER_RESERVED_ROW = "handover_issuance_reserved";

/** 2 つの取り込みが同じ（取引・block・log の位置）。 */
function sameInclusion(a: MarkedInclusion, b: MarkedInclusion): boolean {
  return a.txRef === b.txRef && a.blockNumber === b.blockNumber && a.blockHash === b.blockHash && a.logIndex === b.logIndex;
}

/** 見届けの繰り返しの既定の時計（`setTimeout`。プロセスの終わりを引き止めない）。 */
const DEFAULT_WITNESS_SCHEDULER: HandoverWitnessScheduler = Object.freeze({
  after(ms: number, run: () => void): () => void {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
});


/**
 * 束縛の行（印のある journal。設計 §2.5）を、買い手の credential から正準の形で作る: アドレスと nonce は小文字にする。数は読み替えない
 * （先頭の 0 の無い 10 進の文字列でなければ作らない。形の検査は、記録の側の 1 か所 `boundAuthorizationOf`）。network と資産は注文の受信の値。
 * 形が合わなければ `undefined`（束縛しない）。
 */
function markedBoundRowOf(digest: string, presented: HandoverPresented, source: { readonly network: string; readonly asset: string }): Record<string, unknown> | undefined {
  const a = presented.authorization;
  const texts = [a.from, a.to, a.value, a.validAfter, a.validBefore, a.nonce];
  if (!texts.every((value) => typeof value === "string")) return undefined;
  const from = a.from.toLowerCase();
  const row = { digest, payer: from, network: source.network, asset: source.asset.toLowerCase(), from, to: a.to.toLowerCase(), value: a.value, validAfter: a.validAfter, validBefore: a.validBefore, nonce: a.nonce.toLowerCase() };
  return boundAuthorizationOf(row) === undefined ? undefined : row;
}

export function createHandoverCore(deps: HandoverCoreDeps): HandoverCore & HandoverInclusionWitness {
  const { handover, store, budget, ledger, vault, gate, outbound, now, note } = deps;
  const randomBytes = deps.randomBytes ?? ((size: number): Uint8Array => cryptoRandomBytes(size));
  const denyHosts = deps.denyHosts ?? [];
  /**
   * 受信の証拠の道（印のある journal の配備。タスク P-T5b）。これがある core だけが、印のある行の流れ（`created` の印と署名者 → 束縛 → `source_pending` →
   * 予算 → `source_acknowledged` → 証拠の確かめ → `source_settled rv:3` → 発行）を書く。無い core は今までどおり（testnet）。
   * 印のある journal の store に、これの無い core を合わせても、行は 1 行も書けない（記録の reducer が、印の無い `created` を拒む）。
   */
  if (deps.evidence !== undefined) {
    if (!store.marked) throw new Error("the handover evidence path needs a marked journal");
    const s = deps.evidence.settings;
    const positive = (value: number): boolean => Number.isSafeInteger(value) && value > 0;
    if (![s.confirmations, s.logWindowBlocks, s.pollMs, s.budgetMs, s.searchReserveMs].every(positive) || s.searchReserveMs >= s.budgetMs) {
      throw new Error("the handover evidence settings must be positive integers with searchReserveMs below budgetMs");
    }
    if (s.witnessLogWindowBlocks !== undefined && (!positive(s.witnessLogWindowBlocks) || s.witnessLogWindowBlocks < s.logWindowBlocks)) {
      throw new Error("the handover evidence settings need witnessLogWindowBlocks at least logWindowBlocks");
    }
    // 段の時間（設計 §3）が無い・崩れた証拠の道は組まない（各境の時刻の検査を省いて動かない）。
    const t: unknown = deps.evidence.timing;
    if (!isRecord(t) || !Object.keys(MAINNET_STAGE_TIMING).every((key) => positive(t[key] as number))) {
      throw new Error("the handover evidence path needs the stage timing");
    }
  }
  /**
   * 承認した上流の一覧（`docs/mainnet-public-i1-design.md` §4、タスク P-T7）。組み立ての時に 1 度だけ取る（深く凍った封の済んだ値。起動の後に変わらない）。
   * 印のある journal の core は一覧が要る。一覧の無い core（testnet）は今までどおり（どの境も照合しない）。
   * 照合は `upstreamAllowed` の 1 か所（中身は `src/config.ts` の `upstreamApproved`）。使う所: 注文の作成の読み取りの前と後、決済の前の読み直しの前と後、
   * settle を呼ぶ直前、発行の前の読み直しの前と後、予約の後の確かめ、鍵を呼ぶ直前の最後の守り（`upstream_approved`）、既存の注文を返す道。
   */
  const upstreams = handover.upstreams;
  if (upstreams !== undefined && !isSealedHandoverUpstreams(upstreams)) throw new Error("the approved upstream allowlist must be the sealed value read from the config");
  if (store.marked && upstreams === undefined) throw new Error("a marked journal needs the approved upstream allowlist (handover.upstreams)");
  /**
   * 指紋（`termsFingerprintOf`）が読む設定。一覧の欄だけは、照合と**同じ 1 つの写し**（上の `upstreams`。digest は封の値の中）に置き換える: 組み立ての後に
   * 設定の欄（`handover.upstreams`）が差し替えられても、照合と指紋が別々の一覧を見ることは無い。一覧が無ければ欄も無い（testnet の指紋は今のまま）。
   * ほかの欄は今までどおり呼ぶ時に読む（設定の指紋の変化を見る既存の決まりは変えない）。
   */
  const termsHandoverOf = (): typeof handover => {
    const { upstreams: _configUpstreams, ...rest } = handover;
    return upstreams === undefined ? rest : { ...rest, upstreams };
  };
  /**
   * 注文 1 件の条件の写し（`open` の最初の待ちの前に 1 度だけ作り、深く凍らせる）。注文の作成は、注文の値（期限・価格・上限の検査）と
   * 指紋（`termsFingerprint`）を、どちらもこの同じ写しだけから作る: 作成の途中（上流の読み取り・受信の offer を待つ間）に設定が変わっても、
   * 記録した注文と指紋が食い違わない。写すのは設定の全ての欄（プロファイルの全体〈価格・手数料・上限・受信と送信の条件〉、`acceptSeconds`・
   * `issueGraceMs`・`minCredentialLifetimeMs`、`tempo`、`budget` など）で、一覧だけは照合と同じ封の値（上の `upstreams`）。
   * 後の段の照合（`currentProfileOf`）は今までどおり今の設定と比べる（作成の後に変わった注文は断る）。
   */
  const orderTermsOf = (): typeof handover => {
    const { upstreams: _configUpstreams, ...rest } = handover;
    const copy = structuredClone(rest);
    return deepFrozen(upstreams === undefined ? copy : { ...copy, upstreams });
  };
  // 受取先を渡す呼び方（3 つ目の引数がある）は、値が `undefined` でも受取先を照らす（URL だけの照合に落とさない）。
  const upstreamAllowed = (profileId: string, url: unknown, ...recipient: [] | [payTo: unknown]): boolean =>
    upstreams === undefined || upstreamApproved(upstreams, recipient.length === 0 ? { profileId, url } : { profileId, url, payTo: recipient[0] });
  /** 一覧の外の注文を断る固定の語（URL・受取先を写さない）。 */
  const UPSTREAM_NOT_APPROVED = "upstream_not_approved";
  /**
   * 段の期限を過ぎたか（単調な時計。**遅れて戻った結果を捨てる決まりの 1 か所**: 証拠の読み手の全ての操作・応答の待ち・上流の読み直しが、結果を使う前に
   * ここで確かめる）。単調な時計の後戻り（前に読んだ値より小さい）を見たら、時計の差として固定する（以後、全ての段が過ぎた扱い = 再起動まで）。
   */
  const stageClock = trackedMonotonicClockOf(
    () => deps.evidence?.monotonicNow() ?? performance.now(),
    () => note?.("handover clock check: the monotonic clock went backwards; new settlements and evidence-dependent reconciliation stop until restart"),
  );
  const monotonicRead = (): number | undefined => stageClock.read();
  const pastStageDeadline = (deadlineAt: number): boolean => pastDeadlineOn(stageClock, deadlineAt);
  /**
   * この core の単調な時計の読みは、全てこの 2 つ（と `pastStageDeadline`）を通す（期限を作る・比べるの全て。`monotonicNow` を直に読まない）。
   * 後戻りを見た後は、作る期限は全て過ぎている（-∞）、比べれば全て達している。
   */
  const stageNow = (): number => monotonicRead() ?? Number.NEGATIVE_INFINITY;
  const stageReached = (at: number): boolean => {
    const read = monotonicRead();
    return read === undefined || read >= at;
  };
  /**
   * 証拠の読み手を、段の期限で包む（結果を使う前に `pastStageDeadline`）。期限を過ぎて戻った結果は「まだ」（`budget_exhausted`）に替える
   * （観測・anchor・探索・状態・正規の block・実装・起動の検査の全て）。読み手が自分で同じ決まりを守ることには頼らない。
   */
  const evidence: HandoverEvidenceDeps | undefined =
    deps.evidence === undefined ? undefined : Object.freeze({ ...deps.evidence, reader: stageBoundReaderOf(deps.evidence.reader, stageClock) });
  /**
   * 印のある journal の store に、証拠の道の無い core（合成が読み手を渡さなかった）。**この core の中で**断る（合成の包みだけに頼らない）: 注文を作る・
   * 支払いを受ける入口（`open`・`purchase`）は、行を書く前・外を呼ぶ前に `inbound_unavailable` を返す。束縛の後に止まった注文への同じ credential の再送も
   * 同じ（証拠の道の無い続きは、`source_pending`・verify・予算の予約・settle を起こせてしまう）。ほかの入口: `recheckInclusion` は元から `unavailable`。
   * `reconcile`・`retrieve`・期限の timer は開けておく: 手元の照合（保管の数え直し・期限の行）と、発行済みの保管を読む・期限で消すだけで、決済も発行も
   * しない。`reconcile` の complete の掃き出し（外を呼ぶ）は zUSDC の受信の注文だけが対象で、印のある journal の配備（受信は x402 の USDC だけ）には
   * 対象の注文が無い。逆の組（印の無い journal に証拠の道）は、上で投げる。
   */
  const evidenceMissing = store.marked && evidence === undefined;
  const sleep = evidence?.sleep ?? ((ms: number): Promise<void> => new Promise((resolve) => void setTimeout(resolve, ms)));
  /**
   * 各境の時刻の検査（`docs/mainnet-public-i1-design.md` §3。印のある journal の注文だけ）。時計は 2 つで、役目を分ける:
   * - **単調な時計**（`evidence.monotonicNow`。読み手の期限と同じ）: 段の経過と期限（verify・settle の待ち、署名の段）。遅れて戻った結果はこれで捨てる。
   * - **壁の時計**（`now`）: 注文の期限（`acceptBy`・`issueBy`・offer の期限）。authorization の有効期間は chain の時刻（anchor）と比べる。
   * 2 つの時計の差（起動からの経過の違い）が許容を越えたら（進み・戻りとも）、その時から新しい決済を始めない（解くのは再起動）。
   */
  const timing = evidence?.timing;
  /** 応答の待ちの期限（証拠の道の無い core では使わない。表の読み方は印のある注文だけ）。 */
  const responseTiming = timing ?? MAINNET_STAGE_TIMING;
  // 起動の時の読み（単調な時計の後戻りの床も、ここから始まる）。
  const clockBase = evidence === undefined ? undefined : { wall: now(), mono: monotonicRead() ?? Number.NaN };
  let clockBroken = false;
  /** 時計の差（証拠の道のある core だけ）。一度越えたら戻らない。単調な時計の後戻り（`monotonicRead`）も同じ扱い。 */
  const clockSkewed = (): boolean => {
    if (timing === undefined || evidence === undefined || clockBase === undefined) return false;
    if (clockBroken) return true;
    const wall = now() - clockBase.wall;
    const at = monotonicRead();
    const mono = at === undefined ? Number.NaN : at - clockBase.mono;
    if (!Number.isFinite(wall) || !Number.isFinite(mono) || mono < 0 || Math.abs(wall - mono) > timing.clockSkewToleranceMs) {
      clockBroken = true;
      note?.("handover clock check: the wall clock and the monotonic clock disagree beyond the tolerance; new settlements stop until restart");
    }
    return clockBroken;
  };
  /**
   * 期限つきの札（単調な時計）: `work` の結果を、`ms` の内に戻った時だけ返す。期限を過ぎて戻った結果・期限までに戻らない結果は `late`（捨てる）。
   * `work` そのものは止めない（通信は adapter の期限で切れる）。待ちの timer は結果が戻れば外す。`work` が投げた時は値 `undefined`。
   */
  const withinStage = async <T>(ms: number, work: () => Promise<T>): Promise<{ readonly kind: "on_time"; readonly value: T | undefined } | { readonly kind: "late" }> => {
    const startedAt = monotonicRead();
    if (startedAt === undefined) return { kind: "late" };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((resolve) => {
      timer = setTimeout(() => resolve("expired"), ms);
      timer.unref?.();
    });
    try {
      const outcome = await Promise.race([work().then((value): { value: T | undefined } => ({ value }), (): { value: T | undefined } => ({ value: undefined })), expired]);
      if (outcome === "expired") return { kind: "late" };
      if (pastStageDeadline(startedAt + ms)) return { kind: "late" };
      return { kind: "on_time", value: outcome.value };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  /**
   * settle を呼ぶ直前の chain の時刻の検査（設計 §3。`timing` のある core だけ）。新しい `latest` の anchor を読み、束縛の行の authorization の
   * 有効期間と比べる: `validAfter < anchor の時刻`（等しい時は不可）、`validBefore − anchor の時刻 ≥ settle の待ち + 余裕`。満たさなければ理由（固定の語）。
   * anchor が読めない・期限を過ぎて戻った時は `source_time_unverified`（決済を始めない）。時計の差は `clock_check_failed`。
   */
  const settleTimeRefusalOf = async (bound: { readonly validAfter: string; readonly validBefore: string }): Promise<string | undefined> => {
    if (timing === undefined || evidence === undefined) return undefined;
    if (clockSkewed()) return "clock_check_failed";
    const read = await withinStage(timing.anchorReadMs, () => evidence.reader.readAnchor("latest", stageNow() + timing.anchorReadMs));
    const anchor = read.kind === "on_time" && isRecord(read.value) && read.value.kind === "anchor" ? read.value.anchor : undefined;
    if (anchor === undefined || typeof anchor.timestamp !== "bigint") return "source_time_unverified";
    if (clockSkewed()) return "clock_check_failed";
    let validAfter: bigint;
    let validBefore: bigint;
    try {
      validAfter = BigInt(bound.validAfter);
      validBefore = BigInt(bound.validBefore);
    } catch {
      return "approval_expired";
    }
    if (!(validAfter < anchor.timestamp)) return "approval_expired";
    if (validBefore - anchor.timestamp < BigInt(Math.ceil((timing.settleWaitMs + timing.marginMs) / 1000))) return "approval_expired";
    return undefined;
  };
  /** 注文の時点の設定の指紋（印のある journal の配備でも同じ作り。印と署名者は、控えの行を読む所 `unpaidFieldsOf` が 1 か所で求める）。 */
  const termsFingerprintOf = (profile: HandoverProfile): string => fingerprintOf(handoverAuthoritativeTermsOf(profile, termsHandoverOf()));
  /** 未払いの注文の控えの行を読む（印のある journal の配備は、印と署名者のある行だけ: 印の無い core が作った控えの注文は読めない注文）。 */
  const unpaidFieldsOf = (record: Readonly<Record<string, unknown>>): ReturnType<typeof handoverFieldsOf> => (evidence === undefined ? handoverFieldsOf(record) : markedUnpaidHandoverFieldsOf(record));
  /** 開示の文。返金の方針が `manual` の配備では、USDC の注文の `no_refund` を差し替える（`docs/refund-requirements.md` FR-R9）。 */
  // 上流が MPP の入口は、配備の返金の方針に依らず同じ集合（返金を約束しない）。x402 の入口だけが方針を見る。
  const disclosuresFor = (pay: HandoverPay, rail?: "mpp"): readonly HandoverDisclosure[] => handoverDisclosuresOf(pay, rail === "mpp" ? "mpp" : deps.refundsManual === true);
  let closed = false;
  /**
   * 上限の検査を通り、昇格の途中にある購入の paymentId。未決済の昇格の上限には、このうち **まだ store に無いもの** だけを足して比べる
   *（`created` が store に入った後は store の数が数えるので、二重に数えない）。
   */
  const promotionsInFlight = new Set<string>();
  const promotionsNotYetStored = (): number => {
    let count = 0;
    for (const id of promotionsInFlight) if (store.byPaymentId(id) === undefined) count += 1;
    return count;
  };

  // 構成の検査: プロファイルごとに受信 rail があること。x402 の受信は `maxTimeoutSeconds` が要る（注文の受信の期限。設計 §4.2）。
  for (const profile of handover.profiles) {
    // 上流が MPP のプロファイルは、その方式の送信 rail（`outboundMpp`）があるときだけ（無ければ起動しない）。
    if (profile.rail === "mpp" && deps.outboundMpp === undefined) throw new Error(`handover profile ${profile.profileId}: rail "mpp" needs the Tempo outbound rail`);
    const inbound = deps.inbound[profile.profileId];
    if (inbound === undefined) throw new Error(`handover profile ${profile.profileId} has no inbound rail`);
    if (profile.sourceRail === "x402" && !(Number.isSafeInteger(inbound.maxTimeoutSeconds) && (inbound.maxTimeoutSeconds as number) > 0)) {
      throw new Error(`handover profile ${profile.profileId}: the x402 inbound rail needs maxTimeoutSeconds`);
    }
  }

  /** キー単位の直列化（`orchestrator.ts` の `withKey` と同じ作り。あちらは closure の中で、外から使えない）。 */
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

  /** 注文の鍵（設計 §4）。注文の作成・検索・購入（T-6b）が同じ鍵を取る。 */
  function withOrder<T>(orderDigest: string, run: () => Promise<T>): Promise<T> {
    return withKey(`handover-order\u0000${orderDigest}`, run);
  }

  async function withLease<T>(lease: GateLease, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } finally {
      lease.release();
    }
  }

  async function stop(point: HandoverStopPoint, paymentId?: string): Promise<void> {
    await deps.hooksForTest?.stop?.(point, paymentId);
  }

  /** 保管の値（設計 §6.3）。発行の記録の sha256・名前・期限と一致したときだけ返す。 */
  function readStored(intent: Intent): { readonly headerName: string; readonly headerValue: string; readonly expiresAtMs: number } | undefined {
    const issuance = intent.handover?.issuance;
    if (issuance === undefined) return undefined;
    try {
      const got = vault.get(intent.paymentId, issuance.headerSha256);
      if (!got.ok || got.credential.headerName !== issuance.headerName || got.credential.expiresAtMs !== issuance.expiresAtMs) return undefined;
      return got.credential;
    } catch {
      return undefined;
    }
  }

  /** 設計 §7 の 1 行目（署名の値が載る唯一の結果）。 */
  function issuedResultOf(intent: Intent, headerName: string, headerValue: string, expiresAtMs: number): HandoverIssuedResult {
    return {
      kind: "issued",
      paymentId: intent.paymentId,
      upstream: { url: intent.handover?.url ?? "", method: "GET" },
      header: { name: headerName, value: headerValue },
      expiresAt: expiresAtMs,
      view: viewOf(intent),
      disclosures: disclosuresOf(intent.handover),
    };
  }

  /** 注文の記録からの開示（方式ごとの集合）。記録が読めない注文は方式が分からないので、今と同じ x402・USDC の集合。 */
  function disclosuresOf(recorded: IntentHandover | undefined): readonly HandoverDisclosure[] {
    // 記録が読めない注文には、返金の方針が `manual` の配備でも、手作業の返金を約束しない（`no_refund` のまま）: 方式が分からず、
    // 上流が MPP の注文かもしれない（その注文は返金の区分でも R にならない。`docs/handover-mpp-upstream-design.md` §7、レビュー R-i M3）。
    if (recorded === undefined) return handoverDisclosuresOf("usdc", false);
    return disclosuresFor(recorded.pay, recorded.rail);
  }

  /**
   * 昇格した注文の状態（設計 §7 の表。`open`・`retrieve`・購入の再送が同じ関数を通る）。
   */
  /** 購入の写し。印のある journal の注文は、受信レグの見せ方を記録 §6 の表（`store.sourceDisclosureFor`）で決める。 */
  function viewOf(intent: Intent, nowMs: number = now()): HandoverPaymentView {
    return handoverViewOf(intent, nowMs, store.markedViewFactsFor(intent.paymentId));
  }

  function stateOfPromoted(intent: Intent): HandoverStateResult {
    const nowMs = now();
    const view = viewOf(intent, nowMs);
    const disclosures = disclosuresOf(intent.handover);
    const disclosure = view.sourceDisclosure;
    // 印のある journal の注文（買い手に見せる状態の表。タスク P-T5c）: 発行済みの署名の取り直しは今の決まりのまま（記録 §4「停止の間も…取り直し…は動く」）。
    // それ以外は、受信レグの見せる状態を先に当てる: 確定した支払いがあるが発行しない → `paid_no_credential`、失われた決着・閉じた注文 → `payment_not_completed`、
    // まだ言えない（外れ・格上げ・受け付けただけ）→ `payment_unresolved`（状態が `source_settled`・`paid_undelivered` でも「払われた」とは言わない）。
    if (disclosure !== undefined && intent.status !== "credential_issued") {
      if (disclosure === "paid_not_issued") return { kind: "paid_no_credential", view, disclosures };
      if (disclosure === "settlement_lost") return { kind: "payment_not_completed", view, reason: "settlement_lost", disclosures };
      if (intent.status === "closed") {
        const closedReason = store.markedOrderOf(intent.paymentId)?.closed;
        return { kind: "payment_not_completed", view, ...(closedReason === undefined ? {} : { reason: closedReason }), disclosures };
      }
      if (disclosure === "unresolved" && intent.status !== "created") return { kind: "payment_unresolved", view, disclosures };
    }
    switch (intent.status) {
      case "credential_issued":
        if (view.handover === undefined || view.handover.artifact !== "stored") return { kind: "handover_credential_expired", view };
        // 取り直し（設計 §6.3・§7）: 保管を読み、sha256 が記録と一致したときだけ値を返す。無い・壊れている → 固定の応答（再署名しない）。
        {
          // 印のある journal の注文（設計 §2.4、タスク P-T6）: 発行の行が、journal の追記の失敗なく控えまで進んでいる時だけ公開する（失敗・遅れ・不確かな
          // 控えの間は、保管を読まない）。再起動の後は、起動が控えを journal の最後まで進めるので公開できる。
          if (store.marked && !store.markedIssuedRowSynced(intent.paymentId)) return { kind: "handover_credential_unavailable", view };
          const stored = readStored(intent);
          return stored === undefined ? { kind: "handover_credential_unavailable", view } : issuedResultOf(intent, stored.headerName, stored.headerValue, stored.expiresAtMs);
        }
      case "created":
        // 結び付きの無い `created`（昇格の直後に止まった）は開いた注文（設計 §5.5）。結び付きがあれば進行中。
        return intent.boundCredential === undefined ? { kind: "order_open" } : { kind: "payment_unresolved", view, disclosures };
      case "source_failed":
        return { kind: "payment_not_completed", view, ...(intent.terminalReason === undefined ? {} : { reason: intent.terminalReason }), disclosures };
      case "source_settled":
      case "paid_undelivered":
        return { kind: "paid_no_credential", view, disclosures };
      case "unknown":
        // 受信が成立した後の `unknown`（発行の側が不明）と、受信そのものが不明の `unknown` を分ける。
        return view.legs.source === "settled" ? { kind: "paid_no_credential", view, disclosures } : { kind: "payment_unresolved", view, disclosures };
      default:
        // `source_pending` と、この口では起きない状態。分からないものは「未確定」（fail closed）。
        return { kind: "payment_unresolved", view, disclosures };
    }
  }

  type Lookup =
    | { readonly kind: "none" }
    | { readonly kind: "ambiguous" }
    | { readonly kind: "promoted"; readonly intent: Intent }
    | { readonly kind: "unpaid"; readonly quote: LedgerQuote };

  /**
   * `orderDigest` で注文を引く（設計 §4.1）。journal（昇格した注文）を先に見て、無ければ控え（未払いの注文）。**注文の鍵の中で呼ぶこと。**
   * journal に同じ digest の記録が 2 つあれば曖昧（どちらも引かない）。期限の切れた未払いの注文は控えが落としているので `none`。
   */
  function lookup(principalId: string, orderDigest: string): Lookup {
    const journaled = store.handoverByOrderDigest(orderDigest);
    if (journaled.kind === "ambiguous") return { kind: "ambiguous" };
    if (journaled.kind === "found") {
      const intent = store.byPaymentId(journaled.paymentId);
      // 索引にあるのに引けない・principal が違う（digest は principal を含むので起きない）→ 曖昧と同じ扱い（fail closed: 新しい注文も作らない）。
      if (intent === undefined || intent.principalId !== principalId) return { kind: "ambiguous" };
      return { kind: "promoted", intent };
    }
    const quote = ledger.byRequest(principalId, handoverLedgerKeyOf(orderDigest));
    return quote === undefined ? { kind: "none" } : { kind: "unpaid", quote };
  }

  /**
   * 既存の注文を返す道（`open`・`retrieve`）の引き方（設計 §4 の一覧の変更）: 未払いの注文の資源が今の一覧に無ければ、期限の切れた注文と同じ `none`
   * （作り直しは注文の作成が一覧で断る）。記録の読めない行は今までどおり（期限で消えるまで開いたまま）。昇格した注文（発行済みを含む）は照らさない。
   */
  function lookupExisting(principalId: string, orderDigest: string): Lookup {
    const found = lookup(principalId, orderDigest);
    return found.kind === "unpaid" && unpaidOutsideAllowlist(found.quote) ? { kind: "none" } : found;
  }

  /** 未払いの注文の資源（URL）と受取先（記録した上流の offer の `payTo`）が、今の一覧の外か。記録の読めない行は外にしない（今までどおり）。 */
  function unpaidOutsideAllowlist(quote: LedgerQuote): boolean {
    const recorded = unpaidFieldsOf(quote.record).handover;
    return recorded !== undefined && !upstreamAllowed(recorded.profileId, recorded.url, recorded.upstreamOffer.payTo);
  }

  /** 既にある注文への、支払いの無い GET の応答（設計 §4 の 2・§4.1・§7）。**offer は返さない。** */
  function stateOfExisting(found: Exclude<Lookup, { kind: "none" }>, pay: string, url: string): HandoverStateResult {
    if (found.kind === "ambiguous") {
      note?.("handover order index is ambiguous for a requested order; answering not_found");
      return { kind: "not_found" };
    }
    if (found.kind === "promoted") {
      const recorded = found.intent.handover;
      // 記録が読めない（`handoverInvalid`）注文は入口・上流を照合できない。状態だけを返す（射影は付かない）。
      // 比べるのは入口の名前（`docs/handover-mpp-upstream-design.md` §3。x402 の注文では `pay` と同じ値）。
      if (recorded !== undefined && (handoverEntryOf(recorded) !== pay || recorded.url !== url)) return { kind: "order_mismatch" };
      return stateOfPromoted(found.intent);
    }
    const recorded = unpaidFieldsOf(found.quote.record).handover;
    // 控えの行が読めない: その値の注文は「ある」が使えない。期限で消えるまで開いたまま（新しい注文を重ねない）。
    if (recorded === undefined) return { kind: "order_open" };
    if (handoverEntryOf(recorded) !== pay || recorded.url !== url) return { kind: "order_mismatch" };
    return { kind: "order_open" };
  }

  function settleWindowOf(inboundRail: HandoverCoreDeps["inbound"][string]["rail"], offer: InboundOffer): number | undefined {
    if (typeof inboundRail.settleWindowOf !== "function") return undefined;
    let value: unknown;
    try {
      value = inboundRail.settleWindowOf(offer);
    } catch {
      return undefined;
    }
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
  }

  /** 新しい注文を作る（設計 §4 の 3〜8）。**注文の鍵の中で、その値に注文が無いことを確かめた後に呼ぶ。** */
  /**
   * `terms` は `open` が最初の待ちの前に作った注文の条件の写し（`orderTermsOf`）。この関数は設定（`handover`）を直に読まない: 注文の値（期限・価格・
   * 上限の検査・MPP の上限）と指紋は、どちらもこの写しから作る。
   */
  async function createOrder(input: HandoverOpenInput, orderDigest: string, terms: typeof handover): Promise<HandoverOpenResult> {
    const refuse = (refusal: HandoverOrderRefusal): HandoverOrderRefusal => refusal;
    // 受付は再起動の照合（`reconcile`）が済むまで開かない（設計 §8）。保管の数え直しが済んだ印で見る。
    if (!vault.snapshot().reconciled) return refuse({ kind: "handover_unavailable", reason: "not_reconciled" });
    // 入口の名前（URL の `{entry}`。一意）でプロファイルを引く。x402 の入口は今と同じ決まり（`entry` が `pay` と同じもの）。
    const byEntry = handoverProfileByEntryOf(terms, input.pay);
    const profile = byEntry?.rail === "mpp" ? byEntry : handoverProfileOf(terms, input.pay);
    if (profile === undefined) return refuse({ kind: "unknown_pay" });
    // 上流が MPP の注文は、その方式の送信 rail と `handover.tempo` があるときだけ（構成の検査で確かめてある。ここでも閉じる）。
    const mppRail = profile.rail === "mpp" ? deps.outboundMpp : undefined;
    const tempoLimits = profile.rail === "mpp" ? terms.tempo : undefined;
    if (profile.rail === "mpp" && (mppRail === undefined || tempoLimits === undefined)) return refuse({ kind: "handover_unavailable", reason: "outbound_unavailable" });
    const parsed = parseUpstreamUrl(input.url, { denyHosts });
    if (!parsed.ok) return refuse({ kind: "invalid_upstream_url", reason: parsed.reason });
    // 承認した上流の一覧（設計 §4）: 読み取りの要求の前に、送る URL の文字列そのものを照らす。外なら何も送らない（固定の語。URL を写さない）。
    if (!upstreamAllowed(profile.profileId, parsed.url)) return refuse({ kind: "invalid_upstream_url", reason: UPSTREAM_NOT_APPROVED });
    // 期限の整合: 未払いの注文は `issueBy` まで控えに置く。控えが持てる寿命を超える設定では注文を作らない。
    const lifetimeMs = terms.acceptSeconds * 1000 + terms.issueGraceMs;
    if (!(Number.isSafeInteger(lifetimeMs) && lifetimeMs > 0 && lifetimeMs <= MAX_QUOTE_LIFETIME_MS)) {
      return refuse({ kind: "handover_unavailable", reason: "deadline_exceeds_retention" });
    }
    if (ledger.unusable) return refuse({ kind: "handover_unavailable", reason: "ledger_unusable" });
    if (budget.blocked !== undefined) return refuse({ kind: "handover_unavailable", reason: "budget_blocked" });
    const inbound = deps.inbound[profile.profileId];
    if (inbound === undefined) return refuse({ kind: "handover_unavailable", reason: "inbound_unavailable" });
    // 印のある journal の配備: 停止の中では新しい注文を作らない。この注文で署名に使う署名者（今の設定の署名者）が無ければ作らない。
    const outboundSigner = evidence === undefined ? undefined : store.liveOutboundSigner;
    if (evidence !== undefined && store.markedHalted) return refuse({ kind: "handover_unavailable", reason: "halted" });
    // 回復の柵の中（確かめの済んでいない注文が残っている）でも作らない。記録した停止とは別の理由で答える。
    if (evidence !== undefined && store.recoveryPending) return refuse({ kind: "handover_unavailable", reason: "recovery_pending" });
    if (evidence !== undefined && outboundSigner === undefined) return refuse({ kind: "handover_unavailable", reason: "outbound_unavailable" });

    // 門: quote の受付（送信元・全体の頻度と同時数、未払いの注文の数）。通らなければ I/O をしない（設計 §4 の 3）。
    const sourceTag = typeof input.sourceTag === "string" && SOURCE_TAG_PATTERN.test(input.sourceTag) ? input.sourceTag : undefined;
    const admitted = gate.admitQuote(sourceTag ?? input.principalId, ledger.outstanding());
    if (!admitted.ok) {
      return admitted.reason === "outstanding_quotes"
        ? refuse({ kind: "handover_capacity", reason: "outstanding_orders" })
        : refuse({ kind: "rate_limited", reason: admitted.reason, retryAfterMs: retryAfterOf(admitted.reason, now()) });
    }
    return withLease(admitted.lease, async (): Promise<HandoverOpenResult> => {
      // 上流の読み取り（設計 §4 の 4）: 宛先ホストの枠を取ってから送り、読み終えたら返す。
      const host = gate.admitHost(parsed.host);
      if (!host.ok) return refuse({ kind: "rate_limited", reason: host.reason, retryAfterMs: retryAfterOf(host.reason, now()) });
      const read = await withLease(host.lease, async (): Promise<{ readonly offers: readonly DestinationOffer[]; readonly challenge: unknown } | undefined> => {
        await stop("order_before_discover");
        const discoverOnce = async (): Promise<{ readonly offers: readonly DestinationOffer[]; readonly challenge: unknown } | undefined> => {
          try {
            const found = await (mppRail === undefined ? outbound.discover(profile.profileId, { url: parsed.url, method: "GET" }) : mppRail.discover(profile.profileId, { url: parsed.url, method: "GET" }));
            const discovered = found.offers;
            return Array.isArray(discovered) ? { offers: discovered, challenge: found.challenge } : undefined;
          } catch {
            return undefined;
          }
        };
        // 印のある journal の配備（設計 §3）: 最初の読み取りも、読み直しと同じ段の期限（`upstreamReadMs`、単調な時計）の内に戻った時だけ使う。
        return evidence === undefined ? discoverOnce() : withinStage(responseTiming.upstreamReadMs, discoverOnce).then((answer) => (answer.kind === "on_time" ? answer.value : undefined));
      });
      if (read === undefined) return refuse({ kind: "upstream_failed", reason: "offer_unavailable" });
      const offers = read.offers;
      // 動的と同じ規則（`dynamic.ts` の quote）: adapter が検査を通したものの先頭。支払いの欄だけもう一度見る。
      const selected = offers.find(
        (offer) =>
          offer.scheme === profile.destination.scheme &&
          offer.network === profile.destination.network &&
          AMOUNT_PATTERN.test(offer.amount) &&
          BigInt(offer.amount) <= BigInt(profile.maxUpstreamAmount) &&
          offer.amount !== "0",
      );
      if (selected === undefined) return refuse({ kind: "upstream_failed", reason: "no_matching_offer" });
      // 承認した上流の一覧（設計 §4）: 選んだ offer の受取先が、その行の受取先に無ければ注文を作らない（決済・署名へ進む道を作らない）。
      if (!upstreamAllowed(profile.profileId, parsed.url, selected.payTo)) return refuse({ kind: "invalid_upstream_url", reason: UPSTREAM_NOT_APPROVED });

      // 上流が MPP（`docs/handover-mpp-upstream-design.md` §4.2・§4.3）: 大きさの見積もり → 手数料の見積もり → cap。
      // 見積もりの RPC は外部への読取なので、門の quote の受付（この lease）の内側でだけ行う（宛先ホストの枠は返した後）。
      let cap: { readonly maxFee: string; readonly estimate: { readonly gas: string; readonly maxFeePerGas: string; readonly bound: string; readonly atMs: number } } | undefined;
      if (profile.rail === "mpp" && mppRail !== undefined && tempoLimits !== undefined) {
        if (!mppCredentialFits(mppRail, profile.profileId, selected, read.challenge, tempoLimits.maxCredentialBytes)) return refuse({ kind: "upstream_failed", reason: "credential_too_large" });
        let estimated: unknown;
        try {
          estimated = await mppRail.estimateFee(profile.profileId, selected, read.challenge);
        } catch {
          return refuse({ kind: "upstream_failed", reason: "fee_unavailable" });
        }
        const gas = isRecord(estimated) ? estimated["gas"] : undefined;
        const maxFeePerGas = isRecord(estimated) ? estimated["maxFeePerGas"] : undefined;
        const bound = isRecord(estimated) ? estimated["bound"] : undefined;
        if (typeof gas !== "string" || typeof maxFeePerGas !== "string" || typeof bound !== "string" || !AMOUNT_PATTERN.test(gas) || !AMOUNT_PATTERN.test(maxFeePerGas) || !AMOUNT_PATTERN.test(bound)) {
          return refuse({ kind: "upstream_failed", reason: "fee_unavailable" });
        }
        const maxFee = capOf(pricingViewOf(profile), bound);
        if (maxFee === undefined) return refuse({ kind: "upstream_failed", reason: "fee_unavailable" });
        // cap が設定の上限を超える注文は作らない（402 にしない。要件 AC-M8 の前半）。
        if (BigInt(maxFee) > BigInt(profile.destination.maxFee)) return refuse({ kind: "upstream_failed", reason: "fee_over_limit" });
        cap = { maxFee, estimate: { gas, maxFeePerGas, bound, atMs: now() } };
      }

      // 価格（設計 §4 の 5）と、1 件の上限・予算の区分（検査だけ）。
      const priced = priceOf(pricingViewOf(profile), selected.amount, cap);
      if (priced === undefined) return refuse({ kind: "upstream_failed", reason: "amount_unrepresentable" });
      const pricing: HandoverPricing = {
        upstreamAmount: priced.upstreamAmount,
        converted: priced.converted,
        fee: priced.fee,
        total: priced.total,
        ...(cap === undefined ? {} : { maxFee: cap.maxFee, estimate: cap.estimate }),
      };
      const overLimit = handoverBudgetCheck(terms.budget, budget, handoverReservationOf(profile, pricing));
      if (overLimit !== undefined) return refuse({ kind: "over_limit", reason: overLimit });

      // 作成の乱数と期限（設計 §4 の 6・§4.2）。どれも絶対時刻で、ここで決めた値を控えと（昇格のとき）journal に写す。
      const gen = Buffer.from(randomBytes(16)).toString("hex");
      if (!/^[0-9a-f]{32}$/.test(gen)) return refuse({ kind: "handover_unavailable", reason: "record_invalid" });
      const binding = handoverBindingOf(profile.profileId, parsed.url, orderDigest, gen);
      const requestId = handoverRequestIdOf(orderDigest, gen);
      const issuedAtMs = now();
      const acceptBy = issuedAtMs + terms.acceptSeconds * 1000;
      const issueBy = acceptBy + terms.issueGraceMs;
      // x402（USDC）: 受信の期限は core が決める（`acceptBy + maxTimeoutSeconds`）。subetha-exact（zUSDC）は facilitator の注文の期限。
      const expiresAtSeconds = profile.sourceRail === "x402" ? Math.floor(acceptBy / 1000) + (inbound.maxTimeoutSeconds as number) : undefined;
      await stop("order_before_offer");
      let sourceOffer: InboundOffer;
      try {
        sourceOffer = await inbound.rail.createOffer({
          routeId: profile.profileId,
          amount: pricing.total,
          asset: profile.source.asset,
          network: profile.source.network,
          routeBinding: binding,
          nowMs: issuedAtMs,
          requester: { principalId: input.principalId, requestId, ...(sourceTag === undefined ? {} : { sourceTag }) },
          entry: HANDOVER_ENTRY,
          ...(expiresAtSeconds === undefined ? {} : { expiresAtSeconds }),
        });
      } catch (error) {
        // `order_exists`・`order_window_short` を含む（設計 §4.1・§4.2）。402 にしない。
        if (error instanceof InboundOfferError) {
          const reason: OfferRefusalDetail | undefined = OFFER_REFUSAL_DETAILS.has(error.detail) ? error.detail : undefined;
          return refuse({ kind: error.code, ...(reason === undefined ? {} : { reason }), ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }) });
        }
        return refuse({ kind: "source_offer_unavailable" });
      }
      const extra = (typeof sourceOffer === "object" && sourceOffer !== null ? sourceOffer.extra : undefined) as InboundOffer["extra"] | undefined;
      const quoteId = extra?.challengeNonce;
      const offerExpiresAtSeconds = extra?.expiresAt;
      if (
        extra === undefined ||
        sourceOffer.amount !== pricing.total ||
        sourceOffer.asset !== profile.source.asset ||
        sourceOffer.network !== profile.source.network ||
        extra.routeBinding !== binding ||
        extra["entry"] !== HANDOVER_ENTRY ||
        typeof quoteId !== "string" ||
        quoteId === "" ||
        typeof offerExpiresAtSeconds !== "number" ||
        !Number.isSafeInteger(offerExpiresAtSeconds) ||
        offerExpiresAtSeconds * 1000 <= issuedAtMs ||
        typeof sourceOffer.payTo !== "string" ||
        sourceOffer.payTo === "" ||
        // USDC: 受取先はこの口に専用のアドレス、期限は core の決めた値そのもの。
        (profile.source.payTo !== undefined && sourceOffer.payTo.toLowerCase() !== profile.source.payTo.toLowerCase()) ||
        (expiresAtSeconds !== undefined && (offerExpiresAtSeconds !== expiresAtSeconds || sourceOffer.maxTimeoutSeconds !== inbound.maxTimeoutSeconds))
      ) {
        return refuse({ kind: "source_terms_mismatch" });
      }
      // journal の識別子と重なる quoteId は使わない（昇格の `created` が拒まれる）。
      if (store.byQuoteId(quoteId) !== undefined) return refuse({ kind: "handover_unavailable", reason: "ledger_conflict" });

      // 記録（設計 §4 の 7）: 控えに 1 行。中身は昇格のときの `created` 行そのもの（注文の値は無い。digest だけ）。
      const paymentId = deps.nextPaymentId();
      const settleWindow = settleWindowOf(inbound.rail, sourceOffer);
      const plain = handoverCreatedPatch({
        quoteId,
        principalId: input.principalId,
        requestId,
        source: { amount: pricing.total, asset: profile.source.asset, network: profile.source.network, offer: sourceOffer, ...(settleWindow === undefined ? {} : { settleWindow }) },
        destination: { quoted: selected.amount, asset: selected.asset, network: selected.network },
        quoteFingerprint: fingerprintOf(selected),
        approvalDeadlineMs: acceptBy,
        handover: {
          orderDigest,
          pay: profile.pay,
          // 入口の名前と方式は、上流が MPP の注文にだけ書く（x402 の行は 1 欄も変えない）。
          ...(profile.rail === "mpp" ? { entry: profile.entry, rail: "mpp" as const } : {}),
          profileId: profile.profileId,
          url: parsed.url,
          gen,
          upstreamOffer: selected,
          pricing,
          acceptBy,
          issueBy,
          // 注文の値と同じ写しから（今の設定からではない）。
          termsFingerprint: fingerprintOf(handoverAuthoritativeTermsOf(profile, terms)),
        },
      });
      // 印のある journal の配備: 注文の行に、印（`evidence: 1`）と、この注文で署名に使う署名者を書く（設計 §2.4。昇格の時の `created` 行そのもの）。
      // 上流の offer（`upstreamOffer`）と URL（`url`）は、発行の時に署名の口へ渡す値そのもの（発行は、この行の値を渡し、照らし合わせもこの行の値と比べる）。
      const record = outboundSigner === undefined ? plain : { ...plain, handover: { ...(plain["handover"] as Record<string, unknown>), evidence: 1, outboundSigner } };
      // 書く前に、store の専用の復元が読める形であることを確かめる（読めない行を控えに置かない）。
      if (unpaidFieldsOf(JSON.parse(JSON.stringify(record)) as Record<string, unknown>).handover === undefined) {
        return refuse({ kind: "handover_unavailable", reason: "record_invalid" });
      }
      await stop("order_before_record", paymentId);
      try {
        await ledger.put({ quoteId, paymentId, principalId: input.principalId, requestId: handoverLedgerKeyOf(orderDigest), deadlineMs: issueBy, record });
      } catch (error) {
        if (error instanceof LedgerRecordTooLargeError) return refuse({ kind: "order_too_large" });
        if (error instanceof LedgerDuplicateError) return refuse({ kind: "handover_unavailable", reason: "ledger_conflict" });
        if (error instanceof LedgerLifetimeError) return refuse({ kind: "handover_unavailable", reason: "deadline_exceeds_retention" });
        // 書けたかどうか分からない控えは使わない（控えは以後 `unusable`）。
        return refuse({ kind: "handover_unavailable", reason: "ledger_write_failed" });
      }
      const written = ledger.get(quoteId);
      const stored = written === undefined ? undefined : unpaidFieldsOf(written.record).handover;
      if (written === undefined || stored === undefined) return refuse({ kind: "handover_unavailable", reason: "ledger_write_failed" });
      await stop("order_after_record", paymentId);
      // 応答（設計 §4 の 8）: 控えに書いた行を読み戻した値から組む。
      const writtenOffer = (written.record["source"] as { readonly offer: InboundOffer }).offer;
      return {
        kind: "created",
        paymentId: written.paymentId,
        pay: stored.pay,
        profileId: stored.profileId,
        resourceUrl: handoverResourceUrlOf(deps.canonicalBaseUrl, handoverEntryOf(stored)),
        offer: writtenOffer,
        upstream: { url: stored.url, method: "GET" },
        pricing: stored.pricing,
        deadlines: { acceptBy: stored.acceptBy, offerExpiresAt: writtenOffer.extra.expiresAt * 1000, issueBy: stored.issueBy },
        disclosures: disclosuresOf(stored),
      };
    });
  }

  async function open(input: HandoverOpenInput): Promise<HandoverOpenResult> {
    if (closed) return { kind: "handover_unavailable", reason: "closed" };
    if (evidenceMissing) return { kind: "handover_unavailable", reason: "inbound_unavailable" };
    const orderDigest = handoverOrderDigestOf(input.principalId, input.order);
    if (orderDigest === undefined) return { kind: "invalid_order" };
    // 注文の条件の写し（最初の待ちの前）。新しい注文を作る時は、注文の値も指紋もこの写しだけから作る。
    const terms = orderTermsOf();
    return withOrder(orderDigest, async () => {
      if (closed) return { kind: "handover_unavailable", reason: "closed" };
      let found = lookupExisting(input.principalId, orderDigest);
      if (found.kind === "promoted") {
        const unavailable = await settleIssued(found.intent);
        if (unavailable !== undefined) return unavailable;
        found = lookupExisting(input.principalId, orderDigest);
      }
      if (found.kind !== "none") return stateOfExisting(found, input.pay, input.url);
      // 一覧の外になった古い未払いの注文（期限切れと同じ扱い）は、控えの鍵を期限まで持ち続ける。同じ注文の値の作り直しは、上流を読む前に
      // 固定の語で断る（読み取りの後に控えの衝突で断ると、要求が 1 回出てしまう）。期限で控えから消えた後は、新しい注文を作れる。
      const held = lookup(input.principalId, orderDigest);
      if (held.kind === "unpaid") return { kind: "handover_unavailable", reason: "ledger_conflict" };
      return createOrder(input, orderDigest, terms);
    });
  }

  async function retrieve(input: HandoverOrderInput): Promise<HandoverRetrieveResult> {
    if (closed) return { kind: "handover_unavailable", reason: "closed" };
    const orderDigest = handoverOrderDigestOf(input.principalId, input.order);
    if (orderDigest === undefined) return { kind: "invalid_order" };
    return withOrder(orderDigest, async () => {
      if (closed) return { kind: "handover_unavailable", reason: "closed" };
      let found = lookupExisting(input.principalId, orderDigest);
      if (found.kind === "promoted") {
        const unavailable = await settleIssued(found.intent);
        if (unavailable !== undefined) return unavailable;
        found = lookupExisting(input.principalId, orderDigest);
      }
      return found.kind === "none" ? { kind: "not_found" } : stateOfExisting(found, input.pay, input.url);
    });
  }

  /* ──────────────────────────────────────────────────────────────────────────────
   * 購入（設計 §5.1・§5.3・§5.5。T-6b: 最初の credential から `source_settled` まで）
   * ────────────────────────────────────────────────────────────────────────────── */

  /** journal への追記。書けなければ `JournalWriteError`（実行を閉じ、先の段へ進まない。設計 §8）。 */
  /** 1 つの注文の行を書く口（既定は store の追記。確かめ直しの操作は、store から受けた自分だけの口を使う: `runObservationRecovery`）。 */
  type RowWriter = (event: string, patch: Readonly<Record<string, unknown>>) => Promise<void>;

  async function journalAppend(paymentId: string, event: string, patch: Readonly<Record<string, unknown>>): Promise<void> {
    try {
      await store.append(paymentId, event, patch);
    } catch {
      throw new JournalWriteError();
    }
  }

  /**
   * 保管の枠を取る（設計 §5.1 の 4）。x402 の注文は今と同じ呼び出し（上限を渡さない = 3072）。
   * 上流が MPP の注文は、方式の 1 件の上限（`handover.tempo.maxCredentialBytes`）で取る（`docs/handover-mpp-upstream-design.md` §6）。
   */
  function reserveVault(paymentId: string, profile: HandoverProfile): boolean {
    if (profile.rail !== "mpp") return vault.reserve(paymentId);
    return handover.tempo === undefined ? false : vault.reserve(paymentId, handover.tempo.maxCredentialBytes);
  }

  /** 保管の枠を返す（設計 §5.1 の 4）。返せなければ枠は保たれたまま（保管の設計どおり）で、固定の文を残す。 */
  function releaseVault(paymentId: string): void {
    let released = false;
    try {
      released = vault.release(paymentId);
    } catch {
      released = false;
    }
    if (!released) note?.(`handover vault reservation could not be released (paymentId=${paymentId}); the capacity stays held`);
  }

  /** 注文の時点の設定が今の設定と同じか（設計 §2 の指紋）。同じなら今のプロファイル。 */
  function currentProfileOf(recorded: IntentHandover): HandoverProfile | undefined {
    const profile = handover.profiles.find((candidate) => candidate.profileId === recorded.profileId);
    // 方式（x402 / MPP）・`pay`・入口の名前が注文と同じプロファイルだけ。上流が MPP なら、その方式の rail と `handover.tempo` があること。
    if (profile === undefined || (profile.rail === "mpp") !== (recorded.rail === "mpp") || profile.pay !== recorded.pay || profile.entry !== handoverEntryOf(recorded)) return undefined;
    if (profile.rail === "mpp" && (deps.outboundMpp === undefined || handover.tempo === undefined)) return undefined;
    return recorded.termsFingerprint === termsFingerprintOf(profile) ? profile : undefined;
  }

  /** adapter の同期の `preflight`（設計 §5.1 の 3 (c)）。通れば `undefined`、落ちれば固定の理由。 */
  function preflightRefusal(inbound: HandoverInbound, offer: InboundOffer, credential: PaymentCredential): "offer_expired" | "offer_mismatch" | "route_binding_mismatch" | "credential_mismatch" | "preflight_failed" | undefined {
    if (typeof inbound.rail.preflight !== "function") return "preflight_failed";
    let result: unknown;
    try {
      result = inbound.rail.preflight(offer, credential, now());
    } catch {
      return "preflight_failed";
    }
    if (isRecord(result) && result["ok"] === true) return undefined;
    const reason = isRecord(result) ? result["reason"] : undefined;
    return typeof reason === "string" && SAFE_PREFLIGHT_REASONS.has(reason) ? (reason as "offer_expired" | "offer_mismatch" | "route_binding_mismatch" | "credential_mismatch") : "preflight_failed";
  }

  type LocalCheck =
    | { readonly ok: true; readonly profile: HandoverProfile; readonly validBefore: number }
    | { readonly ok: false; readonly reason: HandoverNotAcceptedReason; readonly presentedValidBefore?: number };

  /**
   * 手元の検査（設計 §5.1 の 3）。facilitator も上流も呼ばない。何も書かない。
   * `presentedValidBefore` は署名の検査 (a) が通ったときだけ付く（本物でない署名の期限は示さない）。
   */
  async function localChecks(recorded: IntentHandover, inbound: HandoverInbound, offer: InboundOffer, credential: PaymentCredential, presented: HandoverPresented): Promise<LocalCheck> {
    // (a) 署名が本物か。
    let genuine = false;
    try {
      genuine = typeof inbound.rail.checkSignature === "function" && (await inbound.rail.checkSignature(offer, credential)) === true;
    } catch {
      genuine = false;
    }
    if (!genuine) return { ok: false, reason: "signature_invalid" };
    let validBefore: number;
    try {
      validBefore = Number(BigInt(presented.authorization.validBefore).toString(10));
    } catch {
      return { ok: false, reason: "credential_mismatch" };
    }
    if (!Number.isSafeInteger(validBefore) || validBefore <= 0) return { ok: false, reason: "credential_mismatch" };
    const refused = (reason: HandoverNotAcceptedReason): LocalCheck => ({ ok: false, reason, presentedValidBefore: validBefore });
    // (b) 買い手の `accepted` の 8 項目。
    if (!acceptedMatches(presented.accepted, offer)) return refused("accepted_mismatch");
    // (c) adapter の同期の検査（`to`・`value`・`validAfter`・`validBefore`・`extra` の鍵）。
    const preflight = preflightRefusal(inbound, offer, credential);
    if (preflight !== undefined) return refused(preflight);
    // (d) 受付の期限と設定の指紋。
    if (!(recorded.acceptBy > 0) || now() >= recorded.acceptBy) return refused("order_expired");
    // 印のある journal の注文（設計 §3 の「購入を受ける」）: `acceptBy` までの残りが「決済の前の仕事」に足りなければ断る（何も動いていない）。
    // 時計の差が許容を越えた後は、新しい決済を始めない。
    if (timing !== undefined && (clockSkewed() || recorded.acceptBy - now() < preSettleWorkMsOf(timing))) return refused("order_expired");
    const profile = currentProfileOf(recorded);
    if (profile === undefined) return refused("quote_changed");
    return { ok: true, profile, validBefore };
  }

  /** 昇格した注文の今の状態（journal から読み直す）。 */
  function stateNow(paymentId: string): HandoverPurchaseResult {
    const intent = store.byPaymentId(paymentId);
    return intent === undefined ? { kind: "handover_unavailable", reason: "journal_unavailable" } : stateOfPromoted(intent);
  }

  /**
   * 発行（設計 §5.4・§6.4）。`source_settled` の後、同じ注文の鍵の中で呼ばれる。
   * `stored` = 署名を保管した（保管の枠を持ち続ける。発行の記録が不明で保管を残す場合を含む）。`false` なら呼び出し側が枠を返す。
   */
  async function issue(paymentId: string, recorded: IntentHandover, profile: HandoverProfile, inbound: HandoverInbound): Promise<{ readonly result: HandoverPurchaseResult; readonly stored: boolean }> {
    deps.hooksForTest?.issueEntered?.(paymentId);
    const done = (): { readonly result: HandoverPurchaseResult; readonly stored: boolean } => ({ result: stateNow(paymentId), stored: false });
    const settledIntent = store.byPaymentId(paymentId);
    if (settledIntent === undefined || settledIntent.handover === undefined || settledIntent.status !== "source_settled") return done();
    /** 発行の予約の前の失敗: 未発行が耐久に確定する（受信は成立済み）。zUSDC は complete に `failed` を報告する。 */
    const undelivered = async (reason: string): Promise<{ readonly result: HandoverPurchaseResult; readonly stored: boolean }> => {
      await journalAppend(paymentId, "paid_undelivered", { outcome: "not_sent", reason });
      await reportComplete(paymentId);
      return done();
    };
    /**
     * 発行の予約から先の失敗は全て `unknown`（再署名・再 settle をしない。complete は報告しない）。
     * 行が書けなければ、耐久だとは言わずに同じ内容の応答だけを返す（帰結は再起動の後、残った行で決まる）。
     */
    const unknown = async (reason: string, issuance: "none" | "reserved" = "reserved", stored = false): Promise<{ readonly result: HandoverPurchaseResult; readonly stored: boolean }> => {
      try {
        await store.append(paymentId, "unknown", { outcome: "unknown", reason });
      } catch {
        note?.(`handover journal write failed after the issuance step (paymentId=${paymentId}); the purchase stops here`);
        return { result: unrecordedUnknown(paymentId, reason, issuance), stored };
      }
      return { result: stateNow(paymentId), stored };
    };

    // 1. zUSDC だけ: facilitator の release（今の `deliver()` の先頭と同じ呼び出し・同じ行）。`released` でなければ未発行。
    if (profile.sourceRail === "subetha-exact" && settledIntent.source.release === undefined) {
      let released: unknown;
      try {
        released =
          typeof inbound.rail.release === "function"
            ? await inbound.rail.release(settledIntent.source.offer, {
                routeId: settledIntent.routeId,
                // release の期限は発行の期限 `issueBy`（設計 §4.2）。`acceptBy` にすると、`acceptBy` の間際に settle が済んだ購入に release の時間が残らない（adapter は `deadlineMs - 5 秒`までを使う）。
                deadlineMs: recorded.issueBy,
                ...(settledIntent.source.txRef === undefined ? {} : { sourceTxRef: settledIntent.source.txRef }),
              })
            : { outcome: "unknown", reason: "source_release_unknown" };
      } catch {
        released = { outcome: "unknown", reason: "source_release_unknown" };
      }
      const releaseOutcome = isRecord(released) ? released["outcome"] : undefined;
      const deliveryKey = isRecord(released) ? released["deliveryKey"] : undefined;
      const releaseTxRef = isRecord(released) ? released["txRef"] : undefined;
      const releaseEventId = isRecord(released) ? released["eventId"] : undefined;
      if (
        releaseOutcome === "released" &&
        typeof deliveryKey === "string" && deliveryKey !== "" &&
        typeof releaseTxRef === "string" && releaseTxRef === settledIntent.source.txRef &&
        typeof releaseEventId === "string" && releaseEventId !== ""
      ) {
        await journalAppend(paymentId, "source_released", { deliveryKey, txRef: releaseTxRef, eventId: releaseEventId });
      } else {
        return undelivered(releaseOutcome === "refused" ? "source_release_refused" : "source_release_unknown");
      }
    }
    await stop("issue_after_release", paymentId);

    // 上流が MPP（`docs/handover-mpp-upstream-design.md` §5）: 読み直し・用意・署名は Tempo の rail。順序と行は x402 と同じ骨組みに、用意（予約の前）と署名の前の記録（署名口の中）が足される。
    const mppRail = profile.rail === "mpp" ? deps.outboundMpp : undefined;
    const tempoLimits = handover.tempo;
    if (profile.rail === "mpp" && (mppRail === undefined || tempoLimits === undefined)) return undelivered("offer_unavailable");

    // 2. 上流の読み直し（2 回目）: 宛先ホストの枠 → `discover` → 保存した上流の offer と完全一致、`issueBy` の内、設定の指紋。
    // 承認した上流の一覧（設計 §4）: 読み取りの要求の前に照らす。決済の後・予約の前なので、外れれば未発行（`paid_undelivered`）。
    if (!upstreamAllowed(profile.profileId, recorded.url)) return undelivered(UPSTREAM_NOT_APPROVED);
    const parsed = parseUpstreamUrl(recorded.url, { denyHosts });
    if (!parsed.ok) return undelivered("offer_unavailable");
    // `parsed.url` は `recorded.url` そのもの（`parseUpstreamUrl` は正準でない入力を拒み、受けた文字列をそのまま返す。`tests/unit/upstream-url.test.ts`）。
    const host = gate.admitHost(parsed.host);
    if (!host.ok) {
      note?.(`handover upstream re-read before issuance was not admitted by the destination gate (paymentId=${paymentId})`);
      return undelivered("offer_unavailable");
    }
    const target = { url: parsed.url, method: "GET" } as const;
    const rereadOnce = (): Promise<PrivateDiscovery | undefined> =>
      withLease(host.lease, async (): Promise<PrivateDiscovery | undefined> => {
        try {
          const found = await (mppRail === undefined ? outbound.discover(profile.profileId, target) : mppRail.discover(profile.profileId, target));
          return isRecord(found) && Array.isArray(found.offers) ? found : undefined;
        } catch {
          return undefined;
        }
      });
    // 印のある journal の注文（設計 §3）: 読み直しの結果は、段の期限（`upstreamReadMs`、単調な時計）の内に戻った時だけ使う。
    const discovered = evidence === undefined ? await rereadOnce() : await withinStage(responseTiming.upstreamReadMs, rereadOnce).then((answer) => (answer.kind === "on_time" ? answer.value : undefined));
    if (discovered === undefined) return undelivered("offer_unavailable");
    const approved = stableJson(recorded.upstreamOffer);
    if (!discovered.offers.some((candidate) => stableJson(candidate) === approved)) return undelivered("offer_changed");
    // 読み取りの後: 署名する offer（記録した上流の offer）の受取先が、その行の受取先にあること。
    if (!upstreamAllowed(profile.profileId, recorded.url, recorded.upstreamOffer.payTo)) return undelivered(UPSTREAM_NOT_APPROVED);
    if (!(recorded.issueBy > 0) || now() >= recorded.issueBy) return undelivered("approval_expired");
    if (currentProfileOf(recorded) === undefined) return undelivered("quote_changed");

    // 2b. 上流が MPP: 今の challenge の大きさの見積もり（設計 §4.2）→ 用意（§5.1。署名しない）。どちらの失敗も発行の予約の前（未発行）。
    let prepared: PreparedTempoTransfer | undefined;
    if (mppRail !== undefined && tempoLimits !== undefined) {
      if (!mppCredentialFits(mppRail, profile.profileId, recorded.upstreamOffer, discovered.challenge, tempoLimits.maxCredentialBytes)) return undelivered("credential_too_large");
      const maxFee = recorded.pricing.maxFee;
      if (typeof maxFee !== "string" || maxFee === "") return undelivered("handover_prepare_failed");
      let outcome: unknown;
      try {
        outcome = await mppRail.prepare({ profileId: profile.profileId, offer: recorded.upstreamOffer, challenge: discovered.challenge, maxFee, issueBy: recorded.issueBy });
      } catch {
        outcome = undefined;
      }
      if (!isRecord(outcome)) return undelivered("handover_prepare_failed");
      if (outcome.ok !== true) {
        const reason = outcome.reason;
        return undelivered(typeof reason === "string" && PREPARE_FAILURES.has(reason) ? reason : "handover_prepare_failed");
      }
      const candidate = outcome.prepared;
      if (!isRecord(candidate) || !isRecord(candidate.record) || !Number.isSafeInteger(candidate.expiresAtMs)) return undelivered("handover_prepare_failed");
      prepared = candidate as unknown as PreparedTempoTransfer;
    }
    await stop("issue_after_reread", paymentId);

    // 3. 受信支払いの識別子（秘匿購入と同じ形・同じ欄。集合は入口をまたいで共有する）。イベントの識別子が無ければ発行しない。
    const source = store.byPaymentId(paymentId)?.source;
    const txRef = source?.txRef;
    const eventId = source?.eventId;
    if (source === undefined || typeof txRef !== "string" || txRef === "" || typeof eventId !== "string" || eventId === "") return undelivered("handover_inbound_identity_missing");
    // 印のある journal の注文: 発行の同一性は、束縛の行の authorization から作る鍵（取引の hash を含まない: 載り直しをまたいで 1 つ。
    // `docs/mainnet-public-i1-design.md` §2.5、タスク P-T4c）。束縛の記録が無ければ発行しない。testnet の journal は今までどおり。
    // 署名の段の期限（単調な時計）。鍵を呼ぶ時の検査（最後の守り）が読む。署名の口を組む前に、守りの列へ足す（タスク P-T4c の順）。
    let signDeadline: number | undefined;
    const timeGuard: SigningGuardCheck[] =
      timing === undefined || evidence === undefined
        ? []
        : [
            Object.freeze({
              name: "issue_time",
              // 設計 §3 の「鍵を呼ぶ」: この段の期限の内、`issueBy` の前、時計の差が許容の内。どれも同期に読む（待ちを挟まない）。
              holds: (): boolean => signDeadline !== undefined && !clockSkewed() && !stageReached(signDeadline) && now() < recorded.issueBy,
            }),
          ];
    // 承認した上流の一覧（設計 §4 の 4 つ目の境）: 署名の前の記録の後、鍵を呼ぶ直前（同じ同期の区間）に、署名する文の受取先（`message.to`）と
    // 注文の URL を照らす。印のある journal の注文だけ（一覧は必ずある）。署名の口を組む前に、守りの列へ足す（タスク P-T4c の順）。
    const upstreamGuard: SigningGuardCheck[] = store.marked
      ? [
          Object.freeze({
            name: "upstream_approved",
            holds: (statement: Parameters<SigningGuardCheck["holds"]>[0]): boolean => {
              const message: unknown = isRecord(statement) ? statement["message"] : undefined;
              // 文の形が違えば通らない（受取先の無い文は入らない）。受取先の形（0x の 40 桁）と照合は `upstreamApproved` が見る。
              return upstreamAllowed(profile.profileId, recorded.url, isRecord(message) ? message["to"] : undefined);
            },
          }),
        ]
      : [];
    const boundary = store.marked ? markedSigningBoundaryOf(store, paymentId, [...timeGuard, ...upstreamGuard]) : undefined;
    const inboundIdentity = boundary === undefined ? `${profile.sourceRail}|${source.network}|${txRef}|${eventId}` : boundary.identity();
    if (inboundIdentity === undefined) return undelivered("handover_inbound_identity_missing");

    // 4. 発行の予約（注文ごと + 受信支払いごと。行を fsync してから署名へ）。ここから先の失敗は全て `unknown`。
    // 印のある journal の注文（設計 §3 の「予約を書く」）: 予約の行を**書き始める直前**（store の列の順が来た時）に、`issueBy` までに署名の取り置きが
    // 残っていること・時計の差が許容の内であること。満たさなければ予約しない（`paid_undelivered`）。書き始めた予約は見捨てない（結果は書かれた行に従う）。
    const reserveOnTime = timing === undefined ? undefined : (): boolean => !clockSkewed() && recorded.issueBy - now() >= timing.signReserveMs;
    const reserved = await store.reserveHandoverIssuance(paymentId, recorded.orderDigest, inboundIdentity, reserveOnTime);
    if (reserved === "late") return undelivered("approval_expired");
    // 返金の保留（`docs/refund-design.md` §6.3）: 予約していない = 署名は作られていない。未発行の終端にする（`unknown` ではない）。
    if (reserved === "held") return undelivered("refund_hold");
    if (reserved === "collision") return unknown("handover_issuance_duplicate", "none");
    if (reserved !== "reserved" && evidence !== undefined) {
      // 印のある journal の注文: 予約の行を、発行してよい条件（述語の 2 か所目。記録の reducer）が止めた。行は 1 バイトも書いていない（注文の記録に
      // 予約の行が無い）ので、未発行の終端にする（設計 §3 の表: 予約の所で止めたら `paid_undelivered`）。止める理由が無いのに書けなかった時は下の `unknown`。
      const blockers = store.issuanceBlockersFor(paymentId);
      if (blockers !== undefined && blockers.length > 0 && store.markedOrderOf(paymentId)?.rows.includes("handover_issuance_reserved") === false) {
        return undelivered(blockers.includes("assumption_broken") ? "source_evidence_assumption" : "handover_issuance_blocked");
      }
    }
    if (reserved !== "reserved") return unknown("handover_issuance_unknown");
    await stop("issue_after_reservation", paymentId);

    // 5. 署名の直前にもう一度、期限と指紋（1〜4 の待ちの後）。外れたら署名しない（予約は消費済み）。
    if (now() >= recorded.issueBy || currentProfileOf(recorded) === undefined) return unknown("handover_issue_deadline");
    // 承認した上流の一覧（設計 §4）: 予約の後に外れれば `unknown`（署名しない。予約は消費済み）。
    if (!upstreamAllowed(profile.profileId, recorded.url, recorded.upstreamOffer.payTo)) return unknown(UPSTREAM_NOT_APPROVED);

    // 6. 署名（送らない。transport に触れない）。
    let issued: { readonly name: string; readonly value: string; readonly expiresAtMs: number };
    if (mppRail !== undefined && prepared !== undefined && tempoLimits !== undefined) {
      // 上流が MPP: 用意した 1 つの取引だけに署名する（設計 §5.2・§5.3）。署名の前の記録（§5.4）を書くのは、署名口が呼ぶこの `beforeSign` だけ。
      // 行が耐久に書けなければ投げる（鍵は呼ばれない）。
      try {
        const outcome: unknown = await mppRail.sign(prepared, {
          issueBy: recorded.issueBy,
          beforeSign: async (record) => {
            const written = await store.recordHandoverTempoAuthorization(paymentId, record);
            if (written !== "recorded") throw new Error("handover tempo authorization record was not written");
          },
        });
        const snapshot = issuedSnapshotOf(outcome);
        if (snapshot === undefined) return unknown("handover_issue_failed");
        issued = snapshot as unknown as IssuedTempoCredential;
      } catch {
        return unknown("handover_issue_failed");
      }
      await stop("issue_after_sign", paymentId);

      // 7. ヘッダの検査（名前 `Authorization`、値は 1..=上限 の VCHAR と空白、期限は用意の値と同じ）と寿命（設計 §5 の 8）。
      if (
        issued.name !== MPP_ISSUED_HEADER_NAME ||
        typeof issued.value !== "string" ||
        issued.value.length < 1 ||
        issued.value.length > tempoLimits.maxCredentialBytes ||
        !MPP_ISSUED_HEADER_VALUE.test(issued.value) ||
        !Number.isSafeInteger(issued.expiresAtMs) ||
        issued.expiresAtMs <= 0 ||
        issued.expiresAtMs !== prepared.expiresAtMs
      ) {
        return unknown("handover_header_invalid");
      }
      if (issued.expiresAtMs - now() < tempoLimits.minCredentialLifetimeMs) return unknown("handover_credential_lifetime");
    } else {
      // 署名の段の期限は、署名の口を呼ぶ直前から（記録の書き込みの遅れも、この段に数える）。
      if (evidence !== undefined && timing !== undefined) signDeadline = stageNow() + timing.signReserveMs;
      try {
        const outcome = await outbound.issueCredential({
          profileId: profile.profileId,
          offer: recorded.upstreamOffer,
          target,
          challenge: discovered.challenge,
          deadlineMs: recorded.issueBy,
          // 署名の前の記録。印のある journal の注文は、署名する文の全体と digest を書く（文は署名の口が渡す）。
          recordAuthorization: boundary === undefined ? (sent) => store.recordHandoverAuthorization(paymentId, sent) : boundary.recordAuthorization,
          // 最後の守り（印のある journal の注文だけ）: 署名の口が、鍵の呼び出しと同じ同期の区間で確かめる。
          ...(boundary === undefined ? {} : { lastGuard: boundary.lastGuard }),
        });
        const snapshot = issuedSnapshotOf(outcome);
        if (snapshot === undefined) return unknown("handover_issue_failed");
        issued = snapshot as typeof issued;
      } catch {
        return unknown("handover_issue_failed");
      }
      await stop("issue_after_sign", paymentId);

      // 7. ヘッダの検査と寿命。外れたら値を捨てる（保管にも応答にも出さない）。
      if (
        issued.name !== ISSUED_HEADER_NAME ||
        typeof issued.value !== "string" ||
        issued.value.length > HANDOVER_MAX_HEADER_VALUE_BYTES ||
        !ISSUED_HEADER_VALUE.test(issued.value) ||
        !Number.isSafeInteger(issued.expiresAtMs) ||
        issued.expiresAtMs <= 0
      ) {
        return unknown("handover_header_invalid");
      }
      if (issued.expiresAtMs - now() < handover.minCredentialLifetimeMs) return unknown("handover_credential_lifetime");
    }

    // 7b. 発行の前の照らし合わせ（印のある journal の注文だけ。`docs/mainnet-public-i1-design.md` §2.4）: 公開する値そのものを解いて、digest と署名者を
    // 署名の前の記録と比べる。確かめられなければ公開しない（保管にも書かない）。
    let signingDigest: string | undefined;
    if (boundary !== undefined) {
      const verified = await boundary.verifyIssued(issued.value);
      if (!verified.ok) {
        note?.(`handover issued credential did not match the signing record (paymentId=${paymentId}, ${verified.problem}); it is not published`);
        return unknown("handover_credential_mismatch");
      }
      signingDigest = verified.signingDigest;
    }

    // 8. 保管 → 記録の順（設計 §6.4）。保管に書けなければ値を捨てる（何も残さない）。
    let put: { readonly headerSha256: string; readonly storedBytes: number };
    try {
      put = vault.put(paymentId, { headerName: issued.name, headerValue: issued.value, expiresAtMs: issued.expiresAtMs });
    } catch {
      return unknown("handover_store_failed");
    }
    await stop("issue_after_vault_put", paymentId);
    let written: "recorded" | "unavailable" | "uncertain";
    const issuedRow = { headerName: issued.name, headerSha256: put.headerSha256, expiresAtMs: issued.expiresAtMs, storedBytes: put.storedBytes, ...(signingDigest === undefined ? {} : { signingDigest }) };
    if (evidence !== undefined) {
      // 印のある journal の注文（設計 §2.4「書き込みの遅れ」）: 発行の行の書き込みを見捨てない（止めない）。待つのは取り置きの間だけで、過ぎたら
      // 「不確か」として答える（保管のファイルは残す。書き込みが後で終われば、結果は書かれた行と控えに従う）。
      const writing = store.recordHandoverIssued(paymentId, issuedRow).catch((): "uncertain" => "uncertain");
      const answer = await withinStage(responseTiming.issueWriteReserveMs, () => writing);
      written = answer.kind === "on_time" ? (answer.value ?? "uncertain") : "uncertain";
      // 遅れて書き終わった行（取り置きを過ぎた）: 応答は「不確か」のまま。書けた時は、保管の期限の timer をここで立てる（取り直しや再起動を待たずに、
      // 期限で保管から消える）。
      if (answer.kind === "late") {
        void writing.then((late) => {
          if (late === "recorded") scheduleExpiry(paymentId, issued.expiresAtMs);
        });
      }
    } else {
      try {
        written = await store.recordHandoverIssued(paymentId, issuedRow);
      } catch {
        written = "uncertain";
      }
    }
    if (written === "uncertain") {
      // 行が disk に届いたかは分からない: **保管のファイルを消さない**。署名を返さず、実行を閉じる（帰結は再起動の照合が、残った行とファイルの組で決める）。
      note?.(`handover issued row could not be confirmed (paymentId=${paymentId}); the stored credential is kept for the restart reconciliation`);
      return { result: unrecordedUnknown(paymentId, "handover_issue_record_unknown", "reserved"), stored: true };
    }
    if (written !== "recorded") {
      // 1 バイトも書いていない（前提が外れた）: 値を捨て、保管からも消す。
      let kept = false;
      try {
        vault.remove(paymentId);
      } catch {
        kept = true;
        note?.(`handover stored credential could not be removed (paymentId=${paymentId}); the restart reconciliation removes it`);
      }
      return unknown("handover_store_failed", "reserved", kept);
    }
    await stop("issue_after_recorded", paymentId);
    scheduleExpiry(paymentId, issued.expiresAtMs);

    // 9. zUSDC だけ: complete の報告（`delivered`）。応答は発行側のメモリの値から組む。
    await reportComplete(paymentId);
    const issuedIntent = store.byPaymentId(paymentId);
    if (issuedIntent === undefined || issuedIntent.status !== "credential_issued") return { result: stateNow(paymentId), stored: true };
    // 印のある journal の注文（設計 §2.4: 行の同期 → 控えの同期 → 戻れない動き）: credential の公開（この応答）は、公開の直前に、発行の行が journal の
    // 追記の失敗なく控えまで進んでいる時だけ。届かなければ公開しない（保管のファイルは残す。帰結は控えと再起動の照合が決める）。
    // （印のある journal の store は、証拠の道の無い core では購入を受けないので、ここに来るのは証拠の道のある core だけ。）
    if (evidence !== undefined && !store.markedIssuedRowSynced(paymentId)) {
      note?.(`handover issued row is not covered by the progress checkpoint (paymentId=${paymentId}); the credential is not published`);
      return { result: unrecordedUnknown(paymentId, "handover_issue_record_unknown", "reserved"), stored: true };
    }
    return { result: issuedResultOf(issuedIntent, issued.name, issued.value, issued.expiresAtMs), stored: true };
  }

  /** 行に書けなかった `unknown` の応答（耐久ではない。発行の予約は消費済みとして示す）。 */
  function unrecordedUnknown(paymentId: string, reason: string, issuance: "none" | "reserved"): HandoverPurchaseResult {
    const intent = store.byPaymentId(paymentId);
    if (intent === undefined) return { kind: "handover_unavailable", reason: "journal_unavailable" };
    const view = viewOf(intent);
    return {
      kind: "paid_no_credential",
      view: { ...view, status: "unknown", terminalReason: reason, legs: { source: view.legs.source, issuance: view.legs.issuance === "none" ? issuance : view.legs.issuance } },
      disclosures: disclosuresOf(intent.handover),
    };
  }

  /**
   * zUSDC の complete の報告（設計 §5.6。今の `reportComplete` と同じ分け方）: `credential_issued` → `delivered`、未発行の終端 → `failed`、`unknown`・進行中 → 送らない。
   * 値を返さず、例外も出さない。届かなければ行 `source_complete_unreported` を残す（起動時の掃き出しが再試行する）。**注文の鍵の中で呼ぶこと。**
   */
  async function reportComplete(paymentId: string): Promise<void> {
    const intent = store.byPaymentId(paymentId);
    const release = intent?.source.release;
    if (intent === undefined || release === undefined || release.completed !== undefined) return;
    if (intent.handover === undefined && intent.handoverInvalid !== true) return;
    if (release.unreported !== undefined && !(COMPLETE_TRANSIENT_REASONS as ReadonlySet<string>).has(release.unreported.reason)) return;
    const outcome: "delivered" | "failed" | undefined = intent.status === "credential_issued" ? "delivered" : intent.status === "paid_undelivered" ? "failed" : undefined;
    if (outcome === undefined) return;
    const rail = deps.inbound[intent.handover?.profileId ?? intent.routeId]?.rail;
    if (rail === undefined || typeof rail.complete !== "function") return;
    try {
      let result: unknown;
      try {
        result = await rail.complete(intent.source.offer, release.deliveryKey, outcome, { routeId: intent.routeId });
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
      const reason = typeof reasonRaw === "string" && COMPLETE_UNREPORTED_REASONS.has(reasonRaw) ? reasonRaw : "unavailable";
      await store.append(paymentId, "source_complete_unreported", { outcome, reason });
    } catch {
      note?.(`handover complete report could not be journaled (paymentId=${paymentId})`);
    }
  }

  /* ──────────────────────────────────────────────────────────────────────────────
   * 期限の削除（設計 §6.2）・再起動の照合（§8）
   * ────────────────────────────────────────────────────────────────────────────── */

  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let sweeping: Promise<void> = Promise.resolve();

  /**
   * 期限を過ぎた保管を消す: **ファイルを削除してから**行 `handover_credential_expired`（状態は変えない）。消せなければ行を書かない。**注文の鍵の中で呼ぶこと。**
   * 行だけが無い場合（削除の後・行の前に止まった）も、もう一度呼べば行が付く。
   */
  async function expireStored(paymentId: string): Promise<void> {
    const recorded = store.byPaymentId(paymentId)?.handover;
    const issuance = recorded?.issuance;
    if (recorded === undefined || issuance === undefined) return;
    if (recorded.expired !== true && now() < issuance.expiresAtMs) return;
    try {
      vault.remove(paymentId);
    } catch {
      note?.(`handover stored credential could not be removed at expiry (paymentId=${paymentId})`);
      return;
    }
    if (recorded.expired === true) return;
    try {
      await store.recordHandoverCredentialExpired(paymentId);
    } catch {
      note?.(`handover expiry row could not be journaled (paymentId=${paymentId})`);
    }
  }

  /** 期限の timer（プロセスを引き止めない）。鳴ったときに時計を測り直し、まだなら掛け直す。 */
  function scheduleExpiry(paymentId: string, expiresAtMs: number): void {
    const existing = timers.get(paymentId);
    if (existing !== undefined) clearTimeout(existing);
    timers.delete(paymentId);
    if (closed) return;
    const timer = setTimeout(
      () => {
        timers.delete(paymentId);
        if (closed) return;
        const recorded = store.byPaymentId(paymentId)?.handover;
        if (recorded?.issuance === undefined || recorded.expired === true) return;
        if (now() < recorded.issuance.expiresAtMs) {
          scheduleExpiry(paymentId, recorded.issuance.expiresAtMs);
          return;
        }
        void withOrder(recorded.orderDigest, () => (closed ? Promise.resolve() : expireStored(paymentId))).catch(() => undefined);
      },
      Math.min(Math.max(expiresAtMs - now(), 0), MAX_TIMER_MS),
    );
    timer.unref?.();
    timers.set(paymentId, timer);
  }

  /**
   * 発行済みの注文の状態を返す前の段: 照合の前は保管を読まない（503）。期限を過ぎていれば先に削除 → 行。**注文の鍵の中で呼ぶこと。**
   */
  async function settleIssued(intent: Intent): Promise<HandoverUnavailable | undefined> {
    const issuance = intent.handover?.issuance;
    if (intent.status !== "credential_issued" || issuance === undefined) return undefined;
    if (!vault.snapshot().reconciled) return { kind: "handover_unavailable", reason: "not_reconciled" };
    if (intent.handover?.expired !== true && now() >= issuance.expiresAtMs) await expireStored(intent.paymentId);
    return undefined;
  }

  /**
   * 再起動の照合（設計 §8 の表）: store が再生した行から導いた状態 × 保管のファイル。再 settle・再署名はしない。
   * 残すのは「発行の記録があり、期限の行が無く、期限内で、sha256 が一致するファイル」だけ。ほかのファイル（一時ファイル・購入の無いファイル・
   * 予約だけで記録の無い注文・未発行の終端・期限切れ・不一致）は全て消す。消せなければ投げ、受付は開かない。
   */
  async function reconcile(): Promise<void> {
    if (closed) return;
    const files = new Set(vault.scan().map((file) => file.paymentId));
    const nowMs = now();
    const keep = new Map<string, number>();
    const expired: string[] = [];
    for (const state of store.handoverIntents()) {
      if (!state.issued || state.expiresAtMs === undefined) continue;
      if (state.expiredRow || nowMs >= state.expiresAtMs) {
        if (!state.expiredRow) expired.push(state.paymentId);
        continue;
      }
      const intent = store.byPaymentId(state.paymentId);
      // 無い・不一致のファイルは残さない（状態は `credential_issued` のまま。取り出しは 409）。
      if (files.has(state.paymentId) && intent !== undefined && readStored(intent) !== undefined) keep.set(state.paymentId, state.expiresAtMs);
    }
    // 残さないファイルを消し、残したファイルから件数とバイト数を数え直す。ここで保管が開き、受付（`open`・`purchase`）が開く。
    vault.recount(keep.keys());
    // 期限の行は、ファイルが消えた後に書く（設計 §6.2）。
    for (const paymentId of expired) {
      try {
        await store.recordHandoverCredentialExpired(paymentId);
      } catch {
        note?.(`handover expiry row could not be journaled (paymentId=${paymentId})`);
      }
    }
    for (const [paymentId, expiresAtMs] of keep) scheduleExpiry(paymentId, expiresAtMs);

    // zUSDC の complete の未報告の掃き出し（起動時に 1 回だけ snapshot する。背後で進み、`close` が待つ）。
    const candidates = store.all().filter((intent) => {
      if (intent.handover === undefined && intent.handoverInvalid !== true) return false;
      const release = intent.source.release;
      if (release === undefined || release.completed !== undefined) return false;
      if (release.unreported !== undefined && !(COMPLETE_TRANSIENT_REASONS as ReadonlySet<string>).has(release.unreported.reason)) return false;
      return intent.status === "credential_issued" || intent.status === "paid_undelivered";
    });
    const previous = sweeping;
    sweeping = (async (): Promise<void> => {
      await previous;
      for (const candidate of candidates) {
        if (closed) return;
        try {
          const report = (): Promise<void> => (closed ? Promise.resolve() : reportComplete(candidate.paymentId));
          await (candidate.handover === undefined ? withKey(`handover-payment\u0000${candidate.paymentId}`, report) : withOrder(candidate.handover.orderDigest, report));
        } catch {
          note?.(`handover startup complete sweep failed (paymentId=${candidate.paymentId})`);
        }
      }
    })();
  }

  /* ──────────────────────────────────────────────────────────────────────────────
   * 受信の証拠の確かめと行（印のある journal の配備だけ。設計 §2.3・§2.4、タスク P-T5b）
   * ────────────────────────────────────────────────────────────────────────────── */

  /** 証拠を縛る注文（束縛の行のある、印のある journal の注文）。無ければ `undefined`。 */
  function orderRefOf(paymentId: string): OrderRef | undefined {
    const bound = store.markedOrderOf(paymentId)?.bound;
    return evidence === undefined || bound === undefined ? undefined : { deploymentId: evidence.deploymentId, paymentId, bound };
  }

  /**
   * 前提の崩れ（X）を見た時の、配備の停止（設計 §2.4: 止める条件を見つけたら、**先に**その行を書く。呼ぶ側は、この後に注文の行を書く）。
   * 順（柵 → 印 → 行）は store の 1 つの操作（`recordDeploymentHalt`）: 柵は同期に立ち（崩れを返した所 `confirmWithinBudget` が先に立てている）、
   * 次に停止の印のファイルを durable に書き（追記の列を通らない）、その後に止める行を追記する。印は行が書けた後も残る（次の起動は、停止の行が
   * 在っても無くても拒まれる。解くのは運用者だけ: P-T5c）。行にできない崩れ（崩れを見た block が正準の形でない）・書けなかった行は、印だけが残る。
   * **残る穴（そのまま書く）**:
   * - 印も行も書けなかった時は、止まるのはこのプロセスの間だけ。その事実は診断の口（`note`）へ出す（注文の id だけ。値・URL・秘密は出さない）。
   * - 崩れを見てから印が durable になるまでの間に落ちた時は、印も行も残らない。購入の確かめの途中なら、その注文の `source_acknowledged` が残るので、
   *   再起動の後は回復の柵（`store.recoveryPending`）が配備を止め、確かめ直し（`recoverObservations`）が同じ確かめをやり直す。
   * - それでも残るもの: 落ちた時から確かめ直しまでの間に、実装が**替えられて戻された**時。確かめ直しは崩れを見ない。読み手が見るのは次の 3 つだけ:
   *   (1) 起動時の検査（`startupCheck`）= その時の頭の block（hash に固定）での実装の slot の値。(2) 確かめの時の anchor（その時の頭）・取り込みの block・
   *   その親の block（それぞれ hash に固定）での実装の slot の値。(3) 取り込みの block **だけ**の proxy の `Upgraded` の log（`eth_getLogs` を block の hash で）。
   *   それ以外の block の `Upgraded` の log は、範囲を取って読まない。よって、取り込みの block とその親より後の block で替えて、確かめ直しの anchor より
   *   前に戻した変更は、見えない。取り込みの見直し（`recheckInclusion`）の途中で落ちた時も、回復の柵が立つ（見直しの対象になりうる注文の全てを、
   *   起動のたびに確かめ直す: `store.recoveryCandidates` の (b)）。
   * - 印も行も残せなかった（`process_only`）時は、崩れを見た注文に何も書かない（`source_acknowledged` を跡として残す）。それでも理由が
   *   `source_evidence_assumption` の行が、停止の行の無いまま journal に残った時（柵に止められたほかの注文の行など）は、次の起動が拒まれる
   *   （`markedUnrecordedHaltOf` → `halt_unrecorded`）。
   */
  async function recordHalt(paymentId: string, halt: AssumptionHalt): Promise<"recorded" | "marker" | "process_only"> {
    if (evidence === undefined) return "process_only";
    const held = await store.recordDeploymentHalt(() => {
      const row = haltPayloadOf(halt, { expectedImplementation: evidence.settings.expectedImplementation, paymentId });
      if (row.kind === "unwritable") return undefined;
      if (row.kind === "reported_inconsistent") note?.(`handover evidence assumption broke with an inconsistent report (paymentId=${paymentId}); recording the halt without the observed value`);
      return row.patch;
    });
    if (held === "marker") note?.(`handover halt row could not be journaled (paymentId=${paymentId}); a halt marker was written and the Router will not start again until an operator releases it`);
    if (held === "process_only") {
      note?.(`handover halt row could not be journaled and the halt marker could not be written (paymentId=${paymentId}); issuance stays halted for this process only: do not restart before an operator has verified the deployment`);
    }
    return held;
  }

  /**
   * 証拠の確かめを、時間の決まり（設計 §2.3 の進め方）で繰り返す。**注文の鍵の中で呼ぶこと**（確かめと、その直後の行の書き込みを、注文ごとに直列にする）。
   * - 「まだ」（読めない・深さが足りない・確かめ直しが読めない）は失敗にしない: `pollMs` 待って、**最初から**確かめ直す（前の観測を持ち越さない）。
   * - 観測に使える時間（`budgetMs − searchReserveMs`）を過ぎたら、最初の hash が読めなくても探索へ進む（`search: "now"`）。
   * - **探索の取り分を守る**: 観測の段（`if_unrelated`）の確かめに渡す期限は、観測に使える時間の終わり（`observeUntil`）まで。全体の期限は渡さない
   *   （遅い読み取りが、探索の取り分を食わない）。観測の段の中の探索が、その期限に切られて不完全で終わった時は、探索の段（全体の期限）でやり直す。
   *   期限を過ぎて返った読み取り（成功を含む）は、読み手を包む `stageBoundReaderOf` が「まだ」に替える（タスク P-T6。結果を使う前の 1 か所）。
   *   `search: "now"` の確かめの中の最初の観測は、観測に使える時間の終わり（`observeUntil`）までに縛る（`originalDeadlineAt`）。
   * - 全体の時間（`budgetMs`）が尽きても「まだ」なら、諦める（`recheck_pending`）。回数にも上限を置く（時計が進まなくても終わる）。
   * - 停止（X）を見たら、**何も待たずに**停止の柵を立てる（`store.raiseHaltBarrier`）。止める行の追記は呼ぶ側が続けて行う（`recordHalt`）が、その追記が
   *   列に並んでいる間に、別の注文の書きかけの行が書き終わって鍵へ進めるので、柵が先。
   * 返すのは、`pending` でない結果（確かめた・停止・進めない）。読み手が投げた時（配線の誤り）は `undefined`。
   */
  /**
   * 記録した取り込みが正規でなくなったことの積極的な証拠を、1 回の読み手の操作の列で探す（`confirmDisplacement`。**注文の鍵の中で呼ぶこと**）。
   * 停止（X）を見たら柵を立てて停止を記録する。読み手が投げた時・形の違う記録は「まだ」。
   */
  async function displacementWithin(ref: OrderRef, recorded: MarkedInclusion, until?: number): Promise<"displaced" | "pending" | "halted"> {
    if (evidence === undefined) return "pending";
    const { reader, settings } = evidence;
    const deadlineAt = Math.min(stageNow() + settings.budgetMs, until ?? Number.POSITIVE_INFINITY);
    let outcome: Awaited<ReturnType<typeof confirmDisplacement>>;
    try {
      outcome = await confirmDisplacement(reader, settlementExpectationOf(ref, { confirmations: settings.confirmations, logWindowBlocks: settings.logWindowBlocks }), { transaction: recorded.txRef, blockNumber: BigInt(recorded.blockNumber), blockHash: recorded.blockHash }, deadlineAt);
    } catch {
      return "pending";
    }
    if (outcome.kind === "halt") {
      store.raiseHaltBarrier();
      await recordHalt(ref.paymentId, outcome.halt);
      return "halted";
    }
    return outcome.kind;
  }

  async function confirmWithinBudget(ref: OrderRef, transaction: string, firstSearch: "if_unrelated" | "now", until?: number): Promise<Exclude<SettlementOutcome, { kind: "pending" }> | { readonly kind: "gave_up" } | undefined> {
    if (evidence === undefined) return undefined;
    const { reader, settings } = evidence;
    const startedAt = stageNow();
    // `until`（見届けの注文ごとの期限。タスク P-T5c）があれば、その時刻で頭打ち（探索の取り置きも同じ幅だけ前へ）。
    const deadlineAt = Math.min(startedAt + settings.budgetMs, until ?? Number.POSITIVE_INFINITY);
    const observeUntil = deadlineAt - settings.searchReserveMs;
    if (deadlineAt <= startedAt) return { kind: "gave_up" };
    const maxAttempts = Math.ceil(settings.budgetMs / settings.pollMs) + 2;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const search = firstSearch === "now" || stageReached(observeUntil) ? "now" : "if_unrelated";
      const until = search === "now" ? deadlineAt : observeUntil;
      let outcome: SettlementOutcome;
      try {
        // 探索の段（`search: "now"`）でも、最初の hash の観測は観測の段の終わりまで（探索の取り分を食わない。P-T6 の段の期限）。観測の段が終わって
        // いれば、最初の hash を観測せずに探索から始める。
        const original = search === "now" && stageReached(observeUntil) ? "skip" : "observe";
        outcome = await confirmSettlement(reader, settlementExpectationOf(ref, { confirmations: settings.confirmations, logWindowBlocks: settings.logWindowBlocks }), { transaction, deadlineAt: until, search, originalDeadlineAt: observeUntil, original });
      } catch {
        return undefined;
      }
      if (outcome.kind === "halt") store.raiseHaltBarrier();
      // 観測の段の期限に切られた探索（不完全）は、結果にしない: 探索の段でやり直す。
      const cutByPhase = search !== "now" && outcome.kind === "unresolved" && outcome.code === "search_incomplete" && stageReached(observeUntil);
      if (outcome.kind !== "pending" && !cutByPhase) return outcome;
      const at = stageNow();
      if (stageReached(deadlineAt)) return { kind: "gave_up" };
      await sleep(Math.max(1, Math.min(settings.pollMs, (search === "now" ? deadlineAt : observeUntil) - at)));
      // 待った後に時間が残っていなければ、読みに行かない（期限の切れた読み取りの「読めない」を、探索の不完全と取り違えない）。
      if (stageReached(deadlineAt)) return { kind: "gave_up" };
    }
    return { kind: "gave_up" };
  }

  /**
   * `source_acknowledged` の後: 証拠を確かめ、通った時だけ `source_settled rv:3` を書く（設計 §2.3）。**注文の鍵の中で呼ぶこと。**
   * - 確かめた証拠は、その直後のこの 1 回の書き込みのためだけに使う（保存・持ち越し・遅らせて使わない。間に待ちを置かない）。
   * - 行を書く時に、記録の reducer が発行してよい条件（述語の 1 か所目）を、書こうとする行を合わせて確かめる。止められたら `unknown`（設計 §3 の表）。
   * - 停止（X）は、先に `deployment_halted`、次にこの注文の `unknown`。進めない結果（食い違い・不完全な探索・見つからない・確かめ直しの食い違い）と、
   *   時間が尽きた「まだ」は `unknown`（理由つき）。再 settle も再発行もしない。
   * 返すのは、`source_settled` を書けたか。
   */
  async function confirmAndRecordSettlement(
    paymentId: string,
    ackTxRef: string,
    patch: Readonly<Record<string, unknown>>,
    mode: "purchase" | "recovery" = "purchase",
    write: RowWriter = (event, row) => store.append(paymentId, event, row),
  ): Promise<boolean> {
    const stopWith = async (payload: Readonly<Record<string, unknown>>): Promise<boolean> => {
      try {
        await write("unknown", { ...payload, ...patch });
      } catch {
        throw new JournalWriteError();
      }
      return false;
    };
    const unresolvedWith = (reason: EvidenceUnknownReason): Promise<boolean> => stopWith(unknownPayloadOf(reason));
    // 再起動の後の確かめ直し（`recoverObservations`）: 確かめが**最後まで走らなかった**結果（読み手が無い・投げた、時間が尽きた、探索が不完全、
    // 探索の候補がまだ決まらない）では、何も書かない（注文は `source_acknowledged` のまま = 回復の柵が残る。次の確かめ直しがやり直す）。
    // 走り切らなかった確かめは、崩れを見落としうる。
    const unfinished = (reason: "source_evidence_unavailable" | "recheck_pending" | "search_incomplete" | "search_candidate_pending"): Promise<boolean> =>
      mode === "recovery" ? Promise.resolve(false) : reason === "source_evidence_unavailable" ? stopWith({ outcome: "unknown", reason }) : unresolvedWith(reason);
    const ref = orderRefOf(paymentId);
    if (ref === undefined) return unfinished("source_evidence_unavailable");
    const outcome = await confirmWithinBudget(ref, ackTxRef, "if_unrelated");
    if (outcome === undefined) return unfinished("source_evidence_unavailable");
    if (outcome.kind === "gave_up") return unfinished("recheck_pending");
    if (outcome.kind === "halt") {
      // 停止の印も止める行も残せなかった時は、この注文に**何も書かない**: `source_acknowledged` が、崩れを見たことの唯一の durable な跡になる
      // （再起動の後、回復の柵がそこから立つ。ここで `unknown` を書くと、その跡を自分で消す）。このプロセスの間は、柵が止めている。
      if ((await recordHalt(paymentId, outcome.halt)) === "process_only") return false;
      return unresolvedWith("source_evidence_assumption");
    }
    if (outcome.kind === "unresolved") {
      // （`recheck_pending` は証拠の core が返す符号ではない: 上の `gave_up` の時に、ここが使う。）
      return outcome.code === "search_incomplete" || outcome.code === "search_candidate_pending" ? unfinished(outcome.code) : unresolvedWith(outcome.code);
    }
    // 購入の流れ（設計 §3 の「`source_settled` を書く」）: **書き始める直前**（store の列の順が来た時）に、発行までの取り置き（読み直し・発行の書き込み・
    // 署名）が `issueBy` までに残っていて、時計の差が許容の内であること。満たさなければ書かない（注文は `source_acknowledged` のまま = 未解決。決着は
    // 見届けが証拠から決める）。
    const settledPayload = settledPayloadOf(outcome.evidence, ref);
    try {
      if (mode === "purchase" && timing !== undefined) {
        const issueBy = store.byPaymentId(paymentId)?.handover?.issueBy;
        await store.append(paymentId, "source_settled", settledPayload, () => !clockSkewed() && typeof issueBy === "number" && issueBy - now() >= issueReserveMsOf(timing));
      } else {
        await write("source_settled", settledPayload);
      }
    } catch (error) {
      if (error instanceof StageDeadlineError) {
        note?.(`source_settled was not written: no issuance reserve is left (paymentId=${paymentId}); answering unresolved`);
        return false;
      }
      if (error instanceof MarkedRowRefusedError) {
        // 1 バイトも書いていない。発行してよい条件が止めた（別の注文が見た停止・返金の保留など）か、行が記録と合わない。
        return stopWith({ outcome: "unknown", reason: error.violation === "issuance_blocked" ? (store.markedHalted ? "source_evidence_assumption" : "handover_issuance_blocked") : "source_evidence_refused" });
      }
      // 行が書けたか分からない。別の行を書こうとせず、発行へ進まない（帰結は再起動の後、残った行で決まる）。
      note?.(`source_settled could not be journaled (paymentId=${paymentId}); answering unresolved`);
      return false;
    }
    return store.statusOf(paymentId) === "source_settled";
  }

  /**
   * 1 つの注文の、取り込みの見直し（設計 §2.4 の見届けのうち、外れと別名の付け替えの行。見届けの巡回・格上げ・決着・閉じるは P-T5c）。
   * 確かめと行の書き込みを、注文の鍵の中で直列に行う 1 つの操作:
   * 1. 今の取り込みの取引を最初の hash にして、探索つきで確かめる。確かめた取り込みが今の取り込みと同じなら、何も書かない。
   * 2. 違う取り込みを**確かめた**時だけ（読めない・見つからない・食い違いでは外さない）、`source_displaced { lost: 今の取り込み }` を書く。
   * 3. 新しく確かめ直し、通った直後に `source_realiased { inclusion, previous }` を書く（1 の証拠は、間に行を書いたので使わない）。
   * 既に外れている注文（2 の後で止まった）は 3 から。停止（X）は `deployment_halted` を書く。発行の同一性（予約の鍵）は束縛の行から作るので、
   * 付け替えても変わらない（署名は高々 1 回のまま）。
   */
  function recheckInclusion(paymentId: string): Promise<HandoverInclusionRecheck> {
    const orderDigest = store.byPaymentId(paymentId)?.handover?.orderDigest;
    if (closed || evidence === undefined || orderDigest === undefined) return Promise.resolve("unavailable");
    return withOrder(orderDigest, async () => {
      // 柵のもとの注文は、確かめ直しの操作（`recoverObservations`）だけが見直す（ここからは行を書けない: 行の門 `recovery_owned`）。
      if (store.openObservations.includes(paymentId)) return "unavailable";
      return (await recheckWithinOrder(paymentId)).result;
    });
  }

  /**
   * 取り込みの見直しの中身（**注文の鍵の中で呼ぶこと**）。行は `write` で書く（既定は store の追記。確かめ直しの操作は、store から受けた自分だけの
   * 追記の口を渡す）。`complete` は、確かめ直しの操作が、柵のもとの注文を済みにしてよいか: この呼び出しの中で、確かめが少なくとも 1 回、最後まで
   * 走って崩れを見ず、**書こうとした行が全て書けた**時だけ真（変わらない・付け替えた・外れを記録して付け替えの確かめがまだ）。行を書けなかった時
   * （外れの行でも付け替えの行でも）と、「外れたまま」で 1 回も走り切っていない時は偽。
   */
  async function recheckWithinOrder(
    paymentId: string,
    write: RowWriter = (event, patch) => store.append(paymentId, event, patch),
    until?: number,
  ): Promise<{ readonly result: HandoverInclusionRecheck; readonly complete: boolean; readonly journalFailed?: true }> {
    let observed = false;
    const answer = (result: HandoverInclusionRecheck, complete = false): { readonly result: HandoverInclusionRecheck; readonly complete: boolean } => ({ result, complete });
    if (closed) return answer("unavailable");
    const before = store.markedOrderOf(paymentId);
    const ref = orderRefOf(paymentId);
    const previous: MarkedInclusion | undefined = before?.alias;
    if (before === undefined || ref === undefined || previous === undefined || before.reconciled !== undefined) return answer("unavailable");
    /** 確かめた直後の、付け替えの行の中身（確かめた証拠からだけ作る。`previous` は今の取り込み）。 */
    const confirmOnce = async (): Promise<{ readonly inclusion: MarkedInclusion; readonly previous: MarkedInclusion } | "halted" | "pending" | "absent"> => {
      const outcome = await confirmWithinBudget(ref, previous.txRef, "now", until);
      // 設計 §2.4 (A)「receipt が消えた → `source_displaced`」: 確かめが通らなかった時だけ、記録した取り込みが正規でなくなったことの積極的な証拠
      // （`confirmDisplacement`: 1 つの確定の anchor に固定した、高さの block の hash の違い・receipt の無さ・取り込みの高さを含む完全な探索）を探す。
      // 揃えば外れとして記録してよい観測（`observed`）。揃わなければ（遅れた頭・窓の外・読めない・食い違い）、行を書かない（「まだ」）。
      if (outcome !== undefined && outcome.kind === "unresolved") {
        const lost = await displacementWithin(ref, previous, until);
        if (lost === "halted") return "halted";
        if (lost === "displaced") {
          observed = true;
          return "absent";
        }
      }
      if (outcome === undefined || outcome.kind === "gave_up" || outcome.kind === "unresolved") return "pending";
      if (outcome.kind === "halt") {
        await recordHalt(paymentId, outcome.halt);
        return "halted";
      }
      observed = true;
      return realiasedPayloadOf(outcome.evidence, ref, previous) as { readonly inclusion: MarkedInclusion; readonly previous: MarkedInclusion };
    };
    const same = (a: MarkedInclusion, b: MarkedInclusion): boolean => a.txRef === b.txRef && a.blockNumber === b.blockNumber && a.blockHash === b.blockHash && a.logIndex === b.logIndex;
    try {
      if (!before.displaced) {
        const seen = await confirmOnce();
        if (seen === "halted" || seen === "pending") return answer(seen);
        if (seen === "absent") {
          // receipt が消え、代わりの取り込みも無い: 外れを記録する（決済済みと言わなくなる）。付け替えの確かめは次の呼び出しから（同じ答えになる）。
          await write(SOURCE_DISPLACED_EVENT, { lost: { ...previous } });
          return answer("displaced", true);
        }
        if (same(seen.inclusion, previous)) return answer("unchanged", true);
        await write(SOURCE_DISPLACED_EVENT, { lost: { ...seen.previous } });
      }
      // 外れの行を書いた後は、前の確かめを使わない: 新しく確かめ、その直後に付け替えの行を書く。
      const fresh = await confirmOnce();
      if (fresh === "halted") return answer("halted");
      // 付け替えの確かめがまだ・代わりが無い: この呼び出しで外れを確かめて記録したか、代わりの無さを完全な読み取りで見ていれば済み（`observed`）。
      // 外れたままで来て 1 回も走り切っていなければ、済みでない。
      if (fresh === "pending" || fresh === "absent") return answer("displaced", observed);
      await write(SOURCE_REALIASED_EVENT, fresh);
      return answer("realiased", true);
    } catch {
      // 行を書けなかった（拒まれた・追記の失敗）。今の行の状態で答える（済みにはしない: `complete` は偽）。
      note?.(`handover inclusion recheck could not journal a row (paymentId=${paymentId})`);
      return { ...answer(store.markedOrderOf(paymentId)?.displaced === true ? "displaced" : "pending"), journalFailed: true };
    }
  }

  /**
   * 確かめの済んでいない注文の確かめ直し（タスク P-T5b。**この 1 つの操作だけ**が行う）。対象は `store.openObservations`（起動で読み込んだ行の終わりの
   * `store.recoveryCandidates`）の 2 種類:
   * - **取り込みの見直しの対象だった注文**（`source_settled` があり、決着が無い。発行済み・未発行で終わった注文も含む）: 見直し（`recheckInclusion` の中身）を
   *   最後まで走らせる。変わらない・付け替えた・外れを記録した → 済み（プロセスの記憶。行は見直しが書くものだけ）。走り切らなければ（行が書けなかった時を
   *   除く）、同じ操作の中で共通の決着（`witnessReconciliation`）を走らせ、決着の行か格上げを書けたら済み。どちらも決まらない → 残る。
   *   停止（X）→ 柵 → 停止の印 → `deployment_halted`。その注文の発行は懸かっていないが、見直しが見たかもしれない崩れは配備の全体に掛かる。
   * - **購入の確かめの途中だった注文**（下）: 前のプロセスが
   * `source_acknowledged` の後・結果の行の前に落ちた注文。落ちた確かめが前提の崩れ（X）を見ていたかもしれないので、済むまで回復の柵
   * （`store.recoveryPending`）が配備の全体を止めている。注文ごとに、購入と同じ鍵の中で、同じ確かめ（`confirmAndRecordSettlement` →
   * `confirmSettlement`）を、同じ時間の決まりで走らせ、ふつうの行を書く:
   * - 確かめた → `source_settled rv:3`、続けて `paid_undelivered`（受信は成立・未発行。落ちた試みの発行はやり直さない: 設計 §2.4 の再起動の表）。
   * - 進めない結果（食い違い・見つからない・候補の食い違い・決まらない候補）→ `unknown`（購入の時と同じ理由）。
   * - 停止（X）→ 柵 → 停止の印 → `deployment_halted` → この注文の `unknown`（購入の時と同じ）。次の起動は印で拒まれる。
   * - 走り切らなかった（読めない・時間が尽きた・探索が不完全・探索の候補がまだ決まらない）→ **何も書かない**。注文は `source_acknowledged` のままで、柵は残る（閉じる側に倒す）。
   * 起動時に、受付を開く前に 1 度呼ぶ（`openMainnetRouter`）。残った注文は、見届け（P-T5c）が続けて呼んで進める。
   */
  function recoverObservations(): Promise<HandoverObservationRecovery> {
    return recoverSome(undefined).then((done) => done.report);
  }

  /** 確かめ直しの順の始まり（巡回ごとに 1 つずらす: 前の方の注文が毎回の上限を使い切って、後ろの注文が読まれないことを防ぐ）。 */
  let recoveryCursor = 0;

  /**
   * 確かめ直しの本体。`limit` が無ければ（起動の 1 度）全ての残りを見る。`limit` があれば（巡回）、その数までを、後回しを守り、始まりをずらして見る。
   * 返す `examined` は、実際に確かめた注文の数（巡回の上限に数える）。
   */
  function recoverSome(limit: number | undefined): Promise<{ readonly report: HandoverObservationRecovery; readonly examined: number }> {
    const report = (): HandoverObservationRecovery => ({ open: store.openObservations.length, halted: store.markedHalted });
    // 確かめ直しは 1 つずつ（同時に呼ばれた 2 つ目は、1 つ目の後に、残りだけを見る）。
    return withKey("handover-observation-recovery", async () => {
      let examined = 0;
      if (closed || evidence === undefined) return { report: report(), examined };
      const open = store.openObservations;
      const start = limit === undefined || open.length === 0 ? 0 : recoveryCursor % open.length;
      if (limit !== undefined) recoveryCursor += 1;
      for (const paymentId of [...open.slice(start), ...open.slice(0, start)]) {
        // 止まっている配備では確かめない（停止が既に全てを止めている。柵は残る: 停止を解いた後の起動が、確かめ直しから始める）。
        if (store.markedHalted) break;
        if (limit !== undefined) {
          if (examined >= limit) break;
          const waiting = witnessBackoff.get(paymentId);
          if (waiting !== undefined && !stageReached(waiting.nextAt)) continue;
        }
        const orderDigest = store.byPaymentId(paymentId)?.handover?.orderDigest;
        if (orderDigest === undefined) continue;
        examined += 1;
        let witnessed: WitnessStep | undefined;
        // 注文の鍵の中で、store の持ち主の印の下で走らせる（その間だけ、この注文の行を書ける。済んだ注文は `run` が呼ばれない）。
        await withOrder(orderDigest, () =>
          store.runObservationRecovery(paymentId, async (kind, write): Promise<boolean> => {
            if (closed) return false;
            // この注文の行は、store から受けた `write`（この 1 回の確かめ直しだけの追記の口）で書く。ほかの所の追記は、行の門が拒む。
            // 取り込みの見直し: 済みにするのは、確かめが走り切って崩れを見ず、書こうとした行が全て書けた時だけ（`complete`）。
            if (kind === "inclusion") {
              // 見直し（`recheckWithinOrder`）を走らせ、走り切らなければ（行が書けなかった時を除く）、同じ操作・同じ注文の期限の中で、ふつうの共通の決着
              // （`witnessReconciliation`）を走らせる（P-T5c の 3 回目のレビュー）。決着（取り消し・別の使用 T′ の確定・期限切れ）か格上げを書けたら済み。
              witnessed = await witnessWithinOrder(paymentId, write, undefined, true, true);
              return recoveryDone(paymentId, witnessed);
            }
            // 見届けの観測（(c)）: 期限の前でも 1 度だけ確定の anchor の状態を読む。崩れも「まだ」も無く終われば済み。
            if (kind === "witness") {
              witnessed = await witnessWithinOrder(paymentId, write, undefined, true);
              return !witnessed.halted && witnessed.observed;
            }
            const ackTxRef = store.markedOrderOf(paymentId)?.ackTxRef;
            if (ackTxRef === undefined) return false;
            try {
              if (!(await confirmAndRecordSettlement(paymentId, ackTxRef, {}, "recovery", write))) return false;
              await write("paid_undelivered", { outcome: "not_sent", reason: OBSERVATION_CONFIRMED_AFTER_RESTART_REASON });
            } catch {
              // 行を書けなかった。今の行の状態のまま（済んでいなければ柵が残る）。
              note?.(`handover observation recovery could not journal a row (paymentId=${paymentId})`);
            }
            return false;
          }),
        );
        // 巡回の中: 済まなかった注文は、見届けと同じ後回しに入れる（済んだ注文は後回しから外す）。
        if (limit !== undefined) {
          if (store.openObservations.includes(paymentId)) noteWitness(paymentId, witnessed?.progressed === true ? witnessed : { progressed: false, halted: false, escalated: witnessed?.escalated === true, recheckComplete: false, observed: false, journalFailed: false }, stageNow());
          else witnessBackoff.delete(paymentId);
        }
      }
      return { report: report(), examined };
    });
  }

  /* ──────────────────────────────────────────────────────────────────────────────
   * 見届け（印のある journal の配備だけ。設計 §2.4、タスク P-T5c）
   * ────────────────────────────────────────────────────────────────────────────── */

  const witnessSettings: HandoverWitnessSettings = {
    intervalMs: positiveOr(evidence?.witness?.intervalMs, 60_000),
    maxOrdersPerPass: positiveOr(evidence?.witness?.maxOrdersPerPass, 16),
    maxBackoffMs: positiveOr(evidence?.witness?.maxBackoffMs, 900_000),
    escalatedIntervalMs: positiveOr(evidence?.witness?.escalatedIntervalMs, 1_800_000),
    scheduler: evidence?.witness?.scheduler ?? DEFAULT_WITNESS_SCHEDULER,
  };
  /**
   * 注文ごとの後回し（次に見る単調な時計の ms と、続けた「進まない」の数）。プロセスの記憶（行からは作らない。再起動で空から）。証拠は持たない
   * （読んだ値は、その場の 1 回の行の書き込みにだけ使う）。
   */
  const witnessBackoff = new Map<string, { readonly failures: number; readonly nextAt: number }>();
  /**
   * 共通の決着の読みの、壁の時計に頼らない下限（タスク P-T5c の持ち越し。P-T6 で閉じる）。壁の時計の `validBefore` は前の絞り込みでしかなく、決めるのは
   * 確定の anchor の時刻（`witnessReconciliation` の `not_due`）。壁の時計が後ろへ跳んでも、`validBefore` の前と見える注文を、単調な時計で
   * `maxBackoffMs` ごとに 1 度は読む（初めて見た時から数える）。プロセスの記憶（再起動で空から）。
   */
  const witnessChainCheckAt = new Map<string, number>();
  const chainCheckDue = (paymentId: string): boolean => {
    const last = witnessChainCheckAt.get(paymentId);
    if (last === undefined) {
      witnessChainCheckAt.set(paymentId, stageNow());
      return false;
    }
    return stageReached(last + witnessSettings.maxBackoffMs);
  };
  /** 共通の決着を読みに行ってよいか（壁の時計の前の絞り込み、または上の下限）。 */
  const reconciliationDue = (paymentId: string): boolean => validBeforePassed(paymentId) || chainCheckDue(paymentId);

  interface WitnessStep {
    /** 行を 1 つ以上書いた。 */
    readonly progressed: boolean;
    /** 前提の崩れを見た（停止を記録した）。 */
    readonly halted: boolean;
    /** 格上げの条件を見た（書いた・既にあった）。低い頻度で読み続ける。 */
    readonly escalated: boolean;
    /** 取り込みの見直しが最後まで走った（`recheckWithinOrder` の `complete`）。 */
    readonly recheckComplete: boolean;
    /**
     * 共通の決着の観測（`witnessReconciliation`）が、確定の anchor の状態を読み終えて、崩れでも「まだ」でもない答え（`not_due`・`finalized`・
     * `expired`・`escalate`）を返し、書く行があれば書けた。回復の柵の (c) は、これで済む。
     */
    readonly observed: boolean;
    /** 書こうとした行が書けなかった（拒まれた・書けたか分からない）。この回はそこで止めた（続く決着を書かない）。 */
    readonly journalFailed: boolean;
  }

  /** 束縛の `validBefore` を、壁の時計が過ぎたか（共通の決着の前に chain を読みに行かないための前の絞り込み。決めるのは確定の anchor の時刻）。 */
  function validBeforePassed(paymentId: string): boolean {
    const validBefore = store.markedOrderOf(paymentId)?.bound?.validBefore;
    return validBefore !== undefined && BigInt(Math.floor(now() / 1000)) >= BigInt(validBefore);
  }

  /** 期限で閉じてよい時刻か（`acceptBy` と受信の offer の期限の両方を過ぎた。読めなければ偽 = 閉じない）。 */
  function acceptExpired(intent: Intent): boolean {
    const acceptBy = intent.handover?.acceptBy;
    const offerExpiresAt = intent.source.offer?.extra?.["expiresAt"];
    if (typeof acceptBy !== "number" || !(acceptBy > 0) || typeof offerExpiresAt !== "number" || !Number.isSafeInteger(offerExpiresAt)) return false;
    const at = now();
    return at >= acceptBy && at >= offerExpiresAt * 1000;
  }

  /** 閉じる行の理由（閉じる時でなければ `undefined`）。行だけと壁の時計から。 */
  function closingReasonOf(paymentId: string): "reconciled_without_settlement" | "expired_unsettled" | undefined {
    const order = store.markedOrderOf(paymentId);
    const intent = store.byPaymentId(paymentId);
    if (order === undefined || intent === undefined || order.bound === undefined || order.closed !== undefined || isTerminal(intent.status) || order.rows.includes(HANDOVER_RESERVED_ROW)) return undefined;
    if (order.reconciled !== undefined && order.reconciled !== "finalized") return "reconciled_without_settlement";
    // 期限で閉じるのは、束縛だけの注文（状態 `created`。決済の試みの途中・受け付けた注文は閉じない）。
    return intent.status === "created" && acceptExpired(intent) ? "expired_unsettled" : undefined;
  }

  /** 鍵を取って見る値がある注文か（壁の時計での前の絞り込み。何も決まらない注文の鍵を取らない: 購入の道を待たせない）。 */
  function witnessDue(paymentId: string): boolean {
    const order = store.markedOrderOf(paymentId);
    if (order === undefined || order.bound === undefined) return false;
    if (order.reconciled !== undefined) witnessChainCheckAt.delete(paymentId);
    if (order.reconciled === undefined && (order.rows.includes("source_settled") || reconciliationDue(paymentId))) return true;
    return closingReasonOf(paymentId) !== undefined;
  }

  /**
   * 1 つの注文の見届け（**注文の鍵の中で呼ぶこと**。確かめと、その直後の行の書き込みを、注文ごとに直列にする）。行は `write` で書く（確かめ直しの済んでいない
   * 注文は、store から受けた持ち主の口）。順:
   * 1. 支払いの決着（決着の行が無い時）:
   *    (A) `source_settled` のある注文: 外れていない今の取り込みを確定の anchor で確かめ、同じ取り込みなら `source_reconciled: finalized`。
   *        決まらなければ取り込みの見直し（`recheckWithinOrder`: 外れ・付け替え）。
   *    (A)(B) 共通（壁の時計が `validBefore` を過ぎた後。決めるのは確定の anchor の時刻）: `witnessReconciliation` → `finalized`（(A)）／`paid_finalized`（(B)）／
   *        `unused_after_expiry`／`canceled`／格上げ（1 度だけ書く）。読めない・まだ → 何も書かない。X → 停止（柵 → 印 → 行）。
   * 2. 閉じる（決着とは独立）: 発行しない決着 → `reconciled_without_settlement`。束縛だけで `acceptBy` と offer の期限を過ぎた → `expired_unsettled`。
   * `hint` は運用者の示した取引の hash（手がかりとしてだけ使う）。
   */
  async function witnessWithinOrder(paymentId: string, write: RowWriter, hint?: string, force = false, inclusionRecovery = false): Promise<WitnessStep> {
    let progressed = false;
    let recheckComplete = false;
    let escalated = false;
    let observed = false;
    let journalFailed = false;
    const step = (halted = false): WitnessStep => ({ progressed, halted, escalated, recheckComplete, observed, journalFailed });
    const ref = orderRefOf(paymentId);
    if (closed || evidence === undefined || ref === undefined) return step();
    const { reader, settings } = evidence;
    // 見届けの探索だけ、広い幅を使う（決済の時の探索・取り込みの見直しは `logWindowBlocks` のまま）。
    const expectation = settlementExpectationOf(ref, {
      confirmations: settings.confirmations,
      logWindowBlocks: settings.logWindowBlocks,
      ...(settings.witnessLogWindowBlocks === undefined ? {} : { witnessLogWindowBlocks: settings.witnessLogWindowBlocks }),
    });
    // 注文ごとの全体の期限（1 つの注文の見届けは、確定の確かめ・取り込みの見直し・共通の決着を合わせて `budgetMs` まで）。過ぎたら chain を読まない
    // （「まだ」: 何も書かない。行だけで決まる閉じる行は書く）。
    const orderDeadline = stageNow() + settings.budgetMs;
    const timeLeft = (): boolean => !stageReached(orderDeadline);
    const halt = async (seen: AssumptionHalt): Promise<WitnessStep> => {
      // 柵が先（何も待たずに）。止める行は store の 1 つの操作（柵 → 印 → 行）。
      store.raiseHaltBarrier();
      await recordHalt(paymentId, seen);
      return step(true);
    };
    const writeRow = async (event: string, patch: Readonly<Record<string, unknown>>): Promise<boolean> => {
      try {
        await write(event, patch);
      } catch {
        // 拒まれた（1 バイトも書いていない）か、書けたか分からない。次の行へ進まない（呼ぶ側は今の行の状態で続きを決める）。
        note?.(`handover witness could not journal a row (paymentId=${paymentId})`);
        journalFailed = true;
        return false;
      }
      progressed = true;
      return true;
    };

    // 1. 支払いの決着
    let order = store.markedOrderOf(paymentId);
    // `inclusionRecovery`: 回復の (b) の確かめ直し（確定の確かめはせず、見直しから。見直しが走り切れば決着は読まない。走り切らなければ、同じ期限の中で
    // 共通の決着を読む: P-T5c の 3・4 回目のレビュー）。
    if (order !== undefined && order.reconciled === undefined && order.rows.includes("source_settled")) {
      const alias = order.alias;
      if (!inclusionRecovery && !order.displaced && alias !== undefined) {
        let seen: Awaited<ReturnType<typeof verifyFinalized>>;
        try {
          seen = await verifyFinalized(reader, expectation, { transaction: alias.txRef, deadlineAt: orderDeadline });
        } catch {
          return step();
        }
        if (seen.kind === "halt") return halt(seen.halt);
        if (seen.kind === "finalized") {
          const payload = reconciledPayloadOf(seen.evidence, ref, "finalized");
          // 今の取り込みと同じ時だけ（違う取り込みの確定は、外れの見直しが先: 外れていない注文の別の取り込みの `finalized` は reducer も断る）。
          if (sameInclusion(payload["inclusion"] as MarkedInclusion, alias) && !(await writeRow(SOURCE_RECONCILED_EVENT, payload))) return step();
        }
      }
      if (store.markedOrderOf(paymentId)?.reconciled === undefined && timeLeft()) {
        const recheck = await recheckWithinOrder(paymentId, write, orderDeadline);
        if (recheck.result === "halted") return step(true);
        recheckComplete = recheck.complete;
        if (recheck.result === "realiased" || (recheck.result === "displaced" && recheck.complete)) progressed = true;
        // 見直しの行（外れ・付け替え）が書けなかった: ここで止める（自動の巡回・回復・運用者の操作の全てが、この 1 か所を通る）。続く決着で柵を下ろさない。
        if (recheck.journalFailed === true) {
          journalFailed = true;
          return step();
        }
        if (inclusionRecovery && recheck.complete) return step();
      }
    }
    order = store.markedOrderOf(paymentId);
    // `force`: 回復の柵の (c) の確かめ直し。壁の時計が `validBefore` の前でも 1 度だけ読む（確定の anchor の状態の読み取りが、実装の確かめを含む。
    // 前のプロセスの観測が見たかもしれない崩れを、ここで見直す。期限の前なら `not_due` で何も書かない）。
    if (order !== undefined && order.reconciled === undefined && (reconciliationDue(paymentId) || hint !== undefined || force || inclusionRecovery) && timeLeft()) {
      witnessChainCheckAt.set(paymentId, stageNow());
      const known = [...new Set([...(hint === undefined ? [] : [hint]), ...(order.alias === undefined ? [] : [order.alias.txRef]), ...order.aliases, ...order.identities])];
      let seen: Awaited<ReturnType<typeof witnessReconciliation>>;
      try {
        seen = await witnessReconciliation(reader, expectation, ref, { knownTransactions: known, deadlineAt: orderDeadline });
      } catch {
        return step();
      }
      switch (seen.kind) {
        case "halt":
          return halt(seen.halt);
        case "finalized": {
          // (A) は `finalized`（外れていない注文は今の取り込みと同じ時だけ reducer が受ける）、(B) は `paid_finalized`（発行の道には入らない）。
          const settled = order.rows.includes("source_settled");
          const payload = reconciledPayloadOf(seen.evidence, ref, settled ? "finalized" : "paid_finalized");
          // 外れていない (A) の注文で、確定した 1 つの使用が今の取り込みと違う（別の取引 T′）: nonce は 1 度しか使えないので、記録した取り込みは
          // 使用ではない（正規なら使用が 2 つになり、格上げになっている）。外れの積極的な証拠として、先に `source_displaced` を書く（reducer は、外れて
          // いない注文の別の取り込みの `finalized` を断る）。続く `finalized` が別名を付け替える（外れたまま。記録 §4）。
          if (settled && !order.displaced && order.alias !== undefined && !sameInclusion(payload["inclusion"] as MarkedInclusion, order.alias)) {
            if (!(await writeRow(SOURCE_DISPLACED_EVENT, { lost: { ...order.alias } }))) return step();
          }
          if (!(await writeRow(SOURCE_RECONCILED_EVENT, payload))) return step();
          observed = true;
          break;
        }
        case "expired":
          if (!(await writeRow(SOURCE_RECONCILED_EVENT, expiryReconciledPayloadOf(seen.evidence, ref)))) return step();
          observed = true;
          break;
        case "escalate":
          escalated = true;
          // 格上げは 1 度だけ（2 度目は書かない。読み続けるのは低い頻度）。
          if (!order.escalated && !(await writeRow(SOURCE_RECONCILE_ESCALATED_EVENT, escalationPayloadOf(seen.reason)))) return step();
          observed = true;
          break;
        case "not_due":
          // 確定の anchor の状態を読んだ（実装の確かめを含む）。書く行は無い。
          observed = true;
          break;
        default:
          // `not_due`・`pending`: 何も書かない（読めないことは格上げにも閉じる理由にもしない）。
          break;
      }
    }

    // 2. 閉じる（決着とは独立の仕事。進行中の購入は、同じ注文の鍵の外では走らない）。
    const reason = closingReasonOf(paymentId);
    if (reason !== undefined) await writeRow(HANDOVER_CLOSED_EVENT, { reason });
    return step();
  }

  /** 1 つの注文を、注文の鍵の中で見る（確かめ直しの済んでいない注文は、store の持ち主の口の下で）。 */
  function witnessOrder(paymentId: string, hint?: string): Promise<WitnessStep | undefined> {
    const orderDigest = store.byPaymentId(paymentId)?.handover?.orderDigest;
    if (orderDigest === undefined) return Promise.resolve(undefined);
    const run = (): Promise<WitnessStep | undefined> => withOrder(orderDigest, async (): Promise<WitnessStep | undefined> => {
      if (closed) return undefined;
      if (!store.openObservations.includes(paymentId)) return witnessWithinOrder(paymentId, (event, patch) => store.append(paymentId, event, patch), hint);
      // 確かめ直しの済んでいない注文: 止まっている配備では確かめない（`recoverObservations` と同じ）。行は持ち主の口だけで書く（確かめずに柵を下ろさない）。
      if (store.markedHalted) return undefined;
      let seen: WitnessStep | undefined;
      await store.runObservationRecovery(paymentId, async (kind, write): Promise<boolean> => {
        if (closed) return false;
        seen = await witnessWithinOrder(paymentId, write, hint);
        // 取り込みの見直しの対象だった注文は、見直しが最後まで走った時か、確定の anchor で確かめた決着を書けた時に済み。購入の確かめの途中だった注文は、
        // 結果の行（閉じる行で状態が変わる）で済む（ここでは済みにしない）。
        if (kind === "witness") return !seen.halted && seen.observed;
        return kind === "inclusion" && recoveryDone(paymentId, seen);
      });
      return seen;
    });
    // 確かめ直しの済んでいない注文は、確かめ直しの操作と同じ鍵の順（確かめ直しの鍵 → 注文の鍵）で 1 つずつ（store の持ち主の口は同時に 1 つだけ）。
    // 柵のもとの注文は起動の時に決まり、増えない: ここで柵のもとでなければ、後で柵のもとになることは無い。
    return store.openObservations.includes(paymentId) ? withKey("handover-observation-recovery", run) : run();
  }

  /**
   * 回復の (b) の注文が済んだか: 見直しが走り切った、または共通の決着の行がある・格上げを書けた（確定の anchor で見た）。停止を見た時・行が書けなかった時は
   * 済まない。
   */
  function recoveryDone(paymentId: string, seen: WitnessStep): boolean {
    if (seen.halted || seen.journalFailed) return false;
    return seen.recheckComplete || store.markedOrderOf(paymentId)?.reconciled !== undefined || (seen.escalated && seen.observed);
  }

  function positiveOr(value: number | undefined, fallback: number): number {
    return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
  }

  /** 後回しを更新する（進んだ注文は次の巡回で、格上げは低い頻度で、ほかは倍々に頭打ちまで）。 */
  function noteWitness(paymentId: string, seen: WitnessStep | undefined, at: number): void {
    if (seen?.progressed === true) {
      witnessBackoff.delete(paymentId);
      return;
    }
    const failures = (witnessBackoff.get(paymentId)?.failures ?? 0) + 1;
    const wait = seen?.escalated === true ? witnessSettings.escalatedIntervalMs : Math.min(witnessSettings.maxBackoffMs, witnessSettings.intervalMs * 2 ** Math.min(failures, 30));
    witnessBackoff.set(paymentId, { failures, nextAt: at + wait });
  }

  /** 見届けの順の始まり（巡回ごとに 1 つずらす。確かめ直しの `recoveryCursor` と同じ理由）。 */
  let witnessCursor = 0;
  /** 巡回の数（上限が 1 の時の、確かめ直しとふつうの列の交互に使う）。 */
  let witnessPassCount = 0;

  function witnessPass(): Promise<HandoverWitnessPass> {
    const report = (examined: number, progressed: number): HandoverWitnessPass => ({ examined, progressed, open: store.openObservations.length, halted: store.markedHalted });
    return withKey("handover-witness-pass", async (): Promise<HandoverWitnessPass> => {
      if (closed || evidence === undefined) return report(0, 0);
      const limit = witnessSettings.maxOrdersPerPass;
      const queue = store.markedWitnessQueue();
      const ordered = queue === undefined ? [] : [...new Set([...queue.settlement, ...queue.closing])];
      // ふつうの列で今見てよい注文（確かめ直しの済んでいない注文は、下の確かめ直しだけが見る。同じ巡回で 2 度読まない）。
      const ordinaryDue = (paymentId: string): boolean => {
        if (store.openObservations.includes(paymentId)) return false;
        const waiting = witnessBackoff.get(paymentId);
        return !(waiting !== undefined && !stageReached(waiting.nextAt)) && witnessDue(paymentId);
      };
      // 公平さ: ふつうの列に見てよい注文があれば、巡回の上限の半分（切り上げ）をふつうの列に取っておく。上限が 1 の時は、確かめ直しとふつうの列を
      // 巡回ごとに交互にする（どちらも飢えない）。ふつうの列が空なら、確かめ直しが上限まで使う。
      const pass = witnessPassCount;
      witnessPassCount += 1;
      const ordinaryWaiting = ordered.some(ordinaryDue);
      const recoveryLimit = !ordinaryWaiting ? limit : limit > 1 ? limit - Math.ceil(limit / 2) : pass % 2 === 0 ? 1 : 0;
      // 確かめ直しの済んでいない注文（回復の柵）は、巡回のたびに確かめ直す（起動の 1 度だけにしない）。巡回の上限と後回しを同じに数え、始まりをずらす。
      const recovered = recoveryLimit > 0 ? await recoverSome(recoveryLimit) : { examined: 0 };
      if (queue === undefined) return report(recovered.examined, 0);
      let examined = recovered.examined;
      let progressed = 0;
      const start = ordered.length === 0 ? 0 : witnessCursor % ordered.length;
      witnessCursor += 1;
      for (const paymentId of [...ordered.slice(start), ...ordered.slice(0, start)]) {
        // 配備の停止の間も、ふつうの見届け（読むだけの決着と閉じる行）は続ける（記録 §4。決済と発行は止まったまま）。確かめ直しは停止の間は走らない。
        if (closed || examined >= limit) break;
        if (!ordinaryDue(paymentId)) continue;
        examined += 1;
        const seen = await witnessOrder(paymentId);
        noteWitness(paymentId, seen, stageNow());
        if (seen?.progressed === true) progressed += 1;
        // 前提の崩れを見たら、この巡回はここまで（同じ崩れを注文ごとに読み直さない）。
        if (seen?.halted === true) break;
      }
      return report(examined, progressed);
    });
  }

  let witnessStarted = false;
  let witnessCancel: (() => void) | undefined;
  let witnessRunning: Promise<void> | undefined;
  function scheduleWitness(): void {
    if (!witnessStarted || closed) return;
    witnessCancel = witnessSettings.scheduler!.after(witnessSettings.intervalMs, () => {
      witnessCancel = undefined;
      if (!witnessStarted || closed) return;
      witnessRunning = witnessPass().then(
        () => undefined,
        () => undefined,
      ).then(() => {
        witnessRunning = undefined;
        scheduleWitness();
      });
    });
  }
  function startWitness(): void {
    if (witnessStarted || closed || evidence === undefined) return;
    witnessStarted = true;
    scheduleWitness();
  }
  async function stopWitness(): Promise<void> {
    witnessStarted = false;
    witnessCancel?.();
    witnessCancel = undefined;
    await witnessRunning;
  }

  /* ──────────────────────────────────────────────────────────────────────────────
   * 返金の側の chain の読み取り（印のある journal の配備だけ。設計 §2.6、タスク P-T5d）
   * ────────────────────────────────────────────────────────────────────────────── */

  /**
   * 1 回の返金の操作（予定・署名の許し）の chain の読み取り。注文の鍵・store の列の外で読み、結果（1 度だけ使える）を store の判定に渡す。store は列の中で、
   * 今の行で兄弟・保留・見届けを作り直して照らす（読んだ後に変わった行は、判定が断る）。読み取りは全て同じ確定の anchor `F` のもの:
   * 1. 受信の側: 申告の取引を `F` で読み、全ての `AuthorizationUsed` と直後の `Transfer` を取り出す（要求の中の同一性は使わない）。
   * 2. 送信の側: 兄弟（`store.markedRefundOutboundTargetsOf`。判定と同じ関数）の上流用の署名のそれぞれを「使われず、今後も使えない」と確かめる。
   *    送信の側の読み取りは `F` に固定する（決着の確定の block が `F` でなければ放さない）。
   * 3. 封（`sealRefundChainEvidence`）: 読み取りを使い切り、段と対象（`step`）に結び付ける。anchor が揃わなければ封を作らず、store が断る
   *    （`chain_unverified`。読み直せば揃う）。
   * 停止（X）を見たら柵を立てて停止を記録し、断る。読めない・まだは断る（「無い」とは言わない）。答えは固定の語だけ。
   */
  async function refundChainOf(network: unknown, inboundKey: unknown, step: (inboundKey: string) => RefundChainStep): Promise<{ readonly ok: true; readonly chain: unknown } | { readonly ok: false; readonly code: RefundRefusal | "unavailable" }> {
    if (closed || evidence === undefined) return { ok: false, code: "unavailable" };
    if (store.markedHalted) return { ok: false, code: "halted" };
    if (typeof network !== "string" || typeof inboundKey !== "string" || !inboundKey.startsWith(`${network}|`)) return { ok: false, code: "malformed" };
    const transaction = inboundKey.slice(network.length + 1);
    if (inboundKeyOf(network, transaction) !== inboundKey) return { ok: false, code: "malformed" };
    const { reader, settings, deploymentId } = evidence;
    if (reader.identity.network !== network) return { ok: false, code: "out_of_scope" };
    const deadlineAt = stageNow() + settings.budgetMs;
    const halted = async (paymentId: string, seen: AssumptionHalt): Promise<{ readonly ok: false; readonly code: "halted" }> => {
      store.raiseHaltBarrier();
      await recordHalt(paymentId, seen);
      return { ok: false, code: "halted" };
    };
    let inbound: Awaited<ReturnType<typeof readRefundInbound>>;
    try {
      inbound = await readRefundInbound(reader, { network, transaction, deadlineAt });
    } catch {
      return { ok: false, code: "unavailable" };
    }
    // 停止の行は注文に結び付ける（索引の購入があればそれ。無ければ行にできず、印だけが残る: `recordHalt`。診断に hash を出さない固定の名前で）。
    if (inbound.kind === "halt") return halted(store.paymentsOfInbound(inboundKey)[0] ?? "refund", inbound.halt);
    if (inbound.kind === "pending") return { ok: false, code: "inbound_unreadable" };
    if (inbound.kind === "absent") return { ok: false, code: "inbound_unconfirmed" };
    if (inbound.kind === "conflict") return { ok: false, code: "inbound_conflict" };
    const authKeys = [...new Set(inbound.evidence.uses.map((use) => use.authKey))].sort();
    const clears: RefundOutboundClear[] = [];
    for (const { paymentId, statement } of store.markedRefundOutboundTargetsOf(inboundKey, network, authKeys)) {
      // 照らす値は、署名の前の記録（行を書く時と再生で確かめた記録）だけから、読み取りが作る（digest を計算し直して記録と照らす）。
      let seen: Awaited<ReturnType<typeof readRefundOutbound>>;
      try {
        seen = await readRefundOutbound(reader, { deploymentId, paymentId, record: statement },{ confirmations: settings.confirmations, logWindowBlocks: settings.logWindowBlocks }, { deadlineAt, pin: inbound.evidence.anchor });
      } catch {
        // 読み手が上流の network・資産を読まない（別の chain の署名）・読み手の失敗: 確かめられない。
        return { ok: false, code: "outbound_unresolved" };
      }
      if (seen.kind === "halt") return halted(paymentId, seen.halt);
      if (seen.kind === "used") return { ok: false, code: "outbound_used" };
      if (seen.kind === "unresolved") return { ok: false, code: "outbound_unresolved" };
      clears.push(seen.evidence);
    }
    // 封（受信と送信の読み取りが同じ anchor で、この呼び出しの読み取りであること）を作れなければ `undefined`: store が chain_unverified で断る。
    try {
      return { ok: true, chain: sealRefundChainEvidence(inbound.evidence, clears, step(inboundKey)) };
    } catch {
      return { ok: false, code: "unavailable" };
    }
  }

  async function planRefund(request: RefundPlanRequest, env: RefundEnv): ReturnType<IntentStore["planRefund"]> {
    const read = await refundChainOf(request?.network, request?.inboundKey, (inboundKey) => ({ step: "plan", inboundKey }));
    const result = read.ok ? await store.planRefund(request, env, read.chain) : read;
    note?.(`refund plan by the operator: ${result.ok ? "planned" : result.code}`);
    return result;
  }

  async function markRefundSigned(refundId: string, env: RefundEnv): Promise<RefundStepResult> {
    const current = store.refunds.find((refund) => refund.refundId === refundId);
    // 無い予定・別の状態の予定は、chain を読まずに store が断る（`not_found`・`wrong_state`）。
    if (current === undefined || current.state !== "planned") return store.markRefundSigned(refundId, env);
    const read = await refundChainOf(current.network, current.inboundKey, () => ({ step: "sign", refundId, paymentId: current.paymentId }));
    const result = read.ok ? await store.markRefundSigned(refundId, env, read.chain) : read;
    note?.(`refund signing permission by the operator: ${result.ok ? "allowed" : result.code}`);
    return result;
  }

  async function resolveWithTransaction(paymentId: string, txRef: string): Promise<HandoverOperatorResolution> {
    if (typeof txRef !== "string" || !/^0x[0-9a-f]{64}$/.test(txRef)) return { ok: false, code: "invalid" };
    if (closed || evidence === undefined) return { ok: false, code: "unavailable" };
    if (typeof paymentId !== "string" || store.markedOrderOf(paymentId)?.bound === undefined) return { ok: false, code: "not_found" };
    const seen = await witnessOrder(paymentId, txRef);
    // 監査の跡: 運用者の操作であることと結果の語だけ（hash・値は出さない。行は見届けと同じ）。
    const order = store.markedOrderOf(paymentId);
    const answer: HandoverOperatorResolution =
      seen === undefined
        ? { ok: false, code: store.markedHalted ? "halted" : "unavailable" }
        : seen.halted
          ? { ok: false, code: "halted" }
          : seen.journalFailed
            ? // 書こうとした行が書けなかった（決着・格上げを伝えない）。
              { ok: false, code: "journal_failed" }
            : order?.reconciled !== undefined
              ? { ok: true, outcome: "reconciled" }
              : // 格上げは、その行が行の状態にある時だけ伝える。
                seen.escalated && order?.escalated === true
                ? { ok: true, outcome: "escalated" }
                : { ok: true, outcome: validBeforePassed(paymentId) ? "pending" : "not_due" };
    note?.(`handover operator resolution (paymentId=${paymentId}): ${answer.ok ? answer.outcome : answer.code}`);
    return answer;
  }

  /**
   * 設計 §5.1 の 6〜10 と、発行の呼び出し。**結び付けの行が journal にある注文だけ**に呼ぶ。7 の前で戻るときは必ず `source_failed {not_sent}` を書く（§5.1 の 11）。
   * - testnet（証拠の道の無い core）: 読み直し 1 回目 → `source_pending` → verify → 予算の予約 → 期限 → settle → `source_settled` → 発行。
   * - 印のある journal の配備（証拠の道）: 読み直し 1 回目 → `source_pending` → verify → 予算の予約 → 期限 → settle → 成功の応答を `source_acknowledged` →
   *   chain の証拠の確かめ（書く直前の確かめ直しまで）→ `source_settled rv:3` → 発行。各段の前に、決済の述語（停止など）を確かめる。
   */
  async function settleLeg(
    paymentId: string,
    recorded: IntentHandover,
    profile: HandoverProfile,
    inbound: HandoverInbound,
    credential: PaymentCredential,
  ): Promise<{ readonly result: HandoverPurchaseResult; readonly stored: boolean }> {
    const intent = store.byPaymentId(paymentId);
    if (intent === undefined || intent.handover === undefined || intent.status !== "created" || intent.boundCredential?.digest === undefined) {
      return { result: stateNow(paymentId), stored: false };
    }
    const offer = intent.source.offer;
    const done = (): { readonly result: HandoverPurchaseResult; readonly stored: boolean } => ({ result: stateNow(paymentId), stored: false });
    // 「Router は settle を始めていない」の印（今の標準の購入と同じ: `subetha-exact` の受信だけ）。
    const preSettleMark = profile.sourceRail === "subetha-exact" ? { settleStarted: false as const } : {};
    const window = intent.source.settleWindow;
    const windowPatch = window === undefined ? {} : { mayStillSettleUntil: window };
    const notSent = async (reason: string, patch: Readonly<Record<string, unknown>> = windowPatch): Promise<{ readonly result: HandoverPurchaseResult; readonly stored: boolean }> => {
      await journalAppend(paymentId, "source_failed", { ...preSettleMark, outcome: "not_sent", reason, ...patch });
      return done();
    };

    // 6. 上流の読み直し（1 回目）: 宛先ホストの枠 → `discover` → 保存した上流の offer と完全一致。credential はまだ Router の外へ出ていない。
    // 承認した上流の一覧（設計 §4）: 読み取りの要求の前に照らす。決済の前なので、外れれば `not_sent`。
    if (!upstreamAllowed(profile.profileId, recorded.url)) return notSent(UPSTREAM_NOT_APPROVED);
    const parsed = parseUpstreamUrl(recorded.url, { denyHosts });
    if (!parsed.ok) return notSent("offer_unavailable");
    const host = gate.admitHost(parsed.host);
    if (!host.ok) {
      note?.(`handover upstream re-read was not admitted by the destination gate (paymentId=${paymentId})`);
      return notSent("offer_unavailable");
    }
    const mppRail = profile.rail === "mpp" ? deps.outboundMpp : undefined;
    if (profile.rail === "mpp" && (mppRail === undefined || handover.tempo === undefined)) return notSent("offer_unavailable");
    const rereadOnce = (): Promise<{ readonly offers: readonly DestinationOffer[]; readonly challenge: unknown } | undefined> =>
      withLease(host.lease, async (): Promise<{ readonly offers: readonly DestinationOffer[]; readonly challenge: unknown } | undefined> => {
        try {
          const found = await (mppRail === undefined ? outbound.discover(profile.profileId, { url: parsed.url, method: "GET" }) : mppRail.discover(profile.profileId, { url: parsed.url, method: "GET" }));
          const discovered = found.offers;
          return Array.isArray(discovered) ? { offers: discovered, challenge: found.challenge } : undefined;
        } catch {
          return undefined;
        }
      });
    // 印のある journal の注文（設計 §3）: 読み直しの結果は、段の期限（`upstreamReadMs`、単調な時計）の内に戻った時だけ使う。
    const read = evidence === undefined ? await rereadOnce() : await withinStage(responseTiming.upstreamReadMs, rereadOnce).then((answer) => (answer.kind === "on_time" ? answer.value : undefined));
    if (read === undefined) return notSent("offer_unavailable");
    const approved = stableJson(recorded.upstreamOffer);
    if (!read.offers.some((candidate) => stableJson(candidate) === approved)) return notSent("offer_changed");
    // 読み取りの後: 署名する offer（記録した上流の offer）の受取先が、その行の受取先にあること。
    if (!upstreamAllowed(profile.profileId, recorded.url, recorded.upstreamOffer.payTo)) return notSent(UPSTREAM_NOT_APPROVED);
    // 上流が MPP: 今の challenge の credential の長さの見積もりが上限を超えるなら、settle を始めない（`docs/handover-mpp-upstream-design.md` §4.2）。
    if (mppRail !== undefined && handover.tempo !== undefined && !mppCredentialFits(mppRail, profile.profileId, recorded.upstreamOffer, read.challenge, handover.tempo.maxCredentialBytes)) {
      return notSent("offer_unavailable");
    }
    await stop("purchase_after_reread", paymentId);

    /**
     * 決済を止める理由（印のある journal の注文だけ。止めなければ `undefined`）。行だけから作る store の述語（`settlementBlockersFor`）をそのまま使う:
     * 受け付け（`source_pending` を書く前）と、続き（verify・予算の予約・settle を呼ぶ直前）。別の注文が見た停止も、ここで止まる。
     */
    const settlementStop = (stage: "admission" | "continuation"): string | undefined => {
      if (evidence === undefined) return undefined;
      const blockers = store.settlementBlockersFor(paymentId, stage);
      if (blockers === undefined) return "settlement_blocked";
      if (blockers.length === 0) return undefined;
      return blockers.includes("assumption_broken") ? "source_evidence_assumption" : "settlement_blocked";
    };

    // 7. `source_pending`（**verify の前**。ここから先で止まれば、再起動の後は受信レグ `unknown`: verify を送ったかもしれない）。
    if (evidence === undefined) {
      await journalAppend(paymentId, "source_pending", {});
    } else {
      const refused = settlementStop("admission");
      if (refused !== undefined) return notSent(refused);
      try {
        await store.append(paymentId, "source_pending", {});
      } catch (error) {
        // 1 バイトも書かずに断った行（署名者の入れ替え・決済の述語）は、journal の失敗とは別に扱う: 外へは何も送っていないので「送っていない」で終える。
        if (error instanceof OutboundSignerChangedError) return notSent("outbound_signer_changed");
        if (error instanceof MarkedRowRefusedError) return notSent("settlement_blocked");
        throw new JournalWriteError();
      }
    }
    await stop("purchase_after_source_pending", paymentId);

    // 8. verify（ここで初めて credential が Router の外へ出る）。印のある journal の注文は、呼ぶ直前に決済の述語（続き）をもう一度見る。
    const beforeVerify = settlementStop("continuation");
    if (beforeVerify !== undefined) return notSent(beforeVerify);
    let verified: InboundVerifyResult;
    // 印のある journal の注文（証拠を要る注文）: 応答の決まり（版 1）の口で verify し、P-T1 の表（`readVerifyReply`）のとおりに読む。照らす値（払った者・
    // network）は束縛の行から取る（応答の値を同一性の出どころにしない）。期限（単調な時計）を過ぎて戻った応答は、応答が無いのと同じ。
    const bound = evidence === undefined ? undefined : store.markedOrderOf(paymentId)?.bound;
    const exchange = evidence === undefined ? undefined : inbound.rail.profile;
    if (evidence !== undefined) {
      const verifyUnavailable = async (): Promise<{ readonly result: HandoverPurchaseResult; readonly stored: boolean }> => {
        await journalAppend(paymentId, "source_failed", { settleStarted: false, outcome: "not_sent", reason: "source_verify_unavailable", ...windowPatch });
        return done();
      };
      // 束縛の行が無い・口が無い・版が違う rail では、決済を始めない。
      if (bound === undefined || exchange === undefined || exchange.version !== 1) return verifyUnavailable();
      const answer = await withinStage(responseTiming.verifyMs, () => exchange.verify(offer, credential, { routeId: intent.routeId }));
      const reading = readVerifyReply(answer.kind === "on_time" ? answer.value : undefined, { network: bound.network, payer: bound.from });
      if (reading.kind === "unavailable") {
        note?.(`handover verify answered no usable result (paymentId=${paymentId}, ${answer.kind === "late" ? "late" : reading.diagnostic})`);
        return verifyUnavailable();
      }
      verified = reading.kind === "valid" ? { isValid: true } : { isValid: false };
    } else {
      try {
        verified = await inbound.rail.verify(offer, credential, { routeId: intent.routeId });
      } catch {
        await journalAppend(paymentId, "unknown", { outcome: "none", reason: "source_verify_unavailable", ...windowPatch });
        return done();
      }
    }
    // 手元の検査の後の正確な上限。adapter が返さなければ注文のときの上限。
    const preciseRaw = isRecord(verified) ? verified["mayStillSettleUntil"] : undefined;
    const precise = typeof preciseRaw === "number" && Number.isSafeInteger(preciseRaw) && preciseRaw > 0 ? preciseRaw : window;
    const precisePatch = precise === undefined ? {} : { mayStillSettleUntil: precise };
    if (!isRecord(verified) || verified["isValid"] !== true) {
      await journalAppend(paymentId, "source_failed", { ...preSettleMark, outcome: "rejected", reason: "verify_failed", ...precisePatch });
      return done();
    }
    await stop("purchase_after_verify", paymentId);
    // 資金が既に動いた credential は、settle へ進めない失敗を「未払い」と言わない（今の購入と同じ）。
    const fundsMoved = verified.fundsMoved ?? offer.extra["fundsMoveOnCredential"] === true;
    const stoppedBeforeSettle = async (reason: string): Promise<{ readonly result: HandoverPurchaseResult; readonly stored: boolean }> => {
      if (fundsMoved) {
        await journalAppend(paymentId, "unknown", { outcome: "none", reason: "source_paid_unsettled", ...precisePatch });
        return done();
      }
      // settle を始めていないことを行に残す（verify は送った）。
      await journalAppend(paymentId, "source_failed", { settleStarted: false, outcome: "not_sent", reason, ...precisePatch });
      return done();
    };

    // 期限（設計 §5.1 の 10）は予算の予約の前にも見る: verify の間に切れた試行に予算を使わない。
    const pastSettleDeadline = (): boolean => {
      const at = now();
      return at >= recorded.acceptBy || at >= offer.extra.expiresAt * 1000;
    };
    if (pastSettleDeadline()) return stoppedBeforeSettle("approval_expired");
    // 印のある journal の注文: 予算の予約の行を書く前に、決済の述語（続き）を見る（行は reducer も同じ述語で確かめる。先に見るのは、拒まれる行で予算を止めないため）。
    const beforeBudget = settlementStop("continuation");
    if (beforeBudget !== undefined) return stoppedBeforeSettle(beforeBudget);

    // 9. 予算の予約: 検査 → 行 `handover_budget_reserved` → 加算を同じ mutex の中で。資金の無い署名は verify で落ちるので、ここへ来ない。
    let reserved;
    try {
      reserved = await budget.promote(handoverReservationOf(profile, recorded.pricing), async (frozen) => {
        await store.append(paymentId, HANDOVER_BUDGET_RESERVED_EVENT, { reservation: frozen });
      });
    } catch (error) {
      // 印のある journal の store の行の門が上限で断った（1 バイトも書いていない。タスク P-T8）: 予算の昇格の数と、行から数えた store の数が
      // 食い違っている。予算は以後の予約を止めたまま（再起動で行から数え直すまで）。この注文は settle を呼ばずに断る。
      if (error instanceof MarkedBudgetRefusedError) {
        note?.(`handover budget reservation refused by the journal (paymentId=${paymentId}, why=${/^[a-z_]{1,64}$/.test(error.reason) ? error.reason : "unknown"})`);
        return stoppedBeforeSettle("budget_unavailable");
      }
      // 行が書けたか分からない（予算は以後の予約を止める）。settle へ進まない。
      throw new JournalWriteError();
    }
    if (!reserved.ok) {
      note?.(`handover budget refused a reservation (paymentId=${paymentId}, why=${/^[a-z_]{1,64}$/.test(reserved.reason) ? reserved.reason : "unknown"})`);
      return stoppedBeforeSettle(reserved.reason === "budget_unavailable" ? "budget_unavailable" : "budget_exhausted");
    }
    if (store.byPaymentId(paymentId)?.handover?.budgetReservation === undefined) throw new JournalWriteError();
    await stop("purchase_after_budget", paymentId);

    // 10. 期限（settle を呼ぶ直前）→ settle → `source_settled`。予約は戻さない（通算で回復しない）。
    if (pastSettleDeadline()) return stoppedBeforeSettle("approval_expired");
    // 印のある journal の注文: settle を呼ぶ直前に、決済の述語（続き）をもう一度見る（買い手の資金を、発行できない配備へ動かさない）。
    const beforeSettle = settlementStop("continuation");
    if (beforeSettle !== undefined) return stoppedBeforeSettle(beforeSettle);
    // 承認した上流の一覧（設計 §4 の「settle の直前」）: 外れれば settle を呼ばない（`not_sent`）。
    if (!upstreamAllowed(profile.profileId, recorded.url, recorded.upstreamOffer.payTo)) return stoppedBeforeSettle(UPSTREAM_NOT_APPROVED);
    if (evidence !== undefined) {
      // 印のある journal の注文: 応答の決まり（版 1）の口で settle し、P-T1 の表（`readSettleReply`）のとおりに読む。
      if (bound === undefined || exchange === undefined) return stoppedBeforeSettle("source_verify_unavailable");
      // settle を呼ぶ直前の時刻の検査（設計 §3 の「settle を呼ぶ」）: 新しい anchor の chain の時刻で `validAfter < 時刻`（等しいは不可）、
      // `validBefore − 時刻 ≥ settle の待ち + 余裕`。壁の時計の期限（`acceptBy`・offer の期限）は上で見た。時計の差。満たさなければ `not_sent`。
      if (timing !== undefined) {
        const refusal = await settleTimeRefusalOf(bound);
        if (refusal !== undefined) return stoppedBeforeSettle(refusal);
        // anchor を読む間に期限・述語が変わったかもしれない: もう一度（待ちを挟まずに settle へ）。
        if (pastSettleDeadline()) return stoppedBeforeSettle("approval_expired");
        const stillAllowed = settlementStop("continuation");
        if (stillAllowed !== undefined) return stoppedBeforeSettle(stillAllowed);
      }
      const answer = await withinStage(responseTiming.settleWaitMs, () => exchange.settle(offer, credential, { routeId: intent.routeId }));
      const reading = readSettleReply(answer.kind === "on_time" ? answer.value : undefined, { network: bound.network, payer: bound.from });
      if (reading.kind === "refused") {
        // 「この呼び出しは新しい送信を始めなかった」まで（前の呼び出し・ほかの誰かの実行は言わない）。発行の道には入らない。支払いが実は載っていれば、
        // 見届け（P-T5c）が束縛の行から見つける。理由は固定の語（facilitator の言葉を写さない）。
        await journalAppend(paymentId, "source_failed", { outcome: "rejected", reason: "source_rejected", ...precisePatch });
        return done();
      }
      if (reading.kind === "unknown") {
        note?.(`handover settle answered no usable result (paymentId=${paymentId}, ${answer.kind === "late" ? "late" : reading.diagnostic})`);
        await journalAppend(paymentId, "unknown", { outcome: "none", reason: "source_settle_unknown", ...precisePatch });
        return done();
      }
      /*
       * 成功の応答（設計 §2.3・§2.4、タスク P-T5b）は **証拠ではない**。成功の応答だけを `source_acknowledged` に書き、chain の証拠を確かめてから
       * `source_settled rv:3` を書く。応答の後に facilitator が落ちても、決済はもう一度試みない（この関数は settle を 1 回だけ呼ぶ）。発行は証拠だけが決める。
       */
      const ackTxRef = reading.transaction;
      try {
        await store.append(paymentId, SOURCE_ACKNOWLEDGED_EVENT, { ackTxRef, kind: "success" });
      } catch {
        // 成功の応答を記録できなかった。別の行を書こうとせず、先へ進まない（帰結は再起動の後、残った行で決まる）。
        note?.(`source_acknowledged could not be journaled (paymentId=${paymentId}); answering unresolved`);
        return done();
      }
      await stop("purchase_after_acknowledged", paymentId);
      if (!(await confirmAndRecordSettlement(paymentId, ackTxRef, precisePatch))) return done();
      await stop("purchase_after_settle", paymentId);
      return issue(paymentId, recorded, profile, inbound);
    }
    let settled: unknown;
    try {
      settled = await inbound.rail.settle(offer, credential, { routeId: intent.routeId });
    } catch {
      // 例外・タイムアウトは必ず `unknown`。自動の再 settle はしない。
      await journalAppend(paymentId, "unknown", { outcome: "none", reason: "source_settle_unknown", ...precisePatch });
      return done();
    }
    const outcome = isRecord(settled) ? settled["outcome"] : undefined;
    if (outcome === "rejected") {
      const raw = isRecord(settled) ? settled["reason"] : undefined;
      const reason = typeof raw === "string" && SAFE_SETTLE_REASONS.has(raw) ? raw : "source_rejected";
      await journalAppend(paymentId, "source_failed", { outcome: "rejected", reason, ...precisePatch });
      return done();
    }
    const txRef = isRecord(settled) ? settled["txRef"] : undefined;
    const eventId = isRecord(settled) ? settled["eventId"] : undefined;
    if (outcome === "settled" && typeof txRef === "string" && txRef !== "") {
      try {
        await store.append(paymentId, "source_settled", { txRef, ...(typeof eventId === "string" && eventId !== "" ? { eventId } : {}), ...refundSettlePatch(settled) });
      } catch {
        // 受信は成立したが記録できなかった。別の行を書こうとせず、発行へ進まない（帰結は再起動の後、残った行で決まる）。
        note?.(`source_settled could not be journaled (paymentId=${paymentId}); answering unresolved`);
        return done();
      }
      await stop("purchase_after_settle", paymentId);
      return issue(paymentId, recorded, profile, inbound);
    }
    // `unknown`・契約に無い outcome・証跡の無い `settled` は一律 `unknown`。
    await journalAppend(paymentId, "unknown", { outcome: "none", reason: "source_settle_unknown", ...precisePatch });
    return done();
  }

  /** 購入の lease の中（設計 §5.1 の 2 以降）。`found` は注文の鍵の中で引いた注文。 */
  async function purchaseAdmitted(input: HandoverPurchaseInput, orderDigest: string, found: Extract<Lookup, { kind: "promoted" | "unpaid" }>): Promise<HandoverPurchaseResult> {
    const promoted = found.kind === "promoted" ? found.intent : undefined;
    const unpaid = found.kind === "unpaid" ? found.quote : undefined;
    const paymentId = promoted !== undefined ? promoted.paymentId : (unpaid as LedgerQuote).paymentId;
    const recorded = promoted !== undefined ? promoted.handover : unpaidFieldsOf((unpaid as LedgerQuote).record).handover;
    const refuseWith = (reason: HandoverNotAcceptedReason, disclosures: readonly HandoverDisclosure[], presentedValidBefore?: number): HandoverPurchaseResult => ({
      kind: "payment_not_accepted",
      reason,
      paymentId,
      ...(presentedValidBefore === undefined ? {} : { presentedValidBefore }),
      disclosures,
    });
    if (recorded === undefined) {
      // 記録が読めない注文は実行しない。昇格済みで先へ進んだものは状態だけを返す。
      if (promoted !== undefined && promoted.status !== "created") return stateOfPromoted(promoted);
      // 記録の方式が分からない（注文の値は入口を縛らない: MPP の注文を x402 の入口から出し直せる）。開示は入口の今のプロファイルから選ぶが、
      // 方針が `manual` の配備でも手作業の返金は約束しない（x402 の入口は `no_refund` の集合。レビュー R-i M3）。
      const entryProfile = handoverProfileByEntryOf(handover, input.pay);
      const entryPay: HandoverPay = entryProfile?.pay ?? (input.pay === "zusdc" ? "zusdc" : "usdc");
      return refuseWith("order_unreadable", handoverDisclosuresOf(entryPay, entryProfile?.rail === "mpp" ? "mpp" : false));
    }
    const refuse = (reason: HandoverNotAcceptedReason, presentedValidBefore?: number): HandoverPurchaseResult => refuseWith(reason, disclosuresOf(recorded), presentedValidBefore);
    if (handoverEntryOf(recorded) !== input.pay || recorded.url !== input.url) return { kind: "order_mismatch" };
    const offerRaw: unknown = promoted !== undefined ? promoted.source.offer : (unpaid as LedgerQuote).record["source"];
    const offer = (promoted !== undefined ? offerRaw : isRecord(offerRaw) ? offerRaw["offer"] : undefined) as InboundOffer | undefined;
    if (!isRecord(offer) || !isRecord(offer.extra)) return refuse("order_unreadable");
    // 入口をまたがない（設計 §5.3）: この口が扱うのは印 `handover` の offer だけ。外への呼び出しの前。
    if (offer.extra["entry"] !== HANDOVER_ENTRY) return refuse("entry_mismatch");

    // 2. 同じ credential か（今の標準入口と同じ digest）。時刻の検査より先に決める。
    const presented = input.presented;
    let digest: string | undefined;
    try {
      digest = standardCredentialDigest(presented);
    } catch {
      digest = undefined;
    }
    const bound = promoted?.boundCredential;
    if (promoted !== undefined && bound !== undefined) {
      // 違う credential は外へ送らない。
      if (digest === undefined || bound.digest === undefined || bound.digest !== digest) return { kind: "credential_conflict", view: viewOf(promoted) };
      // §5.5: `created` 以外は今の状態を返す（verify・settle・発行を起こさない）。
      if (promoted.status !== "created") return stateOfPromoted(promoted);
    } else if (promoted !== undefined && promoted.status !== "created") {
      return stateOfPromoted(promoted);
    }
    if (digest === undefined) return refuse("credential_mismatch");
    // 印のある journal の配備: 束縛の行（正準の形。authorization の 8 つの欄 + digest + payer）を、verify・settle の前に作る。作れない credential は受けない。
    const boundRow = evidence === undefined ? undefined : markedBoundRowOf(digest, presented, { network: offer.network, asset: offer.asset });
    if (evidence !== undefined && boundRow === undefined) return refuse("credential_mismatch");
    const inbound = deps.inbound[recorded.profileId];
    if (inbound === undefined) return { kind: "handover_unavailable", reason: "inbound_unavailable" };
    const credential: PaymentCredential = {
      x402Version: 2,
      accepted: offer,
      payload: { challengeNonce: offer.extra.challengeNonce, authorization: { ...presented.authorization }, signature: presented.signature },
    };

    try {
      if (promoted !== undefined && bound !== undefined && boundRow !== undefined) {
        /*
         * 印のある journal の注文の続き（束縛の後・`source_pending` の前に止まった注文への、同じ credential の再送）。決済の試みは、束縛の行を
         * **書いた要求**のもの（試みの持ち主）。この要求は持ち主ではない（前の要求は終わったか、プロセスが落ちた）ので、verify・settle・発行を起こさず、
         * 今の状態を返す。決着・閉じる行のある注文も同じ（続きを進めない）。止まった注文を終わらせるのは見届け（P-T5c）。
         * 同じ credential かは、store の束縛の行と全ての欄を比べて決める（`bindMarkedCredential` の `continuation`）。1 つでも違えば衝突。
         */
        const again = await store.bindMarkedCredential(paymentId, boundRow);
        if (again !== "continuation") return { kind: "credential_conflict", view: viewOf(promoted) };
        return stateOfPromoted(promoted);
      }
      if (promoted !== undefined && bound !== undefined) {
        // §5.5 の再開（結び付けの後・`source_pending` の前に止まった）: この要求の lease をそのまま使い、保管の枠を取り直してから 6 へ。
        // 期限・設定・手元の検査が外れた、枠が取れない → `source_failed {not_sent}`。
        const window = promoted.source.settleWindow;
        const windowPatch = window === undefined ? {} : { mayStillSettleUntil: window };
        const failResume = async (reason: string, sourceRail: string | undefined): Promise<HandoverPurchaseResult> => {
          await journalAppend(paymentId, "source_failed", { ...(sourceRail === "subetha-exact" ? { settleStarted: false } : {}), outcome: "not_sent", reason, ...windowPatch });
          return stateNow(paymentId);
        };
        const profile = currentProfileOf(recorded);
        if (profile === undefined) return await failResume("quote_changed", handover.profiles.find((candidate) => candidate.profileId === recorded.profileId)?.sourceRail);
        if (!(recorded.acceptBy > 0) || now() >= recorded.acceptBy) return await failResume("approval_expired", profile.sourceRail);
        const preflight = preflightRefusal(inbound, offer, credential);
        if (preflight !== undefined) return await failResume(preflight, profile.sourceRail);
        if (!reserveVault(paymentId, profile)) return await failResume("vault_full", profile.sourceRail);
        let stored = false;
        try {
          const settledLeg = await settleLeg(paymentId, recorded, profile, inbound, credential);
          stored = settledLeg.stored;
          return settledLeg.result;
        } finally {
          if (!stored) releaseVault(paymentId);
        }
      }

      // 印のある journal の配備: 停止の中では、新しい決済の試みを始めない（何も書かない。束縛の行も、記録の reducer が同じ述語で拒む）。
      if (evidence !== undefined && store.markedHalted) return { kind: "handover_unavailable", reason: "halted" };
      // 回復の柵の中でも始めない（何も書かない。束縛の行は store の行の門が同じ決まりで拒む）。
      if (evidence !== undefined && store.recoveryPending) return { kind: "handover_unavailable", reason: "recovery_pending" };

      // 3. 手元の検査（最初の credential）。落ちれば結び付けない・外へ送らない・何も書かない。
      const checked = await localChecks(recorded, inbound, offer, credential, presented);
      if (!checked.ok) return refuse(checked.reason, checked.presentedValidBefore);
      const profile = checked.profile;
      if (budget.blocked !== undefined) return { kind: "handover_unavailable", reason: "budget_blocked" };

      // 4. 未決済の昇格の 1 日の上限（新しく昇格させるときだけ数える）と、保管の枠。足りなければ何も書かない。
      // 別々の注文の同時の購入が、どちらも `created` が store に入る前の数を読んで上限を越えないよう、昇格の途中の数を足して比べる
      //（検査と加算の間に await を置かない。Codex 実装レビュー 2 回目の should）。
      if (promoted === undefined && store.unsettledHandoverPromotions(now()) + promotionsNotYetStored() >= handover.limits.maxUnsettledPromotionsPerDay) {
        return { kind: "handover_capacity", reason: "unsettled_promotions" };
      }
      const inFlight = promoted === undefined;
      if (inFlight) promotionsInFlight.add(paymentId);
      let stored = false;
      let vaultReserved = false;
      // 以後の全ての出口（保管の枠の確保が投げる場合を含む）で、途中の集合から外す。
      try {
        if (!reserveVault(paymentId, profile)) return { kind: "handover_capacity", reason: "vault_full" };
        vaultReserved = true;
        // 5. 昇格と結び付け（どちらも fsync を待つ）。予算の予約はまだ書かない。
        if (unpaid !== undefined) {
          // 直前の再確認（設計 §4.1）: journal の索引にこの digest が無いこと。
          if (store.handoverByOrderDigest(orderDigest).kind !== "none" || store.byPaymentId(paymentId) !== undefined || store.byQuoteId(unpaid.quoteId) !== undefined) {
            return { kind: "handover_unavailable", reason: "ledger_conflict" };
          }
          if (evidence === undefined) {
            await journalAppend(paymentId, "created", unpaid.record);
          } else {
            try {
              await store.append(paymentId, "created", unpaid.record);
            } catch (error) {
              // 署名者の入れ替え（前の署名者で作った未払いの注文）: 1 バイトも書かずに断られた。journal の失敗とは別に扱い、注文の条件が
              // 今の配備のものでない、と答える（昇格させない・結び付けない・外へ送らない）。
              if (error instanceof OutboundSignerChangedError) return refuse("quote_changed", checked.validBefore);
              throw new JournalWriteError();
            }
          }
          const created = store.byPaymentId(paymentId);
          if (created === undefined || created.handover === undefined || created.handover.orderDigest !== orderDigest || created.status !== "created") throw new JournalWriteError();
          ledger.markPromoted(unpaid.quoteId);
          await stop("purchase_after_created", paymentId);
        }
        // 昇格の `created` だけがあって結び付きの無い注文（§5.5）は、`created` を書き直さず結び付けだけを書く。
        if (boundRow === undefined) {
          await journalAppend(paymentId, "source_credential_bound", { digest, payer: presented.authorization.from, validBefore: checked.validBefore });
        } else {
          // 印のある journal の注文: authorization の持ち主を、store の同じ列の中で原子的に決める（設計 §2.5）。verify・settle の前。
          const owner = await store.bindMarkedCredential(paymentId, boundRow);
          if (owner === "credential_conflict") {
            // 持ち主が別の注文（同じ authorization を別の注文に出した）。何も書いていない・外へ送らない。
            const current = store.byPaymentId(paymentId);
            return current === undefined ? { kind: "handover_unavailable", reason: "journal_unavailable" } : { kind: "credential_conflict", view: viewOf(current) };
          }
          if (owner === "unavailable") {
            if (store.markedHalted) return { kind: "handover_unavailable", reason: "halted" };
            throw new JournalWriteError();
          }
          // 束縛の行を書いたこの要求だけが、決済の試みの持ち主。それ以外（続き）は進めない。
          if (owner !== "bound") return stateNow(paymentId);
        }
        if (store.byPaymentId(paymentId)?.boundCredential?.digest !== digest) throw new JournalWriteError();
        await stop("purchase_after_bound", paymentId);
        const settledLeg = await settleLeg(paymentId, recorded, profile, inbound, credential);
        stored = settledLeg.stored;
        return settledLeg.result;
      } finally {
        if (inFlight) promotionsInFlight.delete(paymentId);
        // 発行に至らない全ての出口で保管の枠を返す（枠を取れていたときだけ）。
        if (vaultReserved && !stored) releaseVault(paymentId);
      }
    } catch (error) {
      if (!(error instanceof JournalWriteError)) throw error;
      // journal に書けない: 実行を閉じる（先の段へ進まない）。帰結は再起動の後、残った行だけで決まる（設計 §8）。
      note?.(`handover journal write failed (paymentId=${paymentId}); the purchase stops here`);
      const current = store.byPaymentId(paymentId);
      if (current !== undefined && (current.status !== "created" || current.boundCredential !== undefined)) return stateOfPromoted(current);
      return { kind: "handover_unavailable", reason: "journal_unavailable" };
    }
  }

  async function purchase(input: HandoverPurchaseInput): Promise<HandoverPurchaseResult> {
    if (closed) return { kind: "handover_unavailable", reason: "closed" };
    if (evidenceMissing) return { kind: "handover_unavailable", reason: "inbound_unavailable" };
    const orderDigest = handoverOrderDigestOf(input.principalId, input.order);
    if (orderDigest === undefined) return { kind: "invalid_order" };
    // 実行中の購入の計数（`docs/refund-design.md` §6.2 の 7）: `created` のまま上流を読みに行く間も数える。
    const purchaseDone = store.beginPurchase();
    // 注文の鍵（注文の作成と同じ鍵）の中で、記録を読み直して判断する（鍵の前の写しで判断しない）。
    const running = withOrder(orderDigest, async (): Promise<HandoverPurchaseResult> => {
      if (closed) return { kind: "handover_unavailable", reason: "closed" };
      // 受付は再起動の照合が済むまで開かない（設計 §8）。
      if (!vault.snapshot().reconciled) return { kind: "handover_unavailable", reason: "not_reconciled" };
      let found = lookup(input.principalId, orderDigest);
      if (found.kind === "promoted") {
        // 発行済みで期限を過ぎていれば、状態を返す前に保管を消す（§6.2）。
        await settleIssued(found.intent);
        found = lookup(input.principalId, orderDigest);
      }
      if (found.kind === "none") return { kind: "not_found" };
      if (found.kind === "ambiguous") return stateOfExisting(found, input.pay, input.url);
      // 1. 購入の lease。取れなければ何も書かない。要求の終わりに必ず返す（成功でも失敗でも。保管の枠とは別）。
      const sourceTag = typeof input.sourceTag === "string" && SOURCE_TAG_PATTERN.test(input.sourceTag) ? input.sourceTag : undefined;
      const admitted = gate.admitPurchase(sourceTag ?? input.principalId);
      if (!admitted.ok) return { kind: "rate_limited", reason: admitted.reason, retryAfterMs: retryAfterOf(admitted.reason, now()) };
      return withLease(admitted.lease, () => purchaseAdmitted(input, orderDigest, found));
    });
    // 返すのは `withOrder` の Promise そのもの（今までと同じ。計数を戻す枝は別に付ける）。
    void running.then(purchaseDone, purchaseDone);
    return running;
  }

  function describe(): HandoverDescription {
    return {
      profiles: handover.profiles.map((profile) => ({
        pay: profile.pay,
        profileId: profile.profileId,
        resourceUrl: handoverResourceUrlOf(deps.canonicalBaseUrl, profile.entry),
        sourceRail: profile.sourceRail,
        source: { network: profile.source.network, asset: profile.source.asset, decimals: profile.source.decimals },
        destination: { scheme: profile.destination.scheme, network: profile.destination.network, asset: profile.destination.asset, decimals: profile.destination.decimals },
        maxUpstreamAmount: profile.maxUpstreamAmount,
        fee: { flat: profile.fee.flat, bps: profile.fee.bps, min: profile.fee.min },
        // 上流が MPP の入口だけ: 入口の名前・方式・ガス代の上限（x402 の項目は 1 欄も変えない）。
        ...(profile.rail === "mpp" ? { entry: profile.entry, upstreamRail: "mpp" as const, maxFee: profile.destination.maxFee } : {}),
        disclosures: disclosuresFor(profile.pay, profile.rail === "mpp" ? "mpp" : undefined),
      })),
      acceptSeconds: handover.acceptSeconds,
      issueGraceMs: handover.issueGraceMs,
      minCredentialLifetimeMs: handover.minCredentialLifetimeMs,
    };
  }

  function ownsPayment(paymentId: string, principalId: string, order: unknown): boolean {
    const recorded = store.byPaymentId(paymentId);
    const digest = handoverOrderDigestOf(principalId, order);
    if (recorded === undefined || recorded.handover === undefined || recorded.principalId !== principalId || digest === undefined) return false;
    const a = Buffer.from(digest, "utf8");
    const b = Buffer.from(recorded.handover.orderDigest, "utf8");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  return {
    describe,
    open,
    retrieve,
    ownsPayment,
    purchase,
    recheckInclusion,
    recoverObservations,
    witnessPass,
    startWitness,
    stopWitness,
    resolveWithTransaction,
    ...(evidence === undefined ? {} : { planRefund, markRefundSigned }),
    // 再起動の照合（設計 §8）。済んだ印は保管の数え直し（`vault.recount`）で、`createOrder`・`purchase` はそれを見て受付を開く。
    reconcile,
    async close(): Promise<void> {
      // 見届けの繰り返しを先に止める（走っている巡回は、各段の `closed` の確かめで早く終わる）。
      witnessStarted = false;
      witnessCancel?.();
      witnessCancel = undefined;
      closed = true;
      await witnessRunning;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      // 進行中の要求・期限の削除・掃き出しが終わるのを待つ（新しい要求は `closed` で断る）。
      await sweeping;
      await Promise.all([...locks.values()]);
    },
  };
}
