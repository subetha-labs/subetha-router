/**
 * 上流が MPP の受け渡しの rail: 探り・見積もり・大きさの上限・用意（`docs/handover-mpp-upstream-tasks.md` M-T3、設計 §4.1・§4.2・§5.1）。
 *
 * 実 TCP / TLS の fixture（実 `mppx/server` と合成の Tempo RPC）。鍵は乱数。資金は動かない。用意は鍵を呼ばない（spy 0 回）。
 */
import { Challenge, Credential } from "mppx";
import { Secp256k1 } from "ox";
import { TxEnvelopeTempo } from "ox/tempo";
import { createClient, decodeFunctionData, getAddress, http, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { Abis } from "viem/tempo";
import { tempoModerato } from "viem/tempo/chains";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";

import { createHandoverTempoRail, credentialSizeBoundOf, HANDOVER_TEMPO_LIMITS, HANDOVER_TEMPO_RPC_METHODS, maxSignedTempoTransferOf, tempoCredentialOf, tempoProofSourceOf } from "../../src/adapters/outbound/handover-tempo.js";
import { feePerGasOf, FeeEstimateError } from "../../src/adapters/outbound/mpp-dynamic.js";
import { attributionMemoOf } from "../../src/adapters/outbound/private-mpp.js";
import { HANDOVER_TEMPO_DEFAULTS, type HandoverMppProfile, type HandoverTempoConfig } from "../../src/config.js";
import { DYNAMIC_RESPONSE_LIMITS } from "../../src/net/bounded-body.js";
import { createGuardedTransport } from "../../src/net/guarded-fetch.js";
import { handoverTempoAuthorizationOf } from "../../src/core/store.js";
import { HANDOVER_TEMPO_MAX_CHALLENGE_ID_BYTES, type HandoverTempoRail, type PreparedTempoTransfer, type PrepareOutcome } from "../../src/ports/handover-outbound.js";
import type { DestinationOffer } from "../../src/ports/outbound.js";
import { dialTo, publicLookup } from "../fixtures/dynamic/dial.js";
import { MPP_FIXTURE_CHAIN_ID, MPP_FIXTURE_CURRENCY, MPP_FIXTURE_RECIPIENT, startMppUpstream, type MppUpstream } from "../fixtures/dynamic/mpp-upstream.js";
import { startTempoRpc, type TempoRpc } from "../fixtures/dynamic/tempo-rpc.js";
import { generateTestTls, type TlsMaterial } from "../fixtures/tls/generate.js";

const PROFILE_ID = "ho-usdc-mpp";
const OPERATOR_PAY_TO = "0x00000000000000000000000000000000000000b0";
const CONFIGURED_OPERATOR = "0x00000000000000000000000000000000000000c0";
const URL_A = "https://provider.test/v1/data?x=1";
const TARGET = { url: URL_A, method: "GET" as const };
const profileOf = (maxFee = "5000"): HandoverMppProfile => ({
  profileId: PROFILE_ID,
  pay: "usdc",
  entry: "usdc-mpp",
  sourceRail: "x402",
  source: { network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", decimals: 6, payTo: OPERATOR_PAY_TO },
  rail: "mpp",
  destination: { scheme: "tempo/charge", network: "eip155:42431", asset: MPP_FIXTURE_CURRENCY, decimals: 6, feeAsset: MPP_FIXTURE_CURRENCY, maxFee, feeMargin: 0 },
  par: true,
  maxUpstreamAmount: "100000",
  fee: { flat: "1000", bps: 0, min: "1000" },
});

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
  readonly rail: HandoverTempoRail;
  readonly address: Hex;
  /** 壁時計（ミリ秒）。秒の境界から 400 ms。 */
  readonly clock: { ms: number; mono: number };
  /** ブロックの時刻 − 今（秒）。 */
  readonly block: { offset: number };
  /** 元の鍵が呼ばれた回数（どの署名の関数でも）。 */
  readonly keyCalls: () => number;
  readonly nowSeconds: () => number;
  discover(): ReturnType<HandoverTempoRail["discover"]>;
  /** 探り → 最初の offer で用意。 */
  prepare(overrides?: { maxFee?: string; issueBy?: number; offer?: DestinationOffer }): Promise<PrepareOutcome>;
}

async function start(options: { tempo?: Partial<HandoverTempoConfig>; maxFee?: string } = {}): Promise<Harness> {
  const rpc = await startTempoRpc({ tls: TLS });
  closers.push(rpc.close);
  const upstream = await startMppUpstream(TLS, rpc.plainUrl);
  closers.push(upstream.close);
  const real = privateKeyToAccount(generatePrivateKey());
  let keyCalls = 0;
  const spy = <T extends (...args: never[]) => unknown>(fn: T): T =>
    ((...args: never[]) => {
      keyCalls += 1;
      return fn(...args);
    }) as T;
  const account = { ...real, sign: spy(real.sign), signMessage: spy(real.signMessage), signTransaction: spy(real.signTransaction), signTypedData: spy(real.signTypedData), signAuthorization: spy(real.signAuthorization) };
  const clock = { ms: Math.floor(Date.now() / 1000) * 1000 + 400, mono: 5_000 };
  const block = { offset: 0 };
  rpc.blockTimestamp = () => Math.floor(clock.ms / 1000) + block.offset;
  const transport = createGuardedTransport({
    allowLoopback: false,
    report: () => {},
    interfaces: () => [],
    tls: { ca: [TLS.ca] },
    lookup: (hostname, lookupOptions, callback) => publicLookup()(hostname, lookupOptions, callback),
    dialForTest: dialTo({ "provider.test": upstream.port, "other.test": rpc.port }),
    maxHeaderSize: DYNAMIC_RESPONSE_LIMITS.maxHeaderBytes,
    dns: { timeoutMs: 2_000, maxInFlight: 16 },
  });
  const client = createClient({ chain: tempoModerato, transport: http(rpc.url, { retryCount: 0 }) });
  const rail = createHandoverTempoRail(
    { chainId: MPP_FIXTURE_CHAIN_ID, account: account as never, getClient: () => client as never, mode: "pull", kind: "real-key" },
    {
      profiles: { [PROFILE_ID]: profileOf(options.maxFee) },
      tempo: { ...HANDOVER_TEMPO_DEFAULTS, ...options.tempo },
      transport,
      operatorAddresses: [CONFIGURED_OPERATOR],
      now: () => clock.ms,
      monotonicNow: () => clock.mono,
    },
  );
  const discover = (): ReturnType<HandoverTempoRail["discover"]> => rail.discover(PROFILE_ID, TARGET);
  return {
    rpc,
    upstream,
    rail,
    address: real.address,
    clock,
    block,
    keyCalls: () => keyCalls,
    nowSeconds: () => Math.floor(clock.ms / 1000),
    discover,
    prepare: async (overrides = {}) => {
      const found = await discover();
      const offer = overrides.offer ?? found.offers[0]!;
      return rail.prepare({ profileId: PROFILE_ID, offer, challenge: found.challenge, maxFee: overrides.maxFee ?? "5000", issueBy: overrides.issueBy ?? clock.ms + 60_000 });
    },
  };
}

function ok(outcome: PrepareOutcome): PreparedTempoTransfer {
  if (!outcome.ok) throw new Error(`prepare failed: ${outcome.reason}`);
  return outcome.prepared;
}

/** challenge の `request` に手を入れる。 */
const withRequest =
  (change: (request: Record<string, unknown>) => Record<string, unknown>) =>
  (challenge: Record<string, unknown>): Record<string, unknown> => ({ ...challenge, request: change(challenge["request"] as Record<string, unknown>) });
const withDetails = (extra: Record<string, unknown>) => withRequest((request) => ({ ...request, methodDetails: { ...(request["methodDetails"] as Record<string, unknown>), ...extra } }));
const expiresIn = (h: Harness, ms: number) => (challenge: Record<string, unknown>) => ({ ...challenge, expires: new Date(h.clock.ms + ms).toISOString() });

describe("探り（設計 §4.1）: pull で払える、期限のある challenge だけ", () => {
  test("実 mppx/server の challenge が候補になる。上流には未払いの要求が 1 回だけ届く", async () => {
    const h = await start();
    const found = await h.discover();
    expect(found.offers).toHaveLength(1);
    expect(found.offers[0]).toMatchObject({ scheme: "tempo/charge", network: "eip155:42431", asset: MPP_FIXTURE_CURRENCY, amount: "1000", payTo: MPP_FIXTURE_RECIPIENT, extra: { realm: "dynamic-mpp-fixture" } });
    // 条件の写し（`extra.terms`）に、challenge の id と期限は入らない（id と期限だけ違う challenge は同じ offer になる）。
    const again = await h.discover();
    expect(again.offers).toEqual(found.offers);
    expect(h.upstream.seen.challenges).toBe(2);
    h.upstream.seen.challenges = 1;
    expect(h.upstream.seen).toMatchObject({ challenges: 1, credentials: 0 });
    expect(h.rpc.methods).toEqual([]);
    expect(h.keyCalls()).toBe(0);
  });

  const outOfScope: [string, (h: Harness) => (challenge: Record<string, unknown>) => Record<string, unknown>][] = [
    ["期限が無い（no_expiry）", () => ({ expires: _expires, ...rest }) => rest],
    ["期限が過ぎている", (h) => expiresIn(h, -1)],
    ["supportedModes に pull が無い", () => withDetails({ supportedModes: ["push"] })],
    ["splits がある", () => withDetails({ splits: [{ recipient: MPP_FIXTURE_RECIPIENT, amount: "1" }] })],
    ["methodDetails に memo がある", () => withDetails({ memo: `0x${"11".repeat(32)}` })],
    ["intent が session", () => (challenge) => ({ ...challenge, intent: "session" })],
    ["method が tempo でない", () => (challenge) => ({ ...challenge, method: "solana" })],
    ["チェーンが違う", () => withDetails({ chainId: 4217 })],
    ["資産が違う", () => withRequest((request) => ({ ...request, currency: "0x20c0000000000000000000000000000000000001" }))],
    ["額が上限を超える", () => withRequest((request) => ({ ...request, amount: "100001" }))],
    ["受取先が Router の送信鍵", (h) => withRequest((request) => ({ ...request, recipient: h.address }))],
    ["受取先が USDC の専用の受取先", () => withRequest((request) => ({ ...request, recipient: OPERATOR_PAY_TO }))],
    ["受取先が設定の運用者アドレス", () => withRequest((request) => ({ ...request, recipient: CONFIGURED_OPERATOR }))],
    ["feePayer: true（AC-M14）", () => withDetails({ feePayer: true })],
    ["知らない欄が request にある", () => withRequest((request) => ({ ...request, extra: "1" }))],
  ];
  test.each(outOfScope)("候補外（AC-M6・AC-M14）: %s → offer 0 件、用意もできない、鍵 0 回", async (_name, mutation) => {
    const h = await start();
    // 陽性対照: 手を入れなければ候補になる。
    const before = await h.discover();
    expect(before.offers).toHaveLength(1);
    h.upstream.state.mutateChallenge = mutation(h);
    const found = await h.discover();
    expect(found.offers).toEqual([]);
    // 前の探りの offer を、新しい handle で用意しようとしても選べない。
    expect(await h.rail.prepare({ profileId: PROFILE_ID, offer: before.offers[0]!, challenge: found.challenge, maxFee: "5000", issueBy: h.clock.ms + 60_000 })).toEqual({ ok: false, reason: "offer_unavailable" });
    expect(h.keyCalls()).toBe(0);
  });

  test("handle は discover が作ったものだけ（写し・別の object・別のプロファイルの名前は受けない）", async () => {
    const h = await start();
    const found = await h.discover();
    const offer = found.offers[0]!;
    const args = { profileId: PROFILE_ID, offer, maxFee: "5000", issueBy: h.clock.ms + 60_000 };
    for (const forged of [structuredClone(found.challenge), { profileId: PROFILE_ID, candidates: [] }, null, undefined, "x"]) {
      expect(await h.rail.prepare({ ...args, challenge: forged })).toEqual({ ok: false, reason: "offer_unavailable" });
      expect(h.rail.sizeBound(PROFILE_ID, offer, forged)).toBeUndefined();
      await expect(h.rail.estimateFee(PROFILE_ID, offer, forged)).rejects.toBeInstanceOf(FeeEstimateError);
    }
    // offer が 1 欄でも違えば選べない。
    expect(await h.rail.prepare({ ...args, challenge: found.challenge, offer: { ...offer, amount: "999" } })).toEqual({ ok: false, reason: "offer_unavailable" });
    expect(Object.isFrozen(found.challenge)).toBe(true);
    expect(h.rpc.methods).toEqual([]);
  });
});

describe("用意（設計 §5.1）", () => {
  test("P は Router が決めた欄だけを持ち、深く不変。unsigned・signPayload・記録は P と一致。RPC は一覧の読取だけ、鍵 0 回", async () => {
    const h = await start();
    const prepared = ok(await h.prepare());
    const tx = prepared.transaction;
    expect(Object.keys(tx).sort()).toEqual(["calls", "chainId", "feeToken", "gas", "maxFeePerGas", "maxPriorityFeePerGas", "nonce", "nonceKey", "type", "validBefore"]);
    expect(tx).toMatchObject({ type: "tempo", chainId: 42431, maxPriorityFeePerGas: 1n, nonce: 0, nonceKey: 2n ** 256n - 1n, feeToken: getAddress(MPP_FIXTURE_CURRENCY) });
    expect(tx.calls).toHaveLength(1);
    expect(Object.keys(tx.calls[0]).sort()).toEqual(["data", "to", "value"]);
    expect(tx.calls[0]).toMatchObject({ to: getAddress(MPP_FIXTURE_CURRENCY), value: 0n });
    // calldata: challenge に束縛した memo の transferWithMemo。
    const decoded = decodeFunctionData({ abi: Abis.tip20, data: tx.calls[0].data });
    expect(decoded.functionName).toBe("transferWithMemo");
    expect(decoded.args).toEqual([getAddress(MPP_FIXTURE_RECIPIENT), 1000n, attributionMemoOf(prepared.challengeId, h.upstream.realm)]);
    expect((tx.calls[0].data.length - 2) / 2).toBe(HANDOVER_TEMPO_LIMITS.calldataBytes);
    // 深く不変。
    for (const frozen of [prepared, tx, tx.calls, tx.calls[0], prepared.record, prepared.record.absent, prepared.block, prepared.challenge, (prepared.challenge as { request: object }).request]) {
      expect(Object.isFrozen(frozen)).toBe(true);
    }
    expect(() => {
      (tx as { gas: bigint }).gas = 1n;
    }).toThrow(TypeError);
    // 署名の対象。
    expect(prepared.unsigned).toBe(TxEnvelopeTempo.serialize(tx as never));
    expect(prepared.signPayload).toBe(TxEnvelopeTempo.getSignPayload(tx as never));
    expect(prepared.sender).toBe(getAddress(h.address));
    // 記録（journal の行の中身）。
    expect(prepared.record).toEqual({
      rv: 1,
      network: "eip155:42431",
      chainId: 42431,
      from: getAddress(h.address),
      to: getAddress(MPP_FIXTURE_CURRENCY),
      data: tx.calls[0].data,
      value: "0",
      feeToken: getAddress(MPP_FIXTURE_CURRENCY),
      gas: tx.gas.toString(),
      maxFeePerGas: tx.maxFeePerGas.toString(),
      maxPriorityFeePerGas: "1",
      nonce: "0",
      nonceKey: `0x${"f".repeat(64)}`,
      validBefore: tx.validBefore,
      absent: ["validAfter", "accessList", "keyAuthorization", "authorizationList", "feePayerSignature"],
      unsigned: prepared.unsigned,
      signPayload: prepared.signPayload,
      challengeId: prepared.challengeId,
      challengeExpiresAtMs: prepared.challengeExpiresAtMs,
      recipient: getAddress(MPP_FIXTURE_RECIPIENT),
      amount: "1000",
      memo: attributionMemoOf(prepared.challengeId, h.upstream.realm),
    });
    expect(JSON.stringify(prepared.record)).not.toContain("signature");
    // ブロックの控え。
    expect(prepared.block).toEqual({ timestamp: h.nowSeconds(), readAtWallMs: h.clock.ms, readAtMonotonicMs: 5_000 });
    // RPC と鍵。
    expect(h.rpc.methods.length).toBeGreaterThan(0);
    for (const method of h.rpc.methods) expect(HANDOVER_TEMPO_RPC_METHODS.has(method)).toBe(true);
    expect(h.rpc.sentRaw).toEqual([]);
    expect(h.keyCalls()).toBe(0);
    expect(h.upstream.seen).toMatchObject({ challenges: 1, credentials: 0 });
  });

  test("gas cushion: gas = 見積もり + 5,000（fill の道・estimateGas に落ちる道の両方）。注文の見積もりも同じ規則で bound を出す", async () => {
    for (const fill of [true, false]) {
      const h = await start();
      h.rpc.fillTransaction = fill;
      const found = await h.discover();
      const estimate = await h.rail.estimateFee(PROFILE_ID, found.offers[0]!, found.challenge);
      const prepared = ok(await h.rail.prepare({ profileId: PROFILE_ID, offer: found.offers[0]!, challenge: found.challenge, maxFee: "5000", issueBy: h.clock.ms + 60_000 }));
      // ノードが答えた見積もり（fixture の値）に、ちょうど 5,000 を足したもの（どちらの道でも）。
      expect(prepared.transaction.gas).toBe(h.rpc.quote.gas + 5_000n);
      expect(BigInt(estimate.gas)).toBe(h.rpc.quote.gas + 5_000n);
      expect(estimate.viaFillTransaction).toBe(fill);
      // ノードが見積もりで受けた calldata は、P の calldata そのもの（仮の memo ではない）。注文の見積もりと用意の 2 回とも。
      const received = fill ? h.rpc.filled : h.rpc.estimated;
      expect(received.length).toBeGreaterThanOrEqual(2);
      for (const request of received) {
        const text = JSON.stringify(request);
        expect(text).toContain(prepared.transaction.calls[0].data.slice(2));
        expect(text).not.toContain("01".repeat(32));
      }
      expect(fill ? h.rpc.estimated : h.rpc.filled).toEqual([]);
      expect(BigInt(estimate.bound)).toBe((BigInt(estimate.gas) * BigInt(estimate.maxFeePerGas) + 10n ** 12n - 1n) / 10n ** 12n);
      for (const method of h.rpc.methods) expect(HANDOVER_TEMPO_RPC_METHODS.has(method)).toBe(true);
      expect(h.rpc.methods).toContain(fill ? "eth_fillTransaction" : "eth_estimateGas");
    }
  });

  test("単価: min(feePerGasOf(baseFee), floor(cap × 10^12 / gas))。合計は cap の内", async () => {
    const h = await start();
    const wide = ok(await h.prepare({ maxFee: "5000" })).transaction;
    expect(wide.maxFeePerGas).toBe(feePerGasOf(h.rpc.quote.baseFeePerGas));
    // cap を、baseFee は払えるが既定の単価には届かない値にする。
    const gas = wide.gas;
    const cap = (gas * (h.rpc.quote.baseFeePerGas + 1_000n) + 10n ** 12n - 1n) / 10n ** 12n;
    const tight = ok(await h.prepare({ maxFee: cap.toString() })).transaction;
    expect(tight.maxFeePerGas).toBe((cap * 10n ** 12n) / gas);
    expect(tight.maxFeePerGas).toBeLessThan(wide.maxFeePerGas);
    expect(tight.maxFeePerGas).toBeGreaterThanOrEqual(h.rpc.quote.baseFeePerGas);
    expect((tight.gas * tight.maxFeePerGas + 10n ** 12n - 1n) / 10n ** 12n).toBeLessThanOrEqual(cap);
  });

  test("fee_over_cap（AC-M8）: cap では baseFee を払えない → 用意は失敗、鍵 0 回。cap が設定の上限を超えるものは受けない", async () => {
    const h = await start();
    const gas = ok(await h.prepare()).transaction.gas;
    const tooSmall = (gas * h.rpc.quote.baseFeePerGas) / 10n ** 12n - 1n;
    expect(await h.prepare({ maxFee: tooSmall.toString() })).toEqual({ ok: false, reason: "fee_over_cap" });
    expect(await h.prepare({ maxFee: "0" })).toEqual({ ok: false, reason: "fee_over_cap" });
    expect(await h.prepare({ maxFee: "5001" })).toEqual({ ok: false, reason: "offer_unavailable" });
    expect(await h.prepare({ maxFee: "0x10" })).toEqual({ ok: false, reason: "offer_unavailable" });
    expect(h.keyCalls()).toBe(0);
  });

  test("validBefore の 3 つの最小（AC-M3）: (a) 今 + 寿命", async () => {
    const h = await start();
    const prepared = ok(await h.prepare());
    // (b) = 今 + 600 秒ほど、(c) = 今 + 285。
    expect(prepared.transaction.validBefore).toBe(h.nowSeconds() + 240);
    expect(prepared.expiresAtMs).toBe((h.nowSeconds() + 240) * 1000);
  });

  test("validBefore の 3 つの最小（AC-M3）: (b) challenge の期限（秒は切り捨て）。expiresAt は challenge の期限そのもの", async () => {
    const h = await start();
    // 今は秒の境界 + 400 ms。期限 = 今 + 200,300 ms → 境界 + 200,700 ms → 切り捨てて 今の秒 + 200。
    h.upstream.state.mutateChallenge = expiresIn(h, 200_300);
    const prepared = ok(await h.prepare());
    expect(prepared.challengeExpiresAtMs).toBe(h.clock.ms + 200_300);
    expect(prepared.transaction.validBefore).toBe(h.nowSeconds() + 200);
    expect(prepared.expiresAtMs).toBe((h.nowSeconds() + 200) * 1000);
    // 期限がちょうど秒の境界なら、その秒。
    h.upstream.state.mutateChallenge = expiresIn(h, 199_600);
    const exact = ok(await h.prepare());
    expect(exact.transaction.validBefore).toBe(h.nowSeconds() + 200);
    expect(exact.expiresAtMs).toBe(exact.challengeExpiresAtMs);
  });

  test("block time bound — validBefore の 3 つの最小（AC-M3）: (c) ブロックの時刻 + 300 − 余白", async () => {
    const h = await start({ tempo: { credentialLifetimeSeconds: 285 } });
    // ブロックが 20 秒古い（許容 30 秒の内）: (a) = 今 + 285、(c) = 今 − 20 + 300 − 15 = 今 + 265。
    h.block.offset = -20;
    const prepared = ok(await h.prepare());
    expect(prepared.transaction.validBefore).toBe(h.nowSeconds() + 265);
    expect(prepared.transaction.validBefore).toBeLessThanOrEqual(prepared.block.timestamp + 300);
    expect(prepared.block.timestamp).toBe(h.nowSeconds() - 20);
    // ブロックが先（+20 秒）なら (a) が最小。
    h.block.offset = 20;
    expect(ok(await h.prepare()).transaction.validBefore).toBe(h.nowSeconds() + 285);
  });

  test("chain_time_unavailable（AC-M3）: ブロックを読めない・時刻が無い・ずれが許容の外（古い・先）→ 失敗、鍵 0 回。許容ちょうどは通る", async () => {
    const h = await start();
    h.block.offset = -31;
    expect(await h.prepare()).toEqual({ ok: false, reason: "chain_time_unavailable" });
    h.block.offset = 31;
    expect(await h.prepare()).toEqual({ ok: false, reason: "chain_time_unavailable" });
    h.block.offset = -30;
    expect((await h.prepare()).ok).toBe(true);
    h.block.offset = 30;
    expect((await h.prepare()).ok).toBe(true);
    h.block.offset = 0;
    h.rpc.blockTimestamp = 0;
    expect(await h.prepare()).toEqual({ ok: false, reason: "chain_time_unavailable" });
    expect(h.keyCalls()).toBe(0);
  });

  test("P の単価と時刻は、見積もりの後の読取（2 回目）だけから決める。2 回目が読めなければ chain_time_unavailable", async () => {
    const h = await start();
    const first = h.rpc.quote.baseFeePerGas;
    const second = first + 12_345n;
    const blockReads = (): number => h.rpc.methods.filter((method) => method === "eth_getBlockByNumber").length;
    // 1 回目（見積もりの中の読取）: 今の baseFee・今の時刻。2 回目（用意の読取）: 別の baseFee・7 秒古い時刻。
    h.rpc.blockTimestamp = () => {
      if (blockReads() % 2 === 1) return h.nowSeconds();
      h.rpc.quote.baseFeePerGas = second;
      return h.nowSeconds() - 7;
    };
    const prepared = ok(await h.prepare());
    expect(blockReads()).toBe(2);
    expect(prepared.block.timestamp).toBe(h.nowSeconds() - 7);
    expect(prepared.transaction.maxFeePerGas).toBe(feePerGasOf(second));
    expect(prepared.transaction.maxFeePerGas).not.toBe(feePerGasOf(first));

    // 2 回目の読取だけが失敗する。
    const failing = await start();
    const reads = (): number => failing.rpc.methods.filter((method) => method === "eth_getBlockByNumber").length;
    failing.rpc.blockTimestamp = () => {
      // 1 回目の応答を返したあとは、読取が失敗する。
      failing.rpc.failBlock = true;
      return failing.nowSeconds();
    };
    expect(await failing.prepare()).toEqual({ ok: false, reason: "chain_time_unavailable" });
    expect(reads()).toBe(2);
    expect(failing.keyCalls()).toBe(0);
  });

  test("ブロックを読めない（RPC の失敗）→ 見積もりも取れず失敗、鍵 0 回", async () => {
    const h = await start();
    h.rpc.failBlock = true;
    const outcome = await h.prepare();
    expect(outcome.ok).toBe(false);
    expect(["fee_estimate_unavailable", "chain_time_unavailable"]).toContain((outcome as { reason: string }).reason);
    expect(h.keyCalls()).toBe(0);
  });

  test("credential_lifetime（AC-M3）: 残りが最小値に足りない → 失敗。ちょうどは通る。発行の期限を過ぎていれば用意しない", async () => {
    const h = await start();
    // 期限 = 今 + 120,599 ms → validBefore = 今の秒 + 120 → 残り = 120,000 − 400 = 119,600 ms < 120,000。
    h.upstream.state.mutateChallenge = expiresIn(h, 120_599);
    expect(await h.prepare()).toEqual({ ok: false, reason: "credential_lifetime" });
    // 期限 = 今 + 120,600 ms → 秒の境界 + 121,000 → validBefore = 今の秒 + 121 → 残り 120,600 ms。
    h.upstream.state.mutateChallenge = expiresIn(h, 120_600);
    expect((await h.prepare()).ok).toBe(true);
    h.upstream.state.mutateChallenge = undefined;
    expect(await h.prepare({ issueBy: h.clock.ms })).toEqual({ ok: false, reason: "credential_lifetime" });
    expect((await h.prepare({ issueBy: h.clock.ms + 1 })).ok).toBe(true);
    expect(h.keyCalls()).toBe(0);
  });
});

describe("大きさの上限（設計 §4.2、AC-M13 の見積もり）", () => {
  const SENDER = "0x00000000000000000000000000000000000000a1";
  const challengeFor = async (h: Harness): Promise<unknown> => {
    const prepared = ok(await h.prepare());
    return prepared.challenge;
  };

  test("proofSource と credential の形は SDK と同じ", async () => {
    const Proof = (await import("../../node_modules/mppx/dist/tempo/Proof.js")) as { proofSource(p: { address: string; chainId: number }): string };
    expect(tempoProofSourceOf(SENDER, 42431)).toBe(Proof.proofSource({ address: SENDER, chainId: 42431 }));
    const h = await start();
    const challenge = await challengeFor(h);
    const raw = maxSignedTempoTransferOf(42431);
    const value = tempoCredentialOf(challenge, raw, SENDER, 42431);
    expect(value.startsWith("Payment ")).toBe(true);
    const parsed = Credential.deserialize(value) as unknown as { challenge: { id: string }; payload: unknown; source: string };
    expect(parsed.payload).toEqual({ signature: raw, type: "transaction" });
    expect(parsed.source).toBe(`did:pkh:eip155:42431:${SENDER}`);
    expect(parsed.challenge.id).toBe((challenge as { id: string }).id);
    expect(value).toMatch(/^[\x21-\x7e ]+$/);
  });

  test("size bound: 最大の取引は、署名なし 214 バイト・署名つき 282 バイト（設計のレビューの値）", () => {
    const signed = maxSignedTempoTransferOf(42431);
    expect((signed.length - 2) / 2).toBe(282);
    const { signature: _signature, from: _from, ...unsigned } = TxEnvelopeTempo.deserialize(signed as never) as Record<string, unknown>;
    expect((TxEnvelopeTempo.serialize(unsigned as never).length - 2) / 2).toBe(214);
  });

  test("size bound: 各欄が最大の P に実際の鍵で署名した credential の長さ ≤ 見積もり（RLP の前置きが変わる長さ・base64url の 3 バイトの境界）", async () => {
    const h = await start();
    const challenge = await challengeFor(h);
    const key = generatePrivateKey();
    const sender = privateKeyToAccount(key).address;
    const bound = credentialSizeBoundOf(challenge, sender, 42431);
    const sign = (tx: Record<string, unknown>): Hex => {
      const signature = Secp256k1.sign({ payload: TxEnvelopeTempo.getSignPayload(tx as never), privateKey: key });
      return TxEnvelopeTempo.serialize(tx as never, { signature: { type: "secp256k1", signature } } as never) as Hex;
    };
    const max = { type: "tempo", chainId: 42431, calls: [{ to: `0x${"ff".repeat(20)}`, data: `0x${"ff".repeat(100)}`, value: 0n }], gas: 30_000_000n, maxFeePerGas: 2n ** 64n - 1n, maxPriorityFeePerGas: 1n, nonce: 0n, nonceKey: 2n ** 256n - 1n, validBefore: 2 ** 40 - 1, feeToken: `0x${"ff".repeat(20)}` };
    const lengths = new Set<number>();
    // 欄の長さを 1 バイトずつ変える（RLP の前置き・base64url の 3 バイトの境界をまたぐ）。
    for (const gas of [1n, 255n, 256n, 65_535n, 65_536n, 2n ** 24n - 1n, 30_000_000n]) {
      for (const maxFeePerGas of [1n, 2n ** 8n, 2n ** 32n, 2n ** 56n - 1n, 2n ** 56n, 2n ** 64n - 1n]) {
        for (const validBefore of [1, 2 ** 31, 2 ** 32, 2 ** 40 - 1]) {
          const length = Buffer.byteLength(tempoCredentialOf(challenge, sign({ ...max, gas, maxFeePerGas, validBefore }), sender, 42431));
          expect(length).toBeLessThanOrEqual(bound);
          lengths.add(length);
        }
      }
    }
    // 境界をまたいでいる（長さが 1 通りでない）。最大の欄は見積もりにちょうど届く（署名の r・s に先頭の 0 が無いとき）か、数バイト短い。
    expect(lengths.size).toBeGreaterThan(3);
    expect(bound - Math.max(...lengths)).toBeLessThan(8);
  });

  test("size bound: 乱数の P（最大の内）と実際の鍵で、実際 ≤ 見積もり", async () => {
    const h = await start();
    const challenge = await challengeFor(h);
    const random = (bits: number): bigint => BigInt(`0x${Buffer.from(crypto.getRandomValues(new Uint8Array(Math.ceil(bits / 8)))).toString("hex")}`) % 2n ** BigInt(bits);
    for (let i = 0; i < 200; i += 1) {
      const key = generatePrivateKey();
      const sender = privateKeyToAccount(key).address;
      const tx = {
        type: "tempo",
        chainId: 42431,
        calls: [{ to: `0x${random(160).toString(16).padStart(40, "0")}`, data: `0x${random(800).toString(16).padStart(200, "0")}`, value: 0n }],
        gas: (random(25) % 30_000_000n) + 1n,
        maxFeePerGas: random(64),
        maxPriorityFeePerGas: 1n,
        nonce: 0n,
        nonceKey: 2n ** 256n - 1n,
        validBefore: Number(random(40)),
        feeToken: `0x${random(160).toString(16).padStart(40, "0")}`,
      };
      const signature = Secp256k1.sign({ payload: TxEnvelopeTempo.getSignPayload(tx as never), privateKey: key });
      const raw = TxEnvelopeTempo.serialize(tx as never, { signature: { type: "secp256k1", signature } } as never) as Hex;
      expect(Buffer.byteLength(tempoCredentialOf(challenge, raw, sender, 42431))).toBeLessThanOrEqual(credentialSizeBoundOf(challenge, sender, 42431));
    }
  });

  test("size bound: 見積もりが maxCredentialBytes を超える challenge は候補から外す。sizeBound は rail の値と同じ", async () => {
    const h = await start();
    const found = await h.discover();
    const bound = h.rail.sizeBound(PROFILE_ID, found.offers[0]!, found.challenge)!;
    expect(bound).toBeGreaterThan(1_024);
    expect(bound).toBeLessThanOrEqual(HANDOVER_TEMPO_DEFAULTS.maxCredentialBytes);
    expect(ok(await h.prepare()).sizeBound).toBe(bound);
    // 上限をちょうどにすると残り、1 だけ下げると外れる。
    const exact = await start({ tempo: { maxCredentialBytes: bound } });
    expect((await exact.discover()).offers).toHaveLength(1);
    const below = await start({ tempo: { maxCredentialBytes: bound - 1 } });
    expect((await below.discover()).offers).toEqual([]);
    // 長い opaque を持つ challenge は長さが増え、既定の上限でも外れる。
    const long = await start();
    long.upstream.state.mutateChallenge = (challenge) => ({ ...challenge, description: "x".repeat(4_000) });
    expect((await long.discover()).offers).toEqual([]);
  });

  test("record round trip: 用意の記録は、store の行の検査（厳密な形）をそのまま通る。id が行の上限より長い challenge は候補にしない", async () => {
    const h = await start();
    const prepared = ok(await h.prepare());
    // journal に書く形（JSON の往復の後）でも読める。
    const parsed = handoverTempoAuthorizationOf(JSON.parse(JSON.stringify(prepared.record)));
    expect(parsed).toEqual(prepared.record);
    expect(prepared.record.data.startsWith("0x95777d59")).toBe(true);
    // id の長さ: 上限ちょうどは候補に残り、記録も通る。1 だけ長いと候補から外れる（注文を作らないので、支払いの後に記録が書けなくなることは無い）。
    const exact = await start();
    exact.upstream.state.mutateChallenge = (challenge) => ({ ...challenge, id: "i".repeat(HANDOVER_TEMPO_MAX_CHALLENGE_ID_BYTES) });
    const found = await exact.discover();
    expect(found.offers).toHaveLength(1);
    const exactPrepared = ok(await exact.rail.prepare({ profileId: PROFILE_ID, offer: found.offers[0]!, challenge: found.challenge, maxFee: "5000", issueBy: exact.clock.ms + 60_000 }));
    expect(exactPrepared.record.challengeId).toHaveLength(HANDOVER_TEMPO_MAX_CHALLENGE_ID_BYTES);
    expect(handoverTempoAuthorizationOf(JSON.parse(JSON.stringify(exactPrepared.record)))).toEqual(exactPrepared.record);
    const long = await start();
    long.upstream.state.mutateChallenge = (challenge) => ({ ...challenge, id: "i".repeat(HANDOVER_TEMPO_MAX_CHALLENGE_ID_BYTES + 1) });
    expect((await long.discover()).offers).toEqual([]);
  });

  test("size bound: 用意は最大を超える欄を持つ P を作らない（gas が 30,000,000 を超える見積もり → 失敗、ちょうどは通る）", async () => {
    const h = await start({ maxFee: "100000000" });
    h.rpc.quote.gas = HANDOVER_TEMPO_LIMITS.maxGas - 5_000n + 1n;
    expect(await h.prepare({ maxFee: "100000000" })).toEqual({ ok: false, reason: "fee_over_cap" });
    const found = await h.discover();
    await expect(h.rail.estimateFee(PROFILE_ID, found.offers[0]!, found.challenge)).rejects.toBeInstanceOf(FeeEstimateError);
    h.rpc.quote.gas = HANDOVER_TEMPO_LIMITS.maxGas - 5_000n;
    const prepared = ok(await h.prepare({ maxFee: "100000000" }));
    expect(prepared.transaction.gas).toBe(HANDOVER_TEMPO_LIMITS.maxGas);
    expect((prepared.unsigned.length - 2) / 2).toBeLessThanOrEqual(214);
    expect(h.keyCalls()).toBe(0);
  });
});

describe("size bound: 用意が守る各欄の最大（設計 §4.2）", () => {
  test("maxFeePerGas < 2^64: 2^64 以上になる baseFee では用意も注文の見積もりも失敗。直前の baseFee は通る", async () => {
    const huge = "9000000000000000";
    // feePerGasOf(b) < 2^64 を満たす最大の b。
    let below = ((2n ** 64n - 2n) * 10n) / 24n;
    while (feePerGasOf(below + 1n) < 2n ** 64n) below += 1n;
    while (feePerGasOf(below) >= 2n ** 64n) below -= 1n;
    expect(feePerGasOf(below)).toBeLessThan(2n ** 64n);
    expect(feePerGasOf(below + 1n)).toBeGreaterThanOrEqual(2n ** 64n);

    const h = await start({ maxFee: huge });
    h.rpc.quote.baseFeePerGas = below;
    const prepared = ok(await h.prepare({ maxFee: huge }));
    expect(prepared.transaction.maxFeePerGas).toBe(feePerGasOf(below));
    expect(prepared.transaction.maxFeePerGas).toBeLessThan(2n ** 64n);
    const found = await h.discover();
    expect(BigInt((await h.rail.estimateFee(PROFILE_ID, found.offers[0]!, found.challenge)).maxFeePerGas)).toBe(feePerGasOf(below));

    h.rpc.quote.baseFeePerGas = below + 1n;
    expect(await h.prepare({ maxFee: huge })).toEqual({ ok: false, reason: "fee_over_cap" });
    const again = await h.discover();
    await expect(h.rail.estimateFee(PROFILE_ID, again.offers[0]!, again.challenge)).rejects.toBeInstanceOf(FeeEstimateError);
    expect(h.keyCalls()).toBe(0);
  });

  test("validBefore < 2^40: challenge の期限（SDK が解析できる最大は 9999 年）が先に縛るので、2^40 には届かない", async () => {
    // 用意の中の `validBefore >= 2^40` の検査は、ここを通らない入力からは到達できない二重の守り。到達できないことを確かめる:
    // (b) = floor(challenge の期限 / 1000) ≤ 9999 年の末 < 2^40。
    const limit = 2 ** 40;
    const lastSecond = Math.floor(Date.UTC(9999, 11, 31, 23, 59, 59) / 1000);
    expect(lastSecond).toBeLessThan(limit);
    const h = await start();
    // 10000 年以降の期限（拡張形式の ISO 8601）は、SDK が challenge ごと解析しない → 候補にならない。
    h.upstream.state.mutateChallenge = (challenge) => ({ ...challenge, expires: new Date((limit + 10_000) * 1000).toISOString() });
    await expect(h.discover()).rejects.toThrow("handover mpp probe rejected: undecodable");
    // 9999 年の末の期限で、時計がその直前でも、validBefore は期限の秒を超えない。
    h.upstream.state.mutateChallenge = (challenge) => ({ ...challenge, expires: new Date(lastSecond * 1000).toISOString() });
    h.clock.ms = (lastSecond - 200) * 1000 + 400;
    const prepared = ok(await h.prepare({ issueBy: h.clock.ms + 60_000 }));
    expect(prepared.transaction.validBefore).toBe(lastSecond);
    expect(prepared.transaction.validBefore).toBeLessThan(limit);
    expect(h.keyCalls()).toBe(0);
  });
});

// `Challenge` は型の確認のためだけに読む（fixture の challenge が SDK の形であること）。
test("fixture の challenge は SDK が解析できる形", async () => {
  const h = await start();
  const prepared = ok(await h.prepare());
  expect(() => Challenge.serialize(prepared.challenge as never)).not.toThrow();
});
