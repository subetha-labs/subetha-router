/**
 * 84532（Base Sepolia の形）の試験の束で、本物の facilitator の核を実プロセスで通す（タスク P-T14b の b2）。
 *
 * `mainnet-shape-flow.test.ts`・`mainnet-shape-restart.test.ts`（8453 の束）と同じ harness・同じ合成の chain（生の取引の chain id・宛先・authorization の
 * 署名を確かめて載せる）で、束だけを 84532 の試験の束に替える。facilitator の子は、試験だけの factory（`mainnet-shape-84532-factory.ts`）で本物の核を組む。
 * 確かめること:
 * - 受信の 1 件: 本物の核が 1 回だけ送り（chain id 84532・84532 の USDC）、receipt を結び付けて `settled`。Router は発行し、見届けが確定で決着する。
 * - 立て直しの 1 件: 送った直後に facilitator を SIGKILL → 立て直した核が起動の復旧（`recoverAtStart`）で自分の取引を結び付ける。送り直さない。
 *   testnet の形の裏の復帰・古い照合（`resolved_at_startup`）は動かない。次の購入は通る。
 * - 本番の束を渡した 84532 の選択は、env を読む前に本番の拒否で止まる。
 * 本物の RPC・本物の鍵・資金は無い（全て loopback の合成の相手）。
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";

import { FACILITATOR_MAINNET_REFUSAL, MAINNET_FACILITATOR_ENV } from "../../src/shared/self-facilitator.js";
import { runToExit } from "../fixtures/loopback.js";
import { copyOf, DEPLOYMENT_ID, nonceOf, ROUTER_PAYTO, signer } from "../fixtures/mainnet-send.js";
import { sepoliaEnv, sepoliaKeyOf, sepoliaMarkRow, sepoliaSentIntent } from "../fixtures/mainnet-shape-84532-rig.js";
import { MAINNET_SHAPE_TEST_ENV, TEST_BASE_SEPOLIA_NETWORK, TEST_BASE_SEPOLIA_USDC } from "../fixtures/mainnet-shape-host.js";
import {
  alive,
  authorizationNonceOf,
  eventsOf,
  facilitatorRowsOf,
  FLOW_SHAPE_84532,
  issued,
  launch,
  openOrder,
  pay,
  prepareDeployment,
  reconciledOutcomeOf,
  signatureOf,
  sleep,
  startWorld,
  stopWorld,
  waitFor,
  type Host,
  type World,
} from "../fixtures/mainnet-shape-flow-harness.js";

vi.setConfig({ testTimeout: 300_000, hookTimeout: 120_000 });

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const world = await startWorld(FLOW_SHAPE_84532);
  try {
    await run(world);
  } finally {
    await stopWorld(world);
  }
}

function countLines(host: Host, prefix: string): number {
  return readFileSync(host.deployment.callsFile, "utf8").split("\n").filter((line) => line.startsWith(prefix)).length;
}

/** 本物の核の log（子が `calls.log.events` に 1 行ずつ書く）。 */
function coreEvents(host: Host): Array<Record<string, unknown>> {
  const file = `${host.deployment.callsFile}.events`;
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** testnet の形の道（裏の復帰・古い照合）の log。84532 の組の核では 1 つも出ない。 */
const legacyEvents = (host: Host): Array<Record<string, unknown>> =>
  coreEvents(host).filter((e) => e["event"] === "resolved_at_startup" || e["event"] === "reconciled_used_authorization" || e["event"] === "chain_confirmed" || (e["event"] === "recovered" && e["via"] !== undefined));

describe("84532 の試験の束の通し（実プロセス、本物の facilitator の核、試験だけの factory）", () => {
  test("受信の 1 件: 1 回だけ送り（84532 の chain が生の取引を受ける）、receipt を結び付けて `settled`、Router は発行し、見届けが確定で決着する", async () => {
    await withWorld(async (world) => {
      const deployment = await prepareDeployment(world, { witnessIntervalMs: 1_000 });
      expect(deployment.env[MAINNET_SHAPE_TEST_ENV.bundle]).toBe("84532");
      const host = await launch(world, deployment);
      await waitFor(() => host.process.stderr().includes("mainnet facilitator: listening on port"), "the real facilitator to listen", 60_000);
      const order = await openOrder(host);
      expect(order.accepted.network).toBe(TEST_BASE_SEPOLIA_NETWORK);
      expect(order.accepted.asset.toLowerCase()).toBe(TEST_BASE_SEPOLIA_USDC.toLowerCase());
      const first = await pay(order);
      expect(issued(first.reply), first.reply.text).toBe(true);
      const paymentId = first.reply.json["paymentId"];
      const events = eventsOf(host, paymentId);
      for (const event of ["created", "source_credential_bound", "source_pending", "source_settled", "handover_issued"]) expect(events).toContain(event);
      // facilitator: 1 回だけ送った。合成の chain は chain id 84532・宛先が 84532 の USDC・authorization の署名（84532 の domain）を確かめて載せた。
      expect(world.chain.broadcasts()).toBe(1);
      expect(world.chain.includedByNonce.get(authorizationNonceOf(order.credential))).toBeDefined();
      expect(facilitatorRowsOf(host)).toEqual(["gas_cap_init", "submit_intent", "submitted", "settled"]);
      const [mark, intent, , settled] = host.facilitatorJournal();
      // 印: 84532 と、その USDC（小文字）。意図と結果の鍵も 84532。結果は自分の receipt の結び付け（`via: receipt`）。
      expect(mark).toMatchObject({ type: "gas_cap_init", network: TEST_BASE_SEPOLIA_NETWORK, asset: TEST_BASE_SEPOLIA_USDC.toLowerCase(), signer: deployment.gasSigner.toLowerCase() });
      expect(intent).toMatchObject({ network: TEST_BASE_SEPOLIA_NETWORK });
      expect(String(intent!["key"]).startsWith(`${TEST_BASE_SEPOLIA_NETWORK}|${TEST_BASE_SEPOLIA_USDC.toLowerCase()}|`)).toBe(true);
      expect(settled).toMatchObject({ type: "settled", via: "receipt", hash: world.chain.includedByNonce.get(authorizationNonceOf(order.credential)) });
      // 取り直しは同じ署名で、送り直さない。
      const again = await pay(order);
      expect(signatureOf(again.reply)).toBe(signatureOf(first.reply));
      expect(world.chain.broadcasts()).toBe(1);
      // 見届け: 確定した block で決着する。
      await waitFor(() => reconciledOutcomeOf(host, paymentId) !== undefined, "the witness to finalize the order", 120_000);
      expect(["finalized", "paid_finalized"]).toContain(reconciledOutcomeOf(host, paymentId));
      // 核の log に、testnet の形の道の出来事は無い。
      expect(coreEvents(host).some((e) => e["event"] === "settled" || e["event"] === "cost")).toBe(true);
      expect(legacyEvents(host)).toEqual([]);
      expect(alive(host)).toBe(true);
      const stopped = await host.process.stopWithin(60_000);
      expect(stopped.code, stopped.stderrAfter).toBe(0);
      expect(stopped.stderrAfter).toMatch(/drain: complete [0-9a-f]{16}/);
    });
  });

  test("立て直しの 1 件: 送った直後（載ったが答えの前）に facilitator を SIGKILL → 立て直した核が起動の復旧で自分の取引を結び付ける。送り直さない。古い照合は動かない。次の購入は通る", async () => {
    await withWorld(async (world) => {
      const deployment = await prepareDeployment(world, { witnessIntervalMs: 1_000, restartMs: 500 });
      const host = await launch(world, deployment);
      await waitFor(() => countLines(host, "listening ") === 1, "the real facilitator to listen", 60_000);
      const order = await openOrder(host, 30);
      world.chain.sendMode = "mine_then_hang";
      const paying = pay(order);
      await waitFor(() => world.chain.broadcasts() === 1, "the facilitator to broadcast", 60_000);
      const [firstPid] = host.facilitatorPids();
      process.kill(firstPid!, "SIGKILL");
      world.chain.sendMode = "mine";
      const answer = await paying;
      // 決済の答えが無いまま facilitator が消えた: 買い手には発行しない（払っていないとも言わない）。
      expect(issued(answer.reply)).toBe(false);
      expect(answer.reply.text).not.toMatch(/"status":"(rejected|not_paid)"/);
      await waitFor(() => countLines(host, "listening ") >= 2, "the facilitator to be restarted", 60_000);
      const nonce = authorizationNonceOf(order.credential);
      await waitFor(() => host.facilitatorJournal().some((r) => r["type"] === "settled" && String(r["key"]).endsWith(`|${nonce}`)), "the restarted facilitator to recover the settlement", 60_000);
      // 起動の復旧（mainnet の形）が、自分の取引の receipt を結び付けた: 結果の行は記録した hash で `via: startup`、receipt の block の hash つき。
      const settled = host.facilitatorJournal().find((r) => r["type"] === "settled")!;
      expect(settled).toMatchObject({ via: "startup", hash: world.chain.includedByNonce.get(nonce) });
      expect(typeof settled["blockHash"]).toBe("string");
      expect(host.facilitatorJournal().filter((r) => r["type"] === "submit_intent")).toHaveLength(1);
      expect(world.chain.broadcasts()).toBe(1);
      const recovered = coreEvents(host).filter((e) => e["event"] === "recovered");
      expect(recovered).toHaveLength(1);
      expect(recovered[0]).toMatchObject({ own: "settled" });
      expect(legacyEvents(host)).toEqual([]);
      expect(host.facilitatorPids().length).toBeGreaterThanOrEqual(2);
      expect(alive(host)).toBe(true);
      // 次の購入は通る（立て直した核が送る）。
      const next = await openOrder(host);
      let paid = await pay(next);
      for (let i = 0; i < 20 && !issued(paid.reply) && paid.reply.status === 503; i += 1) {
        await sleep(1_000);
        paid = await pay(next);
      }
      expect(issued(paid.reply), paid.reply.text).toBe(true);
      expect(world.chain.broadcasts()).toBe(2);
      expect(legacyEvents(host)).toEqual([]);
      const stopped = await host.process.stopWithin(60_000);
      expect(stopped.code, stopped.stderrAfter).toBe(0);
    });
  });
});

/** 何を受けても数えるだけの loopback の相手（RPC の URL に置く。本番の実行ファイルが 1 度も触れないことを見る）。 */
async function countingServer(): Promise<{ readonly url: string; readonly port: number; readonly hits: () => number; readonly close: () => Promise<void> }> {
  let hits = 0;
  const server = http.createServer((_request, response) => {
    hits += 1;
    response.statusCode = 500;
    response.end();
  });
  server.on("connection", () => {
    hits += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return { url: `http://127.0.0.1:${port}`, port, hits: () => hits, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** directory の中の全ての file の名前と中身（副作用が無いことを、前後で比べる）。 */
function snapshotOf(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of readdirSync(dir).sort()) out[name] = readFileSync(path.join(dir, name), "utf8");
  return out;
}

describe("本番の実行ファイルそのもの（子プロセス）は、84532 を選ぶ env・引数でも本番の拒否で止まる（副作用なし）", () => {
  /** 84532 の journal（印と未解決の意図）と控え、84532 を選ぶ env（mainnet の形の env・試験の harness の env・testnet の実行ファイルの env）。 */
  async function scene(): Promise<{ readonly dir: string; readonly env: Record<string, string>; readonly rpc: Awaited<ReturnType<typeof countingServer>>; readonly done: () => Promise<void> }> {
    const dir = mkdtempSync(path.join(tmpdir(), "mainnet-84532-production-exe-"));
    const s = signer();
    const rows = [sepoliaMarkRow(s), sepoliaSentIntent(1, 0, `0x${"7a".repeat(32)}`)];
    const journal = path.join(dir, "facilitator.ndjson");
    const checkpoint = path.join(dir, "facilitator.checkpoint");
    writeFileSync(journal, `${rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
    writeFileSync(checkpoint, JSON.stringify(copyOf(rows)));
    const rpc = await countingServer();
    const env = {
      ...sepoliaEnv(s),
      [MAINNET_FACILITATOR_ENV.rpcUrl]: rpc.url,
      [MAINNET_FACILITATOR_ENV.journal]: journal,
      [MAINNET_FACILITATOR_ENV.checkpoint]: checkpoint,
      [MAINNET_FACILITATOR_ENV.deploymentId]: DEPLOYMENT_ID,
      [MAINNET_SHAPE_TEST_ENV.bundle]: "84532",
      [MAINNET_SHAPE_TEST_ENV.facilitator]: "real",
    };
    return {
      dir,
      env,
      rpc,
      done: async () => {
        await rpc.close();
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }

  test.each([
    ["resolve", ["resolve", "--key", sepoliaKeyOf(nonceOf(1_001)), "--gas-used-wei", "0", "--reason", "never broadcast"]],
    ["resolve（引数でも 84532 を名指し）", ["resolve", "--network", TEST_BASE_SEPOLIA_NETWORK, "--bundle", "84532", "--key", sepoliaKeyOf(nonceOf(1_001)), "--gas-used-wei", "0", "--reason", "never broadcast"]],
    ["raise-cap", ["raise-cap", "--add-wei", "1", "--add-funded-wei", "1", "--reason", "top up"]],
    ["raise-cap（引数でも 84532 を名指し）", ["raise-cap", "--network", TEST_BASE_SEPOLIA_NETWORK, "--bundle", "84532", "--add-wei", "1", "--reason", "top up"]],
    ["起動のつもりの呼び出し（道具の名前なし）", []],
    ["起動のつもりの呼び出し（`start` と 84532 の引数）", ["start", "--bundle", "84532", "--network", TEST_BASE_SEPOLIA_NETWORK]],
  ])("`tools/evm-facilitator-mainnet.ts` %s → 本番の拒否。journal・控えは変わらず、lock を作らず、RPC に触れず、何も出さない", async (_label, args) => {
    const s = await scene();
    try {
      const before = snapshotOf(s.dir);
      const result = await runToExit("tools/evm-facilitator-mainnet.ts", args, s.env);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(`evm-facilitator-mainnet: ${FACILITATOR_MAINNET_REFUSAL}\n`);
      expect(result.stdout).toBe("");
      expect(snapshotOf(s.dir)).toEqual(before);
      expect(Object.keys(before).sort()).toEqual(["facilitator.checkpoint", "facilitator.ndjson"]);
      expect(s.rpc.hits()).toBe(0);
    } finally {
      await s.done();
    }
  });

  test.each([
    ["mainnet の形の env（network は 84532）と testnet の env", {}],
    ["mainnet の形の env だけ（testnet の env なし）", { testnet: false }],
  ])("起動の実行ファイル `tools/evm-facilitator.ts` に %s → 本番の拒否。journal・lock を作らず、listen せず、RPC に触れない", async (_label, o: { testnet?: boolean }) => {
    const s = await scene();
    try {
      const testnetJournal = path.join(s.dir, "testnet", "journal.ndjson");
      const port = await countingServer();
      await port.close();
      const env: Record<string, string> = {
        ...s.env,
        ...(o.testnet === false
          ? {}
          : {
              EVM_FACILITATOR_KEY: `0x${"11".repeat(32)}`,
              EVM_FACILITATOR_TOKEN: "t".repeat(40),
              EVM_FACILITATOR_NETWORKS: TEST_BASE_SEPOLIA_NETWORK,
              EVM_FACILITATOR_PAYTO_ALLOWLIST: ROUTER_PAYTO,
              EVM_FACILITATOR_GAS_CAP_84532: "1000000000000000",
              EVM_FACILITATOR_RPC_84532: s.rpc.url,
              EVM_FACILITATOR_JOURNAL: testnetJournal,
              EVM_FACILITATOR_PORT: String(port.port),
            }),
      };
      const before = snapshotOf(s.dir);
      const result = await runToExit("tools/evm-facilitator.ts", [], env);
      expect(result.code).toBe(1);
      expect(result.stderr).toBe(`evm-facilitator: ${FACILITATOR_MAINNET_REFUSAL}\n`);
      expect(result.stdout).toBe("");
      expect(existsSync(path.dirname(testnetJournal))).toBe(false);
      expect(snapshotOf(s.dir)).toEqual(before);
      expect(s.rpc.hits()).toBe(0);
    } finally {
      await s.done();
    }
  });
});

describe("84532 を選んだ本物の facilitator の試験の入口も、本番の束を拒む", () => {
  // この試験の入口（fixture）は、束を選ぶために試験の env を先に読む。確かめているのは、その後の本番の拒否（鍵・journal・listen の前）だけ。
  // 本番の実行ファイルそのものの拒否は、上の子プロセスの試験が見る。
  test("`MAINNET_SHAPE_TEST_BUNDLE=84532` で本番の束を渡すと、試験の入口は本番の拒否で止まる（journal を作らない・listen しない）", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mainnet-flow-84532-prod-"));
    try {
      const journal = path.join(dir, "facilitator", "journal.ndjson");
      const result = await runToExit("tests/fixtures/mainnet-shape-real-facilitator-process.ts", [], {
        [MAINNET_SHAPE_TEST_ENV.bundle]: "84532",
        [MAINNET_SHAPE_TEST_ENV.productionBundle]: "1",
        [MAINNET_SHAPE_TEST_ENV.facilitatorPort]: "1",
        [MAINNET_FACILITATOR_ENV.journal]: journal,
        [MAINNET_FACILITATOR_ENV.checkpoint]: path.join(dir, "facilitator", "checkpoint.json"),
      });
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(FACILITATOR_MAINNET_REFUSAL);
      expect(result.stdout).not.toContain("listening");
      expect(existsSync(path.dirname(journal))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
