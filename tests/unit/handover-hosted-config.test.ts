/**
 * hosted の credential handover の設定生成と計画（`docs/handover-hosted-enable.md` §2・§5、AC-1・AC-2）。
 * 入口が求めなければ生成物は今までと同じ。求めれば `router.handover`（zUSDC のプロファイル 1 つ）と、公開の入口の経路の印が出る。
 * host の env `SUBETHA_HANDOVER=off` は、求めていても出さない（image を作り直さずに止める口）。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { generatePrivateKey } from "viem/accounts";

import { loadRuntimeConfig } from "../../src/config.js";
import { routeListBody } from "../../src/http/projection.js";
import { SUBETHA_EXACT_MAX_AMOUNT } from "../../src/shared/subetha-exact.js";
import {
  HOSTED_EXACT,
  HOSTED_EXACT_FACILITATOR_URL_ENV,
  HOSTED_EXACT_TOKEN_FILE_ENV,
  HOSTED_HANDOVER,
  HOSTED_HANDOVER_SWITCH_ENV,
  hostedHandoverConfigOf,
  hostedHandoverOf,
  OUTBOUND_X402,
  RAILS_ACTIVATION,
  RAILS_NONE,
  routerConfigOf,
  type RailsOptions,
} from "../../tools/remote-mcp-config.js";
import { HostPlanError, hostPlanOf, publicJournalPathOf } from "../../tools/remote-mcp.js";

const RECEIVER = "0xF88b0f34B0d76a9f55cec6D015eC1dE849De6405";
const TENANT = "https://facilitator-testnet.subethalabs.com/p/router-hosted";
const TOKEN_FILE = "/app/runtime/secrets/subetha-exact.token";
const ENV_EXACT = { [HOSTED_EXACT_FACILITATOR_URL_ENV]: TENANT, [HOSTED_EXACT_TOKEN_FILE_ENV]: TOKEN_FILE };
const EXACT_ON: RailsOptions = { activation: { ...RAILS_NONE, subethaExact: { inbound: true } }, receivers: {} };
const VAULT = "/app/runtime/handover-vault";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});
/** 本番と同じ読み方（real、既定の表）で読めること。 */
function loadAsProduction(document: Record<string, unknown>) {
  const dir = mkdtempSync(path.join(tmpdir(), "hoh-config-"));
  dirs.push(dir);
  const configPath = path.join(dir, "router.config.json");
  writeFileSync(configPath, JSON.stringify(document));
  return loadRuntimeConfig(
    {
      ROUTER_CONFIG_PATH: configPath,
      ROUTER_PRINCIPAL_TOKENS: "judge:public",
      ROUTER_ADAPTER_MODE: "real",
      ROUTER_SUBETHA_FACILITATOR_URL: "https://www.x402.org/facilitator",
      ROUTER_X402_INBOUND_FACILITATOR_URL: "https://www.x402.org/facilitator",
      ROUTER_MPP_INBOUND_SECRET: "0123456789abcdef0123456789abcdef-hoh",
      ROUTER_JOURNAL_PATH: path.join(dir, "journal.ndjson"),
      ROUTER_SUBETHA_EXACT_FACILITATOR_URL: TENANT,
      ROUTER_SUBETHA_EXACT_TOKEN_FILE: TOKEN_FILE,
    },
    (file) => (file === configPath ? JSON.stringify(document) : ""),
  );
}

describe("スイッチ（`hostedHandoverOf`）", () => {
  test("入口が求めなければ env を読まずに false。求めて env が無い・空・`on` なら true、`off` なら false", () => {
    expect(hostedHandoverOf({ [HOSTED_HANDOVER_SWITCH_ENV]: "garbage" }, RAILS_ACTIVATION, false)).toBe(false);
    expect(hostedHandoverOf({}, RAILS_ACTIVATION, true)).toBe(true);
    expect(hostedHandoverOf({ [HOSTED_HANDOVER_SWITCH_ENV]: "" }, RAILS_ACTIVATION, true)).toBe(true);
    expect(hostedHandoverOf({ [HOSTED_HANDOVER_SWITCH_ENV]: "on" }, RAILS_ACTIVATION, true)).toBe(true);
    expect(hostedHandoverOf({ [HOSTED_HANDOVER_SWITCH_ENV]: "off" }, RAILS_ACTIVATION, true)).toBe(false);
  });

  test("知らない値は固定文で止める（黙って有効・無効のどちらにもしない）。値は文言に出ない", () => {
    for (const raw of ["OFF", "0", "false", "no", " off", "off "]) {
      expect(() => hostedHandoverOf({ [HOSTED_HANDOVER_SWITCH_ENV]: raw }, RAILS_ACTIVATION, true)).toThrow(`${HOSTED_HANDOVER_SWITCH_ENV} must be "on" or "off" when present`);
    }
  });

  test("受信レール `subetha-exact` が無効なのに求められたら止める（`off` のときは止めない: 出さないので要らない）", () => {
    expect(() => hostedHandoverOf({}, RAILS_NONE, true)).toThrow("the hosted credential handover needs the subetha-exact inbound rail");
    expect(hostedHandoverOf({ [HOSTED_HANDOVER_SWITCH_ENV]: "off" }, RAILS_NONE, true)).toBe(false);
  });

  test("公開の定数は有効。hosted で出すのは zUSDC のプロファイル 1 つだけ", () => {
    expect(HOSTED_HANDOVER.enabled).toBe(true);
    const profiles = hostedHandoverConfigOf(VAULT)["profiles"] as Record<string, unknown>[];
    expect(profiles.map((profile) => [profile["id"], profile["pay"], profile["sourceRail"]])).toEqual([["ho-zusdc", "zusdc", "subetha-exact"]]);
    // USDC で払うプロファイルは出さない（この口に専用の受取先が要る）。受取先の欄はどこにも無い。
    expect(JSON.stringify(hostedHandoverConfigOf(VAULT))).not.toContain("payTo");
  });
});

describe("設定生成（`routerConfigOf`）", () => {
  test("保管の場所を渡さなければ、生成物は今までと同じ（節が無い）", () => {
    const document = routerConfigOf(ENV_EXACT, RECEIVER, true, EXACT_ON) as { router: Record<string, unknown> };
    expect(document.router).not.toHaveProperty("handover");
    expect(JSON.stringify(document)).not.toContain("handover");
  });

  test("渡せば `router.handover` を足すだけ（ほかの route・区分・節は 1 byte も変わらない）", () => {
    const off = routerConfigOf(ENV_EXACT, RECEIVER, true, EXACT_ON) as { router: Record<string, unknown> };
    const on = routerConfigOf(ENV_EXACT, RECEIVER, true, { ...EXACT_ON, handover: { vaultDir: VAULT } }) as { router: Record<string, unknown> };
    expect(on.router["handover"]).toEqual(hostedHandoverConfigOf(VAULT));
    const { handover: _handover, ...rest } = on.router;
    expect(JSON.stringify({ ...on, router: rest })).toBe(JSON.stringify(off));
  });

  test("受信レール `subetha-exact` が無効なのに保管の場所を渡すと止まる", () => {
    expect(() => routerConfigOf({}, RECEIVER, true, { activation: RAILS_NONE, receivers: {}, handover: { vaultDir: VAULT } })).toThrow("the hosted credential handover needs the subetha-exact inbound rail");
  });

  test("節の値: zUSDC（静的 route と同じ network・資産）で受け、Base Sepolia USDC の x402 に署名する。1:1、上限と手数料は定数", () => {
    const handover = hostedHandoverConfigOf(VAULT) as { profiles: Record<string, unknown>[]; budget: { maxPurchases: number; buckets: Record<string, string>[] }; limits: Record<string, number> };
    expect(handover.profiles[0]).toEqual({
      id: "ho-zusdc",
      pay: "zusdc",
      sourceRail: "subetha-exact",
      source: { network: HOSTED_EXACT.source.network, asset: HOSTED_EXACT.source.asset, decimals: 6 },
      destination: { scheme: "exact", network: OUTBOUND_X402.network, asset: OUTBOUND_X402.asset, decimals: 6, tokenDomain: { name: "USDC", version: "2" } },
      maxUpstreamAmount: "10000",
      fee: { flat: "3000", bps: 0, min: "3000" },
    });
    // 買い手の払う最大の額（上流の上限 + 手数料）は、`subetha-exact` の 1 件の上限の内側で、受信の区分の 1 件の上限と同じ。
    const maxTotal = BigInt(HOSTED_HANDOVER.maxUpstreamAmount) + BigInt(HOSTED_HANDOVER.fee.flat);
    expect(maxTotal).toBeLessThanOrEqual(SUBETHA_EXACT_MAX_AMOUNT);
    expect(BigInt(HOSTED_HANDOVER.sourceMaxPerPurchase)).toBe(maxTotal);
    expect(BigInt(HOSTED_HANDOVER.destinationMaxPerPurchase)).toBe(BigInt(HOSTED_HANDOVER.maxUpstreamAmount));
    // 予算は 2 つの区分（受信 = zUSDC、送信 = USDC。資産が違うので合算されない）。総額 = 件数 × 1 件の上限。
    expect(handover.budget.buckets.map((bucket) => bucket["asset"])).toEqual([HOSTED_EXACT.source.asset, OUTBOUND_X402.asset]);
    expect(BigInt(HOSTED_HANDOVER.sourceMaxTotal)).toBe(BigInt(HOSTED_HANDOVER.maxPurchases) * maxTotal);
    expect(BigInt(HOSTED_HANDOVER.destinationMaxTotal)).toBe(BigInt(HOSTED_HANDOVER.maxPurchases) * BigInt(HOSTED_HANDOVER.maxUpstreamAmount));
    // この口の門は、注文の作成の毎分の数で adapter の上限（静的 route と共有）を越えない。
    expect(handover.limits["quotesPerMinuteGlobal"]).toBeLessThanOrEqual(HOSTED_EXACT.limits.requestsPerMinute);
    expect(handover.limits["quotesPerMinutePerSource"]).toBeLessThanOrEqual(HOSTED_EXACT.limits.requestsPerMinutePerSource);
  });

  test("本番と同じ読み方（real、既定の表）で読める。`dynamic` の有無に依らない", () => {
    const document = routerConfigOf(ENV_EXACT, RECEIVER, true, { ...EXACT_ON, handover: { vaultDir: VAULT } });
    const loaded = loadAsProduction(document);
    const handover = loaded.router.handover!;
    expect(handover.profiles).toHaveLength(1);
    expect(handover.profiles[0]).toMatchObject({ profileId: "ho-zusdc", pay: "zusdc", sourceRail: "subetha-exact", rail: "x402", par: true, maxUpstreamAmount: "10000" });
    expect(handover.profiles[0]!.source).not.toHaveProperty("payTo");
    expect([handover.acceptSeconds, handover.issueGraceMs, handover.minCredentialLifetimeMs]).toEqual([120, 120_000, 30_000]);
    expect([handover.vaultDir, handover.maxStoredCredentials, handover.maxStoredBytes]).toEqual([VAULT, 64, 1_048_576]);
    expect(handover.limits).toMatchObject({ ...HOSTED_HANDOVER.limits });
    expect(handover.budget.maxPurchases).toBe(40);
  });
});

describe("計画（`hostPlanOf`）", () => {
  const baseEnv = { SUBETHA_OUTBOUND_PRIVATE_KEY: generatePrivateKey(), SUBETHA_ROUTER_RECEIVER: RECEIVER, SUBETHA_MPP_INBOUND_SECRET: "0123456789abcdef0123456789abcdef-hohplan", ...ENV_EXACT };
  const options = (handover?: boolean) => ({ activation: EXACT_ON.activation, bind: "127.0.0.1", port: 0, journalPath: "/app/runtime/journal.ndjson", ...(handover === undefined ? {} : { handover }) });

  test("求めなければ計画は今までと同じ（節も経路の印も無い。env の `off`・不正な値も読まない）", () => {
    const plain = hostPlanOf(options(), baseEnv);
    expect(plain).not.toHaveProperty("x402HandoverEntry");
    expect(JSON.stringify(plain.config)).not.toContain("handover");
    expect(JSON.stringify(hostPlanOf(options(false), { ...baseEnv, [HOSTED_HANDOVER_SWITCH_ENV]: "garbage" }))).toBe(JSON.stringify(plain));
  });

  test("求めれば節（保管は journal の隣）と経路の印が出る。子の env とほかの設定は変わらない", () => {
    const plain = hostPlanOf(options(), baseEnv);
    const plan = hostPlanOf(options(true), baseEnv);
    expect(plan.x402HandoverEntry).toBe(true);
    expect(plan.x402EntryRouteIds).toEqual([HOSTED_EXACT.routeId]);
    const router = plan.config["router"] as Record<string, unknown>;
    expect((router["handover"] as { vaultDir: string }).vaultDir).toBe("/app/runtime/handover-vault");
    const { handover: _handover, ...rest } = router;
    expect(JSON.stringify({ ...plan.config, router: rest })).toBe(JSON.stringify(plain.config));
    expect(plan.childEnv).toEqual(plain.childEnv);
  });

  test("止める口: `SUBETHA_HANDOVER=off` なら、求めていても計画は「求めない」と byte 一致", () => {
    const plain = hostPlanOf(options(), baseEnv);
    const stopped = hostPlanOf(options(true), { ...baseEnv, [HOSTED_HANDOVER_SWITCH_ENV]: "off" });
    expect(JSON.stringify(stopped)).toBe(JSON.stringify(plain));
    expect(stopped).not.toHaveProperty("x402HandoverEntry");
  });

  test("今の公開の定数（全レール）: 求めても、足されるのは `router.handover` と経路の印だけ。子と同じ読み方で読め、一覧の既存の行は変わらない", () => {
    const key = "0x" + "11".repeat(32);
    const env = {
      SUBETHA_OUTBOUND_PRIVATE_KEY: key, SUBETHA_ROUTER_RECEIVER: RECEIVER, SUBETHA_MPP_INBOUND_SECRET: "0123456789abcdef0123456789abcdef-golden", SUBETHA_TEMPO_RPC_URL: "https://tempo.example/v1/TOKEN",
      SUBETHA_ARC_RECEIVER_KEY: "0x" + "22".repeat(32), SUBETHA_SOLANA_RECEIVER: "CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5", SUBETHA_OUTBOUND_SOLANA_KEY: "2Lo8Y9kVf2iN4z3e5ZQ9k3nQJc7wq6yQx8k2mF9sP4tHc5uW1bX7aN3dR6gT9jK2",
      SUBETHA_ARC_PROVIDER_PAYTO: "0x719eAEC2Eb4bdDf10460C01832857C86e0BA42f1", SUBETHA_SOLANA_PROVIDER_PAYTO: "GHGd4JUFAKXHd59hzZUtQpB8wYSaWuANVGWwp3sJsg4d", SUBETHA_SOLANA_MPP_PROVIDER_PAYTO: "26jZd97NcGnfszA9UuPydpeHmshGhiYurg8LuMiYBUbc",
      SUBETHA_EVM_FACILITATOR_KEY: "0x" + "44".repeat(32), SUBETHA_EVM_FACILITATOR_TOKEN: "config-golden-token_0123456789abcdefABCDEF", SUBETHA_EVM_FACILITATOR_GAS_CAP_46630: "1000000000000000", SUBETHA_EVM_FACILITATOR_GAS_CAP_421614: "1000000000000000",
      SUBETHA_EVM_FACILITATOR_GAS_CAP_998: "1000000000000000", SUBETHA_EVM_FACILITATOR_GAS_CAP_84532: "1000000000000000", SUBETHA_EVM_PROVIDER_PAYTO: "0xf8243d93F339807CA9846Aa31155A2B2262D08db",
      SUBETHA_EXACT_SETTLE_FACILITATOR_URL: "https://settle-testnet.subethalabs.com", SUBETHA_EXACT_SETTLE_TOKEN_FILE: "/app/runtime/secrets/settle.token", SUBETHA_EXACT_ETH_PRICE: "1700000000", SUBETHA_EXACT_ETH_PRICE_AT: "2026-11-26T00:00:00Z",
      ...ENV_EXACT,
    };
    const planOf = (handover: boolean) => hostPlanOf({ activation: RAILS_ACTIVATION, bind: "0.0.0.0", port: 8787, journalPath: publicJournalPathOf({}), handover }, env);
    const off = planOf(false);
    const on = planOf(true);
    const router = on.config["router"] as Record<string, unknown>;
    const { handover, ...rest } = router;
    expect((handover as { vaultDir: string }).vaultDir).toBe(path.join(path.dirname(publicJournalPathOf({})), "handover-vault"));
    expect(JSON.stringify({ ...on.config, router: rest })).toBe(JSON.stringify(off.config));
    expect(on.childEnv).toEqual(off.childEnv);
    expect([on.x402HandoverEntry, off.x402HandoverEntry]).toEqual([true, undefined]);
    // 子と同じ読み方（計画の子の env）で読める。一覧の route と動的の節は変わらない。
    const listingOf = (plan: ReturnType<typeof planOf>) => {
      const dir = mkdtempSync(path.join(tmpdir(), "hoh-list-"));
      dirs.push(dir);
      const configPath = path.join(dir, "router.config.json");
      writeFileSync(configPath, JSON.stringify(plan.config));
      const loaded = loadRuntimeConfig({ ...plan.childEnv, ROUTER_CONFIG_PATH: configPath }, (file) => (file === configPath ? JSON.stringify(plan.config) : ""));
      return { loaded, listing: routeListBody(loaded.router, loaded.http.canonicalBaseUrl, loaded.http.x402EntryBaseUrl) as { routes: unknown[]; dynamic: unknown } };
    };
    const listedOff = listingOf(off);
    const listedOn = listingOf(on);
    expect(listedOff.loaded.router.handover).toBeUndefined();
    expect(listedOn.loaded.router.handover?.profiles.map((profile) => profile.profileId)).toEqual(["ho-zusdc"]);
    expect(JSON.stringify(listedOn.listing)).toBe(JSON.stringify(listedOff.listing));
    // 買い手に示す基点は公開の origin（子の env。この口の `resource.url` もこれを使う）。
    expect(listedOn.loaded.http.x402EntryBaseUrl).toBe(HOSTED_EXACT.publicOrigin);
  });

  test("不正な値・受信レールの無い構成は、計画を作らない（固定の理由 `env`）", () => {
    const code = (run: () => unknown): string => {
      try {
        run();
      } catch (error) {
        return error instanceof HostPlanError ? error.code : "other";
      }
      return "no_error";
    };
    expect(code(() => hostPlanOf(options(true), { ...baseEnv, [HOSTED_HANDOVER_SWITCH_ENV]: "1" }))).toBe("env");
    expect(code(() => hostPlanOf({ ...options(true), activation: RAILS_NONE }, baseEnv))).toBe("env");
  });
});
