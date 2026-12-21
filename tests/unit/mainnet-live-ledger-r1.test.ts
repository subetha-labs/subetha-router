/**
 * 数の記録（`tests/live/ledger.ts`）の、b4 のレビュー 1 回目の後に足した決まり（タスク P-T14b の b4）。
 *
 * - 排他はファイルそのもの（inode）に対して取る。symlink・hard link の別名と、差し替えを拒む。無い記録を開き直しで作らない。
 *   読み直しと追記は同じ descriptor（開いた後に道の名前を差し替えても、別のファイルに書かない）。
 * - どれかの上限に達したら、新しい購入の試みを始めない（予約済みの試みの残りの行いは、その種類の上限の内で進められる）。
 * - gas の実費が予約を越えたら、実費を記録して、残る形で止める。
 * - 許しを出した記録（`grant`）: 予約の後・1 回だけ・この起動の予約にだけ。
 * - 起動の行は、持ち主のプロセスの pid を持つ。
 */
import { createHash } from "node:crypto";
import { fsyncSync, writeSync, linkSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync, copyFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

const B = "b".repeat(64);

import { initCountLedger, LedgerRefusal, ledgerHeldByAnotherProcess, ledgerHolderPidOf, openCountLedger, readLedgerView, type CountLedger, type LedgerIdentity, type LedgerKind, type LedgerLimits } from "../live/ledger.js";
import { runToExit, startListening, type Listening } from "../fixtures/loopback.js";

vi.setConfig({ testTimeout: 60_000 });

const CHILD = "tests/fixtures/mainnet-live-demo/ledger-child.ts";
const LIMITS: LedgerLimits = { maxSuccesses: 3, maxAttempts: 6, maxBuyerSignatures: 2, maxRouterSignatures: 2, maxSends: 2, maxGasSpendWei: "500" };
const ID: LedgerIdentity = { scopeSha256: "a".repeat(64), approvalId: "approval-1", limits: LIMITS };

const dirs: string[] = [];
const open: CountLedger[] = [];
const children: Listening[] = [];

function freshDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "live-ledger-r1-"));
  dirs.push(dir);
  return dir;
}
function fresh(identity: LedgerIdentity = ID): string {
  const file = path.join(freshDir(), "counts.ndjson");
  initCountLedger(file, identity);
  return file;
}
function opened(file: string, identity: LedgerIdentity = ID): CountLedger {
  const ledger = openCountLedger(file, identity);
  open.push(ledger);
  return ledger;
}
const codeOf = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    if (error instanceof LedgerRefusal) return error.limit === undefined ? error.code : `${error.code}:${error.limit}`;
    throw error;
  }
  return "no refusal";
};
const envOf = (file: string, steps: string[][], identity: LedgerIdentity = ID): Record<string, string> => ({ LEDGER_CHILD_FILE: file, LEDGER_CHILD_IDENTITY: JSON.stringify(identity), LEDGER_CHILD_STEPS: JSON.stringify(steps) });
const typesOf = (file: string): unknown[] => readFileSync(file, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { type: string }).type);

afterEach(async () => {
  for (const ledger of open.splice(0)) ledger.close();
  for (const child of children.splice(0)) await child.kill("SIGKILL").catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("排他はファイルそのもの（inode）", () => {
  test("lock は記録のファイルそのものに掛ける: 隣に別の lock のファイルを作らない", () => {
    const file = fresh();
    const ledger = opened(file);
    expect(readdirSync(path.dirname(file))).toEqual(["counts.ndjson"]);
    expect(codeOf(() => openCountLedger(file, ID))).toBe("ledger_locked");
    ledger.close();
    expect(ledgerHeldByAnotherProcess(file)).toBe(false);
  });

  test("symlink の別名では開けない・初期化できない（持ち主がいてもいなくても）。別名から「持たれているか」も読まない", () => {
    const file = fresh();
    const alias = path.join(path.dirname(file), "alias.ndjson");
    symlinkSync(file, alias);
    expect(codeOf(() => openCountLedger(alias, ID))).toBe("ledger_alias");
    expect(codeOf(() => initCountLedger(alias, ID))).toBe("ledger_exists");
    const dangling = path.join(path.dirname(file), "dangling.ndjson");
    symlinkSync(path.join(path.dirname(file), "nowhere.ndjson"), dangling);
    expect(codeOf(() => initCountLedger(dangling, ID))).toBe("ledger_exists");
    expect(existsSync(path.join(path.dirname(file), "nowhere.ndjson"))).toBe(false);
    const ledger = opened(file);
    expect(codeOf(() => openCountLedger(alias, ID))).toBe("ledger_alias");
    expect(ledgerHeldByAnotherProcess(alias)).toBe(false);
    expect(ledger.counts().unresolved).toBe(0);
  });

  test("hard link の別名があれば開けない（どちらの名前でも）。開いた後に別名ができたら、次の行は書かない", () => {
    const file = fresh();
    const alias = path.join(path.dirname(file), "alias.ndjson");
    linkSync(file, alias);
    expect(codeOf(() => openCountLedger(alias, ID))).toBe("ledger_alias");
    expect(codeOf(() => openCountLedger(file, ID))).toBe("ledger_alias");
    unlinkSync(alias);
    const ledger = opened(file);
    ledger.reserve("send", "s-1");
    linkSync(file, alias);
    const before = readFileSync(file, "utf8");
    expect(codeOf(() => ledger.reserve("send", "s-2"))).toBe("ledger_replaced");
    expect(readFileSync(file, "utf8")).toBe(before);
    // 以後は何もできない（別名を消しても）。
    unlinkSync(alias);
    expect(codeOf(() => ledger.result("send", "s-1", "succeeded"))).toBe("ledger_replaced");
  });

  test("別のプロセスが持っている記録は、symlink・hard link の別名からも開けない（実プロセス）", async () => {
    const file = fresh();
    const holder = await startListening(CHILD, [], envOf(file, [["open"], ["reserve", "send", "s-1"], ["hold"]]));
    children.push(holder);
    const before = readFileSync(file, "utf8");
    const symlink = path.join(path.dirname(file), "sym.ndjson");
    symlinkSync(file, symlink);
    const viaSymlink = await runToExit(CHILD, [], envOf(symlink, [["open"], ["reserve", "send", "s-2"]]));
    expect(viaSymlink.stdout).toBe("refused ledger_alias\n");
    const hard = path.join(path.dirname(file), "hard.ndjson");
    linkSync(file, hard);
    const viaHard = await runToExit(CHILD, [], envOf(hard, [["open"], ["reserve", "send", "s-2"]]));
    expect(["refused ledger_alias\n", "refused ledger_locked\n"]).toContain(viaHard.stdout);
    // 別の directory の hard link でも同じ（lock は inode に掛かっている）。
    const elsewhere = path.join(freshDir(), "elsewhere.ndjson");
    linkSync(file, elsewhere);
    const viaElsewhere = await runToExit(CHILD, [], envOf(elsewhere, [["open"], ["reserve", "send", "s-2"]]));
    expect(["refused ledger_alias\n", "refused ledger_locked\n"]).toContain(viaElsewhere.stdout);
    expect(readFileSync(file, "utf8")).toBe(before);
    // 持ち主が終わった後も、別名が残る間は誰も開けない（数が 2 つに分かれない）。
    await holder.kill("SIGKILL");
    const after = await runToExit(CHILD, [], envOf(hard, [["open"]]));
    expect(after.stdout).toBe("refused ledger_alias\n");
    expect(codeOf(() => openCountLedger(file, ID))).toBe("ledger_alias");
  });

  test("開いた後に、道の名前のファイルが差し替えられたら（別の inode）、次の行は書かない。消されても作り直さない", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("send", "s-1");
    const copy = path.join(path.dirname(file), "copy.ndjson");
    copyFileSync(file, copy);
    renameSync(copy, file);
    const replaced = readFileSync(file, "utf8");
    expect(codeOf(() => ledger.reserve("send", "s-2"))).toBe("ledger_replaced");
    expect(readFileSync(file, "utf8")).toBe(replaced);
    ledger.close();

    const file2 = fresh();
    const ledger2 = opened(file2);
    unlinkSync(file2);
    expect(codeOf(() => ledger2.reserve("send", "s-1"))).toBe("ledger_replaced");
    expect(existsSync(file2)).toBe(false);
    ledger2.close();
    expect(codeOf(() => openCountLedger(file2, ID))).toBe("ledger_missing");
    expect(existsSync(file2)).toBe(false);
  });

  test("普通のファイルでないもの（directory）は開けない", () => {
    const dir = freshDir();
    expect(codeOf(() => openCountLedger(dir, ID))).not.toBe("no refusal");
  });

  test("起動の行は持ち主の pid を持ち、持ち主が持っている間だけ読める", () => {
    const file = fresh();
    expect(ledgerHolderPidOf(file)).toBeUndefined();
    const ledger = opened(file);
    expect(ledgerHolderPidOf(file)).toBe(process.pid);
    ledger.close();
    // 行は残るが、「今の持ち主」は lock と合わせて見る（呼ぶ側が `ledgerHeldByAnotherProcess` と一緒に使う）。
    expect(ledgerHeldByAnotherProcess(file)).toBe(false);
    const alias = path.join(path.dirname(file), "alias.ndjson");
    symlinkSync(file, alias);
    expect(ledgerHolderPidOf(alias)).toBeUndefined();
  });
});

describe("どれかの上限に達したら、新しい試みを始めない", () => {
  const cases: [LedgerKind, string][] = [["buyer_sign", "buyer_signatures"], ["router_sign", "router_signatures"], ["send", "sends"]];
  test.each(cases)("%s が上限ちょうど: 新しい購入の予約を拒む。起動の判定（`limitReached`）も同じ", (kind, limit) => {
    const file = fresh();
    const ledger = opened(file);
    for (const id of ["a", "b"]) {
      ledger.reserve(kind, id);
      ledger.result(kind, id, "succeeded");
    }
    expect(ledger.limitReached()).toBe(limit);
    expect(ledger.exhausted()).toBe(true);
    expect(codeOf(() => ledger.reserve("purchase", "p-1"))).toBe(`limit_reached:${limit}`);
    // 1 つ手前（「行われなかった」と決着したものは数えない）なら始められる。
    const file2 = fresh();
    const ledger2 = opened(file2);
    ledger2.reserve(kind, "a");
    ledger2.result(kind, "a", "succeeded");
    ledger2.reserve(kind, "b");
    ledger2.result(kind, "b", "not_performed");
    expect(ledger2.limitReached()).toBeUndefined();
    expect(codeOf(() => ledger2.reserve("purchase", "p-1"))).toBe("no refusal");
  });

  test("gas が上限ちょうど: 新しい購入の予約を拒む。1 wei 手前なら始められる", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("gas", "g-1", 499n);
    ledger.result("gas", "g-1", "succeeded", 499n);
    expect(ledger.limitReached()).toBeUndefined();
    expect(codeOf(() => ledger.reserve("purchase", "p-1"))).toBe("no refusal");
    ledger.result("purchase", "p-1", "failed");
    ledger.reserve("gas", "g-2", 1n);
    expect(ledger.limitReached()).toBe("gas");
    expect(codeOf(() => ledger.reserve("purchase", "p-2"))).toBe("limit_reached:gas");
  });

  test("予約済みの試みは終えられる: 購入を予約した後、その試みの署名・送信・gas は、それぞれの上限の内で予約できる（最後の 1 件ずつ）", () => {
    const file = fresh();
    const ledger = opened(file);
    for (const kind of ["buyer_sign", "router_sign", "send"] as const) {
      ledger.reserve(kind, "old");
      ledger.result(kind, "old", "succeeded");
    }
    expect(codeOf(() => ledger.reserve("purchase", "p-1"))).toBe("no refusal");
    for (const kind of ["buyer_sign", "router_sign", "send"] as const) expect(codeOf(() => ledger.reserve(kind, "p-1")), kind).toBe("no refusal");
    expect(codeOf(() => ledger.reserve("gas", "p-1", 500n))).toBe("no refusal");
    // これで、どの種類も上限。次の試みは始まらない。
    ledger.result("purchase", "p-1", "succeeded");
    expect(ledger.limitReached()).not.toBeUndefined();
    expect(codeOf(() => ledger.reserve("purchase", "p-2"))).toMatch(/^limit_reached:/);
  });
});

describe("gas の実費が予約を越えた時", () => {
  test("結果: 実費を記録して、残る形で止める（以後、新しい予約・許しを拒む。開き直しも拒む。予約済みの行いの決着は書ける: 下の「止まった後」）", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("gas", "g-1", 100n);
    ledger.result("gas", "g-1", "succeeded", 101n);
    // 止めるのは、実費の行そのもの（別の `stop` の行は書かない: 2 つの書き込みの間で落ちる所が無い）。
    expect(typesOf(file).slice(-2)).toEqual(["reserve", "result"]);
    expect(ledger.counts().gasWei).toBe(101n);
    expect(codeOf(() => ledger.reserve("send", "s-1"))).toBe("ledger_stopped");
    ledger.close();
    expect(codeOf(() => openCountLedger(file, ID))).toBe("ledger_stopped");
  });

  test("照らし合わせ: 同じ（実費を記録して止める）。予約ちょうどの実費は止めない", () => {
    const file = fresh();
    const first = opened(file);
    first.reserve("gas", "g-1", 100n);
    first.reserve("gas", "g-2", 100n);
    first.result("gas", "g-2", "failed", 100n);
    first.close();
    const ledger = opened(file);
    expect(typesOf(file).at(-1)).toBe("open");
    ledger.reconcile("gas", "g-1", "succeeded", 250n);
    expect(typesOf(file).slice(-2)).toEqual(["open", "reconcile"]);
    expect(codeOf(() => ledger.reserve("send", "s-1"))).toBe("ledger_stopped");
    ledger.close();
    expect(codeOf(() => openCountLedger(file, ID))).toBe("ledger_stopped");
  });

  test("上限そのものを越える実費も、記録に残る（数は実費）", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("gas", "g-1", 500n);
    ledger.result("gas", "g-1", "succeeded", 900n);
    ledger.close();
    const rows = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows.at(-1)).toMatchObject({ type: "result", wei: "900" });
    expect(codeOf(() => openCountLedger(file, ID))).toBe("ledger_stopped");
  });

  test("落ちても止まったまま: 実費の行が disk に残った瞬間の写しを開き直すと、止まっている（実費の記録は 1 回の書き込み。後に続く行に頼らない）", () => {
    const file = fresh();
    const copy = path.join(path.dirname(file), "at-crash.ndjson");
    let appends = 0;
    let fsyncs = 0;
    let armed = false;
    const io = {
      append: (fd: number, text: string): void => {
        if (armed) appends += 1;
        writeSync(fd, text);
      },
      fsync: (fd: number): void => {
        fsyncSync(fd);
        // 実費の行の fsync が戻った瞬間（ここで落ちた、と見立てる）の中身を取っておく。
        if (armed) {
          fsyncs += 1;
          if (fsyncs === 1) copyFileSync(file, copy);
        }
      },
    };
    const ledger = openCountLedger(file, ID, { io });
    open.push(ledger);
    ledger.reserve("gas", "g-1", 100n);
    armed = true;
    ledger.result("gas", "g-1", "succeeded", 101n);
    armed = false;
    expect([appends, fsyncs]).toEqual([1, 1]);
    ledger.close();
    // 落ちた瞬間の写し: 最後の行は実費の行。開き直すと止まっている。
    expect(typesOf(copy).at(-1)).toBe("result");
    expect(codeOf(() => openCountLedger(copy, ID))).toBe("ledger_stopped");
    // 再開は、実費の行の hash を名指す、新しい承認の記録でだけ。数（実費）は引き継ぐ。
    const overrun = JSON.parse(readFileSync(copy, "utf8").trim().split("\n").at(-1)!) as { hash: string };
    expect(codeOf(() => openCountLedger(copy, { ...ID, approvalId: "approval-2", resumesStop: "d".repeat(64) }))).toBe("ledger_stopped");
    const resumed = opened(copy, { ...ID, approvalId: "approval-2", resumesStop: overrun.hash });
    expect(resumed.counts()).toMatchObject({ gasWei: 101n, unresolved: 0 });
    expect(codeOf(() => resumed.reserve("send", "s-1"))).toBe("no refusal");
  });

  test("止まった後: 予約済みの試みの結果は書ける（残る）。新しい予約・許し・止める行は拒む。開き直しても同じ", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("purchase", "a-1");
    ledger.reserve("router_sign", "a-1");
    ledger.reserve("send", "a-1");
    ledger.reserve("gas", "a-1", 100n);
    ledger.result("gas", "a-1", "succeeded", 101n);
    expect(codeOf(() => ledger.reserve("buyer_sign", "a-1"))).toBe("ledger_stopped");
    expect(codeOf(() => ledger.reserve("purchase", "a-2"))).toBe("ledger_stopped");
    expect(codeOf(() => ledger.grant("send", "a-1", B))).toBe("ledger_stopped");
    expect(codeOf(() => ledger.stop("again"))).toBe("ledger_stopped");
    // 予約済みの試みの結果（購入の結果を含む）は、止まった後でも残せる。
    ledger.result("send", "a-1", "succeeded");
    ledger.result("router_sign", "a-1", "unknown");
    ledger.reconcile("router_sign", "a-1", "succeeded");
    ledger.result("purchase", "a-1", "succeeded");
    expect(codeOf(() => ledger.result("purchase", "a-1", "failed"))).toBe("already_resolved");
    expect(typesOf(file).slice(-5)).toEqual(["result", "result", "result", "reconcile", "result"]);
    ledger.close();
    // 開き直し: 記録は壊れていない（止めた後の結果の行を受ける）。止まったまま。再開すると、数に全て入っている。
    expect(codeOf(() => openCountLedger(file, ID))).toBe("ledger_stopped");
    const overrun = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string; kind?: string; hash: string }).find((row) => row.type === "result" && row.kind === "gas")!;
    const resumed = opened(file, { ...ID, approvalId: "approval-2", resumesStop: overrun.hash });
    expect(resumed.counts()).toMatchObject({ purchaseAttempts: 1, successes: 1, routerSignatures: 1, sends: 1, gasWei: 101n, unresolved: 0 });
  });

  test("止めた後に続いてよい行は、結果・照らし合わせ・再開だけ（予約・許し・起動の行が続く記録は、壊れた記録として拒む）", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("send", "s-1");
    ledger.reserve("gas", "g-1", 100n);
    ledger.result("gas", "g-1", "failed", 150n);
    ledger.close();
    const lines = readFileSync(file, "utf8").trim().split("\n");
    const last = JSON.parse(lines.at(-1)!) as { seq: number; hash: string };
    for (const fields of [{ type: "reserve", kind: "send", attempt: "s-2", session: "0".repeat(16) }, { type: "grant", kind: "send", attempt: "s-1", bound: B }, { type: "open", session: "0".repeat(16), approvalId: "approval-1", pid: 1 }, { type: "stop", reason: "again" }]) {
      const forged = path.join(path.dirname(file), `forged-${fields.type}.ndjson`);
      const body: Record<string, unknown> = { seq: last.seq + 1, prev: last.hash, ...fields, at: new Date(0).toISOString() };
      const sorted = (value: Record<string, unknown>): string => JSON.stringify(Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])));
      const hash = createHash("sha256").update(`${last.hash}\n${sorted(body)}`, "utf8").digest("hex");
      writeFileSync(forged, `${lines.join("\n")}\n${sorted({ ...body, hash })}\n`);
      expect(codeOf(() => openCountLedger(forged, { ...ID, approvalId: "approval-2", resumesStop: last.hash })), fields.type).toBe("ledger_corrupt");
    }
  });
});

describe("許しを出した記録（grant）と、予約の問い合わせ", () => {
  test("この起動の、結果の無い予約にだけ、1 回だけ。行は fsync されて残る", () => {
    const file = fresh();
    const ledger = opened(file);
    expect(ledger.reservation("send", "s-1")).toBeUndefined();
    expect(codeOf(() => ledger.grant("send", "s-1", B))).toBe("unknown_attempt");
    ledger.reserve("send", "s-1");
    expect(ledger.reservation("send", "s-1")).toEqual({ state: "open", granted: false });
    ledger.grant("send", "s-1", B);
    expect(ledger.reservation("send", "s-1")).toEqual({ state: "open", granted: true, bound: B });
    expect(codeOf(() => ledger.grant("send", "s-1", B))).toBe("already_granted");
    expect(typesOf(file).slice(-2)).toEqual(["reserve", "grant"]);
    ledger.result("send", "s-1", "succeeded");
    expect(ledger.reservation("send", "s-1")).toEqual({ state: "resolved", granted: true, bound: B });
    expect(codeOf(() => ledger.grant("send", "s-1", B))).toBe("already_resolved");
    ledger.reserve("gas", "s-1", 7n);
    expect(ledger.reservation("gas", "s-1")).toEqual({ state: "open", granted: false, wei: 7n });
  });

  test("開き直した後: 前の起動の予約は未決で、許しは出せない。許しを出したかどうかは残っている", () => {
    const file = fresh();
    const first = opened(file);
    first.reserve("router_sign", "r-1");
    first.grant("router_sign", "r-1", B);
    first.reserve("send", "r-1");
    first.close();
    const ledger = opened(file);
    expect(ledger.reservation("router_sign", "r-1")).toEqual({ state: "unresolved", granted: true, bound: B });
    expect(ledger.reservation("send", "r-1")).toEqual({ state: "unresolved", granted: false });
    expect(codeOf(() => ledger.grant("send", "r-1", B))).toBe("needs_reconcile");
  });

  test("束ねた値（sha256）の形でない許しは、何も書かずに拒む", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("send", "s-1");
    const before = readFileSync(file, "utf8");
    for (const bad of ["", "abc", "B".repeat(64), undefined]) expect(codeOf(() => ledger.grant("send", "s-1", bad as string))).toBe("invalid_argument");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("読むだけの写し（`readLedgerView`）: 今の持ち主の pid と起動の id、この起動の結果の無い予約（許し・束ねた値・gas の額）", () => {
    const file = fresh();
    const first = opened(file);
    first.reserve("send", "old");
    first.grant("send", "old", B);
    first.close();
    const ledger = opened(file);
    ledger.reconcile("send", "old", "not_performed");
    ledger.reserve("router_sign", "a-1");
    ledger.reserve("send", "a-1");
    ledger.reserve("gas", "a-1", 9n);
    ledger.grant("send", "a-1", B, '{"k":"v"}');
    ledger.reserve("buyer_sign", "a-0");
    ledger.result("buyer_sign", "a-0", "succeeded");
    const view = readLedgerView(file);
    expect(view).toEqual({
      holderPid: process.pid,
      session: ledger.session,
      nonceHash: createHash("sha256").update(ledger.sessionNonce, "utf8").digest("hex"),
      open: [
        { kind: "router_sign", attempt: "a-1", granted: false },
        { kind: "send", attempt: "a-1", granted: true, bound: B, terms: '{"k":"v"}' },
        { kind: "gas", attempt: "a-1", granted: false, wei: 9n },
      ],
    });
    // 止めた記録・別名・壊れた記録からは読まない。
    ledger.stop("test_stop");
    expect(readLedgerView(file)).toBeUndefined();
    const alias = path.join(path.dirname(file), "alias.ndjson");
    symlinkSync(file, alias);
    expect(readLedgerView(alias)).toBeUndefined();
    const broken = path.join(freshDir(), "broken.ndjson");
    writeFileSync(broken, "{\"type\":\"init\"}\n");
    expect(readLedgerView(broken)).toBeUndefined();
  });

  test("起動の印: 起動のたびに新しい乱数。記録には sha256 だけが残る（乱数そのものは、記録のどこにも無い）。開き直すと変わる", () => {
    const file = fresh();
    const first = opened(file);
    expect(first.sessionNonce).toMatch(/^[0-9a-f]{64}$/);
    const hashOf = (nonce: string): string => createHash("sha256").update(nonce, "utf8").digest("hex");
    const rowsOf = (): Record<string, unknown>[] => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rowsOf().at(-1)).toMatchObject({ type: "open", pid: process.pid, nonceHash: hashOf(first.sessionNonce) });
    expect(readFileSync(file, "utf8")).not.toContain(first.sessionNonce);
    expect(readLedgerView(file)?.nonceHash).toBe(hashOf(first.sessionNonce));
    first.close();
    // 同じプロセス（同じ pid）が開き直しても、印は変わる（pid だけでは、前の起動と見分けられない所を、印が見分ける）。
    const second = opened(file);
    expect(second.sessionNonce).not.toBe(first.sessionNonce);
    expect(rowsOf().at(-1)).toMatchObject({ type: "open", pid: process.pid, nonceHash: hashOf(second.sessionNonce) });
    expect(readLedgerView(file)?.nonceHash).not.toBe(hashOf(first.sessionNonce));
    // 印の sha256 の無い起動の行は、壊れた記録。
    second.close();
    const lines = readFileSync(file, "utf8").trim().split("\n");
    const last = JSON.parse(lines.at(-1)!) as { seq: number; hash: string };
    const sorted = (value: Record<string, unknown>): string => JSON.stringify(Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]])));
    const body: Record<string, unknown> = { seq: last.seq + 1, prev: last.hash, type: "open", session: "0".repeat(16), approvalId: "approval-1", pid: 1, at: new Date(0).toISOString() };
    const forged = path.join(path.dirname(file), "forged-open.ndjson");
    writeFileSync(forged, `${lines.join("\n")}\n${sorted({ ...body, hash: createHash("sha256").update(`${last.hash}\n${sorted(body)}`, "utf8").digest("hex") })}\n`);
    expect(codeOf(() => openCountLedger(forged, ID))).toBe("ledger_corrupt");
  });

  test("許しの行は、束ねた値そのもの（`terms`。文字列）も持てる。長すぎる・文字列でない値は拒む", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("send", "s-1");
    expect(codeOf(() => ledger.grant("send", "s-1", B, "x".repeat(4097)))).toBe("invalid_argument");
    expect(codeOf(() => ledger.grant("send", "s-1", B, 5 as unknown as string))).toBe("invalid_argument");
    ledger.grant("send", "s-1", B, '{"gasLimitCeiling":"100000"}');
    expect(ledger.reservation("send", "s-1")).toEqual({ state: "open", granted: true, bound: B, terms: '{"gasLimitCeiling":"100000"}' });
    ledger.close();
    const again = opened(file);
    expect(again.reservation("send", "s-1")).toEqual({ state: "unresolved", granted: true, bound: B, terms: '{"gasLimitCeiling":"100000"}' });
  });

  test("止めた後は許しを出せない", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("send", "s-1");
    ledger.stop("test_stop");
    expect(codeOf(() => ledger.grant("send", "s-1", B))).toBe("ledger_stopped");
  });
});
