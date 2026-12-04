/**
 * 公開の入口の credential handover の経路（`src/mcp/x402-proxy.ts`。`docs/handover-hosted-enable.md` §4、AC-3〜AC-5）。
 * 偽の子（loopback の HTTP server）を相手に、形の検査・転送するヘッダー・口を出さないときの 404・毎分の数（標準の route とは別）・記録にパスが出ないことを確かめる。
 */
import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, expect, test } from "vitest";

import { createMcpIngress } from "../../src/mcp/ingress.js";
import { createX402Proxy, DEFAULT_X402_PROXY_LIMITS, isHandoverProxyPath, X402_PROXY_HANDOVER_TARGET_MAX_CHARS, type X402ProxyLimits } from "../../src/mcp/x402-proxy.js";
import { HANDOVER_TARGET_MAX_BYTES } from "../../src/http/handover-entry.js";

const ROUTE_PATH = "/x402/v1/routes/r1/resource";
const DESCRIPTION = "/x402/v1/handover";
/** 記録・応答に出てはならない値（注文の値と、上流の URL の符号化）。 */
const ORDER = "0123456789abcdef".repeat(4);
const UPSTREAM = "https://canary-provider.example/v1/paid?secret=canary-query-value";
const TARGET = Buffer.from(UPSTREAM, "utf8").toString("base64url");
const ORDER_PATH = `${DESCRIPTION}/zusdc/${ORDER}/${TARGET}`;

type ChildHandler = (request: http.IncomingMessage, response: http.ServerResponse) => void;
interface Seen { method: string; url: string; headers: http.IncomingHttpHeaders }

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
async function listen(server: http.Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const ok: ChildHandler = (_request, response) => {
  const text = JSON.stringify({ ok: true });
  response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(text), "x-router-payment-id": "p-1", "x-internal": "must-not-leak" });
  response.end(text);
};
async function setup(handler: ChildHandler = ok, options: { limits?: Partial<X402ProxyLimits>; pays?: readonly string[] | null } = {}) {
  const seen: Seen[] = [];
  const notes: string[] = [];
  const child = http.createServer((request, response) => {
    seen.push({ method: request.method ?? "", url: request.url ?? "", headers: request.headers });
    handler(request, response);
  });
  const childBaseUrl = await listen(child);
  const pays = options.pays === undefined ? ["zusdc"] : options.pays;
  const proxy = createX402Proxy({
    routeIds: ["r1"],
    ...(pays === null ? {} : { handover: { pays } }),
    childBaseUrl,
    principalId: "judge",
    token: "public",
    sourceOf: (request) => `addr:${request.socket.remoteAddress ?? ""}`,
    limits: { ...DEFAULT_X402_PROXY_LIMITS, ...options.limits },
    note: (message) => notes.push(message),
  });
  const mcpCalls: string[] = [];
  const ingress = createMcpIngress({
    note: (message) => notes.push(message),
    handle: async (request, response) => {
      mcpCalls.push(request.url ?? "");
      response.writeHead(200, { "content-type": "application/json" });
      response.end("{}");
    },
    x402Proxy: proxy,
  });
  const baseUrl = await listen(ingress);
  return { baseUrl, seen, notes, mcpCalls };
}
function get(baseUrl: string, path: string, headers: http.OutgoingHttpHeaders = {}, method = "GET", body?: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const request = http.request(`${baseUrl}${path}`, { method, headers }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
      response.on("error", reject);
    });
    request.on("error", reject);
    request.end(body);
  });
}
/** 生の request line（fetch・http.request は正規化するので、細工したパスは socket で送る）。 */
function raw(baseUrl: string, requestLine: string): Promise<string> {
  const { port } = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), "127.0.0.1", () => socket.write(`${requestLine}\r\nHost: evil.example\r\nConnection: close\r\n\r\n`));
    let text = "";
    socket.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
    socket.on("end", () => resolve(text));
    socket.on("error", reject);
  });
}

test("説明と注文のパスを、同じパスのまま子へ渡す。子へは組み立てたヘッダーだけ（買い手のヘッダーは渡さない）。返すヘッダーは allowlist だけ", async () => {
  const h = await setup();
  const description = await get(h.baseUrl, DESCRIPTION);
  expect(description.status).toBe(200);
  const order = await get(h.baseUrl, ORDER_PATH, { "x-router-principal": "attacker", authorization: "Bearer stolen", "x-router-source": "fwd:203.0.113.9", "x-router-owner-key": "nope", cookie: "a=b" });
  expect(order.status).toBe(200);
  expect(h.seen.map((s) => [s.method, s.url])).toEqual([["GET", DESCRIPTION], ["GET", ORDER_PATH]]);
  for (const s of h.seen) {
    expect(Object.keys(s.headers).sort()).toEqual(["authorization", "connection", "host", "x-router-principal", "x-router-source"]);
    expect([s.headers["x-router-principal"], s.headers["authorization"], s.headers["x-router-source"]]).toEqual(["judge", "Bearer public", "addr:127.0.0.1"]);
  }
  expect(order.headers["x-router-payment-id"]).toBe("p-1");
  expect(order.headers["x-internal"]).toBeUndefined();
  expect(h.mcpCalls).toEqual([]);
});

test("`PAYMENT-SIGNATURE` は 1 つだけ子へ渡す。`X-PAYMENT`・2 つの署名・空の署名・大きすぎる署名は 400 で、子へ届かない", async () => {
  const h = await setup(ok, { limits: { maxSignatureBytes: 64 } });
  expect((await get(h.baseUrl, ORDER_PATH, { "PAYMENT-SIGNATURE": "c2lnbmVk" })).status).toBe(200);
  expect(h.seen[0]!.headers["payment-signature"]).toBe("c2lnbmVk");
  expect((await get(h.baseUrl, ORDER_PATH, { "X-PAYMENT": "legacy" })).status).toBe(400);
  expect((await get(h.baseUrl, ORDER_PATH, { "PAYMENT-SIGNATURE": ["a", "b"] })).status).toBe(400);
  expect((await get(h.baseUrl, ORDER_PATH, { "PAYMENT-SIGNATURE": "x".repeat(65) })).status).toBe(400);
  expect(h.seen).toHaveLength(1);
});

test("署名付きの要求への子の 402・`PAYMENT-REQUIRED` は公開の応答にしない（502 `result_unknown`。challenge なし）。署名なしの 402 はそのまま返す", async () => {
  const challenge: ChildHandler = (_request, response) => {
    response.writeHead(402, { "content-type": "application/json", "payment-required": "b2ZmZXI=" });
    response.end("{}");
  };
  const h = await setup(challenge);
  const unsigned = await get(h.baseUrl, ORDER_PATH);
  expect([unsigned.status, unsigned.headers["payment-required"]]).toEqual([402, "b2ZmZXI="]);
  const signed = await get(h.baseUrl, ORDER_PATH, { "PAYMENT-SIGNATURE": "c2lnbmVk" });
  expect([signed.status, signed.headers["payment-required"], (JSON.parse(signed.body) as { error: string }).error]).toEqual([502, undefined, "result_unknown"]);
});

test("形に合わないパスは自分の経路ではない（子へ届かず、ingress の今の 404）", async () => {
  const h = await setup();
  const long = "A".repeat(X402_PROXY_HANDOVER_TARGET_MAX_CHARS + 1);
  const refused = [
    `${DESCRIPTION}/`,
    `${DESCRIPTION}?x=1`,
    `${DESCRIPTION}/zusdc`,
    `${DESCRIPTION}/zusdc/${ORDER}`,
    `${DESCRIPTION}/zusdc/${ORDER}/`,
    `${ORDER_PATH}/`,
    `${ORDER_PATH}/extra`,
    `${ORDER_PATH}?x=1`,
    `${ORDER_PATH}#f`,
    // 設定に無い `pay`（hosted は zUSDC だけ）と、形の違う `pay`。
    `${DESCRIPTION}/usdc/${ORDER}/${TARGET}`,
    `${DESCRIPTION}/ZUSDC/${ORDER}/${TARGET}`,
    `${DESCRIPTION}/zusd%63/${ORDER}/${TARGET}`,
    // 注文の値: 大文字・63 字・65 字・hex でない字。
    `${DESCRIPTION}/zusdc/${ORDER.toUpperCase()}/${TARGET}`,
    `${DESCRIPTION}/zusdc/${ORDER.slice(1)}/${TARGET}`,
    `${DESCRIPTION}/zusdc/${ORDER}0/${TARGET}`,
    `${DESCRIPTION}/zusdc/${"g".repeat(64)}/${TARGET}`,
    // target: base64url でない字（`+`・`=`・`%`・`.`）と、長すぎるもの。
    `${DESCRIPTION}/zusdc/${ORDER}/ab+c`,
    `${DESCRIPTION}/zusdc/${ORDER}/abc=`,
    `${DESCRIPTION}/zusdc/${ORDER}/ab%2Fc`,
    `${DESCRIPTION}/zusdc/${ORDER}/..`,
    `${DESCRIPTION}/zusdc/${ORDER}/${long}`,
    // 前に何か付いたもの・dot segment・二重の `/`。
    `/x${ORDER_PATH}`,
    `/x402/v1/./handover/zusdc/${ORDER}/${TARGET}`,
    `/x402/v1/handover//zusdc/${ORDER}/${TARGET}`,
    `/x402/v1/routes/../handover`,
    `/X402/v1/handover`,
  ];
  for (const requestPath of refused) {
    const text = await raw(h.baseUrl, `GET ${requestPath} HTTP/1.1`);
    expect([requestPath, text.split("\r\n")[0]]).toEqual([requestPath, "HTTP/1.1 404 Not Found"]);
  }
  // 絶対 URL の request line も合わない。
  expect((await raw(h.baseUrl, `GET http://127.0.0.1${ORDER_PATH} HTTP/1.1`)).split("\r\n")[0]).toBe("HTTP/1.1 404 Not Found");
  expect(h.seen).toEqual([]);
  // 上限ちょうどの target は通る（子の上限 `HANDOVER_TARGET_MAX_BYTES` と同じ長さ）。
  expect(X402_PROXY_HANDOVER_TARGET_MAX_CHARS).toBe(Math.ceil((HANDOVER_TARGET_MAX_BYTES * 4) / 3));
  expect((await get(h.baseUrl, `${DESCRIPTION}/zusdc/${ORDER}/${"A".repeat(X402_PROXY_HANDOVER_TARGET_MAX_CHARS)}`)).status).toBe(200);
  expect(h.seen).toHaveLength(1);
});

test("`isHandoverProxyPath`: `pay` は渡された集合の中だけ。空の集合なら説明のパスだけが形に合う（口を出すかは呼び出し側）", () => {
  expect(isHandoverProxyPath(ORDER_PATH, new Set(["zusdc"]))).toBe(true);
  expect(isHandoverProxyPath(`${DESCRIPTION}/usdc/${ORDER}/${TARGET}`, new Set(["zusdc"]))).toBe(false);
  expect(isHandoverProxyPath(`${DESCRIPTION}/usdc/${ORDER}/${TARGET}`, new Set(["usdc", "zusdc"]))).toBe(true);
  expect(isHandoverProxyPath(ORDER_PATH, new Set())).toBe(false);
  expect(isHandoverProxyPath(`${DESCRIPTION}/zusdc/${ORDER}/`, new Set(["zusdc"]))).toBe(false);
});

test("口を出さない（`handover` を渡さない・`pays` が空）なら、この口の全てのパスが 404。支払いヘッダ付きでも 404 で、子へ届かない。標準の route の経路は今までどおり", async () => {
  for (const pays of [null, []] as const) {
    const h = await setup(ok, { pays });
    expect((await get(h.baseUrl, DESCRIPTION)).status).toBe(404);
    expect((await get(h.baseUrl, ORDER_PATH)).status).toBe(404);
    expect((await get(h.baseUrl, ORDER_PATH, { "PAYMENT-SIGNATURE": "c2lnbmVk" })).status).toBe(404);
    expect(h.seen).toEqual([]);
    expect((await get(h.baseUrl, ROUTE_PATH)).status).toBe(200);
    expect(h.seen.map((s) => s.url)).toEqual([ROUTE_PATH]);
  }
});

test("GET 以外は 405、本文つきは 400（どちらも子へ届かない）", async () => {
  const h = await setup();
  const post = await get(h.baseUrl, ORDER_PATH, {}, "POST");
  expect([post.status, post.headers["allow"]]).toEqual([405, "GET"]);
  expect((await get(h.baseUrl, ORDER_PATH, { "content-length": "2" }, "GET", "{}")).status).toBe(400);
  expect(h.seen).toEqual([]);
});

test("毎分の数は標準の route の経路と別に数える: この口を使い切っても route は通り、route を使い切ってもこの口は通る", async () => {
  const h = await setup(ok, { limits: { handoverUnsignedPerMinutePerSource: 2, handoverSignedPerMinutePerSource: 1, unsignedPerMinutePerSource: 1 } });
  // この口の署名なし: 説明と注文で同じ枠（2）。3 つ目は 429。
  expect([(await get(h.baseUrl, DESCRIPTION)).status, (await get(h.baseUrl, ORDER_PATH)).status]).toEqual([200, 200]);
  const limited = await get(h.baseUrl, ORDER_PATH);
  expect([limited.status, limited.headers["retry-after"], limited.headers["payment-required"]]).toEqual([429, "60", undefined]);
  // この口の署名付きは別の枠（1）。
  expect((await get(h.baseUrl, ORDER_PATH, { "PAYMENT-SIGNATURE": "c2lnbmVk" })).status).toBe(200);
  expect((await get(h.baseUrl, ORDER_PATH, { "PAYMENT-SIGNATURE": "c2lnbmVk" })).status).toBe(429);
  // 標準の route の経路は、この口の枠が尽きていても通る（自分の枠 1 を使い切ると 429）。
  expect([(await get(h.baseUrl, ROUTE_PATH)).status, (await get(h.baseUrl, ROUTE_PATH)).status]).toEqual([200, 429]);
  expect(h.seen).toHaveLength(4);
});

test("同時の転送の数もこの口だけの枠: 埋まっていれば 503（402 ではない）で、標準の route の経路は通る", async () => {
  let release: (() => void) | undefined;
  // この口の最初の要求だけを保留する（放すまで答えない）。
  const held: ChildHandler = (request, response) => {
    if (request.url === ROUTE_PATH || release !== undefined) return ok(request, response);
    release = () => ok(request, response);
  };
  const h = await setup(held, { limits: { handoverMaxConcurrent: 1 } });
  const first = get(h.baseUrl, ORDER_PATH);
  while (release === undefined) await new Promise((resolve) => setTimeout(resolve, 5));
  const busy = await get(h.baseUrl, ORDER_PATH);
  expect([busy.status, busy.headers["payment-required"], busy.headers["retry-after"]]).toEqual([503, undefined, "5"]);
  expect((await get(h.baseUrl, ROUTE_PATH)).status).toBe(200);
  release();
  expect((await first).status).toBe(200);
  expect((await get(h.baseUrl, ORDER_PATH)).status).toBe(200);
});

test("canary: 記録（proxy と ingress の note）と、子が答えないときの応答に、注文の値・target・上流の URL が出ない", async () => {
  const dead: ChildHandler = (request) => request.socket.destroy();
  const h = await setup(dead);
  const unsigned = await get(h.baseUrl, ORDER_PATH);
  const signed = await get(h.baseUrl, ORDER_PATH, { "PAYMENT-SIGNATURE": "c2lnbmVk" });
  expect([unsigned.status, signed.status]).toEqual([503, 502]);
  const limited = await setup(ok, { limits: { handoverUnsignedPerMinutePerSource: 1 } });
  await get(limited.baseUrl, ORDER_PATH);
  const refused = await get(limited.baseUrl, ORDER_PATH);
  const notFound = await raw(h.baseUrl, `GET ${ORDER_PATH}/extra HTTP/1.1`);
  const text = JSON.stringify([h.notes, limited.notes, unsigned.body, unsigned.headers, signed.body, signed.headers, refused.body, refused.headers, notFound]);
  for (const canary of [ORDER, TARGET, "canary-provider", "canary-query-value", "c2lnbmVk"]) expect(text).not.toContain(canary);
});

test("`pays` の値の形が不正なら作らない（設定の誤りを起動時に止める）", () => {
  expect(() => createX402Proxy({ routeIds: [], handover: { pays: ["zusdc/../x"] }, childBaseUrl: "http://127.0.0.1:1", principalId: "judge", token: "public", sourceOf: () => "s" })).toThrow("x402 proxy: a handover pay value has an unexpected form");
});
