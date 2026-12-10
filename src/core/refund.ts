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
