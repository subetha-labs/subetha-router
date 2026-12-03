/**
 * 受信 adapter `subetha-exact` の、署名を返す購入の口の分（`docs/credential-handover-design.md` §4.2・§5.2、タスク T-4）。
 * 印 `handover` の offer は、標準入口の印 `x402`（`docs/x402-standard-entry-design.md` §3・§4.4）と同じ規則で、印の値だけが違う。鍵は使い捨て（資金は無い）。
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { generatePrivateKey } from "viem/accounts";

import { createSubethaExactInbound, type SubethaExactInbound } from "../../src/adapters/inbound/subetha-exact.js";
import { createGuardedTransport } from "../../src/net/guarded-fetch.js";
import { InboundOfferError, type CreateOfferRequest, type InboundOffer, type PaymentCredential } from "../../src/ports/inbound.js";
import { createX402Payer } from "../../tools/x402-payer.js";
import { createSubethaExactFacilitator, type FacilitatorFixture } from "../fixtures/subetha-exact-facilitator.js";

const PROVIDER = "router-test";
const TOKEN = "canary-provider-token-7f3c";
const CHAIN_ID = 84532;
const NETWORK = `eip155:${CHAIN_ID}`;
const ASSET = "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f";
const DOMAIN = { name: "zERC20 USD Coin", version: "1" };
const ROUTE_ID = "handover:p-zusdc";
const runtimeRoot = path.resolve(import.meta.dirname, "../../runtime");
const payer = createX402Payer(generatePrivateKey());
const RANDOM_NONCE = `0x${"5a".repeat(32)}`;
const TIMEOUTS = { createMs: 2_000, verifyMs: 2_000, settleMs: 2_000, statusMs: 2_000, releaseMs: 2_000, completeMs: 2_000, releaseRetryWaitMs: 30, releaseWaitCapMs: 60, completeRetryWaitMs: 30, releaseBudgetMs: 5_000, completeBudgetMs: 5_000, lookupBudgetMs: 5_000 };

let fixture: FacilitatorFixture;
let workDir: string;
let clockMs = 1_800_000_000_000;
let adapter: SubethaExactInbound | undefined;

async function makeAdapter(overrides: Partial<Parameters<typeof createSubethaExactInbound>[0]> = {}): Promise<SubethaExactInbound> {
  const created = createSubethaExactInbound({
    facilitatorUrl: `${fixture.baseUrl}/p/${PROVIDER}`,
    settleFacilitatorUrl: `${fixture.baseUrl}/xfac`,
    token: () => TOKEN,
    transport: createGuardedTransport({ allowLoopback: true, report: () => undefined }),
    asset: { network: NETWORK, id: ASSET, decimals: 6, domain: DOMAIN },
    ledgerDir: path.join(workDir, "subetha-exact"),
    limits: { maxRequestsTotal: 100, maxUnresolved: 10, requestsPerMinute: 60 },
    now: () => clockMs,
    timeouts: TIMEOUTS,
    ...overrides,
  });
  await created.startup();
  adapter = created;
  return created;
}
/** core が作る形: 内部の requestId は `ho:<orderDigest>:<gen>`、束縛は `handover|…|<gen>`（設計 §4・§4.1）。 */
const base = (gen: string, sourceTag?: string): CreateOfferRequest => ({
  routeId: ROUTE_ID,
  amount: "2000",
  asset: ASSET,
  network: NETWORK,
  routeBinding: `handover|p-zusdc|GET|https%3A%2F%2Fprovider.example%2Fdata|digest|${gen}`,
  nowMs: clockMs,
  requester: { principalId: "alice", requestId: `ho:digest:${gen}`, ...(sourceTag === undefined ? {} : { sourceTag }) },
});
const handover = (gen: string, sourceTag?: string): CreateOfferRequest => ({ ...base(gen, sourceTag), entry: "handover" });
const standard = (gen: string): CreateOfferRequest => ({ ...base(gen), entry: "x402" });
async function credentialFor(offer: InboundOffer): Promise<PaymentCredential> {
  return JSON.parse(Buffer.from(await payer.credentialFor(offer, CHAIN_ID), "base64").toString("utf8")) as PaymentCredential;
}
const patchAuthorization = (credential: PaymentCredential, patch: Record<string, unknown>): PaymentCredential =>
  ({ ...credential, payload: { ...credential.payload, authorization: { ...(credential.payload["authorization"] as Record<string, unknown>), ...patch } } }) as PaymentCredential;
async function ledgerRows(): Promise<{ event: string; patch: Record<string, unknown> }[]> {
  const text = await readFile(path.join(workDir, "subetha-exact", "orders.ndjson"), "utf8").catch(() => "");
  return text.split("\n").filter((l) => l !== "").map((l) => JSON.parse(l) as { event: string; patch: Record<string, unknown> });
}
async function offerError(fn: () => Promise<unknown>): Promise<[string, string]> {
  const error = await fn().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(InboundOfferError);
  return [(error as InboundOfferError).code, (error as InboundOfferError).detail];
}

beforeEach(async () => {
  clockMs = 1_800_000_000_000;
  workDir = await mkdtemp(path.join(runtimeRoot, "t4-handover-exact-"));
  fixture = createSubethaExactFacilitator({ providerId: PROVIDER, bearer: TOKEN, chainId: CHAIN_ID, asset: ASSET, domainName: DOMAIN.name, domainVersion: DOMAIN.version, ttlSeconds: 300, now: () => Math.floor(clockMs / 1000) });
  await fixture.listen();
});
afterEach(async () => {
  await adapter?.close().catch(() => undefined);
  adapter = undefined;
  await fixture.close();
  await rm(workDir, { recursive: true, force: true });
});

describe("印 handover の offer（標準入口の印 x402 と同じ規則、印の値は別）", () => {
  test("印と期限: extra.entry = handover、expiresAt は注文の期限（発行 + 120 秒で切らない。expiresAtSeconds は読まない）。印の無い offer は今までどおり", async () => {
    await makeAdapter();
    const offer = await adapter!.createOffer({ ...handover("g1"), expiresAtSeconds: 1 });
    expect(Object.keys(offer.extra).sort()).toEqual(["challengeNonce", "entry", "expiresAt", "fundsMoveOnCredential", "name", "routeBinding", "version"]);
    expect(offer.extra["entry"]).toBe("handover");
    expect(offer.extra.expiresAt).toBe(Math.floor(clockMs / 1000) + 300);
    expect(adapter!.settleWindowOf!(offer)).toBe(Math.floor(clockMs / 1000) + 300);
    // 標準入口の印はそのまま、印の無い offer もそのまま。
    expect((await adapter!.createOffer(standard("g2"))).extra["entry"]).toBe("x402");
    const legacy = await adapter!.createOffer(base("g3"));
    expect(legacy.extra).not.toHaveProperty("entry");
    expect(legacy.extra.expiresAt).toBe(Math.floor(clockMs / 1000) + 120);
  });

  test("既にある注文（existing）は出さない: order_exists。窓が足りなければ order_window_short（どちらも unavailable、ledger の行は残る）", async () => {
    await makeAdapter();
    await adapter!.createOffer(handover("same"));
    expect(await offerError(() => adapter!.createOffer(handover("same")))).toEqual(["source_offer_unavailable", "order_exists"]);
    expect((await ledgerRows()).filter((r) => r.event === "created").map((r) => r.patch["existing"])).toEqual([false, true]);
    await adapter!.close();
    // maxTimeoutSeconds 150 + minLeadSeconds 200 > 注文の残り 300。
    await makeAdapter({ timeouts: { ...TIMEOUTS, minLeadSeconds: 200 } });
    expect(await offerError(() => adapter!.createOffer(handover("short")))).toEqual(["source_offer_unavailable", "order_window_short"]);
    // 同じ窓でも印の無い offer は今までどおり出る。
    await expect(adapter!.createOffer(base("short-legacy"))).resolves.toMatchObject({ scheme: "exact" });
  });

  test("preflight: 買い手の nonce を受け、to・value・validAfter・validBefore を手元で見る。checkSignature は本物の署名だけ true", async () => {
    await makeAdapter();
    const offer = await adapter!.createOffer(handover("g4"));
    const credential = await credentialFor(offer);
    expect(adapter!.preflight(offer, credential, clockMs)).toEqual({ ok: true });
    expect(adapter!.preflight(offer, patchAuthorization(credential, { nonce: RANDOM_NONCE }), clockMs)).toEqual({ ok: true });
    await expect(adapter!.checkSignature!(offer, credential)).resolves.toBe(true);
    await expect(adapter!.checkSignature!(offer, patchAuthorization(credential, { nonce: RANDOM_NONCE }))).resolves.toBe(false);
    const refused = (patch: Record<string, unknown>) => adapter!.preflight(offer, patchAuthorization(credential, patch), clockMs);
    expect(refused({ to: "0x1111111111111111111111111111111111111111" })).toEqual({ ok: false, reason: "credential_mismatch" });
    expect(refused({ value: "1999" })).toEqual({ ok: false, reason: "credential_mismatch" });
    expect(refused({ validBefore: String(offer.extra.expiresAt + 1) })).toEqual({ ok: false, reason: "credential_mismatch" });
    expect(refused({ validAfter: String(Math.floor(clockMs / 1000) + 1) })).toEqual({ ok: false, reason: "credential_mismatch" });
    // 写しに知らない key があれば拒む（`entry` だけを足して許す）。
    expect(adapter!.preflight(offer, { ...credential, accepted: { ...offer, extra: { ...offer.extra, more: 1 } } as InboundOffer }, clockMs)).toEqual({ ok: false, reason: "offer_mismatch" });
    // 印の無い offer は nonce の束縛のまま。
    const legacy = await adapter!.createOffer(base("g5"));
    expect(adapter!.preflight(legacy, patchAuthorization(await credentialFor(legacy), { nonce: RANDOM_NONCE }), clockMs)).toEqual({ ok: false, reason: "nonce_mismatch" });
  });

  test("印は入れ替えられない: handover の offer に x402 の写し（とその逆）、印を落とした写し、印の無い offer に handover の写しは offer_mismatch", async () => {
    await makeAdapter();
    const ho = await adapter!.createOffer(handover("g6"));
    const st = await adapter!.createOffer(standard("g7"));
    const legacy = await adapter!.createOffer(base("g8"));
    const withEntry = (offer: InboundOffer, entry: string | undefined): InboundOffer => {
      const { entry: _entry, ...rest } = offer.extra;
      return { ...offer, extra: { ...rest, ...(entry === undefined ? {} : { entry }) } } as InboundOffer;
    };
    const hoCredential = await credentialFor(ho);
    const stCredential = await credentialFor(st);
    const legacyCredential = await credentialFor(legacy);
    expect(adapter!.preflight(ho, { ...hoCredential, accepted: withEntry(ho, "x402") }, clockMs)).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(adapter!.preflight(ho, { ...hoCredential, accepted: withEntry(ho, undefined) }, clockMs)).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(adapter!.preflight(st, { ...stCredential, accepted: withEntry(st, "handover") }, clockMs)).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(adapter!.preflight(legacy, { ...legacyCredential, accepted: withEntry(legacy, "handover") }, clockMs)).toEqual({ ok: false, reason: "offer_mismatch" });
    // 別の注文の credential（受取先が注文ごとに違う）は、どちらの印の offer にも持ち込めない。
    expect(adapter!.preflight(ho, { ...stCredential, accepted: ho }, clockMs).ok).toBe(false);
    expect(adapter!.preflight(st, { ...hoCredential, accepted: st }, clockMs).ok).toBe(false);
    // 対照: それぞれ自分の offer には通る。
    expect(adapter!.preflight(ho, hoCredential, clockMs)).toEqual({ ok: true });
    expect(adapter!.preflight(st, stCredential, clockMs)).toEqual({ ok: true });
  });

  test("verify: 標準入口と同じく、答えでない応答は拒否にせず例外にする。買い手の nonce の credential で verify・settle が通る", async () => {
    await makeAdapter();
    const offer = await adapter!.createOffer(handover("g9"));
    const credential = await credentialFor(offer);
    fixture.setMode("verify", "raw", { status: 500, headers: { "content-type": "application/json" }, body: "{}" });
    await expect(adapter!.verify(offer, credential, { routeId: ROUTE_ID })).rejects.toThrow("verify unanswered");
    await expect(adapter!.verify(offer, credential, { routeId: ROUTE_ID })).resolves.toMatchObject({ isValid: true, mayStillSettleUntil: offer.extra.expiresAt });
    await expect(adapter!.settle(offer, credential, { routeId: ROUTE_ID })).resolves.toMatchObject({ outcome: "settled" });
  });

  test("sourceTag: 呼び出し側の tag を ledger の requested の行に写す（送信元ごとの上限の材料）", async () => {
    await makeAdapter({ limits: { maxRequestsTotal: 100, maxUnresolved: 10, requestsPerMinute: 60, requestsPerMinutePerSource: 1 } });
    await adapter!.createOffer(handover("g10", "00112233aabbccdd"));
    expect((await ledgerRows()).find((r) => r.event === "requested")?.patch["sourceTag"]).toBe("00112233aabbccdd");
    expect(await offerError(() => adapter!.createOffer(handover("g11", "00112233aabbccdd")))).toEqual(["source_offer_unavailable", "limit_source_rate"]);
    await expect(adapter!.createOffer(handover("g12", "ffeeddccbbaa0099"))).resolves.toMatchObject({ scheme: "exact" });
  });
});
