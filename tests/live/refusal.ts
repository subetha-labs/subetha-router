/**
 * Base Sepolia（84532）の実購入の試験の入口（タスク P-T14b の b4。実行は P-T14c の承認の後）の、拒否の値。
 * 文は「段/符号」の決まった形だけ。鍵・URL・アドレス・額などの値は持たない。
 */

/** 起動の段（この順に進む。前の段が拒めば、後の段は 1 つも走らない）。 */
export const LIVE_STEPS = ["invocation", "approval", "config", "ledger", "keys", "transports"] as const;
export type LiveStep = (typeof LIVE_STEPS)[number];
/** 起動の後の拒否: 子の中の許しの検査（`permit`）と、試みの進め方（`attempt`）。 */
export type LiveRuntimeStep = "permit" | "attempt";

export class LiveRefusal extends Error {
  override readonly name = "LiveRefusal";
  constructor(
    readonly step: LiveStep | LiveRuntimeStep,
    readonly code: string,
  ) {
    super(`live entry refused: ${step}/${code}`);
  }
}

/** 拒否の 1 行（stderr に出す固定の形）。知らない失敗は符号だけ。 */
export function refusalLineOf(error: unknown): string {
  return error instanceof LiveRefusal ? error.message : "live entry refused: internal/unexpected";
}
