/**
 * 署名を返す形で、上流が MPP（Tempo `tempo/charge` の pull）のときの送信 rail
 * （`docs/handover-mpp-upstream-design.md` §4・§5.1、`docs/handover-mpp-upstream-tasks.md` M-T3）。
 *
 * ここにあるのは「探り・見積もり・大きさの上限・用意・署名」。署名は、署名口（`handover-tempo-signer.ts`、M-T4a）と
 * 署名のあとの独立の検査（`handover-tempo-check.ts`、M-T4b）を通ったものだけを credential にする。用意（`prepare`）は鍵を呼ばない。
 *
 * - SDK の client（`mppx/client` の `tempo.charge`）は使わない。取引 P は Router が全ての欄を決めて組む（設計 §5.2）。
 * - RPC は一覧の 4 つの読取だけ（`HANDOVER_TEMPO_RPC_METHODS`）。それ以外は接続の前に拒否する。
 * - Router は上流へ有料の要求を送らず、Tempo へ何も送出しない。
 */

import { Credential, type Challenge } from "mppx";
import { TxEnvelopeTempo } from "ox/tempo";
import { getAddress, keccak256, maxUint256, type Hex } from "viem";

import type { HandoverMppProfile, HandoverTempoConfig } from "../../config.js";
import { stableJson } from "../../core/intent.js";
import type { GuardedTransport } from "../../net/guarded-fetch.js";
import {
  HANDOVER_TEMPO_ABSENT_FIELDS,
  HANDOVER_TEMPO_MAX_CHALLENGE_ID_BYTES,
  type HandoverTempoAuthorizationRecord,
  type HandoverTempoDiscovery,
  type HandoverTempoRail,
  type PrepareFailure,
  type PrepareOutcome,
  type PreparedTempoTransaction,
  type PreparedTempoTransfer,
  type SignTempoOutcome,
} from "../../ports/handover-outbound.js";
import type { DestinationOffer, FeeEstimate, MppTempoCapability } from "../../ports/outbound.js";
import { checkRawPreparedTransfer } from "./handover-tempo-check.js";
import { createPreparedTempoSigner } from "./handover-tempo-signer.js";
import { baseFeeOf, chainIdOf, estimateTempoTransferFee, FeeEstimateError, feePerGasOf, MPP_DYNAMIC_DEFAULTS, TempoSigningRefusedError } from "./mpp-dynamic.js";
import { attributionMemoOf, expectedTransferDataOf } from "./private-mpp.js";
import { allowlistedRpcRequestOf, guardedTempoRpcOf, readTempoCandidates, type TempoCandidate } from "./tempo-shared.js";

/** この口が通す RPC のメソッド（設計 §4.3）。署名も送出もしない読取だけ。 */
export const HANDOVER_TEMPO_RPC_METHODS: ReadonlySet<string> = new Set(["eth_chainId", "eth_getBlockByNumber", "eth_estimateGas", "eth_fillTransaction"]);

/** P の各欄の最大（設計 §4.2）。用意はこれを超える P を作らない。大きさの上限もこの値で求める。 */
export const HANDOVER_TEMPO_LIMITS = Object.freeze({
  /** `gas ≤ 30,000,000`。 */
  maxGas: 30_000_000n,
  /** `maxFeePerGas < 2^64`。 */
  maxFeePerGasExclusive: 2n ** 64n,
  /** `validBefore < 2^40`。 */
  validBeforeExclusive: 2 ** 40,
  /** 見積もりに足す余裕（`mppx` の client と同じ）。 */
  gasCushion: 5_000n,
  /** Tempo の expiring nonce の `validBefore` の上限（ブロックの時刻から）。 */
  maxValiditySeconds: 300,
  /** `transferWithMemo(address,uint256,bytes32)` の calldata の長さ。 */
  calldataBytes: 100,
});

/** expiring nonce の nonceKey。 */
const EXPIRING_NONCE_KEY = maxUint256;
const AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,29})$/;

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) deepFreeze((value as Record<PropertyKey, unknown>)[key]);
  }
  return value;
}

/** `ceil(gas × maxFeePerGas / 10^12)`（`feeAsset` の base units）。 */
function feeOf(gas: bigint, maxFeePerGas: bigint): bigint {
  return (gas * maxFeePerGas + 10n ** 12n - 1n) / 10n ** 12n;
}

/** SDK の client と同じ `source`（`Proof.proofSource`。`mppx` は公開の入口から出していないので、同じ式を持つ。単体テストが SDK の値と一致を確かめる）。 */
export function tempoProofSourceOf(address: string, chainId: number): string {
  return `did:pkh:eip155:${String(chainId)}:${address}`;
}

/** credential（`Authorization` の値）を SDK の直列化の関数で組む（設計 §5.2）。challenge はそのまま（`opaque` を変えない）。 */
export function tempoCredentialOf(challenge: unknown, raw: Hex, sender: string, chainId: number): string {
  return Credential.serialize({ challenge: challenge as never, payload: { signature: raw, type: "transaction" }, source: tempoProofSourceOf(sender, chainId) } as never);
}

/** 各欄が最大の、形の正しい固定の署名を付けた署名済みの取引（設計 §4.2）。鍵は使わない。 */
export function maxSignedTempoTransferOf(chainId: number): Hex {
  const full = `0x${"ff".repeat(20)}` as Hex;
  return TxEnvelopeTempo.serialize(
    {
      type: "tempo",
      chainId,
      calls: [{ to: full, data: `0x${"ff".repeat(HANDOVER_TEMPO_LIMITS.calldataBytes)}`, value: 0n }],
      gas: HANDOVER_TEMPO_LIMITS.maxGas,
      maxFeePerGas: HANDOVER_TEMPO_LIMITS.maxFeePerGasExclusive - 1n,
      maxPriorityFeePerGas: 1n,
      nonce: 0n,
      nonceKey: EXPIRING_NONCE_KEY,
      validBefore: HANDOVER_TEMPO_LIMITS.validBeforeExclusive - 1,
      feeToken: full,
    } as never,
    { signature: { type: "secp256k1", signature: { r: 2n ** 256n - 1n, s: 2n ** 256n - 1n, yParity: 1 } } } as never,
  ) as Hex;
}

/**
 * この challenge の credential の長さ（バイト）の上限（設計 §4.2）: `raw` を長さが上限の仮の値にして、実際の関数で組んだ長さ。
 * 用意は上限を超える欄を持つ P を作らないので、実際の credential ≤ この値。
 */
export function credentialSizeBoundOf(challenge: unknown, sender: string, chainId: number): number {
  return Buffer.byteLength(tempoCredentialOf(challenge, maxSignedTempoTransferOf(chainId), sender, chainId));
}

export interface HandoverTempoOptions {
  readonly profiles: Readonly<Record<string, HandoverMppProfile>>;
  /** `handover.tempo`（寿命・ずれの許容・余白・大きさの上限）。 */
  readonly tempo: HandoverTempoConfig;
  /** 守られた transport（SSRF 防御 A）。探りと RPC の両方が乗る。 */
  readonly transport: GuardedTransport;
  readonly denyHosts?: readonly string[];
  /** 設定の運用者アドレス（そこへ払う challenge は候補にしない）。送信鍵と USDC の専用の受取先は自動で足す。 */
  readonly operatorAddresses?: readonly string[];
  readonly unpaidTimeoutMs?: number;
  readonly rpcTimeoutMs?: number;
  readonly rpcBudgetMs?: number;
  readonly estimateRpcTimeoutMs?: number;
  readonly estimateRpcBudgetMs?: number;
  /** 壁時計（ミリ秒）。既定 `Date.now`。 */
  readonly now?: () => number;
  /** 単調時計（ミリ秒）。既定 `performance.now`。 */
  readonly monotonicNow?: () => number;
}

/** `discover` が返す handle の中身。 */
interface DiscoveryHandle {
  readonly profileId: string;
  readonly candidates: readonly TempoCandidate[];
}

/** challenge の id が、署名の前の記録の行に書ける長さか（store の検査と同じ上限）。 */
function challengeIdRecordable(challenge: unknown): boolean {
  const id = (challenge as { readonly id?: unknown } | null)?.id;
  return typeof id === "string" && id !== "" && Buffer.byteLength(id, "utf8") <= HANDOVER_TEMPO_MAX_CHALLENGE_ID_BYTES;
}

export function createHandoverTempoRail(capability: MppTempoCapability, options: HandoverTempoOptions): HandoverTempoRail {
  const profiles = new Map(Object.entries(options.profiles));
  const { tempo, transport } = options;
  const denyHosts = options.denyHosts ?? [];
  const unpaidTimeoutMs = options.unpaidTimeoutMs ?? MPP_DYNAMIC_DEFAULTS.unpaidTimeoutMs;
  const rpcTimeoutMs = options.rpcTimeoutMs ?? MPP_DYNAMIC_DEFAULTS.rpcTimeoutMs;
  const rpcBudgetMs = options.rpcBudgetMs ?? MPP_DYNAMIC_DEFAULTS.rpcBudgetMs;
  const estimateRpcTimeoutMs = options.estimateRpcTimeoutMs ?? MPP_DYNAMIC_DEFAULTS.estimateRpcTimeoutMs;
  const estimateRpcBudgetMs = options.estimateRpcBudgetMs ?? MPP_DYNAMIC_DEFAULTS.estimateRpcBudgetMs;
  const now = options.now ?? Date.now;
  const monotonicNow = options.monotonicNow ?? ((): number => performance.now());
  /** `discover` が作った handle だけを受ける。 */
  const handles = new WeakSet<object>();
  /** `prepare` が返し、まだ `sign` に渡されていないもの。 */
  const preparedTransfers = new WeakSet<object>();

  function profileOf(profileId: string): HandoverMppProfile {
    const profile = profiles.get(profileId);
    if (profile === undefined) throw new Error("unknown handover mpp profile");
    return profile;
  }

  function senderOf(): Hex {
    return getAddress(capability.account.address);
  }

  /** 運用者の集合（設計 §4.1）: 送信鍵、USDC の専用の受取先（あれば）、設定の運用者アドレス。 */
  function operatorAddressesOf(profile: HandoverMppProfile): string[] {
    return [capability.account.address, ...(profile.source.payTo === undefined ? [] : [profile.source.payTo]), ...(options.operatorAddresses ?? [])];
  }

  function candidateOf(profileId: string, handle: unknown, offer: DestinationOffer): TempoCandidate | undefined {
    if (typeof handle !== "object" || handle === null || !handles.has(handle)) return undefined;
    const discovery = handle as DiscoveryHandle;
    if (discovery.profileId !== profileId) return undefined;
    const wanted = stableJson(offer);
    return discovery.candidates.find((candidate) => stableJson(candidate.offer) === wanted);
  }

  /** challenge から決まる実際の calldata（memo は challenge の id と realm に束縛）。 */
  function transferOf(candidate: TempoCandidate): { readonly data: Hex; readonly memo: Hex } {
    const challenge = candidate.challenge as unknown as { readonly id: string; readonly realm: string };
    const memo = attributionMemoOf(challenge.id, challenge.realm);
    return { data: expectedTransferDataOf(candidate.offer.payTo, BigInt(candidate.offer.amount), memo), memo };
  }

  /** ガスの見積もり（実際の calldata、一覧の読取だけ）。返すのは見積もりのまま（余裕は呼び出し側が足す）。 */
  function estimate(profileId: string, profile: HandoverMppProfile, data: Hex): Promise<FeeEstimate> {
    return estimateTempoTransferFee({
      capability,
      transport,
      chainId: chainIdOf(profile.destination.network),
      asset: getAddress(profile.destination.asset),
      feeToken: getAddress(profile.destination.feeAsset),
      data,
      routeId: profileId,
      estimateRpcTimeoutMs,
      estimateRpcBudgetMs,
      now,
      allowedMethods: HANDOVER_TEMPO_RPC_METHODS,
    });
  }

  return {
    rail: "mpp",

    async discover(profileId, target): Promise<HandoverTempoDiscovery> {
      const profile = profileOf(profileId);
      const chainId = chainIdOf(profile.destination.network);
      const sender = senderOf();
      const found = await readTempoCandidates({
        transport,
        denyHosts,
        unpaidTimeoutMs,
        now,
        profile,
        operatorAddresses: operatorAddressesOf(profile),
        target,
        // 診断の `op` は x402 の受け渡しの探りと同じ値（集合にある値だけを使う）。
        ctx: { routeId: profileId, operation: "challenge" },
        label: "handover mpp probe",
        requireExpiry: true,
      });
      // 大きさの見積もりが上限を超える challenge は候補から外す（設計 §4.2）。
      // id が記録の行の上限より長い challenge も外す（支払いの後に署名の前の記録が書けなくなるのを、注文の前に防ぐ）。
      const candidates = found.filter((candidate) => challengeIdRecordable(candidate.challenge) && credentialSizeBoundOf(candidate.challenge, sender, chainId) <= tempo.maxCredentialBytes);
      const handle: DiscoveryHandle = deepFreeze({ profileId, candidates: candidates.map((candidate) => ({ ...candidate, challenge: structuredClone(candidate.challenge), offer: structuredClone(candidate.offer) })) });
      handles.add(handle);
      return { offers: handle.candidates.map((candidate) => candidate.offer), challenge: handle };
    },

    async estimateFee(profileId, offer, challenge): Promise<FeeEstimate> {
      const profile = profileOf(profileId);
      const candidate = candidateOf(profileId, challenge, offer);
      if (candidate === undefined) throw new FeeEstimateError("fee_estimate_offer_invalid");
      const estimated = await estimate(profileId, profile, transferOf(candidate).data);
      // 用意と同じ規則（見積もり + 5,000）で上限を出す（設計 §5.1 の 3）。
      const gas = BigInt(estimated.gas) + HANDOVER_TEMPO_LIMITS.gasCushion;
      const maxFeePerGas = BigInt(estimated.maxFeePerGas);
      if (gas > HANDOVER_TEMPO_LIMITS.maxGas || maxFeePerGas >= HANDOVER_TEMPO_LIMITS.maxFeePerGasExclusive) throw new FeeEstimateError("fee_estimate_unavailable");
      return { gas: gas.toString(), maxFeePerGas: estimated.maxFeePerGas, bound: feeOf(gas, maxFeePerGas).toString(), viaFillTransaction: estimated.viaFillTransaction };
    },

    sizeBound(profileId, offer, challenge): number | undefined {
      const profile = profileOf(profileId);
      const candidate = candidateOf(profileId, challenge, offer);
      if (candidate === undefined) return undefined;
      return credentialSizeBoundOf(candidate.challenge, senderOf(), chainIdOf(profile.destination.network));
    },

    async prepare(args): Promise<PrepareOutcome> {
      const no = (reason: PrepareFailure): PrepareOutcome => ({ ok: false, reason });
      const profile = profileOf(args.profileId);
      const chainId = chainIdOf(profile.destination.network);
      const sender = senderOf();

      // 1. 保存した offer と一致する challenge。cap は設定の上限の内。
      const candidate = candidateOf(args.profileId, args.challenge, args.offer);
      if (candidate === undefined || candidate.expiresAt === undefined || !challengeIdRecordable(candidate.challenge)) return no("offer_unavailable");
      if (!AMOUNT_PATTERN.test(args.maxFee) || BigInt(args.maxFee) > BigInt(profile.destination.maxFee)) return no("offer_unavailable");
      const cap = BigInt(args.maxFee);
      const challengeExpiresAtMs = candidate.expiresAt;
      const sizeBound = credentialSizeBoundOf(candidate.challenge, sender, chainId);
      if (sizeBound > tempo.maxCredentialBytes) return no("credential_too_large");
      const { data, memo } = transferOf(candidate);
      if ((data.length - 2) / 2 !== HANDOVER_TEMPO_LIMITS.calldataBytes) return no("credential_too_large");

      // 3. ガスの上限: 実際の calldata での見積もり + 5,000（注文の時点の見積もりは流用しない）。
      //    見積もりの関数は自分でもブロックを読む（viem に渡す単価のため）。P の単価と時刻は、下の 2 の読取だけから決める。
      let gas: bigint;
      try {
        gas = BigInt((await estimate(args.profileId, profile, data)).gas) + HANDOVER_TEMPO_LIMITS.gasCushion;
      } catch (error) {
        return no(error instanceof FeeEstimateError && error.reason === "fee_estimate_capability_unsupported" ? "destination_capability_unsupported" : "fee_estimate_unavailable");
      }
      if (gas <= 0n || gas > HANDOVER_TEMPO_LIMITS.maxGas) return no("fee_over_cap");

      // 2. ブロックを 1 回読む: baseFee と時刻。読んだ時刻を壁時計と単調時計の両方で控える。
      let block: unknown;
      try {
        const rpc = await guardedTempoRpcOf({ capability, transport, chainId, rpcTimeoutMs, ctx: { routeId: args.profileId, operation: "rpc" } });
        if (rpc === undefined) return no("destination_capability_unsupported");
        const request = allowlistedRpcRequestOf(rpc.request, { allowedMethods: HANDOVER_TEMPO_RPC_METHODS, now, deadlineMs: now() + rpcBudgetMs, refusal: "handover_rpc_method_refused" });
        block = await request({ method: "eth_getBlockByNumber", params: ["latest", false] });
      } catch {
        return no("chain_time_unavailable");
      }
      const readAtWallMs = now();
      const readAtMonotonicMs = monotonicNow();
      let baseFee: bigint;
      let timestamp: number;
      try {
        baseFee = baseFeeOf(block);
        const rawTimestamp: unknown = (block as Record<string, unknown>)["timestamp"];
        if (typeof rawTimestamp !== "string" || !/^0x[0-9a-fA-F]{1,10}$/.test(rawTimestamp)) throw new Error("block has no timestamp");
        timestamp = Number(BigInt(rawTimestamp));
        if (timestamp <= 0) throw new Error("block timestamp is not positive");
      } catch {
        return no("chain_time_unavailable");
      }
      const nowSeconds = Math.floor(readAtWallMs / 1000);
      if (Math.abs(timestamp - nowSeconds) > tempo.blockSkewToleranceSeconds) return no("chain_time_unavailable");

      // 単価: priority 1、`min(feePerGasOf(baseFee), floor(cap × 10^12 / gas))`。baseFee を割れば失敗。合計は cap の内。
      const affordable = (cap * 10n ** 12n) / gas;
      const wanted = feePerGasOf(baseFee);
      const maxFeePerGas = wanted < affordable ? wanted : affordable;
      if (maxFeePerGas < baseFee || maxFeePerGas >= HANDOVER_TEMPO_LIMITS.maxFeePerGasExclusive || feeOf(gas, maxFeePerGas) > cap) return no("fee_over_cap");

      // 4. validBefore = min((a) 今 + 寿命, (b) challenge の期限, (c) ブロックの時刻 + 300 − 余白)。
      const validBefore = Math.min(
        nowSeconds + tempo.credentialLifetimeSeconds,
        Math.floor(challengeExpiresAtMs / 1000),
        timestamp + HANDOVER_TEMPO_LIMITS.maxValiditySeconds - tempo.validityMarginSeconds,
      );
      if (!Number.isSafeInteger(validBefore) || validBefore <= 0 || validBefore >= HANDOVER_TEMPO_LIMITS.validBeforeExclusive) return no("credential_lifetime");
      // 5. 残り。発行の期限を過ぎていれば用意しない。
      const expiresAtMs = Math.min(validBefore * 1000, challengeExpiresAtMs);
      if (expiresAtMs - readAtWallMs < tempo.minCredentialLifetimeMs || readAtWallMs >= args.issueBy) return no("credential_lifetime");

      // 6. P（切り離した、深く不変の写し）。
      const asset = getAddress(profile.destination.asset);
      const feeToken = getAddress(profile.destination.feeAsset);
      const transaction: PreparedTempoTransaction = deepFreeze({
        type: "tempo",
        chainId,
        calls: [{ to: asset, data, value: 0n }],
        gas,
        maxFeePerGas,
        maxPriorityFeePerGas: 1n,
        nonce: 0,
        nonceKey: EXPIRING_NONCE_KEY,
        validBefore,
        feeToken,
      });
      const signPayload = TxEnvelopeTempo.getSignPayload(transaction as never) as Hex;
      const unsigned = TxEnvelopeTempo.serialize(transaction as never) as Hex;
      const challenge = candidate.challenge as unknown as Challenge.Challenge & { readonly id: string };
      const record: HandoverTempoAuthorizationRecord = {
        rv: 1,
        network: profile.destination.network,
        chainId,
        from: sender,
        to: asset,
        data,
        value: "0",
        feeToken,
        gas: gas.toString(),
        maxFeePerGas: maxFeePerGas.toString(),
        maxPriorityFeePerGas: "1",
        nonce: "0",
        nonceKey: `0x${EXPIRING_NONCE_KEY.toString(16)}`,
        validBefore,
        absent: [...HANDOVER_TEMPO_ABSENT_FIELDS],
        unsigned,
        signPayload,
        challengeId: challenge.id,
        challengeExpiresAtMs,
        recipient: getAddress(candidate.offer.payTo),
        amount: candidate.offer.amount,
        memo,
      };
      const prepared: PreparedTempoTransfer = deepFreeze({
        profileId: args.profileId,
        transaction,
        sender,
        signPayload,
        unsigned,
        challenge: structuredClone(candidate.challenge),
        challengeId: challenge.id,
        challengeExpiresAtMs,
        expiresAtMs,
        block: { timestamp, readAtWallMs, readAtMonotonicMs },
        sizeBound,
        record,
      });
      preparedTransfers.add(prepared);
      return { ok: true, prepared };
    },

    async sign(prepared, signOptions): Promise<SignTempoOutcome> {
      // この rail の用意が返したものだけ、1 つにつき 1 回（写し・作り直した object は受けない）。
      if (typeof prepared !== "object" || prepared === null || !preparedTransfers.has(prepared)) return { ok: false, reason: "handover_prepared_unknown", signed: false };
      preparedTransfers.delete(prepared);
      // 対応する鍵は、viem の秘密鍵の local account だけ（渡した serializer の結果の keccak に、その場で署名する実装）。
      // 一般の Account は、serializer を使わない・別の hash の取り方をすることがあり、署名口の保証が成り立たない。
      // この 2 つの印は実装を証明しない: 鍵の object を正しく作り、作った後に変えないことは、合成の側（`main.ts`）の前提。
      // 鍵の object と関数は、待ちの前にここで 1 度だけ読む（待ちの間に capability を差し替えられても、読み直さない）。
      const heldAccount = capability.account;
      const held = heldAccount as { readonly type?: unknown; readonly source?: unknown };
      if (held.type !== "local" || held.source !== "privateKey") return { ok: false, reason: "handover_sign_key_unsupported", signed: false };
      const heldSignTransaction = heldAccount.signTransaction;
      if (typeof heldSignTransaction !== "function") return { ok: false, reason: "handover_sign_key_unavailable", signed: false };
      // 元の鍵が呼ばれたかを記すだけの面（署名の対象は署名口が決める）。`signed` は、鍵の関数を呼ぶ直前に立てる。
      let signed = false;
      const key = {
        address: heldAccount.address,
        signTransaction: (transaction: never, keyOptions?: never): Promise<Hex> => {
          signed = true;
          return heldSignTransaction.call(heldAccount, transaction, keyOptions) as Promise<Hex>;
        },
      };
      const signer = createPreparedTempoSigner({ account: key, prepared, beforeSign: signOptions.beforeSign, now, monotonicNow, issueBy: signOptions.issueBy, limits: { minCredentialLifetimeMs: tempo.minCredentialLifetimeMs } });
      let raw: Hex;
      try {
        // 署名の要求は P そのもの（設計 §5.2）。
        raw = await signer.sign(prepared.transaction);
      } catch (error) {
        return { ok: false, reason: error instanceof TempoSigningRefusedError ? error.reason : "handover_sign_failed", signed };
      }
      // 独立の検査（2 つ目の守り）。外れたら値を渡さない。
      let value: string;
      try {
        value = tempoCredentialOf(prepared.challenge, raw, prepared.sender, prepared.transaction.chainId);
      } catch {
        return { ok: false, reason: "handover_credential_unserializable", signed };
      }
      const checked = checkRawPreparedTransfer(raw, prepared, { value, maxCredentialBytes: tempo.maxCredentialBytes });
      if (!checked.ok) return { ok: false, reason: `handover_check_${checked.reason}`, signed };
      return { ok: true, issued: { name: "Authorization", value, expiresAtMs: prepared.expiresAtMs, expectedRef: keccak256(raw) } };
    },
  };
}
