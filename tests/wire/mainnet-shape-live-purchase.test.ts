// P-T14b の b5: 購入の道具を、手元の通し（本物の子・合成の chain の前の https の口・手元の https の上流）で動かす。本物の相手には届かない。
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { LIVE_ENTRY_SCRIPT, LIVE_ENV } from "../live/env.js";
import { ledgerHeldByAnotherProcess } from "../live/ledger.js";
import { runToExit, startListening, type Listening } from "../fixtures/loopback.js";
import { waitFor } from "../fixtures/mainnet-shape-flow-harness.js";
import { SYNTHETIC_TX_COST } from "../fixtures/mainnet-shape-chain-server.js";
import { TEST_BASE_SEPOLIA_USDC } from "../fixtures/mainnet-shape-host.js";
import { LIVE_DEMO_DRIVER_ENV, LIVE_DEMO_SCRIPTS } from "../fixtures/mainnet-live-demo/shared.js";
import { SETTLING_BODY } from "../fixtures/mainnet-live-demo/settling-upstream.js";
import { DEMO_BUYER_PAYMENT, DEMO_INITIAL_FUNDED_WEI, DEMO_RECIPIENT, DEMO_UPSTREAM_AMOUNT, DEMO_UPSTREAM_PAY_TO, prepareDemoDeployment, startDemoWorld, type DemoDeployment, type DemoWorld } from "../fixtures/mainnet-live-demo/world.js";

vi.setConfig({ testTimeout: 300_000, hookTimeout: 120_000 });

let world: DemoWorld | undefined;
const hosts: Listening[] = [];
const deployments: DemoDeployment[] = [];

/** 入口が起動した子（Router・facilitator）のうち、残っているものを止める（入口を SIGKILL で落とす試験の後始末。自分が起動した pid だけ）。 */
function stopChildren(deployment: DemoDeployment): void {
  for (const line of readFileSync(deployment.pidsFile, "utf8").split("\n")) {
    const pid = Number(line.split(" ")[1]);
    if (!Number.isSafeInteger(pid) || pid <= 1) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // もう居ない。
    }
  }
}

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop().catch(() => {});
  for (const deployment of deployments.splice(0)) stopChildren(deployment);
  await world?.close();
  world = undefined;
});

const ORDER = "ab".repeat(32);
const COST = SYNTHETIC_TX_COST.toString();
const RESERVED = (200_000n * 11_600_000n + 1_000_000_000_000n).toString();
/** base fee が 5e6 の時の予約（見積もりは、試みごとに読み直す: 5e6 × 1.2 + 1e6 = 7e6、その 2 倍が値段の線）。 */
const RESERVED_AT_5 = (200_000n * 14_000_000n + 1_000_000_000_000n).toString();

type Knobs = Record<string, unknown>;
const envOf = (deployment: DemoDeployment, knobs: Knobs, init: boolean): Record<string, string> => {
  const { [LIVE_ENV.ledgerInit]: _init, ...rest } = deployment.env;
  return { ...rest, ...(init ? { [LIVE_ENV.ledgerInit]: "1" } : {}), [LIVE_DEMO_DRIVER_ENV]: JSON.stringify({ pollMs: 100, ...knobs }) };
};
async function setup(options: { readonly witnessIntervalMs?: number } = {}): Promise<{ world: DemoWorld; deployment: DemoDeployment }> {
  world = await startDemoWorld({ settling: true });
  const deployment = await prepareDemoDeployment(world, { witnessIntervalMs: options.witnessIntervalMs ?? 300 });
  deployments.push(deployment);
  return { world, deployment };
}
async function start(deployment: DemoDeployment, knobs: Knobs = {}, init = true): Promise<Listening> {
  const host = await startListening(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, knobs, init), { listenTimeoutMs: 120_000 });
  hosts.push(host);
  await waitFor(() => host.stderr().includes("mainnet facilitator: listening on port"), "the facilitator child", 60_000);
  return host;
}
/** 照らし合わせだけの起動（未決がある）: 1 行出して終わる。 */
async function reconcileRun(deployment: DemoDeployment, knobs: Knobs = {}): Promise<{ code: number | null; stderr: string; out: Record<string, any> | undefined }> {
  await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
  const run = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, knobs, false));
  let out: Record<string, any> | undefined;
  try {
    out = JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "") as Record<string, any>;
  } catch {
    out = undefined;
  }
  return { code: run.code, stderr: run.stderr, out };
}
const recordOf = (deployment: DemoDeployment, attempt: string): Record<string, any> => JSON.parse(readFileSync(path.join(path.dirname(deployment.ledgerFile), "records", `${attempt}.json`), "utf8")) as Record<string, any>;
const journalOf = (file: string): Record<string, any>[] =>
  readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, any>);
const ledgerRows = (deployment: DemoDeployment): Record<string, any>[] => journalOf(deployment.ledgerFile);
const facilitatorJournal = (deployment: DemoDeployment): Record<string, any>[] => journalOf(path.join(path.dirname(deployment.journalPath), "facilitator", "journal.ndjson"));
const rowsOf = (report: Record<string, any>): Record<string, string[]> => Object.fromEntries((report["rows"] as Record<string, string>[]).map((r) => [r["limit"]!, [r["consumed"]!, r["reserved"]!, r["unresolved"]!, r["remaining"]!]]));
const linkStates = (outcome: Record<string, any>): string[] => (outcome["links"] as { link: string; state: string }[]).map((l) => `${l.link}:${l.state}`);
const ALL_OK = ["buyer_payment:ok", "router_evidence:ok", "issuance:ok", "upstream_settlement:ok", "witness:ok", "gas:ok", "no_duplicate:ok", "accounts:ok"];
/** 出力・記録に、鍵・注文の値・完全なアドレスが無い。 */
function expectNoSecrets(text: string, deployment: DemoDeployment): void {
  for (const role of ["buyer", "router", "gas"] as const) expect(text).not.toContain(readFileSync(deployment.keyFiles[role], "utf8").trim().slice(2));
  expect(text).not.toContain(ORDER);
}

describe("(a) 成功する購入を、最初から最後まで", () => {
  test("2 つの決済・買い手への本文・買い手の領収・見届けの finalized・保存した記録を、それぞれ別に確かめる。開き直して確かめ直す", async () => {
    const { world, deployment } = await setup();
    const host = await start(deployment);
    const started = Date.now();
    const outcome = await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000);
    const tookMs = Date.now() - started;
    expect(outcome).toMatchObject({ ok: true, attempt: "a-1", status: "reconciled", purchase: "succeeded" });
    expect(linkStates(outcome)).toEqual(ALL_OK);

    const record = recordOf(deployment, "a-1");
    const text = JSON.stringify(record);
    // 1. 買い手の支払いの決済（合成の chain そのものを見る）: 買い手 → 受取先に 13000。送ったのは 1 回。
    const buyerNonce = record["evidence"]["markers"]["buyer"]["authorization"]["nonce"] as string;
    const sourceHash = world.chain.includedByNonce.get(buyerNonce);
    expect(sourceHash).toBeDefined();
    expect(record["evidence"]["sourceTx"]["v"]).toMatchObject({ hash: sourceHash, status: "success", costWei: COST, transfers: [{ value: DEMO_BUYER_PAYMENT }] });
    expect(world.chain.broadcasts()).toBe(2);
    // 2. 上流の決済（上流の側の記録と、合成の chain）: Router の署名者 → 上流の受取先に 10000。
    expect(world.settling!.settlements).toHaveLength(1);
    const settlement = world.settling!.settlements[0]!;
    expect(settlement).toMatchObject({ from: deployment.addresses.router.toLowerCase(), to: DEMO_UPSTREAM_PAY_TO, value: DEMO_UPSTREAM_AMOUNT, succeeded: true });
    expect(world.chain.includedByNonce.get(settlement.nonce)).toBe(settlement.hash);
    expect(record["delivery"]["receipt"]).toMatchObject({ success: true, transaction: settlement.hash });
    expect(record["evidence"]["router"]["v"]["authorizations"][0]["nonce"]).toBe(settlement.nonce);
    // 3. 買い手への本文: 上流が返した本文と同じ sha256。
    expect(world.settling!.delivered).toHaveLength(1);
    expect(record["delivery"]).toMatchObject({ status: 200, bodySha256: createHash("sha256").update(JSON.stringify(SETTLING_BODY)).digest("hex") });
    // 4. 買い手の領収（Router の `PAYMENT-RESPONSE`）: 取引は 1. の取引。
    expect(record["buyer"]).toMatchObject({ paidStatus: 200, receiptTx: sourceHash });
    // 5. 見届け: Router の journal に `finalized`。
    const journal = journalOf(deployment.journalPath);
    expect(journal.filter((r) => r["event"] === "source_reconciled").map((r) => [r["patch"]["outcome"], r["patch"]["inclusion"]["txRef"]])).toEqual([["finalized", sourceHash]]);
    // 6. gas: 合成の chain の残高の差 = 記録の実費。facilitator の journal の費用も同じ。
    expect((DEMO_INITIAL_FUNDED_WEI - world.chain.balanceOf(deployment.addresses.gas.toLowerCase())).toString()).toBe(COST);
    expect(facilitatorJournal(deployment).filter((r) => r["type"] === "settled").map((r) => r["gasUsedWei"])).toEqual([COST]);
    expect(record["decisions"]["gas"]).toMatchObject({ outcome: "succeeded", wei: COST });
    // 7. 数の記録: 5 つの種類が決着し、購入は照らし合わせの行で成功。上限の表。
    const rows = ledgerRows(deployment);
    expect(rows.filter((r) => r["type"] === "result").map((r) => `${r["kind"]}:${r["outcome"]}`)).toEqual(["buyer_sign:succeeded", "router_sign:succeeded", "send:succeeded", "gas:succeeded", "purchase:unknown"]);
    expect(rows.filter((r) => r["type"] === "reconcile").map((r) => `${r["kind"]}:${r["outcome"]}`)).toEqual(["purchase:succeeded"]);
    expect(rows.find((r) => r["type"] === "reserve" && r["kind"] === "gas")!["wei"]).toBe(RESERVED);
    const report = await deployment.command({ op: "report" });
    expect(rowsOf(report)).toEqual({ attempts: ["1", "0", "0", "5"], buyer_signatures: ["1", "0", "0", "5"], router_signatures: ["1", "0", "0", "5"], sends: ["1", "0", "0", "5"], gas_wei: [COST, "0", "0", (DEMO_INITIAL_FUNDED_WEI - SYNTHETIC_TX_COST).toString()], successes: ["1", "0", "0", "2"] });
    expect(report["approval"]).toMatchObject({ id: "demo-approval-1", originalApprovalId: "demo-approval-1", resumesStop: null });
    expect(readFileSync(path.join(path.dirname(deployment.ledgerFile), "records", "limits.md"), "utf8")).toContain("| gas_wei |");
    // 8. 記録に、鍵・注文の値・完全なアドレス・header の値が無い。署名の身元（nonce・有効な時間）はある。
    expectNoSecrets(text + host.stdout() + host.stderr(), deployment);
    for (const address of [deployment.addresses.buyer, deployment.addresses.router, deployment.addresses.gas, DEMO_RECIPIENT]) expect(text.toLowerCase()).not.toContain(address.toLowerCase());
    expect(record["evidence"]["markers"]["buyer"]["authorization"]).toMatchObject({ value: DEMO_BUYER_PAYMENT, validAfter: "0" });
    expect(Number(record["evidence"]["markers"]["buyer"]["authorization"]["validBefore"])).toBeGreaterThan(Date.now() / 1000);
    expect(text).not.toMatch(/eyJ[A-Za-z0-9+/=_-]{40,}/);
    // 9. 確かめ直し（同じ起動）と、入口を止めて開き直した後の確かめ直し。次の試みを始めてよい。
    expect(await deployment.command({ op: "reverify", attempt: "a-1" })).toEqual({ ok: true, verified: true, problems: [] });
    await host.stop();
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    await start(deployment, {}, false);
    expect(await deployment.command({ op: "reverify", attempt: "a-1" })).toEqual({ ok: true, verified: true, problems: [] });
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
    // 測った時間（記録の節 b5 に写す）。
    process.stdout.write(`b5 timings: ${JSON.stringify({ tookMs, timings: record["timings"] })}\n`);
  });
});

/** 進んでいる頼みを待たずに行う頼み（通しの入口の `<名前>.now.json`）。 */
let nowSeq = 0;
async function commandNow(deployment: DemoDeployment, body: Record<string, unknown>, timeoutMs = 30_000): Promise<Record<string, any>> {
  nowSeq += 1;
  const dir = path.join(deployment.dir, "commands");
  writeFileSync(path.join(dir, `n${String(nowSeq)}.now.json`), JSON.stringify(body));
  const out = path.join(dir, `n${String(nowSeq)}.nowout.json`);
  await waitFor(() => existsSync(out) && readFileSync(out, "utf8") !== "", "the out-of-band command", timeoutMs);
  return JSON.parse(readFileSync(out, "utf8")) as Record<string, any>;
}
const stopsOf = (deployment: DemoDeployment): string[] => ledgerRows(deployment).filter((r) => r["type"] === "stop").map((r) => String(r["reason"]));
const pidOf = (deployment: DemoDeployment, role: string): number => Number(readFileSync(deployment.pidsFile, "utf8").trim().split("\n").filter((line) => line.startsWith(`${role} `)).at(-1)!.split(" ")[1]);
/** 合成の chain の時刻を進め、確定した block を先頭にする（署名の期限が、確定した block で過ぎた形）。 */
function advanceChain(w: DemoWorld, seconds: number): void {
  const head = w.chain.chain.head();
  w.chain.chain.mineMany(3, (i) => ({ timestamp: BigInt(head.timestamp) + BigInt(seconds) + BigInt(i) }));
  w.chain.chain.tags.finalized = w.chain.chain.head().number;
}
/** 入口が自分で落ちる（SIGKILL）のを待ち、残った子を止める。 */
async function crashed(host: Listening, deployment: DemoDeployment): Promise<void> {
  await host.exited;
  stopChildren(deployment);
}

describe("(b) 発行の後に facilitator が起動し直っても、照らし合わせは通り、二重の行いは無い", () => {
  test("購入 → facilitator の子を落とす → 起動側が起動し直す → 見届けの後に照らし合わせ", async () => {
    // 見届けを遅らせ、購入が「発行・上流の決済まで済んだ・見届け待ち」で戻るようにする。
    const { world, deployment } = await setup({ witnessIntervalMs: 9_000 });
    const host = await start(deployment, { settleWaitMs: 0 });
    const outcome = await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000);
    expect(outcome).toMatchObject({ status: "finished", purchase: "unknown" });
    expect(linkStates(outcome)).toEqual(ALL_OK.map((l) => (l === "witness:ok" ? "witness:pending" : l)));
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: "unresolved" });
    const before = pidOf(deployment, "facilitator");
    process.kill(before, "SIGKILL");
    await waitFor(() => pidOf(deployment, "facilitator") !== before && host.stderr().split("mainnet facilitator: listening on port").length === 3, "the facilitator restart", 60_000);
    const settled = await deployment.command({ op: "settle", attempt: "a-1", waitMs: 40_000 }, 60_000);
    expect(settled).toMatchObject({ status: "reconciled", purchase: "succeeded" });
    expect(linkStates(settled)).toEqual(ALL_OK);
    // 二重が無い: 送信は 2 つ（買い手の支払い・上流の決済）、facilitator の送信の行は 1 つ、発行は 1 つ、上流の決済は 1 つ。
    expect(world.chain.broadcasts()).toBe(2);
    expect(facilitatorJournal(deployment).filter((r) => r["type"] === "submit_intent")).toHaveLength(1);
    expect(journalOf(deployment.journalPath).filter((r) => r["event"] === "handover_issued")).toHaveLength(1);
    expect(world.settling!.settlements).toHaveLength(1);
    expect(rowsOf(await deployment.command({ op: "report" }))["sends"]).toEqual(["1", "0", "0", "5"]);
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
  });
});

describe("(c) 止める条件", () => {
  test("結果が分からない注文（上流の領収が、chain に無い取引を指す）: 未決のまま。次の試みは始まらない（止める行は書かない）", async () => {
    const { world, deployment } = await setup();
    world.settling!.lie = "other_hash";
    await start(deployment, { settleWaitMs: 1_500 });
    const outcome = await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000);
    expect(outcome).toMatchObject({ status: "finished", purchase: "unknown" });
    expect(linkStates(outcome)).toContain("upstream_settlement:pending");
    expect(stopsOf(deployment)).toEqual([]);
    expect(await deployment.command({ op: "purchase", attempt: "a-2", orderId: "cd".repeat(32) })).toMatchObject({ refused: "unresolved" });
    // 成功の残りは、未決の購入を引いた数（レビュー 1 回目の後。前は 3）。
    expect(rowsOf(await deployment.command({ op: "report" }))).toMatchObject({ attempts: ["0", "0", "1", "5"], successes: ["0", "0", "1", "2"], sends: ["1", "0", "0", "5"] });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve" && r["attempt"] === "a-2")).toEqual([]);
  });

  test("照らし合わせの食い違い（上流の決済の取引が失敗）: 数の記録を止める。購入は成功にならない。次の試みは始まらない", async () => {
    const { world, deployment } = await setup();
    const settler = world.settling!.settler;
    world.taps!.evidence.rewrite = (call, result) => (call.method === "eth_getTransactionReceipt" && result !== null && String((result as { from?: string }).from).toLowerCase() === settler ? { ...(result as object), status: "0x0" } : undefined);
    await start(deployment);
    const outcome = await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000);
    expect(outcome).toMatchObject({ status: "stopped", stop: "reconciliation_mismatch_upstream_settlement", purchase: "unknown" });
    expect(stopsOf(deployment)).toEqual(["reconciliation_mismatch_upstream_settlement"]);
    expect(await deployment.command({ op: "purchase", attempt: "a-2", orderId: "cd".repeat(32) })).toMatchObject({ refused: "stopped:reconciliation_mismatch_upstream_settlement" });
    expect(recordOf(deployment, "a-1")).toMatchObject({ status: "stopped", stop: "reconciliation_mismatch_upstream_settlement" });
    const report = await deployment.command({ op: "report" });
    expect(report["stops"]).toMatchObject([{ reason: "reconciliation_mismatch_upstream_settlement" }]);
    expect(rowsOf(report)["successes"]).toEqual(["0", "0", "1", "2"]);
    // レビュー 1 回目の M2: 止める行は、この試みのどの結果の行よりも先にある。
    const kinds = ledgerRows(deployment).map((r) => String(r["type"]));
    expect(kinds.indexOf("stop")).toBeGreaterThan(-1);
    expect(kinds.indexOf("stop")).toBeLessThan(kinds.indexOf("result"));
    expect(kinds.lastIndexOf("stop")).toBe(kinds.indexOf("stop"));
  });

  test("思いがけない取引（買い手のアドレスから取引が出た）: 止める", async () => {
    const { world, deployment } = await setup();
    await start(deployment);
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
    const buyer = deployment.addresses.buyer.toLowerCase();
    world.taps!.evidence.rewrite = (call) => (call.method === "eth_getTransactionCount" && String(call.params[0]).toLowerCase() === buyer ? "0x1" : undefined);
    expect(await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER })).toMatchObject({ refused: "stopped:unexpected_transaction" });
    expect(stopsOf(deployment)).toEqual(["unexpected_transaction"]);
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toEqual([]);
    expect(world.chain.broadcasts()).toBe(0);
  });

  test("gas の署名者の nonce が、記録した送信の数と合わない: 止める", async () => {
    const { world, deployment } = await setup();
    await start(deployment);
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
    const gas = deployment.addresses.gas.toLowerCase();
    world.taps!.evidence.rewrite = (call) => (call.method === "eth_getTransactionCount" && String(call.params[0]).toLowerCase() === gas ? "0x1" : undefined);
    expect(await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER })).toMatchObject({ refused: "stopped:gas_signer_nonce_mismatch" });
    expect(stopsOf(deployment)).toEqual(["gas_signer_nonce_mismatch"]);
    expect(world.chain.broadcasts()).toBe(0);
  });

  test("facilitator の退役（残高が勘定の範囲の外）: 止める。払っていない", async () => {
    const { world, deployment } = await setup();
    await start(deployment);
    // 記録の外の入金（gas の署名者の残高が、入れた額より多い）。
    world.chain.fund(deployment.addresses.gas.toLowerCase(), DEMO_INITIAL_FUNDED_WEI + 1n);
    // facilitator は、settle の前の残高の読み取りで気づき、保留の行を書いて、送らずに断る。道具は、その行を見て止める。
    const outcome = await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000);
    expect(outcome).toMatchObject({ stop: "facilitator_retired", purchase: "unknown" });
    expect(facilitatorJournal(deployment).map((r) => r["type"])).toEqual(["gas_cap_init", "gas_cap_raise"]);
    expect(recordOf(deployment, "a-1")["decisions"]).toMatchObject({ buyer_sign: { outcome: "succeeded" }, router_sign: { outcome: "not_performed" }, send: { outcome: "not_performed" }, gas: { outcome: "not_performed" } });
    expect(stopsOf(deployment)).toEqual(["facilitator_retired"]);
    expect(world.chain.broadcasts()).toBe(0);
    expect(await deployment.command({ op: "purchase", attempt: "a-2", orderId: "cd".repeat(32) })).toMatchObject({ refused: "stopped:facilitator_retired" });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve" && r["attempt"] === "a-2")).toEqual([]);
  });

  test("配備の全体の停止（Router の journal に、解かれていない停止の行がある）: 止める。解いた行があれば止めない", async () => {
    const { world, deployment } = await setup();
    await start(deployment);
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
    // 停止の行は、この試験が journal に足す（本物の Router が停止の行を書く条件は、ここでは起こしていない。道具が行を読むことだけを見る）。
    const rows = journalOf(deployment.journalPath);
    // 最初の行は journal の頭の行（`seq` が無い）。
    const seq = Math.max(0, ...rows.map((r) => r["seq"]).filter((n): n is number => typeof n === "number")) + 1;
    const row = (n: number, event: string, patch: Record<string, unknown>): string => `${JSON.stringify({ seq: n, at: Date.now(), paymentId: "@deployment", event, patch })}\n`;
    const before = readFileSync(deployment.journalPath, "utf8");
    // 解いた停止は、止める理由にならない。
    writeFileSync(deployment.journalPath, `${before}${row(seq, "deployment_halted", { reason: "test" })}${row(seq + 1, "deployment_halt_released", { haltSeq: seq })}`);
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
    writeFileSync(deployment.journalPath, `${before}${row(seq, "deployment_halted", { reason: "test" })}`);
    expect(await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER })).toMatchObject({ refused: "stopped:deployment_halted" });
    expect(stopsOf(deployment)).toEqual(["deployment_halted"]);
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toEqual([]);
    expect(world.chain.broadcasts()).toBe(0);
  });

  // レビュー 1 回目の should-fix 4（b5 の期待の変更）: 起動側の「起動し直さない」の知らせは stderr にしか無い（構造のある口が無い）。道具は
  // stderr を読まない。facilitator の準備の口が 200 を返さない間、次を始めない（前は、stderr の 1 行を見て、数の記録を止めていた）。
  // レビュー 2 回目の should-fix 3（b5 の期待の変更）: 準備できていた facilitator が、準備できていない所を見たら、**運用者の保留**の印を残す。
  // 前は、起動のたびに準備の口を読み直すだけだった（準備が戻れば、そのまま次を始めた）。今は、準備が戻っても、運用者が保留を解く
  // ファイル（その保留の id を名指す）を置くまで、次を始めない。入口を起動し直しても同じ。
  test("facilitator の起動の恒久の拒否: 運用者の保留の印を残し、次の購入を始めない。入口を起動し直しても、準備が戻っても同じ。保留を解くファイル（id の名指し）で進む。stderr の知らせは読まない", async () => {
    const { world, deployment } = await setup();
    const host = await start(deployment);
    const records = path.join(path.dirname(deployment.ledgerFile), "records");
    const checkpoint = path.join(path.dirname(deployment.journalPath), "facilitator", "journal.checkpoint.json");
    // 準備できている所を、道具が 1 回見る。
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
    expect(existsSync(path.join(records, "operator-hold.json"))).toBe(false);
    // facilitator の journal の控えを壊してから子を落とす: 起動し直しは、恒久の理由（控えが journal と合わない）で拒まれる。
    const good = readFileSync(checkpoint);
    writeFileSync(checkpoint, "{}");
    process.kill(pidOf(deployment, "facilitator"), "SIGKILL");
    await waitFor(() => host.stderr().includes("mainnet facilitator: not restarting ("), "the supervisor to give up", 60_000);
    expect(await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER })).toMatchObject({ refused: "operator_hold:facilitator_not_ready" });
    expect(stopsOf(deployment)).toEqual([]);
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toEqual([]);
    expect(world.chain.broadcasts()).toBe(0);
    const hold = JSON.parse(readFileSync(path.join(records, "operator-hold.json"), "utf8")) as Record<string, any>;
    expect(hold).toMatchObject({ v: 1, reason: "facilitator_not_ready", id: expect.stringMatching(/^[0-9a-f]{16}$/) });
    // 入口を起動し直す: facilitator は、同じ理由でまた立たない。道具は、また始めない（保留の印は同じ id のまま）。
    await host.stop();
    stopChildren(deployment);
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    const again = await startListening(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, {}, false), { listenTimeoutMs: 120_000 });
    hosts.push(again);
    await waitFor(() => again.stderr().includes("mainnet facilitator: not restarting ("), "the supervisor to give up again", 60_000);
    expect(await deployment.command({ op: "purchase", attempt: "a-2", orderId: "cd".repeat(32) })).toMatchObject({ refused: "operator_hold:facilitator_not_ready" });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toEqual([]);
    expect(world.chain.broadcasts()).toBe(0);
    expect(JSON.parse(readFileSync(path.join(records, "operator-hold.json"), "utf8"))).toEqual(hold);
    // 控えを戻して、入口を起動し直す: facilitator は立ち、準備の口は 200 を返す。**それでも、保留は残る**。
    await again.stop();
    stopChildren(deployment);
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    writeFileSync(checkpoint, good);
    await start(deployment, {}, false);
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: "operator_hold:facilitator_not_ready" });
    expect(await deployment.command({ op: "purchase", attempt: "a-3", orderId: "ef".repeat(32) })).toMatchObject({ refused: "operator_hold:facilitator_not_ready" });
    // 保留を解くファイル: 別の id・形の違うファイルでは解けない。その保留の id を名指した時だけ。
    const clear = path.join(records, "operator-hold-clear.json");
    writeFileSync(clear, JSON.stringify({ v: 1, clears: "0".repeat(16) }));
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: "operator_hold:facilitator_not_ready" });
    writeFileSync(clear, "{");
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: "operator_hold:facilitator_not_ready" });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toEqual([]);
    writeFileSync(clear, JSON.stringify({ v: 1, clears: hold["id"] }));
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
    expect(world.chain.broadcasts()).toBe(0);
  });

  test("払ったが credential が出なかった（facilitator が receipt を結びつけられず、Router が発行しない）: 購入は失敗と記録し、止める", async () => {
    const { world, deployment } = await setup();
    await start(deployment, { settleWaitMs: 3_000 });
    // 起動の後で、送信の口の base fee を、receipt の実効の値段と合わない値にする（核は、合わない receipt を結びつけない）。
    world.sendFront.baseFeePerGas = 5_000_000n;
    const outcome = await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 90_000);
    expect(outcome).toMatchObject({ stop: "paid_without_credential", purchase: "failed" });
    expect(stopsOf(deployment)).toEqual(["paid_without_credential"]);
    const record = recordOf(deployment, "a-1");
    expect(record["decisions"]).toMatchObject({ buyer_sign: { outcome: "succeeded" }, router_sign: { outcome: "not_performed" }, send: { outcome: "succeeded" }, gas: { outcome: "unknown" }, purchase: { outcome: "failed" } });
    // 買い手の支払いは chain に載った。上流には何も出していない。gas は、facilitator の記録に費用が無いので未決のまま。
    expect(world.chain.broadcasts()).toBe(1);
    expect(world.settling!.settlements).toEqual([]);
    expect(rowsOf(await deployment.command({ op: "report" }))).toMatchObject({ attempts: ["1", "0", "0", "5"], successes: ["0", "0", "0", "3"], router_signatures: ["0", "0", "0", "6"], gas_wei: ["0", "0", RESERVED_AT_5, (DEMO_INITIAL_FUNDED_WEI - BigInt(RESERVED_AT_5)).toString()] });
  });
});

describe("(d) 落ちる所", () => {
  test("買い手の印を置いた直後（署名の前）に落ちる: 次の起動は照らし合わせだけ。署名は高々 1 回。期限が確定した block で過ぎるまで未決、過ぎれば「失敗」で決着", async () => {
    const { world, deployment } = await setup();
    const host = await start(deployment, { crashAt: "marked" });
    void deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000).catch(() => {});
    await crashed(host, deployment);
    expect(readdirSync(deployment.permitDir)).toEqual(["buyer_sign.a-1.used"]);
    expect(world.chain.broadcasts()).toBe(0);
    // レビュー 1 回目の M5: 署名が使われたかの読み取り（`authorizationState`）は、確定した block の hash を名指す（高さや `latest` でない）。
    const stateReads: unknown[] = [];
    world.taps!.evidence.rewrite = (call) => {
      if (call.method === "eth_call" && String((call.params[0] as { data?: string } | undefined)?.data).startsWith("0xe94a0102")) stateReads.push(call.params[1]);
      return undefined;
    };
    // 1 回目の照らし合わせ: Router の署名・送信・gas は「行われなかった」（印を取り消せた）。買い手の署名と購入は未決のまま。
    const first = await reconcileRun(deployment);
    expect(stateReads.length).toBeGreaterThan(0);
    for (const read of stateReads) expect(read).toEqual({ blockHash: expect.stringMatching(/^0x[0-9a-f]{64}$/), requireCanonical: true });
    expect(first.out).toMatchObject({ event: "reconciled", unresolved: 2, outcomes: [{ attempt: "a-1", purchase: "unknown", stop: null }] });
    expect(rowsOf(first.out!)).toEqual({ attempts: ["0", "0", "1", "5"], buyer_signatures: ["0", "0", "1", "5"], router_signatures: ["0", "0", "0", "6"], sends: ["0", "0", "0", "6"], gas_wei: ["0", "0", "0", DEMO_INITIAL_FUNDED_WEI.toString()], successes: ["0", "0", "1", "2"] });
    expect(readdirSync(deployment.permitDir).sort()).toEqual(["buyer_sign.a-1.used", "router_sign.a-1.used", "send.a-1.used"]);
    expect(readFileSync(path.join(deployment.permitDir, "send.a-1.used"), "utf8")).toBe("revoked\n");
    // 2 回目も同じ（未決のまま。子は立たない）。
    const pids = readFileSync(deployment.pidsFile, "utf8");
    expect((await reconcileRun(deployment)).out).toMatchObject({ unresolved: 2 });
    expect(readFileSync(deployment.pidsFile, "utf8")).toBe(pids);
    // 署名の期限が、確定した block で過ぎた: 買い手の署名は「失敗」（数は 1 のまま）、購入は「失敗」。
    advanceChain(world, 700);
    const last = await reconcileRun(deployment);
    expect(last.out).toMatchObject({ unresolved: 0, outcomes: [{ attempt: "a-1", status: "failed", purchase: "failed", stop: null }] });
    expect(rowsOf(last.out!)).toMatchObject({ attempts: ["1", "0", "0", "5"], buyer_signatures: ["1", "0", "0", "5"], successes: ["0", "0", "0", "3"] });
    expect(world.chain.broadcasts()).toBe(0);
    // 未決が無くなったので、次の起動は、ふつうの起動（照らし合わせだけの起動でなく、子を立てに行く）。この試験は合成の chain の時刻を
    // 先へ進めたので、facilitator の子は「先頭の block が今の時刻と合わない」で立たない（そこまで進むことを見る）。
    const normal = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, {}, false));
    expect(normal.stdout).not.toContain("reconciled");
    expect(normal.stderr).toContain("mainnet facilitator: could not start (preflight_head_stale)");
  });

  test.each([
    ["結果の行を 2 つ書いた所（finish の途中）", 2, ["buyer_sign:succeeded", "router_sign:succeeded"], ["send:succeeded", "gas:succeeded", "purchase:succeeded"]],
    ["gas の行と購入の行の間", 4, ["buyer_sign:succeeded", "router_sign:succeeded", "send:succeeded", "gas:succeeded"], ["purchase:succeeded"]],
  ])("%s で落ちる: 残りの結果は、次の起動（照らし合わせだけ）が証拠から書く。数は 1 件ぶん。二重に書かない", async (_name, results, written, reconciled) => {
    const { world, deployment } = await setup({ witnessIntervalMs: 60_000 });
    const host = await start(deployment, { crashAfterResults: results });
    void deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000).catch(() => {});
    await crashed(host, deployment);
    expect(ledgerRows(deployment).filter((r) => r["type"] === "result").map((r) => `${r["kind"]}:${r["outcome"]}`)).toEqual(written);
    // 照らし合わせの途中（4 つの行いを書いた後・購入の前）でも落とす。
    const interrupted = await reconcileRun(deployment, { crashAt: "actions_reconciled" });
    expect(interrupted.out).toBeUndefined();
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reconcile").map((r) => `${r["kind"]}:${r["outcome"]}`)).toEqual(reconciled.slice(0, -1));
    // もう 1 度: 購入だけが残っている。見届けの行は無い（Router は動いていない）ので、道具が自分で確定を確かめた「見届け待ち」の成功。
    const done = await reconcileRun(deployment);
    expect(done.out).toMatchObject({ unresolved: 0, outcomes: [{ attempt: "a-1", status: "awaiting_witness", purchase: "succeeded", stop: null }] });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reconcile").map((r) => `${r["kind"]}:${r["outcome"]}`)).toEqual(reconciled);
    expect(rowsOf(done.out!)).toEqual({ attempts: ["1", "0", "0", "5"], buyer_signatures: ["1", "0", "0", "5"], router_signatures: ["1", "0", "0", "5"], sends: ["1", "0", "0", "5"], gas_wei: [COST, "0", "0", (DEMO_INITIAL_FUNDED_WEI - SYNTHETIC_TX_COST).toString()], successes: ["1", "0", "0", "2"] });
    expect(world.chain.broadcasts()).toBe(2);
    // 次のふつうの起動: 見届けの行が出るまで、次の試みは始まらない。出たら、記録は「照らし合わせ済み」。
    const { [LIVE_ENV.ledgerInit]: _init, ...env } = deployment.env;
    void env;
    deployment.env["MAINNET_LIVE_DEMO_WITNESS_INTERVAL_MS"] = "300";
    await start(deployment, {}, false);
    await waitFor(async () => (await deployment.command({ op: "hold" }))["hold"] === null, "the witness row", 60_000);
    expect(recordOf(deployment, "a-1")["status"]).toBe("reconciled");
    expect(await deployment.command({ op: "reverify", attempt: "a-1" })).toEqual({ ok: true, verified: true, problems: [] });
    expect(world.chain.broadcasts()).toBe(2);
  });

  test("払う要求の答えを記録する前に落ちる（買い手は credential を使えていない）: 照らし合わせは、成功にせず、止める", async () => {
    const { world, deployment } = await setup({ witnessIntervalMs: 60_000 });
    const host = await start(deployment, { crashAt: "signed" });
    void deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000).catch(() => {});
    await crashed(host, deployment);
    // 署名の直後に落ちた: 払う要求は出ていない。署名は 1 回（印がある）。chain には何も載っていない。
    expect(world.chain.broadcasts()).toBe(0);
    const first = await reconcileRun(deployment);
    expect(first.out).toMatchObject({ unresolved: 2, outcomes: [{ purchase: "unknown" }] });
  });
});

describe("(e) gas の実費が予約を越えて止まった記録を、新しい承認で再開する", () => {
  test("越えた行で止まる。同じ承認の起動は拒まれる。新しい承認は、未決の購入を照らし合わせられ、それまでの数が残る", async () => {
    const { world, deployment } = await setup({ witnessIntervalMs: 60_000 });
    // 本物の核は、自分の予約（数の記録の予約より小さい）を越える費用の receipt を結びつけない（その場合は「払ったが credential が出ない」に
    // なる: (c) の試験）。数の記録の予約を越える実費は、通しの入口の試験の口で、`finish` に渡す実費に足して作る（3 つの証拠が同じ額を
    // 示した形）。見るのは、その後: 記録が止まること・再開の承認・未決の購入の照らし合わせ・数が残ること。
    const extra = 4_000_000_000_000n;
    const host = await start(deployment, { settleWaitMs: 0, inflateGasWei: extra.toString() });
    const outcome = await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 90_000);
    const cost = (SYNTHETIC_TX_COST + extra).toString();
    expect(outcome).toMatchObject({ status: "stopped", stop: "gas_actual_over_reserved", purchase: "unknown" });
    const rows = ledgerRows(deployment);
    const stopRow = rows.find((r) => r["kind"] === "gas" && r["wei"] === cost)!;
    expect(stopRow).toBeDefined();
    expect(BigInt(cost)).toBeGreaterThan(BigInt(RESERVED));
    await host.stop();
    stopChildren(deployment);
    // 同じ承認の起動は、拒まれる（止めてある）。
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    const refused = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, {}, false));
    expect([refused.code, refused.stderr.trim()]).toEqual([2, "live entry refused: ledger/ledger_stopped"]);
    // 新しい承認（止めた行を名指す）: 未決の購入があるので、照らし合わせだけの起動。購入を証拠から決着させる。
    deployment.writeApproval({ id: "demo-approval-2", resumesStop: stopRow["hash"] });
    const resumed = await reconcileRun(deployment);
    expect(resumed.out).toMatchObject({ unresolved: 0, outcomes: [{ attempt: "a-1", status: "awaiting_witness", purchase: "succeeded" }] });
    // それまでの数は残る（gas は、越えた実費）。
    expect(rowsOf(resumed.out!)).toEqual({ attempts: ["1", "0", "0", "5"], buyer_signatures: ["1", "0", "0", "5"], router_signatures: ["1", "0", "0", "5"], sends: ["1", "0", "0", "5"], gas_wei: [cost, "0", "0", (DEMO_INITIAL_FUNDED_WEI - BigInt(cost)).toString()], successes: ["1", "0", "0", "2"] });
    const limits = JSON.parse(readFileSync(path.join(path.dirname(deployment.ledgerFile), "records", "limits.json"), "utf8")) as Record<string, any>;
    expect(limits["approval"]).toEqual({ id: "demo-approval-2", scopeSha256: limits["approval"]["scopeSha256"], originalApprovalId: "demo-approval-1", resumesStop: stopRow["hash"] });
    // レビュー 2 回目の後: 止めた行ごとに、立ち直りの分類を書く（再開済み）。実施は終わっていない。
    expect(limits["stops"]).toEqual([{ reason: "gas_actual_over_reserved (resumed by demo-approval-2)", hash: stopRow["hash"], recovery: "resumed" }]);
    expect(limits["retired"]).toBe(false);
    // 記録の承認の id は、購入の予約を書いた時の承認（再開の承認ではない）。
    expect(recordOf(deployment, "a-1")["approvalId"]).toBe("demo-approval-1");
    expect(ledgerRows(deployment).filter((r) => r["type"] === "resume").map((r) => [r["approvalId"], r["stopHash"]])).toEqual([["demo-approval-2", stopRow["hash"]]]);
    // 元の承認に戻すと、また拒まれる。
    deployment.writeApproval();
    const again = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, {}, false));
    expect(again.code).toBe(2);
    expect(world.chain.broadcasts()).toBe(2);
  });
});

describe("(f) 試みの完了の関門: 前の試みの仕事が終わるまで、次の購入を通さない", () => {
  test("上流が答えない間（終わっていない仕事）: 次の購入は拒まれる。取り消すと、要求を切ってから終える。届かなかった上流は、食い違いとして止める", async () => {
    const { world, deployment } = await setup();
    world.settling!.hangPaid = true;
    await start(deployment, { attemptTimeoutMs: 60_000 });
    const first = deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 90_000);
    await waitFor(() => existsSync(path.join(path.dirname(deployment.ledgerFile), "records", "a-1.json")) && recordOf(deployment, "a-1")["buyer"]?.["paidStatus"] === 200, "the paid response", 30_000);
    // 進んでいる間: 次の購入は、数の記録に触れる前に拒まれる。
    expect(await commandNow(deployment, { op: "purchase", attempt: "a-2", orderId: "cd".repeat(32) })).toMatchObject({ refused: "busy" });
    expect(ledgerRows(deployment).filter((r) => r["attempt"] === "a-2")).toEqual([]);
    expect(ledgerRows(deployment).filter((r) => r["type"] === "result")).toEqual([]);
    await commandNow(deployment, { op: "cancel" });
    const outcome = await first;
    expect(outcome).toMatchObject({ status: "stopped", stop: "reconciliation_mismatch_upstream_settlement", purchase: "unknown" });
    expect(recordOf(deployment, "a-1")).toMatchObject({ delivery: { status: 0 }, finish: { barrier: "settled" } });
    expect(world.settling!.settlements).toEqual([]);
    expect(await deployment.command({ op: "purchase", attempt: "a-3", orderId: "ef".repeat(32) })).toMatchObject({ refused: "stopped:reconciliation_mismatch_upstream_settlement" });
  });

  test("始める前の検査の間（まだ予約も無い）でも、次の購入は拒まれる: 2 つ目は、数の記録にも chain にも触れない。1 つ目は成功する", async () => {
    const { world, deployment } = await setup();
    // 1 つ目を、予約の前（見積もりを読んだ所）で 3 秒待たせる。この間、数の記録には予約が無く、門も閉じている。
    await start(deployment, { pauseAt: "prepared", pauseMs: 3_000 });
    const first = deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000);
    await waitFor(() => existsSync(path.join(path.dirname(deployment.ledgerFile), "records", "a-1.json")), "the first purchase to prepare", 30_000);
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toEqual([]);
    expect(await commandNow(deployment, { op: "purchase", attempt: "a-2", orderId: "cd".repeat(32) })).toEqual({ ok: true, attempt: "a-2", refused: "busy" });
    expect(await first).toMatchObject({ attempt: "a-1", status: "reconciled", purchase: "succeeded" });
    expect(ledgerRows(deployment).filter((r) => r["attempt"] === "a-2")).toEqual([]);
    expect(existsSync(path.join(path.dirname(deployment.ledgerFile), "records", "a-2.json"))).toBe(false);
    expect(world.chain.broadcasts()).toBe(2);
  });

  test("時間切れ: 決めた時間で要求を切ってから終える（切るまでは、次の購入を通さない）", async () => {
    const { world, deployment } = await setup();
    world.settling!.hangPaid = true;
    await start(deployment, { attemptTimeoutMs: 2_500 });
    const started = Date.now();
    const first = deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 90_000);
    await waitFor(() => existsSync(path.join(path.dirname(deployment.ledgerFile), "records", "a-1.json")) && recordOf(deployment, "a-1")["status"] === "begun", "the attempt to begin", 30_000);
    expect(await commandNow(deployment, { op: "purchase", attempt: "a-2", orderId: "cd".repeat(32) })).toMatchObject({ refused: "busy" });
    const outcome = await first;
    expect(Date.now() - started).toBeGreaterThanOrEqual(2_400);
    // 道具の時間切れで切れた（transport の締め切り 20 秒を待っていない）。
    expect(Date.now() - started).toBeLessThan(12_000);
    expect(outcome).toMatchObject({ status: "stopped", stop: "reconciliation_mismatch_upstream_settlement" });
    expect(recordOf(deployment, "a-1")["delivery"]).toMatchObject({ status: 0 });
  });

  test("払う要求の途中で取り消す（署名の直後）: 署名は 1 回のまま。結果は証拠で決まり、払っていないと言えるまで未決", async () => {
    const { world, deployment } = await setup();
    await start(deployment, { cancelAt: "signed", settleWaitMs: 500 });
    const outcome = await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000);
    expect(outcome).toMatchObject({ status: "finished", purchase: "unknown" });
    const record = recordOf(deployment, "a-1");
    expect(record["decisions"]).toMatchObject({ buyer_sign: { outcome: "unknown" }, router_sign: { outcome: "not_performed" }, send: { outcome: "not_performed" }, gas: { outcome: "not_performed" } });
    expect(readFileSync(path.join(deployment.permitDir, "buyer_sign.a-1.used"), "utf8")).toContain("authorization");
    expect(world.chain.broadcasts()).toBe(0);
    expect(await deployment.command({ op: "purchase", attempt: "a-2", orderId: "cd".repeat(32) })).toMatchObject({ refused: "unresolved" });
    // 期限が確定した block で過ぎれば、払っていないと言える: 失敗で決着し、次を始められる形になる（数は 1 件ぶん残る）。
    advanceChain(world, 700);
    expect(await deployment.command({ op: "settle", attempt: "a-1" })).toMatchObject({ status: "failed", purchase: "failed" });
    expect(rowsOf(await deployment.command({ op: "report" }))).toMatchObject({ attempts: ["1", "0", "0", "5"], buyer_signatures: ["1", "0", "0", "5"], sends: ["0", "0", "0", "6"], successes: ["0", "0", "0", "3"] });
  });
});

describe("b3 の chain の読み取りの部品（`tools/evm-facilitator-mainnet-chain-io.ts`）をそのまま渡した本物の核が、送信まで届く", () => {
  test("gas の見積もりは、送信用の口に 1 回（gas の署名者から token へ、`transferWithAuthorization`）。核は、その値で送る", async () => {
    const { world, deployment } = await setup();
    const estimates: Record<string, unknown>[] = [];
    world.taps!.send.answer = (call) => (call.method === "eth_estimateGas" ? (estimates.push({ params: call.params }), "0x13880") : undefined);
    await start(deployment);
    expect(await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000)).toMatchObject({ status: "reconciled", purchase: "succeeded" });
    expect(estimates).toHaveLength(1);
    const params = estimates[0]!["params"] as [Record<string, string>];
    expect(params).toHaveLength(1);
    expect(Object.keys(params[0]).sort()).toEqual(["data", "from", "to"]);
    expect(params[0]).toMatchObject({ from: deployment.addresses.gas.toLowerCase(), to: TEST_BASE_SEPOLIA_USDC.toLowerCase() });
    expect(params[0]["data"]!.startsWith("0xe3ee160e")).toBe(true);
    // 証拠用の口には出していない。核は送った（送信の行が 1 つ・chain に載った）。
    expect(world.taps!.evidence.methods).not.toContain("eth_estimateGas");
    const intents = facilitatorJournal(deployment).filter((r) => r["type"] === "submit_intent");
    expect(intents).toHaveLength(1);
    expect(BigInt(intents[0]!["gasLimit"] as string)).toBeGreaterThanOrEqual(80_000n);
    expect(world.chain.broadcasts()).toBe(2);
  });

  test.each([
    ["node が error で答える（revert）", undefined],
    ["0 の見積もり", "0x0"],
    ["形の違う答え", "80000"],
  ])("見積もりが読めない（%s）: 核は送らない。買い手は払っていない（署名は期限まで未決、Router の署名・送信・gas は「行われなかった」）", async (_label, answer) => {
    const { world, deployment } = await setup();
    let asked = 0;
    if (answer === undefined) world.taps!.send.estimateGas = undefined;
    else world.taps!.send.answer = (call) => (call.method === "eth_estimateGas" ? ((asked += 1), answer) : undefined);
    await start(deployment, { settleWaitMs: 500 });
    const outcome = await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000);
    expect(outcome).toMatchObject({ purchase: "unknown" });
    expect(recordOf(deployment, "a-1")["decisions"]).toMatchObject({ router_sign: { outcome: "not_performed" }, send: { outcome: "not_performed" }, gas: { outcome: "not_performed" } });
    // 再送していない（見積もりの要求は 1 回）。送信の行は無く、chain には何も載っていない。
    expect(answer === undefined ? world.taps!.send.methods.filter((m) => m === "eth_estimateGas").length : asked).toBe(1);
    expect(facilitatorJournal(deployment).filter((r) => r["type"] === "submit_intent")).toEqual([]);
    expect(world.chain.broadcasts()).toBe(0);
  });
});

describe("門での offer の食い違い（上流が、範囲と違う額・受取先を求める）", () => {
  test.each([
    ["額が違う", { amount: "20000" }, { refused: "offer_amount" }],
    ["受取先が違う", { payTo: "0x00000000000000000000000000000000000bad01" }, {}],
  ])("%s: 買い手は署名しない。数の記録の買い手の署名は「行われなかった」。購入は失敗で決着し、何も送られない", async (_label, patch, expectedBuyer) => {
    const { world, deployment } = await setup();
    await start(deployment);
    world.settling!.state.accepts = [{ ...(world.settling!.state.accepts[0] as object), ...patch }] as never;
    const outcome = await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000);
    expect(outcome).toMatchObject({ status: "failed", purchase: "failed" });
    const record = recordOf(deployment, "a-1");
    // 額が違う: Router の 402 の額が範囲と違い、買い手の道具が署名の前に拒む。受取先が違う: Router が、決めた受取先でない上流を
    // offer を出す前に断る（402 でない答え）ので、買い手には署名するものが無い。
    expect(record["buyer"]).toEqual(expectedBuyer);
    expect(record["buyer"]["paidStatus"]).toBeUndefined();
    expect(record["decisions"]).toMatchObject({ buyer_sign: { outcome: "not_performed" }, router_sign: { outcome: "not_performed" }, send: { outcome: "not_performed" }, gas: { outcome: "not_performed" }, purchase: { outcome: "failed" } });
    // 買い手の印は「取り消し」（署名していない）。数の記録: 試みは 1 つ使い、署名・送信・gas は使っていない。
    expect(readFileSync(path.join(deployment.permitDir, "buyer_sign.a-1.used"), "utf8")).toBe("revoked\n");
    const results = ledgerRows(deployment).filter((r) => r["type"] === "result" || r["type"] === "reconcile").map((r) => `${r["kind"]}:${r["outcome"]}`);
    expect(results).toContain("buyer_sign:not_performed");
    expect(rowsOf(await deployment.command({ op: "report" }))).toMatchObject({ attempts: ["1", "0", "0", "5"], buyer_signatures: ["0", "0", "0", "6"], router_signatures: ["0", "0", "0", "6"], sends: ["0", "0", "0", "6"], successes: ["0", "0", "0", "3"] });
    expect(world.chain.broadcasts()).toBe(0);
    expect(world.settling!.settlements).toEqual([]);
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
  });
});

describe("本物の入口が呼ぶ進め方（`driver-run.ts`）を、通しで動かす", () => {
  test("購入の数 1: 1 件買い、結果の 1 行と上限の表を出して待つ。次の起動（未決なし・数 0）は、買わずに表だけ", async () => {
    const { world, deployment } = await setup();
    const env = { ...envOf(deployment, { runner: true }, true), [LIVE_ENV.purchases]: "1" };
    const host = await startListening(LIVE_DEMO_SCRIPTS.driver, [], env, { listenTimeoutMs: 120_000 });
    hosts.push(host);
    await waitFor(() => host.stdout().includes('"event":"idle"'), "the runner to finish its purchases", 120_000);
    const lines = host.stdout().split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as Record<string, any>);
    // レビュー 1 回目の後: 最初に、数の記録の全ての試みを記録と合わせた結果の 1 行（`startup`）を出す。
    expect(lines.map((l) => l["event"])).toEqual(["startup", "listening", "purchase", "idle"]);
    expect(lines[0]).toEqual({ event: "startup", hold: null });
    expect(lines[2]).toMatchObject({ status: "reconciled", purchase: "succeeded", refused: null, stop: null, links: ALL_OK, ledgerRefused: [] });
    expect(lines[3]).toEqual({ event: "idle", hold: null });
    expect(host.stdout()).toContain("| successes | 3 | 1 | 0 | 0 | 2 |");
    expect(world.chain.broadcasts()).toBe(2);
    expectNoSecrets(host.stdout() + host.stderr(), deployment);
    expect(host.stdout()).not.toContain(ORDER);
    await host.stop();
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    // 数を頼まない起動: 買わない。
    const again = await startListening(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, { runner: true }, false), { listenTimeoutMs: 120_000 });
    hosts.push(again);
    await waitFor(() => again.stdout().includes('"event":"idle"'), "the runner to idle", 120_000);
    expect(again.stdout()).not.toContain('"event":"purchase"');
    // 起動の時に、前の成功した購入を開き直して確かめ直した（合っている）。
    expect(again.stdout()).toContain('{"event":"startup","hold":null}');
    expect(world.chain.broadcasts()).toBe(2);
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve" && r["kind"] === "purchase")).toHaveLength(1);
    await again.stop();
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    // 保存した記録を書き換えてから起動: 確かめ直しが通らず、数の記録を止める。購入を頼んでいても、買わない。
    const file = path.join(path.dirname(deployment.ledgerFile), "records", readdirSync(path.join(path.dirname(deployment.ledgerFile), "records")).find((name) => name.startsWith("p-"))!);
    const record = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
    record["evidence"]["sourceTx"]["v"]["hash"] = `0x${"77".repeat(32)}`;
    writeFileSync(file, JSON.stringify(record));
    const third = await startListening(LIVE_DEMO_SCRIPTS.driver, [], { ...envOf(deployment, { runner: true }, false), [LIVE_ENV.purchases]: "1" }, { listenTimeoutMs: 120_000 });
    hosts.push(third);
    await waitFor(() => third.stdout().includes('"event":"idle"'), "the runner to idle", 120_000);
    expect(third.stdout()).toContain('{"event":"startup","hold":"stopped:purchase_reverify_failed"}');
    expect(third.stdout()).not.toContain('"event":"purchase"');
    expect(stopsOf(deployment)).toEqual(["purchase_reverify_failed"]);
    expect(world.chain.broadcasts()).toBe(2);
  });
});

/** 成功した購入を 1 件行い、入口を止める（数の記録の鍵が放されるまで待つ）。 */
async function purchasedAndStopped(): Promise<{ world: DemoWorld; deployment: DemoDeployment }> {
  const made = await setup();
  const host = await start(made.deployment);
  expect(await made.deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000)).toMatchObject({ status: "reconciled", purchase: "succeeded" });
  await host.stop();
  stopChildren(made.deployment);
  await waitFor(() => !ledgerHeldByAnotherProcess(made.deployment.ledgerFile), "the ledger lock to be released", 15_000);
  return made;
}
const recordFile = (deployment: DemoDeployment, attempt: string): string => path.join(path.dirname(deployment.ledgerFile), "records", `${attempt}.json`);
/** ディレクトリの全てのファイルの中身（名前 → 中身）。 */
const snapshotOf = (dir: string): Record<string, string> => Object.fromEntries(readdirSync(dir).sort().map((name) => [name, readFileSync(path.join(dir, name), "utf8")]));

describe("(h) レビュー 1 回目の後: 止める行の順・数の記録からの数え上げ・記録の値・確かめるだけの起動", () => {
  // M2: 落ちる所（止める行の後・結果の行の前）と（結果の行の後・記録の前）。どちらも、次の起動は止まっている。
  test.each([
    ["止める行を書いた後・結果の行を書く前", "before_finish", 0],
    ["結果の行を書いた後・記録を書く前", "rows_recorded", 4],
  ])("M2 %s に落ちる: 数の記録には止める行がある。次の起動は拒まれる（新しい試みは始まらない）", async (_name, crashAt, resultRows) => {
    const { world, deployment } = await setup();
    const settler = world.settling!.settler;
    world.taps!.evidence.rewrite = (call, result) => (call.method === "eth_getTransactionReceipt" && result !== null && String((result as { from?: string }).from).toLowerCase() === settler ? { ...(result as object), status: "0x0" } : undefined);
    const host = await start(deployment, { crashAt });
    void deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000).catch(() => {});
    await crashed(host, deployment);
    const rows = ledgerRows(deployment);
    const kinds = rows.map((r) => String(r["type"]));
    expect(stopsOf(deployment)).toEqual(["reconciliation_mismatch_upstream_settlement"]);
    expect(rows.filter((r) => r["type"] === "result").length).toBeGreaterThanOrEqual(resultRows);
    if (resultRows === 0) expect(kinds).not.toContain("result");
    else expect(kinds.indexOf("stop")).toBeLessThan(kinds.indexOf("result"));
    // 記録のファイルは、まだ「止めた」と書かれていない（書く前に落ちた）。
    expect(recordOf(deployment, "a-1")["stop"]).toBeUndefined();
    // 次の起動（同じ承認）: 止めてあるので、拒まれる。子は立たず、何も送られない。
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    const pids = readFileSync(deployment.pidsFile, "utf8");
    const broadcasts = world.chain.broadcasts();
    const refused = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, {}, false));
    expect([refused.code, refused.stderr.trim()]).toEqual([2, "live entry refused: ledger/ledger_stopped"]);
    expect(readFileSync(deployment.pidsFile, "utf8")).toBe(pids);
    expect(world.chain.broadcasts()).toBe(broadcasts);
    expect(ledgerRows(deployment)).toEqual(rows);
  });

  test("M2 照らし合わせだけの起動で、止める行を書いた後・結果の行を書く前に落ちる: 止める行はあり、購入は未決のまま。次の起動は拒まれる", async () => {
    const { world, deployment } = await setup({ witnessIntervalMs: 60_000 });
    // 払う要求の答えを受けた直後（上流に示す前）に落とす: 払ったが、credential を使えていない。
    const host = await start(deployment, { crashAt: "paid" });
    void deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000).catch(() => {});
    await crashed(host, deployment);
    expect(world.chain.broadcasts()).toBe(1);
    expect(stopsOf(deployment)).toEqual([]);
    const interrupted = await reconcileRun(deployment, { crashAt: "stop_recorded" });
    expect(interrupted.out).toBeUndefined();
    expect(stopsOf(deployment)).toEqual(["paid_without_delivery"]);
    const rows = ledgerRows(deployment);
    expect(rows.filter((r) => r["type"] === "reconcile")).toEqual([]);
    expect(rows.filter((r) => r["type"] === "result")).toEqual([]);
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    const refused = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, {}, false));
    expect([refused.code, refused.stderr.trim()]).toEqual([2, "live entry refused: ledger/ledger_stopped"]);
    // レビュー 2 回目の必須 3（b5 の期待の変更）: 前は、新しい承認（止めた行を名指す）で再開し、購入を「失敗」で決着させて、また止めていた。
    // 今は、この理由（払ったのに使えていない）で止めた記録は、**実施を終える**: 止めた行を名指す新しい承認でも、開かない。何も書かない。
    const stopRow = rows.find((r) => r["type"] === "stop")!;
    deployment.writeApproval({ id: "demo-approval-2", resumesStop: stopRow["hash"] });
    const ledgerBytes = readFileSync(deployment.ledgerFile);
    const retired = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, {}, false));
    expect([retired.code, retired.stderr.trim()]).toEqual([2, "live entry refused: ledger/ledger_retired"]);
    expect(readFileSync(deployment.ledgerFile).equals(ledgerBytes)).toBe(true);
    // 必須 1: 確かめるだけの起動は、止めてある・未決のある記録も読む。再開の行を書かない（止めた行を名指す新しい承認でも）。照らし合わせに入らない
    // （結果の行・印の取り消し・記録の書き換えが無い）。止めた理由・終えたこと・未決の数を知らせる。
    const records = path.join(path.dirname(deployment.ledgerFile), "records");
    const before = { permits: snapshotOf(deployment.permitDir), records: snapshotOf(records), pids: readFileSync(deployment.pidsFile, "utf8") };
    for (const approval of [{ id: "demo-approval-2", resumesStop: stopRow["hash"] as string }, undefined]) {
      deployment.writeApproval(approval);
      const run = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], { ...envOf(deployment, {}, false), [LIVE_ENV.verifyOnly]: "1" });
      expect(run.code).toBe(0);
      const line = JSON.parse(run.stdout.split("\n").find((l) => l.startsWith('{"event":"verify_only"'))!) as Record<string, any>;
      expect(line).toMatchObject({ event: "verify_only", clean: false, stopped: "paid_without_delivery", retired: true, unresolved: 5, results: [{ attempt: "a-1", ledger: "unresolved" }] });
      expect(run.stdout).toContain("retired: no resume is possible with this ledger");
      expect(readFileSync(deployment.ledgerFile).equals(ledgerBytes)).toBe(true);
      expect({ permits: snapshotOf(deployment.permitDir), records: snapshotOf(records), pids: readFileSync(deployment.pidsFile, "utf8") }).toEqual(before);
    }
    expect(ledgerRows(deployment).some((r) => r["type"] === "resume")).toBe(false);
    expect(world.chain.broadcasts()).toBe(1);
    expect(world.settling!.settlements).toEqual([]);
  });

  // M3: 数の記録にある試みの記録のファイルが、無い・壊れている・数の記録と合わない・書き換えられている。
  test.each([
    ["無い", "purchase_record_missing", (file: string) => rmSync(file)],
    ["壊れている（JSON でない）", "purchase_record_malformed", (file: string) => writeFileSync(file, "{")],
    ["形が違う（欄が足りない）", "purchase_record_malformed", (file: string) => writeFileSync(file, JSON.stringify({ v: 1, attempt: "a-1" }))],
    // レビュー 2 回目の should-fix 2（b5 の期待の変更）: 前は、状態を「失敗」に書き換えていた。その形（状態は失敗・決めた結果は成功）は、今は
    // 形の検査（状態と中身の組み合わせ）が先に見つける（次の件）。ここは、形は合うが数の記録と合わない状態（始めた後）にする。
    ["数の記録（成功）と合わない状態（始めた後）", "purchase_record_inconsistent", (file: string) => writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, "utf8")) as object), status: "begun" }))],
    ["状態（失敗）と、決めた結果（成功）が合わない", "purchase_record_malformed", (file: string) => writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, "utf8")) as object), status: "failed" }))],
    ["別の承認の記録", "purchase_record_inconsistent", (file: string) => writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, "utf8")) as object), approvalId: "another-approval" }))],
    [
      "保存した証拠が書き換えられている",
      "purchase_reverify_failed",
      (file: string) => {
        const record = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
        record["evidence"]["upstreamTx"]["v"]["hash"] = `0x${"77".repeat(32)}`;
        writeFileSync(file, JSON.stringify(record));
      },
    ],
  ])("M3 成功した購入の記録が %s: 起動の後、数の記録を止める（%s）。新しい試みは始まらない。次の起動は拒まれる", async (_name, reason, damage) => {
    const { world, deployment } = await purchasedAndStopped();
    damage(recordFile(deployment, "a-1"));
    const host = await start(deployment, {}, false);
    expect(await deployment.command({ op: "startup" }, 60_000)).toEqual({ ok: true, hold: `stopped:${reason}` });
    expect(stopsOf(deployment)).toEqual([reason]);
    expect(await deployment.command({ op: "purchase", attempt: "a-2", orderId: "cd".repeat(32) })).toMatchObject({ refused: `stopped:${reason}` });
    expect(ledgerRows(deployment).filter((r) => r["attempt"] === "a-2")).toEqual([]);
    expect(world.chain.broadcasts()).toBe(2);
    await host.stop();
    stopChildren(deployment);
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    const refused = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, {}, false));
    expect([refused.code, refused.stderr.trim()]).toEqual([2, "live entry refused: ledger/ledger_stopped"]);
  });

  test("M3 結果の行は書いたが、記録のファイルが古いまま（行の後・記録の前に落ちた形）: 起動の後、証拠から書き直す。止めない", async () => {
    const { world, deployment } = await purchasedAndStopped();
    const file = recordFile(deployment, "a-1");
    const { links: _links, decisions: _decisions, ...stale } = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
    writeFileSync(file, JSON.stringify({ ...stale, status: "finished" }));
    await start(deployment, {}, false);
    expect(await deployment.command({ op: "startup" }, 60_000)).toEqual({ ok: true, hold: null });
    expect(recordOf(deployment, "a-1")).toMatchObject({ status: "reconciled", decisions: { purchase: { outcome: "succeeded" } } });
    expect(stopsOf(deployment)).toEqual([]);
    // 数の記録に、行は足されていない（購入は 1 件のまま）。
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reconcile" && r["kind"] === "purchase")).toHaveLength(1);
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
    expect(world.chain.broadcasts()).toBe(2);
  });

  // M4・M6: 記録のアドレスは「短い形 + 完全なアドレスの sha256」。Router の注文の id と、買い手が受けた id が同じ。
  test("M4 記録: アドレスは短い形と sha256。買い手の支払いの id は Router の注文の id。credential の sha256 は「発行からの写し」と明記", async () => {
    const { deployment } = await purchasedAndStopped();
    const record = recordOf(deployment, "a-1");
    const sha = (address: string): string => createHash("sha256").update(address.toLowerCase()).digest("hex");
    expect(record["buyer"]["receiptPayer"]).toEqual({ short: expect.stringMatching(/^0x[0-9a-f]{4}…[0-9a-f]{4}$/), sha256: sha(deployment.addresses.buyer) });
    expect(record["delivery"]["receipt"]["payer"]["sha256"]).toBe(sha(deployment.addresses.router));
    expect(record["evidence"]["sourceTx"]["v"]["sender"]["sha256"]).toBe(sha(deployment.addresses.gas));
    expect(record["buyer"]).toMatchObject({ receiptSuccess: true, receiptNetwork: "eip155:84532" });
    expect(record["buyer"]["paymentId"]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(record["evidence"]["router"]["v"]["paymentId"]).toBe(record["buyer"]["paymentId"]);
    expect(record["evidence"]["router"]["v"]["bindings"]).toBe(1);
    expect(record["delivery"]["presentedNote"]).toContain("not_proof_of_presentation");
    // 2 つの取引は、確定した block の hash で確かめてある。
    expect(record["evidence"]["sourceTx"]["v"]["finalizedBy"]).toMatch(/^0x[0-9a-f]{64}$/);
    expect(record["evidence"]["upstreamTx"]["v"]["finalizedBy"]).toMatch(/^0x[0-9a-f]{64}$/);
  });

  test("M6 上流の領収が、どの欄にも長い秘密らしい文字列を返す: 記録と出力に、その文字列は無い（決まった符号だけ）。成功にならない", async () => {
    const { world, deployment } = await setup();
    const secret = `sk_live_${"A1b2C3d4".repeat(12)}`;
    world.settling!.lie = "echo";
    world.settling!.echo = secret;
    const host = await start(deployment, { settleWaitMs: 1_500 });
    const outcome = await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000);
    expect(outcome["purchase"]).not.toBe("succeeded");
    const record = recordOf(deployment, "a-1");
    expect(record["delivery"]["receiptProblem"]).toMatch(/^receipt_[a-z_]+_invalid$/);
    expect(record["delivery"]["receipt"]).toBeUndefined();
    const everything = JSON.stringify(snapshotOf(path.join(path.dirname(deployment.ledgerFile), "records"))) + readFileSync(deployment.ledgerFile, "utf8") + JSON.stringify(outcome) + host.stdout() + host.stderr();
    expect(everything).not.toContain("sk_live_");
    expect(everything).not.toContain("A1b2C3d4");
  });

  test("gas: receipt に `l1Fee` が無い時は「読めない」（0 にしない）。確かめ直しは通らない", async () => {
    const { world, deployment } = await setup();
    await start(deployment);
    expect(await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000)).toMatchObject({ status: "reconciled", purchase: "succeeded" });
    expect(await deployment.command({ op: "reverify", attempt: "a-1" })).toEqual({ ok: true, verified: true, problems: [] });
    world.taps!.evidence.rewrite = (call, result) => {
      if (call.method !== "eth_getTransactionReceipt" || result === null) return undefined;
      const { l1Fee: _l1Fee, ...rest } = result as Record<string, unknown>;
      return rest;
    };
    const again = await deployment.command({ op: "reverify", attempt: "a-1" });
    expect(again["verified"]).toBe(false);
    expect((again["problems"] as string[]).some((p) => p.endsWith(":unreadable"))).toBe(true);
    expect(stopsOf(deployment)).toEqual([]);
  });

  test("数の記録が、照らし合わせの行を拒んだ: 拒まれた種類を知らせる。購入は決着させない", async () => {
    const { deployment } = await setup();
    const host = await start(deployment, { crashAt: "marked" });
    void deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000).catch(() => {});
    await crashed(host, deployment);
    const run = await reconcileRun(deployment, { refuseLedgerKind: "send" });
    expect(run.out).toMatchObject({ outcomes: [{ attempt: "a-1", purchase: "unknown", ledgerRefused: ["send"] }] });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reconcile").map((r) => String(r["kind"]))).not.toContain("send");
    expect(recordOf(deployment, "a-1")["ledgerRefused"]).toEqual(["send"]);
    // 拒まれなければ、次の起動で書ける。
    const next = await reconcileRun(deployment);
    expect(next.out!["outcomes"][0]["ledgerRefused"]).toBeUndefined();
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reconcile").map((r) => `${r["kind"]}:${r["outcome"]}`)).toContain("send:not_performed");
    expect(recordOf(deployment, "a-1")["ledgerRefused"]).toBeUndefined();
  });

  // レビュー 2 回目の必須 1（b5 の期待の変更）: 前は、数の記録に「開いた」行（`open`）が 1 つ足された。今は、読むだけの口で開くので、
  // 数の記録も 1 byte も変わらない。
  test("**確かめるだけの起動**（成功の上限に達した後）: 3 件の成功を開き直して確かめる。数の記録・印・記録のファイルは 1 byte も変わらず、子も立たず、何も送らない", async () => {
    /** 見るもの全部。数の記録は、ファイルの中身そのもの。 */
    const stateOf = (): Record<string, unknown> => ({ ledger: readFileSync(deployment.ledgerFile, "utf8"), permits: snapshotOf(deployment.permitDir), records: snapshotOf(records), mtimes: [deployment.permitDir, records].flatMap((dir) => readdirSync(dir).sort().map((name) => `${name}:${String(statSync(path.join(dir, name)).mtimeMs)}`)), pids: readFileSync(deployment.pidsFile, "utf8"), journal: readFileSync(deployment.journalPath, "utf8"), facilitator: facilitatorJournal(deployment), broadcasts: world.chain.broadcasts(), send: world.taps!.send.methods.length, upstream: world.settling!.seen.connections, settlements: world.settling!.settlements.length });
    const { world, deployment } = await setup();
    const host = await start(deployment);
    for (const [attempt, order] of [["a-1", ORDER], ["a-2", "cd".repeat(32)], ["a-3", "ef".repeat(32)]] as const) {
      // 合成の chain は、取引 1 つごとに 21 block（21 秒ぶん）進む: 1 件の購入で、頭の時刻は今より先になる。頭が今より後ろに戻るまで待つ
      // （待たないと、Router と facilitator の「頭の時刻が今と合う」検査が、次の購入を通さない。合成の chain の都合で、道具の待ちではない）。
      await waitFor(() => BigInt(world.chain.chain.head().timestamp) <= BigInt(Math.floor(Date.now() / 1000)) - 15n, "the synthetic head to fall behind the clock", 120_000);
      const made = await deployment.command({ op: "purchase", attempt, orderId: order }, 90_000);
      // 見届けの行が、購入の待ち時間の内に出なかった時は、出るまで照らし合わせ直す。
      const outcome = made["status"] === "reconciled" ? made : await deployment.command({ op: "settle", attempt, waitMs: 60_000 }, 90_000);
      expect(((outcome["links"] ?? []) as { link: string; state: string; code: string }[]).filter((l) => l.state !== "ok").map((l) => `${l.link}:${l.code}`)).toEqual([]);
      expect(outcome).toMatchObject({ status: "reconciled", purchase: "succeeded" });
    }
    expect(rowsOf(await deployment.command({ op: "report" }))["successes"]).toEqual(["3", "0", "0", "0"]);
    expect(await deployment.command({ op: "purchase", attempt: "a-4", orderId: "12".repeat(32) })).toMatchObject({ refused: "limit_reached" });
    await host.stop();
    stopChildren(deployment);
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    // ふつうの起動は、上限で拒まれる。
    const refused = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, {}, false));
    expect([refused.code, refused.stderr.trim()]).toEqual([2, "live entry refused: ledger/limit_reached"]);
    const records = path.join(path.dirname(deployment.ledgerFile), "records");
    const before = stateOf();
    const rowsBefore = ledgerRows(deployment).length;
    // 確かめるだけの起動。鍵のファイルを消しておいても通る（鍵を読まない）。
    const keys = Object.fromEntries((["buyer", "router", "gas"] as const).map((role) => [role, readFileSync(deployment.keyFiles[role], "utf8")]));
    for (const role of ["buyer", "router", "gas"] as const) rmSync(deployment.keyFiles[role]);
    const run = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], { ...envOf(deployment, {}, false), [LIVE_ENV.verifyOnly]: "1" });
    for (const role of ["buyer", "router", "gas"] as const) writeFileSync(deployment.keyFiles[role], keys[role]!, { mode: 0o600 });
    expect(run.code).toBe(0);
    const line = JSON.parse(run.stdout.split("\n").find((l) => l.startsWith('{"event":"verify_only"'))!) as Record<string, any>;
    expect(line).toMatchObject({ event: "verify_only", ok: true, clean: true, stopped: null, retired: false, unresolved: 0, operatorHold: null, counts: { successes: 3 } });
    expect(line["results"]).toEqual(["a-1", "a-2", "a-3"].map((attempt) => ({ attempt, ledger: "succeeded", ok: true, witness: "router_witness_row", problems: [] })));
    expect(run.stdout).toContain("| successes | 3 | 3 | 0 | 0 | 0 |");
    expect(stateOf()).toEqual(before);
    // 数の記録に、行は 1 つも足されていない（起動の行も無い）。
    expect(ledgerRows(deployment).slice(rowsBefore)).toEqual([]);
    expectNoSecrets(run.stdout + run.stderr, deployment);
    // 記録が書き換えられていれば、通らない（知らせるだけ。止める行は書かない: 何も書かない起動）。
    const file = recordFile(deployment, "a-2");
    const record = JSON.parse(readFileSync(file, "utf8")) as Record<string, any>;
    record["evidence"]["sourceTx"]["v"]["hash"] = `0x${"77".repeat(32)}`;
    writeFileSync(file, JSON.stringify(record));
    const bad = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], { ...envOf(deployment, {}, false), [LIVE_ENV.verifyOnly]: "1" });
    const badLine = JSON.parse(bad.stdout.split("\n").find((l) => l.startsWith('{"event":"verify_only"'))!) as Record<string, any>;
    expect([badLine["ok"], badLine["clean"]]).toEqual([false, false]);
    expect((badLine["results"] as { attempt: string; ok: boolean }[]).map((r) => [r.attempt, r.ok])).toEqual([["a-1", true], ["a-2", false], ["a-3", true]]);
    expect(readFileSync(deployment.ledgerFile, "utf8")).toBe(before["ledger"]);
    // レビュー 2 回目の should-fix 2: 形の違う記録（成功でない購入のものでも）は、確かめるだけの起動でも通らない。ここでは、a-3 の注文の sha256 を壊す。
    const third = recordFile(deployment, "a-3");
    writeFileSync(third, JSON.stringify({ ...(JSON.parse(readFileSync(third, "utf8")) as object), orderDigest: "not-a-digest" }));
    const malformed = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], { ...envOf(deployment, {}, false), [LIVE_ENV.verifyOnly]: "1" });
    const malformedLine = JSON.parse(malformed.stdout.split("\n").find((l) => l.startsWith('{"event":"verify_only"'))!) as Record<string, any>;
    expect((malformedLine["results"] as { attempt: string; ok: boolean; problems: string[] }[]).filter((r) => r.attempt !== "a-2").map((r) => [r.attempt, r.ok, r.problems])).toEqual([["a-1", true, []], ["a-3", false, ["record_malformed"]]]);
    expect(readFileSync(deployment.ledgerFile, "utf8")).toBe(before["ledger"]);
    // should-fix 1・2: 数の記録との突き合わせ（その試みの承認）も、確かめるだけの起動が見る。a-1 の承認の id を、別の id にする。
    const first = recordFile(deployment, "a-1");
    writeFileSync(first, JSON.stringify({ ...(JSON.parse(readFileSync(first, "utf8")) as object), approvalId: "demo-approval-9" }));
    const other = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], { ...envOf(deployment, {}, false), [LIVE_ENV.verifyOnly]: "1" });
    const otherLine = JSON.parse(other.stdout.split("\n").find((l) => l.startsWith('{"event":"verify_only"'))!) as Record<string, any>;
    const firstResult = (otherLine["results"] as { attempt: string; ok: boolean; problems: string[] }[]).find((r) => r.attempt === "a-1")!;
    expect([firstResult.ok, firstResult.problems.includes("approval")]).toEqual([false, true]);
    expect(readFileSync(deployment.ledgerFile, "utf8")).toBe(before["ledger"]);
  });

  test("確かめるだけの起動は、数の記録を新しく作る頼みと一緒には受けない（`config/verify_with_init`）。何も作らない", async () => {
    const { world, deployment } = await setup();
    const run = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], { ...envOf(deployment, {}, true), [LIVE_ENV.verifyOnly]: "1" });
    expect([run.code, run.stdout, run.stderr.trim()]).toEqual([2, "", "live entry refused: config/verify_with_init"]);
    expect(existsSync(deployment.ledgerFile)).toBe(false);
    expect(readFileSync(deployment.pidsFile, "utf8")).toBe("");
    expect(world.chain.broadcasts()).toBe(0);
  });
});

describe("(i) レビュー 2 回目の後: 始める前に拒まれた試み・止める行が書けない時・準備の口の読み直し・確かめるだけの起動（未決）", () => {
  // 必須 2: gas の予約が上限に収まらず、`begin` が前の 4 つの予約を「行われなかった」で戻した試み。
  test("必須 2 gas の予約が数の記録に拒まれた試み: 予約は全て「行われなかった」・許しの行は無い・記録は `refused_before_admission`。起動し直しても止めない。次の購入は進む", async () => {
    const { world, deployment } = await setup();
    const host = await start(deployment, { overReserveGas: true });
    expect(await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER })).toMatchObject({ refused: "attempt/limit_reached" });
    const own = ledgerRows(deployment).filter((r) => r["attempt"] === "a-1").map((r) => `${r["type"]}:${r["kind"]}${r["outcome"] === undefined ? "" : `=${r["outcome"]}`}`);
    expect(own).toEqual(["reserve:purchase", "reserve:buyer_sign", "reserve:router_sign", "reserve:send", "result:send=not_performed", "result:router_sign=not_performed", "result:buyer_sign=not_performed", "result:purchase=not_performed"]);
    expect(recordOf(deployment, "a-1")).toMatchObject({ status: "refused_before_admission", refused: "attempt/limit_reached" });
    expect(world.chain.broadcasts()).toBe(0);
    // 同じ起動の中: 数え上げは止めない。上限の表では、何も使っていない。
    expect(await deployment.command({ op: "startup" }, 60_000)).toEqual({ ok: true, hold: null });
    expect(rowsOf(await deployment.command({ op: "report" }))).toMatchObject({ attempts: ["0", "0", "0", "6"], buyer_signatures: ["0", "0", "0", "6"], successes: ["0", "0", "0", "3"] });
    await host.stop();
    stopChildren(deployment);
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    // 予約を戻した後・記録を書き直す前に落ちた形（記録は「準備中」のまま・拒まれた理由も無い）にしてから、起動し直す。
    const { refused: _refused, ...stale } = recordOf(deployment, "a-1");
    writeFileSync(recordFile(deployment, "a-1"), JSON.stringify({ ...stale, status: "preparing" }));
    await start(deployment, {}, false);
    expect(await deployment.command({ op: "startup" }, 60_000)).toEqual({ ok: true, hold: null });
    expect(stopsOf(deployment)).toEqual([]);
    // 数の記録の証拠から、記録を書き直してある。
    expect(recordOf(deployment, "a-1")).toMatchObject({ status: "refused_before_admission", refused: "rolled_back_before_admission" });
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
    expect(await deployment.command({ op: "purchase", attempt: "a-2", orderId: "cd".repeat(32) }, 90_000)).toMatchObject({ status: "reconciled", purchase: "succeeded" });
    expect(stopsOf(deployment)).toEqual([]);
  });

  test("必須 2 予約が戻してあっても、記録が合わない（成功と書いてある）なら、止める", async () => {
    const { deployment } = await setup();
    const host = await start(deployment, { overReserveGas: true });
    expect(await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER })).toMatchObject({ refused: "attempt/limit_reached" });
    await host.stop();
    stopChildren(deployment);
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    writeFileSync(recordFile(deployment, "a-1"), JSON.stringify({ ...recordOf(deployment, "a-1"), status: "begun" }));
    await start(deployment, {}, false);
    expect(await deployment.command({ op: "startup" }, 60_000)).toEqual({ ok: true, hold: "stopped:purchase_record_inconsistent" });
  });

  // should-fix 5: 止める行が書けない時は、結果の行を 1 つも書かない。
  test("should-fix 5 止める理由があるのに、止める行が書けない: 結果の行を 1 つも書かない（全て未決のまま）。この起動は次を始めない。次の起動は照らし合わせだけで、止める行を先に書く", async () => {
    const { world, deployment } = await setup();
    const settler = world.settling!.settler;
    world.taps!.evidence.rewrite = (call, result) => (call.method === "eth_getTransactionReceipt" && result !== null && String((result as { from?: string }).from).toLowerCase() === settler ? { ...(result as object), status: "0x0" } : undefined);
    const host = await start(deployment, { refuseStop: true, settleWaitMs: 0 });
    const outcome = await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000);
    expect(outcome).toMatchObject({ purchase: "unknown" });
    expect(outcome["stop"]).toBeUndefined();
    const rows = ledgerRows(deployment);
    expect(rows.filter((r) => r["type"] === "result" || r["type"] === "reconcile" || r["type"] === "stop")).toEqual([]);
    expect(recordOf(deployment, "a-1")["finish"]).toEqual({ barrier: "settled", recorded: { withheld: "stop_not_recorded" } });
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: "stop_not_recorded:reconciliation_mismatch_upstream_settlement" });
    expect(await deployment.command({ op: "purchase", attempt: "a-2", orderId: "cd".repeat(32) })).toMatchObject({ refused: "stop_not_recorded:reconciliation_mismatch_upstream_settlement" });
    expect(ledgerRows(deployment)).toEqual(rows);
    await host.stop();
    stopChildren(deployment);
    // 次の起動: 未決があるので、照らし合わせだけ。止める行を先に書き、それから結果の行。
    const next = await reconcileRun(deployment);
    expect(next.out).toMatchObject({ outcomes: [{ attempt: "a-1", stop: "reconciliation_mismatch_upstream_settlement" }] });
    const kinds = ledgerRows(deployment).map((r) => String(r["type"]));
    expect(kinds.indexOf("stop")).toBeGreaterThan(-1);
    expect(kinds.indexOf("stop")).toBeLessThan(kinds.indexOf("reconcile"));
    expect(recordOf(deployment, "a-1")).toMatchObject({ status: "stopped", recovery: "retires_exercise" });
  });

  // should-fix 3: 準備の口は、始める直前と、始めた直後（買い手の要求の前）に読む。
  test("should-fix 3 始める直前に facilitator が準備できていない: 予約を 1 つも書かずに拒み、運用者の保留の印を残す", async () => {
    const { world, deployment } = await setup();
    await start(deployment, { notReadyAtStage: "prepared" });
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
    expect(await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER })).toMatchObject({ refused: "operator_hold:facilitator_not_ready" });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toEqual([]);
    expect(recordOf(deployment, "a-1")).toMatchObject({ status: "refused_before_admission", refused: "operator_hold:facilitator_not_ready" });
    expect(world.chain.broadcasts()).toBe(0);
    expect(existsSync(path.join(path.dirname(deployment.ledgerFile), "records", "operator-hold.json"))).toBe(true);
  });

  test("should-fix 3 始めた直後（買い手の要求の前）に facilitator が準備できていない: 買い手の要求を出さず、全てを取り消して終える（使われていないと言える）。運用者の保留", async () => {
    const { world, deployment } = await setup();
    await start(deployment, { notReadyAtStage: "begun", settleWaitMs: 0 });
    const outcome = await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000);
    expect(outcome).toMatchObject({ status: "failed", purchase: "failed" });
    expect(outcome["stop"]).toBeUndefined();
    const results = ledgerRows(deployment).filter((r) => r["type"] === "result").map((r) => `${r["kind"]}=${r["outcome"]}`);
    expect(results).toEqual(["buyer_sign=not_performed", "router_sign=not_performed", "send=not_performed", "gas=not_performed", "purchase=failed"]);
    // 買い手の要求は出ていない（署名もしていない）: 買い手の印も、2 つの許しも「取り消し」。chain に何も無い。
    const record = recordOf(deployment, "a-1");
    expect(record).toMatchObject({ refused: "facilitator_not_ready_after_begin", evidence: { markers: { buyer: { state: "revoked" }, routerSign: "revoked", send: "revoked" } } });
    expect(record["buyer"]).toBeUndefined();
    expect(world.chain.broadcasts()).toBe(0);
    expect(world.taps!.send.methods.filter((m) => m === "eth_sendRawTransaction")).toEqual([]);
    expect(stopsOf(deployment)).toEqual([]);
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: "operator_hold:facilitator_not_ready" });
    expect(await deployment.command({ op: "purchase", attempt: "a-2", orderId: "cd".repeat(32) })).toMatchObject({ refused: "operator_hold:facilitator_not_ready" });
  });

  // 必須 1: 未決のある記録での、確かめるだけの起動。
  test("必須 1 未決の予約がある時の、確かめるだけの起動: 照らし合わせに入らない。数の記録・印・記録のファイルは 1 byte も変わらない。その後の照らし合わせだけの起動は、前と同じに決着させる", async () => {
    const { world, deployment } = await setup();
    const host = await start(deployment, { crashAt: "marked" });
    void deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000).catch(() => {});
    await crashed(host, deployment);
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    const records = path.join(path.dirname(deployment.ledgerFile), "records");
    const stateOf = (): Record<string, unknown> => ({ ledger: readFileSync(deployment.ledgerFile, "utf8"), permits: snapshotOf(deployment.permitDir), records: snapshotOf(records), pids: readFileSync(deployment.pidsFile, "utf8"), broadcasts: world.chain.broadcasts() });
    const before = stateOf();
    const run = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], { ...envOf(deployment, {}, false), [LIVE_ENV.verifyOnly]: "1" });
    expect(run.code).toBe(0);
    const line = JSON.parse(run.stdout.split("\n").find((l) => l.startsWith('{"event":"verify_only"'))!) as Record<string, any>;
    expect(line).toMatchObject({ event: "verify_only", clean: false, stopped: null, retired: false, unresolved: 5, results: [{ attempt: "a-1", ledger: "unresolved" }] });
    expect(run.stdout).not.toContain("reconcile_only");
    expect(stateOf()).toEqual(before);
    // 確かめるだけの起動は、使われていない許しの印を取り消していない（照らし合わせだけの起動が、後で取り消す）。
    expect(Object.values(before["permits"] as Record<string, string>).filter((text) => text === "revoked\n")).toEqual([]);
    const next = await reconcileRun(deployment);
    expect(next.out).toMatchObject({ outcomes: [{ attempt: "a-1" }] });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reconcile").map((r) => `${r["kind"]}:${r["outcome"]}`)).toContain("send:not_performed");
  });
});

describe("(j) レビュー 3 回目の後: 数え上げが拒んだ後の照らし合わせ・止める行が書けなかった後・実施を終える理由の優先・保留の印が書けない時", () => {
  const recordsOf = (deployment: DemoDeployment): string => path.join(path.dirname(deployment.ledgerFile), "records");
  const rowKinds = (rows: Record<string, any>[]): string[] => rows.map((r) => String(r["type"]));

  // M2: 起動の数え上げが拒んだ記録を、照らし合わせない。
  test("M2 未決の試みの記録が、形は合うが別の承認を名乗る: 照らし合わせだけの起動は、数え上げで止め、**照らし合わせに入らない**（結果・照らし合わせの行が無い・印を取り消さない・記録を書き換えない）", async () => {
    const { world, deployment } = await setup();
    const host = await start(deployment, { crashAt: "marked" });
    void deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000).catch(() => {});
    await crashed(host, deployment);
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    const file = recordFile(deployment, "a-1");
    writeFileSync(file, JSON.stringify({ ...recordOf(deployment, "a-1"), approvalId: "demo-approval-9" }));
    const before = { rows: ledgerRows(deployment).length, permits: snapshotOf(deployment.permitDir), record: readFileSync(file, "utf8"), broadcasts: world.chain.broadcasts() };
    const run = await reconcileRun(deployment);
    expect(run.out).toMatchObject({ outcomes: [], unresolved: 5 });
    // 数の記録に足されたのは、起動の行と、数え上げの止める行だけ。
    const added = ledgerRows(deployment).slice(before.rows);
    expect(added.map((r) => [r["type"], r["reason"] ?? null])).toEqual([["open", null], ["stop", "purchase_record_inconsistent"]]);
    expect({ permits: snapshotOf(deployment.permitDir), record: readFileSync(file, "utf8"), broadcasts: world.chain.broadcasts() }).toEqual({ permits: before.permits, record: before.record, broadcasts: before.broadcasts });
  });

  test("M2 本物の入口が呼ぶ進め方（`driver-run.ts`）でも同じ: 数え上げが止めた後は、照らし合わせを呼ばない（`skipped: startup_rejected`）。もう 1 度起動すると、入口が数の記録を開かない（終えた数の記録は、照らし合わせに入らない）", async () => {
    const { deployment } = await setup();
    const host = await start(deployment, { crashAt: "marked" });
    void deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000).catch(() => {});
    await crashed(host, deployment);
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    const file = recordFile(deployment, "a-1");
    writeFileSync(file, JSON.stringify({ ...recordOf(deployment, "a-1"), approvalId: "demo-approval-9" }));
    const before = { rows: ledgerRows(deployment).length, permits: snapshotOf(deployment.permitDir), record: readFileSync(file, "utf8") };
    const lineOf = (stdout: string): Record<string, any> => JSON.parse(stdout.split("\n").find((l) => l.startsWith('{"event":"reconcile_only"'))!) as Record<string, any>;
    const run = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, { runner: true }, false));
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('{"event":"startup","hold":"stopped:purchase_record_inconsistent"}');
    expect(lineOf(run.stdout)).toEqual({ event: "reconcile_only", skipped: "startup_rejected", outcomes: [], unresolved: 5 });
    expect(ledgerRows(deployment).slice(before.rows).map((r) => [r["type"], r["reason"] ?? null])).toEqual([["open", null], ["stop", "purchase_record_inconsistent"]]);
    expect({ permits: snapshotOf(deployment.permitDir), record: readFileSync(file, "utf8") }).toEqual({ permits: before.permits, record: before.record });
    // 終えた数の記録を、もう 1 度起動する: 入口が、数の記録を開かない（何も書かない）。くり返しの照らし合わせには、入れない。
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    const bytes = readFileSync(deployment.ledgerFile);
    const again = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, { runner: true }, false));
    expect([again.code, again.stderr.trim(), again.stdout]).toEqual([2, "live entry refused: ledger/ledger_stopped", ""]);
    expect(readFileSync(deployment.ledgerFile).equals(bytes)).toBe(true);
    expect({ permits: snapshotOf(deployment.permitDir), record: readFileSync(file, "utf8") }).toEqual({ permits: before.permits, record: before.record });
  });

  test("M2・M3 数え上げが止めようとして、止める行が書けない: 照らし合わせに入らない（道具そのものも、本物の進め方も）。数の記録に足されるのは、起動の行だけ", async () => {
    const { deployment } = await setup();
    const host = await start(deployment, { crashAt: "marked" });
    void deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000).catch(() => {});
    await crashed(host, deployment);
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    const file = recordFile(deployment, "a-1");
    writeFileSync(file, JSON.stringify({ ...recordOf(deployment, "a-1"), approvalId: "demo-approval-9" }));
    const before = { permits: snapshotOf(deployment.permitDir), record: readFileSync(file, "utf8") };
    let rows = ledgerRows(deployment).length;
    // 道具そのもの（通しの入口は、`settleAll` をそのまま呼ぶ）。
    const run = await reconcileRun(deployment, { refuseStop: true });
    expect(run.out).toMatchObject({ outcomes: [], unresolved: 5 });
    expect(ledgerRows(deployment).slice(rows).map((r) => r["type"])).toEqual(["open"]);
    // 本物の進め方。
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    rows = ledgerRows(deployment).length;
    const runner = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, { runner: true, refuseStop: true }, false));
    expect(runner.stdout).toContain('{"event":"startup","hold":"stop_not_recorded:purchase_record_inconsistent"}');
    expect(JSON.parse(runner.stdout.split("\n").find((l) => l.startsWith('{"event":"reconcile_only"'))!)).toEqual({ event: "reconcile_only", skipped: "startup_rejected", outcomes: [], unresolved: 5 });
    // レビュー 4 回目の M2（b5 の期待の追加）: 書けなかった起動は、別の 1 行を出して、終了の符号 1 で終わる。
    expect([runner.code, runner.stdout.split("\n").filter((l) => l.startsWith('{"event":')).at(-1)]).toEqual([1, JSON.stringify({ event: "ended", reason: "stop_not_recorded:purchase_record_inconsistent" })]);
    expect(ledgerRows(deployment).slice(rows).map((r) => r["type"])).toEqual(["open"]);
    expect({ permits: snapshotOf(deployment.permitDir), record: readFileSync(file, "utf8") }).toEqual(before);
  });

  test("M3・should-fix 始めた直後に準備できていない所を見て、保留の印が書けない: 買い手の要求を出さず、門を閉じて許しを取り消すが、結果の行は 1 つも書かない。次の起動が、証拠で決着させる", async () => {
    const { world, deployment } = await setup();
    const host = await start(deployment, { notReadyAtStage: "begun", settleWaitMs: 0 });
    const records = recordsOf(deployment);
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
    mkdirSync(path.join(records, "operator-hold.json.tmp"));
    const outcome = await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 90_000);
    // レビュー 4 回目の M3 (b)（**b5 の期待の変更**: 前は `{ status: "finished", purchase: "unknown" }` だけ）: 始めた後の失敗でも、結果は
    // 「書けなかった」を別の欄（`notRecorded`）で知らせる（本物の進め方は、これを見て終える）。
    expect(outcome).toMatchObject({ status: "finished", purchase: "unknown", notRecorded: "operator_hold_not_recorded:facilitator_not_ready" });
    const record = recordOf(deployment, "a-1");
    expect(record).toMatchObject({ refused: "facilitator_not_ready_after_begin", finish: { barrier: "settled", recorded: { withheld: "operator_hold_not_recorded" } }, settlementSkipped: "operator_hold_not_recorded:facilitator_not_ready" });
    // 照らし合わせは行っていない: `settled` の時刻も、決めた結果も、集めた証拠も無い。
    expect([record["timings"]["settled"], record["decisions"], record["links"], record["evidence"]]).toEqual([undefined, undefined, undefined, undefined]);
    expect(rowKinds(ledgerRows(deployment)).filter((type) => type === "result" || type === "reconcile" || type === "stop")).toEqual([]);
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toHaveLength(5);
    expect(world.chain.broadcasts()).toBe(0);
    // 凍った後に許される書き込みは、この試みの片付け（門を閉じる・完了の関門・この試みの許しと買い手の印の取り消し）と、この試みの記録の
    // 診断の欄と、上限の表だけ。**その後は、何も書かない**: 保留の問い合わせ・この試みの照らし合わせ・記録の無い試みの照らし合わせ
    // （前は、止める行を書こうとした）のどれも、数の記録・印・記録の directory を 1 byte も変えない。
    expect(Object.values(snapshotOf(deployment.permitDir)).every((text) => text === "revoked\n")).toBe(true);
    // 書けるようになっても（別名の場所の directory を除く）、同じ。
    rmSync(path.join(records, "operator-hold.json.tmp"), { recursive: true });
    expect(Object.keys(snapshotOf(records)).filter((name) => name.startsWith("operator-hold") || name === "retirement.json" || name.startsWith("a-zz") || name.startsWith("a-2"))).toEqual([]);
    const frozenState = (): unknown => ({ ledger: readFileSync(deployment.ledgerFile, "utf8"), permits: snapshotOf(deployment.permitDir), records: snapshotOf(records) });
    const before = frozenState();
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: "operator_hold_not_recorded:facilitator_not_ready" });
    expect(await deployment.command({ op: "settle", attempt: "a-1" }, 60_000)).toMatchObject({ status: "finished", purchase: "unknown", notRecorded: "operator_hold_not_recorded:facilitator_not_ready" });
    expect(await deployment.command({ op: "settle", attempt: "a-zz" }, 60_000)).toMatchObject({ attempt: "a-zz", status: "finished", purchase: "unknown", notRecorded: "operator_hold_not_recorded:facilitator_not_ready" });
    expect(await deployment.command({ op: "purchase", attempt: "a-2", orderId: "cd".repeat(32) })).toMatchObject({ refused: "operator_hold_not_recorded:facilitator_not_ready" });
    expect(frozenState()).toEqual(before);
    await host.stop();
    stopChildren(deployment);
    // 次の起動（照らし合わせだけ）: 署名も送信も行われていない（印は取り消してある）ので、全て「行われなかった」で決着する。
    const next = await reconcileRun(deployment);
    expect(next.out).toMatchObject({ unresolved: 0, outcomes: [{ attempt: "a-1", stop: null }] });
    expect(world.chain.broadcasts()).toBe(0);
  });

  test("should-fix 本物の入口が呼ぶ進め方（`driver-run.ts`）: 運用者の保留の印が書けなければ、その起動を終える（`ended`。次の購入も、待機もしない）", async () => {
    const { world, deployment } = await setup();
    const records = recordsOf(deployment);
    // 前の起動で「準備できていた」ことが残っている形。保留の印は、書けない（別名の場所に directory）。
    mkdirSync(path.join(records, "operator-hold.json.tmp"), { recursive: true });
    writeFileSync(path.join(records, "ready-seen.json"), JSON.stringify({ v: 1 }));
    const host = await startListening(LIVE_DEMO_SCRIPTS.driver, [], { ...envOf(deployment, { runner: true, runnerNotReady: true }, true), [LIVE_ENV.purchases]: "2" }, { listenTimeoutMs: 120_000 });
    hosts.push(host);
    await waitFor(() => host.stdout().includes('"event":"purchase"'), "the runner to answer the first purchase", 120_000);
    // 入口は、自分で終わる（止めていない）。
    await Promise.race([host.exited, new Promise((_, reject) => setTimeout(() => reject(new Error(`the runner did not end: ${host.stdout().split("\n").filter((l) => l.startsWith('{"event":')).join(" ")}`)), 30_000))]);
    const events = host.stdout().split("\n").filter((l) => l.startsWith('{"event":')).map((l) => JSON.parse(l) as Record<string, any>);
    expect(events.filter((e) => e["event"] === "purchase").map((e) => e["refused"])).toEqual(["operator_hold_not_recorded:facilitator_not_ready"]);
    expect(events.at(-1)).toEqual({ event: "ended", reason: "operator_hold_not_recorded:facilitator_not_ready" });
    expect(host.stdout()).not.toContain('"event":"idle"');
    // 既に終わっている（終了の符号 1）。
    expect(await host.stopWithin(1_000)).toMatchObject({ code: 1, killed: false });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toEqual([]);
    expect(world.chain.broadcasts()).toBe(0);
    expect(existsSync(path.join(records, "operator-hold.json"))).toBe(false);
  });

  test("M2 数え上げを通らずに、記録が数の記録と合わない（別の範囲の）試みの照らし合わせだけを頼む: 照らし合わせそのものが、何かをする前に止める（結果の行が無い・印を取り消さない・記録を書き換えない）", async () => {
    const { deployment } = await setup();
    const host = await start(deployment, { crashAt: "marked" });
    void deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000).catch(() => {});
    await crashed(host, deployment);
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    const file = recordFile(deployment, "a-1");
    writeFileSync(file, JSON.stringify({ ...recordOf(deployment, "a-1"), scopeSha256: "00".repeat(32) }));
    const before = { rows: ledgerRows(deployment).length, permits: snapshotOf(deployment.permitDir), record: readFileSync(file, "utf8") };
    // 数え上げを通らずに、1 件の照らし合わせだけを頼む（通しの入口の `settleOnly`）: 照らし合わせそのものが、先に突き合わせる。
    const run = await reconcileRun(deployment, { settleOnly: "a-1" });
    expect(run.out).toMatchObject({ outcomes: [{ attempt: "a-1", status: "stopped", purchase: "unknown", stop: "purchase_record_inconsistent" }] });
    const added = ledgerRows(deployment).slice(before.rows);
    expect(added.map((r) => [r["type"], r["reason"] ?? null])).toEqual([["open", null], ["stop", "purchase_record_inconsistent"]]);
    expect({ permits: snapshotOf(deployment.permitDir), record: readFileSync(file, "utf8") }).toEqual({ permits: before.permits, record: before.record });
  });

  // M3: 止める行が書けなかった後は、この起動の間、結果を 1 つも書かない（止める理由が、次に集めた証拠から消えていても）。
  test("M3 止める行が書けなかった後に、止める理由が証拠から消える: この起動は、結果の行を 1 つも書かない（`finish` も、その後の照らし合わせも）。予約は全て、次の起動に残る", async () => {
    const { world, deployment } = await setup({ witnessIntervalMs: 60_000 });
    const settler = world.settling!.settler;
    world.taps!.evidence.rewrite = (call, result) => (call.method === "eth_getTransactionReceipt" && result !== null && String((result as { from?: string }).from).toLowerCase() === settler ? { ...(result as object), status: "0x0" } : undefined);
    const host = await start(deployment, { refuseStop: true, settleWaitMs: 0, pauseAt: "finished", pauseMs: 5_000 });
    const pending = deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 90_000);
    // `finish` が終わった（結果を書かずに）所で、食い違いを消す: 次に集める証拠には、止める理由が無い。
    await waitFor(() => existsSync(recordFile(deployment, "a-1")) && recordOf(deployment, "a-1")["status"] === "finished", "the attempt to finish", 60_000);
    expect(recordOf(deployment, "a-1")["finish"]).toEqual({ barrier: "settled", recorded: { withheld: "stop_not_recorded" } });
    world.taps!.evidence.rewrite = undefined;
    const outcome = await pending;
    expect(outcome).toMatchObject({ purchase: "unknown" });
    expect(outcome["stop"]).toBeUndefined();
    const written = (): string[] => rowKinds(ledgerRows(deployment)).filter((type) => type === "result" || type === "reconcile" || type === "stop");
    expect(written()).toEqual([]);
    // 後から頼んだ照らし合わせも、書かない。
    expect(await deployment.command({ op: "settle", attempt: "a-1" }, 60_000)).toMatchObject({ purchase: "unknown" });
    expect(written()).toEqual([]);
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: "stop_not_recorded:reconciliation_mismatch_upstream_settlement" });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toHaveLength(5);
    await host.stop();
    stopChildren(deployment);
    // 次の起動（照らし合わせだけ）: 5 つの予約が残っていて、今の証拠で決着する。
    const next = await reconcileRun(deployment);
    expect(next.out).toMatchObject({ unresolved: 0, outcomes: [{ attempt: "a-1", purchase: "succeeded", stop: null }] });
  });

  // should-fix: 再開できる止めた行（gas の越え）が効いている間に見つかった、実施を終える理由。
  test("should-fix gas の越えで止まった後に、実施を終える理由が見つかる: 印（`retirement.json`）に残し、上限の表は「終えた」。gas の止めた行を名指す新しい承認でも、入口は開かない（`ledger_retired`）", async () => {
    const { world, deployment } = await setup({ witnessIntervalMs: 60_000 });
    const settler = world.settling!.settler;
    const host = await start(deployment, { settleWaitMs: 0, inflateGasWei: "4000000000000", pauseAt: "finished", pauseMs: 5_000 });
    const pending = deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 90_000);
    await waitFor(() => existsSync(recordFile(deployment, "a-1")) && recordOf(deployment, "a-1")["status"] === "finished", "the attempt to finish", 60_000);
    // gas の実費が予約を越えた行で、数の記録は止まっている。ここで、上流の決済の食い違いを作る。
    world.taps!.evidence.rewrite = (call, result) => (call.method === "eth_getTransactionReceipt" && result !== null && String((result as { from?: string }).from).toLowerCase() === settler ? { ...(result as object), status: "0x0" } : undefined);
    const outcome = await pending;
    expect(outcome).toMatchObject({ status: "stopped", stop: "reconciliation_mismatch_upstream_settlement", purchase: "unknown" });
    const gasStop = ledgerRows(deployment).find((r) => r["kind"] === "gas" && (r["type"] === "result" || r["type"] === "reconcile") && BigInt(r["wei"] ?? "0") > BigInt(RESERVED))!;
    expect(gasStop).toBeDefined();
    expect(rowKinds(ledgerRows(deployment))).not.toContain("stop");
    const marker = JSON.parse(readFileSync(path.join(recordsOf(deployment), "retirement.json"), "utf8")) as Record<string, unknown>;
    expect(marker).toMatchObject({ v: 1, reason: "reconciliation_mismatch_upstream_settlement", stopHash: gasStop["hash"] });
    const limits = JSON.parse(readFileSync(path.join(recordsOf(deployment), "limits.json"), "utf8")) as Record<string, any>;
    expect(limits["retired"]).toBe(true);
    expect((limits["stops"] as { recovery: string }[]).map((s) => s.recovery)).toEqual(["retires_exercise", "retires_exercise"]);
    expect(recordOf(deployment, "a-1")).toMatchObject({ status: "stopped", stop: "reconciliation_mismatch_upstream_settlement", recovery: "retires_exercise" });
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: "stopped:reconciliation_mismatch_upstream_settlement" });
    await host.stop();
    stopChildren(deployment);
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    // gas の止めた行を名指す新しい承認: 印があるので、開かない。何も書かない。
    deployment.writeApproval({ id: "demo-approval-2", resumesStop: gasStop["hash"] });
    const bytes = readFileSync(deployment.ledgerFile);
    const refused = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, {}, false));
    expect([refused.code, refused.stderr.trim()]).toEqual([2, "live entry refused: ledger/ledger_retired"]);
    expect(readFileSync(deployment.ledgerFile).equals(bytes)).toBe(true);
    // 確かめるだけの起動は読める: 終えたことを知らせる。
    const verify = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], { ...envOf(deployment, {}, false), [LIVE_ENV.verifyOnly]: "1" });
    const line = JSON.parse(verify.stdout.split("\n").find((l) => l.startsWith('{"event":"verify_only"'))!) as Record<string, any>;
    expect(line).toMatchObject({ clean: false, stopped: "reconciliation_mismatch_upstream_settlement", retired: true });
    // 読めない印も、終える側（開かない）。
    writeFileSync(path.join(recordsOf(deployment), "retirement.json"), "{");
    const unreadable = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, {}, false));
    expect([unreadable.code, unreadable.stderr.trim()]).toEqual([2, "live entry refused: ledger/ledger_retired"]);
    expect(readFileSync(deployment.ledgerFile).equals(bytes)).toBe(true);
  });

  // should-fix: 保留の印が書けない時・古い「解く」ファイル。
  test("should-fix 運用者の保留の印が書けない: 古い保留と、それを解くファイルが disk にあっても、新しく見た保留が勝つ。道具は `operator_hold_not_recorded` を返し、この起動では何も進めない", async () => {
    const { world, deployment } = await setup();
    await start(deployment, { notReadyAtStage: "prepared" });
    const records = recordsOf(deployment);
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
    // 前に解いた、古い保留（disk の上では「解けている」）。
    const old = { v: 1, id: "a".repeat(16), reason: "facilitator_not_ready", atMs: 1 };
    writeFileSync(path.join(records, "operator-hold.json"), JSON.stringify(old));
    writeFileSync(path.join(records, "operator-hold-clear.json"), JSON.stringify({ v: 1, clears: old.id }));
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
    // 保留の印の書き込みを失敗させる（別名の場所に directory を置く）。
    mkdirSync(path.join(records, "operator-hold.json.tmp"));
    expect(await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER })).toMatchObject({ refused: "operator_hold_not_recorded:facilitator_not_ready" });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toEqual([]);
    expect(world.chain.broadcasts()).toBe(0);
    // disk は古いまま（解けている形）。それでも、この起動は保留のまま。書けるようになっても、解くファイルを置き直しても、同じ。
    expect(JSON.parse(readFileSync(path.join(records, "operator-hold.json"), "utf8"))).toEqual(old);
    rmSync(path.join(records, "operator-hold.json.tmp"), { recursive: true });
    writeFileSync(path.join(records, "operator-hold-clear.json"), JSON.stringify({ v: 1, clears: old.id }));
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: "operator_hold_not_recorded:facilitator_not_ready" });
    expect(await deployment.command({ op: "purchase", attempt: "a-2", orderId: "cd".repeat(32) })).toMatchObject({ refused: "operator_hold_not_recorded:facilitator_not_ready" });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toEqual([]);
  });

  test("should-fix 保留の印が書けた時: 古い「解く」ファイル（前の保留の id）は、新しい保留（新しい id）を解かない", async () => {
    const { deployment } = await setup();
    await start(deployment, { notReadyAtStage: "prepared" });
    const records = recordsOf(deployment);
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
    const old = { v: 1, id: "a".repeat(16), reason: "facilitator_not_ready", atMs: 1 };
    writeFileSync(path.join(records, "operator-hold.json"), JSON.stringify(old));
    writeFileSync(path.join(records, "operator-hold-clear.json"), JSON.stringify({ v: 1, clears: old.id }));
    expect(await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER })).toMatchObject({ refused: "operator_hold:facilitator_not_ready" });
    const fresh = JSON.parse(readFileSync(path.join(records, "operator-hold.json"), "utf8")) as Record<string, any>;
    expect(fresh["id"]).not.toBe(old.id);
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: "operator_hold:facilitator_not_ready" });
    // 道具の覚えている保留と違う id の印に、disk が書き換えられても（古い写しに戻された形）、この起動は保留のまま。
    writeFileSync(path.join(records, "operator-hold.json"), JSON.stringify(old));
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: "operator_hold:facilitator_not_ready" });
    // 勝ったのは、この起動が覚えている保留（disk の古い印が「解けて」、新しい印が書かれたのではない: disk は古いまま）。
    expect(JSON.parse(readFileSync(path.join(records, "operator-hold.json"), "utf8"))).toEqual(old);
    // 新しい id を名指して、初めて解ける。
    // 新しい id を名指して、初めて解ける。準備の口は、この試験では戻らないので、解けた直後に、また新しい保留（3 つ目の id）になる。
    writeFileSync(path.join(records, "operator-hold.json"), JSON.stringify(fresh));
    writeFileSync(path.join(records, "operator-hold-clear.json"), JSON.stringify({ v: 1, clears: fresh["id"] }));
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: "operator_hold:facilitator_not_ready" });
    const third = JSON.parse(readFileSync(path.join(records, "operator-hold.json"), "utf8")) as Record<string, any>;
    expect([third["id"] === fresh["id"], third["id"] === old.id]).toEqual([false, false]);
  });
});

describe("(k) レビュー 4 回目の後: 書けなかった印は、先に立ち、起動を終える。凍った起動は、決めた片付けのほかは何も書かない", () => {
  const recordsOf = (deployment: DemoDeployment): string => path.join(path.dirname(deployment.ledgerFile), "records");
  const eventsOf = (stdout: string): Record<string, any>[] => stdout.split("\n").filter((l) => l.startsWith('{"event":')).map((l) => JSON.parse(l) as Record<string, any>);
  const endedWithin = async (host: Listening, ms = 30_000): Promise<void> => {
    await Promise.race([host.exited, new Promise((_, reject) => setTimeout(() => reject(new Error(`the runner did not end: ${eventsOf(host.stdout()).map((e) => JSON.stringify(e)).join(" ")}`)), ms))]);
  };

  // M2: gas の越えで止まっている間に、実施を終える理由（一時の食い違い）が見つかり、実施を終える印が書けない。
  test.each<[string, Knobs, boolean]>([
    ["別名に書けない（rename の前に失敗）", {}, false],
    ["directory の fsync が失敗（rename の後。印は disk から読める）", { failDirFsyncFor: "retirement.json" }, true],
  ])("M2 gas の越え + 一時の食い違い + 実施を終える印が書けない（%s）: 書けなかったことが、gas の止めた行より先に立つ。試みの記録に残した理由で、gas の止めた行を名指す新しい承認でも、入口は開かない", async (_name, knobs, markerOnDisk) => {
    const { world, deployment } = await setup({ witnessIntervalMs: 60_000 });
    const settler = world.settling!.settler;
    const host = await start(deployment, { settleWaitMs: 0, inflateGasWei: "4000000000000", pauseAt: "finished", pauseMs: 5_000, ...knobs });
    const pending = deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 90_000);
    await waitFor(() => existsSync(recordFile(deployment, "a-1")) && recordOf(deployment, "a-1")["status"] === "finished", "the attempt to finish", 60_000);
    // gas の越えで止まっている。ここで、一時の食い違いを作り、実施を終える印を書けなくする。
    world.taps!.evidence.rewrite = (call, result) => (call.method === "eth_getTransactionReceipt" && result !== null && String((result as { from?: string }).from).toLowerCase() === settler ? { ...(result as object), status: "0x0" } : undefined);
    if (!markerOnDisk) mkdirSync(path.join(recordsOf(deployment), "retirement.json.tmp"));
    const outcome = await pending;
    const failure = "stop_not_recorded:reconciliation_mismatch_upstream_settlement";
    expect(outcome).toMatchObject({ purchase: "unknown", notRecorded: failure });
    // 食い違いは消える（一時の証拠）。
    world.taps!.evidence.rewrite = undefined;
    const gasStop = ledgerRows(deployment).find((r) => r["kind"] === "gas" && (r["type"] === "result" || r["type"] === "reconcile") && BigInt(r["wei"] ?? "0") > BigInt(RESERVED))!;
    expect(gasStop).toBeDefined();
    // 書けなかったことが、先に立つ（前は `stopped:gas_actual_over_reserved`）。
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: failure });
    expect(existsSync(path.join(recordsOf(deployment), "retirement.json"))).toBe(markerOnDisk);
    // 2 つ目の、独立した残し方: 印を書く**前**に、試みの記録に理由を残してある。購入の予約は、未決のまま。
    expect(recordOf(deployment, "a-1")).toMatchObject({ retirementPending: { reason: "reconciliation_mismatch_upstream_settlement", stopHash: gasStop["hash"] }, settlementSkipped: failure });
    // （`finish` は、購入を「分からない」で書いている: 未決。決着の行は無い。）
    expect(ledgerRows(deployment).filter((r) => (r["type"] === "result" || r["type"] === "reconcile") && r["kind"] === "purchase").map((r) => r["outcome"])).toEqual(["unknown"]);
    const limits = JSON.parse(readFileSync(path.join(recordsOf(deployment), "limits.json"), "utf8")) as Record<string, any>;
    expect([limits["retired"], limits["notRecorded"]]).toEqual([true, failure]);
    expect(readFileSync(path.join(recordsOf(deployment), "limits.md"), "utf8")).toContain(`NOT RECORDED: ${failure}`);
    // 後から頼んだ照らし合わせ（食い違いは、もう無い）も、何も書かない。
    const rows = ledgerRows(deployment).length;
    expect(await deployment.command({ op: "settle", attempt: "a-1" }, 60_000)).toMatchObject({ purchase: "unknown", notRecorded: failure });
    expect(ledgerRows(deployment)).toHaveLength(rows);
    await host.stop();
    stopChildren(deployment);
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    if (!markerOnDisk) rmSync(path.join(recordsOf(deployment), "retirement.json.tmp"), { recursive: true });
    // gas の止めた行を名指す新しい承認: 試みの記録に残した理由があるので、開かない（予約は、片付けられない）。
    deployment.writeApproval({ id: "demo-approval-2", resumesStop: gasStop["hash"] });
    const bytes = readFileSync(deployment.ledgerFile);
    if (!markerOnDisk) {
      // レビュー 5 回目の M1: 理由を残した試みの記録が、**一時、読めない**（権限）。読めない記録は、終える側: 再開を受けず、数の記録は
      // 1 byte も変わらない（再開の行が無い = 承認は使われていない）。
      // 読めない形は、権限に頼らずに作る（root では、権限を落としても読めてしまう）: その名前の所に、一時、directory を置く（読むと `EISDIR`）。
      const [file, away] = [recordFile(deployment, "a-1"), `${recordFile(deployment, "a-1")}.away`];
      renameSync(file, away);
      mkdirSync(file);
      try {
        const blind = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, {}, false));
        expect([blind.code, blind.stderr.trim()]).toEqual([2, "live entry refused: ledger/ledger_retired"]);
        expect(readFileSync(deployment.ledgerFile).equals(bytes)).toBe(true);
      } finally {
        rmSync(file, { recursive: true });
        renameSync(away, file);
      }
    }
    const refused = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, {}, false));
    expect([refused.code, refused.stderr.trim()]).toEqual([2, "live entry refused: ledger/ledger_retired"]);
    expect(readFileSync(deployment.ledgerFile).equals(bytes)).toBe(true);
    // 確かめるだけの起動も、終えたことを知らせる。
    const verify = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], { ...envOf(deployment, {}, false), [LIVE_ENV.verifyOnly]: "1" });
    const line = JSON.parse(verify.stdout.split("\n").find((l) => l.startsWith('{"event":"verify_only"'))!) as Record<string, any>;
    expect(line).toMatchObject({ clean: false, stopped: "reconciliation_mismatch_upstream_settlement", retired: true });
  });

  // M3 (a): directory の fsync が失敗した保留の印（rename は済み、disk から読める）は、書けたことにしない。
  test("M3 (a) 運用者の保留の印の directory の fsync が失敗する: disk から読めても、書けたことにしない（`operator_hold_not_recorded`。この起動は進めない）", async () => {
    const { world, deployment } = await setup();
    await start(deployment, { notReadyAtStage: "prepared", failDirFsyncFor: "operator-hold.json" });
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: null });
    expect(await deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER })).toMatchObject({ refused: "operator_hold_not_recorded:facilitator_not_ready" });
    // 印は disk にある（rename は済んだ）。それでも、続けられない。
    expect(JSON.parse(readFileSync(path.join(recordsOf(deployment), "operator-hold.json"), "utf8"))).toMatchObject({ v: 1, reason: "facilitator_not_ready" });
    expect(await deployment.command({ op: "hold" })).toEqual({ ok: true, hold: "operator_hold_not_recorded:facilitator_not_ready" });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toEqual([]);
    expect(world.chain.broadcasts()).toBe(0);
  });

  // M2・M3 (b): 本物の進め方は、書けなかった時は、どこで起きても、別の 1 行（`ended`）を出して、終了の符号 1 で終わる。
  test("M2・M3 (b) 本物の進め方: 止める行が書けない購入の後は、`ended`（`stop_not_recorded:…`）を出して、終了の符号 1 で終わる（待機しない）", async () => {
    const { world, deployment } = await setup({ witnessIntervalMs: 60_000 });
    const settler = world.settling!.settler;
    world.taps!.evidence.rewrite = (call, result) => (call.method === "eth_getTransactionReceipt" && result !== null && String((result as { from?: string }).from).toLowerCase() === settler ? { ...(result as object), status: "0x0" } : undefined);
    const host = await startListening(LIVE_DEMO_SCRIPTS.driver, [], { ...envOf(deployment, { runner: true, refuseStop: true }, true), [LIVE_ENV.purchases]: "2" }, { listenTimeoutMs: 120_000 });
    hosts.push(host);
    await waitFor(() => host.stdout().includes('"event":"purchase"'), "the runner to answer the first purchase", 120_000);
    await endedWithin(host);
    const events = eventsOf(host.stdout());
    const failure = "stop_not_recorded:reconciliation_mismatch_upstream_settlement";
    expect(events.filter((e) => e["event"] === "purchase")).toMatchObject([{ purchase: "unknown", notRecorded: failure }]);
    expect(events.at(-1)).toEqual({ event: "ended", reason: failure });
    expect(host.stdout()).not.toContain('"event":"idle"');
    expect(host.stdout()).toContain(`NOT RECORDED: ${failure}`);
    expect(await host.stopWithin(1_000)).toMatchObject({ code: 1, killed: false });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "result" || r["type"] === "reconcile" || r["type"] === "stop")).toEqual([]);
  });

  test("M3 (b) 本物の進め方: 始めた直後に準備できていない所を見て、保留の印が書けない: `ended`（`operator_hold_not_recorded:…`）を出して、終了の符号 1 で終わる。予約は残る", async () => {
    const { world, deployment } = await setup();
    mkdirSync(path.join(recordsOf(deployment), "operator-hold.json.tmp"), { recursive: true });
    // 準備の口は、最初の 1 回（始める直前）だけ答える。始めた直後の読みは、準備できていない。
    const host = await startListening(LIVE_DEMO_SCRIPTS.driver, [], { ...envOf(deployment, { runner: true, runnerNotReadyAfterReads: 1 }, true), [LIVE_ENV.purchases]: "2" }, { listenTimeoutMs: 120_000 });
    hosts.push(host);
    await waitFor(() => host.stdout().includes('"event":"purchase"'), "the runner to answer the first purchase", 120_000);
    await endedWithin(host);
    const events = eventsOf(host.stdout());
    const failure = "operator_hold_not_recorded:facilitator_not_ready";
    expect(events.filter((e) => e["event"] === "purchase")).toMatchObject([{ status: "finished", purchase: "unknown", refused: null, notRecorded: failure }]);
    expect(events.at(-1)).toEqual({ event: "ended", reason: failure });
    expect(host.stdout()).not.toContain('"event":"idle"');
    expect(await host.stopWithin(1_000)).toMatchObject({ code: 1, killed: false });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toHaveLength(5);
    expect(ledgerRows(deployment).filter((r) => r["type"] === "result" || r["type"] === "reconcile" || r["type"] === "stop")).toEqual([]);
    expect(world.chain.broadcasts()).toBe(0);
  });

  test("M3 (b) 本物の進め方: 待機に入る前の確かめで、保留の印が書けない（購入を頼んでいない起動）: `idle` ではなく `ended` を出して、終了の符号 1 で終わる", async () => {
    const { deployment } = await setup();
    const records = recordsOf(deployment);
    mkdirSync(path.join(records, "operator-hold.json.tmp"), { recursive: true });
    writeFileSync(path.join(records, "ready-seen.json"), JSON.stringify({ v: 1 }));
    const host = await startListening(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, { runner: true, runnerNotReady: true }, true), { listenTimeoutMs: 120_000 });
    hosts.push(host);
    await endedWithin(host, 60_000);
    const events = eventsOf(host.stdout());
    expect(events.map((e) => e["event"])).toEqual(["startup", "listening", "ended"]);
    expect(events.at(-1)).toEqual({ event: "ended", reason: "operator_hold_not_recorded:facilitator_not_ready" });
    expect(await host.stopWithin(1_000)).toMatchObject({ code: 1, killed: false });
    expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toEqual([]);
  });

  test("M2・M3 (b) 本物の進め方（照らし合わせだけの起動）: 照らし合わせが止めようとして、止める行が書けない: 結果を出した後に `ended` を出して、終了の符号 1 で終わる。結果の行は無い", async () => {
    const { world, deployment } = await setup();
    const host = await start(deployment, { crashAt: "marked" });
    void deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 60_000).catch(() => {});
    await crashed(host, deployment);
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 15_000);
    // 買い手のアドレスから、取引が出ている形（説明のつかない取引: 口座の輪が合わない）。
    world.taps!.evidence.rewrite = (call) => (call.method === "eth_getTransactionCount" ? "0x9" : undefined);
    const rows = ledgerRows(deployment).length;
    const run = await runToExit(LIVE_DEMO_SCRIPTS.driver, [], envOf(deployment, { runner: true, refuseStop: true }, false));
    const events = eventsOf(run.stdout);
    expect(events.map((e) => e["event"])).toEqual(["startup", "reconcile_only", "ended"]);
    expect(events[0]).toEqual({ event: "startup", hold: null });
    expect(events[1]).toMatchObject({ outcomes: [{ attempt: "a-1", purchase: "unknown", stop: null }], unresolved: 5 });
    expect(String(events[2]!["reason"])).toMatch(/^stop_not_recorded:reconciliation_mismatch_/);
    expect(run.code).toBe(1);
    expect(ledgerRows(deployment).slice(rows).map((r) => r["type"])).toEqual(["open"]);
  });

  // レビュー 5 回目の M2: 書けなかったことを知らせる道は、その後の診断の書き込みの失敗で、消えない。記録の directory 全体が、続けて書け
  // ない時も、進んでいた試みの片付けは行い、本物の進め方は、元の理由で `ended` を出して、終了の符号 1 で終わる（最後の行まで、pipe に届く）。
  //
  // この 2 件は、directory の権限を落として「書けない」を作る（本物の進め方には、書き方を差し替える口が無い）。権限が効かない環境
  // （Linux の root など）では、失敗の条件が成り立たない: **通ったことにせず、理由を名前に出して飛ばす**。権限が効くかは、下で 1 度だけ確かめる。
  const permissionDenialWorks = ((): boolean => {
    const dir = mkdtempSync(path.join(tmpdir(), "live-permission-probe-"));
    try {
      chmodSync(dir, 0o500);
      try {
        writeFileSync(path.join(dir, "probe"), "1");
        return false;
      } catch {
        return true;
      }
    } finally {
      chmodSync(dir, 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  })();
  const NO_DENIAL = " [SKIPPED: directory permissions are not enforced in this environment (root?), so the write failure cannot be produced]";
  const permissionTest = (name: string, fn: () => Promise<void>): void => void (permissionDenialWorks ? test(name, fn) : test.skip(`${name}${NO_DENIAL}`, fn));

  permissionTest("M2（5 回目） 本物の進め方: 始めた直後に準備を失い、記録の directory 全体が書けない: 片付け（門・許しの取り消し）は行い、`ended`（元の理由）を出して、終了の符号 1 で終わる", async () => {
    const { world, deployment } = await setup();
    const records = recordsOf(deployment);
    const host = await startListening(LIVE_DEMO_SCRIPTS.driver, [], { ...envOf(deployment, { runner: true, runnerNotReadyAfterReads: 1, recordsReadOnlyAt: "not_ready" }, true), [LIVE_ENV.purchases]: "2" }, { listenTimeoutMs: 120_000 });
    hosts.push(host);
    try {
      await endedWithin(host, 120_000);
      const events = eventsOf(host.stdout());
      const failure = "operator_hold_not_recorded:facilitator_not_ready";
      expect(events.filter((e) => e["event"] === "purchase")).toMatchObject([{ status: "finished", purchase: "unknown", refused: null, notRecorded: failure }]);
      expect(events.at(-1)).toEqual({ event: "ended", reason: failure });
      // 最後の行は、`ended` の行そのもの（改行まで届いている）。
      expect(host.stdout().endsWith(`${JSON.stringify({ event: "ended", reason: failure })}\n`)).toBe(true);
      expect(host.stdout()).toContain(`NOT RECORDED: ${failure}`);
      expect(await host.stopWithin(1_000)).toMatchObject({ code: 1, killed: false });
      // 片付けは行われた: この試みの許しは、全て取り消してある。買い手の要求は出ていない（送信も無い）。結果の行は無く、予約は残る。
      const permits = snapshotOf(deployment.permitDir);
      expect([Object.keys(permits).length > 0, Object.values(permits).every((text) => text === "revoked\n")]).toEqual([true, true]);
      expect(world.chain.broadcasts()).toBe(0);
      expect(ledgerRows(deployment).filter((r) => r["type"] === "reserve")).toHaveLength(5);
      expect(ledgerRows(deployment).filter((r) => r["type"] === "result" || r["type"] === "reconcile" || r["type"] === "stop")).toEqual([]);
      // 記録の directory には、何も書けていない（保留の印も無い。試みの記録は、書けなくなる前の「始めた」のまま）。
      expect(readdirSync(records).filter((name) => name.startsWith("operator-hold") || name.startsWith("limits"))).toEqual([]);
      expect(Object.values(snapshotOf(records)).map((text) => (JSON.parse(text) as Record<string, unknown>)["status"]).filter((status) => status !== undefined)).toEqual(["begun"]);
    } finally {
      chmodSync(records, 0o700);
    }
  });

  permissionTest("M2（5 回目） 本物の進め方: gas の越えの後に食い違いが見つかり、記録の directory 全体が書けない（実施を終える理由の 2 つの書き込みが、どちらも失敗）: `ended`（元の理由）を出して、終了の符号 1 で終わる", async () => {
    const { world, deployment } = await setup({ witnessIntervalMs: 60_000 });
    const records = recordsOf(deployment);
    const settler = world.settling!.settler;
    const flag = path.join(path.dirname(records), "records-read-only.flag");
    // 試みの片付け（`finish`）が戻って、記録の directory が書けなくなった時から、食い違う証拠を見せる。
    world.taps!.evidence.rewrite = (call, result) => (existsSync(flag) && call.method === "eth_getTransactionReceipt" && result !== null && String((result as { from?: string }).from).toLowerCase() === settler ? { ...(result as object), status: "0x0" } : undefined);
    const host = await startListening(LIVE_DEMO_SCRIPTS.driver, [], { ...envOf(deployment, { runner: true, inflateGasWei: "4000000000000", recordsReadOnlyAt: "finished" }, true), [LIVE_ENV.purchases]: "2" }, { listenTimeoutMs: 120_000 });
    hosts.push(host);
    try {
      await endedWithin(host, 120_000);
      const events = eventsOf(host.stdout());
      const failure = "stop_not_recorded:reconciliation_mismatch_upstream_settlement";
      expect(events.filter((e) => e["event"] === "purchase")).toMatchObject([{ purchase: "unknown", notRecorded: failure }]);
      expect(events.at(-1)).toEqual({ event: "ended", reason: failure });
      expect(host.stdout().endsWith(`${JSON.stringify({ event: "ended", reason: failure })}\n`)).toBe(true);
      expect(host.stdout()).toContain(`NOT RECORDED: ${failure}`);
      expect(host.stdout()).toContain("retired: resumption is prohibited");
      expect(await host.stopWithin(1_000)).toMatchObject({ code: 1, killed: false });
      // 片付け（`finish`）は済んでいる: gas の越えの行がある。購入は決着していない。どちらの残し方も、書けていない。
      const rows = ledgerRows(deployment);
      expect(rows.some((r) => r["kind"] === "gas" && r["type"] === "result" && BigInt(r["wei"] ?? "0") > BigInt(RESERVED))).toBe(true);
      expect(rows.filter((r) => (r["type"] === "result" || r["type"] === "reconcile") && r["kind"] === "purchase").map((r) => r["outcome"])).toEqual(["unknown"]);
      expect(rows.filter((r) => r["type"] === "stop")).toEqual([]);
      expect(existsSync(path.join(records, "retirement.json"))).toBe(false);
      expect(Object.values(snapshotOf(records)).some((text) => text.includes("retirementPending"))).toBe(false);
    } finally {
      chmodSync(records, 0o700);
    }
  });

  // should-fix: 照らし合わせも、購入・数え上げと同じ 1 つずつ。
  test("should-fix 進んでいる購入の途中に頼んだ照らし合わせは、`busy` で拒む（印を取り消さない・記録を書き換えない）", async () => {
    const { deployment } = await setup();
    await start(deployment, { pauseAt: "begun", pauseMs: 3_000 });
    const first = deployment.command({ op: "purchase", attempt: "a-1", orderId: ORDER }, 90_000);
    await waitFor(() => existsSync(recordFile(deployment, "a-1")) && recordOf(deployment, "a-1")["status"] === "begun", "the attempt to begin", 30_000);
    const before = { permits: snapshotOf(deployment.permitDir), record: readFileSync(recordFile(deployment, "a-1"), "utf8"), rows: ledgerRows(deployment).length };
    expect(await commandNow(deployment, { op: "settle", attempt: "a-1" })).toMatchObject({ attempt: "a-1", refused: "busy" });
    expect({ permits: snapshotOf(deployment.permitDir), record: readFileSync(recordFile(deployment, "a-1"), "utf8"), rows: ledgerRows(deployment).length }).toEqual(before);
    expect(await first).toMatchObject({ status: "reconciled", purchase: "succeeded" });
  });
});

describe("(g) 本物の入口（リポジトリの承認の記録は「未承認」）は、購入を頼まれても拒む", () => {
  test("購入の数を env で頼み、全ての設定がそろっていても `approval/not_approved`: 記録・印・journal・購入の記録を作らず、相手に届かない", async () => {
    const { world, deployment } = await setup();
    const result = await runToExit(LIVE_ENTRY_SCRIPT, [], { ...deployment.env, [LIVE_ENV.purchases]: "3" });
    expect([result.code, result.stdout, result.stderr.trim()]).toEqual([2, "", "live entry refused: approval/not_approved"]);
    expect(existsSync(deployment.ledgerFile)).toBe(false);
    expect(readdirSync(path.dirname(deployment.ledgerFile))).toEqual([]);
    expect(existsSync(deployment.journalPath)).toBe(false);
    expect(readFileSync(deployment.pidsFile, "utf8")).toBe("");
    expect(world.sendFront.requests() + world.evidenceFront.requests() + world.upstream.seen.connections).toBe(0);
    expect(world.chain.broadcasts()).toBe(0);
    expectNoSecrets(result.stdout + result.stderr, deployment);
  });
});
