/**
 * 上流が MPP の受け渡しの発行と再起動（`docs/handover-mpp-upstream-tasks.md` M-T7c、設計 `docs/handover-mpp-upstream-design.md` §5）。
 *
 * 順序: 読み直し（大きさ）→ 用意 → 発行の予約 → 再確認 → 署名口（記録はその中）→ ヘッダと寿命 → 保管 → 行。
 * - 用意の失敗は予約の前（未発行。署名 0 回）。予約から先の失敗は `unknown`（再署名しない）
 * - 署名の前の記録を書けない・fsync できないと署名 0 回（要件 AC-M9）
 * - 停止点ごとの再起動: 署名は合わせて高々 1 回
 * - 上限いっぱいの credential の発行 → 保管 → 再起動 → 取り直し（AC-M13）
 *
 * 偽物は rail と時計だけ（Tempo の rail の中身は `handover-tempo-*.test.ts`）。鍵・資金・ネットワークは使わない。
 */
import { readFileSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { handoverDisclosuresOf, handoverOrderDigestOf } from "../../src/core/handover.js";
import type { HandoverOrderCreated, HandoverPurchaseResult, HandoverStopPoint } from "../../src/core/handover-types.js";
import { HANDOVER_TEMPO_ABSENT_FIELDS, type HandoverTempoAuthorizationRecord, type IssuedTempoCredential, type PreparedTempoTransfer, type SignTempoOptions, type SignTempoOutcome } from "../../src/ports/handover-outbound.js";
import { ORDER_A, ORDER_B, PROVIDER_PAY_TO, URL_A, makeWorkDir, presentedFor, removeWorkDir, vaultFilesOf } from "./handover-core-helpers.js";
import { MPP_UPSTREAM_OFFER, PATH_USD, TEMPO_NETWORK, USDC_MPP_ENTRY, ZUSDC_MPP_ENTRY, openMppHarness, type MppHarness, type MppHarnessOptions } from "./handover-mpp-core-helpers.js";

const ALICE = "alice";
const BOB = "bob";
const WIDE = { purchasesPerMinutePerSource: 100, purchasesPerMinuteGlobal: 100, quotesPerMinutePerSource: 100, quotesPerMinuteGlobal: 100, perHostPerMinute: 100 } as const;
const MAX_CREDENTIAL_BYTES = 6144;
const SENDER = "0x1111111111111111111111111111111111111111";
const MEMO = `0x${"5a".repeat(32)}`;
const CAP = "3416";
const ISSUED_ROWS = ["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_settled", "handover_issuance_reserved", "handover_tempo_authorization", "handover_issued"];

let workDir: string;
let opened: MppHarness[];
/** 偽の鍵が呼ばれた回数（harness をまたいで数える）。 */
let keyCalls: number;

beforeEach(async () => {
  workDir = await makeWorkDir("handover-mpp-issue-");
  opened = [];
  keyCalls = 0;
});
afterEach(async () => {
  for (const harness of opened) await harness.close();
  await removeWorkDir(workDir);
});

function rows(h: MppHarness): { paymentId: string; event: string; patch: Record<string, unknown> }[] {
  return readFileSync(h.journalPath, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { paymentId: string; event: string; patch: Record<string, unknown> });
}
const events = (h: MppHarness): string[] => rows(h).map((row) => row.event);

/** 形どおりの、署名の前の記録（中身は偽物。形は store の検査を通る）。 */
function recordOf(nowMs: number): HandoverTempoAuthorizationRecord {
  const data = `0x95777d59${"0".repeat(24)}${PROVIDER_PAY_TO.slice(2).toLowerCase()}${(10000).toString(16).padStart(64, "0")}${MEMO.slice(2)}`;
  return {
    rv: 1,
    network: TEMPO_NETWORK,
    chainId: 42431,
    from: SENDER,
    to: PATH_USD,
    data,
    value: "0",
    feeToken: PATH_USD,
    gas: "64290",
    maxFeePerGas: "48000000001",
    maxPriorityFeePerGas: "1",
    nonce: "0",
    nonceKey: `0x${"f".repeat(64)}`,
    validBefore: Math.floor(nowMs / 1000) + 240,
    absent: [...HANDOVER_TEMPO_ABSENT_FIELDS],
    unsigned: `0x76${"ab".repeat(200)}`,
    signPayload: `0x${"c".repeat(64)}`,
    challengeId: "challenge-1",
    challengeExpiresAtMs: nowMs + 300_000,
    recipient: PROVIDER_PAY_TO,
    amount: "10000",
    memo: MEMO,
  } as HandoverTempoAuthorizationRecord;
}

function preparedOf(h: MppHarness, overrides: Partial<PreparedTempoTransfer> = {}): PreparedTempoTransfer {
  const nowMs = h.clock.now();
  const record = recordOf(nowMs);
  return Object.freeze({
    profileId: "ho-usdc-mpp",
    transaction: Object.freeze({}) as never,
    sender: SENDER,
    signPayload: record.signPayload as `0x${string}`,
    unsigned: record.unsigned as `0x${string}`,
    challenge: Object.freeze({}),
    challengeId: record.challengeId,
    challengeExpiresAtMs: record.challengeExpiresAtMs,
    expiresAtMs: nowMs + 240_000,
    block: Object.freeze({ timestamp: Math.floor(nowMs / 1000), readAtWallMs: nowMs, readAtMonotonicMs: 0 }),
    sizeBound: 1500,
    record,
    ...overrides,
  }) as PreparedTempoTransfer;
}

const valueOf = (bytes: number): string => `Payment ${"A".repeat(bytes - 8)}`;

interface WireOptions {
  readonly value?: string;
  readonly issued?: Partial<IssuedTempoCredential>;
  /** 鍵を呼ぶ直前（記録の後）に呼ぶ。投げれば、そこで止まったのと同じ。 */
  readonly beforeKey?: () => void | Promise<void>;
  /** 鍵を呼んだ後・結果を返す前に呼ぶ（署名の途中）。 */
  readonly afterKey?: () => void | Promise<void>;
  /** `beforeSign` を待たずに鍵を呼ぶ偽物（rail の欠陥の模擬）ではなく、core の側の記録を観測する。 */
  readonly seen?: { rowsAtKey?: string[] };
}

/** 偽の Tempo の rail に、用意と署名の既定の中身を入れる（署名口の順序: 記録 → 鍵）。 */
function wire(h: MppHarness, options: WireOptions = {}): void {
  h.tempo.prepareImpl = async () => ({ ok: true, prepared: preparedOf(h) });
  h.tempo.signImpl = async (prepared: PreparedTempoTransfer, sign: SignTempoOptions): Promise<SignTempoOutcome> => {
    try {
      await sign.beforeSign(prepared.record);
    } catch {
      return { ok: false, reason: "handover_sign_record_failed", signed: false };
    }
    await options.beforeKey?.();
    if (options.seen !== undefined) options.seen.rowsAtKey = events(h);
    keyCalls += 1;
    await options.afterKey?.();
    return { ok: true, issued: { name: "Authorization", value: options.value ?? valueOf(1400), expiresAtMs: prepared.expiresAtMs, expectedRef: `0x${"9".repeat(64)}`, ...options.issued } };
  };
}

async function start(options: MppHarnessOptions = {}, wiring: WireOptions | false = {}): Promise<MppHarness> {
  const harness = await openMppHarness(workDir, { ...options, limits: { ...WIDE, ...options.limits } });
  opened.push(harness);
  if (wiring !== false) wire(harness, wiring);
  return harness;
}

async function order(h: MppHarness, entry: string = USDC_MPP_ENTRY, principalId: string = ALICE, value: string = ORDER_A): Promise<HandoverOrderCreated> {
  const result = await h.core.open({ principalId, pay: entry, order: value, url: URL_A });
  if (result.kind !== "created") throw new Error(`order was not created: ${JSON.stringify(result)}`);
  return result;
}

/** 注文ごとに同じ credential を出す（再送・再起動の後も、最初に結び付けたものと同じ）。 */
const presentedByOrder = new Map<string, ReturnType<typeof presentedFor>>();
function buy(h: MppHarness, created: HandoverOrderCreated, entry: string = USDC_MPP_ENTRY, principalId: string = ALICE, value: string = ORDER_A): Promise<HandoverPurchaseResult> {
  const key = `${workDir}|${created.paymentId}`;
  const presented = presentedByOrder.get(key) ?? presentedFor(created.offer, h.clock.now());
  presentedByOrder.set(key, presented);
  return h.core.purchase({ principalId, pay: entry, order: value, url: URL_A, presented });
}

const retrieve = (h: MppHarness, entry: string = USDC_MPP_ENTRY, principalId: string = ALICE, value: string = ORDER_A): Promise<unknown> => h.core.retrieve({ principalId, pay: entry, order: value, url: URL_A });

describe("発行（設計 §5）", () => {
  test("順序どおりに進み、200 の材料は Authorization・GET・期限・MPP の開示。行は 8 つ", async () => {
    const seen: { rowsAtKey?: string[] } = {};
    const h = await start({}, { seen });
    const created = await order(h);
    const result = await buy(h, created);
    expect(result).toMatchObject({
      kind: "issued",
      paymentId: created.paymentId,
      upstream: { url: URL_A, method: "GET" },
      header: { name: "Authorization", value: valueOf(1400) },
      expiresAt: h.clock.now() + 240_000,
    });
    if (result.kind !== "issued") throw new Error("not issued");
    expect(result.disclosures).toEqual(handoverDisclosuresOf("usdc", "mpp"));
    expect(result.view).toMatchObject({ status: "credential_issued", handover: { upstreamRail: "mpp", artifact: "stored" }, legs: { source: "settled", issuance: "issued" } });
    expect(events(h)).toEqual(ISSUED_ROWS);
    // 上流の読み取りは 3 回（注文・最初の credential・発行の直前）。用意 1 回、署名 1 回。x402 の送信 rail は呼ばない。
    expect(h.tempo.calls).toMatchObject({ discover: 3, estimateFee: 1, prepare: 1, sign: 1 });
    expect(h.tempo.order).toEqual(["discover", "estimateFee", "discover", "discover", "prepare", "sign"]);
    expect(h.outbound.discoverCalls).toEqual([]);
    expect(keyCalls).toBe(1);
    // record before sign: 鍵が呼ばれた時点で、予約の行と署名の前の記録の行が journal にある。
    expect(seen.rowsAtKey).toEqual(ISSUED_ROWS.slice(0, 7));
  });

  test("用意に渡すのは、注文の offer・発行の直前の読み直しの handle・注文の cap・issueBy", async () => {
    const h = await start();
    const created = await order(h);
    const args: unknown[] = [];
    h.tempo.prepareImpl = async (given) => {
      args.push({ ...given, challengeIsLatest: given.challenge === h.tempo.lastChallenge });
      return { ok: true, prepared: preparedOf(h) };
    };
    await buy(h, created);
    expect(args).toEqual([{ profileId: "ho-usdc-mpp", offer: MPP_UPSTREAM_OFFER, challenge: h.tempo.lastChallenge, maxFee: CAP, issueBy: created.deadlines.issueBy, challengeIsLatest: true }]);
  });

  test("AC-M9: 記録の行から、署名の対象・注文・受信支払い・challenge の id が読める", async () => {
    const h = await start();
    const created = await order(h);
    await buy(h, created);
    const row = rows(h).find((entry) => entry.event === "handover_tempo_authorization")!;
    expect(row.paymentId).toBe(created.paymentId);
    expect(row.patch).toMatchObject({
      orderDigest: handoverOrderDigestOf(ALICE, ORDER_A),
      inboundIdentity: `x402|eip155:84532|0x${"ab".repeat(32)}|0x${"cd".repeat(32)}`,
      authorization: { challengeId: "challenge-1", signPayload: `0x${"c".repeat(64)}`, unsigned: `0x76${"ab".repeat(200)}` },
    });
    // 署名の値・credential は journal にも控えにも無い（保管のファイルだけ）。
    expect(readFileSync(h.journalPath, "utf8")).not.toContain(valueOf(1400));
  });

  test("zUSDC の MPP の入口: release → 発行 → complete(delivered)", async () => {
    const h = await start();
    const created = await order(h, ZUSDC_MPP_ENTRY);
    const result = await buy(h, created, ZUSDC_MPP_ENTRY);
    expect(result.kind).toBe("issued");
    expect(events(h)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_settled", "source_released", "handover_issuance_reserved", "handover_tempo_authorization", "handover_issued", "source_completed"]);
    expect(rows(h).at(-1)?.patch).toEqual({ outcome: "delivered" });
  });
});

describe("発行の直前の読み直し（要件 AC-M5・AC-M13）", () => {
  const changed: [string, Record<string, unknown>][] = [
    ["額", { amount: "10001" }],
    ["受取先", { payTo: "0x00000000000000000000000000000000000000c9" }],
    ["資産", { asset: "0x20c0000000000000000000000000000000000001" }],
    ["realm", { extra: { realm: "other.test" } }],
  ];
  test.each(changed)("AC-M5: %s が注文と違えば未発行で止まる（用意も署名も 0 回）", async (_name, patch) => {
    let discovers = 0;
    const h = await start();
    const created = await order(h);
    h.tempo.discoverImpl = async () => {
      discovers += 1;
      // 最初の credential の読み直し（1 回目）は注文と同じ。発行の直前（2 回目）だけ違う。
      return { offers: [discovers === 1 ? MPP_UPSTREAM_OFFER : ({ ...MPP_UPSTREAM_OFFER, ...patch } as never)], challenge: Object.freeze({ n: discovers }) };
    };
    const result = await buy(h, created);
    expect(result).toMatchObject({ kind: "paid_no_credential", view: { status: "paid_data_unavailable", terminalReason: "offer_changed" } });
    expect(h.tempo.calls).toMatchObject({ prepare: 0, sign: 0 });
    expect(keyCalls).toBe(0);
    expect(events(h)).not.toContain("handover_issuance_reserved");
  });

  test("AC-M5: challenge の id と期限だけが違う（offer は同じ）なら発行できる", async () => {
    const h = await start();
    const created = await order(h);
    let n = 0;
    h.tempo.discoverImpl = async () => ({ offers: [structuredClone(MPP_UPSTREAM_OFFER)], challenge: Object.freeze({ id: `challenge-${String((n += 1))}`, expires: n }) });
    expect((await buy(h, created)).kind).toBe("issued");
  });

  test("size at issue（AC-M13 の 3 つ目の時点）: 発行の直前の読み直しで上限を超えていれば未発行（用意 0 回）", async () => {
    let sizes = 0;
    const h = await start();
    const created = await order(h);
    // 注文の後: 最初の credential の読み直しは上限の内、発行の直前は上限 + 1。
    h.tempo.sizeBound = () => ((sizes += 1) === 1 ? MAX_CREDENTIAL_BYTES : MAX_CREDENTIAL_BYTES + 1);
    const result = await buy(h, created);
    expect(result).toMatchObject({ kind: "paid_no_credential", view: { status: "paid_data_unavailable", terminalReason: "credential_too_large" } });
    expect(h.tempo.calls).toMatchObject({ prepare: 0, sign: 0 });
    expect(events(h)).not.toContain("handover_issuance_reserved");
    // 保管の枠は返っている。
    expect(h.vault.snapshot()).toMatchObject({ count: 0, bytes: 0 });
  });
});

describe("用意（設計 §5.1）: 失敗は予約の前（未発行）", () => {
  const failures = ["offer_unavailable", "chain_time_unavailable", "fee_estimate_unavailable", "fee_over_cap", "credential_lifetime", "credential_too_large"] as const;
  test.each(failures)("prepare before reservation: 用意が %s → paid_undelivered、署名 0 回、予約の行なし", async (reason) => {
    const h = await start();
    const created = await order(h);
    let rowsAtPrepare: string[] = [];
    h.tempo.prepareImpl = async () => {
      rowsAtPrepare = events(h);
      return { ok: false, reason };
    };
    const result = await buy(h, created);
    expect(result).toMatchObject({ kind: "paid_no_credential", view: { status: "paid_data_unavailable", terminalReason: reason, legs: { source: "settled", issuance: "none" } } });
    expect(rowsAtPrepare).toEqual(ISSUED_ROWS.slice(0, 5));
    expect(events(h)).toEqual([...ISSUED_ROWS.slice(0, 5), "paid_undelivered"]);
    expect(h.tempo.calls.sign).toBe(0);
    expect(keyCalls).toBe(0);
  });

  test("AC-M8 の後半: 用意の時点でガス代が cap を超える（fee_over_cap）と署名 0 回・paid_undelivered", async () => {
    const h = await start();
    const created = await order(h);
    h.tempo.prepareImpl = async () => ({ ok: false, reason: "fee_over_cap" });
    expect(await buy(h, created)).toMatchObject({ kind: "paid_no_credential", view: { status: "paid_data_unavailable", terminalReason: "fee_over_cap" } });
    expect(keyCalls).toBe(0);
  });

  test("用意が投げる・形の違うものを返す → 未発行（固定の理由）", async () => {
    for (const [value, impl] of [
      [ORDER_A, async () => Promise.reject(new Error("boom"))],
      [ORDER_B, async () => ({ ok: true }) as never],
    ] as const) {
      const h = await start();
      const created = await order(h, USDC_MPP_ENTRY, ALICE, value);
      h.x402Mpp.settleImpl = async () => ({ outcome: "settled", txRef: `0x${value.slice(0, 64)}`, eventId: `0x${value.slice(0, 64)}` });
      h.tempo.prepareImpl = impl as never;
      expect(await buy(h, created, USDC_MPP_ENTRY, ALICE, value)).toMatchObject({ kind: "paid_no_credential", view: { status: "paid_data_unavailable", terminalReason: "handover_prepare_failed" } });
      await h.close();
    }
    expect(keyCalls).toBe(0);
  });
});

describe("予約から先の失敗は unknown（再署名しない）", () => {
  test("署名口が断る・投げる → unknown、値は渡さない", async () => {
    const h = await start();
    const created = await order(h);
    h.tempo.signImpl = async () => ({ ok: false, reason: "handover_sign_clock", signed: false });
    const result = await buy(h, created);
    expect(result).toMatchObject({ kind: "paid_no_credential", view: { status: "unknown", terminalReason: "handover_issue_failed", legs: { issuance: "reserved" } } });
    expect(vaultFilesOf(h)).toEqual([]);
    // 同じ credential の再送でも、もう署名しない。
    expect(await buy(h, created)).toMatchObject({ kind: "paid_no_credential", view: { status: "unknown" } });
    expect(h.tempo.calls.sign).toBe(1);
  });

  test("AC-M4: 残りの寿命が最小に満たない → 値は渡されず unknown（予約は消費済み）", async () => {
    const h = await start({}, { issued: {} });
    const created = await order(h);
    // 署名口は通ったが、返った期限までの残りが `handover.tempo.minCredentialLifetimeMs`（120 秒）に 1 ms 足りない。
    h.tempo.prepareImpl = async () => ({ ok: true, prepared: preparedOf(h, { expiresAtMs: h.clock.now() + 120_000 - 1 }) });
    const result = await buy(h, created);
    expect(result).toMatchObject({ kind: "paid_no_credential", view: { status: "unknown", terminalReason: "handover_credential_lifetime", legs: { issuance: "reserved" } } });
    expect(JSON.stringify(result)).not.toContain("Payment ");
    expect(vaultFilesOf(h)).toEqual([]);
    expect(events(h)).toContain("handover_issuance_reserved");
  });

  test("AC-M4: 用意の時点では足りていた寿命が、署名の間に最小を割る → 署名の後の検査で unknown（値は渡さない）", async () => {
    // 用意の時点の残りは 240 秒。署名口の中で 120.001 秒進む → 残りは最小（120 秒）に 1 ms 足りない。
    let advance: (() => void) | undefined;
    const h = await start({}, { beforeKey: () => advance?.() });
    advance = () => h.clock.advance(120_001);
    const created = await order(h);
    const result = await buy(h, created);
    expect(keyCalls).toBe(1);
    expect(result).toMatchObject({ kind: "paid_no_credential", view: { status: "unknown", terminalReason: "handover_credential_lifetime", legs: { issuance: "reserved" } } });
    expect(JSON.stringify(result)).not.toContain("Payment ");
    expect(vaultFilesOf(h)).toEqual([]);
  });

  const badHeaders: [string, Partial<IssuedTempoCredential> | { value: string }][] = [
    ["名前が Authorization でない", { name: "PAYMENT-SIGNATURE" as never }],
    ["値が上限 + 1", { value: valueOf(MAX_CREDENTIAL_BYTES + 1) }],
    ["値が空", { value: "" }],
    ["値に改行", { value: "Payment abc\r\nX-Evil: 1" }],
    ["値に ASCII でない字", { value: "Payment ａ" }],
    ["期限が用意の値と違う", { expiresAtMs: 1 }],
  ];
  test.each(badHeaders)("ヘッダの検査: %s → unknown（保管にも応答にも出さない）", async (_name, issued) => {
    const h = await start({}, { issued });
    const created = await order(h);
    const result = await buy(h, created);
    expect(result).toMatchObject({ kind: "paid_no_credential", view: { status: "unknown", terminalReason: "handover_header_invalid" } });
    expect(vaultFilesOf(h)).toEqual([]);
  });

  test("受け継ぐ受入: 1 つの受信支払いからの発行は、入口をまたいで高々 1 回（x402 の入口と MPP の入口の間）", async () => {
    const h = await start();
    // 同じ受信支払い（同じ txRef・eventId）を、x402 の入口の注文と MPP の入口の注文が指す。
    const first = await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_B, url: URL_A });
    if (first.kind !== "created") throw new Error("x402 order was not created");
    const issuedFirst = await h.core.purchase({ principalId: ALICE, pay: "usdc", order: ORDER_B, url: URL_A, presented: presentedFor(first.offer, h.clock.now()) });
    expect(issuedFirst.kind).toBe("issued");
    const created = await order(h);
    const result = await buy(h, created);
    expect(result).toMatchObject({ kind: "paid_no_credential", view: { status: "unknown", terminalReason: "handover_issuance_duplicate" } });
    expect(h.tempo.calls.sign).toBe(0);
    expect(keyCalls).toBe(0);
  });
});

describe("署名の前の記録（要件 AC-M9）: 書けなければ署名 0 回", () => {
  test("record before sign: 行の追記の失敗（journal が閉じている）→ 鍵 0 回、unknown", async () => {
    const h = await start({}, { seen: {} });
    const created = await order(h);
    const real = h.tempo.signImpl!;
    h.tempo.signImpl = async (prepared, options) => {
      // 予約の行の後、署名の前の記録の直前に journal が書けなくなる。
      await h.journal.close();
      return real(prepared, options);
    };
    const result = await buy(h, created);
    expect(keyCalls).toBe(0);
    expect(result).toMatchObject({ kind: "paid_no_credential", view: { status: "unknown" } });
    expect(events(h)).toEqual(ISSUED_ROWS.slice(0, 6));
    expect(vaultFilesOf(h)).toEqual([]);
  });

  test("record before sign: fsync の失敗 → 鍵 0 回、unknown。再起動の後も unknown（再署名しない）", async () => {
    const h = await start();
    const created = await order(h);
    const probe = await openFile(path.join(workDir, "fsync-probe"), "a");
    const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
    await probe.close();
    const real = h.tempo.signImpl!;
    let spy: { mockRestore: () => void } | undefined;
    h.tempo.signImpl = async (prepared, options) => {
      spy = vi.spyOn(proto, "sync").mockRejectedValueOnce(new Error("fsync failed"));
      try {
        return await real(prepared, options);
      } finally {
        spy.mockRestore();
      }
    };
    const result = await buy(h, created);
    expect(keyCalls).toBe(0);
    expect(result).toMatchObject({ kind: "paid_no_credential", view: { status: "unknown" } });
    await h.close();
    const again = await start({ clock: h.clock });
    await again.core.reconcile();
    expect(await retrieve(again)).toMatchObject({ kind: "paid_no_credential", view: { status: "unknown" } });
    expect(await buy(again, created)).toMatchObject({ kind: "paid_no_credential", view: { status: "unknown" } });
    expect(again.tempo.calls).toMatchObject({ prepare: 0, sign: 0 });
    expect(keyCalls).toBe(0);
  });

  test("record before sign: core が渡す beforeSign は、行が耐久に書けたときだけ戻る（書けなければ投げる）", async () => {
    const h = await start();
    const created = await order(h);
    const outcomes: string[] = [];
    h.tempo.signImpl = async (prepared, options) => {
      await options.beforeSign(prepared.record);
      outcomes.push(`first:${events(h).at(-1)}`);
      // 2 回目（同じ記録）は書けない: 1 購入に 1 行まで。
      await options.beforeSign(prepared.record).then(
        () => outcomes.push("second:resolved"),
        () => outcomes.push("second:rejected"),
      );
      // 形の違う記録も書けない。
      await options.beforeSign({ ...prepared.record, nonce: "1" } as never).then(
        () => outcomes.push("bad:resolved"),
        () => outcomes.push("bad:rejected"),
      );
      return { ok: false, reason: "stop", signed: false };
    };
    await buy(h, created);
    expect(outcomes).toEqual(["first:handover_tempo_authorization", "second:rejected", "bad:rejected"]);
    expect(rows(h).filter((row) => row.event === "handover_tempo_authorization")).toHaveLength(1);
  });
});

describe("再起動（設計 §5.4、要件 AC-M9）: 停止点ごとに、署名は合わせて高々 1 回", () => {
  const points: [string, HandoverStopPoint | "before_key" | "during_key", number, string][] = [
    ["予約の後・署名の前", "issue_after_reservation", 0, "interrupted_after_reservation"],
    ["署名の前の記録の後・鍵の前", "before_key", 0, "interrupted_after_reservation"],
    ["署名の途中（鍵を呼んだ後・結果が戻る前）", "during_key", 1, "interrupted_after_reservation"],
    ["署名の後・保管の前", "issue_after_sign", 1, "interrupted_after_reservation"],
    ["保管の後・発行の行の前", "issue_after_vault_put", 1, "interrupted_after_reservation"],
  ];
  test.each(points)("%s で止まる → 再起動の後は unknown、再署名なし", async (_name, point, expectedKeyCalls, reason) => {
    const stop = (at: string): void => {
      if (at === point) throw new Error(`stopped at ${at}`);
    };
    let journal: { close: () => Promise<void> } | undefined;
    // 「鍵の前」で落ちる: プロセスが止まるのと同じく、その後は 1 行も書けない（journal を閉じてから投げる）。
    const h = await start(
      { hooksForTest: { stop } },
      {
        beforeKey: async () => {
          if (point !== "before_key") return;
          await journal?.close();
          stop("before_key");
        },
        afterKey: async () => {
          if (point !== "during_key") return;
          await journal?.close();
          stop("during_key");
        },
      },
    );
    journal = h.journal;
    const created = await order(h);
    await buy(h, created).then(
      () => undefined,
      () => undefined,
    );
    expect(keyCalls).toBe(expectedKeyCalls);
    await h.close();
    const again = await start({ clock: h.clock, reconcileVault: false });
    await again.core.reconcile();
    const state = await retrieve(again);
    expect(state).toMatchObject({ kind: "paid_no_credential", view: { status: "unknown", terminalReason: reason } });
    expect(JSON.stringify(state)).not.toContain("Payment ");
    // 保管に残ったファイルは照合が消す。同じ credential の再送でも、用意も署名もしない。
    expect(vaultFilesOf(again)).toEqual([]);
    expect(await buy(again, created)).toMatchObject({ kind: "paid_no_credential", view: { status: "unknown" } });
    expect(again.tempo.calls).toMatchObject({ prepare: 0, sign: 0 });
    expect(keyCalls).toBe(expectedKeyCalls);
  });

  test("発行の行の後で止まる（200 は届いていない）→ 再起動の後、同じ URL の取り直しが同じ値を返す。新しい署名は 0 回（AC-M11）", async () => {
    const h = await start({
      hooksForTest: {
        stop: (at) => {
          if (at === "issue_after_recorded") throw new Error("stopped");
        },
      },
    });
    const created = await order(h);
    await expect(buy(h, created)).rejects.toThrow("stopped");
    await h.close();
    const again = await start({ clock: h.clock, reconcileVault: false });
    await again.core.reconcile();
    for (let i = 0; i < 2; i += 1) {
      expect(await retrieve(again)).toMatchObject({ kind: "issued", header: { name: "Authorization", value: valueOf(1400) }, view: { status: "credential_issued" } });
    }
    expect(await buy(again, created)).toMatchObject({ kind: "issued", header: { value: valueOf(1400) } });
    expect(again.tempo.calls).toMatchObject({ discover: 0, prepare: 0, sign: 0 });
    expect(keyCalls).toBe(1);
  });
});

describe("上限いっぱいの credential（要件 AC-M13）と持ち主", () => {
  test("上限ちょうどの値が、発行 → 保管 → 再起動 → 取り直しまで通る。期限の後は 410 相当", async () => {
    const value = valueOf(MAX_CREDENTIAL_BYTES);
    const h = await start({}, { value });
    const created = await order(h);
    const issued = await buy(h, created);
    expect(issued).toMatchObject({ kind: "issued", header: { name: "Authorization", value } });
    expect(Buffer.byteLength(value, "utf8")).toBe(MAX_CREDENTIAL_BYTES);
    await h.close();
    const again = await start({ clock: h.clock, reconcileVault: false });
    await again.core.reconcile();
    expect(await retrieve(again)).toMatchObject({ kind: "issued", header: { name: "Authorization", value }, expiresAt: h.clock.now() + 240_000 });
    // 受け継ぐ受入: 持ち主の値が違うと引けない（別の principal・別の注文の値）。
    expect(await retrieve(again, USDC_MPP_ENTRY, BOB)).toEqual({ kind: "not_found" });
    expect(await retrieve(again, USDC_MPP_ENTRY, ALICE, ORDER_B)).toEqual({ kind: "not_found" });
    expect(again.core.ownsPayment(created.paymentId, ALICE, ORDER_A)).toBe(true);
    expect(again.core.ownsPayment(created.paymentId, BOB, ORDER_A)).toBe(false);
    expect(again.core.ownsPayment(created.paymentId, ALICE, ORDER_B)).toBe(false);
    // 期限を過ぎると値は返らない（再署名しない）。
    again.clock.advance(240_001);
    expect(await retrieve(again)).toMatchObject({ kind: "handover_credential_expired" });
    expect(vaultFilesOf(again)).toEqual([]);
    expect(again.tempo.calls).toMatchObject({ prepare: 0, sign: 0 });
  });
});
