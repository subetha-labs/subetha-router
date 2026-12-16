/**
 * `router.handover` の設定（`docs/credential-handover-design.md` §2、タスク T-1、要件 FR-H3・SR-H2・AC-13）。
 */
import path from "node:path";
import { describe, expect, test } from "vitest";

import { ConfigError, DEFAULT_DYNAMIC_LIMITS, HANDOVER_ACCEPT_SECONDS_MAX, HANDOVER_MAX_STORED_BYTES_LIMIT, HANDOVER_MAX_STORED_CREDENTIALS_LIMIT, MAX_TIMER_DURATION_MS, handoverAuthoritativeTermsOf, handoverProfileOf, isHandoverRecipientDedicated, parseRouterConfig, validateRouterConfigAgainstTable, type HandoverConfig, type RouterConfig } from "../../src/config.js";
import { fingerprintOf } from "../../src/core/intent.js";
import { sha256File } from "../../src/private/verifier.js";
import { KNOWN_NETWORKS } from "../../src/shared/networks.js";

const FAKE = path.resolve(import.meta.dirname, "../fixtures/private/fake-delivery.mjs");
const NETWORK = "eip155:84532";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const ZUSDC = "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f";
const PATHUSD = "0x20c0000000000000000000000000000000000000";
/** ほかの口（静的 route・動的プロファイル）の受取先。 */
const RECEIVER = "0xF88b0f34B0d76a9f55cec6D015eC1dE849De6405";
/** この口に専用の受取先。 */
const HANDOVER_RECEIVER = "0x00000000000000000000000000000000000C0FFE";

type Doc = Record<string, unknown>;
/** 本番の表にある、D-6 の外の x402 受信の資産（表の検査だけなら通る）。 */
const SOLANA_USDC: Doc = { network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", asset: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", decimals: 6, payTo: "11111111111111111111111111111111" };
const ARC_USDC: Doc = { network: "eip155:5042002", asset: "0x3600000000000000000000000000000000000000", decimals: 6, payTo: HANDOVER_RECEIVER };
const ROBINHOOD_USDG: Doc = { network: "eip155:46630", asset: "0x7E955252E15c84f5768B83c41a71F9eba181802F", decimals: 6, payTo: HANDOVER_RECEIVER };
const destination = (): Doc => ({ scheme: "exact", network: NETWORK, asset: USDC, decimals: 6, tokenDomain: { name: "USDC", version: "2" } });
const usdcProfile = (patch: Doc = {}): Doc => ({ id: "ho-usdc", pay: "usdc", sourceRail: "x402", source: { network: NETWORK, asset: USDC, decimals: 6, payTo: HANDOVER_RECEIVER }, destination: destination(), maxUpstreamAmount: "10000", fee: { flat: "1000", bps: 0, min: "1000" }, ...patch });
const zusdcProfile = (patch: Doc = {}): Doc => ({ id: "ho-zusdc", pay: "zusdc", sourceRail: "subetha-exact", source: { network: NETWORK, asset: ZUSDC, decimals: 6 }, destination: destination(), maxUpstreamAmount: "10000", fee: { flat: "1000", bps: 0, min: "1000" }, ...patch });
const handover = (profiles: unknown, patch: Doc = {}): Doc => ({
  profiles,
  budget: { maxPurchases: 20, buckets: [{ network: NETWORK, asset: USDC, maxTotal: "1000000", maxPerPurchase: "20000" }] },
  limits: { maxUnsettledPromotionsPerDay: 5 },
  acceptSeconds: 120,
  issueGraceMs: 60_000,
  minCredentialLifetimeMs: 40_000,
  vaultDir: "runtime/handover-vault",
  maxStoredCredentials: 64,
  maxStoredBytes: 1_048_576,
  ...patch,
});
const dynamicProfile = (profileId: string, patch: Doc = {}): Doc => ({ profileId, sourceRail: "x402", source: { network: NETWORK, asset: USDC, decimals: 6, payTo: RECEIVER }, rail: "x402", destination: destination(), par: true, maxUpstreamAmount: "10000", fee: { flat: "1000", bps: 0, min: "1000" }, ...patch });
const dynamic = (profiles: Doc): Doc => ({ enabled: true, profiles, budget: { maxPurchases: 50, buckets: [{ network: NETWORK, asset: USDC, maxTotal: "10000000", maxPerPurchase: "20000" }] }, denyHosts: [] });

/** 静的 route 1 本だけの構成（`dynamic`・`private` 無し）に、節を足す。 */
function router(extra: Doc = {}, routePatch: Doc = {}): Doc {
  return {
    approvalTtlMs: 60_000,
    routes: { r1: { routeId: "r1", canonicalPath: "/v1/routes/r1/resource", rail: "x402", sourceRail: "x402", source: { amount: "10000", asset: USDC, decimals: 6, network: NETWORK, payTo: RECEIVER }, destination: { scheme: "exact", network: NETWORK, asset: USDC, payTo: "0x0000000000000000000000000000000000000a11" }, ...routePatch } },
    budget: { maxPurchases: 8, buckets: [{ network: NETWORK, asset: USDC, maxTotal: "1000000", maxPerPurchase: "20000" }] },
    ...extra,
  };
}
const withHandover = (profiles: unknown = [usdcProfile(), zusdcProfile()], patch: Doc = {}, extra: Doc = {}): Doc => router({ ...extra, handover: handover(profiles, patch) });
const parsed = (doc: Doc): HandoverConfig => parseRouterConfig(doc).handover!;
function rejects(doc: Doc, message: RegExp): void {
  expect(() => parseRouterConfig(doc)).toThrow(message);
  expect(() => parseRouterConfig(doc)).toThrow(ConfigError);
}

describe("無指定", () => {
  test("handover が無ければ欄そのものが無く、解析結果は節を足す前と同じ", () => {
    const base = parseRouterConfig(router());
    expect(base.handover).toBeUndefined();
    expect(Object.hasOwn(base, "handover")).toBe(false);
    expect(Object.keys(base)).toEqual(["approvalTtlMs", "routes", "budget"]);
    // 節を足しても、ほかの欄は 1 byte も変わらない。
    const { handover: _handover, ...rest } = parseRouterConfig(withHandover());
    expect(JSON.stringify(rest)).toBe(JSON.stringify(base));
    const dyn = { dynamic: dynamic({ d1: dynamicProfile("d1") }) };
    const { handover: _handover2, ...restDynamic } = parseRouterConfig(withHandover(undefined, {}, dyn));
    expect(JSON.stringify(restDynamic)).toBe(JSON.stringify(parseRouterConfig(router(dyn))));
  });
});

describe("受け入れ", () => {
  test("usdc だけ（dynamic・private 無しの単独）", () => {
    const config = parsed(withHandover([usdcProfile()]));
    expect(config.profiles).toEqual([
      { profileId: "ho-usdc", entry: "usdc", pay: "usdc", sourceRail: "x402", source: { network: NETWORK, asset: USDC, decimals: 6, payTo: HANDOVER_RECEIVER }, rail: "x402", destination: destination(), par: true, maxUpstreamAmount: "10000", fee: { flat: "1000", bps: 0, min: "1000" } },
    ]);
    expect(config).toMatchObject({ acceptSeconds: 120, issueGraceMs: 60_000, minCredentialLifetimeMs: 40_000, vaultDir: "runtime/handover-vault", maxStoredCredentials: 64, maxStoredBytes: 1_048_576 });
    expect(config.budget).toEqual({ maxPurchases: 20, buckets: [{ network: NETWORK, asset: USDC, maxTotal: "1000000", maxPerPurchase: "20000" }] });
    // 門の上限は動的の既定 + この口だけの欄。
    expect(config.limits).toEqual({ ...DEFAULT_DYNAMIC_LIMITS, maxUnsettledPromotionsPerDay: 5 });
    expect(handoverProfileOf(config, "usdc")?.profileId).toBe("ho-usdc");
    expect(handoverProfileOf(config, "zusdc")).toBeUndefined();
  });
  test("zusdc だけ（受取先を持たない）", () => {
    const config = parsed(withHandover([zusdcProfile()]));
    expect(config.profiles).toHaveLength(1);
    expect(config.profiles[0]).toMatchObject({ profileId: "ho-zusdc", pay: "zusdc", sourceRail: "subetha-exact", source: { network: NETWORK, asset: ZUSDC, decimals: 6 } });
    expect(Object.hasOwn(config.profiles[0]!.source, "payTo")).toBe(false);
  });
  test("両方。表（本番の network の表）の検査も通る", () => {
    const config = parseRouterConfig(withHandover(), { networks: KNOWN_NETWORKS });
    expect(config.handover!.profiles.map((profile) => profile.pay)).toEqual(["usdc", "zusdc"]);
    expect(config.dynamic).toBeUndefined();
    expect(config.private).toBeUndefined();
  });
  test("門の上限の上書きと、額の上限ちょうどの zusdc", () => {
    expect(parsed(withHandover(undefined, { limits: { maxUnsettledPromotionsPerDay: 1, quotesPerMinuteGlobal: 3 } })).limits).toMatchObject({ quotesPerMinuteGlobal: 3, maxUnsettledPromotionsPerDay: 1, concurrentGlobal: DEFAULT_DYNAMIC_LIMITS.concurrentGlobal });
    // 19,000 + ceil(19,000 × 526 / 10,000 = 999.4) = 20,000。
    expect(parsed(withHandover([zusdcProfile({ maxUpstreamAmount: "19000", fee: { flat: "0", bps: 526, min: "0" } })])).profiles[0]!.maxUpstreamAmount).toBe("19000");
    expect(parsed(withHandover([zusdcProfile({ maxUpstreamAmount: "19000", fee: { flat: "0", bps: 0, min: "1000" } })])).profiles[0]!.fee.min).toBe("1000");
    // usdc にはこの上限が無い。
    expect(parsed(withHandover([usdcProfile({ maxUpstreamAmount: "5000000" })])).profiles[0]!.maxUpstreamAmount).toBe("5000000");
  });
  test("ほかの口の受取先が別の network・別の資産なら、同じアドレスでも拒まない", () => {
    const other = { dynamic: dynamic({ d1: dynamicProfile("d1", { sourceRail: "mpp", source: { network: "eip155:42431", asset: PATHUSD, decimals: 6, payTo: HANDOVER_RECEIVER } }) }) };
    expect(parsed(withHandover([usdcProfile()], {}, other)).profiles).toHaveLength(1);
  });
});

describe("拒否: 節の形と数値", () => {
  test.each<[string, Doc, RegExp]>([
    ["知らない欄", { enabled: true }, /handover\.enabled is not a known field/],
    ["profiles が空", { profiles: [] }, /handover\.profiles must be a non-empty array/],
    ["profiles が配列でない", { profiles: { a: usdcProfile() } }, /handover\.profiles must be a non-empty array/],
    ["budget が無い", { budget: undefined }, /handover\.budget must be an object/],
    ["budget.maxPurchases が 0", { budget: { maxPurchases: 0, buckets: [{ network: NETWORK, asset: USDC, maxTotal: "1", maxPerPurchase: "1" }] } }, /handover\.budget\.maxPurchases must be a positive integer/],
    ["budget の区分が空", { budget: { maxPurchases: 1, buckets: [] } }, /handover\.budget\.buckets must be a non-empty array/],
    ["budget の額が不正", { budget: { maxPurchases: 1, buckets: [{ network: NETWORK, asset: USDC, maxTotal: "1.5", maxPerPurchase: "1" }] } }, /handover\.budget\.buckets\[0\]\.maxTotal must be a positive base-unit integer string/],
    ["limits が無い", { limits: undefined }, /handover\.limits must be an object/],
    ["limits.maxUnsettledPromotionsPerDay が無い", { limits: {} }, /handover\.limits\.maxUnsettledPromotionsPerDay must be a positive integer/],
    ["limits.maxUnsettledPromotionsPerDay が 0", { limits: { maxUnsettledPromotionsPerDay: 0 } }, /handover\.limits\.maxUnsettledPromotionsPerDay must be a positive integer/],
    ["limits の知らない欄", { limits: { maxUnsettledPromotionsPerDay: 1, quotesPerMinute: 1 } }, /handover\.limits\.quotesPerMinute is not a known limit/],
    ["limits の値が不正", { limits: { maxUnsettledPromotionsPerDay: 1, concurrentGlobal: 0 } }, /handover\.limits\.concurrentGlobal must be a positive integer/],
    ["acceptSeconds が無い", { acceptSeconds: undefined }, /handover\.acceptSeconds must be a positive integer/],
    ["acceptSeconds が 0", { acceptSeconds: 0 }, /handover\.acceptSeconds must be a positive integer/],
    ["acceptSeconds が小数", { acceptSeconds: 1.5 }, /handover\.acceptSeconds must be a positive integer/],
    ["acceptSeconds が上限を越える", { acceptSeconds: HANDOVER_ACCEPT_SECONDS_MAX + 1 }, /handover\.acceptSeconds must be at most 3600/],
    ["issueGraceMs が無い", { issueGraceMs: undefined }, /handover\.issueGraceMs must be a positive integer/],
    ["issueGraceMs が文字列", { issueGraceMs: "60000" }, /handover\.issueGraceMs must be a positive integer/],
    ["issueGraceMs が timer の上限を越える", { issueGraceMs: MAX_TIMER_DURATION_MS + 1 }, /handover\.issueGraceMs must be at most 2147483647 ms/],
    ["minCredentialLifetimeMs が無い", { minCredentialLifetimeMs: undefined }, /handover\.minCredentialLifetimeMs must be a positive integer/],
    ["minCredentialLifetimeMs が負", { minCredentialLifetimeMs: -1 }, /handover\.minCredentialLifetimeMs must be a positive integer/],
    ["minCredentialLifetimeMs が timer の上限を越える", { minCredentialLifetimeMs: MAX_TIMER_DURATION_MS + 1 }, /handover\.minCredentialLifetimeMs must be at most 2147483647 ms/],
    ["vaultDir が無い", { vaultDir: undefined }, /handover\.vaultDir must be a non-empty string/],
    ["vaultDir が空", { vaultDir: "" }, /handover\.vaultDir must be a non-empty string/],
    ["maxStoredCredentials が無い", { maxStoredCredentials: undefined }, /handover\.maxStoredCredentials must be a positive integer/],
    ["maxStoredCredentials が 0", { maxStoredCredentials: 0 }, /handover\.maxStoredCredentials must be a positive integer/],
    ["maxStoredCredentials が上限を越える", { maxStoredCredentials: HANDOVER_MAX_STORED_CREDENTIALS_LIMIT + 1 }, /handover\.maxStoredCredentials must be at most 100000/],
    ["maxStoredBytes が無い", { maxStoredBytes: undefined }, /handover\.maxStoredBytes must be a positive integer/],
    ["maxStoredBytes が上限を越える", { maxStoredBytes: HANDOVER_MAX_STORED_BYTES_LIMIT + 1 }, /handover\.maxStoredBytes must be at most 1073741824/],
  ])("%s", (_name, patch, message) => {
    rejects(withHandover(undefined, patch), message);
  });
  test("handover が object でない", () => {
    rejects(router({ handover: [] }), /handover must be an object when present/);
    rejects(router({ handover: null }), /handover must be an object when present/);
  });
});

describe("拒否: プロファイル", () => {
  test.each<[string, unknown[], RegExp]>([
    ["object でない", ["ho-usdc"], /handover\.profiles\[0\] must be an object/],
    ["id が無い", [usdcProfile({ id: undefined })], /handover\.profiles\[0\]\.id must be a non-empty string/],
    ["id の文字種", [usdcProfile({ id: "a/b" })], /handover\.profiles\[0\]\.id must match/],
    ["id が静的 route と重なる", [usdcProfile({ id: "r1" })], /handover\.profiles\[0\]\.id collides with a routeId/],
    ["id がこの口の中で重なる", [usdcProfile({ id: "same" }), zusdcProfile({ id: "same" })], /handover\.profiles\[1\]\.id repeats another handover profile id/],
    ["pay が知らない値", [usdcProfile({ pay: "pathusd" })], /handover\.profiles\[0\]\.pay must be "usdc" or "zusdc"/],
    ["pay: usdc が 2 つ", [usdcProfile(), usdcProfile({ id: "ho-usdc-2", source: { network: NETWORK, asset: USDC, decimals: 6, payTo: "0x00000000000000000000000000000000000C0FF0" } })], /handover\.profiles\[1\]\.pay repeats another handover profile/],
    ["pay: zusdc が 2 つ", [zusdcProfile(), zusdcProfile({ id: "ho-zusdc-2" })], /handover\.profiles\[1\]\.pay repeats another handover profile/],
    ["sourceRail が知らない値（動的の mpp）", [usdcProfile({ sourceRail: "mpp" })], /handover\.profiles\[0\]\.sourceRail must be "x402" or "subetha-exact"/],
    ["sourceRail が subetha（burn-sale）", [zusdcProfile({ sourceRail: "subetha" })], /handover\.profiles\[0\]\.sourceRail must be "x402" or "subetha-exact"/],
    ["usdc なのに subetha-exact", [usdcProfile({ sourceRail: "subetha-exact" })], /sourceRail must be "x402" when pay is "usdc"/],
    ["zusdc なのに x402", [zusdcProfile({ sourceRail: "x402" })], /sourceRail must be "subetha-exact" when pay is "zusdc"/],
    ["usdc に受取先が無い", [usdcProfile({ source: { network: NETWORK, asset: USDC, decimals: 6 } })], /handover\.profiles\[0\]\.source\.payTo must be a non-empty string/],
    ["usdc の受取先の形", [usdcProfile({ source: { network: NETWORK, asset: USDC, decimals: 6, payTo: "0x1234" } })], /handover\.profiles\[0\]\.source\.payTo must be a well-formed address/],
    ["zusdc に受取先がある", [zusdcProfile({ source: { network: NETWORK, asset: ZUSDC, decimals: 6, payTo: HANDOVER_RECEIVER } })], /source\.payTo must be absent when pay is "zusdc"/],
    // M-T1: `rail: "mpp"` は設定で書ける（検査は `handover-mpp-config.test.ts`）。entry を省いた mpp と、知らない rail は拒む。
    ["rail が mpp で entry が無い", [usdcProfile({ rail: "mpp" })], /handover\.profiles\[0\]\.entry is required when rail is "mpp"/],
    ["rail が知らない値", [usdcProfile({ rail: "solana" })], /handover\.profiles\[0\]\.rail must be "x402" or "mpp" when present/],
    ["destination が MPP の形（Tempo）", [usdcProfile({ destination: { scheme: "tempo/charge", network: "eip155:42431", asset: PATHUSD, decimals: 6, feeAsset: PATHUSD, maxFee: "5000" } })], /destination\.feeAsset is not allowed \(a handover profile pays x402, not mpp\)/],
    ["destination の scheme が exact でない", [usdcProfile({ destination: { ...destination(), scheme: "tempo/charge" } })], /destination\.scheme must be "exact"/],
    ["destination が SVM", [usdcProfile({ destination: { scheme: "exact", network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", asset: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", decimals: 6 } })], /destination\.network must be an EVM network/],
    ["destination に tokenDomain が無い", [usdcProfile({ destination: { scheme: "exact", network: NETWORK, asset: USDC, decimals: 6 } })], /handover\.profiles\[0\]\.destination\.tokenDomain must be an object/],
    ["destination に tokenProgram", [usdcProfile({ destination: { ...destination(), tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" } })], /destination\.tokenProgram is only for an svm destination/],
    ["桁が違う（1:1 でない）", [usdcProfile({ destination: { ...destination(), decimals: 18 } })], /source\.decimals must equal destination\.decimals/],
    ["maxUpstreamAmount が 0", [usdcProfile({ maxUpstreamAmount: "0" })], /handover\.profiles\[0\]\.maxUpstreamAmount must be a positive base-unit integer string/],
    ["maxUpstreamAmount が無い", [usdcProfile({ maxUpstreamAmount: undefined })], /handover\.profiles\[0\]\.maxUpstreamAmount must be a non-empty string/],
    ["fee が無い", [usdcProfile({ fee: undefined })], /handover\.profiles\[0\]\.fee must be an object/],
    ["fee.bps が範囲外", [usdcProfile({ fee: { flat: "0", bps: 10_001, min: "0" } })], /handover\.profiles\[0\]\.fee\.bps must be an integer in 0\.\.10000/],
    ["fee.min が不正", [usdcProfile({ fee: { flat: "0", bps: 0, min: "-1" } })], /handover\.profiles\[0\]\.fee\.min must be a non-negative base-unit integer string/],
    ["zusdc: 上流の上限だけで額の上限を越える", [zusdcProfile({ maxUpstreamAmount: "20001", fee: { flat: "0", bps: 0, min: "0" } })], /maxUpstreamAmount plus the maximum fee must not be above 20000 when pay is "zusdc"/],
    ["zusdc: 上流の上限 + 最低の手数料が額の上限を越える", [zusdcProfile({ maxUpstreamAmount: "19001", fee: { flat: "0", bps: 0, min: "1000" } })], /maxUpstreamAmount plus the maximum fee must not be above 20000/],
    ["zusdc: 上流の上限 + 比例の手数料（切り上げ）が額の上限を越える", [zusdcProfile({ maxUpstreamAmount: "19000", fee: { flat: "0", bps: 527, min: "0" } })], /maxUpstreamAmount plus the maximum fee must not be above 20000/],
    ["zusdc: 上流の上限 + 固定の手数料が額の上限を越える", [usdcProfile(), zusdcProfile({ maxUpstreamAmount: "19500", fee: { flat: "501", bps: 0, min: "0" } })], /handover\.profiles\[1\]: maxUpstreamAmount plus the maximum fee/],
  ])("%s", (_name, profiles, message) => {
    rejects(withHandover(profiles), message);
  });
  test("id が動的プロファイル・秘匿のプロファイルと重なる", () => {
    const dyn = dynamic({ "ho-usdc": dynamicProfile("ho-usdc") });
    rejects(withHandover([usdcProfile()], {}, { dynamic: dyn }), /handover\.profiles\[0\]\.id collides with a dynamic profileId/);
    const priv = { deliveryBin: FAKE, deliveryBinSha256: sha256File(FAKE), srsPath: FAKE, srsSha256: sha256File(FAKE), profiles: ["ho-zusdc"] };
    rejects(withHandover([usdcProfile(), zusdcProfile()], {}, { dynamic: dynamic({ "ho-zusdc": dynamicProfile("ho-zusdc") }), private: priv }), /handover\.profiles\[1\]\.id collides with a dynamic profileId/);
  });
});

describe("拒否: 表の検査（1:1 の組は動的と同じ表）", () => {
  const table = (profiles: unknown[], message: RegExp): void => {
    expect(() => parseRouterConfig(withHandover(profiles), { networks: KNOWN_NETWORKS })).toThrow(message);
    expect(() => validateRouterConfigAgainstTable(parseRouterConfig(withHandover(profiles)), KNOWN_NETWORKS)).toThrow(ConfigError);
  };
  /** 解析を通った構成の受信側だけを差し替える（解析は D-6 の 2 つしか通さないので、表の検査そのものはこう試す）。 */
  const patched = (pay: "usdc" | "zusdc", source: Doc): RouterConfig => {
    const config = parseRouterConfig(withHandover([pay === "usdc" ? usdcProfile() : zusdcProfile()]));
    const profile = config.handover!.profiles[0]!;
    return { ...config, handover: { ...config.handover!, profiles: [{ ...profile, source: source as unknown as typeof profile.source }] } };
  };
  const tableOnly = (pay: "usdc" | "zusdc", source: Doc, message: RegExp): void => {
    expect(() => validateRouterConfigAgainstTable(patched(pay, source), KNOWN_NETWORKS)).toThrow(message);
    expect(() => validateRouterConfigAgainstTable(patched(pay, source), KNOWN_NETWORKS)).toThrow(ConfigError);
  };
  test("受信: usdc の資産が x402 で受けられない（zUSDC は subetha-exact だけ）", () => {
    tableOnly("usdc", { network: NETWORK, asset: ZUSDC, decimals: 6, payTo: HANDOVER_RECEIVER }, /handover\.profiles\[0\]\.source: inbound rail "x402" is not allowed for this asset/);
  });
  test("受信: zusdc の資産が subetha-exact で受けられない（USDC）", () => {
    tableOnly("zusdc", { network: NETWORK, asset: USDC, decimals: 6 }, /handover\.profiles\[0\]\.source: inbound rail "subetha-exact" is not allowed on this network/);
  });
  test("受信: 表に無い資産・network、桁の違い", () => {
    tableOnly("usdc", { network: NETWORK, asset: "0x0000000000000000000000000000000000005ce7", decimals: 6, payTo: HANDOVER_RECEIVER }, /handover\.profiles\[0\]\.source\.asset is not a known asset/);
    tableOnly("usdc", { network: "eip155:999999", asset: USDC, decimals: 6, payTo: HANDOVER_RECEIVER }, /handover\.profiles\[0\]\.source\.network is not a known network/);
    tableOnly("usdc", { network: NETWORK, asset: USDC, decimals: 8, payTo: HANDOVER_RECEIVER }, /handover\.profiles\[0\]\.source\.decimals does not match the known asset/);
  });
  test("表だけでは D-6 の外の受信（Solana・Arc の USDC、Robinhood の USDG）を拒めない", () => {
    for (const source of [SOLANA_USDC, ARC_USDC, ROBINHOOD_USDG]) {
      expect(() => validateRouterConfigAgainstTable(patched("usdc", source), KNOWN_NETWORKS)).not.toThrow();
    }
  });
  test("送信: zUSDC へは払えない、Tempo（x402 送信の無い network）、domain の違い", () => {
    table([usdcProfile({ destination: { ...destination(), asset: ZUSDC } })], /handover\.profiles\[0\]\.destination: outbound rail "x402" is not allowed for this asset/);
    table([usdcProfile({ destination: { ...destination(), network: "eip155:42431", asset: PATHUSD } })], /handover\.profiles\[0\]\.destination: outbound rail "x402" is not allowed on this network/);
    table([usdcProfile({ destination: { ...destination(), tokenDomain: { name: "USD Coin", version: "2" } } })], /handover\.profiles\[0\]\.destination\.tokenDomain does not match the known asset/);
  });
});

describe("拒否: 買い手が払う資産は Base Sepolia の USDC と zUSDC だけ（要件 D-6）", () => {
  /** 表の引数が無くても、あっても（本番の表）拒む。 */
  const refuses = (profiles: unknown[], message: RegExp): void => {
    rejects(withHandover(profiles), message);
    expect(() => parseRouterConfig(withHandover(profiles), { networks: KNOWN_NETWORKS })).toThrow(message);
  };
  const usdcNetwork = /handover\.profiles\[0\]\.source\.network must be "eip155:84532" when pay is "usdc" \(a handover profile is paid with Base Sepolia USDC\)/;
  test.each<[string, Doc]>([
    ["Solana devnet の USDC", SOLANA_USDC],
    ["Arc testnet の USDC", ARC_USDC],
    ["Robinhood の USDG", ROBINHOOD_USDG],
    ["Base mainnet の USDC", { network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, payTo: HANDOVER_RECEIVER }],
  ])("usdc: %s（表にある x402 受信の資産）は network で拒む", (_name, source) => {
    refuses([usdcProfile({ source })], usdcNetwork);
  });
  test("usdc: Base Sepolia の zUSDC・表に無い資産は資産で拒む", () => {
    refuses([usdcProfile({ source: { network: NETWORK, asset: ZUSDC, decimals: 6, payTo: HANDOVER_RECEIVER } })], /handover\.profiles\[0\]\.source\.asset must be the Base Sepolia USDC when pay is "usdc"/);
    refuses([usdcProfile({ source: { network: NETWORK, asset: "0x0000000000000000000000000000000000005ce7", decimals: 6, payTo: HANDOVER_RECEIVER } })], /handover\.profiles\[0\]\.source\.asset must be the Base Sepolia USDC when pay is "usdc"/);
  });
  test("zusdc: Base Sepolia の USDC は資産で、Sepolia の同じアドレスの zUSDC は network で拒む", () => {
    refuses([zusdcProfile({ source: { network: NETWORK, asset: USDC, decimals: 6 } })], /handover\.profiles\[0\]\.source\.asset must be the Base Sepolia zUSDC when pay is "zusdc"/);
    refuses([zusdcProfile({ source: { network: "eip155:11155111", asset: ZUSDC, decimals: 6 } })], /handover\.profiles\[0\]\.source\.network must be "eip155:84532" when pay is "zusdc" \(a handover profile is paid with Base Sepolia zUSDC\)/);
    refuses([usdcProfile(), zusdcProfile({ source: { network: NETWORK, asset: USDC, decimals: 6 } })], /handover\.profiles\[1\]\.source\.asset must be the Base Sepolia zUSDC/);
  });
  test("桁が表と違う", () => {
    refuses([usdcProfile({ source: { network: NETWORK, asset: USDC, decimals: 8, payTo: HANDOVER_RECEIVER }, destination: { ...destination(), decimals: 8 } })], /handover\.profiles\[0\]\.source\.decimals must be 6 when pay is "usdc"/);
    refuses([zusdcProfile({ source: { network: NETWORK, asset: ZUSDC, decimals: 18 }, destination: { ...destination(), decimals: 18 } })], /handover\.profiles\[0\]\.source\.decimals must be 6 when pay is "zusdc"/);
  });
  test("資産の大文字小文字は問わない（表の比較と同じ）", () => {
    const config = parseRouterConfig(withHandover([usdcProfile({ source: { network: NETWORK, asset: USDC.toLowerCase(), decimals: 6, payTo: HANDOVER_RECEIVER } }), zusdcProfile({ source: { network: NETWORK, asset: ZUSDC.toLowerCase(), decimals: 6 } })]), { networks: KNOWN_NETWORKS });
    expect(config.handover!.profiles.map((profile) => profile.source.asset)).toEqual([USDC.toLowerCase(), ZUSDC.toLowerCase()]);
  });
});

describe("USDC の受取先はこの口に専用", () => {
  const message = /handover\.profiles\[0\]\.source\.payTo must be dedicated to handover/;
  const shared = (payTo = RECEIVER): Doc => usdcProfile({ source: { network: NETWORK, asset: USDC, decimals: 6, payTo } });
  test("静的 route の受取先と同じ", () => {
    rejects(withHandover([shared()]), message);
  });
  test("大文字小文字が違っても同じ", () => {
    rejects(withHandover([shared(RECEIVER.toLowerCase())]), message);
    rejects(withHandover([usdcProfile()], {}, { dynamic: dynamic({ d1: dynamicProfile("d1", { source: { network: NETWORK, asset: USDC.toLowerCase(), decimals: 6, payTo: HANDOVER_RECEIVER.toLowerCase() } }) }) }), message);
  });
  test("動的プロファイルの受取先と同じ", () => {
    const other = "0x00000000000000000000000000000000000d1d1d";
    const dyn = { dynamic: dynamic({ d1: dynamicProfile("d1", { source: { network: NETWORK, asset: USDC, decimals: 6, payTo: other } }) }) };
    rejects(withHandover([shared(other)], {}, dyn), message);
    expect(parsed(withHandover([usdcProfile()], {}, dyn)).profiles).toHaveLength(1);
  });
  test("秘匿のプロファイルの受取先と同じ", () => {
    const other = "0x000000000000000000000000000000000000beef";
    const extra = {
      dynamic: dynamic({ "priv-x402": dynamicProfile("priv-x402", { source: { network: NETWORK, asset: USDC, decimals: 6, payTo: other } }) }),
      private: { deliveryBin: FAKE, deliveryBinSha256: sha256File(FAKE), srsPath: FAKE, srsSha256: sha256File(FAKE), profiles: ["priv-x402"] },
    };
    expect(parseRouterConfig(withHandover([usdcProfile()], {}, extra)).private?.profiles).toEqual(["priv-x402"]);
    rejects(withHandover([shared(other)], {}, extra), message);
  });
  test("純粋な helper（合成の時に送信鍵のアドレス・journal の履歴にも使う）", () => {
    expect(isHandoverRecipientDedicated(HANDOVER_RECEIVER, [])).toBe(true);
    expect(isHandoverRecipientDedicated(HANDOVER_RECEIVER, [RECEIVER, undefined])).toBe(true);
    expect(isHandoverRecipientDedicated(HANDOVER_RECEIVER, [RECEIVER, HANDOVER_RECEIVER])).toBe(false);
    expect(isHandoverRecipientDedicated(HANDOVER_RECEIVER.toUpperCase().replace("0X", "0x"), [HANDOVER_RECEIVER.toLowerCase()])).toBe(false);
  });
});

describe("指紋（handoverAuthoritativeTermsOf）", () => {
  const fingerprints = (doc: Doc): string[] => {
    const config = parsed(doc);
    return config.profiles.map((profile) => fingerprintOf(handoverAuthoritativeTermsOf(profile, config)));
  };
  const baseline = fingerprints(withHandover());
  test("entry を省いた x402 のプロファイルは今と同じ（entry = pay、今の入口で引け、指紋も同じ。tempo の欄は無い）", () => {
    const config = parsed(withHandover());
    expect(config.profiles.map((profile) => profile.entry)).toEqual(["usdc", "zusdc"]);
    expect(handoverProfileOf(config, "usdc")?.profileId).toBe("ho-usdc");
    expect(handoverProfileOf(config, "zusdc")?.profileId).toBe("ho-zusdc");
    expect(Object.hasOwn(config, "tempo")).toBe(false);
    // 明示の entry = pay と、省いたものは同じ解析結果・同じ指紋。
    const explicit = parsed(withHandover([usdcProfile({ entry: "usdc" }), zusdcProfile({ entry: "zusdc" })]));
    expect(explicit).toEqual(config);
    expect(fingerprints(withHandover([usdcProfile({ entry: "usdc" }), zusdcProfile({ entry: "zusdc" })]))).toEqual(baseline);
    // 別の entry を付けても x402 の指紋は変わらない（指紋に entry は入らない）。今の入口（pay）では引けなくなる。
    const renamed = withHandover([usdcProfile({ entry: "usdc-x402" }), zusdcProfile()]);
    expect(fingerprints(renamed)).toEqual(baseline);
    expect(handoverProfileOf(parsed(renamed), "usdc")).toBeUndefined();
  });
  test("x402 の指紋は基点の値のまま（M-T0 で控えた絶対値。entry を足した後も 1 バイトも変わらない）", () => {
    expect(fingerprints(withHandover())).toEqual(["sha256:ab50c6fd037e4833f5765d8f9655df815c27426b61d4c3bb2d672cb924557c42", "sha256:f294aa5870e00c7280f912a39746c43c41587793c2d07042a3bf19e11b57049f"]);
  });
  test("プロファイルの全体 + 3 つの期限（鍵の順は固定）", () => {
    const config = parsed(withHandover());
    const terms = handoverAuthoritativeTermsOf(config.profiles[0]!, config) as Record<string, unknown>;
    expect(Object.keys(terms)).toEqual(["handover", "profileId", "pay", "sourceRail", "source", "rail", "destination", "par", "maxUpstreamAmount", "fee", "acceptSeconds", "issueGraceMs", "minCredentialLifetimeMs"]);
    // `entry` はプロファイルにあるが、x402 の指紋には入れない（M-T1。今の指紋を変えない）。
    const { entry: _usdcEntry, ...usdcWithoutEntry } = config.profiles[0]!;
    expect(terms).toEqual({ handover: true, ...usdcWithoutEntry, acceptSeconds: 120, issueGraceMs: 60_000, minCredentialLifetimeMs: 40_000 });
    const zusdc = handoverAuthoritativeTermsOf(config.profiles[1]!, config) as { source: Record<string, unknown> };
    const { entry: _zusdcEntry, ...zusdcWithoutEntry } = config.profiles[1]!;
    expect(JSON.parse(JSON.stringify(zusdc))).toEqual({ handover: true, ...zusdcWithoutEntry, acceptSeconds: 120, issueGraceMs: 60_000, minCredentialLifetimeMs: 40_000 });
    expect(baseline[0]).not.toBe(baseline[1]);
    expect(fingerprints(withHandover())).toEqual(baseline);
  });
  test.each<[string, Doc]>([
    ["acceptSeconds", withHandover(undefined, { acceptSeconds: 121 })],
    ["issueGraceMs", withHandover(undefined, { issueGraceMs: 60_001 })],
    ["minCredentialLifetimeMs", withHandover(undefined, { minCredentialLifetimeMs: 40_001 })],
  ])("期限 %s が変われば、どのプロファイルの指紋も変わる", (_name, doc) => {
    const changed = fingerprints(doc);
    expect(changed[0]).not.toBe(baseline[0]);
    expect(changed[1]).not.toBe(baseline[1]);
  });
  test.each<[string, Doc]>([
    ["id", { id: "ho-usdc-b" }],
    ["受取先", { source: { network: NETWORK, asset: USDC, decimals: 6, payTo: "0x00000000000000000000000000000000000C0FF0" } }],
    // testnet の設定で書ける別の network（表で mainnet の 8453 は mixed networks として拒まれる）。
    ["送信の network", { destination: { ...destination(), network: "eip155:11155111" } }],
    ["送信の資産", { destination: { ...destination(), asset: "0x0000000000000000000000000000000000005ce7" } }],
    ["domain の name", { destination: { ...destination(), tokenDomain: { name: "USD Coin", version: "2" } } }],
    ["domain の version", { destination: { ...destination(), tokenDomain: { name: "USDC", version: "3" } } }],
    ["maxUpstreamAmount", { maxUpstreamAmount: "10001" }],
    ["fee.flat", { fee: { flat: "1001", bps: 0, min: "1000" } }],
    ["fee.bps", { fee: { flat: "1000", bps: 1, min: "1000" } }],
    ["fee.min", { fee: { flat: "1000", bps: 0, min: "1001" } }],
  ])("プロファイルの %s が変われば、そのプロファイルの指紋だけが変わる", (_name, patch) => {
    const changed = fingerprints(withHandover([usdcProfile(patch), zusdcProfile()]));
    expect(changed[0]).not.toBe(baseline[0]);
    expect(changed[1]).toBe(baseline[1]);
  });
  // 受信の network・資産・桁は解析が D-6 の値に固定するので、解析済みのプロファイルを直接差し替えて指紋に入っていることを見る。
  test.each<[string, Doc]>([
    ["network", { network: "eip155:8453" }],
    ["資産", { asset: "0x0000000000000000000000000000000000005ce7" }],
    ["桁", { decimals: 8 }],
  ])("受信の %s が違えば指紋が違う", (_name, patch) => {
    const config = parsed(withHandover());
    const usdc = config.profiles[0]!;
    expect(fingerprintOf(handoverAuthoritativeTermsOf(usdc, config))).toBe(baseline[0]);
    expect(fingerprintOf(handoverAuthoritativeTermsOf({ ...usdc, source: { ...usdc.source, ...patch } }, config))).not.toBe(baseline[0]);
  });
  test("pay と受信レールが違えば、ほかが同じでも指紋が違う", () => {
    const config = parsed(withHandover());
    const usdc = config.profiles[0]!;
    const base = fingerprintOf(handoverAuthoritativeTermsOf(usdc, config));
    expect(fingerprintOf(handoverAuthoritativeTermsOf({ ...usdc, pay: "zusdc" }, config))).not.toBe(base);
    expect(fingerprintOf(handoverAuthoritativeTermsOf({ ...usdc, sourceRail: "subetha-exact" }, config))).not.toBe(base);
  });
  test.each<[string, Doc]>([
    ["vaultDir", { vaultDir: "/var/lib/other-vault" }],
    ["maxStoredCredentials", { maxStoredCredentials: 65 }],
    ["maxStoredBytes", { maxStoredBytes: 2_097_152 }],
    ["budget", { budget: { maxPurchases: 21, buckets: [{ network: NETWORK, asset: USDC, maxTotal: "2000000", maxPerPurchase: "30000" }] } }],
    ["limits", { limits: { maxUnsettledPromotionsPerDay: 9, quotesPerMinuteGlobal: 1 } }],
  ])("支払いの条件でない欄（%s）が変わっても指紋は変わらない", (_name, patch) => {
    expect(fingerprints(withHandover(undefined, patch))).toEqual(baseline);
  });
});
