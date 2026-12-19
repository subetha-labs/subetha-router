/** 手元の通しの Router の子（**試験専用**。タスク P-T14b の b4）。合成の道: 合成の承認の記録・種から求めた鍵・loopback だけに届く差し替え。 */
import { reportStartupFailure, startRouter } from "../../../src/main.js";
import { syntheticLiveRouterChildPlan } from "../../live/child.js";
import { LiveRefusal, refusalLineOf } from "../../live/refusal.js";
import { demoApprovalRecord, demoHooks, demoSeed, LIVE_DEMO_SCRIPTS } from "./shared.js";

try {
  const plan = syntheticLiveRouterChildPlan({
    env: process.env,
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
