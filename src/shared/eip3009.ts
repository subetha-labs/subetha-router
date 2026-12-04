/**
 * EIP-3009 `TransferWithAuthorization` の形の読み取りと、手元の署名の検査（純粋、RPC 無し）。
 * `subetha-exact` の受信 adapter にあったものを、x402（EVM）の受信 adapter と共有するために移した（挙動は同じ）。
 */
import { getAddress, recoverTypedDataAddress, type Hex } from "viem";

const HEX32 = /^0x[0-9a-fA-F]{64}$/;
const DIGITS = /^[0-9]{1,30}$/;

export const EIP3009_AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** 形の整った authorization（6 項目は文字列、数は 10 進、nonce は bytes32）と hex の署名。 */
export interface Eip3009Authorization {
  readonly from: string;
  readonly to: string;
  readonly value: string;
  readonly validAfter: string;
  readonly validBefore: string;
  readonly nonce: string;
  readonly signature: string;
}

/** 署名の domain（token の contract）。 */
export interface Eip3009Domain {
  readonly name: string;
  readonly version: string;
  readonly chainId: number;
  /** token の address（`getAddress` で正規化する。形が違えば検査は false）。 */
  readonly verifyingContract: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** credential の `payload`（`{authorization, signature}`）から読む。形が違えば `undefined`。 */
export function eip3009AuthorizationOf(payload: unknown): Eip3009Authorization | undefined {
  const authorization = isRecord(payload) ? payload["authorization"] : undefined;
  const signature = isRecord(payload) ? payload["signature"] : undefined;
  if (!isRecord(authorization) || typeof signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(signature)) return undefined;
  const fields = ["from", "to", "value", "validAfter", "validBefore", "nonce"] as const;
  const out: Record<string, string> = {};
  for (const field of fields) {
    const value = authorization[field];
    if (typeof value !== "string") return undefined;
    out[field] = value;
  }
  if (!HEX32.test(out["nonce"]!) || !DIGITS.test(out["value"]!) || !DIGITS.test(out["validAfter"]!) || !DIGITS.test(out["validBefore"]!)) return undefined;
  return { from: out["from"]!, to: out["to"]!, value: out["value"]!, validAfter: out["validAfter"]!, validBefore: out["validBefore"]!, nonce: out["nonce"]!, signature };
}

/**
 * The EIP-3009 `from` of a credential payload, in EIP-55 form (`docs/witness-facts.md` §2). `undefined` when the payload does not
 * have the authorization shape or `from` is not an address. Reads only; it does not check the signature (the caller records it
 * only for an authorization the rail already verified and settled).
 */
export function eip3009PayerOf(payload: unknown): string | undefined {
  const authorization = eip3009AuthorizationOf(payload);
  if (authorization === undefined || !/^0x[0-9a-fA-F]{40}$/.test(authorization.from)) return undefined;
  try {
    return getAddress(authorization.from);
  } catch {
    return undefined;
  }
}

/** 手元の署名の検査（純粋）。復元した address が `from` と一致するか。例外は全て false。 */
export async function eip3009LocallySigned(domain: Eip3009Domain, authorization: Eip3009Authorization): Promise<boolean> {
  try {
    const recovered = await recoverTypedDataAddress({
      domain: { name: domain.name, version: domain.version, chainId: domain.chainId, verifyingContract: getAddress(domain.verifyingContract) },
      types: EIP3009_AUTHORIZATION_TYPES,
      primaryType: "TransferWithAuthorization",
      message: { from: getAddress(authorization.from), to: getAddress(authorization.to), value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore), nonce: authorization.nonce as Hex },
      signature: authorization.signature as Hex,
    });
    return recovered.toLowerCase() === getAddress(authorization.from).toLowerCase();
  } catch {
    return false;
  }
}
