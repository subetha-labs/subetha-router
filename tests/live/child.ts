/**
 * 2 つの子（Router・facilitator）の中身（タスク P-T14b の b4）。**子も自分で拒む**: 入口を通さずに子を直接起動しても、承認の記録・範囲の sha256・
 * 範囲との一致・「自分の親（入口）が数の記録を持っていること」を、鍵を読む前・transport を作る前に確かめる。
 *
 * 順は入口と同じ: (1) 呼び出し → (2) 承認の記録（**通ってから**、env の指す範囲のファイルを開き、sha256 を照らす）→ (3) 範囲と、子が実際に
 * 使う設定の一致（Router の子は、実際に読む設定のファイルの上流の一覧も。facilitator の子は、届け出た最初の入金も）→ (4) 数の記録の lock を
 * 自分の親が持っていること → (5) 鍵（env の値）を読み、アドレスが届け出と同じこと → (6) transport を作って起動する。
 *
 * **許し**（`permit.ts`）: Router の署名の能力と、facilitator の送る側の transport は、ここで必ず、許しの検査でくるむ。包みの無い能力・transport は、
 * この module の外に出ない。
 *
 * **2 つの道**（レビュー 1 回目の後。両方が通る中身は export しない）:
 * - **本物の道**（`realLive…`）: 引数は無い（facilitator は出力の口だけ）。このプロセスの env と実行ファイルの名前、**リポジトリの承認の記録だけ**、
 *   親の検査は `ledgerHeldByParent` だけ、transport は差し替え無しの本物。別の script が直接 import して呼んでも、差し替えられる所は無い。
 * - **合成の道**（`syntheticLive…`）: 差し込んだ承認の記録を受けるが、(a) 鍵は「種から求めた合成の鍵」でなければ拒む（`synthetic.ts`）、
 *   (b) transport の行き先の差し替えが必須で、返す先が `127.0.0.1` でなければ接続の前に止める。本物の鍵も、差し替え無しの本物の transport も持てない。
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { EVIDENCE_HTTPS_LIMITS, httpsEvidenceRpcTransport } from "../../src/adapters/chain/evm-evidence-https.js";
import { EvmEvidenceReader } from "../../src/adapters/chain/evm-evidence-reader.js";
import { createHttpsJsonRpcTransport, RPC_CONNECTION_REUSE } from "../../src/adapters/chain/https-json-rpc.js";
import { nodeDurableFs, writeCheckpointDurably } from "../../src/core/journal.js";
import type { DeploymentConstants } from "../../src/deployment-constants.js";
import type { DynamicTransportHooks, RouterCapabilities } from "../../src/main.js";
import { createGuardedTransport, type GuardedTransport } from "../../src/net/guarded-fetch.js";
import type { KnownNetwork } from "../../src/shared/networks.js";
import { MAINNET_FACILITATOR_ENV } from "../../src/shared/self-facilitator.js";
import { acquireFacilitatorLock, createFileJournal, facilitatorLockPathOf, MAINNET_L1_FEE_RESERVE_MAX_WEI, type CliOutput, type FacilitatorCopy } from "../../tools/evm-facilitator.js";
import type { MainnetFacilitatorEntryOptions } from "../../tools/evm-facilitator-mainnet.js";
import { mainnetChainIoOf } from "../../tools/evm-facilitator-mainnet-chain-io.js";
import { mainnetRouterProcessCapabilitiesOf } from "../../tools/rails-entry.js";
import { baseSepoliaShapeConstantsOf, TEST_BASE_SEPOLIA_SHAPE_NETWORKS } from "../fixtures/mainnet-shape-host.js";
import { LIVE_APPROVAL_RECORD } from "./approval-record.js";
import { approveThenReadScope } from "./approval.js";
import { LIVE_ENV, LIVE_FACILITATOR_CHILD_SCRIPT, LIVE_ROUTER_CHILD_SCRIPT, portOf } from "./env.js";
import { ledgerHeldByParent } from "./ledger.js";
import { permitGatedSigner, permitGatedTransport, sendFixedOf, type PermitContext } from "./permit.js";
import { LiveRefusal } from "./refusal.js";
import { operatorOf, parseLiveScope, upstreamUrlOf, type LiveScope } from "./scope.js";
import { addressOfKey, assertLiveInvocation, httpsHostOf, initialFundingProblemOf, upstreamListProblemOf } from "./startup.js";
import { assertSyntheticScripts, assertSyntheticSeed, syntheticLiveKeysOf, syntheticLoopbackHooksOf } from "./synthetic.js";

type Env = Readonly<Record<string, string | undefined>>;
type Role = "router" | "facilitator";

/** Router の子が送信の鍵を読む env の名前（入口が組んだ子の env）。 */
export const ROUTER_KEY_ENV = "SUBETHA_OUTBOUND_X402_KEY";

/** https の JSON-RPC の transport の限り（1 回の呼び出しの期限と、答えの大きさの上限）。 */
export const LIVE_RPC_DEADLINE_MS = 10_000;
export const LIVE_RPC_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
/** 送信用の RPC の `eth_getLogs` の幅の既定（P-T14a: 3 つの事業者のうち 2 つは 500 を受ける）。 */
export const LIVE_DEFAULT_MAX_LOG_RANGE = 500n;

/** 合成の道が受けるもの。 */
export interface SyntheticLiveChildInput {
  readonly env: Env;
  /** 実行しているファイルと、この子として実行してよいファイル（`tests/` の下）。 */
  readonly mainScript: string | undefined;
  readonly allowedMainScripts: readonly string[];
  /** 差し込む承認の記録（合成）。 */
  readonly approvalRecord: unknown;
  /** 合成の鍵の種（env の鍵は、ここから求めた鍵でなければ拒む）。 */
  readonly seed: string;
  /** 試験の CA・名前解決・行き先の差し替え。**必須**で、行き先の差し替え（`dialForTest`）が要る。返す先は `127.0.0.1` だけ。 */
  readonly hooks: DynamicTransportHooks;
  /** 「自分の親が数の記録を持っているか」の代わり（試験）。無ければ本物の検査。 */
  readonly parentHolds?: (ledgerFile: string) => boolean;
}

/** 2 つの道の違い（この module の中だけで作る）。 */
interface ChildParts {
  readonly env: Env;
  readonly mainScript: string | undefined;
  readonly allowedMainScripts: readonly string[];
  readonly approvalRecord: unknown;
  readonly parentHolds: (ledgerFile: string) => boolean;
  /** 読んだ鍵が、この道で使ってよい鍵か（合わなければ符号）。 */
  readonly keyProblemOf: (role: Role, key: string) => string | undefined;
  /** transport の差し替え（本物の道は `undefined`）。 */
  readonly hooks: DynamicTransportHooks | undefined;
}

interface ChildGate {
  readonly scope: LiveScope;
  readonly bundle: DeploymentConstants;
  readonly networks: readonly KnownNetwork[];
  readonly permits: PermitContext;
  /** Router の子だけ: 実際に読む設定（確かめた後のもの）。 */
  readonly document: Record<string, unknown> | undefined;
}

const sameAddress = (value: string | undefined, expected: string): boolean => value !== undefined && /^0x[0-9a-fA-F]{40}$/.test(value) && value.toLowerCase() === expected;
const objectOf = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined);

/** (1)〜(4)。鍵の env は読まない。transport は作らない。 */
function gateOf(role: Role, parts: ChildParts): ChildGate {
  const env = parts.env;
  const refuse = (code: string): LiveRefusal => new LiveRefusal("config", code);
  // (1) 呼び出し。
  const port = portOf(env[LIVE_ENV.facilitatorPort]);
  if (port === undefined) throw new LiveRefusal("invocation", "facilitator_port");
  const bundle = baseSepoliaShapeConstantsOf(port);
  const shape = bundle.mainnetShape!;
  assertLiveInvocation({ chainId: Number(env[LIVE_ENV.chain] ?? ""), bundle, mainScript: parts.mainScript, allowedMainScripts: parts.allowedMainScripts, envNames: Object.keys(env) });
  // (2) 承認の記録。通ってから、env の指す範囲のファイルを開く（未承認の間は、env の選ぶ path を 1 つも開かない）。
  const { scopeBytes } = approveThenReadScope(parts.approvalRecord, () => readFileSync(env[LIVE_ENV.scopeFile] ?? ""));
  // (3) 範囲と、この子が実際に使う設定。
  const scope = parseLiveScope(scopeBytes);
  const permitDir = env[LIVE_ENV.permitDir];
  if (permitDir === undefined || permitDir === "") throw refuse("env_missing");
  // 起動の印（入口が、この子の起動の env でだけ渡す。許しは、この印の sha256 が記録の最後の起動の行のものと同じ時だけ通る）。
  const sessionNonce = env[LIVE_ENV.sessionNonce];
  if (sessionNonce === undefined || sessionNonce === "") throw refuse("env_missing");
  if (!/^[0-9a-f]{64}$/.test(sessionNonce)) throw refuse("session_nonce");
  let document: Record<string, unknown> | undefined;
  if (role === "router") {
    if (env["SUBETHA_X402_OUTBOUND_NETWORK"] !== shape.network) throw refuse("chain");
    const host = httpsHostOf(env[shape.evidenceRpcUrlEnv]);
    if (host === undefined || !operatorOf(scope, "evidence").hosts.includes(host)) throw refuse("rpc_host");
    if (env["ROUTER_HTTP_HOST"] !== scope.entry.bind) throw refuse("bind");
    if (env["ROUTER_X402_ENTRY_BASE_URL"] !== scope.publicOrigin) throw refuse("public_origin");
    // 実際に読む設定のファイル（Router は、この値そのものを `checkedConfigDocument` として使う: 読み直さない）。
    try {
      document = objectOf(JSON.parse(readFileSync(env["ROUTER_CONFIG_PATH"] ?? "", "utf8")));
    } catch {
      throw refuse("config_unreadable");
    }
    if (document === undefined) throw refuse("config_unreadable");
    if (objectOf(objectOf(objectOf(document["x402"])?.["inboundEvidence"])?.[shape.network]) === undefined) throw refuse("config_unreadable");
    const problem = upstreamListProblemOf(scope, objectOf(objectOf(document["router"])?.["handover"])?.["upstreams"]);
    if (problem !== undefined) throw refuse(problem);
  } else {
    const F = MAINNET_FACILITATOR_ENV;
    if (env[F.networks] !== shape.network) throw refuse("chain");
    const host = httpsHostOf(env[F.rpcUrl]);
    if (host === undefined || !operatorOf(scope, "send").hosts.includes(host)) throw refuse("rpc_host");
    if ((env[F.bind] ?? "127.0.0.1") !== scope.entry.bind) throw refuse("bind");
    if (!sameAddress(env[F.expectedSigner], scope.addresses.gasSigner)) throw refuse("addresses");
    if (!sameAddress(env[F.payTo], scope.addresses.recipient)) throw refuse("recipient");
    // 届け出た最初の入金は、範囲の gas の上限の内（核の gas の勘定の元になる値）。
    const funded = env[F.initialFundedWei];
    const problem = initialFundingProblemOf(scope, funded === "" ? undefined : funded);
    if (problem !== undefined) throw refuse(problem);
  }
  // (4) 数の記録は入口が持つ。自分の親が持ち主でない子（直接の起動・別の入口の下）は、ここで止まる。
  const ledgerFile = env[LIVE_ENV.ledgerFile];
  if (ledgerFile === undefined || ledgerFile === "") throw new LiveRefusal("ledger", "ledger_missing");
  if (!parts.parentHolds(ledgerFile)) throw new LiveRefusal("ledger", "entry_not_holding_ledger");
  return { scope, bundle, networks: TEST_BASE_SEPOLIA_SHAPE_NETWORKS, permits: { ledgerFile, permitDir, sessionNonce }, document };
}

/** (5) 鍵: env の値。アドレスが届け出と同じで、この道で使ってよい鍵であること。 */
function assertKey(role: Role, parts: ChildParts, key: string | undefined, declared: string): void {
  const name = role === "router" ? "router" : "gas";
  const address = addressOfKey(key);
  if (address === undefined) throw new LiveRefusal("keys", `${name}_key_malformed`);
  if (address !== declared) throw new LiveRefusal("keys", `${name}_address_mismatch`);
  const problem = parts.keyProblemOf(role, key!);
  if (problem !== undefined) throw new LiveRefusal("keys", problem);
}

/** loopback を許さない、名前解決に期限のある transport（本物の宛先の判定のまま）。差し替えは、合成の道だけが持つ。 */
function guardedFor(parts: ChildParts): GuardedTransport {
  return createGuardedTransport({ ...(parts.hooks ?? {}), allowLoopback: false, report: () => {}, dns: { timeoutMs: 3_000, maxInFlight: 8 } });
}

/**
 * RPC の読み取りの transport: 同じ守りのまま、接続を使い回す（P-T13b の 2a）。新しい接続を作るたびに宛先を判定し、自動の再送はしない。
 * 送信（`eth_sendRawTransaction`）は、これでは出さない（`guardedFor` の、要求ごとに新しい接続の transport で出す）。
 * facilitator の 1 件の準備は、読み取りを同時に 9 つまで出す。使い回しの道は、同時に張る接続が 1 回の名前解決を分け合うので、名前解決の
 * 同時の上限（8）に当たらない。**読み取りを、使い回さない transport に戻す時は、この上限を 9 以上にすること**（足りないと、準備が断る側に倒れる）。
 */
function reusingGuardedFor(parts: ChildParts): GuardedTransport {
  return createGuardedTransport({ ...(parts.hooks ?? {}), allowLoopback: false, report: () => {}, dns: { timeoutMs: 3_000, maxInFlight: 8 }, reuse: RPC_CONNECTION_REUSE });
}

function notePid(env: Env, role: string): void {
  const file = env[LIVE_ENV.pids];
  if (file !== undefined && file !== "") appendFileSync(file, `${role} ${String(process.pid)}\n`);
}

/** Router の子が起動に使うもの（`startRouter` に渡す能力）。 */
export interface LiveRouterChildPlan {
  readonly capabilities: RouterCapabilities;
}

/**
 * Router の子: 本番と同じ組み立て（`mainnetRouterProcessCapabilitiesOf` → `startRouter`）に、84532 の試験の束と表、本物の証拠の読み手
 * （`EvmEvidenceReader`）を https の transport でつないだもの、見届けを足す。署名の能力は、許しの検査でくるむ。
 */
function routerPlanOf(parts: ChildParts): LiveRouterChildPlan {
  const { scope, bundle, networks, permits, document } = gateOf("router", parts);
  const env = parts.env;
  const shape = bundle.mainnetShape!;
  assertKey("router", parts, env[ROUTER_KEY_ENV], scope.addresses.routerSigner);
  // (6) transport: 証拠の RPC（https。b3 の部品）。
  const raw = (document!["x402"] as { inboundEvidence: Record<string, Record<string, unknown>> }).inboundEvidence[shape.network]!;
  const rpc = createHttpsJsonRpcTransport({ url: env[shape.evidenceRpcUrlEnv] ?? "", guarded: reusingGuardedFor(parts), context: { operation: "live_evidence_rpc" }, ...EVIDENCE_HTTPS_LIMITS });
  const reader = new EvmEvidenceReader({
    config: {
      network: shape.network,
      confirmations: Number(raw["confirmations"]),
      pollMs: Number(raw["pollMs"]),
      budgetMs: Number(raw["budgetMs"]),
      searchReserveMs: Number(raw["searchReserveMs"]),
      rpcTimeoutMs: Number(raw["rpcTimeoutMs"]),
      blockSkewToleranceSeconds: Number(raw["blockSkewToleranceSeconds"]),
      logWindowBlocks: Number(raw["logWindowBlocks"]),
      logChunkBlocks: Number(raw["logChunkBlocks"]),
      witnessLogWindowBlocks: Number(raw["witnessLogWindowBlocks"]),
      maxAncestryBlocks: Number(raw["maxAncestryBlocks"]),
      expectedImplementation: String(raw["expectedImplementation"]).toLowerCase(),
    },
    shape,
    transport: httpsEvidenceRpcTransport(rpc),
  });
  const base = mainnetRouterProcessCapabilitiesOf(env, { reader, monotonicNow: () => performance.now() }, networks);
  const signing = base.evmSigning;
  if (signing === undefined) throw new LiveRefusal("transports", "signing_missing");
  notePid(env, "router");
  return {
    capabilities: {
      ...base,
      // 上流用の署名は、親の出した許しを 1 つ使ってから（`permit.ts`）。残高の読み取りなど、ほかの口は足さない。
      evmSigning: { network: signing.network, kind: signing.kind, signer: permitGatedSigner(signing.signer, permits, upstreamUrlOf(scope)) },
      deploymentConstantsForTest: bundle,
      knownNetworksForTest: networks,
      ...(parts.hooks === undefined ? {} : { dynamicTransportHooksForTest: parts.hooks }),
      checkedConfigDocument: document!,
    },
  };
}

function fileCopyOf(file: string): FacilitatorCopy {
  return {
    read: async () => {
      try {
        return JSON.parse(await readFile(file, "utf8")) as unknown;
      } catch (error) {
        if ((error as { code?: unknown }).code === "ENOENT") return undefined;
        throw error;
      }
    },
    write: (checkpoint) => writeCheckpointDurably(nodeDurableFs, file, checkpoint),
  };
}

/** facilitator の子が起動に使うもの（84532 の試験だけの factory に渡す選択肢）。 */
export type LiveFacilitatorChildOptions = MainnetFacilitatorEntryOptions & { readonly out: CliOutput };

/**
 * facilitator の子: 本物の核（b2 の 84532 の factory）に、送る側の本物の transport（b3 の https の JSON-RPC）と、本物の chain の読み取り・
 * SDK の verify（`mainnetChainIoOf`）を渡す。送る側の transport は、許しの検査でくるむ（送信だけ。読み取りはそのまま通す）。
 */
function facilitatorOptionsOf(parts: ChildParts, out: CliOutput): LiveFacilitatorChildOptions {
  const { scope, bundle, permits } = gateOf("facilitator", parts);
  const env = parts.env;
  const F = MAINNET_FACILITATOR_ENV;
  assertKey("facilitator", parts, env[F.key], scope.addresses.gasSigner);
  const journalFile = env[F.journal] ?? "";
  const checkpoint = env[F.checkpoint] ?? "";
  if (journalFile === "" || checkpoint === "") throw new LiveRefusal("transports", "journal_copy_missing");
  const rangeRaw = env[LIVE_ENV.maxLogRange];
  if (rangeRaw !== undefined && rangeRaw !== "" && !/^[1-9][0-9]{0,4}$/.test(rangeRaw)) throw new LiveRefusal("transports", "max_log_range");
  const maxLogRange = rangeRaw === undefined || rangeRaw === "" ? LIVE_DEFAULT_MAX_LOG_RANGE : BigInt(rangeRaw);
  // (6) transport: 送信の RPC（https。b3 の部品）。URL は、範囲の送信用の事業者の host であることを (3) で確かめてある。
  // 読み取りは接続を使い回し、送信は要求ごとに新しい接続で出す（P-T13b の 2a）。
  const guarded = reusingGuardedFor(parts);
  const guardedForSend = guardedFor(parts);
  mkdirSync(path.dirname(journalFile), { recursive: true, mode: 0o700 });
  const initial = env[F.initialFundedWei];
  const eventsFile = env[LIVE_ENV.events];
  notePid(env, "facilitator");
  return {
    constants: bundle,
    env,
    // 送信（`eth_sendRawTransaction`）は、親の出した許しを 1 つ使ってから（`permit.ts`）。
    transportOf: (rpcUrl) => permitGatedTransport(createHttpsJsonRpcTransport({ url: rpcUrl, guarded, guardedForSend, context: { operation: "live_send_rpc" }, deadlineMs: LIVE_RPC_DEADLINE_MS, maxResponseBytes: LIVE_RPC_MAX_RESPONSE_BYTES }), permits, { ...sendFixedOf(scope, bundle.mainnetShape!.usdc.asset), l1ReserveWei: MAINNET_L1_FEE_RESERVE_MAX_WEI.toString() }),
    chainIoOf: mainnetChainIoOf({ maxLogRange }),
    journal: createFileJournal(journalFile, undefined, { mainnetNetwork: bundle.mainnetShape!.network }),
    lock: () => acquireFacilitatorLock(facilitatorLockPathOf(journalFile)),
    copy: fileCopyOf(checkpoint),
    deploymentId: env[F.deploymentId] ?? "",
    ...(initial === undefined || initial === "" ? {} : { initialFundedWei: BigInt(initial) }),
    // 準備の口: 核が gas・残高・上限の条件を足す（P-T12 の試験の入口と同じ）。
    readinessForTest: () => true,
    // 核の log（決まった欄だけ。鍵・token・RPC の URL を含まない）。
    ...(eventsFile === undefined || eventsFile === "" ? {} : { log: (event: Readonly<Record<string, unknown>>) => appendFileSync(eventsFile, `${JSON.stringify(event)}\n`) }),
    out,
  };
}

/** 本物の道の部品（差し替えられる所は無い）。 */
function realParts(script: string): ChildParts {
  return {
    env: process.env,
    mainScript: process.argv[1],
    allowedMainScripts: [script],
    approvalRecord: LIVE_APPROVAL_RECORD,
    parentHolds: ledgerHeldByParent,
    keyProblemOf: () => undefined,
    hooks: undefined,
  };
}

/** 合成の道の部品: 鍵は種から求めたものだけ。行き先の差し替えは必須で、`127.0.0.1` の外を返したら接続の前に止める。 */
function syntheticParts(input: SyntheticLiveChildInput): ChildParts {
  const seed: unknown = input.seed;
  assertSyntheticSeed(seed);
  // 合成の道の子として実行できるのは、`tests/fixtures/` の下のファイルだけ（本物の子の実行ファイルを、合成の記録で動かさない）。
  assertSyntheticScripts(Array.isArray(input.allowedMainScripts) ? input.allowedMainScripts : [undefined]);
  const hooks = syntheticLoopbackHooksOf(input.hooks);
  const keys = syntheticLiveKeysOf(seed);
  return {
    env: input.env,
    mainScript: input.mainScript,
    allowedMainScripts: input.allowedMainScripts,
    approvalRecord: input.approvalRecord,
    parentHolds: input.parentHolds ?? ledgerHeldByParent,
    keyProblemOf: (role, key) => (key ===(role === "router" ? keys.router : keys.gas) ? undefined : "not_synthetic"),
    hooks,
  };
}

/** **本物の道**: Router の子。拒否は `LiveRefusal`。 */
export function realLiveRouterChildPlan(): LiveRouterChildPlan {
  return routerPlanOf(realParts(LIVE_ROUTER_CHILD_SCRIPT));
}

/** **本物の道**: facilitator の子。拒否は `LiveRefusal`。 */
export function realLiveFacilitatorChildOptions(out: CliOutput): LiveFacilitatorChildOptions {
  return facilitatorOptionsOf(realParts(LIVE_FACILITATOR_CHILD_SCRIPT), out);
}

/** **合成の道**: Router の子。 */
export function syntheticLiveRouterChildPlan(input: SyntheticLiveChildInput): LiveRouterChildPlan {
  return routerPlanOf(syntheticParts(input));
}

/** **合成の道**: facilitator の子。 */
export function syntheticLiveFacilitatorChildOptions(input: SyntheticLiveChildInput, out: CliOutput): LiveFacilitatorChildOptions {
  return facilitatorOptionsOf(syntheticParts(input), out);
}
