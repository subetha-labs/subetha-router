/**
 * credential handover の wire 用の Router の子 process（試験基盤。**製品コードではない**。`docs/credential-handover-design.md` §10、タスク T-8）。
 * **実 `startRouter`**（`ROUTER_ADAPTER_MODE=real`。設定・合成・journal の lock・照合・listen は製品の経路）に、試験専用の能力だけを注入する:
 * - EVM の署名能力: 起動ごとの乱数鍵（資金なし。上流用の署名は Provider の fixture の検証にだけ使う。チェーンには出ない）
 * - transport: 名前解決は公開アドレスを返し（宛先の判定は本番と同じ）、TCP の行き先だけを loopback の fixture へ。`127.0.0.1` の literal（合成 Coordinator）はそのまま
 * - `fixtureFacilitators: true`（合成 Coordinator が loopback のため）、試験の network の表
 * - 停止点（`HandoverHooksForTest.stop`）: `HANDOVER_STOP_AT` の点で合図のファイルを書いて永遠に待つ（親が SIGKILL する）
 *
 * env: `ROUTER_*`（通常の設定）、`SUBETHA_TEST_DIAL_MAP`（JSON `{ "<host>": <port> }`）、`SUBETHA_TEST_CA_PATH`（試験用 CA の PEM）、
 *      `HANDOVER_STOP_AT`・`HANDOVER_STOP_SIGNAL`（任意）。
 */
import { readFileSync, writeFileSync } from "node:fs";

import { generatePrivateKey } from "viem/accounts";

import { reportStartupFailure, startRouter, type DynamicTransportHooks, type RouterCapabilities } from "../../src/main.js";
import { createRealEvmCapability } from "../../tools/real-evm-capability.js";
import { FIXTURE_PUBLIC_ADDRESS, UnmappedFixtureHostError } from "./dynamic/dial.js";
import { TEST_NETWORKS } from "./known-networks.js";

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    process.stderr.write(`${name} is required\n`);
    process.exit(2);
  }
  return value;
}

const dial = JSON.parse(required("SUBETHA_TEST_DIAL_MAP")) as Record<string, number>;
const hooks: DynamicTransportHooks = {
  interfaces: () => [],
  tls: { ca: [readFileSync(required("SUBETHA_TEST_CA_PATH"), "utf8")] },
  lookup: (_hostname, _options, callback) => {
    callback(null, [{ address: FIXTURE_PUBLIC_ADDRESS, family: 4 }]);
  },
  dialForTest: (target) => {
    // loopback の literal（合成 Coordinator。fixture の能力のある transport だけがここまで来る）は差し替えない。
    if (target.hostname === "127.0.0.1") return undefined;
    if (!Object.hasOwn(dial, target.hostname)) throw new UnmappedFixtureHostError();
    return { host: "127.0.0.1", port: dial[target.hostname]! };
  },
};

const stopAt = process.env["HANDOVER_STOP_AT"] ?? "";
const signalFile = process.env["HANDOVER_STOP_SIGNAL"] ?? "";
/** 停止点: 合図を書いて永遠に待つ（この後の行は実行されない）。 */
async function stop(point: string, paymentId?: string): Promise<void> {
  if (stopAt === "" || stopAt !== point) return;
  if (signalFile !== "") writeFileSync(signalFile, JSON.stringify({ point, ...(paymentId === undefined ? {} : { paymentId }) }));
  await new Promise<never>(() => undefined);
}

const evm = createRealEvmCapability(generatePrivateKey());
const capabilities: RouterCapabilities = {
  evmSigning: evm.capability("eip155:84532"),
  fixtureFacilitators: true,
  knownNetworksForTest: TEST_NETWORKS,
  dynamicTransportHooksForTest: hooks,
  transportHooksForTest: hooks,
  handoverHooksForTest: { stop },
};
// Router の送信鍵のアドレス（公開情報。試験が領収の payer と上流用の署名の署名者を照合する）。
process.stdout.write(`${JSON.stringify({ event: "operator", address: evm.address })}\n`);
startRouter(capabilities).catch(reportStartupFailure);
