/**
 * 返金の運用者の口（`docs/refund-design.md` §7.1、タスク T-8）: loopback の専用の listener、token、5 つの経路、本文の上限。
 * core の口は stub（何が呼ばれたかだけを見る）。行の中身と判定は `refund-store.test.ts`・`refund-eligibility.test.ts`。
 */
import { afterEach, describe, expect, test } from "vitest";

import { parseRouterConfig } from "../../src/config.js";
import { REFUND_OPERATOR_BODY_MAX_BYTES, startRefundOperator, type RefundOperatorOptions, type RefundOperatorServer } from "../../src/http/refund-operator.js";

const TOKEN = "t".repeat(32);
const REFUND_ID = "11111111-2222-4333-8444-555555555555";

type Call = readonly [string, ...unknown[]];
const opened: RefundOperatorServer[] = [];

afterEach(async () => {
  while (opened.length > 0) await opened.pop()!.close();
});

function stub(calls: Call[], policy: "none" | "manual" = "manual", ok = true): RefundOperatorOptions["refunds"] {
  const result = ok ? { ok: true as const, refund: { refundId: REFUND_ID, state: "planned" } } : { ok: false as const, code: "wrong_state" as const };
  return {
    policy: () => policy,
    plan: async (request) => {
      calls.push(["plan", request]);
      return ok ? (result as never) : { ok: false, code: "payer_mismatch" };
    },
    signed: async (refundId) => {
      calls.push(["signed", refundId]);
      return result as never;
    },
    sent: async (refundId, txRef) => {
      calls.push(["sent", refundId, txRef]);
      return result as never;
    },
    cancel: async (refundId, evidence) => {
      calls.push(["cancel", refundId, evidence]);
      return result as never;
    },
    list: () => [{ refundId: REFUND_ID } as never],
    candidates: () => [{ inboundKey: "eip155:1|0xab", paymentIds: ["pay-1"], class: "R", notes: [], network: "eip155:1", asset: "0xa", payTo: "0xb" }],
  };
}

async function start(calls: Call[] = [], policy: "none" | "manual" = "manual", ok = true): Promise<string> {
  const server = await startRefundOperator({ refunds: stub(calls, policy, ok), token: TOKEN, port: 0 });
  opened.push(server);
  return `http://127.0.0.1:${server.port}`;
}

const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
const post = (base: string, path: string, body: unknown, headers: Record<string, string> = auth): Promise<Response> =>
  fetch(`${base}${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("立てる条件", () => {
  test("方針が manual でなければ立たない。token が 32 バイト未満でも立たない", async () => {
    await expect(startRefundOperator({ refunds: stub([], "none"), token: TOKEN, port: 0 })).rejects.toThrow(/manual/);
    await expect(startRefundOperator({ refunds: stub([]), token: "t".repeat(31), port: 0 })).rejects.toThrow(/32 bytes/);
    await expect(startRefundOperator({ refunds: stub([]), token: "", port: 0 })).rejects.toThrow(/32 bytes/);
  });
});

describe("認証", () => {
  test("token が無い・違う・形が違う要求は 401 で、core は呼ばれない。Origin の付いた要求は 403", async () => {
    const calls: Call[] = [];
    const base = await start(calls);
    for (const headers of [{}, { authorization: "Bearer nope" }, { authorization: `Bearer ${TOKEN}x` }, { authorization: TOKEN }, { authorization: `Basic ${TOKEN}` }] as Record<string, string>[]) {
      expect((await post(base, "/operator/refunds/signed", { refundId: REFUND_ID }, headers)).status).toBe(401);
      expect((await fetch(`${base}/operator/refunds/candidates`, { headers })).status).toBe(401);
    }
    expect((await post(base, "/operator/refunds/signed", { refundId: REFUND_ID }, { ...auth, origin: "https://evil.test" })).status).toBe(403);
    expect(calls).toEqual([]);
  });
});

describe("経路", () => {
  test("candidates は一覧と返金の記録を返す", async () => {
    const base = await start();
    const response = await fetch(`${base}/operator/refunds/candidates`, { headers: auth });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ candidates: [{ inboundKey: "eip155:1|0xab", paymentIds: ["pay-1"], class: "R", notes: [], network: "eip155:1", asset: "0xa", payTo: "0xb" }], refunds: [{ refundId: REFUND_ID }] });
  });

  test("plan・signed・sent・cancel は本文をそのまま core へ渡し、結果を返す", async () => {
    const calls: Call[] = [];
    const base = await start(calls);
    const plan = { inboundKey: "eip155:1|0xab", paymentId: "pay-1", to: "0xc", amount: "1", asset: "0xa", network: "eip155:1", reason: "not_sent", evidence: { inbound: {} } };
    const evidence = { notSettled: "x", cannotSettleLater: "y", block: { number: "1", hash: "0xab" } };
    expect((await post(base, "/operator/refunds/plan", plan)).status).toBe(200);
    expect(await (await post(base, "/operator/refunds/signed", { refundId: REFUND_ID })).json()).toEqual({ ok: true, refund: { refundId: REFUND_ID, state: "planned" } });
    expect((await post(base, "/operator/refunds/sent", { refundId: REFUND_ID, txRef: "0xdd" })).status).toBe(200);
    expect((await post(base, "/operator/refunds/cancel", { refundId: REFUND_ID })).status).toBe(200);
    expect((await post(base, "/operator/refunds/cancel", { refundId: REFUND_ID, evidence })).status).toBe(200);
    expect(calls).toEqual([["plan", plan], ["signed", REFUND_ID], ["sent", REFUND_ID, "0xdd"], ["cancel", REFUND_ID, undefined], ["cancel", REFUND_ID, evidence]]);
  });

  test("core が拒否したら 409 と固定の語", async () => {
    const base = await start([], "manual", false);
    const refused = await post(base, "/operator/refunds/plan", { inboundKey: "k" });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ ok: false, code: "payer_mismatch" });
    expect(await (await post(base, "/operator/refunds/signed", { refundId: REFUND_ID })).json()).toEqual({ ok: false, code: "wrong_state" });
  });

  test("知らない経路・method は 404。形の違う本文・知らない欄は 400 で、core は呼ばれない", async () => {
    const calls: Call[] = [];
    const base = await start(calls);
    expect((await fetch(`${base}/operator/refunds/plan`, { headers: auth })).status).toBe(404);
    expect((await post(base, "/operator/refunds/candidates", {})).status).toBe(404);
    expect((await post(base, "/operator/refunds/other", {})).status).toBe(404);
    expect((await fetch(`${base}/v1/routes`, { headers: auth })).status).toBe(404);
    for (const [path, body] of [
      ["/operator/refunds/plan", "not json"],
      ["/operator/refunds/plan", "[]"],
      ["/operator/refunds/plan", { inboundKey: "k", extra: 1 }],
      ["/operator/refunds/signed", {}],
      ["/operator/refunds/signed", { refundId: 1 }],
      ["/operator/refunds/signed", { refundId: REFUND_ID, txRef: "0x" }],
      ["/operator/refunds/sent", { txRef: "0x" }],
      ["/operator/refunds/cancel", { refundId: REFUND_ID, why: "x" }],
    ] as const) {
      expect((await post(base, path, body)).status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  test("本文は 16 KiB まで。超えたら 413 で、core は呼ばれない", async () => {
    const calls: Call[] = [];
    const base = await start(calls);
    const fits = JSON.stringify({ inboundKey: "k", reason: "" });
    const pad = (size: number): string => JSON.stringify({ inboundKey: "k", reason: "a".repeat(size - Buffer.byteLength(fits)) });
    expect(Buffer.byteLength(pad(REFUND_OPERATOR_BODY_MAX_BYTES))).toBe(REFUND_OPERATOR_BODY_MAX_BYTES);
    expect((await post(base, "/operator/refunds/plan", pad(REFUND_OPERATOR_BODY_MAX_BYTES))).status).toBe(200);
    expect((await post(base, "/operator/refunds/plan", pad(REFUND_OPERATOR_BODY_MAX_BYTES + 1))).status).toBe(413);
    expect(calls).toHaveLength(1);
  });
});

describe("設定 `router.refunds`（§9）", () => {
  const base = {
    approvalTtlMs: 60_000,
    routes: { r1: { routeId: "r1", canonicalPath: "/v1/routes/r1/resource", source: { amount: "1", asset: "0xa", decimals: 6, network: "eip155:1" }, destination: { scheme: "exact", network: "eip155:1", asset: "0xa", payTo: "0xb" } } },
    budget: { maxPurchases: 1, buckets: [{ network: "eip155:1", asset: "0xa", maxTotal: "10", maxPerPurchase: "5" }] },
  };

  test("無指定なら欄が無い（解析結果は今までと同じ）。manual は連絡先が必須", () => {
    const plain = parseRouterConfig(base);
    expect("refunds" in plain).toBe(false);
    expect(parseRouterConfig({ ...base, refunds: { policy: "none" } }).refunds).toEqual({ policy: "none" });
    expect(parseRouterConfig({ ...base, refunds: { policy: "manual", contact: "refunds@example.test" } }).refunds).toEqual({ policy: "manual", contact: "refunds@example.test" });
    expect({ ...parseRouterConfig({ ...base, refunds: { policy: "none" } }), refunds: undefined }).toEqual({ ...plain, refunds: undefined });
  });

  test("形の違う値は起動を止める", () => {
    for (const refunds of [null, "manual", {}, { policy: "auto" }, { policy: "manual" }, { policy: "manual", contact: "" }, { policy: "manual", contact: "a\nb" }, { policy: "manual", contact: "x".repeat(201) }, { policy: "none", contacts: "x" }, { policy: "manual", contact: 1 }]) {
      expect(() => parseRouterConfig({ ...base, refunds }), JSON.stringify(refunds)).toThrow(/router\.refunds/);
    }
  });
});
