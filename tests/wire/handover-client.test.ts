/**
 * credential handover の実物のクライアントの wire（`docs/credential-handover-design.md` §3・§5.3・§7・§10、タスク T-8。要件 AC-1・AC-2・AC-3・AC-4・AC-12・AC-13）。
 *
 * **手を加えていない `@x402/fetch` の `wrapFetchWithPayment` + `@x402/evm` の `exact` client**（hook なし。zUSDC は `spendControls` だけ）が、
 * Router の URL を呼ぶだけで支払い、200 で上流用の署名を受け取る。受け取ったヘッダを付けた通常の HTTP 要求で、上流の Provider の fixture が 200 と領収を返す。
 * 相手: 実 `startRouter` の子（実合成・実 adapter・守られた transport）、署名を検証する x402 facilitator の fixture（USDC）、合成 Coordinator（zUSDC）、
 * x402 の Provider の fixture。試験は signer を包んで数える・遅らせるだけで、authorization も payload も書き換えない（入口またぎの試験の、手で組む包みを除く）。
 * 資金は動かない。外へは出ない。
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import https from "node:https";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { getAddress, verifyTypedData, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { loadRuntimeConfig } from "../../src/config.js";
import { routeListBody } from "../../src/http/projection.js";
import { createX402Payer } from "../../tools/x402-payer.js";
import {
  ALICE,
  BOB,
  CANONICAL_BASE_URL,
  CHAIN_ID,
  DYNAMIC_PAY_TO,
  DYNAMIC_PROFILE,
  EXACT_ROUTE,
  HANDOVER_PAY_TO,
  NETWORK,
  ORDER_AMOUNT,
  PROVIDER_PAY_TO,
  STATIC_PAY_TO,
  STATIC_ROUTE,
  UPSTREAM_AMOUNT,
  USDC,
  ZUSDC,
  filesUnder,
  orderUrl,
  principalHeaders,
  removeHarnessDir,
  startHandoverHarness,
  type HandoverHarness,
  type Pay,
} from "../fixtures/handover-harness.js";
import { standardAccept } from "../fixtures/dynamic/x402-upstream.js";
import { TEST_NETWORKS } from "../fixtures/known-networks.js";
import { generateTestTls, type TlsMaterial } from "../fixtures/tls/generate.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let TLS: TlsMaterial;
beforeAll(() => {
  TLS = generateTestTls();
});
afterAll(() => {
  TLS.cleanup();
});

const PAYS = ["usdc", "zusdc"] as const;
/** 上流の URL（クエリつき。`{target}` の中に入る）。 */
const UPSTREAM = "https://provider.test/v1/paid?symbol=ETH";
const UPSTREAM_PATH = "/v1/paid?symbol=ETH";
const ASSET_OF = { usdc: USDC, zusdc: ZUSDC } as const;
const AUTH_TYPES = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] } as const;
/** 試験が作る新しい注文の値（小文字の hex 64 字）。 */
const freshOrder = (): string => randomBytes(32).toString("hex");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const nowSeconds = (): number => Math.floor(Date.now() / 1000);

type Account = ReturnType<typeof privateKeyToAccount>;
interface Exchange { readonly status: number; readonly sent: Record<string, string>; readonly received: Record<string, string>; readonly body: string }
interface Accepted { scheme: string; network: string; asset: string; amount: string; payTo: string; maxTimeoutSeconds: number; extra: { name: string; version: string } }
interface Authorization { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string }
interface Reply { readonly status: number; readonly headers: Headers; readonly text: string; readonly json: Record<string, unknown> }

/**
 * 実物のクライアント: 普通の signer と network の登録だけ（USDC は既定の設定のまま、zUSDC は払ってよい資産に足す設定だけ。hook・fetch の書き換え・payload の加工なし）。
 * signer は包んで数える（`signDelayMs` があれば署名の前に待つ: 402 を受けてから署名までを遅らせた買い手）。通信は記録するだけ。
 */
function standardClient(pay: Pay, options: { signDelayMs?: number } = {}) {
  const account = privateKeyToAccount(generatePrivateKey());
  const signed: Record<string, unknown>[] = [];
  const signer = {
    address: account.address,
    signTypedData: async (args: Parameters<typeof account.signTypedData>[0]) => {
      if (options.signDelayMs !== undefined) await sleep(options.signDelayMs);
      signed.push((args as { message: Record<string, unknown> }).message);
      return account.signTypedData(args);
    },
  };
  const client = x402Client.fromConfig({
    schemes: [{ network: NETWORK as `${string}:${string}`, client: new ExactEvmScheme(signer as never) }],
    ...(pay === "zusdc" ? { spendControls: { allowedAssets: [{ network: NETWORK as `${string}:${string}`, asset: ZUSDC, maxAmountPerPayment: "20000" }] } } : {}),
  });
  const exchanges: Exchange[] = [];
  const recording: typeof fetch = async (input, init) => {
    const request = new Request(input as Parameters<typeof fetch>[0] as string, init);
    const response = await fetch(request.clone());
    exchanges.push({ status: response.status, sent: Object.fromEntries(request.headers.entries()), received: Object.fromEntries(response.headers.entries()), body: await response.clone().text() });
    return response;
  };
  return { account, signed, exchanges, fetchWithPayment: wrapFetchWithPayment(recording, client) };
}

async function get(url: string, headers: Record<string, string>): Promise<Reply> {
  const response = await fetch(url, { headers: { ...headers, connection: "close" } });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = {};
  }
  return { status: response.status, headers: response.headers, text, json };
}

/** 支払いヘッダの無い GET で注文を開く（402）。`accepts[0]` を返す。 */
async function openOrder(h: HandoverHarness, pay: Pay, order: string, principal = ALICE, upstream = UPSTREAM): Promise<Accepted> {
  const reply = await get(orderUrl(h, pay, order, upstream), principalHeaders(principal));
  expect([pay, reply.status]).toEqual([pay, 402]);
  const required = decodePaymentRequiredHeader(reply.headers.get("payment-required")!) as unknown as { accepts: Accepted[] };
  return required.accepts[0]!;
}

/** 本物の EIP-3009 の authorization と署名（標準クライアントと同じ形）。 */
async function signAuthorization(account: Account, terms: { asset: string; name: string; version: string; to: string; value: string; validBefore?: number; nonce?: string }): Promise<{ authorization: Authorization; signature: string }> {
  const authorization: Authorization = {
    from: account.address,
    to: getAddress(terms.to),
    value: terms.value,
    validAfter: "0",
    validBefore: String(terms.validBefore ?? nowSeconds() + 100),
    nonce: terms.nonce ?? `0x${randomBytes(32).toString("hex")}`,
  };
  const signature = await account.signTypedData({
    domain: { name: terms.name, version: terms.version, chainId: CHAIN_ID, verifyingContract: getAddress(terms.asset) },
    types: AUTH_TYPES,
    primaryType: "TransferWithAuthorization",
    message: { from: account.address, to: getAddress(terms.to), value: BigInt(terms.value), validAfter: 0n, validBefore: BigInt(authorization.validBefore), nonce: authorization.nonce as Hex },
  });
  return { authorization, signature };
}
/** この口の注文の offer のための本物の署名。 */
const signFor = (account: Account, accepted: Accepted, over: { validBefore?: number; nonce?: string } = {}) =>
  signAuthorization(account, { asset: accepted.asset, name: accepted.extra.name, version: accepted.extra.version, to: accepted.payTo, value: accepted.amount, ...over });
/** `PAYMENT-SIGNATURE` の値（v2 の包み）。`accepted` と署名を別々に渡せる（署名に入らない部分の載せ替え）。 */
const envelope = (accepted: unknown, signed: { authorization: Authorization; signature: string }): string =>
  Buffer.from(JSON.stringify({ x402Version: 2, accepted, payload: { authorization: signed.authorization, signature: signed.signature } }), "utf8").toString("base64");
const present = (h: HandoverHarness, pay: Pay, order: string, header: string, principal = ALICE, upstream = UPSTREAM): Promise<Reply> =>
  get(orderUrl(h, pay, order, upstream), { ...principalHeaders(principal), "PAYMENT-SIGNATURE": header });
const noChallenge = (reply: Reply): void => {
  expect(reply.status).not.toBe(402);
  expect(reply.headers.get("payment-required")).toBeNull();
  expect(reply.json).not.toHaveProperty("accepts");
};

/** 受け取ったヘッダを付けた**通常の HTTP 要求**を上流の Provider に送る（Router を通らない。TLS は試験用 CA、名前は上流のもの）。 */
function requestProvider(h: HandoverHarness, pathAndQuery: string, header?: { name: string; value: string }): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const request = https.request(
      { host: "127.0.0.1", port: h.provider.port, servername: "provider.test", ca: TLS.ca, method: "GET", path: pathAndQuery, agent: false, headers: { host: "provider.test", ...(header === undefined ? {} : { [header.name]: header.value }) } },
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

/** 上流が受け取った支払い（`seen.payments` の 1 件）が、`signer` の本物の EIP-3009 の署名で、上流の今の offer（受取先・額）のものであること。 */
async function expectGenuineUpstreamPayment(payment: unknown, signer: string): Promise<Authorization> {
  const p = payment as { x402Version: number; accepted: Record<string, unknown>; payload: { authorization: Authorization; signature: Hex } };
  const a = p.payload.authorization;
  expect(p.x402Version).toBe(2);
  expect(getAddress(a.from)).toBe(getAddress(signer));
  expect(getAddress(a.to)).toBe(getAddress(PROVIDER_PAY_TO));
  expect(a.value).toBe(UPSTREAM_AMOUNT);
  expect(Number(a.validBefore)).toBeGreaterThan(nowSeconds());
  const genuine = await verifyTypedData({
    address: getAddress(signer),
    domain: { name: "USDC", version: "2", chainId: CHAIN_ID, verifyingContract: getAddress(USDC) },
    types: AUTH_TYPES,
    primaryType: "TransferWithAuthorization",
    message: { from: getAddress(a.from), to: getAddress(a.to), value: BigInt(a.value), validAfter: BigInt(a.validAfter), validBefore: BigInt(a.validBefore), nonce: a.nonce as Hex },
    signature: p.payload.signature,
  });
  expect(genuine).toBe(true);
  return a;
}

interface Bought { readonly pay: Pay; readonly order: string; readonly url: string; readonly paymentId: string; readonly header: { name: string; value: string }; readonly sentCredential: string; readonly client: ReturnType<typeof standardClient>; readonly body: Record<string, unknown> }

/** 実物のクライアントで 1 件買い、200 の本文を返す（AC-1）。 */
async function buy(h: HandoverHarness, pay: Pay, principal = ALICE): Promise<Bought> {
  const client = standardClient(pay);
  const order = freshOrder();
  const url = orderUrl(h, pay, order, UPSTREAM);
  const response = await client.fetchWithPayment(url, { headers: principalHeaders(principal) });
  const body = (await response.json()) as Record<string, unknown>;
  expect([pay, response.status, body["status"]]).toEqual([pay, 200, "credential_issued"]);
  return { pay, order, url, paymentId: String(body["paymentId"]), header: body["header"] as { name: string; value: string }, sentCredential: client.exchanges[1]!.sent["payment-signature"]!, client, body };
}

const eventsOf = (h: HandoverHarness, paymentId: string): string[] => h.journal().filter((row) => row.paymentId === paymentId).map((row) => row.event);
const vaultFiles = (h: HandoverHarness): string[] => readdirSync(h.vaultDir).sort();

/* ──────────────────────────────────────────────────────────────────────────────
 * A. `handover` だけの構成（`dynamic`・`private` の設定なし）
 * ────────────────────────────────────────────────────────────────────────────── */

describe("A. `dynamic`・`private` の設定の無い構成（実合成・両方の資産）", () => {
  let h: HandoverHarness;
  /** この describe で発行された署名の値と、使った注文の値（最後の canary の走査の対象）。 */
  const issued: { paymentId: string; value: string }[] = [];
  const orders: string[] = [];
  beforeAll(async () => {
    h = await startHandoverHarness({ tls: TLS });
    // 構成の確かめ: 設定に `dynamic`・`private` の節が無く、この口の節だけがある。
    const router = h.document["router"] as Record<string, unknown>;
    expect([router["dynamic"], router["private"], Object.keys(router["handover"] as object).length > 0]).toEqual([undefined, undefined, true]);
  });
  afterAll(async () => {
    await h?.stopAll();
    if (h !== undefined) removeHarnessDir(h);
  });

  test.each(PAYS)("AC-1／AC-2／AC-3（%s）: 標準クライアントが URL と Bearer だけで 402 → 署名 1 回 → 200 で上流用の署名。そのヘッダで上流が 200 と領収（payer = Router の送信鍵）。Router の有料の送出は 0 回", async (pay) => {
    const before = await h.externalCalls();
    const urlsBefore = h.provider.seen.urls.length;
    const began = Date.now();
    const b = await buy(h, pay);
    orders.push(b.order);
    issued.push({ paymentId: b.paymentId, value: b.header.value });
    const c = b.client;

    // 通信: 402 → Bearer 付きの再送 → 200。署名は 1 回。最初の要求は支払いヘッダを持たない。
    expect(c.exchanges.map((e) => e.status)).toEqual([402, 200]);
    expect(c.signed).toHaveLength(1);
    expect(c.exchanges[0]!.sent["payment-signature"]).toBeUndefined();
    expect(c.exchanges[1]!.sent["authorization"]).toBe(`Bearer ${ALICE.token}`);

    // 402: 実物の library で decode できる。`resource.url` は注文の値も上流の URL も含まない。requirements は 8 項目（`extra` は name・version）だけ。
    const required = decodePaymentRequiredHeader(c.exchanges[0]!.received["payment-required"]!) as unknown as { x402Version: number; resource: { url: string }; accepts: Record<string, unknown>[] };
    expect(required.x402Version).toBe(2);
    expect(required.resource.url).toBe(`${CANONICAL_BASE_URL}/x402/v1/handover/${pay}`);
    expect(required.accepts).toHaveLength(1);
    const accepted = required.accepts[0]!;
    expect(Object.keys(accepted).sort()).toEqual(["amount", "asset", "extra", "maxTimeoutSeconds", "network", "payTo", "scheme"]);
    expect(Object.keys(accepted["extra"] as object).sort()).toEqual(["name", "version"]);
    expect(accepted).toMatchObject({ scheme: "exact", network: NETWORK, asset: ASSET_OF[pay], amount: ORDER_AMOUNT });
    if (pay === "usdc") expect(accepted["payTo"]).toBe(HANDOVER_PAY_TO);
    else expect(String(accepted["payTo"]).toLowerCase()).not.toBe(HANDOVER_PAY_TO.toLowerCase());
    expect(JSON.stringify(required.resource)).not.toContain(b.order);
    expect(JSON.stringify(required.accepts)).not.toMatch(/quoteId|paymentId|requestId|challengeNonce|routeBinding|entry/);

    // 署名はクライアントが作ったまま（受取先・額はこの注文のもの。nonce は乱数）。
    const sent = JSON.parse(Buffer.from(b.sentCredential, "base64").toString("utf8")) as { payload: { authorization: Authorization } };
    expect(sent.payload.authorization.to.toLowerCase()).toBe(String(accepted["payTo"]).toLowerCase());
    expect(sent.payload.authorization.value).toBe(ORDER_AMOUNT);
    expect(sent.payload.authorization.from).toBe(c.account.address);
    expect(String(c.signed[0]!["nonce"])).toBe(sent.payload.authorization.nonce);

    // 200: 上流用の署名と、その宛先・期限。`PAYMENT-RESPONSE` は受信の領収（payer = 買い手）。
    expect(b.header.name).toBe("PAYMENT-SIGNATURE");
    expect(b.header.value).toMatch(/^[\x21-\x7e]{1,3072}$/);
    expect(b.body["upstream"]).toEqual({ url: UPSTREAM, method: "GET" });
    expect(typeof b.body["expiresAt"]).toBe("number");
    expect(b.body["expiresAt"] as number).toBeGreaterThan(Date.now());
    expect(Array.isArray(b.body["disclosures"]) && (b.body["disclosures"] as unknown[]).length > 0).toBe(true);
    const receipt = decodePaymentResponseHeader(c.exchanges[1]!.received["payment-response"]!) as unknown as Record<string, unknown>;
    expect(receipt).toMatchObject({ success: true, network: NETWORK, payer: c.account.address });
    expect(c.exchanges[1]!.received["x-router-payment-id"]).toBe(b.paymentId);
    expect(c.exchanges[1]!.received["payment-required"]).toBeUndefined();

    // journal: 結び付け → `source_pending` → （verify）→ 予算の予約 → settle →（zUSDC は release）→ 発行の予約 → 発行の記録（→ zUSDC は complete の報告）。
    expect(eventsOf(h, b.paymentId)).toEqual(
      pay === "usdc"
        ? ["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_settled", "handover_issuance_reserved", "handover_authorization", "handover_issued"]
        : ["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_settled", "source_released", "handover_issuance_reserved", "handover_authorization", "handover_issued", "source_completed"],
    );
    const issuedRow = h.journal().find((row) => row.paymentId === b.paymentId && row.event === "handover_issued")!;
    expect(issuedRow.patch).toMatchObject({ headerName: "PAYMENT-SIGNATURE", headerSha256: createHash("sha256").update(b.header.value, "utf8").digest("hex"), expiresAtMs: b.body["expiresAt"] });

    // 受信の側: USDC は facilitator の verify・settle が 1 回ずつ、zUSDC は Coordinator の注文 1 つに各操作が 1 回ずつ（complete = delivered）。
    const afterBuy = await h.externalCalls();
    if (pay === "usdc") {
      expect([afterBuy.verify - before.verify, afterBuy.settle - before.settle, afterBuy.coordinator - before.coordinator]).toEqual([1, 1, 0]);
    } else {
      const created = h.journal().find((row) => row.paymentId === b.paymentId && row.event === "created")!;
      const orderId = String((created.patch["source"] as { offer: { extra: { challengeNonce: string } } }).offer.extra.challengeNonce);
      expect((await h.coordinatorCalls()).byOrder[orderId]).toEqual({ create: 1, verify: 1, bind: 1, submit: 1, reconcile: 1, release: 1, complete: 1 });
      expect([afterBuy.verify - before.verify, afterBuy.settle - before.settle]).toEqual([0, 0]);
    }

    // AC-3: Router が上流へ送ったのは未払いの価格の確認だけ（注文の作成・読み直し 1 回目・読み直し 2 回目 = 3 回）。有料の送出は 0 回。
    expect(afterBuy.challenges - before.challenges).toBe(3);
    expect(afterBuy.payments - before.payments).toBe(0);
    expect(h.provider.seen.urls.slice(urlsBefore)).toEqual([UPSTREAM, UPSTREAM, UPSTREAM]);
    expect(h.provider.seen.requests.every((request) => request.method === "GET" && request.body === "")).toBe(true);

    // AC-2: 受け取ったヘッダを付けた通常の HTTP 要求（Router を通らない）で、上流が 200 と領収。payer は Router の送信鍵。
    const unpaid = await requestProvider(h, UPSTREAM_PATH);
    expect(unpaid.status).toBe(402);
    const paid = await requestProvider(h, UPSTREAM_PATH, b.header);
    expect(paid.status).toBe(200);
    expect(JSON.parse(paid.body)).toMatchObject({ ok: true });
    const upstreamReceipt = decodePaymentResponseHeader(String(paid.headers["payment-response"])) as unknown as Record<string, unknown>;
    expect(upstreamReceipt).toMatchObject({ success: true, network: NETWORK });
    expect(getAddress(String(upstreamReceipt["payer"]))).toBe(getAddress(h.signer));
    expect(getAddress(h.signer)).not.toBe(getAddress(c.account.address));
    // 上流が受け取った有料の要求は、試験が送ったこの 1 件だけ。その署名は Router の送信鍵の本物の EIP-3009 の署名で、期限は 200 の `expiresAt`。
    const afterPaid = await h.externalCalls();
    expect(afterPaid.payments - before.payments).toBe(1);
    const authorization = await expectGenuineUpstreamPayment(h.provider.seen.payments.at(-1), h.signer);
    expect(Number(authorization.validBefore) * 1000).toBe(b.body["expiresAt"]);
    expect(Number(authorization.validBefore) * 1000).toBeGreaterThanOrEqual(began + 20_000);
  });

  test.each(PAYS)("取り直し（%s）: 同じ URL への支払いの無い GET・同じ credential の再送は同じ値を返し、発行は増えない。別の principal・別の値・識別子だけでは読めない", async (pay) => {
    const b = await buy(h, pay);
    orders.push(b.order);
    issued.push({ paymentId: b.paymentId, value: b.header.value });
    const before = await h.externalCalls();
    const rowsBefore = h.journal().length;
    const filesBefore = vaultFiles(h);

    // 支払いの無い GET（200 を受け取り損ねた買い手）: 同じ値。402 ではない。
    const again = await get(b.url, principalHeaders(ALICE));
    expect([again.status, again.json["paymentId"], (again.json["header"] as { value: string }).value]).toEqual([200, b.paymentId, b.header.value]);
    noChallenge(again);
    expect(again.json["expiresAt"]).toBe(b.body["expiresAt"]);
    // 同じ credential の再送: 同じ値。
    const resent = await get(b.url, { ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": b.sentCredential });
    expect([resent.status, (resent.json["header"] as { value: string }).value]).toEqual([200, b.header.value]);
    noChallenge(resent);
    // 違う credential（同じ買い手の別の署名）は 409 で、外へ送られない。
    const accepted = (JSON.parse(Buffer.from(b.sentCredential, "base64").toString("utf8")) as { accepted: Accepted }).accepted;
    const other = await get(b.url, { ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": envelope(accepted, await signFor(b.client.account, accepted)) });
    expect([other.status, other.json["error"]]).toEqual([409, "credential_conflict"]);
    noChallenge(other);
    expect(other.text).not.toContain(b.header.value);

    // 別の principal が同じ credential を同じ URL に出す・別の値に出す: 引けない（固定の 404。challenge なし）。
    const asBob = await get(b.url, { ...principalHeaders(BOB), "PAYMENT-SIGNATURE": b.sentCredential });
    const otherValue = await get(orderUrl(h, pay, freshOrder(), UPSTREAM), { ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": b.sentCredential });
    for (const reply of [asBob, otherValue]) {
      expect([reply.status, reply.text]).toEqual([404, JSON.stringify({ error: "not_found" })]);
      noChallenge(reply);
    }
    // 状態の参照（`GET /v1/purchases/{id}`）: 正しい値でだけ読め、署名の値は載らない。別の値・値なし・別の principal は存在しない購入と同じ 404。
    const statusUrl = `${h.router.baseUrl}/v1/purchases/${b.paymentId}`;
    const status = await get(statusUrl, { ...principalHeaders(ALICE), "x-router-owner-key": b.order });
    expect([status.status, status.json["status"]]).toEqual([200, "credential_issued"]);
    expect(status.text).not.toContain(b.header.value);
    expect(status.text).not.toContain(b.order);
    const missing = await get(`${h.router.baseUrl}/v1/purchases/no-such-payment`, principalHeaders(ALICE));
    expect(missing.status).toBe(404);
    for (const headers of [principalHeaders(ALICE), { ...principalHeaders(ALICE), "x-router-owner-key": freshOrder() }, { ...principalHeaders(BOB), "x-router-owner-key": b.order }, principalHeaders(BOB)]) {
      const refused = await get(statusUrl, headers);
      expect([refused.status, refused.text]).toEqual([404, missing.text]);
    }

    // ここまで: 発行は増えず（行も保管のファイルも同じ）、外への呼び出しも 0 回（上流の読み取りも再署名もしない）。
    expect(h.journal().length).toBe(rowsBefore);
    expect(vaultFiles(h)).toEqual(filesBefore);
    expect(await h.externalCalls()).toEqual(before);
    expect(h.journal().filter((row) => row.paymentId === b.paymentId && (row.event === "handover_issued" || row.event === "handover_issuance_reserved")).map((row) => row.event)).toEqual(["handover_issuance_reserved", "handover_issued"]);

    // 別の principal の、支払いの無い GET: 存在しない値と同じ（その principal 自身の新しい注文の 402。署名の値も購入の識別子も見えない）。
    const bobOpen = await get(b.url, principalHeaders(BOB));
    expect(bobOpen.status).toBe(402);
    expect(bobOpen.text).not.toContain(b.header.value);
    expect(bobOpen.text).not.toContain(b.paymentId);
    expect(bobOpen.headers.get("x-router-payment-id")).toBeNull();
    // 取り直した値でも上流は通る（同じ署名）。
    const paid = await requestProvider(h, UPSTREAM_PATH, again.json["header"] as { name: string; value: string });
    expect(paid.status).toBe(200);
    await expectGenuineUpstreamPayment(h.provider.seen.payments.at(-1), h.signer);
  });

  test.each(PAYS)("開いた注文（%s）: 402 を見せた後の、支払いの無い再 GET は 409 `order_open`（402 ではない。offer を再び見せない）。値は同じで `pay`・上流が違えば 409 `order_mismatch`", async (pay) => {
    const order = freshOrder();
    orders.push(order);
    const before = await h.externalCalls();
    const accepted = await openOrder(h, pay, order);
    const afterOpen = await h.externalCalls();
    expect(afterOpen.challenges - before.challenges).toBe(1);
    const again = await get(orderUrl(h, pay, order, UPSTREAM), principalHeaders(ALICE));
    expect([again.status, again.json["error"]]).toEqual([409, "order_open"]);
    noChallenge(again);
    expect(again.text).not.toContain(accepted.payTo);
    const otherPay = await get(orderUrl(h, pay === "usdc" ? "zusdc" : "usdc", order, UPSTREAM), principalHeaders(ALICE));
    const otherUpstream = await get(orderUrl(h, pay, order, "https://provider.test/v1/other"), principalHeaders(ALICE));
    for (const reply of [otherPay, otherUpstream]) {
      expect([reply.status, reply.json]).toEqual([409, { error: "order_mismatch" }]);
      noChallenge(reply);
    }
    // 何も作らず、外へも送らない。未払いの注文は journal に行を持たない。
    expect(await h.externalCalls()).toEqual(afterOpen);
    // その後に届いた最初の credential は普通に買える（開いた注文は生きている）。
    const bought = await present(h, pay, order, envelope(accepted, await signFor(privateKeyToAccount(generatePrivateKey()), accepted)));
    expect([bought.status, bought.json["status"]]).toEqual([200, "credential_issued"]);
    issued.push({ paymentId: String(bought.json["paymentId"]), value: (bought.json["header"] as { value: string }).value });
  });

  test("AC-12: 署名の値は保管のファイルと 200 の本文にだけある。注文の値は disk にも記録にも無い。上流の宛先は記録（stdout・stderr）のどの行にも無い", async () => {
    expect(issued.length).toBeGreaterThanOrEqual(6);
    expect(orders.length).toBeGreaterThanOrEqual(6);
    // 止めてから走査する（書き出しの途中を読まない）。
    await h.stopRouter();
    const logs = h.logs();
    expect(logs).toContain("router drain: complete");
    const files = filesUnder(h.dir);
    expect(files.map((file) => file.file)).toEqual(expect.arrayContaining(["journal.ndjson", "router.config.json"]));
    for (const { paymentId, value } of issued) {
      // 値そのものと、値の中身（署名の hex）。
      const signature = (JSON.parse(Buffer.from(value, "base64").toString("utf8")) as { payload: { signature: string } }).payload.signature;
      expect(files.filter((file) => file.text.includes(value)).map((file) => file.file)).toEqual([`vault/${paymentId}.json`]);
      for (const needle of [signature, signature.slice(2)]) {
        expect(files.filter((file) => file.text.includes(needle)).map((file) => file.file), "signature").toEqual([]);
      }
      expect(logs.includes(value) || logs.includes(signature.slice(2))).toBe(false);
    }
    // 保管: 0700 のディレクトリに、購入ごとの 0600 のファイルだけ（一時ファイルは残っていない）。
    expect(vaultFiles(h)).toEqual(issued.map((entry) => `${entry.paymentId}.json`).sort());
    for (const order of orders) {
      expect(files.filter((file) => file.text.includes(order)).map((file) => file.file), "order value on disk").toEqual([]);
      expect(logs.includes(order)).toBe(false);
    }
    const target = Buffer.from(UPSTREAM, "utf8").toString("base64url");
    for (const needle of [UPSTREAM, target, "provider.test", "/v1/paid", "symbol=ETH"]) expect(logs.includes(needle), needle).toBe(false);
    // 買い手の credential（受信の署名）も journal・記録に無い（digest だけ）。
    expect(readFileSync(h.journalPath, "utf8")).not.toMatch(/"signature"/);
  });
});

/* ──────────────────────────────────────────────────────────────────────────────
 * B. 既存の入口（静的・動的）と同じ Router: 入口をまたがない（AC-4）
 * ────────────────────────────────────────────────────────────────────────────── */

describe("B. 既存の入口（静的 x402・`subetha-exact` の静的 route・動的）と同じ Router（AC-4）", () => {
  let h: HandoverHarness;
  beforeAll(async () => {
    h = await startHandoverHarness({ tls: TLS, entries: true });
  });
  afterAll(async () => {
    await h?.stopAll();
    if (h !== undefined) removeHarnessDir(h);
  });

  const quote = async (body: Record<string, unknown>): Promise<{ quoteId: string; paymentId: string; ownerKey?: string; source: { offer: Accepted & { extra: Record<string, unknown> & { challengeNonce: string; expiresAt: number; name: string; version: string } } } }> => {
    const response = await fetch(`${h.router.baseUrl}/v1/quotes`, { method: "POST", headers: { ...principalHeaders(ALICE), "content-type": "application/json" }, body: JSON.stringify(body) });
    const json = (await response.json()) as never;
    expect([response.status, JSON.stringify(json).slice(0, 200)]).toEqual([200, JSON.stringify(json).slice(0, 200)]);
    return json;
  };
  /** 既存の入口の購入（R3）。`credential` は `X-PAYMENT` の値。 */
  const purchaseExisting = (routeId: string, quoted: { quoteId: string; ownerKey?: string }, requestId: string, credential: string): Promise<Reply> =>
    get(`${h.router.baseUrl}/v1/routes/${routeId}/resource`, {
      ...principalHeaders(ALICE),
      "x-router-quote-id": quoted.quoteId,
      "x-router-request-id": requestId,
      "x-router-approval": quoted.quoteId,
      "x-payment": credential,
      ...(quoted.ownerKey === undefined ? {} : { "x-router-owner-key": quoted.ownerKey }),
    });
  const decodeCredential = (credential: string): { accepted: Record<string, unknown>; payload: { challengeNonce: string; authorization: Authorization; signature: string } } => JSON.parse(Buffer.from(credential, "base64").toString("utf8")) as never;

  test.each(PAYS)("実合成（静的・動的あり）でも %s で買え、受け取ったヘッダで上流が通る", async (pay) => {
    const before = await h.externalCalls();
    const b = await buy(h, pay);
    const paid = await requestProvider(h, UPSTREAM_PATH, b.header);
    expect(paid.status).toBe(200);
    expect(getAddress(String((decodePaymentResponseHeader(String(paid.headers["payment-response"])) as unknown as { payer: string }).payer))).toBe(getAddress(h.signer));
    const after = await h.externalCalls();
    expect([after.challenges - before.challenges, after.payments - before.payments]).toEqual([3, 1]);
    await expectGenuineUpstreamPayment(h.provider.seen.payments.at(-1), h.signer);
  });

  test("既存の入口の authorization → この口（USDC）: 静的・動的の quote のための本物の署名を、この口の同額の注文の `accepted` に載せ替えても、手元で断られる（外への呼び出し 0 回）", async () => {
    const payer = createX402Payer(generatePrivateKey());
    // 静的 route の quote（同額 2000）と、動的の quote（上流 1000 + 手数料 1000 = 2000）。どちらも本物の署名。
    const staticQuote = await quote({ routeId: STATIC_ROUTE, requestId: `req-${freshOrder().slice(0, 12)}` });
    const dynamicQuote = await quote({ routeId: DYNAMIC_PROFILE, requestId: `req-${freshOrder().slice(0, 12)}`, upstream: { url: UPSTREAM } });
    expect([staticQuote.source.offer.amount, staticQuote.source.offer.payTo, dynamicQuote.source.offer.amount, dynamicQuote.source.offer.payTo]).toEqual([ORDER_AMOUNT, STATIC_PAY_TO, ORDER_AMOUNT, DYNAMIC_PAY_TO]);
    const order = freshOrder();
    const accepted = await openOrder(h, "usdc", order);
    expect([accepted.amount, accepted.payTo]).toEqual([ORDER_AMOUNT, HANDOVER_PAY_TO]);
    const before = await h.externalCalls();
    const rowsBefore = h.journal().length;
    for (const [name, quoted] of [["static", staticQuote], ["dynamic", dynamicQuote]] as const) {
      const real = decodeCredential(await payer.credentialFor(quoted.source.offer as never, CHAIN_ID));
      expect(real.payload.authorization.to.toLowerCase()).toBe(quoted.source.offer.payTo.toLowerCase());
      // authorization と署名はそのまま。包み（`accepted`）だけをこの口の注文のものに。
      const reply = await present(h, "usdc", order, envelope(accepted, real.payload));
      expect([name, reply.status, reply.json["error"], reply.json["reason"]]).toEqual([name, 409, "payment_not_accepted", "offer_mismatch"]);
      noChallenge(reply);
      // 元の `accepted`（既存の入口の offer）のまま出しても同じ（`accepted` の照合で落ちる）。
      const raw = await present(h, "usdc", order, envelope(quoted.source.offer, real.payload));
      expect([name, raw.status, raw.json["error"]]).toEqual([name, 409, "payment_not_accepted"]);
      noChallenge(raw);
    }
    expect(await h.externalCalls()).toEqual(before);
    // 結び付いていない（注文は開いたまま、journal に行は増えていない）。
    expect(h.journal().length).toBe(rowsBefore);
    expect((await get(orderUrl(h, "usdc", order, UPSTREAM), principalHeaders(ALICE))).json["error"]).toBe("order_open");
  });

  test("既存の入口の authorization → この口（zUSDC）: `subetha-exact` の静的 route の注文のための本物の署名を、この口の同額の注文に載せ替えても、手元で断られる（外への呼び出し 0 回）", async () => {
    const payer = createX402Payer(generatePrivateKey());
    const exactQuote = await quote({ routeId: EXACT_ROUTE, requestId: `req-${freshOrder().slice(0, 12)}` });
    expect(exactQuote.source.offer.amount).toBe(ORDER_AMOUNT);
    const order = freshOrder();
    const accepted = await openOrder(h, "zusdc", order);
    expect(accepted.amount).toBe(ORDER_AMOUNT);
    expect(accepted.payTo.toLowerCase()).not.toBe(exactQuote.source.offer.payTo.toLowerCase());
    const before = await h.externalCalls();
    const real = decodeCredential(await payer.credentialFor(exactQuote.source.offer as never, CHAIN_ID));
    const reply = await present(h, "zusdc", order, envelope(accepted, real.payload));
    expect([reply.status, reply.json["error"]]).toEqual([409, "payment_not_accepted"]);
    noChallenge(reply);
    expect(await h.externalCalls()).toEqual(before);
  });

  test("この口の authorization → 既存の入口: この口の注文のための本物の署名を、静的 x402 の購入・動的の購入の包みに載せ替えても、adapter の preflight で断られる（facilitator・Coordinator・上流への呼び出し 0 回）", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const order = freshOrder();
    const accepted = await openOrder(h, "usdc", order);
    const staticQuote = await quote({ routeId: STATIC_ROUTE, requestId: "req-cross-static" });
    const dynamicQuote = await quote({ routeId: DYNAMIC_PROFILE, requestId: "req-cross-dynamic", upstream: { url: UPSTREAM } });
    expect(typeof dynamicQuote.ownerKey).toBe("string");
    const before = await h.externalCalls();
    const rowsBefore = h.journal().length;
    for (const [routeId, quoted, requestId] of [[STATIC_ROUTE, staticQuote, "req-cross-static"], [DYNAMIC_PROFILE, dynamicQuote, "req-cross-dynamic"]] as const) {
      const offer = quoted.source.offer;
      // この口の注文の受取先・額への本物の署名（まだどこにも出していない。facilitator に届けば通る署名）。nonce と期限は相手の quote に合わせる（`to` だけが違う形）。
      const signed = await signFor(account, accepted, { nonce: offer.extra.challengeNonce, validBefore: Math.min(offer.extra.expiresAt, nowSeconds() + 100) });
      expect([signed.authorization.to, signed.authorization.value, offer.amount]).toEqual([getAddress(HANDOVER_PAY_TO), ORDER_AMOUNT, ORDER_AMOUNT]);
      const credential = Buffer.from(JSON.stringify({ x402Version: 2, accepted: offer, payload: { challengeNonce: offer.extra.challengeNonce, authorization: signed.authorization, signature: signed.signature } }), "utf8").toString("base64");
      const reply = await purchaseExisting(routeId, quoted, requestId, credential);
      expect([routeId, reply.status === 200, reply.json["status"]]).toEqual([routeId, false, "rejected"]);
      expect([routeId, reply.json["error"] ?? reply.json["code"]]).toEqual([routeId, routeId === STATIC_ROUTE ? "offer_mismatch" : "credential_mismatch"]);
    }
    expect(await h.externalCalls()).toEqual(before);
    expect(h.journal().slice(rowsBefore).some((row) => row.event === "source_pending" || row.event === "source_settled")).toBe(false);

    // 対照: 同じ静的 route の新しい quote に、その quote のための本物の署名を出せば、facilitator まで進む（上の拒否は包みの形のせいではない）。
    const control = await quote({ routeId: STATIC_ROUTE, requestId: "req-cross-control" });
    const genuine = await createX402Payer(generatePrivateKey()).credentialFor(control.source.offer as never, CHAIN_ID);
    const ok = await purchaseExisting(STATIC_ROUTE, control, "req-cross-control", genuine);
    expect(ok.status).toBe(200);
    const after = await h.externalCalls();
    expect([after.verify - before.verify, after.settle - before.settle]).toEqual([1, 1]);
    // この口の注文は開いたまま（何も結び付いていない）。
    expect((await get(orderUrl(h, "usdc", order, UPSTREAM), principalHeaders(ALICE))).json["error"]).toBe("order_open");
  });

  test("資産またぎ: USDC の注文の署名を zUSDC の注文に、zUSDC の注文の署名を USDC の注文に持ち込んでも通らない（外への呼び出し 0 回）", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const usdcOrder = freshOrder();
    const zusdcOrder = freshOrder();
    const usdc = await openOrder(h, "usdc", usdcOrder);
    const zusdc = await openOrder(h, "zusdc", zusdcOrder);
    expect([usdc.amount, zusdc.amount]).toEqual([ORDER_AMOUNT, ORDER_AMOUNT]);
    const forUsdc = await signFor(account, usdc);
    const forZusdc = await signFor(account, zusdc);
    const before = await h.externalCalls();
    const attempts: [Pay, string, string][] = [
      // 署名はそのまま、包みを相手の注文のものに。
      ["zusdc", zusdcOrder, envelope(zusdc, forUsdc)],
      ["usdc", usdcOrder, envelope(usdc, forZusdc)],
      // 包みも元のまま（相手の資産の offer）。
      ["zusdc", zusdcOrder, envelope(usdc, forUsdc)],
      ["usdc", usdcOrder, envelope(zusdc, forZusdc)],
    ];
    for (const [pay, order, header] of attempts) {
      const reply = await present(h, pay, order, header);
      expect([pay, reply.status, reply.json["error"]]).toEqual([pay, 409, "payment_not_accepted"]);
      noChallenge(reply);
    }
    // 注文の値はそのまま、`pay` だけを相手の資産にした URL に出す: 値の注文と `pay` が合わない（409 `order_mismatch`）。
    const crossedUrl = await present(h, "zusdc", usdcOrder, envelope(usdc, forUsdc));
    expect([crossedUrl.status, crossedUrl.json["error"]]).toEqual([409, "order_mismatch"]);
    noChallenge(crossedUrl);
    expect(await h.externalCalls()).toEqual(before);
    // どちらの注文も、自分の署名でなら買える。
    for (const [pay, order, header] of [["usdc", usdcOrder, envelope(usdc, forUsdc)], ["zusdc", zusdcOrder, envelope(zusdc, forZusdc)]] as const) {
      const bought = await present(h, pay, order, header);
      expect([pay, bought.status, bought.json["status"]]).toEqual([pay, 200, "credential_issued"]);
    }
  });

  test("zUSDC の注文どうし: ある注文の署名を、額が同じ別の注文に持ち込んでも通らない（受取先は注文ごと。外への呼び出し 0 回）", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const orderA = freshOrder();
    const orderB = freshOrder();
    const a = await openOrder(h, "zusdc", orderA);
    const b = await openOrder(h, "zusdc", orderB);
    expect([a.amount, b.amount, a.payTo.toLowerCase() === b.payTo.toLowerCase()]).toEqual([ORDER_AMOUNT, ORDER_AMOUNT, false]);
    const forA = await signFor(account, a);
    const before = await h.externalCalls();
    for (const header of [envelope(b, forA), envelope(a, forA)]) {
      const reply = await present(h, "zusdc", orderB, header);
      expect([reply.status, reply.json["error"]]).toEqual([409, "payment_not_accepted"]);
      noChallenge(reply);
    }
    expect(await h.externalCalls()).toEqual(before);
    // A 自身には通る。その後に B へ出しても通らない。
    const bought = await present(h, "zusdc", orderA, envelope(a, forA));
    expect([bought.status, bought.json["status"]]).toEqual([200, "credential_issued"]);
    const afterBuy = await h.externalCalls();
    const late = await present(h, "zusdc", orderB, envelope(b, forA));
    expect([late.status, late.json["error"]]).toEqual([409, "payment_not_accepted"]);
    expect(await h.externalCalls()).toEqual(afterBuy);
  });

  test("USDC の注文どうし: 額違い・値を知らない・principal 違いは通らない。A の署名を B の `accepted`・値・principal で同額の B に出すと B として通り（保証しないこと）、その後 A は同じ支払いから発行されない", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const orderA = freshOrder();
    const orderB = freshOrder();
    const a = await openOrder(h, "usdc", orderA, ALICE);
    const b = await openOrder(h, "usdc", orderB, BOB);
    // 額の違う注文 C（上流の額を一時的に変えて作る）。
    h.provider.state.accepts = [standardAccept({ amount: "1500" })];
    const orderC = freshOrder();
    const c = await openOrder(h, "usdc", orderC, ALICE);
    h.provider.state.accepts = [standardAccept({ amount: UPSTREAM_AMOUNT })];
    expect([a.amount, b.amount, c.amount, a.payTo, b.payTo, c.payTo]).toEqual([ORDER_AMOUNT, ORDER_AMOUNT, "2500", HANDOVER_PAY_TO, HANDOVER_PAY_TO, HANDOVER_PAY_TO]);
    const forA = await signFor(account, a);
    const before = await h.externalCalls();

    // 額の違う注文に（包みを C のものにしても、A のままでも）。
    for (const header of [envelope(c, forA), envelope(a, forA)]) {
      const reply = await present(h, "usdc", orderC, header, ALICE);
      expect([reply.status, reply.json["error"]]).toEqual([409, "payment_not_accepted"]);
      noChallenge(reply);
    }
    // B の値を知らずに（別の値で）・B の principal でない認証で（alice が B の値に）: 引けない。
    const unknownValue = await present(h, "usdc", freshOrder(), envelope(b, forA), BOB);
    const wrongPrincipal = await present(h, "usdc", orderB, envelope(b, forA), ALICE);
    for (const reply of [unknownValue, wrongPrincipal]) {
      expect([reply.status, reply.text]).toEqual([404, JSON.stringify({ error: "not_found" })]);
      noChallenge(reply);
    }
    expect(await h.externalCalls()).toEqual(before);

    // 保証しないこと（FR-H4・D-8）: A の authorization と署名をそのまま、B の `accepted`・B の値・B の principal で B に出すと、B として通る。
    const asB = await present(h, "usdc", orderB, envelope(b, forA), BOB);
    expect([asB.status, asB.json["status"]]).toEqual([200, "credential_issued"]);
    const paymentB = String(asB.json["paymentId"]);
    const afterB = await h.externalCalls();
    expect([afterB.verify - before.verify, afterB.settle - before.settle]).toEqual([1, 1]);
    const filesAfterB = vaultFiles(h);
    expect(filesAfterB).toContain(`${paymentB}.json`);

    // その後 A に同じ署名を出しても、発行は起きない（その支払いからの発行は合わせて 1 件）。settle は増えない。
    const asA = await present(h, "usdc", orderA, envelope(a, forA), ALICE);
    expect(asA.status).toBe(409);
    noChallenge(asA);
    expect(asA.json).not.toHaveProperty("header");
    const paymentA = String(asA.json["paymentId"]);
    expect(paymentA).not.toBe(paymentB);
    const afterA = await h.externalCalls();
    expect(afterA.settle).toBe(afterB.settle);
    expect(eventsOf(h, paymentA).filter((event) => event === "handover_issuance_reserved" || event === "handover_issued" || event === "source_settled")).toEqual([]);
    expect(vaultFiles(h)).toEqual(filesAfterB);
    // A の取り直しも署名を返さない。B の取り直しは同じ値。
    const retryA = await get(orderUrl(h, "usdc", orderA, UPSTREAM), principalHeaders(ALICE));
    expect(retryA.status).toBe(409);
    expect(retryA.json).not.toHaveProperty("header");
    const retryB = await get(orderUrl(h, "usdc", orderB, UPSTREAM), principalHeaders(BOB));
    expect([retryB.status, (retryB.json["header"] as { value: string }).value]).toEqual([200, (asB.json["header"] as { value: string }).value]);
    // この支払い（同じ authorization の nonce）からの発行の記録は 1 件だけ。
    const identities = h.journal().filter((row) => row.event === "handover_issuance_reserved" && String(row.patch["inboundIdentity"]).toLowerCase().endsWith(forA.authorization.nonce.toLowerCase()));
    expect(identities.map((row) => row.paymentId)).toEqual([paymentB]);
  });
});

/* ──────────────────────────────────────────────────────────────────────────────
 * C. 402 を受けてから署名までを遅らせた買い手（AC-1 の後半）
 * ────────────────────────────────────────────────────────────────────────────── */

describe("C. 遅れた署名（`acceptBy` の内と外）", () => {
  const ACCEPT_SECONDS = 4;
  let h: HandoverHarness;
  beforeAll(async () => {
    h = await startHandoverHarness({ tls: TLS, acceptSeconds: ACCEPT_SECONDS });
  });
  afterAll(async () => {
    await h?.stopAll();
    if (h !== undefined) removeHarnessDir(h);
  });

  test.each(PAYS)("%s: `acceptBy` の後に署名した credential は転送されずに断られ（verify 0 回・challenge なし・2 つ目の署名なし）、内側なら買える", async (pay) => {
    // 外側: 402 の後、`acceptBy` を過ぎてから署名する。
    const before = await h.externalCalls();
    const coordinatorBefore = (await h.coordinatorCalls()).byRoute;
    const late = standardClient(pay, { signDelayMs: ACCEPT_SECONDS * 1000 + 600 });
    const lateOrder = freshOrder();
    const lateUrl = orderUrl(h, pay, lateOrder, UPSTREAM);
    const refused = await late.fetchWithPayment(lateUrl, { headers: principalHeaders(ALICE) });
    const body = (await refused.json()) as Record<string, unknown>;
    expect([refused.status, body["error"], body["reason"]]).toEqual([409, "payment_not_accepted", "order_expired"]);
    expect(refused.headers.get("payment-required")).toBeNull();
    expect(body).not.toHaveProperty("accepts");
    expect(body).not.toHaveProperty("header");
    expect(late.exchanges.map((e) => e.status)).toEqual([402, 409]);
    expect(late.signed).toHaveLength(1);
    // 署名は本物なので、その credential の `validBefore`（払われ得る上限）を示す。転送していないことも言う。
    const sent = JSON.parse(Buffer.from(late.exchanges[1]!.sent["payment-signature"]!, "base64").toString("utf8")) as { payload: { authorization: Authorization } };
    expect(body["presentedValidBefore"]).toBe(Number(sent.payload.authorization.validBefore));
    expect(String(body["note"])).toContain("did not forward this credential");
    // 外へ送っていない: 注文の作成の読み取り 1 回（zUSDC は Coordinator の注文の作成 1 回）だけ。verify・settle・読み直しは 0 回。
    const afterLate = await h.externalCalls();
    expect([afterLate.verify - before.verify, afterLate.settle - before.settle, afterLate.challenges - before.challenges, afterLate.payments - before.payments]).toEqual([0, 0, 1, 0]);
    expect(afterLate.coordinator - before.coordinator).toBe(pay === "zusdc" ? 1 : 0);
    if (pay === "zusdc") {
      const coordinatorAfter = (await h.coordinatorCalls()).byRoute;
      expect((coordinatorAfter["create"] ?? 0) - (coordinatorBefore["create"] ?? 0)).toBe(1);
      for (const route of ["verify", "bind", "submit", "release"]) expect([route, coordinatorAfter[route] ?? 0]).toEqual([route, coordinatorBefore[route] ?? 0]);
    }
    // 結び付いていない（journal に行は無い）。同じ credential の再送も同じ応答で、外へ送らない。
    const resent = await get(lateUrl, { ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": late.exchanges[1]!.sent["payment-signature"]! });
    expect([resent.status, resent.json["error"]]).toEqual([409, "payment_not_accepted"]);
    noChallenge(resent);
    expect(await h.externalCalls()).toEqual(afterLate);
    expect(h.journal().some((row) => row.paymentId === String(body["paymentId"]))).toBe(false);

    // 内側: すぐ署名する同じ種類の買い手は買える（`acceptBy` が近くても、受信の settle・release の後の発行は `issueBy` まで）。
    const b = await buy(h, pay);
    expect(b.client.signed).toHaveLength(1);
    const paid = await requestProvider(h, UPSTREAM_PATH, b.header);
    expect(paid.status).toBe(200);
    await expectGenuineUpstreamPayment(h.provider.seen.payments.at(-1), h.signer);
  });

  test("USDC: 注文の受信の期限（`acceptBy + maxTimeoutSeconds`）を超える `validBefore` は `acceptBy` の内側でも断られ、ちょうどの値は通る", async () => {
    const account = privateKeyToAccount(generatePrivateKey());
    const order = freshOrder();
    const opened = Date.now();
    const accepted = await openOrder(h, "usdc", order);
    // 受信の期限は `acceptBy` から決まる（402 を受けた時刻 + acceptSeconds + maxTimeoutSeconds の前後 1 秒）。journal には未払いの注文は無いので、402 の本文から読む。
    const reply = await get(orderUrl(h, "usdc", freshOrder(), UPSTREAM), principalHeaders(ALICE));
    expect(reply.status).toBe(402);
    const span = (reply.json["extensions"] as { subethaRouter: { deadlines: { acceptBy: number; offerExpiresAt: number } } }).subethaRouter.deadlines;
    expect(span.offerExpiresAt - Math.floor(span.acceptBy / 1000) * 1000).toBe(accepted.maxTimeoutSeconds * 1000);
    // この注文の受信の期限の上限（開いた時刻から）。
    const upper = Math.floor((opened + ACCEPT_SECONDS * 1000) / 1000) + accepted.maxTimeoutSeconds;
    const before = await h.externalCalls();
    const tooLate = await present(h, "usdc", order, envelope(accepted, await signFor(account, accepted, { validBefore: upper + 3 })));
    expect([tooLate.status, tooLate.json["error"], tooLate.json["reason"], tooLate.json["presentedValidBefore"]]).toEqual([409, "payment_not_accepted", "credential_mismatch", upper + 3]);
    noChallenge(tooLate);
    expect(await h.externalCalls()).toEqual(before);
    const inside = await present(h, "usdc", order, envelope(accepted, await signFor(account, accepted, { validBefore: upper })));
    expect([inside.status, inside.json["status"]]).toEqual([200, "credential_issued"]);
  });
});

/* ──────────────────────────────────────────────────────────────────────────────
 * D. 設定が無いとき、この口は存在しない（AC-13）
 * ────────────────────────────────────────────────────────────────────────────── */

describe("D. `handover` の節が無い構成（AC-13）", () => {
  let h: HandoverHarness;
  let withHandover: HandoverHarness;
  beforeAll(async () => {
    h = await startHandoverHarness({ tls: TLS, pays: [] });
    withHandover = await startHandoverHarness({ tls: TLS, pays: ["usdc"] });
  });
  afterAll(async () => {
    await Promise.all([h?.stopAll(), withHandover?.stopAll()]);
    for (const harness of [h, withHandover]) if (harness !== undefined) removeHarnessDir(harness);
  });

  test("この口のどのパスも今までの 404 で、注文も journal の行も作らず、外へも送らない。一覧は今までの組み立てと byte 単位で同じ", async () => {
    expect((h.document["router"] as Record<string, unknown>)["handover"]).toBeUndefined();
    const order = freshOrder();
    const target = Buffer.from(UPSTREAM, "utf8").toString("base64url");
    // 今までの 404（標準入口の分岐が返す、形の違うパスの固定の応答）。
    const reference = await get(`${h.router.baseUrl}/x402/v1/no-such-entry`, principalHeaders(ALICE));
    expect([reference.status, reference.text]).toEqual([404, JSON.stringify({ error: "not_found" })]);
    const account = privateKeyToAccount(generatePrivateKey());
    const header = envelope({ scheme: "exact", network: NETWORK, asset: USDC, amount: ORDER_AMOUNT, payTo: HANDOVER_PAY_TO, maxTimeoutSeconds: 120, extra: { name: "USDC", version: "2" } }, await signAuthorization(account, { asset: USDC, name: "USDC", version: "2", to: HANDOVER_PAY_TO, value: ORDER_AMOUNT }));
    for (const pathname of ["/x402/v1/handover", "/x402/v1/handover/usdc", `/x402/v1/handover/usdc/${order}/${target}`, `/x402/v1/handover/zusdc/${order}/${target}`]) {
      const plain = await get(`${h.router.baseUrl}${pathname}`, principalHeaders(ALICE));
      expect([pathname, plain.status, plain.text]).toEqual([pathname, 404, reference.text]);
      const paid = await get(`${h.router.baseUrl}${pathname}`, { ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": header });
      expect([pathname, paid.status, paid.text, paid.headers.get("payment-required")]).toEqual([pathname, 404, reference.text, null]);
    }
    // 実物のクライアントも 404 を受け取るだけで、署名しない。
    const c = standardClient("usdc");
    expect((await c.fetchWithPayment(`${h.router.baseUrl}/x402/v1/handover/usdc/${order}/${target}`, { headers: principalHeaders(ALICE) })).status).toBe(404);
    expect(c.signed).toHaveLength(0);
    expect(h.journal()).toEqual([]);
    expect(await h.externalCalls()).toEqual({ verify: 0, settle: 0, coordinator: 0, challenges: 0, payments: 0 });

    // 一覧: 今までの組み立て（`routeListBody`）と byte 単位で同じ。`handover` の項目は無い。
    const config = loadRuntimeConfig({ ...h.env }, (file) => readFileSync(file, "utf8"), { networks: TEST_NETWORKS });
    const listing = await get(`${h.router.baseUrl}/v1/routes`, principalHeaders(ALICE));
    expect(listing.status).toBe(200);
    expect(listing.text).toBe(JSON.stringify(routeListBody(config.router, CANONICAL_BASE_URL)));
    expect(listing.json).not.toHaveProperty("handover");
    // この口のある構成の一覧は、`handover` の 1 項目を除けば同じ。
    const other = await get(`${withHandover.router.baseUrl}/v1/routes`, principalHeaders(ALICE));
    const { handover, ...rest } = other.json;
    expect(handover).toBeDefined();
    expect(JSON.stringify(rest)).toBe(listing.text);
    // この口の無い構成は、journal に受取先の登録の行も書かない。ある構成は 1 行だけ。
    expect(withHandover.journal().map((row) => row.event)).toEqual(["handover_recipient_registered"]);
    // vault のディレクトリも作らない。
    expect(readdirSync(h.dir)).not.toContain("vault");
  });
});

describe("依存の向き", () => {
  test("この口のコードは `@x402/fetch` を import していない（実物のクライアントは試験の側だけ）。`src/` で import しているのは、基点からある送信 adapter の 4 つだけ", () => {
    const sources = filesUnder(path.resolve(import.meta.dirname, "../../src")).filter((file) => /\.(ts|mts|js|mjs)$/.test(file.file));
    expect(sources.length).toBeGreaterThan(50);
    const importers = sources.filter((file) => file.text.includes("@x402/fetch")).map((file) => file.file.split(path.sep).join("/")).sort();
    // 基点（`5b0aef4`）と同じ集合: 送信（x402）の adapter が上流の 402 を読む・署名するために使う。この口のために増えていない。
    expect(importers).toEqual(["adapters/outbound/x402-challenge.ts", "adapters/outbound/x402-dynamic.ts", "adapters/outbound/x402-svm.ts", "adapters/outbound/x402.ts"]);
    const own = sources.filter((file) => /handover|x402-issue/.test(file.file)).map((file) => file.file.split(path.sep).join("/")).sort();
    expect(own).toEqual(expect.arrayContaining(["adapters/outbound/x402-issue.ts", "core/handover-types.ts", "core/handover-vault.ts", "core/handover.ts", "http/handover-entry.ts"]));
    expect(own.filter((file) => importers.includes(file))).toEqual([]);
  });
});
