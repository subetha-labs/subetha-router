/**
 * 本物の接続の部品をつないだ証拠の読み手を、渡せる形にまとめる（**試験の fixture**。P-T13b の 9）。
 *
 * P-T13b の 9 が P-T13c に認めたのは「渡せる形（引数と型）だけ」。型は本番の source にある: Router の能力 `RouterCapabilities["mainnetEvidence"]`
 * （`src/main.ts`）と、停止を解く道具の `HaltReleaseEvidence`（`tools/halt-release.ts`。接続を閉じる口 `close` を持てる）。その形の値を、https の
 * transport と読み手から作る動くコードは、本番の source には置かない（置くのは P-T13d = 本番の拒否を外す段。オーナーの承認）。ここは、その形が
 * 本物の部品（`https-json-rpc.ts`・`evm-evidence-https.ts`・`EvmEvidenceReader`）で満たせることを、合成の chain の https の口で確かめるための組み立て。
 * env・argv は読まない。URL と transport は呼ぶ側が渡す。
 */
import { EVIDENCE_HTTPS_LIMITS, httpsEvidenceRpcTransport } from "../../src/adapters/chain/evm-evidence-https.js";
import { EvmEvidenceReader } from "../../src/adapters/chain/evm-evidence-reader.js";
import { createHttpsJsonRpcTransport } from "../../src/adapters/chain/https-json-rpc.js";
import type { InboundEvidenceConfig } from "../../src/config-mainnet.js";
import type { MainnetShapeConstants } from "../../src/deployment-constants.js";
import type { GuardedTransport } from "../../src/net/guarded-fetch.js";
import type { EvidenceReader } from "../../src/ports/evidence.js";

export interface LiveEvidenceInput {
  /** 検査済みの設定の、証拠の読み取りの節（`MainnetRuntimeConfig["inboundEvidence"]`）。 */
  readonly config: InboundEvidenceConfig;
  /** 束の mainnet の形（読み手は、設定と束の network・実装の一致を自分で確かめる）。 */
  readonly shape: MainnetShapeConstants;
  /** 証拠の RPC の URL（https。userinfo なし）。値は transport の閉包にだけ置く（返す値・例外・診断に出さない）。 */
  readonly rpcUrl: string;
  /** SSRF の守りのある transport（loopback を許さず、名前解決に期限があるもの。接続を使い回すものでよい）。 */
  readonly guarded: GuardedTransport & { readonly close?: () => Promise<void> };
  /** 読み手の期限と同じ単調な時計（既定は `performance.now`）。 */
  readonly monotonicNow?: () => number;
}

/** Router の能力 `mainnetEvidence` と、停止を解く道具の `HaltReleaseEvidence` の両方に、そのまま渡せる形。 */
export interface LiveEvidence {
  readonly reader: EvidenceReader;
  readonly monotonicNow: () => number;
  /** 使い回しの接続を閉じる（何度呼んでもよい。transport が `close` を持たなければ何もしない）。 */
  close(): Promise<void>;
}

/** 診断に載せる操作の名前（固定。呼ぶ側は決められない = URL や token が、名前として診断に入る道を作らない）。 */
export const LIVE_EVIDENCE_OPERATION = "evidence_rpc";

/**
 * 証拠の読み手を、https の JSON-RPC の transport（1 回の要求の期限 5 秒・答えの上限 2 MiB: `EVIDENCE_HTTPS_LIMITS`）の上に作る。URL が https でない・
 * userinfo がある・transport が loopback を許す時は、transport の側が作る時に投げる（接続は作らない）。
 */
export function liveEvidenceOf(input: LiveEvidenceInput): LiveEvidence {
  const monotonicNow = input.monotonicNow ?? (() => performance.now());
  const guarded = input.guarded;
  const rpc = createHttpsJsonRpcTransport({ url: input.rpcUrl, guarded, context: { operation: LIVE_EVIDENCE_OPERATION }, ...EVIDENCE_HTTPS_LIMITS });
  const reader = new EvmEvidenceReader({ config: input.config, shape: input.shape, transport: httpsEvidenceRpcTransport(rpc), now: monotonicNow });
  let closed: Promise<void> | undefined;
  return Object.freeze({
    reader,
    monotonicNow,
    // 1 度だけ閉じる。同期で投げる `close` も、同じ（拒む）promise にして覚える（2 度目は transport を呼ばない）。
    close: () => (closed ??= (async () => guarded.close?.())()),
  });
}
