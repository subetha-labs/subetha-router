/**
 * 署名を返す形（credential handover）で、上流が MPP（Tempo `tempo/charge` の pull）のときの送信 adapter 面
 * （`docs/handover-mpp-upstream-design.md` §4・§5、`docs/handover-mpp-upstream-tasks.md` M-T3）。
 *
 * 秘匿購入の口（`PrivateOutboundRail`）との違い: 発行を「用意（`prepare`。署名しない）」と「署名（`sign`。M-T4a）」に分ける。用意が作る取引 P は
 * Router が全ての欄を決め、深く不変の写しとして返す。署名の要求は P そのものだけ。
 *
 * Router は上流へ有料の要求を送らず、Tempo へ何も送出しない。
 */

import type { DestinationOffer, FeeEstimate, UpstreamTarget } from "./outbound.js";

type Hex = `0x${string}`;

/** Router が組む取引 P（設計 §5.1 の 6）。ここに無い欄は「無い」ことが決まっている。 */
export interface PreparedTempoTransaction {
  readonly type: "tempo";
  readonly chainId: number;
  readonly calls: readonly [{ readonly to: Hex; readonly data: Hex; readonly value: 0n }];
  readonly gas: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: 1n;
  readonly nonce: 0;
  readonly nonceKey: bigint;
  readonly validBefore: number;
  readonly feeToken: Hex;
}

/** P に無いことを記録する欄（設計 §5.4）。 */
export const HANDOVER_TEMPO_ABSENT_FIELDS = Object.freeze(["validAfter", "accessList", "keyAuthorization", "authorizationList", "feePayerSignature"] as const);

/**
 * challenge の id の長さの上限（バイト）。journal の行の検査（store）と、候補の選別・用意（rail）が同じ値を使う:
 * これを超える id の challenge は候補にしない（注文を作らない）ので、支払いの後に記録が書けなくなることは無い。
 */
export const HANDOVER_TEMPO_MAX_CHALLENGE_ID_BYTES = 512;

/** 署名の前の記録（journal の行 `handover_tempo_authorization` の中身。設計 §5.4）。どれもチェーンに出る公開の値。 */
export interface HandoverTempoAuthorizationRecord {
  readonly rv: 1;
  readonly network: string;
  readonly chainId: number;
  readonly from: string;
  /** 資産（TIP-20 の contract）。 */
  readonly to: string;
  /** calldata の全体。 */
  readonly data: string;
  readonly value: "0";
  readonly feeToken: string;
  readonly gas: string;
  readonly maxFeePerGas: string;
  readonly maxPriorityFeePerGas: string;
  readonly nonce: "0";
  /** 16 進。 */
  readonly nonceKey: string;
  readonly validBefore: number;
  readonly absent: readonly string[];
  /** 署名の前の直列化の全体。 */
  readonly unsigned: string;
  readonly signPayload: string;
  readonly challengeId: string;
  readonly challengeExpiresAtMs: number;
  /** `data` の写し（運用者が読むため）。 */
  readonly recipient: string;
  readonly amount: string;
  readonly memo: string;
}

/** 用意の結果（深く不変）。`sign` に渡す。 */
export interface PreparedTempoTransfer {
  readonly profileId: string;
  readonly transaction: PreparedTempoTransaction;
  /** 送金元（Router の送信鍵のアドレス）。 */
  readonly sender: Hex;
  /** 署名の対象の hash（`TxEnvelopeTempo.getSignPayload(P)`）。 */
  readonly signPayload: Hex;
  /** 署名の前の直列化（`TxEnvelopeTempo.serialize(P)`）。 */
  readonly unsigned: Hex;
  /** 読み直しで選んだ challenge の写し（`opaque` を変えない）。 */
  readonly challenge: unknown;
  readonly challengeId: string;
  readonly challengeExpiresAtMs: number;
  /** `min(validBefore × 1000, challenge の期限)`。 */
  readonly expiresAtMs: number;
  /** ブロックの控え（設計 §5.1 の 2）。 */
  readonly block: { readonly timestamp: number; readonly readAtWallMs: number; readonly readAtMonotonicMs: number };
  /** この challenge の credential の長さの上限（設計 §4.2）。 */
  readonly sizeBound: number;
  readonly record: HandoverTempoAuthorizationRecord;
}

/** 用意が失敗した理由（どれも署名の前。Router は署名を作っていない）。 */
export type PrepareFailure =
  /** 保存した offer と一致する challenge が無い、cap が設定の上限を超える。 */
  | "offer_unavailable"
  | "destination_capability_unsupported"
  /** ブロックを読めない、時刻がずれている。 */
  | "chain_time_unavailable"
  /** ガスの見積もりが取れない（RPC の失敗）。 */
  | "fee_estimate_unavailable"
  /** ガスの上限が最大の外、単価が cap に収まらない。 */
  | "fee_over_cap"
  /** 残りの寿命が足りない、`validBefore` が上限の外。 */
  | "credential_lifetime"
  /** credential の長さの見積もりが上限を超える。 */
  | "credential_too_large";

export type PrepareOutcome = { readonly ok: true; readonly prepared: PreparedTempoTransfer } | { readonly ok: false; readonly reason: PrepareFailure };

/** 探りの結果。`challenge` は adapter 内の不透明な handle（`discover` が作ったものだけを `prepare`・`estimateFee`・`sizeBound` が受ける）。 */
export interface HandoverTempoDiscovery {
  readonly offers: readonly DestinationOffer[];
  readonly challenge: unknown;
}

export interface PrepareTempoArgs {
  readonly profileId: string;
  /** 注文に保存した offer（読み直しの候補と `stableJson` で一致するものを選ぶ）。 */
  readonly offer: DestinationOffer;
  /** 読み直し（`discover`）で得た handle。 */
  readonly challenge: unknown;
  /** 注文に結び付けたガス代の上限（cap）。`destination.maxFee` 以下。 */
  readonly maxFee: string;
  /** 発行の絶対期限（ミリ秒）。 */
  readonly issueBy: number;
}

/** 発行した credential（設計 §5.2）。`value` は bearer: journal・射影・診断に書かない。 */
export interface IssuedTempoCredential {
  readonly name: "Authorization";
  readonly value: string;
  /** `min(validBefore × 1000, challenge の期限)`。 */
  readonly expiresAtMs: number;
  /** 署名済みの取引の keccak（Provider の領収の `reference` と照合する値）。 */
  readonly expectedRef: string;
}

export type SignTempoOutcome =
  | { readonly ok: true; readonly issued: IssuedTempoCredential }
  /** `signed`: 元の鍵が呼ばれた後の失敗か（Router は何も送っていないが、署名が存在し得る。core は発行の予約の後なのでどちらも `unknown` に写す）。 */
  | { readonly ok: false; readonly reason: string; readonly signed: boolean };

export interface SignTempoOptions {
  /** 署名の前の記録（journal の行 `handover_tempo_authorization` を書き、fsync まで待つ）。投げたら鍵は呼ばれない。 */
  readonly beforeSign: (record: HandoverTempoAuthorizationRecord) => Promise<void>;
  /** 発行の絶対期限（ミリ秒）。 */
  readonly issueBy: number;
}

export interface HandoverTempoRail {
  readonly rail: "mpp";
  /**
   * 本文に依存しない未払いの探り（GET）。pull で払え、期限があり、credential の長さの見積もりが上限の内の challenge だけを、上流の順で返す。
   */
  discover(profileId: string, target: UpstreamTarget): Promise<HandoverTempoDiscovery>;
  /** 手数料の見積もり（読取の RPC だけ。一覧の 4 つ）。`gas` は見積もり + 5,000、`bound` はその `gas` で出す。 */
  estimateFee(profileId: string, offer: DestinationOffer, challenge: unknown): Promise<FeeEstimate>;
  /** その offer の challenge の credential の長さの上限。該当が無ければ `undefined`。鍵は使わない。 */
  sizeBound(profileId: string, offer: DestinationOffer, challenge: unknown): number | undefined;
  /** 取引 P を組む（署名しない。鍵を呼ばない。RPC は一覧の読取だけ）。 */
  prepare(args: PrepareTempoArgs): Promise<PrepareOutcome>;
  /**
   * 用意した取引 P に 1 回だけ署名し、独立の検査を通ったものだけを credential にして返す（設計 §5.2・§5.3）。
   * `prepared` はこの rail の `prepare` が返したものだけ（1 つにつき 1 回）。Tempo へは何も送らない。
   */
  sign(prepared: PreparedTempoTransfer, options: SignTempoOptions): Promise<SignTempoOutcome>;
}
