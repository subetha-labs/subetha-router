/**
 * 上流が MPP の受け渡しの署名口と credential の組み立て（`docs/handover-mpp-upstream-tasks.md` M-T4a、設計 §5.2・§5.3 の前半）。
 *
 * 実 TCP / TLS の fixture（実 `mppx/server` と合成の Tempo RPC）。鍵は乱数。資金は動かない。
 * まず正しい署名の往復（実 `mppx/server` が受ける）を置き、そのうえで要求の欄ごとの改変・記録の失敗・時計・2 回目の呼び出しを確かめる。
 */
import { Challenge, Constants, Credential, Receipt } from "mppx";
import { Mppx, tempo } from "mppx/client";
import { Address, Secp256k1 } from "ox";
import { TxEnvelopeTempo } from "ox/tempo";
import { createClient, getAddress, http, keccak256, type Hex } from "viem";
import { tempoModerato } from "viem/tempo/chains";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";

import { HANDOVER_TEMPO_RPC_METHODS, tempoCredentialOf } from "../../src/adapters/outbound/handover-tempo.js";
import { builtinPrototypesPristine, createPreparedTempoSigner, HANDOVER_TEMPO_SIGN_LIMITS, requestMatchesPrepared, type PreparedTempoSigner } from "../../src/adapters/outbound/handover-tempo-signer.js";
import { TempoSigningRefusedError } from "../../src/adapters/outbound/mpp-dynamic.js";
import type { HandoverTempoAuthorizationRecord, PreparedTempoTransfer } from "../../src/ports/handover-outbound.js";
import { MPP_FIXTURE_CURRENCY } from "../fixtures/dynamic/mpp-upstream.js";
import { generateTestTls, type TlsMaterial } from "../fixtures/tls/generate.js";
import { requestOf, startTempoHarness, type TempoHarness } from "./handover-tempo-helpers.js";

let TLS: TlsMaterial;
const closers: (() => Promise<void>)[] = [];
beforeAll(() => {
  TLS = generateTestTls();
});
afterAll(() => TLS.cleanup());
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});

interface Signing {
  readonly signer: PreparedTempoSigner;
  /** `beforeSign` が受けた記録（順に）。 */
  readonly records: HandoverTempoAuthorizationRecord[];
}

function signerFor(
  h: TempoHarness,
  prepared: PreparedTempoTransfer,
  options: { during?: () => void | Promise<void>; fail?: boolean; issueBy?: number; minCredentialLifetimeMs?: number } = {},
): Signing {
  const records: HandoverTempoAuthorizationRecord[] = [];
  const signer = createPreparedTempoSigner({
    account: h.account as never,
    prepared,
    beforeSign: async (record) => {
      records.push(record);
      await options.during?.();
      if (options.fail === true) throw new Error("journal append failed");
    },
    now: h.now,
    monotonicNow: h.monotonicNow,
    issueBy: options.issueBy ?? h.clock.ms + 60_000,
    limits: { minCredentialLifetimeMs: options.minCredentialLifetimeMs ?? 120_000 },
  });
  return { signer, records };
}

/** 署名済みの取引から、署名を除いた取引と送金元を取り出す。 */
function openRaw(raw: Hex): { unsigned: Record<string, unknown>; sender: string } {
  const { signature, from: _from, ...unsigned } = TxEnvelopeTempo.deserialize(raw as never) as Record<string, unknown> & { signature: { signature: unknown } };
  const sender = getAddress(Address.fromPublicKey(Secp256k1.recoverPublicKey({ payload: TxEnvelopeTempo.getSignPayload(unsigned as never), signature: signature.signature as never })));
  return { unsigned, sender };
}

describe("正しい署名の往復", () => {
  test("P そのものを渡すと、記録 → 鍵の呼び出しが 1 回ずつ。署名は P のもので、credential は実 mppx/server に通る（領収の参照 = keccak256(raw)）", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const rpcBefore = h.rpc.methods.length;
    const { signer, records } = signerFor(h, prepared);
    const raw = await signer.sign(prepared.transaction);
    // 鍵は 1 回、記録は 1 回で、用意の記録そのもの。署名口は RPC を呼ばない。
    expect(h.keyCalls()).toBe(1);
    expect(records).toEqual([prepared.record]);
    expect(h.rpc.methods.length).toBe(rpcBefore);
    // 鍵に渡った取引は P と同じ欄・同じ値で、P とは別の object。
    expect(h.signedTransactions).toHaveLength(1);
    expect(h.signedTransactions[0]).toEqual(requestOf(prepared));
    expect(h.signedTransactions[0]).not.toBe(prepared.transaction);
    // 署名は P の signPayload に対するもので、送金元は Router の鍵。
    const opened = openRaw(raw);
    expect(TxEnvelopeTempo.getSignPayload(opened.unsigned as never)).toBe(prepared.signPayload);
    expect(opened.sender).toBe(prepared.sender);
    // credential を別の接続から実 mppx/server に出す。
    const value = tempoCredentialOf(prepared.challenge, raw, prepared.sender, prepared.transaction.chainId);
    expect(Buffer.byteLength(value)).toBeLessThanOrEqual(prepared.sizeBound);
    const paid = await h.submit(value);
    expect(paid.status).toBe(200);
    const receipt = Receipt.deserialize(String(paid.headers["payment-receipt"])) as unknown as { reference: string };
    expect(receipt.reference).toBe(keccak256(raw));
    // 送出したのは上流（Router ではない）。送られた raw は Router が署名したものそのまま。
    expect(h.rpc.sentRaw).toEqual([raw]);
    expect(h.rpc.lastSender?.toLowerCase()).toBe(prepared.sender.toLowerCase());
    expect(h.upstream.seen).toMatchObject({ credentials: 1, verified: 1, rejected: 0 });
    // 全経路の RPC のうち、Router が出したもの（送出の前まで）は一覧の内。
    for (const method of h.rpc.methods.slice(0, rpcBefore)) expect(HANDOVER_TEMPO_RPC_METHODS.has(method)).toBe(true);
  });

  test("要求は P と同じ値の別の object でもよい（address の大文字小文字は問わない）", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const request = requestOf(prepared);
    request["feeToken"] = (request["feeToken"] as string).toLowerCase();
    (request["calls"] as { to: string }[])[0]!.to = MPP_FIXTURE_CURRENCY.toUpperCase().replace("0X", "0x");
    expect(requestMatchesPrepared(request, prepared)).toBe(true);
    const raw = await signerFor(h, prepared).signer.sign(request);
    expect(openRaw(raw).sender).toBe(prepared.sender);
    expect(h.keyCalls()).toBe(1);
  });
});

describe("mutation table: 要求が P と 1 欄でも違えば、記録も鍵の呼び出しも 0 回（AC-M7 の前半）", () => {
  type Mutation = (request: Record<string, unknown>, call: Record<string, unknown>) => void;
  const OTHER = "0x0000000000000000000000000000000000000bad";
  const table: [string, Mutation][] = [
    ["受取先（calldata）", (_r, call) => (call["data"] = (call["data"] as string).replace(/0b22/, "0b23"))],
    ["額（calldata）", (_r, call) => (call["data"] = (call["data"] as string).replace(/3e8(?=[0-9a-f]{64}$)/, "3e9"))],
    ["memo（calldata の末尾）", (_r, call) => (call["data"] = `${(call["data"] as string).slice(0, -2)}${(call["data"] as string).endsWith("00") ? "01" : "00"}`)],
    ["calldata を伸ばす", (_r, call) => (call["data"] = `${call["data"] as string}00`)],
    ["資産（call の to）", (_r, call) => (call["to"] = OTHER)],
    ["feeToken", (r) => (r["feeToken"] = OTHER)],
    ["ガスの上限 +1", (r) => (r["gas"] = (r["gas"] as bigint) + 1n)],
    ["ガスの上限 −1", (r) => (r["gas"] = (r["gas"] as bigint) - 1n)],
    ["ガスの上限が number", (r) => (r["gas"] = Number(r["gas"]))],
    ["単価 +1", (r) => (r["maxFeePerGas"] = (r["maxFeePerGas"] as bigint) + 1n)],
    ["priority 2", (r) => (r["maxPriorityFeePerGas"] = 2n)],
    ["nonce 1", (r) => (r["nonce"] = 1)],
    ["nonce が bigint の 0", (r) => (r["nonce"] = 0n)],
    ["nonceKey（expiring でない）", (r) => (r["nonceKey"] = 0n)],
    ["nonceKey が文字列", (r) => (r["nonceKey"] = "expiring")],
    ["validBefore +1", (r) => (r["validBefore"] = (r["validBefore"] as number) + 1)],
    ["validBefore −1", (r) => (r["validBefore"] = (r["validBefore"] as number) - 1)],
    ["validBefore が bigint", (r) => (r["validBefore"] = BigInt(r["validBefore"] as number))],
    ["チェーン", (r) => (r["chainId"] = 4217)],
    ["type", (r) => (r["type"] = "eip1559")],
    ["呼び出しの追加", (r, call) => (r["calls"] = [call, { ...call }])],
    ["呼び出しを空に", (r) => (r["calls"] = [])],
    ["呼び出しが配列でない", (r, call) => (r["calls"] = { 0: call, length: 1 })],
    ["配列に余分な鍵", (r) => ((r["calls"] as unknown as Record<string, unknown>)["extra"] = 1)],
    ["value 1", (_r, call) => (call["value"] = 1n)],
    ["value が無い", (_r, call) => delete call["value"]],
    ["call に余分な欄", (_r, call) => (call["gas"] = 1n)],
    ["validAfter を足す", (r) => (r["validAfter"] = 1)],
    ["accessList を足す", (r) => (r["accessList"] = [])],
    ["keyAuthorization を足す", (r) => (r["keyAuthorization"] = undefined)],
    ["authorizationList を足す", (r) => (r["authorizationList"] = [])],
    ["feePayerSignature を足す", (r) => (r["feePayerSignature"] = null)],
    ["肩代わりの印（feePayer: true）を足す", (r) => (r["feePayer"] = true)],
    ["from を足す", (r) => (r["from"] = OTHER)],
    ["symbol の鍵を足す", (r) => ((r as Record<symbol, unknown>)[Symbol("x")] = 1)],
    ["feeToken を削る", (r) => delete r["feeToken"]],
    ["validBefore を削る", (r) => delete r["validBefore"]],
    ["nonceKey を削る", (r) => delete r["nonceKey"]],
    ["gas を削る", (r) => delete r["gas"]],
  ];
  test.each(table)("%s", async (_name, mutate) => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    // 陽性対照: 手を入れない写しは一致する。
    expect(requestMatchesPrepared(requestOf(prepared), prepared)).toBe(true);
    const request = requestOf(prepared);
    const before = JSON.stringify(request, (_key, value: unknown) => (typeof value === "bigint" ? `${value.toString()}n` : value));
    mutate(request, (request["calls"] as Record<string, unknown>[])[0] ?? {});
    // 表の各行が、実際に要求を変えている（symbol の鍵は JSON に出ないので別に見る）。
    const after = JSON.stringify(request, (_key, value: unknown) => (typeof value === "bigint" ? `${value.toString()}n` : value));
    expect(after !== before || Object.getOwnPropertySymbols(request).length > 0 || Object.keys(request).length !== Object.keys(requestOf(prepared)).length || Object.keys(request["calls"] as object).length !== 1).toBe(true);
    const { signer, records } = signerFor(h, prepared);
    await expect(signer.sign(request)).rejects.toBeInstanceOf(TempoSigningRefusedError);
    expect(records).toEqual([]);
    expect(h.keyCalls()).toBe(0);
  });

  test("mutation table: 要求でないもの（null・文字列・配列・読むと投げる object・直列化済みの文字列）も 0 回", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const throwing = new Proxy(requestOf(prepared), {
      get(target, key, receiver) {
        if (key === "gas") throw new Error("boom");
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    for (const request of [null, undefined, "tempo", [requestOf(prepared)], throwing, prepared.unsigned, 1]) {
      const { signer, records } = signerFor(h, prepared);
      await expect(signer.sign(request)).rejects.toBeInstanceOf(TempoSigningRefusedError);
      expect(records).toEqual([]);
    }
    expect(h.keyCalls()).toBe(0);
  });

  test("mutation table: 読むたびに値が変わる要求（1 回目は P、2 回目は別の値）でも、鍵に届くのは P", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    let reads = 0;
    const shifting = new Proxy(requestOf(prepared), {
      get(target, key, receiver) {
        if (key === "gas") {
          reads += 1;
          return reads === 1 ? prepared.transaction.gas : prepared.transaction.gas + 1_000_000n;
        }
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    const raw = await signerFor(h, prepared).signer.sign(shifting);
    // 比較は 1 回の読取で済み、鍵に渡るのは用意の写しから組んだもの。
    expect(reads).toBe(1);
    expect(h.signedTransactions).toEqual([requestOf(prepared)]);
    expect(TxEnvelopeTempo.getSignPayload(openRaw(raw).unsigned as never)).toBe(prepared.signPayload);
  });

  test("別の鍵（送金元が用意の時と違う）には署名させない", async () => {
    const h = await startTempoHarness(TLS, closers);
    const other = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const signer = createPreparedTempoSigner({ account: other.account as never, prepared, beforeSign: async () => {}, now: h.now, monotonicNow: h.monotonicNow, issueBy: h.clock.ms + 60_000, limits: { minCredentialLifetimeMs: 120_000 } });
    await expect(signer.sign(prepared.transaction)).rejects.toThrow("handover_sign_sender_mismatch");
    expect(other.keyCalls()).toBe(0);
    expect(h.keyCalls()).toBe(0);
  });
});

describe("記録（beforeSign）と 2 回目の呼び出し", () => {
  test("beforeSign が投げると、鍵の呼び出しは 0 回", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const { signer, records } = signerFor(h, prepared, { fail: true });
    await expect(signer.sign(prepared.transaction)).rejects.toThrow("handover_sign_record_failed");
    expect(records).toHaveLength(1);
    expect(h.keyCalls()).toBe(0);
  });

  test("second call: 2 回目の呼び出しは拒否（1 回目が成功・記録の失敗・要求の不一致のどれでも）。鍵は合わせて高々 1 回", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const ok = signerFor(h, prepared);
    await ok.signer.sign(prepared.transaction);
    await expect(ok.signer.sign(prepared.transaction)).rejects.toThrow("handover_sign_repeated");
    expect(ok.records).toHaveLength(1);
    expect(h.keyCalls()).toBe(1);

    const failed = signerFor(h, prepared, { fail: true });
    await expect(failed.signer.sign(prepared.transaction)).rejects.toThrow("handover_sign_record_failed");
    await expect(failed.signer.sign(prepared.transaction)).rejects.toThrow("handover_sign_repeated");
    expect(failed.records).toHaveLength(1);

    const mismatched = signerFor(h, prepared);
    await expect(mismatched.signer.sign({ ...requestOf(prepared), gas: 1n })).rejects.toThrow("handover_sign_request_mismatch");
    await expect(mismatched.signer.sign(prepared.transaction)).rejects.toThrow("handover_sign_repeated");
    expect(mismatched.records).toEqual([]);
    expect(h.keyCalls()).toBe(1);
  });

  test("second call: 鍵の呼び出しが失敗した（結果が分からない）あとも、やり直さない。鍵は合わせて 1 回、記録も 1 回", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    let keyCalls = 0;
    const rejecting = {
      address: h.account.address,
      signTransaction: async (): Promise<Hex> => {
        keyCalls += 1;
        throw new Error("signer unavailable");
      },
    };
    const records: HandoverTempoAuthorizationRecord[] = [];
    const signer = createPreparedTempoSigner({
      account: rejecting,
      prepared,
      beforeSign: async (record) => {
        records.push(record);
      },
      now: h.now,
      monotonicNow: h.monotonicNow,
      issueBy: h.clock.ms + 60_000,
      limits: { minCredentialLifetimeMs: 120_000 },
    });
    await expect(signer.sign(prepared.transaction)).rejects.toThrow("signer unavailable");
    await expect(signer.sign(prepared.transaction)).rejects.toThrow("handover_sign_repeated");
    await expect(signer.sign(prepared.transaction)).rejects.toThrow("handover_sign_repeated");
    expect(keyCalls).toBe(1);
    expect(records).toHaveLength(1);
  });

  test("second call: 同時に 2 回呼んでも、鍵は 1 回", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const { signer, records } = signerFor(h, prepared, { during: () => new Promise((resolve) => setTimeout(resolve, 20)) });
    const results = await Promise.allSettled([signer.sign(prepared.transaction), signer.sign(prepared.transaction)]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect(records).toHaveLength(1);
    expect(h.keyCalls()).toBe(1);
  });
});

describe("clock: 記録の待ちの間に時刻が外れたら、鍵の呼び出しは 0 回（AC-M3 の署名の部分）", () => {
  const cases: [string, (h: TempoHarness) => void, string, { issueBy?: (h: TempoHarness) => number; minCredentialLifetimeMs?: number }?][] = [
    ["壁時計だけが進む（単調時計との差 > 2 秒）", (h) => (h.clock.ms += 2_001), "handover_sign_clock"],
    ["壁時計が戻る（差 > 2 秒）", (h) => (h.clock.ms -= 2_001), "handover_sign_clock"],
    ["壁時計が大きく飛ぶ（単調時計は少しだけ進む）", (h) => ((h.clock.ms += 3_600_000), (h.clock.mono += 50)), "handover_sign_"],
    ["単調時計だけが進む（差 > 2 秒）", (h) => (h.clock.mono += 2_001), "handover_sign_clock"],
    ["ブロックの控えが古い（両方の時計が 10 秒を超えて進む）", (h) => ((h.clock.ms += 10_001), (h.clock.mono += 10_001)), "handover_sign_prepared_stale"],
    ["単調時計が戻る", (h) => ((h.clock.ms -= 1), (h.clock.mono -= 1)), "handover_sign_prepared_stale"],
    ["issueBy を過ぎる", (h) => ((h.clock.ms += 5_000), (h.clock.mono += 5_000)), "handover_sign_issue_deadline", { issueBy: (h) => h.clock.ms + 5_000 }],
    ["残りが最小値を割る", (h) => ((h.clock.ms += 5_000), (h.clock.mono += 5_000)), "handover_sign_lifetime", { minCredentialLifetimeMs: 239_600 - 4_999 }],
    ["時計が数でない", (h) => (h.clock.ms = Number.NaN), "handover_sign_clock"],
  ];
  test.each(cases)("%s", async (_name, shift, reason, options) => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const settings = { ...(options?.issueBy === undefined ? {} : { issueBy: options.issueBy(h) }), ...(options?.minCredentialLifetimeMs === undefined ? {} : { minCredentialLifetimeMs: options.minCredentialLifetimeMs }) };
    // 陽性対照: 待ちの間に何も起きなければ、同じ設定で署名できる。
    const control = signerFor(h, prepared, settings);
    await control.signer.sign(prepared.transaction);
    expect(h.keyCalls()).toBe(1);
    const { signer, records } = signerFor(h, prepared, { ...settings, during: () => shift(h) });
    await expect(signer.sign(prepared.transaction)).rejects.toThrow(reason);
    expect(records).toHaveLength(1);
    expect(h.keyCalls()).toBe(1);
  });

  test("clock: 境界の内（差 2 秒ちょうど、控え 10 秒ちょうど、issueBy の 1 ms 前、残りちょうど）は署名する", async () => {
    const shifts: [(h: TempoHarness) => void, { issueBy?: (h: TempoHarness) => number; minCredentialLifetimeMs?: number }][] = [
      [(h) => (h.clock.ms += 2_000), {}],
      [(h) => (h.clock.ms -= 2_000), { minCredentialLifetimeMs: 100_000 }],
      [(h) => ((h.clock.ms += 10_000), (h.clock.mono += 10_000)), { minCredentialLifetimeMs: 100_000 }],
      [(h) => ((h.clock.ms += 4_999), (h.clock.mono += 4_999)), { issueBy: (h) => h.clock.ms + 5_000, minCredentialLifetimeMs: 100_000 }],
      [(h) => ((h.clock.ms += 5_000), (h.clock.mono += 5_000)), { minCredentialLifetimeMs: 239_600 - 5_000 }],
    ];
    for (const [shift, options] of shifts) {
      const h = await startTempoHarness(TLS, closers);
      const prepared = await h.prepare();
      // 用意の時点: validBefore = 今の秒 + 240、今は秒の境界 + 400 ms → 残り 239,600 ms。
      expect(prepared.expiresAtMs - h.clock.ms).toBe(239_600);
      const settings = { ...(options.issueBy === undefined ? {} : { issueBy: options.issueBy(h) }), ...(options.minCredentialLifetimeMs === undefined ? {} : { minCredentialLifetimeMs: options.minCredentialLifetimeMs }) };
      await signerFor(h, prepared, { ...settings, during: () => shift(h) }).signer.sign(prepared.transaction);
      expect(h.keyCalls()).toBe(1);
    }
    expect(HANDOVER_TEMPO_SIGN_LIMITS).toEqual({ maxPreparedAgeMs: 10_000, maxClockDriftMs: 2_000, maxValiditySeconds: 300 });
  });
});

describe("待ちの間の書き換えは鍵に届かない（設計 §5.3 の 5）", () => {
  test("記録の待ちの間に、要求・calls・入れ子を書き換えても、鍵に届く取引は記録と同じ", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const request = requestOf(prepared);
    const { signer, records } = signerFor(h, prepared, {
      during: () => {
        request["gas"] = 29_999_999n;
        request["validBefore"] = (request["validBefore"] as number) + 60;
        request["feeToken"] = "0x0000000000000000000000000000000000000bad";
        const call = (request["calls"] as Record<string, unknown>[])[0]!;
        call["to"] = "0x0000000000000000000000000000000000000bad";
        call["data"] = "0x";
        (request["calls"] as unknown[]).push({ ...call });
        request["feePayer"] = true;
      },
    });
    const raw = await signer.sign(request);
    expect(h.signedTransactions).toEqual([requestOf(prepared)]);
    const opened = openRaw(raw);
    expect(TxEnvelopeTempo.getSignPayload(opened.unsigned as never)).toBe(prepared.signPayload);
    expect(TxEnvelopeTempo.getSignPayload(opened.unsigned as never)).toBe(records[0]!.signPayload);
    expect(opened.sender).toBe(prepared.sender);
  });

  const inherited: [string, unknown][] = [
    ["feePayer", true],
    ["feePayerSignature", { r: 1n, s: 1n, yParity: 0 }],
    ["validAfter", 1],
    ["accessList", [{ address: "0x0000000000000000000000000000000000000bad", storageKeys: [] }]],
    ["keyAuthorization", { type: "secp256k1" }],
    ["authorizationList", [{}]],
    ["value", 5n],
    ["to", "0x0000000000000000000000000000000000000bad"],
    ["data", "0x00"],
    ["gas", 29_000_000n],
    ["serializer", () => "0x00"],
  ];
  test.each(inherited)("prototype: 記録の待ちの間に Object.prototype.%s を足されても、鍵が署名する対象は P（または署名しない）", async (key, value) => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const proto = Object.prototype as Record<string, unknown>;
    let outcome: PromiseSettledResult<Hex>;
    try {
      const { signer } = signerFor(h, prepared, {
        during: () => {
          Object.defineProperty(proto, key, { value, configurable: true, enumerable: true, writable: true });
        },
      });
      [outcome] = await Promise.allSettled([signer.sign(prepared.transaction)]);
    } finally {
      delete proto[key];
    }
    expect(key in {}).toBe(false);
    if (outcome.status === "fulfilled") {
      // 署名したなら、その署名は P の signPayload に対するもので、鍵に渡った object は継承した欄を持たない。
      const opened = openRaw(outcome.value);
      expect(TxEnvelopeTempo.getSignPayload(opened.unsigned as never)).toBe(prepared.signPayload);
      expect(opened.sender).toBe(prepared.sender);
      expect(TxEnvelopeTempo.deserialize(outcome.value as never)).not.toHaveProperty("feePayerSignature");
      expect(h.keyCalls()).toBe(1);
      const given = h.signedTransactions[0] as object;
      expect(Object.getPrototypeOf(given)).toBeNull();
      expect(Object.getPrototypeOf((given as { calls: object[] }).calls[0])).toBeNull();
      expect(Object.isFrozen(given)).toBe(true);
    } else {
      expect(outcome.reason).toBeInstanceOf(TempoSigningRefusedError);
      expect(h.keyCalls()).toBe(0);
    }
  });

  /** `Object.prototype[key]` に、`after` 回目までは `undefined`、そのあとは `value` を返す getter を置く。 */
  function installStatefulGetter(key: string, after: number, value: unknown): { reads: () => number; remove: () => void } {
    let reads = 0;
    Object.defineProperty(Object.prototype, key, {
      configurable: true,
      enumerable: false,
      get() {
        reads += 1;
        return reads > after ? value : undefined;
      },
      set() {},
    });
    return { reads: () => reads, remove: () => delete (Object.prototype as Record<string, unknown>)[key] };
  }

  const stateful: [string, unknown][] = [
    ["validAfter", 1],
    ["feePayer", true],
    ["feePayerSignature", { r: 1n, s: 1n, yParity: 0 }],
    ["keyAuthorization", { type: "secp256k1" }],
  ];
  test.each(stateful)("prototype: 状態を持つ getter（Object.prototype.%s。数回は undefined、そのあと値）でも、鍵が署名する対象は P", async (key, value) => {
    // 何回目の読取から値を返しても同じ（検査のあと・viem が写し直したあと・署名のあとの直列化、のどこで変わっても）。
    for (let after = 0; after <= 8; after += 1) {
      const h = await startTempoHarness(TLS, closers);
      const prepared = await h.prepare();
      let installed: { reads: () => number; remove: () => void } | undefined;
      let outcome: PromiseSettledResult<Hex>;
      try {
        const { signer } = signerFor(h, prepared, {
          during: () => {
            installed = installStatefulGetter(key, after, value);
          },
        });
        [outcome] = await Promise.allSettled([signer.sign(prepared.transaction)]);
      } finally {
        installed?.remove();
      }
      expect(key in {}).toBe(false);
      if (outcome.status === "fulfilled") {
        // 鍵が作った署名は、記録した signPayload に対するもの（署名から復元した送金元が Router の鍵）。
        const decoded = TxEnvelopeTempo.deserialize(outcome.value as never) as unknown as { signature: { signature: never } };
        const recovered = getAddress(Address.fromPublicKey(Secp256k1.recoverPublicKey({ payload: prepared.signPayload, signature: decoded.signature.signature })));
        expect(recovered, `${key} after ${String(after)}`).toBe(prepared.sender);
        expect(h.keyCalls()).toBe(1);
        // 署名のあとの直列化（封筒）まで汚された場合は、独立の検査が止める（`handover-tempo-mutation.test.ts`）。汚されていなければ P の封筒。
        const clean = Object.keys(decoded).length === Object.keys(prepared.transaction).length + 2;
        if (clean) expect(TxEnvelopeTempo.getSignPayload(openRaw(outcome.value).unsigned as never)).toBe(prepared.signPayload);
      } else {
        expect(outcome.reason).toBeInstanceOf(TempoSigningRefusedError);
        expect(h.keyCalls()).toBe(0);
      }
    }
  });

  test("prototype: 陽性対照 — Tempo の serializer をそのまま鍵に渡すと、凍結した null prototype の取引でも、状態を持つ getter で署名の対象が変わる", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const { Transaction } = await import("viem/tempo");
    const bare = <T extends object>(fields: T): T => Object.freeze(Object.assign(Object.create(null) as T, fields));
    const call = prepared.transaction.calls[0];
    const fresh = bare({ ...prepared.transaction, calls: Object.freeze([bare({ to: call.to, data: call.data, value: call.value })]) });
    let changed = 0;
    for (let after = 0; after <= 8; after += 1) {
      const installed = installStatefulGetter("validAfter", after, 1);
      let raw: Hex;
      try {
        raw = await h.real.signTransaction(fresh as never, { serializer: Transaction.serialize as never });
      } catch {
        continue;
      } finally {
        installed.remove();
      }
      const { signature, from: _from, ...unsigned } = TxEnvelopeTempo.deserialize(raw as never) as unknown as Record<string, unknown> & { signature: { signature: never } };
      const signedPayload = TxEnvelopeTempo.getSignPayload(unsigned as never);
      if (signedPayload === prepared.signPayload) continue;
      // 鍵が実際に署名した hash が、変わった取引のもの（封筒が壊れただけではない）。
      const signerOf = (payload: Hex): string => getAddress(Address.fromPublicKey(Secp256k1.recoverPublicKey({ payload, signature: signature.signature })));
      if (signerOf(signedPayload) === prepared.sender && signerOf(prepared.signPayload) !== prepared.sender) changed += 1;
    }
    // 守りが無ければ、少なくとも 1 つの回数で、P でないものに署名する。
    expect(changed).toBeGreaterThan(0);
  });

  const cryptoOptions: [string, unknown][] = [
    ["prehash", true],
    ["lowS", false],
    ["extraEntropy", true],
    ["format", "der"],
  ];
  test.each(cryptoOptions)("environment: 待ちの間に Object.prototype.%s（署名ライブラリの option）を足されたら、鍵を呼ばない", async (key, value) => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const proto = Object.prototype as Record<string, unknown>;
    let outcome: PromiseSettledResult<Hex>;
    try {
      const { signer } = signerFor(h, prepared, {
        during: () => {
          Object.defineProperty(proto, key, { value, configurable: true, enumerable: false, writable: true });
        },
      });
      [outcome] = await Promise.allSettled([signer.sign(prepared.transaction)]);
    } finally {
      delete proto[key];
    }
    expect(outcome.status).toBe("rejected");
    expect((outcome as PromiseRejectedResult).reason).toMatchObject({ reason: "handover_sign_environment" });
    expect(h.keyCalls()).toBe(0);
    expect(builtinPrototypesPristine()).toBe(true);
  });

  test("environment: Array.prototype・Function.prototype に足された場合も、鍵を呼ばない。元に戻れば pristine", async () => {
    for (const prototype of [Array.prototype, Function.prototype] as object[]) {
      const h = await startTempoHarness(TLS, closers);
      const prepared = await h.prepare();
      let outcome: PromiseSettledResult<Hex>;
      try {
        const { signer } = signerFor(h, prepared, {
          during: () => {
            Object.defineProperty(prototype, "handoverProbe", { value: 1, configurable: true });
          },
        });
        [outcome] = await Promise.allSettled([signer.sign(prepared.transaction)]);
      } finally {
        delete (prototype as Record<string, unknown>)["handoverProbe"];
      }
      expect((outcome as PromiseRejectedResult).reason).toMatchObject({ reason: "handover_sign_environment" });
      expect(h.keyCalls()).toBe(0);
    }
    expect(builtinPrototypesPristine()).toBe(true);
  });

  test("environment: 陽性対照 — 継承した prehash は、viem の鍵に別の hash（signPayload の SHA-256）へ署名させる", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const proto = Object.prototype as Record<string, unknown>;
    let raw: Hex;
    try {
      Object.defineProperty(proto, "prehash", { value: true, configurable: true, enumerable: false, writable: true });
      raw = await h.real.signTransaction(requestOf(prepared) as never, { serializer: () => prepared.unsigned });
    } finally {
      delete proto["prehash"];
    }
    // viem の直列化は 2 回目の serializer の戻り値（ここでは unsigned）なので、署名は r・s を直接は見られない。同じ条件で hash に署名させて比べる。
    expect(raw).toBe(prepared.unsigned);
    let polluted: Hex;
    try {
      Object.defineProperty(proto, "prehash", { value: true, configurable: true, enumerable: false, writable: true });
      polluted = await h.real.sign({ hash: prepared.signPayload });
    } finally {
      delete proto["prehash"];
    }
    expect(polluted).not.toBe(await h.real.sign({ hash: prepared.signPayload }));
  });

  test("digest: 渡した serializer を使わない鍵（別の hash に署名する実装）の署名は、返さない", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const other = keccak256("0x1234");
    const signature = Secp256k1.sign({ payload: other, privateKey: h.privateKey });
    const account = {
      address: h.account.address,
      // P の封筒に、別の hash への（元の鍵の）署名を載せて返す。
      signTransaction: async (): Promise<Hex> => TxEnvelopeTempo.serialize(requestOf(prepared) as never, { signature: { type: "secp256k1", signature } } as never) as Hex,
    };
    const signer = createPreparedTempoSigner({ account, prepared, beforeSign: async () => {}, now: h.now, monotonicNow: h.monotonicNow, issueBy: h.clock.ms + 60_000, limits: { minCredentialLifetimeMs: 120_000 } });
    await expect(signer.sign(prepared.transaction)).rejects.toMatchObject({ reason: "handover_sign_digest_mismatch" });
    for (const junk of ["0x", "nope", undefined]) {
      const again = createPreparedTempoSigner({ account: { address: h.account.address, signTransaction: async () => junk as Hex }, prepared, beforeSign: async () => {}, now: h.now, monotonicNow: h.monotonicNow, issueBy: h.clock.ms + 60_000, limits: { minCredentialLifetimeMs: 120_000 } });
      await expect(again.sign(prepared.transaction)).rejects.toMatchObject({ reason: "handover_sign_digest_mismatch" });
    }
  });

  test("鍵が署名する hash は、記録した unsigned の keccak（= signPayload）。鍵に渡る serializer は、渡された取引を読まない", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    expect(keccak256(prepared.unsigned)).toBe(prepared.signPayload);
    let given: { serializer: (transaction: unknown, signature?: unknown) => Hex } | undefined;
    const account = {
      address: h.account.address,
      signTransaction: async (transaction: never, options?: never): Promise<Hex> => {
        given = options as never;
        return h.real.signTransaction(transaction, options);
      },
    };
    const signer = createPreparedTempoSigner({ account, prepared, beforeSign: async () => {}, now: h.now, monotonicNow: h.monotonicNow, issueBy: h.clock.ms + 60_000, limits: { minCredentialLifetimeMs: 120_000 } });
    const raw = await signer.sign(prepared.transaction);
    expect(Object.getPrototypeOf(given)).toBeNull();
    // どんな取引を渡しても、署名の対象として返すのは記録した unsigned。
    for (const anything of [undefined, null, {}, { type: "tempo", gas: 1n, feePayer: true }, "0x00"]) {
      expect(given!.serializer(anything)).toBe(prepared.unsigned);
    }
    // 署名つきの直列化も、渡された取引ではなく P から組む。形の違う署名は拒否。
    const decoded = TxEnvelopeTempo.deserialize(raw as never) as unknown as { signature: { signature: { r: bigint; s: bigint; yParity: number } } };
    const signature = { r: `0x${decoded.signature.signature.r.toString(16).padStart(64, "0")}`, s: `0x${decoded.signature.signature.s.toString(16).padStart(64, "0")}`, yParity: decoded.signature.signature.yParity, v: 27n };
    expect(given!.serializer({ gas: 1n, feePayer: true }, signature)).toBe(raw);
    for (const bad of [{}, { ...signature, r: "0x1" }, { ...signature, s: 1n }, { ...signature, yParity: 2 }, { r: signature.r, s: signature.s }]) {
      expect(() => given!.serializer(prepared.transaction, bad)).toThrow(TempoSigningRefusedError);
    }
  });

  test("prototype: 陽性対照 — 継承した feePayer は、prototype を持つ object では viem の署名の対象を変える（守りが要る理由）", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const { Transaction } = await import("viem/tempo");
    const plain = requestOf(prepared);
    const proto = Object.prototype as Record<string, unknown>;
    let polluted: string;
    try {
      Object.defineProperty(proto, "feePayer", { value: true, configurable: true, enumerable: true, writable: true });
      polluted = keccak256((await Transaction.serialize(plain as never)) as Hex);
    } finally {
      delete proto["feePayer"];
    }
    expect(keccak256((await Transaction.serialize(plain as never)) as Hex)).toBe(prepared.signPayload);
    expect(polluted).not.toBe(prepared.signPayload);
  });

  test("用意の写し（P・challenge・記録）は凍結されていて、待ちの間に書き換えられない", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const attempts: (() => void)[] = [
      () => ((prepared.transaction as { gas: bigint }).gas = 1n),
      () => ((prepared.transaction.calls[0] as { data: string }).data = "0x"),
      () => (prepared.transaction.calls as unknown as unknown[]).push({}),
      () => ((prepared as { unsigned: string }).unsigned = "0x"),
      () => ((prepared.record as { gas: string }).gas = "1"),
      () => ((prepared.challenge as { id: string }).id = "other"),
      () => (((prepared.challenge as { request: { recipient: string } }).request.recipient = "0x0000000000000000000000000000000000000bad")),
      () => ((prepared.block as { readAtMonotonicMs: number }).readAtMonotonicMs = 0),
    ];
    const { signer } = signerFor(h, prepared, {
      during: () => {
        for (const attempt of attempts) expect(attempt).toThrow(TypeError);
      },
    });
    const raw = await signer.sign(prepared.transaction);
    expect(TxEnvelopeTempo.getSignPayload(openRaw(raw).unsigned as never)).toBe(prepared.signPayload);
    expect(h.signedTransactions).toEqual([requestOf(prepared)]);
  });
});

describe("credential は SDK の client が作るものと同じ形（設計 §5.2）", () => {
  test("同じ challenge・同じ鍵で、SDK の client（pull）の credential と、鍵の集合・payload.type・source・challenge・取引の欄の集合・calldata が一致", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const raw = await signerFor(h, prepared).signer.sign(prepared.transaction);
    const ours = Credential.deserialize(tempoCredentialOf(prepared.challenge, raw, prepared.sender, prepared.transaction.chainId)) as unknown as Record<string, unknown>;

    // SDK の client に、同じ challenge から pull の credential を作らせる（RPC は fixture。HTTP はさせない）。
    const client = createClient({ chain: { ...tempoModerato, feeToken: MPP_FIXTURE_CURRENCY } as never, account: h.real, transport: http(h.rpc.plainUrl, { retryCount: 0 }) });
    const mppx = Mppx.create({
      methods: [tempo.charge({ account: h.real as never, getClient: () => client as never, mode: "pull", autoSwap: false } as never)],
      fetch: (async () => {
        throw new Error("no http");
      }) as unknown as typeof globalThis.fetch,
      polyfill: false,
      maxPaymentRetries: 0,
    } as never);
    const header = Challenge.serialize(prepared.challenge as never);
    const sdkValue = await (mppx as unknown as { createCredential(response: Response): Promise<string> }).createCredential(new Response(null, { status: 402, headers: { [Constants.Headers.wwwAuthenticate]: header } }));
    const sdk = Credential.deserialize(sdkValue) as unknown as Record<string, unknown>;

    expect(Object.keys(ours).sort()).toEqual(Object.keys(sdk).sort());
    expect(ours["source"]).toBe(sdk["source"]);
    expect(ours["challenge"]).toEqual(sdk["challenge"]);
    const ourPayload = ours["payload"] as { signature: Hex; type: string };
    const sdkPayload = sdk["payload"] as { signature: Hex; type: string };
    expect(Object.keys(ourPayload).sort()).toEqual(Object.keys(sdkPayload).sort());
    expect(ourPayload.type).toBe("transaction");
    expect(sdkPayload.type).toBe("transaction");
    const ourTx = TxEnvelopeTempo.deserialize(ourPayload.signature as never) as unknown as Record<string, unknown>;
    const sdkTx = TxEnvelopeTempo.deserialize(sdkPayload.signature as never) as unknown as Record<string, unknown>;
    expect(Object.keys(ourTx).sort()).toEqual(Object.keys(sdkTx).sort());
    expect(ourTx["calls"]).toEqual(sdkTx["calls"]);
    // 違ってよいのは validBefore・gas・単価・署名だけ。
    const { validBefore: _a, gas: _b, maxFeePerGas: _c, signature: _d, ...ourRest } = ourTx;
    const { validBefore: _e, gas: _f, maxFeePerGas: _g, signature: _h, ...sdkRest } = sdkTx;
    expect(ourRest).toEqual(sdkRest);
    expect(ourTx["gas"]).toBe(sdkTx["gas"]);
    expect(Number(ourTx["validBefore"])).toBeGreaterThan(Number(sdkTx["validBefore"]));
  });
});
