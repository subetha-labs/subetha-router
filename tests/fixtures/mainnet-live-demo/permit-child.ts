/**
 * 許しの検査（`tests/live/permit.ts`）を、子のプロセスの中で動かす（**試験専用**。タスク P-T14b の b4）。署名器と transport は記録つきの代わり
 * （署名も送信もしない）。env の手順を順に行い、1 つごとに `ok <名前>` か `refused <符号>` を、出力のファイル（親が終わっても残る）と stdout に書く。
 * 最後に、代わりが呼ばれた回数を書く。
 */
import { appendFileSync, existsSync } from "node:fs";

import { permitGatedSigner, permitGatedTransport, type RouterSignBound, type SendExpected } from "../../live/permit.js";
import { LiveRefusal } from "../../live/refusal.js";

const ctx = { ledgerFile: process.env["PERMIT_CHILD_LEDGER"] ?? "", permitDir: process.env["PERMIT_CHILD_DIR"] ?? "", sessionNonce: process.env["PERMIT_CHILD_NONCE"] ?? "" };
const steps = JSON.parse(process.env["PERMIT_CHILD_STEPS"] ?? "[]") as unknown[][];
const outFile = process.env["PERMIT_CHILD_OUT"] ?? "";
const sendExpected = JSON.parse(process.env["PERMIT_CHILD_SEND_EXPECTED"] ?? "{}") as SendExpected;
/** `sign`・`send`: 代わりの署名器・transport が呼ばれた瞬間（= 使った印を置いた後・行いの前）に、このプロセスが落ちる。 */
const crashAt = process.env["PERMIT_CHILD_CRASH"] ?? "";
const crash = (): void => {
  process.kill(process.pid, "SIGKILL");
};

const calls = { sign: 0, send: 0, read: 0 };
const say = (line: string): void => {
  if (outFile !== "") appendFileSync(outFile, `${line}\n`);
  process.stdout.write(`${line}\n`);
};

const transport = permitGatedTransport(
  {
    send: async (body) => {
      if (body.includes("eth_sendRawTransaction")) {
        if (crashAt === "send") crash();
        calls.send += 1;
      } else calls.read += 1;
      return "{}";
    },
  },
  ctx,
  sendExpected,
);

for (const step of steps) {
  const [name, arg, extra] = step as [string, unknown, unknown];
  try {
    if (name === "ready") {
      say(`ready ${String(process.pid)}`);
      continue;
    } else if (name === "wait") {
      while (!existsSync(String(arg))) await new Promise((resolve) => setTimeout(resolve, 50));
    } else if (name === "sign") {
      const bound = arg as RouterSignBound;
      const signer = permitGatedSigner(
        {
          address: bound.payer as `0x${string}`,
          signTypedData: async () => {
            if (crashAt === "sign") crash();
            calls.sign += 1;
            return "0x01";
          },
        },
        ctx,
        bound.url,
      );
      // `extra`: 文字列 = primaryType。object = 時間（今からの秒）・nonce・署名する値の上書き（子の範囲と違う値が署名器に届いた時を見る）。
      const patch = (typeof extra === "object" && extra !== null ? extra : {}) as { validAfterOffset?: number; validBeforeOffset?: number; nonce?: string; message?: Record<string, string>; domain?: Record<string, unknown> };
      const now = Math.floor(Date.now() / 1000);
      const message: Record<string, unknown> = {
        from: bound.payer,
        to: bound.payTo,
        value: BigInt(bound.amount),
        validAfter: patch.validAfterOffset === undefined ? 0n : BigInt(now + patch.validAfterOffset),
        validBefore: BigInt(now + (patch.validBeforeOffset ?? 60)),
        nonce: patch.nonce ?? `0x${"22".repeat(32)}`,
        ...(patch.message ?? {}),
      };
      if (typeof message["value"] === "string") message["value"] = BigInt(message["value"]);
      await signer.signTypedData({
        domain: { name: "USDC", version: "2", chainId: bound.chainId, verifyingContract: bound.asset, ...(patch.domain ?? {}) },
        types: {},
        primaryType: typeof extra === "string" ? extra : "TransferWithAuthorization",
        message,
      });
    } else if (name === "send") {
      await transport.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [arg] }), new AbortController().signal);
    } else if (name === "send_body") {
      await transport.send(String(arg), new AbortController().signal);
    } else if (name === "read") {
      await transport.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getTransactionCount", params: ["0x0", "latest"] }), new AbortController().signal);
    }
    say(`ok ${name}`);
  } catch (error) {
    say(`refused ${error instanceof LiveRefusal ? error.code : "unexpected"}`);
  }
}
say(`inner sign=${String(calls.sign)} send=${String(calls.send)} read=${String(calls.read)}`);
process.exit(0);
