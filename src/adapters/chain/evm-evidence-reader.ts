/**
 * 受信の成立を確かめる chain の読み取り（設計 `docs/mainnet-public-i1-design.md` §2.2・§2.3、タスク P-T3）。口は `src/ports/evidence.ts`。
 *
 * 守ること:
 * - **anchor を先に**: 観測は `latest`（または `finalized`）の block を先に読み、取り込みの block がその祖先であることを確かめてから作る。
 *   `finalized` の anchor は、別に読んだ `latest` の祖先であることも確かめる（同じ高さの違う hash、親の食い違いを受けない）。
 * - **祖先の確かめ**: 近い取り込み（`anchor − b ≤ maxAncestryBlocks`）は `parentHash` を辿る（block の header だけを信じる。状態の実行を信じない）。
 *   遠い取り込みは EIP-2935 の履歴の contract を、確かめ済みの block の hash に固定して読む（P-T0 (3)。届く範囲は手前の 8,191 block で、
 *   それより遠い祖先は、確かめた点から鎖にして辿る。その block の状態を node が持っていることが要る）。
 *   **`maxAncestryBlocks` は確認の深さより小さくてよい**（P-T13b の 3b。本番の値は 4）: その時、確認の深さの取り込みも履歴の contract の道で読む。
 *   この道は、RPC が contract の状態を正しく実行して返すことに頼る（header だけに頼る道より、信頼の置き方が広い。オーナーが受け入れた）。
 *   どの道でも残るもの: anchor の hash への固定、起動の時の履歴の contract の確かめ、0 でない hash、目当ての block の hash と高さの一致、
 *   取引がその block にあること、anchor の読み直し、独立した 2 回目の観測、確かめられない時は受け入れないこと。
 * - **取引が block に入っていること**: 取り込みの block の `transactions[transactionIndex]` が取引の hash（3 つの道のどれでも）。
 *   block の log（hash に固定）も、各 log の取引の位置が block の取引の一覧と合うこと。
 * - **確かめる読み取りは hash に固定**（EIP-1898 の `{ blockHash, requireCanonical: true }`。`requireCanonical` には頼らない: P-T0 (3)）。
 *   状態・storage の読み取りに tag や番号を使わない。log の確かめは `blockHash` の `eth_getLogs`。番号の範囲の `eth_getLogs` は探す検索だけ。
 * - **実装の確かめ**（§2.2）: 取り込みの block の親・取り込みの block・anchor で、実装の slot（古い zeppelinos の slot。P-T0 (4)）が承認した値。
 *   取り込みの block の、出どころを確かめた proxy の log に `Upgraded` が無い（`Upgraded(address)` は indexed でない）。通らなければ X。
 *   読めない・時間切れ・互いに合わない読み取りは「まだ」。アドレスとして読めない slot の値は、同じ読み取りを 2 回して同じ値の時だけ X。
 * - **メソッドの許可の一覧は、実際に送る本文で**検査する（1 度だけ文字列にし、その文字列を検査して、その文字列を送る）。一覧の外のメソッド、
 *   tag で状態を読む引数、承認していない呼び先・calldata・slot、順序の逆・広すぎる番号の範囲は transport に届かない。
 * - 応答の大きさ・1 つの RPC の期限・要求全体の期限で縛り、**遅れて届いた結果は捨てる**。**再試行しない**（食い違いを隠さない）。batch は使わない。
 * - 数量は上限の内でだけ読む（あり得ない header は壊れた応答）。読み手は例外を投げない（呼ぶ側の引数の誤りを除く）。
 * - RPC の URL は持たない（transport を作る側だけが持つ）。error と結果は数を決めた符号だけで、URL・応答の中身を含めない。
 */
import { domainSeparator, encodeAbiParameters, keccak256, toEventSelector, toFunctionSelector, toHex } from "viem";

import { MAX_ANCESTRY_WALK_BLOCKS, MAX_WITNESS_SEARCH_CHUNKS, type InboundEvidenceConfig } from "../../config-mainnet.js";
import type { MainnetShapeConstants } from "../../deployment-constants.js";
import type { TransportContext } from "../../net/guarded-fetch.js";
import { readBoundedBody } from "../../net/bounded-body.js";
import { trackedMonotonicClockOf } from "../../shared/monotonic-clock.js";
import type {
  AnchorBlock,
  AnchorKind,
  AnchorResult,
  AuthorizationBinding,
  AuthorizationCancel,
  AuthorizationStateResult,
  AuthorizationUse,
  BlockRef,
  CanonicalBlockObservation,
  EvidenceAssumptionBroken,
  EvidenceNotYet,
  EvidenceNotYetReason,
  EvidenceReader,
  EvidenceReaderIdentity,
  EvidenceStartupRefusal,
  EvidenceStartupResult,
  ImplementationBreak,
  ImplementationResult,
  LogDefect,
  ReceiptLogs,
  SearchHint,
  SearchResult,
  SearchWindow,
  TransactionObservationResult,
  VerifiedAncestor,
} from "../../ports/evidence.js";

// ───────────────────────── 定数

/** 許可するメソッド（設計 §2.2）。これ以外は transport に渡さない。 */
export const EVIDENCE_RPC_METHODS: readonly string[] = Object.freeze([
  "eth_chainId",
  "eth_getBlockByNumber",
  "eth_getBlockByHash",
  "eth_getTransactionReceipt",
  "eth_call",
  "eth_getLogs",
  "eth_getStorageAt",
  // 起動の確かめだけ（proxy と実装の bytecode。束が hash を持つ時。P-T13b の 12）。
  "eth_getCode",
]);

/** USDC の proxy（`AdminUpgradeabilityProxy`）の実装の slot: `keccak256("org.zeppelinos.proxy.implementation")`（EIP-1967 の slot ではない。P-T0 (4)）。 */
export const LEGACY_IMPLEMENTATION_SLOT = keccak256(toHex("org.zeppelinos.proxy.implementation"));
/** EIP-2935 の履歴の contract（P-T0 (3)。手前の 8,191 block の hash を返す）。呼び先の許可の一覧に入る。 */
export const HISTORY_CONTRACT = "0x0000f90827f1c53a10cb7a02335b175320002935";
export const HISTORY_SERVE_WINDOW = 8191n;

export const AUTHORIZATION_USED_TOPIC = toEventSelector("AuthorizationUsed(address,bytes32)");
export const AUTHORIZATION_CANCELED_TOPIC = toEventSelector("AuthorizationCanceled(address,bytes32)");
export const TRANSFER_TOPIC = toEventSelector("Transfer(address,address,uint256)");
/** `Upgraded(address implementation)`。引数は indexed でない（data に 32 バイト）。 */
export const UPGRADED_TOPIC = toEventSelector("Upgraded(address)");

export const AUTHORIZATION_STATE_SELECTOR = toFunctionSelector("authorizationState(address,bytes32)");
export const DOMAIN_SEPARATOR_SELECTOR = toFunctionSelector("DOMAIN_SEPARATOR()");

/**
 * 応答の大きさの既定の上限（1 block の proxy の log を `blockHash` で読む応答が収まる大きさ）。2 MiB（P-T13b の 3e: 測った答えは、絞りの緩い形でも
 * 81 KB で、その約 25 倍）。**81 KB は測った値で、上限ではない**: 取り込みの block の proxy の log・receipt・block の取引の一覧が 2 MiB を越える
 * 時は、その block の読み取りは何度読んでも `response_too_large`（「まだ」）で、受け入れの証拠にならない（発行しない側）。**見届けも
 * 「まだ」のまま**で、決着も格上げも書かない（その注文の見届けは、運用者が気づいて扱うまで決着しない。今までと同じ動きで、上限が小さくなった分だけ
 * 起こりやすい）。
 */
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
/** 遠い祖先を EIP-2935 で辿る時の、1 回の観測での段の上限（1 段 = 8,191 block）。越えたら「まだ」（`ancestry_unreachable`）。 */
export const DEFAULT_MAX_HISTORY_HOPS = 4;
/** 載り直しの探索の手がかりの上限。 */
export const DEFAULT_MAX_SEARCH_HINTS = 16;

/** block の番号と時刻の上限（これを越える header はあり得ない = 壊れた応答。0.2 秒の block で約 7,000 年分）。 */
export const MAX_BLOCK_NUMBER = 2n ** 40n;
const MAX_TIMESTAMP = 2n ** 40n;
/** 1 block の中の取引・log の位置の上限。 */
const MAX_POSITION = 2n ** 24n;

const HASH32 = /^0x[0-9a-fA-F]{64}$/;
/** Base mainnet の chain id（この chain の束は、bytecode の hash を必ず持つ）。 */
const BASE_MAINNET_CHAIN_ID = 8453;
const ADDRESS20 = /^0x[0-9a-fA-F]{40}$/;
const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]*)$/;
const DATA = /^0x([0-9a-fA-F]{2})*$/;
const ZERO_PAD_12 = "0".repeat(24);
const ZERO_WORD = `0x${"0".repeat(64)}`;
const ONE_WORD = `0x${"0".repeat(63)}1`;

// ───────────────────────── transport

/**
 * 1 つの JSON-RPC の要求の本文（文字列）を送り、応答の本文（文字列）を返す。`signal` で止める（止まらない transport でも、読み手は自分の期限で見捨てる）。
 * 投げる error は呼ぶ側で固定の符号に変える（中身は使わない）。
 */
export interface EvidenceRpcTransport {
  send(body: string, signal: AbortSignal): Promise<string>;
}

/** transport が応答の大きさの上限を越えたことを示す（`response_too_large` になる）。 */
export class EvidenceResponseTooLargeError extends Error {
  override readonly name = "EvidenceResponseTooLargeError";
  constructor() {
    super("evidence rpc response too large");
  }
}

/** transport の失敗（URL・原因の文字列を持たない）。 */
export class EvidenceTransportError extends Error {
  override readonly name = "EvidenceTransportError";
  constructor(readonly code: "transport_failed" | "http_status") {
    super(`evidence rpc ${code}`);
  }
}

/** 許可の一覧の外の要求（transport には届いていない）。 */
export class EvidenceRpcRefusedError extends Error {
  override readonly name = "EvidenceRpcRefusedError";
  constructor(readonly method: string, readonly rule: string) {
    super(`evidence rpc refused before transport: ${rule}`);
  }
}

/** `guardedTransport.fetch` と同じ形（`src/net/guarded-fetch.ts`）。 */
export type EvidenceFetch = (url: string, init: RequestInit, context: TransportContext) => Promise<Response>;

/**
 * 本物の RPC へ届ける transport（P-T5 がつなぐ。この増分の試験は合成の transport だけを使う）。`fetch` には SSRF 防御 A の
 * `GuardedTransport.fetch` を渡す。URL はここに閉じ込め、error に入れない。リダイレクトは追わない。
 */
export function guardedEvidenceRpcTransport(options: { readonly url: string; readonly fetch: EvidenceFetch; readonly context: TransportContext; readonly maxResponseBytes?: number }): EvidenceRpcTransport {
  const url = options.url;
  const maxBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  return {
    async send(body, signal) {
      let response: Response;
      try {
        response = await options.fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal, redirect: "error" }, options.context);
      } catch {
        throw new EvidenceTransportError("transport_failed");
      }
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => {});
        throw new EvidenceTransportError("http_status");
      }
      let read;
      try {
        read = await readBoundedBody(response, maxBytes);
      } catch {
        throw new EvidenceTransportError("transport_failed");
      }
      if (!read.ok) throw new EvidenceResponseTooLargeError();
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(read.bytes);
      } catch {
        throw new EvidenceTransportError("transport_failed");
      }
    },
  };
}

// ───────────────────────── 許可の一覧と、1 回の要求

type RpcOutcome = { readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly reason: EvidenceNotYetReason };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function isPinnedBlock(value: unknown): boolean {
  return isRecord(value) && hasExactKeys(value, ["blockHash", "requireCanonical"]) && typeof value["blockHash"] === "string" && HASH32.test(value["blockHash"]) && value["requireCanonical"] === true;
}

function boundedQuantity(value: unknown, max: bigint): bigint | undefined {
  if (typeof value !== "string" || value.length > 20 || !QUANTITY.test(value)) return undefined;
  const parsed = BigInt(value);
  return parsed <= max ? parsed : undefined;
}

export interface EvidenceRpcPolicy {
  /** 承認した proxy（小文字）。`eth_getStorageAt`・`eth_getLogs` の対象で、`eth_call` の呼び先。 */
  readonly proxy: string;
  /** 番号の範囲の `eth_getLogs` の block の数の上限（両端を含む）。 */
  readonly maxLogRange: number;
  /** `eth_getCode` で読んでよいアドレス（小文字。proxy と承認した実装だけ）。無ければ `eth_getCode` は全て断る。 */
  readonly codeAddresses?: readonly string[];
}

/**
 * 要求の形の検査。**JSON の値**（`JSON.parse` の結果）に掛ける: RPC の呼び出し（`createEvidenceRpc`）は、送る文字列を解いた値に掛ける。
 * どれかに当たれば例外（transport には届かない）:
 * - メソッドが一覧に無い
 * - 状態の読み取り（`eth_call`・`eth_getStorageAt`）が `{ blockHash, requireCanonical: true }` で固定されていない
 * - `eth_call` が、proxy の `DOMAIN_SEPARATOR()`（引数なし）・`authorizationState(address,bytes32)`（ちょうど 2 語）・履歴の contract（ちょうど 1 語）のどれでもない
 * - `eth_getStorageAt` が proxy の実装の slot でない
 * - `eth_getLogs` が proxy の `blockHash` でも、番号の範囲（`fromBlock ≤ toBlock`、`maxLogRange` 以内、topics は探索の形）でもない
 * - `eth_getBlockByNumber` の tag が `latest`・`finalized`・上限の内の番号のどれでもない
 */
export function checkEvidenceRpcRequest(method: string, params: unknown, policy: EvidenceRpcPolicy): void {
  const refuse = (rule: string): never => {
    throw new EvidenceRpcRefusedError(method, rule);
  };
  if (!EVIDENCE_RPC_METHODS.includes(method)) refuse("method_not_allowed");
  if (!Array.isArray(params)) refuse("params");
  const p = params as readonly unknown[];
  switch (method) {
    case "eth_chainId":
      if (p.length !== 0) refuse("params");
      return;
    case "eth_getBlockByNumber": {
      const tag = p[0];
      if (p.length !== 2 || p[1] !== false) refuse("params");
      if (!(tag === "latest" || tag === "finalized" || boundedQuantity(tag, MAX_BLOCK_NUMBER) !== undefined)) refuse("block_tag");
      return;
    }
    case "eth_getBlockByHash":
      if (p.length !== 2 || typeof p[0] !== "string" || !HASH32.test(p[0]) || p[1] !== false) refuse("params");
      return;
    case "eth_getTransactionReceipt":
      if (p.length !== 1 || typeof p[0] !== "string" || !HASH32.test(p[0])) refuse("params");
      return;
    case "eth_call": {
      const call = p[0];
      if (p.length !== 2 || !isRecord(call) || !hasExactKeys(call, ["to", "data"]) || typeof call["to"] !== "string" || typeof call["data"] !== "string") refuse("params");
      const to = ((call as Record<string, unknown>)["to"] as string).toLowerCase();
      const data = ((call as Record<string, unknown>)["data"] as string).toLowerCase();
      if (!/^0x([0-9a-f]{2})*$/.test(data)) refuse("calldata");
      if (to === policy.proxy) {
        const isDomain = data === DOMAIN_SEPARATOR_SELECTOR;
        const isState = data.length === 10 + 128 && data.startsWith(AUTHORIZATION_STATE_SELECTOR) && data.slice(10, 34) === ZERO_PAD_12;
        if (!isDomain && !isState) refuse("calldata");
      } else if (to === HISTORY_CONTRACT) {
        if (data.length !== 66 || boundedQuantity(`0x${data.slice(2).replace(/^0+(?=.)/, "")}`, MAX_BLOCK_NUMBER) === undefined) refuse("calldata");
      } else {
        refuse("call_target");
      }
      if (!isPinnedBlock(p[1])) refuse("not_hash_pinned");
      return;
    }
    case "eth_getStorageAt":
      if (p.length !== 3 || typeof p[0] !== "string" || p[0].toLowerCase() !== policy.proxy) refuse("params");
      if (typeof p[1] !== "string" || p[1].toLowerCase() !== LEGACY_IMPLEMENTATION_SLOT) refuse("storage_slot");
      if (!isPinnedBlock(p[2])) refuse("not_hash_pinned");
      return;
    case "eth_getCode":
      if (p.length !== 2 || typeof p[0] !== "string" || !(policy.codeAddresses ?? []).includes(p[0].toLowerCase())) refuse("code_target");
      if (!isPinnedBlock(p[1])) refuse("not_hash_pinned");
      return;
    case "eth_getLogs": {
      const filter = p[0];
      if (p.length !== 1 || !isRecord(filter) || typeof filter["address"] !== "string" || filter["address"].toLowerCase() !== policy.proxy) refuse("params");
      const f = filter as Record<string, unknown>;
      // 確かめる読み取り（`blockHash`）。
      if (hasExactKeys(f, ["address", "blockHash"])) {
        if (typeof f["blockHash"] !== "string" || !HASH32.test(f["blockHash"])) refuse("log_filter");
        return;
      }
      // 番号の範囲の検索（tag は使わない。順序と幅を縛る。topics は探索の形だけ）。
      if (!hasExactKeys(f, ["address", "fromBlock", "toBlock", "topics"])) refuse("log_filter");
      const from = boundedQuantity(f["fromBlock"], MAX_BLOCK_NUMBER);
      const to = boundedQuantity(f["toBlock"], MAX_BLOCK_NUMBER);
      if (from === undefined || to === undefined || from > to || to - from + 1n > BigInt(policy.maxLogRange)) refuse("log_range");
      const topics = f["topics"];
      const first = Array.isArray(topics) ? topics[0] : undefined;
      if (
        !Array.isArray(topics) ||
        topics.length !== 3 ||
        !Array.isArray(first) ||
        first.length !== 2 ||
        typeof first[0] !== "string" ||
        typeof first[1] !== "string" ||
        first[0].toLowerCase() !== AUTHORIZATION_USED_TOPIC ||
        first[1].toLowerCase() !== AUTHORIZATION_CANCELED_TOPIC ||
        typeof topics[1] !== "string" ||
        !HASH32.test(topics[1]) ||
        !topics[1].toLowerCase().startsWith(`0x${ZERO_PAD_12}`) ||
        typeof topics[2] !== "string" ||
        !HASH32.test(topics[2])
      ) {
        refuse("log_topics");
      }
      return;
    }
  }
}

/** 送る文字列そのものを検査する（`toJSON` などで、検査した値と送る文字列が違うことを許さない）。 */
export function checkEvidenceRpcBody(body: string, policy: EvidenceRpcPolicy): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new EvidenceRpcRefusedError("", "not_json");
  }
  if (!isRecord(parsed) || !hasExactKeys(parsed, ["jsonrpc", "id", "method", "params"]) || parsed["jsonrpc"] !== "2.0" || !Number.isSafeInteger(parsed["id"]) || typeof parsed["method"] !== "string") {
    throw new EvidenceRpcRefusedError(typeof (parsed as Record<string, unknown> | null)?.["method"] === "string" ? String((parsed as Record<string, unknown>)["method"]) : "", "envelope");
  }
  checkEvidenceRpcRequest(parsed["method"], parsed["params"], policy);
}

interface RpcCaller {
  request(method: string, params: readonly unknown[], deadlineAt: number): Promise<RpcOutcome>;
}

/**
 * 1 回の要求（再試行なし）。本文は 1 度だけ文字列にし、その文字列を検査して送る。期限は `min(rpcTimeoutMs, deadlineAt − now)`。
 * 残りが無ければ送らない。答えが期限の後に届いた（解くまでを含めて）時は捨てる。応答は jsonrpc の形をちょうど満たすこと
 * （`jsonrpc: "2.0"`、同じ `id`、`result` か `error` のちょうど 1 つ、ほかの欄なし）。
 */
export function createEvidenceRpc(transport: EvidenceRpcTransport, input: { readonly rpcTimeoutMs: number; readonly maxResponseBytes: number; readonly now: () => number; readonly policy: EvidenceRpcPolicy }): RpcCaller {
  // 呼ぶ側の値は作る時に写し取る（後から書き換えられても、送り方・上限・許可の一覧は変わらない）。
  const options = Object.freeze({
    rpcTimeoutMs: input.rpcTimeoutMs,
    maxResponseBytes: input.maxResponseBytes,
    now: input.now,
    policy: Object.freeze({ proxy: input.policy.proxy, maxLogRange: input.policy.maxLogRange, ...(input.policy.codeAddresses === undefined ? {} : { codeAddresses: Object.freeze([...input.policy.codeAddresses]) }) }),
  });
  const send = transport.send.bind(transport);
  let nextId = 1;
  return {
    async request(method, params, deadlineAt) {
      const id = nextId++;
      let body: string;
      try {
        body = JSON.stringify({ jsonrpc: "2.0", id, method, params });
      } catch {
        throw new EvidenceRpcRefusedError(method, "not_serializable");
      }
      if (typeof body !== "string") throw new EvidenceRpcRefusedError(method, "not_serializable");
      checkEvidenceRpcBody(body, options.policy);
      const startedAt = options.now();
      const remaining = deadlineAt - startedAt;
      if (!(remaining > 0)) return { ok: false, reason: "budget_exhausted" };
      const clipped = remaining < options.rpcTimeoutMs;
      const timeoutMs = Math.max(1, Math.floor(Math.min(options.rpcTimeoutMs, remaining)));
      // timer は 1 ms 単位（切り上げ）なので、答えを受ける期限はその値でなく、操作の期限（端数のまま）で抑える。
      const callDeadline = Math.min(startedAt + timeoutMs, deadlineAt);
      const lateReason: EvidenceNotYetReason = clipped ? "budget_exhausted" : "rpc_timeout";
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve("timeout");
        }, timeoutMs);
      });
      let text: unknown;
      try {
        text = await Promise.race([send(body, controller.signal), timedOut]);
      } catch (error) {
        return { ok: false, reason: error instanceof EvidenceResponseTooLargeError ? "response_too_large" : "transport_failed" };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (text === "timeout") return { ok: false, reason: lateReason };
      if (typeof text !== "string") return { ok: false, reason: "malformed_response" };
      if (Buffer.byteLength(text, "utf8") > options.maxResponseBytes) return { ok: false, reason: "response_too_large" };
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { ok: false, reason: "malformed_response" };
      }
      // 遅れて届いた答え（解くまでを含めて期限の後）は捨てる。
      if (options.now() > callDeadline) return { ok: false, reason: lateReason };
      if (!isRecord(parsed) || parsed["jsonrpc"] !== "2.0" || parsed["id"] !== id) return { ok: false, reason: "malformed_response" };
      const hasResult = Object.hasOwn(parsed, "result");
      const hasError = Object.hasOwn(parsed, "error");
      if (Object.keys(parsed).length !== 3 || hasResult === hasError) return { ok: false, reason: "malformed_response" };
      if (hasError) return { ok: false, reason: isRecord(parsed["error"]) ? "rpc_error" : "malformed_response" };
      return { ok: true, result: parsed["result"] };
    },
  };
}

// ───────────────────────── 値の読み方

function hash32Of(value: unknown): string | undefined {
  return typeof value === "string" && HASH32.test(value) ? value.toLowerCase() : undefined;
}

function addressOf(value: unknown): string | undefined {
  return typeof value === "string" && ADDRESS20.test(value) ? value.toLowerCase() : undefined;
}

function positionOf(value: unknown): number | undefined {
  const parsed = boundedQuantity(value, MAX_POSITION);
  return parsed === undefined ? undefined : Number(parsed);
}

/** 32 バイトの word を、上位 12 バイトが 0 のアドレスとして読む。 */
function wordAddressOf(word: string): string | undefined {
  const body = word.slice(2).toLowerCase();
  return body.length === 64 && body.startsWith(ZERO_PAD_12) ? `0x${body.slice(24)}` : undefined;
}

function topicOfAddress(address: string): string {
  return `0x${ZERO_PAD_12}${address.slice(2).toLowerCase()}`;
}

const quantityHex = (value: bigint): string => `0x${value.toString(16)}`;

/** 読み手の中の header（取引の一覧を含む。口には出さない）。 */
interface Header {
  readonly number: bigint;
  readonly hash: string;
  readonly parentHash: string;
  readonly timestamp: bigint;
  readonly transactions: readonly string[];
}

function headerOf(value: unknown): Header | undefined {
  if (!isRecord(value)) return undefined;
  const number = boundedQuantity(value["number"], MAX_BLOCK_NUMBER);
  const hash = hash32Of(value["hash"]);
  const parentHash = hash32Of(value["parentHash"]);
  const timestamp = boundedQuantity(value["timestamp"], MAX_TIMESTAMP);
  const rawTransactions = value["transactions"];
  if (number === undefined || hash === undefined || parentHash === undefined || timestamp === undefined) return undefined;
  if (!Array.isArray(rawTransactions) || BigInt(rawTransactions.length) > MAX_POSITION) return undefined;
  const transactions: string[] = [];
  for (const entry of rawTransactions) {
    const tx = hash32Of(entry);
    if (tx === undefined) return undefined;
    transactions.push(tx);
  }
  // 取引の hash の重複は形の崩れでなく食い違い: block の事実の表（`BlockFacts`）が断る。
  return { number, hash, parentHash, timestamp, transactions };
}

const publicAnchor = (kind: AnchorKind, header: Header): AnchorBlock => Object.freeze({ kind, number: header.number, hash: header.hash, parentHash: header.parentHash, timestamp: header.timestamp });

interface ParsedLog {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
  readonly blockHash: string;
  readonly blockNumber: bigint;
  readonly transactionHash: string;
  readonly transactionIndex: number;
  readonly logIndex: number;
}

type LogParse = { readonly ok: true; readonly log: ParsedLog } | { readonly ok: false; readonly defect: LogDefect };

const LOG_FIELDS = ["address", "topics", "data", "blockHash", "blockNumber", "transactionHash", "transactionIndex", "logIndex", "removed"] as const;

/** 1 つの log の欄の形（どの発行元の log にも掛ける）。`removed` は**ちょうど false** であること（欠けも受けない）。 */
function parseLog(value: unknown): LogParse {
  if (!isRecord(value)) return { ok: false, defect: "field_missing" };
  for (const field of LOG_FIELDS) if (!Object.hasOwn(value, field)) return { ok: false, defect: "field_missing" };
  if (value["removed"] !== false) return { ok: false, defect: "removed" };
  const address = addressOf(value["address"]);
  if (address === undefined) return { ok: false, defect: "address_malformed" };
  const rawTopics = value["topics"];
  if (!Array.isArray(rawTopics) || rawTopics.length > 4) return { ok: false, defect: "topic_count" };
  const topics: string[] = [];
  for (const topic of rawTopics) {
    const parsed = hash32Of(topic);
    if (parsed === undefined) return { ok: false, defect: "topic_malformed" };
    topics.push(parsed);
  }
  const data = value["data"];
  if (typeof data !== "string" || !DATA.test(data)) return { ok: false, defect: "data_malformed" };
  const blockHash = hash32Of(value["blockHash"]);
  const blockNumber = boundedQuantity(value["blockNumber"], MAX_BLOCK_NUMBER);
  const transactionHash = hash32Of(value["transactionHash"]);
  const transactionIndex = positionOf(value["transactionIndex"]);
  const logIndex = positionOf(value["logIndex"]);
  if (blockHash === undefined || blockNumber === undefined) return { ok: false, defect: "block_mismatch" };
  if (transactionHash === undefined) return { ok: false, defect: "transaction_hash_mismatch" };
  if (transactionIndex === undefined) return { ok: false, defect: "transaction_index_mismatch" };
  if (logIndex === undefined) return { ok: false, defect: "log_index_order" };
  return { ok: true, log: { address, topics, data: data.toLowerCase(), blockHash, blockNumber, transactionHash, transactionIndex, logIndex } };
}

/** 承認した proxy の、意味を読む log の形（設計 §2.3）。合わなければ欠陥。`Upgraded` は出どころを確かめた上で X にするので、ここでは形を問わない。 */
function proxyLogDefect(log: ParsedLog): LogDefect | undefined {
  const topic0 = log.topics[0];
  if (topic0 === AUTHORIZATION_USED_TOPIC || topic0 === AUTHORIZATION_CANCELED_TOPIC) {
    if (log.topics.length !== 3) return "topic_count";
    if (log.data !== "0x") return "data_length";
    if (wordAddressOf(log.topics[1]!) === undefined) return "topic_address_padding";
  } else if (topic0 === TRANSFER_TOPIC) {
    if (log.topics.length !== 3) return "topic_count";
    if (log.data.length !== 66) return "data_length";
    if (wordAddressOf(log.topics[1]!) === undefined || wordAddressOf(log.topics[2]!) === undefined) return "topic_address_padding";
  }
  return undefined;
}

interface ReceiptIdentity {
  readonly transactionHash: string;
  readonly blockHash: string;
  readonly blockNumber: bigint;
  readonly transactionIndex: number;
}

/**
 * receipt の log を厳密に読む: 各 log が receipt と同じ取引・block・取引の位置にあり、`logIndex` が receipt の全体（発行元で絞る前）で
 * **1 ずつ続く**（途中の log が欠けた receipt で、離れた Transfer を組にしない）。組は「同じ発行元の次の log」（設計 §2.3）。
 */
function receiptLogsOf(raw: unknown, receipt: ReceiptIdentity, proxy: string): { readonly logs: ReceiptLogs; readonly all: readonly ParsedLog[]; readonly proxyLogs: readonly ParsedLog[] } {
  const fail = (defect: LogDefect, logIndex?: number): { readonly logs: ReceiptLogs; readonly all: readonly ParsedLog[]; readonly proxyLogs: readonly ParsedLog[] } => ({
    logs: logIndex === undefined ? { wellFormed: false, defect } : { wellFormed: false, defect, logIndex },
    all: [],
    proxyLogs: [],
  });
  if (!Array.isArray(raw)) return fail("not_an_array");
  const all: ParsedLog[] = [];
  const proxyLogs: ParsedLog[] = [];
  let previousIndex: number | undefined;
  for (const entry of raw) {
    const parsed = parseLog(entry);
    if (!parsed.ok) return fail(parsed.defect);
    const log = parsed.log;
    if (log.transactionHash !== receipt.transactionHash) return fail("transaction_hash_mismatch", log.logIndex);
    if (log.blockHash !== receipt.blockHash || log.blockNumber !== receipt.blockNumber) return fail("block_mismatch", log.logIndex);
    if (log.transactionIndex !== receipt.transactionIndex) return fail("transaction_index_mismatch", log.logIndex);
    if (previousIndex !== undefined && log.logIndex !== previousIndex + 1) return fail("log_index_order", log.logIndex);
    previousIndex = log.logIndex;
    all.push(log);
    if (log.address !== proxy) continue;
    const defect = proxyLogDefect(log);
    if (defect !== undefined) return fail(defect, log.logIndex);
    proxyLogs.push(log);
  }
  const uses: AuthorizationUse[] = [];
  const cancels: AuthorizationCancel[] = [];
  const transfers = proxyLogs
    .filter((log) => log.topics[0] === TRANSFER_TOPIC)
    .map((log) => Object.freeze({ logIndex: log.logIndex, from: wordAddressOf(log.topics[1]!)!, to: wordAddressOf(log.topics[2]!)!, value: BigInt(log.data) }));
  proxyLogs.forEach((log, position) => {
    const topic0 = log.topics[0];
    if (topic0 === AUTHORIZATION_CANCELED_TOPIC) {
      cancels.push(Object.freeze({ logIndex: log.logIndex, authorizer: wordAddressOf(log.topics[1]!)!, nonce: log.topics[2]! }));
      return;
    }
    if (topic0 !== AUTHORIZATION_USED_TOPIC) return;
    const next = proxyLogs[position + 1];
    const after: AuthorizationUse["next"] =
      next === undefined
        ? { kind: "missing" }
        : next.topics[0] === TRANSFER_TOPIC
          ? { kind: "transfer", transfer: Object.freeze({ logIndex: next.logIndex, from: wordAddressOf(next.topics[1]!)!, to: wordAddressOf(next.topics[2]!)!, value: BigInt(next.data) }) }
          : { kind: "other_event", logIndex: next.logIndex };
    uses.push(Object.freeze({ logIndex: log.logIndex, authorizer: wordAddressOf(log.topics[1]!)!, nonce: log.topics[2]!, next: Object.freeze(after) }));
  });
  return { logs: { wellFormed: true, uses: Object.freeze(uses), cancels: Object.freeze(cancels), transfers: Object.freeze(transfers) }, all, proxyLogs };
}

function sameLog(a: ParsedLog, b: ParsedLog): boolean {
  return (
    a.address === b.address &&
    a.data === b.data &&
    a.blockHash === b.blockHash &&
    a.blockNumber === b.blockNumber &&
    a.transactionHash === b.transactionHash &&
    a.transactionIndex === b.transactionIndex &&
    a.logIndex === b.logIndex &&
    a.topics.length === b.topics.length &&
    a.topics.every((topic, i) => topic === b.topics[i])
  );
}

// ───────────────────────── 読み手

export interface EvmEvidenceReaderOptions {
  /** `x402.inboundEvidence["<network>"]`（設定の検査を通ったもの）。 */
  readonly config: InboundEvidenceConfig;
  /** 定数の束の mainnet の形（chain id・USDC の proxy・domain・承認した実装）。 */
  readonly shape: Pick<MainnetShapeConstants, "network" | "chainId" | "usdc">;
  readonly transport: EvidenceRpcTransport;
  /** 単調な時計（ms）。既定 `performance.now`。`deadlineAt` はこの時計の値。 */
  readonly now?: () => number;
  /** 壁の時計（ms）。anchor の時刻との差の検査に使う。既定 `Date.now`。 */
  readonly wallClockMs?: () => number;
  readonly maxResponseBytes?: number;
  readonly maxHistoryHops?: number;
  readonly maxSearchHints?: number;
}

type Stop = EvidenceNotYet | EvidenceAssumptionBroken;
type Step<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly stop: Stop };

const notYet = (reason: EvidenceNotYetReason, progress?: VerifiedAncestor): EvidenceNotYet => Object.freeze(progress === undefined ? { kind: "not_yet", reason } : { kind: "not_yet", reason, progress });
const broken = (value: ImplementationBreak): EvidenceAssumptionBroken => Object.freeze({ kind: "assumption_broken", break: Object.freeze(value) });
const stopNotYet = <T>(reason: EvidenceNotYetReason): Step<T> => ({ ok: false, stop: notYet(reason) });
const ok = <T>(value: T): Step<T> => ({ ok: true, value });

/**
 * 1 つの操作の文脈。`floor` は操作を始めた時の「頭の最大の番号」（この操作の `latest` はこれより小さくてはいけない）。
 * `latestSeen` はこの操作が読んだ `latest` の最大の番号で、操作が期限の内に使える結果を返した時だけ読み手の値に入れる。
 * `facts` はこの操作の block の事実の表（不変条件 (a)。下の `BlockFacts`）。
 * `slots` はこの操作が読んだ実装の slot の答え（block の hash ごとの、生の文字列）。同じ hash の読み取りは毎回同じ答えであること。
 */
interface Operation {
  readonly deadlineAt: number;
  readonly floor: bigint | undefined;
  latestSeen: bigint | undefined;
  readonly facts: BlockFacts;
  readonly slots: Map<string, string>;
  /** この操作の anchor（`#anchored` が決めたもの）。使える結果・X を返す前に、番号で読み直して確かめる。 */
  anchor: { readonly header: Header; readonly kind: AnchorKind } | undefined;
}

/** block の事実。表に入るのは header の全て（続きの点と元の anchor も header の全てを持つ）。親と取引の一覧は、型の上では無くてもよい。 */
interface BlockFact {
  readonly number: bigint;
  readonly hash: string;
  readonly timestamp: bigint;
  readonly parentHash?: string;
  readonly transactions?: readonly string[];
}

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((value, i) => value === b[i]);

/**
 * 不変条件 (a): 1 つの操作の block の事実の表。**どの道の header も**（anchor・latest・finalized・親を辿る block・履歴の段・target・
 * 取り込みの block・続きの点・探索の読み直し）ここを通り、header の欄はここから出たものだけを使う。
 * 高さと hash の対応は 1 つの登録（`#bindings` の確かめと `#commit`）だけで作る。登録するのは 3 種類で、扱いは同じ:
 * header の (番号, hash)、header の親から分かる (番号 − 1, parentHash)、探索の log が名指した (番号, hash)。
 * 次のどれかは食い違い（`enter` が undefined、`claim` が false を返し、表は変わらない。呼ぶ側は `reads_disagree` などにする）:
 * - 1 つの hash に 2 つの高さ（自分を親に名指す block、別の高さの 2 つの block が同じ親を名指す、を含む）
 * - 1 つの高さに 2 つの hash（親から分かる hash や log の名指しと、header が違う、を含む）
 * - 同じ hash で欄（番号・時刻・親・取引の一覧）が違う
 * - 高い番号の block の時刻が、低い番号の block の時刻より前
 * - 1 つの取引の hash が、2 つの block に載る（header の取引の一覧でも探索の log の名指しでも。同じ header の中で 2 度、も含む）
 * 1 つの操作の中の block は全て 1 つの列に乗るはず（違う列は、それ自体が食い違い）、という前提の上の決まり。
 * 確かめは全て登録の時に済み、親の storage などを読む前に落ちる。
 */
class BlockFacts {
  readonly #byHash = new Map<string, BlockFact>();
  readonly #heightOf = new Map<string, bigint>();
  readonly #hashAt = new Map<bigint, string>();
  readonly #blockOfTransaction = new Map<string, string>();

  /** (高さ, hash) の組が、表の対応と両方向で食い違わず、組どうしでも食い違わないこと。 */
  #bindable(pairs: readonly (readonly [bigint, string])[]): boolean {
    const heightOf = new Map<string, bigint>();
    const hashAt = new Map<bigint, string>();
    for (const [number, hash] of pairs) {
      const height = heightOf.get(hash) ?? this.#heightOf.get(hash);
      if (height !== undefined && height !== number) return false;
      const atHeight = hashAt.get(number) ?? this.#hashAt.get(number);
      if (atHeight !== undefined && atHeight !== hash) return false;
      heightOf.set(hash, number);
      hashAt.set(number, hash);
    }
    return true;
  }

  #commit(pairs: readonly (readonly [bigint, string])[]): void {
    for (const [number, hash] of pairs) {
      this.#heightOf.set(hash, number);
      this.#hashAt.set(number, hash);
    }
  }

  enter(fact: BlockFact): BlockFact | undefined {
    const known = this.#byHash.get(fact.hash);
    if (known !== undefined) {
      if (known.number !== fact.number || known.timestamp !== fact.timestamp) return undefined;
      if (known.parentHash !== undefined && fact.parentHash !== undefined && known.parentHash !== fact.parentHash) return undefined;
      if (known.transactions !== undefined && fact.transactions !== undefined && !sameList(known.transactions, fact.transactions)) return undefined;
    }
    const parentHash = known?.parentHash ?? fact.parentHash;
    const transactions = known?.transactions ?? fact.transactions;
    const pairs: (readonly [bigint, string])[] = [[fact.number, fact.hash]];
    if (parentHash !== undefined) pairs.push([fact.number - 1n, parentHash]);
    if (!this.#bindable(pairs)) return undefined;
    if (transactions !== undefined) {
      if (new Set(transactions).size !== transactions.length) return undefined;
      for (const transaction of transactions) {
        const block = this.#blockOfTransaction.get(transaction);
        if (block !== undefined && block !== fact.hash) return undefined;
      }
    }
    for (const other of this.#byHash.values()) {
      if (other.hash === fact.hash) continue;
      if (other.number < fact.number && other.timestamp > fact.timestamp) return undefined;
      if (other.number > fact.number && other.timestamp < fact.timestamp) return undefined;
    }
    const merged: BlockFact = Object.freeze({
      number: fact.number,
      hash: fact.hash,
      timestamp: fact.timestamp,
      ...(parentHash === undefined ? {} : { parentHash }),
      ...(transactions === undefined ? {} : { transactions }),
    });
    this.#commit(pairs);
    for (const transaction of transactions ?? []) this.#blockOfTransaction.set(transaction, merged.hash);
    this.#byHash.set(merged.hash, merged);
    return merged;
  }

  /**
   * 探索の log が名指した (高さ, hash) と、その取引。header と同じ登録を通る（高さと hash は親から分かる hash・前の名指しと両方向で、
   * 取引の hash は header の取引の一覧・前の名指しと同じ 1 つの対応で、別の block に載れば食い違い）。
   */
  claim(number: bigint, hash: string, transaction: string): boolean {
    const pairs: readonly (readonly [bigint, string])[] = [[number, hash]];
    if (!this.#bindable(pairs)) return false;
    const block = this.#blockOfTransaction.get(transaction);
    if (block !== undefined && block !== hash) return false;
    this.#commit(pairs);
    this.#blockOfTransaction.set(transaction, hash);
    return true;
  }

  /** 表にある、取引の一覧を持つ header（無ければ undefined）。 */
  header(hash: string): Header | undefined {
    const fact = this.#byHash.get(hash);
    return fact?.parentHash !== undefined && fact.transactions !== undefined ? (fact as Header) : undefined;
  }
}

/**
 * 不変条件 (c): 取引の置き場所の決まり。観測・upgrade の見つけ方・探索で同じものを使う。log をその取引のものとみなすのは、
 * hash に固定した block の header（表から出たもの）が、その `transactionIndex` にその取引の hash を持つ時だけ。block の中の log の並びは、
 * `logIndex` が狭義に増えることと、`transactionIndex` が減らないことの 2 つ（別々の条件）。`header` が無い時（探索で、表に header の無い高さ）は並びだけを見る。
 */
function placementViolated(header: Header | undefined, previous: ParsedLog | undefined, log: ParsedLog): boolean {
  if (header !== undefined) {
    if (log.blockHash !== header.hash || log.blockNumber !== header.number) return true;
    if (header.transactions[log.transactionIndex] !== log.transactionHash) return true;
  }
  if (previous !== undefined && log.logIndex <= previous.logIndex) return true;
  if (previous !== undefined && log.transactionIndex < previous.transactionIndex) return true;
  return false;
}

/** 続きの点の、読み手だけが持つ事実（不変条件 (b)）。点と元の anchor の header を全て（番号・hash・親・時刻・取引の一覧）持ち、表に確かめ済みの事実として入れる。 */
interface VerifiedAncestorFacts {
  readonly point: Header;
  readonly origin: Header;
}

interface Anchored {
  readonly anchor: Header;
  readonly kind: AnchorKind;
  readonly fresh?: Header;
}

export class EvmEvidenceReader implements EvidenceReader {
  /** 確かめた構成の写しから作る（`config.network`（= `shape.network`）と `shape.usdc.asset` の小文字。起動時の検査が chain と照らす値と同じ）。 */
  readonly #identity: EvidenceReaderIdentity;
  /** 実行時にも差し替えられない（private の欄を getter で返す）。 */
  get identity(): EvidenceReaderIdentity {
    return this.#identity;
  }
  readonly #config: InboundEvidenceConfig;
  readonly #chainId: number;
  readonly #proxy: string;
  readonly #expectedImplementation: string;
  readonly #expectedDomainSeparator: string;
  readonly #rpc: RpcCaller;
  readonly #now: () => number;
  #clockBroken = false;
  readonly #clockBreakListeners: (() => void)[] = [];
  readonly #wallClockMs: () => number;

  /**
   * 単調な時計の後戻りを見た時に 1 度だけ呼ぶ（合成が運用者への警告に繋ぐ）。既に見ていれば、すぐに呼ぶ。呼ぶ側の例外は読み手に持ち込まない。
   */
  watchClockBreak(listener: () => void): void {
    if (this.#clockBroken) {
      try {
        listener();
      } catch {
        // 警告の失敗は読み手の結果に関わらない。
      }
      return;
    }
    this.#clockBreakListeners.push(listener);
  }
  readonly #maxHistoryHops: number;
  readonly #maxSearchHints: number;
  /** proxy と実装の bytecode の、承認した keccak256（束が持つ時だけ。起動の確かめが照らす）。 */
  readonly #codeHashes: { readonly proxy: string; readonly implementation: string } | undefined;
  /** 使える結果を返した操作が読んだ `latest` の最大の番号（頭の後戻りを「まだ」にする。決まりは口の説明）。 */
  #highestLatest: bigint | undefined;
  /** この読み手が返した、`finalized` の祖先と確かめた点と、その点の読み手だけが持つ事実（時刻・元の anchor の時刻）。 */
  readonly #verifiedAncestors = new WeakMap<object, VerifiedAncestorFacts>();

  constructor(options: EvmEvidenceReaderOptions) {
    // 呼ぶ側の構成・展開の定数・選択肢は、最初に 1 度だけ写し取って凍らせ、確かめるのも使うのも写しだけ
    // （渡した object を読み取りの途中や間に書き換えても、確認の数・上限・期限・アドレス・期待の実装・chain id は変わらない）。
    const input = options.config;
    const config: InboundEvidenceConfig = Object.freeze({
      network: input.network,
      confirmations: input.confirmations,
      pollMs: input.pollMs,
      budgetMs: input.budgetMs,
      searchReserveMs: input.searchReserveMs,
      rpcTimeoutMs: input.rpcTimeoutMs,
      blockSkewToleranceSeconds: input.blockSkewToleranceSeconds,
      logWindowBlocks: input.logWindowBlocks,
      logChunkBlocks: input.logChunkBlocks,
      witnessLogWindowBlocks: input.witnessLogWindowBlocks,
      maxAncestryBlocks: input.maxAncestryBlocks,
      expectedImplementation: input.expectedImplementation,
    });
    const shape = Object.freeze({
      network: options.shape.network,
      chainId: options.shape.chainId,
      asset: options.shape.usdc.asset,
      expectedImplementation: options.shape.usdc.expectedImplementation,
      domainName: options.shape.usdc.domain.name,
      domainVersion: options.shape.usdc.domain.version,
      codeHashes: options.shape.usdc.codeHashes === undefined ? undefined : Object.freeze({ proxy: options.shape.usdc.codeHashes.proxy, implementation: options.shape.usdc.codeHashes.implementation }),
    });
    // Base mainnet（8453）の束は、bytecode の hash を必ず持つ（無ければ読み手を作らない。検査が黙って外れる道を作らない）。ほかの chain（84532 の
    // 試験の束）は、持たなければ検査しない。
    if (shape.codeHashes === undefined && shape.chainId === BASE_MAINNET_CHAIN_ID) throw new RangeError("deployment constants for Base mainnet carry no code hashes");
    if (shape.codeHashes !== undefined && (typeof shape.codeHashes.proxy !== "string" || !HASH32.test(shape.codeHashes.proxy) || typeof shape.codeHashes.implementation !== "string" || !HASH32.test(shape.codeHashes.implementation))) {
      throw new RangeError("deployment constants carry a malformed code hash");
    }
    const chosen = Object.freeze({
      transport: options.transport,
      now: options.now,
      wallClockMs: options.wallClockMs,
      maxHistoryHops: options.maxHistoryHops,
      maxSearchHints: options.maxSearchHints,
      maxResponseBytes: options.maxResponseBytes,
    });
    if (typeof config.network !== "string" || config.network !== shape.network) throw new RangeError("evidence config network differs from the deployment constants");
    if (typeof config.expectedImplementation !== "string" || typeof shape.expectedImplementation !== "string" || typeof shape.asset !== "string") throw new RangeError("deployment constants carry a malformed address");
    if (config.expectedImplementation.toLowerCase() !== shape.expectedImplementation.toLowerCase()) throw new RangeError("evidence config implementation differs from the deployment constants");
    if (!ADDRESS20.test(shape.asset) || !ADDRESS20.test(shape.expectedImplementation)) throw new RangeError("deployment constants carry a malformed address");
    if (!Number.isSafeInteger(shape.chainId) || shape.chainId < 1) throw new RangeError("deployment constants carry a malformed chain id");
    for (const key of ["confirmations", "rpcTimeoutMs", "blockSkewToleranceSeconds", "logWindowBlocks", "logChunkBlocks", "witnessLogWindowBlocks", "maxAncestryBlocks"] as const) {
      if (!Number.isSafeInteger(config[key]) || config[key] < 1) throw new RangeError(`evidence config ${key} must be a positive integer`);
    }
    if (config.witnessLogWindowBlocks < config.logWindowBlocks) throw new RangeError("evidence config witnessLogWindowBlocks must be at least logWindowBlocks");
    // 設定の読み込み（`parseMainnetInboundEvidence`）と同じ上限を、直接組み立てた読み手にも掛ける。
    if (config.maxAncestryBlocks > MAX_ANCESTRY_WALK_BLOCKS) throw new RangeError("evidence config maxAncestryBlocks is above the walk limit");
    if (Math.ceil((config.witnessLogWindowBlocks + 1) / config.logChunkBlocks) > MAX_WITNESS_SEARCH_CHUNKS) throw new RangeError("evidence config witnessLogWindowBlocks needs too many log reads");
    this.#config = config;
    this.#chainId = shape.chainId;
    this.#proxy = shape.asset.toLowerCase();
    this.#expectedImplementation = shape.expectedImplementation.toLowerCase();
    this.#codeHashes = shape.codeHashes;
    this.#identity = Object.freeze({ network: config.network, asset: this.#proxy, expectedImplementation: this.#expectedImplementation });
    this.#expectedDomainSeparator = domainSeparator({
      domain: { name: shape.domainName, version: shape.domainVersion, chainId: shape.chainId, verifyingContract: shape.asset as `0x${string}` },
    }).toLowerCase();
    // 単調な時計は後戻りを見張る（設計 §3、タスク P-T6）。1 つの読み手の全ての操作と RPC で 1 つ。戻ったのを見たら、以後の期限は全て過ぎた扱い
    // （+∞: RPC は送らず、使える結果も「まだ」・答え無しに替わる）。解くのは作り直し（再起動）。
    const rawNow = chosen.now ?? (() => performance.now());
    const clock = trackedMonotonicClockOf(rawNow, () => {
      this.#clockBroken = true;
      for (const listener of this.#clockBreakListeners.splice(0)) {
        try {
          listener();
        } catch {
          // 警告の失敗は読み手の結果に関わらない。
        }
      }
    });
    this.#now = () => clock.read() ?? Number.POSITIVE_INFINITY;
    this.#wallClockMs = chosen.wallClockMs ?? Date.now;
    this.#maxHistoryHops = chosen.maxHistoryHops ?? DEFAULT_MAX_HISTORY_HOPS;
    this.#maxSearchHints = chosen.maxSearchHints ?? DEFAULT_MAX_SEARCH_HINTS;
    this.#rpc = createEvidenceRpc(chosen.transport, {
      rpcTimeoutMs: config.rpcTimeoutMs,
      maxResponseBytes: chosen.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      now: this.#now,
      policy: { proxy: this.#proxy, maxLogRange: config.logChunkBlocks, ...(this.#codeHashes === undefined ? {} : { codeAddresses: Object.freeze([this.#proxy, this.#expectedImplementation]) }) },
    });
  }

  /**
   * 操作を 1 つ走らせる。中の例外は「壊れた応答」として結果に替える（読み手は投げない）。使える結果は、返す直前に期限を確かめ、
   * 期限の内の時だけ頭の最大の番号を進める（遅れた結果は捨て、共有の状態も変えない）。
   */
  async #run<T>(
    deadlineAt: number,
    body: (op: Operation) => Promise<T>,
    outcomes: {
      readonly usable: (result: T) => boolean;
      readonly late: T;
      readonly failed: T;
      readonly checkLate?: (result: T) => boolean;
      /** anchor に拠る結果（使える結果と X）。返す前に、操作の最後の要求として anchor を番号で読み直す（`#confirmAnchor`）。 */
      readonly confirmAnchor?: { readonly when: (result: T) => boolean; readonly stop: (stop: Stop) => T };
    },
  ): Promise<T> {
    const op: Operation = { deadlineAt, floor: this.#highestLatest, latestSeen: undefined, facts: new BlockFacts(), slots: new Map(), anchor: undefined };
    let result: T;
    try {
      result = await body(op);
      if (outcomes.confirmAnchor?.when(result) === true) {
        const confirmed = await this.#confirmAnchor(op);
        if (!confirmed.ok) result = outcomes.confirmAnchor.stop(confirmed.stop);
      }
    } catch {
      return outcomes.failed;
    }
    // 期限の後の結果は捨てる（既定は使える結果だけ。起動の検査は、断る理由も期限の後なら「答えが無い」にする）。
    if ((outcomes.checkLate ?? outcomes.usable)(result) && this.#now() > deadlineAt) return outcomes.late;
    if (!outcomes.usable(result)) return result;
    if (op.latestSeen !== undefined && (this.#highestLatest === undefined || op.latestSeen > this.#highestLatest)) this.#highestLatest = op.latestSeen;
    return result;
  }

  #request(op: Operation, method: string, params: readonly unknown[]): Promise<RpcOutcome> {
    return this.#rpc.request(method, params, op.deadlineAt);
  }

  // ── 起動時の検査

  async startupCheck(deadlineAt: number): Promise<EvidenceStartupResult> {
    const refuse = (refusal: EvidenceStartupRefusal): EvidenceStartupResult => Object.freeze({ ok: false, refusal });
    return this.#run(
      deadlineAt,
      async (op) => {
        const chainId = await this.#request(op, "eth_chainId", []);
        if (!chainId.ok) return refuse("no_answer");
        const id = boundedQuantity(chainId.result, 2n ** 64n);
        if (id === undefined || id !== BigInt(this.#chainId)) return refuse("chain_id_mismatch");
        const head = await this.#latest(op);
        if (!head.ok) return refuse(head.stop.kind === "not_yet" && head.stop.reason === "stale_head" ? "clock_skew" : "no_answer");
        op.anchor = { header: head.value, kind: "latest" };
        const implementation = await this.#implementationAt(op, head.value);
        if (!implementation.ok) {
          if (implementation.stop.kind === "assumption_broken") return refuse(implementation.stop.break.cause === "implementation_malformed" ? "implementation_malformed" : "implementation_mismatch");
          return refuse("no_answer");
        }
        // domain は `DOMAIN_SEPARATOR()` で照らす（`eip712Domain()` は無い。P-T0 (4)）。
        const domain = await this.#request(op, "eth_call", [{ to: this.#proxy, data: DOMAIN_SEPARATOR_SELECTOR }, this.#pin(head.value)]);
        if (!domain.ok) return refuse("no_answer");
        if (hash32Of(domain.result) !== this.#expectedDomainSeparator) return refuse("domain_mismatch");
        // proxy と実装の bytecode の hash（束が持つ時。実装の slot を読んだのと同じ、頭の block の hash に固定して読む）。
        if (this.#codeHashes !== undefined) {
          for (const [address, expected] of [[this.#proxy, this.#codeHashes.proxy], [this.#expectedImplementation, this.#codeHashes.implementation]] as const) {
            const code = await this.#request(op, "eth_getCode", [address, this.#pin(head.value)]);
            if (!code.ok) return refuse("no_answer");
            // 無い（`0x`）・hex でない・合わない → 起動しない。
            if (typeof code.result !== "string" || !/^0x([0-9a-fA-F]{2})+$/.test(code.result)) return refuse("code_mismatch");
            if (keccak256(code.result.toLowerCase() as `0x${string}`) !== expected.toLowerCase()) return refuse("code_mismatch");
          }
        }
        // 遠い祖先の確かめに使う履歴の contract が、頭の hash に固定して親の hash を返すこと。
        if (head.value.number < 1n) return refuse("history_unavailable");
        const history = await this.#historyHashAt(op, head.value, head.value.number - 1n);
        if (!history.ok || history.value !== head.value.parentHash) return refuse("history_unavailable");
        // finalized が読めて、頭の祖先であること（同じ高さの違う hash、親の食い違いを受けない）。
        const finalized = await this.#header(op, "finalized");
        if (!finalized.ok || finalized.value.number > head.value.number) return refuse("finalized_unavailable");
        const ancestry = await this.#verifyAncestry(op, head.value, finalized.value, undefined, undefined);
        if (!ancestry.ok) return refuse("finalized_unavailable");
        return Object.freeze({ ok: true as const, head: publicAnchor("latest", head.value) });
      },
      // 通った検査は、確かめた頭を番号で読み直してから返す（途中で頭が置き換わったら「答えが無い」。次の検査でやり直す）。
      { usable: (result) => result.ok, checkLate: () => true, late: refuse("no_answer"), failed: refuse("no_answer"), confirmAnchor: { when: (result) => result.ok, stop: () => refuse("no_answer") } },
    );
  }

  // ── anchor

  async readAnchor(kind: AnchorKind, deadlineAt: number): Promise<AnchorResult> {
    if (kind !== "latest" && kind !== "finalized") throw new RangeError("anchor must be latest or finalized");
    return this.#run<AnchorResult>(
      deadlineAt,
      async (op) => {
        const anchored = await this.#anchored(op, kind);
        if (!anchored.ok) return anchored.stop as EvidenceNotYet;
        return Object.freeze({ kind: "anchor" as const, anchor: publicAnchor(kind, anchored.value.anchor), ...(anchored.value.fresh === undefined ? {} : { freshHead: publicAnchor("latest", anchored.value.fresh) }) });
      },
      {
        usable: (r) => r.kind === "anchor",
        late: notYet("budget_exhausted"),
        failed: notYet("malformed_response"),
        // 読んだ anchor も、返す前に番号で読み直す（`#confirmAnchor` が返すのは「まだ」だけ）。
        confirmAnchor: { when: (r) => r.kind === "anchor", stop: (s) => (s.kind === "not_yet" ? s : notYet("reads_disagree")) },
      },
    );
  }

  async #header(op: Operation, tag: "latest" | "finalized"): Promise<Step<Header>> {
    const response = await this.#request(op, "eth_getBlockByNumber", [tag, false]);
    if (!response.ok) return stopNotYet(response.reason);
    const header = headerOf(response.result);
    if (header === undefined) return stopNotYet("malformed_response");
    return this.#accept(op, header);
  }

  /** header を表（不変条件 (a)）に入れ、表から出た header を返す。食い違いは `reads_disagree`。 */
  #accept(op: Operation, header: Header): Step<Header> {
    const entered = op.facts.enter(header);
    return entered === undefined ? stopNotYet("reads_disagree") : ok(entered as Header);
  }

  /** `latest` を読む: 時計との差の許容（進み・遅れの両方）と、頭の後戻り（この操作の床と、この操作の中で前に読んだ値）。 */
  async #latest(op: Operation): Promise<Step<Header>> {
    const header = await this.#header(op, "latest");
    if (!header.ok) return header;
    const skew = this.#wallClockMs() / 1000 - Number(header.value.timestamp);
    if (!(Math.abs(skew) <= this.#config.blockSkewToleranceSeconds)) return stopNotYet("stale_head");
    if ((op.floor !== undefined && header.value.number < op.floor) || (op.latestSeen !== undefined && header.value.number < op.latestSeen)) return stopNotYet("head_regressed");
    op.latestSeen = header.value.number;
    return header;
  }

  /**
   * anchor を読む。`finalized` は時計との差の許容を掛けず、別に読んだ `latest` の新しさで RPC が止まっていないことを確かめ、
   * さらに `finalized` が その `latest` の祖先であることを確かめる（同じ高さで hash が違う・親が合わない・遠い祖先が合わない、は「まだ」）。
   * 祖先の確かめで hash から読み直した header は、`finalized` の答えと全ての欄（番号・親・時刻・取引の一覧）で同じであること。
   * 時刻は `finalized` ≤ `latest`、辿る親は子より新しくない。どれかが合わなければ「まだ」（finalized の時刻を期限の判断に使うため）。
   * 残る信頼: RPC の「確定」の指定そのもの（L1 からの導出）は確かめられない。
   */
  async #anchored(op: Operation, kind: AnchorKind, pin?: BlockRef): Promise<Step<Anchored>> {
    if (kind === "latest") {
      const latest = await this.#latest(op);
      if (latest.ok) op.anchor = { header: latest.value, kind };
      return latest.ok ? ok({ anchor: latest.value, kind }) : latest;
    }
    // 固定（`pin`）: 前の操作が確定の anchor として読んだ block（番号と hash）を hash で読み、今の `latest` の祖先であることを同じ決まりで確かめる
    // （見届けの 1 回の決着の全ての読み取りを、同じ確定の block に揃える。確定は戻らないので、前に確定だった block は今も確定の範囲）。
    const finalized = pin === undefined ? await this.#header(op, "finalized") : await this.#blockByHash(op, pin.hash, pin.number);
    if (!finalized.ok) return finalized.stop.kind === "not_yet" && finalized.stop.reason === "ancestry_mismatch" ? stopNotYet("reads_disagree") : finalized;
    if (pin !== undefined) {
      // 固定した block が今も確定の範囲であること: 今の `finalized` の block 以下で、その祖先（`latest` の祖先であるだけでは、確定していない block を
      // 固定にできてしまう）。違えば「まだ」。
      const head = await this.#header(op, "finalized");
      if (!head.ok) return head.stop.kind === "not_yet" && head.stop.reason === "ancestry_mismatch" ? stopNotYet("reads_disagree") : head;
      if (finalized.value.number > head.value.number) return stopNotYet("reads_disagree");
      const under = await this.#verifyAncestry(op, head.value, finalized.value, undefined, undefined);
      if (!under.ok) return under.stop.kind === "not_yet" && under.stop.reason === "ancestry_mismatch" ? stopNotYet("reads_disagree") : under;
    }
    const fresh = await this.#latest(op);
    if (!fresh.ok) return fresh;
    // 時刻の順（finalized ≤ latest）は表が確かめる。番号の順はここで。
    if (finalized.value.number > fresh.value.number) return stopNotYet("reads_disagree");
    const ancestry = await this.#verifyAncestry(op, fresh.value, finalized.value, undefined, undefined);
    if (!ancestry.ok) return ancestry.stop.kind === "not_yet" && ancestry.stop.reason === "ancestry_mismatch" ? stopNotYet("reads_disagree") : ancestry;
    op.anchor = { header: finalized.value, kind };
    return ok({ anchor: finalized.value, kind, fresh: fresh.value });
  }

  /**
   * 操作の最後の要求: anchor の番号の block を番号で読み直し、表の anchor と全ての欄が同じであること（使える結果と X を返す前）。
   * 違えば `latest` は `anchor_moved`（途中で載り直しがあった）、`finalized` は `reads_disagree`（確定した block が変わるのは食い違い）。
   * 読めなければ、ふつうの読み取りの失敗の理由。ほかの要求と同じく許可の一覧と期限を通り、この後に操作の終わりの期限の確かめが掛かる。
   * 閉じるのは「この読み直しの前」に起きた載り直しまで（`requireCanonical` を無視する node でも、正規の列の番号の block は変わる）。
   * 読み直しの後の載り直しは閉じない: 書く直前の確かめ直し（設計 §2.2、P-T5a）が受け持つ。
   */
  async #confirmAnchor(op: Operation): Promise<Step<true>> {
    const anchor = op.anchor;
    if (anchor === undefined) return stopNotYet("malformed_response");
    const response = await this.#request(op, "eth_getBlockByNumber", [quantityHex(anchor.header.number), false]);
    if (!response.ok) return stopNotYet(response.reason);
    const again = headerOf(response.result);
    if (again === undefined) return stopNotYet("malformed_response");
    const moved = anchor.kind === "latest" ? "anchor_moved" : "reads_disagree";
    if (again.hash !== anchor.header.hash || again.number !== anchor.header.number) return stopNotYet(moved);
    // 同じ hash の読み直しは表を通す（親・時刻・取引の一覧のどれかが違えば食い違い）。
    if (op.facts.enter(again) === undefined) return stopNotYet("reads_disagree");
    return ok(true);
  }

  #pin(block: BlockRef): { readonly blockHash: string; readonly requireCanonical: true } {
    return { blockHash: block.hash, requireCanonical: true };
  }

  // ── 実装の確かめ

  async #implementationAt(op: Operation, block: BlockRef): Promise<Step<true>> {
    const params = [this.#proxy, LEGACY_IMPLEMENTATION_SLOT, this.#pin(block)];
    const response = await this.#request(op, "eth_getStorageAt", params);
    if (!response.ok) return stopNotYet(response.reason);
    // 答えが文字列でない（読み取りの失敗と同じ）は「まだ」。
    if (typeof response.result !== "string") return stopNotYet("malformed_response");
    const raw = response.result;
    // この操作の中で同じ block の hash を前に読んでいれば、生の答えがちょうど同じであること（違えば食い違い。X にしない）。
    const earlier = op.slots.get(block.hash);
    if (earlier !== undefined && earlier !== raw) return stopNotYet("reads_disagree");
    op.slots.set(block.hash, raw);
    const word = raw.toLowerCase();
    const where = Object.freeze({ number: block.number, hash: block.hash });
    const observed = HASH32.test(word) ? wordAddressOf(word) : undefined;
    if (observed === undefined) {
      // アドレスとして読めない値: 同じ読み取りをもう 1 度して、生の答えがバイトまで同じ時だけ X（records §3 の `implementation_malformed`）。違えば食い違い。
      const again = await this.#request(op, "eth_getStorageAt", params);
      if (!again.ok) return stopNotYet(again.reason);
      if (typeof again.result !== "string" || again.result !== raw) return stopNotYet("reads_disagree");
      return { ok: false, stop: broken({ cause: "implementation_malformed", block: where }) };
    }
    if (observed !== this.#expectedImplementation) return { ok: false, stop: broken({ cause: "implementation_mismatch", block: where, observedImplementation: observed }) };
    return ok(true);
  }

  async readImplementation(request: { readonly anchor: AnchorKind; readonly deadlineAt: number }): Promise<ImplementationResult> {
    const kind = request.anchor;
    const deadlineAt = request.deadlineAt;
    if (kind !== "latest" && kind !== "finalized") throw new RangeError("anchor must be latest or finalized");
    return this.#run<ImplementationResult>(
      deadlineAt,
      async (op) => {
        const anchored = await this.#anchored(op, kind);
        if (!anchored.ok) return anchored.stop;
        const implementation = await this.#implementationAt(op, anchored.value.anchor);
        if (!implementation.ok) return implementation.stop;
        return Object.freeze({
          kind: "observed" as const,
          anchor: publicAnchor(kind, anchored.value.anchor),
          ...(anchored.value.fresh === undefined ? {} : { freshHead: publicAnchor("latest", anchored.value.fresh) }),
          implementationVerified: true as const,
        });
      },
      { usable: (r) => r.kind !== "not_yet", late: notYet("budget_exhausted"), failed: notYet("malformed_response"), confirmAnchor: { when: (r) => r.kind !== "not_yet", stop: (s) => s } },
    );
  }

  // ── 祖先の確かめ

  async #blockByHash(op: Operation, hash: string, expectedNumber: bigint): Promise<Step<Header>> {
    const response = await this.#request(op, "eth_getBlockByHash", [hash, false]);
    if (!response.ok) return stopNotYet(response.reason);
    if (response.result === null) return stopNotYet("ancestry_unreachable");
    const block = headerOf(response.result);
    if (block === undefined) return stopNotYet("malformed_response");
    // 求めた hash の block が返り、番号がちょうど期待の値であること。
    if (block.hash !== hash || block.number !== expectedNumber) return stopNotYet("ancestry_mismatch");
    return this.#accept(op, block);
  }

  async #historyHashAt(op: Operation, at: BlockRef, number: bigint): Promise<Step<string>> {
    const data = encodeAbiParameters([{ type: "uint256" }], [number]);
    const response = await this.#request(op, "eth_call", [{ to: HISTORY_CONTRACT, data }, this.#pin(at)]);
    if (!response.ok) return stopNotYet(response.reason);
    const hash = hash32Of(response.result);
    if (hash === undefined || hash === ZERO_WORD) return stopNotYet("malformed_response");
    return ok(hash);
  }

  /** 不変条件 (b): 続きの点は、点と元の anchor の確かめた header を全て、読み手の中にだけ持つ。 */
  #brand(point: Header, anchor: Header): VerifiedAncestor {
    const ancestor: VerifiedAncestor = Object.freeze({ kind: "verified_ancestor", number: point.number, hash: point.hash, anchor: Object.freeze({ number: anchor.number, hash: anchor.hash }) });
    const copy = (header: Header): Header =>
      Object.freeze({ number: header.number, hash: header.hash, parentHash: header.parentHash, timestamp: header.timestamp, transactions: Object.freeze([...header.transactions]) });
    this.#verifiedAncestors.set(ancestor, Object.freeze({ point: copy(point), origin: copy(anchor) }));
    return ancestor;
  }

  /**
   * `target`（番号と hash）が `anchor` の祖先であることを確かめ、`target` の header（取引の一覧つき）を返す。`membership` があれば、
   * その header の `transactions[index]` が取引の hash であること（3 つの道のどれでも）。
   * 近い（`anchor − b ≤ maxAncestryBlocks`）は `parentHash` を辿り、遠いは EIP-2935 の履歴の contract を、確かめ済みの block に固定して読む。
   * `resumeFrom` があれば（`finalized` の anchor の時だけ）、点を確かめた時の anchor から今の anchor へのつながりを先に確かめ、その点から履歴を辿る。
   * 段の上限を越えた時、`history.progress` が真なら途中の点（今の anchor に結び付けたもの）を返す。
   * 時刻・高さ・親の決まりは、どの block も表（不変条件 (a)）を通るので、ここで個別には書かない。
   */
  async #verifyAncestry(
    op: Operation,
    anchor: Header,
    target: BlockRef,
    membership: { readonly hash: string; readonly index: number } | undefined,
    history: { readonly resumeFrom?: VerifiedAncestor; readonly progress: boolean } | undefined,
  ): Promise<Step<{ readonly header: Header; readonly method: "anchor" | "parent_hash_walk" | "history_contract" }>> {
    const member = (header: Header): boolean => membership === undefined || header.transactions[membership.index] === membership.hash;
    const distance = anchor.number - target.number;
    if (distance < 0n) return stopNotYet("not_included_by_anchor");
    const resumeFrom = history?.resumeFrom;
    if (resumeFrom === undefined) {
      if (distance === 0n) {
        if (anchor.hash !== target.hash) return stopNotYet("ancestry_mismatch");
        if (!member(anchor)) return stopNotYet("reads_disagree");
        return ok({ header: anchor, method: "anchor" });
      }
      if (distance <= BigInt(this.#config.maxAncestryBlocks)) {
        let current: Header = anchor;
        while (current.number > target.number) {
          const parent = await this.#blockByHash(op, current.parentHash, current.number - 1n);
          if (!parent.ok) return parent;
          current = parent.value;
        }
        if (current.hash !== target.hash) return stopNotYet("ancestry_mismatch");
        if (!member(current)) return stopNotYet("reads_disagree");
        return ok({ header: current, method: "parent_hash_walk" });
      }
    }
    // 遠い取り込み: 履歴の contract（手前の 8,191 block）。届かなければ、確かめた点から鎖にして辿る。
    let verified: Header = anchor;
    if (resumeFrom !== undefined) {
      const facts = this.#verifiedAncestors.get(resumeFrom);
      if (facts === undefined || facts.point.number > anchor.number || facts.point.number < target.number) return stopNotYet("ancestry_unreachable");
      // 点を確かめた時の anchor から、今の anchor へのつながり。同じなら続け、後戻り・同じ高さの別の hash は食い違い、
      // 進んでいれば今の anchor から前の anchor を祖先として確かめる（確かめられなければ点を捨てる。途中の点は返さない）。
      const origin = facts.origin;
      if (anchor.number < origin.number || (anchor.number === origin.number && anchor.hash !== origin.hash)) return stopNotYet("ancestry_mismatch");
      if (anchor.number > origin.number) {
        const lineage = await this.#verifyAncestry(op, anchor, origin, undefined, undefined);
        if (!lineage.ok) return lineage.stop.kind === "not_yet" ? stopNotYet(lineage.stop.reason) : lineage;
      }
      // 元の anchor と点の header を全て、確かめ済みの事実として表に入れる: 高さ・親・時刻・取引の決まりが続きの境をまたいで
      // 1 回の呼び出しの中と同じに掛かり、つながりを辿って読み直した元の anchor も、この後に読み直す点も、全ての欄が一致すること。
      if (op.facts.enter(origin) === undefined || op.facts.enter(facts.point) === undefined) return stopNotYet("reads_disagree");
      verified = facts.point;
    }
    let hops = 0;
    while (verified.number - target.number > HISTORY_SERVE_WINDOW) {
      hops += 1;
      if (hops > this.#maxHistoryHops) return { ok: false, stop: notYet("ancestry_unreachable", history?.progress === true && verified !== anchor ? this.#brand(verified, anchor) : undefined) };
      const number = verified.number - HISTORY_SERVE_WINDOW;
      const hash = await this.#historyHashAt(op, verified, number);
      if (!hash.ok) return hash;
      const block = await this.#blockByHash(op, hash.value, number);
      if (!block.ok) return block;
      verified = block.value;
    }
    if (verified.number !== target.number) {
      const hash = await this.#historyHashAt(op, verified, target.number);
      if (!hash.ok) return hash;
      if (hash.value !== target.hash) return stopNotYet("ancestry_mismatch");
    } else if (verified.hash !== target.hash) {
      return stopNotYet("ancestry_mismatch");
    }
    const block = await this.#blockByHash(op, target.hash, target.number);
    if (!block.ok) return block;
    if (!member(block.value)) return stopNotYet("reads_disagree");
    return ok({ header: block.value, method: "history_contract" });
  }

  // ── 状態

  async #authorizationStateAt(op: Operation, block: BlockRef, binding: AuthorizationBinding): Promise<Step<boolean>> {
    const data = `${AUTHORIZATION_STATE_SELECTOR}${encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [binding.from as `0x${string}`, binding.nonce as `0x${string}`]).slice(2)}`;
    const response = await this.#request(op, "eth_call", [{ to: this.#proxy, data }, this.#pin(block)]);
    if (!response.ok) return stopNotYet(response.reason);
    const word = hash32Of(response.result);
    if (word === ZERO_WORD) return ok(false);
    if (word === ONE_WORD) return ok(true);
    return stopNotYet("malformed_response");
  }

  /** 呼ぶ側の値を、最初の await の前に写し取る（後から書き換えられても使う値は変わらない）。 */
  #snapshotBinding(binding: AuthorizationBinding): AuthorizationBinding {
    const from = binding.from;
    const nonce = binding.nonce;
    if (typeof from !== "string" || typeof nonce !== "string" || !/^0x[0-9a-f]{40}$/.test(from) || !/^0x[0-9a-f]{64}$/.test(nonce)) throw new RangeError("binding must be lowercase hex");
    return Object.freeze({ from, nonce });
  }

  /** 固定の block（`finalized` の anchor でだけ受ける。正準の形の番号と hash の写し）。 */
  #snapshotPin(pin: unknown, kind: AnchorKind): BlockRef | undefined {
    if (pin === undefined) return undefined;
    if (kind !== "finalized") throw new RangeError("pin is accepted only with the finalized anchor");
    const candidate = pin as { readonly number?: unknown; readonly hash?: unknown };
    if (typeof candidate.number !== "bigint" || candidate.number < 0n || typeof candidate.hash !== "string" || !/^0x[0-9a-f]{64}$/.test(candidate.hash)) throw new RangeError("pin must be a block number and a lowercase 32-byte hash");
    return Object.freeze({ number: candidate.number, hash: candidate.hash });
  }

  #snapshotAnchorKind(kind: unknown): AnchorKind {
    if (kind !== "latest" && kind !== "finalized") throw new RangeError("anchor must be latest or finalized");
    return kind;
  }

  async readAuthorizationState(request: { readonly binding: AuthorizationBinding; readonly anchor: AnchorKind; readonly deadlineAt: number; readonly pin?: BlockRef }): Promise<AuthorizationStateResult> {
    const binding = this.#snapshotBinding(request.binding);
    const kind = this.#snapshotAnchorKind(request.anchor);
    const pin = this.#snapshotPin(request.pin, kind);
    const deadlineAt = request.deadlineAt;
    return this.#run<AuthorizationStateResult>(
      deadlineAt,
      async (op) => {
        const anchored = await this.#anchored(op, kind, pin);
        if (!anchored.ok) return anchored.stop;
        const implementation = await this.#implementationAt(op, anchored.value.anchor);
        if (!implementation.ok) return implementation.stop;
        const used = await this.#authorizationStateAt(op, anchored.value.anchor, binding);
        if (!used.ok) return used.stop;
        return Object.freeze({
          kind: "observed" as const,
          anchor: publicAnchor(kind, anchored.value.anchor),
          ...(anchored.value.fresh === undefined ? {} : { freshHead: publicAnchor("latest", anchored.value.fresh) }),
          used: used.value,
        });
      },
      { usable: (r) => r.kind !== "not_yet", late: notYet("budget_exhausted"), failed: notYet("malformed_response"), confirmAnchor: { when: (r) => r.kind !== "not_yet", stop: (s) => s } },
    );
  }

  /**
   * 固定した確定の block の下の、高さ `number` の正規の block。番号で読んだ block が、固定した block の祖先であること（`#verifyAncestry`）を確かめて返す。
   * 番号で読んだ block が祖先でなければ（node の列が固定と合わない）「まだ」。
   */
  async readCanonicalBlock(request: { readonly number: bigint; readonly pin: BlockRef; readonly deadlineAt: number }): Promise<CanonicalBlockObservation | EvidenceNotYet> {
    const pin = this.#snapshotPin(request.pin, "finalized");
    const number = request.number;
    if (pin === undefined || typeof number !== "bigint" || number < 0n) throw new RangeError("readCanonicalBlock needs a pin and a block number");
    return this.#run<CanonicalBlockObservation | EvidenceNotYet>(
      request.deadlineAt,
      async (op) => {
        const anchored = await this.#anchored(op, "finalized", pin);
        if (!anchored.ok) return anchored.stop as EvidenceNotYet;
        const anchor = anchored.value.anchor;
        if (number > anchor.number) return notYet("not_included_by_anchor");
        const response = await this.#request(op, "eth_getBlockByNumber", [quantityHex(number), false]);
        if (!response.ok) return notYet(response.reason);
        const header = headerOf(response.result);
        if (header === undefined || header.number !== number) return notYet("malformed_response");
        const entered = this.#accept(op, header);
        if (!entered.ok) return entered.stop as EvidenceNotYet;
        const ancestry = await this.#verifyAncestry(op, anchor, { number, hash: header.hash }, undefined, undefined);
        if (!ancestry.ok) return ancestry.stop as EvidenceNotYet;
        return Object.freeze({ kind: "observed" as const, anchor: publicAnchor("finalized", anchor), block: Object.freeze({ number, hash: header.hash }) });
      },
      { usable: (r) => r.kind !== "not_yet", late: notYet("budget_exhausted"), failed: notYet("malformed_response"), confirmAnchor: { when: (r) => r.kind !== "not_yet", stop: (s) => s as EvidenceNotYet } },
    );
  }

  // ── 候補の取引の観測（確かめる読み取り）

  async observeTransaction(request: {
    readonly transaction: string;
    readonly binding?: AuthorizationBinding;
    readonly anchor: AnchorKind;
    readonly deadlineAt: number;
    readonly resumeFrom?: VerifiedAncestor;
    readonly pin?: BlockRef;
  }): Promise<TransactionObservationResult> {
    const transaction = request.transaction;
    if (typeof transaction !== "string" || !/^0x[0-9a-f]{64}$/.test(transaction)) throw new RangeError("transaction must be a lowercase 32-byte hex");
    const binding = request.binding === undefined ? undefined : this.#snapshotBinding(request.binding);
    const kind = this.#snapshotAnchorKind(request.anchor);
    const deadlineAt = request.deadlineAt;
    const resumeFrom = request.resumeFrom;
    if (resumeFrom !== undefined && kind !== "finalized") throw new RangeError("resumeFrom is accepted only with the finalized anchor");
    const pin = this.#snapshotPin(request.pin, kind);
    return this.#run<TransactionObservationResult>(deadlineAt, (op) => this.#observe(op, transaction, binding, kind, resumeFrom, pin), {
      usable: (r) => r.kind !== "not_yet",
      // 観測と X と、anchor を持つ receipt の無さは、返す前に anchor を番号で読み直す（`#confirmAnchor`）。
      confirmAnchor: { when: (r) => r.kind !== "not_yet" || r.anchor !== undefined, stop: (s) => s },
      // 途中の点・anchor を持つ「まだ」も、期限の後なら捨てる。
      checkLate: (r) => r.kind !== "not_yet" || r.progress !== undefined || r.anchor !== undefined,
      late: notYet("budget_exhausted"),
      failed: notYet("malformed_response"),
    });
  }

  async #observe(op: Operation, transaction: string, binding: AuthorizationBinding | undefined, kind: AnchorKind, resumeFrom: VerifiedAncestor | undefined, pin?: BlockRef): Promise<TransactionObservationResult> {
    // 1. anchor を先に（固定があれば、その確定の block）。
    const anchored = await this.#anchored(op, kind, pin);
    if (!anchored.ok) return anchored.stop;
    const anchor = anchored.value.anchor;
    // 実装（anchor）。
    const atAnchor = await this.#implementationAt(op, anchor);
    if (!atAnchor.ok) return atAnchor.stop;
    // 2. receipt。`null` は「まだ」（「無い」の証拠にしない）。
    const receiptResponse = await this.#request(op, "eth_getTransactionReceipt", [transaction]);
    if (!receiptResponse.ok) return notYet(receiptResponse.reason);
    // receipt が無い答えにも、この操作の anchor を付ける（操作の最後に番号で読み直して確かめる。使う側が固定と比べる）。
    if (receiptResponse.result === null) return Object.freeze({ kind: "not_yet" as const, reason: "receipt_absent" as const, anchor: publicAnchor(kind, anchor) });
    const raw = receiptResponse.result;
    if (!isRecord(raw)) return notYet("malformed_response");
    const transactionHash = hash32Of(raw["transactionHash"]);
    const blockHash = hash32Of(raw["blockHash"]);
    const blockNumber = boundedQuantity(raw["blockNumber"], MAX_BLOCK_NUMBER);
    const transactionIndex = positionOf(raw["transactionIndex"]);
    // 残る信頼: receipt の `status` と、`authorizationState` の答え（anchor の hash に固定）は、ほかの答えと照らせない（block の header にも log にも無い）。
    // 形だけを厳しく読み、中身は RPC を信じる。取り込みの位置（hash・番号・取引の位置）は (a)・(c) で確かめる。
    const status = raw["status"] === "0x1" ? "success" : raw["status"] === "0x0" ? "reverted" : undefined;
    if (transactionHash === undefined || blockHash === undefined || blockNumber === undefined || transactionIndex === undefined || status === undefined || !Object.hasOwn(raw, "logs")) {
      return notYet("malformed_response");
    }
    if (transactionHash !== transaction) return notYet("reads_disagree");
    if (blockNumber < 1n) return notYet("malformed_response");
    const inclusion = Object.freeze({ number: blockNumber, hash: blockHash, transactionIndex });
    // 4. つながりと、取引が block の一覧のその位置にあること。
    const ancestry = await this.#verifyAncestry(op, anchor, inclusion, { hash: transactionHash, index: transactionIndex }, { ...(resumeFrom === undefined ? {} : { resumeFrom }), progress: kind === "finalized" });
    if (!ancestry.ok) return ancestry.stop;
    const inclusionHeader = ancestry.value.header;
    // 5. 実装: 取り込みの block の親と、取り込みの block。
    const atParent = await this.#implementationAt(op, { number: blockNumber - 1n, hash: inclusionHeader.parentHash });
    if (!atParent.ok) return atParent.stop;
    const atInclusion = await this.#implementationAt(op, inclusion);
    if (!atInclusion.ok) return atInclusion.stop;
    // 取り込みの block の proxy の log（hash に固定）。出どころ（block・removed・取引の一覧の位置・順序）を確かめてから使う。
    const blockLogsResponse = await this.#request(op, "eth_getLogs", [{ address: this.#proxy, blockHash }]);
    if (!blockLogsResponse.ok) return notYet(blockLogsResponse.reason);
    if (!Array.isArray(blockLogsResponse.result) || BigInt(blockLogsResponse.result.length) > MAX_POSITION) return notYet("malformed_response");
    const blockLogs: ParsedLog[] = [];
    for (const entry of blockLogsResponse.result) {
      const parsed = parseLog(entry);
      if (!parsed.ok) return notYet("reads_disagree");
      const log = parsed.log;
      // 発行元と、取引の置き場所の決まり（不変条件 (c)。block の hash・番号・取引の一覧の位置・並び）。
      if (log.address !== this.#proxy) return notYet("reads_disagree");
      if (placementViolated(inclusionHeader, blockLogs[blockLogs.length - 1], log)) return notYet("reads_disagree");
      blockLogs.push(log);
    }
    // 7. receipt の log を厳密に読み、block の log（hash に固定）と照らす。`Upgraded` を X にするのは、この照らし合わせの後。
    const decoded = receiptLogsOf(raw["logs"], { transactionHash, blockHash, blockNumber, transactionIndex }, this.#proxy);
    const mine = blockLogs.filter((log) => log.transactionHash === transactionHash);
    if (!decoded.logs.wellFormed && blockLogs.some((log) => log.topics[0] === UPGRADED_TOPIC)) {
      // 形の崩れた receipt は X の材料にならない（候補の取引の log の位置が分からず、ほかの取引の `Upgraded` の位置も照らせない）。
      // 崩れた receipt が先に決まり、`Upgraded` を見た block では「まだ」。
      return notYet("reads_disagree");
    }
    if (decoded.logs.wellFormed) {
      // receipt の proxy の log が、block の log（hash に固定）のこの取引の分と同じ。片方にだけある `Upgraded` などは、ここで食い違い。
      if (mine.length !== decoded.proxyLogs.length || !mine.every((log, i) => sameLog(log, decoded.proxyLogs[i]!))) return notYet("reads_disagree");
      // block の中の位置: 前の取引の log は receipt の最初より前、後の取引の log は receipt の最後より後。
      const first = decoded.all[0]?.logIndex;
      const last = decoded.all[decoded.all.length - 1]?.logIndex;
      // block の最初の取引の log は、block の最初の log（`logIndex` 0）から始まる。block の log は proxy の分だけなので、
      // 前の取引の log の数は proxy 以外を数えられず、決まるのは最初の取引の時だけ（ほかの取引は、下の前後の決まりまで）。
      if (transactionIndex === 0 && first !== undefined && first !== 0) return notYet("reads_disagree");
      for (const log of blockLogs) {
        if (log.transactionHash === transactionHash) continue;
        if (log.transactionIndex === transactionIndex) return notYet("reads_disagree");
        if (first !== undefined && last !== undefined && (log.transactionIndex < transactionIndex ? log.logIndex >= first : log.logIndex <= last)) return notYet("reads_disagree");
      }
    }
    // 出どころと照らし合わせを確かめた `Upgraded`（proxy・この block・この block の取引。候補の取引なら receipt とも一致）は X
    // （同じ block の中で変えて戻す操作も、ここで落ちる）。引数が読めなくても、確かめた upgrade は X のまま（見た実装は持たない）。
    const upgrade = blockLogs.find((log) => log.topics[0] === UPGRADED_TOPIC);
    if (upgrade !== undefined) {
      const observed = upgrade.topics.length === 1 && upgrade.data.length === 66 ? wordAddressOf(upgrade.data) : undefined;
      return broken({ cause: "upgraded_log", block: Object.freeze({ number: blockNumber, hash: blockHash }), ...(observed === undefined ? {} : { observedImplementation: observed }) });
    }
    // 6. 状態（anchor の hash に固定）。
    let authorizationUsed: boolean | undefined;
    if (binding !== undefined) {
      const state = await this.#authorizationStateAt(op, anchor, binding);
      if (!state.ok) return state.stop;
      authorizationUsed = state.value;
    }
    const depth = anchor.number - blockNumber + 1n;
    const matched =
      binding !== undefined && decoded.logs.wellFormed
        ? Object.freeze({
            uses: decoded.logs.uses.filter((use) => use.authorizer === binding.from && use.nonce === binding.nonce),
            cancels: decoded.logs.cancels.filter((cancel) => cancel.authorizer === binding.from && cancel.nonce === binding.nonce),
          })
        : undefined;
    return Object.freeze({
      kind: "observed" as const,
      anchor: publicAnchor(kind, anchor),
      ...(anchored.value.fresh === undefined ? {} : { freshHead: publicAnchor("latest", anchored.value.fresh) }),
      transaction: transactionHash,
      status,
      inclusion,
      depth,
      depthSufficient: kind === "finalized" ? true : depth >= BigInt(this.#config.confirmations),
      ancestry: ancestry.value.method,
      implementationVerified: true as const,
      logs: decoded.logs,
      ...(authorizationUsed === undefined ? {} : { authorizationUsed }),
      ...(matched === undefined ? {} : { matched }),
    });
  }

  // ── 載り直しの探索（探す検索。結果は手がかりだけ）

  /**
   * 残る信頼: 形の正しい答えが黙って一部の log を落としていても、読み手には見抜けない（anchor の読み直しは完全さの証明にならない）。
   * 見抜けるのは error・壊れた応答・範囲や filter の外の log・同じ位置で中身の違う重複・同じ高さの違う block の hash・anchor の移動だけ。
   */
  async searchAuthorizationEvents(request: { readonly binding: AuthorizationBinding; readonly deadlineAt: number; readonly pin?: BlockRef; readonly window?: SearchWindow }): Promise<SearchResult> {
    const binding = this.#snapshotBinding(request.binding);
    const deadlineAt = request.deadlineAt;
    // 幅は、最初の await の前に 1 度だけ決める。見届けの幅（広い方）は、確定の block に固定した探索でだけ受ける（呼ぶ側の誤りは投げる）。
    const requestedWindow = request.window;
    const requestedPin = request.pin;
    if (requestedWindow !== undefined && requestedWindow !== "settlement" && requestedWindow !== "witness") throw new RangeError("search window must be settlement or witness");
    if (requestedWindow === "witness" && requestedPin === undefined) throw new RangeError("the witness search window needs a finalized pin");
    const windowBlocks = requestedWindow === "witness" ? this.#config.witnessLogWindowBlocks : this.#config.logWindowBlocks;
    // 固定（`pin`）があれば、範囲の終わりはその確定の block（`[pin − 幅, pin]`。幅は `logWindowBlocks`、見届けの探索は `witnessLogWindowBlocks`）。
    // 答えの anchor もその block（`finalized`）。
    const pin = this.#snapshotPin(requestedPin, requestedPin === undefined ? "latest" : "finalized");
    let hints: SearchHint[] = [];
    const incomplete = (reason: Extract<SearchResult, { complete: false }>["reason"]): SearchResult => Object.freeze({ kind: "search", complete: false, reason, hints: Object.freeze([...hints]) });
    return this.#run<SearchResult>(
      deadlineAt,
      async (op) => {
        const anchor = pin === undefined ? await this.#latest(op) : await this.#anchored(op, "finalized", pin).then((step) => (step.ok ? ok(step.value.anchor) : step));
        if (!anchor.ok) return incomplete(anchor.stop.kind === "not_yet" && anchor.stop.reason === "budget_exhausted" ? "budget_exhausted" : "anchor_unavailable");
        const head = anchor.value;
        const window = BigInt(windowBlocks);
        const chunk = BigInt(this.#config.logChunkBlocks);
        const fromBlock = head.number > window ? head.number - window : 0n;
        const fromTopic = topicOfAddress(binding.from);
        const byPosition = new Map<string, ParsedLog>();
        // block ごとの、前の（重複でない）log。並びの決まり（不変条件 (c)）に使う。
        const lastInBlock = new Map<string, ParsedLog>();
        // 取引の位置の割り当て（block ごと）: 同じ取引が別の位置に、同じ位置に別の取引が、あれば食い違い（header の無い高さでも掛かる）。
        const positionOfTx = new Map<string, number>();
        const txAtPosition = new Map<string, string>();
        for (let start = fromBlock; start <= head.number; start += chunk) {
          const end = start + chunk - 1n < head.number ? start + chunk - 1n : head.number;
          const response = await this.#request(op, "eth_getLogs", [
            { address: this.#proxy, fromBlock: quantityHex(start), toBlock: quantityHex(end), topics: [[AUTHORIZATION_USED_TOPIC, AUTHORIZATION_CANCELED_TOPIC], fromTopic, binding.nonce] },
          ]);
          if (!response.ok) {
            if (response.reason === "rpc_error") return incomplete("range_refused");
            if (response.reason === "budget_exhausted") return incomplete("budget_exhausted");
            if (response.reason === "malformed_response" || response.reason === "response_too_large") return incomplete("malformed_response");
            return incomplete("rpc_unavailable");
          }
          if (!Array.isArray(response.result)) return incomplete("malformed_response");
          for (const entry of response.result) {
            const parsed = parseLog(entry);
            if (!parsed.ok) return incomplete("search_disagreement");
            const log = parsed.log;
            const event = log.topics[0] === AUTHORIZATION_USED_TOPIC ? "used" : log.topics[0] === AUTHORIZATION_CANCELED_TOPIC ? "canceled" : undefined;
            // filter に合わない log・範囲の外の log は、node の答えが filter と合わない（探索を信じない）。
            if (
              event === undefined ||
              log.address !== this.#proxy ||
              log.topics.length !== 3 ||
              log.topics[1] !== fromTopic ||
              log.topics[2] !== binding.nonce ||
              log.data !== "0x" ||
              log.blockNumber < start ||
              log.blockNumber > end
            ) {
              return incomplete("search_disagreement");
            }
            // 同じ高さに違う block の hash（表の header とも、前の log とも）があれば食い違い（不変条件 (a)）。
            if (!op.facts.claim(log.blockNumber, log.blockHash, log.transactionHash)) return incomplete("search_disagreement");
            const key = `${log.blockHash}|${log.logIndex}`;
            const seen = byPosition.get(key);
            if (seen !== undefined) {
              if (!sameLog(seen, log)) return incomplete("search_disagreement");
              continue;
            }
            // 取引の置き場所（不変条件 (c)）: 表に header のある block（anchor は必ずある）では、その取引の一覧のその位置にあること。
            // 表に header の無い高さでは並びと割り当てだけを見る。そこでの手がかりは手がかりのまま（観測は改めて確かめる）。
            if (placementViolated(op.facts.header(log.blockHash), lastInBlock.get(log.blockHash), log)) return incomplete("search_disagreement");
            lastInBlock.set(log.blockHash, log);
            const knownPosition = positionOfTx.get(`${log.blockHash}|${log.transactionHash}`);
            const knownTx = txAtPosition.get(`${log.blockHash}|${log.transactionIndex}`);
            if ((knownPosition !== undefined && knownPosition !== log.transactionIndex) || (knownTx !== undefined && knownTx !== log.transactionHash)) return incomplete("search_disagreement");
            positionOfTx.set(`${log.blockHash}|${log.transactionHash}`, log.transactionIndex);
            txAtPosition.set(`${log.blockHash}|${log.transactionIndex}`, log.transactionHash);
            if (byPosition.size >= this.#maxSearchHints) return incomplete("too_many_hints");
            byPosition.set(key, log);
            hints.push(Object.freeze({ kind: "hint", event, transaction: log.transactionHash, blockNumber: log.blockNumber, blockHash: log.blockHash, logIndex: log.logIndex }));
          }
        }
        // 探索の後も、node の正規の列の anchor の番号の block が anchor であること（番号と hash の両方）。
        const check = await this.#request(op, "eth_getBlockByNumber", [quantityHex(head.number), false]);
        if (!check.ok) return incomplete(check.reason === "budget_exhausted" ? "budget_exhausted" : "rpc_unavailable");
        const still = headerOf(check.result);
        if (still === undefined) return incomplete("malformed_response");
        // 読み直した header も表を通す。別の hash・別の番号なら anchor が動いた、同じ hash で欄が違えば食い違い。
        if (still.hash !== head.hash || still.number !== head.number) return incomplete("anchor_moved");
        if (op.facts.enter(still) === undefined) return incomplete("search_disagreement");
        hints = [...hints].sort((a, b) => (a.blockNumber === b.blockNumber ? a.logIndex - b.logIndex : a.blockNumber < b.blockNumber ? -1 : 1));
        return Object.freeze({ kind: "search" as const, complete: true as const, anchor: publicAnchor(pin === undefined ? "latest" : "finalized", head), fromBlock, toBlock: head.number, hints: Object.freeze([...hints]) });
      },
      // 期限の後の結果は、完全でも不完全でも捨てる（不完全の手がかりも返さない）。
      { usable: (r) => r.complete, checkLate: () => true, late: incomplete("budget_exhausted"), failed: incomplete("malformed_response") },
    );
  }
}
