/**
 * 署名を返す形（上流が MPP）の独立の検査（`docs/handover-mpp-upstream-design.md` §5.3 の後半、`docs/handover-mpp-upstream-tasks.md` M-T4b）。
 *
 * 署名口（`handover-tempo-signer.ts`）とは別の 2 つ目の守り: 署名口が返した署名済みの取引（raw）を復号し、用意（`prepare`）の取引 P と照らす。
 * 署名口のコードは読まない・呼ばない。1 つでも外れたら、呼び出し側は値を渡さない（core は `unknown`）。
 *
 * 既存の `checkRawTempoTransfer`（「今 + 60 秒以内」を要る）は使わず、変えない。
 *
 * 復号した**署名済みの封筒**は、署名の前の取引と形が違う（`ox` は `signature` と復元した `from` を足し、`nonce` を `0n` で返し、call の 0 の `value` を省く）。
 * よって決まりを分ける:
 *   (i)   封筒: 鍵の集合が「P の鍵 + `signature` + `from`」ちょうど。`signature` は secp256k1 の形、`from` は Router の送信鍵
 *   (ii)  取引の欄: P と欄ごとに一致。正規化は 2 つだけ（`nonce` の `0`／`0n`、call の `value` の「無い」／`0n`）
 *   (iii) 再直列化が raw と一致し、署名を除いた直列化が `prepared.unsigned` と一致
 *   (iv)  署名を除いた取引の署名の対象 = `prepared.signPayload`
 *   (v)   署名と `prepared.signPayload` から復元した送金元 = Router の送信鍵
 *   (vi)  credential が、用意の challenge・raw・送金元から組み直した文字列そのもので、長さ ≤ 見積もり ≤ 上限
 */

import { Credential } from "mppx";
import { Address, Secp256k1 } from "ox";
import { TxEnvelopeTempo } from "ox/tempo";

import type { PreparedTempoTransfer } from "../../ports/handover-outbound.js";

/** 検査が外れた理由（運用者向けの固定の分類。値は入らない）。 */
export type RawPreparedRejection =
  | "raw_malformed"
  | "raw_undecodable"
  | "envelope_fields"
  | "envelope_signature"
  | "envelope_sender"
  | "transaction_fields"
  | "reserialization"
  | "sign_payload"
  | "recovered_sender"
  | "credential_payload"
  | "credential_size";

export type RawPreparedCheck = { readonly ok: true } | { readonly ok: false; readonly reason: RawPreparedRejection };

const TRANSACTION_KEYS: readonly string[] = ["calls", "chainId", "feeToken", "gas", "maxFeePerGas", "maxPriorityFeePerGas", "nonce", "nonceKey", "type", "validBefore"];
const ENVELOPE_KEYS: readonly string[] = [...TRANSACTION_KEYS, "from", "signature"];
const RAW_PATTERN = /^0x(?:[0-9a-f]{2})+$/;
/** secp256k1 の位数。 */
const SECP256K1_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactlyKeys(value: object, expected: readonly string[]): boolean {
  const keys = Reflect.ownKeys(value);
  return keys.length === expected.length && keys.every((key) => typeof key === "string" && expected.includes(key));
}

function sameAddress(a: unknown, b: string): boolean {
  return typeof a === "string" && a.toLowerCase() === b.toLowerCase();
}

/** (i) の署名の形: `{type: "secp256k1", signature: {r, s, yParity}}` ちょうど。 */
function secp256k1SignatureOf(value: unknown): { r: bigint; s: bigint; yParity: number } | undefined {
  if (!isRecord(value) || !hasExactlyKeys(value, ["signature", "type"]) || value["type"] !== "secp256k1") return undefined;
  const inner = value["signature"];
  if (!isRecord(inner) || !hasExactlyKeys(inner, ["r", "s", "yParity"])) return undefined;
  const { r, s, yParity } = inner;
  // s は低い側だけ（鍵は low-s で署名する。同じ署名の high-s の形は、別の raw・別の取引 hash になるので受けない）。
  if (typeof r !== "bigint" || typeof s !== "bigint" || r <= 0n || s <= 0n || r >= SECP256K1_N || s > SECP256K1_N / 2n) return undefined;
  if (yParity !== 0 && yParity !== 1) return undefined;
  return { r, s, yParity };
}

/** (ii) 復号した取引の欄が P と一致するか。正規化は `nonce` の型と、call の 0 の `value` の有無だけ。 */
export function decodedFieldsMatchPrepared(decoded: Record<string, unknown>, prepared: PreparedTempoTransfer): boolean {
  const expected = prepared.transaction;
  if (decoded["type"] !== expected.type || decoded["chainId"] !== expected.chainId) return false;
  if (decoded["gas"] !== expected.gas || decoded["maxFeePerGas"] !== expected.maxFeePerGas || decoded["maxPriorityFeePerGas"] !== expected.maxPriorityFeePerGas) return false;
  if (decoded["nonceKey"] !== expected.nonceKey || decoded["validBefore"] !== expected.validBefore) return false;
  // 正規化 1: nonce は `0`（P）と `0n`（復号）を同じとみなす。
  const nonce = decoded["nonce"];
  if ((typeof nonce !== "bigint" && typeof nonce !== "number") || BigInt(nonce) !== BigInt(expected.nonce)) return false;
  if (!sameAddress(decoded["feeToken"], expected.feeToken)) return false;
  const calls = decoded["calls"];
  if (!Array.isArray(calls) || calls.length !== 1) return false;
  const call: unknown = calls[0];
  if (!isRecord(call)) return false;
  // 正規化 2: call の `value` は「無い」か `0n`。
  const keys = Reflect.ownKeys(call);
  const withValue = keys.length === 3;
  if (!hasExactlyKeys(call, withValue ? ["data", "to", "value"] : ["data", "to"])) return false;
  if (withValue && call["value"] !== expected.calls[0].value) return false;
  return sameAddress(call["to"], expected.calls[0].to) && call["data"] === expected.calls[0].data;
}

/**
 * 署名済みの取引 `raw` と、それを入れた credential を、用意の取引 P と照らす。`maxCredentialBytes` は設定の上限。
 * 投げない（どの失敗も理由つきの結果）。
 */
export function checkRawPreparedTransfer(raw: unknown, prepared: PreparedTempoTransfer, credential: { readonly value: string; readonly maxCredentialBytes: number }): RawPreparedCheck {
  const no = (reason: RawPreparedRejection): RawPreparedCheck => ({ ok: false, reason });
  if (typeof raw !== "string" || !RAW_PATTERN.test(raw)) return no("raw_malformed");
  let decoded: Record<string, unknown>;
  try {
    decoded = TxEnvelopeTempo.deserialize(raw as never) as unknown as Record<string, unknown>;
  } catch {
    return no("raw_undecodable");
  }
  if (!isRecord(decoded)) return no("raw_undecodable");
  try {
    // (i) 封筒。
    if (!hasExactlyKeys(decoded, ENVELOPE_KEYS)) return no("envelope_fields");
    const signature = secp256k1SignatureOf(decoded["signature"]);
    if (signature === undefined) return no("envelope_signature");
    if (!sameAddress(decoded["from"], prepared.sender)) return no("envelope_sender");
    // (ii) 取引の欄。
    if (!decodedFieldsMatchPrepared(decoded, prepared)) return no("transaction_fields");
    // (iii) 再直列化。
    const { signature: envelopeSignature, from: _from, ...unsigned } = decoded;
    // 署名つきの往復（正規でない符号化・`ox` が黙って捨てる欄を止める）と、署名の前の直列化が用意の `unsigned` そのものであること。
    if (TxEnvelopeTempo.serialize(unsigned as never, { signature: envelopeSignature } as never) !== raw) return no("reserialization");
    if (TxEnvelopeTempo.serialize(unsigned as never) !== prepared.unsigned) return no("reserialization");
    // (iv) 署名の対象。
    if (TxEnvelopeTempo.getSignPayload(unsigned as never) !== prepared.signPayload) return no("sign_payload");
    // (v) 送金元の復元（用意の signPayload に対して）。
    const recovered = Address.fromPublicKey(Secp256k1.recoverPublicKey({ payload: prepared.signPayload, signature }));
    if (!sameAddress(recovered, prepared.sender)) return no("recovered_sender");
  } catch {
    return no("raw_undecodable");
  }
  // (vi) credential。入力はここで 1 度だけ読む（読取が投げても、この関数は投げない）。
  try {
    const value: unknown = credential.value;
    const maxCredentialBytes: unknown = credential.maxCredentialBytes;
    const sizeBound: unknown = prepared.sizeBound;
    if (typeof value !== "string") return no("credential_payload");
    const source = `did:pkh:eip155:${String(prepared.transaction.chainId)}:${prepared.sender}`;
    const parsed = Credential.deserialize(value) as unknown as { payload?: unknown; source?: unknown; challenge?: { id?: unknown } };
    const payload = parsed.payload;
    if (!isRecord(payload) || !hasExactlyKeys(payload, ["signature", "type"]) || payload["signature"] !== raw || payload["type"] !== "transaction") return no("credential_payload");
    if (parsed.source !== source || parsed.challenge?.id !== prepared.challengeId) return no("credential_payload");
    // challenge の全体（realm・request・期限などを含む）: 用意の challenge から組み直した文字列と、1 文字も違わないこと。
    if (Credential.serialize({ challenge: prepared.challenge, payload: { signature: raw, type: "transaction" }, source } as never) !== value) return no("credential_payload");
    if (typeof sizeBound !== "number" || typeof maxCredentialBytes !== "number" || !Number.isSafeInteger(sizeBound) || !Number.isSafeInteger(maxCredentialBytes) || sizeBound < 1 || maxCredentialBytes < 1) {
      return no("credential_size");
    }
    const bytes = Buffer.byteLength(value);
    if (bytes < 1 || bytes > sizeBound || sizeBound > maxCredentialBytes) return no("credential_size");
  } catch {
    return no("credential_payload");
  }
  return { ok: true };
}
