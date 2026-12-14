/**
 * この口（credential handover）の記録・journal・store・予算（設計 `docs/credential-handover-design.md` §5.1 の 5・9、§5.4 の 4・8、§6.2、§7、§8。要件 FR-H9・FR-H11・FR-H16・FR-H19）。
 * `handoverFieldsOf` の専用の復元と `handoverInvalid`、行 5 種の往復、再起動の帰結（行から導ける分）、発行予約の二重一意性（秘匿の予約と共有の集合）、
 * `orderDigest` の索引、未決済の昇格の数、受取先の登録、予算の再生の分離、射影。実 journal（一時ファイル）を使う。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, open as openFile, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import type { BudgetLimits } from "../../src/config.js";
import { Budget, HANDOVER_BUDGET_RESERVED_EVENT, type DynamicReservation } from "../../src/core/budget.js";
import { handoverProjectionOf, isInterrupted, isTerminal, toPublicStatus } from "../../src/core/intent.js";
import { openJournal, type Journal } from "../../src/core/journal.js";
import {
  HANDOVER_RECIPIENT_KEY,
  HandoverOrderCollisionError,
  IntentStore,
  handoverBindingOf,
  handoverCreatedPatch,
  handoverFieldsOf,
  intentFromCreated,
  privateBindingOf,
  type HandoverCreatedInput,
} from "../../src/core/store.js";

const runtimeRoot = path.resolve(import.meta.dirname, "../../runtime");
const NETWORK = "eip155:84532";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const PROFILE_ID = "ho-usdc";
const URL = "https://provider.test/v1/paid?x=1";
const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const GEN = "0123456789abcdef0123456789abcdef";
const TERMS = `sha256:${"7".repeat(64)}`;
const ACCEPT_BY = 1_800_000_050_000;
const ISSUE_BY = 1_800_000_080_000;
const EXPIRES_AT = 1_800_000_200_000;
/** 署名の値・注文の値の canary。store には渡さない値で、どこにも現れてはいけない。 */
const BEARER_CANARY = "bearer-canary-eyJ4NDAyVmVyc2lvbiI6Mn0";
const ORDER_CANARY = "c0ffee".repeat(10) + "beef";
const ISSUED = { headerName: "PAYMENT-SIGNATURE", headerSha256: "e".repeat(64), expiresAtMs: EXPIRES_AT, storedBytes: 612 };

const UPSTREAM_OFFER = { scheme: "exact", network: NETWORK, asset: USDC, amount: "10000", payTo: "0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1", maxTimeoutSeconds: 60, extra: { name: "USDC", version: "2" } };

function input(n: number, orderDigest: string, overrides: { pay?: "usdc" | "zusdc"; binding?: string | null } = {}): HandoverCreatedInput {
  const binding = overrides.binding === undefined ? handoverBindingOf(PROFILE_ID, URL, orderDigest, GEN) : overrides.binding;
  return {
    quoteId: `0xho-quote-${n}`,
    principalId: "alice",
    requestId: `ho:${orderDigest}:${GEN}`,
    source: {
      amount: "11000",
      asset: USDC,
      network: NETWORK,
      offer: { scheme: "exact", network: NETWORK, asset: USDC, amount: "11000", payTo: "0xhandover-recipient", maxTimeoutSeconds: 60, extra: { entry: "handover", challengeNonce: `0xho-quote-${n}`, expiresAt: 1_800_000_110, ...(binding === null ? {} : { routeBinding: binding }) } } as HandoverCreatedInput["source"]["offer"],
    },
    destination: { quoted: "10000", asset: USDC, network: NETWORK },
    quoteFingerprint: `sha256:${"0".repeat(64)}`,
    approvalDeadlineMs: ACCEPT_BY,
    handover: { orderDigest, pay: overrides.pay ?? "usdc", profileId: PROFILE_ID, url: URL, gen: GEN, upstreamOffer: UPSTREAM_OFFER, pricing: { upstreamAmount: "10000", converted: "10000", fee: "1000", total: "11000" }, acceptBy: ACCEPT_BY, issueBy: ISSUE_BY, termsFingerprint: TERMS },
  };
}

/** この口の `created` 行（昇格の行）。 */
function created(n: number, orderDigest: string, overrides: Parameters<typeof input>[2] = {}): Record<string, unknown> {
  return handoverCreatedPatch(input(n, orderDigest, overrides)) as Record<string, unknown>;
}

/** `handover` 欄の 1 つを書き換えた行。 */
function withHandover(change: (field: Record<string, unknown>, patch: Record<string, unknown>) => void): Record<string, unknown> {
  const patch = structuredClone(created(1, DIGEST_A));
  change(patch["handover"] as Record<string, unknown>, patch);
  return patch;
}

describe("handoverFieldsOf（専用の復元）", () => {
  test("正しい行は復元し、dynamic・upstream・private の欄を足さない", () => {
    const patch = created(1, DIGEST_A);
    expect(Object.keys(patch).sort()).toEqual(["approvalDeadlineMs", "destination", "handover", "principalId", "quoteFingerprint", "quoteId", "requestId", "routeId", "source"]);
    const fields = handoverFieldsOf(patch);
    expect(fields).toEqual({
      handover: { orderDigest: DIGEST_A, pay: "usdc", profileId: PROFILE_ID, url: URL, method: "GET", gen: GEN, upstreamOffer: UPSTREAM_OFFER, pricing: { upstreamAmount: "10000", converted: "10000", fee: "1000", total: "11000" }, acceptBy: ACCEPT_BY, issueBy: ISSUE_BY, termsFingerprint: TERMS },
    });
    const intent = intentFromCreated("pay-1", "2026-12-04T00:00:00.000Z", patch);
    expect(intent.status).toBe("created");
    expect(intent.handover?.orderDigest).toBe(DIGEST_A);
    expect(intent.routeId).toBe(PROFILE_ID);
    expect(intent.destination.selectedOffer).toEqual(UPSTREAM_OFFER);
    for (const key of ["dynamic", "dynamicInvalid", "dynamicCapInvalid", "upstream", "private", "privateInvalid", "handoverInvalid"]) expect(intent, key).not.toHaveProperty(key);
    // 束縛を持たない受信 offer（束縛は受信 adapter が検証する）も復元する。
    expect(handoverFieldsOf(created(1, DIGEST_A, { binding: null })).handover?.orderDigest).toBe(DIGEST_A);
    expect(handoverFieldsOf(created(1, DIGEST_A, { pay: "zusdc" })).handover?.pay).toBe("zusdc");
  });

  test("handover 欄が無ければ何も足さない（既存の記録は不変）", () => {
    const { handover: _dropped, ...rest } = created(1, DIGEST_A);
    expect(handoverFieldsOf(rest)).toEqual({});
    const intent = intentFromCreated("pay-1", "t", rest);
    expect(intent).not.toHaveProperty("handover");
    expect(intent).not.toHaveProperty("handoverInvalid");
  });

  test("読めない形は handoverInvalid（fail closed）", () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ["欄が object でない", { ...created(1, DIGEST_A), handover: "x" }],
      ["欄が null", { ...created(1, DIGEST_A), handover: null }],
      ["orderDigest が hex 64 字でない", withHandover((field) => (field["orderDigest"] = "A".repeat(64)))],
      ["pay が allowlist の外", withHandover((field) => (field["pay"] = "eth"))],
      ["profileId が空", withHandover((field) => (field["profileId"] = ""))],
      ["url が空", withHandover((field) => (field["url"] = ""))],
      ["url が 2048 B を超える", withHandover((field) => (field["url"] = `https://provider.test/${"a".repeat(2048)}`))],
      ["method が GET でない", withHandover((field) => (field["method"] = "POST"))],
      ["gen が 128 bit の hex でない", withHandover((field) => (field["gen"] = "xyz"))],
      ["upstreamOffer が無い", withHandover((field) => delete field["upstreamOffer"])],
      ["pricing の額が 10 進でない", withHandover((field) => (field["pricing"] = { upstreamAmount: "10000", converted: "10000", fee: "1e3", total: "11000" }))],
      ["converted + fee ≠ total", withHandover((field) => (field["pricing"] = { upstreamAmount: "10000", converted: "10000", fee: "999", total: "11000" }))],
      ["pricing に知らない鍵", withHandover((field) => (field["pricing"] = { upstreamAmount: "10000", converted: "10000", fee: "1000", total: "11000", maxFee: "1" }))],
      ["upstreamAmount ≠ 上流の offer の額", withHandover((field) => (field["upstreamOffer"] = { ...UPSTREAM_OFFER, amount: "9999" }))],
      ["受信 offer の額 ≠ total", withHandover((_field, patch) => (((patch["source"] as Record<string, unknown>)["offer"] as Record<string, unknown>)["amount"] = "10999"))],
      ["受信 offer が無い", withHandover((_field, patch) => delete (patch["source"] as Record<string, unknown>)["offer"])],
      ["selectedOffer が上流の offer と違う", withHandover((_field, patch) => ((patch["destination"] as Record<string, unknown>)["selectedOffer"] = { ...UPSTREAM_OFFER, payTo: "0xother" }))],
      ["acceptBy が正の整数でない", withHandover((field) => (field["acceptBy"] = 0))],
      ["issueBy < acceptBy", withHandover((field) => (field["issueBy"] = ACCEPT_BY - 1))],
      ["指紋の形が違う", withHandover((field) => (field["termsFingerprint"] = "sha256:x"))],
      ["鍵が足りない", withHandover((field) => delete field["termsFingerprint"])],
      ["知らない鍵（注文の値）", withHandover((field) => (field["order"] = ORDER_CANARY))],
      ["知らない鍵（署名の値）", withHandover((field) => (field["headerValue"] = BEARER_CANARY))],
      ["束縛が別の注文", created(1, DIGEST_A, { binding: handoverBindingOf(PROFILE_ID, URL, DIGEST_B, GEN) })],
      ["束縛が別の gen", created(1, DIGEST_A, { binding: handoverBindingOf(PROFILE_ID, URL, DIGEST_A, "f".repeat(32)) })],
      ["束縛が動的の形", created(1, DIGEST_A, { binding: `dynamic|${PROFILE_ID}|GET|${encodeURIComponent(URL)}` })],
      ["束縛が秘匿の形", created(1, DIGEST_A, { binding: privateBindingOf(PROFILE_ID, "GET", URL, DIGEST_A) })],
      ["dynamic 欄がある", { ...created(1, DIGEST_A), dynamic: { profileId: PROFILE_ID } }],
      ["upstream 欄がある", { ...created(1, DIGEST_A), upstream: { url: URL, method: "GET" } }],
      ["private 欄がある", { ...created(1, DIGEST_A), private: {} }],
    ];
    for (const [name, patch] of cases) {
      expect(handoverFieldsOf(patch), name).toEqual({ handoverInvalid: true });
      const intent = intentFromCreated("pay-1", "t", patch);
      expect(intent.handoverInvalid, name).toBe(true);
      expect(intent.handover, name).toBeUndefined();
    }
  });
});

describe("状態 credential_issued", () => {
  test("公開の語は credential_issued（delivered ではない）。終端で、再起動の中断の対象ではない", () => {
    expect(toPublicStatus("credential_issued")).toBe("credential_issued");
    expect(isTerminal("credential_issued")).toBe(true);
    expect(isInterrupted("credential_issued")).toBe(false);
  });
});

let workDir: string;
let journalPath: string;
const opened: Journal[] = [];

beforeEach(async () => {
  await mkdir(runtimeRoot, { recursive: true });
  workDir = await mkdtemp(path.join(runtimeRoot, "handover-store-"));
  journalPath = path.join(workDir, "journal.ndjson");
});
afterEach(async () => {
  await closeAll();
  await rm(workDir, { recursive: true, force: true });
});

async function closeAll(): Promise<void> {
  while (opened.length > 0) await opened.pop()!.close();
}

async function load(): Promise<{ store: IntentStore; journal: Journal }> {
  const journal = await openJournal({ journalPath });
  opened.push(journal);
  const store = await IntentStore.load(journal);
  return { store, journal };
}

async function reopen(): Promise<{ store: IntentStore; journal: Journal }> {
  await closeAll();
  return load();
}

const BOUND = { digest: "d".repeat(64), payer: `0x${"1".repeat(40)}`, validBefore: 1_800_000_100 };

/** 昇格 → 結び付け → `source_pending` → `source_settled`。 */
async function settled(store: IntentStore, paymentId: string, n: number, orderDigest: string, eventId = `0xnonce-${n}`, pay: "usdc" | "zusdc" = "usdc"): Promise<void> {
  await store.append(paymentId, "created", created(n, orderDigest, { pay }));
  await store.append(paymentId, "source_credential_bound", BOUND);
  await store.append(paymentId, "source_pending", {});
  await store.append(paymentId, "source_settled", { txRef: `0xtx-${paymentId}`, eventId });
}

const identityOf = (paymentId: string, eventId: string): string => `x402|${NETWORK}|0xtx-${paymentId}|${eventId}`;

async function rows(): Promise<{ paymentId: string; event: string; patch: Record<string, unknown> }[]> {
  const text = await readFile(journalPath, "utf8").catch(() => "");
  return text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { paymentId: string; event: string; patch: Record<string, unknown> });
}

const eventsOf = async (paymentId: string): Promise<string[]> => (await rows()).filter((row) => row.paymentId === paymentId).map((row) => row.event);

describe("行の往復（store を開き直しても同じ）", () => {
  test("created → 結び付け → pending → settled → 予算の予約 → 発行の予約 → 発行 → 期限、と受取先の登録", async () => {
    const reservation = { legs: [{ network: NETWORK, asset: USDC, amount: "11000" }] };
    let before;
    {
      const { store } = await load();
      await store.append("pay-1", "created", created(1, DIGEST_A));
      await store.append("pay-1", "source_credential_bound", BOUND);
      await store.append("pay-1", "source_pending", {});
      await store.append("pay-1", HANDOVER_BUDGET_RESERVED_EVENT, { reservation });
      expect(store.byPaymentId("pay-1")?.status).toBe("source_pending");
      await store.append("pay-1", "source_settled", { txRef: "0xtx-pay-1", eventId: "0xnonce-1" });
      expect(await store.reserveHandoverIssuance("pay-1", DIGEST_A, identityOf("pay-1", "0xnonce-1"))).toBe("reserved");
      // 予約は状態を変えない。
      expect(store.byPaymentId("pay-1")?.status).toBe("source_settled");
      expect(await store.recordHandoverIssued("pay-1", ISSUED)).toBe("recorded");
      expect(store.byPaymentId("pay-1")?.status).toBe("credential_issued");
      expect(await store.recordHandoverCredentialExpired("pay-1")).toBe("recorded");
      expect(await store.registerHandoverRecipient({ network: NETWORK, asset: USDC, payTo: "0xAbC0000000000000000000000000000000000001" })).toBe("registered");
      before = store.byPaymentId("pay-1");
      expect(before).toMatchObject({
        status: "credential_issued",
        boundCredential: BOUND,
        source: { txRef: "0xtx-pay-1", eventId: "0xnonce-1", outcome: "settled" },
        destination: { outcome: "unknown" },
        handover: { orderDigest: DIGEST_A, budgetReservation: reservation, reservation: { orderDigest: DIGEST_A, inboundIdentity: identityOf("pay-1", "0xnonce-1") }, issuance: ISSUED, expired: true },
      });
    }
    expect(await eventsOf("pay-1")).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_settled", "handover_issuance_reserved", "handover_issued", "handover_credential_expired"]);
    const { store } = await reopen();
    expect(store.byPaymentId("pay-1")).toEqual(before);
    expect(store.hasIssuedOrder(DIGEST_A)).toBe(true);
    expect(store.hasConsumedInbound(identityOf("pay-1", "0xnonce-1"))).toBe(true);
    expect(store.handoverByOrderDigest(DIGEST_A)).toEqual({ kind: "found", paymentId: "pay-1" });
    expect(store.handoverRecipients()).toEqual([{ network: NETWORK, asset: USDC, payTo: "0xAbC0000000000000000000000000000000000001" }]);
    expect(store.handoverIntents()).toEqual([
      { paymentId: "pay-1", status: "credential_issued", invalid: false, orderDigest: DIGEST_A, bound: true, settled: true, reservedIssuance: true, issued: true, expiredRow: true, expiresAtMs: EXPIRES_AT, headerSha256: ISSUED.headerSha256, storedBytes: 612 },
    ]);
    // 開き直しで行は増えない（終端）。
    expect(await eventsOf("pay-1")).toHaveLength(8);
  });

  test("形の壊れた発行の記録の行は起動を止める。前提の無い発行・期限の記録は 1 バイトも書かない", async () => {
    const { store, journal } = await load();
    await settled(store, "pay-1", 1, DIGEST_A);
    // 予約の前の発行の記録は書かない。
    expect(await store.recordHandoverIssued("pay-1", ISSUED)).toBe("unavailable");
    expect(await store.recordHandoverCredentialExpired("pay-1")).toBe("unavailable");
    expect(await store.reserveHandoverIssuance("pay-1", DIGEST_A, "id-1")).toBe("reserved");
    for (const bad of [{ ...ISSUED, headerSha256: "nope" }, { ...ISSUED, expiresAtMs: 0 }, { ...ISSUED, storedBytes: -1 }, { ...ISSUED, headerName: "PAYMENT SIGNATURE" }]) {
      expect(await store.recordHandoverIssued("pay-1", bad)).toBe("unavailable");
    }
    expect(await store.recordHandoverIssued("pay-unknown", ISSUED)).toBe("unavailable");
    expect(await eventsOf("pay-1")).toEqual(["created", "source_credential_bound", "source_pending", "source_settled", "handover_issuance_reserved"]);
    expect(await store.recordHandoverIssued("pay-1", ISSUED)).toBe("recorded");
    // 2 つ目の発行の記録は書かない。期限の行は 1 回だけ。
    expect(await store.recordHandoverIssued("pay-1", { ...ISSUED, headerSha256: "f".repeat(64) })).toBe("unavailable");
    expect(await store.recordHandoverCredentialExpired("pay-1")).toBe("recorded");
    expect(await store.recordHandoverCredentialExpired("pay-1")).toBe("recorded");
    expect((await eventsOf("pay-1")).filter((event) => event === "handover_credential_expired")).toHaveLength(1);
    expect(store.byPaymentId("pay-1")?.handover?.issuance).toEqual(ISSUED);
    await journal.append({ paymentId: "pay-1", event: "handover_issued", patch: { headerName: "PAYMENT-SIGNATURE", headerSha256: "nope", expiresAtMs: EXPIRES_AT, storedBytes: 1 } });
    await closeAll();
    await expect(load()).rejects.toThrow(/malformed handover_issued/);
  });

  test("発行の記録の fsync の失敗は reject（成否不明）。状態は進まない", async () => {
    const { store } = await load();
    await settled(store, "pay-1", 1, DIGEST_A);
    expect(await store.reserveHandoverIssuance("pay-1", DIGEST_A, "id-1")).toBe("reserved");
    const probe = await openFile(path.join(workDir, "fsync-probe"), "a");
    const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
    await probe.close();
    const spy = vi.spyOn(proto, "sync").mockRejectedValueOnce(new Error("fsync failed"));
    try {
      await expect(store.recordHandoverIssued("pay-1", ISSUED)).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(store.byPaymentId("pay-1")?.status).toBe("source_settled");
    // 行は disk に届いている: 再起動の後は、残った行から発行済みと読める（設計 §6.4。保管との照合は呼び出し側）。
    const reopened = await reopen();
    expect(reopened.store.byPaymentId("pay-1")?.status).toBe("credential_issued");
  });
});

describe("再起動の帰結（設計 §8 の表の、行から導ける分）", () => {
  test("created（結び付きなし・あり）は created のまま。行を足さない", async () => {
    {
      const { store } = await load();
      await store.append("pay-1", "created", created(1, DIGEST_A));
      await store.append("pay-2", "created", created(2, DIGEST_B));
      await store.append("pay-2", "source_credential_bound", BOUND);
    }
    const { store } = await reopen();
    expect(store.handoverIntents()).toEqual([
      { paymentId: "pay-1", status: "created", invalid: false, orderDigest: DIGEST_A, bound: false, settled: false, reservedIssuance: false, issued: false, expiredRow: false },
      { paymentId: "pay-2", status: "created", invalid: false, orderDigest: DIGEST_B, bound: true, settled: false, reservedIssuance: false, issued: false, expiredRow: false },
    ]);
    expect(store.byPaymentId("pay-2")?.boundCredential).toEqual(BOUND);
    expect(await rows()).toHaveLength(3);
  });

  test("source_pending → 受信レグ unknown（今の規則）", async () => {
    {
      const { store } = await load();
      await store.append("pay-1", "created", created(1, DIGEST_A));
      await store.append("pay-1", "source_credential_bound", BOUND);
      await store.append("pay-1", "source_pending", {});
    }
    const { store } = await reopen();
    const intent = store.byPaymentId("pay-1")!;
    expect(intent.status).toBe("unknown");
    expect(intent.terminalReason).toBe("interrupted_at_restart");
    expect(intent.destination.outcome).toBe("none");
    expect(intent.source.txRef).toBeUndefined();
    expect((await eventsOf("pay-1")).at(-1)).toBe("unknown");
  });

  test("source_settled（release の有無に依らず。予約の行なし）→ paid_undelivered／interrupted_at_restart。後ろの complete の行は判定を変えない", async () => {
    {
      const { store } = await load();
      await settled(store, "pay-1", 1, DIGEST_A);
      await settled(store, "pay-2", 2, DIGEST_B, "0xnonce-2", "zusdc");
      await store.append("pay-2", "source_released", { deliveryKey: "dk", txRef: "0xrel", eventId: "0xev" });
      await store.append("pay-2", "source_complete_unreported", { outcome: "failed", reason: "unavailable" });
      expect(store.byPaymentId("pay-2")?.status).toBe("source_settled");
    }
    const { store } = await reopen();
    for (const paymentId of ["pay-1", "pay-2"]) {
      const intent = store.byPaymentId(paymentId)!;
      expect(intent.status, paymentId).toBe("paid_undelivered");
      expect(intent.terminalReason, paymentId).toBe("interrupted_at_restart");
      expect(intent.destination.outcome, paymentId).toBe("not_sent");
      expect(intent.handover?.issuance, paymentId).toBeUndefined();
    }
    expect(store.hasIssuedOrder(DIGEST_A)).toBe(false);
    expect(store.handoverIntents().map((state) => [state.settled, state.reservedIssuance, state.issued])).toEqual([[true, false, false], [true, false, false]]);
    // もう一度開き直しても変わらない（終端）。
    const again = await reopen();
    expect(again.store.byPaymentId("pay-1")?.status).toBe("paid_undelivered");
    expect((await eventsOf("pay-1")).filter((event) => event === "paid_undelivered")).toHaveLength(1);
  });

  test("発行の予約の行あり・発行の記録なし → unknown／interrupted_after_reservation（予約は消費済みのまま。complete の行が後ろにあっても同じ）", async () => {
    {
      const { store } = await load();
      await settled(store, "pay-1", 1, DIGEST_A);
      expect(await store.reserveHandoverIssuance("pay-1", DIGEST_A, identityOf("pay-1", "0xnonce-1"))).toBe("reserved");
      await settled(store, "pay-2", 2, DIGEST_B, "0xnonce-2", "zusdc");
      await store.append("pay-2", "source_released", { deliveryKey: "dk", txRef: "0xrel", eventId: "0xev" });
      expect(await store.reserveHandoverIssuance("pay-2", DIGEST_B, identityOf("pay-2", "0xnonce-2"))).toBe("reserved");
      await store.append("pay-2", "source_complete_unreported", { outcome: "failed", reason: "unavailable" });
    }
    const { store } = await reopen();
    for (const [paymentId, digest] of [["pay-1", DIGEST_A], ["pay-2", DIGEST_B]] as const) {
      const intent = store.byPaymentId(paymentId)!;
      expect(intent.status, paymentId).toBe("unknown");
      expect(intent.terminalReason, paymentId).toBe("interrupted_after_reservation");
      expect(intent.destination.outcome, paymentId).toBe("unknown");
      expect(store.hasIssuedOrder(digest), paymentId).toBe(true);
    }
    expect(store.hasConsumedInbound(identityOf("pay-1", "0xnonce-1"))).toBe(true);
    expect(store.handoverIntents().map((state) => [state.status, state.reservedIssuance, state.issued])).toEqual([["unknown", true, false], ["unknown", true, false]]);
    // 終端の後に発行の記録は書けない（再署名しない）。
    expect(await store.recordHandoverIssued("pay-1", ISSUED)).toBe("unavailable");
    expect(store.byPaymentId("pay-1")?.status).toBe("unknown");
  });

  test("発行の記録あり → credential_issued のまま。期限・complete の行が後ろに付いても状態は変わらない", async () => {
    {
      const { store } = await load();
      await settled(store, "pay-1", 1, DIGEST_A, "0xnonce-1", "zusdc");
      await store.append("pay-1", "source_released", { deliveryKey: "dk", txRef: "0xrel", eventId: "0xev" });
      await store.reserveHandoverIssuance("pay-1", DIGEST_A, "id-1");
      await store.recordHandoverIssued("pay-1", ISSUED);
      await store.append("pay-1", "source_complete_unreported", { outcome: "delivered", reason: "unavailable" });
      expect(store.byPaymentId("pay-1")?.status).toBe("credential_issued");
      await store.append("pay-1", "source_completed", { outcome: "delivered" });
      expect(store.byPaymentId("pay-1")?.status).toBe("credential_issued");
      expect(store.byPaymentId("pay-1")?.source.release?.completed?.outcome).toBe("delivered");
    }
    let { store } = await reopen();
    expect(store.byPaymentId("pay-1")?.status).toBe("credential_issued");
    expect(store.handoverIntents()[0]).toMatchObject({ issued: true, expiredRow: false, expiresAtMs: EXPIRES_AT, headerSha256: ISSUED.headerSha256 });
    expect(handoverProjectionOf(store.byPaymentId("pay-1")!, EXPIRES_AT - 1)?.artifact).toBe("stored");
    // 期限を過ぎていれば、期限の行が無くても artifact は expired。
    expect(handoverProjectionOf(store.byPaymentId("pay-1")!, EXPIRES_AT)?.artifact).toBe("expired");
    await store.recordHandoverCredentialExpired("pay-1");
    expect(store.byPaymentId("pay-1")?.status).toBe("credential_issued");
    ({ store } = await reopen());
    expect(store.byPaymentId("pay-1")?.status).toBe("credential_issued");
    expect(store.handoverIntents()[0]).toMatchObject({ issued: true, expiredRow: true });
    expect(handoverProjectionOf(store.byPaymentId("pay-1")!, 1)?.artifact).toBe("expired");
    expect((await eventsOf("pay-1")).slice(-4)).toEqual(["handover_issued", "source_complete_unreported", "source_completed", "handover_credential_expired"]);
  });

  test("その他の終端（source_failed・paid_undelivered・unknown）は変えない", async () => {
    {
      const { store } = await load();
      await store.append("pay-1", "created", created(1, DIGEST_A));
      await store.append("pay-1", "source_credential_bound", BOUND);
      await store.append("pay-1", "source_failed", { outcome: "not_sent", reason: "offer_changed", settleStarted: false });
      await settled(store, "pay-2", 2, DIGEST_B);
      await store.append("pay-2", "paid_undelivered", { outcome: "not_sent", reason: "approval_expired" });
      await settled(store, "pay-3", 3, "c".repeat(64));
      await store.reserveHandoverIssuance("pay-3", "c".repeat(64), "id-3");
      await store.append("pay-3", "unknown", { outcome: "unknown", reason: "handover_issue_failed" });
    }
    const before = (await rows()).length;
    const { store } = await reopen();
    expect([store.byPaymentId("pay-1")?.status, store.byPaymentId("pay-1")?.terminalReason]).toEqual(["source_failed", "offer_changed"]);
    expect([store.byPaymentId("pay-2")?.status, store.byPaymentId("pay-2")?.terminalReason]).toEqual(["paid_undelivered", "approval_expired"]);
    expect([store.byPaymentId("pay-3")?.status, store.byPaymentId("pay-3")?.terminalReason]).toEqual(["unknown", "handover_issue_failed"]);
    expect(await rows()).toHaveLength(before);
  });
});

describe("reserveHandoverIssuance（二重一意性 FR-H9）", () => {
  test("source_settled のこの口の注文にだけ予約でき、注文と受信支払いの両方を消費する", async () => {
    const { store } = await load();
    await store.append("pay-0", "created", created(9, "9".repeat(64)));
    expect(await store.reserveHandoverIssuance("pay-0", "9".repeat(64), "id-0")).toBe("unavailable"); // settle の前
    await settled(store, "pay-1", 1, DIGEST_A);
    const identity = identityOf("pay-1", "0xnonce-1");
    expect(await store.reserveHandoverIssuance("pay-1", DIGEST_B, identity)).toBe("unavailable"); // 別の注文の digest
    expect(await store.reserveHandoverIssuance("pay-1", "nope", identity)).toBe("unavailable");
    expect(await store.reserveHandoverIssuance("pay-1", DIGEST_A, "")).toBe("unavailable");
    expect(await store.reserveHandoverIssuance("pay-missing", DIGEST_A, identity)).toBe("unavailable");
    expect(store.hasIssuedOrder(DIGEST_A)).toBe(false);
    expect(await store.reserveHandoverIssuance("pay-1", DIGEST_A, identity)).toBe("reserved");
    expect(store.byPaymentId("pay-1")?.handover?.reservation).toEqual({ orderDigest: DIGEST_A, inboundIdentity: identity });
    expect(store.hasIssuedOrder(DIGEST_A)).toBe(true);
    expect(store.hasConsumedInbound(identity)).toBe(true);
    // 同じ注文の 2 回目（別の受信支払いでも）は書かない。
    expect(await store.reserveHandoverIssuance("pay-1", DIGEST_A, "another-identity")).toBe("unavailable");
    expect((await rows()).filter((row) => row.event === "handover_issuance_reserved")).toEqual([expect.objectContaining({ paymentId: "pay-1", patch: { orderDigest: DIGEST_A, inboundIdentity: identity } })]);
  });

  test("(a) 同じ注文の digest を持つ 2 つの記録（曖昧）でも、発行は 1 回: 2 つ目は collision", async () => {
    {
      // 同じ digest の 2 つ目の `created` は store からは書けないので、journal に直接置く。
      const journal = await openJournal({ journalPath });
      opened.push(journal);
      await journal.append({ paymentId: "pay-1", event: "created", patch: created(1, DIGEST_A) });
      await journal.append({ paymentId: "pay-2", event: "created", patch: created(2, DIGEST_A) });
    }
    const { store } = await reopen();
    expect(store.handoverByOrderDigest(DIGEST_A)).toEqual({ kind: "ambiguous" });
    for (const paymentId of ["pay-1", "pay-2"]) {
      await store.append(paymentId, "source_pending", {});
      await store.append(paymentId, "source_settled", { txRef: `0xtx-${paymentId}`, eventId: `0x${paymentId}` });
    }
    const [first, second] = await Promise.all([store.reserveHandoverIssuance("pay-1", DIGEST_A, "id-1"), store.reserveHandoverIssuance("pay-2", DIGEST_A, "id-2")]);
    expect([first, second].sort()).toEqual(["collision", "reserved"]);
    expect((await rows()).filter((row) => row.event === "handover_issuance_reserved")).toHaveLength(1);
  });

  test("(b) 別の注文・同じ受信支払い → collision（同時要求も直列化される）", async () => {
    const { store } = await load();
    await settled(store, "pay-1", 1, DIGEST_A, "0xshared");
    await settled(store, "pay-2", 2, DIGEST_B, "0xshared");
    const shared = `x402|${NETWORK}|0xtx-shared|0xshared`;
    const [first, second] = await Promise.all([store.reserveHandoverIssuance("pay-1", DIGEST_A, shared), store.reserveHandoverIssuance("pay-2", DIGEST_B, shared)]);
    expect([first, second]).toEqual(["reserved", "collision"]);
    expect(store.hasIssuedOrder(DIGEST_B)).toBe(false);
    expect(store.byPaymentId("pay-2")?.status).toBe("source_settled");
    expect(store.byPaymentId("pay-2")?.handover?.reservation).toBeUndefined();
    expect((await rows()).filter((row) => row.event === "handover_issuance_reserved")).toHaveLength(1);
  });

  test("(c) (a)(b) は再起動の後にも効く", async () => {
    {
      const { store } = await load();
      await settled(store, "pay-1", 1, DIGEST_A, "0xa");
      expect(await store.reserveHandoverIssuance("pay-1", DIGEST_A, "id-a")).toBe("reserved");
    }
    const { store } = await reopen();
    expect(store.hasIssuedOrder(DIGEST_A)).toBe(true);
    expect(store.hasConsumedInbound("id-a")).toBe(true);
    await settled(store, "pay-2", 2, DIGEST_B, "0xb");
    expect(await store.reserveHandoverIssuance("pay-2", DIGEST_B, "id-a")).toBe("collision");
    expect(await store.reserveHandoverIssuance("pay-2", DIGEST_B, "id-b")).toBe("reserved");
    // 終端になった注文（再起動で unknown）は予約し直せない。
    expect(await store.reserveHandoverIssuance("pay-1", DIGEST_A, "id-c")).toBe("unavailable");
  });

  test("(d) journal の fsync の失敗は unavailable: 集合に入らず、journal は以後の追記を拒む", async () => {
    const { store } = await load();
    await settled(store, "pay-1", 1, DIGEST_A);
    const probe = await openFile(path.join(workDir, "fsync-probe"), "a");
    const proto = Object.getPrototypeOf(probe) as { sync: () => Promise<void> };
    await probe.close();
    const spy = vi.spyOn(proto, "sync").mockRejectedValueOnce(new Error("fsync failed"));
    try {
      expect(await store.reserveHandoverIssuance("pay-1", DIGEST_A, "id-1")).toBe("unavailable");
    } finally {
      spy.mockRestore();
    }
    expect(store.hasIssuedOrder(DIGEST_A)).toBe(false);
    expect(store.hasConsumedInbound("id-1")).toBe(false);
    expect(store.byPaymentId("pay-1")?.handover?.reservation).toBeUndefined();
    await expect(store.append("pay-1", "unknown", { outcome: "unknown", reason: "x" })).rejects.toThrow();
  });

  test("形の壊れた予約の行・注文と合わない予約の行は起動を止める", async () => {
    {
      const { store, journal } = await load();
      await settled(store, "pay-1", 1, DIGEST_A);
      await journal.append({ paymentId: "pay-9", event: "handover_issuance_reserved", patch: { orderDigest: "nope", inboundIdentity: "" } });
    }
    await closeAll();
    await expect(load()).rejects.toThrow(/malformed handover_issuance_reserved/);
    await closeAll();
    await rm(journalPath);
    {
      const { store, journal } = await load();
      await settled(store, "pay-1", 1, DIGEST_A);
      await journal.append({ paymentId: "pay-1", event: "handover_issuance_reserved", patch: { orderDigest: DIGEST_B, inboundIdentity: "id-1" } });
    }
    await closeAll();
    await expect(load()).rejects.toThrow(/does not match the recorded order/);
  });
});

/** 秘匿購入の `created` 行（`tests/unit/private-store.test.ts` と同じ作り）。 */
const ENVELOPE = {
  version: "phase5-intent-v1",
  order: (JSON.parse(readFileSync(path.join(import.meta.dirname, "../fixtures/private/golden/post-intent.json"), "utf8")) as { order: { order_id: string; request: { body_commitment_hex: string } } }).order,
  outbound: { protocol: "x402", network: NETWORK, asset: USDC, payTo: "0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1", maxAmount: "10000" },
  inbound: { network: NETWORK, asset: USDC, maxTotal: "20000" },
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
    source: { amount: "11000", asset: USDC, network: NETWORK, offer: { scheme: "exact", network: NETWORK, asset: USDC, amount: "11000", payTo: "0xrouter", maxTimeoutSeconds: 60, extra: { challengeNonce: quoteId, expiresAt: 1_800_000_060, routeBinding: privateBindingOf("priv-x402", "POST", PRIVATE_URL, INTENT_SHA) } } },
    destination: { quoted: "10000", asset: USDC, network: NETWORK, selectedOffer: UPSTREAM_OFFER },
    quoteFingerprint: `sha256:${"0".repeat(64)}`,
    routeFingerprint: `sha256:${"1".repeat(64)}`,
    approvalDeadlineMs: 1_800_000_050_000,
    upstream: { url: PRIVATE_URL, method: "POST", body: "{}", bodySha256: createHash("sha256").update("{}").digest("hex") },
    dynamic: {
      profileId: "priv-x402",
      profile: { profileId: "priv-x402", sourceRail: "x402", rail: "x402", source: { network: NETWORK, asset: USDC, decimals: 6, payTo: "0xrouter" }, destination: { scheme: "exact", network: NETWORK, asset: USDC, decimals: 6 } },
      pricing: { upstreamAmount: "10000", converted: "10000", fee: "1000", total: "11000" },
      ownerKeyHash: `sha256:${"2".repeat(64)}`,
      reservation: { legs: [{ network: NETWORK, asset: USDC, amount: "11000" }] },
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

async function privateSettled(store: IntentStore, paymentId: string, quoteId: string): Promise<void> {
  await store.append(paymentId, "created", privateCreated(quoteId));
  expect(store.byPaymentId(paymentId)?.private?.intentSha256).toBe(INTENT_SHA);
  await store.append(paymentId, "source_pending", {});
  await store.append(paymentId, "source_settled", { txRef: "0xtx-shared", eventId: "0xshared" });
}

describe("秘匿購入の予約との衝突（同じ受信支払いからの発行は入口をまたいでも 1 回）", () => {
  const shared = `x402|${NETWORK}|0xtx-shared|0xshared`;

  test("秘匿の予約が先 → この口の予約は collision（再起動の後も）", async () => {
    {
      const { store } = await load();
      await privateSettled(store, "pay-p", "0xq-private");
      await settled(store, "pay-h", 1, DIGEST_A, "0xshared");
      expect(await store.reservePrivateIssuance("pay-p", INTENT_SHA, shared)).toBe("reserved");
      expect(await store.reserveHandoverIssuance("pay-h", DIGEST_A, shared)).toBe("collision");
      expect(store.hasIssuedOrder(DIGEST_A)).toBe(false);
      expect(store.byPaymentId("pay-h")?.status).toBe("source_settled");
    }
    const { store } = await reopen();
    await settled(store, "pay-h2", 2, DIGEST_B, "0xshared");
    expect(await store.reserveHandoverIssuance("pay-h2", DIGEST_B, shared)).toBe("collision");
    expect((await rows()).filter((row) => row.event === "handover_issuance_reserved")).toHaveLength(0);
  });

  test("この口の予約が先 → 秘匿の予約は collision（再起動の後も）", async () => {
    {
      const { store } = await load();
      await settled(store, "pay-h", 1, DIGEST_A, "0xshared");
      await privateSettled(store, "pay-p", "0xq-private");
      expect(await store.reserveHandoverIssuance("pay-h", DIGEST_A, shared)).toBe("reserved");
      expect(await store.reservePrivateIssuance("pay-p", INTENT_SHA, shared)).toBe("collision");
      expect(store.hasIssuedIntent(INTENT_SHA)).toBe(false);
      expect(store.byPaymentId("pay-p")?.status).toBe("source_settled");
      // 別の受信支払いなら秘匿の予約は通る（集合は受信支払いごと）。
    }
    const { store } = await reopen();
    await store.append("pay-p2", "created", { ...privateCreated("0xq-private-2"), requestId: "r-private-2" });
    await store.append("pay-p2", "source_pending", {});
    await store.append("pay-p2", "source_settled", { txRef: "0xtx-shared", eventId: "0xshared" });
    expect(await store.reservePrivateIssuance("pay-p2", INTENT_SHA, shared)).toBe("collision");
    expect(await store.reservePrivateIssuance("pay-p2", INTENT_SHA, `x402|${NETWORK}|0xtx-other|0xother`)).toBe("reserved");
    expect((await rows()).filter((row) => row.event === "private_issuance_reserved")).toHaveLength(1);
  });

  test("同時: 秘匿とこの口が同じ受信支払いを取り合えば、片方だけが予約する", async () => {
    const { store } = await load();
    await settled(store, "pay-h", 1, DIGEST_A, "0xshared");
    await privateSettled(store, "pay-p", "0xq-private");
    const results = await Promise.all([store.reserveHandoverIssuance("pay-h", DIGEST_A, shared), store.reservePrivateIssuance("pay-p", INTENT_SHA, shared)]);
    expect([...results].sort()).toEqual(["collision", "reserved"]);
    expect((await rows()).filter((row) => row.event.endsWith("_issuance_reserved"))).toHaveLength(1);
  });
});

describe("orderDigest の索引（設計 §4.1）", () => {
  test("無い・ある・曖昧。昇格した注文の値に 2 つ目の created は書けない", async () => {
    const { store, journal } = await load();
    expect(store.handoverByOrderDigest(DIGEST_A)).toEqual({ kind: "none" });
    await store.append("pay-1", "created", created(1, DIGEST_A));
    expect(store.handoverByOrderDigest(DIGEST_A)).toEqual({ kind: "found", paymentId: "pay-1" });
    expect(store.handoverByOrderDigest(DIGEST_B)).toEqual({ kind: "none" });
    const before = (await rows()).length;
    await expect(store.append("pay-2", "created", created(2, DIGEST_A))).rejects.toBeInstanceOf(HandoverOrderCollisionError);
    expect(await rows()).toHaveLength(before);
    expect(store.byPaymentId("pay-2")).toBeUndefined();
    expect(store.handoverByOrderDigest(DIGEST_A)).toEqual({ kind: "found", paymentId: "pay-1" });
    // journal に 2 つ目が現れたら（store を通らない行）、以後どちらも引かない。
    await journal.append({ paymentId: "pay-3", event: "created", patch: created(3, DIGEST_A) });
    const reopened = await reopen();
    expect(reopened.store.handoverByOrderDigest(DIGEST_A)).toEqual({ kind: "ambiguous" });
    expect(reopened.store.byPaymentId("pay-1")?.handover?.orderDigest).toBe(DIGEST_A);
    await expect(reopened.store.append("pay-4", "created", created(4, DIGEST_A))).rejects.toBeInstanceOf(HandoverOrderCollisionError);
    const again = await reopen();
    expect(again.store.handoverByOrderDigest(DIGEST_A)).toEqual({ kind: "ambiguous" });
  });

  test("欄の読めない行（handoverInvalid）も、digest が読めれば値を占める。ほかの口の購入は索引に入らない", async () => {
    const { store } = await load();
    await store.append("pay-1", "created", withHandover((field) => (field["gen"] = "bad")));
    expect(store.byPaymentId("pay-1")?.handoverInvalid).toBe(true);
    expect(store.handoverByOrderDigest(DIGEST_A)).toEqual({ kind: "found", paymentId: "pay-1" });
    expect(store.handoverIntents()).toEqual([{ paymentId: "pay-1", status: "created", invalid: true, bound: false, settled: false, reservedIssuance: false, issued: false, expiredRow: false }]);
    await store.append("pay-p", "created", privateCreated("0xq-private"));
    expect(store.handoverIntents()).toHaveLength(1);
    // 実行しない: 読めない注文には発行の予約ができない。
    await store.append("pay-1", "source_pending", {});
    await store.append("pay-1", "source_settled", { txRef: "0xtx", eventId: "0xev" });
    expect(await store.reserveHandoverIssuance("pay-1", DIGEST_A, "id-1")).toBe("unavailable");
  });
});

describe("未決済の昇格の数（設計 §5.1 の 4）", () => {
  test("昇格したが source_settled に至らない注文を、created の時刻で直近 24 時間だけ数える。journal から数え直せる", async () => {
    const HOUR = 3_600_000;
    let now: number;
    {
      const { store } = await load();
      expect(store.unsettledHandoverPromotions(Date.now())).toBe(0);
      await store.append("pay-1", "created", created(1, "1".repeat(64))); // 結び付きなしの created
      await store.append("pay-2", "created", created(2, "2".repeat(64)));
      await store.append("pay-2", "source_credential_bound", BOUND);
      await store.append("pay-2", "source_failed", { outcome: "rejected", reason: "payment_rejected" }); // verify の拒否
      await store.append("pay-3", "created", created(3, "3".repeat(64)));
      await store.append("pay-3", "source_pending", {}); // 再起動で unknown（settle に至っていない）
      await settled(store, "pay-4", 4, "4".repeat(64)); // settle 済み: 数えない
      await settled(store, "pay-5", 5, "5".repeat(64));
      await store.append("pay-5", "paid_undelivered", { outcome: "not_sent", reason: "offer_changed" }); // settle 済みの未発行: 数えない
      await store.append("pay-p", "created", privateCreated("0xq-private")); // ほかの口: 数えない
      now = Date.now();
      expect(store.unsettledHandoverPromotions(now)).toBe(3);
    }
    const { store } = await reopen();
    expect(store.byPaymentId("pay-3")?.status).toBe("unknown");
    expect(store.unsettledHandoverPromotions(now)).toBe(3);
    expect(store.unsettledHandoverPromotions(now + 23 * HOUR)).toBe(3);
    expect(store.unsettledHandoverPromotions(now + 25 * HOUR)).toBe(0);
    expect(store.unsettledHandoverPromotions(now + 2 * HOUR, HOUR)).toBe(0);
    // 後から settle に至れば数えない。
    await store.append("pay-1", "source_pending", {});
    await store.append("pay-1", "source_settled", { txRef: "0xtx-late", eventId: "0xlate" });
    expect(store.unsettledHandoverPromotions(now)).toBe(2);
  });
});

describe("受取先の登録（設計 §5.3）", () => {
  test("未登録なら 1 行、登録済みなら書かない（大文字小文字を区別しない）。再起動をまたいで残り、購入の表には現れない", async () => {
    const recipient = { network: NETWORK, asset: USDC, payTo: "0xAbC0000000000000000000000000000000000001" };
    {
      const { store } = await load();
      expect(store.handoverRecipients()).toEqual([]);
      const [first, second] = await Promise.all([store.registerHandoverRecipient(recipient), store.registerHandoverRecipient({ ...recipient, payTo: recipient.payTo.toLowerCase() })]);
      expect([first, second]).toEqual(["registered", "existing"]);
      expect(await store.registerHandoverRecipient({ ...recipient, network: "eip155:5042002" })).toBe("registered");
      await expect(store.registerHandoverRecipient({ ...recipient, payTo: "" })).rejects.toThrow();
    }
    expect(await rows()).toEqual([
      expect.objectContaining({ paymentId: HANDOVER_RECIPIENT_KEY, event: "handover_recipient_registered", patch: recipient }),
      expect.objectContaining({ paymentId: HANDOVER_RECIPIENT_KEY, event: "handover_recipient_registered", patch: { ...recipient, network: "eip155:5042002" } }),
    ]);
    const { store, journal } = await reopen();
    expect(store.handoverRecipients()).toEqual([recipient, { ...recipient, network: "eip155:5042002" }]);
    expect(store.hasHandoverRecipient(NETWORK, USDC.toLowerCase(), recipient.payTo.toUpperCase().replace("0X", "0x"))).toBe(true);
    expect(store.hasHandoverRecipient("eip155:1", USDC, recipient.payTo)).toBe(false);
    expect(await store.registerHandoverRecipient(recipient)).toBe("existing");
    expect(store.all()).toEqual([]);
    expect(store.byPaymentId(HANDOVER_RECIPIENT_KEY)).toBeUndefined();
    await journal.append({ paymentId: HANDOVER_RECIPIENT_KEY, event: "handover_recipient_registered", patch: { network: NETWORK, asset: USDC } });
    await closeAll();
    await expect(load()).rejects.toThrow(/malformed handover_recipient_registered/);
  });
});

const BUCKET = { network: NETWORK, asset: USDC };
const OTHER = { network: "eip155:42431", asset: "0xpathusd" };
function limits(overrides: Partial<BudgetLimits> = {}): BudgetLimits {
  return { maxPurchases: 10, buckets: [{ ...BUCKET, maxTotal: "100000", maxPerPurchase: "30000" }, { ...OTHER, maxTotal: "100000", maxPerPurchase: "30000" }], ...overrides };
}

/** 動的購入の `created` 行（昇格したもの。`tests/unit/dynamic-budget.test.ts` と同じ作り）。 */
function dynamicCreated(n: number): { paymentId: string; event: string; patch: Record<string, unknown> } {
  return {
    paymentId: `dyn-${n}`,
    event: "created",
    patch: {
      quoteId: `dq-${n}`,
      routeId: "dyn-x402",
      principalId: "judge",
      requestId: `dreq-${n}`,
      source: { amount: "11000", ...BUCKET },
      destination: { quoted: "10000", ...OTHER },
      quoteFingerprint: "sha256:x",
      approvalDeadlineMs: 1,
      upstream: { url: `https://provider.test/v1/${n}`, method: "GET" },
      dynamic: { profileId: "dyn-x402", profile: { rail: "x402" }, pricing: { upstreamAmount: "10000", converted: "10000", fee: "1000", total: "11000" }, ownerKeyHash: `sha256:${"a".repeat(64)}`, reservation: { legs: [{ ...BUCKET, amount: "11000" }, { ...OTHER, amount: "10000" }] } },
    },
  };
}

const staticReserved = { paymentId: "static-1", event: "budget_reserved", patch: { source: { ...BUCKET, amount: "7000" }, destination: { ...OTHER, amount: "6000" } } };
const handoverLegs: DynamicReservation = { legs: [{ ...BUCKET, amount: "11000" }, { ...BUCKET, amount: "10000" }] };

function snapshot(budget: Budget): unknown {
  return { purchases: budget.purchases, blocked: budget.blocked, usdc: budget.spentOf(BUCKET.network, BUCKET.asset), other: budget.spentOf(OTHER.network, OTHER.asset) };
}

describe("予算の再生の分離（設計 §2・§5.1 の 5、要件 FR-H19）", () => {
  test("静的・動的の再生はこの口の行を数えず、止まらない。この口の再生は handover_budget_reserved だけを数える", async () => {
    const journal = await openJournal({ journalPath });
    opened.push(journal);
    await journal.append(staticReserved);
    await journal.append(dynamicCreated(1));
    const noop = async (): Promise<void> => undefined;
    // 基準: この口の行が 1 つも無い journal。
    const baseline = { static: snapshot(Budget.load(limits(), journal, noop)), dynamic: snapshot(Budget.loadDynamic(limits(), journal)) };
    expect(baseline).toEqual({ static: { purchases: 1, blocked: undefined, usdc: "7000", other: "6000" }, dynamic: { purchases: 1, blocked: undefined, usdc: "11000", other: "10000" } });
    expect(snapshot(Budget.loadHandover(limits(), journal))).toEqual({ purchases: 0, blocked: undefined, usdc: "0", other: "0" });

    // この口の行を足す: 予約の無い created（verify の前に止まった注文）、予約まで進んだ注文、その後の行。
    await journal.append({ paymentId: "ho-1", event: "created", patch: created(1, DIGEST_A) });
    await journal.append({ paymentId: "ho-1", event: "source_credential_bound", patch: BOUND });
    await journal.append({ paymentId: "ho-2", event: "created", patch: created(2, DIGEST_B) });
    await journal.append({ paymentId: "ho-2", event: "source_credential_bound", patch: BOUND });
    await journal.append({ paymentId: "ho-2", event: "source_pending", patch: {} });
    await journal.append({ paymentId: "ho-2", event: HANDOVER_BUDGET_RESERVED_EVENT, patch: { reservation: handoverLegs } });
    await journal.append({ paymentId: "ho-2", event: "source_settled", patch: { txRef: "0xtx-ho-2", eventId: "0xnonce" } });
    await journal.append({ paymentId: "ho-2", event: "handover_issuance_reserved", patch: { orderDigest: DIGEST_B, inboundIdentity: "id-ho-2" } });
    await journal.append({ paymentId: "ho-2", event: "handover_issued", patch: ISSUED });
    await journal.append({ paymentId: HANDOVER_RECIPIENT_KEY, event: "handover_recipient_registered", patch: { ...BUCKET, payTo: "0xrecipient" } });

    expect({ static: snapshot(Budget.load(limits(), journal, noop)), dynamic: snapshot(Budget.loadDynamic(limits(), journal)) }).toEqual(baseline);
    const dynamic = Budget.loadDynamic(limits(), journal);
    expect(dynamic.blocked).toBeUndefined();
    // 動的の昇格は止まっていない。
    expect(await dynamic.promote({ legs: [{ ...BUCKET, amount: "1" }] }, noop)).toEqual({ ok: true });
    // この口: 予約の行だけ（予約の無い created・動的の created・静的の予約は数えない）。同じバケットの区分は合算。
    expect(snapshot(Budget.loadHandover(limits(), journal))).toEqual({ purchases: 1, blocked: undefined, usdc: "21000", other: "0" });

    // store の復元でも、動的の検査はこの口の行に触れない。
    await closeAll();
    const { store } = await load();
    expect(store.byPaymentId("dyn-1")?.dynamic?.reservation?.legs).toHaveLength(2);
    expect(store.byPaymentId("dyn-1")).not.toHaveProperty("dynamicInvalid");
    for (const paymentId of ["ho-1", "ho-2"]) {
      const intent = store.byPaymentId(paymentId)!;
      expect(intent.handover, paymentId).toBeDefined();
      for (const key of ["dynamic", "dynamicInvalid", "upstream", "handoverInvalid"]) expect(intent, `${paymentId}.${key}`).not.toHaveProperty(key);
    }
    expect(store.byPaymentId("ho-2")?.status).toBe("credential_issued");
    expect(store.byPaymentId("ho-2")?.handover?.budgetReservation).toEqual(handoverLegs);
    expect(store.byPaymentId("ho-1")?.handover?.budgetReservation).toBeUndefined();
  });

  test("この口の予算: promote で検査 → 行 → 加算。上限と再生、reserve() は使えない、壊れた行は以後の予約を止める", async () => {
    const journal = await openJournal({ journalPath });
    opened.push(journal);
    const budget = Budget.loadHandover(limits({ maxPurchases: 2 }), journal);
    const write = (paymentId: string) => async (reservation: DynamicReservation): Promise<void> => {
      await journal.append({ paymentId, event: HANDOVER_BUDGET_RESERVED_EVENT, patch: { reservation } });
    };
    expect(await budget.promote(handoverLegs, write("ho-1"))).toEqual({ ok: true });
    // 1 件の上限（同じバケットに 11000 + 20000 = 31000 > 30000）は書かない。
    let writes = 0;
    expect(await budget.promote({ legs: [{ ...BUCKET, amount: "11000" }, { ...BUCKET, amount: "20000" }] }, async () => void (writes += 1))).toEqual({ ok: false, reason: "per_purchase_limit" });
    expect(await budget.promote(handoverLegs, write("ho-2"))).toEqual({ ok: true });
    expect(await budget.promote(handoverLegs, async () => void (writes += 1))).toEqual({ ok: false, reason: "purchase_count_limit" });
    expect(writes).toBe(0);
    await expect(budget.reserve({ paymentId: "x", source: { ...BUCKET, amount: "1" }, destination: { ...BUCKET, amount: "1" } })).rejects.toThrow(/promote/);
    expect(snapshot(budget)).toEqual({ purchases: 2, blocked: undefined, usdc: "42000", other: "0" });
    // 再生は同じ数になる。
    expect(snapshot(Budget.loadHandover(limits({ maxPurchases: 2 }), journal))).toEqual(snapshot(budget));
    expect((await rows()).map((row) => row.event)).toEqual([HANDOVER_BUDGET_RESERVED_EVENT, HANDOVER_BUDGET_RESERVED_EVENT]);
    // 形の壊れた予約の行: 件数は数え、以後の予約を止める（枠を復活させない）。
    await journal.append({ paymentId: "ho-3", event: HANDOVER_BUDGET_RESERVED_EVENT, patch: { reservation: { legs: [{ ...BUCKET, amount: "abc" }] } } });
    const replayed = Budget.loadHandover(limits(), journal);
    expect(snapshot(replayed)).toEqual({ purchases: 3, blocked: "unreadable_reservation", usdc: "42000", other: "0" });
    expect(await replayed.promote(handoverLegs, async () => void (writes += 1))).toEqual({ ok: false, reason: "budget_unavailable" });
    expect(writes).toBe(0);
  });
});

describe("射影（設計 §7・§8）", () => {
  test("credential_issued の射影は名前・sha256・期限だけ。署名の値も注文の値も、journal・intent・射影のどこにも無い", async () => {
    const { store } = await load();
    await settled(store, "pay-1", 1, DIGEST_A);
    expect(handoverProjectionOf(store.byPaymentId("pay-1")!)).toEqual({
      pay: "usdc",
      profileId: PROFILE_ID,
      upstream: { url: URL, method: "GET" },
      pricing: { upstreamAmount: "10000", converted: "10000", fee: "1000", total: "11000" },
      deadlines: { acceptBy: ACCEPT_BY, issueBy: ISSUE_BY },
      issuanceReserved: false,
      artifact: "none",
    });
    await store.reserveHandoverIssuance("pay-1", DIGEST_A, "id-1");
    expect(handoverProjectionOf(store.byPaymentId("pay-1")!)).toMatchObject({ issuanceReserved: true, artifact: "none" });
    // 呼び出し側が誤って値を載せた object を渡しても、列挙した欄しか書かない。
    const leaky = { ...ISSUED, headerValue: BEARER_CANARY, order: ORDER_CANARY };
    expect(await store.recordHandoverIssued("pay-1", leaky)).toBe("recorded");
    const intent = store.byPaymentId("pay-1")!;
    expect(intent.status).toBe("credential_issued");
    expect(toPublicStatus(intent.status)).toBe("credential_issued");
    const projection = handoverProjectionOf(intent, EXPIRES_AT - 1)!;
    expect(projection).toEqual({
      pay: "usdc",
      profileId: PROFILE_ID,
      upstream: { url: URL, method: "GET" },
      pricing: { upstreamAmount: "10000", converted: "10000", fee: "1000", total: "11000" },
      deadlines: { acceptBy: ACCEPT_BY, issueBy: ISSUE_BY },
      issuanceReserved: true,
      artifact: "stored",
      expiresAt: EXPIRES_AT,
      headerName: "PAYMENT-SIGNATURE",
      headerSha256: ISSUED.headerSha256,
    });
    expect(Object.keys(intent.handover!.issuance!).sort()).toEqual(["expiresAtMs", "headerName", "headerSha256", "storedBytes"]);
    const journalText = await readFile(journalPath, "utf8");
    for (const text of [journalText, JSON.stringify(intent), JSON.stringify(projection), JSON.stringify(store.handoverIntents())]) {
      expect(text).not.toContain(BEARER_CANARY);
      expect(text).not.toContain(ORDER_CANARY);
      expect(text).not.toContain("headerValue");
    }
    // 射影は注文の digest も出さない（持ち主の値の照合に使う値）。
    expect(JSON.stringify(projection)).not.toContain(DIGEST_A);
    // ほかの口の購入には欄が無い。
    await store.append("pay-p", "created", privateCreated("0xq-private"));
    expect(handoverProjectionOf(store.byPaymentId("pay-p")!)).toBeUndefined();
  });
});

describe("返金の保留（`docs/refund-design.md` §6.3）", () => {
  test("受信の支払いに返金の予定がある間、発行は予約できない（`held`。1 バイトも書かない）。予定を取り消せば予約できる", async () => {
    const { store, journal } = await load();
    const tx = `0x${"ab".repeat(32)}`;
    const payTo = `0x${"11".repeat(20)}`;
    const from = `0x${"22".repeat(20)}`;
    const planned = await store.planRefund(
      { inboundKey: `${NETWORK}|${tx}`, to: from, amount: "1", asset: USDC, network: NETWORK, reason: "claim", manualClaim: true, evidence: { inbound: { block: { number: "1", hash: "0xab" }, amount: "1", payTo, tx, asset: USDC, from } } },
      { policy: "manual", sourceRailOf: () => "x402", recipients: [{ network: NETWORK, asset: USDC, payTo }] },
    );
    if (!planned.ok) throw new Error(planned.code);
    await store.append("pay-1", "created", created(1, DIGEST_A));
    await store.append("pay-1", "source_credential_bound", BOUND);
    await store.append("pay-1", "source_pending", {});
    await store.append("pay-1", "source_settled", { txRef: tx, eventId: "0xnonce-1", rv: 1 });
    const before = journal.records.length;
    expect(await store.reserveHandoverIssuance("pay-1", DIGEST_A, "id-1")).toBe("held");
    expect(journal.records.length).toBe(before);
    expect(store.hasIssuedOrder(DIGEST_A)).toBe(false);
    expect(await store.cancelRefund(planned.refund.refundId)).toMatchObject({ ok: true });
    expect(await store.reserveHandoverIssuance("pay-1", DIGEST_A, "id-1")).toBe("reserved");
  });
});
