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
 * - gas と費用（P-T9b）: 起動時に手数料の形（Jovian・運用者の手数料 0）を確かめた頭に固定して読み、入れた額の通算の枠を確かめる。
 *   送る前の検査（値段・1 件の gas・L1 の分・累計の上限・残高・L1 を含む 5 件分の余裕）は核が送る口の前で行う。
 * - 送信と復旧（P-T9c）: 配置の id と控え（`deploymentId`・`copy`）を渡した時だけ送る口を開ける（鍵はこの入口の閉包の中で手元の署名にだけ使う。
 *   送るのは 1 回の `eth_sendRawTransaction` だけで、再試行・再送・置き換えをしない）。渡さなければ今までどおり閉じた口（核は 503
 *   `network_unavailable`）。どちらでも testnet の writer は呼ばれたら送らずに reject する。準備の口の既定は「準備なし」（verify は 503）。
 * - 停止中の運用者の解決の道具（`runMainnetResolveForTest`）と上限の道具は、印のある journal では控えを確かめ、行 → 控えの順で書く。
 * - その 2 つの道具のコマンドの入口（`runMainnetToolCli`。P-T11）だけはプロセスから起動できる。束は本番の束だけで、env を読む前に拒む
 *   （段階 A の束を本番に渡すのは P-T12）。facilitator 本体の本番の入口は作らない。
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { domainSeparator, toFunctionSelector } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { DOMAIN_SEPARATOR_SELECTOR, LEGACY_IMPLEMENTATION_SLOT, type EvidenceRpcTransport } from "../src/adapters/chain/evm-evidence-reader.js";
import { mainnetApprovedLimitsOf } from "../src/config-mainnet.js";
import { DRAIN_TIMEOUT_MS } from "../src/shared/drain.js";
import { nodeDurableFs, writeCheckpointDurably } from "../src/core/journal.js";
import { PRODUCTION_DEPLOYMENT_CONSTANTS, STAGE_A_APPROVED, type DeploymentConstants, type MainnetShapeConstants } from "../src/deployment-constants.js";
import { evmChainIdOf, knownAssetOf, knownNetworkOf } from "../src/shared/networks.js";
import { FACILITATOR_MAINNET_REFUSAL, MAINNET_FACILITATOR_ENV, MAINNET_FACILITATOR_ENV_PREFIX } from "../src/shared/self-facilitator.js";
import {
  acquireFacilitatorLock,
  checkGasJournal,
  checkMainnetAppend,
  createFileJournal,
  facilitatorLockPathOf,
  checkMainnetMarkAndCopy,
  MAINNET_DEPLOYMENT_ID_PATTERN,
  mainnetCopyOf,
  mainnetMarkOf,
  mainnetPolicyDigestOf,
  checkMainnetGasJournal,
  createEvmFacilitator,
  createEvmFacilitatorWithCoreFrame,
  knownCoreFrameOf,
  PRODUCTION_KNOWN_CORE_FRAME,
  claimMainnetListenGrantor,
  isAcceptedFeeForm,
  isFacilitatorToken,
  isValidReason,
  mainnetGasPolicyOf,
  MAX_REASON_LENGTH,
  listenMainnetFacilitator,
  MAINNET_HEAD_MAX_AGE_SECONDS,
  StartupError,
  type ChainIo,
  type ChainReader,
  type CliOutput,
  type Clock,
  type EvmFacilitator,
  type EvmFacilitatorOptions,
  type KnownCoreFrame,
  type MainnetCoreFrame,
  type FacilitatorCopy,
  type FacilitatorJournal,
  type FacilitatorLock,
  type Hex,
  type HttpGuard,
  type JournalRecord,
  type Logger,
  type MainnetFeeForm,
  type MainnetGasReads,
  type MainnetSendAttempt,
  type MainnetSendIo,
  type MainnetUnsignedTx,
  type SdkVerify,
  type SetTimer,
} from "./evm-facilitator.js";

/** 頭の block の時刻と今の差の上限（秒。先・後のどちらも）。越えれば RPC が遅れている（か時計が違う）として起動しない。 */
export const MAINNET_HEAD_MAX_SKEW_SECONDS = MAINNET_HEAD_MAX_AGE_SECONDS;
/** 起動の確かめの 1 回の RPC の期限（ms）。 */
export const MAINNET_PREFLIGHT_RPC_MS = 5_000;
/** EIP-1967 の実装の slot（`keccak256("eip1967.proxy.implementation") - 1`）。Base の USDC（FiatToken の proxy）は legacy の slot を使い、ここは 0。 */
export const EIP1967_IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
/** bind してよいアドレス（mainnet の形は loopback の 127.0.0.1 だけ）。 */
export const MAINNET_BIND = "127.0.0.1";
/** 起動の確かめを通ってから listen を許す時間（ミリ秒）。過ぎれば組み立てからやり直す。listen は bind の直前にも確かめ直す。 */
export const MAINNET_LISTEN_GRANT_MS = 10_000;
/**
 * 待ち受けの許可を出す口（P-T13b の 8）。核の module が、1 つの実体につき 1 度だけ渡す。この入口が読み込みの時に取るので、ほかの module は
 * 後から取れない（取ろうとすれば投げる）。ほかの module が先に取っていれば、この入口の読み込みが投げる（起動しない）。この口は外に出さない
 * （許可を出すのは、下の組み立てが起動の確かめと確かめ直しを通った直後だけ）。同じ process の中で、核の module を先に読み込んで口を取り、
 * 自分で核を組むコードまでは防がない（守るのは、この入口のほかに許可を出す者が並んで居ること）。
 */
const LISTEN_GRANTOR = claimMainnetListenGrantor();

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
  /** 準備の口（試験だけ）。既定は「準備なし」（P-T9c が送る口を開けるまで。gas と残高の条件は核が足す）。 */
  readonly readinessForTest?: () => boolean;
  /** journal の lock（停止中の道具と同じ。`acquireFacilitatorLock`）。journal を読む前に取り、`close` まで持つ。 */
  readonly lock: () => FacilitatorLock;
  /**
   * 運用者が申告した最初の入れた額（wei）。最初の起動（journal に `gas_cap_init` が無い）だけが使い、確かめた頭の署名者の残高と同じでなければ
   * 起動しない。無ければ最初の起動はしない（`initial_funding_undeclared`）。本番の値の渡し方（env）は P-T12 の束と一緒に。
   */
  readonly initialFundedWei?: bigint;
  /** 配置の id（32 桁の小文字の hex。P-T9c）。控えと一緒の時だけ送る口を開ける。 */
  readonly deploymentId?: string;
  /** 進み具合の控え（P-T9c）。 */
  readonly copy?: FacilitatorCopy;
}

export interface CreatedMainnetFacilitator {
  readonly facilitator: EvmFacilitator;
  /** 束の origin の port で組んだ guard（listen しない試験が `handle` に渡す）。 */
  readonly guard: HttpGuard;
  readonly network: string;
  readonly signer: string;
  /** 閉じた送る口（writer）が呼ばれた回数（0 のはず）。 */
  sendSeamAttempts(): number;
  /** 核の閉じた送る口に着いた試み（送信の spy。全ての検査を通った時だけ増える。着いても送らない）。 */
  sendSeamArrivals(): readonly MainnetSendAttempt[];
  /**
   * 戻らない停止: listener を閉じ、処理中の要求が終わるのを待ち、核と listen の許可を使えなくしてから journal の lock を放す
   * （lock を放す道はこれだけ。何度呼んでも同じ手順を待つ）。
   */
  close(): Promise<void>;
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

/**
 * 束の検査（env を読む前）: 表の種別・chain id・資産の綴り・domain、受信の facilitator の origin（`http://127.0.0.1:<port>`）。返り値は port。
 * 表と除外は核の組のもの（P-T14b の b2。既定は本番の組 = `KNOWN_NETWORKS` と `SELF_FACILITATOR_NETWORKS`。停止中の道具はいつも既定）。
 * 本番でない組（Base Sepolia の形。`tests/` の factory だけが渡す）では、束の network・chain id・資産・domain・承認した実装が、組の値と全て同じであること。
 */
function bundlePortOf(shape: MainnetShapeConstants, known: KnownCoreFrame = PRODUCTION_KNOWN_CORE_FRAME): number {
  const entry = knownNetworkOf(known.frame.networks, shape.network);
  const asset = entry === undefined ? undefined : knownAssetOf(entry, shape.usdc.asset);
  if (
    !known.production &&
    (shape.network !== known.frame.network ||
      shape.chainId !== known.frame.chainId ||
      shape.usdc.asset !== known.frame.asset ||
      shape.usdc.domain.name !== known.frame.domain.name ||
      shape.usdc.domain.version !== known.frame.domain.version ||
      shape.usdc.expectedImplementation !== known.frame.expectedImplementation)
  ) {
    throw new StartupError("mainnet_bundle_mismatch");
  }
  if (
    entry?.environment !== "mainnet" ||
    shape.networkEnvironment !== "mainnet" ||
    known.excluded.includes(shape.network) ||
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
  // gas の値は承認した値と同じであること（核は自分の方針 `mainnetGasPolicyOf` を使う。束で値を変えて上限を上げる道を作らない）。
  const gas = shape.gas;
  const approved = STAGE_A_APPROVED.gas;
  if (
    gas.maxCumulativeSpendWei !== approved.maxCumulativeSpendWei ||
    gas.maxFundedWei !== approved.maxFundedWei ||
    gas.maxGasPriceWei !== approved.maxGasPriceWei ||
    gas.maxGasPerTransaction !== approved.maxGasPerTransaction ||
    gas.readinessMarginTransactions !== approved.readinessMarginTransactions
  ) {
    throw new StartupError("mainnet_bundle_mismatch");
  }
  return Number(origin.port);
}

/* ── 手数料の口（P-T9b。P-T0 (5) の手段）: Base の GasPriceOracle と L1Block を、送る側の transport で読む ── */

/** OP Stack の予約のアドレス（GasPriceOracle・L1Block）。 */
export const MAINNET_GAS_PRICE_ORACLE = "0x420000000000000000000000000000000000000F";
export const MAINNET_L1_BLOCK = "0x4200000000000000000000000000000000000015";

const FEE_SELECTORS = Object.freeze({
  isEcotone: toFunctionSelector("isEcotone()"),
  isFjord: toFunctionSelector("isFjord()"),
  isIsthmus: toFunctionSelector("isIsthmus()"),
  isJovian: toFunctionSelector("isJovian()"),
  getL1FeeUpperBound: toFunctionSelector("getL1FeeUpperBound(uint256)"),
  operatorFeeScalar: toFunctionSelector("operatorFeeScalar()"),
  operatorFeeConstant: toFunctionSelector("operatorFeeConstant()"),
});

/** 1 語（32 バイト）の答えを uint として読む（`bits` を超える値・形の違いは投げる）。 */
function uintWordOf(answer: unknown, bits: number): bigint {
  if (typeof answer !== "string" || !WORD.test(answer)) throw new Error("fee oracle answer malformed");
  const value = BigInt(answer);
  if (value >= 1n << BigInt(bits)) throw new Error("fee oracle answer out of range");
  return value;
}

function boolWordOf(answer: unknown): boolean {
  const value = uintWordOf(answer, 256);
  if (value !== 0n && value !== 1n) throw new Error("fee oracle answer is not a bool");
  return value === 1n;
}

/**
 * 手数料の形を読む（GasPriceOracle の 4 つの版の旗と、L1Block の運用者の手数料の係数 2 つ）。`block` は起動時は確かめた頭の hash、
 * 送る前・準備はその判定のために読んで新しさを確かめた頭の hash（どちらも `{ blockHash }`。`"latest"` では読まない）。
 * どれかが読めない・形が違えば投げる（呼ぶ側は「確かめられない」として送らない）。
 */
async function readFeeForm(call: (to: string, data: string, block: unknown) => Promise<unknown>, block: unknown): Promise<MainnetFeeForm> {
  const oracle = MAINNET_GAS_PRICE_ORACLE.toLowerCase();
  const l1Block = MAINNET_L1_BLOCK.toLowerCase();
  // 6 つを同時に読む（P-T13b の 2b）。どれも同じ block の hash に固定した読み取りなので、順に待つ必要が無い。出す順は決まったまま（下の並びの順）で、
  // 同時に出る要求はこの 6 つだけ。**出した読み取りが全て終わるまで待つ**（1 つが先に落ちても、残りを置き去りにして返らない:
  // 呼ぶ側の期限と、停止の時の数え方は、この 1 つの読み取りが覆う）。1 つでも読めない・形が違えば、全体を投げる（それぞれの検査は今までと同じ）。
  const settled = await Promise.allSettled([
    call(oracle, FEE_SELECTORS.isEcotone, block),
    call(oracle, FEE_SELECTORS.isFjord, block),
    call(oracle, FEE_SELECTORS.isIsthmus, block),
    call(oracle, FEE_SELECTORS.isJovian, block),
    call(l1Block, FEE_SELECTORS.operatorFeeScalar, block),
    call(l1Block, FEE_SELECTORS.operatorFeeConstant, block),
  ]);
  const [a, b, c, d, e, f] = settled.map((result) => {
    if (result.status === "rejected") throw new Error("fee form read failed");
    return result.value;
  });
  const ecotone = boolWordOf(a);
  const fjord = boolWordOf(b);
  const isthmus = boolWordOf(c);
  const jovian = boolWordOf(d);
  const operatorFeeScalar = uintWordOf(e, 32);
  const operatorFeeConstant = uintWordOf(f, 64);
  return Object.freeze({ ecotone, fjord, isthmus, jovian, operatorFeeScalar, operatorFeeConstant });
}

/**
 * 送る側の transport の上の手数料の口（核の `MainnetGasReads`）。起動時に確かめた形を `startForm` に持つ。
 * 1 つの判定ごとに頭を 1 度読み（`eth_getBlockByNumber` の `latest`）、時刻が今から `MAINNET_HEAD_MAX_SKEW_SECONDS` 以内であることを
 * 確かめてから（止まった node は速く答えても通さない）、形と L1 の上限の口をその頭の hash に固定して読む（P-T9a の起動の確かめと同じ形）。
 * 頭が読めない・古い → reject（核は `head_unverified`）。形・上限の口が読めない → その欄を欠けたまま返す（核が断る）。
 * 呼び出しは 1 つずつの JSON-RPC（batch にしない。`preflightCall` と同じ期限と形の検査）。
 */
function mainnetGasReadsOf(
  transport: EvidenceRpcTransport,
  startForm: MainnetFeeForm,
  clock: Clock,
  baseline: { readonly head: CheckedHead; readonly signer: string; readonly declaredWei: bigint | undefined },
): MainnetGasReads {
  let id = 1_000;
  const call = (method: PreflightMethod, params: readonly unknown[]): Promise<unknown> => preflightCall(transport, (id += 1), method, params);
  const ethCall = (to: string, data: string, block: unknown): Promise<unknown> => call("eth_call", [{ to, data }, block]);
  return Object.freeze({
    startForm,
    // 最初の起動の基準（Codex R2 should-fix (a)）: 申告が要る。起動の確かめで確かめた頭に固定して残高と nonce を読み、nonce 0（使っていない署名者）で、
    // 残高が申告と同じ時だけ返す。読めなければ `gas_balance_unavailable`。
    firstStartBalance: async () => {
      if (baseline.declaredWei === undefined) throw new StartupError("initial_funding_undeclared");
      const at = { blockHash: baseline.head.hash };
      let balance: bigint | undefined;
      let nonce: bigint | undefined;
      try {
        balance = bigQuantityOf(await call("eth_getBalance", [baseline.signer.toLowerCase(), at]));
        nonce = bigQuantityOf(await call("eth_getTransactionCount", [baseline.signer.toLowerCase(), at]));
      } catch {
        throw new StartupError("gas_balance_unavailable");
      }
      if (balance === undefined || nonce === undefined) throw new StartupError("gas_balance_unavailable");
      if (nonce !== 0n) throw new StartupError("signer_not_fresh");
      if (balance !== baseline.declaredWei) throw new StartupError("initial_funding_mismatch");
      return balance;
    },
    snapshot: async (txBytes: bigint) => {
      if (txBytes <= 0n || txBytes >= 1n << 64n) throw new Error("bad tx size");
      const head = headOf(await call("eth_getBlockByNumber", ["latest", false]));
      checkFresh(head, clock);
      const at = { blockHash: head.hash };
      // 形の 6 つと L1 の上限の口の 7 つを、同じ頭の hash に固定して同時に読む（P-T13b の 2b。頭を読んで確かめた後）。読めない欄は欠けたまま返す。
      const data = `${FEE_SELECTORS.getL1FeeUpperBound}${txBytes.toString(16).padStart(64, "0")}`;
      const [form, l1UpperBoundWei] = await Promise.all([
        readFeeForm(ethCall, at).catch(() => undefined),
        ethCall(MAINNET_GAS_PRICE_ORACLE.toLowerCase(), data, at)
          .then((answer) => uintWordOf(answer, 256))
          .catch(() => undefined),
      ]);
      // 頭の時刻も返す: 核が送る口の直前にもう一度古さを確かめる（読み取りに時間がかかっても: Codex R5 should-fix (a)）。
      return { form, l1UpperBoundWei, headTimestampSeconds: head.timestamp };
    },
  });
}

/**
 * 起動時の手数料の形（確かめた頭の block の hash に固定）。Jovian でない・運用者の手数料が 0 でなければ `l1_fee_form_unverified`、読めなければ `l1_fee_form_unavailable`
 * （P-T0 (5): 上限の前提は Jovian で測った。運用者の手数料は receipt に額が載らないので 0 でなければ送らない）。
 */
async function startFeeFormOf(transport: EvidenceRpcTransport, head: CheckedHead): Promise<MainnetFeeForm> {
  let id = 200;
  const call = (to: string, data: string, block: unknown): Promise<unknown> => preflightCall(transport, (id += 1), "eth_call", [{ to, data }, block]);
  let form: MainnetFeeForm;
  try {
    form = await readFeeForm(call, { blockHash: head.hash });
  } catch {
    // 読めない・形の違う答え（期限・失敗・語でない・真偽でない）は一時の `l1_fee_form_unavailable`（P-T11）。読めて受けない形だけが下の恒久の理由。
    throw new StartupError("l1_fee_form_unavailable");
  }
  if (!isAcceptedFeeForm(form) || form.operatorFeeScalar !== 0n || form.operatorFeeConstant !== 0n) throw new StartupError("l1_fee_form_unverified");
  return form;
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

type PreflightMethod = "eth_chainId" | "eth_getBlockByNumber" | "eth_getStorageAt" | "eth_call" | "eth_getBalance" | "eth_getTransactionCount";
const PREFLIGHT_METHODS: ReadonlySet<string> = new Set<PreflightMethod>(["eth_chainId", "eth_getBlockByNumber", "eth_getStorageAt", "eth_call", "eth_getBalance", "eth_getTransactionCount"]);

/** JSON-RPC の数量（uint256 の桁まで）。形が違えば `undefined`。 */
function bigQuantityOf(value: unknown): bigint | undefined {
  return typeof value === "string" && /^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(value) ? BigInt(value) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 1 つの JSON-RPC（batch にしない）。失敗・時間切れ・形の違い・error の応答は全て `preflight_rpc_unavailable`（中身は使わない）。 */
async function preflightCall(
  transport: EvidenceRpcTransport,
  id: number,
  method: PreflightMethod,
  params: readonly unknown[],
  /** 送った読み取りそのもの（期限の後に返る答えも。取り消しを無視する transport がある: Codex R8）。答えの result、読めなければ reject。 */
  onSent?: (answer: Promise<unknown>) => void,
): Promise<unknown> {
  if (!PREFLIGHT_METHODS.has(method)) throw new StartupError("preflight_rpc_unavailable");
  const controller = new AbortController();
  let cancel: ReturnType<typeof setTimeout> | undefined;
  try {
    const sent = transport.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }), controller.signal);
    onSent?.(sent.then((late) => rpcResultOf(late, id)));
    const text = await Promise.race([
      sent,
      new Promise<never>((_, reject) => {
        cancel = setTimeout(() => {
          controller.abort();
          reject(new Error("timeout"));
        }, MAINNET_PREFLIGHT_RPC_MS);
        cancel.unref?.();
      }),
    ]);
    return rpcResultOf(text, id);
  } catch {
    throw new StartupError("preflight_rpc_unavailable");
  } finally {
    if (cancel !== undefined) clearTimeout(cancel);
  }
}

/** 読み取りが全て終わるのを上限まで待つ（実時間）。終わればその答え、上限で `undefined`。読み取りは reject しない前提（`undefined` で返す）。 */
async function settledWithin<T>(reads: ReadonlyArray<Promise<T>>, timeoutMs: number): Promise<T[] | undefined> {
  if (reads.length === 0) return [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.all(reads),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** JSON-RPC の答えの result（形の違い・error の応答は例外）。 */
function rpcResultOf(text: string, id: number): unknown {
  const parsed = JSON.parse(text) as unknown;
  if (!isRecord(parsed) || parsed["jsonrpc"] !== "2.0" || parsed["id"] !== id || Object.hasOwn(parsed, "error") || !Object.hasOwn(parsed, "result")) throw new Error("bad answer");
  return parsed["result"];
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
  // 答えの形が違う（1 語でない）は読めない（一時の `preflight_rpc_unavailable`）。読めて承認した値と違う時だけ、確かめた違いの理由（P-T11）。
  const implementation = await call("eth_getStorageAt", [proxy, LEGACY_IMPLEMENTATION_SLOT, at]);
  if (typeof implementation !== "string" || !WORD.test(implementation)) throw new StartupError("preflight_rpc_unavailable");
  const word = implementation.toLowerCase();
  if (word.slice(2, 26) !== "0".repeat(24) || `0x${word.slice(26)}` !== shape.usdc.expectedImplementation.toLowerCase()) throw new StartupError("preflight_implementation");
  const eip1967 = await call("eth_getStorageAt", [proxy, EIP1967_IMPLEMENTATION_SLOT, at]);
  if (typeof eip1967 !== "string" || !WORD.test(eip1967)) throw new StartupError("preflight_rpc_unavailable");
  if (eip1967.toLowerCase() !== ZERO_WORD) throw new StartupError("preflight_proxy");
  const separator = await call("eth_call", [{ to: proxy, data: DOMAIN_SEPARATOR_SELECTOR }, at]);
  const expected = domainSeparator({
    domain: { name: shape.usdc.domain.name, version: shape.usdc.domain.version, chainId: shape.chainId, verifyingContract: shape.usdc.asset as Hex },
  }).toLowerCase();
  if (typeof separator !== "string" || !WORD.test(separator)) throw new StartupError("preflight_rpc_unavailable");
  if (separator.toLowerCase() !== expected) throw new StartupError("preflight_domain");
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
/** 印と控え（P-T9c）: 2 つ揃った時だけ（片方だけは起動しない）。配置の id は 32 桁の小文字の hex。 */
function mainnetRecordsOf(options: { readonly deploymentId?: string; readonly copy?: FacilitatorCopy }): { readonly deploymentId: string; readonly copy: FacilitatorCopy } | undefined {
  if (options.deploymentId === undefined && options.copy === undefined) return undefined;
  if (options.deploymentId === undefined || options.copy === undefined) throw new StartupError("mainnet_records_incomplete");
  if (!MAINNET_DEPLOYMENT_ID_PATTERN.test(options.deploymentId)) throw new StartupError("deployment_id_invalid");
  return { deploymentId: options.deploymentId, copy: options.copy };
}

/**
 * 送る口の I/O（P-T9c。設計 §5.2「送信」、P-T0 (6)）: 1 回の JSON-RPC だけ（batch にしない・再試行しない・送信を取り消さない）。
 * 署名は手元（RPC 0 回）。答えの形は核が確かめる。期限は核が掛ける（期限の後の答えも核が latch して記録する）。
 */
function mainnetSendOf(transport: EvidenceRpcTransport, key: Hex, signer: string): MainnetSendIo {
  const account = privateKeyToAccount(key);
  const signerLc = signer.toLowerCase();
  let id = 50_000;
  const rpc = async (method: SendMethod, params: readonly unknown[]): Promise<unknown> => {
    const own = (id += 1);
    return rpcResultOf(await transport.send(JSON.stringify({ jsonrpc: "2.0", id: own, method, params }), new AbortController().signal), own);
  };
  return Object.freeze({
    signerNonce: async () => ({ latest: await rpc("eth_getTransactionCount", [signerLc, "latest"]), pending: await rpc("eth_getTransactionCount", [signerLc, "pending"]) }),
    sign: (tx: MainnetUnsignedTx) =>
      account.signTransaction({ type: "eip1559", chainId: tx.chainId, nonce: Number(tx.nonce), to: tx.to, data: tx.data, gas: tx.gas, maxFeePerGas: tx.maxFeePerGas, maxPriorityFeePerGas: tx.maxPriorityFeePerGas, value: 0n }),
    broadcast: (raw: Hex) => rpc("eth_sendRawTransaction", [raw]),
    receipt: (hash: Hex) => rpc("eth_getTransactionReceipt", [hash]),
    blockAt: async (number: bigint) => blockOf(await rpc("eth_getBlockByNumber", [`0x${number.toString(16)}`, false]), number),
    finalizedBlock: async () => blockOf(await rpc("eth_getBlockByNumber", ["finalized", false]), "finalized"),
  });
}

type SendMethod = "eth_getTransactionCount" | "eth_sendRawTransaction" | "eth_getTransactionReceipt" | "eth_getBlockByNumber";

/** 形の違う block の答えの印（核の読み方が食い違いと読む。値として読める形にしない）。 */
const MALFORMED_BLOCK_ANSWER = Object.freeze({ malformedBlockAnswer: true });

/**
 * block の答えの 1 つの読み方（P-T9c Codex 6・7）: 欄を取り出す前に block の全体を確かめる。答えが無い（`null`）→ `null`（核は「読めない」と
 * 読む）。番号・hash・親の hash・時刻の形が違う、番号で頼んだのに番号が違う → 形の違う印（核は「食い違い」と読む。無い答えとまぜない）。
 * 通れば 4 つの欄を落とさずに返す（hash は小文字。親の hash と時刻は核が比べる: Codex 7）。
 * 答えにあれば、取引の一覧（hash だけ: 取引の中身は頼まない）・`baseFeePerGas`・`gasUsed` も形を確かめて返す（Codex 12: 核が receipt と
 * 比べる）。あって形が違えば形の違う印。無ければ返さない（核は比べない）。
 */
function blockOf(
  answer: unknown,
  requested: bigint | "finalized",
): { readonly number: string; readonly hash: string; readonly parentHash: string; readonly timestamp: string; readonly transactions?: readonly string[]; readonly baseFeePerGas?: string; readonly gasUsed?: string } | null | typeof MALFORMED_BLOCK_ANSWER {
  if (answer === null || answer === undefined) return null;
  if (!isRecord(answer)) return MALFORMED_BLOCK_ANSWER;
  const { number, hash, parentHash, timestamp, transactions, baseFeePerGas, gasUsed } = answer;
  if (typeof number !== "string" || !QUANTITY.test(number) || typeof timestamp !== "string" || !QUANTITY.test(timestamp)) return MALFORMED_BLOCK_ANSWER;
  if (typeof hash !== "string" || !WORD.test(hash) || typeof parentHash !== "string" || !WORD.test(parentHash)) return MALFORMED_BLOCK_ANSWER;
  if (requested !== "finalized" && BigInt(number) !== requested) return MALFORMED_BLOCK_ANSWER;
  if (transactions !== undefined && (!Array.isArray(transactions) || !transactions.every((t) => typeof t === "string" && WORD.test(t)))) return MALFORMED_BLOCK_ANSWER;
  for (const q of [baseFeePerGas, gasUsed]) if (q !== undefined && (typeof q !== "string" || !QUANTITY.test(q))) return MALFORMED_BLOCK_ANSWER;
  return {
    number,
    hash: hash.toLowerCase(),
    parentHash: parentHash.toLowerCase(),
    timestamp,
    ...(transactions === undefined ? {} : { transactions: (transactions as string[]).map((t) => t.toLowerCase()) }),
    ...(baseFeePerGas === undefined ? {} : { baseFeePerGas: baseFeePerGas as string }),
    ...(gasUsed === undefined ? {} : { gasUsed: gasUsed as string }),
  };
}

export async function createMainnetFacilitatorForTest(options: MainnetFacilitatorEntryOptions): Promise<CreatedMainnetFacilitator> {
  // 本番の組（Base mainnet）だけ。この関数に組を選ぶ引数は無い。
  return createMainnetFacilitatorOn(options, PRODUCTION_KNOWN_CORE_FRAME);
}

/** 本番の入口の拒否（P-T13b の 7）: 束が本番の束そのものでない・試験のための差し替えがある。 */
export type ProductionMainnetEntryRefusal = "not_production_bundle" | "test_override";

/**
 * 本番の入口の引数の確かめ（実行時の守り。P-T13b の 7）: 束が**本番の束そのもの**（`PRODUCTION_DEPLOYMENT_CONSTANTS`。同じ object。中身が同じ写しも
 * 拒む）で、差し替えの欄が 1 つも無いこと。env を 1 つも読まない。
 *
 * 差し替えに数える欄（**欄があるかだけ**を見る。値は読まない = getter を呼ばない。自分の欄・継いだ欄・数えられない欄のどれでも）:
 * 名前が `ForTest` で終わる欄と、chain の読み取り・時計を外から決める欄（`PRODUCTION_ENTRY_INJECTION_FIELDS`: `transportOf`・`chainIoOf`・`clock`・
 * `timer`）。本番の入口は、これらを自分の中で作る（P-T13d）。journal・lock・控え・log は、本番の起動側が作って渡す依存で、差し替えに数えない。
 *
 * 前提（守りの及ぶ範囲）: 渡される object は、起動側のコードが作った普通の object。`Proxy`（欄の一覧を偽れる）と、`Object.prototype` そのものに
 * 足された欄は見つからない（同じプロセスの中のコードを信じる境）。束の欄 `constants` だけは、自分の値の欄であることを確かめてから値を読む
 * （getter・継いだ欄なら、呼ばずに拒む）。
 */
export function productionMainnetEntryRefusalOf(options: object): ProductionMainnetEntryRefusal | undefined {
  // 差し替えの欄を先に見る（値を 1 つも読まない）。
  for (let o: object | null = options; o !== null && o !== Object.prototype; o = Object.getPrototypeOf(o) as object | null) {
    if (Object.getOwnPropertyNames(o).some((name) => name.endsWith("ForTest") || PRODUCTION_ENTRY_INJECTION_FIELDS.includes(name))) return "test_override";
  }
  // 束は、自分の値の欄で、本番の束そのもの（同じ object）。
  const constants = Object.getOwnPropertyDescriptor(options, "constants");
  if (constants === undefined || !("value" in constants) || constants.value !== PRODUCTION_DEPLOYMENT_CONSTANTS) return "not_production_bundle";
  return undefined;
}

/** 本番の入口が外から受けない欄（chain の読み取りと時計。`…ForTest` の欄は名前で数える）。 */
export const PRODUCTION_ENTRY_INJECTION_FIELDS: readonly string[] = Object.freeze(["transportOf", "chainIoOf", "clock", "timer"]);

/** 本番の入口が渡してよい引数（型の守り）: chain の読み取り・時計・試験の欄を持たない。 */
export type ProductionMainnetFacilitatorOptions = { readonly [K in keyof MainnetFacilitatorEntryOptions as K extends `${string}ForTest` | "transportOf" | "chainIoOf" | "clock" | "timer" ? never : K]: MainnetFacilitatorEntryOptions[K] };

/**
 * **本番の入口が使う組み立て**（P-T13b の 7。P-T13c では、本番の入口はまだ無い: つなぐのは P-T13d）。組は本番の組だけ（選ぶ引数は無い。枠を渡す
 * 中継 `createMainnetFacilitatorWithCoreFrame` は通らない）。鍵・token・RPC の値を読む前に、引数を確かめる（`productionMainnetEntryRefusalOf`）。
 * **P-T13c では、確かめの後も、いつも `FACILITATOR_MAINNET_REFUSAL` で止まる**（何も作らない。本番の拒否は残したまま）。本物の chain の読み取り
 * （transport と読み取り）をこの関数の中で作り、組み立てにつなぐのは P-T13d（本番の拒否を外す段。オーナーの承認）。chain の読み取りを引数で
 * 受ける形にはしない（`ProductionMainnetFacilitatorOptions` と、実行時の `productionMainnetEntryRefusalOf`）。
 */
export async function createProductionMainnetFacilitator(options: ProductionMainnetFacilitatorOptions): Promise<never> {
  const refusal = productionMainnetEntryRefusalOf(options);
  // 理由は、起動の理由の閉じた一覧の語（恒久。起動側は立て直さない）。
  if (refusal !== undefined) throw new StartupError(refusal === "not_production_bundle" ? "mainnet_bundle_mismatch" : "mainnet_test_override");
  throw new StartupError(FACILITATOR_MAINNET_REFUSAL);
}

/**
 * 組を受ける入口（P-T14b の b2。**`tests/` の下の試験だけの factory のための中継**）。組は核が値で確かめる（`knownCoreFrameOf`。閉じた 2 つだけ）。
 * env を 1 つも読む前に確かめる。`tools/`・`src/` のどこからも呼ばない（静的な試験で固定する）。起動の確かめ・journal・lock・送る順・復旧は
 * `createMainnetFacilitatorForTest` と同じ 1 つの実装。
 */
export async function createMainnetFacilitatorWithCoreFrame(options: MainnetFacilitatorEntryOptions, coreFrame: MainnetCoreFrame): Promise<CreatedMainnetFacilitator> {
  return createMainnetFacilitatorOn(options, knownCoreFrameOf(coreFrame));
}

async function createMainnetFacilitatorOn(options: MainnetFacilitatorEntryOptions, known: KnownCoreFrame): Promise<CreatedMainnetFacilitator> {
  const shape = options.constants.mainnetShape;
  if (shape === undefined) throw new StartupError(FACILITATOR_MAINNET_REFUSAL);
  const port = bundlePortOf(shape, known);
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
  // 手数料の形（P-T0 (5)）: 確かめた頭に固定して読み、Jovian・運用者の手数料 0 でなければ起動しない。以後の送る前の読み取りはこの形と比べる。
  const startForm = await startFeeFormOf(transport, checkedHead);
  let reads: MainnetChainReads;
  try {
    reads = options.chainIoOf({ network: shape.network, transport, signer });
  } catch {
    throw new StartupError("chain_io_unavailable");
  }
  let attempts = 0;
  const arrivals: MainnetSendAttempt[] = [];
  const records = mainnetRecordsOf(options);
  const io: ChainIo = {
    // 送る口（P-T9c）: 印と控えを渡した時だけ。鍵はこの閉包の中だけにある。
    ...(records === undefined ? {} : { mainnetSend: mainnetSendOf(transport, config.key, signer) }),
    // 送信の spy（核が閉じた送る口に着いた試み。送らない）。
    mainnetSeamObserver: (attempt) => {
      arrivals.push(attempt);
    },
    mainnetGas: mainnetGasReadsOf(transport, startForm, clock, { head: checkedHead, signer, declaredWei: options.initialFundedWei }),
    reader: reads.reader,
    verify: reads.verify,
    maxLogRange: reads.maxLogRange,
    // 核の mainnet の形は、値段・gas・累計の上限を自分の方針（承認した値。束の値は `bundlePortOf` が同じと確かめた）から取る。ここの値は使わない。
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
  const coreOptions: EvmFacilitatorOptions = {
    networks: [shape.network],
    chains: new Map([[shape.network, io]]),
    journal: options.journal,
    payToAllowlist: [config.payTo],
    clock,
    ...(options.timer === undefined ? {} : { timer: options.timer, backgroundTimer: options.timer }),
    ...(options.log === undefined ? {} : { log: options.log }),
    frame: { kind: "mainnet", ready: readiness },
    ...(records === undefined ? {} : { mainnetRecords: records }),
  };
  // 本番の組は今までどおり `createEvmFacilitator`（組を渡さない）。組を渡すのは、本番でない組（`tests/` の factory から来た時）だけ。
  const facilitator = known.production ? createEvmFacilitator(coreOptions) : createEvmFacilitatorWithCoreFrame(coreOptions, known.frame);
  // journal の lock（停止中の道具と同じ lock）: journal を読む前に取り、閉じるまで持つ。持っている間、上限・入れた額の道具は断られる
  // （停止中だけ: Codex R1 #4）。取れなければ起動しない（もう 1 つの facilitator か道具が動いている）。
  let lock: FacilitatorLock;
  try {
    lock = options.lock();
  } catch (error) {
    throw error instanceof StartupError ? error : new StartupError("lock_unavailable");
  }
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    lock.release();
  };
  try {
    try {
      // 核の起動: journal の読み込み、遷移と費用の検査、入れた額（最初の起動は残高を `gas_cap_init.fundedWei` に書く）と勘定の範囲の検査（設計 §7.3）。
      await facilitator.start();
    } catch (error) {
      throw error instanceof StartupError ? error : new StartupError("journal_unavailable");
    }
    // journal を読んだ後、listen の前に確かめ直す（確かめた頭がまだ正規で、最新の頭が新しいこと）。
    await recheckMainnetHead(transport, checkedHead, clock);
  } catch (error) {
    // 起動の失敗（期限を含む）: 核を閉じ、起動の読み取りとそれが書き始めた保留の行が終わるのを待ってから lock を放す
    // （期限の後に返った残高も、保留の行として lock の内で書く: Codex R7 #1）。期限の内に終わらなければ lock を持ったまま失敗する。
    facilitator.drain.close();
    if (!(await facilitator.drain.idle(DRAIN_TIMEOUT_MS))) throw new StartupError("shutdown_incomplete: work still outstanding, the journal lock is kept");
    release();
    throw error;
  }
  // 確かめを通った後にだけ、1 回の listen を短い間だけ許す。listen はその中で、bind の直前にもう一度確かめ直す（`listenMainnetFacilitator`）。
  LISTEN_GRANTOR.grant(facilitator, { clock, validMs: MAINNET_LISTEN_GRANT_MS, recheck: () => recheckMainnetHead(transport, checkedHead, clock) });
  const { token, readinessToken } = config;
  /** 始めた listen（bind の途中を含む）。閉じる手順は全ての終わりを待ち、bind できた listener を閉じてから lock を放す（Codex R3 should-fix (a)）。 */
  const binds: Array<ReturnType<typeof listenMainnetFacilitator>> = [];
  let shutdown: Promise<void> | undefined;
  /**
   * 戻らない停止（Codex R2 #3）。lock を放すのはこの手順だけで、順は決まっている:
   * 1. 受けるのをやめる（listen の許可を取り消し、listener を閉じ、核の drain を閉じて新しい要求を 503 で断る）
   * 2. 処理中の要求と、その後の続き（journal の書き込み）が終わるのを待つ
   * 3. 核を使えなくする（drain は閉じたまま、listen の許可は無い）
   * 4. lock を放す
   * 処理中の仕事が期限の内に終わらなければ lock を持ったまま失敗する（道具はまだ書けない）。何度呼んでも同じ 1 つの手順。
   */
  const close = (): Promise<void> => {
    shutdown ??= (async () => {
      LISTEN_GRANTOR.revoke(facilitator);
      facilitator.drain.close();
      for (const bind of binds) {
        const bound = await bind.catch(() => undefined);
        if (bound !== undefined) await bound.listener.close();
      }
      const idle = await facilitator.drain.idle(DRAIN_TIMEOUT_MS);
      if (!idle) throw new StartupError("shutdown_incomplete: work still outstanding, the journal lock is kept");
      LISTEN_GRANTOR.revoke(facilitator);
      release();
    })();
    return shutdown;
  };
  return {
    facilitator,
    guard: { token, readinessToken, port: () => port },
    network: shape.network,
    signer,
    sendSeamAttempts: () => attempts,
    sendSeamArrivals: () => [...arrivals],
    close,
    listen: async (listenPort) => {
      // 閉じた後は listen しない（許可も取り消し済み）。2 回目の listen は核が断る（許可は 1 回だけ）。
      if (shutdown !== undefined) throw new StartupError("listen_refused: the facilitator is closed");
      const bind = listenMainnetFacilitator(facilitator, token, listenPort, MAINNET_BIND, readinessToken);
      binds.push(bind);
      const bound = await bind;
      // bind の途中で閉じ始めた: この listener は閉じる手順が閉じる（lock はその後で放す）。
      if (shutdown !== undefined) throw new StartupError("listen_refused: the facilitator is closed");
      return bound;
    },
  };
}

/* ── 停止中の上限の引き上げ（P-T9b。設計 §7.3「累計の上限を上げるのは停止中の道具だけ」） ── */

export const MAINNET_RAISE_CAP_USAGE = "usage: raise-cap [--add-wei <positive wei>] [--add-funded-wei <positive wei>] [--add-loss-wei <positive wei>] --reason <text>";

/** 上限の引き上げの差し替え（試験）。lock は facilitator と同じ lock（取れない = facilitator が動いている）。 */
export interface MainnetRaiseCapDeps {
  readonly constants: DeploymentConstants;
  /** facilitator と同じ env（署名者は鍵から求め、journal の初期の行の署名者と比べる: Codex R3 #3）。 */
  readonly env: Readonly<Record<string, string | undefined>>;
  /** 入れた額・損失の記録だけが使う: 起動と同じ確かめ（`preflightMainnet`）を通った新しい頭に固定して、署名者の今の残高を読む（Codex R6 A）。 */
  readonly transportOf?: (rpcUrl: string) => EvidenceRpcTransport;
  readonly journal: FacilitatorJournal;
  readonly lock: () => FacilitatorLock;
  readonly clock?: Clock;
  readonly out: CliOutput;
  /** 期限を過ぎた残高の読み取りを lock の内で待つ上限（既定 `DRAIN_TIMEOUT_MS`。試験だけが短くする）。 */
  readonly lateReadWaitMsForTest?: number;
  /** 印のある journal の控えと配置の id（P-T9c）。印のある journal は控えが無ければ書かない。 */
  readonly copy?: FacilitatorCopy;
  readonly deploymentId?: string;
  /** 印のある journal と合う控えだけを受ける（コマンドの入口は常に true。試験の入口の既定は印の無い journal も受ける）。 */
  readonly requireMarkedJournal?: boolean;
}

const POSITIVE_WEI_TEXT = /^[1-9][0-9]{0,77}$/;

const RAISE_CAP_AMOUNT_FLAGS = ["--add-wei", "--add-funded-wei", "--add-loss-wei"] as const;

/**
 * 引数（順不同、どれも 1 回まで）: `--reason` は必須。額は `--add-wei`（上限）・`--add-funded-wei`（記録の外で入った入金を、入れた額として記録）・
 * `--add-loss-wei`（記録の外の出金・損失を、使った分として記録）のうち 1 つ以上で、どれも正。network は束の network だけ（選ばせない）。
 * 違えば `MAINNET_RAISE_CAP_USAGE`。
 */
function mainnetRaiseCapArgsOf(args: readonly string[]): { readonly addWei: bigint; readonly addFundedWei: bigint; readonly lossWei: bigint; readonly reason: string } {
  const usage = (): never => {
    throw new StartupError(MAINNET_RAISE_CAP_USAGE);
  };
  const seen = new Map<string, string>();
  for (let i = 0; i < args.length; ) {
    const flag = args[i] as string;
    if ((flag !== "--reason" && !(RAISE_CAP_AMOUNT_FLAGS as readonly string[]).includes(flag)) || seen.has(flag) || i + 1 >= args.length) usage();
    seen.set(flag, args[i + 1] as string);
    i += 2;
  }
  const amounts = RAISE_CAP_AMOUNT_FLAGS.map((flag) => {
    const text = seen.get(flag);
    if (text === undefined) return 0n;
    if (!POSITIVE_WEI_TEXT.test(text) || BigInt(text) >= 1n << 256n) return usage();
    return BigInt(text);
  });
  if (amounts.every((wei) => wei === 0n)) usage();
  const reason = seen.get("--reason");
  if (!isValidReason(reason) || reason.length > MAX_REASON_LENGTH) return usage();
  return { addWei: amounts[0]!, addFundedWei: amounts[1]!, lossWei: amounts[2]!, reason };
}

/**
 * 停止中の道具の残高の読み取り（保留の無い時の、入れた額・損失の記録だけ）: 起動と同じ確かめ（chain id・新しい頭・USDC の実装と domain）を通った頭の hash に固定して、
 * 署名者の残高を読む。transport が無い・読めない・形が違えば `gas_balance_unavailable`（確かめの失敗はその固定の理由）。
 */
async function pinnedSignerBalanceOf(
  deps: MainnetRaiseCapDeps,
  config: MainnetEnv,
  shape: MainnetShapeConstants,
  signer: string,
  clock: Clock,
  /** 送った残高の読み取りの答え（期限の後も。読めなければ `undefined`）。呼ぶ側は lock を放す前に全てを待つ（Codex R8）。 */
  onBalanceRead: (answer: Promise<bigint | undefined>) => void,
): Promise<bigint> {
  if (deps.transportOf === undefined) throw new StartupError("gas_balance_unavailable");
  let transport: EvidenceRpcTransport;
  try {
    transport = deps.transportOf(config.rpcUrl);
  } catch {
    throw new StartupError("rpc_transport_unavailable");
  }
  const head = await preflightMainnet(transport, shape, clock);
  let balance: bigint | undefined;
  try {
    const onSent = (answer: Promise<unknown>): void =>
      onBalanceRead(
        answer.then(
          (result) => bigQuantityOf(result),
          () => undefined,
        ),
      );
    balance = bigQuantityOf(await preflightCall(transport, 900, "eth_getBalance", [signer, { blockHash: head.hash }], onSent));
  } catch {
    throw new StartupError("gas_balance_unavailable");
  }
  if (balance === undefined) throw new StartupError("gas_balance_unavailable");
  return balance;
}

/**
 * 停止中の上限の引き上げ（試験の入口。本番の CLI は P-T12 の束と一緒に）。順:
 * 本番の束の拒否 → 引数 → lock（facilitator と同じ。取れなければ動いているとして断る）→ journal を読み、testnet と mainnet の両方の検査
 * → 束の network の `gas_cap_init` が要る → 理由つきの `gas_cap_raise` を 1 行足す（journal の `append` は fsync まで待つ）→ lock を放す。
 * 動いている核に上限を上げる口は無い（上げた上限は次の起動で journal から読む）。入れた額の枠（束の値）は上げない。失敗は固定の文言で 1。
 */
export async function runMainnetRaiseCapForTest(args: readonly string[], deps: MainnetRaiseCapDeps): Promise<number> {
  try {
    const bundleShape = deps.constants.mainnetShape;
    if (bundleShape === undefined) throw new StartupError(FACILITATOR_MAINNET_REFUSAL);
    const shape: MainnetShapeConstants = bundleShape;
    bundlePortOf(shape);
    const parsed = mainnetRaiseCapArgsOf(args);
    // 署名者は facilitator と同じ env の鍵から求める（RPC の前）。
    const config = mainnetEnvOf(deps.env, shape.network);
    const signer = signerOf(config).toLowerCase();
    let lock: FacilitatorLock;
    try {
      lock = deps.lock();
    } catch (error) {
      throw error instanceof StartupError ? error : new StartupError("lock_unavailable");
    }
    /** この道具が送った残高の読み取り（期限の後に返る答えも）。lock を放す前に全てを待つ（Codex R8）。 */
    const balanceReads: Array<Promise<bigint | undefined>> = [];
    const onBalanceRead = (answer: Promise<bigint | undefined>): void => void balanceReads.push(answer);
    /** 本体が残高を受け取った・行を書いた（その時は期限の後の答えを使わない）。 */
    let balanceUsed = false;
    let wrote = false;
    /** 期限の後に返った残高を記録の範囲と比べ、外（か端が負）なら保留の行を書く（記録を読んだ後にだけ決まる）。 */
    let lateObservation: ((observed: bigint) => Promise<void>) | undefined;
    let outcome: { readonly code: 0 } | { readonly error: unknown };
    try {
      outcome = { code: await body() };
    } catch (error) {
      outcome = { error };
    }
    // lock を放す前: 送った残高の読み取りが全て終わるのを待つ（上限まで）。終わらなければ lock を持ったまま失敗する（process の終わりで外れる）。
    const answers = await settledWithin(balanceReads, deps.lateReadWaitMsForTest ?? DRAIN_TIMEOUT_MS);
    if (answers === undefined) {
      // lock は放さない（process の終わりで外れる）。待つ上限の後でも、process の終わりの前に返った残高は、lock を持ったまま
      // 同じ決まりで保留の行にする（続きを外さない: Codex R9）。最初に返った答えだけを使う。
      let observed = false;
      for (const read of balanceReads) {
        void read
          .then(async (late) => {
            if (late === undefined || observed || balanceUsed || wrote || lateObservation === undefined) return;
            observed = true;
            await lateObservation(late);
          })
          .catch(() => undefined);
      }
    }
    if (answers === undefined) throw new StartupError("shutdown_incomplete: a balance read is still outstanding, the journal lock is kept");
    try {
      if (!balanceUsed && !wrote && lateObservation !== undefined) {
        for (const late of answers) {
          if (late === undefined) continue;
          await lateObservation(late);
          break;
        }
      }
    } finally {
      lock.release();
    }
    if ("error" in outcome) throw outcome.error;
    return outcome.code;

    async function body(): Promise<0> {
      let records: Awaited<ReturnType<FacilitatorJournal["load"]>>;
      try {
        records = await deps.journal.load();
      } catch {
        throw new StartupError("journal_unavailable");
      }
      checkGasJournal(records);
      const state = checkMainnetGasJournal(records, shape.network);
      // 印のある journal（P-T9c）: 控えを確かめてから書き、行 → 控えの順で書く（核と同じ照合と順）。
      const marked = await toolCopyOf(records, shape, deps);
      // コマンドの入口（P-T11）は印のある journal だけ（印の無い P-T9b の形を受けるのは試験の入口だけ）。
      if (deps.requireMarkedJournal === true && marked === undefined) throw new StartupError("journal_mark_mismatch");
      const written = [...records];
      // 残高の保留の行がある journal と署名者は以後ずっと使わない: 何も読まずに断る（解く道は無い。進むには新しい署名者と journal: Codex R6 A）。
      if (state.retired) throw new StartupError("gas_balance_unexplained");
      let cap: bigint | undefined;
      let funded = 0n;
      let initSigner: string | undefined;
      for (const r of records) {
        if (r.type === "gas_cap_init" && r.network === shape.network) {
          cap = BigInt(r.capWei);
          funded = BigInt(r.fundedWei ?? "0");
          initSigner = r.signer;
        }
        if (r.type === "gas_cap_raise" && r.network === shape.network && cap !== undefined) {
          cap += BigInt(r.addWei);
          funded += BigInt(r.addFundedWei ?? "0");
        }
      }
      if (cap === undefined) throw new StartupError(`raise_cap_refused: the journal has no gas_cap_init for ${shape.network}`);
      // 入れた額の通算は枠（承認した値）を超えない。超える記録は書かない（枠を超えて入った分は、運用者が出してから記録する）。
      // 入れた額は署名者に結び付く: 鍵から求めた署名者が初期の行と違えば書かない（Codex R3 #3）。
      if (initSigner !== signer) throw new StartupError("gas_signer_mismatch");
      if (funded + parsed.addFundedWei > mainnetGasPolicyOf().maxFundedWei) throw new StartupError("raise_cap_refused: the funded total would exceed the funded frame");
      const clock = deps.clock ?? { now: () => Date.now() };
      const row = {
        type: "gas_cap_raise" as const,
        network: shape.network,
        signer,
        addWei: parsed.addWei.toString(),
        ...(parsed.addFundedWei === 0n ? {} : { addFundedWei: parsed.addFundedWei.toString() }),
        ...(parsed.lossWei === 0n ? {} : { lossWei: parsed.lossWei.toString() }),
        reason: parsed.reason,
        at: clock.now(),
      };
      /** 核と同じ保留の行を書く（以後この journal は使わない）。範囲は記録の今の範囲（負の端もそのまま）。 */
      const appendHold = async (observed: bigint): Promise<void> => {
        const holdRow = {
          type: "gas_cap_raise" as const,
          network: shape.network,
          signer,
          addWei: "0",
          observedBalanceWei: observed.toString(),
          expectedLowWei: state.expectedLowWei.toString(),
          expectedHighWei: state.expectedHighWei.toString(),
          reason: "balance_unexplained",
          at: clock.now(),
        };
        checkMainnetAppend(records, holdRow, shape.network);
        wrote = true;
        await toolAppend(deps.journal, written, holdRow, marked);
      };
      /** 保留の行を書いて断る。 */
      const retire = async (observed: bigint): Promise<never> => {
        await appendHold(observed);
        throw new StartupError("gas_balance_unexplained");
      };
      /** 署名者の今の残高（本体が受け取った答えは、期限の後の答えとしては使わない）。 */
      const readBalance = async (): Promise<bigint> => {
        const balance = await pinnedSignerBalanceOf(deps, config, shape, signer, clock, onBalanceRead);
        balanceUsed = true;
        return balance;
      };
      // 期限の後に返った残高（本体が受け取れず、何も書かなかった時だけ）: 範囲の外か端が負なら保留の行を書く（lock の内で: Codex R8）。
      lateObservation = async (observed: bigint): Promise<void> => {
        if (state.negative || observed < state.expectedLowWei || observed > state.expectedHighWei) await appendHold(observed);
      };
      // 範囲の端が負になった記録（保留の行が無い）は、それ自体が食い違い: 今の残高を読んで保留の行を書き、断る（Codex R7 #2 (a)）。
      if (state.negative) await retire(await readBalance());
      // 書く前に、この行を足した journal を起動と同じ検査に掛ける（署名者・枠・訂正の端・負の端。再生と同じ決まり。読み取りの前）。
      const after = checkMainnetAppend(records, row, shape.network);
      // 入れた額・損失の記録は、起動と同じ確かめを通った新しい頭に固定して読んだ署名者の今の残高で確かめる（Codex R6 A、finding 3）:
      // 記録を足した範囲の内なら書く。記録の前の範囲の外なら、核と同じ保留の行を 1 つ書いて断る（以後この journal は使わない）。
      // どちらでもない（訂正が残高と合わない）なら書かずに断る。上限だけの行は残高を読まない。
      if (parsed.addFundedWei !== 0n || parsed.lossWei !== 0n) {
        const current = await readBalance();
        if (current < after.expectedLowWei || current > after.expectedHighWei) {
          if (current < state.expectedLowWei || current > state.expectedHighWei) await retire(current);
          throw new StartupError("gas_correction_inconsistent");
        }
      }
      wrote = true;
      await toolAppend(deps.journal, written, row, marked);
      deps.out.stdout(
        `${JSON.stringify({
          event: "cap_raised",
          network: shape.network,
          addWei: parsed.addWei.toString(),
          ...(parsed.addFundedWei === 0n ? {} : { addFundedWei: parsed.addFundedWei.toString(), fundedTotalWei: (funded + parsed.addFundedWei).toString() }),
          ...(parsed.lossWei === 0n ? {} : { lossWei: parsed.lossWei.toString() }),
          effectiveCapWei: (cap + parsed.addWei).toString(),
        })}\n`,
      );
      return 0;
    }
  } catch (error) {
    deps.out.stderr(`evm-facilitator-mainnet: ${error instanceof StartupError ? error.message : "raise_cap_failed"}\n`);
    return 1;
  }
}

/**
 * 停止中の道具の印と控えの照合（P-T9c。核の起動と同じ `checkMainnetMarkAndCopy`）。印の無い journal（P-T9b の形）は控えを使わない。
 * 印のある journal は、控えと配置の id が無ければ書かない（`journal_copy_missing`）。
 */
async function toolCopyOf(
  records: readonly JournalRecord[],
  shape: MainnetShapeConstants,
  deps: { readonly copy?: FacilitatorCopy; readonly deploymentId?: string },
): Promise<{ readonly copy: FacilitatorCopy; readonly deploymentId: string } | undefined> {
  if (records.length === 0 || mainnetMarkOf(records[0]) === undefined) return undefined;
  if (deps.copy === undefined || deps.deploymentId === undefined) throw new StartupError("journal_copy_missing");
  let copy: unknown;
  try {
    copy = await deps.copy.read();
  } catch {
    throw new StartupError("journal_copy_unavailable");
  }
  checkMainnetMarkAndCopy(records, { deploymentId: deps.deploymentId, network: shape.network, asset: STAGE_A_APPROVED.usdc.asset.toLowerCase(), policy: mainnetPolicyDigestOf() }, copy);
  return { copy: deps.copy, deploymentId: deps.deploymentId };
}

/** 停止中の道具の 1 行: journal の行を同期 → 印のある journal は控えを同期（核の `append` と同じ順）。 */
async function toolAppend(journal: FacilitatorJournal, written: JournalRecord[], row: JournalRecord, marked: { readonly copy: FacilitatorCopy; readonly deploymentId: string } | undefined): Promise<void> {
  try {
    await journal.append(row);
  } catch {
    throw new StartupError("journal_unavailable");
  }
  written.push(row);
  if (marked === undefined) return;
  try {
    await marked.copy.write(mainnetCopyOf(written, marked.deploymentId)!);
  } catch {
    throw new StartupError("journal_copy_unavailable");
  }
}

/** 停止中の運用者の解決の道具の差し替え（P-T9c）。lock は facilitator と同じ lock（取れない = facilitator が動いている）。 */
export interface MainnetResolveDeps {
  readonly constants: DeploymentConstants;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly journal: FacilitatorJournal;
  readonly copy: FacilitatorCopy;
  readonly deploymentId: string;
  readonly lock: () => FacilitatorLock;
  readonly clock?: Clock;
  readonly out: CliOutput;
}

export const MAINNET_RESOLVE_USAGE = "usage: resolve --key <key> --gas-used-wei <wei> --reason <text>";

/** 引数（順不同、どれも 1 回）: `--key`・`--gas-used-wei`（確かめた実費。0 も可）・`--reason`（原因）。違えば `MAINNET_RESOLVE_USAGE`。 */
function mainnetResolveArgsOf(args: readonly string[]): { readonly key: string; readonly gasUsedWei: bigint; readonly reason: string } {
  const usage = (): never => {
    throw new StartupError(MAINNET_RESOLVE_USAGE);
  };
  const seen = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i] as string;
    if (!["--key", "--gas-used-wei", "--reason"].includes(flag) || seen.has(flag) || i + 1 >= args.length) usage();
    seen.set(flag, args[i + 1] as string);
  }
  const key = seen.get("--key");
  const gas = seen.get("--gas-used-wei");
  const reason = seen.get("--reason");
  if (key === undefined || gas === undefined || !/^(0|[1-9][0-9]{0,77})$/.test(gas) || !isValidReason(reason) || reason.length > MAX_REASON_LENGTH) return usage();
  return { key, gasUsedWei: BigInt(gas), reason };
}

/**
 * 停止中の運用者の解決（試験の入口。設計 §5.2「復旧」: 解くのは finalized の receipt か、原因を記録した控えめな運用者の解決だけ）。順:
 * 本番の束の拒否 → 引数 → 署名者（鍵から）→ lock → journal を読み、検査 → 印と控えの照合 → 鍵がちょうど未解決（意図があり、結果・運用者の解決・
 * 中止が無い）→ `resolved_by_operator`（理由・実費）を書く前の検査 → 行を同期 → 控えを同期 → lock を放す。
 * 累計は予約と実費の大きい方を数え続け（下げない）、その鍵は二度と送らない（同じ鍵の意図は中止の後だけ）。その取引の nonce も使い直さない。
 */
export async function runMainnetResolveForTest(args: readonly string[], deps: MainnetResolveDeps): Promise<number> {
  try {
    const shape = deps.constants.mainnetShape;
    if (shape === undefined) throw new StartupError(FACILITATOR_MAINNET_REFUSAL);
    bundlePortOf(shape);
    const parsed = mainnetResolveArgsOf(args);
    const config = mainnetEnvOf(deps.env, shape.network);
    const signer = signerOf(config).toLowerCase();
    let lock: FacilitatorLock;
    try {
      lock = deps.lock();
    } catch (error) {
      throw error instanceof StartupError ? error : new StartupError("lock_unavailable");
    }
    try {
      let records: readonly JournalRecord[];
      try {
        records = await deps.journal.load();
      } catch {
        throw new StartupError("journal_unavailable");
      }
      checkGasJournal(records);
      checkMainnetGasJournal(records, shape.network);
      const marked = await toolCopyOf(records, shape, deps);
      if (marked === undefined) throw new StartupError("journal_mark_mismatch");
      if (mainnetMarkOf(records[0])?.signer !== signer) throw new StartupError("gas_signer_mismatch");
      let open = false;
      for (const r of records) {
        if (r.type === "submit_intent" && r.key === parsed.key) open = true;
        else if ("key" in r && r.key === parsed.key && r.type !== "submitted") open = false;
      }
      if (!open) throw new StartupError("resolve_refused: the key is not unresolved");
      const clock = deps.clock ?? { now: () => Date.now() };
      const row: JournalRecord = { type: "resolved_by_operator", key: parsed.key, reason: parsed.reason, gasUsedWei: parsed.gasUsedWei.toString(), at: clock.now() };
      checkMainnetAppend(records, row, shape.network);
      await toolAppend(deps.journal, [...records], row, marked);
      deps.out.stdout(`${JSON.stringify({ event: "resolved_by_operator", network: shape.network, gasUsedWei: parsed.gasUsedWei.toString() })}\n`);
      return 0;
    } finally {
      lock.release();
    }
  } catch (error) {
    deps.out.stderr(`evm-facilitator-mainnet: ${error instanceof StartupError ? error.message : "resolve_failed"}\n`);
    return 1;
  }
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
  return listenCreatedMainnetFacilitator(await createMainnetFacilitatorForTest(options), options);
}

/** 組を受ける入口の listen つき（P-T14b の b2。`createMainnetFacilitatorWithCoreFrame` と同じく、`tests/` の factory のための中継）。 */
export async function startMainnetFacilitatorWithCoreFrame(
  options: MainnetFacilitatorEntryOptions & { readonly listenPortForTest?: number; readonly out?: CliOutput },
  coreFrame: MainnetCoreFrame,
): Promise<RunningMainnetFacilitator> {
  return listenCreatedMainnetFacilitator(await createMainnetFacilitatorWithCoreFrame(options, coreFrame), options);
}

async function listenCreatedMainnetFacilitator(created: CreatedMainnetFacilitator, options: { readonly listenPortForTest?: number; readonly out?: CliOutput }): Promise<RunningMainnetFacilitator> {
  const port = options.listenPortForTest ?? created.guard.port();
  let listening: Awaited<ReturnType<typeof listenMainnetFacilitator>>;
  try {
    listening = await created.listen(port);
  } catch (error) {
    await created.close();
    // listen の直前の確かめ直しの理由は固定の文のまま。ほかは `listen_failed`。
    throw error instanceof StartupError ? error : new StartupError("listen_failed");
  }
  options.out?.stdout(`${JSON.stringify({ event: "listening", host: listening.host, port: listening.port, networks: [created.network], signer: created.signer })}\n`);
  return {
    host: listening.host,
    port: listening.port,
    created,
    // 閉じるのは試験の入口の戻らない停止だけ（listener・drain・許可・lock の順は `created.close`）。
    close: () => created.close(),
  };
}

/* ── 停止中の運用者の道具のコマンドの入口（タスク P-T11。運用書 §5） ── */

export const MAINNET_TOOL_USAGE = "usage: evm-facilitator-mainnet <resolve|raise-cap> ...";

/** コマンドの入口の差し替え（試験）。束の既定は本番の束（`mainnetShape` が無いので、env を読む前に拒む）。 */
export interface MainnetToolCliDeps {
  readonly constants?: DeploymentConstants;
  /** 上限の道具の、入れた額・損失の記録の残高の読み取り。入口は既定の transport を作らない（無ければ `gas_balance_unavailable`。本番の transport は P-T13）。 */
  readonly transportOf?: (rpcUrl: string) => EvidenceRpcTransport;
  readonly clock?: Clock;
}

/** 控えのファイル（`EVM_FACILITATOR_MAINNET_CHECKPOINT`）: 読みは JSON（形は核が確かめる。無ければ `undefined`）、書きは Router と同じ置き換えの書き方。 */
function fileCopyOf(file: string): FacilitatorCopy {
  return {
    read: async () => {
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch (error) {
        if ((error as { code?: unknown }).code === "ENOENT") return undefined;
        throw error;
      }
      return JSON.parse(text) as unknown;
    },
    write: (checkpoint) => writeCheckpointDurably(nodeDurableFs, file, checkpoint),
  };
}

/**
 * 停止中の運用者の道具（`resolve`・`raise-cap`）のコマンドの入口。順: 束の拒否（本番の束は env を 1 つも読む前に `FACILITATOR_MAINNET_REFUSAL`）→
 * 道具の名前 → journal・控え・配置の id の env（facilitator と同じ名前）→ 無い journal は作らない → 道具の本体（lock・検査・行 → 控え）。
 * 失敗は固定の文言で 1（道具の本体の文言と同じ形）。
 */
export async function runMainnetToolCli(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, out: CliOutput, deps: MainnetToolCliDeps = {}): Promise<number> {
  const fail = (message: string): number => {
    out.stderr(`evm-facilitator-mainnet: ${message}\n`);
    return 1;
  };
  const constants = deps.constants ?? PRODUCTION_DEPLOYMENT_CONSTANTS;
  const shape = constants.mainnetShape;
  if (shape === undefined) return fail(FACILITATOR_MAINNET_REFUSAL);
  const [tool, ...args] = argv;
  if (tool !== "resolve" && tool !== "raise-cap") return fail(MAINNET_TOOL_USAGE);
  const file = env[MAINNET_FACILITATOR_ENV.journal];
  if (file === undefined || file === "") return fail(`${MAINNET_FACILITATOR_ENV.journal} must be set`);
  // 両方の道具とも、印のある journal と合う控えだけを受ける（控えと配置の id が要る）。
  const checkpoint = env[MAINNET_FACILITATOR_ENV.checkpoint];
  const deploymentId = env[MAINNET_FACILITATOR_ENV.deploymentId];
  if (checkpoint === undefined || checkpoint === "" || deploymentId === undefined || deploymentId === "") return fail("journal_copy_missing");
  if (!existsSync(path.resolve(file))) return fail("journal_unavailable");
  const journal = createFileJournal(file, undefined, { mainnetNetwork: shape.network });
  // facilitator と同じ lock（journal の隣の `facilitator.lock`）。差し替えの口は無い。
  const lockPath = facilitatorLockPathOf(file);
  const lock = (): FacilitatorLock => acquireFacilitatorLock(lockPath);
  const copy = fileCopyOf(checkpoint);
  const clock = deps.clock === undefined ? {} : { clock: deps.clock };
  try {
    if (tool === "resolve") return await runMainnetResolveForTest(args, { constants, env, journal, copy, deploymentId, lock, ...clock, out });
    return await runMainnetRaiseCapForTest(args, {
      constants,
      env,
      journal,
      lock,
      out,
      copy,
      deploymentId,
      requireMarkedJournal: true,
      ...(deps.transportOf === undefined ? {} : { transportOf: deps.transportOf }),
      ...clock,
    });
  } finally {
    await journal.close().catch(() => {});
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out: CliOutput = { stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text) };
  const fatal = (): void => {
    process.stderr.write("evm-facilitator-mainnet: internal_error\n");
    process.exit(1);
  };
  process.on("uncaughtException", fatal);
  process.on("unhandledRejection", fatal);
  // 本番の束だけ（差し替えの口は無い）。lock と journal を閉じた後は自然に終わる。
  void runMainnetToolCli(process.argv.slice(2), process.env, out).then((code) => {
    process.exitCode = code;
  });
}
