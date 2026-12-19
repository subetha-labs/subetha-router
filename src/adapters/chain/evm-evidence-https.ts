/**
 * Router の証拠の読み取り（`EvmEvidenceReader`）を、https の JSON-RPC の transport（`https-json-rpc.ts`）につなぐ所（タスク P-T14b の b3）。
 * 証拠の読み取りのふるまいは変えない: 読み手は今までどおり `EvidenceRpcTransport` を受け、許可の一覧・1 回の要求・期限・答えの形の検査は読み手のもの。
 * ここがするのは、transport の失敗を、読み手が知っている失敗の型に写すことだけ（大きすぎる答え → `response_too_large`、ほか → `transport_failed`）。
 *
 * **どの入口からも参照しない部品**（`https-json-rpc.ts` と同じ。`tests/unit/mainnet-real-connection-boundary.test.ts` が守る）。
 */
import { EvidenceResponseTooLargeError, EvidenceTransportError, type EvidenceRpcTransport } from "./evm-evidence-reader.js";
import { HttpsJsonRpcError, type HttpsJsonRpcTransport } from "./https-json-rpc.js";

/** `new EvmEvidenceReader({ transport: httpsEvidenceRpcTransport(rpc), … })` の形で使う。失敗の値は URL・答えの本文を持たない。 */
export function httpsEvidenceRpcTransport(rpc: HttpsJsonRpcTransport): EvidenceRpcTransport {
  const send = rpc.send.bind(rpc);
  return Object.freeze({
    async send(body: string, signal: AbortSignal): Promise<string> {
      try {
        return await send(body, signal);
      } catch (error) {
        if (error instanceof HttpsJsonRpcError && error.code === "response_too_large") throw new EvidenceResponseTooLargeError();
        throw new EvidenceTransportError(error instanceof HttpsJsonRpcError && error.code === "http_status" ? "http_status" : "transport_failed");
      }
    },
  });
}
