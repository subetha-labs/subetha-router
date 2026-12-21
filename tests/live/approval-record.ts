/**
 * P-T14c（Base Sepolia の実購入）の**承認の記録**（タスク P-T14b の b4）。リポジトリに置く、決まった場所の 1 つのファイル。
 *
 * **今は「未承認」**。この値のままでは、試験の入口（`entry.ts`）と 2 つの子（`router-child.ts`・`facilitator-child.ts`）は、鍵を読む前・transport を
 * 作る前に必ず拒む（`approval/not_approved`）。
 *
 * 書き換えるのは、オーナーが P-T14c を承認した時だけ（`docs/mainnet-public-i1-tasks.md` に承認の記録を書くのと同じ変更で）:
 * - `status` を `approved` に、`approvedOn` に承認の日付（`YYYY-MM-DD`）、`scopeSha256` に承認した範囲のファイルの sha256（小文字の hex）。
 * - `actions` は行いの種類ごとの承認。**購入（`purchase`）の承認は、接続・署名・送信の承認とは別**で、無ければ鍵を読む前に拒む。
 * - `funding` は記録だけ（入金は人が行う。入口は見ない）。
 * - `id` は承認ごとに新しい値。止めた後の再開は、新しい `id` と、止めた行の hash（`resumesStop`）を書いた新しい記録が要る。
 * 範囲のファイルそのものは、リポジトリに置かない。
 */
import type { LiveApprovalRecord } from "./approval.js";

export const LIVE_APPROVAL_RECORD: LiveApprovalRecord = Object.freeze({
  v: 1,
  task: "P-T14c",
  id: "unapproved",
  status: "unapproved",
  approvedOn: null,
  scopeSha256: null,
  actions: Object.freeze({ connect: false, buyerSign: false, routerSign: false, send: false, purchase: false }),
  funding: Object.freeze({ recorded: false, by: null, on: null }),
  resumesStop: null,
});
