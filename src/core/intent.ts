/**
 * intent の状態と公開値への写像（設計 §5 / §7）。rail 名で分岐しない。
 */

import type { ExactPriceRecord } from "../shared/exact-pricing.js";
import { createHash } from "node:crypto";

import type { DestinationOffer } from "../ports/outbound.js";
import type { HandoverTempoAuthorizationRecord } from "../ports/handover-outbound.js";
import type { InboundOffer } from "../ports/inbound.js";

export type InternalStatus =
  | "created"
  | "source_pending"
  /**
   * 印のある journal だけ（`docs/mainnet-public-i1-design.md` §2.4）: facilitator の成功の応答を記録した（行 `source_acknowledged`）。Router の証拠の
   * 確かめ（`source_settled`）の前で、決済済みとは言わない。再起動では `unknown`（決済も発行もやり直さない）。
   */
  | "source_acknowledged"
  /**
   * 印のある journal だけ（設計 §2.4）: `handover_closed` で終わらせた注文（発行しないまま終わった。終端）。同じ署名での続き・決済・発行を全て断り、
   * 再起動の照合は 2 つ目の終わりの行を書かない。公開の状態は `unknown`（決済済みとも、未払いとも言わない。買い手に見せる表は P-T5c）。
   */
  | "closed"
  | "source_settled"
  | "destination_pending"
  | "destination_submitted"
  | "delivered"
  | "paid_undelivered"
  | "unknown"
  | "source_failed"
  | "dest_failed"
  /** 秘匿購入（`docs/zktls-router-design.md` §7.1）: 発行予約 → release → Payer へ引き渡し → record → attest 成立。 */
  | "private_issuance_reserved"
  | "private_released"
  | "private_awaiting_session"
  | "private_recorded"
  | "delivered_private"
  /** 上流用の署名を 1 件発行して引き渡せる状態にした（`docs/credential-handover-design.md` §8、要件 FR-H16）。`delivered` とは別の語。 */
  | "credential_issued";

export type PublicStatus =
  | "awaiting_payment"
  | "paid"
  | "delivered"
  | "paid_data_unavailable"
  | "unknown"
  /** 秘匿購入だけ。`awaiting_session` = credential を Payer に渡し MPC-TLS セッションを待つ、`attesting` = record があり bundle を待つ。 */
  | "awaiting_session"
  | "attesting"
  | "delivered_private"
  /** この口（credential handover）だけ。署名が使われたこと・上流が応答したことの証明ではない（要件 FR-H16）。 */
  | "credential_issued";

/** 送信レグがどう終わったか（公開射影に常に含める）。 */
export type DestinationOutcome = "none" | "not_sent" | "rejected" | "failed" | "unknown" | "paid";

const PUBLIC_STATUS: Readonly<Record<InternalStatus, PublicStatus>> = {
  created: "awaiting_payment",
  source_pending: "awaiting_payment",
  source_acknowledged: "awaiting_payment",
  closed: "unknown",
  source_failed: "awaiting_payment",
  source_settled: "paid",
  destination_pending: "paid",
  destination_submitted: "paid",
  delivered: "delivered",
  paid_undelivered: "paid_data_unavailable",
  dest_failed: "paid_data_unavailable",
  unknown: "unknown",
  private_issuance_reserved: "paid",
  private_released: "paid",
  private_awaiting_session: "awaiting_session",
  private_recorded: "attesting",
  delivered_private: "delivered_private",
  credential_issued: "credential_issued",
};

/** 再起動で変化しない確定済み終了状態。 */
const TERMINAL: ReadonlySet<InternalStatus> = new Set<InternalStatus>([
  "delivered",
  "paid_undelivered",
  "unknown",
  "source_failed",
  "dest_failed",
  "delivered_private",
  "credential_issued",
  // 印のある journal だけ: 閉じた注文（設計 §2.4）。
  "closed",
]);

/**
 * 再起動時に終端へ確定する中断された途中状態。`source_pending`・`destination_pending`・`destination_submitted` は `unknown`。
 * `source_settled`（受信は確定、送信の `destination_pending` を書く前の読み直しの最中）は `paid_undelivered`（未送出）: 含めないと再起動後も
 * 終端にならず、再提出が `paid` を返し続ける（SR-3 SVM レビュー #2、2026-10-08）。受信の証跡は保たれ、送信は始めない。
 */
const INTERRUPTED: ReadonlySet<InternalStatus> = new Set<InternalStatus>([
  "source_pending",
  // `source_acknowledged`（印のある journal だけ）は**含めない**: 証拠の確かめの途中で落ちた注文を、再起動の照合が `unknown` で閉じると、落ちた確かめが
  // 前提の崩れを見ていたかもしれない、という事実が行から消える。状態を `source_acknowledged` のまま残し、確かめ直しが済むまで配備を回復の柵の中に置く
  // （`IntentStore.recoveryPending`。結果の行は確かめ直し `HandoverCore.recoverObservations` が書く）。
  "source_settled",
  "destination_pending",
  "destination_submitted",
  // 秘匿購入（設計 §7.1 の「再起動」列）: 発行予約の後はすべて `unknown`（credential は再発行しない。要件 FR-Z25）。
  "private_issuance_reserved",
  "private_released",
  "private_awaiting_session",
  "private_recorded",
]);

export function toPublicStatus(status: InternalStatus): PublicStatus {
  return PUBLIC_STATUS[status];
}

export function isTerminal(status: InternalStatus): boolean {
  return TERMINAL.has(status);
}

export function isInterrupted(status: InternalStatus): boolean {
  return INTERRUPTED.has(status);
}

export interface IntentSource {
  readonly amount: string;
  readonly asset: string;
  readonly network: string;
  readonly offer: InboundOffer;
  readonly txRef?: string;
  /** 受信 settle の支払いイベントの識別子（x402 受信: authorization の nonce。秘匿購入の二重一意性 FR-Z06 (b) の材料）。 */
  readonly eventId?: string;
  /**
   * The inbound payer of a private purchase (`source_settled` row; EIP-3009 `from` of the settled authorization, EIP-55). Only
   * private purchases paid over x402 on an EVM network carry it; rows written before `docs/witness-facts.md` do not. Never projected.
   */
  readonly payer?: string;
  readonly outcome?: string;
  /**
   * quote のときの「標準の署名が実行可能でいられる上限」（unix 秒。`created` の行。rail の `settleWindowOf`。`docs/subetha-exact-inbound-design.md` §4.2）。
   * 持たない rail の intent には無い。
   */
  readonly settleWindow?: number;
  /** 式の価格の内訳（`docs/exact-pricing-design.md` §6。式の route の、検査を通った記録だけ）。 */
  readonly pricing?: ExactPriceRecord;
  /**
   * `source_failed` の行が「Router は settle を呼ぶ前に終わった」と明示しているとき `false`（`docs/hosted-exact-enable-design.md` §2）。
   * 欄が無い（旧い行・settle の後の拒否）は「分からない」で、offer の上限の数から外さない。
   */
  readonly settleStarted?: boolean;
  /** 手元の署名の検査の後に確定した正確な `validBefore`（`source_failed`／`unknown` の行。要件 FR-4.4 (ii)）。 */
  readonly mayStillSettleUntil?: number;
  /** facilitator の release（行 `source_released`。状態は `source_settled` のまま。設計 §4.3）。 */
  readonly release?: IntentSourceRelease;
}

export interface IntentSourceRelease {
  readonly deliveryKey: string;
  readonly txRef: string;
  readonly eventId: string;
  readonly at: string;
  /** 行 `source_completed`。 */
  readonly completed?: { readonly outcome: "delivered" | "failed"; readonly at: string };
  /** 行 `source_complete_unreported`（`source_completed` が後から来れば消える）。 */
  readonly unreported?: { readonly outcome: "delivered" | "failed"; readonly reason: string; readonly at: string };
}

export interface IntentDestination {
  readonly quoted: string;
  readonly asset: string;
  readonly network: string;
  readonly selectedOffer: DestinationOffer;
  readonly attempt: number;
  readonly outcome: DestinationOutcome;
  readonly txRef?: string;
  readonly receiptRef?: string;
  /** 秘匿購入: Provider の領収ヘッダの sha256（原本は認証済みの record にだけ。§3.4）。 */
  readonly receiptSha256?: string;
}

export interface IntentResult {
  readonly body: unknown;
  readonly contentType: string;
}

/** 動的購入の上流（設計 `docs/dynamic-upstream-design.md` §2.4）。検査済みの URL そのもの。 */
export interface IntentUpstream {
  readonly url: string;
  /** `docs/dynamic-upstream-post-design.md` FR-P2: POST は Router が送る本文（canonical JSON の文字列）とその sha256 を持つ。 */
  readonly method: "GET" | "POST";
  readonly body?: string;
  readonly bodySha256?: string;
}

/** 動的購入の、quote 時に固定した条件。承認対象に出す値はすべてここから組む。 */
export interface IntentDynamic {
  readonly profileId: string;
  /** 適用したプロファイルの写し（表示と、後からの照合のため）。 */
  readonly profile: Readonly<Record<string, unknown>>;
  /** 上流額・換算後・手数料・受信額（すべて base units の 10 進文字列）。 */
  readonly pricing: {
    readonly upstreamAmount: string;
    readonly converted: string;
    readonly fee: string;
    readonly total: string;
    /** MPP 送信だけ: quote が決めた署名時の手数料の上限（cap。`docs/dynamic-gas-fee-design.md` §2）。 */
    readonly maxFee?: string;
    /** MPP 送信だけ: quote 時の見積りの証跡（変えない。§3.1）。 */
    readonly estimate?: { readonly gas: string; readonly maxFeePerGas: string; readonly bound: string; readonly atMs: number };
  };
  /** 持ち主の証明のハッシュ（`sha256:<hex>`）。証明そのものは保存しない。 */
  readonly ownerKeyHash: string;
  /** 昇格（journal への記録）のときに付く予約。控えの段階では無い。 */
  readonly reservation?: { readonly legs: readonly { readonly network: string; readonly asset: string; readonly amount: string }[] };
}

/** proxy 型の発行予約に書く、固定した Provider の宛先（`docs/zktls-router-proxy-design.md` §4.2）。 */
export interface ProxyReservation {
  /** Verifier に渡す接続先 `host:port`。 */
  readonly providerAddr: string;
  /** 宛先の方針を通った、接続に使うアドレス。 */
  readonly vettedAddress: string;
}

/** 秘匿購入の記録（`docs/zktls-router-design.md` §7.2）。`created` 行の `private` 欄と、以後の private_* 行から組む。 */
export interface IntentPrivate {
  readonly intentSha256: string;
  /** Payer が送った封筒の正確なバイト列（base64）。配布・Verifier の入力に使う。射影には出さない。 */
  readonly intentB64: string;
  readonly orderId: string;
  readonly payerPk: { readonly x: string; readonly y: string };
  readonly target: { readonly host: string; readonly port: 443; readonly path: string };
  readonly method: "GET" | "POST";
  readonly framing: string;
  readonly bodyLen: number;
  readonly bodyCommitmentHex: string;
  readonly executorHeader: string;
  readonly maxExecutorValueLen: number;
  readonly outbound: { readonly protocol: "x402" | "mpp"; readonly network: string; readonly asset: string; readonly payTo: string; readonly maxAmount: string };
  readonly inbound: { readonly network: string; readonly asset: string; readonly maxTotal: string };
  /** 承認した方針の写し（期限はここから導く。設定の変更は指紋で検出する）。 */
  readonly policy: { readonly minCredentialLifetimeMs: number; readonly sessionTimeoutMs: number; readonly attestTimeoutMs: number; readonly retentionMs: number };
  readonly limits: { readonly maxIntentBytes: number; readonly maxBundleBytes: number; readonly maxRecordBytes: number };
  /**
   * TLS の型（増分 v1.5、`docs/zktls-router-proxy-design.md` §8）。**proxy 型のときだけ**欄がある。無ければ MPC 型（本増分の前の行と MPC 型の行）。
   */
  readonly tlsMode?: "proxy";
  /** `private_issuance_reserved` 行。`proxy` は proxy 型の購入で必須・MPC 型で禁止（設計 §8。固定した Provider の宛先）。 */
  readonly reservation?: { readonly intentSha256: string; readonly inboundIdentity: string; readonly proxy?: ProxyReservation };
  /** `private_released` 行（credential の値は無い）。 */
  readonly issuance?: { readonly headerName: string; readonly headerSha256: string; readonly expiresAtMs: number; readonly expectedRef?: string; readonly releaseB64: string; readonly sessionBy: number };
  /** `private_handed_over` 行。 */
  readonly handover?: { readonly handedOverAtMs: number; readonly verifierAddress: string };
  /** `private_recorded` 行（record 本体は無い）。 */
  readonly record?: {
    readonly sha256: string;
    readonly bytes: number;
    readonly completedAtMs: number;
    readonly summary: Readonly<Record<string, unknown>>;
    readonly attestBy?: number;
    readonly recordAvailableUntil: number;
    readonly recoveredAtRestart?: boolean;
    readonly late?: boolean;
    readonly expired?: boolean;
  };
  /** attest の耐久結果（`private_attested` または `attest` 付きの `unknown` 行）。 */
  readonly attest?: { readonly bundleSha256: string; readonly result: "delivered_private" | "unknown"; readonly reason?: string };
}

/**
 * この口（credential handover）の記録（`docs/credential-handover-design.md` §5.1 の 5・§8）。`created` 行の `handover` 欄と、以後の handover_* 行から組む。
 * **秘密を持たない**: 買い手の注文の値（持つのは digest だけ）も、上流用の署名の値（持つのは sha256 と大きさだけ）も入らない。
 */
export interface IntentHandover {
  /** `sha256("handover-order-v1" ‖ principalId ‖ order)`（小文字 hex 64 字）。注文の値そのものは持たない。 */
  readonly orderDigest: string;
  readonly pay: "usdc" | "zusdc";
  /**
   * 入口の名前（設定の `entry`）。行に欄が無ければ、ここにも無い（= `pay` と同じ。今の x402 の記録は 1 欄も変えない）。上流が MPP の注文は必須
   * （`docs/handover-mpp-upstream-design.md` §2・§3）。読むときは `handoverEntryOf`。
   */
  readonly entry?: string;
  /** 上流の方式。欄が無い = x402（今の行）。 */
  readonly rail?: "mpp";
  readonly profileId: string;
  /** 上流の URL（検査済み）。 */
  readonly url: string;
  readonly method: "GET";
  /** 注文の作成の乱数（128 bit、小文字 hex 32 字。設計 §4 の 6）。 */
  readonly gen: string;
  /** 注文に結び付けた上流の offer（読み直しで完全一致を確かめる相手）。 */
  readonly upstreamOffer: DestinationOffer;
  /** 上流額・換算後・手数料・受信額（base units の 10 進文字列）。上流が MPP の注文だけ、ガス代の上限（`maxFee`）と見積もりの証跡（`estimate`）を持つ。 */
  readonly pricing: {
    readonly upstreamAmount: string;
    readonly converted: string;
    readonly fee: string;
    readonly total: string;
    readonly maxFee?: string;
    readonly estimate?: { readonly gas: string; readonly maxFeePerGas: string; readonly bound: string; readonly atMs: number };
  };
  /** Router が credential を受ける上限（ms）。 */
  readonly acceptBy: number;
  /** 上流用の署名を作ってよい上限（ms）。 */
  readonly issueBy: number;
  /** 注文の時点の設定の指紋（`handoverAuthoritativeTermsOf` の `fingerprintOf`）。 */
  readonly termsFingerprint: string;
  /** 行 `handover_budget_reserved`（verify の後・settle の前の予算の予約）。 */
  readonly budgetReservation?: { readonly legs: readonly { readonly network: string; readonly asset: string; readonly amount: string }[] };
  /** 行 `handover_issuance_reserved`（状態は `source_settled` のまま）。 */
  readonly reservation?: { readonly orderDigest: string; readonly inboundIdentity: string };
  /** 行 `handover_tempo_authorization`（上流が MPP の注文だけ。署名の前の記録。署名・credential は無い）。 */
  readonly tempoAuthorization?: HandoverTempoAuthorizationRecord;
  /** 行 `handover_issued`（署名の値は無い）。 */
  readonly issuance?: { readonly headerName: string; readonly headerSha256: string; readonly expiresAtMs: number; readonly storedBytes: number };
  /** 行 `handover_credential_expired`（保管を削除した。状態は変えない）。 */
  readonly expired?: true;
}

/** 注文の入口の名前: 記録に `entry` があればそれ、無ければ `pay`（今の行）。 */
export function handoverEntryOf(handover: Pick<IntentHandover, "entry" | "pay">): string {
  return handover.entry ?? handover.pay;
}

/** この口の射影の欄（設計 §7・§8）。署名の値・注文の値・その digest を含まない。 */
export interface HandoverProjection {
  readonly pay: "usdc" | "zusdc";
  readonly profileId: string;
  readonly upstream: { readonly url: string; readonly method: "GET" };
  readonly pricing: { readonly upstreamAmount: string; readonly converted: string; readonly fee: string; readonly total: string };
  readonly deadlines: { readonly acceptBy: number; readonly issueBy: number };
  /** 発行の予約の行があるか（あれば、この注文からの発行は消費済み）。 */
  readonly issuanceReserved: boolean;
  /** `none` = 発行の記録が無い、`stored` = 発行済みで期限内、`expired` = 期限の行がある・期限を過ぎた。保管のファイルの有無は見ていない。 */
  readonly artifact: "none" | "stored" | "expired";
  /** 署名の期限（ms）。発行の記録があるときだけ。 */
  readonly expiresAt?: number;
  readonly headerName?: string;
  readonly headerSha256?: string;
  /** 上流が MPP の注文だけ。欄が無い = x402（x402 の射影は 1 欄も変えない）。 */
  readonly upstreamRail?: "mpp";
}

/**
 * この口の射影（復元した `Intent.handover` だけから組む）。`now` を渡すと、期限の行が無くても期限を過ぎていれば `expired`（設計 §8 の表）。
 */
export function handoverProjectionOf(intent: Intent, now?: number): HandoverProjection | undefined {
  const handover = intent.handover;
  if (handover === undefined) return undefined;
  const issuance = handover.issuance;
  const expired = issuance !== undefined && (handover.expired === true || (now !== undefined && now >= issuance.expiresAtMs));
  return {
    pay: handover.pay,
    profileId: handover.profileId,
    upstream: { url: handover.url, method: handover.method },
    pricing: { upstreamAmount: handover.pricing.upstreamAmount, converted: handover.pricing.converted, fee: handover.pricing.fee, total: handover.pricing.total },
    deadlines: { acceptBy: handover.acceptBy, issueBy: handover.issueBy },
    issuanceReserved: handover.reservation !== undefined,
    artifact: issuance === undefined ? "none" : expired ? "expired" : "stored",
    ...(issuance === undefined ? {} : { expiresAt: issuance.expiresAtMs, headerName: issuance.headerName, headerSha256: issuance.headerSha256 }),
    ...(handover.rail === "mpp" ? { upstreamRail: "mpp" as const } : {}),
  };
}

export interface Intent {
  readonly paymentId: string;
  readonly quoteId: string;
  readonly routeId: string;
  /** 所有 principal。他 principal は開始も参照もできない。 */
  readonly principalId: string;
  readonly requestId: string;
  readonly status: InternalStatus;
  readonly source: IntentSource;
  readonly destination: IntentDestination;
  readonly quoteFingerprint: string;
  /**
   * 標準の x402 クライアント用の入口で、この quote に結び付いた最初の credential（行 `source_credential_bound`。`docs/x402-standard-entry-design.md` §4.4）。
   * 欄があれば結び付き済み。`digest` が無いのは行が壊れていた場合で、どの credential も一致しない（fail closed）。
   */
  readonly boundCredential?: { readonly digest?: string; readonly payer?: string; readonly validBefore?: number };
  /**
   * quote 時点の **route 設定**の指紋（FR-17）。`quoteFingerprint` は上流 offer の指紋であり、
   * こちらは**設定側**。両方が必要なのは、守る対象が違うため
   * （上流の提示変化 vs 運用者による設定変更）。
   */
  readonly routeFingerprint?: string;
  /** 指紋欄が存在するが読めない形だった。legacy と区別する（設計 §11.3）。 */
  readonly routeFingerprintInvalid?: boolean;
  /** `source.pricing` の欄があるのに、形が違う・額や上流や承認の期限に合わない。**この intent は支払いに使わない**（状態の照会はできる）。 */
  readonly pricingInvalid?: boolean;
  /** 動的購入の上流。静的 route の intent には無い。 */
  readonly upstream?: IntentUpstream;
  /** 動的購入の条件。静的 route の intent には無い。 */
  readonly dynamic?: IntentDynamic;
  /** `upstream`／`dynamic` の欄があるのに読めない形だった。**この intent は実行しない。** */
  readonly dynamicInvalid?: boolean;
  /**
   * MPP 送信の記録なのに cap（`pricing.maxFee`・`pricing.estimate`）が無い・形が違う・手数料 < cap。`dynamic` は保たれる
   * （状態の照会・予算の集計は通る）が、**purchase は実行しない**（`docs/dynamic-gas-fee-design.md` §3.2）。
   */
  readonly dynamicCapInvalid?: boolean;
  /** 秘匿購入の記録。無ければ通常の購入。 */
  readonly private?: IntentPrivate;
  /** `private` 欄があるのに読めない形だった。**この intent は実行しない**（状態の照会はできる）。 */
  readonly privateInvalid?: boolean;
  /** この口（credential handover）の記録。無ければほかの口の購入。入口の振り分けと持ち主の照合はこの欄の有無で決める（`dynamic` に相乗りしない）。 */
  readonly handover?: IntentHandover;
  /** `handover` 欄があるのに読めない形だった。**この intent は実行しない**（状態の照会はできる）。 */
  readonly handoverInvalid?: boolean;
  /** 承認の絶対期限（ミリ秒）。発行 offer の失効時刻で上限を切る。 */
  readonly approvalDeadlineMs: number;
  readonly result?: IntentResult;
  readonly terminalReason?: string;
  readonly updatedAt: string;
}

/** キー順に依存しない安定 JSON（offer の完全一致比較に使う）。 */
export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, nested]) => nested !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, nested]) => `${JSON.stringify(key)}:${stableJson(nested)}`);
  return `{${entries.join(",")}}`;
}

/** canonical（キー順非依存）な JSON の sha256。生の offer 内容は持ち回らない。 */
/** 式の価格の内訳の指紋（`docs/exact-pricing-design.md` §6）。quote に結び付ける。 */
export function pricingFingerprintOf(quoteId: unknown, pricing: unknown): string {
  return fingerprintOf({ pricing, quoteId });
}

export function fingerprintOf(value: unknown): string {
  return `sha256:${createHash("sha256").update(stableJson(value), "utf8").digest("hex")}`;
}
