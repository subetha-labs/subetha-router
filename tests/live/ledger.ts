/**
 * 数の記録（多くても 1 回。タスク P-T14b の b4。`docs/mainnet-public-i1-tasks.md` の「P-T14b の設計と小分け」v2 の b4 と、
 * 「b4 のレビューを受けて足した決まり」）。
 *
 * P-T14c の実行の上限（購入の試み・買い手の署名・Router の署名・送信・gas の支出、成功の件数）を、立て直しをまたいで残す 1 つのファイル。
 *
 * - **追記だけ**。1 行 1 件の JSON。行を書くたびに fsync し、fsync が戻ってから次へ進む。
 * - **1 つのプロセスだけが持つ。排他はファイルそのもの（inode）に対して取る**: 記録のファイルを symlink を辿らずに開き（`O_NOFOLLOW`）、
 *   その descriptor に OS の非ブロッキングの排他 lock（`flock`）を掛ける。lock は inode に掛かるので、別の道の名前（hard link）から開いても
 *   2 つ目は取れない。symlink の別名、hard link の別名がある記録（`nlink` が 1 でない）、開いた後に道の名前が別のファイルを指すようになった記録は
 *   拒む（`ledger_alias`・`ledger_replaced`）。**読み直しと追記は同じ descriptor**。無い記録は、開く側は決して作らない。
 * - **行の鎖**: 各行は、通し番号 `seq`・前の行の hash `prev`・自分の hash `hash`（`sha256(prev + "\n" + 欄を名前の順に並べた JSON)`）を持つ。
 *   開く時に全ての行を読み直し、途中の書き換え・欠け・並べ替え・切れた最後の行を見つけて拒む。
 * - **それぞれの行いの前に予約、後に結果**: 予約の行（種類と試みの id）を書いて fsync してから行う。行いの後に結果の行を書く。
 * - **許しを出した記録（`grant`）**: 子の中で起きる行い（Router の署名・送信）の許しを、親が子に渡す**前**に書く。予約があって `grant` が無いなら、
 *   許しは誰にも渡っていない。
 * - **未決**: 結果の無い予約（前の起動のもの = 予約の後・結果の前に落ちた）と、結果が `unknown` の予約は、数に入れたまま「未決」として残り、
 *   照らし合わせの行（`reconcile`）が書かれるまで、新しい予約を全て拒む。
 * - 数え方: 種類ごとに別々。予約は、`not_performed`（行われなかったと確かめた）で決着したものを除いて数える。成功の件数は、購入の `succeeded` だけ。
 *   gas は wei で、決着したものは実際の額、出ている予約（未決を含む）は予約した額を足す。
 * - **どれかの上限に達したら、新しい購入の試みを始めない**（試み・成功・買い手の署名・Router の署名・送信・gas のどれでも）。予約済みの試みの
 *   残りの行いは、その種類の上限の内で予約できる。
 * - **gas の実費が予約を越えたら、実費を記録して止める**。止めるのは、実費の行（`result`・`reconcile`）そのもの: 別の `stop` の行を書かない
 *   ので、「実費は残ったが止まっていない」という落ち方が無い。止まった後も、予約済みの行いの決着（結果・照らし合わせ）は書ける
 *   （分かっている購入の結果を失わない）。新しい予約・許し・起動は拒む。再開は、その実費の行の hash を名指す。
 * - **止めた状態は残る**: `stop` の行の後は全てを拒む。再開は、新しい承認の記録（新しい id と、止めた行の hash）で開いた時だけ。
 *
 * **前提と限界**: 置き場所は、運用者が信頼できる手元の disk。そこを書き換えられる相手からは守らない（鎖は鍵つきではない）。
 * **前の正しい状態への巻き戻し（古い正しい写しに戻すこと）は見つけられない**（最新の状態を指す、独立の残る参照を持たない）。
 * ファイルごと消して初期化し直すことも、この記録だけでは見つけられない（持ち主が開いている間の差し替えは、次の行を書く前に見つける）。
 * 送信については、chain の上の署名者の nonce と残高の照らし合わせ（b5）が独立の手がかりになる。
 */
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, openSync, readSync, writeSync } from "node:fs";
import path from "node:path";

import fsExt from "fs-ext";

export const LEDGER_KINDS = ["purchase", "buyer_sign", "router_sign", "send", "gas"] as const;
export type LedgerKind = (typeof LEDGER_KINDS)[number];
/** 行いの結果。`not_performed` = 行われなかったと確かめた（数から外す）。`unknown` = 分からない（未決のまま）。 */
export type LedgerOutcome = "succeeded" | "failed" | "not_performed" | "unknown";
export type LedgerLimitName = "attempts" | "successes" | "buyer_signatures" | "router_signatures" | "sends" | "gas";

export interface LedgerLimits {
  readonly maxSuccesses: number;
  readonly maxAttempts: number;
  readonly maxBuyerSignatures: number;
  readonly maxRouterSignatures: number;
  readonly maxSends: number;
  readonly maxGasSpendWei: string;
}

export type LedgerRefusalCode =
  | "ledger_missing"
  | "ledger_exists"
  | "ledger_locked"
  | "ledger_alias"
  | "ledger_replaced"
  | "ledger_corrupt"
  | "ledger_chain_broken"
  | "ledger_scope_mismatch"
  | "ledger_limits_mismatch"
  | "ledger_approval_mismatch"
  | "ledger_stopped"
  | "ledger_closed"
  | "ledger_read_only"
  | "ledger_retired"
  | "ledger_io"
  | "limit_reached"
  | "unresolved_reservation"
  | "duplicate_attempt"
  | "unknown_attempt"
  | "already_resolved"
  | "already_granted"
  | "needs_reconcile"
  | "not_unresolved"
  | "invalid_argument";

/** 数の記録の拒否（符号だけ。パス・額・id は文に出さない）。 */
export class LedgerRefusal extends Error {
  override readonly name = "LedgerRefusal";
  constructor(
    readonly code: LedgerRefusalCode,
    /** `limit_reached` の時だけ: 達した上限。 */
    readonly limit?: LedgerLimitName,
  ) {
    super(`count ledger refused: ${code}${limit === undefined ? "" : ` (${limit})`}`);
  }
}

/** ファイルの操作（試験は、書く順を記録する代わりや、途中で落ちる代わりを差し込む）。 */
export interface LedgerIo {
  /** 行を全て書く。 */
  append(fd: number, text: string): void;
  fsync(fd: number): void;
}

const nodeIo: LedgerIo = {
  append(fd, text) {
    const bytes = Buffer.from(text, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      const written = writeSync(fd, bytes, offset, bytes.length - offset);
      if (written <= 0) throw new Error("no progress");
      offset += written;
    }
  },
  fsync: (fd) => fsyncSync(fd),
};

export interface LedgerOptions {
  readonly io?: LedgerIo;
  readonly now?: () => number;
  /**
   * b5（レビュー 2 回目の必須 3）: **再開してよい止めた理由か**を、開く側が決める（`openCountLedger` だけ。渡さなければ、どの理由でも再開できる）。
   * `false` を返した理由で止めた記録は、止めた行を名指す新しい承認でも開かない（`ledger_retired`。再開の行も起動の行も書かない）。
   * 理由は、止める行の理由。gas の実費が予約を越えて止まった記録は `gas_actual_over_reserved`。
   */
  readonly resumable?: (reason: string) => boolean;
}

/** gas の実費が予約を越えた結果の行が止めた時の、止めた理由（止める行は別に無い: その結果の行そのもの）。 */
export const GAS_OVER_RESERVED_STOP = "gas_actual_over_reserved";

export interface LedgerIdentity {
  /** 承認した範囲のファイルの sha256（小文字の hex）。 */
  readonly scopeSha256: string;
  /** 承認の記録の id。 */
  readonly approvalId: string;
  readonly limits: LedgerLimits;
  /** 止めた後の再開だけ: 承認の記録が名指す、止めた行の hash。 */
  readonly resumesStop?: string | null;
}

export interface LedgerCounts {
  readonly purchaseAttempts: number;
  readonly successes: number;
  readonly buyerSignatures: number;
  readonly routerSignatures: number;
  readonly sends: number;
  /** gas の支出（wei）。決着した実際の額と、出ている予約の額の和。 */
  readonly gasWei: bigint;
  /** 未決の予約の数。 */
  readonly unresolved: number;
}

/** 1 つの予約の今の様子。`open` = この起動の、結果の無い予約。`unresolved` = 未決。`resolved` = 決着した。 */
export interface LedgerReservationView {
  readonly state: "open" | "unresolved" | "resolved";
  /** 許しを出した記録があるか。 */
  readonly granted: boolean;
  /** 許しが束ねた値（sha256。許しを出した予約だけ）。 */
  readonly bound?: string;
  /** 許しが束ねた値そのもの（文字列。あれば）。 */
  readonly terms?: string;
  /** gas だけ: 予約した額。 */
  readonly wei?: bigint;
}

/** 読むだけの写し（子が、親の出した許しを確かめるのに使う）。 */
export interface LedgerView {
  /** 最後の起動の行の pid（lock の持ち主が書いた値）と、その起動の id。 */
  readonly holderPid: number;
  readonly session: string;
  /** 最後の起動の行の、起動の印の sha256。 */
  readonly nonceHash: string;
  /** その起動の、結果の無い予約。 */
  readonly open: readonly { readonly kind: LedgerKind; readonly attempt: string; readonly granted: boolean; readonly bound?: string; readonly terms?: string; readonly wei?: bigint }[];
}

export interface CountLedger {
  /** この起動の id。 */
  readonly session: string;
  /**
   * この起動の印（**秘密**の乱数。64 桁の hex）。記録には sha256 だけが残る。入口は、これを自分の子にだけ、起動の env で渡す。
   * 子の許しは、子の持つ印の sha256 が、記録の最後の起動の行のものと同じ時だけ通る（pid だけに頼らない）。出力・記録に出さない。
   */
  readonly sessionNonce: string;
  counts(): LedgerCounts;
  /** 未決の予約（前の起動の結果の無い予約と、結果が `unknown` の予約）。 */
  unresolved(): readonly { readonly kind: LedgerKind; readonly attempt: string }[];
  /** 達している上限（試み・成功・買い手の署名・Router の署名・送信・gas の順に見て、最初の 1 つ）。無ければ `undefined`。 */
  limitReached(): LedgerLimitName | undefined;
  /** 新しい購入の試みがもう 1 件もできないか（どれかの上限に達した）。 */
  exhausted(): boolean;
  /** 1 つの予約の今の様子（無ければ `undefined`）。 */
  reservation(kind: LedgerKind, attempt: string): LedgerReservationView | undefined;
  /** 行いの**前**に呼ぶ。予約の行を書いて fsync が戻ってから戻る。上限・未決・重複は、何も書かずに拒む。gas は `wei`（予約する額）が要る。 */
  reserve(kind: LedgerKind, attempt: string, wei?: bigint): void;
  /**
   * 子の中で起きる行いの**許し**を出す（この起動の、結果の無い予約に 1 回だけ）。`bound` は、許しが束ねる値の sha256（`permit.ts`）。
   * 行を書いて fsync が戻ってから戻る。子は、この行を読んで確かめる（許しの道は、この記録そのもの）。
   */
  grant(kind: LedgerKind, attempt: string, bound: string, terms?: string): void;
  /** 行いの**後**に呼ぶ（この起動で予約したものだけ）。gas の `succeeded`・`failed` は実際の額 `wei` が要る（予約を越えていたら、記録して止める）。 */
  result(kind: LedgerKind, attempt: string, outcome: LedgerOutcome, wei?: bigint): void;
  /** 未決の予約の照らし合わせの結果を書く（`unknown` は書けない）。 */
  reconcile(kind: LedgerKind, attempt: string, outcome: Exclude<LedgerOutcome, "unknown">, wei?: bigint): void;
  /** 止める（残る）。この後は全てを拒む。戻り値は止めた行の hash（再開の承認の記録に書く値）。 */
  stop(reason: string): string;
  /** lock を放す（行は書かない）。 */
  close(): void;
}

const GENESIS = "0".repeat(64);
/** 許しの行が持てる、束ねた値の文字列の長さの上限。 */
const MAX_TERMS_LENGTH = 4096;

/** 起動の印（秘密の乱数）の sha256。記録の起動の行には、これだけが残る。 */
export function sessionNonceHashOf(nonce: string): string {
  return createHash("sha256").update(nonce, "utf8").digest("hex");
}
const SHA256 = /^[0-9a-f]{64}$/;
const ATTEMPT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const APPROVAL_ID = /^[A-Za-z0-9._-]{1,64}$/;
const REASON = /^[a-z][a-z0-9_]{0,63}$/;
const WEI = /^(?:0|[1-9][0-9]{0,77})$/;
const LIMIT_KEYS = ["maxSuccesses", "maxAttempts", "maxBuyerSignatures", "maxRouterSignatures", "maxSends", "maxGasSpendWei"] as const;

/** 欄を名前の順に並べた JSON（鎖の hash と、行の綴りの両方に使う）。 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function hashOf(prev: string, body: Record<string, unknown>): string {
  return createHash("sha256").update(`${prev}\n${canonical(body)}`, "utf8").digest("hex");
}

function limitsOf(value: unknown): LedgerLimits | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== LIMIT_KEYS.length || keys.some((key) => !(LIMIT_KEYS as readonly string[]).includes(key))) return undefined;
  for (const key of LIMIT_KEYS.slice(0, 5)) {
    const n = record[key];
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) return undefined;
  }
  const gas = record["maxGasSpendWei"];
  if (typeof gas !== "string" || !WEI.test(gas)) return undefined;
  return { maxSuccesses: record["maxSuccesses"] as number, maxAttempts: record["maxAttempts"] as number, maxBuyerSignatures: record["maxBuyerSignatures"] as number, maxRouterSignatures: record["maxRouterSignatures"] as number, maxSends: record["maxSends"] as number, maxGasSpendWei: gas };
}

function sameLimits(a: LedgerLimits, b: LedgerLimits): boolean {
  return LIMIT_KEYS.every((key) => a[key] === b[key]);
}

function identityOf(identity: LedgerIdentity): LedgerIdentity {
  const limits = limitsOf(identity.limits);
  if (typeof identity.scopeSha256 !== "string" || !SHA256.test(identity.scopeSha256) || typeof identity.approvalId !== "string" || !APPROVAL_ID.test(identity.approvalId) || limits === undefined) throw new LedgerRefusal("invalid_argument");
  const resumesStop = identity.resumesStop ?? null;
  if (resumesStop !== null && !SHA256.test(resumesStop)) throw new LedgerRefusal("invalid_argument");
  return { scopeSha256: identity.scopeSha256, approvalId: identity.approvalId, limits, resumesStop };
}

const codeOfError = (error: unknown): unknown => (error as { code?: unknown }).code;
const wouldBlock = (error: unknown): boolean => ["EAGAIN", "EWOULDBLOCK", "EACCES"].includes(String(codeOfError(error)));

/** descriptor の指すファイルが、普通のファイルで、名前が 1 つだけで、道の名前が今も同じファイル（symlink でない）を指しているか。 */
function sameSingleFile(fd: number, file: string): "ok" | "alias" | "replaced" {
  const own = fstatSync(fd);
  if (!own.isFile()) return "alias";
  if (own.nlink === 0) return "replaced";
  if (own.nlink !== 1) return "alias";
  let named: ReturnType<typeof lstatSync>;
  try {
    named = lstatSync(file);
  } catch {
    return "replaced";
  }
  if (named.isSymbolicLink()) return "alias";
  return named.ino === own.ino && named.dev === own.dev ? "ok" : "replaced";
}

/** descriptor から、ファイルの全体を読む（道の名前を開き直さない）。 */
function readAll(fd: number): string {
  const size = fstatSync(fd).size;
  const bytes = Buffer.alloc(size);
  let offset = 0;
  while (offset < size) {
    const read = readSync(fd, bytes, offset, size - offset, offset);
    if (read <= 0) break;
    offset += read;
  }
  return bytes.subarray(0, offset).toString("utf8");
}

/**
 * ほかのプロセスが、この記録を今持っているか（記録のファイルそのものの lock を見る。取れたらすぐ放す）。
 * symlink・普通のファイルでないもの・別名のある記録・無い記録は false（作らない）。
 */
export function ledgerHeldByAnotherProcess(file: string): boolean {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return false;
  }
  try {
    if (sameSingleFile(fd, file) !== "ok") return false;
    // 共有の lock を試す: 排他の持ち主がいれば取れない。持ち主がいなければ取れて、すぐ放す。
    fsExt.flockSync(fd, "shnb");
    return false;
  } catch (error) {
    return wouldBlock(error);
  } finally {
    closeSync(fd);
  }
}

/**
 * 記録の最後の起動の行（`open`）が持つ pid（行は lock の持ち主だけが書く）。symlink・別名・読めない記録・起動の行の無い記録は `undefined`。
 * 「今その pid が持っている」ことは、`ledgerHeldByAnotherProcess` と一緒に見る（終わった持ち主の行も残る）。
 */
export function ledgerHolderPidOf(file: string): number | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    if (sameSingleFile(fd, file) !== "ok") return undefined;
    const lines = readAll(fd).split("\n").filter((line) => line !== "");
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const row = JSON.parse(lines[index]!) as { type?: unknown; pid?: unknown };
      if (row.type === "open") return typeof row.pid === "number" && Number.isSafeInteger(row.pid) && row.pid > 0 ? row.pid : undefined;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** 親のプロセスが、この記録を今持っているか: lock が持たれていて、最後の起動の行の pid が、このプロセスの親の pid。 */
export function ledgerHeldByParent(file: string): boolean {
  return ledgerHeldByAnotherProcess(file) && ledgerHolderPidOf(file) === process.ppid;
}

/**
 * 読むだけの写し（lock を取らない・何も書かない・作らない）。全ての行を、開く時と同じ検査（鎖・通し番号・行の中身）で読み直す。
 * symlink・別名・壊れた記録・止めてある記録・起動の行の無い記録は `undefined`（子は、許しが無いものとして拒む）。
 * 持ち主が行を書いている途中に読むと、切れた最後の行で `undefined` になり得る（拒む側に倒れる）。
 */
export function readLedgerView(file: string): LedgerView | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return undefined;
  }
  try {
    if (sameSingleFile(fd, file) !== "ok") return undefined;
    const state = replay(readAll(fd));
    const last = state.lastOpen;
    if (last === undefined || state.stopHash !== undefined) return undefined;
    const open = [...state.reservations.values()]
      .filter((r) => r.outcome === undefined && r.session === last.session)
      .map((r) => ({ kind: r.kind, attempt: r.attempt, granted: r.granted, ...(r.bound === undefined ? {} : { bound: r.bound }), ...(r.terms === undefined ? {} : { terms: r.terms }), ...(r.wei === undefined ? {} : { wei: r.wei }) }));
    return { holderPid: last.pid, session: last.session, nonceHash: last.nonceHash, open };
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

function syncDirectoryOf(file: string): void {
  const fd = openSync(path.dirname(path.resolve(file)), "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * 記録を初期化する（**明示の操作**。開く側は、無い記録を作らない）。既にあれば（symlink を含む）、何も書かずに拒む（`ledger_exists`）。
 * 最初の行（`init`）に、範囲の sha256・承認の id・上限を書く。
 */
export function initCountLedger(file: string, identity: LedgerIdentity, options: LedgerOptions = {}): void {
  const checked = identityOf(identity);
  const io = options.io ?? nodeIo;
  let fd: number;
  try {
    // 上書きしない・symlink を辿らない（`O_EXCL` は、道の名前が symlink でも拒む）。
    fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    throw new LedgerRefusal(codeOfError(error) === "EEXIST" || codeOfError(error) === "ELOOP" ? "ledger_exists" : "ledger_io");
  }
  try {
    fsExt.flockSync(fd, "exnb");
    const body = { seq: 0, prev: GENESIS, type: "init", v: 1, scopeSha256: checked.scopeSha256, approvalId: checked.approvalId, limits: { ...checked.limits }, at: new Date((options.now ?? Date.now)()).toISOString() };
    io.append(fd, `${canonical({ ...body, hash: hashOf(GENESIS, body) })}\n`);
    io.fsync(fd);
    syncDirectoryOf(file);
  } catch (error) {
    if (error instanceof LedgerRefusal) throw error;
    throw new LedgerRefusal(wouldBlock(error) ? "ledger_locked" : "ledger_io");
  } finally {
    closeSync(fd);
  }
}

interface Reservation {
  readonly kind: LedgerKind;
  readonly attempt: string;
  readonly session: string;
  /** gas だけ: 予約した額。 */
  readonly wei: bigint | undefined;
  /** 結果の無い予約は `undefined`。 */
  outcome: LedgerOutcome | undefined;
  /** gas だけ: 決着した実際の額。 */
  finalWei: bigint | undefined;
  /** 許しを出した記録があるか。 */
  granted: boolean;
  /** 許しが束ねた値。 */
  bound: string | undefined;
  /** 許しが束ねた値そのもの（文字列。あれば）。 */
  terms: string | undefined;
}

interface State {
  /** 最後の起動の行。 */
  lastOpen: { session: string; pid: number; nonceHash: string } | undefined;
  seq: number;
  head: string;
  scopeSha256: string;
  limits: LedgerLimits;
  approvalId: string;
  approvalIds: Set<string>;
  stopHash: string | undefined;
  /** 効いている止めた理由（止まっていなければ `undefined`）。 */
  stopReason: string | undefined;
  reservations: Map<string, Reservation>;
}

const keyOf = (kind: LedgerKind, attempt: string): string => `${kind}|${attempt}`;
const isKind = (value: unknown): value is LedgerKind => typeof value === "string" && (LEDGER_KINDS as readonly string[]).includes(value);
const isOutcome = (value: unknown): value is LedgerOutcome => value === "succeeded" || value === "failed" || value === "not_performed" || value === "unknown";

/** gas の結果の額の決まり: `succeeded`・`failed` は額が要る。ほかの種類と、`not_performed`・`unknown` は額を持たない。 */
function weiRuleOk(kind: LedgerKind, outcome: LedgerOutcome, wei: bigint | undefined): boolean {
  const needs = kind === "gas" && (outcome === "succeeded" || outcome === "failed");
  return needs ? wei !== undefined && wei >= 0n : wei === undefined;
}

const corrupt = (): LedgerRefusal => new LedgerRefusal("ledger_corrupt");

/** 1 行を状態に当てる（読み直しと、書いた直後の両方が同じ関数を通る）。行の中身の決まりの違反は `ledger_corrupt`。 */
function applyRow(state: State, row: Record<string, unknown>, hash: string): void {
  const str = (name: string, pattern?: RegExp): string => {
    const value = row[name];
    if (typeof value !== "string" || (pattern !== undefined && !pattern.test(value))) throw corrupt();
    return value;
  };
  const weiField = (): bigint | undefined => {
    if (!Object.hasOwn(row, "wei")) return undefined;
    return BigInt(str("wei", WEI));
  };
  const keys = (...names: string[]): void => {
    const allowed = ["seq", "prev", "hash", "type", "at", ...names];
    if (Object.keys(row).some((key) => !allowed.includes(key))) throw corrupt();
  };
  str("at");
  // 止めた後に続いてよい行は、再開と、予約済みの行いの決着（結果・照らし合わせ）だけ。新しい予約・許し・起動・止める行は続かない。
  if (state.stopHash !== undefined && row["type"] !== "resume" && row["type"] !== "result" && row["type"] !== "reconcile") throw corrupt();
  switch (row["type"]) {
    case "open": {
      keys("session", "approvalId", "pid", "nonceHash");
      const opened = str("session", /^[0-9a-f]{16}$/);
      const pid = row["pid"];
      if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) throw corrupt();
      if (str("approvalId", APPROVAL_ID) !== state.approvalId) throw corrupt();
      // 起動の印の sha256（印そのものは、記録に書かない。入口が、自分の子にだけ、起動の env で渡す）。
      state.lastOpen = { session: opened, pid, nonceHash: str("nonceHash", SHA256) };
      break;
    }
    case "reserve": {
      keys("kind", "attempt", "session", "wei");
      const kind = row["kind"];
      if (!isKind(kind)) throw corrupt();
      const attempt = str("attempt", ATTEMPT);
      const wei = weiField();
      if ((kind === "gas") !== (wei !== undefined) || state.reservations.has(keyOf(kind, attempt))) throw corrupt();
      state.reservations.set(keyOf(kind, attempt), { kind, attempt, session: str("session", /^[0-9a-f]{16}$/), wei, outcome: undefined, finalWei: undefined, granted: false, bound: undefined, terms: undefined });
      break;
    }
    case "grant": {
      keys("kind", "attempt", "bound", "terms");
      const kind = row["kind"];
      if (!isKind(kind)) throw corrupt();
      const found = state.reservations.get(keyOf(kind, str("attempt", ATTEMPT)));
      const bound = str("bound", SHA256);
      // 許しは、結果の無い予約に 1 回だけ。
      if (found === undefined || found.outcome !== undefined || found.granted) throw corrupt();
      found.granted = true;
      found.bound = bound;
      if (Object.hasOwn(row, "terms")) {
        const terms = str("terms");
        if (terms.length > MAX_TERMS_LENGTH) throw corrupt();
        found.terms = terms;
      }
      break;
    }
    case "result":
    case "reconcile": {
      keys("kind", "attempt", "outcome", "wei");
      const kind = row["kind"];
      const outcome = row["outcome"];
      if (!isKind(kind) || !isOutcome(outcome)) throw corrupt();
      const wei = weiField();
      const found = state.reservations.get(keyOf(kind, str("attempt", ATTEMPT)));
      if (found === undefined || !weiRuleOk(kind, outcome, wei)) throw corrupt();
      // 結果は、結果の無い予約に 1 回だけ。照らし合わせは、結果の無い予約か `unknown` の予約に、`unknown` でない値で 1 回だけ。
      if (row["type"] === "result" ? found.outcome !== undefined : outcome === "unknown" || (found.outcome !== undefined && found.outcome !== "unknown")) throw corrupt();
      found.outcome = outcome;
      found.finalWei = wei;
      // gas の実費が予約を越えた行は、**その行そのものが止める行**（別の行に頼らない: 実費の記録と止めることの間で落ちる所が無い。
      // 読み直しも、この同じ所で止まった状態を求める）。再開が名指すのは、この行の hash。
      if (kind === "gas" && wei !== undefined && wei > found.wei! && state.stopHash === undefined) {
        state.stopHash = hash;
        state.stopReason = GAS_OVER_RESERVED_STOP;
      }
      break;
    }
    case "stop": {
      keys("reason");
      state.stopReason = str("reason", REASON);
      state.stopHash = hash;
      break;
    }
    case "resume": {
      keys("approvalId", "stopHash");
      const approvalId = str("approvalId", APPROVAL_ID);
      if (state.stopHash === undefined || str("stopHash", SHA256) !== state.stopHash || state.approvalIds.has(approvalId)) throw corrupt();
      state.stopHash = undefined;
      state.stopReason = undefined;
      state.approvalId = approvalId;
      state.approvalIds.add(approvalId);
      break;
    }
    default:
      throw corrupt();
  }
}

/** ファイルの全ての行を読み直す（鎖・通し番号・行の綴り・行の中身）。 */
function replay(text: string): State {
  // 最後の行は改行で終わる。切れた最後の行（書いている途中で落ちた）は壊れた記録として拒む。
  if (text === "" || !text.endsWith("\n")) throw corrupt();
  const lines = text.slice(0, -1).split("\n");
  let state: State | undefined;
  let prev = GENESIS;
  for (const [index, line] of lines.entries()) {
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      throw corrupt();
    }
    if (typeof row !== "object" || row === null || Array.isArray(row)) throw corrupt();
    const record = row as Record<string, unknown>;
    // 行の綴りは、欄を名前の順に並べた JSON ちょうど（空白・欄の順・重ねた欄の違いを受けない）。
    if (canonical(record) !== line) throw corrupt();
    const { hash, ...body } = record;
    if (typeof hash !== "string" || !SHA256.test(hash) || typeof record["type"] !== "string") throw corrupt();
    if (record["seq"] !== index || record["prev"] !== prev || hashOf(prev, body) !== hash) throw new LedgerRefusal("ledger_chain_broken");
    if (index === 0) {
      const limits = limitsOf(record["limits"]);
      const allowed = ["seq", "prev", "hash", "type", "at", "v", "scopeSha256", "approvalId", "limits"];
      if (record["type"] !== "init" || record["v"] !== 1 || typeof record["at"] !== "string" || typeof record["scopeSha256"] !== "string" || !SHA256.test(record["scopeSha256"]) || typeof record["approvalId"] !== "string" || !APPROVAL_ID.test(record["approvalId"]) || limits === undefined || Object.keys(record).some((key) => !allowed.includes(key))) throw corrupt();
      state = { lastOpen: undefined, seq: 0, head: hash, scopeSha256: record["scopeSha256"], limits, approvalId: record["approvalId"], approvalIds: new Set([record["approvalId"]]), stopHash: undefined, stopReason: undefined, reservations: new Map() };
    } else {
      applyRow(state!, record, hash);
      state!.seq = index;
      state!.head = hash;
    }
    prev = hash;
  }
  return state!;
}

/**
 * 状態を読む口（書く口 `openCountLedger` と、読むだけの口 `inspectCountLedger` が、同じ数え方を使う）。`session` = 見ている起動の id
 * （読むだけの口は、どの起動でもない: 空の文字列。結果の無い予約は、全て未決に見える）。
 */
function readersOf(state: State, session: string) {
  const all = (): Reservation[] => [...state.reservations.values()];
  const counted = (kind: LedgerKind): number => all().filter((r) => r.kind === kind && r.outcome !== "not_performed").length;
  const successes = (): number => all().filter((r) => r.kind === "purchase" && r.outcome === "succeeded").length;
  const openPurchases = (): number => all().filter((r) => r.kind === "purchase" && (r.outcome === undefined || r.outcome === "unknown")).length;
  const gasWei = (): bigint =>
    all()
      .filter((r) => r.kind === "gas")
      .reduce((sum, r) => sum + (r.outcome === "not_performed" ? 0n : r.outcome === "succeeded" || r.outcome === "failed" ? r.finalWei! : r.wei!), 0n);
  const isUnresolved = (r: Reservation): boolean => r.outcome === "unknown" || (r.outcome === undefined && r.session !== session);
  const maxGas = BigInt(state.limits.maxGasSpendWei);
  /** 達している上限（新しい購入の試みを始めてよいかの判定）。 */
  const limitReached = (): LedgerLimitName | undefined => {
    if (counted("purchase") >= state.limits.maxAttempts) return "attempts";
    // 出ている購入が全て成功しても、成功の上限を越えないこと。
    if (successes() + openPurchases() >= state.limits.maxSuccesses) return "successes";
    if (counted("buyer_sign") >= state.limits.maxBuyerSignatures) return "buyer_signatures";
    if (counted("router_sign") >= state.limits.maxRouterSignatures) return "router_signatures";
    if (counted("send") >= state.limits.maxSends) return "sends";
    if (gasWei() >= maxGas) return "gas";
    return undefined;
  };
  const counts = (): LedgerCounts => ({ purchaseAttempts: counted("purchase"), successes: successes(), buyerSignatures: counted("buyer_sign"), routerSignatures: counted("router_sign"), sends: counted("send"), gasWei: gasWei(), unresolved: all().filter(isUnresolved).length });
  const unresolved = (): { kind: LedgerKind; attempt: string }[] => all().filter(isUnresolved).map((r) => ({ kind: r.kind, attempt: r.attempt }));
  const reservation = (kind: LedgerKind, attempt: string): LedgerReservationView | undefined => {
    const found = state.reservations.get(keyOf(kind, attempt));
    if (found === undefined) return undefined;
    const view = isUnresolved(found) ? "unresolved" : found.outcome === undefined ? "open" : "resolved";
    return { state: view, granted: found.granted, ...(found.bound === undefined ? {} : { bound: found.bound }), ...(found.terms === undefined ? {} : { terms: found.terms }), ...(found.wei === undefined ? {} : { wei: found.wei }) };
  };
  return { all, counted, gasWei, isUnresolved, maxGas, limitReached, counts, unresolved, reservation };
}

/**
 * **読むだけの口**（b5。レビュー 2 回目の必須 1: 確かめるだけの起動が使う）。記録を読むだけで開き（`O_RDONLY`）、**何も書かない**: 起動の行
 * （`open`）も、再開の行（`resume`）も足さない。ファイルは 1 byte も変わらない。開く時の検査は、書く口と同じ（symlink・別名・鎖・行の中身・
 * 範囲・上限）。共有の lock を取る: 書く口（入口）が開いている間は拒み（`ledger_locked`）、この口が開いている間は、書く口が拒む。
 * - 承認: 記録の今の承認の id か、**止めてある記録**の止めた行の hash を名指す、まだ使っていない承認の id（再開の承認。再開はしない）。
 * - 止めてある記録・未決のある記録も読める。結果の無い予約は、全て未決に見える（この口は、どの起動でもない）。
 * - 書く口（予約・許し・結果・照らし合わせ・止める）は、全て `ledger_read_only` で拒む。
 */
export function inspectCountLedger(file: string, identity: LedgerIdentity): CountLedger {
  const checked = identityOf(identity);
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = codeOfError(error);
    throw new LedgerRefusal(code === "ENOENT" ? "ledger_missing" : code === "ELOOP" || code === "EMLINK" ? "ledger_alias" : "ledger_io");
  }
  try {
    const before = sameSingleFile(fd, file);
    if (before !== "ok") throw new LedgerRefusal(before === "alias" ? "ledger_alias" : "ledger_replaced");
    try {
      fsExt.flockSync(fd, "shnb");
    } catch (error) {
      throw new LedgerRefusal(wouldBlock(error) ? "ledger_locked" : "ledger_io");
    }
    const locked = sameSingleFile(fd, file);
    if (locked !== "ok") throw new LedgerRefusal(locked === "alias" ? "ledger_alias" : "ledger_replaced");
    let text: string;
    try {
      text = readAll(fd);
    } catch {
      throw new LedgerRefusal("ledger_io");
    }
    const state = replay(text);
    if (state.scopeSha256 !== checked.scopeSha256) throw new LedgerRefusal("ledger_scope_mismatch");
    if (!sameLimits(state.limits, checked.limits)) throw new LedgerRefusal("ledger_limits_mismatch");
    if (state.approvalId !== checked.approvalId) {
      // 今の承認でない id は、止めてある記録の、止めた行を名指す新しい承認だけ（書く口の再開と同じ条件。ここでは再開しない）。
      if (state.stopHash === undefined) throw new LedgerRefusal("ledger_approval_mismatch");
      if (state.approvalIds.has(checked.approvalId) || checked.resumesStop !== state.stopHash) throw new LedgerRefusal("ledger_stopped");
    }
    const { limitReached, counts, unresolved, reservation } = readersOf(state, "");
    const readOnly = (): never => {
      throw new LedgerRefusal("ledger_read_only");
    };
    let closed = false;
    const ownFd = fd;
    return {
      session: "",
      sessionNonce: "",
      counts,
      unresolved,
      limitReached,
      exhausted: () => limitReached() !== undefined,
      reservation,
      reserve: readOnly,
      grant: readOnly,
      result: readOnly,
      reconcile: readOnly,
      stop: readOnly,
      close() {
        if (closed) return;
        closed = true;
        closeSync(ownFd);
      },
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

/**
 * 記録を開く（symlink を辿らずに開き、ファイルそのものに lock を取り、同じ descriptor で全ての行を読み直し、この起動の行 `open` を書く）。
 * 無い記録は作らない（`ledger_missing`）。
 * 止めてある記録は、新しい承認の id と、止めた行の hash を名指す `resumesStop` がそろった時だけ、再開の行を書いて開く。
 */
export function openCountLedger(file: string, identity: LedgerIdentity, options: LedgerOptions = {}): CountLedger {
  const checked = identityOf(identity);
  const io = options.io ?? nodeIo;
  const now = options.now ?? Date.now;
  let fd: number;
  try {
    // 作らない（`O_CREAT` なし）・symlink を辿らない。読み直しと追記は、この descriptor だけで行う。
    fd = openSync(file, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW);
  } catch (error) {
    const code = codeOfError(error);
    throw new LedgerRefusal(code === "ENOENT" ? "ledger_missing" : code === "ELOOP" || code === "EMLINK" ? "ledger_alias" : "ledger_io");
  }
  try {
    const before = sameSingleFile(fd, file);
    if (before !== "ok") throw new LedgerRefusal(before === "alias" ? "ledger_alias" : "ledger_replaced");
    try {
      fsExt.flockSync(fd, "exnb");
    } catch (error) {
      throw new LedgerRefusal(wouldBlock(error) ? "ledger_locked" : "ledger_io");
    }
    // lock を取った後にもう一度（開いてから lock までの間の差し替え・別名）。
    const locked = sameSingleFile(fd, file);
    if (locked !== "ok") throw new LedgerRefusal(locked === "alias" ? "ledger_alias" : "ledger_replaced");
    let text: string;
    try {
      text = readAll(fd);
    } catch {
      throw new LedgerRefusal("ledger_io");
    }
    const state = replay(text);
    if (state.scopeSha256 !== checked.scopeSha256) throw new LedgerRefusal("ledger_scope_mismatch");
    if (!sameLimits(state.limits, checked.limits)) throw new LedgerRefusal("ledger_limits_mismatch");
    const resuming = state.stopHash !== undefined;
    if (resuming) {
      // 再開: 今までに使っていない承認の id と、止めた行の hash の名指しが要る。
      if (state.approvalIds.has(checked.approvalId) || checked.resumesStop !== state.stopHash) throw new LedgerRefusal("ledger_stopped");
      // b5: 開く側が「再開できない」と決めた理由で止めた記録は、開かない（何も書かない）。
      if (options.resumable !== undefined && !options.resumable(state.stopReason ?? "")) throw new LedgerRefusal("ledger_retired");
    } else if (state.approvalId !== checked.approvalId) {
      throw new LedgerRefusal("ledger_approval_mismatch");
    }
    const session = randomBytes(8).toString("hex");
    // 起動の印（秘密の乱数）。記録には sha256 だけを書く。
    const sessionNonce = randomBytes(32).toString("hex");
    /** 書けなくなった理由（以後は、この符号で全てを拒む）。 */
    let fault: LedgerRefusalCode | undefined;
    let closed = false;
    const ownFd = fd;

    /** 1 行を書いて fsync し、それから状態に当てる（書けなければ、以後は何もできない）。書く前に、ファイルが同じ 1 つのままかを見る。 */
    const write = (fields: Record<string, unknown>): string => {
      let same: "ok" | "alias" | "replaced";
      try {
        same = sameSingleFile(ownFd, file);
      } catch {
        same = "replaced";
      }
      if (same !== "ok") {
        fault = "ledger_replaced";
        throw new LedgerRefusal("ledger_replaced");
      }
      const body = { seq: state.seq + 1, prev: state.head, ...fields, at: new Date(now()).toISOString() };
      const hash = hashOf(state.head, body);
      try {
        io.append(ownFd, `${canonical({ ...body, hash })}\n`);
        io.fsync(ownFd);
      } catch {
        fault = "ledger_io";
        throw new LedgerRefusal("ledger_io");
      }
      applyRow(state, { ...body, hash }, hash);
      state.seq += 1;
      state.head = hash;
      return hash;
    };

    if (resuming) write({ type: "resume", approvalId: checked.approvalId, stopHash: state.stopHash });
    write({ type: "open", session, approvalId: state.approvalId, pid: process.pid, nonceHash: sessionNonceHashOf(sessionNonce) });

    const { all, counted, gasWei, isUnresolved, maxGas, limitReached, counts, unresolved, reservation } = readersOf(state, session);
    /** 決着（結果・照らし合わせ）の前の検査。止まった後でも、予約済みの行いの決着は書ける（分かっている結果を失わない）。 */
    const usable = (): void => {
      if (closed) throw new LedgerRefusal("ledger_closed");
      if (fault !== undefined) throw new LedgerRefusal(fault);
    };
    /** 新しい行い（予約・許し・止める）の前の検査。止まった後は全て拒む。 */
    const guard = (): void => {
      usable();
      if (state.stopHash !== undefined) throw new LedgerRefusal("ledger_stopped");
    };
    const argsOf = (kind: LedgerKind, attempt: string): void => {
      if (!isKind(kind) || typeof attempt !== "string" || !ATTEMPT.test(attempt)) throw new LedgerRefusal("invalid_argument");
    };

    return {
      session,
      sessionNonce,
      counts,
      unresolved,
      limitReached,
      exhausted: () => limitReached() !== undefined,
      reservation,
      reserve(kind, attempt, wei) {
        guard();
        argsOf(kind, attempt);
        if ((kind === "gas") !== (wei !== undefined) || (wei !== undefined && (typeof wei !== "bigint" || wei <= 0n || !WEI.test(wei.toString())))) throw new LedgerRefusal("invalid_argument");
        if (state.reservations.has(keyOf(kind, attempt))) throw new LedgerRefusal("duplicate_attempt");
        // 未決が 1 つでもあれば、新しい行いは始めない。
        if (all().some(isUnresolved)) throw new LedgerRefusal("unresolved_reservation");
        switch (kind) {
          case "purchase": {
            // どれかの上限に達していたら、新しい試みを始めない。
            const limit = limitReached();
            if (limit !== undefined) throw new LedgerRefusal("limit_reached", limit);
            break;
          }
          case "buyer_sign":
            if (counted("buyer_sign") >= state.limits.maxBuyerSignatures) throw new LedgerRefusal("limit_reached", "buyer_signatures");
            break;
          case "router_sign":
            if (counted("router_sign") >= state.limits.maxRouterSignatures) throw new LedgerRefusal("limit_reached", "router_signatures");
            break;
          case "send":
            if (counted("send") >= state.limits.maxSends) throw new LedgerRefusal("limit_reached", "sends");
            break;
          case "gas":
            if (gasWei() + wei! > maxGas) throw new LedgerRefusal("limit_reached", "gas");
            break;
        }
        write({ type: "reserve", kind, attempt, session, ...(wei === undefined ? {} : { wei: wei.toString() }) });
      },
      grant(kind, attempt, bound, terms) {
        guard();
        argsOf(kind, attempt);
        if (typeof bound !== "string" || !SHA256.test(bound)) throw new LedgerRefusal("invalid_argument");
        if (terms !== undefined && (typeof terms !== "string" || terms.length > MAX_TERMS_LENGTH)) throw new LedgerRefusal("invalid_argument");
        const found = state.reservations.get(keyOf(kind, attempt));
        if (found === undefined) throw new LedgerRefusal("unknown_attempt");
        if (found.outcome !== undefined) throw new LedgerRefusal("already_resolved");
        if (found.session !== session) throw new LedgerRefusal("needs_reconcile");
        if (found.granted) throw new LedgerRefusal("already_granted");
        write({ type: "grant", kind, attempt, bound, ...(terms === undefined ? {} : { terms }) });
      },
      result(kind, attempt, outcome, wei) {
        usable();
        argsOf(kind, attempt);
        if (!isOutcome(outcome) || !weiRuleOk(kind, outcome, wei)) throw new LedgerRefusal("invalid_argument");
        const found = state.reservations.get(keyOf(kind, attempt));
        if (found === undefined) throw new LedgerRefusal("unknown_attempt");
        if (found.outcome !== undefined) throw new LedgerRefusal("already_resolved");
        // 前の起動の予約は、照らし合わせでしか決着しない。
        if (found.session !== session) throw new LedgerRefusal("needs_reconcile");
        // gas の実費が予約を越えていれば、この 1 行が止める（`applyRow`）。
        write({ type: "result", kind, attempt, outcome, ...(wei === undefined ? {} : { wei: wei.toString() }) });
      },
      reconcile(kind, attempt, outcome, wei) {
        usable();
        argsOf(kind, attempt);
        if (!isOutcome(outcome) || (outcome as LedgerOutcome) === "unknown" || !weiRuleOk(kind, outcome, wei)) throw new LedgerRefusal("invalid_argument");
        const found = state.reservations.get(keyOf(kind, attempt));
        if (found === undefined) throw new LedgerRefusal("unknown_attempt");
        if (!isUnresolved(found)) throw new LedgerRefusal("not_unresolved");
        write({ type: "reconcile", kind, attempt, outcome, ...(wei === undefined ? {} : { wei: wei.toString() }) });
      },
      stop(reason) {
        guard();
        if (typeof reason !== "string" || !REASON.test(reason)) throw new LedgerRefusal("invalid_argument");
        return write({ type: "stop", reason });
      },
      close() {
        if (closed) return;
        closed = true;
        // descriptor を閉じると lock も解ける。
        closeSync(ownFd);
      },
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
