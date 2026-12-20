/**
 * 試験の入口の中身（タスク P-T14b の b4）。env から設定を組み、起動の順（`startup.ts`）を通し、承認された枝で Router の子と本物の facilitator を
 * 立て、その前に**門**（`gate.ts`）を置く。買い手が届くのは門だけ（後ろの入口は、別の loopback の port）。
 *
 * **2 つの道**（レビュー 1 回目の後。両方が通る中身 `runEntry` は export しない）:
 * - **本物の道** `runRealLiveEntry()`: 引数なし。このプロセスの env と実行ファイルの名前、**リポジトリの承認の記録だけ**、本物の鍵のファイル
 *   （`key-file.ts`）、本物の子の実行ファイル、本物の起動（`composeRealLiveHost`: それ自身も承認の記録を確かめる）。差し替えられる所は無い。
 *   今は必ず (2) で止まる（記録が「未承認」）。
 * - **合成の道** `runSyntheticLiveEntry(input)`: 差し込んだ承認の記録を受けるが、**鍵を読む口が無い**（鍵は種から求める: `synthetic.ts`）。
 *   子の起動の代わり（試験）を受けられるが、その代わりに鍵は渡らない。手元の通し（`tests/fixtures/mainnet-live-demo/`）と試験が使う。
 *
 *   合成の道が保証することと、信頼に依ること（渡す `compose` と `tests/fixtures/` の実行ファイルは、試験のコードそのもの）は、
 *   `synthetic.ts` の注記のとおり。実行ファイルの名前は `tests/fixtures/` の下だけ、transport の差し替えは必須で loopback だけ。
 *
 * **gas の上限の 1 本目の線**（レビュー 3 回目の後）: 「実際の支出は、承認した上限を越えられない。gas の署名者が、上限より多くを持たないから」。
 * - 届け出た最初の入金が範囲の上限を越えれば、鍵を読む前に拒む（`startup.ts` の (3)）。
 * - 鍵を読んだ後・子を起動する前に、**gas の署名者の残高を、送信用の RPC から読む**。`残高 + これまでに記録した gas の支出` が範囲の上限を
 *   越えれば拒む。読めない残高は 0 として扱わず、拒む。入口が自分で接続するのは、この 1 回の読み取りだけ（`eth_getBalance`）。
 * - 2 本目の線: 試みごとの予約（最悪の場合の全部の額）と、実費が予約を越えた時に記録が止まること（`attempt.ts`・`ledger.ts`）。
 * - 限界: 残高を見るのは起動の時だけ。起動の後に足された入金は見えない（次の起動で見える）。読むのは送信用の RPC の答えで、その RPC が
 *   偽の残高を返せば、この線は働かない（2 本目の線は残る）。
 *
 * - **起動の印**: 数の記録を開くたびに新しい乱数ができる（`ledger.sessionNonce`）。入口は、それを子へ足す env にだけ置く（入口の env に
 *   その名前があれば拒む）。子の許しは、lock・親の pid・印の 3 つがそろった時だけ通る（`permit.ts`）。
 * - **未決の予約がある間は、照らし合わせだけの起動**（`mode: "reconcile"`）: 鍵を読まない・子を立てない・門を立てない。
 * - **知らせる origin**（https で loopback でない）と **listen する先**（loopback だけ）は別の値として扱う。
 */
import { readFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";

import { createHttpsJsonRpcTransport } from "../../src/adapters/chain/https-json-rpc.js";
import type { DynamicTransportHooks } from "../../src/main.js";
import { createGuardedTransport } from "../../src/net/guarded-fetch.js";
import { MAINNET_L1_FEE_RESERVE_MAX_WEI } from "../../tools/evm-facilitator.js";
import { MAINNET_PUBLIC_HOST_ENV } from "../../tools/remote-mcp.js";
import { baseSepoliaShapeConstantsOf, mainnetShapeHostOptionsOf } from "../fixtures/mainnet-shape-host.js";
import { LIVE_APPROVAL_RECORD } from "./approval-record.js";
import { liveAttemptsOf, type LiveAttempts } from "./attempt.js";
import { composeRealLiveHost, composeSyntheticLiveHost, type LiveHostComposeInput, type LiveHostStarted } from "./compose.js";
import { LIVE_CHILD_ENV_NAMES, LIVE_ENTRY_SCRIPT, LIVE_ENV, LIVE_FACILITATOR_CHILD_SCRIPT, LIVE_ROUTER_CHILD_SCRIPT, portOf } from "./env.js";
import { startLiveGate, type LiveGate } from "./gate.js";
import { readLiveKeyFile } from "./key-file.js";
import { initCountLedger, inspectCountLedger, LedgerRefusal, openCountLedger } from "./ledger.js";
import { ensurePermitDir } from "./permit.js";
import { recoveryClassOfStop } from "./reconcile.js";
import { LiveRefusal } from "./refusal.js";
import { retirementFileOf, retirementSignalOf } from "./retirement.js";
import { runLiveStartup, type LiveConfig, type LiveKeys, type LiveStartupContext } from "./startup.js";
import { assertSyntheticScripts, assertSyntheticSeed, syntheticLiveKeysOf, syntheticLoopbackHooksOf } from "./synthetic.js";

type Env = Readonly<Record<string, string | undefined>>;
const H = MAINNET_PUBLIC_HOST_ENV;

/** 立てた子への手がかり（b5 が使う）。 */
export interface LiveHostHandles {
  /** 入口（門。loopback。買い手が届く先）。 */
  readonly entryUrl: string;
  readonly routerPort: number;
  readonly facilitatorPort: number | undefined;
  /** Router の journal と、facilitator の journal。 */
  readonly journalPath: string;
  readonly facilitatorJournalPath: string;
  /** 子の pid を書くファイル（渡されていれば）。 */
  readonly pidsFile: string | undefined;
  /** facilitator の核の log のファイル（渡されていれば）。 */
  readonly eventsFile: string | undefined;
}

/** 子の起動に渡すもの（**鍵は入っていない**）。 */
export interface LiveComposeInput extends LiveHostComposeInput {
  readonly context: LiveStartupContext;
}

export interface SyntheticLiveEntryInput {
  readonly env: Env;
  /** 実行しているファイルと、この入口として実行してよいファイル（`tests/` の下）。 */
  readonly mainScript: string | undefined;
  readonly allowedMainScripts: readonly string[];
  /** 差し込む承認の記録（合成）。 */
  readonly approvalRecord: unknown;
  /** 合成の鍵の種（鍵は、ここから求めたものだけ）。 */
  readonly seed: string;
  /** 試験の CA・名前解決・行き先の差し替え。**必須**で、行き先の差し替え（`dialForTest`）が要る。返す先は `127.0.0.1` だけ（入口の残高の読み取りに使う）。 */
  readonly hooks: DynamicTransportHooks;
  /** 子の実行ファイル（リポジトリからの相対。`tests/fixtures/` の下だけ）。 */
  readonly childScripts: { readonly router: string; readonly facilitator: string };
  /** 子へ足す env。 */
  readonly childEnvExtra?: Readonly<Record<string, string>>;
  /** 子の起動の代わり（試験）。鍵は渡らない。無ければ、合成の鍵で本当に起動する（`composeSyntheticLiveHost`）。 */
  readonly compose?: (input: LiveComposeInput) => Promise<LiveHostStarted>;
}

/**
 * b5 の道具（買い手・照らし合わせ）が外を読む口と、手元の場所。**どちらの起動でもある**（照らし合わせだけの起動でも: 証拠を読むため）。
 * 接続は、呼ばれた時に初めて作る（照らし合わせだけの起動は、呼ばれるまで 1 つも接続しない）。鍵は持たない。
 * - `rpc`: 送信用・証拠用の RPC に、JSON-RPC を 1 回（https だけ・loopback を許さない transport。合成の道は、行き先の差し替えで loopback だけ）。
 *   答えの `result` を返す。届かない・error の答え・形の違う答えは投げる（符号だけ。「読めない」）。
 * - `upstreamGet`: 範囲の上流の URL ちょうどに、GET を 1 回（渡された header を 1 つ付ける）。redirect は追わない。
 */
export interface LiveIo {
  rpc(role: "send" | "evidence", method: string, params: readonly unknown[]): Promise<unknown>;
  upstreamGet(header: { readonly name: string; readonly value: string }, signal: AbortSignal): Promise<{ readonly status: number; readonly paymentResponse: string | undefined; readonly body: Uint8Array }>;
  readonly usdc: string;
  readonly ledgerFile: string;
  readonly permitDir: string;
  readonly journalPath: string;
  readonly facilitatorJournalPath: string;
  /** 受信の facilitator の準備の口（loopback）と、その token（鍵ではない。出力に出さない）。 */
  readonly facilitatorReady: { readonly url: string; readonly token: string };
  /** 束の gas の上限（1 件の gas の量・1 gas の値段・L1 の分の予約）。 */
  readonly gasCaps: { readonly maxGasPerTransaction: bigint; readonly maxGasPriceWei: bigint; readonly l1ReserveWei: bigint };
}

/** 外を読む口の失敗（符号だけ。URL・答えの本文を持たない）。 */
class LiveIoError extends Error {
  override readonly name = "LiveIoError";
  constructor(readonly code: "unavailable" | "rpc_error" | "malformed") {
    super(`live io ${code}`);
  }
}

const IO_DEADLINE_MS = 10_000;
const IO_MAX_RESPONSE_BYTES = 1024 * 1024;

export type LiveRunning = LiveStartupContext & { readonly io: LiveIo } &
  (
    | {
        readonly mode: "run";
        readonly running: LiveHostHandles;
        /** 買い手の鍵（b5 の買い手の道具だけが使う。記録・出力に出さない）。 */
        readonly buyerKey: string;
        /** 試みの進め方（1 件ずつ。予約 → 許し → 門）。 */
        readonly attempts: LiveAttempts;
        readonly gate: LiveGate;
        /** 門を止め、数の記録の lock を放す（子は止めない: 子は、起動側が signal で drain する）。 */
        close(): Promise<void>;
      }
    | { readonly mode: "reconcile"; close(): Promise<void> }
    /** 確かめるだけの起動（鍵も子も無い。読むだけ）。 */
    | { readonly mode: "verify"; close(): Promise<void> }
  );

/** env から、入口が実際に使う設定を組む（鍵は読まない）。 */
export function liveConfigOf(env: Env, facilitatorPort: number): LiveConfig {
  const refuse = (code: string): LiveRefusal => new LiveRefusal("config", code);
  // 鍵は env で渡さない（入口が (5) の段でファイルから読み、起動側の名前に写す）。名前があるだけで拒む（値は見ない）。
  if (Object.hasOwn(env, H.routerKey) || Object.hasOwn(env, H.gasKey)) throw refuse("keys_in_env");
  // 起動の印は、入口が作って子にだけ渡す（受け取らない）。名前があるだけで拒む。
  if (Object.hasOwn(env, LIVE_ENV.sessionNonce)) throw refuse("session_nonce_in_env");
  const shape = baseSepoliaShapeConstantsOf(facilitatorPort).mainnetShape!;
  const value = (name: string): string => {
    const raw = env[name];
    if (raw === undefined || raw === "") throw refuse("env_missing");
    return raw;
  };
  let upstreams: unknown;
  try {
    upstreams = JSON.parse(value(H.upstreams));
  } catch (error) {
    throw error instanceof LiveRefusal ? error : refuse("upstream");
  }
  const funded = env[H.initialFundedWei];
  return {
    chainId: shape.chainId,
    // listen する先は、この入口では選べない（loopback だけ）。
    bind: "127.0.0.1",
    publicOrigin: value(H.publicOrigin),
    recipient: value(H.recipient),
    upstreams,
    fee: { flat: shape.fee.flat, bps: shape.fee.bps, min: shape.fee.min },
    maxUpstreamAmount: shape.limits.maxUpstreamAmount,
    declared: { buyer: value(LIVE_ENV.buyerAddress), routerSigner: value(LIVE_ENV.routerSigner), gasSigner: value(H.gasSigner) },
    rpc: { send: { operator: value(LIVE_ENV.sendOperator), url: value(H.sendRpcUrl) }, evidence: { operator: value(LIVE_ENV.evidenceOperator), url: value(H.evidenceRpcUrl) } },
    // 届け出た最初の入金（あれば、範囲の gas の上限の内であることを、鍵を読む前に確かめる）。
    ...(funded === undefined || funded === "" ? {} : { initialFundedWei: funded }),
  };
}

/** 子への手がかりを組む。 */
export function liveHostHandlesOf(env: Env, started: LiveHostStarted, entryUrl: string): LiveHostHandles {
  const optional = (name: string): string | undefined => {
    const raw = env[name];
    return raw === undefined || raw === "" ? undefined : raw;
  };
  return {
    entryUrl,
    routerPort: started.routerPort,
    facilitatorPort: started.facilitatorPort,
    journalPath: started.journalPath,
    facilitatorJournalPath: path.join(path.dirname(started.journalPath), "facilitator", "journal.ndjson"),
    pidsFile: optional(LIVE_ENV.pids),
    eventsFile: optional(LIVE_ENV.events),
  };
}

/** 空いている loopback の port（後ろの入口のため。知らせない）。 */
function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

/** 入口の残高の読み取りの限り（1 回の呼び出しの期限と、答えの大きさの上限）。 */
const GAS_BALANCE_DEADLINE_MS = 10_000;
const GAS_BALANCE_MAX_RESPONSE_BYTES = 64 * 1024;

/**
 * gas の署名者の残高（wei）を、送信用の RPC から 1 回読む（`eth_getBalance`・`latest`）。https だけ・loopback を許さない transport
 * （合成の道は、行き先の差し替えで loopback だけ）。読めなければ `LiveRefusal("transports", "gas_balance_unreadable")`（0 として扱わない）。
 */
async function gasBalanceOf(url: string, address: string, hooks: DynamicTransportHooks | undefined): Promise<bigint> {
  const unreadable = new LiveRefusal("transports", "gas_balance_unreadable");
  let text: string;
  try {
    const guarded = createGuardedTransport({ ...(hooks ?? {}), allowLoopback: false, report: () => {}, dns: { timeoutMs: 3_000, maxInFlight: 2 } });
    const transport = createHttpsJsonRpcTransport({ url, guarded, context: { operation: "live_entry_gas_balance" }, deadlineMs: GAS_BALANCE_DEADLINE_MS, maxResponseBytes: GAS_BALANCE_MAX_RESPONSE_BYTES });
    text = await transport.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [address.toLowerCase(), "latest"] }), AbortSignal.timeout(GAS_BALANCE_DEADLINE_MS));
  } catch {
    throw unreadable;
  }
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch {
    throw unreadable;
  }
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) throw unreadable;
  const { jsonrpc, id, result, error } = answer as Record<string, unknown>;
  // 値は、0x の hex（256 bit まで）。誤りの答え・形の違う答えは、読めなかったものとして扱う。
  if (jsonrpc !== "2.0" || id !== 1 || error !== undefined || typeof result !== "string" || !/^0x(?:0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/.test(result)) throw unreadable;
  return BigInt(result);
}

/** b5 の道具の口を組む（接続は、呼ばれた時に作る）。 */
function liveIoOf(env: Env, scope: LiveStartupContext["scope"], hooks: DynamicTransportHooks | undefined, facilitatorPort: number): LiveIo {
  const shape = baseSepoliaShapeConstantsOf(facilitatorPort).mainnetShape!;
  let guarded: ReturnType<typeof createGuardedTransport> | undefined;
  const guardedOf = (): ReturnType<typeof createGuardedTransport> => (guarded ??= createGuardedTransport({ ...(hooks ?? {}), allowLoopback: false, report: () => {}, dns: { timeoutMs: 3_000, maxInFlight: 4 } }));
  const urls = { send: env[H.sendRpcUrl] ?? "", evidence: env[H.evidenceRpcUrl] ?? "" };
  let id = 500_000;
  const journalPath = env[LIVE_ENV.journal] ?? "";
  return {
    rpc: async (role, method, params) => {
      const own = (id += 1);
      let text: string;
      try {
        const transport = createHttpsJsonRpcTransport({ url: urls[role], guarded: guardedOf(), context: { operation: `live_driver_${role}` }, deadlineMs: IO_DEADLINE_MS, maxResponseBytes: IO_MAX_RESPONSE_BYTES });
        text = await transport.send(JSON.stringify({ jsonrpc: "2.0", id: own, method, params }), AbortSignal.timeout(IO_DEADLINE_MS));
      } catch {
        throw new LiveIoError("unavailable");
      }
      let answer: unknown;
      try {
        answer = JSON.parse(text);
      } catch {
        throw new LiveIoError("malformed");
      }
      if (typeof answer !== "object" || answer === null || Array.isArray(answer)) throw new LiveIoError("malformed");
      const record = answer as Record<string, unknown>;
      if (record["jsonrpc"] !== "2.0" || record["id"] !== own) throw new LiveIoError("malformed");
      if (Object.hasOwn(record, "error")) throw new LiveIoError("rpc_error");
      if (!Object.hasOwn(record, "result")) throw new LiveIoError("malformed");
      return record["result"];
    },
    upstreamGet: async (header, signal) => {
      try {
        const response = await guardedOf().fetch(`${scope.upstream.origin}${scope.upstream.path}`, { method: "GET", redirect: "manual", headers: { [header.name]: header.value }, signal: AbortSignal.any([signal, AbortSignal.timeout(3 * IO_DEADLINE_MS)]) }, { operation: "live_driver_upstream" });
        const body = new Uint8Array(await response.arrayBuffer());
        if (body.byteLength > IO_MAX_RESPONSE_BYTES) throw new LiveIoError("malformed");
        return { status: response.status, paymentResponse: response.headers.get("payment-response") ?? undefined, body };
      } catch (error) {
        throw error instanceof LiveIoError ? error : new LiveIoError("unavailable");
      }
    },
    usdc: shape.usdc.asset,
    ledgerFile: env[LIVE_ENV.ledgerFile] ?? "",
    permitDir: env[LIVE_ENV.permitDir] ?? "",
    journalPath,
    facilitatorJournalPath: path.join(path.dirname(journalPath), "facilitator", "journal.ndjson"),
    facilitatorReady: { url: `http://127.0.0.1:${String(facilitatorPort)}/ready`, token: env[H.readinessToken] ?? "" },
    gasCaps: { maxGasPerTransaction: BigInt(shape.gas.maxGasPerTransaction), maxGasPriceWei: BigInt(shape.gas.maxGasPriceWei), l1ReserveWei: MAINNET_L1_FEE_RESERVE_MAX_WEI },
  };
}

/** 2 つの道の違い（この module の中だけで作る）。 */
interface EntryParts {
  /** transport の差し替え（本物の道は `undefined`）。 */
  readonly hooks: DynamicTransportHooks | undefined;
  readonly env: Env;
  readonly mainScript: string | undefined;
  readonly allowedMainScripts: readonly string[];
  readonly approvalRecord: unknown;
  /** 鍵を読む前に確かめる、その道だけの設定。 */
  readonly precheck: () => void;
  readonly readKeys: () => LiveKeys;
  readonly compose: (input: LiveComposeInput, keys: LiveKeys) => Promise<LiveHostStarted>;
  readonly childScripts: { readonly router: string; readonly facilitator: string };
  readonly childEnvExtra: Readonly<Record<string, string>>;
}

async function runEntry(parts: EntryParts): Promise<LiveRunning> {
  const env = parts.env;
  const facilitatorPort = portOf(env[LIVE_ENV.facilitatorPort]);
  if (facilitatorPort === undefined) throw new LiveRefusal("invocation", "facilitator_port");
  const bundle = baseSepoliaShapeConstantsOf(facilitatorPort);
  let buyerKey = "";
  // 確かめるだけの起動（b5。レビュー 1 回目の後）: 承認の記録・範囲・設定・数の記録の検査は同じ。鍵を読まず、子も transport も作らない。
  const verifyOnly = env[LIVE_ENV.verifyOnly] === "1";

  const started = await runLiveStartup<{ readonly handles: LiveHostHandles; readonly gate: LiveGate }>({
    invocation: { chainId: Number(env[LIVE_ENV.chain] ?? ""), bundle, mainScript: parts.mainScript, allowedMainScripts: parts.allowedMainScripts, envNames: Object.keys(env) },
    approvalRecord: parts.approvalRecord,
    // 範囲のファイル（env の指すファイル）を開くのは、承認の記録の検査を全て通った後だけ（`startup.ts`）。
    readScope: () => readFileSync(env[LIVE_ENV.scopeFile] ?? ""),
    configOf: () => {
      const config = liveConfigOf(env, facilitatorPort);
      // 起動に要る、鍵でない値（無ければ、鍵を読む前に拒む）。
      if (portOf(env[LIVE_ENV.entryPort]) === undefined || (env[LIVE_ENV.journal] ?? "") === "" || (env[LIVE_ENV.permitDir] ?? "") === "") throw new LiveRefusal("config", "env_missing");
      // 確かめるだけの起動は、鍵のファイルを求めない（読まない）。初期化とは一緒に頼めない（確かめる記録が無い）。
      if (verifyOnly) {
        if (env[LIVE_ENV.ledgerInit] === "1") throw new LiveRefusal("config", "verify_with_init");
      } else parts.precheck();
      return config;
    },
    verifyOnly,
    // 確かめるだけの起動: 読むだけの口（何も書かない。使った印の directory も作らない・触れない）。
    inspectLedger: (identity) => {
      const file = env[LIVE_ENV.ledgerFile];
      if (file === undefined || file === "") throw new LedgerRefusal("ledger_missing");
      return inspectCountLedger(file, identity);
    },
    openLedger: (identity) => {
      const file = env[LIVE_ENV.ledgerFile];
      if (file === undefined || file === "") throw new LedgerRefusal("ledger_missing");
      // 初期化は明示の時だけ（既にある記録は、初期化の指定があれば拒む）。
      const init = env[LIVE_ENV.ledgerInit] === "1";
      if (init) initCountLedger(file, identity);
      // 再開できるのは、閉じた表（`reconcile.ts` の `STOP_RECOVERY`）が「新しい承認 1 つで再開」とする止めた理由だけ。ほかの理由で止めた記録は、
      // 止めた行を名指す新しい承認でも開かない（`ledger/ledger_retired`: この数の記録での実施は終わり。レビュー 2 回目の必須 3）。
      // b5（レビュー 3 回目）: 再開できる理由で止まっていても、**実施を終える印**（`retirement.ts`: 止まっている間に見つかった、実施を終える理由。
      // 読めない印も同じ）があれば、開かない。再開の承認は、競合する実施を終える理由が無い時だけ受ける。
      const ledger = openCountLedger(file, identity, { resumable: (reason) => recoveryClassOfStop(reason) === "resume_by_one_approval" && retirementSignalOf(path.dirname(retirementFileOf(file))) === undefined });
      try {
        // 使った印の directory: 初期化の時は新しく作る。そうでなければ、既にあること（消された印を、無かったことにしない）。
        ensurePermitDir(env[LIVE_ENV.permitDir]!, init);
      } catch (error) {
        ledger.close();
        throw error;
      }
      return ledger;
    },
    readKeys: (): LiveKeys => {
      const keys = parts.readKeys();
      buyerKey = keys.buyer;
      return keys;
    },
    buildTransports: async (context, keys) => {
      // gas の上限の 1 本目の線: gas の署名者は、範囲の上限より多くを持たない（これまでに記録した支出と合わせて）。子を起動する前に確かめる。
      if (context.approval.actions.connect !== true) throw new LiveRefusal("approval", "connect_not_approved");
      const balance = await gasBalanceOf(env[H.sendRpcUrl] ?? "", context.scope.addresses.gasSigner, parts.hooks);
      if (balance + context.ledger.counts().gasWei > BigInt(context.scope.limits.maxGasSpendWei)) throw new LiveRefusal("transports", "gas_balance_over_ceiling");
      const extra: Record<string, string> = {};
      for (const name of LIVE_CHILD_ENV_NAMES) {
        const raw = env[name];
        if (raw !== undefined && raw !== "") extra[name] = raw;
      }
      Object.assign(extra, parts.childEnvExtra);
      // 起動の印: 子へ足す env にだけ置く（最後に置く: 足す env の値で上書きされない）。
      extra[LIVE_ENV.sessionNonce] = context.ledger.sessionNonce;
      // 後ろの入口（起動側）は、知らせない別の loopback の port。買い手に知らせる入口の port には、門が listen する。
      const hostPort = await freeLoopbackPort();
      const host = await parts.compose(
        {
          context,
          options: mainnetShapeHostOptionsOf({ facilitatorPort, entryPort: hostPort, journalPath: env[LIVE_ENV.journal]!, constants: bundle }),
          overrides: { childScriptForTest: parts.childScripts.router, childEnvExtraForTest: extra, facilitatorScriptForTest: parts.childScripts.facilitator, facilitatorEnvExtraForTest: extra },
        },
        keys,
      );
      const gate = await startLiveGate({ port: portOf(env[LIVE_ENV.entryPort])!, innerPort: host.mcpPort });
      return { handles: liveHostHandlesOf(env, host, gate.url), gate };
    },
  });

  const { approval, scope, ledger, guarded } = started;
  const io = liveIoOf(env, scope, parts.hooks, facilitatorPort);
  if (started.mode === "reconcile" || started.mode === "verify") {
    return { approval, scope, ledger, guarded, io, mode: started.mode, close: async () => ledger.close() };
  }
  const { handles, gate } = started.running;
  return {
    approval,
    scope,
    ledger,
    guarded,
    io,
    mode: "run",
    running: handles,
    buyerKey,
    // gas の予約に足す L1 の分は、束の「L1 の分の予約の上限」（facilitator の核は、これを越える L1 の見積もりでは送らない）。
    attempts: liveAttemptsOf({ approval, scope, ledger, gate, usdc: bundle.mainnetShape!.usdc.asset, permitDir: env[LIVE_ENV.permitDir]!, l1ReserveWei: MAINNET_L1_FEE_RESERVE_MAX_WEI }),
    gate,
    close: async () => {
      await gate.stop();
      ledger.close();
    },
  };
}

/**
 * **本物の道**。引数なし: このプロセスの env・実行ファイルの名前・リポジトリの承認の記録・本物の鍵のファイル・本物の子の実行ファイルだけを使う。
 * 拒否は `LiveRefusal`。
 */
export async function runRealLiveEntry(): Promise<LiveRunning> {
  const env: Env = process.env;
  const keyFiles = [LIVE_ENV.buyerKeyFile, LIVE_ENV.routerKeyFile, LIVE_ENV.gasKeyFile] as const;
  return runEntry({
    env,
    mainScript: process.argv[1],
    allowedMainScripts: [LIVE_ENTRY_SCRIPT],
    approvalRecord: LIVE_APPROVAL_RECORD,
    hooks: undefined,
    precheck: () => {
      for (const name of keyFiles) if ((env[name] ?? "") === "") throw new LiveRefusal("config", "env_missing");
    },
    readKeys: () => ({ buyer: readLiveKeyFile(env[LIVE_ENV.buyerKeyFile]!), router: readLiveKeyFile(env[LIVE_ENV.routerKeyFile]!), gas: readLiveKeyFile(env[LIVE_ENV.gasKeyFile]!) }),
    compose: (input, keys) => composeRealLiveHost({ options: input.options, overrides: input.overrides, keyEnv: { [H.routerKey]: keys.router, [H.gasKey]: keys.gas } }),
    childScripts: { router: LIVE_ROUTER_CHILD_SCRIPT, facilitator: LIVE_FACILITATOR_CHILD_SCRIPT },
    childEnvExtra: {},
  });
}

/** **合成の道**。差し込んだ承認の記録で通すが、鍵は種から求めたものだけ（鍵を読む口が無い）。拒否は `LiveRefusal`。 */
export async function runSyntheticLiveEntry(input: SyntheticLiveEntryInput): Promise<LiveRunning> {
  const seed: unknown = input.seed;
  assertSyntheticSeed(seed);
  // 合成の道が動かす・起動する実行ファイルは、`tests/fixtures/` の下だけ（本物の入口と子を、合成の記録で動かさない）。
  assertSyntheticScripts([...(Array.isArray(input.allowedMainScripts) ? input.allowedMainScripts : [undefined]), input.childScripts?.router, input.childScripts?.facilitator]);
  const compose = input.compose ?? ((composeInput: LiveComposeInput) => composeSyntheticLiveHost(composeInput, seed));
  return runEntry({
    env: input.env,
    mainScript: input.mainScript,
    allowedMainScripts: input.allowedMainScripts,
    approvalRecord: input.approvalRecord,
    hooks: syntheticLoopbackHooksOf(input.hooks),
    precheck: () => {},
    readKeys: () => syntheticLiveKeysOf(seed),
    // 子の起動（とその代わり）に、鍵は渡さない。
    compose: (composeInput) => compose(composeInput),
    childScripts: input.childScripts,
    childEnvExtra: input.childEnvExtra ?? {},
  });
}
