/**
 * 本物の接続の部品で保つ形（P-T13b の 10・8。P-T8・P-T10 からの持ち越し）。相手は loopback の http の server だけ（本物の facilitator・上流・RPC には
 * 触れない）。通すのは本番の組み立てと同じ部品: 受信の facilitator への transport（`mainnetFacilitatorTransportOf`）と受信の adapter
 * （`createX402Inbound` の応答の決まりの口）、上流への守りのある transport（`createGuardedTransport`）。
 *
 * - facilitator へ: 宛先は origin だけ（path は `/verify`・`/settle` ちょうど。query なし）。転送（3xx）を追わない（行き先には 1 回も届かず、token も
 *   届かない）。束の origin でない宛先には、接続も作らない。
 * - 診断と例外に、token・URL・port が出ない（transport の知らせは、閉じた一覧の語だけ）。
 * - 上流へ: 送る URL の文字列（path と query）が、そのまま届く。転送を追わない（呼ぶ側が `redirect: "follow"` を渡しても）。
 * - 接続の使い回し（P-T13b の 2a）を有効にしても同じ（末尾の describe。温めた 1 本の接続の上で確かめる）。RPC の読み取りの使い回しでの転送の拒否は、
 *   `tests/wire/guarded-transport-reuse.test.ts`（「転送（3xx）に従わない…」）にもある。
 * - 「接続も作らない」は、相手が受けた TCP の接続の数（0）で確かめる。
 * 上流の試験は、守りのある transport を直接通す（動的な上流の adapter を通した URL の保存は、`tests/wire` の動的な上流の試験の範囲）。
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";

import { createX402Inbound } from "../../src/adapters/inbound/x402.js";
import { mainnetFacilitatorTransportOf, originPinnedTransport } from "../../src/main.js";
import { createGuardedTransport, TransportError, type TransportEvent } from "../../src/net/guarded-fetch.js";
import type { InboundOffer, PaymentCredential } from "../../src/ports/inbound.js";
import type { DiagnosticsSink } from "../../src/shared/diagnostics.js";
import { MAINNET_NETWORK } from "../fixtures/mainnet-shape-config.js";

const TOKEN = "test-inbound-facilitator-token-0123456789abcdef";
const OFFER: InboundOffer = {
  scheme: "exact",
  network: MAINNET_NETWORK,
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  amount: "103000",
  payTo: "0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD",
  maxTimeoutSeconds: 120,
  extra: { name: "USD Coin", version: "2", challengeNonce: `0x${"0".repeat(64)}`, expiresAt: 4_000_000_000, routeBinding: "r", fundsMoveOnCredential: false, entry: "handover" },
} as unknown as InboundOffer;
const CREDENTIAL = {
  x402Version: 2,
  accepted: OFFER,
  payload: { signature: "0x", authorization: { from: `0x${"11".repeat(20)}`, to: OFFER.payTo, value: "103000", validAfter: "0", validBefore: "1", nonce: `0x${"2".repeat(64)}` } },
} as unknown as PaymentCredential;

interface Seen {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | undefined;
}
interface Peer {
  readonly origin: string;
  readonly port: number;
  readonly seen: Seen[];
  /** 相手が受けた TCP の接続の数（要求が届かなくても数える）。 */
  connections(): number;
  close(): Promise<void>;
}

const peers: Peer[] = [];
afterEach(async () => {
  for (const peer of peers.splice(0)) await peer.close();
});

async function peer(answer: (request: http.IncomingMessage, response: http.ServerResponse) => void): Promise<Peer> {
  const seen: Seen[] = [];
  const server = http.createServer((request, response) => {
    seen.push({ method: String(request.method), url: String(request.url), authorization: request.headers.authorization });
    request.resume();
    request.on("end", () => answer(request, response));
  });
  let connections = 0;
  server.on("connection", () => void (connections += 1));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const made: Peer = {
    origin: `http://127.0.0.1:${String(port)}`,
    port,
    seen,
    connections: () => connections,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  peers.push(made);
  return made;
}

const json = (status: number, body: unknown) => (_request: http.IncomingMessage, response: http.ServerResponse) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};
const redirectTo = (location: string, status = 302) => (_request: http.IncomingMessage, response: http.ServerResponse) => {
  response.writeHead(status, { location });
  response.end();
};

/** 本番の組み立てと同じ: 束の origin に固定した transport と、応答の決まりの口を持つ受信の adapter。 */
function facilitatorClient(pinnedOrigin: string, facilitatorUrl = pinnedOrigin): { rail: ReturnType<typeof createX402Inbound>; events: TransportEvent[]; diagnostics: unknown[] } {
  const events: TransportEvent[] = [];
  const diagnostics: unknown[] = [];
  const transport = mainnetFacilitatorTransportOf(pinnedOrigin, {}, (event) => void events.push(event));
  // 診断の sink（本物の口の型。積まれた写しをそのまま取る: `raw…` の欄も含めて、外に出る前の全部を見る）。
  const sink: DiagnosticsSink = { emit: (capture) => void diagnostics.push(capture) };
  const rail = createX402Inbound({
    facilitatorUrl,
    payTo: OFFER.payTo,
    transport,
    requireEntry: "handover",
    diagnostics: sink,
    profile: { bearerToken: TOKEN, verifyTimeoutMs: 5_000, settleTimeoutMs: 5_000 },
  });
  return { rail, events, diagnostics };
}

/** 外に出る文字列の全部に、token・URL・port が無いこと。 */
function expectNoSecretsIn(values: readonly unknown[], hidden: readonly string[]): void {
  const text = JSON.stringify(values);
  for (const each of hidden) expect(text).not.toContain(each);
}

describe("facilitator へ: origin だけの宛先・転送を追わない・token と URL を診断に出さない", () => {
  test("verify と settle は、束の origin の `/verify`・`/settle` ちょうど（query なし）へ、POST で、token つきで 1 回ずつ届く", async () => {
    const facilitator = await peer(json(200, { isValid: true, payer: `0x${"11".repeat(20)}` }));
    const { rail, events, diagnostics } = facilitatorClient(facilitator.origin);
    expect(await rail.profile!.verify(OFFER, CREDENTIAL)).toEqual({ status: 200, body: { isValid: true, payer: `0x${"11".repeat(20)}` } });
    await rail.profile!.settle(OFFER, CREDENTIAL);
    expect(facilitator.seen).toEqual([
      { method: "POST", url: "/verify", authorization: `Bearer ${TOKEN}` },
      { method: "POST", url: "/settle", authorization: `Bearer ${TOKEN}` },
    ]);
    expectNoSecretsIn([events, diagnostics], [TOKEN, facilitator.origin, String(facilitator.port)]);
    // 応答の決まりの口（`profile.verify`・`profile.settle`）は、診断を 1 つも積まない（診断は adapter の verify・settle の道だけが積む）。
    // ここで外に出るものは、transport の知らせだけ。それに token・URL・port が無いことを、上で確かめている。
    expect(diagnostics).toEqual([]);
    expect(events.every((event) => typeof event.code === "string")).toBe(true);
  });

  test.each([301, 302, 303, 307, 308])("転送（%i）を追わない: 行き先には 1 回も届かず、token も届かない。答えは「応答なし」", async (status) => {
    const elsewhere = await peer(json(200, { isValid: true, payer: `0x${"11".repeat(20)}` }));
    const facilitator = await peer(redirectTo(`${elsewhere.origin}/verify`, status));
    const { rail, events, diagnostics } = facilitatorClient(facilitator.origin);
    expect(await rail.profile!.verify(OFFER, CREDENTIAL)).toBeUndefined();
    expect(await rail.profile!.settle(OFFER, CREDENTIAL)).toBeUndefined();
    expect(facilitator.seen.map((each) => each.url)).toEqual(["/verify", "/settle"]);
    expect(elsewhere.seen).toEqual([]);
    expect(elsewhere.connections()).toBe(0);
    expectNoSecretsIn([events, diagnostics], [TOKEN, facilitator.origin, elsewhere.origin, String(facilitator.port), String(elsewhere.port)]);
  });

  test("同じ origin の別の path への転送も追わない（`/verify` → `/settle` に化けない）", async () => {
    const facilitator = await peer((request, response) => {
      if (request.url === "/verify") redirectTo("/settle")(request, response);
      else json(200, { success: true })(request, response);
    });
    const { rail } = facilitatorClient(facilitator.origin);
    expect(await rail.profile!.verify(OFFER, CREDENTIAL)).toBeUndefined();
    expect(facilitator.seen.map((each) => each.url)).toEqual(["/verify"]);
  });

  test("束の origin でない宛先（別の loopback の port）には、接続も作らない（`destination_blocked`）。知らせは閉じた語だけ", async () => {
    const approved = await peer(json(200, { isValid: true }));
    const other = await peer(json(200, { isValid: true }));
    // 束の origin は approved。adapter が other を向いていても、transport が送出の前に止める。
    const { rail, events, diagnostics } = facilitatorClient(approved.origin, other.origin);
    expect(await rail.profile!.verify(OFFER, CREDENTIAL)).toBeUndefined();
    expect(await rail.profile!.settle(OFFER, CREDENTIAL)).toBeUndefined();
    expect(other.seen).toEqual([]);
    expect(approved.seen).toEqual([]);
    expect(other.connections()).toBe(0);
    expect(approved.connections()).toBe(0);
    expect(events.map((event) => event.code)).toEqual(["destination_blocked", "destination_blocked"]);
    // 知らせの欄は、理由の語・操作の名前・方針の版・経路の札だけ（宛先を運ぶ欄は無い）。
    for (const event of events) expect(Object.keys(event).filter((key) => !["code", "operation", "policy", "routeId"].includes(key))).toEqual([]);
    expectNoSecretsIn([events, diagnostics], [TOKEN, approved.origin, other.origin, String(approved.port), String(other.port)]);
  });

  test("transport の例外の文と知らせに、宛先・token が入らない（接続できない facilitator）", async () => {
    const gone = await peer(json(200, {}));
    await gone.close();
    const events: TransportEvent[] = [];
    const transport = mainnetFacilitatorTransportOf(gone.origin, {}, (event) => void events.push(event));
    const error = await transport.fetch(`${gone.origin}/verify`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: "{}" }, { operation: "inbound_verify" }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(TransportError);
    expectNoSecretsIn([String(error), (error as Error).message, events], [TOKEN, gone.origin, String(gone.port), "127.0.0.1"]);
    for (const event of events) expect(Object.keys(event).filter((key) => !["code", "operation", "policy", "routeId"].includes(key))).toEqual([]);
  });
});

describe("上流へ: 送る URL の文字列がそのまま届く・転送を追わない", () => {
  const upstreamTransport = (events: TransportEvent[] = []) => createGuardedTransport({ allowLoopback: true, report: (event) => void events.push(event), dns: { timeoutMs: 3_000, maxInFlight: 16 } });

  test.each([
    "/v1/data",
    "/v1/data?b=2&a=1",
    "/v1/data?q=%2F%20y&empty=&x=%E3%81%82",
    "/v1/a%2Fb/c;param?x=1&x=2",
    "/v1/data?",
    "/V1/Data/?Key=Value",
  ])("path と query は、順序も符号化もそのまま: %s", async (target) => {
    const upstream = await peer(json(200, { ok: true }));
    const response = await upstreamTransport().fetch(`${upstream.origin}${target}`, { method: "GET" }, { operation: "dynamic_unpaid" });
    expect(response.status).toBe(200);
    await response.arrayBuffer();
    expect(upstream.seen.map((each) => each.url)).toEqual([target]);
  });

  test.each([301, 302, 303, 307, 308])("転送（%i）を追わない: 行き先には 1 回も届かない。呼ぶ側が `redirect: \"follow\"` を渡しても同じ", async (status) => {
    const elsewhere = await peer(json(200, { ok: true }));
    const upstream = await peer(redirectTo(`${elsewhere.origin}/v1/data`, status));
    const events: TransportEvent[] = [];
    const transport = upstreamTransport(events);
    for (const init of [{ method: "GET" }, { method: "GET", redirect: "follow" as const }, { method: "GET", redirect: "manual" as const }]) {
      const error = await transport.fetch(`${upstream.origin}/v1/data`, { ...init, headers: { "payment-signature": "signed-header-that-must-not-travel" } }, { operation: "dynamic_paid" }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(TransportError);
    }
    expect(upstream.seen.map((each) => each.url)).toEqual(["/v1/data", "/v1/data", "/v1/data"]);
    expect(elsewhere.seen).toEqual([]);
    expect(elsewhere.connections()).toBe(0);
    expectNoSecretsIn([events], [upstream.origin, elsewhere.origin, "signed-header-that-must-not-travel"]);
  });
});

/**
 * 接続の使い回し（P-T13b の 2a の道）を有効にした transport でも、同じ形を保つ（P-T13b の 10）。本番の組み立ては、facilitator と上流への transport で
 * 使い回しを使わない（使うのは RPC の読み取りだけ）。ここでは、使い回しを有効にしても、決まりが弱まらないことを固定する: 先に 1 本の接続を温め、
 * **同じ接続の上で**（相手が受けた TCP の接続の数で確かめる）転送・宛先・URL の決まりを見る。
 */
describe("接続の使い回しでも: 転送を追わない・宛先の固定・URL はそのまま", () => {
  // origin ごとの接続は 1 本まで（続けて出す要求が、必ず同じ接続に乗る。上限が 2 以上だと、直後の要求は 2 本目を張ることがある）。
  const REUSE = { maxAgeMs: 60_000, keepAliveMs: 4_000, maxConnectionsPerOrigin: 1 };
  // 作った transport は、試験が途中で落ちても閉じる。
  const opened: { close?: () => Promise<void> }[] = [];
  afterEach(async () => {
    for (const each of opened.splice(0)) await each.close?.();
  });
  const reusing = (events: TransportEvent[]) => {
    const made = createGuardedTransport({ allowLoopback: true, report: (event) => void events.push(event), dns: { timeoutMs: 3_000, maxInFlight: 16 }, reuse: REUSE });
    opened.push(made);
    return made;
  };
  const failureOf = (pending: Promise<unknown>): Promise<unknown> =>
    pending.then(
      () => undefined,
      (e: unknown) => e,
    );

  test("facilitator の形（origin の固定）: 温めた接続の上で、転送（3xx）を追わない。行き先には TCP の接続も届かない。束の origin でない宛先には接続を作らない", async () => {
    let redirect: string | undefined;
    const elsewhere = await peer(json(200, { isValid: true }));
    const other = await peer(json(200, { isValid: true }));
    const facilitator = await peer((request, response) => (redirect === undefined ? json(200, { isValid: true }) : redirectTo(redirect))(request, response));
    const events: TransportEvent[] = [];
    const inner = reusing(events);
    expect(inner.reusesConnections).toBe(true);
    const transport = originPinnedTransport(inner, new Set([facilitator.origin]), (event) => void events.push(event));
    // 包んでも、接続を使い回す transport であることと、閉じる口は、そのまま見える（送信を使い回しの接続で出さない判定が、包みで誤らない）。
    expect(transport.reusesConnections).toBe(true);
    expect(transport.close).toBe(inner.close);
    const plain = mainnetFacilitatorTransportOf(facilitator.origin, {}, () => {});
    expect("reusesConnections" in plain ? plain.reusesConnections : false).toBe(false);
    const post = (url: string) => transport.fetch(url, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: "{}" }, { operation: "inbound_verify" });
    // 温める: 2 回の要求が、1 本の接続で届く。
    for (const path of ["/verify", "/settle"]) {
      const response = await post(`${facilitator.origin}${path}`);
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    }
    expect(facilitator.connections()).toBe(1);
    // 同じ接続の上で、転送を返す。追わない（別の origin へも、同じ origin の別の path へも）。
    // 転送の種類ごとに、直前に温め直す（前の転送で接続が閉じていても、温めた直後の接続の数を覚える）。転送の要求の後に接続の数が
    // 増えていなければ、その要求は温めた接続で届いている（origin ごとの接続は 1 本まで）。
    for (const location of [`${elsewhere.origin}/verify`, "/settle"]) {
      redirect = undefined;
      const warm = await post(`${facilitator.origin}/verify`);
      expect(warm.status).toBe(200);
      await warm.arrayBuffer();
      const warmed = facilitator.connections();
      redirect = location;
      const before = facilitator.seen.length;
      expect(await failureOf(post(`${facilitator.origin}/verify`))).toBeInstanceOf(TransportError);
      expect(facilitator.seen.slice(before).map((each) => each.url)).toEqual(["/verify"]);
      expect(facilitator.connections()).toBe(warmed);
    }
    expect(elsewhere.connections()).toBe(0);
    expect(elsewhere.seen).toEqual([]);
    // 束の origin でない宛先は、使い回しの transport に届く前に止まる（接続 0）。
    expect(await failureOf(post(`${other.origin}/verify`))).toBeInstanceOf(TransportError);
    expect(other.connections()).toBe(0);
    expect(events.at(-1)?.code).toBe("destination_blocked");
    // 転送の後も、次の要求は通る（宛先も path も変わらない）。
    redirect = undefined;
    const again = await post(`${facilitator.origin}/verify`);
    expect(again.status).toBe(200);
    await again.arrayBuffer();
    expect(facilitator.seen.at(-1)).toEqual({ method: "POST", url: "/verify", authorization: `Bearer ${TOKEN}` });
    expectNoSecretsIn([events], [TOKEN, facilitator.origin, elsewhere.origin, other.origin, String(facilitator.port), String(elsewhere.port), String(other.port)]);
  });

  test("上流の形: 温めた接続の上で、path と query はそのまま届く。転送（3xx）を追わない（`redirect: \"follow\"` でも）。行き先には TCP の接続も届かない", async () => {
    let redirect: string | undefined;
    const elsewhere = await peer(json(200, { ok: true }));
    const upstream = await peer((request, response) => (redirect === undefined ? json(200, { ok: true }) : redirectTo(redirect, 307))(request, response));
    const events: TransportEvent[] = [];
    const transport = reusing(events);
    const targets = ["/v1/data", "/v1/data?b=2&a=1", "/v1/data?q=%2F%20y&empty=&x=%E3%81%82", "/v1/a%2Fb/c;param?x=1&x=2", "/V1/Data/?Key=Value"];
    for (const target of targets) {
      const response = await transport.fetch(`${upstream.origin}${target}`, { method: "GET" }, { operation: "dynamic_unpaid" });
      expect(response.status).toBe(200);
      await response.arrayBuffer();
    }
    expect(upstream.seen.map((each) => each.url)).toEqual(targets);
    expect(upstream.connections()).toBe(1);
    // 呼び方ごとに、直前に温め直す。転送の要求の後に接続の数が増えていなければ、温めた接続で届いている。
    for (const init of [{ method: "GET" }, { method: "GET", redirect: "follow" as const }]) {
      redirect = undefined;
      const warm = await transport.fetch(`${upstream.origin}/warm`, { method: "GET" }, { operation: "dynamic_unpaid" });
      expect(warm.status).toBe(200);
      await warm.arrayBuffer();
      const warmed = upstream.connections();
      redirect = `${elsewhere.origin}/v1/data`;
      expect(await failureOf(transport.fetch(`${upstream.origin}/v1/data?x=1`, { ...init, headers: { "payment-signature": "signed-header-that-must-not-travel" } }, { operation: "dynamic_paid" }))).toBeInstanceOf(TransportError);
      expect(upstream.connections()).toBe(warmed);
    }
    expect(upstream.seen.slice(targets.length).map((each) => each.url)).toEqual(["/warm", "/v1/data?x=1", "/warm", "/v1/data?x=1"]);
    expect(elsewhere.connections()).toBe(0);
    expect(elsewhere.seen).toEqual([]);
    expectNoSecretsIn([events], [upstream.origin, elsewhere.origin, "signed-header-that-must-not-travel"]);
  });
});
