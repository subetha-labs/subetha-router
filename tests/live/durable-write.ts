/**
 * 残る書き込み（タスク P-T14b の b5。レビュー 1 回目の後）。記録のファイル・買い手の印を書く所が使う。
 * - `writeFully`: 渡した中身を**全部**書く（`write` が途中までしか書かなければ、残りを書く。1 byte も進まなければ投げる）。
 * - `writeFileAtomic`: 別名（`<名前>.tmp`）に全部書く → fsync → 閉じる → rename → **directory を fsync**。どれかが失敗したら投げる
 *   （書けたとは言わない）。
 */
import { closeSync, fsyncSync, openSync, renameSync, writeSync } from "node:fs";
import path from "node:path";

export type WriteFn = (fd: number, buffer: Uint8Array, offset: number, length: number) => number;

export function writeFully(fd: number, text: string, write: WriteFn = writeSync): void {
  const buffer = Buffer.from(text, "utf8");
  let offset = 0;
  while (offset < buffer.byteLength) {
    const written = write(fd, buffer, offset, buffer.byteLength - offset);
    if (!Number.isInteger(written) || written <= 0) throw new Error("short write");
    offset += written;
  }
}

export interface DurableOps {
  open(file: string, flags: string, mode?: number): number;
  write: WriteFn;
  fsync(fd: number): void;
  close(fd: number): void;
  rename(from: string, to: string): void;
}

const REAL_OPS: DurableOps = { open: openSync, write: writeSync, fsync: fsyncSync, close: closeSync, rename: renameSync };

/** directory を fsync する（その中の名前の変更・作成を残す）。 */
export function fsyncDirectory(dir: string, ops: Pick<DurableOps, "open" | "fsync" | "close"> = REAL_OPS): void {
  const fd = ops.open(dir, "r");
  try {
    ops.fsync(fd);
  } finally {
    ops.close(fd);
  }
}

export function writeFileAtomic(file: string, text: string, ops: DurableOps = REAL_OPS): void {
  const tmp = `${file}.tmp`;
  const fd = ops.open(tmp, "w", 0o600);
  try {
    writeFully(fd, text, ops.write);
    ops.fsync(fd);
  } finally {
    ops.close(fd);
  }
  ops.rename(tmp, file);
  fsyncDirectory(path.dirname(file), ops);
}
