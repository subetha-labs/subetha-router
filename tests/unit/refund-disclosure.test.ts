/**
 * 返金の方針の案内と射影（`docs/refund-design.md` §9、要件 FR-R8・FR-R9、タスク T-10）。
 * `router.refunds` が無い・`none` の配備の出力は、今までと byte 単位で同じ。
 */
import { describe, expect, test } from "vitest";

import type { RouterConfig } from "../../src/config.js";
import { HANDOVER_DISCLOSURES, HANDOVER_MANUAL_REFUND_DISCLOSURE, HANDOVER_USDC_DISCLOSURE, handoverDisclosuresOf } from "../../src/core/handover.js";
import type { Projection } from "../../src/core/orchestrator.js";
import { projectionBody, REFUND_POLICY_TERMS, routeListBody } from "../../src/http/projection.js";

const BASE = "https://router.test";
const CONFIG: RouterConfig = {
  approvalTtlMs: 60_000,
  routes: {
    r1: { routeId: "r1", canonicalPath: "/v1/routes/r1/resource", sourceRail: "x402", source: { amount: "1500", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", decimals: 6, network: "eip155:84532", payTo: `0x${"a1".repeat(20)}` }, destination: { scheme: "exact", network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", payTo: `0x${"b2".repeat(20)}` } },
  },
  budget: { maxPurchases: 1, buckets: [] },
};

describe("一覧（GET /v1/routes）", () => {
  test("方針が無い・none なら `refunds` の欄は無く、本文は同じ", () => {
    const plain = JSON.stringify(routeListBody(CONFIG, BASE));
    expect(plain).not.toContain("refund");
    expect(JSON.stringify(routeListBody({ ...CONFIG, refunds: { policy: "none" } }, BASE))).toBe(plain);
    expect(JSON.stringify(routeListBody({ ...CONFIG, refunds: { policy: "none", contact: "x@example.test" } }, BASE))).toBe(plain);
  });

  test("manual なら、方針・連絡先・申告に要るもの・期限・固定の文を出す。ほかの欄は変わらない", () => {
    const plain = routeListBody(CONFIG, BASE) as Record<string, unknown>;
    const manual = routeListBody({ ...CONFIG, refunds: { policy: "manual", contact: "refunds@example.test" } }, BASE) as Record<string, unknown>;
    const { refunds, ...rest } = manual;
    expect(rest).toEqual(plain);
    expect(refunds).toEqual({ policy: "manual", contact: "refunds@example.test", claimWith: ["paymentId", "inbound transaction", "sender address"], claimWithinDays: 90, terms: REFUND_POLICY_TERMS });
    const text = REFUND_POLICY_TERMS.join(" ");
    // 要件 FR-R9 の「書くこと」: 上流に払った分は返さない、払っていなければ手作業、署名が使えるうちは返さない、保証ではない、未払いの証明ではない。
    for (const phrase of ["paid the upstream", "by hand", "not automatic", "can still be used", "not a guarantee", "not proof that nothing was paid", "zUSDC"]) expect(text).toContain(phrase);
  });
});

describe("署名を返す形の開示", () => {
  test("既定は今の文のまま（USDC・zUSDC とも）", () => {
    expect(handoverDisclosuresOf("usdc")).toEqual([...HANDOVER_DISCLOSURES, HANDOVER_USDC_DISCLOSURE]);
    expect(handoverDisclosuresOf("usdc", false)).toEqual([...HANDOVER_DISCLOSURES, HANDOVER_USDC_DISCLOSURE]);
    expect(handoverDisclosuresOf("zusdc")).toBe(HANDOVER_DISCLOSURES);
    expect(HANDOVER_DISCLOSURES[0]).toEqual({ id: "no_refund", text: "There are no refunds." });
  });

  test("manual の配備: USDC の注文だけ `no_refund` を差し替える（同じ位置、ほかの文は同じ）。zUSDC は範囲外なので今の文", () => {
    const manual = handoverDisclosuresOf("usdc", true);
    expect(manual.map((entry) => entry.id)).toEqual([HANDOVER_MANUAL_REFUND_DISCLOSURE.id, ...HANDOVER_DISCLOSURES.slice(1).map((entry) => entry.id), HANDOVER_USDC_DISCLOSURE.id]);
    expect(manual.some((entry) => entry.id === "no_refund")).toBe(false);
    expect(HANDOVER_MANUAL_REFUND_DISCLOSURE.text).toMatch(/can still be used/);
    expect(HANDOVER_MANUAL_REFUND_DISCLOSURE.text).toMatch(/by hand/);
    expect(handoverDisclosuresOf("zusdc", true)).toBe(HANDOVER_DISCLOSURES);
  });
});

describe("status の射影", () => {
  const projection: Projection = {
    paymentId: "pay-1",
    routeId: "r1",
    status: "paid_data_unavailable",
    source: { amount: "1500", asset: "0xa", network: "eip155:84532", txRef: "0xab" },
    destination: { quoted: "900", asset: "0xb", network: "eip155:84532", attempt: 0, outcome: "not_sent" },
    quoteFingerprint: "f",
    updatedAt: "2026-12-11T00:00:00.000Z",
  };

  test("返金の行が無ければ欄は無い（本文は今までと同じ）", () => {
    expect(JSON.stringify(projectionBody(projection))).not.toContain("refund");
  });

  test("あれば、状態・額・資産・チェーン（と送金済みの取引）だけ。知らない欄は写さない", () => {
    const withRefund = { ...projection, refund: { state: "sent", amount: "1500", asset: "0xa", network: "eip155:84532", txRef: "0xdd", to: "0xpayer", evidence: { secret: true } } } as unknown as Projection;
    const body = projectionBody(withRefund) as Record<string, unknown>;
    expect(body["refund"]).toEqual({ state: "sent", amount: "1500", asset: "0xa", network: "eip155:84532", txRef: "0xdd" });
    const { refund: _refund, ...rest } = body;
    expect(rest).toEqual(projectionBody(projection));
    expect((projectionBody({ ...projection, refund: { state: "planned", amount: "1500", asset: "0xa", network: "eip155:84532" } }) as Record<string, unknown>)["refund"]).toEqual({ state: "planned", amount: "1500", asset: "0xa", network: "eip155:84532" });
  });
});
