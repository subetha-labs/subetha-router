/**
 * 入口が立った後の進め方（タスク P-T14b の b5）。**入口（`entry-core.ts`）が返した `LiveRunning` だけを受ける**: 承認・範囲・数の記録・鍵・子は、
 * 入口が全ての検査を通した後のもの（この module は、承認の記録も鍵のファイルも読まない）。本物の入口（`entry.ts`）が、起動の成功の後に呼ぶ。
 *
 * - **確かめるだけの起動**（`MAINNET_LIVE_VERIFY_ONLY=1`。鍵も子も無い）: 数の記録の全ての試みについて、記録のファイルの形と数の記録との
 *   突き合わせを見て、成功した購入は開き直して確かめ直し（見届けの行が無ければ、2 つの取引の確定を block の hash で確かめる）、結果の 1 行と
 *   上限の表を出して終わる。**数の記録・印・記録のファイルに、何も書かない**（入口は、数の記録を読むだけの口で開く: 起動の行も足されない）。
 *   未決の予約があっても・数の記録が止めてあっても、この道に入る（照らし合わせ・再開は、しない）。結果の 1 行は、止めた理由（`stopped`）・
 *   実施を終えたか（`retired`）・未決の数（`unresolved`）・運用者の保留（`operatorHold`）・試みごとの結果（`results`）・全てが良いか（`clean`）。
 * - **ほかの起動では、最初に**: 数の記録の全ての試みを、記録のファイルと合わせる（`driver.startup`）。記録が無い・壊れている・数の記録と合わない時は、
 *   数の記録を止める。成功した購入は、開き直して確かめ直す（全ての輪・その試みの承認）。結果を 1 行出す（`startup`）。
 * - 照らし合わせだけの起動（未決がある）: 未決の試みを全て照らし合わせ、上限の表を出して終わる。
 * - 動いている起動: `MAINNET_LIVE_PURCHASES` の数（既定 0 = 買わない。立てて、上の確かめ直しと表だけ）だけ、購入を 1 件ずつ行う。
 *   1 件ごとに、結果の 1 行（試みの id・状態・止めた理由。注文の値・鍵・署名は出さない）と上限の表を出す。照らし合わせが済まない・拒まれた・
 *   止まった時は、そこで次を始めない。終わった後も、子は動いたまま（運用者が SIGINT で止める）。
 * - 注文の値は、1 件ごとに新しい乱数（32 byte）。試みの id は、起動の時刻と通し番号。
 * - 記録のファイルは、数の記録の隣の `records/`。
 */
import { randomBytes } from "node:crypto";
import path from "node:path";

import { liveDriverOf } from "./driver.js";
import type { LiveRunning } from "./entry-core.js";
import { LIVE_ENV } from "./env.js";

/** 見届け（確定）を待つ時間の既定（ms）。Base Sepolia の確定は十数分かかる。 */
export const LIVE_SETTLE_WAIT_MS = 40 * 60_000;
export const LIVE_SETTLE_POLL_MS = 5_000;

const say = (value: unknown): void => void process.stdout.write(`${typeof value === "string" ? value : JSON.stringify(value)}\n`);

/** この起動で行う購入の数（`MAINNET_LIVE_PURCHASES`。0〜99 の 10 進。無い・形が違えば 0）。 */
export function purchasesRequestedOf(raw: string | undefined): number {
  return raw !== undefined && /^[0-9]{1,2}$/.test(raw) ? Number(raw) : 0;
}

export async function runLivePurchases(live: LiveRunning): Promise<void> {
  const driver = liveDriverOf({ live, recordsDir: path.join(path.dirname(live.io.ledgerFile), "records"), settleWaitMs: LIVE_SETTLE_WAIT_MS, pollMs: LIVE_SETTLE_POLL_MS });
  if (live.mode === "verify") {
    // 読むだけ: 署名も送信も新しい試みも、照らし合わせも再開もしない。数の記録は 1 byte も変わらない。
    const results = await driver.verifyCompleted();
    const counts = live.ledger.counts();
    const state = driver.inspect();
    const ok = results.every((r) => r.ok);
    // `ok` は、試みごとの確かめが全て通ったこと。`clean` は、それに加えて、止めていない・未決が無い・運用者の保留が無いこと。
    say({ event: "verify_only", ok, clean: ok && state.stopped === null && state.unresolved === 0 && state.operatorHold === null, ...state, results, counts: { ...counts, gasWei: counts.gasWei.toString() } });
    say(driver.report().text);
    await live.close();
    return;
  }
  // 数の記録の全ての試みを、記録のファイルと合わせる。成功した購入は、開き直して確かめ直す。
  const startup = await driver.startup();
  say({ event: "startup", hold: startup ?? null });
  /**
   * **書けなかった時は、続けない**（レビュー 4 回目の M2・M3 (b)）: 止める行・実施を終える印・運用者の保留の印のどれかが、この起動で
   * 書けなかったら（道具の `inspect().notRecorded`）、どこで起きても（数え上げ・始める前・始めた後・待機に入る前の確かめ）、別の 1 行
   * `{"event":"ended","reason":"…"}` を出し、入口を閉じて、終了の符号 1 で終える。待機にも、次の購入にも進まない。
   */
  const endIfNotRecorded = async (): Promise<void> => {
    const reason = driver.inspect().notRecorded;
    if (reason === null) return;
    say(driver.report().text);
    say({ event: "ended", reason });
    try {
      await live.close();
    } catch {
      // 閉じられなくても、下で終える（知らせる行は、もう出してある）。
    }
    // 出した行が、出力の先（pipe でも）に渡り切るのを待ってから終える（レビュー 5 回目の should-fix: 運用者の手順は、この出力に頼る）。
    await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
    // 閉じた後に残る待ち（子の見張りなど）で、プロセスが生き続けないようにする: ここで終える。
    process.exit(1);
  };
  if (live.mode === "reconcile") {
    // 起動の数え上げが何かを拒んだ（実施を終える理由で止めた・止める行が書けなかった・数の記録が読めない）後は、**照らし合わせに入らない**
    // （レビュー 3 回目の M2: 拒んだ記録に、結果の行も記録の書き換えも起こさない）。再開できる理由（gas の越え）で止まっているだけなら、
    // 証拠での立ち直りは続ける（1 件ずつ、照らし合わせ自身が、先に記録を突き合わせる）。
    const skipped = driver.inspect().retired || startup?.startsWith("stop_not_recorded:") === true ? "startup_rejected" : undefined;
    if (skipped !== undefined) {
      say({ event: "reconcile_only", skipped, outcomes: [], unresolved: live.ledger.unresolved().length });
      await endIfNotRecorded();
      say(driver.report().text);
      await live.close();
      return;
    }
    const outcomes = await driver.settleAll(0);
    say({ event: "reconcile_only", outcomes: outcomes.map((o) => ({ attempt: o.attempt, status: o.status, purchase: o.purchase, stop: o.stop ?? null, ledgerRefused: o.ledgerRefused ?? [] })), unresolved: live.ledger.unresolved().length });
    await endIfNotRecorded();
    say(driver.report().text);
    await live.close();
    return;
  }
  // 動く起動で、数え上げが書けなかった時は、下で購入を 1 件も始めず（`startup` が理由を返している）、待機に入る前の確かめの所で終える。
  const port = Number(new URL(live.running.entryUrl).port);
  say({ event: "listening", port, routerPort: live.running.routerPort, ...(live.running.facilitatorPort === undefined ? {} : { facilitatorPort: live.running.facilitatorPort }) });
  const wanted = startup === undefined ? purchasesRequestedOf(process.env[LIVE_ENV.purchases]) : 0;
  const run = Date.now().toString(36);
  for (let index = 1; index <= wanted; index += 1) {
    const attempt = `p-${run}-${String(index)}`;
    const outcome = await driver.purchase({ attempt, orderId: randomBytes(32).toString("hex") });
    say({ event: "purchase", attempt, status: outcome.status ?? null, purchase: outcome.purchase ?? null, refused: outcome.refused ?? null, stop: outcome.stop ?? null, links: (outcome.links ?? []).map((l) => `${l.link}:${l.state}`), ledgerRefused: outcome.ledgerRefused ?? [], notRecorded: outcome.notRecorded ?? null });
    say(driver.report().text);
    // 照らし合わせが済んだ成功だけが、次へ進める（書けなかった購入は、成功ではない: 次を始めない）。
    if (outcome.status !== "reconciled") break;
  }
  // 待機に入る前の確かめ。**書けなかった時は、待機に入らずに終える**: 数え上げで・始める前に・始めた後に書けなかった時も、この確かめ
  // 自身が書けなかった時も、ここを通る（凍った道具の `hold` は、何も書かずに、書けなかったことを返す）。
  const hold = (await driver.hold()) ?? null;
  await endIfNotRecorded();
  say({ event: "idle", hold });
  say(driver.report().text);
}
