/**
 * mainnet の形の通し（`docs/mainnet-public-i1-design.md` §8 の「wire」、タスク P-T12）を実プロセスで確かめる。
 *
 * 実物: 起動側・公開の入口と proxy・Router の子（本物の `startRouter`・証拠の読み手）・**本物の facilitator**（`startMainnetFacilitatorForTest`。
 * 起動の確かめ・journal の印と控え・lock・送る順・receipt の結び付け・費用・drain）。束は Base mainnet の試験の束（試験の入口だけが差し込める）。
 * 合成: chain（loopback の JSON-RPC。証拠の口と送信の口）、上流（TLS の fixture）、facilitator の settle の読み取りと手元の署名の確かめ（SDK の verify の代わり）。
 * 本物の RPC・本物の鍵・資金・送信は無い。
 *
 * 確かめること:
 * - 購入 → 証拠 → 発行 → 見届け（`finalized`）。facilitator は 1 回だけ送り、journal は意図 → 送信 → 結果の順。
 * - 取り直しは同じ署名で、送り直さない。
 * - 買い手に示す待ち時間（challenge・支払いから発行・取り直し・見届け）を実プロセスで測り、`buyerWaitMs` の内であること。
 * - proxy の切断（買い手が待たずに切る）: Router は注文を進め、同じ credential の出し直しは同じ署名で、送り直さない。
 * - drain: 進行中の購入があっても止める合図の後は新しい支払いを受けず、進行中の購入が終わってから Router の子 → facilitator の順に止め `drain: complete`。
 * - 本物の facilitator の試験の入口は本番の束を拒み、試験の部品は本番の入口（`src/`・`tools/`）から届かない。
 *
 * 合成の chain は送るたびに確認の数の block をまとめて掘る。頭の時刻の許し（Router ±30 秒）のため、1 つの chain で続けて送るのは 2 回まで
 * （試験ごとに chain を立てる）。
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";

import { FACILITATOR_MAINNET_REFUSAL, MAINNET_FACILITATOR_ENV } from "../../src/shared/self-facilitator.js";
import { MAINNET_PUBLIC } from "../../tools/remote-mcp-config.js";
import { runToExit } from "../fixtures/loopback.js";
import { MAINNET_SHAPE_8453_BUNDLE_ID, MAINNET_SHAPE_TEST_ENV } from "../fixtures/mainnet-shape-host.js";
import {
  alive,
  authorizationNonceOf,
  eventsOf,
  facilitatorRowsOf,
  get,
  issued,
  launch,
  median,
  openOrder,
  orderRequestOf,
  pay,
  prepareDeployment,
  reconciledOutcomeOf,
  refundOperatorAnswers,
  signatureOf,
  sleep,
  startWorld,
  stopWorld,
  waitFor,
  type Host,
  type World,
} from "../fixtures/mainnet-shape-flow-harness.js";

vi.setConfig({ testTimeout: 240_000, hookTimeout: 120_000 });

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const world = await startWorld();
  try {
    await run(world);
  } finally {
    await stopWorld(world);
  }
}

/** loopback の address と port に TCP で繋がるか（繋がったらすぐ閉じる）。 */
function connectable(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

const facilitatorSettledFor =(host: Host, credential: string): boolean =>
  host.facilitatorJournal().some((r) => r["type"] === "settled" && String(r["key"]).endsWith(`|${authorizationNonceOf(credential)}`));

/** 測った待ち時間（試験の最後に 1 行で出す。本書に写す）。 */
const measured: Record<string, number[]> = { challengeMs: [], payToIssueMs: [], retrieveMs: [], payToFinalizedMs: [] };

describe("mainnet の形の通し（実プロセス、本物の facilitator、Base mainnet の試験の束）", () => {
  test("purchase → evidence → issue → witness: 1 回だけ送り、発行し、見届けが finalized。取り直しは同じ署名で送り直さない。待ち時間を測る", async () => {
    await withWorld(async (world) => {
      const deployment = await prepareDeployment(world, { witnessIntervalMs: 1_000 });
      const host = await launch(world, deployment);
      await waitFor(() => host.process.stderr().includes("mainnet facilitator: listening on port"), "the real facilitator to listen", 60_000);
      expect(await refundOperatorAnswers(host)).toBe(200);
      // FR-P35: 運用者の口は 127.0.0.1 だけに立つ（全ての口に立てば IPv6 の loopback `::1` でも届く）。
      expect(await connectable("::1", deployment.operatorPort)).toBe(false);
      expect(await connectable("127.0.0.1", deployment.operatorPort)).toBe(true);
      // IPv4 の全ての口（0.0.0.0）に立っても上の 2 つは通る（R-k nit 2）。この機械の loopback でない IPv4 の住所（外へは出ない、自分宛て）でも
      // 届かないことを見る。そういう住所が 1 つも無い機械では、この 1 行は確かめられない（試験は名前で残す）。
      const ownAddresses = Object.values(networkInterfaces()).flatMap((list) => list ?? []).filter((entry) => entry.family === "IPv4" && !entry.internal).map((entry) => entry.address);
      for (const address of ownAddresses) {
        // 対照: 0.0.0.0 に立てた口には、この住所で届く（届かないのが、つなぎ方の失敗でないことを見る）。
        const control = createServer((socket) => socket.destroy());
        await new Promise<void>((resolve) => control.listen(0, "0.0.0.0", resolve));
        const controlPort = (control.address() as { port: number }).port;
        const reachable = await connectable(address, controlPort);
        await new Promise<void>((resolve) => control.close(() => resolve()));
        expect(reachable, `control on ${address}`).toBe(true);
        expect(await connectable(address, deployment.operatorPort), address).toBe(false);
      }
      if (ownAddresses.length === 0) console.warn("FR-P35: no non-loopback IPv4 address on this machine; the 0.0.0.0 case was not exercised");
      const broadcastsBefore = world.chain.broadcasts();
      const paid: Array<{ readonly id: unknown; readonly at: number }> = [];
      for (let i = 0; i < 2; i += 1) {
        const order = await openOrder(host);
        measured.challengeMs!.push(order.challengeMs);
        const first = await pay(order);
        expect(issued(first.reply), first.reply.text).toBe(true);
        measured.payToIssueMs!.push(first.ms);
        const paymentId = first.reply.json["paymentId"];
        paid.push({ id: paymentId, at: performance.now() - first.ms });
        // Router の行: 束縛 → pending → 決済（自分の証拠で確かめた）→ 発行。
        const events = eventsOf(host, paymentId);
        for (const event of ["created", "source_credential_bound", "source_pending", "source_settled", "handover_issued"]) expect(events).toContain(event);
        expect(events.indexOf("source_settled")).toBeLessThan(events.indexOf("handover_issued"));
        // 取り直し: 同じ credential で同じ署名。送り直さない。
        const again = await pay(order);
        expect(signatureOf(again.reply)).toBe(signatureOf(first.reply));
        measured.retrieveMs!.push(again.ms);
      }
      // facilitator: 1 件ごとに 1 回だけ送った（合成の chain に届いた送信の数）。journal は 印 → (意図 → 送った → 結果) × 2。
      expect(world.chain.broadcasts() - broadcastsBefore).toBe(2);
      expect(facilitatorRowsOf(host)).toEqual(["gas_cap_init", "submit_intent", "submitted", "settled", "submit_intent", "submitted", "settled"]);
      // 見届け: 背景の見届けが、確定した block で 2 件とも決着する。
      const finalizedAt = new Map<unknown, number>();
      await waitFor(
        () => {
          for (const p of paid) if (!finalizedAt.has(p.id) && reconciledOutcomeOf(host, p.id) !== undefined) finalizedAt.set(p.id, performance.now() - p.at);
          return finalizedAt.size === paid.length;
        },
        "the witness to finalize every order",
        120_000,
      );
      for (const p of paid) expect(["finalized", "paid_finalized"]).toContain(reconciledOutcomeOf(host, p.id));
      measured.payToFinalizedMs!.push(...finalizedAt.values());
      expect(alive(host)).toBe(true);
      // 待ち時間は買い手に示す値（`buyerWaitMs`）の内。
      for (const value of [...measured.payToIssueMs!, ...measured.retrieveMs!, ...measured.challengeMs!]) expect(value).toBeLessThan(MAINNET_PUBLIC.buyerWaitMs);
      process.stdout.write(
        `${JSON.stringify({ event: "p-t12-measured", buyerWaitMs: MAINNET_PUBLIC.buyerWaitMs, challengeMs: median(measured.challengeMs!), payToIssueMs: median(measured.payToIssueMs!), payToIssueMaxMs: Math.round(Math.max(...measured.payToIssueMs!)), retrieveMs: median(measured.retrieveMs!), payToFinalizedMs: median(measured.payToFinalizedMs!) })}\n`,
      );
      const stopped = await host.process.stopWithin(60_000);
      expect(stopped.code, stopped.stderrAfter).toBe(0);
      expect(stopped.stderrAfter).toMatch(/drain: complete [0-9a-f]{16}/);
    });
  });

  test("proxy の切断: 買い手が支払いの途中で切っても Router は注文を進め、同じ credential の出し直しは同じ署名で、送り直さない", async () => {
    await withWorld(async (world) => {
      const deployment = await prepareDeployment(world, { witnessIntervalMs: 1_000 });
      const host = await launch(world, deployment);
      await waitFor(() => host.process.stderr().includes("mainnet facilitator: listening on port"), "the real facilitator to listen", 60_000);
      const order = await openOrder(host);
      const before = world.chain.broadcasts();
      // Router の証拠（receipt）を止めて、決済の後・発行の前で待たせる。
      world.chain.holdEvidenceReceipts = true;
      const aborter = new AbortController();
      const first = pay(order, aborter.signal).catch((error: unknown) => error);
      await waitFor(() => facilitatorSettledFor(host, order.credential), "the facilitator to settle", 60_000);
      // 買い手が切る（公開の入口の接続が切れ、proxy は Router の子への接続を閉じる）。
      aborter.abort();
      expect(await first).toBeInstanceOf(Error);
      await sleep(500);
      world.chain.holdEvidenceReceipts = false;
      // 出し直し: 同じ credential。Router は進めた注文の署名を返し、facilitator は送り直さない。
      let again = await pay(order);
      for (let i = 0; i < 40 && !issued(again.reply); i += 1) {
        await sleep(500);
        again = await pay(order);
      }
      expect(issued(again.reply), again.reply.text).toBe(true);
      const third = await pay(order);
      expect(signatureOf(third.reply)).toBe(signatureOf(again.reply));
      expect(world.chain.broadcasts() - before).toBe(1);
      expect(facilitatorRowsOf(host).filter((t) => t === "submit_intent")).toHaveLength(1);
      expect(alive(host)).toBe(true);
      const stopped = await host.process.stopWithin(60_000);
      expect(stopped.code, stopped.stderrAfter).toBe(0);
    });
  });

  test("drain: 進行中の購入があっても、止める合図の後は新しい支払いを受けず、購入が終わってから Router の子 → facilitator の順に止めて drain: complete", async () => {
    await withWorld(async (world) => {
      const deployment = await prepareDeployment(world, { witnessIntervalMs: 1_000 });
      const host = await launch(world, deployment);
      await waitFor(() => host.process.stderr().includes("mainnet facilitator: listening on port"), "the real facilitator to listen", 60_000);
      const order = await openOrder(host);
      const spare = await openOrder(host);
      world.chain.holdEvidenceReceipts = true;
      const inFlight = pay(order);
      await waitFor(() => facilitatorSettledFor(host, order.credential), "the facilitator to settle", 60_000);
      const stopping = host.process.stopWithin(120_000);
      await sleep(1_000);
      // 止める合図の後: 新しい支払いは受けない（接続できない・または断る）。
      const late = await pay(spare).catch((error: unknown) => error);
      expect(late instanceof Error || (late as { reply: { status: number } }).reply.status >= 500, JSON.stringify(late)).toBe(true);
      // 順: Router の子が進行中の購入を待つ間、facilitator はまだ止める合図を受けていない（Router の子 → facilitator の順）。
      const sigterms = (): number => readFileSync(deployment.callsFile, "utf8").split("\n").filter((line) => line.startsWith("sigterm ")).length;
      expect(sigterms()).toBe(0);
      world.chain.holdEvidenceReceipts = false;
      const done = await inFlight;
      expect(issued(done.reply), done.reply.text).toBe(true);
      const stopped = await stopping;
      // 最後の行 `drain: complete` は、Router の子が `router drain: complete`、facilitator が `facilitator drain: complete` を出して exit 0 で
      // 終わったときだけ（起動側の決まり）。
      expect(stopped.code, stopped.stderrAfter).toBe(0);
      expect(stopped.stderrAfter).toMatch(/drain: complete [0-9a-f]{16}/);
      expect(sigterms()).toBe(1);
      // 送ったのは進行中の 1 件だけ。止める合図の後の支払いは facilitator に届かない。
      expect(world.chain.broadcasts()).toBe(1);
      expect(facilitatorRowsOf(host).filter((t) => t === "submit_intent")).toHaveLength(1);
    });
  });
});

describe("D-R4: Base mainnet の domain の誤り（上流の offer の chain・contract・名前）は、受信の前に断り、決済 0 回（FR-P5）", () => {
  test.each([
    ["chain 違い（84532）", { network: "eip155:84532" }],
    ["contract 違い（別の資産）", { asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" }],
    ["名前違い（USDC／2）", { extra: { name: "USDC", version: "2" } }],
  ])("上流の offer が %s → 支払いの challenge を出さない。facilitator の送信・verify は 0 回", async (_label, change) => {
    await withWorld(async (world) => {
      world.upstream.state.accepts = [{ ...world.upstream.state.accepts[0]!, ...change } as never];
      const deployment = await prepareDeployment(world);
      const host = await launch(world, deployment);
      await waitFor(() => host.process.stderr().includes("mainnet facilitator: listening on port"), "the real facilitator to listen", 60_000);
      const { url, source } = orderRequestOf(host);
      const reply = await get(url, source);
      expect(reply.status, reply.text).not.toBe(402);
      expect(reply.status, reply.text).not.toBe(200);
      expect(reply.headers.get("payment-required")).toBeNull();
      expect(world.chain.broadcasts()).toBe(0);
      expect(readFileSync(deployment.callsFile, "utf8")).not.toContain("sdk_verify");
      expect(facilitatorRowsOf(host)).toEqual(["gas_cap_init"]);
      await host.process.stopWithin(60_000);
    });
  });
});

describe("D-R4: 受信の authorization の domain の誤り（形は正しく、ほかは全て正しい credential）は決済 0 回・発行 0 回", () => {
  test.each([
    ["別の chain（84532）に向けて署名", { chainId: 84532 }],
    ["別の contract（84532 の USDC）に向けて署名", { verifyingContract: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" }],
  ])("%s した authorization → 発行しない。chain への送信は 0 回、facilitator の journal に意図の行は無い", async (_label, sign) => {
    await withWorld(async (world) => {
      const deployment = await prepareDeployment(world);
      const host = await launch(world, deployment);
      await waitFor(() => host.process.stderr().includes("mainnet facilitator: listening on port"), "the real facilitator to listen", 60_000);
      const order = await openOrder(host, 100, sign);
      const first = await pay(order);
      expect(issued(first.reply), first.reply.text).toBe(false);
      const again = await pay(order);
      expect(issued(again.reply)).toBe(false);
      expect(world.chain.broadcasts()).toBe(0);
      expect(world.chain.included).toHaveLength(0);
      expect(facilitatorRowsOf(host)).toEqual(["gas_cap_init"]);
      const paymentId = first.reply.json["paymentId"];
      if (paymentId !== undefined) expect(eventsOf(host, paymentId)).not.toContain("handover_issued");
      await host.process.stopWithin(60_000);
    });
  });
});

describe("本物の facilitator の試験の入口は、本番から届かない", () => {
  test("試験の入口に本番の束を渡すと、env を読む前に本番の拒否で止まる（journal を作らない・listen しない）", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "mainnet-flow-prod-"));
    try {
      const journal = path.join(dir, "facilitator", "journal.ndjson");
      const result = await runToExit("tests/fixtures/mainnet-shape-real-facilitator-process.ts", [], {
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

  test("静的: `src/`・`tools/` は P-T12 の試験の部品（本物の facilitator の試験の入口・合成の chain・harness・8453 の試験の束）を参照しない", () => {
    const root = path.resolve(import.meta.dirname, "../..");
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.(ts|js|mjs|cjs|json)$/.test(name)) files.push(full);
      }
    };
    walk(path.join(root, "src"));
    walk(path.join(root, "tools"));
    expect(files.length).toBeGreaterThan(10);
    const needles = ["mainnet-shape-real-facilitator-process", "mainnet-shape-chain-server", "mainnet-shape-flow-harness", "mainnet-shape-host", MAINNET_SHAPE_8453_BUNDLE_ID, "MAINNET_SHAPE_TEST_"];
    const hits = files.flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return needles.filter((needle) => text.includes(needle)).map((needle) => `${path.relative(root, file)}: ${needle}`);
    });
    expect(hits).toEqual([]);
  });

  test("本番の facilitator の道具の入口（`resolve`・`raise-cap`）は束を渡さない: 本番の束の拒否のまま（段階 A の束を渡すのは本番の拒否を外す P-T13）", () => {
    const source = readFileSync(path.resolve(import.meta.dirname, "../../tools/evm-facilitator-mainnet.ts"), "utf8");
    // 呼び出しは入口の 1 つだけ。入口は 3 つの引数だけ（`deps` を渡さない = `PRODUCTION_DEPLOYMENT_CONSTANTS`）。
    const calls = source.split("runMainnetToolCli(").length - 1;
    expect(calls).toBe(2); // 定義と入口
    expect(source).toContain("void runMainnetToolCli(process.argv.slice(2), process.env, out).then(");
    expect(source).toContain("const constants = deps.constants ?? PRODUCTION_DEPLOYMENT_CONSTANTS;");
  });
});
