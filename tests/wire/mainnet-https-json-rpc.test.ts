/**
 * 本物の接続の部品 (a): https の JSON-RPC の transport（`src/adapters/chain/https-json-rpc.ts`。タスク P-T14b の b3）。
 * 契約の 1 項目ごとに独立の試験。相手は試験の中で立てる loopback の https（試験の CA。`tests/fixtures/tls/generate.ts`）だけで、本物の host には触れない。
 * 宛先の判定は本番と同じ（loopback を許さない transport）。名前解決の fixture が公開アドレスを返し、TCP の行き先だけを loopback に向ける（`dialTo`）。
 */
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { readFileSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";

import { createHttpsJsonRpcTransport, HttpsJsonRpcConfigError, HttpsJsonRpcError, type HttpsJsonRpcTransport } from "../../src/adapters/chain/https-json-rpc.js";
import { createGuardedTransport, TransportError, type GuardedTransport, type GuardedTransportOptions, type TransportEvent } from "../../src/net/guarded-fetch.js";
import { dialTo, publicLookup } from "../fixtures/dynamic/dial.js";
import { generateTestTls, type TlsMaterial } from "../fixtures/tls/generate.js";

const HOST = "rpc.provider.test";
const SECRET_PATH = "SECRET-PATH-KEY-3f9a1c";
const SECRET_QUERY = "SECRET-QUERY-KEY-77d2";
const BODY_MARKER = "RESPONSE-BODY-MARKER-91ab";
const URL_WITH_KEY = `https://${HOST}/v1/${SECRET_PATH}?apikey=${SECRET_QUERY}`;
const CONTEXT = { operation: "test_rpc" };

type Handler = (request: http.IncomingMessage, response: http.ServerResponse, body: string) => void;

interface Peer {
  readonly port: number;
  requests: number;
  connections: number;
  readonly seen: { method: string | undefined; url: string | undefined; contentType: string | undefined; body: string }[];
  handler: Handler;
  close(): Promise<void>;
}

let TLS: TlsMaterial;
const peers: Peer[] = [];
const closers: (() => Promise<void>)[] = [];

const ok = (id: unknown, result: unknown = "0x1"): string => JSON.stringify({ jsonrpc: "2.0", id, result });
const answerOk: Handler = (_request, response, body) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(ok((JSON.parse(body) as { id: unknown }).id));
};

async function peer(handler: Handler = answerOk, tls: { key: Buffer; cert: Buffer } = TLS.provider): Promise<Peer> {
  const state: Peer = { port: 0, requests: 0, connections: 0, seen: [], handler, close: async () => {} };
  const server = https.createServer({ key: tls.key, cert: tls.cert }, (request, response) => {
    state.requests += 1;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      state.seen.push({ method: request.method, url: request.url, contentType: request.headers["content-type"], body });
      state.handler(request, response, body);
    });
  });
  server.on("secureConnection", () => {
    state.connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  Object.assign(state, {
    port: (server.address() as { port: number }).port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  });
  peers.push(state);
  return state;
}

const events: TransportEvent[] = [];

function guardedTo(routes: Readonly<Record<string, number>>, patch: Partial<GuardedTransportOptions> = {}): GuardedTransport {
  return createGuardedTransport({
    allowLoopback: false,
    report: (event) => events.push(event),
    dns: { timeoutMs: 2_000, maxInFlight: 8 },
    lookup: publicLookup(),
    interfaces: () => [],
    tls: { ca: [TLS.ca] },
    dialForTest: dialTo(routes),
    ...patch,
  });
}

function transportTo(p: Peer | { readonly port: number }, o: { readonly url?: string; readonly deadlineMs?: number; readonly maxResponseBytes?: number; readonly guarded?: GuardedTransport } = {}): HttpsJsonRpcTransport {
  return createHttpsJsonRpcTransport({
    url: o.url ?? URL_WITH_KEY,
    guarded: o.guarded ?? guardedTo({ [HOST]: p.port }),
    context: CONTEXT,
    deadlineMs: o.deadlineMs ?? 5_000,
    maxResponseBytes: o.maxResponseBytes ?? 64 * 1024,
  });
}

const request = (id: number, method = "eth_chainId", params: unknown[] = []): string => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const never = (): AbortSignal => new AbortController().signal;

async function failureOf(work: Promise<unknown>): Promise<HttpsJsonRpcError> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(HttpsJsonRpcError);
    return error as HttpsJsonRpcError;
  }
  throw new Error("expected the call to fail");
}

/** 失敗の値のどの見え方にも、URL の秘密の部分・host・答えの本文が無いこと。 */
function expectNoLeak(error: unknown): void {
  const e = error as Error & { cause?: unknown };
  const views = [e.message, String(e), e.stack ?? "", JSON.stringify(e), JSON.stringify({ wrapped: e }), inspect(e, { depth: 10, showHidden: true, getters: true }), inspect(e.cause, { depth: 10 })];
  for (const view of views) {
    for (const needle of [SECRET_PATH, SECRET_QUERY, HOST, BODY_MARKER, "apikey", "/v1/"]) expect(view, needle).not.toContain(needle);
  }
  expect(e.cause).toBeUndefined();
}

beforeAll(() => {
  TLS = generateTestTls();
});
afterAll(() => {
  TLS.cleanup();
});
afterEach(async () => {
  events.length = 0;
  for (const p of peers.splice(0)) await p.close();
  for (const close of closers.splice(0)) await close();
  vi.restoreAllMocks();
});

describe("https の JSON-RPC の transport: 成功の形", () => {
  test("1 回の POST で、本文をそのまま送り、答えの本文をそのまま返す（URL の path と query は相手にだけ届く）", async () => {
    const p = await peer();
    const body = request(7, "eth_getBlockByNumber", ["latest", false]);
    const text = await transportTo(p).send(body, never());
    expect(text).toBe(ok(7));
    expect(p.requests).toBe(1);
    expect(p.seen).toEqual([{ method: "POST", url: `/v1/${SECRET_PATH}?apikey=${SECRET_QUERY}`, contentType: "application/json", body }]);
  });

  test("id が文字列の要求と答えも通す。続けて 2 回呼べば、要求は 2 回（呼び出し 1 回に 1 回）", async () => {
    const p = await peer();
    const t = transportTo(p);
    expect(await t.send(JSON.stringify({ jsonrpc: "2.0", id: "a-1", method: "eth_chainId", params: [] }), never())).toBe(ok("a-1"));
    expect(await t.send(request(2), never())).toBe(ok(2));
    expect(p.requests).toBe(2);
  });

  test("返る口は `send` だけを持ち、URL をどこにも持たない", async () => {
    const p = await peer();
    const t = transportTo(p);
    expect(Object.keys(t)).toEqual(["send"]);
    expect(Object.isFrozen(t)).toBe(true);
    expect(inspect(t, { depth: 10, showHidden: true })).not.toContain(SECRET_PATH);
    expect(JSON.stringify(t)).not.toContain(HOST);
  });
});

describe("https だけ（作る時に断る）", () => {
  test.each([
    ["http", `http://${HOST}/v1/${SECRET_PATH}`],
    ["ws", `ws://${HOST}/v1/${SECRET_PATH}`],
    ["wss", `wss://${HOST}/v1/${SECRET_PATH}`],
    ["ftp", `ftp://${HOST}/v1/${SECRET_PATH}`],
    ["file", `file:///v1/${SECRET_PATH}`],
    ["大文字の HTTP", `HTTP://${HOST}/v1/${SECRET_PATH}`],
  ])("%s の URL は作る時に断る（接続 0 回）", async (_label, url) => {
    const p = await peer();
    let thrown: unknown;
    try {
      transportTo(p, { url });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HttpsJsonRpcConfigError);
    expect((thrown as HttpsJsonRpcConfigError).code).toBe("scheme_not_https");
    expectNoLeak(thrown);
    expect(p.connections).toBe(0);
    expect(p.requests).toBe(0);
  });

  test.each([
    ["空", ""],
    ["相対の path", `/v1/${SECRET_PATH}`],
    ["形の違う文字列", `https://[${SECRET_PATH}`],
  ])("URL として読めない値（%s）は作る時に断る", (_label, url) => {
    let thrown: unknown;
    try {
      transportTo({ port: 1 }, { url });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HttpsJsonRpcConfigError);
    expect((thrown as HttpsJsonRpcConfigError).code).toBe("url_invalid");
    expectNoLeak(thrown);
  });
});

describe("URL の認証の情報（userinfo）を断る", () => {
  test.each([
    ["user と password", `https://user:${SECRET_PATH}@${HOST}/rpc`],
    ["user だけ", `https://${SECRET_PATH}@${HOST}/rpc`],
    ["password だけ", `https://:${SECRET_PATH}@${HOST}/rpc`],
  ])("%s のある URL は作る時に断る（接続 0 回）", async (_label, url) => {
    const p = await peer();
    let thrown: unknown;
    try {
      transportTo(p, { url });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HttpsJsonRpcConfigError);
    expect((thrown as HttpsJsonRpcConfigError).code).toBe("url_has_credentials");
    expectNoLeak(thrown);
    expect(p.connections).toBe(0);
  });
});

describe("宛先の守りの弱い transport と、形の違う上限を断る（作る時）", () => {
  test("loopback を許す transport は受けない", async () => {
    const p = await peer();
    expect(() => transportTo(p, { guarded: guardedTo({ [HOST]: p.port }, { allowLoopback: true }) })).toThrowError(expect.objectContaining({ code: "transport_policy" }));
  });

  test("名前解決に期限の無い transport は受けない（期限が名前解決を覆えない）", async () => {
    const p = await peer();
    const { dns: _dns, ...rest } = { allowLoopback: false, report: () => {}, dns: undefined, lookup: publicLookup(), interfaces: () => [], tls: { ca: [TLS.ca] }, dialForTest: dialTo({ [HOST]: p.port }) };
    expect(() => transportTo(p, { guarded: createGuardedTransport(rest) })).toThrowError(expect.objectContaining({ code: "transport_policy" }));
  });

  test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 600_001])("期限 %s ms は断る", async (deadlineMs) => {
    const p = await peer();
    expect(() => transportTo(p, { deadlineMs })).toThrowError(expect.objectContaining({ code: "limits_invalid" }));
  });

  test.each([0, -1, 1.5, Number.NaN, 64 * 1024 * 1024 + 1])("答えの上限 %s バイトは断る", async (maxResponseBytes) => {
    const p = await peer();
    expect(() => transportTo(p, { maxResponseBytes })).toThrowError(expect.objectContaining({ code: "limits_invalid" }));
  });

  test("試験用の CA を渡す道は env に無い: 部品の source は env・process・引数を読まない", () => {
    const root = path.resolve(import.meta.dirname, "../..");
    for (const file of ["src/adapters/chain/https-json-rpc.ts", "src/adapters/chain/evm-evidence-https.ts", "tools/evm-facilitator-mainnet-chain-io.ts"]) {
      const code = readFileSync(path.join(root, file), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
      expect(code, file).not.toMatch(/process\.|\benv\b|argv|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|rejectUnauthorized|\bca\b|dialForTest|allowLoopback:\s*true/);
    }
  });

  test("試験の CA を渡さない transport は、試験の相手の証明書を信じない（送る前の失敗。要求 0 回）", async () => {
    const p = await peer();
    const { tls: _tls, ...rest } = { allowLoopback: false, report: (event: TransportEvent) => void events.push(event), dns: { timeoutMs: 2_000, maxInFlight: 8 }, lookup: publicLookup(), interfaces: () => [], tls: undefined, dialForTest: dialTo({ [HOST]: p.port }) };
    const failure = await failureOf(transportTo(p, { guarded: createGuardedTransport(rest) }).send(request(1), never()));
    expect(failure.code).toBe("not_sent");
    expect(failure.delivery).toBe("not_sent");
    expect(p.requests).toBe(0);
  });
});

describe("転送（3xx）に従わない", () => {
  test.each([301, 302, 303, 307, 308])("%s の答えは失敗。転送先には 1 回も届かない。元の相手への要求は 1 回", async (status) => {
    const target = await peer();
    const origin = await peer((_request, response) => {
      response.writeHead(status, { location: `https://other.provider.test/${BODY_MARKER}` });
      response.end();
    });
    const guarded = guardedTo({ [HOST]: origin.port, "other.provider.test": target.port, "mpp.provider.test": target.port });
    const failure = await failureOf(transportTo(origin, { guarded }).send(request(1), never()));
    expect(failure.delivery).toBe("maybe_delivered");
    expect(origin.requests).toBe(1);
    expect(target.requests).toBe(0);
    expect(target.connections).toBe(0);
    expectNoLeak(failure);
  });

  test("同じ host の別の path への転送にも従わない", async () => {
    const origin = await peer((request, response, body) => {
      if (request.url?.startsWith("/moved") === true) return answerOk(request, response, body);
      response.writeHead(307, { location: "/moved" });
      response.end();
    });
    await failureOf(transportTo(origin).send(request(1), never()));
    expect(origin.requests).toBe(1);
  });
});

describe("どの層でも自動の再送をしない（呼び出し 1 回に、HTTP の要求はちょうど 1 回）", () => {
  const drop: Handler = (request) => void request.socket.destroy();
  const cases: [string, Handler, string][] = [
    ["500", (_q, r) => void r.writeHead(500).end(BODY_MARKER), "http_status"],
    ["502", (_q, r) => void r.writeHead(502).end(BODY_MARKER), "http_status"],
    ["503 と Retry-After", (_q, r) => void r.writeHead(503, { "retry-after": "0" }).end(BODY_MARKER), "http_status"],
    ["429 と Retry-After", (_q, r) => void r.writeHead(429, { "retry-after": "0" }).end(BODY_MARKER), "http_status"],
    ["408", (_q, r) => void r.writeHead(408).end(BODY_MARKER), "http_status"],
    ["421（fetch の標準は新しい接続で送り直す）", (_q, r) => void r.writeHead(421).end(BODY_MARKER), "outcome_unknown"],
    ["要求を読んだ後に接続を切る", drop, "outcome_unknown"],
    ["JSON でない答え", (_q, r) => void r.writeHead(200).end(`<html>${BODY_MARKER}</html>`), "malformed_response"],
    ["JSON-RPC の error の答え（呼ぶ側に渡す。再送しない）", (_q, r, body) => void r.writeHead(200).end(JSON.stringify({ jsonrpc: "2.0", id: (JSON.parse(body) as { id: number }).id, error: { code: -32000, message: "nonce too low" } })), "passes"],
  ];
  test.each(cases)("%s → 要求は 1 回", async (_label, handler, expected) => {
    const p = await peer(handler);
    const work = transportTo(p).send(request(11, "eth_sendRawTransaction", ["0x02"]), never());
    if (expected === "passes") {
      expect(JSON.parse(await work)).toMatchObject({ id: 11, error: { code: -32000 } });
    } else {
      const failure = await failureOf(work);
      expect(failure.code).toBe(expected);
      expectNoLeak(failure);
    }
    // 遅れた再送が無いことも見る。
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(p.requests).toBe(1);
    expect(p.connections).toBe(1);
  });

  test("期限で切れた呼び出しも、要求は 1 回（切れた後にも増えない）", async () => {
    const p = await peer(() => {});
    const failure = await failureOf(transportTo(p, { deadlineMs: 200 }).send(request(1, "eth_sendRawTransaction", ["0x02"]), never()));
    expect(failure.code).toBe("deadline_exceeded");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(p.requests).toBe(1);
    expect(p.connections).toBe(1);
  });

  test("接続が 1 回目に拒まれても、つなぎ直さない（別の口に 2 回目が来ない）", async () => {
    const p = await peer();
    let dials = 0;
    const guarded = guardedTo({}, { dialForTest: () => ((dials += 1), { host: "127.0.0.1", port: dials === 1 ? 1 : p.port }) });
    const failure = await failureOf(transportTo(p, { guarded }).send(request(1), never()));
    expect(failure.code).toBe("not_sent");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(dials).toBe(1);
    expect(p.requests).toBe(0);
  });
});

describe("答えは流しながら数えて、上限で切る", () => {
  test("Content-Length が上限を越える答えは、本文を読まずに断る", async () => {
    const p = await peer((_q, r) => void r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: BODY_MARKER.repeat(100) })));
    const failure = await failureOf(transportTo(p, { maxResponseBytes: 256 }).send(request(1), never()));
    expect(failure.code).toBe("response_too_large");
    expect(failure.delivery).toBe("maybe_delivered");
    expect(p.requests).toBe(1);
    expectNoLeak(failure);
  });

  test("長さを言わずに流れ続ける答えは、上限を越えた所で切る（相手は流し終える前に切られる）", async () => {
    let written = 0;
    let closedEarly = false;
    const p = await peer((_q, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"jsonrpc":"2.0","id":1,"result":"');
      const pump = setInterval(() => {
        written += 1024;
        response.write("a".repeat(1024));
      }, 5);
      response.on("close", () => {
        clearInterval(pump);
        closedEarly = !response.writableEnded;
      });
    });
    const started = Date.now();
    const failure = await failureOf(transportTo(p, { maxResponseBytes: 16 * 1024, deadlineMs: 10_000 }).send(request(1), never()));
    expect(failure.code).toBe("response_too_large");
    expect(Date.now() - started).toBeLessThan(5_000);
    await vi.waitFor(() => expect(closedEarly).toBe(true), { timeout: 3_000 });
    // 上限を大きく越える量を受けていない（切った後は流れない）。
    expect(written).toBeLessThan(1024 * 1024);
    expect(p.requests).toBe(1);
  });

  test("上限ちょうどの答えは通る。1 バイト越えると断る", async () => {
    const text = ok(1, "0x" + "ab".repeat(40));
    const size = Buffer.byteLength(text, "utf8");
    const chunked: Handler = (_q, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write(text.slice(0, 10));
      setTimeout(() => response.end(text.slice(10)), 20);
    };
    const exact = await peer(chunked);
    expect(await transportTo(exact, { maxResponseBytes: size }).send(request(1), never())).toBe(text);
    const over = await peer(chunked);
    expect((await failureOf(transportTo(over, { maxResponseBytes: size - 1 }).send(request(1), never()))).code).toBe("response_too_large");
  });
});

describe("呼び出しの全体に 1 つの期限（接続・header・本文）。取り消せる", () => {
  test("header が来ない → 期限で切る", async () => {
    const p = await peer(() => {});
    const started = Date.now();
    const failure = await failureOf(transportTo(p, { deadlineMs: 250 }).send(request(1), never()));
    expect(failure.code).toBe("deadline_exceeded");
    expect(failure.delivery).toBe("maybe_delivered");
    expect(Date.now() - started).toBeLessThan(2_000);
    expectNoLeak(failure);
  });

  test("header の後に本文が止まる → 同じ期限で切る", async () => {
    const p = await peer((_q, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"jsonrpc":"2.0",');
    });
    const started = Date.now();
    const failure = await failureOf(transportTo(p, { deadlineMs: 300 }).send(request(1), never()));
    expect(failure.code).toBe("deadline_exceeded");
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(p.requests).toBe(1);
  });

  test("本文が少しずつ届き続けても、期限は全体に掛かる（届くたびに延びない）", async () => {
    const p = await peer((_q, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      const pump = setInterval(() => response.write(" "), 40);
      response.on("close", () => clearInterval(pump));
    });
    const started = Date.now();
    const failure = await failureOf(transportTo(p, { deadlineMs: 400 }).send(request(1), never()));
    expect(failure.code).toBe("deadline_exceeded");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("接続（TLS の握手）が終わらない → 期限で切る", async () => {
    const sockets: net.Socket[] = [];
    const silent = net.createServer((socket) => void sockets.push(socket));
    await new Promise<void>((resolve) => silent.listen(0, "127.0.0.1", resolve));
    closers.push(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => silent.close(() => resolve()));
    });
    const started = Date.now();
    const failure = await failureOf(transportTo({ port: (silent.address() as { port: number }).port }, { deadlineMs: 300 }).send(request(1), never()));
    expect(["deadline_exceeded", "not_sent"]).toContain(failure.code);
    expect(Date.now() - started).toBeLessThan(2_000);
    expectNoLeak(failure);
  });

  test("名前解決が終わらない → 期限で切る", async () => {
    const p = await peer();
    const guarded = guardedTo({ [HOST]: p.port }, { lookup: () => {}, dns: { timeoutMs: 60_000, maxInFlight: 8 } });
    const started = Date.now();
    const failure = await failureOf(transportTo(p, { guarded, deadlineMs: 250 }).send(request(1), never()));
    expect(["deadline_exceeded", "not_sent"]).toContain(failure.code);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(p.requests).toBe(0);
  });

  test("呼ぶ側が途中で取り消す → すぐに `cancelled`（届いたかは分からない）", async () => {
    const p = await peer(() => {});
    const controller = new AbortController();
    const work = failureOf(transportTo(p, { deadlineMs: 10_000 }).send(request(1), controller.signal));
    await vi.waitFor(() => expect(p.requests).toBe(1), { timeout: 3_000 });
    const started = Date.now();
    controller.abort();
    const failure = await work;
    expect(failure.code).toBe("cancelled");
    expect(failure.delivery).toBe("maybe_delivered");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(p.requests).toBe(1);
  });

  test("本文を読んでいる途中の取り消しも効く", async () => {
    const p = await peer((_q, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"jsonrpc":');
    });
    const controller = new AbortController();
    const work = failureOf(transportTo(p, { deadlineMs: 10_000 }).send(request(1), controller.signal));
    await vi.waitFor(() => expect(p.requests).toBe(1), { timeout: 3_000 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    controller.abort();
    expect((await work).code).toBe("cancelled");
  });

  test("始める前に取り消されていれば、何も送らない（`cancelled`・送っていない）", async () => {
    const p = await peer();
    const controller = new AbortController();
    controller.abort();
    const failure = await failureOf(transportTo(p).send(request(1), controller.signal));
    expect(failure.code).toBe("cancelled");
    expect(failure.delivery).toBe("not_sent");
    expect(p.connections).toBe(0);
    expect(p.requests).toBe(0);
  });
});

describe("失敗と記録に、URL と答えの本文を出さない", () => {
  test("どの失敗の値にも、どの記録にも、URL の秘密の部分・host・答えの本文が無い", async () => {
    const logged: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args.map((a) => inspect(a, { depth: 10 })).join(" ")));
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => (logged.push(String(chunk)), true));
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => (logged.push(String(chunk)), true));
    const failures: HttpsJsonRpcError[] = [];
    const handlers: Handler[] = [
      (_q, r) => void r.writeHead(500, { "x-echo": BODY_MARKER }).end(`${BODY_MARKER} ${URL_WITH_KEY}`),
      (_q, r) => void r.writeHead(302, { location: `${URL_WITH_KEY}&again=1` }).end(BODY_MARKER),
      (_q, r) => void r.writeHead(200).end(`not json ${BODY_MARKER} ${URL_WITH_KEY}`),
      (_q, r) => void r.writeHead(200).end(JSON.stringify([{ jsonrpc: "2.0", id: 1, result: BODY_MARKER }])),
      (_q, r) => void r.writeHead(200).end(JSON.stringify({ jsonrpc: "2.0", id: 999, result: BODY_MARKER })),
      (_q, r) => void r.writeHead(200).end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: BODY_MARKER.repeat(2_000) })),
      (request) => void request.socket.destroy(),
      () => {},
    ];
    try {
      for (const handler of handlers) {
        const p = await peer(handler);
        failures.push(await failureOf(transportTo(p, { deadlineMs: 300, maxResponseBytes: 4_096 }).send(request(1), never())));
      }
      // 送る前の失敗（つながらない・名前が引けない・宛先を断られた・信頼されない証明書）。
      failures.push(await failureOf(transportTo({ port: 1 }).send(request(1), never())));
      failures.push(await failureOf(transportTo({ port: 1 }, { guarded: guardedTo({}, { lookup: (_h, _o, cb) => cb(Object.assign(new Error(`ENOTFOUND ${HOST}`), { code: "ENOTFOUND" }), []) }) }).send(request(1), never())));
      failures.push(await failureOf(transportTo({ port: 1 }, { guarded: guardedTo({}, { lookup: publicLookup({ [HOST]: ["127.0.0.1"] }) }) }).send(request(1), never())));
      const untrusted = await peer(answerOk, TLS.untrusted);
      failures.push(await failureOf(transportTo(untrusted).send(request(1), never())));
    } finally {
      stderr.mockRestore();
      stdout.mockRestore();
    }
    expect(failures.map((f) => f.code)).toEqual([
      "http_status",
      "outcome_unknown",
      "malformed_response",
      "malformed_response",
      "malformed_response",
      "response_too_large",
      "outcome_unknown",
      "deadline_exceeded",
      "not_sent",
      "not_sent",
      "not_sent",
      "not_sent",
    ]);
    for (const failure of failures) expectNoLeak(failure);
    // 記録: transport の報告（決まった欄だけ）と、console・stdout・stderr。
    expect(events.length).toBeGreaterThan(0);
    for (const text of [JSON.stringify(events), ...logged]) {
      for (const needle of [SECRET_PATH, SECRET_QUERY, HOST, BODY_MARKER]) expect(text).not.toContain(needle);
    }
    for (const event of events) expect(Object.keys(event).sort()).toEqual(["code", "operation", "policy"]);
  });

  test("失敗の文は符号ごとに決まった 1 つ（値を含まない）", async () => {
    const p = await peer((_q, r) => void r.writeHead(500).end(BODY_MARKER));
    const failure = await failureOf(transportTo(p).send(request(1), never()));
    expect(failure.message).toBe("https json-rpc http_status");
    expect(failure.name).toBe("HttpsJsonRpcError");
    expect(JSON.parse(JSON.stringify(failure))).toEqual({ name: "HttpsJsonRpcError", code: "http_status", delivery: "maybe_delivered" });
  });
});

describe("送った後に答えが落ちた場合は「分からない」。送る前の失敗とは別", () => {
  test("要求を読んだ後に接続が切れる → `outcome_unknown`（届いたかもしれない）。再送しない", async () => {
    const p = await peer((request) => void request.socket.destroy());
    const failure = await failureOf(transportTo(p).send(request(1, "eth_sendRawTransaction", ["0x02"]), never()));
    expect(failure.code).toBe("outcome_unknown");
    expect(failure.delivery).toBe("maybe_delivered");
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(p.requests).toBe(1);
  });

  test("header の後、本文の途中で接続が切れる → `outcome_unknown`", async () => {
    const p = await peer((request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"jsonrpc":"2.0",');
      setTimeout(() => request.socket.destroy(), 30);
    });
    const failure = await failureOf(transportTo(p).send(request(1, "eth_sendRawTransaction", ["0x02"]), never()));
    expect(failure.code).toBe("outcome_unknown");
    expect(failure.delivery).toBe("maybe_delivered");
    expect(p.requests).toBe(1);
  });

  test.each([
    ["つながらない（接続を拒まれる）", (): GuardedTransport => guardedTo({ [HOST]: 1 })],
    ["名前が引けない", (): GuardedTransport => guardedTo({}, { lookup: (_h, _o, cb) => cb(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }), []) })],
    ["宛先が内部のアドレス（判定で断る）", (): GuardedTransport => guardedTo({}, { lookup: publicLookup({ [HOST]: ["10.0.0.8"] }) })],
    ["宛先が loopback（判定で断る）", (): GuardedTransport => guardedTo({}, { lookup: publicLookup({ [HOST]: ["127.0.0.1"] }) })],
  ])("%s → `not_sent`（送っていない）。「分からない」とは別の符号", async (_label, guardedOf) => {
    const p = await peer();
    const failure = await failureOf(transportTo(p, { guarded: guardedOf() }).send(request(1, "eth_sendRawTransaction", ["0x02"]), never()));
    expect(failure.code).toBe("not_sent");
    expect(failure.delivery).toBe("not_sent");
    expect(p.requests).toBe(0);
    expectNoLeak(failure);
  });

  test("証明書の名前が違う相手・信頼されない証明書の相手 → `not_sent`（要求は届いていない）", async () => {
    const other = await peer(answerOk, TLS.other);
    const untrusted = await peer(answerOk, TLS.untrusted);
    for (const p of [other, untrusted]) {
      const failure = await failureOf(transportTo(p).send(request(1), never()));
      expect(failure.code).toBe("not_sent");
      expect(failure.delivery).toBe("not_sent");
      expect(p.requests).toBe(0);
    }
  });

  test("200 でない答えは `http_status`（届いたかもしれない、の側）", async () => {
    for (const status of [204, 400, 401, 403, 404, 500]) {
      const p = await peer((_q, r) => void r.writeHead(status).end());
      const failure = await failureOf(transportTo(p).send(request(1), never()));
      expect(failure.code).toBe("http_status");
      expect(failure.delivery).toBe("maybe_delivered");
    }
  });
});

describe("形の違う答えは失敗", () => {
  const respond = (text: string | Buffer): Handler => (_q, r) => void r.writeHead(200, { "content-type": "application/json" }).end(text);
  test.each([
    ["JSON でない", respond("{not json")],
    ["空", respond("")],
    ["途中で切れた JSON", respond('{"jsonrpc":"2.0","id":1,"result":')],
    ["UTF-8 でない", respond(Buffer.from([0x7b, 0xff, 0xfe, 0x7d]))],
    ["JSON の値が object でない（文字列）", respond('"0x1"')],
    ["JSON の値が null", respond("null")],
    ["jsonrpc の欄が無い", respond(JSON.stringify({ id: 1, result: "0x1" }))],
    ["jsonrpc が 2.0 でない", respond(JSON.stringify({ jsonrpc: "1.0", id: 1, result: "0x1" }))],
  ])("%s → `malformed_response`", async (_label, handler) => {
    const p = await peer(handler);
    const failure = await failureOf(transportTo(p).send(request(1), never()));
    expect(failure.code).toBe("malformed_response");
    expect(failure.delivery).toBe("maybe_delivered");
    expect(p.requests).toBe(1);
  });

  test.each([
    ["別の番号", 2],
    ["同じ数字の文字列", "1"],
    ["null", null],
    ["無い", undefined],
  ])("id の違う答え（%s）→ `malformed_response`", async (_label, id) => {
    const p = await peer(respond(JSON.stringify({ jsonrpc: "2.0", ...(id === undefined ? {} : { id }), result: "0x1" })));
    expect((await failureOf(transportTo(p).send(request(1), never()))).code).toBe("malformed_response");
    expect(p.requests).toBe(1);
  });

  test.each([
    ["正しい答え 1 つの配列", JSON.stringify([{ jsonrpc: "2.0", id: 1, result: "0x1" }])],
    ["空の配列", "[]"],
    ["2 つの答えの配列", JSON.stringify([{ jsonrpc: "2.0", id: 1, result: "0x1" }, { jsonrpc: "2.0", id: 1, result: "0x2" }])],
  ])("batch の答え（%s）→ `malformed_response`", async (_label, text) => {
    const p = await peer(respond(text));
    expect((await failureOf(transportTo(p).send(request(1), never()))).code).toBe("malformed_response");
    expect(p.requests).toBe(1);
  });

  test.each([
    ["batch の要求", JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }])],
    ["JSON でない要求", "eth_chainId"],
    ["id の無い要求（通知）", JSON.stringify({ jsonrpc: "2.0", method: "eth_chainId", params: [] })],
    ["id が object の要求", JSON.stringify({ jsonrpc: "2.0", id: {}, method: "eth_chainId", params: [] })],
    ["method の無い要求", JSON.stringify({ jsonrpc: "2.0", id: 1, params: [] })],
    ["jsonrpc が 2.0 でない要求", JSON.stringify({ jsonrpc: "1.0", id: 1, method: "eth_chainId", params: [] })],
  ])("%s は送らない（`request_refused`・接続 0 回）", async (_label, body) => {
    const p = await peer();
    const failure = await failureOf(transportTo(p).send(body, never()));
    expect(failure.code).toBe("request_refused");
    expect(failure.delivery).toBe("not_sent");
    expect(p.connections).toBe(0);
  });
});

/** 守り A の代わりに置く、試験の中だけの transport（fetch に渡った値を見る・答えを作る）。宛先には何も出ない。 */
function fakeGuarded(fetch: (init: RequestInit) => Promise<Response>): { readonly guarded: GuardedTransport; readonly inits: RequestInit[] } {
  const inits: RequestInit[] = [];
  const guarded = {
    allowLoopback: false,
    boundsDns: true,
    report: () => {},
    fetch: (_url: string, init: RequestInit) => {
      inits.push(init);
      return fetch(init);
    },
  } as unknown as GuardedTransport;
  return { guarded, inits };
}

describe("レビュー 1 回目の直し: 取り消しの分類・期限・設定の固定", () => {
  test.each(["ECONNREFUSED", "ENOTFOUND", "EHOSTUNREACH", "ECONNRESET"])("相手が POST を受け取った後の取り消しは、取り消しの理由が %s を名乗っても `not_sent` にならない", async (code) => {
    const p = await peer(() => {});
    const controller = new AbortController();
    const work = failureOf(transportTo(p, { deadlineMs: 10_000 }).send(request(1), controller.signal));
    await vi.waitFor(() => expect(p.seen.length).toBe(1), { timeout: 3_000 });
    controller.abort(Object.assign(new Error(`connect ${code} ${SECRET_PATH}`), { code }));
    const failure = await work;
    expect(failure.code).toBe("cancelled");
    expect(failure.delivery).toBe("maybe_delivered");
    expectNoLeak(failure);
    expect(p.requests).toBe(1);
    // 守り A の記録も、接続の失敗とは言わない。
    expect(events.map((event) => event.code)).not.toContain("connect_failed");
  });

  test("取り消しの理由は、下の層に渡さない（下に渡る signal の理由は決まった値で、呼ぶ側の値・符号を持たない）", async () => {
    const { guarded, inits } = fakeGuarded((init) => new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason as Error), { once: true })));
    const controller = new AbortController();
    const reason = Object.assign(new Error(`connect ECONNREFUSED ${SECRET_PATH}`), { code: "ECONNREFUSED" });
    const work = failureOf(transportTo({ port: 1 }, { guarded }).send(request(1), controller.signal));
    await vi.waitFor(() => expect(inits.length).toBe(1));
    controller.abort(reason);
    const failure = await work;
    expect(failure.code).toBe("cancelled");
    expect(failure.delivery).toBe("maybe_delivered");
    const passed = inits[0]!.signal!;
    expect(passed).not.toBe(controller.signal);
    expect(passed.aborted).toBe(true);
    expect(passed.reason).not.toBe(reason);
    expect((passed.reason as { code?: unknown }).code).not.toBe("ECONNREFUSED");
    expect(inspect(passed.reason, { depth: 10 })).not.toContain(SECRET_PATH);
  });

  test("取り消された後に下の層が「接続の失敗」と言っても、取り消しを先に見る（`not_sent` にしない）。取り消しが無ければ `not_sent`", async () => {
    const refused = (): TransportError => new TransportError("connect_failed", CONTEXT);
    const late = fakeGuarded((init) => new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(refused()), { once: true })));
    const controller = new AbortController();
    const work = failureOf(transportTo({ port: 1 }, { guarded: late.guarded }).send(request(1), controller.signal));
    await vi.waitFor(() => expect(late.inits.length).toBe(1));
    controller.abort();
    expect(await work).toMatchObject({ code: "cancelled", delivery: "maybe_delivered" });
    // 期限でも同じ。
    const slow = fakeGuarded((init) => new Promise((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(refused()), { once: true })));
    expect(await failureOf(transportTo({ port: 1 }, { guarded: slow.guarded, deadlineMs: 50 }).send(request(1), never()))).toMatchObject({ code: "deadline_exceeded", delivery: "maybe_delivered" });
    // 対照: 取り消しも期限も無い「接続の失敗」は、送っていない。
    const plain = fakeGuarded(() => Promise.reject(refused()));
    expect(await failureOf(transportTo({ port: 1 }, { guarded: plain.guarded }).send(request(1), never()))).toMatchObject({ code: "not_sent", delivery: "not_sent" });
  });

  test("期限は、答えを読み終えた後の処理も覆う: 期限を過ぎて届いた答えは、形が正しくても成功にしない", async () => {
    // 本文の最後の読み取りが、timer の回らない間に期限を越える（同期の処理が長い時と同じ形）。
    const busy = (ms: number): void => {
      const until = performance.now() + ms;
      while (performance.now() < until) {
        /* 待つ */
      }
    };
    const answerAfter = (ms: number) => (): Promise<Response> =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              busy(ms);
              controller.enqueue(new TextEncoder().encode(ok(1)));
              controller.close();
            },
          }),
          { status: 200 },
        ),
      );
    const late = fakeGuarded(answerAfter(120));
    const failure = await failureOf(transportTo({ port: 1 }, { guarded: late.guarded, deadlineMs: 40 }).send(request(1), never()));
    expect(failure.code).toBe("deadline_exceeded");
    expect(failure.delivery).toBe("maybe_delivered");
    // 対照: 期限の内なら同じ答えは通る。
    const inTime = fakeGuarded(answerAfter(1));
    expect(await transportTo({ port: 1 }, { guarded: inTime.guarded, deadlineMs: 5_000 }).send(request(1), never())).toBe(ok(1));
  });

  test("設定の固定: 部品が出す fetch は POST・`redirect: \"error\"`・1 回だけ（守り A の側の拒否とは別に、部品の側でも転送に従わないと言う）", async () => {
    const { guarded, inits } = fakeGuarded(() => Promise.resolve(new Response(ok(1), { status: 200 })));
    expect(await transportTo({ port: 1 }, { guarded }).send(request(1), never())).toBe(ok(1));
    expect(inits.length).toBe(1);
    expect(inits[0]!.redirect).toBe("error");
    expect(inits[0]!.method).toBe("POST");
    expect(inits[0]!.body).toBe(request(1));
  });
});

describe("対照: 普通の http の相手には届かない", () => {
  test("https の URL の先が http しか話さない相手なら、送る前の失敗か「分からない」で、http の要求としては届かない", async () => {
    let requests = 0;
    const plain = http.createServer((_q, r) => {
      requests += 1;
      r.end("{}");
    });
    await new Promise<void>((resolve) => plain.listen(0, "127.0.0.1", resolve));
    closers.push(async () => {
      plain.closeAllConnections();
      await new Promise<void>((resolve) => plain.close(() => resolve()));
    });
    await failureOf(transportTo({ port: (plain.address() as { port: number }).port }, { deadlineMs: 1_000 }).send(request(1), never()));
    expect(requests).toBe(0);
  });
});
