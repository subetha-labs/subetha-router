/**
 * 84532（Base Sepolia の形）の組で本物の facilitator の核を動かす、手元の試験の部品（**試験専用**。タスク P-T14b の b2）。
 *
 * `mainnet-send.ts`（8453 の部品）の journal・控え・送る口・読み取りの偽物をそのまま使い、chain の identity（chain id・USDC・実装・domain）と
 * 束と要求だけを 84532 のものに替える。核を組むのは試験だけの factory（`mainnet-shape-84532-factory.ts`）。本物の RPC・本物の鍵は使わない。
 */
import { domainSeparator } from "viem";

import type { FacilitatorResponse, Hex, JournalRecord } from "../../tools/evm-facilitator.js";
import type { CreatedMainnetFacilitator, MainnetFacilitatorEntryOptions } from "../../tools/evm-facilitator-mainnet.js";
import { MAINNET_FACILITATOR_ENV } from "../../src/shared/self-facilitator.js";
import type { JournalCheckpoint } from "../../src/core/mainnet-records.js";
import { ChainRpcStub, StubChain } from "./chain-rpc.js";
import { gasOracleOverride, gasOracleState } from "./mainnet-gas-oracle.js";
import {
  AMOUNT,
  BUNDLE_PORT,
  copyOf,
  DEFAULT_BALANCE,
  DEPLOYMENT_ID,
  FROM,
  LATEST,
  mainnetEnv,
  markRow,
  nonceOf,
  NOW_MS,
  NOW_S,
  OP_TOKEN,
  orderedCopy,
  orderedJournal,
  reads,
  receiptOf,
  request,
  ROUTER_PAYTO,
  sendOverride,
  sendState,
  sentIntent,
  SIGNATURE_MARKER,
  signer,
  withOwnTransactions,
  type ReceiptPatch,
  type Signer,
  type World,
} from "./mainnet-send.js";
import { createBaseSepoliaShapeFacilitatorForTest } from "./mainnet-shape-84532-factory.js";
import { baseSepoliaShapeConstantsOf, TEST_BASE_SEPOLIA_CHAIN_ID, TEST_BASE_SEPOLIA_IMPLEMENTATION, TEST_BASE_SEPOLIA_NETWORK, TEST_BASE_SEPOLIA_USDC } from "./mainnet-shape-host.js";

export const SEPOLIA_NETWORK = TEST_BASE_SEPOLIA_NETWORK;
export const SEPOLIA_USDC = TEST_BASE_SEPOLIA_USDC;
export const SEPOLIA_DOMAIN = Object.freeze({ name: "USDC", version: "2" });
/** 84532 の試験の束（origin の port は 8453 の部品と同じ）。 */
export const SEPOLIA_CONSTANTS = baseSepoliaShapeConstantsOf(BUNDLE_PORT);

export const sepoliaKeyOf = (nonce: Hex): string => [SEPOLIA_NETWORK, SEPOLIA_USDC.toLowerCase(), FROM.toLowerCase(), nonce].join("|");

/** 84532 の chain（頭が今。finalized は頭の 2 つ前）。実装と domain は 84532 の USDC のもの。 */
export function sepoliaChainOf(): StubChain {
  const chain = new StubChain({
    firstNumber: LATEST - 20n,
    firstTimestamp: BigInt(NOW_S - 20),
    implementation: TEST_BASE_SEPOLIA_IMPLEMENTATION,
    domainSeparator: domainSeparator({ domain: { name: SEPOLIA_DOMAIN.name, version: SEPOLIA_DOMAIN.version, chainId: TEST_BASE_SEPOLIA_CHAIN_ID, verifyingContract: SEPOLIA_USDC as Hex } }).toLowerCase(),
  });
  chain.mineMany(20);
  chain.tags.finalized = chain.head().number - 2n;
  return chain;
}

/** 84532 の USDC の log を持つ receipt（`receiptOf` の宛先と log の発行元だけを替える）。 */
export function sepoliaReceiptOf(raw: Hex, signerAddress: string, chain: StubChain, patch: ReceiptPatch = {}): Record<string, unknown> {
  const receipt = receiptOf(raw, signerAddress, chain, patch);
  return { ...receipt, to: SEPOLIA_USDC.toLowerCase(), logs: (receipt["logs"] as Array<Record<string, unknown>>).map((log) => ({ ...log, address: SEPOLIA_USDC })) };
}

export function sepoliaBody(o: { nonce?: Hex; validBefore?: number; asset?: string; domain?: { name: string; version: string }; network?: string; amount?: string } = {}): Record<string, unknown> {
  const amount = o.amount ?? AMOUNT.toString();
  const requirements = { scheme: "exact", network: o.network ?? SEPOLIA_NETWORK, asset: o.asset ?? SEPOLIA_USDC, amount, payTo: ROUTER_PAYTO, maxTimeoutSeconds: 60, extra: o.domain ?? { ...SEPOLIA_DOMAIN } };
  const authorization = { from: FROM, to: ROUTER_PAYTO, value: amount, validAfter: "0", validBefore: String(o.validBefore ?? NOW_S + 3_000), nonce: o.nonce ?? nonceOf(1) };
  return { x402Version: 2, paymentPayload: { x402Version: 2, accepted: requirements, payload: { authorization, signature: SIGNATURE_MARKER } }, paymentRequirements: requirements };
}

/** 84532 の印の行。 */
export function sepoliaMarkRow(s: Signer, fundedWei: bigint = DEFAULT_BALANCE, patch: Record<string, unknown> = {}): JournalRecord {
  return markRow(s, fundedWei, { network: SEPOLIA_NETWORK, asset: SEPOLIA_USDC.toLowerCase(), ...patch });
}

/** 84532 の送る口の意図の行（支払いの nonce は `nonceOf(1000 + i)`）。 */
export function sepoliaSentIntent(i: number, txNonce: number, txHash: string, patch: Record<string, unknown> = {}): JournalRecord {
  return sentIntent(i, txNonce, txHash, { network: SEPOLIA_NETWORK, asset: SEPOLIA_USDC, key: sepoliaKeyOf(nonceOf(1_000 + i)), ...patch });
}

export function sepoliaEnv(s: Signer): Record<string, string> {
  return { ...mainnetEnv(s), [MAINNET_FACILITATOR_ENV.networks]: SEPOLIA_NETWORK };
}

/** 1 つの配置（鍵・84532 の chain・journal・控え）。`mainnet-send.ts` の `world` と同じ形。 */
export function sepoliaWorld(o: { readonly records?: readonly JournalRecord[]; readonly copy?: JournalCheckpoint | "none"; readonly s?: Signer } = {}): World {
  const order: string[] = [];
  const chain = sepoliaChainOf();
  const stub = new ChainRpcStub(chain, { chainId: TEST_BASE_SEPOLIA_CHAIN_ID, proxy: SEPOLIA_USDC });
  const send = sendState();
  const oracle = gasOracleState();
  stub.override(sendOverride(send, order));
  stub.override(gasOracleOverride(oracle));
  stub.decorate = (call, result) => (call.method === "eth_getBlockByNumber" && send.listInBlocks !== false ? withOwnTransactions(result, send) : result);
  const records = o.records ?? [];
  const initialCopy = o.copy === "none" ? undefined : (o.copy ?? (records.length > 0 ? copyOf(records) : undefined));
  const s = o.s ?? signer();
  send.autoReceipt = (raw) => sepoliaReceiptOf(raw, s.address, chain);
  return { s, order, r: reads(order), oracle, chain, stub, send, journal: orderedJournal(order, records), copy: orderedCopy(order, initialCopy), events: [], locks: 0, released: 0 };
}

export function sepoliaEntryOptionsOf(w: World, o: { readonly timer?: (fn: () => void, ms: number) => () => void; readonly env?: Readonly<Record<string, string | undefined>> } = {}): MainnetFacilitatorEntryOptions {
  return {
    constants: SEPOLIA_CONSTANTS,
    env: o.env ?? sepoliaEnv(w.s),
    transportOf: () => w.stub.transport(),
    chainIoOf: () => w.r.io,
    journal: w.journal,
    clock: { now: () => NOW_MS },
    log: (event) => w.events.push(event),
    readinessForTest: () => true,
    lock: () => {
      w.locks += 1;
      return { release: () => void (w.released += 1) };
    },
    initialFundedWei: DEFAULT_BALANCE,
    ...(o.timer === undefined ? {} : { timer: o.timer }),
    deploymentId: DEPLOYMENT_ID,
    copy: w.copy,
  };
}

export interface SepoliaRunning {
  readonly created: CreatedMainnetFacilitator;
  settle(b: unknown): Promise<FacilitatorResponse>;
  verify(b: unknown): Promise<FacilitatorResponse>;
  ready(token: string): Promise<FacilitatorResponse>;
}

/** 試験だけの factory で核を組む（listen しない）。 */
export async function sepoliaRun(w: World, o: Parameters<typeof sepoliaEntryOptionsOf>[1] = {}): Promise<SepoliaRunning> {
  const created = await createBaseSepoliaShapeFacilitatorForTest(sepoliaEntryOptionsOf(w, o));
  return runningOf(created);
}

export function runningOf(created: CreatedMainnetFacilitator): SepoliaRunning {
  return {
    created,
    settle: (b) => created.facilitator.handle(request("POST", "/settle", b, OP_TOKEN), created.guard),
    verify: (b) => created.facilitator.handle(request("POST", "/verify", b, OP_TOKEN), created.guard),
    ready: (token) => created.facilitator.handle(request("GET", "/ready", undefined, token), created.guard),
  };
}
