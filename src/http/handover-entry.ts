/**
 * 上流用の支払いの署名を返す購入（credential handover）の HTTP の口（`docs/credential-handover-design.md` §3・§4 の 8・§5 の冒頭・§7・§8）。
 *
 * - `GET /x402/v1/handover` = 説明の応答（注文も offer も作らない）。
 * - `GET /x402/v1/handover/{pay}/{order}/{target}`: 支払いヘッダが無ければ注文を開き（新しければ 402）、`PAYMENT-SIGNATURE` があれば購入として扱う。
 * - **`PAYMENT-SIGNATURE`／`X-PAYMENT` を持つ要求への応答は、どの場合も 402 にせず、`PAYMENT-REQUIRED` も署名できる offer も付けない。**
 * - 注文の値（`{order}`）・`{target}`・署名の値は、この口が出す記録にも、200（発行済み）以外の本文にも書かない。
 *
 * 認証（Bearer の principal）と振り分けは呼び出し側（`app.ts`）が行う。
 */
import type http from "node:http";

import type {
  HandoverCore,
  HandoverDisclosure,
  HandoverIssuedResult,
  HandoverOpenResult,
  HandoverOrderCreated,
  HandoverOrderInput,
  HandoverPaymentView,
  HandoverPresented,
  HandoverPurchaseResult,
} from "../core/handover-types.js";
import { sourceTagOf } from "../core/orchestrator.js";
import { maySaySettled } from "../core/mainnet-records.js";
import { decodePaymentSignature, standardRequirementsOf, X402_ENTRY_PREFIX } from "./x402-entry.js";
import { HANDOVER_ENTRY_NAME_PATTERN } from "../shared/handover-entry-name.js";

/** この口のパスの 3 つ目の部分（`/x402/v1/handover`）。 */
export const HANDOVER_ENTRY_SEGMENT = "handover";

/** この口のパスか（`app.ts` の振り分けと記録の置き換えで同じ判定を使う）。 */
export function isHandoverEntryPath(segments: readonly string[]): boolean {
  return segments[0] === X402_ENTRY_PREFIX && segments[1] === "v1" && segments[2] === HANDOVER_ENTRY_SEGMENT;
}

/**
 * `{pay}`（入口の名前）の形。どのプロファイルがあるかは core が決める。設定の入口の名前と同じ形
 *（`docs/handover-mpp-upstream-design.md` §3: `usdc-mpp` などの `-` を含む名前を通す）。
 */
const PAY = HANDOVER_ENTRY_NAME_PATTERN;
/** `{order}`: 小文字の hex ちょうど 64 字。 */
const ORDER = /^[0-9a-f]{64}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** `{target}` を復号した上流の URL の上限。 */
export const HANDOVER_TARGET_MAX_BYTES = 2048;
const TARGET_MAX_CHARS = Math.ceil((HANDOVER_TARGET_MAX_BYTES * 4) / 3);
/** 目安の無い一時的な拒否の `Retry-After`。 */
const DEFAULT_RETRY_AFTER_SECONDS = 60;
/** 公開の面へ写してよい理由の語の形（これ以外は落とす）。 */
const SAFE_TOKEN = /^[a-z0-9_]{1,64}$/;

const NOTE_NOT_FORWARDED = "This request did not forward this credential and did not start settlement. This is not a statement that nothing was paid.";
const NOTE_NOT_PROOF = "A refused, failed or unanswered verification or settlement is not proof that nothing was paid. The signed authorization can be used on chain until mayStillSettleUntil.";
const NOTE_ORDER_OPEN = "An order already exists for this order value. To buy again, use a new order value.";

/** 記録に書く固定の語（`redactHandoverPath`）。 */
const REDACTED_PAY = "{pay}";
const REDACTED_ORDER = "{order}";
const REDACTED_TARGET = "{target}";
const REDACTED_EXTRA = "{extra}";

/**
 * 記録に書く前のパスの置き換え（設計 §3、要件 FR-H14）。この口のパスなら `{order}`・`{target}` 以降を固定の語にし、クエリを落とす。
 * この口のパスでなければそのまま返す。
 */
export function redactHandoverPath(path: string): string {
  const mark = path.search(/[?#]/);
  const pathname = mark === -1 ? path : path.slice(0, mark);
  const segments = pathname.split("/").filter((segment) => segment !== "");
  if (!isHandoverEntryPath(segments)) return path;
  const out = segments.slice(0, 3);
  for (let index = 3; index < segments.length; index += 1) {
    if (index === 3) out.push(PAY.test(segments[index]!) ? segments[index]! : REDACTED_PAY);
    else if (index === 4) out.push(REDACTED_ORDER);
    else if (index === 5) out.push(REDACTED_TARGET);
    else {
      out.push(REDACTED_EXTRA);
      break;
    }
  }
  return `/${out.join("/")}${mark === -1 ? "" : "?{query}"}`;
}

/** `{target}`（padding なしの base64url）を上流の URL の文字列に直す。形が満たせなければ `undefined`。URL としての検査は core が行う。 */
export function decodeHandoverTarget(target: string): string | undefined {
  if (target === "" || target.length > TARGET_MAX_CHARS || !BASE64URL.test(target)) return undefined;
  const bytes = Buffer.from(target, "base64url");
  if (bytes.length === 0 || bytes.length > HANDOVER_TARGET_MAX_BYTES) return undefined;
  // 再符号化が入力と一致すること（余りの bit を持つ別の綴りを受けない）。
  if (bytes.toString("base64url") !== target) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** パスの 3 つの部分の形の検査。`not_found` = この口の形でない、`invalid` = 400（何も作らない）。 */
export type HandoverPathParse =
  | { readonly kind: "description" }
  | { readonly kind: "order"; readonly pay: string; readonly order: string; readonly url: string }
  | { readonly kind: "invalid"; readonly error: "invalid_order" | "invalid_target" }
  | { readonly kind: "not_found" };

export function parseHandoverPath(segments: readonly string[]): HandoverPathParse {
  if (!isHandoverEntryPath(segments)) return { kind: "not_found" };
  if (segments.length === 3) return { kind: "description" };
  if (segments.length !== 6) return { kind: "not_found" };
  const pay = segments[3] ?? "";
  const order = segments[4] ?? "";
  if (!PAY.test(pay)) return { kind: "not_found" };
  if (!ORDER.test(order)) return { kind: "invalid", error: "invalid_order" };
  const url = decodeHandoverTarget(segments[5] ?? "");
  if (url === undefined) return { kind: "invalid", error: "invalid_target" };
  return { kind: "order", pay, order, url };
}

export interface HandoverEntryContext {
  readonly core: HandoverCore;
  readonly principalId: string;
  /** 送信元の識別（`app.ts` の `sourceOf`: `x-router-source`、無ければ principal）。この口が `sourceTagOf` で tag に直して core に渡す。 */
  readonly source?: string;
  /** パスの部分（`app.ts` と同じ分け方: `/` で分け、空を除く）。 */
  readonly segments: readonly string[];
  /** 運用者向けの短い記録。この口が渡すのは固定の語だけ（パス・注文の値・署名の値・例外の文を渡さない）。 */
  readonly note?: (message: string) => void;
}

/** HTTP の応答の材料（純粋な写像の結果）。 */
export interface HandoverResponse {
  readonly status: number;
  readonly body: Record<string, unknown>;
  readonly headers?: Record<string, string>;
}

const encodeHeader = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64");
const retryAfter = (ms: number | undefined): Record<string, string> => ({
  "retry-after": String(ms === undefined || !Number.isFinite(ms) ? DEFAULT_RETRY_AFTER_SECONDS : Math.max(1, Math.ceil(ms / 1000))),
});
const NOT_FOUND: HandoverResponse = Object.freeze({ status: 404, body: Object.freeze({ error: "not_found" }) });
const INVALID_PAYMENT: HandoverResponse = Object.freeze({ status: 400, body: Object.freeze({ error: "invalid_payment" }) });

/** 射影の本文（署名の値・注文の値を含まない。core が作った写しをそのまま並べる）。 */
function viewBody(view: HandoverPaymentView): Record<string, unknown> {
  return {
    paymentId: view.paymentId,
    status: view.status,
    ...(view.terminalReason === undefined ? {} : { terminalReason: view.terminalReason }),
    ...(view.handover === undefined ? {} : { handover: view.handover }),
    legs: view.legs,
    ...(view.sourceDisclosure === undefined ? {} : { sourceDisclosure: view.sourceDisclosure }),
    ...(view.source === undefined ? {} : { source: view.source }),
    ...(view.mayStillSettleUntil === undefined ? {} : { mayStillSettleUntil: view.mayStillSettleUntil }),
  };
}

/** 射影のある応答のヘッダ: 購入の識別子と、受信が成立していれば `PAYMENT-RESPONSE`（標準入口と同じ符号化）。 */
function viewHeaders(view: HandoverPaymentView): Record<string, string> {
  const source = view.source;
  // 印のある journal の注文: 成功の `PAYMENT-RESPONSE` は、記録 §6 の表が「決済済みと言ってよい」とする時だけ（core の写しと同じ 1 つの関数で、ここでも確かめる）。
  const maySay = view.sourceDisclosure === undefined || maySaySettled(view.sourceDisclosure);
  return {
    "x-router-payment-id": view.paymentId,
    ...(source === undefined || source.txRef === "" || !maySay
      ? {}
      : { "payment-response": encodeHeader({ success: true, transaction: source.txRef, network: source.network, ...(source.payer === undefined ? {} : { payer: source.payer }) }) }),
  };
}

/**
 * 和の中で、入口ごとに返金の扱いが違うときだけ足す文（上流が MPP の入口と、手作業の返金を案内する x402 の入口が同じ配備にある）。
 * 和だけを読んだ client が、手作業の返金の文を MPP の入口にも当てはめないようにする（`docs/handover-mpp-upstream-design.md` §7、レビュー R-i M4）。
 */
export const HANDOVER_REFUND_SCOPE_DISCLOSURE: HandoverDisclosure = Object.freeze({
  id: "refund_terms_differ_by_entry",
  text: "Refund terms differ by entry: read the disclosures of the profile you pay through. The manual refund applies only to entries whose profile lists it; entries whose upstream is MPP do not refund.",
});

/**
 * 説明の応答に載せる開示の全項（プロファイルごとの項の和。`id` で 1 つにまとめる）。
 * 手作業の返金の文と、MPP の入口の「返金は無い」の両方が和に入るときだけ、先頭に入口ごとの違いの文を足す（それ以外の和は今までと同じ）。
 */
export function allHandoverDisclosuresOf(profiles: readonly { readonly disclosures: readonly HandoverDisclosure[] }[]): HandoverDisclosure[] {
  const seen = new Set<string>();
  const out: HandoverDisclosure[] = [];
  for (const profile of profiles) {
    for (const disclosure of profile.disclosures) {
      if (seen.has(disclosure.id)) continue;
      seen.add(disclosure.id);
      out.push(disclosure);
    }
  }
  if (seen.has("refund_manual_only_if_no_credential_usable") && seen.has("no_refund_mpp")) out.unshift(HANDOVER_REFUND_SCOPE_DISCLOSURE);
  return out;
}

/** 新しい注文の 402（設計 §4 の 8）。`accepts[0]` は requirements の 8 項目だけ。 */
export function handoverPaymentRequiredOf(created: HandoverOrderCreated): Record<string, unknown> {
  return {
    x402Version: 2,
    error: "payment_required",
    resource: { url: created.resourceUrl, description: `credential handover (${created.pay})`, mimeType: "application/json" },
    accepts: [standardRequirementsOf(created.offer)],
    extensions: {
      subethaRouter: {
        disclosures: created.disclosures,
        deadlines: created.deadlines,
        upstream: { url: created.upstream.url, method: created.upstream.method },
        pricing: created.pricing,
      },
    },
  };
}

function issuedResponse(result: HandoverIssuedResult): HandoverResponse {
  return {
    status: 200,
    body: {
      paymentId: result.paymentId,
      status: "credential_issued",
      upstream: { url: result.upstream.url, method: result.upstream.method },
      header: { name: result.header.name, value: result.header.value },
      expiresAt: result.expiresAt,
      disclosures: result.disclosures,
      ...(result.view.handover === undefined ? {} : { handover: result.view.handover }),
    },
    headers: viewHeaders(result.view),
  };
}

/**
 * core の結果 → HTTP の応答（設計 §4・§7 の表）。`open`・`purchase`・`retrieve` の結果の全ての種類を 1 か所で写す。
 * 402 になるのは `created` だけで、`created` は支払いヘッダの無い `open` の結果にしか無い。
 */
export function handoverResponseOf(result: HandoverOpenResult | HandoverPurchaseResult): HandoverResponse {
  switch (result.kind) {
    case "created": {
      const required = handoverPaymentRequiredOf(result);
      return { status: 402, body: required, headers: { "payment-required": encodeHeader(required) } };
    }
    case "issued":
      return issuedResponse(result);
    case "handover_credential_expired":
      return { status: 410, body: { error: "handover_credential_expired", ...viewBody(result.view) }, headers: viewHeaders(result.view) };
    case "handover_credential_unavailable":
      return { status: 409, body: { error: "handover_credential_unavailable", ...viewBody(result.view) }, headers: viewHeaders(result.view) };
    case "paid_no_credential":
      return { status: 409, body: { error: "paid_no_credential", disclosures: result.disclosures, ...viewBody(result.view) }, headers: viewHeaders(result.view) };
    case "payment_unresolved":
      return { status: 409, body: { error: "payment_unresolved", note: NOTE_NOT_PROOF, disclosures: result.disclosures, ...viewBody(result.view) }, headers: viewHeaders(result.view) };
    case "payment_not_completed":
      return {
        status: 409,
        body: {
          error: "payment_not_completed",
          note: NOTE_NOT_PROOF,
          ...(result.reason !== undefined && SAFE_TOKEN.test(result.reason) ? { code: result.reason } : {}),
          disclosures: result.disclosures,
          ...viewBody(result.view),
        },
        headers: viewHeaders(result.view),
      };
    case "order_open":
      return { status: 409, body: { error: "order_open", note: NOTE_ORDER_OPEN } };
    case "order_mismatch":
      return { status: 409, body: { error: "order_mismatch" } };
    case "not_found":
    case "unknown_pay":
      return NOT_FOUND;
    case "payment_not_accepted":
      return {
        status: 409,
        body: {
          error: "payment_not_accepted",
          note: NOTE_NOT_FORWARDED,
          reason: result.reason,
          ...(result.paymentId === undefined ? {} : { paymentId: result.paymentId }),
          ...(result.presentedValidBefore === undefined ? {} : { presentedValidBefore: result.presentedValidBefore }),
          disclosures: result.disclosures,
        },
        ...(result.paymentId === undefined ? {} : { headers: { "x-router-payment-id": result.paymentId } }),
      };
    case "credential_conflict":
      return { status: 409, body: { error: "credential_conflict", note: NOTE_NOT_FORWARDED, ...viewBody(result.view) }, headers: viewHeaders(result.view) };
    case "invalid_order":
      return { status: 400, body: { error: "invalid_order" } };
    case "invalid_upstream_url":
      // 理由は固定の語の形だけを写す（URL の断片を本文に出さない）。
      return { status: 400, body: { error: "invalid_upstream_url", ...(SAFE_TOKEN.test(result.reason) ? { reason: result.reason } : {}) } };
    case "rate_limited":
      return { status: 429, body: { error: "rate_limited", reason: result.reason }, headers: retryAfter(result.retryAfterMs) };
    case "handover_capacity":
      return { status: 503, body: { error: "handover_capacity", reason: result.reason }, headers: retryAfter(undefined) };
    case "handover_unavailable":
      return { status: 503, body: { error: "handover_unavailable", reason: result.reason }, headers: retryAfter(undefined) };
    case "upstream_failed":
      return { status: 502, body: { error: "upstream_failed", reason: result.reason } };
    case "over_limit":
      return { status: 503, body: { error: "over_limit", reason: result.reason }, headers: retryAfter(undefined) };
    case "source_offer_unavailable":
    case "source_offer_refused":
      return { status: 503, body: { error: result.kind, ...(result.reason === undefined ? {} : { reason: result.reason }) }, headers: retryAfter(result.retryAfterMs) };
    case "source_terms_mismatch":
      return { status: 503, body: { error: "source_terms_mismatch" }, headers: retryAfter(undefined) };
    case "order_too_large":
      return { status: 503, body: { error: "order_too_large" } };
    default: {
      // 種類が増えたらここで型検査が落ちる。
      const unreachable: never = result;
      void unreachable;
      return { status: 500, body: { error: "internal_error" } };
    }
  }
}

/** 支払いヘッダを持つ要求への応答から challenge を必ず外す（写像が誤っても 402・`PAYMENT-REQUIRED`・`accepts` を出さない）。 */
export function withoutChallenge(mapped: HandoverResponse): HandoverResponse {
  const hasHeader = mapped.headers !== undefined && Object.keys(mapped.headers).some((name) => name.toLowerCase() === "payment-required");
  if (mapped.status !== 402 && !hasHeader && !("accepts" in mapped.body)) return mapped;
  return { status: 500, body: { error: "internal_error" } };
}

function send(response: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body ?? null);
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text), ...headers, "cache-control": "no-store" });
  response.end(text);
}

/** 生のヘッダーから名前（大小無視）の値を全て取る（重複を数えるため）。 */
function rawValuesOf(request: http.IncomingMessage, name: string): string[] {
  const out: string[] = [];
  const raw = request.rawHeaders;
  for (let index = 0; index + 1 < raw.length; index += 2) {
    if (raw[index]!.toLowerCase() === name) out.push(raw[index + 1]!);
  }
  return out;
}

export async function handleHandoverEntry(request: http.IncomingMessage, response: http.ServerResponse, context: HandoverEntryContext): Promise<void> {
  const reply = (mapped: HandoverResponse): void => send(response, mapped.status, mapped.body, mapped.headers);
  const parsed = parseHandoverPath(context.segments);
  // 形の違うパスは、どれも同じ固定の 404。
  if (parsed.kind === "not_found") return reply(NOT_FOUND);
  if (request.method !== "GET") return send(response, 405, { error: "method_not_allowed" }, { allow: "GET" });

  const signatures = rawValuesOf(request, "payment-signature");
  const legacy = rawValuesOf(request, "x-payment");
  const paymentPresent = signatures.length > 0 || legacy.length > 0;

  try {
    if (parsed.kind === "description") {
      // 説明の応答は支払いを受けない（支払いヘッダがあれば、何も作らずに拒む）。
      if (paymentPresent) return reply(INVALID_PAYMENT);
      const description = context.core.describe();
      return send(response, 200, { ...description, disclosures: allHandoverDisclosuresOf(description.profiles) });
    }
    // v1 のヘッダー・重複は、何も作らずに拒む（402 にしない）。形の検査より先に見て、どの形でも challenge を返さない。
    if (legacy.length > 0 || signatures.length > 1) return reply(INVALID_PAYMENT);
    if (parsed.kind === "invalid") return send(response, 400, { error: parsed.error });

    const order: HandoverOrderInput = { principalId: context.principalId, pay: parsed.pay, order: parsed.order, url: parsed.url };
    const sourceTag = context.source === undefined ? {} : { sourceTag: sourceTagOf(context.source) };

    if (signatures.length === 0) {
      return reply(handoverResponseOf(await context.core.open({ ...order, ...sourceTag })));
    }

    const presented: HandoverPresented | undefined = decodePaymentSignature(signatures[0] ?? "");
    if (presented === undefined) return reply(INVALID_PAYMENT);
    return reply(withoutChallenge(handoverResponseOf(await context.core.purchase({ ...order, ...sourceTag, presented }))));
  } catch {
    // 例外の文は記録にも本文にも出さない（パスや値が混じり得る）。
    context.note?.("handover entry: internal error");
    if (response.headersSent) {
      response.destroy();
      return;
    }
    return send(response, 500, { error: "internal_error" });
  }
}
