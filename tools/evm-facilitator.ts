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

import { encodeFunctionData, HttpRequestError, keccak256, LimitExceededRpcError, parseTransaction, recoverTransactionAddress, TimeoutError } from "viem";

import { stableJson } from "../src/core/intent.js";
import { chainDigestNext, chainDigestOfHeader, compareCheckpoint, journalCheckpointOf, type JournalCheckpoint } from "../src/core/mainnet-records.js";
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
  /**
   * 手数料の見積もり。`baseFeePerGas`（見積もりのもとにした block の基本料。余裕を掛ける前の値）は、返せる読み取りだけが返す。
   * mainnet の形の「その場の読み直し」が、署名した値段の内かを比べるのに使う（無ければ、見積もりどうしを比べる厳しい側）。
   * 返す時は、`maxFeePerGas` = 基本料 × 12 / 10（切り捨て）+ `maxPriorityFeePerGas` であること（合わない値は、読み直しがやめる）。
   */
  feesPerGas(): Promise<{ readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas: bigint; readonly baseFeePerGas?: bigint }>;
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
  /** mainnet の形の送る口（タスク P-T9c）。試験の入口が控えと一緒に渡す時だけある。無い核は送らない（閉じた口のまま）。 */
  readonly mainnetSend?: MainnetSendIo;
}

/** 証拠の読み取り（`MainnetSendIo` の読み取りの 3 つと同じ形）。 */
export type MainnetEvidenceIo = Pick<MainnetSendIo, "receipt" | "blockAt" | "finalizedBlock">;

/** mainnet の形の署名前の取引（EIP-1559。宛先は USDC、値は 0、data は `transferWithAuthorization`）。 */
export interface MainnetUnsignedTx {
  readonly chainId: number;
  readonly nonce: bigint;
  readonly to: Hex;
  readonly data: Hex;
  readonly gas: bigint;
  readonly maxFeePerGas: bigint;
  readonly maxPriorityFeePerGas: bigint;
}

/**
 * mainnet の形の送る口の I/O（タスク P-T9c。設計 §5.2「送信」）。鍵は入口の閉包の中だけにあり、核は署名を頼むだけ。
 * 読み取りは全て 1 回の JSON-RPC（再試行しない）。答えは確かめる前の値（核が形を確かめる）。
 */
export interface MainnetSendIo {
  /** 署名者の nonce（`latest` と `pending`）。 */
  signerNonce(): Promise<{ readonly latest: unknown; readonly pending: unknown }>;
  /** 手元で署名する（RPC 0 回）。署名つきの生の取引（hex）。 */
  sign(tx: MainnetUnsignedTx): Promise<Hex>;
  /** 生の取引を 1 回だけ送る（`eth_sendRawTransaction`。再試行しない）。答えの result（取引の hash のはず）。 */
  broadcast(raw: Hex): Promise<unknown>;
  /** 取引の hash の receipt（JSON-RPC の生の object。無ければ `null`）。 */
  receipt(hash: Hex): Promise<unknown>;
  /**
   * 番号の正規の block（`{ number, hash, parentHash, timestamp }`。無ければ `null`）。入口は block の全体（4 つの欄の形と、番号 = 頼んだ高さ）を
   * 確かめ、欄を落とさずに返す（違えば形の違う印。核は `blockAnswerOf` で読み、番号もまた比べる: Codex 6・7）。
   */
  blockAt(number: bigint): Promise<unknown>;
  /** finalized の block（`blockAt` と同じ形。無ければ `null`。核は `blockAnswerOf` で読む: Codex 6・7）。 */
  finalizedBlock(): Promise<unknown>;
}

/** 進み具合の控え（タスク P-T9c。Router と同じ形 `JournalCheckpoint`。journal とは別の場所）。 */
export interface FacilitatorCopy {
  /** 控え（無ければ `undefined`）。形は核が確かめる。 */
  read(): Promise<unknown>;
  /** 控えを置き換えて同期する（fsync まで終えてから resolve）。 */
  write(checkpoint: JournalCheckpoint): Promise<void>;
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
      /**
       * mainnet の送る口だけ（印のある journal では必須。P-T9c）: 署名した取引の nonce（10 進）と hash（手元で求めた値。小文字）と、
       * 署名した gas の上限・値段（10 進）。生の取引は記録しない（設計 §5.2「送信」）。
       */
      readonly txNonce?: string;
      readonly txHash?: string;
      readonly gasLimit?: string;
      readonly maxFeePerGas?: string;
      readonly maxPriorityFeePerGas?: string;
      /**
       * mainnet の送る口だけ（印のある journal では必須。P-T9c Codex 11）: 署名した取引の calldata の intrinsic gas（10 進。意図の行の前に
       * 署名した calldata から求める）。起動の復旧が receipt の gas の量のちょうどの下限に使う（署名そのものは記録しない）。
       */
      readonly intrinsicGas?: string;
      readonly at: number;
    }
  | { readonly type: "aborted_before_send"; readonly key: string; readonly reason: string; readonly at: number }
  | { readonly type: "submitted"; readonly key: string; readonly hash: string; readonly at: number }
  /**
   * `gasUsedWei`: 数える gas（wei の 10 進）。receipt の `gasUsed × effectiveGasPrice`（hash の分からない起動時の照合は予約の値。`resolveAtStartup`）。
   * mainnet の形は実費の成分（`executionWei`・`l1FeeWei`。和が `gasUsedWei`）が必須（L1 の欠けを 0 と読まない）。
   */
  | ({ readonly type: "settled"; readonly key: string; readonly hash: string; readonly blockNumber: string; readonly via: "receipt" | "startup"; readonly gasUsedWei: string; readonly executionWei?: string; readonly l1FeeWei?: string; readonly at: number } & MainnetOutcomeFields)
  | ({ readonly type: "reverted"; readonly key: string; readonly hash: string; readonly via: "receipt" | "startup"; readonly gasUsedWei: string; readonly executionWei?: string; readonly l1FeeWei?: string; readonly blockNumber?: string; readonly at: number } & MainnetOutcomeFields)
  /** 運用者の解決（理由 = 原因は必須）。mainnet の形は確かめた実費 `gasUsedWei` を足せる（予約より大きい時だけ累計を増やす。減らさない）。 */
  | { readonly type: "resolved_by_operator"; readonly key: string; readonly reason: string; readonly gasUsedWei?: string; readonly at: number }
  /** network ごとに 1 つ。最初の起動で env の上限を書く（hosted 設計 §2.2）。 */
  /**
   * mainnet の形は `fundedWei`（最初の起動の時の残高 = 入れた額。必須）と、その入れた額の署名者 `signer`（小文字の 0x + 40 桁。必須）を持つ。
   * 以後の起動は鍵から求めた署名者がこれと同じ時だけ起動する（Codex R3 #3）。
   */
  | {
      readonly type: "gas_cap_init";
      readonly network: string;
      readonly capWei: string;
      readonly fundedWei?: string;
      readonly signer?: string;
      /** journal の印（P-T9c。3 つ揃って）: 配置の id・token（小文字）・方針の digest（`mainnetPolicyDigestOf`）。chain は `network`、署名者は `signer`。 */
      readonly deploymentId?: string;
      readonly asset?: string;
      readonly policy?: string;
      readonly at: number;
    }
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
      /**
       * 保留の行だけ（P-T9c）: 書いた時に、意図の行を書いたがまだ送っていない鍵。その鍵の予約は範囲に入れていない（送っていない予約は
       * 残高を減らし得ない: 残高の範囲は観察の全ての点で 1 つの規則）。再生も同じ規則で範囲を確かめ、以後その鍵の送った証拠の行を受けない。
       */
      readonly unsentKey?: string;
      readonly reason: string;
      readonly at: number;
    };

/**
 * mainnet の送る口の結果の行の欄（印のある journal では必須。P-T9c）: receipt の block の hash と、gas の量・実効の値段（10 進）。
 * 起動のたびに receipt を読み直して、記録した結果と比べる（`mainnetCostChangeOf`）。
 */
interface MainnetOutcomeFields {
  readonly blockHash?: string;
  readonly gasUsed?: string;
  readonly effectiveGasPriceWei?: string;
}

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
  /**
   * mainnet の形の journal の印と控え（タスク P-T9c）。ある時だけ送る口を開ける（`ChainIo.mainnetSend` も要る）。
   * 印 = 最初の行（`gas_cap_init`）の deployment id・chain・token・署名者・方針。全ての行は「journal の行を同期 → 控えを同期」の順で書く。
   */
  readonly mainnetRecords?: { readonly deploymentId: string; readonly copy: FacilitatorCopy };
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
 * - 送る口（P-T9c）は、印と控え（`mainnetRecords`）と送る I/O（`ChainIo.mainnetSend`）がある時だけ開く（`sendOnce`）。無ければ閉じたまま
 *   （gas の検査を全て通った未使用の authorization の settle も、送らずに 503 `network_unavailable`）。
 * - **起動時の旧い照合をしない**: 送る口の無い核は、journal の未解決を chain を読まずに保留にする。送る口のある核は守られた復旧（`recoverAtStart`）で決める。
 */
export interface MainnetFrame {
  readonly kind: "mainnet";
  /** 準備の口（gas と残高の条件は核が足す。P-T9b）。P-T9c が送る口を開けるまで、試験の入口の既定は「準備なし」。 */
  readonly ready: () => boolean;
}

/**
 * 核の枠の組（タスク P-T14b の b2）。network・chain id・資産・EIP-712 の domain・承認した実装・network の表を **1 組**として扱う。
 * 核が受けるのは、下の閉じた 2 つの組のどちらかと**全ての値が同じ**、凍った object だけ（`knownCoreFrameOf`）。欄を 1 つずつ替える口は無く、
 * env・コマンドの引数・要求の欄・`MainnetFrame` の欄で組を選ぶ口も無い。通った後に核が使うのは、渡された object ではなく、ここに持つ自分の組。
 * - 本番の組（Base mainnet。`STAGE_A_APPROVED` と `KNOWN_NETWORKS`）: `createEvmFacilitator` が渡すのはこれだけ。
 * - Base Sepolia の形の組（84532。実装は P-T14a で読んだ値）: 渡すのは `tests/` の下の試験だけの factory。`tools/`・`src/` のどこからも渡さない
 *   （`createEvmFacilitatorWithCoreFrame` を呼ぶのは `tools/evm-facilitator-mainnet.ts` の中継だけで、その中継を呼ぶのは `tests/` だけ。静的な試験で固定する）。
 * 額の上限・gas の方針・その digest・枠の入力の検査（`coreFrameOf`）・journal の再生の検査は、どちらの組でも同じ。
 */
export interface MainnetCoreFrame {
  readonly network: string;
  readonly chainId: number;
  /** 表と同じ綴り（journal の印は小文字）。 */
  readonly asset: string;
  readonly domain: { readonly name: string; readonly version: string };
  readonly expectedImplementation: string;
  readonly networks: readonly KnownNetwork[];
}

/**
 * 核が持つ組と、その組に固定の除外（自前の facilitator の testnet の network のうち、この組の核が受けないもの。呼ぶ側は選べない）。
 * 除外は凍った配列（`knownCoreFrameOf` が核の組そのものを返すので、返った先から中身を変えられない形にする。凍った `Set` は中身を変えられる）。
 */
export interface KnownCoreFrame {
  readonly frame: MainnetCoreFrame;
  readonly excluded: readonly string[];
  /** 本番の組か（Base mainnet）。 */
  readonly production: boolean;
}

function frozenCoreFrameOf(frame: MainnetCoreFrame): MainnetCoreFrame {
  return Object.freeze({ ...frame, domain: Object.freeze({ name: frame.domain.name, version: frame.domain.version }) });
}

/** 本番の組（Base mainnet）。本番の入口と停止中の道具が使うのはこれだけ。 */
export const PRODUCTION_KNOWN_CORE_FRAME: KnownCoreFrame = Object.freeze({
  frame: frozenCoreFrameOf({
    network: STAGE_A_APPROVED.network,
    chainId: STAGE_A_APPROVED.chainId,
    asset: STAGE_A_APPROVED.usdc.asset,
    domain: STAGE_A_APPROVED.usdc.domain,
    expectedImplementation: STAGE_A_APPROVED.usdc.expectedImplementation,
    networks: KNOWN_NETWORKS,
  }),
  excluded: Object.freeze([...SELF_FACILITATOR_NETWORKS]),
  production: true,
});

/** Base Sepolia の形の組（試験だけ。本番の表の 84532 の行だけを種別 `mainnet` にした表。除外は 84532 を除いた testnet）。 */
const BASE_SEPOLIA_SHAPE_KNOWN_CORE_FRAME: KnownCoreFrame = Object.freeze({
  frame: frozenCoreFrameOf({
    network: BASE_SEPOLIA_NETWORK,
    chainId: 84532,
    asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    domain: { name: "USDC", version: "2" },
    expectedImplementation: "0xd74cc5d436923b8ba2c179b4bca2841d8a52c5b5",
    networks: Object.freeze(KNOWN_NETWORKS.map((entry) => (entry.network === BASE_SEPOLIA_NETWORK ? Object.freeze({ ...entry, environment: "mainnet" as const }) : entry))),
  }),
  excluded: Object.freeze([...SELF_FACILITATOR_NETWORKS].filter((network) => network !== BASE_SEPOLIA_NETWORK)),
  production: false,
});

const KNOWN_CORE_FRAMES: readonly KnownCoreFrame[] = Object.freeze([PRODUCTION_KNOWN_CORE_FRAME, BASE_SEPOLIA_SHAPE_KNOWN_CORE_FRAME]);
const CORE_FRAME_KEYS: readonly string[] = Object.freeze(["asset", "chainId", "domain", "expectedImplementation", "network", "networks"]);

/** 凍った、素の object で、own の欄がちょうど `keys`（全て値の欄。getter は受けない）。その値の写し。違えば `undefined`。 */
function frozenPlainValuesOf(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype || !Object.isFrozen(value)) return undefined;
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || !keys.every((key) => own.includes(key))) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || !("value" in descriptor)) return undefined;
    out[key] = descriptor.value as unknown;
  }
  return out;
}

/** 素の値だけか（原始の値、または、own の欄が全て文字列の名前の値の欄である素の object・配列を、深く。getter・class の instance・関数は違う）。getter は呼ばない。 */
function isPlainData(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") return true;
  if (typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (Array.isArray(value) ? prototype !== Array.prototype : prototype !== Object.prototype) return false;
  return Reflect.ownKeys(value).every((key) => {
    if (Array.isArray(value) && key === "length") return true;
    const descriptor = typeof key === "string" ? Object.getOwnPropertyDescriptor(value, key) : undefined;
    return descriptor !== undefined && "value" in descriptor && isPlainData(descriptor.value);
  });
}

/**
 * 渡された組を、閉じた 2 つの組と**値で**比べる（P-T14b の b2）。全ての欄（network・chain id・資産・domain・実装・表の全ての行）が同じ組が
 * ちょうど 1 つあれば、核の自分の組を返す。欄の余り・欠け・凍っていない object・2 つの組の値の混ざり・表の食い違いは、どれも投げる。
 * 表の検査の強さ: 組と domain と表の配列は凍っていること。表の行（とその中）は、素の値だけであること（`isPlainData`。getter を呼ばずに確かめるので、
 * 比べた値と後で読める値がずれない）と、直列にした値が同じこと。行が深く凍っていることは求めない（合った後は渡された表を使わず、核の自分の表を使うため）。
 */
export function knownCoreFrameOf(input: unknown): KnownCoreFrame {
  const refuse = (): never => {
    throw new Error("core frame: not one of the known frames (the network, chain id, asset, domain, implementation and network table are one set)");
  };
  const top = frozenPlainValuesOf(input, CORE_FRAME_KEYS);
  if (top === undefined) return refuse();
  const domain = frozenPlainValuesOf(top["domain"], ["name", "version"]);
  const networks = top["networks"];
  if (domain === undefined || !Array.isArray(networks) || !Object.isFrozen(networks) || !isPlainData(networks)) return refuse();
  let table: string;
  try {
    table = stableJson(networks);
  } catch {
    return refuse();
  }
  const matches = KNOWN_CORE_FRAMES.filter(
    ({ frame }) =>
      top["network"] === frame.network &&
      top["chainId"] === frame.chainId &&
      top["asset"] === frame.asset &&
      domain["name"] === frame.domain.name &&
      domain["version"] === frame.domain.version &&
      top["expectedImplementation"] === frame.expectedImplementation &&
      table === stableJson(frame.networks),
  );
  if (matches.length !== 1) return refuse();
  return matches[0]!;
}

/** mainnet の形の核の network と額の上限（承認した値から核が求める。呼ぶ側の値は使わない）。束の値と計算が違えば投げる。 */
function mainnetFrameLimitsOf(known: KnownCoreFrame): { readonly network: string; readonly maxAmount: bigint } {
  const approved = STAGE_A_APPROVED;
  const computed = approvedHandoverLimitsOf({ network: known.frame.network, asset: known.frame.asset, maxPurchases: approved.limits.maxPurchases, maxUpstreamAmount: approved.limits.maxUpstreamAmount, fee: approved.fee });
  if (computed.maxInboundAmount !== approved.limits.maxInboundAmount) throw new Error("mainnet frame: the approved amount cap does not hold");
  return { network: known.frame.network, maxAmount: BigInt(computed.maxInboundAmount) };
}

/** 呼ぶ側の枠から核の枠を作る。呼ぶ側は network・上限を選べない（`kind` と `ready` だけを受ける。ほかの欄は、それだけで拒む）。 */
function coreFrameOf(input: MainnetFrame | undefined, known: KnownCoreFrame): (MainnetFrame & { readonly network: string; readonly maxAmount: bigint }) | undefined {
  if (input === undefined) return undefined;
  const own = Object.getOwnPropertyNames(input);
  if (input.kind !== "mainnet" || typeof input.ready !== "function" || own.some((name) => name !== "kind" && name !== "ready")) {
    throw new Error("mainnet frame: only kind and ready may be given (the network and the amount cap are the core's own)");
  }
  const limits = mainnetFrameLimitsOf(known);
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
  /**
   * 読んだ後の L1 の値上がりを覆う L1 の block の数（origin の遅れ 16 + 取り込みまでの待ち 仮に 2。保証ではない）。
   * P-T13a の測定で origin の遅れは 168〜174 秒（12 秒の slot で 14.5 個分まで）だったので、8 から 16 に上げた（P-T13b の 4b）。
   * 入口を決める前に、origin の遅れを時間を分けて測り、確かめ直す。
   */
  l1EscalationBlocks: 18,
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
  readonly fees: { readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas: bigint; readonly baseFeePerGas?: bigint } | undefined;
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

/**
 * その場の読み直しの後に、署名した取引をそのまま送ってよいか（P-T13b の 2d。設計 §5.2「送る前の順序」の 3 つ目）。
 * `again` は、読み直した値での判定（`mainnetGasDecisionOf`）が通った時の予約。`signed` は、意図の行に書いた、署名した取引の予約。
 * 次を全て満たす時だけ true:
 * - gas の上限と L1 の予約: 読み直した値が、署名した値を越えない（L1 の側は、値上がりの係数を掛けた予約どうしを比べる。今までと同じ厳しさ）。
 * - 実行の分の値段: 読み取りが基本料を返す時は、**基本料 + 優先分（署名した値と、読み直した値の大きい方）≤ 署名した `maxFeePerGas`** の時だけ通す
 *   （署名した値は基本料に 20% の余裕を足してあるので、その内の動きではやめない。見積もりが下がっていても、この比べは必ず通す）。基本料は、
 *   見積もりの式（基本料 × 12 / 10 の切り捨て + 優先分）と整数でちょうど合うこと。合わない・形の違う基本料はやめる。
 *   基本料を返さない読み取りは、見積もりが署名した `maxFeePerGas` を越えたらやめる（今までと同じ）。
 * - もとの予約: この鍵を除いた累計 + 署名した予約の合計 ≤ 上限、残高 ≥ 署名した予約の合計（予約は 1 回だけ数える）。
 * 取引が block に入ること・authorization がほかで使われないことは、この判定では約束しない。
 */
export function readinessWithinSignedOf(input: {
  readonly freshFees: unknown;
  readonly again: MainnetReservation;
  readonly signed: MainnetReservation;
  /** 上限の側の累計から、この鍵の予約を除いた値。 */
  readonly spentExcludingOwnWei: unknown;
  readonly capWei: unknown;
  readonly balanceWei: unknown;
}): boolean {
  const { again, signed } = input;
  if (!isConsistentReservation(again) || !isConsistentReservation(signed)) return false;
  if (again.gasLimit > signed.gasLimit || again.l1Wei > signed.l1Wei) return false;
  const fees = input.freshFees;
  // 比べに使う見積もりは、判定に使った見積もりそのもの。
  if (!isRecord(fees) || !isUint(fees["maxPriorityFeePerGas"]) || !isUint(fees["maxFeePerGas"])) return false;
  if (fees["maxFeePerGas"] !== again.maxFeePerGas || fees["maxPriorityFeePerGas"] !== again.maxPriorityFeePerGas) return false;
  if (fees["baseFeePerGas"] === undefined) {
    // 基本料を返さない読み取り: 見積もりどうしを比べる（今までと同じ厳しい側）。
    if (again.maxFeePerGas > signed.maxFeePerGas) return false;
  } else {
    const base = fees["baseFeePerGas"];
    // 基本料は、見積もりの式（基本料 × 12 / 10 の切り捨て + 優先分）と、整数でちょうど合うこと。合わない値は、確かめられないものとしてやめる。
    if (!isUint(base) || base <= 0n || (base * 12n) / 10n + fees["maxPriorityFeePerGas"] !== fees["maxFeePerGas"]) return false;
    // 見積もりが上がっても下がっても、基本料があれば必ずこの比べを通す（勧めの優先分が下がって見積もりが下がっても、基本料が上がっていればやめる）。
    const priority = fees["maxPriorityFeePerGas"] > signed.maxPriorityFeePerGas ? fees["maxPriorityFeePerGas"] : signed.maxPriorityFeePerGas;
    if (base + priority > signed.maxFeePerGas) return false;
  }
  const { spentExcludingOwnWei: spent, capWei: cap, balanceWei: balance } = input;
  if (!isUint(spent) || !isUint(cap) || !isUint(balance)) return false;
  if (spent + signed.totalWei > cap || balance < signed.totalWei) return false;
  return true;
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
  // 取引の欄（hash・block・署名者・状態）は証拠の 1 つの読み方（`evidenceOf`）で読む（Codex 4）。log はここでは読まない。
  const evidence = evidenceOf(r, "tx_only");
  if (evidence.kind !== "ok" || !isRecord(r)) return stop("receipt_shape_unverifiable");
  const { hash, blockHash, from, blockNumber } = evidence.tx;
  const status = evidence.tx.status === "success" ? "0x1" : "0x0";
  const gasUsed = rpcQuantityOf(r["gasUsed"]);
  const price = rpcQuantityOf(r["effectiveGasPrice"]);
  if (gasUsed === undefined || price === undefined) return stop("receipt_shape_unverifiable");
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
/* ──────────────────────────────────────────────────────────────────────────────
 * mainnet の形の送信と復旧（タスク P-T9c。設計 §5.2「送信」「送る前の順序」「復旧」「journal」）
 *
 * - 行の種類は足さない（記録の文書の行の種類のまま）。印は最初の行（`gas_cap_init`）の欄、送る口の欄は意図・結果の行の欄。
 * - 控えは Router と同じ形（`JournalCheckpoint`）と連鎖（見出し = 最初の行、seq = その後の行の数）。
 * ────────────────────────────────────────────────────────────────────────────── */

/** 印の欄（`gas_cap_init` に足す。3 つ揃って）。 */
const MAINNET_MARK_FIELDS: readonly string[] = Object.freeze(["deploymentId", "asset", "policy"]);
/** 配置の id（Router の束と同じ形: 32 桁の小文字の hex）。 */
export const MAINNET_DEPLOYMENT_ID_PATTERN = /^[0-9a-f]{32}$/;
const POLICY_DIGEST = /^sha256:[0-9a-f]{64}$/;
const LOWER_ADDRESS = /^0x[0-9a-f]{40}$/;
const LOWER_BYTES32 = /^0x[0-9a-f]{64}$/;
/** 取引の最小の gas（EVM の intrinsic gas。これ未満の `gasUsed` はあり得ない）。 */
const INTRINSIC_TX_GAS = 21_000n;
/** 署名する取引の型（EIP-1559。receipt の `type` と比べる: P-T9c Codex 12）。 */
const EIP1559_TX_TYPE = 2n;
/** 要求の指紋の形（`identify` が作る `sha256:` と 64 桁の小文字 hex）。 */
const FINGERPRINT = /^sha256:[0-9a-f]{64}$/;

/** journal の印（deployment id・chain・token・署名者・方針）。 */
export interface MainnetMark {
  readonly deploymentId: string;
  readonly network: string;
  readonly asset: string;
  readonly signer: string;
  readonly policy: string;
}

/** 最初の行の印（形どおりの 3 つの欄と署名者を持つ `gas_cap_init` だけ）。無い・形が違えば `undefined`。 */
export function mainnetMarkOf(row: unknown): MainnetMark | undefined {
  if (!isRecord(row) || row["type"] !== "gas_cap_init") return undefined;
  const { deploymentId, asset, policy, signer, network } = row;
  if (typeof deploymentId !== "string" || !MAINNET_DEPLOYMENT_ID_PATTERN.test(deploymentId)) return undefined;
  if (typeof asset !== "string" || !LOWER_ADDRESS.test(asset) || typeof policy !== "string" || !POLICY_DIGEST.test(policy)) return undefined;
  if (typeof signer !== "string" || !MAINNET_SIGNER_PATTERN.test(signer) || typeof network !== "string") return undefined;
  return { deploymentId, network, asset, signer, policy };
}

/** 方針の digest（承認した gas の方針の全ての欄。値が 1 つでも変われば違う値: 印に書き、起動で比べる）。 */
export function mainnetPolicyDigestOf(): string {
  const policy = mainnetGasPolicyOf() as unknown as Record<string, unknown>;
  const fields = Object.keys(policy)
    .sort()
    .map((name) => [name, String(policy[name])]);
  return `sha256:${createHash("sha256").update(JSON.stringify(fields), "utf8").digest("hex")}`;
}

/** 行ごとの連鎖の digest（`[i]` = i 行目までの digest。0 行目は見出し）。行のバイト列は `JSON.stringify(行)`（journal に書く形）。 */
function mainnetDigestsOf(records: readonly JournalRecord[]): string[] {
  const digests: string[] = [];
  records.forEach((record, i) => digests.push(i === 0 ? chainDigestOfHeader(JSON.stringify(record)) : chainDigestNext(digests[i - 1]!, JSON.stringify(record))));
  return digests;
}

/** journal の `upTo` 行目までの控え（既定は最後の行まで）。行が無ければ `undefined`。 */
export function mainnetCopyOf(records: readonly JournalRecord[], deploymentId: string, upTo: number = records.length - 1): JournalCheckpoint | undefined {
  if (records.length === 0 || upTo < 0 || upTo >= records.length) return undefined;
  return { v: 1, deploymentId, seq: upTo, digest: mainnetDigestsOf(records)[upTo]! };
}

/**
 * 起動・停止中の道具の印と控えの照合（1 つの関数。違えば `StartupError`）:
 * - journal が空: 控えがあれば `journal_copy_mismatch`（journal を消した）。無ければ `fresh`（最初の起動）。
 * - 最初の行の印が無い・期待（deployment id・chain・token・方針）と違う → `journal_mark_mismatch`（署名者は `gas_signer_mismatch` の検査）。
 * - 控えが無い → `journal_copy_missing`。形が違う・別の配置・journal が短い（切り詰め）・digest が違う（巻き戻し）→ `journal_copy_mismatch`。
 * - 同じ → `equal`。journal が控えより長い（行の後、控えの前に止まった）→ `ahead`（呼ぶ側が控えを進める）。
 */
export function checkMainnetMarkAndCopy(records: readonly JournalRecord[], expected: Omit<MainnetMark, "signer">, copy: unknown): "fresh" | "equal" | "ahead" {
  if (records.length === 0) {
    if (copy !== undefined) throw new StartupError("journal_copy_mismatch");
    return "fresh";
  }
  const mark = mainnetMarkOf(records[0]);
  if (mark === undefined || mark.deploymentId !== expected.deploymentId || mark.network !== expected.network || mark.asset !== expected.asset || mark.policy !== expected.policy) throw new StartupError("journal_mark_mismatch");
  if (copy === undefined || copy === null) throw new StartupError("journal_copy_missing");
  const digests = mainnetDigestsOf(records);
  const result = compareCheckpoint(journalCheckpointOf(copy), expected.deploymentId, records.length - 1, (seq) => digests[seq]);
  if (result === "equal" || result === "ahead") return result;
  throw new StartupError("journal_copy_mismatch");
}

/** 意図の行が送る口の行か（取引の nonce と hash を持つ）。 */
function isSentIntent(record: JournalRecord): record is Extract<JournalRecord, { type: "submit_intent" }> & { readonly txNonce: string; readonly txHash: string } {
  return record.type === "submit_intent" && record.txHash !== undefined && record.txNonce !== undefined;
}

/**
 * journal から決める次の取引の nonce = 1 + （送る前に中止した鍵を除く、全ての意図の行の取引の nonce の最大）。無ければ 0。
 * 運用者が解いた鍵の nonce も使い直さない（その取引が後で載り得る）。
 */
export function mainnetNextTxNonceOf(records: readonly JournalRecord[]): bigint {
  const tracker = txNonceTrackerOf();
  for (const record of records) tracker.add(record);
  return tracker.next();
}

/**
 * 次の取引の nonce を 1 行ずつ足して求める（`mainnetNextTxNonceOf` と再生の共通。行ごとの手間はほぼ一定: Codex 1b の nit）。
 * 鍵ごとの最後の意図の nonce を持ち、中止した鍵を外す。次 = 1 + 残る nonce の最大（無ければ 0）。
 */
function txNonceTrackerOf(): { add(record: JournalRecord): void; next(): bigint } {
  const byKey = new Map<string, bigint>();
  const live = new Map<bigint, number>();
  let next = 0n;
  const drop = (nonce: bigint): void => {
    const left = (live.get(nonce) ?? 1) - 1;
    if (left <= 0) live.delete(nonce);
    else live.set(nonce, left);
    while (next > 0n && !live.has(next - 1n)) next -= 1n;
  };
  return {
    add(record) {
      if (isSentIntent(record)) {
        const before = byKey.get(record.key);
        const nonce = BigInt(record.txNonce);
        byKey.set(record.key, nonce);
        live.set(nonce, (live.get(nonce) ?? 0) + 1);
        if (nonce + 1n > next) next = nonce + 1n;
        if (before !== undefined) drop(before);
      } else if (record.type === "aborted_before_send") {
        const before = byKey.get(record.key);
        if (before === undefined) return;
        byKey.delete(record.key);
        drop(before);
      }
    },
    next: () => next,
  };
}

/** 署名した取引の大きさの範囲（バイト。P-T0 (5) の前提 (a)。外なら送らない）。 */
export const MAINNET_SIGNED_TX_BYTES = Object.freeze({ min: 400, max: 460 });

const TRANSFER_WITH_AUTHORIZATION_ABI = [
  {
    type: "function",
    name: "transferWithAuthorization",
    stateMutability: "nonpayable",
    inputs: [
      { name: "from", type: "address" },
      { name: "to", type: "address" },
      { name: "value", type: "uint256" },
      { name: "validAfter", type: "uint256" },
      { name: "validBefore", type: "uint256" },
      { name: "nonce", type: "bytes32" },
      { name: "v", type: "uint8" },
      { name: "r", type: "bytes32" },
      { name: "s", type: "bytes32" },
    ],
    outputs: [],
  },
] as const;

/** `transferWithAuthorization(…, v, r, s)` の呼び出しの data（署名は 65 バイトの r‖s‖v）。署名の形が違えば `undefined`。 */
export function transferCalldataOf(call: TransferAuthorizationCall): Hex | undefined {
  if (!/^0x[0-9a-fA-F]{130}$/.test(call.signature)) return undefined;
  const r = `0x${call.signature.slice(2, 66)}` as Hex;
  const s = `0x${call.signature.slice(66, 130)}` as Hex;
  const v = Number.parseInt(call.signature.slice(130, 132), 16);
  return encodeFunctionData({ abi: TRANSFER_WITH_AUTHORIZATION_ABI, functionName: "transferWithAuthorization", args: [call.from, call.to, call.value, call.validAfter, call.validBefore, call.nonce, v, r, s] });
}

/**
 * 署名した取引の intrinsic gas（Codex 9・10 #5）: 21,000 + calldata の 0 のバイト × 4 + 0 でないバイト × 16。calldata は意図の行の
 * authorization の欄と署名から手元で組み直す（`transferCalldataOf`。送った取引の calldata と同じ: `signedTxCheckOf` が比べ済み）。
 * - 署名を渡す（送った process）: ちょうどの値。
 * - 署名が無い（意図の行は署名を記録しない）: r・s・v の下の 1 バイトを 0 のバイトとして数えた下限（本当の値の分以上は数えない。
 *   Codex 12: v の 1 バイトも 0 になり得る）。起動の復旧の下限は記録した値（Codex 11）で、記録の無い意図だけこの下限。
 * - 取り得る値の集合は `intrinsicGasPossible`（journal の読み方）。
 * EIP-1559 の取引の型と、access list（無い: `signedTxCheckOf` が確かめ済み）に足す gas は無い。組めなければ `undefined`。
 * 限界: EIP-7623 の calldata の下限の値段（fork による）は数えない（数えない方が低い下限で、あり得る量を断らない）。
 */
function intrinsicGasFloorOf(intent: Pick<Extract<JournalRecord, { type: "submit_intent" }>, "asset" | "from" | "to" | "value" | "validAfter" | "validBefore" | "nonce">, signature?: Hex): bigint | undefined {
  try {
    const data = transferCalldataOf({
      asset: intent.asset as Hex,
      from: intent.from as Hex,
      to: intent.to as Hex,
      value: BigInt(intent.value),
      validAfter: BigInt(intent.validAfter),
      validBefore: BigInt(intent.validBefore),
      nonce: intent.nonce as Hex,
      signature: signature ?? `0x${"00".repeat(65)}`,
    });
    return data === undefined ? undefined : intrinsicGasOf(data);
  } catch {
    return undefined;
  }
}

/** calldata の intrinsic gas: 21,000 + 0 のバイト × 4 + 0 でないバイト × 16（EIP-1559 の取引・access list 無し）。 */
function intrinsicGasOf(data: Hex): bigint {
  let gas = INTRINSIC_TX_GAS;
  for (let i = 2; i < data.length; i += 2) gas += data.slice(i, i + 2) === "00" ? 4n : 16n;
  return gas;
}

/**
 * calldata の中で署名から決まり、0 にも 0 でないにもなり得るバイトの数（Codex 12）: r の 32・s の 32 と、v の語（32 バイト）の最後の
 * 1 バイト（`transferCalldataOf` は署名の最後の 1 バイトをそのまま v にする。0 もあり得る）。v の語の前の 31 バイトは常に 0。
 * ほかの calldata のバイトは意図の行の authorization の欄から決まる。
 */
const SIGNATURE_BYTES_IN_CALLDATA = 65n;
/** 1 つのバイトが 0 でない時と 0 の時の intrinsic gas の差。 */
const ZERO_BYTE_SAVING = 16n - 4n;

/**
 * 意図の行の authorization の calldata が取り得る intrinsic gas か（Codex 11・12）: 上限（署名のバイトが全て 0 でない）− 12·k、
 * 0 ≤ k ≤ 65 のどれか。組めなければ `false`。
 */
function intrinsicGasPossible(intent: Parameters<typeof intrinsicGasFloorOf>[0], value: bigint): boolean {
  const ceiling = intrinsicGasFloorOf(intent, `0x${"11".repeat(65)}`);
  if (ceiling === undefined || value > ceiling) return false;
  const saved = ceiling - value;
  return saved % ZERO_BYTE_SAVING === 0n && saved / ZERO_BYTE_SAVING <= SIGNATURE_BYTES_IN_CALLDATA;
}

/**
 * 署名した取引の確かめ（意図の行の前。落ちれば送らない）: 大きさが範囲の内（`tx_size_out_of_range`）、読める EIP-1559 の取引で、
 * 頼んだ取引と全ての欄が同じ、値 0、access list 無し、署名者が起動で確かめた署名者（`tx_unverified`）。通れば手元で求めた hash（小文字）。
 */
export async function signedTxCheckOf(raw: unknown, tx: MainnetUnsignedTx, signer: string): Promise<{ readonly ok: true; readonly hash: Hex } | { readonly ok: false; readonly cause: "tx_size_out_of_range" | "tx_unverified" }> {
  if (typeof raw !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(raw)) return { ok: false, cause: "tx_unverified" };
  const size = (raw.length - 2) / 2;
  if (size < MAINNET_SIGNED_TX_BYTES.min || size > MAINNET_SIGNED_TX_BYTES.max) return { ok: false, cause: "tx_size_out_of_range" };
  try {
    const parsed = parseTransaction(raw as Hex);
    const same =
      parsed.type === "eip1559" &&
      parsed.chainId === tx.chainId &&
      parsed.nonce === Number(tx.nonce) &&
      parsed.to?.toLowerCase() === tx.to.toLowerCase() &&
      (parsed.value ?? 0n) === 0n &&
      parsed.data?.toLowerCase() === tx.data.toLowerCase() &&
      parsed.gas === tx.gas &&
      parsed.maxFeePerGas === tx.maxFeePerGas &&
      // viem は 0 の優先分の欄を省いて読む（無い = 0: Codex 1b (d)）。
      (parsed.maxPriorityFeePerGas ?? 0n) === tx.maxPriorityFeePerGas &&
      (parsed.accessList === undefined || parsed.accessList.length === 0);
    if (!same) return { ok: false, cause: "tx_unverified" };
    const from = await recoverTransactionAddress({ serializedTransaction: raw as Hex & `0x02${string}` });
    if (from.toLowerCase() !== signer.toLowerCase()) return { ok: false, cause: "tx_unverified" };
  } catch {
    return { ok: false, cause: "tx_unverified" };
  }
  return { ok: true, hash: keccak256(raw as Hex).toLowerCase() as Hex };
}

/** 送った後に receipt を読み直す間隔（ms。facilitator の期限まで）。 */
export const MAINNET_RECEIPT_POLL_MS = 500;

/** 証拠の取引の欄（`evidenceOf` が確かめた後の値。hash・address は小文字）。 */
export interface EvidenceTx {
  readonly hash: string;
  readonly status: "success" | "reverted";
  readonly blockNumber: bigint;
  readonly blockHash: string;
  /** block の中の取引の位置（receipt と全ての log で同じ: Codex 7）。 */
  readonly transactionIndex: bigint;
  readonly from: string;
  /** 取引の宛先（contract を作る取引の `null` は食い違い: Codex 7）。 */
  readonly to: string;
  /** log の block の中の番号の範囲（続き番号。log の無い取引・`"tx_only"` は無い: Codex 9）。 */
  readonly logRange?: { readonly first: bigint; readonly last: bigint };
}
/** 証拠の token の出来事（`evidenceOf` が確かめた後の値。address・nonce は小文字）。 */
export interface EvidenceEvents {
  readonly transfers: readonly { readonly from: string; readonly to: string; readonly value: bigint }[];
  readonly authorizationsUsed: readonly { readonly authorizer: string; readonly nonce: string }[];
  /** token の、`Transfer`・`AuthorizationUsed` 以外の topic の log の数（形と取引・block の欄は確かめ済み）。 */
  readonly otherTokenLogs: number;
}
export type Evidence =
  | { readonly kind: "ok"; readonly tx: EvidenceTx; readonly events: EvidenceEvents }
  | { readonly kind: "unavailable" }
  | { readonly kind: "inconsistent"; readonly why: string };

const ADDRESS_TOPIC = /^0x0{24}[0-9a-fA-F]{40}$/;
const HEX_DATA = /^0x(?:[0-9a-fA-F]{2})*$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;

/**
 * 証拠の 1 つの読み方（P-T9c。Codex 4: receipt と log の欄を読むのはこの関数だけ。`bindReceipt`・費用の記録・
 * receipt の持ち主の判定が使う）。JSON-RPC の生の receipt を確かめて正規化する:
 * - 無い（`null`・`undefined`）→ `unavailable`。
 * - 取引の hash・block の hash が 32 バイトの 0x hex でない、block の番号・block の中の取引の位置（`transactionIndex`）が数量でない、
 *   `from`・`to` が 20 バイトでない、状態が成功・失敗のどちらでもない → `inconsistent`（Codex 7: 宛先と位置も欠けば食い違い）。
 * - `scope` が token の時（`"tx_only"` でない時）: `logs` が無い・配列でない、log が object でない・address・topics・data（0x と偶数桁の
 *   hex）の形が違う、取り消された log（`removed: true`）、どの log も（address・topic に関わらず全て。Codex 5・7）取引の hash・block の
 *   hash・block の番号・取引の位置が欠ける・形が違う・receipt と違う、log の番号（`logIndex`）が無い・続き番号でない（Codex 9）、`Transfer`・`AuthorizationUsed` の
 *   topics・data の形が違う → `inconsistent`。欄は落とさずに全て比べる。token の出来事は `Transfer`（from・to・値）と `AuthorizationUsed`（authorizer・
 *   nonce）に分けて全て返し、ほかの topic の token の log は数だけ返す（数えるのは呼ぶ側）。
 * `"tx_only"` は費用の記録だけが使う（log を読まない。出来事は空）。
 */
export function evidenceOf(receipt: unknown, scope: { readonly asset: string } | "tx_only"): Evidence {
  if (receipt === null || receipt === undefined) return { kind: "unavailable" };
  const bad = (why: string): Evidence => ({ kind: "inconsistent", why });
  if (!isRecord(receipt)) return bad("receipt_shape");
  const hash = receipt["transactionHash"];
  const blockHash = receipt["blockHash"];
  const from = receipt["from"];
  const to = receipt["to"];
  const status = receipt["status"];
  const blockNumber = rpcQuantityOf(receipt["blockNumber"]);
  const transactionIndex = rpcQuantityOf(receipt["transactionIndex"]);
  if (typeof hash !== "string" || !BYTES32.test(hash)) return bad("tx_hash");
  if (typeof blockHash !== "string" || !BYTES32.test(blockHash)) return bad("block_hash");
  if (blockNumber === undefined) return bad("block_number");
  if (transactionIndex === undefined) return bad("transaction_index");
  if (typeof from !== "string" || !ADDRESS.test(from)) return bad("from");
  if (typeof to !== "string" || !ADDRESS.test(to)) return bad("to");
  if (status !== "0x1" && status !== "0x0") return bad("status");
  const tx: EvidenceTx = {
    hash: hash.toLowerCase(),
    status: status === "0x1" ? "success" : "reverted",
    blockNumber,
    blockHash: blockHash.toLowerCase(),
    transactionIndex,
    from: from.toLowerCase(),
    to: to.toLowerCase(),
  };
  if (scope === "tx_only") return { kind: "ok", tx, events: { transfers: [], authorizationsUsed: [], otherTokenLogs: 0 } };
  const logs = receipt["logs"];
  if (!Array.isArray(logs)) return bad("logs");
  // 失敗した取引は log を 1 つも残さない（どの address でも。EVM は失敗で log を捨てる: Codex 8）。
  if (tx.status === "reverted" && logs.length !== 0) return bad("reverted_with_logs");
  const asset = scope.asset.toLowerCase();
  const transfers: Array<{ from: string; to: string; value: bigint }> = [];
  const authorizationsUsed: Array<{ authorizer: string; nonce: string }> = [];
  let otherTokenLogs = 0;
  let firstIndex: bigint | undefined;
  let previous: bigint | undefined;
  for (const log of logs) {
    // どの log も形を確かめる（address・topics・data は 0x と偶数桁の hex）。
    if (!isRecord(log) || typeof log["address"] !== "string" || !ADDRESS.test(log["address"]) || !Array.isArray(log["topics"]) || typeof log["data"] !== "string" || !HEX_DATA.test(log["data"])) return bad("log_shape");
    const topics = log["topics"] as unknown[];
    if (topics.length > 4 || !topics.every((t) => typeof t === "string" && WORD.test(t))) return bad("log_shape");
    if (log["removed"] !== undefined && log["removed"] !== false) return bad("log_removed");
    // log の番号（0 以上の整数）は receipt の中で続き番号（前の log の番号 + 1）。重なり（Codex 6: 同じ log を 2 つの出来事に数えない）・
    // 逆順・飛び（Codex 9: block の中で 1 つの取引の log は連なる。0 と 3 の間には別の log がある）は食い違い。
    const index = rpcQuantityOf(log["logIndex"]);
    if (index === undefined) return bad("log_index");
    if (previous !== undefined && index !== previous + 1n) return bad("log_index_order");
    firstIndex ??= index;
    previous = index;
    // どの log も（Codex 5 は token の log、Codex 7 で全て）: 載った取引・block・block の中の取引の位置が receipt と同じ（欠けも違いも食い違い）。
    const logHash = log["transactionHash"];
    const logBlockHash = log["blockHash"];
    if (typeof logHash !== "string" || logHash.toLowerCase() !== tx.hash) return bad("log_tx_hash");
    if (typeof logBlockHash !== "string" || logBlockHash.toLowerCase() !== tx.blockHash) return bad("log_block_hash");
    if (rpcQuantityOf(log["blockNumber"]) !== tx.blockNumber) return bad("log_block_number");
    if (rpcQuantityOf(log["transactionIndex"]) !== tx.transactionIndex) return bad("log_transaction_index");
    if (log["address"].toLowerCase() !== asset) continue;
    const t = topics as string[];
    const topic0 = (t[0] ?? "").toLowerCase();
    if (topic0 !== TRANSFER_TOPIC && topic0 !== AUTHORIZATION_USED_TOPIC) {
      otherTokenLogs += 1;
      continue;
    }
    if (t.length !== 3 || !ADDRESS_TOPIC.test(t[1]!)) return bad("log_topics");
    const first = `0x${t[1]!.slice(26).toLowerCase()}`;
    if (topic0 === TRANSFER_TOPIC) {
      if (!ADDRESS_TOPIC.test(t[2]!) || !WORD.test(log["data"])) return bad("transfer_shape");
      transfers.push({ from: first, to: `0x${t[2]!.slice(26).toLowerCase()}`, value: BigInt(log["data"]) });
    } else {
      if (log["data"] !== "0x") return bad("authorization_used_shape");
      authorizationsUsed.push({ authorizer: first, nonce: t[2]!.toLowerCase() });
    }
  }
  const placed = firstIndex === undefined || previous === undefined ? tx : { ...tx, logRange: { first: firstIndex, last: previous } };
  return { kind: "ok", tx: placed, events: { transfers, authorizationsUsed, otherTokenLogs } };
}

/** 読み取りの答えを確かめた結果（Codex 5: 外の読み取りの答えは、使う前に 1 つの読み方で確かめる）。 */
export type ReaderAnswer<T> = { readonly kind: "ok"; readonly value: T } | { readonly kind: "unavailable" } | { readonly kind: "inconsistent"; readonly why: string };
/** 確かめた答えが `ok` でない時に投げる（読めない・食い違い。呼ぶ側が対応を決める: 起動では起動しない、送る口では 502・500）。 */
export class ReaderAnswerError extends Error {
  constructor(
    readonly kind: "unavailable" | "inconsistent",
    readonly why: string,
  ) {
    super(`reader answer ${kind}: ${why}`);
  }
}
const answerOf = <T>(answer: unknown, why: string, check: (a: unknown) => T | undefined): ReaderAnswer<T> => {
  if (answer === null || answer === undefined) return { kind: "unavailable" };
  const value = check(answer);
  return value === undefined ? { kind: "inconsistent", why } : { kind: "ok", value };
};
/** 数量（block の番号・finalized の番号・nonce）: bigint（0 以上）か JSON-RPC の数量。 */
export function quantityAnswerOf(answer: unknown): ReaderAnswer<bigint> {
  return answerOf(answer, "quantity", (a) => (typeof a === "bigint" ? (a >= 0n ? a : undefined) : rpcQuantityOf(a)));
}
/** 確かめた block（hash は小文字）。 */
export interface EvidenceBlock {
  readonly number: bigint;
  readonly hash: string;
  readonly parentHash: string;
  readonly timestamp: bigint;
  /** 答えにあれば: block の取引の hash の一覧（小文字。位置の順）。 */
  readonly transactions?: readonly string[];
  /** 答えにあれば: block の base fee。 */
  readonly baseFeePerGas?: bigint;
  /** 答えにあれば: block の gas の量。 */
  readonly gasUsed?: bigint;
}
/**
 * block の答え（番号の正規の block・finalized の block。`{ number, hash, parentHash, timestamp }`）。無い → 読めない、4 つの欄のどれかが
 * 欠ける・形が違う → 食い違い（Codex 6・7: 欄を落とさずに確かめ、全て返す。比べるのは呼ぶ側）。
 * 取引の一覧・`baseFeePerGas`・`gasUsed`（Codex 12）は、あれば形を確かめて返す（違えば食い違い）。無ければ返さない（呼ぶ側は比べない）。
 */
export function blockAnswerOf(answer: unknown): ReaderAnswer<EvidenceBlock> {
  return answerOf(answer, "block", (a) => {
    if (!isRecord(a)) return undefined;
    const number = quantityAnswerOf(a["number"]);
    const timestamp = quantityAnswerOf(a["timestamp"]);
    const { hash, parentHash, transactions } = a;
    if (number.kind !== "ok" || timestamp.kind !== "ok" || typeof hash !== "string" || !BYTES32.test(hash) || typeof parentHash !== "string" || !BYTES32.test(parentHash)) return undefined;
    if (transactions !== undefined && (!Array.isArray(transactions) || !transactions.every((t) => typeof t === "string" && BYTES32.test(t)))) return undefined;
    const optional: { baseFeePerGas?: bigint; gasUsed?: bigint } = {};
    for (const field of ["baseFeePerGas", "gasUsed"] as const) {
      if (a[field] === undefined) continue;
      const q = quantityAnswerOf(a[field]);
      if (q.kind !== "ok") return undefined;
      optional[field] = q.value;
    }
    return {
      number: number.value,
      hash: hash.toLowerCase(),
      parentHash: parentHash.toLowerCase(),
      timestamp: timestamp.value,
      ...(transactions === undefined ? {} : { transactions: (transactions as string[]).map((t) => t.toLowerCase()) }),
      ...optional,
    };
  });
}
/**
 * 1 回の判断（起動の復旧の 1 回・送る口の 1 回の settle）の観測の帳簿（Codex 8: 観測の間の一致）。その判断の block と receipt の読み取りは
 * 全て、使う前にここへ記録する。違えば `false`（呼ぶ側は食い違いとする）:
 * - block: 番号と hash の両方で引く。同じ番号・同じ hash の 2 つ目の観測は 4 つの欄（番号・hash・親の hash・時刻）が全て同じ。
 * - 取引の位置（block の hash・block の中の位置）には取引の hash が 1 つ。
 * - 取引の hash には receipt の載り方（block の番号・hash・位置・状態・log の番号の範囲）が 1 つ。receipt の block の hash を block として
 *   見ていれば、番号も同じ。
 * - 同じ block の取引の log（Codex 9）: block の hash と log の番号には取引が 1 つ（範囲が重ならない）。log の範囲は取引の位置の順
 *   （前の位置の取引の log は、後の位置の取引の log より前）。
 * - 時の順（Codex 9・12。タスク P-T14b の b1 で「時刻は減らない」に置き換えた）: N < M の block の時刻は 時刻(M) ≥ 時刻(N)（同じ時刻の
 *   続く block を受ける）。続く番号（N と N+1）の block は、N+1 の親の hash が N の hash（Codex 10 #3）。
 * - 自分の receipt の正規の block（Codex 12。`blockAgreementOf`）: 答えに取引の一覧があれば receipt の位置がその取引、gas の量があれば
 *   それが receipt の累計以上、base fee があれば区間をその値に縮める（`ownBaseFee`）。無い欄は比べない（限界）。
 * - 隣の位置の取引の log（Codex 10 #4）: 同じ block で続く位置（i と i+1。間に見ていない位置が無い）の取引は、log の番号も続く（log の
 *   無い取引を挟んでも、次の log は前の log の次の番号）。
 * - 自分の取引の順（Codex 9。`ownTx`）: 署名者の nonce が大きい取引ほど、後の位置（block の番号・取引の位置）に載る。
 * - 自分の取引の値段（Codex 10 #5。`ownFee`）: 同じ block の実効の値段は `min(上限, base fee + 優先分)` で、base fee は block に 1 つ。
 * 取引の載り方（位置・log・nonce の順・値段）は `OwnPlacements` に置き、process の全体で共有する（Codex 10 #2: 送った process の要求ごとに
 * 忘れない）。判断の帳簿は共有の写しから始め、結び付けが通った時だけ `commitTo` で戻す。block の観測は判断ごと（載り直しの後の正規の
 * 列は別の判断で読み直す）。
 */
export class OwnPlacements {
  slots = new Map<string, string>();
  receipts = new Map<string, string>();
  /** receipt の載った block の hash → 番号（後で見る block と比べる）。 */
  receiptBlocks = new Map<string, bigint>();
  /** block の hash → その block で見た取引（位置と log の範囲。log の無い取引は範囲なし）。 */
  blockTxs = new Map<string, Array<{ readonly hash: string; readonly index: bigint; readonly logRange?: { readonly first: bigint; readonly last: bigint } }>>();
  /** 自分の取引の署名者の nonce → 載った位置。 */
  own = new Map<bigint, { readonly blockNumber: bigint; readonly index: bigint }>();
  /** block の hash → 自分の取引の実効の値段と上限から決まる base fee の区間 [lo, hi]。 */
  baseFees = new Map<string, { readonly lo: bigint; readonly hi: bigint }>();
  /** block の番号 → 自分の receipt の載った正規の block（hash・親の hash・時刻）。 */
  ownBlocks = new Map<bigint, EvidenceBlock>();

  clone(): OwnPlacements {
    const copy = new OwnPlacements();
    copy.replaceWith(this);
    return copy;
  }

  replaceWith(other: OwnPlacements): void {
    this.slots = new Map(other.slots);
    this.receipts = new Map(other.receipts);
    this.receiptBlocks = new Map(other.receiptBlocks);
    this.blockTxs = new Map([...other.blockTxs].map(([k, v]) => [k, [...v]]));
    this.own = new Map(other.own);
    this.baseFees = new Map(other.baseFees);
    this.ownBlocks = new Map(other.ownBlocks);
  }
}

/**
 * 同じ block の 2 つの観測: 4 つの欄が同じ。取引の一覧・base fee・gas の量は、両方の答えにあれば同じ（Codex 12。片方に無い欄は比べない）。
 */
function sameBlock(a: EvidenceBlock, b: EvidenceBlock): boolean {
  if (a.number !== b.number || a.hash !== b.hash || a.parentHash !== b.parentHash || a.timestamp !== b.timestamp) return false;
  if (a.transactions !== undefined && b.transactions !== undefined && a.transactions.join(",") !== b.transactions.join(",")) return false;
  if (a.baseFeePerGas !== undefined && b.baseFeePerGas !== undefined && a.baseFeePerGas !== b.baseFeePerGas) return false;
  return !(a.gasUsed !== undefined && b.gasUsed !== undefined && a.gasUsed !== b.gasUsed);
}

/**
 * 番号の違う 2 つの block の時の順。時刻は減らない: N < M なら 時刻(M) ≥ 時刻(N)（離れた block も。Base は 1 秒に 5 block で、続く正規の
 * block が同じ時刻を持つ: P-T14a の実測。限界: 時刻の進みが不自然に小さい組は拒まない）。N+1 は親の hash が N の hash。同じ番号は比べない。
 */
function chronological(a: EvidenceBlock, b: EvidenceBlock): boolean {
  const [low, high] = a.number < b.number ? [a, b] : [b, a];
  if (low.number === high.number) return true;
  if (high.timestamp < low.timestamp) return false;
  return !(high.number === low.number + 1n && high.parentHash !== low.hash);
}

export class ObservationLedger {
  readonly #blocksByNumber = new Map<bigint, EvidenceBlock>();
  readonly #blocksByHash = new Map<string, EvidenceBlock>();
  readonly #p: OwnPlacements;
  /** この判断で足した載り方（`commitTo` が、その時の共有の置き場に同じ検査で掛け直す）。 */
  readonly #added: Array<(ledger: ObservationLedger) => boolean> = [];

  constructor(shared?: OwnPlacements) {
    this.#p = shared === undefined ? new OwnPlacements() : shared.clone();
  }

  /**
   * この判断の取引の載り方を共有の置き場へ戻す（結び付けが通った後だけ呼ぶ。同期: 途中に別の判断が入らない）。写しを取った後に別の判断が
   * 戻した載り方とも同じ検査で比べ、合わなければ何も戻さずに `false`（呼ぶ側は食い違いとする）。
   */
  commitTo(shared: OwnPlacements): boolean {
    const check = new ObservationLedger(shared);
    if (!this.#added.every((add) => add(check))) return false;
    shared.replaceWith(check.#p);
    return true;
  }

  block(block: EvidenceBlock): boolean {
    const same = (a: EvidenceBlock | undefined): boolean => a === undefined || sameBlock(a, block);
    if (!same(this.#blocksByNumber.get(block.number)) || !same(this.#blocksByHash.get(block.hash))) return false;
    const fromReceipt = this.#p.receiptBlocks.get(block.hash);
    if (fromReceipt !== undefined && fromReceipt !== block.number) return false;
    for (const seen of this.#blocksByNumber.values()) if (!chronological(seen, block)) return false;
    this.#blocksByNumber.set(block.number, block);
    this.#blocksByHash.set(block.hash, block);
    return true;
  }

  /**
   * 自分の receipt の block（正規の block が receipt の block の時だけ呼ぶ）を共有の置き場へ（Codex 11: 要求をまたいで続く番号の親の hash と
   * 時刻の順を比べる。起動の復旧と同じ規則）。前に置いた自分の block と、同じ番号なら全ての欄が同じ、同じ hash なら同じ番号、違う番号なら
   * `chronological`。合わなければ `false`。
   */
  ownBlock(block: EvidenceBlock): boolean {
    const p = this.#p;
    for (const seen of p.ownBlocks.values()) {
      if (seen.number === block.number) {
        if (!sameBlock(seen, block)) return false;
      } else if (seen.hash === block.hash || !chronological(seen, block)) return false;
    }
    p.ownBlocks.set(block.number, block);
    this.#added.push((ledger) => ledger.ownBlock(block));
    return true;
  }

  receipt(tx: EvidenceTx): boolean {
    const p = this.#p;
    const slot = `${tx.blockHash}|${tx.transactionIndex}`;
    const range = tx.logRange === undefined ? "-" : `${tx.logRange.first}-${tx.logRange.last}`;
    const placed = `${tx.blockNumber}|${tx.blockHash}|${tx.transactionIndex}|${tx.status}|${range}`;
    const holder = p.slots.get(slot);
    if (holder !== undefined && holder !== tx.hash) return false;
    const before = p.receipts.get(tx.hash);
    if (before !== undefined && before !== placed) return false;
    const seen = this.#blocksByHash.get(tx.blockHash);
    if (seen !== undefined && seen.number !== tx.blockNumber) return false;
    const number = p.receiptBlocks.get(tx.blockHash);
    if (number !== undefined && number !== tx.blockNumber) return false;
    if (before === undefined) {
      const inBlock = [...(p.blockTxs.get(tx.blockHash) ?? []), { hash: tx.hash, index: tx.transactionIndex, ...(tx.logRange === undefined ? {} : { logRange: tx.logRange }) }];
      inBlock.sort((a, b) => (a.index < b.index ? -1 : a.index > b.index ? 1 : 0));
      // 位置の順と log の順が同じ（重なりも食い違い）。
      const withLogs = inBlock.filter((e) => e.logRange !== undefined);
      for (let i = 1; i < withLogs.length; i += 1) if (withLogs[i - 1]!.logRange!.last >= withLogs[i]!.logRange!.first) return false;
      // 続く位置の取引の log は続き番号（Codex 10 #4）。間に見ていない位置があれば比べない。
      let previousIndex: bigint | undefined;
      let nextLog: bigint | undefined;
      for (const e of inBlock) {
        if (previousIndex === undefined || e.index !== previousIndex + 1n) nextLog = undefined;
        // block の最初の取引（位置 0）の前に log を出せる取引は無い: log は 0 から（Codex 11）。
        if (e.index === 0n) nextLog = 0n;
        if (e.logRange !== undefined) {
          if (nextLog !== undefined && e.logRange.first !== nextLog) return false;
          nextLog = e.logRange.last + 1n;
        }
        previousIndex = e.index;
      }
      p.blockTxs.set(tx.blockHash, inBlock);
    }
    p.slots.set(slot, tx.hash);
    p.receipts.set(tx.hash, placed);
    p.receiptBlocks.set(tx.blockHash, tx.blockNumber);
    this.#added.push((ledger) => ledger.receipt(tx));
    return true;
  }

  /** 自分の取引（署名者の nonce）の位置。nonce の順と位置の順が違う・同じ nonce が別の位置 → `false`。 */
  ownTx(nonce: bigint, at: { readonly blockNumber: bigint; readonly transactionIndex: bigint }): boolean {
    const here = { blockNumber: at.blockNumber, index: at.transactionIndex };
    const before = this.#p.own.get(nonce);
    if (before !== undefined) return before.blockNumber === here.blockNumber && before.index === here.index;
    const earlier = (a: { readonly blockNumber: bigint; readonly index: bigint }, b: { readonly blockNumber: bigint; readonly index: bigint }): boolean =>
      a.blockNumber < b.blockNumber || (a.blockNumber === b.blockNumber && a.index < b.index);
    for (const [other, place] of this.#p.own) {
      if (other < nonce ? !earlier(place, here) : !earlier(here, place)) return false;
    }
    this.#p.own.set(nonce, here);
    this.#added.push((ledger) => ledger.ownTx(nonce, at));
    return true;
  }

  /**
   * 自分の取引の実効の値段と、その block の base fee（Codex 10 #5）。値段が上限より小さければ base fee = 値段 − 優先分（ちょうど）、
   * 上限ちょうどなら 上限 − 優先分 ≤ base fee ≤ 上限（Codex 11）。同じ block の前の自分の取引から決まった区間と交わらなければ `false`。
   * 呼ぶ側が、優先分 ≤ 値段 ≤ 上限を先に確かめる。
   */
  ownFee(blockHash: string, fee: { readonly maxFeePerGas: bigint; readonly maxPriorityFeePerGas: bigint }, effective: bigint): boolean {
    // この取引が許す base fee の区間（EIP-1559: 実効 = min(上限, base fee + 優先分)、かつ載った取引は上限 ≥ base fee）:
    // 上限より安い → ちょうど 実効 − 優先分。上限ちょうど → [上限 − 優先分, 上限]（Codex 11: 上の端も持つ）。block の区間と交わらなければ食い違い。
    const capped = effective >= fee.maxFeePerGas;
    const lo = capped ? fee.maxFeePerGas - fee.maxPriorityFeePerGas : effective - fee.maxPriorityFeePerGas;
    const hi = capped ? fee.maxFeePerGas : lo;
    if (!this.#narrowBaseFee(blockHash, lo, hi)) return false;
    this.#added.push((ledger) => ledger.ownFee(blockHash, fee, effective));
    return true;
  }

  /**
   * 正規の block の答えにある base fee（Codex 12）: その block の区間をその値ひとつに縮める。自分の取引の区間（`ownFee`）がその値を
   * 含むことは、実効の値段 = min(上限, base fee + 優先分) と同じ。含まなければ `false`。
   */
  ownBaseFee(blockHash: string, baseFee: bigint): boolean {
    if (!this.#narrowBaseFee(blockHash, baseFee, baseFee)) return false;
    this.#added.push((ledger) => ledger.ownBaseFee(blockHash, baseFee));
    return true;
  }

  #narrowBaseFee(blockHash: string, lo: bigint, hi: bigint): boolean {
    const known = this.#p.baseFees.get(blockHash);
    const next = known === undefined ? { lo, hi } : { lo: known.lo > lo ? known.lo : lo, hi: known.hi < hi ? known.hi : hi };
    if (next.lo > next.hi) return false;
    this.#p.baseFees.set(blockHash, next);
    return true;
  }
}

/** EIP-3009 の実行の時刻の範囲（`validAfter < 時刻 < validBefore`。token の contract の条件と同じ: Codex 7）。 */
export function withinAuthorizationWindow(timestamp: bigint, window: { readonly validAfter: bigint; readonly validBefore: bigint }): boolean {
  return window.validAfter < timestamp && timestamp < window.validBefore;
}
/** block の時刻（秒。0 以上の安全な整数）。 */
export function timestampAnswerOf(answer: unknown): ReaderAnswer<number> {
  return answerOf(answer, "timestamp", (a) => (typeof a === "number" && Number.isSafeInteger(a) && a >= 0 ? a : undefined));
}
/** `authorizationState`（真偽）。 */
export function booleanAnswerOf(answer: unknown): ReaderAnswer<boolean> {
  return answerOf(answer, "boolean", (a) => (typeof a === "boolean" ? a : undefined));
}
/**
 * 見つける log（`AuthorizationUsed` の log の取引と block の番号の配列）。配列でない・要素の形が違う → 食い違い（空とは読まない）。
 * 頼んだ範囲（`fromBlock`〜`toBlock`。`toBlock` は読んだ最新の高さを越えない）の外の block の log → 食い違い（Codex 6）。
 */
export function discoveryLogsAnswerOf(answer: unknown, range: { readonly fromBlock: bigint; readonly toBlock: bigint }): ReaderAnswer<readonly AuthorizationUsedLog[]> {
  return answerOf(answer, "discovery_logs", (a) => {
    if (!Array.isArray(a)) return undefined;
    const out: AuthorizationUsedLog[] = [];
    for (const log of a as unknown[]) {
      if (!isRecord(log) || typeof log["transactionHash"] !== "string" || !BYTES32.test(log["transactionHash"])) return undefined;
      const block = quantityAnswerOf(log["blockNumber"]);
      if (block.kind !== "ok" || block.value < range.fromBlock || block.value > range.toBlock) return undefined;
      out.push({ transactionHash: log["transactionHash"] as Hex, blockNumber: block.value });
    }
    return out;
  });
}
/**
 * 署名者の nonce（`latest`・`pending` の数量）。成分ごとに確かめる（Codex 6・8）: どちらかの形が違う・無い（`null`・`undefined`）→ 食い違い。
 * 答え全体が無い → 読めない、object でない → 食い違い。
 */
export function signerNonceAnswerOf(answer: unknown): ReaderAnswer<{ readonly latest: bigint; readonly pending: bigint }> {
  if (answer === null || answer === undefined) return { kind: "unavailable" };
  if (!isRecord(answer)) return { kind: "inconsistent", why: "signer_nonce" };
  const latest = quantityAnswerOf(answer["latest"]);
  const pending = quantityAnswerOf(answer["pending"]);
  // 答えの object があって成分が欠ける（無い・null）のも食い違い（Codex 8。読めないのは答え全体が無い時だけ）。
  if (latest.kind !== "ok" || pending.kind !== "ok") return { kind: "inconsistent", why: "signer_nonce" };
  return { kind: "ok", value: { latest: latest.value, pending: pending.value } };
}

/**
 * SDK の verify の答え（Codex 6）: 無い → 読めない。object で `isValid` が真偽、`invalidReason`・`payer` が無いか文字列 → そのまま。
 * ほか → 食い違い（どちらも呼ぶ側は「verify が読めない」と同じに断る。欄を読む前に確かめる）。
 * 中身も確かめる（Codex 7。mainnet の形の核だけ: `expectedPayer` を渡す時。testnet の核は渡さず、これまでどおり）: 有効
 * （`isValid: true`）なら、理由が無く、支払う人（`payer`）が authorization の `from`（`expectedPayer`）と同じであること（大文字・
 * 小文字は問わない）。違えば・無ければ食い違い。無効の答えはそのまま（呼ぶ側が無効として断る）。
 */
export function verifyResultAnswerOf(answer: unknown, expectedPayer: string | undefined): ReaderAnswer<VerifyResult> {
  return answerOf(answer, "verify_result", (a) => {
    if (!isRecord(a) || typeof a["isValid"] !== "boolean") return undefined;
    const reason = a["invalidReason"];
    const payer = a["payer"];
    if ((reason !== undefined && typeof reason !== "string") || (payer !== undefined && typeof payer !== "string")) return undefined;
    if (expectedPayer !== undefined && a["isValid"] && (reason !== undefined || payer === undefined || payer.toLowerCase() !== expectedPayer.toLowerCase())) return undefined;
    return { isValid: a["isValid"], ...(reason === undefined ? {} : { invalidReason: reason }), ...(payer === undefined ? {} : { payer }) };
  });
}
/** `ok` なら値、そうでなければ `ReaderAnswerError` を投げる。 */
export function answerValueOf<T>(answer: ReaderAnswer<T>): T {
  if (answer.kind === "ok") return answer.value;
  throw new ReaderAnswerError(answer.kind, answer.kind === "inconsistent" ? answer.why : "absent");
}
/** 投げられたものが、確かめた答えの食い違いか（読めないこと・読み取りの失敗とは分ける）。 */
export function isInconsistentAnswer(error: unknown): boolean {
  return error instanceof ReaderAnswerError && error.kind === "inconsistent";
}

/**
 * mainnet の形の核の読み取り（Codex 5）: 答えを使う前に確かめる口で包む（`authorizationState`・最新の block・block の時刻・
 * 見つける log）。どれも、無い答え → 読めない、形の違う答え → 食い違い（`ReaderAnswerError`）。拒まれた読み取りはそのまま投げる。
 * ほかの読み取り（手数料・残高・gas の見積り・receipt）はそのまま渡す（mainnet の形では、手数料と残高は見積りの口が、receipt は
 * `evidenceOf` が確かめる。gas の見積りと読み取りの receipt は mainnet の形では使わない）。
 */
export function strictReaderOf(r: ChainReader): ChainReader {
  return {
    authorizationState: async (asset, from, nonce) => answerValueOf(booleanAnswerOf(await r.authorizationState(asset, from, nonce))),
    blockNumber: async () => answerValueOf(quantityAnswerOf(await r.blockNumber())),
    blockTimestamp: async (blockNumber) => answerValueOf(timestampAnswerOf(await r.blockTimestamp(blockNumber))),
    authorizationUsedLogs: async (asset, from, nonce, fromBlock, toBlock) => answerValueOf(discoveryLogsAnswerOf(await r.authorizationUsedLogs(asset, from, nonce, fromBlock, toBlock), { fromBlock, toBlock })),
    receipt: (hash) => r.receipt(hash),
    waitForReceipt: (hash, timeoutMs) => r.waitForReceipt(hash, timeoutMs),
    feesPerGas: () => r.feesPerGas(),
    estimateTransferGas: (call) => r.estimateTransferGas(call),
    ...(r.nativeBalance === undefined ? {} : { nativeBalance: (address: Hex) => r.nativeBalance!(address) }),
  };
}

/**
 * 実行の証拠の出来事が、この authorization の実行ちょうど 1 つか（`bindReceipt` の成功の規則。Codex 9 の後の決定: 自分でない取引の実行には使わない）:
 * token の `Transfer` がちょうど 1 つで from・to・値が同じ、かつ `AuthorizationUsed` がちょうど 1 つで authorizer・nonce が同じ。
 * `none`: token の出来事が 1 つも無い。それ以外の数・中身 → `other`（食い違い）。
 */
function executionEventsOf(events: EvidenceEvents, auth: { readonly from: string; readonly to: string; readonly value: string | bigint; readonly nonce: string }): "exact" | "none" | "other" {
  // ほかの topic の token の log が 1 つでもあれば、どちらでもない（Codex 5: 失敗は token の log 0、成功は 2 つだけ）。
  if (events.otherTokenLogs !== 0) return "other";
  if (events.transfers.length === 0 && events.authorizationsUsed.length === 0) return "none";
  if (events.transfers.length !== 1 || events.authorizationsUsed.length !== 1) return "other";
  const transfer = events.transfers[0]!;
  const used = events.authorizationsUsed[0]!;
  const from = auth.from.toLowerCase();
  const exact = transfer.from === from && transfer.to === auth.to.toLowerCase() && transfer.value === BigInt(auth.value) && used.authorizer === from && used.nonce === auth.nonce.toLowerCase();
  return exact ? "exact" : "other";
}

/**
 * 記録した hash で読んだ receipt が、自分の取引のものか（P-T9c の復旧。Codex 3 (b)）: 無い → `none`。記録した hash と署名者 → `ours`
 * （結び付けは `bindReceipt`）。自分の署名者の別の hash → `own_signer_other_tx`（自分の nonce を記録の無い取引が使った）。
 * 別の署名者 → `foreign`（自分の取引の receipt は無いのと同じ）。欄の形の違い・log の食い違い → `inconsistent`（`evidenceOf`。Codex 4）。
 */
function receiptIdentityOf(answer: unknown, txHash: string, signer: string | undefined, asset: string): "none" | "ours" | "own_signer_other_tx" | "foreign" | "inconsistent" {
  const evidence = evidenceOf(answer, { asset });
  if (evidence.kind === "unavailable") return "none";
  if (evidence.kind === "inconsistent" || signer === undefined) return "inconsistent";
  if (evidence.tx.from !== signer.toLowerCase()) return "foreign";
  return evidence.tx.hash === txHash.toLowerCase() ? "ours" : "own_signer_other_tx";
}

/** 意図の行の予約（成分ごと）。送る口の欄が無い・形が違えば `undefined`。 */
function intentReservationOf(intent: Extract<JournalRecord, { type: "submit_intent" }>): MainnetReservation | undefined {
  const values = [intent.gasLimit, intent.maxFeePerGas, intent.maxPriorityFeePerGas, intent.executionReservedWei, intent.l1ReservedWei, intent.gasReservedWei];
  if (!values.every((v) => typeof v === "string" && CANONICAL_UINT.test(v))) return undefined;
  const [gasLimit, maxFeePerGas, maxPriorityFeePerGas, executionWei, l1Wei, totalWei] = values.map((v) => BigInt(v!)) as [bigint, bigint, bigint, bigint, bigint, bigint];
  const reservation = { gasLimit, maxFeePerGas, maxPriorityFeePerGas, executionWei, l1Wei, totalWei };
  return isConsistentReservation(reservation) ? reservation : undefined;
}

/** 記録した結果の行から、その時の費用の記録を組み直す（起動の読み直しで `mainnetCostChangeOf` と比べる）。欄が無ければ `undefined`。 */
function recordedCostOf(row: Extract<JournalRecord, { type: "settled" | "reverted" }>, intent: Extract<JournalRecord, { type: "submit_intent" }>, network: string): MainnetCostRecord | undefined {
  const fields = [row.blockNumber, row.blockHash, row.gasUsed, row.effectiveGasPriceWei, row.executionWei, row.l1FeeWei];
  if (!fields.every((v) => typeof v === "string") || intent.executionReservedWei === undefined || intent.l1ReservedWei === undefined) return undefined;
  return {
    v: 1,
    network,
    caller: "router",
    transaction: row.hash.toLowerCase(),
    blockNumber: row.blockNumber!,
    blockHash: row.blockHash!,
    outcome: row.type,
    gasUsed: row.gasUsed!,
    effectiveGasPriceWei: row.effectiveGasPriceWei!,
    executionWei: row.executionWei!,
    l1FeeWei: row.l1FeeWei!,
    totalWei: row.gasUsedWei,
    reservedExecutionWei: intent.executionReservedWei,
    reservedL1Wei: intent.l1ReservedWei,
    latencyMs: 0,
  };
}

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
  // 和は行ごとに差分で動かす（毎行に全ての鍵を数え直さない: 再生の手間を行の数に比例させる。Codex 1b の nit）。
  let actualSum = 0n;
  let openReservedSum = 0n;
  const contributionOf = (entry: { reserved: bigint; actual?: bigint; open: boolean } | undefined): readonly [bigint, bigint] =>
    entry === undefined ? [0n, 0n] : entry.actual !== undefined ? [entry.actual, 0n] : entry.open ? [0n, entry.reserved] : [0n, 0n];
  const putLedger = (key: string, entry: { reserved: bigint; actual?: bigint; open: boolean }): void => {
    const [actualBefore, openBefore] = contributionOf(ledger.get(key));
    const [actualAfter, openAfter] = contributionOf(entry);
    actualSum += actualAfter - actualBefore;
    openReservedSum += openAfter - openBefore;
    ledger.set(key, entry);
  };
  const rangeNow = (): { readonly low: bigint; readonly high: bigint } => {
    const high = funded - lossTotal - actualSum;
    return { low: high - openReservedSum, high };
  };
  /** 送っていない意図を名指しした保留の行の鍵（以後その鍵の送った証拠の行を受けない）。 */
  const unsentAtHold = new Set<string>();
  const lowerBound = (): bigint => rangeNow().low;
  /** 印のある journal（P-T9c）: 全ての意図の行が送る口の行（取引の nonce と hash）で、nonce は順に（中止した nonce だけを使い直す）。 */
  const marked = records.length > 0 && MAINNET_MARK_FIELDS.some((name) => (records[0] as unknown as Record<string, unknown>)[name] !== undefined);
  /** 鍵 → 意図の行の取引の hash（送る口の行だけ）。 */
  const sentHash = new Map<string, string>();
  /** そこまでの記録の次の取引の nonce（`mainnetNextTxNonceOf` と同じ決まり。行ごとに足す）。 */
  const txNonces = txNonceTrackerOf();
  /** 印の token（印のある journal の最初の行。意図の token はこれと同じ: Codex 8）。 */
  let markAsset: string | undefined;
  let previous: JournalRecord | undefined;
  for (const record of records) {
    // 前の行までを足す（この行の検査は、この行の前の記録の次の nonce と比べる）。
    if (previous !== undefined) txNonces.add(previous);
    previous = record;
    const raw = record as unknown as Record<string, unknown>;
    if ((record.type === "gas_cap_init" || record.type === "gas_cap_raise" || record.type === "submit_intent") && record.network !== network) throw new StartupError("journal_network_mismatch");
    switch (record.type) {
      case "gas_cap_init": {
        if (raw["fundedWei"] === undefined) malformed();
        if (typeof raw["signer"] !== "string" || !MAINNET_SIGNER_PATTERN.test(raw["signer"])) malformed();
        // 印の欄は 3 つ揃って形どおり（P-T9c）。
        if (MAINNET_MARK_FIELDS.some((name) => raw[name] !== undefined) && mainnetMarkOf(record) === undefined) malformed();
        initSigner = raw["signer"] as string;
        if (marked) markAsset = mainnetMarkOf(record)?.asset.toLowerCase();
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
          // 行の範囲は、そこまでの記録の範囲（書き換えた範囲を受けない）。送っていない意図を名指しした行（P-T9c: `unsentKey`）は、
          // 核と同じ 1 つの規則で、その鍵の予約を範囲に入れない（その鍵は意図の後に何も無い未解決で、以後送った証拠の行を受けない）。
          const unsentKey = raw["unsentKey"];
          let range = rangeNow();
          if (unsentKey !== undefined) {
            const t = typeof unsentKey === "string" ? transitions.get(unsentKey) : undefined;
            const entry = typeof unsentKey === "string" ? ledger.get(unsentKey) : undefined;
            if (t === undefined || entry === undefined || t.submitted !== undefined || t.terminal !== undefined || t.operator || entry.actual !== undefined) return invalid();
            // 中止の行が先に並んだ鍵（核が保留を書き始めた時はまだ未解決で、中止の行の書き込みの後ろに並んだ: Codex 2 #1）は、
            // 中止で予約が 0 になっているので範囲はそのまま（核の範囲と同じ: どちらもその鍵を数えない）。
            if (t.aborted) {
              if (entry.open) return invalid();
            } else {
              if (!entry.open) return invalid();
              range = { low: range.low + entry.reserved, high: range.high };
            }
            unsentAtHold.add(unsentKey as string);
          }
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
        // 意図と authorization の欄は全て、再生の前に形を確かめる（Codex 7）: address（asset・from・to）、nonce（32 バイト）、値と期間
        // （10 進の整数。値は正、`validAfter < validBefore`）。違えば `journal_malformed`。
        const uint = (value: unknown): bigint => (typeof value === "string" && CANONICAL_UINT.test(value) ? BigInt(value) : malformed());
        for (const field of ["asset", "from", "to"] as const) if (typeof raw[field] !== "string" || !ADDRESS.test(raw[field] as string)) malformed();
        if (typeof raw["nonce"] !== "string" || !BYTES32.test(raw["nonce"])) malformed();
        if (uint(raw["value"]) <= 0n || uint(raw["validAfter"]) >= uint(raw["validBefore"])) malformed();
        // 要求の指紋（`sha256:` と 64 桁の小文字 hex。`identify` の形）と記録の時刻（0 以上の安全な整数）も（Codex 8）。
        if (typeof raw["fingerprint"] !== "string" || !FINGERPRINT.test(raw["fingerprint"])) malformed();
        if (typeof raw["at"] !== "number" || !Number.isSafeInteger(raw["at"]) || raw["at"] < 0) malformed();
        // 印のある journal: 意図の token は印の token（chain は上の network の検査、署名者は印の署名者だけが送る: Codex 8）。
        if (markAsset !== undefined && (raw["asset"] as string).toLowerCase() !== markAsset) throw new StartupError("journal_mark_mismatch");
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
        const sendFields = [raw["txNonce"], raw["txHash"], raw["gasLimit"], raw["maxFeePerGas"], raw["maxPriorityFeePerGas"], raw["intrinsicGas"]];
        if (marked || sendFields.some((v) => v !== undefined)) {
          // 送る口の意図の行（P-T9c）: 欄が全て形どおり、実行の分 = gas の上限 × 値段、nonce は journal の次の nonce。
          if (!sendFields.every((v) => typeof v === "string") || !LOWER_BYTES32.test(raw["txHash"] as string)) return unverifiable();
          if ([raw["txNonce"], raw["gasLimit"], raw["maxFeePerGas"], raw["maxPriorityFeePerGas"], raw["intrinsicGas"]].some((v) => !CANONICAL_UINT.test(v as string))) return unverifiable();
          if (intentReservationOf(record) === undefined) unverifiable();
          // intrinsic gas（Codex 11・12）: 21,000 以上・署名した gas の上限以下で、この authorization の calldata が取り得る値
          // （`intrinsicGasPossible`）のどれか。
          const intrinsic = BigInt(raw["intrinsicGas"] as string);
          if (intrinsic < INTRINSIC_TX_GAS || intrinsic > BigInt(raw["gasLimit"] as string) || !intrinsicGasPossible(record, intrinsic)) unverifiable();
          if (BigInt(raw["txNonce"] as string) !== txNonces.next()) invalid();
          sentHash.set(record.key, raw["txHash"] as string);
        } else {
          sentHash.delete(record.key);
        }
        transitions.set(record.key, { aborted: false, operator: false });
        intents.set(record.key, { executionWei, l1Wei });
        putLedger(record.key, { reserved: executionWei + l1Wei, open: true });
        break;
      }
      case "submitted": {
        const t = transitions.get(record.key);
        if (t === undefined || t.aborted) return invalid();
        const hash = record.hash.toLowerCase();
        if (t.submitted !== undefined && t.submitted !== hash) invalid();
        if (t.terminal !== undefined && t.terminal !== hash) invalid();
        // 送る口の鍵は、意図の行に記録した hash だけ（P-T9c）。
        if (sentHash.has(record.key) && sentHash.get(record.key) !== hash) invalid();
        // 保留の行が「送っていない」と記録した鍵は、送った証拠の行を持たない。
        if (unsentAtHold.has(record.key)) invalid();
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
        if (t === undefined || t.aborted || t.terminal !== undefined || unsentAtHold.has(record.key)) return invalid();
        const hash = record.hash.toLowerCase();
        if (t.submitted !== undefined && t.submitted !== hash) invalid();
        if (sentHash.has(record.key)) {
          // 送る口の鍵の結果（P-T9c）: 意図の行の hash、block（番号と hash）、gas の量 × 実効の値段 = 実行の分。
          if (sentHash.get(record.key) !== hash) invalid();
          const block = raw["blockNumber"];
          const blockHash = raw["blockHash"];
          if (typeof block !== "string" || !CANONICAL_UINT.test(block) || typeof blockHash !== "string" || !LOWER_BYTES32.test(blockHash)) unverifiable();
          if (amount(raw["gasUsed"], false) * amount(raw["effectiveGasPriceWei"], false) !== executionWei) unverifiable();
        }
        t.terminal = hash;
        // 鍵ごとの実費は下がらない（運用者の記録した実費より小さい遅れた receipt を受けない: Codex R6 B）。
        const before = ledger.get(record.key)?.actual;
        if (before !== undefined && BigInt(record.gasUsedWei) < before) invalid();
        putLedger(record.key, { reserved: reserved.executionWei + reserved.l1Wei, actual: BigInt(record.gasUsedWei), open: false });
        break;
      }
      case "aborted_before_send": {
        const t = transitions.get(record.key);
        if (t === undefined || t.aborted || t.submitted !== undefined || t.terminal !== undefined || t.operator) return invalid();
        t.aborted = true;
        const entry = ledger.get(record.key);
        if (entry !== undefined) putLedger(record.key, { ...entry, open: false });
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
          putLedger(record.key, { ...entry, open: false, ...(typeof used === "string" ? { actual: BigInt(used) } : {}) });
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
function checkBinding(id: Identified, table: readonly KnownNetwork[], allowlist: ReadonlySet<string>, nowMs: number | undefined, marginMs: number, maxAmount: bigint = MAX_AMOUNT, frameExtra = false): Check<undefined> {
  const { requirements, paymentPayload, authorization } = id;
  if (requirements["scheme"] !== "exact") return fail("unsupported_scheme");
  const entry = knownNetworkOf(table, id.network);
  const known = entry === undefined ? undefined : knownAssetOf(entry, id.asset);
  if (known?.domain === undefined) return fail("asset_not_in_table");
  const extra = requirements["extra"];
  if (!isRecord(extra)) return fail("missing_eip712_domain");
  if (extra["name"] !== known.domain.name || extra["version"] !== known.domain.version) return fail("eip712_domain_mismatch");
  // mainnet の形の枠だけ: Router の印のある offer の `entry`（値は "handover" だけ。P-T12 の実プロセスの通しで見つけた食い違い）。testnet は前のまま。
  const routerMark = (k: string): boolean => frameExtra && k === "entry" && extra[k] === "handover";
  for (const k of Object.keys(extra)) if (!ALLOWED_EXTRA_KEYS.has(k) && !routerMark(k)) return fail("unexpected_extra_key");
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

/** 控えが同期できなかった（P-T9c。送らない）。 */
class CopyUnsynced extends Error {
  constructor() {
    super("copy unsynced");
    this.name = "CopyUnsynced";
  }
}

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

/** 許可を出す口（`grant`: 起動の確かめと確かめ直しの直後にだけ。`validMs` の間、1 回の listen。`revoke`: 閉じる手順だけ。何度呼んでもよい）。 */
export type MainnetListenGrantor = Readonly<{ grant(facilitator: EvmFacilitator, grant: { readonly clock: Clock; readonly validMs: number; readonly recheck: () => Promise<void> }): void; revoke(facilitator: EvmFacilitator): void }>;
let mainnetListenGrantorClaimed = false;
/** 許可を出す口を渡すのは、この module の 1 つの実体につき 1 度だけ（P-T13b の 8。入口 `tools/evm-facilitator-mainnet.ts` が読み込みの時に取る。2 度目は投げる）。 */
export function claimMainnetListenGrantor(): MainnetListenGrantor {
  if (mainnetListenGrantorClaimed) throw new Error("mainnet frame: the listen grantor was already claimed");
  mainnetListenGrantorClaimed = true;
  const grant: MainnetListenGrantor["grant"] = (facilitator, input) => {
    if (!MAINNET_CORES.has(facilitator)) throw new Error("mainnet frame: the listen grant is only for a mainnet core");
    if (!(input.validMs > 0)) throw new Error("mainnet frame: the listen grant needs a positive window");
    MAINNET_LISTEN_GRANTS.set(facilitator, { clock: input.clock, untilMs: input.clock.now() + input.validMs, recheck: input.recheck });
  };
  return Object.freeze({ grant, revoke: (facilitator: EvmFacilitator) => void MAINNET_LISTEN_GRANTS.delete(facilitator) });
}

/** 復帰の対象にしない保留の理由: 確定した不一致と、journal の書き込みの失敗（途中の行が残り得る）。 */
const NOT_RECOVERABLE: ReadonlySet<string> = new Set(["transfer_mismatch", "journal_write_failed"]);

export function createEvmFacilitator(options: EvmFacilitatorOptions): EvmFacilitator {
  // 本番の組（Base mainnet）だけ。この関数に組を選ぶ引数は無い。
  return createEvmFacilitatorOn(options, PRODUCTION_KNOWN_CORE_FRAME);
}

/**
 * 組を受ける核の入口（P-T14b の b2。**`tests/` の下の試験だけの factory のための中継**）。組は `knownCoreFrameOf` が値で確かめる（閉じた 2 つだけ）。
 * 本番でない組は、mainnet の形の枠（`frame`）と一緒の時だけで、表の上書き（`knownNetworks`）とは組めない（表は組のもの）。
 * `tools/`・`src/` でこれを呼ぶのは `tools/evm-facilitator-mainnet.ts` の中継 1 か所だけ（静的な試験で固定する）。
 */
export function createEvmFacilitatorWithCoreFrame(options: EvmFacilitatorOptions, coreFrame: MainnetCoreFrame): EvmFacilitator {
  const known = knownCoreFrameOf(coreFrame);
  // 選択肢は 1 度だけ読んで写す（確かめた値と、核が使う値を同じにする。accessor が 2 度目に違う値を返しても効かない）。
  const snapshot: EvmFacilitatorOptions = { ...options };
  if (!known.production && (snapshot.frame === undefined || snapshot.knownNetworks !== undefined)) {
    throw new Error("core frame: a non-production frame needs the mainnet frame and takes no network table of its own");
  }
  return createEvmFacilitatorOn(snapshot, known);
}

function createEvmFacilitatorOn(options: EvmFacilitatorOptions, known: KnownCoreFrame): EvmFacilitator {
  const clock = options.clock ?? { now: () => Date.now() };
  const timer = options.timer ?? realTimer;
  const within = <T>(promise: Promise<T>, deadlineAt: number): Promise<T> => withDeadline(promise, clock, deadlineAt, timer);
  const deadlinesOf = options.deadlinesOf ?? defaultDeadlinesOf;
  const log: Logger = options.log ?? (() => {});
  // 表は組のもの（本番の組は `KNOWN_NETWORKS` そのもの）。
  const table = options.knownNetworks ?? known.frame.networks;
  const diagnostics = options.diagnostics ?? NOOP_DIAGNOSTICS;
  const enabled = new Set(options.networks);
  const frame = coreFrameOf(options.frame, known);
  /**
   * Base Sepolia の testnet の形の振る舞い（設計 §2.3〜§2.5: 残高と準備の条件・保留からの裏の復帰・古い形の照合 `reconcile`）は、枠の無い核だけ。
   * 枠のある核は、network が 84532 でも（Base Sepolia の形の組。P-T14b の b2）mainnet の形のまま: 守られた復旧（`recoverAtStart`）と receipt の結び付けだけで、
   * 裏の復帰も古い形の照合もしない。
   */
  const isLegacyGuarded = (network: string): boolean => frame === undefined && isGuardedNetwork(network);
  if (frame !== undefined) {
    // 有効な network は核の network ちょうど 1 つで、表で `mainnet`（testnet との混在・testnet だけ・ほかの network を拒む）。
    const entry = knownNetworkOf(table, frame.network);
    if (entry?.environment !== "mainnet" || enabled.size !== 1 || !enabled.has(frame.network) || known.excluded.includes(frame.network)) {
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
    // mainnet の形の核: log を引く幅は正の bigint（0 は見つける輪が進まない、負は最新の高さを越えて引く: P-T9c Codex 7）。
    // testnet は今までどおり組み立てで読まない（Codex 17）。
    if (frame !== undefined) {
      const range: unknown = options.chains.get(network)!.maxLogRange;
      if (typeof range !== "bigint" || range <= 0n) throw new Error(`malformed maxLogRange for ${network}`);
    }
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
  /** 意図の行を書いたが、まだ送る口を呼んでいない鍵（P-T9c。送る口を呼ぶ直前・中止の時に外す）。 */
  const unsentKeys = new Set<string>();
  /**
   * mainnet の形だけ: network → 渡された chain の writer そのもの（診断の包みの内側。Codex R6 C(i)）。署名者は起動でここから 1 度だけ読み、
   * 送る口の直前に、送るのに使う writer（包みと、その内側）の今の address と比べる。
   */
  const innerWriters = new Map<string, ChainIo["writer"]>();
  for (const [network, io] of options.chains) innerWriters.set(network, io.writer);
  /** mainnet の形だけ: 読んだ journal と、この process が書いた行（書く前の検査 `checkMainnetAppend` が使う: Codex R7 #2 (b)）。 */
  const frameRecords: JournalRecord[] = [];
  /** mainnet の形だけ（P-T9c）: 印と控え。ある時だけ送る口を開ける。 */
  const marked = frame === undefined ? undefined : options.mainnetRecords;
  if (options.mainnetRecords !== undefined && (frame === undefined || !MAINNET_DEPLOYMENT_ID_PATTERN.test(options.mainnetRecords.deploymentId) || typeof options.mainnetRecords.copy?.write !== "function")) {
    throw new Error("mainnet records: only for a mainnet frame, with a deployment id and a copy");
  }
  /** 控えが覆う最後の行までの連鎖の digest（印のある journal だけ）。 */
  let copyDigest: string | undefined;
  /** 控えが書けなかった・期限の内に終わらなかった（以後この process は控えを書かず、送らない。閉じる）。 */
  let copyBroken = false;
  /** 控えの書き込みの列（前の書き込みの後にだけ次を書く: 古い控えで新しい控えを上書きしない）。 */
  let copyWrites: Promise<void> = Promise.resolve();
  /** 行の列（`append`）。全ての行は前の行を書いて状態に写した後に、中身を決め・確かめ・書く。 */
  let appendQueue: Promise<void> = Promise.resolve();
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
  /**
   * mainnet の形: この process が自分の receipt に結び付けた結果の鍵（送った process の結び付け・起動の復旧の結び直し: Codex 10 #1）。
   * 確定の 200 はこの鍵だけ（印の無い journal・控えの無い核の結果の行は、勘定に入れても 200 の根拠にしない）。
   */
  const ownBound = new Set<string>();
  /** mainnet の形: 結び付けた自分の取引の載り方（位置・log・nonce の順・値段）。起動の復旧と送った process の全ての結び付けで共有（Codex 10 #2）。 */
  const ownPlacements = new OwnPlacements();
  /** network → 未解決の鍵（処理中のものは含めない）。1 つでもあれば保留。 */
  const held = new Map<string, Set<string>>();
  const inFlight = new Map<string, { readonly fingerprint: string; readonly response: Promise<FacilitatorResponse> }>();
  let started = false;

  /** 診断の sink があるときだけ、chain の I/O を `observeRpc` で包む（無ければ渡された I/O そのもの）。 */
  const chains = new Map<string, ChainIo>();
  for (const [network, io] of options.chains) {
    const observed = observedChainIo(network, io, diagnostics);
    // mainnet の形: 読み取りの答えは使う前に確かめる口を通す（Codex 5。testnet の核はこれまでどおり）。
    chains.set(network, frame === undefined ? observed : { ...observed, reader: strictReaderOf(observed.reader) });
  }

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
    if (isLegacyGuarded(network) && !NOT_RECOVERABLE.has(reason)) scheduleRecovery(network, key);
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
    for (const [key, state] of keys) {
      if (state.intent.network !== network) continue;
      if (state.actual !== undefined) exactSpentWei += state.actual;
      // 送っていない意図（行は書いたが送る口を呼んでいない: P-T9c）の予約は、残高を減らし得ないので範囲を広げない。
      // 観察の全ての点（読み終えた時の保留・判定・読み直し）がこの 1 つの規則を使う（Codex 1b #1）。
      else if (state.status === "unresolved" && !unsentKeys.has(key)) unresolvedReservedWei += state.counted;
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
    // 印（受け入れを断る）はここで同期に立てる。行の中身（範囲・送っていない鍵）は行の列の中で、前に並んだ全ての行を写した後の状態で
    // 決める（Codex 3 #1: 列に並んだ行の前の状態で決めると、再生が受けない）。
    balanceHeld.set(network, true);
    let written: Extract<JournalRecord, { type: "gas_cap_raise" }> | undefined;
    const write = append(() => {
      const now = expectedRangeOf(network);
      if (now === undefined) return undefined;
      // 列の中の範囲では説明できた（範囲が負でもない）→ 行は書かない（印はこの process の間は残す: 閉じたまま。次の起動はもう一度比べる）。
      if (!replayNegative && now.low >= 0n && balance >= now.low && balance <= now.high) {
        log({ event: "balance_hold_explained", network });
        return undefined;
      }
      // 範囲から外した送っていない鍵（あれば 1 つ: network の直列）を行に書き、再生が同じ規則で範囲を確かめられるようにする。
      const unsent = [...unsentKeys].find((key) => {
        const state = keys.get(key);
        return state !== undefined && state.intent.network === network && state.status === "unresolved";
      });
      written = {
        type: "gas_cap_raise",
        network,
        signer: fundedSigner.get(network) ?? "",
        addWei: "0",
        observedBalanceWei: balance.toString(),
        expectedLowWei: now.low.toString(),
        expectedHighWei: now.high.toString(),
        ...(unsent === undefined ? {} : { unsentKey: unsent }),
        reason: "balance_unexplained",
        at: clock.now(),
      };
      return written;
    }).then(
      () => {
        if (written !== undefined) log({ event: "balance_hold", network, observedBalanceWei: balance.toString(), expectedLowWei: written.expectedLowWei, expectedHighWei: written.expectedHighWei });
      },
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

  /**
   * 書き始めた保留の行が終わる（書けた・書けずに閉じた）のを待つ。`deadlineAt` があれば、その時までで待つのをやめる（Codex 2 #3:
   * 止まった行で要求が期限を越えない）。やめても保留の印は書き始める前に立ててあるので、呼ぶ側の判定は保留として断る。止まった行は
   * `append` の中で drain が数え続ける（lock は放さない）。行の失敗は `latchBalance` が受けて閉じるので、ここは失敗しない。
   */
  async function holdWritesSettled(deadlineAt?: number): Promise<void> {
    const all = Promise.all([...holdWrites]);
    if (deadlineAt === undefined) {
      await all;
      return;
    }
    await within(all, deadlineAt).catch(() => undefined);
  }

  function applyRecord(record: JournalRecord): void {
    // `unsentKeys` は「送っていない、かつ未解決」の鍵だけ（Codex 2 #1）: 意図の後の行（中止・送った・結果・運用者）を状態に写したその時に
    // （同期で、ほかの await の前に）外す。以後の保留の行はこの鍵を名指さず、範囲はこの行を写した状態で数える。
    if (record.type !== "submit_intent" && "key" in record) unsentKeys.delete(record.key);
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

  /**
   * 1 行を書く（journal の行を同期 → 印のある journal は控えを同期。P-T9c: 設計 §5.2「送る前の順序」。全ての行がこの 1 つの順を通る）。
   * `copyBy`: 控えの同期の期限（時計の ms。意図の行だけが渡す）。控えが書けない・期限の内に終わらない（不確か）なら `CopyUnsynced` で
   * reject し、以後この process は控えを書かずに閉じる（送らない）。期限の後に終わる書き込みも drain が数える（lock は放さない）。
   */
  function append(entry: JournalRecord | (() => JournalRecord | undefined), copyBy?: number): Promise<void> {
    // 全ての行は 1 つの列を通る（Codex 3 #1）: 行の中身（関数なら）・起動と同じ検査・journal への書き込み・状態への写しは、前に並んだ全ての行を
    // 書いて写した後に、この順で行う。控えの同期はここで（行の順に）並べ、その完了は列の外で待つ（次の行の journal の書き込みは待たせない）。
    const run = async (): Promise<{ readonly copying?: Promise<void> } | undefined> => {
      const record = typeof entry === "function" ? entry() : entry;
      if (record === undefined) return undefined;
      // mainnet の形: 書く前に、この行を足した journal を起動と同じ検査に掛ける（`checkMainnetAppend`）。鍵ごとの実費を下げる行
      // （Codex R6 B）・範囲の端を負にする行（運用者の実費・receipt・意図: Codex R7 #2 (b)）は書かずに、この process を閉じる。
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
      if (marked === undefined) return {};
      const line = JSON.stringify(record);
      copyDigest = frameRecords.length === 1 ? chainDigestOfHeader(line) : chainDigestNext(copyDigest!, line);
      if (copyBroken) return {};
      const copying = syncCopy({ v: 1, deploymentId: marked.deploymentId, seq: frameRecords.length - 1, digest: copyDigest }, copyBy);
      copying.catch(() => undefined);
      return { copying };
    };
    // 列は mainnet の形（1 つの network）の核だけ。testnet の核（frame 無し。network ごとに独立の追記）は、これまでどおりその場で始める
    // （1 つの network の止まった追記で、ほかの network の追記を待たせない）。
    const step = frame !== undefined ? appendQueue.then(run) : run();
    appendQueue = step.then(
      () => undefined,
      () => undefined,
    );
    const work = track(
      step.then(async (done) => {
        if (done?.copying !== undefined) await done.copying;
      }),
    );
    if (typeof entry !== "function" && "key" in entry) trackWork(entry.key, work);
    return work;
  }

  /** 控えを 1 つ同期する（書き込みの列の後ろに並べる）。書けない・期限の内に終わらない → 以後閉じて `CopyUnsynced`。 */
  async function syncCopy(checkpoint: JournalCheckpoint, copyBy: number | undefined): Promise<void> {
    const copy = marked!.copy;
    const writing = (copyWrites = copyWrites.catch(() => undefined).then(() => copy.write(checkpoint)));
    void track(writing.catch(() => undefined));
    try {
      await (copyBy === undefined ? writing : within(writing, copyBy));
    } catch {
      copyBroken = true;
      log({ event: "copy_unsynced", network: frame?.network, seq: checkpoint.seq });
      closeForever();
      throw new CopyUnsynced();
    }
  }

  /**
   * 使用済みの authorization の照合（手順 4）。`AuthorizationUsed` を `validAfter`〜`validBefore` に当たる block の範囲だけで狭く引き、
   * その tx の receipt に `Transfer`(asset, from, to, value) が 1 つ一致し成功していれば、その tx。
   */
  // P-T9c の前（143bcfe）と同じ形に戻した（Codex 14・15・16）: 答えを for…of で順に反復し、1 件ずつ receipt を読んで最初の一致で返す
  // （全体を先に読み切らない。反復できない答えは投げて読み取りの失敗）。mainnet の形の答えは厳しい読み口（`strictReaderOf`）が配列に
  // 確かめ済みで、配列ではこの形も前の形も同じ結果。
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
      // mainnet の形: 形の違う答え（食い違い）→ 500（Codex 5）。無い答え・読み取りの失敗 → 502。testnet はどの拒みも 502（P-T9c の前のまま: Codex 13）。
      if (frame !== undefined && isInconsistentAnswer(error)) return usedUnmatched(id);
      return failure(502, "rpc_unavailable", id.network);
    }
    if (!used) return undefined;
    return await reconcileAnswer(id, deadlineAt);
  }

  /** 使用済みの authorization を、成功と証明できない（未決・食い違い）時の答え（500 `authorization_used_unmatched`）。 */
  function usedUnmatched(id: Identified): FacilitatorResponse {
    log({ event: "used_authorization_unmatched", network: id.network, key: id.key });
    return failure(500, "authorization_used_unmatched", id.network);
  }

  async function reconcileAnswer(id: Identified, deadlineAt: number): Promise<FacilitatorResponse> {
    // mainnet の形: 自分の取引でない実行は決して成功にしない（P-T9c Codex 9 の後の決定: 別の取引の実行を final と読まない）。
    // 使用済みの authorization の settle は常に 500 `authorization_used_unmatched`（chain を読み直さない。解くのは運用者）。
    // testnet の核はこれまでどおり（下）。
    if (frame !== undefined) return usedUnmatched(id);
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
        // mainnet の形: 形の違う答え（食い違い）→ 500（Codex 5）。無い答え・読み取りの失敗 → 502。testnet はどの拒みも 502（P-T9c の前のまま: Codex 13）。
        if (frame !== undefined && isInconsistentAnswer(error)) return usedUnmatched(id);
        return failure(502, "rpc_unavailable", network);
      }
      if (usedNow) return await reconcileAnswer(id, deadlineAt);
      return failure(400, reason, network);
    };

    // 手順 7: SDK の verify（simulate あり）。失敗したら state を読み直す。
    let verified: VerifyResult | undefined;
    try {
      if (frame === undefined) {
        // testnet は P-T9c の前のまま（答えを確かめずに使う: Codex 10 should-fix 2）。
        verified = await within(io.verify(id.paymentPayload, id.requirements), deadlineAt);
      } else {
        // mainnet の形: 答えは欄を読む前に確かめる（Codex 6）: 無い・形が違う → 読めない時と同じ（`verify_unavailable` の断り）。
        const answer = verifyResultAnswerOf(await within(io.verify(id.paymentPayload, id.requirements), deadlineAt), auth.from);
        verified = answer.kind === "ok" ? answer.value : undefined;
      }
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
    // 勘定の範囲は残高を読み終えた時に確かめ済み（外なら保留の印と行: Codex R3 #1・R4 #2）。書き始めた行を期限まで待ち、判定は今の印で。
    await holdWritesSettled(deadlineAt);
    const decision = mainnetGasDecisionOf({ ...facts, balanceHold: balanceHeld.get(network) === true }, gasPolicy, { kind: "settle", gasEstimate });
    if (!decision.ok) return await refuse(decision.cause);
    // 準備の口（呼ぶ側の callback。時計を進め得る）は最後の検査の前に呼ぶ（準備が false なら settle も送らない: Codex R5 should-fix (c)・R6 D）。
    if (frame === undefined || frame.ready() !== true) return failure(503, "facilitator_not_ready", network);
    // 送る口（P-T9c）: 印と控えと送る I/O がある時だけ。無ければ下の閉じた口（送らない）。
    if (marked !== undefined && io.mainnetSend !== undefined && !copyBroken) return await sendOnce(id, io, deadlines, deadlineAt, signal, readAt, gasEstimate, decision.reservation, call);
    // ── 最後の検査（同期。ここから送る口まで await も外の callback も無い: Codex R6 C(ii)・D）──
    const last = finalCheckOf(io, id, deadlines, deadlineAt, signal, readAt, facts.headTimestampSeconds);
    // 最後の検査の断り: gas → 原因、まだ使われていない authorization → その理由、閉じた状態 → 準備なし。
    const unusedReason = last?.kind === "unused" ? last.reason : undefined;
    if (last?.kind === "gas") return await refuse(last.cause);
    if (unusedReason !== undefined) return await refuseIfStillUnused(unusedReason);
    if (last !== undefined) return failure(503, "facilitator_not_ready", network);
    // 閉じた送る口（印と控えの無い核。送る口のある核は上の `sendOnce`）。spy に予約を渡すだけで、送らない・意図の行を書かない。
    try {
      io.mainnetSeamObserver?.({ network, reservation: decision.reservation });
    } catch {
      // spy の失敗は応答に関わらない（どちらでも送らない）。
    }
    log({ event: "send_closed", network, key: id.key, sent: false });
    return failure(503, "network_unavailable", network);
  }

  /**
   * 送る口の直前の最後の検査（1 つの関数。同期で、呼ぶ側はこの後 await も外の callback も挟まずに送る: Codex R6 C(ii)・D）。順:
   * 1. 閉じた状態（閉じた・控えの失敗・残高の保留）→ 2. 署名者（包みとその内側が起動で確かめた署名者のまま）→ 3. 取り消し・残り時間・validBefore
   * → 4. 見積もりの寿命（読み始めから 3 秒以内）→ 5. 頭の時刻（±60 秒）。通れば `undefined`。
   */
  function finalCheckOf(
    io: ChainIo,
    id: Identified,
    deadlines: NetworkDeadlines,
    deadlineAt: number,
    signal: AbortSignal | undefined,
    readAt: number,
    headTimestampSeconds: unknown,
  ): { readonly kind: "not_ready" } | { readonly kind: "gas"; readonly cause: MainnetGasCause } | { readonly kind: "unused"; readonly reason: string } | undefined {
    // 準備の口（外の callback）を最初に呼ぶ（読み直しの await の間に替わり得る: Codex 1b (a)）。callback は時計を進め・閉じ得るので、
    // 時計・閉じた状態・署名者・期限・寿命はその後に読む（Codex 2 #2）。`true` 以外（約束を返す非同期の callback を含む）は準備なし:
    // 終わっていない callback の後に送らない。
    if (frame !== undefined && frame.ready() !== true) return { kind: "not_ready" };
    const now = clock.now();
    if (draining || copyBroken) return { kind: "not_ready" };
    if (balanceHeld.get(id.network) === true) return { kind: "gas", cause: "balance_unexplained" };
    if (boundSignerOf(io, id.network) === undefined) return { kind: "not_ready" };
    if (signal?.aborted === true) return { kind: "unused", reason: "request_cancelled" };
    if (deadlineAt - now < deadlines.preBroadcastMs) return { kind: "unused", reason: "insufficient_time_before_broadcast" };
    if (id.authorization.validBefore * 1000n < BigInt(now + deadlines.validBeforeMarginMs)) return { kind: "unused", reason: "valid_before_too_soon" };
    if (now - readAt > MAINNET_ESTIMATE_MAX_AGE_MS || now < readAt) return { kind: "gas", cause: "estimate_stale" };
    if (!headTimeAcceptable(headTimestampSeconds, now)) return { kind: "gas", cause: "head_unverified" };
    return undefined;
  }

  /**
   * 送る口（タスク P-T9c。設計 §5.2「送信」「送る前の順序」）。network の直列の内側、送る前の gas の検査を全て通った後。順:
   * 1. 署名者の nonce: journal から決めた次の nonce = chain の `latest` = `pending`（違えば以後閉じる: 自分の receipt の無い取引がある）
   * 2. 手元で署名し、大きさ（400〜460）・中身・署名者を確かめ、hash を手元で求める（ここまでの断りは意図の行の前。送信 0）
   * 3. 意図の行（nonce と hash と予約）を同期 → 控えを同期（期限つき。書けない・遅い・不確かなら送らない）
   * 4. その場で準備を読み直す（準備の口・手数料・形・L1 の上限・残高。署名した値段と L1 の予約を超えれば送らない）
   * 5. 最後の検査（同期）→ 1 回だけ送る（再送・置き換えをしない）。3〜5 の断りは `aborted_before_send` を書く（送っていない）
   * 6. 答えの hash を `submitted` に記録し（期限の後の答えも: drain が数える）、期限まで receipt を待ち、結び付けて結果を記録する
   */
  async function sendOnce(
    id: Identified,
    io: ChainIo,
    deadlines: NetworkDeadlines,
    deadlineAt: number,
    signal: AbortSignal | undefined,
    readAt: number,
    gasEstimate: bigint | undefined,
    reservation: MainnetReservation,
    call: TransferAuthorizationCall,
  ): Promise<FacilitatorResponse> {
    const network = id.network;
    const auth = id.authorization;
    const send = io.mainnetSend!;
    const refused = (cause: string, response: FacilitatorResponse = failure(503, "network_unavailable", network)): FacilitatorResponse => {
      log({ event: "send_refused", network, key: id.key, cause, sent: false });
      return response;
    };
    // 1. nonce。
    const next = mainnetNextTxNonceOf(frameRecords);
    let nonces: unknown;
    try {
      nonces = await within(send.signerNonce(), deadlineAt);
    } catch {
      nonces = undefined;
    }
    // 答えは 1 つの読み方で確かめる（Codex 5。無い・形が違う、のどちらも送らない）。
    const nonceAnswer = signerNonceAnswerOf(nonces);
    if (nonceAnswer.kind !== "ok") return refused("signer_nonce_unreadable");
    const { latest, pending } = nonceAnswer.value;
    if (latest !== next || pending !== next) {
      closeForever();
      const held = failure(503, "network_held", network);
      return refused("signer_nonce_unexplained", held);
    }
    // 2. 署名と確かめ（鍵は入口の閉包の中。核は署名を頼むだけ）。
    const data = transferCalldataOf(call);
    if (data === undefined) return refused("tx_unverified");
    const tx: MainnetUnsignedTx = { chainId: Number(network.slice("eip155:".length)), nonce: next, to: id.asset, data, gas: reservation.gasLimit, maxFeePerGas: reservation.maxFeePerGas, maxPriorityFeePerGas: reservation.maxPriorityFeePerGas };
    let raw: unknown;
    try {
      raw = await within(send.sign(tx), deadlineAt);
    } catch {
      return refused("tx_unsigned");
    }
    const signed = await signedTxCheckOf(raw, tx, mainnetSigner!);
    if (!signed.ok) return refused(signed.cause);
    // 3. 意図の行 → 控え（控えは送る直前の時間の手前までに終える）。
    const intent: JournalRecord = {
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
      gasReservedWei: reservation.totalWei.toString(),
      executionReservedWei: reservation.executionWei.toString(),
      l1ReservedWei: reservation.l1Wei.toString(),
      txNonce: next.toString(),
      txHash: signed.hash,
      gasLimit: reservation.gasLimit.toString(),
      maxFeePerGas: reservation.maxFeePerGas.toString(),
      maxPriorityFeePerGas: reservation.maxPriorityFeePerGas.toString(),
      // 署名した取引の calldata（`signedTxCheckOf` が頼んだ取引の data と同じと確かめ済み）の intrinsic gas（Codex 11）。
      intrinsicGas: intrinsicGasOf(data).toString(),
      at: clock.now(),
    };
    // 送っていない鍵の印は行を書く前に立てる（行が状態に入った時から、範囲は 1 つの規則で見る）。送る口を呼ぶ直前まで外さない。
    unsentKeys.add(id.key);
    const intentBy = deadlineAt - deadlines.preBroadcastMs;
    try {
      // 控えは送る直前の時間の手前まで（`intentBy`）、行と控えの全体は facilitator の期限まで（止まった書き込みは drain が数え、
      // 後で終わっても送らない: Codex 1b #4。期限の手前でも送る直前の時間が足りなければ、最後の検査が断る）。
      await within(append(intent, intentBy), deadlineAt);
    } catch (error) {
      if (error instanceof CopyUnsynced) return await abortBeforeSend(id, "copy_unsynced", deadlineAt);
      // 行が途中まで残り得る・後で終わり得る: 鍵を保留にして以後閉じる（送らない）。
      hold(network, id.key, "journal_write_failed");
      closeForever();
      const unwritten = failure(500, error instanceof DeadlineExceeded ? "journal_timeout" : "journal_unavailable", network);
      return refused("intent_unwritten", unwritten);
    }
    // 4. その場の読み直し。
    const changed = await readinessChangeOf(io, gasEstimate, reservation, deadlineAt);
    if (changed.cause !== undefined) return await abortBeforeSend(id, changed.cause, deadlineAt);
    // 5. 最後の検査（同期）→ 送る。ここから送る口まで await も外の callback も無い。
    const last = finalCheckOf(io, id, deadlines, deadlineAt, signal, readAt, changed.headTimestampSeconds);
    if (last !== undefined) return await abortBeforeSend(id, last.kind === "gas" ? last.cause : last.kind === "unused" ? last.reason : "not_ready", deadlineAt);
    let sending: Promise<unknown>;
    unsentKeys.delete(id.key);
    try {
      sending = send.broadcast(raw as Hex);
    } catch (error) {
      sending = Promise.reject(error);
    }
    return await afterBroadcast(id, io, deadlineAt, signed.hash, sending);
  }

  /** 意図の行の後、送る前に断った: `aborted_before_send` を書く（送っていない。nonce は使い直せる）。書けなければ鍵を保留にして閉じる。 */
  async function abortBeforeSend(id: Identified, cause: string, deadlineAt: number): Promise<FacilitatorResponse> {
    log({ event: "send_refused", network: id.network, key: id.key, cause, sent: false });
    try {
      // 中止の行も期限の内（止まった書き込みは drain が数える。この鍵は以後送らない: Codex 1b #4）。
      await within(append({ type: "aborted_before_send", key: id.key, reason: cause, at: clock.now() }), deadlineAt);
    } catch (error) {
      hold(id.network, id.key, "journal_write_failed");
      closeForever();
      // 送っていないまま（`unsentKeys` に残す: この process は送らずに閉じる）。
      return failure(500, error instanceof DeadlineExceeded ? "journal_timeout" : "journal_unavailable", id.network);
    }
    unsentKeys.delete(id.key);
    return failure(503, "network_unavailable", id.network);
  }

  /**
   * 意図の行と控えの後の、その場の読み直し（設計 §5.2「送る前の順序」の 3 つ目）: 準備の口、手数料・形・L1 の上限・残高を新しく読み、送る前と
   * 同じ判定（この鍵の予約を除いた累計と勘定で）を通り、署名した値段と L1 の予約の内であること（`readinessWithinSignedOf`）。変わっていれば原因。
   */
  async function readinessChangeOf(io: ChainIo, gasEstimate: bigint | undefined, reservation: MainnetReservation, deadlineAt: number): Promise<{ readonly cause?: string; readonly headTimestampSeconds?: unknown }> {
    if (frame === undefined || frame.ready() !== true) return { cause: "readiness_changed" };
    const facts = await mainnetGasFactsOf(frame.network, io, deadlineAt);
    if (facts === undefined) return { cause: "readiness_changed" };
    await holdWritesSettled(deadlineAt);
    // 上限の累計からだけ、この鍵の予約を除く（判定が足し直す）。残高の範囲は `balanceLedgerOf` の 1 つの規則のまま（送っていない鍵は既に除いてある）。
    const own = reservation.totalWei;
    const spentWei = isUint(facts.spentWei) ? facts.spentWei - own : facts.spentWei;
    const again = mainnetGasDecisionOf({ ...facts, spentWei, balanceHold: balanceHeld.get(frame.network) === true }, gasPolicy!, { kind: "settle", gasEstimate });
    if (!again.ok) return { cause: again.cause };
    // 署名した取引をそのまま送ってよいか（実行の分の値段は、基本料が署名した値の内なら通す。L1 と gas の上限は越えたらやめる: P-T13b の 2d）。
    if (!readinessWithinSignedOf({ freshFees: facts.fees, again: again.reservation, signed: reservation, spentExcludingOwnWei: spentWei, capWei: facts.capWei, balanceWei: facts.balanceWei })) return { cause: "readiness_changed" };
    return { headTimestampSeconds: facts.headTimestampSeconds };
  }

  /**
   * 送った後（1 回だけ）。答え（期限の後に返る答えも）は latch して、手元の hash と同じなら `submitted` に記録する（drain が数える。
   * lock はこれが終わるまで放さない）。期限の内に答えが無い・失敗・別の hash → 鍵を保留にして 500（再送しない）。
   * 記録の後、期限まで receipt を待つ。来なければ鍵を保留にして 500 `receipt_timeout`。
   */
  async function afterBroadcast(id: Identified, io: ChainIo, deadlineAt: number, hash: Hex, sending: Promise<unknown>): Promise<FacilitatorResponse> {
    const network = id.network;
    const sentAt = clock.now();
    const answered = sending.then(
      (result) => ({ ok: true as const, result }),
      () => ({ ok: false as const }),
    );
    const recording = track(
      answered.then(async (answer) => {
        if (!answer.ok || typeof answer.result !== "string" || answer.result.toLowerCase() !== hash) return false;
        try {
          await append({ type: "submitted", key: id.key, hash, at: clock.now() });
          return true;
        } catch {
          closeForever();
          return false;
        }
      }),
    );
    let first: { readonly ok: true; readonly result: unknown } | { readonly ok: false } | undefined;
    try {
      first = await within(answered, deadlineAt);
    } catch {
      first = undefined;
    }
    if (first === undefined || !first.ok) {
      hold(network, id.key, "send_outcome_unknown");
      return failure(500, "send_outcome_unknown", network);
    }
    if (typeof first.result !== "string" || first.result.toLowerCase() !== hash) {
      log({ event: "send_hash_mismatch", network, key: id.key });
      hold(network, id.key, "send_hash_mismatch");
      return failure(500, "send_outcome_unknown", network);
    }
    let recorded = false;
    try {
      recorded = await within(recording, deadlineAt);
    } catch {
      recorded = false;
    }
    if (!recorded) {
      hold(network, id.key, "journal_write_failed");
      return failure(500, "journal_timeout", network);
    }
    const polls = Math.max(1, Math.ceil((deadlineAt - clock.now()) / MAINNET_RECEIPT_POLL_MS));
    for (let i = 0; i < polls && clock.now() < deadlineAt; i += 1) {
      let receipt: unknown;
      try {
        receipt = await within(io.mainnetSend!.receipt(hash), deadlineAt);
      } catch {
        receipt = undefined;
      }
      if (receipt !== null && receipt !== undefined) return await liveOutcome(id, io, receipt, deadlineAt, clock.now() - sentAt);
      // 待ちも期限を越えない（残りの時間と間隔の短い方）。
      const wait = Math.min(MAINNET_RECEIPT_POLL_MS, deadlineAt - clock.now());
      if (i + 1 < polls && wait > 0) await new Promise<void>((resolve) => timer(resolve, wait));
    }
    hold(network, id.key, "receipt_timeout");
    return failure(500, "receipt_timeout", network);
  }

  /** 送った取引の receipt を結び付けて結果を記録する（送った process の中。finalized は待たない: 後の起動が読み直して比べる）。 */
  async function liveOutcome(id: Identified, io: ChainIo, receipt: unknown, deadlineAt: number, latencyMs: number): Promise<FacilitatorResponse> {
    const network = id.network;
    const state = keys.get(id.key);
    // 帳簿は、前の結び付け（起動の復旧と、この process の前の要求）の自分の取引の載り方から始める（Codex 10 #2）。
    const ledger = new ObservationLedger(ownPlacements);
    let bound: Awaited<ReturnType<typeof bindReceipt>>;
    try {
      bound = state === undefined ? { ok: false, kind: "unbound", cause: "intent_missing" } : await bindReceipt(state.intent, receipt, io, (work) => within(work(), deadlineAt), false, latencyMs, ledger, id.signature);
    } catch {
      bound = { ok: false, kind: "unavailable", cause: "receipt_unreadable" };
    }
    // 通った載り方を共有へ戻す（同期。写しの後に別の要求が戻した載り方と合わなければ食い違い）。
    if (bound.ok && !ledger.commitTo(ownPlacements)) bound = { ok: false, kind: "inconsistent", cause: "observation_conflict" };
    // 結び付かない・食い違い・答えが無い、のどれも結果の行を書かずに保留して 500（自分の取引は送った後: 推測で解かない）。
    if (!bound.ok) {
      log({ event: "receipt_unbound", network, key: id.key, cause: bound.cause });
      hold(network, id.key, bound.cause);
      return failure(500, "submission_unresolved", network);
    }
    try {
      // 結果の行と控えも期限の内（止まった書き込みは drain が数える。予約は行が入るまで数えたまま: Codex 1b #4）。
      await within(recordOutcome(id.key, bound.record, "receipt"), deadlineAt);
    } catch (error) {
      hold(network, id.key, "journal_write_failed");
      return failure(500, error instanceof DeadlineExceeded ? "journal_timeout" : "journal_unavailable", network);
    }
    ownBound.add(id.key);
    const settled = bound.record.outcome === "settled";
    if (settled) return successReply(bound.record.transaction, network, id.authorization.from);
    return failure(500, "submission_reverted", network);
  }

  /**
   * 自分の取引の receipt の結び付け（1 つの関数。送った process・起動の復旧・記録した結果の読み直しの 3 つが使う: Codex 3 #3）:
   * 同じ 1 つの receipt で、記録した hash（署名した生の取引の hash: nonce を含む）・起動で確かめた署名者・予約の内の費用
   * （`mainnetCostRecordOf`）、block が正規（番号の block の hash が receipt と同じ）、復旧は finalized まで、そして log:
   * 成功なら asset の `AuthorizationUsed` がちょうど 1 つで、期待の authorizer と authorization の nonce、かつ期待の from・to・値の支払いの
   * log がちょうど 1 つ。失敗なら token の出来事が 1 つも無い。
   * 証拠の読み方は `evidenceOf` だけ（Codex 4）。正規の block と finalized の答えは `blockHashAnswerOf`・`quantityAnswerOf` で確かめる
   * （Codex 5）。結び付かない（`unbound`。署名者・hash・費用・まだ finalized でない・読み取りの間に列が替わった）は保留。
   * 食い違い（`inconsistent`。証拠の形・log の取引と block・出来事の数と中身・答えの形・finalized の高さで正規でない block）は、
   * 起動では起動しない（`recovery_inconsistent`）・記録した結果の読み直しでは `receipt_changed`・送った process では保留（結果の行を
   * 書かない）。答えが無い（`unavailable`）は、起動では起動しない（`recovery_unavailable`）・送った process では保留。
   */
  async function bindReceipt(
    intent: Extract<JournalRecord, { type: "submit_intent" }>,
    receipt: unknown,
    io: ChainIo,
    read: <T>(work: () => Promise<T>) => Promise<T>,
    requireFinalized: boolean,
    latencyMs: number,
    ledger: ObservationLedger,
    signature?: Hex,
  ): Promise<{ readonly ok: true; readonly record: MainnetCostRecord } | { readonly ok: false; readonly kind: "unbound" | "inconsistent" | "unavailable"; readonly cause: string }> {
    const failed = (kind: "unbound" | "inconsistent" | "unavailable", cause: string) => ({ ok: false as const, kind, cause });
    const reservation = intentReservationOf(intent);
    if (reservation === undefined || intent.txHash === undefined || mainnetSigner === undefined) return failed("unbound", "reservation_unverifiable");
    const evidence = evidenceOf(receipt, { asset: intent.asset });
    if (evidence.kind === "unavailable") return failed("unavailable", "receipt_unavailable");
    if (evidence.kind === "inconsistent") return failed("inconsistent", `evidence_${evidence.why}`);
    // この判断のほかの観測（block・取引の位置・同じ取引の receipt）と合うこと（Codex 8）。
    if (!ledger.receipt(evidence.tx)) return failed("inconsistent", "observation_conflict");
    // 実行の量と値段は費用の記録の前に確かめる（Codex 8・9）。欄が無い → 読めない、欄があって形が違う（先頭の 0 など）→ 食い違い。
    const raw = receipt as Record<string, unknown>;
    for (const field of ["gasUsed", "effectiveGasPrice", "cumulativeGasUsed", "type"] as const) {
      if (absentField(raw, field)) return failed("unavailable", `${field}_missing`);
      if (rpcQuantityOf(raw[field]) === undefined) return failed("inconsistent", `${field}_shape`);
    }
    const gasUsed = rpcQuantityOf(raw["gasUsed"])!;
    const effectiveGasPrice = rpcQuantityOf(raw["effectiveGasPrice"])!;
    // 取引の型は署名した型（EIP-1559 = 2）、block の中のこの取引までの累計はこの取引の gas の量以上（Codex 12）。
    if (rpcQuantityOf(raw["type"]) !== EIP1559_TX_TYPE) return failed("inconsistent", "tx_type");
    const cumulativeGasUsed = rpcQuantityOf(raw["cumulativeGasUsed"])!;
    if (cumulativeGasUsed < gasUsed) return failed("inconsistent", "cumulative_gas_below_gas_used");
    // block の最初の取引（位置 0）は前に取引が無いので、累計 = この取引の gas の量（Codex 13）。
    if (evidence.tx.transactionIndex === 0n && cumulativeGasUsed !== gasUsed) return failed("inconsistent", "cumulative_gas_at_first_tx");
    // あり得ない量: 署名した calldata の intrinsic gas（`intrinsicGasFloorOf`。送った process は署名からちょうど、起動の復旧は下限）未満・
    // 署名した gas の上限を超える（Codex 9・10 #5）。
    // 意図の行に記録した値（送る前に署名した calldata から: Codex 11）があればそれがちょうどの下限（起動の復旧も）。
    const floor = intent.intrinsicGas !== undefined ? BigInt(intent.intrinsicGas) : intrinsicGasFloorOf(intent, signature);
    if (floor === undefined || gasUsed < floor || gasUsed > reservation.gasLimit) return failed("inconsistent", "execution_quantity");
    // あり得ない値段: 署名した優先分未満・署名した上限を超える（EIP-1559: 実効の値段 = min(上限, base fee + 優先分)。Codex 9）。
    // ここでは範囲だけ。実効の値段 = min(上限, base fee + 優先分) の等しさは、同じ block の自分の取引の base fee の区間（`ownFee`）と、
    // 正規の block の答えに base fee があればその値（`blockAgreementOf` の `ownBaseFee`: Codex 12）で確かめる。答えに無ければ区間だけ（限界）。
    if (effectiveGasPrice < reservation.maxPriorityFeePerGas || effectiveGasPrice > reservation.maxFeePerGas) return failed("inconsistent", "execution_price");
    const cost = mainnetCostRecordOf({ receipt, expected: { network: intent.network, hash: intent.txHash, signer: mainnetSigner, reservation }, latencyMs });
    if (!cost.ok) return failed("unbound", cost.cause);
    // 自分の取引は署名者の nonce の順に載る（Codex 9）。記録した hash（nonce を含む）と署名者を費用の記録が確かめた後に帳簿へ。
    if (intent.txNonce !== undefined && !ledger.ownTx(BigInt(intent.txNonce), evidence.tx)) return failed("inconsistent", "own_nonce_order");
    // 同じ block の自分の取引の実効の値段は、1 つの base fee で説明できること（Codex 10 #5。署名した値段の欄の取引どうし）。
    if (!ledger.ownFee(evidence.tx.blockHash, reservation, effectiveGasPrice)) return failed("inconsistent", "execution_price_block");
    // 出来事の数と中身: 成功 = この authorization の実行ちょうど 1 つ（ほかの token の log なし）、失敗 = token の log 0。ほかは食い違い。
    const events = executionEventsOf(evidence.events, intent);
    if (evidence.tx.status === "success" ? events !== "exact" : events !== "none") return failed("inconsistent", "execution_events");
    // 取引の宛先は token の contract（Codex 7。送った取引の宛先。署名者・hash・費用は `mainnetCostRecordOf` が比べ済み。取引の nonce は
    // receipt に無く、記録した hash（nonce を含む署名した取引の hash）が結ぶ）。
    if (evidence.tx.to !== intent.asset.toLowerCase()) return failed("inconsistent", "tx_to");
    const blocks = await blockAgreementOf(io.mainnetSend!, read, evidence.tx, intent, requireFinalized ? "finalized" : "canonical", ledger, cumulativeGasUsed);
    if (blocks.kind !== "ok") return failed(blocks.kind, blocks.cause);
    if (!blocks.final) return { ok: true, record: cost.record };
    // finalized を確かめた後にもう一度、その高さの正規の block が receipt の block であること（2 つの読み取りが同じ列を見たこと: Codex 1b #3）。
    // 同じ番号の 2 つ目の観測なので帳簿が全ての欄を比べる（違えば食い違い: Codex 8。以前は hash の違いを「結び付かない」としていた）。
    const after = blockAnswerOf(await read(() => io.mainnetSend!.blockAt(evidence.tx.blockNumber)));
    if (after.kind !== "ok") return failed(after.kind, "canonical_block_answer");
    if (!ledger.block(after.value)) return failed("inconsistent", "observation_conflict");
    if (after.value.hash !== evidence.tx.blockHash) return failed("unbound", "block_not_canonical");
    return { ok: true, record: cost.record };
  }

  /**
   * 自分の取引の receipt の block と、正規の block・finalized の block の一致（Codex 7。別の取引の実行は確かめない: Codex 9 の後の決定）。
   * - 番号の正規の block（`blockAnswerOf`）: 番号が receipt の高さと違う → 食い違い。hash が receipt と同じで取引が成功なら、その時刻が
   *   authorization の範囲の内（`validAfter < 時刻 < validBefore`。外 → 食い違い）。
   * - `"canonical"`（送った process）: 正規の block が receipt の block → `ok`（final でない）、違う → 結び付かない。
   * - `"finalized"`（起動の復旧・記録の読み直し）: finalized の block（`blockAnswerOf`）が receipt より低い → 結び付かない。finalized の後は:
   *   正規の block が receipt と違う、finalized が同じ高さで hash が違う、finalized がその次の高さで親の hash が receipt の block と違う →
   *   食い違い（Codex 4・6・7）。それより高ければ、番号の正規の block（上で比べた）が受ける。
   * 答えが無い → 読めない、形が違う → 食い違い。
   */
  async function blockAgreementOf(
    send: MainnetEvidenceIo,
    read: <T>(work: () => Promise<T>) => Promise<T>,
    tx: EvidenceTx,
    window: { readonly validAfter: string | bigint; readonly validBefore: string | bigint },
    mode: "canonical" | "finalized",
    ledger: ObservationLedger,
    cumulativeGasUsed: bigint,
  ): Promise<{ readonly kind: "ok"; readonly final: boolean } | { readonly kind: "unbound" | "inconsistent" | "unavailable"; readonly cause: string }> {
    const canonical = blockAnswerOf(await read(() => send.blockAt(tx.blockNumber)));
    if (canonical.kind !== "ok") return { kind: canonical.kind, cause: "canonical_block_answer" };
    if (canonical.value.number !== tx.blockNumber) return { kind: "inconsistent", cause: "canonical_block_number" };
    // block の観測は使う前に帳簿へ（同じ番号・hash の前の観測と全ての欄が同じこと: Codex 8）。
    if (!ledger.block(canonical.value)) return { kind: "inconsistent", cause: "observation_conflict" };
    const canonicalNow = canonical.value.hash === tx.blockHash;
    // 自分の receipt の block は要求をまたいで覚え、前の自分の block との続きを比べる（Codex 11）。
    if (canonicalNow && !ledger.ownBlock(canonical.value)) return { kind: "inconsistent", cause: "observation_conflict" };
    // 正規の block の答えにある欄と receipt（Codex 12。無い欄は比べない: 限界）:
    // - 取引の一覧: receipt の位置の取引がこの取引（block に載っていること）。
    // - gas の量: receipt の累計以上（累計 > block の gas の量 → 食い違い）。
    // - base fee: 実効の値段 = min(上限, base fee + 優先分)。その block の自分の取引の base fee の区間をこの値に縮める（`ownBaseFee`）。
    if (canonicalNow) {
      const block = canonical.value;
      if (block.transactions !== undefined && block.transactions[Number(tx.transactionIndex)] !== tx.hash) return { kind: "inconsistent", cause: "block_membership" };
      if (block.gasUsed !== undefined && cumulativeGasUsed > block.gasUsed) return { kind: "inconsistent", cause: "cumulative_gas_above_block" };
      if (block.baseFeePerGas !== undefined && !ledger.ownBaseFee(tx.blockHash, block.baseFeePerGas)) return { kind: "inconsistent", cause: "execution_price_base_fee" };
    }
    // 範囲は成功した実行だけ（失敗の取引は範囲の外でもよい: 期限の後に載れば token の contract が断る）。
    if (canonicalNow && tx.status === "success" && !withinAuthorizationWindow(canonical.value.timestamp, { validAfter: BigInt(window.validAfter), validBefore: BigInt(window.validBefore) })) {
      return { kind: "inconsistent", cause: "outside_authorization_window" };
    }
    if (mode === "canonical") return canonicalNow ? { kind: "ok", final: false } : { kind: "unbound", cause: "block_not_canonical" };
    const finalized = blockAnswerOf(await read(() => send.finalizedBlock()));
    if (finalized.kind !== "ok") return { kind: finalized.kind, cause: "finalized_answer" };
    if (!ledger.block(finalized.value)) return { kind: "inconsistent", cause: "observation_conflict" };
    const at = finalized.value;
    if (at.number < tx.blockNumber) return { kind: "unbound", cause: "receipt_not_finalized" };
    if (!canonicalNow) return { kind: "inconsistent", cause: "block_not_canonical_at_finalized" };
    if (at.number === tx.blockNumber && at.hash !== tx.blockHash) return { kind: "inconsistent", cause: "finalized_block_differs" };
    if (at.number === tx.blockNumber + 1n && at.parentHash !== tx.blockHash) return { kind: "inconsistent", cause: "finalized_parent_differs" };
    return { kind: "ok", final: true };
  }

  /** 結び付けた結果の行（記録した hash・block・成分つきの実費）を書き、費用の記録を log に出す。 */
  async function recordOutcome(key: string, record: MainnetCostRecord, via: "receipt" | "startup"): Promise<void> {
    await append({
      type: record.outcome,
      key,
      hash: record.transaction,
      blockNumber: record.blockNumber,
      blockHash: record.blockHash,
      via,
      gasUsedWei: record.totalWei,
      executionWei: record.executionWei,
      l1FeeWei: record.l1FeeWei,
      gasUsed: record.gasUsed,
      effectiveGasPriceWei: record.effectiveGasPriceWei,
      at: clock.now(),
    } as JournalRecord);
    log({ event: "cost", network: record.network, key, record });
  }

  function answerFromState(id: Identified, state: KeyState): FacilitatorResponse | undefined {
    switch (state.status) {
      case "settled":
        if (state.intent.fingerprint !== id.fingerprint) return failure(500, "fingerprint_conflict", id.network);
        // mainnet の形: 自分の結び付けた receipt の無い確定の行では 200 にしない（Codex 10 #1。自分でない実行と同じ扱い）。
        if (frame !== undefined && !ownBound.has(id.key)) return usedUnmatched(id);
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
      const binding = checkBinding(id, table, allowlistOf(id.network), undefined, 0, maxAmount, true);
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
    const binding = checkBinding(id, table, allowlistOf(id.network), clock.now(), deadlines.validBeforeMarginMs, maxAmount, frame !== undefined);
    if (!binding.ok) return { status: 400, body: { isValid: false, invalidReason: binding.reason } };
    // mainnet の形の枠: 準備ができていなければ 503（Router は「決済を始めない」と読む。records §5.1 の 4 行目）。条件の検査の後。
    if (frame !== undefined && !(await frameReady(receivedAt + deadlines.facilitatorMs))) return { status: 503, body: { isValid: false, invalidReason: "facilitator_not_ready" } };
    // Base だけ: settle できる見込みが無ければ、支払いの前に断る（設計 §2.3）。
    if (isLegacyGuarded(id.network) && !(await isReady(id.network))) {
      return { status: 200, body: { isValid: false, invalidReason: "facilitator_not_ready", payer: id.authorization.from } };
    }
    try {
      const raw = await within(chainOf(id.network).verify(id.paymentPayload, id.requirements), receivedAt + deadlines.facilitatorMs);
      // testnet は P-T9c の前のまま（答えを確かめずに使う: Codex 10 should-fix 2）。mainnet の形は欄を読む前に確かめ、答えが無い・
      // 形が違う → 読めない時と同じ 502（Codex 6）。
      let result: VerifyResult = raw;
      if (frame !== undefined) {
        const answer = verifyResultAnswerOf(raw, id.authorization.from);
        const unusable = answer.kind !== "ok";
        if (unusable) return { status: 502, body: { isValid: false, invalidReason: "verify_unavailable" } };
        result = (answer as Extract<typeof answer, { readonly value: unknown }>).value;
      }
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
    for (const network of enabled) if (isLegacyGuarded(network)) networks[network] = { ready: await isReady(network) };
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
    await holdWritesSettled(deadlineAt);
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
      if (marked !== undefined) {
        // 印と控え（P-T9c）: chain を読む前に、切り詰め・巻き戻し・別の配置の journal を断る。journal が控えより長ければ控えを進める。
        let copy: unknown;
        try {
          copy = await within(marked.copy.read(), clock.now() + 60_000);
        } catch {
          throw new StartupError("journal_copy_unavailable");
        }
        const state = checkMainnetMarkAndCopy(records, markExpectedOf(), copy);
        if (records.length > 0) copyDigest = mainnetDigestsOf(records)[records.length - 1];
        if (state === "ahead") {
          try {
            await syncCopy({ v: 1, deploymentId: marked.deploymentId, seq: records.length - 1, digest: copyDigest! }, clock.now() + 60_000);
          } catch {
            throw new StartupError("journal_copy_unavailable");
          }
        }
      } else if (records.length > 0 && mainnetMarkOf(records[0]) !== undefined) {
        // 印のある journal を、控えを持たない核では使わない（控えの外の行を書かない）。
        throw new StartupError("journal_copy_missing");
      }
    }
    for (const record of records) {
      // mainnet の形の保留の行: 記録した範囲は、そこまでの再生の範囲と同じであること（書き換えた範囲を受けない）。
      if (frame !== undefined && record.type === "gas_cap_raise" && record.observedBalanceWei !== undefined) {
        // 送っていない鍵を名指しした行は、書いた時と同じ 1 つの規則（その鍵を範囲に入れない）で比べる。
        if (record.unsentKey !== undefined) unsentKeys.add(record.unsentKey);
        const range = expectedRangeOf(record.network);
        if (record.unsentKey !== undefined) unsentKeys.delete(record.unsentKey);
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
        // 印（P-T9c）: 控えのある核は、最初の行に配置の id・token・方針を足す（chain は network、署名者は signer）。
        const mark = marked === undefined ? {} : { deploymentId: marked.deploymentId, asset: markExpectedOf().asset, policy: markExpectedOf().policy };
        await append({ type: "gas_cap_init", network, capWei: initialCapOf(network).toString(), fundedWei: baseline.toString(), signer: actualSigner, ...mark, at: clock.now() });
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
        await holdWritesSettled(clock.now() + 60_000);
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
      // 送る口の意図（P-T9c）は、下の守られた復旧（`recoverAtStart`）が決める。
      if (frame !== undefined && marked !== undefined && io.mainnetSend !== undefined && isSentIntent(state.intent)) continue;
      if (frame !== undefined || io.chainCheck !== undefined) {
        hold(network, key, "unresolved_at_startup");
        continue;
      }
      const resolved = await resolveUnresolved(key, state, io, clock.now() + 60_000, false).catch(() => false);
      if (!resolved) hold(network, key, "unresolved_at_startup");
    }
    if (frame !== undefined && marked !== undefined && chainOf(frame.network).mainnetSend !== undefined) await recoverAtStart(frame.network);
    // 値は wei だけ（鍵・token は出さない）。
    for (const network of enabled) log({ event: "gas_budget", network, capWei: (effectiveCap(network) ?? 0n).toString(), spentWei: (spent.get(network) ?? 0n).toString() });
    log({ event: "started", held: [...held.keys()] });
    for (const network of chainState.keys()) checkChain(network);
  }

  /** 印の期待（配置の id・chain・token・方針）。 */
  function markExpectedOf(): Omit<MainnetMark, "signer"> {
    // 資産は組のもの（印を作る時と確かめる時で同じ 1 つの値。本番の組は `STAGE_A_APPROVED.usdc.asset`）。
    return { deploymentId: marked!.deploymentId, network: frame!.network, asset: known.frame.asset.toLowerCase(), policy: mainnetPolicyDigestOf() };
  }

  /**
   * 起動の復旧（タスク P-T9c。設計 §5.2「復旧」）。chain の読み取りが 1 つでも読めなければ起動しない（`recovery_unavailable`）。送らない。
   * 1. 記録した結果の行ごとに receipt を読み直し、記録と比べる（`mainnetCostChangeOf`。載り直し・置き換え・費用の変化）。block も正規であること。
   *    違えば起動しない（`receipt_changed`。推測で書き換えない）。
   * 2. 未解決の意図ごとに、自分の取引の結果と買い手の支払いの結果を別々に決める:
   *    - receipt が無い: 署名者の nonce がその取引の nonce を越えていれば（自分の receipt の無い取引が載った）起動しない（`signer_nonce_unexplained`）。
   *      越えていなければ未解決のまま（予約を数え、network を保留。期限は解かない）。
   *    - receipt がある: 結び付け（`bindReceipt`。finalized まで）を通れば結果の行（自分の費用）。通らなければ未解決のまま（原因を log）。
   *      買い手の支払い（authorization が使われたか）は別に読み、log に出す（他で先に使われ、自分の取引が失敗した時もそう読める）。
   * 3. 未解決が無ければ、chain の nonce（`latest`・`pending`）= journal の次の nonce（違えば起動しない）。
   */
  async function recoverAtStart(network: string): Promise<void> {
    const io = chainOf(network);
    const send = io.mainnetSend!;
    const deadline = clock.now() + 60_000;
    const read = async <T>(work: () => Promise<T>): Promise<T> => {
      try {
        return await within(Promise.resolve().then(work), deadline);
      } catch (error) {
        // 確かめた答えの食い違い（`ReaderAnswerError` の inconsistent: 形の違う答え）→ 食い違い。ほか（無い答え・拒まれた読み取り・期限）→ 読めない。
        throw new StartupError(isInconsistentAnswer(error) ? "recovery_inconsistent" : "recovery_unavailable");
      }
    };
    /** 確かめた答え（Codex 5）: 無い → 起動しない（読めない）、形が違う → 起動しない（食い違い）。 */
    const take = <T>(answer: ReaderAnswer<T>): T => {
      if (answer.kind === "ok") return answer.value;
      throw new StartupError(answer.kind === "unavailable" ? "recovery_unavailable" : "recovery_inconsistent");
    };
    const nonceNow = async (): Promise<{ readonly latest: bigint; readonly pending: bigint }> => take(signerNonceAnswerOf(await read(() => send.signerNonce())));
    // この復旧（1 回の判断）の観測の帳簿: block・receipt の読み取りは全てここを通る（Codex 8）。
    const ledger = new ObservationLedger(ownPlacements);
    // 載ったと証明した自分の取引の nonce の最大（記録した結果の読み直しと、この起動で結び付けた取引。Codex 8: nonce はこれを説明する）。
    let provenNonce: bigint | undefined;
    const proven = (intent: Extract<JournalRecord, { type: "submit_intent" }>): void => {
      const txNonce = BigInt(intent.txNonce as string);
      if (provenNonce === undefined || txNonce > provenNonce) provenNonce = txNonce;
    };
    /**
     * 買い手の側（自分の取引と別に決める。Codex 1b #2・2 #4・2 (b)）。読めなければ起動しない（`recovery_unavailable`）。
     * 証拠が食い違えば（自分の成功の receipt にあるのに未使用と読める）起動しない（`recovery_inconsistent`。結果の行は書かない）。
     * 決まる（`buyerFinal: true`）のは、自分の finalized の receipt にある（自分が実行した）時だけ。自分でない取引に使われた →
     * `used_elsewhere_unverified`（`buyerFinal` なし。別の取引の実行は確かめず、final と読まない: Codex 9 の後の決定）。未使用 → 期限を
     * finalized の block で確かめる口が無い（読めるのは latest の状態だけ）ので未決（厳しい読み）。
     */
    const buyerSideOf = async (
      intent: Extract<JournalRecord, { type: "submit_intent" }>,
      own: { readonly receipt: unknown; readonly outcome: "settled" | "reverted" } | undefined,
    ): Promise<{ readonly buyer: string; readonly buyerFinal?: boolean }> => {
      // 答えは mainnet の形の読み取りの口（`strictReaderOf`）が真偽として確かめ済み（無い → 読めない、形が違う → 食い違い）。
      const used = await read(() => io.reader.authorizationState(intent.asset as Hex, intent.from as Hex, intent.nonce as Hex));
      // 自分の receipt は `bindReceipt` を通った後だけ渡る（成功 ⇔ この authorization の実行ちょうど 1 つ、失敗 ⇔ token の出来事 0、は
      // 結び付けが `evidenceOf` で確かめ済み。ここで receipt を読み直さない）。
      const ownLog = own !== undefined && own.outcome === "settled";
      if (ownLog && !used) throw new StartupError("recovery_inconsistent");
      if (ownLog) return { buyer: "paid_by_own_tx", buyerFinal: true };
      if (!used) return { buyer: "unused", buyerFinal: false };
      // 自分の取引でない実行は決して final と読まない（Codex 9 の後の決定）: 確かめずに報告だけ（`buyerFinal` は付けない）。
      // receipt の無い自分の意図は保留のまま（予約を数え、解くのは運用者）。
      return { buyer: "used_elsewhere_unverified" };
    };
    const intents = new Map<string, Extract<JournalRecord, { type: "submit_intent" }>>();
    for (const record of frameRecords) {
      if (record.type === "submit_intent") intents.set(record.key, record);
      if ((record.type === "settled" || record.type === "reverted") && intents.get(record.key)?.txHash !== undefined) {
        const intent = intents.get(record.key)!;
        const recorded = recordedCostOf(record, intent, network);
        const reservation = intentReservationOf(intent);
        if (recorded === undefined || reservation === undefined) throw new StartupError("receipt_changed");
        const receipt = await read(() => send.receipt(record.hash as Hex));
        // 記録した結果の読み直しも同じ結び付け（`bindReceipt`: Codex 3 #3）。結び付かない・記録と違う → 起動しない。
        const again = receipt === null || receipt === undefined ? undefined : await bindReceipt(intent, receipt, io, read, false, recorded.latencyMs, ledger);
        // 答えが無い（正規の block）→ 読めない（変わったとは読まない。Codex 5）。
        if (again !== undefined && !again.ok && again.kind === "unavailable") throw new StartupError("recovery_unavailable");
        // 記録した receipt が今は見えない（次の観測で戻り得る: P-T11）は `receipt_missing`。見えて記録と違う → `receipt_changed`。どちらも起動しない。
        if (again === undefined) throw new StartupError("receipt_missing");
        // 費用の証拠が欠けた・読めない形（L1 の欄が無い・数でない・数量の形の違い）は、次の観測で揃い得る（P-T11: 一時の `receipt_incomplete`）。
        // 読めて記録と違う値だけが `receipt_changed`。
        if (!again.ok && ((again.kind === "unbound" && (again.cause === "l1_fee_missing" || again.cause === "receipt_shape_unverifiable")) || (again.kind === "inconsistent" && again.cause.endsWith("_shape")))) {
          throw new StartupError("receipt_incomplete");
        }
        if (!again.ok || again.record.outcome !== record.type) throw new StartupError("receipt_changed");
        if (mainnetCostChangeOf(recorded, receipt, { network, hash: intent.txHash!, signer: mainnetSigner!, reservation }) !== undefined) throw new StartupError("receipt_changed");
        proven(intent);
        ownBound.add(record.key);
        // 自分の取引が失敗した鍵の買い手の側は、結果の行の後も決まらないことがある（別の取引の実行・期限切れ）: 行は増やさず、
        // 起動のたびに読み直して報告する（Codex 2 (b)。決まった後も、行が無いので毎回読む）。
        if (record.type === "reverted") {
          const side = await buyerSideOf(intent, { receipt, outcome: "reverted" });
          log({ event: "buyer_recheck", network, key: record.key, ...side });
        }
      }
    }
    // receipt の無い未解決を保留にした時の nonce の上限（最初に読んだ時に説明できた範囲。最後の確かめで越えれば断る: Codex 2 (a)）。
    let heldNonceCeiling: bigint | undefined;
    const journalNextNonce = mainnetNextTxNonceOf(frameRecords);
    // 決めてから書く（Codex 7）: 全ての意図の結果・買い手の側・署名者の nonce の確かめを先に決め、全て通った後にだけ結果の行を順に書く
    // （どれかで断れば行は 0）。
    const plan: Array<{ readonly key: string; readonly record: MainnetCostRecord; readonly side: Awaited<ReturnType<typeof buyerSideOf>> }> = [];
    for (const [key, state] of keys) {
      if (state.status !== "unresolved" || state.intent.network !== network || !isSentIntent(state.intent)) continue;
      const intent = state.intent;
      const answer = await read(() => send.receipt(intent.txHash as Hex));
      // receipt の取引が自分の取引か（Codex 3 (b)）: 自分の署名者の別の hash → 自分の nonce を記録の無い取引が使った（起動しない）。
      // 別の署名者 → 自分の取引の receipt は無いのと同じ（nonce の進みを説明しない）。証拠の形・log の食い違い → 起動しない（Codex 4）。
      const identity = receiptIdentityOf(answer, intent.txHash as string, mainnetSigner, intent.asset);
      if (identity === "inconsistent") throw new StartupError("recovery_inconsistent");
      if (identity === "own_signer_other_tx") throw new StartupError("signer_nonce_unexplained");
      const receipt = identity === "ours" ? answer : undefined;
      if (receipt === undefined) {
        const txNonce = BigInt(intent.txNonce);
        // 最初の観測も latest ≤ pending ≤ この取引の nonce（Codex 10 should-fix 1。最後の確かめと同じ範囲）。
        const first = await nonceNow();
        // journal が説明できる上限（次の nonce）を越えた進みと pending < latest は、receipt が無くても確かめた食い違い（最後の確かめと同じ恒久の理由）。
        if (first.latest > journalNextNonce || first.pending > journalNextNonce) throw new StartupError("signer_nonce_unexplained");
        // 上限の内の pending < latest は遅れた provider の観測（2 つの読み取りは別々: P-T11）→ 一時の `signer_nonce_lagging`。起動しないことは同じ。
        if (first.pending < first.latest) throw new StartupError("signer_nonce_lagging");
        // その内側で、receipt の無い取引の nonce の進み（次の観測で receipt が見えれば変わり得る: P-T11）は `signer_nonce_unreceipted`。起動しないことは同じ。
        if (first.latest > txNonce || first.pending > txNonce || first.pending < first.latest) throw new StartupError("signer_nonce_unreceipted");
        if (heldNonceCeiling === undefined || txNonce < heldNonceCeiling) heldNonceCeiling = txNonce;
        // 自分の receipt が無くても、買い手の側は別に読んで報告する（予約は保留のまま。Codex 3 (a)）。
        const side = await buyerSideOf(intent, undefined);
        log({ event: "buyer_status", network, key, ...side });
        hold(network, key, "unresolved_at_startup");
        continue;
      }
      const bound = await bindReceipt(intent, receipt, io, read, true, 0, ledger);
      // 証拠の食い違い（出来事の数・finalized の高さで正規でない block など）→ 起動しない、結果の行なし（Codex 4。保留とは読まない）。
      // 答えが無い（正規の block・finalized）→ 起動しない（`recovery_unavailable`。Codex 5）。
      if (!bound.ok && bound.kind === "inconsistent") throw new StartupError("recovery_inconsistent");
      if (!bound.ok && bound.kind === "unavailable") throw new StartupError("recovery_unavailable");
      if (!bound.ok) {
        log({ event: "receipt_unbound", network, key, cause: bound.cause });
        hold(network, key, bound.cause);
        continue;
      }
      // 買い手の側は結果の行の前に決める（食い違い・読めない → 起動しない。結果の行も書かない）。
      const side = await buyerSideOf(intent, { receipt, outcome: bound.record.outcome });
      plan.push({ key, record: bound.record, side });
      proven(intent);
    }
    // 署名者の nonce（保留があっても: Codex 1b (c)）: chain の `latest`・`pending` は journal の次の nonce を越えない（越えれば、自分の記録の
    // 無い取引がある）。保留が無ければ、ちょうど次の nonce。receipt の無い未解決を保留にした後に `latest` がその nonce を越えた
    // （最初に読んだ時には無かった進み）も断る（Codex 2 (a)）。結果の行の前に確かめる（Codex 7: 結果の行は nonce の進みを変えない）。
    const now = await nonceNow();
    const next = mainnetNextTxNonceOf(frameRecords);
    if (now.latest > next || now.pending > next) throw new StartupError("signer_nonce_unexplained");
    // latest ≤ pending ≤ 保留の上限（Codex 9 (a): pending も上限の内。上限を越える pending は、receipt の無い保留の取引より後の
    // 説明のつかない取引がある、または保留の取引がまだ待ち行列にある。どちらも運用者が解く）。
    // 上限（次の nonce）の内の pending < latest は遅れた provider の観測（P-T11: 一時の `signer_nonce_lagging`）。
    if (now.pending < now.latest) throw new StartupError("signer_nonce_lagging");
    // receipt の無い保留の取引の上限を越えた進み（P-T11: `signer_nonce_unreceipted`）。
    if (heldNonceCeiling !== undefined && (now.latest > heldNonceCeiling || now.pending > heldNonceCeiling)) throw new StartupError("signer_nonce_unreceipted");
    // 載ったと証明した自分の取引は、保留の有無に関わらず chain の nonce が越えていること（Codex 8: 保留は上限までの幅を許すだけ）。
    if (provenNonce !== undefined && (now.latest <= provenNonce || now.pending <= provenNonce)) throw new StartupError("signer_nonce_unexplained");
    if (!isHeld(network) && (now.latest !== next || now.pending !== next)) throw new StartupError("signer_nonce_unexplained");
    // 全て決まった: 結果の行を順に書く（1 行ずつ fsync と控え。`append` の検査を通る）。
    // 自分の取引の載り方（記録した結果と、この起動で結び付けた取引）を共有へ（以後の送った process の結び付けが比べる: Codex 10 #2）。
    if (!ledger.commitTo(ownPlacements)) throw new StartupError("recovery_inconsistent");
    for (const step of plan) {
      await recordOutcome(step.key, step.record, "startup");
      ownBound.add(step.key);
      log({ event: "recovered", network, key: step.key, own: step.record.outcome, ...step.side });
    }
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
  const optional = init ? MAINNET_MARK_FIELDS : ["addFundedWei", "lossWei", "observedBalanceWei", "expectedLowWei", "expectedHighWei", "unsentKey"];
  // 保留の行の送っていない意図の鍵（P-T9c）: 見た残高と一緒の時だけ、空でない文字列。
  if (!init && own.includes("unsentKey") && (typeof value["unsentKey"] !== "string" || value["unsentKey"] === "" || !own.includes("observedBalanceWei"))) {
    throw new Error(`journal line ${lineNo}: malformed gas_cap_raise`);
  }
  if (!required.every((k) => own.includes(k)) || !own.every((k) => required.includes(k) || optional.includes(k))) throw new Error(`journal line ${lineNo}: malformed ${String(value["type"])}`);
  // 印の欄（P-T9c）は 3 つ揃って、形どおり（揃わない・形の違う印は、印の照合を待たずに読まない）。
  if (init && MAINNET_MARK_FIELDS.some((k) => own.includes(k)) && mainnetMarkOf(value) === undefined) throw new Error(`journal line ${lineNo}: malformed journal mark`);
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

/** journal のファイルの書き口が使う、開いたファイルの操作（`FileHandle` の一部。試験は差し替える）。 */
export interface JournalFileHandle {
  write(buffer: Uint8Array, offset: number, length: number): Promise<{ readonly bytesWritten: number }>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

/**
 * 開いたファイルの journal の書き口。`write` は全てのバイトを書き終えるまで繰り返す（短い書き込みを残して返らない）。
 * 1 回で 1 バイトも進まなければ失敗にする（同じ行を書き続けない）。失敗は journal の失敗（mainnet の形では `createFileJournal` が以後の
 * 追記を全て断る）。繰り返しは testnet にも掛かる（意図した変更: P-T9c の前は短い書き込みの残りを黙って失っていた。Codex 12）。
 */
export function journalFileOf(handle: JournalFileHandle): JournalFile {
  return {
    write: async (text) => {
      const bytes = Buffer.from(text, "utf8");
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset);
        if (!Number.isInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > bytes.length - offset) throw new Error("journal write made no progress");
        offset += bytesWritten;
      }
    },
    sync: () => handle.sync(),
    close: () => handle.close(),
  };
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
    return journalFileOf(handle);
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
  let broken = false;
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
      const text = fs.readText(target) ?? "";
      // 行の区切り（Codex 3 #2）: 空でないファイルは改行で終わること。終わっていなければ最後の行は途中（追記がその行に続き、壊れた行の
      // 後に書き足すことになる）なので、開かない（追記 0・起動しない）。読めない行も下の `parseJournalLine` が断る。
      // mainnet の形だけ（testnet は P-T9c の前のまま: Codex 10 should-fix 2）。
      if (mode.mainnetNetwork !== undefined && text !== "" && !text.endsWith("\n")) throw new Error("journal is not newline-terminated");
      const records = text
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
        // 一度でも書き込みか fsync が失敗したら、以後の追記を全て断る（部分の行の後に行を書き足さない。次の起動の読み取りが壊れた行で止まる）。
        if (broken) throw new Error("journal is broken");
        try {
          await handle.write(`${JSON.stringify(record)}\n`);
          await handle.sync();
        } catch (error) {
          // mainnet の形だけ（testnet は P-T9c の前のまま、次の追記は書く: Codex 11 should-fix）。
          if (mode.mainnetNetwork !== undefined) broken = true;
          throw error;
        }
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
