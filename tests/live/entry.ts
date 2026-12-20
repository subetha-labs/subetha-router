/**
 * **P-T14c（Base Sepolia の実購入）の試験の入口**（実行ファイル。タスク P-T14b の b4。表の `tools/mainnet-shape-testnet.ts` に当たる。置き場所は `tests/` の下）。
 *
 *   node --import tsx tests/live/entry.ts
 *
 * **今は必ず拒む**: リポジトリの承認の記録（`approval-record.ts`）が「未承認」なので、起動の順の (2) で、env の指すファイルを開く前・鍵を読む前・
 * transport を作る前に止まる（`live entry refused: approval/not_approved`、終了 2）。承認の記録を書き換えるのは、オーナーが P-T14c を承認した時だけ。
 * 拒む順は、起動の設定が先: 設定の無い、裸の起動（上の 1 行だけ）は、起動の符号で拒む（例: `live entry refused: invocation/facilitator_port`）。
 * `approval/not_approved` は、起動の設定が全てそろっている時の拒否。
 *
 * 起動の順は `startup.ts`、env の名前は `env.ts`、範囲のファイルの形は `scope.ts`（見本は `scope.example.json`）、数の記録は `ledger.ts`、
 * 許しは `permit.ts`、門は `gate.ts`。本物の道（`runRealLiveEntry`）は引数を受けない: 承認の記録・鍵の読み方・子の起動・transport の差し替えを
 * 渡す口は、このファイルにも、その関数にも無い。`tools/`・`src/` は、このディレクトリの何も import しない
 * （`tests/unit/mainnet-live-boundary.test.ts` で固定する）。
 */
import { runLivePurchases } from "./driver-run.js";
import { runRealLiveEntry } from "./entry-core.js";
import { refusalLineOf } from "./refusal.js";

runRealLiveEntry().then(
  // 起動の検査が全て通った後だけ: 照らし合わせ・購入・上限の表（b5 の `driver-run.ts`。入口が返したものだけを受ける）。
  (live) => runLivePurchases(live),
  (error: unknown) => {
    process.stderr.write(`${refusalLineOf(error)}\n`);
    process.exit(2);
  },
).catch((error: unknown) => {
  // 進め方の中の思いがけない失敗: 名前だけを出して終わる（値は出さない）。数の記録は、次の起動が照らし合わせる。
  process.stderr.write(`live driver failed: ${error instanceof Error ? error.name : "error"}\n`);
  process.exit(1);
});
