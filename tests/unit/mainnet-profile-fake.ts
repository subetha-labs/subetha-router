/**
 * 試験専用: 印のある journal の注文の受信の偽物（`verify`・`settle` を持つ `InboundRail`）に、応答の決まり（版 1）の口（`InboundRail.profile`）を足す。
 * 偽物の結果の形を、`docs/mainnet-public-i1-design.md` §5.4 の表のどの行に当たる応答かに写す（タスク P-T6 の前の試験の場面を、そのまま表の上で再現する）:
 * - verify: `isValid: true` → 200 `{ isValid: true, payer }`。偽 → 200 `{ isValid: false, invalidReason: 一覧の「無効」の理由 }`。投げた → 応答なし。
 * - settle: `settled` と取引の hash → 200 `{ success: true, transaction, network, payer }`（hash の形は表が確かめる）。`rejected` → 400 の一覧の理由。
 *   それ以外・投げた → 応答なし（表では不明）。
 * 回数は偽物の `verify`・`settle` を通すので、今の数え方のまま。
 */
import type { InboundOffer, InboundProfileExchange, InboundProfileReply, InboundRail, PaymentCredential } from "../../src/ports/inbound.js";

function payerOf(credential: PaymentCredential): string | undefined {
  const authorization = (credential.payload as Record<string, unknown>)["authorization"];
  const from = typeof authorization === "object" && authorization !== null ? (authorization as Record<string, unknown>)["from"] : undefined;
  return typeof from === "string" ? from : undefined;
}

/** 表の「無効」の理由（verify）と、settle の 400 の理由（未使用と読み直して断った）。 */
export const FAKE_VERIFY_INVALID_REASON = "invalid_exact_evm_insufficient_balance";
export const FAKE_SETTLE_REFUSED_REASON = "invalid_payment";

export function profileExchangeOf(rail: Pick<InboundRail, "verify" | "settle">): InboundProfileExchange {
  return Object.freeze({
    version: 1 as const,
    async verify(offer: InboundOffer, credential: PaymentCredential): Promise<InboundProfileReply | undefined> {
      let result: unknown;
      try {
        result = await rail.verify(offer, credential);
      } catch {
        return undefined;
      }
      const payer = payerOf(credential);
      const valid = typeof result === "object" && result !== null && (result as Record<string, unknown>)["isValid"] === true;
      return valid ? { status: 200, body: { isValid: true, payer } } : { status: 200, body: { isValid: false, invalidReason: FAKE_VERIFY_INVALID_REASON, payer } };
    },
    async settle(offer: InboundOffer, credential: PaymentCredential): Promise<InboundProfileReply | undefined> {
      let result: unknown;
      try {
        result = await rail.settle(offer, credential);
      } catch {
        return undefined;
      }
      if (typeof result !== "object" || result === null) return undefined;
      const record = result as Record<string, unknown>;
      const payer = payerOf(credential);
      if (record["outcome"] === "settled") return { status: 200, body: { success: true, transaction: typeof record["txRef"] === "string" ? record["txRef"] : "", network: offer.network, payer } };
      if (record["outcome"] === "rejected") return { status: 400, body: { success: false, errorReason: FAKE_SETTLE_REFUSED_REASON, network: offer.network, payer } };
      return undefined;
    },
  });
}
