/**
 * facilitator の子のプロセスの形（タスク P-T14b の b4）: 拒否は固定の 1 行で 2、核の起動の断りは本番と同じ形の 1 行で 1、SIGTERM で drain して 0。
 * 本物の実行ファイル（`facilitator-child.ts`）と、手元の通しの子（`tests/fixtures/` の下）が同じこの関数を使う。違いは、選択肢を作る関数だけ
 * （本物の道 `realLiveFacilitatorChildOptions` か、合成の道 `syntheticLiveFacilitatorChildOptions`: `child.ts`）。
 */
import type { CliOutput } from "../../tools/evm-facilitator.js";
import type { RunningMainnetFacilitator } from "../../tools/evm-facilitator-mainnet.js";
import type { LiveFacilitatorChildOptions } from "./child.js";
import { LiveRefusal, refusalLineOf } from "./refusal.js";

export interface LiveFacilitatorRunDeps {
  /** 84532 の試験だけの factory（listen つき）。 */
  readonly start: (options: LiveFacilitatorChildOptions) => Promise<RunningMainnetFacilitator>;
  readonly isStartupError: (error: unknown) => boolean;
}

export function runLiveFacilitatorChild(optionsOf: (out: CliOutput) => LiveFacilitatorChildOptions, run: LiveFacilitatorRunDeps): void {
  const out: CliOutput = { stdout: (text: string) => void process.stdout.write(text), stderr: (text: string) => void process.stderr.write(text) };
  let options: LiveFacilitatorChildOptions;
  try {
    options = optionsOf(out);
  } catch (error) {
    process.stderr.write(`${refusalLineOf(error)}\n`);
    process.exit(error instanceof LiveRefusal ? 2 : 1);
  }
  run.start(options).then(
    (running) => {
      process.on("SIGTERM", () => {
        running.close().then(
          () => {
            process.stderr.write("facilitator drain: complete\n");
            process.exit(0);
          },
          () => process.exit(1),
        );
      });
    },
    (error: unknown) => {
      // 核の起動の断り（決まった符号の文だけ）。ほかの失敗は符号だけ。
      process.stderr.write(`evm-facilitator-mainnet: ${run.isStartupError(error) && error instanceof Error ? error.message : "internal_error"}\n`);
      process.exit(1);
    },
  );
}
