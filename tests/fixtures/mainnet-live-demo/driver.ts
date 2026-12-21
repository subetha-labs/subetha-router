/**
 * 手元の通しの、購入の道具の入口（**試験専用**。タスク P-T14b の b5）。`entry.ts`（b4）と同じ合成の道で起動し、その上で b5 の道具
 * （`tests/live/driver.ts`）を動かす。
 *
 * - 動いている起動: `MAINNET_LIVE_DEMO_COMMAND_DIR` の `<名前>.cmd.json` を 1 つずつ行い、結果を `<名前>.out.json` に書く
 *   （`{op:"purchase",attempt,orderId}`・`{op:"settle",attempt,waitMs}`・`{op:"hold"}`・`{op:"reverify",attempt}`・`{op:"report"}`）。
 * - 照らし合わせだけの起動（未決がある）: 未決の試みを全て照らし合わせ、結果を 1 行出して終わる。
 * - 試験の口（`MAINNET_LIVE_DEMO_DRIVER` の JSON。どれも任意）: `crashAt`（その段で、このプロセスを SIGKILL）、`crashAfterResults`（結果の行を
 *   その数だけ書いた直後に SIGKILL）、`cancelAt`（その段で、進んでいる要求を取り消す）、`attemptTimeoutMs`・`settleWaitMs`・`pollMs`、
 *   `refuseLedgerKind`（その種類の結果の行を、数の記録が拒む形にする）。
 * - 確かめるだけの起動（`MAINNET_LIVE_VERIFY_ONLY=1`）: 本物の入口が呼ぶ進め方（`driver-run.ts`）を、そのまま動かす。
 */
import { chmodSync, closeSync, existsSync, fsyncSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";

import { writeFileAtomic } from "../../live/durable-write.js";
import { liveDriverOf, type LiveDriver } from "../../live/driver.js";
import { runLivePurchases } from "../../live/driver-run.js";
import { runSyntheticLiveEntry } from "../../live/entry-core.js";
import { LIVE_ENV } from "../../live/env.js";
import { LedgerRefusal } from "../../live/ledger.js";
import { LiveRefusal, refusalLineOf } from "../../live/refusal.js";
import { demoApprovalRecord, demoChildEnv, demoHooks, demoSeed, LIVE_DEMO_COMMAND_DIR_ENV, LIVE_DEMO_DRIVER_ENV, LIVE_DEMO_SCRIPTS } from "./shared.js";

interface Knobs {
  readonly crashAt?: string;
  readonly crashAfterResults?: number;
  readonly cancelAt?: string;
  readonly runner?: boolean;
  readonly pauseAt?: string;
  readonly pauseMs?: number;
  readonly inflateGasWei?: string;
  readonly refuseLedgerKind?: string;
  /** gas の予約を、数の記録の上限を越える額で頼む（数の記録そのものが `limit_reached` で拒む: 始める前に拒まれた試みを作る）。 */
  readonly overReserveGas?: boolean;
  /** 止める行を、数の記録が書けない形にする（`ledger_io`）。 */
  readonly refuseStop?: boolean;
  /** その段から後、facilitator の準備の口を、誰も聞いていない loopback の port に向ける（準備できていない形）。 */
  readonly notReadyAtStage?: string;
  /** 本物の進め方（`runner`）で、最初から、facilitator の準備の口を、誰も聞いていない loopback の port に向ける。 */
  readonly runnerNotReady?: boolean;
  /** 本物の進め方（`runner`）で、準備の口を、この回数だけ読ませた後、誰も聞いていない loopback の port に向ける（始めた直後に準備を失う形）。 */
  readonly runnerNotReadyAfterReads?: number;
  /** この名前のファイルを書く時、rename の後の directory の fsync を失敗させる（ファイルは disk から読めるが、書き込みは失敗を返す）。 */
  readonly failDirFsyncFor?: string;
  /**
   * 本物の進め方（`runner`）で、その時から、記録の directory 全体を書けなくする（続く、directory 全体の書き込みの失敗）。
   * `not_ready` = 準備の口が答えなくなった時（`runnerNotReadyAfterReads` と組む）。`finished` = 試みの片付け（`finish`）の後の、照らし合わせの始め。
   */
  readonly recordsReadOnlyAt?: "not_ready" | "finished";
  /** 照らし合わせだけの起動で、数え上げ（`startup`・`settleAll`）を通らずに、この試みの照らし合わせだけを頼む（`settle` 自身の守りを見る）。 */
  readonly settleOnly?: string;
  readonly attemptTimeoutMs?: number;
  readonly settleWaitMs?: number;
  readonly pollMs?: number;
}
const knobs = JSON.parse(process.env[LIVE_DEMO_DRIVER_ENV] ?? "{}") as Knobs;
const crash = (): never => {
  process.kill(process.pid, "SIGKILL");
  // SIGKILL が届くまで、何もしない。
  for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000);
};

function serveCommands(driver: LiveDriver, dir: string): void {
  const done = new Set<string>();
  let busy = false;
  const serve = async (): Promise<void> => {
    for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".cmd.json")).sort()) {
      if (done.has(name)) continue;
      done.add(name);
      const out = path.join(dir, name.replace(/\.cmd\.json$/, ".out.json"));
      if (existsSync(out)) continue;
      let result: unknown;
      try {
        const command = JSON.parse(readFileSync(path.join(dir, name), "utf8")) as { op: string; attempt: string; orderId: string; waitMs?: number };
        if (command.op === "purchase") result = { ok: true, ...(await driver.purchase({ attempt: command.attempt, orderId: command.orderId })) };
        else if (command.op === "settle") result = { ok: true, ...(await driver.settle(command.attempt, command.waitMs ?? 0)) };
        else if (command.op === "hold") result = { ok: true, hold: (await driver.hold()) ?? null };
        else if (command.op === "startup") result = { ok: true, hold: (await driver.startup()) ?? null };
        else if (command.op === "reverify") {
          const verified = await driver.reverify(command.attempt);
          result = { ok: true, verified: verified.ok, problems: verified.problems };
        } else if (command.op === "report") result = { ok: true, ...driver.report() };
        else result = { ok: false, refusal: "unknown_op" };
      } catch (error) {
        result = { ok: false, refusal: error instanceof LiveRefusal ? `${error.step}/${error.code}` : "error" };
      }
      writeFileSync(out, JSON.stringify(result));
    }
  };
  setInterval(() => {
    if (busy) return;
    busy = true;
    void serve().finally(() => {
      busy = false;
    });
  }, 50);
  // 進んでいる頼みを待たずに行う頼み（`<名前>.now.json`）: 購入の途中の「取り消し」と、途中に来た次の購入（拒まれること）を見るため。
  const seen = new Set<string>();
  setInterval(() => {
    for (const name of readdirSync(dir).filter((entry) => entry.endsWith(".now.json"))) {
      if (seen.has(name)) continue;
      seen.add(name);
      const out = path.join(dir, name.replace(/\.now\.json$/, ".nowout.json"));
      void (async () => {
        const command = JSON.parse(readFileSync(path.join(dir, name), "utf8")) as { op: string; attempt: string; orderId: string };
        if (command.op === "cancel") return driver.cancel(), { ok: true };
        if (command.op === "purchase") return { ok: true, ...(await driver.purchase({ attempt: command.attempt, orderId: command.orderId })) };
        if (command.op === "settle") return { ok: true, ...(await driver.settle(command.attempt, 0)) };
        return { ok: false };
      })().then(
        (result) => writeFileSync(out, JSON.stringify(result)),
        () => writeFileSync(out, JSON.stringify({ ok: false, refusal: "error" })),
      );
    }
  }, 25);
}

runSyntheticLiveEntry({
  env: process.env,
  mainScript: process.argv[1],
  allowedMainScripts: [LIVE_DEMO_SCRIPTS.driver],
  approvalRecord: demoApprovalRecord(),
  seed: demoSeed(),
  hooks: demoHooks(),
  childScripts: { router: LIVE_DEMO_SCRIPTS.router, facilitator: LIVE_DEMO_SCRIPTS.facilitator },
  childEnvExtra: demoChildEnv(),
}).then(
  async (live) => {
    // 本物の進め方（`runner`）にも効くように、最初に置く。
    if (knobs.refuseStop === true) {
      (live.ledger as { stop: (reason: string) => string }).stop = () => {
        throw new LedgerRefusal("ledger_io");
      };
    }
    // 記録の directory 全体を、その時から書けなくする（directory の権限を落とす: どのファイルも、別名を作れない）。先に、隣に旗のファイルを
    // 置く（試験の側が、その時から証拠を書き換えるため）。試験が、後で権限を戻す。権限が効かない環境（root）では、書けなくならない:
    // この knob を使う試験は、権限が効くことを先に確かめ、効かなければ、理由を出して飛ばす（通ったことにしない）。
    const recordsDirOfRun = path.join(path.dirname(process.env[LIVE_ENV.ledgerFile] ?? ""), "records");
    const recordsReadOnly = (at: string): void => {
      if (knobs.recordsReadOnlyAt !== at) return;
      writeFileSync(path.join(path.dirname(recordsDirOfRun), "records-read-only.flag"), "1");
      chmodSync(recordsDirOfRun, 0o500);
    };
    if (knobs.runner === true && live.mode === "run" && (knobs.inflateGasWei !== undefined || knobs.recordsReadOnlyAt === "finished")) {
      // 本物の進め方でも、gas の実費を足す（下の、道具を直に動かす道と同じ）。`finish` が戻った直後に、記録の directory を書けなくできる。
      const finish = live.attempts.finish.bind(live.attempts);
      let finished = false;
      (live.attempts as { finish: typeof finish }).finish = async (attempt, outcomes, finishOptions) => {
        const out = await finish(attempt, outcomes.gas.wei === undefined || knobs.inflateGasWei === undefined ? outcomes : { ...outcomes, gas: { outcome: outcomes.gas.outcome, wei: outcomes.gas.wei + BigInt(knobs.inflateGasWei) } }, finishOptions);
        finished = true;
        return out;
      };
      // 片付けの後の照らし合わせは、最初に「進んでいる試み」を尋ねる: その時から、記録の directory を書けなくする（片付けの直後の、
      // 試みの記録の保存は済んでいる）。
      const active = live.attempts.active.bind(live.attempts);
      (live.attempts as { active: typeof active }).active = () => {
        if (finished) recordsReadOnly("finished");
        return active();
      };
    }
    if (knobs.runner === true || live.mode === "verify") {
      // 本物の入口が呼ぶ進め方（`tests/live/driver-run.ts`）を、そのまま通しで動かす（確かめるだけの起動は、いつもこの道）。
      // `runnerNotReady`: facilitator の準備の口を、誰も聞いていない loopback の port に向ける（準備できていない形。本物の進め方には試験の口が無い）。
      // `runnerNotReadyAfterReads`: 同じことを、準備の口をその回数だけ読ませた後に行う（道具は、読むたびに `io.facilitatorReady.url` を見る）。
      if (live.mode === "run" && (knobs.runnerNotReady === true || knobs.runnerNotReadyAfterReads !== undefined)) {
        const real = live.io.facilitatorReady;
        let reads = 0;
        const ready = {
          token: real.token,
          get url(): string {
            reads += 1;
            if (reads <= (knobs.runnerNotReadyAfterReads ?? 0)) return real.url;
            recordsReadOnly("not_ready");
            return "http://127.0.0.1:1/ready";
          },
        };
        await runLivePurchases({ ...live, io: { ...live.io, facilitatorReady: ready } });
        return;
      }
      await runLivePurchases(live);
      return;
    }
    if (knobs.crashAfterResults !== undefined) {
      // 結果の行を決めた数だけ書いた直後に落とす（`finish` の途中）。
      let written = 0;
      const result = live.ledger.result.bind(live.ledger);
      (live.ledger as { result: typeof result }).result = (...args) => {
        result(...args);
        written += 1;
        if (written === knobs.crashAfterResults) crash();
      };
    }
    if (knobs.refuseLedgerKind !== undefined) {
      // その種類の結果・照らし合わせの行を、数の記録が拒む形にする（道具が、拒まれた種類を知らせることを見る）。
      const [result, reconcile] = [live.ledger.result.bind(live.ledger), live.ledger.reconcile.bind(live.ledger)];
      (live.ledger as { result: typeof result }).result = (kind, ...rest) => {
        if (kind === knobs.refuseLedgerKind) throw new LedgerRefusal("invalid_argument");
        result(kind, ...rest);
      };
      (live.ledger as { reconcile: typeof reconcile }).reconcile = (kind, ...rest) => {
        if (kind === knobs.refuseLedgerKind) throw new LedgerRefusal("invalid_argument");
        reconcile(kind, ...rest);
      };
    }
    if (knobs.inflateGasWei !== undefined && live.mode === "run") {
      // `finish` に渡る gas の実費に足す（数の記録の予約を越える実費を作る。記録の節 b5 の (e) の注記）。
      const finish = live.attempts.finish.bind(live.attempts);
      (live.attempts as { finish: typeof finish }).finish = (attempt, outcomes, finishOptions) => finish(attempt, outcomes.gas.wei === undefined ? outcomes :{ ...outcomes, gas: { outcome: outcomes.gas.outcome, wei: outcomes.gas.wei + BigInt(knobs.inflateGasWei!) } }, finishOptions);
    }
    if (knobs.overReserveGas === true) {
      // gas の予約の額を、上限より大きくして渡す: 拒むのは、数の記録そのもの（`limit_reached`）。前の 4 つの予約は、`begin` が戻す。
      const reserve = live.ledger.reserve.bind(live.ledger);
      (live.ledger as { reserve: typeof reserve }).reserve = (kind, attempt, wei) => reserve(kind, attempt, kind === "gas" && wei !== undefined ? BigInt(live.scope.limits.maxGasSpendWei) + 1n : wei);
    }
    // 準備の口の向き先を、途中で変えられる写し（道具は、読むたびに `io.facilitatorReady` を見る）。
    const ready: { url: string; token: string } = { ...live.io.facilitatorReady };
    const driven = knobs.notReadyAtStage === undefined ? live : ({ ...live, io: { ...live.io, facilitatorReady: ready } } as typeof live);
    let driver: LiveDriver | undefined;
    driver = liveDriverOf({
      live: driven,
      recordsDir: path.join(path.dirname(process.env[LIVE_ENV.ledgerFile] ?? ""), "records"),
      ...(knobs.failDirFsyncFor === undefined
        ? {}
        : {
            // その名前のファイルだけ、rename の後の directory の fsync を失敗させる（本物の書き方 `writeFileAtomic` に、失敗する fsync を渡す）。
            writeFile: (file: string, text: string): void => {
              if (path.basename(file) !== knobs.failDirFsyncFor) return writeFileAtomic(file, text);
              let renamed = false;
              writeFileAtomic(file, text, {
                open: openSync,
                write: writeSync,
                close: closeSync,
                rename: (from, to) => {
                  renameSync(from, to);
                  renamed = true;
                },
                fsync: (fd) => {
                  if (renamed) throw new Error("directory fsync failed (test knob)");
                  fsyncSync(fd);
                },
              });
            },
          }),
      onStage: (stage) => {
        if (stage === knobs.notReadyAtStage) ready.url = "http://127.0.0.1:1/ready";
        if (stage === knobs.crashAt) crash();
        if (stage === knobs.cancelAt) driver?.cancel();
        // その段で、決めた時間だけ待つ（進んでいる購入の途中に、別の頼みを入れる試験のため）。
        if (stage === knobs.pauseAt) return new Promise<void>((resolve) => setTimeout(resolve, knobs.pauseMs ?? 3_000));
        return undefined;
      },
      ...(knobs.attemptTimeoutMs === undefined ? {} : { attemptTimeoutMs: knobs.attemptTimeoutMs }),
      settleWaitMs: knobs.settleWaitMs ?? 15_000,
      pollMs: knobs.pollMs ?? 200,
    });
    if (live.mode === "reconcile") {
      // `settleOnly`: 数え上げを通らない（`settle` 自身の守りだけを見る）。
      const startup = knobs.settleOnly === undefined ? await driver.startup() : undefined;
      if (startup !== undefined) process.stdout.write(`${JSON.stringify({ event: "startup", hold: startup })}\n`);
      // 数え上げが止めた後に照らし合わせないことは、道具の `settleAll` 自身が守る（ここでは、前と同じに、そのまま呼ぶ）。
      const outcomes = knobs.settleOnly !== undefined ? [await driver.settle(knobs.settleOnly, 0)] : await driver.settleAll(knobs.settleWaitMs ?? 0);
      const report = driver.report();
      process.stdout.write(`${JSON.stringify({ event: "reconciled", outcomes: outcomes.map((o) => ({ attempt: o.attempt, status: o.status, purchase: o.purchase, stop: o.stop ?? null, ...(o.ledgerRefused === undefined ? {} : { ledgerRefused: o.ledgerRefused }) })), unresolved: live.ledger.unresolved().length, rows: report.rows })}\n`);
      await live.close();
      return;
    }
    const commands = process.env[LIVE_DEMO_COMMAND_DIR_ENV];
    if (commands !== undefined && commands !== "") serveCommands(driver, commands);
    const port = Number(new URL(live.running.entryUrl).port);
    process.stdout.write(`${JSON.stringify({ event: "listening", port, routerPort: live.running.routerPort, ...(live.running.facilitatorPort === undefined ? {} : { facilitatorPort: live.running.facilitatorPort }) })}\n`);
  },
  (error: unknown) => {
    process.stderr.write(`${refusalLineOf(error)}\n`);
    process.exit(2);
  },
);
