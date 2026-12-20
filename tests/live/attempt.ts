/**
 * 購入の試みの進め方（タスク P-T14b の b4。レビュー 3 回目の後。b5 の買い手の道具が使う継ぎ目）。**1 件ずつ**:
 *
 *   始める（`begin`）: 行いの承認を確かめる → **全ての種類を予約する**（購入・買い手の署名・Router の署名・送信・gas。どれも fsync 済み）
 *     → **2 つの許しを出す**（Router の署名・送信。数の記録の `grant` の行。値を束ねる）→ **門を開ける**（その試みの注文の path だけ）。
 *   終える（`finish`）: **先に門を閉じる** → **渡した要求が済むのを待つ**（完了の関門）→ **2 つの許しを取り消す**（印）→ それぞれの結果を書く。
 *
 * - 進んでいる試みがある間は、次の試みを始めない（終える途中も）。未決が残る間・どれかの上限に達した後も始めない（数の記録が拒む）。
 * - 予約の途中で拒まれたら（gas の予約が上限に収まらない）、それまでの予約を「行われなかった」と書いて、許しを出さず、門も開けない。
 * - 結果が「分からない」行いは未決になり、照らし合わせ（`ledger.reconcile`）まで、次の試みは始まらない。
 *
 * **gas の予約**は、最悪の場合の全部の額: `gas の量の上限 × 1 gas の値段の上限 + L1 の分の予約`（L1 の分の予約は、束の「L1 の分の予約の
 * 上限」）。同じ値が、送信の許しの「全部の上限」になる（`permit.ts`）。
 *
 * **同じ試みを名指す**: 試み N を始めると、予約 5 つ・許し 2 つ・門の入場は、どれも試みの id N を持つ。許しが束ねる値の sha256 は試みの id を
 * 含み、使った印のファイルの名前も試みの id を持つ。試みは 1 件ずつなので、門が開いている間、出ている（結果の無い）許しは、その試みのもの
 * だけ（子の検査は「この種類の、結果の無い、許しのある予約がちょうど 1 つ」を求める）。門が通す要求は、その試みの注文の path・買い手・
 * 受取先・額だけ。**門が通した要求と、子の署名・送信を、要求ごとに結びつける値は無い**（`tools/`・`src/` を変えずには渡せない）。結びつきは
 * 「同じ時に進んでいる試みが 1 つだけ」であることに依る。
 *
 * **完了の関門**（`finish` の中）: 門を閉じた後、その試みの、後ろへ渡した要求が全て「答えを買い手へ返し終えた」ことを待つ（`gate.settled`）。
 * - 済んだ（`settled`）: 呼ぶ側の結果を書く。
 * - 途中で切れた（`interrupted`）・時間切れ（`timeout`。残った要求は切る）: 後ろの入口の仕事が終わったとは言えない。**購入の結果は
 *   「分からない」**と書く。Router の署名・送信は、許しを取り消せた（使われていなかった）なら、行われておらず、この後も行われない
 *   （`O_EXCL` の印）ので、呼ぶ側の結果のまま。取り消せなかった（使われていた・印が読めない）なら「分からない」（送信なら gas も）。
 * - 関門の結果に関わらず: 許しが使われていた・印が読めないのに、呼ぶ側が「行われなかった」と言う行いは「分からない」と書く。
 * 結果を書き終えるまで、その試みは「進んでいる」（次の試みは始まらない）。途中で落ちれば、結果の無い予約が残り、次の起動で未決になる。
 *
 * 拒否は `LiveRefusal`（`attempt/…`。承認は `approval/…`）。
 */
import type { ApprovedLiveRecord } from "./approval.js";
import { liveEntryPathOf, type LiveGate, type LiveGateBarrier } from "./gate.js";
import { LedgerRefusal, type CountLedger, type LedgerKind, type LedgerOutcome } from "./ledger.js";
import { allInCeilingWeiOf, permitBoundDigestOf, permitTermsOf, revokeLivePermit, routerSignBoundOf, sendBoundOf, type PermitKind } from "./permit.js";
import { LiveRefusal } from "./refusal.js";
import { upstreamUrlOf, type LiveScope } from "./scope.js";

export interface LiveAttemptInput {
  /** 試みの id（数の記録に残る。試みごとに新しい値）。 */
  readonly attempt: string;
  /** 注文の値（64 桁の小文字の hex。入口の path に入る）。 */
  readonly orderId: string;
  /** この試みの送信の tx の `gas` の上限。 */
  readonly gasLimitCeiling: bigint;
  /** この試みの送信の tx の `maxFeePerGas` の上限（wei）。 */
  readonly maxFeePerGasCeilingWei: bigint;
}

export interface LiveAttemptOutcomes {
  readonly purchase: LedgerOutcome;
  readonly buyerSign: LedgerOutcome;
  readonly routerSign: LedgerOutcome;
  readonly send: LedgerOutcome;
  /** gas: `succeeded`・`failed` は実費（wei）が要る。 */
  readonly gas: { readonly outcome: LedgerOutcome; readonly wei?: bigint };
}

export interface LiveAttemptFinish {
  /** 完了の関門の結果。 */
  readonly barrier: LiveGateBarrier;
  /** 実際に書いた結果（関門と印によって、呼ぶ側の結果から「分からない」に変わることがある）。 */
  readonly recorded: LiveAttemptOutcomes;
  /** 結果の行を 1 つも書かなかった（`withholdResults`）。`recorded` は全て「分からない」（書いていない）。 */
  readonly withheld?: true;
}

export interface LiveAttemptFinishOptions {
  /**
   * b5（レビュー 2 回目の should-fix 5）: **結果の行を 1 つも書かない**。門を閉じる・関門を待つ・許しを取り消す、までは同じ。呼ぶ側が、止める行を
   * 書けなかった時に使う（結果の行だけが残ると、次の起動が「止まっていない・未決も無い」に見え得る）。試みは「進んでいる」ままになり、この起動では
   * 次の試みは始まらない。予約は結果の無いまま残り、次の起動で未決になる（照らし合わせだけの起動）。
   */
  readonly withholdResults?: boolean;
}

export interface LiveAttempts {
  /** 試みを始める。戻り値は、買い手が要求する入口の path。 */
  begin(input: LiveAttemptInput): { readonly path: string };
  /** 進んでいる試みの id（終える途中も）。 */
  active(): string | undefined;
  /** 試みを終える（門を閉じ、渡した要求が済むのを待ち、許しを取り消してから、結果を書く）。 */
  finish(attempt: string, outcomes: LiveAttemptOutcomes, options?: LiveAttemptFinishOptions): Promise<LiveAttemptFinish>;
}

export interface LiveAttemptDeps {
  readonly approval: ApprovedLiveRecord;
  readonly scope: LiveScope;
  readonly ledger: CountLedger;
  readonly gate: LiveGate;
  /** 束の USDC の contract。 */
  readonly usdc: string;
  /** 使った印の directory（許しの取り消しに使う）。 */
  readonly permitDir: string;
  /** L1 の分の予約（wei。束の「L1 の分の予約の上限」）。 */
  readonly l1ReserveWei: bigint;
  /** 完了の関門で待つ時間の上限（ms）。 */
  readonly settleTimeoutMs?: number;
}

/** 完了の関門で待つ時間の上限の既定（ms）。 */
export const LIVE_SETTLE_TIMEOUT_MS = 120_000;

const ATTEMPT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const ORDER = /^[0-9a-f]{64}$/;

export function liveAttemptsOf(deps: LiveAttemptDeps): LiveAttempts {
  const { approval, scope, ledger, gate } = deps;
  let active: string | undefined;
  let finishing = false;
  const refuse = (code: string): LiveRefusal => new LiveRefusal("attempt", code);
  const ledgerCode = (error: unknown): LiveRefusal => (error instanceof LedgerRefusal ? refuse(error.code) : refuse("ledger_io"));
  const positive = (value: unknown): value is bigint => typeof value === "bigint" && value > 0n;
  /** 許しを取り消す。`true` = 取り消せた（使われていない。この後も使えない）。`false` = 使われていた・印が読めない。 */
  const revoked = (kind: PermitKind, attempt: string): boolean => {
    try {
      return revokeLivePermit(deps.permitDir, kind, attempt) === "revoked";
    } catch {
      return false;
    }
  };

  return {
    begin(input) {
      if (typeof input.attempt !== "string" || !ATTEMPT.test(input.attempt) || typeof input.orderId !== "string" || !ORDER.test(input.orderId) || !positive(input.gasLimitCeiling) || !positive(input.maxFeePerGasCeilingWei)) throw refuse("invalid_argument");
      // 行いの承認（起動の時に確かめてあるが、試みのたびにも見る）。
      const actions = approval.actions;
      for (const [name, code] of [["connect", "connect"], ["buyerSign", "buyer_sign"], ["routerSign", "router_sign"], ["send", "send"], ["purchase", "purchase"]] as const) {
        if (actions[name] !== true) throw new LiveRefusal("approval", `${code}_not_approved`);
      }
      if (active !== undefined || gate.admitted() !== undefined) throw refuse("busy");
      const { attempt } = input;
      const gas = { gasLimitCeiling: input.gasLimitCeiling, maxFeePerGasCeilingWei: input.maxFeePerGasCeilingWei, l1ReserveWei: deps.l1ReserveWei };
      // 全ての種類を、買い手の要求の前に予約する。gas は、最悪の場合の全部の額。
      const reserved: LedgerKind[] = [];
      try {
        for (const kind of ["purchase", "buyer_sign", "router_sign", "send", "gas"] as const) {
          ledger.reserve(kind, attempt, kind === "gas" ? allInCeilingWeiOf(gas) : undefined);
          reserved.push(kind);
        }
      } catch (error) {
        // 途中まで書いた予約は、行われなかった（許しを出していない・門を開けていない）。
        try {
          for (const kind of reserved.reverse()) ledger.result(kind, attempt, "not_performed");
        } catch {
          // 書けなければ、結果の無い予約として残る（次の起動で未決になる）。
        }
        throw ledgerCode(error);
      }
      // 許し: 予約の行が残った後にだけ出せる。
      try {
        const sign = routerSignBoundOf(scope, deps.usdc);
        const send = sendBoundOf(scope, deps.usdc, gas);
        ledger.grant("router_sign", attempt, permitBoundDigestOf("router_sign", attempt, sign), permitTermsOf(sign));
        ledger.grant("send", attempt, permitBoundDigestOf("send", attempt, send), permitTermsOf(send));
      } catch (error) {
        throw ledgerCode(error);
      }
      const path = liveEntryPathOf(input.orderId, upstreamUrlOf(scope));
      active = attempt;
      gate.admit({ attempt, path, payer: scope.addresses.buyer, payTo: scope.addresses.recipient, amount: scope.amounts.buyerPayment });
      return { path };
    },
    active: () => active,
    async finish(attempt, outcomes, options) {
      if (active === undefined || attempt !== active || finishing) throw refuse("not_active");
      finishing = true;
      try {
        // 1. 先に門を閉じる（この後、この試みの新しい要求は 1 つも Router に届かない）。
        gate.close(attempt);
        // 2. 完了の関門: 渡した要求が済むのを待つ（済まなければ切る）。
        const barrier = await gate.settled(attempt, deps.settleTimeoutMs ?? LIVE_SETTLE_TIMEOUT_MS);
        // 3. 許しを取り消す（この後、遅れた子は、結果の行の前でも、署名も送信もできない）。
        const signRevoked = revoked("router_sign", attempt);
        const sendRevoked = revoked("send", attempt);
        // 結果を書かない終わり方: ここまで（門・関門・取り消し）で止める。試みは「進んでいる」まま。
        if (options?.withholdResults === true) return { barrier, recorded: { purchase: "unknown", buyerSign: "unknown", routerSign: "unknown", send: "unknown", gas: { outcome: "unknown" } }, withheld: true };
        // 4. 書く結果を決める。
        const settled = barrier === "settled";
        const actionOf = (claimed: LedgerOutcome, wasRevoked: boolean): LedgerOutcome => {
          // 取り消せた: 行われておらず、この後も行われない。呼ぶ側の結果のまま。
          if (wasRevoked) return claimed;
          // 使われていた・印が読めない: 「行われなかった」とは言えない。関門が済んでいなければ、どの結果も言えない。
          return claimed === "not_performed" || !settled ? "unknown" : claimed;
        };
        const routerSign = actionOf(outcomes.routerSign, signRevoked);
        const send = actionOf(outcomes.send, sendRevoked);
        // gas: 「行われなかった」と書けるのは、送信が「行われなかった」と書く時だけ（予約を放すのは、その時だけ）。
        // 送信が「分からない」間は、gas も「分からない」（予約の全部の額が数に残り、後で照らし合わせる）。
        // 例外は 1 つ: 関門が済んでいて、呼ぶ側が送信を「分からない」と言い、gas の実費（成功・失敗と wei）を示した時は、その実費を書く。
        const spent = (outcomes.gas.outcome === "succeeded" || outcomes.gas.outcome === "failed") && outcomes.gas.wei !== undefined;
        const unknownGas = { outcome: "unknown" as const };
        const gas =
          send === "not_performed"
            ? outcomes.gas
            : send === "unknown"
              ? settled && outcomes.send === "unknown" && spent
                ? outcomes.gas
                : unknownGas
              : outcomes.gas.outcome === "not_performed"
                ? unknownGas
                : outcomes.gas;
        const recorded: LiveAttemptOutcomes = { purchase: settled ? outcomes.purchase : "unknown", buyerSign: outcomes.buyerSign, routerSign, send, gas };
        try {
          ledger.result("buyer_sign", attempt, recorded.buyerSign);
          ledger.result("router_sign", attempt, recorded.routerSign);
          ledger.result("send", attempt, recorded.send);
          ledger.result("gas", attempt, recorded.gas.outcome, recorded.gas.wei);
          ledger.result("purchase", attempt, recorded.purchase);
        } catch (error) {
          throw ledgerCode(error);
        }
        active = undefined;
        return { barrier, recorded };
      } finally {
        // 結果を書けなかった時は、その試みは「進んでいる」まま（この起動では、次の試みは始まらない。結果の無い予約は、次の起動で未決になる）。
        finishing = false;
      }
    },
  };
}
