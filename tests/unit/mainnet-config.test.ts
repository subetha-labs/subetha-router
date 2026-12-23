/**
 * 配備の種別: 表・設定・型（`docs/mainnet-public-i1-design.md` §1.1〜§1.4、タスク P-T2a）。
 * - 設計 §1.1 の表の各行: 1 行だけを破った設定で、その行の文言の `ConfigError`
 * - 本番の束は mainnet の形を拒む（env の中身を読む前）。試験の束では、全ての行を満たす設定が読める（仮の拒否は P-T7・P-T8 が外した）
 * - testnet の設定は表で mainnet の network を参照できない（mixed networks）。testnet の結果は束・無関係な env に依らない
 * - EIP-3009 の domain は表が権威（domain mismatch）。受取先の除外の純粋関数
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

import { ConfigError, KNOWN_NETWORKS, loadRuntimeConfig, parseRouterConfig, testnetRuntimeConfigOfDocument, type KnownNetwork } from "../../src/config.js";
import {
  MAINNET_FORBIDDEN_ENV,
  MAINNET_FORBIDDEN_PROCESS_ENV,
  RAILS_ACTIVATION_ENV_NAME,
  checkMainnetHandoverRecipients,
  loadDeploymentRuntimeConfig,
  loadMainnetRuntimeConfig,
  mainnetConfigNotTestnetError,
  mainnetRuntimeConfigOfDocument,
  mainnetUnacceptedPayToOf,
  parseMainnetInboundEvidence,
  parseMainnetRouterConfig,
} from "../../src/config-mainnet.js";
import { RAILS_ACTIVATION_ENV, SOLANA_OUTBOUND_KEY_ENV } from "../../tools/rails-entry.js";
import { PRODUCTION_DEPLOYMENT_CONSTANTS, STAGE_A_APPROVED, type DeploymentConstants } from "../../src/deployment-constants.js";
import { sha256File } from "../../src/private/verifier.js";
import { eip3009DomainOfTable } from "../../src/shared/eip3009.js";
import { STUB_CODE_HASHES } from "../fixtures/chain-rpc.js";
import { TEST_NETWORKS } from "../fixtures/known-networks.js";
import {
  MAINNET_NETWORK,
  MAINNET_USDC,
  TEST_FACILITATOR_ORIGIN,
  TEST_HANDOVER_RECIPIENT,
  TEST_MAINNET_SHAPE_CONSTANTS,
  syntheticMainnetRouterConfig,
  syntheticMainnetRuntimeConfig,
  validMainnetRaw,
  validMainnetRouterRaw,
} from "../fixtures/mainnet-shape-config.js";

type Json = Record<string, any>;
type Raw = { document: Json; env: Record<string, string | undefined> };
const CONFIG_PATH = "/virtual/mainnet-config.json";
/** P-T8 が外した上限の仮の拒否（もう出ない）。 */
const PENDING_REFUSAL = /mainnet shape is not yet supported: limits/;
/** P-T7 が外した上流の一覧の仮の拒否（もう出ない）。 */
const REMOVED_UPSTREAM_REFUSAL = /mainnet shape is not yet supported: upstream allowlist/;

function load(raw: Raw, constants: DeploymentConstants = TEST_MAINNET_SHAPE_CONSTANTS, networks: readonly KnownNetwork[] = KNOWN_NETWORKS): unknown {
  return loadMainnetRuntimeConfig({ ...raw.env, ROUTER_CONFIG_PATH: CONFIG_PATH }, (file) => (file === CONFIG_PATH ? JSON.stringify(raw.document) : ""), { constants, networks });
}

function caught(run: () => unknown): ConfigError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error("expected a ConfigError");
}

/** 有効な設定から 1 行だけを破る。 */
function expectRow(mutate: (raw: Raw) => void, pattern: RegExp, networks: readonly KnownNetwork[] = KNOWN_NETWORKS): void {
  const raw: Raw = validMainnetRaw();
  mutate(raw);
  const error = caught(() => load(raw, TEST_MAINNET_SHAPE_CONSTANTS, networks));
  expect(error.message).toMatch(pattern);
  expect(error.message).not.toMatch(PENDING_REFUSAL);
}

const profileOf = (raw: Raw): Json => raw.document["router"]["handover"]["profiles"][0];

/** 本番の表の 8453 の USDC の domain だけを差し替えた表。 */
function tableWithMainnetDomain(domain: { name: string; version: string } | undefined): KnownNetwork[] {
  return KNOWN_NETWORKS.map((entry) =>
    entry.network !== MAINNET_NETWORK
      ? entry
      : { ...entry, assets: entry.assets.map((asset) => {
          const { domain: _domain, ...rest } = asset;
          return domain === undefined ? rest : { ...rest, domain };
        }) },
  );
}

describe("全ての行を満たす設定（fixture）", () => {
  test("試験の束では、全ての行を満たす設定が読める（P-T2a の仮の拒否は P-T7・P-T8 が外した）", () => {
    const loaded = load(validMainnetRaw()) as { router: { environment: string } };
    expect(loaded.router.environment).toBe("mainnet");
    expect(parseMainnetRouterConfig(validMainnetRouterRaw(), TEST_MAINNET_SHAPE_CONSTANTS).environment).toBe("mainnet");
    // testnet の型の入口は、mainnet の検査を全て通した上で、testnet の型にしないために拒む。
    expect(caught(() => parseRouterConfig(validMainnetRouterRaw(), { constants: TEST_MAINNET_SHAPE_CONSTANTS, networks: KNOWN_NETWORKS })).message).toBe(mainnetConfigNotTestnetError().message);
    const deployment = loadDeploymentRuntimeConfig({ ...validMainnetRaw().env, ROUTER_CONFIG_PATH: CONFIG_PATH }, () => JSON.stringify(validMainnetRaw().document), { constants: TEST_MAINNET_SHAPE_CONSTANTS });
    expect(deployment.environment).toBe("mainnet");
  });

  test("仮の拒否の文言は、もうどこからも出ない（上流の一覧・上限）", () => {
    for (const pattern of [PENDING_REFUSAL, REMOVED_UPSTREAM_REFUSAL]) {
      let message = "";
      try {
        load(validMainnetRaw());
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).not.toMatch(pattern);
    }
  });
  test("試験の束は承認した値（STAGE_A_APPROVED）に試験用の origin と連絡先を足しただけ。束の名前に test を含む", () => {
    expect(TEST_MAINNET_SHAPE_CONSTANTS.id).toMatch(/test/);
    const shape = TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!;
    expect(shape.network).toBe("eip155:8453");
    expect(shape.chainId).toBe(8453);
    // bytecode の hash だけは、合成の chain の架空の code のもの（本番の値は、本物の code が無いと合わない）。
    expect(shape.usdc).toEqual({ asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", decimals: 6, domain: { name: "USD Coin", version: "2" }, expectedImplementation: "0x2Ce6311ddAE708829bc0784C967b7d77D19FD779", codeHashes: STUB_CODE_HASHES });
    // 承認した束（段階 A）は、P-T13a の 6 で読んで一致した proxy と実装の bytecode の hash を持つ（P-T13b の 12）。
    expect(STAGE_A_APPROVED.usdc.codeHashes).toEqual({
      proxy: "0xa6705a10bb756b5dea144591118be77d7af0c3eee3bf2dfe2583dcb0364fefab",
      implementation: "0x11b75a237997ab8328f65b2d5a55c10f0346d0a175741ed42ddf4f2c66b9e873",
    });
    expect(STUB_CODE_HASHES).not.toEqual(STAGE_A_APPROVED.usdc.codeHashes);
    expect(shape.fee).toEqual({ flat: "3000", bps: 0, min: "0" });
    expect(shape.limits).toEqual({ maxPurchases: 200, maxUpstreamAmount: "100000", maxInboundAmount: "103000", bucketMaxPerPurchase: "203000", bucketMaxTotal: "40600000" });
    expect(shape.handoverProfile).toEqual({ pay: "usdc", rail: "x402", entry: "usdc" });
    expect(shape.inboundFacilitator).toEqual({ kind: "x402", origin: TEST_FACILITATOR_ORIGIN, tokenEnv: "ROUTER_INBOUND_FACILITATOR_TOKEN" });
    expect(shape.refunds.policy).toBe("manual");
    expect({ ...shape, usdc: STAGE_A_APPROVED.usdc, inboundFacilitator: STAGE_A_APPROVED.inboundFacilitator, refunds: STAGE_A_APPROVED.refunds }).toEqual(STAGE_A_APPROVED);
  });

  test("検査済みの合成の設定（後の合成の試験用）は、表と束と fixture の生の設定に合う", () => {
    const config = syntheticMainnetRouterConfig();
    expect(config.inboundDomain).toEqual(eip3009DomainOfTable(KNOWN_NETWORKS, MAINNET_NETWORK, MAINNET_USDC));
    expect(config.profile).toBe(config.handover.profiles[0]);
    expect(config.profile.fee).toEqual(TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.fee);
    expect(config.profile.source.payTo).toBe(validMainnetRouterRaw()["handover"]["profiles"][0]["source"]["payTo"]);
    expect(syntheticMainnetRuntimeConfig().inboundFacilitator.url).toBe(TEST_FACILITATOR_ORIGIN);
    expect(JSON.stringify(syntheticMainnetRuntimeConfig())).not.toMatch(/test-inbound-facilitator-token|test-refund-operator-token|evidence-rpc/);
  });
});

describe("本番の束（P-T13 まで外さない拒否）", () => {
  test("production bundle refuses mainnet: env の中身を読む前に mainnet is not enabled", () => {
    const raw = validMainnetRaw();
    const read: string[] = [];
    const env = new Proxy({ ...raw.env, ROUTER_CONFIG_PATH: CONFIG_PATH } as Record<string, string | undefined>, {
      get(target, key) {
        if (typeof key === "string") read.push(key);
        return target[key as string];
      },
      ownKeys(target) {
        read.push("<ownKeys>");
        return Reflect.ownKeys(target);
      },
    });
    const readFile = (file: string): string => (file === CONFIG_PATH ? JSON.stringify(raw.document) : "");
    // 既定（束を渡さない）と、本番の束を明示した時。
    for (const options of [{}, { constants: PRODUCTION_DEPLOYMENT_CONSTANTS }]) {
      read.length = 0;
      expect(caught(() => loadRuntimeConfig(env, readFile, options)).message).toMatch(/mainnet is not enabled/);
      expect(read).toEqual(["ROUTER_CONFIG_PATH"]);
      read.length = 0;
      expect(caught(() => loadMainnetRuntimeConfig(env, readFile, options)).message).toMatch(/mainnet is not enabled/);
      expect(read).toEqual(["ROUTER_CONFIG_PATH"]);
      read.length = 0;
      expect(caught(() => loadDeploymentRuntimeConfig(env, readFile, options)).message).toMatch(/mainnet is not enabled/);
      expect(read).toEqual(["ROUTER_CONFIG_PATH"]);
    }
    expect(caught(() => parseRouterConfig(raw.document["router"])).message).toMatch(/mainnet is not enabled/);
    expect(caught(() => parseRouterConfig(raw.document["router"], { networks: KNOWN_NETWORKS })).message).toMatch(/mainnet is not enabled/);
    expect(caught(() => parseMainnetRouterConfig(raw.document["router"], PRODUCTION_DEPLOYMENT_CONSTANTS)).message).toMatch(/mainnet is not enabled/);
    // 設定の中身が壊れていても、本番の束では同じ拒否（中身を検査する前）。
    expect(caught(() => parseRouterConfig({ environment: "mainnet", nonsense: true })).message).toMatch(/mainnet is not enabled/);
  });

  test("本番の束は mainnet の形を持たない。束を選ぶ env・設定の欄は無い（設定の欄で束を指定すると知らない欄として拒む）", () => {
    expect(PRODUCTION_DEPLOYMENT_CONSTANTS.mainnetShape).toBeUndefined();
    expectRow((raw) => { raw.document["router"]["constants"] = "test-only-mainnet-shape"; }, /router\.constants is not a known field/);
  });

  test("router.environment の値は testnet か mainnet だけ", () => {
    expect(caught(() => parseRouterConfig({ ...validMainnetRouterRaw(), environment: "Mainnet" })).message).toMatch(/router\.environment must be "testnet" or "mainnet"/);
  });
});

describe("設計 §1.1 の表の各行（1 行だけを破る）", () => {
  test("1. router.routes は空", () => expectRow((raw) => { raw.document["router"]["routes"] = { r: {} }; }, /mainnet shape requires router\.routes to be empty/));
  test("1. router.routes は明示する（省けない）", () => expectRow((raw) => { delete raw.document["router"]["routes"]; }, /mainnet shape requires router\.routes to be present as an empty object/));
  test("1. mainnet の入口は印 environment \"mainnet\" を自分で求める（省略・testnet は別の文言）", () => {
    for (const marker of [undefined, "testnet"]) {
      const router = validMainnetRouterRaw();
      if (marker === undefined) delete router["environment"];
      else router["environment"] = marker;
      const pattern = /mainnet shape requires router\.environment "mainnet" \(omitted or "testnet" is a testnet config\)/;
      expect(caught(() => parseMainnetRouterConfig(router, TEST_MAINNET_SHAPE_CONSTANTS)).message).toMatch(pattern);
      const raw: Raw = validMainnetRaw();
      raw.document["router"] = router;
      expect(caught(() => loadMainnetRuntimeConfig({ ...raw.env, ROUTER_CONFIG_PATH: CONFIG_PATH }, () => JSON.stringify(raw.document), { constants: TEST_MAINNET_SHAPE_CONSTANTS })).message).toMatch(/loadMainnetRuntimeConfig requires router\.environment "mainnet"/);
      // 合成の入口（文書から直接）も同じ印を求める。
      expect(caught(() => mainnetRuntimeConfigOfDocument(raw.document, raw.env, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).message).toMatch(pattern);
    }
  });
  test.each(["dynamic", "private", "budget", "approvalTtlMs"])("1. router.%s は無い", (key) =>
    expectRow((raw) => { raw.document["router"][key] = key === "approvalTtlMs" ? 60_000 : {}; }, new RegExp(`mainnet shape forbids router\\.${key}$`)));

  test.each([...MAINNET_FORBIDDEN_ENV, "ROUTER_SUBETHA_EXACT_SOMETHING_NEW"])("2. 与えてはいけない env: %s", (name) =>
    expectRow((raw) => { raw.env[name] = "https://forbidden.example/value"; }, new RegExp(`mainnet shape forbids env ${name}$`)));
  test("2. 与えてはいけない env の一覧（SubEtha・subetha-exact・84532 の facilitator・MPP・Solana）", () => {
    expect([...MAINNET_FORBIDDEN_ENV].sort()).toEqual([
      "ROUTER_MPP_INBOUND_OFFER_SECONDS",
      "ROUTER_MPP_INBOUND_RPC_URL",
      "ROUTER_MPP_INBOUND_SECRET",
      "ROUTER_SOLANA_RPC_URL",
      "ROUTER_SUBETHA_EXACT_ETH_PRICE",
      "ROUTER_SUBETHA_EXACT_ETH_PRICE_AT",
      "ROUTER_SUBETHA_EXACT_FACILITATOR_URL",
      "ROUTER_SUBETHA_EXACT_OFFER_SECONDS",
      "ROUTER_SUBETHA_EXACT_SETTLE_FACILITATOR_URL",
      "ROUTER_SUBETHA_EXACT_SETTLE_TOKEN_FILE",
      "ROUTER_SUBETHA_EXACT_TOKEN_FILE",
      "ROUTER_SUBETHA_FACILITATOR_URL",
      "ROUTER_X402_INBOUND_FACILITATOR_URL",
    ]);
  });
  test("2. process の入力（tools/rails-entry.ts が読む名前と同じ）", () => {
    expect(MAINNET_FORBIDDEN_PROCESS_ENV).toEqual(["SUBETHA_OUTBOUND_MPP_KEY", "SUBETHA_TEMPO_RPC_URL", SOLANA_OUTBOUND_KEY_ENV]);
    expect(RAILS_ACTIVATION_ENV_NAME).toBe(RAILS_ACTIVATION_ENV);
  });
  test("2. 与えてはいけない process の入力: SUBETHA_OUTBOUND_MPP_KEY（MPP の送信鍵）", () =>
    expectRow((raw) => { raw.env["SUBETHA_OUTBOUND_MPP_KEY"] = "not-a-real-key"; }, /mainnet shape forbids env SUBETHA_OUTBOUND_MPP_KEY$/));
  test("2. 与えてはいけない process の入力: SUBETHA_TEMPO_RPC_URL（Tempo の RPC）", () =>
    expectRow((raw) => { raw.env["SUBETHA_TEMPO_RPC_URL"] = "https://rpc.tempo.example"; }, /mainnet shape forbids env SUBETHA_TEMPO_RPC_URL$/));
  test("2. 与えてはいけない process の入力: SUBETHA_OUTBOUND_SOLANA_KEY（Solana の送信鍵）", () =>
    expectRow((raw) => { raw.env["SUBETHA_OUTBOUND_SOLANA_KEY"] = "not-a-real-key"; }, /mainnet shape forbids env SUBETHA_OUTBOUND_SOLANA_KEY$/));
  test.each(["arc-in", "solana-out", " base-facilitator ", "not-a-token", " ", "\t"])("2. レールの有効化 SUBETHA_RAILS_ACTIVATION は空でなければ拒む: %s", (value) =>
    expectRow((raw) => { raw.env["SUBETHA_RAILS_ACTIVATION"] = value; }, /mainnet shape forbids env SUBETHA_RAILS_ACTIVATION with any rail/));
  test("2. 空の process の入力は無いのと同じ（何も有効にしない）", () => {
    const raw: Raw = validMainnetRaw();
    Object.assign(raw.env, { SUBETHA_OUTBOUND_MPP_KEY: "", SUBETHA_TEMPO_RPC_URL: "", SUBETHA_OUTBOUND_SOLANA_KEY: "", SUBETHA_RAILS_ACTIVATION: "" });
    expect(() => load(raw)).not.toThrow();
  });
  test("2. 合成レールでは読まない（ROUTER_ADAPTER_MODE=real だけ）", () => expectRow((raw) => { raw.env["ROUTER_ADAPTER_MODE"] = "synthetic"; }, /mainnet shape requires ROUTER_ADAPTER_MODE=real/));
  test.each(["synthetic", "subethaExact"])("2. 使わない節 %s は書けない", (key) => expectRow((raw) => { raw.document[key] = {}; }, new RegExp(`mainnet shape forbids the ${key} section`)));

  test("3. router.handover は必須", () => expectRow((raw) => { delete raw.document["router"]["handover"]; }, /mainnet shape requires router\.handover$/));
  test("3. プロファイルはちょうど 1 つ", () => expectRow((raw) => { raw.document["router"]["handover"]["profiles"].push({ ...profileOf(raw), id: "other" }); }, /mainnet shape requires exactly one handover profile/));
  test("3. プロファイルは pay usdc", () => expectRow((raw) => { profileOf(raw)["pay"] = "zusdc"; }, /mainnet shape: the handover profile must have pay "usdc"/));
  test("3. プロファイルは rail x402", () => expectRow((raw) => { profileOf(raw)["rail"] = "mpp"; }, /mainnet shape: the handover profile must have rail "x402"/));
  test("3. プロファイルは入口 usdc", () => expectRow((raw) => { profileOf(raw)["entry"] = "usdc-mpp"; }, /mainnet shape: the handover profile must have entry "usdc"/));

  test("4. 参照する network は表で mainnet（受信が testnet の network）", () =>
    expectRow((raw) => { profileOf(raw)["source"]["network"] = "eip155:84532"; }, /mainnet shape: handover\.profiles\[0\]\.source\.network is not a mainnet network in the network table/));
  test("4. 参照する network は表で mainnet（予算の区分が testnet の network）", () =>
    expectRow((raw) => { raw.document["router"]["handover"]["budget"]["buckets"][0]["network"] = "eip155:84532"; }, /mainnet shape: handover\.budget\.buckets\[0\]\.network is not a mainnet network in the network table/));
  test("4. 承認した network だけ（送信が Tempo mainnet）", () =>
    expectRow((raw) => { profileOf(raw)["destination"]["network"] = "eip155:4217"; }, /mainnet shape: handover\.profiles\[0\]\.destination\.network is not the approved network/));
  test("4. 資産の綴りは表と同じ（大文字小文字を区別する）", () =>
    expectRow((raw) => { profileOf(raw)["destination"]["asset"] = MAINNET_USDC.toLowerCase(); }, /mainnet shape: handover\.profiles\[0\]\.destination\.asset must be spelled exactly as in the network table/));
  test("4. 予算の区分の資産の綴りも表と同じ", () =>
    expectRow((raw) => { raw.document["router"]["handover"]["budget"]["buckets"][0]["asset"] = MAINNET_USDC.toLowerCase(); }, /mainnet shape: handover\.budget\.buckets\[0\]\.asset must be spelled exactly as in the network table/));

  test("5. 手数料の決まりは承認した値（固定の額）", () => expectRow((raw) => { profileOf(raw)["fee"]["flat"] = "2000"; }, /mainnet shape: handover\.profiles\[0\]\.fee must equal the approved fee rule/));
  test("5. 手数料の決まりは承認した値（率）", () => expectRow((raw) => { profileOf(raw)["fee"]["bps"] = 10; }, /mainnet shape: handover\.profiles\[0\]\.fee must equal the approved fee rule/));
  test("5. 手数料の決まりは承認した値（最低額だけが違う）", () => expectRow((raw) => { profileOf(raw)["fee"]["min"] = "1"; }, /mainnet shape: handover\.profiles\[0\]\.fee must equal the approved fee rule/));

  test("6. handover.upstreams は必須（中身の検査は P-T7）", () => expectRow((raw) => { delete raw.document["router"]["handover"]["upstreams"]; }, /mainnet shape requires handover\.upstreams/));
  test("6. 受信の証拠の設定は必須", () => expectRow((raw) => { delete raw.document["x402"]["inboundEvidence"]; }, /mainnet shape requires exactly x402\.inboundEvidence\["eip155:8453"\]/));
  test("6. 受信の証拠の設定の欄の形", () => expectRow((raw) => { raw.document["x402"]["inboundEvidence"][MAINNET_NETWORK]["pollMs"] = 0; }, /mainnet shape: x402\.inboundEvidence\.pollMs must be a positive integer/));
  test("6. 受信の証拠: searchReserveMs < budgetMs", () => expectRow((raw) => { raw.document["x402"]["inboundEvidence"][MAINNET_NETWORK]["searchReserveMs"] = 30_000; }, /searchReserveMs must be less than budgetMs/));
  test("6. 受信の証拠: maxAncestryBlocks は確認の深さより小さくてよい（深い祖先は履歴の contract で読む。P-T13b の 3b）。上限は 64", () => {
    for (const depth of [1, 4, 18, 64]) {
      const raw: Raw = validMainnetRaw();
      raw.document["x402"]["inboundEvidence"][MAINNET_NETWORK]["maxAncestryBlocks"] = depth;
      expect(load(raw)).toMatchObject({ inboundEvidence: { maxAncestryBlocks: depth } });
    }
    expectRow((raw) => { raw.document["x402"]["inboundEvidence"][MAINNET_NETWORK]["maxAncestryBlocks"] = 65; }, /maxAncestryBlocks must be at most 64/);
    expectRow((raw) => { raw.document["x402"]["inboundEvidence"][MAINNET_NETWORK]["maxAncestryBlocks"] = 0; }, /maxAncestryBlocks must be a positive integer/);
  });
  test("6. 受信の証拠: witnessLogWindowBlocks は必須で、logWindowBlocks 以上、探索の回数は 32 回まで", () => {
    expect(load(validMainnetRaw())).toMatchObject({ inboundEvidence: { witnessLogWindowBlocks: 12_000, logWindowBlocks: 2_000, maxAncestryBlocks: 4 } });
    expectRow((raw) => { delete raw.document["x402"]["inboundEvidence"][MAINNET_NETWORK]["witnessLogWindowBlocks"]; }, /witnessLogWindowBlocks must be a positive integer/);
    expectRow((raw) => { raw.document["x402"]["inboundEvidence"][MAINNET_NETWORK]["witnessLogWindowBlocks"] = 1_999; }, /witnessLogWindowBlocks must be at least logWindowBlocks/);
    expectRow((raw) => { raw.document["x402"]["inboundEvidence"][MAINNET_NETWORK]["witnessLogWindowBlocks"] = 16_000; }, /witnessLogWindowBlocks needs more than 32 log reads/);
    const edge: Raw = validMainnetRaw();
    edge.document["x402"]["inboundEvidence"][MAINNET_NETWORK]["witnessLogWindowBlocks"] = 15_999;
    expect(load(edge)).toMatchObject({ inboundEvidence: { witnessLogWindowBlocks: 15_999 } });
  });
  test("6. 受信の証拠: expectedImplementation は承認した USDC の実装", () =>
    expectRow((raw) => { raw.document["x402"]["inboundEvidence"][MAINNET_NETWORK]["expectedImplementation"] = "0x" + "12".repeat(20); }, /expectedImplementation must be the approved USDC implementation/));
  test("6. 受信の証拠: expectedImplementation は境界で小文字に揃う（記録の型が小文字を求める）", () => {
    const implementation = TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.usdc.expectedImplementation;
    expect(implementation).not.toBe(implementation.toLowerCase());
    const shape = TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!;
    for (const spelled of [implementation, implementation.toLowerCase(), implementation.toUpperCase().replace("0X", "0x")]) {
      const raw: Raw = validMainnetRaw();
      raw.document["x402"]["inboundEvidence"][MAINNET_NETWORK]["expectedImplementation"] = spelled;
      expect(parseMainnetInboundEvidence(raw.document["x402"]["inboundEvidence"], shape).expectedImplementation).toBe(implementation.toLowerCase());
      // 全体の読み込みも、この綴りで通る。
      expect(() => load(raw)).not.toThrow();
    }
    expect(syntheticMainnetRuntimeConfig().inboundEvidence.expectedImplementation).toBe(implementation.toLowerCase());
  });
  test("6. 受信の証拠の RPC の env は必須", () => expectRow((raw) => { delete raw.env["ROUTER_INBOUND_EVIDENCE_RPC_URL"]; }, /mainnet shape requires ROUTER_INBOUND_EVIDENCE_RPC_URL/));
  test("6. journal の配備の id は必須（32 字の小文字の hex）", () => expectRow((raw) => { raw.document["router"]["deploymentId"] = "0123456789ABCDEF0123456789ABCDEF"; }, /mainnet shape requires router\.deploymentId/));

  test("7. 返金の方針は manual（無い）", () => expectRow((raw) => { delete raw.document["router"]["refunds"]; }, /mainnet shape requires router\.refunds\.policy "manual"/));
  test("7. 返金の方針は manual（none）", () => expectRow((raw) => { raw.document["router"]["refunds"] = { policy: "none" }; }, /mainnet shape requires router\.refunds\.policy "manual"/));
  test("7. 返金の連絡先は承認した値", () => expectRow((raw) => { raw.document["router"]["refunds"]["contact"] = "someone-else@example.invalid"; }, /mainnet shape: router\.refunds\.contact must be the approved contact/));

  test("8. 返金の運用者の口の port は必須", () => expectRow((raw) => { delete raw.env["ROUTER_REFUND_OPERATOR_PORT"]; }, /mainnet shape requires ROUTER_REFUND_OPERATOR_PORT$/));
  test("8. 返金の運用者の口の token は必須（32 バイト以上）", () => expectRow((raw) => { raw.env["ROUTER_REFUND_OPERATOR_TOKEN"] = "short"; }, /mainnet shape requires ROUTER_REFUND_OPERATOR_TOKEN/));

  test("9. 公開の origin は必須（canonical に落ちない）", () => expectRow((raw) => { delete raw.env["ROUTER_X402_ENTRY_BASE_URL"]; }, /mainnet shape requires ROUTER_X402_ENTRY_BASE_URL/));
  test("9. 公開の origin は https（loopback でない http も受けない。scheme だけの違反）", () => expectRow((raw) => { raw.env["ROUTER_X402_ENTRY_BASE_URL"] = "http://router.example"; }, /ROUTER_X402_ENTRY_BASE_URL must be an https origin that is not loopback/));
  test.each(["https://127.0.0.1", "https://127.0.0.2", "https://127.255.0.9:8443", "https://localhost", "https://api.localhost", "https://localhost.", "https://api.localhost.", "https://127.0.0.1.","https://[::1]", "https://[::ffff:127.0.0.1]"])("9. 公開の origin は loopback の全体を受けない（https でも。loopback だけの違反）: %s", (origin) =>
    expectRow((raw) => { raw.env["ROUTER_X402_ENTRY_BASE_URL"] = origin; }, /ROUTER_X402_ENTRY_BASE_URL must be an https origin that is not loopback/));
  test("9. Router の listen は loopback", () => expectRow((raw) => { raw.env["ROUTER_HTTP_HOST"] = "0.0.0.0"; }, /mainnet shape: ROUTER_HTTP_HOST must be a loopback address/));

  // 10（上限）: 詳しい場合は tests/unit/mainnet-limits.test.ts（タスク P-T8）。
  test("10. 上限は承認した値から計算した値（件数）", () => expectRow((raw) => { raw.document["router"]["handover"]["budget"]["maxPurchases"] = 201; }, /mainnet shape: the approved limits do not hold \(handover\.budget\.maxPurchases\)/));
  test("10. 上限は承認した値から計算した値（区分の通算）", () => expectRow((raw) => { raw.document["router"]["handover"]["budget"]["buckets"][0]["maxTotal"] = "40600001"; }, /mainnet shape: the approved limits do not hold \(handover\.budget\.buckets\[0\]\.maxTotal\)/));
  test("10. 上限は承認した値から計算した値（1 件の上流の額）", () => expectRow((raw) => { profileOf(raw)["maxUpstreamAmount"] = "100001"; }, /mainnet shape: the approved limits do not hold \(handover\.profiles\[0\]\.maxUpstreamAmount\)/));
  test("11. 受信の facilitator は必須（無い）", () => expectRow((raw) => { delete raw.document["x402"]["inboundFacilitators"]; }, /mainnet shape requires exactly x402\.inboundFacilitators\["eip155:8453"\]/));
  test("11. 受信の facilitator はちょうど 1 つ（2 つ目がある）", () =>
    expectRow((raw) => { raw.document["x402"]["inboundFacilitators"]["eip155:84532"] = { kind: "x402", url: TEST_FACILITATOR_ORIGIN }; }, /mainnet shape requires exactly x402\.inboundFacilitators\["eip155:8453"\]/));
  test("11. 受信の facilitator の種類は表と束の x402", () =>
    expectRow((raw) => { raw.document["x402"]["inboundFacilitators"][MAINNET_NETWORK]["kind"] = "circle"; }, /mainnet shape: the inbound facilitator kind must be "x402"/));
  test.each([
    ["path の秘密", `${TEST_FACILITATOR_ORIGIN}/secret-token`],
    ["正規化で消える path（/secret/..）", `${TEST_FACILITATOR_ORIGIN}/secret/..`],
    ["正規化で消える path（/./）", `${TEST_FACILITATOR_ORIGIN}/./`],
    ["query", `${TEST_FACILITATOR_ORIGIN}/?token=x`],
    ["空の query", `${TEST_FACILITATOR_ORIGIN}?`],
    ["fragment", `${TEST_FACILITATOR_ORIGIN}#token`],
    ["userinfo", "http://user:pass@127.0.0.1:18402"],
    ["origin の綴り違い（大文字）", "HTTP://127.0.0.1:18402"],
  ])("11. 受信の facilitator の URL は承認した origin の綴りそのもの: %s", (_name, url) =>
    expectRow((raw) => { raw.document["x402"]["inboundFacilitators"][MAINNET_NETWORK]["url"] = url; }, /the inbound facilitator URL must not carry a path, query, fragment or userinfo/));
  test("11. 受信の facilitator の URL は末尾の / 1 つまで受ける（承認した origin と同じ）", () => {
    const raw: Raw = validMainnetRaw();
    raw.document["x402"]["inboundFacilitators"][MAINNET_NETWORK]["url"] = `${TEST_FACILITATOR_ORIGIN}/`;
    expect(() => load(raw)).not.toThrow();
  });
  test("11. 受信の facilitator は束の loopback の origin（https の外部の URL は起動時に拒む）", () =>
    expectRow((raw) => { raw.document["x402"]["inboundFacilitators"][MAINNET_NETWORK]["url"] = "https://facilitator.example"; }, /the inbound facilitator URL must be the approved loopback origin/));
  test("11. 受信の facilitator は束の loopback の origin（別の port）", () =>
    expectRow((raw) => { raw.document["x402"]["inboundFacilitators"][MAINNET_NETWORK]["url"] = "http://127.0.0.1:18403"; }, /the inbound facilitator URL must be the approved loopback origin/));
  test("11. 受信の facilitator の token の env は必須", () => expectRow((raw) => { delete raw.env["ROUTER_INBOUND_FACILITATOR_TOKEN"]; }, /mainnet shape requires ROUTER_INBOUND_FACILITATOR_TOKEN/));

  test("§1.3 EIP-3009 の domain: 表に domain の無い受信の資産は起動しない", () =>
    expectRow(() => {}, /mainnet shape: the x402 inbound asset has no EIP-712 domain in the network table/, tableWithMainnetDomain(undefined)));
  test("§1.3 domain mismatch: プロファイルの tokenDomain が表と違う", () =>
    expectRow((raw) => { profileOf(raw)["destination"]["tokenDomain"] = { name: "USDC", version: "2" }; }, /domain mismatch/));
  test("§1.3 domain mismatch: 表の domain が承認した値と違う", () =>
    expectRow((raw) => { profileOf(raw)["destination"]["tokenDomain"] = { name: "USDC", version: "2" }; }, /domain mismatch between the network table and the approved constants/, tableWithMainnetDomain({ name: "USDC", version: "2" })));

  test("4. 表で束の network が mainnet でない表（試験の表を testnet に倒した場合）は拒む", () =>
    expectRow(() => {}, /source\.network is not a mainnet network in the network table/, KNOWN_NETWORKS.map((entry) => ({ ...entry, environment: "testnet" as const }))));
});

describe("testnet の設定（mixed networks と、結果が変わらないこと）", () => {
  const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
  const PATHUSD = "0x20c0000000000000000000000000000000000000";
  const RECEIVER = "0xF88b0f34B0d76a9f55cec6D015eC1dE849De6405";
  function testnetRouter(sourceNetwork = "eip155:84532", sourceAsset = USDC): Json {
    return {
      approvalTtlMs: 60_000,
      routes: {
        r: {
          routeId: "r",
          canonicalPath: "/v1/routes/r/resource",
          rail: "mpp",
          sourceRail: "x402",
          source: { amount: "10000", asset: sourceAsset, decimals: 6, network: sourceNetwork, payTo: RECEIVER },
          destination: { scheme: "tempo/charge", network: "eip155:42431", asset: PATHUSD, payTo: "0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1" },
        },
      },
      budget: { maxPurchases: 10, buckets: [{ network: "eip155:84532", asset: USDC, maxTotal: "100000", maxPerPurchase: "10000" }] },
    };
  }

  test("mixed networks: testnet の設定が表で mainnet の network を参照したら拒む（本番の表と試験の表の両方。testnet を明示しても同じ）", () => {
    for (const networks of [KNOWN_NETWORKS, TEST_NETWORKS]) {
      expect(caught(() => parseRouterConfig(testnetRouter(MAINNET_NETWORK, MAINNET_USDC), { networks })).message).toMatch(/routes\.r\.source\.network is a mainnet network in a testnet config \(mixed networks/);
      expect(caught(() => parseRouterConfig({ ...testnetRouter(MAINNET_NETWORK, MAINNET_USDC), environment: "testnet" }, { networks })).message).toMatch(/mixed networks/);
    }
    // 表を渡さない解析（`tools/refunds.ts` など）も本番の表で照らして拒む（任意にしない）。
    expect(caught(() => parseRouterConfig(testnetRouter(MAINNET_NETWORK, MAINNET_USDC))).message).toMatch(/routes\.r\.source\.network is a mainnet network in a testnet config \(mixed networks/);
    expect(caught(() => parseRouterConfig({ ...testnetRouter(MAINNET_NETWORK, MAINNET_USDC), environment: "testnet" })).message).toMatch(/mixed networks/);
  });

  // 1 か所だけ mainnet の network を名指す設定。基準の設定（mutate なし）は通ることを先に確かめる。
  const SEPOLIA = "eip155:84532";
  const TEMPO_MAINNET_ASSET = "0x20C000000000000000000000b9537d11c60E8b50";
  const x402Destination = (network = SEPOLIA, asset = USDC): Json => ({ scheme: "exact", network, asset, decimals: 6, tokenDomain: network === MAINNET_NETWORK ? { name: "USD Coin", version: "2" } : { name: "USDC", version: "2" } });
  const bucketOf = (network: string, asset: string): Json => ({ network, asset, maxTotal: "1000000", maxPerPurchase: "20000" });
  const FAKE_BIN = path.resolve(import.meta.dirname, "../fixtures/private/fake-delivery.mjs");
  function fullTestnetRouter(): Json {
    const dynamicProfile = (profileId: string): Json => ({ profileId, sourceRail: "x402", source: { network: SEPOLIA, asset: USDC, decimals: 6, payTo: RECEIVER }, rail: "x402", destination: x402Destination(), par: true, maxUpstreamAmount: "10000", fee: { flat: "1000", bps: 0, min: "1000" } });
    return {
      ...testnetRouter(),
      dynamic: { enabled: true, profiles: { d1: dynamicProfile("d1"), "priv-x402": dynamicProfile("priv-x402") }, budget: { maxPurchases: 50, buckets: [bucketOf(SEPOLIA, USDC)] }, denyHosts: [] },
      private: { deliveryBin: FAKE_BIN, deliveryBinSha256: sha256File(FAKE_BIN), srsPath: FAKE_BIN, srsSha256: sha256File(FAKE_BIN), profiles: ["priv-x402"] },
      handover: {
        profiles: [{ id: "ho-usdc", pay: "usdc", sourceRail: "x402", source: { network: SEPOLIA, asset: USDC, decimals: 6, payTo: "0x00000000000000000000000000000000000C0FFE" }, destination: x402Destination(), maxUpstreamAmount: "10000", fee: { flat: "1000", bps: 0, min: "1000" } }],
        budget: { maxPurchases: 20, buckets: [bucketOf(SEPOLIA, USDC)] },
        limits: { maxUnsettledPromotionsPerDay: 5 },
        acceptSeconds: 120,
        issueGraceMs: 60_000,
        minCredentialLifetimeMs: 40_000,
        vaultDir: "runtime/handover-vault",
        maxStoredCredentials: 64,
        maxStoredBytes: 1_048_576,
      },
    };
  }
  test("基準: 全ての節（静的 route・動的・秘匿・この口）を持つ testnet の設定は、表なしでも本番の表でも通る", () => {
    expect(parseRouterConfig(fullTestnetRouter()).handover?.profiles).toHaveLength(1);
    expect(Object.keys(parseRouterConfig(fullTestnetRouter(), { networks: KNOWN_NETWORKS }).dynamic?.profiles ?? {})).toEqual(["d1", "priv-x402"]);
  });
  test.each<[string, (router: Json) => void, RegExp]>([
    ["静的 route の送信", (r) => { r["routes"]["r"]["destination"] = { ...r["routes"]["r"]["destination"], network: "eip155:4217", asset: TEMPO_MAINNET_ASSET }; }, /routes\.r\.destination\.network is a mainnet network/],
    ["静的予算の区分", (r) => { r["budget"]["buckets"].push(bucketOf(MAINNET_NETWORK, MAINNET_USDC)); }, /^router config invalid: budget\.buckets\[1\]\.network is a mainnet network/],
    ["動的プロファイルの送信", (r) => { r["dynamic"]["profiles"]["d1"]["destination"] = x402Destination(MAINNET_NETWORK, MAINNET_USDC); }, /dynamic\.profiles\.d1\.destination\.network is a mainnet network/],
    ["動的予算の区分", (r) => { r["dynamic"]["budget"]["buckets"].push(bucketOf(MAINNET_NETWORK, MAINNET_USDC)); }, /dynamic\.budget\.buckets\[1\]\.network is a mainnet network/],
    ["秘匿のプロファイルの送信（秘匿のプロファイルは動的プロファイル）", (r) => { r["dynamic"]["profiles"]["priv-x402"]["destination"] = x402Destination(MAINNET_NETWORK, MAINNET_USDC); }, /dynamic\.profiles\.priv-x402\.destination\.network is a mainnet network/],
    ["この口のプロファイルの送信", (r) => { r["handover"]["profiles"][0]["destination"] = x402Destination(MAINNET_NETWORK, MAINNET_USDC); }, /handover\.profiles\[0\]\.destination\.network is a mainnet network/],
    ["この口の予算の区分", (r) => { r["handover"]["budget"]["buckets"].push(bucketOf(MAINNET_NETWORK, MAINNET_USDC)); }, /handover\.budget\.buckets\[1\]\.network is a mainnet network/],
  ])("mixed networks（1 か所だけ）: %s", (_name, mutate, pattern) => {
    const router = fullTestnetRouter();
    mutate(router);
    expect(caught(() => parseRouterConfig(router)).message).toMatch(pattern);
    expect(caught(() => parseRouterConfig(router, { networks: KNOWN_NETWORKS })).message).toMatch(pattern);
    expect(caught(() => parseRouterConfig(router, { networks: TEST_NETWORKS })).message).toMatch(pattern);
  });

  describe("loadRuntimeConfig（golden の none を 1 か所だけ変える）", () => {
    const loadNone = (mutate: (document: Json) => void, mode?: "real" | "synthetic"): unknown => {
      const { config, childEnv } = golden("none");
      mutate(config);
      const env = { ...childEnv, ...(mode === undefined ? {} : { ROUTER_ADAPTER_MODE: mode }), ROUTER_CONFIG_PATH: CONFIG_PATH };
      return loadRuntimeConfig(env, (file) => (file === CONFIG_PATH ? JSON.stringify(config) : ""), { networks: TEST_NETWORKS });
    };
    test("基準（mutate なし）は real で通る", () => expect(loadNone(() => {})).toHaveProperty("router"));
    test.each<[string, (document: Json) => void, RegExp]>([
      ["静的予算の区分", (d) => { d["router"]["budget"]["buckets"].push(bucketOf(MAINNET_NETWORK, MAINNET_USDC)); }, /^router config invalid: budget\.buckets\[\d+\]\.network is a mainnet network in a testnet config/],
      ["動的予算の区分", (d) => { d["router"]["dynamic"]["budget"]["buckets"].push(bucketOf(MAINNET_NETWORK, MAINNET_USDC)); }, /dynamic\.budget\.buckets\[\d+\]\.network is a mainnet network in a testnet config/],
      ["使わない受信の facilitator の鍵（eip155:8453）", (d) => { d["x402"] = { ...(d["x402"] ?? {}), inboundFacilitators: { ...(d["x402"]?.["inboundFacilitators"] ?? {}), [MAINNET_NETWORK]: { kind: "x402", url: "https://facilitator.example" } } }; }, /x402\.inboundFacilitators\[#\d+\] is a mainnet network in a testnet config/],
    ])("real モードは拒む: %s", (_name, mutate, pattern) => {
      expect(caught(() => loadNone(mutate)).message).toMatch(pattern);
      expect(caught(() => loadNone(mutate, "real")).message).toMatch(pattern);
    });
    test("例外は無い: ROUTER_ADAPTER_MODE=synthetic も拒む（本番の入口の道: 表を注入しない。試験の表を渡しても同じ）。基準の合成の設定は読む", () => {
      const syntheticSection = (d: Json): void => {
        d["synthetic"] = { facilitatorUrl: "http://127.0.0.1:1", upstreams: Object.fromEntries(Object.keys(d["router"]["routes"]).map((id) => [id, `http://127.0.0.1:1/${id}`])) };
      };
      const mixed = (d: Json): void => {
        syntheticSection(d);
        d["router"]["budget"]["buckets"].push(bucketOf(MAINNET_NETWORK, MAINNET_USDC));
      };
      const pattern = /budget\.buckets\[\d+\]\.network is a mainnet network in a testnet config \(mixed networks are not allowed/;
      const productionEntry = (mutate: (d: Json) => void): unknown => {
        const { config, childEnv } = golden("none");
        mutate(config);
        // 本番の入口と同じ: options なし（本番の表、本番の束）。
        return loadRuntimeConfig({ ...childEnv, ROUTER_ADAPTER_MODE: "synthetic", ROUTER_CONFIG_PATH: CONFIG_PATH }, (file) => (file === CONFIG_PATH ? JSON.stringify(config) : ""));
      };
      expect((productionEntry(syntheticSection) as Json)["adapterMode"]).toBe("synthetic");
      expect(caught(() => productionEntry(mixed)).message).toMatch(pattern);
      expect(caught(() => loadNone(mixed, "synthetic")).message).toMatch(pattern);
      expect(caught(() => loadNone(mixed, "real")).message).toMatch(pattern);
      // 合成でも x402 の節の鍵を照らす（節そのものは合成では読まない）。
      expect(caught(() => productionEntry((d) => { syntheticSection(d); d["x402"] = { inboundEvidence: { [MAINNET_NETWORK]: {} } }; })).message).toMatch(/x402\.inboundEvidence\[#1\] is a mainnet network in a testnet config/);
    });
    test("x402.inboundEvidence の鍵（testnet は節を読まない）: mainnet の鍵は real で拒む。testnet の鍵・節なしは今のまま", () => {
      const evidence = validMainnetRaw().document["x402"]["inboundEvidence"];
      expect(caught(() => loadNone((d) => { d["x402"] = { ...(d["x402"] ?? {}), inboundEvidence: evidence }; })).message).toMatch(/x402\.inboundEvidence\[#1\] is a mainnet network in a testnet config \(mixed networks are not allowed/);
      expect(loadNone((d) => { d["x402"] = { ...(d["x402"] ?? {}), inboundEvidence: { "eip155:84532": evidence[MAINNET_NETWORK] } }; })).toHaveProperty("router");
      expect(loadNone(() => {})).toHaveProperty("router");
    });
    test("testnetRuntimeConfigOfDocument を直接呼んでも、印 mainnet の文書は読まない（本番の束は mainnet is not enabled が先）", () => {
      const { config, childEnv } = golden("none");
      const marked = { ...config, router: { ...config["router"], environment: "mainnet" } };
      expect(caught(() => testnetRuntimeConfigOfDocument(marked, childEnv, {})).message).toMatch(/mainnet is not enabled in this build/);
      expect(caught(() => testnetRuntimeConfigOfDocument(marked, childEnv, { constants: TEST_MAINNET_SHAPE_CONSTANTS, networks: TEST_NETWORKS })).message).toBe(mainnetConfigNotTestnetError().message);
      expect(testnetRuntimeConfigOfDocument(config, childEnv, { networks: TEST_NETWORKS })).toHaveProperty("router");
    });
  });

  test("environment を省いた結果と testnet を明示した結果は同じで、結果に environment の欄を足さない。束を渡しても同じ", () => {
    const omitted = parseRouterConfig(testnetRouter(), { networks: KNOWN_NETWORKS });
    expect(omitted).not.toHaveProperty("environment");
    expect(parseRouterConfig({ ...testnetRouter(), environment: "testnet" }, { networks: KNOWN_NETWORKS })).toEqual(omitted);
    expect(parseRouterConfig(testnetRouter(), { networks: KNOWN_NETWORKS, constants: TEST_MAINNET_SHAPE_CONSTANTS })).toEqual(omitted);
  });

  const golden = (name: string): Json => JSON.parse(readFileSync(path.join(import.meta.dirname, "../fixtures/config-golden", `${name}.json`), "utf8"));

  test.each(["public", "public-pre-evm", "none", "public-exact"])("golden の入力（%s）の testnet の読み込みは、束にも無関係な mainnet の env にも依らない", (name) => {
    const { config, childEnv } = golden(name);
    const run = (env: Record<string, string | undefined>, options: { constants?: DeploymentConstants } = {}): unknown =>
      loadRuntimeConfig({ ...childEnv, ...env, ROUTER_CONFIG_PATH: CONFIG_PATH }, (file) => (file === CONFIG_PATH ? JSON.stringify(config) : ""), { networks: TEST_NETWORKS, ...options });
    const baseline = run({});
    expect(baseline).toHaveProperty("router");
    expect((baseline as Json)["router"]).not.toHaveProperty("environment");
    const unrelated = {
      ROUTER_INBOUND_FACILITATOR_TOKEN: "unrelated-mainnet-token-0123456789abcdef",
      ROUTER_INBOUND_EVIDENCE_RPC_URL: "https://evidence-rpc.example/v1/unrelated",
      SUBETHA_MAINNET_PUBLIC: "1",
      SUBETHA_MAINNET_FIRST_ROUTE: "1",
      SUBETHA_X402_OUTBOUND_NETWORK: "eip155:8453",
      SUBETHA_TEMPO_MAINNET_RPC_URL: "https://rpc.tempo.example",
    };
    expect(run(unrelated)).toEqual(baseline);
    expect(run({}, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toEqual(baseline);
    expect(run(unrelated, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toEqual(baseline);
  });
});

describe("EIP-3009 の domain は表が権威（設計 §1.3）", () => {
  test("8453 の USDC は表の USD Coin／2、84532 は USDC／2（今と同じ）。domain の無い資産・知らない network は undefined", () => {
    expect(eip3009DomainOfTable(KNOWN_NETWORKS, MAINNET_NETWORK, MAINNET_USDC)).toEqual({ name: "USD Coin", version: "2", chainId: 8453, verifyingContract: MAINNET_USDC });
    expect(eip3009DomainOfTable(KNOWN_NETWORKS, "eip155:84532", "0x036cbd53842c5426634e7929541ec2318f3dcf7e")).toEqual({ name: "USDC", version: "2", chainId: 84532, verifyingContract: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" });
    expect(eip3009DomainOfTable(KNOWN_NETWORKS, "eip155:4217", "0x20C000000000000000000000b9537d11c60E8b50")).toBeUndefined();
    expect(eip3009DomainOfTable(KNOWN_NETWORKS, "eip155:1", MAINNET_USDC)).toBeUndefined();
  });

  test("表の environment: 8453 と 4217 が mainnet、ほかは testnet", () => {
    expect(KNOWN_NETWORKS.filter((entry) => entry.environment === "mainnet").map((entry) => entry.network).sort()).toEqual(["eip155:4217", "eip155:8453"]);
    expect(KNOWN_NETWORKS.every((entry) => entry.environment === "mainnet" || entry.environment === "testnet")).toBe(true);
  });
});

describe("受取先の除外（設計 §1.4。純粋関数、つなぎ込みは P-T2b）", () => {
  // 英字を含む大文字小文字の混じる hex（EIP-55）。小文字に揃えなければ一致しない組で試す。
  const SIGNER_BASE = "0xfeDcbaFEdcBaFEDcbAfedcBAfeDCBAFeDCBafEdc";
  const SIGNER_OTHER_NETWORK = "0xBEeFbeefbEefbeEFbeEfbEEfBEeFbeEfBeEfBeef";
  const SECOND_RECIPIENT = "0xCAfEcAfeCAfECaFeCaFecaFecaFECafECafeCaFe";

  test("この口の受取先は、Router が持つ全ての EVM の署名者と違う（network を問わない、大文字小文字を問わない）", () => {
    expect(checkMainnetHandoverRecipients([TEST_HANDOVER_RECIPIENT], [SIGNER_BASE, SIGNER_OTHER_NETWORK])).toEqual({ ok: true });
    // 受取先は小文字、署名者は EIP-55（綴りが違う同じアドレス）。
    expect(checkMainnetHandoverRecipients([SIGNER_OTHER_NETWORK.toLowerCase()], [SIGNER_BASE, SIGNER_OTHER_NETWORK])).toEqual({ ok: false, reason: "handover_recipient_is_signer" });
    // 受取先は EIP-55、署名者は小文字。
    expect(checkMainnetHandoverRecipients([TEST_HANDOVER_RECIPIENT], [TEST_HANDOVER_RECIPIENT.toLowerCase()])).toEqual({ ok: false, reason: "handover_recipient_is_signer" });
    expect(checkMainnetHandoverRecipients([TEST_HANDOVER_RECIPIENT, SIGNER_BASE], [SIGNER_BASE.toLowerCase()])).toEqual({ ok: false, reason: "handover_recipient_is_signer" });
  });

  test("上流の payTo として受けない集合に、全てのプロファイルの受取先が入る（小文字・重複なし）", () => {
    const profile = syntheticMainnetRouterConfig().profile;
    expect(profile.source.payTo).toBe(TEST_HANDOVER_RECIPIENT);
    const second = { source: { ...profile.source, payTo: SECOND_RECIPIENT } };
    const noPayTo = { source: { network: "eip155:84532", asset: "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f", decimals: 6 } };
    expect(mainnetUnacceptedPayToOf([profile, second, noPayTo], [SIGNER_BASE, TEST_HANDOVER_RECIPIENT.toLowerCase()])).toEqual([
      SIGNER_BASE.toLowerCase(),
      TEST_HANDOVER_RECIPIENT.toLowerCase(),
      SECOND_RECIPIENT.toLowerCase(),
    ]);
  });
});
