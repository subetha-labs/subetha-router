/**
 * 上流が MPP（Tempo Moderato）の受け渡しのプロファイルの設定（`docs/handover-mpp-upstream-design.md` §1b・§2、タスク M-T1）。
 * `entry`、`rail: "mpp"` の検査、`handover.tempo` の 5 欄と範囲、Moderato だけ（mainnet の拒否）、`feeAsset = destination.asset`、
 * 同じ (pay, sourceRail, rail) は 1 つまで、指紋、合成（`src/main.ts`）がまだ断ること。
 */
import { describe, expect, test } from "vitest";

import {
  ConfigError,
  DYNAMIC_FEE_MARGIN_DEFAULT_BPS,
  HANDOVER_TEMPO_DEFAULTS,
  handoverAuthoritativeTermsOf,
  handoverProfileByEntryOf,
  handoverProfileOf,
  parseRouterConfig,
  type HandoverConfig,
  type HandoverMppProfile,
} from "../../src/config.js";
import { fingerprintOf } from "../../src/core/intent.js";
import { assertHandoverProfilesSupported, composeHandover } from "../../src/main.js";
import { KNOWN_NETWORKS } from "../../src/shared/networks.js";

const NETWORK = "eip155:84532";
const MODERATO = "eip155:42431";
const TEMPO_MAINNET = "eip155:4217";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const ZUSDC = "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f";
const PATHUSD = "0x20c0000000000000000000000000000000000000";
const RECEIVER = "0xF88b0f34B0d76a9f55cec6D015eC1dE849De6405";
const HANDOVER_RECEIVER = "0x00000000000000000000000000000000000C0FFE";
/** `tests/unit/handover-config.test.ts` の基点の x402 の指紋（M-T0。`withHandover()` の usdc のプロファイル）。 */
const X402_USDC_BASELINE = "sha256:ab50c6fd037e4833f5765d8f9655df815c27426b61d4c3bb2d672cb924557c42";

type Doc = Record<string, unknown>;
const x402Destination = (): Doc => ({ scheme: "exact", network: NETWORK, asset: USDC, decimals: 6, tokenDomain: { name: "USDC", version: "2" } });
const mppDestination = (patch: Doc = {}): Doc => ({ scheme: "tempo/charge", network: MODERATO, asset: PATHUSD, decimals: 6, feeAsset: PATHUSD, maxFee: "5000", ...patch });
const FEE = { flat: "1000", bps: 0, min: "1000" };
const usdcX402 = (patch: Doc = {}): Doc => ({ id: "ho-usdc", pay: "usdc", sourceRail: "x402", source: { network: NETWORK, asset: USDC, decimals: 6, payTo: HANDOVER_RECEIVER }, destination: x402Destination(), maxUpstreamAmount: "10000", fee: FEE, ...patch });
const zusdcX402 = (patch: Doc = {}): Doc => ({ id: "ho-zusdc", pay: "zusdc", sourceRail: "subetha-exact", source: { network: NETWORK, asset: ZUSDC, decimals: 6 }, destination: x402Destination(), maxUpstreamAmount: "10000", fee: FEE, ...patch });
const usdcMpp = (patch: Doc = {}): Doc => ({ id: "ho-usdc-mpp", entry: "usdc-mpp", pay: "usdc", sourceRail: "x402", rail: "mpp", source: { network: NETWORK, asset: USDC, decimals: 6, payTo: HANDOVER_RECEIVER }, destination: mppDestination(), maxUpstreamAmount: "10000", fee: FEE, ...patch });
const zusdcMpp = (patch: Doc = {}): Doc => ({ id: "ho-zusdc-mpp", entry: "zusdc-mpp", pay: "zusdc", sourceRail: "subetha-exact", rail: "mpp", source: { network: NETWORK, asset: ZUSDC, decimals: 6 }, destination: mppDestination(), maxUpstreamAmount: "10000", fee: FEE, ...patch });

function router(handover: Doc): Doc {
  return {
    approvalTtlMs: 60_000,
    routes: { r1: { routeId: "r1", canonicalPath: "/v1/routes/r1/resource", rail: "x402", sourceRail: "x402", source: { amount: "10000", asset: USDC, decimals: 6, network: NETWORK, payTo: RECEIVER }, destination: { scheme: "exact", network: NETWORK, asset: USDC, payTo: "0x0000000000000000000000000000000000000a11" } } },
    budget: { maxPurchases: 8, buckets: [{ network: NETWORK, asset: USDC, maxTotal: "1000000", maxPerPurchase: "20000" }] },
    handover,
  };
}
const handover = (profiles: unknown[], patch: Doc = {}): Doc => ({
  profiles,
  budget: { maxPurchases: 20, buckets: [{ network: NETWORK, asset: USDC, maxTotal: "1000000", maxPerPurchase: "20000" }, { network: MODERATO, asset: PATHUSD, maxTotal: "1000000", maxPerPurchase: "20000" }] },
  limits: { maxUnsettledPromotionsPerDay: 5 },
  acceptSeconds: 120,
  issueGraceMs: 60_000,
  minCredentialLifetimeMs: 40_000,
  vaultDir: "runtime/handover-vault",
  maxStoredCredentials: 64,
  maxStoredBytes: 1_048_576,
  ...patch,
});
/** MPP のプロファイルを含む設定（既定は `tempo: {}` = 既定値だけ）。 */
const withMpp = (profiles: unknown[] = [usdcX402(), zusdcX402(), usdcMpp(), zusdcMpp()], patch: Doc = { tempo: {} }): Doc => router(handover(profiles, patch));
const parsed = (doc: Doc): HandoverConfig => parseRouterConfig(doc).handover!;
function rejects(doc: Doc, message: RegExp): void {
  expect(() => parseRouterConfig(doc)).toThrow(message);
  expect(() => parseRouterConfig(doc)).toThrow(ConfigError);
}

describe("受け入れ", () => {
  test("MPP のプロファイルが既定を埋めて解析され、本番の表の検査も通る", () => {
    const config = parseRouterConfig(withMpp(), { networks: KNOWN_NETWORKS }).handover!;
    expect(config.tempo).toEqual({ credentialLifetimeSeconds: 240, minCredentialLifetimeMs: 120_000, blockSkewToleranceSeconds: 30, validityMarginSeconds: 15, maxCredentialBytes: 6144 });
    expect(config.tempo).toEqual(HANDOVER_TEMPO_DEFAULTS);
    const mpp = config.profiles[2]!;
    expect(mpp).toEqual({
      profileId: "ho-usdc-mpp",
      entry: "usdc-mpp",
      pay: "usdc",
      sourceRail: "x402",
      source: { network: NETWORK, asset: USDC, decimals: 6, payTo: HANDOVER_RECEIVER },
      rail: "mpp",
      destination: { scheme: "tempo/charge", network: MODERATO, asset: PATHUSD, decimals: 6, feeAsset: PATHUSD, maxFee: "5000", feeMargin: DYNAMIC_FEE_MARGIN_DEFAULT_BPS },
      par: true,
      maxUpstreamAmount: "10000",
      fee: FEE,
    });
    expect(config.profiles[3]).toMatchObject({ entry: "zusdc-mpp", pay: "zusdc", sourceRail: "subetha-exact", rail: "mpp" });
    expect(Object.hasOwn(config.profiles[3]!.source, "payTo")).toBe(false);
  });
  test("tempo の各欄の範囲の両端と、feeMargin の明示", () => {
    const low = parsed(withMpp([usdcMpp()], { tempo: { credentialLifetimeSeconds: 30, minCredentialLifetimeMs: 10_000, blockSkewToleranceSeconds: 1, validityMarginSeconds: 5, maxCredentialBytes: 2048 } })).tempo;
    expect(low).toEqual({ credentialLifetimeSeconds: 30, minCredentialLifetimeMs: 10_000, blockSkewToleranceSeconds: 1, validityMarginSeconds: 5, maxCredentialBytes: 2048 });
    const high = parsed(withMpp([usdcMpp()], { tempo: { credentialLifetimeSeconds: 285, minCredentialLifetimeMs: 285_000, blockSkewToleranceSeconds: 60, validityMarginSeconds: 15, maxCredentialBytes: 8192 } })).tempo;
    expect(high).toEqual({ credentialLifetimeSeconds: 285, minCredentialLifetimeMs: 285_000, blockSkewToleranceSeconds: 60, validityMarginSeconds: 15, maxCredentialBytes: 8192 });
    // 和がちょうど 300、validityMarginSeconds の上限（120）。
    expect(parsed(withMpp([usdcMpp()], { tempo: { credentialLifetimeSeconds: 180, validityMarginSeconds: 120, minCredentialLifetimeMs: 120_000 } })).tempo?.validityMarginSeconds).toBe(120);
    expect((parsed(withMpp([usdcMpp({ destination: mppDestination({ feeMargin: 15_000 }) })])).profiles[0] as HandoverMppProfile).destination.feeMargin).toBe(15_000);
    // feeAsset の大文字小文字は問わない。
    const upper = parsed(withMpp([usdcMpp({ destination: mppDestination({ feeAsset: PATHUSD.toUpperCase().replace("0X", "0x") }) })])).profiles;
    expect(upper).toHaveLength(1);
    // 読んだ後のプロファイルは、`asset` の綴りで持つ（予算の区分の鍵が食い違わない）。
    expect((upper[0]!.destination as { asset: string; feeAsset: string }).feeAsset).toBe(PATHUSD);
  });
  test("x402 と MPP のプロファイルは、同じ pay でも entry が違えば並べられる（入口で引き分ける）", () => {
    const config = parsed(withMpp([usdcX402(), usdcMpp()]));
    expect(config.profiles.map((profile) => [profile.entry, profile.rail])).toEqual([["usdc", "x402"], ["usdc-mpp", "mpp"]]);
    // 今の入口（pay）は x402 のプロファイルだけを引く。
    expect(handoverProfileOf(config, "usdc")?.profileId).toBe("ho-usdc");
    expect(handoverProfileOf(config, "usdc-mpp")).toBeUndefined();
    expect(handoverProfileByEntryOf(config, "usdc")?.profileId).toBe("ho-usdc");
    expect(handoverProfileByEntryOf(config, "usdc-mpp")?.profileId).toBe("ho-usdc-mpp");
    expect(handoverProfileByEntryOf(config, "zusdc")).toBeUndefined();
  });
  test("zusdc: 上流の上限 + 最大の手数料（maxFee を含む）が額の上限ちょうど", () => {
    expect(parsed(withMpp([zusdcMpp({ maxUpstreamAmount: "15000", destination: mppDestination({ maxFee: "5000" }), fee: { flat: "0", bps: 0, min: "0" } })])).profiles).toHaveLength(1);
  });
});

describe("拒否: handover.tempo", () => {
  test.each<[string, Doc, RegExp]>([
    ["credentialLifetimeSeconds が下限より下", { credentialLifetimeSeconds: 29 }, /handover\.tempo\.credentialLifetimeSeconds must be an integer in 30\.\.285/],
    ["credentialLifetimeSeconds が上限より上", { credentialLifetimeSeconds: 286 }, /handover\.tempo\.credentialLifetimeSeconds must be an integer in 30\.\.285/],
    ["credentialLifetimeSeconds が整数でない", { credentialLifetimeSeconds: 240.5 }, /handover\.tempo\.credentialLifetimeSeconds must be an integer/],
    ["credentialLifetimeSeconds が文字列", { credentialLifetimeSeconds: "240" }, /handover\.tempo\.credentialLifetimeSeconds must be an integer/],
    ["minCredentialLifetimeMs が下限より下", { minCredentialLifetimeMs: 9_999 }, /handover\.tempo\.minCredentialLifetimeMs must be an integer in 10000\.\.240000/],
    ["minCredentialLifetimeMs が credentialLifetimeSeconds × 1000 より上", { minCredentialLifetimeMs: 240_001 }, /handover\.tempo\.minCredentialLifetimeMs must be an integer in 10000\.\.240000/],
    ["minCredentialLifetimeMs が（明示の）credentialLifetimeSeconds × 1000 より上", { credentialLifetimeSeconds: 60, minCredentialLifetimeMs: 60_001 }, /handover\.tempo\.minCredentialLifetimeMs must be an integer in 10000\.\.60000/],
    ["minCredentialLifetimeMs の既定が credentialLifetimeSeconds × 1000 より上", { credentialLifetimeSeconds: 100 }, /handover\.tempo\.minCredentialLifetimeMs must be an integer in 10000\.\.100000/],
    ["minCredentialLifetimeMs が整数でない", { minCredentialLifetimeMs: 120_000.5 }, /handover\.tempo\.minCredentialLifetimeMs must be an integer/],
    ["blockSkewToleranceSeconds が下限より下", { blockSkewToleranceSeconds: 0 }, /handover\.tempo\.blockSkewToleranceSeconds must be an integer in 1\.\.60/],
    ["blockSkewToleranceSeconds が上限より上", { blockSkewToleranceSeconds: 61 }, /handover\.tempo\.blockSkewToleranceSeconds must be an integer in 1\.\.60/],
    ["blockSkewToleranceSeconds が整数でない", { blockSkewToleranceSeconds: 1.5 }, /handover\.tempo\.blockSkewToleranceSeconds must be an integer/],
    ["validityMarginSeconds が下限より下", { validityMarginSeconds: 4 }, /handover\.tempo\.validityMarginSeconds must be an integer in 5\.\.120/],
    ["validityMarginSeconds が上限より上", { credentialLifetimeSeconds: 30, minCredentialLifetimeMs: 10_000, validityMarginSeconds: 121 }, /handover\.tempo\.validityMarginSeconds must be an integer in 5\.\.120/],
    ["validityMarginSeconds が整数でない", { validityMarginSeconds: 15.5 }, /handover\.tempo\.validityMarginSeconds must be an integer/],
    ["maxCredentialBytes が下限より下", { maxCredentialBytes: 2047 }, /handover\.tempo\.maxCredentialBytes must be an integer in 2048\.\.8192/],
    ["maxCredentialBytes が上限より上", { maxCredentialBytes: 8193 }, /handover\.tempo\.maxCredentialBytes must be an integer in 2048\.\.8192/],
    ["maxCredentialBytes が整数でない", { maxCredentialBytes: 6144.5 }, /handover\.tempo\.maxCredentialBytes must be an integer/],
    ["maxCredentialBytes が safe integer でない", { maxCredentialBytes: Number.MAX_SAFE_INTEGER + 1 }, /handover\.tempo\.maxCredentialBytes must be an integer/],
    ["credentialLifetimeSeconds + validityMarginSeconds が 300 を越える", { credentialLifetimeSeconds: 285, validityMarginSeconds: 16 }, /handover\.tempo: credentialLifetimeSeconds plus validityMarginSeconds must be at most 300/],
    ["和だけが 300 を越える（どちらも範囲内）", { credentialLifetimeSeconds: 200, validityMarginSeconds: 101 }, /handover\.tempo: credentialLifetimeSeconds plus validityMarginSeconds must be at most 300/],
    ["知らない欄", { lifetimeSeconds: 240 }, /handover\.tempo\.lifetimeSeconds is not a known field/],
  ])("%s", (_name, tempo, message) => {
    rejects(withMpp([usdcMpp()], { tempo }), message);
  });
  test("tempo が object でない", () => {
    rejects(withMpp([usdcMpp()], { tempo: 240 }), /handover\.tempo must be an object/);
    rejects(withMpp([usdcMpp()], { tempo: null }), /handover\.tempo must be an object/);
  });
  test("MPP のプロファイルがあるのに tempo が無い", () => {
    rejects(withMpp([usdcX402(), usdcMpp()], {}), /handover\.tempo is required when a profile has rail "mpp"/);
  });
  test("MPP のプロファイルが無いのに tempo がある（既定だけの {} でも）", () => {
    rejects(withMpp([usdcX402(), zusdcX402()], { tempo: {} }), /handover\.tempo is not allowed when no profile has rail "mpp"/);
    rejects(withMpp([usdcX402()], { tempo: HANDOVER_TEMPO_DEFAULTS }), /handover\.tempo is not allowed/);
  });
});

describe("拒否: MPP のプロファイル", () => {
  test("mainnet（Tempo mainnet eip155:4217）の network は拒む（表があってもなくても）", () => {
    const doc = withMpp([usdcMpp({ destination: mppDestination({ network: TEMPO_MAINNET }) })]);
    rejects(doc, /handover\.profiles\[0\]\.destination\.network "eip155:4217" is Tempo mainnet, which is not allowed/);
    expect(() => parseRouterConfig(doc, { networks: KNOWN_NETWORKS })).toThrow(/mainnet/);
    rejects(withMpp([zusdcMpp({ destination: mppDestination({ network: TEMPO_MAINNET }) })]), /mainnet/);
  });
  test.each<[string, string]>([
    ["Base Sepolia", NETWORK],
    ["Ethereum mainnet", "eip155:1"],
    ["Solana devnet", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"],
    ["大文字の違う Moderato 風", "EIP155:42431"],
  ])("ほかの network（%s）は拒む", (_name, network) => {
    rejects(withMpp([usdcMpp({ destination: mppDestination({ network }) })]), /handover\.profiles\[0\]\.destination\.network must be "eip155:42431" \(Tempo Moderato\) when rail is "mpp"/);
  });
  test.each<[string, Doc, RegExp]>([
    ["scheme が exact", mppDestination({ scheme: "exact" }), /handover\.profiles\[0\]\.destination\.scheme must be "tempo\/charge" when rail is "mpp"/],
    ["scheme が solana/charge", mppDestination({ scheme: "solana/charge" }), /destination\.scheme must be "tempo\/charge"/],
    ["scheme が無い", (({ scheme: _s, ...rest }) => rest)(mppDestination()), /destination\.scheme must be "tempo\/charge"/],
    ["tokenDomain がある", mppDestination({ tokenDomain: { name: "USDC", version: "2" } }), /handover\.profiles\[0\]\.destination\.tokenDomain is not allowed when rail is "mpp"/],
    ["tokenProgram がある", mppDestination({ tokenProgram: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" }), /destination\.tokenProgram is not allowed when rail is "mpp"/],
    ["feeAsset が無い", (({ feeAsset: _f, ...rest }) => rest)(mppDestination()), /handover\.profiles\[0\]\.destination\.feeAsset must be a non-empty string/],
    ["maxFee が無い", (({ maxFee: _m, ...rest }) => rest)(mppDestination()), /handover\.profiles\[0\]\.destination\.maxFee must be a non-empty string/],
    ["maxFee が不正", mppDestination({ maxFee: "1.5" }), /handover\.profiles\[0\]\.destination\.maxFee must be a non-negative base-unit integer string/],
    ["feeAsset が destination.asset と違う", mppDestination({ feeAsset: "0x20c0000000000000000000000000000000000001" }), /handover\.profiles\[0\]\.destination\.feeAsset must be the destination asset/],
    ["feeMargin が下限より下", mppDestination({ feeMargin: 9_999 }), /handover\.profiles\[0\]\.destination\.feeMargin must be an integer in 10000\.\.1000000/],
    ["feeMargin が上限より上", mppDestination({ feeMargin: 1_000_001 }), /destination\.feeMargin must be an integer in 10000\.\.1000000/],
    ["feeMargin が整数でない", mppDestination({ feeMargin: 15_000.5 }), /destination\.feeMargin must be an integer/],
    ["桁が受信と違う", mppDestination({ decimals: 18 }), /handover\.profiles\[0\]: source\.decimals must equal destination\.decimals/],
  ])("%s", (_name, destination, message) => {
    rejects(withMpp([usdcMpp({ destination })]), message);
  });
  test("受信の側の検査は x402 のプロファイルと同じ（D-6・受取先・zUSDC の上限）", () => {
    rejects(withMpp([usdcMpp({ source: { network: NETWORK, asset: ZUSDC, decimals: 6, payTo: HANDOVER_RECEIVER } })]), /handover\.profiles\[0\]\.source\.asset must be the Base Sepolia USDC when pay is "usdc"/);
    rejects(withMpp([usdcMpp({ source: { network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, payTo: HANDOVER_RECEIVER } })]), /source\.network must be "eip155:84532" when pay is "usdc"/);
    rejects(withMpp([usdcMpp({ source: { network: NETWORK, asset: USDC, decimals: 6 } })]), /handover\.profiles\[0\]\.source\.payTo must be a non-empty string/);
    rejects(withMpp([zusdcMpp({ source: { network: NETWORK, asset: ZUSDC, decimals: 6, payTo: HANDOVER_RECEIVER } })]), /source\.payTo must be absent when pay is "zusdc"/);
    rejects(withMpp([zusdcMpp({ sourceRail: "x402" })]), /sourceRail must be "subetha-exact" when pay is "zusdc"/);
    rejects(withMpp([usdcMpp({ source: { network: NETWORK, asset: USDC, decimals: 6, payTo: RECEIVER } })]), /handover\.profiles\[0\]\.source\.payTo must be dedicated to handover/);
    // zUSDC の上限は MPP の最大の手数料（maxFee）も数える: 15,000 + max(0, 5,001) > 20,000。
    rejects(withMpp([zusdcMpp({ maxUpstreamAmount: "15000", destination: mppDestination({ maxFee: "5001" }), fee: { flat: "0", bps: 0, min: "0" } })]), /handover\.profiles\[0\]: maxUpstreamAmount plus the maximum fee must not be above 20000 when pay is "zusdc"/);
    rejects(withMpp([zusdcMpp({ maxUpstreamAmount: "19500", fee: { flat: "501", bps: 0, min: "0" }, destination: mppDestination({ maxFee: "0" }) })]), /maxUpstreamAmount plus the maximum fee must not be above 20000/);
  });
  test("表の検査: Moderato の表に無い資産（pathUSD 以外）は拒む", () => {
    const other = "0x20c0000000000000000000000000000000000001";
    const doc = withMpp([usdcMpp({ destination: mppDestination({ asset: other, feeAsset: other }) })]);
    expect(parsed(doc).profiles).toHaveLength(1);
    expect(() => parseRouterConfig(doc, { networks: KNOWN_NETWORKS })).toThrow(/handover\.profiles\[0\]\.destination\.asset is not a known asset on this network/);
  });
});

describe("拒否: entry と一意", () => {
  test("rail: mpp で entry が無い", () => {
    const { entry: _entry, ...noEntry } = usdcMpp();
    rejects(withMpp([noEntry]), /handover\.profiles\[0\]\.entry is required when rail is "mpp"/);
  });
  test.each<[string, unknown]>([
    ["大文字", "USDC-mpp"],
    ["先頭が -", "-usdc"],
    ["33 字", "a".repeat(33)],
    ["空", ""],
    ["/ を含む", "usdc/mpp"],
    ["_ を含む", "usdc_mpp"],
    ["文字列でない", 7],
  ])("entry の形（%s）", (_name, entry) => {
    rejects(withMpp([usdcMpp({ entry })]), /handover\.profiles\[0\]\.entry must match/);
    rejects(router(handover([usdcX402({ entry })])), /handover\.profiles\[0\]\.entry must match/);
  });
  test("entry の形: 32 字ちょうど・数字で始まるものは通る", () => {
    expect(parsed(withMpp([usdcMpp({ entry: "a".repeat(32) })])).profiles[0]!.entry).toBe("a".repeat(32));
    expect(parsed(withMpp([usdcMpp({ entry: "0-mpp" })])).profiles[0]!.entry).toBe("0-mpp");
  });
  test("entry が重なる（明示どうし、省いた x402 の既定と明示）", () => {
    rejects(withMpp([usdcMpp(), zusdcMpp({ entry: "usdc-mpp" })]), /handover\.profiles\[1\]\.entry repeats another handover profile entry/);
    rejects(withMpp([zusdcX402(), usdcMpp({ entry: "zusdc" })]), /handover\.profiles\[1\]\.entry repeats another handover profile entry/);
  });
  test("同じ (pay, sourceRail, rail) のプロファイルは 2 つまで置けない（entry が違っても）", () => {
    rejects(withMpp([usdcMpp(), usdcMpp({ id: "ho-usdc-mpp-2", entry: "usdc-mpp-2" })]), /handover\.profiles\[1\]\.pay repeats another handover profile \(at most one profile per pay, sourceRail and rail\)$/);
    rejects(withMpp([zusdcMpp(), zusdcMpp({ id: "ho-zusdc-mpp-2", entry: "zusdc-mpp-2" })]), /handover\.profiles\[1\]\.pay repeats another handover profile/);
    rejects(router(handover([usdcX402(), usdcX402({ id: "ho-usdc-2", entry: "usdc-2", source: { network: NETWORK, asset: USDC, decimals: 6, payTo: "0x00000000000000000000000000000000000C0FF0" } })])), /handover\.profiles\[1\]\.pay repeats another handover profile/);
  });
});

describe("指紋（handoverAuthoritativeTermsOf）", () => {
  const fingerprintsOf = (doc: Doc): string[] => {
    const config = parsed(doc);
    return config.profiles.map((profile) => fingerprintOf(handoverAuthoritativeTermsOf(profile, config)));
  };
  /** [x402 の usdc, MPP の usdc]。 */
  const pair = (mppPatch: Doc = {}, tempo: Doc = {}): Doc => withMpp([usdcX402(), usdcMpp(mppPatch)], { tempo });
  const baseline = fingerprintsOf(pair());

  test("fingerprint: MPP の条件の鍵（entry・tempo の全体を含む）と、x402 の指紋は基点の値のまま", () => {
    const config = parsed(pair());
    const terms = handoverAuthoritativeTermsOf(config.profiles[1]!, config) as Record<string, unknown>;
    expect(Object.keys(terms)).toEqual(["handover", "profileId", "entry", "pay", "sourceRail", "source", "rail", "destination", "par", "maxUpstreamAmount", "fee", "acceptSeconds", "issueGraceMs", "minCredentialLifetimeMs", "tempo"]);
    expect(terms["destination"]).toEqual({ scheme: "tempo/charge", network: MODERATO, asset: PATHUSD, decimals: 6, feeAsset: PATHUSD, maxFee: "5000", feeMargin: DYNAMIC_FEE_MARGIN_DEFAULT_BPS });
    expect(terms["tempo"]).toEqual(HANDOVER_TEMPO_DEFAULTS);
    // x402 のプロファイルの条件に entry・tempo は無く、指紋は M-T0 の値のまま（MPP のプロファイルと tempo が並んでも）。
    const x402Terms = handoverAuthoritativeTermsOf(config.profiles[0]!, config) as Record<string, unknown>;
    expect(Object.hasOwn(x402Terms, "entry")).toBe(false);
    expect(Object.hasOwn(x402Terms, "tempo")).toBe(false);
    expect(baseline[0]).toBe(X402_USDC_BASELINE);
    expect(baseline[1]).not.toBe(baseline[0]);
    expect(fingerprintsOf(pair())).toEqual(baseline);
  });
  test.each<[string, Doc]>([
    ["credentialLifetimeSeconds", { credentialLifetimeSeconds: 241 }],
    ["minCredentialLifetimeMs", { minCredentialLifetimeMs: 120_001 }],
    ["blockSkewToleranceSeconds", { blockSkewToleranceSeconds: 31 }],
    ["validityMarginSeconds", { validityMarginSeconds: 16 }],
    ["maxCredentialBytes", { maxCredentialBytes: 6145 }],
  ])("fingerprint: tempo の %s が変われば MPP の指紋だけが変わる（x402 の指紋は変わらない）", (_name, tempo) => {
    const changed = fingerprintsOf(pair({}, tempo));
    expect(changed[1]).not.toBe(baseline[1]);
    expect(changed[0]).toBe(baseline[0]);
    expect(changed[0]).toBe(X402_USDC_BASELINE);
  });
  test("fingerprint: `destination.feeAsset` の綴り（大文字小文字）は指紋を変えない（読んだ後は `asset` の綴りで持つ）", () => {
    expect(fingerprintsOf(pair({ destination: mppDestination({ feeAsset: PATHUSD.replace("0x20c", "0x20C") }) }))).toEqual(baseline);
  });
  test.each<[string, Doc]>([
    ["entry", { entry: "usdc-tempo" }],
    ["destination.asset（feeAsset も）", { destination: mppDestination({ asset: "0x20c0000000000000000000000000000000000001", feeAsset: "0x20c0000000000000000000000000000000000001" }) }],
    ["destination.maxFee", { destination: mppDestination({ maxFee: "5001" }) }],
    ["destination.feeMargin", { destination: mppDestination({ feeMargin: 20_001 }) }],
    ["maxUpstreamAmount", { maxUpstreamAmount: "10001" }],
    ["fee.bps", { fee: { flat: "1000", bps: 1, min: "1000" } }],
  ])("fingerprint: MPP のプロファイルの %s が変われば MPP の指紋だけが変わる", (_name, patch) => {
    const changed = fingerprintsOf(pair(patch));
    expect(changed[1]).not.toBe(baseline[1]);
    expect(changed[0]).toBe(baseline[0]);
  });
  // scheme・network・桁は解析が固定するので、解析済みのプロファイルを直接差し替えて指紋に入っていることを見る。
  test.each<[string, Partial<HandoverMppProfile["destination"]>]>([
    ["scheme", { scheme: "tempo/session" as never }],
    ["network", { network: "eip155:42432" as never }],
    ["decimals", { decimals: 18 }],
  ])("fingerprint: MPP の destination.%s が違えば指紋が違う", (_name, patch) => {
    const config = parsed(pair());
    const mpp = config.profiles[1] as HandoverMppProfile;
    expect(fingerprintOf(handoverAuthoritativeTermsOf(mpp, config))).toBe(baseline[1]);
    expect(fingerprintOf(handoverAuthoritativeTermsOf({ ...mpp, destination: { ...mpp.destination, ...patch } } as HandoverMppProfile, config))).not.toBe(baseline[1]);
  });
  test("fingerprint: 3 つの期限は MPP の指紋にも入る。保管・予算は入らない", () => {
    expect(fingerprintsOf(withMpp([usdcX402(), usdcMpp()], { tempo: {}, acceptSeconds: 121 }))[1]).not.toBe(baseline[1]);
    expect(fingerprintsOf(withMpp([usdcX402(), usdcMpp()], { tempo: {}, vaultDir: "/var/lib/other" }))).toEqual(baseline);
  });
});

describe("合成（src/main.ts）が受けるプロファイル（M-T8）", () => {
  test("rail: mpp のプロファイルは断らない（合成できる。能力の検査は `tests/unit/handover-compose.test.ts`）", () => {
    const config = parseRouterConfig(withMpp([usdcX402(), usdcMpp()]));
    expect(() => assertHandoverProfilesSupported(config.handover)).not.toThrow();
    expect(() => assertHandoverProfilesSupported(parsed(withMpp()))).not.toThrow();
  });
  test("crossed entry: x402 で pay と entry が食い違うプロファイルは、今の入口からは引けず（pay と entry の両方が一致するものだけ）、起動もしない", () => {
    // `pay: "zusdc", entry: "usdc"`: `/usdc` から zUSDC の注文を作らせない（レビュー R-a 1）。
    const crossed = parsed(router(handover([zusdcX402({ entry: "usdc" })])));
    expect(crossed.profiles[0]).toMatchObject({ pay: "zusdc", entry: "usdc", rail: "x402" });
    expect(handoverProfileOf(crossed, "usdc")).toBeUndefined();
    expect(handoverProfileOf(crossed, "zusdc")).toBeUndefined();
    expect(handoverProfileByEntryOf(crossed, "usdc")?.profileId).toBe(crossed.profiles[0]!.profileId);
    expect(() => assertHandoverProfilesSupported(crossed)).toThrow(`handover.profiles.${crossed.profiles[0]!.profileId}: entry other than pay is not supported yet`);
    // 名前が食い違うだけ（別の入口の名前）のものも同じ。
    const renamed = parsed(router(handover([usdcX402({ entry: "usdc-x" })])));
    expect(handoverProfileOf(renamed, "usdc")).toBeUndefined();
    expect(() => assertHandoverProfilesSupported(renamed)).toThrow("entry other than pay is not supported yet");
  });
  test("x402 の重複の文言は今のまま（全文）", () => {
    const second = usdcX402({ id: "ho-usdc-2", entry: "usdc-2", source: { network: NETWORK, asset: USDC, decimals: 6, payTo: "0x00000000000000000000000000000000000C0FF0" } });
    rejects(router(handover([usdcX402(), second])), /^router config invalid: handover\.profiles\[1\]\.pay repeats another handover profile \(at most one profile per pay\)$/);
  });
  test("x402 だけ・handover 無しは断らない", () => {
    expect(() => assertHandoverProfilesSupported(parsed(router(handover([usdcX402(), zusdcX402()]))))).not.toThrow();
    expect(() => assertHandoverProfilesSupported(undefined)).not.toThrow();
  });
});
