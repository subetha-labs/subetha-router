/**
 * Private purchase paid in zUSDC over the `subetha-exact` rail (`docs/private-subetha-exact-design.md`; Proof of Call design 14.2, tests ZT-1).
 *
 * The real inbound adapter (`createSubethaExactInbound`) runs against the fixture Coordinator (`tests/fixtures/subetha-exact-facilitator.ts`), behind the
 * production wrapper `inboundByRoute`, with the real private core, a fake private outbound rail and the fake delivery binary. No key holds funds, nothing
 * leaves the machine. The payer key is generated for each run.
 *
 * Two recordings are kept under `tests/fixtures/private-subetha-exact/` for the requester side (Proof of Call tasks CZ1 and CZ3): one private quote as
 * the HTTP entry returns it, and one request / answer pair of the Coordinator's public `exact/verify`. They are rewritten only when
 * `ZR_RECORD_FIXTURES=1`; otherwise the tests check that what the code produces today still has the recorded shape.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { generatePrivateKey } from "viem/accounts";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createSubethaExactInbound, type SubethaExactInbound } from "../../src/adapters/inbound/subetha-exact.js";
import { ConfigError, DEFAULT_DYNAMIC_LIMITS, DEFAULT_PRIVATE_CONFIG, loadRuntimeConfig, parseRouterConfig, validateRouterConfigAgainstTable, type DynamicProfile, type RouterConfig } from "../../src/config.js";
import { createRouterCore, type PrivateQuoteOutcome, type RouterCore } from "../../src/core/orchestrator.js";
import { stableJson } from "../../src/core/intent.js";
import { dynamicListingOf, privateQuoteBody } from "../../src/http/projection.js";
import { inboundByRoute, operatorAddressesOf } from "../../src/main.js";
import { createGuardedTransport } from "../../src/net/guarded-fetch.js";
import type { CreateOfferRequest, InboundOffer, InboundRail, PaymentCredential, PreflightResult, SettleResult } from "../../src/ports/inbound.js";
import type { DestinationOffer, OutboundRail, PayResult, UpstreamTarget } from "../../src/ports/outbound.js";
import type { IssueCredentialArgs, IssueOutcome, PrivateOutboundRail, ReceiptCheck } from "../../src/ports/private-outbound.js";
import { createVerifierRunner, sha256File } from "../../src/private/verifier.js";
import { KNOWN_NETWORKS } from "../../src/shared/networks.js";
import { isSignedInbound, isSubethaExactInbound } from "../../tools/private-payer.js";
import { createX402Payer } from "../../tools/x402-payer.js";
import { createSubethaExactFacilitator, type FacilitatorFixture, type FixtureRoute } from "../fixtures/subetha-exact-facilitator.js";

const runtimeRoot = path.resolve(import.meta.dirname, "../../runtime");
const FAKE = path.resolve(import.meta.dirname, "../fixtures/private/fake-delivery.mjs");
const goldenDir = path.join(import.meta.dirname, "../fixtures/private/golden");
const recordingDir = path.join(import.meta.dirname, "../fixtures/private-subetha-exact");
const RECORD = process.env["ZR_RECORD_FIXTURES"] === "1";

const PROVIDER = "router-test";
const TOKEN = "canary-provider-token-zr1";
const CHAIN_ID = 84532;
const NETWORK = `eip155:${CHAIN_ID}`;
const ZUSDC = "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const DOMAIN = { name: "zERC20 USD Coin", version: "1" };
const PROVIDER_PAY_TO = "0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1";
const DECOR = "0x00000000000000000000000000000000000000b0";
const EXACT_ID = "priv-zusdc";
const X402_ID = "priv-x402";
const EXACT_PROFILE: DynamicProfile = {
  profileId: EXACT_ID,
  sourceRail: "subetha-exact",
  source: { network: NETWORK, asset: ZUSDC, decimals: 6, payTo: DECOR },
  rail: "x402",
  destination: { scheme: "exact", network: NETWORK, asset: USDC, decimals: 6, tokenDomain: { name: "USDC", version: "2" } },
  par: true,
  maxUpstreamAmount: "15000",
  fee: { flat: "1000", bps: 0, min: "1000" },
};
const X402_PROFILE: DynamicProfile = { ...EXACT_PROFILE, profileId: X402_ID, sourceRail: "x402", source: { network: NETWORK, asset: USDC, decimals: 6, payTo: DECOR }, maxUpstreamAmount: "100000" };
const UPSTREAM_OFFER: DestinationOffer = { scheme: "exact", network: NETWORK, asset: USDC, amount: "10000", payTo: PROVIDER_PAY_TO, extra: { name: "USDC", version: "2" } };
const HEADER_VALUE = "eyJ4NDAyVmVyc2lvbiI6MiwicGF5bG9hZCI6eyJzaWduYXR1cmUiOiIweGRlYWRiZWVmIn19";
const RECEIPT_VALUE = "eyJzdWNjZXNzIjp0cnVlLCJ0cmFuc2FjdGlvbiI6IjB4MTEifQ";
const TIMEOUTS = { createMs: 2_000, verifyMs: 2_000, settleMs: 3_000, bindMs: 1_000, submitMs: 1_000, reconcileMs: 1_000, reconcileRetryWaitMs: 30, statusMs: 1_000, releaseMs: 1_000, completeMs: 1_000, releaseRetryWaitMs: 30, releaseWaitCapMs: 60, completeRetryWaitMs: 30, releaseBudgetMs: 2_000, completeBudgetMs: 2_000, lookupBudgetMs: 2_000 };

const LAB_ORDER = (JSON.parse(readFileSync(path.join(goldenDir, "post-intent.json"), "utf8")) as { order: Record<string, unknown> }).order;
let orderSeq = 0;
/** A fresh intent each time (another `order_id`), with the inbound leg in zUSDC or USDC. */
function envelope(asset: string = ZUSDC): { b64: string; order: Record<string, unknown> } {
  orderSeq += 1;
  const order = { ...LAB_ORDER, order_id: `${"0".repeat(48)}${orderSeq.toString(16).padStart(16, "0")}` };
  const doc = { version: "phase5-intent-v1", order, outbound: { protocol: "x402", network: NETWORK, asset: USDC, payTo: PROVIDER_PAY_TO, maxAmount: "10000" }, inbound: { network: NETWORK, asset, maxTotal: "11000" } };
  return { b64: Buffer.from(JSON.stringify(doc), "utf8").toString("base64"), order };
}

function config(): RouterConfig {
  const buckets = [
    { network: NETWORK, asset: USDC, maxTotal: "10000000", maxPerPurchase: "200000" },
    { network: NETWORK, asset: ZUSDC, maxTotal: "10000000", maxPerPurchase: "200000" },
  ];
  return {
    approvalTtlMs: 120_000,
    routes: {},
    budget: { maxPurchases: 10, buckets },
    dynamic: {
      enabled: true,
      profiles: { [EXACT_ID]: EXACT_PROFILE, [X402_ID]: X402_PROFILE },
      budget: { maxPurchases: 20, buckets },
      limits: { ...DEFAULT_DYNAMIC_LIMITS, quotesPerMinuteGlobal: 1000, quotesPerMinutePerSource: 1000, purchasesPerMinuteGlobal: 1000, purchasesPerMinutePerSource: 1000, perHostPerMinute: 1000, concurrentGlobal: 64, concurrentPerSource: 64, perHostConcurrent: 64 },
      denyHosts: [],
    },
    private: {
      ...DEFAULT_PRIVATE_CONFIG,
      deliveryBin: FAKE,
      deliveryBinSha256: sha256File(FAKE),
      srsPath: FAKE,
      srsSha256: sha256File(FAKE),
      profiles: [EXACT_ID, X402_ID],
      sessionTimeoutMs: 20_000,
      minSessionRemainingMs: 1_000,
      attestTimeoutMs: 20_000,
      verifyTimeoutMs: 5_000,
      retentionMs: 60_000,
      maxChildOutputBytes: 4096,
      mpcProfiles: [EXACT_ID, X402_ID],
    },
  };
}

/** The inbound rail of the untouched x402 profile (as in `private-core.test.ts`): proves that the wrapper keeps the two profiles apart. */
class SyntheticX402 implements InboundRail {
  settleCalls = 0;
  #issued = 0;
  async createOffer(request: CreateOfferRequest): Promise<InboundOffer> {
    this.#issued += 1;
    return { scheme: "exact", network: request.network, asset: request.asset, amount: request.amount, payTo: "0xrouter", maxTimeoutSeconds: 120, extra: { challengeNonce: `0xnonce${this.#issued}`, expiresAt: Math.floor(request.nowMs / 1000) + 600, routeBinding: request.routeBinding } };
  }
  preflight(offer: InboundOffer, credential: PaymentCredential): PreflightResult {
    if (credential.payload.challengeNonce !== offer.extra.challengeNonce) return { ok: false, reason: "nonce_mismatch" };
    if (stableJson(credential.accepted) !== stableJson(offer)) return { ok: false, reason: "offer_mismatch" };
    return { ok: true };
  }
  async verify(): Promise<{ isValid: boolean }> {
    return { isValid: true };
  }
  async settle(): Promise<SettleResult> {
    this.settleCalls += 1;
    return { outcome: "settled", txRef: `0xsrc${this.settleCalls}`, eventId: "0xnonce-auth" };
  }
}
class NeverOutbound implements OutboundRail {
  async readChallenge(): Promise<readonly DestinationOffer[]> {
    throw new Error("the static/dynamic outbound must not be used for private purchases");
  }
  async pay(): Promise<PayResult> {
    throw new Error("pay must not be called");
  }
}
class FakePrivateRail implements PrivateOutboundRail {
  readonly rail = "x402" as const;
  issueCalls = 0;
  offers: DestinationOffer[] = [UPSTREAM_OFFER];
  async discover(_profileId: string, _target: UpstreamTarget) {
    return { offers: this.offers, challenge: { accepts: this.offers } };
  }
  async issueCredential(_args: IssueCredentialArgs): Promise<IssueOutcome> {
    this.issueCalls += 1;
    return { ok: true, issued: { name: "PAYMENT-SIGNATURE", value: HEADER_VALUE, expiresAtMs: Date.now() + skewMs + 120_000 } };
  }
  checkReceipt(headerValue: string): ReceiptCheck {
    return headerValue === RECEIPT_VALUE ? { ok: true, txRef: `0x${"11".repeat(32)}`, receiptRef: headerValue } : { ok: false, reason: "destination_receipt_unverified" };
  }
}

let workDir: string;
let journalPath: string;
let privateDir: string;
let fixture: FacilitatorFixture;
let adapter: SubethaExactInbound;
let x402: SyntheticX402;
let rail: FakePrivateRail;
let core: RouterCore;
let ids = 0;
/** One clock for the core, the adapter and the fixture Coordinator; a test moves it forward with `skewMs`. */
let skewMs = 0;
const clock = (): number => Date.now() + skewMs;
/** What the adapter under the wrapper returns from `settle` may be rewritten by a test (a rail that loses the payment identity). */
let rewriteSettle: ((result: SettleResult) => SettleResult) | undefined;
const payer = createX402Payer(generatePrivateKey());
const other = createX402Payer(generatePrivateKey());

beforeEach(async () => {
  mkdirSync(runtimeRoot, { recursive: true });
  workDir = mkdtempSync(path.join(runtimeRoot, "private-exact-"));
  journalPath = path.join(workDir, "journal.ndjson");
  privateDir = path.join(workDir, "private");
  mkdirSync(privateDir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(privateDir, "fake-control.json"), JSON.stringify({ receiptHeader: { name: "PAYMENT-RESPONSE", value: RECEIPT_VALUE }, delayMs: 150 }));
  skewMs = 0;
  ids = 0;
  rewriteSettle = undefined;
  fixture = createSubethaExactFacilitator({ providerId: PROVIDER, bearer: TOKEN, chainId: CHAIN_ID, asset: ZUSDC, domainName: DOMAIN.name, domainVersion: DOMAIN.version, ttlSeconds: 300, now: () => Math.floor(clock() / 1000) });
  await fixture.listen();
  adapter = createSubethaExactInbound({
    facilitatorUrl: `${fixture.baseUrl}/p/${PROVIDER}`,
    settleFacilitatorUrl: `${fixture.baseUrl}/xfac`,
    token: () => TOKEN,
    transport: createGuardedTransport({ allowLoopback: true, report: () => undefined }),
    asset: { network: NETWORK, id: ZUSDC, decimals: 6, domain: DOMAIN },
    ledgerDir: path.join(workDir, "subetha-exact"),
    limits: { maxRequestsTotal: 100, maxUnresolved: 20, requestsPerMinute: 60 },
    now: clock,
    timeouts: TIMEOUTS,
  });
  await adapter.startup();
  x402 = new SyntheticX402();
  rail = new FakePrivateRail();
  const exact: InboundRail = { ...adapter, createOffer: adapter.createOffer, preflight: adapter.preflight, verify: adapter.verify, settle: async (offer, credential, context) => { const result = await adapter.settle(offer, credential, context); return rewriteSettle === undefined ? result : rewriteSettle(result); } };
  const cfg = config();
  const base = createVerifierRunner({ deliveryBin: FAKE, srsPath: cfg.private!.srsPath, trust: "lab-fixture-ca", maxChildOutputBytes: cfg.private!.maxChildOutputBytes });
  core = await createRouterCore({
    journalPath,
    config: cfg,
    // The production wrapper: the profile's rail is found by its `sourceRail` (`subetha-exact` → the one adapter; x402 → `x402:<profileId>`).
    inbound: inboundByRoute({}, { "subetha-exact": exact, [`x402:${X402_ID}`]: x402 }, cfg.dynamic!.profiles),
    outbound: new NeverOutbound(),
    now: clock,
    nextPaymentId: () => `pay-${(ids += 1)}`,
    dynamic: { ledgerDir: path.join(workDir, "dynamic-quotes") },
    private: { rails: { [EXACT_ID]: rail, [X402_ID]: rail }, runner: base, trust: "lab-fixture-ca", workDir: privateDir },
  });
});
afterEach(async () => {
  await core.close();
  await adapter.close().catch(() => undefined);
  await fixture.close();
  rmSync(workDir, { recursive: true, force: true });
});

type Quote = Extract<PrivateQuoteOutcome, { ok: true }>;
async function quote(requestId: string, profileId = EXACT_ID, principalId = "alice", b64 = envelope(profileId === EXACT_ID ? ZUSDC : USDC).b64): Promise<Quote> {
  const outcome = await core.privateQuote({ principalId, requestId, profileId, intentB64: b64 });
  if (!outcome.ok) throw new Error(`quote failed: ${outcome.code} ${outcome.reason ?? ""}`);
  return outcome;
}
async function sign(offer: InboundOffer, by = payer): Promise<PaymentCredential> {
  return JSON.parse(Buffer.from(await by.credentialFor(offer, CHAIN_ID), "base64").toString("utf8")) as PaymentCredential;
}
function buy(q: Quote, requestId: string, credential: PaymentCredential, principalId = "alice") {
  return core.purchase({ principalId, requestId, quoteId: q.quoteId, approval: q.quoteId, credential, ownerKey: q.ownerKey });
}
function rows(): { event: string; paymentId: string; patch: Record<string, unknown> }[] {
  if (!existsSync(journalPath)) return [];
  return readFileSync(journalPath, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { event: string; paymentId: string; patch: Record<string, unknown> });
}
const events = (paymentId?: string): string[] => rows().filter((row) => paymentId === undefined || row.paymentId === paymentId).map((row) => row.event);
const calls = (route: FixtureRoute): number => fixture.calls.byRoute[route] ?? 0;
async function waitFor(predicate: () => boolean, ms = 8_000): Promise<void> {
  const until = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > until) throw new Error("timeout waiting");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
function bundleFor(order: Record<string, unknown>): string {
  const request = order["request"] as Record<string, unknown>;
  const bundle = {
    public: { order_id: order["order_id"], payer_pk: order["payer_pk"], committed_hash_hex: "b".repeat(64), payload_len: 196 },
    proof_hex: "00",
    request: { public: { tls_body_hash_hex: "d".repeat(64), tls_cred_hash_hex: "c".repeat(64), payer_commitment_hex: request["body_commitment_hex"], body_len: request["body_len"], cred_len: 39 }, proof_hex: "00" },
  };
  return Buffer.from(JSON.stringify(bundle), "utf8").toString("base64");
}
/** The shape of a recording: volatile values (addresses, ids, signatures, times, keys) are replaced by their kind; everything else is kept verbatim. */
function shapeOf(value: unknown, key = ""): unknown {
  if (Array.isArray(value)) return value.map((item) => shapeOf(item));
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, shapeOf(item, name)]));
  if (typeof value === "number") return value > 1_000_000_000 ? "<time>" : value;
  if (typeof value !== "string") return value;
  if (key === "ownerKey") return "<owner key>";
  if (key === "intentSha256" || key === "quoteFingerprint" || key === "commitmentHex") return "<digest>";
  if (/^0x[0-9a-fA-F]{40}$/.test(value)) return [ZUSDC, USDC, PROVIDER_PAY_TO].some((known) => known.toLowerCase() === value.toLowerCase()) ? value : "<address>";
  if (/^0x[0-9a-fA-F]{64}$/.test(value)) return "<bytes32>";
  if (/^0x[0-9a-fA-F]{130}$/.test(value)) return "<signature>";
  if (key === "validBefore" || key === "routeBinding" || key === "orderId") return `<${key}>`;
  return value;
}
/** Writes a recording when asked to; otherwise checks today's value against the recorded shape. */
function recording(name: string, value: unknown): void {
  const file = path.join(recordingDir, name);
  if (RECORD) {
    mkdirSync(recordingDir, { recursive: true });
    writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  }
  expect(existsSync(file), `${name} is recorded (run once with ZR_RECORD_FIXTURES=1)`).toBe(true);
  expect(shapeOf(value)).toEqual(shapeOf(JSON.parse(readFileSync(file, "utf8"))));
}

describe("configuration (default off; private only; the rail's table row and cap; Coordinator settings)", () => {
  const RECEIVER = "0xF88b0f34B0d76a9f55cec6D015eC1dE849De6405";
  const x402Profile = { profileId: "priv-x402", sourceRail: "x402", source: { network: NETWORK, asset: USDC, decimals: 6, payTo: RECEIVER }, rail: "x402", destination: { scheme: "exact", network: NETWORK, asset: USDC, decimals: 6, tokenDomain: { name: "USDC", version: "2" } }, par: true, maxUpstreamAmount: "10000", fee: { flat: "1000", bps: 0, min: "1000" } };
  const exactProfile = (patch: Record<string, unknown> = {}) => ({ ...x402Profile, profileId: "priv-zusdc", sourceRail: "subetha-exact", source: { network: NETWORK, asset: ZUSDC, decimals: 6, payTo: RECEIVER }, ...patch });
  function router(profiles: Record<string, unknown>, privateProfiles: string[] | null): Record<string, unknown> {
    return {
      approvalTtlMs: 60_000,
      routes: { r1: { routeId: "r1", canonicalPath: "/v1/routes/r1/resource", rail: "x402", sourceRail: "x402", source: { amount: "10000", asset: USDC, decimals: 6, network: NETWORK, payTo: RECEIVER }, destination: { scheme: "exact", network: NETWORK, asset: USDC, amount: "10000", payTo: PROVIDER_PAY_TO, extra: { name: "USDC", version: "2" } } } },
      budget: { maxPurchases: 8, buckets: [{ network: NETWORK, asset: USDC, maxTotal: "1000000", maxPerPurchase: "20000" }] },
      dynamic: { enabled: true, profiles: { "priv-x402": x402Profile, ...profiles }, budget: { maxPurchases: 50, buckets: [{ network: NETWORK, asset: USDC, maxTotal: "10000000", maxPerPurchase: "20000" }] }, denyHosts: [] },
      ...(privateProfiles === null ? {} : { private: { deliveryBin: FAKE, deliveryBinSha256: sha256File(FAKE), srsPath: FAKE, srsSha256: sha256File(FAKE), profiles: privateProfiles, mpcProfiles: privateProfiles } }),
    };
  }
  const load = (profiles: Record<string, unknown>, privateProfiles: string[] | null): RouterConfig => {
    const parsed = parseRouterConfig(router(profiles, privateProfiles));
    validateRouterConfigAgainstTable(parsed, KNOWN_NETWORKS);
    return parsed;
  };

  test("accepted only when listed in private.profiles; without such a profile nothing is different", () => {
    const parsed = load({ "priv-zusdc": exactProfile() }, ["priv-x402", "priv-zusdc"]);
    expect(parsed.dynamic?.profiles["priv-zusdc"]?.sourceRail).toBe("subetha-exact");
    expect(() => load({ "priv-zusdc": exactProfile() }, ["priv-x402"])).toThrow(/sourceRail "subetha-exact" is only allowed for profiles listed in private.profiles/);
    expect(() => load({ "priv-zusdc": exactProfile() }, null)).toThrow(ConfigError);
    // Default off: the same document without the profile parses to what it parsed to before (no new field appears anywhere).
    const without = load({}, ["priv-x402"]);
    expect(Object.values(without.dynamic!.profiles).map((profile) => profile.sourceRail)).toEqual(["x402"]);
    expect(without.dynamic?.profiles["priv-x402"]).toEqual(parsed.dynamic?.profiles["priv-x402"]);
    expect({ ...without, dynamic: undefined, private: undefined }).toEqual({ ...parsed, dynamic: undefined, private: undefined });
  });

  test("wrong asset or network is refused by the table; a total above 20,000 base units is refused", () => {
    expect(() => load({ "priv-zusdc": exactProfile({ source: { network: NETWORK, asset: USDC, decimals: 6, payTo: RECEIVER } }) }, ["priv-x402", "priv-zusdc"])).toThrow(/inbound rail "subetha-exact" is not allowed/);
    expect(() => load({ "priv-zusdc": exactProfile({ source: { network: "eip155:11155111", asset: ZUSDC, decimals: 6, payTo: RECEIVER } }) }, ["priv-x402", "priv-zusdc"])).toThrow(ConfigError);
    expect(() => load({ "priv-zusdc": exactProfile({ source: { network: NETWORK, asset: ZUSDC, decimals: 5, payTo: RECEIVER }, maxUpstreamAmount: "10000" }) }, ["priv-x402", "priv-zusdc"])).toThrow(/decimals does not match/);
    // 19,000 + 1,000 is exactly the cap; one more unit of either is above it.
    expect(() => load({ "priv-zusdc": exactProfile({ maxUpstreamAmount: "19000" }) }, ["priv-x402", "priv-zusdc"])).not.toThrow();
    expect(() => load({ "priv-zusdc": exactProfile({ maxUpstreamAmount: "19001" }) }, ["priv-x402", "priv-zusdc"])).toThrow(/must not be above 20000 for sourceRail "subetha-exact"/);
    expect(() => load({ "priv-zusdc": exactProfile({ maxUpstreamAmount: "19000", fee: { flat: "0", bps: 100, min: "1001" } }) }, ["priv-x402", "priv-zusdc"])).toThrow(/must not be above 20000/);
    // The cap is this rail's only: the x402 profile next to it keeps its own limits.
    expect(() => load({ "priv-big": { ...x402Profile, profileId: "priv-big", maxUpstreamAmount: "19001" } }, ["priv-x402", "priv-big"])).not.toThrow();
  });

  test("the Coordinator settings are required once such a profile exists (and only then); the synthetic rails refuse it", () => {
    mkdirSync(runtimeRoot, { recursive: true });
    const dir = mkdtempSync(path.join(runtimeRoot, "private-exact-config-"));
    try {
      const runtime = (profiles: Record<string, unknown>, privateProfiles: string[], env: Record<string, string>, mode = "real") => {
        const configPath = path.join(dir, "router.config.json");
        writeFileSync(configPath, JSON.stringify({ router: router(profiles, privateProfiles), x402: { upstreams: { r1: "https://static.provider.test/v1/x" } }, synthetic: { facilitatorUrl: "http://127.0.0.1:1", upstreams: { r1: "http://127.0.0.1:2/x" } } }));
        return loadRuntimeConfig(
          { ROUTER_CONFIG_PATH: configPath, ROUTER_PRINCIPAL_TOKENS: "judge:public", ROUTER_ADAPTER_MODE: mode, ROUTER_SUBETHA_FACILITATOR_URL: "https://subetha.other.test", ROUTER_X402_INBOUND_FACILITATOR_URL: "https://facilitator.other.test", ROUTER_CANONICAL_BASE_URL: "https://router.test", ROUTER_JOURNAL_PATH: path.join(dir, "journal.ndjson"), ...env },
          (file) => readFileSync(file, "utf8"),
        );
      };
      const withProfile = { "priv-zusdc": exactProfile() };
      const both = ["priv-x402", "priv-zusdc"];
      const url = { ROUTER_SUBETHA_EXACT_FACILITATOR_URL: "https://facilitator-testnet.subethalabs.com/p/router-test" };
      // The token file is named, never read, by the configuration (it is read when the rails are composed).
      const token = { ROUTER_SUBETHA_EXACT_TOKEN_FILE: path.join(dir, "provider-token") };
      expect(() => runtime(withProfile, both, {})).toThrow(/ROUTER_SUBETHA_EXACT_FACILITATOR_URL is required/);
      expect(() => runtime(withProfile, both, url)).toThrow(/ROUTER_SUBETHA_EXACT_TOKEN_FILE is required/);
      expect(runtime(withProfile, both, { ...url, ...token }).router.dynamic?.profiles["priv-zusdc"]?.sourceRail).toBe("subetha-exact");
      expect(() => runtime(withProfile, both, { ...url, ...token }, "synthetic")).toThrow(/sourceRail "subetha-exact" is not available with the synthetic rails/);
      // Without the profile no setting is asked for.
      expect(runtime({}, ["priv-x402"], {}).router.private?.profiles).toEqual(["priv-x402"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the listing carries no recipient for such a profile and the decorative source.payTo is not an operator address", () => {
    const parsed = load({ "priv-zusdc": exactProfile() }, ["priv-x402", "priv-zusdc"]);
    const listed = (dynamicListingOf(parsed) as { profiles: { profileId: string; source: Record<string, unknown> }[] }).profiles;
    expect(listed.find((profile) => profile.profileId === "priv-zusdc")!.source).toEqual({ rail: "subetha-exact", network: NETWORK, asset: ZUSDC, decimals: 6 });
    expect(listed.find((profile) => profile.profileId === "priv-x402")!.source).toEqual({ rail: "x402", network: NETWORK, asset: USDC, decimals: 6, payTo: RECEIVER });
    const operators = (profiles: Record<string, DynamicProfile>) => operatorAddressesOf({ routes: {} }, profiles, { evmByNetwork: new Map(), svmByNetwork: new Map() });
    expect(operators({ z: parsed.dynamic!.profiles["priv-zusdc"]! })).toEqual([]);
    expect(operators({ x: parsed.dynamic!.profiles["priv-x402"]! })).toEqual([RECEIVER]);
  });

  test("the local payer tool: zUSDC on 84532 is a signed x402 inbound, not a burn-sale", () => {
    expect(isSubethaExactInbound(NETWORK, ZUSDC)).toBe(true);
    expect(isSubethaExactInbound(NETWORK, ZUSDC.toLowerCase())).toBe(true);
    expect(isSignedInbound({ network: NETWORK, asset: ZUSDC })).toBe(true);
    expect(isSignedInbound({ network: NETWORK, asset: USDC })).toBe(true);
    // The burn-sale inbound of the existing private profile (Sepolia zERC20) stays a burn-sale; so does zUSDC's address on another network.
    expect(isSubethaExactInbound(NETWORK, USDC)).toBe(false);
    expect(isSignedInbound({ network: "eip155:11155111", asset: "0x132CeD517327C2aC5073ACEb9eCF1e7783feCbcF" })).toBe(false);
    expect(isSignedInbound({ network: "eip155:11155111", asset: ZUSDC })).toBe(false);
  });
});

describe("quote", () => {
  test("the subject carries exactly the fields of design 14.2; the document is recorded for the requester side", async () => {
    const before = Math.floor(clock() / 1000);
    const q = await quote("r-quote");
    const order = [...fixture.orders.values()][0]!;
    const offer = q.source.offer;
    // quoteId = the Coordinator's order id = the offer's challengeNonce (the nonce the payer must sign).
    expect(q.quoteId).toBe(order.orderId);
    expect(offer.extra.challengeNonce).toBe(order.orderId);
    // The recipient is the order's own address (never the decorative configured one), repeated in private.inbound.
    expect(offer.payTo.toLowerCase()).toBe(order.saleId.toLowerCase());
    expect(offer.payTo).not.toBe(DECOR);
    expect(q.private).toMatchObject({ inbound: { rail: "subetha-exact", network: NETWORK, asset: ZUSDC, payTo: offer.payTo, total: "11000", fee: "1000", fundsMoveAt: "router_purchase_settle_before_issuance" } });
    expect(offer).toMatchObject({ scheme: "exact", network: NETWORK, asset: ZUSDC, amount: "11000", extra: { name: "zERC20 USD Coin", version: "1", fundsMoveOnCredential: false } });
    expect(Object.keys(offer.extra).sort()).toEqual(["challengeNonce", "expiresAt", "fundsMoveOnCredential", "name", "routeBinding", "version"]);
    // extra.expiresAt is in Unix seconds: min(order expiry, now + the offer window of 120 s). The approval deadline (ms) never exceeds it.
    expect(Number.isSafeInteger(offer.extra.expiresAt)).toBe(true);
    expect(offer.extra.expiresAt).toBeGreaterThanOrEqual(before + 120);
    expect(offer.extra.expiresAt).toBeLessThanOrEqual(Math.floor(clock() / 1000) + 120);
    expect(offer.extra.expiresAt).toBeLessThan(order.expiresAt);
    expect(q.approval.deadlineMs).toBeLessThanOrEqual(offer.extra.expiresAt * 1000);
    expect(q.sourceRail).toBe("subetha-exact");
    // The document as `POST /v1/private/quotes` returns it. The owner key of the recording is replaced: it is a bearer of that quote.
    const body = privateQuoteBody(q, EXACT_PROFILE, "https://router.invalid") as Record<string, unknown> & { source: Record<string, unknown>; disclosures: Record<string, unknown> };
    expect(body.source).toMatchObject({ rail: "subetha-exact", amount: "11000", asset: ZUSDC, decimals: 6, network: NETWORK, payTo: offer.payTo, expiresAt: offer.extra.expiresAt });
    expect(body.disclosures).toMatchObject({ fundsMoveOnCredential: false, privatePurchase: true });
    recording("private-quote.json", { ...body, ownerKey: "fixture-owner-key-not-a-secret-0000000000000" });
    // Nothing was paid and nothing was journaled by a quote.
    expect(rows()).toEqual([]);
    expect([calls("verify"), calls("bind"), calls("submit")]).toEqual([0, 0, 0]);
  });

  test("an ordinary (non-private) quote on the profile is refused before any I/O", async () => {
    expect(await core.quote({ principalId: "alice", requestId: "r-plain", routeId: EXACT_ID, upstream: { url: "https://test-server.io/select" }, source: "alice" })).toMatchObject({ ok: false, code: "private_only_profile" });
    expect(calls("create")).toBe(0);
  });

  test("the Coordinator failing at quote time is a clean refusal (source_offer_unavailable), not a crash; the next quote works", async () => {
    fixture.setMode("create", "paused");
    const refused = await core.privateQuote({ principalId: "alice", requestId: "r-down", profileId: EXACT_ID, intentB64: envelope().b64 });
    expect(refused).toMatchObject({ ok: false, code: "source_offer_unavailable" });
    fixture.setMode("create", "raw", { status: 401, headers: {}, body: JSON.stringify({ error: "unauthorized" }) });
    expect(await core.privateQuote({ principalId: "alice", requestId: "r-401", profileId: EXACT_ID, intentB64: envelope().b64 })).toMatchObject({ ok: false, code: "source_offer_refused", reason: "unauthorized" });
    expect(rows()).toEqual([]);
    fixture.setMode("create", "ok");
    expect((await quote("r-up")).quoteId).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe("purchase: one payment, one order, one issuance", () => {
  test("happy path: verify → bind → one submission → reconcile; payer and identity on the settle row; release before the reservation; complete after delivered_private", async () => {
    const env = envelope();
    const q = await quote("r-ok", EXACT_ID, "alice", env.b64);
    const credential = await sign(q.source.offer);
    const result = await buy(q, "r-ok", credential);
    expect(result, JSON.stringify(result)).toMatchObject({ status: "awaiting_session" });
    expect([calls("verify"), calls("bind"), calls("submit"), calls("release")]).toEqual([1, 1, 1, 1]);
    const settled = rows().find((row) => row.event === "source_settled")!;
    // The issuance identity is the authorization nonce = the order id = the quote id; the payer is the EIP-3009 `from`.
    expect(settled.patch).toMatchObject({ eventId: q.quoteId, payer: payer.address });
    expect(settled.patch["txRef"]).toMatch(/^0x[0-9a-f]{64}$/);
    expect(events(q.paymentId).slice(0, 6)).toEqual(["created", "source_pending", "source_settled", "source_released", "private_issuance_reserved", "private_released"]);
    const reserved = rows().find((row) => row.event === "private_issuance_reserved")!;
    expect(reserved.patch["inboundIdentity"]).toBe(`subetha-exact|${NETWORK}|${String(settled.patch["txRef"])}|${q.quoteId}`);
    // The facts read (witness) sees the payer.
    const facts = core.privateFacts(q.paymentId, "alice", q.ownerKey);
    expect(facts.ok && facts.facts.payer).toBe(payer.address);
    // Session, attest, then the completion report to the Coordinator.
    await waitFor(() => core.status(q.paymentId, "alice", q.ownerKey)?.status === "attesting");
    expect(calls("complete")).toBe(0);
    expect(await core.privateAttest(q.paymentId, "alice", q.ownerKey, bundleFor(env.order))).toEqual({ ok: true, status: "delivered_private" });
    await waitFor(() => events(q.paymentId).includes("source_completed"));
    expect(rows().find((row) => row.event === "source_completed")!.patch).toEqual({ outcome: "delivered" });
    expect(fixture.orders.get(q.quoteId)!.release?.completed?.outcome).toBe("delivered");
    expect(rail.issueCalls).toBe(1);
    // Presenting the same credential again is the current terminal state: no second verify, bind, submission or issuance.
    expect(await buy(q, "r-ok", credential)).toMatchObject({ status: "delivered_private" });
    expect([calls("verify"), calls("bind"), calls("submit"), rail.issueCalls]).toEqual([1, 1, 1, 1]);
  });

  test("replay: an authorization signed for one quote is refused for another quote, another profile and another principal, before anything is verified or written", async () => {
    const first = await quote("r-a");
    const credential = await sign(first.source.offer);
    const second = await quote("r-b");
    // Another quote of the same profile: as signed (nonce of the first order), and re-wrapped around the second offer.
    expect(await buy(second, "r-b", credential)).toMatchObject({ status: "rejected", code: "nonce_mismatch" });
    const rewrapped = { ...credential, accepted: second.source.offer, payload: { ...credential.payload, challengeNonce: second.source.offer.extra.challengeNonce } } as PaymentCredential;
    expect(await buy(second, "r-b", rewrapped)).toMatchObject({ status: "rejected", code: "nonce_mismatch" });
    // Another profile (the x402 one).
    const onX402 = await quote("r-c", X402_ID);
    expect(await buy(onX402, "r-c", credential)).toMatchObject({ status: "rejected", code: "nonce_mismatch" });
    expect(await buy(onX402, "r-c", { ...credential, accepted: onX402.source.offer, payload: { ...credential.payload, challengeNonce: onX402.source.offer.extra.challengeNonce } } as PaymentCredential)).toMatchObject({ status: "awaiting_session" });
    // ^ the x402 profile's own synthetic rail accepted its own offer and nonce: it settled on ITS rail (not the Coordinator), which is that profile's unchanged behaviour.
    expect(x402.settleCalls).toBe(1);
    // Another principal: its own quote refuses the credential; the first principal's quote is not reachable for it.
    const bobs = await quote("r-d", EXACT_ID, "bob");
    expect(await buy(bobs, "r-d", credential, "bob")).toMatchObject({ status: "rejected", code: "nonce_mismatch" });
    expect(await core.purchase({ principalId: "bob", requestId: "r-a", quoteId: first.quoteId, approval: first.quoteId, credential, ownerKey: first.ownerKey })).not.toMatchObject({ status: "awaiting_session" });
    // The Coordinator saw none of it and the zUSDC orders have no journal row.
    expect([calls("verify"), calls("bind"), calls("submit")]).toEqual([0, 0, 0]);
    expect(rows().filter((row) => row.paymentId !== onX402.paymentId)).toEqual([]);
    // The first quote is still payable once with its own credential.
    expect(await buy(first, "r-a", credential)).toMatchObject({ status: "awaiting_session" });
    expect([calls("bind"), calls("submit")]).toEqual([1, 1]);
  });

  test("wrong asset, wrong recipient, wrong amount, a validity beyond the offer: refused at preflight (no verify, nothing written)", async () => {
    const q = await quote("r-wrong");
    const offer = q.source.offer;
    const good = await sign(offer);
    const signedFor = async (patch: Partial<InboundOffer>): Promise<PaymentCredential> => ({ ...(await sign({ ...offer, ...patch })), accepted: offer });
    const cases: [string, PaymentCredential, string][] = [
      ["asset in the echoed offer", { ...good, accepted: { ...offer, asset: USDC } }, "offer_mismatch"],
      ["recipient in the echoed offer", { ...good, accepted: { ...offer, payTo: other.address } }, "offer_mismatch"],
      ["amount in the echoed offer", { ...good, accepted: { ...offer, amount: "1" } }, "offer_mismatch"],
      ["signed for another recipient", await signedFor({ payTo: other.address }), "credential_mismatch"],
      ["signed for another amount", await signedFor({ amount: "10999" }), "credential_mismatch"],
      ["signed beyond the offer's expiry", await signedFor({ extra: { ...offer.extra, expiresAt: offer.extra.expiresAt + 1 } }), "credential_mismatch"],
      ["signed for another nonce", await signedFor({ extra: { ...offer.extra, challengeNonce: `0x${"5a".repeat(32)}` } }), "nonce_mismatch"],
    ];
    for (const [name, credential, code] of cases) expect(await buy(q, "r-wrong", credential), name).toMatchObject({ status: "rejected", code });
    expect([calls("verify"), calls("bind"), calls("submit")]).toEqual([0, 0, 0]);
    expect(rows()).toEqual([]);
    // Signed for the right terms but with another token's domain (the asset the signature covers is wrong): the Coordinator's verify refuses, nothing is settled.
    const wrongDomain = { ...(await sign({ ...offer, asset: USDC })), accepted: offer } as PaymentCredential;
    expect(await buy(q, "r-wrong", wrongDomain)).toMatchObject({ status: "awaiting_payment", code: "verify_failed" });
    expect([calls("bind"), calls("submit")]).toEqual([0, 0]);
    expect(rows()).toEqual([]);
  });

  test("expired order: after the offer's expiry the purchase is refused (the quote is gone; the adapter says offer_expired) and nothing is sent", async () => {
    const q = await quote("r-late");
    const credential = await sign(q.source.offer);
    skewMs = 121_000;
    expect(adapter.preflight(q.source.offer, credential, clock())).toEqual({ ok: false, reason: "offer_expired" });
    // The approval deadline never exceeds the offer's expiry, so the core refuses first: the quote has lapsed (`approval_expired`, or `unknown_quote` once the ledger dropped it).
    const late = await buy(q, "r-late", credential);
    expect(late.status).toBe("rejected");
    expect(["approval_expired", "unknown_quote"]).toContain(late.code);
    expect([calls("verify"), calls("bind"), calls("submit")]).toEqual([0, 0, 0]);
    expect(rows()).toEqual([]);
  });
});

describe("failures: unknown stays unknown", () => {
  test("Coordinator down at verify: nothing is promoted, nothing is sent, the same quote can still be paid", async () => {
    const q = await quote("r-verify");
    const credential = await sign(q.source.offer);
    fixture.setMode("verify", "raw", { status: 500, headers: {}, body: JSON.stringify({ error: "internal" }) });
    expect(await buy(q, "r-verify", credential)).toMatchObject({ status: "awaiting_payment", code: "verify_failed" });
    fixture.setMode("verify", "invalid");
    expect(await buy(q, "r-verify", credential)).toMatchObject({ status: "awaiting_payment", code: "verify_failed" });
    expect([calls("bind"), calls("submit")]).toEqual([0, 0]);
    expect(rows()).toEqual([]);
    fixture.setMode("verify", "ok");
    expect(await buy(q, "r-verify", credential)).toMatchObject({ status: "awaiting_session" });
  });

  test.each<[string, FixtureRoute, string, number]>([
    ["bind fails", "bind", "error", 0],
    ["the settle facilitator refuses", "submit", "refused", 1],
    ["the settle facilitator does not answer", "submit", "timeout", 1],
    ["reconcile fails after the submission", "reconcile", "error", 1],
  ])("%s: a durable unknown with mayStillSettleUntil, never \"not sent\", never retried", async (_name, route, mode, submissions) => {
    const q = await quote("r-unknown");
    const credential = await sign(q.source.offer);
    fixture.setMode(route, mode);
    const result = await buy(q, "r-unknown", credential);
    expect(result, JSON.stringify(result)).toMatchObject({ status: "unknown" });
    expect(events(q.paymentId)).toEqual(["created", "source_pending", "unknown"]);
    const last = rows().at(-1)!;
    expect(last.patch["outcome"]).toBe("none");
    expect(last.patch["mayStillSettleUntil"]).toBe(q.source.offer.extra.expiresAt);
    expect(JSON.stringify(rows())).not.toContain("not_sent");
    expect(calls("submit")).toBe(submissions);
    expect(rail.issueCalls).toBe(0);
    // A repeated purchase (the Coordinator working again) answers the recorded state: no second bind or submission, no issuance.
    fixture.setMode(route, route === "submit" ? "accepted" : "ok");
    const [binds, submits] = [calls("bind"), calls("submit")];
    expect(await buy(q, "r-unknown", credential)).toMatchObject({ status: "unknown" });
    expect([calls("bind"), calls("submit"), rail.issueCalls]).toEqual([binds, submits, 0]);
    expect(core.status(q.paymentId, "alice", q.ownerKey)?.status).toBe("unknown");
  });

  test.each<[string, string, string]>([
    ["refused", "incident", "source_release_refused"],
    ["unknown (no answer)", "timeout", "source_release_unknown"],
  ])("release %s: paid, not delivered, nothing issued, no reservation", async (_name, mode, reason) => {
    const q = await quote("r-release");
    fixture.setMode("release", mode);
    const result = await buy(q, "r-release", await sign(q.source.offer));
    expect(result, JSON.stringify(result)).toMatchObject({ status: "paid_data_unavailable", terminalReason: reason });
    expect(events(q.paymentId)).toEqual(["created", "source_pending", "source_settled", "paid_undelivered"]);
    expect(rail.issueCalls).toBe(0);
    // No release ticket exists, so there is nothing a completion report could name.
    expect(calls("complete")).toBe(0);
  });

  test("released, then not issued (the upstream offer changed): paid_undelivered and `failed` is reported to the Coordinator", async () => {
    const q = await quote("r-changed");
    // The offer is still there for the re-read before settle, and gone for the re-read before issuance.
    const discover = rail.discover.bind(rail);
    let reads = 0;
    rail.discover = async (profileId, target) => ((reads += 1) >= 2 ? { offers: [], challenge: { accepts: [] } } : discover(profileId, target));
    const result = await buy(q, "r-changed", await sign(q.source.offer));
    expect(result, JSON.stringify(result)).toMatchObject({ status: "paid_data_unavailable", terminalReason: "offer_changed" });
    expect(events(q.paymentId)).toEqual(["created", "source_pending", "source_settled", "source_released", "paid_undelivered", "source_completed"]);
    expect(rows().at(-1)!.patch).toEqual({ outcome: "failed" });
    expect(fixture.orders.get(q.quoteId)!.release?.completed?.outcome).toBe("failed");
    expect(rail.issueCalls).toBe(0);
  });

  test.each<[string, (result: SettleResult) => SettleResult]>([
    ["without a payment identity", (result) => (result.outcome === "settled" ? { outcome: "settled", txRef: result.txRef } : result)],
    ["with an identity that is not this quote's order", (result) => (result.outcome === "settled" ? { ...result, eventId: `0x${"77".repeat(32)}` } : result)],
  ])("a settled payment %s is never issued against (private_inbound_identity_missing)", async (_name, rewrite) => {
    const q = await quote("r-identity");
    rewriteSettle = rewrite;
    const result = await buy(q, "r-identity", await sign(q.source.offer));
    expect(result, JSON.stringify(result)).toMatchObject({ status: "paid_data_unavailable", terminalReason: "private_inbound_identity_missing" });
    expect(events(q.paymentId)).not.toContain("private_issuance_reserved");
    expect(rail.issueCalls).toBe(0);
  });
});

describe("the Coordinator's public exact/verify, as the requester may call it (docs/private-subetha-exact-verify-finding.md)", () => {
  test("no token; isValid:true for the quoted order; the one fixed refusal for a recipient that is not an order of this provider; no side effect", async () => {
    const q = await quote("r-pair");
    const offer = q.source.offer;
    const credential = await sign(offer);
    // The body exactly as the Router's adapter sends it (`subetha-exact.ts`: payloadOf, ledgerRequirementsOf).
    const bodyOf = (accepted: InboundOffer, signed: PaymentCredential) => ({
      x402Version: 2,
      paymentPayload: { x402Version: signed.x402Version, scheme: accepted.scheme, network: accepted.network, accepted: signed.accepted, payload: signed.payload },
      paymentRequirements: { scheme: accepted.scheme, network: accepted.network, asset: accepted.asset, amount: accepted.amount, payTo: accepted.payTo, maxTimeoutSeconds: accepted.maxTimeoutSeconds, extra: { name: accepted.extra["name"], version: accepted.extra["version"] } },
    });
    const post = async (providerId: string, body: unknown): Promise<{ status: number; body: unknown }> => {
      const response = await fetch(`${fixture.baseUrl}/p/${providerId}/exact/verify`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error" });
      return { status: response.status, body: await response.json() };
    };
    const request = bodyOf(offer, credential);
    const answer = await post(PROVIDER, request);
    expect(answer).toEqual({ status: 200, body: { isValid: true, payer: payer.address } });
    // A recipient that is no order here (a validly signed authorization to another address), and an unknown provider id: the same fixed body.
    const foreignOffer = { ...offer, payTo: other.address };
    const foreign = bodyOf(foreignOffer, await sign(foreignOffer));
    const refusal = await post(PROVIDER, foreign);
    expect(refusal).toEqual({ status: 200, body: { isValid: false, invalidReason: "invalid_payment" } });
    expect(await post("someone-else", request)).toEqual(refusal);
    // No side effect: the order is untouched, and the Router's purchase afterwards works as if verify had never been called.
    const order = fixture.orders.get(q.quoteId)!;
    expect([order.state, order.exact]).toEqual(["open", undefined]);
    expect(await buy(q, "r-pair", credential)).toMatchObject({ status: "awaiting_session" });
    recording("verify-pair.json", { request: { method: "POST", path: "/p/<providerId>/exact/verify", headers: { "content-type": "application/json" }, body: request }, answer, refusal: { request: { body: foreign }, answer: refusal } });
  });
});

test("the test key and token are not real: nothing in the recordings is a secret", () => {
  for (const name of ["private-quote.json", "verify-pair.json"]) {
    const text = readFileSync(path.join(recordingDir, name), "utf8");
    expect(text).not.toContain(TOKEN);
    expect(text).not.toMatch(/privateKey|Bearer /);
    // No local path either (the recordings are handed to another repository).
    expect(text).not.toContain(path.resolve(import.meta.dirname, "../.."));
  }
});
