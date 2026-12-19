/**
 * 印のある journal の初期化の道具（`docs/mainnet-public-i1-design.md` §2.4、`docs/mainnet-public-i1-records.md` §1・§2、タスク P-T4a）。
 *
 *   tsx tools/journal-init.ts init      … 設定（`ROUTER_CONFIG_PATH` と env。Router と同じ読み取り・同じ検査）から、新しい journal（見出しの行だけ）と最初の控えを作る
 *   tsx tools/journal-init.ts new-id    … 新しい配備の id（16 バイトの乱数、小文字の hex）を出すだけ（何も書かない。設定の `router.deploymentId` に書く値）
 *
 * - **Router は journal を作らない**。印のある journal と控えを作るのは、この道具だけ（通常の起動は、journal が無い・空なら起動しない）。
 * - 見出しの値（配備の id・種別・network・資産）は、Router と同じ検査を通った構成から `mainnetJournalIdentityOf` で作る（自由な引数で与えない）。
 * - 既にあるものは上書きしない（journal か控えのどちらかの名前があれば、何も書かずに拒む）。ファイルごとに原子的で durable（一時ファイルに書いて
 *   fsync → 上書きしない link → ディレクトリを fsync）。ディレクトリは作らない（mount の欠けを、黙って作ったディレクトリで隠さない）。
 * - 本番の束は mainnet の形を拒むので、今（P-T13 まで）この道具は本番の設定では何も作らない。
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { ConfigError, KNOWN_NETWORKS } from "../src/config.js";
import { assertMainnetConfigMatchesConstants, loadMainnetRuntimeConfig, mainnetJournalIdentityOf, resolvedMainnetManagedStorageOf, type MainnetRuntimeConfig } from "../src/config-mainnet.js";
import { initMainnetJournalFiles, JournalInitRefusedError, MainnetJournalRefusedError, type DurableFs } from "../src/core/journal.js";
import type { JournalCheckpoint, JournalHeader } from "../src/core/mainnet-records.js";
import { PRODUCTION_DEPLOYMENT_CONSTANTS, type DeploymentConstants } from "../src/deployment-constants.js";
import type { KnownNetwork } from "../src/shared/networks.js";

export interface InitMainnetJournalOptions {
  /** 試験だけ: ファイルの操作の差し替え（途中で落ちる場合を作る）。 */
  readonly fs?: DurableFs;
  readonly now?: () => number;
  readonly networks?: readonly KnownNetwork[];
}

/**
 * 検査済みの構成から、journal（見出しの行だけ）と最初の控え（`seq` 0）を作る。構成は束と照らし直す（合成と同じ検査。呼ぶ側が作った構成を信じない）。
 */
export async function initMainnetJournal(
  config: MainnetRuntimeConfig,
  constants: DeploymentConstants,
  options: InitMainnetJournalOptions = {},
): Promise<{ readonly header: JournalHeader; readonly checkpoint: JournalCheckpoint }> {
  assertMainnetConfigMatchesConstants(config, constants, options.networks ?? KNOWN_NETWORKS);
  const identity = mainnetJournalIdentityOf(config);
  const at = new Date((options.now ?? Date.now)()).toISOString();
  // 管理されるディレクトリの一覧は、起動と同じ解決した一覧（注文の控えの親は解決した journal の親。字面の `..` で読まない）。
  const { managedStorage } = await resolvedMainnetManagedStorageOf(config, options.fs);
  return initMainnetJournalFiles({
    journalPath: config.journalPath,
    checkpointPath: config.checkpointPath,
    identity,
    at,
    managedStorage,
    ...(options.fs === undefined ? {} : { fs: options.fs }),
  });
}

export interface JournalInitIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly readFile: (file: string) => string;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const USAGE = "usage: journal-init init | new-id";

/** CLI。終了の符号を返す（0 = 作った・id を出した、1 = 拒んだ・失敗、2 = 使い方の誤り）。 */
export async function main(argv: readonly string[], io: JournalInitIo): Promise<number> {
  const command = argv[0];
  if (command === "new-id" && argv.length === 1) {
    io.out(randomBytes(16).toString("hex"));
    return 0;
  }
  if (command !== "init" || argv.length !== 1) {
    io.err(USAGE);
    return 2;
  }
  try {
    // Router と同じ読み取り（本番の束。mainnet の形が無ければ、ここで拒む）。
    const config = loadMainnetRuntimeConfig(io.env, io.readFile);
    const { checkpoint } = await initMainnetJournal(config, PRODUCTION_DEPLOYMENT_CONSTANTS);
    io.out(JSON.stringify({ event: "journal_initialised", deploymentId: checkpoint.deploymentId, seq: checkpoint.seq }));
    return 0;
  } catch (error) {
    io.err(initErrorTextOf(error));
    return 1;
  }
}

/**
 * 失敗の文: 決まった文言の拒否（設定・初期化・パスの検査。値は出さない）はそのまま。ほかの失敗（ファイルの操作の生の文は設定したパスを含む）は、
 * 種類の符号だけを出す。
 */
export function initErrorTextOf(error: unknown): string {
  if (error instanceof ConfigError || error instanceof JournalInitRefusedError || error instanceof MainnetJournalRefusedError) return error.message;
  const code = (error as { code?: unknown } | null)?.code;
  return `journal init failed (${typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "unexpected error"})`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2), {
    env: process.env,
    readFile: (file) => readFileSync(file, "utf8"),
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  }).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
