/**
 * credential handover の core: 発行（設計 `docs/credential-handover-design.md` §5.4・§5.6・§6.4、要件 FR-H8〜FR-H13・AC-3・AC-4・AC-5・AC-8。タスク T-6c）。
 *
 * `source_settled` の後: release（zUSDC）→ 読み直し 2 回目 → 発行の予約 → 署名 → 保管 → 記録 → complete の報告。
 * 偽の rail と偽の時計で、**何が記録され、何に接続し、署名を何回作ったか**を数える。store・journal・控え・予算・保管・門は本物。
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { handoverDisclosuresOf, handoverOrderDigestOf, type HandoverIssuedResult, type HandoverOrderCreated, type HandoverPresented, type HandoverPurchaseResult, type HandoverStopPoint } from "../../src/core/handover.js";
import { privateBindingOf } from "../../src/core/store.js";
import type { InboundOffer, ReleaseResult } from "../../src/ports/inbound.js";
import type { IssueOutcome } from "../../src/ports/private-outbound.js";

import {
  BEARER_CANARY,
  ORDER_A,
  ORDER_B,
  SRC_NETWORK,
  T0,
  UPSTREAM_OFFER,
  URL_A,
  USDC,
  USDC_PROFILE_ID,
  ZUSDC_PROFILE_ID,
  eventsOf,
  everythingWritten,
  everythingWrittenOutsideVault,
  heldLeases,
  makeWorkDir,
  openHarness,
  presentedFor,
  removeWorkDir,
  vaultFileOf,
  vaultFilesOf,
  type Harness,
  type HarnessOptions,
} from "./handover-core-helpers.js";

const ALICE = "alice";
const BOB = "bob";
const HOST_A = "provider.test";
const DIGEST_A = handoverOrderDigestOf(ALICE, ORDER_A)!;
const ACCEPT_BY = T0 + 120_000;
const ISSUE_BY = ACCEPT_BY + 30_000;
const EXPIRES_AT = T0 + 600_000;
const TX_REF = `0x${"ab".repeat(32)}`;
const EVENT_ID = `0x${"cd".repeat(32)}`;
const BEARER_SHA = createHash("sha256").update(BEARER_CANARY, "utf8").digest("hex");
const WIDE = { purchasesPerMinutePerSource: 100, purchasesPerMinuteGlobal: 100, quotesPerMinutePerSource: 100, quotesPerMinuteGlobal: 100, perHostPerMinute: 100 } as const;
const SETTLED_ROWS = ["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_settled"];
type Pay = "usdc" | "zusdc";

let workDir: string;
const opened: Harness[] = [];
const restores: Array<() => void> = [];

beforeEach(async () => {
  workDir = await makeWorkDir("handover-core-issue-");
});
afterEach(async () => {
  while (restores.length > 0) restores.pop()!();
  while (opened.length > 0) await opened.pop()!.close().catch(() => undefined);
  await removeWorkDir(workDir);
});

async function start(options: HarnessOptions = {}): Promise<Harness> {
  const harness = await openHarness(workDir, { ...options, limits: { ...WIDE, ...options.limits } });
  opened.push(harness);
  return harness;
}

/** 再起動: 閉じて、同じディレクトリで開き直し、core の照合（設計 §8）を走らせる。偽の rail は新しい（呼び出し回数は 0 から）。 */
async function restart(harness: Harness, options: HarnessOptions = {}): Promise<Harness> {
  await harness.close().catch(() => undefined);
  const next = await start({ clock: harness.clock, ...options, reconcileVault: false });
  await next.core.reconcile();
  return next;
}

interface Order {
  readonly created: HandoverOrderCreated;
  readonly paymentId: string;
  readonly offer: InboundOffer;
  readonly presented: HandoverPresented;
}

async function order(h: Harness, pay: Pay = "usdc", principalId: string = ALICE, value: string = ORDER_A, url: string = URL_A): Promise<Order> {
  const result = await h.core.open({ principalId, pay, order: value, url });
  expect(result.kind).toBe("created");
  const created = result as HandoverOrderCreated;
  return { created, paymentId: created.paymentId, offer: created.offer, presented: presentedFor(created.offer, h.clock.now()) };
}

function buy(h: Harness, presented: HandoverPresented, pay: Pay = "usdc", principalId: string = ALICE, value: string = ORDER_A, url: string = URL_A): Promise<HandoverPurchaseResult> {
  return h.core.purchase({ principalId, pay, order: value, url, presented });
}

function inboundOf(h: Harness, pay: Pay) {
  return pay === "usdc" ? h.x402 : h.exact;
}

function stopAt(point: HandoverStopPoint): HarnessOptions {
  return {
    hooksForTest: {
      stop: (at) => {
        if (at === point) throw new Error("stopped");
      },
    },
  };
}

/** 停止点で（止めずに）何かをする。 */
function at(point: HandoverStopPoint, run: () => void | Promise<void>): HarnessOptions {
  return {
    hooksForTest: {
      stop: async (reached) => {
        if (reached === point) await run();
      },
    },
  };
}

function viewOf(result: HandoverPurchaseResult) {
  expect("view" in result).toBe(true);
  return (result as Extract<HandoverPurchaseResult, { view: unknown }>).view;
}

function rowsOf(h: Harness, event: string) {
  return h.journal.records.filter((row) => row.event === event);
}

/** journal の次の fsync を 1 回だけ失敗させる（行は disk に届くが、成否は不明。`handover-store.test.ts` と同じ注入）。 */
async function failNextJournalSync(): Promise<void> {
  const probe = await openFile(path.join(workDir, "fsync-probe"), "a");
  const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
  await probe.close();
  const spy = vi.spyOn(proto, "sync").mockRejectedValueOnce(new Error("fsync failed"));
  restores.push(() => spy.mockRestore());
}

/** 未発行の終端: 払ったが署名は無い。予約の行も署名も保管も無い。 */
function expectUndelivered(h: Harness, o: Order, result: HandoverPurchaseResult, reason: string): void {
  expect(result.kind).toBe("paid_no_credential");
  expect(viewOf(result)).toMatchObject({ paymentId: o.paymentId, status: "paid_data_unavailable", terminalReason: reason, legs: { source: "settled", issuance: "none" }, source: { txRef: TX_REF } });
  expect(h.store.byPaymentId(o.paymentId)).toMatchObject({ status: "paid_undelivered", terminalReason: reason });
  expect(rowsOf(h, "paid_undelivered").map((row) => row.patch)).toEqual([{ outcome: "not_sent", reason }]);
  expect(rowsOf(h, "handover_issuance_reserved")).toEqual([]);
  expect(h.store.hasIssuedOrder(DIGEST_A)).toBe(false);
  expect(h.outbound.issueCalls).toBe(0);
  expect(vaultFilesOf(h)).toEqual([]);
  expect(h.vault.snapshot().count).toBe(0);
  expect(JSON.stringify(result)).not.toContain(BEARER_CANARY);
}

/** 予約の後の `unknown`: 予約は消費済み、値は渡さない・残さない。 */
function expectUnknown(h: Harness, o: Order, result: HandoverPurchaseResult, reason: string, issueCalls: number): void {
  expect(result.kind).toBe("paid_no_credential");
  expect(viewOf(result)).toMatchObject({ paymentId: o.paymentId, status: "unknown", terminalReason: reason, legs: { source: "settled", issuance: "reserved" } });
  expect(h.store.byPaymentId(o.paymentId)).toMatchObject({ status: "unknown", terminalReason: reason });
  expect(eventsOf(h, o.paymentId)).toEqual([...SETTLED_ROWS, "handover_issuance_reserved", "unknown"]);
  expect(h.journal.records.at(-1)!.patch).toEqual({ outcome: "unknown", reason });
  expect(h.store.hasIssuedOrder(DIGEST_A)).toBe(true);
  expect(h.outbound.issueCalls).toBe(issueCalls);
  expect(vaultFilesOf(h)).toEqual([]);
  expect(h.vault.snapshot().count).toBe(0);
  expect(JSON.stringify(result)).not.toContain(BEARER_CANARY);
  expect(everythingWritten(h)).not.toContain(BEARER_CANARY);
}

describe("発行まで（設計 §5.4）: 行の並び、保管、応答", () => {
  for (const pay of ["usdc", "zusdc"] as const) {
    test(`${pay}: source_settled の後、予約 → 署名 → 保管 → 記録。応答は署名の値を 1 件だけ載せる（有料の要求は 0 回。AC-3）`, async () => {
      const h = await start();
      const o = await order(h, pay);
      let releaseOnX402 = 0;
      (h.x402 as unknown as { release: () => Promise<ReleaseResult> }).release = async () => {
        releaseOnX402 += 1;
        return { outcome: "refused", reason: "source_release_refused" };
      };
      const result = await buy(h, o.presented, pay);

      expect(result).toEqual({
        kind: "issued",
        paymentId: o.paymentId,
        upstream: { url: URL_A, method: "GET" },
        header: { name: "PAYMENT-SIGNATURE", value: BEARER_CANARY },
        expiresAt: EXPIRES_AT,
        view: expect.objectContaining({ paymentId: o.paymentId, status: "credential_issued", legs: { source: "settled", issuance: "issued" }, source: expect.objectContaining({ txRef: TX_REF }) }),
        disclosures: handoverDisclosuresOf(pay),
      });
      const view = viewOf(result);
      expect(view.handover).toMatchObject({ issuanceReserved: true, artifact: "stored", expiresAt: EXPIRES_AT, headerName: "PAYMENT-SIGNATURE", headerSha256: BEARER_SHA });
      // 署名の値は結果の `header.value` にだけある。
      expect(JSON.stringify({ ...result, header: undefined })).not.toContain(BEARER_CANARY);

      // 行の並び（zUSDC は release と complete が挟まる）。
      const identity = `${pay === "usdc" ? "x402" : "subetha-exact"}|${SRC_NETWORK}|${TX_REF}|${EVENT_ID}`;
      expect(eventsOf(h)).toEqual(
        pay === "usdc" ? [...SETTLED_ROWS, "handover_issuance_reserved", "handover_issued"] : [...SETTLED_ROWS, "source_released", "handover_issuance_reserved", "handover_issued", "source_completed"],
      );
      expect(rowsOf(h, "handover_issuance_reserved")[0]!.patch).toEqual({ orderDigest: DIGEST_A, inboundIdentity: identity });
      const file = vaultFileOf(h, o.paymentId);
      expect(rowsOf(h, "handover_issued")[0]!.patch).toEqual({ headerName: "PAYMENT-SIGNATURE", headerSha256: BEARER_SHA, expiresAtMs: EXPIRES_AT, storedBytes: statSync(file).size });
      expect(h.store.byPaymentId(o.paymentId)).toMatchObject({ status: "credential_issued", destination: { outcome: "unknown" } });
      expect(h.store.hasIssuedOrder(DIGEST_A)).toBe(true);
      expect(h.store.hasConsumedInbound(identity)).toBe(true);

      // 保管: 1 購入 1 ファイル（0600）。値はここにだけ書かれる。
      expect(vaultFilesOf(h)).toEqual([`${o.paymentId}.json`]);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ headerName: "PAYMENT-SIGNATURE", headerValue: BEARER_CANARY, expiresAtMs: EXPIRES_AT });
      expect(everythingWrittenOutsideVault(h)).not.toContain(BEARER_CANARY);
      expect(everythingWritten(h)).not.toContain(ORDER_A);
      expect(h.vault.snapshot()).toMatchObject({ count: 1, bytes: statSync(file).size });

      // 上流へは未払いの読み取りが 3 回（注文・読み直し 1・読み直し 2）と、送らない署名が 1 件だけ。
      expect(h.outbound.calls).toEqual(["discover", "discover", "discover", "issueCredential"]);
      expect(h.outbound.discoverCalls.every((call) => call.target.url === URL_A && call.target.method === "GET")).toBe(true);
      expect(h.outbound.issueArgs).toEqual([
        { profileId: pay === "usdc" ? USDC_PROFILE_ID : ZUSDC_PROFILE_ID, offer: UPSTREAM_OFFER, target: { url: URL_A, method: "GET" }, challenge: { accepts: [UPSTREAM_OFFER], resource: { url: URL_A } }, deadlineMs: ISSUE_BY, recordAuthorization: expect.any(Function) },
      ]);
      const inbound = inboundOf(h, pay);
      expect([inbound.verifyCalls, inbound.settleCalls]).toEqual([1, 1]);
      // release・complete は zUSDC だけ。
      expect(releaseOnX402).toBe(0);
      expect([h.exact.releaseCalls, h.exact.completeCalls]).toEqual(pay === "usdc" ? [0, []] : [1, [{ deliveryKey: "dk-1", outcome: "delivered" }]]);
      if (pay === "zusdc") {
        expect(rowsOf(h, "source_released")[0]!.patch).toEqual({ deliveryKey: "dk-1", txRef: TX_REF, eventId: EVENT_ID });
        expect(rowsOf(h, "source_completed")[0]!.patch).toEqual({ outcome: "delivered" });
      }
      // 購入の lease・宛先ホストの lease は返り、保管の枠だけが残る。
      expect(heldLeases(h, HOST_A)).toEqual({ activeGlobal: 0, pendingQuotes: 0, host: 0 });
      expect(h.gate.activeOfSource(ALICE)).toBe(0);
    });
  }

  test("順序: 予約の行は署名の前、保管は発行の記録の前、読み直し 2 回目は宛先ホストの枠の中", async () => {
    const seen: Record<string, unknown> = {};
    const h = await start({
      hooksForTest: {
        stop: (point) => {
          if (point === "issue_after_vault_put") seen["atPut"] = { rows: eventsOf(h), files: vaultFilesOf(h) };
          if (point === "issue_after_recorded") seen["atRecorded"] = eventsOf(h).at(-1);
        },
      },
    });
    const o = await order(h, "zusdc");
    h.exact.releaseImpl = async () => {
      seen["atRelease"] = { rows: eventsOf(h), discover: h.outbound.discoverCalls.length };
      return { outcome: "released", deliveryKey: "dk-1", txRef: TX_REF, eventId: EVENT_ID };
    };
    h.outbound.discoverImpl = async (_profileId, target) => {
      if (h.outbound.discoverCalls.length === 3) seen["atReread"] = { rows: eventsOf(h), host: h.gate.activeOfHost(HOST_A) };
      return { offers: [UPSTREAM_OFFER], challenge: { n: h.outbound.discoverCalls.length, url: target.url } };
    };
    h.outbound.issueImpl = async (args) => {
      seen["atSign"] = { rows: eventsOf(h), challenge: args.challenge, files: vaultFilesOf(h) };
      return { ok: true, issued: { name: "PAYMENT-SIGNATURE", value: BEARER_CANARY, expiresAtMs: EXPIRES_AT } };
    };
    h.exact.completeImpl = async () => {
      seen["atComplete"] = eventsOf(h).at(-1);
      return { outcome: "completed" };
    };
    expect((await buy(h, o.presented, "zusdc")).kind).toBe("issued");
    expect(seen).toEqual({
      atRelease: { rows: SETTLED_ROWS, discover: 2 },
      atReread: { rows: [...SETTLED_ROWS, "source_released"], host: 1 },
      // 署名に渡すのは、2 回目の読み直しで得た handle。
      atSign: { rows: [...SETTLED_ROWS, "source_released", "handover_issuance_reserved"], challenge: { n: 3, url: URL_A }, files: [] },
      atPut: { rows: [...SETTLED_ROWS, "source_released", "handover_issuance_reserved"], files: [`${o.paymentId}.json`] },
      atRecorded: "handover_issued",
      atComplete: "handover_issued",
    });
  });
});

describe("release（zUSDC。設計 §5.4 の 1）: released でなければ未発行", () => {
  const cases: Array<{ readonly name: string; readonly impl: () => Promise<ReleaseResult>; readonly reason: string }> = [
    { name: "refused", impl: async () => ({ outcome: "refused", reason: "source_release_refused" }), reason: "source_release_refused" },
    { name: "unknown", impl: async () => ({ outcome: "unknown", reason: "source_release_unknown" }), reason: "source_release_unknown" },
    {
      name: "例外",
      impl: async () => {
        throw new Error("timeout https://facilitator.example/secret");
      },
      reason: "source_release_unknown",
    },
    { name: "txRef が settle と違う", impl: async () => ({ outcome: "released", deliveryKey: "dk-1", txRef: `0x${"ee".repeat(32)}`, eventId: EVENT_ID }), reason: "source_release_unknown" },
    { name: "deliveryKey が空", impl: async () => ({ outcome: "released", deliveryKey: "", txRef: TX_REF, eventId: EVENT_ID }), reason: "source_release_unknown" },
    { name: "none（release を持たないと言う）", impl: async () => ({ outcome: "none" }), reason: "source_release_unknown" },
  ];
  for (const entry of cases) {
    test(`${entry.name} → paid_undelivered / ${entry.reason}。読み直しも予約も署名も無い`, async () => {
      const h = await start();
      const o = await order(h, "zusdc");
      h.exact.releaseImpl = entry.impl;
      const result = await buy(h, o.presented, "zusdc");
      expectUndelivered(h, o, result, entry.reason);
      expect(eventsOf(h)).toEqual([...SETTLED_ROWS, "paid_undelivered"]);
      // release の行が無いので complete は報告できない（今の経路と同じ）。上流の読み直し 2 回目もしていない。
      expect([h.exact.releaseCalls, h.exact.completeCalls.length, h.outbound.discoverCalls.length]).toEqual([1, 0, 2]);
      expect(everythingWritten(h)).not.toContain("secret");
    });
  }

  test("release の口を持たない zUSDC の受信 rail でも発行しない（未発行）", async () => {
    const h = await start();
    const o = await order(h, "zusdc");
    (h.exact as unknown as { release: undefined }).release = undefined;
    expectUndelivered(h, o, await buy(h, o.presented, "zusdc"), "source_release_unknown");
  });

  test("release には保存した offer と settle の txRef を渡す。期限は発行の期限 `issueBy`（`acceptBy` ではない）", async () => {
    const h = await start();
    const o = await order(h, "zusdc");
    const calls: unknown[] = [];
    (h.exact as unknown as { release: (offer: InboundOffer, context: unknown) => Promise<ReleaseResult> }).release = async (offer, context) => {
      calls.push({ offer, context });
      return { outcome: "released", deliveryKey: "dk-9", txRef: TX_REF, eventId: EVENT_ID };
    };
    expect((await buy(h, o.presented, "zusdc")).kind).toBe("issued");
    expect(calls).toEqual([{ offer: o.offer, context: { routeId: ZUSDC_PROFILE_ID, deadlineMs: ISSUE_BY, sourceTxRef: TX_REF } }]);
    expect(h.exact.completeCalls).toEqual([{ deliveryKey: "dk-9", outcome: "delivered" }]);
  });
});

describe("読み直し 2 回目（設計 §5.4 の 2、要件 FR-H8・AC-5: settle の間の変化）: 外れたら未発行。予約の行は無い", () => {
  for (const pay of ["usdc", "zusdc"] as const) {
    test(`${pay}: settle の間に上流の条件が変わった → paid_undelivered / offer_changed`, async () => {
      const h = await start();
      const o = await order(h, pay);
      const inbound = inboundOf(h, pay);
      inbound.settleImpl = async () => {
        h.outbound.offers = [{ ...UPSTREAM_OFFER, amount: "10001" }];
        return { outcome: "settled", txRef: TX_REF, eventId: EVENT_ID };
      };
      const result = await buy(h, o.presented, pay);
      expectUndelivered(h, o, result, "offer_changed");
      expect(h.outbound.discoverCalls.length).toBe(3);
      expect(inbound.settleCalls).toBe(1);
      // zUSDC: release は済んでいるので、complete に failed を報告する。
      expect(eventsOf(h)).toEqual(pay === "usdc" ? [...SETTLED_ROWS, "paid_undelivered"] : [...SETTLED_ROWS, "source_released", "paid_undelivered", "source_completed"]);
      expect(h.exact.completeCalls).toEqual(pay === "usdc" ? [] : [{ deliveryKey: "dk-1", outcome: "failed" }]);
      expect(heldLeases(h, HOST_A)).toEqual({ activeGlobal: 0, pendingQuotes: 0, host: 0 });
    });
  }

  test("上流が読めない（例外・形の違う応答）→ offer_unavailable", async () => {
    for (const [index, broken] of [
      async () => {
        throw new Error("https://provider.test/secret");
      },
      async () => ({ offers: "nope", challenge: {} }) as never,
    ].entries()) {
      const h = await start();
      const value = `${String(index + 1).repeat(64)}`;
      const o = await order(h, "usdc", ALICE, value);
      h.x402.settleImpl = async () => {
        h.outbound.discoverImpl = broken;
        return { outcome: "settled", txRef: TX_REF, eventId: EVENT_ID };
      };
      const result = await buy(h, o.presented, "usdc", ALICE, value);
      expect(result.kind).toBe("paid_no_credential");
      expect(viewOf(result)).toMatchObject({ terminalReason: "offer_unavailable", legs: { source: "settled", issuance: "none" } });
      expect(eventsOf(h)).toEqual([...SETTLED_ROWS, "paid_undelivered"]);
      expect(h.outbound.issueCalls).toBe(0);
      expect(everythingWritten(h)).not.toContain("secret");
      await h.close();
      await removeWorkDir(workDir);
      workDir = await makeWorkDir("handover-core-issue-");
    }
  });

  test("読み直しが宛先ホストの枠に入れない → 上流へ送らず offer_unavailable", async () => {
    const h = await start({ limits: { perHostPerMinute: 2 } });
    const o = await order(h);
    const result = await buy(h, o.presented);
    expectUndelivered(h, o, result, "offer_unavailable");
    expect(h.outbound.discoverCalls.length).toBe(2);
  });

  test("issueBy ちょうどから先は approval_expired。1ms 前は発行する", async () => {
    for (const [index, late] of [true, false].entries()) {
      const h = await start();
      const value = `${String(index + 1).repeat(64)}`;
      const o = await order(h, "usdc", ALICE, value);
      h.x402.settleImpl = async () => {
        h.clock.advance(ISSUE_BY - T0 - (late ? 0 : 1));
        return { outcome: "settled", txRef: TX_REF, eventId: EVENT_ID };
      };
      const result = await buy(h, o.presented, "usdc", ALICE, value);
      if (late) {
        expect(viewOf(result)).toMatchObject({ status: "paid_data_unavailable", terminalReason: "approval_expired", legs: { issuance: "none" } });
        expect(eventsOf(h)).toEqual([...SETTLED_ROWS, "paid_undelivered"]);
        expect(h.outbound.issueCalls).toBe(0);
      } else {
        expect(result.kind).toBe("issued");
      }
      await h.close();
      await removeWorkDir(workDir);
      workDir = await makeWorkDir("handover-core-issue-");
    }
  });

  test("設定の指紋が注文の時点と違う → quote_changed", async () => {
    const h = await start();
    const o = await order(h);
    h.x402.settleImpl = async () => {
      (h.config as { minCredentialLifetimeMs: number }).minCredentialLifetimeMs = 9_999;
      return { outcome: "settled", txRef: TX_REF, eventId: EVENT_ID };
    };
    expectUndelivered(h, o, await buy(h, o.presented), "quote_changed");
  });

  test("支払いイベントの識別子（eventId）が無い受信は発行しない（txRef だけに落とさない）", async () => {
    const h = await start();
    const o = await order(h);
    h.x402.settleImpl = async () => ({ outcome: "settled", txRef: TX_REF });
    expectUndelivered(h, o, await buy(h, o.presented), "handover_inbound_identity_missing");
    expect(h.outbound.discoverCalls.length).toBe(3);
  });
});

/** 秘匿購入の `created` 行（`tests/unit/handover-store.test.ts` と同じ作り）。 */
const ENVELOPE = {
  version: "phase5-intent-v1",
  order: (JSON.parse(readFileSync(path.join(import.meta.dirname, "../fixtures/private/golden/post-intent.json"), "utf8")) as { order: { order_id: string; request: { body_commitment_hex: string } } }).order,
  outbound: { protocol: "x402", network: SRC_NETWORK, asset: USDC, payTo: "0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1", maxAmount: "10000" },
  inbound: { network: SRC_NETWORK, asset: USDC, maxTotal: "20000" },
};
const INTENT_BYTES = Buffer.from(JSON.stringify(ENVELOPE), "utf8");
const INTENT_SHA = createHash("sha256").update(INTENT_BYTES).digest("hex");
const PRIVATE_URL = "https://test-server.io/select";

function privateCreated(quoteId: string): Record<string, unknown> {
  return {
    quoteId,
    routeId: "priv-x402",
    principalId: "alice",
    requestId: "r-private",
    source: { amount: "11000", asset: USDC, network: SRC_NETWORK, offer: { scheme: "exact", network: SRC_NETWORK, asset: USDC, amount: "11000", payTo: "0xrouter", maxTimeoutSeconds: 60, extra: { challengeNonce: quoteId, expiresAt: 1_800_000_060, routeBinding: privateBindingOf("priv-x402", "POST", PRIVATE_URL, INTENT_SHA) } } },
    destination: { quoted: "10000", asset: USDC, network: SRC_NETWORK, selectedOffer: UPSTREAM_OFFER },
    quoteFingerprint: `sha256:${"0".repeat(64)}`,
    routeFingerprint: `sha256:${"1".repeat(64)}`,
    approvalDeadlineMs: 1_800_000_050_000,
    upstream: { url: PRIVATE_URL, method: "POST", body: "{}", bodySha256: createHash("sha256").update("{}").digest("hex") },
    dynamic: {
      profileId: "priv-x402",
      profile: { profileId: "priv-x402", sourceRail: "x402", rail: "x402", source: { network: SRC_NETWORK, asset: USDC, decimals: 6, payTo: "0xrouter" }, destination: { scheme: "exact", network: SRC_NETWORK, asset: USDC, decimals: 6 } },
      pricing: { upstreamAmount: "10000", converted: "10000", fee: "1000", total: "11000" },
      ownerKeyHash: `sha256:${"2".repeat(64)}`,
      reservation: { legs: [{ network: SRC_NETWORK, asset: USDC, amount: "11000" }] },
    },
    private: {
      intentSha256: INTENT_SHA,
      intentB64: INTENT_BYTES.toString("base64"),
      orderId: ENVELOPE.order.order_id,
      method: "POST",
      framing: "phase5-post-json-canonical-v1",
      bodyLen: 88,
      bodyCommitmentHex: ENVELOPE.order.request.body_commitment_hex,
      policy: { minCredentialLifetimeMs: 40_000, sessionTimeoutMs: 180_000, attestTimeoutMs: 600_000, retentionMs: 3_600_000 },
      limits: { maxIntentBytes: 2048, maxBundleBytes: 262_144, maxRecordBytes: 65_536 },
    },
  };
}

/** 同じ受信支払い（同じ txRef・eventId）で settle 済みの秘匿購入を store に置く。 */
async function privateSettled(h: Harness): Promise<void> {
  await h.store.append("pay-private", "created", privateCreated("0xq-private"));
  expect(h.store.byPaymentId("pay-private")?.private?.intentSha256).toBe(INTENT_SHA);
  await h.store.append("pay-private", "source_pending", {});
  await h.store.append("pay-private", "source_settled", { txRef: TX_REF, eventId: EVENT_ID });
}

describe("発行の一意性（設計 §5.4 の 3・4、要件 FR-H9・AC-4）", () => {
  const SHARED = `x402|${SRC_NETWORK}|${TX_REF}|${EVENT_ID}`;

  test("同じ受信支払いを秘匿購入が先に予約していれば、この口は handover_issuance_duplicate（署名しない）", async () => {
    const h = await start();
    await privateSettled(h);
    expect(await h.store.reservePrivateIssuance("pay-private", INTENT_SHA, SHARED)).toBe("reserved");
    const o = await order(h);
    const result = await buy(h, o.presented);
    expect(result.kind).toBe("paid_no_credential");
    expect(viewOf(result)).toMatchObject({ status: "unknown", terminalReason: "handover_issuance_duplicate", legs: { source: "settled", issuance: "none" } });
    expect(eventsOf(h, o.paymentId)).toEqual([...SETTLED_ROWS, "unknown"]);
    expect(h.journal.records.at(-1)!.patch).toEqual({ outcome: "unknown", reason: "handover_issuance_duplicate" });
    expect(rowsOf(h, "handover_issuance_reserved")).toEqual([]);
    expect(h.store.hasIssuedOrder(DIGEST_A)).toBe(false);
    expect([h.outbound.issueCalls, vaultFilesOf(h).length, h.vault.snapshot().count]).toEqual([0, 0, 0]);
  });

  test("逆向き: この口が予約した受信支払いを、秘匿購入は予約できない（再起動の後も）", async () => {
    const h = await start();
    const o = await order(h);
    expect((await buy(h, o.presented)).kind).toBe("issued");
    expect(rowsOf(h, "handover_issuance_reserved")[0]!.patch["inboundIdentity"]).toBe(SHARED);
    await privateSettled(h);
    expect(await h.store.reservePrivateIssuance("pay-private", INTENT_SHA, SHARED)).toBe("collision");
    expect(h.store.hasIssuedIntent(INTENT_SHA)).toBe(false);
    // 集合は journal の行から復元される（再起動の後も消費済み）。
    const h2 = await restart(h);
    expect(h2.store.hasConsumedInbound(SHARED)).toBe(true);
    expect(h2.store.hasIssuedIntent(INTENT_SHA)).toBe(false);
  });

  test("予約の行を書けたか不明（fsync の失敗）→ unknown / handover_issuance_unknown。署名しない。再起動の後は残った行で決まる", async () => {
    const h = await start(at("issue_after_reread", failNextJournalSync));
    const o = await order(h);
    const result = await buy(h, o.presented);
    expect(result.kind).toBe("paid_no_credential");
    // 耐久だとは言わない応答: 予約は消費済みとして示す。
    expect(viewOf(result)).toMatchObject({ status: "unknown", terminalReason: "handover_issuance_unknown", legs: { source: "settled", issuance: "reserved" } });
    expect([h.outbound.issueCalls, vaultFilesOf(h).length, h.vault.snapshot().count]).toEqual([0, 0, 0]);
    expect(h.notes.some((line) => line.includes("journal write failed") && line.includes(o.paymentId))).toBe(true);
    // 同じ credential の再送も署名しない。
    expect((await buy(h, o.presented)).kind).toBe("paid_no_credential");
    expect(h.outbound.issueCalls).toBe(0);

    const h2 = await restart(h);
    // 行は disk に届いていた: 予約あり・発行の記録なし。
    expect(h2.store.byPaymentId(o.paymentId)).toMatchObject({ status: "unknown", terminalReason: "interrupted_after_reservation" });
    expect((await buy(h2, o.presented)).kind).toBe("paid_no_credential");
    expect([h2.outbound.issueCalls, h2.x402.settleCalls, h2.x402.verifyCalls]).toEqual([0, 0, 0]);
  });

  test("同じ credential の再送は同じ値を返し、署名も行も増えない。支払いの無い GET・retrieve も同じ", async () => {
    const h = await start();
    const o = await order(h, "zusdc");
    const first = await buy(h, o.presented, "zusdc");
    expect(first.kind).toBe("issued");
    const before = { rows: h.journal.records.length, calls: [...h.outbound.calls], settle: h.exact.settleCalls, verify: h.exact.verifyCalls, release: h.exact.releaseCalls, complete: h.exact.completeCalls.length };
    h.clock.advance(5 * 60_000);
    for (const again of [
      await buy(h, o.presented, "zusdc"),
      await buy(h, o.presented, "zusdc"),
      await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A }),
      await h.core.retrieve({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A }),
    ]) {
      expect(again).toEqual(first);
      expect((again as HandoverIssuedResult).header.value).toBe(BEARER_CANARY);
    }
    expect({ rows: h.journal.records.length, calls: h.outbound.calls, settle: h.exact.settleCalls, verify: h.exact.verifyCalls, release: h.exact.releaseCalls, complete: h.exact.completeCalls.length }).toEqual(before);
    expect(h.outbound.issueCalls).toBe(1);
  });

  test("同時の同じ credential: 発行は 1 件（2 つ目は取り直し）", async () => {
    const h = await start();
    const o = await order(h);
    const results = await Promise.all([buy(h, o.presented), buy(h, o.presented), buy(h, o.presented)]);
    expect(results.map((result) => result.kind)).toEqual(["issued", "issued", "issued"]);
    expect(results[1]).toEqual(results[0]);
    expect([h.outbound.issueCalls, h.x402.settleCalls, rowsOf(h, "handover_issued").length, rowsOf(h, "handover_issuance_reserved").length]).toEqual([1, 1, 1, 1]);
  });

  test("発行済みの注文に 2 つ目の受信支払い（違う credential）を出しても、外へ送られず 2 件目の署名は出ない", async () => {
    const h = await start();
    const o = await order(h);
    expect((await buy(h, o.presented)).kind).toBe("issued");
    const second = presentedFor(o.offer, h.clock.now());
    const result = await buy(h, second);
    expect(result.kind).toBe("credential_conflict");
    expect(JSON.stringify(result)).not.toContain(BEARER_CANARY);
    expect([h.x402.verifyCalls, h.x402.settleCalls, h.outbound.issueCalls, rowsOf(h, "handover_issued").length]).toEqual([1, 1, 1, 1]);
  });

  test("USDC の注文どうし: A の authorization が B で通った後、同じ authorization を A に出しても 2 件目の発行は無い（facilitator が通しても）", async () => {
    const h = await start();
    const a = await order(h, "usdc", ALICE, ORDER_A);
    const b = await order(h, "usdc", BOB, ORDER_B);
    const carried: HandoverPresented = { accepted: presentedFor(b.offer, h.clock.now()).accepted, authorization: a.presented.authorization, signature: a.presented.signature };
    const atB = await buy(h, carried, "usdc", BOB, ORDER_B);
    expect(atB.kind).toBe("issued");
    expect(viewOf(atB).paymentId).toBe(b.paymentId);
    // 偽の facilitator は同じ authorization をもう一度通し、同じ支払い（txRef・eventId）を返す。
    const atA = await buy(h, a.presented, "usdc", ALICE, ORDER_A);
    expect(atA.kind).toBe("paid_no_credential");
    expect(viewOf(atA)).toMatchObject({ paymentId: a.paymentId, status: "unknown", terminalReason: "handover_issuance_duplicate", legs: { source: "settled", issuance: "none" } });
    expect(JSON.stringify(atA)).not.toContain(BEARER_CANARY);
    expect(eventsOf(h, a.paymentId)).toEqual([...SETTLED_ROWS, "unknown"]);
    expect([rowsOf(h, "handover_issued").length, rowsOf(h, "handover_issuance_reserved").length, h.outbound.issueCalls, vaultFilesOf(h).length]).toEqual([1, 1, 1, 1]);
    expect(rowsOf(h, "handover_issued")[0]!.paymentId).toBe(b.paymentId);
    // A への再送・取り直しでも出ない。
    expect((await buy(h, a.presented, "usdc", ALICE, ORDER_A)).kind).toBe("paid_no_credential");
    expect((await h.core.retrieve({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).kind).toBe("paid_no_credential");
    expect(h.outbound.issueCalls).toBe(1);
  });

  test("USDC の注文どうし: facilitator が使用済みの nonce を断る場合も、A からの発行は無い", async () => {
    const h = await start();
    const a = await order(h, "usdc", ALICE, ORDER_A);
    const b = await order(h, "usdc", BOB, ORDER_B);
    const used = new Set<string>();
    h.x402.verifyImpl = async (_offer, credential) => {
      const nonce = String((credential.payload["authorization"] as { nonce: string }).nonce);
      if (used.has(nonce)) return { isValid: false };
      used.add(nonce);
      return { isValid: true };
    };
    const carried: HandoverPresented = { accepted: presentedFor(b.offer, h.clock.now()).accepted, authorization: a.presented.authorization, signature: a.presented.signature };
    expect((await buy(h, carried, "usdc", BOB, ORDER_B)).kind).toBe("issued");
    expect(await buy(h, a.presented, "usdc", ALICE, ORDER_A)).toMatchObject({ kind: "payment_not_completed", reason: "verify_failed" });
    expect([rowsOf(h, "handover_issued").length, h.outbound.issueCalls, h.x402.settleCalls]).toEqual([1, 1, 1]);
  });
});

describe("予約の後の失敗は全て unknown（設計 §5.4 の 5〜8、要件 FR-H11・FR-H12・AC-8）", () => {
  test("予約と署名の間に issueBy を過ぎた → handover_issue_deadline（署名しない）", async () => {
    const h = await start(at("issue_after_reservation", () => h.clock.advance(ISSUE_BY - T0)));
    const o = await order(h);
    expectUnknown(h, o, await buy(h, o.presented), "handover_issue_deadline", 0);
  });

  test("予約と署名の間に設定の指紋が変わった → handover_issue_deadline（署名しない）", async () => {
    const h = await start(
      at("issue_after_reservation", () => {
        (h.config as { issueGraceMs: number }).issueGraceMs = 30_001;
      }),
    );
    const o = await order(h);
    expectUnknown(h, o, await buy(h, o.presented), "handover_issue_deadline", 0);
  });

  test("署名の失敗（拒否・例外・形の違う応答）→ handover_issue_failed", async () => {
    const impls: Array<() => Promise<IssueOutcome>> = [
      async () => ({ ok: false, reason: "destination_deadline", signed: false }),
      async () => {
        throw new Error(`signer down ${BEARER_CANARY}`);
      },
      async () => ({ ok: true }) as never,
    ];
    for (const [index, impl] of impls.entries()) {
      const h = await start();
      const value = `${String(index + 1).repeat(64)}`;
      const o = await order(h, "usdc", ALICE, value);
      h.outbound.issueImpl = impl;
      const result = await buy(h, o.presented, "usdc", ALICE, value);
      expect(viewOf(result)).toMatchObject({ status: "unknown", terminalReason: "handover_issue_failed", legs: { source: "settled", issuance: "reserved" } });
      expect(eventsOf(h)).toEqual([...SETTLED_ROWS, "handover_issuance_reserved", "unknown"]);
      expect([h.outbound.issueCalls, vaultFilesOf(h).length]).toEqual([1, 0]);
      expect(everythingWritten(h)).not.toContain(BEARER_CANARY);
      // 再送で署名をやり直さない。
      expect((await buy(h, o.presented, "usdc", ALICE, value)).kind).toBe("paid_no_credential");
      expect(h.outbound.issueCalls).toBe(1);
      await h.close();
      await removeWorkDir(workDir);
      workDir = await makeWorkDir("handover-core-issue-");
    }
  });

  test("ヘッダの検査に落ちる値は捨てる → handover_header_invalid（保管にも応答にも出ない）", async () => {
    const issuedList: Array<{ name: string; value: unknown; expiresAtMs: unknown }> = [
      { name: "Authorization", value: BEARER_CANARY, expiresAtMs: EXPIRES_AT },
      { name: "PAYMENT-SIGNATURE", value: `${BEARER_CANARY} x`, expiresAtMs: EXPIRES_AT },
      { name: "PAYMENT-SIGNATURE", value: `${BEARER_CANARY}\r\nx: y`, expiresAtMs: EXPIRES_AT },
      { name: "PAYMENT-SIGNATURE", value: BEARER_CANARY.padEnd(3073, "a"), expiresAtMs: EXPIRES_AT },
      { name: "PAYMENT-SIGNATURE", value: "", expiresAtMs: EXPIRES_AT },
      { name: "PAYMENT-SIGNATURE", value: 7, expiresAtMs: EXPIRES_AT },
      { name: "PAYMENT-SIGNATURE", value: BEARER_CANARY, expiresAtMs: "soon" },
    ];
    for (const [index, issued] of issuedList.entries()) {
      const h = await start();
      const value = `${String(index + 1).repeat(64)}`;
      const o = await order(h, "usdc", ALICE, value);
      h.outbound.issueImpl = async () => ({ ok: true, issued }) as never;
      const result = await buy(h, o.presented, "usdc", ALICE, value);
      expect(viewOf(result)).toMatchObject({ status: "unknown", terminalReason: "handover_header_invalid", legs: { issuance: "reserved" } });
      expect(JSON.stringify(result)).not.toContain(BEARER_CANARY);
      expect([h.outbound.issueCalls, vaultFilesOf(h).length, h.vault.snapshot().count]).toEqual([1, 0, 0]);
      expect(everythingWritten(h)).not.toContain(BEARER_CANARY);
      await h.close();
      await removeWorkDir(workDir);
      workDir = await makeWorkDir("handover-core-issue-");
    }
  });

  test("値の上限ちょうど（3072 B）は通る", async () => {
    const h = await start();
    const o = await order(h);
    const long = "s".repeat(3072);
    h.outbound.issueImpl = async () => ({ ok: true, issued: { name: "PAYMENT-SIGNATURE", value: long, expiresAtMs: EXPIRES_AT } });
    expect(await buy(h, o.presented)).toMatchObject({ kind: "issued", header: { name: "PAYMENT-SIGNATURE", value: long } });
  });

  test("寿命が最小値に満たない署名は渡さない → handover_credential_lifetime（予約は消費済み。AC-8）。ちょうどなら渡す", async () => {
    {
      const h = await start();
      const o = await order(h);
      h.outbound.issueImpl = async () => ({ ok: true, issued: { name: "PAYMENT-SIGNATURE", value: BEARER_CANARY, expiresAtMs: h.clock.now() + 9_999 } });
      const result = await buy(h, o.presented);
      expectUnknown(h, o, result, "handover_credential_lifetime", 1);
      expect(viewOf(result).handover).toMatchObject({ issuanceReserved: true, artifact: "none" });
      // 再送・取り直しでも値は出ず、署名は増えない。
      expect((await buy(h, o.presented)).kind).toBe("paid_no_credential");
      expect((await h.core.retrieve({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).kind).toBe("paid_no_credential");
      expect(h.outbound.issueCalls).toBe(1);
      await h.close();
      await removeWorkDir(workDir);
      workDir = await makeWorkDir("handover-core-issue-");
    }
    const h = await start();
    const o = await order(h);
    h.outbound.issueImpl = async () => ({ ok: true, issued: { name: "PAYMENT-SIGNATURE", value: BEARER_CANARY, expiresAtMs: h.clock.now() + 10_000 } });
    expect((await buy(h, o.presented)).kind).toBe("issued");
  });

  test("保管に書けない → handover_store_failed（値は捨て、何も残さない）", async () => {
    const h = await start();
    const o = await order(h);
    const real = h.vault.put.bind(h.vault);
    (h.vault as { put: typeof h.vault.put }).put = () => {
      throw new Error("disk full");
    };
    const result = await buy(h, o.presented);
    (h.vault as { put: typeof h.vault.put }).put = real;
    expectUnknown(h, o, result, "handover_store_failed", 1);
  });
});

describe("発行の記録が書けなかったとき（設計 §6.4、要件 AC-6）: 保管のファイルを消さず、署名を返さない", () => {
  test("fsync の失敗（行は disk に届いた）→ 応答に署名は無い。再起動の後は発行済みで、同じ値を取り直せる（再署名しない）", async () => {
    const h = await start(at("issue_after_vault_put", failNextJournalSync));
    const o = await order(h);
    const result = await buy(h, o.presented);
    expect(result.kind).toBe("paid_no_credential");
    expect(viewOf(result)).toMatchObject({ status: "unknown", terminalReason: "handover_issue_record_unknown", legs: { source: "settled", issuance: "reserved" } });
    expect(JSON.stringify(result)).not.toContain(BEARER_CANARY);
    // 保管のファイルは残る。`unknown` の行は書いていない（書けるとは仮定しない）。
    expect(vaultFilesOf(h)).toEqual([`${o.paymentId}.json`]);
    expect(eventsOf(h)).toEqual([...SETTLED_ROWS, "handover_issuance_reserved"]);
    expect(h.notes.some((line) => line.includes("issued row could not be confirmed") && line.includes(o.paymentId))).toBe(true);
    expect(h.notes.some((line) => line.includes("could not be released"))).toBe(false);
    // 実行は閉じている: 再送も値を返さず、署名もしない。
    const again = await buy(h, o.presented);
    expect(again.kind).toBe("paid_no_credential");
    expect(JSON.stringify(again)).not.toContain(BEARER_CANARY);
    expect(h.outbound.issueCalls).toBe(1);

    const h2 = await restart(h);
    expect(h2.store.byPaymentId(o.paymentId)?.status).toBe("credential_issued");
    expect(vaultFilesOf(h2)).toEqual([`${o.paymentId}.json`]);
    expect(await h2.core.retrieve({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toMatchObject({ kind: "issued", header: { name: "PAYMENT-SIGNATURE", value: BEARER_CANARY }, expiresAt: EXPIRES_AT });
    expect([h2.outbound.issueCalls, h2.x402.settleCalls]).toEqual([0, 0]);
  });

  test("追記の失敗（行は書かれていない）→ 応答に署名は無く、ファイルは残す。再起動の照合が消し、帰結は unknown", async () => {
    const h = await start();
    const o = await order(h);
    (h.store as unknown as { recordHandoverIssued: () => Promise<never> }).recordHandoverIssued = async () => {
      throw new Error("append failed");
    };
    const result = await buy(h, o.presented);
    expect(result.kind).toBe("paid_no_credential");
    expect(viewOf(result)).toMatchObject({ status: "unknown", terminalReason: "handover_issue_record_unknown" });
    expect(JSON.stringify(result)).not.toContain(BEARER_CANARY);
    expect(vaultFilesOf(h)).toEqual([`${o.paymentId}.json`]);
    expect(eventsOf(h)).toEqual([...SETTLED_ROWS, "handover_issuance_reserved"]);

    const h2 = await restart(h);
    expect(h2.store.byPaymentId(o.paymentId)).toMatchObject({ status: "unknown", terminalReason: "interrupted_after_reservation" });
    expect(vaultFilesOf(h2)).toEqual([]);
    expect(h2.vault.snapshot()).toMatchObject({ count: 0, bytes: 0 });
    const after = await h2.core.retrieve({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A });
    expect(after.kind).toBe("paid_no_credential");
    expect(JSON.stringify(after)).not.toContain(BEARER_CANARY);
    expect(h2.outbound.issueCalls).toBe(0);
    expect(everythingWritten(h2)).not.toContain(BEARER_CANARY);
  });

  test("発行の記録の前提が外れて 1 バイトも書かれなかった → 値を捨て、保管からも消す（handover_store_failed）", async () => {
    const h = await start();
    const o = await order(h);
    (h.store as unknown as { recordHandoverIssued: () => Promise<string> }).recordHandoverIssued = async () => "unavailable";
    const result = await buy(h, o.presented);
    expectUnknown(h, o, result, "handover_store_failed", 1);
    expect(existsSync(vaultFileOf(h, o.paymentId))).toBe(false);
  });
});

describe("complete の報告（zUSDC。設計 §5.6）", () => {
  test("予約の後の unknown では報告しない", async () => {
    const h = await start();
    const o = await order(h, "zusdc");
    h.outbound.issueImpl = async () => ({ ok: false, reason: "x", signed: true });
    const result = await buy(h, o.presented, "zusdc");
    expect(viewOf(result)).toMatchObject({ status: "unknown", terminalReason: "handover_issue_failed" });
    expect(eventsOf(h)).toEqual([...SETTLED_ROWS, "source_released", "handover_issuance_reserved", "unknown"]);
    expect([h.exact.releaseCalls, h.exact.completeCalls.length]).toEqual([1, 0]);
  });

  test("報告が届かなければ source_complete_unreported を残す（応答は変えない）。理由は固定の語だけ", async () => {
    const cases: Array<{ readonly impl: () => Promise<never>; readonly reason: string }> = [
      { impl: async () => ({ outcome: "unreported", reason: "unavailable" }) as never, reason: "unavailable" },
      {
        impl: async () => {
          throw new Error("timeout");
        },
        reason: "unavailable",
      },
      { impl: async () => ({ outcome: "unreported", reason: "https://facilitator.example/x" }) as never, reason: "unavailable" },
      { impl: async () => ({ outcome: "weird" }) as never, reason: "unavailable" },
    ];
    for (const [index, entry] of cases.entries()) {
      const h = await start();
      const value = `${String(index + 1).repeat(64)}`;
      const o = await order(h, "zusdc", ALICE, value);
      h.exact.completeImpl = entry.impl;
      expect((await buy(h, o.presented, "zusdc", ALICE, value)).kind).toBe("issued");
      expect(eventsOf(h).at(-1)).toBe("source_complete_unreported");
      expect(h.journal.records.at(-1)!.patch).toEqual({ outcome: "delivered", reason: entry.reason });
      expect(h.store.byPaymentId(o.paymentId)?.status).toBe("credential_issued");
      // 再送は報告をやり直さない（起動時の掃き出しの仕事）。
      expect((await buy(h, o.presented, "zusdc", ALICE, value)).kind).toBe("issued");
      expect(h.exact.completeCalls.length).toBe(1);
      expect(everythingWritten(h)).not.toContain("facilitator.example");
      await h.close();
      await removeWorkDir(workDir);
      workDir = await makeWorkDir("handover-core-issue-");
    }
  });

  test("complete が none（報告の口を持たないと言う）なら行を書かない", async () => {
    const h = await start();
    const o = await order(h, "zusdc");
    h.exact.completeImpl = async () => ({ outcome: "none" });
    expect((await buy(h, o.presented, "zusdc")).kind).toBe("issued");
    expect(eventsOf(h).at(-1)).toBe("handover_issued");
  });
});

describe("settle の直前の期限（設計 §5.1 の 10）", () => {
  test("予算の予約の後・settle の直前に期限を過ぎた → settle を呼ばない（予約は戻さない）", async () => {
    const h = await start(at("purchase_after_budget", () => h.clock.advance(ACCEPT_BY - T0)));
    const o = await order(h);
    const result = await buy(h, o.presented);
    expect(result).toMatchObject({ kind: "payment_not_completed", reason: "approval_expired" });
    expect(eventsOf(h)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_failed"]);
    expect([h.x402.settleCalls, h.budget.purchases, h.outbound.issueCalls]).toEqual([0, 1, 0]);
  });
});

describe("発行の停止点と再起動（設計 §8、要件 FR-H11・AC-6）: どの点でも再 settle・再署名は 0 回", () => {
  interface Expectation {
    readonly point: HandoverStopPoint;
    readonly pay: Pay;
    readonly rowsBefore: readonly string[];
    readonly issueCallsBefore: number;
    readonly fileBefore: boolean;
    readonly status: string;
    readonly reason?: string;
    readonly kind: string;
    readonly fileAfter: boolean;
  }
  const RELEASED = [...SETTLED_ROWS, "source_released"];
  const cases: Expectation[] = [
    { point: "issue_after_release", pay: "zusdc", rowsBefore: RELEASED, issueCallsBefore: 0, fileBefore: false, status: "paid_undelivered", reason: "interrupted_at_restart", kind: "paid_no_credential", fileAfter: false },
    { point: "issue_after_release", pay: "usdc", rowsBefore: SETTLED_ROWS, issueCallsBefore: 0, fileBefore: false, status: "paid_undelivered", reason: "interrupted_at_restart", kind: "paid_no_credential", fileAfter: false },
    { point: "issue_after_reread", pay: "usdc", rowsBefore: SETTLED_ROWS, issueCallsBefore: 0, fileBefore: false, status: "paid_undelivered", reason: "interrupted_at_restart", kind: "paid_no_credential", fileAfter: false },
    { point: "issue_after_reservation", pay: "usdc", rowsBefore: [...SETTLED_ROWS, "handover_issuance_reserved"], issueCallsBefore: 0, fileBefore: false, status: "unknown", reason: "interrupted_after_reservation", kind: "paid_no_credential", fileAfter: false },
    { point: "issue_after_sign", pay: "zusdc", rowsBefore: [...RELEASED, "handover_issuance_reserved"], issueCallsBefore: 1, fileBefore: false, status: "unknown", reason: "interrupted_after_reservation", kind: "paid_no_credential", fileAfter: false },
    { point: "issue_after_vault_put", pay: "usdc", rowsBefore: [...SETTLED_ROWS, "handover_issuance_reserved"], issueCallsBefore: 1, fileBefore: true, status: "unknown", reason: "interrupted_after_reservation", kind: "paid_no_credential", fileAfter: false },
    { point: "issue_after_recorded", pay: "zusdc", rowsBefore: [...RELEASED, "handover_issuance_reserved", "handover_issued"], issueCallsBefore: 1, fileBefore: true, status: "credential_issued", kind: "issued", fileAfter: true },
  ];
  for (const entry of cases) {
    test(`${entry.point}（${entry.pay}）で止まる → 再起動の後は ${entry.status}${entry.reason === undefined ? "" : ` / ${entry.reason}`}`, async () => {
      const h = await start(stopAt(entry.point));
      const o = await order(h, entry.pay);
      await expect(buy(h, o.presented, entry.pay)).rejects.toThrow("stopped");
      expect(eventsOf(h)).toEqual(entry.rowsBefore);
      expect(h.outbound.issueCalls).toBe(entry.issueCallsBefore);
      expect(existsSync(vaultFileOf(h, o.paymentId))).toBe(entry.fileBefore);
      // 止まっても、購入の lease と宛先ホストの lease は返っている。
      expect(heldLeases(h, HOST_A)).toEqual({ activeGlobal: 0, pendingQuotes: 0, host: 0 });

      const h2 = await restart(h);
      const intent = h2.store.byPaymentId(o.paymentId)!;
      expect(intent.status).toBe(entry.status);
      if (entry.reason !== undefined) expect(intent.terminalReason).toBe(entry.reason);
      expect(existsSync(vaultFileOf(h2, o.paymentId))).toBe(entry.fileAfter);
      const again = await buy(h2, o.presented, entry.pay);
      expect(again.kind).toBe(entry.kind);
      if (entry.kind === "issued") expect((again as HandoverIssuedResult).header.value).toBe(BEARER_CANARY);
      else expect(JSON.stringify(again)).not.toContain(BEARER_CANARY);
      const inbound = inboundOf(h2, entry.pay);
      expect([inbound.verifyCalls, inbound.settleCalls, h2.exact.releaseCalls, h2.outbound.issueCalls, h2.outbound.discoverCalls.length]).toEqual([0, 0, 0, 0, 0]);
      expect(rowsOf(h2, "handover_issued").length).toBe(entry.kind === "issued" ? 1 : 0);
      // 値は保管の外に無い。
      expect(everythingWrittenOutsideVault(h2)).not.toContain(BEARER_CANARY);
      expect(everythingWritten(h2)).not.toContain(ORDER_A);
    });
  }
});

describe("返金の保留（`docs/refund-design.md` §6.3）", () => {
  /** その注文の受信の支払い（settle が返す取引）に、購入の無い支払いとして返金の予定を書く。 */
  async function hold(h: Harness): Promise<string> {
    // 署名を返す形の注文は、購入の時まで journal に無い。受取先は設定の値として渡す。
    const network = "eip155:84532";
    const asset = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
    const payTo = "0x00000000000000000000000000000000000000d1";
    const from = `0x${"22".repeat(20)}`;
    const planned = await h.store.planRefund(
      { inboundKey: `${network}|${TX_REF}`, to: from, amount: "1", asset, network, reason: "claim", manualClaim: true, evidence: { inbound: { block: { number: "1", hash: "0xab" }, amount: "1", payTo, tx: TX_REF, asset, from } } },
      { policy: "manual", sourceRailOf: () => "x402", recipients: [{ network, asset, payTo }] },
    );
    if (!planned.ok) throw new Error(planned.code);
    return planned.refund.refundId;
  }

  test("受信の支払いに返金の予定があれば、発行を予約しない。未発行の終端（refund_hold）で、署名は 0 回。再起動しても同じ", async () => {
    const h = await start();
    const o = await order(h, "usdc");
    await hold(h);
    const result = await buy(h, o.presented, "usdc");
    expect(result.kind).toBe("paid_no_credential");
    expect(viewOf(result)).toMatchObject({ paymentId: o.paymentId, status: "paid_data_unavailable", terminalReason: "refund_hold", legs: { source: "settled", issuance: "none" } });
    expect(h.store.byPaymentId(o.paymentId)).toMatchObject({ status: "paid_undelivered", terminalReason: "refund_hold" });
    expect(rowsOf(h, "handover_issuance_reserved")).toEqual([]);
    expect(rowsOf(h, "handover_authorization")).toEqual([]);
    expect(h.outbound.issueCalls).toBe(0);
    expect(vaultFilesOf(h)).toEqual([]);
    expect(eventsOf(h, o.paymentId).at(-1)).toBe("paid_undelivered");
    // 再起動のあとに同じ支払いを出し直しても、発行しない（終端のまま。行は増えない）。
    const h2 = await restart(h);
    const again = await buy(h2, o.presented, "usdc");
    expect(viewOf(again)).toMatchObject({ paymentId: o.paymentId, status: "paid_data_unavailable", terminalReason: "refund_hold" });
    expect(h2.outbound.issueCalls).toBe(0);
    expect(rowsOf(h2, "handover_issuance_reserved")).toEqual([]);
    expect(vaultFilesOf(h2)).toEqual([]);
  });

  test("予定を書いたあとに再起動しても保留は残る: 再起動のあとの最初の購入が、発行を予約せずに refund_hold で終わる", async () => {
    const h = await start();
    const o = await order(h, "usdc");
    await hold(h);
    const h2 = await restart(h);
    const result = await buy(h2, o.presented, "usdc");
    expect(viewOf(result)).toMatchObject({ paymentId: o.paymentId, status: "paid_data_unavailable", terminalReason: "refund_hold", legs: { source: "settled", issuance: "none" } });
    expect(h2.outbound.issueCalls).toBe(0);
    expect(rowsOf(h2, "handover_issuance_reserved")).toEqual([]);
    expect(rowsOf(h2, "handover_authorization")).toEqual([]);
    expect(vaultFilesOf(h2)).toEqual([]);
  });
});
