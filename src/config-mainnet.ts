/**
 * mainnet の形の設定（`docs/mainnet-public-i1-design.md` §1.1〜§1.4、タスク P-T2a）。
 *
 * - **testnet の型（`RouterConfig`・`RuntimeConfig`）とは別の型**（`MainnetRouterConfig`・`MainnetRuntimeConfig`）。既存の読む側は testnet の型だけを見る
 *   （合わせ込みは P-T2b）。`parseRouterConfig`／`loadRuntimeConfig` は `router.environment: "mainnet"` を testnet の解析の前に振り分け、ここの検査を通す。
 *   通っても testnet の型にはしない（拒む）。mainnet の形を読むのは `loadMainnetRuntimeConfig` か、種別で分かれた結果を返す `loadDeploymentRuntimeConfig`。
 * - **本番の拒否**: 束に mainnet の形が無ければ（本番の束）、設定の中身も env も読む前に `mainnet is not enabled` で拒む（P-T13 まで）。
 * - 設計 §1.1 の表の各行は、それぞれ別の検査で、別の文言の `ConfigError`（`mainnet shape ...`）。値（URL・token・アドレス）はメッセージに出さない。
 * - **上限**（設計 §7.3、タスク P-T8）: 承認した値から計算した上限（`approvedHandoverLimitsOf`）と 1 字も違わない設定だけを受ける。P-T2a の仮の拒否
 *   （上流の一覧・上限）は P-T7・P-T8 が外した。試験用の束では mainnet の形の設定が読める。本番の束は最初に拒んだまま（P-T13）。
 */
import path from "node:path";

import { REFUND_OPERATOR_TOKEN_MIN_BYTES } from "./http/refund-operator.js";
import {
  ConfigError,
  KNOWN_NETWORKS,
  approvedHandoverLimitsOf,
  approvedHandoverLimitsOfConfig,
  isSealedHandoverUpstreams,
  type ApprovedHandoverLimits,
  type BudgetLimits,
  MAX_TIMER_DURATION_MS,
  HANDOVER_WIRE_TIMEOUT_SECONDS,
  MAINNET_STAGE_TIMING,
  mainnetTimingProblemOf,
  type MainnetTimingInputs,
  assertAbsoluteHttpUrl,
  parseHandover,
  parseHandoverUpstreams,
  parsePort,
  parsePrincipals,
  parseRefunds,
  readConfigDocument,
  refuseMainnetWithoutShape,
  routerEnvironmentOf,
  testnetRuntimeConfigOfDocument,
  validateTermsAgainstTable,
  type HandoverConfig,
  type HandoverProfile,
  type HandoverSourceRule,
  type HandoverUpstreams,
  type HandoverX402Profile,
  type HttpConfig,
  type RefundsConfig,
  type RuntimeConfig,
  type RuntimeConfigOptions,
} from "./config.js";
import { nodeDurableFs, resolvedParentPathOf, type DurableFs } from "./core/journal.js";
import { DEFAULT_X402_PROXY_LIMITS } from "./mcp/x402-proxy.js";
import { DRAIN_TIMEOUT_MS } from "./shared/drain.js";
import { mainnetJournalPathsProblemOf, managedStorageOverlapProblemOf, managedStorageProblemOf, type JournalIdentity, type ManagedStorage } from "./core/mainnet-records.js";
import { HANDOVER_LEDGER_DIR } from "./core/quote-ledger.js";
import { stableJson } from "./core/intent.js";
import { PRODUCTION_DEPLOYMENT_CONSTANTS, type DeploymentConstants, type MainnetShapeConstants } from "./deployment-constants.js";
import { eip3009DomainOfTable, type Eip3009Domain } from "./shared/eip3009.js";
import { evmChainIdOf, knownAssetOf, knownNetworkOf, type KnownNetwork } from "./shared/networks.js";
import {
  SUBETHA_EXACT_ETH_PRICE_AT_ENV,
  SUBETHA_EXACT_ETH_PRICE_ENV,
  SUBETHA_EXACT_FACILITATOR_URL_ENV,
  SUBETHA_EXACT_OFFER_SECONDS_ENV,
  SUBETHA_EXACT_SETTLE_FACILITATOR_URL_ENV,
  SUBETHA_EXACT_SETTLE_TOKEN_FILE_ENV,
  SUBETHA_EXACT_TOKEN_FILE_ENV,
} from "./shared/subetha-exact.js";

/** mainnet の形の Router の設定（`router` の節）。 */
export interface MainnetRouterConfig {
  readonly environment: "mainnet";
  /** 検査に使った束の名前。 */
  readonly constantsId: string;
  /** この口の設定。プロファイルはちょうど 1 つ（`profile`）。上流の一覧（`handover.upstreams`）は必ずある（封の済んだ値。P-T7）。 */
  readonly handover: HandoverConfig & { readonly upstreams: HandoverUpstreams };
  readonly profile: HandoverX402Profile;
  readonly refunds: RefundsConfig & { readonly policy: "manual"; readonly contact: string };
  /** journal の配備の id（設計 §2.4。16 バイトの小文字の hex）。 */
  readonly deploymentId: string;
  /** 受信の資産の EIP-3009 domain（設計 §1.3。表が権威）。 */
  readonly inboundDomain: Eip3009Domain;
  /** 時間（設計 §3）。買い手に示す待ち時間（ms。入口の説明に書く値）。段の時間は固定の値（`MAINNET_STAGE_TIMING`）。 */
  readonly timing: { readonly buyerWaitMs: number };
}

/** `x402.inboundEvidence["<network>"]`（設計 §2.2）。 */
export interface InboundEvidenceConfig {
  readonly network: string;
  readonly confirmations: number;
  readonly pollMs: number;
  readonly budgetMs: number;
  readonly searchReserveMs: number;
  readonly rpcTimeoutMs: number;
  readonly blockSkewToleranceSeconds: number;
  readonly logWindowBlocks: number;
  readonly logChunkBlocks: number;
  /**
   * 見届け（確定の block に固定した探索）だけが使う、探索の幅（`logWindowBlocks` 以上。P-T13b の 3d）。決済の時の探索は `logWindowBlocks` のまま。
   */
  readonly witnessLogWindowBlocks: number;
  /**
   * `parentHash` を辿る深さの上限。これより深い祖先は、EIP-2935 の履歴の contract で読む（起動の時に、その contract が読めることを確かめている。
   * P-T13b の 3b: 確認の深さより小さくてよい）。
   */
  readonly maxAncestryBlocks: number;
  readonly expectedImplementation: string;
}

/** mainnet の形のランタイム構成。**秘密の値は持たない**（token と RPC の URL は env の名前だけ。値は合成が env から読む）。 */
export interface MainnetRuntimeConfig {
  readonly environment: "mainnet";
  readonly router: MainnetRouterConfig;
  /**
   * listen の場所と、買い手に示す公開の https の origin（`x402EntryBaseUrl`）。内部の canonical URL は持たない（mainnet の形の口はどれも公開の origin だけを示す。
   * env `ROUTER_CANONICAL_BASE_URL` は拒む）。
   */
  readonly http: Pick<HttpConfig, "host" | "port"> & { readonly x402EntryBaseUrl: string; readonly refundOperatorPort: number };
  readonly journalPath: string;
  /**
   * 進み具合の控え（設計 §2.4、`docs/mainnet-public-i1-records.md` §2）。journal とは別のパス（env `ROUTER_JOURNAL_CHECKPOINT_PATH`。既定は無い）。
   * journal と控えを作るのは初期化の道具（`tools/journal-init.ts`）だけで、Router は作らない。
   */
  readonly checkpointPath: string;
  /** principalId → token（env `ROUTER_PRINCIPAL_TOKENS`。testnet と同じ読み方。HTTP の口の認証に使う）。応答・ログ・journal に出さない。 */
  readonly principals: ReadonlyMap<string, string>;
  readonly inboundFacilitator: { readonly network: string; readonly kind: "x402"; readonly url: string; readonly tokenEnv: string };
  readonly inboundEvidence: InboundEvidenceConfig & { readonly rpcUrlEnv: string };
}

/** 種別で分かれた読み込みの結果（P-T2b の合成が使う）。testnet の側は今の `RuntimeConfig` のまま。 */
export type DeploymentRuntimeConfig = { readonly environment: "testnet"; readonly config: RuntimeConfig } | { readonly environment: "mainnet"; readonly config: MainnetRuntimeConfig };

/**
 * mainnet の形で与えてはいけない env（設計 §1.1 の表の 2 行目）: SubEtha の facilitator、`subetha-exact` の全て（`ROUTER_SUBETHA_EXACT_` で始まるものも全て）、
 * 84532 の x402 受信の facilitator、MPP の受信、Solana の RPC。
 */
export const MAINNET_FORBIDDEN_ENV: readonly string[] = Object.freeze([
  "ROUTER_SUBETHA_FACILITATOR_URL",
  SUBETHA_EXACT_FACILITATOR_URL_ENV,
  SUBETHA_EXACT_TOKEN_FILE_ENV,
  SUBETHA_EXACT_OFFER_SECONDS_ENV,
  SUBETHA_EXACT_SETTLE_FACILITATOR_URL_ENV,
  SUBETHA_EXACT_SETTLE_TOKEN_FILE_ENV,
  SUBETHA_EXACT_ETH_PRICE_ENV,
  SUBETHA_EXACT_ETH_PRICE_AT_ENV,
  "ROUTER_X402_INBOUND_FACILITATOR_URL",
  "ROUTER_MPP_INBOUND_SECRET",
  "ROUTER_MPP_INBOUND_OFFER_SECONDS",
  "ROUTER_MPP_INBOUND_RPC_URL",
  "ROUTER_SOLANA_RPC_URL",
]);
const MAINNET_FORBIDDEN_ENV_PREFIX = "ROUTER_SUBETHA_EXACT_";

/**
 * mainnet の形で与えてはいけない Router の process の入力（`tools/rails-entry.ts` の `routerProcessCapabilitiesOf` が読む）: MPP の送信鍵、Tempo の RPC、
 * Solana の送信鍵。どれも段階 A に無いレールの能力を作る。設定の検査は、これらが env に**ある**ことを拒む。
 * なお、process の入口（`tools/remote-router-process.ts`）は設定を読む前に鍵を読む。その順序の拒否は入口の門（後のタスク）が受け持つ。
 */
export const MAINNET_FORBIDDEN_PROCESS_ENV: readonly string[] = Object.freeze(["SUBETHA_OUTBOUND_MPP_KEY", "SUBETHA_TEMPO_RPC_URL", "SUBETHA_OUTBOUND_SOLANA_KEY"]);
/**
 * 多レールの有効化（`tools/rails-entry.ts` の `activationFromEnv`）。空でない値は全て、段階 A に無い testnet のレール（Arc・Solana・EVM testnet・SubEtha・
 * Base Sepolia の facilitator）を有効にするか、形の違う値として起動を止める。mainnet の形が許すレールは無いので、空でない値を拒む（空 = 何も有効にしない）。
 */
export const RAILS_ACTIVATION_ENV_NAME = "SUBETHA_RAILS_ACTIVATION";

/**
 * mainnet の形の Router が拒む env の名前か（名前だけを見る。値は見ない）。上の一覧（`MAINNET_FORBIDDEN_ENV`・`ROUTER_SUBETHA_EXACT_` で始まる名前・
 * `MAINNET_FORBIDDEN_PROCESS_ENV`・`SUBETHA_RAILS_ACTIVATION`・`ROUTER_CANONICAL_BASE_URL`）が**唯一の源**。起動側（`tools/remote-mcp.ts` の mainnet の
 * branch）はこれを使い、名前があるだけで拒む（子へ渡さずに捨てることをしない。タスク P-T10 の Codex review 1 Must 1）。
 * この module の読み込みの検査は、値の決まり（空文字は「無い」と同じ、`SUBETHA_RAILS_ACTIVATION` の空は許す）を持つので、同じ一覧を値つきで調べる。
 */
export function isMainnetForbiddenEnvName(name: string): boolean {
  return (
    MAINNET_FORBIDDEN_ENV.includes(name) ||
    name.startsWith(MAINNET_FORBIDDEN_ENV_PREFIX) ||
    MAINNET_FORBIDDEN_PROCESS_ENV.includes(name) ||
    name === RAILS_ACTIVATION_ENV_NAME ||
    name === MAINNET_CANONICAL_BASE_URL_ENV
  );
}

/** 進み具合の控えのパスの env（mainnet の形では必須。既定は無い）。 */
export const MAINNET_CHECKPOINT_PATH_ENV = "ROUTER_JOURNAL_CHECKPOINT_PATH";

/**
 * mainnet の形の Router が、journal の外で管理するディレクトリの全部（作る・中の名前を消す）。後の作業で増えたら、ここに足す（設定の検査・初期化の道具・
 * journal を開く時の 3 か所が、この 1 つの一覧を使う）。今の mainnet の形（動的・private・静的 route は無い）で、Router が作る・消すディレクトリは:
 * - credential handover の vault（`router.handover.vaultDir`。起動の照合で、根の知らない名前を再帰的に消す）。
 * - credential handover の未払いの注文の控え（`<journal の親>/handover-orders`。保持期間より古い日付の名前を消す）。
 * 動的の控え（`dynamic-quotes`）は mainnet の形では作らない（`router.dynamic` を拒む）。診断の sink は設定に無い（呼ぶ側が作る）ので、ここには載らない。
 * `journalPath` は注文の控えの親を決める journal のパス。外から呼ぶ口は 2 つだけ: 設定の検査の字面の一覧（`mainnetManagedStorageForConfigCheckOf`）と、
 * 初期化の道具・起動が使う解決した一覧（`resolvedMainnetManagedStorageOf`）。
 */
function mainnetManagedStorageListOf(config: Pick<MainnetRuntimeConfig, "router">, journalPath: string): readonly ManagedStorage[] {
  return Object.freeze([
    Object.freeze({ name: "handover vault", dir: config.router.handover.vaultDir }),
    Object.freeze({ name: "handover orders ledger", dir: handoverLedgerDirOf(journalPath) }),
  ]);
}

/**
 * 設定の検査だけに使う、字面の一覧（注文の控えの親は設定の綴りの journal の親）。ファイルシステムを見ないので、symlink の後の `..` は実際の場所と
 * 食い違いうる。初期化の道具と起動は、これを使わない（`resolvedMainnetManagedStorageOf` を使う）。
 */
export function mainnetManagedStorageForConfigCheckOf(config: Pick<MainnetRuntimeConfig, "journalPath" | "router">): readonly ManagedStorage[] {
  return mainnetManagedStorageListOf(config, config.journalPath);
}

/**
 * 初期化の道具と起動（`openMainnetRouter`。`openMainnetJournal` に渡す一覧と合成に渡す控えの親）が使う、解決した一覧: 先に journal の親を
 * `realpath` で解決し（`resolvedParentPathOf`）、注文の控えの親をその値から作る。解決した journal のパスも返す（控えを置く合成は同じ値を使う）。
 */
export async function resolvedMainnetManagedStorageOf(
  config: Pick<MainnetRuntimeConfig, "journalPath" | "router">,
  fs: DurableFs = nodeDurableFs,
): Promise<{ readonly resolvedJournalPath: string; readonly managedStorage: readonly ManagedStorage[] }> {
  const resolvedJournalPath = await resolvedParentPathOf(config.journalPath, fs);
  return { resolvedJournalPath, managedStorage: mainnetManagedStorageListOf(config, resolvedJournalPath) };
}

/** credential handover の未払いの注文の控えのディレクトリ（journal の親の `handover-orders`）。 */
export function handoverLedgerDirOf(journalPath: string): string {
  return path.join(path.dirname(journalPath), HANDOVER_LEDGER_DIR);
}

/**
 * 印のある journal の見出しが持つべき値（設計 §2.4）: 配備の id は `router.deploymentId`、種別・network・資産はこの口のプロファイルの受信の値
 * （資産は見出しの書式の小文字）。初期化の道具と Router の起動の両方が、この 1 つの関数で、検査を通った同じ構成から作る（自由な引数で与えない）。
 */
export function mainnetJournalIdentityOf(config: MainnetRuntimeConfig): JournalIdentity {
  const profile = config.router.handover.profiles[0];
  if (profile === undefined || config.router.environment !== "mainnet" || config.environment !== "mainnet") {
    throw new ConfigError("mainnet shape: the journal identity needs a mainnet config with its handover profile");
  }
  return Object.freeze({
    deploymentId: config.router.deploymentId,
    environment: config.environment,
    network: profile.source.network,
    asset: profile.source.asset.toLowerCase(),
  });
}

/** 内部の canonical URL の env（testnet の名前と同じ）。mainnet の形では拒む。 */
export const MAINNET_CANONICAL_BASE_URL_ENV = "ROUTER_CANONICAL_BASE_URL";

/** mainnet の形の `router` が持てる欄。 */
const MAINNET_ROUTER_KEYS: readonly string[] = Object.freeze(["environment", "routes", "handover", "refunds", "deploymentId", "timing"]);
/** mainnet の形の `router` に書いてはいけない欄（設計 §1.1 の表の 1 行目）。 */
const MAINNET_FORBIDDEN_ROUTER_KEYS: readonly string[] = Object.freeze(["dynamic", "private", "budget", "approvalTtlMs"]);
/** 文書の節のうち mainnet の形で使わないもの。 */
const MAINNET_FORBIDDEN_SECTIONS: readonly string[] = Object.freeze(["synthetic", "subethaExact"]);
const MAINNET_X402_KEYS: readonly string[] = Object.freeze(["inboundFacilitators", "inboundEvidence", "upstreams"]);
const LOOPBACK_LISTEN_HOSTS: ReadonlySet<string> = Object.freeze(new Set(["127.0.0.1", "::1"]));
const LOOPBACK_URL_HOSTS: ReadonlySet<string> = Object.freeze(new Set(["127.0.0.1", "localhost", "[::1]"]));
const DEPLOYMENT_ID_PATTERN = /^[0-9a-f]{32}$/;
const ADDRESS_PATTERN = /^0x[0-9a-fA-F]{40}$/;
const INBOUND_EVIDENCE_INT_KEYS = ["confirmations", "pollMs", "budgetMs", "searchReserveMs", "rpcTimeoutMs", "blockSkewToleranceSeconds", "logWindowBlocks", "logChunkBlocks", "witnessLogWindowBlocks", "maxAncestryBlocks"] as const;
/** `parentHash` を辿る深さの上限の、設定で書ける最大（1 回の観測の RPC の数を抑える）。 */
export const MAX_ANCESTRY_WALK_BLOCKS = 64;
/** 見届けの 1 回の探索の `eth_getLogs` の回数の最大（12,000 block を 500 ずつ = 25 回が収まる）。 */
export const MAX_WITNESS_SEARCH_CHUNKS = 32;
const INBOUND_EVIDENCE_MS_KEYS: readonly string[] = Object.freeze(["pollMs", "budgetMs", "searchReserveMs", "rpcTimeoutMs"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `parseRouterConfig`／`loadRuntimeConfig` が、mainnet の形の検査を通った設定を testnet の型にしない時の拒否。 */
export function mainnetConfigNotTestnetError(): ConfigError {
  return new ConfigError('router.environment "mainnet" cannot be read as a testnet config (use loadMainnetRuntimeConfig or loadDeploymentRuntimeConfig)');
}

/**
 * mainnet の形の `router` の節を読む（設計 §1.1 の表の、`router` の節に関わる行。上限の行を含む）。本番の束は最初に拒む（秘密の env を読む前。
 * Router を直接起動した時の拒否 `startRouterDirect` も env を読む前）。P-T2a の仮の拒否（上流の一覧・上限）は P-T7・P-T8 が外した。
 */
export function parseMainnetRouterConfig(raw: unknown, constants: DeploymentConstants, networks: readonly KnownNetwork[] = KNOWN_NETWORKS): MainnetRouterConfig {
  const shape = refuseMainnetWithoutShape(constants);
  return mainnetRouterConfigOf(raw, shape, constants.id, networks);
}

/** 上限の検査の拒否（設計 §7.3。固定の文。括弧の中は、違った項目の名前だけ: 値は出さない）。 */
function limitsRefusal(term: string): ConfigError {
  return new ConfigError(`mainnet shape: the approved limits do not hold (${term})`);
}

/**
 * 束の承認の値から上限を計算する（設計 §7.3。計算は `approvedHandoverLimitsOf` の 1 か所）。束に書いた承認の値（受信の上限 103,000・区分の 1 件 203,000・
 * 区分の通算 40,600,000）が計算した値と 1 字でも違えば、束そのものが食い違っているので拒む（`constants`）。設定の検査と合成の照合が、この関数だけを使う。
 */
export function mainnetApprovedLimitsOf(shape: MainnetShapeConstants): ApprovedHandoverLimits {
  let computed: ApprovedHandoverLimits;
  try {
    computed = approvedHandoverLimitsOf({ network: shape.network, asset: shape.usdc.asset, maxPurchases: shape.limits.maxPurchases, maxUpstreamAmount: shape.limits.maxUpstreamAmount, fee: shape.fee });
  } catch {
    throw limitsRefusal("constants");
  }
  if (computed.maxInboundAmount !== shape.limits.maxInboundAmount || computed.bucketMaxPerPurchase !== shape.limits.bucketMaxPerPurchase || computed.bucketMaxTotal !== shape.limits.bucketMaxTotal) {
    throw limitsRefusal("constants");
  }
  return computed;
}

const MAINNET_BUDGET_KEYS: readonly string[] = Object.freeze(["maxPurchases", "buckets"]);
const MAINNET_BUCKET_KEYS: readonly string[] = Object.freeze(["network", "asset", "maxTotal", "maxPerPurchase"]);
/** 手数料の決まりの欄（承認した 3 つちょうど）。 */
const MAINNET_FEE_KEYS: readonly string[] = Object.freeze(["flat", "bps", "min"]);

/** 継承と混ざる名前の欄（JSON の読み取りでは自前の欄になる）。上限と手数料の決まりのどの段にも置けない。 */
const SPECIAL_KEYS: readonly string[] = Object.freeze(["__proto__", "constructor", "prototype"]);

/**
 * 自前の欄（列挙できない欄も含む）が `keys` ちょうどか。継承と混ざる名前の欄（`SPECIAL_KEYS`）があれば、それだけで違う（上限と手数料の決まりの
 * 全ての段の検査がこの関数を使う）。
 */
function hasExactly(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.getOwnPropertyNames(value);
  if (own.some((key) => SPECIAL_KEYS.includes(key))) return false;
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

/**
 * 合成が使う構成の写し（深く凍らせる。レビュー R-f8 の 2 回目と 3 回目）: 呼ぶ側の構成を後から書き換えても、検査した値と、その後に読む値が食い違わない。
 * - 欄は `Object.defineProperty` で写す（代入で写すと `__proto__` の欄が消えて継承に化けるため）。継承と混ざる名前の欄（`SPECIAL_KEYS`）は、
 *   どの段にあっても写さずに拒む。
 * - 封の済んだ上流の一覧（深く凍った値で、封は同一性で見る）はそのまま使う。同じ object を指す欄（`router.profile` と `handover.profiles[0]`）は、
 *   写しでも同じ object を指す。
 * - principal の token の表（Map）は、呼ぶ側の Map とは別の Map に写すだけで、**凍らない**（Map は凍らせられない。書き換えられるのは写しを
 *   持つ側だけで、上限・価格・手数料には関わらない）。
 * - 素の object・配列・Map 以外の値（関数・class の実体）は写せないので拒む（黙って共有しない）。
 */
function frozenMainnetConfigOf(config: MainnetRuntimeConfig): MainnetRuntimeConfig {
  const refuse = (): never => {
    throw new ConfigError("mainnet shape: the config holds a value that cannot be copied");
  };
  const copies = new Map<object, unknown>();
  const copy = (value: unknown): unknown => {
    if (typeof value === "function") return refuse();
    if (typeof value !== "object" || value === null) return value;
    if (isSealedHandoverUpstreams(value)) return value;
    const seen = copies.get(value);
    if (seen !== undefined) return seen;
    if (value instanceof Map) {
      const out = new Map<unknown, unknown>();
      copies.set(value, out);
      for (const [key, item] of value) out.set(copy(key), copy(item));
      return out;
    }
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      copies.set(value, out);
      for (const item of value) out.push(copy(item));
      return Object.freeze(out);
    }
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return refuse();
    const out: Record<string, unknown> = {};
    copies.set(value, out);
    for (const key of Object.getOwnPropertyNames(value)) {
      if (SPECIAL_KEYS.includes(key)) return refuse();
      Object.defineProperty(out, key, { value: copy((value as Record<string, unknown>)[key]), enumerable: true, writable: false, configurable: false });
    }
    return Object.freeze(out);
  };
  return copy(config) as MainnetRuntimeConfig;
}

/** 検査済みの合成の入力: 深く凍った構成の写しと、1 度だけ計算した承認の上限（`checkedMainnetCompositionOf`）。 */
export interface CheckedMainnetComposition {
  readonly config: MainnetRuntimeConfig;
  readonly approvedLimits: ApprovedHandoverLimits;
}

/**
 * 呼ぶ側の構成を、最初に（await の前に）深く凍らせて写し、写しを束と照らし（`assertMainnetConfigMatchesConstants`）、承認の上限を 1 度だけ計算する。
 * 写しから計算した上限が承認の上限と 1 字でも違えば拒む（照らし合わせが既に確かめた。二重の守り）。Router の合成（`composeMainnet`）と、停止を解く
 * 道具（`tools/halt-release.ts`）が使う: どちらも、この後は写しと、この上限だけを読む（タスク P-T8）。
 */
export function checkedMainnetCompositionOf(liveConfig: MainnetRuntimeConfig, constants: DeploymentConstants, networks: readonly KnownNetwork[]): CheckedMainnetComposition {
  const config = frozenMainnetConfigOf(liveConfig);
  assertMainnetConfigMatchesConstants(config, constants, networks);
  const approvedLimits = mainnetApprovedLimitsOf(refuseMainnetWithoutShape(constants));
  if (stableJson(approvedHandoverLimitsOfConfig(config.router.handover)) !== stableJson(approvedLimits)) {
    throw new ConfigError("mainnet shape: the config does not match the deployment constants (limits)");
  }
  return Object.freeze({ config, approvedLimits });
}

/**
 * 書かれた `handover.budget` と 1 件の上流の額が、計算した値と同じか（設計 §1.1 の表の「上限」の行）。欄の過不足（綴りの違う欄を含む）・区分の数・
 * 件数（数の型も）・区分の 1 件と通算（文字列で 1 字も違わない）・1 件の上流の額。区分の network と資産の綴りは、参照の検査（`assertMainnetReference`）が
 * 表の綴りと承認した組で先に確かめ、合成の照合（`assertMainnetConfigMatchesConstants`）が計算した区分と比べ直す。
 */
function assertMainnetLimitsRaw(rawBudget: unknown, profile: HandoverX402Profile, limits: ApprovedHandoverLimits): void {
  if (!isRecord(rawBudget) || !hasExactly(rawBudget, MAINNET_BUDGET_KEYS)) throw limitsRefusal("handover.budget fields");
  const buckets = rawBudget["buckets"];
  if (!Array.isArray(buckets) || buckets.length !== 1) throw limitsRefusal("handover.budget.buckets");
  const bucket: unknown = buckets[0];
  if (!isRecord(bucket) || !hasExactly(bucket, MAINNET_BUCKET_KEYS)) throw limitsRefusal("handover.budget.buckets[0] fields");
  if (rawBudget["maxPurchases"] !== limits.maxPurchases) throw limitsRefusal("handover.budget.maxPurchases");
  if (bucket["maxPerPurchase"] !== limits.bucketMaxPerPurchase) throw limitsRefusal("handover.budget.buckets[0].maxPerPurchase");
  if (bucket["maxTotal"] !== limits.bucketMaxTotal) throw limitsRefusal("handover.budget.buckets[0].maxTotal");
  if (profile.maxUpstreamAmount !== limits.maxUpstreamAmount) throw limitsRefusal("handover.profiles[0].maxUpstreamAmount");
}

/** 構成の予算が計算した予算と同じ（欄の集合・件数・区分の数・区分の各欄が 1 字も違わない）。合成の照合が使う。 */
function sameApprovedBudget(budget: BudgetLimits, approved: BudgetLimits): boolean {
  const record = budget as unknown as Record<string, unknown>;
  if (!isRecord(record) || !hasExactly(record, MAINNET_BUDGET_KEYS) || budget.maxPurchases !== approved.maxPurchases) return false;
  if (!Array.isArray(budget.buckets) || budget.buckets.length !== approved.buckets.length) return false;
  return approved.buckets.every((expected, index) => {
    const bucket = budget.buckets[index] as unknown as Record<string, unknown>;
    return isRecord(bucket) && hasExactly(bucket, MAINNET_BUCKET_KEYS) && MAINNET_BUCKET_KEYS.every((key) => bucket[key] === (expected as unknown as Record<string, unknown>)[key]);
  });
}

/** 参照する network と資産の綴りの検査（設計 §1.1 の表の 4 行目）。 */
function assertMainnetReference(at: string, record: Record<string, unknown>, shape: MainnetShapeConstants, networks: readonly KnownNetwork[]): void {
  const network = record["network"];
  if (typeof network !== "string") return; // 形の欠けは、後の解析が今の文言で拒む。
  const entry = knownNetworkOf(networks, network);
  if (entry === undefined || entry.environment !== shape.networkEnvironment) {
    throw new ConfigError(`mainnet shape: ${at}.network is not a mainnet network in the network table`);
  }
  if (network !== shape.network) {
    throw new ConfigError(`mainnet shape: ${at}.network is not the approved network`);
  }
  const asset = record["asset"];
  if (typeof asset !== "string") return;
  const known = knownAssetOf(entry, asset);
  // 予算の勘定は綴りを区別する（`budget.ts`）ので、表と 1 文字も違わないこと（大文字小文字も）。
  if (known === undefined || known.id !== asset) {
    throw new ConfigError(`mainnet shape: ${at}.asset must be spelled exactly as in the network table`);
  }
  if (asset !== shape.usdc.asset) {
    throw new ConfigError(`mainnet shape: ${at}.asset is not the approved asset`);
  }
}

function mainnetRouterConfigOf(raw: unknown, shape: MainnetShapeConstants, constantsId: string, networks: readonly KnownNetwork[]): MainnetRouterConfig {
  if (!isRecord(raw)) throw new ConfigError("router must be an object");
  // 印は省けない（省略・testnet の設定を mainnet の検査に通して読まない）。
  if (raw["environment"] !== "mainnet") {
    throw new ConfigError('mainnet shape requires router.environment "mainnet" (omitted or "testnet" is a testnet config)');
  }
  // 1. 静的 route は無い（設計 §1.1: 欄は明示し、空の object）。
  const routes = raw["routes"];
  if (routes === undefined) {
    throw new ConfigError("mainnet shape requires router.routes to be present as an empty object");
  }
  if (!isRecord(routes) || Object.keys(routes).length !== 0) {
    throw new ConfigError("mainnet shape requires router.routes to be empty");
  }
  // 1. 動的・秘匿・静的の予算・承認の期限は持たない。
  for (const key of MAINNET_FORBIDDEN_ROUTER_KEYS) {
    if (Object.hasOwn(raw, key)) throw new ConfigError(`mainnet shape forbids router.${key}`);
  }
  for (const key of Object.keys(raw)) {
    if (!MAINNET_ROUTER_KEYS.includes(key)) throw new ConfigError(`mainnet shape: router.${key} is not a known field`);
  }
  // 3. この口は必須で、プロファイルはちょうど 1 つ（pay usdc・rail x402・入口 usdc）。
  const handover = raw["handover"];
  if (handover === undefined) throw new ConfigError("mainnet shape requires router.handover");
  if (!isRecord(handover)) throw new ConfigError("handover must be an object when present");
  const rawProfiles = handover["profiles"];
  if (!Array.isArray(rawProfiles) || rawProfiles.length !== 1) {
    throw new ConfigError("mainnet shape requires exactly one handover profile");
  }
  const rawProfile: unknown = rawProfiles[0];
  if (!isRecord(rawProfile)) throw new ConfigError("handover.profiles[0] must be an object");
  if (rawProfile["pay"] !== shape.handoverProfile.pay) {
    throw new ConfigError(`mainnet shape: the handover profile must have pay "${shape.handoverProfile.pay}"`);
  }
  if (rawProfile["rail"] !== undefined && rawProfile["rail"] !== shape.handoverProfile.rail) {
    throw new ConfigError(`mainnet shape: the handover profile must have rail "${shape.handoverProfile.rail}"`);
  }
  if (rawProfile["entry"] !== undefined && rawProfile["entry"] !== shape.handoverProfile.entry) {
    throw new ConfigError(`mainnet shape: the handover profile must have entry "${shape.handoverProfile.entry}"`);
  }
  // 4. 参照する network は全て表で mainnet、資産の綴りは表と同じ（受信・送信・この口の予算の区分）。
  const source = isRecord(rawProfile["source"]) ? rawProfile["source"] : {};
  const destination = isRecord(rawProfile["destination"]) ? rawProfile["destination"] : {};
  assertMainnetReference("handover.profiles[0].source", source, shape, networks);
  assertMainnetReference("handover.profiles[0].destination", destination, shape, networks);
  const budget = isRecord(handover["budget"]) ? handover["budget"] : {};
  const buckets: unknown[] = Array.isArray(budget["buckets"]) ? budget["buckets"] : [];
  buckets.forEach((bucket, index) => {
    if (isRecord(bucket)) assertMainnetReference(`handover.budget.buckets[${index}]`, bucket, shape, networks);
  });
  // 束そのものの組み合わせ（chain id）。
  if (evmChainIdOf(shape.network) !== shape.chainId) {
    throw new ConfigError("mainnet shape: chain id mismatch between the approved network and the approved constants");
  }
  // EIP-3009 の domain（設計 §1.3）: 受信の資産の domain は表から。表に無ければ起動しない。束・プロファイルの値と違えば `domain mismatch`。
  const inboundDomain = eip3009DomainOfTable(networks, shape.network, shape.usdc.asset);
  if (inboundDomain === undefined) {
    throw new ConfigError("mainnet shape: the x402 inbound asset has no EIP-712 domain in the network table");
  }
  if (inboundDomain.name !== shape.usdc.domain.name || inboundDomain.version !== shape.usdc.domain.version) {
    throw new ConfigError("mainnet shape: domain mismatch between the network table and the approved constants");
  }
  const rawDomain = destination["tokenDomain"];
  if (isRecord(rawDomain) && (rawDomain["name"] !== inboundDomain.name || rawDomain["version"] !== inboundDomain.version)) {
    throw new ConfigError("mainnet shape: handover.profiles[0].destination.tokenDomain domain mismatch with the network table");
  }
  // 6. 上流の一覧は必須（中身の検査は下の `parseHandoverUpstreams`。タスク P-T7）。
  if (handover["upstreams"] === undefined) {
    throw new ConfigError("mainnet shape requires handover.upstreams (the approved upstream allowlist)");
  }
  // 署名を返す形の解析（設計 §1.2）: 買い手の network と資産は束から（testnet は Base Sepolia のまま）。
  const tableEntry = knownNetworkOf(networks, shape.network);
  const sourceRule: HandoverSourceRule = {
    network: shape.network,
    label: "approved mainnet",
    assetOf: (pay) => (pay === shape.handoverProfile.pay && tableEntry !== undefined ? knownAssetOf(tableEntry, shape.usdc.asset) : undefined),
  };
  // testnet の解析（`parseHandover`）は `upstreams` を知らない欄として拒む（testnet の動きは変えない）。一覧は外して解析し、下で読んで足す。
  const { upstreams: rawUpstreams, ...handoverRest } = handover;
  const parsedRest = parseHandover(handoverRest, {}, undefined, sourceRule);
  const profile = parsedRest.profiles[0];
  if (profile === undefined || profile.rail !== "x402" || profile.entry !== shape.handoverProfile.entry || profile.sourceRail !== "x402") {
    throw new ConfigError("mainnet shape requires exactly one handover profile");
  }
  // 承認した上流の一覧（設計 §4）。受取先にこの口の受取先は置けない（自分への支払いを上流への支払いに見せない）。
  const upstreams = parseHandoverUpstreams(rawUpstreams, parsedRest.profiles, profile.source.payTo === undefined ? [] : [profile.source.payTo]);
  const parsedHandover: HandoverConfig & { readonly upstreams: HandoverUpstreams } = { ...parsedRest, upstreams };
  validateTermsAgainstTable("handover.profiles[0].source", { direction: "inbound", rail: profile.sourceRail, network: profile.source.network, asset: profile.source.asset, decimals: profile.source.decimals, ...(profile.source.payTo === undefined ? {} : { payTo: profile.source.payTo }) }, networks);
  validateTermsAgainstTable("handover.profiles[0].destination", { direction: "outbound", rail: profile.rail, network: profile.destination.network, asset: profile.destination.asset, decimals: profile.destination.decimals, tokenDomain: profile.destination.tokenDomain }, networks);
  if (profile.destination.scheme !== shape.scheme) {
    throw new ConfigError(`mainnet shape: handover.profiles[0].destination.scheme must be "${shape.scheme}"`);
  }
  // 5. 手数料の決まりは承認した値と同じ。書いた欄も 3 つちょうど（綴りの違う欄・余分な欄は、読み飛ばさずに拒む。タスク P-T8）。
  const rawFee = isRecord(rawProfile) ? rawProfile["fee"] : undefined;
  if (!isRecord(rawFee) || !hasExactly(rawFee, MAINNET_FEE_KEYS) || profile.fee.flat !== shape.fee.flat || profile.fee.bps !== shape.fee.bps || profile.fee.min !== shape.fee.min) {
    throw new ConfigError("mainnet shape: handover.profiles[0].fee must equal the approved fee rule");
  }
  // 上限（設計 §7.3）: 承認した値から計算した値と 1 字も違わない（タスク P-T8。P-T2a の仮の拒否はここで置き換えた）。
  assertMainnetLimitsRaw(handover["budget"], profile, mainnetApprovedLimitsOf(shape));
  // 7. 返金の方針は manual、連絡先は承認した値。
  if (raw["refunds"] === undefined) throw new ConfigError('mainnet shape requires router.refunds.policy "manual"');
  const refunds = parseRefunds(raw["refunds"]);
  if (refunds.policy !== shape.refunds.policy || refunds.contact === undefined) {
    throw new ConfigError('mainnet shape requires router.refunds.policy "manual"');
  }
  if (refunds.contact !== shape.refunds.contact) {
    throw new ConfigError("mainnet shape: router.refunds.contact must be the approved contact");
  }
  // journal の配備の id（設計 §2.4。形だけ。journal との照合は P-T4a）。
  const deploymentId = raw["deploymentId"];
  if (typeof deploymentId !== "string" || !DEPLOYMENT_ID_PATTERN.test(deploymentId)) {
    throw new ConfigError("mainnet shape requires router.deploymentId (32 lowercase hex characters)");
  }
  // 時間（設計 §3）: 買い手に示す待ち時間は設定に持つ（必須。関係の検査は env と証拠の節を読んだ後、`mainnetTimingProblemOf`）。
  const timing = raw["timing"];
  if (!isRecord(timing) || Object.keys(timing).length !== 1 || !Object.hasOwn(timing, "buyerWaitMs")) {
    throw new ConfigError("mainnet shape requires router.timing with exactly buyerWaitMs");
  }
  const buyerWaitMs = timing["buyerWaitMs"];
  if (typeof buyerWaitMs !== "number" || !Number.isSafeInteger(buyerWaitMs) || buyerWaitMs < 1 || buyerWaitMs > MAX_TIMER_DURATION_MS) {
    throw new ConfigError("mainnet shape: router.timing.buyerWaitMs must be a positive integer");
  }
  return {
    environment: "mainnet",
    constantsId,
    handover: parsedHandover,
    profile,
    refunds: { policy: "manual", contact: refunds.contact },
    deploymentId,
    inboundDomain,
    timing: { buyerWaitMs },
  };
}

/** 起動時の時間の検査の入力（設定の値と、Router の固定の値）。設定の解析と合成が同じこの関数を使う。 */
export function mainnetTimingInputsOf(config: Pick<MainnetRuntimeConfig, "router" | "inboundEvidence">): MainnetTimingInputs {
  return {
    acceptSeconds: config.router.handover.acceptSeconds,
    issueGraceMs: config.router.handover.issueGraceMs,
    maxTimeoutSeconds: HANDOVER_WIRE_TIMEOUT_SECONDS,
    budgetMs: config.inboundEvidence.budgetMs,
    searchReserveMs: config.inboundEvidence.searchReserveMs,
    buyerWaitMs: config.router.timing?.buyerWaitMs,
    proxyWaitMs: DEFAULT_X402_PROXY_LIMITS.upstreamTimeoutMs,
    drainMs: DRAIN_TIMEOUT_MS,
    stage: MAINNET_STAGE_TIMING,
  } as MainnetTimingInputs;
}

/** 時間の関係（設計 §3 の G0〜G3 と facilitator の期限）を確かめる。破れていれば起動しない（固定の名前だけを出す）。 */
export function assertMainnetTiming(config: Pick<MainnetRuntimeConfig, "router" | "inboundEvidence">): void {
  const problem = mainnetTimingProblemOf(mainnetTimingInputsOf(config));
  if (problem !== undefined) throw new ConfigError(`mainnet shape: the timing relation ${problem} does not hold`);
}

/** 受信の facilitator（設計 §1.1 の表の最後の行、§5）: ちょうど 1 つ、束の loopback の origin、URL に秘密なし。 */
function parseMainnetInboundFacilitator(raw: unknown, shape: MainnetShapeConstants, networks: readonly KnownNetwork[]): MainnetRuntimeConfig["inboundFacilitator"] {
  const network = shape.network;
  if (!isRecord(raw) || Object.keys(raw).length !== 1 || !Object.hasOwn(raw, network)) {
    throw new ConfigError(`mainnet shape requires exactly x402.inboundFacilitators["${network}"]`);
  }
  const value = raw[network];
  if (!isRecord(value)) throw new ConfigError(`mainnet shape requires exactly x402.inboundFacilitators["${network}"]`);
  for (const key of Object.keys(value)) {
    if (key !== "kind" && key !== "url") throw new ConfigError(`mainnet shape: x402.inboundFacilitators["${network}"].${key} is not a known field`);
  }
  const kind = value["kind"];
  if (kind !== shape.inboundFacilitator.kind || kind !== knownNetworkOf(networks, network)?.x402Facilitator) {
    throw new ConfigError(`mainnet shape: the inbound facilitator kind must be "${shape.inboundFacilitator.kind}"`);
  }
  const text = value["url"];
  let url: URL;
  try {
    if (typeof text !== "string") throw new Error("not a string");
    url = new URL(text);
  } catch {
    throw new ConfigError("mainnet shape: the inbound facilitator URL must be an absolute URL");
  }
  // 秘密は header で渡す（token の env）。URL の path・query・userinfo・fragment は持たない（`?`・`#` は空でも拒む）。
  const approved = new URL(shape.inboundFacilitator.origin);
  if (approved.protocol !== "http:" || !LOOPBACK_URL_HOSTS.has(approved.hostname)) {
    throw new ConfigError("mainnet shape: the approved inbound facilitator origin is not a loopback origin");
  }
  if (url.origin !== approved.origin) {
    throw new ConfigError("mainnet shape: the inbound facilitator URL must be the approved loopback origin");
  }
  // 秘密は header で渡す（token の env）。**書かれた文字列そのもの**が承認した origin の綴り（末尾の `/` は 1 つまで）であること:
  // 正規化で消える path（`/secret/..`）・userinfo・query・fragment を、解析の後の値では見逃さない。
  if (text !== approved.origin && text !== `${approved.origin}/`) {
    throw new ConfigError(`mainnet shape: the inbound facilitator URL must not carry a path, query, fragment or userinfo (the token goes in ${shape.inboundFacilitator.tokenEnv})`);
  }
  return { network, kind: shape.inboundFacilitator.kind, url: url.origin, tokenEnv: shape.inboundFacilitator.tokenEnv };
}

/** 受信の証拠の設定（設計 §2.2）。形だけを検査する（使うのは P-T3 以降）。 */
/** 受信の証拠の節だけの解析（export は試験が境界の正規化を直接見るため。束の形を要るので本番の束では呼べない）。 */
export function parseMainnetInboundEvidence(raw: unknown, shape: MainnetShapeConstants): InboundEvidenceConfig {
  const network = shape.network;
  if (!isRecord(raw) || Object.keys(raw).length !== 1 || !Object.hasOwn(raw, network)) {
    throw new ConfigError(`mainnet shape requires exactly x402.inboundEvidence["${network}"]`);
  }
  const value = raw[network];
  if (!isRecord(value)) throw new ConfigError(`mainnet shape requires exactly x402.inboundEvidence["${network}"]`);
  for (const key of Object.keys(value)) {
    if (!(INBOUND_EVIDENCE_INT_KEYS as readonly string[]).includes(key) && key !== "expectedImplementation") {
      throw new ConfigError(`mainnet shape: x402.inboundEvidence.${key} is not a known field`);
    }
  }
  const ints: Record<string, number> = {};
  for (const key of INBOUND_EVIDENCE_INT_KEYS) {
    const field = value[key];
    if (typeof field !== "number" || !Number.isSafeInteger(field) || field < 1 || (INBOUND_EVIDENCE_MS_KEYS.includes(key) && field > MAX_TIMER_DURATION_MS)) {
      throw new ConfigError(`mainnet shape: x402.inboundEvidence.${key} must be a positive integer`);
    }
    ints[key] = field;
  }
  if (ints["searchReserveMs"]! >= ints["budgetMs"]!) {
    throw new ConfigError("mainnet shape: x402.inboundEvidence.searchReserveMs must be less than budgetMs");
  }
  // `maxAncestryBlocks` は、確認の深さより小さくてよい（P-T13b の 3b）: これより深い祖先は、読み手が履歴の contract（EIP-2935）で読む。
  // その道があることは、読み手の起動の検査（`history_unavailable`）が確かめる。上限だけを置く（辿る回数が膨らまないように）。
  if (ints["maxAncestryBlocks"]! > MAX_ANCESTRY_WALK_BLOCKS) {
    throw new ConfigError(`mainnet shape: x402.inboundEvidence.maxAncestryBlocks must be at most ${String(MAX_ANCESTRY_WALK_BLOCKS)}`);
  }
  if (ints["logChunkBlocks"]! > ints["logWindowBlocks"]!) {
    throw new ConfigError("mainnet shape: x402.inboundEvidence.logChunkBlocks must be at most logWindowBlocks");
  }
  if (ints["witnessLogWindowBlocks"]! < ints["logWindowBlocks"]!) {
    throw new ConfigError("mainnet shape: x402.inboundEvidence.witnessLogWindowBlocks must be at least logWindowBlocks");
  }
  // 見届けの 1 回の探索の `eth_getLogs` の回数に上限を置く（`ceil((幅 + 1) / 1 回の block の数)`。範囲は両端を含む）。
  if (Math.ceil((ints["witnessLogWindowBlocks"]! + 1) / ints["logChunkBlocks"]!) > MAX_WITNESS_SEARCH_CHUNKS) {
    throw new ConfigError(`mainnet shape: x402.inboundEvidence.witnessLogWindowBlocks needs more than ${String(MAX_WITNESS_SEARCH_CHUNKS)} log reads`);
  }
  const implementation = value["expectedImplementation"];
  if (typeof implementation !== "string" || !ADDRESS_PATTERN.test(implementation) || implementation.toLowerCase() !== shape.usdc.expectedImplementation.toLowerCase()) {
    throw new ConfigError("mainnet shape: x402.inboundEvidence.expectedImplementation must be the approved USDC implementation");
  }
  return {
    network,
    confirmations: ints["confirmations"]!,
    pollMs: ints["pollMs"]!,
    budgetMs: ints["budgetMs"]!,
    searchReserveMs: ints["searchReserveMs"]!,
    rpcTimeoutMs: ints["rpcTimeoutMs"]!,
    blockSkewToleranceSeconds: ints["blockSkewToleranceSeconds"]!,
    logWindowBlocks: ints["logWindowBlocks"]!,
    logChunkBlocks: ints["logChunkBlocks"]!,
    witnessLogWindowBlocks: ints["witnessLogWindowBlocks"]!,
    maxAncestryBlocks: ints["maxAncestryBlocks"]!,
    // 境界で小文字に揃える（記録の型 `src/core/mainnet-records.ts` は実装のアドレスを小文字で持つ）。
    expectedImplementation: implementation.toLowerCase(),
  };
}

/** loopback の全体（127.0.0.0/8、::1、IPv4 を写した ::ffff:127.x、localhost とその下の名前）。`URL.hostname` の形で受ける。 */
function isLoopbackHostname(hostname: string): boolean {
  // 末尾の DNS の点（`localhost.`）は同じ名前。外してから比べる。
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "[::1]") return true;
  if (/^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/.test(host)) return true;
  // `URL` は `[::ffff:127.0.0.1]` を `[::ffff:7f00:1]` に直す（7f00::/8 の上位）。
  return /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host);
}

function hasEnv(env: Readonly<Record<string, string | undefined>>, name: string): boolean {
  const value = env[name];
  return value !== undefined && value !== "";
}

/**
 * mainnet の形のランタイム構成を、読んだ文書から作る。順: 本番の拒否（env を読む前）→ `router` の節（上限を含む）→ 使わない節 → env の行 → `x402` の節 → 束との照合 → 時間の関係。
 */
export function mainnetRuntimeConfigOfDocument(
  document: Record<string, unknown>,
  env: Readonly<Record<string, string | undefined>>,
  options: RuntimeConfigOptions,
): MainnetRuntimeConfig {
  const constants = options.constants ?? PRODUCTION_DEPLOYMENT_CONSTANTS;
  const shape = refuseMainnetWithoutShape(constants);
  const networks = options.networks ?? KNOWN_NETWORKS;
  const router = mainnetRouterConfigOf(document["router"], shape, constants.id, networks);
  for (const key of MAINNET_FORBIDDEN_SECTIONS) {
    if (Object.hasOwn(document, key)) throw new ConfigError(`mainnet shape forbids the ${key} section`);
  }
  // env の行（設計 §1.1 の表の 2・8・9 行目と受信の facilitator の token、証拠の RPC）。値はここで検査するだけで結果に写さない。
  const mode = env["ROUTER_ADAPTER_MODE"];
  if (mode !== undefined && mode !== "real") throw new ConfigError("mainnet shape requires ROUTER_ADAPTER_MODE=real");
  for (const name of MAINNET_FORBIDDEN_ENV) {
    if (hasEnv(env, name)) throw new ConfigError(`mainnet shape forbids env ${name}`);
  }
  for (const name of Object.keys(env)) {
    if (name.startsWith(MAINNET_FORBIDDEN_ENV_PREFIX) && hasEnv(env, name)) throw new ConfigError(`mainnet shape forbids env ${name}`);
  }
  for (const name of MAINNET_FORBIDDEN_PROCESS_ENV) {
    if (hasEnv(env, name)) throw new ConfigError(`mainnet shape forbids env ${name}`);
  }
  // 生の空文字だけが「何も有効にしない」（空白だけの値は `activationFromEnv` が形の違う値として拒むので、ここでも拒む）。
  if ((env[RAILS_ACTIVATION_ENV_NAME] ?? "") !== "") {
    throw new ConfigError(`mainnet shape forbids env ${RAILS_ACTIVATION_ENV_NAME} with any rail (the mainnet shape activates none)`);
  }
  const host = env["ROUTER_HTTP_HOST"] ?? "127.0.0.1";
  if (!LOOPBACK_LISTEN_HOSTS.has(host)) throw new ConfigError("mainnet shape: ROUTER_HTTP_HOST must be a loopback address");
  const port = parsePort(env["ROUTER_HTTP_PORT"], 8500);
  // 内部の canonical URL は mainnet の形では使わない（一覧も入口も公開の origin だけを示す。loopback・userinfo・クエリを買い手に出さない）。与えられたら起動しない。
  // 空文字は「無い」と同じ（この module のほかの与えてはいけない env と同じ扱い: `hasEnv`）。空なら何も示さないので漏れは無い。
  if (hasEnv(env, MAINNET_CANONICAL_BASE_URL_ENV)) {
    throw new ConfigError(`mainnet shape forbids env ${MAINNET_CANONICAL_BASE_URL_ENV} (the mainnet shape shows only the public https origin ROUTER_X402_ENTRY_BASE_URL)`);
  }
  // 公開の資源の origin は https（canonical に落とさない、loopback の http を受けない）。
  const entryRaw = env["ROUTER_X402_ENTRY_BASE_URL"];
  if (entryRaw === undefined || entryRaw === "") {
    throw new ConfigError("mainnet shape requires ROUTER_X402_ENTRY_BASE_URL (the public https origin; no fallback to ROUTER_CANONICAL_BASE_URL)");
  }
  let entry: URL;
  try {
    entry = new URL(entryRaw);
  } catch {
    throw new ConfigError("mainnet shape: ROUTER_X402_ENTRY_BASE_URL must be an https origin that is not loopback, without path, query, fragment or userinfo");
  }
  if (entry.protocol !== "https:" || isLoopbackHostname(entry.hostname) || entry.pathname !== "/" || entry.search !== "" || entry.hash !== "" || entry.username !== "" || entry.password !== "") {
    throw new ConfigError("mainnet shape: ROUTER_X402_ENTRY_BASE_URL must be an https origin that is not loopback, without path, query, fragment or userinfo");
  }
  // 返金の運用者の口（FR-P35）: port と token が無ければ起動しない。
  const refundRaw = env["ROUTER_REFUND_OPERATOR_PORT"];
  if (refundRaw === undefined || refundRaw === "") throw new ConfigError("mainnet shape requires ROUTER_REFUND_OPERATOR_PORT");
  const refundPort = /^[0-9]{1,5}$/.test(refundRaw) ? Number(refundRaw) : Number.NaN;
  if (!Number.isInteger(refundPort) || refundPort < 1 || refundPort > 65_535 || refundPort === port) {
    throw new ConfigError("ROUTER_REFUND_OPERATOR_PORT must be an integer in 1..65535 other than ROUTER_HTTP_PORT");
  }
  if (Buffer.byteLength(env["ROUTER_REFUND_OPERATOR_TOKEN"] ?? "", "utf8") < REFUND_OPERATOR_TOKEN_MIN_BYTES) {
    throw new ConfigError(`mainnet shape requires ROUTER_REFUND_OPERATOR_TOKEN (at least ${String(REFUND_OPERATOR_TOKEN_MIN_BYTES)} bytes)`);
  }
  const tokenEnv = shape.inboundFacilitator.tokenEnv;
  if (Buffer.byteLength(env[tokenEnv] ?? "", "utf8") < REFUND_OPERATOR_TOKEN_MIN_BYTES) {
    throw new ConfigError(`mainnet shape requires ${tokenEnv} (at least ${String(REFUND_OPERATOR_TOKEN_MIN_BYTES)} bytes)`);
  }
  const evidenceEnv = shape.evidenceRpcUrlEnv;
  const evidenceRaw = env[evidenceEnv];
  if (evidenceRaw === undefined || evidenceRaw === "" || !evidenceRaw.startsWith("https://")) {
    throw new ConfigError(`mainnet shape requires ${evidenceEnv} (an https URL)`);
  }
  assertAbsoluteHttpUrl(evidenceRaw, evidenceEnv, true);
  // journal と進み具合の控え（設計 §2.4）。控えは必須で、journal・lock とは別のパス（開く時の検査と同じ関数）。
  const journalPath = env["ROUTER_JOURNAL_PATH"] ?? "runtime/journal.ndjson";
  const checkpointPath = env[MAINNET_CHECKPOINT_PATH_ENV] ?? "";
  if (checkpointPath === "") throw new ConfigError(`mainnet shape requires ${MAINNET_CHECKPOINT_PATH_ENV} (the progress checkpoint of the journal)`);
  if (mainnetJournalPathsProblemOf(journalPath, checkpointPath) !== undefined) {
    throw new ConfigError(`mainnet shape: ${MAINNET_CHECKPOINT_PATH_ENV} must be a path other than the journal, its lock and the checkpoint temporary file`);
  }
  // `x402` の節: 受信の facilitator と証拠の設定だけ（静的 route が無いので上流の表は空）。
  const x402 = document["x402"];
  if (!isRecord(x402)) throw new ConfigError("mainnet shape requires the x402 section");
  for (const key of Object.keys(x402)) {
    if (!MAINNET_X402_KEYS.includes(key)) throw new ConfigError(`mainnet shape: x402.${key} is not a known field`);
  }
  const upstreams = x402["upstreams"];
  if (upstreams !== undefined && (!isRecord(upstreams) || Object.keys(upstreams).length !== 0)) {
    throw new ConfigError("mainnet shape requires x402.upstreams to be empty (there are no static routes)");
  }
  const inboundFacilitator = parseMainnetInboundFacilitator(x402["inboundFacilitators"], shape, networks);
  const inboundEvidence = parseMainnetInboundEvidence(x402["inboundEvidence"], shape);
  const principals = parsePrincipals(env["ROUTER_PRINCIPAL_TOKENS"]);
  const config: MainnetRuntimeConfig = {
    environment: "mainnet",
    router,
    http: { host, port, x402EntryBaseUrl: entry.origin, refundOperatorPort: refundPort },
    journalPath,
    checkpointPath,
    principals,
    inboundFacilitator,
    inboundEvidence: { ...inboundEvidence, rpcUrlEnv: evidenceEnv },
  };
  // journal・控え・lock は、Router がほかの部品として管理するディレクトリ（中の名前を消す）の中に置かない（開く時・初期化の時と同じ規則）。
  const managed = mainnetManagedStorageForConfigCheckOf(config);
  const storageProblem = managedStorageProblemOf(journalPath, checkpointPath, managed) ?? managedStorageOverlapProblemOf(managed);
  if (storageProblem !== undefined) throw new ConfigError(`mainnet shape: ${storageProblem}`);
  // 合成と同じ検査（束と実際に使う値の組）。行ごとの検査が先に通っていれば、ここで落ちることは無い（食い違いの見張り）。
  assertMainnetConfigMatchesConstants(config, constants, networks);
  // 時間の関係（設計 §3。合成も同じ関数で確かめる）。
  assertMainnetTiming(config);
  return config;
}

/**
 * mainnet の形のランタイム構成が束（と表）と同じ組であることを確かめる純粋関数。設定の解析の結果と、合成（`src/main.ts` の `composeMainnet`）の
 * 両方がここを通る（検査が 2 か所で食い違わないように）。見るのは**実際に組み立てに使う**値: この口のプロファイルは `handover.profiles` のちょうど 1 つで、
 * `profile` はその同じ object（別の値を持てない）。受信と送信の network・資産・桁、手数料、pay・rail・入口、送信の domain、受信の domain、返金、
 * 受信の facilitator（origin と token の env の名前）、証拠（network・RPC の env の名前・実装）。束に mainnet の形が無ければ本番の拒否と同じ文言。
 */
export function assertMainnetConfigMatchesConstants(config: MainnetRuntimeConfig, constants: DeploymentConstants, networks: readonly KnownNetwork[]): void {
  const shape = refuseMainnetWithoutShape(constants);
  const mismatch = (term: string): never => {
    throw new ConfigError(`mainnet shape: the config does not match the deployment constants (${term})`);
  };
  const router = config.router;
  if (router.environment !== "mainnet" || config.environment !== "mainnet") mismatch("environment");
  if (router.constantsId !== constants.id) mismatch("constants id");
  if (router.handover.profiles.length !== 1) mismatch("exactly one handover profile");
  const profile = router.handover.profiles[0]!;
  if (profile !== router.profile) mismatch("the handover profile is the effective profile");
  if (profile.rail !== "x402") return mismatch("pay, rail and entry");
  if (profile.sourceRail !== "x402" || profile.rail !== shape.handoverProfile.rail || profile.pay !== shape.handoverProfile.pay || profile.entry !== shape.handoverProfile.entry) mismatch("pay, rail and entry");
  const usdc = shape.usdc;
  if (profile.source.network !== shape.network || profile.source.asset !== usdc.asset || profile.source.decimals !== usdc.decimals || profile.source.payTo === undefined) mismatch("source terms");
  const destination = profile.destination;
  if (destination.scheme !== shape.scheme || destination.network !== shape.network || destination.asset !== usdc.asset || destination.decimals !== usdc.decimals) mismatch("destination terms");
  if (destination.tokenDomain === undefined || destination.tokenDomain.name !== usdc.domain.name || destination.tokenDomain.version !== usdc.domain.version) mismatch("destination domain");
  if (!hasExactly(profile.fee as unknown as Record<string, unknown>, MAINNET_FEE_KEYS) || profile.fee.flat !== shape.fee.flat || profile.fee.bps !== shape.fee.bps || profile.fee.min !== shape.fee.min) mismatch("fee rule");
  // 上限（設計 §7.3）: 予算は計算した値と同じ形・同じ値（件数、区分は 1 つで綴りも額も同じ、欄の過不足なし）、1 件の上流の額も同じ。
  if (!sameApprovedBudget(router.handover.budget, mainnetApprovedLimitsOf(shape).budget) || profile.maxUpstreamAmount !== shape.limits.maxUpstreamAmount) mismatch("limits");
  const table = eip3009DomainOfTable(networks, shape.network, usdc.asset);
  if (table === undefined || table.name !== usdc.domain.name || table.version !== usdc.domain.version || table.chainId !== shape.chainId) mismatch("network table domain");
  const inbound = router.inboundDomain;
  if (inbound.name !== usdc.domain.name || inbound.version !== usdc.domain.version || inbound.chainId !== shape.chainId || inbound.verifyingContract.toLowerCase() !== usdc.asset.toLowerCase()) mismatch("inbound domain");
  if (router.refunds.policy !== shape.refunds.policy || router.refunds.contact !== shape.refunds.contact) mismatch("refunds");
  const facilitator = config.inboundFacilitator;
  let facilitatorOrigin: string | undefined;
  try {
    facilitatorOrigin = new URL(facilitator.url).origin;
  } catch {
    facilitatorOrigin = undefined;
  }
  if (facilitator.network !== shape.network || facilitator.kind !== shape.inboundFacilitator.kind || facilitator.url !== facilitatorOrigin || facilitatorOrigin !== shape.inboundFacilitator.origin) mismatch("inbound facilitator");
  // env の名前は束の値だけ（呼ぶ側が作った構成で、別の env を選ばせない）。
  if (facilitator.tokenEnv !== shape.inboundFacilitator.tokenEnv) mismatch("inbound facilitator token env");
  const evidence = config.inboundEvidence;
  if (evidence.network !== shape.network || evidence.expectedImplementation !== usdc.expectedImplementation.toLowerCase()) mismatch("inbound evidence");
  if (evidence.rpcUrlEnv !== shape.evidenceRpcUrlEnv) mismatch("inbound evidence rpc env");
}

/** mainnet の形のランタイム構成を読む（`router.environment: "mainnet"` の設定だけ）。束は選択肢の `constants`（省けば本番の束 = 拒否）。 */
export function loadMainnetRuntimeConfig(
  env: Readonly<Record<string, string | undefined>>,
  readConfigFile: (path: string) => string,
  options: RuntimeConfigOptions = {},
): MainnetRuntimeConfig {
  const document = readConfigDocument(env, readConfigFile);
  if (routerEnvironmentOf(document["router"]) !== "mainnet") {
    throw new ConfigError('loadMainnetRuntimeConfig requires router.environment "mainnet"');
  }
  return mainnetRuntimeConfigOfDocument(document, env, options);
}

/** 種別で振り分けて読む（testnet は `loadRuntimeConfig` と同じ結果）。 */
export function loadDeploymentRuntimeConfig(
  env: Readonly<Record<string, string | undefined>>,
  readConfigFile: (path: string) => string,
  options: RuntimeConfigOptions = {},
): DeploymentRuntimeConfig {
  return deploymentRuntimeConfigOfDocument(readConfigDocument(env, readConfigFile), env, options);
}

/** 読んだ 1 つの文書から、種別で分かれたランタイム構成を作る（文書を読み直さない。入口が印を見た文書と同じものを検査して使うため）。 */
export function deploymentRuntimeConfigOfDocument(
  document: Record<string, unknown>,
  env: Readonly<Record<string, string | undefined>>,
  options: RuntimeConfigOptions = {},
): DeploymentRuntimeConfig {
  if (routerEnvironmentOf(document["router"]) === "mainnet") {
    return { environment: "mainnet", config: mainnetRuntimeConfigOfDocument(document, env, options) };
  }
  return { environment: "testnet", config: testnetRuntimeConfigOfDocument(document, env, options) };
}

/* ──────────────────────────────────────────────────────────────────────────────
 * 受取先の除外（設計 §1.4）。純粋関数。合成でのつなぎ込みは P-T2b。
 * ────────────────────────────────────────────────────────────────────────────── */

export type MainnetRecipientVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: "handover_recipient_is_signer" };

/**
 * mainnet の形の受取先の検査: この口の受取先は、Router が持つ**全ての** EVM の署名者のアドレス（network を問わない）と違うこと
 * （testnet の `checkHandoverRecipients` は同じ network の署名者とだけ比べる。testnet の検査は今のまま）。比較は大文字小文字を区別しない。
 */
export function checkMainnetHandoverRecipients(recipients: readonly string[], evmSignerAddresses: readonly string[]): MainnetRecipientVerdict {
  const signers = new Set(evmSignerAddresses.map((address) => address.toLowerCase()));
  return recipients.some((recipient) => signers.has(recipient.toLowerCase())) ? { ok: false, reason: "handover_recipient_is_signer" } : { ok: true };
}

/**
 * 上流の `payTo` として受けないアドレスの集合（小文字、重複なし）: 渡された集合に、この口の**全ての**プロファイルの受取先を足す
 * （Tempo の `handoverTempoOperatorAddressesOf` と同じ形）。
 */
export function mainnetUnacceptedPayToOf(profiles: readonly Pick<HandoverProfile, "source">[], others: readonly string[]): readonly string[] {
  const recipients = profiles.flatMap((profile) => (profile.source.payTo === undefined ? [] : [profile.source.payTo]));
  return [...new Set([...others, ...recipients].map((address) => address.toLowerCase()))];
}
