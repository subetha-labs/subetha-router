/**
 * P-T14c の Router の子（**実行ファイル**。タスク P-T14b の b4）。試験の入口（`entry.ts`）が起動する。直接に起動しても、承認の記録
 * （リポジトリの `approval-record.ts`。今は「未承認」）を自分で確かめ、env の指すファイルを開く前・鍵を読む前・transport を作る前に拒む。
 * 本物の道（`realLiveRouterChildPlan`）は引数を受けない: 承認の記録・親の検査・transport の差し替えを渡す口は、このファイルにも、その関数にも無い。
 */
import { reportStartupFailure, startRouter } from "../../src/main.js";
import { realLiveRouterChildPlan } from "./child.js";
import { LiveRefusal, refusalLineOf } from "./refusal.js";

try {
  const plan = realLiveRouterChildPlan();
  startRouter(plan.capabilities).catch(reportStartupFailure);
} catch (error) {
  if (!(error instanceof LiveRefusal)) reportStartupFailure(error);
  process.stderr.write(`${refusalLineOf(error)}\n`);
  process.exit(2);
}
