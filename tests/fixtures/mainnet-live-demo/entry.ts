/**
 * 手元の通しの入口（**試験専用**。タスク P-T14b の b4）。`tests/live/` の合成の道（`runSyntheticLiveEntry`）を、合成の承認の記録・種から求めた鍵・
 * 通しの子（loopback の外へ出られない）で動かす。違いは `shared.ts` のとおり。
 *
 * 試験が「試みを始める・終える」を頼む口: `MAINNET_LIVE_DEMO_COMMAND_DIR` に `<名前>.cmd.json` を置くと、入口が 1 回だけ行い、結果を
 * `<名前>.out.json` に書く（`{op:"begin",attempt,orderId,gasLimitCeiling,maxFeePerGasCeilingWei}`・`{op:"abandon",attempt}` = 何も行わなかったとして終える）。
 * 購入の流れそのもの（買い手の署名・結果の照らし合わせ）は b5。
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { runSyntheticLiveEntry, type LiveRunning } from "../../live/entry-core.js";
import { LiveRefusal, refusalLineOf } from "../../live/refusal.js";
import { demoApprovalRecord, demoChildEnv, demoHooks, demoSeed, LIVE_DEMO_COMMAND_DIR_ENV, LIVE_DEMO_SCRIPTS } from "./shared.js";

function serveCommands(live: LiveRunning & { readonly mode: "run" }, dir: string): void {
  const done = new Set<string>();
  let busy = false;
  const serve = async (): Promise<void> => {
    for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".cmd.json")).sort()) {
      if (done.has(name)) continue;
      done.add(name);
      const out = path.join(dir, name.replace(/\.cmd\.json$/, ".out.json"));
      if (existsSync(out)) continue;
      let result: Record<string, unknown>;
      try {
        const command = JSON.parse(readFileSync(path.join(dir, name), "utf8")) as { op: string; attempt: string; orderId: string; gasLimitCeiling: string; maxFeePerGasCeilingWei: string };
        if (command.op === "begin") {
          result = { ok: true, path: live.attempts.begin({ attempt: command.attempt, orderId: command.orderId, gasLimitCeiling: BigInt(command.gasLimitCeiling), maxFeePerGasCeilingWei: BigInt(command.maxFeePerGasCeilingWei) }).path };
        } else if (command.op === "abandon") {
          const none = "not_performed" as const;
          const finished = await live.attempts.finish(command.attempt, { purchase: none, buyerSign: none, routerSign: none, send: none, gas: { outcome: none } });
          result = { ok: true, barrier: finished.barrier, recorded: { purchase: finished.recorded.purchase, routerSign: finished.recorded.routerSign, send: finished.recorded.send } };
        } else {
          result = { ok: false, refusal: "unknown_op" };
        }
      } catch (error) {
        result = { ok: false, refusal: error instanceof LiveRefusal ? `${error.step}/${error.code}` : "error" };
      }
      writeFileSync(out, JSON.stringify(result));
    }
  };
  // 頼みは 1 つずつ、順に行う（終えるのを待つ間に、次の頼みを始めない）。
  setInterval(() => {
    if (busy) return;
    busy = true;
    void serve().finally(() => {
      busy = false;
    });
  }, 50);
}

runSyntheticLiveEntry({
  env: process.env,
  mainScript: process.argv[1],
  allowedMainScripts: [LIVE_DEMO_SCRIPTS.entry],
  approvalRecord: demoApprovalRecord(),
  seed: demoSeed(),
  // 入口の残高の読み取りも、loopback の決めた port にだけ届く（合成の道が、`127.0.0.1` の外を止める）。
  hooks: demoHooks(),
  childScripts: { router: LIVE_DEMO_SCRIPTS.router, facilitator: LIVE_DEMO_SCRIPTS.facilitator },
  childEnvExtra: demoChildEnv(),
}).then(
  (live) => {
    if (live.mode === "reconcile") {
      process.stdout.write(`${JSON.stringify({ event: "reconcile_only", unresolved: live.ledger.unresolved().length })}\n`);
      return;
    }
    // b5（レビュー 1 回目の後）の確かめるだけの起動: この入口（b4 の通し）は、何もせずに知らせる。
    if (live.mode === "verify") {
      process.stdout.write(`${JSON.stringify({ event: "verify_only" })}\n`);
      return;
    }
    const commands = process.env[LIVE_DEMO_COMMAND_DIR_ENV];
    if (commands !== undefined && commands !== "") serveCommands(live, commands);
    const port = Number(new URL(live.running.entryUrl).port);
    process.stdout.write(`${JSON.stringify({ event: "listening", port, routerPort: live.running.routerPort, ...(live.running.facilitatorPort === undefined ? {} : { facilitatorPort: live.running.facilitatorPort }) })}\n`);
  },
  (error: unknown) => {
    process.stderr.write(`${refusalLineOf(error)}\n`);
    process.exit(2);
  },
);
