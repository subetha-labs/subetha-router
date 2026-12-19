/**
 * 上限（`docs/mainnet-public-i1-design.md` §7.3、タスク P-T8）。
 *
 * - 承認した値（件数 200・1 件の上流の額 100,000・手数料の決まり）から、区分の上限を 1 か所（`approvedHandoverLimitsOf`）で計算する。
 *   単位は USDC の最小単位（6 桁。0.10 USDC = 100,000）。整数（bigint）だけで計算し、浮動小数点を使わない。
 * - mainnet の形の設定は、計算した値と 1 字も違わないこと（欄の過不足・区分の綴りの違いも拒む）。P-T2a の仮の拒否は外れた。
 * - 数えるのは journal の行（`handover_budget_reserved`）だけ。動いている間も再生でも同じ関数で数える。予約は決済の結果にかかわらず戻らない。
 * - 上限の検査は store の追記の列の中、行を書く前（検査と書き込みの間に隙間が無い）。
 *
 * 鍵・RPC・本物の network には触れない（行は組み立てる。facilitator と chain は試験の仕組みの偽物）。
 */
import { afterAll, afterEach, describe, expect, test, vi } from "vitest";

// 上流の offer は偽物（network に出ない。購入の道の試験の仕組みは tests/unit/mainnet-timing.test.ts と同じ）。
const upstream = vi.hoisted(() => ({ offers: [] as unknown[] }));
vi.mock("../../src/adapters/outbound/x402-issue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/adapters/outbound/x402-issue.js")>();
  return {
    ...actual,
    createHandoverX402Rail: (...args: Parameters<typeof actual.createHandoverX402Rail>) => {
      const rail = actual.createHandoverX402Rail(...args);
      return {
        ...rail,
        discover: async (_profileId: string, target: { readonly url: string }) => ({ offers: upstream.offers, challenge: { accepts: upstream.offers, resource: { url: target.url } } }),
      };
    },
  };
});
// 配備の合成が作る受信の adapter（本物。offer は本物が作る）の、facilitator の応答の口（`profile`。verify・settle）と手元の署名の検査だけを、
// 試験が置いた偽の facilitator（`ProfileFacilitator`）に差し替える（置いていない間は本物のまま。network には出ない）。
const inbound = vi.hoisted(() => ({ fake: undefined as { profile: unknown; checkSignature(): Promise<boolean> } | undefined }));
vi.mock("../../src/adapters/inbound/x402.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/adapters/inbound/x402.js")>();
  return {
    ...actual,
    createX402Inbound: (...args: Parameters<typeof actual.createX402Inbound>) => {
      const real = actual.createX402Inbound(...args);
      const fake = inbound.fake;
      return (fake === undefined ? real : { ...real, profile: fake.profile, checkSignature: () => fake.checkSignature() }) as ReturnType<typeof actual.createX402Inbound>;
    },
  };
});

import { ConfigError, approvedHandoverLimitsOf, approvedHandoverLimitsOfConfig, approvedOrderAmountsRefusalOf, handoverFeeOf, type ApprovedHandoverLimits, type BudgetLimits } from "../../src/config.js";
import { assertMainnetConfigMatchesConstants, mainnetApprovedLimitsOf, mainnetRuntimeConfigOfDocument, parseMainnetRouterConfig, type MainnetRuntimeConfig } from "../../src/config-mainnet.js";
import { Budget, HANDOVER_BUDGET_RESERVED_EVENT, MarkedBudgetRefusedError, budgetUsageOf, reservationCheckOf, reservationHistoryRefusalOf, type DynamicReservation } from "../../src/core/budget.js";
import type { Journal, JournalRecord, MainnetJournal } from "../../src/core/journal.js";
import { openMainnetJournal } from "../../src/core/journal.js";
import { mainnetJournalIdentityOf, resolvedMainnetManagedStorageOf } from "../../src/config-mainnet.js";
import { IntentStore, MarkedRowRefusedError, openCheckedMainnetJournal } from "../../src/core/store.js";
import type { DeploymentConstants } from "../../src/deployment-constants.js";
import { KNOWN_NETWORKS } from "../../src/shared/networks.js";
import { MAINNET_NETWORK, MAINNET_USDC, TEST_MAINNET_SHAPE_CONSTANTS, syntheticMainnetRuntimeConfig, validMainnetRaw } from "../fixtures/mainnet-shape-config.js";
import { generatePrivateKey } from "viem/accounts";
import type { HandoverOrderCreated } from "../../src/core/handover.js";
import { composeMainnet, openMainnetRouter } from "../../src/main.js";
import { createRealEvmCapability } from "../../tools/real-evm-capability.js";
import { presentedFor } from "./handover-core-helpers.js";
import { EvmEvidenceReader } from "../../src/adapters/chain/evm-evidence-reader.js";
import { ProfileFacilitator, advance, closeRigs, eventsOf, newWorld, openOrder, orderInput, restart, rowOf, start, type Rig } from "./mainnet-p6-rig.js";
import { SIGNER, STAGE_A_PRICING, TEST_STAGE_A_LIMITS, UPSTREAM, appendAll, boundPatch, fromOf, nonceOf, blockHashOf, bytesOf, createWorkspace, happyRow, happyTo, loadLive, markedCreated, r, violationAtLast, type Row } from "./mainnet-signing-helpers.js";

const BUNDLE = TEST_MAINNET_SHAPE_CONSTANTS;
const SHAPE = BUNDLE.mainnetShape!;
const NET = MAINNET_NETWORK;
upstream.offers = [UPSTREAM];
/** 配備の合成の env（架空の値。秘密ではない）。 */
const ROUTER_ENV = { ROUTER_REFUND_OPERATOR_TOKEN: "test-refund-operator-token-0123456789abcdef", ROUTER_INBOUND_FACILITATOR_TOKEN: "test-inbound-facilitator-token-0123456789abcdef", ROUTER_INBOUND_EVIDENCE_RPC_URL: "https://evidence-rpc.example/v1/test-key" };
/** 設定の拒否の文（`ConfigError` は頭に `router config invalid: ` を付ける）。 */
const LIMITS_REFUSAL = /^router config invalid: mainnet shape: the approved limits do not hold \([a-zA-Z0-9.[\] ]+\)$/;
const CONSTANTS_REFUSAL = "router config invalid: mainnet shape: the approved limits do not hold (constants)";
const COMPOSE_REFUSAL = "router config invalid: mainnet shape: the config does not match the deployment constants (limits)";

/** 承認した値から計算した段階 A の上限。 */
const STAGE_A = approvedHandoverLimitsOf({ network: SHAPE.network, asset: SHAPE.usdc.asset, maxPurchases: SHAPE.limits.maxPurchases, maxUpstreamAmount: SHAPE.limits.maxUpstreamAmount, fee: SHAPE.fee });
/** 承認の値の一部だけを替えた上限（同じ式で計算し直す。件数を替えれば、区分の 1 件の上限は 203,000 のまま、通算は件数倍）。 */
const approvedOf = (change: { maxPurchases?: number; maxUpstreamAmount?: string; asset?: string } = {}): ApprovedHandoverLimits =>
  approvedHandoverLimitsOf({ network: SHAPE.network, asset: change.asset ?? SHAPE.usdc.asset, maxPurchases: change.maxPurchases ?? SHAPE.limits.maxPurchases, maxUpstreamAmount: change.maxUpstreamAmount ?? SHAPE.limits.maxUpstreamAmount, fee: SHAPE.fee });
const approvedFor = (maxPurchases: number): ApprovedHandoverLimits => approvedOf({ maxPurchases });
const limitsFor = (maxPurchases: number): BudgetLimits => approvedFor(maxPurchases).budget;

function caught(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected an error");
}

/** 段階 A の 1 件の予約（受信の合計と上流の元本の 2 つの足。同じ区分）。 */
const legsOf = (inbound = "103000", upstream = "100000", asset: string = MAINNET_USDC, network: string = NET, asset2: string = asset): DynamicReservation => ({
  legs: [
    { network, asset, amount: inbound },
    { network, asset: asset2, amount: upstream },
  ],
});
const EMPTY_JOURNAL = { records: [] } as unknown as Journal;

// ───────────────────────── 計算した値

describe("承認した値から計算した上限", () => {
  test("formula: 手数料 = max(min, flat + ceil(上流 × bps / 10000))、受信 = 上流 + 手数料、区分の 1 件 = 受信 + 上流、区分の通算 = 1 件 × 件数", () => {
    expect(STAGE_A).toEqual({
      maxPurchases: 200,
      maxUpstreamAmount: "100000",
      maxFee: "3000",
      maxInboundAmount: "103000",
      bucketMaxPerPurchase: "203000",
      bucketMaxTotal: "40600000",
      fee: { flat: "3000", bps: 0, min: "0" },
      budget: { maxPurchases: 200, buckets: [{ network: NET, asset: MAINNET_USDC, maxTotal: "40600000", maxPerPurchase: "203000" }] },
    });
    expect(Object.isFrozen(STAGE_A) && Object.isFrozen(STAGE_A.fee) && Object.isFrozen(STAGE_A.budget) && Object.isFrozen(STAGE_A.budget.buckets) && Object.isFrozen(STAGE_A.budget.buckets[0])).toBe(true);
    // 束の計算（設定の検査が使う 1 つの関数）も同じ値。束に書いた承認の値（103,000・203,000・40,600,000）は計算した値と同じ。
    expect(mainnetApprovedLimitsOf(SHAPE)).toEqual(STAGE_A);
    expect(TEST_STAGE_A_LIMITS).toEqual(STAGE_A);
    // 検査済みの構成からの計算（配備の合成と試験の仕組みが store に置く値）も同じ。
    expect(approvedHandoverLimitsOfConfig(syntheticMainnetRuntimeConfig().router.handover)).toEqual(STAGE_A);
    // 1 件の手数料の式（最大の手数料と同じ式）: 上流の額ごと。
    expect([0n, 1n, 99_999n, 100_000n].map((amount) => handoverFeeOf(amount, SHAPE.fee))).toEqual([3000n, 3000n, 3000n, 3000n]);
    expect([1n, 10_000n, 10_001n].map((amount) => handoverFeeOf(amount, { flat: "0", bps: 150, min: "20" }))).toEqual([20n, 150n, 151n]);
    expect([SHAPE.limits.maxInboundAmount, SHAPE.limits.bucketMaxPerPurchase, SHAPE.limits.bucketMaxTotal]).toEqual([STAGE_A.maxInboundAmount, STAGE_A.bucketMaxPerPurchase, STAGE_A.bucketMaxTotal]);
  });

  test("formula: 率の手数料・最小の手数料でも、最大の手数料で計算し直す（切り上げ）", () => {
    const of = (fee: { flat: string; bps: number; min: string }, maxUpstreamAmount = "100000", maxPurchases = 200) => approvedHandoverLimitsOf({ network: NET, asset: MAINNET_USDC, maxPurchases, maxUpstreamAmount, fee });
    const rate = of({ flat: "1000", bps: 150, min: "0" });
    expect([rate.maxFee, rate.maxInboundAmount, rate.bucketMaxPerPurchase, rate.bucketMaxTotal]).toEqual(["2500", "102500", "202500", "40500000"]);
    const minimum = of({ flat: "0", bps: 0, min: "5000" });
    expect([minimum.maxFee, minimum.bucketMaxPerPurchase]).toEqual(["5000", "205000"]);
    expect(of({ flat: "0", bps: 1, min: "0" }, "100001").maxFee).toBe("11");
    // 大きな値でも丸めない（2^53 を越える通算）。
    expect(of({ flat: "3000", bps: 0, min: "0" }, "9007199254740993", 3).bucketMaxTotal).toBe(((9007199254740993n * 2n + 3000n) * 3n).toString());
  });

  test("formula: 形の違う入力は計算しない（固定の文で断る）", () => {
    const base = { network: NET, asset: MAINNET_USDC, maxPurchases: 200, maxUpstreamAmount: "100000", fee: { flat: "3000", bps: 0, min: "0" } };
    const bad = [
      { maxPurchases: 0 },
      { maxPurchases: -1 },
      { maxPurchases: 1.5 },
      { maxPurchases: Number.NaN },
      { maxPurchases: 2 ** 53 },
      { maxUpstreamAmount: "0" },
      { maxUpstreamAmount: "0100000" },
      { maxUpstreamAmount: "1e5" },
      { maxUpstreamAmount: "" },
      { fee: { flat: "x", bps: 0, min: "0" } },
      { fee: { flat: "3000", bps: -1, min: "0" } },
      { fee: { flat: "3000", bps: 10_001, min: "0" } },
      { fee: { flat: "3000", bps: 0.5, min: "0" } },
      { fee: { flat: "3000", bps: 0, min: "-1" } },
      { network: "" },
      { asset: "" },
    ];
    for (const change of bad) {
      const error = caught(() => approvedHandoverLimitsOf({ ...base, ...change } as typeof base));
      expect(error).toBeInstanceOf(ConfigError);
      expect(error.message).toBe("router config invalid: the approved limits cannot be computed from malformed inputs");
    }
  });

  test("束に書いた承認の値が計算した値と違えば、mainnet の形の設定を読まない（constants）", () => {
    for (const key of ["maxInboundAmount", "bucketMaxPerPurchase", "bucketMaxTotal"] as const) {
      const constants: DeploymentConstants = { ...BUNDLE, mainnetShape: { ...SHAPE, limits: { ...SHAPE.limits, [key]: String(BigInt(SHAPE.limits[key]) + 1n) } } };
      const raw = validMainnetRaw();
      const error = caught(() => mainnetRuntimeConfigOfDocument(raw.document, raw.env, { constants }));
      expect(error.message).toBe(CONSTANTS_REFUSAL);
      expect(caught(() => mainnetApprovedLimitsOf(constants.mainnetShape!)).message).toBe(CONSTANTS_REFUSAL);
    }
  });
});

// ───────────────────────── 設定の検査

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

function loadWith(mutate: (document: Json) => void): MainnetRuntimeConfig {
  const raw = validMainnetRaw();
  const document = structuredClone(raw.document) as Json;
  mutate(document);
  return mainnetRuntimeConfigOfDocument(document, raw.env, { constants: BUNDLE });
}
function routerWith(mutate: (document: Json) => void): unknown {
  const document = structuredClone(validMainnetRaw().document) as Json;
  mutate(document);
  return parseMainnetRouterConfig(document["router"], BUNDLE, KNOWN_NETWORKS);
}

describe("設定: 計算した値と違えば起動しない", () => {
  test("承認の値どおりの設定は読める（P-T2a の仮の拒否は無い）", () => {
    const config = loadWith(() => undefined);
    expect(config.router.handover.budget).toEqual(STAGE_A.budget);
    expect(config.router.profile.maxUpstreamAmount).toBe(STAGE_A.maxUpstreamAmount);
    expect(() => routerWith(() => undefined)).not.toThrow();
  });

  const VALUE_CASES: readonly [string, (document: Json) => void][] = [
    ["maxPurchases 201", (d) => (d.router.handover.budget.maxPurchases = 201)],
    ["maxPurchases 199", (d) => (d.router.handover.budget.maxPurchases = 199)],
    ["maxPerPurchase 203001", (d) => (d.router.handover.budget.buckets[0].maxPerPurchase = "203001")],
    ["maxPerPurchase 202999", (d) => (d.router.handover.budget.buckets[0].maxPerPurchase = "202999")],
    ["maxTotal 40600001", (d) => (d.router.handover.budget.buckets[0].maxTotal = "40600001")],
    ["maxTotal 40599999", (d) => (d.router.handover.budget.buckets[0].maxTotal = "40599999")],
    ["maxTotal of one leg only (20,600,000)", (d) => (d.router.handover.budget.buckets[0].maxTotal = "20600000")],
    ["maxUpstreamAmount 100001", (d) => (d.router.handover.profiles[0].maxUpstreamAmount = "100001")],
    ["maxUpstreamAmount 99999", (d) => (d.router.handover.profiles[0].maxUpstreamAmount = "99999")],
    ["an extra key in the budget", (d) => (d.router.handover.budget.note = "x")],
    ["an extra key in the bucket", (d) => (d.router.handover.budget.buckets[0].label = "x")],
    ["a misspelled bucket key next to the right ones", (d) => (d.router.handover.budget.buckets[0].maxTotl = "40600000")],
    ["a second bucket", (d) => d.router.handover.budget.buckets.push({ ...d.router.handover.budget.buckets[0] })],
  ];

  test.each(VALUE_CASES)("拒む: %s（固定の文）", (_name, mutate) => {
    const error = caught(() => loadWith(mutate));
    expect(error).toBeInstanceOf(ConfigError);
    expect(error.message).toMatch(LIMITS_REFUSAL);
    // `router` の節だけを読む口（合成の照合を通らない）でも同じ文。
    expect(caught(() => routerWith(mutate)).message).toMatch(LIMITS_REFUSAL);
  });

  test("exact bucket limits: 区分の綴りの違い・欄の欠け・値の型の違いも拒む", () => {
    const cases: ((d: Json) => void)[] = [
      (d) => (d.router.handover.budget.buckets[0].asset = MAINNET_USDC.toLowerCase()),
      (d) => (d.router.handover.budget.buckets[0].asset = MAINNET_USDC.toUpperCase().replace("0X", "0x")),
      (d) => (d.router.handover.budget.buckets[0].network = "eip155:84532"),
      (d) => (d.router.handover.budget.buckets[0].network = "eip155:08453"),
      (d) => delete d.router.handover.budget.buckets[0].maxTotal,
      (d) => delete d.router.handover.budget.maxPurchases,
      (d) => (d.router.handover.budget.maxPurchases = "200"),
      (d) => (d.router.handover.budget.buckets[0].maxTotal = 40_600_000),
      (d) => (d.router.handover.budget.buckets[0].maxPerPurchase = "0203000"),
      (d) => (d.router.handover.budget.buckets = []),
    ];
    for (const mutate of cases) {
      const error = caught(() => loadWith(mutate));
      expect(error).toBeInstanceOf(ConfigError);
      expect(error.message).toMatch(/mainnet shape|handover\.budget/);
    }
  });

  test("合成の照合: 構成の予算と 1 件の上流の額が計算した値と違えば組み立てない（limits）", () => {
    const base = syntheticMainnetRuntimeConfig();
    expect(() => assertMainnetConfigMatchesConstants(base, BUNDLE, KNOWN_NETWORKS)).not.toThrow();
    const withBudget = (budget: BudgetLimits): MainnetRuntimeConfig => ({ ...base, router: { ...base.router, handover: { ...base.router.handover, budget } } });
    const bucket = STAGE_A.budget.buckets[0]!;
    const budgets: BudgetLimits[] = [
      { ...STAGE_A.budget, maxPurchases: 201 },
      { ...STAGE_A.budget, buckets: [{ ...bucket, maxTotal: "40600001" }] },
      { ...STAGE_A.budget, buckets: [{ ...bucket, maxPerPurchase: "203001" }] },
      { ...STAGE_A.budget, buckets: [{ ...bucket, asset: MAINNET_USDC.toLowerCase() }] },
      { ...STAGE_A.budget, buckets: [{ ...bucket, network: "eip155:84532" }] },
      { ...STAGE_A.budget, buckets: [bucket, { ...bucket }] },
      { ...STAGE_A.budget, buckets: [{ ...bucket, extra: "x" } as typeof bucket] },
      { ...STAGE_A.budget, note: "x" } as BudgetLimits,
    ];
    for (const budget of budgets) expect(caught(() => assertMainnetConfigMatchesConstants(withBudget(budget), BUNDLE, KNOWN_NETWORKS)).message).toBe(COMPOSE_REFUSAL);
    const profile = { ...base.router.profile, maxUpstreamAmount: "100001" };
    const upstream: MainnetRuntimeConfig = { ...base, router: { ...base.router, profile, handover: { ...base.router.handover, profiles: [profile] } } };
    expect(caught(() => assertMainnetConfigMatchesConstants(upstream, BUNDLE, KNOWN_NETWORKS)).message).toBe(COMPOSE_REFUSAL);
  });
});

// ───────────────────────── 予算の検査（同じ 1 つの関数を、予算の昇格と store の行の門が使う）

describe("exact bucket limits", () => {
  test("exact bucket limits: 1 件は 2 つの足の合計（203,000）で、1 件の上限と区分の綴りを厳しく見る", async () => {
    const budget = Budget.loadHandover(STAGE_A.budget, EMPTY_JOURNAL);
    const write = async (): Promise<void> => undefined;
    expect(await budget.promote(legsOf(), write)).toEqual({ ok: true });
    expect(budget.spentOf(NET, MAINNET_USDC)).toBe("203000");
    expect(await budget.promote(legsOf("103000", "100001"), write)).toEqual({ ok: false, reason: "per_purchase_limit" });
    expect(await budget.promote(legsOf("103001", "100000"), write)).toEqual({ ok: false, reason: "per_purchase_limit" });
    expect(await budget.promote(legsOf("103000", "100000", MAINNET_USDC.toLowerCase()), write)).toEqual({ ok: false, reason: "bucket_not_allowed" });
    expect(await budget.promote(legsOf("103000", "100000", MAINNET_USDC, NET, MAINNET_USDC.toLowerCase()), write)).toEqual({ ok: false, reason: "bucket_not_allowed" });
    expect(await budget.promote(legsOf("103000", "100000", MAINNET_USDC, "eip155:84532"), write)).toEqual({ ok: false, reason: "bucket_not_allowed" });
    // 断った予約は数えない（行を書いていない）。
    expect([budget.purchases, budget.spentOf(NET, MAINNET_USDC), budget.spentOf(NET, MAINNET_USDC.toLowerCase())]).toEqual([1, "203000", "0"]);
  });

  test("exact bucket limits: 区分の通算は 2 つの足を数える（件数を緩めても 201 件目は通算で止まる）", async () => {
    const budget = Budget.loadHandover({ ...STAGE_A.budget, maxPurchases: 1000 }, EMPTY_JOURNAL);
    const write = async (): Promise<void> => undefined;
    for (let i = 0; i < 200; i += 1) expect(await budget.promote(legsOf(), write)).toEqual({ ok: true });
    expect(budget.spentOf(NET, MAINNET_USDC)).toBe("40600000");
    expect(await budget.promote(legsOf("1", "1"), write)).toEqual({ ok: false, reason: "bucket_limit" });
  });

  test("exact bucket limits: 純粋な検査（件数・1 件・区分・通算）と、行の列からの数え方", () => {
    const usage = (purchases: number, spent: bigint) => ({ purchases, spent: new Map([[`${NET}\u0000${MAINNET_USDC}`, spent]]) });
    expect(reservationCheckOf(STAGE_A.budget, usage(0, 0n), legsOf().legs).ok).toBe(true);
    expect(reservationCheckOf(STAGE_A.budget, usage(199, 199n * 203_000n), legsOf().legs).ok).toBe(true);
    expect(reservationCheckOf(STAGE_A.budget, usage(200, 200n * 203_000n), legsOf().legs)).toEqual({ ok: false, reason: "purchase_count_limit" });
    expect(reservationCheckOf({ ...STAGE_A.budget, maxPurchases: 1000 }, usage(199, 40_600_000n - 202_999n), legsOf().legs)).toEqual({ ok: false, reason: "bucket_limit" });
    expect(reservationCheckOf(STAGE_A.budget, usage(0, 0n), legsOf("103000", "100001").legs)).toEqual({ ok: false, reason: "per_purchase_limit" });
    expect(reservationCheckOf(STAGE_A.budget, usage(0, 0n), legsOf("103000", "100000", MAINNET_USDC.toLowerCase()).legs)).toEqual({ ok: false, reason: "bucket_not_allowed" });
    const rows = [legsOf().legs, legsOf().legs, legsOf().legs].map((legs, index) => ({ paymentId: `p-${index}`, legs }));
    const counted = budgetUsageOf(rows);
    expect(counted.purchases).toBe(3);
    expect(counted.spent.get(`${NET}\u0000${MAINNET_USDC}`)).toBe(609_000n);
    expect(reservationHistoryRefusalOf(limitsFor(3), rows)).toBeUndefined();
    expect(reservationHistoryRefusalOf(limitsFor(2), rows)).toEqual({ index: 2, reason: "purchase_count_limit" });
  });
});

// ───────────────────────── 実際の journal: 200 件目と 201 件目（再起動をまたいで）

const ws = createWorkspace();
afterEach(async () => {
  await closeRigs();
  await ws.cleanup();
});
afterAll(async () => {
  await ws.cleanup();
});

/** 予約の行まで進めた注文の行（`happyTo(n, "handover_budget_reserved")`）。 */
const reservedRows = (n: number): Row[] => happyTo(n, "handover_budget_reserved");
/** 予約の後に決着した注文の行（束縛だけの注文の見届けと同じ形: 期限の後に未使用）。再起動の回復の柵に残らない。 */
const closedRow = (n: number): Row => r(n, "source_reconciled", { outcome: "unused_after_expiry", finalizedAnchor: { number: "500", hash: blockHashOf("final") } });

async function liveStore(journal: Journal, limits: ApprovedHandoverLimits = STAGE_A): Promise<IntentStore> {
  const store = await loadLive(journal, SIGNER, null);
  store.setMarkedLimits(limits);
  return store;
}
/** 上限を置いていない（署名者だけを置いた）store。 */
const unlimitedStore = (journal: Journal): Promise<IntentStore> => loadLive(journal, SIGNER, null);

async function reopen(files: { config: MainnetRuntimeConfig; journal: MainnetJournal }): Promise<MainnetJournal> {
  await files.journal.close();
  files.journal = await ws.open(files.config);
  return files.journal;
}

async function refusalOf(run: Promise<unknown>): Promise<unknown> {
  return run.then(
    () => undefined,
    (error: unknown) => error,
  );
}

const reservationOf = (n: number): Row => happyRow(n, HANDOVER_BUDGET_RESERVED_EVENT);
const purchasesIn = (records: readonly JournalRecord[]): number => records.filter((record) => record.event === HANDOVER_BUDGET_RESERVED_EVENT).length;

describe("200 件目と 201 件目", () => {
  test("201st after restart: 199 件 → 再起動 → 200 件目は通り 201 件目は断る。もう 1 度の再起動の後も 201 件目を断る（store と予算の両方が行から数え直す）", async () => {
    const files = await ws.fresh();
    let store = await liveStore(files.journal);
    for (let n = 1; n <= 199; n += 1) await appendAll(store, [...reservedRows(n), closedRow(n)]);
    expect(store.markedBudgetUsage).toEqual({ purchases: 199, spent: [{ network: NET, asset: MAINNET_USDC, amount: String(199 * 203_000) }] });

    store = await liveStore(await reopen(files));
    expect(store.markedBudgetUsage.purchases).toBe(199);
    expect(Budget.loadHandover(STAGE_A.budget, files.journal).purchases).toBe(199);
    // 200 件目（再起動の後）。
    await appendAll(store, [...reservedRows(200), closedRow(200)]);
    expect(store.markedBudgetUsage).toEqual({ purchases: 200, spent: [{ network: NET, asset: MAINNET_USDC, amount: "40600000" }] });
    // 201 件目: 予約の行の前までは書ける。予約の行は 1 バイトも書かずに断る。
    await appendAll(store, happyTo(201, "source_pending"));
    const before = bytesOf(files.config);
    const refused = await refusalOf(store.append(reservationOf(201).paymentId, HANDOVER_BUDGET_RESERVED_EVENT, reservationOf(201).patch));
    expect(refused).toBeInstanceOf(MarkedBudgetRefusedError);
    expect((refused as MarkedBudgetRefusedError).reason).toBe("purchase_count_limit");
    expect(bytesOf(files.config)).toBe(before);
    expect(purchasesIn(files.journal.records)).toBe(200);

    // 再起動の後も、行から数え直して 201 件目を断る（store の行の門と、予算の昇格の両方）。
    store = await liveStore(await reopen(files));
    expect(store.markedBudgetUsage.purchases).toBe(200);
    const after = bytesOf(files.config);
    const again = await refusalOf(store.append(reservationOf(201).paymentId, HANDOVER_BUDGET_RESERVED_EVENT, reservationOf(201).patch));
    expect(again).toBeInstanceOf(MarkedBudgetRefusedError);
    expect((again as MarkedBudgetRefusedError).reason).toBe("purchase_count_limit");
    expect(bytesOf(files.config)).toBe(after);
    const budget = Budget.loadHandover(STAGE_A.budget, files.journal);
    expect([budget.purchases, budget.spentOf(NET, MAINNET_USDC)]).toEqual([200, "40600000"]);
    let wrote = 0;
    expect(await budget.promote(legsOf(), async () => void (wrote += 1))).toEqual({ ok: false, reason: "purchase_count_limit" });
    expect(wrote).toBe(0);
  }, 120_000);

  test("201st after restart (起動の合成): 予約の行が 201 件ある journal では、配備の合成（`openMainnetRouter`）が起動しない（1 バイトも書かない）", async () => {
    const files = await ws.fresh();
    // 上限を緩めた store で書く（Router の道では書けない journal を作るため。行の形は正しい）。
    let store = await liveStore(files.journal, approvedFor(1000));
    for (let n = 1; n <= 200; n += 1) await appendAll(store, [...reservedRows(n), closedRow(n)]);
    await files.journal.close();
    const capabilities = { evmSigning: createRealEvmCapability(generatePrivateKey()).capability(NET) };
    const env = ROUTER_ENV;
    // 対照: 上限ちょうど（200 件）の journal なら、同じ合成が起動する。
    const router = await openMainnetRouter(files.config, BUNDLE, capabilities, env, () => {});
    await router.close();
    const reopened = await ws.open(files.config);
    store = await liveStore(reopened, approvedFor(1000));
    await appendAll(store, [...reservedRows(201), closedRow(201)]);
    await reopened.close();
    const before = bytesOf(files.config);
    const opening = await refusalOf(openMainnetRouter(files.config, BUNDLE, capabilities, env, () => {}));
    expect(opening).toBeInstanceOf(MarkedBudgetRefusedError);
    expect((opening as MarkedBudgetRefusedError).reason).toBe("purchase_count_limit");
    // 回復の行（再起動で止まった注文の `unknown`）も書く前に止まる。
    expect(bytesOf(files.config)).toBe(before);
  }, 120_000);

  test("上限を置いていない印のある store は、注文の行も予約の行も書かない（0 バイト）。置けるのは 1 度、印のある journal だけ、承認の式で計算した上限だけ", async () => {
    const files = await ws.fresh();
    const store = await unlimitedStore(files.journal);
    const before = bytesOf(files.config);
    const created = happyRow(1, "created");
    const refused = await refusalOf(store.append(created.paymentId, created.event, created.patch));
    expect(refused).toBeInstanceOf(MarkedBudgetRefusedError);
    expect((refused as MarkedBudgetRefusedError).reason).toBe("budget_limits_unset");
    expect(bytesOf(files.config)).toBe(before);
    const bucket = STAGE_A.budget.buckets[0]!;
    // 承認の式（`approvedHandoverLimitsOf`）で計算し直した値と 1 字でも違う上限は置かない。
    for (const bad of [
      { ...STAGE_A, maxPurchases: 0 },
      { ...STAGE_A, budget: { maxPurchases: 1.5, buckets: STAGE_A.budget.buckets } },
      { ...STAGE_A, budget: { maxPurchases: 200, buckets: [] } },
      { ...STAGE_A, budget: { maxPurchases: 200, buckets: [{ ...bucket, maxTotal: "0" }] } },
      { ...STAGE_A, budget: { maxPurchases: 200, buckets: [{ ...bucket, maxPerPurchase: "01" }] } },
      { ...STAGE_A, budget: { maxPurchases: 200, buckets: [{ ...bucket, maxPerPurchase: "203001" }] } },
      { ...STAGE_A, budget: { maxPurchases: 201, buckets: STAGE_A.budget.buckets } },
      { ...STAGE_A, maxFee: "2999" },
      { ...STAGE_A, maxInboundAmount: "103001" },
      { ...STAGE_A, fee: { ...STAGE_A.fee, flat: "2999" } },
      { ...STAGE_A, fee: { ...STAGE_A.fee, bsp: 100 } },
      { ...STAGE_A, note: "x" },
      // 値が `undefined` の余分な欄（直列化では消える欄）も、欄の集合で拒む。
      { ...STAGE_A, note: undefined },
      { ...STAGE_A, fee: { ...STAGE_A.fee, bsp: undefined } },
      { ...STAGE_A, budget: { ...STAGE_A.budget, note: undefined } },
      { ...STAGE_A, budget: { ...STAGE_A.budget, buckets: [{ ...STAGE_A.budget.buckets[0]!, note: undefined }] } },
    ] as unknown as ApprovedHandoverLimits[]) {
      expect(() => store.setMarkedLimits(bad)).toThrow(/^the marked limits are malformed/);
    }
    store.setMarkedLimits(STAGE_A);
    expect(() => store.setMarkedLimits(STAGE_A)).toThrow(/already set/);
    await appendAll(store, happyTo(1, "handover_budget_reserved"));
    expect(store.markedBudgetUsage.purchases).toBe(1);
    // testnet の journal の store には置けない（testnet の予算の動きは変えない）。
    const testnet = IntentStore.replayReadOnly([]);
    expect(() => testnet.setMarkedLimits(STAGE_A)).toThrow(/marked journal/);
  });

  test("上限に収まらない予約の行を持つ journal は起動しない（行ごとに同じ検査を当て直す）", async () => {
    const files = await ws.fresh();
    let store = await liveStore(files.journal, approvedFor(3));
    for (let n = 1; n <= 3; n += 1) await appendAll(store, [...reservedRows(n), closedRow(n)]);
    store = await unlimitedStore(await reopen(files));
    const over = caught(() => store.setMarkedLimits(approvedFor(2)));
    expect(over).toBeInstanceOf(MarkedBudgetRefusedError);
    expect((over as MarkedBudgetRefusedError).reason).toBe("purchase_count_limit");
    store = await unlimitedStore(await reopen(files));
    const otherBucket = caught(() => store.setMarkedLimits(approvedOf({ asset: MAINNET_USDC.toLowerCase() })));
    expect((otherBucket as MarkedBudgetRefusedError).reason).toBe("bucket_not_allowed");
    // 1 件の上流の額を下げた上限: 記録した注文（上流 100,000）が先に断られる（注文の額の検査は予約の数より前）。
    store = await unlimitedStore(await reopen(files));
    const smaller = caught(() => store.setMarkedLimits(approvedOf({ maxUpstreamAmount: "99999" })));
    expect((smaller as MarkedBudgetRefusedError).reason).toBe("inbound_amount_limit");
    store = await unlimitedStore(await reopen(files));
    expect(() => store.setMarkedLimits(approvedFor(3))).not.toThrow();
    expect(store.markedBudgetUsage.purchases).toBe(3);
  });
});

// ───────────────────────── 形の違う予約の行

describe("形の違う予約の行", () => {
  const lower = MAINNET_USDC.toLowerCase();
  const leg = (amount: string, asset = MAINNET_USDC, network = NET): Record<string, unknown> => ({ network, asset, amount });
  const SHAPES: readonly [string, unknown][] = [
    ["one leg", { legs: [leg("203000")] }],
    ["three legs", { legs: [leg("103000"), leg("100000"), leg("0")] }],
    ["no legs", { legs: [] }],
    ["amounts swapped", { legs: [leg("100000"), leg("103000")] }],
    ["lowercase asset on both legs", { legs: [leg("103000", lower), leg("100000", lower)] }],
    ["lowercase asset on the upstream leg", { legs: [leg("103000"), leg("100000", lower)] }],
    ["lowercase asset on the inbound leg", { legs: [leg("103000", lower), leg("100000")] }],
    ["another network on the upstream leg", { legs: [leg("103000"), leg("100000", MAINNET_USDC, "eip155:84532")] }],
    ["another network on both legs", { legs: [leg("103000", MAINNET_USDC, "eip155:1"), leg("100000", MAINNET_USDC, "eip155:1")] }],
    // 表の綴りどおりの別の区分（Base Sepolia の USDC）: 形も綴りも正しいが、注文の区分ではない。
    ["another table bucket on both legs", { legs: [leg("103000", "0x036CbD53842c5426634e7929541eC2318f3dCF7e", "eip155:84532"), leg("100000", "0x036CbD53842c5426634e7929541eC2318f3dCF7e", "eip155:84532")] }],
    ["an extra key in a leg", { legs: [{ ...leg("103000"), fee: "3000" }, leg("100000")] }],
    ["an extra key in the reservation", { legs: [leg("103000"), leg("100000")], total: "203000" }],
    ["a number amount", { legs: [{ ...leg("103000"), amount: 103000 }, leg("100000")] }],
    ["a leading zero", { legs: [leg("0103000"), leg("100000")] }],
  ];

  test("正しい形の行は通る（対照）", () => {
    expect(violationAtLast([...happyTo(1, "source_pending"), reservationOf(1)])).toBeUndefined();
  });

  test.each(SHAPES)("再生も追記も拒む: %s", async (_name, reservation) => {
    const rows = [...happyTo(1, "source_pending"), r(1, HANDOVER_BUDGET_RESERVED_EVENT, { reservation })];
    expect(violationAtLast(rows)).toMatch(/^(fields|value_mismatch)$/);
    // 生きた追記: 1 バイトも書かない。
    const files = await ws.fresh();
    const store = await liveStore(files.journal);
    await appendAll(store, happyTo(1, "source_pending"));
    const before = bytesOf(files.config);
    const refused = await refusalOf(store.append(rows.at(-1)!.paymentId, HANDOVER_BUDGET_RESERVED_EVENT, rows.at(-1)!.patch));
    expect(refused).toBeInstanceOf(Error);
    expect(bytesOf(files.config)).toBe(before);
    expect(store.markedBudgetUsage.purchases).toBe(0);
  });

  test("形の違う予約の行が journal にあれば、起動しない（数えないで続けることはしない）", async () => {
    const files = await ws.fresh();
    await files.journal.close();
    // 検査の無い低い層で書く（Router の道では書けない行）。
    const managedStorage = (await resolvedMainnetManagedStorageOf(files.config)).managedStorage;
    const raw = await openMainnetJournal({ journalPath: files.config.journalPath, checkpointPath: files.config.checkpointPath, expect: mainnetJournalIdentityOf(files.config), managedStorage });
    for (const row of [...happyTo(1, "source_pending"), r(1, HANDOVER_BUDGET_RESERVED_EVENT, { reservation: { legs: [leg("103000", lower), leg("100000", lower)] } })]) {
      await raw.append({ paymentId: row.paymentId, event: row.event, patch: row.patch });
    }
    await raw.close();
    const opened = await refusalOf(ws.open(files.config));
    expect(opened).toBeInstanceOf(MarkedRowRefusedError);
    expect((opened as MarkedRowRefusedError).violation).toBe("value_mismatch");
  });
});

// ───────────────────────── 同時の注文

describe("同時の注文", () => {
  test("最後の 1 枠を 2 つの注文が同時に取れない: 予算の昇格（列の中で検査 → 書く）", async () => {
    const budget = Budget.loadHandover(limitsFor(2), EMPTY_JOURNAL);
    const written: string[] = [];
    const write = (id: string) => async (): Promise<void> => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      written.push(id);
    };
    expect(await budget.promote(legsOf(), write("a"))).toEqual({ ok: true });
    const results = await Promise.all([budget.promote(legsOf(), write("b")), budget.promote(legsOf(), write("c"))]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok)).toEqual([{ ok: false, reason: "purchase_count_limit" }]);
    expect(written).toHaveLength(2);
  });

  test("最後の 1 枠を 2 つの注文が同時に取れない: store の行の門（予算を通らない直接の追記でも）", async () => {
    const files = await ws.fresh();
    const store = await liveStore(files.journal, approvedFor(2));
    await appendAll(store, [...reservedRows(1), closedRow(1)]);
    await appendAll(store, [...happyTo(2, "source_pending"), ...happyTo(3, "source_pending")]);
    const results = await Promise.allSettled([store.append(reservationOf(2).paymentId, HANDOVER_BUDGET_RESERVED_EVENT, reservationOf(2).patch), store.append(reservationOf(3).paymentId, HANDOVER_BUDGET_RESERVED_EVENT, reservationOf(3).patch)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(MarkedBudgetRefusedError);
    expect(purchasesIn(files.journal.records)).toBe(2);
    expect(store.markedBudgetUsage.purchases).toBe(2);
  });
});

// ───────────────────────── 数え方は行だけから（動いている間・再生・読み込みの境で同じ）

/** 決まった種から作る疑似乱数（試験を再現できるように）。 */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe("数え方の性質", () => {
  test.each([1, 2, 3, 4])("種 %i: 全ての接頭辞で、再生の数 = 行の数、生きた store の数 = 再生の数、再起動の前後で同じ。予約の可否は、その時点の行の数だけで決まる", async (seed) => {
    const random = seeded(seed);
    const approved = approvedFor(2 + (seed % 3));
    const limits = approved.budget;
    const max = limits.maxPurchases;
    const files = await ws.fresh();
    let store = await liveStore(files.journal, approved);
    /** 生きた store の数と、その時の行の数（境ごと）。 */
    const checkpoints: { readonly length: number; readonly purchases: number }[] = [{ length: 0, purchases: 0 }];
    for (let n = 1; n <= 9; n += 1) {
      const wantsReservation = random() < 0.75;
      await appendAll(store, happyTo(n, "source_pending"));
      if (wantsReservation) {
        const already = purchasesIn(files.journal.records);
        const decision = reservationCheckOf(limits, budgetUsageOf(store.markedLedger!.reservations), legsOf().legs).ok;
        const outcome = await refusalOf(store.append(reservationOf(n).paymentId, HANDOVER_BUDGET_RESERVED_EVENT, reservationOf(n).patch));
        // 予約の可否は、行から数えた数（`already`）と上限だけで決まる。
        expect(outcome === undefined).toBe(already < max);
        expect(outcome === undefined).toBe(decision);
        if (outcome !== undefined) expect((outcome as MarkedBudgetRefusedError).reason).toBe("purchase_count_limit");
      }
      await appendAll(store, [closedRow(n)]);
      checkpoints.push({ length: files.journal.records.length, purchases: store.markedBudgetUsage.purchases });
      if (random() < 0.35) {
        const beforeRestart = store.markedBudgetUsage;
        store = await liveStore(await reopen(files), approved);
        // 読み込みの境: 再起動の前と後で同じ数。
        expect(store.markedBudgetUsage).toEqual(beforeRestart);
      }
    }
    const records = files.journal.records;
    for (let k = 0; k <= records.length; k += 1) {
      const prefix = records.slice(0, k);
      const replayed = IntentStore.replayMarked(prefix);
      expect(replayed.markedBudgetUsage.purchases).toBe(purchasesIn(prefix));
      // どの接頭辞も上限に収まる（行ごとに当て直しても断らない）。
      expect(() => replayed.setMarkedLimits(approved)).not.toThrow();
      // 予算の読み込み: 配備の合成が使う記録の写し（`loadHandoverFrom`）と、生の行から読む口（`loadHandover`）が、件数も区分ごとの額も同じ。
      const usage = replayed.markedBudgetUsage;
      const spent = usage.spent[0]?.amount ?? "0";
      const fromLedger = Budget.loadHandoverFrom(limits, replayed.markedLedger!.reservations);
      const fromRows = Budget.loadHandover(limits, { records: prefix } as unknown as Journal);
      expect([fromLedger.purchases, fromLedger.spentOf(NET, MAINNET_USDC), fromRows.purchases, fromRows.spentOf(NET, MAINNET_USDC)]).toEqual([usage.purchases, spent, usage.purchases, spent]);
    }
    for (const point of checkpoints) expect(IntentStore.replayMarked(records.slice(0, point.length)).markedBudgetUsage.purchases).toBe(point.purchases);
    expect(purchasesIn(records)).toBe(Math.min(max, purchasesIn(records)));
  }, 60_000);
});

// ───────────────────────── 実際の購入の道（予算の昇格 → store の行の門 → settle の前に断る）

describe("購入の道", () => {
  const smallBudget = (limits: BudgetLimits) => (config: MainnetRuntimeConfig): MainnetRuntimeConfig => ({ ...config, router: { ...config.router, handover: { ...config.router.handover, budget: limits } } });

  /** 作ってある注文を、壁の時計で作った credential で買う。 */
  const purchase = (rig: Rig, n: number, created: HandoverOrderCreated) =>
    rig.core.purchase({ ...orderInput(n), presented: presentedFor(created.offer, rig.world.clocks.wall, { from: fromOf(n), nonce: nonceOf(n) }) });

  test("201st after restart (購入の道): 上限の件数の次の注文は settle を呼ばずに断り（予約の時）、再起動の後は注文も作らない", async () => {
    let rig: Rig = await start(undefined, { configOf: smallBudget(limitsFor(1)) });
    // 2 つの注文を先に作る（注文を作る時の残枠の見積もりは、どちらも通る）。
    const first = await openOrder(rig, 1);
    const second = await openOrder(rig, 2);
    await purchase(rig, 1, first);
    expect(eventsOf(rig, first.paymentId)).toContain(HANDOVER_BUDGET_RESERVED_EVENT);
    const settles = rig.facilitator.settleCalls;
    await purchase(rig, 2, second);
    expect(eventsOf(rig, second.paymentId)).not.toContain(HANDOVER_BUDGET_RESERVED_EVENT);
    expect(rowOf(rig, second.paymentId, "source_failed")).toMatchObject({ settleStarted: false, outcome: "not_sent", reason: "budget_exhausted" });
    expect(rig.facilitator.settleCalls).toBe(settles);
    // 再起動の後: 行から数え直して、次の注文は作る時点で断る（settle も予約の行も無い）。
    rig = await restart(rig, { configOf: smallBudget(limitsFor(1)) });
    expect(await rig.core.open(orderInput(3))).toEqual({ kind: "over_limit", reason: "purchase_count_limit" });
    expect(rig.facilitator.settleCalls).toBe(0);
    expect(purchasesIn(rig.journal.records)).toBe(1);
  }, 60_000);

  test("予算の昇格が通っても store の行の門が断れば、settle を呼ばずに断り、以後の予約を止める（budget_unavailable）", async () => {
    const rig = await start(undefined, { storeLimits: approvedFor(1) });
    const first = await openOrder(rig, 1);
    const second = await openOrder(rig, 2);
    const third = await openOrder(rig, 3);
    await purchase(rig, 1, first);
    const settles = rig.facilitator.settleCalls;
    await purchase(rig, 2, second);
    expect(rowOf(rig, second.paymentId, "source_failed")).toMatchObject({ settleStarted: false, outcome: "not_sent", reason: "budget_unavailable" });
    expect(rig.facilitator.settleCalls).toBe(settles);
    expect(rig.notes.some((note) => note.includes("refused by the journal") && note.includes("purchase_count_limit"))).toBe(true);
    // 予算の昇格は止まったまま（食い違いの後は、再起動で行から数え直すまで予約しない）: 次の購入は受ける前に断り、行も書かない。
    const eventsBefore = eventsOf(rig, third.paymentId);
    expect(await purchase(rig, 3, third)).toEqual({ kind: "handover_unavailable", reason: "budget_blocked" });
    expect(eventsOf(rig, third.paymentId)).toEqual(eventsBefore);
    expect(rig.facilitator.settleCalls).toBe(settles);
    expect(purchasesIn(rig.journal.records)).toBe(1);
  }, 60_000);
});

// ───────────────────────── 1 件の注文の額（記録の境: 追記と再生の両方。レビュー R-f8 の 1 回目の must-fix）

type Pricing = { readonly upstreamAmount: string; readonly converted: string; readonly fee: string; readonly total: string };
const pricing = (upstreamAmount: string, converted: string, fee: string, total: string): Pricing => ({ upstreamAmount, converted, fee, total });
/** 額が内側で辻褄の合う注文（`converted + fee = total`、上流の offer の額 = 上流の額、予約の足 = 受信と上流）の、予約までの行。 */
const pricedRows = (n: number, p: Pricing): Row[] => [
  r(n, "created", markedCreated(n, SIGNER, { ...UPSTREAM, amount: p.upstreamAmount }, p)),
  r(n, "source_credential_bound", boundPatch(n, { value: p.total })),
  r(n, "source_pending"),
  r(n, HANDOVER_BUDGET_RESERVED_EVENT, { reservation: { legs: [{ network: NET, asset: MAINNET_USDC, amount: p.total }, { network: NET, asset: MAINNET_USDC, amount: p.upstreamAmount }] } }),
];
/** 承認の上限を破る注文（どれも `converted + fee = total` は成り立つ）と、断る理由（検査の順: 受信の上限 → 上流の上限 → 換算 → 手数料）。 */
const MONEY_CASES: readonly [string, Pricing, string][] = [
  ["upstream 100,001 + fee 2,998 = 102,999 (bucket 203,000)", pricing("100001", "100001", "2998", "102999"), "upstream_amount_limit"],
  ["upstream 99,999 + fee 3,002 = 103,001 (bucket 203,000)", pricing("99999", "99999", "3002", "103001"), "inbound_amount_limit"],
  ["fee below the rule: 99,999 + 2,999", pricing("99999", "99999", "2999", "102998"), "fee_mismatch"],
  ["fee above the rule, under the inbound cap: 99,000 + 3,001", pricing("99000", "99000", "3001", "102001"), "fee_mismatch"],
  ["conversion is not the identity: 100,000 -> 99,000 + 3,000", pricing("100000", "99000", "3000", "102000"), "conversion_mismatch"],
];
/** 上限の内側の小さい注文（対照）。 */
const SMALL = pricing("99999", "99999", "3000", "102999");

/** 検査の無い低い層で行を書く（Router の道では書けない journal を作る）。 */
async function writeUnchecked(files: { config: MainnetRuntimeConfig; journal: MainnetJournal }, rows: readonly Row[]): Promise<void> {
  await files.journal.close();
  const managedStorage = (await resolvedMainnetManagedStorageOf(files.config)).managedStorage;
  const raw = await openMainnetJournal({ journalPath: files.config.journalPath, checkpointPath: files.config.checkpointPath, expect: mainnetJournalIdentityOf(files.config), managedStorage });
  for (const row of rows) await raw.append({ paymentId: row.paymentId, event: row.event, patch: row.patch });
  await raw.close();
}

describe("1 件の注文の額（承認の式で、追記と再生の両方）", () => {
  test("純粋な検査: 承認の式（`approvedHandoverLimitsOf` の値と `handoverFeeOf`）だけで決める", () => {
    expect(approvedOrderAmountsRefusalOf(STAGE_A, STAGE_A_PRICING)).toBeUndefined();
    expect(approvedOrderAmountsRefusalOf(STAGE_A, SMALL)).toBeUndefined();
    for (const [, p, reason] of MONEY_CASES) expect(approvedOrderAmountsRefusalOf(STAGE_A, p)).toBe(reason);
    expect(approvedOrderAmountsRefusalOf(STAGE_A, pricing("1e5", "100000", "3000", "103000"))).toBe("invalid_amount");
  });

  test("対照: 上限の内側の注文（上流 99,999）は、追記も再生も通る", async () => {
    expect(violationAtLast(pricedRows(1, SMALL))).toBeUndefined();
    const files = await ws.fresh();
    const store = await liveStore(files.journal);
    await appendAll(store, pricedRows(1, SMALL));
    expect(store.markedBudgetUsage.spent).toEqual([{ network: NET, asset: MAINNET_USDC, amount: "202998" }]);
    const reopened = await unlimitedStore(await reopen(files));
    expect(() => reopened.setMarkedLimits(STAGE_A)).not.toThrow();
  });

  test.each(MONEY_CASES)("追記: %s は注文の行を 1 バイトも書かずに断る", async (_name, p, reason) => {
    const files = await ws.fresh();
    const store = await liveStore(files.journal);
    const created = pricedRows(1, p)[0]!;
    const before = bytesOf(files.config);
    const refused = await refusalOf(store.append(created.paymentId, created.event, created.patch));
    expect(refused).toBeInstanceOf(MarkedBudgetRefusedError);
    expect((refused as MarkedBudgetRefusedError).reason).toBe(reason);
    expect(bytesOf(files.config)).toBe(before);
  });

  test.each(MONEY_CASES)("再生: %s の行（予約の行まで）がある journal は、検査つきで開く時に、回復の行を書く前に起動しない", async (_name, p, reason) => {
    const files = await ws.fresh();
    await writeUnchecked(files, pricedRows(1, p));
    const before = bytesOf(files.config);
    const managedStorage = (await resolvedMainnetManagedStorageOf(files.config)).managedStorage;
    const opening = await refusalOf(openCheckedMainnetJournal({ journalPath: files.config.journalPath, checkpointPath: files.config.checkpointPath, expect: mainnetJournalIdentityOf(files.config), managedStorage, approvedLimits: STAGE_A }));
    expect(opening).toBeInstanceOf(MarkedBudgetRefusedError);
    expect((opening as MarkedBudgetRefusedError).reason).toBe(reason);
    expect(bytesOf(files.config)).toBe(before);
    // 上限を渡さずに開いた store も、上限を置く時に同じ理由で断る（起動しない）。
    const store = await unlimitedStore(await ws.open(files.config));
    const set = caught(() => store.setMarkedLimits(STAGE_A));
    expect((set as MarkedBudgetRefusedError).reason).toBe(reason);
  });

  test("再生（配備の合成）: 上流 100,001 の注文がある journal では `openMainnetRouter` が起動しない（1 バイトも書かない）", async () => {
    const files = await ws.fresh();
    await writeUnchecked(files, pricedRows(1, MONEY_CASES[0]![1]));
    const before = bytesOf(files.config);
    const opening = await refusalOf(openMainnetRouter(files.config, BUNDLE, { evmSigning: createRealEvmCapability(generatePrivateKey()).capability(NET) }, ROUTER_ENV, () => {}));
    expect(opening).toBeInstanceOf(MarkedBudgetRefusedError);
    expect((opening as MarkedBudgetRefusedError).reason).toBe("upstream_amount_limit");
    expect(bytesOf(files.config)).toBe(before);
  });
});

// ───────────────────────── 手数料の決まりの欄（レビュー R-f8 の 1 回目の should-fix）

describe("手数料の決まりの欄", () => {
  test.each([
    ["a misspelled extra key (bsp)", (d: Json) => (d.router.handover.profiles[0].fee.bsp = 100)],
    ["an extra key (cap)", (d: Json) => (d.router.handover.profiles[0].fee.cap = "3000")],
  ])("拒む: %s（承認の欄と並べても）", (_name, mutate) => {
    expect(caught(() => loadWith(mutate)).message).toMatch(/mainnet shape: handover\.profiles\[0\]\.fee must equal the approved fee rule$/);
    expect(caught(() => routerWith(mutate)).message).toMatch(/mainnet shape: handover\.profiles\[0\]\.fee must equal the approved fee rule$/);
  });

  test("合成の照合: 構成の手数料の決まりに余分な欄があれば組み立てない", () => {
    const base = syntheticMainnetRuntimeConfig();
    const profile = { ...base.router.profile, fee: { ...base.router.profile.fee, bsp: 100 } as typeof base.router.profile.fee };
    const config: MainnetRuntimeConfig = { ...base, router: { ...base.router, profile, handover: { ...base.router.handover, profiles: [profile] } } };
    expect(caught(() => assertMainnetConfigMatchesConstants(config, BUNDLE, KNOWN_NETWORKS)).message).toBe("router config invalid: mainnet shape: the config does not match the deployment constants (fee rule)");
  });

  // `__proto__`・`constructor`・`prototype` の欄（JSON の読み取りでは自前の欄になる）: 合成の写しで消えたり継承と混ざったりせず、どの段でも拒む。
  const SPECIAL_KEY_CASES: readonly [string, (base: MainnetRuntimeConfig) => MainnetRuntimeConfig, string][] = [
    ["fee: __proto__", (base) => withFee(base, JSON.parse('{"flat":"3000","bps":0,"min":"0","__proto__":{"x":1}}')), "fee rule"],
    ["fee: constructor", (base) => withFee(base, JSON.parse('{"flat":"3000","bps":0,"min":"0","constructor":{"x":1}}')), "fee rule"],
    ["fee: prototype", (base) => withFee(base, JSON.parse('{"flat":"3000","bps":0,"min":"0","prototype":1}')), "fee rule"],
    ["budget: __proto__", (base) => withBudget(base, JSON.parse(`{"maxPurchases":200,"buckets":${JSON.stringify(base.router.handover.budget.buckets)},"__proto__":{"x":1}}`)), "limits"],
    ["bucket: __proto__", (base) => withBudget(base, { maxPurchases: 200, buckets: [JSON.parse(`${JSON.stringify(base.router.handover.budget.buckets[0]).slice(0, -1)},"__proto__":{"x":1}}`)] }), "limits"],
  ];
  test.each(SPECIAL_KEY_CASES)("合成は拒む: %s（JSON.parse の入力）。写しが拒み、照らし合わせも単独で拒む", (_name, edit, term) => {
    const config = edit(syntheticMainnetRuntimeConfig());
    // 合成: 写しを作る時に、継承と混ざる名前の欄を拒む（写して消したり、継承に化けさせたりしない）。
    const composing = caught(() => composeMainnet(config, BUNDLE, { evmSigning: createRealEvmCapability(generatePrivateKey()).capability(NET) }, ROUTER_ENV));
    expect(composing.message).toBe("router config invalid: mainnet shape: the config holds a value that cannot be copied");
    // 照らし合わせ（欄ちょうどの検査）も、同じ欄を単独で拒む。
    expect(caught(() => assertMainnetConfigMatchesConstants(config, BUNDLE, KNOWN_NETWORKS)).message).toBe(`router config invalid: mainnet shape: the config does not match the deployment constants (${term})`);
  });

  test.each([
    ["__proto__", (fee: Json) => Object.defineProperty(fee, "__proto__", { value: { x: 1 }, enumerable: true, writable: true, configurable: true })],
    ["constructor", (fee: Json) => Object.defineProperty(fee, "constructor", { value: { x: 1 }, enumerable: true, writable: true, configurable: true })],
  ])("設定の読み取りも拒む: fee の %s", (_name, add) => {
    expect(caught(() => loadWith((d) => void add(d.router.handover.profiles[0].fee))).message).toMatch(/mainnet shape: handover\.profiles\[0\]\.fee must equal the approved fee rule$/);
  });
});

/** 手数料の決まりだけを差し替えた構成（`router.profile` と `handover.profiles[0]` は同じ object のまま）。 */
function withFee(base: MainnetRuntimeConfig, fee: unknown): MainnetRuntimeConfig {
  const profile = { ...base.router.profile, fee } as typeof base.router.profile;
  return { ...base, router: { ...base.router, profile, handover: { ...base.router.handover, profiles: [profile] } } };
}
/** 予算だけを差し替えた構成。 */
function withBudget(base: MainnetRuntimeConfig, budget: unknown): MainnetRuntimeConfig {
  return { ...base, router: { ...base.router, handover: { ...base.router.handover, budget: budget as BudgetLimits } } };
}

// ───────────────────────── 配備の合成を通った予約（`main.ts` の配線。レビュー R-f8 の 1 回目の should-fix）

/**
 * 配備の合成（`openMainnetRouter`）で開いた Router で、注文 `n` を開いて買う（受信の facilitator と chain は試験の偽物）。`duringStartup` は、合成が
 * 済んだ直後（`openMainnetRouter` を呼んだ後、起動の非同期の処理が終わる前）に呼ぶ。閉じた後の journal の行と、注文の結果を返す。
 */
async function buyThroughComposed(files: { config: MainnetRuntimeConfig }, config: MainnetRuntimeConfig, n: number, duringStartup: () => void = () => {}) {
  const world = newWorld();
  const facilitator = new ProfileFacilitator(world);
  inbound.fake = facilitator;
  try {
    const e = config.inboundEvidence;
    const reader = new EvmEvidenceReader({ config: (({ rpcUrlEnv: _unused, ...rest }) => rest)(e), shape: SHAPE, transport: world.stub.transport(), now: () => world.clocks.mono, wallClockMs: () => Number(world.chain.head().timestamp) * 1000 });
    const opening = openMainnetRouter(config, BUNDLE, { evmSigning: world.kit.capability, mainnetEvidence: { reader, monotonicNow: () => world.clocks.mono, sleep: async (ms: number) => advance(world, ms) } }, ROUTER_ENV, () => {});
    duringStartup();
    const router = await opening;
    let created: Awaited<ReturnType<typeof router.handoverCore.open>>;
    let bought: Awaited<ReturnType<typeof router.handoverCore.purchase>> | undefined;
    try {
      created = await router.handoverCore.open(orderInput(n));
      if (created.kind === "created") {
        bought = await router.handoverCore.purchase({ ...orderInput(n), presented: presentedFor((created as HandoverOrderCreated).offer, world.clocks.wall, { from: fromOf(n), nonce: nonceOf(n) }) });
      }
    } finally {
      await router.close();
    }
    const journal = await ws.open(files.config);
    return { created, bought, settleCalls: facilitator.settleCalls, records: journal.records };
  } finally {
    inbound.fake = undefined;
  }
}

describe("配備の合成（`openMainnetRouter`）を通った予約", () => {
  test("合成した Router の購入は、予算の予約の行を書く（合成が store に上限を置いている）", async () => {
    const files = await ws.fresh();
    await files.journal.close();
    const { created, bought, settleCalls, records } = await buyThroughComposed(files, files.config, 1);
    expect(created.kind).toBe("created");
    expect(bought?.kind).toBe("issued");
    const paymentId = (created as HandoverOrderCreated).paymentId;
    const reservations = records.filter((record) => record.paymentId === paymentId && record.event === HANDOVER_BUDGET_RESERVED_EVENT);
    expect(reservations.map((record) => record.patch)).toEqual([{ reservation: { legs: [{ network: NET, asset: MAINNET_USDC, amount: "103000" }, { network: NET, asset: MAINNET_USDC, amount: "100000" }] } }]);
    expect(settleCalls).toBe(1);
  }, 60_000);
});

// ───────────────────────── 合成の後に呼ぶ側の構成が変わっても、上限は合成の時の 1 つの写し（レビュー R-f8 の 2 回目の must-fix）

/** 書き換えられる構成（試験が、上限と手数料の欄を後から書き換える。プロファイルは `router.profile` と同じ object のまま）。 */
function mutableConfigOf(config: MainnetRuntimeConfig) {
  const handover = config.router.handover;
  // `router.profile` は `handover.profiles[0]` と同じ object（合成が確かめる）。
  const source = config.router.profile;
  const profile = { ...source, fee: { ...source.fee } } as typeof source & { fee: { flat: string; bps: number; min: string } };
  const bucket = { ...handover.budget.buckets[0]! };
  const budget = { ...handover.budget, buckets: [bucket] };
  const mutable: MainnetRuntimeConfig = { ...config, router: { ...config.router, profile, handover: { ...handover, profiles: [profile], budget } } };
  return {
    config: mutable,
    /** 件数と通算を 201 件分に広げる（計算の式と辻褄は合う: 201 × 203,000）。 */
    widen: () => {
      budget.maxPurchases = 201;
      bucket.maxTotal = "40803000";
    },
    /** 手数料を 3,001 にする（1 件 203,001、通算 200 × 203,001。式と辻褄は合う）。 */
    raiseFee: () => {
      profile.fee.flat = "3001";
      bucket.maxPerPurchase = "203001";
      bucket.maxTotal = "40600200";
    },
  };
}

describe("合成の後の構成の書き換え（起動の途中）", () => {
  test("201 件の予約の行がある journal: 起動の途中で件数と通算を 201 件分に書き換えても、起動しない（1 バイトも書かない）", async () => {
    const files = await ws.fresh();
    const store = await liveStore(files.journal, approvedFor(1000));
    for (let n = 1; n <= 201; n += 1) await appendAll(store, [...reservedRows(n), closedRow(n)]);
    await files.journal.close();
    const before = bytesOf(files.config);
    const live = mutableConfigOf(files.config);
    const opening = openMainnetRouter(live.config, BUNDLE, { evmSigning: createRealEvmCapability(generatePrivateKey()).capability(NET) }, ROUTER_ENV, () => {});
    live.widen();
    const refused = await refusalOf(opening);
    expect(refused).toBeInstanceOf(MarkedBudgetRefusedError);
    expect((refused as MarkedBudgetRefusedError).reason).toBe("purchase_count_limit");
    expect(bytesOf(files.config)).toBe(before);
  }, 120_000);

  test("200 件の journal: 起動の途中で件数と通算を書き換えても、201 件目の購入は settle を呼ばずに断り、予約の行を書かない", async () => {
    const files = await ws.fresh();
    const store = await liveStore(files.journal, approvedFor(1000));
    // 2 日前の日付で書く（未決済の昇格の 1 日の上限の窓の外。期限切れで閉じた注文で、回復の対象でもない）。
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() - 2 * 24 * 60 * 60 * 1000);
      for (let n = 1; n <= 200; n += 1) await appendAll(store, [...reservedRows(n), closedRow(n)]);
    } finally {
      vi.useRealTimers();
    }
    await files.journal.close();
    const live = mutableConfigOf(files.config);
    const { created, bought, settleCalls, records } = await buyThroughComposed(files, live.config, 201, live.widen);
    expect(created.kind === "created" ? bought?.kind : created.kind).not.toBe("issued");
    expect(settleCalls).toBe(0);
    expect(purchasesIn(records)).toBe(200);
  }, 120_000);

  test("起動の途中で手数料を 3,001 に書き換えても、注文は承認の手数料（3,000）で作り、予約も 103,000 + 100,000", async () => {
    const files = await ws.fresh();
    await files.journal.close();
    const live = mutableConfigOf(files.config);
    const { created, bought, records } = await buyThroughComposed(files, live.config, 1, live.raiseFee);
    expect(created.kind).toBe("created");
    expect((created as HandoverOrderCreated).offer.amount).toBe("103000");
    expect(bought?.kind).toBe("issued");
    expect(records.filter((record) => record.event === HANDOVER_BUDGET_RESERVED_EVENT).map((record) => record.patch)).toEqual([{ reservation: { legs: [{ network: NET, asset: MAINNET_USDC, amount: "103000" }, { network: NET, asset: MAINNET_USDC, amount: "100000" }] } }]);
  }, 60_000);
});
