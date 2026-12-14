/**
 * 共有の関数の選択肢（`docs/handover-mpp-upstream-tasks.md` M-T2、設計 §4.1・§4.3）。既定は今の挙動のまま。
 *
 * - `checkDynamicMppChallenge` の `requireExpiry`
 * - 見積りの読取（`estimateTempoTransferFee`）の `allowedMethods` と calldata の引数
 * - 探り（`readTempoCandidates`）と、一覧だけを通す RPC の guard（`allowlistedRpcRequestOf`）
 *
 * 実 TCP / TLS の fixture（実 `mppx/server` と合成の Tempo RPC）。鍵は乱数。資金は動かない。
 */
import https from "node:https";
import type { AddressInfo } from "node:net";

import { Challenge } from "mppx";
import { createClient, encodeFunctionData, http, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Abis } from "viem/tempo";
import { tempoModerato } from "viem/tempo/chains";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";

import { checkDynamicMppChallenge, estimateTempoTransferFee, FeeEstimateError, feePerGasOf, TempoSigningRefusedError, type MppChallengeProfile } from "../../src/adapters/outbound/mpp-dynamic.js";
import { attributionMemoOf } from "../../src/adapters/outbound/private-mpp.js";
import { allowlistedRpcRequestOf, readTempoCandidates } from "../../src/adapters/outbound/tempo-shared.js";
import { DYNAMIC_RESPONSE_LIMITS } from "../../src/net/bounded-body.js";
import { createGuardedTransport, type GuardedTransport } from "../../src/net/guarded-fetch.js";
import { dialTo, publicLookup } from "../fixtures/dynamic/dial.js";
import { MPP_FIXTURE_CHAIN_ID, MPP_FIXTURE_CURRENCY, MPP_FIXTURE_RECIPIENT, startMppUpstream, type MppUpstream } from "../fixtures/dynamic/mpp-upstream.js";
import { startTempoRpc, type TempoRpc } from "../fixtures/dynamic/tempo-rpc.js";
import { generateTestTls, type TlsMaterial } from "../fixtures/tls/generate.js";

const PROFILE: MppChallengeProfile = { destination: { scheme: "tempo/charge", network: `eip155:${MPP_FIXTURE_CHAIN_ID}`, asset: MPP_FIXTURE_CURRENCY }, maxUpstreamAmount: "100000" };
const URL_A = "https://provider.test/v1/data?x=1";
/** 受け渡しの口の見積りが通す RPC（設計 §4.3）。 */
const HANDOVER_ESTIMATE_METHODS: ReadonlySet<string> = new Set(["eth_chainId", "eth_getBlockByNumber", "eth_estimateGas", "eth_fillTransaction"]);

let TLS: TlsMaterial;
const closers: (() => Promise<void>)[] = [];
beforeAll(() => {
  TLS = generateTestTls();
});
afterAll(() => TLS.cleanup());
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

interface Harness {
  readonly rpc: TempoRpc;
  readonly upstream: MppUpstream;
  readonly transport: GuardedTransport;
  readonly gate: { admitted: number };
  readonly address: Hex;
  estimate(options?: { allowedMethods?: ReadonlySet<string>; data?: Hex }): ReturnType<typeof estimateTempoTransferFee>;
}

async function start(): Promise<Harness> {
  const rpc = await startTempoRpc({ tls: TLS });
  closers.push(rpc.close);
  const upstream = await startMppUpstream(TLS, rpc.plainUrl);
  closers.push(upstream.close);
  const account = privateKeyToAccount(generatePrivateKey());
  const gate = { admitted: 0 };
  const transport = createGuardedTransport({
    allowLoopback: false,
    report: () => {},
    interfaces: () => [],
    tls: { ca: [TLS.ca] },
    lookup: (hostname, lookupOptions, callback) => publicLookup()(hostname, lookupOptions, callback),
    dialForTest: dialTo({ "provider.test": upstream.port, "other.test": rpc.port }),
    maxHeaderSize: DYNAMIC_RESPONSE_LIMITS.maxHeaderBytes,
    dns: { timeoutMs: 2_000, maxInFlight: 16 },
    admit: () => {
      gate.admitted += 1;
      return { release: () => {} };
    },
  });
  const client = createClient({ chain: tempoModerato, transport: http(rpc.url, { retryCount: 0 }) });
  const realData = encodeFunctionData({ abi: Abis.tip20, functionName: "transferWithMemo", args: [MPP_FIXTURE_RECIPIENT as Hex, 1000n, attributionMemoOf("challenge-id-1", "dynamic-mpp-fixture")] });
  return {
    rpc,
    upstream,
    transport,
    gate,
    address: account.address,
    estimate: (options = {}) =>
      estimateTempoTransferFee({
        capability: { account: account as never, getClient: () => client as never },
        transport,
        chainId: MPP_FIXTURE_CHAIN_ID,
        asset: MPP_FIXTURE_CURRENCY as Hex,
        feeToken: MPP_FIXTURE_CURRENCY as Hex,
        data: options.data ?? realData,
        routeId: "ho-usdc-mpp",
        estimateRpcTimeoutMs: 3_000,
        estimateRpcBudgetMs: 6_000,
        now: Date.now,
        ...(options.allowedMethods === undefined ? {} : { allowedMethods: options.allowedMethods }),
      }),
  };
}

const challengeOf = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
  id: "challenge-id-1",
  realm: "provider.test",
  method: "tempo",
  intent: "charge",
  request: { amount: "1000", currency: MPP_FIXTURE_CURRENCY, recipient: MPP_FIXTURE_RECIPIENT, methodDetails: { chainId: MPP_FIXTURE_CHAIN_ID } },
  expires: new Date(Date.now() + 600_000).toISOString(),
  ...overrides,
});

describe("checkDynamicMppChallenge の requireExpiry（設計 §4.1）", () => {
  test("no_expiry: 期限の無い challenge は、選択肢ありで落ち、なしで通る（今の挙動）", () => {
    const { expires: _expires, ...withoutExpiry } = challengeOf();
    const pull = { mode: "pull", method: "GET" } as const;
    expect(checkDynamicMppChallenge(withoutExpiry, PROFILE, [], URL_A, Date.now(), { ...pull, requireExpiry: true })).toEqual({ ok: false, reason: "no_expiry" });
    expect(checkDynamicMppChallenge(withoutExpiry, PROFILE, [], URL_A, Date.now(), pull)).toMatchObject({ ok: true, expiresAt: undefined });
    expect(checkDynamicMppChallenge(withoutExpiry, PROFILE, [], URL_A, Date.now(), { ...pull, requireExpiry: false })).toMatchObject({ ok: true });
    // 既定（push）でも同じ。
    expect(checkDynamicMppChallenge(withoutExpiry, PROFILE, [], URL_A, Date.now())).toMatchObject({ ok: true });
  });

  test("期限のある challenge は、選択肢の有無に依らず同じ結果（期限の値を返す）。過ぎた期限は expired のまま", () => {
    const now = Date.now();
    const challenge = challengeOf();
    const plain = checkDynamicMppChallenge(challenge, PROFILE, [], URL_A, now, { mode: "pull" });
    const required = checkDynamicMppChallenge(challenge, PROFILE, [], URL_A, now, { mode: "pull", requireExpiry: true });
    expect(required).toEqual(plain);
    expect(required).toMatchObject({ ok: true, expiresAt: Date.parse(challenge["expires"] as string) });
    const past = challengeOf({ expires: new Date(now - 1).toISOString() });
    expect(checkDynamicMppChallenge(past, PROFILE, [], URL_A, now, { mode: "pull", requireExpiry: true })).toEqual({ ok: false, reason: "expired" });
  });
});

describe("見積りの読取の allowlist と calldata（設計 §4.3）", () => {
  test("allowlist: 受け渡しの口の一覧で、実際の calldata の見積りが通る（fill の道）。RPC は一覧の内だけ", async () => {
    const h = await start();
    const estimate = await h.estimate({ allowedMethods: HANDOVER_ESTIMATE_METHODS });
    expect(estimate.viaFillTransaction).toBe(true);
    expect(BigInt(estimate.gas)).toBe(h.rpc.quote.gas);
    expect(BigInt(estimate.maxFeePerGas)).toBe(feePerGasOf(h.rpc.quote.baseFeePerGas));
    expect(h.rpc.methods.length).toBeGreaterThan(0);
    for (const method of h.rpc.methods) expect(HANDOVER_ESTIMATE_METHODS.has(method)).toBe(true);
    // 見積りに渡したのは、実際の memo の calldata。
    expect(JSON.stringify(h.rpc.filled.at(-1))).toContain(attributionMemoOf("challenge-id-1", "dynamic-mpp-fixture").slice(2));
  });

  test("allowlist: fill の無いノードでは eth_estimateGas に落ち、その道でも一覧の内だけ", async () => {
    const h = await start();
    h.rpc.fillTransaction = false;
    const estimate = await h.estimate({ allowedMethods: HANDOVER_ESTIMATE_METHODS });
    expect(estimate.viaFillTransaction).toBe(false);
    expect(h.rpc.methods).toContain("eth_estimateGas");
    for (const method of h.rpc.methods) expect(HANDOVER_ESTIMATE_METHODS.has(method)).toBe(true);
  });

  test("allowlist: 一覧に無いメソッドは接続の前に拒否する（fill の道: fill を一覧から外す → fill は RPC に届かず、estimateGas に落ちる）", async () => {
    const h = await start();
    const withoutFill = new Set([...HANDOVER_ESTIMATE_METHODS].filter((method) => method !== "eth_fillTransaction"));
    const estimate = await h.estimate({ allowedMethods: withoutFill });
    expect(estimate.viaFillTransaction).toBe(false);
    expect(h.rpc.methods).not.toContain("eth_fillTransaction");
    expect(h.rpc.methods).toContain("eth_estimateGas");
  });

  test("allowlist: 一覧に無いメソッドは接続の前に拒否する（estimateGas に落ちる道: 両方を外す → 見積りは失敗し、どちらも RPC に届かない）", async () => {
    const h = await start();
    h.rpc.fillTransaction = false;
    const blockOnly = new Set(["eth_chainId", "eth_getBlockByNumber"]);
    await expect(h.estimate({ allowedMethods: blockOnly })).rejects.toBeInstanceOf(FeeEstimateError);
    expect(h.rpc.methods).not.toContain("eth_estimateGas");
    expect(h.rpc.methods).not.toContain("eth_fillTransaction");
    for (const method of h.rpc.methods) expect(blockOnly.has(method)).toBe(true);
  });

  test("allowlist: 空の一覧では 1 つも RPC に届かない（門の admit も 0）", async () => {
    const h = await start();
    await expect(h.estimate({ allowedMethods: new Set() })).rejects.toBeInstanceOf(FeeEstimateError);
    expect(h.rpc.methods).toEqual([]);
    expect(h.gate.admitted).toBe(0);
  });

  test("一覧を渡さなければ今と同じ（署名・送金系だけを拒否。見積りは通る）", async () => {
    const h = await start();
    const estimate = await h.estimate();
    expect(estimate.viaFillTransaction).toBe(true);
    expect(h.rpc.methods.some((method) => method.startsWith("eth_send"))).toBe(false);
  });
});

describe("探りと RPC の guard（tempo-shared）", () => {
  test("readTempoCandidates: 実 mppx/server の challenge を pull の候補として返す（期限つき）。requireExpiry でも同じ", async () => {
    const h = await start();
    const args = { transport: h.transport, denyHosts: [], unpaidTimeoutMs: 5_000, now: Date.now, profile: PROFILE, operatorAddresses: [h.address], target: { url: URL_A, method: "GET" as const }, ctx: { routeId: "ho", operation: "probe" }, label: "handover mpp probe" };
    const [candidate] = await readTempoCandidates({ ...args, requireExpiry: true });
    expect(candidate).toBeDefined();
    expect(candidate!.offer).toMatchObject({ scheme: "tempo/charge", amount: "1000", payTo: MPP_FIXTURE_RECIPIENT, asset: MPP_FIXTURE_CURRENCY });
    expect(candidate!.expiresAt).toBeGreaterThan(Date.now());
    expect(h.upstream.seen).toMatchObject({ challenges: 1, credentials: 0 });
  });

  test("readTempoCandidates: no_expiry — 期限を外した challenge は requireExpiry で候補から落ち、なしで残る", async () => {
    const h = await start();
    h.upstream.state.mutateChallenge = (challenge) => {
      const { expires: _expires, ...rest } = challenge;
      return rest;
    };
    const args = { transport: h.transport, denyHosts: [], unpaidTimeoutMs: 5_000, now: Date.now, profile: PROFILE, operatorAddresses: [h.address], target: { url: URL_A, method: "GET" as const }, ctx: { routeId: "ho", operation: "probe" }, label: "handover mpp probe" };
    expect(await readTempoCandidates({ ...args, requireExpiry: true })).toEqual([]);
    const kept = await readTempoCandidates(args);
    expect(kept).toHaveLength(1);
    expect(kept[0]!.expiresAt).toBeUndefined();
  });

  test("readTempoCandidates: 拒否するホストは、接続の前に名前つきの失敗（url）", async () => {
    const h = await start();
    const args = { transport: h.transport, denyHosts: ["provider.test"], unpaidTimeoutMs: 5_000, now: Date.now, profile: PROFILE, operatorAddresses: [], target: { url: URL_A, method: "GET" as const }, ctx: { routeId: "ho", operation: "probe" }, label: "handover mpp probe" };
    await expect(readTempoCandidates(args)).rejects.toThrow("handover mpp probe rejected: url");
    expect(h.upstream.seen.challenges).toBe(0);
  });

  test("readTempoCandidates: 402 でない応答（status）・402 でヘッダなし（no_header）・解析できないヘッダ（undecodable）・多すぎる challenge（too_many_offers）は、名前つきの失敗", async () => {
    // 応答を自由に決められる上流（TLS は fixture の証明書）。
    let reply: { status: number; headers: Record<string, string> } = { status: 200, headers: {} };
    let hits = 0;
    const server = https.createServer({ key: TLS.provider.key, cert: TLS.provider.cert }, (_request, response) => {
      hits += 1;
      response.writeHead(reply.status, reply.headers);
      response.end("{}");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const transport = createGuardedTransport({
      allowLoopback: false,
      report: () => {},
      interfaces: () => [],
      tls: { ca: [TLS.ca] },
      lookup: (hostname, lookupOptions, callback) => publicLookup()(hostname, lookupOptions, callback),
      dialForTest: dialTo({ "provider.test": port }),
      maxHeaderSize: DYNAMIC_RESPONSE_LIMITS.maxHeaderBytes,
      dns: { timeoutMs: 2_000, maxInFlight: 16 },
    });
    const args = { transport, denyHosts: [], unpaidTimeoutMs: 5_000, now: Date.now, profile: PROFILE, operatorAddresses: [], target: { url: URL_A, method: "GET" as const }, ctx: { routeId: "ho", operation: "probe" }, label: "handover mpp probe" };
    const one = Challenge.serialize(challengeOf({ request: { amount: "1000", currency: MPP_FIXTURE_CURRENCY, recipient: MPP_FIXTURE_RECIPIENT, methodDetails: { chainId: MPP_FIXTURE_CHAIN_ID, supportedModes: ["pull"] } } }) as never);

    // 陽性対照: 同じ上流が正しい 402 を返せば候補になる。
    reply = { status: 402, headers: { "www-authenticate": one } };
    expect(await readTempoCandidates(args)).toHaveLength(1);

    reply = { status: 200, headers: { "www-authenticate": one } };
    await expect(readTempoCandidates(args)).rejects.toThrow("handover mpp probe rejected: status");
    reply = { status: 402, headers: {} };
    await expect(readTempoCandidates(args)).rejects.toThrow("handover mpp probe rejected: no_header");
    reply = { status: 402, headers: { "www-authenticate": "Payment not-a-challenge" } };
    await expect(readTempoCandidates(args)).rejects.toThrow("handover mpp probe rejected: undecodable");
    reply = { status: 402, headers: { "www-authenticate": Array.from({ length: DYNAMIC_RESPONSE_LIMITS.maxOffers + 1 }, () => one).join(", ") } };
    await expect(readTempoCandidates(args)).rejects.toThrow("handover mpp probe rejected: too_many_offers");
    expect(hits).toBe(5);
  });

  test("allowlistedRpcRequestOf: 一覧の外・形の違う要求・期限の後は、送り口を呼ばずに拒否する。params は JSON の写し", async () => {
    const sent: { method: string; params: unknown }[] = [];
    let nowMs = 1_000;
    const guard = allowlistedRpcRequestOf(
      async (method, params) => {
        sent.push({ method, params });
        return "ok";
      },
      { allowedMethods: new Set(["eth_chainId", "eth_getBlockByNumber"]), now: () => nowMs, deadlineMs: 2_000, refusal: "handover_rpc_method_refused" },
    );
    const given = { nested: [1, { a: 2 }] };
    await expect(guard({ method: "eth_getBlockByNumber", params: [given] })).resolves.toBe("ok");
    expect(sent).toEqual([{ method: "eth_getBlockByNumber", params: [{ nested: [1, { a: 2 }] }] }]);
    expect((sent[0]!.params as unknown[])[0]).not.toBe(given);
    for (const refused of [{ method: "eth_sendRawTransaction", params: ["0x"] }, { method: "eth_estimateGas" }, { method: 5 }, null, "eth_chainId"]) {
      await expect(guard(refused)).rejects.toBeInstanceOf(TempoSigningRefusedError);
    }
    await expect(guard({ method: "eth_chainId", params: [1n] })).rejects.toBeInstanceOf(TempoSigningRefusedError);
    nowMs = 2_000;
    await expect(guard({ method: "eth_chainId" })).rejects.toBeInstanceOf(TempoSigningRefusedError);
    expect(sent).toHaveLength(1);
  });
});
