/**
 * 自前の facilitator の応答の決まり（版 1。`docs/mainnet-public-i1-design.md` §5.4、`docs/mainnet-public-i1-records.md` §5）。
 *
 * - 証拠を要る注文（mainnet の形）だけが使う。testnet の adapter の読み方は変えない。
 * - facilitator の試験と Router の試験が、この同じ表を使う。
 * - 理由は **完全一致だけ** で照らす。一覧に無い理由・欄の欠け・欄の食い違いは、安全な側（verify は「決済を始めない」、settle は「不明」）に倒す。
 * - 応答の中身（生の理由・hash 以外の値）は結果に残さない。診断に出すのは、ここで決めた符号だけ。
 *
 * 純粋（I/O なし）。
 */

/** この非公開の決まりの版（x402 の protocol の版 2 とは別）。 */
export const SELF_FACILITATOR_PROFILE_VERSION = 1;

/** 理由の出どころ（分類の試験が、表の全ての理由に 1 つだけ付いていることを確かめる）。 */
export type ProfileReasonOrigin =
  /** `identify`（形と network・資産）。settle では `network` の欄を付けずに返る。 */
  | "identify"
  /** `checkBinding`（不変の同一性と方針: 資産・domain・受取先・額・期限）。settle では `network` つきの 400。 */
  | "binding"
  /** `refuseIfStillUnused`（authorization が未使用と読み直してから断る）。settle の 400。 */
  | "unused_reconfirmed"
  /** 送る前に、列・network の状態で断る。settle の 503。 */
  | "before_send"
  /** SDK の検証の結果のうち、署名・条件が無効と言えるもの。verify の 200。 */
  | "sdk_invalid"
  /** SDK の検証の結果のうち、無効とは言い切れないもの（模擬の失敗など）。 */
  | "sdk_inconclusive"
  /** 準備ができていない・検証が動かせない。 */
  | "not_ready"
  /** 送ったか・結果がどうかを、この応答からは言えないもの。 */
  | "ambiguous"
  /** HTTP の枠の拒否（認証・method・大きさ・起動中・停止中）。 */
  | "http_frame";

export interface ProfileReason {
  readonly raw: string;
  readonly origins: readonly ProfileReasonOrigin[];
  /** verify の応答（200 の `isValid: false` か 400）で、「署名・条件が無効」と読む。 */
  readonly verifyInvalid: boolean;
  /** settle の 400（`network` つき）で、「この呼び出しは新しい送信を始めなかった（未使用と読み直した、または条件の検査で断った）」と読む。 */
  readonly settleRefused400: boolean;
  /** settle の 503（`network` つき）で、「送る前に断った」と読む。 */
  readonly settleRefused503: boolean;
}

function reason(raw: string, origins: readonly ProfileReasonOrigin[]): ProfileReason {
  const has = (origin: ProfileReasonOrigin): boolean => origins.includes(origin);
  return Object.freeze({
    raw,
    origins: Object.freeze([...origins]),
    verifyInvalid: has("identify") || has("binding") || has("sdk_invalid"),
    settleRefused400: has("binding") || has("unused_reconfirmed"),
    settleRefused503: has("before_send"),
  });
}

/**
 * 決まり（版 1）が知っている全ての理由。自前の facilitator の理由（`src/shared/payment-reasons.ts` の `self_facilitator` の節）は
 * 1 つ残らず載せる（漏れは試験で落ちる）。SDK の検証の理由は、EIP-3009 の `exact` の検証が返しうるものだけ。
 */
export const SELF_FACILITATOR_PROFILE_REASONS: readonly ProfileReason[] = Object.freeze([
  // ── identify: 要求の形・network・資産。
  reason("malformed_request", ["identify"]),
  reason("unsupported_x402_version", ["identify"]),
  // settle では列が無い時にも返る（`network` つき）。
  reason("network_not_enabled", ["identify", "binding"]),
  // 資産の表に domain が無い時は、条件の検査でも返る。
  reason("asset_not_in_table", ["identify", "binding"]),
  reason("malformed_payload", ["identify"]),
  reason("malformed_authorization", ["identify"]),
  // ── checkBinding: 不変の同一性と方針。
  reason("unsupported_scheme", ["binding"]),
  reason("missing_eip712_domain", ["binding"]),
  reason("eip712_domain_mismatch", ["binding"]),
  reason("unexpected_extra_key", ["binding"]),
  reason("unsupported_transfer_method", ["binding"]),
  reason("unexpected_payload_key", ["binding"]),
  reason("extensions_not_supported", ["binding"]),
  reason("network_mismatch", ["binding"]),
  reason("challenge_nonce_mismatch", ["binding"]),
  reason("unsupported_signature", ["binding"]),
  reason("amount_out_of_range", ["binding"]),
  reason("value_mismatch", ["binding"]),
  reason("recipient_mismatch", ["binding"]),
  reason("recipient_not_allowed", ["binding"]),
  reason("accepted_mismatch", ["binding"]),
  // 期限の検査は、条件の検査と、送る直前の読み直し（未使用を確かめてから断る）の両方にある。
  reason("valid_before_too_soon", ["binding", "unused_reconfirmed"]),
  // ── refuseIfStillUnused: authorization が未使用と読み直してから断る。
  // `verify_unavailable` は verify の 502 にも現れる（そこでは「無効」と読まない）。
  reason("verify_unavailable", ["unused_reconfirmed", "not_ready"]),
  reason("invalid_payment", ["unused_reconfirmed"]),
  reason("gas_estimate_unavailable", ["unused_reconfirmed"]),
  reason("gas_limit_too_high", ["unused_reconfirmed"]),
  reason("fee_estimate_unavailable", ["unused_reconfirmed"]),
  reason("fee_too_high", ["unused_reconfirmed"]),
  reason("gas_cap_reached", ["unused_reconfirmed"]),
  reason("gas_balance_unavailable", ["unused_reconfirmed"]),
  reason("gas_balance_low", ["unused_reconfirmed"]),
  reason("insufficient_time_before_broadcast", ["unused_reconfirmed"]),
  // 呼び出し側が要求を取り消した（送る前の時刻の検査と同じ所で見る）。
  reason("request_cancelled", ["unused_reconfirmed"]),
  // ── 送る前に断る（503）。
  reason("network_unavailable", ["before_send"]),
  reason("network_held", ["before_send"]),
  reason("queue_full", ["before_send"]),
  reason("queue_timeout", ["before_send"]),
  // ── 準備ができていない。
  reason("facilitator_not_ready", ["not_ready"]),
  // ── この応答からは結果を言えない。
  reason("rpc_unavailable", ["ambiguous"]),
  reason("authorization_used_unmatched", ["ambiguous"]),
  reason("journal_timeout", ["ambiguous"]),
  reason("journal_unavailable", ["ambiguous"]),
  reason("send_outcome_unknown", ["ambiguous"]),
  reason("receipt_timeout", ["ambiguous"]),
  reason("transaction_reverted", ["ambiguous"]),
  reason("transfer_mismatch", ["ambiguous"]),
  reason("fingerprint_conflict", ["ambiguous"]),
  reason("submission_unresolved", ["ambiguous"]),
  reason("submission_reverted", ["ambiguous"]),
  reason("resolved_by_operator", ["ambiguous"]),
  reason("internal_error", ["ambiguous"]),
  // ── HTTP の枠。
  reason("draining", ["http_frame"]),
  reason("starting", ["http_frame"]),
  reason("forbidden", ["http_frame"]),
  reason("not_found", ["http_frame"]),
  reason("method_not_allowed", ["http_frame"]),
  reason("unsupported_media_type", ["http_frame"]),
  reason("payload_too_large", ["http_frame"]),
  /*
   * ── SDK の検証（`@x402/evm` 2.28.0 の `exact` の EIP-3009 の検証 `verifyEIP3009` と、模擬が失敗した時の診断が返しうる理由の全部。
   *    試験が SDK の dist から同じ集合を抜き出して照らす）。ほかの道（permit2・upto・batch-settlement）の理由は載せない: 届けば一覧に無い値。
   * 署名・条件が無効（要求の中身と、chain の状態を読めた上での判定）:
   */
  reason("invalid_exact_evm_scheme", ["sdk_invalid"]),
  reason("invalid_exact_evm_network_mismatch", ["sdk_invalid"]),
  reason("invalid_exact_evm_missing_eip712_domain", ["sdk_invalid"]),
  reason("invalid_exact_evm_recipient_mismatch", ["sdk_invalid"]),
  reason("invalid_exact_evm_payload_authorization_valid_before", ["sdk_invalid"]),
  reason("invalid_exact_evm_payload_authorization_valid_after", ["sdk_invalid"]),
  reason("invalid_exact_evm_payload_authorization_value_mismatch", ["sdk_invalid"]),
  reason("invalid_exact_evm_token_name_mismatch", ["sdk_invalid"]),
  reason("invalid_exact_evm_token_version_mismatch", ["sdk_invalid"]),
  reason("invalid_exact_evm_nonce_already_used", ["sdk_invalid"]),
  reason("invalid_exact_evm_insufficient_balance", ["sdk_invalid"]),
  /*
   * 無効とは言い切れない。「検証が動かせない」と読む:
   * - `invalid_exact_evm_signature`: SDK は、払った者のコードの読み取り（`getCode`）の失敗を握って「署名が無効」と同じ理由で返す。
   *   通信の不調を拒否にしないため、無効の一覧に入れない（EOA の署名の検査は Router が手元でも行う）。
   * - `eip6492_factory_not_allowed`: 65 バイトの署名だけを受ける今の検査（`unsupported_signature`）の下では届かない。届いても無効と読まない。
   * - 残りは、chain の読み取り・模擬に依る。
   */
  reason("invalid_exact_evm_signature", ["sdk_inconclusive"]),
  reason("eip6492_factory_not_allowed", ["sdk_inconclusive"]),
  reason("invalid_exact_evm_transaction_simulation_failed", ["sdk_inconclusive"]),
  reason("invalid_exact_evm_eip3009_not_supported", ["sdk_inconclusive"]),
  reason("asset_not_deployed_contract", ["sdk_inconclusive"]),
]);

const BY_RAW: ReadonlyMap<string, ProfileReason> = new Map(SELF_FACILITATOR_PROFILE_REASONS.map((entry) => [entry.raw, entry]));

/** 3 つの一覧（設計 §5.4）。 */
export const VERIFY_INVALID_REASONS: ReadonlySet<string> = new Set(SELF_FACILITATOR_PROFILE_REASONS.filter((r) => r.verifyInvalid).map((r) => r.raw));
export const SETTLE_REFUSED_400_REASONS: ReadonlySet<string> = new Set(SELF_FACILITATOR_PROFILE_REASONS.filter((r) => r.settleRefused400).map((r) => r.raw));
export const SETTLE_REFUSED_503_REASONS: ReadonlySet<string> = new Set(SELF_FACILITATOR_PROFILE_REASONS.filter((r) => r.settleRefused503).map((r) => r.raw));

export function profileReasonOf(raw: string): ProfileReason | undefined {
  return BY_RAW.get(raw);
}

/** facilitator から読んだもの。応答が無い（時間切れ・通信の失敗）時は `undefined` を渡す。`body` は JSON として読めた値（読めなければ `undefined`）。 */
export interface FacilitatorReply {
  readonly status: number;
  readonly body: unknown;
}

/** 診断に出してよい符号（数を決めた一覧。応答の中身は含まない）。 */
export type ProfileDiagnostic =
  | "no_response"
  | "body_not_object"
  | "unexpected_field"
  | "missing_field"
  | "field_type"
  | "field_conflict"
  | "payer_mismatch"
  | "network_mismatch"
  | "version_mismatch"
  | "status_body_conflict"
  | "transaction_malformed"
  | "reason_missing"
  | "reason_unlisted"
  | "status_unlisted";

export type VerifyReading =
  /** 続ける。 */
  | { readonly kind: "valid" }
  /** 拒否（`verify_failed`）。理由は一覧にある値（そのまま理由の表に渡せる）。 */
  | { readonly kind: "invalid"; readonly reason: string }
  /** 決済を始めず `not_sent`（`source_verify_unavailable`）。 */
  | { readonly kind: "unavailable"; readonly diagnostic: ProfileDiagnostic };

export type SettleReading =
  /** `source_acknowledged`（成功）。この後は Router の証拠の確かめ（設計 §2.3）。 */
  | { readonly kind: "acknowledged"; readonly transaction: string }
  /**
   * 拒否。意味は「**この呼び出しは、新しい送信を始めなかった**」まで（前の呼び出しや、ほかの誰かが実行していないことは言わない）。
   * 発行の道には入らない。`basis`: `unused_or_condition` = 400（未使用と読み直して断った、または条件の検査で断った）、`before_send` = 503。
   */
  | { readonly kind: "refused"; readonly basis: "unused_or_condition" | "before_send"; readonly reason: string }
  /** `unknown`。発行しない。 */
  | { readonly kind: "unknown"; readonly diagnostic: ProfileDiagnostic };

/** この注文について、手元の束縛の行から取った値（応答の値はこれと照らすだけで、同一性の出どころにしない）。 */
export interface ProfileExpectation {
  /** CAIP-2（例: `eip155:8453`）。 */
  readonly network: string;
  /** 払った者（束縛の行の `from`）。 */
  readonly payer: string;
}

const VERIFY_KEYS: ReadonlySet<string> = new Set(["isValid", "invalidReason", "payer"]);
const SETTLE_KEYS: ReadonlySet<string> = new Set(["success", "transaction", "network", "payer", "errorReason"]);
const TX_HASH = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function own(body: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(body, key);
}

function samePayer(value: unknown, expected: string): boolean {
  return typeof value === "string" && ADDRESS.test(value) && value.toLowerCase() === expected.toLowerCase();
}

/**
 * verify の応答を読む（設計 §5.4 の表。上から順）。
 * 1. 形が崩れている・欄が食い違う → 決済を始めない
 * 2. 200 で `isValid: true` → 続ける
 * 3. 200 の `isValid: false` か 400 で、理由が「署名・条件が無効」の一覧にある → 拒否
 * 4. それ以外 → 決済を始めない
 */
export function readVerifyReply(reply: FacilitatorReply | undefined, expected: ProfileExpectation): VerifyReading {
  const unavailable = (diagnostic: ProfileDiagnostic): VerifyReading => ({ kind: "unavailable", diagnostic });
  if (reply === undefined) return unavailable("no_response");
  const { status, body } = reply;
  // 1. 形。
  if (!isRecord(body)) return unavailable("body_not_object");
  for (const key of Object.keys(body)) if (!VERIFY_KEYS.has(key)) return unavailable("unexpected_field");
  if (!own(body, "isValid")) return unavailable("missing_field");
  if (typeof body["isValid"] !== "boolean") return unavailable("field_type");
  if (own(body, "invalidReason") && (typeof body["invalidReason"] !== "string" || body["invalidReason"] === "")) return unavailable("field_type");
  if (own(body, "payer") && !samePayer(body["payer"], expected.payer)) return unavailable("payer_mismatch");
  if (body["isValid"] === true) {
    if (own(body, "invalidReason")) return unavailable("field_conflict");
    if (status !== 200) return unavailable("status_body_conflict");
    // 成功は、払った者の欄が必須（束縛の値と同じ）。
    if (!own(body, "payer")) return unavailable("missing_field");
    // 2.
    return { kind: "valid" };
  }
  // 理由の無い無効は、形の崩れ。
  if (!own(body, "invalidReason")) return unavailable("reason_missing");
  const raw = body["invalidReason"] as string;
  // 3.
  if (status !== 200 && status !== 400) return unavailable("status_unlisted");
  if (!VERIFY_INVALID_REASONS.has(raw)) return unavailable("reason_unlisted");
  return { kind: "invalid", reason: raw };
}

/**
 * settle の応答を読む（設計 §5.4 の表。上から順に当てはめ、最初に合った行だけ）。
 * 1. 形が崩れている・欄が食い違う・`network` が無い／違う → 不明
 * 2. 200、`success: true`、`network` が一致、`transaction` が 32 バイトの hex → 受け付けた（成功）
 * 3. `success: false` と `network` と理由があり、400 で「未使用と読み直して断った」の一覧か、503 で「送る前に断った」の一覧 → 拒否
 * 4. それ以外 → 不明
 */
export function readSettleReply(reply: FacilitatorReply | undefined, expected: ProfileExpectation): SettleReading {
  const unknown = (diagnostic: ProfileDiagnostic): SettleReading => ({ kind: "unknown", diagnostic });
  if (reply === undefined) return unknown("no_response");
  const { status, body } = reply;
  // 1. 形。
  if (!isRecord(body)) return unknown("body_not_object");
  for (const key of Object.keys(body)) if (!SETTLE_KEYS.has(key)) return unknown(key === "x402Version" ? "version_mismatch" : "unexpected_field");
  if (!own(body, "success")) return unknown("missing_field");
  if (typeof body["success"] !== "boolean") return unknown("field_type");
  if (own(body, "errorReason") && (typeof body["errorReason"] !== "string" || body["errorReason"] === "")) return unknown("field_type");
  if (own(body, "transaction") && typeof body["transaction"] !== "string") return unknown("field_type");
  if (own(body, "payer") && !samePayer(body["payer"], expected.payer)) return unknown("payer_mismatch");
  if (!own(body, "network")) return unknown("missing_field");
  if (body["network"] !== expected.network) return unknown("network_mismatch");
  if (body["success"] === true) {
    if (own(body, "errorReason")) return unknown("field_conflict");
    if (status !== 200) return unknown("status_body_conflict");
    if (!own(body, "payer") || !own(body, "transaction")) return unknown("missing_field");
    // 記録からの答え直しが hash を持たない時の空の文字列を含め、32 バイトの小文字の hex でなければ成功にしない。
    if (!TX_HASH.test(body["transaction"] as string)) return unknown("transaction_malformed");
    // 2.
    return { kind: "acknowledged", transaction: body["transaction"] as string };
  }
  // 失敗の応答は hash を持たない（持っていたら食い違い）。
  if (own(body, "transaction")) return unknown("field_conflict");
  if (!own(body, "errorReason")) return unknown("reason_missing");
  const raw = body["errorReason"] as string;
  // 3.
  if (status === 400) return SETTLE_REFUSED_400_REASONS.has(raw) ? { kind: "refused", basis: "unused_or_condition", reason: raw } : unknown("reason_unlisted");
  if (status === 503) return SETTLE_REFUSED_503_REASONS.has(raw) ? { kind: "refused", basis: "before_send", reason: raw } : unknown("reason_unlisted");
  // 4.
  return unknown(BY_RAW.has(raw) ? "status_unlisted" : "reason_unlisted");
}
