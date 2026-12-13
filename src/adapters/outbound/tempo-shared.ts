/**
 * Tempo（MPP `tempo/charge`）の pull の経路が共有する部品（`docs/handover-mpp-upstream-tasks.md` M-T2）。
 *
 * 秘匿購入の rail（`private-mpp.ts`）から切り出したもので、挙動は同じ。上流が MPP の受け渡しの rail（`handover-tempo.ts`）も同じ部品を使う:
 * - 未払いの探り（402 の `WWW-Authenticate` を実 SDK に解析させ、検査を通った challenge だけを上流の順で返す）
 * - 能力の client から、守られた transport に乗せ直した RPC の送り口を作る（素の http transport でなければ使わない）
 * - 一覧にあるメソッドだけを通す読取の guard
 *
 * 有料の要求を送る関数・署名する関数は持たない。
 */

import { Challenge, Constants } from "mppx";
import { createClient as createViemClient, type Client } from "viem";

import { DYNAMIC_RESPONSE_LIMITS } from "../../net/bounded-body.js";
import { discardBody, type GuardedTransport } from "../../net/guarded-fetch.js";
import { guardedRpcTransport } from "../../net/guarded-rpc.js";
import { parseUpstreamUrl } from "../../net/upstream-url.js";
import type { DestinationOffer, MppTempoCapability, UpstreamTarget } from "../../ports/outbound.js";
import { chainFor, checkDynamicMppChallenge, plainHttpTransportOf, TempoSigningRefusedError, withDeadline, type MppChallengeProfile } from "./mpp-dynamic.js";

/** 検査を通った challenge と、その条件（offer）。 */
export interface TempoCandidate {
  readonly challenge: Challenge.Challenge;
  readonly offer: DestinationOffer;
  /** challenge の期限（ミリ秒）。無ければ `undefined`。 */
  readonly expiresAt: number | undefined;
}

export interface ReadTempoCandidatesArgs {
  readonly transport: GuardedTransport;
  readonly denyHosts: readonly string[];
  readonly unpaidTimeoutMs: number;
  readonly now: () => number;
  readonly profile: MppChallengeProfile;
  /** 運用者自身のアドレス（そこへ払う challenge は候補にしない）。 */
  readonly operatorAddresses: readonly string[];
  readonly target: UpstreamTarget;
  readonly ctx: { readonly routeId: string; readonly operation: string };
  /** 失敗の文の頭（`private mpp probe`・`handover mpp probe`）。 */
  readonly label: string;
  /** 真なら、期限の無い challenge を候補にしない。 */
  readonly requireExpiry?: boolean;
}

/** 本文に依存しない未払いの探り（GET、または `{}` の POST）。pull で払える challenge だけを上流の順で返す。本文は読まずに捨てる。 */
export async function readTempoCandidates(args: ReadTempoCandidatesArgs): Promise<TempoCandidate[]> {
  const { target, label } = args;
  const parsed = parseUpstreamUrl(target.url, { denyHosts: args.denyHosts });
  if (!parsed.ok) throw new Error(`${label} rejected: url`);
  const method = target.method ?? "GET";
  const init: RequestInit =
    method === "POST"
      ? { method: "POST", headers: { "content-type": "application/json" }, body: target.body ?? "{}", redirect: "error", signal: AbortSignal.timeout(args.unpaidTimeoutMs) }
      : { method: "GET", redirect: "error", signal: AbortSignal.timeout(args.unpaidTimeoutMs) };
  const response = await args.transport.fetch(target.url, init, { ...args.ctx });
  const header = response.headers.get(Constants.Headers.wwwAuthenticate);
  discardBody(response);
  if (response.status !== 402) throw new Error(`${label} rejected: status`);
  if (header === null || header === "") throw new Error(`${label} rejected: no_header`);
  let challenges: readonly Challenge.Challenge[];
  try {
    // 実 SDK に解析させる。1 つでも形が壊れていれば全体を使わない。
    challenges = Challenge.deserializeList(header);
  } catch {
    throw new Error(`${label} rejected: undecodable`);
  }
  if (challenges.length > DYNAMIC_RESPONSE_LIMITS.maxOffers) throw new Error(`${label} rejected: too_many_offers`);
  const candidates: TempoCandidate[] = [];
  for (const challenge of challenges) {
    const check = checkDynamicMppChallenge(challenge, args.profile, args.operatorAddresses, target.url, args.now(), {
      mode: "pull",
      method,
      ...(args.requireExpiry === true ? { requireExpiry: true } : {}),
    });
    if (check.ok) candidates.push({ challenge, offer: check.offer, expiresAt: check.expiresAt });
  }
  return candidates;
}

export interface GuardedTempoRpc {
  /** 守られた transport に乗った JSON-RPC の送り口（1 回の要求に期限つき、再試行なし）。 */
  readonly request: (method: string, params?: unknown) => Promise<unknown>;
  readonly chain: NonNullable<Client["chain"]>;
}

/**
 * 能力の client から RPC の送り口を作る。素の http transport でなければ、どこへ出るか保証できないので `undefined`（呼び出し側が
 * `destination_capability_unsupported` にする）。能力側の account は載せない。能力が client を返すのを待つのにも期限を付ける。
 */
export async function guardedTempoRpcOf(args: {
  readonly capability: Pick<MppTempoCapability, "getClient">;
  readonly transport: GuardedTransport;
  readonly chainId: number;
  readonly rpcTimeoutMs: number;
  readonly ctx: { readonly routeId: string; readonly operation: string };
}): Promise<GuardedTempoRpc | undefined> {
  const { rpcTimeoutMs } = args;
  const client = await withDeadline(Promise.resolve(args.capability.getClient({ chainId: args.chainId })), rpcTimeoutMs);
  const plain = plainHttpTransportOf(client);
  const chain = chainFor(client, args.chainId);
  if (plain === undefined || chain === undefined) return undefined;
  const guarded = createViemClient({
    chain,
    transport: guardedRpcTransport(args.transport, plain.url, () => ({ ...args.ctx }), {
      fetchOptions: plain.fetchOptions,
      retryCount: 0,
      timeout: Math.min(plain.timeout ?? rpcTimeoutMs, rpcTimeoutMs),
    }),
  });
  const send = guarded.request.bind(guarded) as (a: { method: string; params?: unknown }, o?: Record<string, unknown>) => Promise<unknown>;
  return {
    chain,
    request: (method, params) => withDeadline(send(params === undefined ? { method } : { method, params }, { retryCount: 0 }), rpcTimeoutMs + 1_000),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 読取専用の RPC guard: `allowedMethods` に列挙したメソッドだけを、`params` の JSON 写しで送る。送出・署名・`wallet_*`・未知のメソッドは
 * 例外なく、**接続の前に**拒否し、予算（`deadlineMs`）を過ぎたら出さない。
 */
export function allowlistedRpcRequestOf(
  send: (method: string, params?: unknown) => Promise<unknown>,
  policy: { readonly allowedMethods: ReadonlySet<string>; readonly now: () => number; readonly deadlineMs: number; readonly refusal: string },
): (raw: unknown) => Promise<unknown> {
  return async (raw: unknown): Promise<unknown> => {
    const method: unknown = isRecord(raw) ? raw["method"] : undefined;
    if (typeof method !== "string" || !policy.allowedMethods.has(method)) {
      throw new TempoSigningRefusedError(policy.refusal);
    }
    if (policy.now() >= policy.deadlineMs) {
      throw new TempoSigningRefusedError("destination_rpc_budget_exhausted");
    }
    let params: unknown;
    try {
      const given: unknown = (raw as Record<string, unknown>)["params"];
      params = given === undefined ? undefined : (JSON.parse(JSON.stringify(given)) as unknown);
    } catch {
      throw new TempoSigningRefusedError("destination_rpc_request_refused");
    }
    return send(method, params);
  };
}
