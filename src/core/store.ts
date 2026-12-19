/**
 * journal から intent 表を再構築し、追記を write-ahead で通す（設計 §5 / §7）。
 * 所有 principal と `(principal, requestId)` → `quoteId` の不変性もここで保持する。
 */

import { pricingMatches, type ExactPriceRecord } from "../shared/exact-pricing.js";
import type { InboundOffer } from "../ports/inbound.js";
import { networkFamilyOf } from "../config.js";
import { KNOWN_NETWORKS, knownNetworkOf } from "../shared/networks.js";
import type { MessageReservation, SentAuthorization, SigningLastGuard, SigningStatement } from "../ports/outbound.js";
import type { DestinationOffer } from "../ports/outbound.js";
import { HANDOVER_TEMPO_MAX_CHALLENGE_ID_BYTES, type HandoverTempoAuthorizationRecord } from "../ports/handover-outbound.js";
import { createHash, randomUUID } from "node:crypto";
import { approvedHandoverLimitsOf, approvedOrderAmountsRefusalOf, type ApprovedHandoverLimits } from "../config.js";
import { HANDOVER_BUDGET_RESERVED_EVENT, MarkedBudgetRefusedError, bucketKey, budgetUsageOf, reservationCheckOf, reservationHistoryRefusalOf } from "./budget.js";
import {
  fingerprintOf,
  isInterrupted,
  isTerminal,
  pricingFingerprintOf,
  stableJson,
  type DestinationOutcome,
  type Intent,
  type IntentDynamic,
  type IntentHandover,
  type IntentPrivate,
  type IntentUpstream,
  type InternalStatus,
  type ProxyReservation,
} from "./intent.js";
import { isMainnetJournal, MainnetJournalRefusedError, openMainnetJournal, type Journal, type JournalRecord, type MainnetJournal, type OpenMainnetJournalOptions } from "./journal.js";
import {
  decimalSecondsToSafeNumber,
  DEPLOYMENT_HALTED_EVENT,
  DEPLOYMENT_ROW_ID,
  emptyMarkedLedger,
  type BoundAuthorization,
  type HaltMarkerCause,
  isMarkedObservationRow,
  markedUnrecordedHaltOf,
  HANDOVER_CLOSED_EVENT,
  issuanceBlockersOf,
  markedAuthKeyOf,
  markedHoldIdentitiesOf,
  markedIssuanceIdentityOf,
  markedIssuanceQueueOf,
  outboundSignerOfCreated,
  markedOrderFactsOf,
  snapshotMarkedLedger,
  markedWitnessQueueOf,
  reduceMarkedRow,
  settlementBlockersOf,
  sourceDisclosureOf,
  EVIDENCE_RECORD_VERSION,
  SOURCE_ACKNOWLEDGED_EVENT,
  SOURCE_CREDENTIAL_BOUND_EVENT,
  SOURCE_RECONCILED_EVENT,
  type SourceDisclosure,
  type EvidenceOrderFacts,
  type IssuanceBlocker,
  type MarkedCreatedFacts,
  type MarkedIssuanceWork,
  type MarkedLedger,
  type MarkedOrder,
  type MarkedRow,
  type MarkedRowContext,
  type MarkedSigningRecord,
  type MarkedUpstreamFacts,
  type MarkedViolation,
  type MarkedWitnessQueue,
  type SettlementBlocker,
  type SettlementStage,
} from "./mainnet-records.js";
import { claimPaymentIdOf, inboundKeyOf, isRefundRecordVersion, settledInboundKeyOf, settledPayerOf } from "./inbound-key.js";
import { type RefundChainStep, refundChainOutboundCleared, takeRefundChainEvidence } from "./mainnet-evidence.js";
import {
  applyRefundRow,
  classifyRefundCandidate,
  decideRefund,
  isRefundId,
  refundTargetOf,
  type MarkedSiblingState,
  type RefundObserved,
  type RefundPlan,
  type RefundClass,
  type RefundClassNote,
  type RefundState,
  REFUND_CANCELLED_EVENT,
  REFUND_EVENTS,
  REFUND_PLANNED_EVENT,
  REFUND_SENT_EVENT,
  REFUND_SIGNED_EVENT,
  type RefundPlanRequest,
  type RefundRecipient,
  type RefundRecord,
  type RefundRefusal,
  type RefundSibling,
  isRefundScopeSibling,
  sameRecipient,
  sameAddress,
  refundDestinationSupported,
  refundSigningDestinationSupported,
  MARKED_REFUND_COMPONENT_MAX_ORDERS,
} from "./refund-eligibility.js";
import {
  authorizationFactOf,
  EMPTY_FACTS,
  INBOUND_CLAIM_DAY_MS,
  INBOUND_CLAIM_EVENT,
  INBOUND_CLAIM_MINUTE_MS,
  INBOUND_CLAIM_PER_DAY,
  INBOUND_CLAIM_PER_MINUTE,
  inboundClaimOf,
  type AuthorizationFact,
  type InboundClaimInput,
  type PurchaseFacts,
  type RecordedInboundClaim,
} from "./refund.js";
import { parseIntent } from "../private/intent.js";

type Patch = Readonly<Record<string, unknown>>;

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" ? value : fallback;
}

function asObject(value: unknown): Patch {
  return typeof value === "object" && value !== null ? (value as Patch) : {};
}

function requestKey(principalId: string, requestId: string): string {
  return `${principalId}\u0000${requestId}`;
}

/** `created` 行から intent を起こす。 */
/**
 * `routeFingerprint` を**生の値から**判定する（設計 §11.3）。
 *
 * `asString` は非文字列に fallback を返す（throw も coerce もしない）ので、
 * **先に生のプロパティの有無と型を見る**。そうしないと
 * 「壊れた値」が「legacy（欄なし）」に化けて**照合を素通りする**。
 */
function routeFingerprintOf(patch: Patch): {
  readonly routeFingerprint?: string;
  readonly routeFingerprintInvalid?: boolean;
} {
  const raw = patch["routeFingerprint"];
  if (raw === undefined) {
    return {}; // legacy: この機能より前に発行された quote
  }
  if (typeof raw === "string" && raw.startsWith("sha256:")) {
    return { routeFingerprint: raw };
  }
  return { routeFingerprintInvalid: true };
}

const AMOUNT = /^(0|[1-9][0-9]{0,29})$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 動的購入の欄を**生の値から**復元する（`routeFingerprintOf` と同じ考え方）。
 *
 * - 両方とも無い → 静的 route の intent（何も足さない）
 * - 両方あって形が正しい → 復元する
 * - **片方だけ・形が違う → `dynamicInvalid`**。静的として扱うと上流 URL の無い動的購入が静的の経路に流れ、
 *   動的として扱うと検査していない値を実行してしまう。どちらにも倒さず、実行しない印を付ける
 */
export function dynamicFieldsOf(
  patch: Patch,
  /** journal の `created` 行（昇格済み）は必ず予約を持つ。控えの quote は持たない。 */
  options: { readonly requireReservation?: boolean } = {},
): {
  readonly upstream?: IntentUpstream;
  readonly dynamic?: IntentDynamic;
  readonly dynamicInvalid?: boolean;
  readonly dynamicCapInvalid?: boolean;
} {
  const rawUpstream = patch["upstream"];
  const rawDynamic = patch["dynamic"];
  if (rawUpstream === undefined && rawDynamic === undefined) {
    return {};
  }
  if (!isPlainRecord(rawUpstream) || !isPlainRecord(rawDynamic)) {
    return { dynamicInvalid: true };
  }
  const pricing = rawDynamic["pricing"];
  const profile = rawDynamic["profile"];
  const ownerKeyHash = rawDynamic["ownerKeyHash"];
  const profileId = rawDynamic["profileId"];
  if (
    typeof rawUpstream["url"] !== "string" ||
    rawUpstream["url"] === "" ||
    !validUpstreamRequest(rawUpstream) ||
    !upstreamMatchesBinding(rawUpstream, patch) ||
    typeof profileId !== "string" ||
    profileId === "" ||
    !isPlainRecord(profile) ||
    !isPlainRecord(pricing) ||
    typeof ownerKeyHash !== "string" ||
    !/^sha256:[0-9a-f]{64}$/.test(ownerKeyHash)
  ) {
    return { dynamicInvalid: true };
  }
  const amounts = ["upstreamAmount", "converted", "fee", "total"] as const;
  if (!amounts.every((key) => typeof pricing[key] === "string" && AMOUNT.test(pricing[key]))) {
    return { dynamicInvalid: true };
  }
  let reservation: IntentDynamic["reservation"];
  const rawReservation = rawDynamic["reservation"];
  if (rawReservation !== undefined) {
    const legs = isPlainRecord(rawReservation) ? rawReservation["legs"] : undefined;
    if (
      !Array.isArray(legs) ||
      legs.length === 0 ||
      !legs.every(
        (leg) =>
          isPlainRecord(leg) &&
          typeof leg["network"] === "string" &&
          typeof leg["asset"] === "string" &&
          typeof leg["amount"] === "string" &&
          AMOUNT.test(leg["amount"]),
      )
    ) {
      return { dynamicInvalid: true };
    }
    reservation = {
      legs: (legs as Record<string, string>[]).map((leg) => ({ network: leg["network"]!, asset: leg["asset"]!, amount: leg["amount"]! })),
    };
  }
  if (options.requireReservation === true && reservation === undefined) {
    // 予約の無い動的購入は journal に存在し得ない（昇格は予約と同じ 1 行）。
    return { dynamicInvalid: true };
  }
  const cap = capFieldsOf(pricing);
  const dynamic: IntentDynamic = {
    profileId,
    profile,
    pricing: {
      upstreamAmount: pricing["upstreamAmount"] as string,
      converted: pricing["converted"] as string,
      fee: pricing["fee"] as string,
      total: pricing["total"] as string,
      ...(cap === undefined ? {} : cap),
    },
    ownerKeyHash,
    ...(reservation === undefined ? {} : { reservation }),
  };
  /**
   * MPP 送信の記録は cap を持つこと（`docs/dynamic-gas-fee-design.md` §3.2）。無い・形が違う・手数料 < cap なら `dynamicCapInvalid`:
   * `dynamic` は保つ（持ち主の証明・予約・結果はそのまま）が、purchase は実行しない。
   */
  if (profile["rail"] === "mpp") {
    const source = isPlainRecord(patch["source"]) ? patch["source"] : {};
    const sourceOffer = isPlainRecord(source["offer"]) ? source["offer"] : {};
    const destination = isPlainRecord(patch["destination"]) ? patch["destination"] : {};
    const selected = isPlainRecord(destination["selectedOffer"]) ? destination["selectedOffer"] : {};
    const bound = {
      // settle に渡るのは `source.offer` そのもの。写しの `source.amount` ではなく offer の額に結び付ける。
      sourceAmount: String(sourceOffer["amount"]),
      upstreamOfferAmount: String(selected["amount"]),
      requireReservation: options.requireReservation === true,
    };
    /**
     * Solana 宛の MPP の記録は cap を**名乗ってもいけない**（`docs/mpp-solana-design.md` §1.4 (c)）。`capFieldsOf` は形の悪い cap を落として `dynamic.pricing`
     * を組むので、`capCoversFee` には「無い」と見える。正規化の前の**生の欄の有無**で見る（片方だけ・形違いも不可。SR-3 SVM レビュー #1 の指摘）。
     */
    const copiedDestination = isPlainRecord(profile["destination"]) ? profile["destination"] : undefined;
    const copiedNetwork = copiedDestination?.["network"];
    const rawClaimsCap = Object.hasOwn(pricing, "maxFee") || Object.hasOwn(pricing, "estimate");
    const svmWithCap = typeof copiedNetwork === "string" && networkFamilyOf(copiedNetwork) === "svm" && rawClaimsCap;
    if (svmWithCap || !capCoversFee(dynamic, bound)) {
      return { upstream: upstreamRecordOf(rawUpstream), dynamic, dynamicCapInvalid: true };
    }
  }
  return { upstream: upstreamRecordOf(rawUpstream), dynamic };
}

const HEX64 = /^[0-9a-f]{64}$/;
const PROBE_BODY = "{}";
const PROBE_BODY_SHA256 = createHash("sha256").update(PROBE_BODY, "utf8").digest("hex");

function positiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/**
 * 秘匿購入の欄を**生の値から**復元する（`docs/zktls-router-design.md` §7.2。`dynamicFieldsOf` と同じ考え方）。
 *
 * - `private` 欄が無い → 通常の購入（何も足さない）
 * - あって形が正しい → 復元する: 封筒のバイト列が `parseIntent` を通り、その sha256 が `intentSha256`、受信 offer の `routeBinding` が
 *   `private|<profileId>|<METHOD>|<url>|<intentSha256>`、`upstream` が探りの形（GET は本文無し、POST は `{}`）、方針と上限が正の整数
 * - **形が違う → `privateInvalid`**（`dynamic` は保つ: 状態の照会・予算の集計は通るが、この intent は実行しない）
 */
export function privateFieldsOf(patch: Patch): { readonly private?: IntentPrivate; readonly privateInvalid?: boolean } {
  const raw = patch["private"];
  if (raw === undefined) return {};
  const invalid = { privateInvalid: true } as const;
  if (!isPlainRecord(raw) || !isPlainRecord(patch["dynamic"]) || !isPlainRecord(patch["upstream"])) return invalid;
  const intentB64 = raw["intentB64"];
  const intentSha256 = raw["intentSha256"];
  if (typeof intentB64 !== "string" || typeof intentSha256 !== "string" || !HEX64.test(intentSha256)) return invalid;
  let bytes: Buffer;
  try {
    bytes = Buffer.from(intentB64, "base64");
  } catch {
    return invalid;
  }
  if (bytes.toString("base64") !== intentB64) return invalid;
  const parsed = parseIntent(bytes, { maxBytes: Number.MAX_SAFE_INTEGER });
  if (!parsed.ok || parsed.intent.sha256 !== intentSha256) return invalid;
  const intent = parsed.intent;
  const order = intent.order;
  // 記録の写し（orderId など）は封筒と一致していなければならない（封筒が権威）。
  if (
    raw["orderId"] !== order.order_id ||
    raw["method"] !== intent.method ||
    raw["framing"] !== intent.framing ||
    raw["bodyLen"] !== order.request.body_len ||
    raw["bodyCommitmentHex"] !== order.request.body_commitment_hex
  ) {
    return invalid;
  }
  const policy = raw["policy"];
  const limits = raw["limits"];
  // TLS の型（増分 v1.5）: 欄が無ければ MPC 型、`"proxy"` なら proxy 型、それ以外は形違い（この intent は実行しない）。
  const tlsMode = raw["tlsMode"];
  if (tlsMode !== undefined && tlsMode !== "proxy") return invalid;
  if (
    !isPlainRecord(policy) ||
    !["minCredentialLifetimeMs", "sessionTimeoutMs", "attestTimeoutMs", "retentionMs"].every((key) => positiveInt(policy[key])) ||
    !isPlainRecord(limits) ||
    !["maxIntentBytes", "maxBundleBytes", "maxRecordBytes"].every((key) => positiveInt(limits[key]))
  ) {
    return invalid;
  }
  // 探りの要求（本文を見せない発見。FR-Z16）の形。
  const upstream = patch["upstream"] as Record<string, unknown>;
  if (upstream["url"] !== intent.url) return invalid;
  if (intent.method === "GET") {
    if (upstream["method"] !== "GET" || Object.hasOwn(upstream, "body")) return invalid;
  } else if (upstream["method"] !== "POST" || upstream["body"] !== PROBE_BODY || upstream["bodySha256"] !== PROBE_BODY_SHA256) {
    return invalid;
  }
  // 受信 offer の束縛（`private|…`）。
  const source = isPlainRecord(patch["source"]) ? patch["source"] : {};
  const offer = isPlainRecord(source["offer"]) ? source["offer"] : {};
  const extra = isPlainRecord(offer["extra"]) ? offer["extra"] : {};
  const binding = extra["routeBinding"];
  const dynamic = patch["dynamic"] as Record<string, unknown>;
  if (typeof binding !== "string" || binding !== privateBindingOf(String(dynamic["profileId"]), intent.method, intent.url, intentSha256)) return invalid;
  return {
    private: {
      intentSha256,
      intentB64,
      orderId: order.order_id,
      payerPk: { x: order.payer_pk.x, y: order.payer_pk.y },
      target: { host: order.target.host, port: 443, path: order.target.path },
      method: intent.method,
      framing: intent.framing,
      bodyLen: order.request.body_len,
      bodyCommitmentHex: order.request.body_commitment_hex,
      executorHeader: order.request.executor_header,
      maxExecutorValueLen: order.request.max_executor_value_len,
      outbound: { ...intent.outbound },
      inbound: { ...intent.inbound },
      policy: {
        minCredentialLifetimeMs: policy["minCredentialLifetimeMs"] as number,
        sessionTimeoutMs: policy["sessionTimeoutMs"] as number,
        attestTimeoutMs: policy["attestTimeoutMs"] as number,
        retentionMs: policy["retentionMs"] as number,
      },
      limits: { maxIntentBytes: limits["maxIntentBytes"] as number, maxBundleBytes: limits["maxBundleBytes"] as number, maxRecordBytes: limits["maxRecordBytes"] as number },
      ...(tlsMode === "proxy" ? { tlsMode: "proxy" as const } : {}),
    },
  };
}

/**
 * proxy 型の発行予約の `proxy` 欄（`docs/zktls-router-proxy-design.md` §8）: ちょうど `{providerAddr, vettedAddress}`（≤ 64 B の空でない文字列）。
 * 欄が無ければ `undefined`、形が違えば `"malformed"`。
 */
export function proxyReservationOf(value: unknown): ProxyReservation | undefined | "malformed" {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) return "malformed";
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== "providerAddr" || keys[1] !== "vettedAddress") return "malformed";
  const { providerAddr, vettedAddress } = value;
  const ok = (text: unknown): text is string => typeof text === "string" && text !== "" && Buffer.byteLength(text, "utf8") <= 64;
  if (!ok(providerAddr) || !ok(vettedAddress)) return "malformed";
  return { providerAddr, vettedAddress };
}

/** 秘匿購入の受信 offer の束縛（`dynamicBindingOf` と同じ形で先頭語と 5 要素目だけ違う。設計 §3.1 7）。 */
export function privateBindingOf(profileId: string, method: "GET" | "POST", url: string, intentSha256: string): string {
  return ["private", profileId, method, url, intentSha256].map(encodeURIComponent).join("|");
}

/** この口（credential handover）の受信 offer の束縛（設計 `docs/credential-handover-design.md` §4 の 6）: `handover|<profileId>|GET|<url>|<orderDigest>|<gen>`。 */
export function handoverBindingOf(profileId: string, url: string, orderDigest: string, gen: string): string {
  return ["handover", profileId, "GET", url, orderDigest, gen].map(encodeURIComponent).join("|");
}

const HANDOVER_GEN = /^[0-9a-f]{32}$/;
const HANDOVER_FINGERPRINT = /^sha256:[0-9a-f]{64}$/;
const HANDOVER_HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
/** 入口の名前（設定の `entry` と同じ形: 小文字の英数字と `-`、32 字まで）。 */
const HANDOVER_ENTRY = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** `created` 行の `handover` 欄の鍵（ちょうどこれだけ。知らない鍵のある欄は読まない: 注文の値・署名の値の置き場にさせない）。 */
const HANDOVER_KEYS = ["acceptBy", "gen", "issueBy", "method", "orderDigest", "pay", "pricing", "profileId", "termsFingerprint", "upstreamOffer", "url"] as const;

/**
 * この口の欄を**生の値から**復元する（設計 §5.1 の 5。`privateFieldsOf` と同じ考え方だが、`dynamic` には相乗りしない）。
 *
 * - `handover` 欄が無い → ほかの口の購入（何も足さない）
 * - あって形が正しい → 復元する: 鍵がちょうど `HANDOVER_KEYS`、額の整合（`converted + fee = total`、`upstreamAmount` = 上流の offer の額、
 *   受信 offer の額 = `total`）、`destination.selectedOffer` が上流の offer と一致、受信 offer に束縛があれば `handoverBindingOf` と一致
 * - **形が違う・`dynamic`／`upstream`／`private` 欄が同じ行にある → `handoverInvalid`**（この intent は実行しない。状態の照会はできる）
 */
export function handoverFieldsOf(patch: Patch): { readonly handover?: IntentHandover; readonly handoverInvalid?: boolean } {
  const raw = patch["handover"];
  if (raw === undefined) return {};
  const invalid = { handoverInvalid: true } as const;
  if (!isPlainRecord(raw)) return invalid;
  // この口の行は動的・秘匿の欄を持たない（持てば動的の検査と予算の再生に数えられる）。
  if (patch["dynamic"] !== undefined || patch["upstream"] !== undefined || patch["private"] !== undefined) return invalid;
  // 鍵の集合: 今の行（x402）は `HANDOVER_KEYS` ちょうど。足せるのは `entry`（入口の名前）と `rail`（上流が MPP の注文だけ、値は `"mpp"`）の 2 つだけ。
  const hasEntry = Object.hasOwn(raw, "entry");
  const hasRail = Object.hasOwn(raw, "rail");
  const keys = Object.keys(raw)
    .filter((key) => key !== "entry" && key !== "rail")
    .sort();
  if (keys.length !== HANDOVER_KEYS.length || !HANDOVER_KEYS.every((key, index) => keys[index] === key)) return invalid;
  if (Object.keys(raw).length !== HANDOVER_KEYS.length + (hasEntry ? 1 : 0) + (hasRail ? 1 : 0)) return invalid;
  const { orderDigest, pay, profileId, url, method, gen, upstreamOffer, pricing, acceptBy, issueBy, termsFingerprint } = raw;
  const rawEntry = raw["entry"];
  // `rail` の無い行は x402（今の行）。`rail: "mpp"` の行は `entry` が必須。
  if (hasRail && raw["rail"] !== "mpp") return invalid;
  const mpp = hasRail;
  if (hasEntry ? typeof rawEntry !== "string" || !HANDOVER_ENTRY.test(rawEntry) : mpp) return invalid;
  if (
    typeof orderDigest !== "string" ||
    !HEX64.test(orderDigest) ||
    (pay !== "usdc" && pay !== "zusdc") ||
    typeof profileId !== "string" ||
    profileId === "" ||
    typeof url !== "string" ||
    url === "" ||
    Buffer.byteLength(url, "utf8") > 2048 ||
    method !== "GET" ||
    typeof gen !== "string" ||
    !HANDOVER_GEN.test(gen) ||
    !isPlainRecord(upstreamOffer) ||
    !isPlainRecord(pricing) ||
    !positiveInt(acceptBy) ||
    !positiveInt(issueBy) ||
    issueBy < acceptBy ||
    typeof termsFingerprint !== "string" ||
    !HANDOVER_FINGERPRINT.test(termsFingerprint)
  ) {
    return invalid;
  }
  const amounts = ["upstreamAmount", "converted", "fee", "total"] as const;
  // 価格の鍵: x402 は 4 つちょうど（今の行）。MPP は 4 つ + `maxFee`・`estimate`（どちらも必須。手数料はガス代の上限以上）。
  if (Object.keys(pricing).length !== amounts.length + (mpp ? 2 : 0) || !amounts.every((key) => typeof pricing[key] === "string" && AMOUNT.test(pricing[key]))) return invalid;
  const cap = mpp ? capFieldsOf(pricing) : undefined;
  if (mpp && cap === undefined) return invalid;
  // MPP の行: 見積もりの鍵はちょうど 4 つ、上流の offer は Tempo の `tempo/charge`。
  if (mpp && (!isPlainRecord(pricing["estimate"]) || Object.keys(pricing["estimate"]).length !== 4 || upstreamOffer["scheme"] !== "tempo/charge")) return invalid;
  // `rail` が無い行を x402 と読むのは、上流の offer が x402 の `exact` の時だけ（設定も x402 のプロファイルに `exact` を要る）。
  // 方式が無い・別の方式（Tempo など）の行を x402 として読むと、返金の区分で「上流が MPP で予約まで進んだ」の規則を外れる
  // （`docs/handover-mpp-upstream-design.md` §7、レビュー R-i M2）。
  if (!mpp && upstreamOffer["scheme"] !== "exact") return invalid;
  const price = {
    upstreamAmount: pricing["upstreamAmount"] as string,
    converted: pricing["converted"] as string,
    fee: pricing["fee"] as string,
    total: pricing["total"] as string,
    ...(cap === undefined ? {} : { maxFee: cap.maxFee, estimate: cap.estimate }),
  };
  if (BigInt(price.converted) + BigInt(price.fee) !== BigInt(price.total)) return invalid;
  if (cap !== undefined && BigInt(price.fee) < BigInt(cap.maxFee)) return invalid;
  if (upstreamOffer["amount"] !== price.upstreamAmount) return invalid;
  const source = isPlainRecord(patch["source"]) ? patch["source"] : {};
  const offer = isPlainRecord(source["offer"]) ? source["offer"] : undefined;
  // 買い手が署名する額（受信 offer の額）は記録の受信額そのもの。
  if (offer === undefined || offer["amount"] !== price.total) return invalid;
  const destination = isPlainRecord(patch["destination"]) ? patch["destination"] : {};
  if (stableJson(destination["selectedOffer"]) !== stableJson(upstreamOffer)) return invalid;
  if (!mpp) {
    // `rail` の無い行を x402 と読むには、宛先が x402 で払える所だと行から言えることを要る（方式の語 `exact` だけでは足りない:
    // MPP の行の `rail` を落として方式を書き換えた行が、x402 として読まれないように。レビュー R-i M2 の 3 回目）。
    // - 上流の offer に network と asset がある。行の宛先（`destination.network`・`asset`）と同じ
    // - その network が、MPP でしか払えない所（Tempo）でない。表に無い network は、x402 でないとは言えないので通す（今までの行を読めるように）
    const offerNetwork = upstreamOffer["network"];
    const offerAsset = upstreamOffer["asset"];
    if (typeof offerNetwork !== "string" || offerNetwork === "" || typeof offerAsset !== "string" || offerAsset === "") return invalid;
    if (destination["network"] !== offerNetwork || typeof destination["asset"] !== "string" || !sameAddress(offerNetwork, destination["asset"], offerAsset)) return invalid;
    const known = knownNetworkOf(KNOWN_NETWORKS, offerNetwork);
    if (known !== undefined && !known.outbound.includes("x402")) return invalid;
  }
  // 受信 offer の束縛（`handover|…`）。束縛を持たない offer はここでは判定しない（束縛そのものは受信 adapter が検証する）。あれば、この注文のものでなければ不可。
  const extra = isPlainRecord(offer["extra"]) ? offer["extra"] : {};
  const binding = extra["routeBinding"];
  if (binding !== undefined && binding !== handoverBindingOf(profileId, url, orderDigest, gen)) return invalid;
  return {
    handover: {
      orderDigest,
      pay,
      // 欄の無い行（今の行）は、記録にも欄を足さない。入口の名前は `handoverEntryOf`（無ければ `pay`）で読む。
      ...(hasEntry ? { entry: rawEntry as string } : {}),
      ...(mpp ? { rail: "mpp" as const } : {}),
      profileId,
      url,
      method: "GET",
      gen,
      upstreamOffer: upstreamOffer as unknown as DestinationOffer,
      pricing: price,
      acceptBy,
      issueBy,
      termsFingerprint,
    },
  };
}

/** この口の昇格の `created` 行に書く値（`handoverCreatedPatch` の入力）。 */
export interface HandoverCreatedInput {
  readonly quoteId: string;
  readonly principalId: string;
  readonly requestId: string;
  readonly source: { readonly amount: string; readonly asset: string; readonly network: string; readonly offer: InboundOffer; readonly settleWindow?: number };
  readonly destination: { readonly quoted: string; readonly asset: string; readonly network: string };
  readonly quoteFingerprint: string;
  readonly approvalDeadlineMs: number;
  /** `entry` を省けば `pay` と同じ。`rail: "mpp"` の注文は `entry` と `pricing.maxFee`・`pricing.estimate` が要る（無ければ、書いた行は復元で `handoverInvalid`）。 */
  readonly handover: Pick<IntentHandover, "orderDigest" | "pay" | "profileId" | "url" | "gen" | "upstreamOffer" | "pricing" | "acceptBy" | "issueBy" | "termsFingerprint"> & {
    readonly entry?: string;
    readonly rail?: "mpp";
  };
}

/**
 * この口の昇格の `created` 行（設計 §5.1 の 5）: 静的の `created` と同じ共通の欄 + `handover` 欄。**`dynamic`・`upstream`・`private` 欄を持たない**
 * （動的の予算の再生と store の動的の検査に 1 行も触れさせない）。欄は列挙して写す（注文の値・署名の値の入る余地を作らない）。
 */
export function handoverCreatedPatch(input: HandoverCreatedInput): Patch {
  const h = input.handover;
  const mpp = h.rail === "mpp";
  const estimate = h.pricing.estimate;
  return {
    quoteId: input.quoteId,
    routeId: h.profileId,
    principalId: input.principalId,
    requestId: input.requestId,
    source: {
      amount: input.source.amount,
      asset: input.source.asset,
      network: input.source.network,
      offer: input.source.offer,
      ...(input.source.settleWindow === undefined ? {} : { settleWindow: input.source.settleWindow }),
    },
    destination: { quoted: input.destination.quoted, asset: input.destination.asset, network: input.destination.network, selectedOffer: h.upstreamOffer },
    quoteFingerprint: input.quoteFingerprint,
    approvalDeadlineMs: input.approvalDeadlineMs,
    handover: {
      orderDigest: h.orderDigest,
      pay: h.pay,
      // x402 で入口が `pay` と同じ注文は、今と 1 バイトも同じ行（`entry`・`rail` を書かない）。
      ...(mpp || (h.entry !== undefined && h.entry !== h.pay) ? { entry: h.entry ?? h.pay } : {}),
      ...(mpp ? { rail: "mpp" } : {}),
      profileId: h.profileId,
      url: h.url,
      method: "GET",
      gen: h.gen,
      upstreamOffer: h.upstreamOffer,
      pricing: {
        upstreamAmount: h.pricing.upstreamAmount,
        converted: h.pricing.converted,
        fee: h.pricing.fee,
        total: h.pricing.total,
        ...(mpp && h.pricing.maxFee !== undefined ? { maxFee: h.pricing.maxFee } : {}),
        ...(mpp && estimate !== undefined ? { estimate: { gas: estimate.gas, maxFeePerGas: estimate.maxFeePerGas, bound: estimate.bound, atMs: estimate.atMs } } : {}),
      },
      acceptBy: h.acceptBy,
      issueBy: h.issueBy,
      termsFingerprint: h.termsFingerprint,
    },
  };
}

/** 行 `handover_issued` の欄（署名の値は無い）。形が違えば `undefined`。 */
function handoverIssuanceOf(patch: Patch): NonNullable<IntentHandover["issuance"]> | undefined {
  const { headerName, headerSha256, expiresAtMs, storedBytes } = patch;
  if (typeof headerName !== "string" || !HANDOVER_HEADER_NAME.test(headerName) || typeof headerSha256 !== "string" || !HEX64.test(headerSha256) || !positiveInt(expiresAtMs) || !positiveInt(storedBytes)) {
    return undefined;
  }
  return { headerName, headerSha256, expiresAtMs, storedBytes };
}

const TEMPO_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const TEMPO_HEX32 = /^0x[0-9a-f]{64}$/;
/** `transferWithMemo(address,uint256,bytes32)` の calldata: selector `0x95777d59` + 32 バイトの語が 3 つ。 */
const TEMPO_TRANSFER_DATA = /^0x95777d59([0-9a-f]{64})([0-9a-f]{64})([0-9a-f]{64})$/;
/** 署名の前の直列化（最大の欄で 214 バイト。余裕を見て 512 バイトまで）。 */
const TEMPO_UNSIGNED = /^0x(?:[0-9a-f]{2}){1,512}$/;
const TEMPO_NONCE_KEY = /^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/;
const TEMPO_ABSENT = ["validAfter", "accessList", "keyAuthorization", "authorizationList", "feePayerSignature"] as const;
const TEMPO_AUTHORIZATION_KEYS = [
  "absent",
  "amount",
  "chainId",
  "challengeExpiresAtMs",
  "challengeId",
  "data",
  "feeToken",
  "from",
  "gas",
  "maxFeePerGas",
  "maxPriorityFeePerGas",
  "memo",
  "network",
  "nonce",
  "nonceKey",
  "recipient",
  "rv",
  "signPayload",
  "to",
  "unsigned",
  "validBefore",
  "value",
] as const;

/**
 * 署名の前の記録（行 `handover_tempo_authorization` の `authorization`。`docs/handover-mpp-upstream-design.md` §5.4）を**厳密に**読む。
 * 鍵はちょうど一覧のもの、値は形どおり、`recipient`・`amount`・`memo` は `data` の写し。形が違えば `undefined`（書く時も再生も同じ検査）。
 * 欄と `unsigned`・`signPayload` の対応（直列化と hash）は、ここでは確かめない（rail の署名口と独立の検査が確かめる。store は直列化を持たない）。
 */
export function handoverTempoAuthorizationOf(value: unknown): HandoverTempoAuthorizationRecord | undefined {
  if (!isPlainRecord(value)) return undefined;
  const keys = Object.keys(value).sort();
  if (keys.length !== TEMPO_AUTHORIZATION_KEYS.length || !TEMPO_AUTHORIZATION_KEYS.every((key, index) => keys[index] === key)) return undefined;
  const { rv, network, chainId, from, to, data, feeToken, gas, maxFeePerGas, maxPriorityFeePerGas, nonce, nonceKey, validBefore, absent, unsigned, signPayload, challengeId, challengeExpiresAtMs, recipient, amount, memo } = value;
  if (rv !== 1 || !positiveInt(chainId) || network !== `eip155:${String(chainId)}`) return undefined;
  if (typeof from !== "string" || !TEMPO_ADDRESS.test(from) || typeof to !== "string" || !TEMPO_ADDRESS.test(to) || typeof feeToken !== "string" || !TEMPO_ADDRESS.test(feeToken)) return undefined;
  if (value["value"] !== "0" || nonce !== "0" || typeof nonceKey !== "string" || !TEMPO_NONCE_KEY.test(nonceKey)) return undefined;
  if (typeof gas !== "string" || !AMOUNT.test(gas) || typeof maxFeePerGas !== "string" || !AMOUNT.test(maxFeePerGas) || typeof maxPriorityFeePerGas !== "string" || !AMOUNT.test(maxPriorityFeePerGas)) return undefined;
  if (!positiveInt(validBefore) || !positiveInt(challengeExpiresAtMs)) return undefined;
  if (!Array.isArray(absent) || absent.length !== TEMPO_ABSENT.length || !TEMPO_ABSENT.every((name, index) => absent[index] === name)) return undefined;
  if (typeof unsigned !== "string" || !TEMPO_UNSIGNED.test(unsigned) || typeof signPayload !== "string" || !TEMPO_HEX32.test(signPayload)) return undefined;
  if (typeof challengeId !== "string" || challengeId === "" || Buffer.byteLength(challengeId, "utf8") > HANDOVER_TEMPO_MAX_CHALLENGE_ID_BYTES) return undefined;
  if (typeof recipient !== "string" || !TEMPO_ADDRESS.test(recipient) || typeof amount !== "string" || !AMOUNT.test(amount) || typeof memo !== "string" || !TEMPO_HEX32.test(memo)) return undefined;
  // `recipient`・`amount`・`memo` は calldata の 3 つの語の写し。
  const words = typeof data === "string" ? TEMPO_TRANSFER_DATA.exec(data) : null;
  if (typeof data !== "string" || words === null) return undefined;
  if (words[1] !== `${"0".repeat(24)}${recipient.slice(2).toLowerCase()}` || BigInt(`0x${words[2]!}`) !== BigInt(amount) || `0x${words[3]!}` !== memo) return undefined;
  return {
    rv: 1,
    network,
    chainId,
    from,
    to,
    data,
    value: "0",
    feeToken,
    gas,
    maxFeePerGas,
    maxPriorityFeePerGas,
    nonce: "0",
    nonceKey,
    validBefore,
    absent: [...TEMPO_ABSENT],
    unsigned,
    signPayload,
    challengeId,
    challengeExpiresAtMs,
    recipient,
    amount,
    memo,
  };
}

/** 行 `handover_tempo_authorization` の全体: `{orderDigest, inboundIdentity, authorization}` ちょうど。 */
function handoverTempoAuthorizationRowOf(patch: Patch): { orderDigest: string; inboundIdentity: string; authorization: HandoverTempoAuthorizationRecord } | undefined {
  const keys = Object.keys(patch).sort();
  if (keys.length !== 3 || keys[0] !== "authorization" || keys[1] !== "inboundIdentity" || keys[2] !== "orderDigest") return undefined;
  const { orderDigest, inboundIdentity } = patch;
  const authorization = handoverTempoAuthorizationOf(patch["authorization"]);
  if (typeof orderDigest !== "string" || !HEX64.test(orderDigest) || typeof inboundIdentity !== "string" || inboundIdentity === "" || authorization === undefined) return undefined;
  return { orderDigest, inboundIdentity, authorization };
}

/** 予算の予約の区分（形が違えば `undefined`。数えるのは `Budget.loadHandover` で、ここは記録の写しだけ）。 */
function handoverBudgetLegsOf(patch: Patch): NonNullable<IntentHandover["budgetReservation"]> | undefined {
  const reservation = patch["reservation"];
  const legs = isPlainRecord(reservation) ? reservation["legs"] : undefined;
  if (!Array.isArray(legs) || legs.length === 0) return undefined;
  const out: { network: string; asset: string; amount: string }[] = [];
  for (const leg of legs) {
    if (!isPlainRecord(leg) || typeof leg["network"] !== "string" || typeof leg["asset"] !== "string" || typeof leg["amount"] !== "string" || !AMOUNT.test(leg["amount"])) return undefined;
    out.push({ network: leg["network"], asset: leg["asset"], amount: leg["amount"] });
  }
  return { legs: out };
}

/**
 * 印のある store に置く上限: 渡された値を、承認の式（`approvedHandoverLimitsOf`）で計算し直した値（凍結）。区分は 1 つ。計算し直した値と 1 字でも
 * 違う（欄の過不足を含む）・計算できない値は `undefined`（呼ぶ側が後から書き換えても、置いた値は変わらない）。
 */
function recomputedApprovedLimitsOf(limits: ApprovedHandoverLimits): ApprovedHandoverLimits | undefined {
  if (!isPlainRecord(limits as unknown) || !isPlainRecord(limits.budget as unknown) || !Array.isArray(limits.budget.buckets) || limits.budget.buckets.length !== 1) return undefined;
  const bucket = limits.budget.buckets[0] as unknown;
  if (!isPlainRecord(bucket) || typeof bucket["network"] !== "string" || typeof bucket["asset"] !== "string") return undefined;
  let recomputed: ApprovedHandoverLimits;
  try {
    recomputed = approvedHandoverLimitsOf({ network: bucket["network"], asset: bucket["asset"], maxPurchases: limits.budget.maxPurchases, maxUpstreamAmount: limits.maxUpstreamAmount, fee: limits.fee });
  } catch {
    return undefined;
  }
  // `stableJson` は値が `undefined` の欄を落とすので、欄の集合も別に比べる（2 段まで: 上限・手数料・予算・区分）。
  const sameKeys = (a: unknown, b: unknown): boolean => isPlainRecord(a) && isPlainRecord(b) && stableJson(Object.keys(a).sort()) === stableJson(Object.keys(b).sort());
  if (!sameKeys(limits, recomputed) || !sameKeys(limits.fee, recomputed.fee) || !sameKeys(limits.budget, recomputed.budget) || !sameKeys(bucket, recomputed.budget.buckets[0])) return undefined;
  return stableJson(limits) === stableJson(recomputed) && limits.maxPurchases === recomputed.maxPurchases ? recomputed : undefined;
}

/**
 * 予算の予約の生の行が、上流が MPP の注文のものに見えるか: 区分が 3 つ以上（ガス代の区分）か、MPP でしか払えない network（Tempo）の区分がある。
 * 形の検査（`handoverBudgetLegsOf`）より前に、読める所だけを見る（額の形が違う区分があっても network は見る）。
 */
function rawBudgetLegsLookMpp(patch: Patch): boolean {
  const reservation = patch["reservation"];
  const legs = isPlainRecord(reservation) ? reservation["legs"] : undefined;
  if (!Array.isArray(legs)) return false;
  if (legs.length > 2) return true;
  return legs.some((leg: unknown) => {
    const network = isPlainRecord(leg) ? leg["network"] : undefined;
    const known = typeof network === "string" ? knownNetworkOf(KNOWN_NETWORKS, network) : undefined;
    return known !== undefined && !known.outbound.includes("x402");
  });
}

/** `pricing.maxFee`・`pricing.estimate` を形どおりに読む。片方でも形が違えば `undefined`（両方無いのも `undefined`）。 */
function capFieldsOf(pricing: Record<string, unknown>): { maxFee: string; estimate: NonNullable<IntentDynamic["pricing"]["estimate"]> } | undefined {
  const maxFee = pricing["maxFee"];
  const estimate = pricing["estimate"];
  if (typeof maxFee !== "string" || !AMOUNT.test(maxFee) || !isPlainRecord(estimate)) return undefined;
  const { gas, maxFeePerGas, bound, atMs } = estimate;
  if (typeof gas !== "string" || !AMOUNT.test(gas) || typeof maxFeePerGas !== "string" || !AMOUNT.test(maxFeePerGas) || typeof bound !== "string" || !AMOUNT.test(bound)) {
    return undefined;
  }
  if (typeof atMs !== "number" || !Number.isSafeInteger(atMs) || atMs < 0) return undefined;
  return { maxFee, estimate: { gas, maxFeePerGas, bound, atMs } };
}

/**
 * MPP 送信の記録の cap が、**実際に払われる額**に結び付いているか（`docs/dynamic-gas-fee-design.md` §3.2・§3.3）。復元と昇格済みの再開が同じ検査を使う:
 * - `pricing.maxFee`・`pricing.estimate` が形どおり（`capFieldsOf`）で、`fee >= maxFee`
 * - `total = converted + fee`、`converted = upstreamAmount`（MPP 送信は受信と送信の桁が同じ・par なので換算は恒等）、
 *   **実際の受信 offer**の額（呼び出し側が先に払う額。`source.amount` の写しではなく `source.offer.amount`）= `total`、`upstreamAmount` = 選んだ上流 offer の額
 *   （記録の `fee`・`maxFee`・`converted`・`source.amount` を書き換えて、払っていない手数料で大きな cap を通せないように）
 * - 予約があれば、手数料の資産の区分（宛先の network・feeAsset。再開では設定のプロファイルのもの）の合計が `upstreamAmount + maxFee` 以上。
 *   `requireReservation` なら予約が無いのも不可（昇格済み）
 */
export function capCoversFee(
  dynamic: IntentDynamic,
  bound: {
    /** 実際の受信 offer の額（`source.offer.amount`）。 */
    readonly sourceAmount: string;
    readonly upstreamOfferAmount: string;
    readonly requireReservation?: boolean;
    /**
     * 予約の区分を引く宛先（network・feeAsset・asset）。再開では**設定のプロファイル**（指紋で quote 時のものと一致を確かめ済み）を渡す。
     * 省略時は記録のプロファイルの写し（復元。写しは書き換えられ得るので、実行は再開の検査が守る）。
     */
    readonly destination?: { readonly network: string; readonly feeAsset: string | undefined; readonly asset?: string | undefined };
  },
): boolean {
  const pricing = dynamic.pricing as unknown as Record<string, unknown>;
  const copied = dynamic.profile["destination"];
  const copiedNetwork = isPlainRecord(copied) ? copied["network"] : undefined;
  const boundNetwork = bound.destination?.network;
  const network = boundNetwork ?? copiedNetwork;
  if (typeof network !== "string") return false;
  const family = networkFamilyOf(network);
  if (family === undefined) return false;
  // 再開では設定の宛先（bound）と記録の写しの両方が見える。family が食い違う記録は不可（写しを書き換えて Solana の例外に逃げさせない）。
  if (typeof boundNetwork === "string" && typeof copiedNetwork === "string" && networkFamilyOf(copiedNetwork) !== family) return false;
  const { fee, upstreamAmount, converted, total } = dynamic.pricing;
  if (![fee, upstreamAmount, converted, total, bound.sourceAmount, bound.upstreamOfferAmount].every((value) => typeof value === "string" && AMOUNT.test(value))) return false;
  let maxFee: bigint;
  if (family === "svm") {
    // Solana 宛の MPP（`docs/mpp-solana-design.md` §1.4 (c)、FR-44 の明示の例外）: cap を持たない。cap を名乗る記録は core が作らないので不可。
    if (pricing["maxFee"] !== undefined || pricing["estimate"] !== undefined) return false;
    maxFee = 0n;
  } else {
    const cap = capFieldsOf(pricing);
    if (cap === undefined) return false;
    maxFee = BigInt(cap.maxFee);
    if (BigInt(fee) < maxFee) return false;
  }
  if (BigInt(converted) + BigInt(fee) !== BigInt(total)) return false;
  if (BigInt(converted) !== BigInt(upstreamAmount)) return false;
  if (BigInt(bound.sourceAmount) !== BigInt(total) || BigInt(bound.upstreamOfferAmount) !== BigInt(upstreamAmount)) return false;
  if (dynamic.reservation === undefined) {
    return bound.requireReservation !== true;
  }
  // 予約の区分: Tempo は手数料の資産（= 送信資産）で upstreamAmount + maxFee。Solana は送信資産で upstreamAmount（手数料の leg は無い）。
  const asset =
    family === "svm"
      ? bound.destination !== undefined
        ? bound.destination.asset
        : isPlainRecord(copied)
          ? copied["asset"]
          : undefined
      : bound.destination !== undefined
        ? bound.destination.feeAsset
        : isPlainRecord(copied)
          ? copied["feeAsset"]
          : undefined;
  if (typeof asset !== "string") return false;
  // EVM の資産は小文字化して比べ、SVM の mint は大文字小文字を保つ（multirail 設計 §1、FR-4）。
  const sameAsset = (candidate: string): boolean => (family === "svm" ? candidate === asset : candidate.toLowerCase() === asset.toLowerCase());
  let reserved = 0n;
  for (const leg of dynamic.reservation.legs) {
    if (leg.network === network && sameAsset(leg.asset)) reserved += BigInt(leg.amount);
  }
  return reserved >= BigInt(upstreamAmount) + maxFee;
}

/** `created` 行（控えの記録も同じ形）から intent を組む。動的の欄は予約が無くても読む側（控え）があるので、呼び出し側が `requireReservation` を決める。 */
export function intentFromCreated(paymentId: string, at: string, patch: Patch, options: { readonly requireReservation?: boolean } = { requireReservation: true }): Intent {
  const source = asObject(patch["source"]);
  const destination = asObject(patch["destination"]);
  // quote のときの開示の上限（`docs/subetha-exact-inbound-design.md` §4.3）。正の安全な整数のときだけ復元する（この関数は欄を列挙するので、ここで拾わないと append の直後に消える）。
  const settleWindow = source["settleWindow"];
  // 式の価格の内訳（`docs/exact-pricing-design.md` §6・§7 (b)）。欄が無ければ何も足さない。あるのに合わなければ実行しない印。
  const rawPricing = source["pricing"];
  const approvalDeadlineMs = asNumber(patch["approvalDeadlineMs"]);
  // 内訳の指紋（行の別の欄）: 内訳の書き換え・片方だけの削除を見つける（設計 §6）。両方とも無い行は固定の額の記録。
  const rawPricingFingerprint = patch["pricingFingerprint"];
  const pricingOk =
    rawPricing !== undefined &&
    rawPricingFingerprint === pricingFingerprintOf(patch["quoteId"], rawPricing) &&
    pricingMatches(rawPricing, {
      upstreamOfferAmount: asObject(destination["selectedOffer"])["amount"],
      quoted: destination["quoted"],
      sourceAmount: source["amount"],
      offerAmount: asObject(source["offer"])["amount"],
      approvalDeadlineMs,
    });
  return {
    paymentId,
    quoteId: asString(patch["quoteId"]),
    routeId: asString(patch["routeId"]),
    principalId: asString(patch["principalId"]),
    requestId: asString(patch["requestId"]),
    status: "created",
    source: {
      amount: asString(source["amount"]),
      asset: asString(source["asset"]),
      network: asString(source["network"]),
      offer: source["offer"] as InboundOffer,
      ...(positiveInt(settleWindow) ? { settleWindow } : {}),
      ...(pricingOk ? { pricing: rawPricing as ExactPriceRecord } : {}),
    },
    destination: {
      quoted: asString(destination["quoted"]),
      asset: asString(destination["asset"]),
      network: asString(destination["network"]),
      selectedOffer: destination["selectedOffer"] as DestinationOffer,
      attempt: 0,
      outcome: "none",
    },
    quoteFingerprint: asString(patch["quoteFingerprint"]),
    // **spread ではなく明示的に復元する。** この関数はフィールドを列挙するので、
    // 足し忘れると append 直後に欄が消え、照合が一切効かなくなる（設計 §8.1）。
    ...routeFingerprintOf(patch),
    ...((rawPricing !== undefined || rawPricingFingerprint !== undefined) && !pricingOk ? { pricingInvalid: true } : {}),
    // 動的購入の欄も明示的に復元する（足し忘れると、上流 URL と条件が消えた intent になる）。
    ...dynamicFieldsOf(patch, { requireReservation: options.requireReservation !== false }),
    // 秘匿購入の欄も明示的に復元する（読めない形は `privateInvalid`: 実行しない）。
    ...privateFieldsOf(patch),
    // この口（credential handover）の欄も明示的に復元する（読めない形は `handoverInvalid`: 実行しない）。
    ...handoverFieldsOf(patch),
    approvalDeadlineMs,
    updatedAt: at,
  };
}

/** 1 行を現在の intent に適用する。 */
function reduce(current: Intent, event: string, patch: Patch, at: string): Intent {
  const base = { ...current, updatedAt: at };
  switch (event) {
    case "source_pending":
      return { ...base, status: "source_pending" };
    case "source_settled": {
      const eventId = patch["eventId"];
      // Inbound payer of a private purchase (`docs/witness-facts.md` §2). A malformed value is dropped (the facts read then refuses).
      // 返金先の記録（`docs/refund-design.md` §3.2）: Solana の形は、持ち主を確かめる版（`rv: 2`）の行だけ読む（`settledPayerOf`）。
      const payer = settledPayerOf(patch);
      return {
        ...base,
        status: "source_settled",
        source: { ...current.source, txRef: asString(patch["txRef"]), outcome: "settled", ...(typeof eventId === "string" && eventId !== "" ? { eventId } : {}), ...(payer === undefined ? {} : { payer }) },
      };
    }
    /*
     * 標準入口の credential の結び付け（`docs/x402-standard-entry-design.md` §4.4、§7）。状態は変えない。最初の行が勝つ（2 つ目は上書きしない）。
     * 形が壊れた行は全体を使わない: `digest` の無い結び付きは、以後どの credential とも一致しない（fail closed）。
     */
    case "source_credential_bound": {
      if (current.boundCredential !== undefined) return base;
      const digest = patch["digest"];
      const payer = patch["payer"];
      const validBefore = patch["validBefore"];
      // 3 つの欄が全て読めるときだけ使える結び付け。1 つでも壊れていれば「結び付きあり・照合不能」（空の欄）として残す。
      const usable = typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest) && typeof payer === "string" && /^0x[0-9a-fA-F]{40}$/.test(payer) && positiveInt(validBefore);
      return { ...base, boundCredential: usable ? { digest, payer, validBefore } : {} };
    }
    case "source_failed": {
      const until = patch["mayStillSettleUntil"];
      return {
        ...base,
        status: "source_failed",
        source: { ...current.source, outcome: asString(patch["outcome"], "failed"), ...(positiveInt(until) ? { mayStillSettleUntil: until } : {}), ...(patch["settleStarted"] === false ? { settleStarted: false } : {}) },
        terminalReason: asString(patch["reason"], current.terminalReason ?? ""),
      };
    }
    /*
     * facilitator の release と complete（`docs/subetha-exact-inbound-design.md` §4.3）。状態は変えない: `source_released` は `source_settled` の intent に欄を足す。
     * `source_completed` が来れば `unreported` は消える（後からの成功が優先）。既に release がある intent への二重の `source_released` は上書きしない。
     */
    case "source_released": {
      if (current.source.release !== undefined) return current;
      return { ...base, source: { ...current.source, release: { deliveryKey: asString(patch["deliveryKey"]), txRef: asString(patch["txRef"]), eventId: asString(patch["eventId"]), at } } };
    }
    case "source_completed": {
      const release = current.source.release;
      if (release === undefined) return current;
      const outcome = patch["outcome"] === "delivered" ? "delivered" : "failed";
      const { unreported: _dropped, ...rest } = release;
      return { ...base, source: { ...current.source, release: { ...rest, completed: { outcome, at } } } };
    }
    case "source_complete_unreported": {
      const release = current.source.release;
      if (release === undefined || release.completed !== undefined) return current;
      const outcome = patch["outcome"] === "delivered" ? "delivered" : "failed";
      return { ...base, source: { ...current.source, release: { ...release, unreported: { outcome, reason: asString(patch["reason"], "unavailable"), at } } } };
    }
    case "destination_pending":
      return {
        ...base,
        status: "destination_pending",
        destination: { ...current.destination, attempt: asNumber(patch["attempt"], 1) },
      };
    case "destination_submitted":
      return { ...base, status: "destination_submitted" };
    case "delivered":
      return {
        ...base,
        status: "delivered",
        destination: {
          ...current.destination,
          outcome: "paid",
          ...(asString(patch["txRef"]) === "" ? {} : { txRef: asString(patch["txRef"]) }),
          ...(asString(patch["receiptRef"]) === ""
            ? {}
            : { receiptRef: asString(patch["receiptRef"]) }),
        },
        result: { body: patch["body"], contentType: asString(patch["contentType"]) },
      };
    case "paid_undelivered":
      return {
        ...base,
        status: "paid_undelivered",
        destination: {
          ...current.destination,
          outcome: asString(patch["outcome"], "paid") as DestinationOutcome,
          ...(asString(patch["receiptRef"]) === ""
            ? {}
            : { receiptRef: asString(patch["receiptRef"]) }),
        },
        terminalReason: asString(patch["reason"], "paid_data_unavailable"),
      };
    case "dest_failed":
      return {
        ...base,
        status: "dest_failed",
        destination: {
          ...current.destination,
          outcome: asString(patch["outcome"], "failed") as DestinationOutcome,
        },
        terminalReason: asString(patch["reason"], "destination_failed"),
      };
    case "unknown": {
      const attest = patch["attest"];
      const bundleSha256 = isPlainRecord(attest) ? attest["bundleSha256"] : undefined;
      const until = patch["mayStillSettleUntil"];
      return {
        ...base,
        status: "unknown",
        ...(positiveInt(until) ? { source: { ...current.source, mayStillSettleUntil: until } } : {}),
        destination: {
          ...current.destination,
          outcome: asString(patch["outcome"], current.destination.outcome) as DestinationOutcome,
        },
        terminalReason: asString(patch["reason"], "unknown"),
        // attest の失敗の耐久結果（秘匿購入。同じ bundle の再送に同じ結果を返すため）。
        ...(current.private !== undefined && typeof bundleSha256 === "string"
          ? { private: { ...current.private, attest: { bundleSha256, result: "unknown", reason: asString(patch["reason"], "unknown") } } }
          : {}),
      };
    }
    default:
      // `handover` 欄が読めなかった注文（`handoverInvalid`）への署名の前の記録の行も、受けられない行として扱う。
      if (event === HANDOVER_TEMPO_AUTHORIZATION_EVENT && current.handover === undefined && current.handoverInvalid === true) return inconsistentTempoAuthorizationOf(base);
      return current.handover !== undefined ? reduceHandover(current, current.handover, event, patch, base) : reducePrivate(current, event, patch, base);
  }
}

/**
 * 受けられない `handover_tempo_authorization` の行があった、この口の注文（形が違う・2 行目・予約の前・注文より前・終端の後・x402 の注文）。
 * その行は「署名があるかもしれない」ことの記録なので、fail closed にする（レビュー R-e 1）:
 * - 注文は読めない形にする（`handoverInvalid`: 実行しない。発行の記録も読めなくなる）
 * - 状態は、再生の後の照合（`#resolveInterrupted` の頭）が耐久の `unknown` の行を書いて閉じる
 *   （「未発行」「送っていない」の終端のままにしない。後ろの行が状態を書き換えても、照合は再生が済んでから見る）
 */
function inconsistentTempoAuthorizationOf(base: Intent): Intent {
  const { handover: _unreadable, ...rest } = base;
  return { ...rest, handoverInvalid: true };
}

/**
 * この口の行（`docs/credential-handover-design.md` §8）。`handover` 欄の無い intent には効かない。
 * 状態を変えるのは `handover_issued`（`source_settled` → `credential_issued`）だけ。予約・期限・予算の行は欄を足すだけ。
 */
function reduceHandover(current: Intent, handover: IntentHandover, event: string, patch: Patch, base: Intent): Intent {
  switch (event) {
    case HANDOVER_BUDGET_RESERVED_EVENT: {
      // x402 と読んだ注文（`rail` 無し）の予算の予約は、受信と上流の元本の高々 2 区分で、どちらも x402 で払える network。
      // ガス代の区分がある（3 区分以上）・MPP でしか払えない network（Tempo）の区分がある行は、上流が MPP の注文の予約:
      // 注文の欄と食い違うので、この注文を読めない形にする（返金の区分でも開示でも x402 として扱わない。レビュー R-i M2 の 4・5 回目）。
      // 形を読む前の生の行にも、2 行目以降の行にも掛ける（形の違う区分が 1 つある行・先に別の予約がある行で、検査を素通りさせない）。
      if (handover.rail !== "mpp" && rawBudgetLegsLookMpp(patch)) return inconsistentTempoAuthorizationOf(base);
      const budgetReservation = handover.budgetReservation === undefined ? handoverBudgetLegsOf(patch) : undefined;
      return budgetReservation === undefined ? current : { ...base, handover: { ...handover, budgetReservation } };
    }
    case HANDOVER_RESERVED_EVENT:
      // 形は `#applyRecord` が先に検査済み。最初の行が勝つ。
      if (handover.reservation !== undefined) return current;
      return { ...base, handover: { ...handover, reservation: { orderDigest: asString(patch["orderDigest"]), inboundIdentity: asString(patch["inboundIdentity"]) } } };
    case HANDOVER_TEMPO_AUTHORIZATION_EVENT: {
      // 署名の前の記録（上流が MPP の注文だけ）。受けるのは、予約の後・発行の前の `source_settled` の注文への、形どおりの最初の 1 行で、
      // 行の注文・受信支払いの識別子が予約のものと同じとき。それ以外（形が違う・2 行目・予約の前・x402 の注文）は、この注文を読めない形にする
      // （`handoverInvalid`: 実行しない。署名があるかもしれないので、再起動の照合は `unknown`）。
      const row = handoverTempoAuthorizationRowOf(patch);
      const reservation = handover.reservation;
      const accepted =
        row !== undefined &&
        handover.rail === "mpp" &&
        current.status === "source_settled" &&
        reservation !== undefined &&
        handover.tempoAuthorization === undefined &&
        handover.issuance === undefined &&
        row.orderDigest === reservation.orderDigest &&
        row.inboundIdentity === reservation.inboundIdentity;
      if (!accepted) return inconsistentTempoAuthorizationOf(base);
      return { ...base, handover: { ...handover, tempoAuthorization: row.authorization } };
    }
    case HANDOVER_ISSUED_EVENT: {
      // 予約の後・`source_settled` のままの注文にだけ効く（終端を発行済みに書き換えない）。
      const issuance = handoverIssuanceOf(patch);
      if (issuance === undefined || current.status !== "source_settled" || handover.reservation === undefined || handover.issuance !== undefined) return current;
      // 上流が MPP: 署名の前の記録の行が先に無い発行は成り立たない（鍵は記録の後にだけ呼ぶ）。読めない記録と同じ扱い（終端は `unknown`）。
      if (handover.rail === "mpp" && handover.tempoAuthorization === undefined) return inconsistentTempoAuthorizationOf(base);
      // Router は上流へ払っていない。署名が使われたかは分からない（要件 FR-H16）ので、送信レグは `unknown`。
      return { ...base, status: "credential_issued", destination: { ...current.destination, outcome: "unknown" }, handover: { ...handover, issuance } };
    }
    case HANDOVER_EXPIRED_EVENT:
      return handover.issuance === undefined || handover.expired === true ? current : { ...base, handover: { ...handover, expired: true } };
    default:
      return current;
  }
}

/** 秘匿購入の行（`docs/zktls-router-design.md` §7.1）。`private` 欄の無い intent には効かない。 */
function reducePrivate(current: Intent, event: string, patch: Patch, base: Intent): Intent {
  const priv = current.private;
  if (priv === undefined) {
    // budget レジャー行など intent 状態を持たない行。
    return current;
  }
  switch (event) {
    case "private_issuance_reserved":
    {
      // `proxy` 欄の形と型の整合は `#applyRecord` が先に検査済み（形違いなら起動を止める）。
      const proxy = proxyReservationOf(patch["proxy"]);
      return { ...base, status: "private_issuance_reserved", private: { ...priv, reservation: { intentSha256: asString(patch["intentSha256"]), inboundIdentity: asString(patch["inboundIdentity"]), ...(proxy === undefined || proxy === "malformed" ? {} : { proxy }) } } };
    }
    case "private_released": {
      const expectedRef = patch["expectedRef"];
      return {
        ...base,
        status: "private_released",
        destination: { ...current.destination, outcome: "unknown" },
        private: {
          ...priv,
          issuance: {
            headerName: asString(patch["headerName"]),
            headerSha256: asString(patch["headerSha256"]),
            expiresAtMs: asNumber(patch["expiresAtMs"]),
            ...(typeof expectedRef === "string" && expectedRef !== "" ? { expectedRef } : {}),
            releaseB64: asString(patch["releaseB64"]),
            sessionBy: asNumber(patch["sessionBy"]),
          },
        },
      };
    }
    case "private_handed_over":
      return { ...base, status: "private_awaiting_session", private: { ...priv, handover: { handedOverAtMs: asNumber(patch["handedOverAtMs"]), verifierAddress: asString(patch["verifierAddress"]) } } };
    case "private_recorded": {
      const attestBy = patch["attestBy"];
      const record: NonNullable<IntentPrivate["record"]> = {
        sha256: asString(patch["recordSha256"]),
        bytes: asNumber(patch["recordBytes"]),
        completedAtMs: asNumber(patch["recordCompletedAtMs"]),
        summary: asObject(patch["summary"]),
        ...(typeof attestBy === "number" ? { attestBy } : {}),
        recordAvailableUntil: asNumber(patch["recordAvailableUntil"]),
        ...(patch["recoveredAtRestart"] === true ? { recoveredAtRestart: true } : {}),
        ...(patch["late"] === true ? { late: true } : {}),
      };
      // 終端の後の回収・遅い record の行は状態を変えない（取得の対象を足すだけ）。
      const status: InternalStatus = current.status === "private_awaiting_session" && patch["late"] !== true ? "private_recorded" : current.status;
      return { ...base, status, private: { ...priv, record } };
    }
    case "private_attested": {
      const txRef = asString(patch["txRef"]);
      // 領収は digest だけ（生のヘッダは journal・射影に写さない。原本は認証済みの record）。
      const receiptSha256 = asString(patch["receiptSha256"]);
      return {
        ...base,
        status: "delivered_private",
        destination: { ...current.destination, outcome: "paid", ...(txRef === "" ? {} : { txRef }), ...(/^[0-9a-f]{64}$/.test(receiptSha256) ? { receiptSha256 } : {}) },
        private: { ...priv, attest: { bundleSha256: asString(patch["bundleSha256"]), result: "delivered_private" } },
      };
    }
    case "private_record_expired":
      return priv.record === undefined ? current : { ...base, private: { ...priv, record: { ...priv.record, expired: true } } };
    default:
      return current;
  }
}

/** 既存の `paymentId` / `quoteId` を再利用しようとした（履歴を上書きしない）。 */
export class IntentCollisionError extends Error {
  readonly code = "payment_id_collision";

  constructor(paymentId: string, quoteId: string) {
    super(`intent identity already in use: paymentId=${paymentId} quoteId=${quoteId}`);
    this.name = "IntentCollisionError";
  }
}

/** message の hash（sha256 の小文字 hex 64 文字）。 */
const MESSAGE_HASH_PATTERN = /^[0-9a-f]{64}$/;
/** 署名する message の hash を署名の前に予約する行（送信の設計 §2.5）。intent の状態は変えない。 */
export const MESSAGE_RESERVED_EVENT = "destination_message_reserved";
/** 秘匿購入の発行予約の行（設計 §7.1）。状態を `private_issuance_reserved` に進め、二重一意性の集合に入れる。 */
export const PRIVATE_RESERVED_EVENT = "private_issuance_reserved";
/** この口（credential handover）の行（設計 `docs/credential-handover-design.md` §8）。 */
/** 上流用の署名の記録（`docs/refund-design.md` §4。署名の**前**に書く。状態は変えない）。 */
export const DESTINATION_AUTHORIZATION_EVENT = "destination_authorization";
export const HANDOVER_AUTHORIZATION_EVENT = "handover_authorization";
export const HANDOVER_RESERVED_EVENT = "handover_issuance_reserved";
export const HANDOVER_ISSUED_EVENT = "handover_issued";
/** 上流が MPP の注文の、署名の前の記録（`docs/handover-mpp-upstream-design.md` §5.4）。 */
export const HANDOVER_TEMPO_AUTHORIZATION_EVENT = "handover_tempo_authorization";
export const HANDOVER_EXPIRED_EVENT = "handover_credential_expired";
export const HANDOVER_RECIPIENT_EVENT = "handover_recipient_registered";
/**
 * 受取先の登録の行は購入に結び付かない。journal は空でない `paymentId` を要るので、この固定の鍵で書く
 * （購入の識別子は UUID なので重ならない。再生は鍵に依らず行の種類で拾う）。
 */
export const HANDOVER_RECIPIENT_KEY = "handover:recipient";
/** 未決済の昇格を数える窓（設計 §5.1 の 4: 直近 24 時間）。 */
export const HANDOVER_UNSETTLED_WINDOW_MS = 86_400_000;

/** この口の `created` を、既に注文のある `orderDigest` で書こうとした（1 バイトも書かない）。 */
export class HandoverOrderCollisionError extends Error {
  readonly code = "handover_order_collision";

  constructor() {
    super("handover order digest already has a promoted order");
    this.name = "HandoverOrderCollisionError";
  }
}

/** `orderDigest` → 購入（設計 §4.1）。同じ digest に記録が 2 つあれば `ambiguous`（どちらも引かない）。 */
export type HandoverOrderLookup = { readonly kind: "none" } | { readonly kind: "found"; readonly paymentId: string } | { readonly kind: "ambiguous" };

export interface HandoverRecipient {
  readonly network: string;
  readonly asset: string;
  readonly payTo: string;
}

export interface HandoverIssuedRecord {
  readonly headerName: string;
  readonly headerSha256: string;
  readonly expiresAtMs: number;
  readonly storedBytes: number;
  /** 印のある journal の注文だけ: 公開する credential から計算し直して確かめた、署名した文の digest（`docs/mainnet-public-i1-design.md` §2.4）。 */
  readonly signingDigest?: string;
}

/** 再生した行から導く、この口の注文の状態（設計 §8 の表の左の列。保管のファイルとの照合は呼び出し側）。 */
export interface HandoverIntentState {
  readonly paymentId: string;
  readonly status: InternalStatus;
  readonly terminalReason?: string;
  /** `handover` 欄が読めなかった（`handoverInvalid`）。 */
  readonly invalid: boolean;
  readonly orderDigest?: string;
  /** `source_credential_bound` の行がある。 */
  readonly bound: boolean;
  /** `source_settled` の行がある。 */
  readonly settled: boolean;
  /** `handover_issuance_reserved` の行がある。 */
  readonly reservedIssuance: boolean;
  /** `handover_tempo_authorization` の行がある（上流が MPP の注文の、署名の前の記録。形の違う行も数える）。行が無ければ欄も無い（今の一覧は変えない）。 */
  readonly tempoAuthorized?: true;
  /** `handover_issued` の行がある（状態は `credential_issued`）。 */
  readonly issued: boolean;
  /** `handover_credential_expired` の行がある。 */
  readonly expiredRow: boolean;
  readonly expiresAtMs?: number;
  readonly headerSha256?: string;
  readonly storedBytes?: number;
}

function recipientKey(network: string, asset: string, payTo: string): string {
  // EVM の address は大文字小文字を区別しない（`isHandoverRecipientDedicated` と同じ比べ方）。
  return `${network}\u0000${asset.toLowerCase()}\u0000${payTo.toLowerCase()}`;
}

/** 返金の保留に入った受信の支払いの購入に、送信の開始（`destination_pending`）を書こうとした（1 バイトも書かない。`docs/refund-design.md` §6.3）。 */
export class RefundHoldError extends Error {
  readonly code = "refund_hold";

  constructor() {
    super("the inbound payment of this purchase is on refund hold");
    this.name = "RefundHoldError";
  }
}

/** 返金の一覧の 1 件（`docs/refund-design.md` §7・§8）。受信の支払いごと。鍵を作れない購入は 1 件ずつ。 */
export interface RefundCandidate {
  readonly inboundKey?: string;
  /** その受信の支払いを参照する購入。申告だけの支払いは空。 */
  readonly paymentIds: readonly string[];
  readonly class: RefundClass;
  readonly notes: readonly RefundClassNote[];
  readonly network: string;
  readonly asset: string;
  /** 受信の額（base units）。申告だけの支払いには無い（チェーンで確かめる）。 */
  readonly amount?: string;
  readonly payTo: string;
  /** 記録した返金先（兄弟の全員で 1 つに決まる時だけ）。 */
  readonly payer?: string;
  /** 最初の settle の行の時刻。 */
  readonly settledAt?: string;
  /** 申告の行の時刻（申告だけの支払い）。 */
  readonly claimedAt?: string;
  /** `source_pending` の行の時刻（受信の settle の結果が不明の購入）。 */
  readonly pendingAt?: string;
  readonly refund?: { readonly refundId: string; readonly state: RefundState; readonly txRef?: string };
}

/** 返金の判定に、store の外から渡す値（`docs/refund-design.md` §6.2。設定は core が持つ）。 */
export interface RefundEnv {
  readonly policy: "none" | "manual";
  /** その購入の受信のレール（設定から引けた時だけ）。 */
  readonly sourceRailOf: (intent: Intent) => string | undefined;
  /** 今の設定の受取先（§6.2b）。journal の `created` の行の受取先は store が足す。 */
  readonly recipients: readonly RefundRecipient[];
  /** 設定にある署名を返す形の受取先（設計 §7.2）。印のある journal の判定だけが使う（testnet の判定は今までどおり）。 */
  readonly handoverRecipients?: readonly RefundRecipient[];
  /** 決定的な id（試験）。 */
  readonly nextRefundId?: () => string;
}

export type RefundStepResult = { readonly ok: true; readonly refund: RefundRecord } | { readonly ok: false; readonly code: "not_found" | "wrong_state" | "payer_unverified" | "mpp_handover_reserved" | "unavailable" | RefundRefusal };

/** 予定の記録から、判定の要求を作り直す（印のある journal の署名の許し）。申告だけの予定は購入を省く。 */
function refundRequestOf(record: RefundRecord): RefundPlanRequest {
  const claim = record.paymentId === claimPaymentIdOf(record.inboundKey);
  return { inboundKey: record.inboundKey, ...(claim ? {} : { paymentId: record.paymentId }), to: record.to, amount: record.amount, asset: record.asset, network: record.network, reason: record.reason, evidence: record.evidence };
}

/** 署名の許しの時の判定が、予定の行と同じ返金か（購入・宛先・額・資産・受信の根拠・対象・`authKey` の集合）。anchor は読み直すので比べない。 */
function sameMarkedRefund(record: RefundRecord, plan: RefundPlan, observed: RefundObserved): boolean {
  const { observed: recorded } = record;
  return (
    recorded !== undefined &&
    record.paymentId === plan.paymentId &&
    record.inboundKey === plan.inboundKey &&
    record.to === plan.to &&
    record.amount === plan.amount &&
    record.asset === plan.asset &&
    record.network === plan.network &&
    stableJson(record.evidence) === stableJson(plan.evidence) &&
    recorded.authKey === observed.authKey &&
    recorded.logIndex === observed.logIndex &&
    stableJson(recorded.authKeys) === stableJson(observed.authKeys)
  );
}

/** 購入の受取先（受信の `network`・`asset`・発行した offer の `payTo`）。 */
function recipientOfIntent(intent: Intent): RefundRecipient {
  const payTo: unknown = (intent.source.offer as { payTo?: unknown } | undefined)?.payTo;
  return { network: intent.source.network, asset: intent.source.asset, payTo: typeof payTo === "string" ? payTo : "" };
}

const AMBIGUOUS = Symbol("ambiguous");

/** 再起動時の秘匿購入の途中状態 → `unknown` の理由（設計 §7.1 の「再起動」列）。 */
const PRIVATE_INTERRUPTED_REASONS: Partial<Record<InternalStatus, string>> = {
  private_issuance_reserved: "interrupted_before_release",
  private_released: "interrupted_before_handover",
  private_awaiting_session: "interrupted_after_release",
  private_recorded: "interrupted_after_release",
};

/**
 * 印のある journal の行を、記録の全体の reducer（`reduceMarkedRow`）が受けない（`docs/mainnet-public-i1-design.md` §2.4、タスク P-T4b）。
 * 走っている間は 1 バイトも書かずに断り、再生では起動しない（行を飛ばさない）。文に値は出さない（理由と行の名前だけ）。
 */
/** 期限のある行を、列の順が来た時に境を過ぎていたので書かなかった（1 バイトも書いていない。設計 §3）。文は行の名前だけ。 */
export class StageDeadlineError extends Error {
  readonly code = "stage_deadline";
  constructor(event: string) {
    super(`row not written: its stage deadline passed before the write started (${/^[a-z_@]{1,64}$/.test(event) ? event : "unlisted event"})`);
    this.name = "StageDeadlineError";
  }
}

export class MarkedRowRefusedError extends Error {
  readonly code = "marked_row_refused";
  readonly violation: MarkedViolation;
  readonly event: string;
  /** 拒んだ行の連番（再生では journal の行、追記では書こうとした行。行の中身は持たない）。 */
  readonly seq: number;

  constructor(violation: MarkedViolation, event: string, seq: number) {
    super(`marked journal row refused (${violation}) at seq ${String(seq)}: ${/^[a-z_@]{1,64}$/.test(event) ? event : "unlisted event"}`);
    this.name = "MarkedRowRefusedError";
    this.violation = violation;
    this.event = event;
    this.seq = seq;
  }
}

/**
 * 印のある journal の生きた追記を、署名者の入れ替えの決まりで断った（タスク P-T4c）: 行が結び付く署名者が、今の設定の署名者と違う（または、今の設定の
 * 署名者を store に置いていない）。1 バイトも書いていない。文に値は出さない。
 */
export class OutboundSignerChangedError extends Error {
  readonly code = "outbound_signer_changed";

  constructor() {
    super("the order is bound to an outbound signer other than the live one");
    this.name = "OutboundSignerChangedError";
  }
}

/**
 * 印のある journal の行を、store の既存の reducer に渡す形に直す（印のある journal だけ。testnet の行は通らない）:
 * - `created`: 印（`handover.evidence`）と署名者（`handover.outboundSigner`）は記録の reducer が確かめた。この口の欄の既存の読み取り（鍵の集合が
 *   ちょうど決まっている）には渡さない。
 * - `source_credential_bound`: 秒の時刻は 10 進の文字列。既存の欄（`boundCredential.validBefore`）は number なので、安全な整数に収まることを確かめて変換する
 *   （収まらない行は記録の reducer が先に `time_out_of_range` で拒む。ここは数値の境界の検査つきの変換で、収まらなければ不変条件の破れとして投げる: 丸めない）。
 */
export function markedIntentPatchOf(event: string, patch: Patch): Patch {
  if (event === "created" && isPlainRecord(patch["handover"])) {
    const { evidence: _mark, outboundSigner: _signer, ...handover } = patch["handover"];
    return { ...patch, handover };
  }
  if (event === "source_credential_bound") {
    const validBefore = decimalSecondsToSafeNumber(patch["validBefore"]);
    if (validBefore === undefined) throw new Error("marked journal: validBefore is not a decimal string within the safe integer range");
    return { ...patch, validBefore };
  }
  return patch;
}

/**
 * 止まっている（`IntentStore.markedHalted`）のに停止の行が無い間（見たばかりでまだ行になっていない・行に書けなかった停止）に、生きた追記で拒む行と、
 * その理由（停止の行がある時に reducer が返すのと同じ理由。停止の行が効いている時は reducer だけが拒む。`reduceMarkedRow` の、停止を見る行の全て: 決済の述語の 3 行と、発行の述語の 3 行）。
 */
const UNRECORDED_HALT_STOPS: ReadonlyMap<string, MarkedViolation> = new Map([
  [SOURCE_CREDENTIAL_BOUND_EVENT, "settlement_blocked"],
  ["source_pending", "settlement_blocked"],
  [HANDOVER_BUDGET_RESERVED_EVENT, "settlement_blocked"],
  ["source_settled", "issuance_blocked"],
  [HANDOVER_RESERVED_EVENT, "issuance_blocked"],
  [HANDOVER_AUTHORIZATION_EVENT, "issuance_blocked"],
]);

/**
 * 印のある journal の配備の、未払いの注文の控えの行（昇格の時の `created` 行そのもの）を読む（タスク P-T5b）。印（`handover.evidence = 1`）と署名者
 * （`handover.outboundSigner`。正しいアドレス）の両方がある行だけを、この口の既存の読み取りに渡す。どちらかが欠ければ読めない注文（`handoverInvalid`）。
 * 昇格の時の `created` の追記は、記録の reducer と署名者の入れ替えの決まりが、同じ 2 つの欄をもう一度確かめる。
 */
export function markedUnpaidHandoverFieldsOf(patch: Patch): { readonly handover?: IntentHandover; readonly handoverInvalid?: boolean } {
  const raw = patch["handover"];
  if (!isPlainRecord(raw) || raw["evidence"] !== 1 || outboundSignerOfCreated(patch) === undefined) return { handoverInvalid: true };
  const fields = handoverFieldsOf(markedIntentPatchOf("created", patch));
  // 選んだ上流の offer の指紋を計算し直して照らす（設計 §7.2。昇格した `created` の読み方 `markedCreatedFactsOf` と同じ 1 つの関数）。
  if (fields.handover !== undefined && !markedQuoteFingerprintHolds(patch, fields.handover)) return { handoverInvalid: true };
  return fields;
}

/**
 * 印のある journal の注文の `quoteFingerprint` が、記録した上流の offer（`handover.upstreamOffer`。`destination.selectedOffer` と同じことは
 * `handoverFieldsOf` が確かめる）から計算し直した値と同じか（設計 §7.2、タスク P-T5d）。未払いの控えの読み方と、昇格した `created` の読み方の
 * 両方がこの 1 つの関数を使う。合わない記録は読めない注文（offer を変えたのに指紋が同じ、を拒む）。
 */
function markedQuoteFingerprintHolds(patch: Patch, handover: IntentHandover): boolean {
  return typeof patch["quoteFingerprint"] === "string" && patch["quoteFingerprint"] === fingerprintOf(handover.upstreamOffer);
}

/** store の、行から作る状態の写し（印のある journal の追記の遷移が作り、行を書けた後に公開する）。 */
interface StoreRowState {
  readonly marked: MarkedLedger | undefined;
  readonly maps: readonly Map<string, unknown>[];
  readonly sets: readonly Set<string>[];
  readonly inboundIndex: Map<string, Set<string>>;
  readonly claimTimes: readonly number[];
}

/**
 * 印のある journal を、行の中身の検査つきで開く（本番の道。`openMainnetJournal` に、記録の全体の遷移の再生を `beforeRecovery` として渡す）。
 * 控えを進める回復の書き込みの前に、全ての行を store の 1 行の遷移に通し、受けられない行があれば 1 バイトも書かずに拒む。
 * `IntentStore.load` は、この関数で開いた印のある journal だけを受ける。
 * `approvedLimits` を渡せば（配備の合成）、同じ時点で、読み込んだ行の全てに承認の上限を当て直す（`setMarkedLimits` と同じ判定。タスク P-T8）:
 * 収まらなければ、回復の行を 1 行も書かずに `MarkedBudgetRefusedError` で起動しない。
 */
export async function openCheckedMainnetJournal(options: Omit<OpenMainnetJournalOptions, "beforeRecovery"> & { readonly approvedLimits?: ApprovedHandoverLimits }): Promise<MainnetJournal> {
  const { approvedLimits, ...journalOptions } = options;
  const journal = await openMainnetJournal({
    ...journalOptions,
    beforeRecovery: (records) => {
      const replayed = IntentStore.replayMarked(records);
      if (approvedLimits !== undefined) replayed.setMarkedLimits(approvedLimits);
      // 前提の崩れを見た跡があるのに、停止の行が効いていない（止める行も停止の印も残せなかった配備）: 印と同じに、起動しない。解くのは運用者だけ。
      if (markedUnrecordedHaltOf(records)) {
        throw new MainnetJournalRefusedError("halt_unrecorded", "the journal records an order stopped by a broken evidence assumption, but no deployment halt is in effect. The Router does not start until an operator verifies the deployment and records the halt and its release");
      }
    },
  });
  CHECKED_JOURNALS.add(journal);
  return journal;
}

/**
 * store の遷移で行を確かめて開いた journal（この module の中だけが足せる。呼ぶ側が渡す callback では足せない: 何もしない callback を渡して
 * `openMainnetJournal` で開いた journal は、ここに入らない）。`IntentStore.load` は、ここに入った印のある journal だけを受ける。
 */
const CHECKED_JOURNALS = new WeakSet<MainnetJournal>();

/** 印のある `created` の行から、記録の reducer が照らす注文の値を読む（この口の注文として読めなければ `undefined`）。 */
function markedCreatedFactsOf(paymentId: string, patch: Patch): MarkedCreatedFacts | undefined {
  const intent = intentFromCreated(paymentId, "", markedIntentPatchOf("created", patch));
  const handover = intent.handover;
  const offer = intent.source.offer as { payTo?: unknown; network?: unknown; asset?: unknown; amount?: unknown } | undefined;
  const payTo = offer?.payTo;
  if (handover === undefined || intent.handoverInvalid === true || typeof payTo !== "string") return undefined;
  if (typeof offer?.network !== "string" || typeof offer.asset !== "string" || typeof offer.amount !== "string") return undefined;
  if (!markedQuoteFingerprintHolds(patch, handover)) return undefined;
  return Object.freeze({
    orderDigest: handover.orderDigest,
    network: intent.source.network,
    asset: intent.source.asset.toLowerCase(),
    amount: intent.source.amount,
    offer: Object.freeze({ network: offer.network, asset: offer.asset.toLowerCase(), amount: offer.amount }),
    payTo: payTo.toLowerCase(),
    upstreamAmount: handover.pricing.upstreamAmount,
    converted: handover.pricing.converted,
    fee: handover.pricing.fee,
    upstream: markedUpstreamFactsOf(handover.upstreamOffer),
  });
}

/** 記録した注文の額（`created` の事実）が承認の上限に収まらない理由。収まれば `undefined`（式は `approvedOrderAmountsRefusalOf` の 1 つ）。 */
function markedOrderAmountsRefusalOf(limits: ApprovedHandoverLimits, created: MarkedCreatedFacts): string | undefined {
  return approvedOrderAmountsRefusalOf(limits, { upstreamAmount: created.upstreamAmount, converted: created.converted, fee: created.fee, total: created.amount });
}

/**
 * 記録した上流の offer から、署名する文と照らす値を読む（アドレスは小文字にする: 文の側は小文字の形だけを受ける）。ここは値を写すだけで、形は確かめない:
 * 文字列でない欄は `undefined`（文の側の値は必ず文字列で、形は digest の計算が確かめるので、`undefined` や形の違う値とは同じにならない = その注文の
 * 署名の前の記録は受けない）。
 */
function markedUpstreamFactsOf(offer: DestinationOffer): MarkedUpstreamFacts {
  const raw = offer as unknown as Readonly<Record<string, unknown>>;
  const extra = isPlainRecord(raw["extra"]) ? raw["extra"] : {};
  const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
  return Object.freeze({
    network: text(raw["network"]),
    asset: text(raw["asset"])?.toLowerCase(),
    payTo: text(raw["payTo"])?.toLowerCase(),
    amount: text(raw["amount"]),
    name: text(extra["name"]),
    version: text(extra["version"]),
  });
}

export class IntentStore {
  readonly #journal: Journal;
  /**
   * 印のある journal の記録（`reduceMarkedRow` が返した値だけ。testnet の journal では `undefined`）。全ての行（再生・追記・再起動の照合）が
   * 1 行の遷移（`#applyRow`）を通り、この値は reducer の結果でだけ変わる。
   */
  #marked: MarkedLedger | undefined;
  readonly #intents = new Map<string, Intent>();
  readonly #quoteToPayment = new Map<string, string>();
  readonly #requestToQuote = new Map<string, string>();
  /** 予約済みの message の hash（journal から復元。永続）。 */
  readonly #messageHashes = new Set<string>();
  /**
   * 受信で消費した署名（`source_settled` の行の `txRef`。journal から復元、append でも足す。永続）。MPP Solana 受信の replay の防御の層
   * （`docs/mpp-solana-design.md` §2.3、要件 SR-M2）。記録そのものは `source_settled` の行で、別の行は書かない。
   */
  readonly #settledSourceTxRefs = new Set<string>();
  /**
   * 秘匿購入の発行予約（`private_issuance_reserved` の行から復元・追記で更新。永続。要件 FR-Z06）: 1 つの intent に発行は高々 1 回、
   * 1 つの受信支払い（レール・network・txRef・イベント id）が資金源になる発行は高々 1 回。成否不明の予約も消費済みのまま。
   */
  readonly #issuedIntents = new Set<string>();
  /** 発行の資金源として消費済みの受信支払い。**秘匿購入とこの口（credential handover）の予約が共有する**（入口をまたいでも 1 回。要件 FR-H9 (b)）。 */
  readonly #consumedInbound = new Set<string>();
  /** この口の発行予約（`handover_issuance_reserved` の行から復元・追記で更新。永続。要件 FR-H9 (a)）: 1 つの注文に発行は高々 1 回。 */
  readonly #issuedOrders = new Set<string>();
  /** 発行予約の行のある購入（再起動の帰結と一覧のため）。 */
  readonly #handoverReserved = new Set<string>();
  /** 行 `handover_tempo_authorization` のある購入（形が違う行も数える）。 */
  readonly #handoverTempoAuthorized = new Set<string>();
  /** この口の購入（`handover` 欄のある `created`）→ 行の時刻（ms。読めなければ NaN）。 */
  readonly #handoverCreatedAt = new Map<string, number>();
  /** `source_settled` に至ったこの口の購入。 */
  readonly #handoverSettled = new Set<string>();
  /** `orderDigest` → 購入（2 つ目が現れたら曖昧）。 */
  readonly #handoverOrders = new Map<string, string | typeof AMBIGUOUS>();
  /** 登録済みの（今または過去の）この口の受取先（設計 §5.3）。 */
  readonly #handoverRecipients = new Map<string, HandoverRecipient>();
  /** 受信の支払いの鍵 → それを参照する `paymentId`（`docs/refund-design.md` §2。`source_settled` の行から復元・追記で更新）。 */
  readonly #inboundIndex = new Map<string, Set<string>>();
  /** 最初の `source_settled` の行の時刻（一覧の「支払いからの日数」に使う）。 */
  readonly #settledAt = new Map<string, string>();
  /** 最初の `source_pending` の行の時刻（受信の settle に進んだ購入。settle の結果が不明のまま終わったものを一覧に出すため）。 */
  readonly #sourcePendingAt = new Map<string, string>();
  /** 返金の記録（同 §6.1。`refundId` → 今の状態）と、保留に入っている受信の支払い（取り消されていない予定・送金済み。§6.3）。 */
  readonly #refunds = new Map<string, RefundRecord>();
  readonly #refundHolds = new Set<string>();
  /**
   * 印のある journal の返金の集合の保留（設計 §2.6、タスク P-T5d）: 保留の鍵（`tx:<inboundKey>`・`auth:<authKey>`）→ 持っている予定の `refundId`。
   * 予定の行の `observed`（取引の hash と `authKey` の集合）から作り、署名の前に取り消した予定（`why: unsigned`）だけが放す。署名の許しの後は、取り消しても
   * 放さない（返金の送金は Router の外: 送っていないことを Router は確かめられないので、2 つ目の署名を許さない。1 つの取引につき返金は 1 回）。
   */
  readonly #markedRefundHolds = new Map<string, string>();
  /** 予定ごとに置いた保留の鍵（予定の行の時点のつながる組の全ての鍵。署名の前の取り消しが同じ鍵を放す）。 */
  readonly #markedRefundHoldKeys = new Map<string, readonly string[]>();
  /** settle 済みで、取引の参照から `inboundKey` を作れなかった購入（申告だけの返金の判定が見る）。 */
  readonly #unindexedSettled = new Set<string>();
  /** MPP の申告（同 §5。受信の支払いの鍵 → 最初の 1 行）と、その行の時刻（量の上限を数える）。 */
  readonly #claims = new Map<string, RecordedInboundClaim>();
  readonly #claimTimes: number[] = [];
  /** 購入ごとの、返金の判定に使う事実（同 §4.3。行から復元・追記で更新）。 */
  readonly #facts = new Map<string, PurchaseFacts>();
  /** 追記の直列化（同一性検査 → append → 反映を不可分にする）。 */
  #queue: Promise<void> = Promise.resolve();
  /** 今の設定の署名者（印のある journal の生きた追記の決まりに使う。行からは作らない: 再生では使わない）。 */
  #liveOutboundSigner: string | undefined;
  /**
   * 配備の承認の上限（印のある journal だけ。承認の式 `approvedHandoverLimitsOf` で計算した値。`setMarkedLimits` で 1 度だけ置く。タスク P-T8）。
   * 置いていない印のある store は、注文の行（`created`）も予算の予約の行も 1 行も書かない。数は行からだけ（記録の `reservations`）。
   */
  #markedLimits: ApprovedHandoverLimits | undefined;
  /** 見た停止の柵（`raiseHaltBarrier`。このプロセスの間だけ。行からは作らない: 再生では使わない。下ろす口は無い）。 */
  #haltBarrier = false;
  /**
   * 回復の柵のもと: 起動（`load`）で読み込んだ行の終わりの `recoveryCandidates`（**行だけから決まる**。読み込みの終わりに 1 度だけ決める）。前のプロセスが
   * 落ちた時に、証拠の確かめ（購入の確かめ・取り込みの見直し）が走っていたかもしれない注文。落ちた確かめが前提の崩れ（X）を見ていたかもしれない。
   * このプロセスが自分で始めた確かめの注文は入らない。
   */
  #recoveryAtLoad: ReadonlyMap<string, "settlement" | "inclusion" | "witness"> = new Map();
  /**
   * `#recoveryAtLoad` のうち、このプロセスで取り込みの見直し（`inclusion`）か見届けの観測（`witness`）が済んだ注文（「変わらない」は行を書かないので、
   * プロセスの記憶に持つ。再起動でやり直す）。
   */
  readonly #rechecked = new Set<string>();
  /** 今、確かめ直しの操作（`runObservationRecovery`）が持っている注文。柵のもとの注文の行は、持ち主だけが書ける。 */
  #recoveryOwner: { readonly paymentId: string; readonly token: object } | undefined;

  private constructor(journal: Journal, marked = false) {
    this.#journal = journal;
    this.#marked = marked ? emptyMarkedLedger() : undefined;
    const backing = this.#settledSourceTxRefs;
    const view: ReadonlySet<string> = Object.freeze({
      has: (value: string): boolean => backing.has(value),
      get size(): number {
        return backing.size;
      },
      forEach: (callback: (value: string, value2: string, set: ReadonlySet<string>) => void, thisArg?: unknown): void => {
        for (const value of backing) callback.call(thisArg, value, value, view);
      },
      entries: () => backing.entries(),
      keys: () => backing.keys(),
      values: () => backing.values(),
      [Symbol.iterator]: () => backing.values(),
    }) as unknown as ReadonlySet<string>;
    this.#settledSourceTxRefsView = view;
  }

  /**
   * 行を読むだけの写し（運用者の道具の `list` 用。`docs/refund-design.md` §7.2）。journal を開かず、排他も取らず、1 バイトも書かない。
   * 途中で止まった購入を `unknown` に確定しない（Router が動いている最中かもしれない）ので、一覧では「進行中」に出る。追記は全て失敗する。
   */
  static replayReadOnly(records: readonly JournalRecord[]): IntentStore {
    const frozen = [...records];
    const readOnly = {
      get records(): readonly JournalRecord[] {
        return frozen;
      },
      append: () => Promise.reject(new Error("read-only replay: nothing is written")),
    };
    const store = new IntentStore(readOnly as unknown as Journal);
    for (const record of frozen) store.#applyRecord(record.paymentId, record.event, record.patch, record.at);
    return store;
  }

  /**
   * 印のある journal の行の列を、記録の全体の reducer を通して読むだけの写し（1 バイトも書かない。追記は全て失敗する）。受けられない行があれば
   * `MarkedRowRefusedError` を投げる。起動（`load`）の再生と同じ道（`#applyRow`）で、journal を開く時の回復の書き込みの前の検査
   * （`openMainnetJournal` の `beforeRecovery`）と試験が使う。
   */
  static replayMarked(records: readonly JournalRecord[]): IntentStore {
    const frozen = [...records];
    const readOnly = {
      get records(): readonly JournalRecord[] {
        return frozen;
      },
      append: () => Promise.reject(new Error("read-only replay: nothing is written")),
    };
    const store = new IntentStore(readOnly as unknown as Journal, true);
    for (const record of frozen) store.#applyRow(record);
    return store;
  }

  static async load(journal: Journal): Promise<IntentStore> {
    // 印のある journal は、行の中身を確かめて開いたものだけ（`openCheckedMainnetJournal`。確かめずに開くと、受けられない行の上で控えを進めうる）。
    if (isMainnetJournal(journal) && !CHECKED_JOURNALS.has(journal)) throw new Error("a marked journal must be opened with the row check (openCheckedMainnetJournal)");
    const store = new IntentStore(journal, isMainnetJournal(journal));
    // 印のある journal: 全ての行を 1 行の遷移に通してから（受けられない行があれば、ここで投げて 1 行も書かない）、再起動の照合の行を書く。
    for (const record of journal.records) {
      store.#applyRow(record);
    }
    // 再起動の照合の行（`paid_undelivered`・`unknown`）を先に書く: 照合は確かめの途中の注文を閉じず（`isInterrupted` に `source_acknowledged` は無い）、
    // 決着も書かないので、柵のもと（`recoveryCandidates`）は照合の前でも後でも同じ。先に書くのは、柵のもとの注文の行を、後では確かめ直しだけが書けるため。
    await store.#resolveInterrupted();
    // 起動の読み込みの終わりに 1 度だけ。読むだけの写し（`replayMarked`）には掛けない（写しは行だけ: 停止の柵・今の署名者と同じ扱い。
    // 写しの `recoveryCandidates` が、同じ行の列から起動した store の柵のもとと同じ: 試験が境で比べる）。
    store.#recoveryAtLoad = store.#recoveryKindsOfRows();
    return store;
  }

  /**
   * **行だけから**: プロセスが今落ちたら、証拠の確かめの途中だったかもしれない注文（journal に現れた順）。起動（`load`）は、読み込んだ行の終わりの
   * この組を、回復の柵のもとにする。動いている store でも、同じ行の列を読んだ写し（`replayMarked`）でも、同じ答え。印のある journal でなければ空。
   * - (a) 受け付けの行（`source_acknowledged`）の後、確かめの結果の行（`source_settled`・`unknown`）がまだ無い注文（購入の確かめの途中）。
   * - (b) `source_settled` があり、決着（`source_reconciled`）がまだ無い注文（外れ・付け替えの途中を含む）: 取り込みの見直し（`recheckInclusion`）の
   *   対象そのもの。見直しは、始める前に行を書かないので、落ちた時に走っていたかは行から分からない。よって全てを数える。発行済み・未発行で
   *   終わった注文も入る（その注文の発行は懸かっていないが、見直しが見たかもしれない崩れは配備の全体に掛かる）。
   *   閉じた注文を別に除く必要は無い: `source_settled` のある注文を閉じる行は、発行しない決着の後にだけ書ける（決着で既に外れている）。
   * - (c) 見届け（P-T5c）が観測する注文: 束縛の行があり、決着（`source_reconciled`）がまだ無い注文（束縛だけ・決済中・拒まれた・`unknown`・
   *   決着の無いまま閉じた・格上げ中）。見届けの観測（確定の anchor の状態の読み取り・候補の観測）は行を書く前に崩れを見うるので、(b) と同じく全てを数える。
   * **大きさ**: (b) は、決済から決着（確定の確かめ。見届け P-T5c が書く）までの間の注文の数。見届けが決着を書くまでは、決済した全ての注文が残る。
   * (c) は、束縛から決着までの全ての注文（格上げ中の注文は運用者が解くまで残る）。**可用性の代価**: 束縛して放棄された注文も、再起動の後に見届けが
   * 1 度観測し終えるまで柵を立てたままにする（起動の確かめ直しが、期限の前でも 1 度だけ状態を読む）。
   */
  get recoveryCandidates(): readonly string[] {
    return [...this.#recoveryKindsOfRows().keys()];
  }

  /**
   * 回復の柵のもとの全体（(a)・(b)・(c)）と、それぞれの確かめの種類を作る唯一の関数（行だけから）。(a) `settlement`（購入の確かめ）、
   * (b) `inclusion`（取り込みの見直し）、(c) の残り `witness`（見届けの観測）。1 つの注文は、上から最初に合った 1 つの種類だけを持つ。
   */
  #recoveryKindsOfRows(): ReadonlyMap<string, "settlement" | "inclusion" | "witness"> {
    const kinds = new Map<string, "settlement" | "inclusion" | "witness">();
    if (this.#marked === undefined) return kinds;
    for (const [paymentId, order] of this.#marked.orders) {
      if (this.#intents.get(paymentId)?.status === "source_acknowledged") kinds.set(paymentId, "settlement");
      else if (order.rows.includes("source_settled") && order.reconciled === undefined) kinds.set(paymentId, "inclusion");
      else if (order.bound !== undefined && order.reconciled === undefined) kinds.set(paymentId, "witness");
    }
    return kinds;
  }

  /**
   * 1 行の遷移（再生・追記・再起動の照合の唯一の入口）。testnet の journal は今までどおり `#applyRecord` だけ。
   * 印のある journal: 記録の reducer（`reduceMarkedRow`: 鎖・欄・述語・停止・消費・別名・注文の digest）と、store の既存の行の検査・索引の更新
   * （`#applyRecord`: 返金・受取先・署名の記録・保管の記録の形など）と、印のある journal だけの状態（`source_acknowledged`・`closed`）を、1 つの遷移として
   * 当てはめる。どこかで投げたら、その行は受けない（再生は起動しない。追記は `#stagedTransition` が元の状態に戻して、1 バイトも書かない）。
   */
  #applyRow(record: JournalRecord): void {
    if (this.#marked === undefined) {
      this.#applyRecord(record.paymentId, record.event, record.patch, record.at);
      return;
    }
    const step = reduceMarkedRow(this.#marked, record, this.#markedContextOf(record));
    if (!step.ok) throw new MarkedRowRefusedError(step.violation, record.event, record.seq);
    this.#applyRecord(record.paymentId, record.event, markedIntentPatchOf(record.event, record.patch), record.at);
    if (record.event === SOURCE_ACKNOWLEDGED_EVENT || record.event === HANDOVER_CLOSED_EVENT) {
      // 印のある journal だけの状態: 受け付けた・確かめる前（`source_acknowledged`）、閉じて終わった注文（`closed`。終端）。鎖の検査は上の reducer が済ませた。
      const intent = this.#intents.get(record.paymentId)!;
      this.#intents.set(record.paymentId, { ...intent, status: record.event === HANDOVER_CLOSED_EVENT ? "closed" : "source_acknowledged", updatedAt: record.at });
    }
    if (record.event === SOURCE_RECONCILED_EVENT && record.patch["outcome"] === "paid_finalized") this.#indexPaidFinalized(record);
    this.#marked = step.ledger;
  }

  /**
   * `paid_finalized` の決着の行は返金の事実を作る（設計 §2.4。タスク P-T5c）。**この 1 か所だけ**が、再生と追記の両方で同じ行から作る（行は 1 度だけ:
   * reducer の鎖。よって事実も 1 度だけ）。事実は行と束縛の行から導く（行に欄を足さない: 記録 §3 の欄の表のまま）: network は注文の受信の値、
   * 取り込みの hash は行の `inclusion.txRef`、払った者・`authKey`・受取先・額は束縛の行（`markedOrderOf(...).bound`）。
   * 返金の索引（`#inboundIndex`）と候補の一覧（`#settledAt` の組）に入れる。発行の道には入らない（発行の述語が `reconciled_paid_finalized` で止める）。
   * 版の印（`rv`）は `source_settled rv:3` の行と同じ扱い（`isRefundRecordVersion` の印のある journal の版 = 3。P-T5d: 版 3 は旧い例外の道に入らない）。
   */
  #indexPaidFinalized(record: JournalRecord): void {
    const inclusion = record.patch["inclusion"];
    const txRef = inclusion !== null && typeof inclusion === "object" ? (inclusion as Record<string, unknown>)["txRef"] : undefined;
    const network = this.#intents.get(record.paymentId)?.source.network;
    if (!this.#settledAt.has(record.paymentId)) this.#settledAt.set(record.paymentId, record.at);
    const facts = this.#facts.get(record.paymentId);
    if (facts !== undefined && facts.inboundKey !== undefined) return;
    const inboundKey = settledInboundKeyOf(network, txRef);
    this.#patchFacts(record.paymentId, { ...(facts === undefined ? { rv: isRefundRecordVersion(EVIDENCE_RECORD_VERSION, true) } : {}), ...(inboundKey === undefined ? {} : { inboundKey }) });
    if (inboundKey !== undefined) this.#indexInbound(inboundKey, record.paymentId);
    else this.#unindexedSettled.add(record.paymentId);
  }

  /**
   * 買い手に見せる受信レグの状態（印のある journal の注文だけ。記録 §6 の表の 1 つの関数 `sourceDisclosureOf`）。行だけから作る（停止・回復の柵は使わない）。
   * 印のある journal の注文でなければ `undefined`。
   */
  sourceDisclosureFor(paymentId: string): SourceDisclosure | undefined {
    // 述語の入力は発行・決済の述語と同じ `#markedFactsOf`（見せ方が使う欄は行だけから決まる欄）。
    const facts = this.#markedFactsOf(paymentId);
    return facts === undefined ? undefined : sourceDisclosureOf(facts);
  }

  /** 買い手に見せる写しの材料（印のある journal の注文だけ）: 表の状態と、今の取り込みの取引（付け替えの後は新しい取引）。行だけから。 */
  markedViewFactsFor(paymentId: string): { readonly disclosure: SourceDisclosure; readonly currentTxRef?: string } | undefined {
    const disclosure = this.sourceDisclosureFor(paymentId);
    if (disclosure === undefined) return undefined;
    const current = this.#marked?.orders.get(paymentId)?.alias?.txRef;
    return Object.freeze({ disclosure, ...(current === undefined ? {} : { currentTxRef: current }) });
  }

  /**
   * 追記の前に、書くのと同じ（正準の）行で遷移を作る: 今の状態を写してから `#applyRow` を当て、できた状態を写し、元の状態に戻す（この間に await は無い:
   * 読む側は、作りかけの状態を見ない）。返すのは、行を書けた後に公開する、遷移の後の状態。受けられなければ投げる（状態は元のまま）。
   */
  #stagedTransition(record: JournalRecord): StoreRowState {
    const before = this.#captureRowState();
    try {
      this.#applyRow(record);
      return this.#captureRowState();
    } finally {
      this.#installRowState(before);
    }
  }

  /** 行から作る状態の全て（集合は写し。中の値は凍結済みか、置き換えでだけ変わる）。 */
  #captureRowState(): StoreRowState {
    return {
      marked: this.#marked,
      maps: this.#rowMaps().map((map) => new Map(map)),
      sets: this.#rowSets().map((set) => new Set(set)),
      inboundIndex: new Map([...this.#inboundIndex].map(([key, members]) => [key, new Set(members)])),
      claimTimes: [...this.#claimTimes],
    };
  }

  #installRowState(state: StoreRowState): void {
    this.#marked = state.marked;
    this.#rowMaps().forEach((live, index) => {
      live.clear();
      for (const [key, value] of state.maps[index]!) live.set(key, value);
    });
    this.#rowSets().forEach((live, index) => {
      live.clear();
      for (const value of state.sets[index]!) live.add(value);
    });
    this.#inboundIndex.clear();
    for (const [key, members] of state.inboundIndex) this.#inboundIndex.set(key, new Set(members));
    this.#claimTimes.length = 0;
    this.#claimTimes.push(...state.claimTimes);
  }

  /** 行から作る Map（`#inboundIndex` は中に Set を持つので別に扱う）。欄を足したら、ここにも足す。 */
  #rowMaps(): Map<string, unknown>[] {
    return [
      this.#intents,
      this.#quoteToPayment,
      this.#requestToQuote,
      this.#handoverCreatedAt,
      this.#handoverOrders,
      this.#handoverRecipients,
      this.#settledAt,
      this.#sourcePendingAt,
      this.#refunds,
      this.#markedRefundHolds,
      this.#markedRefundHoldKeys,
      this.#claims,
      this.#facts,
    ] as Map<string, unknown>[];
  }

  /** 行から作る Set。欄を足したら、ここにも足す。 */
  #rowSets(): Set<string>[] {
    return [
      this.#messageHashes,
      this.#settledSourceTxRefs,
      this.#issuedIntents,
      this.#consumedInbound,
      this.#issuedOrders,
      this.#handoverReserved,
      this.#handoverTempoAuthorized,
      this.#handoverSettled,
      this.#refundHolds,
      this.#unindexedSettled,
    ];
  }

  /**
   * 返金の保留を、取引の hash の組で探す（印のある journal の述語の入力）: 渡した hash（この注文の今と前の別名・受け付けの hash・行が持つ新しい hash）の
   * どれかの支払いの鍵に保留があるか。印のある journal の注文では、`#heldPayment`（`refundHeldPayment`・予約・署名の前の記録・送信の開始）も
   * この関数で答える（購入の鍵は決済の hash から作るので、この組に含まれる。決済の hash は形を確かめているので、鍵を作れない購入は無い）。
   * authorization の全体での保留（P-T5d）: 集合の保留（`#markedRefundHolds`）は、この注文の hash のどれか、またはこの注文の `authKey` で効く
   * （別の hash の取引の返金が、この注文の authorization を集合に持つ時も止める）。
   */
  #markedRefundHeld(paymentId: string, txRefs: readonly string[]): boolean {
    const network = this.#intents.get(paymentId)?.source.network;
    const own = this.#markedHoldKeysOfOrder(paymentId, txRefs, network);
    if (
      txRefs.some((txRef) => {
        const key = settledInboundKeyOf(network, txRef);
        return key !== undefined && this.#refundHolds.has(key);
      })
    ) {
      return true;
    }
    if (this.#markedRefundHolds.size === 0) return false;
    // 予定の後に組が広がっても（後の注文が保留の鍵と別の鍵をつなぐ）、今の行から作る今の組で見る（予定と同じ関数・同じ上限。上限を超えれば保留: 返金の
    // 組を決められない間は発行しない）。保留の鍵は予定の時の組の鍵なので、今の組のどれかの鍵に保留があれば、この注文はその返金の組につながっている。
    const component = this.#markedRefundClosure(own, network);
    return component === undefined || component.keys.some((key) => this.#markedRefundHolds.has(key));
  }

  /** 1 つの注文の、集合の保留の鍵（hash のそれぞれの `tx:` と、束縛の `auth:`）。 */
  #markedHoldKeysOfOrder(paymentId: string, txRefs: readonly string[], network: string | undefined): string[] {
    const keys: string[] = [];
    for (const txRef of txRefs) {
      const key = settledInboundKeyOf(network, txRef);
      if (key !== undefined) keys.push(`tx:${key}`);
    }
    const order = this.#marked?.orders.get(paymentId);
    const authKey = order === undefined ? undefined : markedAuthKeyOf(order);
    if (authKey !== undefined) keys.push(`auth:${authKey}`);
    return keys;
  }

  /**
   * 今の設定の署名者を置く（印のある journal の配備の合成が、起動の時に 1 度だけ呼ぶ。タスク P-T4c）。正準の形（小文字の hex のアドレス）だけを受ける。
   * 2 度目は、同じ値でも受けない（走っている間に署名者を変えない: 入れ替えは再起動）。置いていない store は、署名者に結び付いた行（下の
   * `#signerOfLiveRow`）を 1 行も書かない。
   */
  setLiveOutboundSigner(address: string): void {
    if (this.#liveOutboundSigner !== undefined) throw new Error("the live outbound signer is already set");
    if (!/^0x[0-9a-f]{40}$/.test(address)) throw new Error("the live outbound signer must be a lowercase hex address");
    this.#liveOutboundSigner = address;
  }

  /**
   * 署名者の入れ替え（設計の D-R5 の 3、タスク P-T4c）: 生きた追記で、今の設定の署名者と同じでなければならない署名者を、行から読む。
   * - `created`: その注文の署名者（`handover.outboundSigner`）。前の署名者で作った未払いの注文は、昇格させない。
   * - `source_pending`（決済の始まり）: その注文の `created` の署名者。前の署名者に結び付いた注文は、決済の前に断る。
   * 決まりの掛からない行と、署名者を読めない行（形の違いは記録の reducer が拒む）は `undefined`。再生には掛けない（前の署名者の注文の行は、そのまま通る）。
   *
   * 署名の前の記録（`handover_authorization`）には、ここでは掛けない: 文の `from` は、署名の口が**実際に呼ぶ鍵のアドレス**から作り、記録の reducer が
   * `created` の署名者と同じでなければ拒む（`signer_mismatch`）。`created` の署名者は、上の決まりで、書いた時の設定の署名者。再起動をまたいだ注文は、
   * 決済の前なら上の `source_pending` の決まりが断り、決済の後なら再起動の照合が終わらせる。
   */
  #signerOfLiveRow(record: JournalRecord): string | undefined {
    if (record.event === "created") return outboundSignerOfCreated(record.patch);
    if (record.event === "source_pending") return this.#marked?.orders.get(record.paymentId)?.outboundSigner;
    return undefined;
  }

  /**
   * 配備の承認の上限を置く（印のある journal の配備の合成が、起動の時に、注文を受ける前に 1 度だけ呼ぶ。設計 §7.3、タスク P-T8）。
   * 置く前に、読み込んだ行の全てに、動いている間の行の門と同じ判定を当て直す: 1 件でも収まらなければ `MarkedBudgetRefusedError` で投げて置かない
   * （起動しない。上限を超えた journal で、数えないまま続けることはしない）。
   * 承認の式で計算し直した値と違う上限・2 度目（同じ値でも）・testnet の journal の store は投げる。
   */
  setMarkedLimits(limits: ApprovedHandoverLimits): void {
    if (this.#marked === undefined) throw new Error("the approved limits are set only on a marked journal store");
    if (this.#markedLimits !== undefined) throw new Error("the marked limits are already set");
    const approved = recomputedApprovedLimitsOf(limits);
    if (approved === undefined) throw new Error("the marked limits are malformed (they must equal the limits computed by approvedHandoverLimitsOf, with one budget bucket)");
    // 1 件の注文の額（承認の式。動いている間の `created` の行の門と同じ判定）: 読み込んだ注文の全てに当て直す（注文の現れた順）。
    let index = 0;
    for (const order of this.#marked.orders.values()) {
      index += 1;
      const amounts = markedOrderAmountsRefusalOf(approved, order.created);
      if (amounts !== undefined) {
        throw new MarkedBudgetRefusedError(amounts, `the journal's orders do not fit the approved limits (order ${String(index)} of the journal: ${amounts})`);
      }
    }
    const refusal = reservationHistoryRefusalOf(approved.budget, this.#marked.reservations);
    if (refusal !== undefined) {
      throw new MarkedBudgetRefusedError(refusal.reason, `the journal's budget reservations do not fit the approved limits (row ${String(refusal.index + 1)} of the reservations: ${refusal.reason})`);
    }
    this.#markedLimits = approved;
  }

  /** 印のある journal の予算の使い方（行から数えた件数と、区分ごとの合計。区分は現れた順）。testnet の store は 0 件。 */
  get markedBudgetUsage(): { readonly purchases: number; readonly spent: readonly { readonly network: string; readonly asset: string; readonly amount: string }[] } {
    const reservations = this.#marked?.reservations ?? [];
    const usage = budgetUsageOf(reservations);
    const spent: { network: string; asset: string; amount: string }[] = [];
    for (const reservation of reservations) {
      for (const leg of reservation.legs) {
        if (spent.some((entry) => entry.network === leg.network && entry.asset === leg.asset)) continue;
        spent.push({ network: leg.network, asset: leg.asset, amount: (usage.spent.get(bucketKey(leg.network, leg.asset)) ?? 0n).toString() });
      }
    }
    return { purchases: usage.purchases, spent };
  }

  /** 印のある journal の store か（testnet の journal の store は `false`）。 */
  get marked(): boolean {
    return this.#marked !== undefined;
  }

  /** 今の設定の署名者（`setLiveOutboundSigner` で置いた値。置いていなければ `undefined`）。注文を作る側が、`created` の署名者の欄に書く。 */
  get liveOutboundSigner(): string | undefined {
    return this.#liveOutboundSigner;
  }

  /**
   * 見た停止の柵を立てる（タスク P-T5b）。**同期**（待ちを挟まない）: 前提の崩れを見た所が、何かを待つ前に呼ぶ。止める行の追記は列に並ぶので、
   * 行が見えるまでの間に、別の注文の書きかけの行が書き終わって鍵へ進める。柵は、その間も・行が書けなかった後も、停止の行があるのと同じに答えさせる
   * （`markedHalted` の 1 か所）。行が書けたら行が効く（柵は下ろさない: 重なっても同じ答え）。下ろす口は無い（プロセスの間ずっと）。
   * 行から作る状態ではないので、再生には掛けない（再生は行だけ）。
   */
  raiseHaltBarrier(): void {
    this.#haltBarrier = true;
  }

  /**
   * 配備の全体の停止の中か。**「止まっているか」を決める 1 つの関数**: 停止の行が効いている、または見た停止の柵が立っている。述語の入力（`#markedFactsOf`:
   * 鍵の直前・発行の続きの列・決済の述語）、行の門（`#appendLocked`。停止の行がまだ無い間だけ働く）、受付（`open`・`purchase`）が、これだけを見る。印のある journal の store でなければ `false`。
   */
  get markedHalted(): boolean {
    return this.#marked !== undefined && (this.#marked.halt.halted !== undefined || this.#haltBarrier);
  }

  /**
   * 柵のもとのうち、まだ確かめ直しの済んでいない注文（読むだけの写しでは空）。外れるのは、確かめ直し（`HandoverCore.recoverObservations`）が済ませた時だけ:
   * - 購入の確かめの途中だった注文（今も `source_acknowledged`）: 確かめ直しが結果の行（`source_settled`・`unknown`）を書いた時。
   * - 取り込みの見直しの対象だった注文: 確かめ直しが、見直しを最後まで走らせた時（`markObservationRechecked`。このプロセスの記憶）。
   * - 見届けが観測する注文（(c)）: 見届けの観測が 1 度、崩れも「まだ」も無く終わった時（確定の anchor の状態を読んだ。`not_due` も読んでいるので済み）。
   * ほかの所は、これらの注文の行を書けない（行の門 `recovery_owned`）: 確かめずに柵が下りることは無い。
   */
  get openObservations(): readonly string[] {
    return [...this.#recoveryAtLoad.keys()].filter((paymentId) => this.#recoveryKindOf(paymentId) !== undefined);
  }

  /** 柵のもとの注文の、残っている確かめの種類（済んでいれば・柵のもとでなければ `undefined`）。 */
  #recoveryKindOf(paymentId: string): "settlement" | "inclusion" | "witness" | undefined {
    const kind = this.#recoveryAtLoad.get(paymentId);
    // 購入の確かめの途中だった注文は、結果の行が書かれたら済み（その後に `source_settled` があっても、見直しの対象にはしない: 今、確かめたばかり）。
    if (kind === "settlement") return this.#intents.get(paymentId)?.status === "source_acknowledged" ? kind : undefined;
    return kind !== undefined && !this.#rechecked.has(paymentId) ? kind : undefined;
  }

  /**
   * 確かめ直しの操作の中で、1 つの注文の確かめを走らせる（**確かめ直しの操作 `HandoverCore.recoverObservations` だけが、注文の鍵の中で呼ぶ**）。
   * `run` の間だけ、この注文の行をこの呼び出しが書ける。`run` には残っている確かめの種類を渡す（済んでいれば呼ばない）。`run` が `true` を返したら、
   * 取り込みの見直しが最後まで走ったものとして、この注文を済みにする（購入の確かめは、結果の行で済みになる）。
   */
  async runObservationRecovery(
    paymentId: string,
    run: (kind: "settlement" | "inclusion" | "witness", write: (event: string, patch: Patch) => Promise<void>) => Promise<boolean>,
  ): Promise<void> {
    const kind = this.#recoveryKindOf(paymentId);
    if (kind === undefined) return;
    if (this.#recoveryOwner !== undefined) throw new Error("an observation recovery is already running");
    // この 1 回の確かめ直しだけの追記の口: 札（`token`）はここで作り、`write` の中にだけ在る。行の門は、札を持つ追記だけを通す。
    // 同じ注文の id で、ほかの所から来た追記（`append`）は、確かめ直しが証拠を待っている間でも通らない。`run` が終われば札は無効。
    const token = Object.freeze({});
    this.#recoveryOwner = Object.freeze({ paymentId, token });
    try {
      if ((await run(kind, (event, patch) => this.#enqueueAppend(paymentId, event, patch, token))) && kind !== "settlement") this.#rechecked.add(paymentId);
    } finally {
      this.#recoveryOwner = undefined;
    }
  }

  /** 追記が、今の確かめ直しの口（`runObservationRecovery` が渡した `write`）から来たか。 */
  #ownedByRecovery(paymentId: string, token: object | undefined): boolean {
    return token !== undefined && this.#recoveryOwner?.token === token && this.#recoveryOwner.paymentId === paymentId;
  }

  /**
   * **回復の柵**の中か（タスク P-T5b）: 確かめ直しの済んでいない注文が 1 つでも残っている。前のプロセスが、前提の崩れ（X）を見た後・停止の印も行も
   * durable になる前に落ちていたら、行に残るのは、確かめの途中だった注文の跡だけ（`recoveryCandidates`）。その確かめをやり直して X でないと分かるまで、
   * 配備の全体を停止と同じに扱う: 述語の入力（`#markedFactsOf` → 理由 `recovery_pending`: 鍵の直前・発行の続きの列・決済の述語）、行の門（`#appendLocked`）、
   * 受付（`open`・`purchase`）。記録した停止（`markedHalted`）とは別の理由で答える。余分な書き込みは要らない（行から導く）。
   * 設計 §2.4 の再起動の表（`source_acknowledged` で落ちた注文は再起動で `unknown`）とは、ここが違う: 再起動の照合は書かず、確かめ直しが結果の行を書く。
   */
  get recoveryPending(): boolean {
    return this.openObservations.length > 0;
  }

  /**
   * 前提の崩れを見た時の、配備の停止（設計 §2.4。記録 §4）。順は固定:
   * 1. 柵は、崩れを見た所が**先に**同期に立てている（`raiseHaltBarrier`。立てる所は 1 つ）。立っていなければ、ここは何もせずに投げる（柵の無い追記の待ちを作らない）。
   * 2. **停止の印のファイル（`haltMarkerPathOf`）を先に書く**（事情 `observed_row_pending`。store の追記の列を通らない: 並んだ行を待たない）。崩れを見てから
   *    durable な跡が残るまでの間を、1 つのファイルの書き込みだけに縮める。印は Router が消さない（行が書けた後も残る。解くのは運用者: P-T5c）。
   *    印が在る間、次の起動は、journal に停止の行が在っても無くても拒まれる。
   * 3. 止める行（`deployment_halted`）を追記する。既に停止の行が効いていれば、足さない。行が書けた（効いている）なら `recorded`。
   * 4. 行を残せなかった（作れない・拒まれた・書き込みか控えの同期の失敗）時: 2 の印が書けていれば `marker`。書けていなければ、行の失敗の事情でもう 1 度
   *    印を書く（`marker`）。それも書けなければ、残るのは柵だけ（`process_only`）: **このプロセスの間は止まるが、再起動の後に止まっている保証は無い**
   *    （行が残っていれば再生が止める。確かめの途中の注文が残っていれば回復の柵 `recoveryPending` が止める。どちらも無ければ、頼れるのは起動時の検査と
   *    次の観測だけ）。呼ぶ側が、その事実を診断の口へ出す。
   * `patchOf` は行の中身を作る（作れなければ `undefined` を返すか、投げる）。
   */
  async recordDeploymentHalt(patchOf: () => Readonly<Record<string, unknown>> | undefined): Promise<"recorded" | "marker" | "process_only"> {
    const journal = this.#journal;
    if (this.#marked === undefined || !isMainnetJournal(journal)) throw new Error("a deployment halt needs a marked journal");
    if (!this.#haltBarrier) throw new Error("the halt barrier must be raised before the halt is recorded");
    const writeMarker = (cause: HaltMarkerCause): Promise<boolean> => journal.writeHaltMarker(cause).then(
      () => true,
      () => false,
    );
    const markedFirst = await writeMarker("observed_row_pending");
    let cause: HaltMarkerCause = "row_unbuildable";
    if (this.#marked.halt.halted !== undefined) return "recorded";
    let patch: Readonly<Record<string, unknown>> | undefined;
    try {
      patch = patchOf();
    } catch {
      patch = undefined;
    }
    if (patch !== undefined) {
      try {
        await this.append(DEPLOYMENT_ROW_ID, DEPLOYMENT_HALTED_EVENT, patch);
        return "recorded";
      } catch {
        // 待っている間に、別の注文が見た停止の行が先に書けていれば、それが効いている（2 つ目の行は reducer が拒む）。
        if (this.#marked.halt.halted !== undefined) return "recorded";
        cause = journal.appendFailure() ?? "row_refused";
      }
    }
    if (markedFirst) return "marker";
    return (await writeMarker(cause)) ? "marker" : "process_only";
  }

  /** 印のある journal の 1 つの注文の記録（凍結済み。reducer が返した値そのもの）。無ければ `undefined`。 */
  markedOrderOf(paymentId: string): MarkedOrder | undefined {
    return this.#marked?.orders.get(paymentId);
  }

  /** 発行の予約の鍵（印のある journal の注文だけ。束縛の行の authorization から: `markedIssuanceIdentityOf`）。束縛が無ければ `undefined`。 */
  markedIssuanceIdentityFor(paymentId: string): string | undefined {
    const order = this.#marked?.orders.get(paymentId);
    return order === undefined ? undefined : markedIssuanceIdentityOf(order);
  }

  /** 署名の前の記録（署名する文の全体と digest。印のある journal の注文だけ）。記録が無ければ `undefined`。journal に残るので、保管のファイルが消えた後も読める。 */
  handoverSigningRecordOf(paymentId: string): MarkedSigningRecord | undefined {
    return this.#marked?.orders.get(paymentId)?.authorization;
  }

  /**
   * 最後の守りの検査の列（設計 §3 の「鍵を呼ぶ」のうち、記録と控え。印のある journal の注文だけ）。署名の口が、鍵の呼び出しと同じ同期の区間で確かめる。
   * どの検査も、呼ばれた時の store と journal の状態を読む（同期）。述語・時計・上流の範囲の検査は、後のタスクがこの列に足す。
   * - `authorization_recorded`: これから署名する文の digest が、この注文の署名の前の記録（耐久に書けて公開した状態）の digest と同じで、発行の記録がまだ無い。
   *   **発行してよい条件の 4 か所目**（タスク P-T5b。設計 §2.4）もこの検査の中: 鍵を呼ぶ直前の、今の行だけから作った述語（`issuanceBlockersFor`:
   *   ほかの 3 か所と同じ 1 つの述語）が空であること。署名の前の記録を書いた後に入った停止・外れ・返金の保留・終端は、ここで鍵を止める。
   *   （検査を別の名前で足さないのは、列の名前と数を今のままにするため。述語の中身は `issuanceBlockersOf` の 1 か所。）
   * - `checkpoint_synced`: journal の追記が失敗しておらず、控えが、署名の前の記録の行まで進んでいる。
   */
  signingGuardFor(paymentId: string): SigningLastGuard {
    const recorded = (): MarkedSigningRecord | undefined => this.#marked?.orders.get(paymentId)?.authorization;
    return Object.freeze([
      Object.freeze({
        name: "authorization_recorded",
        holds: (statement: SigningStatement): boolean => {
          const record = recorded();
          if (!(record !== undefined && record.signingDigest === statement.signingDigest && this.#marked?.orders.get(paymentId)?.rows.includes(HANDOVER_ISSUED_EVENT) === false)) return false;
          const blockers = this.issuanceBlockersFor(paymentId);
          return blockers !== undefined && blockers.length === 0;
        },
      }),
      Object.freeze({
        name: "checkpoint_synced",
        holds: (): boolean => {
          const record = recorded();
          return record !== undefined && this.#rowCovered(record.seq);
        },
      }),
    ]);
  }

  /**
   * 行が戻れない動きの前提を満たすか（設計 §2.4: 行の同期 → 控えの同期 → 戻れない動き）。署名の前の記録（鍵の呼び出し）と発行の記録（credential の公開）が
   * 同じこの 1 つの決まりを使う: 印のある journal で、追記が失敗しておらず（書き込みの失敗・控えの同期の失敗 = 「行は書けたかもしれない」も含む）、
   * 控えがその行の `seq` まで進んでいる。同期に読む（待ちを挟まない）。
   */
  #rowCovered(seq: number): boolean {
    const journal = this.#journal;
    return isMainnetJournal(journal) && journal.appendFailure() === undefined && journal.syncedCheckpoint().seq >= seq;
  }

  /**
   * credential の公開の前の検査（印のある journal の注文だけ。タスク P-T6）: この注文の発行の行（`handover_issued`）が journal にあり、`#rowCovered` を満たす。
   * 行が無い・追記が失敗した・控えが届いていない（遅れ・不確か）時は偽（公開しない）。再起動の後は、起動が控えを journal の最後まで進める。
   */
  markedIssuedRowSynced(paymentId: string): boolean {
    if (this.#marked === undefined) return false;
    const records = this.#journal.records;
    for (let index = records.length - 1; index >= 0; index -= 1) {
      const record = records[index]!;
      if (record.paymentId === paymentId && record.event === HANDOVER_ISSUED_EVENT) return this.#rowCovered(record.seq);
    }
    return false;
  }

  /**
   * 束縛（設計 §2.5。印のある journal だけ）: 同じ列の中で、authorization の持ち主を原子的に決める。verify と settle の前に呼ぶ。
   * - `bound`: 持ち主がいなかった。束縛の行を耐久に書き、この注文が持ち主。
   * - `continuation`: この注文が、同じ束縛の行（全ての欄が同じ）を既に持つ。何も書かない。
   * - `credential_conflict`: 持ち主が別の注文、またはこの注文が別の値で束縛済み。何も書かない。
   * - `unavailable`: 行を受けられない・書けない（形・値の食い違い・停止など）。持ち主は変わらない。
   */
  bindMarkedCredential(paymentId: string, patch: Readonly<Record<string, unknown>>): Promise<"bound" | "continuation" | "credential_conflict" | "unavailable"> {
    return this.#locked(async () => {
      const order = this.#marked?.orders.get(paymentId);
      if (order === undefined) return "unavailable";
      if (order.bound !== undefined) {
        // この注文の 2 度目: 書いてある束縛の行と**全ての欄が同じ行**（authorization の 8 つの欄・digest・payer。足した欄も欠けた欄も無い）なら続き。
        // 1 つでも違えば衝突（`credential_conflict`）。比べる相手は、記録の reducer が受けた行そのもの（形の検査を通った値）なので、同じなら形も正しい。
        const stored = this.#intents.get(paymentId)?.boundCredential;
        const original = { ...order.bound, digest: stored?.digest, payer: stored?.payer };
        // 欄の集合を先に比べる（`stableJson` は値が `undefined` の欄を落とすので、足した欄が `undefined` でも見逃さない）。
        const sameKeys = stableJson(Object.keys(patch).sort()) === stableJson(Object.keys(original).sort());
        return stored !== undefined && sameKeys && stableJson(patch) === stableJson(original) ? "continuation" : "credential_conflict";
      }
      try {
        await this.#appendLocked(paymentId, SOURCE_CREDENTIAL_BOUND_EVENT, patch);
      } catch (error) {
        return error instanceof MarkedRowRefusedError && error.violation === "credential_conflict" ? "credential_conflict" : "unavailable";
      }
      return "bound";
    });
  }

  /** 記録の reducer に渡す、行の前の store の側の事実。 */
  #markedContextOf(row: MarkedRow): MarkedRowContext {
    return {
      status: this.#intents.get(row.paymentId)?.status,
      refundHeld: (txRefs) => this.#markedRefundHeld(row.paymentId, txRefs),
      ...(row.event === "created" ? { created: markedCreatedFactsOf(row.paymentId, row.patch) } : {}),
    };
  }

  /** 印のある journal の記録の写し（testnet の journal では `undefined`）。裏の集合は渡さない。 */
  get markedLedger(): MarkedLedger | undefined {
    return this.#marked === undefined ? undefined : snapshotMarkedLedger(this.#marked);
  }

  /** 1 つの注文の、述語の入力（行だけから。返金の保留は今と前の別名・受け付けの hash で探す）。 */
  #markedFactsOf(paymentId: string): EvidenceOrderFacts | undefined {
    const order = this.#marked?.orders.get(paymentId);
    if (this.#marked === undefined || order === undefined) return undefined;
    const facts = markedOrderFactsOf(order, this.#marked.halt, this.#intents.get(paymentId)?.status, this.#markedRefundHeld(paymentId, markedHoldIdentitiesOf(order)));
    // 止まっているかは `markedHalted` の 1 か所（行になっていない停止も、停止の行があるのと同じに扱う。述語そのものは変えない: 入力の 1 つの欄だけ）。
    // 回復の柵（`recoveryPending`）も同じ入口から入る（別の欄・別の理由。行だけから作る述語の入力には無い: 生きた store だけが立てる）。
    const recoveryPending = this.recoveryPending;
    return facts.deploymentHalted === this.markedHalted && !recoveryPending ? facts : Object.freeze({ ...facts, deploymentHalted: this.markedHalted, ...(recoveryPending ? { recoveryPending } : {}) });
  }

  /** 発行を止める理由（行だけから。空なら発行してよい）。印のある journal の注文でなければ `undefined`。 */
  issuanceBlockersFor(paymentId: string): readonly IssuanceBlocker[] | undefined {
    const facts = this.#markedFactsOf(paymentId);
    return facts === undefined ? undefined : issuanceBlockersOf(facts);
  }

  /** 決済を止める理由（行だけから）。印のある journal の注文でなければ `undefined`。 */
  settlementBlockersFor(paymentId: string, stage: SettlementStage): readonly SettlementBlocker[] | undefined {
    const facts = this.#markedFactsOf(paymentId);
    return facts === undefined ? undefined : settlementBlockersOf(facts, stage);
  }

  /** 発行の続きの列（印のある journal だけ）。 */
  markedIssuanceQueue(): readonly MarkedIssuanceWork[] | undefined {
    const marked = this.#marked;
    if (marked === undefined) return undefined;
    // 述語の入力は、鍵の直前（`issuanceBlockersFor`）と同じ `#markedFactsOf`（列と鍵の直前が、同じ注文に違う理由を答えない）。
    return markedIssuanceQueueOf(marked, (id) => this.#intents.get(id)?.status, (id, txRefs) => this.#markedRefundHeld(id, txRefs), (id) => this.#markedFactsOf(id));
  }

  /** 見届けの列（印のある journal だけ。発行の続きの列とは別に作る）。 */
  markedWitnessQueue(): MarkedWitnessQueue | undefined {
    return this.#marked === undefined ? undefined : markedWitnessQueueOf(this.#marked, (id) => this.#intents.get(id)?.status);
  }

  /**
   * `source_pending` / `destination_pending` / `destination_submitted` のまま終わった
   * 記録は一律 `unknown` に確定する。送出前に fsync していても、その直後・送出中の
   * クラッシュと区別できないため「未送出」を証明しない。自動再送も自動再 settle もしない。
   */
  async #resolveInterrupted(): Promise<void> {
    // 署名の前の記録（`handover_tempo_authorization`）の行がある、この口の注文は、「発行済み」か `unknown` でだけ終わる
    // （`docs/handover-mpp-upstream-design.md` §5.4、レビュー R-e 1）。行があるのに発行の記録が読めない注文は、状態が何であっても
    // （`paid_undelivered` などの「送っていない」終端・支払いの前の状態を含む）耐久の `unknown` の行を書く: 署名があるかもしれない。再署名はしない。
    for (const paymentId of this.#handoverTempoAuthorized) {
      const intent = this.#intents.get(paymentId);
      if (intent === undefined || (intent.handover === undefined && intent.handoverInvalid !== true)) continue;
      if (intent.status === "unknown" || (intent.status === "credential_issued" && intent.handover?.issuance !== undefined)) continue;
      const reason = intent.status === "source_settled" ? "interrupted_after_reservation" : "handover_authorization_inconsistent";
      await this.append(paymentId, "unknown", { outcome: "unknown", reason });
    }
    const pending = [...this.#intents.values()].filter((intent) => isInterrupted(intent.status));
    for (const intent of pending) {
      const privateReason = PRIVATE_INTERRUPTED_REASONS[intent.status];
      if (privateReason !== undefined) {
        // 秘匿購入: 発行予約の後はすべて `unknown`（署名したか・Payer に届いたか・使われたかは不明。credential は再発行しない。設計 §7.1、要件 FR-Z25）。
        await this.append(intent.paymentId, "unknown", { outcome: "unknown", reason: privateReason });
        continue;
      }
      const afterReservation = this.#handoverReserved.has(intent.paymentId) || this.#handoverTempoAuthorized.has(intent.paymentId);
      if (intent.status === "source_settled" && afterReservation && (intent.handover !== undefined || intent.handoverInvalid === true)) {
        // この口: 発行の予約の後・発行の記録の前（設計 §8）。署名したかは不明。予約は消費済みで、再署名しない。
        // 署名の前の記録（上流が MPP）の行があってもなくても同じ帰結（`docs/handover-mpp-upstream-design.md` §5.4）。
        await this.append(intent.paymentId, "unknown", { outcome: "unknown", reason: "interrupted_after_reservation" });
        continue;
      }
      if (intent.status === "source_settled") {
        // 受信は確定、送信は始めていない（`destination_pending` の前）: 不明ではなく「課金は成立・未送出」の終端。再送も再購入もしない。
        // メモリ上だけの確定にせず、journal にも残す（SR-3 SVM レビュー #2、2026-10-08）。
        await this.append(intent.paymentId, "paid_undelivered", { outcome: "not_sent", reason: "interrupted_at_restart" });
        continue;
      }
      // メモリ上だけの確定にせず、`unknown` を journal にも残す。
      await this.append(intent.paymentId, "unknown", {
        // 送信を始める前（`source_pending`）なら送信の結果はそのまま（未送出）。送信の途中なら不明。
        outcome: intent.status === "source_pending" ? intent.destination.outcome : "unknown",
        reason: "interrupted_at_restart",
      });
    }
  }

  /** 同じ `paymentId` / `quoteId` を二度使わない（replay でも append でも fail closed）。 */
  #assertFreshIdentity(paymentId: string, quoteId: string): void {
    if (this.#intents.has(paymentId) || this.#quoteToPayment.has(quoteId)) {
      throw new IntentCollisionError(paymentId, quoteId);
    }
  }

  #applyRecord(paymentId: string, event: string, patch: Patch, at: string): void {
    if (event === MESSAGE_RESERVED_EVENT) {
      // 形の壊れた予約の行は無視しない（復元できない予約は「同じ message に二度署名しない」規則を破る）。起動を止める。
      const hash = patch["messageHash"];
      if (typeof hash !== "string" || !MESSAGE_HASH_PATTERN.test(hash)) {
        throw new Error("journal: malformed destination_message_reserved row");
      }
      this.#messageHashes.add(hash);
      return;
    }
    if (event === PRIVATE_RESERVED_EVENT) {
      // 形の壊れた予約の行は無視しない（復元できない予約は二重一意性を破る）。起動を止める。
      const intentSha256 = patch["intentSha256"];
      const inboundIdentity = patch["inboundIdentity"];
      if (typeof intentSha256 !== "string" || !HEX64.test(intentSha256) || typeof inboundIdentity !== "string" || inboundIdentity === "") {
        throw new Error("journal: malformed private_issuance_reserved row");
      }
      // proxy 型の宛先（増分 v1.5、設計 §8）: 形が違う、または記録の型と合わない（proxy 型で欠落・MPC 型で存在）なら起動を止める。
      const proxy = proxyReservationOf(patch["proxy"]);
      if (proxy === "malformed") throw new Error("journal: malformed private_issuance_reserved row");
      const owner = this.#intents.get(paymentId)?.private;
      if (owner !== undefined && (owner.tlsMode === "proxy") !== (proxy !== undefined)) {
        throw new Error("journal: private_issuance_reserved row does not match the recorded tls mode");
      }
      this.#issuedIntents.add(intentSha256);
      this.#consumedInbound.add(inboundIdentity);
      this.#patchFacts(paymentId, { privateReserved: true });
      // 状態の遷移は下の reduce で（intent が無ければ集合だけ）。
    }
    if (event === DESTINATION_AUTHORIZATION_EVENT || event === HANDOVER_AUTHORIZATION_EVENT) {
      // 読めない署名の記録は無視しない（忘れると「記録が無い = 署名は作られていない」が偽になる）。起動を止める。
      const fact = authorizationFactOf(patch, event);
      if (fact === undefined) throw new Error(`journal: malformed ${event} row`);
      this.#addAuthorization(paymentId, fact);
      return;
    }
    if (event === INBOUND_CLAIM_EVENT) {
      // 自分の書いた行だけがここに来る（書く前に形を確かめている）。読めない行は無視しない: 量の上限と重複の検査が弱くなる。起動を止める。
      const claim = inboundClaimOf(patch);
      const atMs = Date.parse(at);
      if (claim === undefined || !Number.isFinite(atMs)) throw new Error("journal: malformed inbound_claim row");
      if (!this.#claims.has(claim.key)) this.#claims.set(claim.key, Object.freeze({ ...claim, paymentId, at }));
      this.#claimTimes.push(atMs);
      return;
    }
    if (REFUND_EVENTS.has(event)) {
      // 読めない・状態の合わない返金の行は無視しない（忘れると、同じ支払いを二度返す・保留を外すことになる）。起動を止める。
      const refundId = patch["refundId"];
      const next = isRefundId(refundId) ? applyRefundRow(this.#refunds.get(refundId), event, patch, paymentId, at) : undefined;
      if (next === undefined) throw new Error(`journal: malformed ${event} row`);
      // 同じ支払いに、取り消されていない予定は 1 つだけ（書く側の検査を、再生でも確かめる）。
      if (event === REFUND_PLANNED_EVENT && this.#refundHolds.has(next.inboundKey)) throw new Error(`journal: malformed ${event} row`);
      if (this.#marked !== undefined) this.#applyMarkedRefundHold(event, next);
      this.#refunds.set(next.refundId, next);
      if (next.state === "cancelled") this.#refundHolds.delete(next.inboundKey);
      else this.#refundHolds.add(next.inboundKey);
      return;
    }
    if (event === "destination_pending") this.#patchFacts(paymentId, { reachedDestination: true });
    if (event === "dest_failed") {
      // 断られた送信の `authorization`（`docs/outbound-rejected-unused-check.md` U-1。この変更より前の版も書く）。形の違う値は今までどおり無視する。
      const fact = authorizationFactOf(patch["authorization"], "dest_failed");
      if (fact !== undefined) this.#addAuthorization(paymentId, fact);
    }
    if (event === HANDOVER_RECIPIENT_EVENT) {
      // 読めない登録は無視しない（過去の受取先を忘れると、入口をまたがない検査が弱くなる）。起動を止める。
      const { network, asset, payTo } = patch;
      if (typeof network !== "string" || network === "" || typeof asset !== "string" || asset === "" || typeof payTo !== "string" || payTo === "") {
        throw new Error("journal: malformed handover_recipient_registered row");
      }
      const key = recipientKey(network, asset, payTo);
      if (!this.#handoverRecipients.has(key)) this.#handoverRecipients.set(key, Object.freeze({ network, asset, payTo }));
      return;
    }
    if (event === HANDOVER_RESERVED_EVENT) {
      // 形の壊れた予約の行は無視しない（復元できない予約は二重一意性を破る）。起動を止める。
      const orderDigest = patch["orderDigest"];
      const inboundIdentity = patch["inboundIdentity"];
      if (typeof orderDigest !== "string" || !HEX64.test(orderDigest) || typeof inboundIdentity !== "string" || inboundIdentity === "") {
        throw new Error("journal: malformed handover_issuance_reserved row");
      }
      const owner = this.#intents.get(paymentId)?.handover;
      if (owner !== undefined && owner.orderDigest !== orderDigest) {
        throw new Error("journal: handover_issuance_reserved row does not match the recorded order");
      }
      this.#issuedOrders.add(orderDigest);
      this.#consumedInbound.add(inboundIdentity);
      this.#handoverReserved.add(paymentId);
      this.#patchFacts(paymentId, { handoverReserved: true });
      // 欄の反映は下の reduce で（intent が無ければ集合だけ）。
    }
    if (event === HANDOVER_TEMPO_AUTHORIZATION_EVENT) {
      // 形に依らず数える: この行がある購入は、署名があるかもしれない（再起動の照合は `unknown`）。欄の反映と形の検査は下の reduce。
      this.#handoverTempoAuthorized.add(paymentId);
    }
    if (event === HANDOVER_ISSUED_EVENT && handoverIssuanceOf(patch) === undefined) {
      // sha256 と期限の読めない発行の記録は、取り直しの照合も期限の削除もできない。起動を止める。
      throw new Error("journal: malformed handover_issued row");
    }
    if (event === "created") {
      // TLS の型（増分 v1.5、設計 §8）: 欄があって `"proxy"` 以外なら起動を止める（形違いの型を MPC 型にも proxy 型にも読み替えない）。
      const privateRaw = patch["private"];
      if (privateRaw !== null && typeof privateRaw === "object" && Object.hasOwn(privateRaw, "tlsMode") && (privateRaw as Record<string, unknown>)["tlsMode"] !== "proxy") {
        throw new Error("journal: malformed tls mode in a private created row");
      }
      this.#assertFreshIdentity(paymentId, asString(patch["quoteId"]));
      const restored = intentFromCreated(paymentId, at, patch);
      // 注文より前に署名の前の記録の行があった（journal の順が壊れている）: この口の注文なら、開いた注文にしない。
      const orphaned = this.#handoverTempoAuthorized.has(paymentId) && (restored.handover !== undefined || restored.handoverInvalid === true);
      const intent = orphaned ? inconsistentTempoAuthorizationOf(restored) : restored;
      this.#intents.set(paymentId, intent);
      this.#quoteToPayment.set(intent.quoteId, paymentId);
      this.#requestToQuote.set(requestKey(intent.principalId, intent.requestId), intent.quoteId);
      if (patch["handover"] !== undefined) {
        // この口の購入（欄が読めなくても数える: 昇格の数と、digest が読めれば索引。fail closed）。
        this.#handoverCreatedAt.set(paymentId, Date.parse(at));
        const digest = handoverDigestOf(patch);
        if (digest !== undefined) this.#handoverOrders.set(digest, this.#handoverOrders.has(digest) ? AMBIGUOUS : paymentId);
      }
      return;
    }
    const current = this.#intents.get(paymentId);
    if (current === undefined) {
      return;
    }
    this.#intents.set(paymentId, reduce(current, event, patch, at));
    if (event === "source_pending" && !this.#sourcePendingAt.has(paymentId)) this.#sourcePendingAt.set(paymentId, at);
    if (event === "source_settled") {
      const txRef = patch["txRef"];
      if (typeof txRef === "string" && txRef !== "") this.#settledSourceTxRefs.add(txRef);
      if (this.#handoverCreatedAt.has(paymentId)) this.#handoverSettled.add(paymentId);
      if (!this.#settledAt.has(paymentId)) this.#settledAt.set(paymentId, at);
      // 返金の照合の鍵は、記録した network と txRef から store が導く（渡された鍵は使わない）。版の印は最初の `source_settled` の行のものだけ。
      const facts = this.#facts.get(paymentId);
      if (facts === undefined || facts.inboundKey === undefined) {
        const inboundKey = settledInboundKeyOf(current.source.network, txRef);
        this.#patchFacts(paymentId, { ...(facts === undefined ? { rv: isRefundRecordVersion(patch["rv"], this.#marked !== undefined) } : {}), ...(inboundKey === undefined ? {} : { inboundKey }) });
        if (inboundKey !== undefined) this.#indexInbound(inboundKey, paymentId);
        else this.#unindexedSettled.add(paymentId);
      }
    }
  }

  #patchFacts(paymentId: string, patch: Partial<PurchaseFacts>): void {
    this.#facts.set(paymentId, Object.freeze({ ...(this.#facts.get(paymentId) ?? EMPTY_FACTS), ...patch }));
  }

  /** 署名の記録を足す（同じ nonce は 1 つ。最初の行が勝つ）。 */
  #addAuthorization(paymentId: string, fact: AuthorizationFact): void {
    const existing = this.factsOf(paymentId).authorizations;
    // 同じ署名（チェーン・token・署名者・nonce が全て同じ）だけを 1 つにまとめる。どれかが違えば別の署名で、別々に確認が要る。
    const same = (entry: AuthorizationFact): boolean =>
      entry.nonce === fact.nonce && entry.network === fact.network && entry.asset.toLowerCase() === fact.asset.toLowerCase() && entry.from.toLowerCase() === fact.from.toLowerCase();
    const known = existing.find(same);
    if (known === undefined) {
      this.#patchFacts(paymentId, { authorizations: Object.freeze([...existing, fact]) });
      return;
    }
    // 同じ署名の範囲で期限が違う記録があれば、**遅い方**を残す（確認は、最後まで使える署名の期限のあとでなければならない）。
    if (BigInt(fact.validBefore) > BigInt(known.validBefore)) {
      this.#patchFacts(paymentId, { authorizations: Object.freeze(existing.map((entry) => (entry === known ? fact : entry))) });
    }
  }

  /**
   * 静的・動的な購入の、上流用の署名の記録（`docs/refund-design.md` §4.2）。**署名の前に**呼ぶ: 同じ `#queue` の中で、状態の検査 → journal への追記（fsync）→ 事実の更新。
   * 対象が `destination_pending` でない・値の形が違う・journal に書けない時は `unavailable`（呼び出した rail は署名しない）。署名そのものは受け取らない。
   */
  recordDestinationAuthorization(paymentId: string, sent: SentAuthorization, attempt: number): Promise<"recorded" | "unavailable"> {
    return this.#locked(async () => {
      const intent = this.#intents.get(paymentId);
      const fact = authorizationFactOf(sent, DESTINATION_AUTHORIZATION_EVENT);
      // 今の試行の記録だけを受ける（前の試行の遅れた callback で、別の試行の行を書かない）。
      if (intent === undefined || intent.status !== "destination_pending" || fact === undefined || intent.destination.attempt !== attempt) return "unavailable";
      try {
        await this.#appendLocked(paymentId, DESTINATION_AUTHORIZATION_EVENT, { network: fact.network, asset: fact.asset, from: fact.from, nonce: fact.nonce, validBefore: fact.validBefore, attempt });
      } catch {
        return "unavailable";
      }
      return "recorded";
    });
  }

  /**
   * 署名を返す形の発行の、上流用の署名の記録（同 §4.2）。発行の予約の行があり、発行の記録がまだ無い `source_settled` の注文にだけ書ける。
   */
  recordHandoverAuthorization(paymentId: string, sent: SentAuthorization, statement?: SigningStatement): Promise<"recorded" | "unavailable"> {
    return this.#locked(async () => {
      const intent = this.#intents.get(paymentId);
      const fact = authorizationFactOf(sent, HANDOVER_AUTHORIZATION_EVENT);
      if (intent === undefined || intent.status !== "source_settled" || intent.handover?.reservation === undefined || intent.handover.issuance !== undefined || fact === undefined) return "unavailable";
      const order = this.#marked?.orders.get(paymentId);
      // 印のある journal: 署名する文の全体と digest を書く（設計 §2.4。文が渡らなければ書かない = 署名しない）。行の値は文からだけ作る（`sent` の
      // 5 つの欄は使わない）。注文の digest と受信の authorization の鍵は、store が持つこの注文の記録から。照合は全て、行を当てはめる記録の reducer。
      const patch =
        this.#marked === undefined
          ? { network: fact.network, asset: fact.asset, from: fact.from, nonce: fact.nonce, validBefore: fact.validBefore }
          : order === undefined || statement === undefined
            ? undefined
            : {
                orderDigest: order.created.orderDigest,
                authKey: markedAuthKeyOf(order),
                signingDigest: statement.signingDigest,
                network: statement.network,
                asset: statement.asset,
                from: statement.message.from,
                to: statement.message.to,
                value: statement.message.value,
                validAfter: statement.message.validAfter,
                validBefore: statement.message.validBefore,
                nonce: statement.message.nonce,
                domain: { name: statement.domain.name, version: statement.domain.version, chainId: statement.domain.chainId, verifyingContract: statement.domain.verifyingContract },
              };
      if (patch === undefined) return "unavailable";
      try {
        await this.#appendLocked(paymentId, HANDOVER_AUTHORIZATION_EVENT, patch);
      } catch {
        return "unavailable";
      }
      return "recorded";
    });
  }

  /**
   * MPP の申告の記録（`docs/refund-design.md` §5）。断った credential から読めた取引の参照を 1 行残す。**中身は検証していない**（申告）。
   * 状態・予算・応答を変えない。重複の検査・量の上限・追記は同じ queue の中。量は journal の行の時刻から数える（再起動しても戻らない）。
   * - `recorded`: 書いた。`duplicate`: 同じ支払いの申告か、settle 済みの支払いが既にある。`limited`: 量の上限。`invalid`: 形・長さが違う。`unavailable`: 追記の失敗。
   */
  recordInboundClaim(input: InboundClaimInput): Promise<"recorded" | "duplicate" | "limited" | "invalid" | "unavailable"> {
    return this.#locked(async () => {
      const claim = inboundClaimOf(input);
      if (claim === undefined) return "invalid";
      if (this.#claims.has(claim.key) || this.#inboundIndex.has(claim.key)) return "duplicate";
      // 窓は、journal が行に付けるのと同じ時計（壁時計）で、queue の中で数える。呼び出し側の時計は受けない（ずれた時計で上限を外させない）。
      const nowMs = Date.now();
      const lastMinute = this.#claimTimes.filter((at) => at > nowMs - INBOUND_CLAIM_MINUTE_MS).length;
      const lastDay = this.#claimTimes.filter((at) => at > nowMs - INBOUND_CLAIM_DAY_MS).length;
      if (lastMinute >= INBOUND_CLAIM_PER_MINUTE || lastDay >= INBOUND_CLAIM_PER_DAY) return "limited";
      // 購入が journal にあればその `paymentId`（同じ quote の、持ち主の一致した購入だけを呼び出し側が渡す）。無ければ `claim:<key>`。
      const known = input.paymentId !== undefined && this.#intents.has(input.paymentId) ? input.paymentId : claimPaymentIdOf(claim.key);
      try {
        await this.#appendLocked(known, INBOUND_CLAIM_EVENT, {
          network: claim.network,
          asset: claim.asset,
          payTo: claim.payTo,
          tx: claim.tx,
          ...(claim.quoteId === undefined ? {} : { quoteId: claim.quoteId }),
          reason: claim.reason,
          rail: claim.rail,
        });
      } catch {
        return "unavailable";
      }
      return "recorded";
    });
  }

  /**
   * 返金の予定（`docs/refund-design.md` §6.2・§6.2b）。判定（`decideRefund`）と追記を同じ queue の中で行う: 判定が見た事実と、行を書く時の事実が同じ。
   * 行は状態・予算を変えない。書いた後、その受信の支払いは保留に入る（§6.3）。
   */
  planRefund(request: RefundPlanRequest, env: RefundEnv, chain?: unknown): Promise<{ readonly ok: true; readonly refund: RefundRecord } | { readonly ok: false; readonly code: RefundRefusal | "unavailable" }> {
    return this.#locked(async () => {
      // 印のある journal: 判定は Router が読んだ chain（`chain`。1 度だけ使える）と行だけから（設計 §2.6）。要求の中の同一性・根拠は使わない。
      if (this.#marked !== undefined) {
        const decided = this.#markedRefundDecision(request, env, chain, undefined);
        if (!decided.ok) return decided;
        return this.#writeRefundPlan(decided.plan, env, decided.observed);
      }
      const key = typeof request.inboundKey === "string" ? request.inboundKey : "";
      const members = [...(this.#inboundIndex.get(key) ?? [])];
      const siblings = members.map((paymentId) => this.#siblingOf(paymentId, env));
      const all = [...this.#intents.values()];
      const decision = decideRefund(request, {
        policy: env.policy,
        siblings,
        held: this.#refundHolds.has(key),
        claimRecorded: this.#claims.has(key),
        inProgress: all.filter((intent) => !isTerminal(intent.status) && intent.status !== "created").map(recipientOfIntent),
        activePurchases: this.#activePurchases,
        // journal から数える受取先は、範囲内の購入のものだけ（zUSDC・秘匿購入の受取先への申告は通さない）。
        knownRecipients: [...env.recipients, ...all.filter((intent) => isRefundScopeSibling(this.#siblingOf(intent.paymentId, env))).map(recipientOfIntent)],
        unindexedSettlements: [...this.#unindexedSettled].flatMap((paymentId) => {
          const intent = this.#intents.get(paymentId);
          return intent === undefined ? [] : [recipientOfIntent(intent)];
        }),
      });
      if (!decision.ok) return decision;
      return this.#writeRefundPlan(decision.plan, env, undefined);
    });
  }

  /** 予定の行を書く（列の中から呼ぶ）。 */
  async #writeRefundPlan(plan: RefundPlan, env: RefundEnv, observed: RefundObserved | undefined): Promise<{ readonly ok: true; readonly refund: RefundRecord } | { readonly ok: false; readonly code: "unavailable" }> {
    const refundId = (env.nextRefundId ?? randomUUID)();
    const { paymentId, ...rest } = plan;
    const row = { refundId, ...rest, ...(observed === undefined ? {} : { observed }) };
    // 書く前に、再生と同じ関数で行を確かめる（再生で起動を止める行を書かない）: id の形、id の重複、行の全体。
    if (!isRefundId(refundId) || this.#refunds.has(refundId) || applyRefundRow(undefined, REFUND_PLANNED_EVENT, row, paymentId, "") === undefined) {
      return { ok: false, code: "unavailable" };
    }
    try {
      await this.#appendLocked(paymentId, REFUND_PLANNED_EVENT, row);
    } catch {
      return { ok: false, code: "unavailable" };
    }
    const refund = this.#refunds.get(refundId);
    return refund === undefined ? { ok: false, code: "unavailable" } : { ok: true, refund };
  }

  /**
   * 印のある journal の返金の集合の保留を、返金の行 1 つで更新する（再生と追記の同じ遷移。`#applyRecord` の中だけ）。
   * - 予定の行は `observed` が要る（Router が chain を読んで書いた予定だけ）。保留の鍵は、その行の時点の行から作る、つながる組の全ての鍵
   *   （`#markedRefundComponent`: 取引の hash・集合の `authKey`・兄弟の全ての hash と `authKey`）。組が上限を超える・どれかの鍵が保留にある行は、
   *   再生でも受けない。後から組につながる注文（共有の hash を持つ）は、その鍵で保留に当たる。
   * - 署名の前の取り消し（`why: unsigned`）だけが、その予定の置いた鍵を放す。署名の許しの後の取り消しは放さない（2 つ目の署名を許さない）。
   */
  #applyMarkedRefundHold(event: string, next: RefundRecord): void {
    const observed = next.observed;
    if (observed === undefined) throw new Error(`journal: malformed ${event} row`);
    if (event === REFUND_PLANNED_EVENT) {
      const keys = this.#markedRefundComponent(next.inboundKey, next.network, observed.authKeys)?.keys;
      if (keys === undefined || keys.some((key) => this.#markedRefundHolds.has(key))) throw new Error(`journal: malformed ${event} row`);
      for (const key of keys) this.#markedRefundHolds.set(key, next.refundId);
      this.#markedRefundHoldKeys.set(next.refundId, Object.freeze([...keys]));
      return;
    }
    if (next.state === "cancelled" && next.cancelled?.why === "unsigned") {
      // 予定ごとの鍵は重ならない（予定の行は、どれかの鍵が保留にあれば受けない）。
      for (const key of this.#markedRefundHoldKeys.get(next.refundId) ?? []) this.#markedRefundHolds.delete(key);
      this.#markedRefundHoldKeys.delete(next.refundId);
    }
  }

  /** 受取先の履歴（設計 §2.6）: 今の設定の受取先、設定にある署名を返す形の受取先（§7.2）、登録した受取先（今と過去）、注文の受取先。 */
  #markedKnownRecipients(env: RefundEnv): RefundRecipient[] {
    return [
      ...env.recipients,
      ...(env.handoverRecipients ?? []),
      ...this.#handoverRecipients.values(),
      ...[...this.#intents.values()].filter((intent) => isRefundScopeSibling(this.#siblingOf(intent.paymentId, env))).map(recipientOfIntent),
    ];
  }

  /**
   * 兄弟と集合の保留の鍵（設計 §2.6）: 取引の hash と取引の全ての `authKey` から、共有する同一性（返金の索引の hash、注文の全ての hash = 受け付け・
   * 取り込み・載り直しの前後・索引に無い受け付けの hash、注文の `authKey`）で**推移的に**つながる注文の全部と、その全ての鍵。返金の索引
   * （`#inboundIndex`）は別名の更新に追従しないので、注文の hash の一覧も直接引く。注文が `MARKED_REFUND_COMPONENT_MAX_ORDERS` を超えたら `undefined`
   * （返さない）。chain を読む側（どの注文の上流用の署名を読むか）・判定・予定の行の保留（再生）が、同じこの関数を使う。
   */
  #markedRefundComponent(inboundKey: string, network: string, authKeys: readonly string[]): { readonly members: readonly string[]; readonly keys: readonly string[] } | undefined {
    return this.#markedRefundClosure([`tx:${inboundKey}`, ...authKeys.map((authKey) => `auth:${authKey}`)], network);
  }

  /**
   * 鍵の組（`tx:` と `auth:`）から、共有する同一性で推移的につながる注文の全部と、その全ての鍵（`#markedRefundComponent` の本体）。予定・署名の許し・
   * 再生の予定の行・発行などの述語（`#markedRefundHeld`）が、同じこの関数と同じ上限を使う。注文が上限を超えたら `undefined`。
   */
  #markedRefundClosure(start: readonly string[], network: string | undefined): { readonly members: readonly string[]; readonly keys: readonly string[] } | undefined {
    const marked = this.#marked;
    // 鍵 → 注文 と 注文 → 鍵 を、今の行から作る（取引の hash は `tx:` + 受信の鍵、authorization は `auth:` + authKey）。
    const ordersOfKey = new Map<string, Set<string>>();
    const keysOfOrder = new Map<string, Set<string>>();
    const link = (key: string, paymentId: string): void => {
      let orders = ordersOfKey.get(key);
      if (orders === undefined) ordersOfKey.set(key, (orders = new Set()));
      orders.add(paymentId);
      let keys = keysOfOrder.get(paymentId);
      if (keys === undefined) keysOfOrder.set(paymentId, (keys = new Set()));
      keys.add(key);
    };
    for (const [key, members] of this.#inboundIndex) for (const paymentId of members) link(`tx:${key}`, paymentId);
    for (const [paymentId, order] of marked?.orders ?? []) {
      for (const key of this.#markedHoldKeysOfOrder(paymentId, order.identities, network)) link(key, paymentId);
    }
    // 推移的な閉包（幅優先）。注文の数が上限を超えたら組を決めない（返さない）。
    const keys = new Set<string>(start);
    const members = new Set<string>();
    const queue = [...keys];
    while (queue.length > 0) {
      const key = queue.shift()!;
      for (const paymentId of ordersOfKey.get(key) ?? []) {
        if (members.has(paymentId)) continue;
        members.add(paymentId);
        if (members.size > MARKED_REFUND_COMPONENT_MAX_ORDERS) return undefined;
        for (const next of keysOfOrder.get(paymentId) ?? []) {
          if (keys.has(next)) continue;
          keys.add(next);
          queue.push(next);
        }
      }
    }
    return { members: [...members], keys: [...keys].sort() };
  }

  /**
   * 返金の chain の読み取りで、送信の側を読む注文（兄弟のうち、署名の前の記録のある注文と、その文）。読み手（handover の core）が、列の外で読む前に呼ぶ。
   * 読まなかった署名（ここに無い署名の記録・読んだ後に書かれた記録）は、判定が「確かめが無い」として断る（`authorization_unconfirmed`）。
   */
  markedRefundOutboundTargetsOf(inboundKey: string, network: string, authKeys: readonly string[]): readonly { readonly paymentId: string; readonly statement: MarkedSigningRecord }[] {
    return (this.#markedRefundComponent(inboundKey, network, authKeys)?.members ?? []).flatMap((paymentId) => {
      const statement = this.#marked?.orders.get(paymentId)?.authorization;
      return statement === undefined ? [] : [{ paymentId, statement }];
    });
  }

  /**
   * 印のある journal の返金の判定（予定と署名の許しの両方。設計 §2.6、タスク P-T5d）。列の中で呼ぶ。`chain` は Router が読んだ chain（1 度だけ使える）。
   * 1. 止まっていない。2. chain の読み取りがあり、要求の取引と network のもの。3. 資産が読んだ proxy。4. 対象を 1 つに決める（`refundTargetOf`）。
   * 5. 要求の購入は、対象の持ち主と同じ（省けば Router が決める）。6. 兄弟・集合の保留・受取先の履歴を行から作り、根拠は chain から作る。
   * 7. 既存の判定（`decideRefund`）に、印のある journal の決まり（兄弟の見届け・確かめ直し・発行・送信の側の確かめ）を渡す。
   * `own` は署名の許しの時の、その予定（自分の保留は数えない）。
   */
  #markedRefundDecision(request: RefundPlanRequest, env: RefundEnv, chainInput: unknown, own: RefundRecord | undefined): { readonly ok: true; readonly plan: RefundPlan; readonly observed: RefundObserved } | { readonly ok: false; readonly code: RefundRefusal } {
    const refuse = (code: RefundRefusal): { readonly ok: false; readonly code: RefundRefusal } => ({ ok: false, code });
    const marked = this.#marked!;
    if (this.markedHalted) return refuse("halted");
    if (this.recoveryPending) return refuse("recovery_pending");
    // 読み取りは、その段と対象のためのものだけ（予定の読み取りは予定に、署名の許しの読み取りはその予定の署名の許しに）。
    const step: RefundChainStep = own === undefined ? { step: "plan", inboundKey: String(request.inboundKey) } : { step: "sign", refundId: own.refundId, paymentId: own.paymentId };
    const chain = takeRefundChainEvidence(chainInput, step);
    if (chain === undefined) return refuse("chain_unverified");
    const network = chain.network;
    // 要求の取引の鍵（network と hash）が、読んだ取引のものであること（network の食い違いも鍵の食い違い。要求の network は `decideRefund` が鍵と照らす）。
    const inboundKey = inboundKeyOf(network, chain.transaction);
    if (inboundKey === undefined || request.inboundKey !== inboundKey) return refuse("chain_unverified");
    if (typeof request.asset !== "string" || !sameAddress(network, request.asset, chain.asset)) return refuse("out_of_scope");
    const known = this.#markedKnownRecipients(env);
    const ownerOf = (authKey: string): { readonly paymentId: string; readonly bound: BoundAuthorization } | undefined => {
      const paymentId = marked.authOwners.get(authKey);
      const bound = paymentId === undefined ? undefined : marked.orders.get(paymentId)?.bound;
      return paymentId === undefined || bound === undefined ? undefined : { paymentId, bound };
    };
    const target = refundTargetOf(network, chain.asset, chain.uses, ownerOf, known);
    if (!target.ok) return target;
    if (request.paymentId !== undefined && request.paymentId !== target.owner?.paymentId) return refuse("identity_mismatch");
    const authKeys = [...new Set(chain.uses.map((use) => use.authKey))].sort();
    const component = this.#markedRefundComponent(inboundKey, network, authKeys);
    if (component === undefined) return refuse("sibling_set_too_large");
    const members = component.members;
    // 集合の保留: つながる組の全ての鍵（取引の hash、集合の全ての `authKey`、兄弟の全ての hash と `authKey`）。自分の予定（署名の許しの時）の保留は数えない。
    const held = component.keys.some((key) => {
      const holder = this.#markedRefundHolds.get(key);
      return holder !== undefined && holder !== own?.refundId;
    });
    const siblingStates = new Map<string, MarkedSiblingState>();
    for (const id of members) {
      const order = marked.orders.get(id);
      if (order === undefined) continue;
      siblingStates.set(id, {
        reconciled: order.reconciled,
        displaced: order.displaced,
        recoveryOpen: this.#recoveryKindOf(id) !== undefined,
        issued: order.rows.includes(HANDOVER_ISSUED_EVENT),
        signed: !order.rows.includes(HANDOVER_AUTHORIZATION_EVENT) ? undefined : order.authorization === undefined ? "unreadable" : { from: order.authorization.statement.message.from, nonce: order.authorization.statement.message.nonce, signingDigest: order.authorization.signingDigest },
      });
    }
    const use = target.use;
    const evidence = { inbound: { block: { number: chain.inclusion.number.toString(), hash: chain.inclusion.hash }, amount: use.value, payTo: use.to, tx: chain.transaction, asset: chain.asset, from: use.from } };
    const all = [...this.#intents.values()];
    const decision = decideRefund(
      { ...request, paymentId: target.owner?.paymentId, evidence, ...(own !== undefined && own.paymentId === claimPaymentIdOf(inboundKey) ? { manualClaim: true } : {}) },
      {
        policy: env.policy,
        siblings: members.map((paymentId) => this.#siblingOf(paymentId, env)),
        held,
        claimRecorded: this.#claims.has(inboundKey),
        inProgress: all.filter((intent) => !isTerminal(intent.status) && intent.status !== "created").map(recipientOfIntent),
        activePurchases: this.#activePurchases,
        knownRecipients: known,
        unindexedSettlements: [...this.#unindexedSettled].flatMap((paymentId) => {
          const intent = this.#intents.get(paymentId);
          return intent === undefined ? [] : [recipientOfIntent(intent)];
        }),
        marked: { siblings: siblingStates, outboundCleared: (key) => refundChainOutboundCleared(chain, key) },
      },
    );
    if (!decision.ok) return decision;
    const observed: RefundObserved = Object.freeze({
      authKey: use.authKey,
      logIndex: String(use.transferLogIndex),
      authKeys: Object.freeze(authKeys),
      anchor: Object.freeze({ number: chain.anchor.number.toString(), hash: chain.anchor.hash }),
    });
    return { ok: true, plan: decision.plan, observed };
  }

  /**
   * 運用者が返金の取引に署名する直前（§6.1）。`planned` の予定にだけ書ける。印のある journal では、Router が読み直した chain（`chain`）と `env` で、
   * 予定の時と同じ判定（`#markedRefundDecision`）をもう一度通し、行が耐久に書けて控えがその行まで進んだ時だけ許す（設計 §2.4・§2.6）。
   */
  markRefundSigned(refundId: string, env?: RefundEnv, chain?: unknown): Promise<RefundStepResult> {
    return this.#refundStep(refundId, REFUND_SIGNED_EVENT, { refundId }, env, chain);
  }

  /** 送金が確定したあと。`signed` の予定にだけ書ける。 */
  recordRefundSent(refundId: string, txRef: unknown): Promise<RefundStepResult> {
    return this.#refundStep(refundId, REFUND_SENT_EVENT, { refundId, txRef });
  }

  /** 予定をやめる。署名の前なら根拠なし（`unsigned`）。署名の後は、成立しておらず今後も成立しえないことの根拠が要る（`cannot_settle`）。 */
  cancelRefund(refundId: string, evidence?: unknown): Promise<RefundStepResult> {
    const current = this.#refunds.get(refundId);
    const why = current?.state === "signed" ? "cannot_settle" : "unsigned";
    return this.#refundStep(refundId, REFUND_CANCELLED_EVENT, { refundId, why, ...(evidence === undefined ? {} : { evidence }) });
  }

  #refundStep(refundId: string, event: string, patch: Patch, env?: RefundEnv, chain?: unknown): Promise<RefundStepResult> {
    return this.#locked(async () => {
      const current = this.#refunds.get(refundId);
      if (current === undefined) return { ok: false, code: "not_found" };
      // 書く前に、再生と同じ関数で確かめる（書いた行は必ず再生できる）。
      if (applyRefundRow(current, event, patch, current.paymentId, "") === undefined) return { ok: false, code: "wrong_state" };
      // 印のある journal の署名の許し: 予定と同じ判定を、読み直した chain と今の行でもう一度（衝突は署名の許しの前に解く。設計 §2.6）。
      // 送金の記録（`refund_sent`）と取り消しには掛けない: 実行済みの送金を事実として記録することは、衝突の中でも常にできる。
      if (event === REFUND_SIGNED_EVENT && this.#marked !== undefined) {
        if (env === undefined) return { ok: false, code: "chain_unverified" };
        const decided = this.#markedRefundDecision(refundRequestOf(current), env, chain, current);
        if (!decided.ok) return decided;
        if (!sameMarkedRefund(current, decided.plan, decided.observed)) return { ok: false, code: "chain_stale" };
      }
      // 署名の印の直前に、宛先の条件（§6.2 の 5）を今の記録でもう一度確かめる（購入のある予定だけ）。予定を書いた後に返金先の読み方が変わった場合
      // （持ち主を確かめない版が書いた Solana の返金先 = `rv: 1` は読まない）、その予定には署名させない。保留は残る: 取り消して、根拠つきで書き直す。
      if (event === REFUND_SIGNED_EVENT) {
        const members = [...(this.#inboundIndex.get(current.inboundKey) ?? [])];
        // 申告から書いた予定（§6.2b）に、後から購入が結び付くことがある（保留で止まった購入）。その予定の送り主の根拠は `evidence.inbound.from`
        // （§6.2b が `evidence.payer` と同じに扱う）: 記録した返金先が 1 つに決まればそれが優先、決まらなければこの根拠で通す。
        const claimFrom = current.paymentId === claimPaymentIdOf(current.inboundKey) ? current.evidence.inbound.from : undefined;
        const operatorPayer = current.evidence.payer ?? (claimFrom === undefined ? undefined : { from: claimFrom, basis: "inbound.from" });
        // 上流が MPP の署名を返す形で、発行の予約まで進んだ購入が結び付いている予定には署名させない（予定の時と同じ規則。
        // 一貫した journal では、予定と予約の順序の検査でこの組は出来ない: 回復のための念押し）。保留は残る。取り消しはできる。
        // 予約・署名の前の記録の行があるのに注文の欄が読めない購入も同じ（方式が分からない = MPP かもしれない）。
        if (members.some((paymentId) => this.#mppHandoverReserved(paymentId) || this.#handoverReservationUnreadable(paymentId))) return { ok: false, code: "mpp_handover_reserved" };
        // 印のある journal: 宛先は記録した返金先（束縛した authorization の `from`）だけ。運用者の示した送り主では代えない（P-T5c）。
        if (members.length > 0 && !refundSigningDestinationSupported(this.#marked !== undefined, current.network, current.to, members.map((paymentId) => this.#refundPayerOf(paymentId)), operatorPayer)) {
          return { ok: false, code: "payer_unverified" };
        }
      }
      try {
        await this.#appendLocked(current.paymentId, event, patch);
      } catch {
        return { ok: false, code: "unavailable" };
      }
      // 印のある journal の署名の許しは、戻れない動き（設計 §2.4: 行の同期 → 控えの同期 → 戻れない動き）。行が書けたと答えた後でも、journal の追記が
      // 失敗していない・控えがこの行まで進んでいることを、許す直前にもう一度確かめる（届かなければ許さない: 行は残り、2 つ目の署名は無い）。
      if (event === REFUND_SIGNED_EVENT && this.#marked !== undefined && !this.#refundRowSynced(refundId)) return { ok: false, code: "unavailable" };
      // 同期を待つ間に、別の見届けが停止の柵を立てた: 許さない（行は残る。2 つ目の署名の許しは無い）。回復の柵は起動の時に決まり増えないので、
      // 判定の入口（`recovery_pending`）で足りる。
      if (event === REFUND_SIGNED_EVENT && this.#marked !== undefined && this.markedHalted) return { ok: false, code: "unavailable" };
      return { ok: true, refund: this.#refunds.get(refundId)! };
    });
  }

  /** 最後の行がこの返金の署名の許しの行で、journal の追記が失敗しておらず、控えがその行まで進んでいる。 */
  #refundRowSynced(refundId: string): boolean {
    const journal = this.#journal;
    if (!isMainnetJournal(journal) || journal.appendFailure() !== undefined) return false;
    const written = journal.records.at(-1);
    return written !== undefined && written.event === REFUND_SIGNED_EVENT && written.patch["refundId"] === refundId && journal.syncedCheckpoint().seq >= written.seq;
  }

  /** 返金の記録（読取だけの写し。予定を書いた順）。 */
  get refunds(): readonly RefundRecord[] {
    return [...this.#refunds.values()];
  }

  /** その受信の支払いが返金の保留に入っているか（取り消されていない予定か、送金済み。§6.3）。 */
  refundHeld(inboundKey: string | undefined): boolean {
    // 印のある journal は集合の保留も（署名の許しの後の取り消しでも消えない）。
    return inboundKey !== undefined && (this.#refundHolds.has(inboundKey) || this.#markedRefundHolds.has(`tx:${inboundKey}`));
  }

  /**
   * 上流が MPP の署名を返す形が、発行の予約まで進んだか（`docs/handover-mpp-upstream-design.md` §7）。厳しい側に倒す:
   * 予約の行・intent の欄・署名の前の記録の行のどれか 1 つで足りる。署名の前の記録の行は MPP だけが書くので、
   * その行があれば、注文の欄が読めなくても（`rail` が分からなくても）印を付ける。
   */
  #mppHandoverReserved(paymentId: string): boolean {
    if (this.#handoverTempoAuthorized.has(paymentId)) return true;
    const handover = this.#intents.get(paymentId)?.handover;
    if (handover?.rail !== "mpp") return false;
    return this.factsOf(paymentId).handoverReserved || this.#handoverReserved.has(paymentId) || handover.reservation !== undefined || handover.tempoAuthorization !== undefined || handover.issuance !== undefined;
  }

  /** 発行の予約・署名の前の記録の行があるのに、注文の欄が無い（読めない）: 上流の方式を言えない。 */
  #handoverReservationUnreadable(paymentId: string): boolean {
    return this.#intents.get(paymentId)?.handover === undefined && (this.#handoverReserved.has(paymentId) || this.#handoverTempoAuthorized.has(paymentId));
  }

  /** 判定に渡す兄弟の 1 件（§6.2）。どの種類にも読めない intent は `unreadable`。 */
  /**
   * 返金の宛先として記録した払った者。注文の `source.payer`（決済の行が書いた値）、無ければ印のある journal の注文の束縛した authorization の `from`
   * （`paid_finalized` で決まった注文など、`source_settled` の無い注文でも、払った者は束縛の行が決めている）。
   */
  #refundPayerOf(paymentId: string): string | undefined {
    const payer = this.#intents.get(paymentId)?.source.payer;
    if (payer !== undefined) return payer;
    return this.#marked === undefined ? undefined : this.#marked.orders.get(paymentId)?.bound?.from;
  }

  #siblingOf(paymentId: string, env: RefundEnv): RefundSibling {
    const intent = this.#intents.get(paymentId);
    const facts = this.factsOf(paymentId);
    if (intent === undefined) {
      return { paymentId, kind: "unreadable", status: "unknown", destinationOutcome: "unknown", source: { network: "", asset: "", amount: "", payTo: "" }, destinationRecorded: false, facts };
    }
    // 発行の予約・署名の前の記録の行があるのに、注文の欄が無い: どの種類とも言えない（静的・動的として読まない）。
    const orphanedHandover = this.#handoverReservationUnreadable(paymentId);
    const invalid = intent.privateInvalid === true || intent.handoverInvalid === true || intent.dynamicInvalid === true || orphanedHandover;
    const marks = [intent.private !== undefined, intent.handover !== undefined].filter(Boolean).length;
    const kind: RefundSibling["kind"] =
      invalid || marks > 1 ? "unreadable" : intent.private !== undefined ? "private" : intent.handover !== undefined ? "handover" : intent.dynamic !== undefined ? "dynamic" : "static";
    let sourceRail: string | undefined;
    try {
      sourceRail = env.sourceRailOf(intent);
    } catch {
      sourceRail = undefined;
    }
    const selected: unknown = intent.destination?.selectedOffer;
    const scheme = selected !== null && typeof selected === "object" ? (selected as Record<string, unknown>)["scheme"] : undefined;
    const mppHandoverReserved = this.#mppHandoverReserved(paymentId);
    return {
      paymentId,
      kind,
      ...(typeof sourceRail === "string" ? { sourceRail } : {}),
      status: intent.status,
      destinationOutcome: intent.destination?.outcome ?? "unknown",
      source: { network: intent.source.network, asset: intent.source.asset, amount: intent.source.amount, payTo: recipientOfIntent(intent).payTo, ...(this.#refundPayerOf(paymentId) === undefined ? {} : { payer: this.#refundPayerOf(paymentId)! }) },
      // 署名の前の記録が効くのは、x402 の `exact` を EVM に送る送信だけ（§4.2）。
      destinationRecorded: scheme === "exact" && networkFamilyOf(intent.destination?.network ?? "") === "evm",
      ...(mppHandoverReserved ? { mppHandoverReserved: true } : {}),
      facts,
    };
  }

  /**
   * 返金の一覧（`docs/refund-design.md` §7・§8）。受信が settle 済みの購入を、受信の支払いごとにまとめて区分する。購入の無い申告も 1 件ずつ出す。
   * 読むだけ。返金先（`payer`）と受取先は出すが、credential・`ownerKey`・根拠は出さない。
   */
  refundCandidates(env: RefundEnv): readonly RefundCandidate[] {
    const running = [...this.#intents.values()].filter((intent) => !isTerminal(intent.status) && intent.status !== "created");
    const refundOf = (key: string): RefundCandidate["refund"] => {
      const refunds = [...this.#refunds.values()].filter((refund) => refund.inboundKey === key);
      const live = refunds.find((refund) => refund.state !== "cancelled") ?? refunds.at(-1);
      return live === undefined ? undefined : { refundId: live.refundId, state: live.state, ...(live.txRef === undefined ? {} : { txRef: live.txRef }) };
    };
    const groups = new Map<string, string[]>();
    for (const paymentId of this.#settledAt.keys()) {
      const key = this.#facts.get(paymentId)?.inboundKey;
      const group = key ?? `payment:${paymentId}`;
      groups.set(group, [...(groups.get(group) ?? []), paymentId]);
    }
    const out: RefundCandidate[] = [];
    for (const [group, members] of groups) {
      const siblings = members.map((paymentId) => this.#siblingOf(paymentId, env));
      const inboundKey = group.startsWith("payment:") ? undefined : group;
      // 自分自身は「同じ受取先の進行中の購入」に数えない（自分が進行中なら `not_terminal` で出る）。
      const others = running.filter((intent) => !members.includes(intent.paymentId)).map(recipientOfIntent);
      const { class: cls, notes } = classifyRefundCandidate(siblings, others, inboundKey !== undefined);
      const first = siblings[0]!;
      // 同じ返金先かは、判定と同じ見方（EVM は大文字・小文字を区別しない）で比べる。
      const recordedPayers = siblings.map((sibling) => sibling.source.payer).filter((payer): payer is string => payer !== undefined);
      const payers = recordedPayers.length > 0 && recordedPayers.every((payer) => sameAddress(first.source.network, payer, recordedPayers[0])) ? [recordedPayers[0]!] : recordedPayers;
      const refund = inboundKey === undefined ? undefined : refundOf(inboundKey);
      out.push({
        ...(inboundKey === undefined ? {} : { inboundKey }),
        paymentIds: members,
        class: cls,
        notes,
        network: first.source.network,
        asset: first.source.asset,
        amount: first.source.amount,
        payTo: first.source.payTo,
        ...(payers.length === 1 ? { payer: payers[0]! } : {}),
        settledAt: members.map((paymentId) => this.#settledAt.get(paymentId)!).sort()[0]!,
        ...(refund === undefined ? {} : { refund }),
      });
    }
    // 受信の settle に進んだが、settle の行が無い購入（要件 §3.2・FR-R5「受信の settle が不明のもの」）: チェーンでは入金しているかもしれない。
    // 終端が `unknown` なら U（`payTo` への入金を確かめる）、まだ終端でなければ進行中。settle しなかったと確定した終端（`source_failed` など）は出さない。
    for (const [paymentId, pendingAt] of this.#sourcePendingAt) {
      if (this.#settledAt.has(paymentId)) continue;
      const sibling = this.#siblingOf(paymentId, env);
      const terminal = isTerminal(sibling.status);
      if (terminal && sibling.status !== "unknown") continue;
      const outOfScope = sibling.kind === "private" || (sibling.sourceRail !== undefined && sibling.sourceRail !== "x402" && sibling.sourceRail !== "mpp");
      out.push({
        paymentIds: [paymentId],
        class: outOfScope ? "out_of_scope" : terminal ? "U" : "in_progress",
        notes: outOfScope ? ["zusdc_or_private"] : terminal ? ["inbound_settle_unknown", "no_inbound_key"] : ["not_terminal"],
        network: sibling.source.network,
        asset: sibling.source.asset,
        amount: sibling.source.amount,
        payTo: sibling.source.payTo,
        pendingAt,
      });
    }
    for (const claim of this.#claims.values()) {
      if (this.#inboundIndex.has(claim.key)) continue;
      const { class: cls, notes } = classifyRefundCandidate([], [], true);
      const refund = refundOf(claim.key);
      out.push({ inboundKey: claim.key, paymentIds: [], class: cls, notes, network: claim.network, asset: claim.asset, payTo: claim.payTo, claimedAt: claim.at, ...(refund === undefined ? {} : { refund }) });
    }
    return out;
  }

  /** 申告の一覧（読取だけの写し。書いた順）。 */
  get inboundClaims(): readonly RecordedInboundClaim[] {
    return [...this.#claims.values()];
  }

  #indexInbound(inboundKey: string, paymentId: string): void {
    const members = this.#inboundIndex.get(inboundKey);
    if (members === undefined) this.#inboundIndex.set(inboundKey, new Set([paymentId]));
    else members.add(paymentId);
  }

  /**
   * 実行中の購入の計数（`docs/refund-design.md` §6.2 の 7。メモリ上だけ）。credential を受け取った処理は、最初の検査の前から関数の終わりまでここに入る。
   * 動的な購入は昇格の前（journal に行が無いうち）に verify を走らせ、署名を返す形は `created` のまま上流を読みに行くので、journal の状態だけでは見えない。
   * 返金の予定は、この数が 0 の時だけ書ける。受取先ごとではなく全体で数える（設計より厳しい側）。返す関数は 1 回だけ効く。
   */
  beginPurchase(): () => void {
    this.#activePurchases += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#activePurchases -= 1;
    };
  }

  get activePurchases(): number {
    return this.#activePurchases;
  }
  #activePurchases = 0;

  /** 返金の判定に使う事実（読取だけ。行の無い購入は空の事実 = 何も言えない）。 */
  factsOf(paymentId: string): PurchaseFacts {
    return this.#facts.get(paymentId) ?? EMPTY_FACTS;
  }

  /** その受信の支払いを参照する `paymentId`（読取だけの写し）。 */
  paymentsOfInbound(inboundKey: string): readonly string[] {
    return [...(this.#inboundIndex.get(inboundKey) ?? [])];
  }

  /**
   * 受信で消費した署名の集合（読取だけ。`source_settled` の行から復元・追記で更新）。**裏の Set は渡さない**: 返すのは生きた読取専用の facade
   * （`add`・`delete`・`clear` を持たない）。JavaScript から cast しても journal の行無しに replay の防御を変えられない。
   */
  get settledSourceTxRefs(): ReadonlySet<string> {
    return this.#settledSourceTxRefsView;
  }
  readonly #settledSourceTxRefsView: ReadonlySet<string>;

  /**
   * journal への追記をこの store に一本化し、単一 mutex で直列化する。
   * 同一性検査と append を不可分にし、メモリへ反映するのは**永続化された行そのもの**
   * （呼び出し側が持つ可変オブジェクトではない）。
   */
  append(paymentId: string, event: string, patch: Patch, onTime?: () => boolean): Promise<void> {
    return this.#enqueueAppend(paymentId, event, patch, undefined, onTime);
  }

  /**
   * `append` の中身。`recoveryToken` は、確かめ直しの口（`runObservationRecovery` の `write`）だけが渡す。`onTime`（印のある journal の、期限の
   * ある行だけ。設計 §3）は、列の順が来て**書き始める直前**に同期に確かめる。偽なら 1 バイトも書かずに `StageDeadlineError`（ほかの注文の書き込みの
   * 遅れが、検査の後に取り置きを食った時に、境を過ぎて書かない）。
   */
  #enqueueAppend(paymentId: string, event: string, patch: Patch, recoveryToken: object | undefined, onTime?: () => boolean): Promise<void> {
    const appended = this.#queue.then(() => this.#appendLocked(paymentId, event, patch, recoveryToken, onTime));
    this.#queue = appended.then(
      () => undefined,
      () => undefined,
    );
    return appended;
  }

  async #appendLocked(paymentId: string, event: string, patch: Patch, recoveryToken?: object, onTime?: () => boolean): Promise<void> {
    // 衝突する `created` は 1 バイトも書かずに拒否する。
    if (event === "created") {
      this.#assertFreshIdentity(paymentId, asString(patch["quoteId"]));
      // この口: 昇格した注文の値は永久にその注文のもの（設計 §4.1）。同じ digest の 2 つ目は書かない。
      const digest = handoverDigestOf(patch);
      if (digest !== undefined && this.#handoverOrders.has(digest)) throw new HandoverOrderCollisionError();
    }
    // 返金の保留（`docs/refund-design.md` §6.3）: 送信の開始の行は、保留に入った受信の支払いの購入には書かない（`deliver` の検査の後に予定が書かれた場合のため）。
    if (event === "destination_pending" && this.#heldPayment(paymentId)) throw new RefundHoldError();
    if (this.#marked !== undefined) {
      // 印のある journal: 行の正準の写し（journal が書くバイト列そのもの）を 1 度だけ作り、その行で store の 1 行の遷移を作る。受けなければ
      // 1 バイトも書かない。受ければ、その写しのバイト列だけを書き（呼ぶ側の object は 2 度と直列化しない）、書けた後に遷移の後の状態を公開する。
      // 書いた後に失敗しうる検査は残らない（遷移が、記録の reducer と store の既存の検査の全てを含む）。
      const journal = this.#journal;
      if (!isMainnetJournal(journal)) throw new Error("marked store over an unmarked journal");
      const prepared = journal.prepareRow({ paymentId, event, patch });
      // 生きた追記だけの決まり（予算の上限。設計 §7.3、タスク P-T8）: 予算の予約の行は、置いた上限と、行から数えた今の数（記録の `reservations`。
      // 再起動の後も、読み込んだ行から同じ関数で数え直した値）で、書く前に判定する。追記の列の中なので、判定と書き込みの間に別の行は入らない
      // （同時の 2 つの注文が、最後の 1 枠を両方は取れない）。上限を置いていない store は書かない。足の形が読めない行は判定に掛けず、記録の reducer が
      // 形で拒む。ほかの拒否より先に見る（予算で断る行を、停止や回復の柵の理由で隠さない）。
      if (event === "created" || event === HANDOVER_BUDGET_RESERVED_EVENT) {
        const limits = this.#markedLimits;
        if (limits === undefined) throw new MarkedBudgetRefusedError("budget_limits_unset");
        // 注文の行: 1 件の額を承認の式で確かめる（再起動の時に `setMarkedLimits` が当て直す判定と同じ）。事実が読めない行は判定に掛けず、記録の
        // reducer が形で拒む。
        if (event === "created") {
          const created = markedCreatedFactsOf(paymentId, prepared.record.patch);
          const amounts = created === undefined ? undefined : markedOrderAmountsRefusalOf(limits, created);
          if (amounts !== undefined) throw new MarkedBudgetRefusedError(amounts);
        }
        if (event === HANDOVER_BUDGET_RESERVED_EVENT) {
          const reservation = handoverBudgetLegsOf(prepared.record.patch);
          if (reservation !== undefined) {
            const checked = reservationCheckOf(limits.budget, budgetUsageOf(this.#marked.reservations), reservation.legs);
            if (!checked.ok) throw new MarkedBudgetRefusedError(checked.reason);
          }
        }
      }
      // 生きた追記だけの決まり（再生には掛けない）: 今の設定の署名者と違う署名者の注文は、作らない・決済を始めない。
      const rowSigner = this.#signerOfLiveRow(prepared.record);
      if (rowSigner !== undefined && rowSigner !== this.#liveOutboundSigner) throw new OutboundSignerChangedError();
      // 生きた追記だけの決まり: 止まっている（`markedHalted`）のに、停止の行がまだ無い・書けなかった間は、停止の行があれば reducer が拒む行を、同じ理由で
      // 拒む。停止の行が効いている時は、記録の reducer の述語だけが拒む（同じ決まりを 2 か所で重ねない: reducer の述語を外した変更を、ここが隠さない）。
      const haltStopped = this.markedHalted && this.#marked.halt.halted === undefined ? UNRECORDED_HALT_STOPS.get(event) : undefined;
      if (haltStopped !== undefined) throw new MarkedRowRefusedError(haltStopped, event, prepared.record.seq);
      // 生きた追記だけの決まり: 回復の柵の中（`recoveryPending`）も、同じ行を同じ理由で拒む（行だけを見る reducer は、読み込んだ位置を知らない）。
      // 通すのは 1 つだけ: 確かめ直しの操作が今持っている注文の `source_settled`（その結果の行。これが書けないと柵が下りない。この注文は発行へ進まない）。
      const recoveryStopped = this.recoveryPending && !(event === "source_settled" && this.#ownedByRecovery(paymentId, recoveryToken)) ? UNRECORDED_HALT_STOPS.get(event) : undefined;
      if (recoveryStopped !== undefined) throw new MarkedRowRefusedError(recoveryStopped, event, prepared.record.seq);
      // 生きた追記だけの決まり（持ち主）: 確かめ直しの済んでいない注文の、決済・証拠・発行・見届けの行（閉じる行・`unknown` を含む）は、確かめ直しの操作
      // （`runObservationRecovery`）だけが書く。ほかの所が書けると、確かめずに柵が下りる。保管の期限の行と返金の行は対象でない（`isMarkedObservationRow`）。
      if (this.#recoveryKindOf(paymentId) !== undefined && !this.#ownedByRecovery(paymentId, recoveryToken) && isMarkedObservationRow(event)) throw new MarkedRowRefusedError("recovery_owned", event, prepared.record.seq);
      const next = this.#stagedTransition(prepared.record);
      // 期限のある行（設計 §3）: 書き始める直前の、境の検査（列の待ちの後）。
      if (onTime !== undefined && !onTime()) throw new StageDeadlineError(event);
      await journal.appendPrepared(prepared);
      this.#installRowState(next);
      return;
    }
    await this.#journal.append({ paymentId, event, patch });

    // journal が凍結して保持している行を読み戻して適用する。
    const written = this.#journal.records.at(-1);
    if (written === undefined || written.paymentId !== paymentId || written.event !== event) {
      throw new Error("journal record mismatch after append");
    }
    this.#applyRow(written);
  }

  /**
   * 署名する message の hash を**署名の前に**排他的に予約する（送信の設計 §2.5、FR-37）。同じ `#queue` の中で
   * 未使用の検査 → journal への追記（fsync）→ 索引の更新を不可分に行う。journal に書けなければ `unavailable`（Set にも入れない）。
   * 同じ hash は、別の購入からでも同じ購入からでも `collision`。対象の intent が `destination_pending` でなければ `unavailable`。
   */
  reserveMessage(paymentId: string, messageHash: string): Promise<MessageReservation> {
    const reserved = this.#queue.then(() => this.#reserveLocked(paymentId, messageHash));
    this.#queue = reserved.then(
      () => undefined,
      () => undefined,
    );
    return reserved;
  }

  async #reserveLocked(paymentId: string, messageHash: string): Promise<MessageReservation> {
    if (!MESSAGE_HASH_PATTERN.test(messageHash)) return "unavailable";
    const intent = this.#intents.get(paymentId);
    if (intent === undefined || intent.status !== "destination_pending") return "unavailable";
    if (this.#messageHashes.has(messageHash)) return "collision";
    try {
      // queue の中から公開の `append()` を待たない（自己待機になる）。内部の追記を直接呼ぶ。
      await this.#appendLocked(paymentId, MESSAGE_RESERVED_EVENT, { messageHash });
    } catch {
      return "unavailable";
    }
    return "reserved";
  }

  /**
   * 秘匿購入の発行予約（設計 §7.1、要件 FR-Z06）: 同じ `#queue` の中で、intent と受信支払いの両方の未使用を検査 → journal への追記（fsync）→ 両集合の更新を
   * 不可分に行う。どちらかが使用済みなら `collision`（別の発行が既にある）。journal に書けなければ `unavailable`（集合には入れない。呼び出し側は `unknown` に写す）。
   * 対象の intent が `source_settled` で `private` 欄を持つのでなければ `unavailable`。
   */
  reservePrivateIssuance(paymentId: string, intentSha256: string, inboundIdentity: string, proxy?: ProxyReservation): Promise<MessageReservation> {
    const reserved = this.#queue.then(() => this.#reservePrivateLocked(paymentId, intentSha256, inboundIdentity, proxy));
    this.#queue = reserved.then(
      () => undefined,
      () => undefined,
    );
    return reserved;
  }

  async #reservePrivateLocked(paymentId: string, intentSha256: string, inboundIdentity: string, proxy: ProxyReservation | undefined): Promise<MessageReservation> {
    if (!HEX64.test(intentSha256) || inboundIdentity === "") return "unavailable";
    const intent = this.#intents.get(paymentId);
    if (intent === undefined || intent.status !== "source_settled" || intent.private === undefined || intent.private.intentSha256 !== intentSha256) return "unavailable";
    // proxy 型は宛先が必須、MPC 型は禁止（設計 §8）。形も書く前に確かめる（読み戻しで起動を止める行を書かない）。
    if ((intent.private.tlsMode === "proxy") !== (proxy !== undefined)) return "unavailable";
    if (proxy !== undefined) {
      const checked = proxyReservationOf({ providerAddr: proxy.providerAddr, vettedAddress: proxy.vettedAddress });
      if (checked === undefined || checked === "malformed") return "unavailable";
    }
    // 返金の保留（`docs/refund-design.md` §6.3）は、使用済みの受信支払いと同じ扱い（予約しない）。
    if (this.#issuedIntents.has(intentSha256) || this.#consumedInbound.has(inboundIdentity) || this.#heldPayment(paymentId)) return "collision";
    try {
      await this.#appendLocked(paymentId, PRIVATE_RESERVED_EVENT, { intentSha256, inboundIdentity, ...(proxy === undefined ? {} : { proxy: { providerAddr: proxy.providerAddr, vettedAddress: proxy.vettedAddress } }) });
    } catch {
      return "unavailable";
    }
    return "reserved";
  }

  /**
   * この口の発行予約（設計 `docs/credential-handover-design.md` §5.4 の 4、要件 FR-H9）: 同じ `#queue` の中で、注文（`#issuedOrders`）と受信支払い
   * （`#consumedInbound`。**秘匿購入の予約と同じ集合**）の両方の未使用を検査 → journal への追記（fsync）→ 両集合の更新を不可分に行う。
   * どちらかが使用済みなら `collision`。journal に書けなければ `unavailable`（集合には入れない。呼び出し側は `unknown` に写す）。
   * 対象の intent が `source_settled` でこの注文の `handover` 欄を持つのでなければ `unavailable`。
   */
  reserveHandoverIssuance(paymentId: string, orderDigest: string, inboundIdentity: string, onTime?: () => boolean): Promise<MessageReservation | "held" | "late"> {
    return this.#locked(() => this.#reserveHandoverLocked(paymentId, orderDigest, inboundIdentity, onTime));
  }

  /** その購入の受信の支払いが返金の保留に入っているか（同じ queue の中で読む）。 */
  #heldPayment(paymentId: string): boolean {
    // 印のある journal の注文: 答えは 1 つ（記録の reducer の述語・発行の列と同じ）。この注文に結び付いた全ての取引の hash（`markedHoldIdentitiesOf`）で探す。
    const order = this.#marked?.orders.get(paymentId);
    if (order !== undefined) return this.#markedRefundHeld(paymentId, markedHoldIdentitiesOf(order));
    const inboundKey = this.#facts.get(paymentId)?.inboundKey;
    if (inboundKey !== undefined) return this.refundHeld(inboundKey);
    // settle 済みなのに鍵を作れなかった購入（取引の参照が形どおりでない）: どの支払いか言えないので、
    // **同じ受取先**に取り消されていない予定・送金済みが 1 つでもあれば、保留として扱う（厳しい側）。
    if (!this.#unindexedSettled.has(paymentId)) return false;
    const intent = this.#intents.get(paymentId);
    if (intent === undefined) return false;
    const own = recipientOfIntent(intent);
    for (const refund of this.#refunds.values()) {
      if (refund.state !== "cancelled" && this.#refundHolds.has(refund.inboundKey) && sameRecipient({ network: refund.network, asset: refund.asset, payTo: refund.evidence.inbound.payTo }, own)) return true;
    }
    return false;
  }

  /** その購入が返金の保留に入っているか（§6.3）。鍵のある購入は鍵で、鍵を作れなかった購入は受取先で見る。 */
  refundHeldPayment(paymentId: string): boolean {
    return this.#heldPayment(paymentId);
  }

  /** `onTime`（印のある journal の注文。設計 §3 の「予約を書く」）が偽なら、1 バイトも書かずに `late`。 */
  async #reserveHandoverLocked(paymentId: string, orderDigest: string, inboundIdentity: string, onTime?: () => boolean): Promise<MessageReservation | "held" | "late"> {
    if (!HEX64.test(orderDigest) || inboundIdentity === "") return "unavailable";
    const intent = this.#intents.get(paymentId);
    if (intent === undefined || intent.status !== "source_settled" || intent.handover === undefined || intent.handover.orderDigest !== orderDigest) return "unavailable";
    if (intent.handover.reservation !== undefined || this.#handoverReserved.has(paymentId)) return "unavailable";
    // 返金の保留（`docs/refund-design.md` §6.3）: この受信の支払いに返金の予定・送金済みがあれば、発行を予約しない（署名に進まない）。
    if (this.#heldPayment(paymentId)) return "held";
    if (this.#issuedOrders.has(orderDigest) || this.#consumedInbound.has(inboundIdentity)) return "collision";
    try {
      await this.#appendLocked(paymentId, HANDOVER_RESERVED_EVENT, { orderDigest, inboundIdentity }, undefined, onTime);
    } catch (error) {
      return error instanceof StageDeadlineError ? "late" : "unavailable";
    }
    return "reserved";
  }

  /** `#queue` の中で 1 つの仕事を走らせる（検査 → append → 反映を不可分にする）。 */
  #locked<T>(work: () => Promise<T>): Promise<T> {
    const done = this.#queue.then(work);
    this.#queue = done.then(
      () => undefined,
      () => undefined,
    );
    return done;
  }

  /**
   * 発行の記録（設計 §5.4 の 8。保管に書いた**後**に呼ぶ）。書くのは名前・sha256・期限・大きさだけ（署名の値は受け取らない）。
   * - `recorded`: 行が耐久に書け、状態は `credential_issued`
   * - `unavailable`: 前提を満たさない（予約済みで `source_settled` の、この口の注文でない・形が違う）。**1 バイトも書いていない**
   * - reject: journal への追記が失敗・成否不明（設計 §6.4: 呼び出し側は保管のファイルを消さず、実行を閉じる）
   */
  recordHandoverIssued(paymentId: string, issued: HandoverIssuedRecord): Promise<"recorded" | "unavailable"> {
    return this.#locked(async () => {
      // 印のある journal の行は `signingDigest` を持つ（設計 §2.4。呼ぶ側が、公開する credential から確かめた値。署名の前の記録の値と同じでなければ、
      // 記録の reducer が拒む）。testnet の行は今までどおり 4 つの欄だけ。
      const patch = {
        headerName: issued.headerName,
        headerSha256: issued.headerSha256,
        expiresAtMs: issued.expiresAtMs,
        storedBytes: issued.storedBytes,
        ...(this.#marked === undefined ? {} : { signingDigest: issued.signingDigest }),
      };
      const intent = this.#intents.get(paymentId);
      if (handoverIssuanceOf(patch) === undefined || intent === undefined || intent.status !== "source_settled" || intent.handover?.reservation === undefined || intent.handover.issuance !== undefined) {
        return "unavailable";
      }
      // 上流が MPP の注文は、署名の前の記録が書けている場合だけ発行にできる。
      if (intent.handover.rail === "mpp" && intent.handover.tempoAuthorization === undefined) return "unavailable";
      try {
        await this.#appendLocked(paymentId, HANDOVER_ISSUED_EVENT, patch);
      } catch (error) {
        // 記録の reducer が受けない行は、書く前に断っている（1 バイトも書いていない）: 成否不明ではなく `unavailable`。
        if (error instanceof MarkedRowRefusedError) return "unavailable";
        throw error;
      }
      return "recorded";
    });
  }

  /**
   * 署名の前の記録（`docs/handover-mpp-upstream-design.md` §5.4。rail の署名口の `beforeSign` だけが呼ぶ）。fsync まで待つ。
   * - `recorded`: 行が耐久に書けた
   * - `unavailable`: 前提を満たさない（上流が MPP の、予約済み・未発行・`source_settled` の注文でない、既に 1 行ある、形が違う）。**1 バイトも書いていない**
   * - `held`: この受信の支払いが返金の保留に入っている（取り消されていない予定か、送金済み）。**1 バイトも書いていない**
   * - reject: journal への追記が失敗・成否不明
   * どの失敗でも、呼び出し側（`beforeSign`）は投げる（鍵は呼ばれない）。
   */
  recordHandoverTempoAuthorization(paymentId: string, record: HandoverTempoAuthorizationRecord): Promise<"recorded" | "unavailable" | "held"> {
    return this.#locked(async () => {
      const authorization = handoverTempoAuthorizationOf(record);
      const intent = this.#intents.get(paymentId);
      const handover = intent?.handover;
      const reservation = handover?.reservation;
      if (authorization === undefined || intent === undefined || handover === undefined || intent.status !== "source_settled" || handover.rail !== "mpp" || reservation === undefined) return "unavailable";
      // 1 購入に 1 行まで（形の違う行が既にある購入も含む）。発行の後には書かない。
      if (handover.tempoAuthorization !== undefined || handover.issuance !== undefined || this.#handoverTempoAuthorized.has(paymentId)) return "unavailable";
      // 返金の保留（`docs/refund-design.md` §6.3、`docs/handover-mpp-upstream-design.md` §7）: 予約の後・鍵の前のこの境界でも見る。
      // 保留中なら行を書かない（呼び出し側は投げるので、鍵は呼ばれない）。返金の予定の追記と同じ queue の中。
      if (this.#heldPayment(paymentId)) return "held";
      await this.#appendLocked(paymentId, HANDOVER_TEMPO_AUTHORIZATION_EVENT, { orderDigest: reservation.orderDigest, inboundIdentity: reservation.inboundIdentity, authorization });
      return "recorded";
    });
  }

  /**
   * 署名の期限の行（設計 §6.2。保管のファイルを削除した**後**に呼ぶ）。状態は変えない。既に行があれば何も書かずに `recorded`。
   * 発行の記録の無い購入は `unavailable`（書かない）。journal の失敗は reject。
   */
  recordHandoverCredentialExpired(paymentId: string): Promise<"recorded" | "unavailable"> {
    return this.#locked(async () => {
      const handover = this.#intents.get(paymentId)?.handover;
      if (handover?.issuance === undefined) return "unavailable";
      if (handover.expired === true) return "recorded";
      await this.#appendLocked(paymentId, HANDOVER_EXPIRED_EVENT, {});
      return "recorded";
    });
  }

  /**
   * この口の USDC の受取先を登録する（設計 §5.3）。未登録なら 1 行（`registered`）、登録済みなら書かない（`existing`）。journal の失敗は reject。
   */
  registerHandoverRecipient(recipient: HandoverRecipient): Promise<"registered" | "existing"> {
    return this.#locked(async () => {
      const { network, asset, payTo } = recipient;
      if (typeof network !== "string" || network === "" || typeof asset !== "string" || asset === "" || typeof payTo !== "string" || payTo === "") {
        throw new Error("handover recipient must have a network, an asset and a payTo");
      }
      if (this.#handoverRecipients.has(recipientKey(network, asset, payTo))) return "existing";
      await this.#appendLocked(HANDOVER_RECIPIENT_KEY, HANDOVER_RECIPIENT_EVENT, { network, asset, payTo });
      return "registered";
    });
  }

  /** 登録済みの（今または過去の）この口の受取先。 */
  handoverRecipients(): readonly HandoverRecipient[] {
    return [...this.#handoverRecipients.values()];
  }

  /** 登録済みの受取先か（network は完全一致、資産と address は大文字小文字を区別しない）。 */
  hasHandoverRecipient(network: string, asset: string, payTo: string): boolean {
    return this.#handoverRecipients.has(recipientKey(network, asset, payTo));
  }

  /**
   * 未決済の昇格の数（設計 §5.1 の 4）: 昇格した（`created` の行がある）が `source_settled` に至っていないこの口の注文のうち、
   * `created` の行の時刻が直近 `windowMs`（既定 24 時間）のもの。journal の行だけから数え直せる。時刻の読めない行は数える（fail closed）。
   */
  unsettledHandoverPromotions(nowMs: number, windowMs: number = HANDOVER_UNSETTLED_WINDOW_MS): number {
    let count = 0;
    for (const [paymentId, createdAt] of this.#handoverCreatedAt) {
      if (this.#handoverSettled.has(paymentId)) continue;
      if (Number.isNaN(createdAt) || createdAt > nowMs - windowMs) count += 1;
    }
    return count;
  }

  /** `orderDigest` → 購入（設計 §4.1。journal の側の索引）。 */
  handoverByOrderDigest(orderDigest: string): HandoverOrderLookup {
    const found = this.#handoverOrders.get(orderDigest);
    if (found === undefined) return { kind: "none" };
    return found === AMBIGUOUS ? { kind: "ambiguous" } : { kind: "found", paymentId: found };
  }

  /** この口の注文の、再生した行から導く状態の一覧（設計 §8。起動時の保管との照合に使う）。 */
  handoverIntents(): readonly HandoverIntentState[] {
    const states: HandoverIntentState[] = [];
    for (const paymentId of this.#handoverCreatedAt.keys()) {
      const intent = this.#intents.get(paymentId);
      if (intent === undefined) continue;
      const handover = intent.handover;
      const issuance = handover?.issuance;
      states.push({
        paymentId,
        status: intent.status,
        ...(intent.terminalReason === undefined ? {} : { terminalReason: intent.terminalReason }),
        invalid: handover === undefined,
        ...(handover === undefined ? {} : { orderDigest: handover.orderDigest }),
        bound: intent.boundCredential !== undefined,
        settled: this.#handoverSettled.has(paymentId),
        reservedIssuance: this.#handoverReserved.has(paymentId),
        ...(this.#handoverTempoAuthorized.has(paymentId) ? { tempoAuthorized: true as const } : {}),
        issued: issuance !== undefined,
        expiredRow: handover?.expired === true,
        ...(issuance === undefined ? {} : { expiresAtMs: issuance.expiresAtMs, headerSha256: issuance.headerSha256, storedBytes: issuance.storedBytes }),
      });
    }
    return states;
  }

  /** 発行予約済みの注文か（試験と診断のため）。 */
  hasIssuedOrder(orderDigest: string): boolean {
    return this.#issuedOrders.has(orderDigest);
  }

  /** 発行予約済みの intent か（試験と診断のため）。 */
  hasIssuedIntent(intentSha256: string): boolean {
    return this.#issuedIntents.has(intentSha256);
  }

  /** 発行の資金源として消費済みの受信支払いか（試験と診断のため）。 */
  hasConsumedInbound(inboundIdentity: string): boolean {
    return this.#consumedInbound.has(inboundIdentity);
  }

  /** 予約済みの message の hash か（試験と診断のため。予約はこれを見ずに `reserveMessage` で行う）。 */
  hasReservedMessage(messageHash: string): boolean {
    return this.#messageHashes.has(messageHash);
  }

  byPaymentId(paymentId: string): Intent | undefined {
    return this.#intents.get(paymentId);
  }

  byQuoteId(quoteId: string): Intent | undefined {
    const paymentId = this.#quoteToPayment.get(quoteId);
    return paymentId === undefined ? undefined : this.#intents.get(paymentId);
  }

  /** `(principal, requestId)` → `quoteId` は R2 で確定し不変。 */
  quoteIdFor(principalId: string, requestId: string): string | undefined {
    return this.#requestToQuote.get(requestKey(principalId, requestId));
  }

  /** 中断された途中状態を `unknown` へ確定する（再起動時）。 */
  interrupted(): readonly Intent[] {
    return [...this.#intents.values()];
  }

  /** すべての intent（読取だけ。起動時の complete の掃き出しの候補の snapshot に使う。`docs/subetha-exact-inbound-design.md` §4.5）。 */
  all(): readonly Intent[] {
    return [...this.#intents.values()];
  }

  statusOf(paymentId: string): InternalStatus | undefined {
    return this.#intents.get(paymentId)?.status;
  }
}

/** `created` 行の `handover` 欄の `orderDigest`（欄の残りが読めなくても、digest が読めれば索引に入れる）。 */
function handoverDigestOf(patch: Patch): string | undefined {
  const raw = patch["handover"];
  const digest = isPlainRecord(raw) ? raw["orderDigest"] : undefined;
  return typeof digest === "string" && HEX64.test(digest) ? digest : undefined;
}

/** 記録の `upstream`（`docs/dynamic-upstream-post-design.md` FR-P2）: GET は本文なし、POST は本文（文字列、8 KiB 以内）と一致する sha256。 */
export function validUpstreamRequest(raw: Record<string, unknown>): boolean {
  if (typeof raw["url"] !== "string" || raw["url"] === "") return false;
  if (raw["method"] === "GET") return !Object.hasOwn(raw, "body") && !Object.hasOwn(raw, "bodySha256");
  if (raw["method"] !== "POST") return false;
  const body = raw["body"];
  if (typeof body !== "string" || Buffer.byteLength(body, "utf8") > 8192) return false;
  return raw["bodySha256"] === createHash("sha256").update(body, "utf8").digest("hex");
}

function upstreamRecordOf(raw: Record<string, unknown>): { url: string; method: "GET" | "POST"; body?: string; bodySha256?: string } {
  return raw["method"] === "POST"
    ? { url: raw["url"] as string, method: "POST", body: raw["body"] as string, bodySha256: raw["bodySha256"] as string }
    : { url: raw["url"] as string, method: "GET" };
}

/**
 * 復元した `upstream`（url・method・本文の sha256）が、受信 offer の `routeBinding` の言う要求と一致すること（Codex PR #173 review #3）。
 * 束縛は `dynamic|<profile>|<METHOD>|<url>[|sha256:<hex>]`（`dynamicBindingOf`）。束縛が読めない・違う記録は動的として扱わない（fail closed）。
 */
function upstreamMatchesBinding(rawUpstream: Record<string, unknown>, raw: Record<string, unknown>): boolean {
  const source = raw["source"];
  const offer = isPlainRecord(source) ? source["offer"] : undefined;
  const extra = isPlainRecord(offer) ? offer["extra"] : undefined;
  const binding = isPlainRecord(extra) ? extra["routeBinding"] : undefined;
  // 束縛が無い・動的の形でない記録（合成の試験・旧形式）はここでは判定しない: 受信 offer の束縛そのものは受信 adapter が検証する。
  // 動的の形（`dynamic|…`）のときだけ、復元した upstream と食い違えば fail closed。秘匿の形（`private|…`）は `privateFieldsOf` が検査する（探りの要求は記録の `upstream`）。
  if (typeof binding !== "string" || !binding.startsWith("dynamic|")) {
    if (typeof binding === "string" && binding.startsWith("private|")) {
      const parts = binding.split("|");
      try {
        return parts.length === 5 && (parts[2] === "GET" || parts[2] === "POST") && parts[2] === rawUpstream["method"] && decodeURIComponent(parts[3]!) === rawUpstream["url"];
      } catch {
        return false;
      }
    }
    return true;
  }
  const parts = binding.split("|");
  try {
    const method = rawUpstream["method"];
    if (method === "GET") return parts.length === 4 && parts[2] === "GET" && decodeURIComponent(parts[3]!) === rawUpstream["url"];
    if (method !== "POST") return false;
    return parts.length === 5 && parts[2] === "POST" && decodeURIComponent(parts[3]!) === rawUpstream["url"] && decodeURIComponent(parts[4]!) === `sha256:${String(rawUpstream["bodySha256"])}`;
  } catch {
    return false;
  }
}

