/**
 * 試験の入口の起動の順（`tests/live/startup.ts`・`entry-core.ts`・`child.ts`。タスク P-T14b の b4）。
 *
 * 鍵を読む口と transport を作る口を、**記録つきの代わり**にして、(1)〜(4) のどの拒否でも「鍵の読み取り 0 回・transport の作成 0 回」を確かめる。
 * (5) の拒否では transport の作成が 0 回。段の順（前の段が拒めば、後の段の口は 1 つも呼ばれない）も、呼ばれた口の記録で見る。
 * 承認された枝は、差し込んだ合成の記録だけで通す（リポジトリの承認の記録は「未承認」のまま: そのことも固定する）。
 * 鍵は試験の中で作る。本物の host・本物の鍵は無い。
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, test, vi } from "vitest";

import { RPC_CONNECTION_REUSE } from "../../src/adapters/chain/https-json-rpc.js";
import { PRODUCTION_DEPLOYMENT_CONSTANTS, type DeploymentConstants } from "../../src/deployment-constants.js";
import type { GuardedTransportOptions } from "../../src/net/guarded-fetch.js";
import { MAINNET_FACILITATOR_ENV } from "../../src/shared/self-facilitator.js";
import { MAINNET_PUBLIC } from "../../tools/remote-mcp-config.js";
import { MAINNET_L1_FEE_RESERVE_MAX_WEI } from "../../tools/evm-facilitator.js";
import { MAINNET_PUBLIC_HOST_ENV } from "../../tools/remote-mcp.js";
import { baseMainnetShapeConstantsOf, baseSepoliaShapeConstantsOf } from "../fixtures/mainnet-shape-host.js";
import { TEST_MAINNET_SHAPE_CONSTANTS } from "../fixtures/mainnet-shape-config.js";
import { LIVE_APPROVAL_RECORD } from "../live/approval-record.js";
import { freePort } from "../fixtures/mainnet-shape-flow-harness.js";
import { ROUTER_KEY_ENV, syntheticLiveFacilitatorChildOptions, syntheticLiveRouterChildPlan, type SyntheticLiveChildInput } from "../live/child.js";
import { runSyntheticLiveEntry, type LiveComposeInput, type SyntheticLiveEntryInput } from "../live/entry-core.js";
import { syntheticLiveKeysOf } from "../live/synthetic.js";
import { LIVE_ENTRY_SCRIPT, LIVE_ENV, LIVE_FACILITATOR_CHILD_SCRIPT, LIVE_ROUTER_CHILD_SCRIPT } from "../live/env.js";
import { initCountLedger, inspectCountLedger, openCountLedger, type CountLedger, type LedgerIdentity } from "../live/ledger.js";
import { LiveRefusal } from "../live/refusal.js";
import { scopeSha256Of } from "../live/scope.js";
import { guardedActionOf, runLiveStartup, type LiveConfig, type LiveInvocation, type LiveKeys, type LiveStartupInput } from "../live/startup.js";

const REPO = path.resolve(import.meta.dirname, "../..");
const H = MAINNET_PUBLIC_HOST_ENV;
const F = MAINNET_FACILITATOR_ENV;
const PORT = 18_402;
/** 合成の道の鍵は、種から求める（試験ごとに新しい種。合成の道は、鍵を読む口を持たない）。 */
const SEED = randomBytes(16).toString("hex");
const KEYS: LiveKeys = syntheticLiveKeysOf(SEED);
const DEMO_ENTRY = "tests/fixtures/mainnet-live-demo/entry.ts";
const DEMO_ROUTER = "tests/fixtures/mainnet-live-demo/router-child.ts";
const DEMO_FACILITATOR = "tests/fixtures/mainnet-live-demo/facilitator-child.ts";

/** `createGuardedTransport` の記録つきの代わり（この file の中で作られた transport の選択肢を全て記録する。接続はしない）。 */
const { guardedCalls } = vi.hoisted(() => ({ guardedCalls: [] as GuardedTransportOptions[] }));
vi.mock("../../src/net/guarded-fetch.js", async (original) => {
  const actual = await original<typeof import("../../src/net/guarded-fetch.js")>();
  return {
    ...actual,
    createGuardedTransport: (options: GuardedTransportOptions) => {
      guardedCalls.push(options);
      return { fetch: async () => { throw new Error("no network in this test"); }, allowLoopback: options.allowLoopback, boundsDns: options.dns !== undefined };
    },
  };
});
/**
 * https の JSON-RPC の transport の記録つきの代わり: 本物の組み立て（URL と transport の方針の検査）はそのまま通し、`eth_getBalance` だけに、
 * 試験の決めた答えを返す（接続はしない）。入口が gas の署名者の残高を読む所を見るのに使う。
 */
const { rpc } = vi.hoisted(() => ({ rpc: { created: [] as { url: string; operation: unknown }[], balanceCalls: [] as unknown[], answer: undefined as undefined | ((id: unknown) => string | Promise<string>) } }));
vi.mock("../../src/adapters/chain/https-json-rpc.js", async (original) => {
  const actual = await original<typeof import("../../src/adapters/chain/https-json-rpc.js")>();
  return {
    ...actual,
    createHttpsJsonRpcTransport: (options: Parameters<typeof actual.createHttpsJsonRpcTransport>[0]) => {
      const real = actual.createHttpsJsonRpcTransport(options);
      rpc.created.push({ url: options.url, operation: (options.context as { operation?: unknown }).operation });
      return {
        send: async (body: string, signal: AbortSignal): Promise<string> => {
          const call = JSON.parse(body) as { id?: unknown; method?: unknown; params?: unknown };
          if (call.method !== "eth_getBalance") return real.send(body, signal);
          rpc.balanceCalls.push(call.params);
          return (rpc.answer ?? ((id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: "0x0" })))(call.id);
        },
      };
    },
  };
});
const balanceAnswer = (wei: bigint) => (id: unknown): string => JSON.stringify({ jsonrpc: "2.0", id, result: `0x${wei.toString(16)}` });
afterEach(() => {
  rpc.answer = undefined;
  rpc.created.length = 0;
  rpc.balanceCalls.length = 0;
});
const ADDR = { buyer: privateKeyToAccount(KEYS.buyer as `0x${string}`).address, router: privateKeyToAccount(KEYS.router as `0x${string}`).address, gas: privateKeyToAccount(KEYS.gas as `0x${string}`).address };
const RECIPIENT = "0x00000000000000000000000000000000000c0ffe";
const UPSTREAM_PAY_TO = "0x0000000000000000000000000000000000000a11";
const SEND_URL = "https://rpc.operator-b.test/v1/SEND-SECRET";
const EVIDENCE_URL = "https://rpc.operator-a.test/v1/EVIDENCE-SECRET";

type Json = Record<string, any>;

function scopeObject(): Json {
  return {
    v: 1,
    chain: 84532,
    limits: { maxSuccesses: 3, maxAttempts: 6, maxBuyerSignatures: 6, maxRouterSignatures: 6, maxSends: 6, maxGasSpendWei: "500000000000000" },
    upstream: { origin: "https://provider.test", path: "/v1/paid", payTo: UPSTREAM_PAY_TO, amount: "10000" },
    amounts: { upstream: "10000", fee: "3000", buyerPayment: "13000" },
    addresses: { buyer: ADDR.buyer, routerSigner: ADDR.router, gasSigner: ADDR.gas, recipient: RECIPIENT },
    rpc: { operators: [{ name: "Operator A", hosts: ["rpc.operator-a.test"] }, { name: "Operator B", hosts: ["rpc.operator-b.test", "alt.operator-b.test"] }], send: "Operator B", evidence: "Operator A" },
    entry: { bind: "127.0.0.1" },
    publicOrigin: "https://router.example",
  };
}
const bytesOf = (scope: Json): Uint8Array => Buffer.from(JSON.stringify(scope), "utf8");

function approvedFor(scopeBytes: Uint8Array, patch: Json = {}): Json {
  return { v: 1, task: "P-T14c", id: "approval-1", status: "approved", approvedOn: "2026-12-20", scopeSha256: scopeSha256Of(scopeBytes), actions: { connect: true, buyerSign: true, routerSign: true, send: true, purchase: true }, funding: { recorded: true, by: "test", on: "2026-12-20" }, resumesStop: null, ...patch };
}

function configObject(): Json {
  return {
    chainId: 84532,
    bind: "127.0.0.1",
    publicOrigin: "https://router.example",
    recipient: RECIPIENT,
    upstreams: [{ profile: MAINNET_PUBLIC.profileId, origin: "https://provider.test", path: "/v1/paid", payTo: [UPSTREAM_PAY_TO] }],
    fee: { flat: "3000", bps: 0, min: "0" },
    maxUpstreamAmount: "100000",
    declared: { buyer: ADDR.buyer, routerSigner: ADDR.router, gasSigner: ADDR.gas },
    rpc: { send: { operator: "Operator B", url: SEND_URL }, evidence: { operator: "Operator A", url: EVIDENCE_URL } },
  };
}

const invocationOf = (patch: Partial<LiveInvocation> = {}): LiveInvocation => ({ chainId: 84532, bundle: baseSepoliaShapeConstantsOf(PORT), mainScript: path.join(REPO, LIVE_ENTRY_SCRIPT), allowedMainScripts: [LIVE_ENTRY_SCRIPT], envNames: ["PATH"], ...patch });

const dirs: string[] = [];
const ledgers: CountLedger[] = [];
afterEach(() => {
  for (const ledger of ledgers.splice(0)) ledger.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "live-startup-"));
  dirs.push(dir);
  return dir;
}

/** 記録つきの代わり: 呼ばれた口を順に記録する。 */
interface Recorder {
  readonly calls: string[];
  keyReads(): number;
  transports(): number;
}
function recorder(): Recorder {
  const calls: string[] = [];
  return { calls, keyReads: () => calls.filter((call) => call === "readKeys").length, transports: () => calls.filter((call) => call === "buildTransports").length };
}

interface GateOptions {
  readonly invocation?: Partial<LiveInvocation>;
  readonly scope?: Json;
  /** 承認の記録（既定は、範囲に合う「承認済み」）。 */
  readonly record?: unknown;
  readonly config?: Json;
  readonly keys?: LiveKeys;
  /** 数の記録のファイル（既定は、初期化した新しい記録）。 */
  readonly ledgerFile?: string;
  readonly identityPatch?: Partial<LedgerIdentity>;
  readonly buildFails?: boolean;
}

function gateInput(rec: Recorder, o: GateOptions = {}): LiveStartupInput<string> {
  const scope = o.scope ?? scopeObject();
  const bytes = bytesOf(scope);
  const record = Object.hasOwn(o, "record") ? o.record : approvedFor(bytes);
  let ledgerFile = o.ledgerFile;
  return {
    invocation: invocationOf(o.invocation),
    approvalRecord: record,
    readScope: () => {
      rec.calls.push("readScope");
      return bytes;
    },
    configOf: () => {
      rec.calls.push("configOf");
      return (o.config ?? configObject()) as LiveConfig;
    },
    openLedger: (identity) => {
      rec.calls.push("openLedger");
      if (ledgerFile === undefined) {
        ledgerFile = path.join(tempDir(), "counts.ndjson");
        initCountLedger(ledgerFile, identity);
      }
      const ledger = openCountLedger(ledgerFile, { ...identity, ...o.identityPatch });
      ledgers.push(ledger);
      return ledger;
    },
    inspectLedger: (identity) => {
      rec.calls.push("inspectLedger");
      const ledger = inspectCountLedger(ledgerFile ?? path.join(tempDir(), "none.ndjson"), { ...identity, ...o.identityPatch });
      ledgers.push(ledger);
      return ledger;
    },
    readKeys: () => {
      rec.calls.push("readKeys");
      return o.keys ?? KEYS;
    },
    buildTransports: async () => {
      rec.calls.push("buildTransports");
      if (o.buildFails === true) throw new Error("child failed");
      return "running";
    },
  };
}

async function refusalOf(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof LiveRefusal) return `${error.step}/${error.code}`;
    throw error;
  }
  return "no refusal";
}

/** 1 つの拒否: 符号・呼ばれた口の列・鍵の読み取り 0・transport の作成 0。 */
async function expectRefusal(o: GateOptions, code: string, calls: readonly string[]): Promise<void> {
  const rec = recorder();
  expect(await refusalOf(runLiveStartup(gateInput(rec, o)))).toBe(code);
  expect(rec.calls).toEqual(calls);
  expect(rec.keyReads()).toBe(0);
  expect(rec.transports()).toBe(0);
}

describe("リポジトリの承認の記録", () => {
  test("「未承認」で、全ての行いの承認が無く、範囲の sha256 と日付を持たない", () => {
    expect(LIVE_APPROVAL_RECORD).toEqual({ v: 1, task: "P-T14c", id: "unapproved", status: "unapproved", approvedOn: null, scopeSha256: null, actions: { connect: false, buyerSign: false, routerSign: false, send: false, purchase: false }, funding: { recorded: false, by: null, on: null }, resumesStop: null });
    expect(Object.isFrozen(LIVE_APPROVAL_RECORD)).toBe(true);
    expect(Object.isFrozen(LIVE_APPROVAL_RECORD.actions)).toBe(true);
    // 源の綴りも固定する（書き換えは、承認の記録の変更として差分に出る）。
    const source = readFileSync(path.join(REPO, "tests/live/approval-record.ts"), "utf8");
    expect(source).toContain("status: \"unapproved\"");
    expect(source).toContain("actions: Object.freeze({ connect: false, buyerSign: false, routerSign: false, send: false, purchase: false })");
    expect(source).not.toMatch(/\btrue\b/);
    expect(source).not.toMatch(/process\.|\benv\b|readFile|require\(|import\(/);
  });

  test("リポジトリの記録のままでは、範囲と設定が全て合っていても (2) で拒む（鍵の読み取り 0・transport の作成 0）", async () => {
    // 承認の記録の検査は、範囲のファイルを開く**前**（レビュー 1 回目の後）: 未承認の間は、env の指すファイルを 1 つも開かない。
    await expectRefusal({ record: LIVE_APPROVAL_RECORD }, "approval/not_approved", []);
  });
});

describe("起動の順（記録つきの代わり）", () => {
  test("対照: 全て合えば、(2)→(3)→(4)→(5)→(6) の順に 1 回ずつ進む", async () => {
    const rec = recorder();
    const started = await runLiveStartup(gateInput(rec));
    ledgers.push(started.ledger);
    expect(rec.calls).toEqual(["readScope", "configOf", "openLedger", "readKeys", "buildTransports"]);
    expect(started.mode === "run" && started.running).toBe("running");
    expect(started.scope.chain).toBe(84532);
    expect(Object.isFrozen(started.scope) && Object.isFrozen(started.scope.limits) && Object.isFrozen(started.scope.rpc.operators[0]!.hosts)).toBe(true);
    expect(started.approval.status).toBe("approved");
  });

  describe("(1) 呼び出し: 何も読む前に拒む", () => {
    const cases: [string, Partial<LiveInvocation>, string][] = [
      ["chain id の届け出が 8453", { chainId: 8453 }, "invocation/chain_8453"],
      ["束が Base mainnet の試験の束（8453）", { bundle: baseMainnetShapeConstantsOf(PORT) }, "invocation/chain_8453"],
      ["束が 8453 の mainnet の形の試験の束", { bundle: TEST_MAINNET_SHAPE_CONSTANTS }, "invocation/chain_8453"],
      ["chain id が 84532 でない（1）", { chainId: 1 }, "invocation/chain_not_84532"],
      ["chain id が数でない", { chainId: Number.NaN }, "invocation/chain_not_84532"],
      ["本番の束", { bundle: PRODUCTION_DEPLOYMENT_CONSTANTS }, "invocation/production_bundle"],
      ["束が無い", { bundle: undefined }, "invocation/production_bundle"],
      ["本番の束の名前を名乗る束", { bundle: { ...baseSepoliaShapeConstantsOf(PORT), id: "production" } as DeploymentConstants }, "invocation/production_bundle"],
      ["84532 の試験の束でない名前の束", { bundle: { ...baseSepoliaShapeConstantsOf(PORT), id: "other" } as DeploymentConstants }, "invocation/bundle_not_84532"],
      ["本番の入口として: 実行しているファイルが `tools/remote-mcp.ts`", { mainScript: path.join(REPO, "tools/remote-mcp.ts") }, "invocation/production_entry"],
      ["本番の入口として: 実行しているファイルが `tools/evm-facilitator-mainnet.ts`", { mainScript: path.join(REPO, "tools/evm-facilitator-mainnet.ts") }, "invocation/production_entry"],
      ["本番の入口として: 実行しているファイルが `src/main.ts`", { mainScript: path.join(REPO, "src/main.ts") }, "invocation/production_entry"],
      ["本番の入口として: `tools/` のファイルを「許すファイル」に入れても通らない", { mainScript: path.join(REPO, "tools/remote-mcp.ts"), allowedMainScripts: ["tools/remote-mcp.ts"] }, "invocation/production_entry"],
      ["実行しているファイルが分からない", { mainScript: undefined }, "invocation/production_entry"],
      ["`tests/` の下でも、この入口でないファイル", { mainScript: path.join(REPO, "tests/fixtures/mainnet-shape-host.ts") }, "invocation/production_entry"],
      ["リポジトリの外のファイル", { mainScript: "/tmp/entry.ts" }, "invocation/production_entry"],
      ["本番の入口から: 起動側の mainnet の branch の env の名前（`SUBETHA_MAINNET_PUBLIC`）がある", { envNames: ["PATH", "SUBETHA_MAINNET_PUBLIC"] }, "invocation/production_env"],
      ["本番の入口から: 10 月の branch の env の名前がある", { envNames: ["SUBETHA_MAINNET_FIRST_ROUTE"] }, "invocation/production_env"],
    ];
    test.each(cases)("%s", async (_name, invocation, code) => {
      await expectRefusal({ invocation }, code, []);
    });
  });

  describe("(2) 承認の記録と範囲の sha256: 設定・数の記録・鍵・transport の前に拒む", () => {
    const scopeBytes = bytesOf(scopeObject());
    const cases: [string, unknown, string][] = [
      ["未承認", approvedFor(scopeBytes, { status: "unapproved" }), "approval/not_approved"],
      ["未承認（行いの承認だけが全て true）", { ...approvedFor(scopeBytes), status: "unapproved" }, "approval/not_approved"],
      ["承認の日付が無い", approvedFor(scopeBytes, { approvedOn: null }), "approval/date_missing"],
      ["承認の日付の形が違う", approvedFor(scopeBytes, { approvedOn: "20 Dec 2026" }), "approval/date_missing"],
      ["範囲の sha256 が無い", approvedFor(scopeBytes, { scopeSha256: null }), "approval/scope_sha_missing"],
      ["接続の承認が無い", approvedFor(scopeBytes, { actions: { connect: false, buyerSign: true, routerSign: true, send: true, purchase: true } }), "approval/connect_not_approved"],
      ["買い手の署名の承認が無い", approvedFor(scopeBytes, { actions: { connect: true, buyerSign: false, routerSign: true, send: true, purchase: true } }), "approval/buyer_sign_not_approved"],
      ["Router の署名の承認が無い", approvedFor(scopeBytes, { actions: { connect: true, buyerSign: true, routerSign: false, send: true, purchase: true } }), "approval/router_sign_not_approved"],
      ["送信の承認が無い", approvedFor(scopeBytes, { actions: { connect: true, buyerSign: true, routerSign: true, send: false, purchase: true } }), "approval/send_not_approved"],
      ["**購入の承認だけが無い**（接続・署名・送信は承認済み）", approvedFor(scopeBytes, { actions: { connect: true, buyerSign: true, routerSign: true, send: true, purchase: false } }), "approval/purchase_not_approved"],
      ["範囲の sha256 が違う（1 桁）", approvedFor(scopeBytes, { scopeSha256: `${scopeSha256Of(scopeBytes).slice(0, 63)}${scopeSha256Of(scopeBytes).endsWith("0") ? "1" : "0"}` }), "approval/scope_sha_mismatch"],
      ["範囲の sha256 が大文字", approvedFor(scopeBytes, { scopeSha256: scopeSha256Of(scopeBytes).toUpperCase() }), "approval/scope_sha_missing"],
      ["記録が無い", undefined, "approval/record_malformed"],
      ["余分な欄のある記録", { ...approvedFor(scopeBytes), note: "x" }, "approval/record_malformed"],
      ["欄の欠けた記録", (() => { const { funding: _f, ...rest } = approvedFor(scopeBytes); return rest; })(), "approval/record_malformed"],
      ["行いの承認が真偽値でない（文字列の \"true\"）", approvedFor(scopeBytes, { actions: { connect: true, buyerSign: true, routerSign: true, send: true, purchase: "true" } }), "approval/record_malformed"],
      ["行いの欄が余る", approvedFor(scopeBytes, { actions: { connect: true, buyerSign: true, routerSign: true, send: true, purchase: true, fund: true } }), "approval/record_malformed"],
      ["getter の欄（読むたびに違う値を返せる記録）", Object.defineProperty({ ...approvedFor(scopeBytes) }, "status", { get: () => "approved", enumerable: true }), "approval/record_malformed"],
      ["class の instance", new (class { v = 1; })(), "approval/record_malformed"],
      ["task が違う", approvedFor(scopeBytes, { task: "P-T13" }), "approval/record_malformed"],
    ];
    test.each(cases)("%s", async (_name, record, code) => {
      // 範囲のファイルを読むのは、記録の形・`approved`・日付・行いごとの承認を全て通った後だけ（sha256 の比べの時）。
      await expectRefusal({ record }, code, code === "approval/scope_sha_mismatch" ? ["readScope"] : []);
    });

    test("範囲のファイルを読む口が投げても、未承認の記録の拒否は変わらない（読む口に届いていない）", async () => {
      const rec = recorder();
      const input = { ...gateInput(rec, { record: LIVE_APPROVAL_RECORD }), readScope: (): Uint8Array => { rec.calls.push("readScope"); throw new Error("must not be read"); } };
      expect(await refusalOf(runLiveStartup(input))).toBe("approval/not_approved");
      expect(rec.calls).toEqual([]);
      // 承認済みの記録で、範囲のファイルが読めない時は、別の拒否。
      const rec2 = recorder();
      const input2 = { ...gateInput(rec2), readScope: (): Uint8Array => { rec2.calls.push("readScope"); throw new Error("ENOENT"); } };
      expect(await refusalOf(runLiveStartup(input2))).toBe("approval/scope_unreadable");
      expect(rec2.calls).toEqual(["readScope"]);
    });

    test("範囲のファイルが承認の後に変わった（1 バイト）→ sha256 の違いで拒む。空白だけの違いでも拒む", async () => {
      const original = scopeObject();
      const record = approvedFor(bytesOf(original));
      const raised = scopeObject();
      raised["limits"]["maxAttempts"] = 7;
      await expectRefusal({ scope: raised, record }, "approval/scope_sha_mismatch", ["readScope"]);
      // 同じ値でも、バイト列が違えば別のファイル。
      const rec = recorder();
      const input = { ...gateInput(rec, { record }), readScope: () => Buffer.from(`${JSON.stringify(original)}\n`, "utf8") };
      expect(await refusalOf(runLiveStartup(input))).toBe("approval/scope_sha_mismatch");
      expect(rec.calls).toEqual([]);
    });

    test("範囲のファイルが読めない → (2) で拒む", async () => {
      const rec = recorder();
      const input = { ...gateInput(rec), readScope: (): Uint8Array => { throw new Error("ENOENT"); } };
      expect(await refusalOf(runLiveStartup(input))).toBe("approval/scope_unreadable");
      expect(rec.calls).toEqual([]);
    });
  });

  describe("(3) 範囲の形: 承認の記録と sha256 が合っていても、形の違う範囲は拒む（数の記録・鍵・transport の前）", () => {
    const mutate = (change: (scope: Json) => void): Json => {
      const scope = scopeObject();
      change(scope);
      return scope;
    };
    const cases: [string, Json, string][] = [
      ["chain が 8453", mutate((s) => (s["chain"] = 8453)), "config/scope_chain"],
      ["chain が文字列", mutate((s) => (s["chain"] = "84532")), "config/scope_chain"],
      ["版が違う", mutate((s) => (s["v"] = 2)), "config/scope_version"],
      ["知らない欄", mutate((s) => (s["note"] = "x")), "config/scope_fields"],
      ["欄の欠け（上限）", mutate((s) => delete s["limits"]), "config/scope_fields"],
      ["上限の欠け（送信）", mutate((s) => delete s["limits"]["maxSends"]), "config/scope_limits"],
      ["上限が 0", mutate((s) => (s["limits"]["maxAttempts"] = 0)), "config/scope_limits"],
      ["上限が小数", mutate((s) => (s["limits"]["maxSends"] = 1.5)), "config/scope_limits"],
      ["成功の上限が試みの上限より多い", mutate((s) => (s["limits"]["maxSuccesses"] = 7)), "config/scope_limits"],
      ["gas の上限が数（文字列でない）", mutate((s) => (s["limits"]["maxGasSpendWei"] = 500)), "config/scope_limits"],
      ["gas の上限が 0", mutate((s) => (s["limits"]["maxGasSpendWei"] = "0")), "config/scope_limits"],
      ["上流の origin が http", mutate((s) => (s["upstream"]["origin"] = "http://provider.test")), "config/scope_upstream"],
      ["上流の origin に port", mutate((s) => (s["upstream"]["origin"] = "https://provider.test:8443")), "config/scope_upstream"],
      ["上流の origin に path", mutate((s) => (s["upstream"]["origin"] = "https://provider.test/")), "config/scope_upstream"],
      ["上流の origin が IP", mutate((s) => (s["upstream"]["origin"] = "https://127.0.0.1")), "config/scope_upstream"],
      ["上流の path が `/` で始まらない", mutate((s) => (s["upstream"]["path"] = "v1/paid")), "config/scope_upstream"],
      ["上流の path に query", mutate((s) => (s["upstream"]["path"] = "/v1/paid?x=1")), "config/scope_upstream"],
      ["上流の path に `..`", mutate((s) => (s["upstream"]["path"] = "/v1/../paid")), "config/scope_upstream"],
      ["上流の path が `/` で終わる", mutate((s) => (s["upstream"]["path"] = "/v1/paid/")), "config/scope_upstream"],
      ["上流の受取先が 0 のアドレス", mutate((s) => (s["upstream"]["payTo"] = `0x${"0".repeat(40)}`)), "config/scope_upstream"],
      ["上流の受取先が配列", mutate((s) => (s["upstream"]["payTo"] = [UPSTREAM_PAY_TO])), "config/scope_upstream"],
      ["上流の額が数", mutate((s) => (s["upstream"]["amount"] = 10000)), "config/scope_upstream"],
      ["1 件の上流の額が、上流の額と違う", mutate((s) => (s["amounts"]["upstream"] = "10001")), "config/scope_amounts"],
      ["買い手の支払いが、上流の額 + 手数料でない", mutate((s) => (s["amounts"]["buyerPayment"] = "13001")), "config/scope_amounts"],
      ["手数料が負の形", mutate((s) => (s["amounts"]["fee"] = "-1")), "config/scope_amounts"],
      ["届け出たアドレスの欠け（買い手）", mutate((s) => delete s["addresses"]["buyer"]), "config/scope_addresses"],
      ["届け出たアドレスの形が違う", mutate((s) => (s["addresses"]["gasSigner"] = "0x1234")), "config/scope_addresses"],
      ["買い手と Router の署名者が同じ", mutate((s) => (s["addresses"]["routerSigner"] = s["addresses"]["buyer"])), "config/scope_addresses"],
      ["gas の署名者と受取先が同じ（大文字小文字だけ違う）", mutate((s) => (s["addresses"]["recipient"] = String(s["addresses"]["gasSigner"]).toUpperCase().replace("0X", "0x"))), "config/scope_addresses"],
      ["上流の受取先が、この口の受取先と同じ", mutate((s) => (s["upstream"]["payTo"] = RECIPIENT)), "config/scope_addresses"],
      ["事業者が 1 つ", mutate((s) => (s["rpc"]["operators"] = [s["rpc"]["operators"][0]])), "config/scope_rpc_operators"],
      ["事業者が 3 つ", mutate((s) => s["rpc"]["operators"].push({ name: "Operator C", hosts: ["rpc.operator-c.test"] })), "config/scope_rpc_operators"],
      ["事業者の host の一覧が空", mutate((s) => (s["rpc"]["operators"][0]["hosts"] = [])), "config/scope_rpc_operators"],
      ["事業者の host が大文字", mutate((s) => (s["rpc"]["operators"][0]["hosts"] = ["RPC.operator-a.test"])), "config/scope_rpc_operators"],
      ["事業者の host が URL", mutate((s) => (s["rpc"]["operators"][0]["hosts"] = ["https://rpc.operator-a.test"])), "config/scope_rpc_operators"],
      ["事業者の host が loopback の名前", mutate((s) => (s["rpc"]["operators"][0]["hosts"] = ["rpc.localhost"])), "config/scope_rpc_operators"],
      ["事業者の host が IP", mutate((s) => (s["rpc"]["operators"][0]["hosts"] = ["127.0.0.1"])), "config/scope_rpc_operators"],
      ["**送信用と証拠用が同じ事業者**（その事業者の中の別の host を使うつもりでも通さない）", mutate((s) => (s["rpc"]["evidence"] = "Operator B")), "config/scope_rpc_same_operator"],
      ["2 つの事業者の名前が同じ（大文字小文字だけ違う）", mutate((s) => { s["rpc"]["operators"][1]["name"] = "OPERATOR A"; s["rpc"]["send"] = "OPERATOR A"; }), "config/scope_rpc_same_operator_name"],
      ["2 つの事業者の名前が同じで、役も同じ事業者", mutate((s) => { s["rpc"]["operators"][1]["name"] = "Operator A"; s["rpc"]["send"] = "Operator A"; }), "config/scope_rpc_same_operator_name"],
      ["2 つの事業者が同じ host を持つ", mutate((s) => s["rpc"]["operators"][1]["hosts"].push("rpc.operator-a.test")), "config/scope_rpc_same_operator"],
      ["名前の違う 2 つの事業者の host が、同じ site の別の host", mutate((s) => (s["rpc"]["operators"][1]["hosts"] = ["other.operator-a.test"])), "config/scope_rpc_same_operator"],
      ["役の事業者が一覧に無い", mutate((s) => (s["rpc"]["send"] = "Operator Z")), "config/scope_rpc_roles"],
      ["入口の listen が loopback でない（0.0.0.0）", mutate((s) => (s["entry"]["bind"] = "0.0.0.0")), "config/scope_entry_not_loopback"],
      ["入口の listen が `localhost`（決めた 1 つの値でない）", mutate((s) => (s["entry"]["bind"] = "localhost")), "config/scope_entry_not_loopback"],
      ["公開の origin が http", mutate((s) => (s["publicOrigin"] = "http://router.example")), "config/scope_public_origin"],
      ["公開の origin が loopback の名前", mutate((s) => (s["publicOrigin"] = "https://router.localhost")), "config/scope_public_origin"],
      ["公開の origin が loopback のアドレス", mutate((s) => (s["publicOrigin"] = "https://127.0.0.1")), "config/scope_public_origin"],
      ["公開の origin に path", mutate((s) => (s["publicOrigin"] = "https://router.example/x")), "config/scope_public_origin"],
    ];
    test.each(cases)("%s", async (_name, scope, code) => {
      // 承認の記録は、この（形の違う）範囲のバイト列に合わせてある: 拒むのは sha256 ではなく、形の検査。
      await expectRefusal({ scope }, code, ["readScope"]);
    });

    test("JSON でない範囲のファイル", async () => {
      const rec = recorder();
      const bytes = Buffer.from("{not json", "utf8");
      const input = { ...gateInput(rec), approvalRecord: approvedFor(bytes), readScope: () => bytes };
      expect(await refusalOf(runLiveStartup(input))).toBe("config/scope_unreadable");
      expect(rec.calls).toEqual([]);
    });
  });

  describe("(3) 範囲と設定の一致: 数の記録・鍵・transport の前に拒む", () => {
    const mutate = (change: (config: Json) => void): Json => {
      const config = configObject();
      change(config);
      return config;
    };
    const cases: [string, Json, string][] = [
      ["chain が違う", mutate((c) => (c["chainId"] = 8453)), "config/chain"],
      ["上流の一覧が 2 行", mutate((c) => c["upstreams"].push({ profile: "usdc-base", origin: "https://other.test", path: "/", payTo: [UPSTREAM_PAY_TO] })), "config/upstream"],
      ["上流の一覧が空", mutate((c) => (c["upstreams"] = [])), "config/upstream"],
      ["上流の一覧の行に知らない欄", mutate((c) => (c["upstreams"][0]["extra"] = 1)), "config/upstream"],
      ["上流の origin が違う", mutate((c) => (c["upstreams"][0]["origin"] = "https://other.test")), "config/upstream_origin"],
      ["上流の path が違う", mutate((c) => (c["upstreams"][0]["path"] = "/v1/other")), "config/upstream_path"],
      ["上流の path が無い（origin の全ての path を許す行）", mutate((c) => delete c["upstreams"][0]["path"]), "config/upstream_path"],
      ["上流の path が、範囲の path の親", mutate((c) => (c["upstreams"][0]["path"] = "/v1")), "config/upstream_path"],
      ["上流の受取先が違う", mutate((c) => (c["upstreams"][0]["payTo"] = ["0x0000000000000000000000000000000000000a12"])), "config/upstream_pay_to"],
      ["上流の受取先が 2 つ（範囲の値と、もう 1 つ）", mutate((c) => c["upstreams"][0]["payTo"].push("0x0000000000000000000000000000000000000a12")), "config/upstream_pay_to"],
      ["上流の一覧の行のプロファイルが違う", mutate((c) => (c["upstreams"][0]["profile"] = "other-profile")), "config/upstream_profile"],
      ["上流の一覧の行にプロファイルが無い", mutate((c) => delete c["upstreams"][0]["profile"]), "config/upstream_profile"],
      ["届け出た最初の入金が、範囲の gas の上限を 1 wei 越える", mutate((c) => (c["initialFundedWei"] = "500000000000001")), "config/initial_funding"],
      ["届け出た最初の入金の形が違う", mutate((c) => (c["initialFundedWei"] = "0x10")), "config/initial_funding"],
      ["届け出た最初の入金が数", mutate((c) => (c["initialFundedWei"] = 5)), "config/initial_funding"],
      ["束の手数料が範囲と違う", mutate((c) => (c["fee"]["flat"] = "5000")), "config/amounts"],
      ["束の手数料に歩合がある", mutate((c) => (c["fee"]["bps"] = 10)), "config/amounts"],
      ["範囲の上流の額が、束の上限を越える", mutate((c) => (c["maxUpstreamAmount"] = "9999")), "config/amounts"],
      ["受取先が違う", mutate((c) => (c["recipient"] = "0x00000000000000000000000000000000000c0fff")), "config/recipient"],
      ["届け出た買い手のアドレスが違う", mutate((c) => (c["declared"]["buyer"] = ADDR.router)), "config/addresses"],
      ["届け出た Router の署名者が違う", mutate((c) => (c["declared"]["routerSigner"] = ADDR.gas)), "config/addresses"],
      ["届け出た gas の署名者が違う", mutate((c) => (c["declared"]["gasSigner"] = ADDR.buyer)), "config/addresses"],
      ["送信用の事業者の名前が違う", mutate((c) => (c["rpc"]["send"]["operator"] = "Operator A")), "config/rpc_operator"],
      ["証拠用の事業者の名前が違う", mutate((c) => (c["rpc"]["evidence"]["operator"] = "Operator C")), "config/rpc_operator"],
      ["送信用の URL の host が、送信用の事業者の一覧に無い", mutate((c) => (c["rpc"]["send"]["url"] = "https://rpc.unknown.test/v1/x")), "config/rpc_host"],
      ["**送信用の URL が、証拠用の事業者の host**（2 つの RPC が同じ事業者になる）", mutate((c) => (c["rpc"]["send"]["url"] = EVIDENCE_URL)), "config/rpc_host"],
      ["証拠用の URL が、送信用の事業者の別の host", mutate((c) => (c["rpc"]["evidence"]["url"] = "https://alt.operator-b.test/v1/x")), "config/rpc_host"],
      ["RPC の URL が http", mutate((c) => (c["rpc"]["send"]["url"] = "http://rpc.operator-b.test/v1/x")), "config/rpc_host"],
      ["RPC の URL に認証の情報", mutate((c) => (c["rpc"]["evidence"]["url"] = "https://user:pass@rpc.operator-a.test/v1/x")), "config/rpc_host"],
      ["RPC の URL に port", mutate((c) => (c["rpc"]["evidence"]["url"] = "https://rpc.operator-a.test:8443/v1/x")), "config/rpc_host"],
      ["listen する先が loopback でない", mutate((c) => (c["bind"] = "0.0.0.0")), "config/bind"],
      ["公開の origin が違う", mutate((c) => (c["publicOrigin"] = "https://other.example")), "config/public_origin"],
      ["公開の origin に、listen する先（loopback）を入れた", mutate((c) => (c["publicOrigin"] = "http://127.0.0.1:8500")), "config/public_origin"],
    ];
    test.each(cases)("%s", async (_name, config, code) => {
      await expectRefusal({ config }, code, ["readScope", "configOf"]);
    });

    test("対照: 送信用の事業者の、もう 1 つの承認した host は通る（host の一覧は事業者ごと）。最初の入金が gas の上限ちょうどでも通る", async () => {
      const config = configObject();
      config["rpc"]["send"]["url"] = "https://alt.operator-b.test/v1/x";
      config["initialFundedWei"] = "500000000000000";
      const rec = recorder();
      const started = await runLiveStartup(gateInput(rec, { config }));
      ledgers.push(started.ledger);
      expect(rec.transports()).toBe(1);
    });

    test("拒否の文に、RPC の URL・アドレス・額は出ない（段と符号だけ）", async () => {
      const config = configObject();
      config["rpc"]["send"]["url"] = "https://rpc.unknown.test/v1/VERY-SECRET-KEY";
      try {
        await runLiveStartup(gateInput(recorder(), { config }));
        throw new Error("expected a refusal");
      } catch (error) {
        expect(error).toBeInstanceOf(LiveRefusal);
        expect(JSON.stringify({ message: (error as Error).message, ...(error as object) })).not.toMatch(/VERY-SECRET-KEY|rpc\.unknown|0x[0-9a-fA-F]{8}/);
        expect((error as Error).message).toBe("live entry refused: config/rpc_host");
        expect((error as Error).cause).toBeUndefined();
      }
    });
  });

  describe("(4) 数の記録: 鍵・transport の前に拒む", () => {
    const calls = ["readScope", "configOf", "openLedger"];
    test("数の記録が無い（初期化していない）", async () => {
      const rec = recorder();
      const file = path.join(tempDir(), "counts.ndjson");
      const input = { ...gateInput(rec), openLedger: (identity: LedgerIdentity) => { rec.calls.push("openLedger"); return openCountLedger(file, identity); } };
      expect(await refusalOf(runLiveStartup(input))).toBe("ledger/ledger_missing");
      expect(rec.calls).toEqual(calls);
    });

    test("数の記録が、別の範囲（sha256）で初期化されている", async () => {
      const file = path.join(tempDir(), "counts.ndjson");
      initCountLedger(file, { scopeSha256: "e".repeat(64), approvalId: "approval-1", limits: scopeObject()["limits"] });
      await expectRefusal({ ledgerFile: file }, "ledger/ledger_scope_mismatch", calls);
    });

    test("数の記録が壊れている・鎖が切れている", async () => {
      const identity = { scopeSha256: scopeSha256Of(bytesOf(scopeObject())), approvalId: "approval-1", limits: scopeObject()["limits"] };
      const file = path.join(tempDir(), "counts.ndjson");
      initCountLedger(file, identity);
      const { appendFileSync, writeFileSync } = await import("node:fs");
      appendFileSync(file, "{\"torn\":");
      await expectRefusal({ ledgerFile: file }, "ledger/ledger_corrupt", calls);
      const file2 = path.join(tempDir(), "counts.ndjson");
      initCountLedger(file2, identity);
      writeFileSync(file2, readFileSync(file2, "utf8").replace("\"maxAttempts\":6", "\"maxAttempts\":9"));
      await expectRefusal({ ledgerFile: file2 }, "ledger/ledger_chain_broken", calls);
    });

    test("ほかのプロセス（ここでは、同じプロセスの別の持ち主）が数の記録を持っている", async () => {
      const identity = { scopeSha256: scopeSha256Of(bytesOf(scopeObject())), approvalId: "approval-1", limits: scopeObject()["limits"] };
      const file = path.join(tempDir(), "counts.ndjson");
      initCountLedger(file, identity);
      ledgers.push(openCountLedger(file, identity));
      await expectRefusal({ ledgerFile: file }, "ledger/ledger_locked", calls);
    });

    test("止めてある数の記録（同じ承認の記録）", async () => {
      const identity = { scopeSha256: scopeSha256Of(bytesOf(scopeObject())), approvalId: "approval-1", limits: scopeObject()["limits"] };
      const file = path.join(tempDir(), "counts.ndjson");
      initCountLedger(file, identity);
      const ledger = openCountLedger(file, identity);
      const stopHash = ledger.stop("unknown_outcome");
      ledger.close();
      await expectRefusal({ ledgerFile: file }, "ledger/ledger_stopped", calls);
      // 新しい承認の記録（新しい id と、止めた行の hash）なら、再開して進む。
      const bytes = bytesOf(scopeObject());
      const rec = recorder();
      const started = await runLiveStartup(gateInput(rec, { ledgerFile: file, record: approvedFor(bytes, { id: "approval-2", resumesStop: stopHash }) }));
      ledgers.push(started.ledger);
      expect(rec.calls).toEqual([...calls, "readKeys", "buildTransports"]);
      // 新しい id でも、止めた行の hash を名指さない記録は拒む。
      started.ledger.stop("again");
      started.ledger.close();
      await expectRefusal({ ledgerFile: file, record: approvedFor(bytes, { id: "approval-3" }) }, "ledger/ledger_stopped", calls);
    });

    test("上限に達している（購入の試みが上限ちょうど。未決は無い）→ 拒む。1 つ手前なら進む", async () => {
      const identity = { scopeSha256: scopeSha256Of(bytesOf(scopeObject())), approvalId: "approval-1", limits: scopeObject()["limits"] };
      const file = path.join(tempDir(), "counts.ndjson");
      initCountLedger(file, identity);
      const ledger = openCountLedger(file, identity);
      for (let i = 1; i <= 5; i += 1) {
        ledger.reserve("purchase", `p-${String(i)}`);
        ledger.result("purchase", `p-${String(i)}`, "failed");
      }
      ledger.close();
      const rec = recorder();
      const started = await runLiveStartup(gateInput(rec, { ledgerFile: file }));
      expect(rec.transports()).toBe(1);
      started.ledger.reserve("purchase", "p-6");
      started.ledger.result("purchase", "p-6", "failed");
      started.ledger.close();
      await expectRefusal({ ledgerFile: file }, "ledger/limit_reached", calls);
      // 拒んだ後、lock は残っていない。
      const again = openCountLedger(file, identity);
      again.close();
    });

    test("成功の件数が上限ちょうど → 拒む", async () => {
      const identity = { scopeSha256: scopeSha256Of(bytesOf(scopeObject())), approvalId: "approval-1", limits: scopeObject()["limits"] };
      const file = path.join(tempDir(), "counts.ndjson");
      initCountLedger(file, identity);
      const ledger = openCountLedger(file, identity);
      for (const id of ["p-1", "p-2", "p-3"]) {
        ledger.reserve("purchase", id);
        ledger.result("purchase", id, "succeeded");
      }
      ledger.close();
      await expectRefusal({ ledgerFile: file }, "ledger/limit_reached", calls);
    });

    test.each([["buyer_sign"], ["router_sign"], ["send"]] as const)("購入のほかの上限（%s）に達している（未決は無い）→ 拒む", async (kind) => {
      const identity = { scopeSha256: scopeSha256Of(bytesOf(scopeObject())), approvalId: "approval-1", limits: scopeObject()["limits"] };
      const file = path.join(tempDir(), "counts.ndjson");
      initCountLedger(file, identity);
      const ledger = openCountLedger(file, identity);
      for (let i = 1; i <= 6; i += 1) {
        ledger.reserve(kind, `x-${String(i)}`);
        ledger.result(kind, `x-${String(i)}`, "failed");
      }
      ledger.close();
      await expectRefusal({ ledgerFile: file }, "ledger/limit_reached", calls);
    });

    test("gas の支出が上限ちょうど（未決は無い）→ 拒む", async () => {
      const identity = { scopeSha256: scopeSha256Of(bytesOf(scopeObject())), approvalId: "approval-1", limits: scopeObject()["limits"] };
      const file = path.join(tempDir(), "counts.ndjson");
      initCountLedger(file, identity);
      const ledger = openCountLedger(file, identity);
      ledger.reserve("gas", "g-1", 500_000_000_000_000n);
      ledger.result("gas", "g-1", "succeeded", 500_000_000_000_000n);
      ledger.close();
      await expectRefusal({ ledgerFile: file }, "ledger/limit_reached", calls);
    });

    // b5（レビュー 1 回目の後）: 確かめるだけの起動。
    test("**確かめるだけの起動**（頼まれた時だけ）: 成功の上限に達していても開く。鍵を読まない・transport を作らない。数の記録の数は変わらない", async () => {
      const identity = { scopeSha256: scopeSha256Of(bytesOf(scopeObject())), approvalId: "approval-1", limits: scopeObject()["limits"] };
      const file = path.join(tempDir(), "counts.ndjson");
      initCountLedger(file, identity);
      const ledger = openCountLedger(file, identity);
      for (const id of ["p-1", "p-2", "p-3"]) {
        ledger.reserve("purchase", id);
        ledger.result("purchase", id, "succeeded");
      }
      const before = ledger.counts();
      ledger.close();
      // 頼まなければ、上限で拒む（上の試験と同じ）。
      await expectRefusal({ ledgerFile: file }, "ledger/limit_reached", calls);
      const bytesBefore = readFileSync(file);
      const rec = recorder();
      const started = await runLiveStartup({ ...gateInput(rec, { ledgerFile: file }), verifyOnly: true });
      ledgers.push(started.ledger);
      expect(started.mode).toBe("verify");
      expect("running" in started).toBe(false);
      // レビュー 2 回目の必須 1（b5 の期待の変更）: 数の記録は、読むだけの口で開く（書く口 `openLedger` は呼ばれない。起動の行も足さない）。
      expect(rec.calls).toEqual(["readScope", "configOf", "inspectLedger"]);
      expect([rec.keyReads(), rec.transports()]).toEqual([0, 0]);
      expect(started.ledger.counts()).toEqual(before);
      // 書く口は、全て拒む（読むだけ）。
      for (const write of [() => started.ledger.reserve("purchase", "p-4"), () => started.ledger.grant("purchase", "p-1", "ab".repeat(32)), () => started.ledger.result("purchase", "p-1", "failed"), () => started.ledger.reconcile("purchase", "p-1", "failed"), () => started.ledger.stop("x")]) {
        expect(write).toThrow(/ledger_read_only/);
      }
      expect(started.ledger.counts()).toEqual(before);
      started.ledger.close();
      expect(readFileSync(file).equals(bytesBefore)).toBe(true);
    });

    // レビュー 2 回目の必須 1（b5 の期待の変更）: 前は「未決があれば、照らし合わせだけの起動が先」。今は、確かめるだけの起動が先に決まる
    // （照らし合わせに入らない: 結果の行を書く口が無い）。
    test("確かめるだけの起動を頼むと、未決の予約があっても、確かめるだけ（照らし合わせに入らない）。数の記録は 1 byte も変わらない", async () => {
      const identity = { scopeSha256: scopeSha256Of(bytesOf(scopeObject())), approvalId: "approval-1", limits: scopeObject()["limits"] };
      const file = path.join(tempDir(), "counts.ndjson");
      initCountLedger(file, identity);
      const ledger = openCountLedger(file, identity);
      ledger.reserve("send", "s-1");
      ledger.close();
      const bytesBefore = readFileSync(file);
      const rec = recorder();
      const started = await runLiveStartup({ ...gateInput(rec, { ledgerFile: file }), verifyOnly: true });
      ledgers.push(started.ledger);
      expect(started.mode).toBe("verify");
      expect(rec.calls).toEqual(["readScope", "configOf", "inspectLedger"]);
      expect([rec.keyReads(), rec.transports()]).toEqual([0, 0]);
      // 未決は、未決として見える（前の起動の、結果の無い予約）。
      expect(started.ledger.unresolved()).toEqual([{ kind: "send", attempt: "s-1" }]);
      expect(started.ledger.reservation("send", "s-1")?.state).toBe("unresolved");
      expect(() => started.ledger.reconcile("send", "s-1", "not_performed")).toThrow(/ledger_read_only/);
      started.ledger.close();
      expect(readFileSync(file).equals(bytesBefore)).toBe(true);
    });

    test("確かめるだけの起動は、止めてある記録も読む。**止めた行を名指す新しい承認でも、再開の行を書かない**（1 byte も変わらない）", async () => {
      const bytes = bytesOf(scopeObject());
      const identity = { scopeSha256: scopeSha256Of(bytes), approvalId: "approval-1", limits: scopeObject()["limits"] };
      const file = path.join(tempDir(), "counts.ndjson");
      initCountLedger(file, identity);
      const ledger = openCountLedger(file, identity);
      const stopHash = ledger.stop("unknown_outcome");
      ledger.close();
      const bytesBefore = readFileSync(file);
      for (const record of [approvedFor(bytes), approvedFor(bytes, { id: "approval-2", resumesStop: stopHash })]) {
        const rec = recorder();
        const started = await runLiveStartup({ ...gateInput(rec, { ledgerFile: file, record }), verifyOnly: true });
        expect(started.mode).toBe("verify");
        expect(rec.calls).toEqual(["readScope", "configOf", "inspectLedger"]);
        started.ledger.close();
        expect(readFileSync(file).equals(bytesBefore)).toBe(true);
      }
      // 止めた行を名指さない別の承認・違う行を名指す承認は、読むだけでも拒む。
      for (const record of [approvedFor(bytes, { id: "approval-3" }), approvedFor(bytes, { id: "approval-3", resumesStop: "ab".repeat(32) })]) {
        const rec = recorder();
        expect(await refusalOf(runLiveStartup({ ...gateInput(rec, { ledgerFile: file, record }), verifyOnly: true }))).toBe("ledger/ledger_stopped");
        expect([rec.keyReads(), rec.transports()]).toEqual([0, 0]);
      }
      expect(readFileSync(file).equals(bytesBefore)).toBe(true);
      // 止めた記録は、止まったまま（同じ承認の、確かめるだけでない起動は、前と同じに拒む）。
      await expectRefusal({ ledgerFile: file }, "ledger/ledger_stopped", calls);
    });

    test("確かめるだけの起動は、読むだけの口が無ければ拒む（書く口で開き直さない）", async () => {
      const rec = recorder();
      const { inspectLedger: _dropped, ...input } = gateInput(rec);
      expect(await refusalOf(runLiveStartup({ ...input, verifyOnly: true }))).toBe("ledger/inspection_unavailable");
      expect(rec.calls).toEqual(["readScope", "configOf"]);
    });

    test("**未決の予約がある間は、照らし合わせだけの起動**: 鍵を読まない・transport を作らない（署名・送信・買い手の要求の口が無い）", async () => {
      const identity = { scopeSha256: scopeSha256Of(bytesOf(scopeObject())), approvalId: "approval-1", limits: scopeObject()["limits"] };
      const file = path.join(tempDir(), "counts.ndjson");
      initCountLedger(file, identity);
      const ledger = openCountLedger(file, identity);
      ledger.reserve("send", "s-1");
      ledger.close();
      const rec = recorder();
      const started = await runLiveStartup(gateInput(rec, { ledgerFile: file }));
      ledgers.push(started.ledger);
      expect(started.mode).toBe("reconcile");
      expect("running" in started).toBe(false);
      expect(rec.calls).toEqual(calls);
      expect([rec.keyReads(), rec.transports()]).toEqual([0, 0]);
      expect(started.ledger.unresolved()).toEqual([{ kind: "send", attempt: "s-1" }]);
      // 照らし合わせの行は書ける。新しい予約は、未決が残る間は拒まれる。
      await expect(started.guarded("buyer_sign", "b-1", async () => ({ outcome: "succeeded", value: 1 }))).rejects.toMatchObject({ code: "unresolved_reservation" });
      started.ledger.reconcile("send", "s-1", "not_performed");
      started.ledger.close();
      // 照らし合わせた後の起動は、普通に進む。
      const rec2 = recorder();
      const again = await runLiveStartup(gateInput(rec2, { ledgerFile: file }));
      ledgers.push(again.ledger);
      expect(again.mode).toBe("run");
      expect(rec2.calls).toEqual([...calls, "readKeys", "buildTransports"]);
    });

    test("上限に達していても、未決の予約があれば開く（照らし合わせのため。鍵と transport は無い）。新しい予約は数の記録が拒む", async () => {
      const identity = { scopeSha256: scopeSha256Of(bytesOf(scopeObject())), approvalId: "approval-1", limits: scopeObject()["limits"] };
      const file = path.join(tempDir(), "counts.ndjson");
      initCountLedger(file, identity);
      const ledger = openCountLedger(file, identity);
      for (let i = 1; i <= 6; i += 1) {
        ledger.reserve("purchase", `p-${String(i)}`);
        if (i < 6) ledger.result("purchase", `p-${String(i)}`, "failed");
      }
      ledger.close();
      const rec = recorder();
      const started = await runLiveStartup(gateInput(rec, { ledgerFile: file }));
      ledgers.push(started.ledger);
      expect(started.ledger.unresolved()).toEqual([{ kind: "purchase", attempt: "p-6" }]);
      await expect(started.guarded("buyer_sign", "b-1", async () => ({ outcome: "succeeded", value: 1 }))).rejects.toMatchObject({ code: "unresolved_reservation" });
    });
  });

  describe("(5) 鍵: 鍵から求めたアドレスが届け出と違えば、transport の前に拒む", () => {
    const calls = ["readScope", "configOf", "openLedger", "readKeys"];
    const other = generatePrivateKey();
    const cases: [string, LiveKeys, string][] = [
      ["買い手の鍵が別の鍵", { ...KEYS, buyer: other }, "keys/buyer_address_mismatch"],
      ["Router の鍵が別の鍵", { ...KEYS, router: other }, "keys/router_address_mismatch"],
      ["gas の鍵が別の鍵", { ...KEYS, gas: other }, "keys/gas_address_mismatch"],
      ["Router の鍵と gas の鍵が入れ替わっている", { ...KEYS, router: KEYS.gas, gas: KEYS.router }, "keys/router_address_mismatch"],
      ["鍵の形が違う", { ...KEYS, gas: "0x1234" }, "keys/gas_key_malformed"],
      ["鍵が空", { ...KEYS, buyer: "" }, "keys/buyer_key_malformed"],
    ];
    test.each(cases)("%s", async (_name, keys, code) => {
      const rec = recorder();
      const input = gateInput(rec, { keys });
      let error: unknown;
      try {
        await runLiveStartup(input);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(LiveRefusal);
      expect(`${(error as LiveRefusal).step}/${(error as LiveRefusal).code}`).toBe(code);
      expect(rec.calls).toEqual(calls);
      expect(rec.transports()).toBe(0);
      // 拒否の値に鍵は無い。
      const text = JSON.stringify({ message: (error as Error).message, ...(error as object) }).toLowerCase();
      for (const key of [...Object.values(KEYS), other]) expect(text).not.toContain(key.slice(2).toLowerCase());
    });

    test("鍵が読めない → 拒む（transport の作成 0）。数の記録の lock は放す", async () => {
      const identity = { scopeSha256: scopeSha256Of(bytesOf(scopeObject())), approvalId: "approval-1", limits: scopeObject()["limits"] };
      const file = path.join(tempDir(), "counts.ndjson");
      initCountLedger(file, identity);
      const rec = recorder();
      const input = { ...gateInput(rec, { ledgerFile: file }), readKeys: (): LiveKeys => { rec.calls.push("readKeys"); throw new Error("ENOENT /secret/path"); } };
      expect(await refusalOf(runLiveStartup(input))).toBe("keys/unreadable");
      expect(rec.transports()).toBe(0);
      openCountLedger(file, identity).close();
    });
  });

  test("(6) transport の作成（子の起動）が失敗 → 拒む。数の記録の lock は放す", async () => {
    const identity = { scopeSha256: scopeSha256Of(bytesOf(scopeObject())), approvalId: "approval-1", limits: scopeObject()["limits"] };
    const file = path.join(tempDir(), "counts.ndjson");
    initCountLedger(file, identity);
    const rec = recorder();
    expect(await refusalOf(runLiveStartup(gateInput(rec, { ledgerFile: file, buildFails: true })))).toBe("transports/failed");
    expect(rec.calls).toEqual(["readScope", "configOf", "openLedger", "readKeys", "buildTransports"]);
    openCountLedger(file, identity).close();
  });
});

describe("1 つの行いを、数の記録を通して行う（b5 への継ぎ目）", () => {
  async function started(record?: Json): Promise<{ ledger: CountLedger; guarded: ReturnType<typeof guardedActionOf> }> {
    const live = await runLiveStartup(gateInput(recorder()));
    ledgers.push(live.ledger);
    return { ledger: live.ledger, guarded: record === undefined ? live.guarded : guardedActionOf(record as never, live.ledger) };
  }

  test("予約 → 行い → 結果の順。行いが見る時点で、予約はもう数に入っている", async () => {
    const { ledger, guarded } = await started();
    const seen: number[] = [];
    const value = await guarded("send", "s-1", async () => {
      seen.push(ledger.counts().sends);
      return { outcome: "succeeded", value: "tx" };
    });
    expect(value).toBe("tx");
    expect(seen).toEqual([1]);
    expect(ledger.counts()).toMatchObject({ sends: 1, unresolved: 0 });
    // gas は予約の額と、実際の額。
    await guarded("gas", "s-1", async () => ({ outcome: "succeeded", wei: 40n, value: undefined }), 100n);
    expect(ledger.counts().gasWei).toBe(40n);
  });

  test("上限・重複で予約が拒まれたら、行いは 1 回も呼ばれない", async () => {
    const { ledger, guarded } = await started();
    let calls = 0;
    const act = async (): Promise<{ outcome: "failed"; value: number }> => {
      calls += 1;
      return { outcome: "failed", value: calls };
    };
    for (let i = 1; i <= 6; i += 1) await guarded("router_sign", `r-${String(i)}`, act);
    expect(calls).toBe(6);
    await expect(guarded("router_sign", "r-7", act)).rejects.toMatchObject({ code: "limit_reached", limit: "router_signatures" });
    await expect(guarded("router_sign", "r-1", act)).rejects.toMatchObject({ code: "duplicate_attempt" });
    await expect(guarded("gas", "g-1", act)).rejects.toMatchObject({ code: "invalid_argument" });
    expect(calls).toBe(6);
    expect(ledger.counts().routerSignatures).toBe(6);
  });

  test("行いが投げたら、結果は「分からない」: 未決になり、次の行いは始まらない（照らし合わせまで）", async () => {
    const { ledger, guarded } = await started();
    await expect(guarded("send", "s-1", async () => { throw new Error("connection reset"); })).rejects.toThrow("connection reset");
    expect(ledger.unresolved()).toEqual([{ kind: "send", attempt: "s-1" }]);
    let called = false;
    await expect(guarded("purchase", "p-1", async () => { called = true; return { outcome: "succeeded", value: 0 }; })).rejects.toMatchObject({ code: "unresolved_reservation" });
    expect(called).toBe(false);
    ledger.reconcile("send", "s-1", "not_performed");
    await guarded("purchase", "p-1", async () => ({ outcome: "succeeded", value: 0 }));
    expect(ledger.counts()).toMatchObject({ purchaseAttempts: 1, successes: 1, sends: 0 });
  });

  test("止めた後は、どの行いも始まらない", async () => {
    const { ledger, guarded } = await started();
    ledger.stop("mismatch");
    let called = false;
    for (const kind of ["purchase", "buyer_sign", "router_sign", "send"] as const) {
      await expect(guarded(kind, "x-1", async () => { called = true; return { outcome: "succeeded", value: 0 }; })).rejects.toMatchObject({ code: "ledger_stopped" });
    }
    expect(called).toBe(false);
  });

  test("行いの種類ごとの承認を、行いのたびに確かめる（購入の承認の無い記録では、購入は始まらず、予約も残らない）", async () => {
    const bytes = bytesOf(scopeObject());
    const partial = { ...approvedFor(bytes), actions: { connect: true, buyerSign: true, routerSign: false, send: false, purchase: false } };
    const { ledger, guarded } = await started(partial);
    let calls = 0;
    const act = async (): Promise<{ outcome: "succeeded"; value: number }> => ({ outcome: "succeeded", value: (calls += 1) });
    await expect(guarded("purchase", "p-1", act)).rejects.toMatchObject({ step: "approval", code: "purchase_not_approved" });
    await expect(guarded("router_sign", "r-1", act)).rejects.toMatchObject({ step: "approval", code: "router_sign_not_approved" });
    await expect(guarded("send", "s-1", act)).rejects.toMatchObject({ step: "approval", code: "send_not_approved" });
    await expect(guarded("gas", "g-1", act, 1n)).rejects.toMatchObject({ step: "approval", code: "gas_not_approved" });
    expect(calls).toBe(0);
    await guarded("buyer_sign", "b-1", act);
    expect(ledger.counts()).toMatchObject({ purchaseAttempts: 0, buyerSignatures: 1, routerSignatures: 0, sends: 0, gasWei: 0n });
  });
});

describe("入口の中身（合成の道 `runSyntheticLiveEntry`）: env から設定を組み、子の起動の前に拒む。鍵は種から求めたものだけ（鍵を読む口が無い）", () => {
  interface EntryWorld {
    readonly deps: SyntheticLiveEntryInput;
    readonly env: Record<string, string>;
    readonly composed: LiveComposeInput[];
    readonly ledgerFile: string;
    readonly scopeFile: string;
  }
  const ENTRY_HOOKS = { interfaces: () => [], tls: { ca: ["test ca"] }, dialForTest: () => ({ host: "127.0.0.1", port: 1 }) } as unknown as SyntheticLiveEntryInput["hooks"];
  function entryWorld(patch: { env?: Record<string, string | undefined>; record?: unknown; scope?: Json; mainScript?: string; seed?: string; hooks?: unknown; allowed?: string[]; childScripts?: { router: string; facilitator: string } } = {}): EntryWorld {
    const dir = tempDir();
    const scope = patch.scope ?? scopeObject();
    const bytes = bytesOf(scope);
    const ledgerFile = path.join(dir, "counts.ndjson");
    const scopeFile = path.join(dir, "scope.json");
    writeFileSync(scopeFile, bytes);
    const env: Record<string, string> = {
      [LIVE_ENV.chain]: "84532",
      [LIVE_ENV.scopeFile]: scopeFile,
      [LIVE_ENV.ledgerFile]: ledgerFile,
      [LIVE_ENV.ledgerInit]: "1",
      [LIVE_ENV.permitDir]: path.join(dir, "permits"),
      [LIVE_ENV.buyerAddress]: ADDR.buyer,
      [LIVE_ENV.routerSigner]: ADDR.router,
      [LIVE_ENV.sendOperator]: "Operator B",
      [LIVE_ENV.evidenceOperator]: "Operator A",
      [LIVE_ENV.facilitatorPort]: String(PORT),
      [LIVE_ENV.entryPort]: "18500",
      [LIVE_ENV.journal]: path.join(dir, "state", "journal.ndjson"),
      [H.gasSigner]: ADDR.gas,
      [H.sendRpcUrl]: SEND_URL,
      [H.evidenceRpcUrl]: EVIDENCE_URL,
      [H.publicOrigin]: "https://router.example",
      [H.recipient]: RECIPIENT,
      [H.upstreams]: JSON.stringify(configObject()["upstreams"]),
    };
    for (const [name, value] of Object.entries(patch.env ?? {})) {
      if (value === undefined) delete env[name];
      else env[name] = value;
    }
    const composed: LiveComposeInput[] = [];
    return {
      env,
      composed,
      ledgerFile,
      scopeFile,
      deps: {
        env,
        mainScript: patch.mainScript ?? path.join(REPO, DEMO_ENTRY),
        allowedMainScripts: patch.allowed ?? [DEMO_ENTRY],
        approvalRecord: Object.hasOwn(patch, "record") ? patch.record : approvedFor(bytes),
        seed: patch.seed ?? SEED,
        hooks: (Object.hasOwn(patch, "hooks") ? patch.hooks : ENTRY_HOOKS) as SyntheticLiveEntryInput["hooks"],
        // 子の起動の代わり（鍵は渡されない: 合成の道の鍵は、本物の組み立てが種から求める）。
        compose: async (input) => {
          composed.push(input);
          return { mcpPort: input.options.port, routerPort: 1, facilitatorPort: PORT, journalPath: path.join(dir, "state", "journal.ndjson") };
        },
        childScripts: patch.childScripts ?? { router: DEMO_ROUTER, facilitator: DEMO_FACILITATOR },
      },
    };
  }
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  test("対照（差し込んだ「承認済み」の記録）: 子の起動に、84532 の束・loopback・子の実行ファイルを渡す。買い手が届くのは門で、後ろの入口は別の port", async () => {
    const entryPort = await freePort();
    const world = entryWorld({ env: { [LIVE_ENV.entryPort]: String(entryPort) } });
    const live = await runSyntheticLiveEntry(world.deps);
    closers.push(() => live.close());
    if (live.mode !== "run") throw new Error("expected a full start");
    expect(world.composed).toHaveLength(1);
    const input = world.composed[0]!;
    expect(input.options).toMatchObject({ bind: "127.0.0.1", mainnetPublic: true });
    // 後ろの入口（起動側）の port は、買い手に知らせる入口の port とは別。
    expect(input.options.port).not.toBe(entryPort);
    expect(input.options.deploymentConstantsForTest?.mainnetShape).toMatchObject({ chainId: 84532, network: "eip155:84532" });
    expect(input.overrides.childScriptForTest).toBe(DEMO_ROUTER);
    expect(input.overrides.facilitatorScriptForTest).toBe(DEMO_FACILITATOR);
    // 子の起動の代わりに、鍵は渡らない（欄そのものが無い）。子へ足す env に、鍵・鍵のファイルの名前は無い。
    expect(Object.keys(input).sort()).toEqual(["context", "options", "overrides"]);
    const extra = input.overrides.childEnvExtraForTest!;
    expect(Object.keys(extra).sort()).toEqual([LIVE_ENV.chain, LIVE_ENV.facilitatorPort, LIVE_ENV.ledgerFile, LIVE_ENV.permitDir, LIVE_ENV.scopeFile, LIVE_ENV.sessionNonce].sort());
    expect(JSON.stringify([Object.keys(extra), Object.keys(input.overrides.facilitatorEnvExtraForTest ?? {})])).not.toMatch(/key/i);
    // 起動の印: 子へ足す env にだけある（数の記録を開いた時の乱数）。記録には sha256 だけ。入口の env には無い。
    expect(extra[LIVE_ENV.sessionNonce]).toBe(live.ledger.sessionNonce);
    expect(input.overrides.facilitatorEnvExtraForTest![LIVE_ENV.sessionNonce]).toBe(live.ledger.sessionNonce);
    expect(Object.keys(world.env)).not.toContain(LIVE_ENV.sessionNonce);
    expect(readFileSync(world.ledgerFile, "utf8")).not.toContain(live.ledger.sessionNonce);
    // 子の起動の前に、gas の署名者の残高を、送信用の RPC から 1 回読んでいる（loopback を許さない transport。行き先は差し替えで loopback だけ）。
    expect(rpc.created).toEqual([{ url: SEND_URL, operation: "live_entry_gas_balance" }]);
    expect(rpc.balanceCalls).toEqual([[ADDR.gas.toLowerCase(), "latest"]]);
    const transport = guardedCalls.at(-1)!;
    expect(transport.allowLoopback).toBe(false);
    expect(transport.dialForTest!({ hostname: "rpc.operator-b.test", port: 443 })).toEqual({ host: "127.0.0.1", port: 1 });
    expect(live.buyerKey).toBe(KEYS.buyer);
    expect(live.running.entryUrl).toBe(`http://127.0.0.1:${String(entryPort)}`);
    expect(typeof live.guarded).toBe("function");
    // 使った印の directory は、数の記録の初期化と一緒に作られる（持ち主だけ）。
    expect(statSync(world.env[LIVE_ENV.permitDir]!).mode & 0o777).toBe(0o700);
    // 門は閉じている（試みが始まるまで、どの要求も後ろに届かない）。試みを始めると、その試みの path だけが開く。
    expect((await fetch(`${live.running.entryUrl}/x402/v1/handover/usdc/${"ab".repeat(32)}/x`)).status).toBe(503);
    const begun = live.attempts.begin({ attempt: "a-1", orderId: "ab".repeat(32), gasLimitCeiling: 200_000n, maxFeePerGasCeilingWei: 20_000_000n });
    expect(begun.path).toContain(`/x402/v1/handover/usdc/${"ab".repeat(32)}/`);
    expect(live.gate.admitted()).toBe("a-1");
    expect(live.ledger.reservation("router_sign", "a-1")).toMatchObject({ state: "open", granted: true });
    // gas の予約は、最悪の場合の全部の額: 量 × 値段 + 束の「L1 の分の予約の上限」。
    expect(MAINNET_L1_FEE_RESERVE_MAX_WEI).toBe(1_000_000_000_000n);
    expect(live.ledger.reservation("gas", "a-1")).toEqual({ state: "open", granted: false, wei: 200_000n * 20_000_000n + MAINNET_L1_FEE_RESERVE_MAX_WEI });
    // 終えると、2 つの許しは取り消されている。
    await live.attempts.finish("a-1", { purchase: "not_performed", buyerSign: "not_performed", routerSign: "not_performed", send: "not_performed", gas: { outcome: "not_performed" } });
    expect(readFileSync(path.join(world.env[LIVE_ENV.permitDir]!, "send.a-1.used"), "utf8")).toBe("revoked\n");
    expect(readFileSync(path.join(world.env[LIVE_ENV.permitDir]!, "router_sign.a-1.used"), "utf8")).toBe("revoked\n");
  });

  describe("gas の署名者の残高（鍵を読んだ後・子の起動の前に、送信用の RPC から読む）: 「gas の署名者は、範囲の gas の上限より多くを持たない」", () => {
    const MAX = 500_000_000_000_000n;
    test("残高が上限ちょうど → 進む。上限を 1 wei 越える → 拒む（子の起動 0・門なし・数の記録の lock は放す）", async () => {
      const entryPort = await freePort();
      const world = entryWorld({ env: { [LIVE_ENV.entryPort]: String(entryPort) } });
      rpc.answer = balanceAnswer(MAX + 1n);
      expect(await refusalOf(runSyntheticLiveEntry(world.deps))).toBe("transports/gas_balance_over_ceiling");
      expect(world.composed).toEqual([]);
      await expect(fetch(`http://127.0.0.1:${String(entryPort)}/`)).rejects.toThrow();
      delete world.env[LIVE_ENV.ledgerInit];
      rpc.answer = balanceAnswer(MAX);
      const live = await runSyntheticLiveEntry(world.deps);
      closers.push(() => live.close());
      expect(live.mode).toBe("run");
      expect(world.composed).toHaveLength(1);
    });

    test.each([
      ["RPC が誤りを返す", (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "x" } })],
      ["答えが JSON でない", () => "not json"],
      ["答えの id が違う", () => JSON.stringify({ jsonrpc: "2.0", id: 999, result: "0x0" })],
      ["値が hex でない", (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: "12" })],
      ["値が大きすぎる（256 bit を越える）", (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: `0x1${"0".repeat(64)}` })],
      ["値が無い", (id: unknown) => JSON.stringify({ jsonrpc: "2.0", id, result: null })],
      ["読み取りが失敗する", () => Promise.reject(new Error("no network"))],
    ] as const)("残高が読めない（%s）→ 拒む（子の起動 0）。読めない残高を、0 として扱わない", async (_name, answer) => {
      const world = entryWorld();
      rpc.answer = answer as (id: unknown) => string | Promise<string>;
      expect(await refusalOf(runSyntheticLiveEntry(world.deps))).toBe("transports/gas_balance_unreadable");
      expect(world.composed).toEqual([]);
    });

    test("起動し直した時: 残高 + これまでに記録した gas の支出が、上限を越えれば拒む（足した入金を合わせても、上限より多くは使えない）", async () => {
      const entryPort = await freePort();
      const world = entryWorld({ env: { [LIVE_ENV.entryPort]: String(entryPort) } });
      const first = await runSyntheticLiveEntry(world.deps);
      first.ledger.reserve("gas", "g-1", 1_000n);
      first.ledger.result("gas", "g-1", "succeeded", 100n);
      await first.close();
      delete world.env[LIVE_ENV.ledgerInit];
      world.composed.length = 0;
      rpc.answer = balanceAnswer(MAX - 99n);
      expect(await refusalOf(runSyntheticLiveEntry(world.deps))).toBe("transports/gas_balance_over_ceiling");
      expect(world.composed).toEqual([]);
      rpc.answer = balanceAnswer(MAX - 100n);
      const second = await runSyntheticLiveEntry(world.deps);
      closers.push(() => second.close());
      expect(second.mode).toBe("run");
    });
  });

  const refusals: [string, Parameters<typeof entryWorld>[0], string][] = [
    ["リポジトリの承認の記録（「未承認」）", { record: LIVE_APPROVAL_RECORD }, "approval/not_approved"],
    ["chain の届け出が 8453", { env: { [LIVE_ENV.chain]: "8453" } }, "invocation/chain_8453"],
    ["chain の届け出が無い", { env: { [LIVE_ENV.chain]: undefined } }, "invocation/chain_not_84532"],
    ["facilitator の port が無い", { env: { [LIVE_ENV.facilitatorPort]: undefined } }, "invocation/facilitator_port"],
    ["本番の起動側の env の名前がある", { env: { SUBETHA_MAINNET_PUBLIC: "1" } }, "invocation/production_env"],
    ["実行しているファイルが本番の入口", { mainScript: path.join(REPO, "tools/remote-mcp.ts") }, "invocation/production_entry"],
    ["鍵が env にある（Router の鍵）", { env: { [H.routerKey]: KEYS.router } }, "config/keys_in_env"],
    ["鍵が env にある（gas の鍵。値が空でも名前があれば）", { env: { [H.gasKey]: "" } }, "config/keys_in_env"],
    ["上流の一覧が JSON でない", { env: { [H.upstreams]: "[" } }, "config/upstream"],
    ["上流の一覧の path が違う", { env: { [H.upstreams]: JSON.stringify([{ profile: "usdc-base", origin: "https://provider.test", path: "/v1", payTo: [UPSTREAM_PAY_TO] }]) } }, "config/upstream_path"],
    ["受取先が違う", { env: { [H.recipient]: "0x00000000000000000000000000000000000c0fff" } }, "config/recipient"],
    ["届け出た gas の署名者が違う", { env: { [H.gasSigner]: ADDR.buyer } }, "config/addresses"],
    ["届け出た買い手のアドレスが無い", { env: { [LIVE_ENV.buyerAddress]: undefined } }, "config/env_missing"],
    ["送信用の事業者の名前が違う", { env: { [LIVE_ENV.sendOperator]: "Operator A" } }, "config/rpc_operator"],
    ["送信用の RPC の URL が、証拠用の事業者の host", { env: { [H.sendRpcUrl]: "https://rpc.operator-a.test/v1/other" } }, "config/rpc_host"],
    ["公開の origin が違う", { env: { [H.publicOrigin]: "https://other.example" } }, "config/public_origin"],
    ["上流の一覧のプロファイルが違う", { env: { [H.upstreams]: JSON.stringify([{ profile: "other", origin: "https://provider.test", path: "/v1/paid", payTo: [UPSTREAM_PAY_TO] }]) } }, "config/upstream_profile"],
    ["届け出た最初の入金が、範囲の gas の上限を越える", { env: { [H.initialFundedWei]: "500000000000001" } }, "config/initial_funding"],
    ["使った印の directory の名前が無い", { env: { [LIVE_ENV.permitDir]: undefined } }, "config/env_missing"],
    ["範囲のファイルが無い", { env: { [LIVE_ENV.scopeFile]: "/nonexistent/scope.json" } }, "approval/scope_unreadable"],
    ["種の形が違う（合成の鍵を求められない）", { seed: "not-a-seed" }, "invocation/synthetic_seed"],
    ["差し替え（行き先を loopback に向けるもの）が無い: 合成の道の入口は、差し替え無しの本物の transport を作れない", { hooks: undefined }, "invocation/synthetic_hooks"],
    ["差し替えに、行き先の差し替えが無い", { hooks: { tls: { ca: ["test ca"] } } }, "invocation/synthetic_hooks"],
    ["合成の道に、本物の子の実行ファイル（`tests/live/`）を渡す", { childScripts: { router: LIVE_ROUTER_CHILD_SCRIPT, facilitator: DEMO_FACILITATOR } }, "invocation/synthetic_scripts"],
    ["合成の道に、`tests/fixtures/` の外の子の実行ファイルを渡す（`..` で外へ出る名前も）", { childScripts: { router: DEMO_ROUTER, facilitator: "tests/fixtures/../live/facilitator-child.ts" } }, "invocation/synthetic_scripts"],
    ["合成の道の入口として、本物の入口の実行ファイルを許す", { allowed: [DEMO_ENTRY, LIVE_ENTRY_SCRIPT] }, "invocation/synthetic_scripts"],
    ["起動の印の名前が、入口の env にある（印は、入口が作って子にだけ渡す。受け取らない）", { env: { [LIVE_ENV.sessionNonce]: "ab".repeat(32) } }, "config/session_nonce_in_env"],
    ["入口の port が無い", { env: { [LIVE_ENV.entryPort]: undefined } }, "config/env_missing"],
    ["数の記録のファイルの名前が無い", { env: { [LIVE_ENV.ledgerFile]: undefined } }, "ledger/ledger_missing"],
    ["数の記録が無く、初期化の指定も無い", { env: { [LIVE_ENV.ledgerInit]: undefined } }, "ledger/ledger_missing"],
    ["初期化の指定が `1` でない（`true`）", { env: { [LIVE_ENV.ledgerInit]: "true" } }, "ledger/ledger_missing"],
  ];
  test.each(refusals)("拒む（子の起動 0・門も立たない）: %s", async (_name, patch, code) => {
    const world = entryWorld(patch);
    expect(await refusalOf(runSyntheticLiveEntry(world.deps))).toBe(code);
    expect(world.composed).toEqual([]);
  });

  test("未承認の記録では、範囲のファイルを開かない（無いファイルを指していても、拒否は「未承認」のまま）", async () => {
    const world = entryWorld({ record: LIVE_APPROVAL_RECORD, env: { [LIVE_ENV.scopeFile]: "/nonexistent/scope.json" } });
    expect(await refusalOf(runSyntheticLiveEntry(world.deps))).toBe("approval/not_approved");
  });

  test("既にある数の記録に、初期化の指定 → 拒む（上書きしない）。指定を外すと、未決が残っているので「照らし合わせだけの起動」（子の起動 0・門なし・鍵なし）", async () => {
    const entryPort = await freePort();
    const world = entryWorld({ env: { [LIVE_ENV.entryPort]: String(entryPort) } });
    const first = await runSyntheticLiveEntry(world.deps);
    first.ledger.reserve("purchase", "p-1");
    await first.close();
    world.composed.length = 0;
    expect(await refusalOf(runSyntheticLiveEntry(world.deps))).toBe("ledger/ledger_exists");
    expect(world.composed).toEqual([]);
    delete world.env[LIVE_ENV.ledgerInit];
    const second = await runSyntheticLiveEntry(world.deps);
    closers.push(() => second.close());
    expect(second.mode).toBe("reconcile");
    expect(second.ledger.unresolved()).toEqual([{ kind: "purchase", attempt: "p-1" }]);
    expect(world.composed).toEqual([]);
    // b5 で `io`（証拠を読む口。鍵・門・子は持たない）が増えた。鍵（`buyerKey`）・門（`running`）・試みの口（`attempts`）は、無いまま。
    expect(Object.keys(second).sort()).toEqual(["approval", "close", "guarded", "io", "ledger", "mode", "scope"]);
    // 入口の port には誰も listen していない（買い手の要求の口が無い）。
    await expect(fetch(`http://127.0.0.1:${String(entryPort)}/`)).rejects.toThrow();
  });

  test("使った印の directory が消えている（初期化の指定なし）→ 拒む（消された印を、無かったことにしない）", async () => {
    const entryPort = await freePort();
    const world = entryWorld({ env: { [LIVE_ENV.entryPort]: String(entryPort) } });
    const first = await runSyntheticLiveEntry(world.deps);
    await first.close();
    rmSync(world.env[LIVE_ENV.permitDir]!, { recursive: true });
    delete world.env[LIVE_ENV.ledgerInit];
    world.composed.length = 0;
    expect(await refusalOf(runSyntheticLiveEntry(world.deps))).toBe("ledger/permit_dir");
    expect(world.composed).toEqual([]);
  });

  test("範囲の届け出たアドレスが、種から求めた鍵のものでない → 子の起動 0", async () => {
    const other = privateKeyToAccount(generatePrivateKey()).address;
    const scope = scopeObject();
    scope["addresses"]["routerSigner"] = other;
    const world = entryWorld({ scope, env: { [LIVE_ENV.routerSigner]: other } });
    expect(await refusalOf(runSyntheticLiveEntry(world.deps))).toBe("keys/router_address_mismatch");
    expect(world.composed).toEqual([]);
  });
});

describe("子も自分で拒む（`child.ts` の合成の道）: 鍵の env を読む前・transport を作る前", () => {
  interface ChildWorld {
    readonly deps: SyntheticLiveChildInput;
    readonly keyReads: string[];
    /** この世界を作った後に作られた transport の選択肢（`createGuardedTransport` の代わりが記録する）。 */
    readonly transports: GuardedTransportOptions[];
    readonly dir: string;
  }
  const KEY_NAMES = [ROUTER_KEY_ENV, F.key];
  const HOOKS = { interfaces: () => [], tls: { ca: ["test ca"] }, dialForTest: () => ({ host: "127.0.0.1", port: 1 }) } as unknown as SyntheticLiveChildInput["hooks"];
  function childWorld(role: "router" | "facilitator", patch: { env?: Record<string, string | undefined>; record?: unknown; held?: boolean; mainScript?: string; allowed?: string[]; hooks?: unknown; scope?: Json; seed?: string; config?: Json | string } = {}): ChildWorld {
    const dir = tempDir();
    const scope = patch.scope ?? scopeObject();
    const bytes = bytesOf(scope);
    const scopeFile = path.join(dir, "scope.json");
    writeFileSync(scopeFile, bytes);
    const configFile = path.join(dir, "router.config.json");
    const config = patch.config ?? { router: { handover: { upstreams: configObject()["upstreams"] } }, x402: { inboundEvidence: { "eip155:84532": { ...MAINNET_PUBLIC.evidence, expectedImplementation: baseSepoliaShapeConstantsOf(PORT).mainnetShape!.usdc.expectedImplementation } } } };
    writeFileSync(configFile, typeof config === "string" ? config : JSON.stringify(config));
    const base: Record<string, string> = { [LIVE_ENV.chain]: "84532", [LIVE_ENV.scopeFile]: scopeFile, [LIVE_ENV.ledgerFile]: path.join(dir, "counts.ndjson"), [LIVE_ENV.permitDir]: path.join(dir, "permits"), [LIVE_ENV.sessionNonce]: "cd".repeat(32), [LIVE_ENV.facilitatorPort]: String(PORT) };
    const own: Record<string, string> =
      role === "router"
        ? { [ROUTER_KEY_ENV]: KEYS.router, SUBETHA_X402_OUTBOUND_NETWORK: "eip155:84532", ROUTER_INBOUND_EVIDENCE_RPC_URL: EVIDENCE_URL, ROUTER_HTTP_HOST: "127.0.0.1", ROUTER_X402_ENTRY_BASE_URL: "https://router.example", ROUTER_CONFIG_PATH: configFile, SUBETHA_MAINNET_WITNESS: JSON.stringify(MAINNET_PUBLIC.witness) }
        : { [F.networks]: "eip155:84532", [F.rpcUrl]: SEND_URL, [F.key]: KEYS.gas, [F.expectedSigner]: ADDR.gas, [F.payTo]: RECIPIENT, [F.journal]: path.join(dir, "facilitator", "journal.ndjson"), [F.checkpoint]: path.join(dir, "facilitator", "journal.checkpoint.json") };
    const values: Record<string, string> = { ...base, ...own };
    for (const [name, value] of Object.entries(patch.env ?? {})) {
      if (value === undefined) delete values[name];
      else values[name] = value;
    }
    const keyReads: string[] = [];
    // 鍵の env の値の読み取りを記録する（名前の一覧は読み取りに数えない）。
    const env = new Proxy(values, {
      get: (target, name) => {
        if (typeof name === "string" && KEY_NAMES.includes(name)) keyReads.push(name);
        return target[name as string];
      },
    });
    const from = guardedCalls.length;
    const script = role === "router" ? DEMO_ROUTER : DEMO_FACILITATOR;
    return {
      keyReads,
      get transports() {
        return guardedCalls.slice(from);
      },
      dir,
      deps: {
        env,
        mainScript: patch.mainScript ?? path.join(REPO, script),
        allowedMainScripts: patch.allowed ?? [script],
        approvalRecord: Object.hasOwn(patch, "record") ? patch.record : approvedFor(bytes),
        seed: patch.seed ?? SEED,
        hooks: (Object.hasOwn(patch, "hooks") ? patch.hooks : HOOKS) as SyntheticLiveChildInput["hooks"],
        // 「親が数の記録を持っているか」の代わり（合成の道だけが受ける。本物の道は、自分で確かめる）。
        parentHolds: () => patch.held ?? true,
      },
    };
  }
  const run = (role: "router" | "facilitator", world: ChildWorld): unknown => (role === "router" ? syntheticLiveRouterChildPlan(world.deps) : syntheticLiveFacilitatorChildOptions(world.deps, { stdout: () => {}, stderr: () => {} }));
  const codeOf = (work: () => unknown): string => {
    try {
      work();
    } catch (error) {
      if (error instanceof LiveRefusal) return `${error.step}/${error.code}`;
      throw error;
    }
    return "no refusal";
  };

  describe.each(["router", "facilitator"] as const)("%s の子", (role) => {
    const routerOnly = role === "router";
    const refusals: [string, Parameters<typeof childWorld>[1], string][] = [
      ["リポジトリの承認の記録（「未承認」）", { record: LIVE_APPROVAL_RECORD }, "approval/not_approved"],
      ["購入の承認だけが無い記録", { record: approvedFor(bytesOf(scopeObject()), { actions: { connect: true, buyerSign: true, routerSign: true, send: true, purchase: false } }) }, "approval/purchase_not_approved"],
      ["範囲の sha256 が違う記録", { record: approvedFor(bytesOf(scopeObject()), { scopeSha256: "f".repeat(64) }) }, "approval/scope_sha_mismatch"],
      ["chain の届け出が 8453", { env: { [LIVE_ENV.chain]: "8453" } }, "invocation/chain_8453"],
      ["chain の届け出が無い", { env: { [LIVE_ENV.chain]: undefined } }, "invocation/chain_not_84532"],
      ["実行しているファイルが本番の実行ファイル", { mainScript: path.join(REPO, routerOnly ? "tools/remote-router-process.ts" : "tools/evm-facilitator-mainnet.ts") }, "invocation/production_entry"],
      ["本番の起動側の env の名前がある", { env: { SUBETHA_MAINNET_PUBLIC: "1" } }, "invocation/production_env"],
      ["RPC の URL の host が、その役の事業者の一覧に無い（もう片方の事業者の host）", { env: { [routerOnly ? "ROUTER_INBOUND_EVIDENCE_RPC_URL" : F.rpcUrl]: routerOnly ? SEND_URL : EVIDENCE_URL } }, "config/rpc_host"],
      ["network が違う", { env: { [routerOnly ? "SUBETHA_X402_OUTBOUND_NETWORK" : F.networks]: "eip155:8453" } }, "config/chain"],
      routerOnly ? ["公開の origin が範囲と違う", { env: { ROUTER_X402_ENTRY_BASE_URL: "https://other.example" } }, "config/public_origin"] : ["受取先が範囲と違う", { env: { [F.payTo]: UPSTREAM_PAY_TO } }, "config/recipient"],
      routerOnly ? ["listen する先が loopback でない", { env: { ROUTER_HTTP_HOST: "0.0.0.0" } }, "config/bind"] : ["届け出た gas の署名者が範囲と違う", { env: { [F.expectedSigner]: ADDR.buyer } }, "config/addresses"],
      ["入口が数の記録を持っていない（子の直接の起動）", { held: false }, "ledger/entry_not_holding_ledger"],
      ["数の記録のファイルの名前が無い", { env: { [LIVE_ENV.ledgerFile]: undefined } }, "ledger/ledger_missing"],
      ["使った印の directory の名前が無い", { env: { [LIVE_ENV.permitDir]: undefined } }, "config/env_missing"],
      ["起動の印が無い（入口が起動した子でない）", { env: { [LIVE_ENV.sessionNonce]: undefined } }, "config/env_missing"],
      ["起動の印の形が違う", { env: { [LIVE_ENV.sessionNonce]: "AB".repeat(32) } }, "config/session_nonce"],
      ["合成の道の子として、本物の子の実行ファイル（`tests/live/`）を許す", { mainScript: path.join(REPO, routerOnly ? LIVE_ROUTER_CHILD_SCRIPT : LIVE_FACILITATOR_CHILD_SCRIPT), allowed: [routerOnly ? LIVE_ROUTER_CHILD_SCRIPT : LIVE_FACILITATOR_CHILD_SCRIPT] }, "invocation/synthetic_scripts"],
      ["範囲のファイルが無い", { env: { [LIVE_ENV.scopeFile]: "/nonexistent/scope.json" } }, "approval/scope_unreadable"],
      ["差し替え（行き先を loopback に向けるもの）が無い: 合成の道は、差し替え無しの本物の transport を作れない", { hooks: undefined }, "invocation/synthetic_hooks"],
      ["差し替えに、行き先の差し替えが無い", { hooks: { tls: { ca: ["test ca"] } } }, "invocation/synthetic_hooks"],
      ["種の形が違う", { seed: "zz" }, "invocation/synthetic_seed"],
      ...(routerOnly
        ? ([
            ["実際に読む設定のファイルが無い（鍵を読む前に拒む）", { env: { ROUTER_CONFIG_PATH: "/nonexistent/router.config.json" } }, "config/config_unreadable"],
            ["実際に読む設定が JSON でない", { config: "{" }, "config/config_unreadable"],
            ["実際に読む設定に、証拠の読み取りの設定が無い", { config: { router: { handover: { upstreams: configObject()["upstreams"] } }, x402: { inboundEvidence: {} } } }, "config/config_unreadable"],
            ["実際に読む設定の上流の一覧が、範囲と違う（path が親）", { config: { router: { handover: { upstreams: [{ ...configObject()["upstreams"][0], path: "/v1" }] } }, x402: { inboundEvidence: { "eip155:84532": {} } } } }, "config/upstream_path"],
            ["実際に読む設定の上流の一覧が 2 行", { config: { router: { handover: { upstreams: [configObject()["upstreams"][0], { profile: MAINNET_PUBLIC.profileId, origin: "https://other.test", payTo: [UPSTREAM_PAY_TO] }] } }, x402: { inboundEvidence: { "eip155:84532": {} } } } }, "config/upstream"],
            ["実際に読む設定の上流の一覧のプロファイルが違う", { config: { router: { handover: { upstreams: [{ ...configObject()["upstreams"][0], profile: "other" }] } }, x402: { inboundEvidence: { "eip155:84532": {} } } } }, "config/upstream_profile"],
            ["実際に読む設定に、上流の一覧が無い", { config: { router: { handover: {} }, x402: { inboundEvidence: { "eip155:84532": {} } } } }, "config/upstream"],
          ] as [string, Parameters<typeof childWorld>[1], string][])
        : ([
            ["届け出た最初の入金が、範囲の gas の上限を 1 wei 越える", { env: { [F.initialFundedWei]: "500000000000001" } }, "config/initial_funding"],
            ["届け出た最初の入金の形が違う", { env: { [F.initialFundedWei]: "1e18" } }, "config/initial_funding"],
          ] as [string, Parameters<typeof childWorld>[1], string][])),
    ];
    test("未承認の記録では、範囲のファイルを開かない（無いファイルを指していても、拒否は「未承認」のまま）", () => {
      const world = childWorld(role, { record: LIVE_APPROVAL_RECORD, env: { [LIVE_ENV.scopeFile]: "/nonexistent/scope.json" } });
      expect(codeOf(() => run(role, world))).toBe("approval/not_approved");
    });

    test("鍵が、種から求めた合成の鍵でない（範囲の届け出がその鍵のアドレスでも）→ 拒む。合成の道は、本物の鍵で動かせない", () => {
      const other = generatePrivateKey();
      const address = privateKeyToAccount(other).address;
      const scope = scopeObject();
      scope["addresses"][routerOnly ? "routerSigner" : "gasSigner"] = address;
      const world = childWorld(role, { scope, env: routerOnly ? { [ROUTER_KEY_ENV]: other } : { [F.key]: other, [F.expectedSigner]: address } });
      expect(codeOf(() => run(role, world))).toBe("keys/not_synthetic");
      expect(world.transports).toEqual([]);
    });

    test.each(refusals)("拒む（鍵の env の読み取り 0・transport の作成 0）: %s", (_name, patch, code) => {
      const world = childWorld(role, patch);
      expect(codeOf(() => run(role, world))).toBe(code);
      expect(world.keyReads).toEqual([]);
      expect(world.transports).toEqual([]);
    });

    test("鍵のアドレスが届け出と違う → transport の作成 0", () => {
      const world = childWorld(role, { env: { [routerOnly ? ROUTER_KEY_ENV : F.key]: KEYS.buyer } });
      expect(codeOf(() => run(role, world))).toBe(routerOnly ? "keys/router_address_mismatch" : "keys/gas_address_mismatch");
      expect(world.keyReads.length).toBeGreaterThan(0);
      expect(world.transports).toEqual([]);
    });

    test("対照（差し込んだ「承認済み」の記録、入口が数の記録を持つ）: transport は、読み取り用（接続を使い回す）を 1 つ、facilitator は送信用（使い回さない）をもう 1 つ。どれも loopback を許さず、名前解決に期限がある。署名と送信の口は、許しの検査でくるまれている", async () => {
      const world = childWorld(role);
      const result = run(role, world);
      // Router の子は証拠の読み取りだけ。facilitator の子は、読み取りと、送信（`eth_sendRawTransaction`）の 2 つ（P-T13b の 2a）。
      expect(world.transports).toHaveLength(routerOnly ? 1 : 2);
      for (const options of world.transports) {
        expect(options.allowLoopback).toBe(false);
        expect(options.dns).toEqual({ timeoutMs: 3_000, maxInFlight: 8 });
        expect(typeof options.dialForTest).toBe("function");
        expect(options.admit).toBeUndefined();
      }
      expect(world.transports.map((options) => options.reuse)).toEqual(routerOnly ? [RPC_CONNECTION_REUSE] : [RPC_CONNECTION_REUSE, undefined]);
      expect(RPC_CONNECTION_REUSE).toEqual({ maxAgeMs: 60_000, keepAliveMs: 4_000, maxConnectionsPerOrigin: 12 });
      if (routerOnly) {
        const capabilities = (result as { capabilities: Record<string, any> }).capabilities;
        expect(capabilities["mainnetEvidence"]).toBeDefined();
        expect((capabilities["deploymentConstantsForTest"] as DeploymentConstants).mainnetShape?.chainId).toBe(84532);
        // 署名の能力: アドレスは届け出のもの。口は `address` と `signTypedData` だけで、許しが無ければ署名しない
        // （ここでは、数の記録を誰も持っていない: 親がいない）。
        const signer = capabilities["evmSigning"].signer as { address: string; signTypedData: (message: unknown) => Promise<string> };
        expect(signer.address.toLowerCase()).toBe(ADDR.router.toLowerCase());
        expect(Object.keys(signer).sort()).toEqual(["address", "signTypedData"]);
        const message = { domain: { chainId: 84532, verifyingContract: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" }, types: {}, primaryType: "TransferWithAuthorization", message: { from: ADDR.router, to: UPSTREAM_PAY_TO, value: 10_000n, validAfter: 0n, validBefore: 1n, nonce: `0x${"00".repeat(32)}` } };
        await expect(signer.signTypedData(message)).rejects.toMatchObject({ step: "permit", code: "parent_gone" });
      } else {
        const options2 = result as { constants: DeploymentConstants; transportOf: (url: string) => { send: (body: string, signal: AbortSignal) => Promise<string> } };
        expect(options2.constants.mainnetShape?.chainId).toBe(84532);
        // 送る側の transport: 送信は、許しの検査で止まる（形の読めない送信は、transport に渡る前に拒む）。
        const transport = options2.transportOf(SEND_URL);
        await expect(transport.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: ["0x00"] }), new AbortController().signal)).rejects.toMatchObject({ step: "permit", code: "send_malformed" });
      }
    });

    test("差し替えは transport に入るが、loopback を許す指定には変えられない。行き先の差し替えが loopback の外を返したら、接続の前に止める", () => {
      const outside: unknown[] = [{ host: "203.0.113.9", port: 443 }, { host: "localhost", port: 1 }, undefined];
      let next: unknown = { host: "127.0.0.1", port: 7 };
      const hooks = { tls: { ca: ["test ca"] }, dialForTest: () => next, allowLoopback: true };
      const world = childWorld(role, { hooks });
      run(role, world);
      const options = world.transports[0]!;
      expect(options.tls).toEqual({ ca: ["test ca"] });
      expect(options.allowLoopback).toBe(false);
      expect(options.dialForTest!({ hostname: "rpc.test", port: 443 })).toEqual({ host: "127.0.0.1", port: 7 });
      for (const to of outside) {
        next = to;
        expect(codeOf(() => options.dialForTest!({ hostname: "rpc.test", port: 443 }))).toBe("transports/synthetic_dial_not_loopback");
      }
    });
  });
});
