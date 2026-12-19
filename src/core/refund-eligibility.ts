import { networkFamilyOf, SUBETHA_ZERC20_ASSETS } from "../shared/networks.js";
import { claimPaymentIdOf, inboundKeyOf, isPayerShape } from "./inbound-key.js";
import { isTerminal, stableJson, type DestinationOutcome, type InternalStatus } from "./intent.js";
import type { AuthorizationFact, PurchaseFacts } from "./refund.js";

/**
 * 返金の予定を書いてよいかの判定（`docs/refund-design.md` §6.2 の 9 条件と §6.2b）。**純粋な関数**: 入力は全て引数で、journal・設定・時計・チェーンを読まない。
 *
 * - 除外の一覧ではなく、満たすべき条件の積で決める。1 つでも言えなければ拒否する（既定は拒否）。
 * - `evidence` は**形と網羅**だけを見る（どの nonce にも確認があるか、ブロックの欄があるか）。中身の真偽（チェーンの状態）は運用者の責任で、根拠は行に残る。
 * - 通した時は、行に書く値（正規化した `evidence` を含む）を返す。呼び出し側（store）は、この判定と追記を同じ queue の中で行う。
 */

/** 判定に使う、兄弟（同じ受信の支払いを参照する購入）の 1 件。store が intent と行の事実から組み立てる。 */
export interface RefundSibling {
  readonly paymentId: string;
  /** 経路。どれにも読めない intent（欄が壊れている等）は `unreadable`。 */
  readonly kind: "static" | "dynamic" | "handover" | "private" | "unreadable";
  /** 受信のレール（設定から引けた時だけ）。引けない購入は範囲を言えない。 */
  readonly sourceRail?: string;
  readonly status: InternalStatus;
  readonly destinationOutcome: DestinationOutcome;
  readonly source: { readonly network: string; readonly asset: string; readonly amount: string; readonly payTo: string; readonly payer?: string };
  /** 送信が x402（EVM）で、署名の前の記録（§4）が効く種類か。Solana・MPP の送信は `false`。 */
  readonly destinationRecorded: boolean;
  /**
   * 署名を返す形で、上流が MPP（Tempo）の注文が、発行の予約か署名の前の記録まで進んだ（`docs/handover-mpp-upstream-design.md` §7、要件 FR-M15）。
   * この印のある兄弟が 1 件でもあれば、どの根拠を付けても返金の予定を通さず、一覧でも R にしない:
   * 署名した取引は誰でも送出でき、「使われなかった」を確かめる手順がまだ無い（FR-M15b）。
   */
  readonly mppHandoverReserved?: boolean;
  readonly facts: PurchaseFacts;
}

export interface RefundRecipient {
  readonly network: string;
  readonly asset: string;
  readonly payTo: string;
}

/**
 * 印のある journal の兄弟の 1 件の、見届けと回復の状態（行だけから。store が組み立てる。タスク P-T5d、設計 §2.6）。
 * 返してよいのは、決着が `finalized`・`paid_finalized` で、外れておらず、確かめ直しが済んでいて、発行していない注文だけ。
 */
export interface MarkedSiblingState {
  readonly reconciled: string | undefined;
  readonly displaced: boolean;
  /** 回復の柵のもとで、確かめ直しが済んでいない。 */
  readonly recoveryOpen: boolean;
  /** 発行の記録（`handover_issued`）がある、または今の状態が発行済み。 */
  readonly issued: boolean;
  /**
   * 署名の前の記録（`handover_authorization`）。行が無ければ `undefined`。行があるのに文（署名者と nonce）が読めなければ `"unreadable"`。
   * 行がある注文は、発行の記録の有無に依らず、Router がその文の署名を確定の anchor で放した時だけ返せる（鍵の呼び出しの前には必ずこの行がある）。
   */
  readonly signed: { readonly from: string; readonly nonce: string; readonly signingDigest: string } | "unreadable" | undefined;
}

/**
 * 印のある journal の返金の判定の入力（タスク P-T5d、設計 §2.6）。これがあれば、運用者の根拠の例外（`evidence.legacy`・`evidence.payer`・
 * `evidence.unused`・`evidence.outbound`）は**どれも使わない**: 版の印・宛先・上流用の署名の確かめは、行と Router が読んだ chain だけで決める。
 */
export interface MarkedRefundFacts {
  /** 兄弟ごとの見届けと回復の状態（`paymentId` → 状態）。無い兄弟は解けていない。 */
  readonly siblings: ReadonlyMap<string, MarkedSiblingState>;
  /** Router が確定の anchor で「使われず、今後も使えない」と確かめた上流用の署名か（`outboundClearKeyOf` で問う。組は読み取りの中にあり変えられない）。 */
  readonly outboundCleared: (key: string) => boolean;
}

/**
 * 上流用の署名の確かめの鍵（注文・署名者・nonce・署名した文の digest。アドレスと nonce と digest は小文字）。chain を読む側と判定が同じ関数を使う。
 * digest を含むので、記録した文（`handover_authorization` の行の `signingDigest`）と違う文（期限だけ変えたものなど）で読んだ確かめは、判定の鍵に当たらない。
 */
export function outboundClearKeyOf(paymentId: string, from: string, nonce: string, signingDigest: string): string {
  return `${paymentId}|${from.toLowerCase()}|${nonce.toLowerCase()}|${signingDigest.toLowerCase()}`;
}

export interface RefundContext {
  readonly policy: "none" | "manual";
  /** 印のある journal だけ（P-T5d）。無ければ今までどおりの判定（testnet）。 */
  readonly marked?: MarkedRefundFacts;
  /** その `inboundKey` を参照する全ての購入。 */
  readonly siblings: readonly RefundSibling[];
  /** その `inboundKey` に、`refund_sent` か、取り消されていない `refund_planned` がある。 */
  readonly held: boolean;
  /** その `inboundKey` の `inbound_claim` の行がある。 */
  readonly claimRecorded: boolean;
  /** journal 上で進行中の購入（終端でなく、`created` でもない）の受取先。 */
  readonly inProgress: readonly RefundRecipient[];
  /** プロセスの中で実行中の購入の数（§6.2 の 7）。 */
  readonly activePurchases: number;
  /** Router が受取先として使ったことのあるアドレス（今の設定と journal の `created` の行）。§6.2b だけが使う。 */
  readonly knownRecipients: readonly RefundRecipient[];
  /** settle 済みなのに `inboundKey` を作れなかった購入（取引の参照が形どおりでない）の受取先。§6.2b だけが使う: 同じ受取先の申告は、その購入の支払いかもしれない。 */
  readonly unindexedSettlements: readonly RefundRecipient[];
}

export interface RefundPlanRequest {
  readonly inboundKey: unknown;
  /** 返金の対象の購入。購入が journal に無い支払い（§6.2b）では省く。 */
  readonly paymentId?: unknown;
  readonly to: unknown;
  readonly amount: unknown;
  readonly asset: unknown;
  readonly network: unknown;
  readonly reason: unknown;
  readonly evidence: unknown;
  /** §6.2b: `inbound_claim` の行が無い申告を、運用者が自分の確認で通す。 */
  readonly manualClaim?: unknown;
}

export interface RefundBlockRef {
  readonly number: string;
  readonly hash: string;
  /** ブロックの時刻（unix 秒）。期限の後の未使用を示す時に要る。 */
  readonly time?: string;
}

export interface RefundEvidence {
  readonly inbound: { readonly block: RefundBlockRef; readonly amount: string; readonly payTo: string; readonly tx?: string; readonly asset?: string; readonly from?: string };
  readonly payer?: { readonly from: string; readonly basis: string };
  readonly legacy?: { readonly basis: string };
  /** 署名ごとの確認。署名は `network`・`asset`（token の contract）・`from`（署名者）・`nonce` の組で決まる: 4 つとも書く。 */
  readonly unused?: readonly { readonly network: string; readonly asset: string; readonly from: string; readonly nonce: string; readonly result: "unused_after_expiry" | "cancelled_without_transfer"; readonly block: RefundBlockRef }[];
  readonly outbound?: readonly { readonly paymentId: string; readonly basis: string }[];
}

export interface RefundPlan {
  readonly paymentId: string;
  readonly inboundKey: string;
  readonly to: string;
  readonly amount: string;
  readonly asset: string;
  readonly network: string;
  readonly reason: string;
  readonly evidence: RefundEvidence;
}

/**
 * 印のある journal の返金の予定に残す、Router が chain で読んだ対象（設計 §2.6: 取引の hash は `inboundKey`、選んだ対象 = `authKey` とその直後の
 * `Transfer` の log の位置、取引の全ての `AuthorizationUsed` の `authKey` の集合、読んだ確定の anchor）。保留は、この集合の単位で効く。
 */
export interface RefundObserved {
  readonly authKey: string;
  /** 対象の `Transfer` の log の位置（10 進）。 */
  readonly logIndex: string;
  /** 取引の全ての `authKey`（重複なし・昇順。`authKey` を含む）。 */
  readonly authKeys: readonly string[];
  readonly anchor: { readonly number: string; readonly hash: string };
}

/** 1 つの取引の `authKey` の集合の上限（読み手の 1 つの receipt の log から作る。上限を越えた行は読めない）。 */
export const REFUND_MAX_AUTH_KEYS = 64;
const AUTH_KEY = /^eip3009\|eip155:[1-9][0-9]{0,15}\|0x[0-9a-f]{40}\|0x[0-9a-f]{40}\|0x[0-9a-f]{64}$/;
const HASH32 = /^0x[0-9a-f]{64}$/;

/** `observed` の欄を読む。形の違う値は `undefined`（黙って捨てない）。 */
export function refundObservedOf(raw: unknown): RefundObserved | undefined {
  const record = recordOf(raw);
  if (record === undefined || Object.keys(record).some((key) => key !== "authKey" && key !== "logIndex" && key !== "authKeys" && key !== "anchor")) return undefined;
  const { authKey, logIndex, authKeys } = record;
  const anchor = recordOf(record["anchor"]);
  if (typeof authKey !== "string" || !AUTH_KEY.test(authKey) || typeof logIndex !== "string" || !DECIMAL.test(logIndex)) return undefined;
  if (anchor === undefined || Object.keys(anchor).length !== 2 || typeof anchor["number"] !== "string" || !DECIMAL.test(anchor["number"]) || typeof anchor["hash"] !== "string" || !HASH32.test(anchor["hash"])) return undefined;
  // 空の集合は、対象（`authKey`）を含まないので下で断る。
  if (!Array.isArray(authKeys) || authKeys.length > REFUND_MAX_AUTH_KEYS) return undefined;
  if (!authKeys.every((key, index) => typeof key === "string" && AUTH_KEY.test(key) && (index === 0 || (authKeys[index - 1] as string) < key))) return undefined;
  if (!authKeys.includes(authKey)) return undefined;
  return Object.freeze({ authKey, logIndex, authKeys: Object.freeze([...(authKeys as string[])]), anchor: Object.freeze({ number: anchor["number"], hash: anchor["hash"] }) });
}

/** Router が読んだ取引の `AuthorizationUsed` の 1 つと、その直後の `Transfer`（chain を読む側が作る）。 */
export interface RefundChainUse {
  readonly authKey: string;
  readonly from: string;
  readonly nonce: string;
  readonly to: string;
  /** 10 進。 */
  readonly value: string;
  readonly transferLogIndex: number;
}

/** 持ち主の注文の束縛（`authKey` の持ち主の索引で引いたもの）。 */
export interface RefundUseOwner {
  readonly paymentId: string;
  readonly bound: { readonly from: string; readonly to: string; readonly value: string };
}

/**
 * 返す対象を、Router が読んだ取引の使用から 1 つに決める（設計 §2.6）。持ち主の注文のある使用は、その束縛の受取先・送り主・額と同じ時だけ対象の候補
 * （違えば食い違い）。持ち主の無い使用は、受取先が Router の受取先（設定・受取先の履歴・注文の受取先）の時だけ候補。候補がちょうど 1 つの時だけ決まる
 * （0 は「この Router への支払いが無い」、2 つ以上は「1 つの取引に複数の支払い」: どれも返さない）。
 */
export function refundTargetOf(
  network: string,
  asset: string,
  uses: readonly RefundChainUse[],
  ownerOf: (authKey: string) => RefundUseOwner | undefined,
  known: readonly RefundRecipient[],
): { readonly ok: true; readonly use: RefundChainUse; readonly owner?: RefundUseOwner } | { readonly ok: false; readonly code: "inbound_unconfirmed" | "inbound_conflict" } {
  const candidates: { readonly use: RefundChainUse; readonly owner?: RefundUseOwner }[] = [];
  for (const use of uses) {
    const owner = ownerOf(use.authKey);
    if (owner !== undefined) {
      if (owner.bound.to !== use.to || owner.bound.from !== use.from || owner.bound.value !== use.value) return { ok: false, code: "inbound_conflict" };
      candidates.push({ use, owner });
    } else if (known.some((recipient) => sameRecipient(recipient, { network, asset, payTo: use.to }))) {
      candidates.push({ use });
    }
  }
  if (candidates.length === 0) return { ok: false, code: "inbound_unconfirmed" };
  if (candidates.length > 1) return { ok: false, code: "inbound_conflict" };
  return { ok: true, ...candidates[0]! };
}

export type RefundRefusal =
  | "malformed"
  | "evidence_malformed"
  | "evidence_too_large"
  | "policy_off"
  | "out_of_scope"
  | "inbound_unconfirmed"
  | "already_planned_or_sent"
  | "amount_mismatch"
  | "payer_mismatch"
  | "legacy_unconfirmed"
  | "sibling_not_terminal"
  | "recipient_busy"
  | "purchases_active"
  | "delivered"
  | "authorization_unconfirmed"
  | "outbound_unconfirmed"
  | "mpp_handover_reserved"
  | "sibling_unreadable"
  | "claim_not_recorded"
  | "claim_unknown_recipient"
  | "claim_ambiguous_settlement"
  // 印のある journal だけ（P-T5d）:
  /** Router が chain を読んだ結果が無い・使い済み・この要求のものでない。 */
  | "chain_unverified"
  /** 署名の許しの時に読んだ chain・兄弟が、予定と違う。 */
  | "chain_stale"
  /** 受信の取引を確定の anchor で読めない（「まだ」。無いとは言わない）。 */
  | "inbound_unreadable"
  /** 受信の取引の log が食い違う（形の崩れ・取り消し・同じ authorization の 2 つの使用・対象が 2 つ以上・束縛と違う送金）。 */
  | "inbound_conflict"
  /** 要求の購入が、chain で決まった対象の持ち主と違う。 */
  | "identity_mismatch"
  /** 兄弟の見届けか確かめ直しが解けていない（決着が `finalized`・`paid_finalized` でない、外れている、回復の柵のもと）。 */
  | "sibling_unresolved"
  /** 兄弟が発行した。 */
  | "issued"
  /** 上流用の署名が使われた（確定の anchor で）。 */
  | "outbound_used"
  /** 上流用の署名が使われないと確かめられない（期限の前・読めない・見つからない・食い違う）。 */
  | "outbound_unresolved"
  /** 配備が止まっている（前提の崩れ）。 */
  | "halted"
  /** 再起動の後の確かめ直し（回復の柵）が済んでいない。 */
  | "recovery_pending"
  /** 共有の同一性（取引の hash・別名・`authKey`）でつながる注文の組が上限（`MARKED_REFUND_COMPONENT_MAX_ORDERS`）を超える。 */
  | "sibling_set_too_large";

/** 返金の判定で、同一性でつながる注文の組として辿る数の上限（超えたら返さない）。 */
export const MARKED_REFUND_COMPONENT_MAX_ORDERS = 64;

export type RefundDecision = { readonly ok: true; readonly plan: RefundPlan } | { readonly ok: false; readonly code: RefundRefusal };

/** `evidence` の全体の上限（canonical JSON の UTF-8 の長さ）。 */
export const REFUND_EVIDENCE_MAX_BYTES = 8_192;
/** 受信が返金の範囲に入るレール（zUSDC の `subetha`・`subetha-exact` は範囲外）。 */
const IN_SCOPE_RAILS: ReadonlySet<string> = new Set(["x402", "mpp"]);

const DECIMAL = /^(0|[1-9][0-9]{0,77})$/;
const TOKEN = /^[a-z0-9_\-]{1,64}$/;
const NONCE = /^0x[0-9a-f]{64}$/;
const HASH_TEXT = /^[A-Za-z0-9]{1,96}$/;
const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** 運用者が書く根拠の文（制御文字なし、1〜1024 字）。 */
const BASIS_MAX = 1_024;

const refuse = (code: RefundRefusal): RefundDecision => ({ ok: false, code });

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function basisOf(value: unknown): string | undefined {
  // eslint-disable-next-line no-control-regex
  return typeof value === "string" && value.trim().length >= 1 && value.length <= BASIS_MAX && !/[\u0000-\u001f\u007f]/.test(value) ? value : undefined;
}

function blockOf(value: unknown): RefundBlockRef | undefined {
  const record = recordOf(value);
  if (record === undefined) return undefined;
  const { number, hash, time } = record;
  if (typeof number !== "string" || !DECIMAL.test(number) || typeof hash !== "string" || !HASH_TEXT.test(hash)) return undefined;
  if (time !== undefined && (typeof time !== "string" || !DECIMAL.test(time))) return undefined;
  return { number, hash, ...(time === undefined ? {} : { time }) };
}

/** 同じアドレスか（EVM は大文字小文字を無視、Solana はそのまま）。形の違う値は等しくない。 */
export function sameAddress(network: string, a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string" || a === "" || b === "") return false;
  return networkFamilyOf(network) === "evm" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** 返金先の形が、その network の種類のアドレスか。 */
function addressOn(network: string, value: unknown): value is string {
  if (!isPayerShape(value)) return false;
  return networkFamilyOf(network) === "evm" ? value.startsWith("0x") : !value.startsWith("0x");
}

/** 返金の範囲の外の資産（zUSDC = zERC20 の表にあるもの）。 */
function isZerc20Asset(network: string, asset: string): boolean {
  return SUBETHA_ZERC20_ASSETS.some((entry) => entry.network === network && entry.token.toLowerCase() === asset.toLowerCase());
}

/** 申告だけの返金（§6.2b）の「知っている受取先」に数えてよい購入: 範囲内の種類で、受信のレールも範囲内。 */
export function isRefundScopeSibling(sibling: Pick<RefundSibling, "kind" | "sourceRail">): boolean {
  return (sibling.kind === "static" || sibling.kind === "dynamic" || sibling.kind === "handover") && sibling.sourceRail !== undefined && IN_SCOPE_RAILS.has(sibling.sourceRail);
}

export function sameRecipient(a: RefundRecipient, b: RefundRecipient): boolean {
  return a.network === b.network && sameAddress(a.network, a.asset, b.asset) && sameAddress(a.network, a.payTo, b.payTo);
}

/** `evidence` を読み、知っている欄だけの形に直す。形の違う欄が 1 つでもあれば `undefined`（黙って捨てない）。 */
export function refundEvidenceOf(raw: unknown): RefundEvidence | undefined {
  const record = recordOf(raw);
  const inboundRaw = recordOf(record?.["inbound"]);
  if (record === undefined || inboundRaw === undefined) return undefined;
  const known = new Set(["inbound", "payer", "legacy", "unused", "outbound"]);
  if (Object.keys(record).some((key) => !known.has(key))) return undefined;

  const block = blockOf(inboundRaw["block"]);
  const { amount, payTo, tx, asset, from } = inboundRaw;
  if (block === undefined || typeof amount !== "string" || !DECIMAL.test(amount) || typeof payTo !== "string" || payTo === "" || payTo.length > 64) return undefined;
  for (const optional of [tx, asset, from]) if (optional !== undefined && (typeof optional !== "string" || optional === "" || optional.length > 96)) return undefined;
  const inbound = { block, amount, payTo, ...(tx === undefined ? {} : { tx: tx as string }), ...(asset === undefined ? {} : { asset: asset as string }), ...(from === undefined ? {} : { from: from as string }) };

  let payer: RefundEvidence["payer"];
  if (record["payer"] !== undefined) {
    const p = recordOf(record["payer"]);
    const basis = basisOf(p?.["basis"]);
    if (p === undefined || basis === undefined || !isPayerShape(p["from"])) return undefined;
    payer = { from: p["from"], basis };
  }
  let legacy: RefundEvidence["legacy"];
  if (record["legacy"] !== undefined) {
    const basis = basisOf(recordOf(record["legacy"])?.["basis"]);
    if (basis === undefined) return undefined;
    legacy = { basis };
  }
  let unused: RefundEvidence["unused"];
  if (record["unused"] !== undefined) {
    if (!Array.isArray(record["unused"])) return undefined;
    const entries: NonNullable<RefundEvidence["unused"]>[number][] = [];
    for (const item of record["unused"] as unknown[]) {
      const u = recordOf(item);
      const nonce = typeof u?.["nonce"] === "string" ? u["nonce"].toLowerCase() : undefined;
      const result = u?.["result"];
      const at = blockOf(u?.["block"]);
      if (nonce === undefined || !NONCE.test(nonce) || at === undefined || (result !== "unused_after_expiry" && result !== "cancelled_without_transfer")) return undefined;
      const scope = { network: u?.["network"], asset: u?.["asset"], from: u?.["from"] };
      if (typeof scope.network !== "string" || scope.network === "" || scope.network.length > 64) return undefined;
      if (typeof scope.asset !== "string" || !EVM_ADDRESS.test(scope.asset) || typeof scope.from !== "string" || !EVM_ADDRESS.test(scope.from)) return undefined;
      entries.push({ network: scope.network, asset: scope.asset, from: scope.from, nonce, result, block: at });
    }
    unused = entries;
  }
  let outbound: RefundEvidence["outbound"];
  if (record["outbound"] !== undefined) {
    if (!Array.isArray(record["outbound"])) return undefined;
    const entries: NonNullable<RefundEvidence["outbound"]>[number][] = [];
    for (const item of record["outbound"] as unknown[]) {
      const o = recordOf(item);
      const basis = basisOf(o?.["basis"]);
      const paymentId = o?.["paymentId"];
      if (basis === undefined || typeof paymentId !== "string" || paymentId === "" || paymentId.length > 128) return undefined;
      entries.push({ paymentId, basis });
    }
    outbound = entries;
  }
  return { inbound, ...(payer === undefined ? {} : { payer }), ...(legacy === undefined ? {} : { legacy }), ...(unused === undefined ? {} : { unused }), ...(outbound === undefined ? {} : { outbound }) };
}

/**
 * その nonce に、署名が残っていないことの確認があるか。期限の後の未使用は、確認のブロックの時刻が `validBefore` 以降であることも要る。
 * 印のある journal（`marked`）では、運用者の申告（`evidence.unused`）を見ず、Router が確定の anchor で確かめたもの（`outboundClear`）だけ（設計 §2.6）。
 */
function authorizationConfirmed(evidence: RefundEvidence, fact: AuthorizationFact, sibling: RefundSibling, marked: MarkedRefundFacts | undefined): boolean {
  if (marked !== undefined) {
    // 印のある journal: 確かめは記録した文（その注文の `handover_authorization` の行。注文に 1 つ）の digest に結び付く。その行の署名者と nonce で
    // ない記録（digest を持たない）は、確かめられない。
    const signed = marked.siblings.get(sibling.paymentId)?.signed;
    if (typeof signed !== "object" || signed.from.toLowerCase() !== fact.from.toLowerCase() || signed.nonce.toLowerCase() !== fact.nonce.toLowerCase()) return false;
    return marked.outboundCleared(outboundClearKeyOf(sibling.paymentId, fact.from, fact.nonce, signed.signingDigest));
  }
  const { nonce, validBefore } = fact;
  return (evidence.unused ?? []).some((entry) => {
    // 同じ nonce でも、チェーン・token・署名者が違えば別の署名。4 つとも合う確認だけを数える。
    if (entry.nonce !== nonce || entry.network !== fact.network || entry.asset.toLowerCase() !== fact.asset.toLowerCase() || entry.from.toLowerCase() !== fact.from.toLowerCase()) return false;
    if (entry.result === "cancelled_without_transfer") return true;
    // EIP-3009 は `now < validBefore` の間だけ実行できる。ブロックの時刻が `validBefore` 以上なら、以後は実行できない。
    return entry.block.time !== undefined && BigInt(entry.block.time) >= BigInt(validBefore);
  });
}

/** 兄弟 1 件について、上流用の署名が残っていないと言えるか（§6.2 の 9）。 */
function siblingOutboundClear(sibling: RefundSibling, evidence: RefundEvidence, marked: MarkedRefundFacts | undefined): RefundRefusal | undefined {
  // 上流が MPP の署名を返す形で、発行の予約まで進んだ: 根拠の欄（`unused`・`outbound`・`legacy`）を見る前に断る。
  // 根拠で外せる道を作らない（要件 FR-M15。運用者の判断だけで R にする道も無い）。
  if (sibling.mppHandoverReserved === true) return "mpp_handover_reserved";
  // 印のある journal: 運用者の「送っていない」という根拠（`evidence.outbound`）は数えない。
  const confirmedOutbound = marked === undefined && (evidence.outbound ?? []).some((entry) => entry.paymentId === sibling.paymentId);
  const authorizations = sibling.facts.authorizations;
  // 署名の行が 1 つでもあれば、種類に依らず、その全ての nonce に確認が要る。
  if (authorizations.some((fact) => !authorizationConfirmed(evidence, fact, sibling, marked))) return "authorization_unconfirmed";
  switch (sibling.kind) {
    case "static":
    case "dynamic":
      if (!sibling.facts.reachedDestination) return undefined;
      if (sibling.destinationRecorded) return undefined;
      // Solana・MPP の送信: 署名の行が無いことは証拠にならない。
      return confirmedOutbound ? undefined : "outbound_unconfirmed";
    case "handover":
      if (!sibling.facts.handoverReserved) return undefined;
      // 発行まで進んだのに署名の行が無いことは、今の版では起きない。起きていれば行を信じない。
      if (sibling.status === "credential_issued" && authorizations.length === 0) return "authorization_unconfirmed";
      return undefined;
    case "private":
      if (!sibling.facts.privateReserved) return undefined;
      return confirmedOutbound ? undefined : "outbound_unconfirmed";
    default:
      return "sibling_unreadable";
  }
}

/** 印のある journal の兄弟の 1 件が、返してよい状態か（無い状態は解けていない）。 */
function markedSiblingRefusal(paymentId: string, state: MarkedSiblingState | undefined, marked: MarkedRefundFacts): RefundRefusal | undefined {
  if (state === undefined) return "sibling_unresolved";
  // 発行した注文は、署名を送信の側で放せても（期限の後も未使用・送金の無い取り消し）返さない（今は §2.6 より厳しい側）。発行したが使われていない
  // credential を返すかはオーナーの判断待ち。判断が出るまで、この拒否を変えない。
  if (state.issued) return "issued";
  if (state.displaced) return "sibling_unresolved";
  if (state.recoveryOpen) return "sibling_unresolved";
  if (state.reconciled !== "finalized" && state.reconciled !== "paid_finalized") return "sibling_unresolved";
  // 署名の前の記録の行がある: 発行の記録が無くても（鍵の呼び出しの前後で落ちた）、その文の署名を Router が放した時だけ。
  if (state.signed === "unreadable") return "authorization_unconfirmed";
  if (state.signed !== undefined && !marked.outboundCleared(outboundClearKeyOf(paymentId, state.signed.from, state.signed.nonce, state.signed.signingDigest))) return "authorization_unconfirmed";
  return undefined;
}

export function decideRefund(request: RefundPlanRequest, context: RefundContext): RefundDecision {
  // --- 入力の形 ---
  const { network, asset, amount, reason, to } = request;
  if (typeof network !== "string" || typeof request.inboundKey !== "string" || typeof asset !== "string" || asset === "" || asset.length > 64) return refuse("malformed");
  if (typeof amount !== "string" || !DECIMAL.test(amount) || amount === "0" || typeof reason !== "string" || !TOKEN.test(reason)) return refuse("malformed");
  if (!request.inboundKey.startsWith(`${network}|`)) return refuse("malformed");
  const inboundKey = inboundKeyOf(network, request.inboundKey.slice(network.length + 1));
  // 鍵は正規化した形だけを受ける（§6.2 の 2: `inboundKey` が作れる）。
  if (inboundKey === undefined || inboundKey !== request.inboundKey) return refuse("malformed");
  if (!addressOn(network, to)) return refuse("malformed");
  if (request.paymentId !== undefined && typeof request.paymentId !== "string") return refuse("malformed");
  if (request.manualClaim !== undefined && typeof request.manualClaim !== "boolean") return refuse("malformed");
  const evidence = refundEvidenceOf(request.evidence);
  if (evidence === undefined) return refuse("evidence_malformed");
  if (Buffer.byteLength(stableJson(evidence), "utf8") > REFUND_EVIDENCE_MAX_BYTES) return refuse("evidence_too_large");

  // --- 1. 範囲（方針） ---
  if (context.policy !== "manual") return refuse("policy_off");
  // --- 3. 1 回だけ ---
  if (context.held) return refuse("already_planned_or_sent");

  const siblings = context.siblings;
  let paymentId: string;
  let recipient: RefundRecipient;

  if (siblings.length === 0) {
    // --- §6.2b: 購入が journal に無い支払い ---
    if (request.paymentId !== undefined) return refuse("malformed");
    const seen = evidence.inbound;
    if (seen.tx === undefined || seen.asset === undefined || seen.from === undefined) return refuse("inbound_unconfirmed");
    if (inboundKeyOf(network, seen.tx) !== inboundKey) return refuse("inbound_unconfirmed");
    if (!sameAddress(network, seen.asset, asset)) return refuse("inbound_unconfirmed");
    if (!context.claimRecorded && request.manualClaim !== true) return refuse("claim_not_recorded");
    recipient = { network, asset, payTo: seen.payTo };
    // 範囲は購入のある場合と同じ: zUSDC の受信は対象外（受取先を知っていても）。
    if (isZerc20Asset(network, asset)) return refuse("out_of_scope");
    if (!context.knownRecipients.some((known) => sameRecipient(known, recipient))) return refuse("claim_unknown_recipient");
    // 同じ受取先に、鍵を作れなかった settle 済みの購入がある: この取引がその購入の支払い（配達済みかもしれない）でないと言えない。
    if (context.unindexedSettlements.some((unindexed) => sameRecipient(unindexed, recipient))) return refuse("claim_ambiguous_settlement");
    // 4. 全額 = 確かめた額。5. 宛先 = 確かめた送り主。
    if (seen.amount !== amount) return refuse("amount_mismatch");
    if (!sameAddress(network, seen.from, to)) return refuse("payer_mismatch");
    paymentId = claimPaymentIdOf(inboundKey);
  } else {
    const target = siblings.find((sibling) => sibling.paymentId === request.paymentId);
    if (target === undefined) return refuse("malformed");
    // --- 1. 範囲: 対象は静的・動的・署名を返す形。兄弟の全員の受信が範囲内のレール ---
    if (target.kind !== "static" && target.kind !== "dynamic" && target.kind !== "handover") return refuse(target.kind === "unreadable" ? "sibling_unreadable" : "out_of_scope");
    if (siblings.some((sibling) => sibling.sourceRail === undefined || !IN_SCOPE_RAILS.has(sibling.sourceRail))) return refuse("out_of_scope");
    if (target.source.network !== network || !sameAddress(network, target.source.asset, asset)) return refuse("malformed");
    // --- 2. 受信の確認: 確かめた額と受取先が購入の値と同じ ---
    if (evidence.inbound.amount !== target.source.amount || !sameAddress(network, evidence.inbound.payTo, target.source.payTo)) return refuse("inbound_unconfirmed");
    if (evidence.inbound.tx !== undefined && inboundKeyOf(network, evidence.inbound.tx) !== inboundKey) return refuse("inbound_unconfirmed");
    // 根拠に資産・送り主が書いてあれば、申請と食い違うものは通さない（書いていなければ今までどおり）。
    if (evidence.inbound.asset !== undefined && !sameAddress(network, evidence.inbound.asset, asset)) return refuse("inbound_unconfirmed");
    if (evidence.inbound.from !== undefined && !sameAddress(network, evidence.inbound.from, to)) return refuse("payer_mismatch");
    // --- 4. 全額 ---
    if (amount !== target.source.amount) return refuse("amount_mismatch");
    // --- 5. 宛先: 記録した返金先が 1 つに決まり、それと同じ。決まらなければ運用者の根拠（印のある journal では根拠で代えない: P-T5c・P-T5d） ---
    if (!refundSigningDestinationSupported(context.marked !== undefined, network, to, siblings.map((sibling) => sibling.source.payer), evidence.payer)) return refuse("payer_mismatch");
    // --- 6. 版（印のある journal では、版 3 でない兄弟は根拠 `legacy` でも通さない: 旧い例外の道に入らない。設計 §2.6） ---
    if (siblings.some((sibling) => !sibling.facts.rv) && (context.marked !== undefined || evidence.legacy === undefined)) return refuse("legacy_unconfirmed");
    recipient = { network, asset, payTo: target.source.payTo };
    paymentId = target.paymentId;
  }

  // --- 7. 兄弟が全て終端、同じ受取先に進行中・実行中の購入が無い ---
  if (siblings.some((sibling) => !isTerminal(sibling.status))) return refuse("sibling_not_terminal");
  if (context.inProgress.some((busy) => sameRecipient(busy, recipient))) return refuse("recipient_busy");
  if (context.activePurchases !== 0) return refuse("purchases_active");
  // --- 8. 提供が無い ---
  if (siblings.some((sibling) => sibling.status === "delivered" || sibling.status === "delivered_private" || sibling.destinationOutcome === "paid")) return refuse("delivered");
  // --- 8b. 印のある journal: 兄弟の見届けと確かめ直しが解けている（設計 §2.6） ---
  if (context.marked !== undefined) {
    for (const sibling of siblings) {
      const blocked = markedSiblingRefusal(sibling.paymentId, context.marked.siblings.get(sibling.paymentId), context.marked);
      if (blocked !== undefined) return refuse(blocked);
    }
  }
  // --- 9. 上流用の署名が残っていない（兄弟のそれぞれ） ---
  for (const sibling of siblings) {
    const blocked = siblingOutboundClear(sibling, evidence, context.marked);
    if (blocked !== undefined) return refuse(blocked);
  }

  return { ok: true, plan: { paymentId, inboundKey, to, amount, asset, network, reason, evidence } };
}

// ---------------------------------------------------------------------------------------------------------------------
// 一覧の区分（`docs/refund-design.md` §8）。運用者の口の `candidates` と、CLI の `list` が同じ関数を使う。
// 既定は U。R は、行から「送信・発行に進んでいない」と言える時だけ。R でも、予定には受信の確認が要る（`decideRefund`）。
// ---------------------------------------------------------------------------------------------------------------------

export type RefundClass = "R" | "U" | "N" | "in_progress" | "out_of_scope";

export type RefundClassNote =
  | "zusdc_or_private"
  | "source_rail_unknown"
  | "not_terminal"
  | "recipient_busy"
  | "delivered"
  | "private_issuance_reserved"
  | "no_inbound_key"
  | "inbound_settle_unknown"
  | "legacy_row"
  | "authorization_recorded"
  | "outbound_unrecorded_rail"
  | "mpp_handover_reserved"
  | "unreadable"
  | "claim_only"
  | "inbound_confirmation_required"
  | "no_payer_recorded"
  | "payer_disagrees";

export interface RefundClassification {
  readonly class: RefundClass;
  /** 区分の理由と、運用者が次に確かめること（固定の語）。 */
  readonly notes: readonly RefundClassNote[];
}

/**
 * 同じ受信の支払いの兄弟をまとめて区分する（表の上から順）。
 * `hasInboundKey` が `false` なら、受信の支払いを 1 つに決められない（`txRef` が無い・形が違う）。兄弟が 0 件なら申告だけの支払い。
 */
export function classifyRefundCandidate(siblings: readonly RefundSibling[], inProgress: readonly RefundRecipient[], hasInboundKey: boolean): RefundClassification {
  if (siblings.length === 0) return { class: "U", notes: ["claim_only", "inbound_confirmation_required"] };
  // 上流が MPP の署名を返す形で、発行の予約まで進んだ兄弟が 1 件でもあれば、**他のどの区分より先に** U（要件 FR-M15 の「常に U」。
  // zUSDC・進行中・受取先が使用中・提供済みの兄弟と組でも同じ）。`decideRefund` は、この組をどの根拠でも通さない。
  if (siblings.some((sibling) => sibling.mppHandoverReserved === true)) return { class: "U", notes: ["mpp_handover_reserved"] };
  if (siblings.some((sibling) => sibling.kind === "private" || (sibling.sourceRail !== undefined && !IN_SCOPE_RAILS.has(sibling.sourceRail)))) return { class: "out_of_scope", notes: ["zusdc_or_private"] };
  if (siblings.some((sibling) => !isTerminal(sibling.status))) return { class: "in_progress", notes: ["not_terminal"] };
  const busy = siblings.some((sibling) => inProgress.some((other) => sameRecipient(other, { network: sibling.source.network, asset: sibling.source.asset, payTo: sibling.source.payTo })));
  if (busy) return { class: "in_progress", notes: ["recipient_busy"] };
  if (siblings.some((sibling) => sibling.status === "delivered" || sibling.status === "delivered_private" || sibling.destinationOutcome === "paid")) return { class: "N", notes: ["delivered"] };
  const unsure: RefundClassNote[] = [];
  if (siblings.some((sibling) => sibling.facts.privateReserved)) unsure.push("private_issuance_reserved");
  if (!hasInboundKey) unsure.push("no_inbound_key");
  if (siblings.some((sibling) => !sibling.facts.rv)) unsure.push("legacy_row");
  if (siblings.some((sibling) => sibling.facts.authorizations.length > 0)) unsure.push("authorization_recorded");
  if (siblings.some((sibling) => (sibling.kind === "static" || sibling.kind === "dynamic") && sibling.facts.reachedDestination && !sibling.destinationRecorded)) unsure.push("outbound_unrecorded_rail");
  // 既定は U: R にできるのは、知っている 3 つの種類だけ（読めない intent、あとから増えた種類は R にしない）。
  if (siblings.some((sibling) => sibling.kind !== "static" && sibling.kind !== "dynamic" && sibling.kind !== "handover")) unsure.push("unreadable");
  // 受信のレールが設定から引けない購入は、範囲を言えない（R にしない）。
  if (siblings.some((sibling) => sibling.sourceRail === undefined)) unsure.push("source_rail_unknown");
  // 発行まで進んだのに署名の行が無い（今の版では起きない）: 行を信じない。
  if (siblings.some((sibling) => sibling.kind === "handover" && sibling.status === "credential_issued" && sibling.facts.authorizations.length === 0)) unsure.push("unreadable");
  if (unsure.length > 0) return { class: "U", notes: [...new Set(unsure)] };
  const payers = siblings.map((sibling) => sibling.source.payer).filter((payer): payer is string => payer !== undefined);
  const network = siblings[0]!.source.network;
  const payerNote: RefundClassNote[] = payers.length === 0 ? ["no_payer_recorded"] : payers.every((payer) => sameAddress(network, payer, payers[0])) ? [] : ["payer_disagrees"];
  return { class: "R", notes: ["inbound_confirmation_required", ...payerNote] };
}

// ---------------------------------------------------------------------------------------------------------------------
// 返金の行（`docs/refund-design.md` §6.1）。書く前と再生の時の両方で、同じ関数で形を確かめる。
// ---------------------------------------------------------------------------------------------------------------------

export const REFUND_PLANNED_EVENT = "refund_planned";
export const REFUND_SIGNED_EVENT = "refund_signed";
export const REFUND_SENT_EVENT = "refund_sent";
export const REFUND_CANCELLED_EVENT = "refund_cancelled";
export const REFUND_EVENTS: ReadonlySet<string> = new Set([REFUND_PLANNED_EVENT, REFUND_SIGNED_EVENT, REFUND_SENT_EVENT, REFUND_CANCELLED_EVENT]);

export type RefundState = "planned" | "signed" | "sent" | "cancelled";

/** 署名した返金をやめる時の根拠（要件 FR-R7）: すでに成立しておらず、今後も成立しえないことの**両方**。 */
export interface RefundCancelEvidence {
  readonly notSettled: string;
  readonly cannotSettleLater: string;
  readonly block: RefundBlockRef;
}

/**
 * 購入のある返金の宛先の条件（§6.2 の 5）: 記録した返金先が 1 つに決まれば、宛先はそれと同じ。決まらなければ（記録が無い・食い違う）運用者の根拠
 * （`evidence.payer`）が宛先と同じ。予定を書く時（`decideRefund`）と、署名の印を書く直前（store の `markRefundSigned`）の両方で使う:
 * 予定を書いた後に、記録した返金先の読み方が変わることがある（`rv: 1` の Solana の返金先は読まなくなった。`settledPayerOf`）。
 */
export function refundDestinationSupported(network: string, to: string, recordedPayers: readonly (string | undefined)[], evidencePayer: RefundEvidence["payer"]): boolean {
  const recorded = recordedPayers.filter((payer): payer is string => payer !== undefined);
  const agreed = recorded.length > 0 && recorded.every((payer) => sameAddress(network, payer, recorded[0]));
  if (agreed) return sameAddress(network, recorded[0], to);
  return evidencePayer !== undefined && sameAddress(network, evidencePayer.from, to);
}

/**
 * 署名の印の直前の宛先の確かめ（§6.2 の 5）。印のある journal（`marked`）では、宛先は記録した払った者（束縛した authorization の `from`）だけ:
 * 運用者の示した送り主（`evidence.payer`・申告の `inbound.from`）では代えない（P-T5c）。記録が無ければ署名させない。印の無い journal は今までどおり。
 */
export function refundSigningDestinationSupported(marked: boolean, network: string, to: string, recordedPayers: readonly (string | undefined)[], operatorPayer: RefundEvidence["payer"]): boolean {
  return refundDestinationSupported(network, to, recordedPayers, marked ? undefined : operatorPayer);
}

export interface RefundRecord extends Omit<RefundPlan, "evidence"> {
  readonly refundId: string;
  readonly evidence: RefundEvidence;
  /** 印のある journal の予定だけ（P-T5d）: Router が chain で読んだ対象と `authKey` の集合。 */
  readonly observed?: RefundObserved;
  readonly state: RefundState;
  readonly plannedAt: string;
  readonly txRef?: string;
  readonly cancelled?: { readonly why: "unsigned" | "cannot_settle"; readonly evidence?: RefundCancelEvidence };
}

const REFUND_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isRefundId(value: unknown): value is string {
  return typeof value === "string" && REFUND_ID.test(value);
}

/** `refund_planned` の行の欄を読む。形の違う欄が 1 つでもあれば `undefined`。 */
export function refundPlannedRowOf(patch: unknown): (Omit<RefundPlan, "paymentId"> & { readonly refundId: string; readonly observed?: RefundObserved }) | undefined {
  const record = recordOf(patch);
  if (record === undefined) return undefined;
  const { refundId, inboundKey, to, amount, asset, network, reason } = record;
  if (!isRefundId(refundId) || typeof network !== "string" || typeof inboundKey !== "string" || !inboundKey.startsWith(`${network}|`)) return undefined;
  if (inboundKeyOf(network, inboundKey.slice(network.length + 1)) !== inboundKey) return undefined;
  if (!addressOn(network, to) || typeof amount !== "string" || !DECIMAL.test(amount) || amount === "0") return undefined;
  if (typeof asset !== "string" || asset === "" || asset.length > 64 || typeof reason !== "string" || !TOKEN.test(reason)) return undefined;
  const evidence = refundEvidenceOf(record["evidence"]);
  if (evidence === undefined || Buffer.byteLength(stableJson(evidence), "utf8") > REFUND_EVIDENCE_MAX_BYTES) return undefined;
  // 印のある journal の対象の欄（あれば形を確かめる。要るかどうかは store が journal の種類で決める）。
  const observed = record["observed"] === undefined ? undefined : refundObservedOf(record["observed"]);
  if (record["observed"] !== undefined && observed === undefined) return undefined;
  return { refundId, inboundKey, to, amount, asset, network, reason, evidence, ...(observed === undefined ? {} : { observed }) };
}

export function refundCancelEvidenceOf(raw: unknown): RefundCancelEvidence | undefined {
  const record = recordOf(raw);
  const notSettled = basisOf(record?.["notSettled"]);
  const cannotSettleLater = basisOf(record?.["cannotSettleLater"]);
  const block = blockOf(record?.["block"]);
  if (record === undefined || notSettled === undefined || cannotSettleLater === undefined || block === undefined) return undefined;
  if (Object.keys(record).some((key) => key !== "notSettled" && key !== "cannotSettleLater" && key !== "block")) return undefined;
  return { notSettled, cannotSettleLater, block };
}

/**
 * 返金の行を 1 つ、今の記録に当てる（書く前の検査と、再生の両方）。状態の合わない行・形の違う行は `undefined`（書かない／起動を止める）。
 * - `refund_signed`: `planned` の時だけ。`refund_sent`: `signed` の時だけ（取引の参照は、その network の取引の形）。
 * - `refund_cancelled`: `planned` なら `why: unsigned`。`signed` なら `why: cannot_settle` と根拠。`sent`・`cancelled` はやめられない。
 */
export function applyRefundRow(current: RefundRecord | undefined, event: string, patch: unknown, paymentId: string, at: string): RefundRecord | undefined {
  if (event === REFUND_PLANNED_EVENT) {
    const row = refundPlannedRowOf(patch);
    if (row === undefined || current !== undefined || paymentId === "") return undefined;
    return Object.freeze({ ...row, paymentId, state: "planned", plannedAt: at });
  }
  const record = recordOf(patch);
  // 続きの行は、予定と同じ `refundId` と同じ `paymentId` の行だけ（別の購入の名前で書かれた行は受けない）。
  if (current === undefined || record === undefined || record["refundId"] !== current.refundId || paymentId !== current.paymentId) return undefined;
  if (event === REFUND_SIGNED_EVENT) return current.state === "planned" ? Object.freeze({ ...current, state: "signed" }) : undefined;
  if (event === REFUND_SENT_EVENT) {
    const txRef = record["txRef"];
    const key = inboundKeyOf(current.network, txRef);
    if (current.state !== "signed" || key === undefined) return undefined;
    return Object.freeze({ ...current, state: "sent", txRef: key.slice(current.network.length + 1) });
  }
  if (event === REFUND_CANCELLED_EVENT) {
    const why = record["why"];
    if (current.state === "planned" && why === "unsigned" && record["evidence"] === undefined) return Object.freeze<RefundRecord>({ ...current, state: "cancelled", cancelled: { why: "unsigned" } });
    if (current.state === "signed" && why === "cannot_settle") {
      const evidence = refundCancelEvidenceOf(record["evidence"]);
      return evidence === undefined ? undefined : Object.freeze<RefundRecord>({ ...current, state: "cancelled", cancelled: { why: "cannot_settle", evidence } });
    }
    return undefined;
  }
  return undefined;
}
