/**
 * 受信レール x402 の **SVM（Solana）版**の純粋な部分（multirail 設計 §5.2〜5.4、要件 FR-16。タスク T4-a）。
 *
 * - `buildSvmTransactionMessage`: Router が受け取る**唯一の形**の message を組む（呼び出し側の道具 `tools/svm-payer.ts` と
 *   Router の組み直しが同じ関数を使う）: version 0、命令はちょうど 4 つ——SetComputeUnitLimit・SetComputeUnitPrice・
 *   SPL `TransferChecked`（legacy token program）・Memo——の順
 * - `checkSvmTransaction`: 提出された部分署名の transaction を**ネットワークに出ずに同期で**検査する。復号 → 署名の欄 →
 *   message の構造 → 命令の parse と範囲 → **固定値＋提出値から組み直した message と byte 単位で一致** → authority の
 *   ed25519 署名（`@noble/curves`、同期）
 * - `preflightSvm`: 既存の x402 preflight と同じ封筒の検査（nonce・期限・束縛・`accepted` の完全一致・未知キー）に上の検査を足す
 *
 * 復号・compile・比較の例外はすべて `credential_mismatch`。例外の文言は出さない。memo の不一致だけ `nonce_mismatch`。
 */

import { ed25519 } from "@noble/curves/ed25519";
import {
  address,
  appendTransactionMessageInstructions,
  compileTransactionMessage,
  createNoopSigner,
  createTransactionMessage,
  getAddressEncoder,
  getBase58Encoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  pipe,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Instruction,
  type TransactionSigner,
} from "@solana/kit";
import { getSetComputeUnitLimitInstruction, getSetComputeUnitPriceInstruction, parseSetComputeUnitLimitInstruction, parseSetComputeUnitPriceInstruction, COMPUTE_BUDGET_PROGRAM_ADDRESS } from "@solana-program/compute-budget";
import { findAssociatedTokenPda, getTransferCheckedInstruction, parseTransferCheckedInstruction, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";

import type { InboundOffer, PaymentCredential, PreflightResult } from "../../ports/inbound.js";

// 固定値・`SvmMessageParams`・`buildSvmTransactionMessage` は `src/shared/svm-message.ts`（P-0 で抽出）。同じ名前を re-export する。
export {
  buildSvmTransactionMessage,
  MEMO_PROGRAM_ADDRESS,
  SVM_DEFAULT_COMPUTE_UNITS,
  SVM_DEFAULT_MICRO_LAMPORTS_PER_UNIT,
  SVM_INSTRUCTION_COUNT,
  SVM_MAX_COMPUTE_UNITS,
  SVM_MAX_MICRO_LAMPORTS_PER_UNIT,
  SVM_TRANSACTION_MAX_BASE64_CHARS,
  SVM_TRANSACTION_MAX_BYTES,
  type SvmMessageParams,
} from "../../shared/svm-message.js";
import {
  buildSvmTransactionMessage,
  MEMO_PROGRAM_ADDRESS,
  SVM_INSTRUCTION_COUNT,
  SVM_MAX_COMPUTE_UNITS,
  SVM_MAX_MICRO_LAMPORTS_PER_UNIT,
  SVM_TRANSACTION_MAX_BASE64_CHARS,
  SVM_TRANSACTION_MAX_BYTES,
} from "../../shared/svm-message.js";

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/** 起動時に固定される値（T4-b が `/supported` と ATA の検査で確定する）。 */
export interface SvmInboundPolicy {
  /** facilitator の fee payer（`/supported` の値）。 */
  readonly feePayer: string;
  /** 受取 owner（offer の `payTo`）。 */
  readonly payTo: string;
  /** owner の ATA（起動時に導いて検査した値）。 */
  readonly destinationAta: string;
  readonly mint: string;
  readonly decimals: number;
  /** legacy SPL token program だけ。 */
  readonly tokenProgram: string;
}


export type SvmCheckReason = "credential_mismatch" | "nonce_mismatch";

export type SvmCheckResult =
  | { readonly ok: true; readonly authority: string; readonly source: string; readonly units: number; readonly microLamports: bigint }
  | { readonly ok: false; readonly reason: SvmCheckReason };

const MISMATCH: SvmCheckResult = Object.freeze({ ok: false, reason: "credential_mismatch" });
const NONCE_MISMATCH: SvmCheckResult = Object.freeze({ ok: false, reason: "nonce_mismatch" });

export function decodeBase64Strict(text: string): Uint8Array | undefined {
  if (text.length === 0 || text.length > SVM_TRANSACTION_MAX_BASE64_CHARS || !BASE64_PATTERN.test(text) || text.length % 4 !== 0) return undefined;
  const bytes = Buffer.from(text, "base64");
  // 正準な base64 だけ（読み直して同じ文字列になること）。
  if (bytes.toString("base64") !== text) return undefined;
  return new Uint8Array(bytes);
}

function isAllZero(bytes: Uint8Array): boolean {
  for (const b of bytes) if (b !== 0) return false;
  return true;
}

/** compiled の命令を parse できる `Instruction` に写す（口座は静的な表から）。MPP Solana の検査も使う。 */
export function instructionOf(compiled: { readonly staticAccounts: readonly Address[] }, ix: { readonly programAddressIndex: number; readonly accountIndices?: readonly number[]; readonly data?: ArrayLike<number> }): Instruction | undefined {
  const programAddress = compiled.staticAccounts[ix.programAddressIndex];
  if (programAddress === undefined) return undefined;
  const accounts: { address: Address; role: 0 }[] = [];
  for (const index of ix.accountIndices ?? []) {
    const account = compiled.staticAccounts[index];
    if (account === undefined) return undefined;
    accounts.push({ address: account, role: 0 });
  }
  return { programAddress, accounts, data: new Uint8Array(ix.data ?? []) } as Instruction;
}

/**
 * 提出された transaction（base64）を、承認済みの値（policy・amount・memo）に対して同期で検査する。
 * 通れば提出値（authority・source・compute）を返す。
 * `memo` が `undefined` なら Memo 命令の無い 3 命令の形を要求する（MPP Solana 送信の wire の再検査。`docs/mpp-solana-design.md` §5.1）。x402 受信は常に文字列。
 */
export function checkSvmTransaction(transaction: unknown, policy: SvmInboundPolicy, amount: string, memo: string | undefined): SvmCheckResult {
  try {
    if (typeof transaction !== "string") return MISMATCH;
    const bytes = decodeBase64Strict(transaction);
    if (bytes === undefined || bytes.length > SVM_TRANSACTION_MAX_BYTES) return MISMATCH;

    // 1. transaction の復号。読み残しは拒否。
    const [tx, next] = getTransactionDecoder().read(bytes, 0);
    if (next !== bytes.length) return MISMATCH;
    // 署名の数（compact-u16 の 1 バイト）: ちょうど 2。[0] fee payer は wire で全ゼロ、[1] authority は 64 バイト。
    if (bytes[0] !== 2 || bytes.length < 1 + 128) return MISMATCH;
    const sig0 = bytes.subarray(1, 65);
    const sig1 = bytes.subarray(65, 129);
    if (!isAllZero(sig0) || isAllZero(sig1)) return MISMATCH;

    // 2. message の構造。
    const compiled = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    if (compiled.version !== 0) return MISMATCH;
    const lookups = (compiled as { addressTableLookups?: readonly unknown[] }).addressTableLookups;
    if (lookups !== undefined && lookups.length > 0) return MISMATCH;
    if (compiled.header.numSignerAccounts !== 2) return MISMATCH;
    const feePayer = compiled.staticAccounts[0];
    const authority = compiled.staticAccounts[1];
    if (feePayer === undefined || authority === undefined) return MISMATCH;
    if (String(feePayer) !== policy.feePayer) return MISMATCH;
    const expectedCount = memo === undefined ? SVM_INSTRUCTION_COUNT - 1 : SVM_INSTRUCTION_COUNT;
    if (compiled.instructions.length !== expectedCount) return MISMATCH;

    // 3. 命令の parse と範囲。program の照合は組み直しでも決まるが、parse の前に見る。
    const ix = compiled.instructions.map((c) => instructionOf(compiled, c));
    if (ix.some((i) => i === undefined)) return MISMATCH;
    const [limitIx, priceIx, transferIx] = ix as [Instruction, Instruction, Instruction];
    const memoIx = memo === undefined ? undefined : (ix[3] as Instruction);
    if (String(limitIx.programAddress) !== COMPUTE_BUDGET_PROGRAM_ADDRESS || String(priceIx.programAddress) !== COMPUTE_BUDGET_PROGRAM_ADDRESS) return MISMATCH;
    if (String(transferIx.programAddress) !== policy.tokenProgram) return MISMATCH;
    if (memoIx !== undefined && String(memoIx.programAddress) !== String(MEMO_PROGRAM_ADDRESS)) return MISMATCH;
    const units = parseSetComputeUnitLimitInstruction(limitIx as never).data.units;
    const microLamports = parseSetComputeUnitPriceInstruction(priceIx as never).data.microLamports;
    const transfer = parseTransferCheckedInstruction(transferIx as never);
    // memo はこの quote の nonce。違えば `nonce_mismatch`（署名の検査より先）。
    if (memoIx !== undefined) {
      const memoText = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(memoIx.data ?? []));
      if ((memoIx.accounts ?? []).length !== 0 || memoText !== memo) return NONCE_MISMATCH;
    }
    if (!Number.isSafeInteger(units) || units <= 0 || units > SVM_MAX_COMPUTE_UNITS) return MISMATCH;
    if (microLamports < 0n || microLamports > SVM_MAX_MICRO_LAMPORTS_PER_UNIT) return MISMATCH;
    const source = String(transfer.accounts.source.address);
    const destination = String(transfer.accounts.destination.address);
    const mint = String(transfer.accounts.mint.address);
    const transferAuthority = String(transfer.accounts.authority.address);
    if (destination !== policy.destinationAta || mint !== policy.mint) return MISMATCH;
    if (transfer.data.amount !== BigInt(amount) || transfer.data.decimals !== policy.decimals) return MISMATCH;
    if (transferAuthority !== String(authority)) return MISMATCH;
    if (source === policy.feePayer || source === policy.destinationAta || String(authority) === policy.feePayer || String(authority) === policy.payTo) return MISMATCH;

    // 4. 組み直して byte 一致（命令の数・順・program・口座と役割・data・header・version・lookup table 無し、がここで一度に決まる）。
    const rebuilt = buildSvmTransactionMessage({
      feePayer: policy.feePayer,
      source,
      authority: String(authority),
      destination: policy.destinationAta,
      mint: policy.mint,
      amount: BigInt(amount),
      decimals: policy.decimals,
      memo,
      units,
      microLamports,
      blockhash: String(compiled.lifetimeToken),
      tokenProgram: policy.tokenProgram,
    });
    const rebuiltBytes = getCompiledTransactionMessageEncoder().encode(compileTransactionMessage(rebuilt));
    if (rebuiltBytes.length !== tx.messageBytes.length || Buffer.compare(Buffer.from(rebuiltBytes), Buffer.from(new Uint8Array(tx.messageBytes))) !== 0) return MISMATCH;

    // 5. authority の署名（同期）。
    const publicKey = getAddressEncoder().encode(authority);
    if (!ed25519.verify(sig1, new Uint8Array(tx.messageBytes), new Uint8Array(publicKey))) return MISMATCH;

    return { ok: true, authority: String(authority), source, units, microLamports };
  } catch {
    return MISMATCH;
  }
}

/** SVM 受信の offer が発行する `extra` のキー。 */
export const SVM_ISSUED_EXTRA_KEYS = ["feePayer", "memo", "challengeNonce", "expiresAt", "routeBinding", "fundsMoveOnCredential"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * SVM 受信の preflight（同期）。既存の x402 preflight と同じ封筒の検査（`src/adapters/inbound/x402.ts`）に、transaction の検査を足す。
 */
export function preflightSvm(offer: InboundOffer, credential: PaymentCredential, nowMs: number, policy: SvmInboundPolicy): PreflightResult {
  if (credential.payload["challengeNonce"] !== offer.extra.challengeNonce) {
    return { ok: false, reason: "nonce_mismatch" };
  }
  if (offer.extra.expiresAt * 1000 <= nowMs) {
    return { ok: false, reason: "offer_expired" };
  }
  const accepted = credential.accepted as Partial<InboundOffer> | undefined;
  if (accepted === undefined || accepted.scheme !== "exact") {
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
    if (!(SVM_ISSUED_EXTRA_KEYS as readonly string[]).includes(key)) {
      return { ok: false, reason: "offer_mismatch" };
    }
  }
  for (const key of SVM_ISSUED_EXTRA_KEYS) {
    if (acceptedExtra[key] !== offer.extra[key]) {
      return { ok: false, reason: "offer_mismatch" };
    }
  }
  const memo = offer.extra["memo"];
  if (typeof memo !== "string" || memo !== offer.extra.challengeNonce) {
    return { ok: false, reason: "offer_mismatch" };
  }
  const checked = checkSvmTransaction(credential.payload["transaction"], policy, offer.amount, memo);
  return checked.ok ? { ok: true } : { ok: false, reason: checked.reason };
}

/* ──────────────────────────────────────────────────────────────────────────────
 * adapter（multirail 設計 §5.1・§5.5・§6。タスク T4-c）
 * ────────────────────────────────────────────────────────────────────────────── */

import { randomBytes } from "node:crypto";

import { readBoundedBody } from "../../net/bounded-body.js";
import { followSvmSignature, svmFollowUpRequestTimeoutOf as followUpRequestTimeoutOf, svmSignatureStatusOf as followUpStatusOf } from "./svm-follow-up.js";
import { readSvmSourceOwner } from "./svm-source-owner.js";
import type { GuardedTransport, TransportContext } from "../../net/guarded-fetch.js";
import type { CreateOfferRequest, InboundCallContext, InboundRail, SettleResult } from "../../ports/inbound.js";
import type { DiagnosticsSink } from "../../shared/diagnostics.js";
import { emitInboundRoundTrip, inboundDiagnosticsOn, verifyResponseClassOf, type SettleResponseClass } from "./inbound-diagnostics.js";

/** wire の `maxTimeoutSeconds`（facilitator が settle を待つ窓）の既定。settle の HTTP 期限はこれ＋10 秒。 */
export const SVM_DEFAULT_WIRE_TIMEOUT_SECONDS = 40;
/** offer の有効期間（承認期限）の既定（秒）。 */
export const SVM_DEFAULT_OFFER_SECONDS = 120;
/** facilitator の応答の上限（バイト）。 */
export const SVM_RESPONSE_MAX_BYTES = 64 * 1024;

export interface X402SvmInboundOptions {
  readonly facilitatorUrl: string;
  readonly transport: GuardedTransport;
  /**
   * settle の応答の後の期限つきの追跡（設計 §5.8、D-9）に使う Solana の JSON-RPC。無ければ追跡しない（応答が形どおりの成功でなければ `unknown`）。
   * transport は起動時の検査と同じ方針の guarded transport（loopback 不可・DNS の期限）を合成が渡す。
   */
  readonly rpc?: { readonly url: string; readonly transport: GuardedTransport };
  /**
   * 追跡の完了の期限（既定 15 秒）と間隔（既定 2 秒）。試験は短くする。`clock`（単調なミリ秒。既定 `performance.now`）と `sleep` は試験の注入口
   * （本番は既定のまま）。
   */
  readonly followUp?: { readonly totalMs?: number; readonly intervalMs?: number; readonly clock?: () => number; readonly sleep?: (ms: number) => Promise<void> };
  /** 運用者向けの固定の診断コード（`svm_settle_followed_up`）。値は渡さない。 */
  readonly onDiagnostic?: (code: string) => void;
  /** 起動時の検査で固定した値（`resolveSvmInboundPolicy`）。合成側は起動時の検査が埋める置き場を関数で渡す（埋まる前は throw）。 */
  readonly policy: SvmInboundPolicy | (() => SvmInboundPolicy);
  /** wire の `maxTimeoutSeconds`。既定 40。 */
  readonly maxTimeoutSeconds?: number;
  /** offer の有効期間（秒）。既定 120。 */
  readonly offerSeconds?: number;
  /** verify の HTTP 期限（ms）。既定 10 秒。settle は `(maxTimeoutSeconds + 10) * 1000`。 */
  readonly timeoutMs?: number;
  /**
   * 運用者だけが読む診断の記録（設計 `docs/rejection-reasons-design.md` §4.2、タスク R-3）。EVM と同じ形で、`cid` は書かない（EIP-3009 ではない）。
   * 無ければ（既定）今までと 1 つも変わらない。
   */
  readonly diagnostics?: DiagnosticsSink;
}

const BASE58_SIGNATURE_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{64,88}$/;

/** settle の応答の後の追跡の既定（設計 §5.8）: 完了の期限 15 秒、間隔 2 秒、RPC の 1 要求の期限 10 秒（残り時間でさらに切る）。 */
export const SVM_SETTLE_FOLLOW_UP_DEFAULTS = Object.freeze({ totalMs: 15_000, intervalMs: 2_000, requestTimeoutMs: 10_000 });

export function svmSettleFollowUpOf(options: Pick<X402SvmInboundOptions, "followUp">): { readonly totalMs: number; readonly intervalMs: number; readonly requestTimeoutMs: number } {
  const totalMs = options.followUp?.totalMs ?? SVM_SETTLE_FOLLOW_UP_DEFAULTS.totalMs;
  const intervalMs = options.followUp?.intervalMs ?? SVM_SETTLE_FOLLOW_UP_DEFAULTS.intervalMs;
  if (!Number.isFinite(totalMs) || totalMs <= 0 || !Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error("svm inbound: follow-up totalMs and intervalMs must be positive");
  }
  return { totalMs, intervalMs, requestTimeoutMs: Math.min(SVM_SETTLE_FOLLOW_UP_DEFAULTS.requestTimeoutMs, totalMs) };
}

/**
 * 追跡の 1 要求の期限: 要求ごとの上限（10 秒）と完了の期限までの残りの小さい方（設計 §5.8 の 3）。
 * **整数に切り下げる**: `AbortSignal.timeout` は整数しか受け付けず、単調時計（`performance.now`）の残りは小数になる。小数のまま渡すと
 * 要求が RangeError で失敗し、残りが 10 秒を切った後の要求が全部失敗する（adapter の試験で見つけた）。
 */
export function svmFollowUpRequestTimeoutOf(remainingMs: number, requestTimeoutMs: number = SVM_SETTLE_FOLLOW_UP_DEFAULTS.requestTimeoutMs): number {
  return followUpRequestTimeoutOf(remainingMs, requestTimeoutMs);
}

/** 追跡に入る条件（設計 §5.8 の 2）: 本文が JSON object で、`transaction` が署名の形で、`network` が offer と一致。HTTP status は問わない。 */
export function svmFollowUpSignatureOf(json: unknown, offer: Pick<InboundOffer, "network">): string | undefined {
  if (typeof json !== "object" || json === null || Array.isArray(json)) return undefined;
  const record = json as Record<string, unknown>;
  if (record["network"] !== offer.network) return undefined;
  const transaction = record["transaction"];
  return isSvmSignature(transaction) ? transaction : undefined;
}

/** 判定（`svm-follow-up.ts` に括り出した。x402 受信は `err` を見たら終端 = 今までどおり）。 */
export function svmSignatureStatusOf(json: unknown): "settled" | "failed" | "pending" {
  return followUpStatusOf(json, "any");
}

/** settle の `transaction` が SVM の signature の形（base58 で 64 バイト）か。 */
export function isSvmSignature(value: unknown): value is string {
  if (typeof value !== "string" || !BASE58_SIGNATURE_PATTERN.test(value)) return false;
  try {
    return getBase58Encoder().encode(value).length === 64;
  } catch {
    return false;
  }
}

/**
 * SVM 受信レール。Router が payee として offer を発行し（`payTo` は owner）、credential を自分で検査してから facilitator で verify → settle する。
 * 決済の結果は設計 §6 の表: 要求を出した後の失敗はすべて `unknown`、`success: true`・network 一致・64 バイトの signature だけが `settled`。
 */
/** HTTP の期限（設計 §4.4・§5.5）: verify は `timeoutMs`（既定 10 秒）、settle は wire の `maxTimeoutSeconds` ＋ 10 秒。 */
export function svmDeadlinesOf(options: Pick<X402SvmInboundOptions, "maxTimeoutSeconds" | "timeoutMs">): { readonly wireSeconds: number; readonly verifyMs: number; readonly settleMs: number } {
  const wireSeconds = options.maxTimeoutSeconds ?? SVM_DEFAULT_WIRE_TIMEOUT_SECONDS;
  return { wireSeconds, verifyMs: options.timeoutMs ?? 10_000, settleMs: (wireSeconds + 10) * 1000 };
}

export function createX402SvmInbound(options: X402SvmInboundOptions): InboundRail {
  const base = options.facilitatorUrl.replace(/\/$/, "");
  const transport = options.transport;
  const policyOf = typeof options.policy === "function" ? options.policy : ((): SvmInboundPolicy => options.policy as SvmInboundPolicy);
  const deadlines = svmDeadlinesOf(options);
  const maxTimeoutSeconds = deadlines.wireSeconds;
  const offerSeconds = options.offerSeconds ?? SVM_DEFAULT_OFFER_SECONDS;
  const verifyTimeoutMs = deadlines.verifyMs;
  const settleTimeoutMs = deadlines.settleMs;
  const followUp = svmSettleFollowUpOf(options);
  const rpc = options.rpc;
  const clock = options.followUp?.clock ?? ((): number => performance.now());
  const sleep = options.followUp?.sleep ?? ((ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)));
  const diagnostics = options.diagnostics;
  const diagOn = inboundDiagnosticsOn(diagnostics);

  /**
   * settle の応答の後の期限つきの追跡（設計 §5.8）。設定の RPC に `getSignatureStatuses` だけを、間隔ごとに、期限まで。
   * confirmed／finalized（`err` 無し）→ `settled`。`err` あり → 打ち切って `unknown`。それ以外・RPC の失敗 → 次の間隔。期限で `unknown`。
   */
  async function followSignature(signature: string, routeId: string): Promise<SettleResult> {
    if (rpc === undefined) return { outcome: "unknown", reason: "source_settle_unknown" };
    const followed = await followSvmSignature({
      rpc,
      signature,
      routeId,
      operation: "svm_settle_follow_up",
      deadlineAt: clock() + followUp.totalMs,
      intervalMs: followUp.intervalMs,
      requestTimeoutMs: followUp.requestTimeoutMs,
      clock,
      sleep,
      // x402 受信の今までの読み方: chain 上の `err` を見たら打ち切り（`unknown`）、確定度は問わない。
      errTerminalAt: "any",
      searchTransactionHistory: true,
    });
    if (followed === "settled") {
      options.onDiagnostic?.("svm_settle_followed_up");
      return { outcome: "settled", txRef: signature };
    }
    return { outcome: "unknown", reason: "source_settle_unknown" };
  }

  async function post(path: string, requestText: string, context: TransportContext, deadlineMs: number): Promise<{ status: number; json: unknown; elapsedMs: number | undefined }> {
    // 診断の経過（fetch の前から本文を読み終えるまで）。無効なら時刻を読まない。追跡の時間は含めない。
    const startedAt = diagOn ? performance.now() : 0;
    const response = await transport.fetch(
      `${base}${path}`,
      { method: "POST", headers: { "content-type": "application/json" }, body: requestText, redirect: "error", signal: AbortSignal.timeout(deadlineMs) },
      context,
    );
    let text = "";
    try {
      const read = await readBoundedBody(response, SVM_RESPONSE_MAX_BYTES);
      text = read.ok ? new TextDecoder("utf-8", { fatal: false }).decode(read.bytes) : "";
    } catch (error) {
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

  /** settle の応答の分類（診断だけ。結果の決め方と同じ順の条件で、どこで形どおりの成功でなくなったか）。 */
  function settleResponseClassOf(offer: InboundOffer, status: number, json: unknown): SettleResponseClass {
    if (status !== 200) return "http_error";
    if (typeof json !== "object" || json === null || Array.isArray(json)) return "not_json";
    const record = json as Record<string, unknown>;
    if (record["success"] !== true) return "success_false";
    if (record["network"] !== offer.network) return "network_mismatch";
    return isSvmSignature(record["transaction"]) ? "ok" : "tx_malformed";
  }

  /**
   * 返金先（`docs/refund-design.md` §3.1）。検査は転送の authority の署名だけを縛る（送金元の token account は authority のものとは限らない: 委任があり得る）。
   * 2 段で確かめる。どちらかが外れれば `undefined`（settle の結果は変えない）。
   * 1. 送る前: 送金元が、authority と mint から導いた ATA に一致する（`refundCandidateOf`。RPC 無し）。
   * 2. settle の後: その取引の記録（`getTransaction` の `preTokenBalances`）で、送金元の token account の**持ち主**が authority である
   *    （`svm-source-owner.ts`。ATA のアドレスが同じでも、持ち主を付け替えた口座では authority は委任にすぎない）。追跡の RPC が無ければ記録しない。
   */
  async function refundCandidateOf(offer: InboundOffer, credential: PaymentCredential): Promise<{ readonly authority: string; readonly source: string; readonly mint: string; readonly tokenProgram: string } | undefined> {
    try {
      const policy = policyOf();
      const memo = offer.extra["memo"];
      const checked = checkSvmTransaction(credential.payload["transaction"], policy, offer.amount, typeof memo === "string" ? memo : undefined);
      if (!checked.ok) return undefined;
      const ata = String((await findAssociatedTokenPda({ mint: address(policy.mint), owner: address(checked.authority), tokenProgram: address(policy.tokenProgram) }))[0]);
      return ata === checked.source ? { authority: checked.authority, source: checked.source, mint: policy.mint, tokenProgram: policy.tokenProgram } : undefined;
    } catch {
      return undefined;
    }
  }
  /** `pending` は settle の最初（facilitator へ送る前）に読み始めた候補: 送った transaction と同じ値から導く（待ちの間に credential が変わっても動かない）。 */
  const withPayer = async (result: SettleResult, pending: ReturnType<typeof refundCandidateOf>, routeId: string): Promise<SettleResult> => {
    if (result.outcome !== "settled") return result;
    const candidate = await pending;
    if (candidate === undefined || rpc === undefined) return result;
    const owner = await readSvmSourceOwner({
      rpc,
      signature: result.txRef,
      source: candidate.source,
      mint: candidate.mint,
      tokenProgram: candidate.tokenProgram,
      routeId,
      operation: "svm_refund_payer_owner",
      requestTimeoutMs: followUp.requestTimeoutMs,
      clock,
      sleep,
    });
    return owner === candidate.authority ? { ...result, payer: candidate.authority } : result;
  };

  /** facilitator へ送る requirements。**Router 発行の offer からのみ組む。** */
  function requirementsOf(offer: InboundOffer): unknown {
    return { scheme: offer.scheme, network: offer.network, asset: offer.asset, amount: offer.amount, payTo: offer.payTo, maxTimeoutSeconds: offer.maxTimeoutSeconds, extra: offer.extra };
  }

  /** payload は `transaction` だけ（`challengeNonce` は送らない。設計 §5.5）。 */
  function requestTextOf(offer: InboundOffer, credential: PaymentCredential): string {
    return JSON.stringify({
      x402Version: 2,
      paymentPayload: { x402Version: credential.x402Version, scheme: offer.scheme, network: offer.network, accepted: credential.accepted, payload: { transaction: credential.payload["transaction"] } },
      paymentRequirements: requirementsOf(offer),
    });
  }

  return {
    async createOffer(request: CreateOfferRequest): Promise<InboundOffer> {
      const policy = policyOf();
      if (request.asset !== policy.mint) {
        // 起動時に固定した mint 以外の route では offer を出さない（fail closed）。
        throw new Error("svm inbound: the route asset is not the fixed mint");
      }
      const challengeNonce = `0x${randomBytes(32).toString("hex")}`;
      return {
        scheme: "exact",
        network: request.network,
        asset: request.asset,
        amount: request.amount,
        payTo: policy.payTo,
        maxTimeoutSeconds,
        extra: {
          feePayer: policy.feePayer,
          // facilitator も照合する memo。この quote の nonce そのもの。
          memo: challengeNonce,
          challengeNonce,
          expiresAt: Math.floor(request.nowMs / 1000) + offerSeconds,
          routeBinding: request.routeBinding,
          // 部分署名だけでは資金は動かない（送信は fee payer）。
          fundsMoveOnCredential: false,
        },
      };
    },

    preflight(offer: InboundOffer, credential: PaymentCredential, nowMs: number): PreflightResult {
      return preflightSvm(offer, credential, nowMs, policyOf());
    },

    async verify(offer: InboundOffer, credential: PaymentCredential, context?: InboundCallContext): Promise<{ isValid: boolean }> {
      const { status, json, elapsedMs } = await post("/verify", requestTextOf(offer, credential), { routeId: context?.routeId ?? "-", operation: "facilitator_verify" }, verifyTimeoutMs);
      // `invalidReason` 等は結果に使わない（転送しない）。診断の記録は `invalidReason` を表で分類した token だけ（結果を作った後）。
      const result = status !== 200 || typeof json !== "object" || json === null || Array.isArray(json) ? { isValid: false } : { isValid: (json as Record<string, unknown>)["isValid"] === true };
      if (diagOn) emitInboundRoundTrip(diagnostics, { stage: "source_verify", facilitator: "x402", network: offer.network, response: verifyResponseClassOf(status, json), httpStatus: status, json, elapsedMs });
      return result;
    },

    async settle(offer: InboundOffer, credential: PaymentCredential, context?: InboundCallContext): Promise<SettleResult> {
      // 例外・タイムアウトは core が `unknown` にする。自動再 settle はしない。
      const routeId = context?.routeId ?? "-";
      // 返金先は、送る本文を組むのと同じ時点の credential・policy から読む（async 関数は最初の await まで同期で走る）。
      const payerPending = refundCandidateOf(offer, credential);
      const { status, json, elapsedMs } = await post("/settle", requestTextOf(offer, credential), { routeId, operation: "facilitator_settle" }, settleTimeoutMs);
      // 診断の記録は結果を作った後（追跡があればその後）に 1 回。分類は facilitator の応答の形だけ（追跡の結果は core の記録が持つ）。
      const emitResponse = (): void => {
        if (diagOn) emitInboundRoundTrip(diagnostics, { stage: "source_settle", facilitator: "x402", network: offer.network, response: settleResponseClassOf(offer, status, json), httpStatus: status, json, elapsedMs });
      };
      const record = (result: SettleResult): SettleResult => {
        emitResponse();
        return result;
      };
      const wellFormedSuccess =
        status === 200 && typeof json === "object" && json !== null && !Array.isArray(json)
          ? ((): string | undefined => {
              const record = json as Record<string, unknown>;
              if (record["success"] !== true || record["network"] !== offer.network) return undefined;
              const txRef = record["transaction"];
              return isSvmSignature(txRef) ? txRef : undefined;
            })()
          : undefined;
      if (wellFormedSuccess !== undefined) {
        return record(await withPayer({ outcome: "settled", txRef: wellFormedSuccess }, payerPending, routeId));
      }
      // 形どおりの成功でない。署名を含むなら期限つきの追跡（設計 §5.8）。含まなければ `unknown`。
      const signature = svmFollowUpSignatureOf(json, offer);
      if (signature === undefined) {
        return record({ outcome: "unknown", reason: "source_settle_unknown" });
      }
      // 追跡が投げても（sleep・report・onDiagnostic の失敗）、既に受け取った facilitator の応答の記録は残す。例外はそのまま投げ直す。
      let followed: SettleResult;
      try {
        followed = await followSignature(signature, routeId);
      } catch (error) {
        emitResponse();
        throw error;
      }
      return record(await withPayer(followed, payerPending, routeId));
    },
  };
}
