/**
 * 上流が MPP の受け渡しの独立の検査（`docs/handover-mpp-upstream-tasks.md` M-T4b、設計 §5.3 の後半）。
 *
 * まず正しい署名が通ることを置き、そのうえで「署名口の検査を外した版」（= P から 1 欄だけ変えた取引に、元の鍵で直接署名したもの）を
 * 独立の検査が欄ごとに止めることを示す（AC-M7 の後半）。実 TCP / TLS の fixture。鍵は乱数。資金は動かない。
 */
import { Credential, Receipt } from "mppx";
import { Rlp, Secp256k1 } from "ox";
import { TxEnvelopeTempo } from "ox/tempo";
import { keccak256, type Hex } from "viem";
import { generatePrivateKey } from "viem/accounts";
import { Transaction as TempoTransaction } from "viem/tempo";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";

import { tempoCredentialOf } from "../../src/adapters/outbound/handover-tempo.js";
import { checkRawPreparedTransfer, decodedFieldsMatchPrepared } from "../../src/adapters/outbound/handover-tempo-check.js";
import { createPreparedTempoSigner } from "../../src/adapters/outbound/handover-tempo-signer.js";
import { HANDOVER_TEMPO_DEFAULTS } from "../../src/config.js";
import type { PreparedTempoTransfer } from "../../src/ports/handover-outbound.js";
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

const MAX = HANDOVER_TEMPO_DEFAULTS.maxCredentialBytes;
const OTHER = "0x0000000000000000000000000000000000000bad";

/** 検査にかける（credential は実際の関数で組む）。 */
function check(raw: Hex, prepared: PreparedTempoTransfer, maxCredentialBytes = MAX): ReturnType<typeof checkRawPreparedTransfer> {
  return checkRawPreparedTransfer(raw, prepared, { value: tempoCredentialOf(prepared.challenge, raw, prepared.sender, prepared.transaction.chainId), maxCredentialBytes });
}

/** 署名口を通した、正しい署名。 */
async function signed(h: TempoHarness, prepared: PreparedTempoTransfer): Promise<Hex> {
  const signer = createPreparedTempoSigner({ account: h.account as never, prepared, beforeSign: async () => {}, now: h.now, monotonicNow: h.monotonicNow, issueBy: h.clock.ms + 60_000, limits: { minCredentialLifetimeMs: 120_000 } });
  return signer.sign(prepared.transaction);
}

/** 署名口の検査を外した版: 渡された取引に、そのまま元の鍵で署名する（viem の account と Tempo の serializer）。 */
function signedWithoutGate(h: TempoHarness, transaction: Record<string, unknown>): Promise<Hex> {
  return h.real.signTransaction(transaction as never, { serializer: TempoTransaction.serialize as never });
}

/** `ox` で、任意の欄を持つ取引に署名する（viem の serializer が受けない欄の試験用）。 */
function signedWithOx(key: Hex, transaction: Record<string, unknown>): Hex {
  const signature = Secp256k1.sign({ payload: TxEnvelopeTempo.getSignPayload(transaction as never), privateKey: key });
  return TxEnvelopeTempo.serialize(transaction as never, { signature: { type: "secp256k1", signature } } as never) as Hex;
}

describe("正しい署名は通る", () => {
  test("署名口が返した raw は、独立の検査を通る（往復）", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const raw = await signed(h, prepared);
    expect(check(raw, prepared)).toEqual({ ok: true });
    // 復号した封筒は、署名の前の取引と形が違う（検査が正規化する 2 点と、足される 2 欄）。
    const decoded = TxEnvelopeTempo.deserialize(raw as never) as unknown as Record<string, unknown>;
    expect(Object.keys(decoded).sort()).toEqual([...Object.keys(prepared.transaction), "from", "signature"].sort());
    expect(typeof decoded["nonce"]).toBe("bigint");
    expect(prepared.transaction.nonce).toBe(0);
    expect(Object.keys((decoded["calls"] as object[])[0]!).sort()).toEqual(["data", "to"]);
    expect(decodedFieldsMatchPrepared(decoded, prepared)).toBe(true);
  });

  test("元の鍵で P に直接署名したもの（viem・ox のどちらでも）も通る", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    expect(check(await signedWithoutGate(h, requestOf(prepared)), prepared)).toEqual({ ok: true });
    expect(check(signedWithOx(h.privateKey, requestOf(prepared)), prepared)).toEqual({ ok: true });
  });
});

describe("mutation table: 署名口の検査を外した版で、独立の検査が欄ごとに止める（AC-M7 の後半）", () => {
  type Mutation = (request: Record<string, unknown>, call: Record<string, unknown>) => void;
  const table: [string, Mutation][] = [
    ["受取先（calldata）", (_r, call) => (call["data"] = (call["data"] as string).replace(/0b22/, "0b23"))],
    ["額（calldata）", (_r, call) => (call["data"] = (call["data"] as string).replace(/3e8(?=[0-9a-f]{64}$)/, "3e9"))],
    ["memo（calldata の末尾）", (_r, call) => (call["data"] = `${(call["data"] as string).slice(0, -2)}${(call["data"] as string).endsWith("00") ? "01" : "00"}`)],
    ["calldata を伸ばす", (_r, call) => (call["data"] = `${call["data"] as string}00`)],
    ["資産（call の to）", (_r, call) => (call["to"] = OTHER)],
    ["feeToken", (r) => (r["feeToken"] = OTHER)],
    ["ガスの上限 +1", (r) => (r["gas"] = (r["gas"] as bigint) + 1n)],
    ["ガスの上限 −1", (r) => (r["gas"] = (r["gas"] as bigint) - 1n)],
    ["単価 +1（ガス代の合計が変わる）", (r) => (r["maxFeePerGas"] = (r["maxFeePerGas"] as bigint) + 1n)],
    ["priority 2", (r) => (r["maxPriorityFeePerGas"] = 2n)],
    ["nonce 1", (r) => (r["nonce"] = 1n)],
    ["nonceKey（expiring でない）", (r) => (r["nonceKey"] = 7n)],
    ["validBefore +1", (r) => (r["validBefore"] = (r["validBefore"] as number) + 1)],
    ["validBefore −1", (r) => (r["validBefore"] = (r["validBefore"] as number) - 1)],
    ["チェーン", (r) => (r["chainId"] = 4217)],
    ["呼び出しの追加", (r, call) => (r["calls"] = [call, { ...call }])],
    ["value 1", (_r, call) => (call["value"] = 1n)],
  ];
  test.each(table)("%s", async (_name, mutate) => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const request = requestOf(prepared);
    mutate(request, (request["calls"] as Record<string, unknown>[])[0]!);
    // 元の鍵で、変えた取引にそのまま署名する（署名口の検査が無い場合に起きること）。
    const raw = await signedWithoutGate(h, request);
    expect(raw).not.toBe(await signedWithoutGate(h, requestOf(prepared)));
    const result = check(raw, prepared);
    expect(result.ok).toBe(false);
    // 欄の比較（ii）だけでも、署名の対象の比較（iv）だけでも止まる（2 つは別々の守り）。
    const { signature: _signature, from: _from, ...unsigned } = TxEnvelopeTempo.deserialize(raw as never) as unknown as Record<string, unknown>;
    expect(decodedFieldsMatchPrepared(unsigned, prepared)).toBe(false);
    expect(TxEnvelopeTempo.getSignPayload(unsigned as never)).not.toBe(prepared.signPayload);
  });

  const extra: [string, Record<string, unknown>][] = [
    ["validAfter", { validAfter: 1 }],
    ["accessList", { accessList: [{ address: OTHER, storageKeys: [] }] }],
    ["肩代わりの印（feePayerSignature: null）", { feePayerSignature: null }],
  ];
  test.each(extra)("mutation table: 知らない欄・P に無い欄（%s）を持つ取引は拒否", async (_name, fields) => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const raw = signedWithOx(h.privateKey, { ...requestOf(prepared), ...fields });
    const decoded = TxEnvelopeTempo.deserialize(raw as never) as unknown as Record<string, unknown>;
    // 実際に、その欄が封筒に載っている（載らない欄は試験にならない）。
    expect(Object.keys(decoded)).toContain(Object.keys(fields)[0]);
    expect(check(raw, prepared)).toEqual({ ok: false, reason: "envelope_fields" });
  });
});

describe("署名・送金元・直列化", () => {
  test("foreign signer: 別の鍵が P に署名したものは拒否", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const raw = signedWithOx(generatePrivateKey(), requestOf(prepared));
    const result = check(raw, prepared);
    expect(result.ok).toBe(false);
    expect(["envelope_sender", "recovered_sender"]).toContain((result as { reason: string }).reason);
  });

  test("sign payload: 用意の取引の欄と署名の対象が食い違う用意（欄は raw と一致、signPayload は別）は、署名の対象の照合で止まる", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    // 欄を 1 つ変えた取引に元の鍵で署名し、「欄はその取引と同じだが、signPayload・unsigned は元のまま」の用意と照らす。
    const changed = { ...requestOf(prepared), gas: prepared.transaction.gas + 1n };
    const raw = await signedWithoutGate(h, changed);
    const { signature: _signature, from: _from, ...unsigned } = TxEnvelopeTempo.deserialize(raw as never) as unknown as Record<string, unknown>;
    // 欄と unsigned は変えた取引のもの、signPayload だけ元のまま: (i)〜(iii) は通り、(iv) で止まる。
    const inconsistent = { ...prepared, transaction: { ...prepared.transaction, gas: prepared.transaction.gas + 1n }, unsigned: TxEnvelopeTempo.serialize(unsigned as never) } as PreparedTempoTransfer;
    expect(decodedFieldsMatchPrepared(unsigned, inconsistent)).toBe(true);
    expect(check(raw, inconsistent)).toEqual({ ok: false, reason: "sign_payload" });
    // 欄は変えた取引のもの、unsigned は元のまま: 署名の前の直列化の照合（iii）で止まる。
    expect(check(raw, { ...inconsistent, unsigned: prepared.unsigned } as PreparedTempoTransfer)).toEqual({ ok: false, reason: "reserialization" });
  });

  test("unsigned: 用意の unsigned が raw の署名の前の直列化と違えば拒否（正しい raw でも）", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const raw = await signed(h, prepared);
    expect(check(raw, prepared)).toEqual({ ok: true });
    for (const unsigned of ["0x00", "0x", `${prepared.unsigned}00`, raw]) {
      expect(check(raw, { ...prepared, unsigned } as PreparedTempoTransfer)).toEqual({ ok: false, reason: "reserialization" });
    }
  });

  test("canonical: 正規でない符号化（先頭の 0、call の余分な要素、末尾の余分な要素、別の型の接頭辞）は、復号はできるが再直列化で止まる", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const raw = await signed(h, prepared);
    const prefix = raw.slice(0, 4);
    const fields = Rlp.toHex(`0x${raw.slice(4)}`) as unknown[];
    const encode = (list: unknown[], withPrefix = prefix): Hex => `${withPrefix}${Rlp.fromHex(list as never).slice(2)}` as Hex;
    expect(encode(fields)).toBe(raw);
    const gasIndex = fields.findIndex((field) => typeof field === "string" && field !== "0x" && BigInt(field) === prepared.transaction.gas);
    const callsIndex = fields.findIndex((field) => Array.isArray(field) && Array.isArray(field[0]));
    expect(gasIndex).toBeGreaterThan(-1);
    expect(callsIndex).toBeGreaterThan(-1);
    const leadingZero = structuredClone(fields);
    leadingZero[gasIndex] = `0x00${(fields[gasIndex] as string).slice(2)}`;
    const extraCallElement = structuredClone(fields) as unknown[][];
    (extraCallElement[callsIndex]![0] as unknown[]).push("0x01");
    const extraTopElement = [...structuredClone(fields), "0x01"];
    const cases: [string, Hex][] = [
      ["先頭の 0", encode(leadingZero)],
      ["call の余分な要素", encode(extraCallElement)],
      ["末尾の余分な要素", encode(extraTopElement)],
      ["別の型の接頭辞 0x77", encode(fields, "0x77")],
      ["別の型の接頭辞 0x02", encode(fields, "0x02")],
    ];
    for (const [name, variant] of cases) {
      expect(variant, name).not.toBe(raw);
      // `ox` は黙って同じ取引に復号する（だから往復の検査が要る）。
      const decoded = TxEnvelopeTempo.deserialize(variant as never) as unknown as Record<string, unknown>;
      expect(decodedFieldsMatchPrepared(decoded, prepared), name).toBe(true);
      expect(check(variant, prepared), name).toEqual({ ok: false, reason: "reserialization" });
    }
  });

  test("投げない: 読取が投げる入力・数でない上限でも、理由つきの結果を返す", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const raw = await signed(h, prepared);
    const value = tempoCredentialOf(prepared.challenge, raw, prepared.sender, 42431);
    const throwing = (key: string): object =>
      Object.defineProperty({ value, maxCredentialBytes: MAX }, key, {
        get() {
          throw new Error("boom");
        },
      });
    expect(checkRawPreparedTransfer(raw, prepared, throwing("value") as never).ok).toBe(false);
    expect(checkRawPreparedTransfer(raw, prepared, throwing("maxCredentialBytes") as never).ok).toBe(false);
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5, "6144", undefined]) {
      expect(checkRawPreparedTransfer(raw, prepared, { value, maxCredentialBytes: bad as never })).toEqual({ ok: false, reason: "credential_size" });
      expect(checkRawPreparedTransfer(raw, { ...prepared, sizeBound: bad } as never, { value, maxCredentialBytes: MAX })).toEqual({ ok: false, reason: "credential_size" });
    }
    expect(checkRawPreparedTransfer(raw, prepared, { value: 1 as never, maxCredentialBytes: MAX })).toEqual({ ok: false, reason: "credential_payload" });
  });

  test("形の違う raw・復号できない raw・大文字の 16 進・末尾に余分なバイトは拒否", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const raw = await signed(h, prepared);
    for (const bad of [undefined, null, 1, "", "0x", raw.slice(2), `${raw}0`, "0xzz", prepared.unsigned]) {
      const result = checkRawPreparedTransfer(bad, prepared, { value: tempoCredentialOf(prepared.challenge, raw, prepared.sender, 42431), maxCredentialBytes: MAX });
      expect(result.ok).toBe(false);
    }
    expect(check(`0x${raw.slice(2).toUpperCase()}` as Hex, prepared)).toEqual({ ok: false, reason: "raw_malformed" });
    expect(check(`${raw}00` as Hex, prepared).ok).toBe(false);
    // 署名を 1 ビット変える（s の末尾）。
    const flipped = `${raw.slice(0, -4)}${raw.slice(-4, -2) === "00" ? "01" : "00"}${raw.slice(-2)}` as Hex;
    expect(check(flipped, prepared).ok).toBe(false);
  });

  test("署名の形（r・s の範囲、yParity）", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const good = Secp256k1.sign({ payload: prepared.signPayload, privateKey: h.privateKey });
    const withSignature = (signature: unknown): Hex => TxEnvelopeTempo.serialize(requestOf(prepared) as never, { signature: { type: "secp256k1", signature } } as never) as Hex;
    expect(check(withSignature(good), prepared)).toEqual({ ok: true });
    const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    // high-s: 同じ鍵・同じ hash に対して有効な、もう 1 つの形（s → n − s、yParity 反転）。送金元は同じに復元されるが、受けない。
    const highS = { r: good.r, s: n - good.s, yParity: good.yParity === 0 ? 1 : 0 };
    expect(Secp256k1.verify({ address: prepared.sender, payload: prepared.signPayload, signature: highS } as never)).toBe(true);
    expect(check(withSignature(highS), prepared)).toEqual({ ok: false, reason: "envelope_signature" });
    for (const bad of [{ ...good, r: 0n },{ ...good, s: 0n }, { ...good, s: n }, { ...good, r: n + 1n }, { ...good, yParity: good.yParity === 0 ? 1 : 0 }]) {
      let raw: Hex;
      try {
        raw = withSignature(bad);
      } catch {
        continue; // 直列化できない署名は、そもそも raw にならない。
      }
      expect(check(raw, prepared).ok).toBe(false);
    }
  });
});

describe("rail.sign: 署名口 → 独立の検査 → credential（設計 §5.2）", () => {
  const signOptions = (h: TempoHarness, records: unknown[] = []): { beforeSign: (record: unknown) => Promise<void>; issueBy: number } => ({
    beforeSign: async (record) => {
      records.push(record);
    },
    issueBy: h.clock.ms + 60_000,
  });

  test("正しい発行: Authorization の値・期限・期待する参照を返し、実 mppx/server に通る。Router は何も送出しない", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const records: unknown[] = [];
    const methodsBefore = h.rpc.methods.length;
    const outcome = await h.rail.sign(prepared, signOptions(h, records));
    if (!outcome.ok) throw new Error(outcome.reason);
    expect(outcome.issued.name).toBe("Authorization");
    expect(outcome.issued.expiresAtMs).toBe(prepared.expiresAtMs);
    expect(outcome.issued.value).toMatch(/^Payment [\x21-\x7e]+$/);
    expect(Buffer.byteLength(outcome.issued.value)).toBeLessThanOrEqual(prepared.sizeBound);
    expect(records).toEqual([prepared.record]);
    expect(h.keyCalls()).toBe(1);
    // 署名と組み立ての間、RPC は呼ばない。送出もしない。
    expect(h.rpc.methods.length).toBe(methodsBefore);
    expect(h.rpc.sentRaw).toEqual([]);
    const paid = await h.submit(outcome.issued.value);
    expect(paid.status).toBe(200);
    const receipt = Receipt.deserialize(String(paid.headers["payment-receipt"])) as unknown as { reference: string };
    expect(receipt.reference).toBe(outcome.issued.expectedRef);
    expect(h.rpc.sentRaw).toHaveLength(1);
    expect(keccak256(h.rpc.sentRaw[0]!)).toBe(outcome.issued.expectedRef);
  });

  test("用意はこの rail が返したものだけ、1 つにつき 1 回（写し・作り直し・2 回目は、記録も鍵も 0 回）", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const records: unknown[] = [];
    for (const forged of [structuredClone(prepared), { ...prepared }, null, undefined, "x"]) {
      expect(await h.rail.sign(forged as never, signOptions(h, records))).toEqual({ ok: false, reason: "handover_prepared_unknown", signed: false });
    }
    // 別の rail が返した用意も受けない。
    const other = await startTempoHarness(TLS, closers);
    expect(await h.rail.sign(await other.prepare(), signOptions(h, records))).toEqual({ ok: false, reason: "handover_prepared_unknown", signed: false });
    expect(records).toEqual([]);
    expect(h.keyCalls()).toBe(0);
    expect((await h.rail.sign(prepared, signOptions(h, records))).ok).toBe(true);
    expect(await h.rail.sign(prepared, signOptions(h, records))).toEqual({ ok: false, reason: "handover_prepared_unknown", signed: false });
    expect(records).toHaveLength(1);
    expect(h.keyCalls()).toBe(1);
  });

  test("記録が書けない → 鍵 0 回・signed: false。失敗のあと同じ用意ではやり直せない", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const failing = { beforeSign: async (): Promise<void> => Promise.reject(new Error("fsync failed")), issueBy: h.clock.ms + 60_000 };
    expect(await h.rail.sign(prepared, failing)).toEqual({ ok: false, reason: "handover_sign_record_failed", signed: false });
    expect(await h.rail.sign(prepared, signOptions(h))).toEqual({ ok: false, reason: "handover_prepared_unknown", signed: false });
    expect(h.keyCalls()).toBe(0);
  });

  test("鍵が P でないものに署名して返した（鍵の側の誤り）場合、独立の検査が止めて値を渡さない（signed: true）", async () => {
    const wrong: [string, (h: TempoHarness, prepared: PreparedTempoTransfer) => Promise<Hex> | Hex][] = [
      ["ガスの上限を変えた取引への署名", (h, prepared) => signedWithoutGate(h, { ...requestOf(prepared), gas: prepared.transaction.gas + 1n })],
      ["受取先を変えた取引への署名", (h, prepared) => signedWithoutGate(h, { ...requestOf(prepared), calls: [{ ...prepared.transaction.calls[0], data: prepared.transaction.calls[0].data.replace(/0b22/, "0b23") }] })],
      ["別の鍵の署名", (_h, prepared) => signedWithOx(generatePrivateKey(), requestOf(prepared))],
      [
        "肩代わりの欄つきの封筒",
        (h, prepared) => {
          // 署名は P の signPayload に対する正しいもの。封筒にだけ、肩代わりの署名の欄を足す。
          const signature = Secp256k1.sign({ payload: prepared.signPayload, privateKey: h.privateKey });
          return TxEnvelopeTempo.serialize({ ...requestOf(prepared), feePayerSignature: signature } as never, { signature: { type: "secp256k1", signature } } as never) as Hex;
        },
      ],
      ["raw でない値", () => "0x" as Hex],
    ];
    for (const [name, make] of wrong) {
      const h = await startTempoHarness(TLS, closers);
      const prepared = await h.prepare();
      let calls = 0;
      // 鍵の面を差し替える（渡された serializer を使わず、別のものを返す）。
      (h.account as { signTransaction: unknown }).signTransaction = async (): Promise<Hex> => {
        calls += 1;
        return make(h, prepared);
      };
      const outcome = await h.rail.sign(prepared, signOptions(h));
      expect(outcome.ok, name).toBe(false);
      expect(outcome).toMatchObject({ signed: true });
      // 別の hash への署名は署名口の後段（復元した送金元）で、P への署名だが封筒が違うものは独立の検査で止まる。
      expect((outcome as { reason: string }).reason, name).toBe(name === "肩代わりの欄つきの封筒" ? "handover_check_envelope_fields" : "handover_sign_digest_mismatch");
      expect(JSON.stringify(outcome)).not.toContain("Payment ");
      expect(calls).toBe(1);
    }
  });

  test("対応しない鍵（viem の秘密鍵の local account でない）は、記録も鍵も 0 回で拒否", async () => {
    for (const [field, value] of [["type", "json-rpc"], ["source", "custom"], ["type", undefined]] as const) {
      const h = await startTempoHarness(TLS, closers);
      const prepared = await h.prepare();
      (h.account as unknown as Record<string, unknown>)[field] = value;
      const records: unknown[] = [];
      expect(await h.rail.sign(prepared, signOptions(h, records))).toEqual({ ok: false, reason: "handover_sign_key_unsupported", signed: false });
      expect(records).toEqual([]);
      expect(h.keyCalls()).toBe(0);
    }
  });

  test("鍵の関数が無い → signed: false（鍵は呼ばれていない）。記録も 0 回", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    (h.account as { signTransaction: unknown }).signTransaction = undefined;
    const records: unknown[] = [];
    expect(await h.rail.sign(prepared, signOptions(h, records))).toEqual({ ok: false, reason: "handover_sign_key_unavailable", signed: false });
    expect(records).toEqual([]);
  });

  test("待ちの間に capability の鍵を差し替えられても、読み直さない（署名するのは待ちの前に読んだ鍵）", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    let swappedCalls = 0;
    const outcome = await h.rail.sign(prepared, {
      beforeSign: async () => {
        (h.account as { signTransaction: unknown }).signTransaction = async (): Promise<Hex> => {
          swappedCalls += 1;
          return "0x" as Hex;
        };
      },
      issueBy: h.clock.ms + 60_000,
    });
    expect(outcome.ok).toBe(true);
    expect(swappedCalls).toBe(0);
    expect(h.keyCalls()).toBe(1);
  });

  test("鍵が投げた場合は signed: true（署名が存在し得る）で、値は渡らない", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    (h.account as { signTransaction: unknown }).signTransaction = async (): Promise<Hex> => Promise.reject(new Error("hsm timeout"));
    expect(await h.rail.sign(prepared, signOptions(h))).toEqual({ ok: false, reason: "handover_sign_failed", signed: true });
  });

  test("prototype: 署名のあとの封筒まで汚された場合（継承した feePayerSignature）、credential は出ない。出るなら P のもの", async () => {
    for (let after = 0; after <= 8; after += 1) {
      const h = await startTempoHarness(TLS, closers);
      const prepared = await h.prepare();
      let reads = 0;
      let outcome: Awaited<ReturnType<typeof h.rail.sign>>;
      try {
        outcome = await h.rail.sign(prepared, {
          beforeSign: async () => {
            Object.defineProperty(Object.prototype, "feePayerSignature", {
              configurable: true,
              enumerable: false,
              get() {
                reads += 1;
                return reads > after ? { r: 1n, s: 1n, yParity: 0 } : undefined;
              },
              set() {},
            });
          },
          issueBy: h.clock.ms + 60_000,
        });
      } finally {
        delete (Object.prototype as Record<string, unknown>)["feePayerSignature"];
      }
      if (outcome.ok) {
        const parsed = Credential.deserialize(outcome.issued.value) as unknown as { payload: { signature: Hex } };
        expect(check(parsed.payload.signature, prepared)).toEqual({ ok: true });
        expect(outcome.issued.expectedRef).toBe(keccak256(parsed.payload.signature));
      } else {
        expect(outcome.reason).toMatch(/^handover_(check|sign)_/);
      }
    }
  });
});

describe("credential（vi）", () => {
  test("credential が別の raw・別の challenge・別の送金元のものなら拒否。長さは見積もりと上限の内", async () => {
    const h = await startTempoHarness(TLS, closers);
    const prepared = await h.prepare();
    const raw = await signed(h, prepared);
    const good = tempoCredentialOf(prepared.challenge, raw, prepared.sender, 42431);
    expect(checkRawPreparedTransfer(raw, prepared, { value: good, maxCredentialBytes: MAX })).toEqual({ ok: true });
    const otherRaw = await signedWithoutGate(h, requestOf(prepared));
    // 同じ P への署名でも、別の raw（署名は決定的なので同じになる。違う取引のものを使う）。
    const foreign = signedWithOx(generatePrivateKey(), requestOf(prepared));
    expect(otherRaw).toBe(raw);
    const cases: [string, string][] = [
      ["別の raw", tempoCredentialOf(prepared.challenge, foreign, prepared.sender, 42431)],
      ["別の challenge", tempoCredentialOf({ ...(prepared.challenge as object), id: "other-id" }, raw, prepared.sender, 42431)],
      // id は同じで、ほかの欄だけ違う challenge（realm・期限）。
      ["同じ id・別の realm", tempoCredentialOf({ ...(prepared.challenge as object), realm: "other.example" }, raw, prepared.sender, 42431)],
      ["同じ id・別の期限", tempoCredentialOf({ ...(prepared.challenge as object), expires: "2099-01-01T00:00:00.000Z" }, raw, prepared.sender, 42431)],
      ["別の送金元", tempoCredentialOf(prepared.challenge, raw, OTHER, 42431)],
      ["別のチェーンの source", tempoCredentialOf(prepared.challenge, raw, prepared.sender, 4217)],
      ["credential でない文字列", "Payment not-base64"],
      ["空", ""],
    ];
    for (const [, value] of cases) {
      expect(checkRawPreparedTransfer(raw, prepared, { value, maxCredentialBytes: MAX })).toEqual({ ok: false, reason: "credential_payload" });
    }
    // 長さ: 見積もりが設定の上限を超える・実際が見積もりを超える。
    expect(checkRawPreparedTransfer(raw, prepared, { value: good, maxCredentialBytes: prepared.sizeBound })).toEqual({ ok: true });
    expect(checkRawPreparedTransfer(raw, prepared, { value: good, maxCredentialBytes: prepared.sizeBound - 1 })).toEqual({ ok: false, reason: "credential_size" });
    const small = { ...prepared, sizeBound: Buffer.byteLength(good) - 1 } as PreparedTempoTransfer;
    expect(checkRawPreparedTransfer(raw, small, { value: good, maxCredentialBytes: MAX })).toEqual({ ok: false, reason: "credential_size" });
    expect(checkRawPreparedTransfer(raw, { ...prepared, sizeBound: Buffer.byteLength(good) } as PreparedTempoTransfer, { value: good, maxCredentialBytes: MAX })).toEqual({ ok: true });
  });
});
