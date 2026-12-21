/**
 * 本物の mainnet の形の facilitator の子（**試験専用の入口**。タスク P-T12）。起動側（`startMainnetShapeHostForTest`）が、本番と同じ組み立ての env
 * （`EVM_FACILITATOR_MAINNET_*`）で起動する。中身は本物の facilitator の試験の入口 `startMainnetFacilitatorForTest`（`tools/evm-facilitator-mainnet.ts`。
 * 起動の確かめ・手数料の形・journal の印と控え・lock・送る順・receipt の結び付け・費用・drain は全て本物）。試験だけが差し替えるもの:
 * - 束: Base mainnet の試験の束（`baseMainnetShapeConstantsOf`。本番の道の核は 8453 だけを受ける）。`MAINNET_SHAPE_TEST_BUNDLE=84532` と明示した時だけ、
 *   84532 の試験の束を、試験だけの factory（`mainnet-shape-84532-factory.ts`。P-T14b の b2）で動かす。
 *   `MAINNET_SHAPE_TEST_PRODUCTION_BUNDLE=1` なら本番の束を渡す（env を読む前に本番の拒否で止まることの試験）。
 * - 送る側の transport: env の送信の RPC の URL は使わず、試験が立てた合成の chain の送信の口（`http://127.0.0.1:<port>` ちょうど）だけ。
 * - settle の読み取りと SDK の verify（`chainIoOf`）: 合成の chain への JSON-RPC の小さな読み手と、手元の EIP-712 の署名の確かめ
 *   （本物の SDK の verify は合成の chain に無い contract の simulate を要るので、ここだけは試験の部品）。
 * - 準備の口: 常に準備あり（核が gas・残高・上限の条件を足す）。
 * 本物の RPC・本物の鍵・資金は無い（gas の鍵は試験の中で作った鍵）。`src/`・`tools/` はこの module を使わない（試験で固定する）。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { toFunctionSelector, verifyTypedData, type Hex } from "viem";

import { nodeDurableFs, writeCheckpointDurably } from "../../src/core/journal.js";
import { PRODUCTION_DEPLOYMENT_CONSTANTS } from "../../src/deployment-constants.js";
import { MAINNET_FACILITATOR_ENV } from "../../src/shared/self-facilitator.js";
import {
  acquireFacilitatorLock,
  createFileJournal,
  facilitatorLockPathOf,
  StartupError,
  type ChainReader,
  type FacilitatorCopy,
  type LogView,
  type ReceiptView,
  type SdkVerify,
} from "../../tools/evm-facilitator.js";
import { startMainnetFacilitatorForTest, type MainnetChainReads } from "../../tools/evm-facilitator-mainnet.js";
import { TOPIC_AUTHORIZATION_USED } from "./chain-rpc.js";
import { startBaseSepoliaShapeFacilitatorForTest } from "./mainnet-shape-84532-factory.js";
import { MAINNET_SHAPE_TEST_ENV, baseMainnetShapeConstantsOf, baseSepoliaShapeConstantsOf, syntheticChainTransportOf, SYNTHETIC_CHAIN_URL_REFUSAL } from "./mainnet-shape-host.js";

const E = MAINNET_SHAPE_TEST_ENV;
const F = MAINNET_FACILITATOR_ENV;
const out = { stdout: (text: string) => void process.stdout.write(text), stderr: (text: string) => void process.stderr.write(text) };
const fail = (message: string): never => {
  process.stderr.write(`evm-facilitator-mainnet: ${message}\n`);
  process.exit(1);
};

const callsFile = process.env[E.calls];
const record = (line: string): void => {
  if (callsFile !== undefined && callsFile !== "") appendFileSync(callsFile, `${line} ${String(process.pid)}\n`);
};

const AUTHORIZATION_STATE = toFunctionSelector("authorizationState(address,bytes32)");

const AUTH_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** 合成の chain への JSON-RPC の小さな読み手（settle の読み取り。値の形の確かめは核の `strictReaderOf` が行う）。 */
function readsOf(send: (body: string, signal: AbortSignal) => Promise<string>, chainId: number): MainnetChainReads {
  let id = 50_000;
  const rpc = async (method: string, params: unknown[]): Promise<unknown> => {
    id += 1;
    const answer = JSON.parse(await send(JSON.stringify({ jsonrpc: "2.0", id, method, params }), AbortSignal.timeout(5_000))) as { result?: unknown; error?: unknown };
    if (answer.error !== undefined) throw new Error("rpc error");
    return answer.result;
  };
  const block = async (tag: string): Promise<{ number: string; timestamp: string }> => (await rpc("eth_getBlockByNumber", [tag, false])) as { number: string; timestamp: string };
  const reader: ChainReader = {
    authorizationState: async (asset, from, nonce) => {
      const data = `${AUTHORIZATION_STATE}${from.slice(2).toLowerCase().padStart(64, "0")}${nonce.slice(2).toLowerCase()}`;
      return BigInt(String(await rpc("eth_call", [{ to: asset, data }, "latest"]))) === 1n;
    },
    blockNumber: async () => BigInt((await block("latest")).number),
    blockTimestamp: async (n) => Number(BigInt((await block(`0x${n.toString(16)}`)).timestamp)),
    authorizationUsedLogs: async (asset, from, nonce, fromBlock, toBlock) => {
      const logs = (await rpc("eth_getLogs", [{ address: asset, fromBlock: `0x${fromBlock.toString(16)}`, toBlock: `0x${toBlock.toString(16)}`, topics: [TOPIC_AUTHORIZATION_USED, `0x${from.slice(2).toLowerCase().padStart(64, "0")}`, nonce.toLowerCase()] }])) as Array<{ transactionHash: Hex; blockNumber: string }>;
      return logs.map((l) => ({ transactionHash: l.transactionHash, blockNumber: BigInt(l.blockNumber) }));
    },
    receipt: async (hash) => {
      const r = (await rpc("eth_getTransactionReceipt", [hash])) as Record<string, unknown> | null;
      if (r === null) return undefined;
      const view: ReceiptView = {
        status: r["status"] === "0x1" ? "success" : "reverted",
        blockNumber: BigInt(String(r["blockNumber"])),
        gasUsed: BigInt(String(r["gasUsed"])),
        effectiveGasPrice: BigInt(String(r["effectiveGasPrice"])),
        ...(typeof r["l1Fee"] === "string" ? { l1FeeWei: BigInt(r["l1Fee"]) } : {}),
        logs: (r["logs"] as Array<{ address: string; topics: string[]; data: string }>).map((l): LogView => ({ address: l.address, topics: [...l.topics], data: l.data }) as LogView),
      };
      return view;
    },
    waitForReceipt: async () => undefined,
    // 見積もり（合成の chain の固定の値。上限の内）。
    feesPerGas: async () => ({ maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1_000n }),
    estimateTransferGas: async () => 88_000n,
    nativeBalance: async (address) => BigInt(String(await rpc("eth_getBalance", [address, "latest"]))),
  };
  /** 手元の EIP-712 の確かめ（SDK の verify の代わり。署名が authorization の from に戻ること、額・受取先が要件と同じこと）。 */
  const verify: SdkVerify = async (paymentPayload, paymentRequirements) => {
    const payload = paymentPayload["payload"] as { authorization: { from: Hex; to: Hex; value: string; validAfter: string; validBefore: string; nonce: Hex }; signature: Hex };
    const requirements = paymentRequirements as { asset: Hex; amount: string; payTo: string; extra: { name: string; version: string } };
    const a = payload.authorization;
    record("sdk_verify");
    const ok =
      a.to.toLowerCase() === requirements.payTo.toLowerCase() &&
      a.value === requirements.amount &&
      (await verifyTypedData({
        address: a.from,
        domain: { name: requirements.extra.name, version: requirements.extra.version, chainId, verifyingContract: requirements.asset },
        types: AUTH_TYPES,
        primaryType: "TransferWithAuthorization",
        message: { from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce },
        signature: payload.signature,
      }).catch(() => false));
    return ok ? { isValid: true, payer: a.from } : { isValid: false, invalidReason: "invalid_exact_evm_payload_signature" };
  };
  return { reader, verify, maxLogRange: 5_000n };
}

function fileCopyOf(file: string): FacilitatorCopy {
  return {
    read: async () => {
      try {
        return JSON.parse(await readFile(file, "utf8")) as unknown;
      } catch (error) {
        if ((error as { code?: unknown }).code === "ENOENT") return undefined;
        throw error;
      }
    },
    write: (checkpoint) => writeCheckpointDurably(nodeDurableFs, file, checkpoint),
  };
}

async function main(): Promise<void> {
  record("start");
  const env = process.env;
  const port = Number(env[E.facilitatorPort] ?? "0");
  // 束の選択（P-T14b の b2）: `MAINNET_SHAPE_TEST_BUNDLE=84532` と明示した時だけ、84532 の試験の束と試験だけの factory。無い・`8453` は今までどおり。
  const sepolia = env[E.bundle] === "84532";
  const constants = env[E.productionBundle] === "1" ? PRODUCTION_DEPLOYMENT_CONSTANTS : sepolia ? baseSepoliaShapeConstantsOf(port) : baseMainnetShapeConstantsOf(port);
  const start = sepolia ? startBaseSepoliaShapeFacilitatorForTest : startMainnetFacilitatorForTest;
  const chainUrl = env[E.sendChainUrl] ?? env[E.chainUrl] ?? "";
  const journalFile = env[F.journal] ?? "";
  const checkpoint = env[F.checkpoint] ?? "";
  if (constants.mainnetShape !== undefined) {
    if (journalFile === "" || checkpoint === "") fail("journal_copy_missing");
    mkdirSync(path.dirname(journalFile), { recursive: true, mode: 0o700 });
  }
  const initial = env[F.initialFundedWei];
  const running = await start({
    constants,
    env,
    transportOf: () => {
      const t = syntheticChainTransportOf(chainUrl);
      return { send: (body, signal) => t.send(body, signal) };
    },
    chainIoOf: ({ transport }) => readsOf((body, signal) => transport.send(body, signal), constants.mainnetShape!.chainId),
    journal: createFileJournal(journalFile, undefined, { mainnetNetwork: constants.mainnetShape?.network ?? "" }),
    lock: () => acquireFacilitatorLock(facilitatorLockPathOf(journalFile)),
    copy: fileCopyOf(checkpoint),
    deploymentId: env[F.deploymentId] ?? "",
    ...(initial === undefined || initial === "" ? {} : { initialFundedWei: BigInt(initial) }),
    readinessForTest: () => true,
    // 核の log（決まった欄だけ。鍵・token・RPC の URL を含まない）を、呼ばれた回数のファイルの隣に書く（試験の診断）。
    ...(callsFile === undefined || callsFile === "" ? {} : { log: (event: Readonly<Record<string, unknown>>) => appendFileSync(`${callsFile}.events`, `${JSON.stringify(event)}\n`) }),
    out,
  });
  record("listening");
  process.on("SIGTERM", () => {
    record("sigterm");
    running.close().then(
      () => {
        process.stderr.write("facilitator drain: complete\n");
        process.exit(0);
      },
      () => process.exit(1),
    );
  });
}

main().catch((error: unknown) => {
  if (error instanceof StartupError) fail(error.message);
  if (error instanceof Error && error.message === SYNTHETIC_CHAIN_URL_REFUSAL) fail("rpc_transport_unavailable");
  fail("internal_error");
});
