/**
 * credential handover の wire 用の Router の子 process（試験基盤。**製品コードではない**。`docs/credential-handover-design.md` §10、タスク T-8）。
 * **実 `startRouter`**（`ROUTER_ADAPTER_MODE=real`。設定・合成・journal の lock・照合・listen は製品の経路）に、試験専用の能力だけを注入する:
 * - EVM の署名能力: 起動ごとの乱数鍵（資金なし。上流用の署名は Provider の fixture の検証にだけ使う。チェーンには出ない）
 * - transport: 名前解決は公開アドレスを返し（宛先の判定は本番と同じ）、TCP の行き先だけを loopback の fixture へ。`127.0.0.1` の literal（合成 Coordinator）はそのまま
 * - `fixtureFacilitators: true`（合成 Coordinator が loopback のため）、試験の network の表
 * - 停止点（`HandoverHooksForTest.stop`）: `HANDOVER_STOP_AT` の点で合図のファイルを書いて永遠に待つ（親が SIGKILL する）
 *
 * env: `ROUTER_*`（通常の設定）、`SUBETHA_TEST_DIAL_MAP`（JSON `{ "<host>": <port> }`）、`SUBETHA_TEST_CA_PATH`（試験用 CA の PEM）、
 *      `HANDOVER_STOP_AT`・`HANDOVER_STOP_SIGNAL`（任意）、`SUBETHA_TEST_TEMPO_RPC_URL`・`SUBETHA_TEST_TEMPO_SIGN_LOG`（任意。上流が MPP のプロファイルの試験）。
 */
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import { createClient, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { tempoModerato } from "viem/tempo/chains";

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
  if (signalFile !== "") {
    // 一時ファイルに書いてから名前を変える（親が書きかけの合図を読まないように）。
    const temporary = `${signalFile}.tmp`;
    writeFileSync(temporary, JSON.stringify({ point, ...(paymentId === undefined ? {} : { paymentId }) }));
    renameSync(temporary, signalFile);
  }
  await new Promise<never>(() => undefined);
}

const evm = createRealEvmCapability(generatePrivateKey());
/**
 * 上流が MPP の受け渡しの試験（`SUBETHA_TEST_TEMPO_RPC_URL` があるときだけ）: Tempo の能力は起動ごとの乱数鍵（資金なし）と、合成の RPC を指す素の http の client。
 * RPC の URL は `dependencyUrls` で申告する（上流の宛先にできない）。Router の送出は無い（rail は用意と署名だけ）。
 */
const tempoRpcUrl = process.env["SUBETHA_TEST_TEMPO_RPC_URL"] ?? "";
const tempoKey = tempoRpcUrl === "" ? undefined : privateKeyToAccount(generatePrivateKey());
/** 元の鍵の `signTransaction` の呼び出しを 1 行ずつ残す（試験が、子をまたいで署名の回数を数える）。値は書かない。 */
const tempoSignLog = process.env["SUBETHA_TEST_TEMPO_SIGN_LOG"] ?? "";
/**
 * rail に渡す account: 元の鍵を包み、鍵の呼び出しの前後に停止点を置く（`tempo_before_key`: 署名の前の記録の後・鍵の前、`tempo_after_key`: 署名の後・結果を返す前）。
 * 署名の対象には手を加えない。
 */
const tempoAccount =
  tempoKey === undefined
    ? undefined
    : ({
        ...tempoKey,
        signTransaction: (async (transaction: never, options?: never) => {
          await stop("tempo_before_key");
          if (tempoSignLog !== "") appendFileSync(tempoSignLog, "signTransaction\n");
          const raw = await tempoKey.signTransaction(transaction, options);
          await stop("tempo_after_key");
          return raw;
        }) as typeof tempoKey.signTransaction,
      } as typeof tempoKey);
const tempoClient = tempoRpcUrl === "" ? undefined : createClient({ chain: tempoModerato, transport: http(tempoRpcUrl, { retryCount: 0 }) });
const capabilities: RouterCapabilities = {
  evmSigning: evm.capability("eip155:84532"),
  ...(tempoAccount === undefined || tempoClient === undefined
    ? {}
    : { mppTempo: { chainId: 42_431, account: tempoAccount as never, getClient: () => tempoClient as never, mode: "pull" as const, kind: "real-key" as const }, dependencyUrls: [tempoRpcUrl] }),
  fixtureFacilitators: true,
  knownNetworksForTest: TEST_NETWORKS,
  dynamicTransportHooksForTest: hooks,
  transportHooksForTest: hooks,
  handoverHooksForTest: { stop },
};
// Router の送信鍵のアドレス（公開情報。試験が領収の payer と上流用の署名の署名者を照合する）。
process.stdout.write(`${JSON.stringify({ event: "operator", address: evm.address, ...(tempoAccount === undefined ? {} : { tempoAddress: tempoAccount.address }) })}\n`);
startRouter(capabilities).catch(reportStartupFailure);
