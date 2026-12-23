/**
 * mainnet の形の facilitator の子の見守り（`superviseMainnetFacilitator`。タスク P-T11、設計 §6）。プロセスは作らない（spawn は偽物）。
 * - 立て直すかは facilitator の側の分類（`FACILITATOR_STARTUP_REASONS`）だけで決める。恒久の理由は立て直しをやめ、その理由の運用者の作業を示す固定の 1 行
 * - 一時の理由（と知らない出力）は、決めた間隔から倍にしながら上限まで待って立て直す。試みごとに理由の語だけを載せた固定の 1 行（子の文は出さない）
 * - 落ちた子の参照は放す（`release`）
 * - 停止の途中: 起動中の試みの結果を待って drain する。止める途中で子が自分で落ちたら、drain は失敗（complete にしない）
 */
import { describe, expect, test } from "vitest";

import type { Listening } from "../fixtures/loopback.js";
import { FACILITATOR_PERMANENT_ADVICE, FACILITATOR_STARTUP_REASONS, type FacilitatorPermanentReason } from "../../tools/evm-facilitator-startup-reasons.js";
import { MAINNET_FACILITATOR_RESTART_MAX_MS, superviseMainnetFacilitator } from "../../tools/remote-mcp.js";

const tick = (ms = 0): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const RECOVERY_ONLY = "the Router keeps running in recovery-only mode (new purchases are refused before settle)";

interface FakeChild extends Listening {
  exit(): void;
  readonly stops: () => number;
}

function fakeChild(port: number, stderrText = ""): FakeChild {
  let resolveExit: () => void = () => {};
  const exited = new Promise<void>((resolve) => (resolveExit = resolve));
  let stops = 0;
  return {
    port,
    baseUrl: `http://127.0.0.1:${String(port)}`,
    stdout: () => "",
    stderr: () => stderrText,
    stop: async () => {
      stops += 1;
      resolveExit();
    },
    kill: async () => resolveExit(),
    stopWithin: async () => {
      stops += 1;
      resolveExit();
      return { code: 0, signal: null, killed: false, stderrAfter: "facilitator drain: complete\n" };
    },
    exited,
    exit: () => resolveExit(),
    stops: () => stops,
  };
}

/** 起動の失敗（`startListening` の reject と同じ形: 子の出力を含む）。 */
const failedStart = (stderrText: string): Error => new Error(`exited before listening: tools/evm-facilitator-mainnet.ts\n\n${stderrText}`);

const permanentReasons = Object.entries(FACILITATOR_STARTUP_REASONS)
  .filter(([, kind]) => kind === "permanent")
  .map(([reason]) => reason as FacilitatorPermanentReason);
const transientReasons = Object.entries(FACILITATOR_STARTUP_REASONS)
  .filter(([, kind]) => kind === "transient")
  .map(([reason]) => reason);

describe("恒久の理由（facilitator の側の分類の全て）", () => {
  test.each(permanentReasons)("%s → 立て直しをやめ、その理由の運用者の作業を示す固定の 1 行（子の文は出さない）", async (reason) => {
    const notes: string[] = [];
    let spawns = 0;
    const supervisor = superviseMainnetFacilitator({
      spawn: async () => {
        spawns += 1;
        throw failedStart(`evm-facilitator-mainnet: ${reason}: detail-that-must-not-be-echoed\n`);
      },
      restartMs: 5,
      note: (line) => void notes.push(line),
    });
    await supervisor.firstAttempt;
    await tick(40);
    expect(spawns).toBe(1);
    expect(notes).toEqual([`mainnet facilitator: not restarting (${reason}); operator action required: ${FACILITATOR_PERMANENT_ADVICE[reason]}; ${RECOVERY_ONLY}`]);
    expect(supervisor.current()).toBeUndefined();
    // 読める欄（P-T13b の 8）: 理由の語だけ（子の文は入らない）。止めた後も同じ。
    expect(supervisor.permanentRefusal()).toBe(reason);
    supervisor.halt();
    expect(supervisor.permanentRefusal()).toBe(reason);
  });

  test("恒久の拒否の欄は、一時の理由・知らない出力・動いている間・自分で止めた時は `undefined`（「まだ準備中」と区別できる）", async () => {
    for (const output of ["evm-facilitator-mainnet: preflight_rpc_unavailable\n", "evm-facilitator-mainnet: internal_error\n", ""]) {
      const failing = superviseMainnetFacilitator({ spawn: async () => Promise.reject(failedStart(output)), restartMs: 5, note: () => {} });
      expect(failing.permanentRefusal()).toBeUndefined();
      await failing.firstAttempt;
      expect(failing.permanentRefusal()).toBeUndefined();
      failing.halt();
      expect(failing.permanentRefusal()).toBeUndefined();
    }
    const running = superviseMainnetFacilitator({ spawn: async () => fakeChild(7), restartMs: 5, note: () => {} });
    await running.firstAttempt;
    expect(running.current()?.port).toBe(7);
    expect(running.permanentRefusal()).toBeUndefined();
    running.halt();
  });

  test("listen の後で落ちた子が恒久の理由を出したら、欄にその理由が入る", async () => {
    const child = fakeChild(3, "evm-facilitator-mainnet: recovery_inconsistent\n");
    const supervisor = superviseMainnetFacilitator({ spawn: async () => child, restartMs: 5, note: () => {} });
    await supervisor.firstAttempt;
    expect(supervisor.permanentRefusal()).toBeUndefined();
    child.exit();
    await tick(20);
    expect(supervisor.permanentRefusal()).toBe("recovery_inconsistent");
  });

  test("listen の後で落ちた子の出力が恒久の理由なら、立て直さない", async () => {
    const notes: string[] = [];
    const children = [fakeChild(1, "evm-facilitator-mainnet: recovery_inconsistent\n")];
    let spawns = 0;
    const supervisor = superviseMainnetFacilitator({ spawn: async () => children[spawns++]!, restartMs: 5, note: (line) => void notes.push(line) });
    await supervisor.firstAttempt;
    children[0]!.exit();
    await tick(40);
    expect(spawns).toBe(1);
    expect(notes.at(-1)).toContain("not restarting (recovery_inconsistent)");
  });
});

describe("一時の理由: 倍にしながら上限まで待って立て直す", () => {
  test.each(transientReasons)("%s → 立て直す。行は理由の語だけを載せる", async (reason) => {
    const notes: string[] = [];
    let spawns = 0;
    const supervisor = superviseMainnetFacilitator({
      spawn: async () => {
        spawns += 1;
        throw failedStart(`evm-facilitator-mainnet: ${reason}: detail-that-must-not-be-echoed\n`);
      },
      restartMs: 5,
      note: (line) => void notes.push(line),
    });
    await supervisor.firstAttempt;
    await tick(60);
    supervisor.halt();
    expect(spawns).toBeGreaterThanOrEqual(2);
    expect(notes[0]).toBe(`mainnet facilitator: could not start (${reason}); ${RECOVERY_ONLY}; restarting in 5 ms`);
    expect(notes.join("\n")).not.toContain("detail-that-must-not-be-echoed");
  });

  test("知らない出力は一時（`unrecognized`）", async () => {
    const notes: string[] = [];
    const supervisor = superviseMainnetFacilitator({ spawn: async () => Promise.reject(failedStart("evm-facilitator-mainnet: internal_error\n")), restartMs: 5, note: (line) => void notes.push(line) });
    await supervisor.firstAttempt;
    supervisor.halt();
    expect(notes).toEqual([`mainnet facilitator: could not start (unrecognized); ${RECOVERY_ONLY}; restarting in 5 ms`]);
  });

  test("間隔は 5 秒から倍にして上限（約 5 分）まで。listen できたら最初の間隔に戻る", async () => {
    expect(MAINNET_FACILITATOR_RESTART_MAX_MS).toBe(300_000);
    const notes: string[] = [];
    let spawns = 0;
    const child = fakeChild(41);
    const supervisor = superviseMainnetFacilitator({
      spawn: async () => {
        spawns += 1;
        if (spawns === 6) return child;
        throw failedStart("evm-facilitator-mainnet: preflight_rpc_unavailable\n");
      },
      restartMs: 2,
      maxRestartMs: 16,
      note: (line) => void notes.push(line),
    });
    await supervisor.firstAttempt;
    await tick(150);
    const delays = notes.filter((line) => line.includes("restarting in")).map((line) => Number(/restarting in (\d+) ms/.exec(line)![1]));
    expect(delays).toEqual([2, 4, 8, 16, 16]);
    expect(supervisor.current()?.port).toBe(41);
    child.exit();
    await tick(5);
    // listen の後の最初の行（落ちた時）は、最初の間隔に戻っている。
    const listened = notes.indexOf("mainnet facilitator: listening on port 41");
    expect(notes[listened + 1]).toBe(`mainnet facilitator: exited (unrecognized); ${RECOVERY_ONLY}; restarting in 2 ms`);
    supervisor.halt();
  });
});

describe("落ちた子の参照を放す", () => {
  test("落ちた子ごとに `release` を 1 回。立て直した子が今の子になる", async () => {
    const released: number[] = [];
    const children = [fakeChild(11), fakeChild(12)];
    let spawns = 0;
    const supervisor = superviseMainnetFacilitator({
      spawn: async () => children[spawns++]!,
      restartMs: 5,
      note: () => {},
      release: (child) => void released.push(child.port),
    });
    await supervisor.firstAttempt;
    expect(supervisor.current()?.port).toBe(11);
    children[0]!.exit();
    await tick(40);
    expect(released).toEqual([11]);
    expect(supervisor.current()?.port).toBe(12);
    supervisor.halt();
  });
});

describe("停止の途中", () => {
  test("起動中の試みを待ち、立った子を drain して、その結果を返す（試み自身は子を止めない）", async () => {
    const children = [fakeChild(21), fakeChild(22)];
    let spawns = 0;
    let finishSecond: (child: Listening) => void = () => {};
    const supervisor = superviseMainnetFacilitator({
      spawn: () => {
        const child = children[spawns++]!;
        if (spawns === 1) return Promise.resolve(child);
        return new Promise<Listening>((resolve) => (finishSecond = resolve));
      },
      restartMs: 5,
      note: () => {},
    });
    await supervisor.firstAttempt;
    children[0]!.exit();
    await tick(30);
    expect(spawns).toBe(2);
    const drained: number[] = [];
    let settled = false;
    const stopping = supervisor
      .stop(async (child) => {
        drained.push(child.port);
        return false;
      }, Date.now() + 5_000)
      .then((result) => {
        settled = true;
        return result;
      });
    await tick(20);
    expect(settled).toBe(false);
    finishSecond(children[1]!);
    expect(await stopping).toBe(false);
    expect(drained).toEqual([22]);
    expect(children[1]!.stops()).toBe(0);
    await tick(20);
    expect(spawns).toBe(2);
  });

  test("起動中の試みが drain の期限までに終わらなければ false", async () => {
    let spawns = 0;
    const supervisor = superviseMainnetFacilitator({
      spawn: () => {
        spawns += 1;
        return spawns === 1 ? Promise.reject(failedStart("evm-facilitator-mainnet: preflight_rpc_unavailable\n")) : new Promise<Listening>(() => {});
      },
      restartMs: 5,
      note: () => {},
    });
    await supervisor.firstAttempt;
    await tick(30);
    expect(spawns).toBe(2);
    expect(await supervisor.stop(async () => true, Date.now() + 50)).toBe(false);
  });

  test("止め始めた後（Router の子の drain の間）に facilitator が自分で落ちた → drain は失敗（子が残っていなくても true にしない）。立て直さない", async () => {
    const child = fakeChild(51);
    let spawns = 0;
    const supervisor = superviseMainnetFacilitator({
      spawn: async () => {
        spawns += 1;
        return child;
      },
      restartMs: 5,
      note: () => {},
    });
    await supervisor.firstAttempt;
    supervisor.halt();
    child.exit();
    await tick(20);
    let drains = 0;
    expect(
      await supervisor.stop(async () => {
        drains += 1;
        return true;
      }, Date.now() + 1_000),
    ).toBe(false);
    expect(drains).toBe(0);
    expect(spawns).toBe(1);
  });

  test("止める途中に、起動中の立て直しが listen の前に落ちた → drain は失敗（子が無くても true にしない）", async () => {
    let spawns = 0;
    let failSecond: (error: Error) => void = () => {};
    const supervisor = superviseMainnetFacilitator({
      spawn: () => {
        spawns += 1;
        if (spawns === 1) return Promise.reject(failedStart("evm-facilitator-mainnet: preflight_rpc_unavailable\n"));
        return new Promise<Listening>((_, reject) => (failSecond = reject));
      },
      restartMs: 5,
      note: () => {},
    });
    await supervisor.firstAttempt;
    await tick(30);
    expect(spawns).toBe(2);
    let drains = 0;
    const stopping = supervisor.stop(async () => {
      drains += 1;
      return true;
    }, Date.now() + 5_000);
    await tick(10);
    failSecond(failedStart("evm-facilitator-mainnet: preflight_rpc_unavailable\n"));
    expect(await stopping).toBe(false);
    expect(drains).toBe(0);
    await tick(20);
    expect(spawns).toBe(2);
  });

  test("drain で止めた子の終了は失敗に数えない。動いている子だけの時はその drain の結果。子が無ければ true", async () => {
    const child = fakeChild(31);
    const supervisor = superviseMainnetFacilitator({ spawn: async () => child, restartMs: 5, note: () => {} });
    await supervisor.firstAttempt;
    expect(await supervisor.stop(async (c) => (await c.stopWithin(1_000)).code === 0, Date.now() + 1_000)).toBe(true);
    const none = superviseMainnetFacilitator({ spawn: async () => Promise.reject(failedStart("evm-facilitator-mainnet: facilitator_locked\n")), restartMs: 5, note: () => {} });
    await none.firstAttempt;
    expect(await none.stop(async () => false, Date.now() + 1_000)).toBe(true);
  });
});
