/** 手元の通しの facilitator の子（**試験専用**。タスク P-T14b の b4）。合成の道: 合成の承認の記録・種から求めた鍵・loopback だけに届く差し替え。 */
import { StartupError } from "../../../tools/evm-facilitator.js";
import { syntheticLiveFacilitatorChildOptions } from "../../live/child.js";
import { runLiveFacilitatorChild } from "../../live/facilitator-run.js";
import { startBaseSepoliaShapeFacilitatorForTest } from "../mainnet-shape-84532-factory.js";
import { demoApprovalRecord, demoHooks, demoSeed, LIVE_DEMO_SCRIPTS } from "./shared.js";

runLiveFacilitatorChild(
  (out) =>
    syntheticLiveFacilitatorChildOptions(
      {
        env: process.env,
        mainScript: process.argv[1],
        allowedMainScripts: [LIVE_DEMO_SCRIPTS.facilitator],
        approvalRecord: demoApprovalRecord(),
        seed: demoSeed(),
        hooks: demoHooks(),
      },
      out,
    ),
  { start: startBaseSepoliaShapeFacilitatorForTest, isStartupError: (error) => error instanceof StartupError },
);
