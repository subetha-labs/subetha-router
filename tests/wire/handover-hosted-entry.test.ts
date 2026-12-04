/**
 * hosted の credential handover の wire（`docs/handover-hosted-enable.md` §7、AC-3〜AC-6）: 公開の入口（MCP の ingress + x402 の proxy）を、
 * 実 `startRouter` の子の前に置き、**手を加えていない `@x402/fetch` が公開の URL だけで zUSDC を払い、上流用の署名を受け取る**（Router の principal を知らない）ことを確かめる。
 * - Router の設定は hosted の生成と同じ形: `hostedHandoverConfigOf` の節（zUSDC のプロファイル 1 つ・定数の上限）、`subetha-exact` の静的 route と adapter の上限（`HOSTED_EXACT.limits`）、
 *   動的の節、買い手に示す基点（`ROUTER_X402_ENTRY_BASE_URL`）。
 * - 相手: 合成 Coordinator（zUSDC の受信）、x402 の Provider の fixture（上流）。資金は動かない。外へは出ない。
 * - この試験は Caddy を持たない（送信元は接続元の address から決まる）。
 */
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { createMcpIngress } from "../../src/mcp/ingress.js";
import { sourceOfRequest } from "../../src/mcp/server.js";
import { createX402Proxy } from "../../src/mcp/x402-proxy.js";
import { HOSTED_EXACT, HOSTED_HANDOVER, hostedHandoverConfigOf } from "../../tools/remote-mcp-config.js";
import { ALICE, EXACT_ROUTE, NETWORK, PROVIDER_PAY_TO, UPSTREAM_AMOUNT, ZUSDC, filesUnder, principalHeaders, removeHarnessDir, startHandoverHarness, type HandoverHarness } from "../fixtures/handover-harness.js";
import { FIXTURE_TX, standardAccept, startX402Upstream, type X402Upstream } from "../fixtures/dynamic/x402-upstream.js";
import { startListening, type Listening } from "../fixtures/loopback.js";
import { generateTestTls, type TlsMaterial } from "../fixtures/tls/generate.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const PUBLIC_ORIGIN = "https://router.example.test";
/** 上流の URL（クエリつき。`{target}` の中に入る。値は canary）。 */
const UPSTREAM = "https://provider.test/v1/paid?symbol=ETH&canary=hosted-target-canary";
const UPSTREAM_PATH = "/v1/paid?symbol=ETH&canary=hosted-target-canary";
const TARGET = Buffer.from(UPSTREAM, "utf8").toString("base64url");
/** 注文の額: 上流の額（fixture の 1000）+ hosted の固定の手数料。 */
const ORDER_AMOUNT = String(BigInt(UPSTREAM_AMOUNT) + BigInt(HOSTED_HANDOVER.fee.flat));
const freshOrder = (): string => randomBytes(32).toString("hex");
const pathOf = (pay: string, order: string): string => `/x402/v1/handover/${pay}/${order}/${TARGET}`;

let TLS: TlsMaterial;
beforeAll(() => {
  TLS = generateTestTls();
});
afterAll(() => {
  TLS.cleanup();
});

interface Hosted { readonly h: HandoverHarness; readonly publicUrl: string; readonly notes: string[]; close(): Promise<void> }

/**
 * hosted の形の Router（`handover` = false なら節の無い構成 = 止める口で入れ替えた第 1 段）と、その前の公開の入口。
 * 入口の配線は `tools/remote-mcp.ts` と同じ（固定の principal、送信元は入口が導く、この口の `pay` は zUSDC だけ）。
 */
async function boot(handover: boolean): Promise<Hosted> {
  const h = await startHandoverHarness({ tls: TLS, pays: ["zusdc"], entries: true, skipRouter: true });
  const base = structuredClone(h.document) as { router: Record<string, unknown>; subethaExact?: unknown };
  const { handover: _fixtureHandover, ...router } = base.router;
  const document = {
    ...base,
    router: { ...router, ...(handover ? { handover: hostedHandoverConfigOf(h.vaultDir) } : {}) },
    // adapter の上限は hosted の値（注文の作成の枠を静的 route と共有する）。
    subethaExact: { limits: { ...HOSTED_EXACT.limits }, unansweredVerifyIsUnknown: true },
  };
  (h.env as Record<string, string>)["ROUTER_X402_ENTRY_BASE_URL"] = PUBLIC_ORIGIN;
  await h.startRouter({ document });
  const notes: string[] = [];
  const proxy = createX402Proxy({
    routeIds: [EXACT_ROUTE],
    ...(handover ? { handover: { pays: ["zusdc"] } } : {}),
    childBaseUrl: h.router.baseUrl,
    principalId: ALICE.id,
    token: ALICE.token,
    sourceOf: (request) => sourceOfRequest(request.headers, request.socket.remoteAddress),
    note: (message) => notes.push(message),
  });
  const ingress = createMcpIngress({ note: (message) => notes.push(message), handle: async (_request, response) => void response.writeHead(404).end(), x402Proxy: proxy });
  await new Promise<void>((resolve) => ingress.listen(0, "127.0.0.1", () => resolve()));
  const publicUrl = `http://127.0.0.1:${(ingress.address() as AddressInfo).port}`;
  return {
    h,
    publicUrl,
    notes,
    async close() {
      ingress.closeAllConnections();
      await new Promise<void>((resolve) => ingress.close(() => resolve()));
      await h.stopAll();
      removeHarnessDir(h);
    },
  };
}

/** 実物のクライアント: signer・network・zUSDC を払ってよい資産に足す設定だけ。Router の principal も独自のヘッダーも持たない。 */
function standardClient() {
  const account = privateKeyToAccount(generatePrivateKey());
  let signatures = 0;
  const signer = { address: account.address, signTypedData: async (args: Parameters<typeof account.signTypedData>[0]) => { signatures += 1; return account.signTypedData(args); } };
  const client = x402Client.fromConfig({
    schemes: [{ network: NETWORK as `${string}:${string}`, client: new ExactEvmScheme(signer as never) }],
    spendControls: { allowedAssets: [{ network: NETWORK as `${string}:${string}`, asset: ZUSDC, maxAmountPerPayment: "20000" }] },
  });
  const exchanges: { status: number; sent: Record<string, string>; received: Record<string, string> }[] = [];
  const recording: typeof fetch = async (input, init) => {
    const request = new Request(input as Parameters<typeof fetch>[0] as string, init);
    const response = await fetch(request.clone());
    exchanges.push({ status: response.status, sent: Object.fromEntries(request.headers.entries()), received: Object.fromEntries(response.headers.entries()) });
    return response;
  };
  return { account, exchanges, signatures: () => signatures, fetchWithPayment: wrapFetchWithPayment(recording, client) };
}

/** 受け取ったヘッダを付けた**通常の HTTP 要求**を上流の Provider に送る（Router も入口も通らない）。 */
function requestProvider(h: HandoverHarness, header: { name: string; value: string }): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const request = https.request(
      { host: "127.0.0.1", port: h.provider.port, servername: "provider.test", ca: TLS.ca, method: "GET", path: UPSTREAM_PATH, agent: false, headers: { host: "provider.test", [header.name]: header.value } },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    request.on("error", reject);
    request.end();
  });
}

describe("有効（第 2 段の後）: 公開の入口から zUSDC で買える", () => {
  let hosted: Hosted;
  const order = freshOrder();
  let issued: { paymentId: string; header: { name: string; value: string } };
  beforeAll(async () => {
    hosted = await boot(true);
  });
  afterAll(async () => {
    await hosted?.close();
  });

  test("AC-3: 標準クライアントが公開の URL だけで 402 → 署名 1 回 → 200（上流用の署名）。`resource.url` は公開の origin。そのヘッダで上流が 200 と領収（payer = Router の送信鍵）。Router の有料の送出は 0 回", async () => {
    const { h, publicUrl } = hosted;
    const c = standardClient();
    const response = await c.fetchWithPayment(`${publicUrl}${pathOf("zusdc", order)}`);
    const body = (await response.json()) as { status: string; paymentId: string; header: { name: string; value: string } };
    expect([response.status, body.status]).toEqual([200, "credential_issued"]);
    issued = { paymentId: body.paymentId, header: body.header };
    expect([c.exchanges.map((e) => e.status), c.signatures()]).toEqual([[402, 200], 1]);
    // クライアントは Router の認証も独自のヘッダーも送っていない。
    for (const e of c.exchanges) expect(Object.keys(e.sent).filter((k) => k.startsWith("x-router") || k === "authorization")).toEqual([]);
    // 402: 公開の origin の `resource.url`（注文の値も上流の URL も含まない）。額は 上流 + hosted の手数料、資産は zUSDC、受取先は Coordinator が注文ごとに決めたもの。
    const required = decodePaymentRequiredHeader(c.exchanges[0]!.received["payment-required"]!) as unknown as { resource: { url: string }; accepts: Record<string, unknown>[] };
    expect(required.resource.url).toBe(`${PUBLIC_ORIGIN}/x402/v1/handover/zusdc`);
    expect(required.accepts).toHaveLength(1);
    expect(required.accepts[0]).toMatchObject({ scheme: "exact", network: NETWORK, asset: ZUSDC, amount: ORDER_AMOUNT });
    // 署名付きの応答に challenge は無い。
    expect(c.exchanges[1]!.received["payment-required"]).toBeUndefined();

    // 受け取ったヘッダで、買い手が自分で上流を呼ぶ。
    const paid = await requestProvider(h, body.header);
    expect(paid.status).toBe(200);
    expect(decodePaymentResponseHeader(String(paid.headers["payment-response"]))).toMatchObject({ success: true, network: NETWORK, payer: h.signer });
    // 上流が見た有料の要求は、いまの買い手の 1 回だけ（Router は送っていない）。宛先と額は上流の offer のもの。
    expect(h.provider.seen.payments).toHaveLength(1);
    const payment = h.provider.seen.payments[0] as { payload: { authorization: { from: string; to: string; value: string } } };
    expect([payment.payload.authorization.from.toLowerCase(), payment.payload.authorization.to.toLowerCase(), payment.payload.authorization.value]).toEqual([h.signer.toLowerCase(), PROVIDER_PAY_TO.toLowerCase(), UPSTREAM_AMOUNT]);

    // journal: この口の購入の行の順（release を含む受信の決済の後に発行）。Coordinator への complete は 1 回。
    const events = h.journal().filter((row) => row.paymentId === body.paymentId).map((row) => row.event);
    expect(events.slice(0, 3)).toEqual(["created", "source_credential_bound", "source_pending"]);
    expect(events.indexOf("handover_budget_reserved")).toBeGreaterThan(events.indexOf("source_pending"));
    expect(events.indexOf("handover_issuance_reserved")).toBeGreaterThan(events.indexOf("source_settled"));
    expect(events.indexOf("handover_issued")).toBeGreaterThan(events.indexOf("handover_issuance_reserved"));
    await vi.waitFor(async () => expect((await h.coordinatorCalls()).byRoute["complete"]).toBe(1), { timeout: 10_000 });
  });

  test("AC-4: 取り直しは公開の URL の素の GET で同じ値（新しい行・外への呼び出しなし）。別の注文の値では読めない。`usdc` のパスと状態の読み取りの口は公開の入口に無い（404、子へ届かない）", async () => {
    const { h, publicUrl } = hosted;
    const rows = h.journal().length;
    const calls = await h.externalCalls();
    const again = await fetch(`${publicUrl}${pathOf("zusdc", order)}`);
    const body = (await again.json()) as { status: string; header: { value: string } };
    expect([again.status, body.status, body.header.value]).toEqual([200, "credential_issued", issued.header.value]);
    expect(h.journal().length).toBe(rows);
    expect(await h.externalCalls()).toEqual(calls);
    // hosted は zUSDC だけ: `usdc` のパスは入口で 404（子の Router へ届かない = 上流の読み取りも増えない）。
    const challengesBefore = h.provider.seen.challenges;
    const usdc = await fetch(`${publicUrl}${pathOf("usdc", freshOrder())}`);
    expect([usdc.status, usdc.headers.get("payment-required")]).toEqual([404, null]);
    expect(h.provider.seen.challenges).toBe(challengesBefore);
    // 状態の読み取り（`/v1/purchases/{id}`）と一覧は、公開の入口の経路ではない。
    for (const other of [`/v1/purchases/${issued.paymentId}`, "/v1/routes", `/x402/v1/handover/zusdc/${order}`]) expect([other, (await fetch(`${publicUrl}${other}`)).status]).toEqual([other, 404]);
    // 説明の応答は公開の入口から読める（注文も offer も作らない）。
    const description = await fetch(`${publicUrl}/x402/v1/handover`);
    expect(description.status).toBe(200);
    expect(await h.externalCalls()).toEqual(calls);
  });

  test("AC-5: 注文の値・target・上流の URL は、入口の記録にも Router の記録にも journal にも無い。署名の値は保管のファイルにだけある", async () => {
    const { h, notes } = hosted;
    const logs = `${h.logs()}\n${notes.join("\n")}`;
    for (const canary of [order, TARGET, "hosted-target-canary", "provider.test", issued.header.value]) expect(logs).not.toContain(canary);
    const files = filesUnder(h.dir);
    for (const { file, text } of files) {
      // 注文の値と target はどのファイルにも無い（設計: Router は注文の値を書かない）。
      expect([file, text.includes(order), text.includes(TARGET)]).toEqual([file, false, false]);
      // 署名の値は保管のファイルにだけ。
      if (text.includes(issued.header.value)) expect(file).toBe(`vault/${issued.paymentId}.json`);
    }
    expect(files.some(({ file }) => file === `vault/${issued.paymentId}.json`)).toBe(true);
  });

  test("標準の route の経路（静的の zUSDC の route）は、この口が出ていても今までどおり 402 を返す", async () => {
    const response = await fetch(`${hosted.publicUrl}/x402/v1/routes/${EXACT_ROUTE}/resource`);
    expect(response.status).toBe(402);
    const required = decodePaymentRequiredHeader(response.headers.get("payment-required")!) as unknown as { resource: { url: string } };
    expect(required.resource.url).toBe(`${PUBLIC_ORIGIN}/x402/v1/routes/${EXACT_ROUTE}/resource`);
  });
});

describe("止めた状態（第 1 段: 節も経路も無い）", () => {
  let hosted: Hosted;
  beforeAll(async () => {
    hosted = await boot(false);
  });
  afterAll(async () => {
    await hosted?.close();
  });

  test("AC-6: この口の全てのパスが公開の入口でも Router の本体でも 404（支払いヘッダ付きでも）。注文は 1 つも作られない。標準の route の経路は通る", async () => {
    const { h, publicUrl } = hosted;
    const before = await h.externalCalls();
    const order = freshOrder();
    for (const headers of [{}, { "PAYMENT-SIGNATURE": "c2lnbmVk" }] as Record<string, string>[]) {
      for (const requestPath of ["/x402/v1/handover", pathOf("zusdc", order)]) {
        const viaIngress = await fetch(`${publicUrl}${requestPath}`, { headers });
        expect([requestPath, viaIngress.status, viaIngress.headers.get("payment-required")]).toEqual([requestPath, 404, null]);
        const direct = await fetch(`${h.router.baseUrl}${requestPath}`, { headers: { ...principalHeaders(), ...headers } });
        expect([requestPath, direct.status, direct.headers.get("payment-required")]).toEqual([requestPath, 404, null]);
      }
    }
    expect(await h.externalCalls()).toEqual(before);
    expect(h.journal().filter((row) => row.event === "created")).toEqual([]);
    expect((await fetch(`${publicUrl}/x402/v1/routes/${EXACT_ROUTE}/resource`)).status).toBe(402);
  });
});

/* ──────────────────────────────────────────────────────────────────────────────
 * 本物の入口（`startHost`）: 計画 → 設定のファイル → 子の Router → ingress と proxy の配線 → 止める口
 * ────────────────────────────────────────────────────────────────────────────── */

describe("本物の `startHost`（公開の入口と同じ計画・同じ配線）: 有効 → 止める口 → 再び有効", () => {
  const PROVIDER = "router-test";
  const BEARER = "fixture-provider-token-hosted-ho";
  const runtimeRoot = path.resolve(import.meta.dirname, "../../runtime");
  let dir: string;
  let provider: X402Upstream;
  let coordinator: Listening;
  let host: Listening | undefined;
  let hostEnv: Record<string, string>;
  const start = async (extra: Record<string, string> = {}): Promise<void> => {
    if (host !== undefined) await host.stop().catch(() => undefined);
    host = await startListening("tests/fixtures/hosted-exact-host.ts", [], { ...hostEnv, ...extra }, { listenTimeoutMs: 60_000 });
  };
  beforeAll(async () => {
    mkdirSync(runtimeRoot, { recursive: true });
    dir = mkdtempSync(path.join(runtimeRoot, "hoh-host-"));
    const tokenFile = path.join(dir, "provider.token");
    writeFileSync(tokenFile, `${BEARER}\n`, { mode: 0o600 });
    chmodSync(tokenFile, 0o600);
    const caPath = path.join(dir, "ca.pem");
    writeFileSync(caPath, TLS.ca);
    provider = await startX402Upstream(TLS, "provider.test");
    provider.state.accepts = [standardAccept({ amount: UPSTREAM_AMOUNT })];
    // 支払いつきの要求: v2 の封筒で、宛先と額が上流の offer のものなら 200 と領収（payer = 署名の `from`）。
    provider.state.pay = ({ payment }) => {
      const authorization = (payment as { payload?: { authorization?: Record<string, unknown> } } | undefined)?.payload?.authorization;
      if (authorization === undefined || String(authorization["to"]).toLowerCase() !== PROVIDER_PAY_TO.toLowerCase() || authorization["value"] !== UPSTREAM_AMOUNT) return { status: 402, body: JSON.stringify({ error: "payment_invalid" }) };
      return { status: 200, body: JSON.stringify({ ok: true }), contentType: "application/json", receipt: { success: true, network: NETWORK, transaction: FIXTURE_TX, payer: authorization["from"] } };
    };
    coordinator = await startListening("tests/fixtures/subetha-exact-facilitator.ts", ["--provider-id", PROVIDER, "--bearer", BEARER, "--chain-id", "84532", "--asset", ZUSDC, "--ttl-seconds", "300"]);
    hostEnv = {
      SUBETHA_OUTBOUND_PRIVATE_KEY: generatePrivateKey(),
      SUBETHA_ROUTER_RECEIVER: "0xF88b0f34B0d76a9f55cec6D015eC1dE849De6405",
      SUBETHA_EXACT_FACILITATOR_URL: `${coordinator.baseUrl}/p/${PROVIDER}`,
      SUBETHA_EXACT_SETTLE_FACILITATOR_URL: `${coordinator.baseUrl}/xfac`,
      SUBETHA_EXACT_TOKEN_FILE: tokenFile,
      SUBETHA_DIAGNOSTICS: "off",
      HX_JOURNAL: path.join(dir, "journal.ndjson"),
      HX_ORIGIN: PUBLIC_ORIGIN,
      HX_TEST_UPSTREAM: "https://static.provider.test/v1/static",
      HX_HANDOVER: "1",
      HX_CHILD: "tests/fixtures/hosted-handover-child.ts",
      SUBETHA_TEST_CA_PATH: caPath,
      SUBETHA_TEST_DIAL_MAP: JSON.stringify({ "provider.test": provider.port, "static.provider.test": provider.port }),
    };
  });
  afterAll(async () => {
    await host?.stop().catch(() => undefined);
    await Promise.all([provider?.close(), coordinator?.stop()]);
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  });

  test("AC-3／AC-6／AC-7: 入口の計画が出した設定で子が起動し、公開の入口から zUSDC で買える。保管は journal の隣（0700／0600）。`SUBETHA_HANDOVER=off` で作り直すと全て 404、外して作り直すと同じ署名を取り直せる", async () => {
    const order = freshOrder();
    const orderPath = pathOf("zusdc", order);
    const STATIC_PATH = `/x402/v1/routes/${HOSTED_EXACT.routeId}/resource`;

    // 1. 有効: 標準クライアントが公開の入口の URL だけで買う。
    await start();
    const c = standardClient();
    const response = await c.fetchWithPayment(`${host!.baseUrl}${orderPath}`);
    const body = (await response.json()) as { status: string; paymentId: string; header: { name: string; value: string } };
    expect([response.status, body.status, c.exchanges.map((e) => e.status), c.signatures()]).toEqual([200, "credential_issued", [402, 200], 1]);
    const required = decodePaymentRequiredHeader(c.exchanges[0]!.received["payment-required"]!) as unknown as { resource: { url: string }; accepts: Record<string, unknown>[] };
    expect(required.resource.url).toBe(`${PUBLIC_ORIGIN}/x402/v1/handover/zusdc`);
    expect(required.accepts[0]).toMatchObject({ scheme: "exact", network: NETWORK, asset: ZUSDC, amount: ORDER_AMOUNT });
    // 受け取ったヘッダで上流が 200 と領収。上流が見た有料の要求はこの 1 回だけ。
    const paid = await new Promise<{ status: number; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
      const request = https.request({ host: "127.0.0.1", port: provider.port, servername: "provider.test", ca: TLS.ca, method: "GET", path: UPSTREAM_PATH, agent: false, headers: { host: "provider.test", [body.header.name]: body.header.value } }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers }));
      });
      request.on("error", reject);
      request.end();
    });
    expect(paid.status).toBe(200);
    expect(provider.seen.payments).toHaveLength(1);
    const payer = (provider.seen.payments[0] as { payload: { authorization: { from: string } } }).payload.authorization.from;
    expect(decodePaymentResponseHeader(String(paid.headers["payment-response"]))).toMatchObject({ success: true, payer });
    // 保管の場所は入口の計画が決めたもの（journal の隣の `handover-vault`）。directory 0700、ファイル 0600。
    const vaultDir = path.join(dir, HOSTED_HANDOVER.vaultDirName);
    expect(statSync(vaultDir).mode & 0o777).toBe(0o700);
    expect(readdirSync(vaultDir)).toEqual([`${body.paymentId}.json`]);
    expect(statSync(path.join(vaultDir, `${body.paymentId}.json`)).mode & 0o777).toBe(0o600);
    const journalRows = readFileSync(path.join(dir, "journal.ndjson"), "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { paymentId: string; event: string });
    expect(journalRows.filter((row) => row.paymentId === body.paymentId).map((row) => row.event)).toContain("handover_issued");

    // 2. 止める口（第 1 段と同じ env）で作り直す: この口の全てのパスが 404（支払いヘッダ付きでも）。標準の route の経路は通る。注文は増えない。
    await start({ SUBETHA_HANDOVER: "off" });
    // Coordinator への呼び出しの数（未払いの注文は journal の外にあるので、注文が作られていないことはここで確かめる。Codex レビュー 1 回目の should）。
    const coordinatorCallsNow = async (): Promise<unknown> => ((await (await fetch(`${coordinator.baseUrl}/_fixture/calls`)).json()) as { byRoute: Record<string, number> }).byRoute;
    const coordinatorBefore = await coordinatorCallsNow();
    for (const headers of [{}, { "PAYMENT-SIGNATURE": c.exchanges[1]!.sent["payment-signature"]! }] as Record<string, string>[]) {
      for (const requestPath of ["/x402/v1/handover", orderPath, pathOf("zusdc", freshOrder())]) {
        const stopped = await fetch(`${host!.baseUrl}${requestPath}`, { headers });
        expect([requestPath, stopped.status, stopped.headers.get("payment-required")]).toEqual([requestPath, 404, null]);
      }
    }
    expect(await coordinatorCallsNow()).toEqual(coordinatorBefore);
    // 標準の route の経路は入口に残っている（404 ではなく子の Router の答え。この fixture の上流は静的 route の宛先の offer を出さないので、子は `no_matching_offer` を返す。
    // 402 が返ることは上の describe の `標準の route の経路…` が確かめている）。
    const staticReply = await fetch(`${host!.baseUrl}${STATIC_PATH}`);
    expect([staticReply.status, ((await staticReply.json()) as { reason?: string }).reason]).toEqual([502, "no_matching_offer"]);
    // 止めている間も、発行済みの署名のファイルと journal の行は残る（消さない）。
    expect(existsSync(path.join(vaultDir, `${body.paymentId}.json`))).toBe(true);
    // この口の新しい購入の行は 1 つも増えていない（止めている間に昇格した注文が無い）。
    const eventsNow = readFileSync(path.join(dir, "journal.ndjson"), "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { event: string });
    expect(eventsNow.filter((row) => row.event.startsWith("handover_")).length).toBe(journalRows.filter((row) => row.event.startsWith("handover_")).length);
    expect(eventsNow.filter((row) => row.event === "source_credential_bound").length).toBe(journalRows.filter((row) => row.event === "source_credential_bound").length);

    // 3. 止める口を外して作り直す: 同じ URL の素の GET で同じ署名を取り直せる（再署名しない: 上流が見た有料の要求は増えず、保管のファイルも同じ 1 つ）。
    await start();
    const again = await fetch(`${host!.baseUrl}${orderPath}`);
    const againBody = (await again.json()) as { status: string; header: { value: string } };
    expect([again.status, againBody.status, againBody.header.value]).toEqual([200, "credential_issued", body.header.value]);
    expect(readdirSync(vaultDir)).toEqual([`${body.paymentId}.json`]);
    expect(provider.seen.payments).toHaveLength(1);

    // 4. 不正な値の env では入口が起動しない（固定文。子も入口も開かない）。
    await host!.stop();
    host = undefined;
    await expect(startListening("tests/fixtures/hosted-exact-host.ts", [], { ...hostEnv, SUBETHA_HANDOVER: "maybe" }, { listenTimeoutMs: 20_000 })).rejects.toThrow();
  });
});
