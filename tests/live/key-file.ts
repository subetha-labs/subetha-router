/**
 * 鍵のファイルの読み方（タスク P-T14b の b4。レビュー 1 回目の後）。**道の名前を 1 回だけ開く**: symlink を辿らずに開き、開いた descriptor で
 * 「普通のファイルであること・持ち主のほかが読めも書けもしない mode であること・大きすぎないこと」を確かめ、同じ descriptor から読む
 * （検査と読み取りの間に、道の名前を別のファイルに差し替えられても、検査したファイルだけを読む）。
 * 拒否は `LiveRefusal("keys", …)`。鍵の値・パスは文に出さない。
 */
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

import { LiveRefusal } from "./refusal.js";

/** 鍵のファイルの大きさの上限（0x と 64 桁の hex と改行で 67 バイト）。 */
const MAX_KEY_FILE_BYTES = 256;

export function readLiveKeyFile(file: string): string {
  let fd: number;
  try {
    // `O_NONBLOCK`: 名前つき pipe などを開いても待たない（その後の検査で拒む）。
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    throw new LiveRefusal("keys", code === "ELOOP" || code === "EMLINK" ? "key_file_symlink" : "key_file_unreadable");
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_KEY_FILE_BYTES) throw new LiveRefusal("keys", "key_file_not_regular");
    if ((stat.mode & 0o077) !== 0) throw new LiveRefusal("keys", "key_file_mode");
    const bytes = Buffer.alloc(MAX_KEY_FILE_BYTES);
    let length = 0;
    for (;;) {
      const read = readSync(fd, bytes, length, MAX_KEY_FILE_BYTES - length, length);
      if (read <= 0) break;
      length += read;
      if (length >= MAX_KEY_FILE_BYTES) break;
    }
    return bytes.subarray(0, length).toString("utf8").trim();
  } catch (error) {
    throw error instanceof LiveRefusal ? error : new LiveRefusal("keys", "key_file_unreadable");
  } finally {
    closeSync(fd);
  }
}
