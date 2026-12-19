/**
 * 数の記録（`tests/live/ledger.ts`）を別のプロセスで持つ子（**試験専用**。タスク P-T14b の b4）。同時の起動（lock）と、行いの途中で落ちた
 * プロセス（SIGKILL）の試験に使う。env の手順を順に行い、1 つごとに `ok <名前>` か `refused <符号>` を 1 行出す。`hold` は
 * `{"event":"listening","port":1}` を出して、止められるまで lock を持ったまま待つ。
 */
import { initCountLedger, LedgerRefusal, openCountLedger, type CountLedger, type LedgerIdentity, type LedgerKind, type LedgerOutcome } from "../../live/ledger.js";

const file = process.env["LEDGER_CHILD_FILE"] ?? "";
const identity = JSON.parse(process.env["LEDGER_CHILD_IDENTITY"] ?? "{}") as LedgerIdentity;
const steps = JSON.parse(process.env["LEDGER_CHILD_STEPS"] ?? "[]") as string[][];

let ledger: CountLedger | undefined;
let holding = false;
for (const step of steps) {
  const [name, kind, attempt, a, b] = step;
  try {
    if (name === "init") initCountLedger(file, identity);
    else if (name === "open") ledger = openCountLedger(file, identity);
    else if (name === "reserve") ledger!.reserve(kind as LedgerKind, attempt!, a === undefined ? undefined : BigInt(a));
    else if (name === "grant") ledger!.grant(kind as LedgerKind, attempt!, a!, b);
    else if (name === "result") ledger!.result(kind as LedgerKind, attempt!, a as LedgerOutcome, b === undefined ? undefined : BigInt(b));
    else if (name === "hold") {
      holding = true;
      process.stdout.write(`${JSON.stringify({ event: "listening", port: 1 })}\n`);
      setInterval(() => {}, 1_000);
      break;
    }
    process.stdout.write(`ok ${String(name)}\n`);
  } catch (error) {
    process.stdout.write(`refused ${error instanceof LedgerRefusal ? error.code : "unexpected"}\n`);
    break;
  }
}
if (!holding) process.exit(0);
