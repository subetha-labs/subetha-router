import { base58DecodedLength, isCaip2Network, networkFamilyOf } from "../shared/networks.js";

/**
 * 受信の支払いの識別子（`docs/refund-design.md` §2）。返金の照合・上限・保留は、購入ではなくこの鍵ごとに行う。
 *
 * - 形は `<network>|<tx>`。**正規化した形だけ**を鍵にする: EVM の取引の hash は小文字、Solana の署名は base58 のまま（大文字小文字を区別する）。
 * - 形の違う値からは鍵を作らない（`undefined`）。鍵の無い購入は、返金の候補にも保留の対象にもならない（運用者がチェーンで確かめた取引を渡して初めて決まる）。
 * - network は CAIP-2 の形で判定する（`eip155:<id>`／`solana:<genesis>`）。設定の表は見ない: 表から外した network の古い行も同じ鍵に読めるようにするため。
 */
export function inboundKeyOf(network: unknown, txRef: unknown): string | undefined {
  if (typeof network !== "string" || typeof txRef !== "string" || !isCaip2Network(network)) return undefined;
  const family = networkFamilyOf(network);
  if (family === "evm") {
    const tx = txRef.toLowerCase();
    return /^0x[0-9a-f]{64}$/.test(tx) ? `${network}|${tx}` : undefined;
  }
  if (family === "svm") {
    // 署名は 64 バイト。base58 では 86〜88 文字（先頭が 0 のバイトの時だけ短い）。
    if (txRef.length < 64 || txRef.length > 88) return undefined;
    return base58DecodedLength(txRef) === 64 ? `${network}|${txRef}` : undefined;
  }
  return undefined;
}

/**
 * settle の結果（facilitator が返した取引の参照）から作る鍵。`inboundKeyOf` と同じだが、EVM では `0x` の無い 64 桁の hex も同じ取引の hash として読む
 * （接頭辞なしで返す facilitator の購入が、索引と保留から漏れないように）。買い手の申告・運用者の依頼の検査には使わない（そちらは正規の形だけ）。
 */
export function settledInboundKeyOf(network: unknown, txRef: unknown): string | undefined {
  const strict = inboundKeyOf(network, txRef);
  if (strict !== undefined || typeof network !== "string" || typeof txRef !== "string" || !isCaip2Network(network) || networkFamilyOf(network) !== "evm") return strict;
  return /^[0-9a-fA-F]{64}$/.test(txRef) ? inboundKeyOf(network, `0x${txRef}`) : undefined;
}

/** `claim:<inboundKey>`: 購入が journal に無い支払い（MPP の申告、運用者が渡した取引）の行の `paymentId`。 */
export const CLAIM_PAYMENT_PREFIX = "claim:";

export function claimPaymentIdOf(inboundKey: string): string {
  return `${CLAIM_PAYMENT_PREFIX}${inboundKey}`;
}

/**
 * `source_settled` の行に足す、返金の記録の欄（`docs/refund-design.md` §3.2）。
 * - `rv`: この購入は、返金の記録（返金先・上流用の署名の記録）を書く版の Router が settle した、の印。印の無い購入は古い購入として扱う。
 *   今書くのは `2`。`1` は、Solana の返金先を「署名者と mint から導いた ATA に一致する」だけで記録していた版（持ち主の確認が無い）。
 *   `2` は、settle した取引の記録で送金元の token account の持ち主を確かめた時だけ Solana の返金先を記録する版。
 * - `payer`: 受信 adapter が**検証できた**返金先だけ。形の違う値は書かない。
 */
export const REFUND_RECORD_VERSION = 2;

export function refundSettlePatch(settled: unknown): { rv: 2; payer?: string } {
  const payer = settled !== null && typeof settled === "object" ? (settled as Record<string, unknown>)["payer"] : undefined;
  return { rv: REFUND_RECORD_VERSION, ...(isPayerShape(payer) ? { payer } : {}) };
}

/**
 * `source_settled` の行の版の印が、返金の記録を書く版のものか。印の無い journal（testnet）は `1` と `2`（今までどおり）。
 * 印のある journal（`marked`）は `3` だけ（記録の reducer が `rv: 3` の行だけを受ける。設計 §2.6: 版 3 を受け、旧い例外の道には入らない）。
 */
export function isRefundRecordVersion(rv: unknown, marked = false): boolean {
  return marked ? rv === 3 : rv === 1 || rv === 2;
}

/**
 * `source_settled` の行から読む返金先。EVM の形（`0x`＋40 hex）はそのまま。Solana の形（base58）は、持ち主を確かめる版（`rv: 2`）の行だけ:
 * `rv: 1` の行の Solana の返金先は、委任の署名者かもしれないので読まない（その購入は「返金先の記録なし」として扱われ、運用者の根拠が要る）。
 */
export function settledPayerOf(patch: { readonly payer?: unknown; readonly rv?: unknown }): string | undefined {
  const payer = patch.payer;
  if (!isPayerShape(payer)) return undefined;
  if (payer.startsWith("0x")) return payer;
  return patch.rv === 2 ? payer : undefined;
}

/** 返金先として記録できる形（EVM は `0x`＋40 hex、Solana は base58 で 32 バイト）。 */
export function isPayerShape(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (/^0x[0-9a-fA-F]{40}$/.test(value)) return true;
  return value.length >= 32 && value.length <= 44 && base58DecodedLength(value) === 32;
}
