/**
 * 受信の成立を確かめる chain の読み取りの口（設計 `docs/mainnet-public-i1-design.md` §2.2・§2.3、タスク P-T3）。
 *
 * - 型だけ（viem の型を core に持ち込まない）。block の番号・時刻・額は bigint、hash・アドレス・nonce は小文字の hex の文字列。
 * - **探す検索と、確かめる読み取りを型で分ける**: 範囲の `eth_getLogs` で見つけたものは `SearchHint`（手がかり）で、観測にはならない。
 *   観測（`TransactionObservation`・`AuthorizationStateObservation`）は、anchor を先に取り、祖先を確かめ、状態と log を確かめた hash に
 *   固定して読んだものからだけ作る。
 * - 結果は 3 種類: 観測した（`observed`）、**まだ**（`not_yet`。その回を捨てる。読み取りの失敗・時間切れ・receipt の `null` を含む）、
 *   **前提が崩れた**（`assumption_broken`。実装の確かめが通らない = 分類 X）。「まだ」と X は混ぜない。
 * - 分類（X・a〜d）と、1 回目と書く直前の観測の比べは core（P-T5a）が行う。この口は分類に要る事実を返す。
 */
import type { DeploymentHaltCause } from "../core/mainnet-records.js";

/** anchor の種類。`latest` は時計との差の許容を掛ける。`finalized` は掛けない（別に読んだ `latest` の新しさで RPC が止まっていないことを確かめる）。 */
export type AnchorKind = "latest" | "finalized";

export interface BlockRef {
  readonly number: bigint;
  /** 小文字の hex（32 バイト）。 */
  readonly hash: string;
}

export interface AnchorBlock extends BlockRef {
  readonly kind: AnchorKind;
  readonly parentHash: string;
  /** block の時刻（秒）。 */
  readonly timestamp: bigint;
}

/**
 * 「まだ」の理由（数を決めた一覧。RPC の URL・応答の中身は持たない）。
 * - `receipt_absent`: receipt が `null`。**「無い」の証拠にしない**（古い履歴を持たない node も同じ形で返す。P-T0 (3)）。
 * - `not_included_by_anchor`: receipt の block が anchor より新しい（anchor を読んだ node より先の node が答えた）。
 * - `ancestry_unreachable`: 祖先を辿れない（block が返らない、辿る上限を越えた）。
 * - `ancestry_mismatch`: 辿った先が receipt の block と違う、各段の番号がちょうど 1 減らない、求めた hash と違う block が返った。
 * - `reads_disagree`: 読み取りが互いに合わない（receipt と block の log、receipt の取引の hash、`finalized` が `latest` より新しい など）。
 * - `head_regressed`: `latest` の番号が、この読み手が前に見た番号より小さい（頭の後戻り）。
 * - `stale_head`: `latest` の時刻と時計の差が許容を越えた。
 * - `anchor_moved`: 操作の最後に番号で読み直した `latest` の block が、操作の anchor と違う（途中で載り直しがあった）。
 */
export type EvidenceNotYetReason =
  | "rpc_timeout"
  | "rpc_error"
  | "transport_failed"
  | "malformed_response"
  | "response_too_large"
  | "budget_exhausted"
  | "stale_head"
  | "head_regressed"
  | "receipt_absent"
  | "not_included_by_anchor"
  | "ancestry_unreachable"
  | "ancestry_mismatch"
  | "anchor_moved"
  | "reads_disagree";

export interface EvidenceNotYet {
  readonly kind: "not_yet";
  readonly reason: EvidenceNotYetReason;
  /**
   * `ancestry_unreachable` で、`finalized` の anchor から辿った途中まで確かめた点（あれば）。次の呼び出しの `resumeFrom` に渡すと、そこから続ける。
   */
  readonly progress?: VerifiedAncestor;
  /**
   * `receipt_absent` の時だけ: receipt を読んだ操作の anchor（操作の最後に番号で読み直して確かめたもの）。使う側は、自分が固定した anchor と
   * 同じ時だけ「その anchor で receipt が無かった」として扱う（読み手が固定を無視していないことの確かめ）。
   */
  readonly anchor?: AnchorBlock;
}

/** 確定の anchor に固定した、ある高さの正規の block（`readCanonicalBlock`）。block が anchor の祖先であることを確かめたもの。 */
export interface CanonicalBlockObservation {
  readonly kind: "observed";
  readonly anchor: AnchorBlock;
  readonly block: BlockRef;
}

/**
 * 読み手が `finalized` の anchor（`anchor`）の祖先と確かめた block。**この読み手（同じプロセスの同じ instance）が返したものだけ**を `resumeFrom` に受ける
 * （呼ぶ側が作った値・保存して読み戻した値は受けない。再起動の後は最初から辿り直す）。
 * 続ける時、今の `finalized` の anchor が `anchor` と同じならそのまま続ける。動いていれば、今の anchor が `anchor` の子孫であることを先に確かめる
 * （同じ高さの違う hash・低い高さへの後戻り・辿れない、のどれでも点を捨て、`progress` の無い「まだ」を返す）。
 */
export interface VerifiedAncestor {
  readonly kind: "verified_ancestor";
  readonly number: bigint;
  readonly hash: string;
  /** この点を確かめた時の `finalized` の anchor。 */
  readonly anchor: BlockRef;
}

/** 実装の確かめが通らない（分類 X）。`deployment_halted` の行（`DeploymentHalt`）を作る材料。 */
export interface ImplementationBreak {
  readonly cause: DeploymentHaltCause;
  /** 崩れを見た block。 */
  readonly block: BlockRef;
  /** 見た実装（アドレスとして読めた時だけ。`upgraded_log` では log の data から）。 */
  readonly observedImplementation?: string;
}

export interface EvidenceAssumptionBroken {
  readonly kind: "assumption_broken";
  readonly break: ImplementationBreak;
}

/** 束縛した authorization のうち、chain で照らす値（資産は読み手が持つ USDC の proxy）。 */
export interface AuthorizationBinding {
  /** 小文字の hex のアドレス。 */
  readonly from: string;
  /** 32 バイトの小文字の hex。 */
  readonly nonce: string;
}

export interface DecodedTransfer {
  readonly logIndex: number;
  readonly from: string;
  readonly to: string;
  readonly value: bigint;
}

/** `AuthorizationUsed` の直後（同じ発行元の次の log）。 */
export type TransferAfterUse =
  | { readonly kind: "transfer"; readonly transfer: DecodedTransfer }
  /** 同じ発行元の次の log が無い。 */
  | { readonly kind: "missing" }
  /** 同じ発行元の次の log が `Transfer` でない。 */
  | { readonly kind: "other_event"; readonly logIndex: number };

export interface AuthorizationUse {
  readonly logIndex: number;
  readonly authorizer: string;
  readonly nonce: string;
  readonly next: TransferAfterUse;
}

export interface AuthorizationCancel {
  readonly logIndex: number;
  readonly authorizer: string;
  readonly nonce: string;
}

/** log の形の崩れ（設計 §2.3「log の読み方（厳密）」。合わない形は「食い違い」= 分類 a）。 */
export type LogDefect =
  | "not_an_array"
  | "field_missing"
  | "removed"
  | "address_malformed"
  | "topic_malformed"
  | "topic_count"
  | "topic_address_padding"
  | "data_malformed"
  | "data_length"
  | "transaction_hash_mismatch"
  | "block_mismatch"
  | "transaction_index_mismatch"
  | "log_index_order";

/** receipt の log を厳密に読んだ結果。`uses`・`cancels` は承認した proxy が出したものだけ（実装のアドレスなど、ほかの発行元の log は数えない）。 */
export type ReceiptLogs =
  | {
      readonly wellFormed: true;
      readonly uses: readonly AuthorizationUse[];
      readonly cancels: readonly AuthorizationCancel[];
      /**
       * receipt の proxy の `Transfer` の log の全て（組にする前。`AuthorizationUsed` の直後のものも、単独のものも）。返金の確かめ（設計 §2.4、
       * 「確定した取り消しの log があり、送金の log が無い」）が、送金の log の無いことをここで確かめる。
       */
      readonly transfers: readonly DecodedTransfer[];
    }
  | { readonly wellFormed: false; readonly defect: LogDefect; readonly logIndex?: number };

export interface Inclusion extends BlockRef {
  readonly transactionIndex: number;
}

/** 祖先の確かめ方。`anchor` は取り込みの block が anchor そのもの。 */
export type AncestryMethod = "anchor" | "parent_hash_walk" | "history_contract";

/**
 * 1 つの候補の取引の観測（設計 §2.3 の 1〜7。最初の hash にも載り直しの hash にも同じ）。
 * ここにある値は全て、anchor の祖先と確かめた block に固定した読み取りから作った。
 */
export interface TransactionObservation {
  readonly kind: "observed";
  readonly anchor: AnchorBlock;
  /** `finalized` の anchor の時、別に読んだ `latest`（時計との差の許容の内）。 */
  readonly freshHead?: AnchorBlock;
  /** 小文字の hex。 */
  readonly transaction: string;
  readonly status: "success" | "reverted";
  readonly inclusion: Inclusion;
  /** `anchor.number − b + 1`（取り込みの block を 1 と数える）。 */
  readonly depth: bigint;
  /** `latest` の anchor で `depth ≥ confirmations`。`finalized` の anchor では深さを掛けない（常に真）。 */
  readonly depthSufficient: boolean;
  readonly ancestry: AncestryMethod;
  /** 取り込みの block の親・取り込みの block・anchor で、実装が承認した値（違えば X として返るので、観測では常に真）。 */
  readonly implementationVerified: true;
  readonly logs: ReceiptLogs;
  /** 束縛を渡した時だけ: anchor の hash に固定した `authorizationState(from, nonce)`。 */
  readonly authorizationUsed?: boolean;
  /** 束縛を渡し、log の形が正しい時だけ: `(from, nonce)` に一致する `AuthorizationUsed` と `AuthorizationCanceled`。 */
  readonly matched?: { readonly uses: readonly AuthorizationUse[]; readonly cancels: readonly AuthorizationCancel[] };
}

/** 候補の取引の無い `authorizationState` の観測（見届けの `unused_after_expiry`、返金の送信の側）。anchor でも実装を確かめる。 */
export interface AuthorizationStateObservation {
  readonly kind: "observed";
  readonly anchor: AnchorBlock;
  readonly freshHead?: AnchorBlock;
  readonly used: boolean;
}

/** anchor での実装の確かめだけ（停止の解除の道具が、確定した anchor で chain の実装が承認した値であることを確かめる。records §4）。 */
export interface ImplementationObservation {
  readonly kind: "observed";
  readonly anchor: AnchorBlock;
  readonly freshHead?: AnchorBlock;
  readonly implementationVerified: true;
}

export type TransactionObservationResult = TransactionObservation | EvidenceNotYet | EvidenceAssumptionBroken;
export type ImplementationResult = ImplementationObservation | EvidenceNotYet | EvidenceAssumptionBroken;
export type AuthorizationStateResult = AuthorizationStateObservation | EvidenceNotYet | EvidenceAssumptionBroken;
export type AnchorResult = { readonly kind: "anchor"; readonly anchor: AnchorBlock; readonly freshHead?: AnchorBlock } | EvidenceNotYet;

/** 範囲の検索で見つけた**手がかり**。観測にはならない（`observeTransaction` で確かめ直す）。 */
export interface SearchHint {
  readonly kind: "hint";
  readonly event: "used" | "canceled";
  readonly transaction: string;
  readonly blockNumber: bigint;
  readonly blockHash: string;
  readonly logIndex: number;
}

/**
 * 不完全な探索の理由（P-T0 (3): log の検索の拒否は全て「不完全な探索」）。
 * - `range_refused`: どれかの範囲が JSON-RPC の error（範囲が広すぎる・結果が多すぎる・打ち切り）
 * - `search_disagreement`: 範囲の外の log、filter に合わない log、`removed`、同じ位置で中身の違う重複
 * - `anchor_moved`: 探索の後、node の正規の列の anchor の番号の block が anchor と違う
 * - `too_many_hints`: 手がかりが上限を越えた
 */
export type SearchIncompleteReason =
  | "anchor_unavailable"
  | "range_refused"
  | "rpc_unavailable"
  | "malformed_response"
  | "budget_exhausted"
  | "search_disagreement"
  | "anchor_moved"
  | "too_many_hints";

/**
 * 探索の幅の選び方。`settlement`（既定）は `logWindowBlocks`、`witness` は `witnessLogWindowBlocks`（広い方。**確定の block に固定した探索でだけ**
 * 受ける: 見届けは、確定の block より「署名の期限までの残り + 見届けの間隔」だけ前の取引を探す）。
 */
export type SearchWindow = "settlement" | "witness";

export type SearchResult =
  | { readonly kind: "search"; readonly complete: true; readonly anchor: AnchorBlock; readonly fromBlock: bigint; readonly toBlock: bigint; readonly hints: readonly SearchHint[] }
  | { readonly kind: "search"; readonly complete: false; readonly reason: SearchIncompleteReason; readonly hints: readonly SearchHint[] };

/** 起動時の検査（設計 §2.2「起動時」と P-T0 (3)(4)）。どれか 1 つでも通らなければ起動しない。 */
export type EvidenceStartupRefusal =
  | "no_answer"
  | "chain_id_mismatch"
  | "clock_skew"
  | "implementation_mismatch"
  | "implementation_malformed"
  | "domain_mismatch"
  /** proxy・実装の bytecode が、承認した hash と合わない・無い・形が違う（束が hash を持つ時だけ確かめる）。 */
  | "code_mismatch"
  | "history_unavailable"
  | "finalized_unavailable";

export type EvidenceStartupResult = { readonly ok: true; readonly head: AnchorBlock } | { readonly ok: false; readonly refusal: EvidenceStartupRefusal };

/**
 * 全ての要求は `deadlineAt`（読み手の単調な時計の値、ms）で縛る。1 つの RPC の期限は `min(rpcTimeoutMs, 残り)`。残りが無ければ要求を出さない。
 * **遅れて届いた結果は捨てる**（設計 §3）: 1 つの RPC の答えが、その RPC の期限の後に届いたら使わない。操作の全体の結果（観測・X・起動の検査・探索）も、
 * 返す直前に `deadlineAt` を過ぎていれば「まだ」（`budget_exhausted`）に替え、読み手の共有の状態（頭の最大の番号）も進めない。
 * 再試行はしない（「まだ」の読み直しは呼ぶ側が `pollMs` ごとに行う）。読み手は例外を投げない（呼ぶ側の引数の誤り = `RangeError` を除く）。
 *
 * **頭の後戻りの決まり（同時の呼び出し）**: 読み手は、使える結果を返した操作が読んだ `latest` の最大の番号を覚える。各操作は**始めた時点の値**を床にし、
 * その操作の中の `latest` が床より小さい時だけ `head_regressed`。後に始めた操作が先に終わって値を上げても、先に始めた操作の床は変わらない
 * （先に始めた操作は、自分の anchor で評価する）。値を上げるのは、期限の内に使える結果を返した操作だけ。
 *
 * **届く過去の範囲（方針）**: 1 回の観測で、近い取り込みは `maxAncestryBlocks` まで `parentHash` を辿り、遠い取り込みは EIP-2935 で
 * `(maxHistoryHops + 1) × 8,191` block まで辿る。それより古い取り込みは、`finalized` の anchor でだけ、`progress` を `resumeFrom` に渡して
 * 呼び出しを重ねて辿る（各回は自分の期限の内）。辿る block の状態（EIP-2935 の読み取り）と receipt を node が持っていること（archive）が要る。
 * 持っていなければ「まだ」のまま。
 *
 * **残る信頼**: RPC が `finalized` と指定した block が本当に確定したこと（L1 からの導出）は、読み手には確かめられない。読み手が確かめるのは、
 * `finalized` の anchor が別に読んだ `latest` の祖先であることまで。block の `hash` 欄を header から計算し直すことはしない。範囲の `eth_getLogs` が
 * 黙って一部を落とすこと（形の正しい不完全な答え）は見抜けない。
 */
/** 読み手が読む chain と資産（凍った値。作った時の構成から取り、以後変わらない）。 */
export interface EvidenceReaderIdentity {
  /** CAIP-2 の network（例 `eip155:8453`）。 */
  readonly network: string;
  /** 承認した USDC の proxy（小文字の hex のアドレス）。 */
  readonly asset: string;
  /**
   * この読み手が「承認した実装」として照らす値（小文字の hex のアドレス）。読み手の実装の確かめ（起動時の検査・`readImplementation`）は、この値と
   * 等しいことだけを確かめる。使う側（組み立て・停止の解除の道具）は、読む前に、自分の検査済みの設定の値と等しいことを確かめる。
   */
  readonly expectedImplementation: string;
}

export interface EvidenceReader {
  /** この読み手が読む network と資産。証拠の core は、注文の照らす値と同じであることを読む前に確かめる。 */
  readonly identity: EvidenceReaderIdentity;
  /** 起動時の検査。 */
  startupCheck(deadlineAt: number): Promise<EvidenceStartupResult>;
  /** anchor だけを読む（settle の直前の時刻の検査など）。 */
  readAnchor(kind: AnchorKind, deadlineAt: number): Promise<AnchorResult>;
  /** 候補の取引の観測（確かめる読み取り）。`binding` があれば状態と一致する log も返す。 */
  observeTransaction(request: {
    readonly transaction: string;
    readonly binding?: AuthorizationBinding;
    readonly anchor: AnchorKind;
    readonly deadlineAt: number;
    /** 前の呼び出しが返した `progress`（`finalized` の anchor でだけ受ける）。 */
    readonly resumeFrom?: VerifiedAncestor;
    /**
     * 固定する確定の block（`finalized` の anchor でだけ受ける）。あれば anchor はその block（hash で読み、今の `latest` の祖先であることを確かめる）。
     * 見届けの 1 回の決着が、全ての読み取りを同じ確定の block に揃えるために使う。
     */
    readonly pin?: BlockRef;
  }): Promise<TransactionObservationResult>;
  /** anchor での実装の確かめだけ（停止の解除の前に、確定した anchor で）。 */
  readImplementation(request: { readonly anchor: AnchorKind; readonly deadlineAt: number }): Promise<ImplementationResult>;
  /**
   * 取引の無い `authorizationState` の観測（anchor の hash に固定）。`pin`（`finalized` の anchor でだけ受ける）があれば、anchor はその確定の block
   * （hash で読み、今の `finalized` の block 以下でその祖先、かつ今の `latest` の祖先であることを確かめる。確定していない block の固定は「まだ」。
   * `observeTransaction`・`searchAuthorizationEvents` の `pin` も同じ決まり）。
   */
  readAuthorizationState(request: { readonly binding: AuthorizationBinding; readonly anchor: AnchorKind; readonly deadlineAt: number; readonly pin?: BlockRef }): Promise<AuthorizationStateResult>;
  /**
   * 載り直しの探索（探す検索。結果は手がかりだけ）。範囲は `[latest − logWindowBlocks, latest]` を `logChunkBlocks` ごとに番号の小さい順。
   * `pin` があり `window` が無い（または `"settlement"`）時の範囲は `[pin − logWindowBlocks, pin]`（取り込みの外れの確かめ・返金の読み取り）。
   * `window: "witness"` は `pin` がある時だけ（範囲は `[pin − witnessLogWindowBlocks, pin]`。`pin` の無い呼び出しは投げる）。
   */
  searchAuthorizationEvents(request: { readonly binding: AuthorizationBinding; readonly deadlineAt: number; readonly pin?: BlockRef; readonly window?: SearchWindow }): Promise<SearchResult>;
  /**
   * 固定した確定の block（`pin`）の下で、高さ `number` の正規の block（番号と hash）を読む。block は `pin` の祖先であることを確かめる（近ければ
   * 親を辿り、遠ければ履歴の contract）。記録した取り込みが正規でなくなったことの、積極的な証拠に使う（設計 §2.4 (A) の外れ）。
   */
  readCanonicalBlock(request: { readonly number: bigint; readonly pin: BlockRef; readonly deadlineAt: number }): Promise<CanonicalBlockObservation | EvidenceNotYet>;
}
