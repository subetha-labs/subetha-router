/**
 * 回復だけの状態（`docs/mainnet-public-i1-design.md` §6・§8 の「回復だけの状態」、タスク P-T11）を、実プロセスで確かめる。
 *
 * 実物: 起動側（`startMainnetShapeHostForTest`。本番の `startHost` と同じ組み立て `runHost`）、公開の入口と proxy、Router の子（本物の `startRouter`、
 * mainnet の形の合成・印のある journal・証拠の読み手 `EvmEvidenceReader`）。束は 84532 の試験の束（`tests/fixtures/mainnet-shape-host.ts`）。
 * 偽物: facilitator の子（プロセスの境の振る舞いだけ: listen の前に落ちる・準備ができていない・正直）、合成の chain（loopback の http の JSON-RPC）、
 * 上流（TLS の fixture）。本物の RPC・本物の鍵・送信・資金は無い。
 *
 * 確かめること:
 * - facilitator が listen の前に落ちても、入口と Router の子は立つ（「starts without facilitator」）。新しい購入は settle の手前で断り、返金の運用者の口は動く。
 *   facilitator だけを立て直し（新しいプロセス）、戻った後の次の購入が通る。断った購入は送り直さない（settle の回数）。
 * - 動いている facilitator が落ちても入口と Router の子は止まらない（「router survives facilitator exit」）。取り直し・見届けの運用者の口・返金の運用者の口は動き、
 *   新しい購入は決済の前に断る。準備ができていない facilitator（gas の上限を使い切った・署名者の nonce が止まった時と同じ 503）でも同じ。
 * - gas の鍵が無い計画（Router だけ）でも立ち、新しい購入を断る。
 * - 84532 の試験の束は本番の束・本番の入口から届かない。
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { domainSeparator, getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { PRODUCTION_DEPLOYMENT_CONSTANTS } from "../../src/deployment-constants.js";
import { MAINNET_PUBLIC } from "../../tools/remote-mcp-config.js";
import { hostPlanOf, HostPlanError, MAINNET_PUBLIC_HOST_ENV, MAINNET_SHAPE_HOST_TEST_REFUSAL } from "../../tools/remote-mcp.js";
import { ChainRpcStub, StubChain, authorizationTx, fillerTx } from "../fixtures/chain-rpc.js";
import { FIXTURE_PAY_TO, standardAccept, startX402Upstream, type X402Upstream } from "../fixtures/dynamic/x402-upstream.js";
import { runToExit, startListening, type Listening } from "../fixtures/loopback.js";
import { TEST_DEPLOYMENT_ID } from "../fixtures/mainnet-shape-config.js";
import {
  MAINNET_SHAPE_84532_BUNDLE_ID,
  MAINNET_SHAPE_TEST_ENV,
  TEST_BASE_SEPOLIA_CHAIN_ID,
  TEST_BASE_SEPOLIA_IMPLEMENTATION,
  TEST_BASE_SEPOLIA_USDC,
  mainnetShapeHostOptionsOf,
} from "../fixtures/mainnet-shape-host.js";
import { generateTestTls, type TlsMaterial } from "../fixtures/tls/generate.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 120_000 });

const H = MAINNET_PUBLIC_HOST_ENV;
const T = MAINNET_SHAPE_TEST_ENV;
const RECIPIENT = "0x00000000000000000000000000000000000C0FFE";
const UPSTREAM_HOST = "provider.test";
const UPSTREAM_URL = `https://${UPSTREAM_HOST}/v1/paid?symbol=RECOVERY`;
const UPSTREAM_AMOUNT = "100000";
const AUTH_TYPES = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] } as const;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// ───────────────────────── 合成の chain（loopback の http の JSON-RPC。取引を載せる `/include` は facilitator の偽物だけが呼ぶ）

interface ChainServer {
  readonly url: string;
  readonly chain: StubChain;
  /** `/include` で載せた取引の hash（順に）。 */
  readonly included: string[];
  /** authorization の nonce（小文字）→ 載せた取引の hash。 */
  readonly includedByNonce: Map<string, string>;
  close(): Promise<void>;
}

async function startChainServer(): Promise<ChainServer> {
  const nowSeconds = (): bigint => BigInt(Math.floor(Date.now() / 1000));
  const chain = new StubChain({
    firstTimestamp: nowSeconds() - 120n,
    implementation: TEST_BASE_SEPOLIA_IMPLEMENTATION,
    domainSeparator: domainSeparator({ domain: { name: "USDC", version: "2", chainId: TEST_BASE_SEPOLIA_CHAIN_ID, verifyingContract: TEST_BASE_SEPOLIA_USDC } }).toLowerCase(),
  });
  const stub = new ChainRpcStub(chain, { chainId: TEST_BASE_SEPOLIA_CHAIN_ID, proxy: TEST_BASE_SEPOLIA_USDC });
  // 時刻は実時間（同じ秒の block は同じ時刻。後戻りはしない）。
  const stamp = (): bigint => {
    const head = chain.head().timestamp;
    const now = nowSeconds();
    return now > head ? now : head;
  };
  const tags = (): void => {
    chain.tags.safe = chain.head().number - 5n;
    chain.tags.finalized = chain.head().number - 10n;
  };
  chain.mineMany(30, () => ({ timestamp: stamp() }));
  tags();
  const included: string[] = [];
  const includedByNonce = new Map<string, string>();
  const ticker = setInterval(() => {
    chain.mine({ timestamp: stamp() });
    tags();
  }, 1_000);
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString("utf8");
        if (request.url === "/include") {
          const a = JSON.parse(body) as { from: string; to: string; value: string; nonce: string };
          const tx = authorizationTx({ label: `pay:${a.nonce}`, from: a.from.toLowerCase(), to: a.to.toLowerCase(), value: BigInt(a.value), nonce: a.nonce.toLowerCase(), token: TEST_BASE_SEPOLIA_USDC.toLowerCase() });
          chain.mine({ txs: [fillerTx(tx.hash), tx], timestamp: stamp() });
          chain.mineMany(25, () => ({ timestamp: stamp() }));
          tags();
          included.push(tx.hash);
          includedByNonce.set(a.nonce.toLowerCase(), tx.hash);
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ hash: tx.hash }));
          return;
        }
        const answer = await stub.transport().send(body, AbortSignal.timeout(5_000));
        response.writeHead(200, { "content-type": "application/json" });
        response.end(answer);
      })().catch(() => {
        response.writeHead(500);
        response.end();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    chain,
    included,
    includedByNonce,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(ticker);
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

// ───────────────────────── harness

let TLS: TlsMaterial;
let upstream: X402Upstream;
let chain: ChainServer;
const dirs: string[] = [];
const hosts: Listening[] = [];

beforeAll(async () => {
  TLS = generateTestTls();
  upstream = await startX402Upstream(TLS, UPSTREAM_HOST);
  upstream.state.accepts = [standardAccept({ amount: UPSTREAM_AMOUNT })];
  chain = await startChainServer();
});
afterAll(async () => {
  for (const host of hosts.splice(0)) await host.stop().catch(() => {});
  await chain?.close();
  await upstream?.close();
  TLS?.cleanup();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

type Mode = "fail_before_listen" | "cap_exhausted" | "nonce_blocked" | "ready" | "settle_lost" | "exit_after_listen";

/** facilitator の偽物の制御（`tests/fixtures/mainnet-shape-facilitator-process.ts`）。 */
interface Control {
  readonly mode: Mode;
  readonly refusal?: string;
  readonly listenDelayMs?: number;
  readonly drainExitCode?: number;
  readonly verifyDelayMs?: number;
}

interface Host {
  readonly process: Listening;
  readonly dir: string;
  readonly entry: string;
  readonly operatorPort: number;
  readonly refundToken: string;
  setMode(mode: Mode): void;
  setControl(control: Control): void;
  calls(): { start: string[]; verify: number; settle: number; lines: string[] };
  journal(): Record<string, unknown>[];
}

/** 起動側の env（全て試験の値。鍵は試験の中で作る）。 */
function hostEnvOf(operatorPort: number, refundToken: string, options: { readonly withGasKey: boolean }): Record<string, string> {
  const gasKey = generatePrivateKey();
  return {
    [H.routerKey]: generatePrivateKey(),
    ...(options.withGasKey ? { [H.gasKey]: gasKey, [H.gasSigner]: privateKeyToAccount(gasKey).address, [H.readinessToken]: `ready-${randomBytes(16).toString("hex")}`, [H.testnetAddresses]: "0x3333333333333333333333333333333333333333" } : {}),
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
  };
}

/** 1 つの配備（journal・鍵・port・制御のファイル）。同じ配備で入口を止めて立て直せる（再起動をまたぐ試験）。 */
interface Deployment {
  readonly dir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly operatorPort: number;
  readonly refundToken: string;
  readonly controlFile: string;
  readonly callsFile: string;
  readonly journalPath: string;
}

async function prepareDeployment(options: { readonly withGasKey?: boolean; readonly restartMs?: number; readonly witnessIntervalMs?: number } = {}): Promise<Deployment> {
  const dir = mkdtempSync(path.join(tmpdir(), "mainnet-recovery-"));
  dirs.push(dir);
  const controlFile = path.join(dir, "control.json");
  const callsFile = path.join(dir, "calls.log");
  writeFileSync(callsFile, "");
  const caPath = path.join(dir, "ca.pem");
  writeFileSync(caPath, TLS.ca);
  const [facilitatorPort, entryPort, operatorPort] = [await freePort(), await freePort(), await freePort()];
  const journalPath = path.join(dir, "state", "journal.ndjson");
  const refundToken = `refund-${randomBytes(24).toString("hex")}`;
  const env: Record<string, string> = {
    ...hostEnvOf(operatorPort, refundToken, { withGasKey: options.withGasKey ?? true }),
    [T.facilitatorPort]: String(facilitatorPort),
    [T.entryPort]: String(entryPort),
    [T.journal]: journalPath,
    [T.restartMs]: String(options.restartMs ?? 500),
    [T.chainUrl]: chain.url,
    [T.control]: controlFile,
    [T.calls]: callsFile,
    [T.dialMap]: JSON.stringify({ [UPSTREAM_HOST]: upstream.port }),
    [T.caPath]: caPath,
    ...(options.witnessIntervalMs === undefined ? {} : { [T.witnessIntervalMs]: String(options.witnessIntervalMs) }),
  };
  mkdirSync(path.dirname(journalPath), { recursive: true });
  return { dir, env, operatorPort, refundToken, controlFile, callsFile, journalPath };
}

/** gas の鍵の無い計画（Router だけ。`gas_key_missing`）の env。ほかの値（Router の鍵・配備）は同じ。 */
function withoutGasKey(env: Readonly<Record<string, string>>): Record<string, string> {
  const { [H.gasKey]: _key, [H.gasSigner]: _signer, [H.readinessToken]: _ready, [H.testnetAddresses]: _testnet, ...rest } = env;
  return rest;
}

async function launch(deployment: Deployment, control: Control, options: { readonly withGasKey?: boolean } = {}): Promise<Host> {
  const { dir, controlFile, callsFile, journalPath } = deployment;
  writeFileSync(controlFile, JSON.stringify(control));
  const env = options.withGasKey === false ? withoutGasKey(deployment.env) : { ...deployment.env };
  const child = await startListening("tests/fixtures/mainnet-shape-host.ts", [], env, { listenTimeoutMs: 120_000 });
  hosts.push(child);
  return {
    process: child,
    dir,
    entry: `http://127.0.0.1:${String(child.port)}`,
    operatorPort: deployment.operatorPort,
    refundToken: deployment.refundToken,
    setMode: (next) => writeFileSync(controlFile, JSON.stringify({ mode: next })),
    setControl: (next) => writeFileSync(controlFile, JSON.stringify(next)),
    calls: () => {
      const lines = readFileSync(callsFile, "utf8").split("\n").filter((line) => line !== "");
      return {
        start: lines.filter((line) => line.startsWith("start ")).map((line) => line.slice("start ".length)),
        verify: lines.filter((line) => line.startsWith("verify ")).length,
        settle: lines.filter((line) => line.startsWith("settle ")).length,
        lines,
      };
    },
    journal: () =>
      readFileSync(journalPath, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

async function startHost(mode: Mode, options: { readonly withGasKey?: boolean; readonly restartMs?: number } = {}): Promise<Host> {
  return launch(await prepareDeployment(options), { mode });
}

async function waitFor(condition: () => boolean | Promise<boolean>, label: string, ms = 30_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await condition()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface Reply {
  readonly status: number;
  readonly headers: Headers;
  readonly json: Record<string, unknown>;
  readonly text: string;
}

async function get(url: string, headers: Record<string, string> = {}): Promise<Reply> {
  const response = await fetch(url, { headers: { ...headers, connection: "close" } });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = {};
  }
  return { status: response.status, headers: response.headers, json, text };
}

const orderUrlOf = (host: Host, order: string): string => `${host.entry}/x402/v1/handover/usdc/${order}/${Buffer.from(UPSTREAM_URL, "utf8").toString("base64url")}`;

interface Accepted {
  scheme: string;
  network: string;
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra: { name: string; version: string };
}

/** 標準のクライアントと同じ形の credential（本物の EIP-3009 の署名。84532 の domain）。 */
async function credentialFor(accepted: Accepted, validForSeconds = 100): Promise<string> {
  const account = privateKeyToAccount(generatePrivateKey());
  const validBefore = Math.floor(Date.now() / 1000) + Math.min(accepted.maxTimeoutSeconds, validForSeconds);
  const nonce = `0x${randomBytes(32).toString("hex")}`;
  const authorization = { from: account.address, to: getAddress(accepted.payTo), value: accepted.amount, validAfter: "0", validBefore: String(validBefore), nonce };
  const signature = await account.signTypedData({
    domain: { name: accepted.extra.name, version: accepted.extra.version, chainId: TEST_BASE_SEPOLIA_CHAIN_ID, verifyingContract: getAddress(accepted.asset) },
    types: AUTH_TYPES,
    primaryType: "TransferWithAuthorization",
    message: { from: account.address, to: getAddress(accepted.payTo), value: BigInt(accepted.amount), validAfter: 0n, validBefore: BigInt(validBefore), nonce: nonce as Hex },
  });
  return Buffer.from(JSON.stringify({ x402Version: 2, accepted, payload: { authorization, signature } }), "utf8").toString("base64");
}

/** 注文を開き（402 の challenge）、払う。返すのは注文の URL・credential・支払いの応答。 */
let buyers = 0;
async function buy(host: Host, validForSeconds = 100): Promise<{ readonly url: string; readonly credential: string; readonly paid: Reply; readonly source: Record<string, string> }> {
  // 買い手ごとに別の送信元（入口の送信元ごとの上限は 1 分に 3 件。試験の購入の数で当たらないように）。
  buyers += 1;
  const source = { "x-forwarded-for": `198.51.100.${String(buyers)}` };
  const url = orderUrlOf(host, randomBytes(32).toString("hex"));
  const challenge = await get(url, source);
  expect(challenge.status, challenge.text).toBe(402);
  const required = decodePaymentRequiredHeader(challenge.headers.get("payment-required")!);
  const accepted = required.accepts[0] as unknown as Accepted;
  expect(accepted.network).toBe("eip155:84532");
  const credential = await credentialFor(accepted, validForSeconds);
  return { url, credential, source, paid: await get(url, { ...source, "PAYMENT-SIGNATURE": credential }) };
}

const issued = (reply: Reply): boolean => reply.status === 200 && JSON.stringify(reply.json).includes("\"header\"");

/** 発行した上流用の署名（応答の本文の `header` の欄の値。全て、出てきた順に）。 */
function signatureOf(reply: Reply): string {
  const found: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") {
      for (const [key, inner] of Object.entries(value)) {
        const value = key === "header" && inner !== null && typeof inner === "object" ? (inner as Record<string, unknown>)["value"] : undefined;
        if (typeof value === "string") found.push(value);
        else walk(inner);
      }
    }
  };
  walk(reply.json);
  expect(found.length, reply.text).toBeGreaterThan(0);
  return found.join("\n");
}

/** credential の authorization の nonce（小文字）と期限（秒）。 */
function authorizationOf(credential: string): { readonly nonce: string; readonly validBefore: number } {
  const decoded = JSON.parse(Buffer.from(credential, "base64").toString("utf8")) as { payload: { authorization: { nonce: string; validBefore: string } } };
  return { nonce: decoded.payload.authorization.nonce.toLowerCase(), validBefore: Number(decoded.payload.authorization.validBefore) };
}

/** 見届けの運用者の口（示した取引の hash を手がかりに）。 */
async function reconcile(host: Host, paymentId: unknown, txRef: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${String(host.operatorPort)}/operator/handover/reconcile`, {
    method: "POST",
    headers: { authorization: `Bearer ${host.refundToken}`, "content-type": "application/json", connection: "close" },
    body: JSON.stringify({ paymentId, txRef }),
  });
}

const reconciledOutcomeOf = (host: Host, paymentId: unknown): unknown => {
  const row = host.journal().find((r) => r["paymentId"] === paymentId && r["event"] === "source_reconciled");
  if (row === undefined) return undefined;
  const text = JSON.stringify(row);
  return text.includes("\"outcome\":\"paid_finalized\"") ? "paid_finalized" : text.includes("\"outcome\":\"finalized\"") ? "finalized" : "other";
};

/** 決済の前に断った購入: 応答は `source_verify_unavailable`、その注文の行に決済・発行の行が無い（verify の後で止まった）。 */
function refusedBeforeSettle(host: Host, reply: Reply): void {
  expect(issued(reply)).toBe(false);
  expect(reply.json["terminalReason"], reply.text).toBe("source_verify_unavailable");
  const paymentId = reply.json["paymentId"];
  const events = host.journal().filter((row) => row["paymentId"] === paymentId).map((row) => row["event"]);
  expect(events).toEqual(["created", "source_credential_bound", "source_pending", "source_failed"]);
}

/** 返金の運用者の口（loopback の別の port）が答えること。 */
async function refundOperatorAnswers(host: Host): Promise<number> {
  const reply = await get(`http://127.0.0.1:${String(host.operatorPort)}/operator/refunds/candidates`, { authorization: `Bearer ${host.refundToken}` });
  return reply.status;
}

const alive = (host: Host): boolean => !host.process.stderr().includes("exited: stopping the entry") && !host.process.stderr().includes("the entry is stopped");

// ───────────────────────── 試験

describe("回復だけの状態（実プロセス、84532 の試験の束）", () => {
  test("starts without facilitator", async () => {
    const host = await startHost("fail_before_listen");
    // facilitator は listen の前に落ちたが、入口と Router の子は立った（立て直しは決めた間隔で続く）。
    expect(host.process.stderr()).toContain("mainnet facilitator: could not start");
    expect(host.calls().start.length).toBeGreaterThanOrEqual(1);
    // 返金の運用者の口は動く。
    expect(await refundOperatorAnswers(host)).toBe(200);
    // 新しい購入は settle の手前で断る（facilitator に 1 回も届かない）。
    const refused = await buy(host);
    refusedBeforeSettle(host, refused.paid);
    expect(host.calls()).toMatchObject({ verify: 0, settle: 0 });
    const events = host.journal().map((row) => row["event"]);
    expect(events).not.toContain("source_settled");
    expect(events).not.toContain("handover_issued");
    // facilitator だけを立て直す（新しいプロセス）。戻った後の次の購入が通る。断った購入は送り直さない（settle は次の購入の 1 回だけ）。
    const startsBefore = host.calls().start.length;
    host.setMode("ready");
    await waitFor(() => host.process.stderr().includes("mainnet facilitator: listening on port"), "the facilitator to come back");
    expect(host.calls().start.length).toBeGreaterThan(startsBefore);
    const next = await buy(host);
    expect(issued(next.paid), next.paid.text).toBe(true);
    expect(host.calls().settle).toBe(1);
    expect(alive(host)).toBe(true);
    // 停止は drain を通る（Router の子 → 立て直した facilitator の順。立て直しはもうしない）。
    const stopped = await host.process.stopWithin(60_000);
    expect(stopped.code, stopped.stderrAfter).toBe(0);
    expect(stopped.stderrAfter).toMatch(/drain: complete [0-9a-f]{16}/);
    expect(stopped.stderrAfter).not.toContain("restarting in");
  });

  test("router survives facilitator exit", async () => {
    const host = await startHost("ready", { restartMs: 4_000 });
    const first = await buy(host);
    expect(issued(first.paid), first.paid.text).toBe(true);
    expect(host.calls()).toMatchObject({ verify: 1, settle: 1 });
    const firstPaymentId = host.journal().find((row) => row["event"] === "handover_issued")?.["paymentId"];
    const firstTx = chain.included.at(-1);
    // facilitator を落とす（途中で落ちる）。立て直しの後も準備ができていない（gas の上限を使い切った facilitator と同じ 503）。
    host.setMode("cap_exhausted");
    const pid = Number(host.calls().start.at(-1));
    process.kill(pid, "SIGKILL");
    await waitFor(() => host.process.stderr().includes("mainnet facilitator: exited"), "the facilitator exit to be noticed");
    // 入口と Router の子は止まらない。
    expect(alive(host)).toBe(true);
    // 取り直し（発行済みの署名を同じ値で）・返金の運用者の口・見届けの運用者の口は動く。
    const again = await get(first.url, { ...first.source, "PAYMENT-SIGNATURE": first.credential });
    expect(issued(again), again.text).toBe(true);
    expect(await refundOperatorAnswers(host)).toBe(200);
    const reconcile = await fetch(`http://127.0.0.1:${String(host.operatorPort)}/operator/handover/reconcile`, {
      method: "POST",
      headers: { authorization: `Bearer ${host.refundToken}`, "content-type": "application/json" },
      body: JSON.stringify({ paymentId: firstPaymentId, txRef: firstTx }),
    });
    expect(reconcile.status).not.toBe(503);
    expect(await reconcile.json()).toEqual({ ok: true, outcome: "reconciled" });
    expect(host.journal().filter((row) => row["paymentId"] === firstPaymentId).map((row) => row["event"])).toContain("source_reconciled");
    // facilitator が居ない間・準備ができていない間の新しい購入は、決済の前に断る（settle は 1 回のまま）。
    expect(host.calls().start).toHaveLength(1);
    const whileDown = await buy(host);
    expect(host.calls()).toMatchObject({ verify: 1, settle: 1 });
    await waitFor(() => host.calls().start.length >= 2, "the facilitator to be restarted");
    await waitFor(() => host.process.stderr().split("mainnet facilitator: listening on port").length >= 3, "the restarted facilitator to listen");
    const notReady = await buy(host);
    for (const refused of [whileDown, notReady]) refusedBeforeSettle(host, refused.paid);
    // 居ない間は verify にも届かない。準備ができていない facilitator には verify だけが届き、503 で断られる。
    expect(host.calls()).toMatchObject({ verify: 2, settle: 1 });
    // 準備ができたら、次の購入から通る（Router は状態を持たない）。
    host.setMode("ready");
    const next = await buy(host);
    expect(issued(next.paid), next.paid.text).toBe(true);
    expect(host.calls().settle).toBe(2);
    expect(alive(host)).toBe(true);
  });

  test("gas の鍵が無い計画（Router だけ）でも立ち、新しい購入を決済の前に断る。facilitator の子は作らない", async () => {
    const host = await startHost("ready", { withGasKey: false });
    expect(host.process.stderr()).toContain("mainnet facilitator: not configured (gas_key_missing)");
    expect(await refundOperatorAnswers(host)).toBe(200);
    const refused = await buy(host);
    refusedBeforeSettle(host, refused.paid);
    expect(host.calls()).toEqual({ start: [], verify: 0, settle: 0, lines: [] });
  });
});

/**
 * 再起動をまたいだ回復（設計 §8）: 発行済みの注文と「chain では払われたが Router が決済を記録できなかった」注文を残して入口ごと止め、facilitator が
 * 使えない 4 つの条件のそれぞれで立て直す。どの条件でも、発行済みの署名は同じ注文の値で 1 バイトも違わずに取り直せ、残った注文は見届けで
 * `paid_finalized` に決着し、新しい購入は決済の前に断り、settle は 1 回も増えない（送り直さない）。
 * 条件の作り方: 不在 = gas の鍵の無い計画（子を作らない）、listen の前の失敗 = 偽物が起動の断りで 1 で終わる、上限を使い切った・nonce が止まった =
 * 偽物が本物の facilitator と同じ答え（verify 503 `facilitator_not_ready`、settle 400 `gas_cap_reached` / 503 `network_held`）を返す。
 */
const RESTART_CONDITIONS = [
  ["absent", { mode: "ready" }, false],
  ["pre-listen failure", { mode: "fail_before_listen", refusal: "preflight_rpc_unavailable" }, true],
  ["cap exhausted", { mode: "cap_exhausted" }, true],
  ["nonce blocked", { mode: "nonce_blocked" }, true],
] as const satisfies ReadonlyArray<readonly [string, Control, boolean]>;

describe("再起動をまたいだ回復（残った注文、facilitator が使えない 4 つの条件）", () => {
  test.concurrent.each(RESTART_CONDITIONS)("%s: 発行済みの署名は 1 バイトも違わずに取り直せ、残った注文は `paid_finalized`、送り直さない", async (_label, condition, withGasKey) => {
    const deployment = await prepareDeployment();
    let host = await launch(deployment, { mode: "ready" });
    // 1. 発行まで済んだ注文。
    const done = await buy(host);
    expect(issued(done.paid), done.paid.text).toBe(true);
    const original = signatureOf(done.paid);
    // 2. chain では払われたが、facilitator の答えが届かず Router が `source_settled` を書けなかった注文（期限は短く: 見届けの決着を待てる長さ）。
    host.setControl({ mode: "settle_lost" });
    const lost = await buy(host, 40);
    expect(issued(lost.paid)).toBe(false);
    const lostPaymentId = lost.paid.json["paymentId"];
    expect(typeof lostPaymentId).toBe("string");
    const lostAuthorization = authorizationOf(lost.credential);
    const lostTx = chain.includedByNonce.get(lostAuthorization.nonce);
    expect(lostTx).toBeDefined();
    expect(host.journal().filter((r) => r["paymentId"] === lostPaymentId).map((r) => r["event"])).not.toContain("source_settled");
    expect(host.calls().settle).toBe(2);
    // 3. 入口ごと止める（drain）。
    const first = await host.process.stopWithin(60_000);
    expect(first.code, first.stderrAfter).toBe(0);
    // 4. 条件のもとで立て直す（同じ配備・同じ journal・同じ鍵）。
    host = await launch(deployment, condition, { withGasKey });
    if (!withGasKey) expect(host.process.stderr()).toContain("mainnet facilitator: not configured (gas_key_missing)");
    if (condition.mode === "fail_before_listen") expect(host.process.stderr()).toContain("mainnet facilitator: could not start (preflight_rpc_unavailable)");
    // 返金の運用者の口は、どの条件でも動く。
    expect(await refundOperatorAnswers(host)).toBe(200);
    // 発行済みの署名: 同じ注文の値と同じ credential で取り直す → 1 バイトも違わない。
    const again = await get(done.url, { ...done.source, "PAYMENT-SIGNATURE": done.credential });
    expect(again.status, again.text).toBe(200);
    expect(signatureOf(again)).toBe(original);
    // 新しい購入は決済の前に断る。
    const refused = await buy(host);
    refusedBeforeSettle(host, refused.paid);
    // 残った注文: 期限の後、確定した block で見届ける → `paid_finalized`（発行の道には入らない）。
    await waitFor(
      async () => {
        if (reconciledOutcomeOf(host, lostPaymentId) !== undefined) return true;
        if (Date.now() / 1000 > lostAuthorization.validBefore) await (await reconcile(host, lostPaymentId, lostTx)).text();
        return reconciledOutcomeOf(host, lostPaymentId) !== undefined;
      },
      "the outstanding order to be reconciled",
      120_000,
    );
    expect(reconciledOutcomeOf(host, lostPaymentId)).toBe("paid_finalized");
    expect(host.journal().filter((r) => r["paymentId"] === lostPaymentId).map((r) => r["event"])).not.toContain("handover_issued");
    // 送り直さない: settle は立て直しの前の 2 回のまま。
    expect(host.calls().settle).toBe(2);
    expect(alive(host)).toBe(true);
    const second = await host.process.stopWithin(60_000);
    expect(second.stderrAfter).toMatch(/drain: (complete|timeout) [0-9a-f]{16}/);
  });

  test("背景の見届けだけで決着する: 運用者の口を 1 度も呼ばずに、払われたが記録できなかった注文が `paid_finalized` になる（facilitator は不在のまま）", async () => {
    // 見届けの間隔だけを短くする（ほかは入口の生成の値）。運用者の見届けの口は呼ばない。
    const deployment = await prepareDeployment({ witnessIntervalMs: 1_000 });
    let host = await launch(deployment, { mode: "ready" });
    host.setControl({ mode: "settle_lost" });
    const lost = await buy(host, 40);
    expect(issued(lost.paid)).toBe(false);
    const lostPaymentId = lost.paid.json["paymentId"];
    const lostAuthorization = authorizationOf(lost.credential);
    expect(chain.includedByNonce.get(lostAuthorization.nonce)).toBeDefined();
    expect(host.journal().filter((r) => r["paymentId"] === lostPaymentId).map((r) => r["event"])).not.toContain("source_settled");
    const first = await host.process.stopWithin(60_000);
    expect(first.code, first.stderrAfter).toBe(0);
    host = await launch(deployment, { mode: "ready" }, { withGasKey: false });
    expect(host.process.stderr()).toContain("mainnet facilitator: not configured (gas_key_missing)");
    await waitFor(() => reconciledOutcomeOf(host, lostPaymentId) !== undefined, "the background witness to reconcile the order", 120_000);
    expect(reconciledOutcomeOf(host, lostPaymentId)).toBe("paid_finalized");
    expect(host.journal().filter((r) => r["paymentId"] === lostPaymentId).map((r) => r["event"])).not.toContain("handover_issued");
    expect(host.calls().settle).toBe(1);
    expect(alive(host)).toBe(true);
  });
});

describe("立て直しの見守り（実プロセス）", () => {
  test("立て直しても変わらない断り（lock）: 立て直しをやめ、運用者の作業を示す固定の 1 行。入口と Router の子は動いたまま", async () => {
    const host = await startHost("ready", { restartMs: 200 });
    // 動いている facilitator を、lock を持たれた時の断りで立たない状態にしてから落とす。
    host.setControl({ mode: "fail_before_listen", refusal: "facilitator_locked: another facilitator or raise-cap holds the journal lock" });
    process.kill(Number(host.calls().start.at(-1)), "SIGKILL");
    await waitFor(() => host.process.stderr().includes("mainnet facilitator: not restarting (facilitator_locked)"), "the permanent refusal");
    const starts = host.calls().start.length;
    await sleep(1_000);
    expect(host.calls().start.length).toBe(starts);
    expect(host.process.stderr()).toContain("operator action required: another process holds the facilitator journal lock; stop it, then restart the entry");
    expect(host.process.stderr()).not.toContain("raise-cap holds the journal lock");
    expect(alive(host)).toBe(true);
    const refused = await buy(host);
    refusedBeforeSettle(host, refused.paid);
  });

  test("止める途中（Router の子の drain の間）に facilitator が自分で落ちる → drain: timeout（complete にしない）、立て直さない", async () => {
    const host = await startHost("ready", { restartMs: 200 });
    const pid = Number(host.calls().start.at(-1));
    // 購入を進行中にしておく（verify の答えが遅い）: Router の子の drain はその終わりを待つ。
    host.setControl({ mode: "ready", verifyDelayMs: 30_000 });
    const inFlight = buy(host).catch(() => undefined);
    await waitFor(() => host.calls().verify >= 1, "the purchase to reach verify");
    // 入口に SIGTERM を送り（drain の始まり: 立て直しをやめ、Router の子を先に止める）、Router の子が進行中の購入を待つ間に facilitator を落とす。
    const stopping = host.process.stopWithin(60_000);
    await sleep(500);
    expect(host.calls().lines).not.toContain(`sigterm ${String(pid)}`);
    process.kill(pid, "SIGKILL");
    const stopped = await stopping;
    await inFlight;
    expect(host.calls().lines).not.toContain(`sigterm ${String(pid)}`);
    expect(stopped.stderrAfter).toMatch(/drain: timeout [0-9a-f]{16}/);
    expect(stopped.stderrAfter).not.toMatch(/drain: complete/);
    expect(stopped.code).toBe(1);
    expect(host.calls().start).toHaveLength(1);
  });

  test("立て直しの途中で止める: 起動中の facilitator を待ってから drain し、その drain の結果を最後の行に入れる（Router の子が先）", async () => {
    const host = await startHost("ready", { restartMs: 200 });
    // 次の facilitator は listen が遅く、drain に失敗する（exit 1）。
    host.setControl({ mode: "ready", listenDelayMs: 3_000, drainExitCode: 1 });
    process.kill(Number(host.calls().start.at(-1)), "SIGKILL");
    await waitFor(() => host.calls().start.length >= 2, "the restart attempt to begin");
    expect(host.calls().lines.filter((line) => line.startsWith("listening "))).toHaveLength(1);
    const stopped = await host.process.stopWithin(60_000);
    const second = host.calls().start[1]!;
    // 起動中だった facilitator は listen した後に drain を受けた（すぐに止められていない）。その drain の失敗が最後の行に出る。
    expect(host.calls().lines).toContain(`listening ${second}`);
    expect(host.calls().lines).toContain(`sigterm ${second}`);
    expect(host.calls().lines.indexOf(`listening ${second}`)).toBeLessThan(host.calls().lines.indexOf(`sigterm ${second}`));
    expect(stopped.stderrAfter).toMatch(/drain: timeout [0-9a-f]{16}/);
    expect(stopped.code).toBe(1);
  });
});

describe("84532 の試験の束は本番から届かない", () => {
  test("本番の束では計画を作らない。試験の入口も本番の束を拒み、子を作らない", async () => {
    const options = mainnetShapeHostOptionsOf({ facilitatorPort: 18_402, entryPort: 18_403, journalPath: path.join(tmpdir(), "unused", "journal.ndjson") });
    const env = hostEnvOf(18_404, `refund-${randomBytes(24).toString("hex")}`, { withGasKey: true });
    expect(hostPlanOf(options, env).mainnet).toBeDefined();
    let reason: unknown;
    try {
      hostPlanOf({ ...options, deploymentConstantsForTest: PRODUCTION_DEPLOYMENT_CONSTANTS }, env);
    } catch (error) {
      reason = error instanceof HostPlanError ? error.reason : error;
    }
    expect(reason).toBe("production_bundle");
    const { deploymentConstantsForTest: _bundle, ...withoutBundle } = options;
    try {
      hostPlanOf(withoutBundle, env);
      reason = undefined;
    } catch (error) {
      reason = error instanceof HostPlanError ? error.reason : error;
    }
    expect(reason).toBe("production_bundle");
    // 本番の入口（`tools/remote-mcp.ts` を直接起動）は mainnet の branch を本番の拒否で止める（子も listen も無い）。
    const run = await runToExit("tools/remote-mcp.ts", [], { ...env, SUBETHA_MAINNET_PUBLIC: "1", PORT: "0" });
    expect(run.code).toBe(2);
    expect(run.stderr).toContain("mainnet is refused at this entry");
    // 試験の入口に本番の束を渡しても、子を作る前に拒む。
    const dir = mkdtempSync(path.join(tmpdir(), "mainnet-recovery-probe-"));
    dirs.push(dir);
    const calls = path.join(dir, "calls.log");
    writeFileSync(calls, "");
    const probe = await runToExit("tests/fixtures/mainnet-shape-host.ts", [], {
      ...env,
      [T.facilitatorPort]: "18402",
      [T.entryPort]: "18403",
      [T.journal]: path.join(dir, "journal.ndjson"),
      [T.calls]: calls,
      [T.productionBundle]: "1",
    });
    expect(probe.code).toBe(2);
    expect(probe.stderr).toContain(MAINNET_SHAPE_HOST_TEST_REFUSAL);
    expect(probe.stdout).not.toContain("listening");
    expect(readFileSync(calls, "utf8")).toBe("");
    expect(existsSync(path.join(dir, "journal.ndjson"))).toBe(false);
  });

  test("静的: src/・tools/ は試験の束・harness・試験の入口を使わない（`start` は `startHost` だけを呼ぶ）", () => {
    const files = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(path.join(dir, entry.name)) : entry.name.endsWith(".ts") ? [path.join(dir, entry.name)] : []));
    for (const file of [...files("src"), ...files("tools")]) {
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toContain("mainnet-shape-host");
      expect(source, file).not.toContain(MAINNET_SHAPE_84532_BUNDLE_ID);
      expect(source, file).not.toContain("mainnet-shape-router-process");
      expect(source, file).not.toContain("mainnet-shape-facilitator-process");
      if (file !== path.join("tools", "remote-mcp.ts")) expect(source, file).not.toContain("startMainnetShapeHostForTest");
    }
    const entry = readFileSync("tools/remote-mcp.ts", "utf8");
    const start = entry.slice(entry.indexOf("async function start(): Promise<void>"));
    expect(start).not.toContain("startMainnetShapeHostForTest");
    expect(start).not.toContain("deploymentConstantsForTest");
    expect(existsSync("tests/fixtures/mainnet-shape-host.ts")).toBe(true);
  });
});
