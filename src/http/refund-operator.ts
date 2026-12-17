/**
 * 返金の運用者の口（`docs/refund-design.md` §7.1）。
 *
 * - `127.0.0.1` の専用の port にだけ立てる。公開の listener には載せない（proxy やトンネルでこの port を外へ出さない）。
 * - 認証は `Authorization: Bearer <ROUTER_REFUND_OPERATOR_TOKEN>`（32 バイト以上。定数時間で比べる）。
 * - この口は鍵を持たず、送金もしない。書くのは返金の行だけ（判定と追記は store の同じ queue の中）。印のある journal の配備では、運用者の示した取引での
 *   見届け（`reconcile`）も受ける: 行を書くのは core の見届け（chain を読んで確かめた時だけ。示された値は手がかり）。
 * - 応答に credential・`ownerKey` は出さない（core の口が返す値だけ）。
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { HandoverOperatorResolution } from "../core/handover-types.js";
import type { RefundAccess } from "../core/orchestrator.js";

export const REFUND_OPERATOR_HOST = "127.0.0.1";
/** 運用者が示した取引での見届けの道（タスク P-T5c）。 */
export const HANDOVER_RECONCILE_PATH = "/operator/handover/reconcile";
export const REFUND_OPERATOR_TOKEN_MIN_BYTES = 32;
export const REFUND_OPERATOR_BODY_MAX_BYTES = 16 * 1024;

export interface RefundOperatorOptions {
  readonly refunds: Pick<RefundAccess, "policy" | "plan" | "signed" | "sent" | "cancel" | "list" | "candidates">;
  readonly token: string;
  /** `0` は空いている port（試験用）。 */
  readonly port: number;
  /**
   * 印のある journal の配備だけ（タスク P-T5c）: 運用者が示した取引の hash での見届け（`POST /operator/handover/reconcile`、本文 `{paymentId, txRef}`）。
   * Router が読んで確かめ、示された値は手がかりとしてだけ使う。無ければ、この道は 404。
   */
  readonly reconcile?: (paymentId: string, txRef: string) => Promise<HandoverOperatorResolution>;
}

export interface RefundOperatorServer {
  readonly port: number;
  stopListening(): void;
  close(): Promise<void>;
}

const digestOf = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

function send(response: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text, "utf8"), "cache-control": "no-store" });
  response.end(text);
}

/** 本文を上限つきで読む。上限を超えたら `undefined`（残りは読まない）。 */
async function readBody(request: IncomingMessage): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = chunk as Buffer;
    size += bytes.length;
    if (size > REFUND_OPERATOR_BODY_MAX_BYTES) return undefined;
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function objectOf(bytes: Buffer): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(bytes.toString("utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** 知らない欄は拒否する（書き間違いを黙って捨てない）。 */
function onlyKeys(body: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(body).every((key) => allowed.includes(key));
}

const PLAN_KEYS = ["inboundKey", "paymentId", "to", "amount", "asset", "network", "reason", "evidence", "manualClaim"] as const;

export async function startRefundOperator(options: RefundOperatorOptions): Promise<RefundOperatorServer> {
  const { refunds, token } = options;
  if (refunds.policy() !== "manual") throw new Error("refund operator listener requires router.refunds.policy \"manual\"");
  if (typeof token !== "string" || Buffer.byteLength(token, "utf8") < REFUND_OPERATOR_TOKEN_MIN_BYTES) {
    throw new Error(`refund operator token must be at least ${REFUND_OPERATOR_TOKEN_MIN_BYTES} bytes`);
  }
  const expected = digestOf(token);

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    // ブラウザからの要求は受けない（この口は運用者の道具だけが使う）。
    if (request.headers.origin !== undefined) return send(response, 403, { error: "forbidden" });
    const header = request.headers.authorization;
    const presented = typeof header === "string" && header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
    if (!timingSafeEqual(digestOf(presented), expected)) return send(response, 401, { error: "unauthorized" });

    const path = (request.url ?? "").split("?")[0];
    if (request.method === "GET" && path === "/operator/refunds/candidates") {
      return send(response, 200, { candidates: refunds.candidates(), refunds: refunds.list() });
    }
    if (request.method === "POST" && path === HANDOVER_RECONCILE_PATH && options.reconcile !== undefined) {
      const bytes = await readBody(request);
      if (bytes === undefined) {
        response.setHeader("connection", "close");
        return send(response, 413, { error: "body_too_large" });
      }
      const body = objectOf(bytes);
      // 欄は 2 つだけ。hash の形は core も確かめる（ここでは文字列であること）。
      if (body === undefined || !onlyKeys(body, ["paymentId", "txRef"]) || typeof body["paymentId"] !== "string" || typeof body["txRef"] !== "string") return send(response, 400, { error: "malformed" });
      const resolution = await options.reconcile(body["paymentId"], body["txRef"]);
      // 結果は固定の語だけ（hash・値を返さない）。
      return send(response, resolution.ok ? 200 : 409, resolution);
    }
    if (request.method !== "POST" || (path !== "/operator/refunds/plan" && path !== "/operator/refunds/signed" && path !== "/operator/refunds/sent" && path !== "/operator/refunds/cancel")) {
      return send(response, 404, { error: "not_found" });
    }
    const bytes = await readBody(request);
    if (bytes === undefined) {
      response.setHeader("connection", "close");
      return send(response, 413, { error: "body_too_large" });
    }
    const body = objectOf(bytes);
    if (body === undefined) return send(response, 400, { error: "malformed" });

    let result: { readonly ok: boolean };
    if (path === "/operator/refunds/plan") {
      if (!onlyKeys(body, PLAN_KEYS)) return send(response, 400, { error: "malformed" });
      result = await refunds.plan(body as unknown as Parameters<RefundAccess["plan"]>[0]);
    } else if (path === "/operator/refunds/signed") {
      if (!onlyKeys(body, ["refundId"]) || typeof body["refundId"] !== "string") return send(response, 400, { error: "malformed" });
      result = await refunds.signed(body["refundId"]);
    } else if (path === "/operator/refunds/sent") {
      if (!onlyKeys(body, ["refundId", "txRef"]) || typeof body["refundId"] !== "string") return send(response, 400, { error: "malformed" });
      result = await refunds.sent(body["refundId"], body["txRef"]);
    } else {
      if (!onlyKeys(body, ["refundId", "evidence"]) || typeof body["refundId"] !== "string") return send(response, 400, { error: "malformed" });
      result = await refunds.cancel(body["refundId"], body["evidence"]);
    }
    // 拒否は 409（行は 1 バイトも書いていない）。理由は固定の語。
    return send(response, result.ok ? 200 : 409, result);
  };

  const server = createServer((request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) send(response, 500, { error: "internal" });
      else response.destroy();
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 15_000;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, REFUND_OPERATOR_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  const port = address !== null && typeof address === "object" ? address.port : options.port;
  return {
    port,
    stopListening(): void {
      server.close();
    },
    close(): Promise<void> {
      return new Promise((resolve) => {
        // 進行中の要求（行の追記）は終わるまで待つ。空いている接続だけ切る。
        server.close(() => resolve());
        server.closeIdleConnections();
      });
    },
  };
}
