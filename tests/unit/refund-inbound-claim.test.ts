/**
 * MPP の申告の記録（`docs/refund-design.md` §5、タスク T-5）。
 * - adapter の読み取り（買い手が送出済みの形だけ）、store の行（形・重複・量の上限・再起動）、core の入口（断った時だけ 1 行、結果は変えない）。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Credential } from "mppx";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { mppClaimRefOf } from "../../src/adapters/inbound/mpp-claim.js";
import type { RouterConfig } from "../../src/config.js";
import { stableJson } from "../../src/core/intent.js";
import { openJournal, type Journal } from "../../src/core/journal.js";
import { createRouterCore, type QuoteOutcome, type RouterCore } from "../../src/core/orchestrator.js";
import { INBOUND_CLAIM_PER_DAY, INBOUND_CLAIM_PER_MINUTE, inboundClaimOf } from "../../src/core/refund.js";
import { IntentStore } from "../../src/core/store.js";
import type { CreateOfferRequest, InboundOffer, InboundRail, PaymentCredential, PreflightResult, SettleResult } from "../../src/ports/inbound.js";
import type { DestinationOffer, OutboundRail, PayResult } from "../../src/ports/outbound.js";

const TEMPO = "eip155:42431";
const SOL = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const ASSET = "0x20c0000000000000000000000000000000000000";
const PAY_TO = `0x${"11".repeat(20)}`;
const HASH = `0x${"Ab".repeat(32)}`;
// base58 の `1` は 0 のバイト。64 個で 64 バイトの署名の形になる。
const SIGNATURE = "1".repeat(64);
const hashOf = (n: number): string => `0x${n.toString(16).padStart(64, "0")}`;

function wireOf(payload: unknown): string {
  const challenge = { id: "id-1", realm: "r", method: "tempo", intent: "charge", request: { amount: "1500", currency: ASSET, recipient: PAY_TO }, expires: new Date(Date.now() + 600_000).toISOString() };
  return Credential.serialize({ challenge, payload } as never);
}
function credentialOf(wire: unknown): PaymentCredential {
  return { x402Version: 2, accepted: {} as InboundOffer, payload: { challengeNonce: "id-1", credential: wire } };
}

describe("mppClaimRefOf（adapter の読み取り）", () => {
  test("買い手が送出済みの形だけを読む: Tempo の hash 型、Solana の signature 型", () => {
    expect(mppClaimRefOf(credentialOf(wireOf({ type: "hash", hash: HASH })))).toEqual({ tx: HASH, rail: "mpp" });
    expect(mppClaimRefOf(credentialOf(wireOf({ type: "signature", signature: SIGNATURE })))).toEqual({ tx: SIGNATURE, rail: "mpp" });
  });

  test("Router が送出する形（transaction 型）・読めない封筒・形の違う値は読まない。投げない", () => {
    expect(mppClaimRefOf(credentialOf(wireOf({ type: "transaction", transaction: "AAAA" })))).toBeUndefined();
    expect(mppClaimRefOf(credentialOf(wireOf({ type: "transaction", signature: "0x02" })))).toBeUndefined();
    expect(mppClaimRefOf(credentialOf(wireOf({ type: "hash", hash: 1 })))).toBeUndefined();
    expect(mppClaimRefOf(credentialOf(wireOf({ type: "hash", hash: "x".repeat(97) })))).toBeUndefined();
    expect(mppClaimRefOf(credentialOf(wireOf(["hash"])))).toBeUndefined();
    for (const wire of ["", "not-a-credential", 1, null, undefined, "x".repeat(16_385)]) expect(mppClaimRefOf(credentialOf(wire))).toBeUndefined();
    expect(mppClaimRefOf(undefined)).toBeUndefined();
    expect(mppClaimRefOf({ x402Version: 2 } as never)).toBeUndefined();
    // x402 の credential（wire が無い）は読まない。
    expect(mppClaimRefOf({ x402Version: 2, accepted: {} as InboundOffer, payload: { challengeNonce: "n", authorization: {}, signature: "0x" } })).toBeUndefined();
  });
});

describe("inboundClaimOf（欄の形と上限）", () => {
  const base = { network: TEMPO, asset: ASSET, payTo: PAY_TO, tx: HASH, reason: "verification_failed", rail: "mpp" };
  test("取引の参照は正規化し、鍵を持つ", () => {
    expect(inboundClaimOf(base)).toEqual({ key: `${TEMPO}|${HASH.toLowerCase()}`, network: TEMPO, asset: ASSET, payTo: PAY_TO, tx: HASH.toLowerCase(), reason: "verification_failed", rail: "mpp" });
    expect(inboundClaimOf({ ...base, network: SOL, tx: SIGNATURE, quoteId: "0xq-1" })).toMatchObject({ key: `${SOL}|${SIGNATURE}`, tx: SIGNATURE, quoteId: "0xq-1" });
  });
  test("上限を超える値・形の違う値・鍵を作れない参照は読まない", () => {
    for (const patch of [
      { network: `eip155:${"1".repeat(58)}` },
      { network: "tempo" },
      { asset: "a".repeat(65) },
      { asset: "has space" },
      { asset: "" },
      { payTo: "b".repeat(65) },
      { payTo: 'quote"' },
      { payTo: 1 },
      { tx: "0x12" },
      { tx: SIGNATURE },
      { tx: `${HASH}00` },
      { quoteId: "q".repeat(65) },
      { quoteId: 5 },
      { reason: "Free text reason" },
      { reason: "r".repeat(65) },
      { rail: "r".repeat(17) },
      { rail: undefined },
    ]) {
      expect(inboundClaimOf({ ...base, ...patch }), JSON.stringify(patch)).toBeUndefined();
    }
    expect(inboundClaimOf(null)).toBeUndefined();
    expect(inboundClaimOf("x")).toBeUndefined();
  });
});

describe("store の行", () => {
  let dir: string;
  const opened: Journal[] = [];
  const claim = { network: TEMPO, asset: ASSET, payTo: PAY_TO, tx: HASH, reason: "verification_failed", rail: "mpp" };
  const created = { quoteId: "0xq-1", routeId: "r", principalId: "alice", requestId: "req-1", source: { amount: "1000", asset: ASSET, network: TEMPO, offer: {} }, destination: { quoted: "900", asset: ASSET, network: TEMPO }, createdAtMs: 1, approvalExpiresAtMs: 2 };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "refund-claim-"));
  });
  afterEach(async () => {
    for (const journal of opened.splice(0)) await journal.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function load(): Promise<{ store: IntentStore; journal: Journal }> {
    const journal = await openJournal({ journalPath: path.join(dir, "journal.ndjson") });
    opened.push(journal);
    return { store: await IntentStore.load(journal), journal };
  }
  async function reload(): Promise<{ store: IntentStore; journal: Journal }> {
    for (const journal of opened.splice(0)) await journal.close();
    return load();
  }

  test("購入の無い申告は `claim:<鍵>` で 1 行。同じ取引の 2 回目は書かない（大文字小文字の違いも同じ取引）", async () => {
    const { store, journal } = await load();
    expect(await store.recordInboundClaim(claim)).toBe("recorded");
    const row = journal.records.at(-1)!;
    expect([row.paymentId, row.event]).toEqual([`claim:${TEMPO}|${HASH.toLowerCase()}`, "inbound_claim"]);
    expect(row.patch).toEqual({ network: TEMPO, asset: ASSET, payTo: PAY_TO, tx: HASH.toLowerCase(), reason: "verification_failed", rail: "mpp" });
    expect(await store.recordInboundClaim(claim)).toBe("duplicate");
    expect(await store.recordInboundClaim({ ...claim, tx: HASH.toLowerCase(), reason: "offer_expired" })).toBe("duplicate");
    expect(journal.records.filter((r) => r.event === "inbound_claim")).toHaveLength(1);
    expect(store.inboundClaims).toHaveLength(1);
    expect(store.inboundClaims[0]).toMatchObject({ key: `${TEMPO}|${HASH.toLowerCase()}`, paymentId: `claim:${TEMPO}|${HASH.toLowerCase()}`, reason: "verification_failed" });
    // 購入の一覧・状態には現れない。
    expect(store.byPaymentId(`claim:${TEMPO}|${HASH.toLowerCase()}`)).toBeUndefined();
  });

  test("購入が journal にあればその paymentId で書き、状態は変えない。知らない paymentId は `claim:` に落ちる", async () => {
    const { store, journal } = await load();
    await store.append("pay-1", "created", created);
    expect(await store.recordInboundClaim({ ...claim, quoteId: "0xq-1", paymentId: "pay-1" })).toBe("recorded");
    expect(journal.records.at(-1)).toMatchObject({ paymentId: "pay-1", event: "inbound_claim", patch: { quoteId: "0xq-1" } });
    expect(store.byPaymentId("pay-1")?.status).toBe("created");
    expect(await store.recordInboundClaim({ ...claim, tx: hashOf(2), paymentId: "pay-unknown" })).toBe("recorded");
    expect(journal.records.at(-1)!.paymentId).toBe(`claim:${TEMPO}|${hashOf(2)}`);
  });

  test("settle 済みとして記録のある支払いは書かない。形の違う申告も書かない", async () => {
    const { store, journal } = await load();
    await store.append("pay-1", "created", created);
    await store.append("pay-1", "source_pending", {});
    await store.append("pay-1", "source_settled", { txRef: HASH, rv: 1 });
    expect(await store.recordInboundClaim(claim)).toBe("duplicate");
    expect(await store.recordInboundClaim({ ...claim, tx: "0x12" })).toBe("invalid");
    expect(await store.recordInboundClaim({ ...claim, reason: "free text" })).toBe("invalid");
    expect(journal.records.filter((r) => r.event === "inbound_claim")).toHaveLength(0);
  });

  /** journal の行の時刻を書き換える（古い行を作る）。journal を閉じてから。 */
  async function shiftTimes(deltaMs: number): Promise<void> {
    const file = path.join(dir, "journal.ndjson");
    const lines = (await readFile(file, "utf8")).split("\n").filter((line) => line !== "");
    const shifted = lines.map((line) => {
      const row = JSON.parse(line) as { at: string };
      return JSON.stringify({ ...row, at: new Date(Date.parse(row.at) + deltaMs).toISOString() });
    });
    await writeFile(file, `${shifted.join("\n")}\n`);
  }

  test("量の上限（1 分）: 11 行目は書かない。再起動しても数は戻らない。行が 1 分より古くなれば書ける", async () => {
    let { store, journal } = await load();
    for (let i = 0; i < INBOUND_CLAIM_PER_MINUTE; i += 1) expect(await store.recordInboundClaim({ ...claim, tx: hashOf(i + 1) })).toBe("recorded");
    expect(await store.recordInboundClaim({ ...claim, tx: hashOf(100) })).toBe("limited");
    ({ store, journal } = await reload());
    expect(store.inboundClaims).toHaveLength(INBOUND_CLAIM_PER_MINUTE);
    expect(await store.recordInboundClaim({ ...claim, tx: hashOf(100) })).toBe("limited");
    // 重複は上限より先に答える（同じ取引は、上限の内でも外でも書かない）。
    expect(await store.recordInboundClaim({ ...claim, tx: hashOf(1) })).toBe("duplicate");
    expect(journal.records.filter((r) => r.event === "inbound_claim")).toHaveLength(INBOUND_CLAIM_PER_MINUTE);
    for (const open of opened.splice(0)) await open.close();
    await shiftTimes(-61_000);
    ({ store, journal } = await load());
    expect(await store.recordInboundClaim({ ...claim, tx: hashOf(100) })).toBe("recorded");
  });

  test("窓は store の中の時計で数える: 呼び出し側は時刻を渡せない（ずれた時計で上限を外せない）", async () => {
    const { store } = await load();
    expect(store.recordInboundClaim.length).toBe(1);
    for (let i = 0; i < INBOUND_CLAIM_PER_MINUTE; i += 1) await store.recordInboundClaim({ ...claim, tx: hashOf(i + 1) });
    const sneaky = store.recordInboundClaim as unknown as (input: unknown, nowMs: number) => Promise<string>;
    for (const clock of [Date.now() + 10 * 86_400_000, Number.NaN, Number.POSITIVE_INFINITY]) expect(await sneaky.call(store, { ...claim, tx: hashOf(200) }, clock)).toBe("limited");
  });

  test("量の上限（24 時間）: 1,000 行の次は、1 分の窓が空いていても書かない。24 時間より古くなれば書ける", async () => {
    const file = path.join(dir, "journal.ndjson");
    // 2 分前の行を 1,000 行（1 分の窓の外、24 時間の窓の中）。
    const at = new Date(Date.now() - 120_000).toISOString();
    const lines = Array.from({ length: INBOUND_CLAIM_PER_DAY }, (_v, i) =>
      JSON.stringify({ seq: i + 1, at, paymentId: `claim:${TEMPO}|${hashOf(i + 1)}`, event: "inbound_claim", patch: { network: TEMPO, asset: ASSET, payTo: PAY_TO, tx: hashOf(i + 1), reason: "verification_failed", rail: "mpp" } }),
    );
    await writeFile(file, `${lines.join("\n")}\n`);
    let { store } = await load();
    expect(store.inboundClaims).toHaveLength(INBOUND_CLAIM_PER_DAY);
    expect(await store.recordInboundClaim({ ...claim, tx: hashOf(5_000) })).toBe("limited");
    for (const open of opened.splice(0)) await open.close();
    await shiftTimes(-86_400_000);
    ({ store } = await load());
    expect(await store.recordInboundClaim({ ...claim, tx: hashOf(5_000) })).toBe("recorded");
  });

  test("読めない申告の行は起動を止める", async () => {
    const { store, journal } = await load();
    await store.recordInboundClaim(claim);
    const line = (await readFile(path.join(dir, "journal.ndjson"), "utf8")).split("\n").filter((l) => l !== "").at(-1)!;
    await journal.close();
    opened.splice(0);
    const bad = JSON.parse(line) as { seq?: number; patch: Record<string, unknown> };
    await rm(path.join(dir, "journal.ndjson"));
    const fresh = await openJournal({ journalPath: path.join(dir, "journal.ndjson") });
    opened.push(fresh);
    await fresh.append({ paymentId: "claim:x", event: "inbound_claim", patch: { ...bad.patch, tx: "0x12" } });
    await expect(IntentStore.load(fresh)).rejects.toThrow("journal: malformed inbound_claim row");
  });
});

describe("core の入口", () => {
  const ROUTE = "md-static";
  const DST_NETWORK = "eip155:84532";
  const DST_ASSET = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
  const OFFER: DestinationOffer = { scheme: "exact", network: DST_NETWORK, asset: DST_ASSET, amount: "900", payTo: "0x0000000000000000000000000000000000000a11" };
  const CONFIG: RouterConfig = {
    approvalTtlMs: 60_000,
    routes: {
      [ROUTE]: {
        routeId: ROUTE,
        canonicalPath: `/v1/routes/${ROUTE}/resource`,
        source: { amount: "1500", asset: ASSET, decimals: 6, network: TEMPO },
        destination: { scheme: "exact", network: DST_NETWORK, asset: DST_ASSET, payTo: OFFER.payTo },
      },
    },
    budget: {
      maxPurchases: 50,
      buckets: [
        { network: TEMPO, asset: ASSET, maxTotal: "1000000", maxPerPurchase: "5000" },
        { network: DST_NETWORK, asset: DST_ASSET, maxTotal: "1000000", maxPerPurchase: "5000" },
      ],
    },
  };
  const runtimeRoot = path.resolve(import.meta.dirname, "../../runtime");

  class Inbound implements InboundRail {
    valid = true;
    settled: SettleResult = { outcome: "settled", txRef: HASH };
    #issued = 0;
    async createOffer(request: CreateOfferRequest): Promise<InboundOffer> {
      this.#issued += 1;
      return { scheme: "tempo/charge", network: request.network, asset: request.asset, amount: request.amount, payTo: PAY_TO, maxTimeoutSeconds: 120, extra: { challengeNonce: `0xnonce${this.#issued}`, expiresAt: Math.floor(request.nowMs / 1000) + 60, routeBinding: request.routeBinding, fundsMoveOnCredential: true } };
    }
    preflight(offer: InboundOffer, credential: PaymentCredential): PreflightResult {
      if (credential.payload.challengeNonce !== offer.extra.challengeNonce) return { ok: false, reason: "nonce_mismatch" };
      if (stableJson(credential.accepted) !== stableJson(offer)) return { ok: false, reason: "offer_mismatch" };
      return { ok: true };
    }
    async verify(): Promise<{ isValid: boolean }> {
      return { isValid: this.valid };
    }
    async settle(): Promise<SettleResult> {
      return this.settled;
    }
  }
  class Outbound implements OutboundRail {
    async readChallenge(): Promise<readonly DestinationOffer[]> {
      return [OFFER];
    }
    async pay(): Promise<PayResult> {
      return { outcome: "paid", body: { ok: true }, contentType: "application/json", txRef: "dst-tx-1" };
    }
  }

  let workDir: string;
  let journalPath: string;
  let inbound: Inbound;
  let ids = 0;
  let notes: string[];
  const opened: RouterCore[] = [];
  type OkQuote = Extract<QuoteOutcome, { ok: true }>;

  beforeEach(async () => {
    await mkdir(runtimeRoot, { recursive: true });
    workDir = await mkdtemp(path.join(runtimeRoot, "refund-claim-core-"));
    journalPath = path.join(workDir, "journal.ndjson");
    inbound = new Inbound();
    ids = 0;
    notes = [];
  });
  afterEach(async () => {
    for (const core of opened.splice(0)) await core.close();
    await rm(workDir, { recursive: true, force: true });
  });

  async function boot(claimRefOf: Parameters<typeof createRouterCore>[0]["claimRefOf"] | "none" = mppClaimRefOf): Promise<RouterCore> {
    const core = await createRouterCore({ journalPath, config: CONFIG, inbound, outbound: new Outbound(), nextPaymentId: () => `pay-${(ids += 1)}`, note: (message) => notes.push(message), ...(claimRefOf === "none" ? {} : { claimRefOf }) });
    opened.push(core);
    return core;
  }
  async function quoteOk(core: RouterCore, requestId: string): Promise<OkQuote> {
    const outcome = await core.quote({ principalId: "alice", requestId, routeId: ROUTE, source: "alice" });
    expect(outcome.ok).toBe(true);
    return outcome as OkQuote;
  }
  function args(quote: OkQuote, requestId: string, payload: unknown, principalId = "alice") {
    return { principalId, requestId, quoteId: quote.quoteId, approval: quote.quoteId, credential: { x402Version: 2, accepted: quote.source.offer, payload: { challengeNonce: quote.source.offer.extra.challengeNonce, credential: wireOf(payload) } }, source: principalId };
  }
  async function claims(): Promise<{ paymentId: string; event: string; patch: Record<string, unknown> }[]> {
    const text = await readFile(journalPath, "utf8").catch(() => "");
    return text.split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { paymentId: string; event: string; patch: Record<string, unknown> }).filter((row) => row.event === "inbound_claim");
  }

  test("断った MPP の credential（買い手は送出済み）は 1 行。結果・状態は、記録の無い場合と同じ", async () => {
    inbound.valid = false;
    const plain = await boot("none");
    const q0 = await quoteOk(plain, "req-0");
    const baseline = await plain.purchase(args(q0, "req-0", { type: "hash", hash: hashOf(9) }));
    expect(await claims()).toEqual([]);
    await plain.close();
    opened.splice(0);

    const core = await boot();
    const quote = await quoteOk(core, "req-1");
    const outcome = await core.purchase(args(quote, "req-1", { type: "hash", hash: HASH }));
    expect({ ...outcome, paymentId: undefined }).toEqual({ ...baseline, paymentId: undefined });
    const rows = await claims();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({ ...rows[0], paymentId: quote.paymentId, patch: { network: TEMPO, asset: ASSET, payTo: PAY_TO, tx: HASH.toLowerCase(), quoteId: quote.quoteId, reason: outcome.code ?? outcome.terminalReason ?? outcome.status, rail: "mpp" } });
    // 同じ取引をもう一度出しても行は増えない（別の quote でも）。
    const again = await quoteOk(core, "req-2");
    await core.purchase(args(again, "req-2", { type: "hash", hash: HASH }));
    expect(await claims()).toHaveLength(1);
  });

  test("知らない quote・他人の quote への credential は `claim:<鍵>` で書く（購入に結び付けない）", async () => {
    const core = await boot();
    const quote = await quoteOk(core, "req-1");
    const unknown = await core.purchase({ ...args(quote, "req-x", { type: "hash", hash: hashOf(1) }), quoteId: "0xunknown" });
    expect(unknown.status).toBe("rejected");
    await core.purchase(args(quote, "req-y", { type: "hash", hash: hashOf(2) }, "mallory"));
    const rows = await claims();
    expect(rows.map((row) => row.paymentId)).toEqual([`claim:${TEMPO}|${hashOf(1)}`, `claim:${TEMPO}|${hashOf(2)}`]);
    expect(rows.every((row) => row.patch["quoteId"] === undefined)).toBe(true);
  });

  test("成立した購入（その取引が settle 済み）では行が増えない。transaction 型・x402 の credential でも増えない", async () => {
    const core = await boot();
    const quote = await quoteOk(core, "req-1");
    const outcome = await core.purchase(args(quote, "req-1", { type: "hash", hash: HASH }));
    expect(outcome.status).toBe("delivered");
    inbound.valid = false;
    const second = await quoteOk(core, "req-2");
    await core.purchase(args(second, "req-2", { type: "transaction", signature: "0x02" }));
    const third = await quoteOk(core, "req-3");
    await core.purchase({ ...args(third, "req-3", {}), credential: { x402Version: 2, accepted: third.source.offer, payload: { challengeNonce: third.source.offer.extra.challengeNonce, authorization: {}, signature: "0x" } } });
    expect(await claims()).toEqual([]);
  });

  test("封筒の network と取引の形が合わない申告・読み取りが投げる場合は書かず、結果も変えない", async () => {
    inbound.valid = false;
    const core = await boot();
    const quote = await quoteOk(core, "req-1");
    // Tempo の offer に Solana の署名の形。
    const mismatched = await core.purchase(args(quote, "req-1", { type: "signature", signature: SIGNATURE }));
    expect(mismatched.status).not.toBe("delivered");
    await core.close();
    opened.splice(0);
    const throwing = await boot(() => {
      throw new Error("reader");
    });
    const q2 = await quoteOk(throwing, "req-2");
    const outcome = await throwing.purchase(args(q2, "req-2", { type: "hash", hash: HASH }));
    expect(outcome.status).toBe(mismatched.status);
    expect(await claims()).toEqual([]);
  });

  test("量の上限を超えた申告は書かず、運用者向けの記録に固定文を 1 行。買い手への結果は同じ", async () => {
    inbound.valid = false;
    const core = await boot();
    const outcomes: string[] = [];
    for (let i = 0; i <= INBOUND_CLAIM_PER_MINUTE; i += 1) {
      const quote = await quoteOk(core, `req-${i}`);
      const outcome = await core.purchase(args(quote, `req-${i}`, { type: "hash", hash: hashOf(i + 1) }));
      outcomes.push(`${outcome.status}:${outcome.code ?? ""}`);
    }
    expect(new Set(outcomes).size).toBe(1);
    expect(await claims()).toHaveLength(INBOUND_CLAIM_PER_MINUTE);
    expect(notes.filter((note) => note === "refund: an inbound claim was not recorded (rate limit reached)")).toHaveLength(1);
    // 値は記録に出ない。
    expect(notes.join("\n")).not.toContain(hashOf(INBOUND_CLAIM_PER_MINUTE + 1).slice(2));
  });
});
