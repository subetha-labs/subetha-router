import { Credential } from "mppx";

import type { PaymentCredential } from "../../ports/inbound.js";

/** MPP の credential から読めた、**買い手が既に送った**取引の参照（`docs/refund-design.md` §5）。中身は検証していない（申告）。 */
export interface InboundClaimRef {
  readonly tx: string;
  readonly rail: "mpp";
}

/** wire の長さの上限（読む前に切る。これより長い封筒は申告として読まない）。 */
const CLAIM_WIRE_MAX_CHARS = 16_384;

/**
 * 断る前の MPP の credential から、取引の参照を読む。読めるのは、買い手が自分で送出した形だけ:
 * - Tempo の `hash` 型（push。買い手が送金済み）→ 取引の hash。
 * - Solana の `signature` 型（買い手が送出済み）→ 署名。
 * `transaction` 型（Router が送出する形）は読まない: Router が送出していなければ資金は動いておらず、送出した購入は journal に行がある。
 * 読めない封筒・形の違う値は `undefined`（何も書かない）。例外を投げない。値の形の検査（hash・署名の形）は呼び出し側の鍵の関数がする。
 */
export function mppClaimRefOf(credential: PaymentCredential | undefined): InboundClaimRef | undefined {
  try {
    const wire: unknown = credential?.payload?.["credential"];
    if (typeof wire !== "string" || wire === "" || wire.length > CLAIM_WIRE_MAX_CHARS) return undefined;
    const payload: unknown = Credential.deserialize(wire).payload;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;
    const record = payload as Record<string, unknown>;
    if (record["type"] === "hash" && typeof record["hash"] === "string" && record["hash"].length <= 96) return { tx: record["hash"], rail: "mpp" };
    if (record["type"] === "signature" && typeof record["signature"] === "string" && record["signature"].length <= 96) return { tx: record["signature"], rail: "mpp" };
    return undefined;
  } catch {
    return undefined;
  }
}
