/**
 * mainnet の形の Router の子（**試験専用**。タスク P-T11）。本番の Router の子（`tools/remote-router-process.ts`）は mainnet を拒んだままなので、
 * 試験の harness（`mainnet-shape-host.ts`）はこの子を起動する。中身は本番と同じ組み立て（`mainnetRouterProcessCapabilitiesOf` → `startRouter`）に、
 * 試験だけの部品を足したもの:
 * - 84532 の試験の束と試験の表（`baseSepoliaShapeConstantsOf`・`TEST_BASE_SEPOLIA_SHAPE_NETWORKS`）
 * - 受信の証拠の読み手（本物の `EvmEvidenceReader`）。transport は試験が立てた合成の chain（`http://127.0.0.1:<port>` ちょうど、redirect なし）だけ
 * - 上流への transport の名前解決と CA（試験の上流の fixture へ）
 * 送信の鍵は起動側が組み立てた env の試験の値（資金なし）。本物の RPC・本物の鍵・送信は無い。
 */
import { appendFileSync, readFileSync } from "node:fs";

import { EvmEvidenceReader, type EvidenceRpcTransport } from "../../src/adapters/chain/evm-evidence-reader.js";
import { reportStartupFailure, startRouter, type DynamicTransportHooks, type RouterCapabilities } from "../../src/main.js";
import { MAINNET_WITNESS_ENV, mainnetRouterProcessCapabilitiesOf } from "../../tools/rails-entry.js";
import { FIXTURE_PUBLIC_ADDRESS, UnmappedFixtureHostError } from "./dynamic/dial.js";
import { MAINNET_SHAPE_TEST_ENV, shapeBundleOf, syntheticChainTransportOrExit } from "./mainnet-shape-host.js";

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    process.stderr.write(`${name} is required\n`);
    process.exit(2);
  }
  return value;
}

const E = MAINNET_SHAPE_TEST_ENV;
// 最初に: 合成の chain（loopback）だけに届く transport。合わない URL なら何も読まずに 2 で終わる。
const chain = syntheticChainTransportOrExit(process.env);
// 束と表は起動側と同じ選択（既定は 84532 の試験の束。P-T12 の 8453 の試験の束は env で選ぶ）。
const { constants: bundle, networks } = shapeBundleOf(process.env, Number(required(E.facilitatorPort)));
const shape = bundle.mainnetShape!;
// SIGKILL の試験だけ: 自分の pid を書く。
const pidsFile = process.env[E.pids];
if (pidsFile !== undefined && pidsFile !== "") appendFileSync(pidsFile, `router ${String(process.pid)}\n`);
const transport: EvidenceRpcTransport = { send: (body, signal) => chain.send(body, signal) };
const document = JSON.parse(readFileSync(required("ROUTER_CONFIG_PATH"), "utf8")) as { x402: { inboundEvidence: Record<string, Record<string, unknown>> } };
const raw = document.x402.inboundEvidence[shape.network]!;
const reader = new EvmEvidenceReader({
  config: {
    network: shape.network,
    confirmations: Number(raw["confirmations"]),
    pollMs: Number(raw["pollMs"]),
    budgetMs: Number(raw["budgetMs"]),
    searchReserveMs: Number(raw["searchReserveMs"]),
    rpcTimeoutMs: Number(raw["rpcTimeoutMs"]),
    blockSkewToleranceSeconds: Number(raw["blockSkewToleranceSeconds"]),
    logWindowBlocks: Number(raw["logWindowBlocks"]),
    logChunkBlocks: Number(raw["logChunkBlocks"]),
    witnessLogWindowBlocks: Number(raw["witnessLogWindowBlocks"]),
    maxAncestryBlocks: Number(raw["maxAncestryBlocks"]),
    expectedImplementation: String(raw["expectedImplementation"]).toLowerCase(),
  },
  shape,
  transport,
});

const dial = JSON.parse(required(E.dialMap)) as Record<string, number>;
const hooks: DynamicTransportHooks = {
  interfaces: () => [],
  tls: { ca: [readFileSync(required(E.caPath), "utf8")] },
  lookup: (_hostname, _options, callback) => {
    callback(null, [{ address: FIXTURE_PUBLIC_ADDRESS, family: 4 }]);
  },
  dialForTest: (target) => {
    if (!Object.hasOwn(dial, target.hostname)) throw new UnmappedFixtureHostError();
    return { host: "127.0.0.1", port: dial[target.hostname]! };
  },
};

// 背景の見届けの試験だけ: 入口が生成した見届けの設定の間隔を短くする（ほかの値はそのまま）。
const witnessIntervalMs = process.env[E.witnessIntervalMs];
const routerEnv: NodeJS.ProcessEnv =
  witnessIntervalMs === undefined || witnessIntervalMs === ""
    ? process.env
    : { ...process.env, [MAINNET_WITNESS_ENV]: JSON.stringify({ ...(JSON.parse(required(MAINNET_WITNESS_ENV)) as Record<string, unknown>), intervalMs: Number(witnessIntervalMs) }) };

const capabilities: RouterCapabilities = {
  ...mainnetRouterProcessCapabilitiesOf(routerEnv, { reader, monotonicNow: () => performance.now() }, networks),
  deploymentConstantsForTest: bundle,
  knownNetworksForTest: networks,
  dynamicTransportHooksForTest: hooks,
  checkedConfigDocument: document as unknown as Record<string, unknown>,
};
startRouter(capabilities).catch(reportStartupFailure);
