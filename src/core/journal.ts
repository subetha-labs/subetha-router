/**
 * 追記専用 journal（設計 §5）。
 *
 * 実装済み: NDJSON の append + fsync 完了**後**にメモリ表を更新する write-ahead、
 * 単一 mutex による追記の直列化、再オープン時の順序保持 replay と seq 連番/JSON
 * 妥当性検査（違反は byte offset 付きで fail closed・自動切り詰めなし）、常設
 * ロックファイルに対する OS 非ブロッキング排他（`flock(2)` の `LOCK_EX|LOCK_NB`）、
 * close 後および書き込み失敗後に writer を継続させないこと。
 */

import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, lstat, open, realpath, rename, unlink, type FileHandle } from "node:fs/promises";
import path from "node:path";

import fsExt from "fs-ext";

import {
  chainDigestNext,
  chainDigestOfHeader,
  compareCheckpoint,
  haltMarkerOfText,
  haltMarkerPathOf,
  haltMarkerTextOf,
  type HaltMarkerCause,
  type HaltMarker,
  applyDeploymentRow,
  deploymentHaltOf,
  deploymentHaltReleaseOf,
  markedUnrecordedHaltOf,
  DEPLOYMENT_HALT_RELEASED_EVENT,
  DEPLOYMENT_HALTED_EVENT,
  DEPLOYMENT_NOT_HALTED,
  DEPLOYMENT_ROW_ID,
  type DeploymentHaltState,
  isIsoInstant,
  journalCheckpointOf,
  journalHeaderLine,
  journalHeaderOf,
  journalHeaderOfLine,
  journalLockPathOf,
  journalNamesProblemOf,
  journalTempPathOf,
  mainnetJournalPathsProblemOf,
  managedStorageMessageOf,
  managedStorageOverlapMessageOf,
  type JournalTempKind,
  type ManagedStorage,
  JOURNAL_FEATURE_NAME,
  JOURNAL_FEATURE_VERSION,
  type JournalCheckpoint,
  type JournalHeader,
  type JournalIdentity,
} from "./mainnet-records.js";

/** journal の 1 行（`{seq, at, paymentId, event, patch}`）。 */
export interface JournalRecord {
  readonly seq: number;
  readonly at: string;
  readonly paymentId: string;
  readonly event: string;
  readonly patch: Readonly<Record<string, unknown>>;
}

/** `prepareRow` が作った、書く前の行の写し（書くバイト列から作り直した凍結済みの記録）。書けるのは、作った journal の `appendPrepared` だけ。 */
export interface PreparedRow {
  readonly record: JournalRecord;
}

/** 追記要求。`seq` と `at` は journal 側が確定する。 */
export interface JournalAppend {
  readonly paymentId: string;
  readonly event: string;
  readonly patch?: Readonly<Record<string, unknown>>;
}

export interface Journal {
  /** replay 済み + 追記済みの記録列（追記順）。 */
  readonly records: readonly JournalRecord[];
  /** 1 行を追記する。append + fsync 完了後にメモリ表を更新する。 */
  append(entry: JournalAppend): Promise<void>;
  /** ロックと fd を解放する。 */
  close(): Promise<void>;
}

export interface OpenJournalOptions {
  /** NDJSON 本体のパス（既定の運用値は `runtime/journal.ndjson`）。 */
  readonly journalPath: string;
  /** 常設ロックファイル。既定は journal と同階層の `journal.lock`。 */
  readonly lockPath?: string;
}

/** 別 writer が既に排他ロックを保持している（起動しない／FR-04 の fail closed）。 */
export class JournalLockedError extends Error {
  readonly code = "journal_locked";
  readonly lockPath: string;

  constructor(lockPath: string, cause: unknown) {
    super(`journal lock held by another writer: ${lockPath}`, { cause });
    this.name = "JournalLockedError";
    this.lockPath = lockPath;
  }
}

/** `non_canonical` は印のある journal だけ（行のバイト列が、書く時の出力と 1 バイトでも違う）。 */
export type JournalCorruptReason = "truncated_tail" | "invalid_json" | "invalid_record" | "seq_gap" | "non_canonical";

/**
 * replay が journal の破損を検出した（起動を中止する）。自動切り詰めも自動補完も
 * せず、運用者が判断できるよう破損位置の byte offset を添える。
 */
export class JournalCorruptError extends Error {
  readonly code = "journal_corrupt";
  readonly reason: JournalCorruptReason;
  readonly byteOffset: number;

  constructor(reason: JournalCorruptReason, byteOffset: number, detail: string) {
    super(`journal corrupt (${reason}) at byte offset ${byteOffset}: ${detail}`);
    this.name = "JournalCorruptError";
    this.reason = reason;
    this.byteOffset = byteOffset;
  }
}

/** 追記要求が `JournalRecord` として成立しない（1 バイトも書いていない）。 */
export class JournalInvalidEntryError extends Error {
  readonly code = "journal_invalid_entry";

  constructor(cause: unknown) {
    super("journal entry rejected before any write", { cause });
    this.name = "JournalInvalidEntryError";
  }
}

/** close 済みの journal に追記しようとした。 */
export class JournalClosedError extends Error {
  readonly code = "journal_closed";

  constructor() {
    super("journal is closed");
    this.name = "JournalClosedError";
  }
}

/** 直前の追記が失敗しており、durable 性を保証できないので writer を継続しない。 */
export class JournalUnusableError extends Error {
  readonly code = "journal_unusable";

  constructor(cause: unknown) {
    super("journal writer stopped after a failed append", { cause });
    this.name = "JournalUnusableError";
  }
}

/** 常設ロックファイルの既定位置（設計 §5 の `runtime/journal.lock`）。 */
function defaultLockPath(journalPath: string): string {
  return journalLockPathOf(journalPath);
}

/**
 * 常設ロックファイルを open（無ければ作成、切り詰めない）し、その fd に
 * 非ブロッキング排他ロックをかける。取得できなければ起動しない。
 * ロックファイルは**削除しない**——異常終了で残ったファイルが恒久的な偽の排他に
 * なる `O_EXCL` 方式を避けるため、解放は fd のクローズ（プロセス終了を含む）で行う。
 */
async function acquireLock(lockPath: string, flags: string | number = "a", mode?: number): Promise<FileHandle> {
  const handle = await open(lockPath, flags, mode);
  try {
    fsExt.flockSync(handle.fd, "exnb");
  } catch (error) {
    await handle.close();
    const code = (error as { code?: unknown }).code;
    if (code === "EAGAIN" || code === "EWOULDBLOCK" || code === "EACCES") {
      throw new JournalLockedError(lockPath, error);
    }
    throw error;
  }
  return handle;
}

/**
 * 親ディレクトリを fsync し、新規作成したファイル名（ディレクトリエントリ）を
 * 永続化する。ファイル本体の fsync だけでは名前が残る保証がない。
 */
async function syncDirectory(directoryPath: string): Promise<void> {
  const directory = await open(directoryPath, "r");
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

const NEWLINE = 0x0a;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 保持する記録は凍結し、呼び出し側の参照経由で書き換えられないようにする。 */
function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  for (const nested of Object.values(value)) {
    deepFreeze(nested);
  }
  return value;
}

/**
 * 1 行を `JournalRecord` として検証する。形が満たせない行は replay で
 * fail closed にする（`{seq:1}` のような部分的な行を記録として受け入れない）。
 */
function validateRecord(value: unknown, byteOffset: number): JournalRecord {
  if (!isPlainObject(value)) {
    throw new JournalCorruptError("invalid_record", byteOffset, "line is not a JSON object");
  }

  const { seq, at, paymentId, event, patch } = value;
  if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 1) {
    throw new JournalCorruptError("invalid_record", byteOffset, "seq must be a positive integer");
  }
  if (typeof at !== "string" || at === "") {
    throw new JournalCorruptError("invalid_record", byteOffset, "at must be a non-empty string");
  }
  if (typeof paymentId !== "string" || paymentId === "") {
    throw new JournalCorruptError("invalid_record", byteOffset, "paymentId must be a non-empty string");
  }
  if (typeof event !== "string" || event === "") {
    throw new JournalCorruptError("invalid_record", byteOffset, "event must be a non-empty string");
  }
  if (!isPlainObject(patch)) {
    throw new JournalCorruptError("invalid_record", byteOffset, "patch must be a JSON object");
  }

  return deepFreeze({ seq, at, paymentId, event, patch });
}

/** 1 行のバイト列（改行を含まない）。testnet の追記はこの形を、呼ぶ側の値からそのまま書く（今までどおり）。 */
function recordLineOf(seq: number, at: string, paymentId: string, event: string, patch: Readonly<Record<string, unknown>>): string {
  return JSON.stringify({ seq, at, paymentId, event, patch });
}

/**
 * 印のある journal の行の**正準の形**: 検証済みの記録（`JSON.parse` の結果を凍結した素の値だけ）の直列化。書く側（`FileJournal` の印のある追記）と
 * 読む側（再生の照合）が、この 1 つの関数を使う。素の値の `JSON.stringify` は読み直しても同じバイト列になる（呼ぶ側の `toJSON`・`JSON.rawJSON`・
 * Proxy の欄の順は、検証の時の parse で落ちている）。
 */
function canonicalRecordLineOf(record: JournalRecord): string {
  return recordLineOf(record.seq, record.at, record.paymentId, record.event, record.patch);
}

/**
 * 印のある journal の行だけに掛ける追加の検査（書く時と読む時の両方）: `at` は UTC の ms つきの ISO の形、数は全て有限（`JSON.rawJSON("1e400")` の
 * Infinity は直列化で null になり、書いた記録と読み直す記録が違ってしまう）。違反の文か `undefined`。
 */
function markedRecordProblemOf(record: JournalRecord): string | undefined {
  if (!isIsoInstant(record.at)) return "at must be an ISO 8601 UTC instant with milliseconds";
  return hasNonFiniteNumber(record.patch) ? "numbers in a marked row must be finite" : undefined;
}

function hasNonFiniteNumber(value: unknown): boolean {
  if (typeof value === "number") return !Number.isFinite(value);
  if (Array.isArray(value)) return value.some(hasNonFiniteNumber);
  if (isPlainObject(value)) return Object.values(value).some(hasNonFiniteNumber);
  return false;
}

/** `text` の UTF-8 のバイト列が、`buffer` の `[start, end)` と 1 バイトも違わない。 */
function sameBytes(text: string, buffer: Buffer, start: number, end: number): boolean {
  return Buffer.from(text, "utf8").equals(buffer.subarray(start, end));
}

/**
 * 印のある journal の再生で使う、行の連鎖（`docs/mainnet-public-i1-records.md` §2）。`digests[n]` は `seq` n までの digest（`digests[0]` は見出し）。
 * 行は正準の形だけを受ける（連鎖の digest は行のバイト列から作るので、別の綴りを同じ行として受けない）。
 */
interface ReplayChain {
  readonly digests: string[];
}

/**
 * 既存行を replay する。各行の JSON 妥当性と `seq` の 1 始まり連番を検査し、
 * 末尾行に改行がなければ「未適用の書き込み」として fail closed にする。
 * いずれの場合もファイルには手を触れない。`start` は最初の記録の行の byte offset（印のある journal では見出しの行の後。
 * 破損の byte offset はファイルの先頭から数える）。`chain` があれば、行ごとに正準の形を確かめ、連鎖の digest を足す。
 */
function replay(buffer: Buffer, start = 0, chain?: ReplayChain): JournalRecord[] {
  const records: JournalRecord[] = [];
  let offset = start;

  while (offset < buffer.length) {
    const newline = buffer.indexOf(NEWLINE, offset);
    if (newline === -1) {
      throw new JournalCorruptError("truncated_tail", offset, "last line has no terminating newline");
    }

    const line = buffer.toString("utf8", offset, newline);
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new JournalCorruptError("invalid_json", offset, (error as Error).message);
    }

    const record = validateRecord(parsed, offset);
    const expectedSeq = records.length + 1;
    if (record.seq !== expectedSeq) {
      throw new JournalCorruptError(
        "seq_gap",
        offset,
        `expected seq ${expectedSeq}, found ${JSON.stringify(record.seq)}`,
      );
    }
    if (chain !== undefined) {
      const problem = markedRecordProblemOf(record);
      if (problem !== undefined) throw new JournalCorruptError("invalid_record", offset, problem);
      if (!sameBytes(canonicalRecordLineOf(record), buffer, offset, newline)) {
        throw new JournalCorruptError("non_canonical", offset, "row bytes differ from the canonical serialization");
      }
      chain.digests.push(chainDigestNext(chain.digests[chain.digests.length - 1]!, line));
    }

    records.push(record);
    offset = newline + 1;
  }

  return records;
}

/**
 * 印のある journal の追記の枠: 行が durable になった**後**、追記が返る**前**に、進み具合の控えを同期する（`CheckpointWriter.advance`）。
 * 行の書き込みは差し替えられる（試験が、行が durable になる前の失敗を作るため）。testnet の journal は枠を持たない（今までどおり）。
 */
interface AppendFrame {
  readonly checkpoint: CheckpointWriter;
  /** 追記が失敗した時の種類（呼ぶ側が「行が durable かもしれない」を知るため）。 */
  readonly onFailure: (failure: MarkedAppendFailure) => void;
}

/** journal の fd の口: 1 行を書いて fd を fsync する、と閉じる。testnet は `FileHandle` をそのまま（今までどおり）、印のある journal は `DurableFs` を通す。 */
interface RowSink {
  writeRow(line: string): Promise<void>;
  close(): Promise<void>;
}

function fileHandleSinkOf(handle: FileHandle): RowSink {
  return {
    async writeRow(line) {
      await handle.appendFile(line, "utf8");
      await handle.sync();
    },
    close: () => handle.close(),
  };
}

class FileJournal implements Journal {
  readonly #sink: RowSink;
  readonly #lock: FileHandle;
  readonly #records: JournalRecord[];
  readonly #frame: AppendFrame | undefined;
  #queue: Promise<void> = Promise.resolve();
  #closed = false;
  #failure: unknown;

  constructor(sink: RowSink, lock: FileHandle, records: JournalRecord[], frame?: AppendFrame) {
    this.#sink = sink;
    this.#lock = lock;
    this.#records = records;
    this.#frame = frame;
  }

  get records(): readonly JournalRecord[] {
    // 内部表そのものは渡さない（呼び出し側の操作が durable 判断を汚さないように）。
    return [...this.#records];
  }

  /** 追記は単一 mutex で直列化する（seq の確定と書き込み順序を一致させる）。 */
  append(entry: JournalAppend): Promise<void> {
    const appended = this.#queue.then(() => this.#appendLocked(entry));
    this.#queue = appended.then(
      () => undefined,
      () => undefined,
    );
    return appended;
  }

  /**
   * 行の写しを作る（書かない）。印のある journal: 返す記録は、書くバイト列そのものから作り直した凍結済みの値で、`appendPrepared` はこの写しの
   * バイト列だけを書く（呼ぶ側の object を 2 度直列化しない。書く前の検査と、書くバイト列が同じ行になる）。連番は今の行数の次。
   */
  prepareRow(entry: JournalAppend): PreparedRow {
    const { line, record } = this.#prepare(entry, this.#records.length + 1);
    const prepared: PreparedRow = Object.freeze({ record });
    this.#prepared.set(prepared, line);
    return prepared;
  }

  /** `prepareRow` が作った写しを書く。間に別の行が書かれていた（連番が合わない）・この journal の写しでなければ、1 バイトも書かずに拒む。 */
  appendPrepared(prepared: PreparedRow): Promise<void> {
    const appended = this.#queue.then(async () => {
      const line = this.#prepared.get(prepared);
      if (line === undefined) throw new JournalInvalidEntryError(new Error("the prepared row was not prepared by this journal"));
      this.#prepared.delete(prepared);
      if (prepared.record.seq !== this.#records.length + 1) throw new JournalInvalidEntryError(new Error("the journal advanced after the row was prepared"));
      this.#assertWritable();
      await this.#write(line, prepared.record);
    });
    this.#queue = appended.then(
      () => undefined,
      () => undefined,
    );
    return appended;
  }

  readonly #prepared = new WeakMap<PreparedRow, string>();

  #assertWritable(): void {
    if (this.#closed) {
      throw new JournalClosedError();
    }
    if (this.#failure !== undefined) {
      throw new JournalUnusableError(this.#failure);
    }
  }

  #prepare(entry: JournalAppend, seq: number): { line: string; record: JournalRecord } {
    // 呼び出し側の patch を保持せず、実際に書くバイト列だけを記録の出所にする。
    // 書く前に serialize → parse → validate → freeze まで済ませ、成立しない要求は
    // 1 バイトも書かずに拒否する（不正行を永続化してから拒否しない）。
    let line: string;
    let record: JournalRecord;
    try {
      line = `${recordLineOf(seq, new Date().toISOString(), entry.paymentId, entry.event, entry.patch ?? {})}\n`;
      record = validateRecord(JSON.parse(line), 0);
      if (this.#frame !== undefined) {
        // 印のある journal: 書くのは検証済みの記録の正準の形（読む側の照合と同じ関数）。呼ぶ側の直列化はそのまま書かない
        // （`JSON.rawJSON`・Proxy の欄の順などで、書けたのに読めない行を作らない）。testnet は今までどおり上の `line`。
        const problem = markedRecordProblemOf(record);
        if (problem !== undefined) throw new Error(problem);
        line = `${canonicalRecordLineOf(record)}\n`;
        // 公開する記録（メモリの表・連鎖の digest の入力）は、実際に書くバイト列から作り直す（再生が返す記録と同じ値。-0 なども揃う）。
        record = validateRecord(JSON.parse(line), 0);
      }
    } catch (error) {
      throw new JournalInvalidEntryError(error);
    }
    return { line, record };
  }

  async #appendLocked(entry: JournalAppend): Promise<void> {
    this.#assertWritable();
    const { line, record } = this.#prepare(entry, this.#records.length + 1);
    await this.#write(line, record);
  }

  async #write(line: string, record: JournalRecord): Promise<void> {
    try {
      // write-ahead: 先に append し、fsync が返ってからメモリ表を更新する。
      await this.#sink.writeRow(line);
    } catch (error) {
      // 書き込みが途中で終わった可能性を排除できないので writer を継続しない。
      this.#failure = error;
      this.#frame?.onFailure("row_write_failed");
      throw error;
    }

    if (this.#frame !== undefined) {
      // 印のある journal: 行が durable になった後に控えを同期し、それが済むまで追記を返さない（呼ぶ側の戻れない動きは、追記が返った後）。
      // 控えの同期に失敗したら、行は durable かもしれないが控えは古い（再起動の照合が `ahead` として回復する）。writer は継続しない。
      try {
        await this.#frame.checkpoint.advance(record.seq, line.slice(0, -1));
      } catch (error) {
        this.#failure = error;
        this.#frame.onFailure("checkpoint_sync_failed");
        throw new CheckpointSyncError(error);
      }
    }

    // fsync が返ってから、書いたバイト列と同一の検証済み記録だけを publish する。
    this.#records.push(record);
  }

  async close(): Promise<void> {
    const closing = this.#queue.then(() => {
      this.#closed = true;
    });
    this.#queue = closing;
    await closing;

    try {
      await this.#sink.close();
    } finally {
      // fd のクローズでロックが解放される。ロックファイル自体は unlink しない。
      await this.#lock.close();
    }
  }
}

/** journal を開き、既存行を replay して書き込み可能なハンドルを返す。 */
export async function openJournal(options: OpenJournalOptions): Promise<Journal> {
  const lock = await acquireLock(options.lockPath ?? defaultLockPath(options.journalPath));
  let handle: FileHandle | undefined;
  try {
    handle = await open(options.journalPath, "a+");
    // 成功を返す前に、作成したファイル名を親ディレクトリ側にも永続化する。
    // ここが失敗した open は成功扱いにせず、保持したロックも解放する。
    await syncDirectory(path.dirname(options.journalPath));
    const existing = await handle.readFile();
    return new FileJournal(fileHandleSinkOf(handle), lock, replay(existing));
  } catch (error) {
    await handle?.close();
    await lock.close();
    throw error;
  }
}

/* ──────────────────────────────────────────────────────────────────────────────
 * 印のある journal（mainnet の形。`docs/mainnet-public-i1-design.md` §2.4、`docs/mainnet-public-i1-records.md` §1・§2、タスク P-T4a）。
 *
 * - 開くのは `openMainnetJournal` だけ（見出しの検査・行の再生・控えの照合を、この 1 つの関数が順に行う）。**作らない**: journal が無い・空なら起動しない。
 *   作るのは別の道具（`tools/journal-init.ts`）の `initMainnetJournalFiles` だけ。
 * - 追記は `Journal.append` の 1 つの道だけ。**全ての行**で「行を同期 → 控えを同期 → 追記が返る」（控えは最後の行を指す。設計 §2.4 の義務を、
 *   戻れない動きの前の行に限らず全ての行に掛ける。呼ぶ側の戻れない動きは、追記が返った後にしか起きない）。
 * - 控えを書くのは `writeCheckpointDurably` だけ（書くたびに名前の違う一時ファイルを排他に作って書き、fd を fsync → rename → ディレクトリを fsync）。
 * - 全てのファイルの操作は `DurableFs` の 1 つずつの操作を通る（開く・書く・fd の fsync・ディレクトリの fsync・rename・link・unlink）。
 * - 印のある journal の行は、検証済みの記録の正準の形（`canonicalRecordLineOf`）で書き、同じ関数で読み直して照らす。`at` は ISO の時刻。
 * - 拒否では、journal と控えに 1 バイトも書かない（修復も切り詰めもしない）。
 * ────────────────────────────────────────────────────────────────────────────── */

/** ファイルの種類と同一性（`dev`・`ino` は 10 進の文字列。bigint の stat から）。 */
export interface DurableStat {
  readonly kind: "file" | "directory" | "symlink" | "other";
  readonly dev: string;
  readonly ino: string;
}

/**
 * 開き方: `read`（読むだけ）・`append`（**作らずに**読み書き・追記。`O_CREAT` なし）・`create`（**排他に作る**。既にある名前には `EEXIST`。0600）。
 * どれも最後の名前が symlink なら開かない（`O_NOFOLLOW`。ある OS だけ。無い OS では、開いた後の fstat と lstat の同一性の照合が同じ役をする）。
 */
export type DurableOpenMode = "read" | "append" | "create";

/**
 * 印のある journal と控えのファイルの操作。全ての開く・書く・fsync・名前の操作が、この 1 つずつの操作を通る（試験が、操作の順を記録し、
 * 途中で落ちる場合を 1 つずつ作るために差し替える）。既定は `nodeDurableFs`。合成の操作は持たない（fsync を含む操作は、fsync そのものだけ）。
 */
export interface DurableFs {
  /** 名前の種類と同一性（symlink を辿らない）。無ければ `undefined`（`ENOENT` だけ。ほかの失敗は投げる）。 */
  lstat(file: string): Promise<DurableStat | undefined>;
  /** symlink を辿った実際のパス（無ければ `ENOENT` で投げる）。 */
  realpath(file: string): Promise<string>;
  /** journal の常設の lock を開いて（無ければ 0600 で作る。symlink は辿らない）、非ブロッキングの排他をかける。 */
  lock(lockPath: string): Promise<FileHandle>;
  open(file: string, mode: DurableOpenMode): Promise<FileHandle>;
  fstat(handle: FileHandle): Promise<DurableStat>;
  /** 開いた fd の中身の全部。 */
  read(handle: FileHandle): Promise<Buffer>;
  /** 全てのバイトを書く（fsync はしない）。 */
  write(handle: FileHandle, data: string): Promise<void>;
  /** ファイルの fd を fsync する。 */
  fsyncFile(handle: FileHandle): Promise<void>;
  close(handle: FileHandle): Promise<void>;
  /** ディレクトリを fsync する（作った・置き換えた・消した名前を永続させる）。 */
  fsyncDir(directory: string): Promise<void>;
  /** 名前を置き換える（同じディレクトリの中。既にある名前を上書きする）。 */
  rename(from: string, to: string): Promise<void>;
  /** 新しい名前を作る（既にある名前には `EEXIST` で失敗する。上書きしない）。 */
  link(from: string, to: string): Promise<void>;
  unlink(file: string): Promise<void>;
}

function isNotFound(error: unknown): boolean {
  return (error as { code?: unknown }).code === "ENOENT";
}

function isSymlinkLoop(error: unknown): boolean {
  return (error as { code?: unknown }).code === "ELOOP";
}

/** `O_NOFOLLOW`（無い OS では 0。開いた後の同一性の照合が同じ役をする）。 */
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

const OPEN_FLAGS: Readonly<Record<DurableOpenMode, number>> = Object.freeze({
  read: fsConstants.O_RDONLY | O_NOFOLLOW,
  append: fsConstants.O_RDWR | fsConstants.O_APPEND | O_NOFOLLOW,
  create: fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW,
});

function durableStatOf(stat: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean; dev: bigint; ino: bigint }): DurableStat {
  const kind = stat.isSymbolicLink() ? "symlink" : stat.isFile() ? "file" : stat.isDirectory() ? "directory" : "other";
  return Object.freeze({ kind, dev: stat.dev.toString(), ino: stat.ino.toString() });
}

export const nodeDurableFs: DurableFs = Object.freeze({
  async lstat(file: string): Promise<DurableStat | undefined> {
    try {
      return durableStatOf(await lstat(file, { bigint: true }));
    } catch (error) {
      if (isNotFound(error)) return undefined;
      throw error;
    }
  },
  realpath: (file: string): Promise<string> => realpath(file),
  lock: (lockPath: string): Promise<FileHandle> => acquireLock(lockPath, fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | O_NOFOLLOW, 0o600),
  open: (file: string, mode: DurableOpenMode): Promise<FileHandle> => open(file, OPEN_FLAGS[mode], 0o600),
  fstat: async (handle: FileHandle): Promise<DurableStat> => durableStatOf(await handle.stat({ bigint: true })),
  read: (handle: FileHandle): Promise<Buffer> => handle.readFile(),
  write: (handle: FileHandle, data: string): Promise<void> => handle.writeFile(data, "utf8"),
  fsyncFile: (handle: FileHandle): Promise<void> => handle.sync(),
  close: (handle: FileHandle): Promise<void> => handle.close(),
  fsyncDir: (directory: string): Promise<void> => syncDirectory(directory),
  rename: (from: string, to: string): Promise<void> => rename(from, to),
  link: (from: string, to: string): Promise<void> => link(from, to),
  unlink: (file: string): Promise<void> => unlink(file),
});

/** 同じファイル（同じ `dev` と `ino`）か。 */
function sameFile(a: DurableStat, b: DurableStat): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/** 拒否の理由（それぞれ別の文言。運用者が grep できる）。 */
export type MainnetJournalRefusal =
  | "identity_invalid"
  | "paths_invalid"
  | "journal_missing"
  | "journal_not_file"
  | "journal_empty"
  | "header_missing"
  | "header_invalid"
  | "header_wrong_deployment"
  | "header_wrong_environment"
  | "header_wrong_network"
  | "header_wrong_asset"
  | "checkpoint_missing"
  | "checkpoint_not_file"
  | "checkpoint_malformed"
  | "checkpoint_wrong_deployment"
  | "checkpoint_journal_shorter"
  | "checkpoint_digest_mismatch"
  | "halt_marker_present"
  | "halt_marker_unreadable"
  /** 行の中に、前提の崩れを見た跡があるのに、停止の行が効いていない（`markedUnrecordedHaltOf`。行の中身の検査つきの開き方が返す）。 */
  | "halt_unrecorded";

/** 印のある journal を開かない（起動しない）。journal と控えには 1 バイトも書いていない。値（パス・id）は文言に出さない。 */
export class MainnetJournalRefusedError extends Error {
  readonly code = "mainnet_journal_refused";
  readonly reason: MainnetJournalRefusal;

  constructor(reason: MainnetJournalRefusal, detail: string) {
    super(`mainnet journal refused (${reason}): ${detail}`);
    this.name = "MainnetJournalRefusedError";
    this.reason = reason;
  }
}

/** 行は durable になったかもしれないが、控えの同期が済まなかった（追記は失敗として返す。writer は継続しない。再起動の照合が `ahead` で回復する）。 */
export class CheckpointSyncError extends Error {
  readonly code = "checkpoint_sync_failed";

  constructor(cause: unknown) {
    super("journal row written but the progress checkpoint was not synced", { cause });
    this.name = "CheckpointSyncError";
  }
}

/** 控えのファイルのバイト列（1 行。改行で終わる）。初期化の道具と、追記の時の控えの書き込みが同じ形を書く。 */
export function checkpointTextOf(checkpoint: JournalCheckpoint): string {
  return `${JSON.stringify({ v: checkpoint.v, deploymentId: checkpoint.deploymentId, seq: checkpoint.seq, digest: checkpoint.digest })}\n`;
}

/** 控えのファイルを読む: `checkpointTextOf` の出力と 1 バイトも違わない時だけ受ける。違えば `undefined`。 */
function checkpointOfBytes(bytes: Buffer): JournalCheckpoint | undefined {
  let parsed: unknown;
  try {
    // 末尾の改行の有無・空白は、下のバイト列の照合が決める。
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return undefined;
  }
  const checkpoint = journalCheckpointOf(parsed);
  return checkpoint !== undefined && sameBytes(checkpointTextOf(checkpoint), bytes, 0, bytes.length) ? checkpoint : undefined;
}

/**
 * 一時ファイルを**排他に作り**（名前は書くたびに乱数。既にある名前には書かない: 切り詰めない）、書いて fd を fsync して閉じる。作ったファイルの同一性を返す。
 * 書き込みか fsync に失敗したら、この実行が作った一時ファイルを消して投げる。名前の形だけでは持ち主が分からないので、ほかの時に残った一時ファイルは
 * 消さない（残っても害は無い: 名前は毎回違い、読まれない。運用者が Router を止めている間に消してよい）。
 */
async function writeTempDurably(fs: DurableFs, target: string, kind: JournalTempKind, data: string): Promise<{ readonly temp: string; readonly stat: DurableStat }> {
  const temp = journalTempPathOf(target, kind, randomBytes(8).toString("hex"));
  const handle = await fs.open(temp, "create");
  let stat: DurableStat;
  try {
    try {
      await fs.write(handle, data);
      await fs.fsyncFile(handle);
      stat = await fs.fstat(handle);
    } finally {
      await fs.close(handle);
    }
  } catch (error) {
    await fs.unlink(temp).catch(() => undefined);
    throw error;
  }
  return { temp, stat };
}

/**
 * 控えを書く唯一の関数: 一時ファイル（`cp`）を排他に作って書き、fd を fsync → rename で置き換え → ディレクトリを fsync。途中で落ちても、控えの名前は
 * 前の中身か新しい中身のどちらか（書きかけは一時ファイルにだけ残る）。`protect` は置き換えてはいけないファイル（lock と journal）: rename の直前に、
 * 控えの名前が指すファイルがそのどれかなら（大文字と小文字を区別しないファイルシステムでの別の綴りなど）、置き換えずに投げる。
 */
export async function writeCheckpointDurably(fs: DurableFs, checkpointPath: string, checkpoint: JournalCheckpoint, protect: readonly DurableStat[] = []): Promise<void> {
  const { temp } = await writeTempDurably(fs, checkpointPath, "cp", checkpointTextOf(checkpoint));
  try {
    const target = await fs.lstat(checkpointPath);
    if (target !== undefined && protect.some((stat) => sameFile(stat, target))) throw new Error("the checkpoint path names the journal or its lock; refusing to replace it");
    await fs.rename(temp, checkpointPath);
  } catch (error) {
    await fs.unlink(temp).catch(() => undefined);
    throw error;
  }
  await fs.fsyncDir(path.dirname(checkpointPath));
}

/**
 * 新しいファイルを作る唯一の関数（初期化の道具が使う）: 一時ファイル（`init`）を排他に作って書き、fd を fsync → 新しい名前を link
 * （**既にある名前は上書きしない**。rename は上書きするので使わない）→ 一時ファイルを消す → ディレクトリを fsync。
 * 最終の名前が現れるのは、中身が全て durable になった後だけ。作ったファイルの同一性を返す。
 */
export async function createNewFileDurably(fs: DurableFs, file: string, data: string): Promise<DurableStat> {
  const { temp, stat } = await writeTempDurably(fs, file, "init", data);
  try {
    await fs.link(temp, file);
  } catch (error) {
    await fs.unlink(temp).catch(() => undefined);
    throw error;
  }
  await fs.unlink(temp);
  await fs.fsyncDir(path.dirname(file));
  return stat;
}

/**
 * ファイルを、symlink を辿らずに開いて読む。開いた fd の同一性が `expected`（直前の lstat）と違えば `undefined`（間に差し替えられた）。
 * 無ければ（`ENOENT`）`missing`、symlink なら（`ELOOP`）`not_file`。
 */
async function readRegularFile(fs: DurableFs, file: string, expected: DurableStat): Promise<Buffer | "missing" | "not_file"> {
  let handle: FileHandle;
  try {
    handle = await fs.open(file, "read");
  } catch (error) {
    if (isNotFound(error)) return "missing";
    if (isSymlinkLoop(error)) return "not_file";
    throw error;
  }
  try {
    const stat = await fs.fstat(handle);
    if (stat.kind !== "file" || !sameFile(stat, expected)) return "not_file";
    return await fs.read(handle);
  } finally {
    await fs.close(handle);
  }
}

/**
 * journal と控えの実際の置き場所の検査（字面の検査の後に、開く時・初期化の時に行う）: 両方の親を `realpath` で解決し、ディレクトリであること、
 * 解決したパスで journal・控え・lock が別で、互いの一時ファイルの名前の形でないこと（`journalNamesProblemOf`）。親のディレクトリの別名（symlink・`./`・`..`）
 * はここで重なりとして見える。解決したパス（解決した親 + 設定の名前）か、違反の種類を返す。印のある journal の操作は全て、この解決したパスから作る
 * （lock・一時ファイル・ディレクトリの fsync。字面の `path.join` は symlink の後の `..` を別のディレクトリに読んでしまう）。
 */
async function resolvedPathsOf(
  fs: DurableFs,
  journalPath: string,
  checkpointPath: string,
): Promise<{ readonly journal: string; readonly checkpoint: string; readonly lock: string; readonly haltMarker: string } | "missing" | "not_directory" | "overlap"> {
  let journalDir: string;
  let checkpointDir: string;
  try {
    journalDir = await fs.realpath(path.dirname(journalPath));
    checkpointDir = await fs.realpath(path.dirname(checkpointPath));
  } catch (error) {
    if (isNotFound(error)) return "missing";
    throw error;
  }
  for (const dir of new Set([journalDir, checkpointDir])) {
    if ((await fs.lstat(dir))?.kind !== "directory") return "not_directory";
  }
  const journal = path.join(journalDir, path.basename(journalPath));
  const checkpoint = path.join(checkpointDir, path.basename(checkpointPath));
  if (journalNamesProblemOf(journal, checkpoint) !== undefined) return "overlap";
  return { journal, checkpoint, lock: journalLockPathOf(journal), haltMarker: haltMarkerPathOf(checkpoint) };
}

/**
 * 停止の印（`haltMarkerPathOf`）を書く唯一の関数。排他の一時ファイル → fd の fsync → link（上書きしない）→ 一時ファイルを消す → ディレクトリの fsync。
 * - 一時ファイルの名前が既に在った（`EEXIST`）時は、印が在ることにはしない: 新しい名前で作り直す（`HALT_MARKER_TEMP_ATTEMPTS` 回まで。尽きたら投げる）。
 * - 「既に印が在る」と読むのは、**印の名前への link** が `EEXIST` で断られた時だけ（最初の印が残る。上書きしない）。
 * - どの道でも、返る前に、印の名前に在るものがこの配備の正準の印であることを読んで確かめる（`haltMarkerRefusalOf` = 起動が読むのと同じ読み方）。
 *   確かめられなければ投げる（書けたことにしない）。投げたら、印が durable かは分からない。
 */
async function writeHaltMarkerDurably(fs: DurableFs, markerPath: string, deploymentId: string, cause: HaltMarkerCause): Promise<void> {
  const text = haltMarkerTextOf({ v: 1, deploymentId, at: new Date().toISOString(), cause });
  let temp: string | undefined;
  for (let attempt = 0; attempt < HALT_MARKER_TEMP_ATTEMPTS && temp === undefined; attempt += 1) {
    try {
      temp = (await writeTempDurably(fs, markerPath, "init", text)).temp;
    } catch (error) {
      if ((error as { code?: unknown }).code !== "EEXIST") throw error;
    }
  }
  if (temp === undefined) throw new Error("the halt marker's temporary file could not be created under a fresh name");
  try {
    await fs.link(temp, markerPath);
  } catch (error) {
    // 印の名前が既に在る時だけ受ける（下で、それが正準の印であることを確かめる）。
    if ((error as { code?: unknown }).code !== "EEXIST") {
      await fs.unlink(temp).catch(() => undefined);
      throw error;
    }
  }
  await fs.unlink(temp).catch(() => undefined);
  await fs.fsyncDir(path.dirname(markerPath));
  if ((await haltMarkerRefusalOf(fs, markerPath, deploymentId)) !== "halt_marker_present") throw new Error("the halt marker could not be verified after writing");
}

/** 停止の印の一時ファイルを、新しい名前で作り直す回数の上限。 */
const HALT_MARKER_TEMP_ATTEMPTS = 3;

/**
 * 停止の印があるか（起動と初期化の前に読む）。無ければ `undefined`。在れば拒否の理由: この配備の正準の印なら `halt_marker_present`、それ以外
 * （普通のファイルでない・読めない・正準の形でない・別の配備の印）は `halt_marker_unreadable`。どちらでも起動しない（読めない印を「無い」と読まない）。
 */
async function haltMarkerRefusalOf(fs: DurableFs, markerPath: string, deploymentId: string): Promise<"halt_marker_present" | "halt_marker_unreadable" | undefined> {
  const stat = await fs.lstat(markerPath);
  if (stat === undefined) return undefined;
  try {
    // 普通のファイルでない名前（ディレクトリ・symlink など）は、`readRegularFile` が `not_file` で返す。
    const bytes = await readRegularFile(fs, markerPath, stat);
    if (bytes === "missing" || bytes === "not_file") return "halt_marker_unreadable";
    const marker = haltMarkerOfText(bytes.toString("utf8"));
    return marker !== undefined && marker.deploymentId === deploymentId ? "halt_marker_present" : "halt_marker_unreadable";
  } catch {
    return "halt_marker_unreadable";
  }
}

const HALT_MARKER_DETAIL: Readonly<Record<"halt_marker_present" | "halt_marker_unreadable", string>> = Object.freeze({
  halt_marker_present:
    "a halt marker exists next to the checkpoint: an evidence assumption broke (the halt row may or may not be in the journal). The Router does not start until an operator verifies the deployment, records the release and removes the marker",
  halt_marker_unreadable: "something exists at the halt marker name next to the checkpoint but it is not this deployment's canonical halt marker; the Router does not start until an operator inspects it",
});

/** 進み具合の控えの今の所（同期が済んだ行まで）と、次の行の同期。追記の列の中でだけ呼ぶ（行は 1 つずつ進む）。 */
class CheckpointWriter {
  readonly #fs: DurableFs;
  readonly #path: string;
  readonly #deploymentId: string;
  readonly #protect: readonly DurableStat[];
  #seq: number;
  #digest: string;

  /** `protect` は lock と journal の同一性（控えの置き換えの度に、控えの名前がそのどれも指さないことを確かめる）。 */
  constructor(fs: DurableFs, checkpointPath: string, deploymentId: string, seq: number, digest: string, protect: readonly DurableStat[]) {
    this.#fs = fs;
    this.#path = checkpointPath;
    this.#deploymentId = deploymentId;
    this.#protect = protect;
    this.#seq = seq;
    this.#digest = digest;
  }

  get synced(): JournalCheckpoint {
    return Object.freeze({ v: 1, deploymentId: this.#deploymentId, seq: this.#seq, digest: this.#digest });
  }

  /** `line` は durable になった `seq` の行（改行を含まない）。控えを同期してから、今の所を進める。 */
  async advance(seq: number, line: string): Promise<void> {
    const digest = chainDigestNext(this.#digest, line);
    await writeCheckpointDurably(this.#fs, this.#path, Object.freeze({ v: 1, deploymentId: this.#deploymentId, seq, digest }), this.#protect);
    this.#seq = seq;
    this.#digest = digest;
  }
}

/**
 * 印のある journal の追記の失敗の種類（どちらも「行は durable かもしれない」）: `row_write_failed`（行の書き込みか fd の fsync が失敗。行の一部か全部が
 * 残っているかもしれない）、`checkpoint_sync_failed`（行は durable、控えは前の行のまま）。どちらの後も writer は続けない。
 */
export type MarkedAppendFailure = "row_write_failed" | "checkpoint_sync_failed";

/** 印のある journal の形の名前（`MainnetJournal.format`。store などが testnet の journal と見分ける）。 */
export const MARKED_JOURNAL_FORMAT = "marked-v1";

/** 印のある journal。`append` は「行を同期 → 控えを同期」が済んでから返る。 */
export interface MainnetJournal extends Journal {
  /** 印のある journal の見分け（testnet の journal は持たない。`isMainnetJournal`）。 */
  readonly format: typeof MARKED_JOURNAL_FORMAT;
  readonly header: JournalHeader;
  /** 起動時の控えの照合の結果（`equal`、または journal が控えより長く、控えを進めて続けた `ahead`）。 */
  readonly startup: "equal" | "ahead";
  /** 控えに同期が済んだ所（追記が返った最後の行）。 */
  syncedCheckpoint(): JournalCheckpoint;
  /** 追記の失敗の種類（失敗が無ければ `undefined`）。`undefined` でなければ、最後の追記の行は durable かもしれない。 */
  appendFailure(): MarkedAppendFailure | undefined;
  /** 書く前の行の写しを作る（書かない）。store は、この写しで遷移を作り、同じ写しを `appendPrepared` で書く。 */
  prepareRow(entry: JournalAppend): PreparedRow;
  /** `prepareRow` の写しのバイト列を書く（間に別の行が書かれていれば、1 バイトも書かずに拒む）。 */
  appendPrepared(prepared: PreparedRow): Promise<void>;
  /**
   * 停止の印（`haltMarkerPathOf`）を durable に書く。前提の崩れを見た時に、store が、止める行の追記より先に呼ぶ（行が書けた後も印は残る。journal の
   * 追記が使えなくなった後でも書ける: 別のファイル）。印が在る間、次の起動は拒まれる。消す口は持たない。投げたら、印が残ったかは分からない。
   */
  writeHaltMarker(cause: HaltMarkerCause): Promise<void>;
}

/** 印のある journal か（`openMainnetJournal` が開いたものだけが真）。 */
export function isMainnetJournal(journal: Journal): journal is MainnetJournal {
  return journal instanceof FileMainnetJournal;
}

class FileMainnetJournal extends FileJournal implements MainnetJournal {
  readonly format = MARKED_JOURNAL_FORMAT;
  readonly header: JournalHeader;
  readonly startup: "equal" | "ahead";
  readonly #checkpoint: CheckpointWriter;
  readonly #failure: { value: MarkedAppendFailure | undefined };
  readonly #writeHaltMarker: (cause: HaltMarkerCause) => Promise<void>;

  constructor(
    sink: RowSink,
    lock: FileHandle,
    records: JournalRecord[],
    checkpoint: CheckpointWriter,
    header: JournalHeader,
    startup: "equal" | "ahead",
    writeHaltMarker: (cause: HaltMarkerCause) => Promise<void>,
  ) {
    const failure: { value: MarkedAppendFailure | undefined } = { value: undefined };
    super(sink, lock, records, {
      checkpoint,
      onFailure: (kind) => {
        failure.value ??= kind;
      },
    });
    this.#failure = failure;
    this.header = header;
    this.startup = startup;
    this.#checkpoint = checkpoint;
    this.#writeHaltMarker = writeHaltMarker;
  }

  writeHaltMarker(cause: HaltMarkerCause): Promise<void> {
    return this.#writeHaltMarker(cause);
  }

  syncedCheckpoint(): JournalCheckpoint {
    return this.#checkpoint.synced;
  }

  appendFailure(): MarkedAppendFailure | undefined {
    return this.#failure.value;
  }
}

export interface OpenMainnetJournalOptions {
  readonly journalPath: string;
  /** 進み具合の控え（journal とは別のパス。設定で与える）。 */
  readonly checkpointPath: string;
  /** 見出しが持つべき値（設定の検査を通った構成から `mainnetJournalIdentityOf` で作る）。 */
  readonly expect: JournalIdentity;
  /** Router が管理するディレクトリ（`resolvedMainnetManagedStorageOf` の解決した一覧）。journal・控え・lock はこの中に置かない。 */
  readonly managedStorage: readonly ManagedStorage[];
  /** 試験だけ: ファイルの操作の差し替え。 */
  readonly fsForTest?: DurableFs;
  /**
   * 行の中身の検査（store の 1 行の遷移の再生。タスク P-T4b）。行の再生の直後、控えの照合と回復の書き込み（`ahead` の控えを進める）の**前**に呼ぶ。
   * 投げたら、journal と控えに 1 バイトも書かずに拒む。本番の道は `openCheckedMainnetJournal`（store）だけを使い、必ず渡す。渡さずに開くのは、
   * journal の形だけを扱う低い層（初期化の道具・journal の形の試験）だけ。`IntentStore.load` は `openCheckedMainnetJournal` が開いた journal
   * だけを受ける（ここに何かの callback を渡しても、その代わりにはならない）。
   */
  readonly beforeRecovery?: (records: readonly JournalRecord[]) => void;
}

/** 見出しの行の時刻の欄を除いた値の検査に使う、形だけの時刻。 */
const IDENTITY_CHECK_AT = "1970-01-01T00:00:00.000Z";

/** 期待する見出しの値を写して固定する（呼ぶ側の object を後から変えられても、照合は開いた時の値）。形が違えば `undefined`。 */
function identitySnapshotOf(identity: JournalIdentity): JournalIdentity | undefined {
  const snapshot = { deploymentId: identity.deploymentId, environment: identity.environment, network: identity.network, asset: identity.asset };
  const header = journalHeaderOf({ journal_feature: { name: JOURNAL_FEATURE_NAME, v: JOURNAL_FEATURE_VERSION }, ...snapshot, at: IDENTITY_CHECK_AT });
  return header === undefined ? undefined : Object.freeze(snapshot);
}

/** 1 行目が見出しでない時の区別: 今の形の記録の行（testnet の journal）か、それ以外か。 */
function headerRefusalOf(firstLine: string): MainnetJournalRefusal {
  try {
    validateRecord(JSON.parse(firstLine), 0);
    return "header_missing";
  } catch {
    return "header_invalid";
  }
}

/**
 * 印のある journal を開く唯一の関数。順:
 * 1. 期待する値とパスの検査（字面）→ 2. journal が普通のファイルとして在ること（無ければ lock も作らずに拒む）→ 3. 解決した親のディレクトリでの重なり・
 * 控えが普通のファイルとして在ること・journal と控えが同じファイルでないこと（以後のパスは全て解決したもの）→ 4. 排他の lock と、lock のファイルが journal・控えの
 * どちらでもないこと → 5. 作らずに、symlink を辿らずに開く（`O_RDWR|O_APPEND|O_NOFOLLOW`）
 * と fd の同一性 → 6. 空でないこと → 7. 1 行目が正準の見出しで、配備の id・種別・network・資産が期待と同じ → 8. 2 行目からの再生（今の検査 + 印のある
 * journal の行の検査 + 正準の形 + 連鎖の digest。書きかけの末尾は今の journal と同じく `truncated_tail` で拒む）→ 9. 控えの照合（`compareCheckpoint`）:
 * `equal`・`ahead` だけ続ける → 10. journal の fd を fsync、journal と控えのディレクトリを fsync → 11. `ahead` なら控えを進める（置き換えの度に、控えの名前が
 * lock・journal のファイルを指さないことを確かめる）。
 * 拒否では lock と fd を返し（fd を閉じるのに失敗しても lock は返す）、journal と控えに 1 バイトも書かない。
 */
export async function openMainnetJournal(options: OpenMainnetJournalOptions): Promise<MainnetJournal> {
  return (await openMarkedJournal(options, false)).journal;
}

/**
 * `openMainnetJournal` の本体。`releasing` は停止の解除の道具（`releaseMainnetDeploymentHalt`）だけが真で渡す（この module の外からは呼べない）:
 * この配備の正準の停止の印が在っても開き、印の中身を返す。読めない印・別の配備の印は、どちらでも拒む。
 */
async function openMarkedJournal(options: OpenMainnetJournalOptions, releasing: boolean): Promise<{ readonly journal: FileMainnetJournal; readonly marker: HaltMarker | undefined; readonly markerPath: string }> {
  const fs = options.fsForTest ?? nodeDurableFs;
  const expected = identitySnapshotOf(options.expect);
  if (expected === undefined) throw new MainnetJournalRefusedError("identity_invalid", "the expected deployment identity is malformed");
  const pathsProblem = mainnetJournalPathsProblemOf(options.journalPath, options.checkpointPath);
  if (pathsProblem !== undefined) throw new MainnetJournalRefusedError("paths_invalid", pathsProblem);

  const journalMissing = (): MainnetJournalRefusedError => new MainnetJournalRefusedError("journal_missing", "the journal does not exist (initialise it with tools/journal-init.ts)");
  const journalNotFile = (): MainnetJournalRefusedError => new MainnetJournalRefusedError("journal_not_file", "the journal path is not a regular file (symlinks are refused)");
  const checkpointMissing = (): MainnetJournalRefusedError => new MainnetJournalRefusedError("checkpoint_missing", "the progress checkpoint does not exist");
  const checkpointNotFile = (): MainnetJournalRefusedError => new MainnetJournalRefusedError("checkpoint_not_file", "the progress checkpoint path is not a regular file (symlinks are refused)");

  // journal と控えは普通のファイルだけ（symlink は辿らない: lstat）。解決した親のディレクトリで重なりを照らし、同じファイル（dev・ino）の別名も拒む。
  // 別々のディレクトリにある hard link の別名（別の journal のパスが同じファイルを指し、別の lock を取る）はここでは見えない: 置き場所を分けるのは運用者の責任。
  const configuredJournal = await fs.lstat(options.journalPath);
  if (configuredJournal === undefined) throw journalMissing();
  if (configuredJournal.kind !== "file") throw journalNotFile();
  const resolved = await resolvedPathsOf(fs, options.journalPath, options.checkpointPath);
  if (resolved === "missing") throw checkpointMissing();
  if (resolved === "not_directory") throw new MainnetJournalRefusedError("paths_invalid", "the journal and checkpoint parents must be directories");
  if (resolved === "overlap") throw new MainnetJournalRefusedError("paths_invalid", "the journal, its lock and the checkpoint resolve to overlapping paths");
  // ここから先の操作は全て、解決したパス（解決した親 + 設定の名前）で行う。
  const journalPath = resolved.journal;
  const checkpointPath = resolved.checkpoint;
  // 管理されるディレクトリの中には置かない（lock を取る前・回復の前に。実際のディレクトリの同一性で）。
  const managedConflict = await managedStorageConflictOf(fs, [journalPath, checkpointPath, resolved.lock, resolved.haltMarker], options.managedStorage);
  if (managedConflict !== undefined) throw new MainnetJournalRefusedError("paths_invalid", managedStorageMessageOf(managedConflict));
  const journalStat = await fs.lstat(journalPath);
  if (journalStat === undefined) throw journalMissing();
  if (journalStat.kind !== "file") throw journalNotFile();
  const checkpointStat = await fs.lstat(checkpointPath);
  if (checkpointStat === undefined) throw checkpointMissing();
  if (checkpointStat.kind !== "file") throw checkpointNotFile();
  if (sameFile(journalStat, checkpointStat)) throw new MainnetJournalRefusedError("paths_invalid", "the journal and the checkpoint are the same file");

  const lock = await fs.lock(resolved.lock);
  let handle: FileHandle | undefined;
  try {
    // 名前では決められない別名（大文字と小文字を区別しないファイルシステムの `JOURNAL.LOCK` など）: 取った lock のファイルが journal か控えそのものなら拒む
    // （控えの置き換えが lock のファイルを差し替え、別の Router が新しいファイルで lock を取れてしまう）。追記・回復の前に確かめる。
    const lockStat = await fs.fstat(lock);
    if (sameFile(lockStat, journalStat) || sameFile(lockStat, checkpointStat)) throw new MainnetJournalRefusedError("paths_invalid", "the journal lock file is the journal or the checkpoint");
    // 停止の印が在れば起動しない（lock の中で読む: 動いている Router が印を書くのは lock を持っている間だけ。journal を開く前・回復の書き込みの前）。
    // 前提の崩れを見たのに止める行を書けなかった配備は、起動時の検査が通っても、崩れが無かったことにはならない（解くのは運用者だけ。記録 §4）。
    const haltMarker = await haltMarkerRefusalOf(fs, resolved.haltMarker, expected.deploymentId);
    if (haltMarker !== undefined && !(releasing && haltMarker === "halt_marker_present")) throw new MainnetJournalRefusedError(haltMarker, HALT_MARKER_DETAIL[haltMarker]);
    // 解除の道具だけ: 正準の印の中身（書いた時刻）を読む（同じ読み方。読めなければ拒む）。
    let marker: HaltMarker | undefined;
    if (haltMarker === "halt_marker_present") {
      const markerStat = await fs.lstat(resolved.haltMarker);
      const markerBytes = markerStat === undefined ? "missing" : await readRegularFile(fs, resolved.haltMarker, markerStat);
      marker = typeof markerBytes === "string" ? undefined : haltMarkerOfText(markerBytes.toString("utf8"));
      if (marker === undefined || marker.deploymentId !== expected.deploymentId) throw new MainnetJournalRefusedError("halt_marker_unreadable", HALT_MARKER_DETAIL.halt_marker_unreadable);
    }
    try {
      // 作らずに開く（`O_CREAT` なし、symlink は辿らない）。lstat の後に消えていたら同じ拒否。
      handle = await fs.open(journalPath, "append");
    } catch (error) {
      if (isNotFound(error)) throw journalMissing();
      if (isSymlinkLoop(error)) throw journalNotFile();
      throw error;
    }
    // 開いた fd が lstat で見たファイルと同じ（間に差し替えられていない）。
    const opened = await fs.fstat(handle);
    if (opened.kind !== "file" || !sameFile(opened, journalStat)) throw journalNotFile();
    const buffer = await fs.read(handle);
    if (buffer.length === 0) throw new MainnetJournalRefusedError("journal_empty", "the journal is empty");

    // 見出しの行（byte offset 0）。改行が無ければ書きかけ（今の journal の書きかけの末尾と同じ扱い）。
    const headerEnd = buffer.indexOf(NEWLINE);
    if (headerEnd === -1) throw new JournalCorruptError("truncated_tail", 0, "header line has no terminating newline");
    const headerText = buffer.toString("utf8", 0, headerEnd);
    // 正準の形だけ（`journalHeaderOfLine` が書く時の出力と文字列で照らす。欄は全て ASCII の決まった形なので、壊れた UTF-8 のバイトはここで落ちる）。
    const header = journalHeaderOfLine(headerText);
    if (header === undefined) {
      const reason = headerRefusalOf(headerText);
      throw new MainnetJournalRefusedError(reason, reason === "header_missing" ? "the first line is a journal row (a journal without the header line)" : "the first line is not the canonical header line");
    }
    if (header.deploymentId !== expected.deploymentId) throw new MainnetJournalRefusedError("header_wrong_deployment", "the header deploymentId differs from router.deploymentId");
    if (header.environment !== expected.environment) throw new MainnetJournalRefusedError("header_wrong_environment", "the header environment differs from the config");
    if (header.network !== expected.network) throw new MainnetJournalRefusedError("header_wrong_network", "the header network differs from the config");
    if (header.asset !== expected.asset) throw new MainnetJournalRefusedError("header_wrong_asset", "the header asset differs from the config");

    // 2 行目から（`seq` は 1 から）。破損の byte offset はファイルの先頭から数える。
    const chain: ReplayChain = { digests: [chainDigestOfHeader(headerText)] };
    const records = replay(buffer, headerEnd + 1, chain);
    // 行の中身の検査（回復の書き込みの前）。
    options.beforeRecovery?.(records);

    // 控えの照合（symlink を辿らずに開き、lstat で見たファイルと同じことを確かめて読む）。
    const checkpointBytes = await readRegularFile(fs, checkpointPath, checkpointStat);
    if (checkpointBytes === "missing") throw checkpointMissing();
    if (checkpointBytes === "not_file") throw checkpointNotFile();
    const checkpoint = checkpointOfBytes(checkpointBytes);
    if (checkpoint === undefined) throw new MainnetJournalRefusedError("checkpoint_malformed", "the progress checkpoint is not in the canonical form");
    const outcome = compareCheckpoint(checkpoint, header.deploymentId, records.length, (seq) => chain.digests[seq]);
    switch (outcome) {
      case "equal":
      case "ahead":
        break;
      case "missing":
        throw checkpointMissing();
      case "wrong_deployment":
        throw new MainnetJournalRefusedError("checkpoint_wrong_deployment", "the progress checkpoint belongs to another deployment");
      case "journal_shorter":
        throw new MainnetJournalRefusedError("checkpoint_journal_shorter", "the journal has fewer rows than the progress checkpoint (truncated at a line boundary?)");
      case "digest_mismatch":
        throw new MainnetJournalRefusedError("checkpoint_digest_mismatch", "the journal chain digest at the checkpoint seq differs from the progress checkpoint");
    }
    const lastSeq = records.length;
    const lastDigest = chain.digests[lastSeq]!;
    // 古い控えの一時ファイルは消さない（名前の形だけでは持ち主が分からない。`writeTempDurably`）。
    // 起動の度に（`equal` でも）: 読んだ journal のバイト列を durable にし（落ちる前の書き込みが OS の cache にだけ残っているかもしれない）、
    // 両方のディレクトリを fsync する（途中で止まった初期化の link・控えの rename の名前を永続させる）。
    // 控えを進める（`ahead`）のは、この後だけ（控えが journal より先に durable にならない）。
    const journalHandle = handle;
    await fs.fsyncFile(journalHandle);
    await fs.fsyncDir(path.dirname(journalPath));
    await fs.fsyncDir(path.dirname(checkpointPath));
    const protect = [lockStat, journalStat];
    if (outcome === "ahead") {
      // 同期の間に落ちた正常な場合（行は durable、控えは前の行）。控えを journal の最後の行まで進めてから続ける。
      await writeCheckpointDurably(fs, checkpointPath, Object.freeze({ v: 1, deploymentId: header.deploymentId, seq: lastSeq, digest: lastDigest }), protect);
    }
    const writer = new CheckpointWriter(fs, checkpointPath, header.deploymentId, lastSeq, lastDigest, protect);
    const sink: RowSink = {
      async writeRow(line) {
        await fs.write(journalHandle, line);
        await fs.fsyncFile(journalHandle);
      },
      close: () => fs.close(journalHandle),
    };
    return { journal: new FileMainnetJournal(sink, lock, records, writer, header, outcome, (cause) => writeHaltMarkerDurably(fs, resolved.haltMarker, header.deploymentId, cause)), marker, markerPath: resolved.haltMarker };
  } catch (error) {
    try {
      if (handle !== undefined) await fs.close(handle);
    } catch {
      // 投げ直すのは拒否の理由（fd を閉じる失敗では置き換えない）。
    } finally {
      // fd を閉じるのに失敗しても、lock は返す。
      await lock.close();
    }
    throw error;
  }
}

/** 停止の解除の道具の拒否（固定の語。値・パスを含めない）。 */
export type HaltReleaseRefusal =
  /** 解除の行の前に要る、停止の行の中身（崩れ方と、崩れを見た block）が無い・形が違う。 */
  | "halt_details_required"
  /** 行の中身の検査（store の 1 行の遷移）が、書こうとした行を受けない。 */
  | "row_refused"
  /** 確定した anchor で、実装を確かめられなかった（読めない・違う）。 */
  | "implementation_unverified"
  /** 理由の文が空・長すぎる・改行を含む。 */
  | "reason_invalid";

export class HaltReleaseRefusedError extends Error {
  readonly code = "halt_release_refused";
  readonly reason: HaltReleaseRefusal;
  constructor(reason: HaltReleaseRefusal, detail: string) {
    super(`halt release refused (${reason}): ${detail}`);
    this.name = "HaltReleaseRefusedError";
    this.reason = reason;
  }
}

export interface ReleaseDeploymentHaltOptions extends Omit<OpenMainnetJournalOptions, "beforeRecovery"> {
  /** 行の中身の検査（store の 1 行の遷移の再生: `IntentStore.replayMarked`）。開いた時の行と、書こうとする行を足した列の両方に掛ける。投げたら書かない。 */
  readonly checkRows: (records: readonly JournalRecord[]) => void;
  /**
   * 確定した anchor での実装の確かめ（読み手の `readImplementation({anchor: "finalized"})`）。確かめた anchor を返す。確かめられなければ `undefined`。
   * 実行ごとに 1 回、lock の中で、行を書く前・印を消す前に呼ぶ（前の実行の結果を使わない。消し損ねた印だけを消す実行でも呼ぶ）。
   */
  readonly verifyImplementation: () => Promise<{ readonly number: bigint; readonly hash: string } | undefined>;
  /** 今の設定の、承認した実装（小文字の hex）。 */
  readonly expectedImplementation: string;
  /** 運用者の理由（1 行、1〜200 文字）。 */
  readonly reason: string;
  /**
   * 停止の行が効いていない時（印だけ・`halt_unrecorded`）に書く停止の行の中身。運用者が調べた崩れ方と、崩れを見た block（道具は作らない: 行の
   * `block` は「崩れを見た block」。分からない値を道具が埋めない）。停止の行が効いている時は使わない。
   */
  readonly recordedHalt?: { readonly cause: string; readonly block: { readonly number: string; readonly hash: string }; readonly observedImplementation?: string };
}

export type ReleaseDeploymentHaltResult =
  /** 解除した（`haltedRowWritten`: この実行が停止の行も書いた）。印が在れば消した。 */
  | { readonly kind: "released"; readonly haltSeq: number; readonly releaseSeq: number; readonly haltedRowWritten: boolean; readonly markerRemoved: boolean; readonly verifiedAt: { readonly number: string; readonly hash: string } }
  /** 解くものが無い（印が無く、停止の行も、記録の欠けた停止も無い）。何も書かない。 */
  | { readonly kind: "nothing_to_release" };

/**
 * 配備の停止を解く（運用者の道具だけが呼ぶ。記録 §4・タスク P-T5c）。開いた journal は返さない（Router の組み立てが、印のある時に開く口として
 * 使えない: 結果の値だけを返し、journal と lock は返る前に閉じる）。順:
 * 1. Router と同じ検査で開く（パス・lock・見出し・行の再生・控えの照合。`ahead` なら控えを進める）。lock が取れなければ（Router が動いている）投げる。
 *    停止の印は、この配備の正準の印だけを受ける（読めない・別の配備の印は拒む）。行の中身は `checkRows` で確かめる。
 * 2. 行から停止の状態を決める: 効いている停止の行（`haltSeq`）、記録の欠けた停止（`markedUnrecordedHaltOf`）、印が在るか。
 * 3. 何も無ければ `nothing_to_release`（何も書かない）。
 * 4. 確定した anchor で実装を確かめる（`verifyImplementation`）。通らなければ何も書かずに拒む。
 * 5. 停止の行が効いておらず、解く停止がある（印が在る・記録が欠けた）時: `recordedHalt` から停止の行を作り、`checkRows` を通し、追記する
 *    （行の fsync → 控えの同期まで）。無ければ拒む。停止の行の崩れ方と block は、運用者が示した値だけ（印の原因は行の崩れ方の値ではなく、
 *    確かめた anchor は崩れを見た block ではない: 道具は埋めない）。
 * 6. 解除の行 `{haltSeq, reason, expectedImplementation, verifiedAt}` を、`checkRows` を通して追記する（行の fsync → 控えの同期まで）。
 * 7. その後でだけ、印を消し（在れば）、ディレクトリを fsync する。印が消えた時には、解除の行と控えが durable。
 * 8. journal と lock を閉じる。
 * 途中で落ちた後のもう 1 度の実行（同じ引数）: 停止の行だけが残った → 6 から。解除の行まで残り印が残った（控えが遅れていても、開く時に進める）→
 * 印は自分の組を持つので、停止の行と解除の行をもう 1 組書いてから消す（余分な組が 1 つ残る。害は無い）。どの時点でも、印が消えていれば
 * 解除の行は durable。もう 1 度の実行は、解けて印の無い状態で終わる。
 */
export async function releaseMainnetDeploymentHalt(options: ReleaseDeploymentHaltOptions): Promise<ReleaseDeploymentHaltResult> {
  if (typeof options.reason !== "string" || options.reason.trim() === "" || options.reason.length > 200 || /[\r\n]/.test(options.reason)) {
    throw new HaltReleaseRefusedError("reason_invalid", "the reason must be one line of 1 to 200 characters");
  }
  const fs = options.fsForTest ?? nodeDurableFs;
  const { journal, marker, markerPath } = await openMarkedJournal({ ...options, beforeRecovery: (records) => options.checkRows(records) }, true);
  try {
    const records = journal.records;
    let halt: DeploymentHaltState = DEPLOYMENT_NOT_HALTED;
    for (const record of records) {
      if (record.paymentId !== DEPLOYMENT_ROW_ID) continue;
      const next = applyDeploymentRow(halt, record);
      // 再生（`checkRows`）が受けた列なので起きないはず: 起きたら書かない。
      if (next === "invalid") throw new HaltReleaseRefusedError("row_refused", "the journal's deployment rows do not replay");
      halt = next;
    }
    const unrecorded = markedUnrecordedHaltOf(records);
    // 始めた時に在る印は、必ず自分の停止と解除の組を持つ（印の時刻では見分けない: 時計が戻る・同じ時刻の印を「前の実行の消し損ね」と読み、新しい
    // 崩れを行に残さずに消してしまう）。停止の行が効いていれば、その行が印の停止。効いていなければ（解除の後の新しい崩れ・前の実行が解除の行の後、
    // 印を消す前に落ちた、のどちらでも）新しい停止の行を書く。後者の代価は、余分な停止と解除の組が 1 つ残るだけ（害は無い）。
    const needsHaltRow = halt.halted === undefined && (unrecorded || marker !== undefined);
    if (marker === undefined && halt.halted === undefined && !unrecorded) return { kind: "nothing_to_release" };

    const verified = await options.verifyImplementation();
    if (verified === undefined) throw new HaltReleaseRefusedError("implementation_unverified", "the implementation could not be verified at a finalized anchor");
    const verifiedAt = { number: verified.number.toString(), hash: verified.hash };

    const appendChecked = async (event: string, patch: Record<string, unknown>): Promise<number> => {
      const prepared = journal.prepareRow({ paymentId: DEPLOYMENT_ROW_ID, event, patch });
      try {
        options.checkRows([...journal.records, prepared.record]);
      } catch {
        throw new HaltReleaseRefusedError("row_refused", `the ${event} row does not pass the row check`);
      }
      await journal.appendPrepared(prepared);
      return prepared.record.seq;
    };

    let haltSeq = halt.halted;
    let haltedRowWritten = false;
    if (needsHaltRow) {
      const given = options.recordedHalt;
      const patch: Record<string, unknown> | undefined =
        given === undefined
          ? undefined
          : {
              reason: "source_evidence_assumption",
              cause: given.cause,
              block: { number: given.block.number, hash: given.block.hash },
              expectedImplementation: options.expectedImplementation,
              ...(given.observedImplementation === undefined ? {} : { observedImplementation: given.observedImplementation }),
            };
      if (patch === undefined || deploymentHaltOf(patch) === undefined) throw new HaltReleaseRefusedError("halt_details_required", "no halt row is in effect: give the cause and the block where the assumption broke");
      haltSeq = await appendChecked(DEPLOYMENT_HALTED_EVENT, patch);
      haltedRowWritten = true;
    }
    // ここに来た時は、停止の行が効いている（元から、またはこの実行が書いた）。
    if (haltSeq === undefined) throw new HaltReleaseRefusedError("row_refused", "no halt row is in effect");
    const releasePatch = { haltSeq, reason: options.reason, expectedImplementation: options.expectedImplementation, verifiedAt };
    if (deploymentHaltReleaseOf(releasePatch) === undefined) throw new HaltReleaseRefusedError("row_refused", "the release row is malformed");
    const releaseSeq = await appendChecked(DEPLOYMENT_HALT_RELEASED_EVENT, releasePatch);
    // ここまでで、解除の行は行の fsync と控えの同期まで済んでいる（`appendPrepared` が返った）。その後でだけ、印を消す。
    let markerRemoved = false;
    if (marker !== undefined) {
      await fs.unlink(markerPath);
      await fs.fsyncDir(path.dirname(markerPath));
      markerRemoved = true;
    }
    return { kind: "released", haltSeq, releaseSeq, haltedRowWritten, markerRemoved, verifiedAt };
  } finally {
    await journal.close();
  }
}

/**
 * 新しい印のある journal（見出しの行だけ）と、最初の控え（`seq` 0）を作る（初期化の道具だけが呼ぶ。Router は呼ばない）。
 * 既にあるものは上書きしない（journal・控えのどちらかの名前があれば、何も書かずに拒む）。順: 控え → journal（journal の名前が現れた時には、
 * 対の控えが既に durable）。途中で落ちると、控えだけが残る（起動は `journal_missing` で拒み、もう一度の初期化は控えがあるので拒む: 運用者が確かめて消す。
 * 拒否の文が案内する）。控えを作った後に journal の名前を別の誰かが作っていたら、この実行が作った控え（同じファイルで書いたバイト列のまま）だけを消す。
 */
export async function initMainnetJournalFiles(options: {
  readonly journalPath: string;
  readonly checkpointPath: string;
  readonly identity: JournalIdentity;
  readonly at: string;
  /** Router が管理するディレクトリ（`resolvedMainnetManagedStorageOf` の解決した一覧）。この中には作らない。 */
  readonly managedStorage: readonly ManagedStorage[];
  readonly fs?: DurableFs;
}): Promise<{ readonly header: JournalHeader; readonly checkpoint: JournalCheckpoint }> {
  const fs = options.fs ?? nodeDurableFs;
  const pathsProblem = mainnetJournalPathsProblemOf(options.journalPath, options.checkpointPath);
  if (pathsProblem !== undefined) throw new MainnetJournalRefusedError("paths_invalid", pathsProblem);
  // 見出しは、検査した値の写し（`journalHeaderOf` が新しい凍結した object を作る）。
  const { deploymentId, environment, network, asset } = options.identity;
  const header = journalHeaderOf({ journal_feature: { name: JOURNAL_FEATURE_NAME, v: JOURNAL_FEATURE_VERSION }, deploymentId, environment, network, asset, at: options.at });
  if (header === undefined) throw new MainnetJournalRefusedError("identity_invalid", "the deployment identity or the header time is malformed");
  const headerLine = journalHeaderLine(header);
  const checkpoint: JournalCheckpoint = Object.freeze({ v: 1, deploymentId: header.deploymentId, seq: 0, digest: chainDigestOfHeader(headerLine) });
  const checkpointText = checkpointTextOf(checkpoint);
  // 実際の置き場所: 親は在るディレクトリ（作らない）、解決したパスで重ならない。
  const resolved = await resolvedPathsOf(fs, options.journalPath, options.checkpointPath);
  if (resolved === "missing" || resolved === "not_directory") throw new MainnetJournalRefusedError("paths_invalid", "the journal and checkpoint parents must be existing directories (they are not created)");
  if (resolved === "overlap") throw new MainnetJournalRefusedError("paths_invalid", "the journal, its lock and the checkpoint resolve to overlapping paths");
  // ここから先の操作は全て、解決したパスで行う。
  const journalPath = resolved.journal;
  const checkpointPath = resolved.checkpoint;
  // 管理されるディレクトリの中には作らない（何かを書く前に。実際のディレクトリの同一性で）。
  const managedConflict = await managedStorageConflictOf(fs, [journalPath, checkpointPath, resolved.lock, resolved.haltMarker], options.managedStorage);
  if (managedConflict !== undefined) throw new MainnetJournalRefusedError("paths_invalid", managedStorageMessageOf(managedConflict));
  // 停止の印が在る置き場所には作らない（印は、前の journal の配備が前提の崩れを見た印。止める行が書けたかは問わない。新しい journal で印を無かったことにしない）。形は見ない: 名前が在れば拒む。
  if ((await fs.lstat(resolved.haltMarker)) !== undefined) {
    throw new JournalInitRefusedError("halt_marker_exists", "a halt marker exists next to the checkpoint path (a previous journal's deployment observed a broken evidence assumption); nothing was written: an operator must resolve and remove it first");
  }
  if ((await fs.lstat(journalPath)) !== undefined) throw new JournalInitRefusedError("journal_exists", "a journal already exists at the journal path");
  if ((await fs.lstat(checkpointPath)) !== undefined) throw new JournalInitRefusedError("checkpoint_exists", CHECKPOINT_WITHOUT_JOURNAL);
  // 検査の後に別の誰かが作っていても、link は上書きしない（`EEXIST` を同じ拒否にする）。
  let created: DurableStat;
  try {
    created = await createNewFileDurably(fs, checkpointPath, checkpointText);
  } catch (error) {
    if ((error as { code?: unknown }).code === "EEXIST") throw new JournalInitRefusedError("checkpoint_exists", "a progress checkpoint was created by someone else during initialisation (nothing was written)");
    throw error;
  }
  try {
    await createNewFileDurably(fs, journalPath, `${headerLine}\n`);
  } catch (error) {
    if ((error as { code?: unknown }).code !== "EEXIST") throw error;
    // journal の名前を別の誰かが先に作った: この実行が作った控え（同じファイルで、書いたバイト列のまま）だけを消す。
    const removed = await removeCreatedCheckpoint(fs, checkpointPath, created, checkpointText);
    throw new JournalInitRefusedError(
      "journal_exists",
      removed
        ? "a journal was created by someone else during initialisation; the checkpoint created by this run was removed"
        : "a journal was created by someone else during initialisation; the checkpoint created by this run could not be confirmed unchanged and was left in place: inspect the checkpoint path before retrying",
    );
  }
  return { header, checkpoint };
}

/**
 * 管理されるディレクトリとの重なりを、実際のディレクトリの同一性（dev・ino）で照らす（`managedStorageProblemOf` と同じ関係: 管理されるディレクトリが
 * journal・控え・lock のファイルそのものか、その親か祖先なら拒む）。symlink の別名・大文字と小文字を区別しないファイルシステムの別の綴りも、同じディレクトリ
 * として見える（関係は `isSameOrInsideLocation`。まだ無いディレクトリ・ファイルも、在る祖先と残りの名前で比べる）。`files` は解決したパス。重なった一覧の項目か `undefined`。
 */
async function managedStorageConflictOf(fs: DurableFs, files: readonly string[], managed: readonly ManagedStorage[]): Promise<ManagedStorage | undefined> {
  const fileLocations = await Promise.all(files.map((file) => locationOf(fs, file)));
  for (const storage of managed) {
    const dir = await locationOf(fs, storage.dir);
    if (fileLocations.some((file) => isSameOrInsideLocation(file, dir))) return storage;
  }
  return undefined;
}

/**
 * 管理されるディレクトリどうしの重なりを、実際のディレクトリで照らす（`managedStorageOverlapProblemOf` と同じ関係: 同じか、一方が他方の下）。
 * mainnet の形の起動で、どの部品も作る・消す前に呼ぶ。違反の文か `undefined`。
 */
export async function managedStorageCollisionOf(managed: readonly ManagedStorage[], fs: DurableFs = nodeDurableFs): Promise<string | undefined> {
  const locations = await Promise.all(managed.map((storage) => locationOf(fs, storage.dir)));
  for (const [index, a] of locations.entries()) {
    for (const [offset, b] of locations.slice(index + 1).entries()) {
      if (isSameOrInsideLocation(a, b) || isSameOrInsideLocation(b, a)) return managedStorageOverlapMessageOf(managed[index]!, managed[index + 1 + offset]!);
    }
  }
  return undefined;
}

/** ファイルのパスの親を `realpath` で解決したパス（解決した親 + 名前）。親がまだ無ければ `path.resolve` の字面のまま。 */
export async function resolvedParentPathOf(file: string, fs: DurableFs = nodeDurableFs): Promise<string> {
  try {
    return path.join(await fs.realpath(path.dirname(file)), path.basename(file));
  } catch (error) {
    if (isNotFound(error)) return path.resolve(file);
    throw error;
  }
}

/**
 * パスの実際の置き場所: 在る最も深い祖先（それ自身を含む）から根までの同一性（dev・ino）と、その下のまだ無い名前の並び。symlink・`..`・大文字と小文字を
 * 区別しないファイルシステムの別の綴りは、同一性で同じ場所になる。
 */
interface Location {
  readonly chain: readonly DurableStat[];
  readonly tail: readonly string[];
}

async function locationOf(fs: DurableFs, file: string): Promise<Location> {
  const tail: string[] = [];
  let existing = path.resolve(file);
  let real: string;
  for (;;) {
    try {
      real = await fs.realpath(existing);
      break;
    } catch (error) {
      if (!isNotFound(error) || path.dirname(existing) === existing) throw error;
      tail.unshift(path.basename(existing));
      existing = path.dirname(existing);
    }
  }
  const chain: DurableStat[] = [];
  for (let entry = real; ; entry = path.dirname(entry)) {
    const stat = await fs.lstat(entry);
    if (stat !== undefined) chain.push(stat);
    if (path.dirname(entry) === entry) break;
  }
  return { chain, tail };
}

/**
 * 実際の置き場所での関係（字面の `isSameOrInside` と同じ関係）: `entry` が `dir` そのものか、その下。`dir` が在れば、`entry` の祖先の同一性に `dir` が
 * あるか。`dir` がまだ無ければ、在る祖先が同じで、まだ無い名前の並びが `dir` の並びで始まるか（まだ無い名前は、作られた時に同じになりうるので大文字と
 * 小文字を区別せずに比べる: 厳しい方の読み）。
 */
function isSameOrInsideLocation(entry: Location, dir: Location): boolean {
  const anchor = dir.chain[0];
  if (anchor === undefined) return false;
  if (dir.tail.length === 0) return entry.chain.some((stat) => sameFile(stat, anchor));
  const entryAnchor = entry.chain[0];
  if (entryAnchor === undefined || !sameFile(entryAnchor, anchor) || entry.tail.length < dir.tail.length) return false;
  return dir.tail.every((name, index) => name.toLowerCase() === entry.tail[index]!.toLowerCase());
}

/** 控えだけがある時の案内（初期化が控えを作った後に止まったかもしれない）。値（パス）は出さない。 */
const CHECKPOINT_WITHOUT_JOURNAL =
  "a progress checkpoint already exists at the checkpoint path. If no journal exists, an earlier initialisation may have stopped after creating the checkpoint: confirm that no journal of this deployment exists anywhere, inspect the checkpoint file (its deploymentId and seq 0), and remove it before retrying";

/** 初期化が作った控えを消す（同じファイル・同じバイト列の時だけ。消したらディレクトリを fsync）。消したら true。 */
async function removeCreatedCheckpoint(fs: DurableFs, checkpointPath: string, created: DurableStat, text: string): Promise<boolean> {
  try {
    const now = await fs.lstat(checkpointPath);
    if (now === undefined || now.kind !== "file" || !sameFile(now, created)) return false;
    const bytes = await readRegularFile(fs, checkpointPath, created);
    if (!Buffer.isBuffer(bytes) || !sameBytes(text, bytes, 0, bytes.length)) return false;
    await fs.unlink(checkpointPath);
    await fs.fsyncDir(path.dirname(checkpointPath));
    return true;
  } catch {
    return false;
  }
}

/** 初期化の道具が上書きを拒んだ（何も書いていない）。 */
export class JournalInitRefusedError extends Error {
  readonly code = "journal_init_refused";
  readonly reason: "journal_exists" | "checkpoint_exists" | "halt_marker_exists";

  constructor(reason: "journal_exists" | "checkpoint_exists" | "halt_marker_exists", detail: string) {
    super(`journal init refused (${reason}): ${detail}`);
    this.name = "JournalInitRefusedError";
    this.reason = reason;
  }
}
