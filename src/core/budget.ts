/**
 * 全購入を通算する単一レジャー（設計 §5）。金額は `(network, asset)` バケットごとに
 * 通算し、異資産の生数値は足さない。件数だけは全体で 1 本のカウンタ。
 */

import type { BudgetLimits } from "../config.js";
import type { Journal } from "./journal.js";

export interface BucketAmount {
  readonly network: string;
  readonly asset: string;
  readonly amount: string;
}

export interface ReservationRequest {
  readonly paymentId: string;
  readonly source: BucketAmount;
  readonly destination: BucketAmount;
}

export type ReservationResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

/**
 * 動的購入の予約（設計 `docs/dynamic-upstream-design.md` §6.2・§6.4）。受信額・送信元本・送信手数料の上限を
 * それぞれの `(network, asset)` のバケットに数える。額 0 の区分（手数料の無いレール）は書かない。
 */
export interface DynamicReservation {
  readonly legs: readonly BucketAmount[];
}

/** 区分の鍵（network と資産の綴りそのもの。大文字小文字を区別する）。 */
export function bucketKey(network: string, asset: string): string {
  return `${network}\u0000${asset}`;
}

/**
 * 10 進の非負整数文字列だけを金額として受け取る。負値・指数表記・小数・空文字は
 * 予約を減らし得るので受け付けない（fail closed）。
 */
function parseAmount(value: string): bigint | undefined {
  if (!/^[0-9]+$/.test(value)) {
    return undefined;
  }
  const amount = BigInt(value);
  return amount > 0n ? amount : undefined;
}

/** 予約行の追記先。journal への書き込みは store に一本化する。 */
export type AppendReservation = (
  paymentId: string,
  event: string,
  patch: Readonly<Record<string, unknown>>,
) => Promise<void>;

/**
 * 昇格の `write` が「**1 バイトも書いていない**」と断定できる失敗を伝えるための包み。
 * これ以外の失敗は成否不明として扱い、以後の昇格を止める。
 */
export class PromotionNotWrittenError extends Error {
  constructor(cause: unknown) {
    super("promotion aborted before any write", { cause });
    this.name = "PromotionNotWrittenError";
  }
}

/** この口（credential handover）の予算の予約の行（`docs/credential-handover-design.md` §2・§5.1 の 9）。patch は `{reservation: {legs}}`。 */
export const HANDOVER_BUDGET_RESERVED_EVENT = "handover_budget_reserved";

/** 予算の使い方（行から数えた件数と、区分ごとの合計。区分の鍵は `bucketKey` = network と資産の綴りそのもの）。 */
export interface BudgetUsage {
  readonly purchases: number;
  readonly spent: ReadonlyMap<string, bigint>;
}

/** 記録した 1 件の予約（行 `handover_budget_reserved` の足。印のある journal の記録の reducer が、受けた行から作る）。 */
export interface RecordedReservation {
  readonly paymentId: string;
  readonly legs: readonly BucketAmount[];
}

export type ReservationCheck =
  | { readonly ok: true; readonly requested: ReadonlyMap<string, { readonly network: string; readonly asset: string; readonly amount: bigint }> }
  | { readonly ok: false; readonly reason: string };

/**
 * **予約の可否を決める 1 つの関数**（設計 §7.3）。予算の昇格（`Budget.promote`）と、印のある journal の store の行の門（`IntentStore`）が同じものを使う。
 * - 件数: 今までの予約の件数 + 1 が上限以下（全ての予約を 1 本で数える）
 * - 全ての足を数える: 同じ区分（network と資産の綴りが 1 字も違わない）に落ちる足は合算して 1 件の上限と通算の上限に当てる（段階 A は受信 + 上流の元本）
 * - 区分の照合は綴りを区別する（大文字小文字の違う資産は別の区分 = 上限に無い区分なので断る）
 * 状態を変えない。
 */
export function reservationCheckOf(limits: BudgetLimits, usage: BudgetUsage, legs: readonly BucketAmount[]): ReservationCheck {
  if (usage.purchases + 1 > limits.maxPurchases) {
    return { ok: false, reason: "purchase_count_limit" };
  }
  const requested = new Map<string, { network: string; asset: string; amount: bigint }>();
  for (const side of legs) {
    const amount = parseAmount(side.amount);
    if (amount === undefined) {
      return { ok: false, reason: "invalid_amount" };
    }
    const key = bucketKey(side.network, side.asset);
    const current = requested.get(key);
    requested.set(key, { network: side.network, asset: side.asset, amount: (current?.amount ?? 0n) + amount });
  }
  if (requested.size === 0) {
    return { ok: false, reason: "invalid_amount" };
  }
  for (const [key, entry] of requested) {
    const bucket = limits.buckets.find((candidate) => candidate.network === entry.network && candidate.asset === entry.asset);
    if (bucket === undefined) {
      return { ok: false, reason: "bucket_not_allowed" };
    }
    const perPurchase = parseAmount(bucket.maxPerPurchase);
    const maxTotal = parseAmount(bucket.maxTotal);
    if (perPurchase === undefined || maxTotal === undefined) {
      return { ok: false, reason: "invalid_budget_limit" };
    }
    if (entry.amount > perPurchase) {
      return { ok: false, reason: "per_purchase_limit" };
    }
    if ((usage.spent.get(key) ?? 0n) + entry.amount > maxTotal) {
      return { ok: false, reason: "bucket_limit" };
    }
  }
  return { ok: true, requested };
}

/**
 * 記録した予約の列から使い方を数える**唯一の関数**（行だけから: 動いている store と、再生・再起動の後の store が同じ列で同じ答え）。
 * 行 1 つで 1 件。全ての足を、その綴りの区分に足す（額の読めない足は 0 にせず、列を作る側 = 記録の reducer が形の違う行を受けない）。
 * 予約は戻らない: 後で決済が失敗・不明・取り消しになった注文の予約も数えたまま（設計 §7.3「予約は消費したら戻らない」）。
 */
export function budgetUsageOf(reservations: readonly RecordedReservation[]): BudgetUsage {
  const spent = new Map<string, bigint>();
  for (const reservation of reservations) {
    for (const leg of reservation.legs) {
      const key = bucketKey(leg.network, leg.asset);
      spent.set(key, (spent.get(key) ?? 0n) + BigInt(leg.amount));
    }
  }
  return { purchases: reservations.length, spent };
}

/**
 * 記録した予約の列の全体が上限に収まるか: 行ごとに、その前の行までの使い方で `reservationCheckOf` を当て直す（動いている間の行の門と同じ判定を、
 * 再生した列に順に当てる）。最初に断る行の位置と理由。全て通れば `undefined`。
 */
export function reservationHistoryRefusalOf(limits: BudgetLimits, reservations: readonly RecordedReservation[]): { readonly index: number; readonly reason: string } | undefined {
  for (let index = 0; index < reservations.length; index += 1) {
    const checked = reservationCheckOf(limits, budgetUsageOf(reservations.slice(0, index)), reservations[index]!.legs);
    if (!checked.ok) return { index, reason: checked.reason };
  }
  return undefined;
}

/**
 * 印のある journal の store が予算の予約の行を断った（行の門。1 バイトも書いていない）。理由は `reservationCheckOf` の理由か、
 * `budget_limits_unset`（上限を置いていない store）。起動時の当て直し（`IntentStore.setMarkedLimits`）が断った時も同じ型（起動しない）。注文の行（`created`）の額が承認の上限に
 * 収まらない時も同じ型で、理由は `approvedOrderAmountsRefusalOf` の理由。
 */
export class MarkedBudgetRefusedError extends Error {
  readonly reason: string;
  constructor(reason: string, message = `the marked journal refused a budget reservation (${reason})`) {
    super(message);
    this.name = "MarkedBudgetRefusedError";
    this.reason = reason;
  }
}

export class Budget {
  readonly #limits: BudgetLimits;
  readonly #append: AppendReservation;
  readonly #spent = new Map<string, bigint>();
  #purchases = 0;
  /** 予約は単一 mutex 下で「検査 → 予約行 append+fsync」を不可分に行う。 */
  #queue: Promise<void> = Promise.resolve();
  /** `promote()` を使う予算か（動的購入の `loadDynamic`、この口の `loadHandover`）。静的の `reserve` と `promote` を取り違えさせない。 */
  #dynamic = false;
  /** 数が journal と食い違い得る状態。以後の昇格を拒否する（再起動して journal から数え直すまで）。 */
  #blocked: string | undefined;

  private constructor(limits: BudgetLimits, append: AppendReservation) {
    this.#limits = limits;
    this.#append = append;
  }

  /**
   * **動的購入の予算**を journal から復元する。数えるのは `created` 行のうち `dynamic.reservation` を持つものだけ
   * （静的の `budget_reserved` は数えない。逆に静的の `load` は `created` を数えない。互いに干渉しない）。
   *
   * 予約と昇格は 1 行なので、「予約はあるが intent が無い」状態が journal に存在しない。
   * 形の壊れた区分は無視せず**その購入を 1 件として数える**（額は読めた分だけ）。枠を復活させる側には倒さない。
   */
  static loadDynamic(limits: BudgetLimits, journal: Journal): Budget {
    const budget = new Budget(limits, async () => {
      throw new Error("the dynamic budget does not append reservation rows; use promote()");
    });
    budget.#dynamic = true;
    for (const record of journal.records) {
      if (record.event !== "created") {
        continue;
      }
      const dynamic = record.patch["dynamic"];
      if (dynamic === undefined) {
        continue; // 静的 route の購入
      }
      /**
       * journal にある動的購入は**必ず予約を持つ**（昇格は予約と同じ 1 行）。予約が無い・形が違う・額が読めない行は
       * 「あり得ない状態」で、いくら使ったのか分からない。件数は数えるが、**以後の昇格は止める**
       * （読めた分だけ足して続けると、通算の上限が効かなくなる）。
       */
      budget.#purchases += 1;
      const reservation = typeof dynamic === "object" && dynamic !== null ? (dynamic as Record<string, unknown>)["reservation"] : undefined;
      const legs = typeof reservation === "object" && reservation !== null ? (reservation as Record<string, unknown>)["legs"] : undefined;
      if (!Array.isArray(legs) || legs.length === 0) {
        budget.#blocked = "unreadable_reservation";
        continue;
      }
      for (const entry of legs) {
        const leg = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
        const { network, asset, amount } = leg;
        const parsed = typeof amount === "string" ? parseAmount(amount) : undefined;
        if (typeof network !== "string" || typeof asset !== "string" || parsed === undefined) {
          budget.#blocked = "unreadable_reservation";
          continue;
        }
        budget.#add(network, asset, parsed);
      }
    }
    return budget;
  }

  /**
   * 印のある journal の予算: 記録の reducer が受けた予約の行の写し（`IntentStore` の `markedLedger.reservations`。store の行の門と同じ列）から数える
   * （生の行を読み直さない。数え方は `budgetUsageOf` の 1 つ）。配備の合成（印のある journal）が使う。上限は合成の時の承認の上限の `budget`。
   */
  static loadHandoverFrom(limits: BudgetLimits, reservations: readonly RecordedReservation[]): Budget {
    const budget = new Budget(limits, async () => {
      throw new Error("the handover budget does not append reservation rows; use promote()");
    });
    budget.#dynamic = true;
    const usage = budgetUsageOf(reservations);
    budget.#purchases = usage.purchases;
    for (const [key, amount] of usage.spent) budget.#spent.set(key, amount);
    return budget;
  }

  /**
   * **この口（credential handover）の予算**を journal から復元する（設計 `docs/credential-handover-design.md` §2）。数えるのは行
   * `handover_budget_reserved` だけ（`created`・`budget_reserved` は数えない。静的の `load`・動的の `loadDynamic` はこの行を数えない。互いに干渉しない）。
   *
   * 予約は `promote()` で行う（検査 → `write` → 加算が同じ mutex の中）。`write` はこの行を `{reservation}` で書くこと。
   * 形の壊れた行は無視せず 1 件として数え、**以後の予約を止める**（`loadDynamic` と同じ: 枠を復活させる側には倒さない）。
   */
  static loadHandover(limits: BudgetLimits, journal: Journal): Budget {
    const budget = new Budget(limits, async () => {
      throw new Error("the handover budget does not append reservation rows; use promote()");
    });
    // `promote()` を使う実体（静的の `reserve()` は使えない）。
    budget.#dynamic = true;
    for (const record of journal.records) {
      if (record.event !== HANDOVER_BUDGET_RESERVED_EVENT) {
        continue;
      }
      budget.#purchases += 1;
      const reservation = record.patch["reservation"];
      const legs = typeof reservation === "object" && reservation !== null ? (reservation as Record<string, unknown>)["legs"] : undefined;
      if (!Array.isArray(legs) || legs.length === 0) {
        budget.#blocked = "unreadable_reservation";
        continue;
      }
      for (const entry of legs) {
        const leg = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
        const { network, asset, amount } = leg;
        const parsed = typeof amount === "string" ? parseAmount(amount) : undefined;
        if (typeof network !== "string" || typeof asset !== "string" || parsed === undefined) {
          budget.#blocked = "unreadable_reservation";
          continue;
        }
        budget.#add(network, asset, parsed);
      }
    }
    return budget;
  }

  /**
   * **昇格**: 残枠の検査と、journal への 1 行（`write`）を同じ mutex の中で行う。
   *
   * - 検査が通らなければ `write` を呼ばない（1 バイトも書かない）
   * - `write` には**検査したのと同じ予約**（凍結済み）を渡す。書く行にはこれをそのまま入れること
   * - `write` が `PromotionNotWrittenError` で失敗したら、何も書かれていないので数を進めず、次の昇格は通る
   * - `write` が**それ以外**で失敗したら成否不明。行が journal に残ったかもしれないので、**以後の昇格を止める**
   *   （再起動すれば journal から数え直せる）
   * - 並行する 2 件で枠が 1 つなら、片方だけが書く
   */
  promote(reservation: DynamicReservation, write: (reservation: DynamicReservation) => Promise<void>): Promise<ReservationResult> {
    const promoted = this.#queue.then(() => this.#promoteLocked(reservation, write));
    this.#queue = promoted.then(
      () => undefined,
      () => undefined,
    );
    return promoted;
  }

  async #promoteLocked(
    reservation: DynamicReservation,
    write: (reservation: DynamicReservation) => Promise<void>,
  ): Promise<ReservationResult> {
    if (!this.#dynamic) {
      throw new Error("promote() is only available on the dynamic budget");
    }
    if (this.#blocked !== undefined) {
      return { ok: false, reason: "budget_unavailable" };
    }
    // 検査するものと書くものを同じ値にする（呼び出し側が後から書き換えられない写し）。
    const frozen: DynamicReservation = Object.freeze({
      legs: Object.freeze(reservation.legs.map((leg) => Object.freeze({ network: leg.network, asset: leg.asset, amount: leg.amount }))),
    });
    const checked = this.#check(frozen.legs);
    if (!checked.ok) {
      return checked;
    }
    try {
      await write(frozen);
    } catch (error) {
      if (!(error instanceof PromotionNotWrittenError)) {
        this.#blocked = "uncertain_write";
      }
      throw error;
    }
    this.#purchases += 1;
    for (const entry of checked.requested.values()) {
      this.#add(entry.network, entry.asset, entry.amount);
    }
    return { ok: true };
  }

  /** 昇格が止まっている理由（止まっていなければ `undefined`）。 */
  get blocked(): string | undefined {
    return this.#blocked;
  }

  /** 残枠の検査だけ（状態を変えない）。同じバケットに落ちる区分は合算する。判定は store の行の門と同じ 1 つの関数（`reservationCheckOf`）。 */
  #check(legs: readonly BucketAmount[]): ReservationCheck {
    return reservationCheckOf(this.#limits, { purchases: this.#purchases, spent: this.#spent }, legs);
  }

  static load(limits: BudgetLimits, journal: Journal, append: AppendReservation): Budget {
    const budget = new Budget(limits, append);
    for (const record of journal.records) {
      if (record.event !== "budget_reserved") {
        continue;
      }
      budget.#purchases += 1;
      for (const side of ["source", "destination"] as const) {
        const entry = record.patch[side];
        if (typeof entry !== "object" || entry === null) {
          continue;
        }
        const { network, asset, amount } = entry as Record<string, unknown>;
        if (typeof network !== "string" || typeof asset !== "string" || typeof amount !== "string") {
          continue;
        }
        const parsed = parseAmount(amount);
        if (parsed !== undefined) {
          budget.#add(network, asset, parsed);
        }
      }
    }
    return budget;
  }

  #add(network: string, asset: string, amount: bigint): void {
    const key = bucketKey(network, asset);
    this.#spent.set(key, (this.#spent.get(key) ?? 0n) + amount);
  }

  #bucketFor(network: string, asset: string) {
    return this.#limits.buckets.find(
      (candidate) => candidate.network === network && candidate.asset === asset,
    );
  }

  reserve(request: ReservationRequest): Promise<ReservationResult> {
    const reserved = this.#queue.then(() => this.#reserveLocked(request));
    this.#queue = reserved.then(
      () => undefined,
      () => undefined,
    );
    return reserved;
  }

  async #reserveLocked(request: ReservationRequest): Promise<ReservationResult> {
    if (this.#dynamic) {
      throw new Error("reserve() is only available on the static budget; use promote()");
    }
    if (this.#purchases + 1 > this.#limits.maxPurchases) {
      return { ok: false, reason: "purchase_count_limit" };
    }

    // 同一 `(network, asset)` に落ちる受信・送信は合算して 1 バケットとして検査する。
    const requested = new Map<string, { network: string; asset: string; amount: bigint }>();
    for (const side of [request.source, request.destination]) {
      const amount = parseAmount(side.amount);
      if (amount === undefined) {
        return { ok: false, reason: "invalid_amount" };
      }
      const key = bucketKey(side.network, side.asset);
      const current = requested.get(key);
      requested.set(key, {
        network: side.network,
        asset: side.asset,
        amount: (current?.amount ?? 0n) + amount,
      });
    }

    for (const [key, entry] of requested) {
      const bucket = this.#bucketFor(entry.network, entry.asset);
      if (bucket === undefined) {
        return { ok: false, reason: "bucket_not_allowed" };
      }
      const perPurchase = parseAmount(bucket.maxPerPurchase);
      const maxTotal = parseAmount(bucket.maxTotal);
      if (perPurchase === undefined || maxTotal === undefined) {
        return { ok: false, reason: "invalid_budget_limit" };
      }
      if (entry.amount > perPurchase) {
        return { ok: false, reason: "per_purchase_limit" };
      }
      if ((this.#spent.get(key) ?? 0n) + entry.amount > maxTotal) {
        return { ok: false, reason: "bucket_limit" };
      }
    }

    // 検査が通った時点で予約行を append + fsync し、それからカウンタを進める。
    await this.#append(request.paymentId, "budget_reserved", {
      source: { ...request.source },
      destination: { ...request.destination },
    });

    this.#purchases += 1;
    for (const entry of requested.values()) {
      this.#add(entry.network, entry.asset, entry.amount);
    }
    return { ok: true };
  }

  get purchases(): number {
    return this.#purchases;
  }

  spentOf(network: string, asset: string): string {
    return (this.#spent.get(bucketKey(network, asset)) ?? 0n).toString();
  }
}
