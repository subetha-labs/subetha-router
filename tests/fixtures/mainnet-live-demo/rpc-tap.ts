/**
 * 合成の chain の口の手前に置く、loopback の http の中継（**試験専用**。タスク P-T14b の b5）。https の口（`mainnet-shape-https-front.ts`）と
 * 合成の chain の間に入り、試験が渡す関数で JSON-RPC の答えを書き換える（既定は書き換えない）。
 * 使いみち: 「証拠が食い違う」「実費が予約を越える」場合を、合成の chain の部品を変えずに作る。全ての読み手（Router の子・facilitator の子・
 * 入口の照らし合わせ）が同じ書き換えを見る。本物の RPC は無い。
 */
import http from "node:http";

export interface RpcCall {
  readonly method: string;
  readonly params: unknown[];
}

export interface RpcTap {
  readonly url: string;
  /** 答え（`result` の値）を書き換える。`undefined` を返したら、そのまま。 */
  rewrite: ((call: RpcCall, result: unknown) => unknown) | undefined;
  /**
   * 合成の chain に無い方法に、ここで答える（`result` の値。`undefined` なら chain へ渡す）。既定は `eth_estimateGas` → `estimateGas` の値
   * （本物の node の口。合成の chain は持たない）。
   */
  answer: ((call: RpcCall) => unknown) | undefined;
  /** `eth_estimateGas` の答え（既定 80,000。`undefined` にすると、node の error で答える）。 */
  estimateGas: bigint | undefined;
  /** 通った要求（方法の名前。順に）。 */
  readonly methods: string[];
  close(): Promise<void>;
}

export async function startRpcTap(upstreamUrl: string): Promise<RpcTap> {
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString("utf8");
        try {
          const call = JSON.parse(body) as RpcCall & { id: unknown };
          if (typeof call.method === "string") {
            if (call.method === "eth_estimateGas" && tap.estimateGas === undefined) {
              tap.methods.push(call.method);
              response.writeHead(200, { "content-type": "application/json" });
              return void response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, error: { code: -32000, message: "execution reverted" } }));
            }
            const own = tap.answer?.(call);
            if (own !== undefined) {
              tap.methods.push(call.method);
              response.writeHead(200, { "content-type": "application/json" });
              return void response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result: own }));
            }
          }
        } catch {
          // JSON でない要求は、下でそのまま渡す。
        }
        const upstream = await fetch(`${upstreamUrl}${request.url === "/" ? "" : (request.url ?? "")}`, { method: "POST", headers: { "content-type": "application/json" }, body });
        let text = await upstream.text();
        try {
          const call = JSON.parse(body) as RpcCall;
          tap.methods.push(call.method);
          const answer = JSON.parse(text) as { result?: unknown };
          if (tap.rewrite !== undefined && answer.result !== undefined) {
            const replaced = tap.rewrite(call, answer.result);
            if (replaced !== undefined) text = JSON.stringify({ ...answer, result: replaced });
          }
        } catch {
          // JSON-RPC でない要求（`/include`）は、そのまま渡す。
        }
        response.writeHead(upstream.status, { "content-type": "application/json" });
        response.end(text);
      })().catch(() => {
        // 上の口が答えない（試験が止めている）: こちらも答えずに切る。
        response.destroy();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const tap: RpcTap = {
    url: `http://127.0.0.1:${String((server.address() as { port: number }).port)}`,
    rewrite: undefined,
    answer: (call) => (call.method === "eth_estimateGas" && tap.estimateGas !== undefined ? `0x${tap.estimateGas.toString(16)}` : undefined),
    estimateGas: 80_000n,
    methods: [],
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  return tap;
}
