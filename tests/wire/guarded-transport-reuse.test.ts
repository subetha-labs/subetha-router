/**
 * RPC の接続の使い回し（`docs/mainnet-public-i1-tasks.md` の P-T13b の 2a。`src/net/guarded-fetch.ts` の `reuse`、`src/adapters/chain/https-json-rpc.ts` の
 * `guardedForSend`）。条件の 1 項目ごとに独立の試験。相手は試験の中で立てる loopback の https（試験の CA）だけで、本物の host には触れない。
 * 宛先の判定は本番と同じ（loopback を許さない transport）。名前解決の fixture が公開アドレスを返し、TCP の行き先だけを loopback に向ける。
 */
import http from "node:http";
import https from "node:https";
import type { LookupAddress } from "node:dns";
import type { Socket } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";

import { createHttpsJsonRpcTransport, HttpsJsonRpcConfigError, HttpsJsonRpcError, type HttpsJsonRpcTransport } from "../../src/adapters/chain/https-json-rpc.js";
import { createGuardedTransport, TransportError, type GuardedTransport, type GuardedTransportOptions, type LookupFn, type TransportEvent } from "../../src/net/guarded-fetch.js";
import { dialTo, FIXTURE_PUBLIC_ADDRESS } from "../fixtures/dynamic/dial.js";
import { generateTestTls, type TlsMaterial } from "../fixtures/tls/generate.js";

const HOST = "rpc.provider.test";
// 試験の証明書が覆う、別の名前（origin が別）。
const OTHER_HOST = "static.provider.test";
const URL_OF = (host: string): string => `https://${host}/v1/key`;
const CONTEXT = { operation: "test_rpc" };
// 数をちょうどで比べる試験は、origin ごとの接続を 1 つにする（undici は、使い終えた接続を確かめている間に次の要求が来ると、上限の内で別の接続を張る）。
const REUSE = { maxAgeMs: 60_000, keepAliveMs: 4_000, maxConnectionsPerOrigin: 1 };

type Handler = (request: http.IncomingMessage, response: http.ServerResponse, body: string) => void;

interface Peer {
  readonly port: number;
  requests: number;
  connections: number;
  readonly methods: string[];
  /** 届いた要求の `id`（届いた順）。同じ id が 2 回あれば、同じ要求が 2 回届いている。 */
  readonly ids: unknown[];
  readonly sockets: Set<Socket>;
  handler: Handler;
  close(): Promise<void>;
}

let TLS: TlsMaterial;
const peers: Peer[] = [];
const transports: GuardedTransport[] = [];
const events: TransportEvent[] = [];

const ok = (id: unknown, result: unknown = "0x1"): string => JSON.stringify({ jsonrpc: "2.0", id, result });
const answerOk: Handler = (_request, response, body) => {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(ok((JSON.parse(body) as { id: unknown }).id));
};

async function peer(handler: Handler = answerOk, serverOptions: { keepAliveTimeout?: number } = {}): Promise<Peer> {
  const state: Peer = { port: 0, requests: 0, connections: 0, methods: [], ids: [], sockets: new Set(), handler, close: async () => {} };
  const server = https.createServer({ key: TLS.provider.key, cert: TLS.provider.cert }, (request, response) => {
    state.requests += 1;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(body) as { method: string; id: unknown };
      state.methods.push(parsed.method);
      state.ids.push(parsed.id);
      state.handler(request, response, body);
    });
  });
  server.keepAliveTimeout = serverOptions.keepAliveTimeout ?? 30_000;
  server.on("secureConnection", (socket) => {
    state.connections += 1;
    state.sockets.add(socket);
    socket.on("close", () => state.sockets.delete(socket));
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

/** 数えられる・書き換えられる名前解決（既定は、どの名前も公開アドレス）。 */
function lookupOf(): { fn: LookupFn; calls: string[]; answers: Map<string, readonly string[]>; delayMs: number } {
  const state = { calls: [] as string[], answers: new Map<string, readonly string[]>(), delayMs: 0, fn: undefined as unknown as LookupFn };
  state.fn = (hostname, _options, callback) => {
    state.calls.push(hostname);
    const addresses = state.answers.get(hostname) ?? [FIXTURE_PUBLIC_ADDRESS];
    const answer = (): void => callback(null, addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })) as LookupAddress[]);
    if (state.delayMs > 0) setTimeout(answer, state.delayMs);
    else answer();
  };
  return state;
}

function guardedTo(routes: Readonly<Record<string, number>>, patch: Partial<GuardedTransportOptions> = {}): GuardedTransport {
  const transport = createGuardedTransport({
    allowLoopback: false,
    report: (event) => events.push(event),
    dns: { timeoutMs: 2_000, maxInFlight: 2 },
    lookup: lookupOf().fn,
    interfaces: () => [],
    tls: { ca: [TLS.ca] },
    dialForTest: dialTo(routes),
    ...patch,
  });
  transports.push(transport);
  return transport;
}

function rpcOf(guarded: GuardedTransport, o: { readonly host?: string; readonly guardedForSend?: GuardedTransport; readonly deadlineMs?: number } = {}): HttpsJsonRpcTransport {
  return createHttpsJsonRpcTransport({
    url: URL_OF(o.host ?? HOST),
    guarded,
    ...(o.guardedForSend === undefined ? {} : { guardedForSend: o.guardedForSend }),
    context: CONTEXT,
    deadlineMs: o.deadlineMs ?? 5_000,
    maxResponseBytes: 64 * 1024,
  });
}

const request = (id: number, method = "eth_chainId", params: unknown[] = []): string => JSON.stringify({ jsonrpc: "2.0", id, method, params });
const never = (): AbortSignal => new AbortController().signal;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function failureOf(work: Promise<unknown>): Promise<HttpsJsonRpcError> {
  try {
    await work;
  } catch (error) {
    expect(error).toBeInstanceOf(HttpsJsonRpcError);
    return error as HttpsJsonRpcError;
  }
  throw new Error("expected the call to fail");
}

beforeAll(() => {
  TLS = generateTestTls();
});
afterAll(() => {
  TLS.cleanup();
});
afterEach(async () => {
  events.length = 0;
  for (const t of transports.splice(0)) await t.close?.();
  for (const p of peers.splice(0)) await p.close();
});

describe("使い回しは、選んだ transport だけ。選ばなければ従来のまま（要求ごとに新しい接続）", () => {
  test("`reuse` なし: 5 回の呼び出しに、接続は 5 つ", async () => {
    const p = await peer();
    const guarded = guardedTo({ [HOST]: p.port });
    expect(guarded.reusesConnections).toBe(false);
    const rpc = rpcOf(guarded);
    for (let i = 1; i <= 5; i += 1) expect(await rpc.send(request(i), never())).toBe(ok(i));
    expect(p.requests).toBe(5);
    expect(p.connections).toBe(5);
  });

  test("`reuse` あり: 5 回の呼び出しに、接続は 1 つ。要求は 5 回（呼び出し 1 回に 1 回）", async () => {
    const p = await peer();
    const look = lookupOf();
    const guarded = guardedTo({ [HOST]: p.port }, { reuse: REUSE, lookup: look.fn });
    expect(guarded.reusesConnections).toBe(true);
    const rpc = rpcOf(guarded);
    for (let i = 1; i <= 5; i += 1) expect(await rpc.send(request(i), never())).toBe(ok(i));
    expect(p.requests).toBe(5);
    expect(p.connections).toBe(1);
    // 名前の解決と判定は、接続を作った時の 1 回。
    expect(look.calls).toEqual([HOST]);
    expect(events).toEqual([]);
  });

  test("使い回さない transport では、同時の 9 つの読み取りに、名前解決の同時の上限が 9 要る（8 では 1 つが断られる。使い回しなら 2 でも足りる）", async () => {
    const p = await peer();
    const run = async (patch: Partial<GuardedTransportOptions>): Promise<{ ok: number; notSent: number }> => {
      const look = lookupOf();
      look.delayMs = 40;
      const rpc = rpcOf(guardedTo({ [HOST]: p.port }, { lookup: look.fn, ...patch }));
      const results = await Promise.allSettled(Array.from({ length: 9 }, (_, i) => rpc.send(request(i + 1), never())));
      return {
        ok: results.filter((r) => r.status === "fulfilled").length,
        notSent: results.filter((r) => r.status === "rejected" && (r.reason as HttpsJsonRpcError).code === "not_sent").length,
      };
    };
    expect(await run({ dns: { timeoutMs: 2_000, maxInFlight: 8 } })).toEqual({ ok: 8, notSent: 1 });
    expect(await run({ dns: { timeoutMs: 2_000, maxInFlight: 9 } })).toEqual({ ok: 9, notSent: 0 });
    expect(await run({ dns: { timeoutMs: 2_000, maxInFlight: 2 }, reuse: { ...REUSE, maxConnectionsPerOrigin: 12 } })).toEqual({ ok: 9, notSent: 0 });
  });

  test("`reuse` は、名前解決の期限が要り、動的経路の門とは一緒に使えない。形の違う値も断る（作る時）", () => {
    const base = { allowLoopback: false, report: () => {} } as const;
    expect(() => createGuardedTransport({ ...base, reuse: REUSE })).toThrow();
    expect(() => createGuardedTransport({ ...base, dns: { timeoutMs: 1_000, maxInFlight: 2 }, admit: () => ({ release() {} }), reuse: REUSE })).toThrow();
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      for (const field of ["maxAgeMs", "keepAliveMs", "maxConnectionsPerOrigin"] as const) {
        expect(() => createGuardedTransport({ ...base, dns: { timeoutMs: 1_000, maxInFlight: 2 }, reuse: { ...REUSE, [field]: bad } })).toThrow();
      }
    }
  });
});

describe("新しい接続を作るたびに、宛先を判定する", () => {
  test("同時の 9 つの最初の要求: 名前の解決は 1 回を分け合い（同時実行の上限 2 でも断らない）、接続は上限まで", async () => {
    const p = await peer((_request, response, body) => void setTimeout(() => answerOk(_request, response, body), 30));
    const look = lookupOf();
    look.delayMs = 40;
    const guarded = guardedTo({ [HOST]: p.port }, { reuse: { ...REUSE, maxConnectionsPerOrigin: 4 }, lookup: look.fn });
    const rpc = rpcOf(guarded);
    const answers = await Promise.all(Array.from({ length: 9 }, (_, i) => rpc.send(request(i + 1), never())));
    expect(answers).toEqual(Array.from({ length: 9 }, (_, i) => ok(i + 1)));
    expect(p.requests).toBe(9);
    expect(p.connections).toBeLessThanOrEqual(4);
    expect(look.calls.length).toBe(1);
    expect(events).toEqual([]);
  });

  test("接続が切れた後の張り直しでも判定する: 名前が禁止のアドレスに変わっていれば、接続しない（`not_sent`・要求は増えない）", async () => {
    const p = await peer();
    const look = lookupOf();
    const guarded = guardedTo({ [HOST]: p.port }, { reuse: REUSE, lookup: look.fn });
    const rpc = rpcOf(guarded);
    expect(await rpc.send(request(1), never())).toBe(ok(1));
    // 相手が接続を閉じ、その間に名前の解決が内部のアドレスに変わる。
    for (const socket of p.sockets) socket.destroy();
    await sleep(50);
    look.answers.set(HOST, ["10.0.0.7"]);
    const failure = await failureOf(rpc.send(request(2), never()));
    expect({ code: failure.code, delivery: failure.delivery }).toEqual({ code: "not_sent", delivery: "not_sent" });
    expect(p.requests).toBe(1);
    expect(p.connections).toBe(1);
    expect(look.calls).toEqual([HOST, HOST]);
    // 報告は 1 回だけ、決まった符号で。
    expect(events.map((e) => e.code)).toEqual(["destination_blocked"]);
    // 公開と禁止の混ざった答えも、1 つでも禁止なら接続しない。
    look.answers.set(HOST, [FIXTURE_PUBLIC_ADDRESS, "127.0.0.1"]);
    expect((await failureOf(rpc.send(request(3), never()))).code).toBe("not_sent");
    expect(p.connections).toBe(1);
  });

  test("束は `maxAgeMs` で捨てて作り直し、その時に名前を解決し直す（解決の変化を拾う）", async () => {
    const p = await peer();
    const look = lookupOf();
    const guarded = guardedTo({ [HOST]: p.port }, { reuse: { ...REUSE, maxAgeMs: 60 }, lookup: look.fn });
    const rpc = rpcOf(guarded);
    expect(await rpc.send(request(1), never())).toBe(ok(1));
    expect(await rpc.send(request(2), never())).toBe(ok(2));
    expect(p.connections).toBe(1);
    await sleep(90);
    expect(await rpc.send(request(3), never())).toBe(ok(3));
    expect(p.connections).toBe(2);
    expect(look.calls).toEqual([HOST, HOST]);
    // 古さで作り直す時に、禁止のアドレスに変わっていれば接続しない。
    await sleep(90);
    look.answers.set(HOST, ["169.254.169.254"]);
    expect((await failureOf(rpc.send(request(4), never()))).code).toBe("not_sent");
    expect(p.requests).toBe(3);
  });

  test("名前が引けない・解決が期限までに終わらない → 接続しない（`not_sent`）", async () => {
    const p = await peer();
    const failing: LookupFn = (_hostname, _options, callback) => callback(Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" }), []);
    expect((await failureOf(rpcOf(guardedTo({ [HOST]: p.port }, { reuse: REUSE, lookup: failing })).send(request(1), never()))).code).toBe("not_sent");
    const hanging: LookupFn = () => {};
    const slow = guardedTo({ [HOST]: p.port }, { reuse: REUSE, lookup: hanging, dns: { timeoutMs: 80, maxInFlight: 2 } });
    expect((await failureOf(rpcOf(slow).send(request(2), never()))).code).toBe("not_sent");
    expect(p.connections).toBe(0);
    expect(events.map((e) => e.code)).toEqual(["dns_failed", "dns_failed"]);
  });

  test("IP の宛先は、要求ごとに分類する（loopback の IP は、接続せずに断る）", async () => {
    const p = await peer();
    const guarded = guardedTo({}, { reuse: REUSE });
    await expect(guarded.fetch(`https://127.0.0.1:${String(p.port)}/`, { method: "POST", body: "{}" }, CONTEXT)).rejects.toMatchObject({ code: "destination_blocked" });
    await expect(guarded.fetch(`https://[::1]:${String(p.port)}/`, { method: "POST", body: "{}" }, CONTEXT)).rejects.toBeInstanceOf(TransportError);
    expect(p.connections).toBe(0);
  });

  test("束は origin ごと: 別の host は別の接続で、それぞれ判定する", async () => {
    const a = await peer();
    const b = await peer();
    const look = lookupOf();
    const guarded = guardedTo({ [HOST]: a.port, [OTHER_HOST]: b.port }, { reuse: REUSE, lookup: look.fn });
    expect(await rpcOf(guarded).send(request(1), never())).toBe(ok(1));
    expect(await rpcOf(guarded, { host: OTHER_HOST }).send(request(2), never())).toBe(ok(2));
    expect(await rpcOf(guarded).send(request(3), never())).toBe(ok(3));
    expect([a.connections, a.requests, b.connections, b.requests]).toEqual([1, 2, 1, 1]);
    expect(look.calls).toEqual([HOST, OTHER_HOST]);
    // 片方の名前が禁止になっても、もう片方の束は使える（相手が閉じた後の張り直しで、片方だけが断られる）。
    look.answers.set(OTHER_HOST, ["192.168.1.1"]);
    for (const socket of b.sockets) socket.destroy();
    await sleep(50);
    expect((await failureOf(rpcOf(guarded, { host: OTHER_HOST }).send(request(4), never()))).code).toBe("not_sent");
    expect(await rpcOf(guarded).send(request(5), never())).toBe(ok(5));
  });
});

describe("自動の再送をしない（使い回した接続が切れていても）", () => {
  test("使い回した接続で、相手が要求を読んだ後に切る → `outcome_unknown`。要求は増えない（送り直さない）", async () => {
    let cut = false;
    const p = await peer((request, response, body) => {
      if (cut) {
        request.socket.destroy();
        return;
      }
      answerOk(request, response, body);
    });
    const guarded = guardedTo({ [HOST]: p.port }, { reuse: REUSE });
    const rpc = rpcOf(guarded);
    expect(await rpc.send(request(1), never())).toBe(ok(1));
    cut = true;
    const failure = await failureOf(rpc.send(request(2), never()));
    expect({ code: failure.code, delivery: failure.delivery }).toEqual({ code: "outcome_unknown", delivery: "maybe_delivered" });
    await sleep(150);
    expect(p.requests).toBe(2);
    expect(p.connections).toBe(1);
    // 次の呼び出しは、新しい接続で普通に通る（前の要求は出し直されない）。
    cut = false;
    expect(await rpc.send(request(3), never())).toBe(ok(3));
    expect(p.requests).toBe(3);
    expect(p.connections).toBe(2);
  });

  test("相手が、使っていない接続を先に閉じる（keep-alive の期限）→ 呼び出しの数より多い要求は、決して届かない", async () => {
    const p = await peer(answerOk, { keepAliveTimeout: 40 });
    const guarded = guardedTo({ [HOST]: p.port }, { reuse: REUSE });
    const rpc = rpcOf(guarded);
    let sent = 0;
    const succeeded: number[] = [];
    for (let round = 0; round < 6; round += 1) {
      sent += 1;
      const id = sent;
      await rpc.send(request(id), never()).then(
        () => void succeeded.push(id),
        (error: unknown) => {
          expect(error).toBeInstanceOf(HttpsJsonRpcError);
          // 切れた接続に当たった時は、「送っていない」とは言わない。
          expect((error as HttpsJsonRpcError).delivery).toBe("maybe_delivered");
        },
      );
      // 相手の期限の前後で送る（閉じる瞬間に当たることがある）。
      await sleep(round % 2 === 0 ? 38 : 60);
    }
    await sleep(100);
    // 要求ごとに: 同じ id は、多くても 1 回しか届かない。成功した呼び出しの要求は、ちょうど 1 回届いている。
    for (let id = 1; id <= sent; id += 1) expect(p.ids.filter((seen) => seen === id).length, `id ${String(id)}`).toBeLessThanOrEqual(1);
    for (const id of succeeded) expect(p.ids.filter((seen) => seen === id).length).toBe(1);
  });

  test("使い回した接続の上で、「接続の失敗」の符号を名乗る失敗が起きても、「送っていない」とは言わない（接続を作る所から出た失敗だけが `not_sent`）", async () => {
    let cut = false;
    const p = await peer((request, response, body) => {
      if (cut) {
        // 要求を読んだ後に、`ECONNREFUSED` を名乗る理由で接続を壊す（相手の側の事情は、こちらの分類を変えない）。
        request.socket.destroy(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
        return;
      }
      answerOk(request, response, body);
    });
    const guarded = guardedTo({ [HOST]: p.port }, { reuse: REUSE });
    expect(await rpcOf(guarded).send(request(1), never())).toBe(ok(1));
    cut = true;
    // 守りの層を直接呼ぶ: 中断の理由に「接続の失敗」の符号を持たせても、接続を作る所から出た失敗でなければ `connect_failed` にしない。
    const controller = new AbortController();
    const pending = guarded.fetch(URL_OF(HOST), { method: "POST", body: request(2), signal: controller.signal }, CONTEXT).then(
      () => "ok",
      (error: unknown) => (error as TransportError).code,
    );
    await sleep(60);
    controller.abort(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
    expect(await pending).not.toBe("connect_failed");
    expect(p.ids).toEqual([1, 2]);
  });

  test("使っていない接続を相手が閉じた後（確かに閉じた後）の呼び出し: 新しい接続で 1 回だけ届く", async () => {
    const p = await peer();
    const rpc = rpcOf(guardedTo({ [HOST]: p.port }, { reuse: REUSE }));
    expect(await rpc.send(request(1), never())).toBe(ok(1));
    for (const socket of p.sockets) socket.destroy();
    await sleep(60);
    expect(await rpc.send(request(2), never())).toBe(ok(2));
    expect(p.ids).toEqual([1, 2]);
    expect(p.connections).toBe(2);
  });

  test("使い回しの道でも、証明書を信じない相手には要求を出さない（`not_sent`・要求 0）", async () => {
    const p = await peer();
    // 試験の CA を渡さない transport: 握手で止まる。
    const rpc = rpcOf(guardedTo({ [HOST]: p.port }, { reuse: REUSE, tls: {} }));
    const failure = await failureOf(rpc.send(request(1), never()));
    expect({ code: failure.code, delivery: failure.delivery }).toEqual({ code: "not_sent", delivery: "not_sent" });
    expect(p.requests).toBe(0);
    expect(events.map((e) => e.code)).toEqual(["connect_failed"]);
  });

  test("名前の解決を待っている間に取り消す → すぐに `cancelled`。解決が後で終わっても、要求は出ない", async () => {
    const p = await peer();
    const look = lookupOf();
    look.delayMs = 150;
    const rpc = rpcOf(guardedTo({ [HOST]: p.port }, { reuse: REUSE, lookup: look.fn }));
    const controller = new AbortController();
    const started = performance.now();
    const pending = failureOf(rpc.send(request(1), controller.signal));
    await sleep(30);
    controller.abort();
    expect((await pending).code).toBe("cancelled");
    expect(performance.now() - started).toBeLessThan(140);
    await sleep(250);
    expect(p.requests).toBe(0);
    // 次の呼び出しは通る。
    expect(await rpc.send(request(2), never())).toBe(ok(2));
    expect(p.ids).toEqual([2]);
  });

  test("転送（3xx）に従わない・421 でも送り直さない（使い回しでも）", async () => {
    let status = 302;
    const p = await peer((_request, response) => {
      response.writeHead(status, status === 302 ? { location: `https://${HOST}/elsewhere` } : {});
      response.end();
    });
    const rpc = rpcOf(guardedTo({ [HOST]: p.port }, { reuse: REUSE }));
    await failureOf(rpc.send(request(1), never()));
    expect(p.requests).toBe(1);
    status = 421;
    await failureOf(rpc.send(request(2), never()));
    await sleep(100);
    expect(p.requests).toBe(2);
  });

  test("取り消した呼び出しは `cancelled`。その後の呼び出しは通る（取り消した要求は出し直されない）", async () => {
    let hold = true;
    const p = await peer((request, response, body) => {
      if (hold) return;
      answerOk(request, response, body);
    });
    const rpc = rpcOf(guardedTo({ [HOST]: p.port }, { reuse: REUSE }));
    const controller = new AbortController();
    const pending = failureOf(rpc.send(request(1), controller.signal));
    await sleep(80);
    controller.abort();
    expect((await pending).code).toBe("cancelled");
    hold = false;
    expect(await rpc.send(request(2), never())).toBe(ok(2));
    await sleep(100);
    expect(p.requests).toBe(2);
    expect(p.methods).toEqual(["eth_chainId", "eth_chainId"]);
  });
});

describe("送信（`eth_sendRawTransaction`）は、使い回した接続では出さない", () => {
  test("使い回す transport だけを渡した時: 送信の要求は、出さずに断る（`request_refused`・接続 0・要求 0）", async () => {
    const p = await peer();
    const rpc = rpcOf(guardedTo({ [HOST]: p.port }, { reuse: REUSE }));
    for (const method of ["eth_sendRawTransaction", "eth_sendTransaction"]) {
      const failure = await failureOf(rpc.send(request(1, method, ["0x00"]), never()));
      expect({ code: failure.code, delivery: failure.delivery }).toEqual({ code: "request_refused", delivery: "not_sent" });
    }
    expect([p.connections, p.requests]).toEqual([0, 0]);
  });

  test("使い回した接続で出すのは、決まった読み取りの method だけ: 一覧に無い method（知らない送信・綴りの違う名前）は、出さずに断る", async () => {
    const p = await peer();
    const rpc = rpcOf(guardedTo({ [HOST]: p.port }, { reuse: REUSE }));
    for (const method of ["eth_sendRawTransactionSync", "ETH_SENDRAWTRANSACTION", "eth_SendRawTransaction", "eth_sendrawtransaction", " eth_sendRawTransaction", "eth_sendBundle", "personal_sendTransaction", "eth_call ", "debug_traceCall", ""]) {
      const failure = await failureOf(rpc.send(request(1, method, []), never()));
      expect({ method, code: failure.code, delivery: failure.delivery }).toEqual({ method, code: "request_refused", delivery: "not_sent" });
    }
    // batch（配列）は、1 つの要求でないので断る（中に送信があっても、読み取りの道を通らない）。
    const batch = JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }, { jsonrpc: "2.0", id: 2, method: "eth_sendRawTransaction", params: ["0x00"] }]);
    expect((await failureOf(rpc.send(batch, never()))).code).toBe("request_refused");
    expect([p.connections, p.requests]).toEqual([0, 0]);
  });

  test("一覧に無い method は、送信用の transport があれば、そちら（新しい接続）で出す。読み取りの method は使い回す", async () => {
    const p = await peer();
    const routes = { [HOST]: p.port };
    const rpc = rpcOf(guardedTo(routes, { reuse: REUSE }), { guardedForSend: guardedTo(routes) });
    const reads = ["eth_chainId", "eth_blockNumber", "eth_getBlockByNumber", "eth_getBlockByHash", "eth_getStorageAt", "eth_getCode", "eth_call", "eth_getBalance", "eth_getTransactionCount", "eth_getLogs", "eth_getTransactionReceipt", "eth_getTransactionByHash", "eth_estimateGas", "eth_maxPriorityFeePerGas"];
    let id = 0;
    for (const method of reads) expect(await rpc.send(request((id += 1), method), never())).toBe(ok(id));
    expect(p.connections).toBe(1);
    for (const method of ["eth_sendRawTransactionSync", "eth_feeHistory"]) {
      const before = p.connections;
      expect(await rpc.send(request((id += 1), method), never())).toBe(ok(id));
      expect(p.connections).toBe(before + 1);
    }
  });

  test("送信用の transport を渡した時: 読み取りは使い回し、送信は毎回新しい接続で 1 回だけ", async () => {
    const p = await peer();
    const routes = { [HOST]: p.port };
    const rpc = rpcOf(guardedTo(routes, { reuse: REUSE }), { guardedForSend: guardedTo(routes) });
    expect(await rpc.send(request(1), never())).toBe(ok(1));
    expect(await rpc.send(request(2), never())).toBe(ok(2));
    expect(p.connections).toBe(1);
    expect(await rpc.send(request(3, "eth_sendRawTransaction", ["0x00"]), never())).toBe(ok(3));
    expect(p.connections).toBe(2);
    expect(await rpc.send(request(4, "eth_sendRawTransaction", ["0x01"]), never())).toBe(ok(4));
    expect(p.connections).toBe(3);
    expect(await rpc.send(request(5), never())).toBe(ok(5));
    expect(p.connections).toBe(3);
    expect(p.methods).toEqual(["eth_chainId", "eth_chainId", "eth_sendRawTransaction", "eth_sendRawTransaction", "eth_chainId"]);
  });

  test("使い回さない transport を渡した時: 送信も今までどおり通る（呼び出しごとに新しい接続）", async () => {
    const p = await peer();
    const rpc = rpcOf(guardedTo({ [HOST]: p.port }));
    expect(await rpc.send(request(1, "eth_sendRawTransaction", ["0x00"]), never())).toBe(ok(1));
    expect([p.connections, p.requests]).toEqual([1, 1]);
  });

  test("送信用に、接続を使い回す transport・守りの弱い transport は受けない（作る時）", async () => {
    const p = await peer();
    const routes = { [HOST]: p.port };
    const codeOf = (work: () => unknown): string | undefined => {
      try {
        work();
      } catch (error) {
        expect(error).toBeInstanceOf(HttpsJsonRpcConfigError);
        return (error as HttpsJsonRpcConfigError).code;
      }
      return undefined;
    };
    expect(codeOf(() => rpcOf(guardedTo(routes, { reuse: REUSE }), { guardedForSend: guardedTo(routes, { reuse: REUSE }) }))).toBe("transport_policy");
    expect(codeOf(() => rpcOf(guardedTo(routes, { reuse: REUSE }), { guardedForSend: guardedTo(routes, { allowLoopback: true }) }))).toBe("transport_policy");
    const { dns: _dns, ...noDns } = { allowLoopback: false, report: () => {}, dns: undefined };
    expect(codeOf(() => rpcOf(guardedTo(routes, { reuse: REUSE }), { guardedForSend: createGuardedTransport(noDns) }))).toBe("transport_policy");
  });
});

describe("閉じる", () => {
  test("古さで捨てた束に進行中の要求が残っている時: その要求は終わりまで通り、`close()` は、捨てた束が閉じ終わるまで待つ", async () => {
    let slowNext = true;
    const p = await peer((request, response, body) => {
      if (slowNext) {
        slowNext = false;
        setTimeout(() => answerOk(request, response, body), 200);
        return;
      }
      answerOk(request, response, body);
    });
    const guarded = guardedTo({ [HOST]: p.port }, { reuse: { ...REUSE, maxAgeMs: 50 } });
    const rpc = rpcOf(guarded);
    const slow = rpc.send(request(1), never());
    await sleep(80);
    // 束は古くなっている: 次の呼び出しは新しい束（新しい接続）で通り、古い束の要求は生きたまま。
    expect(await rpc.send(request(2), never())).toBe(ok(2));
    expect(p.connections).toBe(2);
    let closed = false;
    const closing = guarded.close?.().then(() => void (closed = true));
    await sleep(30);
    expect(closed).toBe(false);
    expect(await slow).toBe(ok(1));
    await closing;
    expect(closed).toBe(true);
    await sleep(30);
    expect(p.sockets.size).toBe(0);
    expect(p.ids).toEqual([1, 2]);
  });

  test("`close()` は束を閉じる。相手の接続が残らない。閉じた後の呼び出しは、新しい束で通る", async () => {
    const p = await peer();
    const guarded = guardedTo({ [HOST]: p.port }, { reuse: REUSE });
    const rpc = rpcOf(guarded);
    expect(await rpc.send(request(1), never())).toBe(ok(1));
    expect(p.sockets.size).toBe(1);
    await guarded.close?.();
    await sleep(50);
    expect(p.sockets.size).toBe(0);
    expect(await rpc.send(request(2), never())).toBe(ok(2));
    expect(p.connections).toBe(2);
  });
});
