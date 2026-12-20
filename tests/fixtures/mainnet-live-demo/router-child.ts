/** 手元の通しの Router の子（**試験専用**。タスク P-T14b の b4）。合成の道: 合成の承認の記録・種から求めた鍵・loopback だけに届く差し替え。 */
import { reportStartupFailure, startRouter } from "../../../src/main.js";
import { MAINNET_WITNESS_ENV } from "../../../tools/rails-entry.js";
import { syntheticLiveRouterChildPlan } from "../../live/child.js";
import { LiveRefusal, refusalLineOf } from "../../live/refusal.js";
import { demoApprovalRecord, demoHooks, demoSeed, LIVE_DEMO_SCRIPTS, LIVE_DEMO_WITNESS_INTERVAL_ENV } from "./shared.js";

// b5 の通しだけ: 入口が生成した見届けの設定の間隔を短くする（ほかの値はそのまま。P-T12 の試験の入口と同じ扱い）。
const witnessIntervalMs = process.env[LIVE_DEMO_WITNESS_INTERVAL_ENV];
const env: NodeJS.ProcessEnv =
  witnessIntervalMs === undefined || witnessIntervalMs === ""
    ? process.env
    : { ...process.env, [MAINNET_WITNESS_ENV]: JSON.stringify({ ...(JSON.parse(process.env[MAINNET_WITNESS_ENV] ?? "{}") as Record<string, unknown>), intervalMs: Number(witnessIntervalMs) }) };

try {
  const plan = syntheticLiveRouterChildPlan({
    env,
    mainScript: process.argv[1],
    allowedMainScripts: [LIVE_DEMO_SCRIPTS.router],
    approvalRecord: demoApprovalRecord(),
    seed: demoSeed(),
    hooks: demoHooks(),
  });
  startRouter(plan.capabilities).catch(reportStartupFailure);
} catch (error) {
  if (!(error instanceof LiveRefusal)) reportStartupFailure(error);
  process.stderr.write(`${refusalLineOf(error)}\n`);
  process.exit(2);
}
