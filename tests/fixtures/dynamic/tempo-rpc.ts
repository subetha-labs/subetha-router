/**
 * Tempo の JSON-RPC の fixture（プロセス内）。**実際の形の receipt を返す。** 試験基盤。
 *
 * 既存の `rpc-server.ts` は `eth_getTransactionReceipt` に常に null を返すので、MPP の SDK の検証を通る
 * 「正の対照」を作れない。こちらは:
 *   - `eth_sendRawTransactionSync`／`eth_sendRawTransaction`: 送られてきた raw を**復号**し、中の token 送金
 *     （`transfer`／`transferWithMemo`）から Transfer・TransferWithMemo のログを作って receipt を登録する
 *   - `eth_getTransactionReceipt`: 登録済みの receipt を返す（無ければ null）
 *   - `register()`: raw を送らずに receipt を直接登録する（別の支払いを装う試験用）
 *
 * raw の**送り主は署名から復元する**（secp256k1 の署名だけ）。試験が「誰が払ったことにするか」を決められると、
 * 上流の SDK の送り主の照合が、試験の与えた値を確かめるだけになってしまう。
 *
 * `eth_fillTransaction` は既定で**持つ**（本番の RPC と同じ。要求の transaction に `gas`・`maxFeePerGas`・`maxPriorityFeePerGas` を埋めて返す。
 * `docs/dynamic-gas-fee-design.md` §1.3）。`fillTransaction = false` にすると -32601 を返し、viem は見積りの RPC に落ちる。
 * `priorityFee = false` にすると `eth_maxPriorityFeePerGas` も無く、viem は `eth_gasPrice` に落ちる。チェーンも鍵も無い。
 */
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";

import { Address, Secp256k1 } from "ox";
import { TxEnvelopeTempo } from "ox/tempo";
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, getAddress, keccak256, type Hex } from "viem";
import { Abis } from "viem/tempo";

import type { TlsMaterial } from "../tls/generate.js";

export interface TransferSpec {
  readonly token: string;
  readonly from: string;
  readonly to: string;
  readonly amount: bigint;
  /** あれば TransferWithMemo も付く。 */
  readonly memo?: Hex | undefined;
}

export interface TempoRpc {
  readonly url: string;
  readonly port: number;
  /** TLS なしの URL（同じ状態を見る）。上流の fixture が検証に使う。TLS を指定しなければ `url` と同じ。 */
  readonly plainUrl: string;
  /**
   * 見積りの応答（手数料の上限の試験用）。`eth_fillTransaction` は `gas`・`maxFeePerGas = 2 × baseFeePerGas + priority`・`maxPriorityFeePerGas = priority` を返し
   * （実ノードの形）、`eth_maxPriorityFeePerGas` は `priority` を返す（ノードの提案。既定 1。試験で跳ねさせる）。
   */
  readonly quote: { gas: bigint; baseFeePerGas: bigint; priority: bigint };
  /** `eth_fillTransaction` を持つか（既定 true）。 */
  fillTransaction: boolean;
  /** 最新ブロックの時刻（秒）。既定は `undefined`（今までどおり 1）。関数なら読むたびに呼ぶ。 */
  blockTimestamp: number | (() => number) | undefined;
  /** 真なら `eth_getBlockByNumber` が失敗する（既定 false）。 */
  failBlock: boolean;
  /** `eth_maxPriorityFeePerGas` を持つか（既定 true）。 */
  priorityFee: boolean;
  /** `eth_fillTransaction` で受けた transaction（RPC の形のまま、順に）。 */
  readonly filled: Record<string, unknown>[];
  /** `eth_estimateGas` で受けた transaction（RPC の形のまま、順に）。 */
  readonly estimated: Record<string, unknown>[];
  /** 受けた RPC の method（順に）。 */
  readonly methods: string[];
  /** 送金の RPC で受けた raw transaction。 */
  readonly sentRaw: Hex[];
  /** 直近に受けた raw の送り主（署名から復元したもの）。 */
  readonly lastSender: string | undefined;
  /** `balanceOf` の応答（token → 残高）。既定は十分な額。 */
  readonly balances: Map<string, bigint>;
  /** 送金の RPC を失敗させる（成否不明の再現）。 */
  failSend: boolean;
  /** 受けた HTTP 要求の数、HTTP の状態コードの差し替え（再試行の試験用）、応答までの待ち。 */
  readonly http: { requests: number; status: number | undefined; delayMs: number };
  /** receipt を直接登録する。 */
  register(hash: Hex, transfers: readonly TransferSpec[], options?: { status?: "0x1" | "0x0"; from?: string }): void;
  close(): Promise<void>;
}

function logsOf(hash: Hex, transfers: readonly TransferSpec[]): unknown[] {
  const logs: unknown[] = [];
  const push = (address: string, topics: readonly Hex[], data: Hex): void => {
    logs.push({
      address,
      topics,
      data,
      logIndex: `0x${logs.length.toString(16)}`,
      blockNumber: "0x1",
      blockHash: `0x${"11".repeat(32)}`,
      transactionHash: hash,
      transactionIndex: "0x0",
      removed: false,
    });
  };
  for (const transfer of transfers) {
    const from = getAddress(transfer.from);
    const to = getAddress(transfer.to);
    const amount = encodeAbiParameters([{ type: "uint256" }], [transfer.amount]);
    push(transfer.token, encodeEventTopics({ abi: Abis.tip20, eventName: "Transfer", args: { from, to } }) as Hex[], amount);
    if (transfer.memo !== undefined) {
      push(transfer.token, encodeEventTopics({ abi: Abis.tip20, eventName: "TransferWithMemo", args: { from, to, memo: transfer.memo } }) as Hex[], amount);
    }
  }
  return logs;
}

export async function startTempoRpc(options: { chainId?: number; tls?: TlsMaterial } = {}): Promise<TempoRpc> {
  const chainId = options.chainId ?? 42_431;
  const receipts = new Map<string, unknown>();
  const methods: string[] = [];
  const sentRaw: Hex[] = [];
  const balances = new Map<string, bigint>();

  const state: { lastSender: string | undefined; failSend: boolean; fillTransaction: boolean; priorityFee: boolean; blockTimestamp: number | (() => number) | undefined; failBlock: boolean } = {
    blockTimestamp: undefined,
    failBlock: false,
    lastSender: undefined,
    failSend: false,
    fillTransaction: true,
    priorityFee: true,
  };
  const filled: Record<string, unknown>[] = [];
  const estimated: Record<string, unknown>[] = [];
  const httpState: { requests: number; status: number | undefined; delayMs: number } = { requests: 0, status: undefined, delayMs: 0 };
  const quote = { gas: 0xd412n, baseFeePerGas: 0x23c34600n, priority: 1n };

  /** raw の署名から送り主を復元する。secp256k1 以外・署名なしは例外。 */
  const signerOf = (raw: Hex): string => {
    const envelope = TxEnvelopeTempo.deserialize(raw as never) as { signature?: { type?: string; signature?: unknown } } & Record<string, unknown>;
    const { signature, ...unsigned } = envelope;
    if (signature === undefined || signature.type !== "secp256k1" || signature.signature === undefined) {
      throw new Error("fixture rpc only accepts secp256k1-signed transactions");
    }
    const publicKey = Secp256k1.recoverPublicKey({ payload: TxEnvelopeTempo.getSignPayload(unsigned as never), signature: signature.signature as never });
    return getAddress(Address.fromPublicKey(publicKey));
  };

  const register: TempoRpc["register"] = (hash, transfers, registerOptions = {}) => {
    receipts.set(hash.toLowerCase(), {
      status: registerOptions.status ?? "0x1",
      transactionHash: hash,
      transactionIndex: "0x0",
      blockHash: `0x${"11".repeat(32)}`,
      blockNumber: "0x1",
      from: getAddress(registerOptions.from ?? transfers[0]!.from),
      to: transfers[0]?.token ?? null,
      contractAddress: null,
      cumulativeGasUsed: "0xb65b",
      gasUsed: "0xb65b",
      effectiveGasPrice: "0x23c34601",
      logs: logsOf(hash, transfers),
      logsBloom: `0x${"00".repeat(256)}`,
      type: "0x76",
    });
  };

  /** raw の Tempo transaction を復号し、token 送金の call を取り出す。 */
  const transfersOf = (raw: Hex, sender: string): TransferSpec[] => {
    const envelope = TxEnvelopeTempo.deserialize(raw as never);
    const out: TransferSpec[] = [];
    for (const call of envelope.calls ?? []) {
      if (call.to === undefined || call.data === undefined) continue;
      try {
        const fn = decodeFunctionData({ abi: Abis.tip20, data: call.data });
        if (fn.functionName === "transfer" || fn.functionName === "transferWithMemo") {
          const args = fn.args as readonly unknown[];
          out.push({ token: call.to, from: sender, to: args[0] as string, amount: args[1] as bigint, memo: fn.functionName === "transferWithMemo" ? (args[2] as Hex) : undefined });
        }
      } catch {
        // token 送金でない call はログを作らない。
      }
    }
    return out;
  };

  const answer = (method: string, params: unknown[]): unknown => {
    switch (method) {
      case "eth_chainId":
        return `0x${chainId.toString(16)}`;
      case "eth_getTransactionCount":
        return "0x0";
      case "eth_estimateGas":
        estimated.push((params[0] ?? {}) as Record<string, unknown>);
        return `0x${quote.gas.toString(16)}`;
      case "eth_maxPriorityFeePerGas":
        if (!state.priorityFee) throw Object.assign(new Error("method not found"), { code: -32601 });
        return `0x${quote.priority.toString(16)}`;
      case "eth_fillTransaction": {
        if (!state.fillTransaction) throw Object.assign(new Error("method not found"), { code: -32601 });
        const request = (params[0] ?? {}) as Record<string, unknown>;
        filled.push(request);
        // 要求の欄をそのまま返し、手数料の欄だけ埋める（viem はこの応答の maxFeePerGas に 1.2 倍を掛ける）。
        const tx = {
          ...request,
          type: "0x76",
          gas: `0x${quote.gas.toString(16)}`,
          maxFeePerGas: `0x${(2n * quote.baseFeePerGas + quote.priority).toString(16)}`,
          maxPriorityFeePerGas: `0x${quote.priority.toString(16)}`,
          input: "0x",
          hash: `0x${"22".repeat(32)}`,
          blockHash: null,
          blockNumber: null,
          transactionIndex: null,
        };
        return { tx, raw: "0x" };
      }
      case "eth_gasPrice":
        return "0x23c34601";
      case "eth_getBlockByNumber": {
        if (state.failBlock) throw Object.assign(new Error("block unavailable"), { code: -32000 });
        const timestamp = typeof state.blockTimestamp === "function" ? state.blockTimestamp() : (state.blockTimestamp ?? 1);
        return { number: "0x1", baseFeePerGas: `0x${quote.baseFeePerGas.toString(16)}`, timestamp: `0x${timestamp.toString(16)}`, gasLimit: "0x1c9c380", transactions: [] };
      }
      case "eth_call": {
        // `balanceOf(address)` だけに答える。
        const to = String((params[0] as { to?: string } | undefined)?.to ?? "").toLowerCase();
        return encodeAbiParameters([{ type: "uint256" }], [balances.get(to) ?? 10n ** 12n]);
      }
      case "eth_sendRawTransactionSync":
      case "eth_sendRawTransaction": {
        const raw = params[0] as Hex;
        sentRaw.push(raw);
        if (state.failSend) throw new Error("fixture send failure");
        const hash = keccak256(raw);
        const sender = signerOf(raw);
        state.lastSender = sender;
        const transfers = transfersOf(raw, sender);
        if (transfers.length === 0) throw new Error("fixture rpc found no token transfer in the transaction");
        register(hash, transfers, { from: sender });
        return method === "eth_sendRawTransaction" ? hash : receipts.get(hash.toLowerCase());
      }
      case "eth_getTransactionReceipt":
        return receipts.get(String(params[0]).toLowerCase()) ?? null;
      default:
        throw Object.assign(new Error("method not found"), { code: -32601 });
    }
  };

  const handler = (request: http.IncomingMessage, response: http.ServerResponse): void => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      httpState.requests += 1;
      if (httpState.status !== undefined) {
        response.writeHead(httpState.status, { "content-type": "text/plain", "retry-after": "30" });
        response.end("unavailable");
        return;
      }
      let id: unknown = null;
      let payload: unknown;
      try {
        const call = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id?: unknown; method?: string; params?: unknown[] };
        id = call.id ?? null;
        methods.push(String(call.method));
        payload = { jsonrpc: "2.0", id, result: answer(String(call.method), call.params ?? []) };
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        payload = { jsonrpc: "2.0", id, error: { code: typeof code === "number" ? code : -32000, message: error instanceof Error ? error.message : "error" } };
      }
      const text = JSON.stringify(payload);
      const send = (): void => {
        response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
        response.end(text);
      };
      if (httpState.delayMs === 0) send();
      else setTimeout(send, httpState.delayMs);
    });
  };
  const plain = http.createServer(handler);
  await new Promise<void>((resolve) => plain.listen(0, "127.0.0.1", () => resolve()));
  const plainUrl = `http://127.0.0.1:${(plain.address() as AddressInfo).port}`;
  const server = options.tls === undefined ? plain : https.createServer({ key: options.tls.other.key, cert: options.tls.other.cert }, handler);
  if (server !== plain) await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: options.tls === undefined ? plainUrl : "https://other.test",
    port,
    plainUrl,
    quote,
    http: httpState,
    methods,
    sentRaw,
    balances,
    get lastSender(): string | undefined {
      return state.lastSender;
    },
    get failSend(): boolean {
      return state.failSend;
    },
    set failSend(value: boolean) {
      state.failSend = value;
    },
    get fillTransaction(): boolean {
      return state.fillTransaction;
    },
    set fillTransaction(value: boolean) {
      state.fillTransaction = value;
    },
    get blockTimestamp(): number | (() => number) | undefined {
      return state.blockTimestamp;
    },
    set blockTimestamp(value: number | (() => number) | undefined) {
      state.blockTimestamp = value;
    },
    get failBlock(): boolean {
      return state.failBlock;
    },
    set failBlock(value: boolean) {
      state.failBlock = value;
    },
    get priorityFee(): boolean {
      return state.priorityFee;
    },
    set priorityFee(value: boolean) {
      state.priorityFee = value;
    },
    filled,
    estimated,
    register,
    close: async () => {
      for (const each of new Set([server, plain])) {
        each.closeAllConnections();
        await new Promise<void>((resolve) => each.close(() => resolve()));
      }
    },
  };
}
