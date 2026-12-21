/**
 * **実施を終える印**（b5・レビュー 3 回目の should-fix）。
 *
 * 数の記録は、止まった後に 2 つ目の止める行を受けない（`ledger.ts`）。再開できる理由（gas の実費が予約を越えた）で止まっている間に、
 * 実施を終える理由（食い違い・記録が合わない…）が見つかった時、その理由を、ここの印のファイルに残す。印がある間:
 *
 * - 道具は、止めた理由として、印の理由を返す（上限の表も「終えた」）。
 * - 入口は、止めた行を名指す新しい承認でも、数の記録を開かない（`ledger_retired`: `entry-core.ts` の `resumable`）。
 *
 * 読めない印・形の違う印は、**終える側**に倒す（`UNREADABLE_RETIREMENT`）。印が無いことだけが「終えていない」。
 * 印を消すこと・印の無い古い写しに戻すことは、手元の保存先を信頼する前提の外（task 書の「受け入れた限界」）。
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { writeFileAtomic } from "./durable-write.js";

export interface RetirementMarker {
  readonly reason: string;
  /** 印を書いた時に効いていた、止めた行の hash。 */
  readonly stopHash: string;
}

export const UNREADABLE_RETIREMENT: RetirementMarker = { reason: "retirement_marker_unreadable", stopHash: "unreadable" };

const REASON = /^[a-z0-9_]{1,64}$/;
const HASH = /^[0-9a-f]{64}$/;

/** 印のファイルの場所（数の記録の隣の `records/retirement.json`）。 */
export function retirementFileOf(ledgerFile: string): string {
  return path.join(path.dirname(ledgerFile), "records", "retirement.json");
}

/** 印を読む。無ければ `undefined`。読めない・形が違えば `UNREADABLE_RETIREMENT`。 */
export function readRetirementMarker(file: string): RetirementMarker | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    return (error as { code?: unknown }).code === "ENOENT" ? undefined : UNREADABLE_RETIREMENT;
  }
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return UNREADABLE_RETIREMENT;
    const v = value as Record<string, unknown>;
    const keys = Object.keys(v).sort().join(",");
    if (keys !== "atMs,reason,stopHash,v" ||v["v"] !== 1 || typeof v["reason"] !== "string" || !REASON.test(v["reason"]) || typeof v["stopHash"] !== "string" || !HASH.test(v["stopHash"]) || !Number.isSafeInteger(v["atMs"])) return UNREADABLE_RETIREMENT;
    return { reason: v["reason"], stopHash: v["stopHash"] };
  } catch {
    return UNREADABLE_RETIREMENT;
  }
}

/**
 * 印を書く（別名に書いて fsync → rename → directory を fsync）。形の合わない理由は、決まった理由 `driver_stop` にする。
 * **投げたら、書けていない**（レビュー 4 回目の M3 (a)）: directory の fsync の失敗も同じ。rename が済んで印が読めても、呼ぶ側は「書けた」と
 * してはいけない（次に落ちた時に、印が残る保証が無い）。`write` = 書き方（試験が、失敗する書き方を渡す）。
 */
export function writeRetirementMarker(file: string, marker: RetirementMarker, atMs: number, write: (file: string, text: string) => void = writeFileAtomic): void {
  write(file, `${JSON.stringify({ v: 1, reason: retirementReasonOf(marker.reason), stopHash: marker.stopHash, atMs })}\n`);
}

/** 印・記録に残す理由の形（合わなければ、決まった理由）。 */
export function retirementReasonOf(reason: string): string {
  return REASON.test(reason) ? reason : "driver_stop";
}

/** 試みの記録の `retirementPending` の欄を読む（形が違えば `UNREADABLE_RETIREMENT`）。 */
export function retirementPendingOf(value: unknown): RetirementMarker {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return UNREADABLE_RETIREMENT;
  const v = value as Record<string, unknown>;
  if (Object.keys(v).sort().join(",") !== "reason,stopHash" || typeof v["reason"] !== "string" || !REASON.test(v["reason"]) || typeof v["stopHash"] !== "string" || !HASH.test(v["stopHash"])) return UNREADABLE_RETIREMENT;
  return { reason: v["reason"], stopHash: v["stopHash"] };
}

/**
 * **実施を終える理由が残っているか**（レビュー 4 回目の M2）。残し方は 2 つで、どちらかがあれば、終える側:
 *
 * 1. 印（`retirement.json`）。
 * 2. 試みの記録（`records/<試み>.json`）の `retirementPending` の欄。道具は、印を書く**前**に、その試みの記録に、理由と止めた行の hash を
 *    残す（別のファイルへの、独立した書き込み）。印が書けなくても、こちらが残っていれば、入口は再開を受けない。
 *
 * 形の違う欄は、終える側。**読めない・JSON として読めない `.json` のファイルも、終える側**（`UNREADABLE_RETIREMENT`。レビュー 5 回目の M1）:
 * 入口は、再開の承認を受けない（`ledger/ledger_retired`。数の記録には何も書かない）。読めるようになれば、次の起動は、中身で決める。
 *
 * `unreadable = "skip"` は、**開いた後の道具だけ**が使う: 読めない試みの記録は、道具自身の数え上げが、数の記録に残る止める行
 * （`purchase_record_malformed`・`purchase_record_missing`）で止める（手元の読みの失敗を、残らない「終えた」にしない）。再開を決める所
 * （入口）は、既定の `"retire"`。止まった数の記録は、入口の再開を通らずには開かないので、道具が見落としても、再開にはつながらない。
 */
export function retirementSignalOf(recordsDir: string, unreadable: "retire" | "skip" = "retire"): RetirementMarker | undefined {
  const marker = readRetirementMarker(path.join(recordsDir, "retirement.json"));
  if (marker !== undefined) return marker;
  let names: string[];
  try {
    names = readdirSync(recordsDir).filter((name) => name.endsWith(".json")).sort();
  } catch (error) {
    return (error as { code?: unknown }).code === "ENOENT" ? undefined : UNREADABLE_RETIREMENT;
  }
  for (const name of names) {
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(path.join(recordsDir, name), "utf8"));
    } catch {
      // 読めない・JSON として読めない: その記録に、理由が残っているかもしれない。**終える側**（レビュー 5 回目の M1。一時の読みの失敗で、
      // 2 つ目の残し方を見落とさない）。
      if (unreadable === "skip") continue;
      return UNREADABLE_RETIREMENT;
    }
    if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, "retirementPending")) return retirementPendingOf((value as Record<string, unknown>)["retirementPending"]);
  }
  return undefined;
}
