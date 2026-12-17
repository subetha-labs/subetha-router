/**
 * 印のある journal の枠・初期化・進み具合の控え（`docs/mainnet-public-i1-design.md` §2.4、`docs/mainnet-public-i1-records.md` §1・§2、タスク P-T4a）。
 *
 * - 枠: 1 行目は見出しの行。見出しの無い journal は testnet の journal（testnet の形は今のまま。印のある journal は 1 行も書かずに拒む）。
 * - 初期化は別の道具だけ（`tools/journal-init.ts`）。Router は作らない。
 * - 控え: 全ての行で「行を同期 → 控えを同期 → 追記が返る」。起動時の照合の全ての結果。拒否では journal と控えのバイト列が変わらない。
 */
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";

import { QuoteLedger } from "../../src/core/quote-ledger.js";
import { generatePrivateKey } from "viem/accounts";

import { ConfigError } from "../../src/config.js";
import { MAINNET_CHECKPOINT_PATH_ENV, mainnetJournalIdentityOf, mainnetManagedStorageForConfigCheckOf, mainnetRuntimeConfigOfDocument, resolvedMainnetManagedStorageOf, type MainnetRuntimeConfig } from "../../src/config-mainnet.js";
import {
  CheckpointSyncError,
  JournalCorruptError,
  JournalInitRefusedError,
  JournalInvalidEntryError,
  JournalLockedError,
  JournalUnusableError,
  MainnetJournalRefusedError,
  checkpointTextOf,
  initMainnetJournalFiles,
  isMainnetJournal,
  nodeDurableFs,
  openJournal,
  openMainnetJournal,
  type DurableFs,
  type Journal,
  type MainnetJournal,
} from "../../src/core/journal.js";
import { chainDigestNext, chainDigestOfHeader, journalHeaderLine, journalHeaderOf, JOURNAL_FEATURE_NAME, JOURNAL_FEATURE_VERSION, type JournalIdentity, type ManagedStorage } from "../../src/core/mainnet-records.js";
import { openMainnetRouter } from "../../src/main.js";
import { recordsOf } from "../../tools/refunds.js";
import { createRealEvmCapability } from "../../tools/real-evm-capability.js";
import { initErrorTextOf, initMainnetJournal, main as journalInitMain } from "../../tools/journal-init.js";
import { checkAllUnused } from "../../tools/outbound-unused.js";
import { syntheticMainnetRuntimeConfig, TEST_DEPLOYMENT_ID, TEST_MAINNET_SHAPE_CONSTANTS, validMainnetRaw } from "../fixtures/mainnet-shape-config.js";

const BUNDLE = TEST_MAINNET_SHAPE_CONSTANTS;
const OTHER_DEPLOYMENT_ID = "fedcba9876543210fedcba9876543210";
const AT = "2026-12-17T00:00:00.000Z";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), "mainnet-journal-init-"));
  tempDirs.push(dir);
  return dir;
}
const opened: Journal[] = [];
afterEach(async () => {
  for (const journal of opened.splice(0)) await journal.close().catch(() => undefined);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function configIn(dir: string): MainnetRuntimeConfig {
  const base = syntheticMainnetRuntimeConfig();
  return {
    ...base,
    http: { ...base.http, port: 0, refundOperatorPort: 0 },
    journalPath: path.join(dir, "journal.ndjson"),
    checkpointPath: path.join(dir, "journal.checkpoint.json"),
    router: { ...base.router, handover: { ...base.router.handover, vaultDir: path.join(dir, "vault") } },
  };
}

async function initialised(): Promise<MainnetRuntimeConfig> {
  const config = configIn(tempDir());
  await initMainnetJournal(config, BUNDLE, { now: () => Date.parse(AT) });
  return config;
}

/** 起動と同じ、解決した管理されるディレクトリの一覧。 */
async function managedOf(config: MainnetRuntimeConfig): Promise<readonly ManagedStorage[]> {
  return (await resolvedMainnetManagedStorageOf(config)).managedStorage;
}

async function openM(config: MainnetRuntimeConfig, fs?: DurableFs, identity: JournalIdentity = mainnetJournalIdentityOf(config)): Promise<MainnetJournal> {
  const journal = await openMainnetJournal({ journalPath: config.journalPath, checkpointPath: config.checkpointPath, expect: identity, managedStorage: await managedOf(config), ...(fs === undefined ? {} : { fsForTest: fs }) });
  opened.push(journal);
  return journal;
}

async function rejection(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a rejection");
}

/** journal と控えのバイト列（無ければ `null`）。 */
function bytesOf(config: MainnetRuntimeConfig): { journal: string | null; checkpoint: string | null } {
  const read = (file: string): string | null => (existsSync(file) && statSync(file).isFile() ? readFileSync(file).toString("hex") : null);
  return { journal: read(config.journalPath), checkpoint: read(config.checkpointPath) };
}

/** 拒否を確かめる: 理由が同じで、journal と控えのバイト列が 1 バイトも変わらない。 */
async function expectRefused(config: MainnetRuntimeConfig, reason: string, identity?: JournalIdentity): Promise<MainnetJournalRefusedError> {
  const before = bytesOf(config);
  const error = await rejection(() => openM(config, undefined, identity));
  expect(error).toBeInstanceOf(MainnetJournalRefusedError);
  expect((error as MainnetJournalRefusedError).reason).toBe(reason);
  expect(error.message).toMatch(new RegExp(`^mainnet journal refused \\(${reason}\\): `));
  expect(bytesOf(config)).toEqual(before);
  return error as MainnetJournalRefusedError;
}

async function expectCorrupt(config: MainnetRuntimeConfig, reason: string, byteOffset: number): Promise<void> {
  const before = bytesOf(config);
  const error = await rejection(() => openM(config));
  expect(error).toBeInstanceOf(JournalCorruptError);
  expect({ reason: (error as JournalCorruptError).reason, byteOffset: (error as JournalCorruptError).byteOffset }).toEqual({ reason, byteOffset });
  expect(bytesOf(config)).toEqual(before);
}

function headerLineOf(identity: JournalIdentity, at = AT): string {
  return journalHeaderLine(journalHeaderOf({ journal_feature: { name: JOURNAL_FEATURE_NAME, v: JOURNAL_FEATURE_VERSION }, ...identity, at })!);
}

function rowLine(seq: number, event = "created", patch: Record<string, unknown> = {}): string {
  return JSON.stringify({ seq, at: AT, paymentId: `pay-${String(seq)}`, event, patch });
}

/** 期待する連鎖の digest を、journal のバイト列から独立に計算する（`mainnet-records` の 2 つの関数だけを使う）。 */
function chainOf(text: string): string[] {
  const lines = text.split("\n").slice(0, -1);
  const digests = [chainDigestOfHeader(lines[0]!)];
  for (const line of lines.slice(1)) digests.push(chainDigestNext(digests.at(-1)!, line));
  return digests;
}

function checkpointFileOf(config: MainnetRuntimeConfig): { v: number; deploymentId: string; seq: number; digest: string } {
  return JSON.parse(readFileSync(config.checkpointPath, "utf8")) as { v: number; deploymentId: string; seq: number; digest: string };
}

async function appendRows(config: MainnetRuntimeConfig, count: number): Promise<void> {
  const journal = await openM(config);
  for (let index = 0; index < count; index += 1) await journal.append({ paymentId: `pay-${String(index + 1)}`, event: "created", patch: { n: index + 1 } });
  await journal.close();
}

/** 印のある journal の操作が使うパス（解決した親 + 名前）。 */
function resolvedPath(file: string): string {
  return path.join(realpathSync(path.dirname(file)), path.basename(file));
}

/** 設定の綴りか、解決したパスのどちらかが `target` を指す。 */
function isPath(file: string, target: string): boolean {
  return file === target || file === resolvedPath(target);
}

/** 一時ファイルの名前の乱数の部分を消す（操作の順を比べるため）。 */
function templess(name: string): string {
  return name.replace(/\.(cp|init)-[0-9a-f]{16}\.tmp$/, ".$1.tmp");
}

/**
 * 差し替えた fs: 書く・fsync・名前の操作の 1 つずつ（lock・open(mode)・write・fsyncFile・close・fsyncDir・rename・link・unlink）の順を記録し、
 * `fail` が真を返した操作で落ちる（その操作は実行しない）。読むだけの操作（lstat・realpath・fstat・read）は記録しない。
 */
function recordingFs(fail: (op: string, target: string, index: number) => boolean = () => false, base: DurableFs = nodeDurableFs): { fs: DurableFs; ops: string[] } {
  const ops: string[] = [];
  const names = new WeakMap<FileHandle, string>();
  let index = 0;
  const step = async <T>(op: string, target: string, run: () => Promise<T>): Promise<T> => {
    const at = index;
    index += 1;
    const name = templess(path.basename(target));
    if (fail(op, name, at)) throw Object.assign(new Error(`injected crash at ${op}`), { code: "EINJECTED" });
    ops.push(`${op}:${name}`);
    return run();
  };
  const nameOf = (handle: FileHandle): string => names.get(handle) ?? "?";
  const fs: DurableFs = {
    lstat: (file) => base.lstat(file),
    realpath: (file) => base.realpath(file),
    lock: (lockPath) => step("lock", lockPath, () => base.lock(lockPath)),
    open: (file, mode) =>
      step(`open(${mode})`, file, async () => {
        const handle = await base.open(file, mode);
        names.set(handle, file);
        return handle;
      }),
    fstat: (handle) => base.fstat(handle),
    read: (handle) => base.read(handle),
    write: (handle, data) => step("write", nameOf(handle), () => base.write(handle, data)),
    fsyncFile: (handle) => step("fsyncFile", nameOf(handle), () => base.fsyncFile(handle)),
    close: (handle) => step("close", nameOf(handle), () => base.close(handle)),
    fsyncDir: (directory) => step("fsyncDir", directory, () => base.fsyncDir(directory)),
    rename: (from, to) => step("rename", to, () => base.rename(from, to)),
    link: (from, to) => step("link", to, () => base.link(from, to)),
    unlink: (file) => step("unlink", file, () => base.unlink(file)),
  };
  return { fs, ops };
}

/** 控えを 1 回置き換える操作の順（`writeCheckpointDurably`）。 */
function checkpointWriteOps(dir: string): string[] {
  const temp = "journal.checkpoint.json.cp.tmp";
  return [`open(create):${temp}`, `write:${temp}`, `fsyncFile:${temp}`, `close:${temp}`, "rename:journal.checkpoint.json", `fsyncDir:${dir}`];
}

/** 起動の操作の順（`equal` の時。`ahead` はこの後に控えの置き換えが続く）。journal と控えは同じディレクトリ。 */
function startupOps(dir: string): string[] {
  return ["lock:journal.lock", "open(append):journal.ndjson", "open(read):journal.checkpoint.json", "close:journal.checkpoint.json", "fsyncFile:journal.ndjson", `fsyncDir:${dir}`, `fsyncDir:${dir}`];
}

describe("初期化の道具（tools/journal-init.ts）", () => {
  test("見出しの行だけの journal と、seq 0 の控えを作る。値は検査を通った構成から（資産は小文字）", async () => {
    const config = await initialised();
    const identity = mainnetJournalIdentityOf(config);
    expect(identity).toEqual({ deploymentId: TEST_DEPLOYMENT_ID, environment: "mainnet", network: "eip155:8453", asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913" });
    const headerLine = headerLineOf(identity);
    expect(readFileSync(config.journalPath, "utf8")).toBe(`${headerLine}\n`);
    expect(readFileSync(config.checkpointPath, "utf8")).toBe(`${JSON.stringify({ v: 1, deploymentId: TEST_DEPLOYMENT_ID, seq: 0, digest: chainDigestOfHeader(headerLine) })}\n`);
    // 一時ファイルは残らない。
    expect(readdirSync(path.dirname(config.journalPath)).sort()).toEqual(["journal.checkpoint.json", "journal.ndjson"]);
    const journal = await openM(config);
    expect(journal.startup).toBe("equal");
    expect(journal.records).toEqual([]);
  });

  test("作る順: 控え（一時ファイルを排他に作る → 書く → fd を fsync → 閉じる → link → 一時ファイルを消す → ディレクトリを fsync）→ journal（同じ手順）", async () => {
    const config = configIn(tempDir());
    const { fs, ops } = recordingFs();
    await initMainnetJournal(config, BUNDLE, { fs });
    const dir = path.basename(path.dirname(config.journalPath));
    const create = (name: string): string[] => [`open(create):${name}.init.tmp`, `write:${name}.init.tmp`, `fsyncFile:${name}.init.tmp`, `close:${name}.init.tmp`, `link:${name}`, `unlink:${name}.init.tmp`, `fsyncDir:${dir}`];
    expect(ops).toEqual([...create("journal.checkpoint.json"), ...create("journal.ndjson")]);
  });

  test.each([
    ["journal", "journal_exists"],
    ["checkpoint", "checkpoint_exists"],
  ] as const)("既にある %s を上書きしない（何も書かずに拒む）", async (which, reason) => {
    const config = configIn(tempDir());
    const existing = which === "journal" ? config.journalPath : config.checkpointPath;
    writeFileSync(existing, "existing bytes\n");
    const { fs, ops } = recordingFs();
    const error = await rejection(() => initMainnetJournal(config, BUNDLE, { fs }));
    // 書く前に拒む（一時ファイルも作らない）。
    expect(ops).toEqual([]);
    expect(error).toBeInstanceOf(JournalInitRefusedError);
    expect((error as JournalInitRefusedError).reason).toBe(reason);
    expect(readFileSync(existing, "utf8")).toBe("existing bytes\n");
    expect(readdirSync(path.dirname(existing))).toEqual([path.basename(existing)]);
  });

  test("検査の後に別の誰かが作った名前も上書きしない（link は上書きしない。rename なら上書きしてしまう）", async () => {
    const config = configIn(tempDir());
    writeFileSync(config.checkpointPath, "someone else's checkpoint\n");
    const { fs } = recordingFs();
    const blind: DurableFs = { ...fs, lstat: async (file) => (isPath(file, config.checkpointPath) ? undefined : fs.lstat(file)) };
    const error = await rejection(() => initMainnetJournal(config, BUNDLE, { fs: blind }));
    expect((error as JournalInitRefusedError).reason).toBe("checkpoint_exists");
    expect(readFileSync(config.checkpointPath, "utf8")).toBe("someone else's checkpoint\n");
    expect(existsSync(config.journalPath)).toBe(false);
  });

  // 途中で落ちる場合を、操作の 1 つずつで作る。最終の名前は「無い」か「中身が全て durable」のどちらか。journal があれば、対の控えも必ずある。
  test.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])("途中で落ちる（%i 番目の操作）: 名前は無いか完全。journal があれば控えもあり、起動は equal。無ければ起動は journal_missing", async (crashAt) => {
    const config = configIn(tempDir());
    const { fs } = recordingFs((_op, _target, index) => index === crashAt);
    await rejection(() => initMainnetJournal(config, BUNDLE, { fs, now: () => Date.parse(AT) }));
    if (existsSync(config.checkpointPath)) {
      expect(readFileSync(config.checkpointPath, "utf8")).toBe(checkpointTextOf({ v: 1, deploymentId: TEST_DEPLOYMENT_ID, seq: 0, digest: chainDigestOfHeader(headerLineOf(mainnetJournalIdentityOf(config))) }));
    }
    if (existsSync(config.journalPath)) {
      expect(readFileSync(config.journalPath, "utf8")).toBe(`${headerLineOf(mainnetJournalIdentityOf(config))}\n`);
      expect(existsSync(config.checkpointPath)).toBe(true);
      expect((await openM(config)).startup).toBe("equal");
    } else {
      await expectRefused(config, "journal_missing");
      if (existsSync(config.checkpointPath)) {
        // もう一度の初期化は、残った控えがあるので拒む（運用者が確かめて消す）。
        expect(((await rejection(() => initMainnetJournal(config, BUNDLE))) as JournalInitRefusedError).reason).toBe("checkpoint_exists");
      }
    }
  });

  test("パスが重なる・配備の id の形が違う構成では何も作らない", async () => {
    const config = configIn(tempDir());
    const samePath = await rejection(() => initMainnetJournal({ ...config, checkpointPath: config.journalPath }, BUNDLE));
    expect((samePath as MainnetJournalRefusedError).reason).toBe("paths_invalid");
    const badId = await rejection(() => initMainnetJournal({ ...config, router: { ...config.router, deploymentId: "NOT-HEX" } }, BUNDLE));
    expect((badId as MainnetJournalRefusedError).reason).toBe("identity_invalid");
    expect(readdirSync(path.dirname(config.journalPath))).toEqual([]);
  });

  test("構成は束と照らし直す（合わない構成では何も作らない）", async () => {
    const config = configIn(tempDir());
    const wrong: MainnetRuntimeConfig = { ...config, router: { ...config.router, constantsId: "another-bundle" } };
    expect(await rejection(() => initMainnetJournal(wrong, BUNDLE))).toBeInstanceOf(ConfigError);
    expect(readdirSync(path.dirname(config.journalPath))).toEqual([]);
  });

  test("CLI: 本番の束では設定の読み取りで拒み、何も作らない。new-id は 16 バイトの乱数を出すだけ。使い方の誤りは 2", async () => {
    const dir = tempDir();
    const raw = validMainnetRaw();
    const out: string[] = [];
    const err: string[] = [];
    const io = { env: { ...raw.env, ROUTER_JOURNAL_PATH: path.join(dir, "j.ndjson"), [MAINNET_CHECKPOINT_PATH_ENV]: path.join(dir, "c.json"), ROUTER_CONFIG_PATH: "/virtual/config.json" }, readFile: () => JSON.stringify(raw.document), out: (line: string) => out.push(line), err: (line: string) => err.push(line) };
    expect(await journalInitMain(["init"], io)).toBe(1);
    expect(err.join("\n")).toMatch(/mainnet is not enabled/);
    expect(readdirSync(dir)).toEqual([]);
    expect(await journalInitMain(["new-id"], io)).toBe(0);
    expect(out.at(-1)).toMatch(/^[0-9a-f]{32}$/);
    expect(readdirSync(dir)).toEqual([]);
    expect(await journalInitMain([], io)).toBe(2);
    expect(await journalInitMain(["init", "--force"], io)).toBe(2);
  });
});

describe("枠: 1 行目は見出しの行（起動の拒否）", () => {
  test("journal が無い: 拒む。lock も journal も作らない", async () => {
    const config = configIn(tempDir());
    writeFileSync(config.checkpointPath, "x");
    await expectRefused(config, "journal_missing");
    expect(readdirSync(path.dirname(config.journalPath))).toEqual(["journal.checkpoint.json"]);
  });

  test("lstat の後・開く前に消えた journal も作らない（作らずに開く）", async () => {
    const config = await initialised();
    const vanishing: DurableFs = {
      ...nodeDurableFs,
      open: async (file, mode) => {
        if (mode === "append") rmSync(file);
        return nodeDurableFs.open(file, mode);
      },
    };
    const error = await rejection(() => openM(config, vanishing));
    expect((error as MainnetJournalRefusedError).reason).toBe("journal_missing");
    expect(existsSync(config.journalPath)).toBe(false);
  });

  test("journal のパスがファイルでない: 拒む", async () => {
    const config = configIn(tempDir());
    mkdirSync(config.journalPath);
    await expectRefused(config, "journal_not_file");
  });

  test("空の journal: 拒む", async () => {
    const config = await initialised();
    writeFileSync(config.journalPath, "");
    await expectRefused(config, "journal_empty");
  });

  test("見出しの無い journal（testnet の journal）: 拒む", async () => {
    const config = await initialised();
    writeFileSync(config.journalPath, `${rowLine(1)}\n${rowLine(2)}\n`);
    await expectRefused(config, "header_missing");
  });

  test.each([
    ["空白を足した", (line: string) => line.replace(":", ": ")],
    ["欄の順を変えた", (line: string) => { const v = JSON.parse(line) as Record<string, unknown>; return JSON.stringify({ deploymentId: v["deploymentId"], journal_feature: v["journal_feature"], environment: v["environment"], network: v["network"], asset: v["asset"], at: v["at"] }); }],
    ["時刻の書式が違う", (line: string) => line.replace(AT, "2026-12-17T00:00:00Z")],
    ["版が違う", (line: string) => line.replace('"v":1', '"v":2')],
    ["JSON でない", () => "not json"],
    ["行の形（seq つき）だが見出しの欄もある", (line: string) => line.replace("{", '{"seq":1,')],
  ])("正準でない見出し（%s）: 拒む", async (_name, mutate) => {
    const config = await initialised();
    const text = readFileSync(config.journalPath, "utf8");
    writeFileSync(config.journalPath, `${mutate(text.slice(0, -1))}\n`);
    await expectRefused(config, "header_invalid");
  });

  test("wrong deployment: 見出しの deploymentId が設定と違えば拒む（ほかは全て正しい）", async () => {
    const config = await initialised();
    await expectRefused(config, "header_wrong_deployment", { ...mainnetJournalIdentityOf(config), deploymentId: OTHER_DEPLOYMENT_ID });
  });

  test.each([
    ["environment", { environment: "testnet" as const }, "header_wrong_environment"],
    ["network", { network: "eip155:84532" }, "header_wrong_network"],
    ["asset", { asset: "0x036cbd53842c5426634e7929541ec2318f3dcf7e" }, "header_wrong_asset"],
  ])("見出しの %s が設定と違えば拒む", async (_name, change, reason) => {
    const config = await initialised();
    await expectRefused(config, reason, { ...mainnetJournalIdentityOf(config), ...change });
  });

  test("期待する値は開く時に写す（呼ぶ側の object を後から変えても照合は変わらない）", async () => {
    const config = await initialised();
    const managedStorage = await managedOf(config);
    const identity: { -readonly [K in keyof JournalIdentity]: JournalIdentity[K] } = { ...mainnetJournalIdentityOf(config) };
    const opening = openMainnetJournal({ journalPath: config.journalPath, checkpointPath: config.checkpointPath, expect: identity, managedStorage });
    identity.deploymentId = OTHER_DEPLOYMENT_ID;
    const journal = await opening;
    opened.push(journal);
    expect(journal.header.deploymentId).toBe(TEST_DEPLOYMENT_ID);
  });

  test("期待する値の形が違えば開かない（資産が小文字でない）", async () => {
    const config = await initialised();
    await expectRefused(config, "identity_invalid", { ...mainnetJournalIdentityOf(config), asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" });
  });

  test("journal・lock・控え・控えの一時ファイルのパスが重なれば開かない", async () => {
    const config = await initialised();
    for (const checkpointPath of [config.journalPath, path.join(path.dirname(config.journalPath), "journal.lock"), ""]) {
      const error = await rejection(async () => openMainnetJournal({ journalPath: config.journalPath, checkpointPath, expect: mainnetJournalIdentityOf(config), managedStorage: await managedOf(config) }));
      expect((error as MainnetJournalRefusedError).reason).toBe("paths_invalid");
    }
    // journal の名前が控えの一時ファイルの形（古い一時ファイルとして消されうる名前）。逆に、控えが journal の初期化の一時ファイルの形。
    for (const [journalPath, checkpointPath] of [
      [`${config.checkpointPath}.cp-0123456789abcdef.tmp`, config.checkpointPath],
      [config.journalPath, `${config.journalPath}.init-0123456789abcdef.tmp`],
    ] as const) {
      const error = await rejection(async () => openMainnetJournal({ journalPath, checkpointPath, expect: mainnetJournalIdentityOf(config), managedStorage: await managedOf(config) }));
      expect((error as MainnetJournalRefusedError).reason).toBe("paths_invalid");
    }
  });

  test("書きかけの見出し（改行が無い）: byte offset 0 の truncated_tail", async () => {
    const config = await initialised();
    writeFileSync(config.journalPath, readFileSync(config.journalPath, "utf8").slice(0, -1));
    await expectCorrupt(config, "truncated_tail", 0);
  });
});

describe("見出しの後の行は今の再生を通る（byte offset はファイルの先頭から）", () => {
  test("行は 1 から数え、追記の行は今の形。破損の byte offset は見出しを含めて数える", async () => {
    const config = await initialised();
    await appendRows(config, 2);
    const text = readFileSync(config.journalPath, "utf8");
    const lines = text.split("\n").slice(0, -1);
    expect(lines.slice(1).map((line) => (JSON.parse(line) as { seq: number }).seq)).toEqual([1, 2]);
    const offsetOfRow2 = Buffer.byteLength(`${lines[0]!}\n${lines[1]!}\n`);
    // 書きかけの末尾（最後の行に改行が無い）。
    writeFileSync(config.journalPath, text.slice(0, -1));
    await expectCorrupt(config, "truncated_tail", offsetOfRow2);
    // JSON でない行。
    writeFileSync(config.journalPath, `${lines[0]!}\n${lines[1]!}\n{not json\n`);
    await expectCorrupt(config, "invalid_json", offsetOfRow2);
    // 連番の欠け。
    writeFileSync(config.journalPath, `${lines[0]!}\n${lines[1]!}\n${lines[2]!.replace('"seq":2', '"seq":3')}\n`);
    await expectCorrupt(config, "seq_gap", offsetOfRow2);
  });

  test("正準でない行（空白を足しただけの同じ値）: non_canonical で拒む", async () => {
    const config = await initialised();
    await appendRows(config, 2);
    const lines = readFileSync(config.journalPath, "utf8").split("\n").slice(0, -1);
    writeFileSync(config.journalPath, `${lines[0]!}\n${lines[1]!.replace('"seq":1,', '"seq": 1,')}\n${lines[2]!}\n`);
    await expectCorrupt(config, "non_canonical", Buffer.byteLength(`${lines[0]!}\n`));
  });

  test("壊れた UTF-8 のバイトを含む行（文字列としては正準の形に読める）: non_canonical で拒む", async () => {
    const config = await initialised();
    const header = readFileSync(config.journalPath);
    const row = Buffer.concat([Buffer.from(`{"seq":1,"at":"${AT}","paymentId":"pay-1","event":"created","patch":{"s":"`), Buffer.from([0xff]), Buffer.from('"}}\n')]);
    writeFileSync(config.journalPath, Buffer.concat([header, row]));
    await expectCorrupt(config, "non_canonical", header.length);
  });

  test("開き直すと、追記した行が同じ記録として再生される", async () => {
    const config = await initialised();
    await appendRows(config, 3);
    const journal = await openM(config);
    expect(journal.records.map((record) => [record.seq, record.paymentId, record.event, record.patch])).toEqual([[1, "pay-1", "created", { n: 1 }], [2, "pay-2", "created", { n: 2 }], [3, "pay-3", "created", { n: 3 }]]);
  });
});

describe("進み具合の控え: 書く規則", () => {
  test("全ての行で、行を同期した後・追記が返る前に、控えを同期する（控えは最後の行と、そこまでの連鎖の digest）", async () => {
    const config = await initialised();
    const { fs, ops } = recordingFs();
    const journal = await openM(config, fs);
    for (let n = 1; n <= 3; n += 1) {
      await journal.append({ paymentId: `pay-${String(n)}`, event: "created", patch: {} });
      const text = readFileSync(config.journalPath, "utf8");
      const digests = chainOf(text);
      expect(checkpointFileOf(config)).toEqual({ v: 1, deploymentId: TEST_DEPLOYMENT_ID, seq: n, digest: digests[n] });
      expect(journal.syncedCheckpoint()).toEqual({ v: 1, deploymentId: TEST_DEPLOYMENT_ID, seq: n, digest: digests[n] });
    }
    const dir = path.basename(path.dirname(config.checkpointPath));
    // 行を書く → journal の fd を fsync → 控えの一時ファイルを書いて fd を fsync → rename → ディレクトリを fsync（1 つずつの操作で）。
    const perRow = ["write:journal.ndjson", "fsyncFile:journal.ndjson", ...checkpointWriteOps(dir)];
    expect(ops).toEqual([...startupOps(dir), ...perRow, ...perRow, ...perRow]);
  });

  test("同時の 2 つの追記: 控えは、durable な journal より先に進まない（控えを置き換える時、journal には既にその行がある）", async () => {
    const config = await initialised();
    const seen: { checkpointSeq: number; journalRows: number }[] = [];
    const fs: DurableFs = {
      ...nodeDurableFs,
      rename: async (from, to) => {
        const pending = JSON.parse(readFileSync(from, "utf8")) as { seq: number };
        const journalRows = readFileSync(config.journalPath, "utf8").split("\n").length - 2;
        seen.push({ checkpointSeq: pending.seq, journalRows });
        await nodeDurableFs.rename(from, to);
      },
    };
    const journal = await openM(config, fs);
    await Promise.all([journal.append({ paymentId: "a", event: "created" }), journal.append({ paymentId: "b", event: "created" })]);
    expect(seen.map((entry) => entry.checkpointSeq)).toEqual([1, 2]);
    for (const entry of seen) expect(entry.journalRows).toBeGreaterThanOrEqual(entry.checkpointSeq);
    expect(checkpointFileOf(config).seq).toBe(2);
  });

  test("行の後・控えの前に落ちる: 追記は失敗として返り、writer は止まる。起動は ahead として控えを進めて続ける", async () => {
    const config = await initialised();
    const { fs } = recordingFs((op) => op === "open(create)");
    const journal = await openM(config, fs);
    const error = await rejection(() => journal.append({ paymentId: "pay-1", event: "created" }));
    expect(error).toBeInstanceOf(CheckpointSyncError);
    expect(journal.appendFailure()).toBe("checkpoint_sync_failed");
    expect(await rejection(() => journal.append({ paymentId: "pay-2", event: "created" }))).toBeInstanceOf(JournalUnusableError);
    expect(checkpointFileOf(config).seq).toBe(0);
    await journal.close();
    const reopened = await openM(config);
    expect(reopened.startup).toBe("ahead");
    expect(reopened.records.map((record) => record.paymentId)).toEqual(["pay-1"]);
    expect(checkpointFileOf(config)).toEqual({ v: 1, deploymentId: TEST_DEPLOYMENT_ID, seq: 1, digest: chainOf(readFileSync(config.journalPath, "utf8"))[1] });
  });

  test("控えの置き換えの途中（rename の前）に落ちる: 控えの名前は前の中身のまま。起動は ahead で回復する", async () => {
    const config = await initialised();
    const before = readFileSync(config.checkpointPath, "utf8");
    const { fs } = recordingFs((op) => op === "rename");
    const journal = await openM(config, fs);
    await rejection(() => journal.append({ paymentId: "pay-1", event: "created" }));
    expect(readFileSync(config.checkpointPath, "utf8")).toBe(before);
    await journal.close();
    expect((await openM(config)).startup).toBe("ahead");
    expect(checkpointFileOf(config).seq).toBe(1);
  });

  test("行が durable になる前に落ちる: journal も控えも変わらず、起動は equal", async () => {
    const config = await initialised();
    const before = bytesOf(config);
    const { fs } = recordingFs((op, name) => op === "write" && name === "journal.ndjson");
    const journal = await openM(config, fs);
    await rejection(() => journal.append({ paymentId: "pay-1", event: "created" }));
    expect(journal.appendFailure()).toBe("row_write_failed");
    await journal.close();
    expect(bytesOf(config)).toEqual(before);
    expect((await openM(config)).startup).toBe("equal");
  });
});

describe("進み具合の控え: 起動時の照合（compareCheckpoint の全ての結果）", () => {
  test("同じ長さで digest が同じ: equal（控えは書き直さない）", async () => {
    const config = await initialised();
    await appendRows(config, 2);
    const before = bytesOf(config);
    expect((await openM(config)).startup).toBe("equal");
    expect(bytesOf(config)).toEqual(before);
  });

  test("控えが無い: 拒む", async () => {
    const config = await initialised();
    rmSync(config.checkpointPath);
    await expectRefused(config, "checkpoint_missing");
  });

  test.each([
    ["空白を足した", (text: string) => text.replace(":", ": ")],
    ["改行が無い", (text: string) => text.slice(0, -1)],
    ["欄が足りない", () => `${JSON.stringify({ v: 1, seq: 0, digest: "0".repeat(64) })}\n`],
    ["JSON でない", () => "garbage\n"],
  ])("控えの形が違う（%s）: 拒む", async (_name, mutate) => {
    const config = await initialised();
    writeFileSync(config.checkpointPath, mutate(readFileSync(config.checkpointPath, "utf8")));
    await expectRefused(config, "checkpoint_malformed");
  });

  test("控えが別の配備のもの: 拒む", async () => {
    const config = await initialised();
    const checkpoint = checkpointFileOf(config);
    writeFileSync(config.checkpointPath, checkpointTextOf({ v: 1, deploymentId: OTHER_DEPLOYMENT_ID, seq: checkpoint.seq, digest: checkpoint.digest }));
    await expectRefused(config, "checkpoint_wrong_deployment");
  });

  test("truncated at line boundary: 行の境でちょうど切れた journal（見出しは正しい）は、控えより短いので拒む", async () => {
    const config = await initialised();
    await appendRows(config, 3);
    const lines = readFileSync(config.journalPath, "utf8").split("\n").slice(0, -1);
    truncateSync(config.journalPath, Buffer.byteLength(`${lines.slice(0, 3).join("\n")}\n`));
    const error = await expectRefused(config, "checkpoint_journal_shorter");
    expect(error.message).toMatch(/truncated at a line boundary/);
  });

  test("控えより短い journal（見出しだけまで切れた）: 拒む", async () => {
    const config = await initialised();
    await appendRows(config, 2);
    const lines = readFileSync(config.journalPath, "utf8").split("\n");
    writeFileSync(config.journalPath, `${lines[0]!}\n`);
    await expectRefused(config, "checkpoint_journal_shorter");
  });

  test("同じ長さで、前の行が書き換えられた（正準の形のまま）: digest の違いで拒む", async () => {
    const config = await initialised();
    await appendRows(config, 2);
    const lines = readFileSync(config.journalPath, "utf8").split("\n").slice(0, -1);
    writeFileSync(config.journalPath, `${[lines[0]!, lines[1]!.replace('"n":1', '"n":7'), lines[2]!].join("\n")}\n`);
    await expectRefused(config, "checkpoint_digest_mismatch");
  });

  test("journal が控えより長い所での digest の違い: 控えの seq の所の digest が違えば、ahead にせず拒む", async () => {
    const config = await initialised();
    await appendRows(config, 2);
    const lines = readFileSync(config.journalPath, "utf8").split("\n").slice(0, -1);
    // 控えは seq 2。1 行目を書き換え、さらに 3 行目を足す（journal は控えより長い）。
    const rewritten = [lines[0]!, lines[1]!.replace('"n":1', '"n":7'), lines[2]!, rowLine(3)];
    writeFileSync(config.journalPath, `${rewritten.join("\n")}\n`);
    await expectRefused(config, "checkpoint_digest_mismatch");
  });

  test("控えより進んだ正しい journal: ahead として控えを journal の最後の行まで進めて続け、journal は変えない", async () => {
    const config = await initialised();
    await appendRows(config, 1);
    const stale = readFileSync(config.checkpointPath, "utf8");
    const journal = await openM(config);
    await journal.append({ paymentId: "pay-2", event: "created" });
    await journal.append({ paymentId: "pay-3", event: "created" });
    await journal.close();
    writeFileSync(config.checkpointPath, stale);
    const journalBytes = readFileSync(config.journalPath);
    const reopened = await openM(config);
    expect(reopened.startup).toBe("ahead");
    expect(readFileSync(config.journalPath).equals(journalBytes)).toBe(true);
    expect(checkpointFileOf(config)).toEqual({ v: 1, deploymentId: TEST_DEPLOYMENT_ID, seq: 3, digest: chainOf(journalBytes.toString("utf8"))[3] });
    expect(reopened.syncedCheckpoint().seq).toBe(3);
    // 続けて書ける（次の行も控えに載る）。
    await reopened.append({ paymentId: "pay-4", event: "created" });
    expect(checkpointFileOf(config).seq).toBe(4);
  });
});

describe("ほかの書き手（testnet の journal の道）は印のある journal を拒む", () => {
  // この試験が固定するのは、作業ツリーの今の testnet の道（`openJournal`）。基のコミットの実行ファイルが同じく拒むことの証拠は、
  // タスクの文書（P-T0 (2)）に記録してある。
  test("current testnet path refuses a marked journal: 今の testnet の openJournal は、見出しと正しい行を持つ journal を byte offset 0 で拒み、1 バイトも書かない", async () => {
    const config = await initialised();
    await appendRows(config, 2);
    const before = readFileSync(config.journalPath);
    const error = await rejection(() => openJournal({ journalPath: config.journalPath }));
    expect(error).toBeInstanceOf(JournalCorruptError);
    expect({ reason: (error as JournalCorruptError).reason, byteOffset: (error as JournalCorruptError).byteOffset }).toEqual({ reason: "invalid_record", byteOffset: 0 });
    expect(readFileSync(config.journalPath).equals(before)).toBe(true);
    // 見出しだけの journal も同じ。
    const fresh = await initialised();
    const headerOnly = readFileSync(fresh.journalPath);
    expect(((await rejection(() => openJournal({ journalPath: fresh.journalPath }))) as JournalCorruptError).byteOffset).toBe(0);
    expect(readFileSync(fresh.journalPath).equals(headerOnly)).toBe(true);
  });

  test("testnet の journal はそのまま再生でき（同じ記録・同じバイト列）、mainnet の形はそれを見出しの無い journal として拒む", async () => {
    const dir = tempDir();
    const journalPath = path.join(dir, "journal.ndjson");
    const first = await openJournal({ journalPath });
    await first.append({ paymentId: "pay-1", event: "created", patch: { a: 1 } });
    await first.append({ paymentId: "pay-1", event: "source_pending" });
    const records = first.records;
    await first.close();
    const bytes = readFileSync(journalPath);
    const again = await openJournal({ journalPath });
    expect(again.records).toEqual(records);
    await again.close();
    expect(readFileSync(journalPath).equals(bytes)).toBe(true);
    const config = { ...configIn(dir), journalPath };
    writeFileSync(config.checkpointPath, "x");
    await expectRefused(config, "header_missing");
  });

  test("返金の一覧の道具（読むだけ）は、印のある journal の見出しを行として読まない（P-T5c: 見出しを飛ばし、行は 2 行目から seq 1 で読む）", async () => {
    const config = await initialised();
    await appendRows(config, 1);
    const text = readFileSync(config.journalPath, "utf8");
    const records = recordsOf(text);
    expect(records.length).toBeGreaterThan(0);
    expect(records[0]!.seq).toBe(1);
    expect(records.every((record) => !Object.hasOwn(record, "journal_feature"))).toBe(true);
    // 見出しに似た 1 行目（印の名前を持つが正準の形でない）は、行としても見出しとしても読まない。
    const [, ...rest] = text.split("\n");
    expect(() => recordsOf([JSON.stringify({ journal_feature: { name: "x" } }), ...rest].join("\n"))).toThrow(/not the canonical header line/);
  });
});

describe("mainnet の形の Router は journal を作らず、開く時に検査する", () => {
  const ENV = {
    ROUTER_REFUND_OPERATOR_TOKEN: "test-refund-operator-token-0123456789abcdef",
    ROUTER_INBOUND_FACILITATOR_TOKEN: "test-inbound-facilitator-token-0123456789abcdef",
    ROUTER_INBOUND_EVIDENCE_RPC_URL: "https://evidence-rpc.example/v1/test-key",
  };
  const capabilities = { evmSigning: createRealEvmCapability(generatePrivateKey()).capability("eip155:8453") };

  test("journal が無い置き場所では起動しない（journal・lock・控え・ディレクトリを作らない）", async () => {
    const dir = tempDir();
    const config = configIn(path.join(dir, "missing-mount"));
    const error = await rejection(() => openMainnetRouter(config, BUNDLE, capabilities, ENV, () => {}));
    expect((error as MainnetJournalRefusedError).reason).toBe("journal_missing");
    expect(readdirSync(dir)).toEqual([]);
  });

  test("wrong deployment の journal では起動しない。初期化した journal では起動し、控えは equal", async () => {
    const config = await initialised();
    const other: MainnetRuntimeConfig = { ...config, router: { ...config.router, deploymentId: OTHER_DEPLOYMENT_ID } };
    const before = bytesOf(config);
    const error = await rejection(() => openMainnetRouter(other, BUNDLE, capabilities, ENV, () => {}));
    expect((error as MainnetJournalRefusedError).reason).toBe("header_wrong_deployment");
    expect(bytesOf(config)).toEqual(before);
    const router = await openMainnetRouter(config, BUNDLE, capabilities, ENV, () => {});
    await router.close();
    expect(checkpointFileOf(config).seq).toBe(readFileSync(config.journalPath, "utf8").split("\n").length - 2);
  });
});

describe("設定: 控えのパス", () => {
  const load = (env: Record<string, string | undefined>): unknown => mainnetRuntimeConfigOfDocument(validMainnetRaw().document, env, { constants: BUNDLE });

  test("控えのパスは必須", () => {
    const env: Record<string, string | undefined> = { ...validMainnetRaw().env };
    delete env[MAINNET_CHECKPOINT_PATH_ENV];
    expect(() => load(env)).toThrow(/mainnet shape requires ROUTER_JOURNAL_CHECKPOINT_PATH/);
  });

  test.each([
    ["journal と同じ", "runtime/mainnet-journal.ndjson"],
    ["lock と同じ", "runtime/journal.lock"],
  ])("控えのパスが %s なら拒む", (_name, value) => {
    expect(() => load({ ...validMainnetRaw().env, [MAINNET_CHECKPOINT_PATH_ENV]: value })).toThrow(/ROUTER_JOURNAL_CHECKPOINT_PATH must be a path other than the journal/);
  });
});

/** 控えを 1 行前に戻した（`ahead` の）状態を作る: 2 行を追記し、控えを 1 行目の時の中身に戻す。 */
async function aheadState(): Promise<MainnetRuntimeConfig> {
  const config = await initialised();
  await appendRows(config, 1);
  const stale = readFileSync(config.checkpointPath);
  const journal = await openM(config);
  await journal.append({ paymentId: "pay-2", event: "created" });
  await journal.close();
  writeFileSync(config.checkpointPath, stale);
  return config;
}

/** 名前の一覧（並べた）。 */
function namesIn(dir: string): string[] {
  return readdirSync(dir).sort();
}

describe("起動の耐久の順（1 つずつの操作）", () => {
  test("equal: lock → journal を開く → 控えを読む → journal の fd を fsync → journal と控えのディレクトリを fsync（控えは書かない）", async () => {
    const config = await initialised();
    await appendRows(config, 1);
    const { fs, ops } = recordingFs();
    await openM(config, fs);
    expect(ops).toEqual(startupOps(path.basename(path.dirname(config.journalPath))));
  });

  test("journal と控えが別のディレクトリ: 起動はそれぞれのディレクトリを fsync する", async () => {
    const base = configIn(tempDir());
    const checkpointDir = tempDir();
    const config: MainnetRuntimeConfig = { ...base, checkpointPath: path.join(checkpointDir, "journal.checkpoint.json") };
    await initMainnetJournal(config, BUNDLE);
    const { fs, ops } = recordingFs();
    await openM(config, fs);
    expect(ops.filter((op) => op.startsWith("fsyncDir:"))).toEqual([`fsyncDir:${path.basename(path.dirname(config.journalPath))}`, `fsyncDir:${path.basename(checkpointDir)}`]);
  });

  test("ahead: journal の fd とディレクトリを fsync した**後**に、控えを進める", async () => {
    const config = await aheadState();
    const { fs, ops } = recordingFs();
    const journal = await openM(config, fs);
    expect(journal.startup).toBe("ahead");
    const dir = path.basename(path.dirname(config.journalPath));
    expect(ops).toEqual([...startupOps(dir), ...checkpointWriteOps(dir)]);
  });

  test.each([
    ["journal の fd の fsync", (op: string, name: string) => op === "fsyncFile" && name === "journal.ndjson"],
    ["控えの一時ファイルを作る", (op: string) => op === "open(create)"],
    ["控えの一時ファイルの fsync", (op: string, name: string) => op === "fsyncFile" && name.endsWith(".cp.tmp")],
    ["控えの rename", (op: string) => op === "rename"],
  ])("ahead の回復の途中で失敗（%s）: 起動は失敗し、journal と控えは変わらず、一時ファイルも残らず、lock は返る", async (_name, fail) => {
    const config = await aheadState();
    const before = bytesOf(config);
    const names = namesIn(path.dirname(config.journalPath));
    const { fs } = recordingFs(fail);
    const error = await rejection(() => openM(config, fs));
    expect((error as { code?: string }).code).toBe("EINJECTED");
    expect(bytesOf(config)).toEqual(before);
    expect(namesIn(path.dirname(config.journalPath))).toEqual(names);
    // lock は返っている（次の起動は回復して続ける）。
    expect((await openM(config)).startup).toBe("ahead");
  });

  test("追記: 行の fd の fsync が失敗 → 追記は失敗（row_write_failed）、控えは進まず、writer は止まる", async () => {
    const config = await initialised();
    let armed = false;
    const { fs } = recordingFs((op, name) => armed && op === "fsyncFile" && name === "journal.ndjson");
    const journal = await openM(config, fs);
    armed = true;
    expect((await rejection(() => journal.append({ paymentId: "pay-1", event: "created" }))).message).toMatch(/injected crash at fsyncFile/);
    expect(journal.appendFailure()).toBe("row_write_failed");
    expect(checkpointFileOf(config).seq).toBe(0);
    expect(await rejection(() => journal.append({ paymentId: "pay-2", event: "created" }))).toBeInstanceOf(JournalUnusableError);
  });

  test("追記: 控えのディレクトリの fsync が失敗 → 追記は CheckpointSyncError、writer は止まる", async () => {
    const config = await initialised();
    let armed = false;
    const { fs } = recordingFs((op) => armed && op === "fsyncDir");
    const journal = await openM(config, fs);
    armed = true;
    expect(await rejection(() => journal.append({ paymentId: "pay-1", event: "created" }))).toBeInstanceOf(CheckpointSyncError);
    expect(journal.appendFailure()).toBe("checkpoint_sync_failed");
    expect(journal.records).toEqual([]);
    expect(await rejection(() => journal.append({ paymentId: "pay-2", event: "created" }))).toBeInstanceOf(JournalUnusableError);
  });

  test("拒否の時、journal の fd を閉じるのに失敗しても lock は返り、投げるのは拒否の理由", async () => {
    const config = await initialised();
    writeFileSync(config.journalPath, "");
    const { fs } = recordingFs((op, name) => op === "close" && name === "journal.ndjson");
    const error = await rejection(() => openM(config, fs));
    expect((error as MainnetJournalRefusedError).reason).toBe("journal_empty");
    // lock が返っていれば、次の opener は lock を取れる（同じ拒否になる）。
    expect((await rejection(() => openM(config))) as MainnetJournalRefusedError).toBeInstanceOf(MainnetJournalRefusedError);
  });

  test("lock の取り合い: 2 つ目の opener は拒まれ、1 つ目はそのまま書ける", async () => {
    const config = await initialised();
    const first = await openM(config);
    const before = bytesOf(config);
    expect(await rejection(() => openM(config))).toBeInstanceOf(JournalLockedError);
    expect(bytesOf(config)).toEqual(before);
    await first.append({ paymentId: "pay-1", event: "created" });
    expect(checkpointFileOf(config).seq).toBe(1);
  });
});

describe("控えの一時ファイル", () => {
  test("前の決まった名前（<控え>.tmp）の無関係なファイルは、追記と ahead の回復の後もバイト列が変わらない", async () => {
    const config = await initialised();
    const unrelated = `${config.checkpointPath}.tmp`;
    writeFileSync(unrelated, "unrelated bytes\n");
    await appendRows(config, 2);
    writeFileSync(config.checkpointPath, checkpointTextOf({ v: 1, deploymentId: TEST_DEPLOYMENT_ID, seq: 1, digest: chainOf(readFileSync(config.journalPath, "utf8"))[1]! }));
    expect((await openM(config)).startup).toBe("ahead");
    expect(readFileSync(unrelated, "utf8")).toBe("unrelated bytes\n");
  });

  test("名前が控えの一時ファイルの形のファイルも、起動・追記・ahead の回復は消さない・書き換えない（持ち主は名前では分からない）", async () => {
    const config = await aheadState();
    const owned = [`${config.checkpointPath}.cp-0123456789abcdef.tmp`, `${config.checkpointPath}.init-0123456789abcdef.tmp`];
    for (const file of owned) writeFileSync(file, `bytes of ${path.basename(file)}\n`);
    const journal = await openM(config);
    expect(journal.startup).toBe("ahead");
    await journal.append({ paymentId: "pay-3", event: "created" });
    for (const file of owned) expect(readFileSync(file, "utf8")).toBe(`bytes of ${path.basename(file)}\n`);
  });
});

describe("置き場所の別名と、普通のファイルでないもの", () => {
  test("symlink のディレクトリを通して控えのパスが journal を指す: 解決したパスで重なりとして拒む（字面は違う）", async () => {
    const config = await initialised();
    const alias = path.join(tempDir(), "alias");
    symlinkSync(path.dirname(config.journalPath), alias);
    const before = bytesOf(config);
    for (const checkpointPath of [path.join(alias, "journal.ndjson"), path.join(alias, "journal.lock")]) {
      const error = await rejection(async () => openMainnetJournal({ journalPath: config.journalPath, checkpointPath, expect: mainnetJournalIdentityOf(config), managedStorage: await managedOf(config) }));
      expect((error as MainnetJournalRefusedError).reason).toBe("paths_invalid");
    }
    expect(bytesOf(config)).toEqual(before);
  });

  test("`./` を挟んだ同じパス・hard link の同じファイル: 拒む", async () => {
    const config = await initialised();
    const dotted = `${path.dirname(config.journalPath)}${path.sep}.${path.sep}journal.ndjson`;
    const dotError = await rejection(async () => openMainnetJournal({ journalPath: config.journalPath, checkpointPath: dotted, expect: mainnetJournalIdentityOf(config), managedStorage: await managedOf(config) }));
    expect((dotError as MainnetJournalRefusedError).reason).toBe("paths_invalid");
    const hard = path.join(path.dirname(config.journalPath), "hard.json");
    linkSync(config.journalPath, hard);
    const hardError = await rejection(async () => openMainnetJournal({ journalPath: config.journalPath, checkpointPath: hard, expect: mainnetJournalIdentityOf(config), managedStorage: await managedOf(config) }));
    expect((hardError as MainnetJournalRefusedError).reason).toBe("paths_invalid");
  });

  test("初期化: symlink のディレクトリを通した別名・無い親のディレクトリでは何も作らない", async () => {
    const config = configIn(tempDir());
    const alias = path.join(tempDir(), "alias");
    symlinkSync(path.dirname(config.journalPath), alias);
    const aliased = await rejection(() => initMainnetJournal({ ...config, checkpointPath: path.join(alias, "journal.ndjson") }, BUNDLE));
    expect((aliased as MainnetJournalRefusedError).reason).toBe("paths_invalid");
    const missing = await rejection(() => initMainnetJournal({ ...config, checkpointPath: path.join(path.dirname(config.journalPath), "absent", "c.json") }, BUNDLE));
    expect((missing as MainnetJournalRefusedError).reason).toBe("paths_invalid");
    const fileParent = path.join(tempDir(), "a-file");
    writeFileSync(fileParent, "x");
    const notDirectory = await rejection(() => initMainnetJournal({ ...config, checkpointPath: path.join(fileParent, "c.json") }, BUNDLE));
    expect((notDirectory as MainnetJournalRefusedError).reason).toBe("paths_invalid");
    expect(readdirSync(path.dirname(config.journalPath))).toEqual([]);
  });

  test("journal・控えが symlink、控えがディレクトリ: 拒む", async () => {
    const config = await initialised();
    const elsewhere = tempDir();
    const realJournal = path.join(elsewhere, "real.ndjson");
    const realCheckpoint = path.join(elsewhere, "real.json");
    writeFileSync(realJournal, readFileSync(config.journalPath));
    writeFileSync(realCheckpoint, readFileSync(config.checkpointPath));
    rmSync(config.checkpointPath);
    symlinkSync(realCheckpoint, config.checkpointPath);
    await expectRefused(config, "checkpoint_not_file");
    rmSync(config.checkpointPath);
    mkdirSync(config.checkpointPath);
    await expectRefused(config, "checkpoint_not_file");
    rmSync(config.checkpointPath, { recursive: true });
    writeFileSync(config.checkpointPath, readFileSync(realCheckpoint));
    rmSync(config.journalPath);
    symlinkSync(realJournal, config.journalPath);
    await expectRefused(config, "journal_not_file");
  });

  test("控えが socket（開くと止まる・失敗する種類）: 開く前に lstat の種類で拒む", async () => {
    const config = await initialised();
    rmSync(config.checkpointPath);
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(config.checkpointPath, resolve));
    try {
      await expectRefused(config, "checkpoint_not_file");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test.each(["journal", "checkpoint"] as const)("%s: lstat の後に symlink に差し替えられても辿らない（O_NOFOLLOW）", async (which) => {
    const config = await initialised();
    const target = which === "journal" ? config.journalPath : config.checkpointPath;
    const real = path.join(tempDir(), "real");
    writeFileSync(real, readFileSync(target));
    rmSync(target);
    symlinkSync(real, target);
    // lstat は、差し替えの前の普通のファイル（今の実体と同じもの）を見たことにする。
    const racing: DurableFs = { ...nodeDurableFs, lstat: async (file) => nodeDurableFs.lstat(isPath(file, target) ? real : file) };
    const error = await rejection(() => openM(config, racing));
    expect((error as MainnetJournalRefusedError).reason).toBe(which === "journal" ? "journal_not_file" : "checkpoint_not_file");
  });

  test.each(["journal", "checkpoint"] as const)("%s: 開いた fd が lstat で見たファイルと違えば拒む", async (which) => {
    const config = await initialised();
    const target = which === "journal" ? config.journalPath : config.checkpointPath;
    const other: DurableFs = {
      ...nodeDurableFs,
      lstat: async (file) => {
        const stat = await nodeDurableFs.lstat(file);
        return isPath(file, target) && stat !== undefined ? { ...stat, ino: `${stat.ino}9` } : stat;
      },
    };
    const error = await rejection(() => openM(config, other));
    expect((error as MainnetJournalRefusedError).reason).toBe(which === "journal" ? "journal_not_file" : "checkpoint_not_file");
  });
});

/** 大文字と小文字を区別しないディレクトリを真似る fs（名前を小文字にしてから実際の操作をする。試験の名前は全て小文字）。 */
function caseInsensitiveFs(): DurableFs {
  const fold = (file: string): string => path.join(path.dirname(file), path.basename(file).toLowerCase());
  const base = nodeDurableFs;
  return {
    ...base,
    lstat: (file) => base.lstat(fold(file)),
    realpath: (file) => base.realpath(fold(file)),
    lock: (file) => base.lock(fold(file)),
    open: (file, mode) => base.open(fold(file), mode),
    rename: (from, to) => base.rename(fold(from), fold(to)),
    link: (from, to) => base.link(fold(from), fold(to)),
    unlink: (file) => base.unlink(fold(file)),
  };
}

describe("lock のファイルの同一性と、解決した親", () => {
  test("大文字と小文字を区別しないディレクトリ: 控えのパス `JOURNAL.LOCK` は名前の検査を通るが lock のファイルそのもの → 回復・追記の前に拒む", async () => {
    const base = configIn(tempDir());
    const config: MainnetRuntimeConfig = { ...base, checkpointPath: path.join(path.dirname(base.journalPath), "JOURNAL.LOCK") };
    const fs = caseInsensitiveFs();
    await initMainnetJournal(config, BUNDLE, { fs, now: () => Date.parse(AT) });
    const lockFile = path.join(path.dirname(config.journalPath), "journal.lock");
    const before = readFileSync(lockFile);
    const error = await rejection(() => openM(config, fs));
    expect((error as MainnetJournalRefusedError).reason).toBe("paths_invalid");
    expect(error.message).toMatch(/lock file is the journal or the checkpoint/);
    expect(readFileSync(lockFile).equals(before)).toBe(true);
  });

  test("控えの置き換えの度に: 控えの名前が lock のファイルを指していれば置き換えず、追記は CheckpointSyncError", async () => {
    const config = await initialised();
    const lockFile = path.join(path.dirname(config.journalPath), "journal.lock");
    let armed = false;
    const { fs, ops } = recordingFs(() => false, { ...nodeDurableFs, lstat: async (file) => nodeDurableFs.lstat(armed && isPath(file, config.checkpointPath) ? lockFile : file) });
    const journal = await openM(config, fs);
    armed = true;
    const before = readFileSync(config.checkpointPath);
    expect(await rejection(() => journal.append({ paymentId: "pay-1", event: "created" }))).toBeInstanceOf(CheckpointSyncError);
    expect(ops.filter((op) => op.startsWith("rename:"))).toEqual([]);
    expect(readFileSync(config.checkpointPath).equals(before)).toBe(true);
  });

  test("symlink の後の `..`: lock・一時ファイル・控えは、解決した親（実際のディレクトリ）に置く（字面の path.join の親ではない）", async () => {
    const base = tempDir();
    mkdirSync(path.join(base, "real", "sub"), { recursive: true });
    symlinkSync(path.join(base, "real", "sub"), path.join(base, "link"));
    const spelled = (name: string): string => `${base}${path.sep}link${path.sep}..${path.sep}${name}`;
    const config: MainnetRuntimeConfig = { ...configIn(base), journalPath: spelled("journal.ndjson"), checkpointPath: spelled("journal.checkpoint.json") };
    // 作る・置き換える・fsync するパスの親を全て記録する。
    const touched: string[] = [];
    const watching: DurableFs = {
      ...nodeDurableFs,
      open: (file, mode) => {
        if (mode !== "read") touched.push(path.dirname(file));
        return nodeDurableFs.open(file, mode);
      },
      lock: (file) => {
        touched.push(path.dirname(file));
        return nodeDurableFs.lock(file);
      },
      rename: (from, to) => {
        touched.push(path.dirname(from), path.dirname(to));
        return nodeDurableFs.rename(from, to);
      },
      link: (from, to) => {
        touched.push(path.dirname(from), path.dirname(to));
        return nodeDurableFs.link(from, to);
      },
      fsyncDir: (dir) => {
        touched.push(dir);
        return nodeDurableFs.fsyncDir(dir);
      },
    };
    await initMainnetJournal(config, BUNDLE, { fs: watching, now: () => Date.parse(AT) });
    const journal = await openM(config, watching);
    await journal.append({ paymentId: "pay-1", event: "created" });
    expect([...new Set(touched)]).toEqual([realpathSync(path.join(base, "real"))]);
    expect(namesIn(base)).toEqual(["link", "real"]);
    expect(namesIn(path.join(base, "real"))).toEqual(["journal.checkpoint.json", "journal.lock", "journal.ndjson", "sub"]);
    expect(checkpointFileOf({ ...config, checkpointPath: path.join(base, "real", "journal.checkpoint.json") }).seq).toBe(1);
  });
});

/** 木の中の全てのファイルとそのバイト列（symlink は辿らない）。 */
function treeOf(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      const stat = lstatSync(full);
      if (stat.isDirectory()) walk(full);
      else out[path.relative(root, full)] = stat.isFile() ? readFileSync(full).toString("hex") : "(link)";
    }
  };
  walk(root);
  return out;
}

describe("Router が管理するディレクトリの中には置かない", () => {
  const scenarios: [string, (dir: string) => { config: MainnetRuntimeConfig; fs?: DurableFs }][] = [
    ["journal が vault の中", (dir) => { const c = configIn(dir); mkdirSync(c.router.handover.vaultDir); return { config: { ...c, journalPath: path.join(c.router.handover.vaultDir, "journal.ndjson") } }; }],
    ["控えが vault の中", (dir) => { const c = configIn(dir); mkdirSync(c.router.handover.vaultDir); return { config: { ...c, checkpointPath: path.join(c.router.handover.vaultDir, "journal.checkpoint.json") } }; }],
    ["控えが注文の控えのディレクトリの中（消される日付の名前）", (dir) => { const c = configIn(dir); mkdirSync(path.join(dir, "handover-orders")); return { config: { ...c, checkpointPath: path.join(dir, "handover-orders", "2000-01-01.ndjson") } }; }],
    ["vault が journal の親そのもの", (dir) => { const c = configIn(dir); return { config: { ...c, router: { ...c.router, handover: { ...c.router.handover, vaultDir: dir } } } }; }],
    ["vault の symlink の別名（字面は重ならない）", (dir) => {
      const c = configIn(dir);
      mkdirSync(path.join(dir, "real-vault"));
      symlinkSync(path.join(dir, "real-vault"), path.join(dir, "vault-alias"));
      return { config: { ...c, journalPath: path.join(dir, "real-vault", "journal.ndjson"), router: { ...c.router, handover: { ...c.router.handover, vaultDir: path.join(dir, "vault-alias") } } } };
    }],
    ["大文字と小文字を区別しないディレクトリでの vault の別の綴り", (dir) => {
      const c = configIn(dir);
      mkdirSync(path.join(dir, "vault"));
      return { config: { ...c, journalPath: path.join(dir, "vault", "journal.ndjson"), router: { ...c.router, handover: { ...c.router.handover, vaultDir: path.join(dir, "VAULT") } } }, fs: caseInsensitiveFs() };
    }],
  ];

  test.each(scenarios)("%s: 初期化は何も作らず、開く時は lock も作らずに拒み、バイト列は変わらない", async (_name, make) => {
    const dir = tempDir();
    const { config, fs } = make(dir);
    const before = treeOf(dir);
    const initError = await rejection(() => initMainnetJournal(config, BUNDLE, { now: () => Date.parse(AT), ...(fs === undefined ? {} : { fs }) }));
    expect((initError as MainnetJournalRefusedError).reason).toBe("paths_invalid");
    expect(initError.message).toMatch(/a directory the Router manages \(handover (vault|orders ledger)\)/);
    expect(treeOf(dir)).toEqual(before);
    // 規則を持たない作り方で journal と控えを置いてから、開く。
    await initMainnetJournalFiles({ journalPath: config.journalPath, checkpointPath: config.checkpointPath, identity: mainnetJournalIdentityOf(config), at: AT, managedStorage: [], ...(fs === undefined ? {} : { fs }) });
    const placed = treeOf(dir);
    const openError = await rejection(() => openM(config, fs));
    expect((openError as MainnetJournalRefusedError).reason).toBe("paths_invalid");
    expect(treeOf(dir)).toEqual(placed);
  });

  test.each([
    ["journal が vault の中", { ROUTER_JOURNAL_PATH: "runtime/handover-vault/journal.ndjson" }],
    ["控えが vault の中", { [MAINNET_CHECKPOINT_PATH_ENV]: "runtime/handover-vault/c.json" }],
    ["控えが注文の控えのディレクトリの中", { [MAINNET_CHECKPOINT_PATH_ENV]: "runtime/handover-orders/2000-01-01.ndjson" }],
  ])("設定の読み取り（字面）: %s なら拒む", (_name, change) => {
    const raw = validMainnetRaw();
    const env = { ...raw.env, ROUTER_JOURNAL_PATH: "runtime/mainnet-journal.ndjson", ...change };
    expect(() => mainnetRuntimeConfigOfDocument(raw.document, env, { constants: BUNDLE })).toThrow(/a directory the Router manages \(handover (vault|orders ledger)\)/);
  });

  test("管理されるディレクトリが journal の親の中にあるのは受ける（注文の控えは作りの上で journal の隣）", () => {
    const raw = validMainnetRaw();
    // 検査は最後の「まだ使えない」の拒否まで進む（管理されるディレクトリの規則では落ちない）。
    expect(() => mainnetRuntimeConfigOfDocument(raw.document, { ...raw.env, ROUTER_JOURNAL_PATH: "runtime/mainnet-journal.ndjson" }, { constants: BUNDLE })).toThrow(/mainnet shape is not yet supported/);
    expect(mainnetManagedStorageForConfigCheckOf(syntheticMainnetRuntimeConfig()).map((storage) => storage.name)).toEqual(["handover vault", "handover orders ledger"]);
  });

  test.each(["journal", "checkpoint"] as const)("%s のパスがディレクトリの形（末尾の区切り）: 設定・初期化・開く時に拒む", async (which) => {
    const dir = tempDir();
    const base = configIn(dir);
    const config: MainnetRuntimeConfig = which === "journal" ? { ...base, journalPath: `${base.journalPath}${path.sep}` } : { ...base, checkpointPath: `${base.checkpointPath}${path.sep}` };
    expect((await rejection(() => initMainnetJournal(config, BUNDLE))) as MainnetJournalRefusedError).toMatchObject({ reason: "paths_invalid" });
    expect(readdirSync(dir)).toEqual([]);
    expect((await rejection(() => openM(config))) as MainnetJournalRefusedError).toMatchObject({ reason: "paths_invalid" });
    const raw = validMainnetRaw();
    const key = which === "journal" ? "ROUTER_JOURNAL_PATH" : MAINNET_CHECKPOINT_PATH_ENV;
    expect(() => mainnetRuntimeConfigOfDocument(raw.document, { ...raw.env, [key]: "runtime/x/" }, { constants: BUNDLE })).toThrow(ConfigError);
  });
});

describe("管理されるディレクトリどうし（vault と注文の控え）は重ならない", () => {
  const ENV = {
    ROUTER_REFUND_OPERATOR_TOKEN: "test-refund-operator-token-0123456789abcdef",
    ROUTER_INBOUND_FACILITATOR_TOKEN: "test-inbound-facilitator-token-0123456789abcdef",
    ROUTER_INBOUND_EVIDENCE_RPC_URL: "https://evidence-rpc.example/v1/test-key",
  };
  const capabilities = { evmSigning: createRealEvmCapability(generatePrivateKey()).capability("eip155:8453") };
  const withVault = (config: MainnetRuntimeConfig, vaultDir: string): MainnetRuntimeConfig => ({ ...config, router: { ...config.router, handover: { ...config.router.handover, vaultDir } } });

  test.each([
    ["vault が注文の控えのディレクトリそのもの", (dir: string) => path.join(dir, "handover-orders")],
    ["vault が注文の控えのディレクトリの中", (dir: string) => path.join(dir, "handover-orders", "vault")],
    ["注文の控えのディレクトリが vault の中（vault が journal の親）", (dir: string) => dir],
    ["vault が注文の控えのディレクトリの symlink の別名", (dir: string) => {
      mkdirSync(path.join(dir, "handover-orders"));
      symlinkSync(path.join(dir, "handover-orders"), path.join(dir, "vault-alias"));
      return path.join(dir, "vault-alias");
    }],
  ])("起動（実際のディレクトリ）: %s なら、どの部品も作る・消す前に拒む", async (_name, vaultOf) => {
    const initialisedConfig = await initialised();
    const dir = path.dirname(initialisedConfig.journalPath);
    const config = withVault(initialisedConfig, vaultOf(dir));
    writeFileSync(path.join(dir, "unrelated.txt"), "keep\n");
    const before = treeOf(dir);
    const error = await rejection(() => openMainnetRouter(config, BUNDLE, capabilities, ENV, () => {}));
    expect(error).toBeInstanceOf(ConfigError);
    expect(error.message).toMatch(/the directories the Router manages must not be the same or inside one another \(handover vault, handover orders ledger\)/);
    expect(treeOf(dir)).toEqual(before);
  });

  test.each([
    ["vault が注文の控えのディレクトリそのもの", "runtime/handover-orders", /must not be the same or inside one another/],
    ["vault が注文の控えのディレクトリの中", "runtime/handover-orders/vault", /must not be the same or inside one another/],
    // 注文の控えは journal の親の中なので、それを含む vault は journal の規則が先に拒む。
    ["注文の控えのディレクトリが vault の中", "runtime", /a directory the Router manages \(handover vault\)/],
  ])("設定の読み取り（字面）: %s なら拒む", (_name, vaultDir, message) => {
    const raw = validMainnetRaw();
    const document = { ...raw.document, router: { ...(raw.document["router"] as Record<string, unknown>), handover: { ...((raw.document["router"] as Record<string, unknown>)["handover"] as Record<string, unknown>), vaultDir } } };
    expect(() => mainnetRuntimeConfigOfDocument(document, { ...raw.env, ROUTER_JOURNAL_PATH: "runtime/mainnet-journal.ndjson" }, { constants: BUNDLE })).toThrow(message);
  });

  test("起動: 注文の控えは解決した journal の親に置く（symlink の後の `..` を字面で読まない）", async () => {
    const base = tempDir();
    mkdirSync(path.join(base, "real", "sub"), { recursive: true });
    symlinkSync(path.join(base, "real", "sub"), path.join(base, "link"));
    const spelled = (name: string): string => `${base}${path.sep}link${path.sep}..${path.sep}${name}`;
    const config: MainnetRuntimeConfig = withVault({ ...configIn(base), journalPath: spelled("journal.ndjson"), checkpointPath: spelled("journal.checkpoint.json") }, path.join(base, "vault"));
    await initMainnetJournal(config, BUNDLE, { now: () => Date.parse(AT) });
    const router = await openMainnetRouter(config, BUNDLE, capabilities, ENV, () => {});
    await router.close();
    expect(existsSync(path.join(base, "real", "handover-orders"))).toBe(true);
    expect(existsSync(path.join(base, "handover-orders"))).toBe(false);
  });

  test("起動: 注文の控えは日付のファイルの symlink を辿らない形で開く（mainnet の形の合成だけが渡す）", async () => {
    const config = withVault(await initialised(), path.join(tempDir(), "vault"));
    const spy = vi.spyOn(QuoteLedger, "open");
    try {
      const router = await openMainnetRouter(config, BUNDLE, capabilities, ENV, () => {});
      await router.close();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[0]).toMatchObject({ refuseSymlinkFiles: true });
    } finally {
      spy.mockRestore();
    }
  });

  test("初期化と開く時も解決した一覧を使う: symlink の後の `..` の journal で、控えが実際の注文の控えのディレクトリの中なら、何も作らずに拒む", async () => {
    const base = tempDir();
    mkdirSync(path.join(base, "real", "sub"), { recursive: true });
    mkdirSync(path.join(base, "real", "handover-orders"));
    symlinkSync(path.join(base, "real", "sub"), path.join(base, "link"));
    // 字面の journal の親は `base`（字面の注文の控えは `base/handover-orders`）、実際の親は `base/real`。控えは実際の注文の控えの中。
    const config: MainnetRuntimeConfig = withVault(
      { ...configIn(base), journalPath: `${base}${path.sep}link${path.sep}..${path.sep}journal.ndjson`, checkpointPath: path.join(base, "real", "handover-orders", "journal.checkpoint.json") },
      path.join(base, "vault"),
    );
    const before = treeOf(base);
    const initError = await rejection(() => initMainnetJournal(config, BUNDLE, { now: () => Date.parse(AT) }));
    expect(initError).toMatchObject({ reason: "paths_invalid" });
    expect(initError.message).toMatch(/a directory the Router manages \(handover orders ledger\)/);
    expect(treeOf(base)).toEqual(before);
    // 別の手段で置かれた journal と控えも、開く時に拒む。
    await initMainnetJournalFiles({ journalPath: config.journalPath, checkpointPath: config.checkpointPath, identity: mainnetJournalIdentityOf(config), at: AT, managedStorage: [] });
    const openError = await rejection(() => openM(config));
    expect(openError).toMatchObject({ reason: "paths_invalid" });
    expect(openError.message).toMatch(/a directory the Router manages \(handover orders ledger\)/);
  });
});

describe("初期化の途中の衝突と案内", () => {
  test("控えを作った後に journal の名前を別の誰かが作った: この実行が作った控えだけを消し、相手の journal は触らない", async () => {
    const config = configIn(tempDir());
    const fs: DurableFs = {
      ...nodeDurableFs,
      link: async (from, to) => {
        if (isPath(to, config.journalPath)) writeFileSync(config.journalPath, "someone else's journal\n");
        return nodeDurableFs.link(from, to);
      },
    };
    const error = await rejection(() => initMainnetJournal(config, BUNDLE, { fs }));
    expect((error as JournalInitRefusedError).reason).toBe("journal_exists");
    expect(error.message).toMatch(/the checkpoint created by this run was removed/);
    expect(readFileSync(config.journalPath, "utf8")).toBe("someone else's journal\n");
    expect(existsSync(config.checkpointPath)).toBe(false);
    expect(namesIn(path.dirname(config.journalPath))).toEqual(["journal.ndjson"]);
  });

  test("その間に控えが書き換えられていたら消さず、確かめるよう案内する", async () => {
    const config = configIn(tempDir());
    const fs: DurableFs = {
      ...nodeDurableFs,
      link: async (from, to) => {
        if (isPath(to, config.journalPath)) {
          writeFileSync(config.journalPath, "someone else's journal\n");
          writeFileSync(config.checkpointPath, "changed\n");
        }
        return nodeDurableFs.link(from, to);
      },
    };
    const error = await rejection(() => initMainnetJournal(config, BUNDLE, { fs }));
    expect(error.message).toMatch(/left in place: inspect the checkpoint path/);
    expect(readFileSync(config.checkpointPath, "utf8")).toBe("changed\n");
  });

  test("控えだけがある: 途中で止まった初期化かもしれないことと、確かめることを案内する（パスは出さない）", async () => {
    const config = configIn(tempDir());
    writeFileSync(config.checkpointPath, "x");
    const error = await rejection(() => initMainnetJournal(config, BUNDLE));
    expect(error.message).toMatch(/an earlier initialisation may have stopped after creating the checkpoint/);
    expect(error.message).not.toContain(path.dirname(config.checkpointPath));
  });

  test("CLI の失敗の文: 決まった拒否の文はそのまま、ファイルの操作の生の文（パスを含む）は符号だけ", () => {
    const raw = Object.assign(new Error("ENOENT: no such file or directory, open '/configured/secret/location/journal.ndjson'"), { code: "ENOENT" });
    expect(initErrorTextOf(raw)).toBe("journal init failed (ENOENT)");
    expect(initErrorTextOf(new Error("/configured/secret/location"))).toBe("journal init failed (unexpected error)");
    const refused = new JournalInitRefusedError("journal_exists", "a journal already exists at the journal path");
    expect(initErrorTextOf(refused)).toBe(refused.message);
  });
});

describe("書く側と読む側の正準の形（印のある journal）", () => {
  const rawJSON = (text: string): unknown => (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(text);

  test("JSON.rawJSON(\"1.00\"): 書けた行は読み直せる（検証済みの値の正準の形で書く）。testnet の journal は今までどおり呼ぶ側の直列化", async () => {
    const config = await initialised();
    const journal = await openM(config);
    await journal.append({ paymentId: "pay-1", event: "created", patch: { n: rawJSON("1.00") } as Record<string, unknown> });
    await journal.close();
    expect(readFileSync(config.journalPath, "utf8").split("\n")[1]).toMatch(/"patch":\{"n":1\}\}$/);
    expect((await openM(config)).records.map((record) => record.patch)).toEqual([{ n: 1 }]);
    const testnetPath = path.join(tempDir(), "journal.ndjson");
    const testnet = await openJournal({ journalPath: testnetPath });
    await testnet.append({ paymentId: "pay-1", event: "created", patch: { n: rawJSON("1.00") } as Record<string, unknown> });
    await testnet.close();
    expect(readFileSync(testnetPath, "utf8")).toMatch(/"patch":\{"n":1\.00\}\}\n$/);
  });

  test("有限でない数（JSON.rawJSON の 1e400・-1e400）: 追記を拒み、何も書かない", async () => {
    const config = await initialised();
    const journal = await openM(config);
    const before = bytesOf(config);
    for (const raw of ["1e400", "-1e400"]) {
      expect(await rejection(() => journal.append({ paymentId: "pay-1", event: "created", patch: { deep: [{ n: rawJSON(raw) }] } as Record<string, unknown> }))).toBeInstanceOf(JournalInvalidEntryError);
    }
    expect(bytesOf(config)).toEqual(before);
    // 拒否は書く前なので、writer は続けられる。
    await journal.append({ paymentId: "pay-1", event: "created" });
  });

  test("公開する記録は書いたバイト列から: rawJSON(\"-0\")・NaN（null になる）は、メモリの記録と開き直した記録が同じ", async () => {
    const config = await initialised();
    const journal = await openM(config);
    await journal.append({ paymentId: "pay-1", event: "created", patch: { z: rawJSON("-0"), nan: Number.NaN, e: rawJSON("1E2") } as Record<string, unknown> });
    const inMemory = journal.records;
    await journal.close();
    const reopened = (await openM(config)).records;
    expect(inMemory).toEqual(reopened);
    expect(Object.is(inMemory[0]!.patch["z"], 0)).toBe(true);
    expect(inMemory[0]!.patch).toEqual({ z: 0, nan: null, e: 100 });
  });

  test("数字の欄を逆順に数える Proxy: 書けた行は読み直せる", async () => {
    const config = await initialised();
    const reversed = new Proxy({ "1": "a", "2": "b", x: "c" } as Record<string, unknown>, { ownKeys: (target) => Reflect.ownKeys(target).reverse() });
    expect(JSON.stringify(reversed)).toBe('{"x":"c","2":"b","1":"a"}');
    const journal = await openM(config);
    await journal.append({ paymentId: "pay-1", event: "created", patch: reversed });
    await journal.close();
    expect((await openM(config)).records.map((record) => record.patch)).toEqual([{ "1": "a", "2": "b", x: "c" }]);
  });

  test("いろいろな記録の往復: 追記 → 開き直す → 同じ記録が再生され、控えの digest が同じ", async () => {
    let seed = 0x2545f491;
    const next = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 0x100000000;
    };
    const strings = ["", "plain", "日本語の文字列", "😀 emoji", "\ud800 lone high", "lone low \udc00", "quote \" back \\ slash", "ctrl \u0000\u001f\n\t", "  ", "é composed", "é decomposed"];
    const numbers = [0, -0, 1, -1, 1.5, 1e21, 1e-7, 5e-324, Number.MAX_SAFE_INTEGER, -Number.MAX_VALUE, 123456789.125];
    const pick = <T>(values: readonly T[]): T => values[Math.floor(next() * values.length)]!;
    const valueOf = (depth: number): unknown => {
      const roll = next();
      if (depth > 2 || roll < 0.3) return pick(strings);
      if (roll < 0.5) return pick(numbers);
      if (roll < 0.55) return rawJSON(pick(["-0", "1.50", "1E2", "0.000", "-0.0e5", "12345678901234567890"]));
      if (roll < 0.62) return pick([true, false, null]);
      if (roll < 0.75) return Array.from({ length: Math.floor(next() * 4) }, () => valueOf(depth + 1));
      const object: Record<string, unknown> = {};
      for (let index = 0; index < 1 + Math.floor(next() * 4); index += 1) object[pick(["10", "2", "0", "-1", "01", "1e3", "a", "日本", "\ud800", "__proto__x", "k"])] = valueOf(depth + 1);
      return object;
    };
    const config = await initialised();
    const journal = await openM(config);
    const expected: unknown[] = [];
    for (let index = 0; index < 40; index += 1) {
      const patch: Record<string, unknown> = { v: valueOf(0), w: valueOf(1) };
      // 期待: 呼ぶ側の直列化を読み、その値をもう一度直列化して読んだもの（-0 は 0、"1.50" は 1.5）。
      expected.push(JSON.parse(JSON.stringify(JSON.parse(JSON.stringify(patch)))));
      await journal.append({ paymentId: `pay-${pick(strings)}x`, event: `ev-${String(index)}`, patch });
    }
    const synced = journal.syncedCheckpoint();
    const inMemory = journal.records;
    await journal.close();
    const reopened = await openM(config);
    expect(reopened.startup).toBe("equal");
    expect(reopened.records.map((record) => record.patch)).toEqual(expected);
    // メモリの記録（追記が公開したもの）と、開き直して再生した記録が同じ。
    expect(inMemory).toEqual(reopened.records);
    expect(reopened.syncedCheckpoint()).toEqual(synced);
    expect(synced.digest).toBe(chainOf(readFileSync(config.journalPath, "utf8"))[40]);
  });

  test("`at` は ISO の時刻だけ: 書く時（時刻が ISO の形でない）と読む時（`at: \"yesterday\"`）に拒む。testnet は今のまま受ける", async () => {
    const config = await initialised();
    const journal = await openM(config);
    const before = bytesOf(config);
    const spy = vi.spyOn(Date.prototype, "toISOString").mockReturnValue("yesterday");
    try {
      expect(await rejection(() => journal.append({ paymentId: "pay-1", event: "created" }))).toBeInstanceOf(JournalInvalidEntryError);
    } finally {
      spy.mockRestore();
    }
    expect(bytesOf(config)).toEqual(before);
    await journal.close();
    const header = readFileSync(config.journalPath, "utf8");
    writeFileSync(config.journalPath, `${header}${JSON.stringify({ seq: 1, at: "yesterday", paymentId: "pay-1", event: "created", patch: {} })}\n`);
    await expectCorrupt(config, "invalid_record", Buffer.byteLength(header));
    const testnetPath = path.join(tempDir(), "journal.ndjson");
    writeFileSync(testnetPath, `${JSON.stringify({ seq: 1, at: "yesterday", paymentId: "pay-1", event: "created", patch: {} })}\n`);
    const testnet = await openJournal({ journalPath: testnetPath });
    expect(testnet.records.map((record) => record.at)).toEqual(["yesterday"]);
    await testnet.close();
  });
});

describe("既定のファイルの操作（nodeDurableFs）の開き方", () => {
  test("create は既にある名前に書かない（切り詰めない）。append は作らない。read・append は symlink を辿らない", async () => {
    const dir = tempDir();
    const existing = path.join(dir, "existing");
    writeFileSync(existing, "keep\n");
    expect(((await rejection(() => nodeDurableFs.open(existing, "create"))) as { code?: string }).code).toBe("EEXIST");
    expect(readFileSync(existing, "utf8")).toBe("keep\n");
    expect(((await rejection(() => nodeDurableFs.open(path.join(dir, "absent"), "append"))) as { code?: string }).code).toBe("ENOENT");
    expect(existsSync(path.join(dir, "absent"))).toBe(false);
    const link = path.join(dir, "link");
    symlinkSync(existing, link);
    for (const mode of ["read", "append", "create"] as const) {
      expect(["ELOOP", "EEXIST"]).toContain(((await rejection(() => nodeDurableFs.open(link, mode))) as { code?: string }).code);
    }
    expect(((await rejection(() => nodeDurableFs.open(link, "read"))) as { code?: string }).code).toBe("ELOOP");
    expect(readFileSync(existing, "utf8")).toBe("keep\n");
  });
});

describe("型のある印のある journal と、読む道具", () => {
  test("opener は印のある journal を返し、testnet の journal と見分けられる", async () => {
    const config = await initialised();
    const marked = await openM(config);
    expect(isMainnetJournal(marked)).toBe(true);
    expect(marked.format).toBe("marked-v1");
    expect(marked.appendFailure()).toBeUndefined();
    const testnet = await openJournal({ journalPath: path.join(tempDir(), "journal.ndjson") });
    expect(isMainnetJournal(testnet)).toBe(false);
    await testnet.close();
  });

  test("outbound-unused --all: 印のある journal は「記録が無い」でなく、読めない形として返す", async () => {
    const config = await initialised();
    await appendRows(config, 1);
    const rpc = async (): Promise<unknown> => {
      throw new Error("no rpc in this test");
    };
    expect(await checkAllUnused(readFileSync(config.journalPath, "utf8"), "pay-1", rpc)).toEqual([{ paymentId: "pay-1", result: "unsupported_journal_format" }]);
  });
});
