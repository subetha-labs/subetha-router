/**
 * 上流が MPP の受け渡しの core の試験の共有の部品（`handover-mpp-*.test.ts` が使う。`docs/handover-mpp-upstream-tasks.md` M-T7a〜M-T7c）。
 *
 * `handover-core-helpers.ts` の harness に、MPP のプロファイル・偽の Tempo の rail・Tempo の予算のバケットを足す。
 * 偽物は rail と時計だけ。store・journal・控え・予算・保管・門は本物。
 */
import { HANDOVER_TEMPO_DEFAULTS, type HandoverMppProfile, type HandoverProfile } from "../../src/config.js";
import { handoverOrderDigestOf } from "../../src/core/handover.js";
import { handoverBindingOf, handoverCreatedPatch } from "../../src/core/store.js";
import type { DestinationOffer, FeeEstimate, UpstreamTarget } from "../../src/ports/outbound.js";
import type { HandoverTempoDiscovery, HandoverTempoRail, PrepareOutcome, PrepareTempoArgs, PreparedTempoTransfer, SignTempoOptions, SignTempoOutcome } from "../../src/ports/handover-outbound.js";
import {
  FakeClock,
  FakeExactInbound,
  FakeX402Inbound,
  HANDOVER_PAY_TO,
  PROVIDER_PAY_TO,
  SRC_NETWORK,
  USDC,
  USDC_PROFILE,
  X402_MAX_TIMEOUT_SECONDS,
  ZUSDC,
  ZUSDC_PROFILE,
  openHarness,
  type Harness,
  type HarnessOptions,
} from "./handover-core-helpers.js";

export const TEMPO_NETWORK = "eip155:42431";
export const PATH_USD = "0x20c0000000000000000000000000000000000000";
export const USDC_MPP_PROFILE_ID = "ho-usdc-mpp";
export const ZUSDC_MPP_PROFILE_ID = "ho-zusdc-mpp";
export const USDC_MPP_ENTRY = "usdc-mpp";
export const ZUSDC_MPP_ENTRY = "zusdc-mpp";

export const USDC_MPP_PROFILE: HandoverMppProfile = {
  profileId: USDC_MPP_PROFILE_ID,
  entry: USDC_MPP_ENTRY,
  pay: "usdc",
  sourceRail: "x402",
  source: { network: SRC_NETWORK, asset: USDC, decimals: 6, payTo: HANDOVER_PAY_TO },
  rail: "mpp",
  destination: { scheme: "tempo/charge", network: TEMPO_NETWORK, asset: PATH_USD, decimals: 6, feeAsset: PATH_USD, maxFee: "5000", feeMargin: 12_000 },
  par: true,
  maxUpstreamAmount: "100000",
  fee: { flat: "1000", bps: 100, min: "1000" },
};

export const ZUSDC_MPP_PROFILE: HandoverMppProfile = {
  profileId: ZUSDC_MPP_PROFILE_ID,
  entry: ZUSDC_MPP_ENTRY,
  pay: "zusdc",
  sourceRail: "subetha-exact",
  source: { network: SRC_NETWORK, asset: ZUSDC, decimals: 6 },
  rail: "mpp",
  destination: { scheme: "tempo/charge", network: TEMPO_NETWORK, asset: PATH_USD, decimals: 6, feeAsset: PATH_USD, maxFee: "5000", feeMargin: 12_000 },
  par: true,
  maxUpstreamAmount: "100000",
  fee: { flat: "1000", bps: 100, min: "1000" },
};

export const ALL_PROFILES: readonly HandoverProfile[] = [USDC_PROFILE, ZUSDC_PROFILE, USDC_MPP_PROFILE, ZUSDC_MPP_PROFILE];

export const MPP_UPSTREAM_OFFER: DestinationOffer = { scheme: "tempo/charge", network: TEMPO_NETWORK, asset: PATH_USD, amount: "10000", payTo: PROVIDER_PAY_TO, extra: { realm: "provider.test" } };

/**
 * 偽の Tempo の rail。呼び出しを数える（「外部接続 0」は回数で見る）。各メソッドは差し替えられる。
 * 既定: `discover` は `offers` を返し、`estimateFee` は `estimate` を返し、`sizeBound` は `size` を返す。`prepare`・`sign` は差し替えが無ければ投げる。
 */
export class FakeTempoRail implements HandoverTempoRail {
  readonly rail = "mpp" as const;
  readonly calls = { discover: 0, estimateFee: 0, sizeBound: 0, prepare: 0, sign: 0 };
  readonly order: string[] = [];
  offers: readonly DestinationOffer[] = [MPP_UPSTREAM_OFFER];
  estimate: FeeEstimate = { gas: "59290", maxFeePerGas: "48000000001", bound: "2846", viaFillTransaction: true };
  size: number | undefined = 1500;
  discoverImpl: ((profileId: string, target: UpstreamTarget) => Promise<HandoverTempoDiscovery>) | undefined;
  estimateImpl: ((profileId: string, offer: DestinationOffer, challenge: unknown) => Promise<FeeEstimate>) | undefined;
  prepareImpl: ((args: PrepareTempoArgs) => Promise<PrepareOutcome>) | undefined;
  signImpl: ((prepared: PreparedTempoTransfer, options: SignTempoOptions) => Promise<SignTempoOutcome>) | undefined;
  /** 最後の `discover` が返した handle（`challenge`）。 */
  lastChallenge: unknown;

  async discover(profileId: string, target: UpstreamTarget): Promise<HandoverTempoDiscovery> {
    this.calls.discover += 1;
    this.order.push("discover");
    if (this.discoverImpl !== undefined) return this.discoverImpl(profileId, target);
    this.lastChallenge = Object.freeze({ handle: this.calls.discover });
    return { offers: this.offers, challenge: this.lastChallenge };
  }

  /** `sizeBound`・`estimateFee` が受けた handle（`discover` が返したものと同じ object か、の検査に使う）。 */
  readonly handles: { readonly method: "sizeBound" | "estimateFee"; readonly challenge: unknown; readonly offer: DestinationOffer }[] = [];

  async estimateFee(profileId: string, offer: DestinationOffer, challenge: unknown): Promise<FeeEstimate> {
    this.calls.estimateFee += 1;
    this.order.push("estimateFee");
    this.handles.push({ method: "estimateFee", challenge, offer });
    if (this.estimateImpl !== undefined) return this.estimateImpl(profileId, offer, challenge);
    return this.estimate;
  }

  sizeBound(_profileId?: string, offer?: DestinationOffer, challenge?: unknown): number | undefined {
    this.calls.sizeBound += 1;
    if (offer !== undefined) this.handles.push({ method: "sizeBound", challenge, offer });
    return this.size;
  }

  async prepare(args: PrepareTempoArgs): Promise<PrepareOutcome> {
    this.calls.prepare += 1;
    this.order.push("prepare");
    if (this.prepareImpl === undefined) throw new Error("fake tempo rail: prepare is not set");
    return this.prepareImpl(args);
  }

  async sign(prepared: PreparedTempoTransfer, options: SignTempoOptions): Promise<SignTempoOutcome> {
    this.calls.sign += 1;
    this.order.push("sign");
    if (this.signImpl === undefined) throw new Error("fake tempo rail: sign is not set");
    return this.signImpl(prepared, options);
  }
}

export interface MppHarness extends Harness {
  readonly tempo: FakeTempoRail;
  /** USDC の MPP の入口の受信 rail。 */
  readonly x402Mpp: FakeX402Inbound;
  /** zUSDC の MPP の入口の受信 rail。 */
  readonly exactMpp: FakeExactInbound;
}

export interface MppHarnessOptions extends HarnessOptions {
  /** `false` なら MPP のプロファイルも rail も渡さない（設定から外した後の再起動）。 */
  readonly withMpp?: boolean;
}

/** MPP のプロファイルを足した harness（`withMpp: false` なら今の x402 だけの構成）。 */
export async function openMppHarness(workDir: string, options: MppHarnessOptions = {}): Promise<MppHarness> {
  const tempo = new FakeTempoRail();
  const x402Mpp = new FakeX402Inbound();
  const clock = options.clock ?? new FakeClock();
  const exactMpp = new FakeExactInbound(clock.now);
  const withMpp = options.withMpp !== false;
  const harness = await openHarness(workDir, {
    ...options,
    clock,
    ...(withMpp
      ? {
          profiles: options.profiles ?? ALL_PROFILES,
          outboundMpp: tempo,
          tempo: options.tempo ?? HANDOVER_TEMPO_DEFAULTS,
        }
      : {}),
    // MPP の入口の受信 rail と予算のバケットは、プロファイルを外した構成でも置いておく（使われない）。
    extraInbound: { [USDC_MPP_PROFILE_ID]: { rail: x402Mpp, maxTimeoutSeconds: X402_MAX_TIMEOUT_SECONDS }, [ZUSDC_MPP_PROFILE_ID]: { rail: exactMpp }, ...options.extraInbound },
    extraBuckets: options.extraBuckets ?? [{ network: TEMPO_NETWORK, asset: PATH_USD, maxTotal: options.maxTotal ?? "1000000", maxPerPurchase: options.maxPerPurchase ?? "200000" }],
  });
  return Object.assign(harness, { tempo, x402Mpp, exactMpp });
}

export const MPP_GEN = "0123456789abcdef0123456789abcdef";
export const MPP_ESTIMATE = { gas: "59290", maxFeePerGas: "48000000001", bound: "2846", atMs: 1_800_000_000_000 };

/**
 * 上流が MPP の注文の `created` 行（core の注文の作成が書くのと同じ形）。core の注文の作成を通さずに、既にある MPP の注文を置くための部品。
 * `quoteId` は `n` で分ける。
 */
export function mppCreatedPatch(args: {
  readonly n: number;
  readonly principalId: string;
  readonly order: string;
  readonly url: string;
  readonly acceptBy: number;
  readonly issueBy: number;
  readonly termsFingerprint: string;
  readonly entry?: string;
  readonly profileId?: string;
  readonly pay?: "usdc" | "zusdc";
}): Record<string, unknown> {
  const orderDigest = handoverOrderDigestOf(args.principalId, args.order);
  if (orderDigest === undefined) throw new Error("invalid order value");
  const profileId = args.profileId ?? USDC_MPP_PROFILE_ID;
  const pay = args.pay ?? "usdc";
  const quoteId = `0xho-mpp-quote-${String(args.n)}`;
  return handoverCreatedPatch({
    quoteId,
    principalId: args.principalId,
    requestId: `ho:${orderDigest}:${MPP_GEN}`,
    source: {
      amount: "13000",
      asset: pay === "usdc" ? USDC : ZUSDC,
      network: SRC_NETWORK,
      offer: {
        scheme: "exact",
        network: SRC_NETWORK,
        asset: pay === "usdc" ? USDC : ZUSDC,
        amount: "13000",
        payTo: HANDOVER_PAY_TO,
        maxTimeoutSeconds: X402_MAX_TIMEOUT_SECONDS,
        extra: { entry: "handover", challengeNonce: quoteId, expiresAt: Math.floor(args.acceptBy / 1000) + X402_MAX_TIMEOUT_SECONDS, routeBinding: handoverBindingOf(profileId, args.url, orderDigest, MPP_GEN) },
      } as never,
    },
    destination: { quoted: MPP_UPSTREAM_OFFER.amount, asset: PATH_USD, network: TEMPO_NETWORK },
    quoteFingerprint: `sha256:${"0".repeat(64)}`,
    approvalDeadlineMs: args.acceptBy,
    handover: {
      orderDigest,
      pay,
      entry: args.entry ?? USDC_MPP_ENTRY,
      rail: "mpp",
      profileId,
      url: args.url,
      gen: MPP_GEN,
      upstreamOffer: MPP_UPSTREAM_OFFER,
      pricing: { upstreamAmount: "10000", converted: "10000", fee: "3000", total: "13000", maxFee: "3000", estimate: MPP_ESTIMATE },
      acceptBy: args.acceptBy,
      issueBy: args.issueBy,
      termsFingerprint: args.termsFingerprint,
    },
  }) as Record<string, unknown>;
}
