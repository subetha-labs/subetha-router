/**
 * 確かめる合成の chain（`mainnet-shape-chain-server.ts`。loopback の http）の前に立つ、loopback の https の口（**試験専用**。タスク P-T14b の b3）。
 * 本物の接続の部品（https の JSON-RPC の transport と、facilitator の本物の chain の読み取り）を、本物の RPC に触れずに通すために使う。
 *
 * - 証明書は試験の CA が署名したもの（`tests/fixtures/tls/generate.ts`。実行時に作る）。
 * - 届いた要求を 1 つずつ数え（HTTP の要求の数と、方法ごとの一覧）、決まった方法だけ自分で答え、ほかは合成の chain へそのまま渡す。
 * - 自分で答えるもの（合成の chain に無い、本物の node と token の口）:
 *   - `eth_getCode`: token には code がある。ほかは空。
 *   - `eth_maxPriorityFeePerGas` と、block の `baseFeePerGas`（合成の chain の block に足す）。
 *   - token への `transferWithAuthorization` の `eth_call`（SDK の verify の simulate）: **確かめる**。署名が token の domain（名前・版・chain id・
 *     contract）で `from` に戻ること、頭の block の時刻が `validAfter < 時刻 < validBefore`、authorization が未使用、残高が足りること。違えば revert。
 *   - Multicall3 の `tryAggregate`（SDK の simulate の失敗の診断）: token の `balanceOf`・`name`・`version`・`authorizationState`。
 * - `mode` で口の落ち方を変える（`"status_500"`・`"drop"` = 要求を読んだ後に接続を切る）。
 * 本物の RPC・本物の鍵・資金は無い。`src/`・`tools/` はこの module を使わない。
 */
import https from "node:https";

import { decodeFunctionData, encodeFunctionResult, parseAbi, recoverTypedDataAddress, serializeSignature, toFunctionSelector, type Hex } from "viem";

import { STUB_IMPLEMENTATION, STUB_IMPLEMENTATION_CODE, STUB_PROXY_CODE, type StubChain } from "./chain-rpc.js";

const TOKEN_ABI = parseAbi([
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
  "function balanceOf(address account) view returns (uint256)",
  "function name() view returns (string)",
  "function version() view returns (string)",
  "function authorizationState(address authorizer, bytes32 nonce) view returns (bool)",
]);
const MULTICALL_ABI = parseAbi(["struct Call { address target; bytes callData; }", "struct Result { bool success; bytes returnData; }", "function tryAggregate(bool requireSuccess, Call[] calls) returns (Result[] returnData)"]);
export const MULTICALL3 = "0xca11bde05977b3631167028862be2a173976ca11";
const SELECTOR_AUTHORIZATION_STATE = toFunctionSelector("authorizationState(address,bytes32)").toLowerCase();
const SELECTOR_DOMAIN_SEPARATOR = toFunctionSelector("DOMAIN_SEPARATOR()").toLowerCase();

const AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

export interface HttpsFrontOptions {
  readonly tls: { readonly key: Buffer; readonly cert: Buffer };
  /** 合成の chain の口（`http://127.0.0.1:<port>`）。 */
  readonly upstreamUrl: string;
  readonly chain: StubChain;
  readonly token: { readonly chainId: number; readonly address: string; readonly name: string; readonly version: string };
}

export interface HttpsFront {
  readonly port: number;
  /** 届いた HTTP の要求の数。 */
  requests(): number;
  /** 届いた JSON-RPC の方法（順に）。 */
  readonly methods: string[];
  /** 届いた要求の path（query を含む）。 */
  readonly paths: string[];
  /** 口の落ち方（既定は `"ok"`）。 */
  mode: "ok" | "status_500" | "drop";
  baseFeePerGas: bigint;
  priorityFeePerGas: bigint;
  /** token の残高（既定は十分に大きい値）。 */
  tokenBalanceOf: (address: string) => bigint;
  /** simulate の revert の時に、答えの `error.data` に入れる値（既定は無し）。 */
  revertData: string | undefined;
  close(): Promise<void>;
}

export async function startHttpsFront(options: HttpsFrontOptions): Promise<HttpsFront> {
  const token = options.token.address.toLowerCase();
  let requests = 0;
  const usedKey = (from: string, nonce: string): string => `${from.toLowerCase()}|${nonce.toLowerCase()}`;
  const isUsed = (from: string, nonce: string): boolean => options.chain.head().state.used.has(usedKey(from, nonce));

  /** token の 1 つの呼び出し（返り値の data か、revert）。 */
  const tokenCall = async (data: Hex): Promise<{ readonly ok: true; readonly data: Hex } | { readonly ok: false; readonly message: string }> => {
    let decoded: ReturnType<typeof decodeFunctionData<typeof TOKEN_ABI>>;
    try {
      decoded = decodeFunctionData({ abi: TOKEN_ABI, data });
    } catch {
      return { ok: false, message: "execution reverted" };
    }
    switch (decoded.functionName) {
      case "balanceOf":
        return { ok: true, data: encodeFunctionResult({ abi: TOKEN_ABI, functionName: "balanceOf", result: front.tokenBalanceOf(decoded.args[0]) }) };
      case "name":
        return { ok: true, data: encodeFunctionResult({ abi: TOKEN_ABI, functionName: "name", result: options.token.name }) };
      case "version":
        return { ok: true, data: encodeFunctionResult({ abi: TOKEN_ABI, functionName: "version", result: options.token.version }) };
      case "authorizationState":
        return { ok: true, data: encodeFunctionResult({ abi: TOKEN_ABI, functionName: "authorizationState", result: isUsed(decoded.args[0], decoded.args[1]) }) };
      case "transferWithAuthorization": {
        const [from, to, value, validAfter, validBefore, nonce, v, r, s] = decoded.args;
        if (v !== 27 && v !== 28) return { ok: false, message: "execution reverted: ECRecover: invalid signature 'v' value" };
        const signedBy = await recoverTypedDataAddress({
          domain: { name: options.token.name, version: options.token.version, chainId: options.token.chainId, verifyingContract: options.token.address as Hex },
          types: AUTHORIZATION_TYPES,
          primaryType: "TransferWithAuthorization",
          message: { from, to, value, validAfter, validBefore, nonce },
          signature: serializeSignature({ r, s, v: BigInt(v) }),
        }).catch(() => undefined);
        const now = options.chain.head().timestamp;
        if (!(validAfter < now)) return { ok: false, message: "execution reverted: FiatTokenV2: authorization is not yet valid" };
        if (!(now < validBefore)) return { ok: false, message: "execution reverted: FiatTokenV2: authorization is expired" };
        if (isUsed(from, nonce)) return { ok: false, message: "execution reverted: FiatTokenV2: authorization is used or canceled" };
        if (signedBy?.toLowerCase() !== from.toLowerCase()) return { ok: false, message: "execution reverted: FiatTokenV2: invalid signature" };
        if (front.tokenBalanceOf(from) < value) return { ok: false, message: "execution reverted: ERC20: transfer amount exceeds balance" };
        return { ok: true, data: "0x" };
      }
    }
  };

  /** 自分で答える方法。`undefined` なら合成の chain へ渡す。 */
  const own = async (request: { readonly id: unknown; readonly method: string; readonly params: unknown[] }): Promise<string | undefined> => {
    const result = (value: unknown): string => JSON.stringify({ jsonrpc: "2.0", id: request.id, result: value });
    const revert = (message: string): string => JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: 3, message, ...(front.revertData === undefined ? {} : { data: front.revertData }) } });
    switch (request.method) {
      case "eth_getCode":
        // 実装の code は、合成の chain と同じ値（証拠の読み取りの起動の確かめが、この入口を通っても合うように）。
        return result(String(request.params[0]).toLowerCase() === token ? STUB_PROXY_CODE : String(request.params[0]).toLowerCase() === STUB_IMPLEMENTATION ? STUB_IMPLEMENTATION_CODE : "0x");
      case "eth_maxPriorityFeePerGas":
        return result(`0x${front.priorityFeePerGas.toString(16)}`);
      case "eth_call": {
        const call = request.params[0] as { to?: string; data?: string };
        const to = String(call.to).toLowerCase();
        const data = String(call.data) as Hex;
        if (to === token && !data.toLowerCase().startsWith(SELECTOR_AUTHORIZATION_STATE) && data.toLowerCase() !== SELECTOR_DOMAIN_SEPARATOR) {
          // `authorizationState` と `DOMAIN_SEPARATOR()` は合成の chain が答える（block に固定した読み取りを含む）。
          const answer = await tokenCall(data);
          return answer.ok ? result(answer.data) : revert(answer.message);
        }
        if (to === MULTICALL3) {
          const decoded = decodeFunctionData({ abi: MULTICALL_ABI, data });
          const answers: { success: boolean; returnData: Hex }[] = [];
          for (const inner of decoded.args[1]) {
            const answer = inner.target.toLowerCase() === token ? await tokenCall(inner.callData) : ({ ok: false, message: "" } as const);
            answers.push(answer.ok ? { success: true, returnData: answer.data } : { success: false, returnData: "0x" });
          }
          return result(encodeFunctionResult({ abi: MULTICALL_ABI, functionName: "tryAggregate", result: answers }));
        }
        return undefined;
      }
      default:
        return undefined;
    }
  };

  const server = https.createServer({ key: options.tls.key, cert: options.tls.cert }, (request, response) => {
    requests += 1;
    front.paths.push(request.url ?? "");
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const parsed = JSON.parse(body) as { id: unknown; method: string; params: unknown[] };
        front.methods.push(parsed.method);
        if (front.mode === "drop") return void request.socket.destroy();
        if (front.mode === "status_500") {
          response.writeHead(500, { "content-type": "text/plain" });
          return void response.end("FRONT-BODY-MARKER upstream failure");
        }
        let text = await own(parsed);
        if (text === undefined) {
          const upstream = await fetch(options.upstreamUrl, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(10_000) });
          text = await upstream.text();
          if (parsed.method === "eth_getBlockByNumber" || parsed.method === "eth_getBlockByHash") {
            const answer = JSON.parse(text) as { result?: Record<string, unknown> | null };
            if (answer.result !== null && answer.result !== undefined && answer.result["baseFeePerGas"] === undefined) {
              answer.result["baseFeePerGas"] = `0x${front.baseFeePerGas.toString(16)}`;
              text = JSON.stringify(answer);
            }
          }
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(text);
      })().catch(() => {
        if (!response.headersSent) response.writeHead(500);
        response.end();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const front: HttpsFront = {
    port: (server.address() as { port: number }).port,
    requests: () => requests,
    methods: [],
    paths: [],
    mode: "ok",
    baseFeePerGas: 5_000_000n,
    priorityFeePerGas: 1_000_000n,
    tokenBalanceOf: () => 1_000_000_000_000n,
    revertData: undefined,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return front;
}
