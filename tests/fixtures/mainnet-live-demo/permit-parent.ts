/**
 * 許しを出す親の代わり（**試験専用**。タスク P-T14b の b4）: 数の記録を初期化して持ち、Router の署名を 1 件予約して許しを出し、許しの検査の子
 * （`permit-child.ts`）を自分の子として起動する。親が試みの途中で落ちた時（SIGKILL）に、残った子が許しを使えないことを見るのに使う。
 */
import { spawn } from "node:child_process";
import path from "node:path";

import { initCountLedger, openCountLedger, type LedgerIdentity } from "../../live/ledger.js";
import { ensurePermitDir } from "../../live/permit.js";

const file = process.env["PERMIT_CHILD_LEDGER"] ?? "";
const dir = process.env["PERMIT_CHILD_DIR"] ?? "";
const identity = JSON.parse(process.env["PERMIT_PARENT_IDENTITY"] ?? "{}") as LedgerIdentity;

initCountLedger(file, identity);
const ledger = openCountLedger(file, identity);
ensurePermitDir(dir, true);
ledger.reserve("router_sign", "a-1");
ledger.grant("router_sign", "a-1", process.env["PERMIT_PARENT_BOUND"] ?? "", process.env["PERMIT_PARENT_TERMS"] ?? "");

// 起動の印は、子の起動の env でだけ渡す。
const child = spawn(process.execPath, ["--import", "tsx", path.resolve(import.meta.dirname, "permit-child.ts")], { cwd: path.resolve(import.meta.dirname, "../../.."), env: { ...process.env, PERMIT_CHILD_NONCE: ledger.sessionNonce }, stdio: "ignore" });
child.unref();
process.stdout.write(`${JSON.stringify({ event: "listening", port: 1, child: child.pid })}\n`);
setInterval(() => {}, 1_000);
