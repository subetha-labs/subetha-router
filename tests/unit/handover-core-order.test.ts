/**
 * credential handover の core: 注文の作成と検索（設計 `docs/credential-handover-design.md` §4・§4.1・§4.2・§4.3、要件 FR-H1b・FR-H2・FR-H5・FR-H18・FR-H19。タスク T-6a）。
 *
 * 偽の rail と偽の時計で、**何が記録され、何に接続したか**を数える。store・journal・控え・予算・保管・門は本物（一時ディレクトリ）。
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { handoverAuthoritativeTermsOf } from "../../src/config.js";
import { HandoverNotImplementedError, handoverLedgerKeyOf, handoverOrderDigestOf, handoverRequestIdOf, type HandoverOpenResult, type HandoverOrderCreated } from "../../src/core/handover.js";
import { fingerprintOf } from "../../src/core/intent.js";
import { MAX_QUOTE_LIFETIME_MS } from "../../src/core/quote-ledger.js";
import { handoverBindingOf, handoverFieldsOf } from "../../src/core/store.js";
import { InboundOfferError } from "../../src/ports/inbound.js";

import {
  BASE_URL,
  DST_NETWORK,
  DST_USDC,
  EXACT_ORDER_SECONDS,
  FakeClock,
  HANDOVER_PAY_TO,
  ORDER_A,
  ORDER_B,
  SRC_NETWORK,
  T0,
  UPSTREAM_OFFER,
  URL_A,
  URL_B,
  USDC,
  USDC_PROFILE,
  USDC_PROFILE_ID,
  X402_MAX_TIMEOUT_SECONDS,
  ZUSDC,
  ZUSDC_PROFILE,
  ZUSDC_PROFILE_ID,
  everythingWritten,
  heldLeases,
  makeWorkDir,
  openHarness,
  promoteOrder,
  removeWorkDir,
  unpaidOrderOf,
  type Harness,
  type HarnessOptions,
} from "./handover-core-helpers.js";

const ALICE = "alice";
const BOB = "bob";
const HOST_A = "provider.test";
const DIGEST_A = handoverOrderDigestOf(ALICE, ORDER_A)!;
/** 既定の設定: `acceptSeconds` 120、`issueGraceMs` 30 秒。 */
const ACCEPT_BY = T0 + 120_000;
const ISSUE_BY = ACCEPT_BY + 30_000;

let workDir: string;
const opened: Harness[] = [];

beforeEach(async () => {
  workDir = await makeWorkDir("handover-core-order-");
});
afterEach(async () => {
  while (opened.length > 0) await opened.pop()!.close();
  await removeWorkDir(workDir);
});

async function start(options: HarnessOptions = {}): Promise<Harness> {
  const harness = await openHarness(workDir, options);
  opened.push(harness);
  return harness;
}

/** 閉じて、同じディレクトリで開き直す（再起動）。 */
async function restart(harness: Harness, options: HarnessOptions = {}): Promise<Harness> {
  await harness.close();
  return start({ clock: harness.clock, ...options });
}

function expectCreated(result: HandoverOpenResult): HandoverOrderCreated {
  expect(result.kind).toBe("created");
  return result as HandoverOrderCreated;
}

/** 何も作られていない: 控えに行が無く、journal も空。 */
function expectNothingRecorded(harness: Harness): void {
  expect(harness.ledger.outstanding()).toBe(0);
  expect(harness.journal.records.length).toBe(0);
}

function upstreamCalls(harness: Harness): number {
  return harness.outbound.discoverCalls.length;
}

function offerCalls(harness: Harness): number {
  return harness.x402.offerRequests.length + harness.exact.offerRequests.length;
}

describe("orderDigest", () => {
  test("小文字 hex 64 字の値だけを受け、principal ごとに違う digest になる", () => {
    expect(DIGEST_A).toMatch(/^[0-9a-f]{64}$/);
    expect(handoverOrderDigestOf(ALICE, ORDER_A)).toBe(DIGEST_A);
    expect(handoverOrderDigestOf(BOB, ORDER_A)).not.toBe(DIGEST_A);
    expect(handoverOrderDigestOf(ALICE, ORDER_B)).not.toBe(DIGEST_A);
    for (const bad of [ORDER_A.toUpperCase(), ORDER_A.slice(1), `${ORDER_A}0`, "", 1, undefined, null, `${ORDER_A.slice(0, 63)}g`]) {
      expect(handoverOrderDigestOf(ALICE, bad)).toBeUndefined();
    }
  });

  test("principal に区切りの文字が入っていても、別の組が同じ digest にならない（長さを前に置く）", () => {
    const seen = new Set<string>();
    for (const principal of ["a", "a\u0000", "\u0000a", "a\u00001", "1\u0000a", "", "\u0000"]) {
      seen.add(handoverOrderDigestOf(principal, ORDER_A)!);
    }
    expect(seen.size).toBe(7);
  });
});

describe("注文の作成（支払いの無い最初の GET）", () => {
  test("USDC: 402 の材料を返し、控えに 1 行。journal には書かない", async () => {
    const h = await start();
    const created = expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));

    // 応答: 受信の offer の全体、額、3 つの絶対の期限、開示。
    expect(created.pay).toBe("usdc");
    expect(created.profileId).toBe(USDC_PROFILE_ID);
    expect(created.resourceUrl).toBe(`${BASE_URL}/x402/v1/handover/usdc`);
    expect(created.upstream).toEqual({ url: URL_A, method: "GET" });
    // 手数料 = max(1000, 1000 + ceil(10000 × 100 / 10000)) = 1100。
    expect(created.pricing).toEqual({ upstreamAmount: "10000", converted: "10000", fee: "1100", total: "11100" });
    expect(created.deadlines).toEqual({ acceptBy: ACCEPT_BY, offerExpiresAt: ACCEPT_BY + X402_MAX_TIMEOUT_SECONDS * 1000, issueBy: ISSUE_BY });
    expect(created.offer.amount).toBe("11100");
    expect(created.offer.asset).toBe(USDC);
    expect(created.offer.network).toBe(SRC_NETWORK);
    expect(created.offer.payTo).toBe(HANDOVER_PAY_TO);
    expect(created.offer.extra["entry"]).toBe("handover");
    expect(created.disclosures.map((entry) => entry.id)).toContain("usdc_not_bound_to_order");
    expect(created.disclosures.map((entry) => entry.id)).toContain("no_refund");

    // 上流へは未払いの読み取り 1 回。受信 rail へは offer の発行 1 回（印・絶対の期限・内部の requestId・束縛）。
    expect(h.outbound.discoverCalls).toEqual([{ profileId: USDC_PROFILE_ID, target: { url: URL_A, method: "GET" } }]);
    expect(h.x402.offerRequests.length).toBe(1);
    expect(h.exact.offerRequests.length).toBe(0);
    const request = h.x402.offerRequests[0]!;
    const quote = unpaidOrderOf(h, ALICE, ORDER_A)!;
    const recorded = handoverFieldsOf(quote.record).handover!;
    expect(recorded.gen).toMatch(/^[0-9a-f]{32}$/);
    expect(request).toEqual({
      routeId: USDC_PROFILE_ID,
      amount: "11100",
      asset: USDC,
      network: SRC_NETWORK,
      routeBinding: handoverBindingOf(USDC_PROFILE_ID, URL_A, DIGEST_A, recorded.gen),
      nowMs: T0,
      requester: { principalId: ALICE, requestId: handoverRequestIdOf(DIGEST_A, recorded.gen) },
      entry: "handover",
      expiresAtSeconds: ACCEPT_BY / 1000 + X402_MAX_TIMEOUT_SECONDS,
    });

    // 控えの行: 昇格のときの `created` 行そのもの。store の専用の復元が読める。
    expect(quote.paymentId).toBe(created.paymentId);
    expect(quote.quoteId).toBe(created.offer.extra.challengeNonce);
    expect(quote.principalId).toBe(ALICE);
    expect(quote.requestId).toBe(handoverLedgerKeyOf(DIGEST_A));
    expect(quote.deadlineMs).toBe(ISSUE_BY);
    expect(recorded).toEqual({
      orderDigest: DIGEST_A,
      pay: "usdc",
      profileId: USDC_PROFILE_ID,
      url: URL_A,
      method: "GET",
      gen: recorded.gen,
      upstreamOffer: UPSTREAM_OFFER,
      pricing: { upstreamAmount: "10000", converted: "10000", fee: "1100", total: "11100" },
      acceptBy: ACCEPT_BY,
      issueBy: ISSUE_BY,
      termsFingerprint: fingerprintOf(handoverAuthoritativeTermsOf(USDC_PROFILE, h.config)),
    });
    expect(quote.record["requestId"]).toBe(handoverRequestIdOf(DIGEST_A, recorded.gen));
    expect(quote.record["routeId"]).toBe(USDC_PROFILE_ID);
    expect(quote.record["approvalDeadlineMs"]).toBe(ACCEPT_BY);
    expect(quote.record["quoteFingerprint"]).toBe(fingerprintOf(UPSTREAM_OFFER));
    expect(quote.record["source"]).toEqual({ amount: "11100", asset: USDC, network: SRC_NETWORK, offer: created.offer });
    expect(quote.record["destination"]).toEqual({ quoted: "10000", asset: DST_USDC, network: DST_NETWORK, selectedOffer: UPSTREAM_OFFER });
    // この口の行は動的・秘匿の欄を持たない。
    for (const key of ["dynamic", "upstream", "private"]) expect(Object.hasOwn(quote.record, key)).toBe(false);

    // 未払いの注文は journal に書かない。予算も保管も動かない。
    expect(h.journal.records.length).toBe(0);
    expect(h.budget.purchases).toBe(0);
    expect(h.vault.snapshot().count).toBe(0);
    expect(h.store.handoverByOrderDigest(DIGEST_A)).toEqual({ kind: "none" });
    expect(heldLeases(h, HOST_A)).toEqual({ activeGlobal: 0, pendingQuotes: 0, host: 0 });
  });

  test("zUSDC: 受取先と期限は受信 rail（facilitator の注文）が決め、送信元の tag を渡す", async () => {
    const h = await start();
    const sourceTag = "0123456789abcdef";
    const created = expectCreated(await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A, sourceTag }));

    expect(created.pay).toBe("zusdc");
    expect(created.profileId).toBe(ZUSDC_PROFILE_ID);
    expect(created.resourceUrl).toBe(`${BASE_URL}/x402/v1/handover/zusdc`);
    expect(created.offer.asset).toBe(ZUSDC);
    expect(created.offer.payTo).not.toBe(HANDOVER_PAY_TO);
    expect(created.offer.extra["entry"]).toBe("handover");
    expect(created.deadlines).toEqual({ acceptBy: ACCEPT_BY, offerExpiresAt: T0 + EXACT_ORDER_SECONDS * 1000, issueBy: ISSUE_BY });
    expect(created.disclosures.map((entry) => entry.id)).not.toContain("usdc_not_bound_to_order");

    expect(h.x402.offerRequests.length).toBe(0);
    expect(h.exact.offerRequests.length).toBe(1);
    const request = h.exact.offerRequests[0]!;
    const quote = unpaidOrderOf(h, ALICE, ORDER_A)!;
    const recorded = handoverFieldsOf(quote.record).handover!;
    expect(request.entry).toBe("handover");
    // zUSDC の期限は facilitator の注文のもの（core は絶対の期限を渡さない）。
    expect(Object.hasOwn(request, "expiresAtSeconds")).toBe(false);
    expect(request.requester).toEqual({ principalId: ALICE, requestId: handoverRequestIdOf(DIGEST_A, recorded.gen), sourceTag });
    expect(request.routeBinding).toBe(handoverBindingOf(ZUSDC_PROFILE_ID, URL_A, DIGEST_A, recorded.gen));
    expect(recorded.pay).toBe("zusdc");
    expect(recorded.termsFingerprint).toBe(fingerprintOf(handoverAuthoritativeTermsOf(ZUSDC_PROFILE, h.config)));
    // rail が言う「払われたかもしれない」上限を行に写す。
    expect((quote.record["source"] as Record<string, unknown>)["settleWindow"]).toBe(T0 / 1000 + EXACT_ORDER_SECONDS);
    expect(h.journal.records.length).toBe(0);
  });

  test("形の違う送信元の tag は受信 rail に渡さない", async () => {
    const h = await start();
    expectCreated(await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A, sourceTag: "not-a-tag" }));
    expect(Object.hasOwn(h.exact.offerRequests[0]!.requester!, "sourceTag")).toBe(false);
  });

  test("注文の値は、応答・控え・journal・保管・診断のどこにも現れない（canary）", async () => {
    const h = await start();
    const usdc = await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A });
    const zusdc = await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_B, url: URL_B });
    expectCreated(usdc);
    expectCreated(zusdc);
    // 既にある注文・食い違う注文・昇格した注文の応答も含める。
    const again = await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A });
    const mismatch = await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A });
    await promoteOrder(h, ALICE, ORDER_A);
    const promoted = await h.core.retrieve({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A });
    const written = everythingWritten(h);
    const answered = JSON.stringify([usdc, zusdc, again, mismatch, promoted]);
    const toRails = JSON.stringify([h.x402.offerRequests, h.exact.offerRequests, h.outbound.discoverCalls]);
    for (const order of [ORDER_A, ORDER_B]) {
      expect(written).not.toContain(order);
      expect(answered).not.toContain(order);
      expect(toRails).not.toContain(order);
    }
    // digest は記録にある（注文を引く鍵）。
    expect(written).toContain(DIGEST_A);
    // 行が書かれていること（空のディレクトリを見て通っていないこと）。
    expect(written).toContain(URL_A);
  });

  test("形の違う注文の値は何も作らずに断る", async () => {
    const h = await start();
    for (const order of [ORDER_A.toUpperCase(), ORDER_A.slice(2), `${ORDER_A}00`, ""]) {
      expect(await h.core.open({ principalId: ALICE, pay: "usdc", order, url: URL_A })).toEqual({ kind: "invalid_order" });
      expect(await h.core.retrieve({ principalId: ALICE, pay: "usdc", order, url: URL_A })).toEqual({ kind: "invalid_order" });
    }
    expect(upstreamCalls(h)).toBe(0);
    expect(offerCalls(h)).toBe(0);
    expectNothingRecorded(h);
  });

  test("プロファイルの無い pay・検査を通らない上流の URL は I/O の前に断る", async () => {
    const h = await start({ profiles: [USDC_PROFILE] });
    expect(await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "unknown_pay" });
    expect(await h.core.open({ principalId: ALICE, pay: "eth", order: ORDER_A, url: URL_A })).toEqual({ kind: "unknown_pay" });
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: "http://provider.test/v1" })).toEqual({ kind: "invalid_upstream_url", reason: "scheme" });
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: "https://127.0.0.1/v1" })).toEqual({ kind: "invalid_upstream_url", reason: "ip_literal" });
    expect(upstreamCalls(h)).toBe(0);
    expect(offerCalls(h)).toBe(0);
    expectNothingRecorded(h);
  });
});

describe("直列化と値の寿命（設計 §4・§4.1）", () => {
  test("同じ値への同時の最初の GET は注文を 1 つだけ作り、もう一方は order_open", async () => {
    // 上流の読み取りを止めて、2 つの要求を確実に重ねる。
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = 0;
    const h = await start({
      hooksForTest: {
        stop: async (point) => {
          if (point !== "order_before_discover") return;
          entered += 1;
          await held;
        },
      },
    });
    const first = h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A });
    const second = h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A });
    // 両方が走り出すのに十分な回数だけ待つ。
    for (let i = 0; i < 50; i += 1) await new Promise((resolve) => setImmediate(resolve));
    release();
    const results = await Promise.all([first, second]);

    expect(results.map((result) => result.kind).sort()).toEqual(["created", "order_open"]);
    expect(results[0]!.kind).toBe("created");
    // 上流の読み取りも、受信の offer の発行も 1 回だけ。
    expect(entered).toBe(1);
    expect(upstreamCalls(h)).toBe(1);
    expect(h.x402.offerRequests.length).toBe(1);
    expect(h.ledger.outstanding()).toBe(1);
    expect(heldLeases(h, HOST_A)).toEqual({ activeGlobal: 0, pendingQuotes: 0, host: 0 });
  });

  test("違う値・違う principal の同時の GET は互いを待たず、それぞれ注文を作る", async () => {
    const h = await start();
    const results = await Promise.all([
      h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }),
      h.core.open({ principalId: BOB, pay: "usdc", order: ORDER_A, url: URL_A }),
    ]);
    expect(results.map((result) => result.kind)).toEqual(["created", "created"]);
    expect(h.ledger.outstanding()).toBe(2);
    expect(unpaidOrderOf(h, ALICE, ORDER_A)!.paymentId).not.toBe(unpaidOrderOf(h, BOB, ORDER_A)!.paymentId);
  });

  test("未払いの注文のある値への再 GET は order_open（offer を再び見せず、上流も読まない）", async () => {
    const h = await start();
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    h.clock.advance(1_000);
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_open" });
    expect(await h.core.retrieve({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_open" });
    expect(upstreamCalls(h)).toBe(1);
    expect(offerCalls(h)).toBe(1);
    expect(h.ledger.outstanding()).toBe(1);
  });

  test("値は同じで pay か上流の URL が違えば order_mismatch。何も作らない", async () => {
    const h = await start();
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    const before = unpaidOrderOf(h, ALICE, ORDER_A)!;
    expect(await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_mismatch" });
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_B })).toEqual({ kind: "order_mismatch" });
    expect(await h.core.retrieve({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_mismatch" });
    expect(upstreamCalls(h)).toBe(1);
    expect(offerCalls(h)).toBe(1);
    expect(h.ledger.outstanding()).toBe(1);
    expect(unpaidOrderOf(h, ALICE, ORDER_A)).toEqual(before);
    expect(h.journal.records.length).toBe(0);

    // 昇格した後も同じ。
    await promoteOrder(h, ALICE, ORDER_A);
    expect(await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_mismatch" });
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_B })).toEqual({ kind: "order_mismatch" });
    expect(offerCalls(h)).toBe(1);
  });

  test("注文の無い値の retrieve は not_found（注文を作らない）", async () => {
    const h = await start();
    expect(await h.core.retrieve({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "not_found" });
    // principal が違えば digest が違うので「存在しない」。
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    expect(await h.core.retrieve({ principalId: BOB, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "not_found" });
    expect(upstreamCalls(h)).toBe(1);
  });

  test.each([
    ["usdc", USDC_PROFILE_ID],
    ["zusdc", ZUSDC_PROFILE_ID],
  ] as const)("未払いのまま期限が切れた値（%s）は新しい注文になる: 新しい gen・新しい requestId・新しい期限", async (pay, profileId) => {
    const h = await start();
    const first = expectCreated(await h.core.open({ principalId: ALICE, pay, order: ORDER_A, url: URL_A }));
    const firstGen = handoverFieldsOf(unpaidOrderOf(h, ALICE, ORDER_A)!.record).handover!.gen;

    // `issueBy` の直前までは同じ注文。
    h.clock.advance(ISSUE_BY - T0 - 1);
    expect(await h.core.open({ principalId: ALICE, pay, order: ORDER_A, url: URL_A })).toEqual({ kind: "order_open" });
    // 期限を過ぎると控えから消え、同じ値で新しい注文を作れる。
    h.clock.advance(1);
    expect(unpaidOrderOf(h, ALICE, ORDER_A)).toBeUndefined();
    expect(await h.core.retrieve({ principalId: ALICE, pay, order: ORDER_A, url: URL_A })).toEqual({ kind: "not_found" });
    const second = expectCreated(await h.core.open({ principalId: ALICE, pay, order: ORDER_A, url: URL_A }));
    const secondGen = handoverFieldsOf(unpaidOrderOf(h, ALICE, ORDER_A)!.record).handover!.gen;

    expect(secondGen).not.toBe(firstGen);
    expect(second.paymentId).not.toBe(first.paymentId);
    expect(second.offer.extra.challengeNonce).not.toBe(first.offer.extra.challengeNonce);
    expect(second.offer.extra.routeBinding).toBe(handoverBindingOf(profileId, URL_A, DIGEST_A, secondGen));
    expect(second.offer.extra.routeBinding).not.toBe(first.offer.extra.routeBinding);
    expect(second.deadlines.acceptBy).toBe(ISSUE_BY + 120_000);
    expect(second.deadlines.issueBy).toBe(ISSUE_BY + 150_000);
    // 受信 rail から見て新しい組（同じ requester の digest を送ると、本物も偽物も `order_exists` で断る）。
    const rail = pay === "usdc" ? h.x402 : h.exact;
    expect(rail.offerRequests.map((request) => request.requester!.requestId)).toEqual([handoverRequestIdOf(DIGEST_A, firstGen), handoverRequestIdOf(DIGEST_A, secondGen)]);
    expect(upstreamCalls(h)).toBe(2);
    expect(h.ledger.outstanding()).toBe(1);
  });

  test("期限の切れた未払いの値は、pay・上流を変えた新しい注文にも使える", async () => {
    const h = await start();
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    h.clock.advance(ISSUE_BY - T0);
    const second = expectCreated(await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_B }));
    expect(second.pay).toBe("zusdc");
    expect(second.upstream.url).toBe(URL_B);
  });

  test("未払いの注文は再起動をまたいで残る（期限までは order_open、新しい offer を作らない）", async () => {
    const first = await start();
    expectCreated(await first.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    const before = unpaidOrderOf(first, ALICE, ORDER_A)!;
    const h = await restart(first);
    expect(unpaidOrderOf(h, ALICE, ORDER_A)).toEqual(before);
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_open" });
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_B })).toEqual({ kind: "order_mismatch" });
    expect(upstreamCalls(h)).toBe(0);
    expect(offerCalls(h)).toBe(0);
  });

  test("昇格した注文の値は永久にその注文のもの: 期限の後も、再起動の後も、新しい注文を作らない", async () => {
    const first = await start();
    const created = expectCreated(await first.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    const paymentId = await promoteOrder(first, ALICE, ORDER_A);
    expect(paymentId).toBe(created.paymentId);
    expect(first.store.handoverByOrderDigest(DIGEST_A)).toEqual({ kind: "found", paymentId });
    expect(first.store.byPaymentId(paymentId)!.handover!.orderDigest).toBe(DIGEST_A);

    // 結び付きの無い昇格（昇格の直後に止まった）は開いた注文（設計 §5.5）。offer は再び見せない。
    expect(await first.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_open" });

    // 全ての期限を過ぎても、同じ値で新しい注文はできない。
    first.clock.advance(MAX_QUOTE_LIFETIME_MS + 1);
    expect(await first.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_open" });
    expect(upstreamCalls(first)).toBe(1);
    expect(offerCalls(first)).toBe(1);

    const h = await restart(first);
    expect(h.store.handoverByOrderDigest(DIGEST_A)).toEqual({ kind: "found", paymentId });
    expect(unpaidOrderOf(h, ALICE, ORDER_A)).toBeUndefined();
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_open" });
    expect(await h.core.retrieve({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_open" });
    expect(upstreamCalls(h)).toBe(0);
    expect(offerCalls(h)).toBe(0);
    expect(h.ledger.outstanding()).toBe(0);
    expect(h.journal.records.filter((record) => record.event === "created").length).toBe(1);
  });

  test("昇格した注文の状態を返す（402 にしない）: 進行中・受信の終端・受信の成立の後", async () => {
    const h = await start();
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    const paymentId = await promoteOrder(h, ALICE, ORDER_A);
    const input = { principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A };
    const validBefore = ACCEPT_BY / 1000 + 30;

    await h.store.append(paymentId, "source_credential_bound", { digest: "1".repeat(64), payer: "0x00000000000000000000000000000000000000aa", validBefore });
    const bound = await h.core.open(input);
    expect(bound.kind).toBe("payment_unresolved");
    if (bound.kind !== "payment_unresolved") throw new Error("unreachable");
    expect(bound.view.paymentId).toBe(paymentId);
    expect(bound.view.status).toBe("awaiting_payment");
    expect(bound.view.legs).toEqual({ source: "unresolved", issuance: "none" });
    expect(bound.view.mayStillSettleUntil).toBe(validBefore);
    expect(bound.view.handover).toMatchObject({ pay: "usdc", profileId: USDC_PROFILE_ID, upstream: { url: URL_A, method: "GET" }, artifact: "none", issuanceReserved: false, deadlines: { acceptBy: ACCEPT_BY, issueBy: ISSUE_BY } });
    // 射影に offer・注文の digest は無い。
    expect(JSON.stringify(bound)).not.toContain(DIGEST_A);
    expect(JSON.stringify(bound)).not.toContain("challengeNonce");

    await h.store.append(paymentId, "source_pending", {});
    expect((await h.core.open(input)).kind).toBe("payment_unresolved");

    await h.store.append(paymentId, "source_settled", { txRef: "0xsettled", eventId: "0xevent" });
    const settled = await h.core.retrieve(input);
    expect(settled.kind).toBe("paid_no_credential");
    if (settled.kind !== "paid_no_credential") throw new Error("unreachable");
    expect(settled.view.status).toBe("paid");
    expect(settled.view.legs).toEqual({ source: "settled", issuance: "none" });
    expect(settled.view.source).toEqual({ network: SRC_NETWORK, txRef: "0xsettled", payer: "0x00000000000000000000000000000000000000aa" });

    await h.store.append(paymentId, "paid_undelivered", { outcome: "not_sent", reason: "offer_changed" });
    const undelivered = await h.core.open(input);
    expect(undelivered.kind).toBe("paid_no_credential");
    if (undelivered.kind !== "paid_no_credential") throw new Error("unreachable");
    expect(undelivered.view.status).toBe("paid_data_unavailable");
    expect(undelivered.view.terminalReason).toBe("offer_changed");

    // どの応答の間も、上流・受信 rail への新しい呼び出しは無い。
    expect(upstreamCalls(h)).toBe(1);
    expect(offerCalls(h)).toBe(1);
  });

  test("受信が settle の前に終わった注文は payment_not_completed、受信が不明の注文は payment_unresolved", async () => {
    const h = await start();
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    expectCreated(await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_B, url: URL_A }));
    const failed = await promoteOrder(h, ALICE, ORDER_A);
    const unknown = await promoteOrder(h, ALICE, ORDER_B);
    await h.store.append(failed, "source_failed", { outcome: "not_sent", reason: "offer_changed" });
    await h.store.append(unknown, "source_pending", {});
    await h.store.append(unknown, "unknown", { outcome: "none", reason: "source_settle_unknown" });

    const a = await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A });
    expect(a.kind).toBe("payment_not_completed");
    if (a.kind !== "payment_not_completed") throw new Error("unreachable");
    expect(a.reason).toBe("offer_changed");
    expect(a.view.legs).toEqual({ source: "not_settled", issuance: "none" });

    const b = await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_B, url: URL_A });
    expect(b.kind).toBe("payment_unresolved");
    if (b.kind !== "payment_unresolved") throw new Error("unreachable");
    expect(b.view.status).toBe("unknown");
    expect(b.view.legs).toEqual({ source: "unresolved", issuance: "none" });
  });

  test("journal に同じ digest の注文が 2 つあれば曖昧: どちらも引かず、新しい注文も作らない", async () => {
    const first = await start();
    expectCreated(await first.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    const quote = unpaidOrderOf(first, ALICE, ORDER_A)!;
    // store を通さずに 2 行を書く（store は 2 つ目を拒むので、壊れた journal を直接作る）。
    await first.journal.append({ paymentId: "ho-dup-1", event: "created", patch: quote.record });
    await first.journal.append({ paymentId: "ho-dup-2", event: "created", patch: { ...quote.record, quoteId: `0x${"9".repeat(64)}` } });
    const h = await restart(first);
    expect(h.store.handoverByOrderDigest(DIGEST_A)).toEqual({ kind: "ambiguous" });
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "not_found" });
    expect(await h.core.retrieve({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "not_found" });
    expect(upstreamCalls(h)).toBe(0);
    expect(offerCalls(h)).toBe(0);
    expect(h.notes.length).toBeGreaterThan(0);
  });
});

describe("門と上限（設計 §4.3、要件 FR-H18・FR-H19）: 外部接続の前", () => {
  test("送信元ごとの頻度を超えた要求は rate_limited。上流も受信 rail も呼ばない", async () => {
    const h = await start({ limits: { quotesPerMinutePerSource: 1 } });
    h.clock.advance(15_000);
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    const refused = await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_B, url: URL_B });
    // 次の 1 分の窓までの残り。
    expect(refused).toEqual({ kind: "rate_limited", reason: "rate_source", retryAfterMs: 45_000 });
    expect(upstreamCalls(h)).toBe(1);
    expect(offerCalls(h)).toBe(1);
    expect(h.ledger.outstanding()).toBe(1);
    // 送信元の tag が違えば別の枠。
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_B, url: URL_B, sourceTag: "00000000000000aa" }));
    expect(heldLeases(h, HOST_A)).toEqual({ activeGlobal: 0, pendingQuotes: 0, host: 0 });
  });

  test("全体の頻度を超えた要求は rate_limited（別の principal でも）", async () => {
    const h = await start({ limits: { quotesPerMinuteGlobal: 1 } });
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    const refused = await h.core.open({ principalId: BOB, pay: "usdc", order: ORDER_B, url: URL_B });
    expect(refused).toEqual({ kind: "rate_limited", reason: "rate_global", retryAfterMs: 60_000 });
    expect(upstreamCalls(h)).toBe(1);
    expect(offerCalls(h)).toBe(1);
  });

  test("宛先ホストの頻度を超えた要求は rate_limited。上流へ送らず、quote の枠も返す", async () => {
    const h = await start({ limits: { perHostPerMinute: 1 } });
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    const refused = await h.core.open({ principalId: BOB, pay: "usdc", order: ORDER_B, url: `https://${HOST_A}/another` });
    expect(refused).toMatchObject({ kind: "rate_limited", reason: "rate_host" });
    expect(upstreamCalls(h)).toBe(1);
    expect(offerCalls(h)).toBe(1);
    expect(h.ledger.outstanding()).toBe(1);
    expect(heldLeases(h, HOST_A)).toEqual({ activeGlobal: 0, pendingQuotes: 0, host: 0 });
  });

  test("同時数の上限: 上流の読み取りの最中は、同じ宛先ホストへの次の要求を送らない", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = await start({ limits: { perHostConcurrent: 1 }, hooksForTest: { stop: async (point) => (point === "order_before_discover" ? held : undefined) } });
    const first = h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A });
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(heldLeases(h, HOST_A)).toEqual({ activeGlobal: 1, pendingQuotes: 1, host: 1 });
    const refused = await h.core.open({ principalId: BOB, pay: "usdc", order: ORDER_B, url: URL_A });
    expect(refused).toEqual({ kind: "rate_limited", reason: "concurrency_host", retryAfterMs: 1_000 });
    expect(upstreamCalls(h)).toBe(0);
    release();
    expectCreated(await first);
    expect(upstreamCalls(h)).toBe(1);
    expect(heldLeases(h, HOST_A)).toEqual({ activeGlobal: 0, pendingQuotes: 0, host: 0 });
  });

  test("未払いの注文の控えが満杯なら handover_capacity（402 にしない。上流も読まない）", async () => {
    const h = await start({ limits: { maxOutstandingQuotes: 1 } });
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    expect(await h.core.open({ principalId: BOB, pay: "usdc", order: ORDER_B, url: URL_B })).toEqual({ kind: "handover_capacity", reason: "outstanding_orders" });
    expect(upstreamCalls(h)).toBe(1);
    expect(offerCalls(h)).toBe(1);
    expect(h.ledger.outstanding()).toBe(1);
    // 期限で控えから消えれば、また作れる。
    h.clock.advance(ISSUE_BY - T0);
    expectCreated(await h.core.open({ principalId: BOB, pay: "usdc", order: ORDER_B, url: URL_B }));
  });

  test("保管の照合（再起動の照合の最後）が済むまで受付を開かない", async () => {
    const h = await start({ reconcileVault: false });
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "handover_unavailable", reason: "not_reconciled" });
    expect(upstreamCalls(h)).toBe(0);
    expectNothingRecorded(h);
    h.vault.scan();
    h.vault.recount([]);
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
  });

  test("期限（acceptSeconds + issueGraceMs）が控えの寿命に収まらない設定では注文を作らない", async () => {
    const h = await start({ acceptSeconds: 3600, issueGraceMs: MAX_QUOTE_LIFETIME_MS });
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "handover_unavailable", reason: "deadline_exceeds_retention" });
    expect(upstreamCalls(h)).toBe(0);
    expect(offerCalls(h)).toBe(0);
    expectNothingRecorded(h);
    expect(heldLeases(h, HOST_A)).toEqual({ activeGlobal: 0, pendingQuotes: 0, host: 0 });
  });

  test("ちょうど控えの寿命に収まる期限は通る", async () => {
    const h = await start({ acceptSeconds: 3600, issueGraceMs: MAX_QUOTE_LIFETIME_MS - 3_600_000 });
    const created = expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    expect(created.deadlines.issueBy).toBe(T0 + MAX_QUOTE_LIFETIME_MS);
  });
});

describe("拒否は固定の語で、何も記録せず、取った枠を全部返す", () => {
  /** 拒否の後の共通の確認。`offers` は受信の offer の発行の回数。 */
  function expectRefusedCleanly(h: Harness, offers: number): void {
    expect(offerCalls(h)).toBe(offers);
    expectNothingRecorded(h);
    expect(h.budget.purchases).toBe(0);
    expect(heldLeases(h, HOST_A)).toEqual({ activeGlobal: 0, pendingQuotes: 0, host: 0 });
  }

  test("上流が読めない → upstream_failed / offer_unavailable（402 にしない）", async () => {
    const h = await start();
    h.outbound.discoverImpl = async () => {
      throw new Error(`upstream said something with ${ORDER_A}`);
    };
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "upstream_failed", reason: "offer_unavailable" });
    expect(upstreamCalls(h)).toBe(1);
    expectRefusedCleanly(h, 0);
    // 失敗した値は注文になっていないので、上流が直れば同じ値で作れる。
    h.outbound.discoverImpl = undefined;
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
  });

  test("上流が形の違う答えを返した → upstream_failed / offer_unavailable", async () => {
    const h = await start();
    h.outbound.discoverImpl = async () => ({ offers: "nope", challenge: undefined }) as never;
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "upstream_failed", reason: "offer_unavailable" });
    expectRefusedCleanly(h, 0);
  });

  test.each([
    ["offer が無い", []],
    ["network が違う", [{ ...UPSTREAM_OFFER, network: "eip155:1" }]],
    ["scheme が違う", [{ ...UPSTREAM_OFFER, scheme: "upto" }]],
    ["額が 0", [{ ...UPSTREAM_OFFER, amount: "0" }]],
    ["額が数でない", [{ ...UPSTREAM_OFFER, amount: "1e4" }]],
    ["maxUpstreamAmount を超える", [{ ...UPSTREAM_OFFER, amount: "100001" }]],
  ])("条件に合う offer が無い（%s）→ upstream_failed / no_matching_offer", async (_name, offers) => {
    const h = await start();
    h.outbound.offers = offers;
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "upstream_failed", reason: "no_matching_offer" });
    expect(upstreamCalls(h)).toBe(1);
    expectRefusedCleanly(h, 0);
  });

  test("ちょうど maxUpstreamAmount の offer は通り、上限を超える offer の次の合う offer を選ぶ", async () => {
    const h = await start();
    h.outbound.offers = [{ ...UPSTREAM_OFFER, amount: "100001" }, { ...UPSTREAM_OFFER, amount: "100000" }];
    const created = expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    expect(created.pricing).toEqual({ upstreamAmount: "100000", converted: "100000", fee: "2000", total: "102000" });
  });

  test("1 件の上限を超える → over_limit / per_purchase_limit（受信の offer を作らない。予約もしない）", async () => {
    // 受信額 11100 > 11099。
    const h = await start({ maxPerPurchase: "11099" });
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "over_limit", reason: "per_purchase_limit" });
    expectRefusedCleanly(h, 0);
  });

  test("ちょうど 1 件の上限の額は通る", async () => {
    const h = await start({ maxPerPurchase: "11100" });
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    // 検査だけで、予約はしていない。
    expect(h.budget.purchases).toBe(0);
    expect(h.budget.spentOf(SRC_NETWORK, USDC)).toBe("0");
  });

  test("予算の区分の残りを超える → over_limit / bucket_limit、区分が無い → bucket_not_allowed、件数 → purchase_count_limit", async () => {
    const total = await start({ maxTotal: "11099" });
    expect(await total.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "over_limit", reason: "bucket_limit" });
    expectRefusedCleanly(total, 0);
    await total.close();

    const count = await start({ maxPurchases: 0 });
    expect(await count.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "over_limit", reason: "purchase_count_limit" });
    expectRefusedCleanly(count, 0);
    await count.close();

    const otherAsset = { ...USDC_PROFILE, source: { ...USDC_PROFILE.source, asset: "0x00000000000000000000000000000000000000ee" } };
    const bucket = await start({ profiles: [otherAsset] });
    expect(await bucket.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "over_limit", reason: "bucket_not_allowed" });
    expectRefusedCleanly(bucket, 0);
  });

  test("受信 rail が offer を断った（order_exists など）→ 固定の語と retryAfter。402 にしない", async () => {
    const h = await start({ limits: { quotesPerMinutePerSource: 10 } });
    h.exact.createOfferImpl = async () => {
      throw new InboundOfferError("source_offer_unavailable", "order_exists", 5_000);
    };
    expect(await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "source_offer_unavailable", reason: "order_exists", retryAfterMs: 5_000 });
    h.exact.createOfferImpl = async () => {
      throw new InboundOfferError("source_offer_unavailable", "order_window_short");
    };
    expect(await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "source_offer_unavailable", reason: "order_window_short" });
    h.exact.createOfferImpl = async () => {
      throw new InboundOfferError("source_offer_refused", "amount_refused");
    };
    expect(await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "source_offer_refused", reason: "amount_refused" });
    // 知らない失敗は理由を付けない（相手の文を写さない）。
    h.exact.createOfferImpl = async () => {
      throw new Error(`facilitator text ${ORDER_A}`);
    };
    const unknown = await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A });
    expect(unknown).toEqual({ kind: "source_offer_unavailable" });
    expectRefusedCleanly(h, 4);
  });

  test.each([
    ["額が違う", (offer: Record<string, unknown>) => ({ ...offer, amount: "11101" })],
    ["資産が違う", (offer: Record<string, unknown>) => ({ ...offer, asset: ZUSDC })],
    ["受取先が専用のアドレスでない", (offer: Record<string, unknown>) => ({ ...offer, payTo: "0x00000000000000000000000000000000000000ff" })],
    ["印が無い", (offer: Record<string, unknown>) => ({ ...offer, extra: { ...(offer["extra"] as object), entry: undefined } })],
    ["束縛が違う", (offer: Record<string, unknown>) => ({ ...offer, extra: { ...(offer["extra"] as object), routeBinding: "handover|other" } })],
    ["期限が core の決めた値でない", (offer: Record<string, unknown>) => ({ ...offer, extra: { ...(offer["extra"] as Record<string, unknown>), expiresAt: ((offer["extra"] as Record<string, unknown>)["expiresAt"] as number) + 1 } })],
    ["maxTimeoutSeconds が構成と違う", (offer: Record<string, unknown>) => ({ ...offer, maxTimeoutSeconds: 61 })],
    ["nonce が無い", (offer: Record<string, unknown>) => ({ ...offer, extra: { ...(offer["extra"] as object), challengeNonce: "" } })],
  ])("受信 rail が返した offer が要求と違う（%s）→ source_terms_mismatch", async (_name, change) => {
    const h = await start();
    h.x402.createOfferImpl = async (request) =>
      change({
        scheme: "exact",
        network: request.network,
        asset: request.asset,
        amount: request.amount,
        payTo: HANDOVER_PAY_TO,
        maxTimeoutSeconds: X402_MAX_TIMEOUT_SECONDS,
        extra: { challengeNonce: `0x${"7".repeat(64)}`, expiresAt: request.expiresAtSeconds, routeBinding: request.routeBinding, entry: "handover" },
      }) as never;
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "source_terms_mismatch" });
    expectRefusedCleanly(h, 1);
  });

  test("既に期限の切れた offer（zUSDC の注文の期限が今より前）は受けない", async () => {
    const h = await start();
    h.exact.createOfferImpl = async (request) =>
      ({ scheme: "exact", network: request.network, asset: request.asset, amount: request.amount, payTo: "0x00000000000000000000000000000000000000f0", maxTimeoutSeconds: 300, extra: { challengeNonce: `0x${"7".repeat(64)}`, expiresAt: T0 / 1000, routeBinding: request.routeBinding, entry: "handover" } }) as never;
    expect(await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "source_terms_mismatch" });
    expectRefusedCleanly(h, 1);
  });

  test("控えの 1 行の上限を超える注文 → order_too_large（何も書かない）", async () => {
    const h = await start();
    h.outbound.offers = [{ ...UPSTREAM_OFFER, extra: { name: "USDC", version: "2", padding: "x".repeat(9_000) } }];
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_too_large" });
    expectRefusedCleanly(h, 1);
    expect(h.ledger.unusable).toBe(false);
  });

  test("停止点で投げても（プロセスが止まったのと同じ）枠は返り、注文は残らない", async () => {
    for (const point of ["order_before_discover", "order_before_offer", "order_before_record"] as const) {
      const h = await start({
        hooksForTest: {
          stop: (at) => {
            if (at === point) throw new Error("stopped");
          },
        },
      });
      await expect(h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).rejects.toThrow("stopped");
      expectNothingRecorded(h);
      expect(heldLeases(h, HOST_A)).toEqual({ activeGlobal: 0, pendingQuotes: 0, host: 0 });
      // 鍵も返っている: 同じ値の次の要求が進む。
      await expect(h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).rejects.toThrow("stopped");
      await h.close();
      opened.pop();
      await removeWorkDir(workDir);
      workDir = await makeWorkDir("handover-core-order-");
    }
  });

  test("gen が 16 bytes の乱数でなければ注文を作らない", async () => {
    const h = await start({ randomBytes: () => new Uint8Array(8) });
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "handover_unavailable", reason: "record_invalid" });
    expectRefusedCleanly(h, 0);
  });

  test("gen は注入した乱数の 16 bytes そのもの（小文字 hex 32 字）", async () => {
    const sizes: number[] = [];
    const h = await start({
      randomBytes: (size) => {
        sizes.push(size);
        return new Uint8Array(size).fill(0xab);
      },
    });
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    expect(sizes).toEqual([16]);
    expect(handoverFieldsOf(unpaidOrderOf(h, ALICE, ORDER_A)!.record).handover!.gen).toBe("ab".repeat(16));
  });
});

describe("期限（設計 §4.2）", () => {
  test("3 つの期限は作成時に決めた絶対時刻で、互いに整合する（秒の境界でない時刻でも）", async () => {
    const clock = new FakeClock(T0 + 777);
    const h = await start({ clock });
    const created = expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    const acceptBy = T0 + 777 + 120_000;
    expect(created.deadlines.acceptBy).toBe(acceptBy);
    expect(created.deadlines.issueBy).toBe(acceptBy + 30_000);
    // 受信の期限は秒（切り捨て）+ maxTimeoutSeconds。
    expect(created.offer.extra.expiresAt).toBe(Math.floor(acceptBy / 1000) + X402_MAX_TIMEOUT_SECONDS);
    expect(created.deadlines.offerExpiresAt).toBe(created.offer.extra.expiresAt * 1000);
    expect(created.deadlines.acceptBy).toBeLessThan(created.deadlines.issueBy);
    expect(created.deadlines.offerExpiresAt).toBeGreaterThan(created.deadlines.acceptBy - 1000);

    // 時計が進んでも、記録の期限は動かない。
    h.clock.advance(60_000);
    const recorded = handoverFieldsOf(unpaidOrderOf(h, ALICE, ORDER_A)!.record).handover!;
    expect(recorded.acceptBy).toBe(acceptBy);
    expect(recorded.issueBy).toBe(acceptBy + 30_000);
    expect(unpaidOrderOf(h, ALICE, ORDER_A)!.deadlineMs).toBe(recorded.issueBy);
  });

  test("指紋は注文の時点の設定のもの（設定が変われば違う値になる）", async () => {
    const h = await start();
    expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    const recorded = handoverFieldsOf(unpaidOrderOf(h, ALICE, ORDER_A)!.record).handover!;
    expect(recorded.termsFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(recorded.termsFingerprint).toBe(fingerprintOf(handoverAuthoritativeTermsOf(USDC_PROFILE, h.config)));
    expect(recorded.termsFingerprint).not.toBe(fingerprintOf(handoverAuthoritativeTermsOf(USDC_PROFILE, { ...h.config, issueGraceMs: h.config.issueGraceMs + 1 })));
    expect(recorded.termsFingerprint).not.toBe(fingerprintOf(handoverAuthoritativeTermsOf({ ...USDC_PROFILE, fee: { ...USDC_PROFILE.fee, bps: 101 } }, h.config)));
  });
});

describe("説明・持ち主の照合・未実装の口", () => {
  test("describe: プロファイルと開示。I/O 無し", async () => {
    const h = await start();
    const description = h.core.describe();
    expect(description.profiles.map((profile) => [profile.pay, profile.profileId, profile.resourceUrl, profile.sourceRail])).toEqual([
      ["usdc", USDC_PROFILE_ID, `${BASE_URL}/x402/v1/handover/usdc`, "x402"],
      ["zusdc", ZUSDC_PROFILE_ID, `${BASE_URL}/x402/v1/handover/zusdc`, "subetha-exact"],
    ]);
    expect(description.acceptSeconds).toBe(120);
    expect(description.issueGraceMs).toBe(30_000);
    const [usdc, zusdc] = description.profiles;
    expect(usdc!.disclosures.map((entry) => entry.id)).toEqual([...zusdc!.disclosures.map((entry) => entry.id), "usdc_not_bound_to_order"]);
    expect(zusdc!.disclosures.length).toBe(8);
    // 受取先（専用のアドレス）は説明に載せない。
    expect(JSON.stringify(description)).not.toContain(HANDOVER_PAY_TO);
    expect(upstreamCalls(h)).toBe(0);
    expect(offerCalls(h)).toBe(0);
    expectNothingRecorded(h);
  });

  test("ownsPayment: 昇格した注文の principal と注文の値の両方が合うときだけ", async () => {
    const h = await start();
    const created = expectCreated(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A }));
    // 未払いの注文は journal に無い（今と同じ 404）。
    expect(h.core.ownsPayment(created.paymentId, ALICE, ORDER_A)).toBe(false);
    await promoteOrder(h, ALICE, ORDER_A);
    expect(h.core.ownsPayment(created.paymentId, ALICE, ORDER_A)).toBe(true);
    expect(h.core.ownsPayment(created.paymentId, ALICE, ORDER_B)).toBe(false);
    expect(h.core.ownsPayment(created.paymentId, BOB, ORDER_A)).toBe(false);
    expect(h.core.ownsPayment(created.paymentId, ALICE, undefined)).toBe(false);
    expect(h.core.ownsPayment(created.paymentId, ALICE, DIGEST_A)).toBe(false);
    expect(h.core.ownsPayment("no-such-payment", ALICE, ORDER_A)).toBe(false);
  });

  test("構成の誤り: 受信 rail の無いプロファイル・maxTimeoutSeconds の無い x402 の受信は作れない", async () => {
    const h = await start();
    const { createHandoverCore } = await import("../../src/core/handover.js");
    expect(() => createHandoverCore({ ...h.deps, inbound: { [USDC_PROFILE_ID]: h.deps.inbound[USDC_PROFILE_ID]! } })).toThrow(/no inbound rail/);
    expect(() => createHandoverCore({ ...h.deps, inbound: { ...h.deps.inbound, [USDC_PROFILE_ID]: { rail: h.x402 } } })).toThrow(/maxTimeoutSeconds/);
  });

  test("閉じた後は受け付けない", async () => {
    const h = await start();
    await h.core.close();
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "handover_unavailable", reason: "closed" });
    expect(await h.core.retrieve({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "handover_unavailable", reason: "closed" });
    expect(upstreamCalls(h)).toBe(0);
  });

  test("購入と照合は後のタスク（固定のエラー）", async () => {
    const h = await start();
    const presented = { accepted: {}, authorization: { from: "0x", to: "0x", value: "0", validAfter: "0", validBefore: "0", nonce: "0x" }, signature: "0x" };
    await expect(h.core.purchase({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A, presented })).rejects.toBeInstanceOf(HandoverNotImplementedError);
    await expect(h.core.reconcile()).rejects.toBeInstanceOf(HandoverNotImplementedError);
  });
});
