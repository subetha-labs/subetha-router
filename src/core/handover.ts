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

import { handoverAuthoritativeTermsOf, handoverProfileByEntryOf, handoverProfileOf, type BudgetLimits, type DynamicProfile, type HandoverProfile } from "../config.js";
import { parseUpstreamUrl } from "../net/upstream-url.js";
import { COMPLETE_TRANSIENT_REASONS, COMPLETE_UNREPORTED_REASONS, InboundOfferError, OFFER_REFUSAL_DETAILS, type InboundOffer, type InboundVerifyResult, type OfferRefusalDetail, type PaymentCredential } from "../ports/inbound.js";
import type { DestinationOffer } from "../ports/outbound.js";
import type { IssuedCredential, PrivateDiscovery } from "../ports/private-outbound.js";
import { HANDOVER_BUDGET_RESERVED_EVENT, type Budget, type DynamicReservation } from "./budget.js";
import type { HandoverTempoRail, IssuedTempoCredential, PreparedTempoTransfer } from "../ports/handover-outbound.js";
import { capOf, priceOf } from "./dynamic.js";
import type { GateLease, GateRejection } from "./dynamic-gate.js";
import type {
  HandoverCore,
  HandoverCoreDeps,
  HandoverDescription,
  HandoverDisclosure,
  HandoverInbound,
  HandoverIssuedResult,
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
  MarkedSigningBoundary,
} from "./handover-types.js";
import { HANDOVER_MAX_HEADER_VALUE_BYTES } from "./handover-vault.js";
import { fingerprintOf, handoverEntryOf, handoverProjectionOf, stableJson, toPublicStatus, type Intent, type IntentHandover } from "./intent.js";
import { standardCredentialDigest } from "./orchestrator.js";
import { LedgerDuplicateError, LedgerLifetimeError, LedgerRecordTooLargeError, MAX_QUOTE_LIFETIME_MS, type LedgerQuote } from "./quote-ledger.js";
import { handoverBindingOf, handoverCreatedPatch, handoverFieldsOf, type IntentStore } from "./store.js";
import { issuedCredentialProblemOf } from "../shared/eip3009.js";
import { refundSettlePatch } from "./inbound-key.js";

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

/** 購入の非秘密の写し（設計 §7 の「射影」）。 */
export function handoverViewOf(intent: Intent, nowMs: number): HandoverPaymentView {
  const projection = handoverProjectionOf(intent, nowMs);
  const txRef = intent.source.txRef;
  const settled = typeof txRef === "string" && txRef !== "";
  const bound = intent.boundCredential;
  const sourceLeg: HandoverPaymentView["legs"]["source"] = settled
    ? "settled"
    : intent.status === "source_failed" || (intent.status === "created" && bound === undefined)
      ? "not_settled"
      : "unresolved";
  const issuance: HandoverPaymentView["legs"]["issuance"] = projection === undefined ? "none" : projection.artifact !== "none" ? "issued" : projection.issuanceReserved ? "reserved" : "none";
  const until = intent.source.mayStillSettleUntil ?? bound?.validBefore ?? intent.source.settleWindow;
  return {
    paymentId: intent.paymentId,
    status: toPublicStatus(intent.status),
    ...(intent.terminalReason === undefined ? {} : { terminalReason: intent.terminalReason }),
    ...(projection === undefined ? {} : { handover: projection }),
    legs: { source: sourceLeg, issuance },
    ...(settled ? { source: { network: intent.source.network, txRef, ...(typeof bound?.payer === "string" ? { payer: bound.payer } : {}) } } : {}),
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
export function markedSigningBoundaryOf(store: IntentStore, paymentId: string): MarkedSigningBoundary {
  return Object.freeze({
    identity: () => store.markedIssuanceIdentityFor(paymentId),
    recordAuthorization: (sent, statement) => store.recordHandoverAuthorization(paymentId, sent, statement),
    // 列は必ず 1 つ以上の検査を持つ（store が作る）。署名の口は、渡された列が空・形の違うものなら署名しない。
    lastGuard: store.signingGuardFor(paymentId),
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

export function createHandoverCore(deps: HandoverCoreDeps): HandoverCore {
  const { handover, store, budget, ledger, vault, gate, outbound, now, note } = deps;
  const randomBytes = deps.randomBytes ?? ((size: number): Uint8Array => cryptoRandomBytes(size));
  const denyHosts = deps.denyHosts ?? [];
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
      view: handoverViewOf(intent, now()),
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
  function stateOfPromoted(intent: Intent): HandoverStateResult {
    const nowMs = now();
    const view = handoverViewOf(intent, nowMs);
    const disclosures = disclosuresOf(intent.handover);
    switch (intent.status) {
      case "credential_issued":
        if (view.handover === undefined || view.handover.artifact !== "stored") return { kind: "handover_credential_expired", view };
        // 取り直し（設計 §6.3・§7）: 保管を読み、sha256 が記録と一致したときだけ値を返す。無い・壊れている → 固定の応答（再署名しない）。
        {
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
    const recorded = handoverFieldsOf(found.quote.record).handover;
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
  async function createOrder(input: HandoverOpenInput, orderDigest: string): Promise<HandoverOpenResult> {
    const refuse = (refusal: HandoverOrderRefusal): HandoverOrderRefusal => refusal;
    // 受付は再起動の照合（`reconcile`）が済むまで開かない（設計 §8）。保管の数え直しが済んだ印で見る。
    if (!vault.snapshot().reconciled) return refuse({ kind: "handover_unavailable", reason: "not_reconciled" });
    // 入口の名前（URL の `{entry}`。一意）でプロファイルを引く。x402 の入口は今と同じ決まり（`entry` が `pay` と同じもの）。
    const byEntry = handoverProfileByEntryOf(handover, input.pay);
    const profile = byEntry?.rail === "mpp" ? byEntry : handoverProfileOf(handover, input.pay);
    if (profile === undefined) return refuse({ kind: "unknown_pay" });
    // 上流が MPP の注文は、その方式の送信 rail と `handover.tempo` があるときだけ（構成の検査で確かめてある。ここでも閉じる）。
    const mppRail = profile.rail === "mpp" ? deps.outboundMpp : undefined;
    const tempoLimits = profile.rail === "mpp" ? handover.tempo : undefined;
    if (profile.rail === "mpp" && (mppRail === undefined || tempoLimits === undefined)) return refuse({ kind: "handover_unavailable", reason: "outbound_unavailable" });
    const parsed = parseUpstreamUrl(input.url, { denyHosts });
    if (!parsed.ok) return refuse({ kind: "invalid_upstream_url", reason: parsed.reason });
    // 期限の整合: 未払いの注文は `issueBy` まで控えに置く。控えが持てる寿命を超える設定では注文を作らない。
    const lifetimeMs = handover.acceptSeconds * 1000 + handover.issueGraceMs;
    if (!(Number.isSafeInteger(lifetimeMs) && lifetimeMs > 0 && lifetimeMs <= MAX_QUOTE_LIFETIME_MS)) {
      return refuse({ kind: "handover_unavailable", reason: "deadline_exceeds_retention" });
    }
    if (ledger.unusable) return refuse({ kind: "handover_unavailable", reason: "ledger_unusable" });
    if (budget.blocked !== undefined) return refuse({ kind: "handover_unavailable", reason: "budget_blocked" });
    const inbound = deps.inbound[profile.profileId];
    if (inbound === undefined) return refuse({ kind: "handover_unavailable", reason: "inbound_unavailable" });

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
        try {
          const found = await (mppRail === undefined ? outbound.discover(profile.profileId, { url: parsed.url, method: "GET" }) : mppRail.discover(profile.profileId, { url: parsed.url, method: "GET" }));
          const discovered = found.offers;
          return Array.isArray(discovered) ? { offers: discovered, challenge: found.challenge } : undefined;
        } catch {
          return undefined;
        }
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
      const overLimit = handoverBudgetCheck(handover.budget, budget, handoverReservationOf(profile, pricing));
      if (overLimit !== undefined) return refuse({ kind: "over_limit", reason: overLimit });

      // 作成の乱数と期限（設計 §4 の 6・§4.2）。どれも絶対時刻で、ここで決めた値を控えと（昇格のとき）journal に写す。
      const gen = Buffer.from(randomBytes(16)).toString("hex");
      if (!/^[0-9a-f]{32}$/.test(gen)) return refuse({ kind: "handover_unavailable", reason: "record_invalid" });
      const binding = handoverBindingOf(profile.profileId, parsed.url, orderDigest, gen);
      const requestId = handoverRequestIdOf(orderDigest, gen);
      const issuedAtMs = now();
      const acceptBy = issuedAtMs + handover.acceptSeconds * 1000;
      const issueBy = acceptBy + handover.issueGraceMs;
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
      const record = handoverCreatedPatch({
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
          termsFingerprint: fingerprintOf(handoverAuthoritativeTermsOf(profile, handover)),
        },
      });
      // 書く前に、store の専用の復元が読める形であることを確かめる（読めない行を控えに置かない）。
      if (handoverFieldsOf(JSON.parse(JSON.stringify(record)) as Record<string, unknown>).handover === undefined) {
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
      const stored = written === undefined ? undefined : handoverFieldsOf(written.record).handover;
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
    const orderDigest = handoverOrderDigestOf(input.principalId, input.order);
    if (orderDigest === undefined) return { kind: "invalid_order" };
    return withOrder(orderDigest, async () => {
      if (closed) return { kind: "handover_unavailable", reason: "closed" };
      let found = lookup(input.principalId, orderDigest);
      if (found.kind === "promoted") {
        const unavailable = await settleIssued(found.intent);
        if (unavailable !== undefined) return unavailable;
        found = lookup(input.principalId, orderDigest);
      }
      if (found.kind !== "none") return stateOfExisting(found, input.pay, input.url);
      return createOrder(input, orderDigest);
    });
  }

  async function retrieve(input: HandoverOrderInput): Promise<HandoverRetrieveResult> {
    if (closed) return { kind: "handover_unavailable", reason: "closed" };
    const orderDigest = handoverOrderDigestOf(input.principalId, input.order);
    if (orderDigest === undefined) return { kind: "invalid_order" };
    return withOrder(orderDigest, async () => {
      if (closed) return { kind: "handover_unavailable", reason: "closed" };
      let found = lookup(input.principalId, orderDigest);
      if (found.kind === "promoted") {
        const unavailable = await settleIssued(found.intent);
        if (unavailable !== undefined) return unavailable;
        found = lookup(input.principalId, orderDigest);
      }
      return found.kind === "none" ? { kind: "not_found" } : stateOfExisting(found, input.pay, input.url);
    });
  }

  /* ──────────────────────────────────────────────────────────────────────────────
   * 購入（設計 §5.1・§5.3・§5.5。T-6b: 最初の credential から `source_settled` まで）
   * ────────────────────────────────────────────────────────────────────────────── */

  /** journal への追記。書けなければ `JournalWriteError`（実行を閉じ、先の段へ進まない。設計 §8）。 */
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
    return recorded.termsFingerprint === fingerprintOf(handoverAuthoritativeTermsOf(profile, handover)) ? profile : undefined;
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
    const parsed = parseUpstreamUrl(recorded.url, { denyHosts });
    if (!parsed.ok) return undelivered("offer_unavailable");
    const host = gate.admitHost(parsed.host);
    if (!host.ok) {
      note?.(`handover upstream re-read before issuance was not admitted by the destination gate (paymentId=${paymentId})`);
      return undelivered("offer_unavailable");
    }
    const target = { url: parsed.url, method: "GET" } as const;
    const discovered = await withLease(host.lease, async (): Promise<PrivateDiscovery | undefined> => {
      try {
        const found = await (mppRail === undefined ? outbound.discover(profile.profileId, target) : mppRail.discover(profile.profileId, target));
        return isRecord(found) && Array.isArray(found.offers) ? found : undefined;
      } catch {
        return undefined;
      }
    });
    if (discovered === undefined) return undelivered("offer_unavailable");
    const approved = stableJson(recorded.upstreamOffer);
    if (!discovered.offers.some((candidate) => stableJson(candidate) === approved)) return undelivered("offer_changed");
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
    const boundary = store.marked ? markedSigningBoundaryOf(store, paymentId) : undefined;
    const inboundIdentity = boundary === undefined ? `${profile.sourceRail}|${source.network}|${txRef}|${eventId}` : boundary.identity();
    if (inboundIdentity === undefined) return undelivered("handover_inbound_identity_missing");

    // 4. 発行の予約（注文ごと + 受信支払いごと。行を fsync してから署名へ）。ここから先の失敗は全て `unknown`。
    const reserved = await store.reserveHandoverIssuance(paymentId, recorded.orderDigest, inboundIdentity);
    // 返金の保留（`docs/refund-design.md` §6.3）: 予約していない = 署名は作られていない。未発行の終端にする（`unknown` ではない）。
    if (reserved === "held") return undelivered("refund_hold");
    if (reserved === "collision") return unknown("handover_issuance_duplicate", "none");
    if (reserved !== "reserved") return unknown("handover_issuance_unknown");
    await stop("issue_after_reservation", paymentId);

    // 5. 署名の直前にもう一度、期限と指紋（1〜4 の待ちの後）。外れたら署名しない（予約は消費済み）。
    if (now() >= recorded.issueBy || currentProfileOf(recorded) === undefined) return unknown("handover_issue_deadline");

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
    try {
      written = await store.recordHandoverIssued(paymentId, { headerName: issued.name, headerSha256: put.headerSha256, expiresAtMs: issued.expiresAtMs, storedBytes: put.storedBytes, ...(signingDigest === undefined ? {} : { signingDigest }) });
    } catch {
      written = "uncertain";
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
    return { result: issuedResultOf(issuedIntent, issued.name, issued.value, issued.expiresAtMs), stored: true };
  }

  /** 行に書けなかった `unknown` の応答（耐久ではない。発行の予約は消費済みとして示す）。 */
  function unrecordedUnknown(paymentId: string, reason: string, issuance: "none" | "reserved"): HandoverPurchaseResult {
    const intent = store.byPaymentId(paymentId);
    if (intent === undefined) return { kind: "handover_unavailable", reason: "journal_unavailable" };
    const view = handoverViewOf(intent, now());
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

  /**
   * 設計 §5.1 の 6〜10（読み直し 1 回目 → `source_pending` → verify → 予算の予約 → 期限 → settle → `source_settled`）と、発行の呼び出し。
   * **結び付けの行が journal にある注文だけ**に呼ぶ。7 の前で戻るときは必ず `source_failed {not_sent}` を書く（§5.1 の 11）。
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
    const parsed = parseUpstreamUrl(recorded.url, { denyHosts });
    if (!parsed.ok) return notSent("offer_unavailable");
    const host = gate.admitHost(parsed.host);
    if (!host.ok) {
      note?.(`handover upstream re-read was not admitted by the destination gate (paymentId=${paymentId})`);
      return notSent("offer_unavailable");
    }
    const mppRail = profile.rail === "mpp" ? deps.outboundMpp : undefined;
    if (profile.rail === "mpp" && (mppRail === undefined || handover.tempo === undefined)) return notSent("offer_unavailable");
    const read = await withLease(host.lease, async (): Promise<{ readonly offers: readonly DestinationOffer[]; readonly challenge: unknown } | undefined> => {
      try {
        const found = await (mppRail === undefined ? outbound.discover(profile.profileId, { url: parsed.url, method: "GET" }) : mppRail.discover(profile.profileId, { url: parsed.url, method: "GET" }));
        const discovered = found.offers;
        return Array.isArray(discovered) ? { offers: discovered, challenge: found.challenge } : undefined;
      } catch {
        return undefined;
      }
    });
    if (read === undefined) return notSent("offer_unavailable");
    const approved = stableJson(recorded.upstreamOffer);
    if (!read.offers.some((candidate) => stableJson(candidate) === approved)) return notSent("offer_changed");
    // 上流が MPP: 今の challenge の credential の長さの見積もりが上限を超えるなら、settle を始めない（`docs/handover-mpp-upstream-design.md` §4.2）。
    if (mppRail !== undefined && handover.tempo !== undefined && !mppCredentialFits(mppRail, profile.profileId, recorded.upstreamOffer, read.challenge, handover.tempo.maxCredentialBytes)) {
      return notSent("offer_unavailable");
    }
    await stop("purchase_after_reread", paymentId);

    // 7. `source_pending`（**verify の前**。ここから先で止まれば、再起動の後は受信レグ `unknown`: verify を送ったかもしれない）。
    await journalAppend(paymentId, "source_pending", {});
    await stop("purchase_after_source_pending", paymentId);

    // 8. verify（ここで初めて credential が Router の外へ出る）。
    let verified: InboundVerifyResult;
    try {
      verified = await inbound.rail.verify(offer, credential, { routeId: intent.routeId });
    } catch {
      await journalAppend(paymentId, "unknown", { outcome: "none", reason: "source_verify_unavailable", ...windowPatch });
      return done();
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

    // 9. 予算の予約: 検査 → 行 `handover_budget_reserved` → 加算を同じ mutex の中で。資金の無い署名は verify で落ちるので、ここへ来ない。
    let reserved;
    try {
      reserved = await budget.promote(handoverReservationOf(profile, recorded.pricing), async (frozen) => {
        await store.append(paymentId, HANDOVER_BUDGET_RESERVED_EVENT, { reservation: frozen });
      });
    } catch {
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
    const recorded = promoted !== undefined ? promoted.handover : handoverFieldsOf((unpaid as LedgerQuote).record).handover;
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
      if (digest === undefined || bound.digest === undefined || bound.digest !== digest) return { kind: "credential_conflict", view: handoverViewOf(promoted, now()) };
      // §5.5: `created` 以外は今の状態を返す（verify・settle・発行を起こさない）。
      if (promoted.status !== "created") return stateOfPromoted(promoted);
    } else if (promoted !== undefined && promoted.status !== "created") {
      return stateOfPromoted(promoted);
    }
    if (digest === undefined) return refuse("credential_mismatch");
    const inbound = deps.inbound[recorded.profileId];
    if (inbound === undefined) return { kind: "handover_unavailable", reason: "inbound_unavailable" };
    const credential: PaymentCredential = {
      x402Version: 2,
      accepted: offer,
      payload: { challengeNonce: offer.extra.challengeNonce, authorization: { ...presented.authorization }, signature: presented.signature },
    };

    try {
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
          await journalAppend(paymentId, "created", unpaid.record);
          const created = store.byPaymentId(paymentId);
          if (created === undefined || created.handover === undefined || created.handover.orderDigest !== orderDigest || created.status !== "created") throw new JournalWriteError();
          ledger.markPromoted(unpaid.quoteId);
          await stop("purchase_after_created", paymentId);
        }
        // 昇格の `created` だけがあって結び付きの無い注文（§5.5）は、`created` を書き直さず結び付けだけを書く。
        await journalAppend(paymentId, "source_credential_bound", { digest, payer: presented.authorization.from, validBefore: checked.validBefore });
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
    // 再起動の照合（設計 §8）。済んだ印は保管の数え直し（`vault.recount`）で、`createOrder`・`purchase` はそれを見て受付を開く。
    reconcile,
    async close(): Promise<void> {
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      // 進行中の要求・期限の削除・掃き出しが終わるのを待つ（新しい要求は `closed` で断る）。
      await sweeping;
      await Promise.all([...locks.values()]);
    },
  };
}
