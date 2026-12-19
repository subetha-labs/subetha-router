/**
 * **P-T14c（Base Sepolia の実購入）の試験の入口**（実行ファイル。タスク P-T14b の b4。表の `tools/mainnet-shape-testnet.ts` に当たる。置き場所は `tests/` の下）。
 *
 *   node --import tsx tests/live/entry.ts
 *
 * **今は必ず拒む**: リポジトリの承認の記録（`approval-record.ts`）が「未承認」なので、起動の順の (2) で、env の指すファイルを開く前・鍵を読む前・
 * transport を作る前に止まる（`live entry refused: approval/not_approved`、終了 2）。承認の記録を書き換えるのは、オーナーが P-T14c を承認した時だけ。
 *
 * 起動の順は `startup.ts`、env の名前は `env.ts`、範囲のファイルの形は `scope.ts`（見本は `scope.example.json`）、数の記録は `ledger.ts`、
 * 許しは `permit.ts`、門は `gate.ts`。本物の道（`runRealLiveEntry`）は引数を受けない: 承認の記録・鍵の読み方・子の起動・transport の差し替えを
 * 渡す口は、このファイルにも、その関数にも無い。`tools/`・`src/` は、このディレクトリの何も import しない
 * （`tests/unit/mainnet-live-boundary.test.ts` で固定する）。
 */
import { runRealLiveEntry } from "./entry-core.js";
import { refusalLineOf } from "./refusal.js";

runRealLiveEntry().then(
  (live) => {
    if (live.mode === "reconcile") {
      // 未決の予約がある: 照らし合わせだけの起動（鍵なし・子なし・買い手の口なし）。照らし合わせの道具は b5。
      process.stdout.write(`${JSON.stringify({ event: "reconcile_only", unresolved: live.ledger.unresolved().length })}\n`);
      return;
    }
    // 購入の流れ・買い手の道具・照らし合わせは b5（`live.attempts`・`live.guarded`・`live.running` を使う）。ここは立てて待つだけ。
    const port = Number(new URL(live.running.entryUrl).port);
    process.stdout.write(`${JSON.stringify({ event: "listening", port, routerPort: live.running.routerPort, ...(live.running.facilitatorPort === undefined ? {} : { facilitatorPort: live.running.facilitatorPort }) })}\n`);
  },
  (error: unknown) => {
    process.stderr.write(`${refusalLineOf(error)}\n`);
    process.exit(2);
  },
);
