/**
 * 秘匿購入の x402（EVM）送信 adapter（`docs/zktls-router-design.md` §6.1、要件 FR-Z05）。
 *
 * - `discover`: 動的経路と同じ未払いの読取（`createX402ChallengeReader`。POST は探り本文 `{}`）と offer の検査（`checkDynamicX402Offer`）。
 * - `issueCredential`: 動的 `pay` の署名部分そのもの（`signX402PaymentOnly`: 組み直しの署名器・SDK の client・署名 1 回・`accepted` 一致）。**transport への参照を持たず、`fetch` は 0 回。**
 * - `checkReceipt`: Verifier の record に現れた `PAYMENT-RESPONSE` を、動的経路と同じ規則（`success`・bytes32・network・payer = 署名者）で読む。
 */

import type { DynamicProfile } from "../../config.js";
import { stableJson } from "../../core/intent.js";
import type { GuardedTransport } from "../../net/guarded-fetch.js";
import type { DestinationOffer, EvmSigningCapability } from "../../ports/outbound.js";
import type { PrivateOutboundRail } from "../../ports/private-outbound.js";

import { createX402IssueRail } from "./x402-issue.js";

export interface PrivateX402Options {
  readonly profiles: Readonly<Record<string, DynamicProfile>>;
  /** 探りの transport（動的と同じ: loopback 不可・DNS の期限）。発行はこれに触れない。 */
  readonly transport: GuardedTransport;
  readonly denyHosts?: readonly string[];
  readonly unpaidTimeoutMs?: number;
  readonly now?: () => number;
  readonly operatorAddresses?: readonly string[];
}

/** 中身は共有の `createX402IssueRail`（`x402-issue.ts`）。ここは秘匿購入の運用者の集合を渡す包み。 */
export function createPrivateX402Rail(capability: EvmSigningCapability, options: PrivateX402Options): PrivateOutboundRail {
  return createX402IssueRail<DynamicProfile>(capability, {
    label: "private",
    probeOperation: "private_probe",
    profiles: options.profiles,
    // `subetha` 受信のプロファイルの `source.payTo` は飾り（burn address は注文ごと）なので運用者の集合に入れない（v1.3 設計レビュー 6）。
    // `subetha-exact` 受信も同じ（受取先は注文ごとに Coordinator が決める）。
    operatorAddressesOf: (profile) => [capability.signer.address, ...(profile.sourceRail === "subetha" || profile.sourceRail === "subetha-exact" ? [] : [profile.source.payTo]), ...(options.operatorAddresses ?? [])],
    transport: options.transport,
    ...(options.denyHosts === undefined ? {} : { denyHosts: options.denyHosts }),
    ...(options.unpaidTimeoutMs === undefined ? {} : { unpaidTimeoutMs: options.unpaidTimeoutMs }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

/** 試験と診断のため: offer の一致の定義（`stableJson` の完全一致）。 */
export function sameOffer(a: DestinationOffer, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}
