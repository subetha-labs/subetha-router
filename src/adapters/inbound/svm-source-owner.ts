/**
 * Solana の返金先の確認（`docs/refund-design.md` §3.1）: 送金元の token account の**持ち主**を、settle した取引そのものの記録から読む。
 *
 * ATA のアドレスは持ち主を示さない。旧来の SPL Token では token account の持ち主を付け替えられるので、A と mint から導いた ATA が今は B のもので、
 * A は委任（delegate）として転送に署名しただけ、という形があり得る。その時に引かれたのは B の残高で、A を返金先に記録してはいけない。
 *
 * 読むのは `getTransaction` の `meta.preTokenBalances`（その取引の**直前**の token account の状態。`owner` は token account の持ち主）。
 * 今の口座を読む `getAccountInfo` と違い、取引の後に口座が閉じられても・持ち主が替わっても、答えは変わらない。
 *
 * - 純粋な読み `svmSourceOwnerOf`: 形どおりに読めた時だけ持ち主を返す。読めない形は `unreadable`、取引がまだ見えないのは `absent`
 * - `readSvmSourceOwner`: 設定の RPC に、回数と期限つきで読む。**投げない**（どの失敗も `undefined` = 返金先を記録しない。settle の結果は変えない）
 */
import { getBase58Decoder, getCompiledTransactionMessageDecoder, getTransactionDecoder } from "@solana/kit";

import type { GuardedTransport } from "../../net/guarded-fetch.js";
import { svmFollowUpRequestTimeoutOf } from "./svm-follow-up.js";
import { svmFetchJson } from "./x402-svm-startup.js";

/** 返金先の確認の既定: 全体で 3 秒、間隔 1 秒、読みは 3 回まで（confirmed の直後は `getTransaction` がまだ `null` を返すことがある）。 */
export const SVM_SOURCE_OWNER_READ_DEFAULTS = Object.freeze({ totalMs: 3_000, intervalMs: 1_000, maxReads: 3 });

/** `getTransaction` の読みの固定の引数（base64。`meta` は encoding に依らない）。 */
export const SVM_SOURCE_OWNER_READ_CONFIG = Object.freeze({ commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "base64" });

/** transaction の bytes の上限（Solana の packet の上限 1232）。 */
const TRANSACTION_MAX_BYTES = 1232;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const BASE58_KEY_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export interface SvmSourceOwnerExpectation {
  /** settle した取引の署名（base58。取引の署名 [0]）。 */
  readonly signature: string;
  /** 送金元の token account。 */
  readonly source: string;
  readonly mint: string;
  readonly tokenProgram: string;
}

export type SvmSourceOwnerRead = { readonly kind: "owner"; readonly owner: string } | { readonly kind: "absent" } | { readonly kind: "unreadable" };

const ABSENT: SvmSourceOwnerRead = Object.freeze({ kind: "absent" });
const UNREADABLE: SvmSourceOwnerRead = Object.freeze({ kind: "unreadable" });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * `getTransaction`（base64）の応答から、送金元の token account の、取引の直前の持ち主を読む。
 * 条件（1 つでも外れれば `unreadable`）: 取引が成功（`meta.err === null`）、返ってきた取引の署名 [0] が求めた署名、送金元が static の口座の表にある、
 * `preTokenBalances` にその口座の行がちょうど 1 つあり、`mint` と `programId` が表どおりで、`owner` が公開鍵の形。
 */
export function svmSourceOwnerOf(reply: unknown, expected: SvmSourceOwnerExpectation): SvmSourceOwnerRead {
  try {
    if (!isRecord(reply) || !Object.hasOwn(reply, "result")) return UNREADABLE;
    const result = reply["result"];
    if (result === null) return ABSENT;
    if (!isRecord(result)) return UNREADABLE;
    const transaction = result["transaction"];
    const meta = result["meta"];
    if (!Array.isArray(transaction) || typeof transaction[0] !== "string" || transaction[1] !== "base64") return UNREADABLE;
    if (!isRecord(meta) || !Object.hasOwn(meta, "err") || meta["err"] !== null) return UNREADABLE;
    const text = transaction[0];
    if (text.length === 0 || text.length % 4 !== 0 || !BASE64_PATTERN.test(text)) return UNREADABLE;
    const buffer = Buffer.from(text, "base64");
    if (buffer.toString("base64") !== text || buffer.length > TRANSACTION_MAX_BYTES) return UNREADABLE;
    const bytes = new Uint8Array(buffer);
    const [tx, next] = getTransactionDecoder().read(bytes, 0);
    if (next !== bytes.length) return UNREADABLE;
    // 署名の数は compact-u16 の 1 バイト（1 以上）。取引の ID は署名 [0]。
    const count = bytes[0] ?? 0;
    if (count < 1 || count > 127 || bytes.length < 1 + 64) return UNREADABLE;
    if (getBase58Decoder().decode(bytes.subarray(1, 65)) !== expected.signature) return UNREADABLE;
    // message は読み残しなし（transaction の decoder は残りの bytes をすべて message として返す）。
    const [compiled, messageEnd] = getCompiledTransactionMessageDecoder().read(tx.messageBytes, 0);
    if (messageEnd !== tx.messageBytes.length) return UNREADABLE;
    const index = compiled.staticAccounts.findIndex((account) => String(account) === expected.source);
    if (index < 0) return UNREADABLE;
    const balances = meta["preTokenBalances"];
    if (!Array.isArray(balances)) return UNREADABLE;
    const rows = balances.filter((row) => isRecord(row) && row["accountIndex"] === index);
    if (rows.length !== 1) return UNREADABLE;
    const row = rows[0] as Record<string, unknown>;
    if (row["mint"] !== expected.mint || row["programId"] !== expected.tokenProgram) return UNREADABLE;
    const owner = row["owner"];
    if (typeof owner !== "string" || !BASE58_KEY_PATTERN.test(owner)) return UNREADABLE;
    return { kind: "owner", owner };
  } catch {
    return UNREADABLE;
  }
}

export interface ReadSvmSourceOwnerOptions extends SvmSourceOwnerExpectation {
  readonly rpc: { readonly url: string; readonly transport: GuardedTransport };
  readonly routeId: string;
  readonly operation: string;
  /** 1 要求の期限の上限（ms）。残り時間でさらに切る。 */
  readonly requestTimeoutMs: number;
  readonly clock: () => number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly totalMs?: number;
  readonly intervalMs?: number;
  readonly maxReads?: number;
}

/**
 * 設定の RPC から送金元の持ち主を読む。取引がまだ見えない・RPC が答えない時だけ、間隔を置いて読み直す（回数と期限まで）。
 * 形の違う応答は読み直さない。**投げない**: どの失敗も `undefined`。全体の期限（`totalMs`）は実時間でも切る（transport や `sleep` が戻らなくても戻る）。
 *
 * 信頼の置き方: 持ち主は、設定の RPC が返す取引の記録（`meta`）をそのまま信じる。返ってきた取引の署名が求めた署名と同じことは確かめるが、
 * それは `preTokenBalances` の中身を証明しない。settle の追跡（`getSignatureStatuses`）が既に同じ RPC を信じているのと同じ前提。
 */
export async function readSvmSourceOwner(options: ReadSvmSourceOwnerOptions): Promise<string | undefined> {
  const totalMs = options.totalMs ?? SVM_SOURCE_OWNER_READ_DEFAULTS.totalMs;
  // 期限は読みの中の時計とは別に、ここでも切る: transport が中断に従わない（DNS の期限の無い transport）・`sleep` が戻らない場合でも、settle を
  // 全体の期限より長く待たせない。期限の後は読み直しを始めない（`stopped`）。
  const state = { stopped: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      state.stopped = true;
      resolve(undefined);
    }, Math.max(0, Math.ceil(totalMs)));
  });
  try {
    return await Promise.race([readWithin(options, totalMs, state), expired]);
  } catch {
    return undefined;
  } finally {
    state.stopped = true;
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function readWithin(options: ReadSvmSourceOwnerOptions, totalMs: number, state: { stopped: boolean }): Promise<string | undefined> {
  try {
    const { rpc, clock, sleep } = options;
    const intervalMs = options.intervalMs ?? SVM_SOURCE_OWNER_READ_DEFAULTS.intervalMs;
    const maxReads = options.maxReads ?? SVM_SOURCE_OWNER_READ_DEFAULTS.maxReads;
    const deadlineAt = clock() + totalMs;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [options.signature, SVM_SOURCE_OWNER_READ_CONFIG] });
    for (let reads = 0; reads < maxReads; reads += 1) {
      if (state.stopped) return undefined;
      const remaining = deadlineAt - clock();
      const timeoutMs = svmFollowUpRequestTimeoutOf(remaining, options.requestTimeoutMs);
      if (timeoutMs <= 0) return undefined;
      let reply: Record<string, unknown> | undefined;
      try {
        reply = await svmFetchJson(rpc.transport, rpc.url, { method: "POST", body }, timeoutMs, options.operation, options.routeId);
      } catch (error) {
        rpc.transport.report(error, { routeId: options.routeId, operation: options.operation });
        reply = undefined;
      }
      if (reply !== undefined) {
        const read = svmSourceOwnerOf(reply, options);
        if (read.kind === "owner") return read.owner;
        // JSON-RPC の error（`result` の欄が無い）は読み直す。形の違う結果は読み直さない。
        if (read.kind === "unreadable" && Object.hasOwn(reply, "result")) return undefined;
      }
      if (reads + 1 >= maxReads) return undefined;
      const wait = Math.min(intervalMs, deadlineAt - clock());
      if (wait <= 0) return undefined;
      await sleep(wait);
    }
    return undefined;
  } catch {
    return undefined;
  }
}
