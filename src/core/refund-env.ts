/**
 * 返金の判定と一覧に渡す、設定から決まる値（`docs/refund-design.md` §6.2・§8）。core（`orchestrator.ts`）と運用者の道具（`tools/refunds.ts`）が同じ関数を使う。
 *
 * - 受信のレール: 資産が zERC20 の表にあれば、設定に依らず zUSDC の受信（範囲外）。署名を返す形は注文の `pay`。動的・秘匿は購入に写したプロファイル。
 *   静的は今の設定の route（無指定は `subetha`）。設定が無い・引けない時は `undefined`（= 範囲を言えない。R にしない）。
 * - 受取先: 今の設定の静的 route と動的プロファイルの `source.payTo`。
 */
import { resolveRoute, type RouterConfig } from "../config.js";
import { SUBETHA_ZERC20_ASSETS } from "../shared/networks.js";
import { SUBETHA_EXACT_RAIL } from "../shared/subetha-exact.js";
import type { Intent } from "./intent.js";
import type { RefundRecipient } from "./refund-eligibility.js";
import type { RefundEnv } from "./store.js";

export function refundSourceRailOf(config: RouterConfig | undefined, intent: Intent): string | undefined {
  if (SUBETHA_ZERC20_ASSETS.some((entry) => entry.network === intent.source.network && entry.token.toLowerCase() === intent.source.asset.toLowerCase())) return "subetha";
  if (intent.handover !== undefined) return intent.handover.pay === "usdc" ? "x402" : intent.handover.pay === "zusdc" ? SUBETHA_EXACT_RAIL : undefined;
  if (intent.dynamic !== undefined) {
    const rail: unknown = (intent.dynamic.profile as { sourceRail?: unknown } | undefined)?.sourceRail;
    return typeof rail === "string" ? rail : undefined;
  }
  if (config === undefined) return undefined;
  const route = resolveRoute(config, intent.routeId);
  return route === undefined ? undefined : (route.sourceRail ?? "subetha");
}

export function refundRecipientsOf(config: RouterConfig | undefined): readonly RefundRecipient[] {
  if (config === undefined) return [];
  // 返金の範囲に入る受信（x402・mpp）の受取先だけ。zUSDC の受信（静的 route の無指定 = `subetha`、`subetha-exact`）の受取先は数えない:
  // 購入の無い支払いの申告（§6.2b）が、範囲外の受取先への取引で通らないようにする。
  const inScope = (rail: unknown): boolean => rail === "x402" || rail === "mpp";
  return [
    ...Object.values(config.routes).flatMap((route) =>
      inScope(route.sourceRail) && typeof route.source.payTo === "string" ? [{ network: route.source.network, asset: route.source.asset, payTo: route.source.payTo }] : [],
    ),
    ...Object.values(config.dynamic?.profiles ?? {}).flatMap((profile) => {
      const source = profile.source as { network?: unknown; asset?: unknown; payTo?: unknown };
      const rail: unknown = (profile as { sourceRail?: unknown }).sourceRail;
      return inScope(rail) && typeof source.network === "string" && typeof source.asset === "string" && typeof source.payTo === "string" ? [{ network: source.network, asset: source.asset, payTo: source.payTo }] : [];
    }),
  ];
}

/**
 * 設定にある署名を返す形の受取先（受信が x402 の USDC のプロファイルの `source.payTo`。設計 §7.2）。申告だけの支払いの受取先に足す。
 * 足すのは印のある journal の判定だけ（store が `RefundEnv.handoverRecipients` を使う所を印のある journal に限る）: testnet の判定は今までどおり。
 */
export function refundHandoverRecipientsOf(config: RouterConfig | undefined): readonly RefundRecipient[] {
  return (config?.handover?.profiles ?? []).flatMap((profile) =>
    profile.sourceRail === "x402" && typeof profile.source.payTo === "string" ? [{ network: profile.source.network, asset: profile.source.asset, payTo: profile.source.payTo }] : [],
  );
}

/** 設定が無ければ方針は `none`（道具の `list` は判定を書かないので、方針は区分に使わない）。 */
export function refundEnvOf(config: RouterConfig | undefined): RefundEnv {
  return {
    policy: config?.refunds?.policy === "manual" ? "manual" : "none",
    sourceRailOf: (intent) => refundSourceRailOf(config, intent),
    recipients: refundRecipientsOf(config),
    handoverRecipients: refundHandoverRecipientsOf(config),
  };
}
