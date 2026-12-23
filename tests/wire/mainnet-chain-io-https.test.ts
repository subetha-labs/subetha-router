/**
 * 本物の接続の部品 (b)・(c)（タスク P-T14b の b3）: facilitator の本物の chain の読み取りと SDK の verify（`tools/evm-facilitator-mainnet-chain-io.ts`）、
 * Router の証拠の読み取りを https の transport につなぐ所（`src/adapters/chain/evm-evidence-https.ts`）。
 * 相手は、確かめる合成の chain（`mainnet-shape-chain-server.ts`）の前に立てた loopback の https の口（`mainnet-shape-https-front.ts`）で、
 * transport は本物の部品 (a)（`src/adapters/chain/https-json-rpc.ts`）。本物の host・本物の鍵・資金は無い（鍵は試験の中で作る）。
 * 2 つの核の枠（Base mainnet 8453 と、Base Sepolia の形 84532）の両方で同じ試験を通す。
 */
import { randomBytes } from "node:crypto";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { inspect } from "node:util";
import { resetAssetContractCache } from "@x402/evm";
import { encodeAbiParameters, encodeErrorResult, encodeFunctionData, toFunctionSelector, getAddress, parseAbi, parseSignature, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "vitest";

import { httpsEvidenceRpcTransport } from "../../src/adapters/chain/evm-evidence-https.js";
import { EvidenceResponseTooLargeError, EvidenceTransportError, EvmEvidenceReader } from "../../src/adapters/chain/evm-evidence-reader.js";
import { createHttpsJsonRpcTransport, HttpsJsonRpcError, RPC_CONNECTION_REUSE, type HttpsJsonRpcTransport } from "../../src/adapters/chain/https-json-rpc.js";
import type { MainnetShapeConstants } from "../../src/deployment-constants.js";
import type { RouterCapabilities } from "../../src/main.js";
import type { HaltReleaseEvidence } from "../../tools/halt-release.js";
import { createGuardedTransport } from "../../src/net/guarded-fetch.js";
import { strictReaderOf, isInconsistentAnswer, transferCalldataOf as coreTransferCalldataOf, type TransferAuthorizationCall } from "../../tools/evm-facilitator.js";
import type { MainnetFacilitatorEntryOptions } from "../../tools/evm-facilitator-mainnet.js";
import { CHAIN_IO_NETWORK_MISMATCH, MainnetChainIoError, mainnetChainIoOf, mainnetVerifyClientOf } from "../../tools/evm-facilitator-mainnet-chain-io.js";
import { TOPIC_AUTHORIZATION_USED } from "../fixtures/chain-rpc.js";
import { dialTo, publicLookup } from "../fixtures/dynamic/dial.js";
import { liveEvidenceOf } from "../fixtures/live-evidence.js";
import { startShapeChainServer, SYNTHETIC_GAS_PRICE, SYNTHETIC_GAS_USED, SYNTHETIC_L1_FEE, SYNTHETIC_TX_COST, type ShapeChainServer } from "../fixtures/mainnet-shape-chain-server.js";
import { baseMainnetShapeConstantsOf, baseSepoliaShapeConstantsOf } from "../fixtures/mainnet-shape-host.js";
import { startHttpsFront, type HttpsFront } from "../fixtures/mainnet-shape-https-front.js";
import { generateTestTls, type TlsMaterial } from "../fixtures/tls/generate.js";

const HOST = "rpc.provider.test";
const SECRET_PATH = "SECRET-PATH-KEY-5b7e2d";
const RPC_URL = `https://${HOST}/v2/${SECRET_PATH}`;
const PAY_TO = "0x1111111111111111111111111111111111111111";
const AMOUNT = "100000";
const FACILITATOR = "0x2222222222222222222222222222222222222222";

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
const EIP3009_ABI = parseAbi(["function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)"]);

const SHAPES: [string, MainnetShapeConstants][] = [
  ["Base mainnet の枠（8453）", baseMainnetShapeConstantsOf(18402).mainnetShape!],
  ["Base Sepolia の形の枠（84532）", baseSepoliaShapeConstantsOf(18402).mainnetShape!],
];

let TLS: TlsMaterial;
beforeAll(() => {
  TLS = generateTestTls();
});
afterAll(() => {
  TLS.cleanup();
});

interface World {
  readonly shape: MainnetShapeConstants;
  readonly chain: ShapeChainServer;
  /** 送信の口の前の https。 */
  readonly front: HttpsFront;
  /** 証拠の口の前の https。 */
  readonly evidenceFront: HttpsFront;
  readonly transport: HttpsJsonRpcTransport;
  readonly evidenceTransport: HttpsJsonRpcTransport;
  close(): Promise<void>;
}

function transportTo(port: number, o: { readonly deadlineMs?: number; readonly maxResponseBytes?: number } = {}): HttpsJsonRpcTransport {
  return createHttpsJsonRpcTransport({
    url: RPC_URL,
    guarded: createGuardedTransport({ allowLoopback: false, report: () => {}, dns: { timeoutMs: 2_000, maxInFlight: 16 }, lookup: publicLookup(), interfaces: () => [], tls: { ca: [TLS.ca] }, dialForTest: dialTo({ [HOST]: port }) }),
    context: { operation: "test_chain_io" },
    deadlineMs: o.deadlineMs ?? 5_000,
    maxResponseBytes: o.maxResponseBytes ?? 1024 * 1024,
  });
}

async function startWorld(shape: MainnetShapeConstants): Promise<World> {
  const chain = await startShapeChainServer({ chainId: shape.chainId, usdc: shape.usdc.asset, implementation: shape.usdc.expectedImplementation, domainName: shape.usdc.domain.name });
  const token = { chainId: shape.chainId, address: shape.usdc.asset, name: shape.usdc.domain.name, version: shape.usdc.domain.version };
  const front = await startHttpsFront({ tls: TLS.provider, upstreamUrl: chain.sendUrl, chain: chain.chain, token });
  const evidenceFront = await startHttpsFront({ tls: TLS.provider, upstreamUrl: chain.url, chain: chain.chain, token });
  return {
    shape,
    chain,
    front,
    evidenceFront,
    transport: transportTo(front.port),
    evidenceTransport: transportTo(evidenceFront.port),
    close: async () => {
      await front.close();
      await evidenceFront.close();
      await chain.close();
    },
  };
}

interface Signed {
  readonly payer: PrivateKeyAccount;
  readonly authorization: { from: Hex; to: Hex; value: string; validAfter: string; validBefore: string; nonce: Hex };
  readonly signature: Hex;
  readonly paymentPayload: Record<string, unknown>;
  readonly paymentRequirements: Record<string, unknown>;
}

interface SignOptions {
  /** 署名の domain だけを変える（別の chain・別の contract に向けた署名）。 */
  readonly signChainId?: number;
  readonly signContract?: string;
  /** authorization の値（offer と違う額）。 */
  readonly value?: string;
  readonly validAfter?: number;
  readonly validBefore?: number;
  readonly to?: string;
  /** offer の側を変える。 */
  readonly offer?: Record<string, unknown>;
  readonly extra?: Record<string, unknown>;
  readonly payer?: PrivateKeyAccount;
  readonly nonce?: Hex;
}

/** 署名を返す形の入口の印（`extra.entry = "handover"`）のある offer と、それに向けた EIP-3009 の authorization。 */
async function signed(shape: MainnetShapeConstants, o: SignOptions = {}): Promise<Signed> {
  const payer = o.payer ?? privateKeyToAccount(generatePrivateKey());
  const now = Math.floor(Date.now() / 1000);
  const requirements = {
    scheme: "exact",
    network: shape.network,
    asset: shape.usdc.asset,
    amount: AMOUNT,
    payTo: PAY_TO,
    maxTimeoutSeconds: 120,
    extra: { name: shape.usdc.domain.name, version: shape.usdc.domain.version, entry: "handover", ...o.extra },
    ...o.offer,
  };
  const authorization = {
    from: payer.address,
    to: getAddress(o.to ?? PAY_TO),
    value: o.value ?? AMOUNT,
    validAfter: String(o.validAfter ?? 0),
    validBefore: String(o.validBefore ?? now + 120),
    nonce: o.nonce ?? (`0x${randomBytes(32).toString("hex")}` as Hex),
  };
  const signature = await payer.signTypedData({
    domain: { name: shape.usdc.domain.name, version: shape.usdc.domain.version, chainId: o.signChainId ?? shape.chainId, verifyingContract: getAddress(o.signContract ?? shape.usdc.asset) },
    types: AUTH_TYPES,
    primaryType: "TransferWithAuthorization",
    message: { from: authorization.from, to: authorization.to, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore), nonce: authorization.nonce },
  });
  return { payer, authorization, signature, paymentPayload: { x402Version: 2, accepted: requirements, payload: { authorization, signature } }, paymentRequirements: requirements };
}

/** authorization を載せる取引を、試験の署名者で署名して、transport (a) で 1 回だけ送る（合成の chain が確かめて載せる）。 */
async function broadcast(w: World, s: Signed, sender: PrivateKeyAccount, txNonce: number): Promise<{ readonly hash: string; readonly answer: { result?: string; error?: unknown } }> {
  const sig = parseSignature(s.signature);
  const a = s.authorization;
  const data = encodeFunctionData({ abi: EIP3009_ABI, functionName: "transferWithAuthorization", args: [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, Number(sig.v ?? BigInt(sig.yParity + 27)), sig.r, sig.s] });
  const raw = await sender.signTransaction({ type: "eip1559", chainId: w.shape.chainId, nonce: txNonce, to: w.shape.usdc.asset as Hex, data, gas: 120_000n, maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1_000_000n, value: 0n });
  const answer = JSON.parse(await w.transport.send(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] }), new AbortController().signal)) as { result?: string; error?: unknown };
  return { hash: String(answer.result), answer };
}

/** 核が gas の見積もりに渡す形（署名した authorization と、その資産）。 */
function transferCallOf(shape: MainnetShapeConstants, s: Signed): TransferAuthorizationCall {
  const a = s.authorization;
  return { asset: shape.usdc.asset as Hex, from: a.from, to: a.to, value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce, signature: s.signature };
}

const SELECTOR_TRANSFER_VRS = toFunctionSelector("transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)");
const SELECTOR_TRANSFER_BYTES = toFunctionSelector("transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)");
const SELECTOR_IS_VALID_SIGNATURE = toFunctionSelector("isValidSignature(bytes32,bytes)");
const SELECTOR_TRY_AGGREGATE = toFunctionSelector("tryAggregate(bool,(address,bytes)[])");

/** すり替えない、の印。 */
const KEEP = Symbol("keep");

function expectNoLeak(error: unknown): void {
  const e = error as Error & { cause?: unknown };
  for (const view of [e.message, String(e), e.stack ?? "", JSON.stringify(e), inspect(e, { depth: 10, showHidden: true })]) {
    for (const needle of [SECRET_PATH, HOST, "FRONT-BODY-MARKER", "/v2/"]) expect(view, needle).not.toContain(needle);
  }
  expect(e.cause).toBeUndefined();
}

describe.each(SHAPES)("本物の chain の読み取りと SDK の verify: %s", (_label, shape) => {
  let w: World;
  let io: ReturnType<ReturnType<typeof mainnetChainIoOf>>;
  beforeAll(async () => {
    w = await startWorld(shape);
    io = mainnetChainIoOf({ maxLogRange: 2_000n })({ network: shape.network, transport: w.transport, signer: FACILITATOR });
  });
  afterAll(async () => {
    await w.close();
  });
  beforeEach(() => {
    // SDK は「資産が contract であること」の確かめを 15 分おぼえる。試験ごとに消す（読み取りの数を決まったものにする）。
    resetAssetContractCache();
    w.front.mode = "ok";
    w.front.methods.length = 0;
    w.front.revertData = undefined;
    w.front.tokenBalanceOf = () => 1_000_000_000_000n;
  });

  test("入口の `chainIoOf` の型のまま渡せる。返る値は読み取り・verify・log の幅だけ", () => {
    const chainIoOf: MainnetFacilitatorEntryOptions["chainIoOf"] = mainnetChainIoOf({ maxLogRange: 500n });
    const reads = chainIoOf({ network: shape.network, transport: w.transport, signer: FACILITATOR });
    expect(Object.keys(reads).sort()).toEqual(["maxLogRange", "reader", "verify"]);
    expect(reads.maxLogRange).toBe(500n);
    expect(Object.isFrozen(reads)).toBe(true);
  });

  describe("SDK の verify（`ExactEvmScheme`）", () => {
    test("印のある offer（`extra.entry = \"handover\"`）への正しい署名を受ける", async () => {
      const s = await signed(shape);
      expect((s.paymentRequirements["extra"] as Record<string, unknown>)["entry"]).toBe("handover");
      const before = w.front.requests();
      const result = await io.verify(s.paymentPayload, s.paymentRequirements);
      expect(result).toEqual({ isValid: true, payer: s.payer.address });
      // SDK の読み取りは 4 回（資産の code、支払う人の code が 2 回、simulate）。同じ読み取りの繰り返し（再送）は無い。
      expect(w.front.methods).toEqual(["eth_getCode", "eth_getCode", "eth_getCode", "eth_call"]);
      expect(w.front.requests() - before).toBe(4);
      expect(w.front.paths.every((p) => p === `/v2/${SECRET_PATH}`)).toBe(true);
    });

    test("対照: 印の無い offer（`extra` は名前と版だけ）も受ける。印は verify の結果を変えない", async () => {
      const s = await signed(shape);
      const plain = { ...s.paymentRequirements, extra: { name: shape.usdc.domain.name, version: shape.usdc.domain.version } };
      expect(await io.verify({ ...s.paymentPayload, accepted: plain }, plain)).toEqual({ isValid: true, payer: s.payer.address });
    });

    test("違う chain に向けた署名を断る", async () => {
      const s = await signed(shape, { signChainId: shape.chainId === 8453 ? 84532 : 8453 });
      expect(await io.verify(s.paymentPayload, s.paymentRequirements)).toEqual({ isValid: false, invalidReason: "invalid_exact_evm_signature", payer: s.payer.address });
      expect(w.front.methods).not.toContain("eth_call");
    });

    test("違う chain の offer（この読み取りの network でない）は、SDK に渡す前に断る（読み取り 0 回）", async () => {
      const otherNetwork = shape.chainId === 8453 ? "eip155:84532" : "eip155:8453";
      const s = await signed(shape, { offer: { network: otherNetwork }, signChainId: shape.chainId === 8453 ? 84532 : 8453 });
      const before = w.front.requests();
      expect(await io.verify(s.paymentPayload, s.paymentRequirements)).toEqual({ isValid: false, invalidReason: CHAIN_IO_NETWORK_MISMATCH });
      // 要求と payload の network が食い違う形も同じ。
      const own = await signed(shape);
      expect(await io.verify({ ...own.paymentPayload, accepted: { ...own.paymentRequirements, network: otherNetwork } }, own.paymentRequirements)).toEqual({ isValid: false, invalidReason: CHAIN_IO_NETWORK_MISMATCH });
      expect(w.front.requests()).toBe(before);
    });

    test("違う contract に向けた署名を断る", async () => {
      const s = await signed(shape, { signContract: "0x3333333333333333333333333333333333333333" });
      expect(await io.verify(s.paymentPayload, s.paymentRequirements)).toEqual({ isValid: false, invalidReason: "invalid_exact_evm_signature", payer: s.payer.address });
    });

    test("違う contract の offer（code の無いアドレス。署名はそこに向けて正しい）を断る", async () => {
      const other = "0x3333333333333333333333333333333333333333";
      const s = await signed(shape, { offer: { asset: other }, signContract: other });
      expect(await io.verify(s.paymentPayload, s.paymentRequirements)).toEqual({ isValid: false, invalidReason: "asset_not_deployed_contract", payer: s.payer.address });
    });

    test("違う額（authorization の値が offer の額と違う）を断る", async () => {
      for (const value of ["99999", "100001", "0"]) {
        const s = await signed(shape, { value });
        expect(await io.verify(s.paymentPayload, s.paymentRequirements)).toEqual({ isValid: false, invalidReason: "invalid_exact_evm_payload_authorization_value_mismatch", payer: s.payer.address });
      }
    });

    test("offer の額だけを変えた要求（署名は元の額）を断る", async () => {
      const s = await signed(shape);
      const raised = { ...s.paymentRequirements, amount: "100001" };
      expect((await io.verify({ ...s.paymentPayload, accepted: raised }, raised)).isValid).toBe(false);
    });

    test("違う受取先を断る", async () => {
      const s = await signed(shape, { to: "0x4444444444444444444444444444444444444444" });
      expect(await io.verify(s.paymentPayload, s.paymentRequirements)).toEqual({ isValid: false, invalidReason: "invalid_exact_evm_recipient_mismatch", payer: s.payer.address });
    });

    test("期限の切れた authorization を断る（`validBefore` が過去、今から 6 秒以内も）", async () => {
      const now = Math.floor(Date.now() / 1000);
      for (const validBefore of [now - 60, now - 1, now + 2]) {
        const s = await signed(shape, { validBefore });
        expect(await io.verify(s.paymentPayload, s.paymentRequirements)).toEqual({ isValid: false, invalidReason: "invalid_exact_evm_payload_authorization_valid_before", payer: s.payer.address });
      }
    });

    test("まだ有効でない authorization を断る（`validAfter` が先）", async () => {
      const now = Math.floor(Date.now() / 1000);
      for (const validAfter of [now + 5, now + 600]) {
        const s = await signed(shape, { validAfter, validBefore: now + 900 });
        expect(await io.verify(s.paymentPayload, s.paymentRequirements)).toEqual({ isValid: false, invalidReason: "invalid_exact_evm_payload_authorization_valid_after", payer: s.payer.address });
      }
    });

    test("使った nonce の authorization を断る（1 回目は受け、chain に載せた後の 2 回目は断る）。送信は transport で 1 回だけ届く", async () => {
      const sender = privateKeyToAccount(generatePrivateKey());
      w.chain.fund(sender.address, 10n ** 18n);
      const s = await signed(shape);
      expect(await io.verify(s.paymentPayload, s.paymentRequirements)).toEqual({ isValid: true, payer: s.payer.address });
      expect(await io.reader.authorizationState(shape.usdc.asset as Hex, s.payer.address, s.authorization.nonce)).toBe(false);
      const broadcastsBefore = w.chain.broadcasts();
      const requestsBefore = w.front.requests();
      const sent = await broadcast(w, s, sender, 0);
      expect(sent.answer.error).toBeUndefined();
      expect(w.chain.broadcasts() - broadcastsBefore).toBe(1);
      expect(w.front.requests() - requestsBefore).toBe(1);
      expect(w.chain.includedByNonce.get(s.authorization.nonce.toLowerCase())).toBe(sent.hash);
      // 載った後: SDK の verify は simulate の失敗から「nonce は使用済み」と断る。
      w.front.methods.length = 0;
      expect(await io.verify(s.paymentPayload, s.paymentRequirements)).toEqual({ isValid: false, invalidReason: "invalid_exact_evm_nonce_already_used", payer: s.payer.address });
      expect(w.front.methods.filter((m) => m === "eth_call")).toHaveLength(2);
      expect(await io.reader.authorizationState(shape.usdc.asset as Hex, s.payer.address, s.authorization.nonce)).toBe(true);
      // 同じ支払う人の別の nonce は受ける（断ったのは nonce のため）。
      const next = await signed(shape, { payer: s.payer });
      expect((await io.verify(next.paymentPayload, next.paymentRequirements)).isValid).toBe(true);

      // 読み取り: 載った取引の receipt・log・残高（同じ world で確かめる）。
      const receipt = await io.reader.receipt(sent.hash as Hex);
      expect(receipt).toMatchObject({ status: "success", gasUsed: SYNTHETIC_GAS_USED, effectiveGasPrice: SYNTHETIC_GAS_PRICE, l1FeeWei: SYNTHETIC_L1_FEE });
      expect(receipt!.logs.map((l) => l.topics[0])).toContain(TOPIC_AUTHORIZATION_USED);
      const head = await io.reader.blockNumber();
      const logs = await io.reader.authorizationUsedLogs(shape.usdc.asset as Hex, s.payer.address, s.authorization.nonce, head - 100n, head);
      expect(logs).toEqual([{ transactionHash: sent.hash, blockNumber: receipt!.blockNumber }]);
      expect(await io.reader.authorizationUsedLogs(shape.usdc.asset as Hex, s.payer.address, next.authorization.nonce, head - 100n, head)).toEqual([]);
      expect(await io.reader.nativeBalance!(sender.address)).toBe(10n ** 18n - SYNTHETIC_TX_COST);
    });

    test("残高の足りない支払う人を断る", async () => {
      w.front.tokenBalanceOf = () => 99_999n;
      const s = await signed(shape);
      expect(await io.verify(s.paymentPayload, s.paymentRequirements)).toEqual({ isValid: false, invalidReason: "invalid_exact_evm_insufficient_balance", payer: s.payer.address });
    });

    test("別の鍵の署名（`from` は別の人）を断る", async () => {
      const s = await signed(shape);
      const other = privateKeyToAccount(generatePrivateKey());
      const forged = { ...s.paymentPayload, payload: { authorization: { ...s.authorization, from: other.address }, signature: s.signature } };
      expect(await io.verify(forged, s.paymentRequirements)).toEqual({ isValid: false, invalidReason: "invalid_exact_evm_signature", payer: other.address });
    });

    test("verify の結果は 3 つの欄だけ（SDK・viem の文を外に出さない）", async () => {
      const sender = privateKeyToAccount(generatePrivateKey());
      w.chain.fund(sender.address, 10n ** 18n);
      const s = await signed(shape);
      await broadcast(w, s, sender, 0);
      const result = await io.verify(s.paymentPayload, s.paymentRequirements);
      expect(Object.keys(result).sort()).toEqual(["invalidReason", "isValid", "payer"]);
      expect(JSON.stringify(result)).not.toContain(SECRET_PATH);
    });

    test("読み取りが落ちる間の verify は、決まった失敗で終わる（URL・答えの本文を持たない）。同じ読み取りを繰り返さない", async () => {
      for (const mode of ["status_500", "drop"] as const) {
        resetAssetContractCache();
        w.front.mode = mode;
        w.front.methods.length = 0;
        const s = await signed(shape);
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        try {
          // 届かない読み取りを、SDK は「code なし」「simulate の失敗」と読んで「無効」と答え得る。部品は「verify が読めない」にする。
          const outcome = await io.verify(s.paymentPayload, s.paymentRequirements).then(() => undefined, (error: unknown) => error);
          expect(outcome).toBeInstanceOf(MainnetChainIoError);
          expect((outcome as MainnetChainIoError).code).toBe("verify_unavailable");
          expectNoLeak(outcome);
          // SDK が待たずに捨てる読み取り（資産の code の確かめ）が、誰も受けない reject を残さない。
          await new Promise((resolve) => setTimeout(resolve, 300));
          expect(unhandled).toEqual([]);
        } finally {
          process.off("unhandledRejection", onUnhandled);
        }
        // 読み取りは多くても 4 回（成功の時と同じ並び）。再送があれば増える。
        expect(w.front.methods.length).toBeGreaterThan(0);
        expect(w.front.methods.length).toBeLessThanOrEqual(4);
        expect(w.front.methods.filter((m) => m === "eth_call").length).toBeLessThanOrEqual(1);
      }
    });

    test("simulate の読み取りだけが届かない時も「verify が読めない」（SDK の「simulate の失敗 = 無効」に丸めない）。revert は「無効」のまま", async () => {
      const flaky = mainnetChainIoOf({ maxLogRange: 2_000n })({
        network: shape.network,
        transport: { send: (body, signal) => (body.includes('"eth_call"') ? Promise.reject(new Error(`unreachable ${RPC_URL}`)) : w.transport.send(body, signal)) },
        signer: FACILITATOR,
      });
      const s = await signed(shape);
      const outcome = await flaky.verify(s.paymentPayload, s.paymentRequirements).then(() => undefined, (error: unknown) => error);
      expect(outcome).toMatchObject({ code: "verify_unavailable" });
      expectNoLeak(outcome);
      // 対照: 同じ authorization は、届く読み取りでは有効。
      expect((await io.verify(s.paymentPayload, s.paymentRequirements)).isValid).toBe(true);
    });

    /** 本物の口の答えのうち、決めた方法の `result` だけをすり替える transport（形の違う答えを返す node の代わり）。 */
    const rewriting = (method: string, resultOf: (request: { params: unknown[] }) => unknown | typeof KEEP): HttpsJsonRpcTransport => ({
      send: async (body, signal) => {
        const text = await w.transport.send(body, signal);
        const request = JSON.parse(body) as { method: string; params: unknown[] };
        if (request.method !== method) return text;
        const result = resultOf(request);
        return result === KEEP ? text : JSON.stringify({ ...(JSON.parse(text) as Record<string, unknown>), result });
      },
    });
    const ioOver = (transport: HttpsJsonRpcTransport): typeof io => mainnetChainIoOf({ maxLogRange: 2_000n })({ network: shape.network, transport, signer: FACILITATOR });
    const failureOf = (work: Promise<unknown>): Promise<unknown> => work.then((value) => ({ resolved: value }), (error: unknown) => error);

    test.each([[null], [false], [true], [0], [""], ["0xzz"], ["0x1"], ["ok"], [{}], [[]]])("simulate（`eth_call`）の形の違う答え %j は「verify が読めない」。有効にしない", async (result) => {
      const s = await signed(shape);
      const outcome = await failureOf(ioOver(rewriting("eth_call", () => result)).verify(s.paymentPayload, s.paymentRequirements));
      expect(outcome).toBeInstanceOf(MainnetChainIoError);
      expect(outcome).toMatchObject({ code: "verify_unavailable" });
      // 対照: 同じ authorization は、形の正しい答えでは有効（すり替えの無い口）。
      expect((await io.verify(s.paymentPayload, s.paymentRequirements)).isValid).toBe(true);
    });

    test.each([[null], [true], [false], [1], ["0xzz"], ["0x1"], ["code"], [{}], [[]]])("`eth_getCode` の形の違う答え %j は「verify が読めない」。資産の code の覚え（SDK の 15 分）にも入らない", async (result) => {
      const s = await signed(shape);
      const outcome = await failureOf(ioOver(rewriting("eth_getCode", () => result)).verify(s.paymentPayload, s.paymentRequirements));
      expect(outcome).toBeInstanceOf(MainnetChainIoError);
      expect(outcome).toMatchObject({ code: "verify_unavailable" });
      // 覚えに入っていれば、次の verify は資産の code を読まずに通る。入っていないので、code の無い答えで断られる。
      const next = await ioOver(rewriting("eth_getCode", () => "0x")).verify(s.paymentPayload, s.paymentRequirements);
      expect(next.isValid).toBe(false);
      expect(next.invalidReason).toMatch(/asset/);
    });

    test("資産の code の読み取りだけが遅れて落ちる時: SDK が先に「無効」と答えても、残りの読み取りを待って「verify が読めない」にする（受けられない reject も無い）", async () => {
      const asset = shape.usdc.asset.toLowerCase();
      const delayed: HttpsJsonRpcTransport = {
        send: async (body, signal) => {
          const request = JSON.parse(body) as { method: string; params: unknown[] };
          if (request.method === "eth_getCode" && String(request.params[0]).toLowerCase() === asset) {
            await new Promise((resolve) => setTimeout(resolve, 300));
            throw new Error(`unreachable ${RPC_URL}`);
          }
          return w.transport.send(body, signal);
        },
      };
      // 署名が違う chain 向け: SDK は資産の code を待たずに「署名が無効」と答える。
      const s = await signed(shape, { signChainId: 1 });
      expect(await io.verify(s.paymentPayload, s.paymentRequirements)).toMatchObject({ isValid: false });
      resetAssetContractCache();
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        const started = Date.now();
        const outcome = await failureOf(ioOver(delayed).verify(s.paymentPayload, s.paymentRequirements));
        expect(outcome).toBeInstanceOf(MainnetChainIoError);
        expect(outcome).toMatchObject({ code: "verify_unavailable" });
        expectNoLeak(outcome);
        expect(Date.now() - started).toBeGreaterThanOrEqual(250);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });

    test("資産の code の読み取りが遅れて JSON-RPC の error で答える時も同じ（順番に関わらず「verify が読めない」）", async () => {
      const asset = shape.usdc.asset.toLowerCase();
      const delayed: HttpsJsonRpcTransport = {
        send: async (body, signal) => {
          const request = JSON.parse(body) as { id: number; method: string; params: unknown[] };
          if (request.method === "eth_getCode" && String(request.params[0]).toLowerCase() === asset) {
            await new Promise((resolve) => setTimeout(resolve, 300));
            return JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32005, message: `limit exceeded ${RPC_URL}` } });
          }
          return w.transport.send(body, signal);
        },
      };
      const s = await signed(shape, { signChainId: 1 });
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
      process.on("unhandledRejection", onUnhandled);
      try {
        for (let round = 0; round < 3; round += 1) {
          resetAssetContractCache();
          const outcome = await failureOf(ioOver(delayed).verify(s.paymentPayload, s.paymentRequirements));
          expect(outcome).toBeInstanceOf(MainnetChainIoError);
          expect(outcome).toMatchObject({ code: "verify_unavailable" });
          expectNoLeak(outcome);
        }
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    });

    test("simulate の revert が外の URL を名指しても（CCIP の読み取り）、外へは 1 回も出ない", async () => {
      let hits = 0;
      const outside = http.createServer((_q, r) => {
        hits += 1;
        r.end("{}");
      });
      await new Promise<void>((resolve) => outside.listen(0, "127.0.0.1", resolve));
      try {
        const port = (outside.address() as { port: number }).port;
        const lookupAbi = parseAbi(["error OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callbackFunction, bytes extraData)"]);
        w.front.revertData = encodeErrorResult({ abi: lookupAbi, errorName: "OffchainLookup", args: [getAddress(shape.usdc.asset), [`http://127.0.0.1:${String(port)}/{sender}/{data}.json`], "0x1234", "0x12345678", "0x"] });
        w.front.tokenBalanceOf = () => 0n;
        const s = await signed(shape);
        expect((await io.verify(s.paymentPayload, s.paymentRequirements)).isValid).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(hits).toBe(0);
      } finally {
        outside.closeAllConnections();
        await new Promise<void>((resolve) => outside.close(() => resolve()));
      }
    });
  });

  describe("chain の読み取り", () => {
    test("最新の block・block の時刻・authorization の状態・残高は、合成の chain の値と同じ（読み取り 1 つに要求 1 回）", async () => {
      const count = async <T>(work: () => Promise<T>): Promise<{ value: T; requests: number }> => {
        const before = w.front.requests();
        const value = await work();
        return { value, requests: w.front.requests() - before };
      };
      const head = await count(() => io.reader.blockNumber());
      expect(head.requests).toBe(1);
      expect(head.value).toBeGreaterThanOrEqual(30n);
      expect(head.value).toBeLessThanOrEqual(w.chain.chain.head().number);
      const at = w.chain.chain.at(head.value)!;
      const stamp = await count(() => io.reader.blockTimestamp(head.value));
      expect(stamp).toEqual({ value: Number(at.timestamp), requests: 1 });
      const state = await count(() => io.reader.authorizationState(shape.usdc.asset as Hex, PAY_TO, `0x${"ab".repeat(32)}`));
      expect(state).toEqual({ value: false, requests: 1 });
      const account = privateKeyToAccount(generatePrivateKey());
      w.chain.fund(account.address, 123_456_789n);
      expect(await count(() => io.reader.nativeBalance!(account.address))).toEqual({ value: 123_456_789n, requests: 1 });
      expect(await count(() => io.reader.receipt(`0x${"cd".repeat(32)}`))).toEqual({ value: undefined, requests: 1 });
    });

    test("手数料の見積もり: 優先分は node の答え、`maxFeePerGas` は基本料 × 1.2 + 優先分（要求はちょうど 2 回）", async () => {
      w.front.baseFeePerGas = 5_000_000n;
      w.front.priorityFeePerGas = 1_000_000n;
      const before = w.front.requests();
      // 基本料そのもの（余裕を掛ける前）も返す（P-T13b の 2d）。
      expect(await io.reader.feesPerGas()).toEqual({ maxFeePerGas: 7_000_000n, maxPriorityFeePerGas: 1_000_000n, baseFeePerGas: 5_000_000n });
      expect(w.front.requests() - before).toBe(2);
      expect(w.front.methods.slice(-2)).toEqual(["eth_getBlockByNumber", "eth_maxPriorityFeePerGas"]);
      w.front.baseFeePerGas = 17_000_000n;
      w.front.priorityFeePerGas = 3n;
      expect(await io.reader.feesPerGas()).toEqual({ maxFeePerGas: 20_400_003n, maxPriorityFeePerGas: 3n, baseFeePerGas: 17_000_000n });
      w.front.baseFeePerGas = 5_000_000n;
      w.front.priorityFeePerGas = 1_000_000n;
    });

    test("核の厳しい読み口（`strictReaderOf`）を通る。無い block の時刻は「読めない」（食い違いにしない）", async () => {
      const strict = strictReaderOf(io.reader);
      const head = await strict.blockNumber();
      expect(typeof head).toBe("bigint");
      expect(typeof (await strict.blockTimestamp(head))).toBe("number");
      expect(await strict.authorizationState(shape.usdc.asset as Hex, PAY_TO, `0x${"ab".repeat(32)}`)).toBe(false);
      expect(await strict.authorizationUsedLogs(shape.usdc.asset as Hex, PAY_TO, `0x${"ab".repeat(32)}`, head - 10n, head)).toEqual([]);
      const missing = await strict.blockTimestamp(head + 1_000_000n).then(() => undefined, (error: unknown) => error);
      expect(missing).toBeInstanceOf(Error);
      expect(isInconsistentAnswer(missing)).toBe(false);
    });

    test("作らない読み取り（receipt を待つ）は、要求を出さずに失敗する。署名の形が読めない gas の見積もりも、要求を出さない", async () => {
      const before = w.front.requests();
      await expect(io.reader.waitForReceipt(`0x${"cd".repeat(32)}`, 1_000)).rejects.toMatchObject({ code: "unsupported" });
      // P-T14b の b5 の直し: gas の見積もりは作る（核が settle のたびに呼ぶ）。calldata を作れない署名（r・s・v に分けられない）だけ、要求を出さずに断る。
      await expect(io.reader.estimateTransferGas({ asset: shape.usdc.asset as Hex, from: PAY_TO, to: PAY_TO, value: 1n, validAfter: 0n, validBefore: 1n, nonce: `0x${"00".repeat(32)}`, signature: "0x" })).rejects.toMatchObject({ code: "unsupported" });
      expect(w.front.requests()).toBe(before);
    });

    test("gas の見積もりは、https の口に `eth_estimateGas` を 1 回だけ出す（合成の chain はこの方法を持たないので、node の error = `rpc_error`。再送しない）", async () => {
      const s = await signed(shape);
      const before = w.front.requests();
      const error = await io.reader.estimateTransferGas(transferCallOf(shape, s)).then(() => undefined, (e: unknown) => e);
      expect(error).toBeInstanceOf(MainnetChainIoError);
      expect((error as MainnetChainIoError).code).toBe("rpc_error");
      expectNoLeak(error);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(w.front.requests() - before).toBe(1);
      expect(w.front.methods.at(-1)).toBe("eth_estimateGas");
    });

    test("gas の見積もりの期限は、ほかの読み取りと同じ（transport の 1 回の呼び出しの期限。答えない口では、同じ符号で同じ頃に終わる）", async () => {
      // 接続は受けるが答えない口。
      const sockets: net.Socket[] = [];
      const silent = net.createServer((socket) => void sockets.push(socket));
      await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", () => resolve()));
      try {
        const slow = mainnetChainIoOf({ maxLogRange: 500n })({ network: shape.network, transport: transportTo((silent.address() as AddressInfo).port, { deadlineMs: 400 }), signer: FACILITATOR });
        const s = await signed(shape);
        const timed = async (work: () => Promise<unknown>): Promise<{ code: unknown; ms: number }> => {
          const started = Date.now();
          const error = await work().then(() => undefined, (e: unknown) => e);
          expect(error).toBeInstanceOf(MainnetChainIoError);
          expectNoLeak(error);
          return { code: (error as MainnetChainIoError).code, ms: Date.now() - started };
        };
        const balance = await timed(() => slow.reader.nativeBalance!(PAY_TO));
        const estimate = await timed(() => slow.reader.estimateTransferGas(transferCallOf(shape, s)));
        expect([balance.code, estimate.code]).toEqual(["rpc_unavailable", "rpc_unavailable"]);
        for (const ms of [balance.ms, estimate.ms]) {
          expect(ms).toBeGreaterThanOrEqual(300);
          expect(ms).toBeLessThan(3_000);
        }
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => silent.close(() => resolve()));
      }
    });

    test.each(["status_500", "drop"] as const)("口が落ちる間（%s）: どの読み取りも要求 1 回で、決まった失敗（URL・答えの本文を持たない）", async (mode) => {
      const estimateSigned = await signed(shape);
      w.front.mode = mode;
      const reads: [string, () => Promise<unknown>][] = [
        ["authorizationState", () => io.reader.authorizationState(shape.usdc.asset as Hex, PAY_TO, `0x${"ab".repeat(32)}`)],
        ["blockNumber", () => io.reader.blockNumber()],
        ["blockTimestamp", () => io.reader.blockTimestamp(10n)],
        ["authorizationUsedLogs", () => io.reader.authorizationUsedLogs(shape.usdc.asset as Hex, PAY_TO, `0x${"ab".repeat(32)}`, 1n, 10n)],
        ["receipt", () => io.reader.receipt(`0x${"cd".repeat(32)}`)],
        ["feesPerGas", () => io.reader.feesPerGas()],
        ["nativeBalance", () => io.reader.nativeBalance!(PAY_TO)],
        ["estimateTransferGas", () => io.reader.estimateTransferGas(transferCallOf(shape, estimateSigned))],
      ];
      for (const [name, read] of reads) {
        const before = w.front.requests();
        const error = await read().then(() => undefined, (e: unknown) => e);
        expect(error, name).toBeInstanceOf(MainnetChainIoError);
        expect((error as MainnetChainIoError).code, name).toBe("rpc_unavailable");
        expectNoLeak(error);
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(w.front.requests() - before, name).toBe(1);
      }
    });

    test("viem の client は再送しない: 読み取りも、生の取引の送信も、失敗しても要求は 1 回", async () => {
      const client = mainnetVerifyClientOf(w.transport, shape.chainId);
      for (const mode of ["status_500", "drop"] as const) {
        w.front.mode = mode;
        const works: [string, () => Promise<unknown>][] = [
          ["getBlockNumber", () => client.getBlockNumber({ cacheTime: 0 })],
          ["getCode", () => client.getCode({ address: PAY_TO })],
          ["getBalance", () => client.getBalance({ address: PAY_TO })],
          ["sendRawTransaction", () => client.sendRawTransaction({ serializedTransaction: "0x02c0" })],
        ];
        for (const [name, work] of works) {
          const before = w.front.requests();
          const error = await work().then(() => undefined, (e: unknown) => e);
          expect(error, name).toBeInstanceOf(Error);
          for (const view of [String(error), inspect(error, { depth: 10 })]) expect(view, name).not.toContain(SECRET_PATH);
          await new Promise((resolve) => setTimeout(resolve, 200));
          expect(w.front.requests() - before, `${name} ${mode}`).toBe(1);
        }
      }
      // 対照: 口が戻れば、同じ client で読める（chain id は束のもの）。
      w.front.mode = "ok";
      expect(await client.getChainId()).toBe(shape.chainId);
    });

    test("送った後に答えが落ちた送信は「分からない」。合成の chain には 1 回だけ届き、載っている", async () => {
      const sender = privateKeyToAccount(generatePrivateKey());
      w.chain.fund(sender.address, 10n ** 18n);
      const s = await signed(shape);
      const before = w.chain.broadcasts();
      w.chain.sendMode = "mine_then_hang";
      try {
        const slow = transportTo(w.front.port, { deadlineMs: 600 });
        const sig = parseSignature(s.signature);
        const a = s.authorization;
        const data = encodeFunctionData({ abi: EIP3009_ABI, functionName: "transferWithAuthorization", args: [a.from, a.to, BigInt(a.value), BigInt(a.validAfter), BigInt(a.validBefore), a.nonce, Number(sig.v ?? BigInt(sig.yParity + 27)), sig.r, sig.s] });
        const raw = await sender.signTransaction({ type: "eip1559", chainId: shape.chainId, nonce: 0, to: shape.usdc.asset as Hex, data, gas: 120_000n, maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1_000_000n, value: 0n });
        const error = await slow.send(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "eth_sendRawTransaction", params: [raw] }), new AbortController().signal).then(() => undefined, (e: unknown) => e);
        expect(error).toBeInstanceOf(HttpsJsonRpcError);
        expect((error as HttpsJsonRpcError).delivery).toBe("maybe_delivered");
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(w.chain.broadcasts() - before).toBe(1);
        expect(w.chain.includedByNonce.has(a.nonce.toLowerCase())).toBe(true);
      } finally {
        w.chain.sendMode = "mine";
      }
    });
  });

  describe("Router の証拠の読み取りを https の transport につなぐ", () => {
    // 自分の合成の chain を使う（上の試験の送信は頭の時刻を先へ進める。証拠の読み手は頭の時刻と今の差を見る）。
    let w: World;
    beforeAll(async () => {
      w = await startWorld(shape);
    });
    afterAll(async () => {
      await w.close();
    });

    test("今の証拠の読み手（`EvmEvidenceReader`）が、https の transport の上で起動の検査を通す", async () => {
      const reader = new EvmEvidenceReader({
        config: {
          network: shape.network,
          confirmations: 20,
          pollMs: 500,
          budgetMs: 30_000,
          searchReserveMs: 8_000,
          rpcTimeoutMs: 5_000,
          blockSkewToleranceSeconds: 30,
          logWindowBlocks: 2_000,
          logChunkBlocks: 500,
          witnessLogWindowBlocks: 12_000,
          maxAncestryBlocks: 4,
          expectedImplementation: shape.usdc.expectedImplementation.toLowerCase(),
        },
        shape,
        transport: httpsEvidenceRpcTransport(w.evidenceTransport),
      });
      const before = w.evidenceFront.requests();
      const result = await reader.startupCheck(performance.now() + 20_000);
      expect(result.ok).toBe(true);
      expect(w.evidenceFront.requests() - before).toBeGreaterThan(4);
      expect(w.evidenceFront.methods).toContain("eth_chainId");
      expect(w.evidenceFront.methods).toContain("eth_getStorageAt");
    });

    // P-T13b の 9（形だけ）: 本番の source にあるのは型だけ（Router の能力 `mainnetEvidence` と、停止を解く道具の `HaltReleaseEvidence`）。その形が
    // 本物の接続の部品で満たせることを、試験の fixture の組み立て（`tests/fixtures/live-evidence.ts`）で確かめる。
    test("渡せる形（`liveEvidenceOf`）: https の transport（接続の使い回し）の上で起動の検査を通す。Router の能力と停止を解く道具の型にそのまま入る。URL は外に出ない", async () => {
      const guarded = createGuardedTransport({ allowLoopback: false, report: () => {}, dns: { timeoutMs: 2_000, maxInFlight: 16 }, lookup: publicLookup(), interfaces: () => [], tls: { ca: [TLS.ca] }, dialForTest: dialTo({ [HOST]: w.evidenceFront.port }), reuse: RPC_CONNECTION_REUSE });
      const live = liveEvidenceOf({
        config: { network: shape.network, confirmations: 20, pollMs: 500, budgetMs: 30_000, searchReserveMs: 8_000, rpcTimeoutMs: 5_000, blockSkewToleranceSeconds: 30, logWindowBlocks: 2_000, logChunkBlocks: 500, witnessLogWindowBlocks: 12_000, maxAncestryBlocks: 4, expectedImplementation: shape.usdc.expectedImplementation.toLowerCase() },
        shape,
        rpcUrl: RPC_URL,
        guarded,
      });
      try {
        // 型: Router の能力（`mainnetEvidence`）と、停止を解く道具の読み手（`HaltReleaseEvidence`）に、そのまま渡せる。
        const forRouter: NonNullable<RouterCapabilities["mainnetEvidence"]> = live;
        const forHaltRelease: HaltReleaseEvidence = live;
        expect(forRouter.reader).toBe(forHaltRelease.reader);
        expect(Object.isFrozen(live)).toBe(true);
        const before = w.evidenceFront.requests();
        expect((await live.reader.startupCheck(live.monotonicNow() + 20_000)).ok).toBe(true);
        expect(w.evidenceFront.requests() - before).toBeGreaterThan(4);
        expect(live.reader.identity).toMatchObject({ network: shape.network });
        for (const needle of [SECRET_PATH, HOST, "/v2/"]) expect(inspect(live, { depth: 6, showHidden: true }), needle).not.toContain(needle);
      } finally {
        await live.close();
        await live.close();
      }
    });

    test("渡せる形: https でない URL・userinfo のある URL・loopback を許す transport では作れない（接続は 0 回。例外に URL は出ない）。閉じる口は 1 度だけ", async () => {
      const guarded = createGuardedTransport({ allowLoopback: false, report: () => {}, dns: { timeoutMs: 2_000, maxInFlight: 16 }, lookup: publicLookup(), interfaces: () => [], tls: { ca: [TLS.ca] }, dialForTest: dialTo({ [HOST]: w.evidenceFront.port }) });
      const config = { network: shape.network, confirmations: 20, pollMs: 500, budgetMs: 30_000, searchReserveMs: 8_000, rpcTimeoutMs: 5_000, blockSkewToleranceSeconds: 30, logWindowBlocks: 2_000, logChunkBlocks: 500, witnessLogWindowBlocks: 12_000, maxAncestryBlocks: 4, expectedImplementation: shape.usdc.expectedImplementation.toLowerCase() };
      const before = w.evidenceFront.requests();
      const loopbackAllowed = createGuardedTransport({ allowLoopback: true, report: () => {}, dns: { timeoutMs: 2_000, maxInFlight: 16 } });
      for (const [rpcUrl, via] of [[`http://${HOST}/v2/${SECRET_PATH}`, guarded], [`https://user:pass@${HOST}/v2/${SECRET_PATH}`, guarded], ["not a url", guarded], [RPC_URL, loopbackAllowed]] as const) {
        let thrown: unknown;
        try {
          liveEvidenceOf({ config, shape, rpcUrl, guarded: via });
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(Error);
        for (const needle of [SECRET_PATH, HOST, "user:pass"]) expect(String(thrown)).not.toContain(needle);
      }
      expect(w.evidenceFront.requests()).toBe(before);
      // 閉じる口: transport の `close` は 1 度だけ呼ぶ。同期で投げても、同じ（拒む）promise になる（投げない。2 度目は呼ばない）。
      let closeCalls = 0;
      const throwing = Object.assign(Object.create(guarded) as typeof guarded, {
        close: () => {
          closeCalls += 1;
          throw new Error("close threw synchronously");
        },
      });
      const live = liveEvidenceOf({ config, shape, rpcUrl: RPC_URL, guarded: throwing as never });
      const first = live.close();
      const second = live.close();
      expect(second).toBe(first);
      await expect(first).rejects.toThrow("close threw synchronously");
      expect(closeCalls).toBe(1);
    });

    test("口が落ちていれば、読み手は今までどおり「答えが無い」と返す（投げない。URL を出さない）", async () => {
      w.evidenceFront.mode = "status_500";
      try {
        const reader = new EvmEvidenceReader({
          config: { network: shape.network, confirmations: 20, pollMs: 500, budgetMs: 30_000, searchReserveMs: 8_000, rpcTimeoutMs: 5_000, blockSkewToleranceSeconds: 30, logWindowBlocks: 2_000, logChunkBlocks: 500, witnessLogWindowBlocks: 12_000, maxAncestryBlocks: 4, expectedImplementation: shape.usdc.expectedImplementation.toLowerCase() },
          shape,
          transport: httpsEvidenceRpcTransport(w.evidenceTransport),
        });
        const before = w.evidenceFront.requests();
        const result = await reader.startupCheck(performance.now() + 20_000);
        expect(result).toEqual({ ok: false, refusal: "no_answer" });
        expect(w.evidenceFront.requests() - before).toBe(1);
        expect(JSON.stringify(result)).not.toContain(SECRET_PATH);
      } finally {
        w.evidenceFront.mode = "ok";
      }
    });
  });
});

describe("つなぐ所の失敗の写し方（証拠の読み手が知っている型だけにする）", () => {
  const failing = (error: unknown): HttpsJsonRpcTransport => ({ send: () => Promise.reject(error) });
  const signal = new AbortController().signal;

  test("大きすぎる答え → `EvidenceResponseTooLargeError`", async () => {
    await expect(httpsEvidenceRpcTransport(failing(new HttpsJsonRpcError("response_too_large", "maybe_delivered"))).send("{}", signal)).rejects.toBeInstanceOf(EvidenceResponseTooLargeError);
  });

  test("200 でない答え → `http_status`。ほかの失敗は全て `transport_failed`（元の値を持たない）", async () => {
    const status = await httpsEvidenceRpcTransport(failing(new HttpsJsonRpcError("http_status", "maybe_delivered"))).send("{}", signal).catch((e: unknown) => e);
    expect(status).toBeInstanceOf(EvidenceTransportError);
    expect((status as EvidenceTransportError).code).toBe("http_status");
    for (const error of [new HttpsJsonRpcError("outcome_unknown", "maybe_delivered"), new HttpsJsonRpcError("not_sent", "not_sent"), new HttpsJsonRpcError("deadline_exceeded", "maybe_delivered"), new HttpsJsonRpcError("malformed_response", "maybe_delivered"), new Error(`boom ${RPC_URL}`), "text"]) {
      const mapped = await httpsEvidenceRpcTransport(failing(error)).send("{}", signal).catch((e: unknown) => e);
      expect(mapped).toBeInstanceOf(EvidenceTransportError);
      expect((mapped as EvidenceTransportError).code).toBe("transport_failed");
      expect((mapped as Error & { cause?: unknown }).cause).toBeUndefined();
      expect(inspect(mapped, { depth: 10 })).not.toContain(SECRET_PATH);
    }
  });

  test("成功の答えはそのまま返し、本文と signal をそのまま渡す", async () => {
    const seen: unknown[] = [];
    const wrapped = httpsEvidenceRpcTransport({ send: async (body, s) => (seen.push(body, s), "answer") });
    expect(await wrapped.send("body", signal)).toBe("answer");
    expect(seen).toEqual(["body", signal]);
    expect(Object.keys(wrapped)).toEqual(["send"]);
  });
});

describe("作る時の値の検査", () => {
  const transport: HttpsJsonRpcTransport = { send: () => Promise.reject(new Error("unused")) };

  test.each([0n, -1n, 10_001n, 5 as unknown as bigint, undefined as unknown as bigint])("log の幅 %s は作らない", (maxLogRange) => {
    expect(() => mainnetChainIoOf({ maxLogRange })).toThrowError(expect.objectContaining({ code: "config_invalid" }));
  });

  test.each([
    ["network が CAIP-2 でない", { network: "base", signer: FACILITATOR }],
    ["network が EVM でない", { network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", signer: FACILITATOR }],
    ["署名者がアドレスでない", { network: "eip155:8453", signer: "0x1234" }],
  ])("%s → 作らない", (_label, input) => {
    expect(() => mainnetChainIoOf({ maxLogRange: 500n })({ ...input, transport })).toThrowError(expect.objectContaining({ code: "config_invalid" }));
  });

  test("形の違う答え: 核が確かめる読み取りは答えをそのまま核に渡し、核が「食い違い」と読む。ほかの読み取りは `malformed_answer`", async () => {
    const answers = new Map<string, unknown>();
    const scripted: HttpsJsonRpcTransport = {
      send: async (body) => {
        const request = JSON.parse(body) as { id: number; method: string };
        return JSON.stringify({ jsonrpc: "2.0", id: request.id, result: answers.get(request.method) });
      },
    };
    const io = mainnetChainIoOf({ maxLogRange: 500n })({ network: "eip155:8453", transport: scripted, signer: FACILITATOR });
    const strict = strictReaderOf(io.reader);
    const asset = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" as Hex;
    const inconsistent = async (work: () => Promise<unknown>): Promise<boolean> => isInconsistentAnswer(await work().then(() => undefined, (e: unknown) => e));
    // authorizationState: 0 でも 1 でもない語・短い値。
    for (const word of [`0x${"0".repeat(63)}2`, "0x01", "0x", 1, true]) {
      answers.set("eth_call", word);
      expect(await inconsistent(() => strict.authorizationState(asset, PAY_TO, `0x${"ab".repeat(32)}`)), String(word)).toBe(true);
    }
    // block: 番号の形が違う、block が object でない、頼んだ番号と違う、時刻の形が違う。
    for (const block of [{ number: "0x01", timestamp: "0x5" }, "0x10", { number: 16, timestamp: "0x5" }]) {
      answers.set("eth_getBlockByNumber", block);
      expect(await inconsistent(() => strict.blockNumber()), JSON.stringify(block)).toBe(true);
    }
    for (const block of [{ number: "0x11", timestamp: "0x5" }, { number: "0x10", timestamp: "5" }, { number: "0x10" }, "0x10"]) {
      answers.set("eth_getBlockByNumber", block);
      expect(await inconsistent(() => strict.blockTimestamp(16n)), JSON.stringify(block)).toBe(true);
    }
    answers.set("eth_getBlockByNumber", { number: "0x10", timestamp: "0x5" });
    expect(await strict.blockTimestamp(16n)).toBe(5);
    // log: 配列でない、別の contract の log、別の topic の log、取り消された log、取引の hash の形が違う。
    const topics = [TOPIC_AUTHORIZATION_USED, `0x${PAY_TO.slice(2).padStart(64, "0")}`, `0x${"ab".repeat(32)}`];
    const good = { address: asset, topics, transactionHash: `0x${"cd".repeat(32)}`, blockNumber: "0x5" };
    for (const logs of [{}, "0x", [{ ...good, address: PAY_TO }], [{ ...good, topics: [topics[0], topics[1], `0x${"ac".repeat(32)}`] }], [{ ...good, topics: topics.slice(0, 2) }], [{ ...good, removed: true }], [{ ...good, transactionHash: "0x12" }], [{ ...good, blockNumber: "5" }], [{ ...good, blockNumber: "0x64" }]]) {
      answers.set("eth_getLogs", logs);
      expect(await inconsistent(() => strict.authorizationUsedLogs(asset, PAY_TO, `0x${"ab".repeat(32)}`, 1n, 10n)), JSON.stringify(logs)).toBe(true);
    }
    answers.set("eth_getLogs", [good]);
    expect(await strict.authorizationUsedLogs(asset, PAY_TO, `0x${"ab".repeat(32)}`, 1n, 10n)).toEqual([{ transactionHash: good.transactionHash, blockNumber: 5n }]);
    // ほかの読み取り。
    const hash = `0x${"cd".repeat(32)}` as Hex;
    const receipt = { transactionHash: hash, status: "0x1", blockNumber: "0x5", gasUsed: "0x1", effectiveGasPrice: "0x1", logs: [] };
    for (const bad of [{ ...receipt, status: "0x2" }, { ...receipt, transactionHash: `0x${"ce".repeat(32)}` }, { ...receipt, logs: "none" }, { ...receipt, gasUsed: "1" }, { ...receipt, logs: [{ address: "0x12", topics: [], data: "0x" }] }, "0x"]) {
      answers.set("eth_getTransactionReceipt", bad);
      await expect(io.reader.receipt(hash), JSON.stringify(bad)).rejects.toMatchObject({ code: "malformed_answer" });
    }
    answers.set("eth_getTransactionReceipt", receipt);
    expect(await io.reader.receipt(hash)).toEqual({ status: "success", blockNumber: 5n, gasUsed: 1n, effectiveGasPrice: 1n, logs: [] });
    for (const balance of ["5", "0x05", null, 5]) {
      answers.set("eth_getBalance", balance);
      await expect(io.reader.nativeBalance!(PAY_TO)).rejects.toMatchObject({ code: "malformed_answer" });
    }
    answers.set("eth_getBlockByNumber", { number: "0x10", timestamp: "0x5" });
    answers.set("eth_maxPriorityFeePerGas", "0x1");
    await expect(io.reader.feesPerGas()).rejects.toMatchObject({ code: "malformed_answer" });
    answers.set("eth_getBlockByNumber", { number: "0x10", timestamp: "0x5", baseFeePerGas: "0xa" });
    answers.set("eth_maxPriorityFeePerGas", "1");
    await expect(io.reader.feesPerGas()).rejects.toMatchObject({ code: "malformed_answer" });
  });

  test("設定の固定: viem の client は、CCIP の読み取りが無効・再送 0 回（1 つずつ、設定の値で見る）", () => {
    const client = mainnetVerifyClientOf(transport, 8453);
    expect(client.ccipRead).toBe(false);
    expect(client.transport.retryCount).toBe(0);
    expect(client.batch).toBeUndefined();
    expect(client.chain?.id).toBe(8453);
  });

  test("viem の client に渡す前に、答えの形を確かめる: 形の違う答えは viem に届かず、決まった失敗。表に無い方法は要求を出さない", async () => {
    const answers = new Map<string, unknown>();
    const sent: string[] = [];
    const scripted: HttpsJsonRpcTransport = {
      send: async (body) => {
        const request = JSON.parse(body) as { id: number; method: string };
        sent.push(request.method);
        return JSON.stringify({ jsonrpc: "2.0", id: request.id, result: answers.get(request.method) });
      },
    };
    const client = mainnetVerifyClientOf(scripted, 8453);
    const malformed = async (work: () => Promise<unknown>, label: string): Promise<void> => {
      const error = await work().then((value) => ({ resolved: value }), (e: unknown) => e);
      expect(inspect(error, { depth: 10 }), label).toContain("mainnet chain io malformed_answer");
    };
    for (const bad of [null, true, false, 1, "0xzz", "0x1", {}]) {
      answers.set("eth_getCode", bad);
      await malformed(() => client.getCode({ address: PAY_TO }), `getCode ${JSON.stringify(bad)}`);
      answers.set("eth_call", bad);
      await malformed(() => client.call({ to: PAY_TO, data: SELECTOR_TRANSFER_VRS }), `call ${JSON.stringify(bad)}`);
    }
    for (const bad of [null, true, "5", "0x05", 5, "0x"]) {
      answers.set("eth_blockNumber", bad);
      await malformed(() => client.getBlockNumber({ cacheTime: 0 }), `blockNumber ${JSON.stringify(bad)}`);
      answers.set("eth_getBalance", bad);
      await malformed(() => client.getBalance({ address: PAY_TO }), `balance ${JSON.stringify(bad)}`);
      answers.set("eth_chainId", bad);
      await malformed(() => client.getChainId(), `chainId ${JSON.stringify(bad)}`);
    }
    for (const bad of [null, true, "0x", "0x12", `0x${"zz".repeat(32)}`]) {
      answers.set("eth_sendRawTransaction", bad);
      await malformed(() => client.sendRawTransaction({ serializedTransaction: "0x02c0" }), `send ${JSON.stringify(bad)}`);
    }
    // 対照: 形の正しい答えは読める。
    answers.set("eth_getCode", "0x6001");
    expect(await client.getCode({ address: PAY_TO })).toBe("0x6001");
    answers.set("eth_getCode", "0x");
    expect(await client.getCode({ address: PAY_TO })).toBeUndefined();
    answers.set("eth_blockNumber", "0x10");
    expect(await client.getBlockNumber({ cacheTime: 0 })).toBe(16n);
    answers.set("eth_sendRawTransaction", `0x${"ab".repeat(32)}`);
    expect(await client.sendRawTransaction({ serializedTransaction: "0x02c0" })).toBe(`0x${"ab".repeat(32)}`);
    // 表に無い方法（形を確かめられない）は、要求を出さずに失敗する。
    sent.length = 0;
    answers.set("eth_gasPrice", "0x1");
    const error = await client.getGasPrice().then(() => undefined, (e: unknown) => e);
    expect(inspect(error, { depth: 10 })).toContain("mainnet chain io unsupported");
    expect(sent).toEqual([]);
  });

  test("JSON-RPC の error・id の違う答え・batch の答えは、決まった失敗（node の文を持たない）", async () => {
    let answerOf: (id: number) => string = () => "";
    const scripted: HttpsJsonRpcTransport = { send: async (body) => answerOf((JSON.parse(body) as { id: number }).id) };
    const io = mainnetChainIoOf({ maxLogRange: 500n })({ network: "eip155:8453", transport: scripted, signer: FACILITATOR });
    answerOf = (id) => JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32005, message: `limit exceeded ${RPC_URL}` } });
    const rpcError = await io.reader.nativeBalance!(PAY_TO).catch((e: unknown) => e);
    expect(rpcError).toMatchObject({ code: "rpc_error", rpcCode: -32005 });
    expectNoLeak(rpcError);
    // 対照: 同じ形の正しい答えは読める。
    answerOf = (id) => JSON.stringify({ jsonrpc: "2.0", id, result: "0x1" });
    expect(await io.reader.nativeBalance!(PAY_TO)).toBe(1n);
    const bad: ((id: number) => string)[] = [
      (id) => JSON.stringify({ jsonrpc: "2.0", id: id + 1, result: "0x1" }),
      (id) => JSON.stringify([{ jsonrpc: "2.0", id, result: "0x1" }]),
      () => "not json",
      (id) => JSON.stringify({ jsonrpc: "2.0", id, result: "0x1", error: { code: 1 } }),
      (id) => JSON.stringify({ jsonrpc: "2.0", id }),
      (id) => JSON.stringify({ jsonrpc: "1.0", id, result: "0x1" }),
    ];
    for (const make of bad) {
      answerOf = make;
      await expect(io.reader.nativeBalance!(PAY_TO)).rejects.toMatchObject({ code: "rpc_unavailable" });
    }
  });
});

describe("gas の見積もり（`estimateTransferGas`。P-T14b の b5 で見つけた b3 の抜けの直し: mainnet の形の核は settle のたびに呼ぶ）", () => {
  const SHAPE = baseMainnetShapeConstantsOf(18402).mainnetShape!;
  const SIGNER = "0x2222222222222222222222222222222222222AbC";
  const sent: { id: number; method: string; params: unknown[]; aborted: boolean }[] = [];
  let answerOf: (id: number) => string | Promise<string> = () => "";
  const scripted: HttpsJsonRpcTransport = {
    send: async (body, signal) => {
      const request = JSON.parse(body) as { id: number; method: string; params: unknown[] };
      sent.push({ ...request, aborted: signal.aborted });
      return answerOf(request.id);
    },
  };
  const io = mainnetChainIoOf({ maxLogRange: 500n })({ network: SHAPE.network, transport: scripted, signer: SIGNER });
  const result = (value: unknown) => (id: number) => JSON.stringify({ jsonrpc: "2.0", id, result: value });
  let call: TransferAuthorizationCall;
  let s: Signed;
  beforeAll(async () => {
    s = await signed(SHAPE);
    call = transferCallOf(SHAPE, s);
  });
  beforeEach(() => {
    sent.length = 0;
  });

  test("`eth_estimateGas` をちょうど 1 回: gas の署名者から token へ、`transferWithAuthorization`（v・r・s）の calldata（params を丸ごと比べる）", async () => {
    answerOf = result("0x13880");
    expect(await io.reader.estimateTransferGas(call)).toBe(80_000n);
    // 期待する calldata は、核が送る取引の data を作る関数（`transferCalldataOf`）から取る（見積もりの側の作り方を写さない）。
    const data = coreTransferCalldataOf(call)!;
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ method: "eth_estimateGas", aborted: false });
    // 欄は 3 つだけ（gas・値段・value・block の指定を足さない）。アドレスは小文字。
    expect(sent[0]!.params).toEqual([{ from: SIGNER.toLowerCase(), to: SHAPE.usdc.asset.toLowerCase(), data }]);
    expect(data.startsWith(SELECTOR_TRANSFER_VRS)).toBe(true);
  });

  // レビュー 1 回目の M1: 見積もる calldata は、核が送る calldata と 1 byte も違わない（署名の最後の byte を、27・28 に直さない）。
  test.each(["00", "01", "1b", "1c"])("署名の最後の byte が %s: 見積もる calldata は、核の `transferCalldataOf` の値と同じ（v の語は、その byte のまま）", async (last) => {
    answerOf = result("0x13880");
    const fixed: TransferAuthorizationCall = {
      asset: SHAPE.usdc.asset as Hex,
      from: "0x1111111111111111111111111111111111111111",
      to: "0x3333333333333333333333333333333333333333",
      value: 10_000n,
      validAfter: 1_700_000_000n,
      validBefore: 1_700_000_600n,
      nonce: `0x${"ab".repeat(32)}`,
      signature: `0x${"11".repeat(32)}${"22".repeat(32)}${last}`,
    };
    const expected = coreTransferCalldataOf(fixed);
    expect(expected).toBeDefined();
    await io.reader.estimateTransferGas(fixed);
    expect(sent).toHaveLength(1);
    const data = (sent[0]!.params[0] as { data: string }).data;
    expect(data).toBe(expected);
    // v の語（7 番目の引数）: selector 4 byte + 6 語の後の 1 語。
    expect(data.slice(10 + 64 * 6, 10 + 64 * 7)).toBe(`${"0".repeat(62)}${last}`);
  });

  test.each([
    ["0x1", 1n],
    ["0x5208", 21_000n],
    ["0xffffffffffffffff", 2n ** 64n - 1n],
  ])("正しい形の正の数 %s を受ける", async (answer, expected) => {
    answerOf = result(answer);
    expect(await io.reader.estimateTransferGas(call)).toBe(expected);
    expect(sent).toHaveLength(1);
  });

  test.each([
    ["0（送れない見積もり）", "0x0"],
    ["大きすぎる値（uint64 を越える）", "0x10000000000000000"],
    ["先頭に 0 のある数", "0x013880"],
    ["0x だけ", "0x"],
    ["10 進の文字列", "80000"],
    ["数", 80_000],
    ["null", null],
    ["真偽", true],
    ["object", { gas: "0x13880" }],
    ["配列", ["0x13880"]],
    ["hex でない", "0xzz"],
  ])("形の違う答え（%s）は `malformed_answer`。要求は 1 回（再送・ほかの方法への落ち方は無い）", async (_label, answer) => {
    answerOf = result(answer);
    const error = await io.reader.estimateTransferGas(call).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(MainnetChainIoError);
    expect((error as MainnetChainIoError).code).toBe("malformed_answer");
    expect(sent.map((r) => r.method)).toEqual(["eth_estimateGas"]);
  });

  test("JSON-RPC の error（revert を含む）は `rpc_error`（node の番号だけ。文・`data` を持たない）。要求は 1 回", async () => {
    answerOf = (id) => JSON.stringify({ jsonrpc: "2.0", id, error: { code: 3, message: `execution reverted ${RPC_URL}`, data: "0x08c379a0" } });
    const error = await io.reader.estimateTransferGas(call).then(() => undefined, (e: unknown) => e);
    expect(error).toMatchObject({ code: "rpc_error", rpcCode: 3 });
    expectNoLeak(error);
    expect(JSON.stringify(error)).not.toContain("08c379a0");
    expect(sent.map((r) => r.method)).toEqual(["eth_estimateGas"]);
  });

  test.each([
    ["id の違う答え", (id: number) => JSON.stringify({ jsonrpc: "2.0", id: id + 1, result: "0x13880" })],
    ["batch の答え", (id: number) => JSON.stringify([{ jsonrpc: "2.0", id, result: "0x13880" }])],
    ["JSON でない", () => "not json"],
    ["result も error も無い", (id: number) => JSON.stringify({ jsonrpc: "2.0", id })],
    ["transport が落ちる（期限・取り消し・届かない）", () => Promise.reject(new Error(`aborted ${RPC_URL}`))],
  ])("%s は `rpc_unavailable`（ほかの読み取りと同じ）。要求は 1 回", async (_label, make) => {
    answerOf = make;
    const error = await io.reader.estimateTransferGas(call).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(MainnetChainIoError);
    expect((error as MainnetChainIoError).code).toBe("rpc_unavailable");
    expectNoLeak(error);
    expect(sent).toHaveLength(1);
    // 対照: 残高の読み取りも、同じ答えに同じ符号。
    await expect(io.reader.nativeBalance!(PAY_TO)).rejects.toMatchObject({ code: "rpc_unavailable" });
  });

  test.each([
    ["空", "0x"],
    ["短い", `0x${"ab".repeat(64)}`],
    ["hex でない", `0x${"zz".repeat(65)}`],
  ])("r・s・v に分けられない署名（%s）は、要求を出さずに `unsupported`", async (_label, signature) => {
    answerOf = result("0x13880");
    await expect(io.reader.estimateTransferGas({ ...call, signature: signature as Hex })).rejects.toMatchObject({ code: "unsupported" });
    expect(sent).toEqual([]);
  });

  test("核の厳しい読み口（`strictReaderOf`）を通しても、値と失敗はそのまま", async () => {
    const strict = strictReaderOf(io.reader);
    answerOf = result("0x13880");
    expect(await strict.estimateTransferGas(call)).toBe(80_000n);
    answerOf = result("0x0");
    await expect(strict.estimateTransferGas(call)).rejects.toMatchObject({ code: "malformed_answer" });
  });
});

describe("レビュー 2 回目の直し: `eth_call` は、決めた selector だけ。答えは selector ごとの正しい ABI の形だけ", () => {
  const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const WALLET = "0x3333333333333333333333333333333333333333";
  const MAGIC_WORD = `0x1626ba7e${"0".repeat(56)}`;
  const ZERO_WORD = `0x${"0".repeat(64)}`;
  const AGGREGATE_RESULT = [{ type: "tuple[]", components: [{ name: "success", type: "bool" }, { name: "returnData", type: "bytes" }] }] as const;
  const word = (value: bigint): Hex => `0x${value.toString(16).padStart(64, "0")}`;
  /** 診断の 4 つの読み取り（残高・名前・版・authorization の状態）への、正しい形の答え。 */
  const diagnostics = (o: { balance?: bigint; used?: boolean } = {}): Hex =>
    encodeAbiParameters(AGGREGATE_RESULT, [
      [
        { success: true, returnData: word(o.balance ?? 1_000_000_000n) },
        { success: true, returnData: encodeAbiParameters([{ type: "string" }], ["USD Coin"]) },
        { success: true, returnData: encodeAbiParameters([{ type: "string" }], ["2"]) },
        { success: true, returnData: word(o.used === true ? 1n : 0n) },
      ],
    ]);

  interface Script {
    /** selector ごとの `eth_call` の答え（`{ error }` は JSON-RPC の error）。 */
    readonly calls: Map<string, unknown>;
    readonly code: Map<string, unknown>;
    readonly sent: string[];
    readonly transport: HttpsJsonRpcTransport;
  }
  const script = (): Script => {
    const calls = new Map<string, unknown>([
      [SELECTOR_TRANSFER_VRS, "0x"],
      [SELECTOR_TRANSFER_BYTES, "0x"],
      [SELECTOR_IS_VALID_SIGNATURE, MAGIC_WORD],
      [SELECTOR_TRY_AGGREGATE, diagnostics()],
    ]);
    const code = new Map<string, unknown>([
      [ASSET.toLowerCase(), "0x6001"],
      [WALLET.toLowerCase(), "0x6002"],
    ]);
    const sent: string[] = [];
    const transport: HttpsJsonRpcTransport = {
      send: async (body) => {
        const request = JSON.parse(body) as { id: number; method: string; params: [{ data?: string } | string, ...unknown[]] };
        const answer = (result: unknown): string => JSON.stringify({ jsonrpc: "2.0", id: request.id, ...(typeof result === "object" && result !== null && "error" in result ? { error: { code: 3, message: "execution reverted" } } : { result }) });
        if (request.method === "eth_getCode") {
          sent.push("eth_getCode");
          return answer(code.get(String(request.params[0]).toLowerCase()) ?? "0x");
        }
        if (request.method === "eth_call") {
          const selector = String((request.params[0] as { data?: string }).data).slice(0, 10);
          sent.push(selector);
          return answer(calls.get(selector));
        }
        throw new Error("unexpected method");
      },
    };
    return { calls, code, sent, transport };
  };
  const ioOf = (s: Script) => mainnetChainIoOf({ maxLogRange: 500n })({ network: "eip155:8453", transport: s.transport, signer: FACILITATOR });
  const outcomeOf = (work: Promise<unknown>): Promise<unknown> => work.then((value) => value, (error: unknown) => error);

  /** contract の wallet（ERC-1271）が支払う人の要求。署名は 65 バイトでない（simulate は `bytes` の署名の overload を使う）。 */
  const walletRequest = (): { payload: Record<string, unknown>; requirements: Record<string, unknown> } => {
    const requirements = { scheme: "exact", network: "eip155:8453", asset: ASSET, amount: AMOUNT, payTo: PAY_TO, maxTimeoutSeconds: 120, extra: { name: "USD Coin", version: "2", entry: "handover" } };
    const authorization = { from: WALLET, to: PAY_TO, value: AMOUNT, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 120), nonce: `0x${randomBytes(32).toString("hex")}` };
    return { payload: { x402Version: 2, accepted: requirements, payload: { authorization, signature: `0x${"ab".repeat(70)}` } }, requirements };
  };
  /** 鍵の持ち主（EOA）が支払う人の要求（simulate は v・r・s の overload を使う）。 */
  const eoaRequest = async (): Promise<{ payload: Record<string, unknown>; requirements: Record<string, unknown> }> => {
    const s = await signed(SHAPES[0]![1]);
    return { payload: s.paymentPayload, requirements: s.paymentRequirements };
  };

  beforeEach(() => {
    resetAssetContractCache();
  });

  test("対照: 正しい形の答えでは、どちらの overload の要求も有効。届く `eth_call` は、決めた selector だけ", async () => {
    const a = script();
    const wallet = walletRequest();
    expect(await ioOf(a).verify(wallet.payload, wallet.requirements)).toEqual({ isValid: true, payer: WALLET });
    expect(a.sent.filter((m) => m !== "eth_getCode")).toEqual([SELECTOR_IS_VALID_SIGNATURE, SELECTOR_TRANSFER_BYTES]);
    resetAssetContractCache();
    const b = script();
    const eoa = await eoaRequest();
    expect((await ioOf(b).verify(eoa.payload, eoa.requirements)).isValid).toBe(true);
    expect(b.sent.filter((m) => m !== "eth_getCode")).toEqual([SELECTOR_TRANSFER_VRS]);
  });

  test.each([
    ["32 バイトの 0 の語", ZERO_WORD],
    ["1 バイト", "0x00"],
    ["32 バイトの 1 の語", `0x${"0".repeat(63)}1`],
    ["2 語", `0x${"0".repeat(128)}`],
  ])("simulate の答えが `0x` ちょうどでない（%s）: どちらの overload でも「verify が読めない」", async (_label, result) => {
    const a = script();
    a.calls.set(SELECTOR_TRANSFER_BYTES, result);
    const wallet = walletRequest();
    expect(await outcomeOf(ioOf(a).verify(wallet.payload, wallet.requirements))).toMatchObject({ code: "verify_unavailable" });
    expect(a.sent).toContain(SELECTOR_TRANSFER_BYTES);
    resetAssetContractCache();
    const b = script();
    b.calls.set(SELECTOR_TRANSFER_VRS, result);
    const eoa = await eoaRequest();
    expect(await outcomeOf(ioOf(b).verify(eoa.payload, eoa.requirements))).toMatchObject({ code: "verify_unavailable" });
    expect(b.sent).toContain(SELECTOR_TRANSFER_VRS);
  });

  test.each([
    ["詰め物が 0 でない", `0x1626ba7e${"0".repeat(55)}1`],
    ["詰め物が全て f", `0x1626ba7e${"f".repeat(56)}`],
    ["短い（4 バイトだけ）", "0x1626ba7e"],
    ["短い（31 バイト）", `0x1626ba7e${"0".repeat(54)}`],
    ["長い（2 語）", `0x1626ba7e${"0".repeat(56)}${"0".repeat(64)}`],
    ["空", "0x"],
  ])("ERC-1271 の答えが正しい 1 語でない（%s）: 「verify が読めない」。有効にも「署名が無効」にもしない", async (_label, result) => {
    const a = script();
    a.calls.set(SELECTOR_IS_VALID_SIGNATURE, result);
    const wallet = walletRequest();
    expect(await outcomeOf(ioOf(a).verify(wallet.payload, wallet.requirements))).toMatchObject({ code: "verify_unavailable" });
  });

  test("ERC-1271 の正しい形の「違う値」（1 語・詰め物は 0）は、SDK の判断のまま「署名が無効」", async () => {
    const a = script();
    a.calls.set(SELECTOR_IS_VALID_SIGNATURE, `0xffffffff${"0".repeat(56)}`);
    const wallet = walletRequest();
    const result = (await ioOf(a).verify(wallet.payload, wallet.requirements)) as { isValid: boolean; invalidReason?: string };
    expect(result.isValid).toBe(false);
    expect(result.invalidReason).toMatch(/signature/);
  });

  test("診断の aggregate（`tryAggregate`）: 正しい形なら SDK の診断のまま。形の違う答え・数の合わない答えは「verify が読めない」（結果を良くも悪くもしない）", async () => {
    const run = async (aggregate: unknown): Promise<unknown> => {
      resetAssetContractCache();
      const a = script();
      a.calls.set(SELECTOR_TRANSFER_VRS, { error: true });
      a.calls.set(SELECTOR_TRY_AGGREGATE, aggregate);
      const eoa = await eoaRequest();
      const outcome = await outcomeOf(ioOf(a).verify(eoa.payload, eoa.requirements));
      expect(a.sent).toContain(SELECTOR_TRY_AGGREGATE);
      return outcome;
    };
    // 対照: 正しい形。使った nonce・足りない残高は、SDK の理由で「無効」。
    expect(await run(diagnostics({ used: true }))).toMatchObject({ isValid: false, invalidReason: expect.stringMatching(/nonce/) });
    expect(await run(diagnostics({ balance: 1n }))).toMatchObject({ isValid: false, invalidReason: expect.stringMatching(/balance/) });
    const good = diagnostics();
    const empty = encodeAbiParameters(AGGREGATE_RESULT, [[]]);
    const three = encodeAbiParameters(AGGREGATE_RESULT, [[{ success: true, returnData: "0x" }, { success: true, returnData: "0x" }, { success: true, returnData: "0x" }]]);
    for (const [label, bad] of [
      ["空", "0x"],
      ["語の途中で切れた", good.slice(0, good.length - 2)],
      ["後ろに余り", `${good}${"0".repeat(64)}`],
      ["結果が 0 個", empty],
      ["結果が 3 個", three],
      ["ずれた offset", `0x${"0".repeat(62)}40${good.slice(66)}`],
      ["null", null],
    ] as const) {
      expect(await run(bad), label).toMatchObject({ code: "verify_unavailable" });
    }
  });

  test("決めていない selector の `eth_call`・宛先の無い `eth_call`・data の無い `eth_call` は、要求を出さずに断る", async () => {
    const a = script();
    const client = mainnetVerifyClientOf(a.transport, 8453);
    const refused = async (work: () => Promise<unknown>, label: string): Promise<void> => {
      const error = await work().then((value) => ({ resolved: value }), (e: unknown) => e);
      expect(inspect(error, { depth: 10 }), label).toContain("mainnet chain io unsupported");
    };
    await refused(() => client.call({ to: ASSET, data: "0x12345678" }), "知らない selector");
    await refused(() => client.call({ to: ASSET, data: toFunctionSelector("balanceOf(address)") }), "balanceOf");
    await refused(() => client.call({ to: ASSET, data: "0x1626ba" }), "4 バイトに足りない");
    await refused(() => client.call({ to: ASSET }), "data なし");
    await refused(() => client.call({ data: `${SELECTOR_TRANSFER_VRS}00` }), "宛先なし（deployless）");
    expect(a.sent).toEqual([]);
    // 対照: 決めた selector は届く。
    expect((await client.call({ to: ASSET, data: SELECTOR_TRANSFER_VRS })).data).toBeUndefined();
    expect(a.sent).toEqual([SELECTOR_TRANSFER_VRS]);
  });
});

afterEach(() => {
  resetAssetContractCache();
});
