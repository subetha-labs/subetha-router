/**
 * credential handover の HTTP の口（`src/http/handover-entry.ts`。設計 §3・§4 の 8・§5 の冒頭・§7、要件 FR-H5・FR-H6・FR-H13〜H15・FR-H17、AC-7・AC-9・AC-11）。
 * core は台本どおりに答える偽物（呼び出しを記録する）で、実 TCP の listener（loopback）を通す:
 * - パスと形の検査は core を呼ばない。説明の応答は `describe` だけを呼ぶ。
 * - 結果の全ての種類の status と本文（表から生成。種類が増えると型検査が落ちる）。
 * - 支払いヘッダ付きの応答に 402・`PAYMENT-REQUIRED`・`accepts` が無い。
 * - 注文の値・`{target}`・署名の値が、応答（200 の本文の署名の値を除く）と記録に出ない。
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type {
  HandoverCore,
  HandoverDescription,
  HandoverDisclosure,
  HandoverOpenInput,
  HandoverOpenResult,
  HandoverOrderCreated,
  HandoverPaymentView,
  HandoverPurchaseInput,
  HandoverPurchaseResult,
  HandoverRetrieveResult,
  HandoverStateResult,
} from "../../src/core/handover-types.js";
import { sourceTagOf } from "../../src/core/orchestrator.js";
import {
  allHandoverDisclosuresOf,
  decodeHandoverTarget,
  handleHandoverEntry,
  handoverResponseOf,
  isHandoverEntryPath,
  parseHandoverPath,
  redactHandoverPath,
  withoutChallenge,
} from "../../src/http/handover-entry.js";
import type { InboundOffer } from "../../src/ports/inbound.js";

const PRINCIPAL = "principal-a";
const ORDER = `c0ffee${"5a".repeat(29)}`;
const UPSTREAM_URL = "https://upstream.example/data?marker=TARGETCANARYURL";
const TARGET = Buffer.from(UPSTREAM_URL, "utf8").toString("base64url");
const HEADER_VALUE = "BEARERCANARYVALUEbase64payload";
const BASE = "https://router.example";
const PATH = `/x402/v1/handover/usdc/${ORDER}/${TARGET}`;

const DISCLOSURES: readonly HandoverDisclosure[] = [
  { id: "no_refund", text: "There are no refunds." },
  { id: "order_value_is_secret", text: "Do not share the URL." },
];
const USDC_ONLY: HandoverDisclosure = { id: "usdc_not_bound_to_order", text: "Not bound to this order." };

const OFFER: InboundOffer = {
  scheme: "exact",
  network: "eip155:84532",
  asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  amount: "1100",
  payTo: `0x${"b2".repeat(20)}`,
  maxTimeoutSeconds: 120,
  extra: { challengeNonce: `0x${"11".repeat(32)}`, expiresAt: 1_800_000_420, routeBinding: "handover|p|GET|u|d|g", name: "USDC", version: "2", entry: "handover" },
};

const VIEW: HandoverPaymentView = {
  paymentId: "pay-h1",
  status: "unknown",
  terminalReason: "interrupted_at_restart",
  handover: {
    pay: "usdc",
    profileId: "ho-usdc",
    upstream: { url: UPSTREAM_URL, method: "GET" },
    pricing: { upstreamAmount: "1000", converted: "1000", fee: "100", total: "1100" },
    deadlines: { acceptBy: 1_800_000_300_000, issueBy: 1_800_000_330_000 },
    issuanceReserved: false,
    artifact: "none",
  },
  legs: { source: "unresolved", issuance: "none" },
  mayStillSettleUntil: 1_800_000_420,
};
const SETTLED_VIEW: HandoverPaymentView = { ...VIEW, status: "credential_issued", legs: { source: "settled", issuance: "issued" }, source: { network: OFFER.network, txRef: "0xsettletx", payer: `0x${"a1".repeat(20)}` } };

const CREATED: HandoverOrderCreated = {
  kind: "created",
  paymentId: "pay-h1",
  pay: "usdc",
  profileId: "ho-usdc",
  resourceUrl: `${BASE}/x402/v1/handover/usdc`,
  offer: OFFER,
  upstream: { url: UPSTREAM_URL, method: "GET" },
  pricing: { upstreamAmount: "1000", converted: "1000", fee: "100", total: "1100" },
  deadlines: { acceptBy: 1_800_000_300_000, offerExpiresAt: 1_800_000_420_000, issueBy: 1_800_000_330_000 },
  disclosures: [...DISCLOSURES, USDC_ONLY],
};
const ISSUED: HandoverPurchaseResult & { kind: "issued" } = {
  kind: "issued",
  paymentId: "pay-h1",
  upstream: { url: UPSTREAM_URL, method: "GET" },
  header: { name: "PAYMENT-SIGNATURE", value: HEADER_VALUE },
  expiresAt: 1_800_000_900_000,
  view: SETTLED_VIEW,
  disclosures: [...DISCLOSURES, USDC_ONLY],
};

const DESCRIPTION: HandoverDescription = {
  profiles: [
    { pay: "usdc", profileId: "ho-usdc", resourceUrl: `${BASE}/x402/v1/handover/usdc`, sourceRail: "x402", source: { network: OFFER.network, asset: OFFER.asset, decimals: 6 }, destination: { scheme: "exact", network: OFFER.network, asset: OFFER.asset, decimals: 6 }, maxUpstreamAmount: "5000", fee: { flat: "100", bps: 0, min: "0" }, disclosures: [...DISCLOSURES, USDC_ONLY] },
    { pay: "zusdc", profileId: "ho-zusdc", resourceUrl: `${BASE}/x402/v1/handover/zusdc`, sourceRail: "subetha-exact", source: { network: OFFER.network, asset: "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f", decimals: 6 }, destination: { scheme: "exact", network: OFFER.network, asset: OFFER.asset, decimals: 6 }, maxUpstreamAmount: "5000", fee: { flat: "100", bps: 0, min: "0" }, disclosures: DISCLOSURES },
  ],
  acceptSeconds: 300,
  issueGraceMs: 30_000,
  minCredentialLifetimeMs: 20_000,
};

/** 期待する応答（status と本文の `error`。`error` が無いのは 200 だけ）。 */
interface Expected<R> {
  readonly result: R;
  readonly status: number;
  readonly error?: string;
  /** 本文が core の射影（上流の URL を含む）を載せる種類か。 */
  readonly carriesView?: boolean;
  readonly retryAfter?: string;
}

/** 既にある注文の状態（設計 §7 の表）。`open`・`purchase` で共通。 */
const STATE = {
  issued: { result: ISSUED, status: 200, carriesView: true },
  handover_credential_expired: { result: { kind: "handover_credential_expired", view: SETTLED_VIEW }, status: 410, error: "handover_credential_expired", carriesView: true },
  handover_credential_unavailable: { result: { kind: "handover_credential_unavailable", view: SETTLED_VIEW }, status: 409, error: "handover_credential_unavailable", carriesView: true },
  paid_no_credential: { result: { kind: "paid_no_credential", view: { ...SETTLED_VIEW, status: "paid_data_unavailable", legs: { source: "settled", issuance: "none" } }, disclosures: DISCLOSURES }, status: 409, error: "paid_no_credential", carriesView: true },
  payment_unresolved: { result: { kind: "payment_unresolved", view: VIEW, disclosures: DISCLOSURES }, status: 409, error: "payment_unresolved", carriesView: true },
  payment_not_completed: { result: { kind: "payment_not_completed", view: VIEW, reason: "offer_changed", disclosures: DISCLOSURES }, status: 409, error: "payment_not_completed", carriesView: true },
  order_open: { result: { kind: "order_open" }, status: 409, error: "order_open" },
  order_mismatch: { result: { kind: "order_mismatch" }, status: 409, error: "order_mismatch" },
  not_found: { result: { kind: "not_found" }, status: 404, error: "not_found" },
} satisfies Record<HandoverStateResult["kind"], Expected<HandoverStateResult>>;

const SHARED_REFUSALS = {
  invalid_order: { result: { kind: "invalid_order" }, status: 400, error: "invalid_order" },
  rate_limited: { result: { kind: "rate_limited", reason: "rate_source", retryAfterMs: 12_300 }, status: 429, error: "rate_limited", retryAfter: "13" },
  handover_capacity: { result: { kind: "handover_capacity", reason: "vault_full" }, status: 503, error: "handover_capacity", retryAfter: "60" },
  handover_unavailable: { result: { kind: "handover_unavailable", reason: "not_reconciled" }, status: 503, error: "handover_unavailable", retryAfter: "60" },
} satisfies Record<string, Expected<Extract<HandoverPurchaseResult, { kind: "invalid_order" | "rate_limited" | "handover_capacity" | "handover_unavailable" }>>>;

/** `purchase()` の結果の全ての種類（種類が増えると、ここで型検査が落ちる）。 */
const PURCHASE: Record<HandoverPurchaseResult["kind"], Expected<HandoverPurchaseResult>> = {
  ...STATE,
  ...SHARED_REFUSALS,
  payment_not_accepted: { result: { kind: "payment_not_accepted", reason: "signature_invalid", paymentId: "pay-h1", presentedValidBefore: 1_800_000_400, disclosures: DISCLOSURES }, status: 409, error: "payment_not_accepted" },
  credential_conflict: { result: { kind: "credential_conflict", view: VIEW }, status: 409, error: "credential_conflict", carriesView: true },
};

/** `open()` の結果の全ての種類。402 は `created` だけ。 */
const OPEN: Record<HandoverOpenResult["kind"], Expected<HandoverOpenResult>> = {
  created: { result: CREATED, status: 402, error: "payment_required", carriesView: true },
  ...STATE,
  ...SHARED_REFUSALS,
  invalid_upstream_url: { result: { kind: "invalid_upstream_url", reason: "host_denied" }, status: 400, error: "invalid_upstream_url" },
  unknown_pay: { result: { kind: "unknown_pay" }, status: 404, error: "not_found" },
  upstream_failed: { result: { kind: "upstream_failed", reason: "offer_unavailable" }, status: 502, error: "upstream_failed" },
  over_limit: { result: { kind: "over_limit", reason: "per_purchase_limit" }, status: 503, error: "over_limit", retryAfter: "60" },
  source_offer_unavailable: { result: { kind: "source_offer_unavailable", reason: "facilitator_busy", retryAfterMs: 30_000 }, status: 503, error: "source_offer_unavailable", retryAfter: "30" },
  source_offer_refused: { result: { kind: "source_offer_refused", reason: "order_exists" }, status: 503, error: "source_offer_refused", retryAfter: "60" },
  source_terms_mismatch: { result: { kind: "source_terms_mismatch" }, status: 503, error: "source_terms_mismatch", retryAfter: "60" },
  order_too_large: { result: { kind: "order_too_large" }, status: 503, error: "order_too_large" },
};

interface Call {
  readonly method: "describe" | "open" | "purchase" | "retrieve" | "ownsPayment" | "reconcile" | "close";
  readonly input?: unknown;
}

class FakeCore implements HandoverCore {
  calls: Call[] = [];
  openResult: HandoverOpenResult | "throw" = { kind: "not_found" };
  purchaseResult: HandoverPurchaseResult | "throw" = { kind: "not_found" };
  describe(): HandoverDescription {
    this.calls.push({ method: "describe" });
    return DESCRIPTION;
  }
  async open(input: HandoverOpenInput): Promise<HandoverOpenResult> {
    this.calls.push({ method: "open", input });
    // 例外の文に値が混じる場合を模す（本文・記録に出ないことを見る）。
    if (this.openResult === "throw") throw new Error(`boom ${input.order} ${input.url}`);
    return this.openResult;
  }
  async purchase(input: HandoverPurchaseInput): Promise<HandoverPurchaseResult> {
    this.calls.push({ method: "purchase", input });
    if (this.purchaseResult === "throw") throw new Error(`boom ${input.order} ${input.url}`);
    return this.purchaseResult;
  }
  async retrieve(): Promise<HandoverRetrieveResult> {
    this.calls.push({ method: "retrieve" });
    return { kind: "not_found" };
  }
  ownsPayment(): boolean {
    this.calls.push({ method: "ownsPayment" });
    return false;
  }
  async reconcile(): Promise<void> {
    this.calls.push({ method: "reconcile" });
  }
  async close(): Promise<void> {
    this.calls.push({ method: "close" });
  }
}

interface Reply {
  readonly status: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly rawHeaders: readonly string[];
  readonly text: string;
  readonly body: Record<string, unknown>;
}

let core: FakeCore;
let server: http.Server;
let port: number;
let notes: string[];
let logged: string[];
let source: string | undefined;
const replies: Reply[] = [];

beforeEach(async () => {
  core = new FakeCore();
  notes = [];
  logged = [];
  source = undefined;
  replies.length = 0;
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...parts: unknown[]) => {
      logged.push(parts.map((part) => (part instanceof Error ? `${part.message}\n${part.stack ?? ""}` : String(part))).join(" "));
    });
  }
  server = http.createServer((request, response) => {
    // `app.ts` と同じ分け方。
    const url = new URL(request.url ?? "/", "http://router.invalid");
    const segments = url.pathname.split("/").filter((segment) => segment !== "");
    void handleHandoverEntry(request, response, { core, principalId: PRINCIPAL, segments, note: (message) => notes.push(message), ...(source === undefined ? {} : { source }) });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  // 注文の値・`{target}` は、どの応答にも、どの記録にも無い。署名の値は 200（発行済み）の本文だけ。
  for (const reply of replies) {
    const headerText = reply.rawHeaders.join("\n");
    for (const canary of [ORDER, TARGET]) {
      expect(headerText).not.toContain(canary);
      expect(reply.text).not.toContain(canary);
    }
    expect(headerText).not.toContain(HEADER_VALUE);
    expect(headerText).not.toContain(UPSTREAM_URL);
    if (!(reply.status === 200 && reply.body["status"] === "credential_issued")) expect(reply.text).not.toContain(HEADER_VALUE);
    expect(reply.headers["cache-control"]).toBe("no-store");
  }
  for (const line of [...notes, ...logged]) {
    for (const canary of [ORDER, TARGET, UPSTREAM_URL, HEADER_VALUE]) expect(line).not.toContain(canary);
  }
  vi.restoreAllMocks();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** 生のヘッダの並び（重複・空を送れる）で 1 回呼ぶ。 */
function call(path: string, options: { method?: string; headers?: readonly string[] } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port, path, method: options.method ?? "GET", headers: ["host", `127.0.0.1:${port}`, ...(options.headers ?? [])], agent: false }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        const reply: Reply = { status: response.statusCode ?? 0, headers: response.headers, rawHeaders: response.rawHeaders, text, body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>) };
        replies.push(reply);
        resolve(reply);
      });
    });
    request.on("error", reject);
    request.end();
  });
}

function paymentSignature(overrides: Record<string, unknown> = {}, authorization: Record<string, unknown> = {}): string {
  const document = {
    x402Version: 2,
    accepted: { scheme: OFFER.scheme, network: OFFER.network, asset: OFFER.asset, amount: OFFER.amount, payTo: OFFER.payTo, maxTimeoutSeconds: OFFER.maxTimeoutSeconds, extra: { name: "USDC", version: "2" } },
    payload: {
      authorization: { from: `0x${"a1".repeat(20)}`, to: OFFER.payTo, value: OFFER.amount, validAfter: "0", validBefore: "1800000400", nonce: `0x${"22".repeat(32)}`, ...authorization },
      signature: `0x${"ab".repeat(65)}`,
    },
    ...overrides,
  };
  return Buffer.from(JSON.stringify(document), "utf8").toString("base64");
}

/** challenge が 1 つも無い（402 でない、`PAYMENT-REQUIRED` が無い、署名できる offer が無い）。 */
function expectNoChallenge(reply: { status: number; headers: http.IncomingHttpHeaders | Record<string, string> | undefined; text: string }): void {
  expect(reply.status).not.toBe(402);
  expect(Object.keys(reply.headers ?? {}).map((name) => name.toLowerCase())).not.toContain("payment-required");
  expect(reply.text).not.toContain("\"accepts\"");
  expect(reply.text).not.toContain("payment_required");
}

describe("パスと形の検査（core を呼ばない）", () => {
  const sixtyFour = "ab".repeat(32);
  const cases: readonly (readonly [string, string, number, string])[] = [
    ["短い注文の値", `/x402/v1/handover/usdc/${"ab".repeat(31)}/${TARGET}`, 400, "invalid_order"],
    ["長い注文の値", `/x402/v1/handover/usdc/${"ab".repeat(33)}/${TARGET}`, 400, "invalid_order"],
    ["大文字の hex", `/x402/v1/handover/usdc/${"AB".repeat(32)}/${TARGET}`, 400, "invalid_order"],
    ["hex でない 64 字", `/x402/v1/handover/usdc/${"zz".repeat(32)}/${TARGET}`, 400, "invalid_order"],
    ["0x 付き", `/x402/v1/handover/usdc/0x${"ab".repeat(31)}/${TARGET}`, 400, "invalid_order"],
    ["padding 付きの target", `/x402/v1/handover/usdc/${sixtyFour}/${Buffer.from("https://a.example/x", "utf8").toString("base64url")}=`, 400, "invalid_target"],
    ["base64（url でない字）の target", `/x402/v1/handover/usdc/${sixtyFour}/ab+c`, 400, "invalid_target"],
    ["再符号化が一致しない target", `/x402/v1/handover/usdc/${sixtyFour}/QR`, 400, "invalid_target"],
    ["1 字の target", `/x402/v1/handover/usdc/${sixtyFour}/A`, 400, "invalid_target"],
    ["UTF-8 でない target", `/x402/v1/handover/usdc/${sixtyFour}/${Buffer.from([0x68, 0xff, 0xfe]).toString("base64url")}`, 400, "invalid_target"],
    ["2049 bytes の target", `/x402/v1/handover/usdc/${sixtyFour}/${Buffer.from(`https://a.example/${"x".repeat(2049 - 18)}`, "utf8").toString("base64url")}`, 400, "invalid_target"],
    ["pay の形が違う", `/x402/v1/handover/US_DC/${sixtyFour}/${TARGET}`, 404, "not_found"],
    ["部分が足りない", `/x402/v1/handover/usdc/${sixtyFour}`, 404, "not_found"],
    ["pay だけ", "/x402/v1/handover/usdc", 404, "not_found"],
    ["部分が多い", `/x402/v1/handover/usdc/${sixtyFour}/${TARGET}/more`, 404, "not_found"],
    ["別の版", `/x402/v2/handover/usdc/${sixtyFour}/${TARGET}`, 404, "not_found"],
    ["別の口", "/x402/v1/routes/r/resource", 404, "not_found"],
  ];
  test.each(cases)("%s", async (_name, path, status, error) => {
    const reply = await call(path);
    expect(reply.status).toBe(status);
    expect(reply.body).toEqual({ error });
    expectNoChallenge(reply);
    expect(core.calls).toEqual([]);
  });

  test("ちょうど 2048 bytes の target は core に渡る", async () => {
    const url = `https://a.example/${"x".repeat(2048 - 18)}`;
    expect(Buffer.byteLength(url)).toBe(2048);
    const reply = await call(`/x402/v1/handover/usdc/${sixtyFour}/${Buffer.from(url, "utf8").toString("base64url")}`);
    expect(reply.status).toBe(404);
    expect(core.calls).toEqual([{ method: "open", input: { principalId: PRINCIPAL, pay: "usdc", order: sixtyFour, url } }]);
  });

  test.each(["POST", "PUT", "DELETE", "HEAD"])("GET 以外（%s）は 405", async (method) => {
    for (const path of [PATH, "/x402/v1/handover"]) {
      const reply = await call(path, { method, headers: ["payment-signature", paymentSignature()] });
      expect(reply.status).toBe(405);
      expect(reply.headers["allow"]).toBe("GET");
      expectNoChallenge(reply);
    }
    expect(core.calls).toEqual([]);
  });

  test("純粋な関数: parseHandoverPath・decodeHandoverTarget・isHandoverEntryPath", () => {
    expect(parseHandoverPath(["x402", "v1", "handover"])).toEqual({ kind: "description" });
    expect(parseHandoverPath(["x402", "v1", "handover", "zusdc", ORDER, TARGET])).toEqual({ kind: "order", pay: "zusdc", order: ORDER, url: UPSTREAM_URL });
    expect(parseHandoverPath(["x402", "v1", "routes", "r", "resource"])).toEqual({ kind: "not_found" });
    expect(decodeHandoverTarget(TARGET)).toBe(UPSTREAM_URL);
    expect(decodeHandoverTarget("")).toBeUndefined();
    expect(decodeHandoverTarget(`${TARGET}=`)).toBeUndefined();
    expect(isHandoverEntryPath(["x402", "v1", "handover", "anything"])).toBe(true);
    expect(isHandoverEntryPath(["x402", "v1", "routes"])).toBe(false);
    expect(isHandoverEntryPath(["v1", "handover"])).toBe(false);
  });
});

describe("説明の応答（GET /x402/v1/handover）", () => {
  test("全ての開示を載せ、describe だけを呼ぶ", async () => {
    const reply = await call("/x402/v1/handover");
    expect(reply.status).toBe(200);
    expectNoChallenge(reply);
    expect(reply.body["profiles"]).toEqual(DESCRIPTION.profiles);
    expect(reply.body["acceptSeconds"]).toBe(300);
    expect(reply.body["disclosures"]).toEqual([...DISCLOSURES, USDC_ONLY]);
    for (const disclosure of [...DISCLOSURES, USDC_ONLY]) expect(reply.text).toContain(disclosure.text);
    expect(core.calls).toEqual([{ method: "describe" }]);
  });

  test("allHandoverDisclosuresOf は id で 1 つにまとめる", () => {
    expect(allHandoverDisclosuresOf(DESCRIPTION.profiles).map((entry) => entry.id)).toEqual(["no_refund", "order_value_is_secret", "usdc_not_bound_to_order"]);
    expect(allHandoverDisclosuresOf([])).toEqual([]);
  });

  test.each([
    ["PAYMENT-SIGNATURE", ["payment-signature", paymentSignature()]],
    ["X-PAYMENT", ["x-payment", "abc"]],
    ["両方", ["payment-signature", paymentSignature(), "x-payment", "abc"]],
  ])("支払いヘッダ（%s）があれば 400。何も呼ばない", async (_name, headers) => {
    const reply = await call("/x402/v1/handover", { headers });
    expect(reply.status).toBe(400);
    expect(reply.body).toEqual({ error: "invalid_payment" });
    expectNoChallenge(reply);
    expect(core.calls).toEqual([]);
  });
});

describe("支払いヘッダの無い GET（open）", () => {
  test("新しい注文は 402: ヘッダは本文の base64、accepts は 8 項目、resource.url に注文の値も target も無い", async () => {
    core.openResult = CREATED;
    source = "source-1";
    const reply = await call(PATH);
    expect(reply.status).toBe(402);
    expect(Buffer.from(String(reply.headers["payment-required"]), "base64").toString("utf8")).toBe(reply.text);
    expect(reply.body).toEqual({
      x402Version: 2,
      error: "payment_required",
      resource: { url: `${BASE}/x402/v1/handover/usdc`, description: "credential handover (usdc)", mimeType: "application/json" },
      accepts: [{ scheme: "exact", network: OFFER.network, asset: OFFER.asset, amount: "1100", payTo: OFFER.payTo, maxTimeoutSeconds: 120, extra: { name: "USDC", version: "2" } }],
      extensions: { subethaRouter: { disclosures: [...DISCLOSURES, USDC_ONLY], deadlines: CREATED.deadlines, upstream: { url: UPSTREAM_URL, method: "GET" }, pricing: CREATED.pricing } },
    });
    const accepts = (reply.body["accepts"] as Record<string, unknown>[])[0]!;
    expect(Object.keys(accepts).sort()).toEqual(["amount", "asset", "extra", "maxTimeoutSeconds", "network", "payTo", "scheme"]);
    expect(Object.keys(accepts["extra"] as object).sort()).toEqual(["name", "version"]);
    const resource = reply.body["resource"] as { url: string };
    expect(resource.url).not.toContain(ORDER);
    expect(resource.url).not.toContain(TARGET);
    expect(resource.url).not.toContain("upstream.example");
    expect(reply.headers["payment-response"]).toBeUndefined();
    expect(core.calls).toEqual([{ method: "open", input: { principalId: PRINCIPAL, pay: "usdc", order: ORDER, url: UPSTREAM_URL, sourceTag: sourceTagOf("source-1") } }]);
  });

  test("送信元が無ければ sourceTag を渡さない", async () => {
    core.openResult = { kind: "order_open" };
    await call(PATH);
    expect(core.calls).toEqual([{ method: "open", input: { principalId: PRINCIPAL, pay: "usdc", order: ORDER, url: UPSTREAM_URL } }]);
  });

  test.each(Object.entries(OPEN))("open の結果 %s", async (kind, expected) => {
    core.openResult = expected.result;
    const reply = await call(PATH);
    expect(reply.status).toBe(expected.status);
    expect(reply.body["error"]).toBe(expected.error);
    expect(reply.headers["retry-after"]).toBe(expected.retryAfter);
    if (kind !== "created") expectNoChallenge(reply);
    if (expected.carriesView !== true) expect(reply.text).not.toContain(UPSTREAM_URL);
    expect(core.calls.map((entry) => entry.method)).toEqual(["open"]);
  });

  test("取り直し: 発行済みの値への支払いの無い GET は 200 と署名の値", async () => {
    core.openResult = ISSUED;
    const reply = await call(PATH);
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({
      paymentId: "pay-h1",
      status: "credential_issued",
      upstream: { url: UPSTREAM_URL, method: "GET" },
      header: { name: "PAYMENT-SIGNATURE", value: HEADER_VALUE },
      expiresAt: 1_800_000_900_000,
      disclosures: [...DISCLOSURES, USDC_ONLY],
      handover: SETTLED_VIEW.handover,
    });
    expect(JSON.parse(Buffer.from(String(reply.headers["payment-response"]), "base64").toString("utf8"))).toEqual({ success: true, transaction: "0xsettletx", network: OFFER.network, payer: `0x${"a1".repeat(20)}` });
    expect(reply.headers["x-router-payment-id"]).toBe("pay-h1");
    expectNoChallenge(reply);
  });

  test("理由が固定の語の形でなければ本文に写さない", async () => {
    core.openResult = { kind: "invalid_upstream_url", reason: `bad url ${UPSTREAM_URL}` };
    const reply = await call(PATH);
    expect(reply.status).toBe(400);
    expect(reply.body).toEqual({ error: "invalid_upstream_url" });
  });

  test("core の例外は 500。例外の文を本文にも記録にも出さない", async () => {
    core.openResult = "throw";
    const reply = await call(PATH);
    expect(reply.status).toBe(500);
    expect(reply.body).toEqual({ error: "internal_error" });
    expect(notes).toEqual(["handover entry: internal error"]);
  });
});

describe("PAYMENT-SIGNATURE 付きの GET（purchase）", () => {
  test.each(Object.entries(PURCHASE))("purchase の結果 %s: status・本文・challenge なし", async (_kind, expected) => {
    core.purchaseResult = expected.result;
    source = "source-1";
    const reply = await call(PATH, { headers: ["PAYMENT-SIGNATURE", paymentSignature()] });
    expect(reply.status).toBe(expected.status);
    expect(reply.body["error"]).toBe(expected.error);
    expect(reply.headers["retry-after"]).toBe(expected.retryAfter);
    expectNoChallenge(reply);
    if (expected.carriesView !== true) expect(reply.text).not.toContain(UPSTREAM_URL);
    expect(core.calls.map((entry) => entry.method)).toEqual(["purchase"]);
    const input = core.calls[0]!.input as HandoverPurchaseInput;
    expect({ principalId: input.principalId, pay: input.pay, order: input.order, url: input.url, sourceTag: input.sourceTag }).toEqual({ principalId: PRINCIPAL, pay: "usdc", order: ORDER, url: UPSTREAM_URL, sourceTag: sourceTagOf("source-1") });
    expect(input.presented.authorization).toEqual({ from: `0x${"a1".repeat(20)}`, to: OFFER.payTo, value: "1100", validAfter: "0", validBefore: "1800000400", nonce: `0x${"22".repeat(32)}` });
    expect(input.presented.signature).toBe(`0x${"ab".repeat(65)}`);
  });

  // 写像そのもの（`withoutChallenge` の守りを通さない）にも challenge が無いこと。
  test.each(Object.entries(PURCHASE))("写像 %s は challenge を持たない", (_kind, expected) => {
    const mapped = handoverResponseOf(expected.result);
    expect(mapped.status).toBe(expected.status);
    expectNoChallenge({ status: mapped.status, headers: mapped.headers, text: JSON.stringify(mapped.body) });
  });
  test.each(Object.entries(OPEN).filter(([kind]) => kind !== "created"))("写像（open）%s は challenge を持たない", (_kind, expected) => {
    const mapped = handoverResponseOf(expected.result);
    expectNoChallenge({ status: mapped.status, headers: mapped.headers, text: JSON.stringify(mapped.body) });
  });

  test("発行済み: 200、署名の値、PAYMENT-RESPONSE", async () => {
    core.purchaseResult = ISSUED;
    const reply = await call(PATH, { headers: ["payment-signature", paymentSignature()] });
    expect(reply.status).toBe(200);
    expect(reply.body["header"]).toEqual({ name: "PAYMENT-SIGNATURE", value: HEADER_VALUE });
    expect(reply.body["expiresAt"]).toBe(1_800_000_900_000);
    expect(reply.body["disclosures"]).toEqual([...DISCLOSURES, USDC_ONLY]);
    expect(reply.body["handover"]).toEqual(SETTLED_VIEW.handover);
    expect(reply.headers["payment-response"]).toBe(Buffer.from(JSON.stringify({ success: true, transaction: "0xsettletx", network: OFFER.network, payer: `0x${"a1".repeat(20)}` }), "utf8").toString("base64"));
  });

  test("射影のある失敗の本文: レグ・開示・払われたかもしれない上限", async () => {
    core.purchaseResult = PURCHASE.payment_unresolved.result;
    const unresolved = await call(PATH, { headers: ["payment-signature", paymentSignature()] });
    expect(unresolved.body).toMatchObject({ error: "payment_unresolved", paymentId: "pay-h1", status: "unknown", legs: { source: "unresolved", issuance: "none" }, mayStillSettleUntil: 1_800_000_420, disclosures: DISCLOSURES });
    expect(unresolved.headers["payment-response"]).toBeUndefined();
    core.purchaseResult = PURCHASE.paid_no_credential.result;
    const paid = await call(PATH, { headers: ["payment-signature", paymentSignature()] });
    expect(paid.body).toMatchObject({ error: "paid_no_credential", legs: { source: "settled", issuance: "none" }, disclosures: DISCLOSURES });
    expect(paid.headers["payment-response"]).toBeDefined();
    core.purchaseResult = PURCHASE.payment_not_accepted.result;
    const refused = await call(PATH, { headers: ["payment-signature", paymentSignature()] });
    expect(refused.body).toMatchObject({ error: "payment_not_accepted", reason: "signature_invalid", paymentId: "pay-h1", presentedValidBefore: 1_800_000_400, disclosures: DISCLOSURES });
  });

  const malformed: readonly (readonly [string, readonly string[]])[] = [
    ["X-PAYMENT だけ", ["x-payment", paymentSignature()]],
    ["X-PAYMENT と PAYMENT-SIGNATURE", ["payment-signature", paymentSignature(), "X-Payment", "abc"]],
    ["空の X-PAYMENT", ["x-payment", ""]],
    ["空の PAYMENT-SIGNATURE", ["payment-signature", ""]],
    ["重複した PAYMENT-SIGNATURE", ["payment-signature", paymentSignature(), "Payment-Signature", paymentSignature()]],
    ["大きすぎる値", ["payment-signature", "A".repeat(8 * 1024 + 4)]],
    ["base64 でない", ["payment-signature", "not base64!"]],
    ["JSON でない", ["payment-signature", Buffer.from("{oops", "utf8").toString("base64")]],
    ["配列", ["payment-signature", Buffer.from("[]", "utf8").toString("base64")]],
    ["x402Version が 1", ["payment-signature", paymentSignature({ x402Version: 1 })]],
    ["accepted が無い", ["payment-signature", paymentSignature({ accepted: undefined })]],
    ["accepted が配列", ["payment-signature", paymentSignature({ accepted: [] })]],
    ["payload が無い", ["payment-signature", paymentSignature({ payload: undefined })]],
    ["authorization が無い", ["payment-signature", paymentSignature({ payload: { signature: `0x${"ab".repeat(65)}` } })]],
    ["署名の形が違う", ["payment-signature", paymentSignature({ payload: { authorization: { from: `0x${"a1".repeat(20)}`, to: OFFER.payTo, value: "1", validAfter: "0", validBefore: "1", nonce: `0x${"22".repeat(32)}` }, signature: "0xzz" } })]],
    ["from の形が違う", ["payment-signature", paymentSignature({}, { from: "0x1234" })]],
    ["to が無い", ["payment-signature", paymentSignature({}, { to: undefined })]],
    ["value が数でない", ["payment-signature", paymentSignature({}, { value: "1.5" })]],
    ["validAfter が数値型", ["payment-signature", paymentSignature({}, { validAfter: 0 })]],
    ["validBefore が負", ["payment-signature", paymentSignature({}, { validBefore: "-1" })]],
    ["nonce が短い", ["payment-signature", paymentSignature({}, { nonce: "0x22" })]],
  ];
  test.each(malformed)("壊れた支払いヘッダ（%s）は 400。challenge なし、core を呼ばない", async (_name, headers) => {
    // どの結果が用意されていても 402 にならないこと（core は呼ばれない）。
    core.openResult = CREATED;
    const reply = await call(PATH, { headers });
    expect(reply.status).toBe(400);
    expect(reply.body).toEqual({ error: "invalid_payment" });
    expectNoChallenge(reply);
    expect(core.calls).toEqual([]);
  });

  test.each([
    ["PAYMENT-SIGNATURE", ["payment-signature", paymentSignature()]],
    ["X-PAYMENT", ["x-payment", "abc"]],
  ])("支払いヘッダ（%s）付きで形の違う注文の値・target は 400。challenge なし", async (_name, headers) => {
    core.openResult = CREATED;
    for (const path of [`/x402/v1/handover/usdc/short/${TARGET}`, `/x402/v1/handover/usdc/${"ab".repeat(32)}/ab+c`, `/x402/v1/handover/usdc/${"ab".repeat(32)}`]) {
      const reply = await call(path, { headers });
      expect([400, 404]).toContain(reply.status);
      expectNoChallenge(reply);
    }
    expect(core.calls).toEqual([]);
  });

  test("core の例外は 500。challenge なし", async () => {
    core.purchaseResult = "throw";
    const reply = await call(PATH, { headers: ["payment-signature", paymentSignature()] });
    expect(reply.status).toBe(500);
    expect(reply.body).toEqual({ error: "internal_error" });
    expectNoChallenge(reply);
    expect(notes).toEqual(["handover entry: internal error"]);
  });

  test("core が誤って新しい注文を返しても、支払いヘッダ付きの応答は 402 にならない", async () => {
    core.purchaseResult = CREATED as unknown as HandoverPurchaseResult;
    const reply = await call(PATH, { headers: ["payment-signature", paymentSignature()] });
    expect(reply.status).toBe(500);
    expect(reply.body).toEqual({ error: "internal_error" });
    expectNoChallenge(reply);
    expect(withoutChallenge({ status: 409, body: { error: "x", accepts: [] } }).status).toBe(500);
    expect(withoutChallenge({ status: 409, body: { error: "x" }, headers: { "Payment-Required": "abc" } }).status).toBe(500);
    expect(withoutChallenge({ status: 409, body: { error: "x" } })).toEqual({ status: 409, body: { error: "x" } });
  });
});

describe("redactHandoverPath", () => {
  test.each([
    [PATH, "/x402/v1/handover/usdc/{order}/{target}"],
    [`/x402/v1/handover/zusdc/${ORDER}/${TARGET}/`, "/x402/v1/handover/zusdc/{order}/{target}"],
    [`/x402/v1/handover/usdc/${ORDER}`, "/x402/v1/handover/usdc/{order}"],
    [`/x402/v1/handover/usdc/short/${TARGET}`, "/x402/v1/handover/usdc/{order}/{target}"],
    [`/x402/v1/handover/usdc/${ORDER}/${TARGET}/${ORDER}/more`, "/x402/v1/handover/usdc/{order}/{target}/{extra}"],
    [`/x402/v1/handover/${ORDER}/${TARGET}`, "/x402/v1/handover/{pay}/{order}"],
    [`//x402//v1/handover/usdc//${ORDER}/${TARGET}`, "/x402/v1/handover/usdc/{order}/{target}"],
    [`${PATH}?order=${ORDER}`, "/x402/v1/handover/usdc/{order}/{target}?{query}"],
    [`${PATH}#${TARGET}`, "/x402/v1/handover/usdc/{order}/{target}?{query}"],
    ["/x402/v1/handover", "/x402/v1/handover"],
    ["/x402/v1/handover/usdc", "/x402/v1/handover/usdc"],
  ])("%s", (input, expected) => {
    const redacted = redactHandoverPath(input);
    expect(redacted).toBe(expected);
    expect(redacted).not.toContain(ORDER);
    expect(redacted).not.toContain(TARGET);
  });

  test("この口でないパスはそのまま", () => {
    for (const path of ["/v1/routes", "/x402/v1/routes/r/resource", "/v1/purchases/pay-1", "/", ""]) expect(redactHandoverPath(path)).toBe(path);
  });
});
