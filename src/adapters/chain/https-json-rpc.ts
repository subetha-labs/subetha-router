/**
 * 本物の RPC へ届ける https の JSON-RPC の transport（タスク P-T14b の b3。`docs/mainnet-public-i1-tasks.md` の「P-T14b の設計と小分け」）。
 * facilitator の送る側の transport と、Router の証拠の読み取りの transport の両方に使える形（`send(body, signal)` が答えの本文を返す）。
 *
 * **どの入口からも参照しない部品。** `src/`・`tools/` の入口・ほかの module はこれを import しない（`tests/unit/mainnet-real-connection-boundary.test.ts`
 * が守る）。つなぐのは P-T14c（承認の記録がある時の、`tests/` の下の試験の入口による Base Sepolia への接続）と P-T13（本番）。
 *
 * 守ること（1 つずつ試験がある。`tests/wire/mainnet-https-json-rpc.test.ts`）:
 * - https だけ。ほかの scheme・読めない URL・認証の情報（userinfo）のある URL は、作る時に断る。
 * - 宛先の判定・1 回の fetch に 1 回の dispatch・h2 を使わない・転送に従わない、は SSRF 防御 A の transport（`createGuardedTransport`）のもの。
 *   ここでは作り直さない。loopback を許す transport と、名前解決に期限の無い transport は、作る時に断る。
 * - 自動の再送はしない。1 回の `send` は、HTTP の要求をちょうど 1 回だけ出す。
 * - 答えは流しながら数え、上限を越えたら切って失敗（`readBoundedBody`）。
 * - 呼び出しの全体（名前解決・接続・header・本文）に 1 つの期限。呼ぶ側の `signal` で取り消せる。
 * - 失敗の値は決まった符号だけを持つ。URL（path や query に API の鍵を含み得る）・host・答えの本文・元の例外を持たない。記録は出さない。
 * - 送ったかどうか: 送る前の失敗だと分かる時だけ `delivery: "not_sent"`。それ以外の失敗は全て `"maybe_delivered"`（届いたかもしれない）。
 *   要求を出した後に答えが落ちた時の符号は `outcome_unknown`。どちらでも再送しない。
 * - 答えは、JSON の object で、`jsonrpc: "2.0"`、要求と同じ `id` であること。JSON でない・`id` が違う・batch（配列）は失敗。
 */
import { readBoundedBody } from "../../net/bounded-body.js";
import { TransportError, type GuardedTransport, type TransportCode, type TransportContext } from "../../net/guarded-fetch.js";

/**
 * RPC の読み取りの接続の使い回しの値（`createGuardedTransport` の `reuse` に渡す。P-T13b の 2a）。
 * - 束は 60 秒で作り直す（名前の解決の変化を、その時に拾う）。
 * - 使っていない接続は 4 秒で閉じる（相手の側の期限より先に閉じて、切れた接続に当たる回を減らす）。
 * - origin ごとに 12 接続まで（facilitator の 1 件の準備で同時に出る読み取りは、多い時で 9 つ）。
 */
export const RPC_CONNECTION_REUSE = Object.freeze({ maxAgeMs: 60_000, keepAliveMs: 4_000, maxConnectionsPerOrigin: 12 });

/** 1 回の呼び出しの期限の上限（ms）。 */
export const HTTPS_JSON_RPC_MAX_DEADLINE_MS = 600_000;
/** 答えの大きさの上限の上限（バイト）。 */
export const HTTPS_JSON_RPC_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;

export interface HttpsJsonRpcTransport {
  /** 1 つの JSON-RPC の要求の本文を送り、答えの本文を返す。失敗は `HttpsJsonRpcError`。 */
  send(body: string, signal: AbortSignal): Promise<string>;
}

export interface HttpsJsonRpcOptions {
  /** RPC の URL（https だけ）。この module の閉包の中にだけ置く。 */
  readonly url: string;
  /** SSRF 防御 A の transport（loopback を許さず、名前解決に期限のあるもの）。接続を使い回すものでもよい（読み取りに使う）。 */
  readonly guarded: GuardedTransport;
  /**
   * 送信（`eth_sendRawTransaction`）に使う transport。**接続を使い回さないもの**（同じ守りの決まり）。`guarded` が接続を使い回す時だけ意味がある:
   * 渡せば送信はこちらで出し、渡さなければ送信の要求は出さずに断る（`request_refused`）。`guarded` が使い回さない時は、送信も `guarded` で出す。
   */
  readonly guardedForSend?: GuardedTransport;
  /** transport の報告に載る操作の名前（決まった文字列）。 */
  readonly context: TransportContext;
  /** 1 回の呼び出しの全体の期限（ms）。 */
  readonly deadlineMs: number;
  /** 答えの本文の上限（バイト）。 */
  readonly maxResponseBytes: number;
}

export type HttpsJsonRpcConfigCode = "url_invalid" | "scheme_not_https" | "url_has_credentials" | "transport_policy" | "limits_invalid";

/** 作る時の拒否（値を持たない）。 */
export class HttpsJsonRpcConfigError extends Error {
  override readonly name = "HttpsJsonRpcConfigError";
  constructor(readonly code: HttpsJsonRpcConfigCode) {
    super(`https json-rpc ${code}`);
  }
}

export type HttpsJsonRpcCode =
  /** 要求の本文が、1 つの JSON-RPC の要求でない。送っていない。 */
  | "request_refused"
  /** 送る前の失敗（宛先を断った・名前が引けない・つながらない・証明書を信じない）。 */
  | "not_sent"
  /** 呼ぶ側の取り消し。 */
  | "cancelled"
  /** 期限。 */
  | "deadline_exceeded"
  /** 要求を出した後に答えが落ちた（届いたか分からない）。 */
  | "outcome_unknown"
  /** 200 でない答え。 */
  | "http_status"
  | "response_too_large"
  | "malformed_response";

export type HttpsJsonRpcDelivery = "not_sent" | "maybe_delivered";

/** 呼び出しの失敗。決まった符号と、送ったかどうかだけを持つ（URL・答えの本文・元の例外は持たない）。 */
export class HttpsJsonRpcError extends Error {
  override readonly name = "HttpsJsonRpcError";
  constructor(
    readonly code: HttpsJsonRpcCode,
    readonly delivery: HttpsJsonRpcDelivery,
  ) {
    super(`https json-rpc ${code}`);
  }
}

/** 接続を作る前に終わる失敗（`guarded-fetch.ts` の分類）。これ以外の失敗は、要求を出した後かもしれない。 */
const BEFORE_REQUEST: ReadonlySet<TransportCode> = new Set<TransportCode>(["destination_blocked", "dns_failed", "connect_failed", "admission_refused"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRpcId(value: unknown): value is string | number {
  return typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value));
}

/**
 * 使い回した接続では送らない method（chain の状態を変える送信）。使い回した接続が切れていると、届いたか分からない失敗になり、送った側は
 * 取引の結果を「分からない」として止めることになる。送信は、必ず新しい接続で 1 回だけ出す（P-T13b の 2a）。
 */
const FRESH_CONNECTION_METHODS: ReadonlySet<string> = new Set(["eth_sendRawTransaction", "eth_sendTransaction"]);
/**
 * 使い回した接続で出してよい method（読み取りだけ。名前はちょうどこの綴り）。**この一覧に無い method は、使い回した接続では出さない**
 * （送信用の transport があればそちらで、無ければ出さずに断る）。知らない送信の method・綴りの違う名前が、読み取りの道を通らないように。
 */
const REUSED_CONNECTION_METHODS: ReadonlySet<string> = new Set([
  "eth_chainId",
  "eth_blockNumber",
  "eth_getBlockByNumber",
  "eth_getBlockByHash",
  "eth_getStorageAt",
  "eth_getCode",
  "eth_call",
  "eth_getBalance",
  "eth_getTransactionCount",
  "eth_getLogs",
  "eth_getTransactionReceipt",
  "eth_getTransactionByHash",
  "eth_estimateGas",
  "eth_maxPriorityFeePerGas",
]);

/** 要求の本文から `id` と `method` を読む（1 つの JSON-RPC の要求でなければ `undefined`）。 */
function requestIdOf(body: string): { readonly id: string | number; readonly method: string } | undefined {
  if (typeof body !== "string") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed["jsonrpc"] !== "2.0" || typeof parsed["method"] !== "string" || !isRpcId(parsed["id"])) return undefined;
  return { id: parsed["id"], method: parsed["method"] };
}

export function createHttpsJsonRpcTransport(options: HttpsJsonRpcOptions): HttpsJsonRpcTransport {
  let parsed: URL;
  try {
    parsed = new URL(options.url);
  } catch {
    throw new HttpsJsonRpcConfigError("url_invalid");
  }
  if (parsed.protocol !== "https:") throw new HttpsJsonRpcConfigError("scheme_not_https");
  if (parsed.username !== "" || parsed.password !== "") throw new HttpsJsonRpcConfigError("url_has_credentials");
  const guarded = options.guarded;
  if (guarded.allowLoopback !== false || guarded.boundsDns !== true) throw new HttpsJsonRpcConfigError("transport_policy");
  const forSend = options.guardedForSend;
  if (forSend !== undefined && (forSend.allowLoopback !== false || forSend.boundsDns !== true || forSend.reusesConnections === true)) throw new HttpsJsonRpcConfigError("transport_policy");
  const reusing = guarded.reusesConnections === true;
  const deadlineMs = options.deadlineMs;
  const maxBytes = options.maxResponseBytes;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > HTTPS_JSON_RPC_MAX_DEADLINE_MS) throw new HttpsJsonRpcConfigError("limits_invalid");
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > HTTPS_JSON_RPC_MAX_RESPONSE_BYTES) throw new HttpsJsonRpcConfigError("limits_invalid");
  // 作る時に写し取る（後から書き換えられても、宛先・期限・上限は変わらない）。
  const url = parsed.href;
  const context: TransportContext = Object.freeze({ operation: options.context.operation, ...(options.context.routeId === undefined ? {} : { routeId: options.context.routeId }) });

  async function send(body: string, signal: AbortSignal): Promise<string> {
    const expected = requestIdOf(body);
    if (expected === undefined) throw new HttpsJsonRpcError("request_refused", "not_sent");
    // 送信は、使い回した接続では出さない（新しい接続の transport が無ければ、出さずに断る）。
    const fresh = FRESH_CONNECTION_METHODS.has(expected.method) || !REUSED_CONNECTION_METHODS.has(expected.method);
    if (fresh && reusing && forSend === undefined) throw new HttpsJsonRpcError("request_refused", "not_sent");
    const via = fresh && reusing ? forSend! : guarded;
    if (signal.aborted) throw new HttpsJsonRpcError("cancelled", "not_sent");
    /*
     * 全体の期限（名前解決・接続・header・本文・読み終えた後の処理）。呼ぶ側の取り消しと合わせた 1 つの signal を、fetch と本文の読み取りの
     * 両方に掛ける。下の層に渡すのは**自分の** signal で、止める理由は決まった値だけ（呼ぶ側の取り消しの理由は渡さない: 下の層は理由の
     * 符号で失敗を分類するので、`ECONNREFUSED` を名乗る理由が「接続の失敗 = 送っていない」に化ける）。
     */
    const started = performance.now();
    const own = new AbortController();
    let deadlineHit = false;
    const stop = (): void => own.abort(new DOMException("stopped", "AbortError"));
    const expire = (): void => {
      deadlineHit = true;
      stop();
    };
    const timer = setTimeout(expire, deadlineMs);
    signal.addEventListener("abort", stop, { once: true });
    const combined = own.signal;
    const pastDeadline = (): boolean => deadlineHit || performance.now() - started >= deadlineMs;
    // 期限か取り消しで終わったか（期限を先に見る）。
    const stoppedCode = (): "deadline_exceeded" | "cancelled" | undefined => (pastDeadline() ? "deadline_exceeded" : signal.aborted ? "cancelled" : undefined);
    const stopped = (fallback: HttpsJsonRpcCode): HttpsJsonRpcError => new HttpsJsonRpcError(stoppedCode() ?? fallback, "maybe_delivered");
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error("stopped"));
      combined.addEventListener("abort", onAbort, { once: true });
    });
    aborted.catch(() => {});
    try {
      let response: Response;
      try {
        // 再送なし: ここが 1 回の `send` のただ 1 つの fetch。
        response = await via.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: combined, redirect: "error" }, context);
      } catch (error) {
        // 取り消し・期限を先に見る: 止めた後の失敗は、下の層が何と分類しても「送っていない」とは言えない（要求が出た後かもしれない）。
        if (stoppedCode() === undefined && error instanceof TransportError && BEFORE_REQUEST.has(error.code)) throw new HttpsJsonRpcError("not_sent", "not_sent");
        throw stopped("outcome_unknown");
      }
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        throw new HttpsJsonRpcError("http_status", "maybe_delivered");
      }
      let read: Awaited<ReturnType<typeof readBoundedBody>>;
      try {
        read = await Promise.race([readBoundedBody(response, maxBytes), aborted]);
      } catch {
        await response.body?.cancel().catch(() => {});
        throw stopped("outcome_unknown");
      }
      if (!read.ok) throw new HttpsJsonRpcError("response_too_large", "maybe_delivered");
      let text: string;
      let answer: unknown;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
        answer = JSON.parse(text);
      } catch {
        throw new HttpsJsonRpcError("malformed_response", "maybe_delivered");
      }
      // batch（配列）・object でない値・別の要求への答えは受けない。
      if (!isRecord(answer) || answer["jsonrpc"] !== "2.0" || answer["id"] !== expected.id) throw new HttpsJsonRpcError("malformed_response", "maybe_delivered");
      // 読み終えた後の同期の処理（復号・JSON の読み取り）の間は timer が回らない。経過の時間を自分で見て、期限を過ぎた答えは成功にしない。
      if (pastDeadline()) throw new HttpsJsonRpcError("deadline_exceeded", "maybe_delivered");
      return text;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      if (onAbort !== undefined) combined.removeEventListener("abort", onAbort);
    }
  }

  return Object.freeze({ send });
}
