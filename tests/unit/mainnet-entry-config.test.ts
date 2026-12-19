/**
 * 設定生成と入口（`docs/mainnet-public-i1-design.md` §6・§1.5・§8 の「配備」「分離」、タスク P-T10）。
 *
 * - `mainnetPublicConfigOf` と、env `SUBETHA_MAINNET_PUBLIC=1` の branch の計画（`hostPlanOf` の `mainnetPublic`）: loopback だけ、ほかの branch の env との
 *   同時の指定を拒む、本番の束では計画を作らない（入口の本番の拒否 `launcherSelectsMainnet` も残る）、共有の鍵の env を読まない。
 * - facilitator の子と Router の子の env の組み立て、鍵の分離（両向き。目印の値）、送信の RPC と証拠の RPC の host の比較、準備の口の token の分離。
 * - 入口: route が 0 本でも proxy を作る、入口の名前の文法、MCP の handler は無い（`/mcp` は 404）、運用者の口と見積もり・購入・秘匿の口は公開の入口から
 *   届かない、入口 `usdc-mpp` の拒否、運用者の口が listen してから買い手の口を listen する。
 * - 初期化の道具（`ROUTER_JOURNAL_CHECKPOINT_PATH`）、手前の proxy の principal、見届けの設定（`mainnetEvidence.witness`）、診断の出力先の重なり。
 * - golden: 生成した JSON と 2 つの子の env（と初期化の道具の env）を bytes で比べる。
 * 鍵は試験の中で作る（golden だけは固定の合成の値）。本物の RPC・transport・送信は作らない。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, test } from "vitest";

import {
  isMainnetForbiddenEnvName,
  loadMainnetRuntimeConfig,
  MAINNET_CANONICAL_BASE_URL_ENV,
  MAINNET_FORBIDDEN_ENV,
  MAINNET_FORBIDDEN_PROCESS_ENV,
  RAILS_ACTIVATION_ENV_NAME,
} from "../../src/config-mainnet.js";
import { createIngressDrain } from "../../src/mcp/ingress.js";
import { DIAG_CODES } from "../../src/shared/diagnostics.js";
import { HANDOVER_ENTRY_NAME_PATTERN } from "../../src/shared/handover-entry-name.js";
import { initMainnetJournal } from "../../tools/journal-init.js";
import { MAINNET_WITNESS_ENV, mainnetRouterProcessCapabilitiesOf, ProcessEntryError } from "../../tools/rails-entry.js";
import { MAINNET_PUBLIC, mainnetPublicConfigOf, RAILS_ACTIVATION, RAILS_NONE } from "../../tools/remote-mcp-config.js";
import {
  entryIngressOf,
  hostPlanOf,
  HostPlanError,
  launcherSelectsMainnet,
  listenEntry,
  listenMcp,
  loopbackPortListening,
  MAINNET_PUBLIC_HOST_ENV,
  mainnetOutputsProblemOf,
  type HostOptions,
  type HostPlan,
} from "../../tools/remote-mcp.js";
import { TEST_DEPLOYMENT_ID, TEST_HANDOVER_RECIPIENT, TEST_MAINNET_SHAPE_CONSTANTS } from "../fixtures/mainnet-shape-config.js";

const E = MAINNET_PUBLIC_HOST_ENV;
const SHAPE = TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!;
const UPSTREAMS = [{ profile: "usdc-base", origin: "https://upstream.example", payTo: ["0x2222222222222222222222222222222222222222"] }];
const TESTNET_ADDRESSES = "0x3333333333333333333333333333333333333333";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** 試験の中で作った鍵の、mainnet の branch の起動側の env（全ての値は架空）。 */
function hostEnvOf(routerKey: string = generatePrivateKey(), gasKey: string = generatePrivateKey()): Record<string, string> {
  return {
    [E.routerKey]: routerKey,
    [E.gasKey]: gasKey,
    [E.gasSigner]: privateKeyToAccount(gasKey as `0x${string}`).address,
    [E.facilitatorToken]: "facilitator-settle-token_0123456789abcdef",
    [E.readinessToken]: "facilitator-ready-token_0123456789abcdef",
    [E.sendRpcUrl]: "https://send-rpc.example/v1/send-key",
    [E.evidenceRpcUrl]: "https://evidence-rpc.example/v1/evidence-key",
    [E.refundOperatorPort]: "8510",
    [E.refundOperatorToken]: "refund-operator-token-0123456789abcdef",
    [E.proxyToken]: "proxy-principal-token-0123456789abcdef",
    [E.publicOrigin]: "https://router.example",
    [E.deploymentId]: TEST_DEPLOYMENT_ID,
    [E.recipient]: TEST_HANDOVER_RECIPIENT,
    [E.upstreams]: JSON.stringify(UPSTREAMS),
    [E.testnetAddresses]: TESTNET_ADDRESSES,
  };
}

const OPTIONS: HostOptions = {
  activation: RAILS_NONE,
  bind: "127.0.0.1",
  port: 8787,
  journalPath: "/tmp/mainnet-entry/journal.ndjson",
  mainnetPublic: true,
  deploymentConstantsForTest: TEST_MAINNET_SHAPE_CONSTANTS,
};

function reasonOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(HostPlanError);
    return (error as HostPlanError).reason ?? (error as HostPlanError).code;
  }
  return undefined;
}

describe("計画: mainnet の branch（SUBETHA_MAINNET_PUBLIC）", () => {
  test("本番の束では計画を作らない。入口の本番の拒否も残る（選択肢・env の名前のどちらでも）", () => {
    const { deploymentConstantsForTest: _drop, ...production } = OPTIONS;
    expect(reasonOf(() => hostPlanOf(production, hostEnvOf()))).toBe("production_bundle");
    expect(launcherSelectsMainnet({ mainnetPublic: true }, {})).toBe(true);
    expect(launcherSelectsMainnet({}, { SUBETHA_MAINNET_PUBLIC: "1" })).toBe(true);
  });

  test("loopback 以外の bind は計画を作らない", () => {
    expect(reasonOf(() => hostPlanOf({ ...OPTIONS, bind: "0.0.0.0" }, hostEnvOf()))).toBe("bind_not_loopback");
    expect(reasonOf(() => hostPlanOf({ ...OPTIONS, bind: "::" }, hostEnvOf()))).toBe("bind_not_loopback");
  });

  test("鍵の検査より前に branch を選ぶ: 共有の鍵の env（SUBETHA_OUTBOUND_PRIVATE_KEY など）は読まない", () => {
    const reads: string[] = [];
    const env = new Proxy({ ...hostEnvOf(), SUBETHA_OUTBOUND_PRIVATE_KEY: generatePrivateKey(), SUBETHA_ROUTER_RECEIVER: TESTNET_ADDRESSES } as Record<string, string>, {
      get(target, name, receiver) {
        if (typeof name === "string") reads.push(name);
        return Reflect.get(target, name, receiver) as unknown;
      },
    });
    hostPlanOf(OPTIONS, env);
    expect(reads.filter((name) => ["SUBETHA_OUTBOUND_PRIVATE_KEY", "SUBETHA_ROUTER_RECEIVER", "SUBETHA_OUTBOUND_X402_KEY", "SUBETHA_OUTBOUND_MPP_KEY"].includes(name))).toEqual([]);
  });

  test.each([
    ["SUBETHA_RAILS_ACTIVATION", ""],
    ["SUBETHA_TEMPO_RPC_URL", "https://tempo.example"],
    ["SUBETHA_TEMPO_MAINNET_RPC_URL", "https://tempo.example"],
    ["SUBETHA_MPP_INBOUND_SECRET", "0123456789abcdef0123456789abcdef"],
    ["SUBETHA_OUTBOUND_MPP_KEY", "0x" + "12".repeat(32)],
    ["SUBETHA_SOLANA_RPC_URL", "https://solana.example"],
    ["SUBETHA_SOLANA_RECEIVER", "CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5"],
    ["SUBETHA_OUTBOUND_SOLANA_KEY", "2Lo8"],
    ["SUBETHA_EVM_FACILITATOR_KEY", "0x" + "12".repeat(32)],
    ["SUBETHA_EVM_FACILITATOR_GAS_CAP_84532", "1"],
    ["SUBETHA_EVM_CHAINS", "rh"],
    ["SUBETHA_MAINNET_FIRST_ROUTE", "1"],
    ["SUBETHA_ZERC20_FACILITATOR_URL", "https://zerc20.example"],
    ["SUBETHA_EXACT_FACILITATOR_URL", "https://exact.example"],
    ["SUBETHA_ARC_RECEIVER_KEY", "0x" + "12".repeat(32)],
    ["SUBETHA_HANDOVER", "off"],
    ["EVM_FACILITATOR_KEY", "0x" + "12".repeat(32)],
    ["EVM_FACILITATOR_MAINNET_KEY", "0x" + "12".repeat(32)],
  ])("other branch env: %s があれば計画を作らない（値は読まない）", (name, value) => {
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...hostEnvOf(), [name]: value }))).toBe("other_branch_env");
  });

  // Codex review 1 Must 1: Router の mainnet の読み込みが拒む env（`src/config-mainnet.ts` の一覧）は、起動側でも名前だけで拒む（子へ渡さずに捨てない）。
  test.each([
    ["ROUTER_MPP_INBOUND_RPC_URL", "https://tempo.example"],
    ["ROUTER_SOLANA_RPC_URL", "https://solana.example"],
    ["ROUTER_X402_INBOUND_FACILITATOR_URL", "https://facilitator.example"],
    ["ROUTER_SUBETHA_FACILITATOR_URL", "https://subetha.example"],
    ["ROUTER_SUBETHA_EXACT_ANYTHING", "1"],
    ["ROUTER_MPP_INBOUND_SECRET", ""],
    ["ROUTER_CANONICAL_BASE_URL", "http://127.0.0.1:8500"],
  ])("other branch env: Router の mainnet の読み込みが拒む %s も計画を作らない", (name, value) => {
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...hostEnvOf(), [name]: value }))).toBe("other_branch_env");
  });

  test("other branch env: 起動側の拒否は Router の mainnet の読み込みの一覧（1 つの源）を全て含む", () => {
    const names = [...MAINNET_FORBIDDEN_ENV, ...MAINNET_FORBIDDEN_PROCESS_ENV, RAILS_ACTIVATION_ENV_NAME, MAINNET_CANONICAL_BASE_URL_ENV];
    expect(names.length).toBeGreaterThan(15);
    for (const name of names) {
      expect(isMainnetForbiddenEnvName(name), name).toBe(true);
      expect(reasonOf(() => hostPlanOf(OPTIONS, { ...hostEnvOf(), [name]: "x" })), name).toBe("other_branch_env");
    }
    // mainnet の branch が子へ渡す名前は拒む一覧に無い。
    for (const name of Object.keys(hostPlanOf(OPTIONS, hostEnvOf()).childEnv)) expect(isMainnetForbiddenEnvName(name), name).toBe(false);
  });

  test("other branch env: ほかの branch の選択肢（多レールの有効化・EVM testnet・handover）と同時には計画を作らない", () => {
    expect(reasonOf(() => hostPlanOf({ ...OPTIONS, activation: RAILS_ACTIVATION }, hostEnvOf()))).toBe("other_branch_env");
    expect(reasonOf(() => hostPlanOf({ ...OPTIONS, evmTestnets: { chains: ["rh"] } }, hostEnvOf()))).toBe("other_branch_env");
    expect(reasonOf(() => hostPlanOf({ ...OPTIONS, handover: true }, hostEnvOf()))).toBe("other_branch_env");
    expect(reasonOf(() => hostPlanOf({ ...OPTIONS, mainnetFirstRoute: true }, hostEnvOf()))).toBe("retired");
  });

  test.each([
    [E.refundOperatorToken, "short"],
    [E.refundOperatorToken, ""],
    [E.facilitatorToken, "short"],
    [E.readinessToken, "x".repeat(31)],
    [E.proxyToken, "short"],
    [E.proxyToken, "has:colon-0123456789abcdef0123456789"],
    [E.routerKey, "0x12"],
    // gas の鍵・送信の RPC が「無い」のは Router だけの計画（下の facilitator unavailable の試験）。形が違う値は拒む。
    [E.gasKey, "0x12"],
    [E.deploymentId, "ABCDEF"],
    [E.publicOrigin, "http://router.example"],
    [E.publicOrigin, "https://127.0.0.1"],
    [E.evidenceRpcUrl, "http://evidence.example"],
    [E.sendRpcUrl, "https://user:pass@send.example"],
    [E.recipient, "0x12"],
    [E.upstreams, "not json"],
    [E.testnetAddresses, ""],
  ])("token・鍵・URL・値が無い・短い・形が違えば計画を作らない（%s）", (name, value) => {
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...hostEnvOf(), [name]: value }))).toBeDefined();
  });

  test("運用者の port の衝突（公開の入口・facilitator・範囲の外）は計画を作らない", () => {
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...hostEnvOf(), [E.refundOperatorPort]: "8787" }))).toBe("operator_port");
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...hostEnvOf(), [E.refundOperatorPort]: new URL(SHAPE.inboundFacilitator.origin).port }))).toBe("operator_port");
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...hostEnvOf(), [E.refundOperatorPort]: "0" }))).toBe("operator_port");
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...hostEnvOf(), [E.refundOperatorPort]: "65536" }))).toBe("operator_port");
  });

  test("port collision: 公開の入口の port が facilitator の port と同じなら計画を作らない（facilitator が使えない計画でも）", () => {
    const facilitatorPort = Number(new URL(SHAPE.inboundFacilitator.origin).port);
    expect(reasonOf(() => hostPlanOf({ ...OPTIONS, port: facilitatorPort }, hostEnvOf()))).toBe("port_collision");
    const noGas = { ...hostEnvOf() };
    delete noGas[E.gasKey];
    expect(reasonOf(() => hostPlanOf({ ...OPTIONS, port: facilitatorPort }, noGas))).toBe("port_collision");
    // 入口・運用者・facilitator の全ての組が別（準備の口は facilitator と同じ listener で、別の port は無い）。
    const plan = hostPlanOf(OPTIONS, hostEnvOf());
    const ports = [OPTIONS.port, plan.mainnet!.operatorPort, plan.mainnet!.facilitator!.port];
    expect(new Set(ports).size).toBe(ports.length);
  });

  test("route が 0 本の生成。入口は設定のプロファイルの入口だけで、入口の名前の文法は設定と同じ", () => {
    const plan = hostPlanOf(OPTIONS, hostEnvOf());
    expect((plan.config as any).router.routes).toEqual({});
    expect(plan.mainnet!.entries).toEqual(["usdc"]);
    for (const entry of plan.mainnet!.entries) expect(HANDOVER_ENTRY_NAME_PATTERN.test(entry)).toBe(true);
    for (const bad of ["", "-usdc", "USDC", "usdc_mpp", "a".repeat(33)]) expect(HANDOVER_ENTRY_NAME_PATTERN.test(bad)).toBe(false);
    for (const good of ["usdc", "usdc-mpp", "a".repeat(32)]) expect(HANDOVER_ENTRY_NAME_PATTERN.test(good)).toBe(true);
  });

  test("入口 usdc-mpp を拒む（生成の入口・束の入口のどちらでも）", () => {
    expect(() => mainnetPublicConfigOf({ deploymentId: TEST_DEPLOYMENT_ID, recipient: TEST_HANDOVER_RECIPIENT, upstreams: UPSTREAMS, vaultDir: "/tmp/v" }, { ...SHAPE, handoverProfile: { ...SHAPE.handoverProfile, entry: "usdc-mpp" as "usdc" } })).toThrow(/usdc-mpp/);
    const constants = { ...TEST_MAINNET_SHAPE_CONSTANTS, mainnetShape: { ...SHAPE, handoverProfile: { ...SHAPE.handoverProfile, entry: "usdc-mpp" as "usdc" } } };
    expect(reasonOf(() => hostPlanOf({ ...OPTIONS, deploymentConstantsForTest: constants }, hostEnvOf()))).toBe("config");
  });
});

describe("分離（鍵・token・RPC）", () => {
  test("gas key not in router env: gas の鍵は Router の子・初期化の道具の env・設定に無い（目印の値）", () => {
    const gasKey = "0x" + "6b".repeat(32);
    const plan = hostPlanOf(OPTIONS, hostEnvOf(generatePrivateKey(), gasKey));
    const routerSide = JSON.stringify({ env: plan.childEnv, init: plan.mainnet!.journalInit.env, config: plan.config });
    expect(routerSide.toLowerCase()).not.toContain("6b".repeat(32));
    expect(plan.mainnet!.facilitator!.env["EVM_FACILITATOR_MAINNET_KEY"]).toBe(gasKey);
  });

  test("router key not in facilitator env: Router の送信の鍵は facilitator の子・初期化の道具の env に無い（目印の値）", () => {
    const routerKey = "0x" + "5a".repeat(32);
    const plan = hostPlanOf(OPTIONS, hostEnvOf(routerKey));
    expect(JSON.stringify(plan.mainnet!.facilitator!.env).toLowerCase()).not.toContain("5a".repeat(32));
    expect(JSON.stringify(plan.mainnet!.journalInit.env).toLowerCase()).not.toContain("5a".repeat(32));
    expect(plan.childEnv["SUBETHA_OUTBOUND_X402_KEY"]).toBe(routerKey);
  });

  test("鍵が同じ・gas の署名者のアドレスが鍵と違う・Router のアドレスや受取先と同じ gas の署名者は計画を作らない", () => {
    const key = generatePrivateKey();
    expect(reasonOf(() => hostPlanOf(OPTIONS, hostEnvOf(key, key)))).toBe("keys_not_separate");
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...hostEnvOf(), [E.gasSigner]: privateKeyToAccount(generatePrivateKey()).address }))).toBe("gas_signer_mismatch");
    const gasKey = generatePrivateKey();
    const gasAddress = privateKeyToAccount(gasKey).address;
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...hostEnvOf(generatePrivateKey(), gasKey), [E.recipient]: gasAddress }))).toBe("keys_not_separate");
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...hostEnvOf(generatePrivateKey(), gasKey), [E.testnetAddresses]: gasAddress }))).toBe("keys_not_separate");
  });

  test("readiness token not for settle: Router の子は verify・settle の token だけを持ち、準備の口の token は facilitator の子だけ。同じ値は計画を作らない", () => {
    const env = hostEnvOf();
    const plan = hostPlanOf(OPTIONS, env);
    expect(plan.childEnv[SHAPE.inboundFacilitator.tokenEnv]).toBe(env[E.facilitatorToken]);
    expect(plan.mainnet!.facilitator!.env["EVM_FACILITATOR_MAINNET_TOKEN"]).toBe(env[E.facilitatorToken]);
    expect(plan.mainnet!.facilitator!.env["EVM_FACILITATOR_MAINNET_READINESS_TOKEN"]).toBe(env[E.readinessToken]);
    const routerSide = JSON.stringify({ env: plan.childEnv, init: plan.mainnet!.journalInit.env, config: plan.config, proxy: plan.mainnet!.proxyPrincipal });
    expect(routerSide).not.toContain(env[E.readinessToken]!);
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...env, [E.readinessToken]: env[E.facilitatorToken]! }))).toBe("tokens_not_distinct");
    // proxy の principal・返金の運用者の token とも別の値。
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...env, [E.proxyToken]: env[E.facilitatorToken]! }))).toBe("tokens_not_distinct");
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...env, [E.refundOperatorToken]: env[E.proxyToken]! }))).toBe("tokens_not_distinct");
    // 振る舞いの側（facilitator が準備の token で verify・settle を受けない = 403）は、実際の口の試験
    // `tests/unit/evm-facilitator-mainnet-frame.test.ts` の「verify・settle は運用の token だけ、準備の口と /supported は準備の token だけ」が確かめる。
  });

  test("facilitator unavailable: gas の鍵か送信の RPC が無ければ、Router だけの計画を作り、facilitator は使えないと示す（Codex review 1 Must 2）", () => {
    const noGas = { ...hostEnvOf() };
    delete noGas[E.gasKey];
    delete noGas[E.gasSigner];
    delete noGas[E.readinessToken];
    const routerOnly = hostPlanOf(OPTIONS, noGas);
    expect(routerOnly.mainnet!.facilitator).toBeUndefined();
    expect(routerOnly.mainnet!.facilitatorUnavailable).toBe("gas_key_missing");
    expect(routerOnly.childEnv["SUBETHA_OUTBOUND_X402_KEY"]).toBe(noGas[E.routerKey]);
    expect(routerOnly.childEnv[SHAPE.inboundFacilitator.tokenEnv]).toBe(noGas[E.facilitatorToken]);
    expect(routerOnly.mainnet!.journalInit.env["ROUTER_JOURNAL_CHECKPOINT_PATH"]).toBeDefined();
    const noSend = { ...hostEnvOf() };
    delete noSend[E.sendRpcUrl];
    const noSendPlan = hostPlanOf(OPTIONS, noSend);
    expect(noSendPlan.mainnet!.facilitator).toBeUndefined();
    expect(noSendPlan.mainnet!.facilitatorUnavailable).toBe("send_rpc_missing");
    expect(JSON.stringify(noSendPlan.childEnv).toLowerCase()).not.toContain(noSend[E.gasKey]!.slice(2).toLowerCase());
    // 両方あれば今までどおり facilitator がある。
    expect(hostPlanOf(OPTIONS, hostEnvOf()).mainnet!.facilitatorUnavailable).toBeUndefined();
  });

  test("facilitator unavailable でも、食い違う構成は拒む（鍵が同じ・署名者の違い・token の重なり・RPC の host）", () => {
    const key = generatePrivateKey();
    const noSend = { ...hostEnvOf(generatePrivateKey(), key) };
    delete noSend[E.sendRpcUrl];
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...noSend, [E.routerKey]: key }))).toBe("keys_not_separate");
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...noSend, [E.gasSigner]: privateKeyToAccount(generatePrivateKey()).address }))).toBe("gas_signer_mismatch");
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...noSend, [E.readinessToken]: noSend[E.facilitatorToken]! }))).toBe("tokens_not_distinct");
    const noGas = { ...hostEnvOf() };
    delete noGas[E.gasKey];
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...noGas, [E.evidenceRpcUrl]: noGas[E.sendRpcUrl]! }))).toBe("same_rpc_host");
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...noGas, [E.gasSigner]: "0x12" }))).toBe("env");
    // 送信の RPC が形の違う値なら、無いのではなく拒む。
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...hostEnvOf(), [E.sendRpcUrl]: "http://send.example" }))).toBe("env");
  });

  test.each([
    ["https://rpc.example/a", "https://rpc.example/b"],
    ["https://RPC.example/a", "https://rpc.example./b"],
    ["https://rpc.example:8443/a", "https://rpc.example/b"],
  ])("same rpc host: 送信の RPC（%s）と証拠の RPC（%s）が同じ host なら計画を作らない", (send, evidence) => {
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...hostEnvOf(), [E.sendRpcUrl]: send, [E.evidenceRpcUrl]: evidence }))).toBe("same_rpc_host");
  });

  test("送信の RPC は facilitator の子だけ、証拠の RPC は Router の子と初期化の道具だけ", () => {
    const env = hostEnvOf();
    const plan = hostPlanOf(OPTIONS, env);
    expect(plan.mainnet!.facilitator!.env["EVM_FACILITATOR_MAINNET_RPC_URL"]).toBe(env[E.sendRpcUrl]);
    expect(plan.childEnv[SHAPE.evidenceRpcUrlEnv]).toBe(env[E.evidenceRpcUrl]);
    expect(JSON.stringify(plan.childEnv)).not.toContain("send-rpc.example");
    expect(JSON.stringify(plan.mainnet!.facilitator!.env)).not.toContain("evidence-rpc.example");
  });
});

describe("Router の子の能力: Tempo と、証拠の RPC 以外の chain の依存が無い。見届けの設定", () => {
  test("A の子の env と能力に Tempo・MPP・Solana・多レールが無い", () => {
    const plan = hostPlanOf(OPTIONS, hostEnvOf());
    expect(Object.keys(plan.childEnv).filter((name) => /TEMPO|MPP|SOLANA|RAILS_ACTIVATION|SUBETHA_EVM_|ARC_|CANONICAL/.test(name))).toEqual([]);
    const capabilities = mainnetRouterProcessCapabilitiesOf(plan.childEnv);
    expect(capabilities.mppTempo).toBeUndefined();
    expect(capabilities.dependencyUrls).toBeUndefined();
    expect(capabilities.svmSigning).toBeUndefined();
    expect(capabilities.sellerProofs).toBeUndefined();
    expect(capabilities.evmSigning?.network).toBe(SHAPE.network);
    expect(capabilities.evmSigning?.signer.address).toBe(privateKeyToAccount(plan.childEnv["SUBETHA_OUTBOUND_X402_KEY"] as `0x${string}`).address);
    expect(capabilities.mainnetEvidence).toBeUndefined();
  });

  test("見届けの設定（mainnetEvidence.witness）は生成の定数から子の env を通って能力に届く。読み手を渡した時だけ mainnetEvidence を作る", () => {
    const plan = hostPlanOf(OPTIONS, hostEnvOf());
    expect(JSON.parse(plan.childEnv[MAINNET_WITNESS_ENV]!)).toEqual(MAINNET_PUBLIC.witness);
    const reader = { identity: {} } as never;
    const monotonicNow = () => 0;
    const capabilities = mainnetRouterProcessCapabilitiesOf(plan.childEnv, { reader, monotonicNow });
    expect(capabilities.mainnetEvidence?.reader).toBe(reader);
    expect(capabilities.mainnetEvidence?.witness).toEqual(MAINNET_PUBLIC.witness);
    for (const bad of ["", "{}", '{"intervalMs":0,"maxOrdersPerPass":16,"maxBackoffMs":900000,"escalatedIntervalMs":1800000}', '{"intervalMs":60000,"maxOrdersPerPass":16,"maxBackoffMs":900000,"escalatedIntervalMs":1800000,"extra":1}']) {
      expect(() => mainnetRouterProcessCapabilitiesOf({ ...plan.childEnv, [MAINNET_WITNESS_ENV]: bad }, { reader, monotonicNow })).toThrow(ProcessEntryError);
    }
  });

  test("能力の組み立ては mainnet の network でない・鍵が無いと止まる", () => {
    const plan = hostPlanOf(OPTIONS, hostEnvOf());
    expect(() => mainnetRouterProcessCapabilitiesOf({ ...plan.childEnv, SUBETHA_X402_OUTBOUND_NETWORK: "eip155:84532" })).toThrow(ProcessEntryError);
    expect(() => mainnetRouterProcessCapabilitiesOf({ ...plan.childEnv, SUBETHA_OUTBOUND_X402_KEY: "" })).toThrow(ProcessEntryError);
  });
});

describe("生成した設定と初期化の道具", () => {
  test("生成した設定と Router の子の env は、試験の束で Router と同じ読み込みを通る。初期化の道具の env で journal と控えを、子の env の場所に作る", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mainnet-entry-")); dirs.push(dir);
    const plan = hostPlanOf({ ...OPTIONS, journalPath: path.join(dir, "journal.ndjson") }, hostEnvOf());
    const configPath = path.join(dir, "router.config.json");
    writeFileSync(configPath, JSON.stringify(plan.config));
    const read = (file: string) => readFileSync(file, "utf8");
    const routerConfig = loadMainnetRuntimeConfig({ ...plan.childEnv, ROUTER_CONFIG_PATH: configPath }, read, { constants: TEST_MAINNET_SHAPE_CONSTANTS });
    expect(routerConfig.router.handover.profiles.map((p) => p.entry)).toEqual(["usdc"]);
    expect(routerConfig.principals.get(plan.mainnet!.proxyPrincipal.id)).toBe(plan.mainnet!.proxyPrincipal.token);
    expect(routerConfig.http.refundOperatorPort).toBe(plan.mainnet!.operatorPort);
    expect(plan.mainnet!.journalInit.script).toBe("tools/journal-init.ts");
    expect(plan.mainnet!.journalInit.args).toEqual(["init"]);
    const initConfig = loadMainnetRuntimeConfig({ ...plan.mainnet!.journalInit.env, ROUTER_CONFIG_PATH: configPath }, read, { constants: TEST_MAINNET_SHAPE_CONSTANTS });
    expect(initConfig.journalPath).toBe(plan.childEnv["ROUTER_JOURNAL_PATH"]);
    expect(initConfig.checkpointPath).toBe(plan.childEnv["ROUTER_JOURNAL_CHECKPOINT_PATH"]);
    await initMainnetJournal(initConfig, TEST_MAINNET_SHAPE_CONSTANTS);
    expect(existsSync(plan.childEnv["ROUTER_JOURNAL_PATH"]!)).toBe(true);
    expect(existsSync(plan.childEnv["ROUTER_JOURNAL_CHECKPOINT_PATH"]!)).toBe(true);
    // facilitator の journal と控えは Router のものと別の場所。配備の id は同じ値を渡す。
    expect(path.dirname(plan.mainnet!.facilitator!.env["EVM_FACILITATOR_MAINNET_JOURNAL"]!)).not.toBe(path.dirname(plan.childEnv["ROUTER_JOURNAL_PATH"]!));
    expect(plan.mainnet!.facilitator!.env["EVM_FACILITATOR_MAINNET_DEPLOYMENT_ID"]).toBe(TEST_DEPLOYMENT_ID);
  });

  test("最初の入金の届け出は起動側の env があるときだけ facilitator の子に渡る", () => {
    expect(hostPlanOf(OPTIONS, hostEnvOf()).mainnet!.facilitator!.env["EVM_FACILITATOR_MAINNET_INITIAL_FUNDED_WEI"]).toBeUndefined();
    const plan = hostPlanOf(OPTIONS, { ...hostEnvOf(), [E.initialFundedWei]: "2000000000000000" });
    expect(plan.mainnet!.facilitator!.env["EVM_FACILITATOR_MAINNET_INITIAL_FUNDED_WEI"]).toBe("2000000000000000");
    expect(reasonOf(() => hostPlanOf(OPTIONS, { ...hostEnvOf(), [E.initialFundedWei]: "0x10" }))).toBeDefined();
  });

  test("診断の出力先は journal・控え・lock・管理されるディレクトリ・facilitator の journal と重ならない（P-T4a からの持ち越し）", () => {
    const plan = hostPlanOf(OPTIONS, hostEnvOf());
    expect(plan.childEnv["SUBETHA_DIAGNOSTICS_PATH"]).toBe("/tmp/mainnet-entry/diagnostics/router.ndjson");
    expect(hostPlanOf(OPTIONS, { ...hostEnvOf(), SUBETHA_DIAGNOSTICS: "off" }).childEnv["SUBETHA_DIAGNOSTICS_PATH"]).toBeUndefined();
    const base = {
      journal: "/r/journal.ndjson",
      checkpoint: "/r/journal.checkpoint.json",
      facilitatorJournal: "/r/facilitator/journal.ndjson",
      facilitatorCheckpoint: "/r/facilitator/journal.checkpoint.json",
      diagnostics: "/r/diagnostics/router.ndjson",
      managed: ["/r/handover-vault", "/r/handover-orders"],
    };
    expect(mainnetOutputsProblemOf(base)).toBeUndefined();
    expect(mainnetOutputsProblemOf({ ...base, diagnostics: "/r/journal.ndjson" })).toBeDefined();
    expect(mainnetOutputsProblemOf({ ...base, diagnostics: "/r/journal.lock" })).toBeDefined();
    expect(mainnetOutputsProblemOf({ ...base, diagnostics: "/r/handover-vault/router.ndjson" })).toBeDefined();
    expect(mainnetOutputsProblemOf({ ...base, diagnostics: "/r/handover-orders/x/router.ndjson" })).toBeDefined();
    expect(mainnetOutputsProblemOf({ ...base, diagnostics: "/r/facilitator/journal.checkpoint.json" })).toBeDefined();
    expect(mainnetOutputsProblemOf({ ...base, facilitatorJournal: "/r/journal.ndjson" })).toBeDefined();
    expect(mainnetOutputsProblemOf({ ...base, diagnostics: "/r/handover-vault" })).toBeDefined();
    // ファイルとディレクトリの重なり（Codex review 1 should-fix）: あるファイルが、ほかのファイルの親のディレクトリになる。
    expect(mainnetOutputsProblemOf({ ...base, journal: "/r/facilitator", checkpoint: "/r/journal.checkpoint.json" })).toBeDefined();
    expect(mainnetOutputsProblemOf({ ...base, diagnostics: "/r/facilitator/journal.ndjson/router.ndjson" })).toBeDefined();
    expect(reasonOf(() => hostPlanOf({ ...OPTIONS, journalPath: "/tmp/mainnet-entry/facilitator" }, hostEnvOf()))).toBe("outputs_overlap");
    expect(reasonOf(() => hostPlanOf({ ...OPTIONS, journalPath: "/tmp/mainnet-entry/diagnostics" }, hostEnvOf()))).toBe("outputs_overlap");
  });
});

describe("golden: 生成した JSON と 2 つの子の env を bytes で比べる", () => {
  test("mainnet-public.json", () => {
    const routerKey = "0x" + "5a".repeat(32);
    const gasKey = "0x" + "6b".repeat(32);
    const plan = hostPlanOf({ ...OPTIONS, journalPath: "/tmp/golden-mainnet/journal.ndjson" }, hostEnvOf(routerKey, gasKey));
    const text = JSON.stringify({ config: plan.config, routerEnv: plan.childEnv, facilitatorEnv: plan.mainnet!.facilitator!.env, journalInitEnv: plan.mainnet!.journalInit.env }, null, 1);
    expect(text).toBe(readFileSync(path.join(import.meta.dirname, "../fixtures/config-golden/mainnet-public.json"), "utf8"));
  });

  test("無関係な mainnet の env があっても、通常の生成（none）は golden と bytes で同じ", () => {
    const base = { SUBETHA_OUTBOUND_PRIVATE_KEY: "0x" + "11".repeat(32), SUBETHA_ROUTER_RECEIVER: "0xF88b0f34B0d76a9f55cec6D015eC1dE849De6405", SUBETHA_MPP_INBOUND_SECRET: "0123456789abcdef0123456789abcdef-golden", SUBETHA_TEMPO_RPC_URL: "https://tempo.example/v1/TOKEN", SUBETHA_ARC_RECEIVER_KEY: "0x" + "22".repeat(32), SUBETHA_SOLANA_RECEIVER: "CKPKJWNdJEqa81x7CkZ14BVPiY6y16Sxs7owznqtWYp5", SUBETHA_OUTBOUND_SOLANA_KEY: "2Lo8Y9kVf2iN4z3e5ZQ9k3nQJc7wq6yQx8k2mF9sP4tHc5uW1bX7aN3dR6gT9jK2", SUBETHA_ARC_PROVIDER_PAYTO: "0x719eAEC2Eb4bdDf10460C01832857C86e0BA42f1", SUBETHA_SOLANA_PROVIDER_PAYTO: "GHGd4JUFAKXHd59hzZUtQpB8wYSaWuANVGWwp3sJsg4d", SUBETHA_SOLANA_MPP_PROVIDER_PAYTO: "26jZd97NcGnfszA9UuPydpeHmshGhiYurg8LuMiYBUbc" };
    const plain = hostPlanOf({ activation: RAILS_NONE, bind: "127.0.0.1", port: 0, journalPath: "/tmp/golden.ndjson" }, base);
    const withMainnet = hostPlanOf({ activation: RAILS_NONE, bind: "127.0.0.1", port: 0, journalPath: "/tmp/golden.ndjson" }, { ...base, ...hostEnvOf(), SUBETHA_MAINNET_PUBLIC: "1" });
    const golden = JSON.parse(readFileSync(path.join(import.meta.dirname, "../fixtures/config-golden/none.json"), "utf8"));
    expect(JSON.stringify(withMainnet.config)).toBe(JSON.stringify(plain.config));
    expect(JSON.stringify(withMainnet.childEnv)).toBe(JSON.stringify(plain.childEnv));
    expect(plain.config).toEqual(golden.config);
    expect(withMainnet.mainnet).toBeUndefined();
    // bytes で比べる（Codex review 1 should-fix: 2 つの計画の比較と構造の比較だけでは、両方に共通の並びの変化を見逃す）。golden の書き方は config-golden.test.ts の説明のとおり。
    const text = JSON.stringify({ config: withMainnet.config, childEnvKeys: Object.keys(withMainnet.childEnv).sort(), childEnv: withMainnet.childEnv }, null, 1);
    expect(text).toBe(readFileSync(path.join(import.meta.dirname, "../fixtures/config-golden/none.json"), "utf8").replace(/\n$/, ""));
  });
});

/** 子の Router の代わり（loopback）。受けた要求を数える。 */
async function startChild(): Promise<{ server: http.Server; baseUrl: string; seen: { url: string; headers: http.IncomingHttpHeaders }[] }> {
  const seen: { url: string; headers: http.IncomingHttpHeaders }[] = [];
  const server = http.createServer((request, response) => {
    seen.push({ url: request.url ?? "", headers: request.headers });
    const text = JSON.stringify({ ok: true });
    response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    response.end(text);
  });
  const bound = await listenMcp(server, "127.0.0.1", 0);
  return { server, baseUrl: `http://127.0.0.1:${String(bound.port)}`, seen };
}

async function closeServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

describe("入口（公開の口）", () => {
  const ORDER = "ab".repeat(32);
  const TARGET = Buffer.from("https://upstream.example/data").toString("base64url");

  async function withIngress(plan: HostPlan, run: (base: string, seen: { url: string; headers: http.IncomingHttpHeaders }[]) => Promise<void>): Promise<void> {
    const child = await startChild();
    const ingress = entryIngressOf(plan, child.baseUrl, { note: () => {}, drain: createIngressDrain() });
    const bound = await listenMcp(ingress, "127.0.0.1", 0);
    try {
      await run(`http://127.0.0.1:${String(bound.port)}`, child.seen);
    } finally {
      await closeServer(ingress);
      await closeServer(child.server);
    }
  }

  test("route が 0 本でも proxy を作り、署名を返す形の入口だけを手前の proxy の principal で子へ渡す。MCP は 404", async () => {
    const plan = hostPlanOf(OPTIONS, hostEnvOf());
    await withIngress(plan, async (base, seen) => {
      const forwarded = await fetch(`${base}/x402/v1/handover/usdc/${ORDER}/${TARGET}`);
      expect(forwarded.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.headers["x-router-principal"]).toBe(plan.mainnet!.proxyPrincipal.id);
      expect(seen[0]!.headers["authorization"]).toBe(`Bearer ${plan.mainnet!.proxyPrincipal.token}`);
      expect((await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(404);
      expect((await fetch(`${base}/mcp`)).status).toBe(404);
      expect(seen).toHaveLength(1);
      expect((await fetch(`${base}/healthz`)).status).toBe(200);
    });
  });

  test("運用者の口・見積もり・購入・状態・秘匿・標準の入口・入口 usdc-mpp は公開の入口から届かない（404、子への要求 0 回）", async () => {
    const plan = hostPlanOf(OPTIONS, hostEnvOf());
    await withIngress(plan, async (base, seen) => {
      for (const [method, pathname] of [
        ["POST", "/operator/handover/reconcile"],
        ["GET", "/operator/handover/reconcile"],
        // 返金の運用者の口の実際のパス（`src/http/refund-operator.ts`）。
        ["GET", "/operator/refunds/candidates"],
        ["POST", "/operator/refunds/plan"],
        ["POST", "/operator/refunds/signed"],
        ["POST", "/operator/refunds/sent"],
        ["POST", "/operator/refunds/cancel"],
        ["GET", "/v1/refunds"],
        ["GET", "/v1/routes"],
        ["POST", "/v1/quotes"],
        ["POST", "/v1/purchases"],
        ["GET", "/v1/payments/x"],
        ["POST", "/v1/private/quotes"],
        ["GET", "/x402/v1/routes/md-x402-eth-snapshot/resource"],
        ["GET", `/x402/v1/handover/usdc-mpp/${ORDER}/${TARGET}`],
        ["GET", `/x402/v1/handover/zusdc/${ORDER}/${TARGET}`],
      ] as const) {
        const response = await fetch(`${base}${pathname}`, { method, ...(method === "POST" ? { body: "{}", headers: { "content-type": "application/json" } } : {}) });
        expect(response.status, `${method} ${pathname}`).toBe(404);
      }
      expect(seen).toEqual([]);
    });
  });

  test("運用者の口が listen してから買い手の口を listen する: 入口は運用者の port を確かめる（閉じていれば false）", async () => {
    const operator = http.createServer((_request, response) => response.end());
    const bound = await listenMcp(operator, "127.0.0.1", 0);
    expect(await loopbackPortListening(bound.port)).toBe(true);
    await closeServer(operator);
    expect(await loopbackPortListening(bound.port)).toBe(false);
  });

  test("listen order: 運用者の口の確かめが失敗したら、公開の入口は listen しない（startHost は listenEntry を通る）", async () => {
    const plan = hostPlanOf(OPTIONS, hostEnvOf());
    const probed: number[] = [];
    const refused = entryIngressOf(plan, "http://127.0.0.1:9", { note: () => {}, drain: createIngressDrain() });
    expect(await listenEntry(plan, refused, "127.0.0.1", 0, async (port) => (probed.push(port), false))).toBeUndefined();
    expect(refused.listening).toBe(false);
    expect(probed).toEqual([plan.mainnet!.operatorPort]);
    const opened = entryIngressOf(plan, "http://127.0.0.1:9", { note: () => {}, drain: createIngressDrain() });
    const bound = await listenEntry(plan, opened, "127.0.0.1", 0, async () => true);
    try {
      expect(bound?.port).toBeGreaterThan(0);
      expect(opened.listening).toBe(true);
    } finally {
      await closeServer(opened);
    }
    // testnet の計画は確かめない（運用者の port が無い）。
    const testnet = hostPlanOf({ activation: RAILS_NONE, bind: "127.0.0.1", port: 0, journalPath: "/tmp/golden.ndjson" }, { SUBETHA_OUTBOUND_PRIVATE_KEY: generatePrivateKey(), SUBETHA_ROUTER_RECEIVER: TESTNET_ADDRESSES });
    const plain = entryIngressOf(testnet, "http://127.0.0.1:9", { note: () => {}, drain: createIngressDrain() });
    const plainBound = await listenEntry(testnet, plain, "127.0.0.1", 0, async () => false);
    try {
      expect(plainBound?.port).toBeGreaterThan(0);
    } finally {
      await closeServer(plain);
    }
    // 本番の入口が listenEntry を通ること（公開の入口を直接 listen しない）。
    const source = readFileSync("tools/remote-mcp.ts", "utf8");
    expect(source).toContain("await listenEntry(plan, ingress, options.bind, options.port)");
    expect(source).not.toContain("bound = await listenMcp(ingress, options.bind, options.port)");
  });

  test("testnet の計画の入口は今までどおり MCP の handler を持つ（mainnet の計画の時だけ無い）", async () => {
    const plan = hostPlanOf({ activation: RAILS_NONE, bind: "127.0.0.1", port: 0, journalPath: "/tmp/golden.ndjson" }, { SUBETHA_OUTBOUND_PRIVATE_KEY: generatePrivateKey(), SUBETHA_ROUTER_RECEIVER: TESTNET_ADDRESSES });
    const child = await startChild();
    let handled = 0;
    const ingress = entryIngressOf(plan, child.baseUrl, {
      note: () => {},
      drain: createIngressDrain(),
      mcpHandle: async (_request, response) => {
        handled += 1;
        response.writeHead(200, { "content-length": 0 });
        response.end();
      },
    });
    const bound = await listenMcp(ingress, "127.0.0.1", 0);
    try {
      expect((await fetch(`http://127.0.0.1:${String(bound.port)}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(200);
      expect(handled).toBe(1);
    } finally {
      await closeServer(ingress);
      await closeServer(child.server);
    }
  });
});

describe("診断の符号の一覧（P-T7 からの持ち越し）", () => {
  test("一覧の外の上流の断りの語 upstream_not_approved は診断の符号の一覧にある（unrecognized に読み替えない）", () => {
    expect(DIAG_CODES.has("upstream_not_approved")).toBe(true);
    // 断りの語は core の固定の 1 か所（ソースの literal と一致）。
    expect(readFileSync("src/core/handover.ts", "utf8")).toContain('const UPSTREAM_NOT_APPROVED = "upstream_not_approved";');
  });
});
