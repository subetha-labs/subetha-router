/**
 * 自前の facilitator の mainnet の形（タスク P-T9a。`docs/mainnet-public-i1-design.md` §5.2・§6・§8）。**試験の入口だけ**を持つ。
 *
 * - 束（`DeploymentConstants`）はコードからだけ渡す。本番の束（`mainnetShape: undefined`）は、env を 1 つも読む前に拒む。
 * - 対象は束の network（Base mainnet）ちょうど 1 つ。testnet の network・testnet の facilitator の env と混ぜたら、鍵を読む前に拒む。
 * - 額の上限は P-T8 の 1 つの計算（`mainnetApprovedLimitsOf` → `approvedHandoverLimitsOf`）の受信の上限。ここに額の literal は置かない。
 * - 起動の確かめ（listen の前に全て）: 署名者（鍵のアドレス = 期待の値、Router・受取先・testnet のアドレスと違う）→ chain id → 頭の新しさ →
 *   USDC の実装（legacy の slot）→ proxy（EIP-1967 の slot が 0）→ token の domain。どれかが落ちれば固定の理由で止まり、listen は 0 回。
 * - 認証は header だけ・bind は 127.0.0.1 だけ・verify/settle と準備の口は別の token（核の枠 `MainnetFrame` と `listenMainnetFacilitator`。閉じるだけの口を返す）。
 * - RPC の URL は env で必須（既定なし）。transport は呼ぶ側が渡す（試験は合成の transport）。**本番の transport・本番の入口は作らない**（P-T13）。
 * - **送る口は閉じている**: gas・費用（P-T9b）と送出・復帰（P-T9c）は作らない。核は送る前に 503 `network_unavailable` で止まり、
 *   ここで渡す writer も呼ばれたら送らずに reject する（二重の閉じ）。準備の口も既定は「準備なし」（verify は 503）。
 */
import { domainSeparator } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { DOMAIN_SEPARATOR_SELECTOR, LEGACY_IMPLEMENTATION_SLOT, type EvidenceRpcTransport } from "../src/adapters/chain/evm-evidence-reader.js";
import { mainnetApprovedLimitsOf } from "../src/config-mainnet.js";
import type { DeploymentConstants, MainnetShapeConstants } from "../src/deployment-constants.js";
import { evmChainIdOf, KNOWN_NETWORKS, knownAssetOf, knownNetworkOf } from "../src/shared/networks.js";
import { FACILITATOR_MAINNET_REFUSAL, MAINNET_FACILITATOR_ENV, MAINNET_FACILITATOR_ENV_PREFIX, SELF_FACILITATOR_NETWORKS } from "../src/shared/self-facilitator.js";
import {
  createEvmFacilitator,
  grantMainnetListen,
  isFacilitatorToken,
  listenMainnetFacilitator,
  StartupError,
  type ChainIo,
  type ChainReader,
  type CliOutput,
  type Clock,
  type EvmFacilitator,
  type FacilitatorJournal,
  type Hex,
  type HttpGuard,
  type Logger,
  type SdkVerify,
  type SetTimer,
} from "./evm-facilitator.js";

/** 頭の block の時刻と今の差の上限（秒。先・後のどちらも）。越えれば RPC が遅れている（か時計が違う）として起動しない。 */
export const MAINNET_HEAD_MAX_SKEW_SECONDS = 60;
/** 起動の確かめの 1 回の RPC の期限（ms）。 */
export const MAINNET_PREFLIGHT_RPC_MS = 5_000;
/** EIP-1967 の実装の slot（`keccak256("eip1967.proxy.implementation") - 1`）。Base の USDC（FiatToken の proxy）は legacy の slot を使い、ここは 0。 */
export const EIP1967_IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
/** bind してよいアドレス（mainnet の形は loopback の 127.0.0.1 だけ）。 */
export const MAINNET_BIND = "127.0.0.1";
/** 起動の確かめを通ってから listen を許す時間（ミリ秒）。過ぎれば組み立てからやり直す。listen は bind の直前にも確かめ直す。 */
export const MAINNET_LISTEN_GRANT_MS = 10_000;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;
const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/;
const ZERO_WORD = `0x${"0".repeat(64)}`;

/** settle の読み取りと SDK の verify（送出の口を除いた chain の I/O）。 */
export interface MainnetChainReads {
  readonly reader: ChainReader;
  readonly verify: SdkVerify;
  readonly maxLogRange: bigint;
}

export interface MainnetFacilitatorEntryOptions {
  /** 束。本番の束（`mainnetShape: undefined`）は拒む。 */
  readonly constants: DeploymentConstants;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** 送る側の RPC の transport（env の URL から作る）。試験は合成の transport を返す。 */
  readonly transportOf: (rpcUrl: string) => EvidenceRpcTransport;
  /** settle の読み取りと SDK の verify（起動の確かめが全て通った後に 1 回だけ作る）。 */
  readonly chainIoOf: (input: { readonly network: string; readonly transport: EvidenceRpcTransport; readonly signer: string }) => MainnetChainReads;
  readonly journal: FacilitatorJournal;
  readonly clock?: Clock;
  readonly timer?: SetTimer;
  readonly log?: Logger;
  /** 準備の口（試験だけ）。既定は「準備なし」（P-T9b が gas と残高の条件を入れるまで）。 */
  readonly readinessForTest?: () => boolean;
}

export interface CreatedMainnetFacilitator {
  readonly facilitator: EvmFacilitator;
  /** 束の origin の port で組んだ guard（listen しない試験が `handle` に渡す）。 */
  readonly guard: HttpGuard;
  readonly network: string;
  readonly signer: string;
  /** 閉じた送る口（writer）が呼ばれた回数（0 のはず）。 */
  sendSeamAttempts(): number;
  /** listen の時に使う（token は外に出さない）。返すのは閉じるだけの口（Server は渡さない）。 */
  readonly listen: (port: number) => ReturnType<typeof listenMainnetFacilitator>;
}

/** 束の受信の上限（P-T8 の 1 つの計算）。束が計算と食い違えば `StartupError`。 */
export function mainnetFacilitatorMaxAmountOf(shape: MainnetShapeConstants): bigint {
  try {
    return BigInt(mainnetApprovedLimitsOf(shape).maxInboundAmount);
  } catch {
    throw new StartupError("mainnet_bundle_mismatch");
  }
}

/** 束の検査（env を読む前）: 表の種別・chain id・資産の綴り・domain、受信の facilitator の origin（`http://127.0.0.1:<port>`）。返り値は port。 */
function bundlePortOf(shape: MainnetShapeConstants): number {
  const entry = knownNetworkOf(KNOWN_NETWORKS, shape.network);
  const asset = entry === undefined ? undefined : knownAssetOf(entry, shape.usdc.asset);
  if (
    entry?.environment !== "mainnet" ||
    shape.networkEnvironment !== "mainnet" ||
    SELF_FACILITATOR_NETWORKS.has(shape.network) ||
    evmChainIdOf(shape.network) !== shape.chainId ||
    asset === undefined ||
    asset.id !== shape.usdc.asset ||
    asset.domain?.name !== shape.usdc.domain.name ||
    asset.domain?.version !== shape.usdc.domain.version ||
    !ADDRESS.test(shape.usdc.expectedImplementation)
  ) {
    throw new StartupError("mainnet_bundle_mismatch");
  }
  let origin: URL;
  try {
    origin = new URL(shape.inboundFacilitator.origin);
  } catch {
    throw new StartupError("mainnet_bundle_mismatch");
  }
  if (origin.protocol !== "http:" || origin.hostname !== MAINNET_BIND || origin.port === "" || origin.origin !== shape.inboundFacilitator.origin) throw new StartupError("mainnet_bundle_mismatch");
  return Number(origin.port);
}

interface MainnetEnv {
  readonly rpcUrl: string;
  readonly token: string;
  readonly readinessToken: string;
  readonly payTo: string;
  readonly routerAddresses: readonly string[];
  readonly testnetAddresses: readonly string[];
  readonly expectedSigner: string;
  readonly key: Hex;
}

const KNOWN_MAINNET_ENV: ReadonlySet<string> = new Set(Object.values(MAINNET_FACILITATOR_ENV));
const invalid = (name: string): StartupError => new StartupError(`mainnet_env_invalid:${name}`);

/** カンマ区切りの EVM アドレスの一覧（空・形の違いは拒む）。 */
function addressListOf(env: Readonly<Record<string, string | undefined>>, name: string): string[] {
  const raw = env[name];
  if (raw === undefined) throw invalid(name);
  const list = raw.split(",").map((s) => s.trim());
  if (list.length === 0 || list.some((a) => !ADDRESS.test(a))) throw invalid(name);
  return list;
}

/**
 * env を読む（値は出さない）。順: 名前だけの検査（testnet の env との混在・知らない mainnet の env）→ network → bind → RPC → token → アドレス → **鍵は最後**。
 */
function mainnetEnvOf(env: Readonly<Record<string, string | undefined>>, network: string): MainnetEnv {
  const names = Object.keys(env).filter((name) => name.startsWith("EVM_FACILITATOR_"));
  // testnet の facilitator の env（`EVM_FACILITATOR_KEY`・`EVM_FACILITATOR_NETWORKS` など）と混ぜない。
  if (names.some((name) => !name.startsWith(MAINNET_FACILITATOR_ENV_PREFIX))) throw new StartupError("mainnet_mixed_with_testnet");
  if (names.some((name) => !KNOWN_MAINNET_ENV.has(name))) throw new StartupError("mainnet_env_unknown");
  const networksRaw = env[MAINNET_FACILITATOR_ENV.networks];
  const networks = (networksRaw ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "");
  if (networks.length === 0) throw invalid(MAINNET_FACILITATOR_ENV.networks);
  if (networks.length !== 1 || networks[0] !== network) throw new StartupError("mainnet_mixed_with_testnet");
  const bind = env[MAINNET_FACILITATOR_ENV.bind];
  if (bind !== undefined && bind !== MAINNET_BIND) throw new StartupError("mainnet_bind_not_loopback");
  const rpcUrl = env[MAINNET_FACILITATOR_ENV.rpcUrl];
  let parsed: URL | undefined;
  try {
    parsed = rpcUrl === undefined ? undefined : new URL(rpcUrl);
  } catch {
    parsed = undefined;
  }
  if (rpcUrl === undefined || parsed === undefined || parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" || parsed.hostname === "" || parsed.hash !== "") {
    throw invalid(MAINNET_FACILITATOR_ENV.rpcUrl);
  }
  const token = env[MAINNET_FACILITATOR_ENV.token];
  if (!isFacilitatorToken(token)) throw invalid(MAINNET_FACILITATOR_ENV.token);
  const readinessToken = env[MAINNET_FACILITATOR_ENV.readinessToken];
  if (!isFacilitatorToken(readinessToken)) throw invalid(MAINNET_FACILITATOR_ENV.readinessToken);
  if (token === readinessToken) throw new StartupError("mainnet_tokens_not_distinct");
  const payTo = addressListOf(env, MAINNET_FACILITATOR_ENV.payTo);
  if (payTo.length !== 1) throw invalid(MAINNET_FACILITATOR_ENV.payTo);
  const routerAddresses = addressListOf(env, MAINNET_FACILITATOR_ENV.routerAddresses);
  const testnetAddresses = addressListOf(env, MAINNET_FACILITATOR_ENV.testnetAddresses);
  const expectedSigner = env[MAINNET_FACILITATOR_ENV.expectedSigner];
  if (expectedSigner === undefined || !ADDRESS.test(expectedSigner)) throw invalid(MAINNET_FACILITATOR_ENV.expectedSigner);
  const key = env[MAINNET_FACILITATOR_ENV.key];
  if (key === undefined || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw invalid(MAINNET_FACILITATOR_ENV.key);
  return { rpcUrl, token, readinessToken, payTo: payTo[0]!, routerAddresses, testnetAddresses, expectedSigner, key: key as Hex };
}

/** 署名者の検査（RPC の前）: 鍵のアドレスが期待の値と同じで、Router・受取先・testnet のアドレスのどれとも違う。返り値は署名者のアドレス。 */
function signerOf(config: MainnetEnv): string {
  let address: string;
  try {
    address = privateKeyToAccount(config.key).address;
  } catch {
    throw invalid(MAINNET_FACILITATOR_ENV.key);
  }
  if (address.toLowerCase() !== config.expectedSigner.toLowerCase()) throw new StartupError("mainnet_signer_mismatch");
  const others = new Set([config.payTo, ...config.routerAddresses, ...config.testnetAddresses].map((a) => a.toLowerCase()));
  if (others.has(address.toLowerCase())) throw new StartupError("mainnet_signer_not_separate");
  return address;
}

/* ── 起動の確かめ（listen の前） ── */

type PreflightMethod = "eth_chainId" | "eth_getBlockByNumber" | "eth_getStorageAt" | "eth_call";
const PREFLIGHT_METHODS: ReadonlySet<string> = new Set<PreflightMethod>(["eth_chainId", "eth_getBlockByNumber", "eth_getStorageAt", "eth_call"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 1 つの JSON-RPC（batch にしない）。失敗・時間切れ・形の違い・error の応答は全て `preflight_rpc_unavailable`（中身は使わない）。 */
async function preflightCall(transport: EvidenceRpcTransport, id: number, method: PreflightMethod, params: readonly unknown[]): Promise<unknown> {
  if (!PREFLIGHT_METHODS.has(method)) throw new StartupError("preflight_rpc_unavailable");
  const controller = new AbortController();
  let cancel: ReturnType<typeof setTimeout> | undefined;
  try {
    const text = await Promise.race([
      transport.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }), controller.signal),
      new Promise<never>((_, reject) => {
        cancel = setTimeout(() => {
          controller.abort();
          reject(new Error("timeout"));
        }, MAINNET_PREFLIGHT_RPC_MS);
        cancel.unref?.();
      }),
    ]);
    const parsed = JSON.parse(text) as unknown;
    if (!isRecord(parsed) || parsed["jsonrpc"] !== "2.0" || parsed["id"] !== id || Object.hasOwn(parsed, "error") || !Object.hasOwn(parsed, "result")) throw new Error("bad answer");
    return parsed["result"];
  } catch {
    throw new StartupError("preflight_rpc_unavailable");
  } finally {
    if (cancel !== undefined) clearTimeout(cancel);
  }
}

/**
 * 起動の確かめ（設計 §5.2「起動」）。順に読み、最初に落ちた所で固定の理由で止まる。状態の読み取りは、読んだ頭の block の hash に固定する。
 * 1. chain id = 束の chain id（`preflight_chain_id`）
 * 2. 頭の block の時刻が今から `MAINNET_HEAD_MAX_SKEW_SECONDS` 以内（`preflight_head_stale`）
 * 3. USDC の実装（legacy の slot）= 束の承認した実装（`preflight_implementation`）
 * 4. proxy の形: EIP-1967 の実装の slot が 0（`preflight_proxy`）
 * 5. `DOMAIN_SEPARATOR()` = 束の domain（名前・版・chain id・USDC のアドレス）から求めた値（`preflight_domain`）
 * 時計は頭を読んだ**後**に見る（最初の RPC の前の時計で測らない）。返すのは確かめた頭（listen の直前の確かめ直し `recheckMainnetHead` に渡す）。
 */
export async function preflightMainnet(transport: EvidenceRpcTransport, shape: MainnetShapeConstants, clock: Clock): Promise<CheckedHead> {
  let id = 0;
  const call = (method: PreflightMethod, params: readonly unknown[]): Promise<unknown> => preflightCall(transport, (id += 1), method, params);
  const chainId = await call("eth_chainId", []);
  if (typeof chainId !== "string" || !QUANTITY.test(chainId)) throw new StartupError("preflight_rpc_unavailable");
  if (BigInt(chainId) !== BigInt(shape.chainId)) throw new StartupError("preflight_chain_id");
  const head = headOf(await call("eth_getBlockByNumber", ["latest", false]));
  checkFresh(head, clock);
  const at = { blockHash: head.hash };
  const proxy = shape.usdc.asset.toLowerCase();
  const implementation = await call("eth_getStorageAt", [proxy, LEGACY_IMPLEMENTATION_SLOT, at]);
  if (typeof implementation !== "string" || !WORD.test(implementation)) throw new StartupError("preflight_implementation");
  const word = implementation.toLowerCase();
  if (word.slice(2, 26) !== "0".repeat(24) || `0x${word.slice(26)}` !== shape.usdc.expectedImplementation.toLowerCase()) throw new StartupError("preflight_implementation");
  const eip1967 = await call("eth_getStorageAt", [proxy, EIP1967_IMPLEMENTATION_SLOT, at]);
  if (typeof eip1967 !== "string" || eip1967.toLowerCase() !== ZERO_WORD) throw new StartupError("preflight_proxy");
  const separator = await call("eth_call", [{ to: proxy, data: DOMAIN_SEPARATOR_SELECTOR }, at]);
  const expected = domainSeparator({
    domain: { name: shape.usdc.domain.name, version: shape.usdc.domain.version, chainId: shape.chainId, verifyingContract: shape.usdc.asset as Hex },
  }).toLowerCase();
  if (typeof separator !== "string" || separator.toLowerCase() !== expected) throw new StartupError("preflight_domain");
  return head;
}

/** 確かめた頭（高さと hash。hash は小文字）。 */
export interface CheckedHead {
  readonly number: bigint;
  readonly hash: string;
  readonly timestamp: bigint;
}

/** block の答えを読む（形が違えば `preflight_rpc_unavailable`）。 */
function headOf(block: unknown): CheckedHead {
  if (
    !isRecord(block) ||
    typeof block["hash"] !== "string" ||
    !WORD.test(block["hash"]) ||
    typeof block["number"] !== "string" ||
    !QUANTITY.test(block["number"]) ||
    typeof block["timestamp"] !== "string" ||
    !QUANTITY.test(block["timestamp"])
  ) {
    throw new StartupError("preflight_rpc_unavailable");
  }
  return { number: BigInt(block["number"]), hash: block["hash"].toLowerCase(), timestamp: BigInt(block["timestamp"]) };
}

/** 頭の時刻が、今（ここで時計を見る）から `MAINNET_HEAD_MAX_SKEW_SECONDS` 以内か（`preflight_head_stale`）。 */
function checkFresh(head: CheckedHead, clock: Clock): void {
  const skew = Math.abs(clock.now() / 1000 - Number(head.timestamp));
  if (!(skew <= MAINNET_HEAD_MAX_SKEW_SECONDS)) throw new StartupError("preflight_head_stale");
}

/**
 * listen の直前（journal を読んだ後）の確かめ直し。起動の確かめから時間が経っても（遅い RPC・長い journal の読み込み）、次の 2 つが成り立つこと:
 * 1. 確かめた頭がまだ正規（同じ高さの block の hash が同じ。違えば `preflight_head_reorged`）。
 * 2. 最新の頭が、今から `MAINNET_HEAD_MAX_SKEW_SECONDS` 以内（`preflight_head_stale`）。
 */
export async function recheckMainnetHead(transport: EvidenceRpcTransport, checked: CheckedHead, clock: Clock): Promise<void> {
  let id = 100;
  const call = (method: PreflightMethod, params: readonly unknown[]): Promise<unknown> => preflightCall(transport, (id += 1), method, params);
  const again = headOf(await call("eth_getBlockByNumber", [`0x${checked.number.toString(16)}`, false]));
  if (again.number !== checked.number || again.hash !== checked.hash) throw new StartupError("preflight_head_reorged");
  const latest = headOf(await call("eth_getBlockByNumber", ["latest", false]));
  // 最新の頭が確かめた高さ以下なら、ちょうどその高さで同じ hash でなければ食い違い（低い高さは受けない）。
  if (latest.number < checked.number || (latest.number === checked.number && latest.hash !== checked.hash)) throw new StartupError("preflight_head_reorged");
  checkFresh(latest, clock);
}

/* ── 組み立て ── */

/**
 * 試験の入口: 束と env を検査し、署名者と chain を確かめ、journal を読んで核を組む（listen はしない）。
 * 順: 本番の束の拒否（env を読む前）→ 束の検査 → env（鍵は最後）→ 署名者 → transport → 起動の確かめ → chain の読み取り → 核 → journal。
 */
export async function createMainnetFacilitatorForTest(options: MainnetFacilitatorEntryOptions): Promise<CreatedMainnetFacilitator> {
  const shape = options.constants.mainnetShape;
  if (shape === undefined) throw new StartupError(FACILITATOR_MAINNET_REFUSAL);
  const port = bundlePortOf(shape);
  // 束の上限が核の上限（承認した値の計算）と同じか。核は自分の上限を使う（束の値は渡さない）。
  mainnetFacilitatorMaxAmountOf(shape);
  const config = mainnetEnvOf(options.env, shape.network);
  const signer = signerOf(config);
  const clock = options.clock ?? { now: () => Date.now() };
  let transport: EvidenceRpcTransport;
  try {
    transport = options.transportOf(config.rpcUrl);
  } catch {
    // 元の例外の文は出さない（RPC の URL を含み得る）。
    throw new StartupError("rpc_transport_unavailable");
  }
  const checkedHead = await preflightMainnet(transport, shape, clock);
  let reads: MainnetChainReads;
  try {
    reads = options.chainIoOf({ network: shape.network, transport, signer });
  } catch {
    throw new StartupError("chain_io_unavailable");
  }
  let attempts = 0;
  const io: ChainIo = {
    reader: reads.reader,
    verify: reads.verify,
    maxLogRange: reads.maxLogRange,
    // gas の値は束の仮の値をそのまま渡す（使うのは P-T9b。累計の上限は journal の `gas_cap_init` に書く）。
    maxFeePerGas: shape.gas.maxGasPriceWei,
    gasCap: shape.gas.maxCumulativeSpendWei,
    maxSettleGas: BigInt(shape.gas.maxGasPerTransaction),
    writer: {
      address: signer as Hex,
      // 閉じた送る口（P-T9c）。核はここまで来ない（送る前に 503）。来ても送らない。
      transferWithAuthorization: () => {
        attempts += 1;
        return Promise.reject(new Error("send_closed"));
      },
    },
  };
  const readiness = options.readinessForTest ?? (() => false);
  const facilitator = createEvmFacilitator({
    networks: [shape.network],
    chains: new Map([[shape.network, io]]),
    journal: options.journal,
    payToAllowlist: [config.payTo],
    clock,
    ...(options.timer === undefined ? {} : { timer: options.timer, backgroundTimer: options.timer }),
    ...(options.log === undefined ? {} : { log: options.log }),
    frame: { kind: "mainnet", ready: readiness },
  });
  try {
    await facilitator.start();
  } catch (error) {
    throw error instanceof StartupError ? error : new StartupError("journal_unavailable");
  }
  // journal を読んだ後、listen の前に確かめ直す（確かめた頭がまだ正規で、最新の頭が新しいこと）。
  await recheckMainnetHead(transport, checkedHead, clock);
  // 確かめを通った後にだけ、1 回の listen を短い間だけ許す。listen はその中で、bind の直前にもう一度確かめ直す（`listenMainnetFacilitator`）。
  grantMainnetListen(facilitator, { clock, validMs: MAINNET_LISTEN_GRANT_MS, recheck: () => recheckMainnetHead(transport, checkedHead, clock) });
  const { token, readinessToken } = config;
  return {
    facilitator,
    guard: { token, readinessToken, port: () => port },
    network: shape.network,
    signer,
    sendSeamAttempts: () => attempts,
    listen: (listenPort) => listenMainnetFacilitator(facilitator, token, listenPort, MAINNET_BIND, readinessToken),
  };
}

export interface RunningMainnetFacilitator {
  readonly host: string;
  readonly port: number;
  readonly created: CreatedMainnetFacilitator;
  close(): Promise<void>;
}

/**
 * 試験の入口: 組み立て（起動の確かめを含む）が全て通った後でだけ listen する（127.0.0.1 だけ）。
 * port は束の origin の port。試験は `listenPortForTest`（0 = 使い捨て）で替える。出力は固定の 1 行（token・鍵・RPC の URL は出さない）。
 */
export async function startMainnetFacilitatorForTest(options: MainnetFacilitatorEntryOptions & { readonly listenPortForTest?: number; readonly out?: CliOutput }): Promise<RunningMainnetFacilitator> {
  const created = await createMainnetFacilitatorForTest(options);
  const port = options.listenPortForTest ?? created.guard.port();
  let listening: Awaited<ReturnType<typeof listenMainnetFacilitator>>;
  try {
    listening = await created.listen(port);
  } catch (error) {
    // listen の直前の確かめ直しの理由は固定の文のまま。ほかは `listen_failed`。
    throw error instanceof StartupError ? error : new StartupError("listen_failed");
  }
  options.out?.stdout(`${JSON.stringify({ event: "listening", host: listening.host, port: listening.port, networks: [created.network], signer: created.signer })}\n`);
  return {
    host: listening.host,
    port: listening.port,
    created,
    close: async () => {
      created.facilitator.drain.close();
      await listening.listener.close();
    },
  };
}
