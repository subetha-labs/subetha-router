/**
 * 買い手の道具（タスク P-T14b の b5）。**公式の client を変えずに使う**（`@x402/fetch` の `x402Client.fromConfig` と `wrapFetchWithPayment`、
 * `@x402/evm/exact/client` の `ExactEvmScheme`）。この module が足すのは 3 つだけ:
 *
 * 1. **署名器の包み（試みごとに 1 回だけ）**: 署名する値を範囲と比べ（chain・contract・払い手・受取先・額ちょうど・有効な時間）、通った時だけ、
 *    **買い手の印**（`buyer_sign.<試み>.used`。`O_EXCL` で作り、ファイルと directory を fsync）を置いてから署名する。印が既にあれば
 *    （この起動の 2 回目・前の起動が置いた・取り消された）、署名しない。印には、署名の身元（払い手・受取先・額・nonce・有効な時間）だけを書く
 *    （鍵・署名の値は書かない）。印は消さないので、落ちても・取り消しても・例外でも・起動し直しても、その試みの署名は高々 1 回。
 * 2. **402 の offer の検査（署名の前）**: client に渡す `fetch` の中で、Router の 402 を範囲と比べる（版・offer がちょうど 1 つ・`scheme`・
 *    `network`・`asset`・受取先・額ちょうど・`resource.url` ちょうど）。違えば、その場で投げる（client は署名器を呼ばない）。
 * 3. **要求の数**: 払っていない要求 1 つと、払う要求 1 つまで。払う要求は 1 回しか出さない（送り直さない）。
 *
 * 出力・記録に出さないもの: 鍵、署名の値、支払いの header の値、注文の値（path）。拒否は `BuyerRefusal`（符号だけ）。
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync } from "node:fs";
import path from "node:path";

import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";

import { fsyncDirectory, writeFully } from "./durable-write.js";
import { validityWindowProblemOf } from "./permit.js";
import { PRESENTED_NOTE, fieldOf, partyOf, type Delivery } from "./reconcile.js";
import { buyerResourceUrlOf, offerProblemOf, upstreamUrlOf, type LiveScope } from "./scope.js";

/** 署名の身元（EIP-3009 の authorization の 6 つの欄。アドレスは小文字、数は 10 進）。 */
export interface BuyerAuthorization {
  readonly from: string;
  readonly to: string;
  readonly value: string;
  readonly validAfter: string;
  readonly validBefore: string;
  readonly nonce: string;
}

export class BuyerRefusal extends Error {
  override readonly name = "BuyerRefusal";
  constructor(readonly code: string) {
    super(`buyer refused: ${code}`);
  }
}

/**
 * 買い手の印の様子。`used` = 署名を始めた（身元があれば、その値に署名した・しようとした）。`revoked` = 道具が取り消した（署名していない。
 * この後もできない）。`unused` = **無いと確かめた**。`unreadable` = 分からない。「分からない」を「無い」にしない。
 */
export type BuyerMarker = { readonly state: "used"; readonly authorization?: BuyerAuthorization } | { readonly state: "revoked" } | { readonly state: "unused" } | { readonly state: "unreadable" };

const REVOKED = "revoked\n";
const ADDRESS = /^0x[0-9a-f]{40}$/;
const UINT = /^(?:0|[1-9][0-9]{0,77})$/;
const BYTES32 = /^0x[0-9a-f]{64}$/;

function dirOk(dir: string): boolean {
  try {
    const stat = lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0 && (typeof process.getuid !== "function" || stat.uid === process.getuid());
  } catch {
    return false;
  }
}

export function buyerMarkerPathOf(dir: string, attempt: string): string {
  return path.join(dir, `buyer_sign.${attempt}.used`);
}

function authorizationOf(value: unknown): BuyerAuthorization | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { from, to, value: amount, validAfter, validBefore, nonce } = value as Record<string, unknown>;
  if (typeof from !== "string" || !ADDRESS.test(from) || typeof to !== "string" || !ADDRESS.test(to) || typeof nonce !== "string" || !BYTES32.test(nonce)) return undefined;
  for (const n of [amount, validAfter, validBefore]) if (typeof n !== "string" || !UINT.test(n)) return undefined;
  return { from, to, value: amount as string, validAfter: validAfter as string, validBefore: validBefore as string, nonce };
}

/** 買い手の印を見る。 */
export function buyerMarkerOf(dir: string, attempt: string): BuyerMarker {
  if (!dirOk(dir)) return { state: "unreadable" };
  const file = buyerMarkerPathOf(dir, attempt);
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return { state: "unreadable" };
  } catch (error) {
    return (error as { code?: unknown }).code === "ENOENT" ? { state: "unused" } : { state: "unreadable" };
  }
  let text: string;
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      text = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return { state: "unreadable" };
  }
  if (text === REVOKED) return { state: "revoked" };
  // 中身が無い印（作った直後・中身を書く前に落ちた = 署名の前）: 使った印。身元は無い。
  if (text === "") return { state: "used" };
  // 中身が壊れている・途中まで・身元の形が違う印: 「読めない」（署名していないとは言えない。レビュー 1 回目の C の注記）。
  try {
    const authorization = authorizationOf((JSON.parse(text) as { authorization?: unknown }).authorization);
    return authorization === undefined ? { state: "unreadable" } : { state: "used", authorization };
  } catch {
    return { state: "unreadable" };
  }
}

/** 印を「無ければ作る」で置き、ファイルと directory を fsync する。置けなければ投げる（`BuyerRefusal("marker")`）。 */
function placeBuyerMarker(dir: string, attempt: string, content: string): "placed" | "exists" {
  if (!dirOk(dir)) throw new BuyerRefusal("marker");
  let fd: number;
  try {
    fd = openSync(buyerMarkerPathOf(dir, attempt), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if ((error as { code?: unknown }).code === "EEXIST") return "exists";
    throw new BuyerRefusal("marker");
  }
  try {
    // 中身を全部書く（途中までしか書けなければ、残りを書く。書けなければ投げる）。
    writeFully(fd, content);
    fsyncSync(fd);
  } catch {
    throw new BuyerRefusal("marker");
  } finally {
    closeSync(fd);
  }
  try {
    fsyncDirectory(dir);
  } catch {
    throw new BuyerRefusal("marker");
  }
  return "placed";
}

/**
 * 買い手の印を取り消す（署名器がもう動かないと言える時に呼ぶ: 試みを終える時・照らし合わせだけの起動）。`revoked` = 取り消した（署名して
 * いない。この後もできない）。`was_used` = 先に使われていた。読めない・置けない時は投げる。
 */
export function revokeBuyerMarker(dir: string, attempt: string): "revoked" | "was_used" {
  if (placeBuyerMarker(dir, attempt, REVOKED) === "placed") return "revoked";
  const marker = buyerMarkerOf(dir, attempt);
  if (marker.state === "revoked") return "revoked";
  if (marker.state === "used") return "was_used";
  throw new BuyerRefusal("marker");
}

export interface OneShotBuyerSigner {
  /** 公式の client に渡す署名器（`address` と `signTypedData` だけ）。 */
  readonly signer: { readonly address: `0x${string}`; signTypedData(message: { readonly domain: Record<string, unknown>; readonly types: Record<string, unknown>; readonly primaryType: string; readonly message: Record<string, unknown> }): Promise<`0x${string}`> };
  state(): { readonly signed: boolean; readonly refused: string | undefined; readonly authorization: BuyerAuthorization | undefined };
}

/**
 * 買い手の署名器（その試みで 1 回だけ）。`onStage` は、印を置いた直後（`marked`）と、署名した直後（`signed`）に呼ばれる（試験が、その間で
 * 落とすために使う。本物の道では渡さない）。
 */
export function oneShotBuyerSigner(input: {
  readonly key: string;
  readonly attempt: string;
  readonly permitDir: string;
  readonly scope: LiveScope;
  readonly usdc: string;
  readonly nowSeconds: () => number;
  readonly onStage?: (stage: "marked" | "signed") => void;
}): OneShotBuyerSigner {
  const account = privateKeyToAccount(input.key as `0x${string}`);
  let asked = false;
  let signed = false;
  let refused: string | undefined;
  let authorization: BuyerAuthorization | undefined;
  const refuse = (code: string): BuyerRefusal => {
    refused ??= code;
    return new BuyerRefusal(code);
  };
  const lower = (value: unknown): string => (typeof value === "string" ? value.toLowerCase() : "");
  const uint = (value: unknown): bigint | undefined => {
    try {
      const n = typeof value === "bigint" ? value : typeof value === "string" && UINT.test(value) ? BigInt(value) : typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : undefined;
      return n !== undefined && n >= 0n ? n : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    signer: {
      address: account.address,
      signTypedData: async (typed) => {
        // 署名する値を、範囲と比べる（印を置く前）。
        if (typed.primaryType !== "TransferWithAuthorization") throw refuse("typed_data");
        const domain = typed.domain ?? {};
        const message = typed.message ?? {};
        if (Number(domain["chainId"]) !== input.scope.chain) throw refuse("chain");
        if (lower(domain["verifyingContract"]) !== input.usdc.toLowerCase()) throw refuse("asset");
        if (lower(message["from"]) !== input.scope.addresses.buyer || lower(message["from"]) !== account.address.toLowerCase()) throw refuse("payer");
        if (lower(message["to"]) !== input.scope.addresses.recipient) throw refuse("pay_to");
        const [value, validAfter, validBefore] = [uint(message["value"]), uint(message["validAfter"]), uint(message["validBefore"])];
        if (value === undefined || value.toString() !== input.scope.amounts.buyerPayment) throw refuse("amount");
        if (validAfter === undefined || validBefore === undefined || validityWindowProblemOf(validAfter, validBefore, BigInt(input.nowSeconds())) !== undefined) throw refuse("validity_window");
        const nonce = lower(message["nonce"]);
        if (!BYTES32.test(nonce)) throw refuse("typed_data");
        // この起動の 2 回目は、印を見るまでもなく拒む。
        if (asked) throw refuse("second_signature");
        asked = true;
        const identity: BuyerAuthorization = { from: account.address.toLowerCase(), to: input.scope.addresses.recipient, value: value.toString(), validAfter: validAfter.toString(), validBefore: validBefore.toString(), nonce };
        // 印を置けた時だけ署名する（既にあれば、前の起動か取り消し）。
        if (placeBuyerMarker(input.permitDir, input.attempt, `${JSON.stringify({ v: 1, authorization: identity })}\n`) !== "placed") throw refuse("second_signature");
        authorization = identity;
        input.onStage?.("marked");
        const signature = await account.signTypedData(typed as never);
        signed = true;
        input.onStage?.("signed");
        return signature;
      },
    },
    state: () => ({ signed, refused, authorization }),
  };
}

/** base64 の JSON を読む（読めなければ `undefined`）。 */
export function decodedHeaderOf(value: string | null | undefined): Record<string, unknown> | undefined {
  if (typeof value !== "string" || value === "" || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Router の 402 の `PAYMENT-REQUIRED` を、範囲と比べる。合えば `undefined`、違えば符号。 */
export function checkedOfferOf(header: string | null | undefined, scope: LiveScope, usdc: string): string | undefined {
  const required = decodedHeaderOf(header);
  if (required === undefined) return "unreadable";
  if (required["x402Version"] !== 2) return "version";
  const accepts = required["accepts"];
  if (!Array.isArray(accepts) || accepts.length !== 1 || typeof accepts[0] !== "object" || accepts[0] === null) return "accepts";
  const problem = offerProblemOf(scope, "buyer", accepts[0] as never, usdc);
  if (problem !== undefined) return problem;
  const resource = required["resource"];
  if (typeof resource !== "object" || resource === null || (resource as { url?: unknown }).url !== buyerResourceUrlOf(scope)) return "url";
  return undefined;
}

/** Router が渡した上流用の credential（header の値）を読み、範囲と比べる。署名の値は返さない。 */
export function credentialOf(value: string, scope: LiveScope, usdc: string): { readonly authorization: BuyerAuthorization | undefined; readonly problem: string | undefined } {
  const decoded = decodedHeaderOf(value);
  if (decoded === undefined) return { authorization: undefined, problem: "unreadable" };
  const payload = decoded["payload"] as { authorization?: Record<string, unknown> } | undefined;
  const raw = payload?.authorization;
  const authorization = authorizationOf(raw === undefined ? undefined : { ...raw, from: String(raw["from"]).toLowerCase(), to: String(raw["to"]).toLowerCase(), nonce: String(raw["nonce"]).toLowerCase() });
  if (authorization === undefined) return { authorization: undefined, problem: "unreadable" };
  const accepted = decoded["accepted"];
  const offer = typeof accepted === "object" && accepted !== null ? offerProblemOf(scope, "upstream", accepted as never, usdc) : "accepts";
  const resource = decoded["resource"] as { url?: unknown } | undefined;
  const problem =
    decoded["x402Version"] !== 2
      ? "version"
      : offer !== undefined
        ? offer
        : resource?.url !== upstreamUrlOf(scope)
          ? "url"
          : authorization.from !== scope.addresses.routerSigner
            ? "payer"
            : authorization.to !== scope.upstream.payTo
              ? "pay_to"
              : authorization.value !== scope.upstream.amount
                ? "amount"
                : undefined;
  return { authorization, problem };
}

/** 買い手の要求の結果。`issued` の `header` は上流へ示す値（**記録・出力に出さない**）。 */
export interface BuyerPayResult {
  /** 払っていない要求・払う要求を出したか。 */
  readonly unpaidSent: boolean;
  readonly paidSent: boolean;
  /** 署名の前に拒んだ理由（offer の検査・署名する値の検査）。 */
  readonly refused: string | undefined;
  /** 払う要求の答え（届いた時だけ）。 */
  readonly paidStatus: number | undefined;
  /** Router の支払いの id（UUID の形の時だけ）。 */
  readonly paymentId: string | undefined;
  /**
   * Router の領収（`PAYMENT-RESPONSE`）の 4 つの欄。**欄ごとに、決まった形の時だけ**返す（`success` は真偽、`network` は CAIP-2、取引は 32 byte の
   * hash、払い手は 20 byte のアドレス: 小文字の完全な値）。形の違う欄は `undefined` にして、`invalid` に決まった符号を入れる（値は残さない）。
   */
  readonly receiptSuccess: boolean | undefined;
  readonly receiptNetwork: string | undefined;
  readonly receiptTx: string | undefined;
  readonly receiptPayer: string | undefined;
  /** 形の違った欄の符号（払う要求の答えが届いた時だけ。決まった語だけ）。 */
  readonly invalid: readonly string[];
  readonly issued: { readonly header: { readonly name: string; readonly value: string }; readonly headerSha256: string; readonly credential: BuyerAuthorization | undefined; readonly credentialProblem: string | undefined } | undefined;
  /** 要求が途中で落ちた（中断・接続の失敗）。 */
  readonly failed: boolean;
}

/**
 * 入口（門）に、公式の client で 1 回払う。`url` は、道具が範囲から組んだ path の URL（loopback の門）。
 * 中断（`signal`）は、出している要求を切る（払う要求を出した後なら、結果は「分からない」: 呼ぶ側が証拠で決める）。
 */
export async function payOnce(input: { readonly url: string; readonly scope: LiveScope; readonly usdc: string; readonly signer: OneShotBuyerSigner; readonly signal: AbortSignal; readonly fetchImpl?: typeof fetch }): Promise<BuyerPayResult> {
  const inner = input.fetchImpl ?? fetch;
  let unpaidSent = false;
  let paidSent = false;
  let refused: string | undefined;
  let paid: Response | undefined;
  const checking: typeof fetch = async (request, init) => {
    const req = new Request(request as string | URL | Request, init);
    const paying = req.headers.has("payment-signature") || req.headers.has("x-payment");
    if (req.url !== input.url || req.method !== "GET") throw new BuyerRefusal("request");
    if (!paying) {
      if (unpaidSent) throw new BuyerRefusal("second_unpaid_request");
      unpaidSent = true;
      // redirect は追わない（追う先は、範囲に無い相手: レビュー 1 回目の should-fix 7）。redirect の答えは、要求の失敗になる。
      const response = await inner(req, { signal: input.signal, redirect: "error" });
      if (response.status === 402) {
        // 署名の前に、offer を範囲と比べる（違えば、client に 402 を渡さない = 署名器は呼ばれない）。
        const problem = checkedOfferOf(response.headers.get("payment-required"), input.scope, input.usdc);
        if (problem !== undefined) {
          refused = `offer_${problem}`;
          throw new BuyerRefusal(refused);
        }
      }
      return response;
    }
    // 払う要求は 1 回だけ（署名器が署名した後にだけ）。
    if (paidSent || !input.signer.state().signed) throw new BuyerRefusal("second_paid_request");
    paidSent = true;
    paid = await inner(req, { signal: input.signal, redirect: "error" });
    return paid;
  };
  const client = x402Client.fromConfig({ schemes: [{ network: `eip155:${String(input.scope.chain)}`, client: new ExactEvmScheme(input.signer.signer as never) }] });
  let failed = false;
  try {
    // 門は、買い手の要求の出どころの header を求める（後ろの入口は proxy の後ろの形）。値は文書用のアドレス。
    await wrapFetchWithPayment(checking, client)(input.url, { method: "GET", headers: { "x-forwarded-for": "198.51.100.7" } });
  } catch {
    failed = true;
  }
  refused ??= input.signer.state().refused;
  const base = { unpaidSent, paidSent, refused, failed: failed && refused === undefined };
  if (paid === undefined) return { ...base, paidStatus: undefined, paymentId: undefined, receiptSuccess: undefined, receiptNetwork: undefined, receiptTx: undefined, receiptPayer: undefined, invalid: [], issued: undefined };
  const receipt = decodedHeaderOf(paid.headers.get("payment-response"));
  // 欄ごとに、決まった形だけを通す。違う形（無い欄を含む）は、符号を残して値を捨てる。領収そのものが無い答え（200 でない答えなど）は、符号を残さない。
  const invalid: string[] = [];
  const checked = (present: boolean, value: string, code: string): string | undefined => {
    if (!value.startsWith("invalid_")) return value;
    if (present) invalid.push(code);
    return undefined;
  };
  let body: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = await paid.clone().json();
    body = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    body = undefined;
  }
  const header = body?.["header"] as { name?: unknown; value?: unknown } | undefined;
  const upstream = body?.["upstream"] as { url?: unknown; method?: unknown } | undefined;
  let issued: BuyerPayResult["issued"];
  if (paid.status === 200 && header !== undefined && typeof header.name === "string" && typeof header.value === "string") {
    const credential = credentialOf(header.value, input.scope, input.usdc);
    const problem = header.name !== "PAYMENT-SIGNATURE" ? "header_name" : upstream?.url !== upstreamUrlOf(input.scope) || upstream?.method !== "GET" ? "url" : credential.problem;
    issued = { header: { name: header.name, value: header.value }, headerSha256: createHash("sha256").update(header.value).digest("hex"), credential: credential.authorization, credentialProblem: problem };
  }
  const paymentId = checked(body !== undefined && body["paymentId"] !== undefined, fieldOf.paymentId(body?.["paymentId"]), "payment_id_invalid");
  const has = receipt !== undefined;
  let receiptSuccess: boolean | undefined;
  if (has) {
    if (typeof receipt["success"] === "boolean") receiptSuccess = receipt["success"];
    else invalid.push("receipt_success_invalid");
  }
  const receiptNetwork = checked(has, fieldOf.network(receipt?.["network"]), "receipt_network_invalid");
  const receiptTx = checked(has, fieldOf.hash(receipt?.["transaction"]), "receipt_transaction_invalid");
  const receiptPayer = checked(has, fieldOf.address(receipt?.["payer"]), "receipt_payer_invalid");
  return { ...base, paidStatus: paid.status, paymentId, receiptSuccess, receiptNetwork, receiptTx, receiptPayer, invalid, issued };
}

/**
 * 上流の答えを、記録の形にする。領収（`PAYMENT-RESPONSE`）は、4 つの欄が全て決まった形の時だけ残す（払い手は「短い形 + sha256」）。
 * 違えば、領収は残さず、決まった符号だけ（`receiptProblem`）。`presentedSha256` は、発行で受け取った header の値の sha256 の写し
 * （上流に示したことの独立の証明ではない: `PRESENTED_NOTE`）。
 */
export function deliveryOf(answer: { readonly status: number; readonly paymentResponse: string | undefined; readonly body: Uint8Array }, presentedSha256: string): Delivery {
  const base = { status: Number.isInteger(answer.status) && answer.status >= 100 && answer.status <= 599 ? answer.status : 0, presentedSha256, presentedNote: PRESENTED_NOTE, bodySha256: createHash("sha256").update(answer.body).digest("hex"), bodyBytes: answer.body.byteLength };
  const receipt = decodedHeaderOf(answer.paymentResponse);
  if (receipt === undefined) return { ...base, receiptProblem: "receipt_missing" };
  const [network, transaction, payer] = [fieldOf.network(receipt["network"]), fieldOf.hash(receipt["transaction"]), fieldOf.address(receipt["payer"])];
  const problem = typeof receipt["success"] !== "boolean" ? "receipt_success_invalid" : network.startsWith("invalid_") ? "receipt_network_invalid" : transaction.startsWith("invalid_") ? "receipt_transaction_invalid" : payer.startsWith("invalid_") ? "receipt_payer_invalid" : undefined;
  if (problem !== undefined) return { ...base, receiptProblem: problem };
  return { ...base, receipt: { success: receipt["success"] as boolean, network, transaction, payer: partyOf(payer) } };
}
