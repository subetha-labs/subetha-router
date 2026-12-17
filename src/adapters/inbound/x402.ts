/**
 * 受信レール: **x402（`exact` / EIP-3009）**。Router が **payee** として自分で requirements を発行し、
 * payer の credential を実 facilitator で verify → settle する（設計 §3）。
 *
 * SubEtha 受信との違い:
 * - SubEtha は facilitator から challenge を取得して `payTo` を得るが、
 *   **x402 では Router が payee なので自分で発行する**（`payTo` は構成値）。
 * - 標準の x402 クライアントは `accepted` に `resource` / `extensions` を付けるため、
 *   **トップレベルの未知キーは束縛対象外**にする。ただし **`extra` の未知キーは拒否**する
 *   （`exact` では `extra.name` / `extra.version` が EIP-712 domain を決めるため、
 *   ここを緩めると payer が署名ドメインを差し込める）。
 *
 * **facilitator へ送る `paymentRequirements` は必ず Router 発行の offer から組む。**
 * `credential.accepted` は絶対に送らない（送ると payer が requirements を差し替えられる）。
 *
 * facilitator は想定外の形に対して 500 と内部例外文字列を返すことがあるため、
 * **`isValid` 以外のフィールド（`invalidMessage` / `error`）は読まない・転送しない。**
 * 例外は運用者だけが読む診断の記録（`diagnostics` があるときだけ。タスク R-3）: `invalidReason`・`errorReason` の値を Router の表で分類した
 * token だけを残す（`invalidMessage`・`errorMessage`・`error` は読まない。結果と応答には何も足さない）。
 */

import { randomBytes } from "node:crypto";

import type { GuardedTransport, TransportContext } from "../../net/guarded-fetch.js";
import type {
  CreateOfferRequest,
  InboundOffer,
  InboundProfileReply,
  InboundRail,
  PaymentCredential,
  PreflightResult,
  SellerProofCapability,
  SellerProofPurpose,
  SettleResult,
  InboundCallContext,
} from "../../ports/inbound.js";
import { readBoundedBody } from "../../net/bounded-body.js";
import type { DiagnosticsSink } from "../../shared/diagnostics.js";
import { eip3009AuthorizationOf, eip3009LocallySigned, eip3009PayerOf } from "../../shared/eip3009.js";
import { emitInboundRoundTrip, inboundDiagnosticsOn, verifyResponseClassOf, withInboundDiagScope, type SettleResponseClass } from "./inbound-diagnostics.js";
import { bodyHashOf } from "./seller-proof.js";

/** kind `circle` の facilitator の応答の上限（バイト）。verify・settle の JSON は数百バイト。 */
export const CIRCLE_RESPONSE_MAX_BYTES = 64 * 1024;

/** facilitator の種類（multirail 設計 §2・§4）。`x402` は既存の挙動そのまま、`circle` は Circle の Facilitator Service。 */
export type X402FacilitatorKind = "x402" | "circle";
/** Circle の settle の wire の `maxTimeoutSeconds`（facilitator が settle を待つ窓）の既定。設計 §4.1。 */
export const CIRCLE_DEFAULT_WIRE_TIMEOUT_SECONDS = 30;
/** kind `circle` の offer の有効期間の既定（秒）。承認の時間を賄う。 */
export const CIRCLE_DEFAULT_OFFER_SECONDS = 120;
/** EVM の tx hash。Circle の settle の `transaction` はこの形でなければ `settled` にしない（設計 §6）。 */
const EVM_TX_HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/;

/** x402 の EIP-3009 経路。ほかの scheme は扱わない（fail closed）。 */
export const X402_INBOUND_SCHEME = "exact";

const NONCE_PATTERN = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const EVM_NETWORK_PATTERN = /^eip155:([1-9][0-9]{0,15})$/;

/** 署名を返す購入の口の offer の印（`docs/credential-handover-design.md` §5.2）。 */
export const X402_HANDOVER_ENTRY = "handover";

/**
 * Router が発行する `extra` のキー。**これ以外が `accepted.extra` にあれば拒否する。**
 *
 * `name` / `version` は **EIP-712 domain**（`exact` では facilitator がこれを見て
 * 署名ドメインを再構成する。欠けると `invalid_exact_evm_missing_eip712_domain` になる。親が実測）。
 * **Router が発行する**ので payer が差し込む余地は無く、ここに含めても攻撃面は増えない
 * （payer 側の値は完全一致検査で Router 発行値と一致しなければ拒否される）。
 */
const ISSUED_EXTRA_KEYS = [
  "name",
  "version",
  "challengeNonce",
  "expiresAt",
  "routeBinding",
  // 資金移動タイミングの申告。**allowlist に入れないと**、正直な payer が
  // 発行 offer をそのまま写しただけで `offer_mismatch` になる（`:183-186` の未知キー検査）。
  "fundsMoveOnCredential",
] as const;

/** kind `circle` の発行 extra（Circle の要求 `assetTransferMethod: "eip3009"` を足す。設計 §4.1）。 */
const CIRCLE_ISSUED_EXTRA_KEYS = [...ISSUED_EXTRA_KEYS, "assetTransferMethod"] as const;

export interface X402InboundOptions {
  /** facilitator の種類。既定 `x402`（既存の挙動）。`circle` は `sellerProof` が必須。 */
  readonly kind?: X402FacilitatorKind;
  /** kind `circle` の売り手証明の能力（設計 §3）。 */
  readonly sellerProof?: SellerProofCapability;
  /**
   * offer の有効期間（秒。`extra.expiresAt`、承認期限）。kind `x402` の既定は `maxTimeoutSeconds` と同じ（今までどおり）、
   * kind `circle` の既定は 120。
   */
  readonly offerSeconds?: number;
  /**
   * 運用者向けの診断（固定の code だけ。値は渡さない）。kind `circle` で facilitator が `403 registration_required`
   * （鍵なし trial の枠切れ）を返したときに `facilitator_trial_exhausted`。自動では何もしない。
   */
  readonly onDiagnostic?: (code: "facilitator_trial_exhausted") => void;
  /** 受信 facilitator の base URL（`ROUTER_X402_INBOUND_FACILITATOR_URL`）。 */
  readonly facilitatorUrl: string;
  /** facilitator へ出る全要求が通る transport（SSRF 防御 A。必須）。 */
  readonly transport: GuardedTransport;
  /** Router 自身の受取先。構成の `source.payTo`。 */
  readonly payTo: string;
  /**
   * wire の `maxTimeoutSeconds`（requirements に載る、facilitator が settle を待つ窓）。kind `x402` では offer の有効期間も兼ねる（既存の挙動）。
   * kind `circle` の既定は 30（Circle が待つ窓。settle の HTTP 期限はこれ＋10 秒）。
   */
  readonly maxTimeoutSeconds?: number;
  /**
   * 受信資産の EIP-712 domain（`exact` の署名に必要）。
   * facilitator はこれを `requirements.extra` から読む。既定は USDC の値。
   */
  readonly assetDomain?: { readonly name: string; readonly version: string };
  readonly timeoutMs?: number;
  /**
   * **署名を quote に束縛する**（動的購入のプロファイル用。設計 `docs/dynamic-upstream-design.md` §4）。
   * 有効にすると、preflight が EIP-3009 の `authorization` について次を要求する:
   * `nonce === offer.extra.challengeNonce`、`to === offer.payTo`、`value === offer.amount`、`validBefore <= offer.extra.expiresAt`。
   *
   * 署名は `nonce` を含むので、ある quote のために作った署名は、`challengeNonce` の違う別の quote では通らない:
   * そのまま持ち込めば preflight が落とし、`nonce` 欄だけ書き換えれば facilitator の署名検証が落とす。
   * **既定は無効**（静的 route は、乱数の nonce を使う標準のクライアントを従来どおり受け付ける）。
   */
  readonly bindAuthorizationNonce?: boolean;
  /**
   * 署名を返す購入の口の実体（`docs/credential-handover-design.md` §5.2）。指定すると:
   * - `createOffer` は印 `entry: "handover"` の要求だけを受け、`extra.entry` に写す（印の無い要求は投げる）。
   * - `preflight` は印の無い offer を断る。印のある offer は `payload.challengeNonce` を要らず、nonce は任意で、
   *   EIP-3009 の 6 項目と署名の形、`to`・`value`・`validAfter`・`validBefore` を手元で検査する。
   * - `checkSignature`（手元の署名の検査）を持つ。
   * 指定しない実体は印の付いた offer を作らず、受けない。`bindAuthorizationNonce` とは併用できない。
   */
  readonly requireEntry?: typeof X402_HANDOVER_ENTRY;
  /**
   * 運用者だけが読む診断の記録（設計 `docs/rejection-reasons-design.md` §4.2、タスク R-3）。verify・settle の結果を作った後に固定の欄を 1 回 push する。
   * 無ければ（既定）今までと 1 つも変わらない。結果・要求・journal は sink の有無で変わらない。
   */
  readonly diagnostics?: DiagnosticsSink;
  /**
   * 自前の facilitator の応答の決まり（版 1。`docs/mainnet-public-i1-design.md` §5.4）の口（`InboundRail.profile`）を持たせる。`requireEntry` と kind `x402` の
   * 時だけ受ける。`facilitatorUrl` は origin だけ（path・query・userinfo なし）。
   * - `bearerToken`: verify と settle の要求にだけ `authorization: Bearer` で付ける。付けるのは、送る URL の origin が `facilitatorUrl` の origin と同じで、
   *   path が `/verify`・`/settle` の時だけ（リダイレクトは追わない）。ほかの要求・診断・例外・戻り値には出さない。
   * - `verifyTimeoutMs`・`settleTimeoutMs`: 通信の期限（settle は facilitator の期限 + 通信の余裕）。
   * 応答の本文は上限つきで読み、読み方は core（`src/shared/facilitator-profile.ts`）。
   */
  readonly profile?: { readonly bearerToken: string; readonly verifyTimeoutMs: number; readonly settleTimeoutMs: number };
}

/** 自前の facilitator の応答の本文の上限（bytes）。超えれば本文なし（表では形の崩れ）。 */
export const PROFILE_RESPONSE_MAX_BYTES = 16 * 1024;

/**
 * JSON の本文（`JSON.parse` が受けた文字列だけを渡すこと）のどこかの object に、同じ名前の欄が 2 つ以上あるか。名前は解いた値で比べる
 * （`"a"` と `"a"` は同じ）。外の依存を足さない小さな走査: 文字列の外の `{`・`[`・`}`・`]`・`,`・`:` だけを見る。
 */
export function jsonHasDuplicateKeys(text: string): boolean {
  const stack: (Set<string> | undefined)[] = [];
  let expectKey = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      const keys = stack.at(-1);
      if (expectKey && keys !== undefined) {
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (keys.has(key)) return true;
        keys.add(key);
        expectKey = false;
      }
      i = j + 1;
      continue;
    }
    if (c === "{") {
      stack.push(new Set());
      expectKey = true;
    } else if (c === "[") {
      stack.push(undefined);
      expectKey = false;
    } else if (c === "}" || c === "]") {
      stack.pop();
      expectKey = false;
    } else if (c === ",") {
      expectKey = stack.at(-1) !== undefined;
    }
    i += 1;
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** verify（と kind `x402` の settle）の HTTP の期限の既定。drain の上限の試験（タスク R-0）が読む。 */
export const X402_INBOUND_DEFAULT_TIMEOUT_MS = 10_000;

export function createX402Inbound(options: X402InboundOptions): InboundRail {
  const base = options.facilitatorUrl.replace(/\/$/, "");
  const transport = options.transport;
  const kind: X402FacilitatorKind = options.kind ?? "x402";
  const sellerProof = options.sellerProof;
  if (kind === "circle" && sellerProof === undefined) {
    throw new Error("x402 inbound: kind \"circle\" requires a seller proof capability");
  }
  // 時間の 3 つ（設計 §4.1・§4.4）: offer の有効期間、wire の maxTimeoutSeconds、HTTP の期限。
  // kind `x402` は 3 つとも今までどおり（有効期間 = wire、HTTP は verify・settle とも timeoutMs）。
  const maxTimeoutSeconds = options.maxTimeoutSeconds ?? (kind === "circle" ? CIRCLE_DEFAULT_WIRE_TIMEOUT_SECONDS : 120);
  const offerSeconds = options.offerSeconds ?? (kind === "circle" ? CIRCLE_DEFAULT_OFFER_SECONDS : maxTimeoutSeconds);
  const assetDomain = options.assetDomain ?? { name: "USDC", version: "2" };
  const timeoutMs = options.timeoutMs ?? X402_INBOUND_DEFAULT_TIMEOUT_MS;
  const settleTimeoutMs = kind === "circle" ? (maxTimeoutSeconds + 10) * 1000 : timeoutMs;
  const issuedExtraKeys: readonly string[] = kind === "circle" ? CIRCLE_ISSUED_EXTRA_KEYS : ISSUED_EXTRA_KEYS;
  const diagnostics = options.diagnostics;
  const diagOn = inboundDiagnosticsOn(diagnostics);
  const requireEntry = options.requireEntry;
  if (requireEntry !== undefined && requireEntry !== X402_HANDOVER_ENTRY) {
    throw new Error("x402 inbound: unsupported requireEntry");
  }
  if (requireEntry !== undefined && options.bindAuthorizationNonce === true) {
    throw new Error("x402 inbound: requireEntry cannot be combined with bindAuthorizationNonce");
  }
  /** 印のある offer の写しに許す `extra` の鍵（発行分 + `entry`）。 */
  const markedExtraKeys: readonly string[] = [...issuedExtraKeys, "entry"];
  // 応答の決まりの口（版 1）: token を付けてよい origin は、組み立ての時に 1 度だけ決める。
  const profileOptions = options.profile;
  let tokenOrigin: string | undefined;
  if (profileOptions !== undefined) {
    if (requireEntry === undefined || kind !== "x402") throw new Error("x402 inbound: profile requires requireEntry and kind x402");
    const token: unknown = profileOptions.bearerToken;
    if (typeof token !== "string" || token === "" || !/^[\x21-\x7e]+$/.test(token)) throw new Error("x402 inbound: profile requires a bearer token");
    const timeouts = [profileOptions.verifyTimeoutMs, profileOptions.settleTimeoutMs];
    if (!timeouts.every((value) => Number.isSafeInteger(value) && value > 0)) throw new Error("x402 inbound: profile timeouts must be positive integers");
    let parsed: URL | undefined;
    try {
      parsed = new URL(options.facilitatorUrl);
    } catch {
      parsed = undefined;
    }
    if (parsed === undefined || parsed.origin === "null" || options.facilitatorUrl.replace(/\/$/, "") !== parsed.origin) throw new Error("x402 inbound: profile requires the facilitator URL to be an origin");
    tokenOrigin = parsed.origin;
  }

  /**
   * 応答の決まりの口の 1 回きりの POST（版 1）。宛先は組み立ての時に決めた origin の `/verify`・`/settle` だけで、token はこの 2 つにだけ付ける
   * （ほかの要求の `post` は token を持たない）。応答が無い（接続・期限・本文の読み取りの失敗）は `undefined`。投げない。token は戻り値・例外に出さない。
   */
  async function profilePost(path: "/verify" | "/settle", offer: InboundOffer, credential: PaymentCredential, context: InboundCallContext | undefined): Promise<InboundProfileReply | undefined> {
    if (profileOptions === undefined || tokenOrigin === undefined) return undefined;
    // 宛先は、組み立ての時に確かめた origin と固定の path だけから作る（token を付けてよい宛先が構造で決まる）。
    const url = `${tokenOrigin}${path}`;
    const requestText = JSON.stringify({ x402Version: 2, paymentPayload: payloadOf(offer, credential), paymentRequirements: requirementsOf(offer) });
    const transportContext: TransportContext = { routeId: context?.routeId ?? "-", operation: path === "/verify" ? "facilitator_verify" : "facilitator_settle" };
    const deadlineMs = path === "/verify" ? profileOptions.verifyTimeoutMs : profileOptions.settleTimeoutMs;
    let response: Response;
    try {
      response = await transport.fetch(
        url,
        { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${profileOptions.bearerToken}` }, body: requestText, redirect: "error", signal: AbortSignal.timeout(deadlineMs) },
        transportContext,
      );
    } catch {
      return undefined;
    }
    let read: Awaited<ReturnType<typeof readBoundedBody>>;
    try {
      read = await readBoundedBody(response, PROFILE_RESPONSE_MAX_BYTES);
    } catch {
      // 本文の読み取りの失敗（接続の切断・期限）は「応答が無い」。
      return undefined;
    }
    // 上限を超えた・UTF-8 でない・JSON でない本文、どこかの深さに同じ名前の欄が 2 つある本文は、本文なし（表では形の崩れ: verify は使えない、
    // settle は不明）。`JSON.parse` は後の欄を黙って採るので、食い違う答え（`success` が 2 つ など）を表に渡さない。
    let body: unknown;
    try {
      const text = read.ok ? new TextDecoder("utf-8", { fatal: true }).decode(read.bytes) : undefined;
      const parsed: unknown = text === undefined ? undefined : JSON.parse(text);
      body = text === undefined || jsonHasDuplicateKeys(text) ? undefined : parsed;
    } catch {
      body = undefined;
    }
    return { status: response.status, body };
  }

  /**
   * 手元の `to` の検査（設計 credential-handover §5.3、要件 SR-H2 の例外）: `payload.authorization` が object なら、その `to` は address の形で
   * offer の受取先と一致しなければならない。`authorization` を持たない payload（Permit2 など）はここでは見ない（今までどおり）。
   */
  function authorizationToMatches(offer: InboundOffer, credential: PaymentCredential): boolean {
    const authorization = credential.payload["authorization"];
    if (!isRecord(authorization)) return true;
    const to = authorization["to"];
    return typeof to === "string" && ADDRESS_PATTERN.test(to) && to.toLowerCase() === offer.payTo.toLowerCase();
  }

  /**
   * 自動リトライをしない 1 回きりの POST。リダイレクトは追わない。
   * `requestText` は呼び出し側が**1 度だけ直列化した文字列**で、売り手証明はその bytes の hash に束縛されている（設計 §4.2）。
   * kind `circle` は応答の本文を上限つきで読む（超えれば JSON 無しとして扱う）。kind `x402` は今までどおり。
   */
  async function post(
    path: string,
    requestText: string,
    context: TransportContext,
    deadlineMs: number,
    proof: string | undefined,
  ): Promise<{ status: number; json: unknown; elapsedMs: number | undefined }> {
    // 診断の経過（fetch の前から本文を読み終えるまで）。無効なら時刻を読まない。
    const startedAt = diagOn ? performance.now() : 0;
    const response = await transport.fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(proof === undefined ? {} : { "facilitator-seller-proof": proof }) },
      body: requestText,
      redirect: "error",
      signal: AbortSignal.timeout(deadlineMs),
    }, context);
    let text: string;
    try {
      if (kind === "circle") {
        const read = await readBoundedBody(response, CIRCLE_RESPONSE_MAX_BYTES);
        text = read.ok ? new TextDecoder("utf-8", { fatal: false }).decode(read.bytes) : "";
      } else {
        text = await response.text();
      }
    } catch (error) {
      // body の読み取り（headers 後）の失敗は adapter が報告する（設計 A §3.3-7）。
      transport.report(error, context);
      throw error;
    }
    const elapsedMs = diagOn ? Math.max(0, performance.now() - startedAt) : undefined;
    let json: unknown;
    try {
      json = text === "" ? undefined : JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { status: response.status, json, elapsedMs };
  }

  /**
   * kind `circle` の売り手証明。要求本体の bytes の hash を能力に渡す。能力が拒めば `undefined` を返し、呼び出し側は**要求を出さない**。
   * kind `x402` では常に `undefined`（header 無し）。
   */
  async function proofFor(purpose: SellerProofPurpose, requestText: string): Promise<{ ok: true; proof: string | undefined } | { ok: false }> {
    if (kind !== "circle" || sellerProof === undefined) return { ok: true, proof: undefined };
    try {
      return { ok: true, proof: await sellerProof.proofFor(purpose, bodyHashOf(requestText)) };
    } catch {
      return { ok: false };
    }
  }

  /**
   * facilitator へ送る requirements。**Router 発行の offer からのみ組む。**
   * `credential.accepted` は使わない。
   */
  function requirementsOf(offer: InboundOffer): unknown {
    return {
      scheme: offer.scheme,
      network: offer.network,
      asset: offer.asset,
      amount: offer.amount,
      payTo: offer.payTo,
      maxTimeoutSeconds: offer.maxTimeoutSeconds,
      extra: offer.extra,
    };
  }

  /**
   * 実 facilitator は `paymentPayload` のトップレベルに `scheme` / `network` が無いと
   * 内部例外で 500 を返す（親が実測）。`PaymentCredential` 型は変えずにここで補う。
   */
  /**
   * 送る payload（`payloadOf` の写し）の authorization `nonce`（bytes32、小文字）。credential のオブジェクトは読み直さない（getter が読むたびに違う値を
   * 返し得る。直列化に使った写しが権威）。形が違えば `undefined`（core が fail closed にする）。
   */
  function authorizationNonceOf(sentPayload: unknown): string | undefined {
    const payload = isRecord(sentPayload) ? sentPayload["payload"] : undefined;
    const authorization = isRecord(payload) ? payload["authorization"] : undefined;
    const nonce = isRecord(authorization) ? authorization["nonce"] : undefined;
    return typeof nonce === "string" && /^0x[0-9a-fA-F]{64}$/.test(nonce) ? nonce.toLowerCase() : undefined;
  }

  function payloadOf(offer: InboundOffer, credential: PaymentCredential): unknown {
    return {
      x402Version: credential.x402Version,
      scheme: offer.scheme,
      network: offer.network,
      accepted: credential.accepted,
      // 1 回だけ読んだ写し（getter を 2 度呼ばない。送る bytes と後段（支払いイベントの識別子）が同じ値を見る）。
      payload: isRecord(credential.payload) ? { ...credential.payload } : credential.payload,
    };
  }

  return {
    async createOffer(request: CreateOfferRequest): Promise<InboundOffer> {
      // 印（`handover`）: この口の実体は印のある要求だけ、ほかの実体は印の無い要求だけ（`entry: "x402"` は今までどおり読まない）。
      const marked = request.entry === X402_HANDOVER_ENTRY;
      if (requireEntry !== undefined && !marked) {
        throw new Error("x402 inbound: this instance issues only offers marked for the handover entry");
      }
      if (requireEntry === undefined && marked) {
        throw new Error("x402 inbound: this instance does not issue offers marked for the handover entry");
      }
      // 印のある offer だけ: 呼び出し側の決めた絶対の期限（設計 §4.2）。無ければ今までの計算。
      const markedExpiresAt = marked ? request.expiresAtSeconds : undefined;
      if (markedExpiresAt !== undefined && !(Number.isSafeInteger(markedExpiresAt) && markedExpiresAt > 0)) {
        throw new Error("x402 inbound: expiresAtSeconds is malformed");
      }
      // nonce は CSPRNG。一意性・発行済み性の担保は core 側（quoteId = challengeNonce）。
      const challengeNonce = `0x${randomBytes(32).toString("hex")}`;
      if (!NONCE_PATTERN.test(challengeNonce)) {
        throw new Error("generated challengeNonce is malformed");
      }
      return {
        scheme: X402_INBOUND_SCHEME,
        network: request.network,
        asset: request.asset,
        amount: request.amount,
        payTo: options.payTo,
        maxTimeoutSeconds,
        extra: {
          // EIP-712 domain。facilitator が署名ドメインの再構成に使う。
          name: assetDomain.name,
          version: assetDomain.version,
          challengeNonce,
          expiresAt: markedExpiresAt ?? Math.floor(request.nowMs / 1000) + offerSeconds,
          routeBinding: request.routeBinding,
          // Circle は EIP-3009 の経路を requirements で名指しすることを要求する（設計 §4.1）。
          ...(kind === "circle" ? { assetTransferMethod: "eip3009" } : {}),
          /**
           * **署名だけでは資金が動かない**（EIP-3009）。送金は後段で facilitator が
           * settle するときに起きるので、承認は purchase の前で間に合う。
           */
          fundsMoveOnCredential: false,
          ...(marked ? { entry: X402_HANDOVER_ENTRY } : {}),
        },
      };
    },

    /** **同期**（core は await しない）。journal 生成前の strict preflight。 */
    preflight(offer: InboundOffer, credential: PaymentCredential, nowMs: number): PreflightResult {
      // 印の境界: この口の実体は印 `handover` の offer だけ、ほかの実体は印の無い offer だけ（自分が発行しない形の offer を受けない）。
      const mark = offer.extra["entry"];
      if (requireEntry === undefined ? mark !== undefined : mark !== requireEntry) {
        return { ok: false, reason: "offer_mismatch" };
      }
      if (requireEntry !== undefined) {
        return preflightMarked(offer, credential, nowMs);
      }
      if (credential.payload.challengeNonce !== offer.extra.challengeNonce) {
        return { ok: false, reason: "nonce_mismatch" };
      }
      if (offer.extra.expiresAt * 1000 <= nowMs) {
        return { ok: false, reason: "offer_expired" };
      }
      const accepted = credential.accepted as Partial<InboundOffer> | undefined;
      if (accepted === undefined || accepted.scheme !== X402_INBOUND_SCHEME) {
        // scheme は core が照合しないので、ここで固定値として必ず見る。
        return { ok: false, reason: "credential_mismatch" };
      }
      if (accepted.extra?.routeBinding !== offer.extra.routeBinding) {
        return { ok: false, reason: "route_binding_mismatch" };
      }
      // Router 発行分はすべて一致していなければ通さない。
      if (
        accepted.network !== offer.network ||
        accepted.asset !== offer.asset ||
        accepted.amount !== offer.amount ||
        accepted.payTo !== offer.payTo ||
        accepted.maxTimeoutSeconds !== offer.maxTimeoutSeconds
      ) {
        return { ok: false, reason: "offer_mismatch" };
      }
      const acceptedExtra = accepted.extra;
      if (!isRecord(acceptedExtra)) {
        return { ok: false, reason: "offer_mismatch" };
      }
      // `extra` は Router 発行キーのみ。未知キーがあれば拒否する
      // （`exact` では extra が署名ドメインを決めるため、ここを緩めない）。
      for (const key of Object.keys(acceptedExtra)) {
        if (!issuedExtraKeys.includes(key)) {
          return { ok: false, reason: "offer_mismatch" };
        }
      }
      for (const key of issuedExtraKeys) {
        if (acceptedExtra[key] !== offer.extra[key]) {
          return { ok: false, reason: "offer_mismatch" };
        }
      }
      // `accepted` トップレベルの未知キー（`resource` / `extensions` 等）は束縛対象外。
      if (options.bindAuthorizationNonce === true) {
        const authorization = credential.payload["authorization"];
        if (!isRecord(authorization)) {
          return { ok: false, reason: "credential_mismatch" };
        }
        // 署名に入る `nonce` が、この quote の `challengeNonce` であること（大文字小文字は hex として同一視する）。
        const nonce = authorization["nonce"];
        if (typeof nonce !== "string" || nonce.toLowerCase() !== offer.extra.challengeNonce.toLowerCase()) {
          return { ok: false, reason: "nonce_mismatch" };
        }
        const to = authorization["to"];
        const value = authorization["value"];
        const validBefore = authorization["validBefore"];
        if (
          typeof to !== "string" ||
          to.toLowerCase() !== offer.payTo.toLowerCase() ||
          typeof value !== "string" ||
          value !== offer.amount ||
          typeof validBefore !== "string" ||
          !/^[0-9]{1,15}$/.test(validBefore) ||
          Number(validBefore) > offer.extra.expiresAt
        ) {
          return { ok: false, reason: "credential_mismatch" };
        }
      }
      // 束縛の有無に依らない `to` の検査（外への呼び出しの前）。束縛が有効な実体は上で既に見ている（結果の語は今までどおり）。
      if (!authorizationToMatches(offer, credential)) {
        return { ok: false, reason: "offer_mismatch" };
      }
      return { ok: true };
    },

    // 手元の署名の検査（この口の実体だけが持つ。facilitator を呼ばない）。
    ...(requireEntry === undefined ? {} : { checkSignature }),

    // 応答の決まりの口（版 1。指定した時だけ）。
    ...(profileOptions === undefined
      ? {}
      : {
          profile: Object.freeze({
            version: 1 as const,
            verify: (offer: InboundOffer, credential: PaymentCredential, context?: InboundCallContext) => profilePost("/verify", offer, credential, context),
            settle: (offer: InboundOffer, credential: PaymentCredential, context?: InboundCallContext) => profilePost("/settle", offer, credential, context),
          }),
        }),

    async verify(offer: InboundOffer, credential: PaymentCredential, context?: InboundCallContext): Promise<{ isValid: boolean }> {
      // **1 度だけ直列化**し、証明も送信もこの文字列に束縛する（設計 §4.2）。
      const requestText = JSON.stringify({
        x402Version: 2,
        paymentPayload: payloadOf(offer, credential),
        paymentRequirements: requirementsOf(offer),
      });
      // 診断が有効なら、送るこの文字列の参照を段の scope に入れる（設計 §12.6。cid の取り出しは後回しの処理）。
      return withInboundDiagScope(diagnostics, diagOn ? requestText : undefined, async () => {
        const proof = await proofFor("verify", requestText);
        if (!proof.ok) {
          // 証明が作れない: 要求を出さない（接続 0）。
          const refused = { isValid: false };
          if (diagOn) emitInboundRoundTrip(diagnostics, { stage: "source_verify", facilitator: kind, network: offer.network, response: "proof_refused" });
          return refused;
        }
        const { status, json, elapsedMs } = await post("/verify", requestText, { routeId: context?.routeId ?? "-", operation: "facilitator_verify" }, timeoutMs, proof.proof);
        // 検証できないまま settle へ進まない（この時点では課金が起きていない）。
        // `invalidMessage` / `error` は読まない（facilitator の内部実装を転送しない）。診断も `invalidReason` だけ（表で分類）。
        const result = status !== 200 || !isRecord(json) ? { isValid: false } : { isValid: json["isValid"] === true };
        if (diagOn) emitInboundRoundTrip(diagnostics, { stage: "source_verify", facilitator: kind, network: offer.network, response: verifyResponseClassOf(status, json), httpStatus: status, json, elapsedMs });
        return result;
      });
    },

    async settle(offer: InboundOffer, credential: PaymentCredential, context?: InboundCallContext): Promise<SettleResult> {
      // 例外・タイムアウトは呼び出し側（core）が `unknown` として確定する。自動再 settle はしない。
      // credential は写しを作る 1 回だけ読む（支払いイベントの識別子も同じ写しから）。直列化は引数 1 つの JSON.stringify 1 回。
      const paymentPayload = payloadOf(offer, credential);
      const requestText = JSON.stringify({
        x402Version: 2,
        paymentPayload,
        paymentRequirements: requirementsOf(offer),
      });
      return withInboundDiagScope(diagnostics, diagOn ? requestText : undefined, async () => {
        const proof = await proofFor("settle", requestText);
        if (!proof.ok) {
          // 要求を**出す前**の失敗だけが `rejected`（設計 §6）。
          const refused: SettleResult = { outcome: "rejected", reason: "source_rejected" };
          if (diagOn) emitInboundRoundTrip(diagnostics, { stage: "source_settle", facilitator: kind, network: offer.network, response: "proof_refused" });
          return refused;
        }
        const { status, json, elapsedMs } = await post("/settle", requestText, { routeId: context?.routeId ?? "-", operation: "facilitator_settle" }, settleTimeoutMs, proof.proof);
        const outcome = kind === "circle" ? settleOutcomeCircle(offer, status, json) : settleOutcomeX402(offer, status, json);
        // 支払いイベントの識別子（秘匿購入の二重一意性 FR-Z06 (b)）: facilitator に送った payload の authorization `nonce`。結果の決め方は変えない。
        const eventId = authorizationNonceOf(paymentPayload);
        // 返金先（`docs/refund-design.md` §3.1）: facilitator に送って settle が成立した payload の EIP-3009 `from`（引き落とされたアドレスそのもの）。
        // facilitator の応答の `payer` は使わない。読めなければ欄ごと省く。結果の決め方は変えない。
        const payer = eip3009PayerOf(isRecord(paymentPayload) ? paymentPayload["payload"] : undefined);
        const { result, response } =
          outcome.result.outcome === "settled" && (eventId !== undefined || payer !== undefined)
            ? { ...outcome, result: { ...outcome.result, ...(eventId === undefined ? {} : { eventId }), ...(payer === undefined ? {} : { payer }) } }
            : outcome;
        if (diagOn) emitInboundRoundTrip(diagnostics, { stage: "source_settle", facilitator: kind, network: offer.network, response, httpStatus: status, json, elapsedMs });
        return result;
      });
    },
  };

  /**
   * 印 `handover` の offer の preflight（設計 credential-handover §5.1 の 3 (c)、§5.2）。`payload.challengeNonce` は見ない（標準クライアントは持たない）。
   * 署名に入る nonce は買い手のもの。EIP-3009 の形（6 項目 + 署名）は必須で、`authorization` の無い payload は断る。
   */
  function preflightMarked(offer: InboundOffer, credential: PaymentCredential, nowMs: number): PreflightResult {
    if (offer.extra.expiresAt * 1000 <= nowMs) {
      return { ok: false, reason: "offer_expired" };
    }
    const accepted = credential.accepted as Partial<InboundOffer> | undefined;
    if (accepted === undefined || accepted.scheme !== X402_INBOUND_SCHEME) {
      return { ok: false, reason: "credential_mismatch" };
    }
    if (accepted.extra?.routeBinding !== offer.extra.routeBinding) {
      return { ok: false, reason: "route_binding_mismatch" };
    }
    if (
      accepted.network !== offer.network ||
      accepted.asset !== offer.asset ||
      accepted.amount !== offer.amount ||
      accepted.payTo !== offer.payTo ||
      accepted.maxTimeoutSeconds !== offer.maxTimeoutSeconds
    ) {
      return { ok: false, reason: "offer_mismatch" };
    }
    const acceptedExtra = accepted.extra;
    if (!isRecord(acceptedExtra)) {
      return { ok: false, reason: "offer_mismatch" };
    }
    for (const key of Object.keys(acceptedExtra)) {
      if (!markedExtraKeys.includes(key)) {
        return { ok: false, reason: "offer_mismatch" };
      }
    }
    for (const key of markedExtraKeys) {
      if (acceptedExtra[key] !== offer.extra[key]) {
        return { ok: false, reason: "offer_mismatch" };
      }
    }
    const authorization = eip3009AuthorizationOf(credential.payload);
    if (authorization === undefined) {
      return { ok: false, reason: "credential_mismatch" };
    }
    // 受取先は全ての実体と同じ検査・同じ語（§5.3）。
    if (!authorizationToMatches(offer, credential)) {
      return { ok: false, reason: "offer_mismatch" };
    }
    const nowSec = BigInt(Math.floor(nowMs / 1000));
    const validBefore = BigInt(authorization.validBefore);
    if (
      authorization.value !== offer.amount ||
      BigInt(authorization.validAfter) > nowSec ||
      validBefore <= nowSec ||
      validBefore > BigInt(offer.extra.expiresAt)
    ) {
      return { ok: false, reason: "credential_mismatch" };
    }
    return { ok: true };
  }

  /**
   * 手元の署名の検査: EIP-712 `TransferWithAuthorization` を、この実体の token の domain（name・version）、offer の network の chainId、
   * `verifyingContract = offer.asset` で復元し、署名者が `from` のときだけ true。読めないものは全て false。
   */
  async function checkSignature(offer: InboundOffer, credential: PaymentCredential): Promise<boolean> {
    try {
      if (offer.scheme !== X402_INBOUND_SCHEME || offer.extra["entry"] !== requireEntry) return false;
      const chain = EVM_NETWORK_PATTERN.exec(offer.network);
      if (chain === null) return false;
      const authorization = eip3009AuthorizationOf(credential.payload);
      if (authorization === undefined) return false;
      return await eip3009LocallySigned({ name: assetDomain.name, version: assetDomain.version, chainId: Number(chain[1]), verifyingContract: offer.asset }, authorization);
    } catch {
      return false;
    }
  }

  /**
   * kind `x402` の決済の結果の表（今までの順のまま）。`response` は診断の分類だけで、結果の決め方には入らない。
   */
  function settleOutcomeX402(offer: InboundOffer, status: number, json: unknown): { result: SettleResult; response: SettleResponseClass } {
    if (status >= 500) {
      return { result: { outcome: "unknown", reason: "source_settle_unknown" }, response: "http_error" };
    }
    if (status >= 400) {
      return { result: { outcome: "rejected", reason: "source_rejected" }, response: "http_error" };
    }
    if (!isRecord(json)) {
      return { result: { outcome: "unknown", reason: "source_settle_unknown" }, response: "not_json" };
    }
    if (json["success"] !== true) {
      return { result: { outcome: "rejected", reason: "source_rejected" }, response: "success_false" };
    }
    // 発行 offer と違う network の応答は不正。課金有無を断定できないので `unknown`。
    if (json["network"] !== offer.network) {
      return { result: { outcome: "unknown", reason: "source_settle_unknown" }, response: "network_mismatch" };
    }
    const txRef = json["transaction"];
    if (typeof txRef !== "string" || txRef === "") {
      return { result: { outcome: "unknown", reason: "source_settle_unknown" }, response: "tx_malformed" };
    }
    return { result: { outcome: "settled", txRef }, response: "ok" };
  }

  /**
   * kind `circle` の決済の結果の表（設計 §6、FR-19・FR-20）: 要求を出した後の失敗は**すべて `unknown`**
   * （4xx・5xx・`success: false`・`settlement_pending`・network 違い・`transaction` の形違い）。
   * `success: true`、network 一致、`transaction` が 0x＋64 hex のときだけ `settled`。
   * `payer`・`amount`・`extensions`・`errorReason` の文字列は結果に使わない（診断の code だけ。診断の記録は `errorReason` を表で分類した token だけ）。
   */
  function settleOutcomeCircle(offer: InboundOffer, status: number, json: unknown): { result: SettleResult; response: SettleResponseClass } {
    if (status === 403 && isRecord(json) && json["errorReason"] === "registration_required") {
      options.onDiagnostic?.("facilitator_trial_exhausted");
    }
    const unknown: SettleResult = { outcome: "unknown", reason: "source_settle_unknown" };
    // 診断の分類は結果の条件と同じ順（どの条件で `unknown` になったか）。結果は今までどおり。
    if (status !== 200) return { result: unknown, response: "http_error" };
    if (!isRecord(json)) return { result: unknown, response: "not_json" };
    if (json["success"] !== true) return { result: unknown, response: "success_false" };
    if (json["network"] !== offer.network) return { result: unknown, response: "network_mismatch" };
    const txRef = json["transaction"];
    if (typeof txRef !== "string" || !EVM_TX_HASH_PATTERN.test(txRef)) {
      return { result: unknown, response: "tx_malformed" };
    }
    return { result: { outcome: "settled", txRef }, response: "ok" };
  }
}
