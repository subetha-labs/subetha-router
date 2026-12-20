/**
 * **本物の道は、リポジトリの承認の記録が「未承認」の間、何もしない**（タスク P-T14b の b4。レビュー 1 回目の後）。
 *
 * 本物の鍵・本物の transport・子の起動に届く関数（入口・2 つの子・起動側の組み立て）を、実行ファイルを通さずに **直接 import して呼ぶ**。
 * 設定は全てそろえ（範囲のファイル・鍵のファイルは実在し、範囲に合う「承認済み」の合成の記録のファイルもある）、実行しているファイルの名前も
 * 本物の実行ファイルのものにする。それでも、どの関数も `approval/not_approved` で拒み、次のことが 1 回も起きない（じかに見る）:
 * - env の指すファイル・directory に触れる（`node:fs`・`node:fs/promises` の全ての口を記録つきでくるむ）
 * - 子のプロセスを作る（`node:child_process` の全ての口を記録つきでくるむ）
 * - transport を作る（`createGuardedTransport` を記録つきでくるむ）
 * - このプロセスの env に鍵を置く
 * 本物の関数は、承認の記録・実行しているファイルの名前・数の記録の持ち主の検査を、引数で受けない（引数の数と、module の export の一覧で固定する）。
 */
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const spy = vi.hoisted(() => ({ fs: [] as string[], spawns: [] as string[], transports: 0 }));

function wrapAll<T extends Record<string, unknown>>(actual: T, note: (name: string, args: unknown[]) => void, skip: readonly string[] = []): T {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(actual)) {
    out[name] =
      typeof value === "function" && !/^[A-Z]/.test(name) && !skip.includes(name)
        ? function (this: unknown, ...args: unknown[]) {
            note(name, args);
            return (value as (...a: unknown[]) => unknown).apply(this, args);
          }
        : value;
  }
  return out as T;
}

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  const wrapped = wrapAll(actual as unknown as Record<string, unknown>, (name, args) => spy.fs.push(`${name} ${typeof args[0] === "string" ? args[0] : `<${typeof args[0]}>`}`));
  return { ...wrapped, default: wrapped };
});
vi.mock("node:fs/promises", async (original) => {
  const actual = await original<typeof import("node:fs/promises")>();
  const wrapped = wrapAll(actual as unknown as Record<string, unknown>, (name, args) => spy.fs.push(`promises.${name} ${typeof args[0] === "string" ? args[0] : `<${typeof args[0]}>`}`));
  return { ...wrapped, default: wrapped };
});
vi.mock("node:child_process", async (original) => {
  const actual = await original<typeof import("node:child_process")>();
  const wrapped = wrapAll(actual as unknown as Record<string, unknown>, (name) => {
    spy.spawns.push(name);
    throw new Error("no child process in this test");
  });
  return { ...wrapped, default: wrapped };
});
vi.mock("../../src/net/guarded-fetch.js", async (original) => {
  const actual = await original<typeof import("../../src/net/guarded-fetch.js")>();
  return {
    ...actual,
    createGuardedTransport: () => {
      spy.transports += 1;
      throw new Error("no transport in this test");
    },
  };
});

const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
const os = await import("node:os");
const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
const { MAINNET_FACILITATOR_ENV: F } = await import("../../src/shared/self-facilitator.js");
const { MAINNET_PUBLIC } = await import("../../tools/remote-mcp-config.js");
const { MAINNET_PUBLIC_HOST_ENV: H } = await import("../../tools/remote-mcp.js");
const { baseSepoliaShapeConstantsOf, mainnetShapeHostOptionsOf } = await import("../fixtures/mainnet-shape-host.js");
const child = await import("../live/child.js");
const compose = await import("../live/compose.js");
const entryCore = await import("../live/entry-core.js");
const { LIVE_ENTRY_SCRIPT, LIVE_ENV, LIVE_FACILITATOR_CHILD_SCRIPT, LIVE_ROUTER_CHILD_SCRIPT } = await import("../live/env.js");
const { LiveRefusal } = await import("../live/refusal.js");
const { scopeSha256Of } = await import("../live/scope.js");

const REPO = path.resolve(import.meta.dirname, "../..");
const PORT = 18_403;
const RECIPIENT = "0x00000000000000000000000000000000000c0ffe";
const PAY_TO = "0x0000000000000000000000000000000000000a11";

let dir = "";
let keys: Record<"buyer" | "router" | "gas", `0x${string}`>;
const savedEnv = { ...process.env };
const savedArgv1 = process.argv[1];

/** 全てそろった設定を作る（ファイルは実在する）。戻り値は、このプロセスの env に置いた名前。 */
function arrange(): void {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "live-inert-"));
  keys = { buyer: generatePrivateKey(), router: generatePrivateKey(), gas: generatePrivateKey() };
  const address = { buyer: privateKeyToAccount(keys.buyer).address, router: privateKeyToAccount(keys.router).address, gas: privateKeyToAccount(keys.gas).address };
  const upstreams = [{ profile: MAINNET_PUBLIC.profileId, origin: "https://provider.test", path: "/v1/paid", payTo: [PAY_TO] }];
  const scope = {
    v: 1,
    chain: 84532,
    limits: { maxSuccesses: 3, maxAttempts: 6, maxBuyerSignatures: 6, maxRouterSignatures: 6, maxSends: 6, maxGasSpendWei: "500000000000000" },
    upstream: { origin: "https://provider.test", path: "/v1/paid", payTo: PAY_TO, amount: "10000" },
    amounts: { upstream: "10000", fee: "3000", buyerPayment: "13000" },
    addresses: { buyer: address.buyer, routerSigner: address.router, gasSigner: address.gas, recipient: RECIPIENT },
    rpc: { operators: [{ name: "Operator A", hosts: ["rpc.operator-a.test"] }, { name: "Operator B", hosts: ["rpc.operator-b.test"] }], send: "Operator B", evidence: "Operator A" },
    entry: { bind: "127.0.0.1" },
    publicOrigin: "https://router.example",
  };
  const file = (name: string, text: string, mode = 0o600): string => {
    const full = path.join(dir, name);
    fs.writeFileSync(full, text, { mode });
    return full;
  };
  const scopeFile = file("scope.json", JSON.stringify(scope));
  // 範囲に合う「承認済み」の合成の記録も置く（本物の道は、これを読む口を持たない）。
  file("approval.json", JSON.stringify({ v: 1, task: "P-T14c", id: "a-1", status: "approved", approvedOn: "2026-12-20", scopeSha256: scopeSha256Of(fs.readFileSync(scopeFile)), actions: { connect: true, buyerSign: true, routerSign: true, send: true, purchase: true }, funding: { recorded: true, by: "x", on: "2026-12-20" }, resumesStop: null }));
  const config = file("router.config.json", JSON.stringify({ router: { handover: { upstreams } }, x402: { inboundEvidence: { "eip155:84532": { ...MAINNET_PUBLIC.evidence, expectedImplementation: baseSepoliaShapeConstantsOf(PORT).mainnetShape!.usdc.expectedImplementation } } } }));
  const env: Record<string, string> = {
    [LIVE_ENV.chain]: "84532",
    [LIVE_ENV.scopeFile]: scopeFile,
    [LIVE_ENV.ledgerFile]: path.join(dir, "counts.ndjson"),
    [LIVE_ENV.ledgerInit]: "1",
    [LIVE_ENV.permitDir]: path.join(dir, "permits"),
    [LIVE_ENV.buyerKeyFile]: file("buyer.key", `${keys.buyer}\n`),
    [LIVE_ENV.routerKeyFile]: file("router.key", `${keys.router}\n`),
    [LIVE_ENV.gasKeyFile]: file("gas.key", `${keys.gas}\n`),
    [LIVE_ENV.buyerAddress]: address.buyer,
    [LIVE_ENV.routerSigner]: address.router,
    [LIVE_ENV.sendOperator]: "Operator B",
    [LIVE_ENV.evidenceOperator]: "Operator A",
    [LIVE_ENV.facilitatorPort]: String(PORT),
    [LIVE_ENV.entryPort]: "18503",
    [LIVE_ENV.journal]: path.join(dir, "state", "journal.ndjson"),
    [LIVE_ENV.pids]: path.join(dir, "pids.log"),
    [H.gasSigner]: address.gas,
    [H.sendRpcUrl]: "https://rpc.operator-b.test/v1/SEND",
    [H.evidenceRpcUrl]: "https://rpc.operator-a.test/v1/EVIDENCE",
    [H.publicOrigin]: "https://router.example",
    [H.recipient]: RECIPIENT,
    [H.upstreams]: JSON.stringify(upstreams),
    // 子の設定（Router と facilitator）。鍵も env にある。
    SUBETHA_OUTBOUND_X402_KEY: keys.router,
    SUBETHA_X402_OUTBOUND_NETWORK: "eip155:84532",
    ROUTER_INBOUND_EVIDENCE_RPC_URL: "https://rpc.operator-a.test/v1/EVIDENCE",
    ROUTER_HTTP_HOST: "127.0.0.1",
    ROUTER_X402_ENTRY_BASE_URL: "https://router.example",
    ROUTER_CONFIG_PATH: config,
    [F.networks]: "eip155:84532",
    [F.rpcUrl]: "https://rpc.operator-b.test/v1/SEND",
    [F.key]: keys.gas,
    [F.expectedSigner]: address.gas,
    [F.payTo]: RECIPIENT,
    [F.journal]: path.join(dir, "facilitator", "journal.ndjson"),
    [F.checkpoint]: path.join(dir, "facilitator", "journal.checkpoint.json"),
  };
  Object.assign(process.env, env);
}

beforeEach(() => {
  arrange();
  spy.fs.length = 0;
  spy.spawns.length = 0;
  spy.transports = 0;
});
afterEach(() => {
  for (const name of Object.keys(process.env)) if (!Object.hasOwn(savedEnv, name)) delete process.env[name];
  Object.assign(process.env, savedEnv);
  process.argv[1] = savedArgv1!;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function refusalOf(work: () => unknown): Promise<string> {
  try {
    await work();
  } catch (error) {
    if (error instanceof LiveRefusal) return `${error.step}/${error.code}`;
    throw error;
  }
  return "no refusal";
}

/** 何も起きていない: env の指す所（一時 directory の下）に触れていない・子を作っていない・transport を作っていない・新しいファイルが無い。 */
function expectInert(): void {
  expect(spy.fs.filter((call) => call.includes(dir))).toEqual([]);
  expect(spy.spawns).toEqual([]);
  expect(spy.transports).toBe(0);
  expect(fs.readdirSync(dir).sort()).toEqual(["approval.json", "buyer.key", "gas.key", "router.config.json", "router.key", "scope.json"]);
  expect(Object.hasOwn(process.env, H.routerKey) || Object.hasOwn(process.env, H.gasKey)).toBe(false);
}

const composeInput = () => ({
  options: mainnetShapeHostOptionsOf({ facilitatorPort: PORT, entryPort: 18_504, journalPath: path.join(dir, "state", "journal.ndjson"), constants: baseSepoliaShapeConstantsOf(PORT) }),
  overrides: { childScriptForTest: LIVE_ROUTER_CHILD_SCRIPT, facilitatorScriptForTest: LIVE_FACILITATOR_CHILD_SCRIPT },
  keyEnv: { [H.routerKey]: keys.router, [H.gasKey]: keys.gas },
});

const REAL: [string, string, () => unknown][] = [
  ["入口（`runRealLiveEntry`）", LIVE_ENTRY_SCRIPT, () => entryCore.runRealLiveEntry()],
  ["Router の子（`realLiveRouterChildPlan`）", LIVE_ROUTER_CHILD_SCRIPT, () => child.realLiveRouterChildPlan()],
  ["facilitator の子（`realLiveFacilitatorChildOptions`）", LIVE_FACILITATOR_CHILD_SCRIPT, () => child.realLiveFacilitatorChildOptions({ stdout: () => {}, stderr: () => {} })],
  ["起動側の組み立て（`composeRealLiveHost`）", LIVE_ENTRY_SCRIPT, () => compose.composeRealLiveHost(composeInput())],
];

describe("本物の道を直接に import して呼ぶ（承認の記録は「未承認」）", () => {
  test("対照: 記録つきの包みは働いている（fs・子のプロセス・transport の呼び出しが記録される）", async () => {
    const nodeFs = await import("node:fs");
    const childProcess = await import("node:child_process");
    const guarded = await import("../../src/net/guarded-fetch.js");
    nodeFs.readFileSync(path.join(dir, "scope.json"));
    nodeFs.openSync(path.join(dir, "buyer.key"), "r");
    expect(spy.fs.filter((call) => call.includes(dir)).map((call) => call.split(" ")[0])).toEqual(["readFileSync", "openSync"]);
    expect(() => childProcess.spawn("true")).toThrow();
    expect(spy.spawns).toEqual(["spawn"]);
    expect(() => guarded.createGuardedTransport({ allowLoopback: false, report: () => {} })).toThrow();
    expect(spy.transports).toBe(1);
  });

  test.each(REAL)("%s: 実行しているファイルが本物の実行ファイルでも、`approval/not_approved` で拒み、何も起きない", async (_name, script, call) => {
    process.argv[1] = path.join(REPO, script);
    expect(await refusalOf(call)).toBe("approval/not_approved");
    expectInert();
  });

  test.each(REAL.slice(0, 3))("%s: 別の script から呼ぶと、呼び出しの検査で拒む（承認の記録より前）。何も起きない", async (_name, _script, call) => {
    // この試験の runner が、実行しているファイル（本物の実行ファイルではない）。
    expect(await refusalOf(call)).toBe("invocation/production_entry");
    expectInert();
    // 通しの実行ファイルの名前にしても、本物の道は通さない（許す名前は、本物の道が自分で決めている）。
    process.argv[1] = path.join(REPO, "tests/fixtures/mainnet-live-demo/entry.ts");
    expect(await refusalOf(call)).toBe("invocation/production_entry");
    expectInert();
  });

  test("起動側の組み立ては、渡された鍵をこのプロセスの env に置く前に拒む", async () => {
    expect(await refusalOf(() => compose.composeRealLiveHost(composeInput()))).toBe("approval/not_approved");
    expect(process.env[H.routerKey]).toBeUndefined();
    expect(process.env[H.gasKey]).toBeUndefined();
    expectInert();
  });

  test("本物の関数は、承認の記録・実行しているファイル・数の記録の持ち主の検査を引数で受けない（引数の数で固定する）", () => {
    expect(entryCore.runRealLiveEntry.length).toBe(0);
    expect(child.realLiveRouterChildPlan.length).toBe(0);
    // 出力の口（stdout・stderr）だけ。
    expect(child.realLiveFacilitatorChildOptions.length).toBe(1);
    // 起動側の選択肢・子の実行ファイル・鍵の env の 1 つの値だけ（承認の記録の欄は無い: 見ても使わない）。
    expect(compose.composeRealLiveHost.length).toBe(1);
  });

  test("module の export は、本物の道（引数なし）と、合成の道（合成の部品だけを受ける）だけ。両方が通る中身は export していない", () => {
    expect(Object.keys(entryCore).sort()).toEqual(["liveConfigOf", "liveHostHandlesOf", "runRealLiveEntry", "runSyntheticLiveEntry"]);
    expect(Object.keys(compose).sort()).toEqual(["composeRealLiveHost", "composeSyntheticLiveHost"]);
    expect(Object.keys(child).sort()).toEqual(["LIVE_DEFAULT_MAX_LOG_RANGE", "LIVE_RPC_DEADLINE_MS", "LIVE_RPC_MAX_RESPONSE_BYTES", "ROUTER_KEY_ENV", "realLiveFacilitatorChildOptions", "realLiveRouterChildPlan", "syntheticLiveFacilitatorChildOptions", "syntheticLiveRouterChildPlan"]);
  });

  test("合成の道に、本物の鍵・本物の実行ファイルの名前を渡しても、本物の副作用に届かない", async () => {
    const record = JSON.parse(fs.readFileSync(path.join(dir, "approval.json"), "utf8")) as unknown;
    // 入口: 鍵は種から求める（鍵のファイルを読む口が無い）。範囲の届け出は本物の鍵のアドレスなので、合わずに拒む。
    const hooks = { dialForTest: () => ({ host: "127.0.0.1", port: 1 }) };
    const DEMO = { entry: "tests/fixtures/mainnet-live-demo/entry.ts", router: "tests/fixtures/mainnet-live-demo/router-child.ts", facilitator: "tests/fixtures/mainnet-live-demo/facilitator-child.ts" };
    // 入口: 本物の実行ファイルの名前（`tests/live/`）では、合成の道は始まらない（`tests/fixtures/` の下の名前だけ）。
    const entryInput = { env: process.env, approvalRecord: record, seed: "ab".repeat(16), hooks };
    expect(await refusalOf(() => entryCore.runSyntheticLiveEntry({ ...entryInput, mainScript: path.join(REPO, LIVE_ENTRY_SCRIPT), allowedMainScripts: [LIVE_ENTRY_SCRIPT], childScripts: { router: DEMO.router, facilitator: DEMO.facilitator } }))).toBe("invocation/synthetic_scripts");
    expect(await refusalOf(() => entryCore.runSyntheticLiveEntry({ ...entryInput, mainScript: path.join(REPO, DEMO.entry), allowedMainScripts: [DEMO.entry], childScripts: { router: LIVE_ROUTER_CHILD_SCRIPT, facilitator: LIVE_FACILITATOR_CHILD_SCRIPT } }))).toBe("invocation/synthetic_scripts");
    // 通しの名前でも: 鍵は種から求める（鍵のファイルを読む口が無い）。範囲の届け出は本物の鍵のアドレスなので、合わずに拒む。
    const entry = await refusalOf(() => entryCore.runSyntheticLiveEntry({ ...entryInput, mainScript: path.join(REPO, DEMO.entry), allowedMainScripts: [DEMO.entry], childScripts: { router: DEMO.router, facilitator: DEMO.facilitator } }));
    expect(entry).toBe("keys/buyer_address_mismatch");
    expect(spy.fs.filter((call) => /\.key$/.test(call))).toEqual([]);
    expect(spy.spawns).toEqual([]);
    // 子: 本物の実行ファイルの名前では始まらない。通しの名前でも、env の鍵（本物の鍵に見立てたもの）は、種から求めた鍵でないので拒む。
    // 差し替え無しでは始まらない。
    // （子の env には、入口が渡す起動の印がある。入口の env には無い。）
    const base = { env: { ...process.env, [LIVE_ENV.sessionNonce]: "cd".repeat(32) }, approvalRecord: record, seed: "ab".repeat(16), parentHolds: () => true };
    expect(await refusalOf(() => child.syntheticLiveRouterChildPlan({ ...base, mainScript: path.join(REPO, LIVE_ROUTER_CHILD_SCRIPT), allowedMainScripts: [LIVE_ROUTER_CHILD_SCRIPT], hooks }))).toBe("invocation/synthetic_scripts");
    expect(await refusalOf(() => child.syntheticLiveFacilitatorChildOptions({ ...base, mainScript: path.join(REPO, LIVE_FACILITATOR_CHILD_SCRIPT), allowedMainScripts: [LIVE_FACILITATOR_CHILD_SCRIPT], hooks }, { stdout: () => {}, stderr: () => {} }))).toBe("invocation/synthetic_scripts");
    expect(await refusalOf(() => child.syntheticLiveRouterChildPlan({ ...base, mainScript: path.join(REPO, DEMO.router), allowedMainScripts: [DEMO.router], hooks }))).toBe("keys/not_synthetic");
    expect(await refusalOf(() => child.syntheticLiveFacilitatorChildOptions({ ...base, mainScript: path.join(REPO, DEMO.facilitator), allowedMainScripts: [DEMO.facilitator], hooks }, { stdout: () => {}, stderr: () => {} }))).toBe("keys/not_synthetic");
    expect(await refusalOf(() => child.syntheticLiveRouterChildPlan({ ...base, mainScript: path.join(REPO, DEMO.router), allowedMainScripts: [DEMO.router], hooks: undefined as never }))).toBe("invocation/synthetic_hooks");
    expect(await refusalOf(() => entryCore.runSyntheticLiveEntry({ ...entryInput, hooks: undefined as never, mainScript: path.join(REPO, DEMO.entry), allowedMainScripts: [DEMO.entry], childScripts: { router: DEMO.router, facilitator: DEMO.facilitator } }))).toBe("invocation/synthetic_hooks");
    // 組み立て: 本物の子の実行ファイルの名前では、鍵を env に置く前に拒む。
    const options = { bind: "127.0.0.1" } as never;
    expect(await refusalOf(() => compose.composeSyntheticLiveHost({ options, overrides: { childScriptForTest: LIVE_ROUTER_CHILD_SCRIPT, facilitatorScriptForTest: DEMO.facilitator } }, "ab".repeat(16)))).toBe("invocation/synthetic_scripts");
    expect(await refusalOf(() => compose.composeSyntheticLiveHost({ options, overrides: { childScriptForTest: DEMO.router } }, "ab".repeat(16)))).toBe("invocation/synthetic_scripts");
    expect(spy.transports).toBe(0);
    expect(spy.spawns).toEqual([]);
  });
});

describe("b5: 購入の進め方（`driver-run.ts`）は、入口が返したものだけを受ける", () => {
  test("購入の数を env で頼んでも、本物の入口は `approval/not_approved` で拒み、何も起きない（進め方は呼ばれない）", async () => {
    process.env[LIVE_ENV.purchases] = "3";
    process.argv[1] = path.join(REPO, LIVE_ENTRY_SCRIPT);
    expect(await refusalOf(() => entryCore.runRealLiveEntry())).toBe("approval/not_approved");
    expectInert();
  });

  // レビュー 2 回目の必須 1: 確かめるだけの起動も、本物の道では、リポジトリの承認の記録が「未承認」の間、何もしない。
  test.each([["初期化の指定あり", true], ["初期化の指定なし（数の記録のファイルが実在する）", false]])("確かめるだけの起動を env で頼んでも（%s）、本物の入口は `approval/not_approved` で拒み、何も起きない（数の記録を開かない）", async (_label, init) => {
    process.env[LIVE_ENV.verifyOnly] = "1";
    if (!init) {
      delete process.env[LIVE_ENV.ledgerInit];
      fs.writeFileSync(path.join(dir, "counts.ndjson"), "not a ledger\n");
      spy.fs.length = 0;
    }
    process.argv[1] = path.join(REPO, LIVE_ENTRY_SCRIPT);
    expect(await refusalOf(() => entryCore.runRealLiveEntry())).toBe("approval/not_approved");
    if (!init) {
      expect(fs.readFileSync(path.join(dir, "counts.ndjson"), "utf8")).toBe("not a ledger\n");
      fs.rmSync(path.join(dir, "counts.ndjson"));
    }
    expectInert();
  });

  test("進め方の module は、import しただけでは何もしない。口は 1 つで、入口の戻り値だけを受ける（承認の記録・鍵・差し替えを受けない）", async () => {
    const driverRun = await import("../live/driver-run.js");
    const driver = await import("../live/driver.js");
    expect(Object.keys(driverRun).sort()).toEqual(["LIVE_SETTLE_POLL_MS", "LIVE_SETTLE_WAIT_MS", "purchasesRequestedOf", "runLivePurchases"]);
    expect(driverRun.runLivePurchases.length).toBe(1);
    expect(driver.liveDriverOf.length).toBe(1);
    expectInert();
    // 購入の数: 0〜99 の 10 進だけ。それ以外は 0（買わない）。
    expect(["3", "0", "99", undefined, "", "100", "-1", "1e1", " 2", "0x2"].map(driverRun.purchasesRequestedOf)).toEqual([3, 0, 99, 0, 0, 0, 0, 0, 0, 0]);
  });
});
