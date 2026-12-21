/**
 * 入口の門（タスク P-T14b の b4。レビュー 1 回目の後）: 買い手が届く loopback の口。**許しを持つ試みの買い手の要求だけ**を、後ろの入口
 * （`tools/remote-mcp.ts` の起動側。別の loopback の port）へ渡す。ほかは、Router に届く前に、ここで断る。
 *
 * - 開いている試みが無い間は、全ての要求を断る（未決が残る間・試みと試みの間・照らし合わせだけの起動）。
 * - 開いている試みの要求は、**method が GET・path がその試みの注文の path ちょうど**（注文の値と、範囲の上流の URL ちょうど。query なし）で、
 *   **払う前の要求 1 回**と**払う要求 1 回**だけ通る。2 回目（重ねた要求）は断る。
 * - 払う要求は、払いの値（x402 の `authorization`）の払い手・受取先・額が、その試みのもの（範囲の買い手・この口の受取先・買い手の払う額）で
 *   あること。別の払い手（2 人目の買い手）は断る。
 * - 断った要求は、後ろへ 1 バイトも送らない。答えは決まった形だけ（`{"error":"live_gate","code":…}`）。要求の値は記録に出さない。
 *
 * 後ろの入口の port は loopback で、知らせない。そこへ直接に届く手元のプロセスは門を通らないが、署名と送信は、子の中の許しの検査
 * （`permit.ts`）が数を守る（門は「どの要求が Router に届くか」を、許しは「何回署名・送信できるか」を守る）。
 */
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { LiveRefusal } from "./refusal.js";

export interface LiveGateAdmission {
  readonly attempt: string;
  /** 通す path ちょうど（`liveEntryPathOf`）。 */
  readonly path: string;
  /** 払い手（買い手）・受取先・額。 */
  readonly payer: string;
  readonly payTo: string;
  readonly amount: string;
}

export interface LiveGate {
  readonly port: number;
  readonly url: string;
  /** 1 つの試みに門を開ける（開いている試みがあれば拒む）。 */
  admit(admission: LiveGateAdmission): void;
  /** その試みの門を閉じる。 */
  close(attempt: string): void;
  /** 開いている試みの id。 */
  admitted(): string | undefined;
  /**
   * その試みの、後ろへ渡した要求が済むのを待つ（門を閉じた後に呼ぶ）。
   * - `settled`: 渡した要求は全て、後ろの答えを買い手へ返し終えた（渡した要求が無い時も）。
   * - `interrupted`: 途中で切れた要求があった（買い手が切った・後ろとの接続が切れた）。後ろの入口が、その後に何をしたかは、門からは分からない。
   * - `timeout`: `timeoutMs` の内に済まなかった。残っている要求は、ここで切る（買い手には答えが届かない）。
   */
  settled(attempt: string, timeoutMs: number): Promise<LiveGateBarrier>;
  stop(): Promise<void>;
}

export type LiveGateBarrier = "settled" | "interrupted" | "timeout";

/** 注文の入口の path: 注文の値（64 桁の hex）と、上流の URL ちょうど（base64url）。 */
export function liveEntryPathOf(orderId: string, upstreamUrl: string): string {
  return `/x402/v1/handover/usdc/${orderId}/${Buffer.from(upstreamUrl, "utf8").toString("base64url")}`;
}

const PAYMENT_HEADERS = ["payment-signature", "x-payment"];

/** 払いの値から、払い手・受取先・額を読む（読めなければ `undefined`）。 */
function authorizationOf(header: string): { readonly from: string; readonly to: string; readonly value: string } | undefined {
  try {
    const decoded = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as { payload?: { authorization?: Record<string, unknown> } };
    const authorization = decoded.payload?.authorization;
    if (authorization === undefined || authorization === null) return undefined;
    const { from, to, value } = authorization;
    if (typeof from !== "string" || typeof to !== "string" || typeof value !== "string") return undefined;
    return { from: from.toLowerCase(), to: to.toLowerCase(), value };
  } catch {
    return undefined;
  }
}

export async function startLiveGate(input: { readonly port: number; readonly innerPort: number }): Promise<LiveGate> {
  let open: { readonly admission: LiveGateAdmission; quoteLeft: number; paidLeft: number } | undefined;
  /** 試みごとの、後ろへ渡した要求（済んでいないものを切る手続き）と、途中で切れた要求があったか。 */
  const flights = new Map<string, { readonly cut: Set<() => void>; interrupted: boolean; waiters: (() => void)[] }>();
  const flightOf = (attempt: string): { readonly cut: Set<() => void>; interrupted: boolean; waiters: (() => void)[] } => {
    let flight = flights.get(attempt);
    if (flight === undefined) {
      flight = { cut: new Set(), interrupted: false, waiters: [] };
      flights.set(attempt, flight);
    }
    return flight;
  };

  const refuseWith = (res: ServerResponse, status: number, code: string): void => {
    res.writeHead(status, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({ error: "live_gate", code }));
  };

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    // 判定は同期（判定と「1 回を使う」の間に、別の要求は入らない）。
    const current = open;
    if (current === undefined) return refuseWith(res, 503, "closed");
    if (req.method !== "GET") return refuseWith(res, 405, "method");
    if (req.url !== current.admission.path) return refuseWith(res, 403, "url");
    const payments = PAYMENT_HEADERS.map((name) => req.headers[name]).filter((value) => value !== undefined);
    if (payments.length === 0) {
      if (current.quoteLeft < 1) return refuseWith(res, 409, "duplicate");
      current.quoteLeft -= 1;
    } else {
      const header = payments[0];
      const authorization = payments.length === 1 && typeof header === "string" ? authorizationOf(header) : undefined;
      if (authorization === undefined) return refuseWith(res, 400, "payment_malformed");
      if (authorization.from !== current.admission.payer.toLowerCase() || authorization.to !== current.admission.payTo.toLowerCase() || authorization.value !== current.admission.amount) return refuseWith(res, 403, "payer");
      if (current.paidLeft < 1) return refuseWith(res, 409, "duplicate");
      current.paidLeft -= 1;
    }
    // 後ろの入口へ、そのまま渡す（loopback）。渡した要求は、答えを買い手へ返し終える（か、切れる）まで「済んでいない」。
    const flight = flightOf(current.admission.attempt);
    let complete = false;
    let over = false;
    const done = (): void => {
      if (over) return;
      over = true;
      flight.cut.delete(cut);
      if (!complete) flight.interrupted = true;
      if (flight.cut.size === 0) for (const wake of flight.waiters.splice(0)) wake();
    };
    const forward = httpRequest({ host: "127.0.0.1", port: input.innerPort, method: "GET", path: req.url, headers: req.headers }, (inner) => {
      res.writeHead(inner.statusCode ?? 502, inner.headers);
      let ended = false;
      inner.on("end", () => {
        ended = true;
        complete = true;
      });
      // 後ろの答えが、終わる前に切れた（error・aborted・end の前の close）: 答えを返し終えていない。
      // 買い手との接続を閉じる（`res` の close が `done` を呼び、`complete` でないので `interrupted` になる）。
      const broken = (): void => {
        if (ended) return;
        complete = false;
        res.destroy();
      };
      inner.on("error", broken);
      inner.on("aborted", broken);
      inner.on("close", broken);
      inner.pipe(res);
    });
    const cut = (): void => {
      forward.destroy();
      res.destroy();
    };
    flight.cut.add(cut);
    forward.on("error", () => {
      if (!res.headersSent) refuseWith(res, 502, "inner_unavailable");
      else res.destroy();
    });
    // 買い手との接続が閉じた時（答えを返し終えた後か、途中で切れた時）に「済んだ」とする。
    res.on("close", () => {
      if (!res.writableFinished) complete = false;
      forward.destroy();
      done();
    });
    forward.end();
  };

  const server = createServer(handle);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    // listen する先は loopback だけ（選べない）。
    server.listen(input.port, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${String(port)}`,
    admit(admission) {
      if (open !== undefined) throw new LiveRefusal("attempt", "busy");
      open = { admission, quoteLeft: 1, paidLeft: 1 };
    },
    close(attempt) {
      if (open?.admission.attempt === attempt) open = undefined;
    },
    admitted: () => open?.admission.attempt,
    async settled(attempt, timeoutMs) {
      const flight = flights.get(attempt);
      if (flight === undefined) return "settled";
      let timedOut = false;
      if (flight.cut.size > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            timedOut = true;
            // 残っている要求を切る（切れた要求は `done` を通って、待ちを起こす）。
            for (const cut of [...flight.cut]) cut();
            resolve();
          }, timeoutMs);
          flight.waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
      flights.delete(attempt);
      return timedOut ? "timeout" : flight.interrupted ? "interrupted" : "settled";
    },
    stop: () =>
      new Promise<void>((resolve) => {
        open = undefined;
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
