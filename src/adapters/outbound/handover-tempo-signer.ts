/**
 * 署名を返す形（上流が MPP）の署名口（`docs/handover-mpp-upstream-design.md` §5.3 の前半、`docs/handover-mpp-upstream-tasks.md` M-T4a）。
 *
 * 既存の `createGuardedTempoAccount`（SDK が組んだ取引を検査して組み直す口）とは別物で、そちらは 1 行も変えない。こちらは:
 *
 * - 署名の要求は、用意（`prepare`）が作った取引 P **そのもの**だけ。1 欄でも違えば、元の鍵を呼ばずに投げる。
 * - 1 つの用意に署名は高々 1 回。2 回目以降の呼び出しは、1 回目が失敗していても拒否する。
 * - 鍵を呼ぶ前に、記録（`beforeSign`。journal の行の fsync まで）を待つ。失敗すれば鍵を呼ばない。
 * - 待ちのあと、時刻をもう一度確かめる（P は計算し直さない）。外れたら鍵を呼ばない。
 * - 元の鍵に渡す object は、用意の不変の写しだけから、その時点で新しく組む（渡された `request` は比較にしか使わない）。
 * - 鍵が署名する対象は、用意が記録した `unsigned` のバイト列そのもの（鍵に渡す serializer は、渡された取引を読まずにそれを返す）。
 */

import { Address, Secp256k1 } from "ox";
import { TxEnvelopeTempo } from "ox/tempo";
import { keccak256, type Hex } from "viem";

import type { HandoverTempoAuthorizationRecord, PreparedTempoTransfer } from "../../ports/handover-outbound.js";
import { TempoSigningRefusedError } from "./mpp-dynamic.js";

/** 鍵を呼ぶ直前の再確認の定数（設計 §5.3 の 4）。 */
export const HANDOVER_TEMPO_SIGN_LIMITS = Object.freeze({
  /** ブロックの控えの新しさ（単調時計）。 */
  maxPreparedAgeMs: 10_000,
  /** 壁時計の経過と単調時計の経過の差の許容（進む・戻るのどちらも）。 */
  maxClockDriftMs: 2_000,
  /** `validBefore ≤ 今 + 300 秒`。 */
  maxValiditySeconds: 300,
});

const TRANSACTION_KEYS: readonly string[] = ["calls", "chainId", "feeToken", "gas", "maxFeePerGas", "maxPriorityFeePerGas", "nonce", "nonceKey", "type", "validBefore"];
const CALL_KEYS: readonly string[] = ["data", "to", "value"];
/** 鍵が返す署名の r・s（32 バイトの 16 進）。 */
const HEX_32 = /^0x[0-9a-fA-F]{64}$/;

/**
 * 組み込みの prototype が、この module の読み込みの時から増えていないこと。
 * 鍵（viem の local account）は、内部で普通の object を署名ライブラリに渡す。`Object.prototype` に欄（例: `prehash`）を足されると、
 * 署名ライブラリが別の hash に署名する（レビュー R-c 1 の 3 回目）。鍵の内部は外から固められないので、足されていたら鍵を呼ばない。
 */
const BUILTIN_PROTOTYPES: readonly object[] = [Object.prototype, Array.prototype, Function.prototype];
const BUILTIN_BASELINE: readonly ReadonlySet<string | symbol>[] = BUILTIN_PROTOTYPES.map((prototype) => new Set(Reflect.ownKeys(prototype)));
export function builtinPrototypesPristine(): boolean {
  return BUILTIN_PROTOTYPES.every((prototype, index) => {
    const keys = Reflect.ownKeys(prototype);
    const baseline = BUILTIN_BASELINE[index]!;
    return keys.length === baseline.size && keys.every((key) => baseline.has(key));
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 自分の鍵の集合が `expected` ちょうど（symbol の鍵・余分な鍵・足りない鍵があれば偽）。 */
function hasExactlyKeys(value: object, expected: readonly string[]): boolean {
  const keys = Reflect.ownKeys(value);
  if (keys.length !== expected.length) return false;
  return keys.every((key) => typeof key === "string" && expected.includes(key));
}

function sameAddress(a: unknown, b: string): boolean {
  return typeof a === "string" && a.toLowerCase() === b.toLowerCase();
}

/**
 * 要求が P と完全一致か（設計 §5.3 の 2）。各欄は 1 度だけ読み、厳密に比べる（bigint は値、address は小文字化、ほかは `===`）。
 * 加えて、読んだ値だけで組んだ写しの直列化が `prepared.unsigned` と一致すること。読めない・投げる要求は偽。
 */
export function requestMatchesPrepared(request: unknown, prepared: PreparedTempoTransfer): boolean {
  try {
    if (!isRecord(request) || !hasExactlyKeys(request, TRANSACTION_KEYS)) return false;
    const expected = prepared.transaction;
    const read = {
      type: request["type"],
      chainId: request["chainId"],
      calls: request["calls"],
      gas: request["gas"],
      maxFeePerGas: request["maxFeePerGas"],
      maxPriorityFeePerGas: request["maxPriorityFeePerGas"],
      nonce: request["nonce"],
      nonceKey: request["nonceKey"],
      validBefore: request["validBefore"],
      feeToken: request["feeToken"],
    };
    if (read.type !== expected.type || read.chainId !== expected.chainId) return false;
    if (read.gas !== expected.gas || read.maxFeePerGas !== expected.maxFeePerGas || read.maxPriorityFeePerGas !== expected.maxPriorityFeePerGas) return false;
    if (read.nonce !== expected.nonce || read.nonceKey !== expected.nonceKey || read.validBefore !== expected.validBefore) return false;
    if (!sameAddress(read.feeToken, expected.feeToken)) return false;
    // 呼び出しは 1 件だけ。配列の自分の鍵は "0" と "length" ちょうど。
    if (!Array.isArray(read.calls) || !hasExactlyKeys(read.calls, ["0", "length"]) || read.calls.length !== 1) return false;
    const call: unknown = read.calls[0];
    if (!isRecord(call) || !hasExactlyKeys(call, CALL_KEYS)) return false;
    const readCall = { to: call["to"], data: call["data"], value: call["value"] };
    const expectedCall = expected.calls[0];
    if (!sameAddress(readCall.to, expectedCall.to) || readCall.data !== expectedCall.data || readCall.value !== expectedCall.value) return false;
    // 読んだ値だけで組んだ写しを直列化する（`request` をもう一度読まない）。
    const snapshot = { ...read, calls: [readCall] };
    return TxEnvelopeTempo.serialize(snapshot as never) === prepared.unsigned;
  } catch {
    return false;
  }
}

/** 元の鍵（viem の local account のうち、ここで使う面だけ）。 */
export interface TempoSigningKey {
  readonly address: string;
  readonly signTransaction?: ((transaction: never, options?: never) => Promise<Hex>) | undefined;
}

export interface PreparedTempoSignerArgs {
  readonly account: TempoSigningKey;
  readonly prepared: PreparedTempoTransfer;
  /** 署名の前の記録（journal の行 `handover_tempo_authorization` を書き、fsync まで待つ）。投げたら鍵を呼ばない。 */
  readonly beforeSign: (record: HandoverTempoAuthorizationRecord) => Promise<void>;
  /** 壁時計（ミリ秒）。 */
  readonly now: () => number;
  /** 単調時計（ミリ秒）。用意が控えを取ったのと同じ時計。 */
  readonly monotonicNow: () => number;
  /** 発行の絶対期限（ミリ秒）。 */
  readonly issueBy: number;
  readonly limits: { readonly minCredentialLifetimeMs: number };
}

export interface PreparedTempoSigner {
  /** 要求が P と完全一致のときだけ、記録 → 再確認 → 鍵の呼び出しをこの順に 1 回だけ行い、署名済みの取引（raw）を返す。 */
  sign(request: unknown): Promise<Hex>;
}

export function createPreparedTempoSigner(args: PreparedTempoSignerArgs): PreparedTempoSigner {
  const { account, prepared, beforeSign, now, monotonicNow, issueBy, limits } = args;
  let called = false;
  return {
    async sign(request: unknown): Promise<Hex> {
      // 1. 1 つの用意に署名は高々 1 回。
      if (called) throw new TempoSigningRefusedError("handover_sign_repeated");
      called = true;
      // 2. 要求が P と完全一致。送金元は用意の時と同じ鍵。
      if (!requestMatchesPrepared(request, prepared)) throw new TempoSigningRefusedError("handover_sign_request_mismatch");
      if (!sameAddress(account.address, prepared.sender)) throw new TempoSigningRefusedError("handover_sign_sender_mismatch");
      const signTransaction = account.signTransaction;
      if (typeof signTransaction !== "function") throw new TempoSigningRefusedError("handover_sign_key_unavailable");
      // 3. 記録（fsync まで）。失敗したら鍵を呼ばない。
      try {
        await beforeSign(prepared.record);
      } catch {
        throw new TempoSigningRefusedError("handover_sign_record_failed");
      }
      // 4. 鍵を呼ぶ直前の再確認（3 の待ちの後。P は計算し直さない）。ここから鍵の呼び出しまで、待ちは無い。
      const transaction = prepared.transaction;
      const nowMs = now();
      const age = monotonicNow() - prepared.block.readAtMonotonicMs;
      if (!Number.isFinite(nowMs) || !Number.isFinite(age)) throw new TempoSigningRefusedError("handover_sign_clock");
      if (nowMs >= issueBy) throw new TempoSigningRefusedError("handover_sign_issue_deadline");
      if (Math.min(transaction.validBefore * 1000, prepared.challengeExpiresAtMs) - nowMs < limits.minCredentialLifetimeMs) throw new TempoSigningRefusedError("handover_sign_lifetime");
      if (transaction.validBefore > Math.floor(nowMs / 1000) + HANDOVER_TEMPO_SIGN_LIMITS.maxValiditySeconds) throw new TempoSigningRefusedError("handover_sign_validity");
      if (age < 0 || age > HANDOVER_TEMPO_SIGN_LIMITS.maxPreparedAgeMs) throw new TempoSigningRefusedError("handover_sign_prepared_stale");
      if (Math.abs(nowMs - prepared.block.readAtWallMs - age) > HANDOVER_TEMPO_SIGN_LIMITS.maxClockDriftMs) throw new TempoSigningRefusedError("handover_sign_clock");
      // 5. 鍵に渡す object は、用意の不変の写しだけから、ここで新しく組む（prototype を持たない、凍結した object）。
      const call = transaction.calls[0];
      const bare = <T extends object>(fields: T): T => Object.freeze(Object.assign(Object.create(null) as T, fields));
      const fresh = bare({
        type: transaction.type,
        chainId: transaction.chainId,
        calls: Object.freeze([bare({ to: call.to, data: call.data, value: call.value })]),
        gas: transaction.gas,
        maxFeePerGas: transaction.maxFeePerGas,
        maxPriorityFeePerGas: transaction.maxPriorityFeePerGas,
        nonce: transaction.nonce,
        nonceKey: transaction.nonceKey,
        validBefore: transaction.validBefore,
        feeToken: transaction.feeToken,
      });
      // 署名の対象のバイト列は、用意が記録した `unsigned` そのもの: その hash が記録した `signPayload` であることを確かめる。
      const signable = prepared.unsigned;
      let consistent: boolean;
      try {
        consistent = TxEnvelopeTempo.serialize(fresh as never) === signable && keccak256(signable) === prepared.signPayload;
      } catch {
        consistent = false;
      }
      if (!consistent) throw new TempoSigningRefusedError("handover_sign_request_mismatch");
      if (!builtinPrototypesPristine()) throw new TempoSigningRefusedError("handover_sign_environment");
      /**
       * 鍵に渡す serializer は、**渡された取引を読まない**。署名の対象として返すのは、上で確かめたバイト列（`signable`）だけ。
       * viem の local account は `keccak256(await serializer(transaction))` に署名し、内部で取引を普通の object に写し直すので、
       * Tempo の serializer をそのまま渡すと、待ちの間に `Object.prototype` に足された欄（状態を持つ getter を含む）が署名の対象に入り得る
       * （レビュー R-c 1。null prototype・凍結だけでは塞げない）。この形なら、取引の欄を経由して署名の対象が変わることは無い。
       *
       * **守りの境界**（無条件の保証ではない）: 前提は、(1) この module の読み込みの時点で組み込みが汚れていない、(2) 組み込みの関数そのもの
       * （`String.prototype.slice`・`Object.assign` など）や global が差し替えられていない、(3) 鍵が本物の viem の秘密鍵の local account で、
       * 作った後に変えられていない、(4) serializer を返してから鍵の内部が署名ライブラリを呼ぶまでの 1 回の待ちに、他の code が割り込まない。
       * どれも「Router の process の中で任意の code が動く」場合で、その code は鍵を直接呼べる。この層が塞ぐのは、欄・option の継承による汚染まで。
       * 前提が破れて別の hash に署名された場合も、下の復元の検査が署名を返さない（ただし鍵は呼ばれた後で、復元も同じ前提に立つ）。
       * 署名のあとの直列化も、渡された取引ではなく、上で組んだ写しと署名の値だけから組む。
       */
      const boundSerializer = (_transaction: unknown, signature?: unknown): Hex => {
        if (signature === undefined) {
          // 鍵が hash を取る直前にも、もう一度確かめる（ここから署名ライブラリの呼び出しまでは、鍵の内部の 1 回の待ちだけ）。
          if (!builtinPrototypesPristine()) throw new TempoSigningRefusedError("handover_sign_environment");
          return signable;
        }
        const { r, s, yParity } = signature as { readonly r?: unknown; readonly s?: unknown; readonly yParity?: unknown };
        if (typeof r !== "string" || typeof s !== "string" || !HEX_32.test(r) || !HEX_32.test(s) || (yParity !== 0 && yParity !== 1)) {
          throw new TempoSigningRefusedError("handover_sign_signature_malformed");
        }
        return TxEnvelopeTempo.serialize(fresh as never, { signature: { type: "secp256k1", signature: { r: BigInt(r), s: BigInt(s), yParity } } } as never) as Hex;
      };
      // 鍵の呼び出しはここだけ。
      const raw = await signTransaction.call(account, fresh as never, bare({ serializer: boundSerializer }) as never);
      // 鍵が実際に署名した hash が `signPayload` であること（署名から復元した送金元が、用意の時の鍵）。
      // 渡した serializer を使わない鍵・別の hash の取り方をする鍵は、ここで外れる。外れた署名は返さない（鍵は呼ばれた後）。
      let recovered: unknown;
      try {
        const envelope = TxEnvelopeTempo.deserialize(raw as never) as unknown as { readonly signature?: { readonly type?: unknown; readonly signature?: never } };
        if (envelope.signature?.type !== "secp256k1") throw new Error("signature type");
        recovered = Address.fromPublicKey(Secp256k1.recoverPublicKey({ payload: prepared.signPayload, signature: envelope.signature.signature as never }));
      } catch {
        recovered = undefined;
      }
      if (!sameAddress(recovered, prepared.sender)) throw new TempoSigningRefusedError("handover_sign_digest_mismatch");
      return raw;
    },
  };
}
