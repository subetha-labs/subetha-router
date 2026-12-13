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
 * - `rv: 1`: この購入は、返金の記録（返金先・上流用の署名の記録）を書く版の Router が settle した、の印。印の無い購入は古い購入として扱う。
 * - `payer`: 受信 adapter が**検証できた**返金先だけ。形の違う値は書かない。
 */
export function refundSettlePatch(settled: unknown): { rv: 1; payer?: string } {
  const payer = settled !== null && typeof settled === "object" ? (settled as Record<string, unknown>)["payer"] : undefined;
  return { rv: 1, ...(isPayerShape(payer) ? { payer } : {}) };
}

/** 返金先として記録できる形（EVM は `0x`＋40 hex、Solana は base58 で 32 バイト）。 */
export function isPayerShape(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (/^0x[0-9a-fA-F]{40}$/.test(value)) return true;
  return value.length >= 32 && value.length <= 44 && base58DecodedLength(value) === 32;
}
