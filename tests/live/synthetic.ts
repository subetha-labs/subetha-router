/**
 * 合成の道の鍵（タスク P-T14b の b4。レビュー 1 回目の後）。**合成の道（差し込んだ承認の記録を受ける道）は、鍵を読む口を持たない**:
 * 鍵は、渡された種から、ここの決まった式で求めたものだけ。入口の合成の道は鍵のファイルを開かず、子の合成の道は、env の鍵が
 * 「種から求めた鍵」と同じでなければ拒む。したがって、合成の道を本物の鍵で動かすことはできない（形の上で）。
 * 種は試験が作る乱数。式は公開なので、この鍵に本物の資金を置いてはいけない（置く理由も無い: 合成の道は loopback の外へ出られない）。
 *
 * **合成の道が保証することと、信頼に依ること**（レビュー 3 回目の後）:
 * - 保証する（形の上で。この module と、合成の道の入口・子・組み立てが確かめる）:
 *   (a) 鍵は、種から求めた合成の鍵だけ（本物の鍵を読む口が無く、ほかの鍵は拒む）。
 *   (b) 合成の道の module が**自分で作る** transport は、行き先の差し替えが必須で、`127.0.0.1` の外を返したら接続の前に止まる
 *       （`syntheticLoopbackHooksOf`。loopback を許す指定には変えられない）。
 *   (c) 合成の道が起動する・合成の道として実行できるファイルは、`tests/fixtures/` の下だけ（`assertSyntheticScripts`）。本物の入口と子
 *       （`tests/live/` の実行ファイル）を、合成の承認の記録で動かす道は無い。
 * - 信頼に依る（保証しない）: `tests/fixtures/` の下の実行ファイルと、入口に渡す「子の起動の代わり」（`compose`）は、**試験のコードそのもの**。
 *   それらが何をするか（たとえば、合成の道を通さずに自分で接続する）は、ここでは縛れない。隔離は「リポジトリの `tests/fixtures/` の
 *   コードが、合成の道の口だけを使う」ことに依る（手元の通しの部品は、そう書いてあり、`tools/`・`src/` と本物の実行ファイルからは届かない:
 *   `tests/unit/mainnet-live-boundary.test.ts`）。合成の承認の記録は、本物の承認ではない: 合成の道で通ったことは、本物の実行の承認を意味しない。
 */
import { createHash } from "node:crypto";

import type { DynamicTransportHooks } from "../../src/main.js";
import { LiveRefusal } from "./refusal.js";
import type { LiveKeys } from "./startup.js";

const SEED = /^[0-9a-f]{32}$/;

/** 種の形（32 桁の小文字の hex）。違えば `LiveRefusal("invocation", "synthetic_seed")`。 */
export function assertSyntheticSeed(seed: unknown): asserts seed is string {
  if (typeof seed !== "string" || !SEED.test(seed)) throw new LiveRefusal("invocation", "synthetic_seed");
}

/**
 * 合成の道が受ける実行ファイルの名前（リポジトリからの相対）: `tests/fixtures/` の下の、`..` を含まない名前だけ。
 * 違えば `LiveRefusal("invocation", "synthetic_scripts")`。
 */
export function assertSyntheticScripts(scripts: readonly unknown[]): void {
  for (const script of scripts) {
    if (typeof script !== "string" || !/^tests\/fixtures\/[A-Za-z0-9._/-]+$/.test(script) || script.split("/").includes("..")) throw new LiveRefusal("invocation", "synthetic_scripts");
  }
}

/**
 * 合成の道の transport の差し替え: 行き先の差し替え（`dialForTest`）が必須で、`127.0.0.1` の外を返したら接続の前に止める包みに替える。
 * 差し替えが無い・行き先の差し替えが無い時は `LiveRefusal("invocation", "synthetic_hooks")`。
 */
export function syntheticLoopbackHooksOf(hooks: unknown): DynamicTransportHooks {
  const record = typeof hooks === "object" && hooks !== null && !Array.isArray(hooks) ? (hooks as Record<string, unknown>) : undefined;
  const dial = record?.["dialForTest"];
  if (record === undefined || typeof dial !== "function") throw new LiveRefusal("invocation", "synthetic_hooks");
  const loopbackDial = (...args: unknown[]): unknown => {
    const to = (dial as (...a: unknown[]) => unknown)(...args);
    if (typeof to !== "object" || to === null || (to as Record<string, unknown>)["host"] !== "127.0.0.1") throw new LiveRefusal("transports", "synthetic_dial_not_loopback");
    return to;
  };
  return { ...(record as DynamicTransportHooks), dialForTest: loopbackDial as NonNullable<DynamicTransportHooks["dialForTest"]> };
}

/** 種から、買い手・Router・gas の合成の鍵を求める。 */
export function syntheticLiveKeysOf(seed: string): LiveKeys {
  assertSyntheticSeed(seed);
  const keyOf = (role: string): string => `0x${createHash("sha256").update(`subetha-live-synthetic-key|${role}|${seed}`, "utf8").digest("hex")}`;
  return { buyer: keyOf("buyer"), router: keyOf("router"), gas: keyOf("gas") };
}
