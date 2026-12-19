/**
 * 後戻りを見張る単調な時計（設計 §3、タスク P-T6）。段の期限を作る・比べる読みを全てこれに通す。
 *
 * - 読むたびに、前に読んだ値より小さくないこと（と有限であること）を確かめる。小さければ「壊れた」と固定し、以後は値を返さない（`undefined`）。
 *   解くのは作り直し（再起動・操作のやり直し）だけ。
 * - 1 つの操作（起動の検査・停止の解除の確かめ・core の全体・読み手の全体）につき 1 つを作り、その操作の全ての読みで共有する。
 */
export interface TrackedMonotonicClock {
  /** 今の値。後戻りを見た後は `undefined`。 */
  read(): number | undefined;
  /** 後戻りを見たか。 */
  readonly broken: boolean;
}

/** `raw` を見張る時計を作る。`onBreak` は初めて後戻りを見た時に 1 度だけ呼ぶ。 */
export function trackedMonotonicClockOf(raw: () => number, onBreak?: () => void): TrackedMonotonicClock {
  let last = Number.NEGATIVE_INFINITY;
  let broken = false;
  return Object.freeze({
    read(): number | undefined {
      const at = raw();
      if (!broken && (!Number.isFinite(at) || at < last)) {
        broken = true;
        onBreak?.();
      }
      if (broken) return undefined;
      last = at;
      return at;
    },
    get broken(): boolean {
      return broken;
    },
  });
}

/** 期限 `deadlineAt` を過ぎたか（後戻りを見た後は常に過ぎた扱い）。 */
export function pastDeadlineOn(clock: TrackedMonotonicClock, deadlineAt: number): boolean {
  const at = clock.read();
  return at === undefined || !(at <= deadlineAt);
}
