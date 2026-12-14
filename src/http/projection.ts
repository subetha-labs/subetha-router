/**
 * 公開射影（設計 §7）。固定のフィールドだけを組み立て、journal の生レコード・
 * 上流 URL・principal トークン・内部ヘッダ・例外文字列は決して載せない。
 */

import { canonicalPathOf, type DynamicProfile, type RouteConfig, type RouterConfig, usesGasIndexedFee } from "../config.js";
import type { HandoverDescription } from "../core/handover-types.js";
import type { PrivateQuoteDocument, Projection, QuoteDocument } from "../core/orchestrator.js";
import type { InboundOffer } from "../ports/inbound.js";
import { roundingOf, type ExactPriceRecord } from "../shared/exact-pricing.js";
import { networkFamilyOf } from "../shared/networks.js";

export function canonicalUrlOf(canonicalBaseUrl: string, route: RouteConfig): string {
  return `${canonicalBaseUrl}${route.canonicalPath}`;
}

/** R1 の動的プロファイルの一覧（設計 §1.1・§2.1）。呼び出し側が「自分の払えるレールのプロファイル」を選ぶための欄だけ。 */
export function dynamicListingOf(config: RouterConfig): Record<string, unknown> | undefined {
  const dynamic = config.dynamic;
  if (dynamic === undefined) {
    return undefined;
  }
  return {
    enabled: dynamic.enabled,
    profiles: Object.values(dynamic.profiles).map((profile) => ({
      profileId: profile.profileId,
      // 受取先（Router の受取 owner／アドレス）も一覧に出す（AC-6。呼び出し側が quote の前に相手を確かめられる）。
      // `subetha-exact` 受信は受取先を出さない（注文ごとに Coordinator が決める。設定の `source.payTo` は使わない飾り。`docs/private-subetha-exact-design.md` §2）。
      source: { rail: profile.sourceRail, network: profile.source.network, asset: profile.source.asset, decimals: profile.source.decimals, ...(profile.sourceRail === "subetha-exact" ? {} : { payTo: profile.source.payTo }) },
      destination: { rail: profile.rail, scheme: profile.destination.scheme, network: profile.destination.network, asset: profile.destination.asset, decimals: profile.destination.decimals },
      maxUpstreamAmount: profile.maxUpstreamAmount,
      fee: { ...profile.fee },
      // gas-indexed の手数料は Tempo 宛の MPP だけ（Solana 宛の MPP は cap を持たない。`docs/mpp-solana-design.md` §1.4）。
      ...(usesGasIndexedFee(profile) ? { feePolicy: { kind: "gas-indexed", feeMargin: profile.destination.feeMargin, maxFeeCeiling: profile.destination.maxFee } } : {}),
      disclosures: dynamicDisclosuresOf(profile.sourceRail === "mpp" || profile.sourceRail === "subetha", usesGasIndexedFee(profile)),
    })),
  };
}

/**
 * R1 の credential handover の 1 項目（`docs/credential-handover-design.md` §9）。中身は core の説明（`describe()`）の写しで、説明の応答
 * （`GET <base>/x402/v1/handover`）と同じ値。注文も offer も作らない。
 */
export function handoverListingOf(description: HandoverDescription, canonicalBaseUrl: string): Record<string, unknown> {
  return {
    description: { url: `${canonicalBaseUrl}/x402/v1/handover`, method: "GET" },
    acceptSeconds: description.acceptSeconds,
    issueGraceMs: description.issueGraceMs,
    minCredentialLifetimeMs: description.minCredentialLifetimeMs,
    profiles: description.profiles.map((profile) => ({
      pay: profile.pay,
      profileId: profile.profileId,
      // 注文の値と上流の URL は買い手がこの後ろに足す（`<url>/{order}/{target}`）。
      resource: { url: profile.resourceUrl, method: "GET" },
      source: { rail: profile.sourceRail, network: profile.source.network, asset: profile.source.asset, decimals: profile.source.decimals },
      destination: { scheme: profile.destination.scheme, network: profile.destination.network, asset: profile.destination.asset, decimals: profile.destination.decimals },
      maxUpstreamAmount: profile.maxUpstreamAmount,
      fee: { flat: profile.fee.flat, bps: profile.fee.bps, min: profile.fee.min },
      disclosures: profile.disclosures.map((disclosure) => ({ id: disclosure.id, text: disclosure.text })),
    })),
  };
}

/**
 * R1: allowlist の `routeId`・canonical URL・資産メタのみ（上流 URL は返さない）。動的プロファイルの一覧は `dynamic` に（設定にあるときだけ）。
 * `handover`（credential handover の core があるときだけ渡す）が無ければ、本文は今までと byte 単位で同じ。
 */
export function routeListBody(config: RouterConfig, canonicalBaseUrl: string, x402EntryBaseUrl?: string, handover?: HandoverDescription): unknown {
  const dynamic = dynamicListingOf(config);
  return {
    ...(dynamic === undefined
      ? {}
      : {
          dynamic: {
            ...dynamic,
            profiles: (dynamic["profiles"] as Record<string, unknown>[]).map((profile) => ({
              ...profile,
              resource: { url: `${canonicalBaseUrl}${canonicalPathOf(profile["profileId"] as string)}`, method: "GET" },
            })),
          },
        }),
    routes: Object.values(config.routes).map((route) => ({
      routeId: route.routeId,
      resource: { url: canonicalUrlOf(canonicalBaseUrl, route), method: "GET" },
      // 標準の x402 クライアント用の入口（`docs/x402-standard-entry-design.md` §8）。対象の route にだけ足す。
      ...(route.sourceRail === "subetha-exact" ? { x402Url: `${x402EntryBaseUrl ?? canonicalBaseUrl}/x402/v1/routes/${encodeURIComponent(route.routeId)}/resource` } : {}),
      // 上限付きの実証の route（`offerCap` を持つ route だけ。`docs/hosted-exact-enable-design.md` §7.1）: 上限があることと、新しい offer を受けているか。
      ...(route.offerCap === undefined ? {} : { demonstration: { capped: true, acceptingNewOffers: route.offerCap.maxCommitted > 0 } }),
      // 式の価格の route（`docs/exact-pricing-design.md` §8）: `source.amount` は上限で、実際の額は quote か 402 で決まる。費用の値は出さない。
      ...(route.pricing === undefined ? {} : { pricing: { kind: route.pricing.kind, maxAmount: route.pricing.maxAmount, amountIs: "per_quote" } }),
      source: {
        amount: route.source.amount,
        asset: route.source.asset,
        decimals: route.source.decimals,
        network: route.source.network,
        // x402／mpp 受信の受取先（subetha 受信は facilitator が決めるので無い）。
        ...(route.source.payTo === undefined ? {} : { payTo: route.source.payTo }),
        // 受信レールと offer の scheme（加算。payer の `find_routes` が Solana の x402 と MPP を区別するため。`docs/payer-rails-design.md` FR-R13）。
        // `subetha` 受信は `sourceRail` を**明示**した route だけ出す（`docs/subetha-hosted-inbound-design.md` §4.2）。未指定（既定）の route は今までどおり出さない。
        ...sourceRailListingOf(route),
      },
      destination: {
        rail: route.rail ?? route.destination.scheme,
        scheme: route.destination.scheme,
        network: route.destination.network,
        asset: route.destination.asset,
      },
    })),
    ...(handover === undefined ? {} : { handover: handoverListingOf(handover, canonicalBaseUrl) }),
    // 返金の方針（`docs/refund-requirements.md` FR-R8・FR-R9）。`manual` の配備だけ。無指定・`none` の一覧は byte 単位で今までと同じ。
    // 上流が MPP の入口がある配備だけ、その入口が対象外であることを 1 文足す（無い配備の文は今までと同じ）。
    ...(config.refunds?.policy === "manual"
      ? { refunds: refundPolicyListingOf(config.refunds.contact ?? "", handover?.profiles.some((profile) => profile.upstreamRail === "mpp") === true) }
      : {}),
  };
}

/**
 * 返金の方針の案内（固定の文。`manual` の配備の一覧に出す）。見積もりごとの `disclosures` の `refundOnFailure: false` は
 * 「上流に払ったうえでデータが返らなかった場合」のことで、この方針でも変わらない。
 */
export const REFUND_POLICY_TERMS: readonly string[] = Object.freeze([
  "If the Router paid the upstream and no usable data came back, nothing is refunded.",
  "If the Router did not pay the upstream after your payment settled, the operator refunds the full amount by hand after checking the chain. This is not automatic and takes time.",
  "With credential handover, nothing is refunded while a credential issued for your payment can still be used, or after it was used.",
  "A refund is not a guarantee: a payment that cannot be confirmed on chain is not refunded.",
  "Refunds go only to the address the payment was taken from.",
  "Payments in zUSDC and private purchases are not covered.",
  "The statuses paid_data_unavailable, unknown and awaiting_payment are not proof that nothing was paid.",
]);

/**
 * 上流が MPP の入口（署名を返す形）がある配備だけ、上の文に足す 1 文（`docs/handover-mpp-upstream-design.md` §7、要件 FR-M15）。
 * その入口では手作業の返金を約束しない（入口の開示の `no_refund_mpp` と同じ向き）。
 */
export const REFUND_POLICY_MPP_HANDOVER_TERM = "Credential handover entries whose upstream is MPP are not covered: nothing is refunded there, whether or not the credential was used.";

export function refundPolicyListingOf(contact: string, mppHandover = false): Record<string, unknown> {
  return {
    policy: "manual",
    contact,
    /** 申告のときに伝えるもの（FR-R8）。 */
    claimWith: ["paymentId", "inbound transaction", "sender address"],
    claimWithinDays: 90,
    terms: mppHandover ? [...REFUND_POLICY_TERMS, REFUND_POLICY_MPP_HANDOVER_TERM] : REFUND_POLICY_TERMS,
  };
}

/**
 * 静的 route の受信レールと scheme（x402 → `exact`、mpp → network の family で `tempo/charge` / `solana/charge`、明示の subetha → `subetha-zerc20`、
 * `subetha-exact` → `exact` + `fundsMoveOnCredential: false`（要件 FR-10.2。この rail だけ 3 欄目を足す）。
 */
export function sourceRailListingOf(route: RouteConfig): { rail: "x402" | "mpp" | "subetha" | "subetha-exact"; scheme: "exact" | "tempo/charge" | "solana/charge" | "subetha-zerc20"; fundsMoveOnCredential?: false } | Record<string, never> {
  if (route.sourceRail === "x402") return { rail: "x402", scheme: "exact" };
  if (route.sourceRail === "mpp") return { rail: "mpp", scheme: networkFamilyOf(route.source.network) === "svm" ? "solana/charge" : "tempo/charge" };
  if (route.sourceRail === "subetha") return { rail: "subetha", scheme: "subetha-zerc20" };
  if (route.sourceRail === "subetha-exact") return { rail: "subetha-exact", scheme: "exact", fundsMoveOnCredential: false };
  return {};
}

/** 式の価格の内訳（承認対象。額は受け取りの資産の base units）。`issuedAtMs` は内部の記録なので出さない。 */
function pricingBody(price: ExactPriceRecord): Record<string, unknown> {
  return { kind: price.kind, upstream: price.upstream, settle: price.settle, withdraw: price.withdraw, take: price.take, share: price.share, rounding: roundingOf(price), total: price.total, costsAtMs: price.costsAtMs };
}

/** R2: quote 文書（`quoteId` は受信 offer の idempotency key）。 */
export function quoteBody(
  quote: QuoteDocument,
  route: RouteConfig,
  canonicalBaseUrl: string,
): unknown {
  // 閉じた quote（FR-4.5、全 rail）: 署名の対象（offer・payTo・expiresAt）を出さない。`closed`・`status`・id・approval は出す。
  const closed = quote.closed === true;
  return {
    quoteId: quote.quoteId,
    paymentId: quote.paymentId,
    routeId: quote.routeId,
    ...(closed ? { closed: true, status: quote.status } : {}),
    resource: { url: canonicalUrlOf(canonicalBaseUrl, route), method: "GET" },
    source: {
      // 実レールを名乗る。**既定は `subetha`**（`sourceRail` 未指定の既存 route を壊さない）。
      rail: route.sourceRail ?? "subetha",
      amount: quote.source.amount,
      asset: quote.source.asset,
      decimals: route.source.decimals,
      network: quote.source.network,
      ...(closed ? {} : { payTo: quote.source.offer.payTo, expiresAt: quote.source.offer.extra.expiresAt, offer: quote.source.offer }),
    },
    ...(quote.source.pricing === undefined ? {} : { pricing: pricingBody(quote.source.pricing) }),
    destination: {
      rail: route.rail ?? route.destination.scheme,
      quoted: quote.destination.quoted,
      asset: quote.destination.asset,
      network: quote.destination.network,
      quoteFingerprint: quote.destination.quoteFingerprint,
      // H-1（要件 FR-A14）: 静的 route の宛先は運用者が固定している。承認の記録に写せるように受取先と桁を**加える**（動的と同じ欄名）。
      payTo: route.destination.payTo,
      ...(route.destination.decimals === undefined ? {} : { decimals: route.destination.decimals }),
    },
    approval: {
      required: true,
      boundTo: quote.approval.boundTo,
      deadlineMs: quote.approval.deadlineMs,
    },
  };
}

/**
 * 動的 quote の応答で開示する前提（設計 §8）。固定値。`gasIndexedFee`（MPP 送信）では、quote の手数料は quote 時のガス代の見積りから決まり、
 * settle の後・署名の前に単価が上がっていれば Router は止める（返金しない。`docs/dynamic-gas-fee-design.md` §1.4・§4）。
 */
export function dynamicDisclosuresOf(fundsMoveOnCredential: boolean, gasIndexedFee = false): Record<string, unknown> {
  return {
    destinationVerifiedByOperator: false,
    refundOnFailure: false,
    fundsMoveOnCredential,
    ...(fundsMoveOnCredential
      ? {
          routerMayRejectAfterFundsMoved: [
            "expired",
            "upstream_changed",
            "dynamic_disabled",
            "budget_exhausted",
            "operator_funds_unavailable",
            ...(gasIndexedFee ? ["fee_too_high", "fee_estimate_unavailable"] : []),
          ],
        }
      : {}),
    ...(gasIndexedFee ? { feeEstimateIsNotADeliveryGuarantee: true, routerMayRejectAfterSettle: ["fee_too_high"] } : {}),
    awaitingPaymentDoesNotMeanUnpaid: fundsMoveOnCredential,
    unsupportedResponseIsPaidWithoutData: true,
    supportedResponse: "application/json object, <= 256 KiB",
  };
}

/**
 * R2: 動的 quote の文書（設計 §8）。静的の文書に `upstream`・`pricing`・`disclosures`・`ownerKey` を足し、
 * 受信・送信の `decimals`・`payTo` はプロファイルから。**`ownerKey` はこの応答にしか載らない。**
 */
export function dynamicQuoteBody(quote: QuoteDocument, profile: DynamicProfile, canonicalBaseUrl: string): unknown {
  const fundsMoveOnCredential = quote.dynamic?.fundsMoveOnCredential === true;
  const pricing = quote.dynamic?.pricing;
  return {
    quoteId: quote.quoteId,
    paymentId: quote.paymentId,
    routeId: quote.routeId,
    resource: { url: `${canonicalBaseUrl}${canonicalPathOf(profile.profileId)}`, method: "GET" },
    upstream: quote.upstream,
    source: {
      rail: profile.sourceRail,
      amount: quote.source.amount,
      asset: quote.source.asset,
      decimals: profile.source.decimals,
      network: quote.source.network,
      payTo: quote.source.offer.payTo,
      expiresAt: quote.source.offer.extra.expiresAt,
      offer: quote.source.offer,
    },
    destination: {
      rail: profile.rail,
      quoted: quote.destination.quoted,
      asset: quote.destination.asset,
      decimals: profile.destination.decimals,
      network: quote.destination.network,
      payTo: quote.destination.payTo,
      quoteFingerprint: quote.destination.quoteFingerprint,
    },
    pricing: { ...pricing, sourceDecimals: profile.source.decimals, destinationDecimals: profile.destination.decimals },
    disclosures: dynamicDisclosuresOf(fundsMoveOnCredential, usesGasIndexedFee(profile)),
    approval: { required: true, boundTo: quote.approval.boundTo, deadlineMs: quote.approval.deadlineMs },
    ownerKey: quote.ownerKey,
  };
}

/**
 * 秘匿 quote の文書（`docs/zktls-router-design.md` §2・§2.1・§8.1）。動的の文書を継承せず**明示的に**組む: `resource` は秘匿購入の口（`POST <base>/v1/private/purchases`）、
 * `upstream` 欄は無い（探りの要求は承認対象ではない）。`ownerKey` はこの応答にしか載らない。
 */
export function privateQuoteBody(quote: PrivateQuoteDocument, profile: DynamicProfile, canonicalBaseUrl: string): unknown {
  return {
    quoteId: quote.quoteId,
    paymentId: quote.paymentId,
    routeId: quote.routeId,
    resource: { url: `${canonicalBaseUrl}/v1/private/purchases`, method: "POST" },
    source: {
      rail: profile.sourceRail,
      amount: quote.source.amount,
      asset: quote.source.asset,
      decimals: profile.source.decimals,
      network: quote.source.network,
      payTo: quote.source.offer.payTo,
      expiresAt: quote.source.offer.extra.expiresAt,
      offer: quote.source.offer,
    },
    destination: {
      rail: profile.rail,
      quoted: quote.destination.quoted,
      asset: quote.destination.asset,
      decimals: profile.destination.decimals,
      network: quote.destination.network,
      payTo: quote.destination.payTo,
      quoteFingerprint: quote.destination.quoteFingerprint,
    },
    pricing: { ...quote.pricing, sourceDecimals: profile.source.decimals, destinationDecimals: profile.destination.decimals },
    // 受信で資金が動く時点: x402 は purchase（Router の settle）、SubEtha（burn-sale）は credential を作る前の burn（v1.3 FR-V5）。
    disclosures: { ...dynamicDisclosuresOf(profile.sourceRail === "subetha", usesGasIndexedFee(profile)), privatePurchase: true, routerSeesRequestBody: false, routerSeesResponseBody: false },
    private: quote.private,
    approval: { required: true, boundTo: quote.approval.boundTo, deadlineMs: quote.approval.deadlineMs },
    ownerKey: quote.ownerKey,
  };
}

/**
 * R3 の 402。既存 quote があればその発行 offer をそのまま再提示し、無ければ
 * 「R2 で quote を取得せよ」という指示（`quoteUrl` と `routeId` のみ）を返す。
 * どちらも新しい quote・intent・孤児レコードを作らない。
 */
export function paymentRequiredBody(
  routeId: string,
  quoteUrl: string,
  offer: InboundOffer | undefined,
  error: string,
): unknown {
  return {
    x402Version: 2,
    error,
    routeId,
    quoteUrl,
    accepts: offer === undefined ? [] : [offer],
  };
}

/** R4: 固定の公開射影。`result` は `delivered` のときだけ現れる。 */
export function projectionBody(projection: Projection): unknown {
  return {
    paymentId: projection.paymentId,
    routeId: projection.routeId,
    status: projection.status,
    source: {
      amount: projection.source.amount,
      asset: projection.source.asset,
      network: projection.source.network,
      ...(projection.source.txRef === undefined ? {} : { txRef: projection.source.txRef }),
      // 「払われたかもしれない」（`docs/subetha-exact-inbound-design.md` §4.2、要件 FR-4.4）。出すときは常に組で。持たない rail の射影は不変。
      ...(projection.source.mayStillSettleUntil === undefined ? {} : { mayStillSettleUntil: projection.source.mayStillSettleUntil, awaitingPaymentDoesNotMeanUnpaid: true }),
    },
    destination: {
      quoted: projection.destination.quoted,
      asset: projection.destination.asset,
      network: projection.destination.network,
      attempt: projection.destination.attempt,
      outcome: projection.destination.outcome,
      ...(projection.destination.txRef === undefined
        ? {}
        : { txRef: projection.destination.txRef }),
      ...(projection.destination.receiptRef === undefined
        ? {}
        : { receiptRef: projection.destination.receiptRef }),
    },
    quoteFingerprint: projection.quoteFingerprint,
    ...(projection.terminalReason === undefined
      ? {}
      : { terminalReason: projection.terminalReason }),
    updatedAt: projection.updatedAt,
    ...(projection.status === "delivered" && projection.result !== undefined
      ? { result: projection.result }
      : {}),
    // 動的購入だけ。昇格前の `awaiting_payment` は、MPP 受信では「未払い」を意味しない（設計 §6.3・§8）。
    ...(projection.upstream === undefined || projection.dynamic === undefined
      ? {}
      : {
          upstream: projection.upstream,
          dynamic: {
            profileId: projection.dynamic.profileId,
            pricing: projection.dynamic.pricing,
            promoted: projection.dynamic.promoted,
            fundsMoveOnCredential: projection.dynamic.fundsMoveOnCredential,
            awaitingPaymentDoesNotMeanUnpaid: projection.dynamic.fundsMoveOnCredential && projection.status === "awaiting_payment",
          },
        }),
    // 秘匿購入だけ（`docs/zktls-router-design.md` §7.3）。値・record 本体・封筒は core の射影に無い。
    ...(projection.private === undefined ? {} : { private: projection.private }),
    // credential handover の購入だけ（`docs/credential-handover-design.md` §7）。署名の値・注文の値は core の射影に無い。
    ...(projection.handover === undefined ? {} : { handover: projection.handover }),
    // 返金の行がある購入だけ（`docs/refund-design.md` §9）。宛先・根拠は core の射影に無い。欄を 1 つずつ写す。
    ...(projection.refund === undefined
      ? {}
      : { refund: { state: projection.refund.state, amount: projection.refund.amount, asset: projection.refund.asset, network: projection.refund.network, ...(projection.refund.txRef === undefined ? {} : { txRef: projection.refund.txRef }) } }),
  };
}
