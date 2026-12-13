/**
 * 上流が MPP の受け渡しの記録・journal・store（`docs/handover-mpp-upstream-tasks.md` M-T5、設計 `docs/handover-mpp-upstream-design.md` §5.4・§8・§1b）。
 *
 * - `created` の `handover` 欄: `entry`（MPP は必須。無い行は `pay` と同じ = 今の行）と MPP の 3 欄（`rail`・`pricing.maxFee`・`pricing.estimate`）
 * - 行 `handover_tempo_authorization`: 厳密な形、発行の予約の後だけ、1 購入に 1 行まで、再生
 * - 再起動の照合: 記録あり・発行なし → `unknown`（再署名しない）
 * - 射影の `upstreamRail`（MPP だけ）。x402 の行・射影は 1 欄も変わらない
 *
 * 実 journal（一時ファイル）を使う。鍵・資金・ネットワークは使わない。
 */
import { mkdir, mkdtemp, open as openFile, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { handoverEntryOf, handoverProjectionOf } from "../../src/core/intent.js";
import { openJournal, type Journal } from "../../src/core/journal.js";
import {
  HANDOVER_TEMPO_AUTHORIZATION_EVENT,
  IntentStore,
  handoverBindingOf,
  handoverCreatedPatch,
  handoverFieldsOf,
  handoverTempoAuthorizationOf,
  type HandoverCreatedInput,
} from "../../src/core/store.js";
import { HANDOVER_TEMPO_ABSENT_FIELDS, HANDOVER_TEMPO_MAX_CHALLENGE_ID_BYTES, type HandoverTempoAuthorizationRecord } from "../../src/ports/handover-outbound.js";

const runtimeRoot = path.resolve(import.meta.dirname, "../../runtime");
const SOURCE_NETWORK = "eip155:84532";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const TEMPO = "eip155:42431";
const PATH_USD = "0x20c0000000000000000000000000000000000000";
const RECIPIENT = "0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1";
const SENDER = "0x1111111111111111111111111111111111111111";
const PROFILE_ID = "ho-usdc-mpp";
const URL = "https://provider.test/v1/paid?x=1";
const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const GEN = "0123456789abcdef0123456789abcdef";
const TERMS = `sha256:${"7".repeat(64)}`;
const ACCEPT_BY = 1_800_000_050_000;
const ISSUE_BY = 1_800_000_080_000;
const MEMO = `0x${"5a".repeat(32)}`;
const ISSUED = { headerName: "Authorization", headerSha256: "e".repeat(64), expiresAtMs: 1_800_000_200_000, storedBytes: 1400 };

const UPSTREAM_OFFER = { scheme: "tempo/charge", network: TEMPO, asset: PATH_USD, amount: "10000", payTo: RECIPIENT, extra: { realm: "provider.test" } };
const X402_OFFER = { scheme: "exact", network: SOURCE_NETWORK, asset: USDC, amount: "10000", payTo: RECIPIENT, maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" } };
const ESTIMATE = { gas: "59290", maxFeePerGas: "48000000001", bound: "2846", atMs: 1_800_000_000_000 };
const MPP_PRICING = { upstreamAmount: "10000", converted: "10000", fee: "3000", total: "13000", maxFee: "3000", estimate: ESTIMATE };

function input(n: number, orderDigest: string, mpp = true): HandoverCreatedInput {
  const total = mpp ? "13000" : "11000";
  const profileId = mpp ? PROFILE_ID : "ho-usdc";
  return {
    quoteId: `0xho-quote-${String(n)}`,
    principalId: "alice",
    requestId: `ho:${orderDigest}:${GEN}`,
    source: {
      amount: total,
      asset: USDC,
      network: SOURCE_NETWORK,
      offer: { scheme: "exact", network: SOURCE_NETWORK, asset: USDC, amount: total, payTo: "0xhandover-recipient", maxTimeoutSeconds: 60, extra: { entry: "handover", challengeNonce: `0xho-quote-${String(n)}`, expiresAt: 1_800_000_110, routeBinding: handoverBindingOf(profileId, URL, orderDigest, GEN) } },
    },
    destination: mpp ? { quoted: "10000", asset: PATH_USD, network: TEMPO } : { quoted: "10000", asset: USDC, network: SOURCE_NETWORK },
    quoteFingerprint: `sha256:${"0".repeat(64)}`,
    approvalDeadlineMs: ACCEPT_BY,
    handover: mpp
      ? { orderDigest, pay: "usdc", entry: "usdc-mpp", rail: "mpp", profileId, url: URL, gen: GEN, upstreamOffer: UPSTREAM_OFFER, pricing: MPP_PRICING, acceptBy: ACCEPT_BY, issueBy: ISSUE_BY, termsFingerprint: TERMS }
      : { orderDigest, pay: "usdc", profileId, url: URL, gen: GEN, upstreamOffer: X402_OFFER, pricing: { upstreamAmount: "10000", converted: "10000", fee: "1000", total: "11000" }, acceptBy: ACCEPT_BY, issueBy: ISSUE_BY, termsFingerprint: TERMS },
  };
}

function created(n: number, orderDigest: string, mpp = true): Record<string, unknown> {
  return handoverCreatedPatch(input(n, orderDigest, mpp)) as Record<string, unknown>;
}

function withHandover(change: (field: Record<string, unknown>, patch: Record<string, unknown>) => void, mpp = true): Record<string, unknown> {
  const patch = structuredClone(created(1, DIGEST_A, mpp));
  change(patch["handover"] as Record<string, unknown>, patch);
  return patch;
}

/** 形どおりの、署名の前の記録。 */
function record(overrides: Record<string, unknown> = {}): HandoverTempoAuthorizationRecord {
  const data = `0x95777d59${"0".repeat(24)}${RECIPIENT.slice(2).toLowerCase()}${(10000).toString(16).padStart(64, "0")}${MEMO.slice(2)}`;
  return {
    rv: 1,
    network: TEMPO,
    chainId: 42431,
    from: SENDER,
    to: PATH_USD,
    data,
    value: "0",
    feeToken: PATH_USD,
    gas: "59290",
    maxFeePerGas: "48000000001",
    maxPriorityFeePerGas: "1",
    nonce: "0",
    nonceKey: `0x${"f".repeat(64)}`,
    validBefore: 1_800_000_240,
    absent: [...HANDOVER_TEMPO_ABSENT_FIELDS],
    unsigned: `0x76${"ab".repeat(200)}`,
    signPayload: `0x${"c".repeat(64)}`,
    challengeId: "challenge-1",
    challengeExpiresAtMs: 1_800_000_300_000,
    recipient: RECIPIENT,
    amount: "10000",
    memo: MEMO,
    ...overrides,
  } as HandoverTempoAuthorizationRecord;
}

let dir: string;
let journal: Journal;
let store: IntentStore;

beforeEach(async () => {
  await mkdir(runtimeRoot, { recursive: true });
  dir = await mkdtemp(path.join(runtimeRoot, "handover-mpp-store-"));
  journal = await openJournal({ journalPath: path.join(dir, "journal.ndjson") });
  store = await IntentStore.load(journal);
});
afterEach(async () => {
  await journal.close().catch(() => undefined);
  await rm(dir, { recursive: true, force: true });
});

async function reopen(): Promise<IntentStore> {
  await journal.close();
  journal = await openJournal({ journalPath: path.join(dir, "journal.ndjson") });
  store = await IntentStore.load(journal);
  return store;
}

async function rows(): Promise<{ event: string; paymentId: string; patch: Record<string, unknown> }[]> {
  const text = await readFile(path.join(dir, "journal.ndjson"), "utf8");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { event: string; paymentId: string; patch: Record<string, unknown> });
}

/** `source_settled` まで進める。 */
async function settled(paymentId: string, n: number, orderDigest: string, mpp = true): Promise<void> {
  await store.append(paymentId, "created", created(n, orderDigest, mpp));
  await store.append(paymentId, "source_credential_bound", { digest: "d".repeat(64), payer: `0x${"1".repeat(40)}`, validBefore: 1_800_000_100 });
  await store.append(paymentId, "source_pending", {});
  await store.append(paymentId, "source_settled", { txRef: `0xtx-${String(n)}`, eventId: `0xnonce-${String(n)}` });
}

describe("created の handover 欄: entry と MPP の 3 欄", () => {
  test("MPP の行は entry・rail・maxFee・estimate を持ち、復元できる", () => {
    const patch = created(1, DIGEST_A);
    const field = patch["handover"] as Record<string, unknown>;
    expect(Object.keys(field).sort()).toEqual(["acceptBy", "entry", "gen", "issueBy", "method", "orderDigest", "pay", "pricing", "profileId", "rail", "termsFingerprint", "upstreamOffer", "url"]);
    expect(field["entry"]).toBe("usdc-mpp");
    expect(field["rail"]).toBe("mpp");
    expect(field["pricing"]).toEqual(MPP_PRICING);
    const fields = handoverFieldsOf(patch);
    expect(fields.handoverInvalid).toBeUndefined();
    expect(fields.handover).toMatchObject({ pay: "usdc", entry: "usdc-mpp", rail: "mpp", pricing: MPP_PRICING, upstreamOffer: UPSTREAM_OFFER });
    expect(handoverEntryOf(fields.handover!)).toBe("usdc-mpp");
  });

  test("x402 の行は今と 1 バイトも同じ（entry・rail・maxFee・estimate が無い）。入口の名前は pay", () => {
    const patch = created(1, DIGEST_A, false);
    const field = patch["handover"] as Record<string, unknown>;
    expect(Object.keys(field).sort()).toEqual(["acceptBy", "gen", "issueBy", "method", "orderDigest", "pay", "pricing", "profileId", "termsFingerprint", "upstreamOffer", "url"]);
    expect(Object.keys(field["pricing"] as object).sort()).toEqual(["converted", "fee", "total", "upstreamAmount"]);
    // 入力に `entry: pay` を書いても、行は同じ。
    const same = handoverCreatedPatch({ ...input(1, DIGEST_A, false), handover: { ...input(1, DIGEST_A, false).handover, entry: "usdc" } });
    expect(JSON.stringify(same)).toBe(JSON.stringify(patch));
    const restored = handoverFieldsOf(patch).handover!;
    expect(restored).not.toHaveProperty("entry");
    expect(restored).not.toHaveProperty("rail");
    expect(handoverEntryOf(restored)).toBe("usdc");
  });

  test("x402 で入口が pay と違う注文は entry だけを足す（rail は無い）", () => {
    const base = input(1, DIGEST_A, false);
    const patch = handoverCreatedPatch({ ...base, handover: { ...base.handover, entry: "usdc-v3" } }) as Record<string, unknown>;
    const field = patch["handover"] as Record<string, unknown>;
    expect(field["entry"]).toBe("usdc-v3");
    expect(field).not.toHaveProperty("rail");
    const restored = handoverFieldsOf(patch).handover!;
    expect(handoverEntryOf(restored)).toBe("usdc-v3");
    expect(restored.rail).toBeUndefined();
  });

  test("entry shape: 形の違う entry・MPP なのに entry が無い行は handoverInvalid", () => {
    const cases: [string, Record<string, unknown>][] = [
      ["MPP で entry が無い", withHandover((field) => delete field["entry"])],
      ["entry が空", withHandover((field) => (field["entry"] = ""))],
      ["entry が大文字", withHandover((field) => (field["entry"] = "USDC-MPP"))],
      ["entry が 33 字", withHandover((field) => (field["entry"] = "a".repeat(33)))],
      ["entry が - で始まる", withHandover((field) => (field["entry"] = "-mpp"))],
      ["entry が文字列でない", withHandover((field) => (field["entry"] = 1))],
      ["entry が undefined の値", withHandover((field) => (field["entry"] = undefined))],
      ["x402 の行で entry の形が違う", withHandover((field) => (field["entry"] = "a/b"), false)],
      ["x402 の行で entry が null", withHandover((field) => (field["entry"] = null), false)],
    ];
    for (const [name, patch] of cases) expect(handoverFieldsOf(patch), name).toEqual({ handoverInvalid: true });
    // 形の正しい entry は、x402 の行でも読める。
    expect(handoverFieldsOf(withHandover((field) => (field["entry"] = "usdc"), false)).handover?.entry).toBe("usdc");
  });

  test("MPP の 3 欄は必須で、形を検査する。x402 の行には置けない", () => {
    const pricing = (change: (p: Record<string, unknown>) => void) => (field: Record<string, unknown>) => {
      const next = structuredClone(field["pricing"]) as Record<string, unknown>;
      change(next);
      field["pricing"] = next;
    };
    const cases: [string, Record<string, unknown>][] = [
      ["rail が mpp 以外", withHandover((field) => (field["rail"] = "x402"))],
      ["rail が文字列でない", withHandover((field) => (field["rail"] = true))],
      ["maxFee が無い", withHandover(pricing((p) => delete p["maxFee"]))],
      ["estimate が無い", withHandover(pricing((p) => delete p["estimate"]))],
      ["maxFee が 10 進でない", withHandover(pricing((p) => (p["maxFee"] = "0x10")))],
      ["estimate の gas が無い", withHandover(pricing((p) => (p["estimate"] = { maxFeePerGas: "1", bound: "1", atMs: 1 })))],
      ["estimate の atMs が負", withHandover(pricing((p) => (p["estimate"] = { ...ESTIMATE, atMs: -1 })))],
      ["pricing に知らない鍵", withHandover(pricing((p) => (p["extra"] = "1")))],
      ["手数料がガス代の上限に足りない", withHandover(pricing((p) => (p["maxFee"] = "3001")))],
      ["handover に知らない鍵", withHandover((field) => (field["tempo"] = {}))],
      ["x402 の行に rail: x402", withHandover((field) => (field["rail"] = "x402"), false)],
      ["x402 の行に maxFee", withHandover(pricing((p) => (p["maxFee"] = "1")), false)],
      ["x402 の行に maxFee と estimate", withHandover(pricing((p) => Object.assign(p, { maxFee: "1", estimate: ESTIMATE })), false)],
      ["x402 の価格のまま rail: mpp", withHandover((field) => Object.assign(field, { rail: "mpp", entry: "usdc-mpp" }), false)],
      ["estimate に知らない鍵", withHandover(pricing((p) => (p["estimate"] = { ...ESTIMATE, extra: "1" })))],
      [
        "MPP の行なのに上流の offer が tempo/charge でない",
        withHandover((field, patch) => {
          field["upstreamOffer"] = { ...UPSTREAM_OFFER, scheme: "exact" };
          (patch["destination"] as Record<string, unknown>)["selectedOffer"] = { ...UPSTREAM_OFFER, scheme: "exact" };
        }),
      ],
    ];
    for (const [name, patch] of cases) expect(handoverFieldsOf(patch), name).toEqual({ handoverInvalid: true });
  });

  test("射影: MPP の注文だけ upstreamRail: mpp。x402 の射影には欄が無い", async () => {
    await settled("pay-mpp", 1, DIGEST_A);
    await settled("pay-x402", 2, DIGEST_B, false);
    const mpp = handoverProjectionOf(store.byPaymentId("pay-mpp")!);
    const x402 = handoverProjectionOf(store.byPaymentId("pay-x402")!);
    expect(mpp?.upstreamRail).toBe("mpp");
    expect(Object.keys(x402!).sort()).toEqual(["artifact", "deadlines", "issuanceReserved", "pay", "pricing", "profileId", "upstream"]);
    // 射影の価格は 4 欄のまま（ガス代の上限・見積もりは出さない）。
    expect(Object.keys(mpp!.pricing).sort()).toEqual(["converted", "fee", "total", "upstreamAmount"]);
    expect(Object.keys(mpp!).sort()).toEqual(["artifact", "deadlines", "issuanceReserved", "pay", "pricing", "profileId", "upstream", "upstreamRail"]);
  });
});

describe("handoverTempoAuthorizationOf（厳密な形）", () => {
  test("形どおりの記録は読める（鍵はちょうど 22）", () => {
    expect(handoverTempoAuthorizationOf(record())).toEqual(record());
    expect(Object.keys(record())).toHaveLength(22);
    // challenge の id は上限ちょうどまで（rail の候補の選別と同じ上限）。
    expect(HANDOVER_TEMPO_MAX_CHALLENGE_ID_BYTES).toBe(512);
    expect(handoverTempoAuthorizationOf(record({ challengeId: "c".repeat(512) }))?.challengeId).toHaveLength(512);
  });

  test("row shape: 形の違う記録は読まない", () => {
    const without = (key: string): Record<string, unknown> => {
      const { [key]: _dropped, ...rest } = record() as unknown as Record<string, unknown>;
      return rest;
    };
    const cases: [string, unknown][] = [
      ["object でない", "x"],
      ["null", null],
      ["配列", [record()]],
      ["知らない鍵", { ...record(), signature: "0x00" }],
      ["raw の欄", { ...record(), raw: "0x76" }],
      ["rv が 2", record({ rv: 2 })],
      ["network と chainId が食い違う", record({ network: "eip155:4217" })],
      ["chainId が文字列", record({ chainId: "42431" })],
      ["from が address でない", record({ from: "0x1" })],
      ["to が address でない", record({ to: "" })],
      ["feeToken が address でない", record({ feeToken: "0xzz" })],
      ["value が 0 でない", record({ value: "1" })],
      ["nonce が 0 でない", record({ nonce: "1" })],
      ["nonce が数", record({ nonce: 0 })],
      ["nonceKey が 16 進でない", record({ nonceKey: "ff" })],
      ["nonceKey が 33 バイト", record({ nonceKey: `0x1${"0".repeat(64)}` })],
      ["gas が 10 進でない", record({ gas: "0x10" })],
      ["maxFeePerGas が数", record({ maxFeePerGas: 1 })],
      ["maxPriorityFeePerGas が負", record({ maxPriorityFeePerGas: "-1" })],
      ["validBefore が 0", record({ validBefore: 0 })],
      ["validBefore が小数", record({ validBefore: 1.5 })],
      ["challengeExpiresAtMs が文字列", record({ challengeExpiresAtMs: "1" })],
      ["absent が足りない", record({ absent: ["validAfter"] })],
      ["absent の順が違う", record({ absent: [...HANDOVER_TEMPO_ABSENT_FIELDS].reverse() })],
      ["absent が多い", record({ absent: [...HANDOVER_TEMPO_ABSENT_FIELDS, "x"] })],
      ["unsigned が 16 進でない", record({ unsigned: "0xzz" })],
      ["unsigned が空", record({ unsigned: "0x" })],
      ["unsigned が大きすぎる", record({ unsigned: `0x${"ab".repeat(513)}` })],
      ["signPayload が 32 バイトでない", record({ signPayload: "0x12" })],
      ["challengeId が空", record({ challengeId: "" })],
      ["challengeId が長すぎる", record({ challengeId: "c".repeat(513) })],
      ["data が transferWithMemo の長さでない", record({ data: "0x95777d59" })],
      ["data の selector が transferWithMemo でない", record({ data: `0x00000000${record().data.slice(10)}` })],
      ["data の selector が transfer", record({ data: `0xa9059cbb${record().data.slice(10)}` })],
      ["challengeId が上限 + 1", record({ challengeId: "c".repeat(HANDOVER_TEMPO_MAX_CHALLENGE_ID_BYTES + 1) })],
      ["data が大文字", record({ data: record().data.toUpperCase().replace("0X", "0x") })],
      ["recipient が data と違う", record({ recipient: SENDER })],
      ["amount が data と違う", record({ amount: "10001" })],
      ["memo が data と違う", record({ memo: `0x${"00".repeat(32)}` })],
      ...Object.keys(record()).map((key): [string, unknown] => [`${key} が無い`, without(key)]),
    ];
    for (const [name, value] of cases) expect(handoverTempoAuthorizationOf(value), name).toBeUndefined();
  });
});

describe("行 handover_tempo_authorization（store）", () => {
  test("予約の後に 1 行だけ書ける。行は注文・受信支払いの識別子・challenge の id に結び付き、再生しても同じ", async () => {
    await settled("pay-1", 1, DIGEST_A);
    expect(await store.reserveHandoverIssuance("pay-1", DIGEST_A, "inbound-1")).toBe("reserved");
    expect(await store.recordHandoverTempoAuthorization("pay-1", record())).toBe("recorded");
    const written = (await rows()).filter((row) => row.event === HANDOVER_TEMPO_AUTHORIZATION_EVENT);
    expect(written).toHaveLength(1);
    expect(written[0]!.paymentId).toBe("pay-1");
    expect(written[0]!.patch).toEqual({ orderDigest: DIGEST_A, inboundIdentity: "inbound-1", authorization: record() });
    expect((written[0]!.patch["authorization"] as { challengeId: string }).challengeId).toBe("challenge-1");
    expect(store.byPaymentId("pay-1")?.handover?.tempoAuthorization).toEqual(record());
    expect(store.byPaymentId("pay-1")?.status).toBe("source_settled");
    // 行は署名・credential を持たない（公開の値だけ）。
    expect(JSON.stringify(written[0])).not.toMatch(/Payment |signature|credential/);
    // 発行まで進められる。
    expect(await store.recordHandoverIssued("pay-1", ISSUED)).toBe("recorded");
    const reopened = await reopen();
    expect(reopened.byPaymentId("pay-1")?.status).toBe("credential_issued");
    expect(reopened.byPaymentId("pay-1")?.handover?.tempoAuthorization).toEqual(record());
    expect(reopened.byPaymentId("pay-1")?.handoverInvalid).toBeUndefined();
    expect(reopened.handoverIntents()[0]).toMatchObject({ reservedIssuance: true, tempoAuthorized: true, issued: true });
  });

  test("before reservation: 予約の前には書けない（1 バイトも書かない）", async () => {
    await settled("pay-1", 1, DIGEST_A);
    const before = (await rows()).length;
    expect(await store.recordHandoverTempoAuthorization("pay-1", record())).toBe("unavailable");
    expect((await rows()).length).toBe(before);
    expect(store.byPaymentId("pay-1")?.handover?.tempoAuthorization).toBeUndefined();
    // settle の前・知らない購入も同じ。
    await store.append("pay-2", "created", created(2, DIGEST_B));
    expect(await store.recordHandoverTempoAuthorization("pay-2", record())).toBe("unavailable");
    expect(await store.recordHandoverTempoAuthorization("pay-none", record())).toBe("unavailable");
    expect((await rows()).filter((row) => row.event === HANDOVER_TEMPO_AUTHORIZATION_EVENT)).toEqual([]);
  });

  test("second row: 1 購入に 1 行まで（同じ記録でも、別の記録でも）", async () => {
    await settled("pay-1", 1, DIGEST_A);
    await store.reserveHandoverIssuance("pay-1", DIGEST_A, "inbound-1");
    expect(await store.recordHandoverTempoAuthorization("pay-1", record())).toBe("recorded");
    expect(await store.recordHandoverTempoAuthorization("pay-1", record())).toBe("unavailable");
    expect(await store.recordHandoverTempoAuthorization("pay-1", record({ challengeId: "challenge-2" }))).toBe("unavailable");
    expect((await rows()).filter((row) => row.event === HANDOVER_TEMPO_AUTHORIZATION_EVENT)).toHaveLength(1);
    expect(store.byPaymentId("pay-1")?.handover?.tempoAuthorization?.challengeId).toBe("challenge-1");
  });

  test("形の違う記録・x402 の注文・発行の後には書けない", async () => {
    await settled("pay-1", 1, DIGEST_A);
    await store.reserveHandoverIssuance("pay-1", DIGEST_A, "inbound-1");
    expect(await store.recordHandoverTempoAuthorization("pay-1", record({ nonce: "1" }))).toBe("unavailable");
    expect(await store.recordHandoverTempoAuthorization("pay-1", { ...record(), raw: "0x76" } as never)).toBe("unavailable");
    // x402 の注文。
    await settled("pay-x", 2, DIGEST_B, false);
    await store.reserveHandoverIssuance("pay-x", DIGEST_B, "inbound-2");
    expect(await store.recordHandoverTempoAuthorization("pay-x", record())).toBe("unavailable");
    // 署名の前の記録が無い MPP の注文は、発行にできない（1 バイトも書かない）。
    const before = (await rows()).length;
    expect(await store.recordHandoverIssued("pay-1", ISSUED)).toBe("unavailable");
    expect((await rows()).length).toBe(before);
    expect(store.byPaymentId("pay-1")?.status).toBe("source_settled");
    expect((await rows()).filter((row) => row.event === HANDOVER_TEMPO_AUTHORIZATION_EVENT)).toEqual([]);
    // 記録 → 発行の後には、記録は書けない。
    expect(await store.recordHandoverTempoAuthorization("pay-1", record())).toBe("recorded");
    expect(await store.recordHandoverIssued("pay-1", ISSUED)).toBe("recorded");
    expect(await store.recordHandoverTempoAuthorization("pay-1", record({ challengeId: "challenge-2" }))).toBe("unavailable");
    expect((await rows()).filter((row) => row.event === HANDOVER_TEMPO_AUTHORIZATION_EVENT)).toHaveLength(1);
  });

  test("replay: 署名の前の記録の無い発行の行（MPP）は、発行にならない（読めない記録と同じ扱い）", async () => {
    await settled("pay-1", 1, DIGEST_A);
    await store.reserveHandoverIssuance("pay-1", DIGEST_A, "inbound-1");
    await store.append("pay-1", "handover_issued", { ...ISSUED });
    const now = store.byPaymentId("pay-1");
    expect(now?.status).not.toBe("credential_issued");
    expect(now?.handoverInvalid).toBe(true);
    // journal を開き直しても同じ（行から読み直す）。発行は無く、照合は `unknown` にする。
    const reopened = await reopen();
    const replayedIntent = reopened.byPaymentId("pay-1");
    expect(replayedIntent?.status).toBe("unknown");
    expect(replayedIntent?.handoverInvalid).toBe(true);
    expect(replayedIntent?.handover?.issuance).toBeUndefined();
  });

  test("journal に書けなければ reject（集合にも記録にも入れない）", async () => {
    await settled("pay-1", 1, DIGEST_A);
    await store.reserveHandoverIssuance("pay-1", DIGEST_A, "inbound-1");
    await journal.close();
    await expect(store.recordHandoverTempoAuthorization("pay-1", record())).rejects.toBeDefined();
    expect(store.byPaymentId("pay-1")?.handover?.tempoAuthorization).toBeUndefined();
  });

  test("同時に 2 回呼んでも、書けるのは 1 回（1 行）", async () => {
    await settled("pay-1", 1, DIGEST_A);
    await store.reserveHandoverIssuance("pay-1", DIGEST_A, "inbound-1");
    const results = await Promise.all([
      store.recordHandoverTempoAuthorization("pay-1", record()),
      store.recordHandoverTempoAuthorization("pay-1", record({ challengeId: "challenge-2" })),
      store.recordHandoverTempoAuthorization("pay-1", record()),
    ]);
    expect(results).toEqual(["recorded", "unavailable", "unavailable"]);
    expect((await rows()).filter((row) => row.event === HANDOVER_TEMPO_AUTHORIZATION_EVENT)).toHaveLength(1);
    expect(store.byPaymentId("pay-1")?.handover?.tempoAuthorization?.challengeId).toBe("challenge-1");
  });

  test("fsync の失敗は reject（成否不明）。記録は進まず、やり直しても書けない。再起動の後は unknown", async () => {
    await settled("pay-1", 1, DIGEST_A);
    await store.reserveHandoverIssuance("pay-1", DIGEST_A, "inbound-1");
    const probe = await openFile(path.join(dir, "fsync-probe"), "a");
    const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
    await probe.close();
    const spy = vi.spyOn(proto, "sync").mockRejectedValueOnce(new Error("fsync failed"));
    try {
      await expect(store.recordHandoverTempoAuthorization("pay-1", record())).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    // 成否不明: 記憶の上では記録なし（鍵は呼ばれない）。状態も進まない。
    expect(store.byPaymentId("pay-1")?.handover?.tempoAuthorization).toBeUndefined();
    expect(store.byPaymentId("pay-1")?.status).toBe("source_settled");
    // やり直し: journal は閉じたまま（書けない）。「書けた」とは決して返らない。
    const retry = await store.recordHandoverTempoAuthorization("pay-1", record()).then(
      (value) => value,
      () => "rejected" as const,
    );
    expect(retry).not.toBe("recorded");
    // 再起動: 行がディスクに残っていても、いなくても、予約の後なので unknown（再署名しない）。行は高々 1 つ。
    const reopened = await reopen();
    expect(reopened.byPaymentId("pay-1")?.status).toBe("unknown");
    expect((await rows()).filter((row) => row.event === HANDOVER_TEMPO_AUTHORIZATION_EVENT).length).toBeLessThanOrEqual(1);
    expect(await reopened.recordHandoverTempoAuthorization("pay-1", record())).toBe("unavailable");
  });
});

describe("再生（journal を直接書いた行）", () => {
  const row = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({ orderDigest: DIGEST_A, inboundIdentity: "inbound-1", authorization: record(), ...overrides });

  async function replayed(write: () => Promise<void>): Promise<IntentStore> {
    await settled("pay-1", 1, DIGEST_A);
    await write();
    return reopen();
  }

  test("形どおりの行は記録に入る", async () => {
    const reopened = await replayed(async () => {
      await store.reserveHandoverIssuance("pay-1", DIGEST_A, "inbound-1");
      await journal.append({ paymentId: "pay-1", event: HANDOVER_TEMPO_AUTHORIZATION_EVENT, patch: row() });
    });
    expect(reopened.byPaymentId("pay-1")?.handover?.tempoAuthorization).toEqual(record());
  });

  const invalidRows: [string, Record<string, unknown>[], boolean][] = [
    ["row shape: 形の違う記録", [row({ authorization: record({ nonce: "1" }) })], true],
    ["row shape: 行に知らない鍵", [row({ extra: 1 })], true],
    ["row shape: 記録が無い", [{ orderDigest: DIGEST_A, inboundIdentity: "inbound-1" }], true],
    ["行の注文が予約と違う", [row({ orderDigest: DIGEST_B })], true],
    ["行の受信支払いの識別子が予約と違う", [row({ inboundIdentity: "inbound-9" })], true],
    ["second row: 2 行目", [row(), row()], true],
    ["second row: 2 行目（別の challenge）", [row(), row({ authorization: record({ challengeId: "challenge-2" }) })], true],
    ["before reservation: 予約の前の行", [row()], false],
  ];
  test.each(invalidRows)("%s → handoverInvalid（実行しない）。再起動の照合は unknown", async (_name, patches, reserve) => {
    const reopened = await replayed(async () => {
      if (reserve) await store.reserveHandoverIssuance("pay-1", DIGEST_A, "inbound-1");
      for (const patch of patches) await journal.append({ paymentId: "pay-1", event: HANDOVER_TEMPO_AUTHORIZATION_EVENT, patch });
    });
    const intent = reopened.byPaymentId("pay-1")!;
    expect(intent.handoverInvalid).toBe(true);
    expect(intent.handover).toBeUndefined();
    // 署名があるかもしれない: 未発行（払い戻せる状態）にしない。
    expect(intent.status).toBe("unknown");
    expect(intent.terminalReason).toBe("interrupted_after_reservation");
    expect(reopened.handoverIntents()[0]).toMatchObject({ invalid: true, tempoAuthorized: true });
    // 読めない注文には、もう書けない・発行もできない。
    expect(await reopened.recordHandoverTempoAuthorization("pay-1", record())).toBe("unavailable");
    expect(await reopened.recordHandoverIssued("pay-1", ISSUED)).toBe("unavailable");
  });

  test("x402 の注文への行も handoverInvalid（x402 の注文は、この行を持たない）", async () => {
    await settled("pay-x", 1, DIGEST_A, false);
    await store.reserveHandoverIssuance("pay-x", DIGEST_A, "inbound-1");
    await journal.append({ paymentId: "pay-x", event: HANDOVER_TEMPO_AUTHORIZATION_EVENT, patch: row() });
    const reopened = await reopen();
    expect(reopened.byPaymentId("pay-x")?.handoverInvalid).toBe(true);
    expect(reopened.byPaymentId("pay-x")?.status).toBe("unknown");
  });

  test("terminal: 「送っていない」終端（paid_undelivered）の注文に行がある → handoverInvalid、状態は unknown に閉じる（耐久の行）", async () => {
    await settled("pay-1", 1, DIGEST_A);
    await store.append("pay-1", "paid_undelivered", { outcome: "not_sent", reason: "offer_unavailable" });
    expect(store.byPaymentId("pay-1")?.status).toBe("paid_undelivered");
    await journal.append({ paymentId: "pay-1", event: HANDOVER_TEMPO_AUTHORIZATION_EVENT, patch: row() });
    const reopened = await reopen();
    const intent = reopened.byPaymentId("pay-1")!;
    expect(intent.handoverInvalid).toBe(true);
    expect(intent.status).toBe("unknown");
    expect(intent.destination.outcome).toBe("unknown");
    expect(intent.terminalReason).toBe("handover_authorization_inconsistent");
    expect((await rows()).at(-1)).toMatchObject({ paymentId: "pay-1", event: "unknown", patch: { outcome: "unknown", reason: "handover_authorization_inconsistent" } });
    // もう一度開いても行は増えない。
    const count = (await rows()).length;
    expect((await reopen()).byPaymentId("pay-1")?.status).toBe("unknown");
    expect((await rows()).length).toBe(count);
  });

  test("terminal: 行のあとに「送っていない」終端の行が来ても、unknown に閉じる（形どおりの行でも）", async () => {
    await settled("pay-1", 1, DIGEST_A);
    await store.reserveHandoverIssuance("pay-1", DIGEST_A, "inbound-1");
    expect(await store.recordHandoverTempoAuthorization("pay-1", record())).toBe("recorded");
    await journal.append({ paymentId: "pay-1", event: "paid_undelivered", patch: { outcome: "not_sent", reason: "offer_unavailable" } });
    const reopened = await reopen();
    expect(reopened.byPaymentId("pay-1")?.status).toBe("unknown");
    expect(reopened.byPaymentId("pay-1")?.destination.outcome).toBe("unknown");
    expect(reopened.byPaymentId("pay-1")?.terminalReason).toBe("handover_authorization_inconsistent");
  });

  test("terminal: 支払いの前（created）の注文に行がある → 開いた注文にしない", async () => {
    await store.append("pay-1", "created", created(1, DIGEST_A));
    await journal.append({ paymentId: "pay-1", event: HANDOVER_TEMPO_AUTHORIZATION_EVENT, patch: row() });
    const reopened = await reopen();
    expect(reopened.byPaymentId("pay-1")?.handoverInvalid).toBe(true);
    expect(reopened.byPaymentId("pay-1")?.status).toBe("unknown");
  });

  test("orphan: 注文より前に行がある → あとから来た注文は、開いた注文にならない。注文が来なければ何も起きない", async () => {
    await journal.append({ paymentId: "pay-1", event: HANDOVER_TEMPO_AUTHORIZATION_EVENT, patch: row() });
    await journal.append({ paymentId: "pay-never", event: HANDOVER_TEMPO_AUTHORIZATION_EVENT, patch: row() });
    await journal.append({ paymentId: "pay-1", event: "created", patch: created(1, DIGEST_A) });
    const reopened = await reopen();
    const intent = reopened.byPaymentId("pay-1")!;
    expect(intent.handoverInvalid).toBe(true);
    expect(intent.handover).toBeUndefined();
    expect(intent.status).toBe("unknown");
    expect(intent.terminalReason).toBe("handover_authorization_inconsistent");
    expect(reopened.byPaymentId("pay-never")).toBeUndefined();
    expect(reopened.handoverIntents().map((state) => state.paymentId)).toEqual(["pay-1"]);
  });

  test("handover 欄の読めない注文（handoverInvalid）への行も、unknown に閉じる", async () => {
    await store.append("pay-1", "created", withHandover((field) => (field["gen"] = "xyz")));
    await store.append("pay-1", "paid_undelivered", { outcome: "not_sent", reason: "offer_unavailable" });
    await journal.append({ paymentId: "pay-1", event: HANDOVER_TEMPO_AUTHORIZATION_EVENT, patch: row() });
    const reopened = await reopen();
    expect(reopened.byPaymentId("pay-1")?.handoverInvalid).toBe(true);
    expect(reopened.byPaymentId("pay-1")?.status).toBe("unknown");
  });

  test("発行済み（行 → 発行）のあとの 2 行目は、発行の記録を読めなくする（fail closed）。形どおりの 1 行だけなら発行済みのまま", async () => {
    await settled("pay-1", 1, DIGEST_A);
    await store.reserveHandoverIssuance("pay-1", DIGEST_A, "inbound-1");
    await store.recordHandoverTempoAuthorization("pay-1", record());
    await store.recordHandoverIssued("pay-1", ISSUED);
    expect((await reopen()).byPaymentId("pay-1")?.status).toBe("credential_issued");
    await journal.append({ paymentId: "pay-1", event: HANDOVER_TEMPO_AUTHORIZATION_EVENT, patch: row() });
    const reopened = await reopen();
    expect(reopened.byPaymentId("pay-1")?.handoverInvalid).toBe(true);
    expect(reopened.byPaymentId("pay-1")?.handover).toBeUndefined();
    expect(reopened.byPaymentId("pay-1")?.status).toBe("unknown");
  });

  test("この口でない購入への行は無視する", async () => {
    await store.append("pay-s", "created", { quoteId: "0xq", routeId: "r", principalId: "alice", requestId: "req", source: { amount: "1", asset: USDC, network: SOURCE_NETWORK }, destination: { quoted: "1", asset: USDC, network: SOURCE_NETWORK }, quoteFingerprint: "f", approvalDeadlineMs: ACCEPT_BY });
    await journal.append({ paymentId: "pay-s", event: HANDOVER_TEMPO_AUTHORIZATION_EVENT, patch: row() });
    const reopened = await reopen();
    expect(reopened.byPaymentId("pay-s")?.handoverInvalid).toBeUndefined();
    expect(reopened.byPaymentId("pay-s")?.status).toBe("created");
  });
});

describe("再起動の照合（設計 §5.4: 行が 1 つ増えても帰結は同じ）", () => {
  test("予約あり・記録あり・発行なし → unknown／interrupted_after_reservation。再署名しない", async () => {
    await settled("pay-1", 1, DIGEST_A);
    await store.reserveHandoverIssuance("pay-1", DIGEST_A, "inbound-1");
    await store.recordHandoverTempoAuthorization("pay-1", record());
    const reopened = await reopen();
    const intent = reopened.byPaymentId("pay-1")!;
    expect(intent.status).toBe("unknown");
    expect(intent.terminalReason).toBe("interrupted_after_reservation");
    // 記録は残る（運用者が署名の対象を読める）。
    expect(intent.handover?.tempoAuthorization).toEqual(record());
    // 同じ注文・同じ受信支払いでは、もう予約も記録も発行もできない。
    expect(await reopened.reserveHandoverIssuance("pay-1", DIGEST_A, "inbound-1")).not.toBe("reserved");
    expect(await reopened.recordHandoverTempoAuthorization("pay-1", record())).toBe("unavailable");
    expect(await reopened.recordHandoverIssued("pay-1", ISSUED)).toBe("unavailable");
    // もう一度開いても行は増えない。
    const count = (await rows()).length;
    await reopen();
    expect((await rows()).length).toBe(count);
  });

  test("予約あり・記録なし（MPP）→ 今と同じ unknown。予約なし → 今と同じ（unknown にしない）", async () => {
    await settled("pay-1", 1, DIGEST_A);
    await store.reserveHandoverIssuance("pay-1", DIGEST_A, "inbound-1");
    await settled("pay-2", 2, DIGEST_B);
    const reopened = await reopen();
    expect(reopened.byPaymentId("pay-1")?.status).toBe("unknown");
    expect(reopened.byPaymentId("pay-1")?.terminalReason).toBe("interrupted_after_reservation");
    expect(reopened.byPaymentId("pay-2")?.terminalReason).not.toBe("interrupted_after_reservation");
    expect(reopened.handoverIntents().find((state) => state.paymentId === "pay-2")).not.toHaveProperty("tempoAuthorized");
  });

  test("記録あり・発行あり → credential_issued のまま", async () => {
    await settled("pay-1", 1, DIGEST_A);
    await store.reserveHandoverIssuance("pay-1", DIGEST_A, "inbound-1");
    await store.recordHandoverTempoAuthorization("pay-1", record());
    await store.recordHandoverIssued("pay-1", ISSUED);
    const reopened = await reopen();
    expect(reopened.byPaymentId("pay-1")?.status).toBe("credential_issued");
    expect(handoverProjectionOf(reopened.byPaymentId("pay-1")!)).toMatchObject({ upstreamRail: "mpp", artifact: "stored", headerName: "Authorization" });
  });
});
