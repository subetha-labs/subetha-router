/**
 * block の時刻の順の規則（タスク P-T14b の b1。`docs/mainnet-public-i1-tasks.md`「P-T14b の設計と小分け」）。
 *
 * 実測（P-T14a）: Base は 1 秒に 5 block で、続く正規の block が同じ時刻を持つ。規則は「高さが上なら時刻は減らない」。
 * 残す検査: 同じ高さの block は全ての欄が同じ、同じ hash は同じ高さ、隣り合う block の親の hash、authorization の有効な時間。
 *
 * ここは観測の帳簿（`ObservationLedger`）を直接に見る。帳簿は 1 つで、起動の復旧と生きた束縛の両方が同じ 2 つの口（`block`・`ownBlock`）を
 * 通る。2 つの道を通した試験は `evm-facilitator-mainnet-recovery.test.ts` と `evm-facilitator-mainnet-send.test.ts` にある。
 */
import { describe, expect, test } from "vitest";

import { ObservationLedger, OwnPlacements, withinAuthorizationWindow, type EvidenceBlock } from "../../tools/evm-facilitator.js";

const T0 = 1_800_000_000n;
const hashOf = (n: bigint, salt = 0): string => `0x${(n * 16n + BigInt(salt)).toString(16).padStart(64, "0")}`;
/** 高さ `n`、時刻 `timestamp` の block。親の hash は 1 つ下の高さの（salt 0 の）block。 */
const blockOf = (n: bigint, timestamp: bigint, patch: Partial<EvidenceBlock> = {}): EvidenceBlock => ({ number: n, hash: hashOf(n), parentHash: hashOf(n - 1n), timestamp, ...patch });

/** 帳簿の 2 つの口。`block` は 1 つの判断の中の観測、`ownBlock` は要求をまたいで覚える自分の receipt の block。 */
const DOORS = [
  ["block（1 つの判断の中の観測）", (ledger: ObservationLedger, b: EvidenceBlock) => ledger.block(b)],
  ["ownBlock（要求をまたぐ自分の block）", (ledger: ObservationLedger, b: EvidenceBlock) => ledger.ownBlock(b)],
] as Array<[string, (ledger: ObservationLedger, b: EvidenceBlock) => boolean]>;

describe.each(DOORS)("時刻の順: %s", (_label, put) => {
  const all = (blocks: EvidenceBlock[]): boolean[] => {
    const ledger = new ObservationLedger();
    return blocks.map((b) => put(ledger, b));
  };

  test("続く 2 つの block（N、N+1）が同じ時刻 → 受ける", () => {
    expect(all([blockOf(100n, T0), blockOf(101n, T0)])).toEqual([true, true]);
  });

  test("同じ時刻が 5 つ続き、次の秒にも 5 つ続く（1 秒に 5 block）→ 全て受ける", () => {
    const blocks = Array.from({ length: 10 }, (_, i) => blockOf(100n + BigInt(i), T0 + BigInt(Math.floor(i / 5))));
    expect(all(blocks)).toEqual(blocks.map(() => true));
  });

  test("離れた高さ（N と N+40）が同じ時刻・1 秒だけ後 → 受ける（高さ 1 つに 1 秒を求めない）", () => {
    expect(all([blockOf(100n, T0), blockOf(140n, T0)])).toEqual([true, true]);
    expect(all([blockOf(100n, T0), blockOf(140n, T0 + 1n)])).toEqual([true, true]);
  });

  test("観測の順が逆（高い block が先、低い block が後）でも、同じ時刻・前の時刻の低い block は受ける", () => {
    expect(all([blockOf(101n, T0), blockOf(100n, T0)])).toEqual([true, true]);
    expect(all([blockOf(140n, T0 + 3n), blockOf(100n, T0)])).toEqual([true, true]);
    expect(all([blockOf(105n, T0), blockOf(103n, T0), blockOf(104n, T0), blockOf(102n, T0)])).toEqual([true, true, true, true]);
  });

  test("続く block（N+1）の時刻が N より前 → 拒む", () => {
    expect(all([blockOf(100n, T0), blockOf(101n, T0 - 1n)])).toEqual([true, false]);
  });

  test("離れた高さ（N+40）の時刻が N より前 → 拒む", () => {
    expect(all([blockOf(100n, T0), blockOf(140n, T0 - 1n)])).toEqual([true, false]);
  });

  test("観測の順が逆: 後から見た低い block の時刻が、先に見た高い block より後 → 拒む", () => {
    expect(all([blockOf(101n, T0), blockOf(100n, T0 + 1n)])).toEqual([true, false]);
    expect(all([blockOf(140n, T0), blockOf(100n, T0 + 1n)])).toEqual([true, false]);
  });

  test("同じ時刻が続く中で、1 つだけ時刻が戻る → その block を拒む", () => {
    expect(all([blockOf(100n, T0), blockOf(101n, T0), blockOf(102n, T0), blockOf(103n, T0 - 1n)])).toEqual([true, true, true, false]);
    // 間の block（N+1）を後から見て、両隣より後の時刻・前の時刻。
    expect(all([blockOf(100n, T0), blockOf(102n, T0), blockOf(101n, T0 + 1n)])).toEqual([true, true, false]);
    expect(all([blockOf(100n, T0), blockOf(102n, T0), blockOf(101n, T0 - 1n)])).toEqual([true, true, false]);
  });

  test("隣り合う block の親の hash: 同じ時刻でも、N+1 の親の hash が N の hash でなければ拒む（観測の順が逆でも）", () => {
    const wrongParent = `0x${"cb".repeat(32)}`;
    expect(all([blockOf(100n, T0), blockOf(101n, T0, { parentHash: wrongParent })])).toEqual([true, false]);
    expect(all([blockOf(101n, T0, { parentHash: wrongParent }), blockOf(100n, T0)])).toEqual([true, false]);
    expect(all([blockOf(100n, T0), blockOf(101n, T0 + 1n, { parentHash: wrongParent })])).toEqual([true, false]);
  });

  test("同じ高さの 2 つの観測: 全ての欄が同じなら受け、欄が 1 つでも違えば拒む（時刻・hash・親の hash）", () => {
    expect(all([blockOf(100n, T0), blockOf(100n, T0)])).toEqual([true, true]);
    expect(all([blockOf(100n, T0), blockOf(100n, T0 + 1n)])).toEqual([true, false]);
    expect(all([blockOf(100n, T0), blockOf(100n, T0, { hash: hashOf(100n, 1) })])).toEqual([true, false]);
    expect(all([blockOf(100n, T0), blockOf(100n, T0, { parentHash: hashOf(99n, 1) })])).toEqual([true, false]);
  });

  test("同じ hash が違う高さに現れる → 拒む（時刻が同じでも、後でも）", () => {
    expect(all([blockOf(100n, T0), blockOf(102n, T0, { hash: hashOf(100n) })])).toEqual([true, false]);
    expect(all([blockOf(100n, T0), blockOf(102n, T0 + 2n, { hash: hashOf(100n) })])).toEqual([true, false]);
    expect(all([blockOf(102n, T0, { hash: hashOf(100n) }), blockOf(100n, T0)])).toEqual([true, false]);
  });
});

describe("時刻の順: 要求をまたぐ自分の block（共有の置き場へ戻した後）", () => {
  /** 1 件目の判断で `first` を置いて共有へ戻し、2 件目の判断で `second` を置く。 */
  const across = (first: EvidenceBlock, second: EvidenceBlock): boolean => {
    const shared = new OwnPlacements();
    const one = new ObservationLedger(shared);
    expect(one.ownBlock(first)).toBe(true);
    expect(one.commitTo(shared)).toBe(true);
    return new ObservationLedger(shared).ownBlock(second);
  };

  test("前の要求の block N と、次の要求の block N+1 が同じ時刻 → 受ける", () => {
    expect(across(blockOf(100n, T0), blockOf(101n, T0))).toBe(true);
  });
  test("前の要求の block N と、次の要求の離れた block N+40 が同じ時刻 → 受ける", () => {
    expect(across(blockOf(100n, T0), blockOf(140n, T0))).toBe(true);
  });
  test("次の要求の block の時刻が、前の要求の低い block より前 → 拒む", () => {
    expect(across(blockOf(100n, T0), blockOf(101n, T0 - 1n))).toBe(false);
    expect(across(blockOf(100n, T0), blockOf(140n, T0 - 1n))).toBe(false);
  });
  test("次の要求の block が同じ高さで欄が違う・同じ hash で高さが違う → 拒む", () => {
    expect(across(blockOf(100n, T0), blockOf(100n, T0 + 1n))).toBe(false);
    expect(across(blockOf(100n, T0), blockOf(102n, T0, { hash: hashOf(100n) }))).toBe(false);
  });
  test("並んだ 2 つの判断が、同じ時刻の続く block をそれぞれ戻す → 両方とも戻せる。時刻が戻る方は戻せない", () => {
    const shared = new OwnPlacements();
    const a = new ObservationLedger(shared);
    const b = new ObservationLedger(shared);
    const c = new ObservationLedger(shared);
    expect(a.ownBlock(blockOf(100n, T0))).toBe(true);
    expect(b.ownBlock(blockOf(101n, T0))).toBe(true);
    expect(c.ownBlock(blockOf(102n, T0 - 1n))).toBe(true);
    expect(a.commitTo(shared)).toBe(true);
    expect(b.commitTo(shared)).toBe(true);
    expect(c.commitTo(shared)).toBe(false);
  });
});

describe("authorization の有効な時間の境（変えていない: validAfter < 時刻 < validBefore）", () => {
  const window = { validAfter: T0 - 10n, validBefore: T0 + 10n };
  test.each([
    ["時刻 = validAfter", T0 - 10n, false],
    ["時刻 = validAfter + 1", T0 - 9n, true],
    ["時刻 = validBefore − 1", T0 + 9n, true],
    ["時刻 = validBefore", T0 + 10n, false],
    ["時刻 < validAfter", T0 - 11n, false],
    ["時刻 > validBefore", T0 + 11n, false],
  ] as Array<[string, bigint, boolean]>)("%s → %s", (_label, timestamp, expected) => {
    expect(withinAuthorizationWindow(timestamp, window)).toBe(expected);
  });
});
