/**
 * 配備の種別: 合成と入口（`docs/mainnet-public-i1-design.md` §1.1・§1.4・§1.5・§6、タスク P-T2b）。
 * - mainnet の形の合成は、この形が使うものだけを作る（SubEtha・`subetha-exact`・MPP・Solana・動的・秘匿・静的の送信と予算は作らない）
 * - Router の口は、署名を返す形の入口・一覧・health だけ。見積もり・購入・状態・標準の入口・秘匿・MCP は、知らないパスと同じ 404
 * - 一覧は公開の https の origin だけを示す（内部の listen の場所・userinfo・クエリ・token を出さない）
 * - 返金の運用者の口を先に立て、立たなければ買い手の入口を開けない
 * - 受取先の除外（§1.4）を合成につなぐ。合成は束と照らした構成だけを受ける
 * - Router を直接起動するすり抜けの拒否（定数の束の拒否とは別の拒否。文書は 1 回だけ読む）と、本番の束の拒否
 *
 * 合成の試験は、検査済みの合成の設定（fixture）と試験の束をコードから渡す（生の設定の読み込みの試験は tests/unit/mainnet-config.test.ts）。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { generatePrivateKey } from "viem/accounts";

/** adapter の工場を包んで、作られた回数と listener を開いた順を記録する（実装はそのまま）。 */
const made = vi.hoisted(() => ({ counts: new Map<string, number>(), handoverRailOperators: [] as (readonly string[])[], listenOrder: [] as string[] }));
function counted<T extends Record<string, unknown>>(actual: T, names: readonly string[]): T {
  const wrapped: Record<string, unknown> = { ...actual };
  for (const name of names) {
    const original = actual[name] as (...args: unknown[]) => unknown;
    wrapped[name] = (...args: unknown[]) => {
      made.counts.set(name, (made.counts.get(name) ?? 0) + 1);
      return original(...args);
    };
  }
  return wrapped as T;
}
vi.mock("../../src/adapters/inbound/subetha.js", async (importOriginal) => counted(await importOriginal<Record<string, unknown>>(), ["createSubethaInbound"]));
vi.mock("../../src/adapters/inbound/subetha-exact.js", async (importOriginal) => counted(await importOriginal<Record<string, unknown>>(), ["createSubethaExactInbound"]));
vi.mock("../../src/adapters/inbound/mpp.js", async (importOriginal) => counted(await importOriginal<Record<string, unknown>>(), ["createMppInbound"]));
vi.mock("../../src/adapters/inbound/mpp-solana.js", async (importOriginal) => counted(await importOriginal<Record<string, unknown>>(), ["createMppSolanaInbound"]));
vi.mock("../../src/adapters/inbound/x402-svm.js", async (importOriginal) => counted(await importOriginal<Record<string, unknown>>(), ["createX402SvmInbound"]));
vi.mock("../../src/adapters/inbound/x402.js", async (importOriginal) => counted(await importOriginal<Record<string, unknown>>(), ["createX402Inbound"]));
vi.mock("../../src/adapters/outbound/mpp.js", async (importOriginal) => counted(await importOriginal<Record<string, unknown>>(), ["createMppOutbound"]));
vi.mock("../../src/adapters/outbound/mpp-solana.js", async (importOriginal) => counted(await importOriginal<Record<string, unknown>>(), ["createMppSolanaOutbound"]));
vi.mock("../../src/adapters/outbound/x402-svm.js", async (importOriginal) => counted(await importOriginal<Record<string, unknown>>(), ["createX402SvmOutbound"]));
vi.mock("../../src/adapters/outbound/x402.js", async (importOriginal) => counted(await importOriginal<Record<string, unknown>>(), ["createX402Outbound", "createSyntheticX402Outbound"]));
vi.mock("../../src/adapters/outbound/handover-tempo.js", async (importOriginal) => counted(await importOriginal<Record<string, unknown>>(), ["createHandoverTempoRail"]));
vi.mock("../../src/adapters/outbound/private-x402.js", async (importOriginal) => counted(await importOriginal<Record<string, unknown>>(), ["createPrivateX402Rail"]));
vi.mock("../../src/adapters/outbound/private-mpp.js", async (importOriginal) => counted(await importOriginal<Record<string, unknown>>(), ["createPrivateMppRail"]));
vi.mock("../../src/private/verifier.js", async (importOriginal) => counted(await importOriginal<Record<string, unknown>>(), ["createVerifierRunner"]));
vi.mock("../../src/adapters/outbound/x402-issue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/adapters/outbound/x402-issue.js")>();
  return {
    ...actual,
    createHandoverX402Rail: (...args: Parameters<typeof actual.createHandoverX402Rail>) => {
      made.counts.set("createHandoverX402Rail", (made.counts.get("createHandoverX402Rail") ?? 0) + 1);
      made.handoverRailOperators.push(args[1].operatorAddresses ?? []);
      return actual.createHandoverX402Rail(...args);
    },
  };
});
// listener を開く順（買い手の口が開く前に、返金の運用者の口が立つこと）。呼ばれた時点で記録する（開いてから閉じる、とは区別できる）。
vi.mock("../../src/http/app.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/http/app.js")>();
  return {
    ...actual,
    startHttpServer: (...args: Parameters<typeof actual.startHttpServer>) => {
      made.listenOrder.push("buyer");
      return actual.startHttpServer(...args);
    },
  };
});
vi.mock("../../src/http/refund-operator.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/http/refund-operator.js")>();
  return {
    ...actual,
    startRefundOperator: (...args: Parameters<typeof actual.startRefundOperator>) => {
      made.listenOrder.push("refund-operator");
      return actual.startRefundOperator(...args);
    },
  };
});

import { ConfigError, KNOWN_NETWORKS } from "../../src/config.js";
import { assertMainnetConfigMatchesConstants, mainnetJournalIdentityOf, mainnetRuntimeConfigOfDocument, type MainnetRuntimeConfig } from "../../src/config-mainnet.js";
import { Budget } from "../../src/core/budget.js";
import { checkpointTextOf } from "../../src/core/journal.js";
import { chainDigestOfHeader, journalHeaderLine, journalHeaderOf, JOURNAL_FEATURE_NAME, JOURNAL_FEATURE_VERSION } from "../../src/core/mainnet-records.js";
import type { RouterCore } from "../../src/core/orchestrator.js";
import { PRODUCTION_DEPLOYMENT_CONSTANTS } from "../../src/deployment-constants.js";
import { startHttpServer } from "../../src/http/app.js";
import { DIRECT_START_MAINNET_REFUSAL, composeMainnet, composeRails, openMainnetRouter, startRouter, startRouterDirect, type MainnetRouter, type RouterCapabilities } from "../../src/main.js";
import type { EvmSigningCapability } from "../../src/ports/outbound.js";
import { createRealEvmCapability } from "../../tools/real-evm-capability.js";
import {
  MAINNET_NETWORK,
  TEST_HANDOVER_RECIPIENT,
  TEST_MAINNET_SHAPE_CONSTANTS,
  TEST_PRINCIPAL_ID,
  TEST_PRINCIPAL_TOKEN,
  syntheticMainnetRuntimeConfig,
  validMainnetRaw,
} from "../fixtures/mainnet-shape-config.js";

const ENV = {
  ROUTER_REFUND_OPERATOR_TOKEN: "test-refund-operator-token-0123456789abcdef",
  ROUTER_INBOUND_EVIDENCE_RPC_URL: "https://evidence-rpc.example/v1/test-key",
  ROUTER_INBOUND_FACILITATOR_TOKEN: "test-inbound-facilitator-token-0123456789abcdef",
};
const PUBLIC_ORIGIN = "https://router.example";
const SIGNER = createRealEvmCapability(generatePrivateKey());
const BUNDLE = TEST_MAINNET_SHAPE_CONSTANTS;
const capabilities = (extra: RouterCapabilities = {}): RouterCapabilities => ({ evmSigning: SIGNER.capability(MAINNET_NETWORK), ...extra });

function caught(run: () => unknown): Error {
  try {
    run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected an error");
}
async function rejected(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a rejection");
}

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mainnet-compose-"));
  tempDirs.push(dir);
  return dir;
}

/**
 * 作業用の置き場所（journal・控え・保管）と port 0 の合成の設定。印のある journal（見出しの行だけ）と最初の控えを置く
 * （P-T4a から、mainnet の形の Router は journal を作らない。中身は初期化の道具と同じバイト列。道具そのものの試験は `mainnet-journal-init.test.ts`）。
 */
function configIn(dir: string, ports: { port?: number; refundOperatorPort?: number } = {}): MainnetRuntimeConfig {
  const base = syntheticMainnetRuntimeConfig();
  const config: MainnetRuntimeConfig = {
    ...base,
    http: { ...base.http, port: ports.port ?? 0, refundOperatorPort: ports.refundOperatorPort ?? 0 },
    journalPath: path.join(dir, "journal.ndjson"),
    checkpointPath: path.join(dir, "journal.checkpoint.json"),
    router: { ...base.router, handover: { ...base.router.handover, vaultDir: path.join(dir, "vault") } },
  };
  const header = journalHeaderOf({ journal_feature: { name: JOURNAL_FEATURE_NAME, v: JOURNAL_FEATURE_VERSION }, ...mainnetJournalIdentityOf(config), at: "2026-12-17T00:00:00.000Z" })!;
  const headerLine = journalHeaderLine(header);
  writeFileSync(config.journalPath, `${headerLine}\n`);
  writeFileSync(config.checkpointPath, checkpointTextOf({ v: 1, deploymentId: header.deploymentId, seq: 0, digest: chainDigestOfHeader(headerLine) }));
  return config;
}

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  made.counts.clear();
  made.handoverRailOperators.length = 0;
  made.listenOrder.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function open(): Promise<MainnetRouter> {
  const router = await openMainnetRouter(configIn(tempDir()), BUNDLE, capabilities(), ENV, () => {});
  closers.push(() => router.close());
  return router;
}

interface Reply { readonly status: number; readonly body: string }
async function request(port: number, method: string, pathname: string, options: { body?: string; anonymous?: boolean } = {}): Promise<Reply> {
  const response = await fetch(`http://127.0.0.1:${String(port)}${pathname}`, {
    method,
    headers: {
      ...(options.anonymous === true ? {} : { "x-router-principal": TEST_PRINCIPAL_ID, authorization: `Bearer ${TEST_PRINCIPAL_TOKEN}` }),
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(options.body === undefined ? {} : { body: options.body }),
  });
  return { status: response.status, body: await response.text() };
}

const FACTORIES_NOT_IN_THE_SHAPE = [
  "createSubethaInbound",
  "createSubethaExactInbound",
  "createMppInbound",
  "createMppSolanaInbound",
  "createX402SvmInbound",
  "createMppOutbound",
  "createMppSolanaOutbound",
  "createX402SvmOutbound",
  "createX402Outbound",
  "createSyntheticX402Outbound",
  "createHandoverTempoRail",
  "createPrivateX402Rail",
  "createPrivateMppRail",
  "createVerifierRunner",
];

describe("mainnet の形の合成は、使うものだけを作る（設計 §1.1）", () => {
  test("陽性対照: 数える仕掛けは効いている（testnet の合成レールは SubEtha の受信と合成の送信を作る）", () => {
    composeRails(
      {
        router: { routes: {}, budget: { maxPurchases: 1, buckets: [] }, approvalTtlMs: 60_000 },
        http: { host: "127.0.0.1", port: 0, canonicalBaseUrl: "http://127.0.0.1:8500" },
        journalPath: "unused.ndjson",
        principals: new Map(),
        adapterMode: "synthetic",
        synthetic: { facilitatorUrl: "http://127.0.0.1:1", upstreams: {} },
      },
      {},
      () => {},
      () => {},
    );
    expect(made.counts.get("createSubethaInbound")).toBe(1);
    expect(made.counts.get("createSyntheticX402Outbound")).toBe(1);
  });

  test("SubEtha・subetha-exact・MPP・Solana・動的・秘匿・静的の送信の adapter と、静的の予算は作らない。作るのはこの口の受信 1 つと送信の rail 1 つ、この口の予算", async () => {
    const load = vi.spyOn(Budget, "load");
    const loadHandover = vi.spyOn(Budget, "loadHandover");
    const loadHandoverFrom = vi.spyOn(Budget, "loadHandoverFrom");
    await open();
    for (const name of FACTORIES_NOT_IN_THE_SHAPE) expect([name, made.counts.get(name) ?? 0]).toEqual([name, 0]);
    expect(made.counts.get("createX402Inbound")).toBe(1);
    expect(made.counts.get("createHandoverX402Rail")).toBe(1);
    expect(load).not.toHaveBeenCalled();
    // この口の予算は 1 つ。印のある journal では、記録の reducer が受けた予約の行の写しから数える（生の行は読み直さない。タスク P-T8）。
    expect(loadHandover).not.toHaveBeenCalled();
    expect(loadHandoverFrom).toHaveBeenCalledTimes(1);
  });

  // 実装の一覧から作らない（一覧から 1 つ消すと、その試験が落ちる）。
  test.each(["mppTempo", "svmSigning", "sellerProofs", "localCounterparties", "fixtureFacilitators"])("この形に無いレールの能力（%s）を渡されたら起動しない", (name) => {
    const extra = { [name]: name === "fixtureFacilitators" ? true : {} } as RouterCapabilities;
    const error = caught(() => composeMainnet(syntheticMainnetRuntimeConfig(), BUNDLE, capabilities(extra), ENV));
    expect(error).toBeInstanceOf(ConfigError);
    expect(error.message).toBe(`router config invalid: mainnet shape: the Router capability ${name} is not part of the mainnet shape`);
  });

  test("送信の署名の能力は承認した network のものだけ。無ければ signer_not_authorized", () => {
    const other = caught(() => composeMainnet(syntheticMainnetRuntimeConfig(), BUNDLE, capabilities({ evmSigningByNetwork: { "eip155:84532": SIGNER.capability("eip155:84532") } }), ENV));
    expect(other.message).toMatch(/an EVM signing capability for a network other than the approved one/);
    expect((caught(() => composeMainnet(syntheticMainnetRuntimeConfig(), BUNDLE, {}, ENV)) as { code?: string }).code).toBe("signer_not_authorized");
  });

  test("合成は束と照らす: mainnet の形の無い束（本番の束）では何も作らずに拒む", async () => {
    const error = caught(() => composeMainnet(syntheticMainnetRuntimeConfig(), PRODUCTION_DEPLOYMENT_CONSTANTS, capabilities(), ENV));
    expect(error.message).toMatch(/mainnet is not enabled in this build/);
    const opened = await rejected(() => openMainnetRouter(configIn(tempDir()), PRODUCTION_DEPLOYMENT_CONSTANTS, capabilities(), ENV, () => {}));
    expect(opened.message).toMatch(/mainnet is not enabled in this build/);
    expect(made.counts.get("createX402Inbound") ?? 0).toBe(0);
    expect(made.listenOrder).toEqual([]);
  });

  type Mutate = (config: MainnetRuntimeConfig) => MainnetRuntimeConfig;
  type X402Profile = MainnetRuntimeConfig["router"]["profile"];
  /** 実際に組み立てに使うプロファイル（`handover.profiles[0]`）を替える。`router.profile` も同じ object に揃える（同一性の検査を通して、条件そのものを見る）。 */
  const effective = (change: (profile: X402Profile) => X402Profile): Mutate => (config) => {
    const profile = change(config.router.handover.profiles[0] as X402Profile);
    return { ...config, router: { ...config.router, profile, handover: { ...config.router.handover, profiles: [profile] } } };
  };
  test.each<[string, Mutate, string]>([
    ["束の名前", (config) => ({ ...config, router: { ...config.router, constantsId: "another-bundle" } }), "constants id"],
    // 検査用の `router.profile` は承認した値のまま、組み立てに使う側だけを替える。
    ["組み立てに使うプロファイルだけ（router.profile は承認した値のまま）", (config) => ({ ...config, router: { ...config.router, handover: { ...config.router.handover, profiles: [{ ...config.router.profile, source: { ...config.router.profile.source, asset: "0x0000000000000000000000000000000000000001" } }] } } }), "the handover profile is the effective profile"],
    ["2 つ目のプロファイル", (config) => ({ ...config, router: { ...config.router, handover: { ...config.router.handover, profiles: [config.router.profile, { ...config.router.profile, profileId: "second" }] } } }), "exactly one handover profile"],
    ["受信の資産", effective((profile) => ({ ...profile, source: { ...profile.source, asset: "0x0000000000000000000000000000000000000001" } })), "source terms"],
    ["受信の network", effective((profile) => ({ ...profile, source: { ...profile.source, network: "eip155:84532" } })), "source terms"],
    ["受信の桁", effective((profile) => ({ ...profile, source: { ...profile.source, decimals: 18 } })), "source terms"],
    ["手数料", effective((profile) => ({ ...profile, fee: { ...profile.fee, flat: "1" } })), "fee rule"],
    ["入口", effective((profile) => ({ ...profile, entry: "usdc-other" })), "pay, rail and entry"],
    ["送信の資産", effective((profile) => ({ ...profile, destination: { ...profile.destination, asset: "0x0000000000000000000000000000000000000001" } })), "destination terms"],
    ["送信の domain", effective((profile) => ({ ...profile, destination: { ...profile.destination, tokenDomain: { name: "USDC", version: "2" } } })), "destination domain"],
    ["受信の domain（inboundDomain）", (config) => ({ ...config, router: { ...config.router, inboundDomain: { ...config.router.inboundDomain, name: "USDC" } } }), "inbound domain"],
    ["受信の domain の chain id", (config) => ({ ...config, router: { ...config.router, inboundDomain: { ...config.router.inboundDomain, chainId: 84532 } } }), "inbound domain"],
    ["受信の facilitator の origin", (config) => ({ ...config, inboundFacilitator: { ...config.inboundFacilitator, url: "http://127.0.0.1:18403" } }), "inbound facilitator"],
    ["受信の facilitator の URL にパス", (config) => ({ ...config, inboundFacilitator: { ...config.inboundFacilitator, url: "http://127.0.0.1:18402/other" } }), "inbound facilitator"],
    ["受信の facilitator の token の env の名前", (config) => ({ ...config, inboundFacilitator: { ...config.inboundFacilitator, tokenEnv: "ROUTER_REFUND_OPERATOR_TOKEN" } }), "inbound facilitator token env"],
    ["証拠の RPC の env の名前", (config) => ({ ...config, inboundEvidence: { ...config.inboundEvidence, rpcUrlEnv: "ROUTER_REFUND_OPERATOR_TOKEN" } }), "inbound evidence rpc env"],
  ])("合成は束と照らす: 呼ぶ側が作った構成の%sが束と違えば、何も作らずに拒む", (_label, mutate, term) => {
    const error = caught(() => composeMainnet(mutate(syntheticMainnetRuntimeConfig()), BUNDLE, capabilities(), ENV));
    expect(error.message).toBe(`router config invalid: mainnet shape: the config does not match the deployment constants (${term})`);
    expect(made.counts.get("createX402Inbound") ?? 0).toBe(0);
    expect(made.counts.get("createHandoverX402Rail") ?? 0).toBe(0);
  });

  test("合成の fixture は束の検査をそのまま通る（陽性対照）", () => {
    expect(() => assertMainnetConfigMatchesConstants(syntheticMainnetRuntimeConfig(), BUNDLE, KNOWN_NETWORKS)).not.toThrow();
  });

  test("拒否ホスト: 受信の facilitator・公開の入口・証拠の RPC・能力の依存先（内部の canonical は無い）", () => {
    const composed = composeMainnet(syntheticMainnetRuntimeConfig(), BUNDLE, capabilities({ dependencyUrls: ["https://dependency.example/x"] }), ENV);
    expect([...composed.denyHosts].sort()).toEqual(["127.0.0.1", "dependency.example", "evidence-rpc.example", "router.example"]);
  });
});

describe("Router の口（設計 §1.5）", () => {
  test("quote route absent: 見積もり・購入・状態・標準の入口・秘匿・MCP・事実の口は、知らないパスと同じ 404", async () => {
    const router = await open();
    const port = router.server.port;
    const unknown = await request(port, "GET", "/no-such-path");
    expect(unknown.status).toBe(404);
    const absent: [string, string, string?][] = [
      ["POST", "/v1/quotes", JSON.stringify({ routeId: "r", requestId: "q-1" })],
      ["GET", "/v1/routes/r/resource"],
      ["GET", "/v1/purchases/p-1"],
      ["POST", "/v1/private/quotes", "{}"],
      ["POST", "/v1/private/purchases", "{}"],
      ["GET", "/x402/v1/routes/r/resource"],
      ["POST", "/mcp", "{}"],
      ["GET", "/internal/v1/private/purchases/p-1/facts"],
    ];
    for (const [method, pathname, body] of absent) {
      expect([method, pathname, await request(port, method, pathname, body === undefined ? {} : { body })]).toEqual([method, pathname, unknown]);
    }
  });

  test("署名を返す形の入口: GET /x402/v1/handover は説明を返す（URL は公開の origin）。POST は 405", async () => {
    const router = await open();
    const description = await request(router.server.port, "GET", "/x402/v1/handover");
    expect(description.status).toBe(200);
    const body = JSON.parse(description.body) as { profiles: { resourceUrl?: string; resource?: { url: string } }[] };
    expect(body.profiles.length).toBe(1);
    expect(description.body).toContain(PUBLIC_ORIGIN);
    expect(description.body).not.toContain("127.0.0.1");
    expect((await request(router.server.port, "POST", "/x402/v1/handover", { body: "{}" })).status).toBe(405);
  });

  test("health: GET /healthz は固定の小さな本文だけ。GET 以外は 405", async () => {
    const router = await open();
    const health = await request(router.server.port, "GET", "/healthz");
    expect(health).toEqual({ status: 200, body: JSON.stringify({ status: "ok" }) });
    expect((await request(router.server.port, "POST", "/healthz", { body: "{}" })).status).toBe(405);
    expect((await request(router.server.port, "GET", "/healthz/x")).status).toBe(404);
  });

  test("一覧は公開の https の origin だけを示す: loopback・内部の port・userinfo・クエリ・token を含まない", async () => {
    const router = await open();
    const list = await request(router.server.port, "GET", "/v1/routes");
    expect(list.status).toBe(200);
    const body = JSON.parse(list.body) as { routes: unknown[]; handover: { description: { url: string }; profiles: { resource: { url: string } }[] } };
    expect(body.routes).toEqual([]);
    const urls = [body.handover.description.url, ...body.handover.profiles.map((profile) => profile.resource.url)];
    expect(urls.length).toBe(2);
    for (const url of urls) {
      const parsed = new URL(url);
      expect(parsed.origin).toBe(PUBLIC_ORIGIN);
      expect([parsed.username, parsed.password, parsed.search, parsed.hash]).toEqual(["", "", "", ""]);
    }
    // userinfo は上の URL の解析で見る（本文の連絡先などの `@` とは区別する）。
    for (const forbidden of ["127.0.0.1", "localhost", "[::1]", "http://", `:${String(router.server.port)}`, `:${String(router.refundServer.port)}`, "?", TEST_PRINCIPAL_TOKEN, ENV.ROUTER_REFUND_OPERATOR_TOKEN, "evidence-rpc.example", "test-key"]) {
      expect([forbidden, list.body.includes(forbidden)]).toEqual([forbidden, false]);
    }
  });

  test("mainnet の形は内部の canonical URL を受けない（env ROUTER_CANONICAL_BASE_URL があれば起動しない）", () => {
    for (const value of ["http://127.0.0.1:8500", "https://user:secret@router.example/?token=x"]) {
      const raw = validMainnetRaw();
      const error = caught(() => mainnetRuntimeConfigOfDocument(raw.document, { ...raw.env, ROUTER_CANONICAL_BASE_URL: value }, { constants: BUNDLE }));
      expect(error.message).toMatch(/^router config invalid: mainnet shape forbids env ROUTER_CANONICAL_BASE_URL|^mainnet shape forbids env ROUTER_CANONICAL_BASE_URL/);
      expect(error.message).not.toContain(value);
    }
    // 空文字は「無い」と同じ（この module のほかの与えてはいけない env と同じ扱い）: canonical では止まらず、読み込みが通る（仮の拒否は P-T8 が外した）。
    const raw = validMainnetRaw();
    expect(() => mainnetRuntimeConfigOfDocument(raw.document, { ...raw.env, ROUTER_CANONICAL_BASE_URL: "" }, { constants: BUNDLE })).not.toThrow();
  });

  test("認証はどの口よりも前: 認証の無い要求は、health・一覧・入口・無い口・知らないパスのどれも同じ 401（testnet の口と同じ応答）", async () => {
    const router = await open();
    const paths: [string, string][] = [["GET", "/healthz"], ["GET", "/v1/routes"], ["GET", "/x402/v1/handover"], ["POST", "/v1/quotes"], ["GET", "/no-such-path"]];
    const replies = await Promise.all(paths.map(([method, pathname]) => request(router.server.port, method, pathname, { anonymous: true })));
    expect(replies[0]!.status).toBe(401);
    for (const reply of replies) expect(reply).toEqual(replies[0]);
    // testnet の口（surface 無し）: 認証の無い要求は core に届く前に同じ 401。
    const testnet = await startHttpServer({
      core: {} as RouterCore,
      config: { routes: {}, budget: { maxPurchases: 1, buckets: [] }, approvalTtlMs: 60_000 },
      canonicalBaseUrl: "http://127.0.0.1:8500",
      principals: new Map([[TEST_PRINCIPAL_ID, TEST_PRINCIPAL_TOKEN]]),
      host: "127.0.0.1",
      port: 0,
    });
    closers.push(async () => testnet.close());
    for (const [method, pathname] of paths) expect(await request(testnet.port, method, pathname, { anonymous: true })).toEqual(replies[0]);
  });

  test("返金の運用者の口が先に立ち、その後に買い手の口が開く。運用者の口は認証の無い要求を断る", async () => {
    const router = await open();
    expect(made.listenOrder).toEqual(["refund-operator", "buyer"]);
    const response = await fetch(`http://127.0.0.1:${String(router.refundServer.port)}/v1/refunds`);
    expect(response.status).toBe(401);
  });

  test("返金の運用者の口が立たなければ、買い手の口は一度も開かない", async () => {
    const blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, "127.0.0.1", resolve));
    closers.push(() => new Promise<void>((resolve) => blocker.close(() => resolve())));
    const refundPort = (blocker.address() as net.AddressInfo).port;
    await rejected(() => openMainnetRouter(configIn(tempDir(), { refundOperatorPort: refundPort }), BUNDLE, capabilities(), ENV, () => {}));
    expect(made.listenOrder).toEqual(["refund-operator"]);
  });
});

describe("受取先の除外（設計 §1.4）を合成につなぐ", () => {
  test("この口の受取先が Router の EVM の署名者と同じなら起動しない（綴りの違いを問わない。mainnet の文言）", () => {
    const signer: EvmSigningCapability = { network: MAINNET_NETWORK, kind: "real-key", signer: { address: TEST_HANDOVER_RECIPIENT.toLowerCase() as `0x${string}`, signTypedData: async () => "0x" } };
    const error = caught(() => composeMainnet(syntheticMainnetRuntimeConfig(), BUNDLE, { evmSigning: signer }, ENV));
    expect(error.message).toMatch(/mainnet shape: the handover recipient must not be any EVM signer address of the Router/);
  });

  test("上流の payTo として受けない集合（この口の受取先と署名者、小文字）が送信の rail に渡る", () => {
    const composed = composeMainnet(syntheticMainnetRuntimeConfig(), BUNDLE, capabilities(), ENV);
    const expected = [SIGNER.address.toLowerCase(), TEST_HANDOVER_RECIPIENT.toLowerCase()];
    expect([...composed.unacceptedPayTo].sort()).toEqual([...expected].sort());
    expect(made.handoverRailOperators).toEqual([composed.unacceptedPayTo]);
  });
});

describe("本番の拒否（設計 §6。互いに独立）", () => {
  const MAINNET_DOCUMENT = JSON.stringify(validMainnetRaw().document);
  const TESTNET_DOCUMENT = JSON.stringify({ router: { routes: {} } });
  function mainnetConfigFile(): string {
    const file = path.join(tempDir(), "config.json");
    writeFileSync(file, MAINNET_DOCUMENT);
    return file;
  }
  /** 呼ばれるたびに次の文書を返す読み手（印を見た後の差し替えを真似る）。 */
  function successive(...documents: string[]): { read: (file: string) => string; calls: () => number } {
    let calls = 0;
    return { read: () => documents[Math.min(calls++, documents.length - 1)]!, calls: () => calls };
  }

  test("直接の起動は mainnet の形を拒む: 読む env は ROUTER_CONFIG_PATH だけ、文書は 1 回だけ読む（束に依らない）", async () => {
    const read: string[] = [];
    const env = new Proxy({ ...validMainnetRaw().env, ROUTER_CONFIG_PATH: "config.json" }, { get: (target, key) => { if (typeof key === "string") read.push(key); return target[key as keyof typeof target]; } });
    const reader = successive(MAINNET_DOCUMENT, TESTNET_DOCUMENT);
    const error = await rejected(() => startRouterDirect(env, reader.read));
    expect(error).toBeInstanceOf(ConfigError);
    expect(error.message).toBe(`router config invalid: ${DIRECT_START_MAINNET_REFUSAL}`);
    expect(reader.calls()).toBe(1);
    expect([...new Set(read)]).toEqual(["ROUTER_CONFIG_PATH"]);
    expect(made.counts.size).toBe(0);
  });

  test("直接の起動は、印を見た文書そのものを検査して使う（読み直した文書に差し替わらない）", async () => {
    // 1 回目は testnet、2 回目なら mainnet。読み直していれば mainnet の拒否（本番の束）で止まる。1 回だけなら testnet の文書の検査で止まる（route が無い）。
    const reader = successive(TESTNET_DOCUMENT, MAINNET_DOCUMENT);
    const error = await rejected(() => startRouterDirect({ ROUTER_CONFIG_PATH: "config.json" }, reader.read));
    expect(error).toBeInstanceOf(ConfigError);
    expect(error.message).toMatch(/^router config invalid: router\.routes/);
    expect(error.message).not.toMatch(/mainnet/);
    expect(reader.calls()).toBe(1);
    expect(made.listenOrder).toEqual([]);
  });

  test("production bundle refuses mainnet: 能力を注入しない入口は、何も作らずに mainnet is not enabled", async () => {
    vi.stubEnv("ROUTER_CONFIG_PATH", mainnetConfigFile());
    const error = await rejected(() => startRouter());
    expect(error.message).toMatch(/mainnet is not enabled in this build/);
    for (const name of [...FACTORIES_NOT_IN_THE_SHAPE, "createX402Inbound", "createHandoverX402Rail"]) expect([name, made.counts.get(name) ?? 0]).toEqual([name, 0]);
    expect(made.listenOrder).toEqual([]);
  });

  test("試験の束を差し込むと、生の mainnet の設定は読めて（仮の拒否は P-T8 が外した）、初期化していない journal で止まり、何も作らない", async () => {
    vi.stubEnv("ROUTER_CONFIG_PATH", mainnetConfigFile());
    for (const [name, value] of Object.entries(validMainnetRaw().env)) vi.stubEnv(name, value);
    const error = await rejected(() => startRouter(capabilities({ deploymentConstantsForTest: BUNDLE })));
    expect(error.message).toMatch(/^mainnet journal refused \(journal_missing\)/);
    // 合成は journal を開く前に受信の adapter の値を組む（network には出ない。P-T2b からの順）。口は 1 つも開かない。
    expect(made.counts.get("createX402Inbound") ?? 0).toBe(1);
    expect(made.listenOrder).toEqual([]);
  });
});
