/**
 * 自前の x402 v2 facilitator（EVM testnet 4 つと Base Sepolia。設計 `docs/evm-testnets-x402-design.md` §3.3、`docs/base-sepolia-facilitator-design.md` §2）。
 * **製品コードではない**（運用者の道具）。
 *
 * - `GET /<token>/supported`・`GET /<token>/ready`・`POST /<token>/verify`・`POST /<token>/settle`。bind は env `EVM_FACILITATOR_BIND`（`127.0.0.1` 既定か `0.0.0.0`。
 *   hosted 設計 `docs/evm-testnets-hosted-design.md` §2.1）。`Origin` つき・`Host` 違い（`127.0.0.1:<port>` の完全一致でない）は拒む。
 * - verify は SDK（`@x402/evm/exact/facilitator` の `ExactEvmScheme`）の **verify だけ** を使う。settle は SDK に任せない
 *   （固定版 2.28.0 の settle は receipt の失敗を `success: false` で返し、Router が `rejected` に写す。設計 §1.2）。
 * - 原則: settle の 400（= Router の `rejected`）は「その authorization が chain で未使用で、この facilitator が一度も送出していない」と
 *   確かめたときだけ。それ以外の失敗は 5xx（Router の `unknown`）。
 * - 送出の意図は永続の journal（ndjson、追記と fsync）に書いてから送出する。未解決の送出がある network は保留（再起動後も）。
 * - gas の累計と上限は journal から復元する（hosted 設計 §2.2）。上限は最初の起動で env の値を `gas_cap_init` に書き、以後は
 *   journal の記録（`gas_cap_init` + `gas_cap_raise`）だけで決まる。補充は運用者の `raise-cap`（facilitator が止まっているときだけ）。
 * - 実行者は 1 つ: journal の隣の常設の `facilitator.lock` に OS の `flock` を process の寿命の間かける（hosted 設計 §2.3）。
 *
 * 核（`createEvmFacilitator`）は chain の I/O・journal・時計を注入で受け、網なしで試験できる（`tests/unit/evm-facilitator.test.ts`）。
 * CLI（`main`）だけが viem と SDK の verify を配線する。
 *
 * 鍵・署名・token は log・応答・例外の文言に出さない。
 *
 * 診断の記録（設計 `docs/rejection-reasons-design.md` §5、タスク R-5）: env `EVM_FACILITATOR_DIAGNOSTICS=<ファイル>` があるときだけ、verify・settle の
 * 応答（status・理由の分類・経過時間）、settle の中の SDK の verify の理由、RPC の失敗の分類（`timeout`・`rate_limited`・`other`）を
 * 別のファイルに残す（journal・log とは別。`cid` は authorization の hash で、生の鍵・nonce は書かない）。応答・journal・送出は変えない。
 *
 * usage: EVM_FACILITATOR_KEY=0x... EVM_FACILITATOR_TOKEN=<32 文字以上> EVM_FACILITATOR_NETWORKS=eip155:46630,eip155:998 \
 *        EVM_FACILITATOR_PAYTO_ALLOWLIST=0x... EVM_FACILITATOR_GAS_CAP_46630=<wei> EVM_FACILITATOR_GAS_CAP_998=<wei> \
 *        EVM_FACILITATOR_JOURNAL=.claude_workflow/local/evm-testnets/run-<UTC>/facilitator-journal.ndjson tsx tools/evm-facilitator.ts
 *        補充: EVM_FACILITATOR_JOURNAL=<同じ journal> tsx tools/evm-facilitator.ts raise-cap --network <eip155:id> --add-wei <wei> --reason <文>
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

import fsExt from "fs-ext";

import { HttpRequestError, LimitExceededRpcError, TimeoutError } from "viem";

import { stableJson } from "../src/core/intent.js";
import { approvedHandoverLimitsOf } from "../src/config.js";
import { STAGE_A_APPROVED } from "../src/deployment-constants.js";
import {
  classifyRpcSnapshot,
  diagCidInputOf,
  DIAG_NETWORK_SHAPE,
  DIAG_RPC_SNAPSHOT_DEPTH,
  NOOP_DIAGNOSTICS,
  safeEmit,
  withDiagnosticScope,
  type DiagCapture,
  type DiagCidInput,
  type DiagnosticsSink,
  type DiagRpcClass,
  type DiagRpcErrorSnapshot,
  type DiagRpcNodeKind,
} from "../src/shared/diagnostics.js";
import { createFileDiagnosticsSink, type FileDiagnosticsSink } from "../src/shared/diagnostics-file.js";
import { DRAIN_TIMEOUT_MS } from "../src/shared/drain.js";
import { assetKeyOf, evmChainIdOf, inboundRailsOf, KNOWN_NETWORKS, knownAssetOf, knownNetworkOf, type KnownNetwork } from "../src/shared/networks.js";
import { BASE_SEPOLIA_NETWORK, FACILITATOR_MAINNET_REFUSAL, facilitatorEnvSelectsMainnet, SELF_FACILITATOR_NETWORKS } from "../src/shared/self-facilitator.js";

/* ──────────────────────────────────────────────────────────────────────────────
 * 定数（設計 §3.3・§3.6・§3.8）
 * ────────────────────────────────────────────────────────────────────────────── */

export const DEFAULT_PORT = 8611;
/** 要求の本文の上限（バイト）。 */
export const MAX_BODY_BYTES = 64 * 1024;
/**
 * 設計 §3.8 の当初の 1 回の settle の gas 上限。facilitator の送出はもう使わない（見積り × 1.25、上限は `DEFAULT_MAX_SETTLE_GAS`）。
 * E2E の driver（`tools/evm-testnets-e2e.ts`）の資金の表がまだ参照するので残す。
 */
export const SETTLE_GAS_LIMIT = 200_000n;
/**
 * 1 回の settle の gas 上限の network ごとの既定（`EVM_FACILITATOR_MAX_GAS_<chainId>` で上書き）。送出の gas は見積り × 1.25（切り上げ）で、
 * これを超えれば送出しない。Ethereum Sepolia は 200,000 で out of gas になった（2026-10-13 の live。gasUsed 197,313、estimateGas 288,251）。
 */
export const DEFAULT_MAX_SETTLE_GAS: Readonly<Record<string, bigint>> = Object.freeze({
  "eip155:46630": 200_000n,
  "eip155:421614": 200_000n,
  "eip155:998": 200_000n,
  "eip155:11155111": 400_000n,
  [BASE_SEPOLIA_NETWORK]: 200_000n,
});

/**
 * L1 の data fee の予約（wei。OP Stack の network だけ。`docs/base-sepolia-facilitator-design.md` §2.2）。**保守的な見積りで、上限ではない**
 * （L1 の手数料は送出の後に決まり、tx では上限を付けられない）。無い network は 0。
 */
export const L1_FEE_RESERVE_WEI: Readonly<Record<string, bigint>> = Object.freeze({ [BASE_SEPOLIA_NETWORK]: 2_000_000_000_000n });

/** この network の L1 の手数料の予約（無ければ 0）。 */
export function l1ReserveOf(network: string): bigint {
  return L1_FEE_RESERVE_WEI[network] ?? 0n;
}

/**
 * Base Sepolia だけの振る舞い（設計 §2.3〜§2.5）: 残高の検査・準備の条件・保留からの復帰・chain id の遅い確認。
 * ほかの network の振る舞いは変えない。
 */
export function isGuardedNetwork(network: string): boolean {
  return network === BASE_SEPOLIA_NETWORK;
}

/** 準備の条件で余裕を見る settle の件数。 */
export const READY_RESERVE_SETTLES = 20n;
/** 準備の読み取り（残高・手数料）の控えの寿命と期限（ms）。 */
export const READY_CACHE_MS = 5_000;
export const READY_READ_MS = 2_000;
/** 保留からの復帰: 回の間隔・回数の上限・1 回の照合の期限（ms）。 */
export const RECOVERY_INTERVAL_MS = 15_000;
export const RECOVERY_MAX_ROUNDS = 40;
export const RECOVERY_DEADLINE_MS = 8_000;
/** chain id の遅い確認: 1 回の期限と再試行の間隔（ms）。 */
export const CHAIN_CHECK_MS = 5_000;
export const CHAIN_CHECK_INTERVAL_MS = 15_000;

/** 送出の gas = 見積り × 1.25 の切り上げ。 */
export function settleGasLimitOf(estimate: bigint): bigint {
  return (estimate * 125n + 99n) / 100n;
}
/** 金額の上限（最小単位。設計 §3.3 の前段の検査）。 */
export const MAX_AMOUNT = 20_000n;
/** network ごとの待ち行列（処理中の 1 件の外に待てる数。満杯は 503）。 */
export const MAX_WAITING_PER_NETWORK = 2;
/**
 * 使用済みの authorization の照合で `AuthorizationUsed` を探す時間の幅の上限（秒）。範囲は `validAfter`〜`validBefore` だが、
 * `validAfter` が 0 の authorization（Router の payer）で genesis から引かないよう、`validBefore` から遡る幅をこれで抑える。
 * この幅の外で使われた authorization は見つからず 5xx（安全側。未払いとは読まない）。
 */
export const RECONCILE_LOOKBACK_SECONDS = 3_600;
/** 照合の block の探索の反復の上限（時刻 → block の推定）。 */
const BLOCK_SEARCH_MAX_STEPS = 12;

/** 既定の公開 RPC（設計 §1.1）。`EVM_FACILITATOR_RPC_<chainId>` で上書き。 */
export const DEFAULT_RPC_URLS: Readonly<Record<string, string>> = Object.freeze({
  "eip155:46630": "https://rpc.testnet.chain.robinhood.com",
  "eip155:421614": "https://sepolia-rollup.arbitrum.io/rpc",
  "eip155:998": "https://rpc.hyperliquid-testnet.xyz/evm",
  "eip155:11155111": "https://ethereum-sepolia-rpc.publicnode.com",
  // `https://sepolia.base.org` は `eth_getLogs` が 200 block まで（照合が締め切りに入らない）。
  [BASE_SEPOLIA_NETWORK]: "https://base-sepolia-rpc.publicnode.com",
});

/**
 * `eth_getLogs` 1 回の block の幅の既定（`EVM_FACILITATOR_LOG_RANGE_<chainId>` で上書き）。小さく保つ。
 * HyperEVM の公開 RPC は幅に応じて `rate limited`（-32005）を返す（E-2 の実測。報告に記録）。
 */
export const DEFAULT_LOG_RANGES: Readonly<Record<string, bigint>> = Object.freeze({
  "eip155:46630": 5_000n,
  "eip155:421614": 5_000n,
  "eip155:998": 500n,
  "eip155:11155111": 1_000n,
  [BASE_SEPOLIA_NETWORK]: 5_000n,
});

/** `maxFeePerGas` の network ごとの上限（wei。`EVM_FACILITATOR_MAX_FEE_PER_GAS_<chainId>` で上書き）。見積りがこれを超えれば送出しない。 */
export const DEFAULT_MAX_FEE_PER_GAS: Readonly<Record<string, bigint>> = Object.freeze({
  "eip155:46630": 1_000_000_000n,
  "eip155:421614": 1_000_000_000n,
  "eip155:998": 10_000_000_000n,
  "eip155:11155111": 20_000_000_000n,
  [BASE_SEPOLIA_NETWORK]: 1_000_000_000n,
});

/** 期限（ms。設計 §3.6）。 */
export interface NetworkDeadlines {
  /** facilitator の締め切り（要求の受付から。待ち行列を含む）。 */
  readonly facilitatorMs: number;
  /** 送出の直前に要る残り（手順 9・10）。 */
  readonly preBroadcastMs: number;
  /** `validBefore` が今からこれ以上先であること（確定の見込み。前段の検査と手順 9）。 */
  readonly validBeforeMarginMs: number;
}

export function defaultDeadlinesOf(network: string): NetworkDeadlines {
  return network === "eip155:11155111"
    ? { facilitatorMs: 40_000, preBroadcastMs: 28_000, validBeforeMarginMs: 28_000 }
    : { facilitatorMs: 10_000, preBroadcastMs: 6_000, validBeforeMarginMs: 6_000 };
}

/** topic0。`keccak256("AuthorizationUsed(address,bytes32)")`・`keccak256("Transfer(address,address,uint256)")`（試験で viem の値と照合）。 */
export const AUTHORIZATION_USED_TOPIC = "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5";
export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

/** `Router`・`Provider` が出す `extra` の鍵（設計 §3.3）。 */
const ALLOWED_EXTRA_KEYS: ReadonlySet<string> = new Set(["name", "version", "challengeNonce", "expiresAt", "routeBinding", "fundsMoveOnCredential", "assetTransferMethod"]);
/**
 * `paymentPayload.payload` の鍵。設計は `{ authorization, signature }` だけだが、Router の受信の封筒（`tools/x402-payer.ts`・`npm run sign`）は
 * `challengeNonce` を同じ所に入れる（Router の preflight が読む）。これは `requirements.extra.challengeNonce` と一致するときだけ許す（報告に記録）。
 */
const ALLOWED_PAYLOAD_KEYS: ReadonlySet<string> = new Set(["authorization", "signature", "challengeNonce"]);
/** `paymentPayload` のトップレベル（Router は `scheme`・`network` を補い、SDK の client は `resource` を付ける）。 */
const ALLOWED_PAYMENT_PAYLOAD_KEYS: ReadonlySet<string> = new Set(["x402Version", "scheme", "network", "accepted", "payload", "resource", "extensions"]);
const AUTHORIZATION_KEYS = ["from", "to", "value", "validAfter", "validBefore", "nonce"] as const;

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BYTES32 = /^0x[0-9a-fA-F]{64}$/;
/** 65 バイトの ECDSA だけ（EIP-6492 の包み・EIP-1271 の長い署名は拒む）。 */
const SIGNATURE_65 = /^0x[0-9a-fA-F]{130}$/;
const CANONICAL_UINT = /^(0|[1-9][0-9]{0,77})$/;
/** 正規の符号つきの整数（保留の行の範囲の端だけ。負の端もそのまま記録する: Codex R7 #2 (a)）。 */
const CANONICAL_INT = /^(0|-?[1-9][0-9]{0,77})$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,256}$/;

/** token の形（`TOKEN_PATTERN`）か。mainnet の形の試験の入口が同じ形で検査する。 */
export function isFacilitatorToken(value: string | undefined): value is string {
  return value !== undefined && TOKEN_PATTERN.test(value);
}

/* ──────────────────────────────────────────────────────────────────────────────
 * 注入する I/O
 * ────────────────────────────────────────────────────────────────────────────── */

export type Hex = `0x${string}`;

export interface LogView {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
}

export interface ReceiptView {
  readonly status: "success" | "reverted";
  readonly blockNumber: bigint;
  readonly gasUsed: bigint;
  readonly effectiveGasPrice: bigint;
  /** OP Stack の L1 の data fee（receipt の `l1Fee`。欄が無い・形が違えば無い）。 */
  readonly l1FeeWei?: bigint;
  readonly logs: readonly LogView[];
}

export interface AuthorizationUsedLog {
  readonly transactionHash: Hex;
  readonly blockNumber: bigint;
}

/** chain の読み取り（network ごと）。 */
export interface ChainReader {
  authorizationState(asset: Hex, from: Hex, nonce: Hex): Promise<boolean>;
  blockNumber(): Promise<bigint>;
  /** block の時刻（秒）。 */
  blockTimestamp(blockNumber: bigint): Promise<number>;
  /** `AuthorizationUsed(authorizer = from, nonce = nonce)` を `fromBlock..toBlock`（両端を含む）で引く。 */
  authorizationUsedLogs(asset: Hex, from: Hex, nonce: Hex, fromBlock: bigint, toBlock: bigint): Promise<readonly AuthorizationUsedLog[]>;
  /** 待たない receipt の取得（無ければ `undefined`）。 */
  receipt(hash: Hex): Promise<ReceiptView | undefined>;
  /** receipt を `timeoutMs` まで待つ（期限切れは `undefined`）。 */
  waitForReceipt(hash: Hex, timeoutMs: number): Promise<ReceiptView | undefined>;
  feesPerGas(): Promise<{ readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas: bigint }>;
  /** 送出と同じ `transferWithAuthorization` の呼び出し（facilitator のアドレスから）の gas の見積り。再試行しない。 */
  estimateTransferGas(args: TransferAuthorizationCall): Promise<bigint>;
  /** ネイティブ残高（wei）。`isGuardedNetwork` の network では必須（無ければ「読めない」と同じ扱い）。 */
  nativeBalance?(address: Hex): Promise<bigint>;
}

/** `transferWithAuthorization` の引数（gas・手数料を除く）。 */
export interface TransferAuthorizationCall {
  readonly asset: Hex;
  readonly from: Hex;
  readonly to: Hex;
  readonly value: bigint;
  readonly validAfter: bigint;
  readonly validBefore: bigint;
  readonly nonce: Hex;
  readonly signature: Hex;
}

export interface TransferWithAuthorizationArgs extends TransferAuthorizationCall {
  readonly gas: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

/** 送出（network ごと。`transferWithAuthorization` を 1 回だけ書く）。 */
export interface ChainWriter {
  readonly address: Hex;
  transferWithAuthorization(args: TransferWithAuthorizationArgs): Promise<Hex>;
}

export interface VerifyResult {
  readonly isValid: boolean;
  readonly invalidReason?: string;
  readonly payer?: string;
}

/** SDK の verify（simulate あり）。資金は動かない。 */
export type SdkVerify = (paymentPayload: Record<string, unknown>, paymentRequirements: Record<string, unknown>) => Promise<VerifyResult>;

export interface ChainIo {
  readonly reader: ChainReader;
  readonly writer: ChainWriter;
  readonly verify: SdkVerify;
  /** `eth_getLogs` 1 回の block の幅。 */
  readonly maxLogRange: bigint;
  /** `maxFeePerGas` の上限（wei）。 */
  readonly maxFeePerGas: bigint;
  /**
   * env の gas の累計の上限（wei。`EVM_FACILITATOR_GAS_CAP_<chainId>`）。最初の起動で journal の `gas_cap_init` に書くか、
   * 既にある `gas_cap_init` と照合するだけ（違えば起動しない）。有効な上限は journal の記録で決まる（hosted 設計 §2.2）。
   */
  readonly gasCap: bigint;
  /** 1 回の settle の gas 上限（見積り × 1.25 がこれを超えれば送出しない）。 */
  readonly maxSettleGas: bigint;
  /**
   * RPC の chain id の遅い確認（設計 §2.5。Base だけ）。一致なら true、別の chain なら false、読めなければ reject。
   * あれば listen の後に裏で呼び、true になるまでその network を使わない（settle 503・verify と ready は準備なし・復帰もしない）。
   */
  readonly chainCheck?: () => Promise<boolean>;
  /** mainnet の形の手数料の成分の読み取り（タスク P-T9b。L1 の分の上限と手数料の形）。試験の入口だけが渡す。無い mainnet の核は送らない（準備なし）。 */
  readonly mainnetGas?: MainnetGasReads;
  /**
   * mainnet の形の閉じた送る口に着いた時に 1 回呼ぶ（試験の入口の spy。P-T9b）。呼んでも送らない（核は呼んだ後に 503 `network_unavailable`）。
   * P-T9c が送る口を開ける時に置き換える。
   */
  readonly mainnetSeamObserver?: (attempt: MainnetSendAttempt) => void;
}

/* ── mainnet の形の gas と費用（タスク P-T9b。`docs/mainnet-public-i1-design.md` §5.2「gas の見積もり」「値段の上限」「累計の上限と残高」「記録」・§7.3） ── */

/**
 * 手数料の形（P-T0 (5)）: GasPriceOracle の版の旗と、L1Block の運用者の手数料の係数。起動時に読んだ形から変われば送らない。
 * 受ける形は Jovian（4 つの旗が全て真）で、運用者の手数料が 0（receipt に額が載らないため、0 でなければ送らない）。
 */
export interface MainnetFeeForm {
  readonly ecotone: boolean;
  readonly fjord: boolean;
  readonly isthmus: boolean;
  readonly jovian: boolean;
  readonly operatorFeeScalar: bigint;
  readonly operatorFeeConstant: bigint;
}

/** mainnet の形の L1 の分の読み取り（試験の入口が送る側の transport から作る）。 */
export interface MainnetGasReads {
  /** 起動時に読んで確かめた形（凍らせた値）。 */
  readonly startForm: MainnetFeeForm;
  /**
   * 1 つの判定の読み取り: 新しい頭を 1 つ読み、手数料の形と `GasPriceOracle.getL1FeeUpperBound(txBytes)` をその頭の
   * hash に固定して読む。頭が読めない・古い（止まった node）時は reject（`head_unverified`）。形・上限の口が読めない時は
   * その欄を欠けたまま返す（核が型を確かめて断る）。
   */
  snapshot(txBytes: bigint): Promise<MainnetGasSnapshot>;
  /**
   * 最初の起動（`gas_cap_init` が無い時）だけ: 入れた額の基準。起動の確かめで確かめた頭に固定して署名者の残高と nonce を読み、
   * nonce が 0（使っていない署名者）で、残高が運用者の申告した入れた額と同じ時だけ、その残高を返す。違えば `StartupError`。
   */
  firstStartBalance(): Promise<bigint>;
}

/** 頭の古さの上限（秒）。読み取りの時と、送る口の直前（読み取りに時間がかかっても: Codex R5 should-fix (a)）に確かめる。 */
export const MAINNET_HEAD_MAX_AGE_SECONDS = 60;

/**
 * 頭の時刻（秒）が今（ミリ秒）から見て受けられるか: 60 秒より古くない、60 秒より先でもない（P-T9a と同じ ±60 秒: Codex R6 D）。
 * 送る口の直前と準備の口が使う。時刻の無い頭・uint でない値は受けない。
 */
export function headTimeAcceptable(headTimestampSeconds: unknown, nowMs: number): boolean {
  if (!isUint(headTimestampSeconds)) return false;
  const skewMs = nowMs - Number(headTimestampSeconds) * 1000;
  return skewMs <= MAINNET_HEAD_MAX_AGE_SECONDS * 1000 && skewMs >= -MAINNET_HEAD_MAX_AGE_SECONDS * 1000;
}

/** 1 つの頭に固定した読み取り（欄は確かめる前の値。核が型を確かめる）。 */
export interface MainnetGasSnapshot {
  readonly form: MainnetFeeForm | undefined;
  readonly l1UpperBoundWei: bigint | undefined;
  /** 固定した頭の block の時刻（秒）。無ければ頭を確かめていない（送らない）。 */
  readonly headTimestampSeconds?: bigint;
}

/** 送る前に予約する最悪の費用（成分ごと。wei）。 */
export interface MainnetReservation {
  readonly gasLimit: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
  /** 実行の分の最悪値 = `gasLimit × maxFeePerGas`。 */
  readonly executionWei: bigint;
  /** L1 の分の予約 = 上限の口の答えを、決めた L1 の block の数だけ 1.125 倍したもの（切り上げ）。 */
  readonly l1Wei: bigint;
  readonly totalWei: bigint;
}

/** 閉じた送る口に着いた試み（spy に渡す。鍵・署名・token・支払いの鍵は持たない）。 */
export interface MainnetSendAttempt {
  readonly network: string;
  readonly reservation: MainnetReservation;
}

export type JournalRecord =
  | {
      readonly type: "submit_intent";
      readonly key: string;
      readonly fingerprint: string;
      readonly network: string;
      readonly asset: string;
      readonly from: string;
      readonly to: string;
      readonly value: string;
      readonly nonce: string;
      readonly validAfter: string;
      readonly validBefore: string;
      /**
       * gas の予約（wei の 10 進。送出の最悪値）。testnet = 送る gas 上限 × `maxFeePerGas` + L1 の固定の見積もり（上限ではない）。
       * mainnet の形 = 実行の分 + L1 の分の予約（下の 2 つの欄の和。`checkMainnetGasJournal`）。
       */
      readonly gasReservedWei: string;
      /** mainnet の形だけ（必須）: 実行の分の予約（gas 上限 × `maxFeePerGas`）。 */
      readonly executionReservedWei?: string;
      /** mainnet の形だけ（必須、正）: L1 の分の予約（上限の口の答え × 1.125^N）。 */
      readonly l1ReservedWei?: string;
      readonly at: number;
    }
  | { readonly type: "aborted_before_send"; readonly key: string; readonly reason: string; readonly at: number }
  | { readonly type: "submitted"; readonly key: string; readonly hash: string; readonly at: number }
  /**
   * `gasUsedWei`: 数える gas（wei の 10 進）。receipt の `gasUsed × effectiveGasPrice`（hash の分からない起動時の照合は予約の値。`resolveAtStartup`）。
   * mainnet の形は実費の成分（`executionWei`・`l1FeeWei`。和が `gasUsedWei`）が必須（L1 の欠けを 0 と読まない）。
   */
  | { readonly type: "settled"; readonly key: string; readonly hash: string; readonly blockNumber: string; readonly via: "receipt" | "startup"; readonly gasUsedWei: string; readonly executionWei?: string; readonly l1FeeWei?: string; readonly at: number }
  | { readonly type: "reverted"; readonly key: string; readonly hash: string; readonly via: "receipt" | "startup"; readonly gasUsedWei: string; readonly executionWei?: string; readonly l1FeeWei?: string; readonly at: number }
  /** 運用者の解決（理由 = 原因は必須）。mainnet の形は確かめた実費 `gasUsedWei` を足せる（予約より大きい時だけ累計を増やす。減らさない）。 */
  | { readonly type: "resolved_by_operator"; readonly key: string; readonly reason: string; readonly gasUsedWei?: string; readonly at: number }
  /** network ごとに 1 つ。最初の起動で env の上限を書く（hosted 設計 §2.2）。 */
  /**
   * mainnet の形は `fundedWei`（最初の起動の時の残高 = 入れた額。必須）と、その入れた額の署名者 `signer`（小文字の 0x + 40 桁。必須）を持つ。
   * 以後の起動は鍵から求めた署名者がこれと同じ時だけ起動する（Codex R3 #3）。
   */
  | { readonly type: "gas_cap_init"; readonly network: string; readonly capWei: string; readonly fundedWei?: string; readonly signer?: string; readonly at: number }
  /**
   * 運用者の補充（`raise-cap`）。理由は必須。mainnet の形は停止中の道具だけが書き、`addWei`（上限。0 も可）に加えて
   * `addFundedWei`（記録した入金）・`lossWei`（記録した出金・損失。使った分と同じく数え、戻さない）を持てる。
   */
  | {
      readonly type: "gas_cap_raise";
      readonly network: string;
      readonly addWei: string;
      readonly addFundedWei?: string;
      readonly lossWei?: string;
      /** mainnet の形: `gas_cap_init` の署名者（同じでなければ再生で断る）。 */
      readonly signer?: string;
      /**
       * mainnet の形の保留の行: 動いている核・起動・停止中の道具が、最初に勘定の範囲の外の残高を見た時に 1 行だけ書く、見た残高（Codex R6 A）。
       * 以後この journal と署名者は使わない（送る前の検査も準備も起動も `balance_unexplained` で断る。解く道は無い。進むには新しい署名者と
       * 新しい journal の配置が要る）。
       */
      readonly observedBalanceWei?: string;
      /** 保留の行だけ: 書いた時の勘定の範囲 [下端, 上端]（入れた額 − 確定した額 − 未解決の予約, 入れた額 − 確定した額）。 */
      readonly expectedLowWei?: string;
      readonly expectedHighWei?: string;
      readonly reason: string;
      readonly at: number;
    };

/** 支払いの記録（`key` を持つもの）。 */
export type PaymentRecord = Exclude<JournalRecord, { type: "gas_cap_init" } | { type: "gas_cap_raise" }>;

/** 追記と fsync。`append` は fsync まで終えてから resolve する（失敗は reject）。 */
export interface FacilitatorJournal {
  load(): Promise<readonly JournalRecord[]>;
  append(record: JournalRecord): Promise<void>;
}

export interface Clock {
  now(): number;
}

export type Logger = (event: Readonly<Record<string, unknown>>) => void;

export interface EvmFacilitatorOptions {
  /** 有効な network（`SELF_FACILITATOR_NETWORKS` の部分集合）。 */
  readonly networks: readonly string[];
  readonly chains: ReadonlyMap<string, ChainIo>;
  readonly journal: FacilitatorJournal;
  /** 受取先の allowlist（EVM アドレス。小文字化で比較）。 */
  readonly payToAllowlist: readonly string[];
  /** network ごとの allowlist。ある network は**これだけ**を使う（共通のものとの和ではない。設計 §2.5）。 */
  readonly payToAllowlistByNetwork?: ReadonlyMap<string, readonly string[]>;
  readonly clock?: Clock;
  /** 期限の timer（既定は `setTimeout`）。試験は偽の時計と組で渡す。 */
  readonly timer?: SetTimer;
  /** 裏の仕事（復帰・chain id の確認）の timer。既定は `timer` があればそれ、無ければ process を生かさない `setTimeout`。 */
  readonly backgroundTimer?: SetTimer;
  readonly deadlinesOf?: (network: string) => NetworkDeadlines;
  readonly log?: Logger;
  /** 表（試験は自分の表を渡せる）。既定は `KNOWN_NETWORKS`。 */
  readonly knownNetworks?: readonly KnownNetwork[];
  /**
   * 診断の記録（設計 `docs/rejection-reasons-design.md` §5、タスク R-5）。既定は `NOOP_DIAGNOSTICS`（何も包まない・何も積まない）。
   * 既存の `log`（`key` を含む）とは別。診断には生の鍵・nonce・token・署名を入れない（`cid` は hash）。応答・journal・送出は sink の有無で変わらない。
   */
  readonly diagnostics?: DiagnosticsSink;
  /**
   * mainnet の形の枠（タスク P-T9a。`docs/mainnet-public-i1-design.md` §5.2）。渡すのは試験の入口 `tools/evm-facilitator-mainnet.ts` だけ。
   * 無ければ今の testnet の振る舞いのまま（枠の分岐はどれも `frame` がある時だけ）。
   */
  readonly frame?: MainnetFrame;
}

/**
 * mainnet の形の枠。**network・額の上限・bind・token の決まりは核が自分で持つ**（呼ぶ側は選べない。`kind` と `ready` 以外の欄があれば組み立てで拒む）。
 * - network は段階 A の承認した network ちょうど 1 つ（`STAGE_A_APPROVED.network` = 8453。testnet との混在・ほかの mainnet は組み立てで拒む）、受取先は 1 つ。
 * - 額の上限は承認した値から P-T8 の 1 つの計算 `approvedHandoverLimitsOf` で求めた受信の上限（103,000。束に書いた値と違えば組み立てで拒む）。
 * - 認証は `Authorization: Bearer` の header だけ（path・query の token は受けない）。verify・settle と準備の口は別の token（guard に準備の token が
 *   無い・同じ値なら、どの口も 403）。listen は 127.0.0.1 だけ（`listenFacilitator` が核の形を見て拒む）。
 * - 準備ができていない時の verify は 503 `facilitator_not_ready`。準備 = `ready()` かつ使える（保留なし）かつ gas の条件（P-T9b。
 *   `mainnetGasDecisionOf` の準備の判定を、その場で読んだ値で）。
 * - settle の検査の順: 不変の同一性と方針（束縛。時刻を除く）→ 記録・照合 → 時刻 → 待ち行列 → SDK の verify → 送る前の gas の検査（P-T9b）。
 * - **送る口は閉じている**（P-T9c の送出・復帰が入るまで）: gas の検査を全て通った未使用の authorization の settle も、送らずに 503 `network_unavailable`。
 * - **起動時の旧い照合をしない**: journal の未解決は chain を読まずに保留にする（`start`）。P-T9c が守られた復帰を入れるまで、保留を解く道は無い。
 */
export interface MainnetFrame {
  readonly kind: "mainnet";
  /** 準備の口（gas と残高の条件は核が足す。P-T9b）。P-T9c が送る口を開けるまで、試験の入口の既定は「準備なし」。 */
  readonly ready: () => boolean;
}

/** mainnet の形の核の network と額の上限（承認した値から核が求める。呼ぶ側の値は使わない）。束の値と計算が違えば投げる。 */
function mainnetFrameLimitsOf(): { readonly network: string; readonly maxAmount: bigint } {
  const approved = STAGE_A_APPROVED;
  const computed = approvedHandoverLimitsOf({ network: approved.network, asset: approved.usdc.asset, maxPurchases: approved.limits.maxPurchases, maxUpstreamAmount: approved.limits.maxUpstreamAmount, fee: approved.fee });
  if (computed.maxInboundAmount !== approved.limits.maxInboundAmount) throw new Error("mainnet frame: the approved amount cap does not hold");
  return { network: approved.network, maxAmount: BigInt(computed.maxInboundAmount) };
}

/** 呼ぶ側の枠から核の枠を作る。呼ぶ側は network・上限を選べない（`kind` と `ready` だけを受ける。ほかの欄は、それだけで拒む）。 */
function coreFrameOf(input: MainnetFrame | undefined): (MainnetFrame & { readonly network: string; readonly maxAmount: bigint }) | undefined {
  if (input === undefined) return undefined;
  const own = Object.getOwnPropertyNames(input);
  if (input.kind !== "mainnet" || typeof input.ready !== "function" || own.some((name) => name !== "kind" && name !== "ready")) {
    throw new Error("mainnet frame: only kind and ready may be given (the network and the amount cap are the core's own)");
  }
  const limits = mainnetFrameLimitsOf();
  return { kind: "mainnet", ready: input.ready, network: limits.network, maxAmount: limits.maxAmount };
}

/* ──────────────────────────────────────────────────────────────────────────────
 * mainnet の形の gas と費用（タスク P-T9b。設計 §5.2「gas の見積もり」「値段の上限」「累計の上限と残高」「記録」・§7.3、P-T0 (5)）
 *
 * - 金額は全て bigint の wei。送る前の検査は全て閉じた送る口（P-T9c が開ける）より前で、1 つでも落ちれば送らずに決まった理由で断る。
 * - L1 の分は送る前に GasPriceOracle の `getL1FeeUpperBound` で読み、読んだ後の値上がりの分を掛けて予約する。L1 の欄の欠けは 0 と読まない。
 * - 下の L1 の値（大きさの上端・block の数・追加の分の上限・見積もりの寿命）は**仮の値**で、P-T13 で値段の上限と一緒に出し直す。
 * ────────────────────────────────────────────────────────────────────────────── */

/**
 * L1 の分の上限を読む時の取引の大きさ（バイト）。P-T0 (5) の前提 (a): こちらの取引は署名つきで 400〜460 バイト。上限の口は大きさに対して増えるので、
 * 上端で読めば範囲の内の全ての大きさを覆う（口は署名の分を自分で足すので、署名つきの大きさを渡すのは多めの側）。署名した大きさが範囲を外れたら送らない
 * のは、署名を作る P-T9c の検査。
 */
/**
 * 仮の値（1 か所にまとめる）。**P-T13 で値段の上限と一緒に出し直す**。L1 の倍率（1.125 を block ごと）と block の数は P-T0 (5) の前提
 * （(a) 取引の大きさ、(b)(c) 基本の分と blob の分の値上がりが block ごとに 1.125 倍まで）に依る。前提が変われば倍率も変わる。
 */
export const MAINNET_PROVISIONAL = Object.freeze({
  /** L1 の分の上限を読む時の取引の大きさ（バイト。前提 (a): 署名つきで 400〜460。上端で読めば範囲の内を覆う）。 */
  l1TxBytesMax: 460n,
  /** 読んだ後の L1 の値上がりを覆う L1 の block の数（origin の遅れ 仮に 8 + 取り込みまでの待ち 仮に 2。保証ではない）。 */
  l1EscalationBlocks: 10,
  /** L1 の分の予約の上限（wei。仮に 0.000001 ETH = 1 件の実行の分の最悪値 0.000004 ETH の 1/4）。 */
  l1FeeReserveMaxWei: 1_000_000_000_000n,
  /** 見積もりの寿命（ms）: 読み取りを始めてから送る口（準備の判定）までの時間の上限。 */
  estimateMaxAgeMs: 3_000,
});
/** 署名した大きさが範囲を外れたら送らないのは、署名を作る P-T9c の検査。 */
export const MAINNET_L1_TX_BYTES_MAX = MAINNET_PROVISIONAL.l1TxBytesMax;
export const MAINNET_L1_ESCALATION_BLOCKS = MAINNET_PROVISIONAL.l1EscalationBlocks;
export const MAINNET_L1_FEE_RESERVE_MAX_WEI = MAINNET_PROVISIONAL.l1FeeReserveMaxWei;
export const MAINNET_ESTIMATE_MAX_AGE_MS = MAINNET_PROVISIONAL.estimateMaxAgeMs;

/** mainnet の形の gas の方針（承認した束の値 `STAGE_A_APPROVED.gas` と、上の L1 の値。核が自分で持ち、呼ぶ側は選べない）。 */
export interface MainnetGasPolicy {
  readonly maxCumulativeSpendWei: bigint;
  readonly maxFundedWei: bigint;
  readonly maxGasPriceWei: bigint;
  readonly maxGasPerTransaction: bigint;
  readonly readinessMarginTransactions: bigint;
  readonly l1FeeReserveMaxWei: bigint;
  readonly l1EscalationBlocks: number;
  readonly l1TxBytesMax: bigint;
}
export function mainnetGasPolicyOf(): MainnetGasPolicy {
  const gas = STAGE_A_APPROVED.gas;
  return Object.freeze({
    maxCumulativeSpendWei: gas.maxCumulativeSpendWei,
    maxFundedWei: gas.maxFundedWei,
    maxGasPriceWei: gas.maxGasPriceWei,
    maxGasPerTransaction: BigInt(gas.maxGasPerTransaction),
    readinessMarginTransactions: BigInt(gas.readinessMarginTransactions),
    l1FeeReserveMaxWei: MAINNET_L1_FEE_RESERVE_MAX_WEI,
    l1EscalationBlocks: MAINNET_L1_ESCALATION_BLOCKS,
    l1TxBytesMax: MAINNET_L1_TX_BYTES_MAX,
  });
}

/** 送る前の検査の原因（検査ごとに 1 つ。log の `cause`）。 */
export type MainnetGasCause =
  | "gas_estimate_unreadable"
  | "gas_limit_over_cap"
  | "fee_unreadable"
  | "fee_shape_invalid"
  | "gas_price_over_cap"
  | "head_unverified"
  | "l1_form_unreadable"
  | "operator_fee_nonzero"
  | "l1_form_changed"
  | "l1_fee_unreadable"
  | "l1_fee_over_cap"
  | "cumulative_cap"
  | "balance_unreadable"
  | "funded_frame_exceeded"
  | "balance_unexplained"
  | "balance_below_reservation"
  | "readiness_margin_cap"
  | "readiness_margin_balance"
  | "estimate_stale"
  | "l1_oracle_missing";

/**
 * 原因 → 応答の理由（決まった値）。応答の理由は P-T1 の表（records §5.3 の「未使用と読み直して断った」）にある既存の理由だけを使う
 * （新しい理由を足さない。Router は 400 の「この呼び出しは新しい送信を始めなかった」と読む）。原因は log にだけ出す。
 */
export const MAINNET_GAS_REASONS: Readonly<Record<MainnetGasCause, string>> = Object.freeze({
  gas_estimate_unreadable: "gas_estimate_unavailable",
  gas_limit_over_cap: "gas_limit_too_high",
  fee_unreadable: "fee_estimate_unavailable",
  fee_shape_invalid: "fee_estimate_unavailable",
  gas_price_over_cap: "fee_too_high",
  head_unverified: "fee_estimate_unavailable",
  l1_form_unreadable: "fee_estimate_unavailable",
  operator_fee_nonzero: "fee_estimate_unavailable",
  l1_form_changed: "fee_estimate_unavailable",
  l1_fee_unreadable: "fee_estimate_unavailable",
  l1_fee_over_cap: "fee_too_high",
  cumulative_cap: "gas_cap_reached",
  balance_unreadable: "gas_balance_unavailable",
  funded_frame_exceeded: "gas_cap_reached",
  // 応答の表に `gas_balance_unexplained` は無い。既存の `gas_cap_reached` で断り、原因は log に出す（起動時は StartupError の文で区別する）。
  balance_unexplained: "gas_cap_reached",
  balance_below_reservation: "gas_balance_low",
  readiness_margin_cap: "gas_cap_reached",
  readiness_margin_balance: "gas_balance_low",
  estimate_stale: "fee_estimate_unavailable",
  l1_oracle_missing: "fee_estimate_unavailable",
});

/** L1 の分の予約: 上限の口の答えに 1.125（= 9/8）を `blocks` 回掛けて切り上げる（P-T0 (5)。基本の分にも blob の分にも同じ倍率）。 */
export function mainnetL1ReservationOf(upperBoundWei: bigint, blocks: number = MAINNET_L1_ESCALATION_BLOCKS): bigint {
  if (!Number.isSafeInteger(blocks) || blocks < 0 || upperBoundWei < 0n) throw new Error("mainnet l1 reservation: bad input");
  const num = 9n ** BigInt(blocks);
  const den = 8n ** BigInt(blocks);
  return (upperBoundWei * num + den - 1n) / den;
}

/** 受ける手数料の形（Jovian = 4 つの旗が全て真）。P-T0 (5) の上限の前提は Jovian で測ったもの。 */
export function isAcceptedFeeForm(form: MainnetFeeForm): boolean {
  return form.ecotone && form.fjord && form.isthmus && form.jovian;
}

function sameFeeForm(a: MainnetFeeForm, b: MainnetFeeForm): boolean {
  return a.ecotone === b.ecotone && a.fjord === b.fjord && a.isthmus === b.isthmus && a.jovian === b.jovian && a.operatorFeeScalar === b.operatorFeeScalar && a.operatorFeeConstant === b.operatorFeeConstant;
}

/** 送る前の検査の材料（この呼び出しの中で新しく読んだ値と、記録の累計・上限）。読めなかった値は `undefined`。 */
export interface MainnetGasFacts {
  readonly fees: { readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas: bigint } | undefined;
  /** 形と L1 の上限の口を読んだ頭が新しく確かめられたか（止まった node・読めない頭は false）。 */
  readonly headFresh: boolean;
  /** 固定した頭の時刻（秒。送る口の直前に古さを確かめ直す）。 */
  readonly headTimestampSeconds?: bigint;
  readonly form: MainnetFeeForm | undefined;
  readonly startForm: MainnetFeeForm | undefined;
  readonly l1UpperBoundWei: bigint | undefined;
  readonly balanceWei: bigint | undefined;
  /** 上限の側の記録の累計（鍵ごとに記録した全ての額の最大の和 + 記録した損失。控えめに数え、決して下げない）。 */
  readonly spentWei: bigint;
  /**
   * 残高の勘定の側: 確定した額（実費のある鍵はその実費ちょうど（最後に記録した実費）、運用者の解決は記録した実費（無ければ 0）、
   * 中止は 0）+ 記録した損失。上限の側の控えめの最大とは別に数える（Codex R2 #1）。
   */
  readonly exactSpentWei: bigint;
  /** 残高の勘定の側: 本当に未解決の鍵（意図・送った。receipt も運用者の解決も無い）の予約の和。範囲の幅はこれだけ。 */
  readonly unresolvedReservedWei: bigint;
  /** 残高の保留（記録に残った説明のつかない残高。解く道は無い: Codex R6 A）。 */
  readonly balanceHold: boolean;
  /** 記録の入れた額の通算（`gas_cap_init.fundedWei` + Σ `addFundedWei`）。無ければ `undefined`。 */
  readonly fundedWei: bigint | undefined;
  /** 記録の有効な上限（`gas_cap_init` + Σ `gas_cap_raise`）。無ければ `undefined`。 */
  readonly capWei: bigint | undefined;
}

/** 数の欄が bigint で 0 以上か（RPC の答え・注入の材料を、比べる・計算する前に確かめる）。 */
function isUint(value: unknown): value is bigint {
  return typeof value === "bigint" && value >= 0n;
}

/** 手数料の形の欄が全て正しい型か。 */
function isFeeFormShape(form: unknown): form is MainnetFeeForm {
  if (!isRecord(form)) return false;
  return ["ecotone", "fjord", "isthmus", "jovian"].every((k) => typeof form[k] === "boolean") && isUint(form["operatorFeeScalar"]) && isUint(form["operatorFeeConstant"]);
}

/**
 * 勘定の範囲: 残高は [入れた額 − 確定した額 − 未解決の予約, 入れた額 − 確定した額] の内にあるはず（未解決の予約だけが「使ったかもしれない」）。
 * 外（記録の外の入金・出金のどちらの向きも）なら false。停止中の道具だけが訂正（`addFundedWei`・`lossWei`）を記録できる。
 */
export function balanceExplainedOf(balanceWei: bigint, fundedWei: bigint, exactSpentWei: bigint, unresolvedReservedWei: bigint): boolean {
  return balanceWei >= fundedWei - exactSpentWei - unresolvedReservedWei && balanceWei <= fundedWei - exactSpentWei;
}

/** settle は見積もりから gas を決める。準備（verify・`/ready`）は 1 件の gas の上限で最悪値を取る。 */
export type MainnetGasMode = { readonly kind: "settle"; readonly gasEstimate: bigint | undefined } | { readonly kind: "readiness" };
export type MainnetGasDecision = { readonly ok: true; readonly reservation: MainnetReservation } | { readonly ok: false; readonly cause: MainnetGasCause; readonly reason: string };

/**
 * 送る前の検査（settle と準備が同じ判定を使う）。上から順に見て、最初に落ちた検査の原因と決まった理由で断る:
 * 1. 1 件の gas: 見積もり × 1.25 ≤ 200,000（見積もりが読めない・0 も断る。準備は 200,000 で取る）
 * 2. 値段: 見積もりの `maxFeePerGas`（優先分と余裕を含む）が読めて形どおり（優先分 ≤ 最大）で、≤ 値段の上限
 * 3. 手数料の形: 読めて、運用者の手数料が 0、Jovian で起動時の形と同じ
 * 4. L1 の分: 上限の口が読めて正の値。予約（× 1.125^N）≤ 追加の分の上限
 * 5. 累計の上限: 記録の累計 + この件の最悪値（実行の分 + L1 の分）≤ 記録の上限
 * 6. 残高: 読める。記録の入れた額の通算 ≤ 枠。残高が勘定の範囲 [入れた額 − 累計の上端, 入れた額 − 累計の下端] の内（記録の外の入金・
 *    出金は、どちらの向きも止める）。残高 ≥ この件の最悪値
 * 7. 準備の余裕（L1 を含む 5 件分 = 5 ×（200,000 × 値段 + L1 の予約））: 累計 + 余裕 ≤ 上限、残高 ≥ 余裕
 * 数の欄は全て、比べる・計算する前に bigint（0 以上）かを確かめ、違えばその欄の原因で断る（RPC の答えの欠け・型違いを通さない）。
 */
export function mainnetGasDecisionOf(facts: MainnetGasFacts, policy: MainnetGasPolicy, mode: MainnetGasMode): MainnetGasDecision {
  const refuse = (cause: MainnetGasCause): MainnetGasDecision => ({ ok: false, cause, reason: MAINNET_GAS_REASONS[cause] });
  let gasLimit: bigint;
  if (mode.kind === "settle") {
    if (!isUint(mode.gasEstimate)) return refuse("gas_estimate_unreadable");
    gasLimit = settleGasLimitOf(mode.gasEstimate);
    if (mode.gasEstimate <= 0n || gasLimit > policy.maxGasPerTransaction) return refuse("gas_limit_over_cap");
  } else {
    gasLimit = policy.maxGasPerTransaction;
  }
  const fees = facts.fees as unknown;
  if (fees === undefined || fees === null) return refuse("fee_unreadable");
  if (!isRecord(fees) || !isUint(fees["maxFeePerGas"]) || !isUint(fees["maxPriorityFeePerGas"])) return refuse("fee_shape_invalid");
  const maxFeePerGas = fees["maxFeePerGas"];
  const maxPriorityFeePerGas = fees["maxPriorityFeePerGas"];
  if (maxFeePerGas <= 0n || maxPriorityFeePerGas > maxFeePerGas) return refuse("fee_shape_invalid");
  if (maxFeePerGas > policy.maxGasPriceWei) return refuse("gas_price_over_cap");
  if (facts.headFresh !== true) return refuse("head_unverified");
  const form = facts.form;
  if (form === undefined || !isFeeFormShape(form)) return refuse("l1_form_unreadable");
  if (form.operatorFeeScalar !== 0n || form.operatorFeeConstant !== 0n) return refuse("operator_fee_nonzero");
  if (!isAcceptedFeeForm(form) || facts.startForm === undefined || !isFeeFormShape(facts.startForm) || !sameFeeForm(form, facts.startForm)) return refuse("l1_form_changed");
  const upper = facts.l1UpperBoundWei;
  if (!isUint(upper) || upper <= 0n) return refuse("l1_fee_unreadable");
  const l1Wei = mainnetL1ReservationOf(upper, policy.l1EscalationBlocks);
  if (l1Wei > policy.l1FeeReserveMaxWei) return refuse("l1_fee_over_cap");
  const executionWei = gasLimit * maxFeePerGas;
  const totalWei = executionWei + l1Wei;
  const spent = facts.spentWei;
  const cap = facts.capWei;
  if (!isUint(spent)) return refuse("cumulative_cap");
  if (!isUint(cap) || spent + totalWei > cap) return refuse("cumulative_cap");
  const balance = facts.balanceWei;
  if (!isUint(balance)) return refuse("balance_unreadable");
  const funded = facts.fundedWei;
  if (!isUint(funded) || funded > policy.maxFundedWei) return refuse("funded_frame_exceeded");
  if (facts.balanceHold !== false || !isUint(facts.exactSpentWei) || !isUint(facts.unresolvedReservedWei)) return refuse("balance_unexplained");
  if (!balanceExplainedOf(balance, funded, facts.exactSpentWei, facts.unresolvedReservedWei)) return refuse("balance_unexplained");
  if (balance < totalWei) return refuse("balance_below_reservation");
  const margin = policy.readinessMarginTransactions * (policy.maxGasPerTransaction * maxFeePerGas + l1Wei);
  if (spent + margin > cap) return refuse("readiness_margin_cap");
  if (balance < margin) return refuse("readiness_margin_balance");
  return { ok: true, reservation: { gasLimit, maxFeePerGas, maxPriorityFeePerGas, executionWei, l1Wei, totalWei } };
}

/** 費用の止め（送った後に receipt から費用を決められない。新しい送信を止め、予約を数えたまま、原因を記録した運用者の解決だけが解く）。 */
export type MainnetCostStop = "receipt_shape_unverifiable" | "receipt_binding_mismatch" | "l1_fee_missing" | "operator_fee_nonzero" | "cost_above_reservation" | "reservation_unverifiable";

/** 予約の数の欄が全て bigint（0 以上）で、成分の計算が合うか（実行の分 = gas の上限 × 値段、合計 = 実行 + L1、優先分 ≤ 値段）。 */
function isConsistentReservation(reservation: unknown): reservation is MainnetReservation {
  if (!isRecord(reservation)) return false;
  const fields = ["gasLimit", "maxFeePerGas", "maxPriorityFeePerGas", "executionWei", "l1Wei", "totalWei"] as const;
  if (!fields.every((name) => isUint(reservation[name]))) return false;
  const r = reservation as unknown as MainnetReservation;
  return r.executionWei === r.gasLimit * r.maxFeePerGas && r.totalWei === r.executionWei + r.l1Wei && r.maxPriorityFeePerGas <= r.maxFeePerGas;
}

/** 1 件ごとの費用の記録（値付けの材料。欄はちょうどこれだけで、鍵・署名・token・RPC の URL・支払いの鍵は入れない）。 */
export interface MainnetCostRecord {
  readonly v: 1;
  readonly network: string;
  readonly caller: "router";
  readonly transaction: string;
  readonly blockNumber: string;
  readonly blockHash: string;
  readonly outcome: "settled" | "reverted";
  readonly gasUsed: string;
  readonly effectiveGasPriceWei: string;
  readonly executionWei: string;
  readonly l1FeeWei: string;
  readonly totalWei: string;
  readonly reservedExecutionWei: string;
  readonly reservedL1Wei: string;
  readonly latencyMs: number;
}
/** receipt を結び付ける相手（記録した取引の hash・署名者）と、その取引の予約。 */
export interface MainnetCostExpectation {
  readonly network: string;
  readonly hash: string;
  readonly signer: string;
  readonly reservation: MainnetReservation;
}

/** JSON-RPC の数量（`0x` と、先頭の 0 の無い hex。uint256 の桁まで）。 */
const RPC_QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/;

function rpcQuantityOf(value: unknown): bigint | undefined {
  return typeof value === "string" && RPC_QUANTITY.test(value) ? BigInt(value) : undefined;
}

/** 欄が無い（own でない・`undefined`・`null`）か。 */
function absentField(record: Record<string, unknown>, name: string): boolean {
  return !Object.prototype.hasOwnProperty.call(record, name) || record[name] === undefined || record[name] === null;
}

/**
 * receipt（JSON-RPC の生の object）から 1 件の費用の記録を作る。決められなければ止めの原因:
 * - 形（`receipt_shape_unverifiable`）: object でない、hash・block・署名者・状態・gas・値段・L1 の欄の形が違う、運用者の手数料の欄の形が違う。
 * - 運用者の手数料（`operator_fee_nonzero`）: 欄があって 0 でない（receipt に額が載らない）。
 * - 結び付け（`receipt_binding_mismatch`）: 取引の hash・送った署名者が記録と違う。
 * - **L1 の欄の欠け（`l1_fee_missing`）: `l1Fee` が無い・null。0 と読まない**（P-T0 (5)）。
 * - 予約の超過（`cost_above_reservation`）: gas の量 > gas の上限、値段 > `maxFeePerGas`、実行の分 > 予約、L1 の分 > 予約（成分ごと）。
 * - 予約の形（`reservation_unverifiable`。最初に見る）: 予約の数の欄が bigint（0 以上）でない・成分の計算が合わない。
 * 写す欄は決まったものだけ（receipt の余分な欄は写さない）。
 */
export function mainnetCostRecordOf(input: { readonly receipt: unknown; readonly expected: MainnetCostExpectation; readonly latencyMs: number }): { readonly ok: true; readonly record: MainnetCostRecord } | { readonly ok: false; readonly cause: MainnetCostStop } {
  const stop = (cause: MainnetCostStop): { readonly ok: false; readonly cause: MainnetCostStop } => ({ ok: false, cause });
  // 比べる前に、予約の側の数の欄と成分の計算を確かめる（欠け・NaN・number を記録に写さない: Codex R2 should-fix (b)）。
  if (!isConsistentReservation(input.expected?.reservation)) return stop("reservation_unverifiable");
  const r = input.receipt;
  if (!isRecord(r)) return stop("receipt_shape_unverifiable");
  const hash = r["transactionHash"];
  const blockHash = r["blockHash"];
  const from = r["from"];
  const status = r["status"];
  const blockNumber = rpcQuantityOf(r["blockNumber"]);
  const gasUsed = rpcQuantityOf(r["gasUsed"]);
  const price = rpcQuantityOf(r["effectiveGasPrice"]);
  if (typeof hash !== "string" || !BYTES32.test(hash) || typeof blockHash !== "string" || !BYTES32.test(blockHash) || typeof from !== "string" || !ADDRESS.test(from)) return stop("receipt_shape_unverifiable");
  if ((status !== "0x1" && status !== "0x0") || blockNumber === undefined || gasUsed === undefined || price === undefined) return stop("receipt_shape_unverifiable");
  if (!Number.isSafeInteger(input.latencyMs) || input.latencyMs < 0) return stop("receipt_shape_unverifiable");
  for (const name of ["operatorFeeScalar", "operatorFeeConstant"]) {
    if (absentField(r, name)) continue;
    const value = rpcQuantityOf(r[name]);
    if (value === undefined) return stop("receipt_shape_unverifiable");
    if (value !== 0n) return stop("operator_fee_nonzero");
  }
  if (hash.toLowerCase() !== input.expected.hash.toLowerCase() || from.toLowerCase() !== input.expected.signer.toLowerCase()) return stop("receipt_binding_mismatch");
  if (absentField(r, "l1Fee")) return stop("l1_fee_missing");
  const l1Fee = rpcQuantityOf(r["l1Fee"]);
  if (l1Fee === undefined) return stop("receipt_shape_unverifiable");
  const reservation = input.expected.reservation;
  const executionWei = gasUsed * price;
  if (gasUsed > reservation.gasLimit || price > reservation.maxFeePerGas || executionWei > reservation.executionWei || l1Fee > reservation.l1Wei) return stop("cost_above_reservation");
  return {
    ok: true,
    record: {
      v: 1,
      network: input.expected.network,
      caller: "router",
      transaction: hash.toLowerCase(),
      blockNumber: blockNumber.toString(),
      blockHash: blockHash.toLowerCase(),
      outcome: status === "0x1" ? "settled" : "reverted",
      gasUsed: gasUsed.toString(),
      effectiveGasPriceWei: price.toString(),
      executionWei: executionWei.toString(),
      l1FeeWei: l1Fee.toString(),
      totalWei: (executionWei + l1Fee).toString(),
      reservedExecutionWei: reservation.executionWei.toString(),
      reservedL1Wei: reservation.l1Wei.toString(),
      latencyMs: input.latencyMs,
    },
  };
}

/**
 * 記録した費用と、後で読み直した receipt を比べる（P-T9c の復旧が使う。設計 §5.2「置き換え・載り直し・gas の勘定の変化を見抜ける」）。
 * 同じなら `undefined`。receipt が無い・block（番号か hash）・取引が違う → `inclusion_changed`。結果・gas・値段・L1 の分が違う → `cost_changed`。
 * 読み直した receipt から費用を決められない → その止めの原因（L1 の欄の欠けを含む）。
 */
export function mainnetCostChangeOf(record: MainnetCostRecord, later: unknown, expected: MainnetCostExpectation): undefined | "inclusion_changed" | "cost_changed" | MainnetCostStop {
  if (later === undefined || later === null) return "inclusion_changed";
  const again = mainnetCostRecordOf({ receipt: later, expected, latencyMs: record.latencyMs });
  if (!again.ok) return again.cause;
  const now = again.record;
  if (now.transaction !== record.transaction || now.blockHash !== record.blockHash || now.blockNumber !== record.blockNumber) return "inclusion_changed";
  if (now.outcome !== record.outcome || now.gasUsed !== record.gasUsed || now.effectiveGasPriceWei !== record.effectiveGasPriceWei || now.l1FeeWei !== record.l1FeeWei || now.executionWei !== record.executionWei) return "cost_changed";
  return undefined;
}

/** mainnet の journal の費用の欄（行の種類は足さない。今の行に成分の欄を足すだけ）。 */
interface MainnetIntentCost {
  readonly executionWei: bigint;
  readonly l1Wei: bigint;
}

/**
 * mainnet の形の journal の費用の検査（起動時。`checkGasJournal` の後）。違えば `StartupError`（決まった文）:
 * - `journal_network_mismatch`: 上限・意図の行の network が核の network でない。
 * - `journal_malformed`: 上限を上げる行・運用者の解決の行に理由（原因）が無い（空白だけ・制御文字・長すぎ）。運用者の解決の実費の欄の形が違う。
 * - `journal_cost_unverifiable`: 意図の行に予約の成分（`executionReservedWei`・`l1ReservedWei`。どちらも正）が無い・和が予約と違う。
 *   確定・revert の行に実費の成分（`executionWei`・`l1FeeWei`）が無い（**L1 の欠けを 0 と読まない**）・和が実費と違う・成分が予約の成分を超える・意図が無い。
 * - 入れた額: `gas_cap_init` に `fundedWei` が無い・形が違う、`gas_cap_raise` に正の欄（上限・入れた額・損失）が 1 つも無い → `journal_malformed`。
 *   入れた額の通算（`fundedWei` + Σ `addFundedWei`）が枠を超える → `gas_funded_over_frame`。
 * - 署名者: `gas_cap_init` に `signer` が無い・形が違う → `journal_malformed`。上限の行の `signer` が `gas_cap_init` と違う → `gas_signer_mismatch`。
 * - 残高の保留（Codex R6 A）: 保留の行の形（範囲と見た残高。範囲の内・額の欄つき・`clearsHold` の欄は `journal_malformed`）、記録の範囲と
 *   違う範囲・保留の後の上限の行（2 つ目の保留・上限・入れた額・損失。解く道は無い）は `journal_transition_invalid`。
 *   範囲の端が負になった後（後の行で戻っても）は、保留の行の無い上限の行を受けない（`journal_transition_invalid`）。その後の保留の行は
 *   範囲の内の残高でもよく、端は負のまま（符号つき）記録する（Codex R7 #2 (a)。起動と道具はこの時、保留の行を書いて断る）。
 * - 鍵ごとの実費は下がらない: 運用者の解決が記録した実費を下げる・遅れた receipt が運用者の記録した実費を下げる（`journal_transition_invalid`）。
 * - `journal_transition_invalid`（鍵ごとの遷移と取引の同一性。再生で数える額を下げる・保留を解く道を作らない: Codex R1 #2）:
 *   意図の鍵が意図の取引（network・asset・from・nonce）と合わない。中止した鍵でない鍵の 2 つ目の意図。意図の無い鍵の行。
 *   2 つ目の終端の結果（確定・revert）。送った取引（`submitted` の hash）と違う結果・違う 2 つ目の `submitted`・結果と違う遅れた `submitted`。
 *   送った・結果のある・運用者が解決した鍵の `aborted_before_send`。中止した鍵の結果・`submitted`・運用者の解決。
 *   署名者（送った鍵）は行に無いので再生では確かめられない（receipt の結び付けで P-T9c が確かめる）。
 */
/** mainnet の形の行の署名者（小文字の 0x + 40 桁）。 */
export const MAINNET_SIGNER_PATTERN = /^0x[0-9a-f]{40}$/;

/** journal の検査の後の状態（停止中の道具が、読んだ残高を記録の範囲と比べる: Codex R6 A）。 */
export interface MainnetJournalState {
  /** 残高の保留の行がある（この journal と署名者は以後ずっと使わない）。 */
  readonly retired: boolean;
  /** 保留の行の前に、範囲の端が負になった（それ自体が食い違い。起動と道具は保留の行を書いて断る: Codex R7 #2 (a)）。 */
  readonly negative: boolean;
  /** 記録の範囲 [下端, 上端]（入れた額のある時。無い時は 0 からの値）。 */
  readonly expectedLowWei: bigint;
  readonly expectedHighWei: bigint;
}

/**
 * mainnet の形の 1 行を書く前の検査（核の追記と停止中の道具が使う: Codex R7 #2 (b)）。その行を足した journal を起動と同じ検査に掛け、
 * 保留の行でないのに範囲の端が負になる・負のままなら `journal_transition_invalid`（運用者の実費・receipt・意図。損失は
 * `gas_correction_inconsistent`）。負の端の記録に足せるのは保留の行（退役）だけ。
 */
export function checkMainnetAppend(records: readonly JournalRecord[], row: JournalRecord, network: string): MainnetJournalState {
  const after = checkMainnetGasJournal([...records, row], network);
  if (!after.retired && after.negative) throw new StartupError("journal_transition_invalid");
  return after;
}

export function checkMainnetGasJournal(records: readonly JournalRecord[], network: string, maxFundedWei: bigint = STAGE_A_APPROVED.gas.maxFundedWei): MainnetJournalState {
  const unverifiable = (): never => {
    throw new StartupError("journal_cost_unverifiable");
  };
  const malformed = (): never => {
    throw new StartupError("journal_malformed");
  };
  const invalid = (): never => {
    throw new StartupError("journal_transition_invalid");
  };
  const amount = (value: unknown, positive: boolean): bigint => {
    if (typeof value !== "string" || !CANONICAL_UINT.test(value)) return unverifiable();
    const wei = BigInt(value);
    if (positive && wei <= 0n) return unverifiable();
    return wei;
  };
  const optionalWei = (value: unknown): bigint => {
    if (value === undefined) return 0n;
    if (typeof value !== "string" || !CANONICAL_UINT.test(value)) return malformed();
    return BigInt(value);
  };
  const intents = new Map<string, MainnetIntentCost>();
  /** 鍵ごとの遷移（意図の後の行の順を確かめる）。 */
  const transitions = new Map<string, { aborted: boolean; submitted?: string; terminal?: string; operator: boolean }>();
  let funded = 0n;
  /** `gas_cap_init` の署名者（以後の上限の行は全てこれと同じ: Codex R3 #3）。 */
  let initSigner: string | undefined;
  /** 残高の保留の行があったか（以後この journal は使わない。解く行は無い: Codex R6 A）。 */
  let retired = false;
  /** 範囲の端が負になったか（保留の行が来るまで消えない: Codex R7 #2 (a)）。 */
  let negative = false;
  /** 保留の行の範囲の端（負も書く。正規の符号つきの整数）。 */
  const signedWei = (value: unknown): bigint => {
    if (typeof value !== "string" || !CANONICAL_INT.test(value)) return malformed();
    return BigInt(value);
  };
  /**
   * 勘定の範囲の下端を求めるための再生（核の `balanceLedgerOf` と同じ決まり）: 鍵ごとの予約と最後の実費、まだ未解決か。
   * 下端 = 入れた額 − 記録した損失 − Σ実費 − Σ（実費の無い未解決の鍵の予約）。
   */
  const ledger = new Map<string, { reserved: bigint; actual?: bigint; open: boolean }>();
  let lossTotal = 0n;
  /** 記録の範囲（核の `expectedRangeOf` と同じ）: 上端 = 入れた額 − 損失 − Σ実費、下端 = 上端 − Σ（実費の無い未解決の鍵の予約）。 */
  const rangeNow = (): { readonly low: bigint; readonly high: bigint } => {
    let high = funded - lossTotal;
    let unresolved = 0n;
    for (const entry of ledger.values()) {
      if (entry.actual !== undefined) high -= entry.actual;
      else if (entry.open) unresolved += entry.reserved;
    }
    return { low: high - unresolved, high };
  };
  const lowerBound = (): bigint => rangeNow().low;
  for (const record of records) {
    const raw = record as unknown as Record<string, unknown>;
    if ((record.type === "gas_cap_init" || record.type === "gas_cap_raise" || record.type === "submit_intent") && record.network !== network) throw new StartupError("journal_network_mismatch");
    switch (record.type) {
      case "gas_cap_init": {
        if (raw["fundedWei"] === undefined) malformed();
        if (typeof raw["signer"] !== "string" || !MAINNET_SIGNER_PATTERN.test(raw["signer"])) malformed();
        initSigner = raw["signer"] as string;
        funded += optionalWei(raw["fundedWei"]);
        if (funded > maxFundedWei) throw new StartupError("gas_funded_over_frame");
        break;
      }
      case "gas_cap_raise": {
        if (!isValidReason(record.reason)) malformed();
        if (raw["signer"] !== initSigner) throw new StartupError("gas_signer_mismatch");
        const add = optionalWei(raw["addWei"]);
        const addFunded = optionalWei(raw["addFundedWei"]);
        const loss = optionalWei(raw["lossWei"]);
        const required = (value: unknown): bigint => (value === undefined ? malformed() : optionalWei(value));
        // 解除の行は無い（R6 A: 保留を解く道を持たない）。
        if (raw["clearsHold"] !== undefined) malformed();
        // 保留の後は、上限の行を 1 つも受けない（2 つ目の保留・上限・入れた額・損失。以後この journal は使わない）。
        if (retired) invalid();
        if (raw["observedBalanceWei"] !== undefined) {
          // 保留の行: 見た残高と、その時の範囲だけを持つ（額の欄を持たない）。範囲の外を見た時か、範囲の端が負になった後（それ自体が
          // 食い違い: Codex R7 #2 (a)）だけ。範囲の端は負のまま記録する（符号つきの整数）。
          const observed = required(raw["observedBalanceWei"]);
          const low = signedWei(raw["expectedLowWei"]);
          const high = signedWei(raw["expectedHighWei"]);
          if (add !== 0n || raw["addFundedWei"] !== undefined || raw["lossWei"] !== undefined) malformed();
          if (low > high || (!negative && observed >= low && observed <= high)) malformed();
          // 行の範囲は、そこまでの記録の範囲（書き換えた範囲を受けない）。
          const range = rangeNow();
          if (low !== range.low || high !== range.high) invalid();
          retired = true;
        } else {
          if (raw["expectedLowWei"] !== undefined || raw["expectedHighWei"] !== undefined) malformed();
          if (add === 0n && addFunded === 0n && loss === 0n) malformed();
          // 範囲の端が負になった後は、保留の行の無い上限の行を受けない（入れた額で端を戻して起動させない: Codex R7 #2）。
          if (negative) invalid();
        }
        funded += addFunded;
        if (funded > maxFundedWei) throw new StartupError("gas_funded_over_frame");
        lossTotal += loss;
        // 訂正（損失・入れた額）は勘定の範囲の端を負にしない（入れた額を超える損失を受けない。切り詰めずに断る: Codex R4 should-fix）。
        if ((addFunded !== 0n || loss !== 0n) && lowerBound() < 0n) throw new StartupError("gas_correction_inconsistent");
        break;
      }
      case "submit_intent": {
        const executionWei = amount(raw["executionReservedWei"], true);
        const l1Wei = amount(raw["l1ReservedWei"], true);
        if (executionWei + l1Wei !== BigInt(record.gasReservedWei)) unverifiable();
        let expectedKey: string | undefined;
        try {
          expectedKey = [record.network, assetKeyOf(record.network, record.asset), String(record.from).toLowerCase(), String(record.nonce).toLowerCase()].join("|");
        } catch {
          expectedKey = undefined;
        }
        if (expectedKey !== record.key) invalid();
        const before = transitions.get(record.key);
        if (before !== undefined && !before.aborted) invalid();
        transitions.set(record.key, { aborted: false, operator: false });
        intents.set(record.key, { executionWei, l1Wei });
        ledger.set(record.key, { reserved: executionWei + l1Wei, open: true });
        break;
      }
      case "submitted": {
        const t = transitions.get(record.key);
        if (t === undefined || t.aborted) return invalid();
        const hash = record.hash.toLowerCase();
        if (t.submitted !== undefined && t.submitted !== hash) invalid();
        if (t.terminal !== undefined && t.terminal !== hash) invalid();
        t.submitted = hash;
        break;
      }
      case "settled":
      case "reverted": {
        const reserved = intents.get(record.key);
        if (reserved === undefined) return unverifiable();
        const executionWei = amount(raw["executionWei"], false);
        const l1FeeWei = amount(raw["l1FeeWei"], false);
        if (executionWei + l1FeeWei !== BigInt(record.gasUsedWei) || executionWei > reserved.executionWei || l1FeeWei > reserved.l1Wei) unverifiable();
        const t = transitions.get(record.key);
        if (t === undefined || t.aborted || t.terminal !== undefined) return invalid();
        const hash = record.hash.toLowerCase();
        if (t.submitted !== undefined && t.submitted !== hash) invalid();
        t.terminal = hash;
        // 鍵ごとの実費は下がらない（運用者の記録した実費より小さい遅れた receipt を受けない: Codex R6 B）。
        const before = ledger.get(record.key)?.actual;
        if (before !== undefined && BigInt(record.gasUsedWei) < before) invalid();
        ledger.set(record.key, { reserved: reserved.executionWei + reserved.l1Wei, actual: BigInt(record.gasUsedWei), open: false });
        break;
      }
      case "aborted_before_send": {
        const t = transitions.get(record.key);
        if (t === undefined || t.aborted || t.submitted !== undefined || t.terminal !== undefined || t.operator) return invalid();
        t.aborted = true;
        const entry = ledger.get(record.key);
        if (entry !== undefined) entry.open = false;
        break;
      }
      case "resolved_by_operator": {
        if (!isValidReason(record.reason)) malformed();
        const used = raw["gasUsedWei"];
        if (used !== undefined && (typeof used !== "string" || !CANONICAL_UINT.test(used))) malformed();
        const t = transitions.get(record.key);
        if (t === undefined || t.aborted) return invalid();
        t.operator = true;
        const entry = ledger.get(record.key);
        if (entry !== undefined) {
          // 運用者の解決は記録した実費を下げない（下げれば、確かめた支出が勘定から消える: Codex R5 should-fix (b)）。
          if (typeof used === "string" && entry.actual !== undefined && BigInt(used) < entry.actual) invalid();
          entry.open = false;
          if (typeof used === "string") entry.actual = BigInt(used);
        }
        break;
      }
      default:
        break;
    }
    // 範囲の端が負（記録が入れた額で説明できない）になったことは消えない（後の行で端が戻っても: Codex R7 #2 (a)）。
    if (!retired && rangeNow().low < 0n) negative = true;
  }
  const range = rangeNow();
  return { retired, negative, expectedLowWei: range.low, expectedHighWei: range.high };
}

/* ──────────────────────────────────────────────────────────────────────────────
 * 要求・応答
 * ────────────────────────────────────────────────────────────────────────────── */

export interface FacilitatorRequest {
  readonly method: string;
  /** path（query を含んでよい。query は拒む）。 */
  readonly url: string;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body: string;
  /** 呼び出し元の取り消し（接続の切断）。 */
  readonly signal?: AbortSignal;
}

export interface FacilitatorResponse {
  readonly status: number;
  readonly body: unknown;
}

export interface HttpGuard {
  readonly token: string;
  /** bind した port（`Host` は `127.0.0.1:<port>` だけ）。 */
  readonly port: () => number;
  /** mainnet の形の枠だけ: 準備の口（`/ready`・`/supported`）の token。`token`（verify・settle）と違う値。無ければ準備の口は全て 403。 */
  readonly readinessToken?: string;
}

/* ──────────────────────────────────────────────────────────────────────────────
 * 形の検査
 * ────────────────────────────────────────────────────────────────────────────── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** EIP-3009 の authorization（形だけ確かめたもの）。 */
interface Authorization {
  readonly from: Hex;
  readonly to: Hex;
  readonly value: bigint;
  readonly validAfter: bigint;
  readonly validBefore: bigint;
  readonly nonce: Hex;
}

/** 手順 1 を通った要求（どの authorization か特定できる）。 */
interface Identified {
  readonly paymentPayload: Record<string, unknown>;
  readonly requirements: Record<string, unknown>;
  readonly network: string;
  readonly asset: Hex;
  readonly authorization: Authorization;
  readonly signature: Hex;
  readonly key: string;
  readonly fingerprint: string;
}

type Check<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string };

function fail<T>(reason: string): Check<T> {
  return { ok: false, reason };
}

/** 手順 1: JSON の形・network・資産・EIP-3009 の authorization が読めること（SDK・RPC の前）。 */
function identify(bodyJson: unknown, enabled: ReadonlySet<string>, table: readonly KnownNetwork[]): Check<Identified> {
  if (!isRecord(bodyJson)) return fail("malformed_request");
  if (bodyJson["x402Version"] !== 2) return fail("unsupported_x402_version");
  const paymentPayload = bodyJson["paymentPayload"];
  const requirements = bodyJson["paymentRequirements"];
  if (!isRecord(paymentPayload) || !isRecord(requirements)) return fail("malformed_request");
  if (paymentPayload["x402Version"] !== 2) return fail("unsupported_x402_version");
  const network = requirements["network"];
  if (typeof network !== "string" || !enabled.has(network)) return fail("network_not_enabled");
  const entry = knownNetworkOf(table, network);
  const asset = requirements["asset"];
  const known = entry === undefined || typeof asset !== "string" || !ADDRESS.test(asset) ? undefined : knownAssetOf(entry, asset);
  // 資産ごとの rail の上書き（zUSDC は `subetha-exact` だけ）: x402 で受けない資産は扱わない。
  const accepts = entry !== undefined && known !== undefined && inboundRailsOf(entry, known).includes("x402");
  if (typeof asset !== "string" || !accepts) return fail("asset_not_in_table");
  const inner = paymentPayload["payload"];
  if (!isRecord(inner)) return fail("malformed_payload");
  const authorization = inner["authorization"];
  const signature = inner["signature"];
  if (!isRecord(authorization) || typeof signature !== "string") return fail("malformed_payload");
  const keys = Object.keys(authorization);
  if (keys.length !== AUTHORIZATION_KEYS.length || !AUTHORIZATION_KEYS.every((k) => keys.includes(k))) return fail("malformed_authorization");
  const { from, to, value, validAfter, validBefore, nonce } = authorization;
  if (typeof from !== "string" || !ADDRESS.test(from) || typeof to !== "string" || !ADDRESS.test(to) || typeof nonce !== "string" || !BYTES32.test(nonce)) {
    return fail("malformed_authorization");
  }
  for (const n of [value, validAfter, validBefore]) {
    if (typeof n !== "string" || !CANONICAL_UINT.test(n)) return fail("malformed_authorization");
  }
  const parsed: Authorization = {
    from: from as Hex,
    to: to as Hex,
    value: BigInt(value as string),
    validAfter: BigInt(validAfter as string),
    validBefore: BigInt(validBefore as string),
    nonce: nonce as Hex,
  };
  const key = [network, assetKeyOf(network, asset), from.toLowerCase(), nonce.toLowerCase()].join("|");
  const fingerprint = `sha256:${createHash("sha256").update(stableJson({ paymentPayload, paymentRequirements: requirements }), "utf8").digest("hex")}`;
  return { ok: true, value: { paymentPayload, requirements, network, asset: asset as Hex, authorization: parsed, signature: signature as Hex, key, fingerprint } };
}

/**
 * 手順 5（と verify の前段）: 束縛・時間の検査。`nowMs` は呼び出し側の時計。
 * `maxAmount` は額の上限（testnet は `MAX_AMOUNT`、mainnet の形の枠は束の受信の上限）。`nowMs` が `undefined` なら時刻の検査をしない
 * （mainnet の形の settle は、束縛を照合より前に、時刻を照合より後に見る。期限の切れた authorization の照合はできるまま）。
 */
function checkBinding(id: Identified, table: readonly KnownNetwork[], allowlist: ReadonlySet<string>, nowMs: number | undefined, marginMs: number, maxAmount: bigint = MAX_AMOUNT): Check<undefined> {
  const { requirements, paymentPayload, authorization } = id;
  if (requirements["scheme"] !== "exact") return fail("unsupported_scheme");
  const entry = knownNetworkOf(table, id.network);
  const known = entry === undefined ? undefined : knownAssetOf(entry, id.asset);
  if (known?.domain === undefined) return fail("asset_not_in_table");
  const extra = requirements["extra"];
  if (!isRecord(extra)) return fail("missing_eip712_domain");
  if (extra["name"] !== known.domain.name || extra["version"] !== known.domain.version) return fail("eip712_domain_mismatch");
  for (const k of Object.keys(extra)) if (!ALLOWED_EXTRA_KEYS.has(k)) return fail("unexpected_extra_key");
  if (extra["assetTransferMethod"] !== undefined && extra["assetTransferMethod"] !== "eip3009") return fail("unsupported_transfer_method");
  // payload の形: EIP-3009 の authorization と 65 バイトの署名だけ（Permit2・EIP-6492・extensions は拒む）。
  for (const k of Object.keys(paymentPayload)) if (!ALLOWED_PAYMENT_PAYLOAD_KEYS.has(k)) return fail("unexpected_payload_key");
  const extensions = paymentPayload["extensions"];
  if (extensions !== undefined && !(isRecord(extensions) && Object.keys(extensions).length === 0)) return fail("extensions_not_supported");
  if (paymentPayload["scheme"] !== undefined && paymentPayload["scheme"] !== "exact") return fail("unsupported_scheme");
  if (paymentPayload["network"] !== undefined && paymentPayload["network"] !== id.network) return fail("network_mismatch");
  const inner = paymentPayload["payload"] as Record<string, unknown>;
  for (const k of Object.keys(inner)) if (!ALLOWED_PAYLOAD_KEYS.has(k)) return fail("unexpected_payload_key");
  if (inner["challengeNonce"] !== undefined && inner["challengeNonce"] !== extra["challengeNonce"]) return fail("challenge_nonce_mismatch");
  if (!SIGNATURE_65.test(id.signature)) return fail("unsupported_signature");
  const amount = requirements["amount"];
  if (typeof amount !== "string" || !CANONICAL_UINT.test(amount) || BigInt(amount) === 0n || BigInt(amount) > maxAmount) return fail("amount_out_of_range");
  if (authorization.value !== BigInt(amount)) return fail("value_mismatch");
  const payTo = requirements["payTo"];
  if (typeof payTo !== "string" || !ADDRESS.test(payTo) || authorization.to.toLowerCase() !== payTo.toLowerCase()) return fail("recipient_mismatch");
  if (!allowlist.has(payTo.toLowerCase())) return fail("recipient_not_allowed");
  if (stableJson(paymentPayload["accepted"]) !== stableJson(requirements)) return fail("accepted_mismatch");
  if (nowMs === undefined) return { ok: true, value: undefined };
  return checkValidBefore(id, nowMs, marginMs);
}

/** 時刻の検査（`validBefore` が今から `marginMs` 以上先）。 */
function checkValidBefore(id: Identified, nowMs: number, marginMs: number): Check<undefined> {
  if (id.authorization.validBefore * 1000n < BigInt(nowMs + marginMs)) return fail("valid_before_too_soon");
  return { ok: true, value: undefined };
}

/* ──────────────────────────────────────────────────────────────────────────────
 * 直列の待ち行列（network ごと）
 * ────────────────────────────────────────────────────────────────────────────── */

interface Waiter {
  readonly resolve: (entered: boolean) => void;
}

/** 時計の timer（試験は偽の時計で進める）。返り値は取り消し。 */
export type SetTimer = (fn: () => void, ms: number) => () => void;

export const realTimer: SetTimer = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  return () => clearTimeout(handle);
};

/** 裏の仕事の timer（process を生かさない）。 */
export const backgroundTimer: SetTimer = (fn, ms) => {
  const handle = setTimeout(fn, ms);
  handle.unref();
  return () => clearTimeout(handle);
};

/** 処理中 1 件 + 待ち `maxWaiting` 件。満杯は `undefined`。 */
export class SerialQueue {
  #busy = false;
  readonly #waiting: Waiter[] = [];
  constructor(
    readonly maxWaiting: number,
    readonly timer: SetTimer = realTimer,
  ) {}

  get waiting(): number {
    return this.#waiting.length;
  }

  /** 入れたら `true` で resolve。`cancelAfterMs` で待ちを諦めると `false`（順番が来ても入らない）。満杯なら `undefined`。 */
  enter(cancelAfterMs: number): Promise<boolean> | undefined {
    if (!this.#busy) {
      this.#busy = true;
      return Promise.resolve(true);
    }
    if (this.#waiting.length >= this.maxWaiting) return undefined;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const waiter: Waiter = {
        resolve: (entered) => {
          if (settled) return;
          settled = true;
          cancel();
          resolve(entered);
        },
      };
      const cancel = this.timer(() => {
        const index = this.#waiting.indexOf(waiter);
        if (index >= 0) this.#waiting.splice(index, 1);
        waiter.resolve(false);
      }, Math.max(0, cancelAfterMs));
      this.#waiting.push(waiter);
    });
  }

  leave(): void {
    const next = this.#waiting.shift();
    if (next === undefined) {
      this.#busy = false;
      return;
    }
    next.resolve(true);
  }
}

/* ──────────────────────────────────────────────────────────────────────────────
 * 補助
 * ────────────────────────────────────────────────────────────────────────────── */

export class DeadlineExceeded extends Error {
  constructor() {
    super("deadline exceeded");
    this.name = "DeadlineExceeded";
  }
}

/** `deadlineAt`（時計の ms）までに終わらなければ reject（下の呼び出しは止められないが、応答は期限の内に返す）。 */
function withDeadline<T>(promise: Promise<T>, clock: Clock, deadlineAt: number, timer: SetTimer = realTimer): Promise<T> {
  const remaining = deadlineAt - clock.now();
  if (remaining <= 0) {
    promise.catch(() => {});
    return Promise.reject(new DeadlineExceeded());
  }
  return new Promise<T>((resolve, reject) => {
    const cancel = timer(() => reject(new DeadlineExceeded()), remaining);
    promise.then(
      (value) => {
        cancel();
        resolve(value);
      },
      (error: unknown) => {
        cancel();
        reject(error);
      },
    );
  });
}

/* ──────────────────────────────────────────────────────────────────────────────
 * 診断（設計 `docs/rejection-reasons-design.md` §5・§13.1。タスク R-5）
 * ────────────────────────────────────────────────────────────────────────────── */

/** `rpc` の記録の `op`（`DIAG_OPS` の facilitator の節と同じ集合）。 */
export type FacilitatorRpcOp =
  | "authorization_state"
  | "block_number"
  | "block_timestamp"
  | "authorization_used_logs"
  | "receipt"
  | "wait_for_receipt"
  | "fees_per_gas"
  | "estimate_transfer_gas"
  | "native_balance"
  | "chain_id"
  | "transfer_with_authorization"
  | "reconcile"
  | "sdk_verify"
  | "sdk_read_contract"
  | "sdk_verify_typed_data"
  | "sdk_get_code";

// `cid` の入力の取り出し（`diagCidInputOf`）と CAIP-2 の形は `src/shared/diagnostics.ts` に移した（Router の受信の後回しの処理と同じ関数。タスク R-3）。
// 振る舞いは同じ。既存の import のために re-export する。
export { diagCidInputOf };

/** 本文の network（記録の `network` の欄。形の外は `undefined`）。 */
function diagNetworkOf(bodyJson: unknown): string | undefined {
  if (!isRecord(bodyJson)) return undefined;
  const requirements = bodyJson["paymentRequirements"];
  const network = isRecord(requirements) ? requirements["network"] : undefined;
  return typeof network === "string" && DIAG_NETWORK_SHAPE.test(network) ? network : undefined;
}

/** RPC の失敗の分類（§5.3）。`rpc` の記録の欄だけ（`classifyRpcSnapshot` の結果）。 */
export type RpcFailureClass = DiagRpcClass;

/**
 * 例外の写し（§5.3、hook の時点。Codex R-5 #2）。`cause` の連鎖を深さ 5 まで（自分を含めて 5 つ）辿り、各段で読むのは `name`・
 * （HTTP の段だけ）数値の `status`・数値の `code`・`cause` と型（`instanceof`）だけ。段ごとに `[種類, status か null, code か null]` の
 * primitive を平らに並べた配列にする（例外の object は持たない）。**文言は読まない**（viem の message・details は RPC の URL を含み得る）。
 * 分類（表の順の照合）は後回しの処理の `classifyRpcSnapshot`。
 */
export function rpcErrorSnapshotOf(error: unknown): DiagRpcErrorSnapshot {
  const out: Array<DiagRpcNodeKind | number | null> = [];
  let current: unknown = error;
  for (let depth = 0; depth < DIAG_RPC_SNAPSHOT_DEPTH && typeof current === "object" && current !== null; depth += 1) {
    const node = current as { readonly name?: unknown; readonly status?: unknown; readonly code?: unknown; readonly cause?: unknown };
    const name = node.name;
    const kind: DiagRpcNodeKind =
      current instanceof HttpRequestError || name === "HttpRequestError"
        ? "http"
        : current instanceof LimitExceededRpcError || name === "LimitExceededRpcError"
          ? "limit"
          : current instanceof TimeoutError || name === "TimeoutError"
            ? "timeout"
            : current instanceof DeadlineExceeded
              ? "deadline"
              : "plain";
    const status = kind === "http" ? node.status : undefined;
    const code = node.code;
    out.push(kind, typeof status === "number" ? status : null, typeof code === "number" ? code : null);
    current = node.cause;
  }
  return out;
}

/** 例外の分類（試験・運用の表示用。記録の経路は写しを積み、分類は後回しの処理で同じ `classifyRpcSnapshot`）。 */
export function classifyRpcError(error: unknown): RpcFailureClass {
  return classifyRpcSnapshot(rpcErrorSnapshotOf(error));
}

/** `observeRpc` が記録した例外（同じ例外を呼び出し側の `catch` で二重に記録しない）。 */
const observedRpcErrors = new WeakSet<object>();

function rpcCaptureOf(network: string, op: FacilitatorRpcOp, error: unknown): DiagCapture {
  return { stage: "rpc", network, op, rawRpc: rpcErrorSnapshotOf(error) };
}

/**
 * RPC の呼び出しを観測する（§5.3）。sink が `NOOP` なら `fn()` をそのまま返す。そうでなければ `fn()` が返した **同じ promise** を返し
 * （成功も失敗も、値・例外・tick は包まないときと同じ）、横の枝の `catch` で失敗を分類して `stage:"rpc"` を 1 回 push する。
 * 横の枝は呼び出しの時点の診断の scope で動く（`cid` が付く）。同期の throw は記録してから同じ例外を投げ直す。
 */
export function observeRpc<T>(sink: DiagnosticsSink, network: string, op: FacilitatorRpcOp, fn: () => Promise<T>): Promise<T> {
  if (sink === NOOP_DIAGNOSTICS) return fn();
  const note = (error: unknown): void => {
    try {
      if (typeof error === "object" && error !== null) observedRpcErrors.add(error);
    } catch {
      // WeakSet に入らない値（起こらない）は数えない。
    }
    safeEmit(sink, () => rpcCaptureOf(network, op, error));
  };
  let pending: Promise<T>;
  try {
    pending = fn();
  } catch (error) {
    note(error);
    throw error;
  }
  pending.catch(note);
  return pending;
}

/**
 * 呼び出し側の `catch` での RPC の失敗の記録（§5.1 の `rpc_unavailable` などの場所）。`observeRpc` が既に記録した例外は記録しない。
 * 締め切り（`withDeadline` の `DeadlineExceeded`）・注入の chain の I/O の例外はここで初めて見える。応答は変えない。
 */
function noteRpcFailure(sink: DiagnosticsSink, network: string, op: FacilitatorRpcOp, error: unknown): void {
  if (sink === NOOP_DIAGNOSTICS) return;
  if (typeof error === "object" && error !== null && observedRpcErrors.has(error)) return;
  safeEmit(sink, () => rpcCaptureOf(network, op, error));
}

/** chain の I/O の読み取り 8 つと送出を `observeRpc` で包む（sink が `NOOP` ならそのまま）。SDK の verify の中は `viemChainIo` が包む。 */
export function observedChainIo(network: string, io: ChainIo, sink: DiagnosticsSink): ChainIo {
  if (sink === NOOP_DIAGNOSTICS) return io;
  const r = io.reader;
  const w = io.writer;
  const reader: ChainReader = {
    authorizationState: (asset, from, nonce) => observeRpc(sink, network, "authorization_state", () => r.authorizationState(asset, from, nonce)),
    blockNumber: () => observeRpc(sink, network, "block_number", () => r.blockNumber()),
    blockTimestamp: (blockNumber) => observeRpc(sink, network, "block_timestamp", () => r.blockTimestamp(blockNumber)),
    authorizationUsedLogs: (asset, from, nonce, fromBlock, toBlock) => observeRpc(sink, network, "authorization_used_logs", () => r.authorizationUsedLogs(asset, from, nonce, fromBlock, toBlock)),
    receipt: (hash) => observeRpc(sink, network, "receipt", () => r.receipt(hash)),
    waitForReceipt: (hash, timeoutMs) => observeRpc(sink, network, "wait_for_receipt", () => r.waitForReceipt(hash, timeoutMs)),
    feesPerGas: () => observeRpc(sink, network, "fees_per_gas", () => r.feesPerGas()),
    estimateTransferGas: (call) => observeRpc(sink, network, "estimate_transfer_gas", () => r.estimateTransferGas(call)),
    ...(r.nativeBalance === undefined ? {} : { nativeBalance: (address: Hex) => observeRpc(sink, network, "native_balance", () => r.nativeBalance!(address)) }),
  };
  const writer: ChainWriter = {
    address: w.address,
    transferWithAuthorization: (args) => observeRpc(sink, network, "transfer_with_authorization", () => w.transferWithAuthorization(args)),
  };
  const chainCheck = io.chainCheck;
  return { ...io, reader, writer, ...(chainCheck === undefined ? {} : { chainCheck: () => observeRpc(sink, network, "chain_id", () => chainCheck()) }) };
}

/** 応答の本文から理由の欄（`invalidReason`・`errorReason`・`error` の順）。 */
function reasonFieldOf(body: Record<string, unknown>): "invalidReason" | "errorReason" | "error" | undefined {
  if (Object.prototype.hasOwnProperty.call(body, "invalidReason")) return "invalidReason";
  if (Object.prototype.hasOwnProperty.call(body, "errorReason")) return "errorReason";
  if (Object.prototype.hasOwnProperty.call(body, "error")) return "error";
  return undefined;
}

/**
 * verify・settle の応答の記録（§5.1 (3)）。手元の値（status・本文の理由の文字列の参照・経過時間）を写すだけ。理由の分類は後回しの処理で
 * 表と完全一致（`classifyReason`）。拒否（`isValid: false`・`success: false`）で理由の欄が無ければ `absent`。
 */
function responseCaptureOf(op: "verify" | "settle", response: FacilitatorResponse, startedAt: number, network: string | undefined): DiagCapture {
  const body = isRecord(response.body) ? response.body : {};
  const field = reasonFieldOf(body);
  const verdict =
    op === "verify"
      ? typeof body["isValid"] === "boolean"
        ? { response: body["isValid"] === true ? ("valid" as const) : ("invalid" as const) }
        : {}
      : typeof body["success"] === "boolean"
        ? { response: body["success"] === true ? ("ok" as const) : ("success_false" as const) }
        : {};
  const refused = op === "verify" ? body["isValid"] === false : body["success"] === false;
  const reason =
    field !== undefined
      ? { reasonField: field, rawReason: body[field] }
      : refused
        ? { reasonField: op === "verify" ? ("invalidReason" as const) : ("errorReason" as const), rawReason: null }
        : {};
  return { stage: op, httpStatus: response.status, ...(network === undefined ? {} : { network }), ...verdict, ...reason, elapsedMs: performance.now() - startedAt };
}

function topicAddressOf(topic: string | undefined): string | undefined {
  if (topic === undefined || !/^0x0{24}[0-9a-fA-F]{40}$/.test(topic)) return undefined;
  return `0x${topic.slice(26).toLowerCase()}`;
}

/** receipt の中で `Transfer(asset, from, to, value)` に一致する log の数。 */
export function matchingTransfers(receipt: ReceiptView, asset: string, from: string, to: string, value: bigint): number {
  let count = 0;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== asset.toLowerCase()) continue;
    if (log.topics.length !== 3 || log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC) continue;
    if (topicAddressOf(log.topics[1]) !== from.toLowerCase() || topicAddressOf(log.topics[2]) !== to.toLowerCase()) continue;
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(log.data) || BigInt(log.data) !== value) continue;
    count += 1;
  }
  return count;
}

/**
 * settle の成功の応答。tx の hash は小文字の `0x` と 64 桁の hex にそろえて返す（Router の読み方は小文字の形だけを成功と読む）。
 * 形の違う hash（照合・journal から来たもの）は成功にしない: 500 `authorization_used_unmatched`（Router は「結果を言えない」と読む）。
 */
function successReply(hash: string, network: string, from: string): FacilitatorResponse {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) return failure(500, "authorization_used_unmatched", network);
  return { status: 200, body: { success: true, transaction: hash.toLowerCase(), network, payer: from } };
}

function failure(status: number, errorReason: string, network?: string): FacilitatorResponse {
  return { status, body: { success: false, errorReason, ...(network === undefined ? {} : { network }) } };
}

function headerOf(headers: FacilitatorRequest["headers"], name: string): string | undefined {
  const value = headers[name];
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : value.join(",");
}

function sameToken(given: string, expected: string): boolean {
  // 長さを漏らさないよう hash 同士を比べる。
  const a = createHash("sha256").update(given, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

/* ── mainnet の形の HTTP の枠（タスク P-T9a。設計 §5.2「認証」・§6）: ここから */

const MAINNET_FRAME_PATHS: ReadonlyMap<string, "verify" | "settle" | "ready" | "supported"> = new Map([
  ["/verify", "verify"],
  ["/settle", "settle"],
  ["/ready", "ready"],
  ["/supported", "supported"],
]);
/** `Authorization: Bearer <token>`（空白 1 つ。token は空白を含まない）。 */
const BEARER = /^Bearer (\S+)$/;

/**
 * mainnet の形の枠の口と認証（`Origin`・`Host` は呼ぶ側で見た後）。
 * - path は `/verify`・`/settle`・`/ready`・`/supported` の完全一致だけ（query・余分な段・path の token は 404）。
 * - token は `Authorization: Bearer` の header だけ。verify・settle は `guard.token`、準備の口と `/supported` は `guard.readinessToken`（互いに使えない）。
 *   比較は hash 同士の一定時間の比較（`sameToken`）。token は記録・応答に出さない。違えば 403。
 */
function mainnetFrameRequest(request: FacilitatorRequest, guard: HttpGuard): { readonly op: "verify" | "settle" | "ready" | "supported" } | { readonly response: FacilitatorResponse } {
  const op = MAINNET_FRAME_PATHS.get(request.url);
  if (op === undefined) return { response: { status: 404, body: { error: "not_found" } } };
  const forbidden = { response: { status: 403, body: { error: "forbidden" } } } as const;
  // 2 つの token が揃わない（準備の token が無い・同じ値）guard では、どの口も開けない。
  const readiness = guard.readinessToken;
  if (readiness === undefined || sameToken(readiness, guard.token)) return forbidden;
  const given = BEARER.exec(headerOf(request.headers, "authorization") ?? "");
  const expected = op === "verify" || op === "settle" ? guard.token : readiness;
  if (given === null || !sameToken(given[1]!, expected)) return forbidden;
  const readOnly = op === "ready" || op === "supported";
  if (readOnly && request.method !== "GET") return { response: { status: 405, body: { error: "method_not_allowed" } } };
  return { op };
}

/* ── mainnet の形の HTTP の枠: ここまで */

/* ──────────────────────────────────────────────────────────────────────────────
 * 核
 * ────────────────────────────────────────────────────────────────────────────── */

type KeyStatus = "unresolved" | "settled" | "reverted" | "aborted" | "operator";

interface KeyState {
  status: KeyStatus;
  intent: Extract<JournalRecord, { type: "submit_intent" }>;
  hash?: string;
  /**
   * この鍵が gas の累計に入れている額（wei）。未解決・運用者の解決 = 予約、確定・revert = `gasUsedWei`、`aborted_before_send` = 0。
   * mainnet の形は、この鍵に記録した全ての額（予約・実費・運用者の実費）の最大で、決して下げない（中止だけ 0。送っていない）。
   */
  counted: bigint;
  /** mainnet の形だけ: この鍵に最後に記録した実費（結果・運用者の実費）。残高の勘定にはこれがちょうど入る（無ければ未記録）。 */
  actual?: bigint;
}

export interface EvmFacilitator {
  /** 起動時の journal の読み込みと未解決の照合。`handle` の前に 1 度だけ。 */
  start(): Promise<void>;
  /** HTTP の層を除いた要求の処理（認証・`Host`/`Origin` も見る）。 */
  handle(request: FacilitatorRequest, guard: HttpGuard): Promise<FacilitatorResponse>;
  /** 保留中の network（試験・運用の表示用）。 */
  heldNetworks(): readonly string[];
  /** network ごとの gas の累計（wei）。 */
  gasSpent(network: string): bigint;
  /** network ごとの有効な gas の上限（wei。`gas_cap_init` + Σ `gas_cap_raise`）。`start` の前・記録の無い network は `undefined`。 */
  gasCap(network: string): bigint | undefined;
  /**
   * graceful drain（タスク R-0）。`close()` の後の要求は 503 `draining`。`outstanding()` は進行中の要求と、要求が返った後も続く仕事
   * （期限の後に返る送出の結果を journal に書く続き、締め切りで見捨てた journal の書き込み）の数。`idle(ms)` は 0 になれば true、上限で false。
   */
  readonly drain: { close(): void; outstanding(): number; idle(timeoutMs: number): Promise<boolean> };
}

/** mainnet の形の核（`createEvmFacilitator` が枠つきで組んだものだけ。外から足せない）。`listenFacilitator` が bind と token の決まりに使う。 */
const MAINNET_CORES = new WeakSet<EvmFacilitator>();
/**
 * `createEvmFacilitator` が組んだ核の全部（testnet も組み立てで入る）。`listenFacilitator` はここにある object だけを listen する
 * （写し・`Object.assign`・Proxy・包む object は入っていないので、種別によらず listen の前に拒む。fail closed）。
 */
const REGISTERED_CORES = new WeakSet<EvmFacilitator>();
/** 組み立ての時に捕まえた核の口（`listenFacilitator` はこれだけで答え、object の今の `handle` は読まない）。 */
const REGISTERED_HANDLERS = new WeakMap<EvmFacilitator, EvmFacilitator["handle"]>();

/** mainnet の形の核の listen の許可（起動の確かめと確かめ直しを通った後にだけ足す。1 回の listen で消える）。 */
interface MainnetListenGrant {
  readonly clock: Clock;
  readonly untilMs: number;
  /** bind の直前の確かめ直し（chain の頭がまだ正規で新しい）。落ちれば投げる。 */
  readonly recheck: () => Promise<void>;
}
const MAINNET_LISTEN_GRANTS = new WeakMap<EvmFacilitator, MainnetListenGrant>();

/**
 * 試験の入口（`tools/evm-facilitator-mainnet.ts`）が、起動の確かめと journal の後の確かめ直しを通った直後にだけ呼ぶ。`validMs` の間、1 回の listen を許す。
 * mainnet の形の核でなければ投げる。この関数は同じ process の中の呼び出しを止めない（守るのは、確かめずに組んだ核をうっかり listen すること）。
 */
export function grantMainnetListen(facilitator: EvmFacilitator, grant: { readonly clock: Clock; readonly validMs: number; readonly recheck: () => Promise<void> }): void {
  if (!MAINNET_CORES.has(facilitator)) throw new Error("mainnet frame: the listen grant is only for a mainnet core");
  if (!(grant.validMs > 0)) throw new Error("mainnet frame: the listen grant needs a positive window");
  MAINNET_LISTEN_GRANTS.set(facilitator, { clock: grant.clock, untilMs: grant.clock.now() + grant.validMs, recheck: grant.recheck });
}

/** 試験の入口の閉じる手順だけが呼ぶ: listen の許可を取り消す（閉じた核は以後 listen できない。何度呼んでもよい）。 */
export function revokeMainnetListen(facilitator: EvmFacilitator): void {
  MAINNET_LISTEN_GRANTS.delete(facilitator);
}

/** 復帰の対象にしない保留の理由: 確定した不一致と、journal の書き込みの失敗（途中の行が残り得る）。 */
const NOT_RECOVERABLE: ReadonlySet<string> = new Set(["transfer_mismatch", "journal_write_failed"]);

export function createEvmFacilitator(options: EvmFacilitatorOptions): EvmFacilitator {
  const clock = options.clock ?? { now: () => Date.now() };
  const timer = options.timer ?? realTimer;
  const within = <T>(promise: Promise<T>, deadlineAt: number): Promise<T> => withDeadline(promise, clock, deadlineAt, timer);
  const deadlinesOf = options.deadlinesOf ?? defaultDeadlinesOf;
  const log: Logger = options.log ?? (() => {});
  const table = options.knownNetworks ?? KNOWN_NETWORKS;
  const diagnostics = options.diagnostics ?? NOOP_DIAGNOSTICS;
  const enabled = new Set(options.networks);
  const frame = coreFrameOf(options.frame);
  if (frame !== undefined) {
    // 有効な network は核の network ちょうど 1 つで、表で `mainnet`（testnet との混在・testnet だけ・ほかの network を拒む）。
    const entry = knownNetworkOf(table, frame.network);
    if (entry?.environment !== "mainnet" || enabled.size !== 1 || !enabled.has(frame.network) || SELF_FACILITATOR_NETWORKS.has(frame.network)) {
      throw new Error("mainnet frame: the networks must be exactly the frame's mainnet network (mixed with testnet or another network)");
    }
    // 受取先は Router の受取先ちょうど 1 つ（network ごとの一覧は使わない）。
    if (new Set(options.payToAllowlist.map((a) => a.toLowerCase())).size !== 1 || options.payToAllowlistByNetwork !== undefined) {
      throw new Error("mainnet frame: needs exactly one payTo");
    }
  }
  for (const network of enabled) {
    if (frame === undefined && !SELF_FACILITATOR_NETWORKS.has(network)) throw new Error(`network ${network} is not one of the EVM testnets`);
    if (!options.chains.has(network)) throw new Error(`no chain I/O for ${network}`);
  }
  const maxAmount = frame?.maxAmount ?? MAX_AMOUNT;
  /** mainnet の形の gas の方針（核が承認した値から持つ。呼ぶ側の `ChainIo` の値段・gas・上限の欄は使わない）。 */
  const gasPolicy = frame === undefined ? undefined : mainnetGasPolicyOf();
  const allowlist = new Set(options.payToAllowlist.map((a) => a.toLowerCase()));
  if (allowlist.size === 0) throw new Error("payTo allowlist is empty");
  for (const a of allowlist) if (!ADDRESS.test(a)) throw new Error("payTo allowlist has a malformed address");
  const allowlistByNetwork = new Map<string, ReadonlySet<string>>();
  for (const [network, list] of options.payToAllowlistByNetwork ?? []) {
    if (!enabled.has(network)) throw new Error("payTo allowlist names a network that is not enabled");
    if (list.length === 0 || list.some((a) => !ADDRESS.test(a))) throw new Error("payTo allowlist has a malformed address");
    allowlistByNetwork.set(network, new Set(list.map((a) => a.toLowerCase())));
  }
  const allowlistOf = (network: string): ReadonlySet<string> => allowlistByNetwork.get(network) ?? allowlist;
  const later = options.backgroundTimer ?? options.timer ?? backgroundTimer;

  const queues = new Map<string, SerialQueue>();
  for (const network of enabled) queues.set(network, new SerialQueue(MAX_WAITING_PER_NETWORK, timer));
  /** network → gas の累計（wei）。journal の再生と live の記録の両方を `applyRecord` だけが動かす（再生と同じ値になる）。 */
  const spent = new Map<string, bigint>();
  /** network → `gas_cap_init.capWei`。 */
  const capInit = new Map<string, bigint>();
  /** network → Σ `gas_cap_raise.addWei`。 */
  const capRaised = new Map<string, bigint>();
  /** mainnet の形だけ: network → 入れた額の通算（`gas_cap_init.fundedWei` + Σ `addFundedWei`）。 */
  const funded = new Map<string, bigint>();
  /** mainnet の形だけ: network → 記録した損失（出金）の和。 */
  const lossOf = new Map<string, bigint>();
  /** mainnet の形だけ: network → 残高の保留があるか（journal の行。書けなかった時も、この process の中では保留にする）。 */
  const balanceHeld = new Map<string, boolean>();
  /**
   * mainnet の形だけ: network → 渡された chain の writer そのもの（診断の包みの内側。Codex R6 C(i)）。署名者は起動でここから 1 度だけ読み、
   * 送る口の直前に、送るのに使う writer（包みと、その内側）の今の address と比べる。
   */
  const innerWriters = new Map<string, ChainIo["writer"]>();
  for (const [network, io] of options.chains) innerWriters.set(network, io.writer);
  /** mainnet の形だけ: 読んだ journal と、この process が書いた行（書く前の検査 `checkMainnetAppend` が使う: Codex R7 #2 (b)）。 */
  const frameRecords: JournalRecord[] = [];
  /** mainnet の形だけ: 起動の再生で範囲の端が負になっていた（保留の行が無い）。起動は残高によらず保留の行を書いて止まる。 */
  let replayNegative = false;
  /** 書き始めた保留の行。 */
  const holdWrites = new Set<Promise<void>>();
  /** mainnet の形だけ: 起動で確かめた署名者（小文字）。起動の時に 1 度だけ決め、以後替えない（Codex R5 #4）。 */
  let mainnetSigner: Hex | undefined;
  /**
   * mainnet の形だけ: start が全て通ったか。通るまで全ての要求を断り、start の失敗の後は以後ずっと断る（失敗は drain を閉じる: Codex R4 #3）。
   */
  let mainnetStartedOk = false;
  /** mainnet の形だけ: network → `gas_cap_init` の署名者（小文字）。 */
  const fundedSigner = new Map<string, string>();
  const keys = new Map<string, KeyState>();
  /** network → 未解決の鍵（処理中のものは含めない）。1 つでもあれば保留。 */
  const held = new Map<string, Set<string>>();
  const inFlight = new Map<string, { readonly fingerprint: string; readonly response: Promise<FacilitatorResponse> }>();
  let started = false;

  /** 診断の sink があるときだけ、chain の I/O を `observeRpc` で包む（無ければ渡された I/O そのもの）。 */
  const chains = new Map<string, ChainIo>();
  for (const [network, io] of options.chains) chains.set(network, observedChainIo(network, io, diagnostics));

  function chainOf(network: string): ChainIo {
    const io = chains.get(network);
    if (io === undefined) throw new Error(`no chain I/O for ${network}`);
    return io;
  }

  function hold(network: string, key: string, reason: string): void {
    let set = held.get(network);
    if (set === undefined) {
      set = new Set();
      held.set(network, set);
    }
    set.add(key);
    log({ event: "network_held", network, key, reason });
    if (isGuardedNetwork(network) && !NOT_RECOVERABLE.has(reason)) scheduleRecovery(network, key);
  }

  /* ── Base だけ（設計 §2.3〜§2.5）: 使えるか・終わっていない仕事・復帰 ── */

  /** chain id の遅い確認がある network の状態。無い network はここに載らない（= 使える）。 */
  const chainState = new Map<string, "unchecked" | "ok" | "mismatch">();
  /** 鍵 → 終わっていない仕事（応答の後に続く送出・journal の追記）の数。応答までの送出は `inFlight` が表す。 */
  const pendingWork = new Map<string, number>();
  /** 裏の timer の取り消し（drain で止める）。 */
  const backgroundCancels = new Set<() => void>();
  const recovering = new Set<string>();
  /** journal の追記が 1 度でも失敗したか。 */
  let journalFailed = false;

  function isAvailable(network: string): boolean {
    const state = chainState.get(network);
    return state === undefined || state === "ok";
  }

  /** 鍵の仕事を数える（結果・例外は元の promise の側で扱う）。 */
  function trackWork(key: string, work: Promise<unknown>): void {
    pendingWork.set(key, (pendingWork.get(key) ?? 0) + 1);
    const done = (): void => {
      const left = (pendingWork.get(key) ?? 1) - 1;
      if (left <= 0) pendingWork.delete(key);
      else pendingWork.set(key, left);
    };
    work.then(done, done);
  }

  function schedule(fn: () => void, ms: number): void {
    if (draining) return;
    let cancel: () => void = () => {};
    const entry = (): void => cancel();
    cancel = later(() => {
      backgroundCancels.delete(entry);
      if (!draining) fn();
    }, ms);
    backgroundCancels.add(entry);
  }

  /** 保留の鍵の復帰（設計 §2.4）。新しい tx は送らない。 */
  function scheduleRecovery(network: string, key: string): void {
    if (recovering.has(key)) return;
    recovering.add(key);
    let rounds = 0;
    const next = (): void =>
      schedule(() => {
        // 使えない間（chain id が未確認・不一致）は RPC も追記も release もしない。回数にも数えない。
        if (!isAvailable(network)) {
          next();
          return;
        }
        rounds += 1;
        void track(recoverOnce(network, key)).then(
          () => {
            if (held.get(network)?.has(key) !== true || rounds >= RECOVERY_MAX_ROUNDS) recovering.delete(key);
            else next();
          },
          () => {
            recovering.delete(key);
          },
        );
      }, RECOVERY_INTERVAL_MS);
    next();
  }

  async function recoverOnce(network: string, key: string): Promise<void> {
    const queue = queues.get(network);
    const io = options.chains.get(network);
    if (queue === undefined || io === undefined) return;
    const deadlineAt = clock.now() + RECOVERY_DEADLINE_MS;
    const entering = queue.enter(RECOVERY_DEADLINE_MS);
    if (entering === undefined || !(await entering)) return;
    try {
      // 待ち行列に入った後に読み直す（期限を過ぎた送出・追記は待ち行列を出た後も続く）。
      if (draining || journalFailed || !isAvailable(network) || held.get(network)?.has(key) !== true || inFlight.has(key) || pendingWork.has(key)) return;
      const state = keys.get(key);
      if (state === undefined || state.status === "operator") return;
      if (state.status !== "unresolved") {
        // 終端の記録が fsync 済み（追記が応答の後に成功した）。再起動の後と同じく保留を解くだけ。
        release(network, key);
        log({ event: "recovered", network, key, via: "journal" });
        return;
      }
      // 照合を待つ間に、ほかの network の追記が失敗したかもしれない（下の追記の直前と、ここで見直す）。
      if ((await resolveUnresolved(key, state, io, deadlineAt, true).catch(() => false)) && !journalFailed) {
        release(network, key);
        log({ event: "recovered", network, key, via: "chain" });
      }
    } finally {
      queue.leave();
    }
  }

  /** chain id の確認を裏で続ける（一致・不一致が決まるまで）。 */
  function checkChain(network: string): void {
    const check = chainOf(network).chainCheck;
    if (check === undefined) return;
    void track(
      within(check(), clock.now() + CHAIN_CHECK_MS).then(
        (matches) => {
          chainState.set(network, matches ? "ok" : "mismatch");
          log({ event: matches ? "chain_confirmed" : "chain_mismatch", network });
        },
        (error: unknown) => {
          noteRpcFailure(diagnostics, network, "chain_id", error);
          log({ event: "chain_unconfirmed", network });
          schedule(() => checkChain(network), CHAIN_CHECK_INTERVAL_MS);
        },
      ),
    );
  }

  /** 準備の読み取り（残高・手数料の見積り）の控え。成功だけを控える。 */
  const readyCache = new Map<string, { readonly at: number; readonly balance: bigint; readonly maxFeePerGas: bigint }>();
  const readyInFlight = new Map<string, Promise<{ readonly at: number; readonly balance: bigint; readonly maxFeePerGas: bigint } | undefined>>();

  function readyInputs(network: string): Promise<{ readonly balance: bigint; readonly maxFeePerGas: bigint } | undefined> {
    const cached = readyCache.get(network);
    if (cached !== undefined && clock.now() - cached.at < READY_CACHE_MS && clock.now() >= cached.at) return Promise.resolve(cached);
    // 読み取りは下の RPC が終わるまで 1 本（待つ側は 2 秒で諦めるが、次の読み取りを重ねない）。
    let running = readyInFlight.get(network);
    if (running === undefined) {
      const io = chainOf(network);
      const read = io.reader.nativeBalance;
      const startedAt = clock.now();
      running = (async () => {
        if (read === undefined) return undefined;
        const [balance, fees] = await Promise.allSettled([read(io.writer.address), io.reader.feesPerGas()]);
        for (const r of [balance, fees]) if (r.status === "rejected") noteRpcFailure(diagnostics, network, "native_balance", r.reason);
        if (balance.status === "rejected" || fees.status === "rejected") return undefined;
        // 寿命は読み始めから数える（遅れて返った値を新しいものとして使わない）。
        const value = { at: startedAt, balance: balance.value, maxFeePerGas: fees.value.maxFeePerGas };
        readyCache.set(network, value);
        return value;
      })()
        .catch(() => undefined)
        .finally(() => readyInFlight.delete(network));
      readyInFlight.set(network, running);
    }
    return within(running, clock.now() + READY_READ_MS).then(
      // 待っている間に寿命の過ぎた読み取り（先の要求が始めたもの）は使わない。
      (value) => (value !== undefined && clock.now() - value.at < READY_CACHE_MS ? value : undefined),
      (error: unknown) => {
        noteRpcFailure(diagnostics, network, "native_balance", error);
        return undefined;
      },
    );
  }

  /** 今 settle できる見込みか（設計 §2.3。`/ready` と `/verify` が同じ条件を使う）。読み取りだけ。 */
  async function isReady(network: string): Promise<boolean> {
    if (!isAvailable(network) || isHeld(network)) return false;
    const inputs = await readyInputs(network);
    if (inputs === undefined || !isAvailable(network) || isHeld(network)) return false;
    const io = chainOf(network);
    if (inputs.maxFeePerGas > io.maxFeePerGas) return false;
    const reserve = READY_RESERVE_SETTLES * (io.maxSettleGas * inputs.maxFeePerGas + l1ReserveOf(network));
    const cap = effectiveCap(network);
    return cap !== undefined && (spent.get(network) ?? 0n) + reserve <= cap && inputs.balance >= reserve;
  }

  /**
   * 数える gas の実費（receipt。testnet の道）。L1 の手数料のある network は receipt の `l1Fee`、欄が無ければ予約の値を足す。
   * mainnet の形はこれを使わない: L1 の欄の欠けは止める（`mainnetCostRecordOf` の `l1_fee_missing`。0 とも予約の値とも読まない）。
   */
  function actualGasOf(network: string, receipt: ReceiptView): bigint {
    const reserve = l1ReserveOf(network);
    return receipt.gasUsed * receipt.effectiveGasPrice + (reserve === 0n ? 0n : (receipt.l1FeeWei ?? reserve));
  }

  function release(network: string, key: string): void {
    const set = held.get(network);
    if (set === undefined) return;
    set.delete(key);
    if (set.size === 0) held.delete(network);
  }

  function isHeld(network: string): boolean {
    return (held.get(network)?.size ?? 0) > 0;
  }

  function addSpent(network: string, wei: bigint): void {
    spent.set(network, (spent.get(network) ?? 0n) + wei);
  }

  /** 鍵の数える額を `wei` に置き換える（差分だけ累計を動かす）。 */
  function recount(state: KeyState, wei: bigint): void {
    addSpent(state.intent.network, wei - state.counted);
    state.counted = wei;
  }

  function effectiveCap(network: string): bigint | undefined {
    const init = capInit.get(network);
    return init === undefined ? undefined : init + (capRaised.get(network) ?? 0n);
  }

  /**
   * 1 つの記録を状態に写す（起動の再生と live の追記の共通。gas の累計もここだけで動く: hosted 設計 §2.2）。
   * 累計 = Σ(確定・revert の `gasUsedWei`) + Σ(未解決・運用者の解決の予約)。`aborted_before_send` は 0（送出していない）。
   */
  /**
   * mainnet の形の残高の勘定（上限の側とは別。Codex R2 #1）: 確定した額 = 記録した損失 + 実費のある鍵の実費ちょうど（運用者の解決の実費を含む。
   * 実費の無い運用者の解決・中止は 0）、未解決の予約 = 本当に未解決の鍵（実費も運用者の解決も無い）の予約の和。
   */
  function balanceLedgerOf(network: string): { readonly exactSpentWei: bigint; readonly unresolvedReservedWei: bigint } {
    let exactSpentWei = lossOf.get(network) ?? 0n;
    let unresolvedReservedWei = 0n;
    for (const state of keys.values()) {
      if (state.intent.network !== network) continue;
      if (state.actual !== undefined) exactSpentWei += state.actual;
      else if (state.status === "unresolved") unresolvedReservedWei += state.counted;
    }
    return { exactSpentWei, unresolvedReservedWei };
  }

  /** mainnet の形: 今の勘定の範囲 [下端, 上端]（入れた額の記録が無ければ `undefined`）。 */
  function expectedRangeOf(network: string): { readonly low: bigint; readonly high: bigint } | undefined {
    const total = funded.get(network);
    if (total === undefined) return undefined;
    const ledger = balanceLedgerOf(network);
    return { low: total - ledger.exactSpentWei - ledger.unresolvedReservedWei, high: total - ledger.exactSpentWei };
  }

  /** この process を以後ずっと閉じる（全ての要求を断る。戻さない）。lock は停止の手順まで持つ。 */
  function closeForever(): void {
    draining = true;
    for (const cancel of backgroundCancels) cancel();
    backgroundCancels.clear();
  }

  /**
   * 残高の読み取りが終わった、その時に（同期で、ほかの await の前に）勘定の範囲と比べる（Codex R3 #1・R4 #2・R6 A）:
   * 保留が既にあれば何もしない（行は最初の 1 つだけ。以後の観察は書かない）。外なら、まず核の保留の印を立て（以後の全ての判定・
   * 送る口の直前が見る。解く道は無い）、保留の行（`gas_cap_raise` の `observedBalanceWei` と、その時の範囲）を 1 つ書き始める。
   * 範囲の端が負（記録が入れた額で説明できない）なのは、それ自体が食い違い: 残高が範囲の内でも同じく保留の行（負の端のまま）を書く
   * （閉じるだけにしない: Codex R7 #2 (a)）。起動の再生で端が負になっていた時も同じ（`replayNegative`）。行が書けない時は、この process を
   * 閉じる（R3 should-fix (b)）。書けなかったことを次の起動に残す独立の印はこの核には無い（限界）: 次の起動はもう一度比べる。
   */
  function latchBalance(network: string, balance: unknown): void {
    if (frame === undefined || !isUint(balance)) return;
    if (balanceHeld.get(network) === true) return;
    const range = expectedRangeOf(network);
    if (range === undefined) return;
    if (!replayNegative && range.low >= 0n && balance >= range.low && balance <= range.high) return;
    balanceHeld.set(network, true);
    const write = append({
      type: "gas_cap_raise",
      network,
      signer: fundedSigner.get(network) ?? "",
      addWei: "0",
      observedBalanceWei: balance.toString(),
      expectedLowWei: range.low.toString(),
      expectedHighWei: range.high.toString(),
      reason: "balance_unexplained",
      at: clock.now(),
    }).then(
      () => log({ event: "balance_hold", network, observedBalanceWei: balance.toString(), expectedLowWei: range.low.toString(), expectedHighWei: range.high.toString() }),
      () => {
        log({ event: "balance_hold_unrecorded", network });
        closeForever();
      },
    );
    holdWrites.add(write);
    void write.finally(() => holdWrites.delete(write));
  }

  /**
   * 起動で確かめた署名者（Codex R5 #4）。writer の今の address がそれと違えば（起動の後に替えた）、以後この process を閉じて `undefined`。
   * 残高の読み取り・判定・送る口は、この値だけを使う。
   */
  function boundSignerOf(io: ChainIo, network: string): Hex | undefined {
    // 送るのに使う writer は包み（診断）とその内側の両方。どちらも起動で確かめた署名者でなければ閉じる（Codex R6 C(i)）。
    const inner = innerWriters.get(network);
    if (
      mainnetSigner !== undefined &&
      inner !== undefined &&
      String(io.writer.address).toLowerCase() === mainnetSigner &&
      String(inner.address).toLowerCase() === mainnetSigner
    ) {
      return mainnetSigner;
    }
    log({ event: "signer_changed" });
    closeForever();
    return undefined;
  }

  /** 書き始めた保留の行が終わる（書けた・書けずに閉じた）のを待つ。 */
  async function holdWritesSettled(): Promise<void> {
    await Promise.all([...holdWrites]);
  }

  function applyRecord(record: JournalRecord): void {
    switch (record.type) {
      case "gas_cap_init":
        capInit.set(record.network, BigInt(record.capWei));
        if (frame !== undefined) {
          funded.set(record.network, BigInt(record.fundedWei ?? "0"));
          if (record.signer !== undefined) fundedSigner.set(record.network, record.signer);
        }
        return;
      case "gas_cap_raise":
        capRaised.set(record.network, (capRaised.get(record.network) ?? 0n) + BigInt(record.addWei));
        if (frame !== undefined) {
          funded.set(record.network, (funded.get(record.network) ?? 0n) + BigInt(record.addFundedWei ?? "0"));
          // 記録した損失（出金）は使った分と同じく、上限の側にも残高の勘定にも入れて戻さない。
          const loss = BigInt(record.lossWei ?? "0");
          addSpent(record.network, loss);
          lossOf.set(record.network, (lossOf.get(record.network) ?? 0n) + loss);
          // 保留の行（見た残高つき）は以後ずっと保留にする（解く行は無い: Codex R6 A）。
          if (record.observedBalanceWei !== undefined) balanceHeld.set(record.network, true);
        }
        return;
      case "submit_intent": {
        // 同じ鍵の前の状態（`aborted_before_send` の後の再送）の数えた額はそのまま残す（0 のはず。違っても安全側）。
        const reserved = BigInt(record.gasReservedWei);
        keys.set(record.key, { status: "unresolved", intent: record, counted: reserved });
        addSpent(record.network, reserved);
        return;
      }
    }
    const state = keys.get(record.key);
    if (state === undefined) return;
    if (frame !== undefined) {
      applyFrameRecord(state, record);
      return;
    }
    switch (record.type) {
      case "submitted":
        // 終端の記録の後に遅れて載った `submitted` は hash を変えない（設計 §2.4。再生でも同じ）。
        if (state.status !== "settled" && state.status !== "reverted") state.hash = record.hash;
        return;
      case "settled":
        state.status = "settled";
        state.hash = record.hash;
        recount(state, BigInt(record.gasUsedWei));
        return;
      case "reverted":
        state.status = "reverted";
        state.hash = record.hash;
        recount(state, BigInt(record.gasUsedWei));
        return;
      case "aborted_before_send":
        if (state.status === "unresolved") {
          state.status = "aborted";
          recount(state, 0n);
        }
        return;
      case "resolved_by_operator":
        // 予約の分は戻さない（chain で何が起きたかを facilitator は確かめていない）。
        if (state.status === "unresolved") state.status = "operator";
        return;
    }
  }

  /**
   * mainnet の形の鍵の記録（遷移は起動時に `checkMainnetGasJournal` が確かめた後）。数える額は記録した全ての額の最大で、決して下げない
   * （確定しても予約は戻さない。運用者の解決の後の結果・2 つ目の結果で下がらない: Codex R1 #2）。運用者の解決は結果の状態と別に持つ
   * （状態は保留を解くことにだけ使う）。中止（送る前。遷移の検査が送った後・結果の後・運用者の解決の後を拒む）だけが 0 に戻す。
   */
  function applyFrameRecord(state: KeyState, record: Exclude<JournalRecord, { type: "gas_cap_init" | "gas_cap_raise" | "submit_intent" }>): void {
    switch (record.type) {
      case "submitted":
        if (state.hash === undefined) state.hash = record.hash;
        return;
      case "settled":
      case "reverted": {
        if (state.status === "unresolved") state.status = record.type;
        if (state.hash === undefined) state.hash = record.hash;
        const used = BigInt(record.gasUsedWei);
        if (used > state.counted) recount(state, used);
        state.actual = used;
        return;
      }
      case "aborted_before_send":
        if (state.status === "unresolved" && state.hash === undefined && state.actual === undefined) {
          state.status = "aborted";
          recount(state, 0n);
        }
        return;
      case "resolved_by_operator": {
        if (state.status === "unresolved") state.status = "operator";
        if (record.gasUsedWei !== undefined) {
          const used = BigInt(record.gasUsedWei);
          if (used > state.counted) recount(state, used);
          state.actual = used;
        }
        return;
      }
    }
  }

  /**
   * drain の数（タスク R-0）。要求の処理と、要求が返った後も続く仕事（遅れた送出の結果の journal、締め切りで見捨てた書き込み）を数える。
   * 送出・journal の続きは要求の応答の後にも走り得る（`send_outcome_unknown` の後に hash が返る）。それが終わる前に process が終わると、
   * 送出した tx の hash が journal に残らない。
   */
  let outstanding = 0;
  let draining = false;
  const idleWaiters = new Set<() => void>();
  const track = <T>(promise: Promise<T>): Promise<T> => {
    outstanding += 1;
    return promise.finally(() => {
      outstanding -= 1;
      if (outstanding === 0) {
        for (const wake of idleWaiters) wake();
        idleWaiters.clear();
      }
    });
  };

  function append(record: JournalRecord): Promise<void> {
    const work = track(
      (async () => {
        // mainnet の形: 書く前に、この行を足した journal を起動と同じ検査に掛ける（`checkMainnetAppend`）。鍵ごとの実費を下げる行
        // （Codex R6 B）・範囲の端を負にする行（運用者の実費・receipt・意図: Codex R7 #2 (b)）は書かずに、この process を閉じる。
        // この増分では送る口が閉じているので、核がこれらの行を書く道はまだ無い（P-T9c の送る口のための守り）。
        if (frame !== undefined) {
          try {
            checkMainnetAppend(frameRecords, record, frame.network);
          } catch (error) {
            log({ event: "append_refused", network: frame.network });
            closeForever();
            throw error;
          }
        }
        try {
          await options.journal.append(record);
        } catch (error) {
          // 途中の行が残り得る: 以後この process では復帰の追記をしない（再起動の照合に任せる）。
          journalFailed = true;
          throw error;
        }
        if (frame !== undefined) frameRecords.push(record);
        applyRecord(record);
      })(),
    );
    if ("key" in record) trackWork(record.key, work);
    return work;
  }

  /**
   * 使用済みの authorization の照合（手順 4）。`AuthorizationUsed` を `validAfter`〜`validBefore` に当たる block の範囲だけで狭く引き、
   * その tx の receipt に `Transfer`(asset, from, to, value) が 1 つ一致し成功していれば、その tx。
   */
  async function reconcile(id: Pick<Identified, "network" | "asset" | "authorization">, deadlineAt: number): Promise<{ hash: Hex; blockNumber: bigint } | undefined> {
    const io = chainOf(id.network);
    const r = io.reader;
    const auth = id.authorization;
    const call = <T>(p: Promise<T>): Promise<T> => within(p, deadlineAt);
    const latest = await call(r.blockNumber());
    const latestTs = await call(r.blockTimestamp(latest));
    const validBefore = Number(auth.validBefore > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : auth.validBefore);
    const validAfter = Number(auth.validAfter > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : auth.validAfter);
    const startTs = Math.max(validAfter, validBefore - RECONCILE_LOOKBACK_SECONDS);
    if (startTs > latestTs) return undefined;
    // 下端: 時刻 ≤ startTs の block（早めに外れるのは構わない: 範囲が広がるだけ）。
    const startBlock = await blockAtOrBefore(r, latest, latestTs, startTs, call);
    if (startBlock === undefined) return undefined;
    // 上端: `block.timestamp < validBefore` の block だけが使える。時刻 ≥ validBefore の block（または最新）。
    const endBlock = validBefore >= latestTs ? latest : await blockAtOrAfter(r, startBlock, latest, validBefore, call);
    // 新しい方から狭い幅で引く（使われたのは最近のことが多い）。
    let to = endBlock;
    while (to >= startBlock) {
      const from = to - io.maxLogRange + 1n > startBlock ? to - io.maxLogRange + 1n : startBlock;
      const logs = await call(r.authorizationUsedLogs(id.asset, auth.from, auth.nonce, from, to));
      for (const found of logs) {
        const receipt = await call(r.receipt(found.transactionHash));
        // 確認数 1: receipt がある（block に入った）こと。成功でなければ一致としない。
        if (receipt === undefined || receipt.status !== "success") continue;
        if (matchingTransfers(receipt, id.asset, auth.from, auth.to, auth.value) === 1) return { hash: found.transactionHash, blockNumber: receipt.blockNumber };
      }
      if (logs.length > 0) return undefined; // 使われたが一致しない（別の宛先・金額）。
      if (from === 0n) break;
      to = from - 1n;
    }
    return undefined;
  }

  async function blockAtOrBefore(r: ChainReader, latest: bigint, latestTs: number, targetTs: number, call: <T>(p: Promise<T>) => Promise<T>): Promise<bigint | undefined> {
    let hiBlock = latest;
    let hiTs = latestTs;
    // 平均の block 時間を 1 回だけ測る（最新とその 100 前）。
    const probe = latest > 100n ? latest - 100n : 0n;
    const probeTs = probe === latest ? latestTs : await call(r.blockTimestamp(probe));
    if (probeTs <= targetTs) {
      // 100 block の内側: その中で狭める必要はない（範囲が少し広がるだけ）。
      return probe;
    }
    let perBlock = Math.max((latestTs - probeTs) / Number(latest - probe || 1n), 0.05);
    hiBlock = probe;
    hiTs = probeTs;
    for (let step = 0; step < BLOCK_SEARCH_MAX_STEPS; step += 1) {
      const back = BigInt(Math.ceil(((hiTs - targetTs) / perBlock) * 1.2) + 1);
      const guess = hiBlock > back ? hiBlock - back : 0n;
      const guessTs = await call(r.blockTimestamp(guess));
      if (guessTs <= targetTs) return guess;
      if (guess === 0n) return 0n;
      perBlock = Math.max((hiTs - guessTs) / Number(hiBlock - guess), 0.05);
      hiBlock = guess;
      hiTs = guessTs;
    }
    return undefined;
  }

  async function blockAtOrAfter(r: ChainReader, low: bigint, latest: bigint, targetTs: number, call: <T>(p: Promise<T>) => Promise<T>): Promise<bigint> {
    let lo = low;
    let hi = latest;
    // 二分探索（時刻 ≥ targetTs の最小の block。見つからなければ最新）。
    for (let step = 0; step < 40 && lo < hi; step += 1) {
      const mid = lo + (hi - lo) / 2n;
      const ts = await call(r.blockTimestamp(mid));
      if (ts >= targetTs) hi = mid;
      else lo = mid + 1n;
    }
    return hi;
  }

  /** 手順 2: journal に同じ鍵（処理中のものは手順 3 で扱う）。返り値があればそれで答える。 */
  function journalAnswer(id: Identified): FacilitatorResponse | undefined {
    if (inFlight.has(id.key)) return undefined;
    const state = keys.get(id.key);
    return state === undefined ? undefined : answerFromState(id, state);
  }

  /** 手順 4: chain の `authorizationState`。使用済みなら照合の結果で答える。未使用なら `undefined`。 */
  async function usedAnswer(id: Identified, deadlineAt: number): Promise<FacilitatorResponse | undefined> {
    const io = chainOf(id.network);
    let used: boolean;
    try {
      used = await within(io.reader.authorizationState(id.asset, id.authorization.from, id.authorization.nonce), deadlineAt);
    } catch (error) {
      noteRpcFailure(diagnostics, id.network, "authorization_state", error);
      return failure(502, "rpc_unavailable", id.network);
    }
    if (!used) return undefined;
    return await reconcileAnswer(id, deadlineAt);
  }

  async function reconcileAnswer(id: Identified, deadlineAt: number): Promise<FacilitatorResponse> {
    try {
      const found = await reconcile(id, deadlineAt);
      if (found !== undefined) {
        log({ event: "reconciled_used_authorization", network: id.network, key: id.key, transaction: found.hash });
        return successReply(found.hash, id.network, id.authorization.from);
      }
      log({ event: "used_authorization_unmatched", network: id.network, key: id.key });
      return failure(500, "authorization_used_unmatched", id.network);
    } catch (error) {
      noteRpcFailure(diagnostics, id.network, "reconcile", error);
      return failure(502, "rpc_unavailable", id.network);
    }
  }

  async function settle(id: Identified, receivedAt: number, signal: AbortSignal | undefined): Promise<FacilitatorResponse> {
    const network = id.network;
    const io = chainOf(network);
    const deadlines = deadlinesOf(network);
    const deadlineAt = receivedAt + deadlines.facilitatorMs;

    // 手順 4（時間・束縛の検査より前）。mainnet の形の枠は、束縛（時刻を除く）を `handleSettle` で照合より前に見た。
    const used = await usedAnswer(id, deadlineAt);
    if (used !== undefined) return used;

    // 手順 5。枠は時刻だけ（束縛は済み）。
    const binding = frame !== undefined ? checkValidBefore(id, clock.now(), deadlines.validBeforeMarginMs) : checkBinding(id, table, allowlistOf(id.network), clock.now(), deadlines.validBeforeMarginMs);
    if (!binding.ok) return failure(400, binding.reason, network);

    // 手順 6: 直列の待ち行列。
    const queue = queues.get(network);
    if (queue === undefined) return failure(400, "network_not_enabled", network);
    const entering = queue.enter(deadlineAt - deadlines.preBroadcastMs - clock.now());
    if (entering === undefined) {
      log({ event: "queue_full", network, key: id.key, sent: false });
      return failure(503, "queue_full", network);
    }
    const entered = await entering;
    if (!entered) {
      log({ event: "queue_timeout", network, key: id.key, sent: false });
      return failure(503, "queue_timeout", network);
    }
    try {
      return await settleInLine(id, io, deadlines, deadlineAt, signal);
    } finally {
      queue.leave();
    }
  }

  /** 手順 6 の後半〜11（network の直列の内側）。 */
  async function settleInLine(id: Identified, io: ChainIo, deadlines: NetworkDeadlines, deadlineAt: number, signal: AbortSignal | undefined): Promise<FacilitatorResponse> {
    const network = id.network;
    const auth = id.authorization;
    if (isHeld(network)) return failure(503, "network_held", network);
    // 待っている間に変わったかもしれないので 2 と 4 をもう一度。
    const state = keys.get(id.key);
    const again = state === undefined ? undefined : answerFromState(id, state);
    if (again !== undefined) return again;
    const usedAgain = await usedAnswer(id, deadlineAt);
    if (usedAgain !== undefined) return usedAgain;
    /**
     * 手順 4 の後の 400（未払いの断定）は、**その時点で** `authorizationState` を読み直して未使用を確かめてから返す（Codex I-1 #1）。
     * 手順 4 の読み取りの後の await（verify・手数料の見積り・journal）の間に他で使われていれば照合（200 か 5xx）、読めなければ 5xx。
     * `holdOnReadFailure`: 意図を journal に書いた後（`aborted_before_send` の後）の読み直しの失敗は network を保留する。
     */
    const refuseIfStillUnused = async (reason: string, holdOnReadFailure = false): Promise<FacilitatorResponse> => {
      let usedNow: boolean;
      try {
        usedNow = await within(io.reader.authorizationState(id.asset, auth.from, auth.nonce), deadlineAt);
      } catch (error) {
        noteRpcFailure(diagnostics, network, "authorization_state", error);
        if (holdOnReadFailure) hold(network, id.key, "state_unreadable_after_intent");
        return failure(502, "rpc_unavailable", network);
      }
      if (usedNow) return await reconcileAnswer(id, deadlineAt);
      return failure(400, reason, network);
    };

    // 手順 7: SDK の verify（simulate あり）。失敗したら state を読み直す。
    let verified: VerifyResult | undefined;
    try {
      verified = await within(io.verify(id.paymentPayload, id.requirements), deadlineAt);
    } catch (error) {
      noteRpcFailure(diagnostics, network, "sdk_verify", error);
      verified = undefined;
    }
    if (verified !== undefined && verified.isValid !== true) {
      // FR-R6: settle の中の SDK の verify の理由（応答は今どおり `invalid_payment`）。
      const sdkReason = verified.invalidReason;
      safeEmit(diagnostics, () => ({ stage: "verify", network, response: "invalid", reasonField: "invalidReason", rawReason: sdkReason ?? null }));
    }
    if (verified?.isValid !== true) return await refuseIfStillUnused(verified === undefined ? "verify_unavailable" : "invalid_payment");
    if (frame !== undefined) return await mainnetGateAndClosedSeam(id, io, deadlines, deadlineAt, signal, refuseIfStillUnused);

    // 手順 8: gas の上限。まず送出と同じ呼び出しの gas を見積もる（固定の gas 上限は Sepolia で out of gas になった）。
    const call: TransferAuthorizationCall = {
      asset: id.asset,
      from: auth.from,
      to: auth.to,
      value: auth.value,
      validAfter: auth.validAfter,
      validBefore: auth.validBefore,
      nonce: auth.nonce,
      signature: id.signature,
    };
    let gasEstimate: bigint;
    try {
      gasEstimate = await within(io.reader.estimateTransferGas(call), deadlineAt);
    } catch (error) {
      noteRpcFailure(diagnostics, network, "estimate_transfer_gas", error);
      return await refuseIfStillUnused("gas_estimate_unavailable");
    }
    const gasLimit = settleGasLimitOf(gasEstimate);
    if (gasEstimate <= 0n || gasLimit > io.maxSettleGas) {
      log({ event: "gas_limit_too_high", network, key: id.key, gasEstimate: gasEstimate.toString(), gasLimit: gasLimit.toString(), sent: false });
      return await refuseIfStillUnused("gas_limit_too_high");
    }
    let fees: { readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas: bigint };
    try {
      fees = await within(io.reader.feesPerGas(), deadlineAt);
    } catch (error) {
      noteRpcFailure(diagnostics, network, "fees_per_gas", error);
      return await refuseIfStillUnused("fee_estimate_unavailable");
    }
    if (fees.maxFeePerGas > io.maxFeePerGas) return await refuseIfStillUnused("fee_too_high");
    const worst = gasLimit * fees.maxFeePerGas + l1ReserveOf(network);
    // 累計は journal から復元した値から始まり、上限は journal の記録の有効な上限（hosted 設計 §2.2。env の値は使わない）。
    const cap = effectiveCap(network);
    if (cap === undefined || (spent.get(network) ?? 0n) + worst > cap) {
      log({ event: "gas_cap_reached", network, key: id.key, sent: false });
      return await refuseIfStillUnused("gas_cap_reached");
    }
    // Base だけ: 残高が予約に届かなければ送出しない（今は送出の RPC が失敗して保留になる。設計 §2.3）。
    if (isGuardedNetwork(network)) {
      const read = io.reader.nativeBalance;
      let balance: bigint | undefined;
      try {
        balance = read === undefined ? undefined : await within(read(io.writer.address), deadlineAt);
      } catch (error) {
        noteRpcFailure(diagnostics, network, "native_balance", error);
      }
      if (balance === undefined) return await refuseIfStillUnused("gas_balance_unavailable");
      if (balance < worst) {
        log({ event: "gas_balance_low", network, key: id.key, sent: false });
        return await refuseIfStillUnused("gas_balance_low");
      }
    }

    // 手順 9: 送出の直前の残り時間・validBefore・取り消し。
    const timeProblem = (): string | undefined => {
      const now = clock.now();
      if (signal?.aborted === true) return "request_cancelled";
      if (deadlineAt - now < deadlines.preBroadcastMs) return "insufficient_time_before_broadcast";
      if (auth.validBefore * 1000n < BigInt(now + deadlines.validBeforeMarginMs)) return "valid_before_too_soon";
      return undefined;
    };
    const before = timeProblem();
    if (before !== undefined) return await refuseIfStillUnused(before);

    // 手順 10: 送出の意図を fsync してから、もう一度検査して送出。
    // journal の書き込みは締め切りで打ち切る（Codex I-1 #2）。打ち切った後に書き込みが終わっても、この続きは既に return しているので
    // 送出には決して進まない（送出は下の `await` が成功したときの同じ続きの中だけ）。遅れて意図の行が載るかもしれないので保留する。
    try {
      await within(
        append({
          type: "submit_intent",
          key: id.key,
          fingerprint: id.fingerprint,
          network,
          asset: id.asset,
          from: auth.from,
          to: auth.to,
          value: auth.value.toString(),
          nonce: auth.nonce,
          validAfter: auth.validAfter.toString(),
          validBefore: auth.validBefore.toString(),
          // 予約は意図の行と一緒に永続にする（fsync の後に `applyRecord` が累計に足す）。
          gasReservedWei: worst.toString(),
          at: clock.now(),
        }),
        deadlineAt,
      );
    } catch (error) {
      // 意図の行が途中まで（または遅れて）残るかもしれない（再起動後は未解決として保留）。送出はしていない。
      const timedOut = error instanceof DeadlineExceeded;
      hold(network, id.key, timedOut ? "journal_intent_timeout" : "journal_write_failed");
      return failure(timedOut ? 504 : 500, timedOut ? "journal_timeout" : "journal_unavailable", network);
    }
    log({ event: "submit_intent", network, key: id.key, gasEstimate: gasEstimate.toString(), gasLimit: gasLimit.toString() });
    const after = timeProblem();
    if (after !== undefined) {
      try {
        await within(append({ type: "aborted_before_send", key: id.key, reason: after, at: clock.now() }), deadlineAt);
      } catch (error) {
        // 期限切れの追記は裏で続く（遅れて成功すれば、Base は復帰の回で解ける）。
        hold(network, id.key, error instanceof DeadlineExceeded ? "journal_aborted_timeout" : "journal_write_failed");
        return failure(500, "journal_unavailable", network);
      }
      log({ event: "aborted_before_send", network, key: id.key, reason: after });
      return await refuseIfStillUnused(after, true);
    }
    // ここから先の失敗は全部 5xx（送出したかもしれない）。検査と送出の間に await を挟まない。
    const sending = io.writer.transferWithAuthorization({
      ...call,
      gas: gasLimit,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    });
    let hash: Hex;
    try {
      hash = await within(sending, deadlineAt);
    } catch (error) {
      noteRpcFailure(diagnostics, network, "transfer_with_authorization", error);
      // 予約（意図の行）が累計に入ったまま（未解決）。
      hold(network, id.key, "send_outcome_unknown");
      // 期限の後に hash が返れば journal に残す（運用者の照合のため）。
      // 遅れた続きも drain の数に入れる（hash を journal に書き終えるまで）。
      const lateWork = track(
        sending.then(
          (late) => append({ type: "submitted", key: id.key, hash: late, at: clock.now() }).catch(() => {}),
          () => {},
        ),
      );
      trackWork(id.key, lateWork);
      return failure(500, "send_outcome_unknown", network);
    }
    log({ event: "submitted", network, key: id.key, transaction: hash, gasEstimate: gasEstimate.toString(), gasLimit: gasLimit.toString() });
    try {
      await within(append({ type: "submitted", key: id.key, hash, at: clock.now() }), deadlineAt);
    } catch (error) {
      if (error instanceof DeadlineExceeded) {
        // 書き込みは裏で続く。応答は締め切りで返し、network を保留する（予約は累計に入ったまま）。
        hold(network, id.key, "journal_submitted_timeout");
        return failure(504, "journal_timeout", network);
      }
      // hash は失われる（意図の行は残る）。結果の待ちは続ける。
      log({ event: "journal_write_failed", network, key: id.key, stage: "submitted" });
    }

    // 手順 11: receipt を締め切りまで待つ。
    let receipt: ReceiptView | undefined;
    try {
      receipt = await within(io.reader.waitForReceipt(hash, Math.max(0, deadlineAt - clock.now())), deadlineAt);
    } catch (error) {
      noteRpcFailure(diagnostics, network, "wait_for_receipt", error);
      receipt = undefined;
    }
    if (receipt === undefined) {
      hold(network, id.key, "receipt_timeout");
      return failure(504, "receipt_timeout", network);
    }
    // 実費は確定・revert の記録（`gasUsedWei`）が載ったときに予約と置き換わる。記録が載らなければ予約のまま（安全側。再生と同じ）。
    // Transfer の不一致は未解決のまま（予約のまま）。
    const gasUsedWei = actualGasOf(network, receipt).toString();
    if (receipt.status === "reverted") {
      try {
        await within(append({ type: "reverted", key: id.key, hash, via: "receipt", gasUsedWei, at: clock.now() }), deadlineAt);
      } catch (error) {
        hold(network, id.key, error instanceof DeadlineExceeded ? "journal_reverted_timeout" : "journal_write_failed");
      }
      log({ event: "reverted", network, key: id.key, transaction: hash });
      return failure(502, "transaction_reverted", network);
    }
    if (matchingTransfers(receipt, id.asset, auth.from, auth.to, auth.value) !== 1) {
      hold(network, id.key, "transfer_mismatch");
      return failure(502, "transfer_mismatch", network);
    }
    try {
      await within(append({ type: "settled", key: id.key, hash, blockNumber: receipt.blockNumber.toString(), via: "receipt", gasUsedWei, at: clock.now() }), deadlineAt);
    } catch (error) {
      if (error instanceof DeadlineExceeded) {
        // chain では確定しているが journal に載ったか分からない。締め切りで 5xx、保留（再起動の照合で解ける）。
        hold(network, id.key, "journal_settled_timeout");
        return failure(504, "journal_timeout", network);
      }
      // chain では確定している。再起動の照合で解ける（意図と submitted が残る）。累計は予約のまま（再生と同じ）。
      log({ event: "journal_write_failed", network, key: id.key, stage: "settled" });
      const s = keys.get(id.key);
      if (s !== undefined) {
        s.status = "settled";
        s.hash = hash;
      }
    }
    log({ event: "settled", network, key: id.key, transaction: hash });
    return successReply(hash, network, auth.from);
  }

  /**
   * mainnet の形の送る前の検査と、閉じた送る口（タスク P-T9b。network の直列の内側、SDK の verify の後）。
   * - 検査は全て送る口の前: 見積もり・手数料・手数料の形・L1 の上限・残高をこの呼び出しの中で新しく読み（準備の控えを使わない）、
   *   `mainnetGasDecisionOf` の順に見る。落ちれば決まった理由で、未使用を読み直してから断る（送信 0。log の `cause` は検査ごとに 1 つ）。
   * - 送る直前の時刻の検査（残り時間・`validBefore`・取り消し）と、見積もりの寿命（読み始めから `MAINNET_ESTIMATE_MAX_AGE_MS` 以内）。
   * - **送る口は閉じたまま**（P-T9c が開ける）: 着いたら spy（`mainnetSeamObserver`）に予約を渡し、writer を呼ばず・意図の行を書かずに 503 `network_unavailable`。
   */
  async function mainnetGateAndClosedSeam(
    id: Identified,
    io: ChainIo,
    deadlines: NetworkDeadlines,
    deadlineAt: number,
    signal: AbortSignal | undefined,
    refuseIfStillUnused: (reason: string) => Promise<FacilitatorResponse>,
  ): Promise<FacilitatorResponse> {
    const network = id.network;
    const auth = id.authorization;
    const refuse = async (cause: MainnetGasCause): Promise<FacilitatorResponse> => {
      log({ event: "gas_refused", network, key: id.key, cause, sent: false });
      return await refuseIfStillUnused(MAINNET_GAS_REASONS[cause]);
    };
    // writer が起動で確かめた署名者でなければ、何も読まずに断り、以後閉じる（Codex R5 #4）。
    if (boundSignerOf(io, network) === undefined) return failure(503, "facilitator_not_ready", network);
    // 見積もりの寿命は、送る前の読み取りを始めた時から数える。
    const readAt = clock.now();
    if (io.mainnetGas === undefined || gasPolicy === undefined) return await refuse("l1_oracle_missing");
    const call: TransferAuthorizationCall = {
      asset: id.asset,
      from: auth.from,
      to: auth.to,
      value: auth.value,
      validAfter: auth.validAfter,
      validBefore: auth.validBefore,
      nonce: auth.nonce,
      signature: id.signature,
    };
    let gasEstimate: bigint | undefined;
    try {
      gasEstimate = await within(io.reader.estimateTransferGas(call), deadlineAt);
    } catch (error) {
      noteRpcFailure(diagnostics, network, "estimate_transfer_gas", error);
      gasEstimate = undefined;
    }
    const facts = await mainnetGasFactsOf(network, io, deadlineAt);
    // 読み取りの間に閉じた（署名者が替わった・並んだ要求が閉じた）なら 503（費用の読み取りの失敗の 400 にしない: Codex R6 should-fix (b)）。
    if (draining || boundSignerOf(io, network) === undefined) return failure(503, "facilitator_not_ready", network);
    if (facts === undefined) return await refuse("l1_oracle_missing");
    // 勘定の範囲は残高を読み終えた時に確かめ済み（外なら保留の印と行: Codex R3 #1・R4 #2）。書き始めた行を待ち、判定は今の印で。
    await holdWritesSettled();
    const decision = mainnetGasDecisionOf({ ...facts, balanceHold: balanceHeld.get(network) === true }, gasPolicy, { kind: "settle", gasEstimate });
    if (!decision.ok) return await refuse(decision.cause);
    // 準備の口（呼ぶ側の callback。時計を進め得る）は最後の検査の前に呼ぶ（準備が false なら settle も送らない: Codex R5 should-fix (c)・R6 D）。
    if (frame === undefined || frame.ready() !== true) return failure(503, "facilitator_not_ready", network);
    // ── 最後の検査（同期。ここから送る口まで await も外の callback も無い: Codex R6 C(ii)・D）──
    const now = clock.now();
    // 1. 閉じた状態（閉じた・残高の保留。並んだ要求が立てた印も見る）。
    if (draining) return failure(503, "facilitator_not_ready", network);
    if (balanceHeld.get(network) === true) return await refuse("balance_unexplained");
    // 2. 送るのに使う writer（包みとその内側）が起動で確かめた署名者のまま（替えたら以後閉じる: Codex R5 #4・R6 C(i)）。
    if (boundSignerOf(io, network) === undefined) return failure(503, "facilitator_not_ready", network);
    // 残り時間・validBefore・取り消し（testnet の手順 9 と同じ決まり）。
    if (signal?.aborted === true) return await refuseIfStillUnused("request_cancelled");
    if (deadlineAt - now < deadlines.preBroadcastMs) return await refuseIfStillUnused("insufficient_time_before_broadcast");
    if (auth.validBefore * 1000n < BigInt(now + deadlines.validBeforeMarginMs)) return await refuseIfStillUnused("valid_before_too_soon");
    // 3. 古い見積もりでは送らない（読み始めから送る口まで 3 秒以内）。
    if (now - readAt > MAINNET_ESTIMATE_MAX_AGE_MS || now < readAt) return await refuse("estimate_stale");
    // 4-5. 固定した頭が新しい（60 秒以内: Codex R5 should-fix (a)）、先の時刻へのずれも 60 秒以内（P-T9a と同じ ±60 秒: Codex R6 D）。
    if (!headTimeAcceptable(facts.headTimestampSeconds, now)) return await refuse("head_unverified");
    // 閉じた送る口（P-T9c が開ける）。spy に予約を渡すだけで、送らない・意図の行を書かない。
    try {
      io.mainnetSeamObserver?.({ network, reservation: decision.reservation });
    } catch {
      // spy の失敗は応答に関わらない（どちらでも送らない）。
    }
    log({ event: "send_closed", network, key: id.key, sent: false });
    return failure(503, "network_unavailable", network);
  }

  function answerFromState(id: Identified, state: KeyState): FacilitatorResponse | undefined {
    switch (state.status) {
      case "settled":
        if (state.intent.fingerprint !== id.fingerprint) return failure(500, "fingerprint_conflict", id.network);
        return successReply(state.hash ?? "", id.network, state.intent.from);
      case "aborted":
        // 送出していない（`aborted_before_send` を fsync 済み）。続けて処理してよい。
        return undefined;
      case "unresolved":
        return failure(500, "submission_unresolved", id.network);
      case "reverted":
        return failure(500, "submission_reverted", id.network);
      case "operator":
        return failure(500, "resolved_by_operator", id.network);
    }
  }

  async function handleSettle(bodyJson: unknown, receivedAt: number, signal: AbortSignal | undefined): Promise<FacilitatorResponse> {
    // 手順 1。
    const identified = identify(bodyJson, enabled, table);
    if (!identified.ok) return failure(400, identified.reason);
    const id = identified.value;
    if (frame !== undefined) {
      // mainnet の形の枠: 不変の同一性と方針（network・資産・domain・受取先・額。時刻を除く）を、記録・照合を受ける前に見る（設計 §5.2「検査の順」）。
      const binding = checkBinding(id, table, allowlistOf(id.network), undefined, 0, maxAmount);
      if (!binding.ok) return failure(400, binding.reason, id.network);
    }
    if (!isAvailable(id.network)) return failure(503, "network_unavailable", id.network);
    if (isHeld(id.network)) return failure(503, "network_held", id.network);
    // 手順 2（処理中のものは 3 で扱う）。
    const recorded = journalAnswer(id);
    if (recorded !== undefined) return recorded;
    // 手順 3: 処理中の同じ鍵。指紋が同じなら合流、違えば 5xx。
    const running = inFlight.get(id.key);
    if (running !== undefined) {
      if (running.fingerprint !== id.fingerprint) return failure(500, "fingerprint_conflict", id.network);
      log({ event: "coalesced", network: id.network, key: id.key });
      return await running.response;
    }
    const response = settle(id, receivedAt, signal).catch((): FacilitatorResponse => failure(500, "internal_error", id.network));
    inFlight.set(id.key, { fingerprint: id.fingerprint, response });
    try {
      return await response;
    } finally {
      inFlight.delete(id.key);
    }
  }

  async function handleVerify(bodyJson: unknown, receivedAt: number): Promise<FacilitatorResponse> {
    const identified = identify(bodyJson, enabled, table);
    if (!identified.ok) return { status: 400, body: { isValid: false, invalidReason: identified.reason } };
    const id = identified.value;
    const deadlines = deadlinesOf(id.network);
    const binding = checkBinding(id, table, allowlistOf(id.network), clock.now(), deadlines.validBeforeMarginMs, maxAmount);
    if (!binding.ok) return { status: 400, body: { isValid: false, invalidReason: binding.reason } };
    // mainnet の形の枠: 準備ができていなければ 503（Router は「決済を始めない」と読む。records §5.1 の 4 行目）。条件の検査の後。
    if (frame !== undefined && !(await frameReady(receivedAt + deadlines.facilitatorMs))) return { status: 503, body: { isValid: false, invalidReason: "facilitator_not_ready" } };
    // Base だけ: settle できる見込みが無ければ、支払いの前に断る（設計 §2.3）。
    if (isGuardedNetwork(id.network) && !(await isReady(id.network))) {
      return { status: 200, body: { isValid: false, invalidReason: "facilitator_not_ready", payer: id.authorization.from } };
    }
    try {
      const result = await within(chainOf(id.network).verify(id.paymentPayload, id.requirements), receivedAt + deadlines.facilitatorMs);
      // 判定と固定の理由だけ返す（SDK の `invalidMessage` は RPC の生の文言を含み得るので出さない）。
      return {
        status: 200,
        body: { isValid: result.isValid === true, ...(result.isValid !== true && typeof result.invalidReason === "string" ? { invalidReason: result.invalidReason } : {}), payer: id.authorization.from },
      };
    } catch (error) {
      noteRpcFailure(diagnostics, id.network, "sdk_verify", error);
      return { status: 502, body: { isValid: false, invalidReason: "verify_unavailable" } };
    }
  }

  function supported(): FacilitatorResponse {
    const kinds = [...enabled].map((network) => ({ x402Version: 2, scheme: "exact", network }));
    const signers = [...new Set([...enabled].map((n) => chainOf(n).writer.address))];
    return { status: 200, body: { kinds, extensions: [], signers: { "eip155:*": signers } } };
  }

  /** `GET /<token>/ready`（設計 §2.3）: Base だけを載せる。理由・残高・累計は返さない。 */
  async function ready(): Promise<FacilitatorResponse> {
    const networks: Record<string, { ready: boolean }> = {};
    if (frame !== undefined) networks[frame.network] = { ready: await frameReady(clock.now() + READY_READ_MS) };
    for (const network of enabled) if (isGuardedNetwork(network)) networks[network] = { ready: await isReady(network) };
    return { status: 200, body: { networks } };
  }

  /**
   * mainnet の形の枠の準備: 準備の口が true で、使えて（chain id の確認の不一致なし）、保留が無く、gas の条件（`mainnetGasDecisionOf` の準備の判定:
   * 値段の上限・手数料の形・L1 の分・累計の上限・入れた額の枠・残高・L1 を含む 5 件分の余裕）を、その場で新しく読んで満たすこと（控えを使い回さない）。
   */
  async function frameReady(deadlineAt: number): Promise<boolean> {
    if (frame === undefined) return false;
    if (frame.ready() !== true || !isAvailable(frame.network) || isHeld(frame.network)) return false;
    // 見積もりの寿命は準備の判定にも効く（読み始めから判定まで。settle と同じ値）。
    const readAt = clock.now();
    const facts = await mainnetGasFactsOf(frame.network, chainOf(frame.network), deadlineAt);
    if (facts === undefined) return false;
    // 勘定の範囲は残高を読み終えた時に確かめ済み（準備の口・verify でも。Codex R3 #1・R4 #2）。
    await holdWritesSettled();
    if (isHeld(frame.network) || draining || boundSignerOf(chainOf(frame.network), frame.network) === undefined) return false;
    const now = clock.now();
    if (now - readAt > MAINNET_ESTIMATE_MAX_AGE_MS || now < readAt) return false;
    // 頭の古さと先へのずれも送る口の直前と同じ ±60 秒（Codex R6 should-fix (a)）。
    if (!headTimeAcceptable(facts.headTimestampSeconds, now)) return false;
    return mainnetGasDecisionOf({ ...facts, balanceHold: balanceHeld.get(frame.network) === true }, gasPolicy!, { kind: "readiness" }).ok;
  }

  /**
   * mainnet の形の送る前の読み取り（手数料・残高と、1 つの新しい頭に固定した手数料の形・L1 の上限。並べて読み、読めなかった値は `undefined`）と、
   * 読み終えた時点の記録の累計（上端・下端）・入れた額・上限。L1 の口（`mainnetGas`）の無い I/O は `undefined`（送らない・準備なし）。
   * 手数料・見積もり・残高は reader の口（頭を選べない）で読むので、頭には固定していない（見積もりの寿命で古さを抑える）。
   */
  async function mainnetGasFactsOf(network: string, io: ChainIo, deadlineAt: number): Promise<MainnetGasFacts | undefined> {
    const gas = io.mainnetGas;
    const balanceOf = io.reader.nativeBalance;
    if (gas === undefined || gasPolicy === undefined) return undefined;
    // 残高は起動で確かめた署名者の口座だけを読む（writer の address を後から替えても読まない: Codex R5 #4）。
    const signer = boundSignerOf(io, network);
    if (signer === undefined) return undefined;
    const read = <T>(op: FacilitatorRpcOp, work: () => Promise<T>): Promise<T | undefined> => {
      let pending: Promise<T>;
      try {
        pending = work();
      } catch (error) {
        pending = Promise.reject(error);
      }
      return within(pending, deadlineAt).catch((error: unknown) => {
        noteRpcFailure(diagnostics, network, op, error);
        return undefined;
      });
    };
    const [fees, snapshot, balanceWei] = await Promise.all([
      read("fees_per_gas", () => io.reader.feesPerGas()),
      read("fees_per_gas", () => gas.snapshot(gasPolicy.l1TxBytesMax)),
      read("native_balance", () => {
        if (balanceOf === undefined) return Promise.reject(new Error("no balance reader"));
        const pending = balanceOf(signer);
        // 読み終えた時に（期限の後でも、ほかの読み取りを待たずに）勘定の範囲と比べる（Codex R4 #2）。
        // この続き（と書き始めた保留の行）は drain が数える: 停止は、期限を過ぎた読み取りの行を書き終えてから lock を放す（Codex R5 #3）。
        void track(
          pending.then(
            (balance) => {
              latchBalance(network, balance);
              return holdWritesSettled();
            },
            () => undefined,
          ),
        );
        return pending;
      }),
    ]);
    const pinned = isRecord(snapshot) ? snapshot : undefined;
    const headTimestampSeconds = pinned?.["headTimestampSeconds"];
    return {
      fees,
      // 頭の時刻の無い読み取りは、頭を確かめていない（送らない）。
      headFresh: pinned !== undefined && isUint(headTimestampSeconds),
      ...(isUint(headTimestampSeconds) ? { headTimestampSeconds } : {}),
      form: pinned?.["form"] as MainnetFeeForm | undefined,
      startForm: gas.startForm,
      l1UpperBoundWei: pinned?.["l1UpperBoundWei"] as bigint | undefined,
      balanceWei,
      spentWei: spent.get(network) ?? 0n,
      ...balanceLedgerOf(network),
      balanceHold: balanceHeld.get(network) === true,
      fundedWei: funded.get(network),
      capWei: effectiveCap(network),
    };
  }

  /**
   * 起動時: journal を読み、gas の累計と上限を復元し、未解決を chain で照合する。解けないものは保留。
   * 旧形式の journal・env の上限と journal の `gas_cap_init` の違いは `StartupError`（起動しない。hosted 設計 §2.2）。
   */
  /**
   * mainnet の形の起動の状態（Codex R4 #3）: start の前と途中は全ての要求を断り、全て通った時だけ受け始める。
   * どこかで失敗すれば（署名者の違い・説明のつかない残高・journal の形など）、以後この核はずっと全てを断る。
   */
  async function start(): Promise<void> {
    try {
      await startUnguarded();
    } catch (error) {
      if (frame !== undefined) closeForever();
      throw error;
    }
    if (frame !== undefined) mainnetStartedOk = true;
  }

  async function startUnguarded(): Promise<void> {
    if (started) throw new Error("already started");
    started = true;
    for (const network of enabled) if (chainOf(network).chainCheck !== undefined) chainState.set(network, "unchecked");
    const records = await options.journal.load();
    checkGasJournal(records);
    // mainnet の形: 費用の欄（予約と実費の成分）と、理由の要る行を、状態に写す前に確かめる（欠けを 0 と読まない）。
    if (frame !== undefined) {
      replayNegative = checkMainnetGasJournal(records, frame.network).negative;
      frameRecords.push(...records);
    }
    for (const record of records) {
      // mainnet の形の保留の行: 記録した範囲は、そこまでの再生の範囲と同じであること（書き換えた範囲を受けない）。
      if (frame !== undefined && record.type === "gas_cap_raise" && record.observedBalanceWei !== undefined) {
        const range = expectedRangeOf(record.network);
        if (range === undefined || record.expectedLowWei !== range.low.toString() || record.expectedHighWei !== range.high.toString()) throw new StartupError("journal_transition_invalid");
      }
      applyRecord(record);
    }
    // 上限: env の値は journal の `gas_cap_init` と照合するだけ（env の書き換えで黙って補充できない）。全部を確かめてから書く。
    // mainnet の形の初期の上限は、核の方針（承認した値）。束・env・`ChainIo` の値では選べない。上げるのは停止中の道具の `gas_cap_raise` だけ。
    const initialCapOf = (network: string): bigint => gasPolicy?.maxCumulativeSpendWei ?? chainOf(network).gasCap;
    const fresh: string[] = [];
    for (const network of enabled) {
      const recorded = capInit.get(network);
      if (recorded === undefined) fresh.push(network);
      else if (recorded !== initialCapOf(network)) throw new StartupError(`gas_cap_env_mismatch:${network}`);
    }
    if (frame !== undefined && gasPolicy !== undefined) {
      // mainnet の形: 最初の起動は、確かめた頭に固定した基準（nonce 0 の署名者で、申告した入れた額と同じ残高）を入れた額として
      // 初期の行に書く（枠を超えれば起動しない）。以後は、残高の保留があれば起動しない。無ければ残高を 1 度読み、勘定の範囲
      // [入れた額 − 確定した額 − 未解決の予約, 入れた額 − 確定した額] の外（記録の外の入金・出金）なら保留の行を書いて起動しない。
      // 訂正（`addFundedWei`・`lossWei`）を書けるのは停止中の道具だけ。
      const network = frame.network;
      const io = chainOf(network);
      const gas = io.mainnetGas;
      // 署名者は渡された writer そのもの（診断の包みの内側）から 1 度だけ読む（Codex R6 C(i)）。包みの address が違えば起動しない。
      const actualSigner = String(innerWriters.get(network)?.address).toLowerCase() as Hex;
      if (String(io.writer.address).toLowerCase() !== actualSigner) throw new StartupError("gas_signer_mismatch");
      // 以後の残高の読み取り・判定・送る口はこの値だけを使う（起動の後に writer の address を替えても: Codex R5 #4）。
      mainnetSigner = actualSigner;
      if (fresh.includes(network)) {
        let baseline: unknown;
        try {
          if (gas === undefined) throw new Error("no mainnet gas reads");
          baseline = await within(gas.firstStartBalance(), clock.now() + 60_000);
        } catch (error) {
          throw error instanceof StartupError ? error : new StartupError("gas_balance_unavailable");
        }
        if (!isUint(baseline)) throw new StartupError("gas_balance_unavailable");
        if (baseline > gasPolicy.maxFundedWei) throw new StartupError("gas_funded_over_frame");
        await append({ type: "gas_cap_init", network, capWei: initialCapOf(network).toString(), fundedWei: baseline.toString(), signer: actualSigner, at: clock.now() });
      } else {
        // 入れた額は署名者に結び付く: 鍵から求めた署名者が初期の行の署名者と違えば、残高も読まずに起動しない（Codex R3 #3）。
        if (fundedSigner.get(network) !== actualSigner) throw new StartupError("gas_signer_mismatch");
        const total = funded.get(network);
        if (total === undefined || total > gasPolicy.maxFundedWei) throw new StartupError("gas_funded_over_frame");
        if (balanceHeld.get(network) === true) throw new StartupError("gas_balance_unexplained");
        const balanceOf = io.reader.nativeBalance;
        let balance: unknown;
        try {
          if (balanceOf === undefined) throw new Error("no balance reader");
          const pending = balanceOf(actualSigner);
          // 読み終えた時に（期限の後でも）勘定の範囲と比べる。この続き（と書き始めた保留の行）は drain が数える: 起動が期限で失敗しても、
          // 入口は読み取りと保留の行が終わるまで lock を放さない（Codex R7 #1）。
          void track(
            pending.then(
              (late) => {
                latchBalance(network, late);
                return holdWritesSettled();
              },
              () => undefined,
            ),
          );
          balance = await within(pending, clock.now() + 60_000);
        } catch {
          throw new StartupError("gas_balance_unavailable");
        }
        if (!isUint(balance)) throw new StartupError("gas_balance_unavailable");
        latchBalance(network, balance);
        await holdWritesSettled();
        if (balanceHeld.get(network) === true) throw new StartupError("gas_balance_unexplained");
      }
    }
    // 最初の起動: env の上限を fsync で書く（listen の前。`append` は fsync まで待つ）。
    for (const network of fresh) if (frame === undefined) await append({ type: "gas_cap_init", network, capWei: initialCapOf(network).toString(), at: clock.now() });
    for (const [key, state] of keys) {
      if (state.status !== "unresolved") continue;
      const network = state.intent.network;
      const io = options.chains.get(network);
      if (io === undefined || !enabled.has(network)) {
        // 有効でない network の未解決: その network は使わないが、記録として残す。
        log({ event: "unresolved_on_disabled_network", network, key });
        continue;
      }
      // chain id を遅れて確かめる network（Base）は、起動時に RPC を読まずに保留にし、復帰に任せる（listen を遅らせない。設計 §2.5）。
      // mainnet の形の核は、旧い起動時の照合（testnet の決まり）を使わない: chain を読まずに保留にする。保留を解くのは P-T9c の守られた復帰
      // （送る前に未使用を読み直す・hash の形と事実の一致・同じ鍵の送出は 1 回・journal の fsync の後に応答）で、それが入るまで解く道は無い。
      if (frame !== undefined || io.chainCheck !== undefined) {
        hold(network, key, "unresolved_at_startup");
        continue;
      }
      const resolved = await resolveUnresolved(key, state, io, clock.now() + 60_000, false).catch(() => false);
      if (!resolved) hold(network, key, "unresolved_at_startup");
    }
    // 値は wei だけ（鍵・token は出さない）。
    for (const network of enabled) log({ event: "gas_budget", network, capWei: (effectiveCap(network) ?? 0n).toString(), spentWei: (spent.get(network) ?? 0n).toString() });
    log({ event: "started", held: [...held.keys()] });
    for (const network of chainState.keys()) checkChain(network);
  }

  /** 未解決の鍵の照合（起動時と、Base の復帰）。解けたら終端を追記して true。`boundAppend`: 追記も期限で打ち切る（復帰。追記は裏で続き、次の回で解ける）。 */
  async function resolveUnresolved(key: string, state: KeyState, io: ChainIo, startupDeadline: number, boundAppend: boolean): Promise<boolean> {
    const record = async (r: JournalRecord): Promise<void> => {
      if (!boundAppend) return append(r);
      if (journalFailed) throw new Error("journal failed");
      return within(append(r), startupDeadline);
    };
    const intent = state.intent;
    const asset = intent.asset as Hex;
    const from = intent.from as Hex;
    const value = BigInt(intent.value);
    let hash = state.hash as Hex | undefined;
    /**
     * 数える gas: hash が journal にある（自分の送出の tx）なら receipt の実費。hash が無く `AuthorizationUsed` から tx を見つけたときは
     * その tx が自分の送出とは限らない（他で使われ、自分の送出は別に revert したかもしれない）ので、予約（自分の送出の最悪値）を書く。
     * 実行の分は予約を超えない（gasUsed ≤ gas 上限、effectiveGasPrice ≤ maxFeePerGas）。**L1 の分は超え得る**: testnet の L1 の予約
     * （`L1_FEE_RESERVE_WEI`）は固定の見積もりで上限ではない（P-T0 (5)）。なので予約を書く再生は、L1 の分では安全側とは限らない（testnet の道だけ。
     * mainnet の形の核はこの照合をせず保留にし、L1 の分は上限の口から予約して、超えた実費は `cost_above_reservation` で止める）。
     */
    let ours = true;
    if (hash === undefined) {
      ours = false;
      const used = await within(io.reader.authorizationState(asset, from, intent.nonce as Hex), startupDeadline);
      if (!used) return false; // 送出中かもしれない（hash 無し）。運用者の判断。
      const found = await reconcile(
        {
          network: intent.network,
          asset,
          authorization: { from, to: intent.to as Hex, value, validAfter: BigInt(intent.validAfter), validBefore: BigInt(intent.validBefore), nonce: intent.nonce as Hex },
        },
        startupDeadline,
      );
      if (found === undefined) return false;
      hash = found.hash;
    }
    const receipt = await within(io.reader.receipt(hash), startupDeadline);
    if (receipt === undefined) return false;
    const gasUsedWei = ours ? actualGasOf(intent.network, receipt).toString() : intent.gasReservedWei;
    if (receipt.status === "reverted") {
      await record({ type: "reverted", key, hash, via: "startup", gasUsedWei, at: clock.now() });
      log({ event: "resolved_at_startup", key, outcome: "reverted", transaction: hash });
      return true;
    }
    if (matchingTransfers(receipt, asset, from, intent.to, value) !== 1) return false;
    await record({ type: "settled", key, hash, blockNumber: receipt.blockNumber.toString(), via: "startup", gasUsedWei, at: clock.now() });
    log({ event: "resolved_at_startup", key, outcome: "settled", transaction: hash });
    return true;
  }

  function handle(request: FacilitatorRequest, guard: HttpGuard): Promise<FacilitatorResponse> {
    // drain の後の要求は断る（数えない）。受けた要求は処理の終わりまで数える。
    if (draining) return Promise.resolve({ status: 503, body: { error: "draining" } });
    // mainnet の形: start が全て通るまでは断る（start の失敗の後は上の drain で断る: Codex R4 #3）。
    if (frame !== undefined && !mainnetStartedOk) return Promise.resolve({ status: 503, body: { error: "starting" } });
    return track(handleRequest(request, guard));
  }

  async function handleRequest(request: FacilitatorRequest, guard: HttpGuard): Promise<FacilitatorResponse> {
    const receivedAt = clock.now();
    if (!started) return { status: 503, body: { error: "starting" } };
    if (headerOf(request.headers, "origin") !== undefined) return { status: 403, body: { error: "forbidden" } };
    if (headerOf(request.headers, "host") !== `127.0.0.1:${guard.port()}`) return { status: 403, body: { error: "forbidden" } };
    if (frame !== undefined) {
      const routed = mainnetFrameRequest(request, guard);
      if ("response" in routed) return routed.response;
      if (routed.op === "supported") return supported();
      if (routed.op === "ready") return await ready();
      return await handleOperation(routed.op, request, receivedAt, diagnostics === NOOP_DIAGNOSTICS ? undefined : performance.now());
    }
    const segments = request.url.split("/");
    // `/<token>/<op>` だけ（query・余分な段は拒む）。
    if (segments.length !== 3 || segments[0] !== "" || request.url.includes("?")) return { status: 404, body: { error: "not_found" } };
    const [, token, op] = segments as [string, string, string];
    if (!sameToken(token, guard.token)) return { status: 404, body: { error: "not_found" } };
    if (op === "supported") {
      if (request.method !== "GET") return { status: 405, body: { error: "method_not_allowed" } };
      return supported();
    }
    if (op === "ready") {
      if (request.method !== "GET") return { status: 405, body: { error: "method_not_allowed" } };
      return await ready();
    }
    if (op !== "verify" && op !== "settle") return { status: 404, body: { error: "not_found" } };
    return await handleOperation(op, request, receivedAt, diagnostics === NOOP_DIAGNOSTICS ? undefined : performance.now());
  }

  /**
   * verify・settle の本体。`startedAt` が `undefined`（sink が `NOOP`）なら今と同じ経路（scope も記録も無い）。
   * sink があるとき（§5.1）: 本文が JSON として読めたら `cid` の入力（形どおりのときだけ）を診断の scope に入れて handler を動かし
   * （中の RPC の記録に `cid` が付く）、応答を作った後で scope の中で `stage: verify | settle` を 1 回 push する。本文を読む前の拒否は scope の外で 1 回。
   */
  async function handleOperation(op: "verify" | "settle", request: FacilitatorRequest, receivedAt: number, startedAt: number | undefined): Promise<FacilitatorResponse> {
    const early = (response: FacilitatorResponse): FacilitatorResponse => {
      if (startedAt !== undefined) safeEmit(diagnostics, () => responseCaptureOf(op, response, startedAt, undefined));
      return response;
    };
    if (request.method !== "POST") return early({ status: 405, body: { error: "method_not_allowed" } });
    const contentType = headerOf(request.headers, "content-type") ?? "";
    if (!/^application\/json(\s*;.*)?$/i.test(contentType)) return early({ status: 415, body: { error: "unsupported_media_type" } });
    if (Buffer.byteLength(request.body, "utf8") > MAX_BODY_BYTES) return early({ status: 413, body: { error: "payload_too_large" } });
    let bodyJson: unknown;
    try {
      bodyJson = JSON.parse(request.body);
    } catch {
      return early(op === "verify" ? { status: 400, body: { isValid: false, invalidReason: "malformed_request" } } : failure(400, "malformed_request"));
    }
    const run = (): Promise<FacilitatorResponse> => (op === "verify" ? handleVerify(bodyJson, receivedAt) : handleSettle(bodyJson, receivedAt, request.signal));
    if (startedAt === undefined) return await run();
    const cidInput = diagCidInputOf(bodyJson);
    const network = diagNetworkOf(bodyJson);
    return await withDiagnosticScope(cidInput === undefined ? {} : { cidInput }, async () => {
      const response = await run();
      safeEmit(diagnostics, () => responseCaptureOf(op, response, startedAt, network));
      return response;
    });
  }

  const facilitator: EvmFacilitator = {
    start,
    handle,
    heldNetworks: () => [...held.keys()],
    gasSpent: (network) => spent.get(network) ?? 0n,
    gasCap: (network) => effectiveCap(network),
    drain: {
      close: () => {
        draining = true;
        for (const cancel of backgroundCancels) cancel();
        backgroundCancels.clear();
      },
      outstanding: () => outstanding,
      // 上限の時計は実時間（試験の偽の timer ではない。drain は process の終わりの判断）。
      idle: (timeoutMs) =>
        outstanding === 0
          ? Promise.resolve(true)
          : new Promise<boolean>((resolve) => {
              const done = (): void => {
                clearTimeout(guard);
                resolve(true);
              };
              const guard = setTimeout(() => {
                idleWaiters.delete(done);
                resolve(outstanding === 0);
              }, timeoutMs);
              idleWaiters.add(done);
            }),
    },
  };
  // 核は凍らせる（欄の写し・defineProperty で口を替えられない）。入れ子の `drain` も凍らせる。
  Object.freeze(facilitator.drain);
  Object.freeze(facilitator);
  REGISTERED_CORES.add(facilitator);
  REGISTERED_HANDLERS.set(facilitator, handle);
  // mainnet の登録は、核自身の組み立て（枠がある）で決まる。呼ぶ側は選べない。
  if (frame !== undefined) MAINNET_CORES.add(facilitator);
  return facilitator;
}

/* ──────────────────────────────────────────────────────────────────────────────
 * node:http の層
 * ────────────────────────────────────────────────────────────────────────────── */

/** 本文を上限まで読む（超えれば `undefined`）。 */
function readBody(req: IncomingMessage, maxBytes: number): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        over = true;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(over ? undefined : Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/** bind してよいアドレス（hosted 設計 §2.1。コンテナの中は `0.0.0.0`: docker の publish はコンテナの eth0 に届く）。 */
export const BIND_ADDRESSES: ReadonlySet<string> = new Set(["127.0.0.1", "0.0.0.0"]);
export const DEFAULT_BIND = "127.0.0.1";

/**
 * `facilitator` を `<host>:<port>` に bind する（`host` は `BIND_ADDRESSES` だけ、既定 `127.0.0.1`）。`port` 0 は使い捨て（試験）。
 * `Host` の検査は bind によらず `127.0.0.1:<port>` の完全一致のまま（Router は loopback で直接、Worker は Caddy の書き換えで同じ値）。
 */
export async function listenFacilitator(
  facilitator: EvmFacilitator,
  token: string,
  port: number,
  host: string = DEFAULT_BIND,
  readinessToken?: string,
): Promise<{ server: Server; port: number; host: string }> {
  if (!REGISTERED_CORES.has(facilitator)) throw new Error("facilitator: not a registered core (only the object returned by createEvmFacilitator can listen)");
  // mainnet の形の核は、Server を返すこの道では listen しない（閉じた後に bind し直せる Server を渡さない）。
  if (MAINNET_CORES.has(facilitator)) throw new Error("mainnet frame: a mainnet core listens only through listenMainnetFacilitator (it returns a close-only listener)");
  const bound = await bindCore(facilitator, token, port, host, readinessToken, undefined);
  return { server: bound.server, port: bound.port, host: bound.host };
}

/** mainnet の形の listen の口: 閉じることと、bind したアドレスを読むことだけ（Server は渡さない。凍らせて返す）。 */
export interface MainnetListener {
  close(): Promise<void>;
  address(): { readonly host: string; readonly port: number };
}

/**
 * mainnet の形の核を listen する（試験の入口だけが呼ぶ）。決まりは `listenFacilitator` と同じに加えて、起動の確かめの許可が要る。
 * 返すのは閉じるだけの口。閉じた後は、同じ Server が bind し直されてもすぐ閉じ、届いた要求には答えない。
 */
export async function listenMainnetFacilitator(
  facilitator: EvmFacilitator,
  token: string,
  port: number,
  host: string = DEFAULT_BIND,
  readinessToken?: string,
): Promise<{ listener: MainnetListener; port: number; host: string }> {
  if (!REGISTERED_CORES.has(facilitator)) throw new Error("facilitator: not a registered core (only the object returned by createEvmFacilitator can listen)");
  if (!MAINNET_CORES.has(facilitator)) throw new Error("mainnet frame: not a mainnet core");
  const state = { closed: false };
  const bound = await bindCore(facilitator, token, port, host, readinessToken, state);
  const server = bound.server;
  const address = Object.freeze({ host: bound.host, port: bound.port });
  const listener: MainnetListener = Object.freeze({
    close: async (): Promise<void> => {
      state.closed = true;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
    address: () => address,
  });
  return { listener, port: bound.port, host: bound.host };
}

/**
 * 登録された核を bind する（`listenFacilitator`・`listenMainnetFacilitator` の共通の続き）。答えるのは組み立ての時に捕まえた口だけ。
 * `closedState` があれば（mainnet の形）、閉じた後の要求には答えず、2 回目の bind（閉じた後を含む）はすぐ閉じる。
 */
async function bindCore(
  facilitator: EvmFacilitator,
  token: string,
  port: number,
  host: string,
  readinessToken: string | undefined,
  closedState: { readonly closed: boolean } | undefined,
): Promise<{ server: Server; port: number; host: string }> {
  // 登録された核（`createEvmFacilitator` が返した object そのもの）だけを listen する。写し・Proxy・包む object は、種別によらず拒む。
  const registeredHandle = REGISTERED_HANDLERS.get(facilitator);
  if (!REGISTERED_CORES.has(facilitator) || registeredHandle === undefined) throw new Error("facilitator: not a registered core (only the object returned by createEvmFacilitator can listen)");
  if (!TOKEN_PATTERN.test(token)) throw new Error("EVM_FACILITATOR_TOKEN must be 32+ characters of [A-Za-z0-9_-]");
  if (!BIND_ADDRESSES.has(host)) throw new Error("bind address must be 127.0.0.1 or 0.0.0.0");
  // mainnet の形の核（核の形で決める。呼ぶ側が準備の token を省いても外れない）、または準備の口の token がある時: bind は 127.0.0.1 だけ、
  // 2 つの token は両方あり、形どおりで互いに違う。
  if (MAINNET_CORES.has(facilitator) || readinessToken !== undefined) {
    if (host !== DEFAULT_BIND || readinessToken === undefined || !TOKEN_PATTERN.test(readinessToken) || sameToken(readinessToken, token)) {
      throw new Error("mainnet frame: bind must be 127.0.0.1 and the two tokens must be distinct");
    }
  }
  // mainnet の形の核: 起動の確かめを通った許可（1 回だけ・有効な時間の中）が要る。許可は使った時に消す。
  const grant = MAINNET_CORES.has(facilitator) ? MAINNET_LISTEN_GRANTS.get(facilitator) : undefined;
  if (MAINNET_CORES.has(facilitator)) {
    MAINNET_LISTEN_GRANTS.delete(facilitator);
    if (grant === undefined || !(grant.clock.now() <= grant.untilMs)) throw new Error("mainnet frame: no current preflight (listen needs a fresh preflight grant)");
  }
  let bound = port;
  const guard: HttpGuard = { token, port: () => bound, ...(readinessToken === undefined ? {} : { readinessToken }) };
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    // 閉じた mainnet の口: 答えない（応答を書かずに切る）。
    if (closedState?.closed === true) {
      res.destroy();
      req.destroy();
      return;
    }
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) controller.abort();
    });
    void (async () => {
      let response: FacilitatorResponse;
      try {
        const declared = req.headers["content-length"];
        const body = declared !== undefined && /^\d+$/.test(declared) && Number(declared) > MAX_BODY_BYTES ? undefined : await readBody(req, MAX_BODY_BYTES);
        response =
          body === undefined
            ? { status: 413, body: { error: "payload_too_large" } }
            : await registeredHandle({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body, signal: controller.signal }, guard);
      } catch {
        response = { status: 500, body: { error: "internal_error" } };
      }
      const text = JSON.stringify(response.body);
      res.writeHead(response.status, { "content-type": "application/json", "cache-control": "no-store", "content-length": Buffer.byteLength(text) });
      res.end(text);
    })();
  });
  // mainnet の形の核: bind の直前（この確かめ直しのほかに await を挟まない）に、chain の頭を確かめ直す。落ちれば bind しない。
  if (grant !== undefined) {
    await grant.recheck();
    // 確かめ直しの間に許可の期限が切れていれば bind しない（この後 bind まで await は無い）。
    if (!(grant.clock.now() <= grant.untilMs)) throw new Error("mainnet frame: no current preflight (the grant expired during the recheck)");
  }
  if (closedState !== undefined) {
    // bind は 1 回だけ: 2 回目の listening（閉じた後に同じ Server を bind し直した時を含む）は、すぐ閉じる。
    let listenings = 0;
    server.on("listening", () => {
      listenings += 1;
      if (listenings > 1 || closedState.closed) server.close();
    });
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server has no TCP address");
  bound = address.port;
  return { server, port: bound, host: address.address };
}

/* ──────────────────────────────────────────────────────────────────────────────
 * 永続の journal（ndjson、追記と fsync）
 * ────────────────────────────────────────────────────────────────────────────── */

const RECORD_TYPES: ReadonlySet<string> = new Set(["submit_intent", "aborted_before_send", "submitted", "settled", "reverted", "resolved_by_operator", "gas_cap_init", "gas_cap_raise"]);
const GAS_CAP_TYPES: ReadonlySet<string> = new Set(["gas_cap_init", "gas_cap_raise"]);
/** 上限・補充の額（正の wei の 10 進、uint256 の桁まで）。 */
const POSITIVE_WEI = /^[1-9][0-9]{0,77}$/;
/** 補充の理由の長さの上限（文字）。 */
export const MAX_REASON_LENGTH = 200;
/** C0・C1 の制御文字と行・段落の区切り。 */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** 補充の理由: 空（空白だけ）でなく、制御文字を含まず、`MAX_REASON_LENGTH` 文字まで。 */
export function isValidReason(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= MAX_REASON_LENGTH && !CONTROL_CHARACTERS.test(value);
}

/** 旧形式（gas の欄の無い記録・`gas_cap_init` の無い支払い）の journal の拒否の文言（固定）。 */
export const OLD_FORMAT_MESSAGE = "journal_old_format: start with a new journal (gas fields or gas_cap_init missing)";

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((k) => own.includes(k));
}

/** 読み方。既定は testnet（自前の facilitator の testnet の network だけ）。mainnet の形はその 1 つの network の行だけを受ける。 */
export interface JournalParseMode {
  readonly mainnetNetwork?: string;
}

/**
 * mainnet の形の上限の行: `gas_cap_init` は入れた額 `fundedWei` が必須。`gas_cap_raise` は `addWei`（0 も可）に加えて
 * `addFundedWei`・`lossWei` を持てる（正の欄が 1 つあることは `checkMainnetGasJournal`）。network は核の 1 つだけ。
 */
function parseMainnetGasCapLine(value: Record<string, unknown>, lineNo: number, network: string): JournalRecord {
  const init = value["type"] === "gas_cap_init";
  const own = Object.keys(value);
  const required = init ? ["type", "network", "capWei", "fundedWei", "signer", "at"] : ["type", "network", "signer", "addWei", "reason", "at"];
  const optional = init ? [] : ["addFundedWei", "lossWei", "observedBalanceWei", "expectedLowWei", "expectedHighWei"];
  if (!required.every((k) => own.includes(k)) || !own.every((k) => required.includes(k) || optional.includes(k))) throw new Error(`journal line ${lineNo}: malformed ${String(value["type"])}`);
  if (value["network"] !== network) throw new Error(`journal line ${lineNo}: unknown network`);
  if (typeof value["signer"] !== "string" || !MAINNET_SIGNER_PATTERN.test(value["signer"])) throw new Error(`journal line ${lineNo}: malformed signer`);
  const amounts = init
    ? [["capWei", POSITIVE_WEI], ["fundedWei", CANONICAL_UINT]]
    : [
        ["addWei", CANONICAL_UINT],
        ["addFundedWei", CANONICAL_UINT],
        ["lossWei", CANONICAL_UINT],
        ["observedBalanceWei", CANONICAL_UINT],
        ["expectedLowWei", CANONICAL_INT],
        ["expectedHighWei", CANONICAL_INT],
      ];
  for (const [name, pattern] of amounts as Array<[string, RegExp]>) {
    const amount = value[name];
    if (amount === undefined && !required.includes(name)) continue;
    if (typeof amount !== "string" || !pattern.test(amount)) throw new Error(`journal line ${lineNo}: malformed wei amount`);
  }
  if (!init && !isValidReason(value["reason"])) throw new Error(`journal line ${lineNo}: gas_cap_raise needs a reason`);
  if (typeof value["at"] !== "number" || !Number.isSafeInteger(value["at"]) || value["at"] < 0) throw new Error(`journal line ${lineNo}: malformed at`);
  return value as unknown as JournalRecord;
}

/** 1 行を読む。形が違えば例外（起動しない: 運用者が直す）。`resolved_by_operator` は理由が必須。旧形式の行は `StartupError`（固定の文言）。 */
export function parseJournalLine(line: string, lineNo: number, mode: JournalParseMode = {}): JournalRecord {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new Error(`journal line ${lineNo} is not JSON`);
  }
  if (!isRecord(value) || typeof value["type"] !== "string" || !RECORD_TYPES.has(value["type"])) {
    throw new Error(`journal line ${lineNo} is not a facilitator record`);
  }
  if (GAS_CAP_TYPES.has(value["type"]) && mode.mainnetNetwork !== undefined) return parseMainnetGasCapLine(value, lineNo, mode.mainnetNetwork);
  if (GAS_CAP_TYPES.has(value["type"])) {
    // 上限の記録: 欄はちょうど決まったものだけ。
    const init = value["type"] === "gas_cap_init";
    if (!exactKeys(value, init ? ["type", "network", "capWei", "at"] : ["type", "network", "addWei", "reason", "at"])) throw new Error(`journal line ${lineNo}: malformed ${value["type"]}`);
    if (typeof value["network"] !== "string" || !SELF_FACILITATOR_NETWORKS.has(value["network"])) throw new Error(`journal line ${lineNo}: unknown network`);
    const amount = value[init ? "capWei" : "addWei"];
    if (typeof amount !== "string" || !POSITIVE_WEI.test(amount)) throw new Error(`journal line ${lineNo}: malformed wei amount`);
    if (!init && !isValidReason(value["reason"])) throw new Error(`journal line ${lineNo}: gas_cap_raise needs a reason`);
    if (typeof value["at"] !== "number" || !Number.isSafeInteger(value["at"]) || value["at"] < 0) throw new Error(`journal line ${lineNo}: malformed at`);
    return value as unknown as JournalRecord;
  }
  if (typeof value["key"] !== "string") throw new Error(`journal line ${lineNo} is not a facilitator record`);
  const gasField = value["type"] === "submit_intent" ? "gasReservedWei" : value["type"] === "settled" || value["type"] === "reverted" ? "gasUsedWei" : undefined;
  if (gasField !== undefined) {
    const gas = value[gasField];
    // 欄が無い = 旧形式（ローカル版の journal）。持ち込まない（hosted 設計 §2.2）。
    if (gas === undefined) throw new StartupError(OLD_FORMAT_MESSAGE);
    if (typeof gas !== "string" || !CANONICAL_UINT.test(gas)) throw new Error(`journal line ${lineNo}: malformed ${gasField}`);
  }
  if (value["type"] === "resolved_by_operator" && (typeof value["reason"] !== "string" || value["reason"].trim() === "")) {
    throw new Error(`journal line ${lineNo}: resolved_by_operator needs a reason`);
  }
  if ((value["type"] === "submitted" || value["type"] === "settled" || value["type"] === "reverted") && (typeof value["hash"] !== "string" || !BYTES32.test(value["hash"]))) {
    throw new Error(`journal line ${lineNo}: malformed hash`);
  }
  return value as unknown as JournalRecord;
}

/**
 * 読んだ記録の全体の検査（`start`・`raise-cap` の両方。注入の journal にも効く）。違えば `StartupError`（固定の文言）。
 * - 旧形式: gas の欄の無い `submit_intent`・`settled`・`reverted`、またはその network の `gas_cap_init` より前（無い）の `submit_intent`。
 * - `gas_cap_init` は network ごとに 1 つ。`gas_cap_raise` はその network の `gas_cap_init` の後だけ。
 */
export function checkGasJournal(records: readonly JournalRecord[]): void {
  const inited = new Set<string>();
  const weiOf = (value: unknown, pattern: RegExp): void => {
    if (value === undefined) throw new StartupError(OLD_FORMAT_MESSAGE);
    if (typeof value !== "string" || !pattern.test(value)) throw new StartupError("journal_malformed");
  };
  for (const record of records) {
    const raw = record as unknown as Record<string, unknown>;
    switch (record.type) {
      case "gas_cap_init":
        weiOf(raw["capWei"], POSITIVE_WEI);
        if (inited.has(record.network)) throw new StartupError("journal_gas_cap_invalid");
        inited.add(record.network);
        break;
      case "gas_cap_raise":
        // mainnet の形の行（入れた額・損失の欄を持つ）は上限の分が 0 でもよい（正の欄が 1 つあることは `checkMainnetGasJournal` が確かめる）。
        weiOf(raw["addWei"], raw["addFundedWei"] === undefined && raw["lossWei"] === undefined && raw["observedBalanceWei"] === undefined ? POSITIVE_WEI : CANONICAL_UINT);
        if (!inited.has(record.network)) throw new StartupError("journal_gas_cap_invalid");
        break;
      case "submit_intent":
        weiOf(raw["gasReservedWei"], CANONICAL_UINT);
        if (!inited.has(record.network)) throw new StartupError(OLD_FORMAT_MESSAGE);
        break;
      case "settled":
      case "reverted":
        weiOf(raw["gasUsedWei"], CANONICAL_UINT);
        break;
      default:
        break;
    }
  }
}

/** journal のファイル（追記と fsync）。 */
export interface JournalFile {
  write(text: string): Promise<void>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/** journal が使うファイル系の操作（試験は差し替える）。 */
export interface JournalFs {
  exists(target: string): boolean;
  /** 1 段だけ作る（0700）。既にあれば何もしない。 */
  mkdir(target: string): void;
  /** 無ければ `undefined`。 */
  readText(target: string): string | undefined;
  /** 追記で開く（無ければ 0600 で作る）。 */
  openAppend(target: string): Promise<JournalFile>;
  /** ディレクトリを開いて fsync する（中の項目の作成を永続にする）。 */
  fsyncDir(target: string): Promise<void>;
}

export const nodeJournalFs: JournalFs = {
  exists(target) {
    return existsSync(target);
  },
  mkdir(target) {
    try {
      mkdirSync(target, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  },
  readText(target) {
    try {
      return readFileSync(target, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  },
  async openAppend(target) {
    const handle: FileHandle = await open(target, "a", 0o600);
    return {
      write: async (text) => {
        await handle.write(text);
      },
      sync: () => handle.sync(),
      close: () => handle.close(),
    };
  },
  async fsyncDir(target) {
    const handle = await open(target, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
};

/**
 * ndjson の journal。`load` が終わるまで使わない（`start` の前、server の listen の前に呼ばれる）。
 * ファイルと、その親から root までのディレクトリを（新しく作ったかによらず）fsync してから受け入れる（Codex I-1 #3・I-2 #5）:
 * 電源断でファイルの中身だけ fsync され、ディレクトリの項目が消えて journal ごと無くなることを防ぐ。
 */
export function createFileJournal(file: string, fs: JournalFs = nodeJournalFs, mode: JournalParseMode = {}): FacilitatorJournal & { close(): Promise<void> } {
  const target = path.resolve(file);
  let handle: JournalFile | undefined;
  let chain: Promise<void> = Promise.resolve();
  return {
    async load(): Promise<readonly JournalRecord[]> {
      const dir = path.dirname(target);
      // 無い祖先を上から作る。
      const created: string[] = [];
      for (let current = dir; !fs.exists(current); ) {
        created.unshift(current);
        const parent = path.dirname(current);
        if (parent === current) break;
        current = parent;
      }
      for (const d of created) fs.mkdir(d);
      const records = (fs.readText(target) ?? "")
        .split("\n")
        .map((line, index) => ({ line, index }))
        .filter(({ line }) => line.trim() !== "")
        .map(({ line, index }) => parseJournalLine(line, index + 1, mode));
      const opened = await fs.openAppend(target);
      try {
        // **起動のたびに**ファイルと、その親から root までの全ディレクトリを深い方から fsync する（Codex I-2 #5）。
        // 「既にある」だけでは前回の起動がディレクトリの fsync の途中で失敗した場合を区別できないので、存在で省かない。
        await opened.sync();
        for (let d = dir; ; d = path.dirname(d)) {
          await fs.fsyncDir(d);
          if (path.dirname(d) === d) break;
        }
      } catch (error) {
        await opened.close().catch(() => {});
        throw error;
      }
      handle = opened;
      return records;
    },
    append(record: JournalRecord): Promise<void> {
      const next = chain.then(async () => {
        if (handle === undefined) throw new Error("journal is not open");
        await handle.write(`${JSON.stringify(record)}\n`);
        await handle.sync();
      });
      chain = next.catch(() => {});
      return next;
    },
    async close(): Promise<void> {
      await chain;
      await handle?.close();
      handle = undefined;
    },
  };
}

/* ──────────────────────────────────────────────────────────────────────────────
 * CLI（viem と SDK の verify の配線）
 * ────────────────────────────────────────────────────────────────────────────── */

export interface CliConfig {
  readonly key: Hex;
  readonly token: string;
  readonly port: number;
  /** bind のアドレス（`BIND_ADDRESSES`）。 */
  readonly bind: string;
  readonly networks: readonly string[];
  readonly payToAllowlist: readonly string[];
  /** env `EVM_FACILITATOR_PAYTO_ALLOWLIST_<chainId>` がある network だけ（その network は共通のものを使わない）。 */
  readonly payToAllowlistByNetwork: ReadonlyMap<string, readonly string[]>;
  readonly rpcUrls: ReadonlyMap<string, string>;
  readonly gasCaps: ReadonlyMap<string, bigint>;
  readonly maxFees: ReadonlyMap<string, bigint>;
  readonly maxGas: ReadonlyMap<string, bigint>;
  readonly logRanges: ReadonlyMap<string, bigint>;
  readonly journal: string;
  readonly logFile?: string;
  /** 診断の記録のファイル（env `EVM_FACILITATOR_DIAGNOSTICS`。設計 rejection-reasons §2.1）。無ければ記録しない。 */
  readonly diagnostics?: string;
}

/**
 * 起動の失敗。`message` は**このファイルで書いた固定の文言**だけ（env の名前・有効な network の CAIP-2 は可）。
 * 下の層の例外の文言（viem は RPC の URL を、fs はパスを埋め込む。URL には API key が入り得る）・鍵・token は決して載せない（Codex I-1 #4）。
 */
export class StartupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StartupError";
  }
}

/** 下の層の例外を固定の code に置き換える（元の文言は捨てる）。 */
async function orStartupError<T>(code: string, work: () => Promise<T> | T): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof StartupError) throw error;
    throw new StartupError(code);
  }
}

/** env を読む（値は出さない）。足りなければ `StartupError`。 */
export function cliConfigOf(env: NodeJS.ProcessEnv): CliConfig {
  // 本番の拒否（タスク P-T9a）: mainnet を名指す env は、鍵・token・RPC の値を読む前に拒む（`main` はこれを最初に呼ぶので、lock・chain の I/O・journal・listen・送出も 0 回）。
  if (facilitatorEnvSelectsMainnet(env)) throw new StartupError(FACILITATOR_MAINNET_REFUSAL);
  const key = env["EVM_FACILITATOR_KEY"];
  if (key === undefined || !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new StartupError("EVM_FACILITATOR_KEY must be a 0x-prefixed 32-byte hex string");
  const token = env["EVM_FACILITATOR_TOKEN"];
  if (token === undefined || !TOKEN_PATTERN.test(token)) throw new StartupError("EVM_FACILITATOR_TOKEN must be set (32+ characters of [A-Za-z0-9_-])");
  const portText = env["EVM_FACILITATOR_PORT"] ?? String(DEFAULT_PORT);
  if (!/^[1-9][0-9]{0,4}$/.test(portText) || Number(portText) > 65535) throw new StartupError("EVM_FACILITATOR_PORT must be a TCP port");
  const bind = env["EVM_FACILITATOR_BIND"] ?? DEFAULT_BIND;
  if (!BIND_ADDRESSES.has(bind)) throw new StartupError("EVM_FACILITATOR_BIND must be 127.0.0.1 or 0.0.0.0");
  const networks = (env["EVM_FACILITATOR_NETWORKS"] ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "");
  if (networks.length === 0) throw new StartupError("EVM_FACILITATOR_NETWORKS must list at least one of the EVM testnets");
  for (const n of networks) if (!SELF_FACILITATOR_NETWORKS.has(n)) throw new StartupError(`EVM_FACILITATOR_NETWORKS must list only ${[...SELF_FACILITATOR_NETWORKS].join(", ")}`);
  const listOf = (raw: string): string[] => raw.split(",").map((s) => s.trim()).filter((s) => s !== "");
  const payToAllowlist = listOf(env["EVM_FACILITATOR_PAYTO_ALLOWLIST"] ?? "");
  const payToAllowlistByNetwork = new Map<string, readonly string[]>();
  if (payToAllowlist.length === 0 || payToAllowlist.some((a) => !ADDRESS.test(a))) throw new StartupError("EVM_FACILITATOR_PAYTO_ALLOWLIST must list EVM addresses");
  const journal = env["EVM_FACILITATOR_JOURNAL"];
  if (journal === undefined || journal === "") throw new StartupError("EVM_FACILITATOR_JOURNAL must be set");
  const rpcUrls = new Map<string, string>();
  const gasCaps = new Map<string, bigint>();
  const maxFees = new Map<string, bigint>();
  const maxGas = new Map<string, bigint>();
  const logRanges = new Map<string, bigint>();
  for (const network of networks) {
    const chainId = evmChainIdOf(network);
    if (chainId === undefined) throw new StartupError("EVM_FACILITATOR_NETWORKS has a network without a chain id");
    const rpc = env[`EVM_FACILITATOR_RPC_${chainId}`] ?? DEFAULT_RPC_URLS[network];
    if (rpc === undefined || !/^https:\/\//.test(rpc)) throw new StartupError(`EVM_FACILITATOR_RPC_${chainId} must be an https URL`);
    rpcUrls.set(network, rpc);
    const ownRaw = env[`EVM_FACILITATOR_PAYTO_ALLOWLIST_${chainId}`];
    if (ownRaw !== undefined && ownRaw !== "") {
      const own = listOf(ownRaw);
      if (own.length === 0 || own.some((a) => !ADDRESS.test(a))) throw new StartupError(`EVM_FACILITATOR_PAYTO_ALLOWLIST_${chainId} must list EVM addresses`);
      payToAllowlistByNetwork.set(network, own);
    }
    const cap = env[`EVM_FACILITATOR_GAS_CAP_${chainId}`];
    if (cap === undefined || !/^[1-9][0-9]{0,30}$/.test(cap)) throw new StartupError(`EVM_FACILITATOR_GAS_CAP_${chainId} must be a positive wei amount`);
    gasCaps.set(network, BigInt(cap));
    const fee = env[`EVM_FACILITATOR_MAX_FEE_PER_GAS_${chainId}`];
    if (fee !== undefined && !/^[1-9][0-9]{0,30}$/.test(fee)) throw new StartupError(`EVM_FACILITATOR_MAX_FEE_PER_GAS_${chainId} must be a positive wei amount`);
    maxFees.set(network, fee === undefined ? (DEFAULT_MAX_FEE_PER_GAS[network] ?? 1_000_000_000n) : BigInt(fee));
    const gas = env[`EVM_FACILITATOR_MAX_GAS_${chainId}`];
    if (gas !== undefined && !/^[1-9][0-9]{0,8}$/.test(gas)) throw new StartupError(`EVM_FACILITATOR_MAX_GAS_${chainId} must be a positive gas amount`);
    maxGas.set(network, gas === undefined ? (DEFAULT_MAX_SETTLE_GAS[network] ?? SETTLE_GAS_LIMIT) : BigInt(gas));
    const range = env[`EVM_FACILITATOR_LOG_RANGE_${chainId}`];
    if (range !== undefined && !/^[1-9][0-9]{0,6}$/.test(range)) throw new StartupError(`EVM_FACILITATOR_LOG_RANGE_${chainId} must be a positive block count`);
    logRanges.set(network, range === undefined ? (DEFAULT_LOG_RANGES[network] ?? 500n) : BigInt(range));
  }
  const logFile = env["EVM_FACILITATOR_LOG"];
  const diagnostics = env["EVM_FACILITATOR_DIAGNOSTICS"];
  return {
    key: key as Hex,
    token,
    port: Number(portText),
    bind,
    networks,
    payToAllowlist,
    payToAllowlistByNetwork,
    rpcUrls,
    gasCaps,
    maxFees,
    maxGas,
    logRanges,
    journal,
    ...(logFile === undefined || logFile === "" ? {} : { logFile }),
    ...(diagnostics === undefined || diagnostics === "" ? {} : { diagnostics }),
  };
}

/** receipt の `l1Fee`（OP Stack。viem は知らない欄を生のまま残す）。hex の文字列（か bigint）でなければ `undefined`。 */
export function l1FeeWeiOf(receipt: unknown): bigint | undefined {
  const raw = isRecord(receipt) ? receipt["l1Fee"] : undefined;
  if (typeof raw === "bigint") return raw >= 0n ? raw : undefined;
  return typeof raw === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(raw) ? BigInt(raw) : undefined;
}

/**
 * viem の client で 1 network の I/O を作る（鍵は account にだけ渡す）。`diagnostics` は SDK の verify に渡す signer の読み取り
 * （`readContract`・`verifyTypedData`・`getCode`）を `observeRpc` で包む（SDK が握りつぶす simulate の失敗も先に見える。§5.3）。
 * reader・writer は `createEvmFacilitator` が包む。
 */
async function viemChainIo(network: string, config: CliConfig, diagnostics: DiagnosticsSink = NOOP_DIAGNOSTICS): Promise<ChainIo> {
  const viem = await import("viem");
  const { privateKeyToAccount } = await import("viem/accounts");
  const { ExactEvmScheme } = await import("@x402/evm/exact/facilitator");
  const { toFacilitatorEvmSigner } = await import("@x402/evm");
  const chainId = evmChainIdOf(network);
  const rpc = config.rpcUrls.get(network);
  if (chainId === undefined || rpc === undefined) throw new Error(`no RPC for ${network}`);
  const chain = viem.defineChain({ id: chainId, name: network, nativeCurrency: { name: "native", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  // 隠れた再試行をしない（送出の要求を transport が繰り返さない）。
  const transport = viem.http(rpc, { retryCount: 0, timeout: 15_000 });
  const publicClient = viem.createPublicClient({ chain, transport });
  const account = privateKeyToAccount(config.key);
  const walletClient = viem.createWalletClient({ chain, transport, account });
  const eip3009Abi = viem.parseAbi([
    "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
    "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  ]);
  const authorizationUsed = viem.parseAbiItem("event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)");
  const toReceipt = (r: { status: "success" | "reverted"; blockNumber: bigint; gasUsed: bigint; effectiveGasPrice: bigint; logs: readonly { address: string; topics: readonly string[]; data: string }[] }): ReceiptView => {
    const l1FeeWei = l1ReserveOf(network) === 0n ? undefined : l1FeeWeiOf(r);
    return {
      status: r.status,
      blockNumber: r.blockNumber,
      gasUsed: r.gasUsed,
      effectiveGasPrice: r.effectiveGasPrice,
      ...(l1FeeWei === undefined ? {} : { l1FeeWei }),
      logs: r.logs.map((l) => ({ address: l.address, topics: [...l.topics], data: l.data })),
    };
  };
  // 見積りと送出で同じ引数（v・r・s に分けた 65 バイトの署名）。
  const transferArgsOf = (call: TransferAuthorizationCall) => {
    const sig = viem.parseSignature(call.signature);
    const v = sig.v ?? BigInt(sig.yParity + 27);
    return [call.from, call.to, call.value, call.validAfter, call.validBefore, call.nonce, Number(v), sig.r, sig.s] as const;
  };
  const reader: ChainReader = {
    async authorizationState(asset, from, nonce) {
      return (await publicClient.readContract({ address: asset, abi: eip3009Abi, functionName: "authorizationState", args: [from, nonce] })) === true;
    },
    async blockNumber() {
      return await publicClient.getBlockNumber({ cacheTime: 0 });
    },
    async blockTimestamp(blockNumber) {
      return Number((await publicClient.getBlock({ blockNumber })).timestamp);
    },
    async authorizationUsedLogs(asset, from, nonce, fromBlock, toBlock) {
      const logs = await publicClient.getLogs({ address: asset, event: authorizationUsed, args: { authorizer: from, nonce }, fromBlock, toBlock, strict: true });
      return logs.filter((l) => l.transactionHash !== null && l.blockNumber !== null).map((l) => ({ transactionHash: l.transactionHash as Hex, blockNumber: l.blockNumber as bigint }));
    },
    async receipt(hash) {
      try {
        return toReceipt(await publicClient.getTransactionReceipt({ hash }));
      } catch (error) {
        if (error instanceof viem.TransactionReceiptNotFoundError) return undefined;
        throw error;
      }
    },
    async waitForReceipt(hash, timeoutMs) {
      try {
        return toReceipt(await publicClient.waitForTransactionReceipt({ hash, timeout: Math.max(1, timeoutMs), confirmations: 1, pollingInterval: 500, retryCount: 0 }));
      } catch (error) {
        if (error instanceof viem.WaitForTransactionReceiptTimeoutError) return undefined;
        throw error;
      }
    },
    async feesPerGas() {
      const fees = await publicClient.estimateFeesPerGas({ type: "eip1559" });
      return { maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas };
    },
    async estimateTransferGas(call) {
      // 送出と同じ abi・引数・送出元（transport は retryCount 0）。
      return await publicClient.estimateContractGas({ address: call.asset, abi: eip3009Abi, functionName: "transferWithAuthorization", args: transferArgsOf(call), account });
    },
    async nativeBalance(address) {
      return await publicClient.getBalance({ address });
    },
  };
  const writer: ChainWriter = {
    address: account.address,
    async transferWithAuthorization(args) {
      return await walletClient.writeContract({
        address: args.asset,
        abi: eip3009Abi,
        functionName: "transferWithAuthorization",
        args: transferArgsOf(args),
        gas: args.gas,
        maxFeePerGas: args.maxFeePerGas,
        maxPriorityFeePerGas: args.maxPriorityFeePerGas,
        chain,
        account,
      });
    },
  };
  // SDK の verify だけに使う signer。送出の関数は呼ばれたら落とす（verify は送出しない）。
  const refuse = (): never => {
    throw new Error("the verify-only signer never sends transactions");
  };
  const signer = toFacilitatorEvmSigner({
    address: account.address,
    readContract: (args) => observeRpc(diagnostics, network, "sdk_read_contract", () => publicClient.readContract(args as never) as Promise<unknown>),
    verifyTypedData: (args) => observeRpc(diagnostics, network, "sdk_verify_typed_data", () => publicClient.verifyTypedData(args as never)),
    writeContract: async () => refuse(),
    sendTransaction: async () => refuse(),
    waitForTransactionReceipt: async () => refuse(),
    getCode: (args) => observeRpc(diagnostics, network, "sdk_get_code", () => publicClient.getCode(args)),
  });
  const scheme = new ExactEvmScheme(signer);
  const verify: SdkVerify = async (paymentPayload, paymentRequirements) => {
    const result = await scheme.verify(paymentPayload as never, paymentRequirements as never);
    return { isValid: result.isValid, ...(result.invalidReason === undefined ? {} : { invalidReason: result.invalidReason }), ...(result.payer === undefined ? {} : { payer: result.payer }) };
  };
  const maxFeePerGas = config.maxFees.get(network);
  const gasCap = config.gasCaps.get(network);
  const maxLogRange = config.logRanges.get(network);
  const maxSettleGas = config.maxGas.get(network);
  if (maxFeePerGas === undefined || gasCap === undefined || maxLogRange === undefined || maxSettleGas === undefined) throw new Error(`incomplete config for ${network}`);
  // Base は listen の後に裏で確かめる（RPC の不達で新 3 と入口を止めない。設計 §2.5）。確かめるまで使わない。
  if (isGuardedNetwork(network)) {
    return { reader, writer, verify, maxLogRange, maxFeePerGas, gasCap, maxSettleGas, chainCheck: async () => (await publicClient.getChainId()) === chainId };
  }
  // 起動時に chainId を確かめる（別の chain の RPC に送出しない）。
  const actual = await publicClient.getChainId();
  if (actual !== chainId) throw new Error(`RPC for ${network} reports chain id ${actual}`);
  return { reader, writer, verify, maxLogRange, maxFeePerGas, gasCap, maxSettleGas };
}

function fileLogger(file: string | undefined): Logger {
  if (file === undefined) {
    return (event) => process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`);
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  let chain: Promise<void> = Promise.resolve();
  const handle = open(file, "a", 0o600);
  // 開けなければ log は捨てる（未処理の reject でパスを含む文言を出さない）。
  handle.catch(() => {});
  return (event) => {
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`;
    chain = chain.then(async () => {
      await (await handle).write(line);
    }).catch(() => {});
  };
}

export interface CliOutput {
  stdout(text: string): void;
  stderr(text: string): void;
}

/* ──────────────────────────────────────────────────────────────────────────────
 * 単一の実行者の lock（hosted 設計 §2.3。`src/core/journal.ts` の `acquireLock` と同じ仕組み）
 * ────────────────────────────────────────────────────────────────────────────── */

/** `flock(2)` の非ブロッキング排他（試験は差し替える）。取れなければ `code` つきの例外。 */
export type FlockFn = (fd: number, flags: "exnb") => void;

export const realFlock: FlockFn = (fd, flags) => fsExt.flockSync(fd, flags);

/** 持っている lock。`release` は fd を閉じる（process の終了でも kernel が解く）。 */
export interface FacilitatorLock {
  release(): void;
}

/** lock が他（動いている facilitator・`raise-cap`）に持たれているときの文言（固定）。 */
export const LOCKED_MESSAGE = "facilitator_locked: another facilitator or raise-cap holds the journal lock";

/** journal の隣の常設の lock ファイル（同じディレクトリの `facilitator.lock`）。 */
export function facilitatorLockPathOf(journal: string): string {
  return path.join(path.dirname(path.resolve(journal)), "facilitator.lock");
}

/**
 * 常設の lock ファイルを open（無ければ 0600 で作る、切り詰めない）し、その fd に非ブロッキングの排他 lock をかける。
 * - 取れなければ `StartupError`（`LOCKED_MESSAGE`）。heartbeat・奪取は **しない**（止まった process も lock を持ったまま: fail closed）。
 * - lock ファイルは **消さない**（解放は fd のクローズ = process の終了）。
 * - fd は数値の fd で持つ（`FileHandle` は GC で閉じられ、lock が黙って解けることがある）。呼び出し側は返り値を process の寿命の間持つ。
 */
export function acquireFacilitatorLock(lockPath: string, flock: FlockFn = realFlock): FacilitatorLock {
  let fd: number;
  try {
    fd = openSync(lockPath, "a", 0o600);
  } catch {
    throw new StartupError("lock_unavailable");
  }
  try {
    flock(fd, "exnb");
  } catch (error) {
    closeSync(fd);
    const code = (error as { code?: unknown }).code;
    if (code === "EAGAIN" || code === "EWOULDBLOCK" || code === "EACCES") throw new StartupError(LOCKED_MESSAGE);
    throw new StartupError("lock_unavailable");
  }
  let open = true;
  return {
    release() {
      if (!open) return;
      open = false;
      closeSync(fd);
    },
  };
}

/** 起動の差し替え（試験）。既定は実際の `flock` と viem の I/O。 */
export interface MainDeps {
  readonly lock?: (lockPath: string) => FacilitatorLock;
  readonly chainIoOf?: (network: string, config: CliConfig, diagnostics: DiagnosticsSink) => Promise<ChainIo>;
  /** journal の作り方（試験: 遅い close を差し込む）。既定は `createFileJournal`。 */
  readonly journalOf?: (file: string) => FacilitatorJournal & { close(): Promise<void> };
  /** 診断の sink の作り方（試験）。既定は `createFileDiagnosticsSink`（component `facilitator`、16 MiB）。 */
  readonly diagnosticsOf?: (file: string) => FileDiagnosticsSink;
  /** 終了・起動の失敗で裏の仕事を待つ上限（試験）。 */
  readonly quiesceMsForTest?: number;
}

/** drain の中で診断の記録を書き出して閉じる時間の上限（best effort。drain の成否には入れない）。 */
export const DIAGNOSTICS_CLOSE_MS = 2_000;

/** 診断の sink を `timeoutMs` まで閉じる（reject しない。時間切れは待たずに進む）。 */
async function closeDiagnostics(sink: FileDiagnosticsSink | undefined, timeoutMs: number): Promise<void> {
  if (sink === undefined) return;
  const limit = Math.max(0, timeoutMs);
  if (limit === 0) return;
  let closing: Promise<void>;
  try {
    closing = Promise.resolve(sink.close({ timeoutMs: limit })).catch(() => {});
  } catch {
    return; // close が同期で投げても何もしない（best effort）。
  }
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([closing, new Promise<void>((resolve) => (timer = setTimeout(resolve, limit)))]);
  clearTimeout(timer);
}

/** listen 中の facilitator。`close` は server・journal・lock を閉じる（試験用。本番は process の終了まで持つ）。 */
export interface RunningFacilitator {
  readonly server: Server;
  readonly port: number;
  readonly host: string;
  close(): Promise<void>;
  /**
   * graceful drain（タスク R-0）: listener を閉じ、新しい要求を断り、進行中の要求と遅れた送出・journal の続きが 0 になるのを `timeoutMs` まで待つ。
   * 0 になれば journal と lock を閉じて true。上限なら何も閉じずに false（呼び出し側が process を終える）。
   */
  drain(timeoutMs: number): Promise<boolean>;
}

/** 起動の本体。失敗は `StartupError` だけを投げる（`runCli` が固定の文言で出す）。 */
export async function main(env: NodeJS.ProcessEnv, out: CliOutput, deps: MainDeps = {}): Promise<RunningFacilitator> {
  const config = cliConfigOf(env);
  const lockPath = facilitatorLockPathOf(config.journal);
  // journal の読み書きより前に lock を取る（§2.3）。lock ファイルは journal の隣なので、そのディレクトリは先に作る。
  await orStartupError("lock_unavailable", () => void mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 }));
  const lock = await orStartupError("lock_unavailable", () => (deps.lock ?? ((p: string) => acquireFacilitatorLock(p)))(lockPath));
  const journal = (deps.journalOf ?? createFileJournal)(config.journal);
  // 診断の記録（§2.1）: env があるときだけファイルの sink。作れなければ記録しないだけ（起動は止めない。新しい env は必須にしない）。
  let diagnosticsSink: FileDiagnosticsSink | undefined;
  if (config.diagnostics !== undefined) {
    try {
      diagnosticsSink = (deps.diagnosticsOf ?? ((file: string) => createFileDiagnosticsSink({ path: file, component: "facilitator" })))(config.diagnostics);
    } catch {
      diagnosticsSink = undefined;
    }
  }
  const diagnostics: DiagnosticsSink = diagnosticsSink ?? NOOP_DIAGNOSTICS;
  let created: EvmFacilitator | undefined;
  /**
   * journal を閉じて lock を放す前に、裏の仕事（復帰・chain id の確認・遅れた送出の続き）を止め、始まったものを待つ。
   * 上限までに終わらなければ false: journal も lock も閉じない（遅れた追記が journal に届き、lock は process の終了で kernel が解く）。
   */
  const quiesce = async (): Promise<boolean> => {
    if (created === undefined) return true;
    created.drain.close();
    return created.drain.idle(deps.quiesceMsForTest ?? RECOVERY_DEADLINE_MS + 2_000);
  };
  try {
    const chains = new Map<string, ChainIo>();
    const chainIoOf = deps.chainIoOf ?? viemChainIo;
    // network は表の 4 つに確かめ済み（code に入れてよい）。RPC の URL・例外の文言は入れない。
    for (const network of config.networks) chains.set(network, await orStartupError(`rpc_check_failed:${network}`, () => chainIoOf(network, config, diagnostics)));
    const log = await orStartupError("log_unavailable", () => fileLogger(config.logFile));
    const facilitator = createEvmFacilitator({
      networks: config.networks,
      chains,
      journal,
      payToAllowlist: config.payToAllowlist,
      payToAllowlistByNetwork: config.payToAllowlistByNetwork,
      log,
      diagnostics,
    });
    created = facilitator;
    await orStartupError("journal_unavailable", () => facilitator.start());
    const { server, port, host } = await orStartupError("listen_failed", () => listenFacilitator(facilitator, config.token, config.port, config.bind));
    const signer = chains.values().next().value?.writer.address;
    // token は出さない。
    out.stdout(`${JSON.stringify({ event: "listening", host, port, networks: config.networks, signer, held: facilitator.heldNetworks() })}\n`);
    return {
      server,
      port,
      host,
      async close() {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        const quiet = await quiesce();
        await closeDiagnostics(diagnosticsSink, DIAGNOSTICS_CLOSE_MS);
        if (!quiet) return;
        await journal.close().catch(() => {});
        lock.release();
      },
      async drain(timeoutMs: number) {
        const deadline = Date.now() + timeoutMs;
        facilitator.drain.close();
        server.close();
        /**
         * drain の結果は正しさに要る部分（進行中の要求と続きの 0・journal の close・lock の解放）だけで決める（Codex R-5 #1）。
         * 診断の記録はその **後** に、残りの時間の内（最大 `DIAGNOSTICS_CLOSE_MS`）で best effort に閉じる。止まる・失敗する sink は
         * 結果を変えず、journal の close の時間も使わない。
         */
        const complete = await (async (): Promise<boolean> => {
          if (!(await facilitator.drain.idle(timeoutMs))) return false;
          // journal の close（書き込みの待ち行列を空にする）も残りの時間まで。
          let timer: NodeJS.Timeout | undefined;
          const closed = await Promise.race([
            journal.close().then(() => true, () => false),
            new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), Math.max(0, deadline - Date.now())))),
          ]);
          clearTimeout(timer);
          if (!closed) return false;
          lock.release();
          return true;
        })();
        await closeDiagnostics(diagnosticsSink, Math.min(DIAGNOSTICS_CLOSE_MS, deadline - Date.now()));
        return complete;
      },
    };
  } catch (error) {
    const quiet = await quiesce();
    await closeDiagnostics(diagnosticsSink, DIAGNOSTICS_CLOSE_MS);
    if (quiet) {
      await journal.close().catch(() => {});
      lock.release();
    }
    throw error;
  }
}

/**
 * SIGTERM・SIGINT の handler（タスク R-0）: `running.drain(timeoutMs)` の結果で固定の 1 行を出して終わる。2 回目以降の呼び出しは何もしない。
 * `facilitator drain: complete`（exit 0）か `facilitator drain: timeout`（exit 1。drain の失敗も同じ）。
 */
export function drainStopperOf(running: Pick<RunningFacilitator, "drain">, timeoutMs: number, write: (line: string) => void, exit: (code: number) => void): () => void {
  let stopping = false;
  return () => {
    if (stopping) return;
    stopping = true;
    void running.drain(timeoutMs).then(
      (complete) => {
        write(complete ? "facilitator drain: complete\n" : "facilitator drain: timeout\n");
        exit(complete ? 0 : 1);
      },
      () => {
        write("facilitator drain: timeout\n");
        exit(1);
      },
    );
  };
}

/** CLI の入口。終了 code を返す（0 = listen 中）。失敗の出力は固定の文言だけ。`onRunning`: listen した後に 1 回（signal の handler を入れる）。 */
export async function runCli(env: NodeJS.ProcessEnv, out: CliOutput, deps: MainDeps = {}, onRunning?: (running: RunningFacilitator) => void): Promise<number> {
  try {
    const running = await main(env, out, deps);
    onRunning?.(running);
    return 0;
  } catch (error) {
    out.stderr(`evm-facilitator: ${error instanceof StartupError ? error.message : "startup_failed"}\n`);
    return 1;
  }
}

/* ──────────────────────────────────────────────────────────────────────────────
 * 運用者の補充 `raise-cap`（hosted 設計 §2.2）
 * ────────────────────────────────────────────────────────────────────────────── */

export const RAISE_CAP_USAGE = "usage: raise-cap --network <eip155:id> --add-wei <positive wei> --reason <text>";

export interface RaiseCapArgs {
  readonly network: string;
  readonly addWei: bigint;
  readonly reason: string;
}

/** 引数を読む（各 flag ちょうど 1 回、順不同）。違えば `StartupError`（`RAISE_CAP_USAGE`。値は出さない）。 */
export function raiseCapArgsOf(args: readonly string[]): RaiseCapArgs {
  const usage = (): never => {
    throw new StartupError(RAISE_CAP_USAGE);
  };
  const seen = new Map<string, string>();
  if (args.length !== 6) usage();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i] as string;
    const value = args[i + 1] as string;
    if (!["--network", "--add-wei", "--reason"].includes(flag) || seen.has(flag)) usage();
    seen.set(flag, value);
  }
  const network = seen.get("--network");
  const addWei = seen.get("--add-wei");
  const reason = seen.get("--reason");
  if (network === undefined || !SELF_FACILITATOR_NETWORKS.has(network)) return usage();
  if (addWei === undefined || !POSITIVE_WEI.test(addWei)) return usage();
  if (!isValidReason(reason)) return usage();
  return { network, addWei: BigInt(addWei), reason };
}

/**
 * `raise-cap` の本体。env は `EVM_FACILITATOR_JOURNAL` だけを読む（鍵・token は読まない）。
 * facilitator と同じ lock を取る（= facilitator が止まっているときだけ書ける）。journal に その network の `gas_cap_init` が無ければ拒む。
 * `gas_cap_raise` を fsync で追記し、1 行の JSON を出す。失敗は固定の文言で終了 code 1。
 */
export async function runRaiseCap(args: readonly string[], env: NodeJS.ProcessEnv, out: CliOutput, deps: Pick<MainDeps, "lock"> & { readonly clock?: Clock } = {}): Promise<number> {
  try {
    const parsed = raiseCapArgsOf(args);
    const file = env["EVM_FACILITATOR_JOURNAL"];
    if (file === undefined || file === "") throw new StartupError("EVM_FACILITATOR_JOURNAL must be set");
    const noInit = `raise_cap_refused: the journal has no gas_cap_init for ${parsed.network}`;
    const lockPath = facilitatorLockPathOf(file);
    // journal のディレクトリが無ければ journal も無い（lock ファイルも作らない）。
    if (!existsSync(path.dirname(lockPath))) throw new StartupError(noInit);
    const lock = await orStartupError("lock_unavailable", () => (deps.lock ?? ((p: string) => acquireFacilitatorLock(p)))(lockPath));
    try {
      // lock を取ってから journal を見る（無い journal は作らない）。
      if (!existsSync(path.resolve(file))) throw new StartupError(noInit);
      const journal = createFileJournal(file);
      try {
        const records = await orStartupError("journal_unavailable", () => journal.load());
        checkGasJournal(records);
        let cap: bigint | undefined;
        for (const r of records) {
          if (r.type === "gas_cap_init" && r.network === parsed.network) cap = BigInt(r.capWei);
          if (r.type === "gas_cap_raise" && r.network === parsed.network && cap !== undefined) cap += BigInt(r.addWei);
        }
        if (cap === undefined) throw new StartupError(noInit);
        const at = (deps.clock ?? { now: () => Date.now() }).now();
        await orStartupError("journal_unavailable", () => journal.append({ type: "gas_cap_raise", network: parsed.network, addWei: parsed.addWei.toString(), reason: parsed.reason, at }));
        const effectiveCapWei = (cap + parsed.addWei).toString();
        out.stdout(`${JSON.stringify({ event: "cap_raised", network: parsed.network, addWei: parsed.addWei.toString(), effectiveCapWei })}\n`);
        return 0;
      } finally {
        await journal.close().catch(() => {});
      }
    } finally {
      lock.release();
    }
  } catch (error) {
    out.stderr(`evm-facilitator: ${error instanceof StartupError ? error.message : "raise_cap_failed"}\n`);
    return 1;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const out: CliOutput = { stdout: (text) => process.stdout.write(text), stderr: (text) => process.stderr.write(text) };
  // 下の層の想定外の例外も文言を出さない（Node の既定は例外の全文を出す）。
  const fatal = (): void => {
    process.stderr.write("evm-facilitator: internal_error\n");
    process.exit(1);
  };
  process.on("uncaughtException", fatal);
  process.on("unhandledRejection", fatal);
  if (process.argv[2] === "raise-cap") {
    // lock と journal を閉じた後は自然に終わる（`process.exit` は pipe の stdout を切り詰め得るので使わない）。
    void runRaiseCap(process.argv.slice(3), process.env, out).then((code) => {
      process.exitCode = code;
    });
  } else {
    /**
     * SIGTERM・SIGINT: drain（タスク R-0）。進行中の要求と遅れた送出・journal の続きを `DRAIN_TIMEOUT_MS` まで待ち、固定の 1 行で終わる:
     * `facilitator drain: complete`（exit 0）か `facilitator drain: timeout`（exit 1）。入口はこの行と exit code で静止を判断する。2 回目の signal は何もしない。
     */
    const onRunning = (running: RunningFacilitator): void => {
      const stop = drainStopperOf(running, DRAIN_TIMEOUT_MS, (line) => process.stderr.write(line), (code) => process.exit(code));
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
    };
    void runCli(process.env, out, {}, onRunning).then((code) => {
      if (code !== 0) process.exit(code);
    });
  }
}
