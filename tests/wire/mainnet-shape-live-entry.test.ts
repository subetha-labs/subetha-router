/**
 * P-T14c の試験の入口（`tests/live/`。タスク P-T14b の b4）を実プロセスで見る。
 *
 * - **リポジトリの承認の記録（「未承認」）のままの本物の入口**は、設定が全てそろっていても、起動の順の (2) で拒む。
 * - 本物の 2 つの子を直接に起動しても、同じく (2) で拒む。
 * - **差し込んだ「承認済み」の記録と、合う範囲**（手元の通しの入口。`tests/fixtures/mainnet-live-demo/`。`tests/live/` の合成の道）では、入口が
 *   Router の子と本物の facilitator（84532 の核）を loopback に立てて、準備ができる。送信の RPC と証拠の RPC は、試験の中の https の口（試験の CA）を、
 *   b3 の https の transport で読む。上流は、承認した一覧（origin・path・受取先）の https の上流を、普通の上流への transport で読む。
 *   買い手の要求は、入口の門が、試みが始まっている間・その試みの path・1 回だけ通す。
 * 署名・送信・購入は行わない（b5）。本物の host には触れない。鍵は試験の中で作る（種から求めた合成の鍵）。
 *
 * **ここの拒否の試験が示すこと・示さないこと**（プロセスの外から見えるものだけ）:
 * - 示す: 終了の符号と固定の 1 行、数の記録・使った印の directory・journal が作られていないこと、「RPC」と「上流」の代わりに 1 回も要求が
 *   届いていないこと、pid のファイルが空のこと（= 子が「transport を作る直前」まで進んでいない）。
 * - 示さない: 「どのファイルも開いていない」「子のプロセスを 1 つも作っていない」こと。これは、同じ関数をプロセスの中で呼んで fs・子のプロセス・
 *   transport の呼び出しをじかに数える `tests/unit/mainnet-live-real-inert.test.ts` が示す。
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { afterEach, describe, expect, test, vi } from "vitest";

import { MAINNET_FACILITATOR_ENV } from "../../src/shared/self-facilitator.js";
import { LIVE_ENTRY_SCRIPT, LIVE_ENV, LIVE_FACILITATOR_CHILD_SCRIPT, LIVE_ROUTER_CHILD_SCRIPT } from "../live/env.js";
import { LedgerRefusal, ledgerHeldByAnotherProcess, openCountLedger, readLedgerView } from "../live/ledger.js";
import { scopeSha256Of } from "../live/scope.js";
import { runToExit, startListening, type Listening } from "../fixtures/loopback.js";
import { get, waitFor } from "../fixtures/mainnet-shape-flow-harness.js";
import { TEST_BASE_SEPOLIA_NETWORK, TEST_BASE_SEPOLIA_USDC } from "../fixtures/mainnet-shape-host.js";
import { LIVE_DEMO_SCRIPTS } from "../fixtures/mainnet-live-demo/shared.js";
import {
  DEMO_BUYER_PAYMENT,
  DEMO_EVIDENCE_SECRET,
  DEMO_INITIAL_FUNDED_WEI,
  DEMO_RECIPIENT,
  DEMO_SEND_HOST,
  DEMO_SEND_SECRET,
  DEMO_UPSTREAM_HOST,
  DEMO_UPSTREAM_PATH,
  prepareDemoDeployment,
  startDemoWorld,
  type DemoDeployment,
  type DemoWorld,
} from "../fixtures/mainnet-live-demo/world.js";

vi.setConfig({ testTimeout: 300_000, hookTimeout: 120_000 });

let world: DemoWorld | undefined;
const hosts: Listening[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.stop().catch(() => {});
  await world?.close();
  world = undefined;
});

/** 試みの gas の上限（束の上限と同じ: gas の量 200,000・1 gas の値段 0.02 gwei）。予約は、これに L1 の分の予約の上限を足した額。 */
const GAS_IN = { gasLimitCeiling: "200000", maxFeePerGasCeilingWei: "20000000" };
const GAS_RESERVED_WEI = "5000000000000";

/** 相手に届いた要求の数（RPC の 2 つの口と上流）。 */
const contacts = (w: DemoWorld): number => w.sendFront.requests() + w.evidenceFront.requests() + w.upstream.seen.connections;

/** 出力に、鍵・RPC の URL の秘密の部分が無い。 */
function expectNoSecrets(output: string, deployment: DemoDeployment): void {
  expect(output).not.toContain(DEMO_SEND_SECRET);
  expect(output).not.toContain(DEMO_EVIDENCE_SECRET);
  for (const file of Object.values(deployment.keyFiles)) {
    if (existsSync(file)) expect(output.toLowerCase()).not.toContain(readFileSync(file, "utf8").trim().slice(2).toLowerCase());
  }
}

describe("本物の入口と子（リポジトリの承認の記録は「未承認」）", () => {
  test("本物の入口は、全ての設定がそろっていても (2) で拒む: 数の記録・使った印の directory・journal を作らない。相手に届かない", async () => {
    world = await startDemoWorld();
    // 鍵のファイルも、範囲のファイルも無い（開けば `keys/…`・`approval/scope_unreadable` で落ちる。拒否が `approval/not_approved` なら、
    // 拒否はそれらを開くより前）。
    const deployment = await prepareDemoDeployment(world, { keyFiles: false });
    rmSync(deployment.scopeFile);
    const result = await runToExit(LIVE_ENTRY_SCRIPT, [], deployment.env);
    expect(result.code).toBe(2);
    expect(result.stderr.trim()).toBe("live entry refused: approval/not_approved");
    expect(result.stdout).toBe("");
    expect(existsSync(deployment.ledgerFile)).toBe(false);
    expect(readdirSync(path.dirname(deployment.ledgerFile))).toEqual([]);
    expect(existsSync(deployment.journalPath)).toBe(false);
    expect(readFileSync(deployment.pidsFile, "utf8")).toBe("");
    expect(contacts(world)).toBe(0);
    expectNoSecrets(result.stdout + result.stderr, deployment);
  });

  test("本物の入口は、合成の「承認済み」の記録のファイルを env で渡されても読まない（承認の記録は env で選べない）", async () => {
    world = await startDemoWorld();
    const deployment = await prepareDemoDeployment(world);
    // 範囲と合う「承認済み」の合成の記録があり、鍵のファイルもある。それでも本物の入口はリポジトリの記録だけを見る。
    expect(JSON.parse(readFileSync(deployment.approvalFile, "utf8"))).toMatchObject({ status: "approved", scopeSha256: scopeSha256Of(readFileSync(deployment.scopeFile)) });
    const result = await runToExit(LIVE_ENTRY_SCRIPT, [], deployment.env);
    expect(result.code).toBe(2);
    expect(result.stderr.trim()).toBe("live entry refused: approval/not_approved");
    expect(existsSync(deployment.ledgerFile)).toBe(false);
    expect(contacts(world)).toBe(0);
  });

  test("(1) は (2) より前: 8453 の届け出・本番の起動側の env の名前は、承認の記録を見る前に拒む", async () => {
    world = await startDemoWorld();
    const deployment = await prepareDemoDeployment(world, { keyFiles: false });
    const mainnet = await runToExit(LIVE_ENTRY_SCRIPT, [], { ...deployment.env, [LIVE_ENV.chain]: "8453" });
    expect([mainnet.code, mainnet.stderr.trim()]).toEqual([2, "live entry refused: invocation/chain_8453"]);
    const production = await runToExit(LIVE_ENTRY_SCRIPT, [], { ...deployment.env, SUBETHA_MAINNET_PUBLIC: "1" });
    expect([production.code, production.stderr.trim()]).toEqual([2, "live entry refused: invocation/production_env"]);
    expect(contacts(world)).toBe(0);
  });

  test("本物の 2 つの子を直接に起動しても (2) で拒む（子の env に鍵と RPC の URL があっても、鍵を読まず・transport を作らない）", async () => {
    world = await startDemoWorld();
    const deployment = await prepareDemoDeployment(world);
    const F = MAINNET_FACILITATOR_ENV;
    const common = { [LIVE_ENV.chain]: "84532", [LIVE_ENV.scopeFile]: deployment.scopeFile, [LIVE_ENV.ledgerFile]: deployment.ledgerFile, [LIVE_ENV.permitDir]: deployment.permitDir, [LIVE_ENV.facilitatorPort]: String(deployment.facilitatorPort), [LIVE_ENV.pids]: deployment.pidsFile };
    const router = await runToExit(LIVE_ROUTER_CHILD_SCRIPT, [], {
      ...common,
      SUBETHA_OUTBOUND_X402_KEY: readFileSync(deployment.keyFiles.router, "utf8").trim(),
      SUBETHA_X402_OUTBOUND_NETWORK: TEST_BASE_SEPOLIA_NETWORK,
      ROUTER_INBOUND_EVIDENCE_RPC_URL: deployment.env["SUBETHA_MAINNET_EVIDENCE_RPC_URL"]!,
      ROUTER_HTTP_HOST: "127.0.0.1",
      ROUTER_X402_ENTRY_BASE_URL: "https://router.example",
    });
    expect([router.code, router.stderr.trim(), router.stdout]).toEqual([2, "live entry refused: approval/not_approved", ""]);
    const facilitator = await runToExit(LIVE_FACILITATOR_CHILD_SCRIPT, [], {
      ...common,
      [F.networks]: TEST_BASE_SEPOLIA_NETWORK,
      [F.rpcUrl]: deployment.env["SUBETHA_MAINNET_SEND_RPC_URL"]!,
      [F.key]: readFileSync(deployment.keyFiles.gas, "utf8").trim(),
      [F.expectedSigner]: deployment.addresses.gas,
      [F.payTo]: DEMO_RECIPIENT,
      [F.journal]: `${deployment.dir}/state/facilitator/journal.ndjson`,
      [F.checkpoint]: `${deployment.dir}/state/facilitator/journal.checkpoint.json`,
    });
    expect([facilitator.code, facilitator.stderr.trim(), facilitator.stdout]).toEqual([2, "live entry refused: approval/not_approved", ""]);
    expect(existsSync(`${deployment.dir}/state/facilitator`)).toBe(false);
    expect(readFileSync(deployment.pidsFile, "utf8")).toBe("");
    expect(contacts(world)).toBe(0);
    expectNoSecrets(router.stderr + facilitator.stderr, deployment);
  });
});

describe("手元の通し（差し込んだ「承認済み」の記録と、合う範囲）", () => {
  test("入口が Router の子と本物の facilitator（84532 の核）を loopback に立てて、準備ができる。RPC と上流は https の相手を本物の transport の部品で読む", async () => {
    world = await startDemoWorld();
    const deployment = await prepareDemoDeployment(world);
    const host = await startListening(LIVE_DEMO_SCRIPTS.entry, [], deployment.env, { listenTimeoutMs: 120_000 });
    hosts.push(host);
    // 本物の facilitator の子が listen した（起動の確かめ = chain id・実装・domain・手数料の形・残高は、送信の RPC の https の口を通った）。
    await waitFor(() => host.stderr().includes("mainnet facilitator: listening on port"), "the real facilitator to listen", 60_000);
    expect(host.stderr()).not.toContain("live entry refused");
    expect(world.sendFront.requests()).toBeGreaterThan(0);
    // 送信の RPC の口に届いた要求は、範囲の URL の path そのもの（b3 の transport が URL を保ったまま届けた）。
    expect(new Set(world.sendFront.paths)).toEqual(new Set([`/v1/${DEMO_SEND_SECRET}`]));
    // 子は 2 つ（Router と facilitator）。
    const pids = readFileSync(deployment.pidsFile, "utf8").trim().split("\n").map((line) => line.split(" ")[0]).sort();
    expect(pids).toEqual(["facilitator", "router"]);
    // 入口（門）は loopback。試みが始まるまで、どの要求も後ろ（Router）に届かない: 上流に届く要求が増えない。
    const entry = `http://127.0.0.1:${String(host.port)}`;
    const url = `${entry}/x402/v1/handover/usdc/${"ab".repeat(32)}/${Buffer.from(`https://${DEMO_UPSTREAM_HOST}${DEMO_UPSTREAM_PATH}`, "utf8").toString("base64url")}`;
    const upstreamBefore = world.upstream.seen.urls.length;
    const closed = await get(url, { "x-forwarded-for": "198.51.100.7" });
    expect([closed.status, JSON.parse(closed.text)]).toEqual([503, { error: "live_gate", code: "closed" }]);
    expect(world.upstream.seen.urls.length).toBe(upstreamBefore);
    // 試みを始める（予約 → 許し → 門）。数の記録に、予約 5 つと、許し 2 つ（Router の署名・送信）が残る。
    const begun = await deployment.command({ op: "begin", attempt: "a-1", orderId: "ab".repeat(32), ...GAS_IN });
    expect(begun).toEqual({ ok: true, path: new URL(url).pathname });
    const typesOf = (): string[] => readFileSync(deployment.ledgerFile, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { type: string }).type);
    expect(typesOf()).toEqual(["init", "open", "reserve", "reserve", "reserve", "reserve", "reserve", "grant", "grant"]);
    // **同じ試みを名指す**: 予約 5 つ・許し 2 つは、どれも試み a-1 のもの。門の path は、その試みの注文のもの。gas の予約は、最悪の場合の全部の額。
    const rowsOf = (): Record<string, unknown>[] => readFileSync(deployment.ledgerFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rowsOf().slice(2).map((row) => row["attempt"])).toEqual(Array.from({ length: 7 }, () => "a-1"));
    expect(rowsOf().find((row) => row["type"] === "reserve" && row["kind"] === "gas")?.["wei"]).toBe(GAS_RESERVED_WEI);
    const grants = rowsOf().filter((row) => row["type"] === "grant");
    expect(grants.map((row) => row["kind"])).toEqual(["router_sign", "send"]);
    // 許しの値: 範囲の値と、有効な時間の規則・gas の上限（量・値段・L1 の分・全部）。
    expect(JSON.parse(String(grants[0]!["terms"]))).toEqual({ url: `https://${DEMO_UPSTREAM_HOST}${DEMO_UPSTREAM_PATH}`, chainId: 84532, asset: TEST_BASE_SEPOLIA_USDC.toLowerCase(), payTo: deployment.scope["upstream"].payTo, payer: deployment.addresses.router.toLowerCase(), amount: "10000", maxValiditySeconds: 600, maxValidAfterSkewSeconds: 5 });
    expect(JSON.parse(String(grants[1]!["terms"]))).toEqual({ chainId: 84532, asset: TEST_BASE_SEPOLIA_USDC.toLowerCase(), payer: deployment.addresses.buyer.toLowerCase(), payTo: DEMO_RECIPIENT, amount: DEMO_BUYER_PAYMENT, signer: deployment.addresses.gas.toLowerCase(), gasLimitCeiling: "200000", maxFeePerGasCeilingWei: "20000000", l1ReserveWei: "1000000000000", allInCeilingWei: GAS_RESERVED_WEI });
    // 起動の印: 記録には sha256 だけ。入口の env・出力には無い（子の起動の env でだけ渡る）。
    expect(rowsOf()[1]).toMatchObject({ type: "open", nonceHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(Object.keys(deployment.env)).not.toContain(LIVE_ENV.sessionNonce);
    // 進んでいる間、次の試みは始められない（購入は 1 件ずつ）。
    expect(await deployment.command({ op: "begin", attempt: "a-2", orderId: "cd".repeat(32), ...GAS_IN })).toEqual({ ok: false, refusal: "attempt/busy" });
    // その試みの path の要求だけが通り、買い手に 402 を返す: 上流（承認した origin と path）の offer を https で読み、束の手数料を足した額を、この口の受取先で示す。
    const challenge = await get(url, { "x-forwarded-for": "198.51.100.7" });
    expect(challenge.status, challenge.text).toBe(402);
    const accepted = decodePaymentRequiredHeader(challenge.headers.get("payment-required")!).accepts[0] as unknown as Record<string, unknown>;
    expect(accepted["network"]).toBe(TEST_BASE_SEPOLIA_NETWORK);
    expect(String(accepted["asset"]).toLowerCase()).toBe(TEST_BASE_SEPOLIA_USDC.toLowerCase());
    expect(accepted["amount"]).toBe(DEMO_BUYER_PAYMENT);
    expect(String(accepted["payTo"]).toLowerCase()).toBe(DEMO_RECIPIENT);
    expect(world.upstream.seen.challenges).toBeGreaterThan(0);
    // 証拠の RPC（別の事業者の host・別の証明書）にも、Router の子の証拠の読み手が https で届いた。
    expect(world.evidenceFront.requests()).toBeGreaterThan(0);
    expect(new Set(world.evidenceFront.paths)).toEqual(new Set([`/v1/${DEMO_EVIDENCE_SECRET}`]));
    // 同じ要求の 2 回目（重複）・別の買い手の別の注文・承認した path の外（同じ origin の別の path・子の path）は、門が Router に届く前に断る。
    const before = world.upstream.seen.urls.length;
    const duplicate = await get(url, { "x-forwarded-for": "198.51.100.7" });
    expect([duplicate.status, JSON.parse(duplicate.text)]).toEqual([409, { error: "live_gate", code: "duplicate" }]);
    for (const [order, target] of [["cd".repeat(32), `https://${DEMO_UPSTREAM_HOST}${DEMO_UPSTREAM_PATH}`], ["ab".repeat(32), `https://${DEMO_UPSTREAM_HOST}/v1/other`], ["ab".repeat(32), `https://${DEMO_UPSTREAM_HOST}${DEMO_UPSTREAM_PATH}/child`]] as const) {
      const other = await get(`${entry}/x402/v1/handover/usdc/${order}/${Buffer.from(target, "utf8").toString("base64url")}`, { "x-forwarded-for": "198.51.100.8" });
      expect([other.status, JSON.parse(other.text)]).toEqual([403, { error: "live_gate", code: "url" }]);
    }
    expect(world.upstream.seen.urls.length).toBe(before);
    // 署名も送信もしていない: 使った印は無い。
    expect(readdirSync(deployment.permitDir)).toEqual([]);
    // 試みを、何も行わなかったとして終える（結果の行 5 つ）。門は閉じる。
    // 終える順: 門を閉じる → 渡した要求が済んだことを確かめる（`settled`）→ 2 つの許しを取り消す（印）→ 結果の行。
    expect(await deployment.command({ op: "abandon", attempt: "a-1" })).toEqual({ ok: true, barrier: "settled", recorded: { purchase: "not_performed", routerSign: "not_performed", send: "not_performed" } });
    expect(typesOf().slice(9)).toEqual(["result", "result", "result", "result", "result"]);
    expect((await get(url, { "x-forwarded-for": "198.51.100.7" })).status).toBe(503);
    // **終えた後に、試み a-1 の許しは残っていない**: 2 つとも「取り消した」印がある（遅れた子は、もう使えない: 子の側の拒否は
    // `mainnet-shape-live-permit.test.ts` の「試みを終えた後の、遅れた子の行い」）。結果の無い予約も無い。
    expect(readdirSync(deployment.permitDir).sort()).toEqual(["router_sign.a-1.used", "send.a-1.used"]);
    for (const name of readdirSync(deployment.permitDir)) expect(readFileSync(path.join(deployment.permitDir, name), "utf8")).toBe("revoked\n");
    expect(readLedgerView(deployment.ledgerFile)?.open).toEqual([]);
    // 次の試み a-2: 出ている許しは a-2 のものだけ。門は a-2 の注文の path だけを通す（a-1 の注文の path は通さない）。
    const second = await deployment.command({ op: "begin", attempt: "a-2", orderId: "cd".repeat(32), ...GAS_IN });
    expect(second).toMatchObject({ ok: true });
    expect(readLedgerView(deployment.ledgerFile)?.open.filter((row) => row.granted).map((row) => `${row.kind}:${row.attempt}`)).toEqual(["router_sign:a-2", "send:a-2"]);
    const stale = await get(url, { "x-forwarded-for": "198.51.100.7" });
    expect([stale.status, JSON.parse(stale.text)]).toEqual([403, { error: "live_gate", code: "url" }]);
    expect(await deployment.command({ op: "abandon", attempt: "a-2" })).toMatchObject({ ok: true, barrier: "settled" });
    expect(readdirSync(deployment.permitDir).sort()).toEqual(["router_sign.a-1.used", "router_sign.a-2.used", "send.a-1.used", "send.a-2.used"]);
    // 数の記録は入口が持つ（ファイルそのものへの lock。lock のファイルは別に作らない）。ほかのプロセスは開けない。
    expect(readdirSync(path.dirname(deployment.ledgerFile)).sort()).toEqual(["counts.ndjson", "permits"]);
    expect(ledgerHeldByAnotherProcess(deployment.ledgerFile)).toBe(true);
    const identity = { scopeSha256: scopeSha256Of(readFileSync(deployment.scopeFile)), approvalId: "demo-approval-1", limits: deployment.scope["limits"] };
    expect(() => openCountLedger(deployment.ledgerFile, identity)).toThrow(LedgerRefusal);
    try {
      openCountLedger(deployment.ledgerFile, identity);
    } catch (error) {
      expect((error as LedgerRefusal).code).toBe("ledger_locked");
    }
    // 送っていない（合成の chain に届いた送信は 0）。
    expect(world.chain.broadcasts()).toBe(0);
    expectNoSecrets(host.stdout() + host.stderr(), deployment);
    expect(host.stdout() + host.stderr()).not.toContain(DEMO_SEND_HOST);
    // 止める: 入口が子を drain して終わる。lock は解ける。
    await host.stop();
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 10_000);
    const reopened = openCountLedger(deployment.ledgerFile, identity);
    expect(reopened.counts()).toMatchObject({ purchaseAttempts: 0, successes: 0, buyerSignatures: 0, routerSignatures: 0, sends: 0, gasWei: 0n, unresolved: 0 });
    reopened.close();
  });

  test("通しの入口でも、範囲のファイルが 1 バイトでも違えば (2) で拒む（子を作らない・相手に届かない）。子を直接に起動すると、入口が数の記録を持っていないので拒む", async () => {
    world = await startDemoWorld();
    const deployment = await prepareDemoDeployment(world);
    // 承認の後に範囲を変えた（上限を上げた）。
    deployment.writeScope({ ...deployment.scope, limits: { ...deployment.scope["limits"], maxAttempts: 60 } });
    const changed = await runToExit(LIVE_DEMO_SCRIPTS.entry, [], deployment.env);
    expect([changed.code, changed.stderr.trim()]).toEqual([2, "live entry refused: approval/scope_sha_mismatch"]);
    expect(existsSync(deployment.ledgerFile)).toBe(false);
    expect(readFileSync(deployment.pidsFile, "utf8")).toBe("");
    expect(contacts(world)).toBe(0);
    // 範囲を戻す。承認は合うが、入口は動いていない: 通しの子を直接に起動しても (4) で拒む（自分の親が、数の記録の持ち主でない）。
    deployment.writeScope(deployment.scope);
    const F = MAINNET_FACILITATOR_ENV;
    const child = await runToExit(LIVE_DEMO_SCRIPTS.facilitator, [], {
      ...deployment.env,
      // 起動の印に見立てた値（入口が渡すもの。ここでは、でたらめな値）。無ければ、その前の (3) で拒む（下）。
      [LIVE_ENV.sessionNonce]: "ab".repeat(32),
      [F.networks]: TEST_BASE_SEPOLIA_NETWORK,
      [F.rpcUrl]: deployment.env["SUBETHA_MAINNET_SEND_RPC_URL"]!,
      [F.key]: readFileSync(deployment.keyFiles.gas, "utf8").trim(),
      [F.expectedSigner]: deployment.addresses.gas,
      [F.payTo]: DEMO_RECIPIENT,
      [F.journal]: `${deployment.dir}/state/facilitator/journal.ndjson`,
      [F.checkpoint]: `${deployment.dir}/state/facilitator/journal.checkpoint.json`,
    });
    expect([child.code, child.stderr.trim()]).toEqual([2, "live entry refused: ledger/entry_not_holding_ledger"]);
    // 起動の印を持たない子（入口が起動したのでない）は、設定の段で拒む。
    const bare = await runToExit(LIVE_DEMO_SCRIPTS.facilitator, [], { ...deployment.env, [F.networks]: TEST_BASE_SEPOLIA_NETWORK, [F.rpcUrl]: deployment.env["SUBETHA_MAINNET_SEND_RPC_URL"]! });
    expect([bare.code, bare.stderr.trim()]).toEqual([2, "live entry refused: config/env_missing"]);
    expect(contacts(world)).toBe(0);
  });

  test("gas の署名者が、範囲の gas の上限より多くを持っている（合成の chain の残高が 1 wei 多い）→ 入口は、子を起動する前に拒む。上限ちょうどなら進む（上の試験）", async () => {
    world = await startDemoWorld();
    const deployment = await prepareDemoDeployment(world);
    // 届け出た最初の入金は上限ちょうど（(3) を通る）。chain の上の残高だけが、上限を 1 wei 越えている。
    world.chain.fund(deployment.addresses.gas, DEMO_INITIAL_FUNDED_WEI + 1n);
    const result = await runToExit(LIVE_DEMO_SCRIPTS.entry, [], deployment.env);
    expect([result.code, result.stderr.trim(), result.stdout]).toEqual([2, "live entry refused: transports/gas_balance_over_ceiling", ""]);
    // 入口が読んだのは、送信用の RPC の残高だけ。子は 1 つも「transport を作る直前」まで進んでいない。上流・証拠の RPC には届いていない。
    expect(world.sendFront.requests()).toBe(1);
    expect(world.evidenceFront.requests() + world.upstream.seen.connections).toBe(0);
    expect(readFileSync(deployment.pidsFile, "utf8")).toBe("");
    expect(existsSync(deployment.journalPath)).toBe(false);
    expect(ledgerHeldByAnotherProcess(deployment.ledgerFile)).toBe(false);
    expectNoSecrets(result.stdout + result.stderr, deployment);
    // 残高が読めない（送信用の RPC の口が止まっている）→ 拒む（読めない残高を 0 として扱わない）。
    const second = await prepareDemoDeployment(world);
    await world.sendFront.close();
    const unreadable = await runToExit(LIVE_DEMO_SCRIPTS.entry, [], second.env);
    expect([unreadable.code, unreadable.stderr.trim()]).toEqual([2, "live entry refused: transports/gas_balance_unreadable"]);
    expect(readFileSync(second.pidsFile, "utf8")).toBe("");
  });

  test("試みの途中で入口が止まると、次の起動は「照らし合わせだけ」: 子を立てない・買い手の口を開かない・相手に届かない", async () => {
    world = await startDemoWorld();
    const deployment = await prepareDemoDeployment(world);
    const host = await startListening(LIVE_DEMO_SCRIPTS.entry, [], deployment.env, { listenTimeoutMs: 120_000 });
    hosts.push(host);
    expect(await deployment.command({ op: "begin", attempt: "a-1", orderId: "ab".repeat(32), ...GAS_IN })).toMatchObject({ ok: true });
    await host.stop();
    await waitFor(() => !ledgerHeldByAnotherProcess(deployment.ledgerFile), "the ledger lock to be released", 10_000);
    const pidsBefore = readFileSync(deployment.pidsFile, "utf8");
    const contactsBefore = contacts(world);
    // 初期化の指定のまま → 既にある記録を上書きしない。
    const again = await runToExit(LIVE_DEMO_SCRIPTS.entry, [], deployment.env);
    expect([again.code, again.stderr.trim()]).toEqual([2, "live entry refused: ledger/ledger_exists"]);
    // 指定を外す → 未決の予約 5 つが残っているので、照らし合わせだけの起動（listen しない）。
    const { [LIVE_ENV.ledgerInit]: _init, ...env } = deployment.env;
    const reconcile = await runToExit(LIVE_DEMO_SCRIPTS.entry, [], env);
    expect([reconcile.code, reconcile.stdout.trim(), reconcile.stderr.trim()]).toEqual([0, JSON.stringify({ event: "reconcile_only", unresolved: 5 }), ""]);
    expect(readFileSync(deployment.pidsFile, "utf8")).toBe(pidsBefore);
    expect(contacts(world)).toBe(contactsBefore);
    await expect(fetch(`http://127.0.0.1:${deployment.env[LIVE_ENV.entryPort]!}/`)).rejects.toThrow();
  });
});
