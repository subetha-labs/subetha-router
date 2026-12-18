/**
 * mainnet の形の facilitator の子の偽物（**試験専用**。タスク P-T11）。起動側（`startMainnetShapeHostForTest`）が本物の facilitator の子と同じ env
 * （`EVM_FACILITATOR_MAINNET_*`）で起動する。プロセスの境で見える振る舞いだけを再現する（応答の決まり 版 1。`src/shared/facilitator-profile.ts`）。
 * 応答は本物の facilitator（`tools/evm-facilitator.ts` の mainnet の枠）の答えと同じ形・同じ語にそろえる:
 * - `fail_before_listen`: 起動の確かめに落ちた時と同じく、listen の前に 1 で終わる（`refusal` があれば、その固定の語を本物と同じ形で標準エラーに出す）
 * - `cap_exhausted`: gas の累計の上限を使い切った facilitator。準備なし: verify は 503 `facilitator_not_ready`、settle は 400 `gas_cap_reached`
 *   （本物: `evm-facilitator-mainnet-gas.test.ts` の「上限に達した後の再起動」と「準備なしの verify」）
 * - `nonce_blocked`: 署名者の nonce が説明できない（network を保留）facilitator。verify は 503 `facilitator_not_ready`、settle は 503 `network_held`
 *   （本物: `evm-facilitator-mainnet-send.test.ts`・`-recovery.test.ts`）
 * - `ready`: verify は有効、settle は合成の chain に取引を載せて（`/include`）その hash を成功として返す（正直な facilitator）
 * - `settle_lost`: settle は取引を載せた後、答えずに接続を切る（chain では払われたが、Router は `source_settled` を書けない）
 * - `exit_after_listen`: listen した後、すぐ 1 で終わる（途中で落ちる）
 * 振る舞いは制御のファイル（JSON `{"mode": ..., "refusal"?: ...}`）を要求ごとに読み直して決める。呼ばれた回数は 1 行ずつ記録のファイルに書く。
 * 合成の chain には loopback の合成のサーバだけ（`syntheticChainTransportOrExit`。合わない URL なら何もせずに 2 で終わる）。
 * 本物の鍵・RPC・送信は無い（gas の鍵の env は読まない）。
 */
import { appendFileSync, readFileSync } from "node:fs";
import http from "node:http";

import { MAINNET_FACILITATOR_ENV } from "../../src/shared/self-facilitator.js";
import { MAINNET_SHAPE_TEST_ENV, syntheticChainTransportOrExit } from "./mainnet-shape-host.js";

type Mode = "fail_before_listen" | "cap_exhausted" | "nonce_blocked" | "ready" | "settle_lost" | "exit_after_listen";

// 最初に: 合成の chain（loopback）だけに届く transport。
const chain = syntheticChainTransportOrExit(process.env);

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    process.stderr.write(`${name} is required\n`);
    process.exit(2);
  }
  return value;
}

const E = MAINNET_SHAPE_TEST_ENV;
const port = Number(required(E.facilitatorPort));
const controlFile = required(E.control);
const callsFile = required(E.calls);
const token = required(MAINNET_FACILITATOR_ENV.token);
const readinessToken = required(MAINNET_FACILITATOR_ENV.readinessToken);
const network = required(MAINNET_FACILITATOR_ENV.networks);

interface Control {
  readonly mode: Mode;
  /** `fail_before_listen` の固定の語（本物の facilitator の起動の断りと同じ形で出す）。 */
  readonly refusal?: string;
  /** listen を遅らせる（ms。立て直しの途中の停止の試験）。 */
  readonly listenDelayMs?: number;
  /** SIGTERM の後の終了の code（既定 0。0 でなければ drain の行を出さない）。 */
  readonly drainExitCode?: number;
  /** verify の答えを遅らせる（ms。止める途中に購入を進行中にしておく試験）。 */
  readonly verifyDelayMs?: number;
}
const controlOf = (): Control => JSON.parse(readFileSync(controlFile, "utf8")) as Control;
const modeOf = (): Mode => controlOf().mode;
const record = (line: string): void => appendFileSync(callsFile, `${line} ${String(process.pid)}\n`);

record("start");
if (modeOf() === "fail_before_listen") {
  const refusal = controlOf().refusal;
  process.stderr.write(`evm-facilitator-mainnet: ${refusal ?? "preflight_rpc_unavailable"}\n`);
  process.exit(1);
}

function reply(response: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
  response.end(text);
}

const server = http.createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    void (async () => {
      const auth = request.headers.authorization;
      const mode = modeOf();
      const ready = mode === "ready" || mode === "settle_lost";
      if (request.method === "GET" && request.url === "/ready") {
        if (auth !== `Bearer ${readinessToken}`) return reply(response, 403, { error: "forbidden" });
        return reply(response, ready ? 200 : 503, { ready });
      }
      if (request.method !== "POST" || (request.url !== "/verify" && request.url !== "/settle")) return reply(response, 404, { error: "not_found" });
      if (auth !== `Bearer ${token}`) return reply(response, 403, { error: "forbidden" });
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { paymentPayload: { payload: { authorization: { from: string; to: string; value: string; nonce: string } } } };
      const authorization = body.paymentPayload.payload.authorization;
      if (request.url === "/verify") {
        record("verify");
        const delayMs = controlOf().verifyDelayMs ?? 0;
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
        if (!ready) return reply(response, 503, { isValid: false, invalidReason: "facilitator_not_ready" });
        return reply(response, 200, { isValid: true, payer: authorization.from });
      }
      record("settle");
      if (mode === "cap_exhausted") return reply(response, 400, { success: false, errorReason: "gas_cap_reached", network });
      if (mode === "nonce_blocked") return reply(response, 503, { success: false, errorReason: "network_held", network });
      if (!ready) return reply(response, 503, { success: false, errorReason: "facilitator_not_ready", network });
      const included = await chain.include(JSON.stringify(authorization));
      const { hash } = (await included.json()) as { hash: string };
      if (mode === "settle_lost") {
        record("settle_lost");
        response.socket?.destroy();
        return;
      }
      return reply(response, 200, { success: true, transaction: hash, network, payer: authorization.from });
    })().catch(() => reply(response, 500, { error: "internal" }));
  });
});

setTimeout(() => {
  server.listen(port, "127.0.0.1", () => {
    record("listening");
    process.stdout.write(`${JSON.stringify({ event: "listening", port })}\n`);
    if (modeOf() === "exit_after_listen") setTimeout(() => process.exit(1), 50);
  });
}, controlOf().listenDelayMs ?? 0);

process.on("SIGTERM", () => {
  record("sigterm");
  server.close();
  const code = controlOf().drainExitCode ?? 0;
  if (code === 0) process.stderr.write("facilitator drain: complete\n");
  process.exit(code);
});
