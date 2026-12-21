/**
 * 試験の入口の**起動の順**（タスク P-T14b の b4）。前の段が拒めば、後の段は 1 つも走らない:
 *
 *   (1) 呼び出し: 8453・本番の束・本番の入口から（として）の呼び出しを拒む
 *   (2) 承認の記録（`approved`・行いごとの承認・購入の承認）。**全て通ってから**、範囲のファイルを読み、sha256 を比べる
 *       （未承認の間は、env の指すファイルを 1 つも開かない）
 *   (3) 範囲と設定の一致（chain・上流の origin と path・受取先・額・届け出たアドレス・RPC の事業者と host・listen・公開の origin）
 *   (4) 数の記録を開く。**未決の予約があれば、ここで「照らし合わせだけの起動」として戻る**（(5)・(6) に進まない）。
 *       どれかの上限に達していれば拒む
 *   (5) 鍵を読み、鍵から求めたアドレスが届け出と同じことを確かめる
 *   (6) transport を作る（子の起動を含む）
 *
 * 鍵を読む口（`readKeys`）と transport を作る口（`buildTransports`）は呼ぶ側が渡す。(1)〜(4) のどの拒否でも、この 2 つは 1 回も呼ばれない
 * （試験は記録つきの代わりで確かめる）。この module は env・process・ファイルを読まない。
 */
import path from "node:path";

import { privateKeyToAccount } from "viem/accounts";

import { PRODUCTION_DEPLOYMENT_CONSTANTS, type DeploymentConstants } from "../../src/deployment-constants.js";
import { MAINNET_SHAPE_84532_BUNDLE_ID, TEST_BASE_SEPOLIA_CHAIN_ID, TEST_BASE_SEPOLIA_NETWORK } from "../fixtures/mainnet-shape-host.js";
import { MAINNET_PUBLIC } from "../../tools/remote-mcp-config.js";
import { approveThenReadScope, type ApprovedLiveRecord, type LiveApprovalActions } from "./approval.js";
import { LedgerRefusal, type CountLedger, type LedgerIdentity, type LedgerKind, type LedgerOutcome } from "./ledger.js";
import { LiveRefusal } from "./refusal.js";
import { operatorKeyOf, operatorOf, parseLiveScope, type LiveScope } from "./scope.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");

/** 本番の起動側が拒む、mainnet の branch を選ぶ env の名前（名前があるだけで、この入口も拒む）。 */
const PRODUCTION_SELECTOR_ENV = ["SUBETHA_MAINNET_PUBLIC", "SUBETHA_MAINNET_FIRST_ROUTE"];

export interface LiveInvocation {
  /** 起動が選んだ chain id。 */
  readonly chainId: number;
  /** 起動が使う束。 */
  readonly bundle: DeploymentConstants | undefined;
  /** 実行しているファイル（`process.argv[1]`）。 */
  readonly mainScript: string | undefined;
  /** この入口として実行してよいファイル（リポジトリからの相対。全て `tests/` の下）。 */
  readonly allowedMainScripts: readonly string[];
  /** env の名前（値は見ない）。 */
  readonly envNames: readonly string[];
}

/** (1) 呼び出しの検査。拒否は `LiveRefusal("invocation", …)`。 */
export function assertLiveInvocation(invocation: LiveInvocation): void {
  const refuse = (code: string): LiveRefusal => new LiveRefusal("invocation", code);
  const shape = invocation.bundle?.mainnetShape;
  // 8453 は、どの形で名指されても拒む（chain id・束の chain id・束の network）。
  if (invocation.chainId === 8453 || shape?.chainId === 8453 || shape?.network === "eip155:8453") throw refuse("chain_8453");
  if (invocation.chainId !== TEST_BASE_SEPOLIA_CHAIN_ID) throw refuse("chain_not_84532");
  // 本番の束（mainnet の形を持たない）と、84532 の試験の束でないもの。
  if (invocation.bundle === undefined || invocation.bundle === PRODUCTION_DEPLOYMENT_CONSTANTS || invocation.bundle.id === PRODUCTION_DEPLOYMENT_CONSTANTS.id || shape === undefined) throw refuse("production_bundle");
  if (invocation.bundle.id !== MAINNET_SHAPE_84532_BUNDLE_ID || shape.chainId !== TEST_BASE_SEPOLIA_CHAIN_ID || shape.network !== TEST_BASE_SEPOLIA_NETWORK) throw refuse("bundle_not_84532");
  // 本番の入口として: 実行しているファイルが `tests/` の下の決めたファイルでない（`tools/`・`src/` の実行ファイルが、この入口を import して動かす道を拒む）。
  const main = invocation.mainScript === undefined ? undefined : path.relative(REPO_ROOT, path.resolve(invocation.mainScript)).split(path.sep).join("/");
  if (main === undefined || !main.startsWith("tests/") || !invocation.allowedMainScripts.every((script) => script.startsWith("tests/")) || !invocation.allowedMainScripts.includes(main)) throw refuse("production_entry");
  // 本番の入口から: 本番の起動側の、mainnet の branch を選ぶ env の名前がある。
  if (invocation.envNames.some((name) => PRODUCTION_SELECTOR_ENV.includes(name))) throw refuse("production_env");
}

const sameAddress = (a: unknown, b: string): boolean => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && a.toLowerCase() === b;

/** 入口が実際に使う設定（env と束から組んだもの）。範囲と 1 つずつ比べる。RPC の URL は秘密を含み得るので、誤りの文に出さない。 */
export interface LiveConfig {
  readonly chainId: number;
  /** listen する先。 */
  readonly bind: string;
  /** 買い手に知らせる origin。 */
  readonly publicOrigin: string;
  /** この口の受取先。 */
  readonly recipient: string;
  /** Router に渡す、承認した上流の一覧（`handover.upstreams` の生の形）。 */
  readonly upstreams: unknown;
  /** 束の手数料と、上流の額の上限。 */
  readonly fee: { readonly flat: string; readonly bps: number; readonly min: string };
  readonly maxUpstreamAmount: string;
  /** 届け出たアドレス（鍵を読む前に与える値）。 */
  readonly declared: { readonly buyer: string; readonly routerSigner: string; readonly gasSigner: string };
  readonly rpc: { readonly send: { readonly operator: string; readonly url: string }; readonly evidence: { readonly operator: string; readonly url: string } };
  /** 届け出た最初の入金（gas の署名者の ETH。wei の 10 進）。あれば、範囲の gas の上限の内であること（鍵を読む前に確かめる）。 */
  readonly initialFundedWei?: string | undefined;
}

/**
 * 承認した上流の一覧（`handover.upstreams` の生の形）が、範囲と同じか: ちょうど 1 行で、プロファイルがこの実行のもの、origin・path・受取先
 * （1 つ）が範囲と同じ。入口（env の値）と Router の子（実際に読む設定のファイル）の両方が使う。合わなければ符号。
 */
export function upstreamListProblemOf(scope: LiveScope, list: unknown): string | undefined {
  if (!Array.isArray(list) || list.length !== 1) return "upstream";
  const entry = list[0] as unknown;
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return "upstream";
  const row = entry as Record<string, unknown>;
  if (Object.keys(row).some((key) => !["profile", "origin", "path", "payTo"].includes(key))) return "upstream";
  // プロファイルは、この実行の 1 つだけ（確かめない欄を残さない）。
  if (row["profile"] !== MAINNET_PUBLIC.profileId) return "upstream_profile";
  if (row["origin"] !== scope.upstream.origin) return "upstream_origin";
  // path の無い行は、origin の全ての path を許す。範囲の path ちょうどだけを受ける。
  if (row["path"] !== scope.upstream.path) return "upstream_path";
  const payTo = row["payTo"];
  if (!Array.isArray(payTo) || payTo.length !== 1 || !sameAddress(payTo[0], scope.upstream.payTo)) return "upstream_pay_to";
  return undefined;
}

/** 届け出た最初の入金が、範囲の gas の上限の内か（無ければ通す）。 */
export function initialFundingProblemOf(scope: LiveScope, declared: unknown): string | undefined {
  if (declared === undefined) return undefined;
  if (typeof declared !== "string" || !/^(?:0|[1-9][0-9]{0,77})$/.test(declared)) return "initial_funding";
  return BigInt(declared) <= BigInt(scope.limits.maxGasSpendWei) ? undefined : "initial_funding";
}

/** RPC の URL の host（https だけ。userinfo なし）。合わなければ `undefined`。 */
export function httpsHostOf(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.hash !== "" || url.port !== "") return undefined;
  return url.hostname.toLowerCase();
}

/** (3) 範囲と設定の一致。拒否は `LiveRefusal("config", …)`。 */
export function assertScopeMatchesConfig(scope: LiveScope, config: LiveConfig): void {
  const refuse = (code: string): LiveRefusal => new LiveRefusal("config", code);
  if (config.chainId !== scope.chain) throw refuse("chain");
  // 上流: 一覧はちょうど 1 行で、プロファイル・origin・path・受取先（1 つ）が範囲と同じ。
  const upstreamProblem = upstreamListProblemOf(scope, config.upstreams);
  if (upstreamProblem !== undefined) throw refuse(upstreamProblem);
  // 届け出た最初の入金は、範囲の gas の上限の内。
  const fundingProblem = initialFundingProblemOf(scope, config.initialFundedWei);
  if (fundingProblem !== undefined) throw refuse(fundingProblem);
  // 額: 束の手数料が範囲の手数料と同じ（歩合・下限なし）。上流の額が束の上限の内。
  if (config.fee.flat !== scope.amounts.fee || config.fee.bps !== 0 || config.fee.min !== "0") throw refuse("amounts");
  if (!/^[1-9][0-9]*$/.test(config.maxUpstreamAmount) || BigInt(scope.amounts.upstream) > BigInt(config.maxUpstreamAmount)) throw refuse("amounts");
  if (!sameAddress(config.recipient, scope.addresses.recipient)) throw refuse("recipient");
  if (!sameAddress(config.declared.buyer, scope.addresses.buyer) || !sameAddress(config.declared.routerSigner, scope.addresses.routerSigner) || !sameAddress(config.declared.gasSigner, scope.addresses.gasSigner)) throw refuse("addresses");
  // RPC: 役ごとに、事業者の名前が範囲と同じで、URL の host がその事業者の host の一覧にある。
  for (const role of ["send", "evidence"] as const) {
    const operator = operatorOf(scope, role);
    if (typeof config.rpc[role].operator !== "string" || operatorKeyOf(config.rpc[role].operator) !== operatorKeyOf(operator.name)) throw refuse("rpc_operator");
    const host = httpsHostOf(config.rpc[role].url);
    if (host === undefined || !operator.hosts.includes(host)) throw refuse("rpc_host");
  }
  // 送信用と証拠用が別の事業者（範囲の検査と重ねて、設定の側でも見る）。
  if (operatorKeyOf(config.rpc.send.operator) === operatorKeyOf(config.rpc.evidence.operator)) throw refuse("rpc_same_operator");
  if (config.bind !== scope.entry.bind) throw refuse("bind");
  if (config.publicOrigin !== scope.publicOrigin) throw refuse("public_origin");
}

/** 鍵（0x の 64 桁の hex）。この型の値は、記録・誤りの文・戻り値の表に出さない。 */
export interface LiveKeys {
  readonly buyer: string;
  readonly router: string;
  readonly gas: string;
}

/** 鍵からアドレス（小文字）。形の違う鍵は `undefined`（値は出さない）。 */
export function addressOfKey(key: unknown): string | undefined {
  if (typeof key !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(key)) return undefined;
  try {
    return privateKeyToAccount(key as `0x${string}`).address.toLowerCase();
  } catch {
    return undefined;
  }
}

/** (5) 鍵から求めたアドレスが、範囲の届け出と同じこと。拒否は `LiveRefusal("keys", …)`（どの役かだけ）。 */
export function assertKeysMatchScope(scope: LiveScope, keys: LiveKeys): void {
  const roles: [keyof LiveKeys, string][] = [["buyer", scope.addresses.buyer], ["router", scope.addresses.routerSigner], ["gas", scope.addresses.gasSigner]];
  for (const [role, declared] of roles) {
    const address = addressOfKey(keys[role]);
    if (address === undefined) throw new LiveRefusal("keys", `${role}_key_malformed`);
    if (address !== declared) throw new LiveRefusal("keys", `${role}_address_mismatch`);
  }
}

const ACTION_OF: Readonly<Record<LedgerKind, keyof LiveApprovalActions>> = Object.freeze({ purchase: "purchase", buyer_sign: "buyerSign", router_sign: "routerSign", send: "send", gas: "send" });

/** 守られた行いの結果（`outcome` は数の記録に残る。`wei` は gas の実際の額）。 */
export interface GuardedOutcome<T> {
  readonly outcome: LedgerOutcome;
  readonly wei?: bigint;
  readonly value: T;
}

/**
 * **1 つの行いを、数の記録を通して行う**（b5 の買い手の道具・照らし合わせが使う継ぎ目）。
 * 承認（その種類）を確かめ、予約の行を書いて fsync が戻ってから `action` を呼び、戻った結果を書く。`action` が投げた時は結果を `unknown` と書いて
 * 投げ直す（未決になり、照らし合わせまで次の行いを拒む）。予約が拒まれた時（上限・未決・止めてある・書けない）は `action` を呼ばない。
 */
export type GuardedAction = <T>(kind: LedgerKind, attempt: string, action: () => Promise<GuardedOutcome<T>>, reserveWei?: bigint) => Promise<T>;

export function guardedActionOf(approval: ApprovedLiveRecord, ledger: CountLedger): GuardedAction {
  return async (kind, attempt, action, reserveWei) => {
    if (approval.actions[ACTION_OF[kind]] !== true) throw new LiveRefusal("approval", `${kind}_not_approved`);
    ledger.reserve(kind, attempt, reserveWei);
    let done: GuardedOutcome<unknown>;
    try {
      done = await action();
    } catch (error) {
      ledger.result(kind, attempt, "unknown");
      throw error;
    }
    ledger.result(kind, attempt, done.outcome, done.wei);
    return done.value as never;
  };
}

export interface LiveStartupContext {
  readonly approval: ApprovedLiveRecord;
  readonly scope: LiveScope;
  readonly ledger: CountLedger;
  readonly guarded: GuardedAction;
}

export interface LiveStartupInput<T> {
  readonly invocation: LiveInvocation;
  /** 承認の記録（本物の入口は、リポジトリの `approval-record.ts` だけを渡す）。 */
  readonly approvalRecord: unknown;
  /** 範囲のファイルを読む（(1) の後に 1 回だけ呼ぶ。バイト列そのもの）。 */
  readonly readScope: () => Uint8Array;
  /** 設定を組む（(2) の後に呼ぶ。鍵を読まない）。 */
  readonly configOf: () => LiveConfig;
  /** (4) 数の記録を開く。 */
  readonly openLedger: (identity: LedgerIdentity) => CountLedger;
  /** (5) 鍵を読む。 */
  readonly readKeys: () => LiveKeys | Promise<LiveKeys>;
  /** (6) transport を作る（子の起動を含む）。 */
  readonly buildTransports: (context: LiveStartupContext, keys: LiveKeys) => Promise<T>;
  /**
   * b5: 確かめるだけの起動を頼むか（既定は頼まない）。(1)〜(3) は同じ。**数の記録を開く前に決まる**（レビュー 2 回目の必須 1）: (4) は、書く口
   * `openLedger` ではなく、読むだけの口 `inspectLedger` で開く。未決のある記録・止めてある記録でも、照らし合わせにも再開にも入らない。
   */
  readonly verifyOnly?: boolean;
  /** (4) の読むだけの口（確かめるだけの起動だけが使う。何も書かない: 起動の行も、再開の行も足さない）。 */
  readonly inspectLedger?: (identity: LedgerIdentity) => CountLedger;
}

/**
 * 起動の結果。`run` = 全ての段を通った（`running` に、立てたもの）。`reconcile` = **照らし合わせだけの起動**: 数の記録に未決の予約が
 * あるので、鍵を読まず、transport も作っていない（署名・送信・買い手の要求の口が無い）。できるのは、照らし合わせの行を書くことだけ。
 * `verify` = **確かめるだけの起動**（頼まれた時だけ）: 鍵を読まず、transport も作っていない。数の記録は、読むだけの口で開いてある（書く口は
 * 全て拒む）。未決のある記録・止めてある記録でも、この起動になる（照らし合わせ・再開をしない）。できるのは、読むことだけ。
 */
export type LiveStarted<T> = LiveStartupContext & ({ readonly mode: "run"; readonly running: T } | { readonly mode: "reconcile" } | { readonly mode: "verify" });

/** 起動の順を通す。拒否は `LiveRefusal`（段と符号）。 */
export async function runLiveStartup<T>(input: LiveStartupInput<T>): Promise<LiveStarted<T>> {
  // (1)
  assertLiveInvocation(input.invocation);
  // (2) 承認の記録の検査を全て通ってから、範囲のファイルを読む（未承認の間は、env の指すファイルを 1 つも開かない）。
  const { approval, scopeBytes } = approveThenReadScope(input.approvalRecord, input.readScope);
  // (3)
  const scope = parseLiveScope(scopeBytes);
  let config: LiveConfig;
  try {
    config = input.configOf();
  } catch (error) {
    throw error instanceof LiveRefusal ? error : new LiveRefusal("config", "unreadable");
  }
  assertScopeMatchesConfig(scope, config);
  // (4) 確かめるだけの起動は、**ここで決まる**（数の記録を開く前。レビュー 2 回目の必須 1）: 読むだけの口で開き、書く口は呼ばない。
  // 鍵を読まない・transport を作らない。未決・止めた記録・上限に達した記録でも、確かめるだけ（照らし合わせ・再開・新しい試みに入らない）。
  const verifyOnly = input.verifyOnly === true;
  const identity: LedgerIdentity = { scopeSha256: approval.scopeSha256, approvalId: approval.id, limits: scope.limits, resumesStop: approval.resumesStop };
  let ledger: CountLedger;
  try {
    if (verifyOnly && input.inspectLedger === undefined) throw new LiveRefusal("ledger", "inspection_unavailable");
    ledger = verifyOnly ? input.inspectLedger!(identity) : input.openLedger(identity);
  } catch (error) {
    if (error instanceof LiveRefusal) throw error;
    throw new LiveRefusal("ledger", error instanceof LedgerRefusal ? error.code : "ledger_io");
  }
  try {
    const base = { approval, scope, ledger, guarded: guardedActionOf(approval, ledger) };
    if (verifyOnly) return { ...base, mode: "verify" };
    // 未決の予約がある間は、照らし合わせだけ: 鍵を読まない・transport を作らない。
    if (ledger.unresolved().length > 0) return { ...base, mode: "reconcile" };
    // どれかの上限に達していて、新しい購入がもう 1 件もできないなら、起動しない。
    if (ledger.exhausted()) throw new LiveRefusal("ledger", "limit_reached");
    // (5)
    let keys: LiveKeys;
    try {
      keys = await input.readKeys();
    } catch (error) {
      throw error instanceof LiveRefusal ? error : new LiveRefusal("keys", "unreadable");
    }
    assertKeysMatchScope(scope, keys);
    // (6)
    const context: LiveStartupContext = base;
    let running: T;
    try {
      running = await input.buildTransports(context, keys);
    } catch (error) {
      throw error instanceof LiveRefusal ? error : new LiveRefusal("transports", "failed");
    }
    return { ...context, mode: "run", running };
  } catch (error) {
    ledger.close();
    throw error;
  }
}
