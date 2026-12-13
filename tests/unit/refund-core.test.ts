/**
 * 返金の記録を core が書く部分（`docs/refund-design.md` §3.2・§4・§6.2 の 7・§6.3、タスク T-2・T-3・T-7）。
 * 合成レール（鍵も送金も無い）で core を起動し、journal の行と、返金の運用の口から見える事実を確かめる。
 */
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { IntentStore, RefundHoldError } from "../../src/core/store.js";

import type { RouterConfig } from "../../src/config.js";
import { isRefundRecordVersion, refundSettlePatch, settledPayerOf } from "../../src/core/inbound-key.js";
import { stableJson } from "../../src/core/intent.js";
import { refundRecipientsOf } from "../../src/core/refund-env.js";
import { createRouterCore, type QuoteOutcome, type RouterCore } from "../../src/core/orchestrator.js";
import type { CreateOfferRequest, InboundOffer, InboundRail, PaymentCredential, PreflightResult, SettleResult } from "../../src/ports/inbound.js";
import type { DestinationOffer, OutboundRail, PayRequest, PayResult, UpstreamTarget } from "../../src/ports/outbound.js";

const ROUTE = "md-static";
const SRC_NETWORK = "eip155:42431";
const SRC_ASSET = "0x20c0000000000000000000000000000000000000";
const DST_NETWORK = "eip155:84532";
const DST_ASSET = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const OFFER: DestinationOffer = { scheme: "exact", network: DST_NETWORK, asset: DST_ASSET, amount: "900", payTo: "0x0000000000000000000000000000000000000a11" };
const BODY = { price: "3000" };
const TX = `0x${"ab".repeat(32)}`;
const PAYER = `0x${"Cd".repeat(20)}`;
const runtimeRoot = path.resolve(import.meta.dirname, "../../runtime");

const CONFIG: RouterConfig = {
  approvalTtlMs: 60_000,
  routes: {
    [ROUTE]: {
      routeId: ROUTE,
      canonicalPath: `/v1/routes/${ROUTE}/resource`,
      // 返金の範囲に入る受信（無指定は `subetha` = zUSDC で、範囲外）。
      sourceRail: "mpp",
      source: { amount: "1500", asset: SRC_ASSET, decimals: 6, network: SRC_NETWORK },
      destination: { scheme: "exact", network: DST_NETWORK, asset: DST_ASSET, payTo: OFFER.payTo },
    },
  },
  budget: {
    maxPurchases: 10,
    buckets: [
      { network: SRC_NETWORK, asset: SRC_ASSET, maxTotal: "100000", maxPerPurchase: "5000" },
      { network: DST_NETWORK, asset: DST_ASSET, maxTotal: "100000", maxPerPurchase: "5000" },
    ],
  },
};

class SyntheticInbound implements InboundRail {
  settleImpl: () => Promise<SettleResult> = async () => ({ outcome: "settled", txRef: TX, payer: PAYER });
  verifyImpl: () => Promise<{ isValid: boolean }> = async () => ({ isValid: true });
  #issued = 0;
  async createOffer(request: CreateOfferRequest): Promise<InboundOffer> {
    this.#issued += 1;
    return {
      scheme: "tempo/charge",
      network: request.network,
      asset: request.asset,
      amount: request.amount,
      payTo: "0xrouter",
      maxTimeoutSeconds: 120,
      extra: { challengeNonce: `0xnonce${this.#issued}`, expiresAt: Math.floor(request.nowMs / 1000) + 60, routeBinding: request.routeBinding },
    };
  }
  preflight(offer: InboundOffer, credential: PaymentCredential, nowMs: number): PreflightResult {
    if (credential.payload.challengeNonce !== offer.extra.challengeNonce) return { ok: false, reason: "nonce_mismatch" };
    if (offer.extra.expiresAt * 1000 <= nowMs) return { ok: false, reason: "offer_expired" };
    if (stableJson(credential.accepted) !== stableJson(offer)) return { ok: false, reason: "offer_mismatch" };
    return { ok: true };
  }
  verify(): Promise<{ isValid: boolean }> {
    return this.verifyImpl();
  }
  settle(): Promise<SettleResult> {
    return this.settleImpl();
  }
  credentialFor(offer: InboundOffer): PaymentCredential {
    return { x402Version: 2, accepted: offer, payload: { challengeNonce: offer.extra.challengeNonce, tag: "sig" } };
  }
}

class SyntheticOutbound implements OutboundRail {
  readonly requests: PayRequest[] = [];
  payImpl: (request: PayRequest) => Promise<PayResult> = async () => ({ outcome: "paid", body: BODY, contentType: "application/json", txRef: "dst-tx-1" });
  async readChallenge(_routeId: string, _target?: UpstreamTarget): Promise<readonly DestinationOffer[]> {
    return [OFFER];
  }
  async pay(request: PayRequest): Promise<PayResult> {
    this.requests.push(request);
    return this.payImpl(request);
  }
}

let workDir: string;
let journalPath: string;
let inbound: SyntheticInbound;
let outbound: SyntheticOutbound;
let ids = 0;
const clock = 1_800_000_000_000;
const opened: RouterCore[] = [];

async function boot(config: RouterConfig = CONFIG): Promise<RouterCore> {
  const core = await createRouterCore({ journalPath, config, inbound, outbound, now: () => clock, nextPaymentId: () => `pay-${(ids += 1)}` });
  opened.push(core);
  return core;
}

type OkQuote = Extract<QuoteOutcome, { ok: true }>;

async function quoteOk(core: RouterCore, requestId: string): Promise<OkQuote> {
  const outcome = await core.quote({ principalId: "alice", requestId, routeId: ROUTE, source: "alice" });
  expect(outcome.ok).toBe(true);
  return outcome as OkQuote;
}

function purchaseArgs(quote: OkQuote, requestId: string) {
  return { principalId: "alice", requestId, quoteId: quote.quoteId, approval: quote.quoteId, credential: inbound.credentialFor(quote.source.offer), source: "alice" };
}

async function rows(event?: string): Promise<{ paymentId: string; event: string; patch: Record<string, unknown> }[]> {
  const text = await readFile(journalPath, "utf8").catch(() => "");
  const all = text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { paymentId: string; event: string; patch: Record<string, unknown> });
  return event === undefined ? all : all.filter((row) => row.event === event);
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

beforeEach(async () => {
  await mkdir(runtimeRoot, { recursive: true });
  workDir = await mkdtemp(path.join(runtimeRoot, "refund-core-"));
  journalPath = path.join(workDir, "journal.ndjson");
  inbound = new SyntheticInbound();
  outbound = new SyntheticOutbound();
  ids = 0;
});

afterEach(async () => {
  for (const core of opened.splice(0)) await core.close();
  await rm(workDir, { recursive: true, force: true });
});

describe("設定から決まる受取先（申告だけの返金の「知っている受取先」。レビュー R-n）", () => {
  test("返金の範囲に入る受信（x402・mpp）の route・プロファイルの受取先だけ。静的 route の無指定（subetha）・subetha-exact・受取先なしは数えない", () => {
    const { sourceRail: _declared, ...bare } = CONFIG.routes[ROUTE]!;
    const route = (id: string, payTo: string | undefined, sourceRail?: string) => ({
      ...bare,
      routeId: id,
      ...(sourceRail === undefined ? {} : { sourceRail }),
      source: { ...CONFIG.routes[ROUTE]!.source, ...(payTo === undefined ? {} : { payTo }) },
    });
    const profile = (payTo: string, sourceRail: string) => ({ sourceRail, source: { network: SRC_NETWORK, asset: SRC_ASSET, payTo } });
    const config = {
      ...CONFIG,
      routes: { a: route("a", "0xdefault"), b: route("b", "0xx402", "x402"), c: route("c", "0xmpp", "mpp"), d: route("d", "0xexact", "subetha-exact"), e: route("e", undefined, "x402") },
      dynamic: { profiles: { p1: profile("0xdyn-x402", "x402"), p2: profile("0xdyn-mpp", "mpp"), p3: profile("0xdyn-subetha", "subetha"), p4: profile("0xdyn-exact", "subetha-exact") } },
    } as unknown as RouterConfig;
    expect(refundRecipientsOf(config).map((recipient) => recipient.payTo)).toEqual(["0xx402", "0xmpp", "0xdyn-x402", "0xdyn-mpp"]);
    expect(refundRecipientsOf(undefined)).toEqual([]);
  });
});

describe("refundSettlePatch", () => {
  test("版の印は常に、返金先は形どおりの時だけ", () => {
    expect(refundSettlePatch({ outcome: "settled", txRef: TX, payer: PAYER })).toEqual({ rv: 2, payer: PAYER });
    expect(refundSettlePatch({ outcome: "settled", txRef: TX })).toEqual({ rv: 2 });
    for (const payer of ["", "someone", 1, null, {}, `0x${"ab".repeat(19)}`]) expect(refundSettlePatch({ payer })).toEqual({ rv: 2 });
    expect(refundSettlePatch(undefined)).toEqual({ rv: 2 });
    expect(refundSettlePatch("x")).toEqual({ rv: 2 });
  });

  test("行から読む返金先: EVM の形は版に依らない。Solana の形は、持ち主を確かめる版（rv: 2）の行だけ", () => {
    const SOL_PAYER = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
    expect(settledPayerOf({ payer: PAYER, rv: 1 })).toBe(PAYER);
    expect(settledPayerOf({ payer: PAYER, rv: 2 })).toBe(PAYER);
    // 版の印の無い行の EVM の返金先（秘匿購入の行。`docs/witness-facts.md` §2）は今までどおり読む。
    expect(settledPayerOf({ payer: PAYER })).toBe(PAYER);
    expect(settledPayerOf({ payer: SOL_PAYER, rv: 2 })).toBe(SOL_PAYER);
    // rv: 1 の Solana の返金先は、ATA の一致だけで記録した値（委任の署名者かもしれない）: 読まない。
    expect(settledPayerOf({ payer: SOL_PAYER, rv: 1 })).toBeUndefined();
    expect(settledPayerOf({ payer: SOL_PAYER })).toBeUndefined();
    expect(settledPayerOf({ payer: SOL_PAYER, rv: "2" })).toBeUndefined();
    for (const payer of ["", "someone", 1, null, {}, undefined]) expect(settledPayerOf({ payer, rv: 2 })).toBeUndefined();
    expect([0, 1, 2, 3, "1", undefined, true].map((rv) => isRefundRecordVersion(rv))).toEqual([false, true, true, false, false, false, false]);
  });
});

describe("source_settled の行（T-2）", () => {
  test("rail が返した返金先と版の印が行に入り、事実から読める", async () => {
    const core = await boot();
    const quote = await quoteOk(core, "r1");
    const outcome = await core.purchase(purchaseArgs(quote, "r1"));
    expect(outcome.status).toBe("delivered");
    expect((await rows("source_settled")).map((row) => row.patch)).toEqual([{ txRef: TX, rv: 2, payer: PAYER }]);
    expect(core.refunds.factsOf(quote.paymentId)).toMatchObject({ rv: true, inboundKey: `${SRC_NETWORK}|${TX}` });
    // 返金先は公開の射影に出ない。
    expect(JSON.stringify(core.status(quote.paymentId, "alice"))).not.toContain(PAYER);
  });

  test("返金先を返さない rail・形の違う値では欄が無い（購入は変わらない）", async () => {
    const core = await boot();
    inbound.settleImpl = async () => ({ outcome: "settled", txRef: TX });
    const first = await quoteOk(core, "r1");
    expect((await core.purchase(purchaseArgs(first, "r1"))).status).toBe("delivered");
    inbound.settleImpl = async () => ({ outcome: "settled", txRef: `0x${"cd".repeat(32)}`, payer: "someone" });
    const second = await quoteOk(core, "r2");
    expect((await core.purchase(purchaseArgs(second, "r2"))).status).toBe("delivered");
    expect((await rows("source_settled")).map((row) => row.patch)).toEqual([{ txRef: TX, rv: 2 }, { txRef: `0x${"cd".repeat(32)}`, rv: 2 }]);
  });
});

describe("上流用の署名の記録（T-3）", () => {
  const SENT = { network: DST_NETWORK, asset: DST_ASSET, from: `0x${"11".repeat(20)}`, nonce: `0x${"Ef".repeat(32)}`, validBefore: "1800000300" };

  test("core は送信の rail に記録の口を渡し、rail が呼ぶと行が書かれる（送信の結果の前に）", async () => {
    const core = await boot();
    const seen: string[] = [];
    outbound.payImpl = async (request) => {
      expect(typeof request.recordAuthorization).toBe("function");
      seen.push(await request.recordAuthorization!(SENT));
      // 行は、rail が上流へ送る前に journal にある。
      expect((await rows("destination_authorization")).length).toBe(1);
      return { outcome: "rejected", reason: "destination_rejected", authorization: SENT };
    };
    const quote = await quoteOk(core, "r1");
    const outcome = await core.purchase(purchaseArgs(quote, "r1"));
    expect(outcome.status).not.toBe("delivered");
    expect(seen).toEqual(["recorded"]);
    expect((await rows("destination_authorization")).map((row) => row.patch)).toEqual([{ ...SENT, nonce: SENT.nonce.toLowerCase(), attempt: 1 }]);
    expect(core.refunds.factsOf(quote.paymentId)).toMatchObject({ rv: true, reachedDestination: true, authorizations: [{ nonce: SENT.nonce.toLowerCase(), source: "destination_authorization" }] });
    // 終端のあとは書けない。
    expect(await outbound.requests[0]!.recordAuthorization!({ ...SENT, nonce: `0x${"01".repeat(32)}` })).toBe("unavailable");
    expect((await rows("destination_authorization")).length).toBe(1);
  });

  test("送信に進まなかった購入・rail が呼ばなかった購入には行が無い", async () => {
    const core = await boot();
    const quote = await quoteOk(core, "r1");
    expect((await core.purchase(purchaseArgs(quote, "r1"))).status).toBe("delivered");
    expect(await rows("destination_authorization")).toEqual([]);
    expect(core.refunds.factsOf(quote.paymentId)).toMatchObject({ reachedDestination: true, authorizations: [] });
  });
});

describe("実行中の購入の計数（T-2）", () => {
  test("verify の最中は 1、終わると 0。例外で終わっても戻る", async () => {
    const core = await boot();
    expect(core.refunds.activePurchases()).toBe(0);
    const gate = deferred<{ isValid: boolean }>();
    inbound.verifyImpl = () => gate.promise;
    const quote = await quoteOk(core, "r1");
    const running = core.purchase(purchaseArgs(quote, "r1"));
    await new Promise((done) => setTimeout(done, 20));
    expect(core.refunds.activePurchases()).toBe(1);
    gate.resolve({ isValid: true });
    await running;
    expect(core.refunds.activePurchases()).toBe(0);

    inbound.verifyImpl = async () => {
      throw new Error("boom");
    };
    const second = await quoteOk(core, "r2");
    await core.purchase(purchaseArgs(second, "r2")).catch(() => undefined);
    expect(core.refunds.activePurchases()).toBe(0);
  });

  test("知らない quote の購入でも戻る。2 件が同時なら 2", async () => {
    const core = await boot();
    await core.purchase({ principalId: "alice", requestId: "x", quoteId: "0xnope", approval: "0xnope", credential: { x402Version: 2, accepted: {} as InboundOffer, payload: { challengeNonce: "0xnope" } }, source: "alice" });
    expect(core.refunds.activePurchases()).toBe(0);
    const gate = deferred<{ isValid: boolean }>();
    inbound.verifyImpl = () => gate.promise;
    const a = await quoteOk(core, "r1");
    const b = await quoteOk(core, "r2");
    const both = [core.purchase(purchaseArgs(a, "r1")), core.purchase(purchaseArgs(b, "r2"))];
    await new Promise((done) => setTimeout(done, 20));
    expect(core.refunds.activePurchases()).toBe(2);
    gate.resolve({ isValid: true });
    await Promise.all(both);
    expect(core.refunds.activePurchases()).toBe(0);
  });
});

describe("返金の保留（§6.3）と方針（§9）: 静的な購入", () => {
  const MANUAL: RouterConfig = { ...CONFIG, refunds: { policy: "manual", contact: "refunds@example.test" } };
  /** settle が返す取引（`TX`）に、購入の無い支払いとして返金の予定を書く（受取先は発行済みの offer の `payTo`）。 */
  const claimPlan = { inboundKey: `${SRC_NETWORK}|${TX}`, to: PAYER, amount: "1500", asset: SRC_ASSET, network: SRC_NETWORK, reason: "claim", manualClaim: true, evidence: { inbound: { block: { number: "1", hash: "0xab" }, amount: "1500", payTo: "0xrouter", tx: TX, asset: SRC_ASSET, from: PAYER } } };

  test("方針が無指定（none）なら予定を受けない。manual なら受ける", async () => {
    const off = await boot();
    await quoteOk(off, "r1");
    expect(off.refunds.policy()).toBe("none");
    expect(await off.refunds.plan(claimPlan)).toEqual({ ok: false, code: "policy_off" });
    expect(await rows("refund_planned")).toEqual([]);
    await off.close();
    opened.splice(0);
    const on = await boot(MANUAL);
    expect(on.refunds.policy()).toBe("manual");
    expect(await on.refunds.plan(claimPlan)).toMatchObject({ ok: true, refund: { state: "planned", paymentId: `claim:${SRC_NETWORK}|${TX}` } });
    expect(on.refunds.list()).toHaveLength(1);
  });

  test("受信の支払いに返金の予定があれば、送信に進まない: 上流への支払いは 0 回、終端は paid_undelivered / refund_hold。再起動しても送らない", async () => {
    const core = await boot(MANUAL);
    const quote = await quoteOk(core, "r1");
    const planned = await core.refunds.plan(claimPlan);
    expect(planned.ok).toBe(true);
    const outcome = await core.purchase(purchaseArgs(quote, "r1"));
    expect(outcome).toMatchObject({ paymentId: quote.paymentId, status: "paid_data_unavailable", terminalReason: "refund_hold" });
    expect(outbound.requests).toHaveLength(0);
    expect(await rows("destination_pending")).toEqual([]);
    expect(await rows("destination_authorization")).toEqual([]);
    expect((await rows("paid_undelivered")).map((row) => row.patch)).toEqual([{ outcome: "not_sent", reason: "refund_hold" }]);
    // 受信は記録どおり settle 済み（返金の対象として見える）。
    expect(core.refunds.factsOf(quote.paymentId)).toMatchObject({ rv: true, inboundKey: `${SRC_NETWORK}|${TX}`, reachedDestination: false });
    await core.close();
    opened.splice(0);
    const again = await boot(MANUAL);
    expect(again.status(quote.paymentId, "alice")).toMatchObject({ status: "paid_data_unavailable" });
    const retry = await again.purchase(purchaseArgs(quote, "r1"));
    expect(retry.status).toBe("paid_data_unavailable");
    expect(outbound.requests).toHaveLength(0);
    expect(again.refunds.list()).toHaveLength(1);
  });

  test("settle の参照から照合の鍵を作れない購入も、同じ受取先に申告の予定があれば送信に進まない（鍵だけの検査に戻ると落ちる。レビュー R-n）", async () => {
    const core = await boot(MANUAL);
    const quote = await quoteOk(core, "r1");
    expect((await core.refunds.plan(claimPlan)).ok).toBe(true);
    // rail が、取引の hash の形でない参照を返す（鍵を作れない）。予定の取引と同じかどうかは分からない。
    inbound.settleImpl = async () => ({ outcome: "settled", txRef: "receipt-without-a-hash" });
    const outcome = await core.purchase(purchaseArgs(quote, "r1"));
    expect(outcome).toMatchObject({ paymentId: quote.paymentId, status: "paid_data_unavailable", terminalReason: "refund_hold" });
    expect(outbound.requests).toHaveLength(0);
    expect(await rows("destination_pending")).toEqual([]);
    expect((await rows("paid_undelivered")).map((row) => row.patch)).toEqual([{ outcome: "not_sent", reason: "refund_hold" }]);
    expect(core.refunds.factsOf(quote.paymentId).inboundKey).toBeUndefined();
  });

  test("鍵を作れない参照でも、申告の予定が無ければ今までどおり届く（保留は予定があるからで、参照の形のせいではない）", async () => {
    const core = await boot(MANUAL);
    const quote = await quoteOk(core, "r1");
    inbound.settleImpl = async () => ({ outcome: "settled", txRef: "receipt-without-a-hash" });
    expect((await core.purchase(purchaseArgs(quote, "r1"))).status).toBe("delivered");
    expect(outbound.requests).toHaveLength(1);
  });

  test("最初の検査のあとに予定が書かれた場合: store が送信の開始の行を拒み、core は送信に進まずに refund_hold で終える", async () => {
    const core = await boot(MANUAL);
    const quote = await quoteOk(core, "r1");
    // 予定は公開の口からは購入の実行中に書けない（条件 7）。store の検査だけが効く場面を、行の追記の直前に予定が入った形で作る。
    const original = IntentStore.prototype.append;
    const spy = vi.spyOn(IntentStore.prototype, "append").mockImplementation(async function (this: IntentStore, paymentId: string, event: string, patch: Record<string, unknown>) {
      if (event === "destination_pending") throw new RefundHoldError();
      return original.call(this, paymentId, event, patch);
    } as typeof original);
    try {
      const outcome = await core.purchase(purchaseArgs(quote, "r1"));
      expect(outcome).toMatchObject({ paymentId: quote.paymentId, status: "paid_data_unavailable", terminalReason: "refund_hold" });
    } finally {
      spy.mockRestore();
    }
    expect(outbound.requests).toHaveLength(0);
    expect(await rows("destination_pending")).toEqual([]);
    expect((await rows("paid_undelivered")).map((row) => row.patch)).toEqual([{ outcome: "not_sent", reason: "refund_hold" }]);
    // ほかの失敗（journal が使えないなど）は今までどおり投げる（refund_hold に読み替えない）。
    const other = await quoteOk(core, "r2");
    inbound.settleImpl = async () => ({ outcome: "settled", txRef: `0x${"12".repeat(32)}`, payer: PAYER });
    const failing = vi.spyOn(IntentStore.prototype, "append").mockImplementation(async function (this: IntentStore, paymentId: string, event: string, patch: Record<string, unknown>) {
      if (event === "destination_pending") throw new Error("disk full");
      return original.call(this, paymentId, event, patch);
    } as typeof original);
    try {
      await expect(core.purchase(purchaseArgs(other, "r2"))).rejects.toThrow("disk full");
    } finally {
      failing.mockRestore();
    }
    expect(outbound.requests).toHaveLength(0);
  });

  test("保留の無い購入は今までどおり届く（方針が manual でも）", async () => {
    const core = await boot(MANUAL);
    const quote = await quoteOk(core, "r1");
    expect((await core.purchase(purchaseArgs(quote, "r1"))).status).toBe("delivered");
    expect(outbound.requests).toHaveLength(1);
    // 届けた購入の支払いは返せない。
    expect(await core.refunds.plan({ ...claimPlan, manualClaim: undefined, paymentId: quote.paymentId, reason: "not_sent", evidence: { inbound: { block: { number: "1", hash: "0xab" }, amount: "1500", payTo: "0xrouter" } } })).toEqual({ ok: false, code: "delivered" });
  });
});
