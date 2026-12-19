/**
 * mainnet の形の通しの試験の harness（**試験専用**。タスク P-T12。`tests/wire/mainnet-shape-flow.test.ts`・`mainnet-shape-restart.test.ts`）。
 *
 * 実物: 起動側（`startMainnetShapeHostForTest`）、公開の入口と proxy、Router の子（本物の `startRouter`・`EvmEvidenceReader`）、
 * **本物の facilitator**（`mainnet-shape-real-facilitator-process.ts` が `startMainnetFacilitatorForTest` を起動する）。束は Base mainnet の試験の束。
 * 合成のもの: chain（`mainnet-shape-chain-server.ts`。証拠の口と送信の口）、上流（TLS の fixture）、facilitator の settle の読み取りと手元の署名の確かめ。
 * 本物の RPC・本物の鍵・資金は無い。
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { expect } from "vitest";

import { STAGE_A_APPROVED } from "../../src/deployment-constants.js";
import { MAINNET_PUBLIC } from "../../tools/remote-mcp-config.js";
import { MAINNET_PUBLIC_HOST_ENV } from "../../tools/remote-mcp.js";
import { FIXTURE_PAY_TO, standardAccept, startX402Upstream, type X402Upstream } from "./dynamic/x402-upstream.js";
import { startListening, type Listening } from "./loopback.js";
import { startShapeChainServer, type ShapeChainServer } from "./mainnet-shape-chain-server.js";
import { MAINNET_NETWORK, MAINNET_USDC, TEST_DEPLOYMENT_ID } from "./mainnet-shape-config.js";
import { MAINNET_SHAPE_TEST_ENV, TEST_BASE_SEPOLIA_CHAIN_ID, TEST_BASE_SEPOLIA_IMPLEMENTATION, TEST_BASE_SEPOLIA_NETWORK, TEST_BASE_SEPOLIA_USDC } from "./mainnet-shape-host.js";
import { generateTestTls, type TlsMaterial } from "./tls/generate.js";

/** 通しの試験の束の選択（既定は Base mainnet の試験の束。84532 は P-T14b の b2: 試験だけの factory で本物の核を動かす）。 */
export interface FlowShape {
  readonly bundle: "8453" | "84532";
  readonly network: string;
  readonly chainId: number;
  readonly usdc: string;
  readonly domainName: string;
  readonly implementation: string;
}
export const FLOW_SHAPE_8453: FlowShape = Object.freeze({ bundle: "8453", network: MAINNET_NETWORK, chainId: 8453, usdc: MAINNET_USDC, domainName: "USD Coin", implementation: STAGE_A_APPROVED.usdc.expectedImplementation });
export const FLOW_SHAPE_84532: FlowShape = Object.freeze({
  bundle: "84532",
  network: TEST_BASE_SEPOLIA_NETWORK,
  chainId: TEST_BASE_SEPOLIA_CHAIN_ID,
  usdc: TEST_BASE_SEPOLIA_USDC,
  domainName: "USDC",
  implementation: TEST_BASE_SEPOLIA_IMPLEMENTATION,
});

const H = MAINNET_PUBLIC_HOST_ENV;
const T = MAINNET_SHAPE_TEST_ENV;
export const RECIPIENT = "0x00000000000000000000000000000000000C0FFE";
export const UPSTREAM_HOST = "provider.test";
export const UPSTREAM_URL = `https://${UPSTREAM_HOST}/v1/paid?symbol=FLOW`;
export const UPSTREAM_AMOUNT = "100000";
/** 最初の入金（gas の署名者の残高。枠 0.002 ETH の内）。 */
export const INITIAL_FUNDED_WEI = 1_000_000_000_000_000n;
const AUTH_TYPES = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] } as const;
export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface World {
  readonly tls: TlsMaterial;
  readonly upstream: X402Upstream;
  readonly chain: ShapeChainServer;
  readonly dirs: string[];
  readonly hosts: Listening[];
  readonly shape: FlowShape;
}

export async function startWorld(shape: FlowShape = FLOW_SHAPE_8453): Promise<World> {
  const tls = generateTestTls();
  const upstream = await startX402Upstream(tls, UPSTREAM_HOST);
  upstream.state.accepts = [standardAccept({ amount: UPSTREAM_AMOUNT, network: shape.network, asset: shape.usdc, extra: { name: shape.domainName, version: "2" } })];
  const chain = await startShapeChainServer({ chainId: shape.chainId, usdc: shape.usdc, implementation: shape.implementation, domainName: shape.domainName });
  return { tls, upstream, chain, dirs: [], hosts: [], shape };
}

export async function stopWorld(world: World | undefined): Promise<void> {
  if (world === undefined) return;
  for (const host of world.hosts.splice(0)) await host.stop().catch(() => {});
  await world.chain.close();
  await world.upstream.close();
  world.tls.cleanup();
  for (const dir of world.dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

export async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

/** 1 つの配備（journal・鍵・port）。同じ配備で入口を止めて立て直せる。 */
export interface Deployment {
  readonly dir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly operatorPort: number;
  readonly refundToken: string;
  readonly callsFile: string;
  readonly pidsFile: string;
  readonly journalPath: string;
  readonly facilitatorJournalPath: string;
  readonly gasSigner: string;
  readonly shape: FlowShape;
}

export async function prepareDeployment(world: World, options: { readonly witnessIntervalMs?: number; readonly drainMs?: number; readonly restartMs?: number } = {}): Promise<Deployment> {
  const dir = mkdtempSync(path.join(tmpdir(), "mainnet-flow-"));
  world.dirs.push(dir);
  const callsFile = path.join(dir, "calls.log");
  const pidsFile = path.join(dir, "pids.log");
  writeFileSync(callsFile, "");
  writeFileSync(pidsFile, "");
  const caPath = path.join(dir, "ca.pem");
  writeFileSync(caPath, world.tls.ca);
  const [facilitatorPort, entryPort, operatorPort] = [await freePort(), await freePort(), await freePort()];
  const journalPath = path.join(dir, "state", "journal.ndjson");
  mkdirSync(path.dirname(journalPath), { recursive: true });
  const refundToken = `refund-${randomBytes(24).toString("hex")}`;
  const gasKey = generatePrivateKey();
  const gasSigner = privateKeyToAccount(gasKey).address;
  world.chain.fund(gasSigner, INITIAL_FUNDED_WEI);
  const env: Record<string, string> = {
    [H.routerKey]: generatePrivateKey(),
    [H.gasKey]: gasKey,
    [H.gasSigner]: gasSigner,
    [H.readinessToken]: `ready-${randomBytes(16).toString("hex")}`,
    [H.testnetAddresses]: "0x3333333333333333333333333333333333333333",
    [H.initialFundedWei]: INITIAL_FUNDED_WEI.toString(),
    [H.facilitatorToken]: `settle-${randomBytes(16).toString("hex")}`,
    [H.sendRpcUrl]: "https://send-rpc.example/v1/unused",
    [H.evidenceRpcUrl]: "https://evidence-rpc.example/v1/unused",
    [H.refundOperatorPort]: String(operatorPort),
    [H.refundOperatorToken]: refundToken,
    [H.proxyToken]: `proxy-${randomBytes(16).toString("hex")}`,
    [H.publicOrigin]: "https://router.example",
    [H.deploymentId]: TEST_DEPLOYMENT_ID,
    [H.recipient]: RECIPIENT,
    [H.upstreams]: JSON.stringify([{ profile: MAINNET_PUBLIC.profileId, origin: `https://${UPSTREAM_HOST}`, payTo: [FIXTURE_PAY_TO] }]),
    [T.bundle]: world.shape.bundle,
    [T.facilitator]: "real",
    [T.facilitatorPort]: String(facilitatorPort),
    [T.entryPort]: String(entryPort),
    [T.journal]: journalPath,
    [T.restartMs]: String(options.restartMs ?? 500),
    [T.chainUrl]: world.chain.url,
    [T.sendChainUrl]: world.chain.sendUrl,
    [T.calls]: callsFile,
    [T.pids]: pidsFile,
    [T.dialMap]: JSON.stringify({ [UPSTREAM_HOST]: world.upstream.port }),
    [T.caPath]: caPath,
    ...(options.witnessIntervalMs === undefined ? {} : { [T.witnessIntervalMs]: String(options.witnessIntervalMs) }),
    ...(options.drainMs === undefined ? {} : { [T.drainMs]: String(options.drainMs) }),
  };
  return { dir, env, operatorPort, refundToken, callsFile, pidsFile, journalPath, facilitatorJournalPath: path.join(dir, "state", "facilitator", "journal.ndjson"), gasSigner, shape: world.shape };
}

export interface Host {
  readonly process: Listening;
  readonly deployment: Deployment;
  readonly entry: string;
  /** 本物の facilitator の子の pid（起動の順）。 */
  facilitatorPids(): number[];
  /** Router の子の pid（起動の順）。 */
  routerPids(): number[];
  journal(): Record<string, unknown>[];
  facilitatorJournal(): Record<string, unknown>[];
}

const linesOf = (file: string): string[] => readFileSync(file, "utf8").split("\n").filter((line) => line !== "");

export async function launch(world: World, deployment: Deployment): Promise<Host> {
  const child = await startListening("tests/fixtures/mainnet-shape-host.ts", [], { ...deployment.env }, { listenTimeoutMs: 120_000 });
  world.hosts.push(child);
  return {
    process: child,
    deployment,
    entry: `http://127.0.0.1:${String(child.port)}`,
    facilitatorPids: () => linesOf(deployment.callsFile).filter((l) => l.startsWith("start ")).map((l) => Number(l.slice(6))),
    routerPids: () => linesOf(deployment.pidsFile).filter((l) => l.startsWith("router ")).map((l) => Number(l.slice(7))),
    journal: () => linesOf(deployment.journalPath).map((line) => JSON.parse(line) as Record<string, unknown>),
    facilitatorJournal: () => linesOf(deployment.facilitatorJournalPath).map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

export async function waitFor(condition: () => boolean | Promise<boolean>, label: string, ms = 30_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await condition()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

export interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly json: Record<string, unknown>;
  readonly text: string;
}

export async function get(url: string, headers: Record<string, string> = {}, signal?: AbortSignal): Promise<Reply> {
  const response = await fetch(url, { headers: { ...headers, connection: "close" }, ...(signal === undefined ? {} : { signal }) });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = {};
  }
  return { status: response.status, headers: response.headers, json, text };
}

interface Accepted {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { name: string; version: string };
}

/** 標準のクライアントと同じ形の credential（本物の EIP-3009 の署名。Base mainnet の domain）。 */
/** 署名の domain だけを変える（D-R4: 形は正しいが、別の chain・別の contract に向けて署名した authorization）。 */
export interface SigningDomainOverride {
  readonly chainId?: number;
  readonly verifyingContract?: string;
}

async function credentialFor(accepted: Accepted, validForSeconds: number, sign: SigningDomainOverride = {}, chainId = 8453): Promise<{ readonly credential: string; readonly validBefore: number }> {
  const account = privateKeyToAccount(generatePrivateKey());
  const validBefore = Math.floor(Date.now() / 1000) + Math.min(accepted.maxTimeoutSeconds, validForSeconds);
  const nonce = `0x${randomBytes(32).toString("hex")}`;
  const authorization = { from: account.address, to: getAddress(accepted.payTo), value: accepted.amount, validAfter: "0", validBefore: String(validBefore), nonce };
  const signature = await account.signTypedData({
    domain: { name: accepted.extra.name, version: accepted.extra.version, chainId: sign.chainId ?? chainId, verifyingContract: getAddress(sign.verifyingContract ?? accepted.asset) },
    types: AUTH_TYPES,
    primaryType: "TransferWithAuthorization",
    message: { from: account.address, to: getAddress(accepted.payTo), value: BigInt(accepted.amount), validAfter: 0n, validBefore: BigInt(validBefore), nonce: nonce as Hex },
  });
  return { credential: Buffer.from(JSON.stringify({ x402Version: 2, accepted, payload: { authorization, signature } }), "utf8").toString("base64"), validBefore };
}

export interface Order {
  readonly url: string;
  readonly credential: string;
  readonly source: Record<string, string>;
  readonly accepted: Accepted;
  /** credential の authorization の `validBefore`（秒）。 */
  readonly validBefore: number;
  /** 402 の challenge を受けるまでの時間（ms）。 */
  readonly challengeMs: number;
}

let buyers = 0;
/** 新しい注文の URL（注文の値は新しい乱数）と買い手の出どころ。 */
export function orderRequestOf(host: Host): { readonly url: string; readonly source: Record<string, string> } {
  buyers += 1;
  return {
    url: `${host.entry}/x402/v1/handover/usdc/${randomBytes(32).toString("hex")}/${Buffer.from(UPSTREAM_URL, "utf8").toString("base64url")}`,
    source: { "x-forwarded-for": `198.51.100.${String(buyers % 250)}` },
  };
}

/** 注文を開く（402 の challenge）。credential を作るが、まだ払わない。 */
export async function openOrder(host: Host, validForSeconds = 100, sign: SigningDomainOverride = {}): Promise<Order> {
  const { url, source } = orderRequestOf(host);
  const started = performance.now();
  const challenge = await get(url, source);
  const challengeMs = performance.now() - started;
  expect(challenge.status, challenge.text).toBe(402);
  const required = decodePaymentRequiredHeader(challenge.headers.get("payment-required")!);
  const accepted = required.accepts[0] as unknown as Accepted;
  const shape = host.deployment.shape;
  expect(accepted.network).toBe(shape.network);
  expect(accepted.asset.toLowerCase()).toBe(shape.usdc.toLowerCase());
  expect(accepted.extra).toEqual({ name: shape.domainName, version: "2" });
  const signed = await credentialFor(accepted, validForSeconds, sign, shape.chainId);
  return { url, credential: signed.credential, validBefore: signed.validBefore, source, accepted, challengeMs };
}

export async function pay(order: Order, signal?: AbortSignal): Promise<{ readonly reply: Reply; readonly ms: number }> {
  const started = performance.now();
  const reply = await get(order.url, { ...order.source, "PAYMENT-SIGNATURE": order.credential }, signal);
  return { reply, ms: performance.now() - started };
}

export const issued = (reply: Reply): boolean => reply.status === 200 && JSON.stringify(reply.json).includes("\"header\"");

/** 発行した上流用の署名（応答の本文の `header` の欄の値）。 */
export function signatureOf(reply: Reply): string {
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        const v = key === "header" && inner !== null && typeof inner === "object" ? (inner as Record<string, unknown>)["value"] : undefined;
        if (typeof v === "string") found.push(v);
        else walk(inner);
      }
    }
  };
  walk(reply.json);
  expect(found.length, reply.text).toBeGreaterThan(0);
  return found.join("\n");
}

export function authorizationNonceOf(credential: string): string {
  const decoded = JSON.parse(Buffer.from(credential, "base64").toString("utf8")) as { payload: { authorization: { nonce: string } } };
  return decoded.payload.authorization.nonce.toLowerCase();
}

/** 1 つの注文の Router の journal の行の event（順に）。 */
export const eventsOf = (host: Host, paymentId: unknown): unknown[] => host.journal().filter((r) => r["paymentId"] === paymentId).map((r) => r["event"]);

/** 見届けの決着（`source_reconciled` の outcome）。 */
export function reconciledOutcomeOf(host: Host, paymentId: unknown): string | undefined {
  const row = host.journal().find((r) => r["paymentId"] === paymentId && r["event"] === "source_reconciled");
  if (row === undefined) return undefined;
  const text = JSON.stringify(row);
  return text.includes("\"outcome\":\"paid_finalized\"") ? "paid_finalized" : text.includes("\"outcome\":\"finalized\"") ? "finalized" : "other";
}

/** facilitator の journal の行の種類（順に）。 */
export const facilitatorRowsOf = (host: Host): unknown[] => host.facilitatorJournal().map((r) => r["type"]);

export const alive = (host: Host): boolean => !host.process.stderr().includes("exited: stopping the entry") && !host.process.stderr().includes("the entry is stopped");

export async function refundOperatorAnswers(host: Host): Promise<number> {
  return (await get(`http://127.0.0.1:${String(host.deployment.operatorPort)}/operator/refunds/candidates`, { authorization: `Bearer ${host.deployment.refundToken}` })).status;
}

export async function reconcile(host: Host, paymentId: unknown, txRef: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${String(host.deployment.operatorPort)}/operator/handover/reconcile`, {
    method: "POST",
    headers: { authorization: `Bearer ${host.deployment.refundToken}`, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ paymentId, txRef }),
  });
}

/** 中央値（ms、小数 1 桁）。 */
export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Math.round(value * 10) / 10;
}
