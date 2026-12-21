/**
 * 数の記録（`tests/live/ledger.ts`。タスク P-T14b の b4）。
 *
 * - 追記と fsync の順（予約の行が fsync されてから行い、その後に結果）。
 * - 排他の lock（2 つ目のプロセスは開けない。実プロセス）。
 * - 行の鎖（書き換え・欠け・並べ替え・切れた最後の行・余分な欄）。
 * - 種類ごとの数と、上限のちょうどの境。成功の件数は試みの数と別。gas は出ている予約を足す。
 * - 落ち方: 予約の前・予約と行いの間・行いと結果の間（種類ごと。実プロセスの SIGKILL を含む）。未決は照らし合わせまで次を拒む。
 * - 止めた状態は残る。再開は新しい承認の記録だけ。
 * - 拒否: 無い・初期化済み・壊れている・範囲の sha256 の違い・上限の違い・承認の id の違い。
 * - 限界: 前の正しい写しへの巻き戻しは見つけられない（そのことを固定する試験）。
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { initCountLedger, inspectCountLedger, LEDGER_KINDS, LedgerRefusal, ledgerHeldByAnotherProcess, openCountLedger, type CountLedger, type LedgerIdentity, type LedgerIo, type LedgerKind, type LedgerLimits } from "../live/ledger.js";
import { runToExit, startListening, type Listening } from "../fixtures/loopback.js";

vi.setConfig({ testTimeout: 60_000 });

const CHILD = "tests/fixtures/mainnet-live-demo/ledger-child.ts";
const LIMITS: LedgerLimits = { maxSuccesses: 3, maxAttempts: 6, maxBuyerSignatures: 6, maxRouterSignatures: 6, maxSends: 6, maxGasSpendWei: "500" };
const SCOPE = "a".repeat(64);
const ID: LedgerIdentity = { scopeSha256: SCOPE, approvalId: "approval-1", limits: LIMITS };

const dirs: string[] = [];
const open: CountLedger[] = [];
const children: Listening[] = [];

function fresh(identity: LedgerIdentity = ID): string {
  const dir = mkdtempSync(path.join(tmpdir(), "live-ledger-"));
  dirs.push(dir);
  const file = path.join(dir, "counts.ndjson");
  initCountLedger(file, identity);
  return file;
}

function opened(file: string, identity: LedgerIdentity = ID, io?: LedgerIo): CountLedger {
  const ledger = openCountLedger(file, identity, io === undefined ? {} : { io });
  open.push(ledger);
  return ledger;
}

/** 落ちたプロセスの代わり: 何も書かずに lock を放して、開き直す。 */
function crashAndReopen(ledger: CountLedger, file: string, identity: LedgerIdentity = ID): CountLedger {
  ledger.close();
  return opened(file, identity);
}

afterEach(async () => {
  for (const ledger of open.splice(0)) ledger.close();
  for (const child of children.splice(0)) await child.kill("SIGKILL").catch(() => {});
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const codeOf = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    if (error instanceof LedgerRefusal) return error.limit === undefined ? error.code : `${error.code}:${error.limit}`;
    throw error;
  }
  return "no refusal";
};

const rowsOf = (file: string): Record<string, unknown>[] => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
const weiFor = (kind: LedgerKind): bigint | undefined => (kind === "gas" ? 10n : undefined);
const limitNameOf: Readonly<Record<LedgerKind, string>> = { purchase: "attempts", buyer_sign: "buyer_signatures", router_sign: "router_signatures", send: "sends", gas: "gas" };

describe("初期化と、開く時の拒否", () => {
  test("無い記録は開けない（作らない）。初期化は明示の操作だけで、既にある記録は上書きしない", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "live-ledger-"));
    dirs.push(dir);
    const file = path.join(dir, "counts.ndjson");
    expect(codeOf(() => openCountLedger(file, ID))).toBe("ledger_missing");
    expect(existsSync(file)).toBe(false);
    initCountLedger(file, ID);
    const first = readFileSync(file, "utf8");
    expect(codeOf(() => initCountLedger(file, ID))).toBe("ledger_exists");
    expect(readFileSync(file, "utf8")).toBe(first);
    expect(rowsOf(file)).toMatchObject([{ seq: 0, type: "init", v: 1, scopeSha256: SCOPE, approvalId: "approval-1", limits: LIMITS, prev: "0".repeat(64) }]);
    // 記録のファイルは持ち主だけが読める。
    expect(codeOf(() => opened(file))).toBe("no refusal");
  });

  test("範囲の sha256・上限・承認の id が初期化の時と違えば拒む（行は増えない）", () => {
    const file = fresh();
    const before = readFileSync(file, "utf8");
    expect(codeOf(() => openCountLedger(file, { ...ID, scopeSha256: "b".repeat(64) }))).toBe("ledger_scope_mismatch");
    for (const key of Object.keys(LIMITS) as (keyof LedgerLimits)[]) {
      const changed = { ...LIMITS, [key]: key === "maxGasSpendWei" ? "501" : (LIMITS[key] as number) + 1 };
      expect(codeOf(() => openCountLedger(file, { ...ID, limits: changed })), key).toBe("ledger_limits_mismatch");
    }
    expect(codeOf(() => openCountLedger(file, { ...ID, approvalId: "approval-2" }))).toBe("ledger_approval_mismatch");
    expect(readFileSync(file, "utf8")).toBe(before);
    // 拒んだ後は lock を持っていない（次の正しい起動は開ける）。
    expect(codeOf(() => opened(file))).toBe("no refusal");
  });

  test("形の違う引数（sha256・承認の id・上限）は、ファイルに触れずに拒む", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "live-ledger-"));
    dirs.push(dir);
    const file = path.join(dir, "counts.ndjson");
    for (const bad of [{ ...ID, scopeSha256: "A".repeat(64) }, { ...ID, scopeSha256: "ab" }, { ...ID, approvalId: "" }, { ...ID, approvalId: "has space" }, { ...ID, limits: { ...LIMITS, maxSends: 0 } }, { ...ID, limits: { ...LIMITS, maxGasSpendWei: "0x10" } }, { ...ID, limits: { ...LIMITS, extra: 1 } as unknown as LedgerLimits }]) {
      expect(codeOf(() => initCountLedger(file, bad))).toBe("invalid_argument");
    }
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("追記・fsync・行の鎖", () => {
  test("予約の行は、戻る前に書かれて fsync される。結果の行も同じ。行は増えるだけ", () => {
    const file = fresh();
    const events: string[] = [];
    const base = readFileSync(file, "utf8");
    const io: LedgerIo = {
      append: (fd, text) => {
        events.push(`append ${(JSON.parse(text) as { type: string }).type}`);
        writeFileSync(fd, text);
      },
      fsync: () => events.push("fsync"),
    };
    const ledger = opened(file, ID, io);
    events.length = 0;
    ledger.reserve("send", "s-1");
    events.push("action");
    ledger.result("send", "s-1", "succeeded");
    expect(events).toEqual(["append reserve", "fsync", "action", "append result", "fsync"]);
    const text = readFileSync(file, "utf8");
    expect(text.startsWith(base)).toBe(true);
    expect(rowsOf(file).map((row) => row["type"])).toEqual(["init", "open", "reserve", "result"]);
  });

  test("行の鎖: 通し番号は 0 から 1 ずつ、`prev` は前の行の hash、`hash` は `sha256(prev + 改行 + 欄を名前の順に並べた JSON)`", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("gas", "g-1", 7n);
    ledger.result("gas", "g-1", "succeeded", 5n);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    let prev = "0".repeat(64);
    for (const [index, line] of lines.entries()) {
      const row = JSON.parse(line) as Record<string, unknown>;
      const { hash, ...body } = row;
      const sorted = `{${Object.keys(body).sort().map((key) => `${JSON.stringify(key)}:${key === "limits" ? `{${Object.keys(body[key] as object).sort().map((k) => `${JSON.stringify(k)}:${JSON.stringify((body[key] as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(body[key])}`).join(",")}}`;
      expect(row["seq"]).toBe(index);
      expect(row["prev"]).toBe(prev);
      expect(hash).toBe(createHash("sha256").update(`${prev}\n${sorted}`, "utf8").digest("hex"));
      prev = hash as string;
    }
  });

  const tampering: [string, (lines: string[]) => string][] = [
    ["途中の行の値の書き換え（予約を別の試みの id に）", (lines) => lines.map((line, i) => (i === 2 ? line.replace("\"attempt\":\"p-1\"", "\"attempt\":\"p-9\"") : line)).join("\n") + "\n"],
    ["途中の行の欠け", (lines) => lines.filter((_, i) => i !== 2).join("\n") + "\n"],
    ["最後の行の欠け以外の並べ替え", (lines) => [lines[0]!, lines[1]!, lines[3]!, lines[2]!].join("\n") + "\n"],
    ["最初の行（初期化）の上限の書き換え", (lines) => lines.map((line, i) => (i === 0 ? line.replace("\"maxAttempts\":6", "\"maxAttempts\":60") : line)).join("\n") + "\n"],
    ["結果の書き換え（失敗を「行われなかった」に）", (lines) => lines.map((line, i) => (i === 3 ? line.replace("\"outcome\":\"failed\"", "\"outcome\":\"not_performed\"") : line)).join("\n") + "\n"],
  ];
  test.each(tampering)("書き換えを見つけて拒む: %s", (_name, mutate) => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("purchase", "p-1");
    ledger.result("purchase", "p-1", "failed");
    ledger.close();
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(4);
    writeFileSync(file, mutate(lines));
    expect(codeOf(() => openCountLedger(file, ID))).toBe("ledger_chain_broken");
  });

  const corruptions: [string, (text: string) => string][] = [
    ["切れた最後の行（改行で終わらない）", (text) => text.slice(0, -10)],
    ["空のファイル", () => ""],
    ["JSON でない行", (text) => `${text}not json\n`],
    ["空の行", (text) => `${text}\n`],
    ["欄の順の違う行（同じ値でも、綴りが決まった形でない）", (text) => text.replace(/^\{"approvalId":"approval-1","at":"([^"]+)",/, "{\"at\":\"$1\",\"approvalId\":\"approval-1\",")],
    ["行の前の空白", (text) => ` ${text}`],
  ];
  test.each(corruptions)("壊れた記録を拒む: %s", (_name, mutate) => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("send", "s-1");
    ledger.close();
    const text = readFileSync(file, "utf8");
    const changed = mutate(text);
    expect(changed).not.toBe(text);
    writeFileSync(file, changed);
    expect(codeOf(() => openCountLedger(file, ID))).toBe("ledger_corrupt");
  });

  test("鎖は合うが中身の決まりに合わない行（予約の無い結果・重ねた予約・知らない種類・余分な欄）は、壊れた記録として拒む", () => {
    const chained = (file: string, extra: Record<string, unknown>[]): void => {
      const lines = readFileSync(file, "utf8").trim().split("\n");
      let prev = (JSON.parse(lines.at(-1)!) as { hash: string }).hash;
      let seq = lines.length;
      const canonical = (value: unknown): string => (typeof value === "object" && value !== null ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}` : JSON.stringify(value));
      for (const fields of extra) {
        const body = { seq, prev, at: "2026-12-20T00:00:00.000Z", ...fields };
        const hash = createHash("sha256").update(`${prev}\n${canonical(body)}`, "utf8").digest("hex");
        lines.push(canonical({ ...body, hash }));
        prev = hash;
        seq += 1;
      }
      writeFileSync(file, `${lines.join("\n")}\n`);
    };
    const session = "0123456789abcdef";
    const cases: Record<string, unknown>[][] = [
      [{ type: "result", kind: "send", attempt: "never-reserved", outcome: "succeeded" }],
      [{ type: "reserve", kind: "send", attempt: "s-1", session }, { type: "reserve", kind: "send", attempt: "s-1", session }],
      [{ type: "reserve", kind: "refund", attempt: "s-1", session }],
      [{ type: "reserve", kind: "send", attempt: "s-1", session, note: "extra" }],
      [{ type: "reserve", kind: "gas", attempt: "g-1", session }],
      [{ type: "reserve", kind: "send", attempt: "s-1", session, wei: "5" }],
      [{ type: "reserve", kind: "send", attempt: "s-1", session }, { type: "result", kind: "send", attempt: "s-1", outcome: "succeeded" }, { type: "result", kind: "send", attempt: "s-1", outcome: "failed" }],
      [{ type: "reserve", kind: "send", attempt: "s-1", session }, { type: "result", kind: "send", attempt: "s-1", outcome: "succeeded" }, { type: "reconcile", kind: "send", attempt: "s-1", outcome: "not_performed" }],
      [{ type: "stop", reason: "test_stop" }, { type: "reserve", kind: "send", attempt: "s-1", session }],
      [{ type: "resume", approvalId: "approval-2", stopHash: "c".repeat(64) }],
      [{ type: "unknown_row" }],
    ];
    for (const [index, extra] of cases.entries()) {
      const file = fresh();
      chained(file, extra);
      expect(codeOf(() => openCountLedger(file, ID)), `case ${String(index)}`).toBe("ledger_corrupt");
    }
    // 対照: 同じ作り方の正しい行は読める。
    const file = fresh();
    chained(file, [{ type: "reserve", kind: "send", attempt: "s-1", session }, { type: "result", kind: "send", attempt: "s-1", outcome: "succeeded" }]);
    expect(opened(file).counts().sends).toBe(1);
  });

  test("hash は合うが、通し番号が飛んでいる行・`prev` の欄が前の行の hash でない行は、鎖の切れとして拒む", () => {
    const canonical = (value: Record<string, unknown>): string => `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${JSON.stringify(value[key])}`).join(",")}}`;
    const craft = (change: (body: Record<string, unknown>, head: string) => void): string => {
      const file = fresh();
      const lines = readFileSync(file, "utf8").trim().split("\n");
      const head = (JSON.parse(lines[0]!) as { hash: string }).hash;
      const body: Record<string, unknown> = { seq: 1, prev: head, at: "2026-12-20T00:00:00.000Z", type: "stop", reason: "test_stop" };
      change(body, head);
      // hash は、本当の前の行の hash と、この行の欄から作る（行そのものは自己整合）。
      const hash = createHash("sha256").update(`${head}\n${canonical(body)}`, "utf8").digest("hex");
      writeFileSync(file, `${lines[0]!}\n${canonical({ ...body, hash })}\n`);
      return file;
    };
    expect(codeOf(() => openCountLedger(craft((body) => (body["seq"] = 2)), ID))).toBe("ledger_chain_broken");
    expect(codeOf(() => openCountLedger(craft((body) => (body["seq"] = 0)), ID))).toBe("ledger_chain_broken");
    expect(codeOf(() => openCountLedger(craft((body) => (body["prev"] = "0".repeat(64))), ID))).toBe("ledger_chain_broken");
    // 対照: 同じ作り方の正しい行は読める（止めた記録として）。
    expect(codeOf(() => openCountLedger(craft(() => {}), ID))).toBe("ledger_stopped");
  });

  test("書けなかった予約は、行いを始めさせない。その後は何もできない（書けない記録で先へ進まない）", () => {
    const file = fresh();
    let fail = false;
    const io: LedgerIo = {
      append: (fd, text) => {
        if (fail) throw new Error("disk full");
        writeFileSync(fd, text);
      },
      fsync: () => {},
    };
    const ledger = opened(file, ID, io);
    fail = true;
    expect(codeOf(() => ledger.reserve("send", "s-1"))).toBe("ledger_io");
    fail = false;
    expect(codeOf(() => ledger.reserve("send", "s-2"))).toBe("ledger_io");
    expect(ledger.counts().sends).toBe(0);
    // fsync の失敗も同じ。
    const file2 = fresh();
    let failSync = false;
    const ledger2 = opened(file2, ID, { append: (fd, text) => writeFileSync(fd, text), fsync: () => { if (failSync) throw new Error("io"); } });
    failSync = true;
    expect(codeOf(() => ledger2.reserve("purchase", "p-1"))).toBe("ledger_io");
    expect(ledger2.counts().purchaseAttempts).toBe(0);
  });
});

describe("排他の lock（実プロセス）", () => {
  const envOf = (file: string, steps: string[][], identity: LedgerIdentity = ID): Record<string, string> => ({ LEDGER_CHILD_FILE: file, LEDGER_CHILD_IDENTITY: JSON.stringify(identity), LEDGER_CHILD_STEPS: JSON.stringify(steps) });

  test("同時の起動: 1 つ目のプロセスが持っている間、2 つ目のプロセスは開けない（行も増えない）。1 つ目が終われば開ける", async () => {
    const file = fresh();
    const first = await startListening(CHILD, [], envOf(file, [["open"], ["reserve", "send", "s-1"], ["hold"]]));
    children.push(first);
    expect(first.stdout()).toContain("ok open\nok reserve\n");
    expect(ledgerHeldByAnotherProcess(file)).toBe(true);
    const before = readFileSync(file, "utf8");
    const second = await runToExit(CHILD, [], envOf(file, [["open"], ["reserve", "send", "s-2"]]));
    expect(second.stdout).toBe("refused ledger_locked\n");
    expect(codeOf(() => openCountLedger(file, ID))).toBe("ledger_locked");
    // 初期化は、既にある記録を決して上書きしない（持ち主がいてもいなくても `ledger_exists`）。
    expect(codeOf(() => initCountLedger(file, ID))).toBe("ledger_exists");
    expect(readFileSync(file, "utf8")).toBe(before);
    await first.kill("SIGKILL");
    expect(ledgerHeldByAnotherProcess(file)).toBe(false);
    const third = await runToExit(CHILD, [], envOf(file, [["open"]]));
    expect(third.stdout).toBe("ok open\n");
  });

  test("2 つのプロセスを同時に起動すると、開けるのはちょうど 1 つ", async () => {
    const file = fresh();
    const settled = await Promise.allSettled([0, 1, 2].map(() => startListening(CHILD, [], envOf(file, [["open"], ["hold"]]), { listenTimeoutMs: 20_000 })));
    const winners = settled.filter((result): result is PromiseFulfilledResult<Listening> => result.status === "fulfilled").map((result) => result.value);
    children.push(...winners);
    expect(winners).toHaveLength(1);
    for (const result of settled) if (result.status === "rejected") expect(String(result.reason)).toContain("refused ledger_locked");
    expect(rowsOf(file).filter((row) => row["type"] === "open")).toHaveLength(1);
  });

  test.each(LEDGER_KINDS.map((kind) => [kind] as const))("予約の後・結果の前に SIGKILL されたプロセスの予約（%s）は、未決として残り、数に入り、次の予約を拒む", async (kind) => {
    const file = fresh();
    const child = await startListening(CHILD, [], envOf(file, [["open"], kind === "gas" ? ["reserve", kind, "x-1", "10"] : ["reserve", kind, "x-1"], ["hold"]]));
    children.push(child);
    await child.kill("SIGKILL");
    const ledger = opened(file);
    expect(ledger.unresolved()).toEqual([{ kind, attempt: "x-1" }]);
    const counts = ledger.counts();
    expect([counts.purchaseAttempts, counts.buyerSignatures, counts.routerSignatures, counts.sends, counts.gasWei]).toEqual([kind === "purchase" ? 1 : 0, kind === "buyer_sign" ? 1 : 0, kind === "router_sign" ? 1 : 0, kind === "send" ? 1 : 0, kind === "gas" ? 10n : 0n]);
    for (const next of LEDGER_KINDS) expect(codeOf(() => ledger.reserve(next, "x-2", weiFor(next))), next).toBe("unresolved_reservation");
  });
});

describe("落ち方（種類ごと）", () => {
  test.each(LEDGER_KINDS.map((kind) => [kind] as const))("%s: 予約の前に落ちた → 何も残らず、数は 0。開き直して同じ試みを始められる", (kind) => {
    const file = fresh();
    const ledger = crashAndReopen(opened(file), file);
    expect(ledger.counts()).toEqual({ purchaseAttempts: 0, successes: 0, buyerSignatures: 0, routerSignatures: 0, sends: 0, gasWei: 0n, unresolved: 0 });
    expect(codeOf(() => ledger.reserve(kind, "x-1", weiFor(kind)))).toBe("no refusal");
  });

  test.each(LEDGER_KINDS.map((kind) => [kind] as const))("%s: 予約と行いの間・行いと結果の間に落ちた → どちらも「予約はあるが結果が無い」。未決として数に入り、照らし合わせまで全ての予約を拒む", (kind) => {
    const file = fresh();
    const first = opened(file);
    first.reserve(kind, "x-1", weiFor(kind));
    // ここで落ちる（行いの前でも後でも、記録に残るのは同じ: 予約だけ）。
    const ledger = crashAndReopen(first, file);
    expect(ledger.unresolved()).toEqual([{ kind, attempt: "x-1" }]);
    expect(ledger.counts().unresolved).toBe(1);
    for (const next of LEDGER_KINDS) expect(codeOf(() => ledger.reserve(next, "x-2", weiFor(next))), next).toBe("unresolved_reservation");
    // 前の起動の予約に、後から「結果」は書けない（照らし合わせだけ）。同じ試みの id の予約もやり直せない。
    expect(codeOf(() => ledger.result(kind, "x-1", "not_performed"))).toBe("needs_reconcile");
    expect(codeOf(() => ledger.reserve(kind, "x-1", weiFor(kind)))).toBe("duplicate_attempt");
    // 何度開き直しても未決のまま。
    const again = crashAndReopen(ledger, file);
    expect(again.unresolved()).toEqual([{ kind, attempt: "x-1" }]);
    // 照らし合わせの結果を書くと解ける。行われていたなら数に残り、行われなかったなら数から外れる。
    again.reconcile(kind, "x-1", "succeeded", kind === "gas" ? 4n : undefined);
    expect(again.unresolved()).toEqual([]);
    expect(codeOf(() => again.reserve(kind, "x-2", weiFor(kind)))).toBe("no refusal");
    const counts = again.counts();
    expect(kind === "gas" ? counts.gasWei : [counts.purchaseAttempts, counts.buyerSignatures, counts.routerSignatures, counts.sends][LEDGER_KINDS.indexOf(kind)]).toBe(kind === "gas" ? 14n : 2);
  });

  test.each(LEDGER_KINDS.map((kind) => [kind] as const))("%s: 結果が「分からない」の行いも未決。照らし合わせで「行われなかった」と決着すれば、数から外れる", (kind) => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve(kind, "x-1", weiFor(kind));
    ledger.result(kind, "x-1", "unknown");
    expect(ledger.unresolved()).toEqual([{ kind, attempt: "x-1" }]);
    expect(codeOf(() => ledger.reserve(kind, "x-2", weiFor(kind)))).toBe("unresolved_reservation");
    // 照らし合わせに「分からない」は書けない。未決でないものは照らし合わせられない。
    expect(codeOf(() => ledger.reconcile(kind, "x-1", "unknown" as never))).toBe("invalid_argument");
    expect(codeOf(() => ledger.reconcile(kind, "nope", "failed", kind === "gas" ? 1n : undefined))).toBe("unknown_attempt");
    const reopened = crashAndReopen(ledger, file);
    expect(reopened.unresolved()).toEqual([{ kind, attempt: "x-1" }]);
    reopened.reconcile(kind, "x-1", "not_performed");
    expect(reopened.counts()).toEqual({ purchaseAttempts: 0, successes: 0, buyerSignatures: 0, routerSignatures: 0, sends: 0, gasWei: 0n, unresolved: 0 });
    expect(codeOf(() => reopened.reconcile(kind, "x-1", "failed", kind === "gas" ? 1n : undefined))).toBe("not_unresolved");
  });

  test("この起動の、結果の無い予約（進んでいる行い）は、ほかの種類の予約を止めない。結果は 1 回だけ", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("purchase", "p-1");
    ledger.reserve("buyer_sign", "p-1");
    ledger.reserve("router_sign", "p-1");
    ledger.reserve("send", "p-1");
    ledger.reserve("gas", "p-1", 100n);
    expect(ledger.unresolved()).toEqual([]);
    ledger.result("buyer_sign", "p-1", "succeeded");
    expect(codeOf(() => ledger.result("buyer_sign", "p-1", "succeeded"))).toBe("already_resolved");
    expect(codeOf(() => ledger.result("buyer_sign", "p-2", "succeeded"))).toBe("unknown_attempt");
    expect(codeOf(() => ledger.reserve("buyer_sign", "p-1"))).toBe("duplicate_attempt");
  });
});

describe("数と上限（ちょうどの境）", () => {
  const countKinds: [LedgerKind, number][] = [["purchase", LIMITS.maxAttempts], ["buyer_sign", LIMITS.maxBuyerSignatures], ["router_sign", LIMITS.maxRouterSignatures], ["send", LIMITS.maxSends]];
  test.each(countKinds)("%s: 上限ちょうどの回数までは予約でき、次の 1 回は何も書かずに拒む。開き直しても同じ", (kind, max) => {
    const file = fresh();
    let ledger = opened(file);
    for (let i = 1; i <= max; i += 1) {
      expect(codeOf(() => ledger.reserve(kind, `x-${String(i)}`)), `attempt ${String(i)}`).toBe("no refusal");
      ledger.result(kind, `x-${String(i)}`, "failed");
    }
    const before = readFileSync(file, "utf8");
    expect(codeOf(() => ledger.reserve(kind, "over"))).toBe(`limit_reached:${limitNameOf[kind]}`);
    expect(readFileSync(file, "utf8")).toBe(before);
    ledger = crashAndReopen(ledger, file);
    expect(codeOf(() => ledger.reserve(kind, "over"))).toBe(`limit_reached:${limitNameOf[kind]}`);
    // ほかの種類の行いは、自分の数で数える。新しい購入の試みだけは、どの上限に達していても始めない（b4 のレビュー 1 回目の後の決まり）。
    for (const [other] of countKinds) if (other !== kind) expect(codeOf(() => ledger.reserve(other, "other-1")), other).toBe(other === "purchase" ? `limit_reached:${limitNameOf[kind]}` : "no refusal");
  });

  test("種類ごとに別々に数える: 1 つの種類の数は、ほかの種類の予約で増えない", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("purchase", "a");
    ledger.reserve("buyer_sign", "a");
    ledger.reserve("buyer_sign", "b");
    ledger.reserve("router_sign", "a");
    ledger.reserve("send", "a");
    ledger.reserve("send", "b");
    ledger.reserve("send", "c");
    ledger.reserve("gas", "a", 11n);
    expect(ledger.counts()).toEqual({ purchaseAttempts: 1, successes: 0, buyerSignatures: 2, routerSignatures: 1, sends: 3, gasWei: 11n, unresolved: 0 });
  });

  test("成功の件数は、試みの数と別: 成功 3 件ちょうどまで。4 件目の購入の予約は、試みが残っていても拒む", () => {
    const file = fresh();
    const ledger = opened(file);
    // 失敗 1 件、成功 3 件（試みは 4 回。上限 6 の内）。
    ledger.reserve("purchase", "p-0");
    ledger.result("purchase", "p-0", "failed");
    for (const id of ["p-1", "p-2", "p-3"]) {
      expect(codeOf(() => ledger.reserve("purchase", id)), id).toBe("no refusal");
      ledger.result("purchase", id, "succeeded");
    }
    expect(ledger.counts()).toMatchObject({ purchaseAttempts: 4, successes: 3 });
    expect(ledger.exhausted()).toBe(true);
    expect(codeOf(() => ledger.reserve("purchase", "p-4"))).toBe("limit_reached:successes");
    expect(codeOf(() => crashAndReopen(ledger, file).reserve("purchase", "p-4"))).toBe("limit_reached:successes");
  });

  test("成功の上限は、出ている購入が全て成功する場合で見る: 成功 2 件と進んでいる 1 件があれば、もう 1 件は始めない", () => {
    const file = fresh();
    const ledger = opened(file);
    for (const id of ["p-1", "p-2"]) {
      ledger.reserve("purchase", id);
      ledger.result("purchase", id, "succeeded");
    }
    ledger.reserve("purchase", "p-3");
    expect(ledger.exhausted()).toBe(true);
    expect(codeOf(() => ledger.reserve("purchase", "p-4"))).toBe("limit_reached:successes");
    // 進んでいた 1 件が失敗で終われば、もう 1 件は始められる。
    ledger.result("purchase", "p-3", "failed");
    expect(ledger.exhausted()).toBe(false);
    expect(codeOf(() => ledger.reserve("purchase", "p-4"))).toBe("no refusal");
  });

  test("gas: 予約した額と決着した額の和が上限ちょうどまでは予約でき、1 wei 越える予約は拒む。出ている予約は予約した額で数える", () => {
    const file = fresh();
    let ledger = opened(file);
    ledger.reserve("gas", "g-1", 200n);
    expect(ledger.counts().gasWei).toBe(200n);
    // 出ている 200 + 300 = 上限 500 ちょうど → 受ける。
    expect(codeOf(() => ledger.reserve("gas", "g-2", 300n))).toBe("no refusal");
    expect(codeOf(() => ledger.reserve("gas", "g-3", 1n))).toBe("limit_reached:gas");
    // g-1 が実際には 120 で決着 → 空きは 80。80 は受け、81 は拒む。
    ledger.result("gas", "g-1", "succeeded", 120n);
    expect(ledger.counts().gasWei).toBe(420n);
    expect(codeOf(() => ledger.reserve("gas", "g-3", 81n))).toBe("limit_reached:gas");
    expect(codeOf(() => ledger.reserve("gas", "g-3", 80n))).toBe("no refusal");
    // 落ちて未決になった予約も、予約した額のまま数える（g-2 の 300 と g-3 の 80）。
    ledger = crashAndReopen(ledger, file);
    expect(ledger.counts()).toMatchObject({ gasWei: 500n, unresolved: 2 });
    ledger.reconcile("gas", "g-2", "not_performed");
    ledger.reconcile("gas", "g-3", "failed", 80n);
    expect(ledger.counts().gasWei).toBe(200n);
    expect(codeOf(() => ledger.reserve("gas", "g-4", 301n))).toBe("limit_reached:gas");
    expect(codeOf(() => ledger.reserve("gas", "g-4", 300n))).toBe("no refusal");
  });

  test("引数の決まり: gas の予約は額が要り、ほかの種類は額を持てない。gas の結果は成功・失敗に実際の額が要る。試みの id の形", () => {
    const file = fresh();
    const ledger = opened(file);
    expect(codeOf(() => ledger.reserve("gas", "g-1"))).toBe("invalid_argument");
    expect(codeOf(() => ledger.reserve("gas", "g-1", 0n))).toBe("invalid_argument");
    expect(codeOf(() => ledger.reserve("gas", "g-1", -1n))).toBe("invalid_argument");
    expect(codeOf(() => ledger.reserve("send", "s-1", 1n))).toBe("invalid_argument");
    expect(codeOf(() => ledger.reserve("refund" as LedgerKind, "s-1"))).toBe("invalid_argument");
    for (const bad of ["", " s", "a b", "x".repeat(81), "a|b", "a\nb"]) expect(codeOf(() => ledger.reserve("send", bad)), JSON.stringify(bad)).toBe("invalid_argument");
    ledger.reserve("gas", "g-1", 5n);
    expect(codeOf(() => ledger.result("gas", "g-1", "succeeded"))).toBe("invalid_argument");
    expect(codeOf(() => ledger.result("gas", "g-1", "not_performed", 1n))).toBe("invalid_argument");
    expect(codeOf(() => ledger.result("gas", "g-1", "done" as never))).toBe("invalid_argument");
    ledger.reserve("send", "s-1");
    expect(codeOf(() => ledger.result("send", "s-1", "succeeded", 1n))).toBe("invalid_argument");
    expect(rowsOf(file).map((row) => row["type"])).toEqual(["init", "open", "reserve", "reserve"]);
  });
});

describe("止めた状態と再開", () => {
  test("止めた後は、新しい行い（予約・許し・止める）を全て拒み、開き直しても拒む。同じ承認の記録では再開できない", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("purchase", "p-1");
    const stopHash = ledger.stop("unknown_outcome");
    expect(stopHash).toMatch(/^[0-9a-f]{64}$/);
    expect(codeOf(() => ledger.reserve("send", "s-1"))).toBe("ledger_stopped");
    expect(codeOf(() => ledger.grant("purchase", "p-1", "b".repeat(64)))).toBe("ledger_stopped");
    expect(codeOf(() => ledger.stop("again"))).toBe("ledger_stopped");
    // （予約済みの行いの決着は、止めた後でも書ける: `mainnet-live-ledger-r1.test.ts` の「止まった後」。ここでは書かない。）
    ledger.close();
    const before = readFileSync(file, "utf8");
    expect(codeOf(() => openCountLedger(file, ID))).toBe("ledger_stopped");
    // 止めた行の hash を名指しても、同じ承認の id では再開できない。
    expect(codeOf(() => openCountLedger(file, { ...ID, resumesStop: stopHash }))).toBe("ledger_stopped");
    // 新しい承認の id でも、止めた行の hash の名指しが無い・違うなら再開できない。
    expect(codeOf(() => openCountLedger(file, { ...ID, approvalId: "approval-2" }))).toBe("ledger_stopped");
    expect(codeOf(() => openCountLedger(file, { ...ID, approvalId: "approval-2", resumesStop: "d".repeat(64) }))).toBe("ledger_stopped");
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("再開は、新しい承認の記録（新しい id と、止めた行の hash）で開いた時だけ。数と未決は引き継ぐ。前の承認の記録にはもう戻れない", () => {
    const file = fresh();
    const first = opened(file);
    first.reserve("purchase", "p-1");
    first.reserve("send", "p-1");
    first.result("send", "p-1", "unknown");
    const stopHash = first.stop("unknown_outcome");
    first.close();
    const resumedIdentity = { ...ID, approvalId: "approval-2", resumesStop: stopHash };
    const resumed = opened(file, resumedIdentity);
    expect(rowsOf(file).slice(-2).map((row) => row["type"])).toEqual(["resume", "open"]);
    // 数と未決は引き継ぐ（止める前の、進んでいた購入と、分からない送信）。
    expect(resumed.counts()).toMatchObject({ purchaseAttempts: 1, sends: 1, unresolved: 2 });
    expect(codeOf(() => resumed.reserve("purchase", "p-2"))).toBe("unresolved_reservation");
    resumed.reconcile("purchase", "p-1", "failed");
    resumed.reconcile("send", "p-1", "succeeded");
    expect(codeOf(() => resumed.reserve("purchase", "p-2"))).toBe("no refusal");
    resumed.close();
    // 再開の後は、新しい承認の id だけが開ける。
    expect(codeOf(() => openCountLedger(file, ID))).toBe("ledger_approval_mismatch");
    const again = opened(file, resumedIdentity);
    // もう一度止めたら、使った 2 つの id のどちらでも再開できない。
    const second = again.stop("mismatch");
    again.close();
    expect(codeOf(() => openCountLedger(file, { ...ID, approvalId: "approval-2", resumesStop: second }))).toBe("ledger_stopped");
    expect(codeOf(() => openCountLedger(file, { ...ID, approvalId: "approval-1", resumesStop: second }))).toBe("ledger_stopped");
    expect(codeOf(() => opened(file, { ...ID, approvalId: "approval-3", resumesStop: second }))).toBe("no refusal");
  });

  test("閉じた記録は使えない", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.close();
    expect(codeOf(() => ledger.reserve("send", "s-1"))).toBe("ledger_closed");
    expect(codeOf(() => ledger.stop("x"))).toBe("ledger_closed");
    ledger.close();
  });
});

// b5（レビュー 2 回目の必須 3）: 再開してよい止めた理由を、開く側が決められる（既定は、前と同じ: どの理由でも再開できる）。
describe("再開してよい止めた理由（`resumable`）", () => {
  test("再開できない理由で止めた記録は、止めた行を名指す新しい承認でも開かない（`ledger_retired`）。再開の行も起動の行も書かない", () => {
    const file = fresh();
    const ledger = opened(file);
    const stopHash = ledger.stop("paid_without_delivery");
    ledger.close();
    const before = readFileSync(file);
    const seen: string[] = [];
    const resumable = (reason: string): boolean => (seen.push(reason), reason === "gas_actual_over_reserved");
    const next = { ...ID, approvalId: "approval-2", resumesStop: stopHash };
    expect(codeOf(() => openCountLedger(file, next, { resumable }))).toBe("ledger_retired");
    expect(seen).toEqual(["paid_without_delivery"]);
    expect(readFileSync(file).equals(before)).toBe(true);
    // 同じ承認・名指しの無い承認は、前と同じ拒否（`ledger_stopped`）。
    expect(codeOf(() => openCountLedger(file, ID, { resumable }))).toBe("ledger_stopped");
    expect(codeOf(() => openCountLedger(file, { ...ID, approvalId: "approval-2" }, { resumable }))).toBe("ledger_stopped");
    // 既定（決める口を渡さない）は、前と同じに再開する。
    opened(file, next).close();
  });

  test("gas の実費が予約を越えて止まった記録（止める行は、その結果の行）は、理由 `gas_actual_over_reserved` として見える", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("gas", "g-1", 10n);
    ledger.result("gas", "g-1", "succeeded", 11n);
    ledger.close();
    const stopHash = String(rowsOf(file).at(-1)!["hash"]);
    const seen: string[] = [];
    const reopened = openCountLedger(file, { ...ID, approvalId: "approval-2", resumesStop: stopHash }, { resumable: (reason) => (seen.push(reason), reason === "gas_actual_over_reserved") });
    open.push(reopened);
    expect(seen).toEqual(["gas_actual_over_reserved"]);
    expect(rowsOf(file).slice(-2).map((row) => row["type"])).toEqual(["resume", "open"]);
  });
});

// b5（レビュー 2 回目の必須 1）: 確かめるだけの起動が使う、読むだけの口。
describe("読むだけの口（`inspectCountLedger`）", () => {
  test("何も書かない（起動の行も足さない）。数・未決・予約は読める。書く口は全て `ledger_read_only`", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("purchase", "p-1");
    ledger.result("purchase", "p-1", "succeeded");
    ledger.reserve("send", "s-1");
    ledger.reserve("gas", "g-1", 10n);
    ledger.result("gas", "g-1", "unknown");
    const counts = ledger.counts();
    ledger.close();
    const before = readFileSync(file);
    const view = inspectCountLedger(file, ID);
    // 前の起動の、結果の無い予約と、「分からない」の予約は、どちらも未決。
    expect(view.counts()).toEqual({ ...counts, unresolved: 2 });
    expect(view.unresolved()).toEqual([{ kind: "send", attempt: "s-1" }, { kind: "gas", attempt: "g-1" }]);
    expect(view.reservation("purchase", "p-1")?.state).toBe("resolved");
    expect(view.reservation("send", "s-1")?.state).toBe("unresolved");
    expect([view.session, view.sessionNonce]).toEqual(["", ""]);
    expect(codeOf(() => view.reserve("send", "s-2"))).toBe("ledger_read_only");
    expect(codeOf(() => view.grant("send", "s-1", "ab".repeat(32)))).toBe("ledger_read_only");
    expect(codeOf(() => view.result("send", "s-1", "failed"))).toBe("ledger_read_only");
    expect(codeOf(() => view.reconcile("send", "s-1", "not_performed"))).toBe("ledger_read_only");
    expect(codeOf(() => view.stop("x"))).toBe("ledger_read_only");
    view.close();
    view.close();
    expect(readFileSync(file).equals(before)).toBe(true);
    // 閉じた後は、書く口で開ける（lock が残っていない）。
    opened(file).close();
  });

  test("止めてある記録: 今の承認か、止めた行を名指す新しい承認なら読める。**再開の行は書かない**。ほかの承認は拒む", () => {
    const file = fresh();
    const ledger = opened(file);
    const stopHash = ledger.stop("unknown_outcome");
    ledger.close();
    const before = readFileSync(file);
    inspectCountLedger(file, ID).close();
    inspectCountLedger(file, { ...ID, approvalId: "approval-2", resumesStop: stopHash }).close();
    expect(codeOf(() => inspectCountLedger(file, { ...ID, approvalId: "approval-2" }))).toBe("ledger_stopped");
    expect(codeOf(() => inspectCountLedger(file, { ...ID, approvalId: "approval-2", resumesStop: "ab".repeat(32) }))).toBe("ledger_stopped");
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(rowsOf(file).some((row) => row["type"] === "resume")).toBe(false);
    // 止まったまま。
    expect(codeOf(() => openCountLedger(file, ID))).toBe("ledger_stopped");
  });

  test("開く時の検査は、書く口と同じ（無い・範囲・上限・承認・壊れた記録・symlink）", () => {
    const file = fresh();
    expect(codeOf(() => inspectCountLedger(`${file}.none`, ID))).toBe("ledger_missing");
    expect(codeOf(() => inspectCountLedger(file, { ...ID, scopeSha256: "b".repeat(64) }))).toBe("ledger_scope_mismatch");
    expect(codeOf(() => inspectCountLedger(file, { ...ID, limits: { ...LIMITS, maxSends: 7 } }))).toBe("ledger_limits_mismatch");
    expect(codeOf(() => inspectCountLedger(file, { ...ID, approvalId: "approval-9" }))).toBe("ledger_approval_mismatch");
    const link = `${file}.link`;
    symlinkSync(file, link);
    expect(codeOf(() => inspectCountLedger(link, ID))).toBe("ledger_alias");
    const text = readFileSync(file, "utf8");
    writeFileSync(file, text.slice(0, -2));
    expect(codeOf(() => inspectCountLedger(file, ID))).toBe("ledger_corrupt");
  });

  test("書く口が開いている間は、読むだけの口は拒む（`ledger_locked`）。読むだけの口が開いている間は、書く口が拒む", () => {
    const file = fresh();
    const writer = opened(file);
    expect(codeOf(() => inspectCountLedger(file, ID))).toBe("ledger_locked");
    writer.close();
    const view = inspectCountLedger(file, ID);
    expect(codeOf(() => openCountLedger(file, ID))).toBe("ledger_locked");
    // 読むだけの口どうしは、同時に開ける。
    inspectCountLedger(file, ID).close();
    view.close();
  });
});

describe("限界（固定する）", () => {
  test("前の正しい写しへの巻き戻しは見つけられない: 古い写しに戻すと、その後の予約は数から消える（信頼できる手元の disk が前提）", () => {
    const file = fresh();
    const ledger = opened(file);
    ledger.reserve("send", "s-1");
    ledger.result("send", "s-1", "succeeded");
    ledger.close();
    const copy = `${file}.copy`;
    copyFileSync(file, copy);
    const later = opened(file);
    later.reserve("send", "s-2");
    later.result("send", "s-2", "succeeded");
    expect(later.counts().sends).toBe(2);
    later.close();
    // 古い正しい写しに戻す。鎖は合うので、開ける。s-2 は数に無い。
    copyFileSync(copy, file);
    const rolledBack = opened(file);
    expect(rolledBack.counts().sends).toBe(1);
    expect(codeOf(() => rolledBack.reserve("send", "s-2"))).toBe("no refusal");
  });
});
