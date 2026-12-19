/**
 * P-T12 の合成の chain（`tests/fixtures/mainnet-shape-chain-server.ts`）の送信の口は、受けた取引を自分で確かめる（R-k should-fix 5）:
 * 取引の chain id と nonce が違えば送信を断る（node の拒否）。authorization の署名・有効な時間・使用済みが合わなければ、取引は載るが失敗の receipt
 * （log なし、authorization は使わない）。合わない取引を成功にしない（calldata の組み立ての退行を wire の試験が見逃さないように）。
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { encodeFunctionData, getAddress, hexToSignature, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { STAGE_A_APPROVED } from "../../src/deployment-constants.js";
import { startShapeChainServer, type ShapeChainServer } from "../fixtures/mainnet-shape-chain-server.js";
import { MAINNET_USDC } from "../fixtures/mainnet-shape-config.js";

const ABI = parseAbi(["function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)"]);
const TYPES = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] } as const;
const PAY_TO = "0x00000000000000000000000000000000000C0FFE";

let chain: ShapeChainServer;
beforeEach(async () => {
  chain = await startShapeChainServer({ chainId: 8453, usdc: MAINNET_USDC, implementation: STAGE_A_APPROVED.usdc.expectedImplementation, domainName: "USD Coin" });
});
afterEach(async () => {
  await chain.close();
});

const sender = privateKeyToAccount(generatePrivateKey());
let txNonce = 0;
const now = (): number => Math.floor(Date.now() / 1000);

interface Build {
  readonly chainId?: number;
  readonly txNonce?: number;
  readonly validAfter?: number;
  readonly validBefore?: number;
  readonly signChainId?: number;
  readonly signContract?: string;
  readonly authNonce?: Hex;
  readonly tamperValue?: boolean;
  /** calldata の `v` を置き換える（27/28 でない値。EIP-155 の形 `v >= 35` など）。 */
  readonly v?: number;
}

async function rawTx(o: Build = {}): Promise<{ readonly raw: Hex; readonly authNonce: Hex }> {
  const payer = privateKeyToAccount(generatePrivateKey());
  const authNonce = o.authNonce ?? (`0x${[...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("")}` as Hex);
  const message = { from: payer.address, to: getAddress(PAY_TO), value: 100_000n, validAfter: BigInt(o.validAfter ?? 0), validBefore: BigInt(o.validBefore ?? now() + 600), nonce: authNonce };
  const signature = await payer.signTypedData({ domain: { name: "USD Coin", version: "2", chainId: o.signChainId ?? 8453, verifyingContract: getAddress(o.signContract ?? MAINNET_USDC) }, types: TYPES, primaryType: "TransferWithAuthorization", message });
  const { r, s, v } = hexToSignature(signature);
  const data = encodeFunctionData({ abi: ABI, functionName: "transferWithAuthorization", args: [message.from, message.to, o.tamperValue === true ? 100_001n : message.value, message.validAfter, message.validBefore, message.nonce, o.v ?? Number(v), r, s] });
  const raw = await sender.signTransaction({ type: "eip1559", chainId: o.chainId ?? 8453, nonce: o.txNonce ?? txNonce, to: getAddress(MAINNET_USDC), data, gas: 120_000n, maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1_000n });
  return { raw, authNonce };
}

async function rpc(url: string, method: string, params: unknown[]): Promise<{ result?: unknown; error?: unknown }> {
  const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await response.json()) as { result?: unknown; error?: unknown };
}

async function send(o: Build = {}): Promise<{ readonly answer: { result?: unknown; error?: unknown }; readonly receipt?: { status: string; logs: unknown[] } }> {
  const { raw } = await rawTx(o);
  const answer = await rpc(chain.sendUrl, "eth_sendRawTransaction", [raw]);
  if (answer.error !== undefined) return { answer };
  txNonce += 1;
  const receipt = (await rpc(chain.url, "eth_getTransactionReceipt", [answer.result])).result as { status: string; logs: unknown[] };
  return { answer, receipt };
}

describe("合成の chain の送信の口は、受けた取引を確かめる", () => {
  beforeEach(() => {
    txNonce = 0;
  });

  test("正しい取引: 成功の receipt（AuthorizationUsed と Transfer の 2 つの log）", async () => {
    const { receipt } = await send();
    expect(receipt?.status).toBe("0x1");
    expect(receipt?.logs).toHaveLength(2);
  });

  test("取引の chain id が違う → 送信を断る（載せない・nonce を進めない）", async () => {
    const { answer } = await send({ chainId: 84532 });
    expect(answer.error).toBeDefined();
    expect(chain.included).toHaveLength(0);
    expect((await send()).receipt?.status).toBe("0x1");
  });

  test("取引の nonce が違う（先・後）→ 送信を断る", async () => {
    expect((await send({ txNonce: 5 })).answer.error).toBeDefined();
    expect((await send()).receipt?.status).toBe("0x1");
    expect((await send({ txNonce: 0 })).answer.error).toBeDefined();
    expect(chain.included).toHaveLength(1);
  });

  test.each([
    ["署名の chain が違う", { signChainId: 84532 }],
    ["署名の contract が違う", { signContract: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" }],
    ["calldata の額が署名と違う", { tamperValue: true }],
    ["期限が過ぎている（validBefore）", { validBefore: now() - 100 }],
    ["まだ有効でない（validAfter）", { validAfter: now() + 1_000 }],
    ["署名の v が 27/28 でない（v = 35）", { v: 35 }],
    ["署名の v が 27/28 でない（v = 0）", { v: 0 }],
    ["署名の v が 27/28 でない（v = 37）", { v: 37 }],
  ])("%s → 失敗の receipt（log なし）", async (_label, build) => {
    const { receipt } = await send(build);
    expect(receipt?.status).toBe("0x0");
    expect(receipt?.logs).toEqual([]);
  });

  test("同じ authorization の 2 回目 → 失敗の receipt（1 回目だけ成功）", async () => {
    const authNonce = `0x${"42".repeat(32)}` as Hex;
    // 同じ払った者が要る: 1 回目の生の取引を作って、同じ authorization をもう 1 度送る。
    const first = await rawTx({ authNonce });
    const a = await rpc(chain.sendUrl, "eth_sendRawTransaction", [first.raw]);
    txNonce += 1;
    expect(((await rpc(chain.url, "eth_getTransactionReceipt", [a.result])).result as { status: string }).status).toBe("0x1");
    // calldata は同じで、取引の nonce だけ違う 2 つ目の取引。
    const { data } = (await import("viem")).parseTransaction(first.raw) as { data: Hex };
    const again = await sender.signTransaction({ type: "eip1559", chainId: 8453, nonce: txNonce, to: getAddress(MAINNET_USDC), data, gas: 120_000n, maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1_000n });
    const b = await rpc(chain.sendUrl, "eth_sendRawTransaction", [again]);
    txNonce += 1;
    const receipt = (await rpc(chain.url, "eth_getTransactionReceipt", [b.result])).result as { status: string; logs: unknown[] };
    expect(receipt.status).toBe("0x0");
    expect(receipt.logs).toEqual([]);
  });
});
