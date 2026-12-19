/**
 * EIP-3009 `TransferWithAuthorization` の形の読み取りと、手元の署名の検査（純粋、RPC 無し）。
 * `subetha-exact` の受信 adapter にあったものを、x402（EVM）の受信 adapter と共有するために移した（挙動は同じ）。
 */
import { getAddress, hashTypedData, recoverAddress, recoverTypedDataAddress, type Hex } from "viem";
import { evmChainIdOf, knownAssetOf, knownNetworkOf, type KnownNetwork } from "./networks.js";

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

/**
 * 表（`KnownNetwork`）が権威の EIP-3009 の domain（`docs/mainnet-public-i1-design.md` §1.3）: 名前と版は表の資産の `domain`、chain id は network、
 * `verifyingContract` は表の資産の id。表に network・資産・domain が無い、または EVM の chain id でなければ `undefined`（呼び出し側が拒む）。
 */
export function eip3009DomainOfTable(networks: readonly KnownNetwork[], network: string, asset: string): Eip3009Domain | undefined {
  const entry = knownNetworkOf(networks, network);
  if (entry === undefined || entry.family !== "evm") return undefined;
  const known = knownAssetOf(entry, asset);
  const chainId = evmChainIdOf(network);
  if (known?.domain === undefined || chainId === undefined) return undefined;
  return { name: known.domain.name, version: known.domain.version, chainId, verifyingContract: known.id };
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

// ───────────────────────── 署名する文の全体と、その digest（`docs/mainnet-public-i1-design.md` §2.4、タスク P-T4c）

/**
 * 署名する文の全体（EIP-712 の domain と `TransferWithAuthorization` の 6 項目）。**正準の形だけ**: アドレスと nonce は小文字の hex、
 * 数（chain id・額・時刻）は先頭の 0 の無い 10 進の文字列。同一性の比較は、この形の文字列どうしでだけ行う。
 */
export interface Eip3009Statement {
  readonly domain: { readonly name: string; readonly version: string; readonly chainId: string; readonly verifyingContract: string };
  readonly message: { readonly from: string; readonly to: string; readonly value: string; readonly validAfter: string; readonly validBefore: string; readonly nonce: string };
}

const CANONICAL_ADDRESS = /^0x[0-9a-f]{40}$/;
const CANONICAL_HEX32 = /^0x[0-9a-f]{64}$/;
/**
 * uint256 に収まる桁数までの 10 進（先頭の 0 なし）。範囲（2^256 未満）は、digest を計算する encoder が確かめる: 範囲の外の数は encoder が投げ、
 * `eip3009SigningDigestOf` は `undefined` を返す（試験が 2^256 と 2^256 - 1 の両方を固定している）。
 */
const CANONICAL_DECIMAL = /^(0|[1-9][0-9]{0,77})$/;
/** domain の名前と版: 空でない、128 字まで（制御文字を含まない）。 */
const DOMAIN_TEXT = /^[^\u0000-\u001f\u007f]{1,128}$/;
/** EIP-712 の digest（小文字の hex の 32 バイト）。 */
export const SIGNING_DIGEST_PATTERN = CANONICAL_HEX32;

/** 文字列で、形が合うこと（文字列でない値を、正規表現の中で文字列に読み替えさせない）。 */
function textMatching(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function canonicalUint(value: unknown): bigint | undefined {
  return textMatching(value, CANONICAL_DECIMAL) ? BigInt(value) : undefined;
}

/** EIP-712 の domain の型定義（鍵に渡す typed data に入れる）。 */
export const EIP712_DOMAIN_TYPE = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
  { name: "verifyingContract", type: "address" },
] as const;

/** 鍵に渡す typed data（`TransferWithAuthorization`）。作るのは `eip3009SigningOf` だけで、全体を凍らせてある。 */
export interface Eip3009TypedData {
  readonly domain: { readonly name: string; readonly version: string; readonly chainId: number; readonly verifyingContract: Hex };
  readonly types: {
    readonly EIP712Domain: readonly { readonly name: string; readonly type: string }[];
    readonly TransferWithAuthorization: readonly { readonly name: string; readonly type: string }[];
  };
  readonly primaryType: "TransferWithAuthorization";
  readonly message: { readonly from: Hex; readonly to: Hex; readonly value: bigint; readonly validAfter: bigint; readonly validBefore: bigint; readonly nonce: Hex };
}

const frozenFields = (fields: readonly { readonly name: string; readonly type: string }[]) => Object.freeze(fields.map((field) => Object.freeze({ name: field.name, type: field.type })));

/**
 * 文の全体（正準の形）から、鍵に渡す typed data と、その EIP-712 の digest（小文字の hex）を作る。**型定義と typed data の組み立ては、ここだけ**:
 * 記録の reducer（行の中の文から計算し直す）、署名の口（ここで作った typed data そのものを鍵に渡す）、発行の前の照らし合わせ（credential の中の欄から
 * 計算し直す）が、この 1 つの関数の答えを使う。
 *
 * 文が正準の形でなければ `undefined`（読み替えない: 文字列でない値・大文字を含むアドレス・先頭の 0 のある数・範囲の外の数は、計算せずに拒む）。
 * typed data のアドレスは EIP-55 の綴り、chain id は number（安全な整数だけ）、数は bigint。全体を凍らせて返す。
 */
export function eip3009SigningOf(statement: Eip3009Statement): { readonly typedData: Eip3009TypedData; readonly signingDigest: string } | undefined {
  const { domain, message } = statement;
  if (!textMatching(domain.name, DOMAIN_TEXT) || !textMatching(domain.version, DOMAIN_TEXT)) return undefined;
  if (!textMatching(domain.verifyingContract, CANONICAL_ADDRESS)) return undefined;
  if (!textMatching(message.from, CANONICAL_ADDRESS) || !textMatching(message.to, CANONICAL_ADDRESS)) return undefined;
  if (!textMatching(message.nonce, CANONICAL_HEX32)) return undefined;
  const chainId = canonicalUint(domain.chainId);
  const value = canonicalUint(message.value);
  const validAfter = canonicalUint(message.validAfter);
  const validBefore = canonicalUint(message.validBefore);
  if (chainId === undefined || value === undefined || validAfter === undefined || validBefore === undefined) return undefined;
  // chain id は number で渡す（今までの署名の口と同じ形）。number で正確に表せない chain id は扱わない。
  if (chainId > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  try {
    const typedData: Eip3009TypedData = Object.freeze({
      domain: Object.freeze({ name: domain.name, version: domain.version, chainId: Number(chainId), verifyingContract: getAddress(domain.verifyingContract) }),
      types: Object.freeze({ EIP712Domain: frozenFields(EIP712_DOMAIN_TYPE), TransferWithAuthorization: frozenFields(EIP3009_AUTHORIZATION_TYPES.TransferWithAuthorization) }),
      primaryType: "TransferWithAuthorization",
      message: Object.freeze({ from: getAddress(message.from), to: getAddress(message.to), value, validAfter, validBefore, nonce: message.nonce as Hex }),
    });
    return Object.freeze({ typedData, signingDigest: hashTypedData(typedData as unknown as Parameters<typeof hashTypedData>[0]).toLowerCase() });
  } catch {
    return undefined;
  }
}

/** 文の全体の EIP-712 の digest（`eip3009SigningOf` の digest）。文が正準の形でなければ `undefined`。 */
export function eip3009SigningDigestOf(statement: Eip3009Statement): string | undefined {
  return eip3009SigningOf(statement)?.signingDigest;
}

/** 発行の前の照らし合わせが、credential を公開しない理由。 */
export type IssuedCredentialProblem =
  /** header の値を解けない・正準の符号化でない・欄の集合が違う・署名の符号化が違う・署名から署名者を復元できない。 */
  | "credential_unreadable"
  /** credential の外側の欄（版・選んだ offer・resource）が、記録した値と違う。 */
  | "credential_envelope_mismatch"
  /** credential の中の欄から計算し直した digest が、記録した `signingDigest` と違う。 */
  | "credential_digest_mismatch"
  /** 署名から復元した署名者が、記録した文の `from` と違う。 */
  | "credential_signer_mismatch";

/** 発行の前の照らし合わせが比べる、記録した値。 */
export interface IssuedCredentialRecord {
  readonly statement: Eip3009Statement;
  readonly signingDigest: string;
  /** 記録した上流の offer（credential の `accepted` は、これと全ての欄が同じ）。 */
  readonly accepted: unknown;
  /** 記録した上流の URL（credential の `resource.url` は、これと同じ）。 */
  readonly resourceUrl: string;
}

function hasOnlyKeys(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  return required.every((key) => keys.includes(key)) && keys.every((key) => required.includes(key) || optional.includes(key));
}

/** JSON の値どうしが同じか（object の鍵の順は問わない。配列は順も同じ）。 */
function sameJson(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((entry, index) => sameJson(entry, b[index]));
  if (isRecord(a) && isRecord(b)) {
    const keys = Object.keys(a);
    return keys.length === Object.keys(b).length && keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && sameJson(a[key], b[key]));
  }
  return a === b;
}

/** 署名の符号化: `0x` と小文字の hex の 65 バイト（r・s・v）。 */
const SIGNATURE_65 = /^0x[0-9a-f]{128}(1b|1c)$/;
/** secp256k1 の位数の半分（s はこれ以下: low-S）。 */
const SECP256K1_HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;

/**
 * 発行の前の照らし合わせ（設計 §2.4。印のある journal の注文だけが使う。testnet の読み取り `eip3009AuthorizationOf` は変えない）:
 * **実際に公開する credential**（header の値そのもの）を、SDK の復号を使わずに厳密に解いて、記録と比べる。通れば `undefined`。
 *
 * 1. 符号化は 1 通りだけ: 正準の base64（解いて符号化し直すと同じ字の列）の中の、`JSON.stringify` の形の JSON（解いて書き直すと同じ字の列:
 *    空白・重複した鍵・別の書き方の数を受けない）。
 * 2. 欄の集合は閉じている: 外側は `x402Version`・`accepted`・`payload`（と `resource`）、`payload` は `authorization`・`signature`、
 *    `authorization` は 6 項目（全て文字列）。足した欄は拒む。
 * 3. 外側の欄は記録と同じ: 版は 2、`accepted` は記録した上流の offer と全ての欄が同じ、`resource.url` は記録した URL。
 * 4. 署名の符号化は、この Router の署名器が作る形だけ: 65 バイトの小文字の hex、low-S、最後のバイト（v）は 27 か 28（EIP-3009 の token と
 *    facilitator が受ける形。high-S・v が 0/1 の変種・長さの違う変種は、同じ署名者を復元できても受けない）。
 * 5. authorization の 6 項目と記録した domain から digest を計算し直し、記録した `signingDigest` と比べる。
 * 6. 署名から署名者を**独立に**復元し（鍵の側の申告は使わない）、記録した文の `from` と比べる。
 *
 * credential の中のアドレスと nonce は、小文字にしてから比べる（SDK は EIP-55 の綴りで書く）。数が先頭の 0 の無い 10 進であることは
 * `eip3009SigningOf` が確かめる（形が違えば計算せず、ここは「解けない」）。例外は全て「解けない」。
 */
export async function issuedCredentialProblemOf(headerValue: string, recorded: IssuedCredentialRecord): Promise<IssuedCredentialProblem | undefined> {
  let envelope: unknown;
  try {
    const bytes = Buffer.from(headerValue, "base64");
    if (bytes.toString("base64") !== headerValue) return "credential_unreadable";
    // 正しくない UTF-8 の列は、置き換えの字（U+FFFD）に読み替えずに断る（読み替えると、違うバイト列が同じ JSON の字に見える）。BOM も読み飛ばさない。
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    envelope = JSON.parse(text);
    if (JSON.stringify(envelope) !== text) return "credential_unreadable";
  } catch {
    return "credential_unreadable";
  }
  if (!hasOnlyKeys(envelope, ["x402Version", "accepted", "payload"], ["resource"])) return "credential_unreadable";
  const payload = envelope["payload"];
  if (!hasOnlyKeys(payload, ["authorization", "signature"])) return "credential_unreadable";
  const authorization = payload["authorization"];
  const signature = payload["signature"];
  if (!hasOnlyKeys(authorization, ["from", "to", "value", "validAfter", "validBefore", "nonce"])) return "credential_unreadable";
  const { from, to, value, validAfter, validBefore, nonce } = authorization;
  // アドレスと nonce は文字列（大文字・小文字は問わない。形は、小文字にした値を `eip3009SigningOf` が確かめる）。
  if (typeof from !== "string" || typeof to !== "string" || typeof nonce !== "string") return "credential_unreadable";
  if (!textMatching(signature, SIGNATURE_65)) return "credential_unreadable";
  if (BigInt(`0x${signature.slice(66, 130)}`) > SECP256K1_HALF_ORDER) return "credential_unreadable";
  const digest = eip3009SigningDigestOf({
    domain: recorded.statement.domain,
    message: { from: from.toLowerCase(), to: to.toLowerCase(), value: value as string, validAfter: validAfter as string, validBefore: validBefore as string, nonce: nonce.toLowerCase() },
  });
  if (digest === undefined) return "credential_unreadable";
  // 外側の欄。
  const resource = envelope["resource"];
  if (envelope["x402Version"] !== 2 || !sameJson(envelope["accepted"], recorded.accepted)) return "credential_envelope_mismatch";
  if (resource !== undefined && (!hasOnlyKeys(resource, ["url"], ["description", "mimeType"]) || resource["url"] !== recorded.resourceUrl || !Object.values(resource).every((each) => typeof each === "string"))) return "credential_envelope_mismatch";
  if (digest !== recorded.signingDigest) return "credential_digest_mismatch";
  let recovered: string;
  try {
    recovered = (await recoverAddress({ hash: digest as Hex, signature: signature as Hex })).toLowerCase();
  } catch {
    return "credential_unreadable";
  }
  if (recovered !== recorded.statement.message.from) return "credential_signer_mismatch";
  return undefined;
}
