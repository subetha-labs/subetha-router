/**
 * 停止中の運用者の道具のコマンドの入口（`runMainnetToolCli`。タスク P-T11、運用書 §5）。
 * - 本番の束（`mainnetShape` が無い）は、env を 1 つも読む前に `FACILITATOR_MAINNET_REFUSAL` で拒む（実プロセスの入口も同じ）。
 * - 試験の束では、facilitator と同じ env の名前の journal・控え・配置の id のファイルに、道具の本体（lock・検査・行 → 控え）が書く。
 */
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { nodeDurableFs, writeCheckpointDurably } from "../../src/core/journal.js";
import { FACILITATOR_MAINNET_REFUSAL, MAINNET_FACILITATOR_ENV } from "../../src/shared/self-facilitator.js";
import { acquireFacilitatorLock, createFileJournal, facilitatorLockPathOf, LOCKED_MESSAGE, type JournalRecord } from "../../tools/evm-facilitator.js";
import { MAINNET_RAISE_CAP_USAGE, MAINNET_RESOLVE_USAGE, MAINNET_TOOL_USAGE, runMainnetToolCli } from "../../tools/evm-facilitator-mainnet.js";
import { runToExit } from "../fixtures/loopback.js";
import { TEST_MAINNET_SHAPE_CONSTANTS } from "../fixtures/mainnet-shape-config.js";
import { copyOf, DEPLOYMENT_ID, keyOf, mainnetEnv, markRow, NETWORK, nonceOf, NOW_MS, OTHER_DEPLOYMENT_ID, sentIntent, signer, type Signer } from "../fixtures/mainnet-send.js";

const E = MAINNET_FACILITATOR_ENV;
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const output = () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { stdout, stderr, out: { stdout: (l: string) => void stdout.push(l), stderr: (l: string) => void stderr.push(l) } };
};

/** 読んだ env の名前を記録する env（値は全て試験の値）。 */
function recordingEnv(values: Record<string, string>): { readonly env: Record<string, string | undefined>; readonly reads: string[] } {
  const reads: string[] = [];
  const env = new Proxy(values, {
    get: (target, name) => {
      if (typeof name === "string") reads.push(name);
      return target[name as string];
    },
  });
  return { env, reads };
}

/** journal（印の行と未解決の意図）と控えをファイルに置く。 */
async function scene(rows: (s: Signer) => readonly JournalRecord[]): Promise<{ readonly s: Signer; readonly env: Record<string, string>; readonly journal: string; readonly checkpoint: string; readonly dir: string }> {
  const dir = mkdtempSync(path.join(tmpdir(), "mainnet-tool-cli-"));
  dirs.push(dir);
  const s = signer();
  const journal = path.join(dir, "facilitator.ndjson");
  const checkpoint = path.join(dir, "facilitator.checkpoint");
  const written = rows(s);
  const file = createFileJournal(journal, undefined, { mainnetNetwork: NETWORK });
  await file.load();
  for (const row of written) await file.append(row);
  await file.close();
  await writeCheckpointDurably(nodeDurableFs, checkpoint, copyOf(written));
  return { s, journal, checkpoint, dir, env: { ...mainnetEnv(s), [E.journal]: journal, [E.checkpoint]: checkpoint, [E.deploymentId]: DEPLOYMENT_ID } };
}

const KEY = keyOf(nonceOf(1_001));
const TX = `0x${"7a".repeat(32)}`;
const loadRows = async (file: string): Promise<JournalRecord[]> => {
  const journal = createFileJournal(file, undefined, { mainnetNetwork: NETWORK });
  try {
    return [...(await journal.load())];
  } finally {
    await journal.close();
  }
};

describe("本番の束: env を読む前に拒む", () => {
  test.each([["resolve"], ["raise-cap"], ["unknown"], [undefined]])("道具 %s → `FACILITATOR_MAINNET_REFUSAL`、env の読み 0", async (tool) => {
    const { env, reads } = recordingEnv({ [E.journal]: "/nonexistent/journal.ndjson", [E.key]: `0x${"11".repeat(32)}` });
    const o = output();
    expect(await runMainnetToolCli(tool === undefined ? [] : [tool, "--reason", "x"], env, o.out)).toBe(1);
    expect(o.stderr).toEqual([`evm-facilitator-mainnet: ${FACILITATOR_MAINNET_REFUSAL}\n`]);
    expect(reads).toEqual([]);
  });

  test("実プロセスの入口も本番の束だけ: 拒み、lock も journal も作らない", async () => {
    const { env, dir, journal } = await scene((x) => [markRow(x), sentIntent(1, 0, TX)]);
    const before = readdirSync(dir).sort();
    const journalBefore = readFileSync(journal, "utf8");
    const run = await runToExit("tools/evm-facilitator-mainnet.ts", ["resolve", "--key", KEY, "--gas-used-wei", "0", "--reason", "never broadcast"], env);
    expect(run.code).toBe(1);
    expect(run.stderr).toBe(`evm-facilitator-mainnet: ${FACILITATOR_MAINNET_REFUSAL}\n`);
    expect(run.stdout).toBe("");
    expect(readdirSync(dir).sort()).toEqual(before);
    expect(readFileSync(journal, "utf8")).toBe(journalBefore);
  });
});

describe("試験の束: 道具の名前と env", () => {
  test("知らない道具・道具なし → `MAINNET_TOOL_USAGE`", async () => {
    for (const argv of [[], ["start"], ["--reason", "x"]]) {
      const o = output();
      expect(await runMainnetToolCli(argv, {}, o.out, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toBe(1);
      expect(o.stderr).toEqual([`evm-facilitator-mainnet: ${MAINNET_TOOL_USAGE}\n`]);
    }
  });

  test("journal の env が無い → 固定の文言。無い journal は作らない（`journal_unavailable`）。resolve は控えと配置の id が要る", async () => {
    const o = output();
    expect(await runMainnetToolCli(["resolve"], {}, o.out, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toBe(1);
    expect(o.stderr).toEqual([`evm-facilitator-mainnet: ${E.journal} must be set\n`]);
    const dir = mkdtempSync(path.join(tmpdir(), "mainnet-tool-cli-"));
    dirs.push(dir);
    const missing = path.join(dir, "missing.ndjson");
    const o2 = output();
    const copyEnv = { [E.checkpoint]: path.join(dir, "missing.checkpoint"), [E.deploymentId]: DEPLOYMENT_ID };
    expect(await runMainnetToolCli(["raise-cap", "--add-wei", "1", "--reason", "x"], { [E.journal]: missing, ...copyEnv }, o2.out, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toBe(1);
    expect(o2.stderr).toEqual(["evm-facilitator-mainnet: journal_unavailable\n"]);
    expect(existsSync(missing)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
    const o3 = output();
    expect(await runMainnetToolCli(["resolve"], { [E.journal]: missing }, o3.out, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toBe(1);
    expect(o3.stderr).toEqual(["evm-facilitator-mainnet: journal_copy_missing\n"]);
  });

  test("引数が違えば道具の本体の usage", async () => {
    const { env } = await scene((s) => [markRow(s)]);
    const o = output();
    expect(await runMainnetToolCli(["resolve", "--key", KEY], env, o.out, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toBe(1);
    expect(o.stderr).toEqual([`evm-facilitator-mainnet: ${MAINNET_RESOLVE_USAGE}\n`]);
    const o2 = output();
    expect(await runMainnetToolCli(["raise-cap", "--reason", "x"], env, o2.out, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toBe(1);
    expect(o2.stderr).toEqual([`evm-facilitator-mainnet: ${MAINNET_RAISE_CAP_USAGE}\n`]);
  });
});

describe("試験の束: ファイルの journal と控えに書く", () => {
  test("resolve: 未解決の鍵に `resolved_by_operator` を足し、控えを進める", async () => {
    const { env, journal, checkpoint } = await scene((s) => [markRow(s), sentIntent(1, 0, TX)]);
    const o = output();
    expect(await runMainnetToolCli(["resolve", "--key", KEY, "--gas-used-wei", "0", "--reason", "never broadcast"], env, o.out, { constants: TEST_MAINNET_SHAPE_CONSTANTS, clock: { now: () => NOW_MS } })).toBe(0);
    expect(o.stdout).toEqual([`${JSON.stringify({ event: "resolved_by_operator", network: NETWORK, gasUsedWei: "0" })}\n`]);
    const rows = await loadRows(journal);
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({ type: "resolved_by_operator", key: KEY, reason: "never broadcast", gasUsedWei: "0" });
    expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toEqual(copyOf(rows));
    // 2 回目は解く鍵が無い（固定の文言で 1。行は増えない）。
    const o2 = output();
    expect(await runMainnetToolCli(["resolve", "--key", KEY, "--gas-used-wei", "0", "--reason", "again"], env, o2.out, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toBe(1);
    expect(o2.stderr).toEqual(["evm-facilitator-mainnet: resolve_refused: the key is not unresolved\n"]);
    expect(await loadRows(journal)).toHaveLength(3);
  });

  test("raise-cap: 上限だけを上げる行を足し、控えを進める（残高を読まない形。transport は作らない）", async () => {
    const { env, journal, checkpoint } = await scene((s) => [markRow(s)]);
    const o = output();
    expect(await runMainnetToolCli(["raise-cap", "--add-wei", "1000", "--reason", "operator decision"], env, o.out, { constants: TEST_MAINNET_SHAPE_CONSTANTS, clock: { now: () => NOW_MS } })).toBe(0);
    const rows = await loadRows(journal);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ type: "gas_cap_raise", network: NETWORK, addWei: "1000", reason: "operator decision" });
    expect(JSON.parse(readFileSync(checkpoint, "utf8"))).toEqual(copyOf(rows));
    // 入れた額の記録は残高の読み取りが要る。入口は transport を作らないので `gas_balance_unavailable`（行は増えない）。
    const o2 = output();
    expect(await runMainnetToolCli(["raise-cap", "--add-funded-wei", "1000", "--reason", "top up"], env, o2.out, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toBe(1);
    expect(o2.stderr).toEqual(["evm-facilitator-mainnet: gas_balance_unavailable\n"]);
    expect(await loadRows(journal)).toHaveLength(2);
  });

  test.each([["resolve"], ["raise-cap"]])("%s: facilitator が lock を持っている間は書かない（本物の共有の lock。journal の隣の `facilitator.lock`）→ `facilitator_locked`", async (tool) => {
    const { env, journal } = await scene((s) => [markRow(s), sentIntent(1, 0, TX)]);
    // facilitator と同じ lock を、同じ置き場所の求め方で取る（別の fd の flock は同じプロセスの中でも競合する）。
    const held = acquireFacilitatorLock(facilitatorLockPathOf(journal));
    try {
      const o = output();
      const args = tool === "resolve" ? ["resolve", "--key", KEY, "--gas-used-wei", "0", "--reason", "x"] : ["raise-cap", "--add-wei", "1", "--reason", "x"];
      expect(await runMainnetToolCli(args, env, o.out, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toBe(1);
      expect(o.stderr).toEqual([`evm-facilitator-mainnet: ${LOCKED_MESSAGE}\n`]);
      expect(await loadRows(journal)).toHaveLength(2);
    } finally {
      held.release();
    }
  });
});

describe("コマンドの入口は印のある journal と合う控えだけを受ける（両方の道具。印の無い journal の扱いは試験の入口の中だけ）", () => {
  /** 印の欄の無い最初の行（P-T9b の形）。 */
  const legacyRow = (s: Signer): JournalRecord => {
    const { deploymentId: _d, asset: _a, policy: _p, ...rest } = markRow(s) as unknown as Record<string, unknown>;
    return rest as unknown as JournalRecord;
  };

  test.each([["resolve"], ["raise-cap"]])("%s: 印の無い journal → `journal_mark_mismatch`、行は増えない", async (tool) => {
    const { env, journal } = await scene((s) => [legacyRow(s), sentIntent(1, 0, TX)]);
    const o = output();
    const args = tool === "resolve" ? ["resolve", "--key", KEY, "--gas-used-wei", "0", "--reason", "x"] : ["raise-cap", "--add-wei", "1", "--reason", "x"];
    expect(await runMainnetToolCli(args, env, o.out, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toBe(1);
    expect(o.stderr).toEqual(["evm-facilitator-mainnet: journal_mark_mismatch\n"]);
    expect(await loadRows(journal)).toHaveLength(2);
  });

  test.each([["resolve"], ["raise-cap"]])("%s: 控えか配置の id の env が無い → `journal_copy_missing`（journal を開く前）", async (tool) => {
    for (const drop of [E.checkpoint, E.deploymentId]) {
      const { env, journal } = await scene((s) => [markRow(s), sentIntent(1, 0, TX)]);
      const { [drop]: _dropped, ...rest } = env;
      const o = output();
      const args = tool === "resolve" ? ["resolve", "--key", KEY, "--gas-used-wei", "0", "--reason", "x"] : ["raise-cap", "--add-wei", "1", "--reason", "x"];
      expect(await runMainnetToolCli(args, rest, o.out, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toBe(1);
      expect(o.stderr).toEqual(["evm-facilitator-mainnet: journal_copy_missing\n"]);
      expect(await loadRows(journal)).toHaveLength(2);
    }
  });

  test.each([["resolve"], ["raise-cap"]])("%s: 控えが journal と合わない（中身の違う同じ長さ）→ `journal_copy_mismatch`。配置の id が違う → `journal_mark_mismatch`。行は増えない", async (tool) => {
    const { s, env, journal, checkpoint } = await scene((x) => [markRow(x), sentIntent(1, 0, TX)]);
    const args = tool === "resolve" ? ["resolve", "--key", KEY, "--gas-used-wei", "0", "--reason", "x"] : ["raise-cap", "--add-wei", "1", "--reason", "x"];
    const o0 = output();
    expect(await runMainnetToolCli(args, { ...env, [E.deploymentId]: OTHER_DEPLOYMENT_ID }, o0.out, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toBe(1);
    expect(o0.stderr).toEqual(["evm-facilitator-mainnet: journal_mark_mismatch\n"]);
    await writeCheckpointDurably(nodeDurableFs, checkpoint, copyOf([markRow(s), sentIntent(1, 0, `0x${"7c".repeat(32)}`)]));
    const o = output();
    expect(await runMainnetToolCli(args, env, o.out, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toBe(1);
    expect(o.stderr).toEqual(["evm-facilitator-mainnet: journal_copy_mismatch\n"]);
    expect(await loadRows(journal)).toHaveLength(2);
  });
});
