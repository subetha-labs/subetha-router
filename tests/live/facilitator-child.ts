/**
 * P-T14c の facilitator の子（**実行ファイル**。タスク P-T14b の b4）。試験の入口（`entry.ts`）が起動する。直接に起動しても、承認の記録
 * （リポジトリの `approval-record.ts`。今は「未承認」）を自分で確かめ、env の指すファイルを開く前・鍵を読む前・transport を作る前に拒む。
 * 核は本物（b2 の 84532 の試験だけの factory）。送る側の transport と chain の読み取りは本物の部品（b3）だけ。
 * 本物の道（`realLiveFacilitatorChildOptions`）は出力の口だけを受ける: 承認の記録・親の検査・transport の差し替えを渡す口は無い。
 */
import { StartupError } from "../../tools/evm-facilitator.js";
import { startBaseSepoliaShapeFacilitatorForTest } from "../fixtures/mainnet-shape-84532-factory.js";
import { realLiveFacilitatorChildOptions } from "./child.js";
import { runLiveFacilitatorChild } from "./facilitator-run.js";

runLiveFacilitatorChild(realLiveFacilitatorChildOptions, { start: startBaseSepoliaShapeFacilitatorForTest, isStartupError: (error) => error instanceof StartupError });
