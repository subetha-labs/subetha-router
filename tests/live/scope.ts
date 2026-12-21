/**
 * 承認された範囲のファイル（P-T14c）の形（タスク P-T14b の b4。`docs/mainnet-public-i1-tasks.md` の「P-T14 の範囲の案」の表を写したもの）。
 *
 * - 起動のたびに、渡されたファイルのバイト列そのものの sha256 を、承認の記録の値と比べる（`approval.ts`）。その後でここが形を確かめ、深く凍らせた写しを返す。
 * - 知らない欄・欠けた欄・型の違う値は拒む。値は誤りの文に出さない（符号だけ）。
 * - 見本は `scope.example.json`（アドレスと host は明らかな偽物）。**本物の範囲のファイルはリポジトリに置かない**。
 */
import { createHash } from "node:crypto";

import { LiveRefusal } from "./refusal.js";

export interface LiveScopeLimits {
  /** 成功の件数の上限。 */
  readonly maxSuccesses: number;
  /** 購入の試みの上限（成功と失敗を合わせて）。 */
  readonly maxAttempts: number;
  readonly maxBuyerSignatures: number;
  readonly maxRouterSignatures: number;
  readonly maxSends: number;
  /** gas の支出の上限（wei の 10 進）。 */
  readonly maxGasSpendWei: string;
}

export interface LiveScopeOperator {
  /** 事業者の名前（記録する値。2 つの事業者は名前が違うこと）。 */
  readonly name: string;
  /** その事業者の RPC の host（小文字）。 */
  readonly hosts: readonly string[];
}

export interface LiveScope {
  readonly v: 1;
  readonly chain: 84532;
  readonly limits: LiveScopeLimits;
  /** 上流（D7）: origin・path・受取先のアドレスそのもの・額そのもの。 */
  readonly upstream: { readonly origin: string; readonly path: string; readonly payTo: string; readonly amount: string };
  /** 1 件の額（最小単位の 10 進）。 */
  readonly amounts: { readonly upstream: string; readonly fee: string; readonly buyerPayment: string };
  /** 届け出たアドレス（小文字）。 */
  readonly addresses: { readonly buyer: string; readonly routerSigner: string; readonly gasSigner: string; readonly recipient: string };
  /** RPC: 承認した 2 つの事業者と、送信用・証拠用の事業者の名前（別の事業者であること）。 */
  readonly rpc: { readonly operators: readonly [LiveScopeOperator, LiveScopeOperator]; readonly send: string; readonly evidence: string };
  /** 入口の listen（loopback だけ）。 */
  readonly entry: { readonly bind: "127.0.0.1" };
  /** 買い手に知らせる公開の origin（https で loopback でない。listen する先とは別）。 */
  readonly publicOrigin: string;
}

const refuse = (code: string): LiveRefusal => new LiveRefusal("config", `scope_${code}`);

function isPlain(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** ちょうどこの欄だけを持つ素の object。 */
function exact(value: unknown, keys: readonly string[], code: string): Record<string, unknown> {
  if (!isPlain(value)) throw refuse(code);
  const own = Object.keys(value);
  if (own.length !== keys.length || own.some((key) => !keys.includes(key))) throw refuse(code);
  return value;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO = `0x${"0".repeat(40)}`;
const AMOUNT = /^[1-9][0-9]{0,30}$/;
const AMOUNT_OR_ZERO = /^(?:0|[1-9][0-9]{0,30})$/;
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const IPV4 = /^[0-9]+(?:\.[0-9]+){3}$/;

function addressOf(value: unknown, code: string): string {
  if (typeof value !== "string" || !ADDRESS.test(value) || value.toLowerCase() === ZERO) throw refuse(code);
  return value.toLowerCase();
}

function positiveInt(value: unknown, code: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 1_000_000) throw refuse(code);
  return value;
}

/** loopback の名前か（`localhost`・`*.localhost`）。IP の形は host の形の検査で落ちる。 */
export function isLoopbackName(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost");
}

/** RPC・上流・公開の origin の host: 小文字の DNS の名前。IP の形・loopback の名前・末尾の点は拒む。 */
function hostOf(value: unknown, code: string): string {
  if (typeof value !== "string" || !HOST.test(value) || IPV4.test(value) || isLoopbackName(value)) throw refuse(code);
  return value;
}

/** `https://<host>` ちょうど（port・path・query・userinfo・末尾の `/` なし）。 */
function httpsOriginOf(value: unknown, code: string): string {
  if (typeof value !== "string" || !value.startsWith("https://")) throw refuse(code);
  hostOf(value.slice("https://".length), code);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw refuse(code);
  }
  if (url.origin !== value || url.port !== "" || url.username !== "" || url.password !== "") throw refuse(code);
  return value;
}

/** 事業者を比べる名前（前後の空白なし、大文字小文字を問わない）。 */
export function operatorKeyOf(name: string): string {
  return name.toLowerCase();
}

/** host の末尾の 2 つの label（同じ事業者の別の host を、別の事業者として書いた範囲を拒むための粗い手がかり）。 */
function siteOf(host: string): string {
  return host.split(".").slice(-2).join(".");
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const inner of Object.values(value as Record<string, unknown>)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

/** 範囲のファイルのバイト列そのものの sha256（小文字の hex）。 */
export function scopeSha256Of(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * 範囲のファイルを読む。形を全て確かめ、深く凍らせた写しを返す（渡された bytes・途中の object は残さない）。
 * 拒否は `LiveRefusal("config", "scope_<欄>")`。
 */
export function parseLiveScope(bytes: Uint8Array): LiveScope {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw refuse("unreadable");
  }
  const top = exact(raw, ["v", "chain", "limits", "upstream", "amounts", "addresses", "rpc", "entry", "publicOrigin"], "fields");
  if (top["v"] !== 1) throw refuse("version");
  // chain: 84532 だけ（8453 は入口が先に拒む。ここでも拒む）。
  if (top["chain"] !== 84532) throw refuse("chain");

  const l = exact(top["limits"], ["maxSuccesses", "maxAttempts", "maxBuyerSignatures", "maxRouterSignatures", "maxSends", "maxGasSpendWei"], "limits");
  const limits: LiveScopeLimits = {
    maxSuccesses: positiveInt(l["maxSuccesses"], "limits"),
    maxAttempts: positiveInt(l["maxAttempts"], "limits"),
    maxBuyerSignatures: positiveInt(l["maxBuyerSignatures"], "limits"),
    maxRouterSignatures: positiveInt(l["maxRouterSignatures"], "limits"),
    maxSends: positiveInt(l["maxSends"], "limits"),
    maxGasSpendWei: typeof l["maxGasSpendWei"] === "string" && AMOUNT.test(l["maxGasSpendWei"]) ? l["maxGasSpendWei"] : ((): never => { throw refuse("limits"); })(),
  };
  if (limits.maxSuccesses > limits.maxAttempts) throw refuse("limits");

  const u = exact(top["upstream"], ["origin", "path", "payTo", "amount"], "upstream");
  const path = u["path"];
  if (typeof path !== "string" || !/^\/[A-Za-z0-9._~\-/]*$/.test(path) || path.includes("//") || (path !== "/" && path.endsWith("/")) || path.split("/").some((segment) => segment === "." || segment === "..")) throw refuse("upstream");
  if (typeof u["amount"] !== "string" || !AMOUNT.test(u["amount"])) throw refuse("upstream");
  const upstream = { origin: httpsOriginOf(u["origin"], "upstream"), path, payTo: addressOf(u["payTo"], "upstream"), amount: u["amount"] };

  const a = exact(top["amounts"], ["upstream", "fee", "buyerPayment"], "amounts");
  if (typeof a["upstream"] !== "string" || !AMOUNT.test(a["upstream"]) || typeof a["fee"] !== "string" || !AMOUNT_OR_ZERO.test(a["fee"]) || typeof a["buyerPayment"] !== "string" || !AMOUNT.test(a["buyerPayment"])) throw refuse("amounts");
  const amounts = { upstream: a["upstream"], fee: a["fee"], buyerPayment: a["buyerPayment"] };
  // 上流の額は 1 つ。買い手の支払い = 上流の額 + 手数料。
  if (amounts.upstream !== upstream.amount || BigInt(amounts.upstream) + BigInt(amounts.fee) !== BigInt(amounts.buyerPayment)) throw refuse("amounts");

  const d = exact(top["addresses"], ["buyer", "routerSigner", "gasSigner", "recipient"], "addresses");
  const addresses = { buyer: addressOf(d["buyer"], "addresses"), routerSigner: addressOf(d["routerSigner"], "addresses"), gasSigner: addressOf(d["gasSigner"], "addresses"), recipient: addressOf(d["recipient"], "addresses") };
  // 4 つのアドレスと上流の受取先は、互いに全て別。
  const all = [addresses.buyer, addresses.routerSigner, addresses.gasSigner, addresses.recipient, upstream.payTo];
  if (new Set(all).size !== all.length) throw refuse("addresses");

  const r = exact(top["rpc"], ["operators", "send", "evidence"], "rpc");
  const list = r["operators"];
  if (!Array.isArray(list) || list.length !== 2) throw refuse("rpc_operators");
  const operators = list.map((entry: unknown): LiveScopeOperator => {
    const o = exact(entry, ["name", "hosts"], "rpc_operators");
    const name = o["name"];
    if (typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}[A-Za-z0-9.]$/.test(name)) throw refuse("rpc_operators");
    const hosts = o["hosts"];
    if (!Array.isArray(hosts) || hosts.length === 0 || hosts.length > 16) throw refuse("rpc_operators");
    const checked = hosts.map((host: unknown) => hostOf(host, "rpc_operators"));
    if (new Set(checked).size !== checked.length) throw refuse("rpc_operators");
    return { name, hosts: checked };
  }) as [LiveScopeOperator, LiveScopeOperator];
  // 2 つの事業者は名前が違い、host を共有しない。host の末尾の 2 つの label が同じものも拒む（同じ事業者の別の host を別の事業者として書かせない）。
  if (operatorKeyOf(operators[0].name) === operatorKeyOf(operators[1].name)) throw refuse("rpc_same_operator_name");
  if (operators[0].hosts.some((host) => operators[1].hosts.includes(host))) throw refuse("rpc_same_operator");
  const sites = operators.map((operator) => new Set(operator.hosts.map(siteOf)));
  if ([...sites[0]!].some((site) => sites[1]!.has(site))) throw refuse("rpc_same_operator");
  const send = r["send"];
  const evidence = r["evidence"];
  if (typeof send !== "string" || typeof evidence !== "string") throw refuse("rpc_roles");
  const names = operators.map((operator) => operator.name);
  if (!names.includes(send) || !names.includes(evidence)) throw refuse("rpc_roles");
  // 送信用と証拠用は別の事業者（同じ事業者の中の別の host では通さない）。
  if (operatorKeyOf(send) === operatorKeyOf(evidence)) throw refuse("rpc_same_operator");

  const e = exact(top["entry"], ["bind"], "entry");
  if (e["bind"] !== "127.0.0.1") throw refuse("entry_not_loopback");

  const publicOrigin = httpsOriginOf(top["publicOrigin"], "public_origin");

  return deepFreeze<LiveScope>({ v: 1, chain: 84532, limits, upstream, amounts, addresses, rpc: { operators, send, evidence }, entry: { bind: "127.0.0.1" }, publicOrigin });
}

/** 役（送信・証拠）の事業者。 */
export function operatorOf(scope: LiveScope, role: "send" | "evidence"): LiveScopeOperator {
  const name = scope.rpc[role];
  return scope.rpc.operators.find((operator) => operator.name === name)!;
}

/** この実行で上流に送ってよい、ただ 1 つの URL（origin と path ちょうど。query なし）。 */
export function upstreamUrlOf(scope: LiveScope): string {
  return `${scope.upstream.origin}${scope.upstream.path}`;
}

/**
 * Router が買い手に示す 402 の `resource.url`（b5 の買い手の道具が、署名の前に確かめる）: 公開の origin と、入口の決まった path ちょうど。
 * 注文の値と上流の URL は、買い手が要求する path の側にある（`gate.ts` の `liveEntryPathOf`。道具は、範囲から自分で組んだ path だけを要求する）。
 */
export function buyerResourceUrlOf(scope: LiveScope): string {
  return `${scope.publicOrigin}/x402/v1/handover/usdc`;
}

/**
 * 見た offer（上流のもの・Router が買い手に示すもの）が範囲と同じか。違う欄の符号か `undefined`。`usdc` は、束の USDC の contract。
 *
 * **offer の欄を、どこが確かめるか**（この関数は、b5 の買い手の道具が、払う前に使う。Router と子の検査の代わりではない）:
 * - `scheme`（`exact` だけ）: ここ。Router（`src/adapters/outbound/x402-dynamic.ts` の `checkDynamicX402Offer`）。
 * - `network`: ここ。Router（同じ関数。プロファイルの network）。子の起動（`child.ts` の (3): 子の network が束のもの）。
 *   署名の許し（`permit.ts`: 署名する値の `chainId` を束ねる）。
 * - `asset`: ここ。Router（同じ関数。プロファイルの asset）。署名の許し（署名する値の `verifyingContract` を束ねる）。
 * - `payTo`: ここ。Router（承認した上流の一覧の受取先: 起動の時に範囲と比べる `startup.ts` の `upstreamListProblemOf`）。
 *   署名の許し（署名する値の `to` を束ねる）。送信の許し（calldata の受取先を束ねる）。
 * - `amount`: ここ（範囲の額ちょうど）。Router（同じ関数。額の上限）。署名の許し・送信の許し（額ちょうどを束ねる）。
 * - `maxTimeoutSeconds`: ここでは見ない。Router（同じ関数。形と上限）。署名の許しの規則（署名の終わりが、今から
 *   `LIVE_MAX_AUTHORIZATION_VALIDITY_SECONDS` 秒以内）。
 * - `extra`（EIP-712 の domain の名前・版）: ここでは見ない。Router（プロファイルの domain）。許しは束ねない（違う domain の署名は、
 *   本物の token では通らない）。
 * - `resource`・上流の URL: ここでは見ない。入口の門（`gate.ts`: 注文の path が範囲の URL ちょうど）。Router（承認した上流の一覧の
 *   origin と path）。署名の許し（許しの URL が、子の範囲の URL と同じ）。
 */
export function offerProblemOf(
  scope: LiveScope,
  side: "upstream" | "buyer",
  offer: { readonly scheme: unknown; readonly network: unknown; readonly asset: unknown; readonly payTo: unknown; readonly amount: unknown },
  usdc: string,
): "scheme" | "network" | "asset" | "pay_to" | "amount" | undefined {
  if (offer.scheme !== "exact") return "scheme";
  if (offer.network !== `eip155:${String(scope.chain)}`) return "network";
  if (typeof offer.asset !== "string" || !ADDRESS.test(offer.asset) || offer.asset.toLowerCase() !== usdc.toLowerCase()) return "asset";
  const payTo = side === "upstream" ? scope.upstream.payTo : scope.addresses.recipient;
  if (typeof offer.payTo !== "string" || !ADDRESS.test(offer.payTo) || offer.payTo.toLowerCase() !== payTo) return "pay_to";
  if (offer.amount !== (side === "upstream" ? scope.upstream.amount : scope.amounts.buyerPayment)) return "amount";
  return undefined;
}
