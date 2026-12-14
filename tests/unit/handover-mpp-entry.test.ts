/**
 * 上流が MPP の受け渡しの入口と開示（`docs/handover-mpp-upstream-tasks.md` M-T7a、設計 `docs/handover-mpp-upstream-design.md` §3・§6）。
 *
 * - 入口の名前（URL の `{entry}`）での振り分け。違う入口は 409 `order_mismatch`
 * - 既にある注文を引くのは、プロファイルの有無の前（設定から外した後も、発行済みの注文を取り直せる）
 * - 開示の差し替え（要件 FR-M13）と、説明の応答の一覧
 * - x402 の入口の応答は 1 欄も変わらない
 *
 * 偽物は rail と時計だけ。鍵・資金・ネットワークは使わない。
 */
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { HANDOVER_DISCLOSURES, HANDOVER_MPP_DISCLOSURES, HANDOVER_USDC_DISCLOSURE, createHandoverCore, handoverDisclosuresOf, handoverOrderDigestOf } from "../../src/core/handover.js";
import { handleHandoverEntry } from "../../src/http/handover-entry.js";
import { HANDOVER_TEMPO_ABSENT_FIELDS, type HandoverTempoAuthorizationRecord } from "../../src/ports/handover-outbound.js";
import { readFileSync } from "node:fs";

import { BASE_URL, ORDER_A, ORDER_B, URL_A, URL_B, USDC_PROFILE, ZUSDC_PROFILE, makeWorkDir, openHarness, presentedFor, removeWorkDir } from "./handover-core-helpers.js";
import { ALL_PROFILES, USDC_MPP_ENTRY, USDC_MPP_PROFILE, USDC_MPP_PROFILE_ID, ZUSDC_MPP_ENTRY, mppCreatedPatch, openMppHarness, type MppHarness } from "./handover-mpp-core-helpers.js";

const ALICE = "alice";
const TERMS = `sha256:${"7".repeat(64)}`;
const HEADER_VALUE = `Payment ${"A".repeat(4000)}`;

let workDir: string;
let open: MppHarness[];

beforeEach(async () => {
  workDir = await makeWorkDir("handover-mpp-entry-");
  open = [];
});
afterEach(async () => {
  for (const harness of open) await harness.close();
  await removeWorkDir(workDir);
});

async function start(options: Parameters<typeof openMppHarness>[1] = {}): Promise<MppHarness> {
  const harness = await openMppHarness(workDir, options);
  open.push(harness);
  return harness;
}

/** 既にある MPP の注文（昇格済み・未払い）を journal に置く。 */
async function placeCreated(h: MppHarness, paymentId: string, n: number, order: string, entry = USDC_MPP_ENTRY): Promise<void> {
  await h.store.append(paymentId, "created", mppCreatedPatch({ n, principalId: ALICE, order, url: URL_A, acceptBy: h.clock.now() + 120_000, issueBy: h.clock.now() + 150_000, termsFingerprint: TERMS, entry }));
}

/** 発行済みの MPP の注文を置く（行と保管のファイル）。 */
async function placeIssued(h: MppHarness, paymentId: string, n: number, order: string): Promise<number> {
  const digest = handoverOrderDigestOf(ALICE, order)!;
  await placeCreated(h, paymentId, n, order);
  await h.store.append(paymentId, "source_credential_bound", { digest: "d".repeat(64), payer: `0x${"1".repeat(40)}`, validBefore: Math.floor(h.clock.now() / 1000) + 100 });
  await h.store.append(paymentId, "source_pending", {});
  await h.store.append(paymentId, "source_settled", { txRef: `0xtx-${String(n)}`, eventId: `0xnonce-${String(n)}` });
  expect(await h.store.reserveHandoverIssuance(paymentId, digest, `x402|eip155:84532|0xtx-${String(n)}|0xnonce-${String(n)}`)).toBe("reserved");
  // 署名の前の記録（発行の行の前提）。形どおりの値。
  const pathUsd = "0x20c0000000000000000000000000000000000000";
  const recipient = `0x${"9".repeat(40)}`;
  const memo = `0x${"e".repeat(64)}`;
  const authorization = {
    rv: 1,
    network: "eip155:42431",
    chainId: 42431,
    from: `0x${"5".repeat(40)}`,
    to: pathUsd,
    data: `0x95777d59${"0".repeat(24)}${recipient.slice(2)}${(10000).toString(16).padStart(64, "0")}${memo.slice(2)}`,
    value: "0",
    feeToken: pathUsd,
    gas: "59290",
    maxFeePerGas: "48000000001",
    maxPriorityFeePerGas: "1",
    nonce: "0",
    nonceKey: `0x${"f".repeat(64)}`,
    validBefore: 1_800_000_240,
    absent: [...HANDOVER_TEMPO_ABSENT_FIELDS],
    unsigned: `0x76${"ab".repeat(200)}`,
    signPayload: `0x${"c".repeat(64)}`,
    challengeId: "challenge-1",
    challengeExpiresAtMs: 1_800_000_300_000,
    recipient,
    amount: "10000",
    memo,
  } as HandoverTempoAuthorizationRecord;
  expect(await h.store.recordHandoverTempoAuthorization(paymentId, authorization)).toBe("recorded");
  const expiresAtMs = h.clock.now() + 200_000;
  expect(h.vault.reserve(paymentId, 6144)).toBe(true);
  const put = h.vault.put(paymentId, { headerName: "Authorization", headerValue: HEADER_VALUE, expiresAtMs });
  expect(await h.store.recordHandoverIssued(paymentId, { headerName: "Authorization", headerSha256: put.headerSha256, expiresAtMs, storedBytes: put.storedBytes })).toBe("recorded");
  return expiresAtMs;
}

describe("開示（要件 FR-M13）", () => {
  test("MPP の集合: x402 と共通の 5 つ + この入口の 5 つ。USDC だけ追加の 1 つ", () => {
    const ids = (pay: "usdc" | "zusdc"): string[] => handoverDisclosuresOf(pay, "mpp").map((entry) => entry.id);
    const expected = [
      "may_pay_without_credential",
      "issued_once_not_executed_once",
      "router_does_not_see_upstream",
      "payer_is_router_key",
      "order_value_is_secret",
      "no_refund_mpp",
      "credential_expires_minutes",
      "bound_to_one_challenge",
      "anyone_can_broadcast",
      "upstream_failure_not_proof",
    ];
    expect(ids("zusdc")).toEqual(expected);
    expect(ids("usdc")).toEqual([...expected, "usdc_not_bound_to_order"]);
    // 共通の 5 つは x402 の文そのもの。
    for (const entry of HANDOVER_MPP_DISCLOSURES.slice(0, 5)) expect(HANDOVER_DISCLOSURES).toContainEqual(entry);
  });

  test("FR-M13 の各文: 返金なし・数分で切れる・1 つの challenge・誰でも送出できる・上流の失敗は証明でない", () => {
    const text = (id: string): string => HANDOVER_MPP_DISCLOSURES.find((entry) => entry.id === id)!.text;
    expect(text("no_refund_mpp")).toMatch(/no refunds/i);
    expect(text("credential_expires_minutes")).toMatch(/expires a few minutes/);
    expect(text("credential_expires_minutes")).toMatch(/neither proof that nothing was paid nor a refund/);
    expect(text("bound_to_one_challenge")).toMatch(/one challenge/);
    expect(text("anyone_can_broadcast")).toMatch(/anyone can broadcast/);
    expect(text("anyone_can_broadcast")).toMatch(/may still not return data/);
    expect(text("upstream_failure_not_proof")).toMatch(/not proof that no transfer took place/);
    expect(text("upstream_failure_not_proof")).toMatch(/does not issue a replacement/);
  });

  test("x402 の集合は変わらない（省いた呼び出しは今と同じ）", () => {
    expect(handoverDisclosuresOf("zusdc")).toBe(HANDOVER_DISCLOSURES);
    expect(handoverDisclosuresOf("usdc")).toEqual([...HANDOVER_DISCLOSURES, HANDOVER_USDC_DISCLOSURE]);
    expect(HANDOVER_DISCLOSURES.map((entry) => entry.id)).toEqual([
      "no_refund",
      "may_pay_without_credential",
      "credential_expires",
      "binds_recipient_amount_deadline",
      "issued_once_not_executed_once",
      "router_does_not_see_upstream",
      "payer_is_router_key",
      "order_value_is_secret",
    ]);
  });
});

describe("説明の応答", () => {
  test("x402 の入口の項目は、MPP のプロファイルがあっても 1 欄も変わらない。MPP の入口には入口の名前・方式・ガス代の上限・差し替えた開示", async () => {
    const plain = await openHarness(await makeWorkDir("handover-mpp-entry-plain-"));
    const before = plain.core.describe();
    await plain.close();
    await removeWorkDir(plain.workDir);
    const h = await start();
    const described = h.core.describe();
    expect(described.profiles.slice(0, 2)).toEqual(before.profiles);
    expect(Object.keys(described.profiles[0]!)).not.toContain("entry");
    expect(Object.keys(described.profiles[0]!)).not.toContain("upstreamRail");
    const mpp = described.profiles[2]!;
    expect(mpp).toMatchObject({
      pay: "usdc",
      profileId: USDC_MPP_PROFILE_ID,
      entry: USDC_MPP_ENTRY,
      upstreamRail: "mpp",
      maxFee: "5000",
      resourceUrl: `${BASE_URL}/x402/v1/handover/usdc-mpp`,
      destination: { scheme: "tempo/charge", network: "eip155:42431" },
    });
    expect(mpp.disclosures).toEqual(handoverDisclosuresOf("usdc", "mpp"));
    expect(described.profiles[3]).toMatchObject({ pay: "zusdc", entry: ZUSDC_MPP_ENTRY, upstreamRail: "mpp", resourceUrl: `${BASE_URL}/x402/v1/handover/zusdc-mpp` });
    expect(described.profiles[3]!.disclosures).toEqual(handoverDisclosuresOf("zusdc", "mpp"));
  });
});

describe("構成", () => {
  test("MPP のプロファイルがあるのに Tempo の rail が無ければ、core は起動しない", async () => {
    const h = await start({ withMpp: false });
    expect(() => createHandoverCore({ ...h.deps, handover: { ...h.config, profiles: ALL_PROFILES } })).toThrow(/needs the Tempo outbound rail/);
  });
});

describe("入口の振り分け（設計 §3）", () => {
  test("自分で名付けた入口の注文は、再起動の後も同じ入口で引ける。wrong entry: 違う入口では 409 order_mismatch", async () => {
    const first = await start();
    await placeCreated(first, "pay-mpp-1", 1, ORDER_A);
    await first.close();
    const h = await start();
    expect(await h.core.retrieve({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A })).toEqual({ kind: "order_open" });
    expect(await h.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A })).toEqual({ kind: "order_open" });
    // 同じ `pay`（usdc）の x402 の入口・別の MPP の入口・無い入口: どれも食い違い（注文は「ある」）。
    for (const entry of ["usdc", ZUSDC_MPP_ENTRY, "zusdc", "nope"]) {
      expect(await h.core.retrieve({ principalId: ALICE, pay: entry, order: ORDER_A, url: URL_A })).toEqual({ kind: "order_mismatch" });
      expect(await h.core.open({ principalId: ALICE, pay: entry, order: ORDER_A, url: URL_A })).toEqual({ kind: "order_mismatch" });
    }
    // 上流の違いも今と同じ。
    expect(await h.core.retrieve({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_B })).toEqual({ kind: "order_mismatch" });
    // 上流へも Tempo へも何も読みに行っていない。
    expect(h.tempo.calls).toEqual({ discover: 0, estimateFee: 0, sizeBound: 0, prepare: 0, sign: 0 });
    expect(h.outbound.discoverCalls).toEqual([]);
  });

  test("wrong entry: x402 の注文を MPP の入口から引くと 409 order_mismatch（x402 の入口では今と同じ）", async () => {
    const h = await start();
    const created = await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A });
    expect(created.kind).toBe("created");
    expect(await h.core.retrieve({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_open" });
    expect(await h.core.retrieve({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A })).toEqual({ kind: "order_mismatch" });
    expect(await h.core.retrieve({ principalId: ALICE, pay: "zusdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_mismatch" });
  });

  test("wrong entry: 購入も入口の名前で照合する（違う入口からの支払いは 409 order_mismatch。何も書かず、外へも出さない）", async () => {
    const h = await start({ limits: { purchasesPerMinutePerSource: 100, purchasesPerMinuteGlobal: 100 } });
    const before = (): string => readFileSync(h.journalPath, "utf8");
    // x402 の入口の注文を、MPP の入口から払う。
    const x402 = await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A });
    if (x402.kind !== "created") throw new Error("x402 order was not created");
    for (const entry of [USDC_MPP_ENTRY, ZUSDC_MPP_ENTRY, "zusdc"]) {
      expect(await h.core.purchase({ principalId: ALICE, pay: entry, order: ORDER_A, url: URL_A, presented: presentedFor(x402.offer, h.clock.now()) })).toEqual({ kind: "order_mismatch" });
    }
    // MPP の入口の注文を、x402 の入口・別の MPP の入口から払う。
    const mpp = await h.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_B, url: URL_A });
    if (mpp.kind !== "created") throw new Error("mpp order was not created");
    for (const entry of ["usdc", ZUSDC_MPP_ENTRY, "zusdc"]) {
      expect(await h.core.purchase({ principalId: ALICE, pay: entry, order: ORDER_B, url: URL_A, presented: presentedFor(mpp.offer, h.clock.now()) })).toEqual({ kind: "order_mismatch" });
    }
    // 昇格した MPP の注文でも同じ。
    await placeCreated(h, "pay-mpp-9", 9, "ab".repeat(32));
    expect(await h.core.purchase({ principalId: ALICE, pay: "usdc", order: "ab".repeat(32), url: URL_A, presented: presentedFor(mpp.offer, h.clock.now()) })).toEqual({ kind: "order_mismatch" });
    // journal には置いた 1 行だけ。受信 rail の検査・verify・settle は 0 回。読み直しも 0 回（注文の時の 1 回ずつだけ）。
    expect(before().split("\n").filter((line) => line !== "")).toHaveLength(1);
    for (const rail of [h.x402, h.x402Mpp, h.exact, h.exactMpp]) {
      expect(rail.externalCalls).toBe(0);
      expect(rail.checkSignatureCalls).toBe(0);
    }
    expect(h.outbound.discoverCalls).toHaveLength(1);
    expect(h.tempo.calls).toMatchObject({ discover: 1, prepare: 0, sign: 0 });
  });

  test("x402 の入口の 402 の材料は今と同じ（resource.url・開示）", async () => {
    const h = await start();
    const usdc = await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A });
    const zusdc = await h.core.open({ principalId: ALICE, pay: "zusdc", order: ORDER_B, url: URL_A });
    if (usdc.kind !== "created" || zusdc.kind !== "created") throw new Error("orders were not created");
    expect(usdc.resourceUrl).toBe(`${BASE_URL}/x402/v1/handover/usdc`);
    expect(usdc.disclosures).toEqual([...HANDOVER_DISCLOSURES, HANDOVER_USDC_DISCLOSURE]);
    expect(zusdc.resourceUrl).toBe(`${BASE_URL}/x402/v1/handover/zusdc`);
    expect(zusdc.disclosures).toEqual(HANDOVER_DISCLOSURES);
  });

  test("無い入口の新しい注文は unknown_pay。入口の名前で x402 のプロファイルを取り違えない", async () => {
    // `pay: zusdc` で `entry: usdc` の x402 のプロファイルは、`/usdc` から zUSDC の注文を作らない（今の決まりのまま）。
    const h = await start({ profiles: [{ ...ZUSDC_PROFILE, entry: "usdc" }, USDC_MPP_PROFILE] });
    expect(await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "unknown_pay" });
    expect(await h.core.open({ principalId: ALICE, pay: "nope", order: ORDER_A, url: URL_A })).toEqual({ kind: "unknown_pay" });
    expect(h.exact.offerRequests).toEqual([]);
  });
});

describe("プロファイルを設定から外した後（設計 §3・§6）", () => {
  test("発行済みの MPP の注文は、プロファイルも rail も無い構成で再起動しても取り直せる。新しい注文だけが unknown_pay", async () => {
    const first = await start();
    const expiresAtMs = await placeIssued(first, "pay-mpp-1", 1, ORDER_A);
    await first.close();
    // 起動時の照合は core が行う（harness の既定の数え直しは、保管のファイルを消してしまう）。
    const h = await start({ withMpp: false, profiles: [USDC_PROFILE, ZUSDC_PROFILE], reconcileVault: false });
    await h.core.reconcile();
    const got = await h.core.retrieve({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A });
    expect(got).toMatchObject({
      kind: "issued",
      paymentId: "pay-mpp-1",
      upstream: { url: URL_A, method: "GET" },
      header: { name: "Authorization", value: HEADER_VALUE },
      expiresAt: expiresAtMs,
    });
    if (got.kind !== "issued") throw new Error("not issued");
    // MPP の注文の射影と開示。
    expect(got.view.handover).toMatchObject({ upstreamRail: "mpp", artifact: "stored" });
    expect(got.disclosures).toEqual(handoverDisclosuresOf("usdc", "mpp"));
    // 違う入口では引けない。新しい注文は、入口が無いので作れない。
    expect(await h.core.retrieve({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: URL_A })).toEqual({ kind: "order_mismatch" });
    expect(await h.core.open({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_B, url: URL_A })).toEqual({ kind: "unknown_pay" });
    // 期限を過ぎれば 410 相当（再署名しない）。
    h.clock.advance(expiresAtMs + 1 - h.clock.now());
    expect((await h.core.retrieve({ principalId: ALICE, pay: USDC_MPP_ENTRY, order: ORDER_A, url: URL_A })).kind).toBe("handover_credential_expired");
  });
});

describe("HTTP の口: 入口の名前の形", () => {
  const call = async (h: MppHarness, pathname: string): Promise<{ status: number; body: Record<string, unknown> }> => {
    let status = 0;
    let text = "";
    const response = {
      writeHead: (code: number) => {
        status = code;
        return response;
      },
      setHeader: () => response,
      end: (chunk?: string) => {
        text = chunk ?? "";
      },
    };
    const segments = pathname.split("/").filter((segment) => segment !== "");
    await handleHandoverEntry({ method: "GET", headers: {}, rawHeaders: [] } as never, response as never, { core: h.core, segments, principalId: ALICE } as never);
    return { status, body: text === "" ? {} : (JSON.parse(text) as Record<string, unknown>) };
  };
  const target = Buffer.from(URL_A, "utf8").toString("base64url");

  test("`-` を含む入口の名前がパスを通る（既にある注文は 409 order_open、x402 の入口からは 409 order_mismatch）。形の違う名前は 404", async () => {
    const h = await start();
    await placeCreated(h, "pay-mpp-1", 1, ORDER_A);
    expect(await call(h, `/x402/v1/handover/usdc-mpp/${ORDER_A}/${target}`)).toMatchObject({ status: 409, body: { error: "order_open" } });
    expect(await call(h, `/x402/v1/handover/usdc/${ORDER_A}/${target}`)).toMatchObject({ status: 409, body: { error: "order_mismatch" } });
    for (const bad of ["-usdc", "USDC-MPP", "usdc_mpp", "a".repeat(33)]) {
      expect((await call(h, `/x402/v1/handover/${bad}/${ORDER_A}/${target}`)).status).toBe(404);
    }
    // 説明の応答に MPP の入口と、その開示の和がある。
    const described = await call(h, "/x402/v1/handover");
    expect(described.status).toBe(200);
    const ids = (described.body["disclosures"] as { id: string }[]).map((entry) => entry.id);
    expect(ids).toEqual(expect.arrayContaining(["no_refund", "no_refund_mpp", "anyone_can_broadcast", "usdc_not_bound_to_order"]));
    expect(new Set(ids).size).toBe(ids.length);
  });
});
