/**
 * **リモート MCP サーバ**（Streamable HTTP）。**製品コードではない**（鍵を扱う側）。
 *
 *   claude mcp add --transport http subetha-router https://router.subethalabs.com/mcp
 *
 * 審査員は clone も鍵の用意も不要。**支払いは審査員自身が行う**:
 *   審査員 ──①x402 で Router に払う──> Router ──②MPP で Provider に払う──> Provider
 * ①の署名は**審査員の手元**で作られ、Router には署名済み credential だけが届く。
 * **Router は審査員の鍵を持たない**（`src/**` に秘密鍵の参照は 0 件）。
 *
 * ②の送信レグは**運営の資金**。budget で上限を掛ける（ゼロにはしない＝暴走時に止めるため）。
 *
 * 認証は掛けない（誰でも quote を取れる）。**払わなければデータは返らない**ので、
 * タダ乗りはできない。quote 発行だけは無料なので、濫用対策は上限と rate limit に委ねる。
 *
 * usage: SUBETHA_OUTBOUND_PRIVATE_KEY=0x... PORT=8787 tsx tools/remote-mcp.ts
 */

import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { createIngressDrain, createMcpIngress } from "../src/mcp/ingress.js";
import { createX402Proxy } from "../src/mcp/x402-proxy.js";
import { DRAIN_TIMEOUT_MS } from "../src/shared/drain.js";
import { buildServer, sourceOfRequest } from "../src/mcp/server.js";
import { startListening, type Listening } from "../tests/fixtures/loopback.js";
import { diagnosticsChildEnvOf } from "./router-diagnostics.js";
import { facilitatorEnvSelectsMainnet, networkListSelectsMainnet } from "../src/shared/self-facilitator.js";
import { FACILITATOR_PERMANENT_ADVICE, FACILITATOR_STARTUP_REASONS, facilitatorStartupReasonOf, type FacilitatorPermanentReason, type FacilitatorStartupReason } from "./evm-facilitator-startup-reasons.js";
import { HOSTED_HANDOVER, hostedHandoverOf, HOSTED_EXACT, HOSTED_EXACT_ETH_PRICE_AT_ENV, HOSTED_EXACT_ETH_PRICE_ENV, baseFacilitatorOf, subethaExactOf, hostedExactOf, INBOUND, OUTBOUND_X402, RAILS_ACTIVATION, routerConfigOf, subethaFacilitatorUrlOf, type RailsActivation, MAINNET_PUBLIC, MAINNET_PUBLIC_REFUSED_ENTRY, mainnetPublicConfigOf, RAILS_NONE, EVM_CHAINS_ENV, EVM_FACILITATOR_URL_ENV, EVM_PROVIDER_PAYTO_ENV, EVM_TESTNET_CHAINS, EVM_TESTNETS, evmOf, evmProviderUrlEnvOf, evmTestnetsConfigOf, HOSTED_EVM_CHAINS, type EvmTestnetChain, type HostedEvmChain, EVM_MATRIX_ACTIVATION } from "./remote-mcp-config.js";
import { activationToEnv, MAINNET_WITNESS_ENV, railsChildEnvOf, railsOptionsOf, railsProvidersOf, railsReceiversOf } from "./rails-entry.js";
import { connect as netConnect } from "node:net";
import { privateKeyToAccount } from "viem/accounts";
import { PRODUCTION_DEPLOYMENT_CONSTANTS, type DeploymentConstants } from "../src/deployment-constants.js";
import { MAINNET_FACILITATOR_ENV } from "../src/shared/self-facilitator.js";
import { REFUND_OPERATOR_TOKEN_MIN_BYTES } from "../src/http/refund-operator.js";
import { journalLockPathOf, mainnetJournalPathsProblemOf } from "../src/core/mainnet-records.js";
import { handoverLedgerDirOf, isMainnetForbiddenEnvName, MAINNET_CHECKPOINT_PATH_ENV } from "../src/config-mainnet.js";
import { DIAGNOSTICS_PATH_ENV, DIAGNOSTICS_SWITCH_ENV, routerDiagnosticsPathOf } from "./router-diagnostics.js";

function note(message: string): void {
  process.stderr.write(`${message}\n`);
}

export class HostPlanError extends Error {
  readonly code: "env" | "rails" | "config" | "evm_facilitator" | "mainnet";
  /** mainnet の branch の拒否の理由（固定の語。値は持たない）。 */
  readonly reason: MainnetPlanRefusal | undefined;
  constructor(code: "env" | "rails" | "config" | "evm_facilitator" | "mainnet", reason?: MainnetPlanRefusal) {
    super(code === "env" ? "a required env is missing" : code === "rails" ? "rails receivers could not be derived" : code === "evm_facilitator" ? "the EVM facilitator env is incomplete" : code === "mainnet" ? `the mainnet public plan was refused (${reason ?? "refused"})` : "router config could not be generated");
    this.name = "HostPlanError";
    this.code = code;
    this.reason = reason;
  }
}

/** mainnet の branch で facilitator が使えない理由（固定の語。計画は Router だけで作る）。 */
export type MainnetFacilitatorUnavailable = "gas_key_missing" | "send_rpc_missing";

/** mainnet の branch の計画を作らない理由（固定の語）。 */
export type MainnetPlanRefusal =
  | "production_bundle"
  | "retired"
  | "bind_not_loopback"
  | "other_branch_env"
  | "env"
  | "keys_not_separate"
  | "gas_signer_mismatch"
  | "tokens_not_distinct"
  | "same_rpc_host"
  | "operator_port"
  | "port_collision"
  | "outputs_overlap"
  | "config";

function required(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = env[name];
  if (value === undefined || value === "") {
    throw new HostPlanError("env");
  }
  return value;
}

/** ホストの起動の選択肢。公開の入口と受け入れ用の起動（`tools/rails-acceptance-run.ts`）が同じ関数を使う。 */
export interface HostOptions {
  /** 多レールの有効化。公開の入口は定数 `RAILS_ACTIVATION`（G-4 で両方 true）。受け入れ用の起動は `--rails` で渡す。 */
  readonly activation: RailsActivation;
  /** MCP の入口を bind するアドレス（公開は 0.0.0.0、受け入れは 127.0.0.1）。 */
  readonly bind: string;
  readonly port: number;
  /** journal の固定パス（受け入れ用の起動は公開のものと別にする）。 */
  readonly journalPath: string;
  /**
   * **退役した**（`docs/mainnet-public-i1-design.md` §1.1・§10 D6、タスク P-T10）: 10 月の実証の構成（`docs/mainnet-first-route.md`）。生成と起動の branch は
   * もう無い。指定すると計画を作らない（`HostPlanError("mainnet", "retired")`）。入口の本番の拒否（`launcherSelectsMainnet`）も、この選択肢と env
   * `SUBETHA_MAINNET_FIRST_ROUTE` を拒んだまま。
   */
  readonly mainnetFirstRoute?: true;
  /**
   * mainnet の最初の公開（増分 I-1。設計 §6、タスク P-T10）: env `SUBETHA_MAINNET_PUBLIC=1` の branch。loopback だけ、専用の生成（`mainnetPublicConfigOf`）、
   * 専用の起動側の env（`MAINNET_PUBLIC_HOST_ENV`）。共有の鍵の env は読まない。ほかの branch の env・選択肢と同時には計画を作らない。
   * 入口の本番の拒否（`launcherSelectsMainnet`）は残る（外すのは P-T13）。
   */
  readonly mainnetPublic?: true;
  /**
   * **試験だけ**: 配備の定数の束。mainnet の branch の計画は束の mainnet の形から作る。渡さなければ本番の束（mainnet の形が無い = 計画を作らない）。
   * 本番の入口（`start`）は渡さない。env や設定で束を替える口は無い。
   */
  readonly deploymentConstantsForTest?: DeploymentConstants;
  /** 試験だけ: 標準の x402 入口を買い手に示す基点（既定は公開の origin `HOSTED_EXACT.publicOrigin`。loopback の入口で試すときに差し替える）。 */
  readonly x402EntryOriginForTest?: string;
  /**
   * EVM testnet 4 つ（`docs/evm-testnets-x402-design.md` §3.5）: 専用の入口（`tools/evm-testnets-run.ts`）だけが渡す。loopback 限定・専用の設定生成
   * `evmTestnetsConfigOf`・専用の子 process（`tools/evm-testnets-router-process.ts`。`localCounterparties` を渡すのはこの子だけ）。公開の入口は渡さない。
   */
  readonly evmTestnets?: {
    readonly chains: readonly EvmTestnetChain[];
    /**
     * 掛け合わせの検証（設計 §8）: 30 の `mx-*` route を足し、既存レール（Arc・Solana x402・Solana MPP・Tempo MPP）の受信・送信の能力の env を子に渡す。
     * 無ければ今までと同じ計画（設定・子の env とも不変）。
     */
    readonly matrix?: true;
  };
  /**
   * 自前の EVM facilitator の port（hosted 設計 §4。既定 `EVM_FACILITATOR_PORT` = 8611。コンテナの publish・Caddy の宛先と同じ）。
   * **試験だけ**が渡す（固定の 8611 は並列の試験で衝突する）。本番の入口（`start`・`tools/rails-acceptance-run.ts`）は渡さない（静的検査で固定する）。
   */
  readonly evmFacilitatorPortForTest?: number;
  /**
   * credential handover（`docs/handover-hosted-enable.md`）を出すか。公開の入口は定数 `HOSTED_HANDOVER.enabled` を渡す。無ければ出さない（計画は今までと同じ）。
   * `true` でも host の env `SUBETHA_HANDOVER=off` なら出さない（image を作り直さずに止める口）。出すには受信レール `subetha-exact` が有効であること。
   */
  readonly handover?: boolean;
}

/** 公開の子 process（既定の plan）。 */
export const PUBLIC_ROUTER_PROCESS = "tools/remote-router-process.ts";
/** EVM testnet の専用の子 process。 */
export const EVM_TESTNETS_ROUTER_PROCESS = "tools/evm-testnets-router-process.ts";

/** 自前の EVM facilitator の子 process（hosted 設計 §0・§4）。 */
export const EVM_FACILITATOR_PROCESS = "tools/evm-facilitator.ts";
/** facilitator の port（コンテナの中。`deploy/swap-image.sh` が host の `127.0.0.1:8611` に publish し、Caddy がそこへ流す）。 */
export const EVM_FACILITATOR_PORT = 8611;
/** `tools/evm-facilitator.ts` の `TOKEN_PATTERN` と同じ形（Router の子の `evmFacilitatorOriginOf` も同じ形だけを受ける）。 */
const EVM_FACILITATOR_TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;
/** 本番の env（root 所有 600 の env ファイル）の名前。facilitator の子にだけ、`EVM_FACILITATOR_*` の名前に写して渡す。 */
export const EVM_FACILITATOR_HOST_ENV = Object.freeze({
  key: "SUBETHA_EVM_FACILITATOR_KEY",
  token: "SUBETHA_EVM_FACILITATOR_TOKEN",
  log: "SUBETHA_EVM_FACILITATOR_LOG",
  gasCapPrefix: "SUBETHA_EVM_FACILITATOR_GAS_CAP_",
  rpcPrefix: "SUBETHA_EVM_FACILITATOR_RPC_",
});

/** facilitator の子の計画（純粋）。`url` は Router の子に渡す `http://127.0.0.1:<port>/<token>`（token を含むので出力しない）。 */
export interface EvmFacilitatorPlan {
  readonly script: string;
  readonly env: Readonly<Record<string, string>>;
  readonly port: number;
  readonly url: string;
  /** 有効な chain（受信か送信）の network。`/supported` にすべて載っていなければ Router の子を起動しない。 */
  readonly networks: readonly string[];
}

/** 起動の計画（純粋。process に触らない）: Router に渡す設定と、子プロセスの env（`ROUTER_CONFIG_PATH` は起動側が足す）。 */
export interface HostPlan {
  readonly config: Record<string, unknown>;
  readonly childEnv: Readonly<Record<string, string>>;
  readonly journalPath: string;
  /** 起動する子 process の script（repo の相対パス）。既定は公開の子 `tools/remote-router-process.ts`。 */
  readonly childScript: string;
  /** EVM testnet 3 つのどれか（受信か送信）が有効なときだけ: Router の子より先に起動する facilitator の子（hosted 設計 §4）。 */
  readonly facilitator?: EvmFacilitatorPlan;
  /** `subetha-exact` の実証が有効なときだけ: 公開の入口が標準の x402 の経路を受ける routeId（`docs/hosted-exact-enable-design.md` §5）。 */
  readonly x402EntryRouteIds?: readonly string[];
  /** credential handover が有効なときだけ `true`: 公開の入口が `/x402/v1/handover` の経路も受ける（`docs/handover-hosted-enable.md` §4）。 */
  readonly x402HandoverEntry?: true;
  /** mainnet の branch の計画だけ（タスク P-T10）。 */
  readonly mainnet?: MainnetPublicPlan;
}

/** mainnet の branch の計画の、入口と 2 つ目の子と初期化の道具の部分（純粋。秘密を含むので出力しない）。 */
export interface MainnetPublicPlan {
  /** 公開の入口の proxy が子へ渡す入口の名前（設定のプロファイルの入口から作る。`usdc` だけ）。 */
  readonly entries: readonly string[];
  /** 手前の proxy の principal（Router の子の `ROUTER_PRINCIPAL_TOKENS` の唯一の値。監視も同じ値で Router の health を読む）。 */
  readonly proxyPrincipal: { readonly id: string; readonly token: string };
  /** 返金の運用者の口の port（Router の子が買い手の口より先に listen する。公開の入口は、この port を確かめてから listen する）。 */
  readonly operatorPort: number;
  /**
   * facilitator の子（gas の鍵・token・送信の RPC。Router の送信の鍵は入れない）。立てるのと立て直すのは P-T11。
   * gas の鍵か送信の RPC が無い時は無い（`facilitatorUnavailable`）。その時も Router の子（回復・見届け・返金の運用者の口）は立てる（設計 §6）。
   */
  readonly facilitator?: { readonly script: string; readonly env: Readonly<Record<string, string>>; readonly port: number };
  /** facilitator が使えない理由（無ければ使える）。新しい決済は Router が facilitator の不在で断る。 */
  readonly facilitatorUnavailable?: MainnetFacilitatorUnavailable;
  /** 初期化の道具（`tools/journal-init.ts init`）。env は Router の子の env から鍵・診断・見届けを除いたもの（`ROUTER_CONFIG_PATH` は起動側が足す）。 */
  readonly journalInit: { readonly script: string; readonly args: readonly string[]; readonly env: Readonly<Record<string, string>> };
}

export interface RunningHost {
  readonly mcpPort: number;
  /** 実際に bind したアドレス（`http.address()`）。 */
  readonly mcpAddress: string;
  readonly routerPort: number;
  readonly journalPath: string;
  /** facilitator の子の port（起動したときだけ）。 */
  readonly facilitatorPort?: number;
  /**
   * mainnet の形の起動だけ: facilitator の子の恒久の拒否を読む口（P-T13b の 8。`MainnetFacilitatorSupervisor.permanentRefusal`）。呼ぶたびに今の値。
   * 恒久の理由で立て直しをやめていれば、その理由の語。そうでなければ `undefined`。
   */
  readonly mainnetFacilitatorRefusal?: () => FacilitatorPermanentReason | undefined;
  stop(): void;
}

/** 公開の入口の journal の既定（受け入れ用の起動はこれと別のパスでなければならない）。 */
export function publicJournalPathOf(env: Readonly<Record<string, string | undefined>>): string {
  return env["SUBETHA_JOURNAL_PATH"] ?? path.join(path.resolve("runtime"), "journal.ndjson");
}

/**
 * 自前の EVM facilitator の journal（hosted 設計 §2.3・§4）: **公開の journal のディレクトリ**の下の `evm-facilitator/journal.ndjson`（lock はその隣の
 * `facilitator.lock`）。公開の入口と受け入れ用の起動で **同じ 1 つ**（受け入れの Router の journal は別のパスのまま。facilitator は gas 鍵の状態なので分けない）。
 * コンテナでは `/app/runtime/evm-facilitator/journal.ndjson`（ボリューム）。
 */
export function evmFacilitatorJournalPathOf(env: Readonly<Record<string, string | undefined>>): string {
  return path.join(path.dirname(publicJournalPathOf(env)), "evm-facilitator", "journal.ndjson");
}

/**
 * 自前の EVM facilitator の診断の記録（設計 `docs/rejection-reasons-design.md` §2.1、タスク R-5）: journal と同じディレクトリの
 * `diagnostics.ndjson`（コンテナでは `/app/runtime/evm-facilitator/diagnostics.ndjson`）。公開と受け入れで同じ 1 つ（facilitator は 1 つ、lock で同時に 1 つ）。
 * 本番の env の `SUBETHA_DIAGNOSTICS=off` なら `undefined`（facilitator の子に path を渡さない = 記録しない）。
 */
export function evmFacilitatorDiagnosticsPathOf(env: Readonly<Record<string, string | undefined>>): string | undefined {
  if (env["SUBETHA_DIAGNOSTICS"] === "off") return undefined;
  return path.join(path.dirname(evmFacilitatorJournalPathOf(env)), "diagnostics.ndjson");
}

/** 有効な（受信か送信の）EVM testnet。 */
function evmUsedChainsOf(activation: RailsActivation): readonly HostedEvmChain[] {
  const evm = evmOf(activation);
  return HOSTED_EVM_CHAINS.filter((chain) => evm[chain].inbound || evm[chain].outbound);
}

/** Base Sepolia を facilitator が扱うか（`docs/base-sepolia-facilitator-design.md` §4）。 */
function baseFacilitatorUsed(activation: RailsActivation): boolean {
  const base = baseFacilitatorOf(activation);
  return base.provider || base.inbound;
}

/**
 * facilitator の子の計画（hosted 設計 §4）。子の env は allowlist: 本番の env の `SUBETHA_EVM_FACILITATOR_*` を `EVM_FACILITATOR_*` に写したものと、
 * 計画が決める bind・port・network・payTo の allowlist（Router の受取先と新 3 の Provider の受取先）・journal だけ。
 * 必須の env（gas 鍵・token・有効な chain ごとの gas の上限・Provider の受取先）が無い・token の形が違えば `HostPlanError("evm_facilitator")`（値は出さない）。
 * bind は入口と同じ（公開の入口は `0.0.0.0` = コンテナの中で publish に届く。受け入れの起動はその bind: コンテナの外の既定 `127.0.0.1` では facilitator も loopback だけ）。
 */
function evmFacilitatorPlanOf(options: HostOptions, env: Readonly<Record<string, string | undefined>>, receiver: string, chains: readonly HostedEvmChain[], base: boolean): EvmFacilitatorPlan {
  const present = (name: string): string => {
    const value = env[name];
    if (value === undefined || value === "") throw new HostPlanError("evm_facilitator");
    return value;
  };
  const key = present(EVM_FACILITATOR_HOST_ENV.key);
  const token = present(EVM_FACILITATOR_HOST_ENV.token);
  if (!EVM_FACILITATOR_TOKEN_PATTERN.test(token)) throw new HostPlanError("evm_facilitator");
  // 共通の allowlist（新 3）: Router の受取先と新 3 の Provider の受取先。Base だけのときは Router の受取先だけ。
  const commonPayTo = chains.length === 0 ? [receiver] : [receiver, present(EVM_PROVIDER_PAYTO_ENV)];
  const port = options.evmFacilitatorPortForTest ?? EVM_FACILITATOR_PORT;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new HostPlanError("evm_facilitator");
  const networks: string[] = [...chains.map((chain) => EVM_TESTNETS[chain].network as string), ...(base ? [INBOUND.network] : [])];
  const perChain: Record<string, string> = {};
  for (const network of networks) {
    const chainId = network.slice("eip155:".length);
    perChain[`EVM_FACILITATOR_GAS_CAP_${chainId}`] = present(`${EVM_FACILITATOR_HOST_ENV.gasCapPrefix}${chainId}`);
    const rpc = env[`${EVM_FACILITATOR_HOST_ENV.rpcPrefix}${chainId}`];
    if (rpc !== undefined && rpc !== "") perChain[`EVM_FACILITATOR_RPC_${chainId}`] = rpc;
    // Base だけの allowlist（共通のものは広げない。設計 base-sepolia §2.5）。
    if (network === INBOUND.network) perChain[`EVM_FACILITATOR_PAYTO_ALLOWLIST_${chainId}`] = [receiver, OUTBOUND_X402.payTo].join(",");
  }
  const log = env[EVM_FACILITATOR_HOST_ENV.log];
  const diagnostics = evmFacilitatorDiagnosticsPathOf(env);
  return {
    script: EVM_FACILITATOR_PROCESS,
    port,
    url: `http://127.0.0.1:${port}/${token}`,
    networks,
    env: {
      EVM_FACILITATOR_KEY: key,
      EVM_FACILITATOR_TOKEN: token,
      EVM_FACILITATOR_BIND: options.bind,
      EVM_FACILITATOR_PORT: String(port),
      EVM_FACILITATOR_NETWORKS: networks.join(","),
      EVM_FACILITATOR_PAYTO_ALLOWLIST: commonPayTo.join(","),
      ...perChain,
      EVM_FACILITATOR_JOURNAL: evmFacilitatorJournalPathOf(env),
      ...(log === undefined || log === "" ? {} : { EVM_FACILITATOR_LOG: log }),
      ...(diagnostics === undefined ? {} : { EVM_FACILITATOR_DIAGNOSTICS: diagnostics }),
    },
  };
}

/**
 * 起動の計画を作る（純粋関数。試験で確かめる）。**1 つの値 `options.activation`** が、設定生成（`routerConfigOf`）と子プロセスの
 * 能力の env（`railsChildEnvOf` → `SUBETHA_RAILS_ACTIVATION`）の両方を決める。無効なら受取鍵・受取 owner・RPC の env は読まない。
 */
/** 式の価格が有効なときだけ、ETH の価格の env を子に渡す（空・無しは渡さない。形と期限の判定は子の Router。`docs/exact-pricing-design.md` §9）。 */
function exactPricingChildEnvOf(activation: RailsActivation, env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  if (subethaExactOf(activation).formulaPricing !== true) return {};
  const out: Record<string, string> = {};
  for (const [from, to] of [[HOSTED_EXACT_ETH_PRICE_ENV, "ROUTER_SUBETHA_EXACT_ETH_PRICE"], [HOSTED_EXACT_ETH_PRICE_AT_ENV, "ROUTER_SUBETHA_EXACT_ETH_PRICE_AT"]] as const) {
    const value = env[from];
    if (value !== undefined && value !== "") out[to] = value;
  }
  return out;
}

export function hostPlanOf(options: HostOptions, env: Readonly<Record<string, string | undefined>>): HostPlan {
  // 10 月の実証の構成は退役した（設計 §10 D6）。鍵の env を読む前に拒む。
  if (options.mainnetFirstRoute !== undefined) throw new HostPlanError("mainnet", "retired");
  // mainnet の branch は、共有の鍵の env を読む前に選ぶ（設計 §6）。
  if (options.mainnetPublic !== undefined) return mainnetPublicPlanOf(options, env);
  // 送信レグ（Provider への支払い）は運営の資金。受信レグの鍵はここには無い。
  const outboundKey = required(env, "SUBETHA_OUTBOUND_PRIVATE_KEY");
  const receiver = required(env, "SUBETHA_ROUTER_RECEIVER");
  if (options.evmTestnets !== undefined) {
    return options.evmTestnets.matrix === true ? evmMatrixPlanOf(options, env, outboundKey, receiver, options.evmTestnets.chains) : evmTestnetsPlanOf(options, env, outboundKey, receiver, options.evmTestnets.chains);
  }
  let rails;
  try {
    rails = railsOptionsOf(options.activation, env);
  } catch {
    throw new HostPlanError("rails");
  }
  /**
   * MPP 受信を公開するかどうか。**両方そろって初めて有効**:
   * - `SUBETHA_MPP_INBOUND_SECRET`: challenge の HMAC 束縛鍵（32 バイト以上）
   * - `SUBETHA_OUTBOUND_X402_KEY`: x402 送信（Provider A）に払う鍵。**USDC 残高が要る**
   * 片方だけだと起動が fail closed で止まるので、**両方ある時だけ route を足す**。
   */
  const mppInboundSecret = env["SUBETHA_MPP_INBOUND_SECRET"] ?? "";
  /**
   * Solana の MPP 受信（`docs/mpp-solana-design.md` §6.2）は Tempo と同じ HMAC の秘密を使う。**Tempo の MPP 受信が無効でも要る**ので、
   * `solanaMpp.inbound` で秘密が無ければ計画を作らない（子の Router が `ROUTER_MPP_INBOUND_SECRET is required` で止まるより前に、固定文で止める）。
   */
  if (options.activation.solanaMpp.inbound && mppInboundSecret === "") {
    throw new HostPlanError("env");
  }
  /**
   * x402 送信の鍵。**既定は送信レグの鍵を流用**する（同じ運営ウォレットが両レグを払う
   * 構成が普通で、env を 2 本に増やす理由がない）。別ウォレットにしたいときだけ上書きする。
   * どちらにせよ **Base Sepolia USDC の残高が要る**。
   */
  const x402OutboundKey = env["SUBETHA_OUTBOUND_X402_KEY"] ?? outboundKey;
  const mppInboundEnabled = mppInboundSecret !== "";
  const journalPath = options.journalPath;
  /**
   * EVM testnet 3 つ（hosted 設計 §4）: どれかが有効なら facilitator の子を計画し、その URL（`http://127.0.0.1:<port>/<token>`）を設定生成と Router の子に渡す。
   * 親の env の `SUBETHA_EVM_FACILITATOR_URL` は使わない（URL は計画が token と port から作る）。全部無効なら env も計画も今と同じ。
   */
  const evmChains = evmUsedChainsOf(options.activation);
  const baseFacilitator = baseFacilitatorUsed(options.activation);
  const facilitator = evmChains.length === 0 && !baseFacilitator ? undefined : evmFacilitatorPlanOf(options, env, receiver, evmChains, baseFacilitator);
  const configEnv = facilitator === undefined ? env : { ...env, [EVM_FACILITATOR_URL_ENV]: facilitator.url };
  // `subetha-exact` の実証の host の env（有効なときだけ読む。欠けていれば固定文で止める）。
  let hostedExact: ReturnType<typeof hostedExactOf>;
  try {
    hostedExact = hostedExactOf(env, options.activation);
  } catch {
    throw new HostPlanError("env");
  }
  // credential handover（`docs/handover-hosted-enable.md`）: 入口が求め、host の env が止めていないときだけ。保管の場所は journal の隣（永続のボリュームの中）。
  let handover: boolean;
  try {
    handover = hostedHandoverOf(env, options.activation, options.handover === true);
  } catch {
    throw new HostPlanError("env");
  }
  let config: Record<string, unknown>;
  try {
    config = routerConfigOf(configEnv, receiver, mppInboundEnabled, handover ? { ...rails, handover: { vaultDir: path.join(path.dirname(journalPath), HOSTED_HANDOVER.vaultDirName) } } : rails);
  } catch {
    throw new HostPlanError("config");
  }
  /**
   * x402 送信の鍵が要るか: **生成した設定に x402 の送信（route かプロファイル）があるとき**（送信の設計 §6.2）。
   * 以前は MPP 受信のときだけ渡していて、Arc／Solana 受信 → Base 送信の動的プロファイルに漏れていた（U5 で修正）。
   */
  const needsX402Key = hasX402Outbound(config);
  const childEnv: Record<string, string> = {
      // MPP 送信（Provider B）。既存経路。
      SUBETHA_OUTBOUND_MPP_KEY: outboundKey,
      // x402 送信（Provider A・Arc）。生成した設定が x402 の送信を持つときだけ渡す。
      ...(needsX402Key ? { SUBETHA_OUTBOUND_X402_KEY: x402OutboundKey } : {}),
      ROUTER_JOURNAL_PATH: journalPath,
      ROUTER_HTTP_PORT: "0",
      ROUTER_CANONICAL_BASE_URL: "http://127.0.0.1:8500",
      ROUTER_PRINCIPAL_TOKENS: "judge:public",
      ROUTER_ADAPTER_MODE: "real",
      // SubEtha（zUSDC）の受信が有効なら、その facilitator（設定生成が形を確かめ済み。設計 §4.1）。無効なら今までどおりの埋め草（subetha の route が無いので使われない）。
      ROUTER_SUBETHA_FACILITATOR_URL: subethaFacilitatorUrlOf(env, options.activation) ?? INBOUND.facilitator,
      // Base Sepolia の受信: 既定は x402.org、`baseFacilitator.inbound` なら自前の facilitator（設計 base-sepolia §4）。
      ROUTER_X402_INBOUND_FACILITATOR_URL: baseFacilitatorOf(options.activation).inbound && facilitator !== undefined ? facilitator.url : INBOUND.facilitator,
      // 受信 offer の有効期間。承認期限は min(approvalTtlMs, offerExpiry) で切られるので、
      // 既定の 120 秒だと**人間が承認する運用では先に切れる**（実測で指摘された）。
      ROUTER_X402_INBOUND_OFFER_SECONDS: env["SUBETHA_OFFER_SECONDS"] ?? "600",
      /**
       * Tempo の RPC（設定があるとき）。子プロセスの env は allowlist 方式（`startListening`）なので、**ここで明示的に渡さないと届かない**。
       * 送信（`tools/remote-router-process.ts` が `SUBETHA_TEMPO_RPC_URL` を読む）と受信の照合（`ROUTER_MPP_INBOUND_RPC_URL`）の両方に同じ値を渡す。
       * 以前は渡していなかったので、設定していても送信は公開 RPC を使っていた（T15 のレビューで発見）。
       */
      ...(env["SUBETHA_TEMPO_RPC_URL"] === undefined || env["SUBETHA_TEMPO_RPC_URL"] === ""
        ? {}
        : { SUBETHA_TEMPO_RPC_URL: env["SUBETHA_TEMPO_RPC_URL"], ROUTER_MPP_INBOUND_RPC_URL: env["SUBETHA_TEMPO_RPC_URL"] }),
      // MPP 受信の秘密: Tempo の MPP 受信か Solana の MPP 受信があるとき（設計 §6.2。上の検査で `solanaMpp.inbound` なら秘密は空でない）。
      ...(mppInboundEnabled || options.activation.solanaMpp.inbound
        ? {
            ROUTER_MPP_INBOUND_SECRET: mppInboundSecret,
            ROUTER_MPP_INBOUND_OFFER_SECONDS: env["SUBETHA_OFFER_SECONDS"] ?? "600",
          }
        : {}),
      // 多レール: 有効化の値と、有効なレールの受取鍵・RPC だけ（`tools/rails-entry.ts`）。
      ...railsChildEnvOf(options.activation, env),
      // 自前の facilitator の URL と token だけ（gas 鍵は渡さない。hosted 設計 §4）。子はこの origin だけで `localCounterparties` を作る。
      ...(facilitator === undefined ? {} : { [EVM_FACILITATOR_URL_ENV]: facilitator.url }),
      // 診断の記録のファイル（`docs/rejection-reasons-design.md` §2.1、タスク R-2）: journal の隣。`SUBETHA_DIAGNOSTICS=off` なら足さない。
      ...diagnosticsChildEnvOf(journalPath, env),
      // `subetha-exact` の実証（`docs/hosted-exact-enable-design.md` §6）: tenant の URL、token のファイルの path（値ではない）、標準入口を買い手に示す基点。
      ...(hostedExact === undefined
        ? {}
        : { ROUTER_SUBETHA_EXACT_FACILITATOR_URL: hostedExact.facilitatorUrl, ...(hostedExact.settleFacilitatorUrl === undefined ? {} : { ROUTER_SUBETHA_EXACT_SETTLE_FACILITATOR_URL: hostedExact.settleFacilitatorUrl }), ...(hostedExact.settleTokenFile === undefined ? {} : { ROUTER_SUBETHA_EXACT_SETTLE_TOKEN_FILE: hostedExact.settleTokenFile }), ROUTER_SUBETHA_EXACT_TOKEN_FILE: hostedExact.tokenFile, ...exactPricingChildEnvOf(options.activation, env), ROUTER_X402_ENTRY_BASE_URL: options.x402EntryOriginForTest ?? HOSTED_EXACT.publicOrigin }),
  };
  return {
    config,
    childEnv,
    journalPath,
    childScript: PUBLIC_ROUTER_PROCESS,
    ...(facilitator === undefined ? {} : { facilitator }),
    ...(hostedExact === undefined ? {} : { x402EntryRouteIds: [HOSTED_EXACT.routeId] }),
    ...(handover ? { x402HandoverEntry: true as const } : {}),
  };
}

/* ------------------------------------------------------------------ mainnet の branch（`docs/mainnet-public-i1-design.md` §6、タスク P-T10） */

/** mainnet の branch を選ぶ env（値 `1`）。入口の本番の拒否は、この名前があれば値を読まずに拒む（P-T13 まで）。 */
export const MAINNET_PUBLIC_ENV = "SUBETHA_MAINNET_PUBLIC";

/**
 * mainnet の branch の起動側の env（root だけが読める env のファイル。設計 §10 D5）。共有の鍵の env（`SUBETHA_OUTBOUND_PRIVATE_KEY` など）とは別の名前で、
 * 起動側だけが読み、子にはそれぞれの子が要る値だけを、子の読む名前に写して渡す。
 */
export const MAINNET_PUBLIC_HOST_ENV = Object.freeze({
  /** Router の送信用の鍵（Base の USDC。Router の子だけ）。 */
  routerKey: "SUBETHA_MAINNET_ROUTER_KEY",
  /** facilitator の gas の鍵（ETH だけ。facilitator の子だけ）。 */
  gasKey: "SUBETHA_MAINNET_GAS_KEY",
  /** gas の鍵のアドレスとして期待する値（鍵とは別に与える）。 */
  gasSigner: "SUBETHA_MAINNET_GAS_SIGNER",
  /** facilitator の verify・settle の token（Router の子と facilitator の子）。 */
  facilitatorToken: "SUBETHA_MAINNET_FACILITATOR_TOKEN",
  /** facilitator の準備の口の token（facilitator の子と見張りだけ。Router の子には渡さない）。 */
  readinessToken: "SUBETHA_MAINNET_FACILITATOR_READINESS_TOKEN",
  /** facilitator の送信の RPC（https。facilitator の子だけ）。 */
  sendRpcUrl: "SUBETHA_MAINNET_SEND_RPC_URL",
  /** Router の受信の証拠の RPC（https。Router の子と初期化の道具だけ。送信の RPC と別の host）。 */
  evidenceRpcUrl: "SUBETHA_MAINNET_EVIDENCE_RPC_URL",
  refundOperatorPort: "SUBETHA_MAINNET_REFUND_OPERATOR_PORT",
  refundOperatorToken: "SUBETHA_MAINNET_REFUND_OPERATOR_TOKEN",
  /** 手前の proxy の principal の token（Router の子の唯一の principal。監視も同じ値で health を読む）。 */
  proxyToken: "SUBETHA_MAINNET_PROXY_TOKEN",
  /** 買い手に示す公開の https の origin。 */
  publicOrigin: "SUBETHA_MAINNET_PUBLIC_ORIGIN",
  /** journal の配備の id（`tools/journal-init.ts new-id`）。Router と facilitator の journal の印に同じ値。 */
  deploymentId: "SUBETHA_MAINNET_DEPLOYMENT_ID",
  /** この口の専用の受取先。 */
  recipient: "SUBETHA_MAINNET_RECIPIENT",
  /** 承認した上流の一覧（JSON の配列。設計 §4・§10 D7）。 */
  upstreams: "SUBETHA_MAINNET_UPSTREAMS",
  /** testnet の facilitator・payer のアドレス（カンマ区切り。gas の署名者はこのどれとも違うこと）。 */
  testnetAddresses: "SUBETHA_MAINNET_TESTNET_ADDRESSES",
  /** 最初の入金の届け出（wei の 10 進。最初の起動だけ。任意）。 */
  initialFundedWei: "SUBETHA_MAINNET_INITIAL_FUNDED_WEI",
});

/** 手前の proxy の principal の id（Router の子の `ROUTER_PRINCIPAL_TOKENS` の唯一の id）。 */
export const MAINNET_PROXY_PRINCIPAL_ID = "proxy";
/** mainnet の形の facilitator の子（process の組み立ては P-T11。今は試験の入口だけ）。 */
export const MAINNET_FACILITATOR_PROCESS = "tools/evm-facilitator-mainnet.ts";
/** 初期化の道具。 */
export const JOURNAL_INIT_PROCESS = "tools/journal-init.ts";

/**
 * mainnet の branch と同時に与えてはいけない、ほかの branch の env（名前だけを見る。値は読まない）: 多レールの有効化、Tempo・MPP、Solana、Arc、
 * 84532 と testnet の EVM の facilitator（起動側の `SUBETHA_EVM_…` と子の名前 `EVM_FACILITATOR_…`）、SubEtha・`subetha-exact`、testnet の handover の switch、
 * 退役した 10 月の branch。
 */
const MAINNET_OTHER_BRANCH_ENV = /^(?:SUBETHA_(?:RAILS_ACTIVATION$|TEMPO_|MPP_|SOLANA_|OUTBOUND_(?:MPP|SOLANA)_KEY$|EVM_|MAINNET_FIRST_ROUTE$|ZERC20_|EXACT_|ARC_|HANDOVER$)|EVM_FACILITATOR_)/;
const PRIVATE_KEY_FORM = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS_FORM = /^0x[0-9a-fA-F]{40}$/;
const DEPLOYMENT_ID_FORM = /^[0-9a-f]{32}$/;
/** 手前の proxy の principal の token（`ROUTER_PRINCIPAL_TOKENS` の区切り `,`・`:` と空白を含まない）。 */
const PRINCIPAL_TOKEN_FORM = /^[A-Za-z0-9_-]{32,256}$/;
const WEI_FORM = /^[1-9][0-9]{0,77}$/;

/** https の URL（userinfo・fragment なし、host あり）。合わなければ `undefined`。 */
function httpsUrlOf(raw: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  return url.protocol === "https:" && url.hostname !== "" && url.username === "" && url.password === "" && url.hash === "" ? url : undefined;
}

/** 比べる host（小文字、末尾の DNS の点を外す。port は見ない）。 */
function comparableHostOf(url: URL): string {
  return url.hostname.toLowerCase().replace(/\.$/, "");
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || /^127\./.test(host) || /^\[::ffff:7f/.test(host);
}

/** `dir` の中（`dir` 自身を含む）か。字面の絶対パスで比べる。 */
function isWithin(dir: string, file: string): boolean {
  const relative = path.relative(path.resolve(dir), path.resolve(file));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * mainnet の branch の出力先の重なりの検査（P-T4a からの持ち越し: 診断の出力先）。Router の journal・lock・控え、facilitator の journal・控え、Router の診断の
 * ファイルが互いに別で、どれも管理されるディレクトリ（中の名前を消す部品）の中に無く、facilitator と診断は Router の journal と別のディレクトリにある。
 * 違反の文（種類の名前だけ。パスは出さない）か `undefined`。
 */
export function mainnetOutputsProblemOf(paths: {
  readonly journal: string;
  readonly checkpoint: string;
  readonly facilitatorJournal: string;
  readonly facilitatorCheckpoint: string;
  readonly diagnostics?: string;
  readonly managed: readonly string[];
}): string | undefined {
  const files: [string, string][] = [
    ["journal", paths.journal],
    ["journal lock", journalLockPathOf(paths.journal)],
    ["checkpoint", paths.checkpoint],
    ["facilitator journal", paths.facilitatorJournal],
    ["facilitator checkpoint", paths.facilitatorCheckpoint],
    ...(paths.diagnostics === undefined ? [] : [["diagnostics", paths.diagnostics] as [string, string]]),
  ];
  const resolved = files.map(([, file]) => path.resolve(file));
  if (new Set(resolved).size !== resolved.length) return "the journals, checkpoints, lock and diagnostics must be different files";
  // ファイルとディレクトリの重なり: どのファイルも、ほかのファイルの親のディレクトリ（またはその上）であってはならない（初期化と起動の両方が通らない）。
  for (const [index, file] of resolved.entries()) {
    if (resolved.some((other, otherIndex) => otherIndex !== index && isWithin(file, other))) return "a journal, checkpoint, lock or diagnostics file must not be a directory of another";
  }
  for (const [name, file] of files) {
    if (paths.managed.some((dir) => isWithin(dir, file))) return `the ${name} must not be inside a directory the Router manages`;
  }
  const routerDir = path.resolve(path.dirname(paths.journal));
  if (path.resolve(path.dirname(paths.facilitatorJournal)) === routerDir) return "the facilitator journal must be in a directory other than the Router journal";
  if (paths.diagnostics !== undefined) {
    const diagnosticsDir = path.resolve(path.dirname(paths.diagnostics));
    if (diagnosticsDir === routerDir || diagnosticsDir === path.resolve(path.dirname(paths.facilitatorJournal))) return "the diagnostics must be in a directory of their own";
  }
  return undefined;
}

/**
 * mainnet の branch の計画（純粋。設計 §6）: 束の mainnet の形から設定を作り、Router の子・facilitator の子・初期化の道具の env を組み立てる。
 * 順: 束（本番の束は拒む）→ bind → ほかの branch（選択肢と env の名前）→ 起動側の env の値 → 鍵の分離 → token の分離 → RPC の host → 運用者の port →
 * 出力先の重なり → 生成 → 組み立てた env の分離の確かめ。値は例外に入れない（理由の固定の語だけ）。
 */
function mainnetPublicPlanOf(options: HostOptions, env: Readonly<Record<string, string | undefined>>): HostPlan {
  const refuse = (reason: MainnetPlanRefusal): HostPlanError => new HostPlanError("mainnet", reason);
  const shape = (options.deploymentConstantsForTest ?? PRODUCTION_DEPLOYMENT_CONSTANTS).mainnetShape;
  if (shape === undefined) throw refuse("production_bundle");
  if (options.bind !== "127.0.0.1") throw refuse("bind_not_loopback");
  if (options.evmTestnets !== undefined || options.handover !== undefined || activationToEnv(options.activation) !== "" || subethaExactOf(options.activation).inbound) throw refuse("other_branch_env");
  // 起動側の名前（ほかの branch）と、Router の mainnet の読み込みが拒む名前（`src/config-mainnet.ts` の一覧が唯一の源）。名前があるだけで拒む。
  if (Object.keys(env).some((name) => MAINNET_OTHER_BRANCH_ENV.test(name) || isMainnetForbiddenEnvName(name))) throw refuse("other_branch_env");
  const E = MAINNET_PUBLIC_HOST_ENV;
  const value = (name: string): string => {
    const raw = env[name];
    if (raw === undefined || raw === "") throw refuse("env");
    return raw;
  };
  /** facilitator だけの入力: 無ければ `undefined`（Router だけの計画になり得る）。あれば形を確かめる。 */
  const optional = (name: string): string | undefined => {
    const raw = env[name];
    return raw === undefined || raw === "" ? undefined : raw;
  };
  const addressOfKey = (key: string): string => {
    if (!PRIVATE_KEY_FORM.test(key)) throw refuse("env");
    try {
      return privateKeyToAccount(key as `0x${string}`).address;
    } catch {
      throw refuse("env");
    }
  };
  // 鍵（2 本。それぞれ専用）とアドレス。gas の鍵・その署名者・testnet のアドレスは facilitator だけの入力（Codex review 1 Must 2: 無くても Router の
  // 回復・見届け・返金の口は立てる）。あれば、無い入力に関係なく、食い違いを拒む。
  const routerKey = value(E.routerKey);
  const routerAddress = addressOfKey(routerKey);
  const gasKey = optional(E.gasKey);
  const gasAddress = gasKey === undefined ? undefined : addressOfKey(gasKey);
  const gasSigner = optional(E.gasSigner);
  const recipient = value(E.recipient);
  const testnetRaw = optional(E.testnetAddresses);
  const testnetAddresses = testnetRaw === undefined ? undefined : testnetRaw.split(",").map((entry) => entry.trim());
  if ((gasSigner !== undefined && !ADDRESS_FORM.test(gasSigner)) || !ADDRESS_FORM.test(recipient) || (testnetAddresses !== undefined && testnetAddresses.some((entry) => !ADDRESS_FORM.test(entry)))) throw refuse("env");
  if (gasKey !== undefined && gasAddress !== undefined) {
    if (routerKey.toLowerCase() === gasKey.toLowerCase() || routerAddress.toLowerCase() === gasAddress.toLowerCase()) throw refuse("keys_not_separate");
    if (gasSigner !== undefined && gasAddress.toLowerCase() !== gasSigner.toLowerCase()) throw refuse("gas_signer_mismatch");
  }
  const gasIdentity = (gasAddress ?? gasSigner)?.toLowerCase();
  if (gasIdentity !== undefined && [routerAddress, recipient, ...(testnetAddresses ?? [])].some((entry) => entry.toLowerCase() === gasIdentity)) throw refuse("keys_not_separate");
  // token（4 つ。互いに別の値。準備の token は facilitator だけの入力）。
  const facilitatorToken = value(E.facilitatorToken);
  const readinessToken = optional(E.readinessToken);
  const refundToken = value(E.refundOperatorToken);
  const proxyToken = value(E.proxyToken);
  if (!EVM_FACILITATOR_TOKEN_PATTERN.test(facilitatorToken) || (readinessToken !== undefined && !EVM_FACILITATOR_TOKEN_PATTERN.test(readinessToken)) || !PRINCIPAL_TOKEN_FORM.test(proxyToken) || Buffer.byteLength(refundToken, "utf8") < REFUND_OPERATOR_TOKEN_MIN_BYTES) throw refuse("env");
  const tokens = [facilitatorToken, refundToken, proxyToken, ...(readinessToken === undefined ? [] : [readinessToken])];
  if (new Set(tokens).size !== tokens.length) throw refuse("tokens_not_distinct");
  // RPC（送信と証拠。別の host。事業者が別であることは配備の手順で別に確かめる: 手順書の「RPC の事業者の独立」の欄）。送信の RPC は facilitator だけの入力。
  const sendRaw = optional(E.sendRpcUrl);
  const sendRpc = sendRaw === undefined ? undefined : httpsUrlOf(sendRaw);
  const evidenceRpc = httpsUrlOf(value(E.evidenceRpcUrl));
  if ((sendRaw !== undefined && sendRpc === undefined) || evidenceRpc === undefined) throw refuse("env");
  if (sendRpc !== undefined && comparableHostOf(sendRpc) === comparableHostOf(evidenceRpc)) throw refuse("same_rpc_host");
  // facilitator が使えるか: gas の鍵と送信の RPC の両方がある時だけ。その時は facilitator のほかの入力（署名者・準備の token・testnet のアドレス）も要る。
  const facilitatorUnavailable: MainnetFacilitatorUnavailable | undefined = gasKey === undefined ? "gas_key_missing" : sendRpc === undefined ? "send_rpc_missing" : undefined;
  if (facilitatorUnavailable === undefined && (gasSigner === undefined || readinessToken === undefined || testnetAddresses === undefined)) throw refuse("env");
  // 公開の origin・配備の id・上流の一覧・最初の入金の届け出。
  const origin = httpsUrlOf(value(E.publicOrigin));
  if (origin === undefined || isLoopbackHost(comparableHostOf(origin)) || origin.pathname !== "/" || origin.search !== "") throw refuse("env");
  const deploymentId = value(E.deploymentId);
  if (!DEPLOYMENT_ID_FORM.test(deploymentId)) throw refuse("env");
  let upstreams: unknown;
  try {
    upstreams = JSON.parse(value(E.upstreams));
  } catch {
    throw refuse("env");
  }
  if (!Array.isArray(upstreams)) throw refuse("env");
  const initialFunded = env[E.initialFundedWei];
  if (initialFunded !== undefined && !WEI_FORM.test(initialFunded)) throw refuse("env");
  // 運用者の port: 公開の入口・facilitator の port と違う。
  const facilitatorPort = Number(new URL(shape.inboundFacilitator.origin).port);
  const operatorRaw = value(E.refundOperatorPort);
  const operatorPort = /^[0-9]{1,5}$/.test(operatorRaw) ? Number(operatorRaw) : Number.NaN;
  if (!Number.isInteger(operatorPort) || operatorPort < 1 || operatorPort > 65_535 || operatorPort === options.port || operatorPort === facilitatorPort) throw refuse("operator_port");
  // 公開の入口と facilitator の port（facilitator が使えない計画でも: 入口が facilitator の port を塞ぐと、後の立ち直りができない）。準備の口は
  // facilitator と同じ listener なので、別の port は無い。これで入口・運用者・facilitator の全ての組が別になる。
  if (options.port === facilitatorPort) throw refuse("port_collision");
  // 置き場所（1 つのディレクトリの下。facilitator と診断は別のディレクトリ）。
  const journalPath = options.journalPath;
  const dir = path.dirname(journalPath);
  const checkpointPath = path.join(dir, "journal.checkpoint.json");
  const vaultDir = path.join(dir, "handover-vault");
  const facilitatorJournal = path.join(dir, "facilitator", "journal.ndjson");
  const facilitatorCheckpoint = path.join(dir, "facilitator", "journal.checkpoint.json");
  const diagnostics = env[DIAGNOSTICS_SWITCH_ENV] === "off" ? undefined : routerDiagnosticsPathOf(journalPath);
  if (
    mainnetJournalPathsProblemOf(journalPath, checkpointPath) !== undefined ||
    mainnetOutputsProblemOf({ journal: journalPath, checkpoint: checkpointPath, facilitatorJournal, facilitatorCheckpoint, ...(diagnostics === undefined ? {} : { diagnostics }), managed: [vaultDir, handoverLedgerDirOf(journalPath)] }) !== undefined
  ) {
    throw refuse("outputs_overlap");
  }
  let config: Record<string, unknown>;
  try {
    config = mainnetPublicConfigOf({ deploymentId, recipient, upstreams, vaultDir }, shape);
  } catch {
    throw refuse("config");
  }
  const profiles = ((config["router"] as { handover: { profiles: { entry: string }[] } }).handover.profiles);
  const entries = profiles.map((profile) => profile.entry);
  if (entries.length !== 1 || entries.includes(MAINNET_PUBLIC_REFUSED_ENTRY)) throw refuse("config");
  // Router の子と初期化の道具が同じ設定を読む env（鍵・診断・見届けを除く）。
  const shared: Record<string, string> = {
    ROUTER_ADAPTER_MODE: "real",
    ROUTER_HTTP_HOST: "127.0.0.1",
    ROUTER_HTTP_PORT: "0",
    ROUTER_X402_ENTRY_BASE_URL: origin.origin,
    ROUTER_REFUND_OPERATOR_PORT: String(operatorPort),
    ROUTER_REFUND_OPERATOR_TOKEN: refundToken,
    [shape.inboundFacilitator.tokenEnv]: facilitatorToken,
    [shape.evidenceRpcUrlEnv]: evidenceRpc.href,
    ROUTER_JOURNAL_PATH: journalPath,
    [MAINNET_CHECKPOINT_PATH_ENV]: checkpointPath,
    ROUTER_PRINCIPAL_TOKENS: `${MAINNET_PROXY_PRINCIPAL_ID}:${proxyToken}`,
  };
  const childEnv: Record<string, string> = {
    SUBETHA_OUTBOUND_X402_KEY: routerKey,
    SUBETHA_X402_OUTBOUND_NETWORK: shape.network,
    ...shared,
    [MAINNET_WITNESS_ENV]: JSON.stringify(MAINNET_PUBLIC.witness),
    ...(diagnostics === undefined ? {} : { [DIAGNOSTICS_PATH_ENV]: diagnostics }),
  };
  const journalInitEnv: Record<string, string> = { ...shared };
  const F = MAINNET_FACILITATOR_ENV;
  const facilitatorEnv: Record<string, string> | undefined =
    facilitatorUnavailable !== undefined || gasKey === undefined || sendRpc === undefined || gasSigner === undefined || readinessToken === undefined || testnetAddresses === undefined
      ? undefined
      : {
          [F.networks]: shape.network,
          [F.bind]: "127.0.0.1",
          [F.rpcUrl]: sendRpc.href,
          [F.token]: facilitatorToken,
          [F.readinessToken]: readinessToken,
          [F.key]: gasKey,
          [F.expectedSigner]: gasSigner,
          [F.payTo]: recipient,
          [F.routerAddresses]: [routerAddress, recipient].join(","),
          [F.testnetAddresses]: testnetAddresses.join(","),
          [F.journal]: facilitatorJournal,
          [F.checkpoint]: facilitatorCheckpoint,
          [F.deploymentId]: deploymentId,
          ...(initialFunded === undefined ? {} : { [F.initialFundedWei]: initialFunded }),
        };
  // 組み立てた env の分離（両向き。設計 §6「gas の鍵は Router の子の env に入れない。Router の送信用の鍵は facilitator の子の env に入れない」）。
  const contains = (values: Record<string, string> | undefined, secret: string | undefined): boolean =>
    values !== undefined && secret !== undefined && Object.values(values).some((entry) => entry.toLowerCase().includes(secret.slice(2).toLowerCase()));
  if (contains(childEnv, gasKey) || contains(journalInitEnv, gasKey) || contains(facilitatorEnv, routerKey) || contains(journalInitEnv, routerKey)) throw refuse("keys_not_separate");
  // 準備の口の token は Router の側（子・初期化の道具・proxy）に渡さない。
  if (readinessToken !== undefined && [...Object.values(childEnv), ...Object.values(journalInitEnv)].some((entry) => entry.includes(readinessToken))) throw refuse("tokens_not_distinct");
  return {
    config,
    childEnv,
    journalPath,
    childScript: PUBLIC_ROUTER_PROCESS,
    mainnet: {
      entries,
      proxyPrincipal: { id: MAINNET_PROXY_PRINCIPAL_ID, token: proxyToken },
      operatorPort,
      ...(facilitatorEnv === undefined ? {} : { facilitator: { script: MAINNET_FACILITATOR_PROCESS, env: facilitatorEnv, port: facilitatorPort } }),
      ...(facilitatorUnavailable === undefined ? {} : { facilitatorUnavailable }),
      journalInit: { script: JOURNAL_INIT_PROCESS, args: ["init"], env: journalInitEnv },
    },
  };
}

/**
 * 公開の入口（HTTP）を組み立てる（listen は呼び出し側）。mainnet の計画: MCP の handler を渡さない（`/mcp` は 404）、proxy は route が 0 本でも作り、
 * 設定のプロファイルの入口（`usdc`）の署名を返す形の入口だけを、手前の proxy の principal で子へ渡す（運用者の口・見積もり・購入・秘匿・標準の入口・
 * `usdc-mpp` は 404 で、子へ渡らない）。testnet の計画は今までどおり（標準の入口があるときだけ proxy、MCP の handler あり）。
 */
export function entryIngressOf(
  plan: HostPlan,
  childBaseUrl: string,
  deps: { readonly note: (message: string) => void; readonly drain: ReturnType<typeof createIngressDrain>; readonly mcpHandle?: (request: IncomingMessage, response: ServerResponse, body: unknown) => Promise<void> },
): Server {
  const sourceOf = (req: IncomingMessage): string => sourceOfRequest(req.headers, req.socket.remoteAddress);
  if (plan.mainnet !== undefined) {
    if (plan.mainnet.entries.includes(MAINNET_PUBLIC_REFUSED_ENTRY)) throw new HostPlanError("mainnet", "config");
    const proxy = createX402Proxy({ routeIds: [], handover: { pays: plan.mainnet.entries }, childBaseUrl, principalId: plan.mainnet.proxyPrincipal.id, token: plan.mainnet.proxyPrincipal.token, sourceOf, note: deps.note });
    return createMcpIngress({ note: deps.note, drain: deps.drain, x402Proxy: proxy });
  }
  // 標準の x402 入口（`docs/hosted-exact-enable-design.md` §5）: 計画が持つときだけ。子の address と固定の principal で、対象の routeId のパスだけを渡す。
  const x402Proxy =
    plan.x402EntryRouteIds === undefined
      ? undefined
      : createX402Proxy({ routeIds: plan.x402EntryRouteIds, ...(plan.x402HandoverEntry === true ? { handover: { pays: ["zusdc"] } } : {}), childBaseUrl, principalId: "judge", token: "public", sourceOf, note: deps.note });
  return createMcpIngress({ note: deps.note, drain: deps.drain, ...(x402Proxy === undefined ? {} : { x402Proxy }), ...(deps.mcpHandle === undefined ? {} : { handle: deps.mcpHandle }) });
}

/**
 * 公開の入口を listen する（本番の入口の唯一の道）。mainnet の計画では、先に返金の運用者の口（loopback）が接続を受けることを `probe` で確かめ、
 * 受けなければ listen せずに `undefined` を返す（設計 §6: 運用者の口が買い手の口より先）。testnet の計画は確かめない。bind の失敗は例外のまま。
 */
export async function listenEntry(
  plan: HostPlan,
  ingress: Server,
  bind: string,
  port: number,
  probe: (port: number) => Promise<boolean> = loopbackPortListening,
): Promise<{ address: string; port: number } | undefined> {
  if (plan.mainnet !== undefined && !(await probe(plan.mainnet.operatorPort))) return undefined;
  return listenMcp(ingress, bind, port);
}

/** loopback の port が接続を受けるか（運用者の口が listen したことの確かめ。送るものは無い）。期限・拒否・失敗は false。 */
export function loopbackPortListening(port: number, timeoutMs = 2_000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host: "127.0.0.1", port });
    let settled = false;
    const done = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/**
 * EVM testnet の計画（設計 §3.5）。mainnet の 1 経路と同じ形: loopback の bind だけ、専用の設定生成、子の env は allowlist（x402 の送信の鍵・
 * Base Sepolia の受信の facilitator（x402.org）・real mode が要る SubEtha の facilitator の URL・EVM の facilitator と Provider の URL・Provider の受取先・chain）。
 * MPP の鍵・秘密・多レールの鍵は渡さない（有効化は空）。
 */
function evmTestnetsPlanOf(options: HostOptions, env: Readonly<Record<string, string | undefined>>, outboundKey: string, receiver: string, chains: readonly EvmTestnetChain[]): HostPlan {
  if (options.bind !== "127.0.0.1" || options.mainnetFirstRoute !== undefined) throw new HostPlanError("config");
  if (chains.length === 0 || chains.some((chain) => !EVM_TESTNET_CHAINS.includes(chain))) throw new HostPlanError("config");
  let config: Record<string, unknown>;
  try {
    config = evmTestnetsConfigOf(env, receiver, chains);
  } catch {
    throw new HostPlanError("config");
  }
  // 上の生成が値の存在を確かめている（空なら例外）。
  const evmEnv: Record<string, string> = {
    [EVM_FACILITATOR_URL_ENV]: env[EVM_FACILITATOR_URL_ENV] as string,
    [EVM_PROVIDER_PAYTO_ENV]: env[EVM_PROVIDER_PAYTO_ENV] as string,
    [EVM_CHAINS_ENV]: chains.join(","),
    ...Object.fromEntries(chains.map((chain) => [evmProviderUrlEnvOf(chain), env[evmProviderUrlEnvOf(chain)] as string])),
  };
  const childEnv: Record<string, string> = {
    // x402 の送信（Base Sepolia の Provider A と C の Provider。同じ鍵。D-11）。MPP の送信は無いので `SUBETHA_OUTBOUND_MPP_KEY` は渡さない。
    SUBETHA_OUTBOUND_X402_KEY: env["SUBETHA_OUTBOUND_X402_KEY"] ?? outboundKey,
    ROUTER_JOURNAL_PATH: options.journalPath,
    ROUTER_HTTP_PORT: "0",
    ROUTER_CANONICAL_BASE_URL: "http://127.0.0.1:8500",
    ROUTER_PRINCIPAL_TOKENS: "judge:public",
    ROUTER_ADAPTER_MODE: "real",
    // real mode は SubEtha の facilitator の URL を要求する（SubEtha の route は無い）。Base Sepolia の受信は x402.org（既存）。
    ROUTER_SUBETHA_FACILITATOR_URL: INBOUND.facilitator,
    ROUTER_X402_INBOUND_FACILITATOR_URL: INBOUND.facilitator,
    ROUTER_X402_INBOUND_OFFER_SECONDS: env["SUBETHA_OFFER_SECONDS"] ?? "600",
    ...evmEnv,
    ...railsChildEnvOf(RAILS_NONE, env),
  };
  return { config, childEnv, journalPath: options.journalPath, childScript: EVM_TESTNETS_ROUTER_PROCESS };
}

/**
 * 掛け合わせの検証の計画（設計 §8.3-2・§8.5 #6）。`evmTestnetsPlanOf` の子の env に、行列の既存レールが要るものだけを足す:
 * - 有効化 `EVM_MATRIX_ACTIVATION`（Arc・Solana x402・Solana MPP の受信と送信）を `railsChildEnvOf` で: 内部の `SUBETHA_RAILS_ACTIVATION`、Arc の受取鍵（Circle の売り手証明。
 *   address は設定の `source.payTo` と同じ鍵から導くので、配線の照合と一致する）、Solana の RPC、Solana の送信鍵
 * - MPP 受信（Tempo・Solana）の秘密と offer の有効期間、Tempo の RPC（あれば）
 * - Tempo MPP の送信（Provider B）の鍵 `SUBETHA_OUTBOUND_MPP_KEY`（既定は送信レグの鍵 = T8。公開の分岐と同じ規則）
 * hosted の Provider の受取先（`SUBETHA_ARC_PROVIDER_PAYTO`・`SUBETHA_SOLANA_PROVIDER_PAYTO`・`SUBETHA_SOLANA_MPP_PROVIDER_PAYTO`）は設定の生成だけが読む（子には渡さない）。
 * `localCounterparties` は今のまま（子が facilitator と新 3 の Provider の URL から作る）。
 */
function evmMatrixPlanOf(options: HostOptions, env: Readonly<Record<string, string | undefined>>, outboundKey: string, receiver: string, chains: readonly EvmTestnetChain[]): HostPlan {
  const activation = EVM_MATRIX_ACTIVATION;
  const secret = env["SUBETHA_MPP_INBOUND_SECRET"] ?? "";
  if (secret === "") throw new HostPlanError("env");
  let receivers;
  let providers;
  try {
    receivers = railsReceiversOf(activation, env);
    providers = railsProvidersOf(activation, env);
  } catch {
    throw new HostPlanError("rails");
  }
  let config: Record<string, unknown>;
  try {
    config = evmTestnetsConfigOf(env, receiver, chains, { matrix: true, receivers, providers });
  } catch {
    throw new HostPlanError("config");
  }
  // 非行列の計画（同じ検査・同じ env）の上に足す。設定は行列のものに置き換える。
  const basePlan = evmTestnetsPlanOf(options, env, outboundKey, receiver, chains);
  const tempoRpc = env["SUBETHA_TEMPO_RPC_URL"];
  const childEnv: Record<string, string> = {
    ...basePlan.childEnv,
    SUBETHA_OUTBOUND_MPP_KEY: env["SUBETHA_OUTBOUND_MPP_KEY"] ?? outboundKey,
    ROUTER_MPP_INBOUND_SECRET: secret,
    ROUTER_MPP_INBOUND_OFFER_SECONDS: env["SUBETHA_OFFER_SECONDS"] ?? "600",
    ...(tempoRpc === undefined || tempoRpc === "" ? {} : { SUBETHA_TEMPO_RPC_URL: tempoRpc, ROUTER_MPP_INBOUND_RPC_URL: tempoRpc }),
    ...railsChildEnvOf(activation, env),
  };
  return { config, childEnv, journalPath: options.journalPath, childScript: EVM_TESTNETS_ROUTER_PROCESS };
}

/** 生成した設定に x402 の送信（静的 route の `rail`、動的プロファイルの `rail`）があるか。純粋関数（試験で確かめる）。 */
export function hasX402Outbound(config: Record<string, unknown>): boolean {
  const router = (config["router"] ?? {}) as { routes?: Record<string, { rail?: string }>; dynamic?: { profiles?: Record<string, { rail?: string }> } };
  const routes = Object.values(router.routes ?? {});
  const profiles = Object.values(router.dynamic?.profiles ?? {});
  return [...routes, ...profiles].some((entry) => (entry.rail ?? "x402") === "x402");
}

/** `/supported` の応答の上限（バイト）と期限。 */
const SUPPORTED_MAX_BYTES = 64 * 1024;
const SUPPORTED_TIMEOUT_MS = 10_000;
/** facilitator の listening の行を待つ上限（起動時に chain ごとの RPC で chain id を確かめ、journal を照合する）。 */
const FACILITATOR_LISTEN_TIMEOUT_MS = 60_000;

/** drain の上限（`src/shared/drain.ts`。入口と Router の子で同じ値）。 */
export { DRAIN_TIMEOUT_MS } from "../src/shared/drain.js";

/**
 * facilitator の `/<token>/supported` を loopback で 1 回読み、`networks` が全部（x402 v2・`exact`）載っているか（hosted 設計 §4）。
 * 失敗（接続・期限・redirect・200 以外・大きすぎる・JSON でない・欠け）はすべて `false`（理由・値は返さない）。
 */
export async function facilitatorSupportsAll(url: string, networks: readonly string[], fetchImpl: typeof fetch = fetch, cancel?: AbortSignal): Promise<boolean> {
  try {
    // 期限と、入口の取り消し（signal・子の終了）のどちらでも止まる。
    const timeout = AbortSignal.timeout(SUPPORTED_TIMEOUT_MS);
    const response = await fetchImpl(`${url}/supported`, { method: "GET", redirect: "error", signal: cancel === undefined ? timeout : AbortSignal.any([timeout, cancel]) });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return false;
    }
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > SUPPORTED_MAX_BYTES) return false;
    const body = JSON.parse(text) as { kinds?: unknown };
    if (!Array.isArray(body.kinds)) return false;
    const listed = new Set(
      body.kinds
        .filter((kind): kind is { x402Version: unknown; scheme: unknown; network: unknown } => typeof kind === "object" && kind !== null)
        .filter((kind) => kind.x402Version === 2 && kind.scheme === "exact" && typeof kind.network === "string")
        .map((kind) => kind.network as string),
    );
    return networks.length > 0 && networks.every((network) => listed.has(network));
  } catch {
    return false;
  }
}

/** MCP の入口を bind する。実際のアドレスと port を返す（試験で bind を確かめる）。 */
export function listenMcp(http: Server, bind: string, port: number): Promise<{ address: string; port: number }> {
  return new Promise((resolve, reject) => {
    // bind の失敗（port の使用中など）は reject（未処理の 'error' で process を落とさない。入口は片付けてから終わる）。
    const onError = (error: Error): void => reject(error);
    http.once("error", onError);
    http.listen(port, bind, () => {
      http.off("error", onError);
      const address = http.address();
      resolve(typeof address === "object" && address !== null ? { address: address.address, port: address.port } : { address: bind, port });
    });
  });
}

/** 入口の本番の拒否の固定文（値・env の値は入れない）。 */
export const LAUNCHER_MAINNET_REFUSAL = "mainnet is refused at this entry (SUBETHA_MAINNET_PUBLIC, SUBETHA_MAINNET_FIRST_ROUTE, a mainnet facilitator env or a mainnet network selector is present)";

/** 値で network を選ぶ env の名前（秘密ではない）。入口が値を読むのはこの名前だけ。 */
const NETWORK_SELECTOR_NAME = /^(?:SUBETHA_|EVM_FACILITATOR_)(?:.*_)?NETWORKS?$/i;

/**
 * 入口が mainnet を選んでいるか（タスク P-T9a。設計 §6「組み上がるまで起動しない」。外すのは P-T10・P-T13）。
 * **値を読む env は、network を選ぶ名前（`SUBETHA_…`・`EVM_FACILITATOR_…` で `_NETWORK`・`_NETWORKS` で終わる。秘密ではない）だけ**。鍵・token・RPC の値は読まない。
 * 厳しい側で読む: 次のどれか 1 つでも true。
 * - 10 月の mainnet の branch（選択肢 `mainnetFirstRoute`、env `SUBETHA_MAINNET_FIRST_ROUTE` の名前がある）。Router の側でも testnet の設定との混在で止まる道。
 * - 次の版の mainnet の branch の env `SUBETHA_MAINNET_PUBLIC` の名前がある（P-T10 が作る。今は無条件に拒む）。
 * - facilitator の env（`EVM_FACILITATOR_…`・ホストが渡す `SUBETHA_EVM_FACILITATOR_…`）の名前が mainnet を名指す（`facilitatorEnvSelectsMainnet` と同じ名前の規則）。
 * - network を選ぶ値（`SUBETHA_X402_OUTBOUND_NETWORK`・`EVM_FACILITATOR_NETWORKS`・`SUBETHA_EVM_FACILITATOR_NETWORKS` と、同じ形の名前の全部）の要素の
 *   どれかが、表で mainnet（大文字小文字・前後の空白・先頭の 0・`eip155:` の無い数字を問わない。`networkListSelectsMainnet`）。
 * 値で network を選ばない env（`SUBETHA_EVM_CHAINS` は testnet の chain の名前だけ、`SUBETHA_RAILS_ACTIVATION` は rail の札だけ）は、
 * Router と子の側で表の testnet に限られる（mainnet の値は起動の検査で止まる）。
 */
export function launcherSelectsMainnet(options: Pick<HostOptions, "mainnetFirstRoute" | "mainnetPublic">, env: Readonly<Record<string, string | undefined>>): boolean {
  // 退役した 10 月の branch の選択肢と、mainnet の branch の選択肢（P-T10。外すのは P-T13）。
  if (options.mainnetFirstRoute !== undefined || options.mainnetPublic !== undefined) return true;
  const names = Object.keys(env);
  if (names.includes("SUBETHA_MAINNET_PUBLIC") || names.includes("SUBETHA_MAINNET_FIRST_ROUTE")) return true;
  // 名前だけの写し（値は空）。
  const facilitatorNames: Record<string, string> = {};
  for (const name of names) {
    if (name.startsWith("SUBETHA_EVM_FACILITATOR_")) facilitatorNames[name.slice("SUBETHA_".length)] = "";
    else if (name.startsWith("EVM_FACILITATOR_")) facilitatorNames[name] = "";
  }
  if (facilitatorEnvSelectsMainnet(facilitatorNames)) return true;
  // network を選ぶ値だけを読む。
  return names.some((name) => NETWORK_SELECTOR_NAME.test(name) && networkListSelectsMainnet(env[name]));
}

/**
 * `overrides`（`childScriptForTest`・`childEnvExtraForTest`）は**試験専用**（wire 試験が、同じ能力の組み立てに fixture への transport の差し替えだけを足した子を起動する。
 * 足す env は計画の env を上書きしない）。
 * 本番の入口（`start`・`tools/rails-acceptance-run.ts`・`tools/evm-testnets-run.ts`）は渡さない（静的検査で固定する）。
 */
/** 起動の試験専用の差し替え（`startHost`・`startMainnetShapeHostForTest`）。本番の入口は渡さない。 */
export interface HostOverridesForTest {
  readonly childScriptForTest?: string;
  readonly childEnvExtraForTest?: Readonly<Record<string, string>>;
  /** facilitator の子の script と、足す env（計画の env を上書きしない）。試験専用（上と同じ規則）。 */
  readonly facilitatorScriptForTest?: string;
  readonly facilitatorEnvExtraForTest?: Readonly<Record<string, string>>;
  /** drain の上限（ms）。試験専用（上と同じ規則。本番は `DRAIN_TIMEOUT_MS`）。 */
  readonly drainTimeoutMsForTest?: number;
  /** mainnet の形の facilitator の子を立て直す間隔（ms）。試験専用（本番は `MAINNET_FACILITATOR_RESTART_MS`）。 */
  readonly facilitatorRestartMsForTest?: number;
}

/** 計画を作れなかった時の固定文（理由の code で選ぶ。値は出さない）。 */
function planRefusalNoteOf(options: HostOptions, error: unknown): string {
  const code = error instanceof HostPlanError ? error.code : undefined;
  const refusal = error instanceof HostPlanError && error.reason !== undefined ? error.reason : "refused";
  return code === "mainnet" ? `the mainnet public plan was refused (${refusal})` : code === "env" ? "SUBETHA_OUTBOUND_PRIVATE_KEY and SUBETHA_ROUTER_RECEIVER are required." : code === "evm_facilitator" ? "an EVM testnet rail is activated: SUBETHA_EVM_FACILITATOR_KEY, SUBETHA_EVM_FACILITATOR_TOKEN (32+ characters of [A-Za-z0-9_-]), SUBETHA_EVM_FACILITATOR_GAS_CAP_<chainId> for each active chain and SUBETHA_EVM_PROVIDER_PAYTO are required" : options.evmTestnets !== undefined ? "evm testnets config could not be generated (check SUBETHA_EVM_FACILITATOR_URL / SUBETHA_EVM_PROVIDER_URL_<CHAIN> / SUBETHA_EVM_PROVIDER_PAYTO and the loopback bind)" : code === "rails" ? "rails receivers could not be derived (check SUBETHA_ARC_RECEIVER_KEY / SUBETHA_SOLANA_RECEIVER)" : "router config could not be generated (check the rails receivers)";
}

/** 本番の入口（`startHost`）が、mainnet を選ぶ起動で試験のための差し替えを受けた時の拒否の文（P-T13b の 7。値は出さない）。 */
export const LAUNCHER_TEST_OVERRIDE_REFUSAL = "mainnet is refused at this entry: test-only overrides are present (the production entry uses the production bundle only)";

/**
 * 起動の選択肢と差し替えの中の、試験のための差し替えの欄の名前（名前が `ForTest` で終わるもの: 束・子の script・足す env・port・origin・間隔）。
 * **欄があるかだけ**を見る（値は読まない = getter を呼ばない。値が `undefined` でも、継いだ欄でも、数えられない欄でも数える）。返すのは名前だけ。
 *
 * 前提（守りの及ぶ範囲）: 渡される object は、起動側のコードが作った普通の object。`Proxy`（欄の一覧を偽れる）と、`Object.prototype` そのものに
 * 足された欄は、この確かめでは見つからない（同じプロセスの中のコードを信じる境。`src/main.ts` の `testOverrideNamesPresentIn` も同じ）。
 */
export function hostTestOverrideKeysOf(options: object, overrides: object): readonly string[] {
  const names = new Set<string>();
  for (const given of [options, overrides]) {
    for (let o: object | null = given; o !== null && o !== Object.prototype; o = Object.getPrototypeOf(o) as object | null) {
      for (const name of Object.getOwnPropertyNames(o)) if (name.endsWith("ForTest")) names.add(name);
    }
  }
  return [...names].sort();
}

/**
 * mainnet を選ぶ起動が使う選択肢の写し（P-T13b の 7）: 自分の数えられる欄のうち、名前が `ForTest` で終わらないものだけを写した、新しい object。
 * 継いだ欄・数えられない欄は写らない。束を選ぶ欄（`deploymentConstantsForTest`）が無いので、計画（`mainnetPublicPlanOf`）と子の env の組み立ては、
 * 本番の束そのものを使う。`hostTestOverrideKeysOf` の拒否の後に呼ぶ（拒否とは独立の 2 つ目の層）。
 */
export function productionHostOptionsOf(options: HostOptions): HostOptions {
  return Object.freeze(Object.fromEntries(Object.entries(Object.getOwnPropertyDescriptors(options)).flatMap(([name, descriptor]) => (descriptor.enumerable === true && !name.endsWith("ForTest") && "value" in descriptor ? [[name, descriptor.value as unknown]] : [])))) as unknown as HostOptions;
}

export async function startHost(givenOptions: HostOptions, givenOverrides: HostOverridesForTest = {}): Promise<RunningHost> {
  const selectsMainnet = launcherSelectsMainnet(givenOptions, process.env);
  // 実行時の守り（P-T13b の 7）: mainnet を選ぶ起動は、試験のための差し替え（束・子の script・env・port）を受けない。本番の束そのものだけを使う。
  // 下の本番の拒否とは独立（下の拒否を外した後も残る）。鍵・ほかの env の値を読む前。欄の値も読まない。
  if (selectsMainnet && hostTestOverrideKeysOf(givenOptions, givenOverrides).length > 0) {
    note(LAUNCHER_TEST_OVERRIDE_REFUSAL);
    process.exit(2);
  }
  // 本番の拒否（タスク P-T9a）: mainnet を選ぶ起動は、鍵・ほかの env の値を読む前、子・一時ディレクトリ・listen・送信の前に止める。
  if (selectsMainnet) {
    note(LAUNCHER_MAINNET_REFUSAL);
    process.exit(2);
  }
  // mainnet を選ぶ起動（上の拒否を外した後）は、試験の欄を持たない写しだけで続ける（束は本番の束そのもの）。testnet の起動は今までどおり。
  const options = selectsMainnet ? productionHostOptionsOf(givenOptions) : givenOptions;
  const overrides: HostOverridesForTest = selectsMainnet ? {} : givenOverrides;
  let plan: HostPlan;
  try {
    plan = hostPlanOf(options, process.env);
  } catch (error) {
    note(planRefusalNoteOf(options, error));
    process.exit(2);
  }
  return runHost(plan, options, overrides);
}

/** 試験の入口の拒否の固定文（試験の束が無い・本番の束・mainnet の branch でない）。 */
export const MAINNET_SHAPE_HOST_TEST_REFUSAL = "the mainnet shape host test entry needs a test-only deployment bundle with a mainnet shape (the production bundle is refused)";

/**
 * **試験の入口だけ**（タスク P-T11。設計 §6）: 試験用の束（mainnet の形を持つ。`tests/fixtures/` だけが作る）で、mainnet の branch の計画を作り、
 * 本番と同じ組み立て（`runHost`: facilitator の子の見守りと立て直し・回復だけの状態・運用者の口を先に・drain）で起動する。
 * 入口の本番の拒否（`launcherSelectsMainnet`）は通らない代わりに、束が無い・本番の束・mainnet の形の無い束・mainnet の branch でない呼び出しを、
 * env を読む前・子を作る前に拒む（計画も本番の束を `production_bundle` で拒む）。本番の入口（`start`）はこの関数を呼ばない（静的検査で固定する）。
 * 本物の RPC への transport はどこにも無い（子は試験の fixture が渡す）。
 */
export async function startMainnetShapeHostForTest(options: HostOptions, overrides: HostOverridesForTest = {}): Promise<RunningHost> {
  const bundle = options.deploymentConstantsForTest;
  if (bundle === undefined || bundle === PRODUCTION_DEPLOYMENT_CONSTANTS || bundle.mainnetShape === undefined || options.mainnetPublic !== true) {
    note(MAINNET_SHAPE_HOST_TEST_REFUSAL);
    process.exit(2);
  }
  let plan: HostPlan;
  try {
    plan = hostPlanOf(options, process.env);
  } catch (error) {
    note(planRefusalNoteOf(options, error));
    process.exit(2);
  }
  if (plan.mainnet === undefined) {
    note(MAINNET_SHAPE_HOST_TEST_REFUSAL);
    process.exit(2);
  }
  return runHost(plan, options, overrides);
}

/** mainnet の形の facilitator の子を立て直す間隔（ms。設計 §6「facilitator だけを決めた間隔で立て直す」）。 */
export const MAINNET_FACILITATOR_RESTART_MS = 5_000;

/** mainnet の形の facilitator の子の見守り（`superviseMainnetFacilitator`）。 */
export interface MainnetFacilitatorSupervisor {
  /** 最初の起動の試み（成功でも失敗でも解ける。Router の起動はこれを待たない）。 */
  readonly firstAttempt: Promise<void>;
  /** 今動いている子（無ければ `undefined`）。 */
  current(): Listening | undefined;
  /** 起動を試みた回数。 */
  attempts(): number;
  /**
   * 恒久の拒否（P-T13b の 8。読める欄）: 立て直しをやめた理由（facilitator の側の分類の、閉じた一覧の語）。恒久の理由で止まっていなければ `undefined`
   * （「まだ準備中」「一時の理由で立て直し中」と区別できる）。1 度決まれば、この見守りの間は変わらない。子の出力・token・URL は含まない。
   */
  permanentRefusal(): FacilitatorPermanentReason | undefined;
  /** 立て直しをやめる（動いている子・起動中の試みはそのまま。片付けは呼ぶ側）。 */
  halt(): void;
  /**
   * 立て直しをやめ、起動中の試みがあればその結果を `deadlineAt` まで待ち、動いている子（その試みで立った子を含む）を `drain` で止めて結果を返す。
   * 子が無ければ true。起動中の試みが期限までに終わらなければ false（呼ぶ側の片付けが取り消す）。止め始めた後に drain で止めていない子が自分で
   * 落ちたら false（静止を確かめられない）。
   */
  stop(drain: (child: Listening) => Promise<boolean>, deadlineAt: number): Promise<boolean>;
}

/** 一時の理由で立て直す間隔の上限（ms。`MAINNET_FACILITATOR_RESTART_MS` から倍にしてここで止める。約 5 分）。 */
export const MAINNET_FACILITATOR_RESTART_MAX_MS = 300_000;

/**
 * 子の出力の行（`evm-facilitator: <文>` か `evm-facilitator-mainnet: <文>`）から、facilitator の側の分類（`FACILITATOR_STARTUP_REASONS`）にある理由を探す。
 * 見つからなければ `unrecognized`（一時として扱う）。返すのは閉じた一覧の語だけ（子の文は返さない）。
 */
export function mainnetFacilitatorReasonOf(output: string): FacilitatorStartupReason | "unrecognized" {
  for (const line of output.split("\n")) {
    const match = /^evm-facilitator(?:-mainnet)?: (.*)$/.exec(line);
    if (match === null) continue;
    const reason = facilitatorStartupReasonOf(match[1]!);
    if (reason !== undefined) return reason;
  }
  return "unrecognized";
}

/**
 * mainnet の形の facilitator の子の見守り（設計 §6、タスク P-T11）。facilitator が立たない（listen の前に落ちる）・途中で落ちる時は、入口も Router の子も
 * 止めず、**新しいプロセス**で立て直す（送り直しはしない: 新しいプロセスは journal から復旧するだけで、送る口は facilitator が決める）。
 * 準備ができていない・上限を使い切った facilitator は、動いたまま verify を 503 で断る（Router は購入ごとにその応答で決済の前に断る）。
 * 立て直すかは facilitator の側の分類（`FACILITATOR_STARTUP_REASONS`）だけで決める:
 * - 恒久の理由: 立て直しをやめ、その理由の運用者の作業（`FACILITATOR_PERMANENT_ADVICE`）を示す固定の 1 行
 * - 一時の理由と知らない出力: `restartMs` から倍にして `maxRestartMs` まで待って立て直す（listen できたら最初の間隔に戻る）。試みごとに理由の語を載せた固定の 1 行
 * 落ちた子は `release` で参照を放す。出力は固定の文と閉じた一覧の語だけ（子の出力は出さない）。
 * 止め始めた後（`halt` の後）に、drain で止めていない子が自分で落ちたら、その停止は失敗として `stop` が false を返す（静止を確かめられない）。
 */
export function superviseMainnetFacilitator(deps: {
  readonly spawn: () => Promise<Listening>;
  readonly restartMs: number;
  readonly maxRestartMs?: number;
  readonly note: (message: string) => void;
  readonly release?: (child: Listening) => void;
}): MainnetFacilitatorSupervisor {
  let stopped = false;
  let child: Listening | undefined;
  let draining: Listening | undefined;
  let lostWhileStopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let count = 0;
  let refusedFor: FacilitatorPermanentReason | undefined;
  const maxRestartMs = deps.maxRestartMs ?? MAINNET_FACILITATOR_RESTART_MAX_MS;
  let nextDelayMs = deps.restartMs;
  const recoveryOnly = "the Router keeps running in recovery-only mode (new purchases are refused before settle)";
  const retry = (what: string, output: string): void => {
    if (stopped) return;
    const reason = mainnetFacilitatorReasonOf(output);
    if (reason !== "unrecognized" && FACILITATOR_STARTUP_REASONS[reason] === "permanent") {
      stopped = true;
      refusedFor = reason as FacilitatorPermanentReason;
      deps.note(`mainnet facilitator: not restarting (${reason}); operator action required: ${FACILITATOR_PERMANENT_ADVICE[reason as FacilitatorPermanentReason]}; ${recoveryOnly}`);
      return;
    }
    const delayMs = nextDelayMs;
    nextDelayMs = Math.min(delayMs * 2, maxRestartMs);
    deps.note(`mainnet facilitator: ${what} (${reason}); ${recoveryOnly}; restarting in ${String(delayMs)} ms`);
    timer = setTimeout(() => {
      timer = undefined;
      inFlight = attempt();
    }, delayMs);
  };
  const attempt = async (): Promise<void> => {
    if (stopped) return;
    count += 1;
    let started: Listening;
    try {
      started = await deps.spawn();
    } catch (failure) {
      // 止め始めた後に、起動中の立て直しが listen の前に落ちた: その停止も失敗（drain の complete にしない）。
      if (stopped) lostWhileStopping = true;
      // 起動の失敗の文（子の出力を含む）は、閉じた一覧との照合にだけ使う。出さない（出すのは一覧の語と固定の文だけ）。
      retry("could not start", failure instanceof Error ? failure.message : "");
      return;
    }
    // 止めている途中に立った子も今の子にする（`stop` が drain する。ここでは止めない）。
    child = started;
    if (!stopped) {
      nextDelayMs = deps.restartMs;
      deps.note(`mainnet facilitator: listening on port ${String(started.port)}`);
    }
    void started.exited.then(() => {
      if (child === started) child = undefined;
      // 止め始めた後に、drain で止めていない子が落ちた: その停止は失敗（drain の complete にしない）。
      if (stopped && draining !== started) lostWhileStopping = true;
      deps.release?.(started);
      retry("exited", started.stderr());
    });
  };
  const halt = (): void => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
  inFlight = attempt();
  return {
    firstAttempt: inFlight,
    current: () => child,
    attempts: () => count,
    permanentRefusal: () => refusedFor,
    halt,
    stop: async (drain, deadlineAt) => {
      halt();
      const pendingAttempt = inFlight;
      if (pendingAttempt !== undefined) {
        let expire: ReturnType<typeof setTimeout> | undefined;
        const timedOut = await Promise.race([
          pendingAttempt.then(() => false),
          new Promise<boolean>((resolve) => (expire = setTimeout(() => resolve(true), Math.max(0, deadlineAt - Date.now())))),
        ]);
        if (expire !== undefined) clearTimeout(expire);
        if (timedOut) return false;
      }
      if (lostWhileStopping) return false;
      const running = child;
      if (running === undefined) return true;
      draining = running;
      const drained = await drain(running);
      return drained && !lostWhileStopping;
    },
  };
}

/** 計画から子を起動して入口を開く（`startHost` と試験の入口 `startMainnetShapeHostForTest` の共通の続き）。 */
async function runHost(plan: HostPlan, options: HostOptions, overrides: HostOverridesForTest): Promise<RunningHost> {

  /**
   * 子の所有と片付け（H-4 のレビュー）: signal の handler と取り消し（`lifecycle`）は **子を起動する前に** 入れる。
   * - 起動待ちの子（listening の前）は `lifecycle` の abort で止まる（`startListening` が SIGTERM → 5 秒で SIGKILL、終了を待つ）
   * - 起動した子は `owned` に入れ、そのときから終了を見る（facilitator が Router の起動待ちの間に落ちても、その時点で全体を止める）
   * - 起動の後の失敗（`/supported`・Router の起動・証拠の書き込み・MCP の bind）と signal と子の終了は、すべて `shutdown` を通る:
   *   取り消し → 入口を閉じる → 起動待ちと起動済みの子の **終了を待ってから** `process.exit`。facilitator が入口より長く lock を持つことはない
   * - 子を止める順は Router の子 → facilitator（Router の子の進行中の settle が facilitator を使い得る）。facilitator は Router の子の終了の後に止める
   * - 起動の後（`ready`）の signal は先に drain（§13.3・§15.2、タスク R-0）。上限は signal から `DRAIN_TIMEOUT_MS` の 1 つの期限:
   *   (1) 入口の listener を閉じ（新しい接続を受けない。既存の接続の上の新しい要求は 503）、進行中の MCP の要求が 0 になるのを待つ
   *   (2) Router の子に SIGTERM を送り、子の drain（新しい要求を断り、相手が切った購入も含めて進行中の処理の終わりを待つ）と終了を残りの時間まで待つ
   *       （5 秒の SIGKILL ではない。残りが尽きたら SIGKILL）
   *   (3) facilitator に SIGTERM を送り、facilitator の drain（進行中の要求と、応答の後も続く遅れた送出・journal の続き）と終了を残りの時間まで待つ
   *   (4) 最後に固定の 1 行 `drain: complete <id>` か `drain: timeout <id>`（id は起動の最初の `entry run: <id>` と同じ）。complete は (1) が 0 になり、
   *       Router の子が `router drain: complete`、facilitator が `facilitator drain: complete` を出して、どちらも exit 0 で終わったときだけ。それ以外は timeout（exit 1）
   *   待っている間に facilitator が落ちたら今までどおり `shutdown`（両方を止めて exit 1。drain の行は出さない = 静止の証拠にならない）。
   *   (1) の間に Router の子が落ちたときも同じ（facilitator があるとき。無いときは (2) で `drain: timeout`）
   */
  const lifecycle = new AbortController();
  const owned: Listening[] = [];
  const pending = new Set<Promise<unknown>>();
  let http: Server | undefined;
  let shuttingDown = false;
  let ready = false;
  const drain = createIngressDrain();
  const drainTimeoutMs = overrides.drainTimeoutMsForTest ?? DRAIN_TIMEOUT_MS;
  /**
   * この起動の id（タスク R-0。16 hex の乱数）。起動の最初に `entry run: <id>` を出し、drain の最後の行にも同じ id を付ける
   * （`drain: complete <id>`）。`deploy/swap-image.sh` は停止の前に読んだ id と最後の行の id が一致するときだけ静止とみなす
   * （同じ秒の古い行・時計の巻き戻しで別の起動の行を拾わない）。
   */
  const runId = randomBytes(8).toString("hex");
  note(`entry run: ${runId}`);
  /** `finalLine`: 子を止めた後、exit の直前に出す固定の 1 行（drain の結果と起動の id だけ）。 */
  const shutdown = async (code: number, message?: string, finalLine?: "drain: complete" | "drain: timeout"): Promise<never> => {
    if (!shuttingDown) {
      shuttingDown = true;
      if (message !== undefined) note(message);
      // mainnet の形: facilitator の立て直しを先にやめる（片付けの間に新しい子を作らない）。
      mainnetSupervisor?.halt();
      drain.close();
      http?.close();
      // mainnet の形: Router の子を、起動中・動いている facilitator より先に止める（取り消しの前。起動中の facilitator はその後で取り消すか止める）。
      if (mainnetSupervisor !== undefined && routerChild !== undefined) await routerChild.stop().catch(() => {});
      lifecycle.abort();
      await Promise.allSettled([...pending]);
      // Router の子を先に、facilitator（立て直した子を含む）を後に止める（終了を待ってから次）。testnet は今までどおり（後に起動した Router の子が先）。
      const order = routerChild === undefined ? [...owned].reverse() : [routerChild, ...[...owned].reverse().filter((child) => child !== routerChild)];
      for (const child of order) await child.stop().catch(() => {});
      if (finalLine !== undefined) note(`${finalLine} ${runId}`);
      process.exit(code);
    }
    // 2 回目以降（片付けの途中の別の失敗）は、最初の片付けが終わらせるまで待つ。
    return new Promise<never>(() => {});
  };
  let draining = false;
  /** drain で止める子（その終了は「子が落ちた」として扱わない）。 */
  const expectedExits = new Set<Listening>();
  let routerChild: Listening | undefined;
  let facilitatorChild: Listening | undefined;
  /** mainnet の形の facilitator の見守り（計画が facilitator を持つ時だけ）。 */
  let mainnetSupervisor: MainnetFacilitatorSupervisor | undefined;
  /** 子を残りの時間まで drain させて止める。固定の行 `<label> drain: complete` を SIGTERM の後に出して exit 0 で終わったときだけ true。 */
  const drainChild = async (child: Listening, label: string, deadline: number): Promise<boolean> => {
    expectedExits.add(child);
    const result = await child.stopWithin(deadline - Date.now());
    return !result.killed && result.code === 0 && result.stderrAfter.split("\n").includes(`${label} drain: complete`);
  };
  /** 起動の後の signal: 上の (1)〜(3)。2 回目の signal は何もしない（drain を続ける）。 */
  const drainThenShutdown = async (): Promise<void> => {
    if (draining || shuttingDown) return;
    draining = true;
    // mainnet の形: drain の間は facilitator を立て直さない。
    mainnetSupervisor?.halt();
    const deadline = Date.now() + drainTimeoutMs;
    drain.close();
    http?.close();
    const idle = await drain.idle(drainTimeoutMs);
    // 待っている間に子が落ちて `shutdown` が始まっていれば、ここは何もしない（その片付けが exit する）。
    if (shuttingDown) return;
    if (!idle) {
      await shutdown(1, undefined, "drain: timeout");
      return;
    }
    // Router の子 → facilitator の順に、それぞれ残りの時間まで drain させる（facilitator は Router の子の終了の後: 進行中の settle が使い得る）。
    const routerDrained = routerChild === undefined ? true : await drainChild(routerChild, "router", deadline);
    if (shuttingDown) return;
    const facilitatorDrained =
      mainnetSupervisor !== undefined
        ? await mainnetSupervisor.stop((child) => drainChild(child, "facilitator", deadline), deadline)
        : facilitatorChild === undefined
          ? true
          : await drainChild(facilitatorChild, "facilitator", deadline);
    if (shuttingDown) return;
    const complete = routerDrained && facilitatorDrained;
    await shutdown(complete ? 0 : 1, undefined, complete ? "drain: complete" : "drain: timeout");
  };
  const onSignal = (): void => void (ready ? drainThenShutdown() : shutdown(0));
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  /** 子を起動する（取り消し可能）。起動したらすぐ `owned` に入れて終了を見る（`watch` が true の子）。 */
  const spawnChild = async (script: string, env: Readonly<Record<string, string>>, listenTimeoutMs: number, label: string, watch: boolean): Promise<Listening> => {
    const starting = startListening(script, [], env, { listenTimeoutMs, signal: lifecycle.signal });
    pending.add(starting);
    try {
      const child = await starting;
      owned.push(child);
      if (watch) void child.exited.then(() => (expectedExits.has(child) ? undefined : void shutdown(1, `${label} exited: stopping the entry`)));
      return child;
    } finally {
      pending.delete(starting);
    }
  };
  /** 起動の段の失敗: 取り消し中（signal・子の終了）なら片付けに任せる。そうでなければ固定文で片付けて終わる。 */
  const startupFailed = (message: string): Promise<never> => (shuttingDown ? shutdown(1) : shutdown(1, message));

  /**
   * 使い捨ての作業領域。**config と証拠ログだけ**を置く（起動ごとに新しくてよい）。
   * journal は**ここに置かない**（下記）。
   */
  const work = await mkdtemp(path.join(path.resolve("runtime"), "remote-"));
  /**
   * journal は**固定パス**。ここを `work` の下に置くと、`mkdtemp` が起動ごとに
   * 別ディレクトリを作るため**再起動のたびに全記録を見失う**（実測: 過去の paymentId が
   * 4 件とも R4 で 404 になった）。Router 自身は fsync 付き write-ahead で再起動に
   * 耐える設計なので、**壊していたのは起動側のパスの与え方だけ**だった。
   *
   * コンテナで動かす場合は、このディレクトリを**ボリュームとして外に出す**こと
   * （`docs/DEPLOY.md`）。出さないとコンテナ作り直しで消える。
   */
  const journalPath = plan.journalPath;
  await mkdir(path.dirname(journalPath), { recursive: true });
  const configPath = path.join(work, "router.config.json");
  // 0600: 設定は facilitator の URL（token を含む）を持ち得る。作業領域（`mkdtemp`）は 0700。
  await writeFile(configPath, JSON.stringify(plan.config, null, 2), { encoding: "utf8", mode: 0o600 });

  /**
   * 自前の EVM facilitator（hosted 設計 §4）: Router の子より **先に** 起動する。`startListening` は `node --import tsx <script>` で
   * script 自身を唯一の子にする（tsx の CLI は script を孫で動かし、signal が `flock` を持つ process に届かない）。
   * listening の行を待ち、`/<token>/supported` を 1 回読んで有効な network が全部あることを確かめる。だめなら片付けて終わる（固定文）。
   * 起動した時点から終了を見る（Router の起動待ちの間に落ちれば、Router の起動を取り消して終わる）。
   */
  let facilitator: Listening | undefined;
  if (plan.facilitator !== undefined) {
    try {
      // 固定文のみ（起動失敗の例外は子の出力を丸ごと含む）。原因（lock・gas の上限・RPC など）は facilitator を単体で起動して調べる（固定文の code を出す）。
      facilitator = await spawnChild(overrides.facilitatorScriptForTest ?? plan.facilitator.script, { ...(overrides.facilitatorEnvExtraForTest ?? {}), ...plan.facilitator.env }, FACILITATOR_LISTEN_TIMEOUT_MS, "the EVM facilitator", true);
      facilitatorChild = facilitator;
    } catch {
      return startupFailed("could not start the EVM facilitator");
    }
    if (facilitator.port !== plan.facilitator.port || !(await facilitatorSupportsAll(plan.facilitator.url, plan.facilitator.networks, fetch, lifecycle.signal))) {
      return startupFailed("the EVM facilitator did not list every active network at /supported");
    }
    note(`evm facilitator: listening on port ${facilitator.port} (${plan.facilitator.networks.join(",")})`);
  }

  /**
   * mainnet の形（設計 §6、タスク P-T11）: facilitator の子は Router の子より先に立てようとするが、**立つこと・準備ができていることを Router の起動の条件に
   * しない**。最初の試みの結果（listen した・listen の前に落ちた）を待ってから Router の子へ進む（成否は問わない）。落ちた・立たない facilitator は
   * 見守りが決めた間隔で新しいプロセスに立て直す（入口も Router の子も止めない）。facilitator が使えない計画（gas の鍵・送信の RPC が無い）は子を作らない。
   */
  const mainnetFacilitator = plan.mainnet?.facilitator;
  if (mainnetFacilitator !== undefined) {
    mainnetSupervisor = superviseMainnetFacilitator({
      spawn: () => spawnChild(overrides.facilitatorScriptForTest ?? mainnetFacilitator.script, { ...(overrides.facilitatorEnvExtraForTest ?? {}), ...mainnetFacilitator.env }, FACILITATOR_LISTEN_TIMEOUT_MS, "the mainnet facilitator", false),
      restartMs: overrides.facilitatorRestartMsForTest ?? MAINNET_FACILITATOR_RESTART_MS,
      note,
      // 落ちた facilitator の子の参照を放す（立て直しのたびに `owned` が増え続けない）。
      release: (child) => {
        const index = owned.indexOf(child);
        if (index !== -1) owned.splice(index, 1);
      },
    });
    await mainnetSupervisor.firstAttempt;
  } else if (plan.mainnet?.facilitatorUnavailable !== undefined) {
    note(`mainnet facilitator: not configured (${plan.mainnet.facilitatorUnavailable}); the Router runs in recovery-only mode (new purchases are refused before settle)`);
  }

  let router: Listening;
  try {
    // 起動待ちは 120 秒: 子の Router は listen の前に Solana の起動時の検査（`/supported`・ATA、各 10 秒まで）、MPP 送信のプロファイルごとの Tempo の probe（各 6 秒まで、最大 3 本）、
    // journal の replay を行う。上限に達すると子は殺され、入口は固定文で止まる。
    // 終了を見るのは facilitator があるときと mainnet の計画（無いときは今までと同じ: Router の子が落ちても入口は残る）。
    router = await spawnChild(overrides.childScriptForTest ?? plan.childScript, { ...(overrides.childEnvExtraForTest ?? {}), ...plan.childEnv, ROUTER_CONFIG_PATH: configPath }, 120_000, "the Router", facilitator !== undefined || plan.mainnet !== undefined);
  } catch {
    // 固定文のみ（起動失敗の例外は子プロセスの出力を丸ごと含む）。原因は Router を単体で起動して調べる。
    return startupFailed("could not start the Router");
  }
  routerChild = router;
  const listening = router.stdout().trim();
  note(`router: ${listening}`);

  const evidenceFile = path.join(work, "router-listening.log");
  try {
    await writeFile(evidenceFile, listening, "utf8");
  } catch {
    return startupFailed("could not write the Router evidence file");
  }

  process.env["ROUTER_MCP_BASE_URL"] = router.baseUrl;
  process.env["ROUTER_MCP_PRINCIPAL_ID"] = "judge";
  process.env["ROUTER_MCP_TOKEN"] = "public";
  process.env["ROUTER_MCP_ADAPTER_MODE"] = "real";
  process.env["ROUTER_MCP_EVIDENCE_FILE"] = evidenceFile;

  // **payer は注入しない。** 受信レグは審査員が自分の鍵で払う（Router は鍵を持たない）。
  // ステートレス運用なので **要求ごとに server と transport を作る**
  // （1 つの `McpServer` は同時に複数 transport へ connect できない）。

  /**
   * 入口の資源上限（本文 64 KiB・受信 10 秒・同時接続数）は `createMcpIngress` が持つ。
   * 例外の文字列は外にもログにも出さない（固定文のみ）。
   */
  // 公開の入口の組み立ては `entryIngressOf`（mainnet の計画は MCP の handler を使わない）。
  const ingress = entryIngressOf(plan, router.baseUrl, {
    note,
    drain,
    mcpHandle: async (req: IncomingMessage, res: ServerResponse, body: unknown) => {
      // ステートレス。セッションを跨いで状態を持たない。
      // リモートはステートレス: 呼び出し側が quote を持ち回る（慣行に合わせる）。
      // 送信元は入口が自分で導く（外から来た `x-router-source` は使わない）。
      const mcp = await buildServer({ stateless: true, source: sourceOfRequest(req.headers, req.socket.remoteAddress) });
      // SDK 1.32 の型は `exactOptionalPropertyTypes` と合わない（試験と同じ扱い）。値は変えない。
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined } as never);
      res.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport as never);
      await transport.handleRequest(req, res, body);
    },
  });

  http = ingress;
  // 起動の後の 'error'（bind の後に起きるもの）も未処理にしない: 片付けて終わる。
  ingress.on("error", () => {
    if (ready) void shutdown(1, "the MCP ingress failed");
  });
  // mainnet の計画: 返金の運用者の口が listen していることを確かめてから、買い手の口（公開の入口）を開く（設計 §6。`listenEntry`）。
  let opened: { address: string; port: number } | undefined;
  try {
    opened = await listenEntry(plan, ingress, options.bind, options.port);
  } catch {
    return startupFailed("could not bind the MCP ingress");
  }
  if (opened === undefined) return startupFailed("the refund operator port is not listening");
  const bound = opened;
  if (shuttingDown) return shutdown(0);
  ready = true;
  note(`subetha-router remote MCP on ${bound.address}:${bound.port}/mcp (inbound payer: the caller's own key)`);
  const facilitatorPort = facilitator?.port ?? mainnetSupervisor?.current()?.port;
  return { mcpPort: bound.port, mcpAddress: bound.address, routerPort: router.port, journalPath, ...(facilitatorPort === undefined ? {} : { facilitatorPort }), ...(mainnetSupervisor === undefined ? {} : { mainnetFacilitatorRefusal: mainnetSupervisor.permanentRefusal }), stop: () => void shutdown(0) };
}

/** 公開の入口: 多レールは定数 `RAILS_ACTIVATION`（G-4 で両方 true）、0.0.0.0、`PORT`（既定 8787）、journal は固定パス。 */
async function start(): Promise<void> {
  // mainnet の branch（設計 §6、タスク P-T10）: loopback 限定・mainnet 専用。公開の起動とは排他。入口の本番の拒否（`launcherSelectsMainnet`）が P-T13 まで止める。
  // 10 月の実証の branch（`SUBETHA_MAINNET_FIRST_ROUTE`）は退役した（名前があれば本番の拒否で止まる）。
  if (process.env[MAINNET_PUBLIC_ENV] === "1") {
    await startHost({
      activation: RAILS_NONE,
      bind: "127.0.0.1",
      port: Number(process.env["PORT"] ?? "8787"),
      journalPath: process.env["SUBETHA_MAINNET_JOURNAL_PATH"] ?? path.join(path.resolve("runtime"), "mainnet", "journal.ndjson"),
      mainnetPublic: true,
    });
    return;
  }
  await startHost({
    activation: RAILS_ACTIVATION,
    bind: "0.0.0.0",
    port: Number(process.env["PORT"] ?? "8787"),
    journalPath: publicJournalPathOf(process.env),
    // credential handover（zUSDC で払うプロファイル 1 つ。`docs/handover-hosted-enable.md`）。止めるのは定数か、host の env `SUBETHA_HANDOVER=off`。
    handover: HOSTED_HANDOVER.enabled,
  });
}

// **このファイルが直接の起動エントリのときだけ**起動する（試験が `routerConfigOf` を import しても起動しない）。
const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  start().catch(() => {
    // 固定文のみ（例外の文字列は子プロセスの出力や設定の値を含み得る）。
    note("remote MCP failed");
    process.exit(1);
  });
}
