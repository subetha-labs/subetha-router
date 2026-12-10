/**
 * 返金の流れを通しで（`docs/refund-design.md` §11、タスク T-11）: core・運用者の口（実際の listener）・道具（`refunds`・`outbound:unused`）をつなぐ。
 *
 *   上流が 402 で断る → 一覧が U → 期限のあと未使用を確かめる → `plan` が通る → `signed` → `sent`。
 *   購入の実行中は `plan` が拒否される。予定のあとは、同じ受信の支払いの購入が `refund_hold` で止まる。
 *
 * レールは合成（鍵も送金も無い）。実物の x402 の署名の前の記録は `tests/unit` の adapter の試験、実購入は T-12。
 */
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import type { RouterConfig } from "../../src/config.js";
import { stableJson } from "../../src/core/intent.js";
import { createRouterCore, type QuoteOutcome, type RouterCore } from "../../src/core/orchestrator.js";
import { projectionBody } from "../../src/http/projection.js";
import { startRefundOperator, type RefundOperatorServer } from "../../src/http/refund-operator.js";
import type { CreateOfferRequest, InboundOffer, InboundRail, PaymentCredential, PreflightResult, SettleResult } from "../../src/ports/inbound.js";
import type { DestinationOffer, OutboundRail, PayRequest, PayResult } from "../../src/ports/outbound.js";
import { checkAllUnused, type Rpc } from "../../tools/outbound-unused.js";
import { main as refunds, type RefundsIo } from "../../tools/refunds.js";

const ROUTE = "md-static";
const NET = "eip155:84532";
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const DST_NET = "eip155:5042002";
const DST_ASSET = "0x3600000000000000000000000000000000000000";
const PAY_TO = `0x${"a1".repeat(20)}`;
const PROVIDER = `0x${"b2".repeat(20)}`;
const SIGNER = `0x${"c3".repeat(20)}`;
const PAYER = `0x${"Cd".repeat(20)}`;
const TX = `0x${"ab".repeat(32)}`;
const TX2 = `0x${"cd".repeat(32)}`;
const REFUND_TX = `0x${"9a".repeat(32)}`;
const TOKEN = "operator-token-".padEnd(40, "x");
const OFFER: DestinationOffer = { scheme: "exact", network: DST_NET, asset: DST_ASSET, amount: "900", payTo: PROVIDER };
const SENT = { network: DST_NET, asset: DST_ASSET, from: SIGNER, nonce: `0x${"ef".repeat(32)}`, validBefore: "1800000300" };
const BLOCK_HASH = `0x${"9f".repeat(32)}`;
const runtimeRoot = path.resolve(import.meta.dirname, "../../runtime");

const CONFIG: RouterConfig = {
  approvalTtlMs: 60_000,
  routes: {
    [ROUTE]: {
      routeId: ROUTE,
      canonicalPath: `/v1/routes/${ROUTE}/resource`,
      sourceRail: "x402",
      source: { amount: "1500", asset: ASSET, decimals: 6, network: NET, payTo: PAY_TO },
      destination: { scheme: "exact", network: DST_NET, asset: DST_ASSET, payTo: PROVIDER },
    },
  },
  budget: {
    maxPurchases: 10,
    buckets: [
      { network: NET, asset: ASSET, maxTotal: "100000", maxPerPurchase: "5000" },
      { network: DST_NET, asset: DST_ASSET, maxTotal: "100000", maxPerPurchase: "5000" },
    ],
  },
  refunds: { policy: "manual", contact: "refunds@example.test" },
};

class Inbound implements InboundRail {
  tx = TX;
  verifyImpl: () => Promise<{ isValid: boolean }> = async () => ({ isValid: true });
  #issued = 0;
  async createOffer(request: CreateOfferRequest): Promise<InboundOffer> {
    this.#issued += 1;
    return { scheme: "exact", network: request.network, asset: request.asset, amount: request.amount, payTo: PAY_TO, maxTimeoutSeconds: 120, extra: { challengeNonce: `0xnonce${this.#issued}`, expiresAt: Math.floor(request.nowMs / 1000) + 60, routeBinding: request.routeBinding } };
  }
  preflight(offer: InboundOffer, credential: PaymentCredential): PreflightResult {
    return stableJson(credential.accepted) === stableJson(offer) ? { ok: true } : { ok: false, reason: "offer_mismatch" };
  }
  verify(): Promise<{ isValid: boolean }> {
    return this.verifyImpl();
  }
  async settle(): Promise<SettleResult> {
    return { outcome: "settled", txRef: this.tx, payer: PAYER };
  }
  credentialFor(offer: InboundOffer): PaymentCredential {
    return { x402Version: 2, accepted: offer, payload: { challengeNonce: offer.extra.challengeNonce, tag: "sig" } };
  }
}

class Outbound implements OutboundRail {
  readonly requests: PayRequest[] = [];
  /** 上流は 402 で断る。署名は作った（署名の前の記録を書いてから）。 */
  payImpl: (request: PayRequest) => Promise<PayResult> = async (request) => {
    await request.recordAuthorization!(SENT);
    return { outcome: "rejected", reason: "destination_rejected", authorization: SENT };
  };
  async readChallenge(): Promise<readonly DestinationOffer[]> {
    return [OFFER];
  }
  async pay(request: PayRequest): Promise<PayResult> {
    this.requests.push(request);
    return this.payImpl(request);
  }
}

let workDir: string;
let journalPath: string;
let inbound: Inbound;
let outbound: Outbound;
let core: RouterCore;
let operator: RefundOperatorServer;
let ids = 0;
let clock = Date.now();

type OkQuote = Extract<QuoteOutcome, { ok: true }>;
async function quoteOk(requestId: string): Promise<OkQuote> {
  const outcome = await core.quote({ principalId: "alice", requestId, routeId: ROUTE, source: "alice" });
  expect(outcome.ok).toBe(true);
  return outcome as OkQuote;
}
const purchaseArgs = (quote: OkQuote, requestId: string) => ({ principalId: "alice", requestId, quoteId: quote.quoteId, approval: quote.quoteId, credential: inbound.credentialFor(quote.source.offer), source: "alice" });

/** 道具を、実際の運用者の口と、ディスクの journal に向けて走らせる。 */
async function tool(argv: string[], files: Record<string, unknown> = {}): Promise<{ code: number; out: unknown[] }> {
  const out: string[] = [];
  const io: RefundsIo = {
    read: (file) => (file in files ? JSON.stringify(files[file]) : file === "CONFIG" ? JSON.stringify({ router: CONFIG }) : ""),
    out: (line) => out.push(line),
    err: () => undefined,
    env: { ROUTER_REFUND_OPERATOR_TOKEN: TOKEN },
    nowMs: () => clock,
    fetch,
  };
  const text = await readFile(journalPath, "utf8");
  const code = await refunds(argv, { ...io, read: (file) => (file === "JOURNAL" ? text : io.read(file)) });
  return { code, out: out.map((line) => JSON.parse(line) as unknown) };
}
const port = (): string => String(operator.port);

/** 偽の RPC: 確定したブロックの時刻を返し、どの nonce も未使用と答える。 */
function rpcAt(timestamp: number): Rpc {
  return async (method) => {
    if (method === "eth_chainId") return "0x4cef52";
    if (method === "eth_getBlockByNumber") return { number: "0x64", hash: BLOCK_HASH, timestamp: `0x${timestamp.toString(16)}` };
    if (method === "eth_call") return `0x${"0".repeat(64)}`;
    throw new Error(`unexpected ${method}`);
  };
}

beforeEach(async () => {
  await mkdir(runtimeRoot, { recursive: true });
  workDir = await mkdtemp(path.join(runtimeRoot, "refund-flow-"));
  journalPath = path.join(workDir, "journal.ndjson");
  inbound = new Inbound();
  outbound = new Outbound();
  ids = 0;
  clock = Date.now();
  core = await createRouterCore({ journalPath, config: CONFIG, inbound, outbound, now: () => clock, nextPaymentId: () => `pay-${(ids += 1)}` });
  operator = await startRefundOperator({ refunds: core.refunds, token: TOKEN, port: 0 });
});

afterEach(async () => {
  await operator.close();
  await core.close();
  await rm(workDir, { recursive: true, force: true });
});

describe("上流が断った購入を返す", () => {
  test("U → 未使用の確認 → plan → signed → sent。射影に返金の状態が出て、宛先と根拠は出ない", async () => {
    const quote = await quoteOk("r1");
    const outcome = await core.purchase(purchaseArgs(quote, "r1"));
    expect(outcome.status).not.toBe("delivered");
    const paymentId = quote.paymentId;
    const inboundKey = `${NET}|${TX}`;

    // 一覧（止まった Router の journal からでも、動いている Router の口からでも同じ区分）: 署名の記録があるので U。
    const listed = await tool(["list", "--journal", "JOURNAL", "--config", "CONFIG"]);
    expect(listed).toMatchObject({ code: 0, out: [{ inboundKey, paymentIds: [paymentId], class: "U", notes: ["authorization_recorded"], amount: "1500", payTo: PAY_TO, payer: PAYER }] });
    const live = await tool(["candidates", "--port", port()]);
    expect(live.out[0]).toMatchObject({ candidates: [{ inboundKey, class: "U", notes: ["authorization_recorded"] }], refunds: [] });

    const base = { inboundKey, paymentId, to: PAYER, amount: "1500", asset: ASSET, network: NET, reason: "upstream_rejected" };
    const inboundSeen = { block: { number: "90", hash: BLOCK_HASH }, amount: "1500", payTo: PAY_TO, tx: TX };

    // 未使用の確認なしでは通らない。期限の前の確認（too_early）は根拠にならない。
    expect((await tool(["plan", "--port", port(), "--request", "REQ"], { REQ: { ...base, evidence: { inbound: inboundSeen } } })).out).toEqual([{ ok: false, code: "authorization_unconfirmed" }]);
    const early = await checkAllUnused(await readFile(journalPath, "utf8"), paymentId, rpcAt(Number(SENT.validBefore) - 1));
    expect(early.map((entry) => [entry.result, entry.evidence])).toEqual([["too_early", undefined]]);

    // 期限のあとの確定したブロックで未使用 → その出力を `evidence.unused` に貼る。
    const checked = await checkAllUnused(await readFile(journalPath, "utf8"), paymentId, rpcAt(Number(SENT.validBefore)));
    expect(checked.map((entry) => entry.result)).toEqual(["unused_after_expiry"]);
    const evidence = { inbound: inboundSeen, unused: checked.map((entry) => entry.evidence) };

    // 買い手が申告した別のアドレスには送らない。額は全額だけ。
    expect((await tool(["plan", "--port", port(), "--request", "REQ"], { REQ: { ...base, to: SIGNER, evidence } })).out).toEqual([{ ok: false, code: "payer_mismatch" }]);
    expect((await tool(["plan", "--port", port(), "--request", "REQ"], { REQ: { ...base, amount: "1499", evidence } })).out).toEqual([{ ok: false, code: "amount_mismatch" }]);

    const planned = await tool(["plan", "--port", port(), "--request", "REQ"], { REQ: { ...base, evidence } });
    expect(planned).toMatchObject({ code: 0, out: [{ ok: true, refund: { state: "planned", paymentId, inboundKey, to: PAYER, amount: "1500" } }] });
    const refundId = (planned.out[0] as { refund: { refundId: string } }).refund.refundId;
    // 同じ受信の支払いに 2 つ目の予定は書けない。
    expect((await tool(["plan", "--port", port(), "--request", "REQ"], { REQ: { ...base, evidence } })).out).toEqual([{ ok: false, code: "already_planned_or_sent" }]);

    const projected = (): Record<string, unknown> => projectionBody(core.status(paymentId, "alice")!) as Record<string, unknown>;
    expect(projected()["refund"]).toEqual({ state: "planned", amount: "1500", asset: ASSET, network: NET });
    // 送金の前に `sent` は書けない（署名の印が先）。
    expect((await tool(["sent", "--port", port(), "--refund", refundId, "--tx", REFUND_TX])).out).toEqual([{ ok: false, code: "wrong_state" }]);
    expect((await tool(["signed", "--port", port(), "--refund", refundId])).code).toBe(0);
    expect(projected()["refund"]).toEqual({ state: "planned", amount: "1500", asset: ASSET, network: NET });
    // 署名のあとは、根拠なしでは取り消せない。
    expect((await tool(["cancel", "--port", port(), "--refund", refundId])).out).toEqual([{ ok: false, code: "wrong_state" }]);
    expect((await tool(["sent", "--port", port(), "--refund", refundId, "--tx", REFUND_TX])).code).toBe(0);
    expect(projected()["refund"]).toEqual({ state: "sent", amount: "1500", asset: ASSET, network: NET, txRef: REFUND_TX });
    const body = JSON.stringify(projected());
    expect(body).not.toContain(PAYER);
    expect(body).not.toContain(SENT.nonce);
    expect(body).not.toContain(BLOCK_HASH);

    // 一覧に返金の状態が出る。7 日を過ぎても、送金済みなら遅れの印は付かない。
    clock += 8 * 86_400_000;
    const after = await tool(["list", "--journal", "JOURNAL", "--config", "CONFIG"]);
    expect(after.out).toMatchObject([{ inboundKey, refund: { refundId, state: "sent", txRef: REFUND_TX } }]);
    expect(after.out[0]).not.toHaveProperty("overdue");

    // 再起動のあとも同じ（行から読める）。
    await operator.close();
    await core.close();
    core = await createRouterCore({ journalPath, config: CONFIG, inbound, outbound, now: () => clock, nextPaymentId: () => `pay-${(ids += 1)}` });
    operator = await startRefundOperator({ refunds: core.refunds, token: TOKEN, port: 0 });
    expect(core.refunds.list()).toMatchObject([{ refundId, state: "sent", txRef: REFUND_TX }]);
    expect((await tool(["plan", "--port", port(), "--request", "REQ"], { REQ: { ...base, evidence } })).out).toEqual([{ ok: false, code: "already_planned_or_sent" }]);
  });
});

describe("実行中の購入と保留", () => {
  test("購入の実行中は plan が拒否される。予定のあとは、同じ受信の支払いの購入が refund_hold で止まり、上流には払わない", async () => {
    // 1 件目: 送信に進まずに終わった（上流の条件が変わった）。R。
    outbound.payImpl = async () => ({ outcome: "not_sent", reason: "destination_quote_changed" });
    const first = await quoteOk("r1");
    await core.purchase(purchaseArgs(first, "r1"));
    const inboundKey = `${NET}|${TX}`;
    const listed = await tool(["list", "--journal", "JOURNAL", "--config", "CONFIG"]);
    expect(listed.out).toMatchObject([{ inboundKey, class: "R", notes: ["inbound_confirmation_required"] }]);
    const request = { inboundKey, paymentId: first.paymentId, to: PAYER, amount: "1500", asset: ASSET, network: NET, reason: "not_sent", evidence: { inbound: { block: { number: "90", hash: BLOCK_HASH }, amount: "1500", payTo: PAY_TO } } };

    // 2 件目（別の受信の支払い）が verify の最中: plan は通らない。
    inbound.tx = TX2;
    let release!: (value: { isValid: boolean }) => void;
    inbound.verifyImpl = () => new Promise((done) => (release = done));
    const second = await quoteOk("r2");
    const running = core.purchase(purchaseArgs(second, "r2"));
    await new Promise((done) => setTimeout(done, 20));
    // 同じ受取先に進行中の購入がある（条件 7。実行中の計数より先に、行から言える理由で拒否する）。
    expect((await tool(["plan", "--port", port(), "--request", "REQ"], { REQ: request })).out).toEqual([{ ok: false, code: "recipient_busy" }]);
    expect((await tool(["list", "--journal", "JOURNAL", "--config", "CONFIG", "--class", "in_progress"])).out).toMatchObject([
      { inboundKey, class: "in_progress", notes: ["recipient_busy"] },
      // verify の最中の 2 件目も、受信の settle に進んだ購入として出る。
      { paymentIds: [second.paymentId], class: "in_progress", notes: ["not_terminal"] },
    ]);
    release({ isValid: true });
    await running;
    inbound.verifyImpl = async () => ({ isValid: true });

    // 終わると通る。
    expect((await tool(["plan", "--port", port(), "--request", "REQ"], { REQ: request })).code).toBe(0);

    // 予定のあと: 同じ受信の支払い（TX）を settle した購入は、送信に進まない。
    inbound.tx = TX;
    const paid = outbound.requests.length;
    const third = await quoteOk("r3");
    const held = await core.purchase(purchaseArgs(third, "r3"));
    expect(held).toMatchObject({ status: "paid_data_unavailable", terminalReason: "refund_hold" });
    expect(outbound.requests.length).toBe(paid);
    // 保留で止まった購入は同じ受信の支払いの兄弟になる。返金は 1 回だけ（予定はすでにある）。
    const after = await tool(["candidates", "--port", port()]);
    expect((after.out[0] as { candidates: { inboundKey: string; paymentIds: string[]; refund?: { state: string } }[] }).candidates.find((entry) => entry.inboundKey === inboundKey)).toMatchObject({ paymentIds: [first.paymentId, third.paymentId], refund: { state: "planned" } });
  });
});
