/**
 * 上流用の支払いの署名を返す購入（credential handover）の core の公開の型（設計 `docs/credential-handover-design.md` §4〜§8）。
 *
 * HTTP の口（`src/http/handover-entry.ts`）と core の実装（`handover.ts`）が同じ契約で書けるよう、型だけを分けて置く。
 *
 * **注文の値と署名の値**:
 * - 買い手の注文の値（`order`）は入力の型にだけ現れる。core は受け取った直後に `orderDigest` に直し、以後は digest だけを使う。
 *   結果の型・控え・journal・診断のどこにも注文の値の置き場は無い。
 * - 上流用の署名の値（bearer）は、発行済みの結果（`kind: "issued"`）の `header.value` にだけ現れる。
 */

import type { HandoverConfig, MainnetStageTiming } from "../config.js";
import type { InboundOffer, InboundRail, OfferRefusalDetail } from "../ports/inbound.js";
import type { EvidenceReader } from "../ports/evidence.js";
import type { HandoverTempoRail } from "../ports/handover-outbound.js";
import type { RecordAuthorization, SigningLastGuard } from "../ports/outbound.js";
import type { IssuedCredentialProblem } from "../shared/eip3009.js";
import type { PrivateOutboundRail } from "../ports/private-outbound.js";
import type { DiagnosticsSink } from "../shared/diagnostics.js";
import type { Budget } from "./budget.js";
import type { DynamicGate, GateRejection } from "./dynamic-gate.js";
import type { HandoverVault } from "./handover-vault.js";
import type { HandoverProjection, PublicStatus } from "./intent.js";
import type { SourceDisclosure } from "./mainnet-records.js";
import type { QuoteLedger } from "./quote-ledger.js";
import type { IntentStore, RefundEnv, RefundStepResult } from "./store.js";
import type { RefundPlanRequest } from "./refund-eligibility.js";

/**
 * 印のある journal の注文の、署名の境目（`docs/mainnet-public-i1-design.md` §2.4・§2.5・§3 の「鍵を呼ぶ」、タスク P-T4c）。発行の手順は、この 4 つを
 * この順に使う: 予約の鍵（`identity`）→ 署名の前の記録（`recordAuthorization`。署名の口が呼ぶ）→ 最後の守り（`lastGuard`。署名の口が、鍵の呼び出しと
 * 同じ同期の区間で確かめる）→ 発行の前の照らし合わせ（`verifyIssued`。通った時だけ保管して公開する）。
 */
export interface MarkedSigningBoundary {
  /** 発行の予約の鍵（束縛の行の authorization から。取引の hash を含まない）。束縛の記録が無ければ `undefined`（発行しない）。 */
  readonly identity: () => string | undefined;
  readonly recordAuthorization: RecordAuthorization;
  readonly lastGuard: SigningLastGuard;
  /** 公開する header の値を解き、digest と復元した署名者を、署名の前の記録と比べる。通れば、記録の `signingDigest`（発行の行に書く）。 */
  readonly verifyIssued: (headerValue: string) => Promise<{ readonly ok: true; readonly signingDigest: string } | { readonly ok: false; readonly problem: IssuedCredentialProblem | "signing_record_missing" }>;
}

export type HandoverPay = "usdc" | "zusdc";

/** 上流の要求（この口は GET だけ）。 */
export interface HandoverUpstream {
  readonly url: string;
  readonly method: "GET";
}

/** 額（base units の 10 進文字列）。`converted + fee = total`。 */
export interface HandoverPricing {
  readonly upstreamAmount: string;
  readonly converted: string;
  readonly fee: string;
  readonly total: string;
  /** 上流が MPP の注文だけ: 注文が決めた、Router の鍵が払うガス代の上限（cap）。手数料は `max(規則の手数料, cap)`。 */
  readonly maxFee?: string;
  /** 上流が MPP の注文だけ: 注文の時点の見積もり。 */
  readonly estimate?: { readonly gas: string; readonly maxFeePerGas: string; readonly bound: string; readonly atMs: number };
}

/** 開示の 1 項（設計 §8、要件 FR-H17）。`id` は固定の語、`text` は固定の文。 */
export interface HandoverDisclosure {
  readonly id: string;
  readonly text: string;
}

/* ──────────────────────────────────────────────────────────────────────────────
 * 入力
 * ────────────────────────────────────────────────────────────────────────────── */

/** 注文を指す入力（URL の 3 つの部分 + principal）。`order` は生の値で、core の外へは出ない。 */
export interface HandoverOrderInput {
  readonly principalId: string;
  /** URL の `{pay}`。 */
  readonly pay: string;
  /** URL の `{order}`（小文字 hex 64 字。形の検査は HTTP の口が先に行い、core も同じ検査をする）。 */
  readonly order: string;
  /** `{target}` を復号した上流の URL（`parseUpstreamUrl` を通った文字列そのもの）。 */
  readonly url: string;
}

/**
 * 送信元の tag（16 hex。`sourceTagOf`）。門の送信元ごとの上限の鍵と、`subetha-exact` の受信 rail に渡す `requester.sourceTag` の両方に使う。
 * 無ければ門の鍵は `principalId`、受信 rail には渡さない。
 */
export interface HandoverSourceInput {
  readonly sourceTag?: string;
}

export interface HandoverOpenInput extends HandoverOrderInput, HandoverSourceInput {}

/** 買い手が出した credential（標準入口の `StandardPresented` と同じ形。値は journal に書かない: digest だけ）。 */
export interface HandoverPresented {
  readonly accepted: Readonly<Record<string, unknown>>;
  readonly authorization: { readonly from: string; readonly to: string; readonly value: string; readonly validAfter: string; readonly validBefore: string; readonly nonce: string };
  readonly signature: string;
}

export interface HandoverPurchaseInput extends HandoverOrderInput, HandoverSourceInput {
  readonly presented: HandoverPresented;
}

/* ──────────────────────────────────────────────────────────────────────────────
 * 結果
 * ────────────────────────────────────────────────────────────────────────────── */

/**
 * 購入の非秘密の写し（設計 §7 の「射影」）。署名の値・注文の値・その digest を含まない。
 * `legs` は「どのレグが成立したか」: 受信（`source`）と発行（`issuance`）。
 */
export interface HandoverPaymentView {
  readonly paymentId: string;
  readonly status: PublicStatus;
  readonly terminalReason?: string;
  /** この口の射影。記録が読めない形（`handoverInvalid`）なら欄なし。 */
  readonly handover?: HandoverProjection;
  readonly legs: {
    /** `not_settled` = Router は settle を成立させていない、`unresolved` = 進行中・不明、`settled` = 成立（`txRef` あり）。 */
    readonly source: "not_settled" | "unresolved" | "settled";
    /** `none` = 発行の予約なし、`reserved` = 予約は消費済みで発行の記録なし、`issued` = 発行の記録あり。 */
    readonly issuance: "none" | "reserved" | "issued";
  };
  /**
   * 印のある journal の注文だけ: 受信レグの見せる状態（`docs/mainnet-public-i1-records.md` §6 の表。`sourceDisclosureOf`）。`settled`・`settled_finalized` の
   * 時だけ `source`（領収）が載る。
   */
  readonly sourceDisclosure?: SourceDisclosure;
  /** 受信の領収（`PAYMENT-RESPONSE` の材料）。受信が成立したときだけ（印のある注文は、決済済みと言ってよい時だけ）。 */
  readonly source?: { readonly network: string; readonly txRef: string; readonly payer?: string };
  /** 「払われたかもしれない」上限（unix 秒。開示）。分かるときだけ。 */
  readonly mayStillSettleUntil?: number;
}

/** 設計 §7 の 1 行目: 発行済みで保管が読めた（200）。**署名の値が載る唯一の結果。** */
export interface HandoverIssuedResult {
  readonly kind: "issued";
  readonly paymentId: string;
  readonly upstream: HandoverUpstream;
  readonly header: { readonly name: string; readonly value: string };
  /** 署名の期限（ms、絶対時刻）。 */
  readonly expiresAt: number;
  readonly view: HandoverPaymentView;
  readonly disclosures: readonly HandoverDisclosure[];
}

/**
 * 既にある注文の状態（設計 §7 の表）。**どれも 402 ではない**（offer を含まない）。
 *
 * | kind | status |
 * |---|---|
 * | `issued` | 200 |
 * | `handover_credential_expired` | 410 |
 * | `handover_credential_unavailable` | 409 |
 * | `paid_no_credential` | 409 |
 * | `payment_unresolved` | 409 |
 * | `payment_not_completed` | 409 |
 * | `order_open` | 409 |
 * | `order_mismatch` | 409 |
 * | `not_found` | 404 |
 */
export type HandoverStateResult =
  | HandoverIssuedResult
  | { readonly kind: "handover_credential_expired"; readonly view: HandoverPaymentView }
  | { readonly kind: "handover_credential_unavailable"; readonly view: HandoverPaymentView }
  | { readonly kind: "paid_no_credential"; readonly view: HandoverPaymentView; readonly disclosures: readonly HandoverDisclosure[] }
  | { readonly kind: "payment_unresolved"; readonly view: HandoverPaymentView; readonly disclosures: readonly HandoverDisclosure[] }
  | { readonly kind: "payment_not_completed"; readonly view: HandoverPaymentView; readonly reason?: string; readonly disclosures: readonly HandoverDisclosure[] }
  /** 注文は未払いのまま（402 を見せた後の、支払いの無い再 GET）。offer は再び見せない。 */
  | { readonly kind: "order_open" }
  /** 値は同じで `pay`・上流が違う。 */
  | { readonly kind: "order_mismatch" }
  /** 引けない（無い・principal が違う・索引が曖昧）。 */
  | { readonly kind: "not_found" };

/** 門の拒否（429。I/O 無し）。 */
export interface HandoverRateLimited {
  readonly kind: "rate_limited";
  readonly reason: GateRejection;
  /** 再試行の目安（ms）。頻度の拒否は次の 1 分の窓まで、同時数の拒否は短い固定値。 */
  readonly retryAfterMs: number;
}

/** 容量の拒否（503。402 にしない）。 */
export interface HandoverCapacity {
  readonly kind: "handover_capacity";
  /** `outstanding_orders` = 未払いの注文の控えが満杯、`unsettled_promotions` = 未決済の昇格の 1 日の上限、`vault_full` = 保管の枠。 */
  readonly reason: "outstanding_orders" | "unsettled_promotions" | "vault_full";
}

/** この口が今は使えない（503）。 */
export interface HandoverUnavailable {
  readonly kind: "handover_unavailable";
  readonly reason:
    | "closed"
    | "not_reconciled"
    | "ledger_unusable"
    | "ledger_write_failed"
    | "ledger_conflict"
    | "budget_blocked"
    | "deadline_exceeds_retention"
    | "inbound_unavailable"
    | "outbound_unavailable"
    | "record_invalid"
    | "journal_unavailable"
    /** 印のある journal の配備が、全体の停止の中（前提の崩れ。新しい注文も決済も始めない）。外への文言は P-T5c が決める。 */
    | "halted"
    /**
     * 回復の柵の中（前のプロセスが証拠の確かめの途中で落ちた注文があり、その確かめ直しが済んでいない。記録した停止とは別の理由）。
     * 新しい注文も決済も始めない。外への文言は P-T5c が決める。
     */
    | "recovery_pending";
}

/** 注文の作成の拒否（設計 §4。どれも 402 ではなく、何も記録しない）。 */
export type HandoverOrderRefusal =
  /** 注文の値の形が違う（400）。 */
  | { readonly kind: "invalid_order" }
  /** 上流の URL が検査を通らない（400）。 */
  | { readonly kind: "invalid_upstream_url"; readonly reason: string }
  /** `pay` のプロファイルが無い（404）。 */
  | { readonly kind: "unknown_pay" }
  | HandoverRateLimited
  | HandoverCapacity
  | HandoverUnavailable
  /** 上流の読み取りの失敗（502）。`offer_unavailable` = 読めない、`no_matching_offer` = 条件に合う offer が無い（`maxUpstreamAmount` 超過を含む）、`amount_unrepresentable` = 額が表せない。 */
  // 上流が MPP の入口だけ: `credential_too_large` = credential の長さの見積もりが上限を超える、`fee_unavailable` = ガス代を見積もれない、`fee_over_limit` = ガス代の上限が設定の上限を超える。
  | { readonly kind: "upstream_failed"; readonly reason: "offer_unavailable" | "no_matching_offer" | "amount_unrepresentable" | "credential_too_large" | "fee_unavailable" | "fee_over_limit" }
  /** 1 件の上限・予算の区分（503。予約はしていない）。 */
  | { readonly kind: "over_limit"; readonly reason: "bucket_not_allowed" | "per_purchase_limit" | "bucket_limit" | "purchase_count_limit" | "invalid_budget_limit" }
  /** 受信の offer を作れなかった（503。`order_exists`・`order_window_short` を含む）。 */
  | { readonly kind: "source_offer_unavailable" | "source_offer_refused"; readonly reason?: OfferRefusalDetail; readonly retryAfterMs?: number }
  /** 受信 rail が返した offer が要求と違う（503）。 */
  | { readonly kind: "source_terms_mismatch" }
  /** 控えの 1 行の上限を超える注文（503）。 */
  | { readonly kind: "order_too_large" };

/** 注文ができた（402 の材料）。`offer` は買い手が署名する受信の offer の全体（`accepts[0]` はその requirements の 8 項目）。 */
export interface HandoverOrderCreated {
  readonly kind: "created";
  readonly paymentId: string;
  readonly pay: HandoverPay;
  readonly profileId: string;
  /** `402` の `resource.url`（`<canonicalBaseUrl>/x402/v1/handover/{pay}`。注文の値と上流の URL を含まない）。 */
  readonly resourceUrl: string;
  readonly offer: InboundOffer;
  readonly upstream: HandoverUpstream;
  readonly pricing: HandoverPricing;
  /** 3 つの絶対の期限（ms）。`acceptBy` = credential を受ける上限、`offerExpiresAt` = 受信の offer の期限（`validBefore` の上限）、`issueBy` = 署名を作ってよい上限。 */
  readonly deadlines: { readonly acceptBy: number; readonly offerExpiresAt: number; readonly issueBy: number };
  readonly disclosures: readonly HandoverDisclosure[];
}

/** `open()`（支払いヘッダの無い GET）の結果: 新しい注文（402）、既にある注文の状態（§7）、作成の拒否。 */
export type HandoverOpenResult = HandoverOrderCreated | HandoverStateResult | HandoverOrderRefusal;

/** `retrieve()`（既にある注文の値への支払いの無い GET）の結果。注文を作らない。 */
export type HandoverRetrieveResult = HandoverStateResult | HandoverUnavailable | { readonly kind: "invalid_order" };

/** 手元の検査に落ちた理由（設計 §5.1 の 3。固定の語だけ）。 */
export type HandoverNotAcceptedReason =
  | "signature_invalid"
  | "accepted_mismatch"
  | "preflight_failed"
  | "offer_expired"
  | "offer_mismatch"
  | "route_binding_mismatch"
  | "credential_mismatch"
  | "order_expired"
  | "quote_changed"
  | "entry_mismatch"
  | "order_unreadable";

/**
 * `purchase()`（`PAYMENT-SIGNATURE` 付きの GET）の結果（設計 §5・§7）。**どれも 402 ではない。**
 *
 * - `payment_not_accepted`（409）: 最初の credential が手元の検査に落ちた（結び付けていない）。`presentedValidBefore` は署名が本物のときだけ。
 * - `credential_conflict`（409）: 別の credential が結び付いている。
 * - `upstream_failed`（502）は昇格の前に上流が読めなかった場合だけ。昇格の後の不一致は `payment_not_completed`。
 */
export type HandoverPurchaseResult =
  | HandoverStateResult
  | { readonly kind: "payment_not_accepted"; readonly reason: HandoverNotAcceptedReason; readonly paymentId?: string; readonly presentedValidBefore?: number; readonly disclosures: readonly HandoverDisclosure[] }
  | { readonly kind: "credential_conflict"; readonly view: HandoverPaymentView }
  | { readonly kind: "invalid_order" }
  | HandoverRateLimited
  | HandoverCapacity
  | HandoverUnavailable;

/** 説明の応答（設計 §3。注文も offer も作らず、上流へも送らない）。 */
export interface HandoverDescription {
  readonly profiles: readonly {
    readonly pay: HandoverPay;
    readonly profileId: string;
    readonly resourceUrl: string;
    readonly sourceRail: "x402" | "subetha-exact";
    readonly source: { readonly network: string; readonly asset: string; readonly decimals: number };
    readonly destination: { readonly scheme: string; readonly network: string; readonly asset: string; readonly decimals: number };
    readonly maxUpstreamAmount: string;
    readonly fee: { readonly flat: string; readonly bps: number; readonly min: string };
    /** 上流が MPP の入口だけ: 入口の名前（URL の `{entry}`）。x402 の入口には無い（入口の名前 = `pay`）。 */
    readonly entry?: string;
    /** 上流が MPP の入口だけ。欄が無いこと = x402。 */
    readonly upstreamRail?: "mpp";
    /** 上流が MPP の入口だけ: 価格に含めるガス代の上限（受け取る資産の最小単位）。 */
    readonly maxFee?: string;
    readonly disclosures: readonly HandoverDisclosure[];
  }[];
  readonly acceptSeconds: number;
  readonly issueGraceMs: number;
  readonly minCredentialLifetimeMs: number;
}

/* ──────────────────────────────────────────────────────────────────────────────
 * core
 * ────────────────────────────────────────────────────────────────────────────── */

export interface HandoverCore {
  /** 説明の応答（`GET /x402/v1/handover`）。I/O 無し。 */
  describe(): HandoverDescription;
  /** 支払いヘッダの無い GET（設計 §4）。値に注文が無ければ作る（402）。あれば状態を返す（402 にしない）。 */
  open(input: HandoverOpenInput): Promise<HandoverOpenResult>;
  /** `PAYMENT-SIGNATURE` 付きの GET（設計 §5）。 */
  purchase(input: HandoverPurchaseInput): Promise<HandoverPurchaseResult>;
  /** 既にある注文の値の状態（発行済みなら取り直し。設計 §7）。注文を作らない。無ければ `not_found`。 */
  retrieve(input: HandoverOrderInput): Promise<HandoverRetrieveResult>;
  /**
   * `GET /v1/purchases/{paymentId}` の持ち主の照合（設計 §7）: この口の購入で、principal が一致し、`order` の digest が記録と一致するときだけ `true`。
   * 比較は一定時間。この口の購入でない・記録が読めない・値の形が違う → `false`（呼び出し側は今と同じ 404）。
   */
  ownsPayment(paymentId: string, principalId: string, order: unknown): boolean;
  /** 起動時の照合（設計 §8）。済むまで受付を開かない。 */
  reconcile(): Promise<void>;
  /** 印のある journal の配備だけ: 運用者の示した取引での見届け（`HandoverInclusionWitness.resolveWithTransaction`）。運用者の口が使う。 */
  resolveWithTransaction?(paymentId: string, txRef: string): Promise<HandoverOperatorResolution>;
  /**
   * 印のある journal の配備だけ（タスク P-T5d、設計 §2.6）: 返金の予定と署名の許し。Router が chain（受信の側と送信の側）を確定の anchor で読み、
   * その結果を store の 1 つの判定に渡す。運用者の口が使う（証拠の道の無い core は持たない）。
   */
  planRefund?(request: RefundPlanRequest, env: RefundEnv): ReturnType<IntentStore["planRefund"]>;
  markRefundSigned?(refundId: string, env: RefundEnv): Promise<RefundStepResult>;
  close(): Promise<void>;
}

/** プロファイルごとの受信 rail。`maxTimeoutSeconds` は `sourceRail: "x402"` で必須（注文の受信の期限 = `acceptBy + maxTimeoutSeconds`。設計 §4.2）。 */
export interface HandoverInbound {
  readonly rail: InboundRail;
  readonly maxTimeoutSeconds?: number;
}

/** **試験専用**の停止点（`stop` が投げると、その点でプロセスが止まったのと同じ: 後の段へ進まない）。 */
export type HandoverStopPoint =
  | "order_before_discover"
  | "order_before_offer"
  | "order_before_record"
  | "order_after_record"
  | "purchase_after_created"
  | "purchase_after_bound"
  | "purchase_after_reread"
  | "purchase_after_source_pending"
  | "purchase_after_verify"
  | "purchase_after_budget"
  | "purchase_after_settle"
  | "purchase_after_acknowledged"
  | "issue_after_release"
  | "issue_after_reread"
  | "issue_after_reservation"
  | "issue_after_sign"
  | "issue_after_vault_put"
  | "issue_after_recorded";

export interface HandoverHooksForTest {
  readonly stop?: (point: HandoverStopPoint, paymentId?: string) => void | Promise<void>;
  /** 発行の入口（`source_settled` の後）に達したことの観測。 */
  readonly issueEntered?: (paymentId: string) => void;
}

/**
 * 受信の証拠の道の部品（印のある journal の配備だけ。`docs/mainnet-public-i1-design.md` §2.3、タスク P-T5b）。これを渡した core だけが、
 * 印のある行（`created` の印・束縛・`source_acknowledged`・`source_settled rv:3`・外れ・別名）を書く。
 */
export interface HandoverEvidenceDeps {
  /** 読み取りの口（起動時の検査を通したもの。合成が確かめる）。 */
  readonly reader: EvidenceReader;
  /** journal の配備の識別子（16 バイトの小文字の hex）。 */
  readonly deploymentId: string;
  /** 設定の `inboundEvidence` の値（時間は ms）。 */
  readonly settings: {
    readonly confirmations: number;
    readonly logWindowBlocks: number;
    /** 見届けの探索の幅（`logWindowBlocks` 以上。無ければ `logWindowBlocks` と同じ）。決済の時の探索には使わない。 */
    readonly witnessLogWindowBlocks?: number;
    readonly pollMs: number;
    readonly budgetMs: number;
    readonly searchReserveMs: number;
    readonly expectedImplementation: string;
  };
  /** 読み手の期限と同じ時計（単調。ms）。 */
  readonly monotonicNow: () => number;
  /** 待ち（既定は `setTimeout`）。 */
  readonly sleep?: (ms: number) => Promise<void>;
  /** 見届けの繰り返しの上限と時計（無い欄は既定の値）。 */
  readonly witness?: Partial<HandoverWitnessSettings>;
  /**
   * 各境の時刻の検査（`docs/mainnet-public-i1-design.md` §3 の「動いている間の検査」）の段の時間。必須（合成 `openMainnetRouter` は
   * `MAINNET_STAGE_TIMING` を渡す）。証拠の道のある core は、これが無い・形の崩れた値なら組み立てない（検査を省いて動かない）。
   */
  readonly timing: MainnetStageTiming;
}

/** 取り込みの見直し（`recheckInclusion`）の結果。 */
export type HandoverInclusionRecheck =
  /** 今の取り込みのまま（何も書いていない）。 */
  | "unchanged"
  /** 外れを記録し、新しい取り込みに付け替えた（`source_displaced` → `source_realiased`）。 */
  | "realiased"
  /** 外れを記録したが、付け替えはまだ（`source_displaced` だけ。次の見直しが続きを行う）。 */
  | "displaced"
  /** 読めない・決まらない（何も書いていない）。 */
  | "pending"
  /** 前提の崩れを見た（停止を記録した）。 */
  | "halted"
  /** 対象でない（印のある journal の注文でない・取り込みが無い・決着済み・証拠の道が無い・起動の確かめ直しがまだ済んでいない注文）。 */
  | "unavailable";

/** 見届けが使う、1 つの注文の取り込みの見直し（確かめと行の書き込みを、注文の鍵の中で直列に行う 1 つの操作）。 */
export interface HandoverInclusionWitness {
  recheckInclusion(paymentId: string): Promise<HandoverInclusionRecheck>;
  /**
   * 確かめの済んでいない注文の確かめ直し。**この 1 つの操作だけ**が行う。対象は、前のプロセスが落ちた時に確かめの途中だったかもしれない注文:
   * `source_acknowledged` の後・結果の行の前に落ちた注文（購入の確かめ）と、決済が済んで決着の無い注文の全て（取り込みの見直し。発行済みも含む）。
   * 起動時に、受付を開く前に 1 度呼ぶ。済まなかった注文が残れば回復の柵が残る（新しい仕事は受けない）ので、見届け（P-T5c）が続けて呼ぶ。
   * 柵のもとの注文の行は、この操作だけが書ける（`recheckInclusion` は、その間 `unavailable` を返す）。止まっている配備では確かめない。
   * 起動のたびの手間は、決済から決着までの間の注文の数に比例する（見届けが決着を書くまでは、決済した全ての注文）。
   */
  recoverObservations(): Promise<HandoverObservationRecovery>;
  /**
   * 見届けの 1 回の巡回（タスク P-T5c。設計 §2.4）: 確かめ直しの済んでいない注文の確かめ直し（`recoverObservations`）→ 見届けの列の注文を、上限の数まで、
   * 1 つずつ注文の鍵の中で見る（支払いの決着・外れと付け替え・格上げ・閉じる）。巡回は 1 つずつ（同時に呼ばれた 2 つ目は 1 つ目の後）。
   */
  witnessPass(): Promise<HandoverWitnessPass>;
  /** 見届けの巡回を、時計（`HandoverWitnessSettings.scheduler`）で繰り返し始める（2 度目は何もしない）。構成が、受付を開く前の確かめ直しの後に呼ぶ。 */
  startWitness(): void;
  /** 繰り返しを止め、走っている巡回が終わるのを待つ（`close` も呼ぶ）。 */
  stopWitness(): Promise<void>;
  /**
   * 運用者が示した取引の hash で、1 つの注文の見届けを走らせる（設計 §2.4「運用者が取引の hash を示せば、同じ確定の検査を通して決着を書ける」）。
   * 示された値は手がかりとしてだけ使い、確定の anchor で観測して通った時だけ行を書く。行は見届けと同じ（運用者の操作の印は行に足さない）。
   */
  resolveWithTransaction(paymentId: string, txRef: string): Promise<HandoverOperatorResolution>;
}

/** 見届けの 1 回の巡回の結果。 */
export interface HandoverWitnessPass {
  /** この巡回で、注文の鍵を取って見た注文の数（`maxOrdersPerPass` まで）。 */
  readonly examined: number;
  /** 行を 1 つ以上書いた注文の数。 */
  readonly progressed: number;
  /** まだ確かめ直しの済んでいない注文の数（0 なら回復の柵は下りている）。 */
  readonly open: number;
  readonly halted: boolean;
}

/** 運用者の示した取引での見届けの結果（固定の語だけ。値・URL・秘密を返さない）。 */
export type HandoverOperatorResolution =
  /** `reconciled` = 決着の行がある（この呼び出しが書いた・既にあった）、`pending` = 読めない・決まらない（何も書いていない）、`not_due` = 確定の anchor の時刻が `validBefore` の前。 */
  | { readonly ok: true; readonly outcome: "reconciled" | "pending" | "not_due" | "escalated" }
  /**
   * `invalid` = hash の形が違う、`not_found` = 印のある束縛のある注文でない、`unavailable` = 証拠の道が無い・閉じた、`halted` = 前提の崩れを見た、
   * `journal_failed` = 書こうとした行が書けなかった（そこで止めた。決着・格上げは伝えない）。
   */
  | { readonly ok: false; readonly code: "invalid" | "not_found" | "unavailable" | "halted" | "journal_failed" };

/** 見届けの繰り返しの時計（試験は偽物を渡す。既定は `setTimeout`。`unref` 済み）。返す関数は取り消し。 */
export interface HandoverWitnessScheduler {
  after(ms: number, run: () => void): () => void;
}

/** 見届けの繰り返しの上限（数を決める）。 */
export interface HandoverWitnessSettings {
  /** 巡回の間隔（ms）。既定 60,000。 */
  readonly intervalMs: number;
  /** 1 回の巡回で見る注文の数の上限。既定 16。注文は 1 つずつ見る（同時には 1 つ）。 */
  readonly maxOrdersPerPass: number;
  /** 読めない・決まらない注文の後回しの上限（ms。`intervalMs × 2^失敗の数` をこの値で頭打ち）。既定 900,000。 */
  readonly maxBackoffMs: number;
  /** 格上げした注文を読み続ける間隔（低い頻度。ms）。既定 1,800,000。 */
  readonly escalatedIntervalMs: number;
  readonly scheduler?: HandoverWitnessScheduler;
}

/** 確かめ直し（`recoverObservations`）の結果。 */
export interface HandoverObservationRecovery {
  /** まだ確かめの済んでいない注文の数（0 なら回復の柵は下りている）。 */
  readonly open: number;
  /** 配備が停止の中（確かめ直しが前提の崩れを見た、または前から止まっている）。 */
  readonly halted: boolean;
}

export interface HandoverCoreDeps {
  /** 受信の証拠の道（印のある journal の配備だけ。testnet では渡さない）。 */
  readonly evidence?: HandoverEvidenceDeps | undefined;
  /** 設定の `handover` 節。 */
  readonly handover: HandoverConfig;
  /** 公開の base URL（末尾の `/` なし）。`resource.url` の組み立てに使う。 */
  readonly canonicalBaseUrl: string;
  /** 返金の方針が `manual` の配備（`router.refunds.policy`）。開示の文だけを切り替える。無指定は今の文のまま。 */
  readonly refundsManual?: boolean;
  readonly store: IntentStore;
  /** **この口の**予算（`Budget.loadHandover`）。 */
  readonly budget: Budget;
  /** **この口の**未払いの注文の控え（`QuoteLedger` の専用の実体。動的の控えと directory を分ける）。 */
  readonly ledger: QuoteLedger;
  readonly vault: HandoverVault;
  /** **この口の**門（`handover.limits` から作った `DynamicGate`）。 */
  readonly gate: DynamicGate;
  /** 受信 rail（`profileId` → rail）。 */
  readonly inbound: Readonly<Record<string, HandoverInbound>>;
  /** 送信 rail（`createHandoverX402Rail`: `discover`・`issueCredential`・`checkReceipt`）。 */
  readonly outbound: PrivateOutboundRail;
  /**
   * 上流が MPP（Tempo の `tempo/charge`）のプロファイルの送信 rail（`docs/handover-mpp-upstream-design.md` §8）。
   * `rail: "mpp"` のプロファイルがあるときは必須（無ければ core は起動しない）。x402 の rail（`outbound`）は今のまま。
   */
  readonly outboundMpp?: HandoverTempoRail | undefined;
  readonly now: () => number;
  readonly nextPaymentId: () => string;
  /** 乱数（既定は `node:crypto`）。`gen`（16 bytes）に使う。 */
  readonly randomBytes?: (size: number) => Uint8Array;
  /** 上流の宛先にできないホスト名（既定は空）。 */
  readonly denyHosts?: readonly string[];
  /** 運用者向けの短い記録（注文の値・署名の値・URL を書かない）。 */
  readonly note?: ((message: string) => void) | undefined;
  readonly diagnostics?: DiagnosticsSink;
  readonly hooksForTest?: HandoverHooksForTest | undefined;
}
