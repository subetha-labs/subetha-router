/**
 * allowlist と上限（設計 §3 / §5）。秘密は保持せず、上流 URL も core には出さない。
 */

/* ──────────────────────────────────────────────────────────────────────────────
 * network の表と helper は `src/shared/networks.ts`（P-0 で抽出。payer が vendor する）。ここでは同じ名前を re-export し、
 * 下の検証でも使う。既存の import 先（`src/config.ts`）は変わらない。
 * ────────────────────────────────────────────────────────────────────────────── */
export * from "./shared/networks.js";
import { createHash } from "node:crypto";
import path from "node:path";

import { parseUpstreamUrl } from "./net/upstream-url.js";
import { PROXY_RELAY_LIMITS } from "./private/proxy.js";

import {
  assetKeyOf,
  evmChainIdOf,
  inboundRailsOf,
  isCaip2Network,
  isWellFormedPayTo,
  knownAssetOf,
  knownNetworkOf,
  KNOWN_NETWORKS,
  MPP_SOLANA_SCHEME,
  networkFamilyOf,
  outboundRailsOf,
  type InboundRailName,
  type KnownAsset,
  type KnownNetwork,
  type NetworkFamily,
  type OutboundRailName,
  type X402FacilitatorKind,
  SUBETHA_ZERC20_ASSETS,
} from "./shared/networks.js";
import {
  parseSubethaExactFacilitatorUrl,
  parseSubethaExactSettleFacilitatorUrl,
  SUBETHA_EXACT_DEFAULT_LIMITS,
  SUBETHA_EXACT_FACILITATOR_URL_ENV,
  SUBETHA_EXACT_MAX_AMOUNT,
  SUBETHA_EXACT_OFFER_SECONDS_ENV,
  SUBETHA_EXACT_RAIL,
  SUBETHA_EXACT_SETTLE_FACILITATOR_DEFAULT_URL,
  SUBETHA_EXACT_SETTLE_FACILITATOR_URL_ENV,
  SUBETHA_EXACT_SETTLE_TOKEN_FILE_ENV,
  SUBETHA_EXACT_ETH_PRICE_ENV,
  SUBETHA_EXACT_ETH_PRICE_AT_ENV,
  SUBETHA_EXACT_OWN_SETTLE_HOSTS,
  SUBETHA_EXACT_TOKEN_FILE_ENV,
  type SubethaExactFacilitatorUrl,
  type SubethaExactSettleFacilitatorUrl,
  type SubethaExactLimits,
} from "./shared/subetha-exact.js";
import { parseEthPrice, parseExactPricing, pricingTermsOf, type EthPrice, type ExactPricingConfig } from "./shared/exact-pricing.js";
import { PRODUCTION_DEPLOYMENT_CONSTANTS, type DeploymentConstants } from "./deployment-constants.js";
import { HANDOVER_ENTRY_NAME_PATTERN } from "./shared/handover-entry-name.js";
// mainnet の形の設定は別の型と別の module（`src/config-mainnet.ts`）。ここは `router.environment` で振り分けるだけ（循環 import は関数の中でだけ使う）。
import { mainnetConfigNotTestnetError, mainnetRuntimeConfigOfDocument, parseMainnetRouterConfig } from "./config-mainnet.js";

export interface TermsToValidate {
  readonly direction: "inbound" | "outbound";
  readonly rail: string;
  readonly network: string;
  readonly asset: string;
  readonly decimals?: number;
  readonly payTo?: string;
  readonly tokenDomain?: { readonly name: string; readonly version: string };
  /** SVM の送信先の token program（送信の設計 §1.1）。表が権威で、設定に値があれば一致を要求する。 */
  readonly tokenProgram?: string;
}

/**
 * 表との照合（設計 §1）。network・向きとレール・資産・桁・domain・feeAsset・受取先の形。SVM は token program（送信の設計 §1.1）。
 * 違いは `config_invalid`（`ConfigError`）。値はメッセージに出さない（設定の内容を起動ログに写さない）。
 */
export function validateTermsAgainstTable(at: string, terms: TermsToValidate, networks: readonly KnownNetwork[]): void {
  const entry = knownNetworkOf(networks, terms.network);
  if (entry === undefined) {
    throw new ConfigError(`${at}.network is not a known network`);
  }
  /*
   * 順は network → 資産 → rail（`docs/subetha-exact-inbound-design.md` §5.1）。rail は資産単位の上書き（`KnownAsset.rails`）があればそれ、無ければ
   * network の列で、上書きの無い既存の資産では結果も文言も今までどおり。rail と資産の両方が表に無い設定だけは、以前の rail の文言ではなく資産の文言で落ちる。
   */
  const asset = knownAssetOf(entry, terms.asset);
  if (asset === undefined) {
    throw new ConfigError(`${at}.asset is not a known asset on this network`);
  }
  const allowed: readonly string[] = terms.direction === "inbound" ? inboundRailsOf(entry, asset) : outboundRailsOf(entry, asset);
  if (!allowed.includes(terms.rail)) {
    throw new ConfigError(asset.rails === undefined ? `${at}: ${terms.direction} rail "${terms.rail}" is not allowed on this network` : `${at}: ${terms.direction} rail "${terms.rail}" is not allowed for this asset`);
  }
  if (terms.decimals !== undefined && terms.decimals !== asset.decimals) {
    throw new ConfigError(`${at}.decimals does not match the known asset`);
  }
  if (terms.payTo !== undefined && !isWellFormedPayTo(terms.network, terms.payTo)) {
    throw new ConfigError(`${at}.payTo is not a well-formed address for this network`);
  }
  if (terms.tokenDomain !== undefined) {
    if (entry.family === "svm") {
      throw new ConfigError(`${at}.tokenDomain is not allowed on an svm network`);
    }
    if (asset.domain === undefined) {
      throw new ConfigError(`${at}.tokenDomain: the known asset has no EIP-712 domain`);
    }
    if (terms.tokenDomain.name !== asset.domain.name || terms.tokenDomain.version !== asset.domain.version) {
      throw new ConfigError(`${at}.tokenDomain does not match the known asset`);
    }
  }
  if (terms.tokenProgram !== undefined) {
    if (entry.family !== "svm") {
      throw new ConfigError(`${at}.tokenProgram is only allowed on an svm network`);
    }
    if (asset.tokenProgram === undefined || terms.tokenProgram !== asset.tokenProgram) {
      throw new ConfigError(`${at}.tokenProgram does not match the known asset`);
    }
  }
}

/** `parseRouterConfig` の選択肢。`networks` を渡したときだけ表と照合する。 */
export interface RouterConfigOptions {
  readonly networks?: readonly KnownNetwork[];
  /**
   * 配備の定数の束（`src/deployment-constants.ts`）。**コードからだけ**渡す。省けば本番の束（`router.environment: "mainnet"` を拒む）。
   * testnet の設定の解析には使わない（結果は束に依らない）。
   */
  readonly constants?: DeploymentConstants;
}

export interface SourceTerms {
  readonly amount: string;
  readonly asset: string;
  readonly decimals: number;
  readonly network: string;
  /**
   * 受信レグの受取先（Router 自身のアドレス）。**`sourceRail: "x402"` のときだけ必須**。
   * SubEtha 受信では facilitator が challenge で `payTo` を返すので構成には持たない。
   */
  readonly payTo?: string;
}

/** 送信レグとして受け入れてよい offer の集合（field 単位の一致に使う）。 */
export interface DestinationAllow {
  readonly scheme: string;
  readonly network: string;
  readonly asset: string;
  readonly payTo: string;
  /** 宛先の資産の桁。表（`networks`）で読み込んだときだけ埋まる（公開射影に出す。H-1）。合成の構成では無い。 */
  readonly decimals?: number;
}

export interface RouteConfig {
  readonly routeId: string;
  /** Router canonical resource のパス（クエリなし・GET のみ）。 */
  readonly canonicalPath: string;
  /** 送信レールの表示名（`x402` / `mpp`）。core は rail 名で分岐しない。 */
  readonly rail?: string;
  /**
   * 受信レールの表示名（`subetha` / `x402`）。**未指定は `subetha`**（既存構成を壊さない）。
   * core は rail 名で分岐せず、合成側（`src/main.ts`）が adapter を選ぶ。
   */
  readonly sourceRail?: string;
  /**
   * offer の上限（`docs/hosted-exact-enable-design.md` §2。`sourceRail: "subetha-exact"` の route だけ）。発行して、まだ「Router が settle を始めない」と
   * 確定していない offer の数がこれに達したら、新しい offer を出さない。`0` は新しい offer を出さない（発行済みの注文は払える）。指紋には入れない。
   */
  readonly offerCap?: { readonly maxCommitted: number };
  /** 受け取り額を費用の式で決める（`docs/exact-pricing-design.md` §2。`subetha-exact` だけ）。あれば `source.amount` は上限（`maxAmount`）で、実際の額は offer ごと。 */
  readonly pricing?: ExactPricingConfig;
  /** 受信額は Router のローカル設定が権威（上流額から導出しない／U-03）。 */
  readonly source: SourceTerms;
  readonly destination: DestinationAllow;
}

export interface BucketLimit {
  readonly network: string;
  readonly asset: string;
  /** 全購入を通算した累計上限。 */
  readonly maxTotal: string;
  /** 1 件の購入がこのバケットで使える上限。 */
  readonly maxPerPurchase: string;
}

export interface BudgetLimits {
  /** 全購入を通算する件数上限（全体で 1 本）。 */
  readonly maxPurchases: number;
  /** `(network, asset)` ごとの累計上限。異資産の生数値は足さない。 */
  readonly buckets: readonly BucketLimit[];
}

/**
 * 動的上流 URL のプロファイル（設計 `docs/dynamic-upstream-design.md` §1）。
 * 運用者が宣言する「**宛先だけが空いた route**」。額と受取先（送信側）は quote ごとに上流が決め、
 * それ以外（レール・資産・受信の受取先・手数料・上限）はここが権威。
 */
export interface DynamicProfile {
  /** `routeId` と同じ文字種・同じ名前空間（route と重複したら起動しない）。 */
  readonly profileId: string;
  /** 受信レール。SubEtha 受信は対象外。 */
  /**
   * 受信レール。`subetha`（SubEtha V2 burn-sale。`docs/zktls-router-v2-inbound.md`）と `subetha-exact`（zUSDC を標準の x402 `exact` の署名で受ける。
   * `docs/private-subetha-exact-design.md`）は秘匿購入のプロファイルにだけ許す（`private.profiles` に含まれること）。
   */
  readonly sourceRail: "x402" | "mpp" | "subetha" | "subetha-exact";
  /** 受信条件。**額は持たない**（上流額＋手数料で quote ごとに決まる）。 */
  readonly source: {
    readonly network: string;
    readonly asset: string;
    readonly decimals: number;
    readonly payTo: string;
  };
  /** 送信レール。 */
  readonly rail: "x402" | "mpp";
  readonly destination: {
    readonly scheme: string;
    readonly network: string;
    readonly asset: string;
    readonly decimals: number;
    /** x402 送信（EVM）: EIP-712 domain の権威（上流の offer ではなくここ）。SVM の宛先には無い。 */
    readonly tokenDomain?: { readonly name: string; readonly version: string };
    /** x402 送信（SVM）: token program（任意。表が権威で、あれば一致を要求）。mint は `asset`。 */
    readonly tokenProgram?: string;
    /** mpp 送信: 手数料に使ってよい資産。 */
    readonly feeAsset?: string;
    /**
     * mpp 送信: quote が決められる手数料の上限（cap）の**天井**（`feeAsset` の base units）。署名時の上限は quote ごとの cap
     * （`docs/dynamic-gas-fee-design.md` §2）。
     */
    readonly maxFee?: string;
    /**
     * mpp 送信: quote 時の見積り（bound = ceil(gas × maxFeePerGas / 10^12)）に掛ける係数（bps）。cap = ceil(bound × feeMargin / 10000)。
     * 10,000（1 倍）〜1,000,000（100 倍）。既定 20,000。
     */
    readonly feeMargin?: number;
  };
  /** 受信資産と送信資産を 1:1 とみなす宣言。`true` 以外は起動しない。 */
  readonly par: true;
  /** 上流額の上限（送信資産の base units）。 */
  readonly maxUpstreamAmount: string;
  /** 手数料規則（受信資産の base units）。`max(min, flat + ceil(額 × bps / 10000))`。 */
  readonly fee: { readonly flat: string; readonly bps: number; readonly min: string };
}

/** 匿名利用の上限（設計 §7.3）。頻度は 1 分あたり。 */
export interface DynamicLimits {
  readonly quotesPerMinuteGlobal: number;
  readonly quotesPerMinutePerSource: number;
  readonly purchasesPerMinuteGlobal: number;
  readonly purchasesPerMinutePerSource: number;
  readonly concurrentGlobal: number;
  readonly concurrentPerSource: number;
  readonly maxOutstandingQuotes: number;
  readonly perHostPerMinute: number;
  readonly perHostConcurrent: number;
  readonly perAddressPerMinute: number;
  readonly perAddressConcurrent: number;
  /** quote 控えの保持日数。 */
  readonly ledgerRetentionDays: number;
}

/** mpp 送信の `feeMargin` の範囲（bps）と既定（`docs/dynamic-gas-fee-design.md` §2）。 */
export const DYNAMIC_FEE_MARGIN_MIN_BPS = 10_000;
export const DYNAMIC_FEE_MARGIN_MAX_BPS = 1_000_000;
export const DYNAMIC_FEE_MARGIN_DEFAULT_BPS = 20_000;

export const DEFAULT_DYNAMIC_LIMITS: DynamicLimits = Object.freeze({
  quotesPerMinuteGlobal: 10,
  quotesPerMinutePerSource: 3,
  purchasesPerMinuteGlobal: 10,
  purchasesPerMinutePerSource: 3,
  concurrentGlobal: 8,
  concurrentPerSource: 2,
  maxOutstandingQuotes: 200,
  perHostPerMinute: 10,
  perHostConcurrent: 2,
  // 100: MPP 送信の見積り・再見積り・支払いの RPC（2 + 2 + 3）が quote 10／分・purchase 10／分の飽和で 80 になるため（`docs/dynamic-gas-fee-design.md` §8.2）。
  perAddressPerMinute: 100,
  perAddressConcurrent: 4,
  ledgerRetentionDays: 7,
});

export interface DynamicConfig {
  /** 既定は無効。**設定ファイルでだけ**有効にできる（env・呼び出し側の入力からは変わらない）。 */
  readonly enabled: boolean;
  readonly profiles: Readonly<Record<string, DynamicProfile>>;
  /** 静的 route とは別に数える通算の上限。 */
  readonly budget: BudgetLimits;
  readonly limits: DynamicLimits;
  /** 動的 URL の宛先にできないホスト名（サブドメインを含む）。 */
  readonly denyHosts: readonly string[];
}

/**
 * 秘匿購入（`docs/zktls-router-design.md` §9、要件 FR-Z12・FR-Z13・FR-Z24）。**省略時は機能そのものが無い**（口は 404 `private_disabled`）。
 * trust は設定にない（`mozilla` 固定。試験 trust はテスト能力の注入だけ）。
 */
export interface PrivateConfig {
  readonly deliveryBin: string;
  readonly deliveryBinSha256: string;
  readonly srsPath: string;
  readonly srsSha256: string;
  /** 秘匿購入を許す動的プロファイル ID の allowlist（受信 x402 Base Sepolia、送信 x402 EVM か MPP Tempo）。 */
  readonly profiles: readonly string[];
  /** `127.0.0.1:0` 固定（loopback 以外は起動しない）。 */
  readonly verifierListen: string;
  readonly sessionTimeoutMs: number;
  readonly attestTimeoutMs: number;
  readonly verifyTimeoutMs: number;
  readonly minCredentialLifetimeMs: { readonly x402: number; readonly mpp: number };
  readonly minSessionRemainingMs: number;
  readonly workDir: string;
  readonly retentionMs: number;
  /**
   * SubEtha V2 burn-sale 受信（`sourceRail: "subetha"`）の秘匿 quote の承認期限（`docs/zktls-router-burn-sale-hardening.md` FR-H1）。
   * 期限は `min(issuedAt + これ, challenge の expiresAt)`。ほかの quote は `router.approvalTtlMs` のまま。
   */
  readonly burnSaleApprovalTtlMs: number;
  readonly maxConcurrentSessions: number;
  readonly maxConcurrentVerifications: number;
  readonly maxQueuedVerifications: number;
  readonly maxIntentBytes: number;
  readonly maxBundleBytes: number;
  readonly maxRecordBytes: number;
  readonly maxChildOutputBytes: number;
  readonly maxRetainedBytes: number;
  readonly maxRetainedPurchases: number;
  /**
   * MPC 型にするプロファイル（`profiles` の部分集合。`docs/zktls-router-proxy-requirements.md` FR-X01）。**設定に書かれたときだけ**解析結果に載る
   * （省略時の解析結果は本増分の前と同じ）。載らないプロファイルの型は `tlsModeOf` が決める。承認の指紋には入れない（MPC 型の指紋を今と同じに保つ。設計 §2）。
   */
  readonly mpcProfiles?: readonly string[];
}

export const DEFAULT_PRIVATE_CONFIG = Object.freeze({
  verifierListen: "127.0.0.1:0",
  sessionTimeoutMs: 180_000,
  attestTimeoutMs: 600_000,
  verifyTimeoutMs: 60_000,
  minCredentialLifetimeMs: Object.freeze({ x402: 40_000, mpp: 12_000 }),
  minSessionRemainingMs: 5_000,
  workDir: "runtime/private",
  retentionMs: 3_600_000,
  burnSaleApprovalTtlMs: 1_200_000,
  maxConcurrentSessions: 2,
  maxConcurrentVerifications: 1,
  maxQueuedVerifications: 4,
  maxIntentBytes: 2048,
  maxBundleBytes: 262_144,
  maxRecordBytes: 65_536,
  maxChildOutputBytes: 65_536,
  maxRetainedBytes: 67_108_864,
  maxRetainedPurchases: 256,
});

/**
 * 秘匿購入の**承認の権威**（設計 §3.1 7）: allowlist・trust・バイナリと SRS の指紋・方針・上限。動的の権威（`dynamicAuthoritativeTermsOf`）と合成して
 * `routeFingerprint` に入れる。変われば（profiles からの除外を含む）既存の quote は `quote_changed` で止まる。
 */
/**
 * プロファイルの TLS の型（`docs/zktls-router-proxy-design.md` §2、要件 FR-X01。owner の判断 2026-10-26: 既定は proxy 型）。
 * `mpcProfiles` に載るものが `"mpc"`、それ以外（`mpcProfiles` の省略を含む）が `"proxy"`。
 */
export function tlsModeOf(config: PrivateConfig, profileId: string): "mpc" | "proxy" {
  return (config.mpcProfiles ?? []).includes(profileId) ? "mpc" : "proxy";
}

export function privateAuthoritativeTermsOf(config: PrivateConfig, profileId: string, rail: "x402" | "mpp", trust: "mozilla" | "lab-fixture-ca"): unknown {
  const base = {
    private: true,
    allowlisted: config.profiles.includes(profileId),
    trust,
    deliveryBinSha256: config.deliveryBinSha256,
    srsSha256: config.srsSha256,
    policy: { minCredentialLifetimeMs: config.minCredentialLifetimeMs[rail], sessionTimeoutMs: config.sessionTimeoutMs, attestTimeoutMs: config.attestTimeoutMs, retentionMs: config.retentionMs },
    limits: { maxIntentBytes: config.maxIntentBytes, maxBundleBytes: config.maxBundleBytes, maxRecordBytes: config.maxRecordBytes },
  };
  // MPC 型は今と同じオブジェクト（キーも順序も同じ）。proxy 型だけ末尾に型と中継の上限を足す（要件 FR-X03、設計 §2）。
  if (tlsModeOf(config, profileId) !== "proxy") return base;
  return { ...base, tlsMode: "proxy", proxyRelay: { maxSentBytes: PROXY_RELAY_LIMITS.maxSentBytes, maxRecvBytes: PROXY_RELAY_LIMITS.maxRecvBytes } };
}

/**
 * 上流用の支払いの署名を返す購入（credential handover）のプロファイル（`docs/credential-handover-design.md` §2、要件 FR-H3）。
 * 動的プロファイルと同じ形の検査を通すが、**型も名前空間の置き場も別**（`dynamic.profiles` には入らない。`DynamicProfile.sourceRail` は変えない）。
 * 送信は x402 の EVM（`rail: "x402"`）か、MPP の Tempo Moderato（`rail: "mpp"`。`docs/handover-mpp-upstream-design.md` §2）。`par` は固定値。
 */
interface HandoverProfileBase {
  /** 設定の `id`。`routeId`・動的プロファイルと同じ文字種・同じ名前空間（重複したら起動しない）。 */
  readonly profileId: string;
  /**
   * 入口の名前（`docs/handover-mpp-upstream-design.md` §1b・§2）。プロファイルの間で一意。設定で省けば `pay` と同じ（`rail: "mpp"` では必須）。
   * x402 のプロファイルの指紋には入れない（今の注文の指紋を変えない）。
   */
  readonly entry: string;
  /** 買い手が払う資産。同じ `pay`・受信 rail・上流の方式のプロファイルは 1 つまで。 */
  readonly pay: "usdc" | "zusdc";
  /** 受信レール。`usdc` は `x402`、`zusdc` は `subetha-exact`。 */
  readonly sourceRail: "x402" | "subetha-exact";
  /** 受信条件。`payTo` は `usdc` だけ（この口に専用の受取先）。`zusdc` の受取先は注文ごとに facilitator が決める。 */
  readonly source: {
    readonly network: string;
    readonly asset: string;
    readonly decimals: number;
    readonly payTo?: string;
  };
  /** 受信資産と送信資産は 1:1（換算は無い。桁も同じ）。 */
  readonly par: true;
  /** 上流額の上限（送信資産の base units）。 */
  readonly maxUpstreamAmount: string;
  /** 手数料規則（受信資産の base units）。`max(min, flat + ceil(額 × bps / 10000))`。 */
  readonly fee: { readonly flat: string; readonly bps: number; readonly min: string };
}

/** 上流が x402（EVM の `exact`）のプロファイル（今の形 + `entry`）。 */
export interface HandoverX402Profile extends HandoverProfileBase {
  readonly rail: "x402";
  readonly destination: {
    readonly scheme: string;
    readonly network: string;
    readonly asset: string;
    readonly decimals: number;
    /** EIP-712 domain の権威（上流の offer ではなくここ）。 */
    readonly tokenDomain: { readonly name: string; readonly version: string };
  };
}

/** この口の MPP の上流の network（Tempo Moderato だけ。mainnet は設定で拒む）。 */
export const HANDOVER_TEMPO_NETWORK = "eip155:42431";
/** Tempo mainnet（この口では拒む。メッセージで名指しする）。 */
export const HANDOVER_TEMPO_MAINNET_NETWORK = "eip155:4217";
export const HANDOVER_TEMPO_SCHEME = "tempo/charge";

/** 上流が MPP（Tempo Moderato の `tempo/charge`）のプロファイル（`docs/handover-mpp-upstream-design.md` §2）。 */
export interface HandoverMppProfile extends HandoverProfileBase {
  readonly rail: "mpp";
  readonly destination: {
    readonly scheme: typeof HANDOVER_TEMPO_SCHEME;
    readonly network: typeof HANDOVER_TEMPO_NETWORK;
    readonly asset: string;
    readonly decimals: number;
    /** `asset` と同じ（大文字小文字は問わない）。 */
    readonly feeAsset: string;
    readonly maxFee: string;
    readonly feeMargin: number;
  };
}

export type HandoverProfile = HandoverX402Profile | HandoverMppProfile;

/** `handover.tempo`（`rail: "mpp"` のプロファイルがあるとき必須、無いとき禁止。設計 §2）。 */
export interface HandoverTempoConfig {
  readonly credentialLifetimeSeconds: number;
  readonly minCredentialLifetimeMs: number;
  readonly blockSkewToleranceSeconds: number;
  readonly validityMarginSeconds: number;
  readonly maxCredentialBytes: number;
}

/** `handover.tempo` の既定と範囲（両端を含む）。`minCredentialLifetimeMs` の上限は `credentialLifetimeSeconds × 1000`。 */
export const HANDOVER_TEMPO_DEFAULTS: HandoverTempoConfig = Object.freeze({
  credentialLifetimeSeconds: 240,
  minCredentialLifetimeMs: 120_000,
  blockSkewToleranceSeconds: 30,
  validityMarginSeconds: 15,
  maxCredentialBytes: 6144,
});
export const HANDOVER_TEMPO_RANGES = Object.freeze({
  credentialLifetimeSeconds: [30, 285],
  minCredentialLifetimeMs: [10_000, undefined],
  blockSkewToleranceSeconds: [1, 60],
  validityMarginSeconds: [5, 120],
  maxCredentialBytes: [2048, 8192],
} as const);
/** `credentialLifetimeSeconds + validityMarginSeconds` の上限（チェーンの上限 = ブロックの時刻から 300 秒）。 */
export const HANDOVER_TEMPO_MAX_LIFETIME_PLUS_MARGIN_SECONDS = 300;

/** この口の門の上限（設計 §4.3）。動的の門と同じ欄に、未決済の昇格の上限（直近 24 時間。設計 §5.1 の 4）を足す。 */
export interface HandoverLimits extends DynamicLimits {
  readonly maxUnsettledPromotionsPerDay: number;
}

/** `router.handover`（設計 §2）。**省略時は機能そのものが無い。** `router.dynamic`・`router.private` が無くても単独で有効にできる。 */
export interface HandoverConfig {
  readonly profiles: readonly HandoverProfile[];
  /** この口だけの通算の上限（静的・動的とは別に数える）。 */
  readonly budget: BudgetLimits;
  readonly limits: HandoverLimits;
  /** Router が credential を受ける期間（秒。`acceptBy = 発行 + これ`）。 */
  readonly acceptSeconds: number;
  /** `issueBy = acceptBy + これ`（上流用の署名を作ってよい上限）。 */
  readonly issueGraceMs: number;
  /** 上流用の署名に残っているべき寿命の下限。 */
  readonly minCredentialLifetimeMs: number;
  /** 署名の値の私的な保管の場所（設計 §6）。指紋には入れない。 */
  readonly vaultDir: string;
  readonly maxStoredCredentials: number;
  readonly maxStoredBytes: number;
  /** MPP（Tempo）の上流の署名の条件。`rail: "mpp"` のプロファイルがあるときだけある。 */
  readonly tempo?: HandoverTempoConfig;
  /**
   * 承認した上流の一覧（`docs/mainnet-public-i1-design.md` §4、タスク P-T7）。mainnet の形では必須、testnet の設定には無い（欄そのものが無い:
   * 解析結果・指紋の bytes は今と同じ）。`parseHandoverUpstreams` が作った封の済んだ値だけ（深く凍っている。core は封の無い値を受けない）。
   */
  readonly upstreams?: HandoverUpstreams;
}

/* ──────────────────────────────────────────────────────────────────────────────
 * 承認した上流の一覧（設計 §4、タスク P-T7）。正規化は 1 つの関数（`upstreamResourceOf`）、照合は 1 つの関数（`upstreamApproved`）。
 * 設定の読み取り・注文の作成・決済の前の読み直し・発行の前の読み直し・鍵を呼ぶ直前の最後の守りが、同じこの 2 つを使う。
 * ────────────────────────────────────────────────────────────────────────────── */

/** 一覧の 1 行（正規化の後の形）。`path` は `/` で始まり、`/` だけの時を除いて `/` で終わらない。`payTo` は小文字・重複なし・並べた順。 */
export interface HandoverUpstreamEntry {
  readonly profile: string;
  readonly origin: string;
  readonly path: string;
  readonly payTo: readonly string[];
}

/** 封の済んだ一覧。`digest` は正準の直列化の sha256（`sha256:<hex>`）で、注文の指紋（`termsFingerprint`）に入る。 */
export interface HandoverUpstreams {
  readonly entries: readonly HandoverUpstreamEntry[];
  readonly digest: string;
}

/** 正規化の結果（照合はこの形だけで行う）。 */
export interface UpstreamResource {
  readonly origin: string;
  readonly path: string;
}

const UPSTREAM_ENTRY_KEYS: readonly string[] = Object.freeze(["profile", "origin", "path", "payTo"]);
const UPSTREAM_PAY_TO_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const UPSTREAM_ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
/** 符号化された区切り（`/`・`\`）・点・`%` そのもの（二重の符号化）。path にあれば拒む（大文字小文字を問わない）。 */
const UPSTREAM_ENCODED_SEPARATOR = /%(2f|5c|2e|25)/i;
/** `parseHandoverUpstreams` が作った一覧だけを受けるための封（core は、ここに無い値を一覧として使わない）。 */
const SEALED_UPSTREAMS = new WeakSet<object>();

/**
 * 正規化（**唯一の関数**）: 実際に送る URL の文字列を、照合の形（origin と path）にする。canonical にできない入力は全て `undefined`（拒む）。
 * - 標準の解析（`parseUpstreamUrl`）を通る: https、userinfo なし、fragment なし（空の `#` も）、port の明示なし（既定の port も）、IP の表記なし
 *   （IPv4・IPv6・10 進・16 進）、末尾の点なし、**解析した結果が入力と 1 字も違わない**（host の大文字、点の区切り、`\`、Unicode の host、空白は拒む）。
 * - path: 符号化された `/`・`\`・`.` と `%25`（二重の符号化）を拒む。空の区切り（`//`）を拒む。query は照合に使わない（設計 §4）。
 */
export function upstreamResourceOf(url: unknown): UpstreamResource | undefined {
  const parsed = parseUpstreamUrl(url, { denyHosts: [] });
  if (!parsed.ok) return undefined;
  const resolved = new URL(parsed.url);
  const pathname = resolved.pathname;
  // https の URL の pathname は必ず `/` で始まる（標準の解析）。
  if (UPSTREAM_ENCODED_SEPARATOR.test(pathname) || pathname.includes("//")) return undefined;
  return { origin: resolved.origin, path: pathname };
}

/** 区切り（`/`）の単位の前方一致。`/` は全て、`/v1` は `/v1` と `/v1/…`（`/v1x` は外）。 */
function upstreamPathCovers(prefix: string, path: string): boolean {
  return prefix === "/" || path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * 照合（**唯一の関数**）: `url`（実際に送る文字列）が、プロファイル `profileId` の一覧の行の origin と path に入るか。欄 `payTo` があれば（値が
 * `undefined` でも）、その行の受取先にも入ること（大文字小文字を問わない。文字列でない・形の違う値は入らない）。比べるのは正規化の後の形だけ。
 * 正規化できない URL は入らない（fail closed）。
 */
export function upstreamApproved(upstreams: HandoverUpstreams, request: { readonly profileId: string; readonly url: unknown; readonly payTo?: unknown }): boolean {
  const resource = upstreamResourceOf(request.url);
  if (resource === undefined) return false;
  const checksPayTo = Object.hasOwn(request, "payTo");
  const payTo = request.payTo;
  // 一覧の受取先は正規の形（小文字の 0x の 40 桁）だけなので、小文字にした値の完全一致で形の違う値も外れる。
  if (checksPayTo && typeof payTo !== "string") return false;
  return upstreams.entries.some(
    (entry) =>
      entry.profile === request.profileId &&
      entry.origin === resource.origin &&
      upstreamPathCovers(entry.path, resource.path) &&
      (!checksPayTo || entry.payTo.includes((payTo as string).toLowerCase())),
  );
}

/** 封の済んだ一覧か（`parseHandoverUpstreams` が作ったものそのもの）。 */
export function isSealedHandoverUpstreams(value: unknown): value is HandoverUpstreams {
  return typeof value === "object" && value !== null && SEALED_UPSTREAMS.has(value);
}

/**
 * `handover.upstreams`（設計 §4）を読む: `[{ profile, origin, path?, payTo: [...] }]`。空の一覧は拒む。各行の origin と path は、つないだ URL を
 * 照合と同じ正規化（`upstreamResourceOf`）に通し、書かれた綴りがその結果と 1 字も違わないこと（origin に path・末尾の `/`・port を持たない。path は
 * `/` で始まり、`/` だけの時を除いて `/` で終わらず、`%` を含まない）。受取先は 0x の 40 桁、0 でない、行の中で重複なし（大文字小文字を問わない）、
 * `reservedPayTo`（この口の受取先など）と違う。同じ（profile・origin・path）の行は 1 つまで。
 * 結果は深く凍らせ、正準の直列化の digest を 1 度だけ計算し、封をする（起動の後に変わらない）。誤りの文に値は出さない。
 */
export function parseHandoverUpstreams(raw: unknown, profiles: readonly Pick<HandoverProfile, "profileId">[], reservedPayTo: readonly string[] = []): HandoverUpstreams {
  const at = "handover.upstreams";
  if (!Array.isArray(raw) || raw.length === 0) throw new ConfigError(`${at} must be a non-empty array`);
  const reserved = new Set(reservedPayTo.map((address) => address.toLowerCase()));
  const entries: HandoverUpstreamEntry[] = raw.map((value: unknown, index: number): HandoverUpstreamEntry => {
    const here = `${at}[${index}]`;
    if (!isRecord(value)) throw new ConfigError(`${here} must be an object`);
    for (const key of Object.keys(value)) {
      if (!UPSTREAM_ENTRY_KEYS.includes(key)) throw new ConfigError(`${here}.${key} is not a known field`);
    }
    const profile = value["profile"];
    if (typeof profile !== "string" || !profiles.some((candidate) => candidate.profileId === profile)) {
      throw new ConfigError(`${here}.profile must name a handover profile`);
    }
    const origin = value["origin"];
    const rawPath = value["path"] === undefined ? "/" : value["path"];
    if (typeof origin !== "string" || typeof rawPath !== "string") throw new ConfigError(`${here}.origin and path must be strings`);
    if (rawPath.includes("%") || (rawPath !== "/" && rawPath.endsWith("/"))) {
      throw new ConfigError(`${here}.path must be a canonical path without percent-encoding or a trailing slash`);
    }
    // つないだ文字列が標準の解析で 1 字も変わらず（`parseUpstreamUrl`）、正規化の origin と path が、それぞれ書かれたとおりであること。
    // origin の一致は省けない: origin に query を書くと、つないだ path が query に吸われ（`https://h/?q=1` + `/`）、path だけは一致してしまう。
    const resource = upstreamResourceOf(`${origin}${rawPath}`);
    if (resource === undefined || resource.origin !== origin || resource.path !== rawPath) {
      throw new ConfigError(`${here}: origin must be a canonical https origin (lowercase host, no port, path, userinfo, IP literal or trailing dot) and path a canonical path`);
    }
    const payToRaw = value["payTo"];
    if (!Array.isArray(payToRaw) || payToRaw.length === 0) throw new ConfigError(`${here}.payTo must be a non-empty array of addresses`);
    const payTo = payToRaw.map((address: unknown) => {
      if (typeof address !== "string" || !UPSTREAM_PAY_TO_PATTERN.test(address) || address.toLowerCase() === UPSTREAM_ZERO_ADDRESS) {
        throw new ConfigError(`${here}.payTo must hold 0x-prefixed 20-byte addresses other than zero`);
      }
      const lower = address.toLowerCase();
      if (reserved.has(lower)) throw new ConfigError(`${here}.payTo must not be a recipient or signer of this Router`);
      return lower;
    });
    if (new Set(payTo).size !== payTo.length) throw new ConfigError(`${here}.payTo repeats an address`);
    return { profile, origin: resource.origin, path: resource.path, payTo: payTo.sort() };
  });
  const keyOf = (entry: HandoverUpstreamEntry): string => `${entry.profile}\u0000${entry.origin}\u0000${entry.path}`;
  entries.sort((a, b) => (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0));
  entries.forEach((entry, index) => {
    if (index > 0 && keyOf(entries[index - 1]!) === keyOf(entry)) throw new ConfigError(`${at} repeats a profile, origin and path`);
  });
  // 正準の直列化: 版・行（並べた順）・各行の欄は決まった順。`JSON.stringify` は作った object の欄の順のまま出す。
  const canonical = JSON.stringify({ v: 1, entries: entries.map((entry) => ({ profile: entry.profile, origin: entry.origin, path: entry.path, payTo: entry.payTo })) });
  const digest = `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
  const sealed: HandoverUpstreams = Object.freeze({ entries: Object.freeze(entries.map((entry) => Object.freeze({ ...entry, payTo: Object.freeze([...entry.payTo]) }))), digest });
  SEALED_UPSTREAMS.add(sealed);
  return sealed;
}

/** `handover.acceptSeconds` の上限（受信 offer の有効期間の env と同じ 3600）。 */
export const HANDOVER_ACCEPT_SECONDS_MAX = 3600;
/** 保管の枠の上限（件数と bytes）。 */
export const HANDOVER_MAX_STORED_CREDENTIALS_LIMIT = 100_000;
export const HANDOVER_MAX_STORED_BYTES_LIMIT = 1_073_741_824;

/** この口の USDC の受信（kind `x402`）の wire の `maxTimeoutSeconds`。合成（`src/main.ts`）と時間の検査が同じ 1 つの値を使う。 */
export const HANDOVER_WIRE_TIMEOUT_SECONDS = 120;

/**
 * 印のある journal の配備（mainnet の形）の、Router の中の段の時間（ms。`docs/mainnet-public-i1-design.md` §3）。設定には持たない固定の値で、
 * 起動の検査（`mainnetTimingProblemOf`）と、動いている間の各境の検査（`src/core/handover.ts`）が、同じこの値を使う。
 * - `journalWriteMs`: 行 1 つの書き込み（行 → fsync → 控え）。`upstreamReadMs`: 上流の読み直し 1 回。`verifyMs`: verify の待ち。
 * - `anchorReadMs`: anchor の読み取り 1 回。`settleWaitMs`: settle の待ち（Router の側の期限）。
 * - `facilitatorDeadlineMs` と `transportMarginMs`: facilitator の側の期限と通信の余裕（足して `settleWaitMs` 以下）。
 * - `issueWriteReserveMs`: 発行の行の書き込みの取り置き。`signReserveMs`: 署名の段（記録の書き込み → 鍵）の取り置き。`marginMs`: 各関係の余裕。
 * - `clockSkewToleranceMs`: 壁の時計と単調な時計の差の許容（進み・戻りとも）。越えたら新しい決済を始めない（解くのは再起動）。
 */
export interface MainnetStageTiming {
  readonly journalWriteMs: number;
  readonly upstreamReadMs: number;
  readonly verifyMs: number;
  readonly anchorReadMs: number;
  readonly settleWaitMs: number;
  readonly facilitatorDeadlineMs: number;
  readonly transportMarginMs: number;
  readonly issueWriteReserveMs: number;
  readonly signReserveMs: number;
  readonly marginMs: number;
  readonly clockSkewToleranceMs: number;
}

export const MAINNET_STAGE_TIMING: MainnetStageTiming = Object.freeze({
  journalWriteMs: 2_000,
  upstreamReadMs: 10_000,
  verifyMs: 10_000,
  anchorReadMs: 5_000,
  settleWaitMs: 20_000,
  facilitatorDeadlineMs: 15_000,
  transportMarginMs: 2_000,
  issueWriteReserveMs: 2_000,
  signReserveMs: 5_000,
  marginMs: 2_000,
  clockSkewToleranceMs: 5_000,
});

/** 決済の前の仕事（§3）: 束縛と pending の書き込み + 読み直し + verify + 予算の予約の書き込み + anchor の読み取り。 */
export function preSettleWorkMsOf(stage: MainnetStageTiming): number {
  return 2 * stage.journalWriteMs + stage.upstreamReadMs + stage.verifyMs + stage.journalWriteMs + stage.anchorReadMs;
}

/** `source_settled` を書いてから鍵までの取り置き（§3 の「`source_settled` を書く」）: 読み直し + 発行の書き込み + 署名。 */
export function issueReserveMsOf(stage: MainnetStageTiming): number {
  return stage.upstreamReadMs + stage.issueWriteReserveMs + stage.signReserveMs;
}

/** 時間の検査の入力（起動時）。 */
export interface MainnetTimingInputs {
  readonly acceptSeconds: number;
  readonly issueGraceMs: number;
  readonly maxTimeoutSeconds: number;
  readonly budgetMs: number;
  readonly searchReserveMs: number;
  /** 買い手に示す待ち時間（設定 `router.timing.buyerWaitMs`）。 */
  readonly buyerWaitMs: number;
  /** proxy の待ち（`DEFAULT_X402_PROXY_LIMITS.upstreamTimeoutMs`）。 */
  readonly proxyWaitMs: number;
  /** 子プロセスの drain（`DRAIN_TIMEOUT_MS`）。 */
  readonly drainMs: number;
  readonly stage: MainnetStageTiming;
}

/** 破れた関係の固定の名前（起動しない理由。値は出さない）。 */
export type MainnetTimingProblem = "g0_accept_window" | "g1_before_settle" | "g2_settle_to_issue" | "g2_search_reserve" | "g3_end_to_end" | "facilitator_deadline";

/**
 * 起動時に検査する時間の関係（`docs/mainnet-public-i1-design.md` §3 の G0〜G3 と facilitator の期限）。純粋関数。最初に破れた関係の名前、全て満たせば `undefined`。
 * - G0: `acceptSeconds × 1000 ≥ 決済の前の仕事 + 余裕`
 * - G1: `maxTimeoutSeconds × 1000 ≥ 決済の前の仕事 + settle + 余裕`
 * - G2: `settle + budgetMs + 読み直し + 発行の書き込みの取り置き + 署名の取り置き ≤ issueGraceMs`、`searchReserveMs < budgetMs`
 * - G3: `決済の前の仕事 + G2 の左辺 + 余裕 ≤ 買い手に示す待ち時間 ≤ proxy の待ち ≤ drain`
 * - facilitator: `facilitator の期限 + 通信の余裕 ≤ settle の待ち`
 */
export function mainnetTimingProblemOf(input: MainnetTimingInputs): MainnetTimingProblem | undefined {
  const s = input.stage;
  const values = [input.acceptSeconds, input.issueGraceMs, input.maxTimeoutSeconds, input.budgetMs, input.searchReserveMs, input.buyerWaitMs, input.proxyWaitMs, input.drainMs, ...Object.values(s)];
  // 形の崩れた値は、どの関係も満たさないものとして最初の関係で止める（比較が NaN で通らないように）。
  if (!values.every((value) => typeof value === "number" && Number.isSafeInteger(value) && value > 0)) return "g0_accept_window";
  const preSettle = preSettleWorkMsOf(s);
  const g2Left = s.settleWaitMs + input.budgetMs + s.upstreamReadMs + s.issueWriteReserveMs + s.signReserveMs;
  if (!(input.acceptSeconds * 1000 >= preSettle + s.marginMs)) return "g0_accept_window";
  if (!(input.maxTimeoutSeconds * 1000 >= preSettle + s.settleWaitMs + s.marginMs)) return "g1_before_settle";
  if (!(g2Left <= input.issueGraceMs)) return "g2_settle_to_issue";
  if (!(input.searchReserveMs < input.budgetMs)) return "g2_search_reserve";
  if (!(preSettle + g2Left + s.marginMs <= input.buyerWaitMs && input.buyerWaitMs <= input.proxyWaitMs && input.proxyWaitMs <= input.drainMs)) return "g3_end_to_end";
  if (!(s.facilitatorDeadlineMs + s.transportMarginMs <= s.settleWaitMs)) return "facilitator_deadline";
  return undefined;
}

/**
 * 今の入口（`pay` で引く）のプロファイル: 上流が x402 で、`pay` が一致し、`entry` も `pay` と同じもの（今の設定では今と同じ結果）。
 * `entry` だけで引くと、`pay: "zusdc", entry: "usdc"` のプロファイルが `/usdc` から zUSDC の注文を作ってしまう（レビュー R-a 1）。
 * 入口の名前で引くのは `handoverProfileByEntryOf`。
 */
export function handoverProfileOf(handover: HandoverConfig, pay: string): HandoverX402Profile | undefined {
  return handover.profiles.find((profile): profile is HandoverX402Profile => profile.rail === "x402" && profile.pay === pay && profile.entry === pay);
}

/** 入口の名前（`entry`、一意）でプロファイルを引く。 */
export function handoverProfileByEntryOf(handover: HandoverConfig, entry: string): HandoverProfile | undefined {
  return handover.profiles.find((profile) => profile.entry === entry);
}

/**
 * この口の**支払いの権威**（設計 §2 の指紋、要件 FR-H8）: プロファイルの全体 + 3 つの期限。注文に写し、購入の各段で照合する。
 * 保管の場所と枠・門の上限・予算は支払いの条件ではないので含めない。
 * x402 のプロファイルは今と 1 バイトも同じ（`entry`・`tempo` を入れない）。MPP のプロファイルは `entry` と `handover.tempo` の全体を足す（設計 §2）。
 */
export function handoverAuthoritativeTermsOf(profile: HandoverProfile, handover: HandoverConfig): unknown {
  if (profile.rail === "mpp") {
    const tempo = handover.tempo;
    if (tempo === undefined) throw new ConfigError(`handover.tempo is required when a profile has rail "mpp" (${profile.profileId})`);
    return {
      handover: true,
      profileId: profile.profileId,
      entry: profile.entry,
      pay: profile.pay,
      sourceRail: profile.sourceRail,
      source: { network: profile.source.network, asset: profile.source.asset, decimals: profile.source.decimals, payTo: profile.source.payTo },
      rail: profile.rail,
      destination: {
        scheme: profile.destination.scheme,
        network: profile.destination.network,
        asset: profile.destination.asset,
        decimals: profile.destination.decimals,
        feeAsset: profile.destination.feeAsset,
        maxFee: profile.destination.maxFee,
        feeMargin: profile.destination.feeMargin,
      },
      par: profile.par,
      maxUpstreamAmount: profile.maxUpstreamAmount,
      fee: { flat: profile.fee.flat, bps: profile.fee.bps, min: profile.fee.min },
      acceptSeconds: handover.acceptSeconds,
      issueGraceMs: handover.issueGraceMs,
      minCredentialLifetimeMs: handover.minCredentialLifetimeMs,
      tempo: {
        credentialLifetimeSeconds: tempo.credentialLifetimeSeconds,
        minCredentialLifetimeMs: tempo.minCredentialLifetimeMs,
        blockSkewToleranceSeconds: tempo.blockSkewToleranceSeconds,
        validityMarginSeconds: tempo.validityMarginSeconds,
        maxCredentialBytes: tempo.maxCredentialBytes,
      },
      ...upstreamsTermsOf(handover),
    };
  }
  return {
    handover: true,
    profileId: profile.profileId,
    pay: profile.pay,
    sourceRail: profile.sourceRail,
    source: { network: profile.source.network, asset: profile.source.asset, decimals: profile.source.decimals, payTo: profile.source.payTo },
    rail: profile.rail,
    destination: {
      scheme: profile.destination.scheme,
      network: profile.destination.network,
      asset: profile.destination.asset,
      decimals: profile.destination.decimals,
      tokenDomain: { name: profile.destination.tokenDomain.name, version: profile.destination.tokenDomain.version },
    },
    par: profile.par,
    maxUpstreamAmount: profile.maxUpstreamAmount,
    fee: { flat: profile.fee.flat, bps: profile.fee.bps, min: profile.fee.min },
    acceptSeconds: handover.acceptSeconds,
    issueGraceMs: handover.issueGraceMs,
    minCredentialLifetimeMs: handover.minCredentialLifetimeMs,
    ...upstreamsTermsOf(handover),
  };
}

/**
 * 承認した上流の一覧の digest（設計 §4、タスク P-T7）。**一覧がある時だけ**欄を足す（一覧の無い testnet の設定では欄が無く、指紋の bytes は今と同じ）。
 * 一覧が変われば指紋が変わり、古い未払いの注文は購入の照合（`quote_changed`）で断られる。
 */
function upstreamsTermsOf(handover: HandoverConfig): { readonly upstreams?: string } {
  return handover.upstreams === undefined ? {} : { upstreams: handover.upstreams.digest };
}

/**
 * USDC の受取先がこの口に専用か（設計 §2）: `others`（同じ network・資産を受けるほかの口の受取先、Router の送信鍵のアドレス、journal の履歴など。
 * 呼び出し側が集める）のどれとも違えば `true`。比較は大文字小文字を区別しない。
 */
export function isHandoverRecipientDedicated(payTo: string, others: readonly (string | undefined)[]): boolean {
  const own = payTo.toLowerCase();
  return !others.some((other) => other !== undefined && other.toLowerCase() === own);
}

export interface RouterConfig {
  readonly routes: Readonly<Record<string, RouteConfig>>;
  readonly budget: BudgetLimits;
  readonly approvalTtlMs: number;
  /** 動的上流 URL。**省略時は機能そのものが無い。** */
  readonly dynamic?: DynamicConfig;
  /** 秘匿購入。**省略時は機能そのものが無い。** */
  readonly private?: PrivateConfig;
  /** 上流用の支払いの署名を返す購入。**省略時は機能そのものが無い。** */
  readonly handover?: HandoverConfig;
  /** 返金の方針（`docs/refund-design.md` §9）。**省略時は `policy: "none"`**（返金の行を受けず、運用者の口も立てない。記録と保留の検査は常に動く）。 */
  readonly refunds?: RefundsConfig;
}

export interface RefundsConfig {
  /** `none` = 返金しない配備（testnet の今の案内文）。`manual` = 上流に払っていない時だけ、運用者が手作業で返す。 */
  readonly policy: "none" | "manual";
  /** 返金用の連絡先（案内文に出す。`manual` の時は必須）。 */
  readonly contact?: string;
}

/**
 * プロファイルを引く。**`enabled` に関わらず解決できる**（無効化した後も、発行済みの quote と
 * journal の記録がどのプロファイルのものかを判定するため）。有効かどうかは呼び出し側が見る。
 */
export function resolveProfile(config: RouterConfig, profileId: string): DynamicProfile | undefined {
  const profiles = config.dynamic?.profiles;
  return profiles !== undefined && Object.hasOwn(profiles, profileId) ? profiles[profileId] : undefined;
}

/**
 * プロファイルの**支払いの権威**にあたる部分（静的 route の `authoritativeTermsOf` に対応）。
 * 「変わったら、変更前の quote で払ってはいけない」欄をすべて含める: プロファイルの全欄と `enabled`。
 * 頻度の上限・拒否ホスト・動的予算は支払いの条件ではないので含めない。
 */
/**
 * gas-indexed の手数料（quote ごとの見積り × `feeMargin` の cap。`docs/dynamic-gas-fee-design.md`）を使う送信か。
 * **Tempo（EVM）宛の MPP だけ**。Solana 宛の MPP は pull で Router が手数料を払わないので cap を持たない（`docs/mpp-solana-design.md` §1.4、FR-44 の明示の例外）。
 * 設定・動的 core・store・合成がこの 1 つの判定を共有する。
 */
export function usesGasIndexedFee(profile: Pick<DynamicProfile, "rail"> & { readonly destination: Pick<DynamicProfile["destination"], "network"> }): boolean {
  return profile.rail === "mpp" && networkFamilyOf(profile.destination.network) === "evm";
}

export function dynamicAuthoritativeTermsOf(dynamic: DynamicConfig, profile: DynamicProfile): unknown {
  return {
    dynamic: true,
    enabled: dynamic.enabled,
    profileId: profile.profileId,
    sourceRail: profile.sourceRail,
    source: { ...profile.source },
    rail: profile.rail,
    destination: {
      scheme: profile.destination.scheme,
      network: profile.destination.network,
      asset: profile.destination.asset,
      decimals: profile.destination.decimals,
      tokenDomain: profile.destination.tokenDomain,
      feeAsset: profile.destination.feeAsset,
      maxFee: profile.destination.maxFee,
      // Tempo 宛の MPP 送信だけ: 手数料の決め方（quote 時のガス代に連動）も支払いの条件。x402 送信・Solana 宛 MPP の直列化は変えない（発行済みの quote を無効にしない）。
      ...(usesGasIndexedFee(profile) ? { feeMargin: profile.destination.feeMargin } : {}),
    },
    // v2（2026-10-06）: priority 1 固定・`maxFeePerGas = ceil(2.4 × baseFee) + 1`・capPerGas への clamp（`docs/dynamic-gas-fee-design.md` §8）。
    ...(usesGasIndexedFee(profile) ? { pricingPolicy: "gas-indexed-v2" } : {}),
    par: profile.par,
    maxUpstreamAmount: profile.maxUpstreamAmount,
    fee: { ...profile.fee },
  };
}

export function resolveRoute(config: RouterConfig, routeId: string): RouteConfig | undefined {
  return Object.hasOwn(config.routes, routeId) ? config.routes[routeId] : undefined;
}

/**
 * `routeId` として許す形（パス安全）。`/`・`%`・`.` を含む値はパスの別名や
 * 正規化の差を作り得るので受け付けない。
 */
const ROUTE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/**
 * Router が実際に提供する唯一の購入パス。設定の `canonicalPath` はこれと一致していなければ
 * ならない（承認対象として提示したパスと、実際に購入が走るパスを同一にする）。
 */
export function canonicalPathOf(routeId: string): string {
  return `/v1/routes/${routeId}/resource`;
}

/** `routeId|GET|<canonical path>` を encodeURIComponent して `|` 連結した 1 本の束縛文字列。 */
export function routeBindingOf(route: RouteConfig): string {
  return [route.routeId, "GET", route.canonicalPath].map(encodeURIComponent).join("|");
}

/**
 * route 設定のうち**支払いの権威**にあたる部分だけを取り出す（設計 §9.2）。
 *
 * 含めるのは「変わったら、その quote で払ってはいけない」欄:
 * 宛先の scheme/network/asset/**payTo**、受信の金額・資産・network・payTo、両レール名。
 *
 * **含めないもの**:
 * - `canonicalPath` — `routeId` から導出される（`canonicalPathOf`）ので独立した情報を持たない
 * - `decimals` — 表示用。決済は base unit の `amount` で行う
 * - 上流 URL — 宛先条件の保護には不要（同一 offer なら受取先も額も同じ）。
 *   **「Provider 差し替えの検出」ではない**ことを設計 §8.4 に記録した
 *
 * `source.payTo` は SubEtha では存在しない。`stableJson` が **undefined の欄を除外**する
 * （`core/intent.ts`）ので、欄の有無で指紋がぶれることはない。
 */
export function authoritativeTermsOf(route: RouteConfig): unknown {
  return {
    destination: {
      scheme: route.destination.scheme,
      network: route.destination.network,
      asset: route.destination.asset,
      payTo: route.destination.payTo,
    },
    source: {
      amount: route.source.amount,
      asset: route.source.asset,
      network: route.source.network,
      payTo: route.source.payTo,
    },
    rail: route.rail,
    sourceRail: route.sourceRail,
    // 式の価格の条件（`docs/exact-pricing-design.md` §2）。式の route だけ（欄が無ければ直列化は今までと同じ）。
    ...(route.pricing === undefined ? {} : { pricing: pricingTermsOf(route.pricing) }),
  };
}

/* ------------------------------------------------------------------------- *
 * 起動時のランタイム構成（CLI が読む。秘密は env からのみ受け取り、出力しない）
 * ------------------------------------------------------------------------- */

/**
 * adapter の解決方式。`real` が**既定**で、合成レールは `synthetic` を
 * 明示したときだけ選ばれる（未設定時に synthetic へ落とさない）。
 */
export type AdapterMode = "real" | "synthetic";

/** 合成レールの接続先。いずれも loopback に限る（無課金 fixture 用）。 */
export interface SyntheticRailsConfig {
  readonly facilitatorUrl: string;
  /** `routeId` → 上流 canonical URL。**公開応答には出さない。** */
  readonly upstreams: Readonly<Record<string, string>>;
  /**
   * 合成専用の試験用シーム。指定すると R3 の応答バイトを出す**直前**で停止し、
   * このパスに到達の合図を書く（応答前クラッシュの再現用）。`synthetic` セクション
   * にしか書けないので、既定の `real` 構成では**読まれることすらない**。
   */
  readonly crashBarrierPath?: string;
}

export interface HttpConfig {
  readonly host: string;
  readonly port: number;
  /** canonical URL の基点。リクエストの `Host` からは導かない。 */
  readonly canonicalBaseUrl: string;
  /**
   * 標準の x402 クライアント用の入口を買い手に示すときの基点（env `ROUTER_X402_ENTRY_BASE_URL`。任意。`docs/hosted-exact-enable-design.md` §4）。
   * 一覧の `x402Url` と 402 の `resource.url` に使う。無ければ `canonicalBaseUrl`。
   */
  readonly x402EntryBaseUrl?: string;
  /**
   * The port of the facts-only listener for the witness gateway (env `ROUTER_PRIVATE_FACTS_PORT`; `docs/witness-facts.md` §3),
   * always bound to 127.0.0.1. Absent (unset or empty) = no such listener. Must be 1..65535 and differ from the main port.
   */
  readonly privateFactsPort?: number;
  /**
   * 返金の運用者の口の port（env `ROUTER_REFUND_OPERATOR_PORT`。`docs/refund-design.md` §7.1）。常に 127.0.0.1。無指定（未設定・空）なら立てない。
   * 立つのは `router.refunds.policy` が `manual` で、env `ROUTER_REFUND_OPERATOR_TOKEN`（32 バイト以上）がある時だけ。
   */
  readonly refundOperatorPort?: number;
}

/**
 * 実レールの接続先（設計 §4.1 / §4.2）。**値の差し替えだけで実 facilitator・実上流へ届く**
 * 形にし、コード側に URL・資産を埋め込まない。署名能力はここではなく注入で渡す。
 */
export interface X402InboundFacilitator {
  readonly kind: X402FacilitatorKind;
  readonly url: string;
}

/** 既存の env `ROUTER_X402_INBOUND_FACILITATOR_URL` が担当する network。 */
export const LEGACY_X402_INBOUND_NETWORK = "eip155:84532";

export interface RealRailsConfig {
  /** 実 SubEtha facilitator の base URL（設定 1 本だけ）。 */
  readonly subethaFacilitatorUrl: string;
  /** `routeId` → 上流 canonical URL（クエリ無しの GET 1 本）。公開応答には出さない。 */
  readonly upstreams: Readonly<Record<string, string>>;
  /**
   * x402 **受信**レグの facilitator（`ROUTER_X402_INBOUND_FACILITATOR_URL`）。
   * SubEtha 受信の facilitator とは**別のキー**（専用名を流用しない）。
   * `sourceRail: "x402"` の route があるときだけ必須。
   */
  readonly x402InboundFacilitatorUrl?: string;
  /**
   * x402 受信の facilitator を **network ごと**に（設定ファイル `x402.inboundFacilitators`。multirail 設計 §2、FR-1）。
   * `eip155:84532` は env（上の欄）が担当で、ここには書けない（優先順位を持たない）。
   * ホストは拒否ホストと `dependencyUrls` に入る（合成側）。
   */
  readonly x402InboundFacilitators?: Readonly<Record<string, X402InboundFacilitator>>;
  /**
   * Solana の JSON-RPC（`ROUTER_SOLANA_RPC_URL`、任意）。起動時の ATA の検査だけに使う（quote・purchase では使わない。multirail 設計 §5.1）。
   * 無ければ devnet の公開 RPC。ホストは拒否ホストと `dependencyUrls` に入る。
   */
  readonly solanaRpcUrl?: string;
  /**
   * x402 受信 offer の有効期間（秒）。`ROUTER_X402_INBOUND_OFFER_SECONDS`。
   * 承認期限は `min(approvalTtlMs, offerExpiry)` なので、**ここが実効的な上限**になる。
   * 人間が承認に関与する運用では、その所要時間を賄う値にする。
   */
  readonly x402InboundOfferSeconds?: number;
  /**
   * MPP **受信**レグの challenge HMAC 束縛鍵（`ROUTER_MPP_INBOUND_SECRET`、32 バイト以上）。
   * **署名鍵ではない**（受信側の Router は受取人なので署名しない）が秘密。
   * `sourceRail: "mpp"` の route があるときだけ必須。
   */
  readonly mppInboundSecret?: string;
  /**
   * MPP 受信 offer の有効期間（秒）。`ROUTER_MPP_INBOUND_OFFER_SECONDS`。
   * **必ず adapter に渡す**: mppx の challenge は `expires` が任意で、
   * 渡さないと `expiresAt` が埋まらず失効検査が発火しない。
   */
  readonly mppInboundOfferSeconds?: number;
  /**
   * MPP 受信の JSON-RPC（`ROUTER_MPP_INBOUND_RPC_URL`、任意）。無ければ adapter が chain の既知の公開 RPC を使う。
   * 動的上流 URL の拒否ホストにもこのホストを入れる（自分の依存先には向けない）。
   */
  readonly mppInboundRpcUrl?: string;
  /**
   * 受信レール `subetha-exact`（`docs/subetha-exact-inbound-design.md` §5.2）。`sourceRail: "subetha-exact"` の route があれば必須。
   * route が無くても env が**両方**あれば読む（過去の注文の complete の報告のため。片方だけは `ConfigError`）。token の中身はここでは読まない（合成が読む）。
   */
  readonly subethaExact?: SubethaExactConfig;
}

export interface SubethaExactConfig {
  readonly facilitator: SubethaExactFacilitatorUrl;
  /** Router が authorization を送る先の x402 facilitator（`docs/subetha-exact-provider-settle-design.md` §3.7）。env が無ければ既定。 */
  readonly settleFacilitator: SubethaExactSettleFacilitatorUrl;
  /** token ファイルのパス（値は起動時に合成が読む。0600 の通常のファイル）。 */
  readonly tokenFile: string;
  /** settle 先の token ファイルのパス（`docs/exact-settle-facilitator-design.md` §2.1。あれば settle 先は SubEtha の settle facilitator）。 */
  readonly settleTokenFile?: string;
  /** 運用者が設定した ETH の価格（`docs/exact-pricing-design.md` §2）。式の route があるときだけ読む。使えるかは価格を求める時に判定する。 */
  readonly ethPrice?: EthPrice;
  /** offer の有効期間（秒。承認の時間）。既定は adapter の 120。 */
  readonly offerSeconds?: number;
  readonly limits: SubethaExactLimits;
  /** 答えの得られなかった verify を全ての offer で unknown にする（`docs/hosted-exact-enable-design.md` §3.1）。欄が無ければ今までどおり。 */
  readonly unansweredVerifyIsUnknown?: boolean;
  /** 固定の額の route でも settle 先の受付を読み、明確に断っている間は新しい注文を作らない（`docs/exact-costs-reader-design.md` C7）。欄が無ければ読まない。 */
  readonly budgetGate?: boolean;
}

export interface RuntimeConfig {
  readonly router: RouterConfig;
  readonly http: HttpConfig;
  readonly journalPath: string;
  /** principalId → token。応答・ログ・journal に出さない。 */
  readonly principals: ReadonlyMap<string, string>;
  readonly adapterMode: AdapterMode;
  readonly synthetic?: SyntheticRailsConfig;
  readonly real?: RealRailsConfig;
}

/** 構成が成立しない（起動しない）。メッセージに秘密の値を載せない。 */
export class ConfigError extends Error {
  readonly code = "config_invalid";

  constructor(detail: string) {
    super(`router config invalid: ${detail}`);
    this.name = "ConfigError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireString(source: Record<string, unknown>, key: string, at: string): string {
  const value = source[key];
  if (typeof value !== "string" || value === "") {
    throw new ConfigError(`${at}.${key} must be a non-empty string`);
  }
  return value;
}

function requireNumber(source: Record<string, unknown>, key: string, at: string): number {
  const value = source[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ConfigError(`${at}.${key} must be a number`);
  }
  return value;
}

function requireRecord(source: Record<string, unknown>, key: string, at: string): Record<string, unknown> {
  const value = source[key];
  if (!isRecord(value)) {
    throw new ConfigError(`${at}.${key} must be an object`);
  }
  return value;
}

/** 合成レールの接続先は loopback のみ。任意のホストへは向けない。 */
export function assertLoopbackUrl(raw: string, at: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${at} must be an absolute URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError(`${at} must use http(s)`);
  }
  if (!["127.0.0.1", "localhost", "[::1]", "::1"].includes(url.hostname)) {
    throw new ConfigError(`${at} must target loopback (synthetic fixtures only)`);
  }
  return url.toString().replace(/\/$/, "");
}

/** 式の価格の対象（`docs/exact-pricing-requirements.md` §2）: Base Sepolia の zUSDC を受け、Base Sepolia の USDC に x402 で払う route だけ（どちらも 6 桁、1:1）。 */
const EXACT_PRICING_NETWORK = "eip155:84532";
const EXACT_PRICING_SOURCE_ASSET = "0x32c83780bc6ac14e8a2938d4fd192d3721ef3d9f";
const EXACT_PRICING_DESTINATION_ASSET = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";

function parseRoutePricing(
  raw: unknown,
  at: string,
  route: { readonly rail: unknown; readonly sourceRail: string | undefined; readonly offerCap: unknown; readonly source: Record<string, unknown>; readonly destination: Record<string, unknown> },
): ExactPricingConfig {
  if (route.sourceRail !== SUBETHA_EXACT_RAIL) throw new ConfigError(`${at}.pricing is only allowed when sourceRail is "subetha-exact"`);
  const parsed = parseExactPricing(raw);
  if (!parsed.ok) throw new ConfigError(`${at}.pricing ${parsed.problem}`);
  if (route.offerCap === undefined) throw new ConfigError(`${at}.pricing requires offerCap`);
  const { source, destination } = route;
  const lowerOf = (value: unknown): string => (typeof value === "string" ? value.toLowerCase() : "");
  if (source["network"] !== EXACT_PRICING_NETWORK || source["decimals"] !== 6 || lowerOf(source["asset"]) !== EXACT_PRICING_SOURCE_ASSET) throw new ConfigError(`${at}.pricing requires a Base Sepolia zUSDC source with 6 decimals`);
  if (source["amount"] !== parsed.pricing.maxAmount) throw new ConfigError(`${at}.source.amount must equal pricing.maxAmount`);
  if (route.rail !== "x402" || destination["scheme"] !== "exact" || destination["network"] !== EXACT_PRICING_NETWORK || lowerOf(destination["asset"]) !== EXACT_PRICING_DESTINATION_ASSET) {
    throw new ConfigError(`${at}.pricing requires an x402 destination in Base Sepolia USDC`);
  }
  return parsed.pricing;
}

/** 式の route の予算の区分（要件 R2・R10）: 受け取りの資産の区分があり、1 件の上限が `maxAmount` 以上。 */
function assertPricingBudget(routes: Readonly<Record<string, RouteConfig>>, budget: BudgetLimits): void {
  for (const route of Object.values(routes)) {
    if (route.pricing === undefined) continue;
    const bucket = budget.buckets.find((entry) => entry.network === route.source.network && entry.asset.toLowerCase() === route.source.asset.toLowerCase());
    if (bucket === undefined || !AMOUNT_PATTERN.test(bucket.maxPerPurchase) || BigInt(bucket.maxPerPurchase) < BigInt(route.pricing.maxAmount)) {
      throw new ConfigError(`routes.${route.routeId}.pricing requires a source budget bucket with maxPerPurchase of at least pricing.maxAmount`);
    }
  }
}

function parseRoute(value: unknown, routeId: string): RouteConfig {
  if (!isRecord(value)) {
    throw new ConfigError(`routes.${routeId} must be an object`);
  }
  const at = `routes.${routeId}`;
  if (requireString(value, "routeId", at) !== routeId) {
    throw new ConfigError(`${at}.routeId must match its key`);
  }
  if (!ROUTE_ID_PATTERN.test(routeId)) {
    throw new ConfigError(`${at}.routeId must match ${ROUTE_ID_PATTERN.source} (path-safe)`);
  }
  const canonicalPath = requireString(value, "canonicalPath", at);
  // 提供できないパスを承認対象として提示しない（提示 URL と購入口を必ず同一にする）。
  if (canonicalPath !== canonicalPathOf(routeId)) {
    throw new ConfigError(`${at}.canonicalPath must be exactly ${canonicalPathOf(routeId)}`);
  }
  const source = requireRecord(value, "source", at);
  const destination = requireRecord(value, "destination", at);
  const rail = value["rail"];
  if (rail !== undefined && (typeof rail !== "string" || rail === "")) {
    throw new ConfigError(`${at}.rail must be a non-empty string when present`);
  }
  const sourceRailRaw = value["sourceRail"];
  if (
    sourceRailRaw !== undefined &&
    sourceRailRaw !== "subetha" &&
    sourceRailRaw !== "x402" &&
    sourceRailRaw !== "mpp" &&
    sourceRailRaw !== SUBETHA_EXACT_RAIL
  ) {
    throw new ConfigError(`${at}.sourceRail must be "subetha", "x402", "mpp" or "subetha-exact" when present`);
  }
  const sourceRail = sourceRailRaw as string | undefined;
  const sourceNetwork = requireString(source, "network", `${at}.source`);
  const sourcePayToRaw = source["payTo"];
  // 受取先の形は network の族で決める（EVM: 0x、SVM: base58 の 32 バイト）。
  if (sourcePayToRaw !== undefined && (typeof sourcePayToRaw !== "string" || !isWellFormedPayTo(sourceNetwork, sourcePayToRaw))) {
    throw new ConfigError(`${at}.source.payTo must be a well-formed address for its network when present`);
  }
  const sourcePayTo = sourcePayToRaw as string | undefined;
  // 受取先が構成に要るのは Router が自分で offer を作るレール（x402 / mpp）。
  // SubEtha は facilitator が challenge で payTo を返すので持たない。
  if ((sourceRail === "x402" || sourceRail === "mpp") && sourcePayTo === undefined) {
    throw new ConfigError(`${at}.source.payTo is required when sourceRail is "${sourceRail}"`);
  }
  if (sourceRail === SUBETHA_EXACT_RAIL) {
    // 受取先は facilitator が注文ごとに決める（burn address）。額は買い手の sign の cap 以下（要件 FR-1.1・§3-9）。
    if (sourcePayTo !== undefined) {
      throw new ConfigError(`${at}.source.payTo must be absent when sourceRail is "subetha-exact" (the facilitator assigns the burn address per order)`);
    }
    const amount = requireString(source, "amount", `${at}.source`);
    if (!AMOUNT_PATTERN.test(amount) || amount === "0" || BigInt(amount) > SUBETHA_EXACT_MAX_AMOUNT) {
      throw new ConfigError(`${at}.source.amount must be a positive base-unit integer not above ${SUBETHA_EXACT_MAX_AMOUNT.toString()} for sourceRail "subetha-exact"`);
    }
  }
  const offerCapRaw = value["offerCap"];
  let offerCap: { maxCommitted: number } | undefined;
  if (offerCapRaw !== undefined) {
    if (sourceRail !== SUBETHA_EXACT_RAIL) throw new ConfigError(`${at}.offerCap is only allowed when sourceRail is "subetha-exact"`);
    if (!isRecord(offerCapRaw) || Object.keys(offerCapRaw).some((key) => key !== "maxCommitted")) throw new ConfigError(`${at}.offerCap must be { maxCommitted }`);
    const maxCommitted = offerCapRaw["maxCommitted"];
    if (typeof maxCommitted !== "number" || !Number.isSafeInteger(maxCommitted) || maxCommitted < 0) throw new ConfigError(`${at}.offerCap.maxCommitted must be a non-negative integer`);
    offerCap = { maxCommitted };
  }
  const pricing = value["pricing"] === undefined ? undefined : parseRoutePricing(value["pricing"], at, { rail, sourceRail, offerCap, source, destination });
  const route: RouteConfig = {
    routeId,
    canonicalPath,
    ...(rail === undefined ? {} : { rail }),
    ...(sourceRail === undefined ? {} : { sourceRail }),
    ...(offerCap === undefined ? {} : { offerCap }),
    ...(pricing === undefined ? {} : { pricing }),
    source: {
      amount: requireString(source, "amount", `${at}.source`),
      asset: requireString(source, "asset", `${at}.source`),
      decimals: requireNumber(source, "decimals", `${at}.source`),
      network: sourceNetwork,
      ...(sourcePayTo === undefined ? {} : { payTo: sourcePayTo }),
    },
    destination: {
      scheme: requireString(destination, "scheme", `${at}.destination`),
      network: requireString(destination, "network", `${at}.destination`),
      asset: requireString(destination, "asset", `${at}.destination`),
      payTo: requireString(destination, "payTo", `${at}.destination`),
    },
  };
  return route;
}

function parseBudget(value: Record<string, unknown>, root = "budget"): BudgetLimits {
  const maxPurchases = requireNumber(value, "maxPurchases", root);
  const buckets = value["buckets"];
  if (!Array.isArray(buckets) || buckets.length === 0) {
    throw new ConfigError(`${root}.buckets must be a non-empty array`);
  }
  return {
    maxPurchases,
    buckets: buckets.map((bucket, index) => {
      if (!isRecord(bucket)) {
        throw new ConfigError(`${root}.buckets[${index}] must be an object`);
      }
      const at = `${root}.buckets[${index}]`;
      return {
        network: requireString(bucket, "network", at),
        asset: requireString(bucket, "asset", at),
        maxTotal: requireString(bucket, "maxTotal", at),
        maxPerPurchase: requireString(bucket, "maxPerPurchase", at),
      };
    }),
  };
}

/** 10 進の非負整数（先頭ゼロ・符号・指数・小数を受け付けない）。30 桁まで。 */
const AMOUNT_PATTERN = /^(0|[1-9][0-9]{0,29})$/;
/** ホスト名（小文字・数字・ハイフンのラベルをドットでつないだもの）。URL・ポート・末尾ドットは不可。 */
const HOSTNAME_PATTERN = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

function requireAmount(source: Record<string, unknown>, key: string, at: string, positive: boolean): string {
  const value = requireString(source, key, at);
  if (!AMOUNT_PATTERN.test(value) || (positive && value === "0")) {
    throw new ConfigError(`${at}.${key} must be a ${positive ? "positive" : "non-negative"} base-unit integer string`);
  }
  return value;
}

function requireDecimals(source: Record<string, unknown>, at: string): number {
  const value = requireNumber(source, "decimals", at);
  if (!Number.isInteger(value) || value < 0 || value > 36) {
    throw new ConfigError(`${at}.decimals must be an integer in 0..36`);
  }
  return value;
}

function parseDynamicProfile(value: unknown, profileId: string, routes: Readonly<Record<string, unknown>>): DynamicProfile {
  const at = `dynamic.profiles.${profileId}`;
  if (!isRecord(value)) {
    throw new ConfigError(`${at} must be an object`);
  }
  if (!ROUTE_ID_PATTERN.test(profileId)) {
    throw new ConfigError(`${at}: profileId must match ${ROUTE_ID_PATTERN.source}`);
  }
  if (requireString(value, "profileId", at) !== profileId) {
    throw new ConfigError(`${at}.profileId must match its key`);
  }
  // route と同じ名前空間（購入口のパス・起動時の Map を共有する）。
  if (Object.hasOwn(routes, profileId)) {
    throw new ConfigError(`${at}: profileId collides with a routeId`);
  }
  const sourceRail = value["sourceRail"];
  if (sourceRail !== "x402" && sourceRail !== "mpp" && sourceRail !== "subetha" && sourceRail !== SUBETHA_EXACT_RAIL) {
    throw new ConfigError(`${at}.sourceRail must be "x402", "mpp", "subetha" or "subetha-exact"`);
  }
  const rail = value["rail"];
  if (rail !== "x402" && rail !== "mpp") {
    throw new ConfigError(`${at}.rail must be "x402" or "mpp"`);
  }
  if (value["par"] !== true) {
    throw new ConfigError(`${at}.par must be true (the operator declares the pair as 1:1)`);
  }
  const source = requireRecord(value, "source", at);
  const sourceNetwork = requireString(source, "network", `${at}.source`);
  const payTo = requireString(source, "payTo", `${at}.source`);
  if (!isWellFormedPayTo(sourceNetwork, payTo)) {
    throw new ConfigError(`${at}.source.payTo must be a well-formed address for its network`);
  }
  const body = parseProfileBody(value, at, rail, source, sourceNetwork);
  const profile: DynamicProfile = {
    profileId,
    sourceRail,
    source: { ...body.source, payTo },
    rail,
    destination: body.destination,
    par: true,
    maxUpstreamAmount: body.maxUpstreamAmount,
    fee: body.fee,
  };
  // `subetha-exact`: 買い手の sign の cap（静的 route の `source.amount`、handover の zUSDC と同じ上限）を、この profile の quote の最大の合計にも適用する。
  if (sourceRail === SUBETHA_EXACT_RAIL && maxSubethaExactTotalOf(profile) > SUBETHA_EXACT_MAX_AMOUNT) {
    throw new ConfigError(`${at}: maxUpstreamAmount plus the maximum fee must not be above ${SUBETHA_EXACT_MAX_AMOUNT.toString()} for sourceRail "subetha-exact"`);
  }
  return profile;
}

/**
 * `subetha-exact` 受信のプロファイルの quote が取り得る最大の合計（受信の base units。`priceOf` と同じ式の上界）: 上流額の上限を受信の桁に直したもの（割り切れなければ
 * 切り上げ）に、規則の手数料・`fee.min`・gas-indexed の cap の天井（`destination.maxFee`）の最大を足す。
 */
function maxSubethaExactTotalOf(profile: DynamicProfile): bigint {
  const amount = BigInt(profile.maxUpstreamAmount);
  const sourceDecimals = BigInt(profile.source.decimals);
  const destinationDecimals = BigInt(profile.destination.decimals);
  const divisor = sourceDecimals >= destinationDecimals ? 1n : 10n ** (destinationDecimals - sourceDecimals);
  const converted = sourceDecimals >= destinationDecimals ? amount * 10n ** (sourceDecimals - destinationDecimals) : (amount + divisor - 1n) / divisor;
  let fee = BigInt(profile.fee.flat) + (converted * BigInt(profile.fee.bps) + 9_999n) / 10_000n;
  const min = BigInt(profile.fee.min);
  if (min > fee) fee = min;
  if (usesGasIndexedFee(profile) && profile.destination.maxFee !== undefined && BigInt(profile.destination.maxFee) > fee) fee = BigInt(profile.destination.maxFee);
  return converted + fee;
}

/** プロファイルのうち、動的とこの口（handover）で同じ検査を通す部分: destination の規則・桁・`fee`・`maxUpstreamAmount`。検査の順と文言は切り出しの前と同じ。 */
interface ProfileBody {
  readonly source: { readonly network: string; readonly asset: string; readonly decimals: number };
  readonly destination: DynamicProfile["destination"];
  readonly maxUpstreamAmount: string;
  readonly fee: DynamicProfile["fee"];
}

function parseProfileBody(value: Record<string, unknown>, at: string, rail: "x402" | "mpp", source: Record<string, unknown>, sourceNetwork: string): ProfileBody {
  const destination = requireRecord(value, "destination", at);
  const destinationNetwork = requireString(destination, "network", `${at}.destination`);
  // SVM の宛先の mint は `asset`（受信の `source.asset` と同じ約束）。別の欄は受けない。
  if (Object.hasOwn(destination, "mint")) {
    throw new ConfigError(`${at}.destination.mint is not a field (the SVM mint is destination.asset)`);
  }
  let tokenDomain: { name: string; version: string } | undefined;
  let tokenProgram: string | undefined;
  let feeAsset: string | undefined;
  let maxFee: string | undefined;
  let feeMargin: number | undefined;
  if (rail === "x402" && networkFamilyOf(destinationNetwork) === "svm") {
    // SVM の x402 送信（送信の設計 §1.2）: domain は無い。token program は任意（表と照合）。桁は必須（下の requireDecimals）。
    if (Object.hasOwn(destination, "tokenDomain")) {
      throw new ConfigError(`${at}.destination.tokenDomain is not allowed for an svm destination`);
    }
    const program = destination["tokenProgram"];
    if (program !== undefined) {
      if (typeof program !== "string" || program === "") {
        throw new ConfigError(`${at}.destination.tokenProgram must be a non-empty string`);
      }
      tokenProgram = program;
    }
  } else if (rail === "mpp" && networkFamilyOf(destinationNetwork) === "svm") {
    /**
     * Solana 宛の MPP 送信（`docs/mpp-solana-design.md` §1.2・§1.4 (a)、要件 FR-44）: pull なので Router は手数料を払わず、gas-indexed の
     * cap の欄（`feeAsset`・`maxFee`・`feeMargin`）は**持たないことを要求**する（書けば効くと誤解させない: 無視ではなく拒否）。domain も無い。
     * token program は任意（表と照合）。scheme は `solana/charge` だけ。
     */
    for (const key of ["feeAsset", "maxFee", "feeMargin", "tokenDomain"] as const) {
      if (Object.hasOwn(destination, key)) {
        throw new ConfigError(`${at}.destination.${key} is not allowed for an mpp destination on an svm network (the provider's fee payer pays; docs/mpp-solana-design.md §1.4)`);
      }
    }
    if (destination["scheme"] !== MPP_SOLANA_SCHEME) {
      throw new ConfigError(`${at}.destination.scheme must be "${MPP_SOLANA_SCHEME}" for an mpp destination on an svm network`);
    }
    const program = destination["tokenProgram"];
    if (program !== undefined) {
      if (typeof program !== "string" || program === "") {
        throw new ConfigError(`${at}.destination.tokenProgram must be a non-empty string`);
      }
      tokenProgram = program;
    }
  } else if (rail === "x402") {
    if (Object.hasOwn(destination, "tokenProgram")) {
      throw new ConfigError(`${at}.destination.tokenProgram is only for an svm destination`);
    }
    const domain = requireRecord(destination, "tokenDomain", `${at}.destination`);
    tokenDomain = {
      name: requireString(domain, "name", `${at}.destination.tokenDomain`),
      version: requireString(domain, "version", `${at}.destination.tokenDomain`),
    };
  } else {
    feeAsset = requireString(destination, "feeAsset", `${at}.destination`);
    maxFee = requireAmount(destination, "maxFee", `${at}.destination`, false);
    const margin = destination["feeMargin"];
    if (margin === undefined) {
      feeMargin = DYNAMIC_FEE_MARGIN_DEFAULT_BPS;
    } else if (typeof margin !== "number" || !Number.isSafeInteger(margin) || margin < DYNAMIC_FEE_MARGIN_MIN_BPS || margin > DYNAMIC_FEE_MARGIN_MAX_BPS) {
      // 1 倍未満は、署名で必ず止まる quote を出すだけ。
      throw new ConfigError(`${at}.destination.feeMargin must be an integer in ${DYNAMIC_FEE_MARGIN_MIN_BPS}..${DYNAMIC_FEE_MARGIN_MAX_BPS} (bps)`);
    } else {
      feeMargin = margin;
    }
  }
  const fee = requireRecord(value, "fee", at);
  const bps = requireNumber(fee, "bps", `${at}.fee`);
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) {
    throw new ConfigError(`${at}.fee.bps must be an integer in 0..10000`);
  }
  const feeMin = requireAmount(fee, "min", `${at}.fee`, false);
  const sourceDecimals = requireDecimals(source, `${at}.source`);
  const destinationDecimals = requireDecimals(destination, `${at}.destination`);
  /**
   * **運営がチェーン手数料を負担しない条件**（G-1、owner の決定 2026-10-06）: MPP 送信では Router が Tempo の手数料を払う。
   * 呼び出し側が先に払う手数料 ≥ 署名時の上限（cap）は、設定ではなく **quote ごとの計算**で保つ（`docs/dynamic-gas-fee-design.md` §2・§3:
   * cap = quote 時のガス代の見積り × feeMargin、手数料 = max(規則の手数料, cap)。記録・復元・再開・adapter がそれぞれ確かめる）。
   *
   * 2 つの額を同じ単位で比べるため、MPP 送信のプロファイルは次に限る:
   * - `feeAsset` が送信資産そのもの（別の資産の価値は `par` では定まらない）
   * - 受信資産と送信資産の桁が同じ（`par: true` は 1:1 の宣言で、桁が違うと base units の比較にならない）
   * 「チェーンが実際に請求する額が署名時の上限以下である」という Tempo 側の前提（設計 §3.3 の T0-b。観測と一致しているが仕様として未確立）は変わらない。
   */
  if (maxFee !== undefined && feeAsset !== undefined) {
    const destinationAsset = requireString(destination, "asset", `${at}.destination`);
    if (feeAsset.toLowerCase() !== destinationAsset.toLowerCase()) {
      throw new ConfigError(`${at}.destination.feeAsset must be the destination asset for an mpp outbound profile (the fee bound is compared at par)`);
    }
    if (sourceDecimals !== destinationDecimals) {
      throw new ConfigError(`${at}: source.decimals must equal destination.decimals for an mpp outbound profile (the fee bound is compared in base units)`);
    }
  }
  return {
    source: {
      network: sourceNetwork,
      asset: requireString(source, "asset", `${at}.source`),
      decimals: sourceDecimals,
    },
    destination: {
      scheme: requireString(destination, "scheme", `${at}.destination`),
      network: destinationNetwork,
      asset: requireString(destination, "asset", `${at}.destination`),
      decimals: destinationDecimals,
      ...(tokenDomain === undefined ? {} : { tokenDomain }),
      ...(tokenProgram === undefined ? {} : { tokenProgram }),
      ...(feeAsset === undefined ? {} : { feeAsset }),
      ...(maxFee === undefined ? {} : { maxFee }),
      ...(feeMargin === undefined ? {} : { feeMargin }),
    },
    maxUpstreamAmount: requireAmount(value, "maxUpstreamAmount", at, true),
    fee: {
      flat: requireAmount(fee, "flat", `${at}.fee`, false),
      bps,
      min: feeMin,
    },
  };
}

function parseDynamicLimits(value: unknown, at = "dynamic.limits"): DynamicLimits {
  if (value === undefined) {
    return DEFAULT_DYNAMIC_LIMITS;
  }
  if (!isRecord(value)) {
    throw new ConfigError(`${at} must be an object when present`);
  }
  const limits: Record<string, number> = { ...DEFAULT_DYNAMIC_LIMITS };
  for (const [key, raw] of Object.entries(value)) {
    // 綴りを間違えた上限が黙って既定値になるのを防ぐ。
    if (!Object.hasOwn(DEFAULT_DYNAMIC_LIMITS, key)) {
      throw new ConfigError(`${at}.${key} is not a known limit`);
    }
    if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1) {
      throw new ConfigError(`${at}.${key} must be a positive integer`);
    }
    limits[key] = raw;
  }
  return limits as unknown as DynamicLimits;
}

/**
 * 動的側の予算。形は静的と同じだが、**起動時に**額と件数を検査する
 * （静的の `parseBudget` は空でない文字列しか見ず、不正な額は予約のときに初めて落ちる。静的の挙動は変えない）。
 */
function parseDynamicBudget(value: Record<string, unknown>, at = "dynamic.budget", shapeAt = "budget"): BudgetLimits {
  const budget = parseBudget(value, shapeAt);
  if (!Number.isSafeInteger(budget.maxPurchases) || budget.maxPurchases < 1) {
    throw new ConfigError(`${at}.maxPurchases must be a positive integer`);
  }
  budget.buckets.forEach((bucket, index) => {
    for (const key of ["maxTotal", "maxPerPurchase"] as const) {
      if (!AMOUNT_PATTERN.test(bucket[key]) || bucket[key] === "0") {
        throw new ConfigError(`${at}.buckets[${index}].${key} must be a positive base-unit integer string`);
      }
    }
  });
  return budget;
}

/** この口（handover）の最大の手数料: 上流額が `maxUpstreamAmount` のときの `max(min, flat + ceil(額 × bps / 10000))`（桁は同じ）。 */
function maxHandoverFeeOf(profile: Pick<HandoverProfile, "maxUpstreamAmount" | "fee">): bigint {
  return handoverFeeOf(BigInt(profile.maxUpstreamAmount), profile.fee);
}

/**
 * この口（handover）の 1 件の手数料の式（唯一）: 上流の額 `upstreamAmount` に対して `max(min, flat + ceil(額 × bps / 10000))`（桁は同じ。整数だけ）。
 * 最大の手数料（`maxHandoverFeeOf`）も、記録の境の注文の額の検査（`approvedOrderAmountsRefusalOf`）も、この式で計算する。
 */
export function handoverFeeOf(upstreamAmount: bigint, fee: { readonly flat: string; readonly bps: number; readonly min: string }): bigint {
  const computed = BigInt(fee.flat) + (upstreamAmount * BigInt(fee.bps) + 9_999n) / 10_000n;
  const min = BigInt(fee.min);
  return computed > min ? computed : min;
}

/** 上限を計算する入力（承認した値。`docs/mainnet-public-i1-design.md` §7.3）。額は資産の最小単位（USDC は 6 桁: 0.10 USDC = 100000）の 10 進の文字列。 */
export interface ApprovedLimitInputs {
  /** 区分の network と資産（綴りは表のまま。区分の照合は綴りを区別する）。 */
  readonly network: string;
  readonly asset: string;
  /** 承認した件数（全ての予約の行を 1 本で数える。段階 B を足しても A と B で共有）。 */
  readonly maxPurchases: number;
  /** 承認した 1 件の上流の額。 */
  readonly maxUpstreamAmount: string;
  /** 承認した手数料の決まり。 */
  readonly fee: { readonly flat: string; readonly bps: number; readonly min: string };
}

/** 承認した値から計算した上限（全て凍結）。`budget` は設定の `handover.budget` と 1 字も違わない形。 */
export interface ApprovedHandoverLimits {
  readonly maxPurchases: number;
  readonly maxUpstreamAmount: string;
  /** 1 件の最大の手数料（`maxHandoverFeeOf`）。 */
  readonly maxFee: string;
  /** 1 件の受信の上限 = 上流 + 最大の手数料（自前の facilitator の額の上限と同じ値）。 */
  readonly maxInboundAmount: string;
  /** 区分の 1 件の上限 = 受信 + 上流（予約の 2 つの足は同じ区分に落ちるので合算する）。 */
  readonly bucketMaxPerPurchase: string;
  /** 区分の通算の上限 = 区分の 1 件 × 件数。 */
  readonly bucketMaxTotal: string;
  /** 承認した手数料の決まり（凍結した写し。記録の境で 1 件ごとの手数料を計算し直す）。 */
  readonly fee: { readonly flat: string; readonly bps: number; readonly min: string };
  readonly budget: BudgetLimits;
}

const LIMIT_AMOUNT_PATTERN = /^[1-9][0-9]{0,29}$/;
const LIMIT_FEE_PATTERN = /^(0|[1-9][0-9]{0,29})$/;

/**
 * **上限を計算する唯一の関数**（設計 §7.3。mainnet の形の設定の検査と、束の承認の値の照合が使う）。整数（bigint）だけで計算し、浮動小数点を使わない。
 * 単位は資産の最小単位（USDC は 6 桁）。
 * - 最大の手数料 = `max(min, flat + ceil(上流 × bps / 10000))`（この口の手数料の式 `maxHandoverFeeOf` そのもの。率の手数料も最大で数える）
 * - 受信の上限 = 上流 + 最大の手数料（段階 A: 100,000 + 3,000 = 103,000）
 * - 区分の 1 件 = 受信 + 上流（予約は受信の合計と上流の元本の 2 つの足で、同じ区分に落ちる: 103,000 + 100,000 = 203,000）
 * - 区分の通算 = 区分の 1 件 × 件数（203,000 × 200 = 40,600,000）
 * 形の違う入力は計算せずに `ConfigError`（固定の文）。
 */
export function approvedHandoverLimitsOf(inputs: ApprovedLimitInputs): ApprovedHandoverLimits {
  const refuse = (): never => {
    throw new ConfigError("the approved limits cannot be computed from malformed inputs");
  };
  const { network, asset, maxPurchases, maxUpstreamAmount, fee } = inputs;
  if (typeof network !== "string" || network === "" || typeof asset !== "string" || asset === "") refuse();
  if (typeof maxPurchases !== "number" || !Number.isSafeInteger(maxPurchases) || maxPurchases < 1) refuse();
  if (typeof maxUpstreamAmount !== "string" || !LIMIT_AMOUNT_PATTERN.test(maxUpstreamAmount)) refuse();
  if (typeof fee?.flat !== "string" || !LIMIT_FEE_PATTERN.test(fee.flat) || typeof fee.min !== "string" || !LIMIT_FEE_PATTERN.test(fee.min)) refuse();
  if (typeof fee.bps !== "number" || !Number.isSafeInteger(fee.bps) || fee.bps < 0 || fee.bps > 10_000) refuse();
  const upstream = BigInt(maxUpstreamAmount);
  const maxFee = maxHandoverFeeOf({ maxUpstreamAmount, fee });
  const inbound = upstream + maxFee;
  const perPurchase = inbound + upstream;
  const total = perPurchase * BigInt(maxPurchases);
  const bucket: BucketLimit = Object.freeze({ network, asset, maxTotal: total.toString(), maxPerPurchase: perPurchase.toString() });
  return Object.freeze({
    maxPurchases,
    maxUpstreamAmount,
    maxFee: maxFee.toString(),
    maxInboundAmount: inbound.toString(),
    bucketMaxPerPurchase: perPurchase.toString(),
    bucketMaxTotal: total.toString(),
    fee: Object.freeze({ flat: fee.flat, bps: fee.bps, min: fee.min }),
    budget: Object.freeze({ maxPurchases, buckets: Object.freeze([bucket]) }),
  });
}

/**
 * 検査済みの handover の構成（プロファイルが 1 つ、予算の区分が 1 つ）から、承認の式で上限を計算する（配備の合成が store に置く値）。
 * 計算した予算が構成の予算と 1 字でも違えば、計算に使えない構成として拒む（mainnet の形の構成は、設定の検査で既に同じと確かめてある）。
 */
export function approvedHandoverLimitsOfConfig(handover: Pick<HandoverConfig, "profiles" | "budget">): ApprovedHandoverLimits {
  const refuse = (): never => {
    throw new ConfigError("the approved limits cannot be computed from this handover config (exactly one profile and one budget bucket, equal to the computed values)");
  };
  const profile = handover.profiles.length === 1 ? handover.profiles[0] : undefined;
  const bucket = handover.budget.buckets.length === 1 ? handover.budget.buckets[0] : undefined;
  if (profile === undefined || bucket === undefined) return refuse();
  const limits = approvedHandoverLimitsOf({ network: bucket.network, asset: bucket.asset, maxPurchases: handover.budget.maxPurchases, maxUpstreamAmount: profile.maxUpstreamAmount, fee: profile.fee });
  const expected = limits.budget.buckets[0]!;
  if (bucket.maxTotal !== expected.maxTotal || bucket.maxPerPurchase !== expected.maxPerPurchase) return refuse();
  return limits;
}

/** 記録した 1 件の注文の額（`created` の行の `handover.pricing`）。 */
export interface RecordedOrderAmounts {
  readonly upstreamAmount: string;
  readonly converted: string;
  readonly fee: string;
  readonly total: string;
}

/**
 * 記録の境（印のある journal の追記と再生）で、1 件の注文の額が承認の上限に収まるか（設計 §7.3。レビュー R-f8 の 1 回目）。最初に破る項目の名前、
 * 全て収まれば `undefined`。検査の順（どの順でも断ることは同じ。名前は最初の 1 つ）:
 * 1. 受信の額（`total`）≤ 受信の上限（上流の上限 + その最大の手数料）— `inbound_amount_limit`
 * 2. 上流の額 ≤ 1 件の上流の上限 — `upstream_amount_limit`
 * 3. 換算は恒等（`converted` = 上流の額。受信と送信が同じ network・同じ資産）— `conversion_mismatch`
 * 4. 手数料が、その上流の額に承認の式（`handoverFeeOf`）を当てた値と完全に同じ — `fee_mismatch`
 * `converted + fee = total` は、記録を読む所（store の `created` の読み方）が先に確かめる。
 */
export function approvedOrderAmountsRefusalOf(limits: ApprovedHandoverLimits, amounts: RecordedOrderAmounts): "invalid_amount" | "inbound_amount_limit" | "upstream_amount_limit" | "conversion_mismatch" | "fee_mismatch" | undefined {
  const values = [amounts.upstreamAmount, amounts.converted, amounts.fee, amounts.total];
  if (!values.every((value) => typeof value === "string" && LIMIT_FEE_PATTERN.test(value))) return "invalid_amount";
  const [upstream, converted, fee, total] = values.map((value) => BigInt(value)) as [bigint, bigint, bigint, bigint];
  if (total > BigInt(limits.maxInboundAmount)) return "inbound_amount_limit";
  if (upstream > BigInt(limits.maxUpstreamAmount)) return "upstream_amount_limit";
  if (converted !== upstream) return "conversion_mismatch";
  if (fee !== handoverFeeOf(upstream, limits.fee)) return "fee_mismatch";
  return undefined;
}

/** この口で買い手が払う network（要件 D-6: testnet では Base Sepolia だけ）。 */
const HANDOVER_SOURCE_NETWORK = "eip155:84532";

/**
 * この口で買い手が払える資産（要件 D-6）: `usdc` は x402 で受ける EIP-712 domain `USDC`/`2` の資産、`zusdc` は `subetha-exact` で受ける資産。
 * アドレスと桁は本番の表（`KNOWN_NETWORKS`）から引く（ここに 2 度書かない）。testnet の選び方は今のまま。mainnet の形は束の資産の id で選ぶ（`src/config-mainnet.ts`）。
 */
function handoverSourceAssetOf(pay: "usdc" | "zusdc"): KnownAsset | undefined {
  const entry = knownNetworkOf(KNOWN_NETWORKS, HANDOVER_SOURCE_NETWORK);
  if (entry === undefined) return undefined;
  return entry.assets.find((asset) => {
    const rails = inboundRailsOf(entry, asset);
    return pay === "usdc" ? rails.includes("x402") && asset.domain?.name === "USDC" && asset.domain.version === "2" : rails.includes(SUBETHA_EXACT_RAIL);
  });
}

/**
 * この口で買い手が払う network と資産の選び方（設計 §1.2）。testnet は Base Sepolia（今のまま）、mainnet の形は定数の束の network と資産
 * （`src/config-mainnet.ts` が束から作る）。`label` はメッセージに出す network の名前。
 */
export interface HandoverSourceRule {
  readonly network: string;
  readonly label: string;
  readonly assetOf: (pay: "usdc" | "zusdc") => KnownAsset | undefined;
}

const TESTNET_HANDOVER_SOURCE: HandoverSourceRule = Object.freeze({ network: HANDOVER_SOURCE_NETWORK, label: "Base Sepolia", assetOf: handoverSourceAssetOf });

function parseHandoverProfile(value: unknown, index: number, routes: Readonly<Record<string, unknown>>, dynamic: DynamicConfig | undefined, sourceRule: HandoverSourceRule): HandoverProfile {
  const at = `handover.profiles[${index}]`;
  if (!isRecord(value)) {
    throw new ConfigError(`${at} must be an object`);
  }
  const profileId = requireString(value, "id", at);
  if (!ROUTE_ID_PATTERN.test(profileId)) {
    throw new ConfigError(`${at}.id must match ${ROUTE_ID_PATTERN.source}`);
  }
  // route・動的プロファイル（秘匿のプロファイルは動的プロファイル）と同じ名前空間（journal の記録がどの口のものかを id で引く）。
  if (Object.hasOwn(routes, profileId)) {
    throw new ConfigError(`${at}.id collides with a routeId`);
  }
  if (dynamic !== undefined && Object.hasOwn(dynamic.profiles, profileId)) {
    throw new ConfigError(`${at}.id collides with a dynamic profileId`);
  }
  const pay = value["pay"];
  if (pay !== "usdc" && pay !== "zusdc") {
    throw new ConfigError(`${at}.pay must be "usdc" or "zusdc"`);
  }
  const sourceRail = value["sourceRail"];
  if (sourceRail !== "x402" && sourceRail !== SUBETHA_EXACT_RAIL) {
    throw new ConfigError(`${at}.sourceRail must be "x402" or "subetha-exact"`);
  }
  if (pay === "usdc" && sourceRail !== "x402") {
    throw new ConfigError(`${at}.sourceRail must be "x402" when pay is "usdc"`);
  }
  if (pay === "zusdc" && sourceRail !== SUBETHA_EXACT_RAIL) {
    throw new ConfigError(`${at}.sourceRail must be "subetha-exact" when pay is "zusdc"`);
  }
  // 上流の方式（`docs/handover-mpp-upstream-design.md` §2）: 省くか `"x402"` なら今の検査のまま、`"mpp"` は Tempo Moderato だけ。
  const rail = value["rail"];
  if (rail !== undefined && rail !== "x402" && rail !== "mpp") {
    throw new ConfigError(`${at}.rail must be "x402" or "mpp" when present`);
  }
  const rawEntry = value["entry"];
  let entry: string;
  if (rawEntry === undefined) {
    if (rail === "mpp") throw new ConfigError(`${at}.entry is required when rail is "mpp"`);
    entry = pay;
  } else if (typeof rawEntry !== "string" || !HANDOVER_ENTRY_PATTERN.test(rawEntry)) {
    throw new ConfigError(`${at}.entry must match ${HANDOVER_ENTRY_PATTERN.source}`);
  } else {
    entry = rawEntry;
  }
  const source = requireRecord(value, "source", at);
  const sourceNetwork = requireString(source, "network", `${at}.source`);
  let payTo: string | undefined;
  if (pay === "usdc") {
    payTo = requireString(source, "payTo", `${at}.source`);
    if (!isWellFormedPayTo(sourceNetwork, payTo)) {
      throw new ConfigError(`${at}.source.payTo must be a well-formed address for its network`);
    }
  } else if (source["payTo"] !== undefined) {
    // 受取先は facilitator が注文ごとに決める（静的の `subetha-exact` の route と同じ）。
    throw new ConfigError(`${at}.source.payTo must be absent when pay is "zusdc" (the facilitator assigns the burn address per order)`);
  }
  const destination = requireRecord(value, "destination", at);
  const destinationNetwork = requireString(destination, "network", `${at}.destination`);
  if (rail === "mpp") {
    // 上流が MPP（設計 §2）: Tempo Moderato の `tempo/charge` だけ。mainnet は名指しで拒む（R SR-M4・M-10）。
    if (destinationNetwork === HANDOVER_TEMPO_MAINNET_NETWORK) {
      throw new ConfigError(`${at}.destination.network "${HANDOVER_TEMPO_MAINNET_NETWORK}" is Tempo mainnet, which is not allowed (only Tempo Moderato "${HANDOVER_TEMPO_NETWORK}")`);
    }
    if (destinationNetwork !== HANDOVER_TEMPO_NETWORK) {
      throw new ConfigError(`${at}.destination.network must be "${HANDOVER_TEMPO_NETWORK}" (Tempo Moderato) when rail is "mpp"`);
    }
    for (const key of ["tokenDomain", "tokenProgram"] as const) {
      if (Object.hasOwn(destination, key)) {
        throw new ConfigError(`${at}.destination.${key} is not allowed when rail is "mpp"`);
      }
    }
    if (destination["scheme"] !== HANDOVER_TEMPO_SCHEME) {
      throw new ConfigError(`${at}.destination.scheme must be "${HANDOVER_TEMPO_SCHEME}" when rail is "mpp"`);
    }
  } else {
    if (networkFamilyOf(destinationNetwork) !== "evm") {
      throw new ConfigError(`${at}.destination.network must be an EVM network (a handover profile pays x402 on an EVM network)`);
    }
    for (const key of ["feeAsset", "maxFee", "feeMargin"] as const) {
      if (Object.hasOwn(destination, key)) {
        throw new ConfigError(`${at}.destination.${key} is not allowed (a handover profile pays x402, not mpp)`);
      }
    }
    if (destination["scheme"] !== "exact") {
      throw new ConfigError(`${at}.destination.scheme must be "exact" (a handover profile pays x402 on an EVM network)`);
    }
  }
  // `rail: "mpp"` は動的 MPP のプロファイルと同じ関数を通す（`feeAsset`・`maxFee` 必須、`feeMargin` の既定と範囲、`feeAsset = asset`、桁が同じ）。
  const body = parseProfileBody(value, at, rail === "mpp" ? "mpp" : "x402", source, sourceNetwork);
  // 買い手が払える資産は 2 つだけ（要件 D-6）。表の引数が無くても検査する（受信は EIP-3009 の Base Sepolia だけを実装している）。
  const approved = sourceRule.assetOf(pay);
  const approvedName = pay === "usdc" ? "USDC" : "zUSDC";
  if (approved === undefined) {
    throw new ConfigError(`${at}.pay "${pay}" has no ${sourceRule.label} ${approvedName} in the network table`);
  }
  if (body.source.network !== sourceRule.network) {
    throw new ConfigError(`${at}.source.network must be "${sourceRule.network}" when pay is "${pay}" (a handover profile is paid with ${sourceRule.label} ${approvedName})`);
  }
  if (assetKeyOf(sourceRule.network, body.source.asset) !== assetKeyOf(sourceRule.network, approved.id)) {
    throw new ConfigError(`${at}.source.asset must be the ${sourceRule.label} ${approvedName} when pay is "${pay}"`);
  }
  if (body.source.decimals !== approved.decimals) {
    throw new ConfigError(`${at}.source.decimals must be ${String(approved.decimals)} when pay is "${pay}"`);
  }
  if (rail === "mpp") {
    const { feeAsset, maxFee, feeMargin } = body.destination;
    // `parseProfileBody` の mpp の EVM の枝が 3 つとも埋める（無ければその前に ConfigError）。
    if (feeAsset === undefined || maxFee === undefined || feeMargin === undefined) {
      throw new ConfigError(`${at}.destination.feeAsset and destination.maxFee are required when rail is "mpp"`);
    }
    if (body.source.decimals !== body.destination.decimals) {
      throw new ConfigError(`${at}: source.decimals must equal destination.decimals (the pair is 1:1 without conversion)`);
    }
    const mpp: HandoverMppProfile = {
      profileId,
      entry,
      pay,
      sourceRail,
      source: { ...body.source, ...(payTo === undefined ? {} : { payTo }) },
      rail: "mpp",
      destination: {
        scheme: HANDOVER_TEMPO_SCHEME,
        network: HANDOVER_TEMPO_NETWORK,
        asset: body.destination.asset,
        decimals: body.destination.decimals,
        // 手数料の資産は送信資産そのもの（上で、大文字・小文字を区別せずに確かめた）。予算の区分の鍵が食い違わないよう、`asset` の綴りに揃えて持つ。
        feeAsset: body.destination.asset,
        maxFee,
        feeMargin,
      },
      par: true,
      maxUpstreamAmount: body.maxUpstreamAmount,
      fee: body.fee,
    };
    // zUSDC: x402 のプロファイルと同じ上限。MPP の手数料は `max(規則の手数料, cap)`（cap ≤ `maxFee`。設計 §4.3）なので、最大の手数料に `maxFee` も入れる。
    const ruleFee = maxHandoverFeeOf(mpp);
    const maxFeeOf = BigInt(maxFee) > ruleFee ? BigInt(maxFee) : ruleFee;
    if (pay === "zusdc" && BigInt(mpp.maxUpstreamAmount) + maxFeeOf > SUBETHA_EXACT_MAX_AMOUNT) {
      throw new ConfigError(`${at}: maxUpstreamAmount plus the maximum fee must not be above ${SUBETHA_EXACT_MAX_AMOUNT.toString()} when pay is "zusdc"`);
    }
    return mpp;
  }
  const tokenDomain = body.destination.tokenDomain;
  if (tokenDomain === undefined) {
    throw new ConfigError(`${at}.destination.tokenDomain must be an object`);
  }
  // 1:1 の組（要件 FR-H3: 換算は無い）。合計 = 上流の額 + 手数料を同じ最小単位で足すので、桁も同じであること。資産の組は表の検査（`validateRouterConfigAgainstTable`）。
  if (body.source.decimals !== body.destination.decimals) {
    throw new ConfigError(`${at}: source.decimals must equal destination.decimals (the pair is 1:1 without conversion)`);
  }
  const profile: HandoverX402Profile = {
    profileId,
    entry,
    pay,
    sourceRail,
    source: { ...body.source, ...(payTo === undefined ? {} : { payTo }) },
    rail: "x402",
    destination: {
      scheme: body.destination.scheme,
      network: body.destination.network,
      asset: body.destination.asset,
      decimals: body.destination.decimals,
      tokenDomain,
    },
    par: true,
    maxUpstreamAmount: body.maxUpstreamAmount,
    fee: body.fee,
  };
  // zUSDC: 買い手の sign の cap（静的の `subetha-exact` の route の `source.amount` と同じ上限）をこの口の合計にも適用する。
  if (pay === "zusdc" && BigInt(profile.maxUpstreamAmount) + maxHandoverFeeOf(profile) > SUBETHA_EXACT_MAX_AMOUNT) {
    throw new ConfigError(`${at}: maxUpstreamAmount plus the maximum fee must not be above ${SUBETHA_EXACT_MAX_AMOUNT.toString()} when pay is "zusdc"`);
  }
  return profile;
}

/** 同じ network・資産を受けるほかの口（静的 route・動的プロファイル。秘匿のプロファイルは動的プロファイル）の受取先。 */
function configuredRecipientsOf(routes: Readonly<Record<string, RouteConfig>>, dynamic: DynamicConfig | undefined, network: string, asset: string): string[] {
  const same = (source: { readonly network: string; readonly asset: string }): boolean => source.network === network && source.asset.toLowerCase() === asset.toLowerCase();
  const recipients: string[] = [];
  for (const route of Object.values(routes)) {
    if (route.source.payTo !== undefined && same(route.source)) recipients.push(route.source.payTo);
  }
  for (const profile of Object.values(dynamic?.profiles ?? {})) {
    if (same(profile.source)) recipients.push(profile.source.payTo);
  }
  return recipients;
}

/**
 * testnet の設定は `handover.upstreams` を知らない欄として拒む。設計 §4 は testnet で省略可（任意）とするが、この増分（P-T7）では testnet の
 * 動きを変えない、と範囲を絞った（意図した制限。決定はタスクの文書に記録する）。一覧を読むのは mainnet の形の解析（`src/config-mainnet.ts`）だけ。
 */
const HANDOVER_KEYS: readonly string[] = ["profiles", "budget", "limits", "acceptSeconds", "issueGraceMs", "minCredentialLifetimeMs", "vaultDir", "maxStoredCredentials", "maxStoredBytes", "tempo"];

/** 入口の名前（設計 §2: 小文字の英数字と `-`、32 字まで）。公開の入口の proxy と同じ 1 つの文法（`src/shared/handover-entry-name.ts`）。 */
const HANDOVER_ENTRY_PATTERN = HANDOVER_ENTRY_NAME_PATTERN;

/** `handover.tempo`（設計 §2）。欄はどれも safe integer、省けば既定。範囲は両端を含む。 */
function parseHandoverTempo(raw: unknown): HandoverTempoConfig {
  const at = "handover.tempo";
  if (!isRecord(raw)) {
    throw new ConfigError(`${at} must be an object`);
  }
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(HANDOVER_TEMPO_DEFAULTS, key)) {
      throw new ConfigError(`${at}.${key} is not a known field`);
    }
  }
  const field = (key: keyof HandoverTempoConfig, min: number, max: number): number => {
    const value = raw[key] === undefined ? HANDOVER_TEMPO_DEFAULTS[key] : raw[key];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new ConfigError(`${at}.${key} must be an integer in ${String(min)}..${String(max)}`);
    }
    return value;
  };
  const range = HANDOVER_TEMPO_RANGES;
  const credentialLifetimeSeconds = field("credentialLifetimeSeconds", ...range.credentialLifetimeSeconds);
  const minCredentialLifetimeMs = field("minCredentialLifetimeMs", range.minCredentialLifetimeMs[0], credentialLifetimeSeconds * 1000);
  const blockSkewToleranceSeconds = field("blockSkewToleranceSeconds", ...range.blockSkewToleranceSeconds);
  const validityMarginSeconds = field("validityMarginSeconds", ...range.validityMarginSeconds);
  const maxCredentialBytes = field("maxCredentialBytes", ...range.maxCredentialBytes);
  if (credentialLifetimeSeconds + validityMarginSeconds > HANDOVER_TEMPO_MAX_LIFETIME_PLUS_MARGIN_SECONDS) {
    throw new ConfigError(`${at}: credentialLifetimeSeconds plus validityMarginSeconds must be at most ${String(HANDOVER_TEMPO_MAX_LIFETIME_PLUS_MARGIN_SECONDS)}`);
  }
  return { credentialLifetimeSeconds, minCredentialLifetimeMs, blockSkewToleranceSeconds, validityMarginSeconds, maxCredentialBytes };
}

function requireBoundedInt(source: Record<string, unknown>, key: string, at: string, max: number, unit = ""): number {
  const value = requirePositiveInt(source, key, at, undefined);
  if (value > max) {
    throw new ConfigError(`${at}.${key} must be at most ${String(max)}${unit}`);
  }
  return value;
}

/**
 * `router.handover`（`docs/credential-handover-design.md` §2、要件 FR-H3・SR-H2）。`router.dynamic`・`router.private` に依らない。
 * Router の送信鍵のアドレスと journal の履歴に対する受取先の検査は合成の時（`isHandoverRecipientDedicated`）。
 */
export function parseHandover(raw: unknown, routes: Readonly<Record<string, RouteConfig>>, dynamic: DynamicConfig | undefined, sourceRule: HandoverSourceRule = TESTNET_HANDOVER_SOURCE): HandoverConfig {
  const at = "handover";
  if (!isRecord(raw)) {
    throw new ConfigError(`${at} must be an object when present`);
  }
  // 綴りを間違えた欄が黙って無視されるのを防ぐ。
  for (const key of Object.keys(raw)) {
    if (!HANDOVER_KEYS.includes(key)) {
      throw new ConfigError(`${at}.${key} is not a known field`);
    }
  }
  const rawProfiles = raw["profiles"];
  if (!Array.isArray(rawProfiles) || rawProfiles.length === 0) {
    throw new ConfigError(`${at}.profiles must be a non-empty array`);
  }
  const profiles = rawProfiles.map((profile, index) => parseHandoverProfile(profile, index, routes, dynamic, sourceRule));
  profiles.forEach((profile, index) => {
    if (profiles.findIndex((other) => other.profileId === profile.profileId) !== index) {
      throw new ConfigError(`${at}.profiles[${index}].id repeats another handover profile id`);
    }
    // 同じ `pay`・受信 rail・上流の方式のプロファイルは 1 つまで（設計 §2。今の設定では「pay ごとに 1 つ」と同じ結果・同じ文言の頭）。
    if (profiles.findIndex((other) => other.pay === profile.pay && other.sourceRail === profile.sourceRail && other.rail === profile.rail) !== index) {
      // x402 のプロファイルの文言は今のまま（レビュー R-a 2）。
      const rule = profile.rail === "x402" ? "at most one profile per pay" : "at most one profile per pay, sourceRail and rail";
      throw new ConfigError(`${at}.profiles[${index}].pay repeats another handover profile (${rule})`);
    }
    // 入口の名前は一意（設計 §1b・§3）。
    if (profiles.findIndex((other) => other.entry === profile.entry) !== index) {
      throw new ConfigError(`${at}.profiles[${index}].entry repeats another handover profile entry`);
    }
    // USDC の受取先はこの口に専用（設計 §2・§5.3）。
    if (profile.source.payTo !== undefined && !isHandoverRecipientDedicated(profile.source.payTo, configuredRecipientsOf(routes, dynamic, profile.source.network, profile.source.asset))) {
      throw new ConfigError(`${at}.profiles[${index}].source.payTo must be dedicated to handover (it is the recipient of a route or a dynamic profile on the same network and asset)`);
    }
  });
  const budget = parseDynamicBudget(requireRecord(raw, "budget", at), `${at}.budget`, `${at}.budget`);
  const rawLimits = requireRecord(raw, "limits", at);
  const { maxUnsettledPromotionsPerDay: _unsettled, ...gateLimits } = rawLimits;
  const limits: HandoverLimits = {
    ...parseDynamicLimits(gateLimits, `${at}.limits`),
    maxUnsettledPromotionsPerDay: requirePositiveInt(rawLimits, "maxUnsettledPromotionsPerDay", `${at}.limits`, undefined),
  };
  const vaultDir = raw["vaultDir"];
  if (typeof vaultDir !== "string" || vaultDir === "") {
    throw new ConfigError(`${at}.vaultDir must be a non-empty string`);
  }
  // `tempo` は MPP の上流のプロファイルがあるとき必須、無いとき禁止（設計 §2）。
  const hasMpp = profiles.some((profile) => profile.rail === "mpp");
  if (hasMpp && raw["tempo"] === undefined) {
    throw new ConfigError(`${at}.tempo is required when a profile has rail "mpp"`);
  }
  if (!hasMpp && raw["tempo"] !== undefined) {
    throw new ConfigError(`${at}.tempo is not allowed when no profile has rail "mpp"`);
  }
  const tempo = hasMpp ? parseHandoverTempo(raw["tempo"]) : undefined;
  return {
    profiles,
    budget,
    limits,
    acceptSeconds: requireBoundedInt(raw, "acceptSeconds", at, HANDOVER_ACCEPT_SECONDS_MAX),
    // 期限は Node の timer の上限の内側（秘匿購入の期限と同じ）。
    issueGraceMs: requireBoundedInt(raw, "issueGraceMs", at, MAX_TIMER_DURATION_MS, " ms"),
    minCredentialLifetimeMs: requireBoundedInt(raw, "minCredentialLifetimeMs", at, MAX_TIMER_DURATION_MS, " ms"),
    vaultDir,
    maxStoredCredentials: requireBoundedInt(raw, "maxStoredCredentials", at, HANDOVER_MAX_STORED_CREDENTIALS_LIMIT),
    maxStoredBytes: requireBoundedInt(raw, "maxStoredBytes", at, HANDOVER_MAX_STORED_BYTES_LIMIT),
    // 無ければ欄そのものが無い（x402 だけの設定の解析結果は今と同じ）。
    ...(tempo === undefined ? {} : { tempo }),
  };
}

function parseDynamic(value: unknown, routes: Readonly<Record<string, unknown>>): DynamicConfig {
  if (!isRecord(value)) {
    throw new ConfigError("dynamic must be an object when present");
  }
  if (typeof value["enabled"] !== "boolean") {
    throw new ConfigError("dynamic.enabled must be a boolean");
  }
  const profiles = Object.entries(requireRecord(value, "profiles", "dynamic"));
  if (profiles.length === 0) {
    throw new ConfigError("dynamic.profiles must not be empty");
  }
  // 既定にするのは**省略したときだけ**（`null` で拒否リストが黙って空になるのを防ぐ）。
  const denyHosts = value["denyHosts"] === undefined ? [] : value["denyHosts"];
  if (!Array.isArray(denyHosts) || denyHosts.some((host) => typeof host !== "string" || !HOSTNAME_PATTERN.test(host))) {
    throw new ConfigError("dynamic.denyHosts must be an array of lowercase hostnames");
  }
  return {
    enabled: value["enabled"],
    profiles: Object.fromEntries(profiles.map(([profileId, profile]) => [profileId, parseDynamicProfile(profile, profileId, routes)])),
    budget: parseDynamicBudget(requireRecord(value, "budget", "dynamic")),
    limits: parseDynamicLimits(value["limits"]),
    denyHosts: denyHosts as string[],
  };
}

/**
 * `router.environment`（`docs/mainnet-public-i1-design.md` §1.1）。省略時 `testnet`。値を検査するだけで、testnet の解析結果には欄を足さない
 * （省略した設定の結果・golden・指紋は今と同じ）。`router` が object でなければ `testnet`（今の解析が今の文言で落とす）。
 */
export function routerEnvironmentOf(raw: unknown): "testnet" | "mainnet" {
  if (!isRecord(raw)) return "testnet";
  const value = raw["environment"];
  if (value === undefined || value === "testnet") return "testnet";
  if (value === "mainnet") return "mainnet";
  throw new ConfigError('router.environment must be "testnet" or "mainnet" when present');
}

/**
 * 本番の拒否（設計 §6「組み上がるまで起動しない」。P-T13 まで外さない）: mainnet の形を持たない束（本番の束）では `environment: "mainnet"` を拒む。
 * 設定・env の中身を読む前に呼ぶ。
 */
export function refuseMainnetWithoutShape(constants: DeploymentConstants): NonNullable<DeploymentConstants["mainnetShape"]> {
  if (constants.mainnetShape === undefined) {
    throw new ConfigError('router.environment "mainnet" is refused: mainnet is not enabled in this build');
  }
  return constants.mainnetShape;
}

/**
 * allowlist・上限・canonical だけを持つ非秘密の構成ファイル（testnet の形）。
 * `router.environment: "mainnet"` は testnet の解析に入る前に振り分ける: 本番の束では拒み、mainnet の形の束では mainnet の検査（`parseMainnetRouterConfig`）を
 * 全て通す。通っても結果は `RouterConfig`（testnet の型）にはならないので拒む（mainnet の形は `parseMainnetRouterConfig` で読む）。
 */
export function parseRouterConfig(raw: unknown, options: RouterConfigOptions = {}): RouterConfig {
  if (routerEnvironmentOf(raw) === "mainnet") {
    // 本番の拒否は `parseMainnetRouterConfig` の最初（設定の中身を読む前）。
    parseMainnetRouterConfig(raw, options.constants ?? PRODUCTION_DEPLOYMENT_CONSTANTS, options.networks ?? KNOWN_NETWORKS);
    throw mainnetConfigNotTestnetError();
  }
  const router = parseRouterConfigUnchecked(raw);
  if (options.networks !== undefined) {
    validateRouterConfigAgainstTable(router, options.networks);
    return withDestinationDecimals(router, options.networks);
  }
  // 表との照合は任意だが、mainnet の network の拒否は任意にしない（設計 §1.1）: 表を渡さない呼び出し（`tools/refunds.ts` など）は本番の表で照らす。
  assertNoMainnetNetwork(router, KNOWN_NETWORKS);
  return router;
}

/** 表で検証した後に、各 route の宛先の桁を表から写す（検証は済んでいるので無ければそのまま）。 */
function withDestinationDecimals(router: RouterConfig, networks: readonly KnownNetwork[]): RouterConfig {
  const routes = Object.fromEntries(
    Object.entries(router.routes).map(([routeId, route]) => {
      const entry = knownNetworkOf(networks, route.destination.network);
      const asset = entry === undefined ? undefined : knownAssetOf(entry, route.destination.asset);
      return [routeId, asset === undefined ? route : { ...route, destination: { ...route.destination, decimals: asset.decimals } }];
    }),
  );
  return { ...router, routes };
}

/**
 * 表との照合（multirail 設計 §1）。範囲は x402／mpp の受信（`sourceRail`）と x402／mpp の送信（`rail`）だけ。
 * `subetha` 受信（既定）と rail 未指定の route は今の検査のまま。静的 route の destination は network・向き・資産・受取先の形、
 * source と動的プロファイルはそれに桁（x402 送信は EVM の `tokenDomain`、SVM の `tokenProgram`）を足して見る。
 */
export function validateRouterConfigAgainstTable(router: RouterConfig, networks: readonly KnownNetwork[]): void {
  for (const route of Object.values(router.routes)) {
    const at = `routes.${route.routeId}`;
    // `subetha-exact` も表で照合する（資産単位の上書きで zUSDC@84532 だけが通る。要件 NFR-1）。
    if (route.sourceRail === "x402" || route.sourceRail === "mpp" || route.sourceRail === SUBETHA_EXACT_RAIL) {
      validateTermsAgainstTable(`${at}.source`, { direction: "inbound", rail: route.sourceRail, network: route.source.network, asset: route.source.asset, decimals: route.source.decimals, ...(route.source.payTo === undefined ? {} : { payTo: route.source.payTo }) }, networks);
    }
    if (route.rail === "x402" || route.rail === "mpp") {
      validateTermsAgainstTable(`${at}.destination`, { direction: "outbound", rail: route.rail, network: route.destination.network, asset: route.destination.asset, payTo: route.destination.payTo }, networks);
    }
  }
  for (const profile of Object.values(router.dynamic?.profiles ?? {})) {
    const at = `dynamic.profiles.${profile.profileId}`;
    if (profile.sourceRail === "subetha") {
      // SubEtha V2（burn-sale）受信は zERC20 の表（`SUBETHA_ZERC20_ASSETS`）が権威（受信の表の `inbound` は x402/mpp の列挙。静的 route の subetha と同じ扱い）。
      const known = SUBETHA_ZERC20_ASSETS.find((entry) => entry.network === profile.source.network && entry.token.toLowerCase() === profile.source.asset.toLowerCase());
      if (known === undefined) throw new ConfigError(`${at}.source: subetha inbound requires a known zERC20 asset`);
      if (profile.source.decimals !== known.decimals) throw new ConfigError(`${at}.source.decimals does not match the zERC20 table`);
    } else if (profile.sourceRail === SUBETHA_EXACT_RAIL) {
      // 表の資産単位の上書きで zUSDC@84532 だけが通る（静的 route と同じ）。受取先は注文ごとに Coordinator が決めるので照合しない（`source.payTo` は使わない飾り）。
      validateTermsAgainstTable(`${at}.source`, { direction: "inbound", rail: profile.sourceRail, network: profile.source.network, asset: profile.source.asset, decimals: profile.source.decimals }, networks);
    } else validateTermsAgainstTable(`${at}.source`, { direction: "inbound", rail: profile.sourceRail, network: profile.source.network, asset: profile.source.asset, decimals: profile.source.decimals, payTo: profile.source.payTo }, networks);
    validateTermsAgainstTable(`${at}.destination`, {
      direction: "outbound",
      rail: profile.rail,
      network: profile.destination.network,
      asset: profile.destination.asset,
      decimals: profile.destination.decimals,
      // mpp 送信の `feeAsset` は送信資産そのものに限る（`parseDynamicProfile`）ので、資産の照合で一緒に決まる。
      ...(profile.destination.tokenDomain === undefined ? {} : { tokenDomain: profile.destination.tokenDomain }),
      ...(profile.destination.tokenProgram === undefined ? {} : { tokenProgram: profile.destination.tokenProgram }),
    }, networks);
  }
  // この口（handover）のプロファイルも動的と同じ表の検査（受信の rail・資産・桁・受取先、送信の x402・資産・桁・domain）。
  // 上流が MPP のプロファイルは、送信の mpp・資産・桁を同じ表で照合する（network は解析で Moderato に固定。表の Moderato の資産は pathUSD だけなので、組は
  // Base Sepolia の USDC／zUSDC → Moderato の pathUSD に決まる。`feeAsset` は送信資産そのものに限るので資産の照合で一緒に決まる）。
  (router.handover?.profiles ?? []).forEach((profile, index) => {
    const at = `handover.profiles[${index}]`;
    validateTermsAgainstTable(`${at}.source`, { direction: "inbound", rail: profile.sourceRail, network: profile.source.network, asset: profile.source.asset, decimals: profile.source.decimals, ...(profile.source.payTo === undefined ? {} : { payTo: profile.source.payTo }) }, networks);
    if (profile.rail === "mpp") {
      validateTermsAgainstTable(`${at}.destination`, { direction: "outbound", rail: profile.rail, network: profile.destination.network, asset: profile.destination.asset, decimals: profile.destination.decimals }, networks);
    } else {
      validateTermsAgainstTable(`${at}.destination`, { direction: "outbound", rail: profile.rail, network: profile.destination.network, asset: profile.destination.asset, decimals: profile.destination.decimals, tokenDomain: profile.destination.tokenDomain }, networks);
    }
  });
  assertNoMainnetNetwork(router, networks);
}

/**
 * testnet の設定（この型の設定は全て testnet）は、表で `mainnet` の network を参照できない（`docs/mainnet-public-i1-design.md` §1.1。
 * 印の無い mainnet の設定を通す例外は作らない）。範囲は network を名指す全ての欄: 静的 route・動的プロファイル（秘匿のプロファイルを含む）・この口の
 * プロファイルの受信と送信、静的・動的・この口の予算の区分。`x402.inboundFacilitators` と `x402.inboundEvidence` の鍵は `assertNoMainnetX402Keys`。表に無い network は
 * ここでは見ない（ほかの検査が決める）。ほかの検査の後に置く（既存の拒否の文言を変えない。新しい拒否は、ほかで受け入れられていた設定にだけ出る）。
 */
export function assertNoMainnetNetwork(router: RouterConfig, networks: readonly KnownNetwork[]): void {
  const referenced: { readonly at: string; readonly network: string }[] = [];
  const buckets = (at: string, budget: BudgetLimits | undefined): void => {
    (budget?.buckets ?? []).forEach((bucket, index) => referenced.push({ at: `${at}.buckets[${index}]`, network: bucket.network }));
  };
  buckets("budget", router.budget);
  buckets("dynamic.budget", router.dynamic?.budget);
  buckets("handover.budget", router.handover?.budget);
  for (const route of Object.values(router.routes)) {
    referenced.push({ at: `routes.${route.routeId}.source`, network: route.source.network }, { at: `routes.${route.routeId}.destination`, network: route.destination.network });
  }
  for (const profile of Object.values(router.dynamic?.profiles ?? {})) {
    referenced.push({ at: `dynamic.profiles.${profile.profileId}.source`, network: profile.source.network }, { at: `dynamic.profiles.${profile.profileId}.destination`, network: profile.destination.network });
  }
  (router.handover?.profiles ?? []).forEach((profile, index) => {
    referenced.push({ at: `handover.profiles[${index}].source`, network: profile.source.network }, { at: `handover.profiles[${index}].destination`, network: profile.destination.network });
  });
  for (const { at, network } of referenced) {
    if (knownNetworkOf(networks, network)?.environment === "mainnet") {
      throw new ConfigError(`${at}.network is a mainnet network in a testnet config (mixed networks are not allowed; router.environment is "testnet")`);
    }
  }
}

/**
 * `x402` の節で鍵が network を名指す欄: `inboundFacilitators`（使わない facilitator でも）と `inboundEvidence`（testnet の解析は読まない）。
 * 表で mainnet なら testnet の設定では拒む。節・欄が無い、object でない場合は何もしない（形の検査はほかが決める。今の挙動を変えない）。鍵は値として出さない。
 */
function assertNoMainnetX402Keys(x402: unknown, networks: readonly KnownNetwork[]): void {
  if (!isRecord(x402)) return;
  for (const field of ["inboundFacilitators", "inboundEvidence"] as const) {
    const section = x402[field];
    if (!isRecord(section)) continue;
    Object.keys(section).forEach((network, index) => {
      if (knownNetworkOf(networks, network)?.environment === "mainnet") {
        throw new ConfigError(`x402.${field}[#${index + 1}] is a mainnet network in a testnet config (mixed networks are not allowed; router.environment is "testnet")`);
      }
    });
  }
}

function parseRouterConfigUnchecked(raw: unknown): RouterConfig {
  if (!isRecord(raw)) {
    throw new ConfigError("router must be an object");
  }
  const routes = requireRecord(raw, "routes", "router");
  const entries = Object.entries(routes);
  if (entries.length === 0) {
    throw new ConfigError("router.routes must not be empty");
  }
  const dynamic = raw["dynamic"] === undefined ? undefined : parseDynamic(raw["dynamic"], routes);
  // `sourceRail: subetha` の動的プロファイルは秘匿購入の allowlist にだけ開く（通常の動的購入には載せない。v1.3 SR-V1）。
  if (dynamic !== undefined) {
    const privateProfiles = isRecord(raw["private"]) && Array.isArray(raw["private"]["profiles"]) ? (raw["private"]["profiles"] as unknown[]) : [];
    for (const profile of Object.values(dynamic.profiles)) {
      if (profile.sourceRail === "subetha" && !privateProfiles.includes(profile.profileId)) {
        throw new ConfigError(`dynamic.profiles.${profile.profileId}: sourceRail "subetha" is only allowed for profiles listed in private.profiles`);
      }
      // `subetha-exact` 受信の動的プロファイルも秘匿購入にだけ開く（`docs/private-subetha-exact-design.md` §1。通常の動的購入は対象外のまま）。
      if (profile.sourceRail === SUBETHA_EXACT_RAIL && !privateProfiles.includes(profile.profileId)) {
        throw new ConfigError(`dynamic.profiles.${profile.profileId}: sourceRail "subetha-exact" is only allowed for profiles listed in private.profiles`);
      }
    }
  }
  const approvalTtlMs = requireNumber(raw, "approvalTtlMs", "router");
  const parsedRoutes = Object.fromEntries(entries.map(([routeId, route]) => [routeId, parseRoute(route, routeId)]));
  const budget = parseBudget(requireRecord(raw, "budget", "router"));
  assertPricingBudget(parsedRoutes, budget);
  return {
    approvalTtlMs,
    routes: parsedRoutes,
    budget,
    ...(dynamic === undefined ? {} : { dynamic }),
    ...(raw["private"] === undefined ? {} : { private: parsePrivate(raw["private"], dynamic) }),
    // 無指定なら欄そのものが無い（解析結果は今までと同じ。要件 SR-H2）。
    ...(raw["handover"] === undefined ? {} : { handover: parseHandover(raw["handover"], parsedRoutes, dynamic) }),
    // 無指定なら欄そのものが無い（= `policy: "none"`。解析結果は今までと同じ）。
    ...(raw["refunds"] === undefined ? {} : { refunds: parseRefunds(raw["refunds"]) }),
  };
}

/** 返金の方針（`docs/refund-design.md` §9）。`manual` は返金用の連絡先が必須。知らない欄は拒否する（書き間違いで方針が既定に落ちないように）。 */
export function parseRefunds(raw: unknown): RefundsConfig {
  if (!isRecord(raw)) throw new ConfigError("router.refunds must be an object");
  for (const key of Object.keys(raw)) {
    if (key !== "policy" && key !== "contact") throw new ConfigError(`router.refunds.${key} is not a known field`);
  }
  const policy = raw["policy"];
  if (policy !== "none" && policy !== "manual") throw new ConfigError('router.refunds.policy must be "none" or "manual"');
  const contact = raw["contact"];
  // eslint-disable-next-line no-control-regex
  if (contact !== undefined && (typeof contact !== "string" || contact.trim() === "" || contact.length > 200 || /[\u0000-\u001f\u007f]/.test(contact))) {
    throw new ConfigError("router.refunds.contact must be a non-empty single-line string of at most 200 characters");
  }
  if (policy === "manual" && contact === undefined) throw new ConfigError('router.refunds.contact is required when router.refunds.policy is "manual"');
  return { policy, ...(contact === undefined ? {} : { contact }) };
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
/** 秘匿購入の受信レグは本 v1 では x402 の Base Sepolia USDC だけ（要件 FR-Z13、Z1〜Z3）。 */
export const PRIVATE_INBOUND_NETWORK = "eip155:84532";
/** Node の setTimeout の上限（2^31−1 ms）。秘匿購入の期限はこれ以下。 */
export const MAX_TIMER_DURATION_MS = 2_147_483_647;
export const PRIVATE_INBOUND_ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";

function requirePositiveInt(source: Record<string, unknown>, key: string, at: string, fallback: number | undefined): number {
  const value = source[key] ?? fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new ConfigError(`${at}.${key} must be a positive integer`);
  }
  return value;
}

/**
 * `router.private`（`docs/zktls-router-design.md` §9、要件 FR-Z12・FR-Z13・FR-Z28）。既定値は `DEFAULT_PRIVATE_CONFIG`。
 * `profiles` は動的プロファイルに存在し、**受信**が x402 の Base Sepolia USDC、**送信**が x402（EVM、`tokenDomain` あり）か mpp（Tempo = EVM の family、`feeAsset`・`maxFee` あり）
 * であること。`verifierListen` は `127.0.0.1:0` だけ。trust は設定に無い（`mozilla` 固定）。
 */
/** burn-sale の承認期限の下限と上限（FR-H1）。上限は quote ledger が受ける期限の上限（`MAX_QUOTE_LIFETIME_MS` = 1 日、`src/core/quote-ledger.ts`）と同じ値。 */
export const BURN_SALE_APPROVAL_TTL_MIN_MS = 60_000;
export const BURN_SALE_APPROVAL_TTL_MAX_MS = 86_400_000;

/** FR-H1 の検査の表: 明示の値は常に [MIN, MAX]。subetha があれば `cap = min(retentionMs, MAX)` も見て、`cap < MIN` は省略でも拒む。省略時は `min(既定, cap)`。 */
function burnSaleApprovalTtlOf(raw: Record<string, unknown>, at: string, retentionMs: number, usesSubetha: boolean): number {
  const key = "burnSaleApprovalTtlMs";
  const explicit = raw[key];
  if (explicit !== undefined && (typeof explicit !== "number" || !Number.isSafeInteger(explicit) || explicit < BURN_SALE_APPROVAL_TTL_MIN_MS || explicit > BURN_SALE_APPROVAL_TTL_MAX_MS)) {
    throw new ConfigError(`${at}.${key} must be an integer between ${String(BURN_SALE_APPROVAL_TTL_MIN_MS)} and ${String(BURN_SALE_APPROVAL_TTL_MAX_MS)} ms`);
  }
  if (!usesSubetha) return explicit === undefined ? DEFAULT_PRIVATE_CONFIG.burnSaleApprovalTtlMs : explicit;
  const cap = Math.min(retentionMs, BURN_SALE_APPROVAL_TTL_MAX_MS);
  if (cap < BURN_SALE_APPROVAL_TTL_MIN_MS) {
    throw new ConfigError(`${at}.retentionMs is too short for a burn-sale approval window (subetha profiles need at least ${String(BURN_SALE_APPROVAL_TTL_MIN_MS)} ms)`);
  }
  if (explicit === undefined) return Math.min(DEFAULT_PRIVATE_CONFIG.burnSaleApprovalTtlMs, cap);
  if (explicit > cap) throw new ConfigError(`${at}.${key} must be at most retentionMs (${String(cap)} ms)`);
  return explicit;
}

function parsePrivate(raw: unknown, dynamic: DynamicConfig | undefined): PrivateConfig {
  const at = "private";
  if (!isRecord(raw)) {
    throw new ConfigError(`${at} must be an object`);
  }
  if (Object.hasOwn(raw, "trust")) {
    throw new ConfigError(`${at}.trust is not a field (trust is fixed to mozilla; the test trust is injected only by test capabilities)`);
  }
  if (dynamic === undefined) {
    throw new ConfigError(`${at} requires router.dynamic (private profiles are dynamic profiles)`);
  }
  const deliveryBin = requireString(raw, "deliveryBin", at);
  const srsPath = requireString(raw, "srsPath", at);
  const deliveryBinSha256 = requireString(raw, "deliveryBinSha256", at);
  const srsSha256 = requireString(raw, "srsSha256", at);
  if (!SHA256_HEX.test(deliveryBinSha256) || !SHA256_HEX.test(srsSha256)) {
    throw new ConfigError(`${at}.deliveryBinSha256 and ${at}.srsSha256 must be lowercase sha256 hex`);
  }
  if (!path.isAbsolute(deliveryBin) || !path.isAbsolute(srsPath)) {
    throw new ConfigError(`${at}.deliveryBin and ${at}.srsPath must be absolute paths`);
  }
  const profiles = raw["profiles"];
  if (!Array.isArray(profiles) || profiles.length === 0 || profiles.some((id) => typeof id !== "string" || id === "")) {
    throw new ConfigError(`${at}.profiles must be a non-empty array of dynamic profile ids`);
  }
  if (new Set(profiles).size !== profiles.length) {
    throw new ConfigError(`${at}.profiles must not repeat a profile id`);
  }
  for (const profileId of profiles as string[]) {
    const profile = dynamic.profiles[profileId];
    if (profile === undefined) {
      throw new ConfigError(`${at}.profiles: ${profileId} is not a dynamic profile`);
    }
    // 受信は x402 の Base Sepolia USDC か、SubEtha V2 burn-sale（Sepolia の zERC20 の表）だけ（FR-Z13、v1.3 FR-V2）。
    const x402Inbound = profile.sourceRail === "x402" && profile.source.network === PRIVATE_INBOUND_NETWORK && profile.source.asset.toLowerCase() === PRIVATE_INBOUND_ASSET.toLowerCase();
    const subethaInbound = profile.sourceRail === "subetha" && SUBETHA_ZERC20_ASSETS.some((entry) => entry.network === profile.source.network && entry.token.toLowerCase() === profile.source.asset.toLowerCase());
    // `subetha-exact`（zUSDC@84532）: network と資産は表の照合（`validateRouterConfigAgainstTable`）が決める。合成レールでは `parseSynthetic` が止める。
    const exactInbound = profile.sourceRail === SUBETHA_EXACT_RAIL;
    if (!x402Inbound && !subethaInbound && !exactInbound) {
      throw new ConfigError(`${at}.profiles: ${profileId} must receive x402 on ${PRIVATE_INBOUND_NETWORK} (USDC) or subetha on a known zERC20 asset in this version`);
    }
    if (profile.rail === "x402") {
      if (networkFamilyOf(profile.destination.network) !== "evm" || profile.destination.tokenDomain === undefined) {
        throw new ConfigError(`${at}.profiles: ${profileId} must pay x402 on an EVM network with a tokenDomain`);
      }
    } else if (networkFamilyOf(profile.destination.network) !== "evm" || profile.destination.feeAsset === undefined || profile.destination.maxFee === undefined) {
      throw new ConfigError(`${at}.profiles: ${profileId} must pay MPP on Tempo (EVM family) with feeAsset and maxFee (pull)`);
    }
  }
  const mpcProfiles = raw["mpcProfiles"];
  if (mpcProfiles !== undefined) {
    if (!Array.isArray(mpcProfiles) || mpcProfiles.some((id) => typeof id !== "string" || id === "" || !(profiles as string[]).includes(id)) || new Set(mpcProfiles).size !== mpcProfiles.length) {
      throw new ConfigError(`${at}.mpcProfiles must be a subset of ${at}.profiles without repeats`);
    }
  }
  const verifierListen = (raw["verifierListen"] ?? DEFAULT_PRIVATE_CONFIG.verifierListen) as unknown;
  if (verifierListen !== "127.0.0.1:0") {
    throw new ConfigError(`${at}.verifierListen must be "127.0.0.1:0" (loopback only)`);
  }
  const workDir = raw["workDir"] === undefined ? DEFAULT_PRIVATE_CONFIG.workDir : raw["workDir"];
  if (typeof workDir !== "string" || workDir === "") {
    throw new ConfigError(`${at}.workDir must be a non-empty string`);
  }
  const lifetimes = raw["minCredentialLifetimeMs"] === undefined ? {} : raw["minCredentialLifetimeMs"];
  if (!isRecord(lifetimes)) {
    throw new ConfigError(`${at}.minCredentialLifetimeMs must be an object`);
  }
  const defaults = DEFAULT_PRIVATE_CONFIG;
  const parsed: PrivateConfig = {
    deliveryBin,
    deliveryBinSha256,
    srsPath,
    srsSha256,
    profiles: [...(profiles as string[])],
    verifierListen: "127.0.0.1:0",
    sessionTimeoutMs: requirePositiveInt(raw, "sessionTimeoutMs", at, defaults.sessionTimeoutMs),
    attestTimeoutMs: requirePositiveInt(raw, "attestTimeoutMs", at, defaults.attestTimeoutMs),
    verifyTimeoutMs: requirePositiveInt(raw, "verifyTimeoutMs", at, defaults.verifyTimeoutMs),
    minCredentialLifetimeMs: { x402: requirePositiveInt(lifetimes, "x402", `${at}.minCredentialLifetimeMs`, defaults.minCredentialLifetimeMs.x402), mpp: requirePositiveInt(lifetimes, "mpp", `${at}.minCredentialLifetimeMs`, defaults.minCredentialLifetimeMs.mpp) },
    minSessionRemainingMs: requirePositiveInt(raw, "minSessionRemainingMs", at, defaults.minSessionRemainingMs),
    workDir,
    retentionMs: requirePositiveInt(raw, "retentionMs", at, defaults.retentionMs),
    burnSaleApprovalTtlMs: burnSaleApprovalTtlOf(raw, at, requirePositiveInt(raw, "retentionMs", at, defaults.retentionMs), (profiles as string[]).some((id) => dynamic.profiles[id]?.sourceRail === "subetha")),
    maxConcurrentSessions: requirePositiveInt(raw, "maxConcurrentSessions", at, defaults.maxConcurrentSessions),
    maxConcurrentVerifications: requirePositiveInt(raw, "maxConcurrentVerifications", at, defaults.maxConcurrentVerifications),
    maxQueuedVerifications: requirePositiveInt(raw, "maxQueuedVerifications", at, defaults.maxQueuedVerifications),
    maxIntentBytes: requirePositiveInt(raw, "maxIntentBytes", at, defaults.maxIntentBytes),
    maxBundleBytes: requirePositiveInt(raw, "maxBundleBytes", at, defaults.maxBundleBytes),
    maxRecordBytes: requirePositiveInt(raw, "maxRecordBytes", at, defaults.maxRecordBytes),
    maxChildOutputBytes: requirePositiveInt(raw, "maxChildOutputBytes", at, defaults.maxChildOutputBytes),
    maxRetainedBytes: requirePositiveInt(raw, "maxRetainedBytes", at, defaults.maxRetainedBytes),
    maxRetainedPurchases: requirePositiveInt(raw, "maxRetainedPurchases", at, defaults.maxRetainedPurchases),
    // 書かれたときだけ載せる（省略時の解析結果は本増分の前と同じ）。
    ...(mpcProfiles === undefined ? {} : { mpcProfiles: [...(mpcProfiles as string[])] }),
  };
  // record は attest と検証が終わるまで取得できること（設計 §3.5）: 保持期限 ≥ attest の期限 + 検証の上限。
  if (parsed.retentionMs < parsed.attestTimeoutMs + parsed.verifyTimeoutMs) {
    throw new ConfigError(`${at}.retentionMs must be at least attestTimeoutMs + verifyTimeoutMs`);
  }
  // 期限は Node の timer の上限（2^31−1 ms ≈ 24.8 日）の内側（上限を越える値は即座の満了に化ける。core は刻んで待つが、設定でも閉じる）。
  for (const [key, value] of [["sessionTimeoutMs", parsed.sessionTimeoutMs], ["attestTimeoutMs", parsed.attestTimeoutMs], ["verifyTimeoutMs", parsed.verifyTimeoutMs], ["retentionMs", parsed.retentionMs], ["minSessionRemainingMs", parsed.minSessionRemainingMs], ["minCredentialLifetimeMs.x402", parsed.minCredentialLifetimeMs.x402], ["minCredentialLifetimeMs.mpp", parsed.minCredentialLifetimeMs.mpp]] as const) {
    if (value > MAX_TIMER_DURATION_MS) {
      throw new ConfigError(`${at}.${key} must be at most ${String(MAX_TIMER_DURATION_MS)} ms`);
    }
  }
  return parsed;
}

/** `id:token,id:token` 形式。token は解析するだけで、どこにも出力しない。 */
export function parsePrincipals(raw: string | undefined): ReadonlyMap<string, string> {
  const principals = new Map<string, string>();
  for (const entry of (raw ?? "").split(",")) {
    const trimmed = entry.trim();
    if (trimmed === "") {
      continue;
    }
    const separator = trimmed.indexOf(":");
    const id = separator === -1 ? "" : trimmed.slice(0, separator).trim();
    const token = separator === -1 ? "" : trimmed.slice(separator + 1).trim();
    if (id === "" || token === "") {
      throw new ConfigError("ROUTER_PRINCIPAL_TOKENS entries must be <principalId>:<token>");
    }
    if (principals.has(id)) {
      throw new ConfigError("ROUTER_PRINCIPAL_TOKENS has a duplicate principalId");
    }
    principals.set(id, token);
  }
  if (principals.size === 0) {
    throw new ConfigError("ROUTER_PRINCIPAL_TOKENS must define at least one principal");
  }
  return principals;
}

function parseSynthetic(raw: unknown, router: RouterConfig): SyntheticRailsConfig {
  if (!isRecord(raw)) {
    throw new ConfigError("synthetic section is required when ROUTER_ADAPTER_MODE=synthetic");
  }
  // 合成レールに `subetha-exact` は無い。synthetic は表の照合も `inboundByRoute` も通らないので、ここで明示に止める（タスク「有効化の境界」）。
  for (const route of Object.values(router.routes)) {
    if (route.sourceRail === SUBETHA_EXACT_RAIL) {
      throw new ConfigError(`routes.${route.routeId}.sourceRail "subetha-exact" is not available with the synthetic rails`);
    }
  }
  for (const profile of Object.values(router.dynamic?.profiles ?? {})) {
    if (profile.sourceRail === SUBETHA_EXACT_RAIL) {
      throw new ConfigError(`dynamic.profiles.${profile.profileId}.sourceRail "subetha-exact" is not available with the synthetic rails`);
    }
  }
  const upstreams = requireRecord(raw, "upstreams", "synthetic");
  const resolved: Record<string, string> = {};
  for (const routeId of Object.keys(router.routes)) {
    const upstream = upstreams[routeId];
    if (typeof upstream !== "string" || upstream === "") {
      throw new ConfigError(`synthetic.upstreams.${routeId} is required for every route`);
    }
    resolved[routeId] = assertLoopbackUrl(upstream, `synthetic.upstreams.${routeId}`);
  }
  const crashBarrierPath = raw["crashBarrierPath"];
  if (crashBarrierPath !== undefined && (typeof crashBarrierPath !== "string" || crashBarrierPath === "")) {
    throw new ConfigError("synthetic.crashBarrierPath must be a non-empty string when present");
  }
  return {
    facilitatorUrl: assertLoopbackUrl(
      requireString(raw, "facilitatorUrl", "synthetic"),
      "synthetic.facilitatorUrl",
    ),
    upstreams: resolved,
    ...(crashBarrierPath === undefined ? {} : { crashBarrierPath }),
  };
}

/** 実レールの接続先は絶対 http(s) URL。上流 canonical はクエリを持たない。 */
export function assertAbsoluteHttpUrl(raw: string, at: string, allowQuery = false): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`${at} must be an absolute URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConfigError(`${at} must use http(s)`);
  }
  if (!allowQuery && url.search !== "") {
    throw new ConfigError(`${at} must not carry a query`);
  }
  // `user:pass@host` は曖昧さを持ち込む（どこが権威ある host か読み手で変わる）。
  // 既存運用の資格情報は**パスに入る**（`docs/DEPLOY.md`）ので、ここを拒否しても壊れない。
  if (url.username !== "" || url.password !== "") {
    throw new ConfigError(`${at} must not carry userinfo`);
  }
  // fragment はサーバへ送られないので、設定値に書かれていれば設定ミス。
  // **空の fragment（末尾 `#`）は `url.hash` が空文字**になるため、
  // パース結果ではなく**生の文字列に区切り子があるか**で見る（レビュー指摘4）。
  if (url.hash !== "" || raw.includes("#")) {
    throw new ConfigError(`${at} must not carry a fragment`);
  }
  return url.toString();
}

/**
 * 実レールの構成（`ROUTER_ADAPTER_MODE=real`）。合成セクションは読まない。
 * 署名能力は構成ファイルからは読み込まない（任意のプラグイン読み込みをしない）。
 */
/**
 * `subetha-exact` の env と設定（設計 §5.2）。route があれば URL と token ファイルの両方が必須。route が無ければ、両方あるときだけ読み、片方だけなら `ConfigError`、
 * 無ければ `undefined`（何も変わらない。要件 FR-1）。値はメッセージに出さない。
 */
function parseSubethaExact(
  rawSection: unknown,
  router: RouterConfig,
  env: Readonly<Record<string, string | undefined>>,
): SubethaExactConfig | undefined {
  // この口（handover）の zUSDC のプロファイルも、静的 route と同じく Coordinator の env を要る（`docs/credential-handover-design.md` §5.2）。
  const hasRoute =
    Object.values(router.routes).some((route) => route.sourceRail === SUBETHA_EXACT_RAIL) ||
    (router.handover?.profiles ?? []).some((profile) => profile.sourceRail === SUBETHA_EXACT_RAIL) ||
    // 秘匿購入のプロファイルがこの rail で受けるときも同じ（`docs/private-subetha-exact-design.md` §3）。
    Object.values(router.dynamic?.profiles ?? {}).some((profile) => profile.sourceRail === SUBETHA_EXACT_RAIL);
  const urlRaw = env[SUBETHA_EXACT_FACILITATOR_URL_ENV];
  const tokenFile = env[SUBETHA_EXACT_TOKEN_FILE_ENV];
  const hasUrl = urlRaw !== undefined && urlRaw !== "";
  const hasToken = tokenFile !== undefined && tokenFile !== "";
  if (!hasRoute && !hasUrl && !hasToken) {
    if (rawSection !== undefined) throw new ConfigError("subethaExact section is only allowed with a subetha-exact route or its env");
    return undefined;
  }
  if (!hasUrl) throw new ConfigError(`${SUBETHA_EXACT_FACILITATOR_URL_ENV} is required when a route uses sourceRail "subetha-exact" (or when ${SUBETHA_EXACT_TOKEN_FILE_ENV} is set)`);
  if (!hasToken) throw new ConfigError(`${SUBETHA_EXACT_TOKEN_FILE_ENV} is required when a route uses sourceRail "subetha-exact" (or when ${SUBETHA_EXACT_FACILITATOR_URL_ENV} is set)`);
  const facilitator = parseSubethaExactFacilitatorUrl(urlRaw);
  if (facilitator === undefined) {
    throw new ConfigError(`${SUBETHA_EXACT_FACILITATOR_URL_ENV} must be https://facilitator-testnet.subethalabs.com/p/<id> (or a loopback URL for fixtures), without query, userinfo or fragment`);
  }
  const settleRaw = env[SUBETHA_EXACT_SETTLE_FACILITATOR_URL_ENV];
  const settleFacilitator = parseSubethaExactSettleFacilitatorUrl(settleRaw === undefined || settleRaw === "" ? SUBETHA_EXACT_SETTLE_FACILITATOR_DEFAULT_URL : settleRaw);
  if (settleFacilitator === undefined) {
    throw new ConfigError(`${SUBETHA_EXACT_SETTLE_FACILITATOR_URL_ENV} must be an https URL on an allowed x402 facilitator host (or a loopback URL for fixtures), without query, userinfo or fragment`);
  }
  // settle 先の token と host の組（`docs/exact-settle-facilitator-design.md` §1）。loopback（fixture）は任意。値は出さない。
  const settleTokenRaw = env[SUBETHA_EXACT_SETTLE_TOKEN_FILE_ENV];
  const settleTokenFile = settleTokenRaw === undefined || settleTokenRaw === "" ? undefined : settleTokenRaw;
  if (SUBETHA_EXACT_OWN_SETTLE_HOSTS.has(settleFacilitator.host)) {
    if (settleTokenFile === undefined) throw new ConfigError(`${SUBETHA_EXACT_SETTLE_TOKEN_FILE_ENV} is required when ${SUBETHA_EXACT_SETTLE_FACILITATOR_URL_ENV} is the SubEtha settle facilitator`);
  } else if (!settleFacilitator.loopback && settleTokenFile !== undefined) {
    throw new ConfigError(`${SUBETHA_EXACT_SETTLE_TOKEN_FILE_ENV} is only allowed when ${SUBETHA_EXACT_SETTLE_FACILITATOR_URL_ENV} is the SubEtha settle facilitator`);
  }
  const offerSeconds = parseOfferSeconds(env[SUBETHA_EXACT_OFFER_SECONDS_ENV], SUBETHA_EXACT_OFFER_SECONDS_ENV);
  let limits: SubethaExactLimits = SUBETHA_EXACT_DEFAULT_LIMITS;
  let unansweredVerifyIsUnknown = false;
  let budgetGate = false;
  if (rawSection !== undefined) {
    if (!isRecord(rawSection)) throw new ConfigError("subethaExact must be an object when present");
    const rawLimits = rawSection["limits"];
    if (rawLimits !== undefined) {
      if (!isRecord(rawLimits)) throw new ConfigError("subethaExact.limits must be an object when present");
      const read = (key: "maxRequestsTotal" | "maxUnresolved" | "requestsPerMinute"): number => {
        const value = rawLimits[key];
        if (value === undefined) return SUBETHA_EXACT_DEFAULT_LIMITS[key];
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) throw new ConfigError(`subethaExact.limits.${key} must be a positive integer`);
        return value;
      };
      // 送信元ごとの上限（任意。`docs/hosted-exact-enable-design.md` §3）。`maxUnresolvedPerSource` は 2 以上。
      const optional = (key: "maxUnresolvedPerSource" | "requestsPerMinutePerSource", min: number): number | undefined => {
        const value = rawLimits[key];
        if (value === undefined) return undefined;
        if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) throw new ConfigError(`subethaExact.limits.${key} must be an integer of at least ${min}`);
        return value;
      };
      const perSourceUnresolved = optional("maxUnresolvedPerSource", 2);
      const perSourceRate = optional("requestsPerMinutePerSource", 1);
      limits = {
        maxRequestsTotal: read("maxRequestsTotal"),
        maxUnresolved: read("maxUnresolved"),
        requestsPerMinute: read("requestsPerMinute"),
        ...(perSourceUnresolved === undefined ? {} : { maxUnresolvedPerSource: perSourceUnresolved }),
        ...(perSourceRate === undefined ? {} : { requestsPerMinutePerSource: perSourceRate }),
      };
      for (const key of Object.keys(rawLimits)) {
        if (!["maxRequestsTotal", "maxUnresolved", "requestsPerMinute", "maxUnresolvedPerSource", "requestsPerMinutePerSource"].includes(key)) throw new ConfigError("subethaExact.limits has an unknown field");
      }
    }
    const rawUnanswered = rawSection["unansweredVerifyIsUnknown"];
    if (rawUnanswered !== undefined && typeof rawUnanswered !== "boolean") throw new ConfigError("subethaExact.unansweredVerifyIsUnknown must be a boolean when present");
    unansweredVerifyIsUnknown = rawUnanswered === true;
    const rawGate = rawSection["budgetGate"];
    if (rawGate !== undefined && typeof rawGate !== "boolean") throw new ConfigError("subethaExact.budgetGate must be a boolean when present");
    budgetGate = rawGate === true;
    for (const key of Object.keys(rawSection)) {
      if (key !== "limits" && key !== "unansweredVerifyIsUnknown" && key !== "budgetGate") throw new ConfigError("subethaExact has an unknown field");
    }
  }
  const formulaRoute = Object.values(router.routes).some((route) => route.pricing !== undefined);
  if (formulaRoute && settleTokenFile === undefined) throw new ConfigError(`${SUBETHA_EXACT_SETTLE_TOKEN_FILE_ENV} is required when a route uses pricing`);
  if (budgetGate && settleTokenFile === undefined) throw new ConfigError(`${SUBETHA_EXACT_SETTLE_TOKEN_FILE_ENV} is required when subethaExact.budgetGate is true`);
  const ethPrice = formulaRoute ? parseEthPrice(env[SUBETHA_EXACT_ETH_PRICE_ENV], env[SUBETHA_EXACT_ETH_PRICE_AT_ENV]) : undefined;
  return { facilitator, settleFacilitator, tokenFile, ...(ethPrice === undefined ? {} : { ethPrice }), ...(settleTokenFile === undefined ? {} : { settleTokenFile }), ...(offerSeconds === undefined ? {} : { offerSeconds }), limits, ...(unansweredVerifyIsUnknown ? { unansweredVerifyIsUnknown: true } : {}), ...(budgetGate ? { budgetGate: true } : {}) };
}

function parseReal(
  raw: unknown,
  router: RouterConfig,
  env: Readonly<Record<string, string | undefined>>,
  networks?: readonly KnownNetwork[],
  subethaExactSection?: unknown,
): RealRailsConfig {
  const subethaExact = parseSubethaExact(subethaExactSection, router, env);
  const inboundFacilitatorUrl = env["ROUTER_X402_INBOUND_FACILITATOR_URL"];
  const inboundOfferSeconds = parseOfferSeconds(
    env["ROUTER_X402_INBOUND_OFFER_SECONDS"],
    "ROUTER_X402_INBOUND_OFFER_SECONDS",
  );
  const mppInboundOfferSeconds = parseOfferSeconds(
    env["ROUTER_MPP_INBOUND_OFFER_SECONDS"],
    "ROUTER_MPP_INBOUND_OFFER_SECONDS",
  );
  const mppInboundSecretRaw = env["ROUTER_MPP_INBOUND_SECRET"];
  let mppInboundSecret: string | undefined;
  if (mppInboundSecretRaw !== undefined && mppInboundSecretRaw !== "") {
    // SDK の要求。短い鍵で HMAC 束縛が弱いまま起動させない。
    if (mppInboundSecretRaw.length < 32) {
      throw new ConfigError("ROUTER_MPP_INBOUND_SECRET must be at least 32 bytes");
    }
    mppInboundSecret = mppInboundSecretRaw;
  }
  const solanaRpcRaw = env["ROUTER_SOLANA_RPC_URL"];
  const solanaRpcUrl = solanaRpcRaw === undefined || solanaRpcRaw === "" ? undefined : assertAbsoluteHttpUrl(solanaRpcRaw, "ROUTER_SOLANA_RPC_URL");
  const mppInboundRpcRaw = env["ROUTER_MPP_INBOUND_RPC_URL"];
  const mppInboundRpcUrl = mppInboundRpcRaw === undefined || mppInboundRpcRaw === "" ? undefined : assertAbsoluteHttpUrl(mppInboundRpcRaw, "ROUTER_MPP_INBOUND_RPC_URL");
  const facilitatorUrl = env["ROUTER_SUBETHA_FACILITATOR_URL"];
  if (facilitatorUrl === undefined || facilitatorUrl === "") {
    throw new ConfigError("ROUTER_SUBETHA_FACILITATOR_URL is required when ROUTER_ADAPTER_MODE=real");
  }
  if (!isRecord(raw)) {
    throw new ConfigError("x402 section is required when ROUTER_ADAPTER_MODE=real");
  }
  const inboundFacilitators = parseInboundFacilitators(raw["inboundFacilitators"], router, inboundFacilitatorUrl, networks);
  const upstreams = requireRecord(raw, "upstreams", "x402");
  const resolved: Record<string, string> = {};
  for (const routeId of Object.keys(router.routes)) {
    const upstream = upstreams[routeId];
    if (typeof upstream !== "string" || upstream === "") {
      throw new ConfigError(`x402.upstreams.${routeId} is required for every route`);
    }
    resolved[routeId] = assertAbsoluteHttpUrl(upstream, `x402.upstreams.${routeId}`);
  }
  return {
    ...(subethaExact === undefined ? {} : { subethaExact }),
    ...(inboundOfferSeconds === undefined ? {} : { x402InboundOfferSeconds: inboundOfferSeconds }),
    ...(mppInboundOfferSeconds === undefined ? {} : { mppInboundOfferSeconds }),
    ...(mppInboundRpcUrl === undefined ? {} : { mppInboundRpcUrl }),
    ...(solanaRpcUrl === undefined ? {} : { solanaRpcUrl }),
    ...(mppInboundSecret === undefined ? {} : { mppInboundSecret }),
    ...(inboundFacilitators === undefined ? {} : { x402InboundFacilitators: inboundFacilitators }),
    ...(inboundFacilitatorUrl === undefined
      ? {}
      : {
          x402InboundFacilitatorUrl: assertAbsoluteHttpUrl(
            inboundFacilitatorUrl,
            "ROUTER_X402_INBOUND_FACILITATOR_URL",
          ),
        }),
    subethaFacilitatorUrl: assertAbsoluteHttpUrl(
      facilitatorUrl,
      "ROUTER_SUBETHA_FACILITATOR_URL",
      true,
    ).replace(/\/$/, ""),
    upstreams: resolved,
  };
}

/**
 * `x402.inboundFacilitators`（multirail 設計 §2）。`network` → `{ kind, url }`。
 * - URL は絶対 http(s)、query・userinfo・fragment 不可（`assertAbsoluteHttpUrl`）
 * - `eip155:84532` は env の担当なので、両方に書けば `config_invalid`
 * - 表（`networks`）があれば、network が表にあり `kind` が表の種類と一致すること、そして x402 受信を使う network ごとに
 *   facilitator があること（`eip155:84532` は env）を要求する
 */
function parseInboundFacilitators(
  raw: unknown,
  router: RouterConfig,
  legacyUrl: string | undefined,
  networks?: readonly KnownNetwork[],
): Readonly<Record<string, X402InboundFacilitator>> | undefined {
  const at = "x402.inboundFacilitators";
  let parsed: Record<string, X402InboundFacilitator> | undefined;
  if (raw !== undefined) {
    if (!isRecord(raw)) {
      throw new ConfigError(`${at} must be an object when present`);
    }
    const table: Record<string, X402InboundFacilitator> = {};
    // 鍵（network）はメッセージに**写さない**（設定の値を起動ログに出さない）。位置は何番目かで示す。
    Object.entries(raw).forEach(([network, value], index) => {
      const here = `${at}[#${index + 1}]`;
      if (!isCaip2Network(network)) {
        throw new ConfigError(`${here}: the key must be a CAIP-2 network (eip155:<id> or solana:<32-char genesis>)`);
      }
      if (!isRecord(value)) {
        throw new ConfigError(`${here} must be an object`);
      }
      const kind = value["kind"];
      if (kind !== "x402" && kind !== "circle") {
        throw new ConfigError(`${here}.kind must be "x402" or "circle"`);
      }
      const url = assertAbsoluteHttpUrl(requireString(value, "url", here), `${here}.url`).replace(/\/$/, "");
      if (network === LEGACY_X402_INBOUND_NETWORK && legacyUrl !== undefined && legacyUrl !== "") {
        throw new ConfigError(`${here} conflicts with ROUTER_X402_INBOUND_FACILITATOR_URL (that env owns ${LEGACY_X402_INBOUND_NETWORK})`);
      }
      if (networks !== undefined) {
        const entry = knownNetworkOf(networks, network);
        if (entry === undefined) {
          throw new ConfigError(`${here}: not a known network`);
        }
        if (entry.x402Facilitator !== kind) {
          throw new ConfigError(`${here}.kind does not match the known network's facilitator kind`);
        }
      }
      table[network] = { kind, url };
    });
    parsed = table;
  }
  if (networks !== undefined) {
    const inboundNetworks = new Set<string>();
    for (const route of Object.values(router.routes)) {
      if (route.sourceRail === "x402") inboundNetworks.add(route.source.network);
    }
    for (const profile of Object.values(router.dynamic?.profiles ?? {})) {
      if (profile.sourceRail === "x402") inboundNetworks.add(profile.source.network);
    }
    // この口（handover）の USDC のプロファイルも、動的の x402 受信と同じく network ごとの facilitator を要る。
    for (const profile of router.handover?.profiles ?? []) {
      if (profile.sourceRail === "x402") inboundNetworks.add(profile.source.network);
    }
    for (const network of inboundNetworks) {
      if (parsed?.[network] !== undefined) continue;
      if (network === LEGACY_X402_INBOUND_NETWORK) {
        if (legacyUrl !== undefined && legacyUrl !== "") continue;
        // 既存の起動失敗の文言を保つ（`src/main.ts` と同じ）。
        throw new ConfigError('ROUTER_X402_INBOUND_FACILITATOR_URL is required when a route uses sourceRail "x402"');
      }
      throw new ConfigError(`${at}: a facilitator is required for every x402 inbound network (missing one)`);
    }
  }
  return parsed;
}

/** 受信 offer の有効期間（秒）。1..3600 の整数だけを受ける。 */
function parseOfferSeconds(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > 3600) {
    throw new ConfigError(`${name} must be an integer in 1..3600`);
  }
  return parsed;
}

export function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new ConfigError("ROUTER_HTTP_PORT must be an integer in 0..65535");
  }
  return port;
}

/**
 * env と非秘密の構成ファイルからランタイム構成を組む。
 * 既定の `ROUTER_ADAPTER_MODE` は `real` で、合成レールへは**落とさない**。
 */
/**
 * `loadRuntimeConfig` の選択肢。`networks` は **real モードのときだけ**使う（synthetic の harness は表の外の network・資産で起動する）。
 * 渡さなければ real モードは `KNOWN_NETWORKS`（本番の表）。試験の起動側は `knownNetworksForTest`（`src/main.ts`）で差し替える。
 */
export interface RuntimeConfigOptions {
  readonly networks?: readonly KnownNetwork[];
  /** 配備の定数の束（`RouterConfigOptions.constants` と同じ。コードからだけ渡す。省けば本番の束）。 */
  readonly constants?: DeploymentConstants;
}

/** 設定ファイルを読む（env は `ROUTER_CONFIG_PATH` だけを見る）。文言は今の `loadRuntimeConfig` のまま。 */
export function readConfigDocument(env: Readonly<Record<string, string | undefined>>, readConfigFile: (path: string) => string): Record<string, unknown> {
  const configPath = env["ROUTER_CONFIG_PATH"];
  if (configPath === undefined || configPath === "") {
    throw new ConfigError("ROUTER_CONFIG_PATH is required");
  }
  let document: unknown;
  try {
    document = JSON.parse(readConfigFile(configPath));
  } catch (error) {
    throw new ConfigError(`ROUTER_CONFIG_PATH could not be read as JSON (${(error as Error).name})`);
  }
  if (!isRecord(document)) {
    throw new ConfigError("config file must contain a JSON object");
  }
  return document;
}

/**
 * testnet の形のランタイム構成（`RuntimeConfig`）。`router.environment: "mainnet"` は testnet の解析の前に振り分け、本番の束では
 * `mainnet is not enabled` で拒む（ほかの env を読む前）。mainnet の形の束では mainnet の検査を全て通し、通っても `RuntimeConfig` にはしない
 * （mainnet の形は `loadMainnetRuntimeConfig`／`loadDeploymentRuntimeConfig`。`src/config-mainnet.ts`）。
 */
export function loadRuntimeConfig(
  env: Readonly<Record<string, string | undefined>>,
  readConfigFile: (path: string) => string,
  options: RuntimeConfigOptions = {},
): RuntimeConfig {
  const document = readConfigDocument(env, readConfigFile);
  if (routerEnvironmentOf(document["router"]) === "mainnet") {
    mainnetRuntimeConfigOfDocument(document, env, options);
    throw mainnetConfigNotTestnetError();
  }
  return testnetRuntimeConfigOfDocument(document, env, options);
}

/**
 * `loadRuntimeConfig` の testnet の本体。直接呼ばれても印 `mainnet` の文書は testnet として読まない（本番の束では `mainnet is not enabled` を先に、
 * mainnet の形の束では mainnet の形の型を使う旨で拒む）。
 */
export function testnetRuntimeConfigOfDocument(
  document: Record<string, unknown>,
  env: Readonly<Record<string, string | undefined>>,
  options: RuntimeConfigOptions,
): RuntimeConfig {
  if (routerEnvironmentOf(document["router"]) === "mainnet") {
    refuseMainnetWithoutShape(options.constants ?? PRODUCTION_DEPLOYMENT_CONSTANTS);
    throw mainnetConfigNotTestnetError();
  }
  const mode = env["ROUTER_ADAPTER_MODE"] ?? "real";
  if (mode !== "real" && mode !== "synthetic") {
    throw new ConfigError("ROUTER_ADAPTER_MODE must be 'real' or 'synthetic'");
  }
  // real モードの既定は本番の表（設計 §1）。試験の起動側は `knownNetworksForTest`（`src/main.ts`）で差し替える。
  const networks = mode === "real" ? (options.networks ?? KNOWN_NETWORKS) : undefined;
  // 表との照合は、実レールの env・設定（facilitator の URL 等）の不足を先に報告してから行う（既存の起動失敗の文言を変えない）。
  // 表の照合と mainnet の network の拒否は下（env の不足の後）。ここでは解析だけ（`parseRouterConfig` の表なしの拒否を先に出さない）。
  const router = parseRouterConfigUnchecked(document["router"]);
  const canonicalBaseUrl = (env["ROUTER_CANONICAL_BASE_URL"] ?? "http://127.0.0.1:8500").replace(
    /\/$/,
    "",
  );
  try {
    new URL(canonicalBaseUrl);
  } catch {
    throw new ConfigError("ROUTER_CANONICAL_BASE_URL must be an absolute URL");
  }

  // 標準入口の公開の基点（任意）: https か loopback の http の origin だけ（path・query・fragment・userinfo なし）。
  const entryBaseRaw = env["ROUTER_X402_ENTRY_BASE_URL"];
  let x402EntryBaseUrl: string | undefined;
  if (entryBaseRaw !== undefined && entryBaseRaw !== "") {
    let parsedEntry: URL;
    try {
      parsedEntry = new URL(entryBaseRaw);
    } catch {
      throw new ConfigError("ROUTER_X402_ENTRY_BASE_URL must be an absolute origin");
    }
    const loopbackHttp = parsedEntry.protocol === "http:" && (parsedEntry.hostname === "127.0.0.1" || parsedEntry.hostname === "localhost" || parsedEntry.hostname === "[::1]");
    if ((parsedEntry.protocol !== "https:" && !loopbackHttp) || parsedEntry.pathname !== "/" || parsedEntry.search !== "" || parsedEntry.hash !== "" || parsedEntry.username !== "" || parsedEntry.password !== "") {
      throw new ConfigError("ROUTER_X402_ENTRY_BASE_URL must be an https origin (or a loopback http origin) without path, query, fragment or userinfo");
    }
    x402EntryBaseUrl = parsedEntry.origin;
  }

  // The facts-only listener (`docs/witness-facts.md` §3): opt-in, its own loopback port.
  const httpPort = parsePort(env["ROUTER_HTTP_PORT"], 8500);
  const factsRaw = env["ROUTER_PRIVATE_FACTS_PORT"];
  let privateFactsPort: number | undefined;
  if (factsRaw !== undefined && factsRaw !== "") {
    const port = /^[0-9]{1,5}$/.test(factsRaw) ? Number(factsRaw) : Number.NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65_535 || port === httpPort) {
      throw new ConfigError("ROUTER_PRIVATE_FACTS_PORT must be an integer in 1..65535 other than ROUTER_HTTP_PORT");
    }
    privateFactsPort = port;
  }
  // 返金の運用者の口（`docs/refund-design.md` §7.1）: 明示した時だけ、専用の loopback の port。token は設定に写さない（`src/main.ts` が env から直接読む）。
  const refundRaw = env["ROUTER_REFUND_OPERATOR_PORT"];
  let refundOperatorPort: number | undefined;
  if (refundRaw !== undefined && refundRaw !== "") {
    const port = /^[0-9]{1,5}$/.test(refundRaw) ? Number(refundRaw) : Number.NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65_535 || port === httpPort || port === privateFactsPort) {
      throw new ConfigError("ROUTER_REFUND_OPERATOR_PORT must be an integer in 1..65535 other than ROUTER_HTTP_PORT and ROUTER_PRIVATE_FACTS_PORT");
    }
    refundOperatorPort = port;
  }

  const rails = mode === "synthetic"
    ? { synthetic: parseSynthetic(document["synthetic"], router) }
    : { real: parseReal(document["x402"], router, env, networks, document["subethaExact"]) };
  if (networks !== undefined) {
    validateRouterConfigAgainstTable(router, networks);
  } else {
    // 合成レールも mainnet の network を拒む（設計 §1.1 は例外を置かない。合成の受信も facilitator の /verify・/settle に資格を渡す）。
    // 表の照合はしない（今のまま）。照らす表は呼び出し側が渡した表、無ければ本番の表（env で切り替える道は無い）。
    assertNoMainnetNetwork(router, options.networks ?? KNOWN_NETWORKS);
  }
  // `x402` の節の network の鍵（facilitator・受信の証拠）。testnet の解析は `inboundEvidence` を使わないが、mainnet を名指す鍵は拒む。
  assertNoMainnetX402Keys(document["x402"], networks ?? options.networks ?? KNOWN_NETWORKS);
  // Payer follow-up FR-F4: the production (real) path must also copy destination decimals from the table, as
  // `parseRouterConfig(…, { networks })` does (H-1). Display only; validation above is unchanged.
  const tabled = networks === undefined ? router : withDestinationDecimals(router, networks);

  return {
    router: tabled,
    http: {
      host: env["ROUTER_HTTP_HOST"] ?? "127.0.0.1",
      port: httpPort,
      canonicalBaseUrl,
      ...(x402EntryBaseUrl === undefined ? {} : { x402EntryBaseUrl }),
      ...(privateFactsPort === undefined ? {} : { privateFactsPort }),
      ...(refundOperatorPort === undefined ? {} : { refundOperatorPort }),
    },
    journalPath: env["ROUTER_JOURNAL_PATH"] ?? "runtime/journal.ndjson",
    principals: parsePrincipals(env["ROUTER_PRINCIPAL_TOKENS"]),
    adapterMode: mode,
    ...rails,
  };
}
