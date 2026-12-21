/**
 * 購入を 1 件ずつ進め、証拠と照らし合わせる道具（タスク P-T14b の b5）。入口（`entry-core.ts` の `LiveRunning`）の上で動く。
 *
 * **1 件の流れ**（`purchase`）:
 *   0. 始めてよいか（`hold`）: 止めてある・数の記録の全ての試みの記録がそろっている・未決がある・前の購入が見届け待ち・運用者の保留・
 *      止める条件・上限。
 *   1. 手数料の見積もりを読み、gas の予約を決める（`gasCeilingsOf`）。gas の署名者の残高と nonce を控える。**記録のファイルを先に作る**。
 *   2. **facilitator の準備の口を読む**（始める直前）。準備できていなければ、予約を書かずに拒む。それから `attempts.begin`（予約 5 つ・
 *      許し 2 つ・門）。`begin` が数の記録に拒まれ、予約が全て戻してあれば、記録は「始める前に拒まれた」（`refused_before_admission`）。
 *      **始めた直後に、もう 1 度、準備の口を読む**。準備できていなければ、3・4 を飛ばし、全てを取り消して終える（5）。
 *      準備できていた facilitator が準備できていない所を見たら、運用者の保留の印を残す（`operator-hold.json`。レビュー 2 回目の should-fix 3）。
 *   3. 買い手の要求（公式の client。署名器は 1 回だけ: `buyer.ts`）。答えを記録に残す（header の値は残さない）。
 *   4. 発行された credential を、範囲と比べてから、上流に 1 回示す。領収と本文の sha256 を記録に残す。
 *   5. 証拠を集め、`attempts.finish`（門を閉じる → 完了の関門 → 許しの取り消し → 結果の行）。購入の結果は、照らし合わせが済むまで「分からない」。
 *   6. 照らし合わせ（`settle`）: 証拠を集め直し、決まった結果を数の記録に書く（`ledger.reconcile`）。8 つの輪が全て合えば、購入は成功。
 *      食い違いは `ledger.stop`。見届けを待つ間は未決のまま（次の試みは始まらない）。
 *
 * **止める行は、結果の行より先**（レビュー 1 回目の M2）: 止める理由がある時は、先に `ledger.stop` を書き、**その後で**結果の行を書く（止めた後も、
 * 結果・照らし合わせの行は書ける: `ledger.ts`）。止める行が書けなかった時は、結果の行を 1 つも書かない（`finish` の `withholdResults`。
 * 予約は 5 つとも未決のまま残り、次の起動は照らし合わせだけ）。どこで落ちても、次の起動は「止まっている」か「照らし合わせだけ」。
 * レビュー 3 回目の後: 止める行（または、実施を終える印・運用者の保留の印）が 1 度書けなかった起動は、その後、結果の行も照らし合わせの行も
 * 1 つも書かない（`frozen`）。照らし合わせは、何かをする前に、記録を数の記録と突き合わせる。実施を終えた数の記録は、照らし合わせに入らない。
 * 再開できる止めた行（gas の越え）が効いている間に見つかった、実施を終える理由は、印（`retirement.ts`）に残り、先に立つ。
 *
 * **試みは、数の記録から数え上げる**（レビュー 1 回目の M3）: 記録のファイルの一覧からではない。数の記録に購入の予約がある試みは、どれも、
 * 記録のファイルが読めて、数の記録と合っていること。無い・壊れている・合わない時は、数の記録を止める（次の試みは始まらない）。成功した購入は、
 * 起動のたびに 1 回、開き直して確かめ直す（`reverify`）。
 *
 * **試みの完了の関門**（次の購入を通す前に、前の試みの仕事が終わっていること）: 買い手の要求と上流への要求は、この試みの `AbortController` の下で
 * 出し、`purchase` は、その 2 つの promise が落ち着く（答え・失敗・時間切れ・取り消し）まで `finish` を呼ばない。`finish` は門を閉じ、後ろへ
 * 渡した要求が済むのを待つ（`gate.settled`）。`purchase` が戻るまで、道具は次の `purchase` を拒む（`busy`）。未決が残れば、数の記録が次を拒む。
 *
 * **照らし合わせだけの起動**（未決がある）: 鍵が無く、子も居ない。使われていない印を取り消し（この起動では、誰も署名・送信できない）、証拠から
 * 決まる結果だけを書く。読めない証拠は、何も書かない。
 *
 * **確かめるだけの起動**（`mode: "verify"`）: 鍵が無く、子も居ない。この道具は、数の記録・印・記録のファイルに、何も書かない（`verifyCompleted` だけ）。
 * 入口は、数の記録を読むだけの口で開く（`inspectCountLedger`）: 数の記録にも、行は 1 つも足されない（レビュー 2 回目の必須 1）。未決の予約が
 * あっても・止めてあっても、照らし合わせには入らない: 止めた理由・終えたかどうか・未決の数・運用者の保留を知らせる（`inspect`）。
 *
 * 記録のファイル（`<records>/<試み>.json`）: 取引の hash・block・額・アドレス（短い形 + 完全なアドレスの sha256）・署名の身元（nonce・有効な時間）。
 * 鍵・署名の値・支払いの header の値・注文の値は書かない（注文は sha256 だけ）。外から来た値は、欄ごとの決まった形だけを残す（`fieldOf`）。
 * 書き込みは、別名に全部書いて fsync してから rename し、directory を fsync する（`durable-write.ts`）。
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { toEventSelector, toFunctionSelector } from "viem";

import { DEPLOYMENT_HALTED_EVENT, DEPLOYMENT_HALT_RELEASED_EVENT, DEPLOYMENT_ROW_ID, MARKED_RECIPIENT_EVENT, isMarkedObservationRow } from "../../src/core/mainnet-records.js";
import { REFUND_EVENTS } from "../../src/core/refund-eligibility.js";
import { buyerMarkerOf, deliveryOf, oneShotBuyerSigner, payOnce, revokeBuyerMarker, type BuyerPayResult } from "./buyer.js";
import { writeFileAtomic } from "./durable-write.js";
import type { LiveIo, LiveRunning } from "./entry-core.js";
import { LedgerRefusal, type LedgerKind, type LedgerOutcome } from "./ledger.js";
import { permitMarkerStateOf, revokeLivePermit, type PermitKind } from "./permit.js";
import {
  ABSENT,
  LINK_NAMES,
  PRESENTED_NOTE,
  RECORD_STATUSES,
  UNREADABLE,
  WITNESS_OUTCOMES,
  attemptRecoveryOf,
  recoveryClassOfStop,
  decideActions,
  decidePurchase,
  fieldOf,
  gasCeilingsOf,
  limitsReportOf,
  partyOf,
  present,
  reconcileLinks,
  recorded,
  recordedAuthorizationOf,
  stopReasonOf,
  termsOf,
  type ActionDecisions,
  type AttemptEvidence,
  type Authorization,
  type BuyerObserved,
  type ChainTx,
  type Delivery,
  type FacilitatorSend,
  type GasObserved,
  type KindDecision,
  type LimitsReport,
  type LinkResult,
  type RecordStatus,
  type RouterOrder,
  type Seen,
} from "./reconcile.js";
import { LiveRefusal } from "./refusal.js";
import { readRetirementMarker, retirementPendingOf, retirementReasonOf, retirementSignalOf, UNREADABLE_RETIREMENT, writeRetirementMarker, type RetirementMarker } from "./retirement.js";

export interface PurchaseRecord {
  readonly v: 1;
  readonly attempt: string;
  /** 注文の値の sha256（値そのものは残さない）。 */
  readonly orderDigest: string;
  readonly approvalId: string;
  readonly scopeSha256: string;
  status: RecordStatus;
  stop?: string;
  refused?: string;
  begun?: {
    readonly gas: { readonly gasLimitCeiling: string; readonly maxFeePerGasCeilingWei: string; readonly l1ReserveWei: string; readonly allInWei: string; readonly estimateMaxFeePerGas: string };
    readonly gasSigner: { readonly balance: string; readonly nonce: number };
  };
  buyer?: BuyerObserved;
  delivery?: Delivery;
  finish?: { readonly barrier: string; readonly recorded: Record<string, string> };
  decisions?: Record<string, { readonly outcome: LedgerOutcome; readonly evidence: readonly string[]; readonly wei?: string }>;
  links?: readonly LinkResult[];
  /** 数の記録が、決まった結果の行を拒んだ種類（あれば。購入は決着しない）。 */
  ledgerRefused?: readonly string[];
  /** 立ち直りの分類（`reconcile.ts` の `attemptRecoveryOf`。照らし合わせのたびに書き直す）。 */
  recovery?: string;
  /** 最後に集めた証拠（記録の形: アドレスは「短い形 + sha256」）。 */
  evidence?: unknown;
  /** 段ごとの時刻（ms。始めからの経過）。 */
  timings: Record<string, number>;
  /**
   * 購入の終わりの照らし合わせを**行わなかった**理由（凍った起動: `stop_not_recorded:…`・`operator_hold_not_recorded:…`）。この欄がある時、
   * `settled` の時刻は書かない（証拠を集めていない。レビュー 4 回目）。
   */
  settlementSkipped?: string;
  /**
   * 実施を終える理由の、2 つ目の残し方（レビュー 4 回目の M2）: 再開できる止めた行が効いている間に見つかった理由と、その止めた行の hash。
   * 実施を終える印（`retirement.json`）を書く**前**に、ここに残す。印が書けなくても、この欄がある間、入口は再開を受けない。
   */
  retirementPending?: RetirementMarker;
}

export interface LiveDriverOptions {
  readonly live: LiveRunning;
  /** 記録のファイルを置く directory（無ければ作る。持ち主だけ。確かめるだけの起動では作らない）。 */
  readonly recordsDir: string;
  /** 段の印（試験が、その段で落とす・待たせるために使う。本物の道では渡さない）。 */
  readonly onStage?: (stage: string) => void | Promise<void>;
  readonly attemptTimeoutMs?: number;
  /** 1 回の `purchase` の中で、照らし合わせ（見届け）を待つ時間。 */
  readonly settleWaitMs?: number;
  readonly pollMs?: number;
  /** ファイルの書き方（既定は `writeFileAtomic`。試験が、失敗する書き方を渡すために使う。本物の道では渡さない）。 */
  readonly writeFile?: (file: string, text: string) => void;
}

export interface PurchaseOutcome {
  readonly attempt: string;
  /** 始める前に拒んだ理由（数の記録に何も残っていない）。 */
  readonly refused?: string;
  readonly status?: RecordStatus;
  readonly stop?: string;
  readonly purchase?: LedgerOutcome;
  readonly links?: readonly LinkResult[];
  /** 数の記録が、決まった結果の行を拒んだ種類（あれば）。 */
  readonly ledgerRefused?: readonly string[];
  /**
   * この起動で、止める行・実施を終える印（`stop_not_recorded:<理由>`）か、運用者の保留の印（`operator_hold_not_recorded:<理由>`）が
   * 書けなかった。**続けられない**: 進め方（`driver-run.ts`）は、これを見て、その起動を終える。
   */
  readonly notRecorded?: string;
}

export interface VerifiedPurchase {
  readonly attempt: string;
  /** 数の記録の、購入の結果（決着していなければ `unresolved`）。 */
  readonly ledger: string;
  readonly ok: boolean;
  /** 見届けの根拠: Router の見届けの行か、道具が自分で確かめた確定（block の hash）か。成功した購入だけ。 */
  readonly witness?: "router_witness_row" | "driver_finalized_inclusion";
  readonly problems: readonly string[];
}

export interface LiveDriver {
  purchase(input: { readonly attempt: string; readonly orderId: string }): Promise<PurchaseOutcome>;
  /** 進んでいる購入の要求を切る（結果は証拠で決まる）。 */
  cancel(): void;
  /**
   * 起動の後に 1 回呼ぶ: 数の記録の全ての試みを、記録のファイルと合わせる。成功した購入は、開き直して確かめ直す。
   * そろっていれば `undefined`。そうでなければ、始められない理由（合わない時は、数の記録を止めてある）。
   */
  startup(): Promise<string | undefined>;
  /** 始めてよいか。始められない理由か `undefined`。止める条件を見つけたら、数の記録を止める。 */
  hold(): Promise<string | undefined>;
  /** 1 件の照らし合わせ（`waitMs` の間、決まるまで読み直す）。 */
  settle(attempt: string, waitMs?: number): Promise<PurchaseOutcome>;
  /** 未決の試みを全て照らし合わせる（照らし合わせだけの起動で使う）。 */
  settleAll(waitMs?: number): Promise<readonly PurchaseOutcome[]>;
  /** 保存した記録を開き直し、今の証拠と比べ直す（全ての輪・承認の身元・数の記録の結果）。何も書かない。 */
  reverify(attempt: string): Promise<{ readonly ok: boolean; readonly problems: readonly string[] }>;
  /**
   * **読むだけ**の確かめ（確かめるだけの起動で使う）: 数の記録の全ての試みについて、成功した購入を開き直して確かめ直す。見届けの行が無い購入は、
   * 2 つの取引が確定した block の列に載っていること（block の hash で）を、道具が自分で確かめる。数の記録・印・記録のファイルに、何も書かない。
   */
  verifyCompleted(): Promise<readonly VerifiedPurchase[]>;
  /** **読むだけ**: 今の止めた理由（無ければ `null`）・実施を終えたか・未決の予約の数・運用者の保留（無ければ `null`）。何も書かない。 */
  inspect(): { readonly stopped: string | null; readonly retired: boolean; readonly unresolved: number; readonly operatorHold: string | null; readonly notRecorded: string | null };
  /** 上限の表（保存もする。確かめるだけの起動では保存しない）。 */
  report(): LimitsReport;
}

const TRANSFER = toEventSelector("Transfer(address,address,uint256)");
const AUTHORIZATION_USED = toEventSelector("AuthorizationUsed(address,bytes32)");
const AUTHORIZATION_STATE = toFunctionSelector("authorizationState(address,bytes32)");
const QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]*)$/;
const HASH = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const UINT = /^(?:0|[1-9][0-9]{0,77})$/;
const SIGNED_INT = /^(?:0|-?[1-9][0-9]{0,77})$/;
/** facilitator の journal の行の種類（核 `tools/evm-facilitator.ts` の `JournalRecord` の全て）。 */
const FACILITATOR_ROW_TYPES: readonly unknown[] = ["submit_intent", "aborted_before_send", "submitted", "settled", "reverted", "resolved_by_operator", "gas_cap_init", "gas_cap_raise"];
/**
 * Router の journal の行いの名前で、核が受けるもの（`src/core/mainnet-records.ts` の `reduceMarkedRow` と同じ集まり）: 配備の 2 つ・受取先の
 * 登録・返金・注文の決済／証拠／発行／見届け／状態を終える行・保管の期限。
 */
const CREDENTIAL_EXPIRED_EVENT = "handover_credential_expired";
const knownRouterEvent = (event: string): boolean =>
  event === DEPLOYMENT_HALTED_EVENT || event === DEPLOYMENT_HALT_RELEASED_EVENT || event === MARKED_RECIPIENT_EVENT || REFUND_EVENTS.has(event) || isMarkedObservationRow(event) || event === CREDENTIAL_EXPIRED_EVENT;
const quantity = (value: unknown): bigint | undefined => (typeof value === "string" && QUANTITY.test(value) && value.length <= 66 ? BigInt(value) : undefined);
const lower = (value: unknown): string => (typeof value === "string" ? value.toLowerCase() : "");
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** journal の数の欄（10 進の文字列か、安全な整数）を、10 進の文字列にして形を確かめる。 */
const decimal = (value: unknown): string => fieldOf.uint(typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : value);

/**
 * ndjson の記録を読む。**全ての行が、改行で終わる 1 つの JSON の object** であること。最後の行が改行で終わっていない（書いている途中・切れた）・
 * 空の行・JSON でない行・object でない行があれば、**読めない**（`undefined`）: 「その行は無い」とは言わない（レビュー 1 回目の should-fix 1。
 * 切れた所に、止める行があるかもしれない）。空のファイルは、行が無い（`[]`）。
 */
function rowsOf(file: string): Record<string, unknown>[] | undefined {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  if (text === "") return [];
  if (!text.endsWith("\n")) return undefined;
  const rows: Record<string, unknown>[] = [];
  for (const line of text.slice(0, -1).split("\n")) {
    try {
      const row: unknown = JSON.parse(line);
      if (!isRecord(row)) return undefined;
      rows.push(row);
    } catch {
      return undefined;
    }
  }
  return rows;
}

function authorizationOfRow(row: Record<string, unknown>): Authorization {
  return { from: fieldOf.address(row["from"]), to: fieldOf.address(row["to"]), value: decimal(row["value"]), validAfter: decimal(row["validAfter"]), validBefore: decimal(row["validBefore"]), nonce: fieldOf.hash(row["nonce"]) };
}

/**
 * Router の journal から、この署名の注文と、配備の停止を読む。行の形が違えば（行いの名前が無い・停止の行に通し番号が無い・停止を解く行が
 * どの停止かを名指していない）、どちらも「読めない」。注文の欄は、欄ごとの決まった形だけを返す（違う形は、決まった符号）。
 */
export function routerEvidenceOf(file: string, signed: Authorization | undefined): { readonly order: Seen<RouterOrder>; readonly halted: Seen<boolean> } {
  const rows = rowsOf(file);
  const unreadable = { order: UNREADABLE, halted: UNREADABLE };
  // 空の journal は「読めない」（レビュー 2 回目の should-fix 4: 「停止は無い」と言わない。動いている Router の journal には、頭の行がある）。
  if (rows === undefined || rows.length === 0) return unreadable;
  const patchOf = (row: Record<string, unknown>): Record<string, unknown> => (isRecord(row["patch"]) ? row["patch"] : {});
  for (const [index, row] of rows.entries()) {
    // 最初の行だけは、journal の頭の行（`journal_feature`）でもよい。
    if (index === 0 && isRecord(row["journal_feature"]) && row["event"] === undefined) continue;
    const event = row["event"];
    // 行いの名前は、核が受ける名前だけ（`knownRouterEvent`）。知らない名前の行がある journal は、読めない（停止の行の綴り違いかもしれない）。
    if (typeof event !== "string" || !knownRouterEvent(event)) return unreadable;
    // 配備の行は、配備の行の id だけ。ほかの行は、その id を名乗らない（核の `reduceMarkedRow` と同じ）。
    const deployment = event === DEPLOYMENT_HALTED_EVENT || event === DEPLOYMENT_HALT_RELEASED_EVENT;
    if (deployment !== (row["paymentId"] === DEPLOYMENT_ROW_ID)) return unreadable;
    if (event === DEPLOYMENT_HALTED_EVENT && !Number.isSafeInteger(row["seq"])) return unreadable;
    if (event === DEPLOYMENT_HALT_RELEASED_EVENT && !Number.isSafeInteger(patchOf(row)["haltSeq"])) return unreadable;
  }
  const released = new Set(rows.filter((r) => r["event"] === DEPLOYMENT_HALT_RELEASED_EVENT).map((r) => patchOf(r)["haltSeq"]));
  const halted = present(rows.some((r) => r["event"] === DEPLOYMENT_HALTED_EVENT && !released.has(r["seq"])));
  if (signed === undefined) return { order: ABSENT, halted };
  const bound = rows.filter((r) => r["event"] === "source_credential_bound" && lower(patchOf(r)["nonce"]) === signed.nonce && lower(patchOf(r)["from"]) === signed.from);
  if (bound.length === 0) return { order: ABSENT, halted };
  const rawPaymentId = bound[0]!["paymentId"];
  const own = rows.filter((r) => r["paymentId"] === rawPaymentId);
  const settledRow = own.find((r) => r["event"] === "source_settled");
  const witnessRow = own.filter((r) => r["event"] === "source_reconciled").at(-1);
  const inclusionOf = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
  let settled: RouterOrder["settled"];
  if (settledRow !== undefined) {
    const patch = patchOf(settledRow);
    const inclusion = inclusionOf(inclusionOf(patch["evidence"])["inclusion"]);
    settled = { txRef: fieldOf.hash(patch["txRef"]), eventId: fieldOf.hash(patch["eventId"]), payer: fieldOf.address(patch["payer"]), blockNumber: decimal(inclusion["blockNumber"]), blockHash: fieldOf.hash(inclusion["blockHash"]) };
  }
  let witness: RouterOrder["witness"];
  if (witnessRow !== undefined) {
    const patch = patchOf(witnessRow);
    const inclusion = inclusionOf(patch["inclusion"]);
    // 確定の anchor（本番の行は、どの結果でも持つ。取り込みの無い結果 `unused_after_expiry`・`canceled` は、anchor だけ）。
    const anchor = isRecord(patch["finalizedAnchor"]) ? { number: decimal(patch["finalizedAnchor"]["number"]), hash: fieldOf.hash(patch["finalizedAnchor"]["hash"]) } : undefined;
    witness = { outcome: fieldOf.status(patch["outcome"], WITNESS_OUTCOMES), txRef: fieldOf.hash(inclusion["txRef"]), blockNumber: decimal(inclusion["blockNumber"]), blockHash: fieldOf.hash(inclusion["blockHash"]), ...(anchor === undefined ? {} : { anchor }) };
  }
  const order: RouterOrder = {
    orders: new Set(bound.map((r) => r["paymentId"])).size,
    // その支払いの id に、署名を結びつけた行の数（別の署名を結びつけた行も数える）。
    bindings: own.filter((r) => r["event"] === "source_credential_bound").length,
    paymentId: fieldOf.paymentId(rawPaymentId),
    bound: authorizationOfRow(patchOf(bound[0]!)),
    ...(settled === undefined ? {} : { settled }),
    authorizations: own.filter((r) => r["event"] === "handover_authorization").map((r) => authorizationOfRow(patchOf(r))),
    issued: own
      .filter((r) => r["event"] === "handover_issued")
      .map((r) => {
        const expiresAtMs = patchOf(r)["expiresAtMs"];
        return { headerSha256: fieldOf.sha256(patchOf(r)["headerSha256"]), expiresAtMs: typeof expiresAtMs === "number" && Number.isSafeInteger(expiresAtMs) && expiresAtMs > 0 ? expiresAtMs : 0 };
      }),
    ...(witness === undefined ? {} : { witness }),
  };
  return { order: present(order), halted };
}

/** facilitator の journal から、この署名の送信と、保留（残高が勘定の範囲の外 = 退役）を読む。行の種類の無い行があれば、どちらも「読めない」。 */
export function facilitatorEvidenceOf(file: string, signed: Authorization | undefined): { readonly send: Seen<FacilitatorSend>; readonly held: Seen<boolean> } {
  const rows = rowsOf(file);
  const unreadable = { send: UNREADABLE, held: UNREADABLE };
  // 空の journal・知らない種類の行は「読めない」（レビュー 2 回目の should-fix 4。動いている facilitator の journal には、上限の最初の行がある）。
  if (rows === undefined || rows.length === 0 || rows.some((r) => typeof r["type"] !== "string" || !FACILITATOR_ROW_TYPES.includes(r["type"]))) return unreadable;
  // 上限の行（`gas_cap_raise`）の形（核の再生 `tools/evm-facilitator.ts` と同じ決まり）:
  // - 保留の行 = 見た残高の欄がある。範囲の 2 つの欄（符号つき）が必ずあり、足す額は 0 で、入れた額・損失の欄を持たない。
  // - そうでない行 = 範囲の欄を持たず、足す額・入れた額・損失のどれかが 0 でない。
  // - **保留は解けない**: 保留の後に上限の行がある journal は、核が受けない形。
  // どれかに合わなければ「読めない」（範囲の欄の欠けた保留の行を「保留でない」と読まない）。
  let holds = 0;
  for (const row of rows) {
    if (row["type"] !== "gas_cap_raise") continue;
    if (holds > 0 || typeof row["network"] !== "string") return unreadable;
    const amount = (name: string): bigint | undefined | "bad" => (row[name] === undefined ? undefined : typeof row[name] === "string" && UINT.test(row[name]) ? BigInt(row[name]) : "bad");
    const [add, funded, loss] = [amount("addWei"), amount("addFundedWei"), amount("lossWei")];
    if (add === "bad" || funded === "bad" || loss === "bad") return unreadable;
    if (row["observedBalanceWei"] !== undefined) {
      const signedOk = (value: unknown): boolean => typeof value === "string" && SIGNED_INT.test(value);
      if (amount("observedBalanceWei") === "bad" || !signedOk(row["expectedLowWei"]) || !signedOk(row["expectedHighWei"])) return unreadable;
      if ((add ?? 0n) !== 0n || funded !== undefined || loss !== undefined) return unreadable;
      holds += 1;
    } else {
      if (row["expectedLowWei"] !== undefined || row["expectedHighWei"] !== undefined) return unreadable;
      if ((add ?? 0n) === 0n && (funded ?? 0n) === 0n && (loss ?? 0n) === 0n) return unreadable;
    }
  }
  const held = present(holds > 0);
  if (signed === undefined) return { send: ABSENT, held };
  const intents = rows.filter((r) => r["type"] === "submit_intent" && lower(r["nonce"]) === signed.nonce && lower(r["from"]) === signed.from);
  if (intents.length === 0) return { send: ABSENT, held };
  const keys = new Set(intents.map((r) => r["key"]));
  const own = rows.filter((r) => keys.has(r["key"]));
  const settledRow = own.find((r) => r["type"] === "settled");
  // 失敗した取引の費用の行（レビュー 2 回目の必須 3）。block の番号は、行にあれば。
  const revertedRow = own.find((r) => r["type"] === "reverted");
  return {
    send: present({
      intents: intents.map((r) => ({ authorization: authorizationOfRow(r), txHash: fieldOf.hash(r["txHash"]), txNonce: decimal(r["txNonce"]), reservedWei: decimal(r["gasReservedWei"]) })),
      ...(settledRow === undefined ? {} : { settled: { hash: fieldOf.hash(settledRow["hash"]), blockNumber: decimal(settledRow["blockNumber"]), costWei: decimal(settledRow["gasUsedWei"]) } }),
      ...(revertedRow === undefined ? {} : { reverted: { hash: fieldOf.hash(revertedRow["hash"]), ...(revertedRow["blockNumber"] === undefined ? {} : { blockNumber: decimal(revertedRow["blockNumber"]) }), costWei: decimal(revertedRow["gasUsedWei"]) } }),
      aborted: own.some((r) => r["type"] === "aborted_before_send"),
    }),
    held,
  };
}

export interface LedgerHistory {
  readonly originalApprovalId: string;
  /** 最初の承認と、再開の承認（順に）。 */
  readonly approvals: readonly string[];
  readonly stops: readonly { readonly reason: string; readonly hash: string; readonly resumedBy?: string }[];
  /** 購入の予約がある試み（予約の順）。 */
  readonly attempts: readonly string[];
  /** 試みごとの、購入の決着した結果（決着していなければ、欄が無い）。 */
  readonly purchases: Readonly<Record<string, string>>;
  /**
   * 試みごとの、**購入の予約の行を書いた時に効いていた承認の id**（行の順で決まる: 最初の承認か、その前の最後の再開の行の承認）。
   * 記録のファイルの承認の id は、これと同じであること（レビュー 2 回目の should-fix 1: 「数の記録のどれかの承認」では足りない）。
   */
  readonly approvalOf: Readonly<Record<string, string>>;
  /** 試みごとの、種類ごとの今の結果（結果の無い予約は `open`。「分からない」は `unknown`）。 */
  readonly kinds: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** 許しの行（`grant`）が 1 つでもある試み。 */
  readonly granted: readonly string[];
}

/** 数の記録のファイルから、承認・止めた行・再開の行・試みと購入の結果を読む（読むだけ）。 */
export function ledgerHistoryOf(file: string): LedgerHistory | undefined {
  const rows = rowsOf(file);
  if (rows === undefined || rows[0]?.["type"] !== "init" || rows.some((r) => typeof r["type"] !== "string")) return undefined;
  const stops: { reason: string; hash: string; resumedBy?: string }[] = [];
  const reservedWei = new Map<string, bigint>();
  const attempts: string[] = [];
  // 試みの id を欄の名前にする表は、親を持たない object（`constructor` のような id を、既にある欄と取り違えない）。
  const purchases = Object.create(null) as Record<string, string>;
  const approvalOf = Object.create(null) as Record<string, string>;
  const kinds = Object.create(null) as Record<string, Record<string, string>>;
  const granted: string[] = [];
  const approvals = [String(rows[0]["approvalId"])];
  let active = false;
  for (const row of rows) {
    const attempt = String(row["attempt"]);
    const wei = typeof row["wei"] === "string" && UINT.test(row["wei"]) ? BigInt(row["wei"]) : undefined;
    if (row["type"] === "reserve" && row["kind"] === "purchase" && !attempts.includes(attempt)) (attempts.push(attempt), (approvalOf[attempt] = approvals.at(-1)!));
    if (row["type"] === "reserve" && typeof row["kind"] === "string") (kinds[attempt] ??= Object.create(null) as Record<string, string>)[row["kind"]] = "open";
    if ((row["type"] === "result" || row["type"] === "reconcile") && typeof row["kind"] === "string" && typeof row["outcome"] === "string") (kinds[attempt] ??= Object.create(null) as Record<string, string>)[row["kind"]] = row["outcome"];
    if (row["type"] === "grant" && !granted.includes(attempt)) granted.push(attempt);
    if (row["type"] === "reserve" && row["kind"] === "gas" && wei !== undefined) reservedWei.set(attempt, wei);
    if ((row["type"] === "result" || row["type"] === "reconcile") && row["kind"] === "purchase" && typeof row["outcome"] === "string" && row["outcome"] !== "unknown") purchases[attempt] = row["outcome"];
    if (row["type"] === "stop" && !active) (stops.push({ reason: String(row["reason"]), hash: String(row["hash"]) }), (active = true));
    if ((row["type"] === "result" || row["type"] === "reconcile") && row["kind"] === "gas" && wei !== undefined && wei > (reservedWei.get(attempt) ?? 0n) && !active) (stops.push({ reason: "gas_actual_over_reserved", hash: String(row["hash"]) }), (active = true));
    if (row["type"] === "resume") approvals.push(String(row["approvalId"]));
    if (row["type"] === "resume" && active) ((stops.at(-1)!.resumedBy = String(row["approvalId"])), (active = false));
  }
  return { originalApprovalId: approvals[0]!, approvals, stops, attempts, purchases, approvalOf, kinds, granted };
}

/**
 * **始める前に拒まれた試み**か（レビュー 2 回目の必須 2）。数の記録の証拠だけで決める: その試みの予約が全て「行われなかった」で決着していて、
 * 許しの行が 1 つも無い（門を通っていない・子は何もできなかった）。
 */
export function neverAdmittedOf(history: LedgerHistory, attempt: string): boolean {
  const outcomes = Object.values(history.kinds[attempt] ?? {});
  return outcomes.length > 0 && outcomes.every((outcome) => outcome === "not_performed") && !history.granted.includes(attempt);
}

const DIGEST = /^[0-9a-f]{64}$/;
const APPROVAL_ID = /^[A-Za-z0-9._-]{1,64}$/;
const STOP_REASON = /^[a-z][a-z0-9_]{0,63}$/;
const CODE = /^[A-Za-z0-9_:/.-]{1,120}$/;
const INVALID_CODE = /^invalid_[a-z_]{1,40}$/;
const OUTCOMES: readonly unknown[] = ["succeeded", "failed", "not_performed", "unknown"];
const KINDS: readonly string[] = ["purchase", "buyer_sign", "router_sign", "send", "gas"];
const RECORD_KEYS: readonly string[] = ["v", "attempt", "orderDigest", "approvalId", "scopeSha256", "status", "stop", "refused", "begun", "buyer", "delivery", "finish", "decisions", "links", "ledgerRefused", "evidence", "recovery", "timings", "settlementSkipped", "retirementPending"];
const EVIDENCE_SEEN: readonly string[] = ["buyer", "router", "facilitator", "sourceTx", "sourceUsed", "delivery", "upstreamTx", "gas", "accounts", "finalized", "facilitatorHeld", "deploymentHalted"];

/**
 * **記録のファイルの形の検査**（レビュー 2 回目の should-fix 2。どの起動も、この 1 つを使う: 始める前の数え上げ・確かめ直し・確かめるだけの起動）。
 * 形が合えば `undefined`、合わなければ、最初に見つけた違いの符号（値は出さない）。見るもの: 一番上の欄（知らない欄は無い）・注文の sha256・
 * 状態（決まった語）・承認の id・範囲の sha256・段ごとの時刻・始める前の控え・買い手の答え・上流の答え・終えた時の控え・決めた結果・輪・
 * 最後に集めた証拠（中の欄ごとの形）。状態と中身の組み合わせ（成功の記録には、成功の結果と、全て合った輪がある、など）も見る。
 */
export function purchaseRecordProblemOf(value: unknown, attempt: string): string | undefined {
  if (!isRecord(value)) return "not_object";
  const str = (v: unknown, pattern: RegExp): boolean => typeof v === "string" && pattern.test(v);
  const optional = (v: unknown, ok: (inner: unknown) => boolean): boolean => v === undefined || ok(v);
  const uint = (v: unknown): boolean => str(v, UINT);
  const count = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) >= 0;
  // 外から来た値の欄は、決まった形か、欄ごとの決まった符号（`fieldOf` の `invalid_…`）。
  const coded = (v: unknown, pattern: RegExp): boolean => str(v, pattern) || str(v, INVALID_CODE);
  const hash = (v: unknown): boolean => coded(v, HASH);
  const amount = (v: unknown): boolean => coded(v, UINT);
  const party = (v: unknown): boolean => (isRecord(v) && Object.keys(v).length === 2 && typeof v["short"] === "string" && v["short"].length <= 16 && str(v["sha256"], DIGEST)) || str(v, INVALID_CODE);
  const only = (v: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(v).every((key) => keys.includes(key));
  const auth = (v: unknown): boolean => isRecord(v) && only(v, ["from", "to", "value", "validAfter", "validBefore", "nonce"]) && party(v["from"]) && party(v["to"]) && amount(v["value"]) && amount(v["validAfter"]) && amount(v["validBefore"]) && hash(v["nonce"]);
  const list = (v: unknown, ok: (inner: unknown) => boolean): boolean => Array.isArray(v) && v.every(ok);
  const seen = (v: unknown, ok: (inner: unknown) => boolean): boolean => isRecord(v) && (v["s"] === "absent" || v["s"] === "unreadable" ? Object.keys(v).length === 1 : v["s"] === "present" && Object.keys(v).length === 2 && ok(v["v"]));

  if (!only(value, RECORD_KEYS)) return "unknown_field";
  if (value["v"] !== 1 || value["attempt"] !== attempt) return "identity";
  if (!str(value["orderDigest"], DIGEST)) return "order_digest";
  if (!str(value["approvalId"], APPROVAL_ID) || !str(value["scopeSha256"], DIGEST)) return "approval_fields";
  const status = value["status"];
  if (typeof status !== "string" || !(RECORD_STATUSES as readonly string[]).includes(status)) return "status";
  if (!isRecord(value["timings"]) || !Object.values(value["timings"]).every((t) => typeof t === "number" && Number.isFinite(t) && t >= 0)) return "timings";
  if (!optional(value["stop"], (v) => str(v, STOP_REASON)) || !optional(value["refused"], (v) => str(v, CODE)) || !optional(value["recovery"], (v) => str(v, STOP_REASON))) return "codes";
  // 診断の欄（レビュー 4 回目）: 照らし合わせを行わなかった理由と、実施を終える理由の 2 つ目の残し方（形は `retirement.ts`）。
  if (!optional(value["settlementSkipped"], (v) => str(v, CODE))) return "settlement_skipped";
  if (!optional(value["retirementPending"], (v) => retirementPendingOf(v) !== UNREADABLE_RETIREMENT)) return "retirement_pending";

  const begun = value["begun"];
  const begunOk = (v: unknown): boolean => {
    if (!isRecord(v) || !only(v, ["gas", "gasSigner"]) || !isRecord(v["gas"]) || !isRecord(v["gasSigner"])) return false;
    const [gas, signer] = [v["gas"], v["gasSigner"]];
    return ["gasLimitCeiling", "maxFeePerGasCeilingWei", "l1ReserveWei", "allInWei", "estimateMaxFeePerGas"].every((name) => uint(gas[name])) && Object.keys(gas).length === 5 && uint(signer["balance"]) && count(signer["nonce"]) && Object.keys(signer).length === 2;
  };
  if (!optional(begun, begunOk)) return "begun";

  const buyerOk = (v: unknown): boolean =>
    isRecord(v) &&
    only(v, ["refused", "paidStatus", "paymentId", "headerSha256", "receiptSuccess", "receiptNetwork", "receiptTx", "receiptPayer", "credential", "credentialProblem", "invalid"]) &&
    optional(v["refused"], (x) => str(x, CODE)) &&
    optional(v["paidStatus"], count) &&
    optional(v["paymentId"], (x) => typeof x === "string" && x.length <= 64) &&
    optional(v["headerSha256"], (x) => coded(x, DIGEST)) &&
    optional(v["receiptSuccess"], (x) => typeof x === "boolean") &&
    optional(v["receiptNetwork"], (x) => typeof x === "string" && x.length <= 40) &&
    optional(v["receiptTx"], hash) &&
    optional(v["receiptPayer"], party) &&
    optional(v["credential"], auth) &&
    optional(v["credentialProblem"], (x) => str(x, CODE)) &&
    optional(v["invalid"], (x) => list(x, (code) => str(code, CODE)));
  if (!optional(value["buyer"], buyerOk)) return "buyer";

  const receiptOk = (v: unknown): boolean => isRecord(v) && only(v, ["success", "network", "transaction", "payer"]) && typeof v["success"] === "boolean" && typeof v["network"] === "string" && v["network"].length <= 40 && hash(v["transaction"]) && party(v["payer"]);
  const deliveryOk = (v: unknown): boolean =>
    isRecord(v) &&
    only(v, ["status", "presentedSha256", "presentedNote", "bodySha256", "bodyBytes", "receipt", "receiptProblem"]) &&
    count(v["status"]) &&
    coded(v["presentedSha256"], DIGEST) &&
    v["presentedNote"] === PRESENTED_NOTE &&
    (v["bodySha256"] === "" || str(v["bodySha256"], DIGEST)) &&
    count(v["bodyBytes"]) &&
    optional(v["receipt"], receiptOk) &&
    optional(v["receiptProblem"], (x) => str(x, CODE));
  if (!optional(value["delivery"], deliveryOk)) return "delivery";

  const finishOk = (v: unknown): boolean => isRecord(v) && only(v, ["barrier", "recorded"]) && str(v["barrier"], CODE) && isRecord(v["recorded"]) && Object.values(v["recorded"]).every((x) => str(x, CODE));
  if (!optional(value["finish"], finishOk)) return "finish";

  const decisionOk = (v: unknown): boolean => isRecord(v) && only(v, ["outcome", "evidence", "wei"]) && OUTCOMES.includes(v["outcome"]) && list(v["evidence"], (x) => str(x, CODE)) && optional(v["wei"], uint);
  const decisions = value["decisions"];
  if (!optional(decisions, (v) => isRecord(v) && Object.keys(v).length === KINDS.length && KINDS.every((kind) => decisionOk(v[kind])))) return "decisions";

  const linkOk = (v: unknown): boolean => isRecord(v) && Object.keys(v).length === 3 && (LINK_NAMES as readonly unknown[]).includes(v["link"]) && ["ok", "mismatch", "pending", "unreadable"].includes(v["state"] as string) && str(v["code"], CODE);
  const links = value["links"];
  if (!optional(links, (v) => list(v, linkOk))) return "links";
  if (!optional(value["ledgerRefused"], (v) => list(v, (kind) => typeof kind === "string" && KINDS.includes(kind)))) return "ledger_refused";

  const txOk = (v: unknown): boolean =>
    isRecord(v) &&
    only(v, ["hash", "blockNumber", "blockHash", "timestamp", "sender", "status", "costWei", "transfers", "used", "finalizedBy"]) &&
    hash(v["hash"]) &&
    uint(v["blockNumber"]) &&
    hash(v["blockHash"]) &&
    count(v["timestamp"]) &&
    party(v["sender"]) &&
    (v["status"] === "success" || v["status"] === "reverted") &&
    uint(v["costWei"]) &&
    list(v["transfers"], (t) => isRecord(t) && Object.keys(t).length === 3 && (party(t["from"]) || t["from"] === "") && (party(t["to"]) || t["to"] === "") && uint(t["value"])) &&
    list(v["used"], (u) => isRecord(u) && Object.keys(u).length === 2 && party(u["authorizer"]) && hash(u["nonce"])) &&
    optional(v["finalizedBy"], hash);
  const routerOk = (v: unknown): boolean =>
    isRecord(v) &&
    only(v, ["orders", "bindings", "paymentId", "bound", "settled", "authorizations", "issued", "witness"]) &&
    count(v["orders"]) &&
    count(v["bindings"]) &&
    typeof v["paymentId"] === "string" &&
    v["paymentId"].length <= 64 &&
    auth(v["bound"]) &&
    optional(v["settled"], (s) => isRecord(s) && Object.keys(s).length === 5 && hash(s["txRef"]) && hash(s["eventId"]) && party(s["payer"]) && amount(s["blockNumber"]) && hash(s["blockHash"])) &&
    list(v["authorizations"], auth) &&
    list(v["issued"], (i) => isRecord(i) && Object.keys(i).length === 2 && coded(i["headerSha256"], DIGEST) && count(i["expiresAtMs"])) &&
    optional(
      v["witness"],
      (w) =>
        isRecord(w) &&
        only(w, ["outcome", "txRef", "blockNumber", "blockHash", "anchor"]) &&
        str(w["outcome"], STOP_REASON) &&
        hash(w["txRef"]) &&
        amount(w["blockNumber"]) &&
        hash(w["blockHash"]) &&
        optional(w["anchor"], (a) => isRecord(a) && Object.keys(a).length === 2 && amount(a["number"]) && hash(a["hash"])),
    );
  const costRowOk = (needsBlock: boolean) => (v: unknown): boolean => isRecord(v) && only(v, ["hash", "blockNumber", "costWei"]) && hash(v["hash"]) && (needsBlock ? amount(v["blockNumber"]) : optional(v["blockNumber"], amount)) && amount(v["costWei"]);
  const facilitatorOk = (v: unknown): boolean =>
    isRecord(v) &&
    only(v, ["intents", "settled", "reverted", "aborted"]) &&
    list(v["intents"], (i) => isRecord(i) && Object.keys(i).length === 4 && auth(i["authorization"]) && hash(i["txHash"]) && amount(i["txNonce"]) && amount(i["reservedWei"])) &&
    optional(v["settled"], costRowOk(true)) &&
    optional(v["reverted"], costRowOk(false)) &&
    typeof v["aborted"] === "boolean";
  const markerStates: readonly unknown[] = ["unused", "used", "revoked", "unreadable"];
  const evidenceOk = (v: unknown): boolean => {
    if (!isRecord(v) || !only(v, ["attempt", "markers", ...EVIDENCE_SEEN]) || v["attempt"] !== attempt) return false;
    const markers = v["markers"];
    if (!isRecord(markers) || Object.keys(markers).length !== 3 || !isRecord(markers["buyer"]) || typeof markers["buyer"]["state"] !== "string" || !optional(markers["buyer"]["authorization"], auth) || !only(markers["buyer"], ["state", "authorization"])) return false;
    if (![markers["buyer"]["state"], markers["routerSign"], markers["send"]].every((state) => markerStates.includes(state))) return false;
    return (
      seen(v["buyer"], buyerOk) &&
      seen(v["router"], routerOk) &&
      seen(v["facilitator"], facilitatorOk) &&
      seen(v["sourceTx"], txOk) &&
      seen(v["upstreamTx"], txOk) &&
      seen(v["sourceUsed"], (x) => isRecord(x) && Object.keys(x).length === 2 && typeof x["used"] === "boolean" && hash(x["blockHash"])) &&
      seen(v["delivery"], deliveryOk) &&
      seen(v["gas"], (x) => isRecord(x) && Object.keys(x).length === 4 && uint(x["balanceBefore"]) && uint(x["balanceAfter"]) && count(x["nonceBefore"]) && count(x["nonceAfter"])) &&
      seen(v["accounts"], (x) => isRecord(x) && Object.keys(x).length === 3 && [x["buyer"], x["routerSigner"], x["recipient"]].every((n) => Number.isSafeInteger(n))) &&
      seen(v["finalized"], (x) => isRecord(x) && Object.keys(x).length === 3 && uint(x["number"]) && hash(x["hash"]) && count(x["timestamp"])) &&
      seen(v["facilitatorHeld"], (x) => typeof x === "boolean") &&
      seen(v["deploymentHalted"], (x) => typeof x === "boolean")
    );
  };
  if (!optional(value["evidence"], evidenceOk)) return "evidence";

  // 状態と中身の組み合わせ。
  const purchaseDecision = isRecord(decisions) && isRecord(decisions["purchase"]) ? decisions["purchase"]["outcome"] : undefined;
  const settledParts = decisions !== undefined && links !== undefined && value["evidence"] !== undefined;
  if (status === "reconciled" && !(settledParts && purchaseDecision === "succeeded" && (links as { state: string }[]).length === LINK_NAMES.length && (links as { state: string }[]).every((l) => l.state === "ok"))) return "status_reconciled";
  if (status === "awaiting_witness" && !(settledParts && purchaseDecision === "succeeded")) return "status_awaiting_witness";
  if (status === "failed" && !(settledParts && purchaseDecision === "failed")) return "status_failed";
  if (status === "stopped" && value["stop"] === undefined) return "status_stopped";
  if (status === "refused_before_admission" && (value["refused"] === undefined || value["buyer"] !== undefined || value["delivery"] !== undefined || value["finish"] !== undefined || decisions !== undefined)) return "status_refused";
  if (status !== "preparing" && status !== "refused_before_admission" && begun === undefined) return "status_without_begun";
  return undefined;
}

/**
 * **記録のファイルと、数の記録の突き合わせ**（レビュー 2 回目の should-fix 1・2。どの起動も、この 1 つを使う）。
 * - 範囲の sha256 が、今の承認の範囲と同じ。
 * - 承認の id が、**その試みの購入の予約を書いた時に効いていた承認**と同じ（`LedgerHistory.approvalOf`）。
 * - 状態が、数の記録の購入の結果と合う: 成功 ↔ `reconciled`。失敗 ↔ `failed`。行われなかった ↔ `refused_before_admission`
 *   （数の記録の証拠: 予約が全て「行われなかった」・許しの行が無い）。決着していない ↔ 終わりの状態でない。
 *   成功の記録は、決めた結果が、数の記録の種類ごとの結果と同じ。
 * `stale` = 数の記録は決着しているが、記録のファイルが古い（行を書いた後・記録を書く前に落ちた、か、見届け待ち）: 書ける起動は、証拠から
 * 書き直す。確かめるだけの起動は、そのまま知らせる。
 */
export function ledgerConsistencyOf(record: PurchaseRecord, history: LedgerHistory, scopeSha256: string): { readonly problem?: string; readonly stale?: true } {
  const { attempt } = record;
  if (record.scopeSha256 !== scopeSha256) return { problem: "scope" };
  if (!history.attempts.includes(attempt)) return { problem: "attempt_not_in_ledger" };
  if (history.approvalOf[attempt] !== record.approvalId) return { problem: "approval" };
  const outcome = history.purchases[attempt];
  const { status } = record;
  if (outcome === "succeeded") {
    if (status === "reconciled") {
      const kinds = history.kinds[attempt] ?? {};
      return KINDS.every((kind) => record.decisions?.[kind]?.outcome === kinds[kind]) ? {} : { problem: "decisions_vs_ledger" };
    }
    return status === "awaiting_witness" || status === "finished" || status === "stopped" ? { stale: true } : { problem: "status_vs_ledger" };
  }
  if (outcome === "failed") return status === "failed" ? {} : status === "finished" || status === "begun" ? { stale: true } : { problem: "status_vs_ledger" };
  if (outcome === "not_performed") {
    if (!neverAdmittedOf(history, attempt)) return { problem: "not_performed_but_admitted" };
    return status === "refused_before_admission" ? {} : status === "preparing" ? { stale: true } : { problem: "status_vs_ledger" };
  }
  // 決着していない購入: 終わりの状態の記録は、合わない。
  return status === "reconciled" || status === "failed" || status === "refused_before_admission" || status === "awaiting_witness" ? { problem: "status_vs_ledger" } : {};
}

interface FinalizedBlock {
  readonly number: string;
  readonly hash: string;
  readonly timestamp: number;
}

/**
 * chain の取引を、証拠用の RPC から読む。receipt が無ければ `absent`。読めない・形の違う欄がある・L1 の分（`l1Fee`）が無い・receipt の block が
 * 正規の列に無ければ `unreadable`（L1 の分が無い receipt を「0」にしない: レビュー 1 回目の should-fix 2）。
 * `finalized`（**先に読んだ**確定した block）を渡すと、取引の block の番号がそれ以下で、その番号の block の hash が receipt の block の hash と
 * 同じ時に、`finalizedBy` にその確定した block の hash を入れる（確定した高さより下の block は変わらない）。
 */
async function chainTxOf(io: LiveIo, hash: string, finalized: FinalizedBlock | undefined): Promise<Seen<ChainTx>> {
  if (!HASH.test(hash)) return UNREADABLE;
  try {
    const receipt = await io.rpc("evidence", "eth_getTransactionReceipt", [hash]);
    if (receipt === null) return ABSENT;
    if (!isRecord(receipt) || lower(receipt["transactionHash"]) !== hash) return UNREADABLE;
    const [blockNumber, gasUsed, price, l1] = [quantity(receipt["blockNumber"]), quantity(receipt["gasUsed"]), quantity(receipt["effectiveGasPrice"]), quantity(receipt["l1Fee"])];
    const status = receipt["status"] === "0x1" ? "success" : receipt["status"] === "0x0" ? "reverted" : undefined;
    const [blockHash, sender] = [lower(receipt["blockHash"]), lower(receipt["from"])];
    if (blockNumber === undefined || gasUsed === undefined || price === undefined || l1 === undefined || status === undefined || !Array.isArray(receipt["logs"]) || !HASH.test(blockHash) || !ADDRESS.test(sender)) return UNREADABLE;
    const block = await io.rpc("evidence", "eth_getBlockByNumber", [`0x${blockNumber.toString(16)}`, false]);
    const timestamp = isRecord(block) ? quantity(block["timestamp"]) : undefined;
    if (!isRecord(block) || timestamp === undefined || timestamp > BigInt(Number.MAX_SAFE_INTEGER) || lower(block["hash"]) !== blockHash) return UNREADABLE;
    const transfers: { from: string; to: string; value: string }[] = [];
    const used: { authorizer: string; nonce: string }[] = [];
    for (const log of receipt["logs"] as unknown[]) {
      if (!isRecord(log) || !Array.isArray(log["topics"])) return UNREADABLE;
      if (lower(log["address"]) !== io.usdc.toLowerCase()) continue;
      const topics = (log["topics"] as unknown[]).map(lower);
      if (!topics.every((topic) => HASH.test(topic))) return UNREADABLE;
      if (topics[0] === TRANSFER && topics.length === 3) {
        const data = lower(log["data"]);
        if (!HASH.test(data)) return UNREADABLE;
        transfers.push({ from: `0x${topics[1]!.slice(26)}`, to: `0x${topics[2]!.slice(26)}`, value: BigInt(data).toString() });
      } else if (topics[0] === AUTHORIZATION_USED && topics.length === 3) used.push({ authorizer: `0x${topics[1]!.slice(26)}`, nonce: topics[2]! });
      // ほかの token の log は、数が合わない形で残す（「ちょうど 1 つ」の検査が落とす）。
      else transfers.push({ from: "", to: "", value: "0" });
    }
    const finalizedBy = finalized !== undefined && blockNumber <= BigInt(finalized.number) ? finalized.hash : undefined;
    return present({ hash, blockNumber: blockNumber.toString(), blockHash, timestamp: Number(timestamp), sender, status, costWei: (gasUsed * price + l1).toString(), transfers, used, ...(finalizedBy === undefined ? {} : { finalizedBy }) });
  } catch {
    return UNREADABLE;
  }
}

async function seen<T>(read: () => Promise<T | undefined>): Promise<Seen<T>> {
  try {
    const value = await read();
    return value === undefined ? UNREADABLE : present(value);
  } catch {
    return UNREADABLE;
  }
}

type Loaded = { readonly kind: "ok"; readonly record: PurchaseRecord } | { readonly kind: "missing" } | { readonly kind: "malformed" };

/** 始めた直後に、facilitator が準備できていなかった（買い手の要求を出さない）。 */
class NotReadyAfterBegin extends Error {}

export function liveDriverOf(options: LiveDriverOptions): LiveDriver {
  const { live } = options;
  const { io, scope, ledger, approval } = live;
  const terms = termsOf(scope, io.usdc);
  const stage = async (name: string): Promise<void> => void (await options.onStage?.(name));
  const pollMs = options.pollMs ?? 500;
  /** 確かめるだけの起動: 何も書かない。 */
  const readOnly = live.mode === "verify";
  if (!readOnly) mkdirSync(options.recordsDir, { recursive: true, mode: 0o700 });
  let busy = false;
  let controller: AbortController | undefined;
  /** この起動で、開き直して確かめ直した購入。 */
  const verified = new Set<string>();

  const fileOf = (attempt: string): string => path.join(options.recordsDir, `${attempt}.json`);
  /** 凍った起動か（下の `frozen` を、定義の後に入れる）。 */
  let frozenNow: () => boolean = () => false;
  const write = (file: string, text: string): void => {
    if (readOnly) throw new LiveRefusal("attempt", "verify_only");
    (options.writeFile ?? writeFileAtomic)(file, text);
  };
  // 記録のファイルには、アドレスを「短い形 + 完全なアドレスの sha256」で書く（比べ方は `reconcile.ts` の `sameParty`）。
  /**
   * 試みの記録を書く。**凍った起動（下の `frozen`）では、書けなくても投げない**（レビュー 5 回目の M2）: 凍った後の記録は診断で、書けなかった
   * ことを知らせる道（結果の `notRecorded` → 進め方の `ended` と終了の符号 1）と、進んでいた試みの片付けを、その失敗で止めない。
   */
  const save = (record: PurchaseRecord): void => {
    try {
      write(fileOf(record.attempt), `${JSON.stringify(recorded(record), null, 1)}\n`);
    } catch (error) {
      if (!frozenNow()) throw error;
    }
  };
  const load = (attempt: string): Loaded => {
    let text: string;
    try {
      text = readFileSync(fileOf(attempt), "utf8");
    } catch (error) {
      return (error as { code?: unknown }).code === "ENOENT" ? { kind: "missing" } : { kind: "malformed" };
    }
    try {
      const record: unknown = JSON.parse(text);
      // 形の検査は、どの起動も同じ 1 つ（`purchaseRecordProblemOf`）。
      return purchaseRecordProblemOf(record, attempt) === undefined ? { kind: "ok", record: record as unknown as PurchaseRecord } : { kind: "malformed" };
    } catch {
      return { kind: "malformed" };
    }
  };

  const count = async (address: string): Promise<number | undefined> => {
    const n = quantity(await io.rpc("evidence", "eth_getTransactionCount", [address, "latest"]));
    return n === undefined ? undefined : Number(n);
  };
  const gasSignerNow = async (): Promise<{ balance: string; nonce: number } | undefined> => {
    const [balance, nonce] = [quantity(await io.rpc("evidence", "eth_getBalance", [terms.gasSigner, "latest"])), await count(terms.gasSigner)];
    return balance === undefined || nonce === undefined ? undefined : { balance: balance.toString(), nonce };
  };
  const history = (): LedgerHistory | undefined => ledgerHistoryOf(io.ledgerFile);
  /** 最初に見た、gas の署名者の nonce と、ほかの 3 つのアドレスの取引の数（この実行の前からあった分）。 */
  const baselineFile = path.join(options.recordsDir, "baseline.json");
  type Baseline = { readonly gasNonce: number; readonly buyer: number; readonly routerSigner: number; readonly recipient: number };
  const baselineOf = async (): Promise<Baseline | undefined> => {
    if (existsSync(baselineFile)) {
      try {
        const value: unknown = JSON.parse(readFileSync(baselineFile, "utf8"));
        const ok = isRecord(value) && ["gasNonce", "buyer", "routerSigner", "recipient"].every((name) => Number.isSafeInteger(value[name]) && (value[name] as number) >= 0);
        return ok ? (value as unknown as Baseline) : undefined;
      } catch {
        return undefined;
      }
    }
    // 基準を作れるのは、数の記録に試みが 1 つも無い時だけ（試みの後で失くした基準を、今の chain の様子から作り直さない: 見ていない取引を
    // 基準に含めてしまう）。確かめるだけの起動では、作らない。
    const past = history();
    if (readOnly || past === undefined || past.attempts.length !== 0) return undefined;
    const [gasNonce, buyer, routerSigner, recipient] = [await count(terms.gasSigner), await count(terms.buyer), await count(terms.routerSigner), await count(terms.recipient)];
    if (gasNonce === undefined || buyer === undefined || routerSigner === undefined || recipient === undefined) return undefined;
    const baseline = { gasNonce, buyer, routerSigner, recipient };
    write(baselineFile, JSON.stringify(baseline));
    return baseline;
  };

  /** journal は、ほかのプロセスが書いている途中かもしれない: 「読めない」時は、少し待って読み直す（3 回まで）。 */
  const settled = async <T extends { readonly probe: Seen<unknown> }>(read: () => T): Promise<T> => {
    let out = read();
    for (let again = 0; again < 3 && out.probe.s === "unreadable"; again += 1) {
      await sleep(40);
      out = read();
    }
    return out;
  };
  const routerOf = async (signed: Authorization | undefined) => settled(() => ((r) => ({ ...r, probe: r.halted }))(routerEvidenceOf(io.journalPath, signed)));
  const facilitatorOf = async (signed: Authorization | undefined) => settled(() => ((f) => ({ ...f, probe: f.held }))(facilitatorEvidenceOf(io.facilitatorJournalPath, signed)));

  /** 確定した block（番号・hash・時刻）を読む。 */
  const finalizedNow = async (): Promise<FinalizedBlock | undefined> => {
    const block = await io.rpc("evidence", "eth_getBlockByNumber", ["finalized", false]);
    const [number, timestamp, hash] = isRecord(block) ? [quantity(block["number"]), quantity(block["timestamp"]), lower(block["hash"])] : [undefined, undefined, ""];
    return number === undefined || timestamp === undefined || timestamp > BigInt(Number.MAX_SAFE_INTEGER) || !HASH.test(hash) ? undefined : { number: number.toString(), hash, timestamp: Number(timestamp) };
  };

  /**
   * 証拠を集める。**先に確定した block を読む**（番号と hash）。買い手の署名の状態（`authorizationState`）は、その block の hash に固定して読む
   * （証拠の読み手と同じ形: `{ blockHash, requireCanonical: true }`）: 期限の判断は、同じ block の時刻と状態から行う（レビュー 1 回目の M5）。
   * 取引の確定は、その block を基準に、block の hash で確かめる（`chainTxOf`）。最後に、確定した高さの block を番号で読み直し、hash が同じで
   * なければ、確定した block は「読めない」。
   */
  const collect = async (attempt: string): Promise<AttemptEvidence> => {
    const loaded = load(attempt);
    const record = loaded.kind === "ok" ? loaded.record : undefined;
    const buyerMarker = buyerMarkerOf(io.permitDir, attempt);
    const signed = buyerMarker.state === "used" ? buyerMarker.authorization : undefined;
    const router = await routerOf(signed);
    const facilitator = await facilitatorOf(signed);
    const first = await seen(finalizedNow);
    const anchor = first.s === "present" ? first.v : undefined;
    const intent = facilitator.send.s === "present" ? facilitator.send.v.intents[0] : undefined;
    const sourceTx: Seen<ChainTx> = facilitator.send.s === "unreadable" ? UNREADABLE : intent === undefined ? ABSENT : await chainTxOf(io, intent.txHash, anchor);
    const sourceUsed: AttemptEvidence["sourceUsed"] =
      signed === undefined
        ? ABSENT
        : anchor === undefined
          ? UNREADABLE
          : await seen(async () => {
              const word = lower(await io.rpc("evidence", "eth_call", [{ to: io.usdc.toLowerCase(), data: `${AUTHORIZATION_STATE}${signed.from.slice(2).padStart(64, "0")}${signed.nonce.slice(2)}` }, { blockHash: anchor.hash, requireCanonical: true }]));
              return /^0x0{63}[01]$/.test(word) ? { used: word.endsWith("1"), blockHash: anchor.hash } : undefined;
            });
    const delivery: Seen<Delivery> = record === undefined ? UNREADABLE : record.delivery === undefined ? ABSENT : present(record.delivery);
    const upstreamHash = record?.delivery?.receipt?.transaction;
    const upstreamTx: Seen<ChainTx> = record === undefined ? UNREADABLE : upstreamHash === undefined ? ABSENT : await chainTxOf(io, upstreamHash, anchor);
    const before = record?.begun?.gasSigner;
    const gas = await seen(async () => {
      const now = await gasSignerNow();
      return before === undefined || now === undefined ? undefined : { balanceBefore: before.balance, balanceAfter: now.balance, nonceBefore: before.nonce, nonceAfter: now.nonce };
    });
    const accounts = await seen(async () => {
      const baseline = await baselineOf();
      const [buyer, routerSigner, recipient] = [await count(terms.buyer), await count(terms.routerSigner), await count(terms.recipient)];
      return baseline === undefined || buyer === undefined || routerSigner === undefined || recipient === undefined ? undefined : { buyer: buyer - baseline.buyer, routerSigner: routerSigner - baseline.routerSigner, recipient: recipient - baseline.recipient };
    });
    // 確定した高さの block を、番号で読み直す: hash が、最初に読んだ確定した block と同じであること。
    const finalized: AttemptEvidence["finalized"] =
      anchor === undefined
        ? UNREADABLE
        : await seen(async () => {
            const block = await io.rpc("evidence", "eth_getBlockByNumber", [`0x${BigInt(anchor.number).toString(16)}`, false]);
            return isRecord(block) && lower(block["hash"]) === anchor.hash ? anchor : undefined;
          });
    return {
      attempt,
      markers: { buyer: buyerMarker, routerSign: permitMarkerStateOf(io.permitDir, "router_sign", attempt), send: permitMarkerStateOf(io.permitDir, "send", attempt) },
      buyer: record === undefined ? UNREADABLE : record.buyer === undefined ? ABSENT : present(record.buyer),
      router: router.order,
      facilitator: facilitator.send,
      sourceTx,
      sourceUsed,
      delivery,
      upstreamTx,
      gas,
      accounts,
      finalized,
      facilitatorHeld: facilitator.held,
      deploymentHalted: router.halted,
    };
  };

  /**
   * 止める行（または、実施を終える印）が書けなかった理由。1 度立ったら、**この起動の間は下りない**: 次を始めず、結果の行も照らし合わせの行も
   * 1 つも書かない（`finish` も、その後のどの照らし合わせも。止める理由が、次に集めた証拠から消えていても。レビュー 3 回目の M3）。
   * 予約は全て、次の起動に残る。
   */
  let stopFailed: string | undefined;
  /** 運用者の保留の印が書けなかった理由（下の「運用者の保留」）。`stopFailed` と同じに、この起動の間は下りず、何も進めない。 */
  let holdFailed: string | undefined;
  /**
   * **凍った起動**（どちらかが立っている）。この起動の間、次のほかは**何も書かない**（レビュー 4 回目の should-fix: 決まりを、ここに書く）:
   *
   * - 進んでいた試みの片付け（安全の側）: 門を閉じる・完了の関門・その試みの 2 つの許しの取り消し（`attempt.ts` の `finish`。結果の行は
   *   書かせない: `withholdResults`）・その試みの買い手の印の取り消し。
   * - その試みの記録（`records/<試み>.json`）の診断の欄: 状態 `finished`・`finish`（`withheld`）・`refused`・`settlementSkipped`・時刻
   *   （`settled` の時刻は書かない）・`retirementPending`。
   * - 上限の表（`limits.json`・`limits.md`。先頭に、書けなかったことが出る）。
   *
   * 書かないもの: 数の記録のどの行（結果・照らし合わせ・止める行）も。ほかの試みの印の取り消し。証拠の読み取りと、決めた結果・輪・証拠の
   * 保存。保留の印・実施を終える印の書き直し。新しい試みの記録。`settleOnce` は、記録の有無を見る前に戻る。
   */
  const frozen = (): boolean => stopFailed !== undefined || holdFailed !== undefined;
  frozenNow = frozen;
  /** 書けなかったこと（結果の欄 `notRecorded`・上限の表・`hold` の答えに出る。止める行・実施を終える印が先）。 */
  const failureNow = (): string | undefined => (stopFailed !== undefined ? `stop_not_recorded:${stopFailed}` : holdFailed !== undefined ? `operator_hold_not_recorded:${holdFailed}` : undefined);
  const noted = <T extends PurchaseOutcome>(outcome: T): T => ((failure) => (failure === undefined ? outcome : { ...outcome, notRecorded: failure }))(failureNow());
  /**
   * 実施を終える理由（`retirement.ts`。再開できる止めた行が効いている間に見つかった理由）。残し方は 2 つ: 印（`retirement.json`）と、試みの
   * 記録の `retirementPending`。どちらかがあれば、終える側（読めない印・形の違う欄も）。
   */
  const retirementFile = path.join(options.recordsDir, "retirement.json");
  // 読めない試みの記録は、ここでは飛ばす（`"skip"`）: 下の数え上げが、数の記録に残る止める行で止める。再開を決める入口は、飛ばさない。
  const retirement = (): RetirementMarker | undefined => retirementSignalOf(options.recordsDir, "skip");
  /** 数の記録の、再開していない止めた行。 */
  const ledgerStop = (): { readonly reason: string; readonly hash: string } | undefined => {
    const last = history()?.stops.at(-1);
    return last !== undefined && last.resumedBy === undefined ? last : undefined;
  };
  /** 今、効いている止めた理由。実施を終える印があれば、その理由が先に立つ。 */
  const activeStop = (): string | undefined => retirement()?.reason ?? ledgerStop()?.reason;
  /** この数の記録での実施を終えたか（数の記録が読めない・実施を終える印がある・再開できない理由で止まっている）。 */
  const retiredNow = (): boolean => {
    if (history() === undefined || retirement() !== undefined) return true;
    const stop = ledgerStop();
    return stop !== undefined && recoveryClassOfStop(stop.reason) === "retires_exercise";
  };
  /** 数の記録を止める。止めた行（または、実施を終える印）が残っていれば `true`（既に、同じ重さ以上で止まっている時を含む）。 */
  /**
   * `attempt` = その理由を見つけた試み（あれば）。実施を終える印を書く前に、その試みの記録に、同じ理由を残す（2 つ目の残し方）。
   * **書き込みが投げたら、書けていない**（レビュー 4 回目の M3 (a)）: 後で読めても、書けたことにしない。
   */
  const stopLedger = (reason: string, attempt?: string): boolean => {
    if (readOnly) return false;
    // この起動で、既に書けなかった: 書けたことにはならない（凍ったまま）。
    if (stopFailed !== undefined) return false;
    if (retirement() !== undefined) return true;
    const active = ledgerStop();
    if (active !== undefined) {
      // 既に、実施を終える理由で止まっている。または、新しい理由も「再開できる」: 今の止めた行で足りる。
      if (recoveryClassOfStop(active.reason) !== "resume_by_one_approval" || recoveryClassOfStop(reason) !== "retires_exercise") return true;
      // 再開できる止めた行が効いている間に、実施を終える理由が見つかった: 数の記録は 2 つ目の止める行を受けないので、印に残す
      // （印の理由が先に立つ。入口は、印がある間、再開の承認を受けない）。書けなければ、止める行が書けなかった時と同じ。
      const pending: RetirementMarker = { reason: retirementReasonOf(reason), stopHash: active.hash };
      // **先に**、2 つ目の独立した残し方（別のファイル: その試みの記録）。印が書けなくても、こちらが残っていれば、入口は再開を受けない。
      // どちらも、この試みの結果の行より前（呼ぶ側は、これが `false` なら結果の行を書かない: 予約は未決のまま残る）。
      if (attempt !== undefined) {
        try {
          const loaded = load(attempt);
          if (loaded.kind === "ok") {
            loaded.record.retirementPending ??= pending;
            save(loaded.record);
          }
        } catch {
          // 記録に残せなかった: 印が書ければ足りる。印も書けなければ、下で凍る（何も残っていないことは、task 書の限界）。
        }
      }
      let wrote = false;
      try {
        writeRetirementMarker(retirementFile, pending, Date.now(), options.writeFile ?? writeFileAtomic);
        wrote = true;
      } catch {
        // 投げたら、書けていない。
      }
      if (!wrote || readRetirementMarker(retirementFile) === undefined) {
        stopFailed = reason;
        return false;
      }
      return true;
    }
    let wrote = false;
    try {
      ledger.stop(reason);
      wrote = true;
    } catch (error) {
      // 理由の形が記録に合わない時も、止めることは落とさない（決まった理由で止める）。
      if (error instanceof LedgerRefusal && error.code === "invalid_argument") {
        try {
          ledger.stop("driver_stop");
          wrote = true;
        } catch {
          // 既に止まっている・書けない: 下の `stopFailed` で、この起動の間は次を始めない。
        }
      }
    }
    // 止める行が書けなかった（書き込みが投げた。または、記録に止めた行が無い）: この起動の間、次を始めない。
    if (!wrote || ledgerStop() === undefined) {
      stopFailed = reason;
      return false;
    }
    return true;
  };

  const report = (): LimitsReport => {
    const past = history();
    const reservations: { kind: LedgerKind; state: "open" | "unresolved"; wei?: bigint }[] = [];
    for (const attempt of past?.attempts ?? []) {
      for (const kind of ["purchase", "buyer_sign", "router_sign", "send", "gas"] as const) {
        const view = ledger.reservation(kind, attempt);
        if (view !== undefined && view.state !== "resolved") reservations.push({ kind, state: view.state, ...(view.wei === undefined ? {} : { wei: view.wei }) });
      }
    }
    const out = limitsReportOf({ limits: scope.limits, counts: ledger.counts(), reservations, approval: { id: approval.id, scopeSha256: approval.scopeSha256, resumesStop: approval.resumesStop }, original: { approvalId: past?.originalApprovalId ?? "unreadable" }, stops: past?.stops ?? [], ...((marker) => (marker === undefined ? {} : { retirement: marker }))(retirement()), ...((failure) => (failure === undefined ? {} : { notRecorded: failure }))(failureNow()) });
    if (!readOnly) {
      try {
        write(path.join(options.recordsDir, "limits.json"), `${JSON.stringify({ rows: out.rows, approval: out.approval, stops: out.stops, retired: out.retired, notRecorded: out.notRecorded }, null, 1)}\n`);
        write(path.join(options.recordsDir, "limits.md"), `${out.text}\n`);
      } catch {
        // 表のファイルが書けなくても、表そのもの（呼ぶ側が出す）は返す。
      }
    }
    return out;
  };

  /**
   * 決まった結果を、数の記録に書く（まだ決着していない種類だけ）。`written` = 書いた。`resolved` = 既に決着している。`undecided` = 結果が
   * 「分からない」ので書かない。`refused` = 数の記録が拒んだ（呼ぶ側が、その種類を知らせる）。
   */
  const apply = (attempt: string, kind: LedgerKind, outcome: LedgerOutcome, wei?: bigint): "written" | "resolved" | "undecided" | "refused" => {
    const view = ledger.reservation(kind, attempt);
    if (view === undefined || view.state === "resolved") return "resolved";
    if (outcome === "unknown") return "undecided";
    try {
      // この起動の、結果の無い予約（`finish` が途中で止まった）は結果の行。未決は照らし合わせの行。
      if (view.state === "open") ledger.result(kind, attempt, outcome, wei);
      else ledger.reconcile(kind, attempt, outcome, wei);
      return "written";
    } catch (error) {
      if (error instanceof LedgerRefusal) return "refused";
      throw error;
    }
  };

  const decisionsOf = (actions: ActionDecisions, purchase: KindDecision): NonNullable<PurchaseRecord["decisions"]> => {
    const plain = (d: KindDecision & { wei?: bigint }) => ({ outcome: d.outcome, evidence: d.evidence, ...(d.wei === undefined ? {} : { wei: d.wei.toString() }) });
    return { purchase: plain(purchase), buyer_sign: plain(actions.buyerSign), router_sign: plain(actions.routerSign), send: plain(actions.send), gas: plain(actions.gas) };
  };

  const missingRecordStop = (loaded: Loaded): string => (loaded.kind === "missing" ? "purchase_record_missing" : "purchase_record_malformed");

  /** 1 回の照らし合わせ。 */
  const settleOnce = async (attempt: string): Promise<PurchaseOutcome & { readonly done: boolean }> => {
    if (readOnly) throw new LiveRefusal("attempt", "verify_only");
    // 止める行・実施を終える印・運用者の保留の印が、この起動で書けなかった: この起動の間は、何も書かない（印も取り消さない・証拠も
    // 集めない・結果の行も記録も書かない）。予約は全て、次の起動に残る（レビュー 3 回目の M3）。**記録の有無を見る前に戻る**
    // （レビュー 4 回目: 凍った起動は、記録の無い試みのために、止める行も書こうとしない）。
    if (frozen()) return { attempt, status: "finished", purchase: "unknown", done: true };
    // 数の記録にある試みの記録のファイルが、無い・壊れている: 証拠がそろわないので、止める（結果の行は書かない）。
    const first = load(attempt);
    if (first.kind !== "ok") {
      const reason = missingRecordStop(first);
      const stopped = stopLedger(reason);
      return { attempt, status: "stopped", ...(stopped ? { stop: activeStop() ?? reason } : {}), purchase: "unknown", done: true };
    }
    // **何かをする前に**、記録を数の記録と突き合わせる（範囲・その試みの承認・状態。どの起動も同じ 1 つの検査 `ledgerConsistencyOf`）。
    // 合わない記録は、照らし合わせない: 印を取り消さず、結果の行も書かず、記録も書き換えない。止めるだけ（レビュー 3 回目の M2）。
    const past = history();
    if (past === undefined) return { attempt, status: "finished", purchase: "unknown", done: true };
    if (ledgerConsistencyOf(first.record, past, approval.scopeSha256).problem !== undefined) {
      const stopped = stopLedger("purchase_record_inconsistent", attempt);
      return { attempt, status: "stopped", ...(stopped ? { stop: activeStop() ?? "purchase_record_inconsistent" } : {}), purchase: "unknown", done: true };
    }
    if (live.mode !== "run" || live.attempts.active() !== attempt) {
      // 署名器も子の許しも、もう使えない: 使われていない印を取り消す（「行われなかった」と言えるようにする）。
      try {
        revokeBuyerMarker(io.permitDir, attempt);
        for (const kind of ["router_sign", "send"] as PermitKind[]) revokeLivePermit(io.permitDir, kind, attempt);
      } catch {
        // 印が読めない: 証拠の側が「分からない」にする。
      }
    }
    const evidence = await collect(attempt);
    await stage("collected");
    const actions = decideActions(evidence);
    const links = reconcileLinks(evidence, terms);
    const purchase = decidePurchase(evidence, actions, links, live.mode === "run" ? "run" : "reconcile");
    const stop = purchase.stop ?? stopReasonOf({ links, facilitatorHeld: evidence.facilitatorHeld, deploymentHalted: evidence.deploymentHalted });
    // 止める理由がある時は、**結果の行より先に**止める行を書く。書けなければ、結果の行は 1 つも書かない（予約は未決のまま: 次の起動は
    // 照らし合わせだけ。この起動は `stop_not_recorded` で次を始めない）。
    if (stop !== undefined) {
      if (!stopLedger(stop, attempt)) return { attempt, status: "finished", purchase: "unknown", links, done: true };
      await stage("stop_recorded");
    }
    // 行いの結果を先に書き、購入は最後。購入の「成功」は、全ての鎖（gas を含む）が合う時だけ出るので、4 つが決着している。購入の「失敗」は、
    // gas が未決のままでも書く（払ったが credential が出なかった場合。gas の未決は残り、次の試みは始まらない）。
    const applied: Record<string, ReturnType<typeof apply>> = {
      buyer_sign: apply(attempt, "buyer_sign", actions.buyerSign.outcome),
      router_sign: apply(attempt, "router_sign", actions.routerSign.outcome),
      send: apply(attempt, "send", actions.send.outcome),
      gas: apply(attempt, "gas", actions.gas.outcome, actions.gas.wei),
    };
    await stage("actions_reconciled");
    // 行いの行を数の記録が拒んだ時は、購入の行を書かない（決着させない）。拒まれた種類は、結果と記録で知らせる。
    const refusedBefore = Object.keys(applied).filter((kind) => applied[kind] === "refused");
    applied["purchase"] = refusedBefore.length > 0 ? "undecided" : apply(attempt, "purchase", purchase.outcome);
    const ledgerRefused = Object.keys(applied).filter((kind) => applied[kind] === "refused");
    const purchaseWritten = applied["purchase"] === "written" || applied["purchase"] === "resolved";
    await stage("rows_recorded");
    const again = load(attempt);
    const halted = activeStop();
    const status: RecordStatus = halted !== undefined && purchase.status !== "reconciled" && purchase.status !== "failed" ? "stopped" : purchaseWritten ? purchase.status : "finished";
    if (again.kind === "ok") {
      const record = again.record;
      record.status = status;
      if (halted !== undefined) record.stop = halted;
      record.decisions = decisionsOf(actions, purchase);
      record.links = links;
      if (ledgerRefused.length > 0) record.ledgerRefused = ledgerRefused;
      else delete record.ledgerRefused;
      // 立ち直りの分類（閉じた表: `reconcile.ts`）。
      record.recovery = attemptRecoveryOf({ stop: halted, unresolved: KINDS.some((kind) => ((view) => view !== undefined && view.state !== "resolved")(ledger.reservation(kind as LedgerKind, attempt))) });
      record.evidence = recorded(evidence);
      record.timings[`settled_${status}`] ??= Date.now() - (record.timings["startedAtMs"] ?? Date.now());
      save(record);
    }
    if (status === "reconciled") verified.add(attempt);
    return { attempt, status, ...(halted === undefined ? {} : { stop: halted }), purchase: purchaseWritten ? purchase.outcome : "unknown", links, ...(ledgerRefused.length === 0 ? {} : { ledgerRefused }), done: purchaseWritten || halted !== undefined };
  };

  const settle = async (attempt: string, waitMs = 0): Promise<PurchaseOutcome> => {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const { done, ...outcome } = await settleOnce(attempt);
      if (done || Date.now() >= deadline) return outcome;
      await sleep(pollMs);
    }
  };

  /** 保存した証拠から、gas の 4 つの値を読む（形を確かめる）。 */
  const savedGasOf = (record: PurchaseRecord): GasObserved | undefined => {
    const gas = isRecord(record.evidence) ? record.evidence["gas"] : undefined;
    const v = isRecord(gas) && gas["s"] === "present" && isRecord(gas["v"]) ? gas["v"] : undefined;
    if (v === undefined || typeof v["balanceBefore"] !== "string" || !UINT.test(v["balanceBefore"]) || typeof v["balanceAfter"] !== "string" || !UINT.test(v["balanceAfter"]) || !Number.isSafeInteger(v["nonceBefore"]) || !Number.isSafeInteger(v["nonceAfter"])) return undefined;
    return { balanceBefore: v["balanceBefore"], balanceAfter: v["balanceAfter"], nonceBefore: v["nonceBefore"] as number, nonceAfter: v["nonceAfter"] as number };
  };

  /**
   * 保存した記録を開き直し、今の証拠と比べ直す（何も書かない）。**全ての輪**を見る: gas の輪は、保存した残高と nonce（後の購入で動く値）を、
   * 読み直した receipt・facilitator の記録と比べる。アドレスは、保存した sha256 と、読み直した完全なアドレスの sha256 を比べる。
   * 承認の身元（範囲の sha256・記録の承認の id が、**その試みの購入の予約を書いた時に効いていた承認**であること: `ledgerConsistencyOf`）と、
   * 数の記録の購入の結果（成功）も見る。
   * `witnessRow` = 見届けの行を求めるか（求めない時は、行が無くても、道具が自分で確かめた確定があればよい）。
   */
  const reverifyInner = async (attempt: string, witnessRow: boolean): Promise<{ readonly ok: boolean; readonly problems: readonly string[]; readonly witness?: VerifiedPurchase["witness"] }> => {
    const loaded = load(attempt);
    if (loaded.kind !== "ok") return { ok: false, problems: [loaded.kind === "missing" ? "record_missing" : "record_malformed"] };
    const record = loaded.record;
    const problems: string[] = [];
    const past = history();
    // 範囲・承認（その試みの購入の予約を書いた時の承認）・数の記録との突き合わせは、どの起動も同じ 1 つ（`ledgerConsistencyOf`）。
    const consistency = past === undefined ? { problem: "ledger_unreadable" } : ledgerConsistencyOf(record, past, approval.scopeSha256);
    if (consistency.problem !== undefined) problems.push(consistency.problem);
    if (past?.purchases[attempt] !== "succeeded") problems.push("ledger_purchase");
    const fresh = await collect(attempt);
    const gas = savedGasOf(record);
    if (gas === undefined) problems.push("gas:saved_missing");
    const evidence: AttemptEvidence = gas === undefined ? fresh : { ...fresh, gas: present(gas) };
    let witness: VerifiedPurchase["witness"] = "router_witness_row";
    for (const link of reconcileLinks(evidence, terms)) {
      if (link.state === "ok") continue;
      // 見届けの行が無いだけ（買い手の支払いの取引の確定は、道具が block の hash で確かめた）。
      if (link.link === "witness" && link.code === "no_witness_row" && !witnessRow) witness = "driver_finalized_inclusion";
      else problems.push(`${link.link}:${link.code}`);
    }
    // 保存した証拠と、読み直した証拠（どちらも記録の形）。取引の `finalizedBy` は、確定した block が進むと変わるので、比べない。
    const comparable = (value: unknown): string => JSON.stringify(value, (key, inner: unknown) => (key === "finalizedBy" ? undefined : inner));
    const saved = isRecord(record.evidence) ? record.evidence : {};
    const now = recorded(evidence) as Record<string, unknown>;
    for (const field of ["markers", "router", "facilitator", "sourceTx", "upstreamTx", "buyer", "delivery"]) {
      if (comparable(saved[field]) !== comparable(now[field])) problems.push(`changed:${field}`);
    }
    if (record.status !== "reconciled" && !(record.status === "awaiting_witness" && !witnessRow)) problems.push(`status:${record.status}`);
    return { ok: problems.length === 0, problems, witness };
  };

  /**
   * 数の記録の全ての試みを、記録のファイルと合わせる（レビュー 1 回目の M3）。そろっていれば `undefined`。記録が無い・壊れている・数の記録と
   * 合わない・確かめ直しが通らない時は、数の記録を止めて、その理由を返す。
   */
  const accountAll = async (): Promise<string | undefined> => {
    const past = history();
    if (past === undefined) return "ledger_unreadable";
    const stopNow = (reason: string, attempt?: string): string => (stopLedger(reason, attempt) ? `stopped:${activeStop() ?? reason}` : `stop_not_recorded:${reason}`);
    for (const attempt of past.attempts) {
      const loaded = load(attempt);
      if (loaded.kind !== "ok") return stopNow(missingRecordStop(loaded));
      const record = loaded.record;
      // 範囲・承認（その試みの購入の予約を書いた時の承認）・状態と数の記録の結果の組み合わせ（`ledgerConsistencyOf`）。
      const consistency = ledgerConsistencyOf(record, past, approval.scopeSha256);
      if (consistency.problem !== undefined) return stopNow("purchase_record_inconsistent", attempt);
      const outcome = past.purchases[attempt];
      // 決着していない購入は、未決の扱い（照らし合わせ）に任せる。
      if (outcome === undefined) continue;
      if (consistency.stale !== true) {
        if (outcome === "succeeded" && !verified.has(attempt)) {
          const check = await reverifyInner(attempt, true);
          if (!check.ok) return check.problems.some((p) => p.endsWith(":unreadable") || p.endsWith(":evidence_absent")) ? "evidence_unreadable" : stopNow("purchase_reverify_failed");
          verified.add(attempt);
        }
        continue;
      }
      // 始める前に拒まれた試み（数の記録の証拠: 予約は全て「行われなかった」・許しの行は無い）で、記録が「準備中」のまま（予約を戻した後・
      // 記録を書き直す前に落ちた）: 記録を書き直す。止めない（レビュー 2 回目の必須 2）。
      if (outcome === "not_performed") {
        record.status = "refused_before_admission";
        record.refused ??= "rolled_back_before_admission";
        save(record);
        continue;
      }
      // 数の記録は決着しているが、記録のファイルが古い（行を書いた後・記録を書く前に落ちた）か、見届け待ち: 照らし合わせ直す。
      const wanted = outcome === "succeeded" ? "reconciled" : "failed";
      const again = await settleOnce(attempt);
      if (again.stop !== undefined) return `stopped:${again.stop}`;
      if (again.status === wanted) continue;
      if (outcome === "succeeded" && (again.status === "awaiting_witness" || again.status === "finished")) return `awaiting:${attempt}`;
      return stopNow("purchase_record_inconsistent");
    }
    return undefined;
  };

  /**
   * **運用者の保留**（レビュー 2 回目の should-fix 3）。準備できていた facilitator が、準備できていない所を見たら、印（`operator-hold.json`:
   * 新しい id と理由）を残す。印がある間は、次を始めない: **準備が戻っても・入口を起動し直しても**同じ。解けるのは、運用者が置く
   * `operator-hold-clear.json`（`{"v":1,"clears":"<その保留の id>"}`）だけ。読めない印・形の違う印は、保留のまま。
   * 「準備できていた」ことも、ファイル（`ready-seen.json`）に残す（入口を起動し直した後の、最初の「準備できていない」も保留になる）。
   */
  const holdFile = path.join(options.recordsDir, "operator-hold.json");
  const holdClearFile = path.join(options.recordsDir, "operator-hold-clear.json");
  const readySeenFile = path.join(options.recordsDir, "ready-seen.json");
  /**
   * **この起動が見た保留**（レビュー 3 回目の should-fix）。保留ごとに新しい id。disk の状態より、こちらが勝つ: disk の印が別の id（古い保留・
   * 古い写し）で、それを解くファイルがあっても、この起動は保留のまま。解けるのは、disk の印がこの id で、解くファイルがこの id を名指す時だけ。
   * 印が書けなかった時は `holdFailed`（上）: この起動の間は下りず、何も進めない（道具は `operator_hold_not_recorded:<理由>` を返す）。
   * **残る限界**: 印を消す・古い写しに戻すことは、次の起動からは見分けられない（手元の保存先を信頼する前提。印が書けなかった後の起動し直しも同じ:
   * disk に何も残っていない）。手順書が、その後に進むことを禁じる。
   */
  let heldNow: { readonly id: string; readonly reason: string } | undefined;
  const jsonOf = (file: string): unknown => {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as unknown;
    } catch (error) {
      return (error as { code?: unknown }).code === "ENOENT" ? undefined : null;
    }
  };
  const clearedOf = (id: unknown): boolean => {
    const clear = jsonOf(holdClearFile);
    return isRecord(clear) && clear["v"] === 1 && clear["clears"] === id && Object.keys(clear).length === 2;
  };
  const operatorHold = (): string | undefined => {
    const hold = jsonOf(holdFile);
    if (heldNow !== undefined) {
      // この起動が見た保留が勝つ。disk の印が同じ id で、解くファイルがその id を名指す時だけ、解ける。
      if (isRecord(hold) && hold["id"] === heldNow.id && clearedOf(heldNow.id)) {
        heldNow = undefined;
        return undefined;
      }
      return `operator_hold:${heldNow.reason}`;
    }
    if (hold === undefined) return undefined;
    if (!isRecord(hold) || hold["v"] !== 1 || typeof hold["id"] !== "string" || !/^[0-9a-f]{16}$/.test(hold["id"]) || typeof hold["reason"] !== "string" || !STOP_REASON.test(hold["reason"])) return "operator_hold:unreadable";
    return clearedOf(hold["id"]) ? undefined : `operator_hold:${hold["reason"]}`;
  };
  /** facilitator の準備の口を 1 回読む（200 だけが「準備できている」）。 */
  const readyNow = async (): Promise<boolean> => {
    try {
      const ready = await fetch(io.facilitatorReady.url, { headers: { authorization: `Bearer ${io.facilitatorReady.token}` }, redirect: "error", signal: AbortSignal.timeout(5_000) });
      await ready.arrayBuffer();
      return ready.status === 200;
    } catch {
      return false;
    }
  };
  let readySeen = false;
  /** 準備の口の結果を受ける。準備できていなければ、始められない理由を返す（準備できていた後なら、運用者の保留の印を残す）。 */
  const noteReadiness = (ready: boolean): string | undefined => {
    if (ready) {
      if (!readySeen && !readOnly && !existsSync(readySeenFile)) {
        try {
          write(readySeenFile, `${JSON.stringify({ v: 1 })}\n`);
        } catch {
          // 書けなければ、この起動の中だけで覚える。
        }
      }
      readySeen = true;
      return undefined;
    }
    if (readOnly || (!readySeen && !existsSync(readySeenFile))) return "facilitator_not_ready";
    // 既に効いている保留があれば、その印のまま（id を変えない）。無ければ（解いた後を含む）、新しい id の印を書く。
    if (operatorHold() === undefined) {
      const fresh = { id: randomBytes(8).toString("hex"), reason: "facilitator_not_ready" };
      heldNow = fresh;
      let wrote = false;
      try {
        write(holdFile, `${JSON.stringify({ v: 1, id: fresh.id, reason: fresh.reason, atMs: Date.now() })}\n`);
        wrote = true;
      } catch {
        // 投げたら、書けていない（directory の fsync の失敗を含む。印が読めても。レビュー 4 回目の M3 (a)）。
      }
      // 書き込みが投げなかったことと、印が disk に残っていること（この保留の id）。どちらかが欠ければ、**続けられない**: この起動の間、
      // 何も進めない（`holdFailed`）。
      const onDisk = jsonOf(holdFile);
      if (!wrote || !isRecord(onDisk) || onDisk["id"] !== fresh.id) holdFailed = fresh.reason;
    }
    // 印が書けなかった時は、別の結果（続けられない）。
    if (holdFailed !== undefined) return `operator_hold_not_recorded:${holdFailed}`;
    return operatorHold() ?? "operator_hold:facilitator_not_ready";
  };

  const holdInner = async (probeReadiness = true): Promise<string | undefined> => {
    // **書けなかったことが、先に立つ**（レビュー 4 回目の M2）: 止める行・実施を終える印が書けなかった時、既にある止めた行（再開できる
    // gas の越え）に隠さない。次に、運用者の保留の印が書けなかったこと。どちらも、この起動は何も進めない（数え上げも、照らし合わせもしない）。
    if (stopFailed !== undefined) return `stop_not_recorded:${stopFailed}`;
    if (holdFailed !== undefined) return `operator_hold_not_recorded:${holdFailed}`;
    const stopped = activeStop();
    if (stopped !== undefined) return `stopped:${stopped}`;
    if (live.mode === "verify") return "verify_only";
    // 数の記録の全ての試みの記録がそろっていること（無ければ、止める）。
    const accounted = await accountAll();
    if (accounted !== undefined) return accounted;
    if (live.mode !== "run") return "reconcile_only";
    // 運用者の保留（準備が戻っていても、解くファイルがあるまで）。
    const operator = operatorHold();
    if (operator !== undefined) return operator;
    if (live.attempts.active() !== undefined) return "busy";
    if (ledger.unresolved().length > 0) return "unresolved";
    // 止める条件（購入に結びつかないもの）。
    const router = await routerOf(undefined);
    const facilitator = await facilitatorOf(undefined);
    if (router.halted.s !== "present" || facilitator.held.s !== "present") return "evidence_unreadable";
    let reason = stopReasonOf({ links: [], facilitatorHeld: facilitator.held, deploymentHalted: router.halted });
    if (reason === undefined) {
      // gas の署名者の nonce = 最初に見た値 + 記録した送信の数。ほかの 3 つのアドレスからは、取引が出ていない。
      try {
        const baseline = await baselineOf();
        const [gasNonce, buyer, routerSigner, recipient] = [await count(terms.gasSigner), await count(terms.buyer), await count(terms.routerSigner), await count(terms.recipient)];
        if (baseline === undefined || gasNonce === undefined || buyer === undefined || routerSigner === undefined || recipient === undefined) return "evidence_unreadable";
        if (gasNonce !== baseline.gasNonce + ledger.counts().sends) reason = "gas_signer_nonce_mismatch";
        else if (buyer !== baseline.buyer || routerSigner !== baseline.routerSigner || recipient !== baseline.recipient) reason = "unexpected_transaction";
      } catch {
        return "evidence_unreadable";
      }
    }
    if (reason !== undefined) return stopLedger(reason) ? `stopped:${reason}` : `stop_not_recorded:${reason}`;
    if (ledger.exhausted()) return "limit_reached";
    // facilitator が準備できていること（起動の恒久の拒否を含む: 起動側が起動し直さない facilitator は、ここで 200 を返さない）。
    // 購入の中では、ここでは読まない: 始める直前と、始めた直後に読む（`purchase`。レビュー 2 回目の should-fix 3）。
    return probeReadiness ? noteReadiness(await readyNow()) : undefined;
  };

  const deliver = async (pay: BuyerPayResult, signal: AbortSignal): Promise<Delivery | undefined> => {
    const issued = pay.issued;
    // 範囲と違う credential は、上流に示さない。
    if (issued === undefined || issued.credentialProblem !== undefined) return undefined;
    try {
      return deliveryOf(await io.upstreamGet(issued.header, signal), issued.headerSha256);
    } catch {
      // 上流の答えが届かなかった: 上流が何をしたかは分からない。届かなかったことを残す（照らし合わせは、合わないとして止める）。
      return { status: 0, presentedSha256: issued.headerSha256, presentedNote: PRESENTED_NOTE, bodySha256: "", bodyBytes: 0, receiptProblem: "no_answer" };
    }
  };

  const purchase = async (input: { readonly attempt: string; readonly orderId: string }): Promise<PurchaseOutcome> => {
    const { attempt } = input;
    if (live.mode !== "run") throw new LiveRefusal("attempt", live.mode === "verify" ? "verify_only" : "reconcile_only");
    // 進んでいる購入がある間は、次を始めない（始めてよいかの検査も、1 つずつ）。
    if (busy) return { attempt, refused: "busy" };
    busy = true;
    const started = Date.now();
    const elapsed = (): number => Date.now() - started;
    try {
      // 準備の口は、ここでは読まない（下で、始める直前と、始めた直後に読む）。
      const held = await holdInner(false);
      if (held !== undefined) return { attempt, refused: held };
      if (existsSync(fileOf(attempt))) return { attempt, refused: "attempt_exists" };
      // 1. 見積もりと、gas の署名者の今。
      let fee: { maxFeePerGas: bigint } | undefined;
      let gasSigner: { balance: string; nonce: number } | undefined;
      try {
        const block = await io.rpc("send", "eth_getBlockByNumber", ["latest", false]);
        const [base, priority] = [isRecord(block) ? quantity(block["baseFeePerGas"]) : undefined, quantity(await io.rpc("send", "eth_maxPriorityFeePerGas", []))];
        fee = base === undefined || priority === undefined ? undefined : { maxFeePerGas: (base * 12n) / 10n + priority };
        gasSigner = await gasSignerNow();
      } catch {
        fee = undefined;
      }
      const ceilings = gasCeilingsOf(fee, io.gasCaps);
      if (!ceilings.ok) return { attempt, refused: ceilings.code };
      if (gasSigner === undefined) return { attempt, refused: "gas_signer_unreadable" };
      const record: PurchaseRecord = {
        v: 1,
        attempt,
        orderDigest: createHash("sha256").update(input.orderId).digest("hex"),
        approvalId: approval.id,
        scopeSha256: approval.scopeSha256,
        status: "preparing",
        begun: { gas: { gasLimitCeiling: ceilings.gasLimitCeiling.toString(), maxFeePerGasCeilingWei: ceilings.maxFeePerGasCeilingWei.toString(), l1ReserveWei: ceilings.l1ReserveWei.toString(), allInWei: ceilings.allInWei.toString(), estimateMaxFeePerGas: fee!.maxFeePerGas.toString() }, gasSigner },
        timings: { startedAtMs: started },
      };
      save(record);
      await stage("prepared");
      // 2. **始める直前**に、facilitator の準備の口を読む（手数料と残高の読み取りの後。レビュー 2 回目の should-fix 3: 準備を確かめてから
      //    始めるまでの間を、できるだけ短くする）。準備できていなければ、予約を 1 つも書かない。
      const notReady = noteReadiness(await readyNow());
      if (notReady !== undefined) {
        record.status = "refused_before_admission";
        record.refused = notReady;
        save(record);
        return { attempt, refused: notReady };
      }
      let entryPath: string;
      try {
        entryPath = live.attempts.begin({ attempt, orderId: input.orderId, gasLimitCeiling: ceilings.gasLimitCeiling, maxFeePerGasCeilingWei: ceilings.maxFeePerGasCeilingWei }).path;
      } catch (error) {
        record.refused = error instanceof LiveRefusal ? `${error.step}/${error.code}` : "begin_failed";
        // 数の記録の証拠で決める: 予約が 1 つも無い（最初の予約が拒まれた）か、予約が全て「行われなかった」で戻してあり、許しの行が無い時だけ、
        // 「始める前に拒まれた」（終わりの状態）。そうでなければ「準備中」のまま（結果の無い予約が残っている: 未決の扱いに任せる）。
        const past = history();
        if (past !== undefined && (!past.attempts.includes(attempt) ? past.kinds[attempt] === undefined : neverAdmittedOf(past, attempt))) record.status = "refused_before_admission";
        save(record);
        return { attempt, refused: record.refused };
      }
      record.status = "begun";
      record.timings["begun"] = elapsed();
      save(record);
      await stage("begun");
      // **始めた直後**（買い手の要求の前）に、もう 1 度、準備の口を読む。準備できていなければ、買い手の要求を出さない: 下で、買い手の印と
      // 2 つの許しを取り消して終える（署名も送信も行われておらず、この後も行われないと言える）。運用者の保留の印を残す。
      const lost = noteReadiness(await readyNow());
      if (lost !== undefined) {
        record.refused = "facilitator_not_ready_after_begin";
        save(record);
      }
      // 3・4. 買い手の要求と、上流への要求（この試みの中断の下で）。
      controller = new AbortController();
      const timer = setTimeout(() => controller?.abort(), options.attemptTimeoutMs ?? 60_000);
      const signer = oneShotBuyerSigner({ key: live.buyerKey, attempt, permitDir: io.permitDir, scope, usdc: io.usdc, nowSeconds: () => Math.floor(Date.now() / 1000), onStage: (name) => void options.onStage?.(name) });
      try {
        if (lost !== undefined) throw new NotReadyAfterBegin();
        const pay = await payOnce({ url: `${live.running.entryUrl}${entryPath}`, scope, usdc: io.usdc, signer, signal: controller.signal });
        // 記録に残すのは、形を確かめた欄だけ（`payOnce`）。アドレスは「短い形 + 完全なアドレスの sha256」。
        record.buyer = {
          ...(pay.refused === undefined ? {} : { refused: pay.refused }),
          ...(pay.paidStatus === undefined ? {} : { paidStatus: pay.paidStatus }),
          ...(pay.paymentId === undefined ? {} : { paymentId: pay.paymentId }),
          ...(pay.receiptSuccess === undefined ? {} : { receiptSuccess: pay.receiptSuccess }),
          ...(pay.receiptNetwork === undefined ? {} : { receiptNetwork: pay.receiptNetwork }),
          ...(pay.receiptTx === undefined ? {} : { receiptTx: pay.receiptTx }),
          ...(pay.receiptPayer === undefined ? {} : { receiptPayer: partyOf(pay.receiptPayer) }),
          ...(pay.issued === undefined ? {} : { headerSha256: pay.issued.headerSha256, ...(pay.issued.credential === undefined ? {} : { credential: recordedAuthorizationOf(pay.issued.credential) }), ...(pay.issued.credentialProblem === undefined ? {} : { credentialProblem: pay.issued.credentialProblem }) }),
          ...(pay.invalid.length === 0 ? {} : { invalid: pay.invalid }),
        };
        record.timings["paid"] = elapsed();
        save(record);
        await stage("paid");
        const delivery = await deliver(pay, controller.signal);
        if (delivery !== undefined) {
          record.delivery = delivery;
          record.timings["delivered"] = elapsed();
          save(record);
        }
        await stage("delivered");
      } catch (error) {
        // 準備できていないので、買い手の要求を出さなかった: このまま、取り消して終える所へ進む。ほかの失敗は、前と同じに上へ。
        if (!(error instanceof NotReadyAfterBegin)) throw error;
      } finally {
        clearTimeout(timer);
        controller = undefined;
      }
      // 5. 署名器は、もう使わない: 使われていない買い手の印を取り消す。
      try {
        revokeBuyerMarker(io.permitDir, attempt);
      } catch {
        // 読めない印は、証拠の側が「分からない」にする。
      }
      const evidence = await collect(attempt);
      const actions = decideActions(evidence);
      // `finish` は、門を閉じてから許しを取り消す: 今「無い」印は、取り消せた時だけ「行われなかった」になる（取り消せなければ、`finish` が「分からない」にする）。
      const claim = (d: KindDecision, marker: string): LedgerOutcome => (marker === "unused" ? "not_performed" : d.outcome);
      const sendClaim = claim(actions.send, evidence.markers.send);
      const claimLinks = reconcileLinks(evidence, terms);
      // 止める理由は、`finish` の後の照らし合わせと同じ見方で決める（今「無い」印は、`finish` が取り消す）。
      const claimed: ActionDecisions = { ...actions, routerSign: { ...actions.routerSign, outcome: claim(actions.routerSign, evidence.markers.routerSign) }, send: { ...actions.send, outcome: sendClaim } };
      const purchaseClaim = decidePurchase(evidence, claimed, claimLinks, "run");
      // 止める理由が今ある時は、結果の行（`finish` が書く）より先に、止める行を書く。
      const early = purchaseClaim.stop ?? stopReasonOf({ links: claimLinks, facilitatorHeld: evidence.facilitatorHeld, deploymentHalted: evidence.deploymentHalted });
      // 止める行が書けなかった時は、購入を決着させない（「分からない」のまま: 次の起動は照らし合わせだけ）。
      const earlyWritten = early === undefined || stopLedger(early, attempt);
      // `stopLedger` が、この試みの記録のファイルに残した欄（あれば）を、手元の写しにも持つ（下の保存で消さない）。
      const onDisk = early === undefined ? undefined : load(attempt);
      if (onDisk?.kind === "ok" && onDisk.record.retirementPending !== undefined) record.retirementPending = onDisk.record.retirementPending;
      // 結果の行を書かない時: 今の止める行が書けなかった。または、この起動で、止める行・実施を終える印・運用者の保留の印のどれかが、既に
      // 書けなかった（`frozen`: この起動の間は、結果の行を 1 つも書かない。レビュー 3 回目の M3）。
      const withhold = !earlyWritten || frozen();
      await stage("before_finish");
      try {
        const finished = await live.attempts.finish(attempt, {
          // 購入は、払っていないと言える時だけ「失敗」。ほかは、照らし合わせまで「分からない」。
          purchase: !withhold && purchaseClaim.outcome === "failed" && evidence.markers.send === "unused" && evidence.markers.routerSign === "unused" ? "failed" : "unknown",
          buyerSign: actions.buyerSign.outcome,
          routerSign: claim(actions.routerSign, evidence.markers.routerSign),
          send: sendClaim,
          gas: sendClaim === "not_performed" ? { outcome: "not_performed" } : actions.gas.wei === undefined ? { outcome: "unknown" } : { outcome: actions.gas.outcome, wei: actions.gas.wei },
          // 止める行が書けなかった時は、結果の行を 1 つも書かない（全て未決のまま: 次の起動は照らし合わせだけで、止める行を先に書く。
          // レビュー 2 回目の should-fix 5）。門を閉じる・完了の関門・許しの取り消しは行う。
        }, withhold ? { withholdResults: true } : {});
        record.finish = finished.withheld === true ? { barrier: finished.barrier, recorded: { withheld: holdFailed !== undefined && stopFailed === undefined ? "operator_hold_not_recorded" : "stop_not_recorded" } } : { barrier: finished.barrier, recorded: { purchase: finished.recorded.purchase, buyer_sign: finished.recorded.buyerSign, router_sign: finished.recorded.routerSign, send: finished.recorded.send, gas: finished.recorded.gas.outcome } };
      } catch (error) {
        // 結果の行が途中で書けなかった（記録が止まった・書けない）: 残りは、照らし合わせが書く。
        record.finish = { barrier: "not_recorded", recorded: { error: error instanceof LiveRefusal ? `${error.step}/${error.code}` : "finish_failed" } };
      }
      record.status = "finished";
      record.timings["finished"] = elapsed();
      save(record);
      await stage("finished");
      // 6.
      const outcome = await settle(attempt, options.settleWaitMs ?? 0);
      const final = load(attempt);
      if (final.kind === "ok") {
        // 凍った起動は、照らし合わせを行っていない（か、途中で止めた）: `settled` の時刻は書かず、行わなかった理由を残す（レビュー 4 回目）。
        const failure = failureNow();
        if (failure === undefined) final.record.timings["settled"] = elapsed();
        else final.record.settlementSkipped = failure;
        save(final.record);
      }
      return noted(outcome);
    } finally {
      busy = false;
      report();
    }
  };

  const exclusive = async <T>(busyValue: T, run: () => Promise<T>): Promise<T> => {
    if (busy) return busyValue;
    busy = true;
    try {
      return await run();
    } finally {
      busy = false;
    }
  };

  return {
    purchase,
    cancel: () => controller?.abort(),
    startup: () => exclusive<string | undefined>("busy", async () => (readOnly ? "verify_only" : (activeStop() !== undefined ? `stopped:${activeStop()!}` : await accountAll()))),
    hold: () => exclusive<string | undefined>("busy", holdInner),
    // 照らし合わせも、購入・数え上げと同じに、1 つずつ（レビュー 4 回目: 進んでいる購入の途中の照らし合わせは、`busy` で拒む）。
    settle: (attempt, waitMs = 0) => exclusive<PurchaseOutcome>({ attempt, refused: "busy" }, async () => noted(await settle(attempt, waitMs))),
    settleAll: (waitMs = 0) =>
      exclusive<readonly PurchaseOutcome[]>([], async () => {
        // 実施を終えた数の記録・止める行や印が書けなかった起動は、照らし合わせに入らない（レビュー 3 回目の M2・M3）。
        if (retiredNow() || frozen()) return [];
        const attempts = [...new Set(ledger.unresolved().map((entry) => entry.attempt))];
        const out: PurchaseOutcome[] = [];
        for (const attempt of attempts) out.push(noted(await settle(attempt, waitMs)));
        report();
        return out;
      }),
    reverify: async (attempt) => {
      const { ok, problems } = await reverifyInner(attempt, true);
      return { ok, problems };
    },
    verifyCompleted: async () => {
      const past = history();
      if (past === undefined) return [{ attempt: "", ledger: "unreadable", ok: false, problems: ["ledger_unreadable"] }];
      const out: VerifiedPurchase[] = [];
      for (const attempt of past.attempts) {
        const outcome = past.purchases[attempt];
        if (outcome !== "succeeded") {
          // 成功でない購入（未決を含む）: 記録のファイルの形（同じ 1 つの検査）と、数の記録との突き合わせ（範囲・その試みの承認・状態）。
          const loaded = load(attempt);
          const problem = loaded.kind === "ok" ? ledgerConsistencyOf(loaded.record, past, approval.scopeSha256).problem : loaded.kind === "missing" ? "record_missing" : "record_malformed";
          out.push({ attempt, ledger: outcome ?? "unresolved", ok: problem === undefined, problems: problem === undefined ? [] : [loaded.kind === "ok" ? `record_inconsistent:${problem}` : problem] });
          continue;
        }
        const check = await reverifyInner(attempt, false);
        out.push({ attempt, ledger: outcome, ok: check.ok, ...(check.witness === undefined ? {} : { witness: check.witness }), problems: check.problems });
      }
      return out;
    },
    inspect: () => {
      const past = history();
      // 実施を終える印があれば、その理由（先に立つ）。
      const stopped = activeStop();
      return { stopped: past === undefined ? "ledger_unreadable" : (stopped ?? null), retired: retiredNow(), unresolved: ledger.unresolved().length, operatorHold: operatorHold() ?? null, notRecorded: failureNow() ?? null };
    },
    report,
  };
}
