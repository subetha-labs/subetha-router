/**
 * 受信の証拠の候補の確かめと、載り直しの探索（設計 `docs/mainnet-public-i1-design.md` §2.3・§2.4、タスク P-T5a）。
 *
 * - 読み取りの口（`EvidenceReader`。P-T3）の結果だけを入力にする core。時計・journal・鍵には触れない（期限は呼ぶ側の `deadlineAt` を、そのまま読み手に渡す）。
 * - **公開する操作は目的ごとに 1 つ**。どれも (読み手, 注文の照らす値, 期限) を受け、読み取りを全て自分で行う:
 *   - `confirmSettlement`: 最初の hash の観測 →（無関係なら・求められれば）探索 → 判断 → **受け入れ候補の新しい観測（書く直前の確かめ直し）**。
 *     確かめ直しを通った時だけ `ConfirmedSettlement` を返す（`source_settled`・`source_realiased` の中身はこれからだけ作る）。
 *   - `verifyFinalized`: 確定の anchor での確かめ（設計 §2.4 の決着。深さを掛けない）。結果の `FinalizedSettlement` は発行の道の証拠の代わりにならない
 *     （別の型・別の登録で、`source_settled` の中身は作れない）。
 *   - 分類・判断・比べは module の中だけ。分類だけは試験と診断のため `pureEvidenceClassification` として出すが、その結果を受ける公開の関数は無く、何も登録しない。
 * - **証拠は注文に縛る**: 照らす値（`SettlementExpectation`）は束縛の行から `settlementExpectationOf` だけが作り（配備・注文・network・資産・払った者・受取先・
 *   額・nonce・`authKey`・確認の数）、確かめた証拠は作った時の照らす値を凍らせて持つ。行の中身を作る関数は証拠と注文（`OrderRef`）だけを受け、
 *   証拠の照らす値と注文が全て同じでなければ `RangeError`（別の注文の証拠からは行を作らない）。払った者・nonce・確認の数は証拠から読む。
 * - **読めない ≠ 無い ≠ 崩れた**: 読み手の「まだ」（`not_yet`。理由を問わない）は必ず d で、c（無関係）・a（食い違い）・X にはならない。X を作るのは読み手の
 *   `assumption_broken` だけで、見た時点で他の観測を待たずに停止を返す。
 * - **手がかりは手がかり**: 探索の結果は、`observeTransaction` で観測し直して分類したものだけが数える。
 * - **不完全な探索は発行に進まない**: 読み手が不完全と答えた探索・範囲が足りない・手がかりの形や位置が食い違う・候補が上限を越えた探索は、どれも
 *   `search_incomplete`（理由は `shortfalls`。読み手の理由が先、core の理由が後）。探索の候補が確かめ直しに進むのは、完全で、受け入れ候補がちょうど 1 つの時だけ。
 *
 * 進め方の時間（`pollMs` ごとの観測、`budgetMs − searchReserveMs` の後の探索、確かめ直しの再試行）と、行を書く道・述語の 4 か所・鍵の直前は P-T5b・P-T6。
 *
 * **RPC の呼び出しの上限**（`confirmSettlement` の 1 回）: 読み手の操作は、最初の hash の観測 1 回 + 探索 1 回 + 候補の観測 `MAX_SEARCH_CANDIDATES` 回まで +
 * 確かめ直し 1 回、の高々 `MAX_SEARCH_CANDIDATES + 3` 回（`verifyFinalized` は 1 回）。各操作の RPC の数は読み手が縛る（観測は anchor・実装 3 回（壊れた値の
 * 読み直しで各 1 回増える）・receipt・祖先の確かめ（`maxAncestryBlocks` か履歴の contract の段の数まで）・block の log・状態・anchor の読み直し。探索は `latest`・
 * `⌈(logWindowBlocks + 1) / logChunkBlocks⌉` 回の `eth_getLogs`・anchor の読み直し）。全ての操作は同じ `deadlineAt` で縛られ、繰り返しは候補の数（上限つき）だけ。
 *
 * **人の手を借りた置き換えの列**（見届けが取り込みの外れを見た後。行を書くのは P-T5c）:
 * 1. 記録した取り込みが正規でなくなった → `source_displaced { lost: 今の取り込み }`（この間、述語は `displaced` で発行を止める）。
 * 2. `confirmSettlement`（最初の hash は今の取り込みの取引、`search: "now"`）が `confirmed` を返した → `source_realiased { inclusion, previous }`
 *    （`realiasedPayloadOf`）。**元の載り方への復帰**（同じ取引が、同じ block の同じ log の位置に戻った）も同じ行で、`inclusion` が `previous` と同じ値になる。
 *    別の block に載り直した同じ取引は、新しい位置の `inclusion`。
 * 3. 結果ごとの扱い:
 *    - `halt`（X）→ 格上げではなく **`deployment_halted`**（`haltPayloadOf`）と、注文の `unknown`（`source_evidence_assumption`）。
 *    - `pending`（読めない）→ 何も書かず、読み続ける。読めないこと（探索の不完全・まだ決まらない候補を含む）だけでは、格上げの条件にならない。
 *    - 格上げ（`source_reconcile_escalated`、`escalationPayloadOf`）は設計 §2.4 の決着の条件が揃った時だけ: 確定の anchor `F` の時刻が `validBefore` 以上で、
 *      `F` に固定した `authorizationState` が真と読めた（この読み取りと条件の確かめは P-T5c）うえで、探索の範囲に見つからない（`search_not_found`）・
 *      証拠が食い違う（`evidence_conflict`・`search_candidates_conflict`）・その状態で探索が完結しない（`search_incomplete`・`search_candidate_pending`）。
 *      符号は `ESCALATION_REASON_CODES`（reducer と同じ 1 つの定数）。外れたままなので、述語は止まったまま。
 * 4. 運用者が取引の hash を示す → その hash を `confirmSettlement` の最初の hash として渡す（手がかりとしてだけ使い、観測し、b になり、確かめ直しを通った時だけ）
 *    → `source_realiased`、その後に `verifyFinalized` が `finalized` を返したら `source_reconciled: finalized`（`reconciledPayloadOf`。格上げはこれで解ける）。
 *    `source_settled` の無い注文は `source_reconciled: paid_finalized`（発行の道には入らない）。示された hash が通らなければ、何も書かない（格上げのまま）。
 * 5. **古すぎる取り込み**（運用者の示した取り込みが、`latest` の anchor から読み手が祖先を確かめられる範囲（`maxAncestryBlocks`・履歴の contract の段）より古い）:
 *    `confirmSettlement` は `latest` の anchor だけで観測するので `pending`（`ancestry_unreachable`）のままで、`source_realiased` は書けない。祖先の確かめの続き
 *    （`resumeFrom`）は確定の anchor だけで、`verifyFinalized` はそれで `finalized` を返せる。ただし **今の reducer はその後の行を受けない**: 外れたままの
 *    `source_settled` のある注文に `source_reconciled: finalized` は `reconcile_condition`（外れている・今の取り込みと違う）で断られ、`paid_finalized` も
 *    `source_settled` があるので断られる。よってこの注文は格上げのまま止まる（発行はしない向き）。**P-T5c の決め**: reducer は、外れた注文の
 *    `source_reconciled: finalized` を、今の別名と違う確定した取り込みでも受け、別名をその取り込みに付け替えるが、外れたままにする（発行は止まったまま、
 *    決済済みとも言わない）。確定の anchor での観測は `witnessReconciliation`（祖先の確かめの途中の点から続ける）。
 *
 * **確かめた証拠の新しさの約束**: `ConfirmedSettlement` は、確かめ直しの直後のその 1 回の行の書き込みのためだけの値。作った後に chain が載り直しても
 * （例: 確かめた後の reorg で支払いが消え、新しい確かめは `search_not_found` を返す）、古い値はそのまま行の中身を作れてしまう。よって P-T5b は値を
 * 保存・持ち越し・遅らせて使わず、注文ごとに確かめと書き込みを直列にする（間に別の確かめ・書き込みを入れない）。書いた後の外れは見届け（`source_displaced`）が
 * 拾い、鍵の直前の最後の守り（P-T6 の述語）が、書かれた行だけから発行を止める。`FinalizedSettlement` も同じく、その 1 回の決着の行のためだけ。
 */
import type {
  AnchorKind,
  AuthorizationBinding,
  AuthorizationUse,
  DecodedTransfer,
  EvidenceNotYetReason,
  EvidenceReader,
  ImplementationBreak,
  ReceiptLogs,
  SearchIncompleteReason,
  SearchResult,
  TransactionObservationResult,
  VerifiedAncestor,
} from "../ports/evidence.js";
import {
  DEPLOYMENT_ROW_ID,
  ESCALATION_REASON_CODES,
  EVIDENCE_RECORD_VERSION,
  authKeyOf,
  boundAuthorizationOf,
  type BoundAuthorization,
  type DeploymentHaltCause,
  type EscalationReasonCode,
  type MarkedInclusion,
} from "./mainnet-records.js";
import { MARKED_REFUND_COMPONENT_MAX_ORDERS, outboundClearKeyOf, REFUND_MAX_AUTH_KEYS, type RefundChainUse } from "./refund-eligibility.js";
import { eip3009SigningDigestOf, type Eip3009Statement } from "../shared/eip3009.js";

const HASH32 = /^0x[0-9a-f]{64}$/;
const ADDRESS = /^0x[0-9a-f]{40}$/;
const DEPLOYMENT_ID = /^[0-9a-f]{32}$/;

/**
 * 1 回の探索で観測し直す候補の取引の数の上限（重複を除いた取引の hash の数）。越えた探索は観測せずに不完全（`too_many_candidates`）。
 * `source_settled` の `evidence.observed` は「最初の hash + 候補 − 取り込み」なので、高々この数で、reducer の上限（`MAX_OBSERVED_ALIASES`）の内に収まる
 * （上限を越える探索は「不完全」）。この関係（`MAX_SEARCH_CANDIDATES + 1 ≤ MAX_OBSERVED_ALIASES`）は試験が確かめる。
 */
export const MAX_SEARCH_CANDIDATES = 16;

// ───────────────────────── 照らす値（注文に縛る）

/** 証拠を縛る注文（束縛の行のある注文）。`bound` は store の注文の束縛（`source_credential_bound` の足した欄）。 */
export interface OrderRef {
  /** journal の配備の識別子（16 バイトの小文字の hex）。 */
  readonly deploymentId: string;
  readonly paymentId: string;
  readonly bound: BoundAuthorization;
}

/** 束縛の行から作る、chain で照らす値（全て正準の形）。`settlementExpectationOf` だけが作る。 */
export interface SettlementExpectation {
  readonly deploymentId: string;
  readonly paymentId: string;
  /** CAIP-2 の network（束縛の行の値）。読み手の network と同じであることは起動時の検査が確かめる。 */
  readonly network: string;
  /** 資産の contract（小文字）。読み手の proxy と同じであることは起動時の検査が確かめる。 */
  readonly asset: string;
  /** 払った者。 */
  readonly from: string;
  /** 受取先（束縛の行の `to`）。 */
  readonly payTo: string;
  /** 額（10 進の文字列）。 */
  readonly value: string;
  /** 32 バイトの小文字の hex。 */
  readonly nonce: string;
  /** authorization の持ち主の索引の鍵（`authKeyOf`）。 */
  readonly authKey: string;
  /** 確認の数（取り込みの block を 1 と数える）。`source_settled` の `evidence.confirmations` に書く値。 */
  readonly confirmations: number;
  /** 載り直しの探索の範囲（`[頭 − logWindowBlocks, 頭]`）。 */
  readonly logWindowBlocks: number;
  /** 見届けの探索（確定の block に固定）の範囲（`[F − witnessLogWindowBlocks, F]`。`logWindowBlocks` 以上。渡さなければ同じ値）。 */
  readonly witnessLogWindowBlocks: number;
}

const EXPECTATIONS = new WeakSet<SettlementExpectation>();

/** 注文と設定の値から照らす値を作り、凍らせる（呼ぶ側の誤りは `RangeError`）。 */
export function settlementExpectationOf(order: OrderRef, settings: { readonly confirmations: number; readonly logWindowBlocks: number; readonly witnessLogWindowBlocks?: number }): SettlementExpectation {
  const { deploymentId, paymentId } = order;
  if (typeof deploymentId !== "string" || !DEPLOYMENT_ID.test(deploymentId)) throw new RangeError("deploymentId must be 16 lowercase hex bytes");
  if (typeof paymentId !== "string" || paymentId === "" || paymentId === DEPLOYMENT_ROW_ID) throw new RangeError("paymentId must name an order");
  const bound = boundAuthorizationOf(order.bound as unknown as Readonly<Record<string, unknown>>);
  if (bound === undefined) throw new RangeError("bound authorization must be in canonical form");
  const { confirmations, logWindowBlocks } = settings;
  if (!Number.isSafeInteger(confirmations) || confirmations < 1 || !Number.isSafeInteger(logWindowBlocks) || logWindowBlocks < 1) throw new RangeError("confirmations and logWindowBlocks must be positive integers");
  const witnessLogWindowBlocks = settings.witnessLogWindowBlocks ?? logWindowBlocks;
  if (!Number.isSafeInteger(witnessLogWindowBlocks) || witnessLogWindowBlocks < logWindowBlocks) throw new RangeError("witnessLogWindowBlocks must be an integer at least logWindowBlocks");
  const expectation: SettlementExpectation = Object.freeze({
    deploymentId,
    paymentId,
    network: bound.network,
    asset: bound.asset,
    from: bound.from,
    payTo: bound.to,
    value: bound.value,
    nonce: bound.nonce,
    authKey: authKeyOf(bound),
    confirmations,
    logWindowBlocks,
    witnessLogWindowBlocks,
  });
  EXPECTATIONS.add(expectation);
  return expectation;
}

function assertExpectation(expectation: SettlementExpectation): void {
  if (!EXPECTATIONS.has(expectation)) throw new RangeError("expectation must come from settlementExpectationOf");
}

/**
 * 証拠の照らす値が、この注文のものであること（違えば `RangeError`）。`authKey` は network・資産・払った者・nonce から作る値なので、
 * その 4 つを比べることで同じになる（別に比べない）。
 */
function assertSameOrder(expectation: SettlementExpectation, order: OrderRef): void {
  const bound = order.bound;
  const same =
    expectation.deploymentId === order.deploymentId &&
    expectation.paymentId === order.paymentId &&
    expectation.network === bound.network &&
    expectation.asset === bound.asset &&
    expectation.from === bound.from &&
    expectation.payTo === bound.to &&
    expectation.value === bound.value &&
    expectation.nonce === bound.nonce;
  if (!same) throw new RangeError("evidence belongs to another order");
}

/**
 * 読み手が、照らす値の network と資産を読む読み手であること（読む前に。違えば `RangeError`: 配線の誤りで、「まだ」「無い」「停止」のどれでもない）。
 * `identity` は 1 度だけ読んで手元の値で比べる。形の崩れた identity（無い・文字列でない・小文字のアドレスでない）も同じく断る（照らす値は正準の形なので、
 * 形の崩れた値は下の比べで必ず違う。形だけを別に確かめはしない）。
 */
function assertReaderServes(reader: EvidenceReader, expectation: SettlementExpectation): void {
  const identity: unknown = reader.identity;
  if (typeof identity !== "object" || identity === null) throw new RangeError("evidence reader has no identity");
  const { network, asset } = identity as Record<string, unknown>;
  if (network !== expectation.network) throw new RangeError("evidence reader serves another network");
  if (asset !== expectation.asset) throw new RangeError("evidence reader serves another asset");
}

const bindingOf = (expectation: Pick<SettlementExpectation, "from" | "nonce">): AuthorizationBinding => Object.freeze({ from: expectation.from, nonce: expectation.nonce });

// ───────────────────────── 分類（設計 §2.3 の表。上から順。module の中だけ）

/** 分類 a（食い違い）の中身。 */
export type EvidenceConflict =
  /** receipt の log の形が崩れている。 */
  | "logs_malformed"
  /** 取り消しの log がある。 */
  | "canceled"
  /** 一致する `AuthorizationUsed` が 2 つ以上。 */
  | "multiple_uses"
  /** receipt が失敗なのに一致する log がある。 */
  | "reverted_with_event"
  /** `authorizationState` が偽なのに一致する log がある。 */
  | "state_unused_with_event"
  /** 一致する `AuthorizationUsed` の直後の `Transfer` が `from → payTo`・`value` でない（無い・別の event を含む）。 */
  | "transfer_mismatch";

/** 分類 d（まだ）の理由: 読み手の「まだ」の理由のまま、深さが足りない、観測の形が照らす値と合わない。 */
export type EvidencePendingReason = EvidenceNotYetReason | "depth_insufficient" | "observation_malformed";

interface AcceptedCandidate {
  readonly transaction: string;
  readonly inclusion: { readonly number: bigint; readonly hash: string; readonly transactionIndex: number };
  readonly anchor: { readonly number: bigint; readonly hash: string };
  readonly use: AuthorizationUse;
  readonly transfer: DecodedTransfer;
  /** receipt の proxy の log の全体（確かめ直しで、同じ中身であることを比べる）。 */
  readonly logs: Extract<ReceiptLogs, { wellFormed: true }>;
}

/** 1 つの観測の分類（試験と診断のための形。公開の関数はこれを受けない）。 */
export type EvidenceClassification =
  | { readonly class: "X"; readonly transaction: string; readonly break: ImplementationBreak }
  | { readonly class: "a"; readonly transaction: string; readonly conflict: EvidenceConflict }
  | { readonly class: "b"; readonly transaction: string; readonly accepted: AcceptedCandidate }
  | { readonly class: "c"; readonly transaction: string }
  | { readonly class: "d"; readonly transaction: string; readonly reason: EvidencePendingReason };

type ClassifyExpectation = Pick<SettlementExpectation, "from" | "nonce" | "payTo" | "value" | "confirmations">;

function transferMatches(transfer: DecodedTransfer, expectation: ClassifyExpectation): boolean {
  return transfer.from === expectation.from && transfer.to === expectation.payTo && transfer.value === BigInt(expectation.value);
}

/**
 * 1 つの候補の取引の観測を分類する（**分類の唯一の場所**）。`transaction` は観測を求めた取引の hash（正準の形）、`anchor` は求めた anchor の種類。
 *
 * | 読み手の結果 | 分類 |
 * |---|---|
 * | `assumption_broken` | X |
 * | `not_yet`（理由を問わない） | d（同じ理由） |
 * | 観測: 求めた取引でない・求めた種類の anchor でない・block か anchor の hash が正準でない・束縛の答えが無い・一致する log が束縛のものでない | d（`observation_malformed`） |
 * | 観測: receipt の log の形が崩れている／取り消しがある／一致する use が 2 つ以上／一致する use があり、receipt が失敗・状態が偽・直後の Transfer が違う | a |
 * | 観測: 一致する event（use・取り消し）が 1 つも無い（receipt の成否を問わない） | c |
 * | 観測（`latest`）: 一致する use がちょうど 1 つで上の全てを満たすが、深さ（`anchor − b + 1`）が `confirmations` に足りない | d（`depth_insufficient`） |
 * | 観測: 残り（確定の anchor では深さを掛けない。設計 §2.4） | b |
 */
function classifyObservation(transaction: string, result: TransactionObservationResult, expectation: ClassifyExpectation, anchor: AnchorKind): EvidenceClassification {
  if (result.kind === "assumption_broken") return Object.freeze({ class: "X", transaction, break: result.break });
  if (result.kind === "not_yet") return Object.freeze({ class: "d", transaction, reason: result.reason });
  const pending = (reason: EvidencePendingReason): EvidenceClassification => Object.freeze({ class: "d", transaction, reason });
  const conflict = (kind: EvidenceConflict): EvidenceClassification => Object.freeze({ class: "a", transaction, conflict: kind });
  // 観測が、求めた取引の、求めた種類の anchor での、正準の形の読み取りであること（同一性は正準の形で比べる）。
  if (result.transaction !== transaction || result.anchor.kind !== anchor || !HASH32.test(result.inclusion.hash) || !HASH32.test(result.anchor.hash)) return pending("observation_malformed");
  const logs = result.logs;
  if (!logs.wellFormed) return conflict("logs_malformed");
  const matched = result.matched;
  const used = result.authorizationUsed;
  if (matched === undefined || used === undefined) return pending("observation_malformed");
  // 読み手が一致として返した log が、本当に束縛の `(from, nonce)` のもの（読み手の絞り込みを信じない）。
  if (![...matched.uses, ...matched.cancels].every((log) => log.authorizer === expectation.from && log.nonce === expectation.nonce)) return pending("observation_malformed");
  if (matched.cancels.length > 0) return conflict("canceled");
  if (matched.uses.length > 1) return conflict("multiple_uses");
  const use = matched.uses[0];
  if (use === undefined) return Object.freeze({ class: "c", transaction });
  if (result.status !== "success") return conflict("reverted_with_event");
  if (!used) return conflict("state_unused_with_event");
  if (use.next.kind !== "transfer" || !transferMatches(use.next.transfer, expectation)) return conflict("transfer_mismatch");
  // 深さ（設計 §2.3 の 3）。記録する `confirmations` と同じ値で、ここだけで比べる。確定の anchor では掛けない（設計 §2.4）。
  if (anchor === "latest" && result.anchor.number - result.inclusion.number + 1n < BigInt(expectation.confirmations)) return pending("depth_insufficient");
  return Object.freeze({
    class: "b",
    transaction,
    accepted: Object.freeze({
      transaction,
      inclusion: Object.freeze({ number: result.inclusion.number, hash: result.inclusion.hash, transactionIndex: result.inclusion.transactionIndex }),
      anchor: Object.freeze({ number: result.anchor.number, hash: result.anchor.hash }),
      use,
      transfer: use.next.transfer,
      logs,
    }),
  });
}

/**
 * 試験と診断のための純粋な分類（読み手を呼ばず、何も登録しない）。結果（`EvidenceClassification`）を受ける公開の関数は無いので、
 * これで受け入れ・確かめ直し・行の中身に進むことはできない。`anchor` の既定は `latest`。
 */
export const pureEvidenceClassification = Object.freeze({
  classifyObservation(transaction: string, result: TransactionObservationResult, expectation: ClassifyExpectation, anchor: AnchorKind = "latest"): EvidenceClassification {
    return classifyObservation(transaction, result, expectation, anchor);
  },
});

/** 1 つの候補を、束縛を渡して `latest` の anchor で観測し、分類する（観測と分類の唯一の組み合わせ）。 */
async function observeLatest(reader: EvidenceReader, transaction: string, expectation: SettlementExpectation, deadlineAt: number): Promise<EvidenceClassification> {
  const result = await reader.observeTransaction({ transaction, binding: bindingOf(expectation), anchor: "latest", deadlineAt });
  return classifyObservation(transaction, result, expectation, "latest");
}

// ───────────────────────── 結果の形

/** 発行に進めない時の符号（数を決めた一覧。`unknown` の行の `reason`）。 */
export const EVIDENCE_UNRESOLVED_CODES = Object.freeze([
  /** 分類 a（最初の hash か探索の候補）。 */
  "evidence_conflict",
  /** 探索が不完全。 */
  "search_incomplete",
  /** 完全な探索で、受け入れ候補が 0。 */
  "search_not_found",
  /** 完全な探索で、受け入れ候補が 2 つ以上（食い違う候補）。 */
  "search_candidates_conflict",
  /** 完全な探索で、まだ決まらない候補（d）がある。 */
  "search_candidate_pending",
  /** 書く直前の確かめ直しが、1 回目と違う観測を返した。 */
  "recheck_conflict",
  /** 書く直前の確かめ直しが読めないまま、時間が尽きた（呼ぶ側が諦めた時に使う）。 */
  "recheck_pending",
] as const);
export type EvidenceUnresolvedCode = (typeof EVIDENCE_UNRESOLVED_CODES)[number];

/** `unknown` の行の理由（証拠の道が書くもの）。X は records §3 の停止の理由と同じ符号。 */
export const EVIDENCE_UNKNOWN_REASONS = Object.freeze(["source_evidence_assumption", ...EVIDENCE_UNRESOLVED_CODES] as const);
export type EvidenceUnknownReason = (typeof EVIDENCE_UNKNOWN_REASONS)[number];

/**
 * 探索が不完全な理由: 読み手の理由（範囲の拒否・打ち切り・食い違い・anchor の移動・手がかりの上限など）と、core が確かめて見つけた理由。
 * - `range_short`: 結果の範囲が `[頭 − logWindowBlocks, 頭]` を覆わない（頭が anchor と違う、を含む）
 * - `hint_malformed`: 手がかりの形が正準でない（取引・block の hash、event、log の位置）
 * - `hint_out_of_range`: 手がかりの block の番号が結果の範囲の外
 * - `hint_conflict`: 同じ log の位置（block の hash と `logIndex`）に、中身の違う手がかりが 2 つ
 * - `too_many_candidates`: 重複を除いた候補の取引が `MAX_SEARCH_CANDIDATES` を越えた（観測しない）
 */
export type SearchShortfall = SearchIncompleteReason | "range_short" | "hint_malformed" | "hint_out_of_range" | "hint_conflict" | "too_many_candidates";

/** 前提の崩れ（X）。読み手の答えをそのまま持つ（停止の行の中身は `haltPayloadOf` が作る）。 */
export interface AssumptionHalt {
  /** 崩れを見た観測の取引。 */
  readonly transaction: string;
  readonly reported: ImplementationBreak;
}

/** `confirmSettlement` の結果。 */
export type SettlementOutcome =
  /** 確かめ直しを通った（行の中身は `settledPayloadOf`・`realiasedPayloadOf`）。 */
  | { readonly kind: "confirmed"; readonly evidence: ConfirmedSettlement }
  /** 前提が崩れた（X）。`deployment_halted` を先に書き、注文は `unknown`（`source_evidence_assumption`）。 */
  | { readonly kind: "halt"; readonly halt: AssumptionHalt }
  /** 発行に進めない（`unknown` の理由）。`conflict` は a の中身（最初の a）、`shortfalls` は不完全な探索の理由（読み手の理由が先）。 */
  | { readonly kind: "unresolved"; readonly code: EvidenceUnresolvedCode; readonly conflict?: EvidenceConflict; readonly shortfalls?: readonly SearchShortfall[] }
  /**
   * まだ: 何も書かない。`original` は最初の hash が d（`pollMs` の後にもう一度。観測に使える時間が尽きたら `search: "now"`）、
   * `recheck` は確かめ直しが読めない・頭が後戻りした（時間が残ればもう一度。尽きたら `recheck_pending`）。
   */
  | { readonly kind: "pending"; readonly stage: "original" | "recheck"; readonly reason: EvidencePendingReason | "head_regressed" };

/** 確かめ直しを通った証拠（`confirmSettlement` だけが作り、登録する）。照らす値は確かめた時のもの。 */
export interface ConfirmedSettlement {
  readonly kind: "confirmed_settlement";
  readonly expectation: SettlementExpectation;
  /** 取り込みの取引。 */
  readonly transaction: string;
  /** 取り込みの block（番号・hash・取引の位置）と、一致する `AuthorizationUsed` の log の位置。 */
  readonly inclusion: { readonly number: bigint; readonly hash: string; readonly transactionIndex: number; readonly logIndex: number };
  /** 確かめ直しの anchor（新しい `H2`）。 */
  readonly observedHead: { readonly number: bigint; readonly hash: string };
  /** 取り込み以外に観測した取引（`evidence.observed`）。 */
  readonly observed: readonly string[];
}

const CONFIRMED = new WeakSet<ConfirmedSettlement>();

const halted = (classification: Extract<EvidenceClassification, { class: "X" }>): SettlementOutcome =>
  Object.freeze({ kind: "halt", halt: Object.freeze({ transaction: classification.transaction, reported: classification.break }) });
const unresolved = (code: EvidenceUnresolvedCode, detail: { conflict?: EvidenceConflict; shortfalls?: readonly SearchShortfall[] } = {}): SettlementOutcome =>
  Object.freeze({ kind: "unresolved", code, ...(detail.conflict === undefined ? {} : { conflict: detail.conflict }), ...(detail.shortfalls === undefined ? {} : { shortfalls: Object.freeze([...detail.shortfalls]) }) });

// ───────────────────────── 載り直しの探索（module の中だけ）

/** 完全と答えた探索の結果を、core の側で確かめる（範囲と手がかり）。合えば `undefined`。 */
function shortfallOfComplete(result: Extract<SearchResult, { complete: true }>, expectation: SettlementExpectation, which: "settlement" | "witness" = "settlement"): SearchShortfall | undefined {
  const { anchor, fromBlock, toBlock } = result;
  // 見届けの探索は、頼んだ広い幅を覆っていること（狭い範囲の答えを、完全と受けない）。
  const window = BigInt(which === "witness" ? expectation.witnessLogWindowBlocks : expectation.logWindowBlocks);
  const required = toBlock > window ? toBlock - window : 0n;
  if (toBlock !== anchor.number || fromBlock > required) return "range_short";
  const seen = new Map<string, string>();
  for (const hint of result.hints) {
    if (!hintWellFormed(hint)) return "hint_malformed";
    if (hint.blockNumber < fromBlock || hint.blockNumber > toBlock) return "hint_out_of_range";
    const key = `${hint.blockHash}|${hint.logIndex}`;
    const content = `${hint.event}|${hint.transaction}|${hint.blockNumber}`;
    const earlier = seen.get(key);
    if (earlier !== undefined && earlier !== content) return "hint_conflict";
    seen.set(key, content);
  }
  return undefined;
}

function hintWellFormed(hint: SearchResult["hints"][number]): boolean {
  return (hint.event === "used" || hint.event === "canceled") && HASH32.test(hint.transaction) && HASH32.test(hint.blockHash) && Number.isSafeInteger(hint.logIndex) && hint.logIndex >= 0;
}

type SearchDecision = { readonly kind: "accept"; readonly accepted: AcceptedCandidate; readonly observed: readonly string[] } | SettlementOutcome;

/**
 * 載り直しの探索と、その後の判断（設計 §2.3 の「載り直しの探索」と進め方 2・3）。上から順:
 * 候補の観測で X → その場で停止（残りを観測しない） / 不完全（読み手の答え・候補の上限・core の確かめ）→ `search_incomplete` / a が 1 つでも → `evidence_conflict` /
 * d が 1 つでも → `search_candidate_pending` / b が 0 → `search_not_found` / b が 2 つ以上 → `search_candidates_conflict` / b がちょうど 1 つ → 受け入れ。
 * 不完全な探索でも、上限の内の候補は観測する（X を停止にするため）。`original` は最初の hash（取り込みと違えば `observed` に入る）。
 */
async function searchAndDecide(reader: EvidenceReader, expectation: SettlementExpectation, original: string, deadlineAt: number): Promise<SearchDecision> {
  const result = await reader.searchAuthorizationEvents({ binding: bindingOf(expectation), deadlineAt });
  // 候補: 正準の形の取引の hash を、現れた順に重複なく（形の崩れた手がかりは観測できない。完全と答えた探索なら下の確かめが `hint_malformed` にする）。
  const transactions = [...new Set(result.hints.map((hint) => hint.transaction).filter((hash) => typeof hash === "string" && HASH32.test(hash)))];
  // 不完全の理由は全て残す（読み手の理由が先、core の理由が後）。
  const shortfalls: SearchShortfall[] = result.complete ? [] : [result.reason];
  if (transactions.length > MAX_SEARCH_CANDIDATES) return unresolved("search_incomplete", { shortfalls: [...shortfalls, "too_many_candidates"] });
  const candidates: EvidenceClassification[] = [];
  for (const transaction of transactions) {
    const candidate = await observeLatest(reader, transaction, expectation, deadlineAt);
    if (candidate.class === "X") return halted(candidate);
    candidates.push(candidate);
  }
  if (result.complete) {
    const shortfall = shortfallOfComplete(result, expectation);
    if (shortfall !== undefined) shortfalls.push(shortfall);
  }
  if (shortfalls.length > 0) return unresolved("search_incomplete", { shortfalls });
  const conflicted = candidates.find((candidate) => candidate.class === "a");
  if (conflicted !== undefined && conflicted.class === "a") return unresolved("evidence_conflict", { conflict: conflicted.conflict });
  if (candidates.some((candidate) => candidate.class === "d")) return unresolved("search_candidate_pending");
  const accepted = candidates.flatMap((candidate) => (candidate.class === "b" ? [candidate.accepted] : []));
  if (accepted.length === 0) return unresolved("search_not_found");
  if (accepted.length > 1) return unresolved("search_candidates_conflict");
  const chosen = accepted[0]!;
  const observed = [original, ...candidates.map((candidate) => candidate.transaction)].filter((hash, index, all) => hash !== chosen.transaction && all.indexOf(hash) === index);
  return Object.freeze({ kind: "accept", accepted: chosen, observed: Object.freeze(observed) });
}

// ───────────────────────── 書く直前の確かめ直し（module の中だけ）

function logsKeyOf(logs: Extract<ReceiptLogs, { wellFormed: true }>): string {
  const transfer = (t: DecodedTransfer): string => `${t.logIndex}:${t.from}:${t.to}:${t.value}`;
  const uses = logs.uses.map((u) => `${u.logIndex}:${u.authorizer}:${u.nonce}:${u.next.kind}:${u.next.kind === "transfer" ? transfer(u.next.transfer) : u.next.kind === "other_event" ? u.next.logIndex : ""}`);
  const cancels = logs.cancels.map((c) => `${c.logIndex}:${c.authorizer}:${c.nonce}`);
  return JSON.stringify([uses, cancels, logs.transfers.map(transfer)]);
}

/**
 * 書く直前の確かめ直し（設計 §2.3）: 受け入れ候補の取引を、**ここで新しく**観測し、1 回目と比べる（比べの唯一の場所）。登録はここだけ。
 * 2 回目も b で、同じ block の番号・hash・取引の位置、同じ receipt の log（位置と中身）、anchor が後戻りしていない時だけ確かめた。
 * 2 回目が X → 停止。a・c・違う b → 食い違い（`recheck_conflict`）。d → まだ（食い違いにも「無い」にもしない）。
 */
async function recheckAndConfirm(reader: EvidenceReader, expectation: SettlementExpectation, decision: Extract<SearchDecision, { kind: "accept" }>, deadlineAt: number): Promise<SettlementOutcome> {
  const first = decision.accepted;
  const second = await observeLatest(reader, first.transaction, expectation, deadlineAt);
  if (second.class === "X") return halted(second);
  if (second.class === "d") return Object.freeze({ kind: "pending", stage: "recheck", reason: second.reason });
  if (second.class !== "b") return unresolved("recheck_conflict");
  const fresh = second.accepted;
  // 取引の同一性は比べない: 同じ hash を求めて観測し、分類が「求めた取引でない観測」を d（`observation_malformed`）にする。
  const same =
    fresh.inclusion.number === first.inclusion.number &&
    fresh.inclusion.hash === first.inclusion.hash &&
    fresh.inclusion.transactionIndex === first.inclusion.transactionIndex &&
    logsKeyOf(fresh.logs) === logsKeyOf(first.logs);
  if (!same) return unresolved("recheck_conflict");
  if (fresh.anchor.number < first.anchor.number) return Object.freeze({ kind: "pending", stage: "recheck", reason: "head_regressed" });
  // 使う値は 1 回目の値（2 回目と同じことを上で確かめた）と、新しい anchor。
  const evidence: ConfirmedSettlement = Object.freeze({
    kind: "confirmed_settlement",
    expectation,
    transaction: first.transaction,
    inclusion: Object.freeze({ number: first.inclusion.number, hash: first.inclusion.hash, transactionIndex: first.inclusion.transactionIndex, logIndex: first.use.logIndex }),
    observedHead: Object.freeze({ number: fresh.anchor.number, hash: fresh.anchor.hash }),
    observed: decision.observed,
  });
  CONFIRMED.add(evidence);
  return Object.freeze({ kind: "confirmed", evidence });
}

// ───────────────────────── 公開の操作

/**
 * 受信の証拠を確かめる（設計 §2.3 の進め方の全体。1 回の判断）。`transaction` は最初の hash（facilitator の成功の応答の hash、外れた今の取り込みの取引、
 * または運用者が示した hash。どれも手がかりとしてだけ使う）。
 * - 最初の hash が b → 受け入れ候補 / X → 停止 / a → `evidence_conflict` / c → 探索 / d → `pending`（`search: "now"` なら探索）。
 * - 受け入れ候補は、ここで新しく観測し直して比べ、通った時だけ `confirmed`。
 * - 段の期限（設計 §3 の「探索の取り分」）: `search: "now"` の時、最初の hash の観測は `originalDeadlineAt`（あれば。観測に使える時間の終わり）までに
 *   縛る（探索と確かめ直しの取り分を食わない）。観測の段が終わっている時（呼ぶ側が `original: "skip"` を渡す）は、最初の hash を観測せずに探索から始める
 *   （最初の hash は手がかりとして `observed` に残る。取り込みが窓の内なら、探索がその取引を候補として観測する）。
 */
export async function confirmSettlement(
  reader: EvidenceReader,
  expectation: SettlementExpectation,
  request: { readonly transaction: string; readonly deadlineAt: number; readonly search?: "if_unrelated" | "now"; readonly originalDeadlineAt?: number; readonly original?: "observe" | "skip" },
): Promise<SettlementOutcome> {
  assertExpectation(expectation);
  const { transaction, deadlineAt } = request;
  const mode = request.search ?? "if_unrelated";
  if (typeof transaction !== "string" || !HASH32.test(transaction)) throw new RangeError("transaction must be a lowercase 32-byte hex");
  if (mode !== "if_unrelated" && mode !== "now") throw new RangeError("search must be if_unrelated or now");
  assertReaderServes(reader, expectation);
  if (mode === "now" && request.original === "skip") {
    const searched = await searchAndDecide(reader, expectation, transaction, deadlineAt);
    return searched.kind !== "accept" ? searched : recheckAndConfirm(reader, expectation, searched, deadlineAt);
  }
  const originalDeadlineAt = mode === "now" && request.originalDeadlineAt !== undefined ? Math.min(request.originalDeadlineAt, deadlineAt) : deadlineAt;
  const original = await observeLatest(reader, transaction, expectation, originalDeadlineAt);
  if (original.class === "X") return halted(original);
  if (original.class === "a") return unresolved("evidence_conflict", { conflict: original.conflict });
  if (original.class === "b") return recheckAndConfirm(reader, expectation, Object.freeze({ kind: "accept", accepted: original.accepted, observed: Object.freeze([]) }), deadlineAt);
  if (original.class === "d" && mode !== "now") return Object.freeze({ kind: "pending", stage: "original", reason: original.reason });
  const decision = await searchAndDecide(reader, expectation, transaction, deadlineAt);
  if (decision.kind !== "accept") return decision;
  return recheckAndConfirm(reader, expectation, decision, deadlineAt);
}

/** `confirmDisplacement` の結果。 */
export type DisplacementOutcome =
  | { readonly kind: "displaced" }
  | { readonly kind: "halt"; readonly halt: AssumptionHalt }
  | { readonly kind: "pending"; readonly reason: EvidencePendingReason | SearchShortfall };

/**
 * 記録した取り込みが正規でなくなったことの、**積極的な証拠**（設計 §2.4 (A)「receipt が消えた → `source_displaced`」）。読み取りは全て、
 * 最初に読んだ確定の anchor `A` に固定する。次の全てが成り立つ時だけ `displaced`:
 * (i) `A` の番号 ≥ 記録した取り込みの番号 + `confirmations`（`A` は取り込みの高さを十分に越えている）、
 * (ii) `A` の下の、取り込みの高さの正規の block の hash が、記録した hash と**違う**（同じなら取り込みは正規のまま: receipt が無くても読み手の
 *      食い違いとして「まだ」）、
 * (iii) `A` で終わる探索が完全で、範囲が取り込みの高さを含み、記録した取引を手がかりに挙げない、
 * (iv) `A` で、記録した取引の receipt が無い（答えの anchor が `A`）。
 * ほかは全て「まだ」（行を書かない）。遅れた頭・窓の外の古い取り込み・読み手の食い違いでは外さない。
 */
export async function confirmDisplacement(
  reader: EvidenceReader,
  expectation: SettlementExpectation,
  recorded: { readonly transaction: string; readonly blockNumber: bigint; readonly blockHash: string },
  deadlineAt: number,
): Promise<DisplacementOutcome> {
  assertExpectation(expectation);
  assertReaderServes(reader, expectation);
  const { transaction, blockNumber, blockHash } = recorded;
  if (typeof transaction !== "string" || !HASH32.test(transaction) || typeof blockHash !== "string" || !HASH32.test(blockHash) || typeof blockNumber !== "bigint" || blockNumber < 0n) {
    throw new RangeError("recorded inclusion must be canonical");
  }
  const pending = (reason: Extract<DisplacementOutcome, { kind: "pending" }>["reason"]): DisplacementOutcome => Object.freeze({ kind: "pending", reason });
  const read = await reader.readAnchor("finalized", deadlineAt);
  if (read.kind !== "anchor") return pending(read.reason);
  const a = read.anchor;
  if (a.kind !== "finalized" || typeof a.number !== "bigint" || typeof a.hash !== "string" || !HASH32.test(a.hash)) return pending("observation_malformed");
  const pin = Object.freeze({ number: a.number, hash: a.hash });
  const atPin = (anchor: { readonly kind?: unknown; readonly number?: unknown; readonly hash?: unknown } | undefined): boolean => anchor !== undefined && anchor.kind === "finalized" && anchor.number === pin.number && anchor.hash === pin.hash;
  // (i)
  if (pin.number < blockNumber + BigInt(expectation.confirmations)) return pending("depth_insufficient");
  // (ii)
  const canonical = await reader.readCanonicalBlock({ number: blockNumber, pin, deadlineAt });
  if (canonical.kind !== "observed") return pending(canonical.reason);
  if (!atPin(canonical.anchor) || canonical.block.number !== blockNumber) return pending("reads_disagree");
  if (canonical.block.hash === blockHash) return pending("reads_disagree");
  // (iv)
  const receipt = await reader.observeTransaction({ transaction, binding: bindingOf(expectation), anchor: "finalized", deadlineAt, pin });
  if (receipt.kind === "assumption_broken") return Object.freeze({ kind: "halt", halt: Object.freeze({ transaction, reported: receipt.break }) });
  if (receipt.kind !== "not_yet") return pending("reads_disagree");
  if (receipt.reason !== "receipt_absent") return pending(receipt.reason);
  if (!atPin(receipt.anchor)) return pending("reads_disagree");
  // (iii)
  const search = await reader.searchAuthorizationEvents({ binding: bindingOf(expectation), deadlineAt, pin });
  if (!search.complete) return pending(search.reason);
  if (!atPin(search.anchor)) return pending("reads_disagree");
  const shortfall = shortfallOfComplete(search, expectation);
  if (shortfall !== undefined) return pending(shortfall);
  if (search.fromBlock > blockNumber || search.toBlock < blockNumber) return pending("range_short");
  if (search.hints.some((hint) => hint.transaction === transaction)) return pending("reads_disagree");
  return Object.freeze({ kind: "displaced" });
}

/** 確定の anchor で確かめた取り込み（`verifyFinalized` だけが作り、登録する）。発行の道の証拠（`ConfirmedSettlement`）の代わりにならない。 */
export interface FinalizedSettlement {
  readonly kind: "finalized_settlement";
  readonly expectation: SettlementExpectation;
  readonly transaction: string;
  readonly inclusion: { readonly number: bigint; readonly hash: string; readonly transactionIndex: number; readonly logIndex: number };
  /** 確かめた確定の anchor `F`。 */
  readonly finalizedAnchor: { readonly number: bigint; readonly hash: string };
}

const FINALIZED = new WeakSet<FinalizedSettlement>();

export type FinalizedOutcome =
  | { readonly kind: "finalized"; readonly evidence: FinalizedSettlement }
  | { readonly kind: "halt"; readonly halt: AssumptionHalt }
  /** a（確定した食い違い）。 */
  | { readonly kind: "conflict"; readonly conflict: EvidenceConflict }
  /** c（この取引に一致する event が無い）。 */
  | { readonly kind: "unrelated" }
  /** まだ。`progress` は読み手が返した祖先の確かめの途中の点（次の呼び出しの `resumeFrom` に渡す。同じ読み手の instance だけが受ける）。 */
  | { readonly kind: "pending"; readonly reason: EvidencePendingReason; readonly progress?: VerifiedAncestor };

/**
 * 確定の anchor `F` での確かめ（設計 §2.4 の決着: §2.3 の 2・4〜7 を `F` を anchor にして満たす。1 の新しさと 3 の深さは掛けない）。
 * 1 回の読み手の操作。`resumeFrom` は前の結果の `progress` をそのまま渡す。
 */
export async function verifyFinalized(
  reader: EvidenceReader,
  expectation: SettlementExpectation,
  request: { readonly transaction: string; readonly deadlineAt: number; readonly resumeFrom?: VerifiedAncestor },
): Promise<FinalizedOutcome> {
  assertExpectation(expectation);
  const { transaction, deadlineAt, resumeFrom } = request;
  if (typeof transaction !== "string" || !HASH32.test(transaction)) throw new RangeError("transaction must be a lowercase 32-byte hex");
  assertReaderServes(reader, expectation);
  const result = await reader.observeTransaction({ transaction, binding: bindingOf(expectation), anchor: "finalized", deadlineAt, ...(resumeFrom === undefined ? {} : { resumeFrom }) });
  if (result.kind === "not_yet") return Object.freeze({ kind: "pending", reason: result.reason, ...(result.progress === undefined ? {} : { progress: result.progress }) });
  const classification = classifyObservation(transaction, result, expectation, "finalized");
  switch (classification.class) {
    case "X":
      return Object.freeze({ kind: "halt", halt: Object.freeze({ transaction, reported: classification.break }) });
    case "a":
      return Object.freeze({ kind: "conflict", conflict: classification.conflict });
    case "c":
      return Object.freeze({ kind: "unrelated" });
    case "d":
      return Object.freeze({ kind: "pending", reason: classification.reason });
    case "b": {
      const { accepted } = classification;
      const evidence: FinalizedSettlement = Object.freeze({
        kind: "finalized_settlement",
        expectation,
        transaction,
        inclusion: Object.freeze({ number: accepted.inclusion.number, hash: accepted.inclusion.hash, transactionIndex: accepted.inclusion.transactionIndex, logIndex: accepted.use.logIndex }),
        finalizedAnchor: Object.freeze({ number: accepted.anchor.number, hash: accepted.anchor.hash }),
      });
      FINALIZED.add(evidence);
      return Object.freeze({ kind: "finalized", evidence });
    }
  }
}

// ───────────────────────── 見届けの共通の決着（設計 §2.4 の (A)(B) 共通。タスク P-T5c）

/** 確定の anchor で決めた、取り込みの無い決着（`unused_after_expiry`・`canceled`）の証拠。`witnessReconciliation` だけが作り、登録する。 */
export interface ExpiryReconciliation {
  readonly kind: "expiry_reconciliation";
  readonly expectation: SettlementExpectation;
  readonly outcome: "unused_after_expiry" | "canceled";
  /** 決めた確定の anchor（`unused_after_expiry` は状態を読んだ anchor、`canceled` は取り消しの取引を観測した anchor）。 */
  readonly finalizedAnchor: { readonly number: bigint; readonly hash: string };
  /**
   * `canceled` の時: 取り消しの取引の receipt に、proxy の `Transfer` の log が 1 つも無い（返金の送信の側の確かめが使う。設計 §2.6「確定した取り消しの
   * log があり、送金の log が無い」）。`unused_after_expiry` では常に真（取引が無い）。見届けの行の中身には入らない。
   */
  readonly transferFree: boolean;
}

const EXPIRY_RECONCILED = new WeakSet<ExpiryReconciliation>();

/**
 * 1 回の見届けの観測で、確かめる取引の数の上限（知っている取引 + 探索の新しい手がかりの合計。重複を除く）。越えたら（手がかりは観測せずに）「まだ」
 * （格上げにはしない）。1 回の RPC の操作の数は、状態の読み取り 1 + 探索 1 + 取引の観測（合計でこの上限まで。それぞれ祖先の確かめの続きを
 * `MAX_WITNESS_RESUMES` 回まで）。手がかりだけでも `MAX_SEARCH_CANDIDATES` を越えれば「まだ」。
 */
const MAX_WITNESS_TRANSACTIONS = 2 * MAX_SEARCH_CANDIDATES;
/** 1 つの取引の確定の anchor での観測を、祖先の確かめの途中の点から続ける回数の上限（1 回の見届けの観測の中だけ）。 */
const MAX_WITNESS_RESUMES = 8;

/** `witnessReconciliation` の結果。 */
export type WitnessOutcome =
  /** 確定の anchor の時刻が、まだ `validBefore` より前（共通の決着の前。何も書かない）。 */
  | { readonly kind: "not_due" }
  /** 確定した取り込み（(A) は `finalized`、(B) は `paid_finalized`。行の中身は `reconciledPayloadOf`）。 */
  | { readonly kind: "finalized"; readonly evidence: FinalizedSettlement }
  /** `unused_after_expiry`・`canceled`（行の中身は `expiryReconciledPayloadOf`）。 */
  | { readonly kind: "expired"; readonly evidence: ExpiryReconciliation }
  /** 状態は真（使われた・取り消された）だが、確定した取り込みを決められない（格上げの理由）。 */
  | { readonly kind: "escalate"; readonly reason: EscalationReasonCode }
  /** 前提の崩れ（X）。 */
  | { readonly kind: "halt"; readonly halt: AssumptionHalt }
  /** 読めない・まだ決まらない（探索の不完全・決まらない候補を含む）。何も書かない。格上げにもしない。 */
  | { readonly kind: "pending"; readonly reason: EvidencePendingReason | SearchShortfall | "state_malformed" | "too_many_transactions" };

/**
 * 見届けの共通の決着（設計 §2.4 の (A)(B) 共通: 確定の anchor `F` の時刻が `validBefore` 以上になってから）。読み取りは全て `finalized` の anchor:
 * 1. `F` で `authorizationState` を読む（実装の確かめを含む。答えの anchor が確定のものでなければ「まだ」）。X → 停止。読めない → まだ。
 *    `F` の時刻 < `validBefore` → `not_due`。偽 → `unused_after_expiry`。
 * 2. 真: `F`（状態を読んだ確定の block の番号と hash）を 1 度だけ決め、以後の読み取りは全て `F` に固定する（答えの anchor が `F` でなければまだ）。
 *    知っている取引（運用者が示した hash・受け付けの hash・別名など。手がかりとしてだけ使う）を全て、`F` で観測する。X → その場で停止。
 * 3. `F` で終わる窓を探索し、新しい手がかりの取引を全て `F` で観測する（合計の上限越え → まだ）。全てを見てから、上から順（P-T5a の
 *    完全さの順）: X → 停止 / 探索の不完全・範囲の不足 → まだ / まだ（d。載らなかった T の例外は本文）→ まだ（**読めないことは格上げにしない**）/
 *    食い違い（a）→ 格上げ `evidence_conflict` / 観測の全体で、この nonce の成功した使用と取り消しの合計が 2 つ以上 → 格上げ `evidence_conflict` /
 *    使用 1 つ → `finalized` / 取り消しだけ（成功した receipt・確定の anchor・一致する取り消しが 1 つ・use が無い・状態が「使われた」）1 つ →
 *    `canceled` / 何も無い → 格上げ `search_not_found`。
 * 1 回の読み手の操作の列。全て同じ `deadlineAt` で縛る。結果の証拠は、その直後の 1 回の行の書き込みのためだけ（保存・持ち越ししない）。
 * 外からは固定（`pin`）を受けない: `F` は常に読み手の今の確定の block。
 */
export async function witnessReconciliation(
  reader: EvidenceReader,
  expectation: SettlementExpectation,
  order: OrderRef,
  request: { readonly knownTransactions: readonly string[]; readonly deadlineAt: number },
): Promise<WitnessOutcome> {
  return witnessReconciliationAt(reader, expectation, order, { knownTransactions: request.knownTransactions, deadlineAt: request.deadlineAt }, undefined);
}

/**
 * `witnessReconciliation` の本体。`pin` は、この module が `finalized` の読み取りから作った印（`FinalizedAnchor`）だけ（返金の送信の側が、受信の側の
 * 読み取りの印を渡す）。印でない値（呼ぶ側の block の参照）は投げる。読み手も、固定した block が今の確定の block 以下で、その祖先であることを確かめる。
 */
async function witnessReconciliationAt(
  reader: EvidenceReader,
  expectation: SettlementExpectation,
  order: OrderRef,
  request: { readonly knownTransactions: readonly string[]; readonly deadlineAt: number },
  pinned: FinalizedAnchor | undefined,
): Promise<WitnessOutcome> {
  if (pinned !== undefined && !FINALIZED_ANCHORS.has(pinned)) throw new RangeError("pin must be a finalized anchor read by this module");
  assertExpectation(expectation);
  assertSameOrder(expectation, order);
  const validBefore = decimalOf(order.bound.validBefore);
  if (validBefore === undefined) throw new RangeError("bound validBefore must be a canonical decimal");
  const { deadlineAt } = request;
  if (!Array.isArray(request.knownTransactions) || !request.knownTransactions.every((hash) => typeof hash === "string" && HASH32.test(hash))) throw new RangeError("known transactions must be lowercase 32-byte hex");
  assertReaderServes(reader, expectation);
  const known = [...new Set(request.knownTransactions)];
  const pending = (reason: Extract<WitnessOutcome, { kind: "pending" }>["reason"]): WitnessOutcome => Object.freeze({ kind: "pending", reason });
  const halt = (transaction: string, reported: ImplementationBreak): WitnessOutcome => Object.freeze({ kind: "halt", halt: Object.freeze({ transaction, reported }) });
  if (known.length > MAX_WITNESS_TRANSACTIONS) return pending("too_many_transactions");

  const state = await reader.readAuthorizationState({ binding: bindingOf(expectation), anchor: "finalized", deadlineAt, ...(pinned === undefined ? {} : { pin: Object.freeze({ number: pinned.number, hash: pinned.hash }) }) });
  if (state.kind === "assumption_broken") return halt(known[0] ?? "", state.break);
  if (state.kind === "not_yet") return pending(state.reason);
  // 状態は確定の anchor で読んだものだけ（`latest` などの anchor の答えは、決着の根拠にしない）。
  if (state.anchor?.kind !== "finalized" || typeof state.anchor.number !== "bigint" || typeof state.anchor.timestamp !== "bigint" || typeof state.anchor.hash !== "string" || !HASH32.test(state.anchor.hash) || typeof state.used !== "boolean") return pending("state_malformed");
  if (state.anchor.timestamp < validBefore) return Object.freeze({ kind: "not_due" });
  const expired = (outcome: ExpiryReconciliation["outcome"], anchor: { readonly number: bigint; readonly hash: string }, transferFree = true): WitnessOutcome => {
    const evidence: ExpiryReconciliation = Object.freeze({ kind: "expiry_reconciliation", expectation, outcome, finalizedAnchor: Object.freeze({ number: anchor.number, hash: anchor.hash }), transferFree });
    EXPIRY_RECONCILED.add(evidence);
    return Object.freeze({ kind: "expired", evidence });
  };
  if (!state.used) return expired("unused_after_expiry", state.anchor);
  // `F` はこの 1 回の決着で 1 度だけ決める（状態を読んだ確定の block）。以後の読み取り（観測・探索）は全て `F` に固定し、答えの anchor が `F` と
  // 同じ番号・hash でなければ「まだ」（同じ高さの別の block の答えを混ぜない）。
  const pin = Object.freeze({ number: state.anchor.number, hash: state.anchor.hash });
  const atPin = (anchor: { readonly kind?: unknown; readonly number?: unknown; readonly hash?: unknown } | undefined): boolean => anchor !== undefined && anchor.kind === "finalized" && anchor.number === pin.number && anchor.hash === pin.hash;

  /** 1 つの取引を `F` で観測した分類（取り消しだけの取引は別の符号）。 */
  type Seen = EvidenceClassification | { readonly class: "cancel_only"; readonly transaction: string; readonly anchor: { readonly number: bigint; readonly hash: string }; readonly transferFree: boolean };
  const observeFinalized = async (transaction: string): Promise<Seen> => {
    let result = await reader.observeTransaction({ transaction, binding: bindingOf(expectation), anchor: "finalized", deadlineAt, pin });
    // 古い取り込み: 読み手が返した祖先の確かめの途中の点から、同じ操作の中で続ける（`MAX_WITNESS_RESUMES` 回まで。点は保存しない）。
    for (let resumes = 0; resumes < MAX_WITNESS_RESUMES && result.kind === "not_yet" && result.progress !== undefined; resumes += 1) {
      result = await reader.observeTransaction({ transaction, binding: bindingOf(expectation), anchor: "finalized", deadlineAt, resumeFrom: result.progress, pin });
    }
    // `F` で読んだと示せない答え（別の block の anchor）は「まだ」。receipt の無さも、`F` で読んだと示せる時（答えの anchor が `F`）だけ、
    // 下の「載らなかった T」の例外の材料にする（それ以外は食い違いの「まだ」）。X は anchor を問わず停止（崩れはどの block で見ても配備に掛かる）。
    if (result.kind === "observed" && !atPin(result.anchor)) return Object.freeze({ class: "d", transaction, reason: "reads_disagree" });
    if (result.kind === "not_yet" && result.reason === "receipt_absent" && !atPin(result.anchor)) return Object.freeze({ class: "d", transaction, reason: "reads_disagree" });
    const classification = classifyObservation(transaction, result, expectation, "finalized");
    // 取り消しだけの取引: 成功した receipt、確定の anchor、一致する取り消しの log がちょうど 1 つ、一致する use が無く、同じ anchor の状態が「使われた」。
    // ほか（巻き戻った receipt・状態が「使われていない」と答える取り消しなど、互いに合わない観測）は、取り消しにしない（食い違いのまま: 格上げ）。
    if (
      classification.class === "a" &&
      classification.conflict === "canceled" &&
      result.kind === "observed" &&
      result.status === "success" &&
      result.anchor.kind === "finalized" &&
      // 取り込みが確定の anchor の下にあること（受信の側の読み取りと同じ決まり。上なら確定していない）。
      typeof result.inclusion.number === "bigint" &&
      result.inclusion.number <= result.anchor.number &&
      result.authorizationUsed === true &&
      result.matched !== undefined &&
      result.matched.uses.length === 0 &&
      result.matched.cancels.length === 1
    ) {
      return Object.freeze({ class: "cancel_only", transaction, anchor: Object.freeze({ number: result.anchor.number, hash: result.anchor.hash }), transferFree: result.logs.wellFormed && result.logs.transfers.length === 0 });
    }
    return classification;
  };
  const finalizedOf = (accepted: AcceptedCandidate): WitnessOutcome => {
    const evidence: FinalizedSettlement = Object.freeze({
      kind: "finalized_settlement",
      expectation,
      transaction: accepted.transaction,
      inclusion: Object.freeze({ number: accepted.inclusion.number, hash: accepted.inclusion.hash, transactionIndex: accepted.inclusion.transactionIndex, logIndex: accepted.use.logIndex }),
      finalizedAnchor: Object.freeze({ number: accepted.anchor.number, hash: accepted.anchor.hash }),
    });
    FINALIZED.add(evidence);
    return Object.freeze({ kind: "finalized", evidence });
  };

  // 2. 知っている取引と 3. 探索の手がかりを、全て観測してから決める（最初の b・取り消しで返さない: 後の観測の食い違い・不完全を見落とさない）。
  // 手がかりは手がかり: `F` で観測し直したものだけが数える。
  const seen: Seen[] = [];
  for (const transaction of known) {
    const one = await observeFinalized(transaction);
    if (one.class === "X") return halt(transaction, one.break);
    seen.push(one);
  }
  // 探索も `F` に固定する（範囲の終わり = `F`）。幅は、見届け（呼ぶ側の固定が無い）だけ、見届けの幅（`witnessLogWindowBlocks`。P-T13b の 3d）。
  // 返金の送信の側の読み取り（受信の側の anchor を固定に渡す）は、今までどおり `logWindowBlocks`（返金の成り立つ範囲を変えない）。
  const searchWindow: "settlement" | "witness" = pinned === undefined ? "witness" : "settlement";
  const search = await reader.searchAuthorizationEvents({ binding: bindingOf(expectation), deadlineAt, pin, window: searchWindow });
  const fresh = [...new Set(search.hints.map((hint) => hint.transaction).filter((hash) => typeof hash === "string" && HASH32.test(hash)))].filter((hash) => !known.includes(hash));
  if (fresh.length > MAX_SEARCH_CANDIDATES) return pending("too_many_candidates");
  if (known.length + fresh.length > MAX_WITNESS_TRANSACTIONS) return pending("too_many_transactions");
  for (const transaction of fresh) {
    const one = await observeFinalized(transaction);
    if (one.class === "X") return halt(transaction, one.break);
    seen.push(one);
  }
  // 探索の完全さは 1 度だけ計算する: 完全と答え、`F` に固定した範囲（終わりが `F` の番号・hash）で、範囲と手がかりの確かめが通ること。
  const searchGap: Extract<WitnessOutcome, { kind: "pending" }>["reason"] | undefined = !search.complete ? search.reason : !atPin(search.anchor) ? "reads_disagree" : shortfallOfComplete(search, expectation, searchWindow);
  // 判断の順（P-T5a の完全さの順）: X（上で返した）→ 探索の不完全・範囲の不足 → まだの候補（d）→ 食い違い（a）→ 使用・取り消しの数 → 決める。
  if (searchGap !== undefined) return pending(searchGap);
  // 観測の全体（知っている取引と探索の手がかり。取引の hash で重複なし）での、この nonce の成功した使用 U と成功した取り消し C。
  const uses = seen.flatMap((one) => (one.class === "b" ? [one.accepted] : []));
  const cancels = seen.flatMap((one) => (one.class === "cancel_only" ? [one] : []));
  const consumers = uses.length + cancels.length;
  const hinted = new Set(search.hints.map((hint) => hint.transaction));
  // 載らなかった知っている取引（receipt が無い: d `receipt_absent`）を「まだ」に数えない唯一の決まり（見届け・回復の確かめ直し・運用者の解決は、
  // 全てこの関数を通る）。同じ確定の anchor `F` で、次が全て成り立つ時だけ:
  //   (1) `F` の `authorizationState(from, nonce)` が「使われた」（この点に来るのは、上で `state.used` が真の時だけ）、
  //   (2) `F` に固定した authorization の窓の探索が完全（上の `searchGap` が無い）、
  //   (3) 観測の全体で、この nonce を消費した成功の取引（注文に合う使用、または取り消し）がちょうど 1 つ、
  //   かつ探索が T そのものを一致する event として挙げていない（挙げていれば、receipt の無さと食い違う: まだ）。
  // 理由: EIP-3009 の nonce は 1 度しか使えない（使用でも取り消しでも消費される）。T′ が確定したなら、T が後で成功することは無い。T の receipt が
  // 無いことは、それ以上の何も伝えない。決着は T′ から決める（使用なら (A) finalized・(B) paid_finalized、取り消しなら canceled）。
  const receiptAbsentButSuperseded = (one: Seen): boolean => one.class === "d" && one.reason === "receipt_absent" && known.includes(one.transaction) && !hinted.has(one.transaction) && consumers === 1;
  const undecided = seen.find((one) => one.class === "d" && !receiptAbsentButSuperseded(one));
  if (undecided !== undefined && undecided.class === "d") return pending(undecided.reason);
  const conflicted = seen.find((one) => one.class === "a");
  if (conflicted !== undefined) return Object.freeze({ kind: "escalate", reason: "evidence_conflict" });
  // 使用と取り消しの一意さ（全体で）: 2 つ以上は食い違い（閉じない・返金の事実を作らない・確定にしない）。
  if (consumers > 1) return Object.freeze({ kind: "escalate", reason: "evidence_conflict" });
  if (uses.length === 1) return finalizedOf(uses[0]!);
  if (cancels.length === 1) return expired("canceled", cancels[0]!.anchor, cancels[0]!.transferFree);
  return Object.freeze({ kind: "escalate", reason: "search_not_found" });
}

function decimalOf(value: unknown): bigint | undefined {
  return typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value) ? BigInt(value) : undefined;
}

/** `source_reconciled`（`unused_after_expiry`・`canceled`）の中身。`witnessReconciliation` の証拠からだけ作る。 */
export function expiryReconciledPayloadOf(evidence: ExpiryReconciliation, order: OrderRef): Record<string, unknown> {
  if (!EXPIRY_RECONCILED.has(evidence)) throw new RangeError("evidence has not been decided at a finalized anchor");
  assertSameOrder(evidence.expectation, order);
  return { outcome: evidence.outcome, finalizedAnchor: { number: evidence.finalizedAnchor.number.toString(), hash: evidence.finalizedAnchor.hash } };
}

// ───────────────────────── 行の中身（reducer がそのまま受ける正準の形）

function confirmedOf(evidence: ConfirmedSettlement, order: OrderRef): ConfirmedSettlement {
  if (!CONFIRMED.has(evidence)) throw new RangeError("evidence has not passed the recheck before write");
  assertSameOrder(evidence.expectation, order);
  return evidence;
}

function inclusionPayloadOf(evidence: Pick<ConfirmedSettlement, "transaction" | "inclusion">): MarkedInclusion {
  return Object.freeze({ txRef: evidence.transaction, blockNumber: evidence.inclusion.number.toString(), blockHash: evidence.inclusion.hash, logIndex: String(evidence.inclusion.logIndex) });
}

/** `source_settled`（`rv: 3`）の中身。払った者・nonce・確認の数は証拠の照らす値から。`observed` は観測した別の hash（取り込みと同じなら入らない）。 */
export function settledPayloadOf(evidence: ConfirmedSettlement, order: OrderRef): Record<string, unknown> {
  const confirmed = confirmedOf(evidence, order);
  const inclusion = inclusionPayloadOf(confirmed);
  return {
    txRef: inclusion.txRef,
    eventId: confirmed.expectation.nonce,
    rv: EVIDENCE_RECORD_VERSION,
    payer: confirmed.expectation.from,
    evidence: {
      inclusion: { blockNumber: inclusion.blockNumber, blockHash: inclusion.blockHash, logIndex: inclusion.logIndex },
      observedHead: { number: confirmed.observedHead.number.toString(), hash: confirmed.observedHead.hash },
      confirmations: String(confirmed.expectation.confirmations),
      observed: [...confirmed.observed],
    },
  };
}

/** `source_realiased` の中身（`previous` は外れた今の取り込み。元の載り方への復帰では、`inclusion` が `previous` と同じ値）。 */
export function realiasedPayloadOf(evidence: ConfirmedSettlement, order: OrderRef, previous: MarkedInclusion): Record<string, unknown> {
  const inclusion = inclusionPayloadOf(confirmedOf(evidence, order));
  return { inclusion: { ...inclusion }, previous: { txRef: previous.txRef, blockNumber: previous.blockNumber, blockHash: previous.blockHash, logIndex: previous.logIndex } };
}

/** `source_reconciled`（`finalized`・`paid_finalized`）の中身。確定の anchor で確かめた証拠からだけ作る。 */
export function reconciledPayloadOf(evidence: FinalizedSettlement, order: OrderRef, outcome: "finalized" | "paid_finalized"): Record<string, unknown> {
  if (!FINALIZED.has(evidence)) throw new RangeError("evidence has not been verified at a finalized anchor");
  assertSameOrder(evidence.expectation, order);
  if (outcome !== "finalized" && outcome !== "paid_finalized") throw new RangeError("outcome must be finalized or paid_finalized");
  return { outcome, inclusion: { ...inclusionPayloadOf(evidence) }, finalizedAnchor: { number: evidence.finalizedAnchor.number.toString(), hash: evidence.finalizedAnchor.hash } };
}

/** 停止か発行に進めない結果の、`unknown` の行の理由。 */
export function unknownReasonOf(outcome: Extract<SettlementOutcome, { kind: "halt" | "unresolved" }>): EvidenceUnknownReason {
  return outcome.kind === "halt" ? "source_evidence_assumption" : outcome.code;
}

/** `unknown` の行の中身（理由は閉じた一覧の符号だけ）。 */
export function unknownPayloadOf(reason: EvidenceUnknownReason): Record<string, unknown> {
  if (!(EVIDENCE_UNKNOWN_REASONS as readonly string[]).includes(reason)) throw new RangeError("unknown evidence reason");
  return { outcome: "unknown", reason };
}

/** `source_reconcile_escalated` の中身（理由は `ESCALATION_REASON_CODES` だけ。reducer も同じ一覧で確かめる）。 */
export function escalationPayloadOf(reason: EscalationReasonCode): Record<string, unknown> {
  if (!(ESCALATION_REASON_CODES as readonly string[]).includes(reason)) throw new RangeError("unknown escalation reason");
  return { reason };
}

// ───────────────────────── 返金の側の読み取り（設計 §2.6、タスク P-T5d）

/**
 * 返金の受信の側: Router が確定の anchor で読んだ取引の、全ての `AuthorizationUsed` と、それぞれの直後の `Transfer`（`readRefundInbound` だけが作る）。
 * 要求の中の同一性は使わない。対象を 1 つに決めるのは store（持ち主の索引と受取先の履歴は store が持つ: `refundTargetOf`）。
 */
export interface RefundInboundEvidence {
  readonly kind: "refund_inbound";
  readonly network: string;
  readonly asset: string;
  readonly transaction: string;
  readonly inclusion: { readonly number: bigint; readonly hash: string };
  /** 読んだ確定の anchor `F`（この 1 回の操作の全ての読み取りを、これに揃える）。この module が `finalized` の読み取りから作った印（`FinalizedAnchor`）。 */
  readonly anchor: FinalizedAnchor;
  readonly uses: readonly RefundChainUse[];
}

/**
 * 確定の anchor の印: この module の、`finalized` の anchor を読んだ操作だけが作る（番号と hash）。読み取りを固定する `pin` には、この印だけを使う
 * （呼ぶ側が作った block の参照・確定していない block は固定にしない）。外から作れない（module の private な WeakSet に無いものは印でない）。
 */
export interface FinalizedAnchor {
  readonly number: bigint;
  readonly hash: string;
}

const FINALIZED_ANCHORS = new WeakSet<FinalizedAnchor>();

function finalizedAnchorOf(number: bigint, hash: string): FinalizedAnchor {
  const anchor: FinalizedAnchor = Object.freeze({ number, hash });
  FINALIZED_ANCHORS.add(anchor);
  return anchor;
}

export type RefundInboundOutcome =
  | { readonly kind: "observed"; readonly evidence: RefundInboundEvidence }
  /** 確定した取引に、この proxy の `AuthorizationUsed` が 1 つも無い（失敗した取引を含む）。 */
  | { readonly kind: "absent" }
  /** 食い違い（log の形の崩れ・取り消し・直後が送金でない・同じ authorization の 2 つの使用）。予定の行に書けない大きさの集合も同じに扱う。 */
  | { readonly kind: "conflict" }
  /** 読めない・まだ（「無い」とは言わない）。 */
  | { readonly kind: "pending" }
  | { readonly kind: "halt"; readonly halt: AssumptionHalt };

const REFUND_INBOUND = new WeakSet<RefundInboundEvidence>();

/** 返金の受信の側の読み取り（確定の anchor。1 回の読み手の操作。祖先の確かめは途中の点から `MAX_WITNESS_RESUMES` 回まで続ける）。 */
export async function readRefundInbound(reader: EvidenceReader, request: { readonly network: string; readonly transaction: string; readonly deadlineAt: number }): Promise<RefundInboundOutcome> {
  const { network, transaction, deadlineAt } = request;
  if (typeof transaction !== "string" || !HASH32.test(transaction)) throw new RangeError("transaction must be a lowercase 32-byte hex");
  const identity: unknown = reader.identity;
  const served = typeof identity === "object" && identity !== null ? (identity as Record<string, unknown>) : {};
  if (served["network"] !== network || typeof served["asset"] !== "string" || !ADDRESS.test(served["asset"])) throw new RangeError("evidence reader serves another network");
  const asset = served["asset"];
  let result = await reader.observeTransaction({ transaction, anchor: "finalized", deadlineAt });
  for (let resumes = 0; resumes < MAX_WITNESS_RESUMES && result.kind === "not_yet" && result.progress !== undefined; resumes += 1) {
    result = await reader.observeTransaction({ transaction, anchor: "finalized", deadlineAt, resumeFrom: result.progress });
  }
  if (result.kind === "assumption_broken") return Object.freeze({ kind: "halt", halt: Object.freeze({ transaction, reported: result.break }) });
  if (result.kind === "not_yet") return Object.freeze({ kind: "pending" });
  // 求めた取引の、確定の anchor での、正準の形の観測だけ（読み手の答えを信じない）。
  if (result.transaction !== transaction || result.anchor?.kind !== "finalized" || !HASH32.test(result.inclusion.hash) || !HASH32.test(result.anchor.hash)) return Object.freeze({ kind: "pending" });
  // 取り込みの block は確定の anchor 以下（anchor より上の取り込みを「確定した」と言う答えは崩れている）。
  if (typeof result.inclusion.number !== "bigint" || typeof result.anchor.number !== "bigint" || result.inclusion.number > result.anchor.number) return Object.freeze({ kind: "pending" });
  if (result.status !== "success") return Object.freeze({ kind: "absent" });
  const logs = result.logs;
  if (!logs.wellFormed) return Object.freeze({ kind: "conflict" });
  if (logs.cancels.length > 0) return Object.freeze({ kind: "conflict" });
  if (logs.uses.length === 0) return Object.freeze({ kind: "absent" });
  // 集合が予定の行に書ける大きさを超える: 保留を書けないので返さない（食い違いと同じく、予定を作らない）。
  if (logs.uses.length > REFUND_MAX_AUTH_KEYS) return Object.freeze({ kind: "conflict" });
  const uses: RefundChainUse[] = [];
  for (const use of logs.uses) {
    if (use.next.kind !== "transfer" || use.next.transfer.from !== use.authorizer) return Object.freeze({ kind: "conflict" });
    uses.push(Object.freeze({ authKey: authKeyOf({ network, asset, from: use.authorizer, nonce: use.nonce }), from: use.authorizer, nonce: use.nonce, to: use.next.transfer.to, value: use.next.transfer.value.toString(), transferLogIndex: use.next.transfer.logIndex }));
  }
  // 同じ authorization の 2 つの使用（nonce は 1 度しか使えない）: 食い違い。
  if (new Set(uses.map((use) => use.authKey)).size !== uses.length) return Object.freeze({ kind: "conflict" });
  const evidence: RefundInboundEvidence = Object.freeze({
    kind: "refund_inbound",
    network,
    asset,
    transaction,
    inclusion: Object.freeze({ number: result.inclusion.number, hash: result.inclusion.hash }),
    // `finalized` の anchor の答え（上で kind・形・取り込みとの順を確かめた）からだけ作る印。
    anchor: finalizedAnchorOf(result.anchor.number, result.anchor.hash),
    uses: Object.freeze(uses),
  });
  REFUND_INBOUND.add(evidence);
  return Object.freeze({ kind: "observed", evidence });
}

/** 返金の送信の側: 兄弟の上流用の署名が、確定の anchor `F` で「使われず、今後も使えない」と Router が確かめた（`readRefundOutbound` だけが作る）。 */
export interface RefundOutboundClear {
  readonly kind: "refund_outbound_clear";
  /** `outboundClearKeyOf(注文, 署名者, nonce, signingDigest)`。 */
  readonly key: string;
  /** 読んだ文の EIP-712 の digest（記録の文から計算し直し、記録の `signingDigest` と同じことを確かめたもの）。 */
  readonly signingDigest: string;
  readonly anchor: { readonly number: bigint; readonly hash: string };
}

/** 返金の送信の側を読む、署名の前の記録（`handover_authorization` の行。store の `markedRefundOutboundTargetsOf` が返す記録そのもの）。 */
export interface RefundOutboundRecord {
  readonly network: string;
  readonly asset: string;
  readonly statement: Eip3009Statement;
  readonly signingDigest: string;
}

export type RefundOutboundOutcome =
  | { readonly kind: "clear"; readonly evidence: RefundOutboundClear }
  /** 確定した使用がある。 */
  | { readonly kind: "used" }
  /** 期限の前・読めない・見つからない・食い違う・送金の log のある取り消し。 */
  | { readonly kind: "unresolved" }
  | { readonly kind: "halt"; readonly halt: AssumptionHalt };

const REFUND_OUTBOUND = new WeakSet<RefundOutboundClear>();

/**
 * 返金の送信の側の読み取り（設計 §2.6）。照らす値は、署名の前の記録（`record`）の文だけから作る（呼ぶ側の照らす値は受けない）: 記録の全文から
 * EIP-712 の digest を計算し直し、記録の `signingDigest` と同じで、domain が記録の network と資産のものであることを確かめる（違えば投げる）。
 * 確かめ（`RefundOutboundClear`）はその digest を持ち、判定は行の digest と同じ確かめだけを数える（期限などを変えた文の確かめは数えない）。
 * 見届けと同じ決着（`witnessReconciliation`）を、受信の側が決めた確定の block（`pin`）に固定して読む。放すのは、その決着が「`validBefore` を過ぎて
 * `authorizationState` が偽」か「確定した取り消しの log があり、送金の log が無い」時だけ。決着の block が `pin` でなければ「まだ」（放さない）。
 * 封（`sealRefundChainEvidence`）も、受信の側と全ての送信の側の anchor が同じことを確かめる。運用者の申告は使わない。
 */
export async function readRefundOutbound(
  reader: EvidenceReader,
  order: { readonly deploymentId: string; readonly paymentId: string; readonly record: RefundOutboundRecord },
  settings: { readonly confirmations: number; readonly logWindowBlocks: number },
  /** `pin`: 受信の側の読み取り（`readRefundInbound`）の確定の anchor の印（ほかの値は投げる）。 */
  request: { readonly deadlineAt: number; readonly pin: FinalizedAnchor },
): Promise<RefundOutboundOutcome> {
  // 固定の無い読み取り（読み手の今の確定の block での決着）には落とさない: 印が無ければ、読む前に投げる。
  if (request?.pin === undefined || !FINALIZED_ANCHORS.has(request.pin)) throw new RangeError("refund outbound read needs the finalized anchor of its inbound read");
  const record = order.record;
  const { network, asset, signingDigest } = record;
  const domain = record.statement.domain;
  const message = record.statement.message;
  const statement: Eip3009Statement = Object.freeze({
    domain: Object.freeze({ name: domain.name, version: domain.version, chainId: domain.chainId, verifyingContract: domain.verifyingContract }),
    message: Object.freeze({ from: message.from, to: message.to, value: message.value, validAfter: message.validAfter, validBefore: message.validBefore, nonce: message.nonce }),
  });
  if (typeof signingDigest !== "string" || eip3009SigningDigestOf(statement) !== signingDigest) throw new RangeError("refund outbound record does not match its signing digest");
  if (statement.domain.verifyingContract !== asset || `eip155:${statement.domain.chainId}` !== network) throw new RangeError("refund outbound record domain is not its network and asset");
  const m = statement.message;
  const bound = { network, asset, from: m.from, to: m.to, value: m.value, validAfter: m.validAfter, validBefore: m.validBefore, nonce: m.nonce };
  const ref: OrderRef = { deploymentId: order.deploymentId, paymentId: order.paymentId, bound };
  const pin = request.pin;
  const expectation = settlementExpectationOf(ref, settings);
  const seen = await witnessReconciliationAt(reader, expectation, ref, { knownTransactions: [], deadlineAt: request.deadlineAt }, pin);
  if (seen.kind === "halt") return Object.freeze({ kind: "halt", halt: seen.halt });
  if (seen.kind === "finalized") return Object.freeze({ kind: "used" });
  // `not_due`（確定の anchor の時刻が `validBefore` の前 = まだ使える署名）・読めない・格上げ: 放さない。
  if (seen.kind !== "expired") return Object.freeze({ kind: "unresolved" });
  const evidence = seen.evidence;
  if (evidence.finalizedAnchor.number !== pin.number || evidence.finalizedAnchor.hash !== pin.hash) return Object.freeze({ kind: "unresolved" });
  if (!evidence.transferFree) return Object.freeze({ kind: "unresolved" });
  const clear: RefundOutboundClear = Object.freeze({ kind: "refund_outbound_clear", key: outboundClearKeyOf(order.paymentId, m.from, m.nonce, signingDigest), signingDigest, anchor: evidence.finalizedAnchor });
  REFUND_OUTBOUND.add(clear);
  return Object.freeze({ kind: "clear", evidence: clear });
}

/**
 * 封の使い道（1 つの段と 1 つの対象）。予定の読み取りは予定にだけ（要求の取引の鍵）、署名の許しの読み取りはその予定の署名の許しにだけ
 * （予定の id と購入）使える。
 */
export type RefundChainStep = { readonly step: "plan"; readonly inboundKey: string } | { readonly step: "sign"; readonly refundId: string; readonly paymentId: string };

function sameRefundChainStep(a: RefundChainStep, b: RefundChainStep): boolean {
  if (a.step === "plan") return b.step === "plan" && a.inboundKey === b.inboundKey;
  return b.step === "sign" && a.refundId === b.refundId && a.paymentId === b.paymentId;
}

/**
 * 1 回の返金の操作の chain の読み取りの全体（受信の側と送信の側。同じ確定の anchor）。`sealRefundChainEvidence` だけが作る。1 度だけ、封の使い道
 * （`step`）にだけ使える。送信の側の確かめの組は封の外（この module の private な WeakMap）にあり、`refundChainOutboundCleared` で問うだけ
 * （封に口を持たせない: prototype や値を書き換えても答えは変わらない）。
 */
export interface RefundChainEvidence {
  readonly kind: "refund_chain";
  readonly network: string;
  readonly asset: string;
  readonly transaction: string;
  readonly inclusion: { readonly number: bigint; readonly hash: string };
  readonly anchor: { readonly number: bigint; readonly hash: string };
  readonly uses: readonly RefundChainUse[];
  readonly step: RefundChainStep;
}

/** 封の実体（この module の外では作れない。値だけで、振る舞いを持たない。値と prototype は凍らせる）。 */
class SealedRefundChain implements RefundChainEvidence {
  readonly kind = "refund_chain" as const;
  readonly network: string;
  readonly asset: string;
  readonly transaction: string;
  readonly inclusion: { readonly number: bigint; readonly hash: string };
  readonly anchor: { readonly number: bigint; readonly hash: string };
  readonly uses: readonly RefundChainUse[];
  readonly step: RefundChainStep;

  constructor(inbound: RefundInboundEvidence, step: RefundChainStep) {
    this.network = inbound.network;
    this.asset = inbound.asset;
    this.transaction = inbound.transaction;
    this.inclusion = inbound.inclusion;
    this.anchor = inbound.anchor;
    this.uses = inbound.uses;
    this.step = step;
    Object.freeze(this);
  }
}
Object.freeze(SealedRefundChain.prototype);
Object.freeze(SealedRefundChain);

/** 使える封（1 度だけ）。 */
const REFUND_CHAIN = new WeakSet<SealedRefundChain>();
/** 封ごとの、送信の側の確かめの鍵の組（作った時に写した組。外から触れない）。 */
const REFUND_CHAIN_CLEARED = new WeakMap<SealedRefundChain, ReadonlySet<string>>();

/** 封の使い道を写す（呼ぶ側の値を 1 度だけ読み、形を確かめる）。 */
function refundChainStepOf(step: RefundChainStep): RefundChainStep {
  const kind = step.step;
  if (kind === "plan") {
    const inboundKey = (step as { readonly inboundKey: unknown }).inboundKey;
    if (typeof inboundKey !== "string") throw new RangeError("refund chain step is malformed");
    return Object.freeze({ step: "plan", inboundKey });
  }
  if (kind === "sign") {
    const { refundId, paymentId } = step as { readonly refundId: unknown; readonly paymentId: unknown };
    if (typeof refundId !== "string" || typeof paymentId !== "string") throw new RangeError("refund chain step is malformed");
    return Object.freeze({ step: "sign", refundId, paymentId });
  }
  throw new RangeError("refund chain step is malformed");
}

/**
 * 受信の側と送信の側の読み取りを 1 つにする（使い道 `step` に結び付ける）。渡された配列は最初に 1 度だけ写し（各要素を 1 度だけ読む）、以後は
 * 写しだけを確かめて使う（呼ぶ側が後から・読むたびに配列を変えても、封は変わらない）。読み取りはこの呼び出しで使い切る: この module が作って
 * いない・既に封に使った読み取り（同じ読み取りの 2 度目の封、同じ確かめの重複を含む）は投げる。全ての anchor が同じ時だけ封を返す（違えば
 * `undefined`: 「まだ」。読み取りは使い切ったまま）。
 */
export function sealRefundChainEvidence(inbound: RefundInboundEvidence, clears: readonly RefundOutboundClear[], step: RefundChainStep): RefundChainEvidence | undefined {
  if (!Array.isArray(clears)) throw new RangeError("refund chain evidence is not a fresh read");
  const length = clears.length;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > MARKED_REFUND_COMPONENT_MAX_ORDERS) throw new RangeError("refund chain evidence is not a fresh read");
  const list: RefundOutboundClear[] = [];
  for (let index = 0; index < length; index += 1) list.push(clears[index] as RefundOutboundClear);
  const use = refundChainStepOf(step);
  if (!REFUND_INBOUND.has(inbound) || !list.every((clear) => REFUND_OUTBOUND.has(clear)) || new Set(list).size !== list.length) throw new RangeError("refund chain evidence is not a fresh read");
  REFUND_INBOUND.delete(inbound);
  for (const clear of list) REFUND_OUTBOUND.delete(clear);
  // 読み取りの値はこの module が凍らせて作ったもの（書き換えられない）。
  if (!list.every((clear) => clear.anchor.number === inbound.anchor.number && clear.anchor.hash === inbound.anchor.hash)) return undefined;
  const sealed = new SealedRefundChain(inbound, use);
  REFUND_CHAIN.add(sealed);
  REFUND_CHAIN_CLEARED.set(sealed, new Set(list.map((clear) => clear.key)));
  return sealed;
}

/** 書く直前に 1 度だけ、その使い道で受け取る（2 度目・別の使い道・この module が作っていない値は `undefined`。どの試みでも封は使い切る）。 */
export function takeRefundChainEvidence(value: unknown, step: RefundChainStep): RefundChainEvidence | undefined {
  if (!(value instanceof SealedRefundChain) || !REFUND_CHAIN.has(value)) return undefined;
  REFUND_CHAIN.delete(value);
  return sameRefundChainStep(value.step, step) ? value : undefined;
}

/**
 * 封の作った時の組に、その送信の側の確かめ（`outboundClearKeyOf`。Router が確定の anchor で「使われず、今後も使えない」と確かめた、記録の文の署名）が
 * あるか。この module が作った封だけ（ほかは `false`）。
 */
export function refundChainOutboundCleared(chain: RefundChainEvidence, key: string): boolean {
  const cleared = chain instanceof SealedRefundChain ? REFUND_CHAIN_CLEARED.get(chain) : undefined;
  return cleared !== undefined && cleared.has(key);
}

/** 読み手の崩れ方と見た値の組（崩れ方ごとの判別の和）。 */
type ValidatedBreak =
  | { readonly cause: "implementation_mismatch"; readonly observedImplementation: string }
  | { readonly cause: "upgraded_log"; readonly observedImplementation?: string }
  | { readonly cause: "implementation_malformed" };

function validatedBreakOf(reported: ImplementationBreak, expectedImplementation: string): ValidatedBreak | undefined {
  const observed = reported.observedImplementation;
  const observedOk = observed === undefined || (typeof observed === "string" && ADDRESS.test(observed));
  if (!observedOk) return undefined;
  switch (reported.cause as string) {
    case "implementation_mismatch":
      return observed !== undefined && observed !== expectedImplementation ? { cause: "implementation_mismatch", observedImplementation: observed } : undefined;
    case "upgraded_log":
      return observed === undefined ? { cause: "upgraded_log" } : { cause: "upgraded_log", observedImplementation: observed };
    case "implementation_malformed":
      return observed === undefined ? { cause: "implementation_malformed" } : undefined;
    default:
      return undefined;
  }
}

/**
 * `deployment_halted` の行（`@deployment`）。どの形でも停止は止めない（発行しない向きに倒す）:
 * - `as_reported`: 読み手の崩れ方と見た値をそのまま書く。
 * - `reported_inconsistent`: 崩れ方と見た値の組が合わない（例: `implementation_mismatch` なのに見た実装が無い・承認した値と同じ）。行は書ける形
 *   （見た値を持たない `implementation_malformed`）にし、読み手の答えは `reported` に残す（診断へ）。
 * - `unwritable`: 崩れを見た block が正準の形でない。行は書けないが、結果は停止のまま（呼ぶ側は発行せず、診断に残す）。
 * 呼ぶ側の値（`expectedImplementation`・`paymentId`）の誤りは別に扱う（`RangeError`）。
 */
export type HaltRow =
  | { readonly kind: "as_reported"; readonly patch: Record<string, unknown> }
  | { readonly kind: "reported_inconsistent"; readonly patch: Record<string, unknown>; readonly reported: ImplementationBreak }
  | { readonly kind: "unwritable"; readonly reported: ImplementationBreak };

export function haltPayloadOf(halt: AssumptionHalt, context: { readonly expectedImplementation: string; readonly paymentId: string }): HaltRow {
  const { expectedImplementation, paymentId } = context;
  if (typeof expectedImplementation !== "string" || !ADDRESS.test(expectedImplementation)) throw new RangeError("expectedImplementation must be a lowercase address");
  if (typeof paymentId !== "string" || paymentId === "" || paymentId === DEPLOYMENT_ROW_ID) throw new RangeError("paymentId must name an order");
  const reported = halt.reported;
  const block = reported.block;
  if (typeof block?.number !== "bigint" || block.number < 0n || typeof block.hash !== "string" || !HASH32.test(block.hash)) return Object.freeze({ kind: "unwritable", reported });
  const blockRef = { number: block.number.toString(), hash: block.hash };
  const validated = validatedBreakOf(reported, expectedImplementation);
  if (validated !== undefined) {
    const observed = "observedImplementation" in validated ? validated.observedImplementation : undefined;
    // 判別の和は reducer の形（`deploymentHaltOf`）と同じ規則（試験が、全ての形を reducer に通して確かめる）。
    const patch: Record<string, unknown> = { reason: "source_evidence_assumption", cause: validated.cause satisfies DeploymentHaltCause, block: blockRef, expectedImplementation, ...(observed === undefined ? {} : { observedImplementation: observed }), paymentId };
    return Object.freeze({ kind: "as_reported", patch });
  }
  return Object.freeze({ kind: "reported_inconsistent", patch: { reason: "source_evidence_assumption", cause: "implementation_malformed", block: blockRef, expectedImplementation, paymentId }, reported });
}
