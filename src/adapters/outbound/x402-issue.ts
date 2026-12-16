/**
 * 「送らない」x402（EVM）送信 rail の共有の中身（`docs/credential-handover-design.md` §5.4 の「送信 rail」）。
 * 秘匿購入の rail（`private-x402.ts`）と、上流用の署名を返す購入（credential handover）の rail が同じ関数を使う。違いは**運用者アドレスの集合**（引数）と名前だけ。
 *
 * - `discover`: 未払いの読取（`createX402ChallengeReader`。POST は探り本文 `{}`）と offer の検査（`checkDynamicX402Offer`）。
 * - `issueCredential`: `signX402PaymentOnly`（組み直しの署名器・SDK の client・署名 1 回・`accepted` 一致）。**transport への参照を持たず、`fetch` は 0 回。**
 * - `checkReceipt`: `PAYMENT-RESPONSE` を動的経路と同じ規則（`success`・bytes32・network）で読み、payer = 署名者を要求する。
 *
 * 有料の要求を送る関数は持たない（要件 FR-H10・FR-Z05）。
 */

import type { DynamicProfile, HandoverProfile, HandoverX402Profile } from "../../config.js";
import type { GuardedTransport } from "../../net/guarded-fetch.js";
import type { DestinationOffer, EvmSigningCapability, UpstreamTarget } from "../../ports/outbound.js";
import type { IssueCredentialArgs, IssueOutcome, PrivateDiscovery, PrivateOutboundRail, ReceiptCheck } from "../../ports/private-outbound.js";
import { EVM_RECEIPT_FORM } from "../../shared/x402-receipt.js";
import { decodePaymentResponseHeader } from "@x402/core/http";

import { checkDynamicX402Offer, createX402ChallengeReader, receiptOf, signX402PaymentOnly, X402_DYNAMIC_UNPAID_TIMEOUT_MS, type DynamicChallenge } from "./x402-dynamic.js";

/** この rail の操作（読取・offer の検査・署名）が読む欄だけ。`DynamicProfile` と `HandoverProfile` の両方が満たす。受信側（`source`・`sourceRail`）は含めない。 */
export interface X402IssueProfile {
  readonly rail: string;
  readonly destination: DynamicProfile["destination"];
  readonly maxUpstreamAmount: string;
}

export interface X402IssueRailOptions<P extends X402IssueProfile> {
  /** `true` なら、署名の前の記録（`IssueCredentialArgs.recordAuthorization`）が無い発行では署名しない（`docs/refund-design.md` §4.2。この口の本番の合成が立てる。秘匿購入は立てない）。 */
  readonly requireAuthorizationRecord?: boolean;
  /** エラー文の名前（`private` / `handover`）。 */
  readonly label: string;
  /** 未払いの読取の transport の operation（診断の `op` の集合にある値）。 */
  readonly probeOperation: string;
  readonly profiles: Readonly<Record<string, P>>;
  /** 「運用者自身」のアドレス。そこへ払う offer は候補にしない。**`undefined` を返さないこと。** */
  readonly operatorAddressesOf: (profile: P) => readonly string[];
  /** 探りの transport（動的と同じ: loopback 不可・DNS の期限）。発行はこれに触れない。 */
  readonly transport: GuardedTransport;
  readonly denyHosts?: readonly string[];
  readonly unpaidTimeoutMs?: number;
  readonly now?: () => number;
}

const PAYMENT_SIGNATURE_HEADER = "PAYMENT-SIGNATURE";

// `checkDynamicX402Offer`・`signX402PaymentOnly` の引数の型は `DynamicProfile` だが、読むのは `destination` と `maxUpstreamAmount` だけ（`x402-dynamic.ts`）。
function dynamicViewOf(profile: X402IssueProfile): DynamicProfile {
  return profile as DynamicProfile;
}

export function createX402IssueRail<P extends X402IssueProfile>(capability: EvmSigningCapability, options: X402IssueRailOptions<P>): PrivateOutboundRail {
  const label = options.label;
  const transport = options.transport;
  if (transport.allowLoopback) {
    throw new Error(`the ${label} x402 rail must not use a transport that allows loopback`);
  }
  if (!transport.boundsDns) {
    throw new Error(`the ${label} x402 rail requires a transport with a DNS deadline`);
  }
  if (capability.kind !== "real-key") {
    throw new Error(`the ${label} x402 rail does not accept a non-signing fixture capability`);
  }
  const now = options.now ?? Date.now;
  const profiles = new Map<string, P>();
  for (const [profileId, profile] of Object.entries(options.profiles)) {
    if (profile.rail !== "x402") continue;
    if (profile.destination.scheme !== "exact" || profile.destination.tokenDomain === undefined) {
      throw new Error(`${label} profile ${profileId} is not an x402 exact profile with a tokenDomain`);
    }
    if (!/^eip155:[1-9][0-9]{0,15}$/.test(profile.destination.network)) {
      throw new Error(`${label} x402 profile network is not eip155:<chainId>`);
    }
    if (capability.network !== profile.destination.network) {
      throw new Error(`${label} profile ${profileId}: the EVM signing capability is for another network`);
    }
    profiles.set(profileId, profile);
  }
  function profileFor(profileId: string): P {
    const profile = profiles.get(profileId);
    if (profile === undefined) throw new Error(`no ${label} x402 profile for route`);
    return profile;
  }
  const reader = createX402ChallengeReader({ transport, denyHosts: options.denyHosts ?? [], unpaidTimeoutMs: options.unpaidTimeoutMs ?? X402_DYNAMIC_UNPAID_TIMEOUT_MS });
  const receiptForm = EVM_RECEIPT_FORM(capability.signer.address);

  return {
    rail: "x402",
    async discover(profileId: string, target: UpstreamTarget, discoverOptions?: { readonly transport?: GuardedTransport }): Promise<PrivateDiscovery> {
      const profile = profileFor(profileId);
      // proxy 型: 固定した宛先の transport で送る（読み手は同じ規則で作り直す）。無ければ今と同じ読み手。
      const override = discoverOptions?.transport;
      const read = override === undefined ? reader : createX402ChallengeReader({ transport: override, denyHosts: options.denyHosts ?? [], unpaidTimeoutMs: options.unpaidTimeoutMs ?? X402_DYNAMIC_UNPAID_TIMEOUT_MS });
      const challenge = await read.getChallenge(target, { routeId: profileId, operation: options.probeOperation });
      const operators = options.operatorAddressesOf(profile);
      const offers: DestinationOffer[] = [];
      for (const entry of challenge.accepts) {
        if (checkDynamicX402Offer(entry, dynamicViewOf(profile), operators) === undefined) offers.push(entry as DestinationOffer);
      }
      return { offers, challenge };
    },

    async issueCredential(args: IssueCredentialArgs): Promise<IssueOutcome> {
      const profile = profileFor(args.profileId);
      const challenge = args.challenge as DynamicChallenge | undefined;
      if (challenge === undefined || !Array.isArray(challenge.accepts) || typeof challenge.resource?.url !== "string") {
        return { ok: false, reason: "private_issue_failed", signed: false };
      }
      if (challenge.resource.url !== args.target.url) {
        return { ok: false, reason: "destination_offer_changed", signed: false };
      }
      // 保存してあった offer も、今のプロファイルの検査をもう一度通す。
      if (checkDynamicX402Offer(args.offer, dynamicViewOf(profile), options.operatorAddressesOf(profile)) !== undefined) {
        return { ok: false, reason: "destination_offer_not_allowed", signed: false };
      }
      const signed = await signX402PaymentOnly({ capability, profile: dynamicViewOf(profile), approved: args.offer, challenge, now, deadlineMs: args.deadlineMs, recordAuthorization: args.recordAuthorization, requireAuthorizationRecord: options.requireAuthorizationRecord, lastGuard: args.lastGuard });
      if (!signed.ok) {
        return { ok: false, reason: signed.reason, signed: signed.reason === "destination_payload_mismatch" };
      }
      const entry = Object.entries(signed.headers).find(([name]) => name.toUpperCase() === PAYMENT_SIGNATURE_HEADER);
      if (entry === undefined || typeof entry[1] !== "string" || entry[1] === "") {
        return { ok: false, reason: "private_issue_failed", signed: true };
      }
      return { ok: true, issued: { name: "PAYMENT-SIGNATURE", value: entry[1], expiresAtMs: Number(signed.validBefore) * 1000 } };
    },

    checkReceipt(headerValue: string, offer: DestinationOffer, _issued): ReceiptCheck {
      // 動的経路と同じ判定（`receiptOf`）: ヘッダの値だけを持つ Response に写す。
      const response = new Response(null, { status: 200, headers: { "PAYMENT-RESPONSE": headerValue } });
      const receipt = receiptOf(response, offer, receiptForm);
      if (receipt.kind !== "settled") {
        return { ok: false, reason: receipt.kind === "payer_mismatch" ? "destination_receipt_payer_mismatch" : "destination_receipt_unverified" };
      }
      // 秘匿購入（FR-Z08・設計 §6.1）: 領収は**必ず**この Router の署名者を payer として名乗ること（動的経路は payer の欄が無くても通すが、ここでは要求する）。
      let decoded: unknown;
      try {
        decoded = decodePaymentResponseHeader(headerValue);
      } catch {
        return { ok: false, reason: "destination_receipt_unverified" };
      }
      const payer = typeof decoded === "object" && decoded !== null ? (decoded as Record<string, unknown>)["payer"] : undefined;
      if (typeof payer !== "string" || payer.toLowerCase() !== capability.signer.address.toLowerCase()) {
        return { ok: false, reason: "destination_receipt_payer_mismatch" };
      }
      return { ok: true, txRef: receipt.transaction, receiptRef: receipt.header };
    },
  };
}

export interface HandoverX402Options {
  readonly profiles: readonly HandoverProfile[];
  /** 未払いの読取だけに使う transport（loopback 不可・DNS の期限）。発行はこれに触れない。 */
  readonly transport: GuardedTransport;
  readonly denyHosts?: readonly string[];
  readonly unpaidTimeoutMs?: number;
  readonly now?: () => number;
  /** 設定の運用者アドレス。 */
  readonly operatorAddresses?: readonly string[];
  /** `true` なら、署名の前の記録が無い発行では署名しない（`docs/refund-design.md` §4.2）。 */
  readonly requireAuthorizationRecord?: boolean;
}

/** この口の運用者の集合（設計 §5.4）: `[Router の送信鍵, USDC の専用の受取先（あれば）, 設定の運用者アドレス]`。`undefined` を入れない。 */
export function handoverOperatorAddressesOf(signerAddress: string, profile: HandoverProfile, configured: readonly string[]): string[] {
  const payTo = profile.source.payTo;
  return [signerAddress, ...(typeof payTo === "string" ? [payTo] : []), ...configured];
}

/**
 * credential handover の送信 rail（設計 §5.4、要件 FR-H10）。`discover`（未払いの読取）・`issueCredential`（送らない署名 1 件）・`checkReceipt` だけ。
 * 上流へ有料の要求は送らない。
 */
export function createHandoverX402Rail(capability: EvmSigningCapability, options: HandoverX402Options): PrivateOutboundRail {
  const profiles: Record<string, HandoverX402Profile> = {};
  for (const profile of options.profiles) {
    // この rail は上流が x402 のプロファイルだけ（上流が MPP のプロファイルは別の rail。`docs/handover-mpp-upstream-design.md` §8）。
    if (profile.rail !== "x402") throw new Error(`handover profile ${profile.profileId} is not an x402 upstream profile (rail "${profile.rail}")`);
    profiles[profile.profileId] = profile;
  }
  const configured = options.operatorAddresses ?? [];
  return createX402IssueRail<HandoverX402Profile>(capability, {
    label: "handover",
    probeOperation: "challenge",
    profiles,
    operatorAddressesOf: (profile) => handoverOperatorAddressesOf(capability.signer.address, profile, configured),
    transport: options.transport,
    ...(options.denyHosts === undefined ? {} : { denyHosts: options.denyHosts }),
    ...(options.unpaidTimeoutMs === undefined ? {} : { unpaidTimeoutMs: options.unpaidTimeoutMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.requireAuthorizationRecord === true ? { requireAuthorizationRecord: true } : {}),
  });
}
