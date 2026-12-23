/**
 * 入口（`tools/remote-mcp.ts` の `startHost`）の本番の拒否（タスク P-T9a。設計 §6「組み上がるまで起動しない」）。
 *
 * mainnet を選ぶ起動は、鍵・ほかの env の値を読む前に止まる: env の値の読み取り 0 回、子の起動 0 回、一時ディレクトリ・ファイルの作成 0 回、
 * MCP の入口の組み立て 0 回、listen 0 回、送信（fetch）0 回。process は固定の 1 行で exit 2。
 * 子の起動・fs・入口の組み立ては spy に差し替える（拒否が外れていても、何も作らずに数だけ残る）。
 */
import http from "node:http";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const spawned = vi.hoisted(() => ({ children: 0, dirs: 0, files: 0, ingress: 0 }));

vi.mock("../fixtures/loopback.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fixtures/loopback.js")>()),
  startListening: vi.fn(async () => {
    spawned.children += 1;
    throw new Error("child creation is blocked in this test");
  }),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const blocked = (counter: "dirs" | "files") => vi.fn(async () => {
    spawned[counter] += 1;
    throw new Error("fs is blocked in this test");
  });
  const mkdtemp = blocked("dirs");
  const mkdir = blocked("dirs");
  const writeFile = blocked("files");
  return { ...actual, default: { ...actual, mkdtemp, mkdir, writeFile }, mkdtemp, mkdir, writeFile };
});
vi.mock("../../src/mcp/ingress.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/mcp/ingress.js")>()),
  createMcpIngress: vi.fn(() => {
    spawned.ingress += 1;
    throw new Error("ingress is blocked in this test");
  }),
}));

import { runToExit } from "../fixtures/loopback.js";
import { ROUTER_PROCESS_MAINNET_REFUSAL } from "../../tools/rails-entry.js";
import { RAILS_NONE } from "../../tools/remote-mcp-config.js";
import { LAUNCHER_MAINNET_REFUSAL, LAUNCHER_TEST_OVERRIDE_REFUSAL, hostTestOverrideKeysOf, launcherSelectsMainnet, productionHostOptionsOf, startHost, type HostOptions } from "../../tools/remote-mcp.js";
import { PRODUCTION_DEPLOYMENT_CONSTANTS } from "../../src/deployment-constants.js";
import { TEST_MAINNET_SHAPE_CONSTANTS } from "../fixtures/mainnet-shape-config.js";

class ExitCalled extends Error {
  constructor(readonly code: number | undefined) {
    super("exit");
  }
}

/** 公開の起動に要る鍵（試験の値）。受取先は欠く: 拒否が外れた時も `hostPlanOf` が鍵を読んだ後に止まり、子・fs に届かない。 */
const BASE_ENV: Record<string, string> = {
  SUBETHA_OUTBOUND_PRIVATE_KEY: `0x${"ab".repeat(32)}`,
  SUBETHA_OUTBOUND_MPP_KEY: `0x${"cd".repeat(32)}`,
  SUBETHA_EVM_FACILITATOR_KEY: `0x${"ef".repeat(32)}`,
  PATH: "/usr/bin",
};

const PUBLIC_OPTIONS: HostOptions = { activation: RAILS_NONE, bind: "0.0.0.0", port: 0, journalPath: "/nonexistent/journal.ndjson" };

let listens: ReturnType<typeof vi.spyOn>;
let fetches: ReturnType<typeof vi.spyOn>;
let stderr: string[];
const originalEnv = process.env;

beforeEach(() => {
  spawned.children = 0;
  spawned.dirs = 0;
  spawned.files = 0;
  spawned.ingress = 0;
  listens = vi.spyOn(http.Server.prototype, "listen").mockImplementation(() => {
    throw new Error("listen is blocked in this test");
  });
  fetches = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("send is blocked in this test");
  });
  stderr = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  });
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new ExitCalled(code);
  }) as never);
});
afterEach(() => {
  process.env = originalEnv;
  vi.restoreAllMocks();
});

describe("launcher refuses mainnet（鍵の読み取り・子・fs・入口・listen・送信は 0 回）", () => {
  test.each([
    ["選択肢 mainnetFirstRoute（10 月の branch）", { ...PUBLIC_OPTIONS, bind: "127.0.0.1", mainnetFirstRoute: true as const }, {}],
    ["env SUBETHA_MAINNET_FIRST_ROUTE", PUBLIC_OPTIONS, { SUBETHA_MAINNET_FIRST_ROUTE: "1" }],
    ["env SUBETHA_MAINNET_PUBLIC", PUBLIC_OPTIONS, { SUBETHA_MAINNET_PUBLIC: "1" }],
    ["env SUBETHA_MAINNET_PUBLIC（空の値でも名前があれば）", PUBLIC_OPTIONS, { SUBETHA_MAINNET_PUBLIC: "" }],
    ["facilitator の env が 8453 を名指す", PUBLIC_OPTIONS, { SUBETHA_EVM_FACILITATOR_GAS_CAP_8453: "1" }],
    ["mainnet の形の facilitator の env", PUBLIC_OPTIONS, { EVM_FACILITATOR_MAINNET_RPC_URL: "https://rpc.example.invalid" }],
    // 値で network を選ぶ env（秘密ではない。値を読むのはこれらの名前だけ）。大文字・空白・先頭の 0・混在を含む。
    ["SUBETHA_X402_OUTBOUND_NETWORK=eip155:8453", PUBLIC_OPTIONS, { SUBETHA_X402_OUTBOUND_NETWORK: "eip155:8453" }],
    ["SUBETHA_X402_OUTBOUND_NETWORK の大文字・空白", PUBLIC_OPTIONS, { SUBETHA_X402_OUTBOUND_NETWORK: " EIP155:8453 " }],
    ["SUBETHA_X402_OUTBOUND_NETWORK の先頭の 0", PUBLIC_OPTIONS, { SUBETHA_X402_OUTBOUND_NETWORK: "eip155:08453" }],
    ["EVM_FACILITATOR_NETWORKS が testnet と 8453 を混ぜる", PUBLIC_OPTIONS, { EVM_FACILITATOR_NETWORKS: "eip155:84532, eip155:8453" }],
    ["SUBETHA_EVM_FACILITATOR_NETWORKS=eip155:4217", PUBLIC_OPTIONS, { SUBETHA_EVM_FACILITATOR_NETWORKS: "eip155:4217" }],
    ["ほかの `_NETWORK` の env が mainnet を名指す", PUBLIC_OPTIONS, { SUBETHA_SOMETHING_NETWORK: "eip155:8453" }],
  ])("launcher refuses mainnet: %s", async (_label, options, extra) => {
    const reads: string[] = [];
    process.env = new Proxy({ ...BASE_ENV, ...extra } as NodeJS.ProcessEnv, {
      get(target, name, receiver) {
        if (typeof name === "string") reads.push(name);
        return Reflect.get(target, name, receiver) as unknown;
      },
    });
    const error = await startHost(options).then(
      () => undefined,
      (e: unknown) => e,
    );
    process.env = originalEnv;
    expect(error).toBeInstanceOf(ExitCalled);
    expect((error as ExitCalled).code).toBe(2);
    // 値を読んだ env は network を選ぶ名前（`_NETWORK`・`_NETWORKS` で終わる）だけ。鍵の値は読まない。
    expect(reads.filter((name) => !/_NETWORKS?$/.test(name))).toEqual([]);
    expect({ ...spawned, listens: listens.mock.calls.length, sends: fetches.mock.calls.length }).toEqual({ children: 0, dirs: 0, files: 0, ingress: 0, listens: 0, sends: 0 });
    expect(stderr).toEqual([`${LAUNCHER_MAINNET_REFUSAL}\n`]);
  });

  // P-T13b の 7: mainnet を選ぶ起動は、試験のための差し替え（束・子の script・足す env・port・間隔）を受けない。下の本番の拒否とは別の守り。
  test.each([
    ["試験の束（mainnet の形を持つ）", { ...PUBLIC_OPTIONS, bind: "127.0.0.1", mainnetPublic: true as const, deploymentConstantsForTest: TEST_MAINNET_SHAPE_CONSTANTS }, {}, {}],
    ["本番の束の写し（同じ中身でも、差し替えの欄があれば拒む）", { ...PUBLIC_OPTIONS, mainnetPublic: true as const, deploymentConstantsForTest: { ...PRODUCTION_DEPLOYMENT_CONSTANTS } }, {}, {}],
    ["facilitator の port の差し替え", { ...PUBLIC_OPTIONS, mainnetPublic: true as const, evmFacilitatorPortForTest: 1 }, {}, {}],
    ["子の script の差し替え（env で mainnet を選ぶ）", PUBLIC_OPTIONS, { SUBETHA_MAINNET_PUBLIC: "1" }, { childScriptForTest: "/nonexistent/child.ts" }],
    ["facilitator の子に足す env", PUBLIC_OPTIONS, { SUBETHA_MAINNET_PUBLIC: "1" }, { facilitatorEnvExtraForTest: { A: "b" } }],
    ["立て直しの間隔の差し替え", { ...PUBLIC_OPTIONS, mainnetPublic: true as const }, {}, { facilitatorRestartMsForTest: 1 }],
  ])("launcher refuses test-only overrides on a mainnet launch: %s", async (_label, options, extra, overrides) => {
    const reads: string[] = [];
    process.env = new Proxy({ ...BASE_ENV, ...extra } as NodeJS.ProcessEnv, {
      get(target, name, receiver) {
        if (typeof name === "string") reads.push(name);
        return Reflect.get(target, name, receiver) as unknown;
      },
    });
    const error = await startHost(options as HostOptions, overrides).then(
      () => undefined,
      (e: unknown) => e,
    );
    process.env = originalEnv;
    expect(error).toBeInstanceOf(ExitCalled);
    expect((error as ExitCalled).code).toBe(2);
    expect(reads.filter((name) => !/_NETWORKS?$/.test(name))).toEqual([]);
    expect({ ...spawned, listens: listens.mock.calls.length, sends: fetches.mock.calls.length }).toEqual({ children: 0, dirs: 0, files: 0, ingress: 0, listens: 0, sends: 0 });
    expect(stderr).toEqual([`${LAUNCHER_TEST_OVERRIDE_REFUSAL}\n`]);
  });

  test("欄があるだけで拒む: 値が `undefined`・継いだ欄・数えられない欄・getter（getter は呼ばない。env の秘密の値も読まない）。選択肢と差し替えのどちらでも", async () => {
    let getterCalls = 0;
    const base = { ...PUBLIC_OPTIONS, mainnetPublic: true as const };
    const shaped: [string, object, object][] = [
      ["値が undefined", { ...base, deploymentConstantsForTest: undefined }, {}],
      ["継いだ欄（選択肢）", Object.assign(Object.create({ deploymentConstantsForTest: TEST_MAINNET_SHAPE_CONSTANTS }) as object, base), {}],
      ["数えられない欄（選択肢）", Object.defineProperty({ ...base }, "deploymentConstantsForTest", { enumerable: false, value: TEST_MAINNET_SHAPE_CONSTANTS }), {}],
      ["getter（選択肢）", Object.defineProperty({ ...base }, "deploymentConstantsForTest", { enumerable: true, get: () => ((getterCalls += 1), TEST_MAINNET_SHAPE_CONSTANTS) }), {}],
      ["継いだ欄（差し替え）", base, Object.create({ childScriptForTest: "/nonexistent/child.ts" }) as object],
      ["数えられない欄（差し替え）", base, Object.defineProperty({}, "facilitatorEnvExtraForTest", { enumerable: false, value: { A: "b" } })],
      ["getter（差し替え）", base, Object.defineProperty({}, "childEnvExtraForTest", { enumerable: true, get: () => ((getterCalls += 1), {}) })],
      ["値が undefined（差し替え）", base, { facilitatorRestartMsForTest: undefined }],
    ];
    for (const [label, options, overrides] of shaped) {
      stderr.length = 0;
      const reads: string[] = [];
      process.env = new Proxy({ ...BASE_ENV } as NodeJS.ProcessEnv, {
        get(target, name, receiver) {
          if (typeof name === "string") reads.push(name);
          return Reflect.get(target, name, receiver) as unknown;
        },
      });
      const error = await startHost(options as HostOptions, overrides as never).then(
        () => undefined,
        (e: unknown) => e,
      );
      process.env = originalEnv;
      expect(error, label).toBeInstanceOf(ExitCalled);
      expect(stderr, label).toEqual([`${LAUNCHER_TEST_OVERRIDE_REFUSAL}\n`]);
      expect(reads.filter((name) => !/_NETWORKS?$/.test(name)), label).toEqual([]);
    }
    expect(getterCalls).toBe(0);
    expect({ ...spawned, listens: listens.mock.calls.length, sends: fetches.mock.calls.length }).toEqual({ children: 0, dirs: 0, files: 0, ingress: 0, listens: 0, sends: 0 });
  });

  test("mainnet を選ぶ起動が使う選択肢の写し: 試験の欄・継いだ欄・数えられない欄・getter は写らない（束を選ぶ欄が無い = 本番の束そのもの）", () => {
    const inherited = Object.assign(Object.create({ deploymentConstantsForTest: TEST_MAINNET_SHAPE_CONSTANTS, bind: "0.0.0.0" }) as object, { ...PUBLIC_OPTIONS, mainnetPublic: true as const, evmFacilitatorPortForTest: 1 });
    Object.defineProperty(inherited, "x402EntryOriginForTest", { enumerable: false, value: "http://127.0.0.1:1" });
    Object.defineProperty(inherited, "port", { enumerable: true, get: () => 1 });
    const copy = productionHostOptionsOf(inherited as HostOptions);
    expect(Object.isFrozen(copy)).toBe(true);
    expect(Object.getPrototypeOf(copy)).toBe(Object.prototype);
    expect(hostTestOverrideKeysOf(copy, {})).toEqual([]);
    expect(copy.deploymentConstantsForTest).toBeUndefined();
    // 写るのは、自分の数えられる、値の欄だけ（getter の `port` は写らない。継いだ `bind` ではなく自分の `bind`）。
    expect(Object.keys(copy).sort()).toEqual(["activation", "bind", "journalPath", "mainnetPublic"]);
    expect(copy.bind).toBe(PUBLIC_OPTIONS.bind);
    expect(copy.mainnetPublic).toBe(true);
  });

  test("差し替えの名前の一覧: `ForTest` で終わる欄（選択肢と差し替えの両方。値は読まず、返さない）", () => {
    expect(hostTestOverrideKeysOf(PUBLIC_OPTIONS, {})).toEqual([]);
    expect(hostTestOverrideKeysOf({ ...PUBLIC_OPTIONS, mainnetPublic: true }, { childScriptForTest: undefined })).toEqual(["childScriptForTest"]);
    expect(hostTestOverrideKeysOf({ ...PUBLIC_OPTIONS, x402EntryOriginForTest: "http://127.0.0.1:1", deploymentConstantsForTest: TEST_MAINNET_SHAPE_CONSTANTS }, { drainTimeoutMsForTest: 1, childEnvExtraForTest: {} })).toEqual([
      "childEnvExtraForTest",
      "deploymentConstantsForTest",
      "drainTimeoutMsForTest",
      "x402EntryOriginForTest",
    ]);
  });

  test("testnet の起動は mainnet と判定しない（値を読むのは network を選ぶ名前だけ）", () => {
    const reads: string[] = [];
    const env = new Proxy({ ...BASE_ENV, SUBETHA_EVM_FACILITATOR_GAS_CAP_84532: "1", EVM_FACILITATOR_NETWORKS: "eip155:84532" } as Record<string, string>, {
      get(target, name, receiver) {
        if (typeof name === "string") reads.push(name);
        return Reflect.get(target, name, receiver) as unknown;
      },
    });
    expect(launcherSelectsMainnet(PUBLIC_OPTIONS, env)).toBe(false);
    expect(reads).toEqual(["EVM_FACILITATOR_NETWORKS"]);
  });
});

/** 実行の入口そのもの（別 process）。cwd は repo の根。拒否は鍵・子・一時ディレクトリの前で、固定の 1 行と exit 2。 */
describe("実行の入口: 別 process で起動しても、mainnet は鍵を読む前に止まる", () => {
  const dummyKey = `0x${"12".repeat(32)}`;

  test.each([
    ["SUBETHA_X402_OUTBOUND_NETWORK=eip155:8453", { SUBETHA_X402_OUTBOUND_NETWORK: "eip155:8453" }],
    ["SUBETHA_MAINNET_PUBLIC", { SUBETHA_MAINNET_PUBLIC: "1" }],
    ["EVM_FACILITATOR_NETWORKS=EIP155:8453", { EVM_FACILITATOR_NETWORKS: "EIP155:8453" }],
  ])("tools/remote-mcp.ts（%s）", async (_label, extra) => {
    const result = await runToExit("tools/remote-mcp.ts", [], { SUBETHA_OUTBOUND_PRIVATE_KEY: dummyKey, ...extra });
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(`${LAUNCHER_MAINNET_REFUSAL}\n`);
    expect(result.stdout).toBe("");
  });

  test.each([
    ["tools/remote-router-process.ts", { SUBETHA_X402_OUTBOUND_NETWORK: "eip155:8453", ROUTER_CONFIG_PATH: "/nonexistent/router.json" }],
    ["tools/remote-router-process.ts", { ROUTER_CONFIG_PATH: "/nonexistent/router.json" }],
    ["tools/remote-router-process.ts", {}],
    ["tools/private-v2-joint-router-process.ts", { SUBETHA_X402_OUTBOUND_NETWORK: "eip155:8453" }],
    ["tools/private-v2-joint-router-process.ts", { ROUTER_CONFIG_PATH: "/nonexistent/router.json" }],
    ["tools/evm-testnets-router-process.ts", { SUBETHA_X402_OUTBOUND_NETWORK: "eip155:8453" }],
    ["tools/evm-testnets-router-process.ts", { ROUTER_CONFIG_PATH: "/nonexistent/router.json" }],
    // ローカルの e2e の起動側も、鍵（`T7_PAYER_PRIVATE_KEY`）を読む前に同じ入口の検査を通る。
    ["tools/t7-router-process.ts", { ROUTER_CONFIG_PATH: "/nonexistent/router.json" }],
    ["tools/t7-router-process.ts", { SUBETHA_X402_OUTBOUND_NETWORK: "eip155:8453", T7_PAYER_PRIVATE_KEY: `0x${"12".repeat(32)}` }],
  ])("%s %j: 送信の network が mainnet・設定が無い・読めない → 固定の 1 行で exit 2（鍵の能力を作らない）", async (script, extra) => {
    const result = await runToExit(script, [], { SUBETHA_OUTBOUND_X402_KEY: dummyKey, SUBETHA_OUTBOUND_MPP_KEY: dummyKey, ...extra });
    expect(result.code).toBe(2);
    expect(result.stderr).toBe(ROUTER_PROCESS_MAINNET_REFUSAL);
    expect(result.stdout).toBe("");
  });
});
