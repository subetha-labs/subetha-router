/**
 * 84532（Base Sepolia）の試験の束と、mainnet の形の起動側のプロセスの harness（**試験専用**。`docs/mainnet-public-i1-design.md` §6、タスク P-T11。P-T14 のため）。
 *
 * - `baseSepoliaShapeConstantsOf(port)`: 試験の入口だけが差し込める束。承認した値（`STAGE_A_APPROVED`）の network・chain id・USDC を 84532 のものに
 *   替えたもの（上限・手数料・gas の方針・プロファイルの形は同じ）。受信の facilitator の origin の port は試験が選ぶ（並列の試験で衝突しないように）。
 *   承認した実装は P-T14a で読んだ値（P-T14b の b2 で合成の値から替えた）。
 * - `TEST_BASE_SEPOLIA_SHAPE_NETWORKS`: 本番の表の 84532 の行だけを種別 `mainnet` にした写し。mainnet の形の守り（表の種別・資産の綴り・domain の照合）を
 *   84532 でそのまま動かすため（testnet の設定と混ぜる試験には使わない）。
 * - process の harness（このファイルを直接起動した時だけ）: 起動側の env（`SUBETHA_MAINNET_*` の試験の値）から計画を作り、journal を初期化して、
 *   `startMainnetShapeHostForTest`（本番と同じ組み立て）で、試験の Router の子（`mainnet-shape-router-process.ts`）と facilitator の子
 *   （`mainnet-shape-facilitator-process.ts`）を起動する。listen したら `{"event":"listening",...}` を 1 行出す。
 * - P-T12: `MAINNET_SHAPE_TEST_BUNDLE=8453` なら Base mainnet の試験の束（`baseMainnetShapeConstantsOf`。本番の表の 8453 の行をそのまま使う）。
 *   `MAINNET_SHAPE_TEST_FACILITATOR=real` なら facilitator の子は本物の facilitator の試験の入口（`mainnet-shape-real-facilitator-process.ts`。
 *   本物の核は 8453 だけを受ける）。どちらも無ければ P-T11 のまま（84532 の束・偽物の facilitator）。
 *
 * **本物の RPC への transport・本物の鍵・送信はどこにも無い**（P-T11 と P-T12 は本物の送信ができない。84532 の本物の transport に結び付けるのは P-T14 の
 * 承認の後の別の入口）。`src/`・`tools/` はこの module を import しない（試験で固定する）。
 */
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { loadMainnetRuntimeConfig } from "../../src/config-mainnet.js";
import { PRODUCTION_DEPLOYMENT_CONSTANTS, STAGE_A_APPROVED, type DeploymentConstants } from "../../src/deployment-constants.js";
import { KNOWN_NETWORKS, type KnownNetwork } from "../../src/shared/networks.js";
import { initMainnetJournal } from "../../tools/journal-init.js";
import { RAILS_NONE } from "../../tools/remote-mcp-config.js";
import { hostPlanOf, startMainnetShapeHostForTest, type HostOptions } from "../../tools/remote-mcp.js";
import { STUB_CODE_HASHES } from "./chain-rpc.js";
import { TEST_REFUND_CONTACT } from "./mainnet-shape-config.js";

export const TEST_BASE_SEPOLIA_NETWORK = "eip155:84532";
export const TEST_BASE_SEPOLIA_CHAIN_ID = 84532;
/** Base Sepolia の USDC（表と同じ綴り）。 */
export const TEST_BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
/** 試験の束の承認した実装（P-T14a の鍵を使わない読み取りで確かめた、Base Sepolia の USDC の proxy の古い形の slot の値。P-T14b の b2 で合成の値から替えた）。 */
export const TEST_BASE_SEPOLIA_IMPLEMENTATION = "0xd74cc5d436923b8ba2c179b4bca2841d8a52c5b5";
/** 束の名前（記録と診断。本番の束の名前と違う）。 */
export const MAINNET_SHAPE_84532_BUNDLE_ID = "test-only-mainnet-shape-84532";

/** 84532 の試験の束（受信の facilitator の origin の port は試験が選ぶ）。 */
export function baseSepoliaShapeConstantsOf(facilitatorPort: number): DeploymentConstants {
  return Object.freeze({
    id: MAINNET_SHAPE_84532_BUNDLE_ID,
    mainnetShape: Object.freeze({
      ...STAGE_A_APPROVED,
      network: TEST_BASE_SEPOLIA_NETWORK,
      chainId: TEST_BASE_SEPOLIA_CHAIN_ID,
      usdc: Object.freeze({ asset: TEST_BASE_SEPOLIA_USDC, decimals: 6, domain: Object.freeze({ name: "USDC", version: "2" }), expectedImplementation: TEST_BASE_SEPOLIA_IMPLEMENTATION }),
      inboundFacilitator: Object.freeze({ ...STAGE_A_APPROVED.inboundFacilitator, origin: `http://127.0.0.1:${String(facilitatorPort)}` }),
      refunds: Object.freeze({ ...STAGE_A_APPROVED.refunds, contact: TEST_REFUND_CONTACT }),
    }),
  });
}

/** 本番の表の 84532 の行だけを種別 `mainnet` にした写し（ほかの行は本番のまま）。 */
export const TEST_BASE_SEPOLIA_SHAPE_NETWORKS: readonly KnownNetwork[] = Object.freeze(
  KNOWN_NETWORKS.map((entry) => (entry.network === TEST_BASE_SEPOLIA_NETWORK ? Object.freeze({ ...entry, environment: "mainnet" as const }) : entry)),
);

/** harness と 2 つの子が読む試験の env（値は試験が作る。秘密ではない）。 */
export const MAINNET_SHAPE_TEST_ENV = Object.freeze({
  /** 受信の facilitator の port（束の origin。harness と 2 つの子が同じ束を作る）。 */
  facilitatorPort: "MAINNET_SHAPE_TEST_FACILITATOR_PORT",
  /** 公開の入口の port。 */
  entryPort: "MAINNET_SHAPE_TEST_ENTRY_PORT",
  /** Router の journal のパス。 */
  journal: "MAINNET_SHAPE_TEST_JOURNAL",
  /** facilitator を立て直す間隔（ms）。 */
  restartMs: "MAINNET_SHAPE_TEST_RESTART_MS",
  /** drain の上限（ms）。 */
  drainMs: "MAINNET_SHAPE_TEST_DRAIN_MS",
  /** 合成の chain の JSON-RPC（loopback の http）。 */
  chainUrl: "MAINNET_SHAPE_TEST_CHAIN_URL",
  /** facilitator の偽物の振る舞いを決めるファイル（JSON。読むたびに読み直す）。 */
  control: "MAINNET_SHAPE_TEST_CONTROL",
  /** facilitator の偽物が呼ばれた回数を書くファイル（1 行 1 件）。 */
  calls: "MAINNET_SHAPE_TEST_CALLS",
  /** `1` なら、試験の入口に本番の束を渡す（届かないことの試験。journal も作らない）。 */
  productionBundle: "MAINNET_SHAPE_TEST_PRODUCTION_BUNDLE",
  /** 上流の名前解決の表（JSON `{ "<host>": <port> }`）と試験の CA。 */
  dialMap: "SUBETHA_TEST_DIAL_MAP",
  caPath: "SUBETHA_TEST_CA_PATH",
  /** Router の子の見届けの間隔（ms。背景の見届けの試験だけが短くする。無ければ入口の生成の値）。 */
  witnessIntervalMs: "MAINNET_SHAPE_TEST_WITNESS_INTERVAL_MS",
  /** 束の選択（P-T12）: 無い・`84532` = 84532 の試験の束（P-T11 のまま）、`8453` = Base mainnet の試験の束（本物の facilitator の核は 8453 だけを受ける）。 */
  bundle: "MAINNET_SHAPE_TEST_BUNDLE",
  /** facilitator の子の選択（P-T12）: 無い・`fake` = 偽物（P-T11 のまま）、`real` = 本物の facilitator の試験の入口（`mainnet-shape-real-facilitator-process.ts`）。 */
  facilitator: "MAINNET_SHAPE_TEST_FACILITATOR",
  /** 本物の facilitator の送信の口（合成の chain の別の port。無ければ `chainUrl`）。 */
  sendChainUrl: "MAINNET_SHAPE_TEST_SEND_CHAIN_URL",
  /** 子の pid を書くファイル（`router <pid>`。SIGKILL の試験だけ）。 */
  pids: "MAINNET_SHAPE_TEST_PIDS",
});

/** Base mainnet の試験の束（P-T12。承認した値に、試験の facilitator の port と返金の連絡先だけを足す。名前は本番の束と違う）。 */
export const MAINNET_SHAPE_8453_BUNDLE_ID = "test-only-mainnet-shape-8453";
export function baseMainnetShapeConstantsOf(facilitatorPort: number): DeploymentConstants {
  return Object.freeze({
    id: MAINNET_SHAPE_8453_BUNDLE_ID,
    mainnetShape: Object.freeze({
      ...STAGE_A_APPROVED,
      // bytecode の hash は、合成の chain の架空の code のもの。
      usdc: Object.freeze({ ...STAGE_A_APPROVED.usdc, codeHashes: STUB_CODE_HASHES }),
      inboundFacilitator: Object.freeze({ ...STAGE_A_APPROVED.inboundFacilitator, origin: `http://127.0.0.1:${String(facilitatorPort)}` }),
      refunds: Object.freeze({ ...STAGE_A_APPROVED.refunds, contact: TEST_REFUND_CONTACT }),
    }),
  });
}

/** env の選択から、試験の束と表（8453 は本番の表のまま）。 */
export function shapeBundleOf(env: Readonly<Record<string, string | undefined>>, facilitatorPort: number): { readonly constants: DeploymentConstants; readonly networks: readonly KnownNetwork[] } {
  const choice = env[MAINNET_SHAPE_TEST_ENV.bundle];
  if (choice === "8453") return { constants: baseMainnetShapeConstantsOf(facilitatorPort), networks: KNOWN_NETWORKS };
  if (choice === undefined || choice === "" || choice === "84532") return { constants: baseSepoliaShapeConstantsOf(facilitatorPort), networks: TEST_BASE_SEPOLIA_SHAPE_NETWORKS };
  throw new Error(`unknown ${MAINNET_SHAPE_TEST_ENV.bundle}`);
}

/** 合成の chain の URL が loopback の合成のサーバでない時の固定の文（fixture の子は、これを出して 2 で終わる）。 */
export const SYNTHETIC_CHAIN_URL_REFUSAL = "synthetic chain URL refused: only http://127.0.0.1:<port> (the test's own synthetic chain) is allowed";

/** 合成の chain への transport（JSON-RPC と、facilitator の偽物が取引を載せる `/include`）。 */
export interface SyntheticChainTransport {
  send(body: string, signal: AbortSignal): Promise<string>;
  include(body: string): Promise<Response>;
}

/**
 * 合成の chain（試験が立てた loopback の http のサーバ）にだけ届く transport。URL は `http://127.0.0.1:<port>` ちょうど（path・query・認証・別の host・
 * https は fetch の前に断る）。redirect は辿らない（3xx は失敗）。本物の RPC には届かない。
 */
export function syntheticChainTransportOf(raw: string, fetchImpl: typeof fetch = fetch): SyntheticChainTransport {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(SYNTHETIC_CHAIN_URL_REFUSAL);
  }
  const exact = `http://127.0.0.1:${url.port}`;
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.port === "" || url.username !== "" || url.password !== "" || url.pathname !== "/" || url.search !== "" || url.hash !== "" || (raw !== exact && raw !== `${exact}/`)) {
    throw new Error(SYNTHETIC_CHAIN_URL_REFUSAL);
  }
  const post = (pathName: "/" | "/include", body: string, signal?: AbortSignal): Promise<Response> =>
    fetchImpl(`${exact}${pathName}`, { method: "POST", headers: { "content-type": "application/json" }, body, redirect: "error", ...(signal === undefined ? {} : { signal }) });
  const checked = (response: Response): Response => {
    // redirect: "error" は 3xx を失敗にする。念のため、届いた先が同じ origin であることも確かめる。
    if (response.redirected || (response.url !== "" && new URL(response.url).origin !== exact)) throw new Error(SYNTHETIC_CHAIN_URL_REFUSAL);
    return response;
  };
  return {
    send: async (body, signal) => (checked(await post("/", body, signal))).text(),
    include: async (body) => checked(await post("/include", body, AbortSignal.timeout(10_000))),
  };
}

/** fixture の子の最初の確かめ: 合成の chain の URL が合わなければ、何もせずに固定の文で 2 で終わる。 */
export function syntheticChainTransportOrExit(env: NodeJS.ProcessEnv): SyntheticChainTransport {
  try {
    return syntheticChainTransportOf(env[MAINNET_SHAPE_TEST_ENV.chainUrl] ?? "");
  } catch {
    process.stderr.write(`${SYNTHETIC_CHAIN_URL_REFUSAL}\n`);
    process.exit(2);
  }
}

/** 2 つの子へ渡す試験の env（計画の env を上書きしない。名前は計画の名前と重ならない）。 */
function testEnvOf(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.values(MAINNET_SHAPE_TEST_ENV)) {
    const value = env[name];
    if (value !== undefined && value !== "") out[name] = value;
  }
  return out;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    process.stderr.write(`${name} is required\n`);
    process.exit(2);
  }
  return value;
}

/** 試験の起動側の選択肢（harness と、計画を前もって組む試験が同じものを使う）。 */
export function mainnetShapeHostOptionsOf(input: { readonly facilitatorPort: number; readonly entryPort: number; readonly journalPath: string; readonly constants?: DeploymentConstants }): HostOptions {
  return {
    activation: RAILS_NONE,
    bind: "127.0.0.1",
    port: input.entryPort,
    journalPath: input.journalPath,
    mainnetPublic: true,
    deploymentConstantsForTest: input.constants ?? baseSepoliaShapeConstantsOf(input.facilitatorPort),
  };
}

/** journal が無ければ初期化する（本番の初期化の道具と同じ読み取り・同じ検査。束と表は試験のもの）。 */
export async function initMainnetShapeJournal(options: HostOptions, env: Readonly<Record<string, string | undefined>>, networks: readonly KnownNetwork[] = TEST_BASE_SEPOLIA_SHAPE_NETWORKS): Promise<void> {
  const plan = hostPlanOf(options, env);
  if (existsSync(options.journalPath)) return;
  const dir = mkdtempSync(path.join(tmpdir(), "mainnet-shape-init-"));
  const configPath = path.join(dir, "router.config.json");
  writeFileSync(configPath, JSON.stringify(plan.config), { mode: 0o600 });
  const config = loadMainnetRuntimeConfig({ ...plan.mainnet!.journalInit.env, ROUTER_CONFIG_PATH: configPath }, (file) => readFileSync(file, "utf8"), {
    constants: options.deploymentConstantsForTest!,
    networks,
  });
  await initMainnetJournal(config, options.deploymentConstantsForTest!, { networks });
}

async function main(): Promise<void> {
  const E = MAINNET_SHAPE_TEST_ENV;
  const facilitatorPort = Number(required(E.facilitatorPort));
  const bundle = shapeBundleOf(process.env, facilitatorPort);
  const testOptions = mainnetShapeHostOptionsOf({ facilitatorPort, entryPort: Number(required(E.entryPort)), journalPath: required(E.journal), constants: bundle.constants });
  const productionProbe = process.env[E.productionBundle] === "1";
  const options: HostOptions = productionProbe ? { ...testOptions, deploymentConstantsForTest: PRODUCTION_DEPLOYMENT_CONSTANTS } : testOptions;
  if (!productionProbe) await initMainnetShapeJournal(options, process.env, bundle.networks);
  const extra = testEnvOf(process.env);
  const real = process.env[E.facilitator] === "real";
  const running = await startMainnetShapeHostForTest(options, {
    childScriptForTest: "tests/fixtures/mainnet-shape-router-process.ts",
    childEnvExtraForTest: extra,
    facilitatorScriptForTest: real ? "tests/fixtures/mainnet-shape-real-facilitator-process.ts" : "tests/fixtures/mainnet-shape-facilitator-process.ts",
    facilitatorEnvExtraForTest: extra,
    ...(process.env[E.restartMs] === undefined ? {} : { facilitatorRestartMsForTest: Number(process.env[E.restartMs]) }),
    ...(process.env[E.drainMs] === undefined ? {} : { drainTimeoutMsForTest: Number(process.env[E.drainMs]) }),
  });
  process.stdout.write(`${JSON.stringify({ event: "listening", port: running.mcpPort, routerPort: running.routerPort, ...(running.facilitatorPort === undefined ? {} : { facilitatorPort: running.facilitatorPort }) })}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    process.stderr.write("mainnet shape host failed\n");
    process.exit(1);
  });
}
