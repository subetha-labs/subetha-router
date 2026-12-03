/**
 * 署名の値の保管（`docs/credential-handover-design.md` §6・§8、要件 FR-H15）: 1 購入 1 ファイル `<paymentId>.json`（0600）を 0700 のディレクトリに置く。
 * 一時ファイルを排他作成 → 書く → fsync → rename → ディレクトリを fsync。枠はプロセス内の 1 つの状態で同期的に判定し、`recount` が済むまで受付を開かない。
 * 失敗の後に消せなかったファイル（一時ファイル・書きかけの `.json`）は覚えておき、消せるまでその購入の枠を返さない（残るファイルは上限の内に収まる）。
 * store・journal・HTTP には依存しない（core が駆動する）。値はエラーにもログにも出さない（エラーは固定の code だけ）。
 */

import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs";
import path from "node:path";

/** 値の上限（バイト。可視 ASCII と空白だけ）。 */
export const HANDOVER_MAX_HEADER_VALUE_BYTES = 3072;
/** ヘッダー名の上限（バイト。token）。 */
export const HANDOVER_MAX_HEADER_NAME_BYTES = 64;
/** JSON の鍵・区切り・`expiresAtMs` の数字の上限。 */
const JSON_OVERHEAD_BYTES = 256;
/**
 * 1 件の保管が占め得る上限。値の `"` と `\` は JSON で 2 バイトになるので値は 2 倍で見積もる（名前は token なので増えない）。
 */
export const HANDOVER_CREDENTIAL_ALLOWANCE_BYTES = 2 * HANDOVER_MAX_HEADER_VALUE_BYTES + HANDOVER_MAX_HEADER_NAME_BYTES + JSON_OVERHEAD_BYTES;

export type HandoverVaultErrorCode =
  | "vault_dir_unsafe"
  | "invalid_payment_id"
  | "invalid_credential"
  | "invalid_limits"
  | "not_reconciled"
  | "not_reserved"
  | "already_stored"
  | "write_failed"
  | "remove_failed"
  | "scan_failed";

/** 固定の code だけを持つ（値・パス・原因は載せない）。 */
export class HandoverVaultError extends Error {
  readonly code: HandoverVaultErrorCode;
  constructor(code: HandoverVaultErrorCode) {
    super(`handover vault: ${code}`);
    this.name = "HandoverVaultError";
    this.code = code;
  }
}

export interface StoredCredential {
  readonly headerName: string;
  readonly headerValue: string;
  readonly expiresAtMs: number;
}

export type VaultGetResult = { readonly ok: true; readonly credential: StoredCredential } | { readonly ok: false; readonly reason: "unavailable" | "corrupt" };

export type VaultFsOp = "open" | "write" | "fsync" | "rename" | "dirsync" | "read" | "unlink" | "readdir" | "stat";

export interface CreateHandoverVaultOptions {
  readonly dir: string;
  readonly maxStoredCredentials: number;
  readonly maxStoredBytes: number;
  /** ミリ秒の時計（試験で注入する）。 */
  readonly now?: () => number;
  /** **試験専用。** 各 fs 操作の直前に呼ばれ、例外を投げると I/O の失敗を再現できる。 */
  readonly fsHooksForTest?: { readonly before?: (op: VaultFsOp) => void };
}

export interface HandoverVault {
  readonly dir: string;
  /** 枠を取る（同期）。取れた・既に持っているなら `true`。照合前・上限超過は `false`。 */
  reserve(paymentId: string): boolean;
  /**
   * 未使用の予約を返す。保管済みには効かない（`remove` を使う）。書きかけの `.json`・一時ファイルが消せないときは枠を保って `false`
   * （もう一度呼べる。呼ばなくても、次の `reserve` が消し直し、消せたら枠を返す）。
   */
  release(paymentId: string): boolean;
  put(paymentId: string, credential: StoredCredential): { readonly headerSha256: string; readonly storedBytes: number };
  get(paymentId: string, expectedSha256: string): VaultGetResult;
  /** ファイル（残った一時ファイルを含む）を消し（ディレクトリを fsync）、枠を返す。無くても成功。消せなければ枠を保って投げる。 */
  remove(paymentId: string): void;
  /** 期限を過ぎた保管の paymentId（消すのは呼び出し側が `remove` で行い、その後に行を書く。§6.2）。 */
  dueIds(): string[];
  /** 起動時の掃除: 一時ファイルと規則外の名前を全部消し、`.json` の一覧と大きさを返す。 */
  scan(): Array<{ readonly paymentId: string; readonly bytes: number }>;
  /** `keepIds` に無いファイルを消し、残したファイルから件数とバイト数を数え直して受付を開く。 */
  recount(keepIds: Iterable<string>): { readonly count: number; readonly bytes: number };
  /** 試験と診断のための現在値。 */
  snapshot(): { readonly count: number; readonly bytes: number; readonly reconciled: boolean };
}

const PAYMENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const JSON_FILE = /^([A-Za-z0-9_-]{1,128})\.json$/;
const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]{1,64}$/;
const HEADER_VALUE = /^[\x20-\x7e]{1,3072}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function isValidCredential(value: unknown): value is StoredCredential {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 3 || !keys.includes("headerName") || !keys.includes("headerValue") || !keys.includes("expiresAtMs")) return false;
  const v = value as Record<string, unknown>;
  if (typeof v["headerName"] !== "string" || !HEADER_NAME.test(v["headerName"])) return false;
  if (typeof v["headerValue"] !== "string" || !HEADER_VALUE.test(v["headerValue"])) return false;
  return typeof v["expiresAtMs"] === "number" && Number.isSafeInteger(v["expiresAtMs"]) && v["expiresAtMs"] >= 0;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "ENOENT";
}

/** 0700 の実ディレクトリであることを確かめる（symlink は拒否。広い権限は直し、直せなければ拒否）。 */
function ensureDir(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    let stat = lstatSync(dir);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new HandoverVaultError("vault_dir_unsafe");
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new HandoverVaultError("vault_dir_unsafe");
    if ((stat.mode & 0o777) !== 0o700) {
      chmodSync(dir, 0o700);
      stat = lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory() || (stat.mode & 0o777) !== 0o700) throw new HandoverVaultError("vault_dir_unsafe");
    }
  } catch {
    throw new HandoverVaultError("vault_dir_unsafe");
  }
}

export function createHandoverVault(options: CreateHandoverVaultOptions): HandoverVault {
  const { dir, maxStoredCredentials, maxStoredBytes } = options;
  if (!Number.isSafeInteger(maxStoredCredentials) || maxStoredCredentials < 0 || !Number.isSafeInteger(maxStoredBytes) || maxStoredBytes < 0) {
    throw new HandoverVaultError("invalid_limits");
  }
  const now = options.now ?? Date.now;
  const before = options.fsHooksForTest?.before ?? ((): void => {});
  const allowance = HANDOVER_CREDENTIAL_ALLOWANCE_BYTES;
  ensureDir(dir);

  interface Entry {
    bytes: number;
    stored: boolean;
    /** put が失敗し、`.json` が残ったかもしれない。 */
    dirty: boolean;
    expiresAtMs: number | undefined;
  }
  const entries = new Map<string, Entry>();
  /** 消せたと確かめられていない一時ファイル（paymentId → パス）。残る間はその購入の枠（上限のまま）を返さない。 */
  const leftovers = new Map<string, Set<string>>();
  /** 返却・削除を頼まれたが掃除が済んでいない予約。`reserve` の頭で消し直し、消せたら枠を返す。 */
  const pendingRelease = new Set<string>();
  let count = 0;
  let bytes = 0;
  let reconciled = false;

  const checkId = (paymentId: string): void => {
    if (typeof paymentId !== "string" || !PAYMENT_ID.test(paymentId)) throw new HandoverVaultError("invalid_payment_id");
  };
  const jsonPath = (paymentId: string): string => path.join(dir, `${paymentId}.json`);
  const drop = (paymentId: string): void => {
    const entry = entries.get(paymentId);
    if (entry === undefined) return;
    entries.delete(paymentId);
    count -= 1;
    bytes -= entry.bytes;
  };
  const syncDir = (): void => {
    before("dirsync");
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };
  /** 無ければ成功。 */
  const unlinkIfPresent = (file: string): void => {
    try {
      before("unlink");
      unlinkSync(file);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  };
  /** その購入の残った一時ファイルを消し直す。全部消えた（無いと確かめた）ときだけ `true`。投げない。 */
  const cleanTemps = (paymentId: string): boolean => {
    const files = leftovers.get(paymentId);
    if (files === undefined) return true;
    for (const file of [...files]) {
      try {
        unlinkIfPresent(file);
        files.delete(file);
      } catch {
        // 残す。
      }
    }
    if (files.size > 0) return false;
    leftovers.delete(paymentId);
    return true;
  };
  /** 保管前の予約が残したもの（一時ファイル・書きかけの `.json`）を消す。消せたときだけ `true`。投げない。 */
  const settle = (paymentId: string, entry: Entry): boolean => {
    let clean = cleanTemps(paymentId);
    if (entry.dirty) {
      try {
        unlinkIfPresent(jsonPath(paymentId));
        syncDir();
        entry.dirty = false;
      } catch {
        clean = false;
      }
    }
    return clean;
  };
  /** 残った一時ファイルと、返却待ちの予約を消し直す（消せた返却待ちは枠を返す）。 */
  const sweep = (): void => {
    for (const paymentId of [...leftovers.keys()]) cleanTemps(paymentId);
    for (const paymentId of [...pendingRelease]) {
      const entry = entries.get(paymentId);
      if (entry !== undefined && !entry.stored && !settle(paymentId, entry)) continue;
      pendingRelease.delete(paymentId);
      // 保管済みになったものは返さない（`remove` を使う）。
      if (entry !== undefined && !entry.stored) drop(paymentId);
    }
  };
  /** 上限つきで読む。上限を超える・通常ファイルでない → `"oversized"`。 */
  const readBounded = (file: string): Buffer | "missing" | "oversized" | "error" => {
    let fd: number;
    try {
      before("open");
      fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      return isMissing(error) ? "missing" : "error";
    }
    try {
      before("stat");
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > allowance) return "oversized";
      const buffer = Buffer.alloc(allowance + 1);
      let length = 0;
      for (;;) {
        before("read");
        const n = readSync(fd, buffer, length, buffer.length - length, null);
        if (n === 0) break;
        length += n;
        if (length > allowance) return "oversized";
      }
      return buffer.subarray(0, length);
    } catch {
      return "error";
    } finally {
      closeSync(fd);
    }
  };
  const parse = (data: Buffer): StoredCredential | undefined => {
    let value: unknown;
    try {
      value = JSON.parse(data.toString("utf8"));
    } catch {
      return undefined;
    }
    return isValidCredential(value) ? value : undefined;
  };

  const scan = (): Array<{ paymentId: string; bytes: number }> => {
    try {
      before("readdir");
      const found: Array<{ paymentId: string; bytes: number }> = [];
      let removed = false;
      for (const name of readdirSync(dir).sort()) {
        const full = path.join(dir, name);
        const match = JSON_FILE.exec(name);
        if (match !== null) {
          before("stat");
          const stat = lstatSync(full);
          if (stat.isFile()) {
            found.push({ paymentId: match[1]!, bytes: stat.size });
            continue;
          }
        }
        // 一時ファイル・規則外の名前・通常ファイルでないもの。
        before("unlink");
        rmSync(full, { recursive: true, force: true });
        removed = true;
      }
      if (removed) syncDir();
      // 一時ファイルは全部消えた。
      leftovers.clear();
      return found;
    } catch {
      throw new HandoverVaultError("scan_failed");
    }
  };

  return {
    dir,

    reserve(paymentId) {
      checkId(paymentId);
      if (!reconciled) return false;
      if (leftovers.size > 0 || pendingRelease.size > 0) sweep();
      if (entries.has(paymentId)) {
        // 返却待ちだった予約を取り直した（残りは次の `put`・`release` が消す）。
        pendingRelease.delete(paymentId);
        return true;
      }
      if (count + 1 > maxStoredCredentials) return false;
      if (bytes + allowance > maxStoredBytes) return false;
      entries.set(paymentId, { bytes: allowance, stored: false, dirty: false, expiresAtMs: undefined });
      count += 1;
      bytes += allowance;
      return true;
    },

    release(paymentId) {
      checkId(paymentId);
      const entry = entries.get(paymentId);
      if (entry === undefined) return true;
      if (entry.stored) return false;
      if (!settle(paymentId, entry)) {
        // 消せるまで枠（上限のまま）を保つ。
        pendingRelease.add(paymentId);
        return false;
      }
      pendingRelease.delete(paymentId);
      drop(paymentId);
      return true;
    },

    put(paymentId, credential) {
      checkId(paymentId);
      if (!isValidCredential(credential)) throw new HandoverVaultError("invalid_credential");
      if (!reconciled) throw new HandoverVaultError("not_reconciled");
      const entry = entries.get(paymentId);
      if (entry === undefined) throw new HandoverVaultError("not_reserved");
      if (entry.stored) throw new HandoverVaultError("already_stored");
      const data = Buffer.from(JSON.stringify({ headerName: credential.headerName, headerValue: credential.headerValue, expiresAtMs: credential.expiresAtMs }), "utf8");
      if (data.length > allowance) throw new HandoverVaultError("invalid_credential");
      // 前の試行の一時ファイルが残る間は新しく作らない（1 購入のファイルは高々 1 つ）。
      if (!cleanTemps(paymentId)) throw new HandoverVaultError("write_failed");
      const target = jsonPath(paymentId);
      const temp = path.join(dir, `${paymentId}.tmp-${randomBytes(12).toString("hex")}`);
      let renamed = false;
      try {
        before("open");
        const fd = openSync(temp, "wx", 0o600);
        try {
          let offset = 0;
          while (offset < data.length) {
            before("write");
            offset += writeSync(fd, data, offset, data.length - offset);
          }
          before("fsync");
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
        before("rename");
        renameSync(temp, target);
        renamed = true;
        syncDir();
      } catch {
        // 完全に書けたと言えないものは残さない。消せなかったものは覚えておき、消せるまで枠を返さない
        // （`release`・`remove`・`reserve` が消し直す。起動時は `scan`／`recount` が消す）。
        try {
          unlinkIfPresent(temp);
        } catch {
          const files = leftovers.get(paymentId) ?? new Set<string>();
          files.add(temp);
          leftovers.set(paymentId, files);
        }
        if (renamed) {
          entry.dirty = true;
          try {
            unlinkIfPresent(target);
            entry.dirty = false;
            syncDir();
          } catch {
            // dirty のまま（消せたが fsync だけ失敗したときは、起動時の照合が消す）。
          }
        }
        throw new HandoverVaultError("write_failed");
      }
      bytes += data.length - entry.bytes;
      entry.bytes = data.length;
      entry.stored = true;
      entry.dirty = false;
      pendingRelease.delete(paymentId);
      entry.expiresAtMs = credential.expiresAtMs;
      return { headerSha256: sha256Hex(credential.headerValue), storedBytes: data.length };
    },

    get(paymentId, expectedSha256) {
      checkId(paymentId);
      const data = readBounded(jsonPath(paymentId));
      if (data === "missing" || data === "error") return { ok: false, reason: "unavailable" };
      if (data === "oversized") return { ok: false, reason: "corrupt" };
      const credential = parse(data);
      if (credential === undefined) return { ok: false, reason: "corrupt" };
      if (typeof expectedSha256 !== "string" || !SHA256_HEX.test(expectedSha256) || sha256Hex(credential.headerValue) !== expectedSha256) {
        return { ok: false, reason: "corrupt" };
      }
      return { ok: true, credential: { headerName: credential.headerName, headerValue: credential.headerValue, expiresAtMs: credential.expiresAtMs } };
    },

    remove(paymentId) {
      checkId(paymentId);
      let clean = cleanTemps(paymentId);
      try {
        unlinkIfPresent(jsonPath(paymentId));
        syncDir();
      } catch {
        clean = false;
      }
      if (!clean) {
        // 枠は返さない（もう一度呼べる）。保管前の予約は次の `reserve` も消し直す。
        const entry = entries.get(paymentId);
        if (entry !== undefined && !entry.stored) pendingRelease.add(paymentId);
        throw new HandoverVaultError("remove_failed");
      }
      pendingRelease.delete(paymentId);
      drop(paymentId);
    },

    dueIds() {
      const at = now();
      const due: string[] = [];
      for (const [paymentId, entry] of entries) {
        if (entry.stored && entry.expiresAtMs !== undefined && entry.expiresAtMs <= at) due.push(paymentId);
      }
      return due;
    },

    scan,

    recount(keepIds) {
      const keep = new Set<string>();
      for (const id of keepIds) {
        checkId(id);
        keep.add(id);
      }
      const found = scan();
      const kept: Array<{ paymentId: string; bytes: number }> = [];
      try {
        let removed = false;
        for (const file of found) {
          if (keep.has(file.paymentId)) {
            kept.push(file);
            continue;
          }
          unlinkIfPresent(jsonPath(file.paymentId));
          removed = true;
        }
        if (removed) syncDir();
      } catch {
        throw new HandoverVaultError("scan_failed");
      }
      // 保管前の予約（起動時には無い）は保ち、保管済みは残したファイルから作り直す。
      for (const [paymentId, entry] of [...entries]) if (entry.stored || entry.dirty || pendingRelease.has(paymentId)) drop(paymentId);
      pendingRelease.clear();
      for (const file of kept) {
        drop(file.paymentId);
        // 期限は読めたときだけ持つ（sha256 の照合は `get` が行う）。
        const data = readBounded(jsonPath(file.paymentId));
        const credential = Buffer.isBuffer(data) ? parse(data) : undefined;
        entries.set(file.paymentId, { bytes: file.bytes, stored: true, dirty: false, expiresAtMs: credential?.expiresAtMs });
        count += 1;
        bytes += file.bytes;
      }
      reconciled = true;
      return { count, bytes };
    },

    snapshot() {
      return { count, bytes, reconciled };
    },
  };
}
