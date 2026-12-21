/**
 * 証拠から結果を決める（タスク P-T14b の b5）。**I/O は無い**: 集めた証拠（`AttemptEvidence`）だけから、数の記録に書く結果・照らし合わせの輪・
 * 止める理由・上限の表を決める。証拠を集めるのは `driver.ts`。
 *
 * **証拠の 3 つの状態**（`Seen`）: `present` = 読めて、ある。`absent` = **読めて、無いと確かめた**。`unreadable` = 読めなかった・形が違う。
 * 「読めない」を「無い」にしない: 読めない証拠からは、予約を放す結果（`not_performed`）も、成功も、食い違いも決めない（`unknown` のまま）。
 *
 * **結果を決める表**（`decideActions`・`decidePurchase`。記録の節 b5 に同じ表）:
 *
 * | 種類 | 行われなかった | 成功 | 失敗（数は減らさない） | 分からない |
 * |---|---|---|---|---|
 * | 買い手の署名 | 買い手の印が「取り消し」 | 印が「使った」＋（chain で使用済み・facilitator の送信の行・払う要求の答え のどれか） | 印が「使った」で身元が無い（署名の前に落ちた）／確定した block の時刻が署名の終わりを過ぎ、chain で未使用と読めた | 印が無い・読めない／使った証拠が無く、期限の前・読めない |
 * | Router の署名 | 許しの印が「取り消し」 | 印が「使った」＋ Router の記録に発行の署名の行 | — | 印が無い・読めない／行が無い・記録が読めない |
 * | 送信 | 許しの印が「取り消し」 | 印が「使った」＋ facilitator の記録に送信の行 ＋ 成功の receipt | 失敗の receipt／facilitator の「送る前にやめた」行 | 印が無い・読めない／行が無い／receipt が無い・読めない |
 * | gas | 送信が「行われなかった」 | receipt の費用 = facilitator の記録の費用 = 残高の差、nonce が 1 つ進んだ（実費を書く） | 「送る前にやめた」で、残高も nonce も動いていない（0 を書く） | 3 つのどれかが読めない・合わない |
 * | gas（失敗した取引） | — | 失敗の receipt の費用 = facilitator の記録の**失敗の費用の行**（`reverted`）の費用 = 残高の差、nonce が 1 つ進んだ（実費を書く） | — | 行の種類が receipt と合わない・3 つのどれかが読めない・合わない |
 * | 購入 | — | 8 つの輪が全て合う。**2 つの取引（買い手の支払い・上流の決済）が、確定した block の hash で、正しい鎖に入っていること**を含む（高さだけでは決めない）。照らし合わせだけの起動では、見届けの行が無くても、道具が 2 つの取引の確定を block の hash で確かめれば「見届け待ち」の成功 | 払っていないと言える（Router の署名が「行われなかった」、送信が「行われなかった」か「失敗」、買い手の署名が「行われなかった」か「失敗」か期限切れで未使用）／払ったが credential が出なかった・使う前に落ちた（止める） | それ以外（輪が読めない・待ち・食い違い） |
 *
 * **立ち直りの分類**（`RecoveryClass`・`STOP_RECOVERY`。レビュー 2 回目の必須 3。記録の節 b5 に同じ表）:
 *
 * | 分類 | どの試み | この後 |
 * |---|---|---|
 * | (a) 証拠で立ち直る | 止めた行が無く、決着していない予約がある（証拠が無い・読めない・確定や署名の期限を待っている。失敗した取引で credential が出ていない場合を含む） | 照らし合わせだけの起動が、証拠がそろった時に決着させる。それまで次の試みは始まらない |
 * | 新しい承認 1 つで再開 | 数の記録が止めた `gas_actual_over_reserved` だけ（実費は記録済み） | 持ち主が、その止めた行を名指す新しい承認を 1 つ出した時だけ |
 * | (c) 実施を終える | ほかの全ての止めた理由（食い違い・`paid_without_credential`・`paid_without_delivery`・記録のファイルが無い／壊れた／合わない・確かめ直しが通らない・facilitator の退役・配備の停止・予期しない取引・nonce の食い違い・表に無い理由） | この数の記録では再開しない（入口が `ledger_retired` で拒む）。決着していない予約は、数えたまま残る |
 *
 * 運用者の裁定で結果を決める分類 (b) は作っていない（(b) にあたるものは (c)）。
 */
import { createHash } from "node:crypto";

import type { BuyerAuthorization, BuyerMarker } from "./buyer.js";
import type { LedgerCounts, LedgerKind, LedgerLimits, LedgerOutcome } from "./ledger.js";
import { LIVE_MAX_AUTHORIZATION_VALIDITY_SECONDS, type PermitMarkerState } from "./permit.js";
import { upstreamUrlOf, type LiveScope } from "./scope.js";

export type Seen<T> = { readonly s: "present"; readonly v: T } | { readonly s: "absent" } | { readonly s: "unreadable" };
export const present = <T>(v: T): Seen<T> => ({ s: "present", v });
export const ABSENT = Object.freeze({ s: "absent" }) as { readonly s: "absent" };
export const UNREADABLE = Object.freeze({ s: "unreadable" }) as { readonly s: "unreadable" };

export type Authorization = BuyerAuthorization;

const HASH_FIELD = /^0x[0-9a-f]{64}$/;
const ADDRESS_FIELD = /^0x[0-9a-f]{40}$/;
const UINT_FIELD = /^(?:0|[1-9][0-9]{0,77})$/;
const NETWORK_FIELD = /^eip155:[1-9][0-9]{0,17}$/;
const DIGEST_FIELD = /^[0-9a-f]{64}$/;
const PAYMENT_ID_FIELD = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const lowered = (value: unknown): string | undefined => (typeof value === "string" ? value.toLowerCase() : undefined);
const exact = (value: string | undefined, pattern: RegExp, code: string): string => (value !== undefined && pattern.test(value) ? value : code);

/**
 * **欄ごとの形の検査**（レビュー 1 回目の M6）。外から来た値（RPC の答え・Router と上流の答え・journal の行）は、記録・出力に残す前に、欄ごとの
 * 決まった形（ちょうどその形）だけを通す。形の違う値は、**決まった符号**（`invalid_…`）に置き換える: 値そのものは、どこにも残さない。
 * 符号は、どの正しい値とも等しくならないので、照らし合わせは食い違いになる。
 * - `hash`: 0x + 64 桁の hex（小文字にして返す）。`address`: 0x + 40 桁の hex（小文字）。`uint`: 10 進（先頭の 0 なし。78 桁まで）。
 * - `network`: CAIP-2 の `eip155:<chain id>`。`sha256`: 64 桁の hex。`paymentId`: Router の支払いの id（UUID）。`status`: 渡した一覧にある語。
 */
export const fieldOf = Object.freeze({
  hash: (value: unknown): string => exact(lowered(value), HASH_FIELD, "invalid_hash"),
  address: (value: unknown): string => exact(lowered(value), ADDRESS_FIELD, "invalid_address"),
  uint: (value: unknown): string => exact(typeof value === "string" ? value : undefined, UINT_FIELD, "invalid_amount"),
  network: (value: unknown): string => exact(typeof value === "string" ? value : undefined, NETWORK_FIELD, "invalid_network"),
  sha256: (value: unknown): string => exact(typeof value === "string" ? value : undefined, DIGEST_FIELD, "invalid_digest"),
  paymentId: (value: unknown): string => exact(typeof value === "string" ? value : undefined, PAYMENT_ID_FIELD, "invalid_payment_id"),
  status: (value: unknown, allowed: readonly string[]): string => (typeof value === "string" && allowed.includes(value) ? value : "invalid_status"),
});
/** 10 進の欄を数にする（形が違えば `undefined`: 比べる側は、食い違いにする）。 */
const big = (value: unknown): bigint | undefined => (typeof value === "string" && UINT_FIELD.test(value) ? BigInt(value) : undefined);

/**
 * 記録に残すアドレスの形（レビュー 1 回目の M4）: **短い形**（見るため: `0x1234…abcd`）と、**完全なアドレス（小文字）の sha256**。
 * 比べる時は、必ず sha256（= 完全なアドレスの一致）を使う。短い形は、比べるのに使わない。
 */
export interface RecordedParty {
  readonly short: string;
  readonly sha256: string;
}
const shortOf = (address: string): string => `${address.slice(0, 6).toLowerCase()}…${address.slice(-4).toLowerCase()}`;
export function partyOf(address: string): RecordedParty {
  const full = address.toLowerCase();
  return { short: shortOf(full), sha256: createHash("sha256").update(full).digest("hex") };
}
/** 記録の形の authorization（2 つのアドレスは `RecordedParty`）。 */
export interface RecordedAuthorization {
  readonly from: RecordedParty;
  readonly to: RecordedParty;
  readonly value: string;
  readonly validAfter: string;
  readonly validBefore: string;
  readonly nonce: string;
}
export function recordedAuthorizationOf(a: Authorization): RecordedAuthorization {
  return { from: partyOf(a.from), to: partyOf(a.to), value: a.value, validAfter: a.validAfter, validBefore: a.validBefore, nonce: a.nonce };
}
/**
 * 記録の `presentedSha256` に添える注記: この値は、**発行で受け取った header の値の sha256 の写し**で、上流に示したことの独立の証明ではない。
 * 上流に届いたことの独立の証明は、chain に載った上流の決済の取引（輪 4）。
 */
export const PRESENTED_NOTE = "presented_sha256_is_copied_from_issuance_and_is_not_proof_of_presentation__independent_proof_is_the_onchain_upstream_settlement";

/** chain の取引（receipt と block から）。`costWei` = gas の量 × 実効の値段 + L1 の分。 */
export interface ChainTx {
  readonly hash: string;
  readonly blockNumber: string;
  readonly blockHash: string;
  readonly timestamp: number;
  readonly sender: string;
  readonly status: "success" | "reverted";
  readonly costWei: string;
  /** USDC の `Transfer` と `AuthorizationUsed`（その取引の全部）。 */
  readonly transfers: readonly { readonly from: string; readonly to: string; readonly value: string }[];
  readonly used: readonly { readonly authorizer: string; readonly nonce: string }[];
  /**
   * この取引の block が、**確定した block の列に載っている**と確かめた時の、その確定した block の hash（レビュー 1 回目の M5）。
   * 確かめ方（`driver.ts`）: 先に確定した block（番号と hash）を読み、取引の block の番号がそれ以下で、その番号の block の hash が receipt の
   * block の hash と同じ。確かめられなければ、欄が無い。高さの比較だけでは、ここに値は入らない。
   */
  readonly finalizedBy?: string;
}

/** Router の journal の、この支払いの注文（買い手の署名の nonce で探す）。 */
export interface RouterOrder {
  /** 同じ署名を結びつけた注文の数。 */
  readonly orders: number;
  /** その支払いの id に、署名を結びつけた行の数（1 のはず）。 */
  readonly bindings: number;
  readonly paymentId: string;
  readonly bound: Authorization;
  readonly settled?: { readonly txRef: string; readonly eventId: string; readonly payer: string; readonly blockNumber: string; readonly blockHash: string };
  /** 発行の署名の行（上流用の authorization の身元）。 */
  readonly authorizations: readonly Authorization[];
  readonly issued: readonly { readonly headerSha256: string; readonly expiresAtMs: number }[];
  /**
   * 見届けの行（`source_reconciled`）。取り込みの 3 欄は、取り込みを持つ結果（`finalized`・`paid_finalized`）の時だけ意味がある（取り込みの
   * 無い結果 `unused_after_expiry`・`canceled` では、欄ごとの「形が違う」の符号）。`anchor` = 行の確定の anchor（番号と hash。行にあれば）。
   */
  readonly witness?: { readonly outcome: string; readonly txRef: string; readonly blockNumber: string; readonly blockHash: string; readonly anchor?: { readonly number: string; readonly hash: string } };
}

/** facilitator の journal の、この署名の送信。 */
export interface FacilitatorSend {
  readonly intents: readonly { readonly authorization: Authorization; readonly txHash: string; readonly txNonce: string; readonly reservedWei: string }[];
  readonly settled?: { readonly hash: string; readonly blockNumber: string; readonly costWei: string };
  /**
   * 失敗した取引の費用の行（核の `reverted` の行: 取引の hash・実費。block の番号は、行にあれば）。レビュー 2 回目の必須 3: 失敗した取引の gas も、
   * この行と receipt と残高の差が合えば、実費で決着する。
   */
  readonly reverted?: { readonly hash: string; readonly blockNumber?: string; readonly costWei: string };
  readonly aborted: boolean;
}

/** 買い手の道具が、自分で見たもの（記録のファイルに残したもの）。 */
export interface BuyerObserved {
  readonly refused?: string;
  readonly paidStatus?: number;
  readonly paymentId?: string;
  readonly headerSha256?: string;
  /** Router の領収（`PAYMENT-RESPONSE`）の 4 つの欄。形の違う欄は残さない（`invalid` に符号）。 */
  readonly receiptSuccess?: boolean;
  readonly receiptNetwork?: string;
  readonly receiptTx?: string;
  readonly receiptPayer?: RecordedParty;
  readonly credential?: RecordedAuthorization;
  readonly credentialProblem?: string;
  /** 形の違った欄の符号（決まった語だけ）。 */
  readonly invalid?: readonly string[];
}

/** 上流への要求の結果（買い手の道具が、自分で見たもの）。 */
export interface Delivery {
  readonly status: number;
  /** 発行で受け取った header の値の sha256 の写し（上流に示した値。**示したことの独立の証明ではない**: `presentedNote`）。 */
  readonly presentedSha256: string;
  readonly presentedNote: string;
  readonly bodySha256: string;
  readonly bodyBytes: number;
  /** 上流の領収。4 つの欄が全て決まった形の時だけ（違えば `receiptProblem` に符号だけ）。 */
  readonly receipt?: { readonly success: boolean; readonly network: string; readonly transaction: string; readonly payer: RecordedParty };
  readonly receiptProblem?: string;
}

export interface GasObserved {
  readonly balanceBefore: string;
  readonly balanceAfter: string;
  readonly nonceBefore: number;
  readonly nonceAfter: number;
}

export interface AttemptEvidence {
  readonly attempt: string;
  readonly markers: { readonly buyer: BuyerMarker; readonly routerSign: PermitMarkerState; readonly send: PermitMarkerState };
  readonly buyer: Seen<BuyerObserved>;
  readonly router: Seen<RouterOrder>;
  readonly facilitator: Seen<FacilitatorSend>;
  readonly sourceTx: Seen<ChainTx>;
  /**
   * 買い手の署名が、chain で使用済みか。**確定した block に固定して読む**（`blockHash` = 読んだ block の hash。`finalized` の hash と同じ時だけ、
   * 期限の判断に使う: レビュー 1 回目の M5）。
   */
  readonly sourceUsed: Seen<{ readonly used: boolean; readonly blockHash: string }>;
  readonly delivery: Seen<Delivery>;
  readonly upstreamTx: Seen<ChainTx>;
  readonly gas: Seen<GasObserved>;
  /** 買い手・Router の署名者・受取先のアドレスから出た取引の数（0 のはず）。 */
  readonly accounts: Seen<{ readonly buyer: number; readonly routerSigner: number; readonly recipient: number }>;
  /** 確定した block（番号・hash・時刻）。その高さの block を番号で読み直し、hash が同じだった時だけ `present`。 */
  readonly finalized: Seen<{ readonly number: string; readonly hash: string; readonly timestamp: number }>;
  readonly facilitatorHeld: Seen<boolean>;
  readonly deploymentHalted: Seen<boolean>;
}

export interface ReconcileTerms {
  readonly chainId: number;
  readonly network: string;
  readonly usdc: string;
  readonly buyer: string;
  readonly recipient: string;
  readonly buyerPayment: string;
  readonly routerSigner: string;
  readonly gasSigner: string;
  readonly upstreamPayTo: string;
  readonly upstreamAmount: string;
  readonly upstreamUrl: string;
}

export function termsOf(scope: LiveScope, usdc: string): ReconcileTerms {
  return {
    chainId: scope.chain,
    network: `eip155:${String(scope.chain)}`,
    usdc: usdc.toLowerCase(),
    buyer: scope.addresses.buyer,
    recipient: scope.addresses.recipient,
    buyerPayment: scope.amounts.buyerPayment,
    routerSigner: scope.addresses.routerSigner,
    gasSigner: scope.addresses.gasSigner,
    upstreamPayTo: scope.upstream.payTo,
    upstreamAmount: scope.upstream.amount,
    upstreamUrl: upstreamUrlOf(scope),
  };
}

export interface KindDecision {
  readonly outcome: LedgerOutcome;
  /** 決め手の証拠（短い符号）。 */
  readonly evidence: readonly string[];
}
export interface ActionDecisions {
  readonly buyerSign: KindDecision;
  readonly routerSign: KindDecision;
  readonly send: KindDecision;
  readonly gas: KindDecision & { readonly wei?: bigint };
}

const decision = (outcome: LedgerOutcome, ...evidence: string[]): KindDecision => ({ outcome, evidence });
const sameAuthorization = (a: Authorization | undefined, b: Authorization | undefined): boolean =>
  a !== undefined && b !== undefined && a.from === b.from && a.to === b.to && a.value === b.value && a.validAfter === b.validAfter && a.validBefore === b.validBefore && a.nonce === b.nonce;
/**
 * 記録のファイルから読んだアドレス（`RecordedParty`）と、完全なアドレスを比べる。**完全なアドレス（小文字）の sha256 どうし**の比較
 * （= 完全なアドレスの一致。短い形は使わない: レビュー 1 回目の M4）。chain・journal・印から読んだアドレスどうしは、完全な値で比べる。
 */
const sameParty = (party: RecordedParty | undefined, full: string): boolean =>
  typeof party === "object" && party !== null && typeof party.sha256 === "string" && FULL_ADDRESS.test(full) && party.sha256 === partyOf(full).sha256;
const sameRecordedAuthorization = (a: RecordedAuthorization | undefined, b: Authorization): boolean =>
  a !== undefined && sameParty(a.from, b.from) && sameParty(a.to, b.to) && a.value === b.value && a.validAfter === b.validAfter && a.validBefore === b.validBefore && a.nonce === b.nonce;

/**
 * gas の 3 つ（receipt・facilitator の記録・残高の差）。`ok` の時だけ実費が言える。facilitator の決済の行は、**同じ取引**（hash）・**同じ
 * block**（receipt の block の番号）・**同じ nonce**（送信の行の取引の nonce = 始める前の gas の署名者の nonce）に結びついていること
 * （レビュー 1 回目の should-fix 2）。
 */
function gasAgreementOf(e: AttemptEvidence): { readonly state: "ok"; readonly wei: bigint } | { readonly state: "mismatch" | "unreadable" | "absent"; readonly code: string } {
  if (e.sourceTx.s === "unreadable" || e.facilitator.s === "unreadable" || e.gas.s !== "present") return { state: "unreadable", code: "gas_evidence_unreadable" };
  if (e.sourceTx.s === "absent" || e.facilitator.s === "absent") return { state: "absent", code: "no_receipt" };
  // 費用の行は、取引の結果と同じ種類の行だけ: 成功の receipt には決済の行、失敗の receipt には失敗の費用の行（レビュー 2 回目の必須 3）。
  // 両方ある・種類が receipt と合わない時は、食い違い。
  const { settled, reverted } = e.facilitator.v;
  if (settled === undefined && reverted === undefined) return { state: "absent", code: "no_receipt" };
  if (settled !== undefined && reverted !== undefined) return { state: "mismatch", code: "journal_status" };
  const row = e.sourceTx.v.status === "success" ? settled : reverted;
  if (row === undefined) return { state: "mismatch", code: "journal_status" };
  const [receipt, journal, before, after] = [big(e.sourceTx.v.costWei), big(row.costWei), big(e.gas.v.balanceBefore), big(e.gas.v.balanceAfter)];
  if (receipt === undefined || before === undefined || after === undefined) return { state: "unreadable", code: "gas_evidence_unreadable" };
  const intent = e.facilitator.v.intents[0];
  if (intent === undefined || intent.txHash !== e.sourceTx.v.hash || row.hash !== e.sourceTx.v.hash) return { state: "mismatch", code: "journal_tx" };
  // 失敗の費用の行は、block の番号を持たないことがある（核の形）。あれば、receipt と同じであること。決済の行は、必ず持つ。
  if (row.blockNumber === undefined ? e.sourceTx.v.status === "success" : row.blockNumber !== e.sourceTx.v.blockNumber) return { state: "mismatch", code: "journal_block" };
  if (intent.txNonce !== String(e.gas.v.nonceBefore)) return { state: "mismatch", code: "journal_nonce" };
  if (journal !== receipt) return { state: "mismatch", code: "journal_cost" };
  if (before - after !== receipt) return { state: "mismatch", code: "balance_delta" };
  if (e.gas.v.nonceAfter - e.gas.v.nonceBefore !== 1) return { state: "mismatch", code: "nonce_delta" };
  return { state: "ok", wei: receipt };
}

/** 買い手の署名は、もう使えない: **同じ確定した block**（hash）で「未使用」と読め、その block の時刻が署名の終わりを過ぎている。 */
function expiredUnusedOf(e: AttemptEvidence): boolean {
  const marker = e.markers.buyer;
  if (marker.state !== "used" || marker.authorization === undefined || e.sourceUsed.s !== "present" || e.finalized.s !== "present") return false;
  const end = big(marker.authorization.validBefore);
  return !e.sourceUsed.v.used && e.sourceUsed.v.blockHash === e.finalized.v.hash && end !== undefined && BigInt(e.finalized.v.timestamp) >= end;
}

/** 4 つの行い（買い手の署名・Router の署名・送信・gas）の結果を、証拠から決める。 */
export function decideActions(e: AttemptEvidence): ActionDecisions {
  // 買い手の署名。
  let buyerSign: KindDecision;
  const marker = e.markers.buyer;
  if (marker.state === "revoked") buyerSign = decision("not_performed", "buyer_marker_revoked");
  else if (marker.state !== "used") buyerSign = decision("unknown", `buyer_marker_${marker.state}`);
  else if (marker.authorization === undefined) buyerSign = decision("failed", "buyer_marker_without_identity");
  else if (e.sourceUsed.s === "present" && e.sourceUsed.v.used) buyerSign = decision("succeeded", "buyer_marker_used", "authorization_used_at_finalized_block");
  else if (e.facilitator.s === "present" && e.facilitator.v.intents.length > 0) buyerSign = decision("succeeded", "buyer_marker_used", "facilitator_intent");
  else if (e.buyer.s === "present" && e.buyer.v.paidStatus !== undefined) buyerSign = decision("succeeded", "buyer_marker_used", "paid_request_answered");
  else if (expiredUnusedOf(e)) buyerSign = decision("failed", "buyer_marker_used", "expired_unused_at_finalized_block");
  else buyerSign = decision("unknown", "buyer_marker_used", "no_use_evidence");

  // Router の署名。
  let routerSign: KindDecision;
  if (e.markers.routerSign === "revoked") routerSign = decision("not_performed", "router_sign_permit_revoked");
  else if (e.markers.routerSign !== "used") routerSign = decision("unknown", `router_sign_permit_${e.markers.routerSign}`);
  else if (e.router.s === "present" && e.router.v.authorizations.length > 0) routerSign = decision("succeeded", "router_sign_permit_used", "router_journal_authorization");
  else routerSign = decision("unknown", "router_sign_permit_used", e.router.s === "unreadable" ? "router_journal_unreadable" : "router_journal_no_authorization");

  // 送信と gas。
  let send: KindDecision;
  let gas: KindDecision & { readonly wei?: bigint };
  if (e.markers.send === "revoked") {
    send = decision("not_performed", "send_permit_revoked");
    gas = decision("not_performed", "send_permit_revoked");
  } else if (e.markers.send !== "used") {
    send = decision("unknown", `send_permit_${e.markers.send}`);
    gas = decision("unknown", `send_permit_${e.markers.send}`);
  } else if (e.facilitator.s !== "present") {
    send = decision("unknown", "send_permit_used", e.facilitator.s === "unreadable" ? "facilitator_journal_unreadable" : "facilitator_journal_no_intent");
    gas = decision("unknown", ...send.evidence);
  } else if (e.facilitator.v.aborted && e.facilitator.v.settled === undefined && e.sourceTx.s === "absent") {
    send = decision("failed", "send_permit_used", "facilitator_aborted_before_send");
    const still = e.gas.s === "present" && e.gas.v.balanceAfter === e.gas.v.balanceBefore && e.gas.v.nonceAfter === e.gas.v.nonceBefore;
    gas = still ? { ...decision("failed", "facilitator_aborted_before_send", "balance_and_nonce_unchanged"), wei: 0n } : decision("unknown", "facilitator_aborted_before_send", "balance_or_nonce_not_confirmed");
  } else if (e.sourceTx.s !== "present") {
    send = decision("unknown", "send_permit_used", "facilitator_intent", e.sourceTx.s === "unreadable" ? "receipt_unreadable" : "no_receipt");
    gas = decision("unknown", ...send.evidence);
  } else {
    send = e.sourceTx.v.status === "success" ? decision("succeeded", "send_permit_used", "facilitator_intent", "receipt_success") : decision("failed", "send_permit_used", "facilitator_intent", "receipt_reverted");
    const agreement = gasAgreementOf(e);
    gas = agreement.state === "ok" ? { ...decision("succeeded", "receipt_cost", "facilitator_journal_cost", "balance_delta"), wei: agreement.wei } : decision("unknown", agreement.code);
  }
  return { buyerSign, routerSign, send, gas };
}

/** Router の見届けの行の結果の語（`src/core/mainnet-records.ts` の `ReconcileOutcome`）。 */
export const WITNESS_OUTCOMES = ["finalized", "paid_finalized", "unused_after_expiry", "canceled"] as const;

export const LINK_NAMES = ["buyer_payment", "router_evidence", "issuance", "upstream_settlement", "witness", "gas", "no_duplicate", "accounts"] as const;
export type LinkName = (typeof LINK_NAMES)[number];
export interface LinkResult {
  readonly link: LinkName;
  /** `ok` = 合う。`mismatch` = 食い違い。`pending` = まだ無い（待つ）。`unreadable` = 読めない。 */
  readonly state: "ok" | "mismatch" | "pending" | "unreadable";
  readonly code: string;
}

/** 取引が、その authorization の実行ちょうど 1 つか（移転 1 つ・使用 1 つ・有効な時間の内）。 */
function executionProblemOf(tx: ChainTx, auth: Authorization): string | undefined {
  if (tx.status !== "success") return "tx_reverted";
  if (tx.transfers.length !== 1 || tx.used.length !== 1) return "event_count";
  const [transfer, used] = [tx.transfers[0]!, tx.used[0]!];
  if (transfer.from !== auth.from) return "payer";
  if (transfer.to !== auth.to) return "recipient";
  if (transfer.value !== auth.value) return "amount";
  if (used.authorizer !== auth.from || used.nonce !== auth.nonce) return "authorization_identity";
  const [after, before] = [big(auth.validAfter), big(auth.validBefore)];
  if (after === undefined || before === undefined || !(after < BigInt(tx.timestamp) && BigInt(tx.timestamp) < before)) return "validity_window";
  return undefined;
}

/** 取引が、今の確定した block の列に載っていると確かめられているか（`ChainTx.finalizedBy`）。 */
const finalizedIn = (tx: ChainTx, finalized: AttemptEvidence["finalized"]): boolean => finalized.s === "present" && tx.finalizedBy !== undefined && tx.finalizedBy === finalized.v.hash;

/**
 * 照らし合わせの輪（1 件の購入）。**署名の前の検査**（offer・署名する値: `buyer.ts`）とは別に、**後で**、残った証拠どうしを比べる。
 * 1. `buyer_payment`: 買い手の支払いの取引（hash・払い手・受取先・額・署名の身元 = 署名者と nonce・有効な時間）。範囲、買い手の印、
 *    facilitator の送信の行、買い手が受け取った領収と比べる。
 * 2. `router_evidence`: Router の証拠の行（結びつけた署名・決済の行の hash・block・払い手）。
 * 3. `issuance`: 発行（上流用の署名の身元 = Router の署名者と nonce・受取先・額・有効な時間）。Router の記録と、買い手が受け取った credential。
 * 4. `upstream_settlement`: 上流の領収と、上流の決済の取引。本文が届いたこと。
 * 5. `witness`: 見届けの結果が `finalized` で、同じ取引・同じ block。
 * 6. `gas`: 残高の差 = receipt の費用 = facilitator の記録の費用。nonce が 1 つ進んだ。
 * 7. `no_duplicate`: 送信の行・注文・発行の署名・発行が、それぞれ 1 つ。
 * 8. `accounts`: 買い手・Router の署名者・受取先のアドレスから、取引が出ていない。
 */
export function reconcileLinks(e: AttemptEvidence, terms: ReconcileTerms): LinkResult[] {
  const out: LinkResult[] = [];
  const add = (link: LinkName, state: LinkResult["state"], code: string = state): void => void out.push({ link, state, code });
  const signed = e.markers.buyer.state === "used" ? e.markers.buyer.authorization : undefined;
  const need = (link: LinkName, ...seen: readonly Seen<unknown>[]): boolean => {
    if (seen.some((s) => s.s === "unreadable")) return add(link, "unreadable"), false;
    if (seen.some((s) => s.s === "absent")) return add(link, "pending", "evidence_absent"), false;
    return true;
  };
  const router = e.router.s === "present" ? e.router.v : undefined;
  const facilitator = e.facilitator.s === "present" ? e.facilitator.v : undefined;
  const source = e.sourceTx.s === "present" ? e.sourceTx.v : undefined;
  const buyer = e.buyer.s === "present" ? e.buyer.v : undefined;

  // **筋の通った失敗した購入**: 失敗した取引で、credential が出ていない（Router の記録に発行の署名の行も発行の行も無い・Router の署名の
  // 許しが使われていない・買い手は credential を受けていない）。署名は範囲のとおりで、送ったのは gas の署名者、facilitator の記録は、その
  // 取引の送信の行 1 つと失敗の費用の行（決済の行は無い）。支払いは起きていない。
  const signedOk = signed !== undefined && signed.from === terms.buyer && signed.to === terms.recipient && signed.value === terms.buyerPayment;
  const noIssuance = router === undefined ? e.router.s === "absent" : router.authorizations.length === 0 && router.issued.length === 0;
  // 買い手の答えの記録がある時: その答えに credential が無いこと。記録が**無い**時（答えを保存する前に落ちた。レビュー 4 回目の M1）:
  // 買い手の答えに頼らず、Router の署名の許しが「取り消した」か「使われていない」（= 署名器は署名していない。「使われた」「読めない」は、
  // 筋が通らない側）ことで言う。記録が読めない時は、どちらでもない（筋が通らない側）。
  const noCredential =
    noIssuance && (buyer !== undefined ? e.markers.routerSign !== "used" && buyer.headerSha256 === undefined && buyer.credential === undefined : e.buyer.s === "absent" && (e.markers.routerSign === "revoked" || e.markers.routerSign === "unused"));
  const coherentRevert =
    signed !== undefined &&
    source !== undefined &&
    facilitator !== undefined &&
    source.status === "reverted" &&
    noCredential &&
    signedOk &&
    source.sender === terms.gasSigner &&
    facilitator.reverted !== undefined &&
    facilitator.settled === undefined &&
    facilitator.intents.length === 1 &&
    facilitator.intents[0]!.txHash === source.hash &&
    sameAuthorization(facilitator.intents[0]!.authorization, signed);

  // 1.
  if (signed === undefined) add("buyer_payment", e.markers.buyer.state === "unreadable" ? "unreadable" : "pending", "no_signed_identity");
  else if (need("buyer_payment", e.sourceTx, e.facilitator, e.buyer)) {
    // 筋の通った失敗した購入は、食い違いにしない（`source_reverted`: 待つ。成功にはならない）。gas は、失敗の費用の行で実費が決まり、購入は、
    // 署名の期限が確定した block で過ぎた時に「失敗」になる（`decidePurchase`。レビュー 2 回目の必須 3: 証拠で立ち直る分類）。
    const problem =
      !signedOk
        ? "signed_terms"
        : (executionProblemOf(source!, signed) ??
          (facilitator!.intents.length === 0 || facilitator!.intents[0]!.txHash !== source!.hash || !sameAuthorization(facilitator!.intents[0]!.authorization, signed)
            ? "facilitator_intent"
            : source!.sender !== terms.gasSigner
              ? "sender"
              : buyer!.receiptSuccess !== true || buyer!.receiptNetwork !== terms.network || buyer!.receiptTx !== source!.hash || !sameParty(buyer!.receiptPayer, terms.buyer)
                ? "buyer_receipt"
                : undefined));
    if (coherentRevert) add("buyer_payment", "pending", "source_reverted");
    else add("buyer_payment", problem === undefined ? "ok" : "mismatch", problem ?? "ok");
  }

  // 2.
  if (need("router_evidence", e.router, e.sourceTx)) {
    const settled = router!.settled;
    const problem = !sameAuthorization(router!.bound, signed)
      ? "bound_identity"
      : settled === undefined
        ? undefined
        : settled.txRef !== source!.hash
          ? "tx_hash"
          : settled.blockNumber !== source!.blockNumber || settled.blockHash !== source!.blockHash
            ? "block"
            : settled.eventId !== signed!.nonce || settled.payer !== terms.buyer
              ? "payer_identity"
              : undefined;
    if (problem === undefined && settled === undefined) add("router_evidence", "pending", "no_settled_row");
    else add("router_evidence", problem === undefined ? "ok" : "mismatch", problem ?? "ok");
  }

  // 3.
  if (need("issuance", e.router, e.buyer)) {
    const auth = router!.authorizations[0];
    const issued = router!.issued[0];
    if (auth === undefined || issued === undefined) add("issuance", "pending", "no_issuance_row");
    else {
      const [after, before] = [big(auth.validAfter), big(auth.validBefore)];
      const expires = Number.isSafeInteger(issued.expiresAtMs) && issued.expiresAtMs > 0 ? BigInt(issued.expiresAtMs) : undefined;
      const problem =
        auth.from !== terms.routerSigner
          ? "signer"
          : auth.to !== terms.upstreamPayTo
            ? "pay_to"
            : auth.value !== terms.upstreamAmount
              ? "amount"
              : after === undefined || before === undefined || expires === undefined || before - after <= 0n || before * 1000n > expires + BigInt(LIVE_MAX_AUTHORIZATION_VALIDITY_SECONDS) * 1000n || before * 1000n < expires
                ? "validity_window"
                : buyer!.credentialProblem !== undefined
                  ? `credential_${buyer!.credentialProblem}`
                  : !sameRecordedAuthorization(buyer!.credential, auth)
                    ? "credential_identity"
                    : buyer!.headerSha256 !== issued.headerSha256
                      ? "header_digest"
                      : // 買い手が受け取った支払いの id は、Router の注文の id と同じ（レビュー 1 回目の M4）。
                        buyer!.paymentId === undefined || buyer!.paymentId !== router!.paymentId
                        ? "payment_id"
                        : undefined;
      add("issuance", problem === undefined ? "ok" : "mismatch", problem ?? "ok");
    }
  }

  // 4.
  // 上流の答えが 200 でない・届かなかった・本文が無い・領収が無いは、取引を待たずに食い違い（道具は、上流に 1 回しか示さない）。
  const early = e.delivery.s !== "present" ? undefined : e.delivery.v.status !== 200 ? "status" : e.delivery.v.bodyBytes <= 0 ? "empty_body" : e.delivery.v.receipt === undefined || !e.delivery.v.receipt.success ? "receipt" : undefined;
  if (early !== undefined) add("upstream_settlement", "mismatch", early);
  else if (need("upstream_settlement", e.delivery, e.upstreamTx, e.router, e.buyer)) {
    const delivery = (e.delivery as { v: Delivery }).v;
    const tx = (e.upstreamTx as { v: ChainTx }).v;
    const auth = router!.authorizations[0];
    const problem =
      delivery.status !== 200
        ? "status"
        : delivery.bodyBytes <= 0
          ? "empty_body"
          : delivery.presentedSha256 !== buyer!.headerSha256
            ? "presented_header"
            : delivery.receipt === undefined || !delivery.receipt.success || delivery.receipt.network !== terms.network
              ? "receipt"
              : !sameParty(delivery.receipt.payer, terms.routerSigner)
                ? "receipt_payer"
                : delivery.receipt.transaction !== tx.hash
                  ? "receipt_tx"
                  : auth === undefined
                    ? "no_authorization"
                    : executionProblemOf(tx, auth);
    if (problem !== undefined) add("upstream_settlement", "mismatch", problem);
    // 上流の決済の取引が、確定した block の列に載っていると確かめられるまで、待つ（高さだけでは決めない: レビュー 1 回目の M5）。
    else if (e.finalized.s === "unreadable") add("upstream_settlement", "unreadable");
    else if (!finalizedIn(tx, e.finalized)) add("upstream_settlement", "pending", "upstream_not_finalized");
    else add("upstream_settlement", "ok");
  }

  // 5. 見届け: (a) Router の見届けの行（あれば、`finalized` で、同じ取引・同じ block）。(b) 道具が自分で、買い手の支払いの取引が確定した
  //    block の列に載っていると確かめた（block の hash で。高さだけでは決めない）。成功には (a) と (b) の両方。行がまだ無い時だけ、
  //    `no_witness_row`（照らし合わせだけの起動は、(b) を「同じ強さの証明」として「見届け待ち」の成功にできる: `decidePurchase`）。
  if (need("witness", e.router, e.sourceTx)) {
    const witness = router!.witness;
    // 見届け `unused_after_expiry`（本番の Router が、使われずに期限の切れた署名に書く。取り込みは無く、確定の anchor だけ）は、**筋の通った
    // 失敗した購入の時だけ**受ける（レビュー 3 回目の M1: 正しい失敗で実施を終えない）。受けるのは、行に確定の anchor があり、道具が自分でも、
    // 同じ確定した block で「未使用・期限切れ」と読めた時。道具の読みが「使われている」なら食い違い。まだ読めていなければ待つ。
    // 筋の通らない証拠（credential が出ている・取引は成功・費用の行が無い…）は、下の決まりのまま食い違い（実施を終える）。
    if (witness !== undefined && witness.outcome === "unused_after_expiry" && coherentRevert) {
      if (witness.anchor === undefined || !UINT_FIELD.test(witness.anchor.number) || !HASH_FIELD.test(witness.anchor.hash)) add("witness", "mismatch", "unused_anchor");
      else if (e.sourceUsed.s === "unreadable" || e.finalized.s === "unreadable") add("witness", "unreadable");
      else if (e.sourceUsed.s === "present" && e.sourceUsed.v.used) add("witness", "mismatch", "unused_but_used");
      else if (!expiredUnusedOf(e)) add("witness", "pending", "unused_after_expiry_unconfirmed");
      else add("witness", "ok", "unused_after_expiry");
    } else if (witness !== undefined && witness.outcome !== "finalized") add("witness", "mismatch", `outcome_${fieldOf.status(witness.outcome, WITNESS_OUTCOMES)}`);
    else if (witness !== undefined && (witness.txRef !== source!.hash || witness.blockNumber !== source!.blockNumber || witness.blockHash !== source!.blockHash)) add("witness", "mismatch", "inclusion");
    else if (e.finalized.s === "unreadable") add("witness", "unreadable");
    else if (!finalizedIn(source!, e.finalized)) add("witness", "pending", "source_not_finalized");
    else if (witness === undefined) add("witness", "pending", "no_witness_row");
    else add("witness", "ok");
  }

  // 6.
  const agreement = gasAgreementOf(e);
  add("gas", agreement.state === "ok" ? "ok" : agreement.state === "absent" ? "pending" : agreement.state, agreement.state === "ok" ? "ok" : agreement.code);

  // 7.
  if (need("no_duplicate", e.router, e.facilitator)) {
    const problem = facilitator!.intents.length !== 1 ? "sends" : router!.orders !== 1 ? "orders" : router!.bindings !== 1 ? "bindings" : router!.authorizations.length > 1 ? "router_signatures" : router!.issued.length > 1 ? "issuances" : undefined;
    add("no_duplicate", problem === undefined ? "ok" : "mismatch", problem ?? "ok");
  }

  // 8.
  if (need("accounts", e.accounts)) {
    const counts = (e.accounts as { v: { buyer: number; routerSigner: number; recipient: number } }).v;
    const problem = counts.buyer !== 0 ? "buyer_sent_tx" : counts.routerSigner !== 0 ? "router_signer_sent_tx" : counts.recipient !== 0 ? "recipient_sent_tx" : undefined;
    add("accounts", problem === undefined ? "ok" : "mismatch", problem ?? "ok");
  }
  return out;
}

/**
 * 記録のファイルの状態。`refused_before_admission` = **始める前に拒まれた試み**（レビュー 2 回目の必須 2）: 予約の途中で数の記録が拒み、
 * 済んでいた予約は全て「行われなかった」で戻してある。許しの行は 1 つも無い（門を通っていない）。終わりの状態。
 */
export type RecordStatus = "preparing" | "begun" | "finished" | "reconciled" | "awaiting_witness" | "failed" | "stopped" | "refused_before_admission";
export const RECORD_STATUSES: readonly RecordStatus[] = Object.freeze(["preparing", "begun", "finished", "reconciled", "awaiting_witness", "failed", "stopped", "refused_before_admission"]);

/**
 * **立ち直りの分類**（レビュー 2 回目の必須 3。閉じた表）。止まった・決着していない試みは、必ず次のどれか 1 つ:
 * - `recoverable_from_evidence`（a）: 止めた行は無い。証拠が足りない・読めない・まだ無い（receipt・確定・見届けの行・署名の期限）だけ。
 *   照らし合わせだけの起動が、証拠がそろった時に決着させる。失敗した取引（credential なし）も、ここ: gas は失敗の費用の行で実費が決まり、
 *   購入は署名の期限が確定した block で過ぎた時に「失敗」になる。それまで、次の試みは始まらない（時間の上限は無い: 持ち主が実施を終えてよい）。
 * - `resume_by_one_approval`: 数の記録が自分で止めた 1 つの理由（gas の実費が予約を越えた: `gas_actual_over_reserved`）だけ。結果は全て
 *   分かっている（実費を記録して止めた）。持ち主が、その止めた行を名指す新しい承認を 1 つ出した時だけ、再開する（b4 の決まり）。
 * - `retires_exercise`（c）: **この数の記録での実施を終える**。再開の道は無い（入口は、この止めた行を名指す新しい承認でも開かない:
 *   `ledger_retired`）。上限の表に、終えたことを書く。食い違い・払ったのに credential や本文が無い・記録のファイルが無い／壊れた／合わない・
 *   確かめ直しが通らない・facilitator の退役・配備の停止・予期しない取引・nonce の食い違い。表に無い理由も、ここ。
 * 運用者の裁定で結果を決める道（b）は作っていない: (b) にあたるものは、全て (c)。
 */
export type RecoveryClass = "recoverable_from_evidence" | "resume_by_one_approval" | "retires_exercise";
export const STOP_RECOVERY: Readonly<Record<string, "resume_by_one_approval" | "retires_exercise">> = Object.freeze({
  gas_actual_over_reserved: "resume_by_one_approval",
  ...Object.fromEntries(LINK_NAMES.map((link) => [`reconciliation_mismatch_${link}`, "retires_exercise" as const])),
  paid_without_credential: "retires_exercise",
  paid_without_delivery: "retires_exercise",
  // 記録のファイルが無い: 作り直せない（買い手が受け取った答えと、上流の答えは、記録のファイルにしか無い）。
  purchase_record_missing: "retires_exercise",
  purchase_record_malformed: "retires_exercise",
  purchase_record_inconsistent: "retires_exercise",
  purchase_reverify_failed: "retires_exercise",
  facilitator_retired: "retires_exercise",
  deployment_halted: "retires_exercise",
  unexpected_transaction: "retires_exercise",
  gas_signer_nonce_mismatch: "retires_exercise",
  driver_stop: "retires_exercise",
});
/** 止めた理由の分類。表に無い理由は、終える側。 */
export function recoveryClassOfStop(reason: string): "resume_by_one_approval" | "retires_exercise" {
  return Object.hasOwn(STOP_RECOVERY, reason) ? STOP_RECOVERY[reason]! : "retires_exercise";
}
/** 1 つの試みの分類。`stop` = 効いている止めた理由（あれば）。`unresolved` = 決着していない予約があるか。 */
export function attemptRecoveryOf(input: { readonly stop: string | undefined; readonly unresolved: boolean }): RecoveryClass | "settled" {
  if (input.stop !== undefined) return recoveryClassOfStop(input.stop);
  return input.unresolved ? "recoverable_from_evidence" : "settled";
}

/**
 * 購入の結果を決める。`mode` = 今の起動（`run` = 子が動いている。`reconcile` = 照らし合わせだけの起動: Router が動いていないので、見届けの
 * 行は増えない。ほかの輪が全て合い、**確定した block が 2 つの取引の block に届いている**と自分で読めた時は、成功（`awaiting_witness`）にする。
 * 次に動く起動で、見届けの行を確かめる）。
 */
export function decidePurchase(e: AttemptEvidence, actions: ActionDecisions, links: readonly LinkResult[], mode: "run" | "reconcile"): KindDecision & { readonly status: RecordStatus; readonly stop?: string } {
  const states = links.map((l) => `${l.link}:${l.state}`);
  // 買い手の署名は、もう使えない: 同じ確定した block で「未使用」と読め、その block の時刻が署名の終わりを過ぎた。
  const expired = expiredUnusedOf(e);
  const noCredential = actions.routerSign.outcome === "not_performed";
  // 払っていないと言える: credential は出ておらず（この後も出ない）、送信は行われなかったか失敗で、買い手の署名は無いか・もう使えない。
  const unpaid = noCredential && (actions.send.outcome === "not_performed" || actions.send.outcome === "failed") && (actions.buyerSign.outcome === "not_performed" || actions.buyerSign.outcome === "failed" || expired);
  if (unpaid) return { ...decision("failed", `buyer_sign_${actions.buyerSign.outcome}`, `send_${actions.send.outcome}`, "router_sign_not_performed", ...(expired ? ["expired_unused_at_finalized_block"] : [])), status: "failed" };
  if (actions.send.outcome === "succeeded") {
    // 払ったが、credential は出ていない（この後も出ない）。成功にはならない。止めて、持ち主に知らせる（返金の扱いは運用者）。
    if (noCredential) return { ...decision("failed", "send_succeeded", "router_sign_not_performed"), status: "failed", stop: "paid_without_credential" };
    // 照らし合わせだけの起動で、買い手の答え・上流の答えの記録が無い: 前の起動は、credential を使う前に落ちた（credential は、その起動の中にしか無い）。
    if (mode === "reconcile" && (e.buyer.s === "absent" || e.delivery.s === "absent")) return { ...decision("failed", "send_succeeded", e.buyer.s === "absent" ? "no_buyer_response_record" : "no_delivery_record"), status: "failed", stop: "paid_without_delivery" };
  }
  if (links.some((l) => l.state === "mismatch")) return { ...decision("unknown", ...states), status: "stopped" };
  if (links.every((l) => l.state === "ok")) return { ...decision("succeeded", ...states), status: "reconciled" };
  const others = links.filter((l) => l.link !== "witness");
  const witness = links.find((l) => l.link === "witness");
  // 照らし合わせだけの起動（Router が動いていないので、見届けの行は増えない）: ほかの輪が全て合い（上流の決済の取引の確定を含む）、見届けの輪が
  // 「行が無いだけ」（= 買い手の支払いの取引の確定は、道具が block の hash で確かめた）の時は、成功（`awaiting_witness`）。高さの比較では決めない。
  if (mode === "reconcile" && others.every((l) => l.state === "ok") && witness?.state === "pending" && witness.code === "no_witness_row" && e.sourceTx.s === "present" && e.upstreamTx.s === "present" && finalizedIn(e.sourceTx.v, e.finalized) && finalizedIn(e.upstreamTx.v, e.finalized)) {
    return { ...decision("succeeded", ...states, "both_transactions_in_finalized_chain_by_block_hash"), status: "awaiting_witness" };
  }
  return { ...decision("unknown", ...states), status: "finished" };
}

/** 止める理由（数の記録に `stop` として残す）。無ければ `undefined`。読めない記録は、止める理由にしない（道具は、読めるまで次を始めない）。 */
export function stopReasonOf(input: { readonly links: readonly LinkResult[]; readonly facilitatorHeld: Seen<boolean>; readonly deploymentHalted: Seen<boolean> }): string | undefined {
  const mismatch = input.links.find((l) => l.state === "mismatch");
  if (mismatch !== undefined) return `reconciliation_mismatch_${mismatch.link}`;
  if (input.facilitatorHeld.s === "present" && input.facilitatorHeld.v) return "facilitator_retired";
  if (input.deploymentHalted.s === "present" && input.deploymentHalted.v) return "deployment_halted";
  // facilitator の起動の恒久の拒否は、ここでは決めない: 起動側は、その知らせを stderr にしか出さない（構造のある口が無い）。stderr は読まない
  // （レビュー 1 回目の should-fix 4）。道具は、facilitator の準備の口が 200 を返すまで、次を始めない（`driver.ts` の `hold`。起動のたびに読み直す）。
  return undefined;
}

/**
 * gas の予約の決め方（試みを始める前）。**越えられない線**: 量 = 束の 1 件の gas の上限、値段 = 見積もり（`maxFeePerGas`）の 2 倍（束の値段の
 * 上限まで）。送信の許し（`permit.ts`）は、署名した取引の `gas`・`maxFeePerGas` がこれを越えれば送らないので、実行の分は、この積を越えられない。
 * **越えたら止まる線**: L1 の分。取引の欄で縛れない（L1 の値段で決まる）ので、束の「L1 の分の予約の上限」を足して予約し、実費が予約の全部を
 * 越えたら、数の記録が止まる（`ledger.ts`）。見積もりが読めない・束の値段の上限を越える時は、始めない。
 */
export function gasCeilingsOf(
  fee: { readonly maxFeePerGas: bigint } | undefined,
  caps: { readonly maxGasPerTransaction: bigint; readonly maxGasPriceWei: bigint; readonly l1ReserveWei: bigint },
): { readonly ok: true; readonly gasLimitCeiling: bigint; readonly maxFeePerGasCeilingWei: bigint; readonly l1ReserveWei: bigint; readonly allInWei: bigint } | { readonly ok: false; readonly code: "fee_unreadable" | "fee_over_cap" } {
  if (fee === undefined || typeof fee.maxFeePerGas !== "bigint" || fee.maxFeePerGas <= 0n) return { ok: false, code: "fee_unreadable" };
  if (fee.maxFeePerGas > caps.maxGasPriceWei) return { ok: false, code: "fee_over_cap" };
  const doubled = fee.maxFeePerGas * 2n;
  const maxFeePerGasCeilingWei = doubled > caps.maxGasPriceWei ? caps.maxGasPriceWei : doubled;
  return { ok: true, gasLimitCeiling: caps.maxGasPerTransaction, maxFeePerGasCeilingWei, l1ReserveWei: caps.l1ReserveWei, allInWei: caps.maxGasPerTransaction * maxFeePerGasCeilingWei + caps.l1ReserveWei };
}

export interface LimitRow {
  readonly limit: "attempts" | "buyer_signatures" | "router_signatures" | "sends" | "gas_wei" | "successes";
  readonly max: string;
  /** 決着して、数に入ったもの。 */
  readonly consumed: string;
  /** この起動の、結果の無い予約。 */
  readonly reserved: string;
  /** 未決（結果が「分からない」・前の起動の結果の無い予約）。 */
  readonly unresolved: string;
  readonly remaining: string;
}

export interface LimitsReport {
  readonly rows: readonly LimitRow[];
  readonly approval: { readonly id: string; readonly scopeSha256: string; readonly originalApprovalId: string; readonly resumesStop: string | null };
  /** 止めた行。`recovery` = 再開済み（`resumed`）か、止めた理由の分類（`recoveryClassOfStop`）。 */
  readonly stops: readonly { readonly reason: string; readonly hash: string; readonly recovery: "resumed" | "resume_by_one_approval" | "retires_exercise" }[];
  /** この数の記録での実施を終えたか（再開できない止めた行がある）。 */
  readonly retired: boolean;
  /**
   * この起動で、止める行・実施を終える印（`stop_not_recorded:<理由>`）か、運用者の保留の印（`operator_hold_not_recorded:<理由>`）が
   * 書けなかった（無ければ `null`）。表の先頭に出る（レビュー 4 回目の M2）。
   */
  readonly notRecorded: string | null;
  /** 持ち主に見せる表（markdown）。 */
  readonly text: string;
}

/**
 * 持ち主に見せる上限の表。6 つの上限それぞれを、消費・予約・未決・残りに分ける。`counts` は数の記録の数（決着したものと、出ている予約の和）。
 * 成功の行の「予約」「未決」は、まだ結果の無い購入（成功になり得る数）。成功の「残り」は、上限 − 成功した数 − 予約 − 未決
 * （ほかの行と同じ: 結果の無い購入は、成功になり得るので、残りに数えない）。
 */
export function limitsReportOf(input: {
  readonly limits: LedgerLimits;
  readonly counts: LedgerCounts;
  readonly reservations: readonly { readonly kind: LedgerKind; readonly state: "open" | "unresolved"; readonly wei?: bigint }[];
  readonly approval: { readonly id: string; readonly scopeSha256: string; readonly resumesStop: string | null | undefined };
  readonly original: { readonly approvalId: string };
  /** 止めた行（`resumedBy` = 再開した承認の id。あれば）。 */
  readonly stops: readonly { readonly reason: string; readonly hash: string; readonly resumedBy?: string }[];
  /**
   * 実施を終える印（レビュー 3 回目の should-fix: 再開できる止めた行が効いている間に見つかった、実施を終える理由。数の記録は、止めた後に
   * 2 つ目の止める行を受けないので、道具が印のファイルに残す）。あれば、再開していない止めた行は、どれも「実施を終える」。読めない印は
   * `{ reason: "unreadable", stopHash: "unreadable" }`。
   */
  readonly retirement?: { readonly reason: string; readonly stopHash: string };
  /** この起動で書けなかったもの（`stop_not_recorded:<理由>`・`operator_hold_not_recorded:<理由>`）。 */
  readonly notRecorded?: string;
}): LimitsReport {
  const count = (kind: LedgerKind, state: "open" | "unresolved"): bigint => BigInt(input.reservations.filter((r) => r.kind === kind && r.state === state).length);
  const wei = (state: "open" | "unresolved"): bigint => input.reservations.filter((r) => r.kind === "gas" && r.state === state).reduce((sum, r) => sum + (r.wei ?? 0n), 0n);
  const row = (limit: LimitRow["limit"], max: bigint, total: bigint, reserved: bigint, unresolved: bigint): LimitRow => ({ limit, max: max.toString(), consumed: (total - reserved - unresolved).toString(), reserved: reserved.toString(), unresolved: unresolved.toString(), remaining: (max - total).toString() });
  const { limits, counts } = input;
  const rows: LimitRow[] = [
    row("attempts", BigInt(limits.maxAttempts), BigInt(counts.purchaseAttempts), count("purchase", "open"), count("purchase", "unresolved")),
    row("buyer_signatures", BigInt(limits.maxBuyerSignatures), BigInt(counts.buyerSignatures), count("buyer_sign", "open"), count("buyer_sign", "unresolved")),
    row("router_signatures", BigInt(limits.maxRouterSignatures), BigInt(counts.routerSignatures), count("router_sign", "open"), count("router_sign", "unresolved")),
    row("sends", BigInt(limits.maxSends), BigInt(counts.sends), count("send", "open"), count("send", "unresolved")),
    row("gas_wei", BigInt(limits.maxGasSpendWei), counts.gasWei, wei("open"), wei("unresolved")),
    // 成功の残り = 上限 − 成功した数 − まだ結果の無い購入（予約・未決: どれも成功になり得る）。
    { limit: "successes", max: String(limits.maxSuccesses), consumed: String(counts.successes), reserved: count("purchase", "open").toString(), unresolved: count("purchase", "unresolved").toString(), remaining: (BigInt(limits.maxSuccesses) - BigInt(counts.successes) - count("purchase", "open") - count("purchase", "unresolved")).toString() },
  ];
  const approval = { id: input.approval.id, scopeSha256: input.approval.scopeSha256, originalApprovalId: input.original.approvalId, resumesStop: input.approval.resumesStop ?? null };
  const stops = input.stops.map((stop) => ({ reason: stop.resumedBy === undefined ? stop.reason : `${stop.reason} (resumed by ${stop.resumedBy})`, hash: stop.hash, recovery: stop.resumedBy === undefined ? recoveryClassOfStop(stop.reason) : ("resumed" as const) }));
  if (input.retirement !== undefined) {
    for (const [index, stop] of stops.entries()) if (stop.recovery !== "resumed") stops[index] = { ...stop, recovery: "retires_exercise" };
    stops.push({ reason: `${input.retirement.reason} (retirement marker; found while the stop above was active)`, hash: input.retirement.stopHash, recovery: "retires_exercise" });
  }
  // 止める行（または、実施を終える印）が書けなかった: 書けなかった理由は、どこにも残っていない。再開できる止めた行に隠さない（終える側）。
  const stopNotRecorded = input.notRecorded?.startsWith("stop_not_recorded:") === true;
  if (stopNotRecorded) for (const [index, stop] of stops.entries()) if (stop.recovery !== "resumed") stops[index] = { ...stop, recovery: "retires_exercise" };
  const retired = stopNotRecorded || stops.some((stop) => stop.recovery === "retires_exercise");
  const lines = [
    ...(input.notRecorded === undefined ? [] : [`NOT RECORDED: ${input.notRecorded} (operator hold: do not resume, do not restart; tell the owner)`]),
    `approval: ${approval.id} (scope sha256 ${approval.scopeSha256}); original approval: ${approval.originalApprovalId}${approval.resumesStop === null ? "" : `; resumes stop ${approval.resumesStop}`}`,
    ...stops.map((stop) => `stop: ${stop.reason} (${stop.hash}) [${stop.recovery}]`),
    // 書けたことが確かめられていない時は、「できない」と書かない: 後の起動が拒むとは限らない（task 書の限界）。禁じる、と書く。
    ...(stopNotRecorded ? ["retired: resumption is prohibited (the retirement could not be recorded, so a later start may not refuse it); unresolved reservations stay counted"] : retired ? ["retired: no resume is possible with this ledger (the exercise has ended; unresolved reservations stay counted)"] : []),
    "| limit | max | consumed | reserved | unresolved | remaining |",
    "|---|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.limit} | ${r.max} | ${r.consumed} | ${r.reserved} | ${r.unresolved} | ${r.remaining} |`),
  ];
  return { rows, approval, stops, retired, notRecorded: input.notRecorded ?? null, text: lines.join("\n") };
}

const FULL_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/**
 * **記録のファイルに残す形**: アドレス（20 byte）は `RecordedParty`（短い形 + 完全なアドレスの sha256）にする。nonce・hash（32 byte）はそのまま。
 * bigint は 10 進の文字列。既に `RecordedParty` の値は変えない（開き直した記録を、もう 1 度保存できる）。
 */
export function recorded(value: unknown): unknown {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return FULL_ADDRESS.test(v) ? partyOf(v) : v;
    if (typeof v === "bigint") return v.toString();
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([key, inner]) => [key, walk(inner)]));
    return v;
  };
  return walk(value);
}

/** **見るためだけの形**（表・出力）: アドレスは短い形（`0x1234…abcd`）。比べるのには使わない（比べるのは、完全なアドレスか、その sha256）。 */
export function abbreviated<T>(value: T): T {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return FULL_ADDRESS.test(v) ? shortOf(v) : v;
    if (typeof v === "bigint") return v.toString();
    if (Array.isArray(v)) return v.map(walk);
    if (typeof v === "object" && v !== null) return Object.fromEntries(Object.entries(v).map(([key, inner]) => [key, walk(inner)]));
    return v;
  };
  return walk(value) as T;
}
