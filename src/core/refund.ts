import { inboundKeyOf } from "./inbound-key.js";

/**
 * 返金の判定に使う、購入ごとの事実（`docs/refund-design.md` §4.3・§6.2・§8）。journal の行から store が組み立てる（`Intent` には載せない: 公開の射影に出さない）。
 * 「行が無い」ことを証拠に使えるのは `rv` のある購入だけ（古い購入は何も言えない）。
 */
export interface AuthorizationFact {
  readonly network: string;
  readonly asset: string;
  readonly from: string;
  /** EIP-3009 の nonce（`0x`＋64 hex、小文字）。 */
  readonly nonce: string;
  /** unix 秒（10 進の文字列）。 */
  readonly validBefore: string;
  /** どの行から来たか。 */
  readonly source: "destination_authorization" | "handover_authorization" | "dest_failed";
}

export interface PurchaseFacts {
  /** `source_settled` の行に版の印 `rv: 1` がある（返金の記録を書く版の Router が settle した）。 */
  readonly rv: boolean;
  /** 記録した `source.network` と `source.txRef` から導いた鍵。形が違えば無い。 */
  readonly inboundKey?: string;
  /** `destination_pending` の行がある（送信に進んだ）。 */
  readonly reachedDestination: boolean;
  /** 署名の記録（nonce ごとに 1 つ）。 */
  readonly authorizations: readonly AuthorizationFact[];
  /** `handover_issuance_reserved` の行がある。 */
  readonly handoverReserved: boolean;
  /** `private_issuance_reserved` の行がある。 */
  readonly privateReserved: boolean;
}

export const EMPTY_FACTS: PurchaseFacts = Object.freeze({ rv: false, reachedDestination: false, authorizations: Object.freeze([]), handoverReserved: false, privateReserved: false });

const NONCE_PATTERN = /^0x[0-9a-f]{64}$/;
const DECIMAL_PATTERN = /^[1-9][0-9]{0,19}$/;

/** 行の欄から署名の記録を読む。形が違えば `undefined`（呼び出し側が、無視するか起動を止めるかを決める）。 */
export function authorizationFactOf(raw: unknown, source: AuthorizationFact["source"]): AuthorizationFact | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  const { network, asset, from, validBefore } = record;
  const nonce = typeof record["nonce"] === "string" ? record["nonce"].toLowerCase() : undefined;
  if (typeof network !== "string" || network === "" || network.length > 64) return undefined;
  if (typeof asset !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(asset)) return undefined;
  if (typeof from !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(from)) return undefined;
  if (nonce === undefined || !NONCE_PATTERN.test(nonce)) return undefined;
  if (typeof validBefore !== "string" || !DECIMAL_PATTERN.test(validBefore)) return undefined;
  return Object.freeze({ network, asset, from, nonce, validBefore, source });
}

/** MPP の申告の行（`docs/refund-design.md` §5）。 */
export const INBOUND_CLAIM_EVENT = "inbound_claim";
/** 量の上限: 直近 1 分で 10 行、直近 24 時間で 1,000 行（journal の行の時刻から数える）。 */
export const INBOUND_CLAIM_PER_MINUTE = 10;
export const INBOUND_CLAIM_PER_DAY = 1_000;
export const INBOUND_CLAIM_MINUTE_MS = 60_000;
export const INBOUND_CLAIM_DAY_MS = 86_400_000;

export interface InboundClaimInput {
  readonly network: unknown;
  readonly asset: unknown;
  readonly payTo: unknown;
  readonly tx: unknown;
  readonly quoteId?: unknown;
  readonly reason: unknown;
  readonly rail: unknown;
  /** 購入が journal にある時の `paymentId`（無ければ `claim:<inboundKey>` で書く）。 */
  readonly paymentId?: string;
}

export interface InboundClaim {
  readonly key: string;
  readonly network: string;
  readonly asset: string;
  readonly payTo: string;
  /** 正規化した取引の参照（鍵の後半と同じ）。 */
  readonly tx: string;
  readonly quoteId?: string;
  readonly reason: string;
  readonly rail: string;
}

export interface RecordedInboundClaim extends InboundClaim {
  readonly paymentId: string;
  readonly at: string;
}

/** 印字できる ASCII で、空白・引用符・制御文字を含まない（運用者の一覧にそのまま出る値）。 */
const CLAIM_TEXT = /^[A-Za-z0-9._:\-]+$/;
const CLAIM_TOKEN = /^[a-z0-9_\-]+$/;

function claimText(value: unknown, max: number, pattern: RegExp = CLAIM_TEXT): string | undefined {
  return typeof value === "string" && value.length >= 1 && value.length <= max && pattern.test(value) ? value : undefined;
}

/**
 * 申告の欄を読む（書く前と、再生の時の両方）。上限: `network` 64 字、`asset`・`payTo` 64 字、`tx` 96 字、`quoteId` 64 字、`reason` 64 字、`rail` 16 字。
 * 超える値・形の違う値・鍵を作れない取引の参照は `undefined`（書かない）。中身（その取引が本当に支払いか）は見ない。
 */
export function inboundClaimOf(raw: unknown): InboundClaim | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const record = raw as Record<string, unknown>;
  // 設計の文面は 32 字だが、Solana の CAIP-2（`solana:`＋32 字）は 39 字ある。32 字では Solana の申告が 1 行も書けないので 64 字にする。
  const network = claimText(record["network"], 64);
  const asset = claimText(record["asset"], 64);
  const payTo = claimText(record["payTo"], 64);
  const reason = claimText(record["reason"], 64, CLAIM_TOKEN);
  const rail = claimText(record["rail"], 16, CLAIM_TOKEN);
  const rawTx = record["tx"];
  if (network === undefined || asset === undefined || payTo === undefined || reason === undefined || rail === undefined) return undefined;
  if (typeof rawTx !== "string" || rawTx.length > 96) return undefined;
  const key = inboundKeyOf(network, rawTx);
  if (key === undefined) return undefined;
  const rawQuote = record["quoteId"];
  const quoteId = rawQuote === undefined ? undefined : claimText(rawQuote, 64);
  if (rawQuote !== undefined && quoteId === undefined) return undefined;
  return Object.freeze({ key, network, asset, payTo, tx: key.slice(network.length + 1), ...(quoteId === undefined ? {} : { quoteId }), reason, rail });
}
