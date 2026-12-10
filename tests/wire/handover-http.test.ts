/**
 * credential handover の配線（`docs/credential-handover-design.md` §3・§5.3 の「印」・§7・§8・§9、タスク T-7、要件 FR-H6・FR-H14・FR-H16・SR-H2・AC-4・AC-7・AC-13）。
 * 実 TCP の listener と実の HTTP の app（`createRequestListener`）を通す。3 つの組み方:
 * - **A** 偽の `RouterCore` + 偽の `HandoverCore`: 振り分け、core 無しの 404、一覧、記録に書くパス。
 * - **B** 実の `createRouterCore`（実の journal・store）+ 実の handover core（偽の rail）: 状態の参照の持ち主の照合、既存の読み取りの口、入口をまたぐ購入（外への呼び出し 0 回）。
 * - **C** 実合成（`composeRails`・`startRouter`。`dynamic`・`private` の無い構成）: 起動、照合が済んでから受付、説明の応答、停止。
 * 外へは何も送らない（loopback の listener だけ。上流・facilitator への接続は 0）。
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { loadRuntimeConfig, type RouterConfig, type RuntimeConfig } from "../../src/config.js";
import { Budget } from "../../src/core/budget.js";
import { DynamicGate } from "../../src/core/dynamic-gate.js";
import { createHandoverCore, handoverOrderDigestOf, type HandoverCore, type HandoverDescription, type HandoverOpenInput, type HandoverOpenResult, type HandoverPurchaseInput, type HandoverPurchaseResult } from "../../src/core/handover.js";
import { createHandoverVault } from "../../src/core/handover-vault.js";
import { openJournal } from "../../src/core/journal.js";
import { createRouterCore, type HandoverAttachView, type HandoverAttachment, type Projection, type RouterCore, type RouterCoreOptions } from "../../src/core/orchestrator.js";
import { QuoteLedger } from "../../src/core/quote-ledger.js";
import { IntentStore, handoverBindingOf, handoverCreatedPatch, type HandoverCreatedInput } from "../../src/core/store.js";
import { createRequestListener, type AppOptions } from "../../src/http/app.js";
import { handoverListingOf, routeListBody } from "../../src/http/projection.js";
import { composeRails, handoverCoreOptionsOf, HANDOVER_X402_WIRE_TIMEOUT_SECONDS, startRouter, type HandoverStorage, type HandoverWiring, type RouterCapabilities } from "../../src/main.js";
import type { CreateOfferRequest, InboundOffer, InboundRail, InboundVerifyResult, PaymentCredential, PreflightResult, SettleResult } from "../../src/ports/inbound.js";
import type { DestinationOffer, EvmSigningCapability, OutboundRail, PayResult } from "../../src/ports/outbound.js";
import { TEST_NETWORKS } from "../fixtures/known-networks.js";
import { createPayerSpy } from "../fixtures/mpp-payer-spy.js";
import { paymentHeader } from "../fixtures/router-harness.js";
import {
  BASE_URL,
  DST_NETWORK,
  DST_USDC,
  FakeExactInbound,
  FakeOutbound,
  FakeX402Inbound,
  HANDOVER_PAY_TO,
  SRC_NETWORK,
  T0,
  UPSTREAM_OFFER,
  USDC,
  USDC_PROFILE_ID,
  X402_MAX_TIMEOUT_SECONDS,
  ZUSDC_PROFILE_ID,
  handoverConfig,
} from "../unit/handover-core-helpers.js";

/** 注文の値（canary を兼ねる。記録・射影・一覧のどこにも現れてはいけない）。 */
const ORDER = "c0ffee".repeat(10) + "beef";
const OTHER_ORDER = "0123456789abcdef".repeat(4);
/** 上流の URL（canary の語を host と query に持つ）と、その base64url。 */
const TARGET_URL = "https://canary-host.provider.test/v1/paid?secret=target-canary";
const TARGET = Buffer.from(TARGET_URL, "utf8").toString("base64url");
const ORDER_PATH = `/x402/v1/handover/usdc/${ORDER}/${TARGET}`;
const CANARIES = [ORDER, TARGET, "canary-host", "target-canary"];
const GEN = "0123456789abcdef0123456789abcdef";
const TERMS = `sha256:${"7".repeat(64)}`;
const ALICE = { "x-router-principal": "alice", authorization: "Bearer tok-a" };
const BOB = { "x-router-principal": "bob", authorization: "Bearer tok-b" };
const PRINCIPALS = new Map([["alice", "tok-a"], ["bob", "tok-b"]]);
const STATIC_ROUTE = "r-static";
const EXACT_ROUTE = "md-zusdc-exact";

const servers: http.Server[] = [];
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen(options: AppOptions): Promise<string> {
  const server = http.createServer(createRequestListener(options));
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

interface Reply {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly text: string;
  readonly json: Record<string, unknown>;
}

async function call(baseUrl: string, pathname: string, headers: Record<string, string> = ALICE, init: { method?: string; body?: string } = {}): Promise<Reply> {
  const response = await fetch(`${baseUrl}${pathname}`, { method: init.method ?? "GET", headers: { ...headers, connection: "close", ...(init.body === undefined ? {} : { "content-type": "application/json" }) }, ...(init.body === undefined ? {} : { body: init.body }) });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = {};
  }
  const out: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    // 応答ごとに変わる項目は比べない。
    if (key !== "date" && key !== "keep-alive") out[key] = value;
  });
  return { status: response.status, headers: out, text, json };
}

function workDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/* ──────────────────────────────────────────────────────────────────────────────
 * A. 偽の core
 * ────────────────────────────────────────────────────────────────────────────── */

const STATIC_CONFIG: RouterConfig = {
  approvalTtlMs: 60_000,
  routes: {
    [STATIC_ROUTE]: { routeId: STATIC_ROUTE, canonicalPath: `/v1/routes/${STATIC_ROUTE}/resource`, sourceRail: "x402", source: { amount: "1500", asset: USDC, decimals: 6, network: SRC_NETWORK, payTo: "0x00000000000000000000000000000000000000a1" }, destination: { scheme: "exact", network: DST_NETWORK, asset: DST_USDC, payTo: "0xprovidera" } },
    [EXACT_ROUTE]: { routeId: EXACT_ROUTE, canonicalPath: `/v1/routes/${EXACT_ROUTE}/resource`, sourceRail: "subetha-exact", source: { amount: "2000", asset: "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f", decimals: 6, network: SRC_NETWORK }, destination: { scheme: "exact", network: DST_NETWORK, asset: DST_USDC, payTo: "0xprovidera" } },
  },
  budget: { maxPurchases: 8, buckets: [] },
} as unknown as RouterConfig;

function fakeRouterCore(calls: string[], status?: Projection): RouterCore {
  const seen = <T>(name: string, value: T): T => {
    calls.push(name);
    return value;
  };
  return {
    refunds: { activePurchases: () => 0, factsOf: () => ({ rv: false, reachedDestination: false, authorizations: [], handoverReserved: false, privateReserved: false }) },
    quote: async () => seen("quote", { ok: false, code: "quote_failed" }),
    purchase: async () => seen("purchase", { status: "rejected", code: "unknown_quote" }),
    status: () => seen("status", status),
    offerFor: () => seen("offerFor", undefined),
    disclosureFor: () => seen("disclosureFor", undefined),
    quoteStandard: async () => seen("quoteStandard", { ok: false, code: "unknown_route" }),
    purchaseStandard: async () => seen("purchaseStandard", { kind: "not_found" }),
    privateQuote: async () => seen("privateQuote", { ok: false, code: "private_disabled" }),
    privateAttest: async () => seen("privateAttest", { ok: false, code: "not_found" }),
    privateRecord: () => seen("privateRecord", { ok: false, code: "not_found" }),
    privateFacts: () => seen("privateFacts", { ok: false, code: "not_found" }),
    close: async () => undefined,
  };
}

const DESCRIPTION: HandoverDescription = {
  profiles: [
    {
      pay: "usdc",
      profileId: USDC_PROFILE_ID,
      resourceUrl: `${BASE_URL}/x402/v1/handover/usdc`,
      sourceRail: "x402",
      source: { network: SRC_NETWORK, asset: USDC, decimals: 6 },
      destination: { scheme: "exact", network: DST_NETWORK, asset: DST_USDC, decimals: 6 },
      maxUpstreamAmount: "100000",
      fee: { flat: "1000", bps: 100, min: "1000" },
      disclosures: [{ id: "not_cryptographically_bound", text: "fixed text" }],
    },
  ],
  acceptSeconds: 120,
  issueGraceMs: 30_000,
  minCredentialLifetimeMs: 10_000,
};

const CREATED_OFFER: InboundOffer = { scheme: "exact", network: SRC_NETWORK, asset: USDC, amount: "11100", payTo: HANDOVER_PAY_TO, maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2", challengeNonce: `0x${"11".repeat(32)}`, expiresAt: 1_800_000_180, routeBinding: "handover|x", entry: "handover" } } as unknown as InboundOffer;

interface FakeHandover {
  readonly core: HandoverCore;
  readonly opens: HandoverOpenInput[];
  readonly purchases: HandoverPurchaseInput[];
  describes: number;
  openImpl: (input: HandoverOpenInput) => Promise<HandoverOpenResult>;
}

function fakeHandoverCore(): FakeHandover {
  const fake: FakeHandover = {
    opens: [],
    purchases: [],
    describes: 0,
    openImpl: async () => ({
      kind: "created",
      paymentId: "ho-pay-1",
      pay: "usdc",
      profileId: USDC_PROFILE_ID,
      resourceUrl: `${BASE_URL}/x402/v1/handover/usdc`,
      offer: CREATED_OFFER,
      upstream: { url: TARGET_URL, method: "GET" },
      pricing: { upstreamAmount: "10000", converted: "10000", fee: "1100", total: "11100" },
      deadlines: { acceptBy: T0 + 120_000, offerExpiresAt: T0 + 180_000, issueBy: T0 + 150_000 },
      disclosures: [],
    }),
    core: {
      describe: () => {
        fake.describes += 1;
        return DESCRIPTION;
      },
      open: async (input) => {
        fake.opens.push(input);
        return fake.openImpl(input);
      },
      purchase: async (input): Promise<HandoverPurchaseResult> => {
        fake.purchases.push(input);
        return { kind: "not_found" };
      },
      retrieve: async () => ({ kind: "not_found" }),
      ownsPayment: () => false,
      reconcile: async () => undefined,
      close: async () => undefined,
    },
  };
  return fake;
}

function presentedHeader(to: string): string {
  const credential = {
    x402Version: 2,
    accepted: { scheme: "exact", network: SRC_NETWORK, asset: USDC, amount: "11100", payTo: to, maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" } },
    payload: { authorization: { from: `0x${"a1".repeat(20)}`, to, value: "11100", validAfter: "0", validBefore: "1800000100", nonce: `0x${"22".repeat(32)}` }, signature: `0x${"ab".repeat(65)}` },
  };
  return Buffer.from(JSON.stringify(credential), "utf8").toString("base64");
}

describe("A. 振り分け（偽の core）", () => {
  test("この口の接頭辞だけが、認証の後に、handover core に届く。ほかのパスは届かない", async () => {
    const calls: string[] = [];
    const handover = fakeHandoverCore();
    const notes: string[] = [];
    const baseUrl = await listen({ core: fakeRouterCore(calls), config: STATIC_CONFIG, canonicalBaseUrl: BASE_URL, principals: PRINCIPALS, handover: handover.core, note: (message) => notes.push(message) });

    // 説明の応答。
    const described = await call(baseUrl, "/x402/v1/handover");
    expect(described.status).toBe(200);
    expect(described.json["profiles"]).toEqual(DESCRIPTION.profiles);
    expect(handover.describes).toBe(1);

    // 注文（支払いヘッダなし）: principal・`pay`・注文の値・復号した上流の URL と、送信元の tag（16 hex）が core に届く。新しい注文は 402。
    const opened = await call(baseUrl, ORDER_PATH, { ...ALICE, "x-router-source": "session-1" });
    expect(opened.status).toBe(402);
    expect(opened.headers["payment-required"]).toBeDefined();
    expect(handover.opens).toHaveLength(1);
    expect(handover.opens[0]).toMatchObject({ principalId: "alice", pay: "usdc", order: ORDER, url: TARGET_URL });
    expect(handover.opens[0]!.sourceTag).toMatch(/^[0-9a-f]{16}$/);

    // 購入（`PAYMENT-SIGNATURE`）: 標準入口の core ではなく、この口の core に届く。応答に challenge は無い。
    const purchased = await call(baseUrl, ORDER_PATH, { ...ALICE, "payment-signature": presentedHeader(HANDOVER_PAY_TO) });
    expect(purchased.status).toBe(404);
    expect(purchased.headers["payment-required"]).toBeUndefined();
    expect(handover.purchases).toHaveLength(1);
    expect(handover.purchases[0]).toMatchObject({ principalId: "alice", pay: "usdc", order: ORDER, url: TARGET_URL });
    // ここまで、既存の core には 1 回も届いていない（標準入口の分岐に落ちていない）。
    expect(calls).toEqual([]);

    // 認証の無い要求・別の token は、この口でも 401（core に届かない）。
    expect((await call(baseUrl, ORDER_PATH, {})).status).toBe(401);
    expect((await call(baseUrl, ORDER_PATH, { "x-router-principal": "alice", authorization: "Bearer wrong" })).status).toBe(401);
    expect((await call(baseUrl, "/x402/v1/handover", {})).status).toBe(401);
    // クエリ付きは今の共通の規則のまま 400（この口の URL はクエリを持たない: 上流のクエリは `{target}` の中）。
    const queried = await call(baseUrl, `${ORDER_PATH}?x=1`);
    expect([queried.status, queried.json]).toEqual([400, { error: "query_not_allowed" }]);
    // GET 以外は 405。
    expect((await call(baseUrl, ORDER_PATH, ALICE, { method: "POST", body: "{}" })).status).toBe(405);
    expect(handover.opens).toHaveLength(1);
    expect(handover.purchases).toHaveLength(1);

    // ほかのパスはこの口の core に届かない: 標準入口・一覧・状態の参照・接頭辞の似たパス。
    const before = { opens: handover.opens.length, purchases: handover.purchases.length, describes: handover.describes };
    expect((await call(baseUrl, `/x402/v1/routes/${EXACT_ROUTE}/resource`)).status).toBe(404);
    expect(calls).toEqual(["quoteStandard"]);
    expect((await call(baseUrl, "/x402/v1/handoverx")).status).toBe(404);
    expect((await call(baseUrl, "/x402/v2/handover")).status).toBe(404);
    expect((await call(baseUrl, "/v1/handover")).status).toBe(404);
    expect((await call(baseUrl, "/v1/purchases/ho-pay-1")).status).toBe(404);
    expect({ opens: handover.opens.length, purchases: handover.purchases.length }).toEqual({ opens: before.opens, purchases: before.purchases });
    // 一覧だけが説明（`describe`）を読む。
    expect((await call(baseUrl, "/v1/routes")).status).toBe(200);
    expect(handover.describes).toBe(before.describes + 1);
  });

  test("core が無ければ、この口のどのパスも今までの 404（AC-13）。一覧は今までと byte 単位で同じ", async () => {
    const calls: string[] = [];
    const baseUrl = await listen({ core: fakeRouterCore(calls), config: STATIC_CONFIG, canonicalBaseUrl: BASE_URL, principals: PRINCIPALS });
    // 今までの 404（標準入口の分岐が返す、形の違うパスの固定の応答）。
    const reference = await call(baseUrl, "/x402/v1/no-such-entry");
    expect([reference.status, reference.json]).toEqual([404, { error: "not_found" }]);
    for (const pathname of ["/x402/v1/handover", "/x402/v1/handover/usdc", ORDER_PATH, `/x402/v1/handover/zusdc/${ORDER}/${TARGET}`, `${ORDER_PATH}/extra`]) {
      const got = await call(baseUrl, pathname);
      expect([pathname, got.status, got.text, got.headers]).toEqual([pathname, reference.status, reference.text, reference.headers]);
      const paid = await call(baseUrl, pathname, { ...ALICE, "payment-signature": presentedHeader(HANDOVER_PAY_TO) });
      expect([pathname, paid.status, paid.text, paid.headers["payment-required"]]).toEqual([pathname, 404, reference.text, undefined]);
    }
    expect((await call(baseUrl, ORDER_PATH, ALICE, { method: "POST", body: "{}" })).status).toBe(404);
    // 既存の core にも届かない（注文も offer も作らない）。
    expect(calls).toEqual([]);

    // 一覧: 項目が無く、本文は今までの組み立てと byte 単位で同じ。
    const listing = await call(baseUrl, "/v1/routes");
    expect(listing.text).toBe(JSON.stringify(routeListBody(STATIC_CONFIG, BASE_URL)));
    expect(listing.json).not.toHaveProperty("handover");
  });

  test("一覧: core があるときだけ `handover` の 1 項目が足され、ほかの項目は byte 単位で同じ", async () => {
    const handover = fakeHandoverCore();
    const withCore = await listen({ core: fakeRouterCore([]), config: STATIC_CONFIG, canonicalBaseUrl: BASE_URL, principals: PRINCIPALS, handover: handover.core });
    const without = await listen({ core: fakeRouterCore([]), config: STATIC_CONFIG, canonicalBaseUrl: BASE_URL, principals: PRINCIPALS });
    const a = await call(withCore, "/v1/routes");
    const b = await call(without, "/v1/routes");
    expect(a.status).toBe(200);
    const { handover: item, ...rest } = a.json;
    expect(JSON.stringify(rest)).toBe(b.text);
    expect(item).toEqual({
      description: { url: `${BASE_URL}/x402/v1/handover`, method: "GET" },
      acceptSeconds: 120,
      issueGraceMs: 30_000,
      minCredentialLifetimeMs: 10_000,
      profiles: [
        {
          pay: "usdc",
          profileId: USDC_PROFILE_ID,
          resource: { url: `${BASE_URL}/x402/v1/handover/usdc`, method: "GET" },
          source: { rail: "x402", network: SRC_NETWORK, asset: USDC, decimals: 6 },
          destination: { scheme: "exact", network: DST_NETWORK, asset: DST_USDC, decimals: 6 },
          maxUpstreamAmount: "100000",
          fee: { flat: "1000", bps: 100, min: "1000" },
          disclosures: [{ id: "not_cryptographically_bound", text: "fixed text" }],
        },
      ],
    });
    expect(item).toEqual(handoverListingOf(DESCRIPTION, BASE_URL));
  });

  test("記録に書くパス: 成功でも失敗でも、注文の値と上流の URL（`{target}`）は記録に現れない", async () => {
    const handover = fakeHandoverCore();
    const notes: string[] = [];
    let failNote = false;
    const written: string[] = [];
    const capture = (chunk: unknown): boolean => {
      written.push(String(chunk));
      return true;
    };
    vi.spyOn(process.stderr, "write").mockImplementation(capture as typeof process.stderr.write);
    vi.spyOn(process.stdout, "write").mockImplementation(capture as typeof process.stdout.write);
    for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void written.push(args.map(String).join(" ")));
    const baseUrl = await listen({
      core: fakeRouterCore([]),
      config: STATIC_CONFIG,
      canonicalBaseUrl: BASE_URL,
      principals: PRINCIPALS,
      handover: handover.core,
      note: (message) => {
        notes.push(message);
        if (failNote) {
          failNote = false;
          throw new Error(`note sink failed while writing ${message}`);
        }
      },
    });

    // 成功の経路（402・説明）。
    expect((await call(baseUrl, ORDER_PATH)).status).toBe(402);
    expect((await call(baseUrl, "/x402/v1/handover")).status).toBe(200);
    // 断る経路（形の違う値・形の違う target・余分な部分・405・購入の 404）。
    expect((await call(baseUrl, `/x402/v1/handover/usdc/${ORDER.toUpperCase()}/${TARGET}`)).status).toBe(400);
    expect((await call(baseUrl, `/x402/v1/handover/usdc/${ORDER}/${TARGET}=`)).status).toBe(400);
    expect((await call(baseUrl, `${ORDER_PATH}/extra`)).status).toBe(404);
    expect((await call(baseUrl, ORDER_PATH, ALICE, { method: "DELETE" })).status).toBe(405);
    expect((await call(baseUrl, ORDER_PATH, { ...ALICE, "payment-signature": presentedHeader(HANDOVER_PAY_TO) })).status).toBe(404);
    expect(notes).toEqual([]);

    // core が投げる（例外の文に注文の値と URL が混じっている）: 500 の固定の本文、記録は固定の語だけ。
    handover.openImpl = async (input) => {
      throw new Error(`boom ${input.order} ${input.url}`);
    };
    const failed = await call(baseUrl, ORDER_PATH);
    expect([failed.status, failed.json]).toEqual([500, { error: "internal_error" }]);
    expect(notes).toEqual(["handover entry: internal error"]);

    // この口の処理の外まで例外が出た場合（記録の口が投げる）: app の記録は置き換えた形のパスだけ。
    failNote = true;
    const escaped = await call(baseUrl, ORDER_PATH);
    expect([escaped.status, escaped.json]).toEqual([500, { error: "internal_error" }]);
    expect(notes.slice(1)).toEqual(["handover entry: internal error", "router http: internal error (/x402/v1/handover/usdc/{order}/{target})"]);

    const everything = [...notes, ...written].join("\n");
    for (const canary of CANARIES) expect(everything, canary).not.toContain(canary);
    expect(everything).not.toContain(TARGET_URL);
  });
});

/* ──────────────────────────────────────────────────────────────────────────────
 * B. 実の core（実の journal・store）と実の handover core（偽の rail）
 * ────────────────────────────────────────────────────────────────────────────── */

/** 既存の口の受信 rail の spy（どの method も数える）。 */
class SpyInbound implements InboundRail {
  calls: string[] = [];
  #issued = 0;
  async createOffer(request: CreateOfferRequest): Promise<InboundOffer> {
    this.calls.push("createOffer");
    this.#issued += 1;
    return { scheme: "exact", network: request.network, asset: request.asset, amount: request.amount, payTo: `0x${String(this.#issued).padStart(40, "0")}`, maxTimeoutSeconds: 150, extra: { challengeNonce: `0x${String(this.#issued).padStart(64, "0")}`, expiresAt: Math.floor(request.nowMs / 1000) + 300, routeBinding: request.routeBinding, ...(request.entry === "x402" ? { entry: "x402" } : {}) } } as InboundOffer;
  }
  preflight(): PreflightResult {
    this.calls.push("preflight");
    return { ok: true };
  }
  async checkSignature(): Promise<boolean> {
    this.calls.push("checkSignature");
    return true;
  }
  async verify(): Promise<InboundVerifyResult> {
    this.calls.push("verify");
    return { isValid: true };
  }
  async settle(): Promise<SettleResult> {
    this.calls.push("settle");
    return { outcome: "settled", txRef: "src-tx" };
  }
}
class SpyOutbound implements OutboundRail {
  calls: string[] = [];
  async readChallenge(): Promise<readonly DestinationOffer[]> {
    this.calls.push("readChallenge");
    return [{ scheme: "exact", network: DST_NETWORK, asset: DST_USDC, amount: "900", payTo: "0xprovidera" }];
  }
  async pay(): Promise<PayResult> {
    this.calls.push("pay");
    return { outcome: "paid", body: { data: 1 }, contentType: "application/json", txRef: "dst-tx" };
  }
}

/** 既存の口の設定。`ho-usdc` という静的 route を置き、古い読み取りの口（R3）がこの口の注文の `routeId` に届くようにする（印の検査だけが止める形）。 */
function coreConfig(): RouterConfig {
  return {
    approvalTtlMs: 60_000,
    routes: {
      [USDC_PROFILE_ID]: { routeId: USDC_PROFILE_ID, canonicalPath: `/v1/routes/${USDC_PROFILE_ID}/resource`, sourceRail: "x402", source: { amount: "11100", asset: USDC, decimals: 6, network: SRC_NETWORK, payTo: "0x00000000000000000000000000000000000000a1" }, destination: { scheme: "exact", network: DST_NETWORK, asset: DST_USDC, payTo: "0xprovidera" } },
      [EXACT_ROUTE]: { routeId: EXACT_ROUTE, canonicalPath: `/v1/routes/${EXACT_ROUTE}/resource`, sourceRail: "subetha-exact", source: { amount: "2000", asset: "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f", decimals: 6, network: SRC_NETWORK }, destination: { scheme: "exact", network: DST_NETWORK, asset: DST_USDC, payTo: "0xprovidera" } },
    },
    budget: { maxPurchases: 8, buckets: [{ network: SRC_NETWORK, asset: USDC, maxTotal: "1000000", maxPerPurchase: "50000" }, { network: DST_NETWORK, asset: DST_USDC, maxTotal: "1000000", maxPerPurchase: "50000" }] },
  } as unknown as RouterConfig;
}

const digestOf = (principalId: string, order: string): string => handoverOrderDigestOf(principalId, order)!;

/** この口の昇格の `created` 行（core が書くのと同じ形）。 */
function createdPatch(n: number, principalId: string, order: string): Record<string, unknown> {
  const orderDigest = digestOf(principalId, order);
  const quoteId = `0x${String(n).padStart(2, "0").repeat(32)}`;
  const input: HandoverCreatedInput = {
    quoteId,
    principalId,
    requestId: `ho:${orderDigest}:${GEN}`,
    source: {
      amount: "11100",
      asset: USDC,
      network: SRC_NETWORK,
      offer: { scheme: "exact", network: SRC_NETWORK, asset: USDC, amount: "11100", payTo: HANDOVER_PAY_TO, maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2", entry: "handover", challengeNonce: quoteId, expiresAt: Math.floor(T0 / 1000) + 180, routeBinding: handoverBindingOf(USDC_PROFILE_ID, TARGET_URL, orderDigest, GEN) } } as HandoverCreatedInput["source"]["offer"],
    },
    destination: { quoted: "10000", asset: DST_USDC, network: DST_NETWORK },
    quoteFingerprint: `sha256:${"0".repeat(64)}`,
    approvalDeadlineMs: T0 + 120_000,
    handover: { orderDigest, pay: "usdc", profileId: USDC_PROFILE_ID, url: TARGET_URL, gen: GEN, upstreamOffer: UPSTREAM_OFFER, pricing: { upstreamAmount: "10000", converted: "10000", fee: "1100", total: "11100" }, acceptBy: T0 + 120_000, issueBy: T0 + 150_000, termsFingerprint: TERMS },
  };
  return handoverCreatedPatch(input) as Record<string, unknown>;
}

const PAY_OPEN = "ho-pay-open";
const PAY_ISSUED = "ho-pay-issued";
const QUOTE_OPEN = `0x${"01".repeat(32)}`;
const ISSUED_ROW = { headerName: "PAYMENT-SIGNATURE", headerSha256: "e".repeat(64), expiresAtMs: T0 + 600_000, storedBytes: 612 };

/**
 * journal にこの口の購入を 2 つ書く（store の口で）: `ho-pay-open` = 昇格しただけ（`created`）、`ho-pay-issued` = 発行済み（`credential_issued`）。
 * どちらも alice の注文で、値は `ORDER`（open）と `OTHER_ORDER`（issued）。
 */
async function seed(journalPath: string): Promise<void> {
  const journal = await openJournal({ journalPath });
  try {
    const store = await IntentStore.load(journal);
    await store.append(PAY_OPEN, "created", createdPatch(1, "alice", ORDER));
    await store.append(PAY_ISSUED, "created", createdPatch(2, "alice", OTHER_ORDER));
    await store.append(PAY_ISSUED, "source_credential_bound", { digest: "d".repeat(64), payer: `0x${"a1".repeat(20)}`, validBefore: Math.floor(T0 / 1000) + 100 });
    await store.append(PAY_ISSUED, "source_pending", {});
    await store.append(PAY_ISSUED, "source_settled", { txRef: `0x${"ab".repeat(32)}`, eventId: `0x${"cd".repeat(32)}` });
    expect(await store.reserveHandoverIssuance(PAY_ISSUED, digestOf("alice", OTHER_ORDER), `x402|${SRC_NETWORK}|0x${"ab".repeat(32)}|0x${"cd".repeat(32)}`)).toBe("reserved");
    expect(await store.recordHandoverIssued(PAY_ISSUED, ISSUED_ROW)).toBe("recorded");
    expect(store.byPaymentId(PAY_ISSUED)?.status).toBe("credential_issued");
  } finally {
    await journal.close();
  }
}

interface RealBoot {
  readonly core: RouterCore;
  readonly handover: HandoverCore | undefined;
  readonly inbound: SpyInbound;
  readonly outbound: SpyOutbound;
  readonly x402: FakeX402Inbound;
  readonly exact: FakeExactInbound;
  readonly issue: FakeOutbound;
  readonly journalPath: string;
  readonly baseUrl: string;
}

/** 実の core + 実の handover core（偽の rail）を、実の app に繋ぐ。`withHandover: false` はこの口の無い構成（journal の行は残っている）。 */
async function bootReal(dir: string, options: { withHandover?: boolean; appConfig?: RouterConfig } = {}): Promise<RealBoot> {
  const journalPath = path.join(dir, "journal.ndjson");
  const inbound = new SpyInbound();
  const outbound = new SpyOutbound();
  const x402 = new FakeX402Inbound();
  const exact = new FakeExactInbound(() => T0);
  const issue = new FakeOutbound();
  let handover: HandoverCore | undefined;
  const attach = async ({ journal, store, now, nextPaymentId }: HandoverAttachView): Promise<HandoverAttachment> => {
    const config = handoverConfig(path.join(dir, "vault"));
    const ledger = await QuoteLedger.open({ dir: path.join(dir, "handover-orders"), now, retentionDays: config.limits.ledgerRetentionDays, isPromoted: (quoteId) => store.byQuoteId(quoteId) !== undefined });
    const created = createHandoverCore({
      handover: config,
      canonicalBaseUrl: BASE_URL,
      store,
      budget: Budget.loadHandover(config.budget, journal),
      ledger,
      vault: createHandoverVault({ dir: config.vaultDir, maxStoredCredentials: config.maxStoredCredentials, maxStoredBytes: config.maxStoredBytes, now }),
      gate: new DynamicGate({ limits: config.limits, now }),
      inbound: { [USDC_PROFILE_ID]: { rail: x402, maxTimeoutSeconds: X402_MAX_TIMEOUT_SECONDS }, [ZUSDC_PROFILE_ID]: { rail: exact } },
      outbound: issue,
      now,
      nextPaymentId,
    });
    await created.reconcile();
    handover = created;
    return {
      ownsPayment: (paymentId, principalId, order) => created.ownsPayment(paymentId, principalId, order),
      close: async () => {
        await created.close();
        await ledger.close();
      },
    };
  };
  let ids = 0;
  const core = await createRouterCore({ journalPath, config: coreConfig(), inbound, outbound, now: () => T0, nextPaymentId: () => `pay-${(ids += 1)}`, ...(options.withHandover === false ? {} : { handover: { attach } }) });
  cleanups.push(() => core.close());
  const baseUrl = await listen({ core, config: options.appConfig ?? coreConfig(), canonicalBaseUrl: BASE_URL, principals: PRINCIPALS, ...(handover === undefined ? {} : { handover }) });
  return { core, handover, inbound, outbound, x402, exact, issue, journalPath, baseUrl };
}

const journalText = (journalPath: string): string => (existsSync(journalPath) ? readFileSync(journalPath, "utf8") : "");
const externalCalls = (boot: RealBoot): unknown => ({
  inbound: boot.inbound.calls,
  outbound: boot.outbound.calls,
  handoverInbound: boot.x402.offerRequests.length + boot.x402.preflightCalls + boot.x402.checkSignatureCalls + boot.x402.externalCalls + boot.exact.offerRequests.length + boot.exact.externalCalls,
  handoverOutbound: boot.issue.discoverCalls.length + boot.issue.issueCalls,
});
const NO_CALLS = { inbound: [], outbound: [], handoverInbound: 0, handoverOutbound: 0 };

describe("B. 状態の参照 `GET /v1/purchases/{paymentId}`（実の core。AC-7・FR-H14・FR-H16）", () => {
  test("正しい注文の値 → 200 と `credential_issued` の射影（値・digest・署名を含まない）。違う値・値なし・別の principal・識別子だけ → 存在しない購入と同じ 404", async () => {
    const dir = workDir("handover-http-status-");
    await seed(path.join(dir, "journal.ndjson"));
    const boot = await bootReal(dir);

    const issued = await call(boot.baseUrl, `/v1/purchases/${PAY_ISSUED}`, { ...ALICE, "x-router-owner-key": OTHER_ORDER });
    expect(issued.status).toBe(200);
    expect(issued.json).toMatchObject({
      paymentId: PAY_ISSUED,
      routeId: USDC_PROFILE_ID,
      status: "credential_issued",
      source: { amount: "11100", asset: USDC, network: SRC_NETWORK, txRef: `0x${"ab".repeat(32)}` },
      handover: { pay: "usdc", profileId: USDC_PROFILE_ID, upstream: { url: TARGET_URL, method: "GET" }, pricing: { upstreamAmount: "10000", converted: "10000", fee: "1100", total: "11100" }, deadlines: { acceptBy: T0 + 120_000, issueBy: T0 + 150_000 }, issuanceReserved: true },
    });
    // `delivered` ではない（FR-H16）。本文も結果も載らない。
    expect(issued.json).not.toHaveProperty("result");
    expect(issued.json).not.toHaveProperty("dynamic");
    // ヘッダの値（= 注文の値）・その digest・署名の値の置き場は射影に無い。
    for (const secret of [OTHER_ORDER, digestOf("alice", OTHER_ORDER), ORDER, "headerValue"]) expect(issued.text, secret).not.toContain(secret);
    expect(JSON.stringify(issued.headers)).not.toContain(OTHER_ORDER);

    // 昇格しただけの注文も、正しい値なら読める（`awaiting_payment`）。
    const open = await call(boot.baseUrl, `/v1/purchases/${PAY_OPEN}`, { ...ALICE, "x-router-owner-key": ORDER });
    expect([open.status, open.json["status"]]).toEqual([200, "awaiting_payment"]);
    expect((open.json["handover"] as Record<string, unknown>)["issuanceReserved"]).toBe(false);

    // 存在しない購入の 404（基準）。
    const missing = await call(boot.baseUrl, "/v1/purchases/no-such-payment", { ...ALICE, "x-router-owner-key": OTHER_ORDER });
    expect([missing.status, missing.json]).toEqual([404, { error: "not_found" }]);
    const refused: Array<[string, Record<string, string>]> = [
      ["識別子だけ（値なし）", ALICE],
      ["別の注文の値", { ...ALICE, "x-router-owner-key": ORDER }],
      ["形の違う値", { ...ALICE, "x-router-owner-key": "short" }],
      ["大文字にした値", { ...ALICE, "x-router-owner-key": OTHER_ORDER.toUpperCase() }],
      ["値の digest", { ...ALICE, "x-router-owner-key": digestOf("alice", OTHER_ORDER) }],
      ["空の値", { ...ALICE, "x-router-owner-key": "" }],
      ["正しい値・別の principal", { ...BOB, "x-router-owner-key": OTHER_ORDER }],
      ["別の principal だけ", BOB],
    ];
    for (const [name, headers] of refused) {
      const got = await call(boot.baseUrl, `/v1/purchases/${PAY_ISSUED}`, headers);
      expect([name, got.status, got.text, got.headers]).toEqual([name, missing.status, missing.text, missing.headers]);
    }
    // 状態の参照は何も書かず、外へも送らない。
    expect(externalCalls(boot)).toEqual(NO_CALLS);
  });

  test("この口の無い構成（journal に行は残っている）では、正しい値でも読めない（今と同じ 404）。既存の購入の参照は変わらない", async () => {
    const dir = workDir("handover-http-absent-");
    await seed(path.join(dir, "journal.ndjson"));
    const boot = await bootReal(dir, { withHandover: false });
    expect(boot.handover).toBeUndefined();
    const missing = await call(boot.baseUrl, "/v1/purchases/no-such-payment");
    for (const headers of [{ ...ALICE, "x-router-owner-key": OTHER_ORDER }, ALICE]) {
      const got = await call(boot.baseUrl, `/v1/purchases/${PAY_ISSUED}`, headers);
      expect([got.status, got.text]).toEqual([404, missing.text]);
    }
    expect((await call(boot.baseUrl, "/x402/v1/handover")).status).toBe(404);
    // 既存の口の quote と状態の参照は今までどおり（`x-router-owner-key` を見ない）。
    const quoted = await call(boot.baseUrl, "/v1/quotes", ALICE, { method: "POST", body: JSON.stringify({ routeId: USDC_PROFILE_ID, requestId: "req-static-1" }) });
    expect(quoted.status).toBe(200);
    const status = await call(boot.baseUrl, `/v1/purchases/${String(quoted.json["paymentId"])}`, ALICE);
    expect([status.status, status.json["status"]]).toEqual([200, "awaiting_payment"]);
    expect(status.json).not.toHaveProperty("handover");
  });
});

describe("B. 入口をまたがない（既存の口の側。設計 §5.3 の「印」、FR-H6・AC-4）", () => {
  test("古い読み取りの口は、この口の offer を見せない（持ち主の値が合っていても）", async () => {
    const dir = workDir("handover-http-read-");
    await seed(path.join(dir, "journal.ndjson"));
    const boot = await bootReal(dir);
    const before = journalText(boot.journalPath);
    const requestId = `ho:${digestOf("alice", ORDER)}:${GEN}`;

    // R3（支払いヘッダなし）: quoteId と持ち主の値を付けても、offer は再提示されない（quote の指示だけ。開示の欄も無い）。
    const r3 = await call(boot.baseUrl, `/v1/routes/${USDC_PROFILE_ID}/resource`, { ...ALICE, "x-router-quote-id": QUOTE_OPEN, "x-router-owner-key": ORDER });
    expect(r3.status).toBe(402);
    expect(r3.json).toMatchObject({ error: "quote_required", accepts: [] });
    expect(r3.json).not.toHaveProperty("mayStillSettleUntil");
    expect(r3.text).not.toContain(HANDOVER_PAY_TO);
    // core の読み取りの口も同じ（route の指定なしでも）。
    expect(boot.core.offerFor(QUOTE_OPEN, "alice", undefined, ORDER)).toBeUndefined();
    expect(boot.core.offerFor(QUOTE_OPEN, "alice", USDC_PROFILE_ID, ORDER)).toBeUndefined();
    expect(boot.core.disclosureFor(QUOTE_OPEN, "alice", undefined, ORDER)).toBeUndefined();
    expect(boot.core.offerFor(QUOTE_OPEN, "alice")).toBeUndefined();

    // R2: この口の注文の内部の requestId で quote を取り直しても、文書（offer）は返らない。新しい offer も作らない。
    const requoted = await call(boot.baseUrl, "/v1/quotes", ALICE, { method: "POST", body: JSON.stringify({ routeId: USDC_PROFILE_ID, requestId }) });
    expect([requoted.status, requoted.json]).toEqual([409, { error: "request_id_conflict" }]);

    expect(externalCalls(boot)).toEqual(NO_CALLS);
    expect(journalText(boot.journalPath)).toBe(before);
  });

  test("印 `handover` の注文を既存のどの入口に出しても、外への呼び出し 0 回で断られる（静的 R3・標準入口・動的・秘匿）", async () => {
    const dir = workDir("handover-http-cross-");
    await seed(path.join(dir, "journal.ndjson"));
    // app の設定: 動的（プロファイル `ho-usdc`）と秘匿の口が開いている形（どちらの口も、同じ core の購入に届く）。
    const appConfig = { ...coreConfig(), routes: { [EXACT_ROUTE]: coreConfig().routes[EXACT_ROUTE]! }, dynamic: { enabled: true, profiles: { [USDC_PROFILE_ID]: { profileId: USDC_PROFILE_ID } } }, private: { profiles: [USDC_PROFILE_ID], maxBundleBytes: 262_144 } } as unknown as RouterConfig;
    const staticBoot = await bootReal(dir);
    const before = journalText(staticBoot.journalPath);
    const requestId = `ho:${digestOf("alice", ORDER)}:${GEN}`;
    const offer = (JSON.parse(before.split("\n")[0]!) as { patch: { source: { offer: InboundOffer } } }).patch.source.offer;
    expect(offer.extra["entry"]).toBe("handover");
    const purchaseHeaders = { ...ALICE, "x-router-quote-id": QUOTE_OPEN, "x-router-request-id": requestId, "x-router-approval": QUOTE_OPEN, "x-router-owner-key": ORDER, "x-payment": paymentHeader(offer) };

    // 静的 R3。
    const viaStatic = await call(staticBoot.baseUrl, `/v1/routes/${USDC_PROFILE_ID}/resource`, purchaseHeaders);
    expect([viaStatic.status, viaStatic.json]).toEqual([404, { error: "unknown_quote", status: "rejected" }]);
    // 標準入口（`subetha-exact` の route）: この口の受取先への authorization を `PAYMENT-SIGNATURE` で持ち込む。
    const viaStandard = await call(staticBoot.baseUrl, `/x402/v1/routes/${EXACT_ROUTE}/resource`, { ...ALICE, "payment-signature": presentedHeader(HANDOVER_PAY_TO) });
    expect([viaStandard.status, viaStandard.json, viaStandard.headers["payment-required"]]).toEqual([404, { error: "not_found" }, undefined]);
    // core の口を直接（route の指定なし・発行済みの注文も）。
    for (const quoteId of [QUOTE_OPEN, `0x${"02".repeat(32)}`]) {
      expect(await staticBoot.core.purchase({ principalId: "alice", requestId, quoteId, approval: quoteId, credential: JSON.parse(Buffer.from(paymentHeader(offer), "base64").toString("utf8")) as PaymentCredential, ownerKey: ORDER })).toEqual({ status: "rejected", code: "unknown_quote" });
    }
    expect(await staticBoot.core.purchaseStandard({ principalId: "alice", routeId: EXACT_ROUTE, presented: { accepted: {}, authorization: { from: `0x${"a1".repeat(20)}`, to: HANDOVER_PAY_TO, value: "11100", validAfter: "0", validBefore: "1800000100", nonce: `0x${"22".repeat(32)}` }, signature: `0x${"ab".repeat(65)}` } })).toEqual({ kind: "not_found" });
    expect(externalCalls(staticBoot)).toEqual(NO_CALLS);
    expect(journalText(staticBoot.journalPath)).toBe(before);

    // 動的の R3 と秘匿購入の口（同じ journal を、口の開いた app から）。
    await staticBoot.core.close();
    const dynamicBoot = await bootReal(dir, { appConfig });
    const viaDynamic = await call(dynamicBoot.baseUrl, `/v1/routes/${USDC_PROFILE_ID}/resource`, purchaseHeaders);
    expect([viaDynamic.status, viaDynamic.json]).toEqual([404, { error: "unknown_quote", status: "rejected" }]);
    const viaPrivate = await call(dynamicBoot.baseUrl, "/v1/private/purchases", ALICE, { method: "POST", body: JSON.stringify({ quoteId: QUOTE_OPEN, requestId, approval: QUOTE_OPEN, ownerKey: ORDER, credential: paymentHeader(offer) }) });
    expect([viaPrivate.status, viaPrivate.json]).toEqual([404, { error: "unknown_quote", status: "rejected" }]);
    expect(externalCalls(dynamicBoot)).toEqual(NO_CALLS);
    expect(journalText(dynamicBoot.journalPath)).toBe(before);
  });

  test("実の handover core を app に繋ぐ: 新しい注文は 402。その（未払いの）注文も、既存の読み取り・購入の口からは見えない", async () => {
    const dir = workDir("handover-http-real-");
    const boot = await bootReal(dir);
    expect(boot.handover).toBeDefined();
    const fresh = "ab".repeat(32);
    const opened = await call(boot.baseUrl, `/x402/v1/handover/usdc/${fresh}/${TARGET}`);
    expect(opened.status).toBe(402);
    const accepts = (opened.json["accepts"] as Array<Record<string, unknown>>)[0]!;
    expect(accepts).toMatchObject({ payTo: HANDOVER_PAY_TO, network: SRC_NETWORK });
    const quoteId = boot.x402.issuedOffers[0]!.extra.challengeNonce;
    // 2 回目の GET は offer を見せない（409）。
    expect((await call(boot.baseUrl, `/x402/v1/handover/usdc/${fresh}/${TARGET}`)).status).toBe(409);
    // 既存の読み取り・購入の口: 控えにしか無い注文は存在しない。
    const r3 = await call(boot.baseUrl, `/v1/routes/${USDC_PROFILE_ID}/resource`, { ...ALICE, "x-router-quote-id": quoteId, "x-router-owner-key": fresh });
    expect(r3.json).toMatchObject({ error: "quote_required", accepts: [] });
    const bought = await call(boot.baseUrl, `/v1/routes/${USDC_PROFILE_ID}/resource`, { ...ALICE, "x-router-quote-id": quoteId, "x-router-request-id": "any", "x-router-approval": quoteId, "x-router-owner-key": fresh, "x-payment": paymentHeader(boot.x402.issuedOffers[0]) });
    expect([bought.status, bought.json["error"]]).toEqual([404, "unknown_quote"]);
    expect(boot.inbound.calls).toEqual([]);
    expect(boot.outbound.calls).toEqual([]);
    expect(boot.x402.externalCalls).toBe(0);
  });

  test("`attach` が投げれば core は起動せず、journal の lock を返す", async () => {
    const dir = workDir("handover-http-attach-");
    const journalPath = path.join(dir, "journal.ndjson");
    const options: RouterCoreOptions = { journalPath, config: coreConfig(), inbound: new SpyInbound(), outbound: new SpyOutbound(), handover: { attach: async () => Promise.reject(new Error("reconcile failed")) } };
    await expect(createRouterCore(options)).rejects.toThrow("reconcile failed");
    await (await openJournal({ journalPath })).close();
  });
});

/* ──────────────────────────────────────────────────────────────────────────────
 * C. 実合成（`dynamic`・`private` の無い構成）
 * ────────────────────────────────────────────────────────────────────────────── */

const BASE = "eip155:84532";
const OTHER_NETWORK = "eip155:11155111";
const REAL_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const REAL_ZUSDC = "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f";
const SYNTHETIC_ASSET = "0x0000000000000000000000000000000000005ce7";
const RECIPIENT = "0x00000000000000000000000000000000000C0FFE";
const SIGNER = "0x0000000000000000000000000000000000000501";
type Doc = Record<string, unknown>;

/** 実鍵の能力のつもりの object（署名には触れない: この試験は注文も発行もしない）。 */
const REAL_EVM: EvmSigningCapability = { network: BASE, signer: { address: SIGNER, signTypedData: async () => "0x" } as unknown as EvmSigningCapability["signer"], kind: "real-key" };
const capabilities = (): RouterCapabilities => ({ evmSigning: REAL_EVM, mppTempo: createPayerSpy().capability(), knownNetworksForTest: TEST_NETWORKS });

const destination = (): Doc => ({ scheme: "exact", network: BASE, asset: REAL_USDC, decimals: 6, tokenDomain: { name: "USDC", version: "2" } });
const usdcProfile = (): Doc => ({ id: "ho-usdc", pay: "usdc", sourceRail: "x402", source: { network: BASE, asset: REAL_USDC, decimals: 6, payTo: RECIPIENT }, destination: destination(), maxUpstreamAmount: "10000", fee: { flat: "1000", bps: 0, min: "1000" } });
const zusdcProfile = (): Doc => ({ id: "ho-zusdc", pay: "zusdc", sourceRail: "subetha-exact", source: { network: BASE, asset: REAL_ZUSDC, decimals: 6 }, destination: destination(), maxUpstreamAmount: "10000", fee: { flat: "1000", bps: 0, min: "1000" } });

/** `dynamic`・`private` の無い構成: MPP 送信（SubEtha 受信）の静的 route 1 本 + この口（`tests/unit/handover-compose.test.ts` の `setup` と同じ形）。 */
function realSetup(profiles: Doc[]): { env: Record<string, string>; dir: string; journalPath: string; vaultDir: string } {
  const dir = workDir("handover-http-compose-");
  const vaultDir = path.join(dir, "vault");
  const document = {
    router: {
      approvalTtlMs: 60_000,
      routes: {
        "r-mpp": { routeId: "r-mpp", canonicalPath: "/v1/routes/r-mpp/resource", rail: "mpp", source: { amount: "1500", asset: SYNTHETIC_ASSET, decimals: 6, network: OTHER_NETWORK }, destination: { scheme: "tempo/charge", network: "eip155:42431", asset: "0x20c0000000000000000000000000000000000000", payTo: "0x00000000000000000000000000000000000000b1" } },
      },
      budget: { maxPurchases: 8, buckets: [{ network: OTHER_NETWORK, asset: SYNTHETIC_ASSET, maxTotal: "100000", maxPerPurchase: "5000" }, { network: "eip155:42431", asset: "0x20c0000000000000000000000000000000000000", maxTotal: "100000", maxPerPurchase: "5000" }] },
      handover: {
        profiles,
        budget: { maxPurchases: 20, buckets: [{ network: BASE, asset: REAL_USDC, maxTotal: "1000000", maxPerPurchase: "20000" }] },
        limits: { maxUnsettledPromotionsPerDay: 5 },
        acceptSeconds: 120,
        issueGraceMs: 60_000,
        minCredentialLifetimeMs: 40_000,
        vaultDir,
        maxStoredCredentials: 64,
        maxStoredBytes: 1_048_576,
      },
    },
    x402: { upstreams: { "r-mpp": "http://127.0.0.1:9/v1/eth/snapshot" } },
  };
  const file = path.join(dir, "router.config.json");
  writeFileSync(file, JSON.stringify(document));
  const tokenFile = path.join(dir, "subetha-exact.token");
  writeFileSync(tokenFile, "t".repeat(32));
  chmodSync(tokenFile, 0o600);
  const journalPath = path.join(dir, "journal.ndjson");
  const zusdc = profiles.some((profile) => profile["pay"] === "zusdc");
  const env: Record<string, string> = {
    ROUTER_CONFIG_PATH: file,
    ROUTER_PRINCIPAL_TOKENS: "alice:tok-a",
    ROUTER_ADAPTER_MODE: "real",
    ROUTER_SUBETHA_FACILITATOR_URL: "https://facilitator.other.test",
    ROUTER_X402_INBOUND_FACILITATOR_URL: "https://x402-facilitator.other.test",
    // zUSDC のプロファイルがあるときだけ（`subetha-exact` の adapter の起動時の照会は実合成の試験では走らせない）。
    ...(zusdc ? { ROUTER_SUBETHA_EXACT_FACILITATOR_URL: "https://facilitator-testnet.subethalabs.com/p/router-hosted", ROUTER_SUBETHA_EXACT_TOKEN_FILE: tokenFile } : {}),
    ROUTER_JOURNAL_PATH: journalPath,
    ROUTER_HTTP_HOST: "127.0.0.1",
    ROUTER_HTTP_PORT: "0",
  };
  return { env, dir, journalPath, vaultDir };
}

const loadConfig = (env: Record<string, string>): RuntimeConfig => loadRuntimeConfig(env, (file) => readFileSync(file, "utf8"), { networks: TEST_NETWORKS });

describe("C. 実合成: `handover` 有り・`dynamic` 無し・`private` 無し（起動と照合）", () => {
  test("`composeRails` → `handoverCoreOptionsOf` → `createRouterCore` → app: 照合が済んだ core だけが app に渡り、説明の応答が 200。USDC の wire の期限は adapter の値と同じ", async () => {
    const made = realSetup([usdcProfile(), zusdcProfile()]);
    const config = loadConfig(made.env);
    expect(config.router.dynamic).toBeUndefined();
    expect(config.router.private).toBeUndefined();
    const rails = composeRails(config, capabilities(), () => {}, () => {});
    expect(rails).not.toHaveProperty("dynamic");
    expect(rails).not.toHaveProperty("private");
    const wiring = rails.handover!;

    // core に渡す x402 の `maxTimeoutSeconds` は、adapter が offer に載せる値そのもの（食い違えば core は注文を作らない）。
    expect(wiring.coreInbound["ho-usdc"]!.rail).toBe(wiring.inbound["ho-usdc"]);
    expect(wiring.coreInbound["ho-zusdc"]).toEqual({ rail: wiring.inbound["ho-zusdc"] });
    const probe = await wiring.inbound["ho-usdc"]!.createOffer({ routeId: "ho-usdc", amount: "11000", asset: REAL_USDC, network: BASE, routeBinding: handoverBindingOf("ho-usdc", TARGET_URL, "a".repeat(64), GEN), nowMs: T0, entry: "handover", expiresAtSeconds: Math.floor(T0 / 1000) + 300 } as CreateOfferRequest);
    expect(probe.maxTimeoutSeconds).toBe(HANDOVER_X402_WIRE_TIMEOUT_SECONDS);
    expect(wiring.coreInbound["ho-usdc"]!.maxTimeoutSeconds).toBe(probe.maxTimeoutSeconds);

    // 照合の順: 受取先の検査と部品（`open`）→ core → 照合 → `onCore`。`onCore` の時点で保管は数え直し済み（受付が開いている）。
    const order: string[] = [];
    let storage: HandoverStorage | undefined;
    let reconciledAtOnCore: boolean | undefined;
    const observed: HandoverWiring = {
      ...wiring,
      open: async (deps) => {
        order.push("open");
        storage = await wiring.open(deps);
        expect(storage.vault.snapshot().reconciled).toBe(false);
        return storage;
      },
    };
    let handover: HandoverCore | undefined;
    const notes: string[] = [];
    const core = await createRouterCore({
      journalPath: config.journalPath,
      config: config.router,
      inbound: rails.inbound,
      outbound: rails.outbound,
      handover: handoverCoreOptionsOf(observed, {
        canonicalBaseUrl: config.http.canonicalBaseUrl,
        journalPath: config.journalPath,
        note: (message) => notes.push(message),
        onCore: (created) => {
          order.push("onCore");
          reconciledAtOnCore = (storage as HandoverStorage).vault.snapshot().reconciled;
          handover = created;
        },
      }),
    });
    let closed = false;
    cleanups.push(async () => {
      if (!closed) await core.close();
    });
    expect(order).toEqual(["open", "onCore"]);
    expect(reconciledAtOnCore).toBe(true);
    expect(handover).toBeDefined();
    // 受取先は起動時に 1 回登録される（journal の前検査は別に走らせていない）。
    const rows = journalText(made.journalPath).split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { event: string; patch: Record<string, unknown> });
    expect(rows.map((row) => [row.event, row.patch["payTo"]])).toEqual([["handover_recipient_registered", RECIPIENT]]);

    const baseUrl = await listen({ core, config: config.router, canonicalBaseUrl: config.http.canonicalBaseUrl, principals: config.principals, handover: handover as HandoverCore, note: (message) => notes.push(message) });
    const described = await call(baseUrl, "/x402/v1/handover");
    expect(described.status).toBe(200);
    const profiles = described.json["profiles"] as Array<Record<string, unknown>>;
    expect(profiles.map((profile) => [profile["pay"], profile["profileId"], profile["sourceRail"], profile["resourceUrl"]])).toEqual([
      ["usdc", "ho-usdc", "x402", `${config.http.canonicalBaseUrl}/x402/v1/handover/usdc`],
      ["zusdc", "ho-zusdc", "subetha-exact", `${config.http.canonicalBaseUrl}/x402/v1/handover/zusdc`],
    ]);
    expect(Array.isArray(described.json["disclosures"])).toBe(true);
    // 一覧に 1 項目。
    const listing = await call(baseUrl, "/v1/routes");
    expect(((listing.json["handover"] as Record<string, unknown>)["profiles"] as unknown[]).length).toBe(2);
    // 受付は開いている: 照合の前なら 503 `not_reconciled` になる要求が、URL の検査（外への接続なし）まで進んで 400 になる。
    const loopback = Buffer.from("https://127.0.0.1/paid", "utf8").toString("base64url");
    for (const pay of ["usdc", "zusdc"]) {
      const refused = await call(baseUrl, `/x402/v1/handover/${pay}/${ORDER}/${loopback}`);
      expect([pay, refused.status, refused.json["error"]]).toEqual([pay, 400, "invalid_upstream_url"]);
    }
    for (const canary of [ORDER, loopback]) expect(notes.join("\n")).not.toContain(canary);

    // 閉じる: core → この口の core と控え → journal（lock が返る）。同じ場所でもう一度起動でき、登録は増えない。
    closed = true;
    await core.close();
    await (await openJournal({ journalPath: made.journalPath })).close();
    const again = await createRouterCore({ journalPath: config.journalPath, config: config.router, inbound: rails.inbound, outbound: rails.outbound, handover: handoverCoreOptionsOf(composeRails(config, capabilities(), () => {}, () => {}).handover!, { canonicalBaseUrl: config.http.canonicalBaseUrl, journalPath: config.journalPath, onCore: () => {} }) });
    await again.close();
    expect(journalText(made.journalPath).split("\n").filter((line) => line !== "")).toHaveLength(1);
  });

  test("実入口（`startRouter`）: 起動して listen し、説明の応答が 200、照合の後の受付、SIGTERM で core・控え・journal を閉じる", async () => {
    const made = realSetup([usdcProfile()]);
    const saved: Record<string, string | undefined> = {};
    const keys = new Set([...Object.keys(made.env), "ROUTER_SUBETHA_EXACT_FACILITATOR_URL", "ROUTER_SUBETHA_EXACT_TOKEN_FILE", "ROUTER_HTTP_CANONICAL_BASE_URL"]);
    for (const key of keys) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
    Object.assign(process.env, made.env);
    cleanups.push(async () => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => (out.push(String(chunk)), true)) as typeof process.stdout.write);
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => (err.push(String(chunk)), true)) as typeof process.stderr.write);
    // signal の handler は登録させずに受け取り、`process.exit` は止める（試験の process を落とさない）。
    const handlers = new Map<string, () => void>();
    const realOn = process.on.bind(process);
    vi.spyOn(process, "on").mockImplementation(((event: string, handler: (...args: unknown[]) => void) => {
      if (event === "SIGTERM" || event === "SIGINT") {
        handlers.set(event, handler as () => void);
        return process;
      }
      return realOn(event, handler);
    }) as typeof process.on);
    const exits: unknown[] = [];
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => void exits.push(code)) as unknown as typeof process.exit);

    await startRouter(capabilities());
    const listening = out.map((line) => line.trim()).filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as { event?: string; port?: number }).find((line) => line.event === "listening");
    expect(listening?.port).toBeGreaterThan(0);
    const baseUrl = `http://127.0.0.1:${listening!.port}`;
    try {
      const described = await call(baseUrl, "/x402/v1/handover");
      expect(described.status).toBe(200);
      expect((described.json["profiles"] as Array<Record<string, unknown>>).map((profile) => profile["pay"])).toEqual(["usdc"]);
      const listing = await call(baseUrl, "/v1/routes");
      expect(listing.json).toHaveProperty("handover");
      // 受付は照合の後に開いている（照合の前なら 503 `not_reconciled`）。外へは接続しない。
      const loopback = Buffer.from("https://127.0.0.1/paid", "utf8").toString("base64url");
      const refused = await call(baseUrl, `/x402/v1/handover/usdc/${ORDER}/${loopback}`);
      expect([refused.status, refused.json["error"]]).toEqual([400, "invalid_upstream_url"]);
      // 既存の口は今までどおり。
      expect((await call(baseUrl, "/v1/purchases/no-such-payment")).status).toBe(404);
    } finally {
      // drain: listener を閉じ、core（この口の core・控え → journal）を閉じて `router drain: complete`。
      handlers.get("SIGTERM")?.();
      await vi.waitFor(() => expect(exits).toEqual([0]), { timeout: 5_000 });
    }
    expect(err.join("")).toContain("router drain: complete");
    for (const canary of [ORDER]) expect([...out, ...err].join("")).not.toContain(canary);
    // journal の lock と控えは返っている（開き直せる）。受取先は 1 回だけ登録されている。
    await (await openJournal({ journalPath: made.journalPath })).close();
    expect(journalText(made.journalPath).split("\n").filter((line) => line !== "").map((line) => (JSON.parse(line) as { event: string }).event)).toEqual(["handover_recipient_registered"]);
  });
});
