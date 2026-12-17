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
import { LAUNCHER_MAINNET_REFUSAL, launcherSelectsMainnet, startHost, type HostOptions } from "../../tools/remote-mcp.js";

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
