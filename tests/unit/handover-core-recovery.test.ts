/**
 * credential handover の core: 再起動の照合・期限の削除・取り直し・complete の掃き出し（設計 `docs/credential-handover-design.md` §6.2・§6.3・§7・§8、
 * 要件 FR-H11・FR-H14・FR-H15・AC-6・AC-7。タスク T-6d）。
 *
 * 設計 §8 の表の各行を、core を停止点まで進めて（または保管にファイルを置いて）から store・保管・core を開き直し、`reconcile()` で確かめる。
 * 偽物は rail と時計だけ。再 settle・再署名が 0 回であることを、偽の rail の呼び出し回数で見る。
 */
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { handoverOrderDigestOf, type HandoverIssuedResult, type HandoverOrderCreated, type HandoverPresented, type HandoverPurchaseResult, type HandoverStopPoint } from "../../src/core/handover.js";
import type { InboundOffer } from "../../src/ports/inbound.js";

import {
  BEARER_CANARY,
  ORDER_A,
  ORDER_B,
  T0,
  UPSTREAM_OFFER,
  URL_A,
  URL_B,
  eventsOf,
  everythingWritten,
  everythingWrittenOutsideVault,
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
const DIGEST_A = handoverOrderDigestOf(ALICE, ORDER_A)!;
const ACCEPT_BY = T0 + 120_000;
const EXPIRES_AT = T0 + 600_000;
const TX_REF = `0x${"ab".repeat(32)}`;
const EVENT_ID = `0x${"cd".repeat(32)}`;
const WIDE = { purchasesPerMinutePerSource: 100, purchasesPerMinuteGlobal: 100, quotesPerMinutePerSource: 100, quotesPerMinuteGlobal: 100, perHostPerMinute: 100 } as const;
const SETTLED_ROWS = ["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_settled"];
const ISSUED_ROWS = [...SETTLED_ROWS, "handover_issuance_reserved", "handover_issued"];
/** 置いたファイルの値（発行した値とは別。どこにも返ってはいけない）。 */
const PLANTED = "planted-value-never-returned";
type Pay = "usdc" | "zusdc";

let workDir: string;
const opened: Harness[] = [];

beforeEach(async () => {
  workDir = await makeWorkDir("handover-core-recovery-");
});
afterEach(async () => {
  vi.useRealTimers();
  while (opened.length > 0) await opened.pop()!.close().catch(() => undefined);
  await removeWorkDir(workDir);
});

async function start(options: HarnessOptions = {}): Promise<Harness> {
  const harness = await openHarness(workDir, { ...options, limits: { ...WIDE, ...options.limits } });
  opened.push(harness);
  return harness;
}

/** 閉じて、同じディレクトリで開き直す（**照合の前**。保管は閉じたまま）。 */
async function reopen(harness: Harness, options: HarnessOptions = {}): Promise<Harness> {
  await harness.close().catch(() => undefined);
  return start({ clock: harness.clock, ...options, reconcileVault: false });
}

/** 再起動: 開き直して core の照合を走らせる。 */
async function restart(harness: Harness, options: HarnessOptions = {}): Promise<Harness> {
  const next = await reopen(harness, options);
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

function retrieve(h: Harness, pay: Pay = "usdc", principalId: string = ALICE, value: string = ORDER_A, url: string = URL_A) {
  return h.core.retrieve({ principalId, pay, order: value, url });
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

/** 停止点まで進めて止める（プロセスが止まったのと同じ）。 */
async function stopped(point: HandoverStopPoint, pay: Pay = "usdc"): Promise<{ readonly h: Harness; readonly o: Order }> {
  const h = await start(stopAt(point));
  const o = await order(h, pay);
  await expect(buy(h, o.presented, pay)).rejects.toThrow("stopped");
  return { h, o };
}

async function issued(pay: Pay = "usdc", options: HarnessOptions = {}): Promise<{ readonly h: Harness; readonly o: Order; readonly result: HandoverIssuedResult }> {
  const h = await start(options);
  const o = await order(h, pay);
  const result = await buy(h, o.presented, pay);
  expect(result.kind).toBe("issued");
  return { h, o, result: result as HandoverIssuedResult };
}

/** 保管のディレクトリに、形の正しいファイルを置く（その購入のものではない値）。 */
function plant(h: Harness, name: string, value: string = PLANTED, expiresAtMs: number = EXPIRES_AT): void {
  writeFileSync(path.join(h.config.vaultDir, name), JSON.stringify({ headerName: "PAYMENT-SIGNATURE", headerValue: value, expiresAtMs }), { mode: 0o600 });
}

function calls(h: Harness): number[] {
  return [h.x402.verifyCalls, h.x402.settleCalls, h.exact.verifyCalls, h.exact.settleCalls, h.exact.releaseCalls, h.outbound.issueCalls];
}

function viewOf(result: unknown) {
  return (result as { view: { status: string; terminalReason?: string; handover?: { artifact: string }; legs: unknown } }).view;
}

describe("受付は照合が済むまで開かない（設計 §8）", () => {
  test("照合の前: 新しい注文・購入・発行済みの取り直しは 503。照合の後に開く", async () => {
    const { h, o, result } = await issued();
    const h2 = await reopen(h);
    expect(h2.vault.snapshot().reconciled).toBe(false);
    const closed = { kind: "handover_unavailable", reason: "not_reconciled" };
    expect(await h2.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_B, url: URL_B })).toEqual(closed);
    expect(await buy(h2, o.presented)).toEqual(closed);
    // 発行済みの注文: 照合の前の保管は読まない（値を返さない）。
    expect(await retrieve(h2)).toEqual(closed);
    expect(await h2.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual(closed);
    expect([h2.outbound.discoverCalls.length, h2.journal.records.length]).toEqual([0, ISSUED_ROWS.length]);

    await h2.core.reconcile();
    expect(h2.vault.snapshot().reconciled).toBe(true);
    expect(await retrieve(h2)).toEqual(result);
    expect((await h2.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_B, url: URL_B })).kind).toBe("created");
  });

  test("保管を掃除できなければ照合は失敗し、受付は閉じたまま", async () => {
    const { h } = await issued();
    const h2 = await reopen(h);
    const real = h2.vault.recount.bind(h2.vault);
    (h2.vault as { recount: typeof h2.vault.recount }).recount = () => {
      throw new Error("scan failed");
    };
    await expect(h2.core.reconcile()).rejects.toThrow();
    expect(await h2.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_B, url: URL_B })).toEqual({ kind: "handover_unavailable", reason: "not_reconciled" });
    (h2.vault as { recount: typeof h2.vault.recount }).recount = real;
    await h2.core.reconcile();
    expect((await retrieve(h2)).kind).toBe("issued");
  });
});

describe("再起動の照合: 設計 §8 の表（再生した行から導く状態 × 保管のファイル）", () => {
  test("created・結び付きなし → 開いた注文。その購入の名前のファイルがあれば削除", async () => {
    const { h, o } = await stopped("purchase_after_created");
    plant(h, `${o.paymentId}.json`);
    const h2 = await restart(h);
    expect(vaultFilesOf(h2)).toEqual([]);
    expect(h2.vault.snapshot()).toEqual({ count: 0, bytes: 0, reconciled: true });
    expect(eventsOf(h2)).toEqual(["created"]);
    expect(await h2.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_open" });
    expect(calls(h2)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  test("created・結び付きあり → 再開できる（保管の枠を取り直して進む）。ファイルがあれば削除", async () => {
    const { h, o } = await stopped("purchase_after_bound");
    plant(h, `${o.paymentId}.json`);
    const h2 = await restart(h);
    expect(vaultFilesOf(h2)).toEqual([]);
    expect(eventsOf(h2)).toEqual(["created", "source_credential_bound"]);
    expect((await retrieve(h2)).kind).toBe("payment_unresolved");
    const resumed = await buy(h2, o.presented);
    expect(resumed).toMatchObject({ kind: "issued", header: { value: BEARER_CANARY } });
    expect(eventsOf(h2)).toEqual(ISSUED_ROWS);
    expect([h2.x402.verifyCalls, h2.x402.settleCalls, h2.outbound.issueCalls]).toEqual([1, 1, 1]);
  });

  test("source_pending → 受信レグ unknown（今の規則）。ファイルがあれば削除", async () => {
    const { h, o } = await stopped("purchase_after_source_pending");
    plant(h, `${o.paymentId}.json`);
    const h2 = await restart(h);
    expect(vaultFilesOf(h2)).toEqual([]);
    expect(h2.store.byPaymentId(o.paymentId)).toMatchObject({ status: "unknown", terminalReason: "interrupted_at_restart" });
    expect((await buy(h2, o.presented)).kind).toBe("payment_unresolved");
    expect(calls(h2)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  for (const [point, pay] of [
    ["purchase_after_settle", "usdc"],
    ["issue_after_release", "zusdc"],
    ["issue_after_reread", "usdc"],
  ] as const) {
    test(`source_settled（${point}。発行の予約の行なし）→ paid_undelivered / interrupted_at_restart（未発行）。ファイルがあれば削除`, async () => {
      const { h, o } = await stopped(point, pay);
      plant(h, `${o.paymentId}.json`);
      const h2 = await restart(h);
      expect(vaultFilesOf(h2)).toEqual([]);
      expect(h2.store.byPaymentId(o.paymentId)).toMatchObject({ status: "paid_undelivered", terminalReason: "interrupted_at_restart" });
      const again = await buy(h2, o.presented, pay);
      expect(again.kind).toBe("paid_no_credential");
      expect(viewOf(again)).toMatchObject({ legs: { source: "settled", issuance: "none" } });
      expect(JSON.stringify(again)).not.toContain(PLANTED);
      expect(calls(h2)).toEqual([0, 0, 0, 0, 0, 0]);
      expect(h2.store.hasIssuedOrder(DIGEST_A)).toBe(false);
    });
  }

  test("発行の予約の行あり・発行の記録なし → unknown / interrupted_after_reservation。保管のファイルは削除（再署名しない）", async () => {
    const { h, o } = await stopped("issue_after_vault_put");
    // 署名は保管に書かれていた。
    expect(JSON.parse(readFileSync(vaultFileOf(h, o.paymentId), "utf8"))).toMatchObject({ headerValue: BEARER_CANARY });
    const h2 = await restart(h);
    expect(existsSync(vaultFileOf(h2, o.paymentId))).toBe(false);
    expect(vaultFilesOf(h2)).toEqual([]);
    expect(h2.vault.snapshot()).toEqual({ count: 0, bytes: 0, reconciled: true });
    expect(h2.store.byPaymentId(o.paymentId)).toMatchObject({ status: "unknown", terminalReason: "interrupted_after_reservation" });
    for (const again of [await buy(h2, o.presented), await retrieve(h2)]) {
      expect(again.kind).toBe("paid_no_credential");
      expect(viewOf(again)).toMatchObject({ status: "unknown", legs: { source: "settled", issuance: "reserved" } });
      expect(JSON.stringify(again)).not.toContain(BEARER_CANARY);
    }
    expect(calls(h2)).toEqual([0, 0, 0, 0, 0, 0]);
    // 値はもうどこにも無い。
    expect(everythingWritten(h2)).not.toContain(BEARER_CANARY);
  });

  test("発行の記録あり・期限内・ファイルの sha256 が一致 → credential_issued（取り直せる）。行は増えない", async () => {
    const { h, o, result } = await issued();
    const size = statSync(vaultFileOf(h, o.paymentId)).size;
    const h2 = await restart(h);
    expect(vaultFilesOf(h2)).toEqual([`${o.paymentId}.json`]);
    expect(h2.vault.snapshot()).toEqual({ count: 1, bytes: size, reconciled: true });
    expect(eventsOf(h2)).toEqual(ISSUED_ROWS);
    expect(await retrieve(h2)).toEqual(result);
    expect(await buy(h2, o.presented)).toEqual(result);
    expect(await h2.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual(result);
    expect(calls(h2)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(h2.outbound.discoverCalls.length).toBe(0);
  });

  const broken: Array<{ readonly name: string; readonly damage: (h: Harness, paymentId: string) => void }> = [
    { name: "ファイルが無い", damage: (h, paymentId) => rmSync(vaultFileOf(h, paymentId)) },
    { name: "別の値のファイル（sha256 が不一致）", damage: (h, paymentId) => plant(h, `${paymentId}.json`) },
    { name: "壊れたファイル", damage: (h, paymentId) => writeFileSync(vaultFileOf(h, paymentId), "{not json") },
    { name: "値は同じで期限の違うファイル", damage: (h, paymentId) => plant(h, `${paymentId}.json`, BEARER_CANARY, EXPIRES_AT + 1) },
  ];
  for (const entry of broken) {
    test(`発行の記録あり・${entry.name} → credential_issued のまま、取り出しは 409（再署名しない）。残っていたファイルは削除`, async () => {
      const { h, o } = await issued();
      entry.damage(h, o.paymentId);
      const h2 = await restart(h);
      expect(vaultFilesOf(h2)).toEqual([]);
      expect(h2.vault.snapshot()).toEqual({ count: 0, bytes: 0, reconciled: true });
      expect(h2.store.byPaymentId(o.paymentId)?.status).toBe("credential_issued");
      expect(eventsOf(h2)).toEqual(ISSUED_ROWS);
      for (const again of [await retrieve(h2), await buy(h2, o.presented), await h2.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })]) {
        expect(again.kind).toBe("handover_credential_unavailable");
        expect(viewOf(again)).toMatchObject({ status: "credential_issued", handover: { artifact: "stored" } });
        expect(JSON.stringify(again)).not.toContain(BEARER_CANARY);
        expect(JSON.stringify(again)).not.toContain(PLANTED);
      }
      expect(calls(h2)).toEqual([0, 0, 0, 0, 0, 0]);
    });
  }

  test("発行の記録あり・期限を過ぎた（期限の行なし）→ ファイルを削除してから期限の行を書く。取り出しは 410", async () => {
    const { h, o } = await issued();
    h.clock.advance(EXPIRES_AT - T0);
    const h2 = await reopen(h);
    const order2: string[] = [];
    const recount = h2.vault.recount.bind(h2.vault);
    (h2.vault as { recount: typeof h2.vault.recount }).recount = (keep) => {
      const counted = recount(keep);
      order2.push(`recount:file=${String(existsSync(vaultFileOf(h2, o.paymentId)))}:rows=${String(h2.journal.records.length)}`);
      return counted;
    };
    await h2.core.reconcile();
    // 数え直し（削除）の時点では、期限の行はまだ無い。
    expect(order2).toEqual([`recount:file=false:rows=${String(ISSUED_ROWS.length)}`]);
    expect(vaultFilesOf(h2)).toEqual([]);
    expect(eventsOf(h2)).toEqual([...ISSUED_ROWS, "handover_credential_expired"]);
    expect(h2.store.byPaymentId(o.paymentId)?.status).toBe("credential_issued");
    const after = await retrieve(h2);
    expect(after.kind).toBe("handover_credential_expired");
    expect(viewOf(after)).toMatchObject({ status: "credential_issued", handover: { artifact: "expired" } });
    expect(JSON.stringify(after)).not.toContain(BEARER_CANARY);
    // もう一度再起動しても行は増えない。
    const h3 = await restart(h2);
    expect(eventsOf(h3)).toEqual([...ISSUED_ROWS, "handover_credential_expired"]);
    expect(calls(h3)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(everythingWritten(h3)).not.toContain(BEARER_CANARY);
  });

  test("発行の記録あり・期限の行あり → ファイルが（置かれて）あっても削除。行は増えない", async () => {
    const { h, o } = await issued();
    h.clock.advance(EXPIRES_AT - T0);
    expect((await retrieve(h)).kind).toBe("handover_credential_expired");
    expect(eventsOf(h).at(-1)).toBe("handover_credential_expired");
    plant(h, `${o.paymentId}.json`, BEARER_CANARY);
    // 時計を戻しても、期限の行があれば期限切れのまま。
    h.clock.advance(-(EXPIRES_AT - T0));
    const h2 = await restart(h);
    expect(vaultFilesOf(h2)).toEqual([]);
    expect(eventsOf(h2)).toEqual([...ISSUED_ROWS, "handover_credential_expired"]);
    const after = await retrieve(h2);
    expect(after.kind).toBe("handover_credential_expired");
    expect(JSON.stringify(after)).not.toContain(BEARER_CANARY);
  });

  test("期限の削除の後・期限の行の前に止まった（ファイルなし・行なし）→ 照合が行を書く", async () => {
    const { h, o } = await issued();
    rmSync(vaultFileOf(h, o.paymentId));
    h.clock.advance(EXPIRES_AT - T0 + 5);
    const h2 = await restart(h);
    expect(eventsOf(h2)).toEqual([...ISSUED_ROWS, "handover_credential_expired"]);
    expect((await retrieve(h2)).kind).toBe("handover_credential_expired");
  });

  const terminals: Array<{ readonly name: string; readonly prepare: (h: Harness) => void; readonly status: string; readonly kind: string }> = [
    { name: "source_failed（verify の拒否）", prepare: (h) => (h.x402.verifyImpl = async () => ({ isValid: false })), status: "source_failed", kind: "payment_not_completed" },
    { name: "source_failed（上流の条件の変化）", prepare: (h) => (h.outbound.offers = []), status: "source_failed", kind: "payment_not_completed" },
    { name: "unknown（settle の不明）", prepare: (h) => (h.x402.settleImpl = async () => ({ outcome: "unknown", reason: "x" })), status: "unknown", kind: "payment_unresolved" },
    {
      name: "paid_undelivered（settle の間の条件の変化）",
      prepare: (h) =>
        (h.x402.settleImpl = async () => {
          h.outbound.offers = [];
          return { outcome: "settled", txRef: TX_REF, eventId: EVENT_ID };
        }),
      status: "paid_undelivered",
      kind: "paid_no_credential",
    },
    { name: "unknown（署名の失敗）", prepare: (h) => (h.outbound.issueImpl = async () => ({ ok: false, reason: "x", signed: true })), status: "unknown", kind: "paid_no_credential" },
  ];
  for (const entry of terminals) {
    test(`その他の終端: ${entry.name} → 変えない。ファイルがあれば削除`, async () => {
      const h = await start();
      const o = await order(h);
      entry.prepare(h);
      expect((await buy(h, o.presented)).kind).toBe(entry.kind);
      const rows = eventsOf(h);
      const before = h.store.byPaymentId(o.paymentId)!;
      expect(before.status).toBe(entry.status);
      plant(h, `${o.paymentId}.json`);
      const h2 = await restart(h);
      expect(vaultFilesOf(h2)).toEqual([]);
      expect(eventsOf(h2)).toEqual(rows);
      expect(h2.store.byPaymentId(o.paymentId)).toMatchObject({ status: entry.status, terminalReason: before.terminalReason });
      const again = await buy(h2, o.presented);
      expect(again.kind).toBe(entry.kind);
      expect(JSON.stringify(again)).not.toContain(PLANTED);
      expect(calls(h2)).toEqual([0, 0, 0, 0, 0, 0]);
    });
  }

  test("一時ファイル・購入の無いファイル・規則外の名前は全て削除し、残したファイルだけから枠を数え直す", async () => {
    const h = await start();
    const a = await order(h, "usdc", ALICE, ORDER_A, URL_A);
    expect((await buy(h, a.presented, "usdc", ALICE, ORDER_A, URL_A)).kind).toBe("issued");
    // 2 件目は別の受信支払い。
    h.x402.settleImpl = async () => ({ outcome: "settled", txRef: `0x${"12".repeat(32)}`, eventId: `0x${"34".repeat(32)}` });
    h.outbound.issueImpl = async () => ({ ok: true, issued: { name: "PAYMENT-SIGNATURE", value: "second-bearer-value", expiresAtMs: EXPIRES_AT } });
    const b = await order(h, "usdc", BOB, ORDER_B, URL_B);
    expect((await buy(h, b.presented, "usdc", BOB, ORDER_B, URL_B)).kind).toBe("issued");
    const sizes = statSync(vaultFileOf(h, a.paymentId)).size + statSync(vaultFileOf(h, b.paymentId)).size;
    plant(h, "ghost-payment.json");
    plant(h, `${a.paymentId}.tmp-0123456789abcdef01234567`);
    plant(h, "orphan.tmp-ffff");
    writeFileSync(path.join(h.config.vaultDir, "notes.txt"), PLANTED);

    const h2 = await restart(h);
    expect(vaultFilesOf(h2)).toEqual([`${a.paymentId}.json`, `${b.paymentId}.json`].sort());
    expect(h2.vault.snapshot()).toEqual({ count: 2, bytes: sizes, reconciled: true });
    expect(everythingWritten(h2)).not.toContain(PLANTED);
    expect(await retrieve(h2, "usdc", ALICE, ORDER_A, URL_A)).toMatchObject({ kind: "issued", header: { value: BEARER_CANARY } });
    expect(await retrieve(h2, "usdc", BOB, ORDER_B, URL_B)).toMatchObject({ kind: "issued", header: { value: "second-bearer-value" } });
    // 数え直した枠が上限に効く: 残り 6 件を取ると満杯。
    for (let index = 0; index < h2.config.maxStoredCredentials - 2; index += 1) expect(h2.vault.reserve(`other-${String(index)}`)).toBe(true);
    expect(h2.vault.reserve("one-too-many")).toBe(false);
  });
});

describe("期限（設計 §6.2）: ファイルを削除してから行を書く", () => {
  test("期限ちょうどから先の取り出しは 410。削除 → 行の順で 1 回だけ。1ms 前は値を返す", async () => {
    const { h, o, result } = await issued();
    const steps: string[] = [];
    const remove = h.vault.remove.bind(h.vault);
    (h.vault as { remove: typeof h.vault.remove }).remove = (paymentId) => {
      steps.push(`remove:rows=${String(h.journal.records.length)}`);
      remove(paymentId);
    };
    h.clock.advance(EXPIRES_AT - T0 - 1);
    expect(await retrieve(h)).toEqual(result);
    expect(steps).toEqual([]);
    h.clock.advance(1);
    const expired = await retrieve(h);
    expect(expired.kind).toBe("handover_credential_expired");
    expect(viewOf(expired)).toMatchObject({ status: "credential_issued", handover: { artifact: "expired" } });
    expect(JSON.stringify(expired)).not.toContain(BEARER_CANARY);
    // 削除の時点で行はまだ無い。
    expect(steps).toEqual([`remove:rows=${String(ISSUED_ROWS.length)}`]);
    expect(eventsOf(h)).toEqual([...ISSUED_ROWS, "handover_credential_expired"]);
    expect(h.journal.records.at(-1)!.patch).toEqual({});
    expect(existsSync(vaultFileOf(h, o.paymentId))).toBe(false);
    expect(h.vault.snapshot()).toMatchObject({ count: 0, bytes: 0 });
    // 繰り返しても行は増えず、署名もしない。
    expect((await buy(h, o.presented)).kind).toBe("handover_credential_expired");
    expect((await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).kind).toBe("handover_credential_expired");
    expect(eventsOf(h).length).toBe(ISSUED_ROWS.length + 1);
    expect(h.outbound.issueCalls).toBe(1);
    expect(everythingWritten(h)).not.toContain(BEARER_CANARY);
  });

  test("ファイルを消せなければ期限の行を書かない（値は返さない）。消せるようになれば行が付く", async () => {
    const { h, o } = await issued();
    const remove = h.vault.remove.bind(h.vault);
    (h.vault as { remove: typeof h.vault.remove }).remove = () => {
      throw new Error("unlink failed");
    };
    h.clock.advance(EXPIRES_AT - T0);
    const expired = await retrieve(h);
    expect(expired.kind).toBe("handover_credential_expired");
    expect(JSON.stringify(expired)).not.toContain(BEARER_CANARY);
    expect(eventsOf(h)).toEqual(ISSUED_ROWS);
    expect(existsSync(vaultFileOf(h, o.paymentId))).toBe(true);
    expect(h.notes.some((line) => line.includes("could not be removed at expiry") && line.includes(o.paymentId))).toBe(true);
    (h.vault as { remove: typeof h.vault.remove }).remove = remove;
    expect((await retrieve(h)).kind).toBe("handover_credential_expired");
    expect(eventsOf(h)).toEqual([...ISSUED_ROWS, "handover_credential_expired"]);
    expect(existsSync(vaultFileOf(h, o.paymentId))).toBe(false);
  });

  test("timer: 期限が来れば、要求が無くても削除 → 行。期限の前に鳴っても消さない。再起動の後の保管にも掛かる", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { h, o } = await issued();
    // 時計が期限に届いていなければ、鳴っても消さない（掛け直す）。
    h.clock.advance(EXPIRES_AT - T0 - 1_000);
    await vi.advanceTimersByTimeAsync(EXPIRES_AT - T0);
    expect(existsSync(vaultFileOf(h, o.paymentId))).toBe(true);
    expect(eventsOf(h)).toEqual(ISSUED_ROWS);

    // 再起動の後: 照合が残した保管に timer が掛かる。
    const h2 = await restart(h);
    expect(existsSync(vaultFileOf(h2, o.paymentId))).toBe(true);
    h2.clock.advance(1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    await h2.core.close();
    expect(existsSync(vaultFileOf(h2, o.paymentId))).toBe(false);
    expect(eventsOf(h2)).toEqual([...ISSUED_ROWS, "handover_credential_expired"]);
    expect(h2.outbound.issueCalls).toBe(0);
  });

  test("close は timer を止める（閉じた後に削除も行も起きない）", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { h, o } = await issued();
    await h.core.close();
    h.clock.advance(EXPIRES_AT - T0);
    await vi.advanceTimersByTimeAsync(EXPIRES_AT - T0);
    expect(existsSync(vaultFileOf(h, o.paymentId))).toBe(true);
    expect(eventsOf(h)).toEqual(ISSUED_ROWS);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("取り直し（設計 §6.3・§7、要件 FR-H15・AC-7）", () => {
  test("応答を受け取り損ねた買い手（発行の記録の後に止まった）は、同じ URL で同じ値を取り直せる。再起動の後も。署名は 1 回", async () => {
    const { h, o } = await stopped("issue_after_recorded", "zusdc");
    expect(h.outbound.issueCalls).toBe(1);
    const again = await retrieve(h, "zusdc");
    expect(again).toMatchObject({ kind: "issued", paymentId: o.paymentId, upstream: { url: URL_A, method: "GET" }, header: { name: "PAYMENT-SIGNATURE", value: BEARER_CANARY }, expiresAt: EXPIRES_AT });
    expect(await buy(h, o.presented, "zusdc")).toEqual(again);
    expect(await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A })).toEqual(again);
    expect(h.outbound.issueCalls).toBe(1);

    const h2 = await restart(h);
    expect(await retrieve(h2, "zusdc")).toEqual({ ...again, view: viewOf(await retrieve(h2, "zusdc")) });
    expect(((await retrieve(h2, "zusdc")) as HandoverIssuedResult).header.value).toBe(BEARER_CANARY);
    expect(calls(h2)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  test("保管が壊れていれば固定の応答（409）。再署名は 0 回", async () => {
    const { h, o } = await issued();
    for (const damage of [() => writeFileSync(vaultFileOf(h, o.paymentId), "\u0000\u0001garbage"), () => plant(h, `${o.paymentId}.json`), () => rmSync(vaultFileOf(h, o.paymentId))]) {
      damage();
      for (const result of [await retrieve(h), await buy(h, o.presented)]) {
        expect(result.kind).toBe("handover_credential_unavailable");
        expect(JSON.stringify(result)).not.toContain(BEARER_CANARY);
        expect(JSON.stringify(result)).not.toContain(PLANTED);
      }
    }
    expect([h.outbound.issueCalls, h.x402.settleCalls, eventsOf(h).length]).toEqual([1, 1, ISSUED_ROWS.length]);
  });

  test("別の principal・別の値・違う上流では読めない（値も状態も出ない）", async () => {
    const { h } = await issued();
    expect(await retrieve(h, "usdc", BOB, ORDER_A)).toEqual({ kind: "not_found" });
    expect(await retrieve(h, "usdc", ALICE, ORDER_B)).toEqual({ kind: "not_found" });
    expect(await retrieve(h, "usdc", ALICE, ORDER_A, URL_B)).toEqual({ kind: "order_mismatch" });
    expect(await retrieve(h, "zusdc", ALICE, ORDER_A)).toEqual({ kind: "order_mismatch" });
    expect(await retrieve(h, "usdc", ALICE, "short")).toEqual({ kind: "invalid_order" });
  });

  test("ownsPayment: principal と注文の値の両方が合うときだけ true（再起動の後も）", async () => {
    const { h, o } = await issued();
    await h.store.append("pay-static", "created", { quoteId: "0xq-static", routeId: "r", principalId: ALICE, requestId: "req-static", source: { amount: "1", asset: "a", network: "n", offer: {} }, destination: { quoted: "1", asset: "a", network: "n" } });
    expect(h.store.byPaymentId("pay-static")).toMatchObject({ principalId: ALICE, status: "created" });
    expect(h.store.byPaymentId("pay-static")?.handover).toBeUndefined();
    for (const core of [h.core, (await restart(h)).core]) {
      expect(core.ownsPayment(o.paymentId, ALICE, ORDER_A)).toBe(true);
      expect(core.ownsPayment(o.paymentId, BOB, ORDER_A)).toBe(false);
      expect(core.ownsPayment(o.paymentId, ALICE, ORDER_B)).toBe(false);
      expect(core.ownsPayment(o.paymentId, ALICE, DIGEST_A)).toBe(false);
      expect(core.ownsPayment(o.paymentId, ALICE, ORDER_A.toUpperCase())).toBe(false);
      expect(core.ownsPayment(o.paymentId, ALICE, undefined)).toBe(false);
      expect(core.ownsPayment(o.paymentId, "", ORDER_A)).toBe(false);
      expect(core.ownsPayment("no-such-payment", ALICE, ORDER_A)).toBe(false);
      // この口でない購入は、値が何であっても false。
      expect(core.ownsPayment("pay-static", ALICE, ORDER_A)).toBe(false);
    }
  });
});

describe("値の置き場（設計 §6、要件 FR-H14・FR-H15・AC-12 の core の分）", () => {
  test("署名の値は保管のファイルと issued の結果にだけ現れ、注文の値はどこにも現れない（発行 → 取り直し → 再起動 → 期限）", async () => {
    const { h, o, result } = await issued("zusdc");
    expect(JSON.stringify({ ...result, header: { name: result.header.name } })).not.toContain(BEARER_CANARY);
    await retrieve(h, "zusdc");
    await buy(h, presentedFor(o.offer, h.clock.now()), "zusdc"); // 違う credential（conflict）
    expect(everythingWrittenOutsideVault(h)).not.toContain(BEARER_CANARY);
    expect(readFileSync(vaultFileOf(h, o.paymentId), "utf8")).toContain(BEARER_CANARY);
    expect(JSON.stringify(h.store.byPaymentId(o.paymentId))).not.toContain(BEARER_CANARY);

    const h2 = await restart(h);
    expect(((await retrieve(h2, "zusdc")) as HandoverIssuedResult).header.value).toBe(BEARER_CANARY);
    expect(everythingWrittenOutsideVault(h2)).not.toContain(BEARER_CANARY);
    h2.clock.advance(EXPIRES_AT - T0);
    expect((await retrieve(h2, "zusdc")).kind).toBe("handover_credential_expired");
    await h2.core.close();
    for (const harness of [h, h2]) {
      const written = everythingWritten(harness);
      expect(written).not.toContain(BEARER_CANARY);
      expect(written).not.toContain(ORDER_A);
      expect(written).not.toContain(ORDER_B);
    }
    expect(h2.journal.records.length).toBeGreaterThan(8);
  });
});

describe("complete の未報告の掃き出し（zUSDC。設計 §5.6・§8）", () => {
  test("credential_issued で未報告（一時の理由）→ 起動時に delivered を報告し直す", async () => {
    const h = await start();
    const o = await order(h, "zusdc");
    h.exact.completeImpl = async () => ({ outcome: "unreported", reason: "unavailable" });
    expect((await buy(h, o.presented, "zusdc")).kind).toBe("issued");
    expect(eventsOf(h).at(-1)).toBe("source_complete_unreported");
    const h2 = await restart(h);
    await h2.core.close();
    expect(h2.exact.completeCalls).toEqual([{ deliveryKey: "dk-1", outcome: "delivered" }]);
    expect(eventsOf(h2).at(-1)).toBe("source_completed");
    expect(h2.journal.records.at(-1)!.patch).toEqual({ outcome: "delivered" });
    expect(h2.store.byPaymentId(o.paymentId)?.status).toBe("credential_issued");
    // 次の起動ではもう報告しない。
    const h3 = await restart(h2);
    await h3.core.close();
    expect(h3.exact.completeCalls).toEqual([]);
    expect(calls(h3)).toEqual([0, 0, 0, 0, 0, 0]);
  });

  test("発行の記録の後・報告の前に止まった → 起動時に delivered を報告する", async () => {
    const { h, o } = await stopped("issue_after_recorded", "zusdc");
    expect(h.exact.completeCalls).toEqual([]);
    const h2 = await restart(h);
    await h2.core.close();
    expect(h2.exact.completeCalls).toEqual([{ deliveryKey: "dk-1", outcome: "delivered" }]);
    expect(eventsOf(h2, o.paymentId).at(-1)).toBe("source_completed");
  });

  test("release の後に止まって未発行の終端になった注文 → failed を報告する", async () => {
    const { h, o } = await stopped("issue_after_release", "zusdc");
    const h2 = await restart(h);
    await h2.core.close();
    expect(h2.store.byPaymentId(o.paymentId)).toMatchObject({ status: "paid_undelivered", terminalReason: "interrupted_at_restart" });
    expect(h2.exact.completeCalls).toEqual([{ deliveryKey: "dk-1", outcome: "failed" }]);
    expect(h2.journal.records.at(-1)).toMatchObject({ event: "source_completed", patch: { outcome: "failed" } });
  });

  test("unknown の注文・恒久の理由で断られた注文・報告済みの注文は掃き出さない", async () => {
    // unknown（署名の後に止まった）。
    const { h } = await stopped("issue_after_sign", "zusdc");
    const h2 = await restart(h);
    await h2.core.close();
    expect(h2.exact.completeCalls).toEqual([]);
    await removeWorkDir(workDir);
    workDir = await makeWorkDir("handover-core-recovery-");
    // 恒久の理由。
    const g = await start();
    const o = await order(g, "zusdc");
    g.exact.completeImpl = async () => ({ outcome: "unreported", reason: "conflicting_outcome" });
    expect((await buy(g, o.presented, "zusdc")).kind).toBe("issued");
    expect(g.journal.records.at(-1)!.patch).toEqual({ outcome: "delivered", reason: "conflicting_outcome" });
    const g2 = await restart(g);
    await g2.core.close();
    expect(g2.exact.completeCalls).toEqual([]);
  });

  test("掃き出しが届かなくても照合は済み、取り直しは通る（行は source_complete_unreported のまま）", async () => {
    const h = await start();
    const o = await order(h, "zusdc");
    h.exact.completeImpl = async () => {
      throw new Error("down");
    };
    expect((await buy(h, o.presented, "zusdc")).kind).toBe("issued");
    const h2 = await reopen(h);
    h2.exact.completeImpl = async () => {
      throw new Error("still down");
    };
    await h2.core.reconcile();
    expect(await retrieve(h2, "zusdc")).toMatchObject({ kind: "issued", header: { value: BEARER_CANARY } });
    await h2.core.close();
    expect(h2.exact.completeCalls.length).toBe(1);
    expect(eventsOf(h2).filter((event) => event === "source_complete_unreported").length).toBe(2);
    expect(h2.outbound.offers).toEqual([UPSTREAM_OFFER]);
  });
});

describe("照合の後の受付（設計 §6.1）", () => {
  test("再起動の後、期限内の注文は新しく購入でき、ACCEPT_BY を過ぎた未払いの注文は進まない", async () => {
    const h = await start();
    const a = await order(h, "usdc", ALICE, ORDER_A, URL_A);
    const b = await order(h, "usdc", BOB, ORDER_B, URL_B);
    const h2 = await restart(h);
    expect((await buy(h2, a.presented, "usdc", ALICE, ORDER_A, URL_A)).kind).toBe("issued");
    h2.clock.advance(ACCEPT_BY - T0);
    expect(await buy(h2, b.presented, "usdc", BOB, ORDER_B, URL_B)).toMatchObject({ kind: "payment_not_accepted", reason: "order_expired" });
    expect(h2.x402.settleCalls).toBe(1);
  });
});
