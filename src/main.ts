/**
 * Router の実 CLI エントリポイント（設計 §10 M2/M3、タスク T1b）。
 * config 読み込み → adapter 合成 → journal ロック取得 → HTTP listen を行う。
 *
 * **合成実装を本番既定にしない**: 既定の `ROUTER_ADAPTER_MODE=real` では実 adapter（公式 x402 SDK
 * 配線）を組むが、署名能力が注入されていなければ `signer_not_authorized` で起動を中止する
 * （synthetic へは落とさず、偽の署名者も作らない）。合成レールは
 * `ROUTER_ADAPTER_MODE=synthetic` を明示したときだけ、リポジトリ内の既知の fixture 構成として
 * 組み立てる（任意のプラグイン読み込みは行わない）。
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createSubethaInbound } from "./adapters/inbound/subetha.js";
import { createMppInbound } from "./adapters/inbound/mpp.js";
import { mppClaimRefOf } from "./adapters/inbound/mpp-claim.js";
import { CIRCLE_DEFAULT_WIRE_TIMEOUT_SECONDS, createX402Inbound, type X402FacilitatorKind } from "./adapters/inbound/x402.js";
import { createX402SvmInbound, type SvmInboundPolicy } from "./adapters/inbound/x402-svm.js";
import { resolveSvmInboundPolicy } from "./adapters/inbound/x402-svm-startup.js";
import { ConsumedSignaturesHolder, createMppSolanaInbound, type MppSolanaInbound, type MppSolanaInboundOptions } from "./adapters/inbound/mpp-solana.js";
import { createMppOutbound } from "./adapters/outbound/mpp.js";
import { assertDynamicMppCapability, chainFor, chainIdOf, plainHttpTransportOf } from "./adapters/outbound/mpp-dynamic.js";
import { createHandoverTempoRail } from "./adapters/outbound/handover-tempo.js";
import type { HandoverTempoRail } from "./ports/handover-outbound.js";
import { createPrivateMppRail } from "./adapters/outbound/private-mpp.js";
import { createPrivateX402Rail } from "./adapters/outbound/private-x402.js";
import type { PrivateOutboundRail } from "./ports/private-outbound.js";
import type { PrivateHooksForTest } from "./core/private.js";
import { createVerifierRunner, readCapabilities, sha256File, type LaunchHooksForTest, type VerifierRunner } from "./private/verifier.js";
import { createSyntheticX402Outbound, createX402Outbound } from "./adapters/outbound/x402.js";
import { createX402SvmOutbound, type X402SvmOutboundOptions } from "./adapters/outbound/x402-svm.js";
import { createMppSolanaOutbound } from "./adapters/outbound/mpp-solana.js";
import { DYNAMIC_RESPONSE_LIMITS } from "./net/bounded-body.js";
import { createGuardedTransport, formatTransportEvent, TransportError, type GuardedTransport, type GuardedTransportOptions, type TransportContext, type TransportEvent } from "./net/guarded-fetch.js";
import { createDestinationPinner, type PinnedDestination } from "./net/pinned-destination.js";
import { classifyAddress, POLICY_VERSION } from "./net/destination-policy.js";
import { denyHostsOf } from "./net/upstream-url.js";
import {
  ConfigError,
  KNOWN_NETWORKS,
  type KnownAsset,
  LEGACY_X402_INBOUND_NETWORK,
  knownAssetOf,
  knownNetworkOf,
  networkFamilyOf,
  readConfigDocument,
  routerEnvironmentOf,
  routeBindingOf,
  type DynamicProfile,
  type HandoverConfig,
  type HandoverMppProfile,
  type HandoverProfile,
  type HandoverX402Profile,
  type KnownNetwork,
  type RouteConfig,
  type RouterConfig,
  type RuntimeConfig,
  usesGasIndexedFee, MPP_SOLANA_SCHEME, evmTestnetDeadlinesOf, EVM_TESTNET_NETWORKS, tlsModeOf,
  HANDOVER_WIRE_TIMEOUT_SECONDS, MAINNET_STAGE_TIMING, type ApprovedHandoverLimits, type BudgetLimits } from "./config.js";
import { assertMainnetTiming, checkMainnetHandoverRecipients, checkedMainnetCompositionOf, deploymentRuntimeConfigOfDocument, handoverLedgerDirOf, mainnetJournalIdentityOf, mainnetUnacceptedPayToOf, resolvedMainnetManagedStorageOf, type MainnetRuntimeConfig } from "./config-mainnet.js";
import { PRODUCTION_DEPLOYMENT_CONSTANTS, type DeploymentConstants } from "./deployment-constants.js";
import { getBase58Encoder } from "@solana/kit";
import { tempo as tempoMainnet, tempoModerato } from "viem/tempo/chains";

import { DynamicGate } from "./core/dynamic-gate.js";
import { Budget } from "./core/budget.js";
import { createHandoverCore, stageBoundReaderOf } from "./core/handover.js";
import { trackedMonotonicClockOf } from "./shared/monotonic-clock.js";
import { EvmEvidenceReader } from "./adapters/chain/evm-evidence-reader.js";
import type { HandoverCore, HandoverEvidenceDeps, HandoverHooksForTest, HandoverInbound } from "./core/handover-types.js";
import type { EvidenceReader } from "./ports/evidence.js";
import { createHandoverVault, type HandoverVault } from "./core/handover-vault.js";
import { managedStorageCollisionOf, openJournal, type Journal } from "./core/journal.js";
import { HANDOVER_LEDGER_DIR, QuoteLedger } from "./core/quote-ledger.js";
import { handoverBindingOf, IntentStore, openCheckedMainnetJournal, type HandoverRecipient } from "./core/store.js";import { refundEnvOf } from "./core/refund-env.js";
import { createHandoverX402Rail } from "./adapters/outbound/x402-issue.js";
import { createRouterCore, type RouterCore, type RouterCoreOptions } from "./core/orchestrator.js";
import { startHttpServer } from "./http/app.js";
import { REFUND_OPERATOR_TOKEN_MIN_BYTES, startRefundOperator, type RefundOperatorServer } from "./http/refund-operator.js";
import { createDrainGate, DRAIN_TIMEOUT_MS } from "./shared/drain.js";
import { currentDiagnosticScopeFrame, NOOP_DIAGNOSTICS, safeEmit, type DiagnosticsSink } from "./shared/diagnostics.js";
import type { InboundOffer, InboundRail, SellerProofCapability } from "./ports/inbound.js";
import { createSubethaExactInbound, type SubethaExactInbound, type SubethaExactInboundOptions } from "./adapters/inbound/subetha-exact.js";
import { createExactPricing, settleAcceptingOf } from "./adapters/inbound/exact-pricing.js";
import { createSettleCosts } from "./adapters/inbound/settle-costs.js";
import type { ExactPricing } from "./ports/exact-pricing.js";
import { BASE_SELF_FACILITATOR_TIMEOUT_MS, SELF_FACILITATOR_NETWORKS } from "./shared/self-facilitator.js";
import { SUBETHA_EXACT_FACILITATOR_URL_ENV, SUBETHA_EXACT_SETTLE_FACILITATOR_URL_ENV, SUBETHA_EXACT_SETTLE_TOKEN_FILE_ENV, SUBETHA_EXACT_SETTLE_TOKEN_FORM, SUBETHA_EXACT_TOKEN_FILE_ENV } from "./shared/subetha-exact.js";
import type {
  EvmSigningCapability,
  MppTempoCapability,
  OutboundRail,
  SvmSigningCapability,
} from "./ports/outbound.js";

/**
 * 経路が必要とする送信レールの支払い能力が無い（`real` モード）。**合成には落とさず** fail closed。
 * 実鍵の権限は本タスクで解除されていないため、CLI 既定はここで止まるのが正しい状態。
 */
class SignerNotAuthorizedError extends Error {
  readonly code = "signer_not_authorized";

  constructor() {
    super(
      "signer_not_authorized: the outbound rails are wired to the official SDKs, but no payment " +
        "capability was injected for a configured route. Real payments need a separate credential " +
        "gate; set ROUTER_ADAPTER_MODE=synthetic for the in-repo no-money loopback fixtures.",
    );
    this.name = "SignerNotAuthorizedError";
  }
}

/**
 * 起動時に**コードから**注入される能力。構成ファイル・env からは読み込まない
 * （任意のプラグイン読み込みを許さないため）。
 */
export interface RouterCapabilities {
  /**
   * 入口（Router の process）が鍵を読む前に 1 回だけ読んで種別を確かめた設定の文書（タスク P-T9a）。あれば `startRouter` は設定のファイルを読み直さない
   * （確かめた後に差し替えられた文書で起動しない）。
   */
  readonly checkedConfigDocument?: Record<string, unknown>;
  /** 送信レール A（x402 / EVM）の署名能力（Base。既存）。 */
  readonly evmSigning?: EvmSigningCapability;
  /**
   * network ごとの x402（EVM）の署名能力（送信の設計 §2.1、FR-27）。key = network。`evmSigning` の network と重複すれば起動しない。
   * Arc は Base と同じ鍵を別の札で（D-11）。
   */
  readonly evmSigningByNetwork?: Readonly<Record<string, EvmSigningCapability>>;
  /** network ごとの SVM の署名能力（`solana:…`）。adapter は U8 で合成する。 */
  readonly svmSigning?: Readonly<Record<string, SvmSigningCapability>>;
  /** 送信レール B（MPP / Tempo charge）の支払い能力。 */
  readonly mppTempo?: MppTempoCapability;
  /**
   * 受信 facilitator が loopback の fixture であることを**明示**する能力（SSRF 防御 A §3.4）。
   * `tests/fixtures/router-*-process.ts` のような fixture 起動だけが渡す。本番の入口は渡さない。
   */
  readonly fixtureFacilitators?: true;
  /**
   * **試験専用。** 動的上流 URL の経路の transport を、本番と同じ選択肢（loopback 不可・DNS の期限・ヘッダの上限・門の `admit`）
   * から fixture 側が組む（宛先の差し替えを足すため）。本番の入口は渡さない。返った transport が loopback を許す・DNS に期限が
   * 無いものなら起動を止める。
   */
  readonly dynamicTransportHooksForTest?: DynamicTransportHooks;
  /**
   * **試験専用。** 静的 route の transport（上流・facilitator・RPC）に足す差し替え（同じ制限: 名前解決・接続先・CA・
   * インタフェース一覧だけ。`allowLoopback` と `report` は配線が決める）。統合試験が静的と動的を同じ fixture の網に閉じ込めるため。
   */
  readonly transportHooksForTest?: DynamicTransportHooks;
  /**
   * **試験専用。** SVM の送信 adapter の停止点（`afterReserve`／`afterSign`／`beforeSend`）と wire の改変（送信の設計 §7.2 の中断の試験）。
   * 本番の入口は渡さない。adapter の検査の順序は変わらない（hook は検査の後の停止点）。
   */
  readonly svmOutboundHooksForTest?: X402SvmOutboundOptions["hooksForTest"];
  /** 試験だけ: MPP Solana 受信の停止点（`docs/mpp-solana-tasks.md` M5 の中断）。 */
  readonly mppSolanaInboundHooksForTest?: MppSolanaInboundOptions["hooksForTest"];
  /**
   * 能力が接続する依存先（送信 MPP の RPC など）の URL。動的上流 URL の**拒否ホスト**に入れる（設計 §7.4）。
   * 起動時の確認で、MPP 能力の client の RPC ホストがここに含まれていなければ起動を止める。
   */
  readonly dependencyUrls?: readonly string[];
  /**
   * **試験専用。** network の表（multirail 設計 §1）を差し替える。real モードの fixture 起動（`tests/fixtures/router-*-process.ts`）が
   * 表の外の network・資産で起動するために渡す。本番の入口は渡さない（既定は `KNOWN_NETWORKS`）。
   */
  readonly knownNetworksForTest?: readonly KnownNetwork[];
  /** drain の上限（ms）。試験専用（本番は `DRAIN_TIMEOUT_MS`）。 */
  readonly drainTimeoutMsForTest?: number;
  /** 試験だけ: 受信レール `subetha-exact` の adapter の停止点（`after_release_remote`。`docs/subetha-exact-inbound-design.md` §4.6）。 */
  readonly subethaExactHooksForTest?: SubethaExactInboundOptions["hooksForTest"];
  /** 試験だけ: core の停止点（`before_source_settle`／`after_source_settled`／`after_source_released`／`after_terminal`）。本番の入口は渡さない。 */
  readonly coreHooksForTest?: RouterCoreOptions["hooksForTest"];
  /** 試験だけ: credential handover の core の停止点（`HandoverHooksForTest`）。本番の入口は渡さない。 */
  readonly handoverHooksForTest?: HandoverHooksForTest;
  /**
   * mainnet の形の、受信の証拠の読み手（`docs/mainnet-public-i1-design.md` §2.2・§2.3、タスク P-T5b）。コードから注入したときだけ、この口は
   * 印のある行の流れ（束縛 → 決済 → 証拠の確かめ → 発行）を持つ。読むのは `openMainnetRouter` だけ（testnet の合成は見ない）。
   * **実際の RPC への transport は、P-T13 の承認まで、どの入口も作らない**（試験は合成の chain の読み手を渡す）。渡されなければ、mainnet の形は
   * 開くが、注文の作成と購入を受けない（`handover_unavailable`）。`monotonicNow` は読み手の期限と同じ時計。
   */
  readonly mainnetEvidence?: { readonly reader: EvidenceReader; readonly monotonicNow: () => number; readonly sleep?: (ms: number) => Promise<void>; readonly witness?: HandoverEvidenceDeps["witness"] };
  /**
   * Circle の facilitator（kind `circle`）を使う network ごとの売り手証明の能力（multirail 設計 §3）。起動側が
   * `tools/real-seller-proof-capability.ts` で作る。route／プロファイルの `source.payTo` と一致しなければ起動しない。
   */
  readonly sellerProofs?: Readonly<Record<string, SellerProofCapability>>;
  /**
   * loopback の相手（`docs/evm-testnets-x402-design.md` §3.5、SR-E2）。**専用の子 process**（`tools/evm-testnets-router-process.ts`）だけが渡す。
   * 公開の入口・hosted は渡さない。origin は `http://127.0.0.1:<port>` の literal だけ（名前・path・ほかのアドレスは起動しない）。
   * 効くのは EVM testnet 4 つ（`EVM_TESTNET_NETWORKS`）の**静的** route の受信 facilitator と送信（x402）の上流だけで、
   * その transport は要求ごとに origin の完全一致を確かめる（不一致は送出前に拒否）。動的上流・Base Sepolia・ほかの network には効かない。
   * 渡されたときは、該当の URL のうち host が loopback のものが allowlist に無ければ起動しない（fetch 時の拒否に任せない）。
   */
  readonly localCounterparties?: {
    readonly origins: readonly string[];
    /**
     * Base Sepolia の**受信**（静的・動的）の facilitator も対象に含める（`docs/base-sepolia-facilitator-design.md` §3）。公開の子は有効化
     * `baseFacilitator.inbound` のときだけ渡す。送信・動的上流には効かない。無ければ今と同じ（Base Sepolia には効かない）。
     */
    readonly baseSepoliaInbound?: boolean;
  };
  /**
   * 診断の記録（`docs/rejection-reasons-design.md` §2.1・§2.3、タスク R-2）。本番では公開の子（`tools/remote-router-process.ts`）だけが、
   * `SUBETHA_DIAGNOSTICS_PATH` があるときにファイルの sink を渡す。無ければ `NOOP`（何も記録しない。結果・journal・stderr は同じ）。
   * `flush`・`close` があれば drain・停止の終わりに短い上限つきで呼ぶ（best effort）。
   */
  readonly diagnostics?: ClosableDiagnosticsSink;
  /**
   * **試験専用。** 秘匿購入の Verifier の trust を lab の fixture CA に差し替える（`docs/zktls-router-design.md` §9、要件 FR-Z24）。本番の入口は渡さない。
   * 渡されたときの証跡は synthetic（公開 PKI の受入の代わりにならない）。
   */
  readonly privateTrustForTest?: "lab-fixture-ca";
  /** **試験専用。** 秘匿購入の停止点（設計 §11）。 */
  readonly privateHooksForTest?: PrivateHooksForTest;
  /** **試験専用。** wrapper の 3 段の境界（設計 §11）。 */
  readonly launchHooksForTest?: LaunchHooksForTest;
  /**
   * **試験専用。** 秘匿購入の能力の門（`docs/zktls-router-proxy-design.md` §3）の読み取りを差し替える（呼ばれた回数を数える試験のため）。本番の入口は渡さない。
   */
  readonly readCapabilitiesForTest?: typeof readCapabilities;
  /**
   * **試験専用。** 配備の定数の束（`docs/mainnet-public-i1-design.md` §1.1・§6）。試験の入口（`tests/fixtures/` の Router のプロセス）だけが、試験用の束を
   * 差し込むために渡す。本番の入口（この file の CLI と `tools/remote-router-process.ts`）は渡さない = 本番の束（mainnet の形を拒む）。env や設定で替える口は無い。
   */
  readonly deploymentConstantsForTest?: DeploymentConstants;
}

/** 停止の前に書き出しを待てる sink（ファイルの sink）。`close` は reject しない契約。 */
export type ClosableDiagnosticsSink = DiagnosticsSink & {
  readonly close?: (options?: { readonly timeoutMs?: number }) => Promise<void>;
};

/** 停止の前の書き出しの上限（ms）。process の終了を長く止めない（§13.2 と同じ桁）。 */
export const DIAGNOSTICS_CLOSE_TIMEOUT_MS = 500;

/**
 * 診断の sink を短い上限つきで閉じる（停止の経路）。`close` が無い・投げる・止まるときも上限で戻る。reject しない。
 */
export async function closeDiagnosticsWithin(sink: ClosableDiagnosticsSink | undefined, timeoutMs: number = DIAGNOSTICS_CLOSE_TIMEOUT_MS): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    // `close` の読み取り（accessor が投げ得る）と呼び出しも守った中で。receiver は sink のまま（`call`）。
    if (sink === undefined) return;
    const close = sink.close;
    if (typeof close !== "function") return;
    // close 自身の flush の上限は全体の半分ずつ（close は flush を 2 回まで待つ）。同期の throw はこの try が握る。
    const closing = close.call(sink, { timeoutMs: Math.max(0, Math.floor(timeoutMs / 2)) });
    await Promise.race([
      Promise.resolve(closing).catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } catch {
    // 診断の失敗は停止の経路に出さない。
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * transport の `report` を診断に結びつける（§2.3 の 2、D-12）: 元の `report` を **先にそのまま** 呼び（stderr は byte 一致、例外もそのまま）、
 * 購入の診断の scope の中のときだけ `transport_event` を push する。scope の外（quote・起動時の検査）の出来事は記録しない。
 * sink が無ければ元の関数をそのまま返す。
 */
export function diagnosticReportOf(report: (event: TransportEvent) => void, sink: DiagnosticsSink | undefined): (event: TransportEvent) => void {
  if (sink === undefined || sink === NOOP_DIAGNOSTICS) return report;
  return (event) => {
    report(event);
    try {
      if (currentDiagnosticScopeFrame() === undefined) return;
    } catch {
      return;
    }
    const code = event.code;
    const operation = event.operation;
    safeEmit(sink, () => ({ stage: "transport_event", transport: code, op: operation }));
  };
}

/** `localCounterparties` の origin の形（`http://127.0.0.1:<port>`。port は 1..65535、前ゼロなし）。 */
const LOCAL_COUNTERPARTY_ORIGIN = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/;

/**
 * `localCounterparties` の検査（起動時、fail closed）。各 origin は `http://127.0.0.1:<port>` の literal と完全に一致し、
 * URL として解析した `origin` とも一致すること（既定の port・path・userinfo・別表記を受けない）。能力が無ければ `undefined`（何も変えない）。
 * 純粋関数（試験で確かめる）。値はメッセージに出さない。
 */
export function localCounterpartyOriginsOf(capability: RouterCapabilities["localCounterparties"]): ReadonlySet<string> | undefined {
  if (capability === undefined) return undefined;
  if (!Array.isArray(capability.origins)) throw new ConfigError("localCounterparties.origins must be an array");
  const origins = new Set<string>();
  capability.origins.forEach((origin, index) => {
    const match = typeof origin === "string" ? LOCAL_COUNTERPARTY_ORIGIN.exec(origin) : null;
    let parsedOrigin: string | undefined;
    try {
      parsedOrigin = typeof origin === "string" ? new URL(origin).origin : undefined;
    } catch {
      parsedOrigin = undefined;
    }
    if (match === null || Number(match[1]) > 65_535 || parsedOrigin !== origin) {
      throw new ConfigError(`localCounterparties.origins[#${index + 1}] must be exactly http://127.0.0.1:<port>`);
    }
    origins.add(origin as string);
  });
  return origins;
}

/**
 * URL の host が loopback の literal か（`127.0.0.0/8`・`::1`・IPv4-mapped の loopback・`localhost`・`*.localhost`）。名前は解決しない（文字列だけ）。
 * 解析できない URL は `false`（設定の検査が別途弾く）。純粋関数。
 */
export function isLoopbackUrl(raw: string): boolean {
  let host: string;
  try {
    host = new URL(raw).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (bare === "localhost" || bare.endsWith(".localhost")) return true;
  const verdict = classifyAddress(bare, { allowLoopback: false, interfaces: () => [] });
  return !verdict.allowed && verdict.reason === "loopback";
}

/**
 * 要求ごとに origin の完全一致を確かめる包み（SR-E2）。`allowed` に無い origin（別の loopback の port を含む）・解析できない URL は
 * **送出の前に** `destination_blocked` で拒む（接続を作らない）。一致すれば内側の transport（redirect の拒否・アドレスの pinning はそのまま）に渡す。
 */
export function originPinnedTransport(inner: GuardedTransport, allowed: ReadonlySet<string>, report: (event: TransportEvent) => void): GuardedTransport {
  const pinned = new Set(allowed);
  return {
    fetch: async (input, init, context) => {
      let origin: string | undefined;
      try {
        const url = input instanceof URL ? input : new URL(input);
        origin = url.username === "" && url.password === "" ? url.origin : undefined;
      } catch {
        origin = undefined;
      }
      if (origin === undefined || !pinned.has(origin)) {
        report({ code: "destination_blocked", operation: context.operation, policy: POLICY_VERSION, ...(context.routeId === undefined ? {} : { routeId: context.routeId }) });
        throw new TransportError("destination_blocked", context);
      }
      return inner.fetch(input, init, context);
    },
    report: inner.report,
    allowLoopback: inner.allowLoopback,
    boundsDns: inner.boundsDns,
    // 中の transport が接続を使い回すかどうかと、閉じる口を、そのまま外に見せる（包んだことで「毎回新しい接続」に見えると、送信を使い回しの
    // 接続で出さない決まり（P-T13b の 2a）の判定を誤らせる）。中の transport が持つ値を、そのまま渡すだけ。
    ...(inner.reusesConnections === undefined ? {} : { reusesConnections: inner.reusesConnections }),
    ...(inner.close === undefined ? {} : { close: inner.close }),
  };
}

/**
 * `localCounterparties` で loopback に届かせる静的の相手（設計 §3.5）。純粋関数（試験で確かめる）。起動時に決め、fetch 時には決めない:
 * - 受信: `sourceRail: "x402"` で source の network が EVM testnet の route。facilitator の URL の host が loopback なら、その origin が allowlist に
 *   無ければ起動しない。あれば `inbound[routeId]` にその origin 1 つ。loopback でない URL は今の transport（ここには載らない）
 * - 送信: `(x402, network)` の組で network が EVM testnet。組の上流の URL の loopback のものは全部 allowlist にあること。loopback が 1 つでもあれば
 *   **全部**が loopback（allowlist 済み）であること（一部だけなら起動しない）。全部なら `outbound[network]` にその origin の集合
 * - 動的の受信（hosted 設計 `docs/evm-testnets-hosted-design.md` §3）: `sourceRail: "x402"` で source の network が EVM testnet のプロファイル。
 *   facilitator の URL の扱いは静的の受信と同じ（loopback で allowlist に無ければ起動しない）。あれば `inboundDynamic[profileId]` にその origin 1 つ。
 *   **受信の facilitator の transport だけ**に効く（動的上流の transport・送信の `dynamic` の transport は変えない）
 * 能力が無ければ空（何も変えない）。
 */
export function localCounterpartyPlanOf(
  routes: Readonly<Record<string, RouteConfig>>,
  upstreams: Readonly<Record<string, string>>,
  facilitatorUrlOf: (network: string) => string | undefined,
  origins: ReadonlySet<string> | undefined,
  profiles: Readonly<Record<string, DynamicProfile>> = {},
  /** 受信の例外の対象の network（既定は EVM testnet 4 つ。Base Sepolia の受信を含めるときだけ `SELF_FACILITATOR_NETWORKS`）。送信の組には使わない。 */
  inboundNetworks: ReadonlySet<string> = EVM_TESTNET_NETWORKS,
): { readonly inbound: ReadonlyMap<string, string>; readonly inboundDynamic: ReadonlyMap<string, string>; readonly outbound: ReadonlyMap<string, ReadonlySet<string>> } {
  const inbound = new Map<string, string>();
  const inboundDynamic = new Map<string, string>();
  const outbound = new Map<string, Set<string>>();
  if (origins === undefined) return { inbound, inboundDynamic, outbound };
  const listed = (raw: string): string | undefined => {
    try {
      const origin = new URL(raw).origin;
      return origins.has(origin) ? origin : undefined;
    } catch {
      return undefined;
    }
  };
  const groups = new Map<string, { loopback: number; total: number }>();
  for (const route of Object.values(routes)) {
    if (route.sourceRail === "x402" && inboundNetworks.has(route.source.network)) {
      const url = facilitatorUrlOf(route.source.network);
      if (url !== undefined && isLoopbackUrl(url)) {
        const origin = listed(url);
        if (origin === undefined) {
          throw new ConfigError(`routes.${route.routeId}: the inbound facilitator is a loopback address that RouterCapabilities.localCounterparties does not list`);
        }
        inbound.set(route.routeId, origin);
      }
    }
    if ((route.rail ?? "x402") === "x402" && EVM_TESTNET_NETWORKS.has(route.destination.network)) {
      const network = route.destination.network;
      const group = groups.get(network) ?? { loopback: 0, total: 0 };
      groups.set(network, group);
      group.total += 1;
      const url = upstreams[route.routeId];
      if (url !== undefined && isLoopbackUrl(url)) {
        const origin = listed(url);
        if (origin === undefined) {
          throw new ConfigError(`routes.${route.routeId}: the upstream is a loopback address that RouterCapabilities.localCounterparties does not list`);
        }
        group.loopback += 1;
        const set = outbound.get(network) ?? new Set<string>();
        set.add(origin);
        outbound.set(network, set);
      }
    }
  }
  for (const [network, group] of groups) {
    if (group.loopback > 0 && group.loopback !== group.total) {
      throw new ConfigError(`outbound x402 ${network}: either every upstream of the group is a listed local counterparty or none is`);
    }
  }
  for (const profile of Object.values(profiles)) {
    if (profile.sourceRail !== "x402" || !inboundNetworks.has(profile.source.network)) continue;
    const url = facilitatorUrlOf(profile.source.network);
    if (url === undefined || !isLoopbackUrl(url)) continue;
    const origin = listed(url);
    if (origin === undefined) {
      throw new ConfigError(`dynamic.profiles.${profile.profileId}: the inbound facilitator is a loopback address that RouterCapabilities.localCounterparties does not list`);
    }
    inboundDynamic.set(profile.profileId, origin);
  }
  return { inbound, inboundDynamic, outbound };
}

/** Solana の公開 devnet RPC（`ROUTER_SOLANA_RPC_URL` が無いときの既定）。 */
export const DEFAULT_SOLANA_RPC_URL = "https://api.devnet.solana.com";

/** SVM 受信の起動時の検査で固定する値の置き場。`startup()` が埋めるまで adapter は offer を出さない（fail closed）。 */
class SvmPolicyHolder {
  #policy: SvmInboundPolicy | undefined;
  get(): SvmInboundPolicy {
    if (this.#policy === undefined) throw new ConfigError("svm inbound: startup checks have not run");
    return this.#policy;
  }
  set(policy: SvmInboundPolicy): void {
    this.#policy = policy;
  }
}

/**
 * **試験専用。** 動的用 transport に fixture が足せるのは、名前解決・接続先の差し替え・試験用 CA・インタフェース一覧だけ。
 * 方針の欄（loopback 不可・DNS の期限・ヘッダの上限・門の `admit`）は配線が後から重ねるので、fixture は変えられない。
 */
export type DynamicTransportHooks = Omit<GuardedTransportOptions, "allowLoopback" | "report" | "maxHeaderSize" | "dns" | "admit">;

/** 動的上流 URL の配線が core に渡すもの。 */
export interface DynamicWiring {
  readonly gate: DynamicGate;
  /** 残高（送信の設計 §2.6）: rail の `balanceOf` → 能力の `balanceOf` → 無ければ `undefined`（検査なし）。 */
  readonly balanceOf?: (id: string, asset: string) => Promise<bigint | undefined>;
  /** 起動時の非同期の確認（MPP 能力の client）。 */
  readonly verify: () => Promise<void>;
}

/**
 * 受信 offer の束縛からプロファイルの ID を読む（`dynamicBindingOf` / `privateBindingOf` の逆）。動的・秘匿でなければ `undefined`。
 * - 動的: GET は 4 要素、POST は本文の sha256 を足した 5 要素（`docs/dynamic-upstream-post-design.md` FR-P2）
 * - 秘匿: `private|<profileId>|<METHOD>|<url>|<intentSha256>` の 5 要素（`docs/zktls-router-design.md` §3.1。受信レグは同じプロファイルの受信 rail）
 */
export function profileIdOfBinding(binding: string): string | undefined {
  const parts = binding.split("|");
  const dynamicShape = parts[0] === "dynamic" && ((parts.length === 4 && parts[2] === "GET") || (parts.length === 5 && parts[2] === "POST"));
  const privateShape = parts[0] === "private" && parts.length === 5 && (parts[2] === "GET" || parts[2] === "POST");
  if (!dynamicShape && !privateShape) return undefined;
  try {
    return decodeURIComponent(parts[1]!);
  } catch {
    return undefined;
  }
}

/** この口（credential handover）の受信 rail の鍵（`inboundByRoute` の `rails`。`docs/credential-handover-design.md` §5.2）。 */
export function handoverInboundKeyOf(profileId: string): string {
  return `handover:${profileId}`;
}

/**
 * 受信 offer の束縛がこの口のもの（`handoverBindingOf` の形: `handover|<profileId>|GET|<url>|<orderDigest>|<gen>`、各要素 `encodeURIComponent`）なら
 * プロファイルの ID を読む。この口の形でなければ `undefined`（静的 route の束縛は 3 要素なので重ならない）。この口の形だが復号できない・
 * 符号化し直して一致しないものは `{ profileId: undefined }`（呼び出し側は fail closed）。純粋関数。
 */
export function handoverProfileIdOfBinding(binding: string): { readonly profileId: string | undefined } | undefined {
  const parts = binding.split("|");
  if (parts[0] !== "handover" || parts.length !== 6) return undefined;
  try {
    const [, profileId, method, url, orderDigest, gen] = parts.map((part) => decodeURIComponent(part)) as [string, string, string, string, string, string];
    if (method !== "GET" || handoverBindingOf(profileId, url, orderDigest, gen) !== binding) return { profileId: undefined };
    return { profileId };
  } catch {
    return { profileId: undefined };
  }
}

/**
 * `routeId` から送信レールを引く（core は rail 名で分岐しない）。allowlist は
 * 構成の `routes[].rail` だけで、未登録の routeId はどのレールにも届かない。
 */
/** 送信の組の鍵 `(rail, network)`（送信の設計 §2.2、FR-27）。 */
export function outboundPairKeyOf(rail: string, network: string): string {
  return `${rail}:${network}`;
}

const BASE_SEPOLIA_NETWORK = "eip155:84532";
const SVM_ADDRESS_PATTERN = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** base58 で 32 バイトに復号できる公開鍵か（文字数では足りない: 33 個の `1` は 33 バイトのゼロ）。 */
function isSvmPublicKey(value: string): boolean {
  if (!SVM_ADDRESS_PATTERN.test(value)) return false;
  try {
    return getBase58Encoder().encode(value).length === 32;
  } catch {
    return false;
  }
}

/**
 * SVM の使い方（送信の設計 §2.2）: 受信（`sourceRail: "x402"` の Solana）と送信（Solana 宛の route／プロファイル）のどちらかがあれば
 * Solana RPC は依存先・拒否ホストに入る。純粋関数（試験で確かめる）。
 */
export function svmUsageOf(
  routes: Readonly<Record<string, { readonly sourceRail?: string; readonly source: { readonly network: string }; readonly destination: { readonly network: string } }>>,
  profiles: Readonly<Record<string, { readonly sourceRail: string; readonly source: { readonly network: string }; readonly destination: { readonly network: string } }>>,
): { readonly inbound: boolean; readonly outbound: boolean } {
  const all = [...Object.values(routes), ...Object.values(profiles)];
  return {
    inbound: all.some((entry) => (entry.sourceRail === "x402" || entry.sourceRail === "mpp") && networkFamilyOf(entry.source.network) === "svm"),
    outbound: all.some((entry) => networkFamilyOf(entry.destination.network) === "svm"),
  };
}

/** Solana RPC の transport（受信の起動時の検査・追跡と、送信で共有。送信の設計 §2.2）: fixture の差し替えの上に、loopback の方針と DNS の期限。 */
function svmRpcTransportOf(hooks: DynamicTransportHooks, allowLoopback: boolean, report: (event: TransportEvent) => void): GuardedTransport {
  return createGuardedTransport({ ...hooks, allowLoopback, report, dns: { timeoutMs: 3_000, maxInFlight: 4 } });
}

/**
 * 注入された送信能力を network で引ける形に（送信の設計 §2.2、FR-27）。起動時の検査（fail closed）:
 * `evmSigningByNetwork`／`svmSigning` の key と能力の `network` の完全一致、`evmSigning` との重複、family（EVM は `eip155:`、SVM は `solana:`）、
 * SVM の `address` の形（base58 32 バイト相当）。純粋関数（試験で確かめる）。
 */
export function outboundCapabilitiesOf(capabilities: Pick<RouterCapabilities, "evmSigning" | "evmSigningByNetwork" | "svmSigning">): {
  readonly evmByNetwork: ReadonlyMap<string, EvmSigningCapability>;
  readonly svmByNetwork: ReadonlyMap<string, SvmSigningCapability>;
} {
  const evmByNetwork = new Map<string, EvmSigningCapability>();
  if (capabilities.evmSigning !== undefined) {
    if (networkFamilyOf(capabilities.evmSigning.network) !== "evm") throw new SignerNotAuthorizedError();
    evmByNetwork.set(capabilities.evmSigning.network, capabilities.evmSigning);
  }
  for (const [key, capability] of Object.entries(capabilities.evmSigningByNetwork ?? {})) {
    if (key !== capability.network || networkFamilyOf(key) !== "evm" || evmByNetwork.has(key)) throw new SignerNotAuthorizedError();
    evmByNetwork.set(key, capability);
  }
  const svmByNetwork = new Map<string, SvmSigningCapability>();
  for (const [key, capability] of Object.entries(capabilities.svmSigning ?? {})) {
    if (key !== capability.network || networkFamilyOf(key) !== "svm" || svmByNetwork.has(key) || !isSvmPublicKey(capability.address)) throw new SignerNotAuthorizedError();
    svmByNetwork.set(key, capability);
  }
  return { evmByNetwork, svmByNetwork };
}

/**
 * 運用者の集合（送信の設計 §2.3、FR-38）: (a) `sourceRail` が x402／mpp の route・プロファイルの受信の受取先、(b) 注入された送信能力の公開アドレス。
 * **Provider の宛先（静的 route の `destination.payTo`）は入れない**。(c) の ATA は SVM の adapter の startup で足す。純粋関数。
 */
export function operatorAddressesOf(
  router: Pick<RouterConfig, "routes">,
  profiles: Readonly<Record<string, DynamicProfile>>,
  capabilities: { readonly evmByNetwork: ReadonlyMap<string, EvmSigningCapability>; readonly svmByNetwork: ReadonlyMap<string, SvmSigningCapability>; readonly mppTempo?: MppTempoCapability },
): readonly string[] {
  const addresses = new Set<string>();
  for (const route of Object.values(router.routes)) {
    if ((route.sourceRail === "x402" || route.sourceRail === "mpp") && route.source.payTo !== undefined) addresses.add(route.source.payTo);
  }
  // `subetha` 受信のプロファイルの `source.payTo` は飾り（burn address は注文ごとに facilitator が決める）なので運用者の集合に入れない。
  // `subetha-exact` 受信のプロファイルも同じ（受取先は注文ごとに Coordinator が決める。`docs/private-subetha-exact-design.md` §2）。
  for (const profile of Object.values(profiles)) if (profile.sourceRail !== "subetha" && profile.sourceRail !== "subetha-exact") addresses.add(profile.source.payTo);
  for (const capability of capabilities.evmByNetwork.values()) addresses.add(capability.signer.address);
  for (const capability of capabilities.svmByNetwork.values()) addresses.add(capability.address);
  if (capabilities.mppTempo !== undefined) addresses.add(capabilities.mppTempo.account.address);
  return [...addresses];
}

/**
 * gas-indexed の手数料（Tempo 宛の MPP）を使う動的プロファイルだけ（`usesGasIndexedFee`）。起動時の MPP 能力の確認（`assertDynamicMppCapability`・
 * RPC ホスト・`eth_fillTransaction` の probe）はこの集合に掛ける。Solana 宛の MPP は別の adapter が `startup()` で確かめる（`docs/mpp-solana-design.md` §1.4）。純粋関数。
 */
export function gasIndexedMppProfilesOf(profiles: Readonly<Record<string, DynamicProfile>>): Record<string, DynamicProfile> {
  return Object.fromEntries(Object.entries(profiles).filter(([, profile]) => usesGasIndexedFee(profile)));
}

function railByRoute(
  routes: Readonly<Record<string, { readonly rail?: string; readonly destination: { readonly network: string } }>>,
  rails: Readonly<Record<string, OutboundRail>>,
  profiles: Readonly<Record<string, DynamicProfile>> = {},
): OutboundRail {
  const byRoute = new Map<string, OutboundRail>();
  for (const [routeId, route] of Object.entries(routes)) {
    const rail = rails[outboundPairKeyOf(route.rail ?? "x402", route.destination.network)];
    if (rail === undefined) {
      throw new SignerNotAuthorizedError();
    }
    byRoute.set(routeId, rail);
  }
  // 動的プロファイルも同じ Map で引く（ID の名前空間は route と共通）。
  for (const [profileId, profile] of Object.entries(profiles)) {
    const rail = rails[outboundPairKeyOf(profile.rail, profile.destination.network)];
    if (rail === undefined) {
      throw new SignerNotAuthorizedError();
    }
    byRoute.set(profileId, rail);
  }
  const railFor = (routeId: string): OutboundRail => {
    const rail = byRoute.get(routeId);
    if (rail === undefined) {
      throw new Error("no outbound rail configured for route");
    }
    return rail;
  };
  return {
    // 上流の URL（動的購入）はそのまま渡す。動的経路を持たない adapter は受け取ると例外にする（fail closed）。
    readChallenge: (routeId, target) => railFor(routeId).readChallenge(routeId, target),
    pay: (request) => railFor(request.routeId).pay(request),
    // 見積りを持たないレール（x402）には転送しない（core は `estimateFee` の有無で分岐しない。無ければ quote を不成立にする）。
    estimateFee: (routeId, offer, target) => {
      const rail = railFor(routeId);
      if (typeof rail.estimateFee !== "function") {
        return Promise.reject(new Error("outbound rail has no fee estimate"));
      }
      return rail.estimateFee(routeId, offer, target);
    },
  };
}

/**
 * route ごとに受信レールを振り分けるラッパ（送信側 `railByRoute` と同形）。
 * **core の契約は変えない**（core は単一の `InboundRail` しか知らない）。
 *
 * `createOffer` は `routeId` を直接持つが、残り 3 つは `offer.extra.routeBinding` しか持たない。
 * `routeBindingOf(route)` の逆引き Map で解決し、**未知 binding は fail closed**。
 *
 * `preflight` は**同期**（core は await しない）。ここを async にすると全購入が落ちる。
 */
export function inboundByRoute(
  routes: Readonly<Record<string, RouteConfig>>,
  rails: Readonly<Record<string, InboundRail>>,
  profiles: Readonly<Record<string, DynamicProfile>> = {},
  /** この口（credential handover）のプロファイル。rail は `handover:<profileId>` で引く（`docs/credential-handover-design.md` §5.2）。 */
  handoverProfiles: readonly HandoverProfile[] = [],
): InboundRail {
  const byRoute = new Map<string, InboundRail>();
  const byBinding = new Map<string, InboundRail>();
  const byHandover = new Map<string, InboundRail>();
  for (const profile of handoverProfiles) {
    const rail = rails[handoverInboundKeyOf(profile.profileId)];
    if (rail === undefined) {
      throw new ConfigError(`handover.profiles.${profile.profileId}.sourceRail has no configured inbound rail`);
    }
    // ID の名前空間は route・動的プロファイルと共通（設定の検査が重複を止める）。束縛は注文ごとに違うので `forOffer` で読む。
    byRoute.set(profile.profileId, rail);
    byHandover.set(profile.profileId, rail);
  }
  for (const profile of Object.values(profiles)) {
    // `subetha` 受信（V2 burn-sale。秘匿購入だけ）は facilitator が 1 つなので route と同じ `subetha` の rail を使う。
    // `subetha-exact` 受信（秘匿購入だけ）も adapter は 1 つ: 静的 route・handover と同じ `subetha-exact` の rail を使う。
    const rail = rails[profile.sourceRail === "subetha" ? "subetha" : profile.sourceRail === "subetha-exact" ? "subetha-exact" : `${profile.sourceRail}:${profile.profileId}`];
    if (rail === undefined) {
      throw new ConfigError(`dynamic.profiles.${profile.profileId}.sourceRail has no configured inbound rail`);
    }
    // 動的の束縛は URL ごとに違うので、束縛からプロファイル ID を読んで引く（`forOffer`）。
    byRoute.set(profile.profileId, rail);
  }
  for (const route of Object.values(routes)) {
    const sourceRail = route.sourceRail ?? "subetha";
    // x402 / mpp 受信は受取先が route ごとなので `<rail>:<routeId>` で引く。
    const rail =
      rails[
        sourceRail === "x402" || sourceRail === "mpp"
          ? `${sourceRail}:${route.routeId}`
          : sourceRail
      ];
    if (rail === undefined) {
      throw new ConfigError(
        `routes.${route.routeId}.sourceRail has no configured inbound rail`,
      );
    }
    byRoute.set(route.routeId, rail);
    byBinding.set(routeBindingOf(route), rail);
  }
  const forRoute = (routeId: string): InboundRail => {
    const rail = byRoute.get(routeId);
    if (rail === undefined) {
      throw new Error("no inbound rail configured for route");
    }
    return rail;
  };
  const forOffer = (offer: InboundOffer): InboundRail => {
    // この口の束縛（先頭語 `handover` の 6 要素）はこの口の adapter にだけ届ける。読めない・知らないプロファイルは下と同じ拒否（ほかの rail へ落とさない）。
    const handover = handoverProfileIdOfBinding(offer.extra.routeBinding);
    if (handover !== undefined) {
      const own = handover.profileId === undefined ? undefined : byHandover.get(handover.profileId);
      if (own === undefined) {
        throw new Error("no inbound rail for offer route binding");
      }
      return own;
    }
    const profileId = profileIdOfBinding(offer.extra.routeBinding);
    const rail = profileId === undefined ? byBinding.get(offer.extra.routeBinding) : profiles[profileId] === undefined ? undefined : byRoute.get(profileId);
    if (rail === undefined) {
      // 発行していない束縛の offer は扱わない。
      throw new Error("no inbound rail for offer route binding");
    }
    return rail;
  };
  /** `complete` だけの fallback（`docs/subetha-exact-inbound-design.md` §2）: 束縛が設定から消えた後でも、`ownsOffer` が真の rail に届ける。他の操作は fallback しない。 */
  const forOfferOrOwner = (offer: InboundOffer): InboundRail | undefined => {
    try {
      return forOffer(offer);
    } catch {
      for (const rail of new Set(Object.values(rails))) {
        if (typeof rail.ownsOffer === "function" && rail.ownsOffer(offer) === true) return rail;
      }
      return undefined;
    }
  };
  return {
    createOffer: (request) => forRoute(request.routeId).createOffer(request),
    preflight: (offer, credential, nowMs) => forOffer(offer).preflight(offer, credential, nowMs),
    // 呼び出しの文脈（route）を落とさない（運用者向け診断の route はここを通る。設計 A §3.5）。
    verify: (offer, credential, context) => forOffer(offer).verify(offer, credential, context),
    settle: (offer, credential, context) => forOffer(offer).settle(offer, credential, context),
    /*
     * 受信レール `subetha-exact` の任意の操作（設計 §2 の wrapper の契約）: **常に定義**し、下の rail に method が無ければ `settleWindowOf` は `undefined`、
     * `release`・`complete` は `{ outcome: "none" }`（core は「持たない」= 今までどおりと読む）。下の rail が持つなら結果をそのまま渡す。
     */
    // 標準入口の手元の署名の検査（`docs/x402-standard-entry-design.md` §4.4 (a)）: rail が持たない・例外・`true` 以外は全て「本物でない」（fail closed）。
    checkSignature: async (offer, credential) => {
      try {
        const rail = forOffer(offer);
        return typeof rail.checkSignature === "function" && (await rail.checkSignature(offer, credential)) === true;
      } catch {
        return false;
      }
    },
    settleWindowOf: (offer) => {
      const rail = forOffer(offer);
      return typeof rail.settleWindowOf === "function" ? rail.settleWindowOf(offer) : undefined;
    },
    ownsOffer: (offer) => forOfferOrOwner(offer) !== undefined,
    release: async (offer, context) => {
      const rail = forOffer(offer);
      return typeof rail.release === "function" ? rail.release(offer, context) : { outcome: "none" };
    },
    complete: async (offer, deliveryKey, outcome, context) => {
      const rail = forOfferOrOwner(offer);
      return rail !== undefined && typeof rail.complete === "function" ? rail.complete(offer, deliveryKey, outcome, context) : { outcome: "none" };
    },
  };
}

/**
 * 秘密のファイル（`docs/subetha-exact-inbound-design.md` §5.3）: `lstat` で通常のファイル（symlink 不可）、mode が **ちょうど 0600**、サイズ ≤ 4096、
 * UTF-8、trim 後が `^[\x21-\x7e]{16,4096}$`。違えば `ConfigError`（値・パスの中身は含めない）。
 */
export function readSecretFile(file: string, label: string): string {
  let stat;
  try {
    stat = lstatSync(file);
  } catch {
    throw new ConfigError(`${label}: the secret file cannot be read`);
  }
  if (!stat.isFile()) throw new ConfigError(`${label}: the secret file must be a regular file (not a symlink)`);
  if ((stat.mode & 0o777) !== 0o600) throw new ConfigError(`${label}: the secret file must have mode 0600`);
  if (stat.size > 4096) throw new ConfigError(`${label}: the secret file is too large`);
  let value: string;
  try {
    value = readFileSync(file, "utf8").trim();
  } catch {
    throw new ConfigError(`${label}: the secret file cannot be read`);
  }
  if (!/^[\x21-\x7e]{16,4096}$/.test(value)) throw new ConfigError(`${label}: the secret must be 16 to 4096 printable ASCII characters`);
  return value;
}

/** 運用者向けの transport 診断の出口（core の `note` と同じ stderr）。 */
export function reportTransportToStderr(write: (message: string) => void): (event: TransportEvent) => void {
  return (event) => write(`${formatTransportEvent(event)}\n`);
}

/**
 * adapter ごとの transport（SSRF 防御 A §3.4）。`allowLoopback` は**その adapter の能力**だけで決める:
 * 実能力は常に false、fixture の能力（`non-signing-fixture`、synthetic、`fixtureFacilitators`）だけ true。
 * env / 設定からは変えられない。
 */
export function transportFor(allowLoopback: boolean, report: (event: TransportEvent) => void, hooks: DynamicTransportHooks = {}): GuardedTransport {
  // 差し替え（試験）の上に方針の欄を重ねる。
  return createGuardedTransport({ ...hooks, allowLoopback, report });
}

/** 秘匿購入の配線（`docs/zktls-router-design.md` §9）。`createRouterCore` の `private` にそのまま渡す。 */
export interface PrivateWiring {
  readonly rails: Readonly<Record<string, PrivateOutboundRail>>;
  readonly runner: VerifierRunner;
  readonly trust: "mozilla" | "lab-fixture-ca";
  readonly hooksForTest?: PrivateHooksForTest;
  /** proxy 型の宛先の固定（増分 v1.5、`docs/zktls-router-proxy-design.md` §4.1）。動的 transport と同じ方針・同じ門。 */
  readonly pinDestination?: (host: string, context: TransportContext) => Promise<PinnedDestination>;
}

/** 受取先の検査の入力（`docs/credential-handover-design.md` §2・§5.3）。同じ network（完全一致）・同じ資産（大文字小文字を区別しない）の中だけで比べる。 */
export interface HandoverRecipientCheckInput {
  /** 今のこの口の USDC の受取先（設定）。 */
  readonly current: readonly HandoverRecipient[];
  /** 今の静的 route・動的プロファイル（秘匿のプロファイルを含む）の受信の受取先（設定）。 */
  readonly others: readonly HandoverRecipient[];
  /** 登録済みの（今または過去の）この口の受取先（`store.handoverRecipients()`）。 */
  readonly registered: readonly HandoverRecipient[];
  /** journal にある、この口でない購入の受信の受取先。 */
  readonly journal: readonly HandoverRecipient[];
  /** Router の送信鍵のアドレス（network ごと。資産は問わない）。 */
  readonly signers: readonly { readonly network: string; readonly address: string }[];
}

export type HandoverRecipientRefusal = "entry_recipient_is_handover_recipient" | "handover_recipient_has_other_purchases" | "handover_recipient_is_signer";

export type HandoverRecipientVerdict =
  | { readonly ok: true; /** まだ登録の無い今の受取先（登録する分）。 */ readonly register: readonly HandoverRecipient[] }
  | { readonly ok: false; readonly reason: HandoverRecipientRefusal };

/** 起動を止めるときの固定文（アドレスは載せない）。 */
export const HANDOVER_RECIPIENT_REFUSALS: Readonly<Record<HandoverRecipientRefusal, string>> = Object.freeze({
  entry_recipient_is_handover_recipient: "handover: a route or dynamic profile receives at an address that is or was a handover recipient on the same network and asset",
  handover_recipient_has_other_purchases: "handover.profiles: source.payTo already received purchases of another entry on the same network and asset (use a new dedicated address)",
  handover_recipient_is_signer: "handover.profiles: source.payTo must not be the Router's outbound signer address on that network",
});

/**
 * 起動時の受取先の検査（設計 §5.3 の「設定の変更をまたぐ分離」、タスク T-7）。純粋関数。順に:
 * (i) 今のほかの口の受取先が、登録済みの（今または過去の）この口の受取先と一致する → 起動しない;
 * (ii) 今のこの口の受取先が、journal のこの口でない購入の受取先と一致する → 起動しない;
 * (iii) 今のこの口の受取先が、その network の Router の送信鍵のアドレスと一致する → 起動しない。
 * どれにも当たらなければ、未登録の今の受取先を返す（登録済みは返さない: 登録は 1 回だけ）。
 */
export function checkHandoverRecipients(input: HandoverRecipientCheckInput): HandoverRecipientVerdict {
  const keyOf = (recipient: HandoverRecipient): string => `${recipient.network}\u0000${recipient.asset.toLowerCase()}\u0000${recipient.payTo.toLowerCase()}`;
  const registered = new Set(input.registered.map(keyOf));
  if (input.others.some((other) => registered.has(keyOf(other)))) {
    return { ok: false, reason: "entry_recipient_is_handover_recipient" };
  }
  const journal = new Set(input.journal.map(keyOf));
  if (input.current.some((own) => journal.has(keyOf(own)))) {
    return { ok: false, reason: "handover_recipient_has_other_purchases" };
  }
  if (input.current.some((own) => input.signers.some((signer) => signer.network === own.network && signer.address.toLowerCase() === own.payTo.toLowerCase()))) {
    return { ok: false, reason: "handover_recipient_is_signer" };
  }
  const register: HandoverRecipient[] = [];
  const seen = new Set<string>();
  for (const own of input.current) {
    const key = keyOf(own);
    if (registered.has(key) || seen.has(key)) continue;
    seen.add(key);
    register.push(own);
  }
  return { ok: true, register };
}

/**
 * `router.handover` が設定に無い起動でも行う受取先の検査（設計 §5.3 の (i)。Codex 実装レビュー 2 回目の must）: 今の静的 route・動的プロファイルの
 * 受取先が、登録済みの（過去の）この口の受取先と一致すれば `ConfigError`。この口を設定から外しても、過去にこの口の受取先だったアドレスは
 * ほかの入口の受取先にできない（外す前に署名された未使用の authorization が、その入口で通ってしまうため）。規則は `checkHandoverRecipients` のもの。
 */
export function assertNoPastHandoverRecipient(router: RouterConfig, registered: readonly HandoverRecipient[]): void {
  const verdict = checkHandoverRecipients({ current: [], others: configuredRecipients(router), registered, journal: [], signers: [] });
  if (!verdict.ok) throw new ConfigError(HANDOVER_RECIPIENT_REFUSALS[verdict.reason]);
}

/** 受取先の検査と登録が読む store の口（`IntentStore` が満たす）。 */
export type HandoverRecipientStore = Pick<IntentStore, "handoverRecipients" | "registerHandoverRecipient" | "all">;

/** journal と store に結び付く部品（`HandoverWiring.open` が作る）。 */
export interface HandoverStorage {
  /** この口の予算（行 `handover_budget_reserved` から再生。`promote()` を使う）。 */
  readonly budget: Budget;
  /** 署名の値の保管。**`recount` はまだ呼んでいない**（core の照合が呼ぶまで受付は閉じたまま。設計 §6.1）。 */
  readonly vault: HandoverVault;
  /** 未払いの注文の控え（動的の控えとは別の実体・別のディレクトリ `<journal のディレクトリ>/handover-orders`）。閉じるのは受け取った側。 */
  readonly ledger: QuoteLedger;
}

/**
 * この口（credential handover）の配線（`docs/credential-handover-design.md` §9）。設定 `router.handover` があるときだけ `ComposedRails.handover` にある。
 * core と HTTP の口はまだ作らない（後の配線のタスクがこれを受け取る）。`router.dynamic`・`router.private` に依らない。
 */
export interface HandoverWiring {
  readonly config: HandoverConfig;
  /**
   * `profileId` → 受信 adapter（usdc: この口に専用の x402 EVM の実体、zusdc: `subetha-exact` の adapter）。同じ実体が `ComposedRails.inbound` に
   * `handover:<profileId>` で登録済み（`createOffer` は `routeId` = `profileId`、ほかの操作は束縛の先頭語 `handover` で振り分く）。
   */
  readonly inbound: Readonly<Record<string, InboundRail>>;
  /**
   * core に渡す形の受信 rail（`HandoverCoreDeps.inbound`）: `inbound` と同じ実体に、x402（USDC）の実体の wire の `maxTimeoutSeconds` を添えたもの
   * （注文の受信の期限 = `acceptBy + maxTimeoutSeconds`。設計 §4.2）。`subetha-exact` は持たない（期限は Coordinator の注文のもの）。
   */
  readonly coreInbound: Readonly<Record<string, HandoverInbound>>;
  /** 上流の宛先にできないホスト名（送信 rail に渡したものと同じ。core にも渡す）。 */
  readonly denyHosts: readonly string[];
  /** `profileId` → 送信 rail（`discover`・`issueCredential`・`checkReceipt` だけ。有料の要求は送らない）。 */
  readonly rails: Readonly<Record<string, PrivateOutboundRail>>;
  /** 上流が MPP のプロファイルの送信 rail（Tempo。`rail: "mpp"` のプロファイルがあるときだけ。用意と署名だけで、Tempo へは何も送らない）。 */
  readonly tempoRail?: HandoverTempoRail;
  /** 起動時の確認（上流が MPP のプロファイルがあるときだけ: 能力の client と RPC ホストの申告）。受付の前に 1 回呼ぶ。違えば `ConfigError`。 */
  readonly verify?: () => Promise<void>;
  /** この口の門（`handover.limits` から。動的の門とは別の実体）。`transport` の宛先アドレスの枠はこの門が数える。 */
  readonly gate: DynamicGate;
  /** 上流の読み取りの守られた transport（動的と同じ方針: loopback 不可・DNS の期限・ヘッダの上限・門の `admit`。動的とは別の実体）。 */
  readonly transport: GuardedTransport;
  /** 起動時の受取先の検査の、設定から決まる入力。 */
  readonly recipients: Pick<HandoverRecipientCheckInput, "current" | "others" | "signers">;
  /** 受取先の検査（設計 §5.3 の (i)〜(iii)）と登録。当たれば `ConfigError`。何度呼んでも登録は 1 回。 */
  assertRecipients(store: HandoverRecipientStore): Promise<void>;
  /**
   * journal と store に結び付く部品を作る（core を作る側が、store の load の後・受付を開く前に 1 回呼ぶ）。先に `assertRecipients` を通す。
   * 途中で失敗したら、開いた控えを閉じてから投げ直す。
   */
  open(deps: {
    readonly journal: Journal;
    readonly store: HandoverRecipientStore & Pick<IntentStore, "byQuoteId" | "markedLedger">;
    readonly journalPath: string;
    readonly now?: () => number;
    /** 控えの行が journal に昇格済みか（既定は動的と同じ `store.byQuoteId`）。 */
    readonly isPromoted?: (quoteId: string) => boolean;
    /** 印のある journal だけ（必須）: この口の予算の上限（合成の時に 1 度だけ計算した承認の上限の `budget`。構成の `handover.budget` は読まない）。 */
    readonly budgetLimits?: BudgetLimits;
  }): Promise<HandoverStorage>;
}

/** `composeHandover` が合成（`composeRails`）から受け取るもの。 */
export interface HandoverComposeDeps {
  /** network → EVM の署名能力（`outboundCapabilitiesOf`）。 */
  readonly evmByNetwork: ReadonlyMap<string, EvmSigningCapability>;
  /** Tempo の能力（上流が MPP のプロファイルがあるときだけ使う。無ければ、そのプロファイルのある設定は起動しない）。 */
  readonly mppTempo?: MppTempoCapability;
  /** 設定の運用者アドレス（`operatorAddressesOf`）。 */
  readonly operatorAddresses: readonly string[];
  /** 拒否ホスト（facilitator・自分の canonical・RPC・能力の依存先）。 */
  readonly denyHosts: readonly string[];
  /** 動的と同じ作りの守られた transport を、渡した門で作る（別の実体）。 */
  readonly guardedTransport: (gate: DynamicGate) => GuardedTransport;
  /**
   * この口に専用の x402（EVM）の受信 adapter を作る（facilitator の解決は動的の x402 受信と同じ）。adapter の wire の `maxTimeoutSeconds` を添えて返す
   * （adapter の offer に載る値と同じでなければ、core は注文を作らない: `source_terms_mismatch`）。
   */
  readonly usdcInbound: (profile: HandoverProfile, transport: GuardedTransport) => HandoverInbound;
  /** `subetha-exact` の adapter（Coordinator の env が無ければ `undefined`）。 */
  readonly zusdcInbound: (profile: HandoverProfile) => InboundRail | undefined;
  /** 注文の控えの日付のファイルが symlink なら辿らない（`QuoteLedger` の `refuseSymlinkFiles`）。mainnet の形の合成だけが `true` を渡す。 */
  readonly ledgerRefusesSymlinkFiles?: boolean;
}

/** 設定の受取先（静的 route・動的プロファイル。秘匿のプロファイルは動的プロファイル）。`payTo` を持たないものは入れない。 */
function configuredRecipients(router: RouterConfig): HandoverRecipient[] {
  const recipients: HandoverRecipient[] = [];
  for (const route of Object.values(router.routes)) {
    if (route.source.payTo !== undefined) recipients.push({ network: route.source.network, asset: route.source.asset, payTo: route.source.payTo });
  }
  for (const profile of Object.values(router.dynamic?.profiles ?? {})) {
    if (typeof profile.source.payTo === "string") recipients.push({ network: profile.source.network, asset: profile.source.asset, payTo: profile.source.payTo });
  }
  return recipients;
}

/**
 * 合成できない受け渡しのプロファイルを起動時に断る。上流が MPP（`rail: "mpp"`）のプロファイルは合成できる（`docs/handover-mpp-upstream-tasks.md` M-T8）。
 * x402 のプロファイルは、入口の名前が `pay` と同じものだけ（core は x402 の注文を `pay === entry` で引く）。
 */
export function assertHandoverProfilesSupported(handover: HandoverConfig | undefined): void {
  for (const profile of handover?.profiles ?? []) {
    if (profile.rail === "mpp") continue;
    if (profile.entry !== profile.pay) throw new ConfigError(`handover.profiles.${profile.profileId}: entry other than pay is not supported yet`);
  }
}

/**
 * 上流が MPP の受け渡しの Tempo の能力（`docs/handover-mpp-upstream-design.md` §8）: 実鍵（`real-key`）の local account で、プロファイルの chain のもの。
 * 無い・署名しない fixture は `signer_not_authorized`（偽の署名者で代替しない）。chain や account の種類が違えば `ConfigError`。
 */
export function handoverTempoCapabilityOf(capability: MppTempoCapability | undefined, profiles: readonly HandoverMppProfile[]): MppTempoCapability {
  if (capability === undefined || capability.kind !== "real-key") throw new SignerNotAuthorizedError();
  // rail の署名口が受けるのは、viem の秘密鍵の local account だけ（`src/adapters/outbound/handover-tempo.ts` の `sign`）。違えば、受信が成立した後に署名で止まるので、起動時に断る。
  const account = capability.account as { readonly type?: unknown; readonly source?: unknown; readonly signTransaction?: unknown };
  if (account.type !== "local" || account.source !== "privateKey" || typeof account.signTransaction !== "function") {
    throw new ConfigError("handover: the Tempo capability must hold a local private-key account that can sign transactions");
  }
  for (const profile of profiles) {
    if (capability.chainId !== chainIdOf(profile.destination.network)) throw new ConfigError(`handover.profiles.${profile.profileId}: the Tempo capability is for another chain`);
  }
  return capability;
}

/**
 * 上流が MPP の受け渡しの rail に渡す運用者の集合: 設定の運用者アドレスに、**この口の全てのプロファイル**の専用の受取先を足す。
 * rail は自分のプロファイルの受取先しか知らない（zUSDC のプロファイルには受取先が無い）ので、別のプロファイルの受取先に払う challenge が通らないようにここで足す。純粋関数。
 */
export function handoverTempoOperatorAddressesOf(profiles: readonly HandoverProfile[], operatorAddresses: readonly string[]): readonly string[] {
  return [...new Set([...operatorAddresses, ...profiles.flatMap((profile) => (profile.source.payTo === undefined ? [] : [profile.source.payTo]))])];
}

/**
 * 上流が MPP の受け渡しの、起動時の確認（client を読むので非同期）: 能力の client が、プロファイルの chain の viem の素の `http` transport であること
 * （rail は RPC を守られた transport の上で組み直す）、その RPC のホストが拒否ホストに入っていること（上流の宛先にできない。`dependencyUrls` で申告する）。
 */
export async function assertHandoverTempoClient(capability: MppTempoCapability, profiles: readonly HandoverMppProfile[], denyHosts: readonly string[]): Promise<void> {
  for (const profile of profiles) {
    const chainId = chainIdOf(profile.destination.network);
    const client = await capability.getClient({ chainId });
    const plain = plainHttpTransportOf(client);
    if (plain === undefined || chainFor(client, chainId) === undefined) {
      throw new ConfigError(`handover.profiles.${profile.profileId}: the Tempo capability client must use viem's plain http transport on the profile's chain`);
    }
    let host: string | undefined;
    try {
      host = new URL(plain.url).hostname.toLowerCase().replace(/\.$/, "");
    } catch {
      host = undefined;
    }
    if (host === undefined || host === "" || !denyHosts.includes(host)) {
      throw new ConfigError("the Tempo capability's RPC host must be declared in RouterCapabilities.dependencyUrls (handover deny hosts)");
    }
  }
}

/**
 * この口（credential handover）の合成（設計 §9、タスク T-7）。`router.handover` が無ければ `undefined`（何も作らない）。あれば:
 * 門 → 守られた transport → 2 つの受信 adapter → 送信 rail（宛先の network ごとに署名能力。無ければ `signer_not_authorized`）を作り、
 * 受取先の検査のうち設定だけで決まる分（送信鍵のアドレス）をここで確かめる。journal に依る分は `assertRecipients`・`open`。
 */
export function composeHandover(config: Pick<RuntimeConfig, "router">, deps: HandoverComposeDeps): HandoverWiring | undefined {
  const handover = config.router.handover;
  if (handover === undefined) return undefined;
  assertHandoverProfilesSupported(handover);
  const gate = new DynamicGate({ limits: handover.limits });
  const transport = deps.guardedTransport(gate);
  if (transport.allowLoopback || !transport.boundsDns) {
    throw new ConfigError("the handover transport must not allow loopback and must bound DNS");
  }
  const inbound: Record<string, InboundRail> = {};
  const coreInbound: Record<string, HandoverInbound> = {};
  for (const profile of handover.profiles) {
    if (profile.sourceRail === "x402") {
      const made = deps.usdcInbound(profile, transport);
      inbound[profile.profileId] = made.rail;
      coreInbound[profile.profileId] = made;
      continue;
    }
    const adapter = deps.zusdcInbound(profile);
    if (adapter === undefined) {
      throw new ConfigError(`${SUBETHA_EXACT_FACILITATOR_URL_ENV} and ${SUBETHA_EXACT_TOKEN_FILE_ENV} are required when a handover profile uses sourceRail "subetha-exact"`);
    }
    inbound[profile.profileId] = adapter;
    coreInbound[profile.profileId] = { rail: adapter };
  }
  // 送信 rail は宛先の network ごとに 1 つ（能力は network に結び付く）。偽の署名者で代替しない。上流が x402 のプロファイルだけ。
  const rails: Record<string, PrivateOutboundRail> = {};
  const x402Profiles = handover.profiles.filter((profile): profile is HandoverX402Profile => profile.rail === "x402");
  for (const network of new Set(x402Profiles.map((profile) => profile.destination.network))) {
    const capability = deps.evmByNetwork.get(network);
    if (capability === undefined) {
      throw new SignerNotAuthorizedError();
    }
    const own = x402Profiles.filter((profile) => profile.destination.network === network);
    const rail = createHandoverX402Rail(capability, { profiles: own, transport, denyHosts: deps.denyHosts, operatorAddresses: deps.operatorAddresses, requireAuthorizationRecord: true });
    for (const profile of own) rails[profile.profileId] = rail;
  }
  // 上流が MPP のプロファイルがあるときだけ: Tempo の能力（実鍵だけ）と、同じ守られた transport の上の rail（設計 §8）。無ければ何も作らない。
  const mppProfiles = handover.profiles.filter((profile): profile is HandoverMppProfile => profile.rail === "mpp");
  let tempoRail: HandoverTempoRail | undefined;
  let tempoSigner: { readonly network: string; readonly address: string } | undefined;
  let verify: (() => Promise<void>) | undefined;
  if (mppProfiles.length > 0) {
    if (handover.tempo === undefined) throw new ConfigError('handover.tempo is required when a profile has rail "mpp"');
    const capability = handoverTempoCapabilityOf(deps.mppTempo, mppProfiles);
    tempoRail = createHandoverTempoRail(capability, {
      profiles: Object.fromEntries(mppProfiles.map((profile) => [profile.profileId, profile])),
      tempo: handover.tempo,
      transport,
      denyHosts: deps.denyHosts,
      operatorAddresses: handoverTempoOperatorAddressesOf(handover.profiles, deps.operatorAddresses),
    });
    tempoSigner = { network: mppProfiles[0]!.destination.network, address: capability.account.address };
    verify = () => assertHandoverTempoClient(capability, mppProfiles, deps.denyHosts);
  }
  const recipients: HandoverWiring["recipients"] = {
    current: handover.profiles.flatMap((profile) => (profile.source.payTo === undefined ? [] : [{ network: profile.source.network, asset: profile.source.asset, payTo: profile.source.payTo }])),
    others: configuredRecipients(config.router),
    signers: [
      ...[...deps.evmByNetwork.values()].map((capability) => ({ network: capability.network, address: capability.signer.address })),
      ...(tempoSigner === undefined ? [] : [tempoSigner]),
    ],
  };
  // 設定と能力だけで決まる分は合成の時に（journal を開く前に起動を止める）。
  const early = checkHandoverRecipients({ ...recipients, registered: [], journal: [] });
  if (!early.ok) throw new ConfigError(HANDOVER_RECIPIENT_REFUSALS[early.reason]);

  const assertRecipients = async (store: HandoverRecipientStore): Promise<void> => {
    const journal: HandoverRecipient[] = [];
    for (const intent of store.all()) {
      // この口の購入（欄が読めなかったものを含む）は数えない。
      if (intent.handover !== undefined || intent.handoverInvalid === true) continue;
      const payTo: unknown = intent.source.offer?.payTo;
      if (typeof payTo === "string" && payTo !== "") journal.push({ network: intent.source.network, asset: intent.source.asset, payTo });
    }
    const verdict = checkHandoverRecipients({ ...recipients, registered: store.handoverRecipients(), journal });
    if (!verdict.ok) throw new ConfigError(HANDOVER_RECIPIENT_REFUSALS[verdict.reason]);
    for (const recipient of verdict.register) await store.registerHandoverRecipient(recipient);
  };

  return {
    config: handover,
    inbound,
    coreInbound,
    denyHosts: deps.denyHosts,
    rails,
    ...(tempoRail === undefined ? {} : { tempoRail }),
    ...(verify === undefined ? {} : { verify }),
    gate,
    transport,
    recipients,
    assertRecipients,
    open: async ({ journal, store, journalPath, now, isPromoted, budgetLimits }) => {
      // 印のある journal: 上限は合成の時の承認の上限だけ（無ければ何も開かずに起動しない。構成の `handover.budget` は読まない。タスク P-T8）。
      const marked = store.markedLedger;
      if (marked !== undefined && budgetLimits === undefined) throw new Error("a marked journal needs the approved budget limits captured at composition");
      await assertRecipients(store);
      // 印のある journal: 記録の reducer が受けた予約の行の写しから数える（store の行の門と同じ列）。testnet の journal は今までどおり行から。
      const budget = marked === undefined ? Budget.loadHandover(handover.budget, journal) : Budget.loadHandoverFrom(budgetLimits!, marked.reservations);
      const ledger = await QuoteLedger.open({
        dir: handoverLedgerDirOf(journalPath),
        ...(now === undefined ? {} : { now }),
        retentionDays: handover.limits.ledgerRetentionDays,
        isPromoted: isPromoted ?? ((quoteId) => store.byQuoteId(quoteId) !== undefined),
        ...(deps.ledgerRefusesSymlinkFiles === true ? { refuseSymlinkFiles: true } : {}),
      });
      try {
        const vault = createHandoverVault({
          dir: path.resolve(handover.vaultDir),
          maxStoredCredentials: handover.maxStoredCredentials,
          maxStoredBytes: handover.maxStoredBytes,
          ...(now === undefined ? {} : { now }),
        });
        return { budget, vault, ledger };
      } catch (error) {
        await ledger.close().catch(() => undefined);
        throw error;
      }
    },
  };
}

/** この口の USDC の受信（kind `x402`）の wire の `maxTimeoutSeconds`（`ROUTER_X402_INBOUND_OFFER_SECONDS` が無いとき。x402 の受信 adapter の既定と同じ）。 */
export const HANDOVER_X402_WIRE_TIMEOUT_SECONDS = HANDOVER_WIRE_TIMEOUT_SECONDS;

/** この口の未払いの注文の控えのディレクトリ名（journal と同じ階層。動的の `dynamic-quotes` の隣）。値は `quote-ledger.ts` の 1 か所。 */
export { HANDOVER_LEDGER_DIR };

/**
 * 受取先の検査と登録（設計 §5.3）を、journal を 1 度開いて行う（運用の道具と試験の口。当たれば `ConfigError`。journal の lock は必ず返す）。
 * **実入口（`startRouter`）はこれを呼ばない**: 同じ検査は `HandoverWiring.open`（`handoverCoreOptionsOf` の `attach`）が、core の store の load の直後・
 * ほかの初期化と受付の前に行う（journal を 2 度開かない）。
 */
export async function assertHandoverRecipientsAtStartup(wiring: Pick<HandoverWiring, "assertRecipients">, journalPath: string): Promise<void> {
  const journal = await openJournal({ journalPath });
  try {
    await wiring.assertRecipients(await IntentStore.load(journal));
  } finally {
    await journal.close();
  }
}

/**
 * core に渡す送信 rail（`HandoverCoreDeps.outbound` は 1 つ）: プロファイルごとの rail（宛先の network ごとに 1 つ）へ振り分ける。
 * `discover`・`issueCredential` は `profileId`、`checkReceipt` は offer の network で引く。引けなければ投げる／断る（ほかの rail で代替しない）。
 */
export function handoverOutboundOf(wiring: Pick<HandoverWiring, "config" | "rails">): PrivateOutboundRail {
  const byNetwork = new Map<string, PrivateOutboundRail>();
  for (const profile of wiring.config.profiles) {
    const rail = wiring.rails[profile.profileId];
    if (rail !== undefined) byNetwork.set(profile.destination.network, rail);
  }
  const railOf = (profileId: string): PrivateOutboundRail => {
    const rail = Object.hasOwn(wiring.rails, profileId) ? wiring.rails[profileId] : undefined;
    if (rail === undefined) throw new Error("handover: no outbound rail for the profile");
    return rail;
  };
  return {
    rail: "x402",
    discover: (profileId, target, options) => railOf(profileId).discover(profileId, target, options),
    issueCredential: (args) => railOf(args.profileId).issueCredential(args),
    checkReceipt: (headerValue, offer, issued) => {
      const rail = byNetwork.get(offer.network);
      return rail === undefined ? { ok: false, reason: "no_outbound_rail" } : rail.checkReceipt(headerValue, offer, issued);
    },
  };
}

/** `handoverCoreOptionsOf` に渡すもの（journal と store は core が開いたものを `attach` が受け取る）。 */
export interface HandoverCoreWiringDeps {
  /** 買い手に示す base URL（`config.http.x402EntryBaseUrl`、無ければ `config.http.canonicalBaseUrl`。`resource.url` の組み立てにだけ使う）。 */
  readonly canonicalBaseUrl: string;
  readonly journalPath: string;
  /** 返金の方針が `manual` の配備（開示の文の切り替えだけ）。 */
  readonly refundsManual?: boolean;
  /** 運用者向けの短い記録（固定の語だけ）。 */
  readonly note?: (message: string) => void;
  readonly diagnostics?: DiagnosticsSink;
  /** 試験だけ: core の停止点。 */
  readonly hooksForTest?: HandoverHooksForTest;
  /**
   * 印のある journal の配備だけ（タスク P-T5b）: この配備の送信の署名者（小文字のアドレス）。core を作る前に、store に 1 度だけ置く
   * （`setLiveOutboundSigner`。注文の `created` の署名者の欄と、署名者の入れ替えの決まりが使う）。
   */
  readonly outboundSigner?: string;
  /**
   * 印のある journal の配備だけ（タスク P-T8）: 合成の時に 1 度だけ計算した、深く凍った承認の上限（`MainnetComposed.approvedLimits`）。store に置く上限と、
   * この口の予算の上限は、どちらもこの値（構成から計算し直さない）。印のある journal でこれが無ければ起動しない。
   */
  readonly approvedLimits?: ApprovedHandoverLimits;
  /** 印のある journal の配備だけ: 受信の証拠の道（起動時の検査を通した読み手）。 */
  readonly evidence?: HandoverEvidenceDeps;
  /** 照合が済んだ core を受け取る（HTTP の口に渡す）。照合が済むまで呼ばれない = それまで受付は無い。 */
  readonly onCore: (core: HandoverCore) => void;
}

/**
 * `createRouterCore` の `handover` に渡す接続（設計 §9）。`attach` は store の load の直後に 1 回呼ばれ、この順で進む:
 * 受取先の検査と登録（`wiring.open` の中。当たれば `ConfigError`）→ 予算・控え・保管 → core → **再起動の照合（`reconcile`）** → `onCore`。
 * どこかで投げれば、開いた控えを閉じてから投げ直す（起動しない）。返す `close` は core → 控えの順（core の `close()` が journal の前に呼ぶ）。
 */
export function handoverCoreOptionsOf(wiring: HandoverWiring, deps: HandoverCoreWiringDeps): NonNullable<RouterCoreOptions["handover"]> {
  return {
    attach: async ({ journal, store, now, nextPaymentId }) => {
      // 印のある journal の配備: 合成の時の承認の上限が無ければ、何も開かずに起動しない（構成から計算し直さない。タスク P-T8）。
      if (store.marked && deps.approvedLimits === undefined) throw new Error("a marked journal needs the approved limits captured at composition");
      const storage = await wiring.open({ journal, store, journalPath: deps.journalPath, now, ...(deps.approvedLimits === undefined ? {} : { budgetLimits: deps.approvedLimits.budget }) });
      let core: ReturnType<typeof createHandoverCore> | undefined;
      try {
        // 印のある journal の配備: 承認の上限（合成の時に 1 度だけ計算した値）を、注文を 1 つも受ける前に store に置く。読み込んだ行が上限に収まらなければ
        // 投げる（起動しない。タスク P-T8）。置かない store は注文の行も予約の行も書かない。
        if (store.marked) store.setMarkedLimits(deps.approvedLimits!);
        // 印のある journal の配備: 今の設定の署名者を、注文を 1 つも受ける前に store に置く（置けなければ起動しない）。
        if (deps.outboundSigner !== undefined) store.setLiveOutboundSigner(deps.outboundSigner);
        core = createHandoverCore({
          ...(deps.evidence === undefined ? {} : { evidence: deps.evidence }),
          handover: wiring.config,
          canonicalBaseUrl: deps.canonicalBaseUrl,
          ...(deps.refundsManual === true ? { refundsManual: true } : {}),
          store,
          budget: storage.budget,
          ledger: storage.ledger,
          vault: storage.vault,
          gate: wiring.gate,
          inbound: wiring.coreInbound,
          outbound: handoverOutboundOf(wiring),
          ...(wiring.tempoRail === undefined ? {} : { outboundMpp: wiring.tempoRail }),
          now,
          nextPaymentId,
          denyHosts: wiring.denyHosts,
          ...(deps.note === undefined ? {} : { note: deps.note }),
          ...(deps.diagnostics === undefined ? {} : { diagnostics: deps.diagnostics }),
          ...(deps.hooksForTest === undefined ? {} : { hooksForTest: deps.hooksForTest }),
        });
        // 再起動の照合（設計 §8）。済むまで HTTP の口には渡さない。
        await core.reconcile();
        // 確かめの済んでいない注文（前のプロセスが証拠の確かめの途中で落ちた）の確かめ直し。受付を開く前に 1 度（証拠の道が無ければ何もしない）。
        // 済まなかった注文が残れば、回復の柵が残る: 起動はするが、新しい注文も決済も発行も受けない（見届け P-T5c が、続けて呼んで進める）。
        if (deps.evidence !== undefined) {
          const recovery = await core.recoverObservations();
          if (recovery.open > 0) deps.note?.(`handover observation recovery is not complete (open=${recovery.open}); new orders, settlement and issuance stay unavailable until it completes`);
          // 見届けの繰り返し（タスク P-T5c）: 巡回のたびに、確かめ直しの済んでいない注文の確かめ直しも続ける。止めるのは core の `close`。
          core.startWitness();
        }
      } catch (error) {
        await core?.close().catch(() => undefined);
        await storage.ledger.close().catch(() => undefined);
        throw error;
      }
      const ready = core;
      deps.onCore(ready);
      return {
        ownsPayment: (paymentId, principalId, order) => ready.ownsPayment(paymentId, principalId, order),
        close: async () => {
          await ready.close();
          await storage.ledger.close();
        },
      };
    },
  };
}

export interface ComposedRails {
  readonly inbound: InboundRail;
  readonly outbound: OutboundRail;
  /** この口（credential handover。設定 `router.handover` があるときだけ）。core は `handoverCoreOptionsOf` で `createRouterCore` に繋ぐ。 */
  readonly handover?: HandoverWiring;
  /** 秘匿購入（設定 `router.private` があるときだけ）。 */
  readonly private?: PrivateWiring;
  /** 式の価格の供給（式の route があるときだけ。`docs/exact-pricing-design.md`）。 */
  readonly exactPricing?: ExactPricing;
  readonly balanceOf?: (id: string, asset: string) => Promise<bigint | undefined>;
  readonly dynamic?: DynamicWiring;
  readonly startup?: () => Promise<void>;
  /** adapter の資源の解放（`subetha-exact` の ledger の lock）。`startRouter` は core の `close()` の後に呼ぶ（起動の失敗の片付けと drain の両方）。 */
  readonly shutdown?: () => Promise<void>;
  /** `createRouterCore` の `onStoreLoaded` に渡す（`docs/mpp-solana-design.md` §2.3）。MPP Solana 受信の replay 検査が journal の消費済み署名を読む。 */
  readonly bindConsumed: (view: { readonly settledSourceTxRefs: ReadonlySet<string> }) => void;
}

/**
 * mainnet の形の受信の facilitator への transport（`composeMainnet` が使う）: loopback を許すのは、束が示す origin（設定の検査済み）への要求だけ
 * （要求ごとに origin の完全一致を確かめる。設計 §1.1 の表の最後の行「loopback の通信は、この origin にだけ許す」）。
 */
export function mainnetFacilitatorTransportOf(origin: string, hooks: DynamicTransportHooks, report: (event: TransportEvent) => void): GuardedTransport {
  return originPinnedTransport(createGuardedTransport({ ...hooks, allowLoopback: true, report, dns: { timeoutMs: 3_000, maxInFlight: 16 } }), new Set([origin]), report);
}

export function composeRails(
  config: RuntimeConfig,
  capabilities: RouterCapabilities,
  reportToOperator: (event: TransportEvent) => void = reportTransportToStderr((m) => process.stderr.write(m)),
  note: (message: string) => void = (m) => process.stderr.write(`${m}\n`),
): ComposedRails {
  // 全部の transport が共有する `report`（§2.3 の 2）。元の出口を先に呼び、購入の scope の中だけ診断に残す。
  const report = diagnosticReportOf(reportToOperator, capabilities.diagnostics);
  // loopback の相手の allowlist（設計 §3.5）。形の検査は構成によらず起動時に（fail closed）。能力が無ければ `undefined`。
  const localOrigins = localCounterpartyOriginsOf(capabilities.localCounterparties);
  // 合成レールは `synthetic` を明示したときだけ（既定では選ばれない）。
  if (config.adapterMode === "synthetic") {
    if (config.synthetic === undefined) {
      throw new SignerNotAuthorizedError();
    }
    if (config.router.dynamic !== undefined) {
      // 合成レールには動的経路が無い（上流の URL を受け取ると例外になる）。設定があっても組まない。
      throw new ConfigError("dynamic upstream URLs are not available with the synthetic rails");
    }
    if (config.router.private !== undefined) {
      throw new ConfigError("private purchases are not available with the synthetic rails");
    }
    if (config.router.handover !== undefined) {
      // 合成レールには `subetha-exact` も x402 の受信も送らない署名の rail も無い。動的・秘匿と同じく、設定があっても組まない。
      throw new ConfigError("credential handover is not available with the synthetic rails");
    }
    return {
      inbound: createSubethaInbound({ facilitatorUrl: config.synthetic.facilitatorUrl, transport: transportFor(true, report) }),
      outbound: createSyntheticX402Outbound({ upstreams: config.synthetic.upstreams, transport: transportFor(true, report) }),
      bindConsumed: () => {},
    };
  }

  const real = config.real;
  if (real === undefined) {
    throw new SignerNotAuthorizedError();
  }
  const staticHooks = capabilities.transportHooksForTest ?? {};
  /**
   * EVM testnet 4 つの静的の相手のうち loopback に届かせるもの（設計 §3.5、SR-E2）。起動時に決める: allowlist に無い loopback の URL・一部だけの送信の組は
   * ここで起動を止める。能力が無ければ空（以下の配線は今までどおり）。
   */
  const localPlan = localCounterpartyPlanOf(
    config.router.routes,
    real.upstreams,
    (network) => (network === LEGACY_X402_INBOUND_NETWORK ? real.x402InboundFacilitatorUrl : real.x402InboundFacilitators?.[network]?.url),
    localOrigins,
    config.router.dynamic?.profiles ?? {},
    capabilities.localCounterparties?.baseSepoliaInbound === true ? SELF_FACILITATOR_NETWORKS : EVM_TESTNET_NETWORKS,
  );

  /**
   * 動的上流 URL（設計 §3.1・§7.3）。transport は route 用とは別のインスタンスで、**loopback を許さず**、名前解決に期限、
   * 応答ヘッダに上限、接続の前に宛先アドレスの枠（門）。上流・facilitator・RPC のすべてがこれを通る。
   */
  const dynamicConfig = config.router.dynamic;
  const profiles = dynamicConfig?.profiles ?? {};
  const gate = dynamicConfig === undefined ? undefined : new DynamicGate({ limits: dynamicConfig.limits });
  /** 門つきの守られた transport（動的と、この口 = credential handover が同じ作りの別の実体を持つ。`docs/credential-handover-design.md` §4.3）。 */
  const gatedTransportOf = (admitGate: DynamicGate): GuardedTransport => {
    const base: GuardedTransportOptions = {
      allowLoopback: false,
      report,
      maxHeaderSize: DYNAMIC_RESPONSE_LIMITS.maxHeaderBytes,
      dns: { timeoutMs: 3_000, maxInFlight: 16 },
      admit: (addresses) => {
        const admitted = admitGate.admitAddresses(addresses);
        return admitted.ok ? admitted.lease : undefined;
      },
    };
    // fixture の差し替え（あれば）の**上に**方針の欄を重ねる。方針は fixture から変えられない。
    return createGuardedTransport({ ...(capabilities.dynamicTransportHooksForTest ?? {}), ...base });
  };
  const dynamicTransport = ((): GuardedTransport | undefined => {
    if (dynamicConfig === undefined || gate === undefined) return undefined;
    const transport = gatedTransportOf(gate);
    if (transport.allowLoopback || !transport.boundsDns) {
      throw new ConfigError("the dynamic transport must not allow loopback and must bound DNS");
    }
    return transport;
  })();
  /** この口（credential handover）の設定とプロファイル（無ければ空: 以下の配線は何も足さない）。 */
  const handoverConfig = config.router.handover;
  assertHandoverProfilesSupported(handoverConfig);
  const handoverProfiles = handoverConfig?.profiles ?? [];
  const handoverZusdc = handoverProfiles.find((profile) => profile.sourceRail === "subetha-exact");
  /**
   * この口の USDC の受信の facilitator が loopback のとき（動的の受信と同じ規則。設計 `docs/evm-testnets-hosted-design.md` §3）: 対象の network で、
   * allowlist（`localCounterparties`）に無ければ起動しない。あれば `profileId` → その origin。能力が無ければ空。
   */
  const handoverLocalOrigins = new Map<string, string>();
  if (localOrigins !== undefined) {
    const localInboundNetworks = capabilities.localCounterparties?.baseSepoliaInbound === true ? SELF_FACILITATOR_NETWORKS : EVM_TESTNET_NETWORKS;
    for (const profile of handoverProfiles) {
      if (profile.sourceRail !== "x402" || !localInboundNetworks.has(profile.source.network)) continue;
      const url = profile.source.network === LEGACY_X402_INBOUND_NETWORK ? real.x402InboundFacilitatorUrl : real.x402InboundFacilitators?.[profile.source.network]?.url;
      if (url === undefined || !isLoopbackUrl(url)) continue;
      const origin = new URL(url).origin;
      if (!localOrigins.has(origin)) {
        throw new ConfigError(`handover.profiles.${profile.profileId}: the inbound facilitator is a loopback address that RouterCapabilities.localCounterparties does not list`);
      }
      handoverLocalOrigins.set(profile.profileId, origin);
    }
  }
  /** MPP 受信の RPC（設定が無ければ chain の既知の公開 RPC）。拒否ホストにも入れる。 */
  const mppInboundRpcUrlFor = (chainId: number): string | undefined => real.mppInboundRpcUrl ?? [tempoMainnet, tempoModerato].find((chain) => chain.id === chainId)?.rpcUrls.default.http[0];
  // Tempo（EVM）の受信だけ。Solana の MPP 受信は Solana RPC（`solanaRpcUrl`）を使う（`docs/mpp-solana-design.md` §1.4・§3.1）。
  const mppInboundChains = [
    ...Object.values(config.router.routes).filter((route) => route.sourceRail === "mpp" && networkFamilyOf(route.source.network) === "evm").map((route) => Number(route.source.network.replace(/^eip155:/, ""))),
    ...Object.values(profiles).filter((profile) => profile.sourceRail === "mpp" && networkFamilyOf(profile.source.network) === "evm").map((profile) => Number(profile.source.network.replace(/^eip155:/, ""))),
  ];
  /**
   * 自分自身と依存先には向けない（設計 §7.4）: facilitator・自分の canonical・受信 MPP の RPC・能力の依存先の各ホスト名。
   * **静的 route の上流は入れない**（owner の決定 2026-10-06）: 上流は運営の内側ではなく、静的 route で誰でも買える公開サービスで、
   * 動的に向けても内側への経路は開かない。増えるのは接続の頻度だけで、宛先ホストの枠（§7.3）で抑える。
   */
  const networks = capabilities.knownNetworksForTest ?? KNOWN_NETWORKS;
  const x402InboundNetworks = new Set<string>([
    ...Object.values(config.router.routes).filter((route) => route.sourceRail === "x402").map((route) => route.source.network),
    ...Object.values(profiles).filter((profile) => profile.sourceRail === "x402").map((profile) => profile.source.network),
    // この口の USDC の受信も x402（facilitator の解決は動的の x402 受信と同じ）。
    ...handoverProfiles.filter((profile) => profile.sourceRail === "x402").map((profile) => profile.source.network),
  ]);
  // SVM の受信（x402 と MPP の両方）と送信（送信の設計 §2.2）: どちらかがあれば Solana RPC は依存先・拒否ホストに入る。
  const { inbound: usesSvmInbound, outbound: usesSvmOutbound } = svmUsageOf(config.router.routes, profiles);
  const solanaRpcUrl = usesSvmInbound || usesSvmOutbound ? (real.solanaRpcUrl ?? DEFAULT_SOLANA_RPC_URL) : undefined;
  const dependencyUrls = (): (string | undefined)[] => [
    real.subethaFacilitatorUrl,
    real.subethaExact?.facilitator.url,
    real.subethaExact?.settleFacilitator.url,
    real.x402InboundFacilitatorUrl,
    ...Object.values(real.x402InboundFacilitators ?? {}).map((facilitator) => facilitator.url),
    solanaRpcUrl,
    config.http.canonicalBaseUrl,
    ...mppInboundChains.map((chainId) => mppInboundRpcUrlFor(chainId)),
    ...(capabilities.dependencyUrls ?? []),
  ];
  const denyHosts = dynamicConfig === undefined ? [] : denyHostsOf(dynamicConfig.denyHosts, dependencyUrls());
  // 送信の能力を network で引く（送信の設計 §2.1〜§2.2、FR-27）。起動時の検査: key と能力の network の完全一致、重複、family。
  const { evmByNetwork, svmByNetwork } = outboundCapabilitiesOf(capabilities);
  // 運用者の集合（送信の設計 §2.3、FR-38）: (a) 受信の受取先、(b) 注入された送信能力の公開アドレス。(c) の ATA は SVM の adapter の startup で足す（U8）。
  const operatorAddresses = operatorAddressesOf(config.router, profiles, { evmByNetwork, svmByNetwork, ...(capabilities.mppTempo === undefined ? {} : { mppTempo: capabilities.mppTempo }) });
  /** SVM の adapter が共有する可変の集合（`startup()` が (c) の ATA を足す。EVM・MPP の adapter は配列の写しで足りる: ATA は SVM の offer にしか現れない）。 */
  const operatorSet = new Set<string>(operatorAddresses);

  const dynamicOptionsFor = (rail: "x402" | "mpp", network: string) => {
    if (dynamicTransport === undefined) return {};
    const own = Object.fromEntries(Object.entries(profiles).filter(([, profile]) => profile.rail === rail && profile.destination.network === network));
    return Object.keys(own).length === 0 ? {} : { dynamic: { profiles: own, transport: dynamicTransport, denyHosts, operatorAddresses } };
  };

  // 経路ごとに必要な能力だけを要求する（レール B だけの構成でも A の鍵を要求しない）。組は (rail, network)。プロファイルも数える。
  const pairsInUse = new Map<string, { readonly rail: string; readonly network: string }>();
  for (const route of Object.values(config.router.routes)) {
    const rail = route.rail ?? "x402";
    pairsInUse.set(outboundPairKeyOf(rail, route.destination.network), { rail, network: route.destination.network });
  }
  for (const profile of Object.values(profiles)) {
    pairsInUse.set(outboundPairKeyOf(profile.rail, profile.destination.network), { rail: profile.rail, network: profile.destination.network });
  }
  /** その組が担当する経路の上流だけを渡す（A の検査を B の URL に掛けない）。 */
  const upstreamsFor = (rail: string, network: string): Record<string, string> =>
    Object.fromEntries(
      Object.entries(config.router.routes)
        .filter(([, route]) => (route.rail ?? "x402") === rail && route.destination.network === network)
        .map(([routeId]) => [routeId, real.upstreams[routeId] as string]),
    );
  /** 組み直しに使う EIP-712 domain（表）。静的 route は `tokenDomain` を持たないので、その network の資産の domain を全部渡す。 */
  const tokenDomainsFor = (network: string): Record<string, { name: string; version: string }> => {
    const entry = knownNetworkOf(networks, network);
    return Object.fromEntries((entry?.assets ?? []).filter((asset) => asset.domain !== undefined).map((asset) => [asset.id.toLowerCase(), asset.domain!]));
  };

  const rails: Record<string, OutboundRail> = {};
  /** SVM の送信 adapter の `startup()`（後で `startupChecks` に入れる。受信の検査の後に走る）。 */
  const svmStartups: Array<() => Promise<void>> = [];
  for (const [key, pair] of pairsInUse) {
    if (pair.rail === "x402" && networkFamilyOf(pair.network) === "evm") {
      const capability = evmByNetwork.get(pair.network);
      if (capability === undefined) {
        // 実 SDK 配線はできているが、この network の署名能力が無い。偽の署名者で代替しない。
        throw new SignerNotAuthorizedError();
      }
      const rebuild = pair.network !== BASE_SEPOLIA_NETWORK;
      // EVM testnet 4 つだけ: 有料要求の期限をチェーン別に（`docs/evm-testnets-x402-design.md` §3.6）。ほかの network は既定（30 秒）のまま。
      const testnetDeadlines = evmTestnetDeadlinesOf(pair.network);
      const localOutbound = localPlan.outbound.get(pair.network);
      rails[key] = createX402Outbound({
        // 上流用の署名は、core が渡す記録（`destination_authorization`）を書けた時だけ作る（`docs/refund-design.md` §4.2）。
        requireAuthorizationRecord: true,
        ...(testnetDeadlines === undefined ? {} : { paidTimeoutMs: testnetDeadlines.outboundPaidMs }),
        upstreams: upstreamsFor(pair.rail, pair.network),
        capability,
        // EVM testnet の組の上流が全部 allowlist の loopback なら、loopback を許し要求ごとに origin を確かめる transport（設計 §3.5）。それ以外は今まで。
        transport: localOutbound === undefined ? transportFor(capability.kind === "non-signing-fixture", report, staticHooks) : originPinnedTransport(transportFor(true, report, staticHooks), localOutbound, report),
        operatorAddresses,
        // Base 以外の EVM（Arc）は組み直しの署名器で（送信の設計 §3.2）。Base は従来の経路。
        rebuildSignatures: rebuild,
        ...(rebuild ? { tokenDomains: tokenDomainsFor(pair.network) } : {}),
        ...dynamicOptionsFor("x402", pair.network),
        // 送信の段の診断（タスク R-4）。動的の経路にも同じ sink が渡る。無ければ何も記録しない。
        ...(capabilities.diagnostics === undefined ? {} : { diagnostics: capabilities.diagnostics }),
      });
      continue;
    }
    if (pair.rail === "x402" && networkFamilyOf(pair.network) === "svm") {
      const capability = svmByNetwork.get(pair.network);
      if (capability === undefined || solanaRpcUrl === undefined) {
        // この network の署名能力が無い（U8-a。偽の署名者で代替しない）。
        throw new SignerNotAuthorizedError();
      }
      // 表の資産（この network の資産は 1 つ）: mint・桁・token program。送信の宛先が別の資産なら設定の照合で既に落ちている。
      const entry = knownNetworkOf(networks, pair.network);
      const known = entry?.assets[0];
      if (entry === undefined || known === undefined || known.tokenProgram === undefined || entry.assets.length !== 1) {
        throw new ConfigError(`outbound ${pair.network}: the table must list exactly one asset with a token program`);
      }
      const ownRoutes = Object.entries(config.router.routes).filter(([, route]) => (route.rail ?? "x402") === "x402" && route.destination.network === pair.network);
      for (const [routeId, route] of ownRoutes) {
        if (route.destination.asset !== known.id) throw new ConfigError(`routes.${routeId}: the destination asset is not the table's mint for ${pair.network}`);
      }
      const ownProfiles = Object.fromEntries(Object.entries(profiles).filter(([, profile]) => profile.rail === "x402" && profile.destination.network === pair.network));
      // RPC は受信の起動時の検査と同じ作り（fixture の差し替えの上に loopback の方針と DNS の期限。送信の設計 §2.2）。
      const rpcTransport = svmRpcTransportOf(staticHooks, capabilities.fixtureFacilitators === true, report);
      const svmRail = createX402SvmOutbound({
        network: pair.network,
        upstreams: upstreamsFor(pair.rail, pair.network),
        destinations: Object.fromEntries(ownRoutes.map(([routeId, route]) => [routeId, { payTo: route.destination.payTo, asset: route.destination.asset, scheme: route.destination.scheme }])),
        capability,
        transport: transportFor(false, report, staticHooks),
        rpc: { url: solanaRpcUrl, transport: rpcTransport },
        operatorAddresses: operatorSet,
        mint: known.id,
        decimals: known.decimals,
        tokenProgram: known.tokenProgram,
        ...(dynamicTransport === undefined || Object.keys(ownProfiles).length === 0 ? {} : { dynamic: { profiles: ownProfiles, transport: dynamicTransport, denyHosts } }),
        ...(capabilities.svmOutboundHooksForTest === undefined ? {} : { hooksForTest: capabilities.svmOutboundHooksForTest }),
        ...(capabilities.diagnostics === undefined ? {} : { diagnostics: capabilities.diagnostics }),
      });
      rails[key] = svmRail;
      // 起動時の非同期の準備（Router の ATA・運用者の ATA・静的の宛先 ATA の検査）。`startRouter` が core を作る前に待つ。
      svmStartups.push(() => svmRail.startup());
      continue;
    }
    if (pair.rail === "mpp" && networkFamilyOf(pair.network) === "svm") {
      // Solana 宛の MPP（`docs/mpp-solana-design.md` §2.2・§4）: x402 SVM 送信と同じ能力・RPC・表の資産。pull だけ（D-23）。
      const capability = svmByNetwork.get(pair.network);
      if (capability === undefined || solanaRpcUrl === undefined) {
        throw new SignerNotAuthorizedError();
      }
      const entry = knownNetworkOf(networks, pair.network);
      const known = entry?.assets[0];
      if (entry === undefined || known === undefined || known.tokenProgram === undefined || entry.assets.length !== 1) {
        throw new ConfigError(`outbound ${pair.network}: the table must list exactly one asset with a token program`);
      }
      const ownRoutes = Object.entries(config.router.routes).filter(([, route]) => (route.rail ?? "x402") === "mpp" && route.destination.network === pair.network);
      for (const [routeId, route] of ownRoutes) {
        if (route.destination.asset !== known.id) throw new ConfigError(`routes.${routeId}: the destination asset is not the table's mint for ${pair.network}`);
        if (route.destination.scheme !== MPP_SOLANA_SCHEME) throw new ConfigError(`routes.${routeId}: the destination scheme must be ${MPP_SOLANA_SCHEME} for MPP on ${pair.network}`);
      }
      const ownProfiles = Object.fromEntries(Object.entries(profiles).filter(([, profile]) => profile.rail === "mpp" && profile.destination.network === pair.network));
      const rpcTransport = svmRpcTransportOf(staticHooks, capabilities.fixtureFacilitators === true, report);
      const mppSvmRail = createMppSolanaOutbound({
        network: pair.network,
        upstreams: upstreamsFor(pair.rail, pair.network),
        destinations: Object.fromEntries(ownRoutes.map(([routeId, route]) => [routeId, { payTo: route.destination.payTo, asset: route.destination.asset, scheme: route.destination.scheme }])),
        capability,
        transport: transportFor(false, report, staticHooks),
        rpc: { url: solanaRpcUrl, transport: rpcTransport },
        operatorAddresses: operatorSet,
        mint: known.id,
        decimals: known.decimals,
        tokenProgram: known.tokenProgram,
        ...(dynamicTransport === undefined || Object.keys(ownProfiles).length === 0 ? {} : { dynamic: { profiles: ownProfiles, transport: dynamicTransport, denyHosts } }),
        ...(capabilities.svmOutboundHooksForTest === undefined ? {} : { hooksForTest: capabilities.svmOutboundHooksForTest }),
      });
      rails[key] = mppSvmRail;
      svmStartups.push(() => mppSvmRail.startup());
      continue;
    }
    if (pair.rail === "mpp") {
      const capability = capabilities.mppTempo;
      if (capability === undefined) {
        throw new SignerNotAuthorizedError();
      }
      rails[key] = createMppOutbound({
        upstreams: upstreamsFor(pair.rail, pair.network),
        capability,
        transport: transportFor(capability.kind === "non-signing-fixture", report, staticHooks),
        operatorAddresses,
        ...dynamicOptionsFor("mpp", pair.network),
      });
      continue;
    }
    // 知らないレール名は合成にも落とさず起動を止める。
    throw new SignerNotAuthorizedError();
  }

  // 受信レールも route ごとに選ぶ（既定は subetha＝既存構成をそのまま維持）。
  const inboundLoopback = capabilities.fixtureFacilitators === true;
  const inboundRails: Record<string, InboundRail> = {
    subetha: createSubethaInbound({
      facilitatorUrl: real.subethaFacilitatorUrl,
      transport: transportFor(inboundLoopback, report, staticHooks),
    }),
  };
  const usesX402Inbound = x402InboundNetworks.size > 0;
  /**
   * 受信レール `subetha-exact`（Router = SubEtha v2 facilitator の Provider。`docs/subetha-exact-inbound-design.md` §5.4）。adapter は 1 つ。
   * 作る条件: `subetha-exact` の route がある、または env（URL と token ファイル）があり過去の ledger がある（過去の注文の complete の報告のため）。
   * route も env も無ければ何も作らない（FR-1）。route が無く env だけあって ledger も無ければ作らない（固定文の note）。
   */
  const subethaExactRoutes = Object.values(config.router.routes).filter((route) => route.sourceRail === "subetha-exact");
  const subethaExactLedgerDir = path.join(path.dirname(path.resolve(config.journalPath)), "subetha-exact");
  let subethaExactAdapter: SubethaExactInbound | undefined;
  let exactPricing: ExactPricing | undefined;
  // この口（credential handover）に zUSDC のプロファイルがあるときも作る（静的 route がこの rail を使っていなくても。`docs/credential-handover-design.md` §5.2）。
  // 秘匿購入のプロファイルがこの rail で受けるときも作る（`docs/private-subetha-exact-design.md` §2。設定の検査が `private.profiles` に限っている）。
  const privateExactProfiles = Object.values(profiles).filter((profile) => profile.sourceRail === "subetha-exact");
  if (real.subethaExact !== undefined && (subethaExactRoutes.length > 0 || handoverZusdc !== undefined || privateExactProfiles.length > 0 || existsSync(path.join(subethaExactLedgerDir, "orders.ndjson")))) {
    const section = real.subethaExact;
    // adapter の資産は route のもの。route が無ければこの口の zUSDC のプロファイルのもの、それも無ければ秘匿購入のプロファイルのもの。
    const first: { readonly source: { readonly network: string; readonly asset: string } } | undefined = subethaExactRoutes[0] ?? handoverZusdc ?? privateExactProfiles[0];
    const assetRow = first === undefined ? undefined : knownAssetOf(knownNetworkOf(networks, first.source.network)!, first.source.asset);
    // route が無いとき（過去の注文の報告だけ）は表の `subetha-exact` を許す唯一の行を使う。
    const fallbackRow = ((): { network: string; asset: KnownAsset } | undefined => {
      for (const entry of networks) for (const asset of entry.assets) if (asset.rails?.inbound.includes("subetha-exact")) return { network: entry.network, asset };
      return undefined;
    })();
    const network = first?.source.network ?? fallbackRow?.network;
    const row = assetRow ?? fallbackRow?.asset;
    if (network === undefined || row === undefined || row.domain === undefined) {
      throw new ConfigError("subetha-exact: the table has no asset that allows this inbound rail");
    }
    // adapter は 1 つ・資産も 1 つ: この口の zUSDC のプロファイルは同じ network・資産であること。
    if (handoverZusdc !== undefined && (handoverZusdc.source.network !== network || handoverZusdc.source.asset.toLowerCase() !== row.id.toLowerCase())) {
      throw new ConfigError(`handover.profiles.${handoverZusdc.profileId}.source must be the network and asset of the subetha-exact inbound rail`);
    }
    for (const profile of privateExactProfiles) {
      if (profile.source.network !== network || profile.source.asset.toLowerCase() !== row.id.toLowerCase()) {
        throw new ConfigError(`dynamic.profiles.${profile.profileId}.source must be the network and asset of the subetha-exact inbound rail`);
      }
    }
    // loopback の facilitator は fixture の能力があるときだけ（設計 §5.2: 実能力の構成では起動を止める。transport も拒むが、quote の時ではなく起動時に）。
    if (section.facilitator.loopback && capabilities.fixtureFacilitators !== true) {
      throw new ConfigError(`${SUBETHA_EXACT_FACILITATOR_URL_ENV}: a loopback facilitator is only allowed with fixture capabilities`);
    }
    if (section.settleFacilitator.loopback && capabilities.fixtureFacilitators !== true) {
      throw new ConfigError(`${SUBETHA_EXACT_SETTLE_FACILITATOR_URL_ENV}: a loopback facilitator is only allowed with fixture capabilities`);
    }
    // fixture の SubEtha（loopback）と本物の外部の facilitator を混ぜない: 試験が設定を忘れて第三者のサービスへ送るのを起動時に止める。
    if (section.facilitator.loopback && !section.settleFacilitator.loopback) {
      throw new ConfigError(`${SUBETHA_EXACT_SETTLE_FACILITATOR_URL_ENV} must be a loopback URL when the SubEtha facilitator is a loopback fixture`);
    }
    // token は閉包の中だけ（読む値は adapter にしか渡さない。0600 の通常のファイル。§5.3）。
    const token = readSecretFile(section.tokenFile, SUBETHA_EXACT_TOKEN_FILE_ENV);
    // settle 先の token（あるときだけ）。Provider token の使い回しは止める（`docs/exact-settle-facilitator-design.md` §2.2）。
    let settleToken: string | undefined;
    if (section.settleTokenFile !== undefined) {
      settleToken = readSecretFile(section.settleTokenFile, SUBETHA_EXACT_SETTLE_TOKEN_FILE_ENV);
      if (!SUBETHA_EXACT_SETTLE_TOKEN_FORM.test(settleToken)) throw new ConfigError(`${SUBETHA_EXACT_SETTLE_TOKEN_FILE_ENV}: the token must be 64 lowercase hex characters`);
      if (settleToken === token) throw new ConfigError(`${SUBETHA_EXACT_SETTLE_TOKEN_FILE_ENV} must not be the same token as ${SUBETHA_EXACT_TOKEN_FILE_ENV}`);
    }
    const settleTokenValue = settleToken;
    // settle 先の `/costs`（`docs/exact-costs-reader-design.md`）: 式の route か `budgetGate` があるときだけ、同じ形の transport と settle 先の token で読む。読み取りは 1 つを共有する。
    const budgetGate = section.budgetGate === true;
    const settleCosts =
      settleTokenValue !== undefined && (budgetGate || subethaExactRoutes.some((route) => route.pricing !== undefined))
        ? createSettleCosts({
            baseUrl: section.settleFacilitator.url,
            token: () => settleTokenValue,
            transport: createGuardedTransport({ ...staticHooks, allowLoopback: inboundLoopback, report, dns: { timeoutMs: 3_000, maxInFlight: 16 } }),
            chainId: Number(network.slice("eip155:".length)),
            asset: row.id,
            tenant: section.facilitator.tenant.slice("/p/".length),
          })
        : undefined;
    subethaExactAdapter = createSubethaExactInbound({
      facilitatorUrl: section.facilitator.url,
      settleFacilitatorUrl: section.settleFacilitator.url,
      token: () => token,
      ...(settleTokenValue === undefined ? {} : { settleToken: () => settleTokenValue }),
      transport: createGuardedTransport({ ...staticHooks, allowLoopback: inboundLoopback, report, dns: { timeoutMs: 3_000, maxInFlight: 16 } }),
      asset: { network, id: row.id, decimals: row.decimals, domain: row.domain },
      ledgerDir: subethaExactLedgerDir,
      limits: section.limits,
      ...(section.unansweredVerifyIsUnknown === true ? { unansweredVerifyIsUnknown: true } : {}),
      ...(section.offerSeconds === undefined ? {} : { offerSeconds: section.offerSeconds }),
      // 秘匿購入のプロファイルの offer も固定の額の route と同じく受付を確かめる（`budgetGate` があるときだけ）。
      ...(budgetGate && settleCosts !== undefined ? { settleAccepting: settleAcceptingOf(settleCosts, [...subethaExactRoutes, ...privateExactProfiles.map((profile) => ({ routeId: profile.profileId }))]) } : {}),
      note,
      ...(capabilities.diagnostics === undefined ? {} : { diagnostics: capabilities.diagnostics }),
      ...(capabilities.subethaExactHooksForTest === undefined ? {} : { hooksForTest: capabilities.subethaExactHooksForTest }),
    });
    // 式の価格（`docs/exact-pricing-design.md`）: 式の route があるときだけ。
    if (settleCosts !== undefined && subethaExactRoutes.some((route) => route.pricing !== undefined)) {
      exactPricing = createExactPricing({ costs: settleCosts, ...(section.ethPrice === undefined ? {} : { ethPrice: section.ethPrice }) });
    }
    inboundRails["subetha-exact"] = subethaExactAdapter;
  } else if (real.subethaExact !== undefined) {
    note("subetha-exact: facilitator env is set but no route uses the rail and no ledger exists; the adapter is not created");
  } else if (existsSync(path.join(subethaExactLedgerDir, "orders.ndjson"))) {
    // 過去の注文の記録があるのに env が無い: 未報告の complete は送られない（運用者は `npm run subetha-exact:inspect -- --remote` で見る）。
    note("subetha-exact: a ledger exists but the facilitator env is not set; pending complete reports are not sent (inspect with the operator tool)");
  }
  /** 受信の network と asset を表で引く（x402 と MPP Solana の受信が共有）。 */
  const knownAssetFor = (network: string, asset: string, at: string) => {
    const entry = knownNetworkOf(networks, network);
    const known = entry === undefined ? undefined : knownAssetOf(entry, asset);
    if (entry === undefined || known === undefined) {
      throw new ConfigError(`${at}: the inbound network or asset is not in the table of known networks`);
    }
    return { entry, known };
  };
  /** 起動時の非同期の検査（SVM の `/supported`・ATA）。`startRouter` が core を作る前に待つ。 */
  const startupChecks: Array<() => Promise<void>> = [];
  /** journal の消費済み署名（`docs/mpp-solana-design.md` §2.3）。`startRouter` が store の load の後に bind する。bind の前の `settle` は throw（fail closed）。 */
  const consumedSignatures = new ConsumedSignaturesHolder();
  /** この口（credential handover）の USDC の受信 adapter の作り方（x402 の受信の配線の中で決める。無ければこの口の USDC は組めない）。 */
  let handoverUsdcInbound: ((profile: HandoverProfile, transport: GuardedTransport) => HandoverInbound) | undefined;
  if (usesX402Inbound) {
    /**
     * network ごとの facilitator（multirail 設計 §2）: `eip155:84532` は env、それ以外は設定ファイルの `x402.inboundFacilitators`。
     * kind は表（`x402Facilitator`）と設定で一致している（`loadRuntimeConfig` が照合する）。
     */
    const facilitatorFor = (network: string, at: string): { url: string; kind: X402FacilitatorKind } => {
      if (network === LEGACY_X402_INBOUND_NETWORK) {
        if (real.x402InboundFacilitatorUrl === undefined) {
          throw new ConfigError("ROUTER_X402_INBOUND_FACILITATOR_URL is required when a route uses sourceRail \"x402\"");
        }
        return { url: real.x402InboundFacilitatorUrl, kind: "x402" };
      }
      const configured = real.x402InboundFacilitators?.[network];
      if (configured === undefined) {
        throw new ConfigError(`${at}: x402.inboundFacilitators has no facilitator for the route's network`);
      }
      return configured;
    };
    /** 表の資産（domain・mint・桁・token program）。表に無い組は設定の照合で既に落ちている。 */
    /** kind `circle` の売り手証明の能力: network ごとに注入され、`payTo` と一致していること（設計 §3）。 */
    const sellerProofFor = (network: string, payTo: string, at: string): SellerProofCapability => {
      const capability = capabilities.sellerProofs?.[network];
      if (capability === undefined) {
        throw new ConfigError(`${at}: a seller proof capability is required for the Circle facilitator (RouterCapabilities.sellerProofs)`);
      }
      if (capability.network !== network || capability.address.toLowerCase() !== payTo.toLowerCase()) {
        throw new ConfigError(`${at}: the seller proof capability is bound to a different network or address than source.payTo`);
      }
      return capability;
    };
    /**
     * SVM 受信: adapter は policy の置き場を持ち、起動時の検査が埋める。同じ (network, payTo, mint, facilitator) を使う route と
     * プロファイルは置き場を共有する（`/supported` と RPC の読取は起動時に **1 回ずつ**。設計 §5.1）。
     */
    const svmHolders = new Map<string, { holder: SvmPolicyHolder; transport: GuardedTransport }>();
    const svmRail = (network: string, asset: string, payTo: string, at: string, transport: GuardedTransport, facilitatorUrl: string, offerSeconds: number | undefined): InboundRail => {
      const { known } = knownAssetFor(network, asset, at);
      if (known.tokenProgram === undefined) {
        throw new ConfigError(`${at}: the table has no token program for the inbound mint`);
      }
      const key = `${network}|${payTo}|${known.id}|${facilitatorUrl}`;
      let shared = svmHolders.get(key);
      if (shared === undefined) {
        const created = new SvmPolicyHolder();
        // 起動時の検査と settle の後の追跡（設計 §5.8）の transport: 同じ方針（fixture の差し替えの上に、loopback の方針と DNS の期限）。
        const rpcTransport = svmRpcTransportOf(staticHooks, inboundLoopback, report);
        shared = { holder: created, transport: rpcTransport };
        svmHolders.set(key, shared);
        startupChecks.push(async () => {
          created.set(await resolveSvmInboundPolicy({ network, facilitatorUrl, rpcUrl: solanaRpcUrl!, payTo, mint: known.id, decimals: known.decimals, tokenProgram: known.tokenProgram!, transport: rpcTransport, routeId: at }));
        });
      }
      const resolved = shared.holder;
      return createX402SvmInbound({
        facilitatorUrl,
        transport,
        policy: () => resolved.get(),
        // settle の応答の後の期限つきの追跡（設計 §5.8、D-9）: 設定の RPC と起動時の検査と同じ transport。
        rpc: { url: solanaRpcUrl!, transport: shared.transport },
        onDiagnostic: (code) => note(`router: facilitator diagnostic ${code} (${at})`),
        ...(offerSeconds === undefined ? {} : { offerSeconds }),
        // 運用者だけが読む診断の記録（設計 rejection-reasons §4.2、タスク R-3）。無ければ今までどおり。
        ...(capabilities.diagnostics === undefined ? {} : { diagnostics: capabilities.diagnostics }),
      });
    };
    const evmRail = (network: string, asset: string, payTo: string, at: string, transport: GuardedTransport, facilitator: { url: string; kind: X402FacilitatorKind }, offerSeconds: number | undefined, bindAuthorizationNonce: boolean, selfFacilitator: boolean, requireEntry?: "handover"): InboundRail => {
      const { known } = knownAssetFor(network, asset, at);
      if (facilitator.kind === "circle") {
        return createX402Inbound({
          kind: "circle",
          ...(requireEntry === undefined ? {} : { requireEntry }),
          sellerProof: sellerProofFor(network, payTo, at),
          facilitatorUrl: facilitator.url,
          payTo,
          transport,
          ...(known.domain === undefined ? {} : { assetDomain: known.domain }),
          ...(offerSeconds === undefined ? {} : { offerSeconds }),
          ...(bindAuthorizationNonce ? { bindAuthorizationNonce: true } : {}),
          onDiagnostic: (code) => note(`router: facilitator diagnostic ${code} (${at})`),
          ...(capabilities.diagnostics === undefined ? {} : { diagnostics: capabilities.diagnostics }),
        });
      }
      // kind `x402`（Base Sepolia、既存）: 今までどおり（`maxTimeoutSeconds` が有効期間を兼ねる）。
      // EVM testnet 4 つ（`docs/evm-testnets-x402-design.md` §3.2）だけ: 表の EIP-712 domain と、チェーン別の facilitator の期限（§3.6）。ほかの network は変えない。
      const testnet = evmTestnetDeadlinesOf(network);
      // Base Sepolia を自前の facilitator（allowlist の loopback）で受けるときだけ 20 秒（facilitator の締め切り 10 秒の外側。設計 base-sepolia §3）。domain は既定のまま表と同じ。
      const baseTimeout = selfFacilitator && network === LEGACY_X402_INBOUND_NETWORK ? { timeoutMs: BASE_SELF_FACILITATOR_TIMEOUT_MS } : {};
      return createX402Inbound({
        facilitatorUrl: facilitator.url,
        payTo,
        transport,
        ...(bindAuthorizationNonce ? { bindAuthorizationNonce: true } : {}),
        ...(requireEntry === undefined ? {} : { requireEntry }),
        ...(offerSeconds === undefined ? {} : { maxTimeoutSeconds: offerSeconds }),
        ...baseTimeout,
        ...(testnet === undefined ? {} : { timeoutMs: testnet.inboundFacilitatorMs, ...(known.domain === undefined ? {} : { assetDomain: known.domain }) }),
        ...(capabilities.diagnostics === undefined ? {} : { diagnostics: capabilities.diagnostics }),
      });
    };
    // 受取先は route ごとに違い得るので、route 単位で adapter を作る。
    for (const route of Object.values(config.router.routes)) {
      if (route.sourceRail !== "x402") continue;
      const at = `routes.${route.routeId}`;
      const payTo = route.source.payTo;
      if (payTo === undefined) {
        throw new ConfigError(`${at}.source.payTo is required for x402 inbound`);
      }
      const facilitator = facilitatorFor(route.source.network, at);
      const isLegacy = route.source.network === LEGACY_X402_INBOUND_NETWORK;
      // 既存の Base Sepolia は今までの transport。新しい静的 rail（Circle・SVM）は名前解決にも期限を置く（SR-2。止まった DNS が HTTP の期限を越えて待たない）。
      // EVM testnet の受信で facilitator が allowlist の loopback なら、loopback を許し要求ごとにその origin だけを通す transport（設計 §3.5）。
      const localOrigin = localPlan.inbound.get(route.routeId);
      const transport =
        localOrigin !== undefined
          ? originPinnedTransport(createGuardedTransport({ ...staticHooks, allowLoopback: true, report, dns: { timeoutMs: 3_000, maxInFlight: 16 } }), new Set([localOrigin]), report)
          : isLegacy
            ? transportFor(inboundLoopback, report, staticHooks)
            : createGuardedTransport({ ...staticHooks, allowLoopback: inboundLoopback, report, dns: { timeoutMs: 3_000, maxInFlight: 16 } });
      // 受信 offer の有効期間。承認期限は `min(approvalTtlMs, offerExpiry)` で切られるので
      // ここが短いと **approvalTtlMs を伸ばしても効かない**（人間が承認する運用だと詰まる）。
      inboundRails[`x402:${route.routeId}`] =
        networkFamilyOf(route.source.network) === "svm"
          ? svmRail(route.source.network, route.source.asset, payTo, at, transport, facilitator.url, real.x402InboundOfferSeconds)
          : evmRail(route.source.network, route.source.asset, payTo, at, transport, facilitator, real.x402InboundOfferSeconds, false, localOrigin !== undefined);
    }
    /** allowlist の loopback の facilitator にだけ届く transport（動的プロファイルと、この口 = credential handover の受信が同じ作りを使う）。 */
    const pinnedInboundTransportOf = (localOrigin: string): GuardedTransport =>
      originPinnedTransport(createGuardedTransport({ ...staticHooks, allowLoopback: true, report, dns: { timeoutMs: 3_000, maxInFlight: 16 } }), new Set([localOrigin]), report);
    // 動的プロファイルの受信（x402）: 署名を quote に束縛し、transport は動的用（loopback 不可）。
    // EVM testnet の受信で facilitator が allowlist の loopback なら、静的と同じく loopback を許しその origin だけを通す transport（hosted 設計 §3）。
    for (const profile of Object.values(profiles)) {
      if (profile.sourceRail !== "x402" || dynamicTransport === undefined) continue;
      const at = `dynamic.profiles.${profile.profileId}`;
      const facilitator = facilitatorFor(profile.source.network, at);
      const localOrigin = localPlan.inboundDynamic.get(profile.profileId);
      const transport = localOrigin === undefined ? dynamicTransport : pinnedInboundTransportOf(localOrigin);
      inboundRails[`x402:${profile.profileId}`] =
        networkFamilyOf(profile.source.network) === "svm"
          ? svmRail(profile.source.network, profile.source.asset, profile.source.payTo, at, transport, facilitator.url, real.x402InboundOfferSeconds)
          : evmRail(profile.source.network, profile.source.asset, profile.source.payTo, at, transport, facilitator, real.x402InboundOfferSeconds, true, localOrigin !== undefined);
    }
    /**
     * この口（credential handover）の USDC の受信（`docs/credential-handover-design.md` §5.2）: 専用の受取先の x402（EVM）の実体を別に 1 つ。
     * nonce の束縛なし・印 `handover` 必須。facilitator の解決と transport の選び方は動的の x402 受信と同じ（facilitator が allowlist の
     * loopback ならその origin だけを通す transport、それ以外はこの口の守られた transport）。
     */
    handoverUsdcInbound = (profile, handoverTransport) => {
      const at = `handover.profiles.${profile.profileId}`;
      const payTo = profile.source.payTo;
      if (payTo === undefined || networkFamilyOf(profile.source.network) !== "evm") {
        throw new ConfigError(`${at}: the x402 inbound of a handover profile needs an EVM network and a dedicated source.payTo`);
      }
      const facilitator = facilitatorFor(profile.source.network, at);
      const localOrigin = handoverLocalOrigins.get(profile.profileId);
      const transport = localOrigin === undefined ? handoverTransport : pinnedInboundTransportOf(localOrigin);
      /*
       * wire の `maxTimeoutSeconds`（core に同じ値を渡す。設計 §4.2）: kind `x402` はここで決めた値を adapter に明示して渡す（無指定のときの adapter の既定と同じ 120）。
       * kind `circle` は adapter の既定（`CIRCLE_DEFAULT_WIRE_TIMEOUT_SECONDS`。`evmRail` は wire の値を渡さない）。食い違えば core が注文を作らない。
       */
      const circle = facilitator.kind === "circle";
      const offerSeconds = circle ? real.x402InboundOfferSeconds : (real.x402InboundOfferSeconds ?? HANDOVER_X402_WIRE_TIMEOUT_SECONDS);
      const maxTimeoutSeconds = circle ? CIRCLE_DEFAULT_WIRE_TIMEOUT_SECONDS : (offerSeconds as number);
      return { rail: evmRail(profile.source.network, profile.source.asset, payTo, at, transport, facilitator, offerSeconds, false, localOrigin !== undefined, "handover"), maxTimeoutSeconds };
    };
  }

  const usesMppInbound =
    Object.values(config.router.routes).some((route) => route.sourceRail === "mpp") ||
    Object.values(profiles).some((profile) => profile.sourceRail === "mpp");
  if (usesMppInbound) {
    const secretKey = real.mppInboundSecret;
    if (secretKey === undefined) {
      throw new ConfigError(
        'ROUTER_MPP_INBOUND_SECRET is required when a route uses sourceRail "mpp"',
      );
    }
    /**
     * Solana の MPP 受信（`docs/mpp-solana-design.md` §3・§2.2）: 同じ (network, payTo, mint) は 1 つの adapter を共有する（起動時の ATA の検査も 1 回）。
     * 消費済み署名の holder は `startRouter` が store の load の後に bind する（§2.3）。RPC は x402 の Solana 受信・送信と同じ `solanaRpcUrl`。
     */
    const solanaMppRails = new Map<string, MppSolanaInbound>();
    const solanaMppRail = (network: string, asset: string, payTo: string, at: string): InboundRail => {
      const { known } = knownAssetFor(network, asset, at);
      if (known.tokenProgram === undefined) {
        throw new ConfigError(`${at}: the table has no token program for the inbound mint`);
      }
      const key = `${network}|${payTo}|${known.id}`;
      let rail = solanaMppRails.get(key);
      if (rail === undefined) {
        const created = createMppSolanaInbound({
          secretKey,
          recipient: payTo,
          mint: known.id,
          decimals: known.decimals,
          tokenProgram: known.tokenProgram,
          network,
          maxTimeoutSeconds: real.mppInboundOfferSeconds ?? 600,
          // 起動時の検査・`signature` 型の読み取り・送出と追跡の transport: x402 の Solana 受信と同じ方針（fixture の差し替えの上に、loopback の方針と DNS の期限）。
          rpc: { url: solanaRpcUrl!, transport: svmRpcTransportOf(staticHooks, inboundLoopback, report) },
          consumed: consumedSignatures,
          onDiagnostic: (code) => note(`router: solana mpp diagnostic ${code} (${at})`),
          ...(capabilities.mppSolanaInboundHooksForTest === undefined ? {} : { hooksForTest: capabilities.mppSolanaInboundHooksForTest }),
        });
        solanaMppRails.set(key, created);
        startupChecks.push(() => created.startup());
        rail = created;
      }
      return rail;
    };
    for (const route of Object.values(config.router.routes)) {
      if (route.sourceRail !== "mpp") continue;
      const payTo = route.source.payTo;
      if (payTo === undefined) {
        throw new ConfigError(`routes.${route.routeId}.source.payTo is required for mpp inbound`);
      }
      if (networkFamilyOf(route.source.network) === "svm") {
        inboundRails[`mpp:${route.routeId}`] = solanaMppRail(route.source.network, route.source.asset, payTo, `routes.${route.routeId}`);
        continue;
      }
      // CAIP-2 の `eip155:<id>` から数値 chainId を取り出す（adapter は数値で受ける）。
      const chainId = Number(route.source.network.replace(/^eip155:/, ""));
      if (!Number.isInteger(chainId) || chainId <= 0) {
        throw new ConfigError(
          `routes.${route.routeId}.source.network must be eip155:<chainId> for mpp inbound`,
        );
      }
      inboundRails[`mpp:${route.routeId}`] = createMppInbound({
        secretKey,
        recipient: payTo,
        currency: route.source.asset,
        chainId,
        ...(real.mppInboundRpcUrl === undefined ? {} : { rpcUrl: real.mppInboundRpcUrl }),
        // SDK の JSON-RPC も guarded transport を通る（設計 A §3.5 経路 11）。fixture 例外は他の受信と同じ能力で決まる。
        transport: transportFor(inboundLoopback, report, staticHooks),
        // 承認期限は `min(approvalTtlMs, offerExpiry)` で切られる。既定は x402 受信と揃える。
        maxTimeoutSeconds: real.mppInboundOfferSeconds ?? 600,
      });
    }
    // 動的プロファイルの受信（MPP）: transport は動的用（loopback 不可）。
    for (const profile of Object.values(profiles)) {
      if (profile.sourceRail !== "mpp" || dynamicTransport === undefined) continue;
      if (networkFamilyOf(profile.source.network) === "svm") {
        inboundRails[`mpp:${profile.profileId}`] = solanaMppRail(profile.source.network, profile.source.asset, profile.source.payTo, `dynamic.profiles.${profile.profileId}`);
        continue;
      }
      const chainId = Number(profile.source.network.replace(/^eip155:/, ""));
      if (!Number.isInteger(chainId) || chainId <= 0) {
        throw new ConfigError(`dynamic.profiles.${profile.profileId}.source.network must be eip155:<chainId> for mpp inbound`);
      }
      inboundRails[`mpp:${profile.profileId}`] = createMppInbound({
        secretKey,
        recipient: profile.source.payTo,
        currency: profile.source.asset,
        chainId,
        ...(real.mppInboundRpcUrl === undefined ? {} : { rpcUrl: real.mppInboundRpcUrl }),
        transport: dynamicTransport,
        maxTimeoutSeconds: real.mppInboundOfferSeconds ?? 600,
      });
    }
  }

  /**
   * 残高の配線（送信の設計 §2.6、D-15）: その経路（routeId／profileId）の rail が `balanceOf` を持てばそれ、無ければ能力の任意の `balanceOf`
   * （既存の互換）、どちらも無ければ `undefined`（core は検査しない）。組ごとの rail の選択は U4 で `railByRoute` に揃える。
   */
  const balanceOfFor = async (id: string, asset: string): Promise<bigint | undefined> => {
    const route = config.router.routes[id];
    const profile = profiles[id];
    const pair = route !== undefined ? { rail: route.rail ?? "x402", network: route.destination.network } : profile !== undefined ? { rail: profile.rail, network: profile.destination.network } : undefined;
    if (pair === undefined) return undefined;
    const rail = rails[outboundPairKeyOf(pair.rail, pair.network)];
    if (rail?.balanceOf !== undefined) return rail.balanceOf(id, asset);
    const capability = pair.rail === "x402" ? evmByNetwork.get(pair.network) : pair.rail === "mpp" ? capabilities.mppTempo : undefined;
    if (capability?.balanceOf !== undefined) return capability.balanceOf(asset);
    return undefined;
  };

  const dynamic: DynamicWiring | undefined =
    gate === undefined
      ? undefined
      : {
          gate,
          balanceOf: async (id, asset) => balanceOfFor(id, asset),
          verify: async () => {
            // Tempo 宛の MPP だけ（Solana 宛の MPP は gas-indexed の cap を持たず、`assertDynamicMppCapability` の chainId の読み方にも合わない。`docs/mpp-solana-design.md` §1.4）。
            const gasIndexed = gasIndexedMppProfilesOf(profiles);
            const mppProfiles = Object.values(gasIndexed);
            if (mppProfiles.length > 0 && capabilities.mppTempo !== undefined) {
              await assertDynamicMppCapability(capabilities.mppTempo, gasIndexed);
              // 能力の RPC ホストは拒否ホストに入っていること（`dependencyUrls` で申告する）。
              for (const profile of mppProfiles) {
                const client = await capabilities.mppTempo.getClient({ chainId: Number(profile.destination.network.replace(/^eip155:/, "")) });
                const url = (client.transport as { url?: unknown }).url;
                const host = typeof url === "string" ? new URL(url).hostname.toLowerCase().replace(/\.$/, "") : undefined;
                if (host === undefined || !denyHosts.includes(host)) {
                  throw new ConfigError("the MPP capability's RPC host must be declared in RouterCapabilities.dependencyUrls (dynamic deny hosts)");
                }
              }
              // RPC ノードは `eth_fillTransaction` に対応していること（見積りが 1 回の RPC で済む。非対応ノードは quote・purchase の RPC が
              // 宛先アドレスの枠に収まらない。`docs/dynamic-gas-fee-design.md` §4）。読取だけ（署名も送金もしない。自分宛て 1 base unit の見積り）。
              for (const profile of mppProfiles) {
                const probe = { scheme: profile.destination.scheme, network: profile.destination.network, asset: profile.destination.asset, amount: "1", payTo: capabilities.mppTempo.account.address };
                let estimate;
                try {
                  estimate = await rails[outboundPairKeyOf("mpp", profile.destination.network)]!.estimateFee!(profile.profileId, probe, { url: "https://startup.invalid/", method: "GET" });
                } catch {
                  throw new ConfigError(`dynamic profile ${profile.profileId}: the Tempo RPC did not answer a read-only fee estimate at startup`);
                }
                if (estimate.viaFillTransaction !== true) {
                  throw new ConfigError(`dynamic profile ${profile.profileId}: the Tempo RPC must support eth_fillTransaction (dynamic-gas-fee-design §4)`);
                }
              }
            }
          },
        };

  /**
   * 秘匿購入（`docs/zktls-router-design.md` §9）: allowlist のプロファイルごとに私的 rail（x402 は EVM 署名能力 + 動的 transport、mpp は Tempo 能力 + 動的 transport。
   * どちらも loopback 不可・DNS 期限つき）。Verifier ランナーはバイナリと SRS の sha256 を起動時に照合する（不一致なら起動しない）。trust は `mozilla` 固定で、
   * `privateTrustForTest` を渡した起動だけ fixture CA（証跡は synthetic）。
   */
  const privateConfig = config.router.private;
  let privateWiring: PrivateWiring | undefined;
  if (privateConfig !== undefined) {
    if (dynamicTransport === undefined) {
      throw new ConfigError("private purchases require router.dynamic (the private rails use the dynamic transport)");
    }
    let actualBin: string;
    let actualSrs: string;
    try {
      actualBin = sha256File(privateConfig.deliveryBin);
      actualSrs = sha256File(privateConfig.srsPath);
    } catch {
      throw new ConfigError("private.deliveryBin or private.srsPath could not be read");
    }
    if (actualBin !== privateConfig.deliveryBinSha256) {
      throw new ConfigError("private.deliveryBin does not match private.deliveryBinSha256");
    }
    if (actualSrs !== privateConfig.srsSha256) {
      throw new ConfigError("private.srsPath does not match private.srsSha256");
    }
    // 能力の門（要件 FR-X14、設計 §3）: proxy 型のプロファイルが 1 つでもあるときだけ、起動の検査で `delivery capabilities` を読む。
    // 合成は同期のまま（既存の起動の検査の列に足す）。全プロファイルが MPC 型なら読まない（今と同じ起動）。
    if (privateConfig.profiles.some((profileId) => tlsModeOf(privateConfig, profileId) === "proxy")) {
      const read = capabilities.readCapabilitiesForTest ?? readCapabilities;
      const deliveryBin = privateConfig.deliveryBin;
      startupChecks.push(async () => {
        const declared = await read(deliveryBin);
        if (declared === undefined || !declared.tlsModes.includes("proxy")) {
          throw new ConfigError("private.deliveryBin does not support proxy mode; list every private profile in private.mpcProfiles to run MPC only");
        }
      });
    }
    const trust = capabilities.privateTrustForTest ?? "mozilla";
    const privateRails: Record<string, PrivateOutboundRail> = {};
    for (const profileId of privateConfig.profiles) {
      const profile = profiles[profileId];
      if (profile === undefined) {
        throw new ConfigError(`private.profiles: ${profileId} is not a dynamic profile`);
      }
      const own = { [profileId]: profile };
      if (profile.rail === "x402") {
        const capability = evmByNetwork.get(profile.destination.network);
        if (capability === undefined) {
          throw new SignerNotAuthorizedError();
        }
        privateRails[profileId] = createPrivateX402Rail(capability, { profiles: own, transport: dynamicTransport, denyHosts, operatorAddresses });
      } else {
        const capability = capabilities.mppTempo;
        if (capability === undefined) {
          throw new SignerNotAuthorizedError();
        }
        privateRails[profileId] = createPrivateMppRail(capability, { profiles: own, transport: dynamicTransport, denyHosts, operatorAddresses });
      }
    }
    const runner = createVerifierRunner({
      deliveryBin: privateConfig.deliveryBin,
      srsPath: privateConfig.srsPath,
      trust,
      maxChildOutputBytes: privateConfig.maxChildOutputBytes,
      note,
      ...(capabilities.launchHooksForTest === undefined ? {} : { launchHooksForTest: capabilities.launchHooksForTest }),
    });
    // proxy 型の宛先の固定（設計 §4.1）: 動的 transport と同じ試験の hooks（展開して渡す）・同じ報告・同じ応答ヘッダの上限・同じ門（宛先アドレスの枠）。
    // loopback は許さない（pinner は常に `allowLoopback: false`）。
    const pinner = createDestinationPinner({
      ...(capabilities.dynamicTransportHooksForTest ?? {}),
      report,
      maxHeaderSize: DYNAMIC_RESPONSE_LIMITS.maxHeaderBytes,
      dns: { timeoutMs: 3_000, maxInFlight: 16 },
      ...(gate === undefined
        ? {}
        : {
            admit: (addresses: readonly string[]) => {
              const admitted = gate.admitAddresses(addresses);
              return admitted.ok ? admitted.lease : undefined;
            },
          }),
    });
    privateWiring = {
      rails: privateRails,
      runner,
      trust,
      pinDestination: (host, context) => pinner.pinDestination(host, context),
      ...(capabilities.privateHooksForTest === undefined ? {} : { hooksForTest: capabilities.privateHooksForTest }),
    };
  }

  /**
   * credential handover（`docs/credential-handover-design.md` §9）: 設定があるときだけ。`router.dynamic`・`router.private` に依らない
   * （門・守られた transport・拒否ホストはこの口のもの）。受信 adapter は `handover:<profileId>` で `inboundByRoute` に登録する。
   */
  const usdcInbound = handoverUsdcInbound;
  const exactAdapter = subethaExactAdapter;
  const handoverWiring = composeHandover(config, {
    evmByNetwork,
    ...(capabilities.mppTempo === undefined ? {} : { mppTempo: capabilities.mppTempo }),
    operatorAddresses,
    denyHosts: handoverConfig === undefined ? [] : denyHostsOf([], dependencyUrls()),
    guardedTransport: gatedTransportOf,
    usdcInbound: (profile, transport) => {
      if (usdcInbound === undefined) throw new ConfigError(`handover.profiles.${profile.profileId}: no x402 inbound is configured`);
      return usdcInbound(profile, transport);
    },
    zusdcInbound: () => exactAdapter,
  });
  for (const [profileId, rail] of Object.entries(handoverWiring?.inbound ?? {})) inboundRails[handoverInboundKeyOf(profileId)] = rail;

  // 送信（SVM）の startup は受信の検査の後（送信の設計 §2.2・§4.4）。`subetha-exact` の ledger の open と照会の 1 巡はその前。
  if (subethaExactAdapter !== undefined) {
    const adapter = subethaExactAdapter;
    startupChecks.unshift(() => adapter.startup());
  }
  startupChecks.push(...svmStartups);
  return {
    ...(privateWiring === undefined ? {} : { private: privateWiring }),
    ...(startupChecks.length === 0 ? {} : { startup: async () => { for (const check of startupChecks) await check(); } }),
    ...(subethaExactAdapter === undefined ? {} : { shutdown: () => subethaExactAdapter!.close() }),
    ...(exactPricing === undefined ? {} : { exactPricing }),
    ...(handoverWiring === undefined ? {} : { handover: handoverWiring }),
    inbound: inboundByRoute(config.router.routes, inboundRails, profiles, handoverProfiles),
    outbound: railByRoute(config.router.routes, rails, profiles),
    // 残高の hook は動的の設定の有無と独立に渡す（静的だけの構成でも静的 route の残高を見る。送信の設計 §2.6）。
    balanceOf: balanceOfFor,
    ...(dynamic === undefined ? {} : { dynamic }),
    bindConsumed: (view) => consumedSignatures.bind(view.settledSourceTxRefs),
  };
}

/**
 * 起動ログの証拠ラベル。**署名しない fixture 能力で走っているレールを隠さない**
 * （B だけを fixture 能力で動かしている構成を `real` と表示しない）。
 */
function evidenceLabelOf(config: RuntimeConfig, capabilities: RouterCapabilities): string {
  if (config.adapterMode === "synthetic") {
    return "T1-synthetic-nopay";
  }
  const labels: string[] = [];
  if (capabilities.evmSigning?.kind === "non-signing-fixture") {
    labels.push("T2-fixture-nopay");
  }
  if (capabilities.mppTempo?.kind === "non-signing-fixture") {
    labels.push("T3-fixture-nopay");
  }
  return labels.length === 0 ? "real" : labels.join("+");
}

/**
 * 内部アドレスを指す上流を**警告する**（起動は止めない。設計 §3.2）。
 *
 * **止めない理由**: 合成 fixture は loopback を要するし、
 * ローカルで実 facilitator を立てる構成も正当。ここで塞ぐと試験と実験が動かない。
 *
 * **これは SSRF 対策ではない**: 上流 URL は設定値で、攻撃者が注入する経路は無い。
 * 守っているのは**運用者の設定ミス**であり、検出と可視化で足りる。
 * 攻撃者が URL を選べる構成に進むときは、DNS 解決後・接続時の強制を別途設計する。
 *
 * **アドレスの prefix 判定は IP リテラルにだけ当てる。** ホスト名に当てると
 * `10.example.com` や `fcm.googleapis.com` のような**正当な公開ホストを誤検知**する
 * （レビューと自己検証の両方で発見）。DNS 名は suffix 規則で別に見る。
 *
 * 判定はホスト名の文字列のみ。**DNS は引かない**ので、
 * 公開名が内部アドレスに解決する場合は検出できない（既知の限界）。
 */
/**
 * 起動時の**文字列**検査（警告のみ）。強制は SSRF 防御 A の transport（`src/net/guarded-fetch.ts`）が
 * 接続前に行う。ここは運用者が設定ミスに早く気付くための補助で、無くても守りは変わらない。
 */
export function warnIfInternalUpstream(
  upstreams: Readonly<Record<string, string>>,
  write: (message: string) => void,
): void {
  for (const [routeId, raw] of Object.entries(upstreams)) {
    let host: string;
    try {
      host = new URL(raw).hostname.toLowerCase();
    } catch {
      continue; // 形が壊れた URL は設定検証が別途弾く。
    }
    // `new URL()` は IPv6 を角括弧付きで返す。中身だけを見る。
    const bracketed = host.startsWith("[") && host.endsWith("]");
    const bare = bracketed ? host.slice(1, -1) : host;

    // IPv4 リテラル（4 オクテット）だけを prefix 判定の対象にする。
    const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(bare);
    const privateV4 =
      v4 !== null &&
      ((): boolean => {
        const [a, b] = [Number(v4[1]), Number(v4[2])];
        return (
          a === 127 || a === 10 || (a === 192 && b === 168) || (a === 169 && b === 254) ||
          (a === 172 && b >= 16 && b <= 31)
        );
      })();

    // IPv6 リテラルは**コロンを含む形**だけで判定する。
    const privateV6 =
      bare.includes(":") &&
      (bare === "::1" ||
        bare.startsWith("fe80:") ||
        // ULA は fc00::/7。**ヘクステットは 4 桁**なので、先頭 2 桁が `fc`/`fd` でも
        // `fc::1`（= 00fc:…）や `fc0::1` は範囲外。桁数を 2 に固定して誤検知を避ける。
        /^f[cd][0-9a-f]{2}:/.test(bare));

    // DNS 名は suffix 規則で別に見る（prefix は使わない）。
    const internalName =
      bare === "localhost" || bare.endsWith(".localhost") || bare.endsWith(".internal");

    if (privateV4 || privateV6 || internalName) {
      // **URL もホスト名も出さない**（`docs/DEPLOY.md` の方針）。route だけ示す。
      write(`warning: upstream for route ${routeId} points at an internal address\n`);
    }
  }
}

/* ──────────────────────────────────────────────────────────────────────────────
 * mainnet の形の合成と入口（`docs/mainnet-public-i1-design.md` §1.1・§1.4・§1.5、タスク P-T2b）。
 * 作るのは、この形が使うものだけ: この口（署名を返す形）の x402 受信 1 つ（束の loopback の facilitator の origin にだけ届く）、
 * 送信の署名の rail 1 つ（承認した network）、この口の門・守られた transport・予算・控え・保管、core、返金の運用者の口、HTTP の口（入口・一覧・死活確認）。
 * SubEtha・`subetha-exact`・MPP・Solana・動的・秘匿・式の価格・静的の予算と実行の道は作らない（依存先の一覧にも入れない）。
 * ────────────────────────────────────────────────────────────────────────────── */

/** mainnet の形の合成が受け付けない能力（この形に無いレールのもの）。渡されたら起動しない（使わずに黙って捨てない）。 */
export const MAINNET_FORBIDDEN_CAPABILITIES = Object.freeze(["mppTempo", "svmSigning", "sellerProofs", "localCounterparties", "fixtureFacilitators"] as const);

/** mainnet の形の合成の結果（`openMainnetRouter` が core と HTTP の口を作る）。 */
export interface MainnetComposed {
  /** core に渡す静的な設定（静的 route・動的・秘匿は無い。予算の欄は `staticPath: "absent"` の core が読まない）。 */
  readonly coreConfig: RouterConfig;
  readonly inbound: InboundRail;
  readonly outbound: OutboundRail;
  readonly handover: HandoverWiring;
  /** 上流の `payTo` として受けないアドレス（小文字。設計 §1.4。送信の rail に渡したもの）。 */
  readonly unacceptedPayTo: readonly string[];
  /** 上流の宛先にできない host（受信の facilitator・公開の入口・証拠の RPC・能力の依存先）。 */
  readonly denyHosts: readonly string[];
  /**
   * 合成が検査して使った構成の写し（`checkedMainnetCompositionOf`。principal の表の Map を除いて深く凍っている）。合成の後の起動と、動いている間は、呼ぶ側の構成ではなくこれだけを読む
   * （呼ぶ側が後から構成を書き換えても、上限・手数料・条件は変わらない。レビュー R-f8 の 2 回目）。
   */
  readonly config: MainnetRuntimeConfig;
  /**
   * 承認の上限（束の承認の値から承認の式で 1 度だけ計算した、深く凍った値。タスク P-T8）。検査つきの journal の開き方・store に置く上限・この口の予算は、
   * どれもこの同じ 1 つの値を使う（構成から計算し直さない）。
   */
  readonly approvedLimits: ApprovedHandoverLimits;
}

/**
 * mainnet の形の合成（純粋ではないが I/O はしない: adapter と rail を作るだけで、通信も journal も開かない）。
 * 受取先の除外（設計 §1.4）: この口の受取先は Router が持つ**全ての** EVM の署名者と違うこと。上流の `payTo` として受けない集合に、この口の全ての受取先を入れる。
 * 合成は、呼ぶ側の構成を最初に深く凍らせて写し、検査も組み立ても写しだけで行う（結果の `config`）。承認の上限は 1 度だけ計算する（結果の `approvedLimits`）。
 */
export function composeMainnet(
  liveConfig: MainnetRuntimeConfig,
  constants: DeploymentConstants,
  capabilities: RouterCapabilities,
  env: Readonly<Record<string, string | undefined>>,
  reportToOperator: (event: TransportEvent) => void = reportTransportToStderr((m) => process.stderr.write(m)),
): MainnetComposed {
  // 呼ぶ側の構成は、検査の前に深く凍らせて写す。以後は写しだけを読む（検査した値と使う値を 1 つにする）。構成は束で検査したものだけが来る前提だが、
  // 合成は export されているので、呼ぶ側が作った構成をそのまま信じない。設定の解析と同じ検査を、何かを作る前に写しに通す（実際に組み立てに使う
  // プロファイル・domain・env の名前まで）。承認の上限は、ここで 1 度だけ計算した深く凍った値（`checkedMainnetCompositionOf`）。
  const { config, approvedLimits } = checkedMainnetCompositionOf(liveConfig, constants, capabilities.knownNetworksForTest ?? KNOWN_NETWORKS);
  for (const name of MAINNET_FORBIDDEN_CAPABILITIES) {
    if (capabilities[name] !== undefined) throw new ConfigError(`mainnet shape: the Router capability ${name} is not part of the mainnet shape`);
  }
  // 時間の関係（設計 §3 の G0〜G3 と facilitator の期限）。設定の解析と同じ関数。
  assertMainnetTiming(config);
  // 受信の facilitator の token（束の env の名前。値は設定に写さない）。無い・短い時は起動しない（設定の解析と同じ下限）。
  const facilitatorToken = env[config.inboundFacilitator.tokenEnv] ?? "";
  if (Buffer.byteLength(facilitatorToken, "utf8") < REFUND_OPERATOR_TOKEN_MIN_BYTES) {
    throw new ConfigError(`mainnet shape requires ${config.inboundFacilitator.tokenEnv} (at least ${String(REFUND_OPERATOR_TOKEN_MIN_BYTES)} bytes)`);
  }
  const report = diagnosticReportOf(reportToOperator, capabilities.diagnostics);
  // 組み立てに使うのは、検査した唯一のプロファイル（`handover.profiles[0]`。`router.profile` は同じ object）。
  const profile = config.router.handover.profiles[0]!;
  const payTo = profile.source.payTo;
  if (payTo === undefined) throw new ConfigError("mainnet shape: the handover profile needs a dedicated source.payTo");
  // 送信の署名の能力: 承認した network（プロファイルの送信の network）のものだけ。ほかの network の能力があれば起動しない。
  const { evmByNetwork } = outboundCapabilitiesOf(capabilities);
  for (const network of evmByNetwork.keys()) {
    if (network !== profile.destination.network) throw new ConfigError("mainnet shape: an EVM signing capability for a network other than the approved one was injected");
  }
  if (!evmByNetwork.has(profile.destination.network)) throw new SignerNotAuthorizedError();
  // 受取先の除外（設計 §1.4）。testnet の検査（同じ network の署名者だけ）より広い。
  const signerAddresses = [...evmByNetwork.values()].map((capability) => capability.signer.address);
  const verdict = checkMainnetHandoverRecipients(config.router.handover.profiles.flatMap((own) => (own.source.payTo === undefined ? [] : [own.source.payTo])), signerAddresses);
  if (!verdict.ok) throw new ConfigError("mainnet shape: the handover recipient must not be any EVM signer address of the Router (on any network)");
  const unacceptedPayTo = mainnetUnacceptedPayToOf(config.router.handover.profiles, signerAddresses);

  // 静的・動的・秘匿は無い。core の静的の予算は作らない（`staticPath: "absent"`）。`budget` と `approvalTtlMs` の欄は型のための値で、読まれない。
  const coreConfig: RouterConfig = {
    routes: {},
    budget: { maxPurchases: 0, buckets: [] },
    approvalTtlMs: 0,
    handover: config.router.handover,
    refunds: config.router.refunds,
  };
  // 拒否ホスト（設計 §7.4 と同じ考え）: 受信の facilitator・自分の公開の入口・証拠の RPC・能力の依存先。上流の宛先にできない。
  // （mainnet の形は内部の canonical URL を持たない。listen は loopback で、loopback は上流の transport が別に拒む。）
  const denyHosts = denyHostsOf([], [config.inboundFacilitator.url, config.http.x402EntryBaseUrl, env[config.inboundEvidence.rpcUrlEnv], ...(capabilities.dependencyUrls ?? [])]);
  const gatedTransportOf = (admitGate: DynamicGate): GuardedTransport =>
    createGuardedTransport({
      ...(capabilities.dynamicTransportHooksForTest ?? {}),
      allowLoopback: false,
      report,
      maxHeaderSize: DYNAMIC_RESPONSE_LIMITS.maxHeaderBytes,
      dns: { timeoutMs: 3_000, maxInFlight: 16 },
      admit: (addresses) => {
        const admitted = admitGate.admitAddresses(addresses);
        return admitted.ok ? admitted.lease : undefined;
      },
    });
  // 受信の facilitator は束の loopback の origin（設定の検査済み）。loopback の通信はこの origin にだけ許す（要求ごとに origin を確かめる）。
  const facilitatorTransport = mainnetFacilitatorTransportOf(new URL(config.inboundFacilitator.url).origin, capabilities.transportHooksForTest ?? {}, report);
  const handover = composeHandover({ router: coreConfig }, {
    evmByNetwork,
    operatorAddresses: unacceptedPayTo,
    denyHosts,
    guardedTransport: gatedTransportOf,
    // 注文の控えのディレクトリの中の symlink から、journal・控えのファイルへ追記させない。
    ledgerRefusesSymlinkFiles: true,
    usdcInbound: (own) => {
      if (own !== profile || own.source.payTo === undefined) throw new ConfigError("mainnet shape: unexpected handover profile");
      return {
        rail: createX402Inbound({
          facilitatorUrl: config.inboundFacilitator.url,
          payTo: own.source.payTo,
          transport: facilitatorTransport,
          requireEntry: "handover",
          maxTimeoutSeconds: HANDOVER_X402_WIRE_TIMEOUT_SECONDS,
          // EIP-3009 の domain は表の値（設計 §1.3。設定の検査が束と表の一致を確かめた）。
          assetDomain: { name: config.router.inboundDomain.name, version: config.router.inboundDomain.version },
          ...(capabilities.diagnostics === undefined ? {} : { diagnostics: capabilities.diagnostics }),
          // 応答の決まり（版 1。設計 §5.4）と token（束が示す 1 つの origin の verify と settle にだけ付く）。期限は段の時間（設計 §3）。
          profile: {
            bearerToken: facilitatorToken,
            verifyTimeoutMs: MAINNET_STAGE_TIMING.verifyMs,
            settleTimeoutMs: MAINNET_STAGE_TIMING.facilitatorDeadlineMs + MAINNET_STAGE_TIMING.transportMarginMs,
          },
        }),
        maxTimeoutSeconds: HANDOVER_X402_WIRE_TIMEOUT_SECONDS,
      };
    },
    // `subetha-exact` の受信は作らない（プロファイルは x402 の 1 つだけ）。
    zusdcInbound: () => undefined,
  });
  if (handover === undefined) throw new ConfigError("mainnet shape requires router.handover");
  const inboundRails: Record<string, InboundRail> = {};
  for (const [profileId, rail] of Object.entries(handover.inbound)) inboundRails[handoverInboundKeyOf(profileId)] = rail;
  return {
    coreConfig,
    inbound: inboundByRoute({}, inboundRails, {}, config.router.handover.profiles),
    // 静的 route・動的プロファイルの送信は無い（この口の送信は `handover.rails` が core の handover に直接渡る）。
    outbound: railByRoute({}, {}, {}),
    handover,
    unacceptedPayTo,
    denyHosts,
    config,
    approvedLimits,
  };
}

/** `openMainnetRouter` が返すもの（試験は core と口を直接見る。`startRouter` は signal と終わり方を足す）。 */
export interface MainnetRouter {
  readonly core: RouterCore;
  readonly handoverCore: HandoverCore;
  readonly server: Awaited<ReturnType<typeof startHttpServer>>;
  readonly refundServer: RefundOperatorServer;
  readonly drain: ReturnType<typeof createDrainGate>;
  /** 合成が検査して使った構成の写し（`MainnetComposed.config`）。起動の後に構成の値を読む側は、呼ぶ側の構成ではなくこれを読む。 */
  readonly config: MainnetRuntimeConfig;
  /** listener を閉じ、core（と journal）を閉じる。 */
  close(): Promise<void>;
}

/**
 * mainnet の形の Router を開く（設計 §1.1 の表の 8 行目: 返金の運用者の口を先に立て、成功してから買い手の入口を開ける）。
 * 返金の運用者の token は env から直接読む（設定に写さない。testnet と同じ）。
 */
export async function openMainnetRouter(
  liveConfig: MainnetRuntimeConfig,
  constants: DeploymentConstants,
  capabilities: RouterCapabilities,
  env: Readonly<Record<string, string | undefined>>,
  note: (message: string) => void = (m) => process.stderr.write(`${m}\n`),
): Promise<MainnetRouter> {
  // 本番の束そのものなら、試験のための差し込みを受けない（鍵・env を読む前。P-T13b の 7）。
  assertNoTestOverridesOnProductionMainnet(constants, capabilities);
  const composed = composeMainnet(liveConfig, constants, capabilities, env);
  // 以後は、合成が検査した深く凍った写しだけを読む（呼ぶ側の構成は読まない。起動の途中に書き換えられても、検査した値と使う値は同じ）。
  const config = composed.config;
  const approvedLimits = composed.approvedLimits;
  // journal は作らない（ディレクトリも作らない）: 印のある journal と控えは初期化の道具（`tools/journal-init.ts`）だけが作る。
  // 開くのは `openCheckedMainnetJournal` だけ（見出しの検査・再生・行の中身の検査・控えの照合。設計 §2.4）。値は検査済みの構成から写す。
  const journalPath = config.journalPath;
  const checkpointPath = config.checkpointPath;
  const journalIdentity = mainnetJournalIdentityOf(config);
  // 注文の控えの親は、解決した journal の親（symlink の後の `..` を字面で読まない）。管理されるディレクトリの一覧は、この値で 1 度だけ作る。
  const { resolvedJournalPath, managedStorage } = await resolvedMainnetManagedStorageOf(config);
  // 管理されるディレクトリどうしが重なれば、どの部品も作る・消す前に起動しない（実際のディレクトリの同一性で）。
  const collision = await managedStorageCollisionOf(managedStorage);
  if (collision !== undefined) throw new ConfigError(`mainnet shape: ${collision}`);
  // この配備の送信の署名者（承認した network の能力。合成が、あることを確かめた）。注文の `created` に書く値で、store に 1 度だけ置く。
  const profile = config.router.handover.profiles[0]!;
  const signing = outboundCapabilitiesOf(capabilities).evmByNetwork.get(profile.destination.network);
  if (signing === undefined) throw new SignerNotAuthorizedError();
  // 受信の証拠の読み手（注入されたときだけ。実際の RPC への transport は、P-T13 の承認まで、どの入口も作らない）: この口の network と資産の読み手で
  // あることと、起動時の検査（chain id・実装・domain・履歴の contract・頭の新しさ）を、journal を開く前に確かめる。通らなければ起動しない。
  const injected = capabilities.mainnetEvidence;
  let evidence: HandoverEvidenceDeps | undefined;
  if (injected !== undefined) {
    const identity = injected.reader.identity;
    if (identity.network !== profile.source.network || identity.asset !== profile.source.asset.toLowerCase()) {
      throw new ConfigError("mainnet shape: the evidence reader does not read the handover profile's inbound network and asset");
    }
    // 読み手が照らす実装は、検査済みの設定の承認した実装と同じであること（停止の行・解除の行に書く値と、読み手が確かめる値を 1 つにする）。
    if (identity.expectedImplementation !== config.inboundEvidence.expectedImplementation.toLowerCase()) {
      throw new ConfigError("mainnet shape: the evidence reader verifies a different implementation than the checked config approves");
    }
    // 読み手の中の単調な時計の後戻り（読み手は以後の読み取りを止める）を、運用者へ固定の文で知らせる（値・path は出さない）。
    if (injected.reader instanceof EvmEvidenceReader) {
      injected.reader.watchClockBreak(() => note("evidence reader clock check: the monotonic clock went backwards; evidence reads are stopped and a restart is required"));
    }
    // 期限を過ぎて届いた答え・単調な時計が戻った間の答えは、成功でも答え無し（core と同じ包みと、この検査だけの後戻りを見張る時計。設計 §3）。
    const startupClock = trackedMonotonicClockOf(() => injected.monotonicNow());
    const startupReader = stageBoundReaderOf(injected.reader, startupClock);
    const startup = await startupReader.startupCheck((startupClock.read() ?? Number.NEGATIVE_INFINITY) + config.inboundEvidence.budgetMs);
    if (!startup.ok) throw new ConfigError(`mainnet shape: the evidence reader failed its startup check (${/^[a-z_]{1,64}$/.test(String(startup.refusal)) ? String(startup.refusal) : "refused"})`);
    const e = config.inboundEvidence;
    evidence = {
      reader: injected.reader,
      deploymentId: config.router.deploymentId,
      settings: { confirmations: e.confirmations, logWindowBlocks: e.logWindowBlocks, witnessLogWindowBlocks: e.witnessLogWindowBlocks, pollMs: e.pollMs, budgetMs: e.budgetMs, searchReserveMs: e.searchReserveMs, expectedImplementation: e.expectedImplementation },
      monotonicNow: injected.monotonicNow,
      ...(injected.sleep === undefined ? {} : { sleep: injected.sleep }),
      ...(injected.witness === undefined ? {} : { witness: injected.witness }),
      // 各境の時刻の検査（設計 §3）。合成は必ず渡す（起動の検査を通った同じ段の時間）。
      timing: MAINNET_STAGE_TIMING,
    };
  }
  let handoverCore: HandoverCore | undefined;
  const core = await createRouterCore({
    journalPath,
    // 行の中身（store の 1 行の遷移）は、控えを進める回復の書き込みの前に検査する（検査つきの開き方だけ。store は検査なしで開いた journal を受けない）。
    // 承認の上限（合成の時に 1 度だけ計算した値）も渡す: 注文の額・予約の行が上限に収まらない journal は、回復の行を書く前に起動しない（タスク P-T8）。
    openJournal: () => openCheckedMainnetJournal({ journalPath, checkpointPath, expect: journalIdentity, managedStorage, approvedLimits }),
    config: composed.coreConfig,
    inbound: composed.inbound,
    outbound: composed.outbound,
    note,
    staticPath: "absent",
    ...(capabilities.diagnostics === undefined ? {} : { diagnostics: capabilities.diagnostics }),
    ...(capabilities.coreHooksForTest === undefined ? {} : { hooksForTest: capabilities.coreHooksForTest }),
    handover: handoverCoreOptionsOf(composed.handover, {
      canonicalBaseUrl: config.http.x402EntryBaseUrl,
      // 注文の控えの置き場所を決める（`handoverLedgerDirOf`）。解決したパス（一覧と同じ値）。
      journalPath: resolvedJournalPath,
      refundsManual: true,
      note,
      outboundSigner: signing.signer.address.toLowerCase(),
      approvedLimits,
      ...(evidence === undefined ? {} : { evidence }),
      ...(capabilities.diagnostics === undefined ? {} : { diagnostics: capabilities.diagnostics }),
      ...(capabilities.handoverHooksForTest === undefined ? {} : { hooksForTest: capabilities.handoverHooksForTest }),
      onCore: (created) => {
        handoverCore = created;
      },
    }),
  });
  const attachedHandover = handoverCore;
  if (attachedHandover === undefined) {
    await core.close().catch(() => undefined);
    throw new ConfigError("mainnet shape: the handover core did not attach");
  }
  // 証拠の読み手の無い mainnet の形は、注文の作成と購入を受けない。断るのは handover の core そのもの（印のある journal に証拠の道が無ければ、
  // `open`・`purchase` が行を書く前・外を呼ぶ前に `inbound_unavailable` を返す。ここで包んで重ねない）。説明・既にある注文の状態・持ち主の照合は今までどおり。
  const readyHandover: HandoverCore = attachedHandover;
  // 返金の運用者の口が先（常に 127.0.0.1 の専用の port）。立たなければ買い手の入口を開けない。
  let refundServer: RefundOperatorServer;
  try {
    // 返金の予定と署名の許しは、Router が chain を読む道だけ（タスク P-T5d、設計 §2.6）。印のある journal の store は、chain の読み取りの無い予定・
    // 署名の許しを断る（`chain_unverified`）。`env` は core と同じ設定から同じ関数で作る。
    const refundEnv = refundEnvOf(composed.coreConfig);
    const unavailable = { ok: false, code: "unavailable" } as const;
    refundServer = await startRefundOperator({
      refunds: {
        ...core.refunds,
        plan: (request) => readyHandover.planRefund?.(request, refundEnv) ?? Promise.resolve(unavailable),
        signed: (refundId) => readyHandover.markRefundSigned?.(refundId, refundEnv) ?? Promise.resolve(unavailable),
      },
      token: env["ROUTER_REFUND_OPERATOR_TOKEN"] ?? "",
      port: config.http.refundOperatorPort,
      // 運用者が示した取引での見届け（タスク P-T5c）。core が持つ時だけ（証拠の道の無い core は `unavailable`）。
      reconcile: (paymentId, txRef) => readyHandover.resolveWithTransaction?.(paymentId, txRef) ?? Promise.resolve({ ok: false, code: "unavailable" }),
    });
  } catch (error) {
    await core.close().catch(() => undefined);
    throw error;
  }
  const drain = createDrainGate();
  let server: Awaited<ReturnType<typeof startHttpServer>>;
  try {
    server = await startHttpServer({
      drain,
      core,
      config: composed.coreConfig,
      // 買い手に示す URL は全て公開の https の origin（内部の listen の場所を一覧に出さない。設定の検査済み）。
      canonicalBaseUrl: config.http.x402EntryBaseUrl,
      x402EntryBaseUrl: config.http.x402EntryBaseUrl,
      principals: config.principals,
      host: config.http.host,
      port: config.http.port,
      handover: readyHandover,
      note,
      // 口は入口・一覧・health だけ（設計 §1.5。ほかは知らないパスと同じ 404）。
      surface: "mainnet",
    });
  } catch (error) {
    await refundServer.close().catch(() => undefined);
    await core.close().catch(() => undefined);
    throw error;
  }
  return {
    config,
    core,
    handoverCore: readyHandover,
    server,
    refundServer,
    drain,
    close: async () => {
      drain.close();
      server.stopListening();
      await refundServer.close();
      await core.close();
    },
  };
}

/** Router を直接起動した時の拒否の文（設計 §1.1「Router を直接起動しても同じ」・§6「組み上がるまで起動しない」）。 */
export const DIRECT_START_MAINNET_REFUSAL = 'router.environment "mainnet" is refused when the Router is started directly (the mainnet shape is started only through the supervised entry)';

/**
 * この file を CLI として直接起動した時の入口（本番の拒否の 1 つ。定数の束の拒否とは独立）: 設定の文書の印だけを読み（env は `ROUTER_CONFIG_PATH` だけ）、
 * `mainnet` なら、鍵・ほかの env を読む前、何も作る前に拒む。testnet は、印を見た**同じ文書**をそのまま検査して起動する（文書を読み直さない。
 * 読み直すと、印を見た後に差し替えられた文書で起動できてしまう。testnet の CLI の読み込みは今までどおり 1 回）。
 */
export async function startRouterDirect(
  env: Readonly<Record<string, string | undefined>> = process.env,
  readConfigFile: (file: string) => string = (file) => readFileSync(file, "utf8"),
): Promise<void> {
  const document = readConfigDocument(env, readConfigFile);
  if (routerEnvironmentOf(document["router"]) === "mainnet") {
    throw new ConfigError(DIRECT_START_MAINNET_REFUSAL);
  }
  await startRouterOfDocument(document, env, {});
}

/**
 * 能力 `checkedConfigDocument` があれば、その文書から起動する（設定のファイルを読み直さない。入口が種別を見た文書と起動の文書を同じにする）。
 * 無ければ今までどおり `ROUTER_CONFIG_PATH` を 1 回読む。
 */
export async function startRouter(capabilities: RouterCapabilities = {}): Promise<void> {
  const document = capabilities.checkedConfigDocument ?? readConfigDocument(process.env, (file) => readFileSync(file, "utf8"));
  await startRouterOfDocument(document, process.env, capabilities);
}

/** 本番の束での mainnet の起動が、試験のための差し込みを受けた時の拒否の文（P-T13b の 7。値は出さない）。 */
export const MAINNET_PRODUCTION_OVERRIDE_REFUSAL = 'router.environment "mainnet" with the production bundle refuses test-only overrides';

/**
 * 能力の中の、試験のための差し込みの名前（値が `undefined` でないもの。名前の順）: 名前が `ForTest` で終わるもの（束・transport・core の停止点・
 * 時間の差し替え など）と、`fixtureFacilitators`。返すのは名前だけ。**自分の数えられる欄の値を読む**（`undefined` かどうか。getter があれば呼ぶ）。
 * 試験も通る共通の道（`startRouter`）の守り。本番の入口は、値を読まない `testOverrideNamesPresentIn`（`startProductionRouter`）を先に通る。
 */
export function testOverrideKeysOf(capabilities: RouterCapabilities): readonly string[] {
  return Object.entries(capabilities)
    .filter(([key, value]) => value !== undefined && (key.endsWith("ForTest") || key === "fixtureFacilitators"))
    .map(([key]) => key)
    .sort();
}

/**
 * 実行時の守り（P-T13b の 7）: 使う束が**本番の束そのもの**（`PRODUCTION_DEPLOYMENT_CONSTANTS`。同じ object）の mainnet の起動は、試験のための
 * 差し込み（`testOverrideKeysOf`）を 1 つも受けない。鍵・env の中身を読む前に呼ぶ。試験の束（`deploymentConstantsForTest`。本番の入口は渡さない）の
 * 起動には掛けない（試験は差し込みを使う）。静的な試験（本番の入口が差し込みを渡さない）とは別の、同じ build の中の守り。
 */
export function assertNoTestOverridesOnProductionMainnet(constants: DeploymentConstants, capabilities: RouterCapabilities): void {
  if (constants === PRODUCTION_DEPLOYMENT_CONSTANTS && testOverrideKeysOf(capabilities).length > 0) throw new ConfigError(MAINNET_PRODUCTION_OVERRIDE_REFUSAL);
}

/** 本番の入口が渡してよい能力（型の守り）: 試験のための差し込み（`…ForTest`・`fixtureFacilitators`）の欄を持たない。 */
export type ProductionRouterCapabilities = { readonly [K in keyof RouterCapabilities as K extends `${string}ForTest` | "fixtureFacilitators" ? never : K]: RouterCapabilities[K] };

/** 本番の入口が、試験のための差し込みを受けた時の拒否の文（P-T13b の 7。名前も値も出さない）。 */
export const PRODUCTION_ENTRY_OVERRIDE_REFUSAL = "the production Router entry refuses test-only overrides";

/**
 * 能力の中の、試験のための差し込みの欄の名前（**欄があるかだけ**を見る。値は読まない = getter を呼ばない。自分の欄・継いだ欄・数えられない欄の
 * どれでも）。本番の入口の守り（`startProductionRouter`）が使う。
 *
 * 前提（守りの及ぶ範囲）: 渡される object は、起動側のコード（`tools/rails-entry.ts` の組み立て）が作った普通の object。`Proxy`（欄の一覧を偽れる）と、
 * `Object.prototype` そのものに足された欄は、この確かめでは見つからない（同じプロセスの中のコードを信じる境。型の守り
 * `ProductionRouterCapabilities` と、入口が差し込みを渡さないことの静的な試験が、もう一方の層）。
 */
export function testOverrideNamesPresentIn(capabilities: object): readonly string[] {
  const names = new Set<string>();
  for (let o: object | null = capabilities; o !== null && o !== Object.prototype; o = Object.getPrototypeOf(o) as object | null) {
    for (const name of Object.getOwnPropertyNames(o)) if (name.endsWith("ForTest") || name === "fixtureFacilitators") names.add(name);
  }
  return [...names].sort();
}

/**
 * **本番の入口が使う起動**（P-T13b の 7。`tools/remote-router-process.ts`）。種別（testnet・mainnet）によらず、試験のための差し込みの欄が 1 つでも
 * あれば、設定・env・鍵を読む前に拒む。束は**本番の束そのもの**に決まる（束を選ぶ欄 `deploymentConstantsForTest` は差し込みの 1 つで、ここを
 * 通らない。中身が同じ写し・試験の束で、この入口から起動する道は無い）。試験と、試験の束を使う入口は `startRouter` を使う。
 *
 * 名前が `ForTest` で終わらない欄（署名の能力、証拠の読み手 `mainnetEvidence`、診断の sink、確かめ済みの文書）は、本番の起動側が作って渡す
 * 依存で、差し込みではない。mainnet の証拠の読み手を本番の起動側が作るのは P-T13d（それまで、本番の束は mainnet の形を拒む）。
 */
export async function startProductionRouter(capabilities: ProductionRouterCapabilities = {}): Promise<void> {
  if (testOverrideNamesPresentIn(capabilities).length > 0) throw new ConfigError(PRODUCTION_ENTRY_OVERRIDE_REFUSAL);
  const document = capabilities.checkedConfigDocument ?? readConfigDocument(process.env, (file) => readFileSync(file, "utf8"));
  await startRouterOfDocument(document, process.env, capabilities, PRODUCTION_DEPLOYMENT_CONSTANTS);
}

/** 読んだ 1 つの文書から起動する（`startRouter` と `startRouterDirect` の共通の続き。文書は読み直さない）。 */
async function startRouterOfDocument(
  document: Record<string, unknown>,
  env: Readonly<Record<string, string | undefined>>,
  capabilities: RouterCapabilities,
  /** 本番の入口（`startProductionRouter`）だけが渡す: 束を、能力の欄から選ばずに、この値に決める。 */
  fixedConstants?: DeploymentConstants,
): Promise<void> {
  const constants = fixedConstants ?? capabilities.deploymentConstantsForTest ?? PRODUCTION_DEPLOYMENT_CONSTANTS;
  // 本番の束そのものでの mainnet の起動は、試験のための差し込みを受けない（設定と env の中身を読む前。P-T13b の 7）。
  if (routerEnvironmentOf(document["router"]) === "mainnet") {
    assertNoTestOverridesOnProductionMainnet(constants, capabilities);
  }
  // 種別で分かれた読み込み（束は試験の入口だけが差し込める。既定は本番の束 = mainnet の形を env の中身を読む前に拒む）。testnet は今と同じ結果。
  const deployment = deploymentRuntimeConfigOfDocument(document, env, {
    networks: capabilities.knownNetworksForTest ?? KNOWN_NETWORKS,
    constants,
  });
  if (deployment.environment === "mainnet") {
    await startMainnetRouter(deployment.config, constants, capabilities);
    return;
  }
  const config = deployment.config;
  const rails = composeRails(config, capabilities);
  /**
   * 起動の途中の失敗の片付け（`docs/subetha-exact-inbound-design.md` §5.4）: core があれば `core.close()`（掃き出しを待ち journal を閉じる）→
   * `rails.shutdown?.()`（adapter の ledger の lock を解放）の順。既存の経路の順は変えない（検査 → verify → core → listen）。
   */
  let core: RouterCore | undefined;
  try {
    await startRouterComposed(config, capabilities, rails, (created) => { core = created; });
  } catch (error) {
    await core?.close().catch(() => undefined);
    await rails.shutdown?.().catch(() => undefined);
    throw error;
  }
}

async function startRouterComposed(config: RuntimeConfig, capabilities: RouterCapabilities, rails: ComposedRails, onCore: (core: RouterCore) => void): Promise<void> {
  // 起動時の検査（SVM 受信の `/supported`・ATA。multirail 設計 §5.1。`subetha-exact` の ledger と照会）。失敗すれば起動しない。
  await rails.startup?.();
  // 動的プロファイルの MPP 能力の起動時の確認（client が素の http transport で、プロファイルの chain のものか）。
  await rails.dynamic?.verify();
  await rails.handover?.verify?.();

  mkdirSync(path.dirname(path.resolve(config.journalPath)), { recursive: true });
  if (config.adapterMode === "real" && config.real !== undefined) {
    warnIfInternalUpstream(config.real.upstreams, (m) => process.stderr.write(m));
  }
  /*
   * credential handover（設計 §9。設定に無ければ何も足さない）: 受取先の検査と登録（§5.3）・core の生成・再起動の照合（§8）は、`createRouterCore` が
   * store の load の直後に呼ぶ `attach` の中で済む。listener はその後に開くので、照合が済むまでこの口の要求は受けない。
   */
  let handoverCore: HandoverCore | undefined;
  const handoverOptions =
    rails.handover === undefined
      ? undefined
      : handoverCoreOptionsOf(rails.handover, {
          // 買い手に示す `resource.url` の基点: 標準の x402 入口と同じく、公開の入口の origin があればそれ（hosted では canonical は内部の URL。`docs/handover-hosted-enable.md` §3）。
          canonicalBaseUrl: config.http.x402EntryBaseUrl ?? config.http.canonicalBaseUrl,
          journalPath: config.journalPath,
          ...(config.router.refunds?.policy === "manual" ? { refundsManual: true } : {}),
          note: (message) => process.stderr.write(`${message}\n`),
          ...(capabilities.diagnostics === undefined ? {} : { diagnostics: capabilities.diagnostics }),
          ...(capabilities.handoverHooksForTest === undefined ? {} : { hooksForTest: capabilities.handoverHooksForTest }),
          onCore: (created) => { handoverCore = created; },
        });

  const core = await createRouterCore({
    journalPath: config.journalPath,
    config: config.router,
    inbound: rails.inbound,
    outbound: rails.outbound,
    // 拒否の理由を運用者に伝える（固定文のみ。値は渡さない）。
    note: (message) => process.stderr.write(`${message}\n`),
    // 断った MPP の credential の取引の参照を残す（`docs/refund-design.md` §5）。
    claimRefOf: mppClaimRefOf,
    ...(rails.balanceOf === undefined ? {} : { balanceOf: rails.balanceOf }),
    ...(rails.exactPricing === undefined ? {} : { exactPricing: rails.exactPricing }),
    ...(rails.dynamic === undefined ? {} : { dynamic: dynamicCoreOptionsOf(rails.dynamic, capabilities, config) }),
    // journal の消費済み署名を MPP Solana 受信に見せる（`docs/mpp-solana-design.md` §2.3）。load の直後、core が公開される前。
    onStoreLoaded: (view) => {
      rails.bindConsumed(view);
      // この口が設定に無い起動でも、過去のこの口の受取先との重なりを確かめる（ある起動では `attach` の中の `assertRecipients` が同じ検査をする）。
      if (rails.handover === undefined) assertNoPastHandoverRecipient(config.router, view.handoverRecipients);
    },
    ...(capabilities.diagnostics === undefined ? {} : { diagnostics: capabilities.diagnostics }),
    // 秘匿購入（設定があるときだけ）。作業ディレクトリは設定の `workDir`（journal と同じく相対なら cwd 基準）。
    ...(rails.private === undefined ? {} : { private: rails.private }),
    ...(capabilities.coreHooksForTest === undefined ? {} : { hooksForTest: capabilities.coreHooksForTest }),
    ...(handoverOptions === undefined ? {} : { handover: handoverOptions }),
  });
  onCore(core);

  // 合成構成が `crashBarrierPath` を指定したときだけ、応答直前で停止するシームを渡す。
  // 到達を書き出したあとは自分からは進まない（応答バイトを出さない）。
  const barrierPath = config.synthetic?.crashBarrierPath;
  const beforeDeliveredResponse =
    barrierPath === undefined
      ? undefined
      : async (paymentId: string): Promise<void> => {
          writeFileSync(barrierPath, JSON.stringify({ event: "before_response", paymentId }));
          await new Promise<never>(() => {});
        };

  // graceful drain（タスク R-0）: SIGTERM の後は新しい要求を 503 で断り、進行中の要求（購入・quote・status の読み取り。相手が切った購入も、
  // HTTP の処理が終わるまで）が 0 になるのを待ってから閉じる。
  const drain = createDrainGate();
  // listen できなければ `startRouter` の片付けが journal と adapter の lock を解放してから落ちる。
  const server = await startHttpServer({
    drain,
    core,
    config: config.router,
    canonicalBaseUrl: config.http.canonicalBaseUrl,
    ...(config.http.x402EntryBaseUrl === undefined ? {} : { x402EntryBaseUrl: config.http.x402EntryBaseUrl }),
    principals: config.principals,
    host: config.http.host,
    port: config.http.port,
    ...(beforeDeliveredResponse === undefined ? {} : { beforeDeliveredResponse }),
    // credential handover の口（照合の済んだ core があるときだけ）。記録は固定の語と、置き換えた形のパスだけ。
    ...(handoverCore === undefined ? {} : { handover: handoverCore, note: (message: string) => process.stderr.write(`${message}\n`) }),
  });

  // The facts-only listener for the witness gateway (`docs/witness-facts.md` §3): only when configured, always on 127.0.0.1, its own
  // port (a proxy that forwards to the main port cannot reach it). If it cannot listen, start-up fails like the main listener.
  let factsServer: Awaited<ReturnType<typeof startHttpServer>> | undefined;
  if (config.http.privateFactsPort !== undefined) {
    try {
      factsServer = await startHttpServer({ drain, core, config: config.router, canonicalBaseUrl: config.http.canonicalBaseUrl, principals: config.principals, host: "127.0.0.1", port: config.http.privateFactsPort, factsOnly: true });
    } catch (error) {
      server.stopListening();
      throw error;
    }
  }

  // 返金の運用者の口（`docs/refund-design.md` §7.1）: port の指定があり、方針が `manual` で、token（32 バイト以上）がある時だけ。常に 127.0.0.1 の専用の port。
  // 条件が欠ければ立てない（理由を固定の語で stderr に書く。token の値は書かない）。listen できなければ起動を止める。
  let refundServer: RefundOperatorServer | undefined;
  if (config.http.refundOperatorPort !== undefined) {
    const token = process.env["ROUTER_REFUND_OPERATOR_TOKEN"] ?? "";
    if (core.refunds.policy() !== "manual") {
      process.stderr.write("refund operator listener not started: router.refunds.policy is not \"manual\"\n");
    } else if (Buffer.byteLength(token, "utf8") < REFUND_OPERATOR_TOKEN_MIN_BYTES) {
      process.stderr.write("refund operator listener not started: ROUTER_REFUND_OPERATOR_TOKEN is missing or shorter than 32 bytes\n");
    } else {
      try {
        refundServer = await startRefundOperator({ refunds: core.refunds, token, port: config.http.refundOperatorPort });
      } catch (error) {
        server.stopListening();
        factsServer?.stopListening();
        throw error;
      }
    }
  }

  process.stdout.write(
    `${JSON.stringify({
      event: "listening",
      port: server.port,
      ...(factsServer === undefined ? {} : { factsPort: factsServer.port }),
      ...(refundServer === undefined ? {} : { refundOperatorPort: refundServer.port }),
      host: config.http.host,
      mode: config.adapterMode,
      // どの証拠ラベルで走っているかを起動ログに残す（実決済を主張しない）。
      label: evidenceLabelOf(config, capabilities),
    })}\n`,
  );

  /**
   * SIGTERM・SIGINT: drain（タスク R-0）。listener を閉じ（新しい接続を受けない）、既存の接続の上の新しい要求は 503 `draining`、
   * 進行中の要求が 0 になるのを `DRAIN_TIMEOUT_MS` まで待つ。0 になれば journal を閉じて `router drain: complete`（exit 0）。
   * 上限に達したら journal を閉じずに `router drain: timeout`（exit 1。進行中の処理は process の終了で止まる: 再起動後は core が
   * `interrupted_at_restart` で終える）。入口はこの行と exit code で静止を判断する。2 回目の signal は何もしない。
   */
  let stopping = false;
  const drainTimeoutMs = capabilities.drainTimeoutMsForTest ?? DRAIN_TIMEOUT_MS;
  const shutdown = (): void => {
    if (stopping) {
      return;
    }
    stopping = true;
    void (async () => {
      drain.close();
      server.stopListening();
      factsServer?.stopListening();
      // 返金の運用者の口は、進行中の要求（行の追記）を終えてから journal を閉じるために、ここで閉じ切る。
      await refundServer?.close();
      if (!(await drain.idle(drainTimeoutMs))) {
        // 診断の書き出しは短い上限つき（best effort。`router drain: timeout` の行と exit code は今のまま）。
        await closeDiagnosticsWithin(capabilities.diagnostics);
        process.stderr.write("router drain: timeout\n");
        process.exit(1);
      }
      // 進行中の要求は 0。残る接続（keep-alive の空き）は process の終了で閉じる（`server.close()` の完了は待たない）。
      // credential handover の core と控えは、この `close()` の中で journal の前に閉じる。
      await core.close();
      // adapter の資源（`subetha-exact` の ledger の lock）は core の後。
      await rails.shutdown?.().catch(() => undefined);
      // 診断の記録を短い上限つきで書き出して閉じる（journal を閉じた後。失敗・時間切れは無視）。
      await closeDiagnosticsWithin(capabilities.diagnostics);
      process.stderr.write("router drain: complete\n");
      process.exit(0);
    })();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

/**
 * core に渡す動的の配線。残高の検査は経路ごと（送信の設計 §2.6）: 配線の `balanceOf` が `undefined` を返す経路は検査しないので、
 * **常に渡す**（以前は「全プロファイルの能力が持つときだけ」だった。持たない経路が常に不足になる問題は `undefined` で解けた）。
 */
export function dynamicCoreOptionsOf(wiring: DynamicWiring, _capabilities: RouterCapabilities, _config: RuntimeConfig): { gate: DynamicGate; balanceOf?: (id: string, asset: string) => Promise<bigint | undefined> } {
  return { gate: wiring.gate, ...(wiring.balanceOf === undefined ? {} : { balanceOf: wiring.balanceOf }) };
}

/** mainnet の形の起動（`openMainnetRouter` に、起動の行と SIGTERM・SIGINT の drain を足す。drain の流儀は testnet と同じ）。 */
async function startMainnetRouter(config: MainnetRuntimeConfig, constants: DeploymentConstants, capabilities: RouterCapabilities): Promise<void> {
  const router = await openMainnetRouter(config, constants, capabilities, process.env);
  process.stdout.write(
    `${JSON.stringify({ event: "listening", port: router.server.port, refundOperatorPort: router.refundServer.port, host: router.config.http.host, mode: "real", environment: "mainnet" })}\n`,
  );
  let stopping = false;
  const drainTimeoutMs = capabilities.drainTimeoutMsForTest ?? DRAIN_TIMEOUT_MS;
  const shutdown = (): void => {
    if (stopping) return;
    stopping = true;
    void (async () => {
      router.drain.close();
      router.server.stopListening();
      await router.refundServer.close();
      if (!(await router.drain.idle(drainTimeoutMs))) {
        await closeDiagnosticsWithin(capabilities.diagnostics);
        process.stderr.write("router drain: timeout\n");
        process.exit(1);
      }
      await router.core.close();
      await closeDiagnosticsWithin(capabilities.diagnostics);
      process.stderr.write("router drain: complete\n");
      process.exit(0);
    })();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

/** 起動失敗は固定コードとメッセージだけを出す（秘密もスタックも載せない）。 */
export function reportStartupFailure(error: unknown): never {
  const code = (error as { code?: unknown }).code;
  const message = error instanceof Error ? error.message : "unknown startup failure";
  process.stderr.write(
    `router startup failed: ${typeof code === "string" ? code : "startup_failed"}: ${message}\n`,
  );
  process.exit(1);
}

// CLI として実行されたときだけ起動する（能力の注入が必要な構成は import 側が呼ぶ）。直接の起動は mainnet の形を拒む（`startRouterDirect`）。
const entry = process.argv[1];
if (entry !== undefined && path.resolve(entry) === fileURLToPath(import.meta.url)) {
  startRouterDirect().catch(reportStartupFailure);
}
