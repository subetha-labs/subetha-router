/**
 * 上流が MPP の受け渡しの注文: 価格・大きさ・予算（`docs/handover-mpp-upstream-tasks.md` M-T7b、設計 `docs/handover-mpp-upstream-design.md` §4.2〜§4.4）。
 *
 * - 見積もり → cap → 価格（要件 FR-M4、AC-M8 の前半）
 * - 門が受付を断ったら、上流の読み取りも見積もりの RPC も 0 回（FR-M16）
 * - credential の長さの見積もり: 注文を作らない／settle を始めない（AC-M13 の 2 つの時点）と、保管の全体の枠
 * - 予算の区分 3 つ（FR-M4b）
 *
 * 偽物は rail と時計だけ。鍵・資金・ネットワークは使わない。
 */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { handoverBudgetCheck, handoverDisclosuresOf, handoverReservationOf } from "../../src/core/handover.js";
import type { HandoverOrderCreated, HandoverPurchaseResult } from "../../src/core/handover-types.js";
import { handoverFieldsOf } from "../../src/core/store.js";
import { BASE_URL, ORDER_A, ORDER_B, SRC_NETWORK, URL_A, URL_B, USDC, ZUSDC, makeWorkDir, presentedFor, removeWorkDir, unpaidOrderOf } from "./handover-core-helpers.js";
import { MPP_UPSTREAM_OFFER, PATH_USD, TEMPO_NETWORK, USDC_MPP_ENTRY, USDC_MPP_PROFILE, USDC_MPP_PROFILE_ID, ZUSDC_MPP_ENTRY, openMppHarness, type MppHarness, type MppHarnessOptions } from "./handover-mpp-core-helpers.js";

const ALICE = "alice";
const BOB = "bob";
const WIDE = { purchasesPerMinutePerSource: 100, purchasesPerMinuteGlobal: 100, quotesPerMinutePerSource: 100, quotesPerMinuteGlobal: 100, perHostPerMinute: 100 } as const;
/** 既定の見積もり（bound 2846）× 1.2 = 3416。規則の手数料は 1000 + 1% = 1100。 */
const CAP = "3416";
const TOTAL = "13416";
const MAX_CREDENTIAL_BYTES = 6144;
const allowanceOf = (maxValueBytes: number): number => 2 * maxValueBytes + 64 + 256;

let workDir: string;
let opened: MppHarness[];

beforeEach(async () => {
  workDir = await makeWorkDir("handover-mpp-order-");
  opened = [];
});
afterEach(async () => {
  for (const harness of opened) await harness.close();
  await removeWorkDir(workDir);
});

async function start(options: MppHarnessOptions = {}): Promise<MppHarness> {
  const harness = await openMppHarness(workDir, { ...options, limits: { ...WIDE, ...options.limits } });
  opened.push(harness);
  return harness;
}

function rows(h: MppHarness): { paymentId: string; event: string; patch: Record<string, unknown> }[] {
  return readFileSync(h.journalPath, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { paymentId: string; event: string; patch: Record<string, unknown> });
}

async function order(h: MppHarness, entry: string = USDC_MPP_ENTRY, principalId: string = ALICE, value: string = ORDER_A, url: string = URL_A): Promise<HandoverOrderCreated> {
  const result = await h.core.open({ principalId, pay: entry, order: value, url });
  if (result.kind !== "created") throw new Error(`order was not created: ${JSON.stringify(result)}`);
  return result;
}

function buy(h: MppHarness, created: HandoverOrderCreated, entry: string = USDC_MPP_ENTRY, principalId: string = ALICE, value: string = ORDER_A, url: string = URL_A): Promise<HandoverPurchaseResult> {
  return h.core.purchase({ principalId, pay: entry, order: value, url, presented: presentedFor(created.offer, h.clock.now()) });
}

/** `source_settled` の直後（発行の前）で止める hook。 */
const stopAfterSettle = {
  stop: (point: string): void => {
    if (point === "purchase_after_settle") throw new Error("stopped after settle");
  },
};

describe("価格（設計 §4.3、要件 FR-M4）", () => {
  test("見積もり → cap → 価格。手数料は max(規則の手数料, cap)。402 の材料は MPP の入口のもの", async () => {
    const h = await start();
    const created = await order(h);
    expect(created.pricing).toEqual({
      upstreamAmount: "10000",
      converted: "10000",
      fee: CAP,
      total: TOTAL,
      maxFee: CAP,
      estimate: { gas: "59290", maxFeePerGas: "48000000001", bound: "2846", atMs: h.clock.now() },
    });
    expect(created).toMatchObject({ pay: "usdc", profileId: USDC_MPP_PROFILE_ID, resourceUrl: `${BASE_URL}/x402/v1/handover/usdc-mpp`, upstream: { url: URL_A, method: "GET" } });
    expect(created.offer.amount).toBe(TOTAL);
    expect(created.disclosures).toEqual(handoverDisclosuresOf("usdc", "mpp"));
    // 上流の読み取りは Tempo の rail で 1 回、見積もりも 1 回（その後）。x402 の送信 rail は呼ばない。鍵は使わない。
    expect(h.tempo.order).toEqual(["discover", "estimateFee"]);
    expect(h.tempo.calls).toMatchObject({ prepare: 0, sign: 0 });
    expect(h.outbound.discoverCalls).toEqual([]);
    expect(h.x402Mpp.offerRequests).toHaveLength(1);
    expect(h.x402Mpp.offerRequests[0]).toMatchObject({ amount: TOTAL, asset: USDC, network: SRC_NETWORK, entry: "handover" });
    // 控えの行: 入口の名前・方式・cap・見積もり。
    const recorded = handoverFieldsOf(unpaidOrderOf(h, ALICE, ORDER_A)!.record).handover!;
    expect(recorded).toMatchObject({ pay: "usdc", entry: USDC_MPP_ENTRY, rail: "mpp", profileId: USDC_MPP_PROFILE_ID, upstreamOffer: MPP_UPSTREAM_OFFER, pricing: created.pricing });
  });

  test("規則の手数料のほうが大きければ、手数料は規則の値（cap は見積もりから）", async () => {
    const h = await start();
    h.tempo.estimate = { gas: "50000", maxFeePerGas: "2000000000", bound: "100", viaFillTransaction: true };
    const created = await order(h);
    expect(created.pricing).toMatchObject({ fee: "1100", total: "11100", maxFee: "120" });
  });

  test("zUSDC の MPP の入口でも同じ式（受信は subetha-exact）", async () => {
    const h = await start();
    const created = await order(h, ZUSDC_MPP_ENTRY);
    expect(created.pricing).toMatchObject({ fee: CAP, total: TOTAL, maxFee: CAP });
    expect(created.resourceUrl).toBe(`${BASE_URL}/x402/v1/handover/zusdc-mpp`);
    expect(created.disclosures).toEqual(handoverDisclosuresOf("zusdc", "mpp"));
    expect(h.exactMpp.offerRequests[0]).toMatchObject({ amount: TOTAL, asset: ZUSDC });
  });

  test("fee over limit（AC-M8 の前半）: cap が設定の maxFee を超えると注文を作らない（402 にしない）。ちょうどは通る", async () => {
    const h = await start();
    // cap = ceil(bound × 1.2)。maxFee は 5000: bound 4166 → 5000（通る）、4167 → 5001（超える）。
    h.tempo.estimate = { ...h.tempo.estimate, bound: "4166" };
    expect((await order(h)).pricing).toMatchObject({ maxFee: "5000", fee: "5000", total: "15000" });
    h.tempo.estimate = { ...h.tempo.estimate, bound: "4167" };
    expect(await h.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_B, url: URL_A })).toEqual({ kind: "upstream_failed", reason: "fee_over_limit" });
    // 何も記録していない・受信の offer も作っていない。
    expect(unpaidOrderOf(h, ALICE, ORDER_B)).toBeUndefined();
    expect(h.x402Mpp.offerRequests).toHaveLength(1);
  });

  test("見積もれない（投げる・形が違う）と注文を作らない", async () => {
    const h = await start();
    h.tempo.estimateImpl = async () => {
      throw new Error("rpc down");
    };
    expect(await h.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A })).toEqual({ kind: "upstream_failed", reason: "fee_unavailable" });
    for (const bad of [{ gas: "1", maxFeePerGas: "1" }, { gas: "1", maxFeePerGas: "1", bound: "-1" }, { gas: "0x1", maxFeePerGas: "1", bound: "1" }, null]) {
      h.tempo.estimateImpl = async () => bad as never;
      expect(await h.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A })).toEqual({ kind: "upstream_failed", reason: "fee_unavailable" });
    }
    expect(h.ledger.outstanding()).toBe(0);
    expect(h.x402Mpp.offerRequests).toEqual([]);
  });

  test("上流を読めない・条件に合う offer が無いときは今と同じ応答（見積もりへ進まない）", async () => {
    const h = await start();
    h.tempo.discoverImpl = async () => {
      throw new Error("upstream down");
    };
    expect(await h.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A })).toEqual({ kind: "upstream_failed", reason: "offer_unavailable" });
    h.tempo.discoverImpl = undefined;
    h.tempo.offers = [{ ...MPP_UPSTREAM_OFFER, amount: "100001" }];
    expect(await h.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A })).toEqual({ kind: "upstream_failed", reason: "no_matching_offer" });
    expect(h.tempo.calls.estimateFee).toBe(0);
  });
});

describe("門（要件 FR-M16）: 受付を断ったら、上流の読み取りも見積もりの RPC も 0 回", () => {
  test("gate before rpc: 頻度", async () => {
    const h = await start({ limits: { quotesPerMinutePerSource: 1 } });
    await order(h);
    expect(h.tempo.calls).toMatchObject({ discover: 1, estimateFee: 1 });
    expect(await h.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_B, url: URL_B })).toMatchObject({ kind: "rate_limited", reason: "rate_source" });
    expect(h.tempo.calls).toMatchObject({ discover: 1, estimateFee: 1 });
    expect(h.x402Mpp.offerRequests).toHaveLength(1);
  });

  test("gate before rpc: 同時数（1 つ目が上流を読んでいる間の 2 つ目）", async () => {
    const h = await start({ limits: { concurrentGlobal: 1 } });
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.tempo.discoverImpl = async () => {
      await held;
      return { offers: [MPP_UPSTREAM_OFFER], challenge: Object.freeze({}) };
    };
    const first = h.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A });
    await new Promise((resolve) => setImmediate(resolve));
    expect(await h.core.open({ principalId: BOB, pay: USDC_MPP_ENTRY, order: ORDER_B, url: URL_B })).toMatchObject({ kind: "rate_limited", reason: "concurrency_global" });
    expect(h.tempo.calls).toMatchObject({ discover: 1, estimateFee: 0 });
    release?.();
    expect((await first).kind).toBe("created");
    expect(h.tempo.calls).toMatchObject({ discover: 1, estimateFee: 1 });
  });
});

describe("門と枠の境目（レビュー R-f）", () => {
  test("gate before rpc: 見積もりの RPC の間も quote の受付の枠を持ち続ける（別の quote は断られる）。宛先ホストの枠は読み取りの後に返している", async () => {
    const h = await start({ limits: { concurrentGlobal: 2, perHostConcurrent: 1 } });
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.tempo.estimateImpl = async () => {
      await held;
      return h.tempo.estimate;
    };
    const tick = async (): Promise<void> => {
      for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
    };
    const first = h.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A });
    await tick();
    expect(h.tempo.calls).toMatchObject({ discover: 1, estimateFee: 1 });
    // 見積もりの間: quote の枠は取ったまま。
    expect(h.gate.snapshot()).toMatchObject({ activeGlobal: 1, pendingQuotes: 1 });
    // 宛先ホストの枠（同時 1）は返っている: 同じホストへの 2 つ目の注文が、上流の読み取りまで進む。
    const second = h.core.open({ principalId: BOB, pay: USDC_MPP_ENTRY, order: ORDER_B, url: URL_A });
    await tick();
    expect(h.tempo.calls).toMatchObject({ discover: 2, estimateFee: 2 });
    expect(h.gate.snapshot()).toMatchObject({ activeGlobal: 2, pendingQuotes: 2 });
    // 3 つ目は受付で断られ、上流の読み取りも見積もりも増えない。
    expect(await h.core.open({ principalId: "carol", pay: USDC_MPP_ENTRY, order: "cd".repeat(32), url: URL_A })).toMatchObject({ kind: "rate_limited", reason: "concurrency_global" });
    expect(h.tempo.calls).toMatchObject({ discover: 2, estimateFee: 2 });
    release?.();
    expect((await first).kind).toBe("created");
    expect((await second).kind).toBe("created");
    expect(h.gate.snapshot()).toMatchObject({ activeGlobal: 0, pendingQuotes: 0 });
  });

  test("大きさの見積もりと手数料の見積もりは、同じ読み取りが返した handle と、選んだ offer を受ける", async () => {
    const h = await start();
    await order(h);
    expect(h.tempo.handles.map((entry) => entry.method)).toEqual(["sizeBound", "estimateFee"]);
    for (const entry of h.tempo.handles) {
      expect(entry.challenge).toBe(h.tempo.lastChallenge);
      expect(entry.offer).toEqual(MPP_UPSTREAM_OFFER);
    }
  });
});

describe("credential の長さ（設計 §4.2、要件 AC-M13）", () => {
  test("実際の rail は、上限を超える challenge を候補から外す（offer が無くなる）: 最初の credential の読み直しでは offer_changed で settle を始めない", async () => {
    const h = await start();
    const created = await order(h);
    // `createHandoverTempoRail` の `discover` と同じ振る舞い: 上限を超える候補は返らない。
    h.tempo.offers = [];
    expect(await buy(h, created)).toMatchObject({ kind: "payment_not_completed", reason: "offer_changed" });
    expect(h.x402Mpp.externalCalls).toBe(0);
    expect(rows(h).at(-1)).toMatchObject({ event: "source_failed", patch: { outcome: "not_sent", reason: "offer_changed" } });
  });

  test("注文の時点: 見積もりが上限を超える challenge では注文を作らない（見積もりの RPC へも進まない）。ちょうどは通る", async () => {
    const h = await start();
    for (const size of [MAX_CREDENTIAL_BYTES + 1, undefined, 0, 1.5]) {
      h.tempo.size = size;
      expect(await h.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A })).toEqual({ kind: "upstream_failed", reason: "credential_too_large" });
    }
    expect(h.tempo.calls.estimateFee).toBe(0);
    expect(h.ledger.outstanding()).toBe(0);
    h.tempo.size = MAX_CREDENTIAL_BYTES;
    await order(h);
  });

  test("最初の credential の読み直し: 上限を超えていれば settle を始めない（verify も送らない）", async () => {
    const h = await start();
    const created = await order(h);
    h.tempo.size = MAX_CREDENTIAL_BYTES + 1;
    const result = await buy(h, created);
    expect(result).toMatchObject({ kind: "payment_not_completed", reason: "offer_unavailable" });
    expect(h.x402Mpp.verifyCalls).toBe(0);
    expect(h.x402Mpp.settleCalls).toBe(0);
    expect(rows(h).map((row) => row.event)).toEqual(["created", "source_credential_bound", "source_failed"]);
    expect(rows(h).at(-1)?.patch).toMatchObject({ outcome: "not_sent", reason: "offer_unavailable" });
    // 予算は使っていない。保管の枠も返っている。
    expect(h.budget.spentOf(TEMPO_NETWORK, PATH_USD)).toBe("0");
    expect(h.vault.snapshot()).toMatchObject({ count: 0, bytes: 0 });
  });

  test("最初の credential の読み直し: 上流の offer が変わっていれば今と同じ offer_changed", async () => {
    const h = await start();
    const created = await order(h);
    h.tempo.offers = [{ ...MPP_UPSTREAM_OFFER, amount: "10001" }];
    expect(await buy(h, created)).toMatchObject({ kind: "payment_not_completed", reason: "offer_changed" });
    expect(h.x402Mpp.externalCalls).toBe(0);
  });

  test("保管の全体の枠が足りないと、settle の前に止まる（何も書かない）。枠は方式の 1 件の上限で取る", async () => {
    const h = await start({ maxStoredBytes: allowanceOf(MAX_CREDENTIAL_BYTES) - 1 });
    const created = await order(h);
    expect(await buy(h, created)).toEqual({ kind: "handover_capacity", reason: "vault_full" });
    expect(h.x402Mpp.externalCalls).toBe(0);
    expect(rows(h)).toEqual([]);
    // x402 の注文は今と同じ枠（3072 から）なので入る。
    expect(allowanceOf(3072)).toBeLessThan(allowanceOf(MAX_CREDENTIAL_BYTES) - 1);
  });

  test("枠がちょうど足りれば進み、購入の間は方式の上限の枠を持つ", async () => {
    let seen: { count: number; bytes: number } | undefined;
    const h = await start({
      maxStoredBytes: allowanceOf(MAX_CREDENTIAL_BYTES),
      hooksForTest: {
        stop: (point) => {
          if (point === "purchase_after_bound") seen = { count: h.vault.snapshot().count, bytes: h.vault.snapshot().bytes };
          if (point === "purchase_after_settle") throw new Error("stopped after settle");
        },
      },
    });
    const created = await order(h);
    await expect(buy(h, created)).rejects.toThrow("stopped after settle");
    expect(seen).toEqual({ count: 1, bytes: allowanceOf(MAX_CREDENTIAL_BYTES) });
  });
});

describe("予算（設計 §4.4、要件 FR-M4b）", () => {
  test("fee leg: 区分は 3 つ（受信の合計・上流の額・ガス代の上限）。x402 のプロファイルは今と同じ 2 つ", async () => {
    const h = await start();
    const created = await order(h);
    expect(handoverReservationOf(USDC_MPP_PROFILE, created.pricing)).toEqual({
      legs: [
        { network: SRC_NETWORK, asset: USDC, amount: TOTAL },
        { network: TEMPO_NETWORK, asset: PATH_USD, amount: "10000" },
        { network: TEMPO_NETWORK, asset: PATH_USD, amount: CAP },
      ],
    });
    expect(handoverReservationOf(h.config.profiles[0]!, { upstreamAmount: "10000", converted: "10000", fee: "1100", total: "11100" }).legs).toHaveLength(2);
  });

  test("fee leg: `feeAsset` の綴り（大文字・小文字）が `asset` と違っても、ガス代は上流の額と同じバケットに数える", async () => {
    const h = await start();
    const created = await order(h);
    const mixed = { ...USDC_MPP_PROFILE, destination: { ...USDC_MPP_PROFILE.destination, feeAsset: PATH_USD.replace("0x20c", "0x20C") } };
    expect(mixed.destination.feeAsset).not.toBe(PATH_USD);
    const { legs } = handoverReservationOf(mixed, created.pricing);
    expect(legs.slice(1).map((leg) => leg.asset)).toEqual([PATH_USD, PATH_USD]);
    // 合算で見る: バケットは 1 つ（`asset` の綴り）で足り、1 件の上限は 上流の額 + ガス代の上限。
    const limits = { maxPurchases: 10, buckets: [{ network: SRC_NETWORK, asset: USDC, maxTotal: "1000000", maxPerPurchase: "1000000" }, { network: TEMPO_NETWORK, asset: PATH_USD, maxTotal: "1000000", maxPerPurchase: String(10000n + BigInt(CAP)) }] };
    const empty = { purchases: 0, spentOf: () => 0n };
    expect(handoverBudgetCheck(limits as never, empty as never, { legs })).toBeUndefined();
    limits.buckets[1]!.maxPerPurchase = String(10000n + BigInt(CAP) - 1n);
    expect(handoverBudgetCheck(limits as never, empty as never, { legs })).toBe("per_purchase_limit");
  });

  test("fee leg: 未払いでは数えない。settle の前に 3 区分を予約し、行に残る。後ろの 2 つは同じバケットに合算", async () => {
    const h = await start({ hooksForTest: stopAfterSettle });
    const created = await order(h);
    expect(h.budget.spentOf(SRC_NETWORK, USDC)).toBe("0");
    expect(h.budget.spentOf(TEMPO_NETWORK, PATH_USD)).toBe("0");
    await expect(buy(h, created)).rejects.toThrow("stopped after settle");
    expect(rows(h).map((row) => row.event)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_settled"]);
    expect(rows(h)[3]!.patch).toEqual({
      reservation: {
        legs: [
          { network: SRC_NETWORK, asset: USDC, amount: TOTAL },
          { network: TEMPO_NETWORK, asset: PATH_USD, amount: "10000" },
          { network: TEMPO_NETWORK, asset: PATH_USD, amount: CAP },
        ],
      },
    });
    expect(h.budget.spentOf(SRC_NETWORK, USDC)).toBe(TOTAL);
    expect(h.budget.spentOf(TEMPO_NETWORK, PATH_USD)).toBe(String(10000 + Number(CAP)));
    expect(h.budget.purchases).toBe(1);
    // 再起動の後も同じ（行から数え直す。戻らない）。
    await h.close();
    const again = await start();
    expect(again.budget.spentOf(SRC_NETWORK, USDC)).toBe(TOTAL);
    expect(again.budget.spentOf(TEMPO_NETWORK, PATH_USD)).toBe(String(10000 + Number(CAP)));
    expect(again.budget.purchases).toBe(1);
  });

  test("fee leg: 1 件の上限は合算（上流の額 + ガス代の上限）で見る。超える注文は作らない", async () => {
    const sum = 10000 + Number(CAP);
    const over = await start({ extraBuckets: [{ network: TEMPO_NETWORK, asset: PATH_USD, maxTotal: "1000000", maxPerPurchase: String(sum - 1) }] });
    expect(await over.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A })).toEqual({ kind: "over_limit", reason: "per_purchase_limit" });
    expect(over.x402Mpp.offerRequests).toEqual([]);
    await over.close();
    const exact = await start({ extraBuckets: [{ network: TEMPO_NETWORK, asset: PATH_USD, maxTotal: "1000000", maxPerPurchase: String(sum) }] });
    await order(exact);
  });

  test("同時の購入で通算の上限を超えない（2 つ目は settle を始めない）", async () => {
    const sum = 10000 + Number(CAP);
    const h = await start({ extraBuckets: [{ network: TEMPO_NETWORK, asset: PATH_USD, maxTotal: String(sum), maxPerPurchase: String(sum) }] });
    // 未払いでは数えないので、注文は 2 つとも作れる。
    const a = await order(h, USDC_MPP_ENTRY, ALICE, ORDER_A, URL_A);
    const b = await order(h, USDC_MPP_ENTRY, BOB, ORDER_B, URL_A);
    const results = await Promise.all([buy(h, a, USDC_MPP_ENTRY, ALICE, ORDER_A, URL_A), buy(h, b, USDC_MPP_ENTRY, BOB, ORDER_B, URL_A)]);
    expect(h.x402Mpp.settleCalls).toBe(1);
    expect(h.budget.spentOf(TEMPO_NETWORK, PATH_USD)).toBe(String(sum));
    expect(results.filter((result) => result.kind === "payment_not_completed")).toHaveLength(1);
    expect(rows(h).filter((row) => row.event === "handover_budget_reserved")).toHaveLength(1);
    expect(rows(h).filter((row) => row.event === "source_failed").map((row) => row.patch["reason"])).toEqual(["budget_exhausted"]);
  });
});
