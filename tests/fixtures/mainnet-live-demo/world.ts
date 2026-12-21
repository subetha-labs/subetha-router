/**
 * P-T14c の試験の入口の、手元の通しの世界（**試験専用**。タスク P-T14b の b4）。試験のプロセスの中に、本物の相手の代わりを立てる:
 * - 「本物の RPC」の代わり 2 つ: 確かめる合成の chain（`mainnet-shape-chain-server.ts`）の前の、loopback の https の口（b3 の `mainnet-shape-https-front.ts`）。
 *   送信用と証拠用で、別の host・別の証明書・別の「事業者」。
 * - 「本物の上流」の代わり: loopback の https の x402 の上流（84532 の USDC の offer）。
 * 範囲のファイル・合成の承認の記録・鍵のファイル・入口の env を、一時ディレクトリに作る。鍵は試験の中で作る（資金は合成の chain の中だけ）。
 * 本物の host には触れない。
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { privateKeyToAccount } from "viem/accounts";

import { MAINNET_PUBLIC } from "../../../tools/remote-mcp-config.js";
import { MAINNET_PUBLIC_HOST_ENV } from "../../../tools/remote-mcp.js";
import { LIVE_ENV } from "../../live/env.js";
import { scopeSha256Of } from "../../live/scope.js";
import { syntheticLiveKeysOf } from "../../live/synthetic.js";
import { standardAccept, startX402Upstream, type X402Upstream } from "../dynamic/x402-upstream.js";
import { freePorts } from "./free-ports.js";
import { startShapeChainServer, type ShapeChainServer } from "../mainnet-shape-chain-server.js";
import { TEST_DEPLOYMENT_ID } from "../mainnet-shape-config.js";
import { TEST_BASE_SEPOLIA_CHAIN_ID, TEST_BASE_SEPOLIA_IMPLEMENTATION, TEST_BASE_SEPOLIA_NETWORK, TEST_BASE_SEPOLIA_USDC } from "../mainnet-shape-host.js";
import { startHttpsFront, type HttpsFront } from "../mainnet-shape-https-front.js";
import { generateTestTls, type TlsMaterial } from "../tls/generate.js";
import { startRpcTap, type RpcTap } from "./rpc-tap.js";
import { startSettlingUpstream, type SettlingUpstream } from "./settling-upstream.js";
import { LIVE_DEMO_COMMAND_DIR_ENV, LIVE_DEMO_ENV, LIVE_DEMO_WITNESS_INTERVAL_ENV } from "./shared.js";

const H = MAINNET_PUBLIC_HOST_ENV;

export const DEMO_UPSTREAM_HOST = "provider.test";
export const DEMO_UPSTREAM_PATH = "/v1/paid";
export const DEMO_UPSTREAM_PAY_TO = "0x0000000000000000000000000000000000000a11";
export const DEMO_UPSTREAM_AMOUNT = "10000";
export const DEMO_FEE = "3000";
export const DEMO_BUYER_PAYMENT = "13000";
export const DEMO_RECIPIENT = "0x00000000000000000000000000000000000c0ffe";
/** 送信用の RPC（「事業者 B」）と、証拠用の RPC（「事業者 A」）。host も証明書も別。 */
export const DEMO_SEND_HOST = "rpc.provider.test";
export const DEMO_EVIDENCE_HOST = "rpc.other.test";
export const DEMO_SEND_OPERATOR = "Demo Operator B";
export const DEMO_EVIDENCE_OPERATOR = "Demo Operator A";
export const DEMO_PUBLIC_ORIGIN = "https://router.example";
export const DEMO_INITIAL_FUNDED_WEI = 500_000_000_000_000n;
/** RPC の URL の path（API の鍵に見立てた印。どの出力にも出ないことを試験で見る）。 */
export const DEMO_SEND_SECRET = "SEND-RPC-SECRET-41c7";
export const DEMO_EVIDENCE_SECRET = "EVIDENCE-RPC-SECRET-9e02";

export interface DemoWorld {
  readonly tls: TlsMaterial;
  readonly chain: ShapeChainServer;
  readonly sendFront: HttpsFront;
  readonly evidenceFront: HttpsFront;
  readonly upstream: X402Upstream;
  /** b5（`settling: true` の時だけ）: 支払いを合成の chain に実際に載せる上流（`upstream` と同じもの）。 */
  readonly settling: SettlingUpstream | undefined;
  /** b5（`settling: true` の時だけ）: https の口と合成の chain の間の中継（答えを書き換えられる）。送信の口と証拠の口。 */
  readonly taps: { readonly send: RpcTap; readonly evidence: RpcTap } | undefined;
  readonly dirs: string[];
  close(): Promise<void>;
}

/**
 * `settling: true`（b5）: 上流は、受け取った支払いを合成の chain に実際に載せる（`settling-upstream.ts`）。https の口と chain の間に、
 * 答えを書き換えられる中継（`rpc-tap.ts`。既定は書き換えない）を置く。無指定は b4 のまま（載せない上流・中継なし）。
 */
export async function startDemoWorld(options: { readonly settling?: boolean } = {}): Promise<DemoWorld> {
  const tls = generateTestTls();
  const chain = await startShapeChainServer({ chainId: TEST_BASE_SEPOLIA_CHAIN_ID, usdc: TEST_BASE_SEPOLIA_USDC, implementation: TEST_BASE_SEPOLIA_IMPLEMENTATION, domainName: "USDC" });
  const token = { chainId: TEST_BASE_SEPOLIA_CHAIN_ID, address: TEST_BASE_SEPOLIA_USDC, name: "USDC", version: "2" };
  const taps = options.settling === true ? { send: await startRpcTap(chain.sendUrl), evidence: await startRpcTap(chain.url) } : undefined;
  const sendFront = await startHttpsFront({ tls: tls.provider, upstreamUrl: taps?.send.url ?? chain.sendUrl, chain: chain.chain, token });
  const evidenceFront = await startHttpsFront({ tls: tls.other, upstreamUrl: taps?.evidence.url ?? chain.url, chain: chain.chain, token });
  if (options.settling === true) {
    // 合成の chain の receipt の実効の値段（5,000,000）と合う base fee にする（実効 = min(上限, base fee + 優先分)。核は receipt と block を比べる）。
    sendFront.baseFeePerGas = 4_000_000n;
    evidenceFront.baseFeePerGas = 4_000_000n;
  }
  const accept = standardAccept({ amount: DEMO_UPSTREAM_AMOUNT, network: TEST_BASE_SEPOLIA_NETWORK, asset: TEST_BASE_SEPOLIA_USDC, payTo: DEMO_UPSTREAM_PAY_TO, extra: { name: "USDC", version: "2" } });
  const settling = options.settling === true ? await startSettlingUpstream({ tls, host: DEMO_UPSTREAM_HOST, chain, chainId: TEST_BASE_SEPOLIA_CHAIN_ID, usdc: TEST_BASE_SEPOLIA_USDC, accept }) : undefined;
  const upstream = settling ?? (await startX402Upstream(tls, DEMO_UPSTREAM_HOST));
  upstream.state.accepts = [accept];
  const dirs: string[] = [];
  return {
    tls,
    chain,
    sendFront,
    evidenceFront,
    upstream,
    settling,
    taps,
    dirs,
    close: async () => {
      await sendFront.close();
      await evidenceFront.close();
      await upstream.close();
      await taps?.send.close();
      await taps?.evidence.close();
      await chain.close();
      tls.cleanup();
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface DemoDeployment {
  readonly dir: string;
  /** 入口の env（本物の入口にも、通しの入口にも渡せる。通しの名前は本物の入口が読まない）。 */
  readonly env: Record<string, string>;
  readonly scopeFile: string;
  readonly scope: Record<string, any>;
  readonly ledgerFile: string;
  readonly permitDir: string;
  /** 通しの入口に頼む（`entry.ts` の口。`{op:"begin",…}`・`{op:"abandon",…}`）。 */
  command(body: Record<string, unknown>, timeoutMs?: number): Promise<Record<string, unknown>>;
  readonly approvalFile: string;
  readonly keyFiles: { readonly buyer: string; readonly router: string; readonly gas: string };
  readonly addresses: { readonly buyer: string; readonly router: string; readonly gas: string };
  readonly pidsFile: string;
  readonly journalPath: string;
  readonly facilitatorPort: number;
  /** 合成の承認の記録（範囲のファイルの今の中身に合う「承認済み」。欄を上書きできる）を書く。 */
  writeApproval(patch?: Record<string, unknown>): Record<string, unknown>;
  /** 範囲のファイルを書き直す（承認の記録は書き直さない）。 */
  writeScope(scope: Record<string, any>): void;
}

export async function prepareDemoDeployment(world: DemoWorld, options: { readonly keyFiles?: boolean; readonly witnessIntervalMs?: number } = {}): Promise<DemoDeployment> {
  const dir = mkdtempSync(path.join(tmpdir(), "mainnet-live-"));
  world.dirs.push(dir);
  // 鍵は、試験ごとに新しい種から求める合成の鍵（合成の道は、この鍵だけで動く。`tests/live/synthetic.ts`）。
  const seed = randomBytes(16).toString("hex");
  const keys = syntheticLiveKeysOf(seed) as { buyer: `0x${string}`; router: `0x${string}`; gas: `0x${string}` };
  const addresses = { buyer: privateKeyToAccount(keys.buyer).address, router: privateKeyToAccount(keys.router).address, gas: privateKeyToAccount(keys.gas).address };
  const keyFiles = { buyer: path.join(dir, "buyer.key"), router: path.join(dir, "router.key"), gas: path.join(dir, "gas.key") };
  // `keyFiles: false`: 鍵のファイルを作らない（鍵を読めば必ず失敗する。拒否が鍵の読み取りより前であることを見る）。
  if (options.keyFiles !== false) for (const role of ["buyer", "router", "gas"] as const) writeFileSync(keyFiles[role], `${keys[role]}\n`, { mode: 0o600 });
  world.chain.fund(addresses.gas, DEMO_INITIAL_FUNDED_WEI);
  const scope = {
    v: 1,
    chain: 84532,
    limits: { maxSuccesses: 3, maxAttempts: 6, maxBuyerSignatures: 6, maxRouterSignatures: 6, maxSends: 6, maxGasSpendWei: DEMO_INITIAL_FUNDED_WEI.toString() },
    upstream: { origin: `https://${DEMO_UPSTREAM_HOST}`, path: DEMO_UPSTREAM_PATH, payTo: DEMO_UPSTREAM_PAY_TO, amount: DEMO_UPSTREAM_AMOUNT },
    amounts: { upstream: DEMO_UPSTREAM_AMOUNT, fee: DEMO_FEE, buyerPayment: DEMO_BUYER_PAYMENT },
    addresses: { buyer: addresses.buyer, routerSigner: addresses.router, gasSigner: addresses.gas, recipient: DEMO_RECIPIENT },
    rpc: { operators: [{ name: DEMO_EVIDENCE_OPERATOR, hosts: [DEMO_EVIDENCE_HOST] }, { name: DEMO_SEND_OPERATOR, hosts: [DEMO_SEND_HOST] }], send: DEMO_SEND_OPERATOR, evidence: DEMO_EVIDENCE_OPERATOR },
    entry: { bind: "127.0.0.1" },
    publicOrigin: DEMO_PUBLIC_ORIGIN,
  };
  const scopeFile = path.join(dir, "scope.json");
  const approvalFile = path.join(dir, "approval.json");
  const ledgerFile = path.join(dir, "ledger", "counts.ndjson");
  mkdirSync(path.dirname(ledgerFile), { recursive: true });
  // 使った印の directory は、入口が（数の記録の初期化と一緒に）作る。ここでは場所だけ決める。
  const permitDir = path.join(dir, "ledger", "permits");
  const commandDir = path.join(dir, "commands");
  mkdirSync(commandDir);
  const pidsFile = path.join(dir, "pids.log");
  writeFileSync(pidsFile, "");
  const caPath = path.join(dir, "ca.pem");
  writeFileSync(caPath, world.tls.ca);
  const journalPath = path.join(dir, "state", "journal.ndjson");
  mkdirSync(path.dirname(journalPath), { recursive: true });
  // 3 つの port は、3 つの socket を**同時に**開いたまま選ぶ（1 つずつ開いて閉じると、同じ番号が 2 度選ばれることがある）。
  const [facilitatorPort, entryPort, operatorPort] = (await freePorts(3)) as [number, number, number];
  const writeScope = (value: Record<string, any>): void => writeFileSync(scopeFile, `${JSON.stringify(value, null, 2)}\n`);
  writeScope(scope);
  const writeApproval = (patch: Record<string, unknown> = {}): Record<string, unknown> => {
    const record = {
      v: 1,
      task: "P-T14c",
      id: "demo-approval-1",
      status: "approved",
      approvedOn: "2026-12-20",
      scopeSha256: scopeSha256Of(readFileSync(scopeFile)),
      actions: { connect: true, buyerSign: true, routerSign: true, send: true, purchase: true },
      funding: { recorded: true, by: "synthetic chain", on: "2026-12-20" },
      resumesStop: null,
      ...patch,
    };
    writeFileSync(approvalFile, JSON.stringify(record));
    return record;
  };
  writeApproval();
  const env: Record<string, string> = {
    [LIVE_ENV.chain]: "84532",
    [LIVE_ENV.scopeFile]: scopeFile,
    [LIVE_ENV.ledgerFile]: ledgerFile,
    [LIVE_ENV.ledgerInit]: "1",
    [LIVE_ENV.permitDir]: permitDir,
    [LIVE_ENV.buyerKeyFile]: keyFiles.buyer,
    [LIVE_ENV.routerKeyFile]: keyFiles.router,
    [LIVE_ENV.gasKeyFile]: keyFiles.gas,
    [LIVE_ENV.buyerAddress]: addresses.buyer,
    [LIVE_ENV.routerSigner]: addresses.router,
    [LIVE_ENV.sendOperator]: DEMO_SEND_OPERATOR,
    [LIVE_ENV.evidenceOperator]: DEMO_EVIDENCE_OPERATOR,
    [LIVE_ENV.facilitatorPort]: String(facilitatorPort),
    [LIVE_ENV.entryPort]: String(entryPort),
    [LIVE_ENV.journal]: journalPath,
    [LIVE_ENV.pids]: pidsFile,
    [H.gasSigner]: addresses.gas,
    [H.readinessToken]: `ready-${randomBytes(16).toString("hex")}`,
    [H.testnetAddresses]: "0x3333333333333333333333333333333333333333",
    [H.initialFundedWei]: DEMO_INITIAL_FUNDED_WEI.toString(),
    [H.facilitatorToken]: `settle-${randomBytes(16).toString("hex")}`,
    [H.sendRpcUrl]: `https://${DEMO_SEND_HOST}/v1/${DEMO_SEND_SECRET}`,
    [H.evidenceRpcUrl]: `https://${DEMO_EVIDENCE_HOST}/v1/${DEMO_EVIDENCE_SECRET}`,
    [H.refundOperatorPort]: String(operatorPort),
    [H.refundOperatorToken]: `refund-${randomBytes(24).toString("hex")}`,
    [H.proxyToken]: `proxy-${randomBytes(16).toString("hex")}`,
    [H.publicOrigin]: DEMO_PUBLIC_ORIGIN,
    [H.deploymentId]: TEST_DEPLOYMENT_ID,
    [H.recipient]: DEMO_RECIPIENT,
    [H.upstreams]: JSON.stringify([{ profile: MAINNET_PUBLIC.profileId, origin: `https://${DEMO_UPSTREAM_HOST}`, path: DEMO_UPSTREAM_PATH, payTo: [DEMO_UPSTREAM_PAY_TO] }]),
    [LIVE_DEMO_ENV.approvalFile]: approvalFile,
    [LIVE_DEMO_ENV.dialMap]: JSON.stringify({ [DEMO_UPSTREAM_HOST]: world.upstream.port, [DEMO_SEND_HOST]: world.sendFront.port, [DEMO_EVIDENCE_HOST]: world.evidenceFront.port }),
    [LIVE_DEMO_ENV.caPath]: caPath,
    [LIVE_DEMO_ENV.seed]: seed,
    [LIVE_DEMO_COMMAND_DIR_ENV]: commandDir,
    ...(options.witnessIntervalMs === undefined ? {} : { [LIVE_DEMO_WITNESS_INTERVAL_ENV]: String(options.witnessIntervalMs) }),
  };
  /** 通しの入口に、試みを始める・終えるを頼む（結果のファイルを待つ）。 */
  let commandSeq = 0;
  const command = async (body: Record<string, unknown>, timeoutMs = 10_000): Promise<Record<string, unknown>> => {
    commandSeq += 1;
    const name = String(commandSeq).padStart(4, "0");
    writeFileSync(path.join(commandDir, `${name}.cmd.tmp`), JSON.stringify(body));
    renameSync(path.join(commandDir, `${name}.cmd.tmp`), path.join(commandDir, `${name}.cmd.json`));
    const out = path.join(commandDir, `${name}.out.json`);
    for (let waited = 0; waited < timeoutMs; waited += 25) {
      if (existsSync(out)) {
        try {
          return JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown>;
        } catch {
          // 書いている途中。読み直す。
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("the demo entry did not answer the command");
  };
  return { dir, env, scopeFile, scope, ledgerFile, permitDir, approvalFile, keyFiles, addresses, pidsFile, journalPath, facilitatorPort, writeApproval, writeScope, command };
}
