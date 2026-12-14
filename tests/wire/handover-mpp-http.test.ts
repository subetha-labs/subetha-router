/**
 * 上流が MPP（Tempo の `tempo/charge`、pull）の受け渡しの wire（`docs/handover-mpp-upstream-tasks.md` M-T9。要件 AC-M1・AC-M2・AC-M6・AC-M9・AC-M11・AC-M12）。
 *
 * **手を加えていない `@x402/fetch` + `@x402/evm` の `exact` client** が Router の URL（`/x402/v1/handover/{usdc-mpp|zusdc-mpp}/…`）を呼ぶだけで支払い、
 * 200 で `Authorization` の値を受け取る。その値を**別の接続から、本物の `mppx/server`** の上流に出すと、上流が検査・送出し、領収を返す。
 * 相手: 実 `startRouter` の子（実合成・実 adapter・守られた transport。Tempo の鍵は起動ごとの乱数）、署名を検証する x402 facilitator の fixture（USDC）、
 * 合成 Coordinator（zUSDC）、実 `mppx/server` の上流の fixture、合成の Tempo の RPC。資金は動かない。外へは出ない。
 */
import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import https from "node:https";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { Credential, Receipt } from "mppx";
import { Address, Secp256k1 } from "ox";
import { TxEnvelopeTempo } from "ox/tempo";
import { decodeFunctionData, getAddress, keccak256, parseAbi, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { HANDOVER_TEMPO_RPC_METHODS } from "../../src/adapters/outbound/handover-tempo.js";
import { MPP_FIXTURE_CURRENCY, MPP_FIXTURE_RECIPIENT } from "../fixtures/dynamic/mpp-upstream.js";
import {
  ALICE,
  BOB,
  NETWORK,
  TEMPO_NETWORK,
  USDC_MPP_ENTRY,
  ZUSDC,
  ZUSDC_MPP_ENTRY,
  filesUnder,
  orderUrl,
  principalHeaders,
  removeHarnessDir,
  startHandoverHarness,
  type HandoverHarness,
} from "../fixtures/handover-harness.js";
import { generateTestTls, type TlsMaterial } from "../fixtures/tls/generate.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let TLS: TlsMaterial;
let h: HandoverHarness;
beforeAll(async () => {
  TLS = generateTestTls();
  h = await startHandoverHarness({ tls: TLS, mpp: true });
});
afterAll(async () => {
  await h?.stopAll();
  if (h !== undefined) removeHarnessDir(h);
  TLS.cleanup();
});

const ENTRIES = [USDC_MPP_ENTRY, ZUSDC_MPP_ENTRY] as const;
type Entry = (typeof ENTRIES)[number];
const UPSTREAM_PATH = "/v1/data?x=1";
const upstreamUrl = (): string => `${h.mpp!.origin}${UPSTREAM_PATH}`;
const freshOrder = (): string => randomBytes(32).toString("hex");
const TRANSFER_ABI = parseAbi(["function transferWithMemo(address to, uint256 amount, bytes32 memo)"]);

/** 実物のクライアント（hook なし。zUSDC は払ってよい資産に足す設定だけ）。通信は記録するだけ。 */
function standardClient(entry: Entry) {
  const account = privateKeyToAccount(generatePrivateKey());
  const client = x402Client.fromConfig({
    schemes: [{ network: NETWORK as `${string}:${string}`, client: new ExactEvmScheme(account as never) }],
    ...(entry === ZUSDC_MPP_ENTRY ? { spendControls: { allowedAssets: [{ network: NETWORK as `${string}:${string}`, asset: ZUSDC, maxAmountPerPayment: "100000" }] } } : {}),
  });
  const statuses: number[] = [];
  const recording: typeof fetch = async (input, init) => {
    const response = await fetch(new Request(input as string, init));
    statuses.push(response.status);
    return response;
  };
  return { account, statuses, fetchWithPayment: wrapFetchWithPayment(recording, client) };
}

interface Bought {
  readonly entry: Entry;
  readonly order: string;
  readonly url: string;
  readonly paymentId: string;
  readonly header: { name: string; value: string };
  readonly body: Record<string, unknown>;
}

async function buy(entry: Entry, principal = ALICE): Promise<Bought> {
  const client = standardClient(entry);
  const order = freshOrder();
  const url = orderUrl(h, entry, order, upstreamUrl());
  const response = await client.fetchWithPayment(url, { headers: principalHeaders(principal) });
  const body = (await response.json()) as Record<string, unknown>;
  expect([entry, response.status, body["status"], client.statuses]).toEqual([entry, 200, "credential_issued", [402, 200]]);
  return { entry, order, url, paymentId: String(body["paymentId"]), header: body["header"] as { name: string; value: string }, body };
}

async function get(url: string, headers: Record<string, string>): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
  const response = await fetch(url, { headers: { ...headers, connection: "close" } });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = {};
  }
  return { status: response.status, json, text };
}

/** 受け取った値を付けた**通常の HTTP 要求**を、別の接続から上流（実 `mppx/server`）に送る（Router を通らない）。 */
function submit(authorization?: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const upstream = h.mpp!.upstream;
  return new Promise((resolve, reject) => {
    const request = https.request(
      { host: "127.0.0.1", port: upstream.port, servername: upstream.host, ca: TLS.ca, method: "GET", path: UPSTREAM_PATH, agent: false, headers: { host: upstream.host, ...(authorization === undefined ? {} : { authorization }) } },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    request.on("error", reject);
    request.end();
  });
}

/** credential の中の署名済みの取引（raw）。 */
function rawOf(value: string): Hex {
  const credential = Credential.deserialize(value) as unknown as { payload: { type: string; signature: Hex } };
  expect(credential.payload.type).toBe("transaction");
  return credential.payload.signature;
}

const rowsOf = (paymentId: string) => h.journal().filter((row) => row.paymentId === paymentId);
const eventsOf = (paymentId: string): string[] => rowsOf(paymentId).map((row) => row.event);

describe("AC-M1: 実物の x402 のクライアントで払い、受け取った Authorization が本物の mppx/server に通る", () => {
  test.each(ENTRIES)("%s: 402 → 支払い → 200（Authorization）→ 別の接続から上流へ → 200 と領収（参照 = Router が署名した取引の hash）", async (entry) => {
    const rpc = h.mpp!.rpc;
    const upstream = h.mpp!.upstream;
    const sentBefore = rpc.sentRaw.length;
    const methodsBefore = rpc.methods.length;
    const verifiedBefore = upstream.seen.verified;
    const signsBefore = h.tempoSignCount();

    const bought = await buy(entry);
    expect(bought.header.name).toBe("Authorization");
    expect(bought.header.value).toMatch(/^Payment [\x21-\x7e]+$/);
    expect(bought.body["upstream"]).toEqual({ url: upstreamUrl(), method: "GET" });
    // AC-M6・AC-M2: ここまでに Router が出した RPC は一覧の読取だけで、送出は 0 回。上流はまだ credential を受けていない。
    const routerMethods = rpc.methods.slice(methodsBefore);
    expect(routerMethods.length).toBeGreaterThan(0);
    for (const method of routerMethods) expect(HANDOVER_TEMPO_RPC_METHODS.has(method)).toBe(true);
    expect(routerMethods).not.toContain("eth_sendRawTransaction");
    expect(rpc.sentRaw.length).toBe(sentBefore);
    expect(upstream.seen.verified).toBe(verifiedBefore);

    // 行: x402 の受け渡しと同じ骨組みに、署名の前の記録が 1 行。
    const events = eventsOf(bought.paymentId);
    expect(events.filter((event) => event === "handover_tempo_authorization")).toHaveLength(1);
    expect(events.indexOf("handover_issuance_reserved")).toBeLessThan(events.indexOf("handover_tempo_authorization"));
    expect(events.indexOf("handover_tempo_authorization")).toBeLessThan(events.indexOf("handover_issued"));

    // AC-M9: 記録の行から、署名した取引の全体が読め、発行した取引と一致する。
    const raw = rawOf(bought.header.value);
    const record = rowsOf(bought.paymentId).find((row) => row.event === "handover_tempo_authorization")!.patch["authorization"] as Record<string, unknown>;
    expect(getAddress(String(record["from"]))).toBe(getAddress(h.tempoSigner));
    expect(record["network"]).toBe(TEMPO_NETWORK);
    expect(getAddress(String(record["to"]))).toBe(getAddress(MPP_FIXTURE_CURRENCY));
    expect(getAddress(String(record["recipient"]))).toBe(getAddress(MPP_FIXTURE_RECIPIENT));
    expect(record["amount"]).toBe("1000");
    const decoded = decodeFunctionData({ abi: TRANSFER_ABI, data: record["data"] as Hex });
    expect(decoded.functionName).toBe("transferWithMemo");
    expect([getAddress(decoded.args[0]), decoded.args[1], decoded.args[2]]).toEqual([getAddress(MPP_FIXTURE_RECIPIENT), 1000n, record["memo"]]);
    // 発行した取引（credential の中の raw）を復号し、記録の全ての欄と照らす: 署名の前の直列化・署名の対象の hash が記録と同じで、署名はその hash に対する Router の鍵のもの。
    const { signature, from: _from, ...unsigned } = TxEnvelopeTempo.deserialize(raw as never) as Record<string, unknown> & { signature: { signature: unknown } };
    expect(TxEnvelopeTempo.serialize(unsigned as never)).toBe(record["unsigned"]);
    expect(TxEnvelopeTempo.getSignPayload(unsigned as never)).toBe(record["signPayload"]);
    expect(getAddress(Address.fromPublicKey(Secp256k1.recoverPublicKey({ payload: record["signPayload"] as Hex, signature: signature.signature as never })))).toBe(getAddress(h.tempoSigner));
    const tx = unsigned as { chainId: number; calls: { to: string; data: Hex; value?: bigint }[]; gas: bigint; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint; nonceKey: bigint; validBefore: number; feeToken: string };
    expect(tx.calls).toHaveLength(1);
    expect({
      chainId: tx.chainId,
      to: getAddress(tx.calls[0]!.to),
      data: tx.calls[0]!.data,
      value: String(tx.calls[0]!.value ?? 0n),
      gas: String(tx.gas),
      maxFeePerGas: String(tx.maxFeePerGas),
      maxPriorityFeePerGas: String(tx.maxPriorityFeePerGas),
      nonceKey: BigInt(tx.nonceKey),
      validBefore: Number(tx.validBefore),
      feeToken: getAddress(tx.feeToken),
    }).toEqual({
      chainId: record["chainId"],
      to: getAddress(String(record["to"])),
      data: record["data"],
      value: record["value"],
      gas: record["gas"],
      maxFeePerGas: record["maxFeePerGas"],
      maxPriorityFeePerGas: record["maxPriorityFeePerGas"],
      nonceKey: BigInt(String(record["nonceKey"])),
      validBefore: record["validBefore"],
      feeToken: getAddress(String(record["feeToken"])),
    });
    for (const absent of record["absent"] as string[]) expect(unsigned[absent] ?? undefined).toBeUndefined();
    // ガス代の上限（記録の gas × 単価）は、注文に結び付けた cap の内。
    const pricing = (rowsOf(bought.paymentId).find((row) => row.event === "created")!.patch["handover"] as { pricing: { maxFee: string } }).pricing;
    expect((BigInt(String(record["gas"])) * BigInt(String(record["maxFeePerGas"])) + 10n ** 12n - 1n) / 10n ** 12n).toBeLessThanOrEqual(BigInt(pricing.maxFee));
    // 元の鍵の呼び出しは、この購入でちょうど 1 回。
    expect(h.tempoSignCount()).toBe(signsBefore + 1);

    // 別の接続から上流へ: 実 `mppx/server` が検査・送出し、領収を返す。
    const paid = await submit(bought.header.value);
    expect(paid.status).toBe(200);
    const receipt = Receipt.deserialize(String(paid.headers["payment-receipt"])) as unknown as { reference: string; status: string };
    expect(receipt.reference).toBe(keccak256(raw));
    expect(rpc.sentRaw.slice(sentBefore)).toEqual([raw]);
    expect(rpc.lastSender?.toLowerCase()).toBe(h.tempoSigner.toLowerCase());
    expect(upstream.seen.verified).toBe(verifiedBefore + 1);
    // 送出したのは上流。Router の journal は発行のまま（上流の結果を Router は見ない）。鍵の呼び出しも増えない。
    expect(eventsOf(bought.paymentId)).toEqual(events);
    expect(h.tempoSignCount()).toBe(signsBefore + 1);
  });

  test("値なしの要求は上流が 402 を返す（fixture は本物の challenge を出している）", async () => {
    const unpaid = await submit();
    expect(unpaid.status).toBe(402);
    expect(String(unpaid.headers["www-authenticate"])).toMatch(/^Payment /);
  });
});

describe("AC-M11: 取り直しと、上流が送出のあと応答を返さなかった場合", () => {
  test("同じ URL の取り直しは同じ値を返し、新しい署名は 0 回。別の principal・別の入口からは引けない", async () => {
    const bought = await buy(USDC_MPP_ENTRY);
    const rowsBefore = h.journal().length;
    const methodsBefore = h.mpp!.rpc.methods.length;
    const signsBefore = h.tempoSignCount();
    for (let i = 0; i < 2; i += 1) {
      const again = await get(bought.url, principalHeaders(ALICE));
      expect(again.status).toBe(200);
      expect(again.json["header"]).toEqual(bought.header);
      expect(again.json["status"]).toBe("credential_issued");
    }
    // 取り直しは行を書かず、RPC も呼ばない（用意も署名もしていない）。
    expect(h.journal().length).toBe(rowsBefore);
    expect(h.mpp!.rpc.methods.length).toBe(methodsBefore);
    // 入口が違えば 409。別の principal は同じ URL でも別の注文（自分の未払いの 402）で、値は見えない。
    const otherEntry = await get(orderUrl(h, "usdc", bought.order, upstreamUrl()), principalHeaders(ALICE));
    expect(otherEntry.status).toBe(409);
    expect(otherEntry.text).not.toContain("Payment ");
    const other = await get(bought.url, principalHeaders(BOB));
    expect(other.status).toBe(402);
    expect(other.text).not.toContain(bought.header.value);
    expect(eventsOf(bought.paymentId).filter((event) => event === "handover_tempo_authorization")).toHaveLength(1);
    expect(h.tempoSignCount()).toBe(signsBefore);
  });

  test("上流が取引を送出したあと応答を返さない → Router の状態は credential_issued のまま、取り直しは同じ値、署名は増えない", async () => {
    const upstream = h.mpp!.upstream;
    const rpc = h.mpp!.rpc;
    const bought = await buy(ZUSDC_MPP_ENTRY);
    const raw = rawOf(bought.header.value);
    const sentBefore = rpc.sentRaw.length;
    const signsBefore = h.tempoSignCount();
    // 上流は検査と送出を済ませた後、応答を返さない（待ち続ける）。買い手の接続は、送出を確かめた後に切れる（応答のバイトは 1 つも届かない）。
    upstream.state.delayMs = 60_000;
    try {
      const outcome = await new Promise<string>((resolve) => {
        // どの終わり方でも、ポーリングを止めて接続を閉じる。送出が 20 秒以内に見えなければ、それを結果にする。
        const deadline = Date.now() + 20_000;
        const finish = (result: string): void => {
          clearInterval(timer);
          request.destroy();
          resolve(result);
        };
        const request = https.request({ host: "127.0.0.1", port: upstream.port, servername: upstream.host, ca: TLS.ca, method: "GET", path: UPSTREAM_PATH, agent: false, headers: { host: upstream.host, authorization: bought.header.value } }, () => finish("response"));
        let broadcast = false;
        request.on("error", () => finish(broadcast ? "no response" : "failed before broadcast"));
        request.end();
        const timer = setInterval(() => {
          if (rpc.sentRaw.length > sentBefore) {
            broadcast = true;
            clearInterval(timer);
            request.destroy();
          } else if (Date.now() > deadline) {
            finish("no broadcast");
          }
        }, 20);
      });
      expect(outcome).toBe("no response");
    } finally {
      upstream.state.delayMs = 0;
    }
    // 取引は上流が送出済み。
    expect(rpc.sentRaw.slice(sentBefore)).toEqual([raw]);
    expect(h.tempoSignCount()).toBe(signsBefore);
    const again = await get(bought.url, principalHeaders(ALICE));
    expect(again.status).toBe(200);
    expect(again.json["status"]).toBe("credential_issued");
    expect(again.json["header"]).toEqual(bought.header);
    expect(eventsOf(bought.paymentId).filter((event) => event === "handover_tempo_authorization")).toHaveLength(1);
    expect(eventsOf(bought.paymentId).filter((event) => event === "handover_issued")).toHaveLength(1);
    // 開示（FR-M13）: 上流の失敗は未使用の証拠ではない、ほか。200 の本文にある。
    const disclosures = JSON.stringify(again.json["disclosures"]);
    for (const id of ["no_refund_mpp", "credential_expires_minutes", "bound_to_one_challenge", "anyone_can_broadcast", "upstream_failure_not_proof"]) expect(disclosures).toContain(id);
  });
});

describe("AC-M12: x402 の入口は同じ Router で今のまま", () => {
  test("x402 の入口（usdc）の 402 は今の形（PAYMENT-REQUIRED）で、上流が MPP の入口と注文を共有しない", async () => {
    const order = freshOrder();
    const x402 = await fetch(orderUrl(h, "usdc", order, "https://provider.test/v1/paid?symbol=ETH"), { headers: { ...principalHeaders(ALICE), connection: "close" } });
    expect(x402.status).toBe(402);
    expect(x402.headers.get("payment-required")).not.toBeNull();
    const body = JSON.stringify(await x402.json());
    expect(body).not.toContain("no_refund_mpp");
    // 同じ注文の値を MPP の入口から開こうとすると 409（入口が違う）。
    const crossed = await get(orderUrl(h, USDC_MPP_ENTRY, order, "https://provider.test/v1/paid?symbol=ETH"), principalHeaders(ALICE));
    expect(crossed.status).toBe(409);
  });
});

describe("AC-12 の受け継ぎ: 値の置き場所", () => {
  test("credential の値は保管のファイルと 200 の本文にだけある（journal・控え・ログに無い）", async () => {
    const bought = await buy(USDC_MPP_ENTRY);
    const token = bought.header.value.slice("Payment ".length);
    const raw = rawOf(bought.header.value).slice(2);
    const holders: string[] = [];
    for (const { file, text } of filesUnder(h.dir)) {
      if (text.includes(token) || text.toLowerCase().includes(raw.toLowerCase())) holders.push(file.split("/")[0]!);
    }
    expect([...new Set(holders)]).toEqual(["vault"]);
    expect(readdirSync(h.vaultDir).length).toBeGreaterThan(0);
    expect(h.logs()).not.toContain(token);
    expect(h.logs().toLowerCase()).not.toContain(raw.toLowerCase());
    // 注文の値も disk に無い。
    for (const { text } of filesUnder(h.dir)) expect(text).not.toContain(bought.order);
  });
});
