/**
 * 手元の通しの「決済する上流」（**試験専用**。タスク P-T14b の b5）。loopback の https の x402 v2 の上流で、受け取った支払い
 * （Router が発行した `TransferWithAuthorization` の署名）を、**自分の署名者で、合成の chain に実際に載せる**。
 *
 * - 払う前の要求には 402 と offer（84532 の USDC・受取先・額）を返す。
 * - 払う要求は、offer と同じ受取先・額であることを確かめてから、`transferWithAuthorization` の生の取引を作り、合成の chain の送信の口へ送る
 *   （chain が、署名が token の domain で `from` に戻ること・有効な時間・未使用を確かめて載せる）。receipt が成功なら 200 と領収
 *   （`PAYMENT-RESPONSE`: 取引の hash・network・払い手）。失敗なら 402。
 * - gas は、この上流の自分の署名者が払う（Router の gas の署名者とは別のアドレス）。
 * 試験が、食い違いを作るための口（`lie`）を持つ: 領収に別の hash を書く・載せずに領収を返す。
 * 本物の上流・本物の RPC・資金は無い。`src/`・`tools/`・`tests/live/` はこの module を使わない。
 */
import https from "node:https";
import type { AddressInfo } from "node:net";

import { decodePaymentSignatureHeader, encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { encodeFunctionData, parseAbi, parseSignature, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import type { X402Accept, X402Upstream } from "../dynamic/x402-upstream.js";
import type { ShapeChainServer } from "../mainnet-shape-chain-server.js";
import type { TlsMaterial } from "../tls/generate.js";

const EIP3009_ABI = parseAbi(["function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)"]);

export interface UpstreamSettlement {
  /** 載せた取引の hash。 */
  readonly hash: string;
  /** authorization の署名者・nonce・受取先・額（小文字）。 */
  readonly from: string;
  readonly nonce: string;
  readonly to: string;
  readonly value: string;
  readonly succeeded: boolean;
}

export interface SettlingUpstream extends X402Upstream {
  /** この上流の署名者（gas を払う）。 */
  readonly settler: string;
  /** 載せた取引（順に）。 */
  readonly settlements: UpstreamSettlement[];
  /** 返した本文（成功の時）。 */
  readonly delivered: string[];
  /** 食い違いを作る口（既定は `undefined` = 正直に動く）。`"other_hash"` = 領収に別の hash。`"no_settle"` = 載せずに領収を返す。 */
  lie: "other_hash" | "no_settle" | "echo" | undefined;
  /** `lie` が `"echo"` の時、領収の欄（`network`・`transaction`・`payer`）に入れて返す文字列（決済は、正直に載せる）。 */
  echo: string;
  /** 真の間、払う要求（credential 付き）に答えない・載せない（払っていない要求の 402 は返す: Router の見積もりは通る）。 */
  hangPaid: boolean;
}

export const SETTLING_BODY = Object.freeze({ ok: true, snapshot: "demo" });

export async function startSettlingUpstream(input: { readonly tls: TlsMaterial; readonly host: string; readonly chain: ShapeChainServer; readonly chainId: number; readonly usdc: string; readonly accept: X402Accept }): Promise<SettlingUpstream> {
  const account = privateKeyToAccount(generatePrivateKey());
  input.chain.fund(account.address, 10n ** 18n);
  let txNonce = 0;
  const seen: X402Upstream["seen"] = { challenges: 0, payments: [], urls: [], connections: 0, streams: [], requests: [] };
  const settlements: UpstreamSettlement[] = [];
  const delivered: string[] = [];

  const rpc = async (url: string, method: string, params: unknown[]): Promise<Record<string, unknown>> => {
    const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000) });
    return (await response.json()) as Record<string, unknown>;
  };

  /** 支払いを載せる。成功なら取引の hash と払い手。 */
  const settle = async (payment: unknown): Promise<{ readonly hash: string; readonly payer: string } | undefined> => {
    const payload = (payment as { payload?: { authorization?: Record<string, string>; signature?: string } } | undefined)?.payload;
    const a = payload?.authorization;
    if (a === undefined || typeof payload?.signature !== "string") return undefined;
    const accept = upstream.state.accepts[0] as { payTo: string; amount: string };
    if (String(a["to"]).toLowerCase() !== accept.payTo.toLowerCase() || a["value"] !== accept.amount) return undefined;
    if (upstream.lie === "no_settle") return { hash: `0x${"5e".repeat(32)}`, payer: String(a["from"]) };
    const signature = parseSignature(payload.signature as Hex);
    const v = signature.v !== undefined ? Number(signature.v) : 27 + Number(signature.yParity);
    const data = encodeFunctionData({ abi: EIP3009_ABI, functionName: "transferWithAuthorization", args: [a["from"] as Hex, a["to"] as Hex, BigInt(a["value"]!), BigInt(a["validAfter"]!), BigInt(a["validBefore"]!), a["nonce"] as Hex, v, signature.r, signature.s] });
    const raw = await account.signTransaction({ type: "eip1559", chainId: input.chainId, to: input.usdc as Hex, data, nonce: txNonce, gas: 200_000n, maxFeePerGas: 20_000_000n, maxPriorityFeePerGas: 1_000_000n, value: 0n });
    const sent = await rpc(input.chain.sendUrl, "eth_sendRawTransaction", [raw]);
    if (typeof sent["result"] !== "string") return undefined;
    txNonce += 1;
    const hash = sent["result"];
    const receipt = (await rpc(input.chain.url, "eth_getTransactionReceipt", [hash]))["result"] as { status?: string } | null;
    const succeeded = receipt?.status === "0x1";
    settlements.push({ hash, from: String(a["from"]).toLowerCase(), nonce: String(a["nonce"]).toLowerCase(), to: String(a["to"]).toLowerCase(), value: String(a["value"]), succeeded });
    return succeeded ? { hash, payer: String(a["from"]) } : undefined;
  };

  const server = https.createServer({ key: input.tls.provider.key, cert: input.tls.provider.cert }, (request, response) => {
    request.resume();
    request.on("end", () => {
      void (async () => {
        const requestedUrl = `https://${request.headers.host ?? input.host}${request.url ?? "/"}`;
        seen.urls.push(requestedUrl);
        seen.requests.push({ method: request.method ?? "", contentType: undefined, body: "" });
        const header = request.headers["payment-signature"];
        const challenge = (): void => {
          const required = { x402Version: 2, error: "payment_required", resource: { url: requestedUrl }, accepts: upstream.state.accepts };
          response.writeHead(402, { "content-type": "application/json", "PAYMENT-REQUIRED": encodePaymentRequiredHeader(required as never) });
          response.end("{}");
        };
        if (typeof header !== "string") {
          seen.challenges += 1;
          return challenge();
        }
        // 払う要求に答えない（載せもしない）: 買い手の道具の時間切れ・取り消しの試験。
        if (upstream.hangPaid) return;
        let payment: unknown;
        try {
          payment = decodePaymentSignatureHeader(header);
        } catch {
          payment = undefined;
        }
        seen.payments.push(payment);
        const settled = await settle(payment);
        if (settled === undefined) return challenge();
        const body = JSON.stringify(SETTLING_BODY);
        delivered.push(body);
        const transaction = upstream.lie === "other_hash" ? `0x${"0d".repeat(32)}` : settled.hash;
        const receipt = upstream.lie === "echo" ? { success: true, network: upstream.echo, transaction: upstream.echo, payer: upstream.echo } : { success: true, network: `eip155:${String(input.chainId)}`, transaction, payer: settled.payer };
        response.writeHead(200, { "content-type": "application/json", "PAYMENT-RESPONSE": encodePaymentResponseHeader(receipt as never) });
        response.end(body);
      })().catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    });
  });
  server.on("secureConnection", () => {
    seen.connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const upstream: SettlingUpstream = {
    port: (server.address() as AddressInfo).port,
    host: input.host,
    state: {
      accepts: [input.accept],
      topLevel: {},
      resourceUrl: (requestedUrl) => requestedUrl,
      bodyAccepts: undefined,
      pay: () => ({ status: 500, body: "{}" }),
      challengeBodyPadding: 0,
      challengeStreamBytes: undefined,
      challengeHeaders: {},
      challengeStatus: 402,
      challengeDelayMs: 0,
    },
    seen,
    settler: account.address.toLowerCase(),
    settlements,
    delivered,
    lie: undefined,
    echo: "",
    hangPaid: false,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return upstream;
}
