/**
 * mainnet の形（受信の証拠を Router が自分で確かめる配備）の記録の決まり（`docs/mainnet-public-i1-records.md`、設計
 * `docs/mainnet-public-i1-design.md` §2.4・§2.5・§3）。
 *
 * ここにあるのは型・表・純粋な関数だけ。見出しの行・連鎖の digest・控えの照合は journal（`openMainnetJournal`、P-T4a）が使う。
 * ほかの決まり（行の鎖・述語・見え方）は、store・handover がまだ呼ばない（後のタスクが 1 つずつつなぐ）。
 * testnet の journal の形と流れは変えない: ここの決まりは「印のある journal」（見出しの行で始まる journal）にだけ掛かる。
 */

import { createHash } from "node:crypto";
import path from "node:path";

// ───────────────────────── 1. journal の見出しの行と、進み具合の控え

export const JOURNAL_FEATURE_NAME = "inbound-evidence";
export const JOURNAL_FEATURE_VERSION = 1;

/**
 * 印のある journal の 1 行目。**`JournalRecord` の形を満たさない**（`seq`・`paymentId`・`event`・`patch` を持たない）ので、
 * この行を知らない旧い実行ファイルは、先頭（byte offset 0）で再生に失敗し、1 バイトも書かない（P-T0 (2) の実験）。
 * 2 行目からは今までどおりの行で、`seq` は 1 から数える。
 */
export interface JournalHeader {
  readonly journal_feature: { readonly name: typeof JOURNAL_FEATURE_NAME; readonly v: typeof JOURNAL_FEATURE_VERSION };
  /** 初期化の時に作る乱数（16 バイト、小文字の hex）。設定の `deploymentId` と同じでなければ起動しない。 */
  readonly deploymentId: string;
  readonly environment: "mainnet" | "testnet";
  /** CAIP-2。 */
  readonly network: string;
  /** 資産の contract（小文字の hex）。 */
  readonly asset: string;
  /** 初期化の時刻（ISO 8601）。 */
  readonly at: string;
}

/** 見出しのうち、配備ごとに決まる値（設定の検査を通った構成から作る。初期化の道具と Router の起動が同じ値を使う）。 */
export type JournalIdentity = Pick<JournalHeader, "deploymentId" | "environment" | "network" | "asset">;

/** journal の常設ロックファイルの名前（journal と同じディレクトリ）。testnet と印のある journal で同じ。 */
export function journalLockPathOf(journalPath: string): string {
  return path.join(path.dirname(journalPath), "journal.lock");
}

/**
 * 一時ファイルの種類: 控えの置き換え（`cp`）と、初期化の新しいファイル（`init`）。名前は書くたびに乱数（16 桁の hex）で、排他に作る（既にある名前には書かない）。
 */
export type JournalTempKind = "cp" | "init";

const TEMP_NONCE = /^[0-9a-f]{16}$/;
const TEMP_KINDS: readonly JournalTempKind[] = ["cp", "init"];

/** `target` の一時ファイル（`target` と同じディレクトリ。`<名前>.<種類>-<16 桁の hex>.tmp`）。`nonce` は 16 桁の小文字の hex。 */
export function journalTempPathOf(target: string, kind: JournalTempKind, nonce: string): string {
  if (!TEMP_NONCE.test(nonce)) throw new Error("journal temp nonce must be 16 lowercase hex digits");
  return path.join(path.dirname(target), `${path.basename(target)}.${kind}-${nonce}.tmp`);
}

/**
 * `name`（ディレクトリの中の 1 つの名前）が、`target` の `kind` の一時ファイルの名前の形ちょうどか（前は `target` の名前そのもの、間は 16 桁の hex、
 * 後は `.tmp`）。journal・控え・lock の名前が互いの一時ファイルの形でないことの検査（`journalNamesProblemOf`）だけが使う（名前で一時ファイルを消すことはしない）。
 */
export function isJournalTempNameOf(target: string, kind: JournalTempKind, name: string): boolean {
  const prefix = `${path.basename(target)}.${kind}-`;
  return name.length === prefix.length + 16 + ".tmp".length && name.startsWith(prefix) && name.endsWith(".tmp") && TEMP_NONCE.test(name.slice(prefix.length, prefix.length + 16));
}

/**
 * 名前の重なりの検査（ディレクトリは解決済みとして渡す）: journal・控え・lock が互いに別で、どれも別のどれかの一時ファイルの名前の形でない。
 * 字面の検査（`mainnetJournalPathsProblemOf`）と、開く時・初期化の時の実際のディレクトリ（`realpath`）での検査が、この 1 つの関数を使う。
 */
export function journalNamesProblemOf(journalPath: string, checkpointPath: string): string | undefined {
  const names = [journalPath, checkpointPath, journalLockPathOf(journalPath)];
  if (new Set(names).size !== names.length) return "the journal, its lock and the checkpoint must be different paths";
  for (const owner of [journalPath, checkpointPath]) {
    for (const other of names) {
      if (other === owner || path.dirname(other) !== path.dirname(owner)) continue;
      if (TEMP_KINDS.some((kind) => isJournalTempNameOf(owner, kind, path.basename(other)))) return "the journal, its lock and the checkpoint must not have the form of a temporary file name of one another";
    }
  }
  return undefined;
}

/**
 * journal・控え・lock のパスが互いに別であること（控えは journal とは別のパス。設計 §2.4）。比べるのは `path.resolve` の絶対パス（字面）。
 * 設定の読み取りと、journal を開く時・初期化の時が、この 1 つの関数を使う（開く時・初期化の時は、さらに実際のディレクトリとファイルの同一性で照らす）。
 * 違反の文（値は出さない）か、`undefined`。
 */
export function mainnetJournalPathsProblemOf(journalPath: string, checkpointPath: string): string | undefined {
  if (journalPath === "" || checkpointPath === "") return "the journal path and the checkpoint path must be given";
  // ディレクトリの形（末尾の区切り・`.`・`..`）は、名前を削って読み替えずに拒む。
  for (const file of [journalPath, checkpointPath]) {
    if (/[\\/]$/.test(file) || [".", ".."].includes(path.basename(file))) return "the journal path and the checkpoint path must name files (not directories)";
  }
  return journalNamesProblemOf(path.resolve(journalPath), path.resolve(checkpointPath));
}

/**
 * Router（mainnet の形）がほかの部品として管理するディレクトリ（作る・中の名前を消す）。一覧は `config-mainnet.ts` の 1 か所で作る（設定の検査は字面の
 * `mainnetManagedStorageForConfigCheckOf`、初期化と起動は解決した `resolvedMainnetManagedStorageOf`）。
 * `name` は文言に出す種類の名前（パスは出さない）。
 */
export interface ManagedStorage {
  readonly name: string;
  readonly dir: string;
}

/**
 * journal・控え・lock と管理されるディレクトリの関係の規則（字面: `path.resolve` の絶対パス）。拒むのは:
 * - 管理されるディレクトリが、journal・控え・lock の**親のディレクトリそのもの**か、その**祖先**（中の名前を消す部品が、journal・控え・lock・控えの
 *   一時ファイル（控えと同じ親に置くので、親の規則がそのまま覆う）を消せる。credential handover の vault は根の知らない名前を再帰的に消し、注文の控えは日付の形の名前を消す）。
 * - 管理されるディレクトリが、journal・控え・lock の**ファイルそのもの**（その名前で部品がディレクトリを作ろうとする・消す）。
 * 管理されるディレクトリが journal・控えの親の**中**にあるのは受ける（どの部品も自分のディレクトリの中の名前しか消さない。注文の控えは
 * 作りの上で journal の親の中にある）。違反の文（種類の名前だけ。パスは出さない）か `undefined`。開く時・初期化の時は、同じ関係を実際のディレクトリの
 * 同一性（dev・ino）で照らす（`journal.ts`）。
 */
export function managedStorageProblemOf(journalPath: string, checkpointPath: string, managed: readonly ManagedStorage[]): string | undefined {
  const files = [journalPath, checkpointPath, journalLockPathOf(journalPath)].map((file) => path.resolve(file));
  for (const storage of managed) {
    // 「ファイルがディレクトリそのものか、その下」= ディレクトリがファイルそのもの・親・親の祖先。
    if (files.some((file) => isSameOrInside(file, path.resolve(storage.dir)))) return managedStorageMessageOf(storage);
  }
  return undefined;
}

/**
 * 関係の 1 つの定義（字面）: `entry` が `dir` そのものか、その下にある（どちらも絶対パス）。journal と管理されるディレクトリの規則、管理されるディレクトリ
 * どうしの規則が使う（実際のディレクトリでの同じ関係は `journal.ts` の `isSameOrInsideLocation`）。
 */
export function isSameOrInside(entry: string, dir: string): boolean {
  return entry === dir || entry.startsWith(dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`);
}

/**
 * 管理されるディレクトリどうしの規則（字面）: どの 2 つも、同じか、一方が他方の下にあってはならない（どの部品も、自分のディレクトリの中の知らない名前・
 * 古い名前を消すので、相手のファイルを消せる）。違反の文（種類の名前だけ）か `undefined`。
 */
export function managedStorageOverlapProblemOf(managed: readonly ManagedStorage[]): string | undefined {
  for (const [index, a] of managed.entries()) {
    for (const b of managed.slice(index + 1)) {
      const left = path.resolve(a.dir);
      const right = path.resolve(b.dir);
      if (isSameOrInside(left, right) || isSameOrInside(right, left)) return managedStorageOverlapMessageOf(a, b);
    }
  }
  return undefined;
}

/** 管理されるディレクトリどうしの重なりの文。 */
export function managedStorageOverlapMessageOf(a: ManagedStorage, b: ManagedStorage): string {
  return `the directories the Router manages must not be the same or inside one another (${a.name}, ${b.name})`;
}

/** 管理されるディレクトリとの重なりの文（字面の検査と、実際のディレクトリの検査で同じ文）。 */
export function managedStorageMessageOf(storage: ManagedStorage): string {
  return `the journal, the checkpoint and the lock must not be in, or be, a directory the Router manages (${storage.name})`;
}

/** 1 行目が `journal_feature` の欄を持つ object（印のある journal の見出しの行の形）か。testnet の行を読む道具が、印のある journal を見分けるために使う。 */
export function isMarkedJournalFirstLine(line: string): boolean {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return false;
  }
  return isPlainObject(value) && Object.hasOwn(value, "journal_feature");
}

const HEADER_KEYS = ["journal_feature", "deploymentId", "environment", "network", "asset", "at"] as const;
const DEPLOYMENT_ID = /^[0-9a-f]{32}$/;
const LOWER_ADDRESS = /^0x[0-9a-f]{40}$/;
const CAIP2_EVM = /^eip155:[1-9][0-9]*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `Date.prototype.toISOString` の形（UTC、ms つき）ちょうど。 */
export function isIsoInstant(value: string): boolean {
  const ms = Date.parse(value);
  return !Number.isNaN(ms) && new Date(ms).toISOString() === value;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => own.includes(key));
}

/**
 * journal の 1 行目（改行を含まない文字列）を見出しとして読む。**正準の形だけ**を受ける: 欄の順・空白・時刻の書式が
 * `journalHeaderLine` の出力と 1 バイトも違わないこと（連鎖の digest は見出しのバイト列から始まるので、別の綴りを同じ見出しとして受けない）。
 * 違えば `undefined`（呼ぶ側は起動しない）。
 */
export function journalHeaderOfLine(line: string): JournalHeader | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  const header = journalHeaderOf(parsed);
  return header !== undefined && journalHeaderLine(header) === line ? header : undefined;
}

/** 値としての見出しの検査（欄の集合と各欄の形）。行として読む時は `journalHeaderOfLine` を使う。 */
export function journalHeaderOf(value: unknown): JournalHeader | undefined {
  if (!isPlainObject(value) || !exactKeys(value, HEADER_KEYS)) return undefined;
  const feature = value["journal_feature"];
  if (!isPlainObject(feature) || !exactKeys(feature, ["name", "v"]) || feature["name"] !== JOURNAL_FEATURE_NAME || feature["v"] !== JOURNAL_FEATURE_VERSION) return undefined;
  const { deploymentId, environment, network, asset, at } = value;
  if (typeof deploymentId !== "string" || !DEPLOYMENT_ID.test(deploymentId)) return undefined;
  if (environment !== "mainnet" && environment !== "testnet") return undefined;
  if (typeof network !== "string" || !CAIP2_EVM.test(network)) return undefined;
  if (typeof asset !== "string" || !LOWER_ADDRESS.test(asset)) return undefined;
  if (typeof at !== "string" || !isIsoInstant(at)) return undefined;
  return Object.freeze({
    journal_feature: Object.freeze({ name: JOURNAL_FEATURE_NAME, v: JOURNAL_FEATURE_VERSION }),
    deploymentId,
    environment,
    network,
    asset,
    at,
  });
}

/** 見出しの行のバイト列（改行を含まない）。欄の順は固定。 */
export function journalHeaderLine(header: JournalHeader): string {
  return JSON.stringify({
    journal_feature: { name: header.journal_feature.name, v: header.journal_feature.v },
    deploymentId: header.deploymentId,
    environment: header.environment,
    network: header.network,
    asset: header.asset,
    at: header.at,
  });
}

/**
 * 行の連鎖の digest（進み具合の控えが持つ値）。`seq` 0 は見出しの行、`seq` n は n 行目の記録。
 * `d(0) = sha256(domain ‖ 見出しの行)`、`d(n) = sha256(d(n−1) ‖ n 行目のバイト列)`（どちらも改行を含まない）。
 */
const CHAIN_DOMAIN = "subetha-router journal chain v1\n";

export function chainDigestOfHeader(headerLine: string): string {
  return createHash("sha256").update(CHAIN_DOMAIN, "utf8").update(headerLine, "utf8").digest("hex");
}

export function chainDigestNext(previousHex: string, line: string): string {
  return createHash("sha256").update(Buffer.from(previousHex, "hex")).update(line, "utf8").digest("hex");
}

/**
 * 進み具合の控え（journal とは別のパスに置く）。順序は「journal の行を同期 → 控えを同期 → その行に依る戻れない動き」。
 * 戻れない動き: 鍵の呼び出し、買い手への credential の公開、返金の署名の許し。
 */
export interface JournalCheckpoint {
  readonly v: 1;
  readonly deploymentId: string;
  /** 最後に同期した記録の `seq`（見出しだけなら 0）。 */
  readonly seq: number;
  /** その行までの連鎖の digest（小文字の hex、64 文字）。 */
  readonly digest: string;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

export function journalCheckpointOf(value: unknown): JournalCheckpoint | undefined {
  if (!isPlainObject(value) || !exactKeys(value, ["v", "deploymentId", "seq", "digest"])) return undefined;
  const { v, deploymentId, seq, digest } = value;
  if (v !== 1) return undefined;
  if (typeof deploymentId !== "string" || !DEPLOYMENT_ID.test(deploymentId)) return undefined;
  if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq < 0) return undefined;
  if (typeof digest !== "string" || !SHA256_HEX.test(digest)) return undefined;
  return Object.freeze({ v: 1, deploymentId, seq, digest });
}

/** 起動時の控えの照合の結果（設計 §2.4）。`ahead` は「journal が控えより長い」正常な場合で、控えを進めて続ける。 */
export type CheckpointComparison = "equal" | "ahead" | "missing" | "wrong_deployment" | "journal_shorter" | "digest_mismatch";

/**
 * `digestAt(seq)`: journal の、その `seq` までの連鎖の digest（journal が持つ行の数より大きい `seq` には `undefined`）。
 * `journalSeq`: journal の最後の記録の `seq`。
 */
export function compareCheckpoint(
  checkpoint: JournalCheckpoint | undefined,
  deploymentId: string,
  journalSeq: number,
  digestAt: (seq: number) => string | undefined,
): CheckpointComparison {
  if (checkpoint === undefined) return "missing";
  if (checkpoint.deploymentId !== deploymentId) return "wrong_deployment";
  if (journalSeq < checkpoint.seq) return "journal_shorter";
  // journal が控えと同じ長さでも、控えより長くても、控えの `seq` の所の digest が合うことを確かめる。
  if (digestAt(checkpoint.seq) !== checkpoint.digest) return "digest_mismatch";
  return journalSeq === checkpoint.seq ? "equal" : "ahead";
}

// ───────────────────────── 2. 行の名前

export const SOURCE_CREDENTIAL_BOUND_EVENT = "source_credential_bound";
export const SOURCE_ACKNOWLEDGED_EVENT = "source_acknowledged";
export const SOURCE_DISPLACED_EVENT = "source_displaced";
export const SOURCE_REALIASED_EVENT = "source_realiased";
export const HANDOVER_CLOSED_EVENT = "handover_closed";
export const SOURCE_RECONCILED_EVENT = "source_reconciled";
export const SOURCE_RECONCILE_ESCALATED_EVENT = "source_reconcile_escalated";
/** 配備の全体の停止（実装の前提が崩れた。設計 §2.3 の X）と、その解除。注文に結び付かない行で、`paymentId` は `DEPLOYMENT_ROW_ID`。 */
export const DEPLOYMENT_HALTED_EVENT = "deployment_halted";
export const DEPLOYMENT_HALT_RELEASED_EVENT = "deployment_halt_released";
export const DEPLOYMENT_ROW_ID = "@deployment";

/** 証拠つきの受信の記録の版（`source_settled` の `rv`）。 */
export const EVIDENCE_RECORD_VERSION = 3;

export type ReconcileOutcome = "finalized" | "paid_finalized" | "unused_after_expiry" | "canceled";
export const RECONCILE_OUTCOMES: readonly ReconcileOutcome[] = Object.freeze(["finalized", "paid_finalized", "unused_after_expiry", "canceled"]);

export type HandoverClosedReason = "expired_unsettled" | "reconciled_without_settlement";
export type DeploymentHaltReason = "source_evidence_assumption";

/**
 * 前提の崩れ方（設計 §2.3 の X = 「実装の確かめが通らない」の全ての場合）。読み取りの失敗・時間切れは X ではなく「まだ」（その回を捨てる）。
 * - `implementation_mismatch`: 取り込みの block の親・取り込みの block・anchor のどれかで、実装の slot の値が承認した値と違う
 * - `upgraded_log`: 取り込みの block に proxy からの `Upgraded` の log がある（slot の値が承認した値と同じでも）
 * - `implementation_malformed`: slot の読み取りは答えたが、アドレスとして読めない値だった
 */
export type DeploymentHaltCause = "implementation_mismatch" | "upgraded_log" | "implementation_malformed";
export const DEPLOYMENT_HALT_CAUSES: readonly DeploymentHaltCause[] = Object.freeze(["implementation_mismatch", "upgraded_log", "implementation_malformed"]);

/** `deployment_halted` の行の中身。 */
export interface DeploymentHalt {
  readonly reason: DeploymentHaltReason;
  readonly cause: DeploymentHaltCause;
  /** 崩れを見た block。 */
  readonly block: { readonly number: string; readonly hash: string };
  /** 承認した実装（その時の設定の値。小文字の hex）。 */
  readonly expectedImplementation: string;
  /** 見た実装（アドレスとして読めた時だけ）。`upgraded_log` では承認した値と同じでありうる。 */
  readonly observedImplementation?: string;
  /** 見つけた注文（あれば）。 */
  readonly paymentId?: string;
}

/** `deployment_halt_released` の行の中身。運用者が停止中に道具で書く。 */
export interface DeploymentHaltRelease {
  /** 解く `deployment_halted` の行の `seq`（今効いている停止の行であること）。 */
  readonly haltSeq: number;
  /** 運用者の理由（空でない）。 */
  readonly reason: string;
  /** 解く時の設定の、承認した実装。道具は、確定した anchor でこの値と chain の実装が同じことを確かめてから書く。 */
  readonly expectedImplementation: string;
  /** 道具が確かめた確定した anchor。 */
  readonly verifiedAt: { readonly number: string; readonly hash: string };
}

const BLOCK_HASH = /^0x[0-9a-f]{64}$/;

function blockRefOf(value: unknown): { readonly number: string; readonly hash: string } | undefined {
  if (!isPlainObject(value) || !exactKeys(value, ["number", "hash"])) return undefined;
  const { number, hash } = value;
  if (typeof number !== "string" || !/^(0|[1-9][0-9]*)$/.test(number) || typeof hash !== "string" || !BLOCK_HASH.test(hash)) return undefined;
  return Object.freeze({ number, hash });
}

export function deploymentHaltOf(patch: Readonly<Record<string, unknown>>): DeploymentHalt | undefined {
  const allowed = ["reason", "cause", "block", "expectedImplementation", "observedImplementation", "paymentId"];
  if (!Object.keys(patch).every((key) => allowed.includes(key))) return undefined;
  const { reason, cause, expectedImplementation, observedImplementation, paymentId } = patch;
  const block = blockRefOf(patch["block"]);
  if (reason !== "source_evidence_assumption" || block === undefined) return undefined;
  if (typeof cause !== "string" || !(DEPLOYMENT_HALT_CAUSES as readonly string[]).includes(cause)) return undefined;
  if (typeof expectedImplementation !== "string" || !LOWER_ADDRESS.test(expectedImplementation)) return undefined;
  if (observedImplementation !== undefined && (typeof observedImplementation !== "string" || !LOWER_ADDRESS.test(observedImplementation))) return undefined;
  if (paymentId !== undefined && (typeof paymentId !== "string" || paymentId === "" || paymentId === DEPLOYMENT_ROW_ID)) return undefined;
  // 崩れ方と、見た値の組が合うこと。
  if (cause === "implementation_mismatch" && (observedImplementation === undefined || observedImplementation === expectedImplementation)) return undefined;
  if (cause === "implementation_malformed" && observedImplementation !== undefined) return undefined;
  return Object.freeze({
    reason,
    cause: cause as DeploymentHaltCause,
    block,
    expectedImplementation,
    ...(observedImplementation === undefined ? {} : { observedImplementation }),
    ...(paymentId === undefined ? {} : { paymentId }),
  });
}

export function deploymentHaltReleaseOf(patch: Readonly<Record<string, unknown>>): DeploymentHaltRelease | undefined {
  if (!exactKeys(patch as Record<string, unknown>, ["haltSeq", "reason", "expectedImplementation", "verifiedAt"])) return undefined;
  const { haltSeq, reason, expectedImplementation } = patch;
  const verifiedAt = blockRefOf(patch["verifiedAt"]);
  if (typeof haltSeq !== "number" || !Number.isSafeInteger(haltSeq) || haltSeq < 1 || verifiedAt === undefined) return undefined;
  if (typeof reason !== "string" || reason.trim() === "") return undefined;
  if (typeof expectedImplementation !== "string" || !LOWER_ADDRESS.test(expectedImplementation)) return undefined;
  return Object.freeze({ haltSeq, reason, expectedImplementation, verifiedAt });
}

/** 配備の全体の停止の状態（journal の行だけから決まる）。`halted` は、今効いている `deployment_halted` の行の `seq`。 */
export type DeploymentHaltState = { readonly halted: undefined } | { readonly halted: number };
export const DEPLOYMENT_NOT_HALTED: DeploymentHaltState = Object.freeze({ halted: undefined });

/**
 * 停止の行を 1 つ当てはめる。受けられない行は `"invalid"`（呼ぶ側は起動しない・追記しない）:
 * - 形の違う行、`paymentId` が `DEPLOYMENT_ROW_ID` でない行
 * - 停止の中での 2 つ目の `deployment_halted`（最初の行が効いたまま。重ねて書かない）
 * - 停止していない時の解除、今効いている行と違う `haltSeq` の解除
 */
export function applyDeploymentRow(state: DeploymentHaltState, row: { readonly seq: number; readonly paymentId: string; readonly event: string; readonly patch: Readonly<Record<string, unknown>> }): DeploymentHaltState | "invalid" {
  if (row.paymentId !== DEPLOYMENT_ROW_ID) return "invalid";
  if (row.event === DEPLOYMENT_HALTED_EVENT) {
    if (deploymentHaltOf(row.patch) === undefined || state.halted !== undefined) return "invalid";
    return Object.freeze({ halted: row.seq });
  }
  if (row.event === DEPLOYMENT_HALT_RELEASED_EVENT) {
    const release = deploymentHaltReleaseOf(row.patch);
    if (release === undefined || state.halted === undefined || release.haltSeq !== state.halted) return "invalid";
    return DEPLOYMENT_NOT_HALTED;
  }
  return "invalid";
}

// ───────────────────────── 3. 行の鎖（追記と再生の両方で守る）

/** 注文の中での、その行の回数。 */
export type RowRepeat = "once" | "many";

export interface RowRule {
  readonly event: string;
  readonly repeat: RowRepeat;
  /** 先に無ければならない行（全部）。 */
  readonly after: readonly string[];
  /** あってはならない行。 */
  readonly absent: readonly string[];
  /** 行ごとの追加の条件（文書の表と 1 対 1。検査は reducer が持つ）。 */
  readonly conditions: readonly string[];
}

const rule = (event: string, repeat: RowRepeat, after: readonly string[], absent: readonly string[], conditions: readonly string[]): RowRule =>
  Object.freeze({ event, repeat, after: Object.freeze([...after]), absent: Object.freeze([...absent]), conditions: Object.freeze([...conditions]) });

/** 設計 §2.4 の「追記と再生の両方で守る鎖」。1 つでも破れた注文は、読めない注文（発行しない。消費した同一性と返金の制限は残す）。 */
export const EVIDENCE_ROW_RULES: readonly RowRule[] = Object.freeze([
  rule("created", "once", [], [], ["handover.evidence = 1", "outboundSigner is the address used for this order's signature"]),
  rule(SOURCE_CREDENTIAL_BOUND_EVENT, "once", ["created"], [], ["added fields present and equal to the offer's recipient, amount and asset", "authKey is owned by this order"]),
  rule("source_pending", "once", [SOURCE_CREDENTIAL_BOUND_EVENT], [], []),
  rule("handover_budget_reserved", "once", ["source_pending"], [], ["amount has the stage-A bucket shape"]),
  rule(SOURCE_ACKNOWLEDGED_EVENT, "once", ["handover_budget_reserved"], [], ["kind is success"]),
  rule("source_settled", "once", [SOURCE_ACKNOWLEDGED_EVENT], [], [
    "previous status is source_acknowledged",
    "rv = 3",
    "payer = bound from",
    "eventId = canonical bound nonce",
    "txRef = ackTxRef, or ackTxRef is in evidence.observed",
    "evidence fields are well-formed and mutually consistent",
    "issuance predicate holds",
  ]),
  rule("handover_issuance_reserved", "once", ["source_settled"], [HANDOVER_CLOSED_EVENT], ["current status is source_settled", "issuance predicate holds", "key is computed from the bound row"]),
  rule("handover_authorization", "once", ["handover_issuance_reserved"], [], [
    "current status is source_settled",
    "issuance predicate holds",
    "signingDigest equals the digest recomputed from the message in the row",
    "orderDigest and authKey belong to this order",
    "to, value, asset and domain equal the recorded upstream offer",
    "from = created.outboundSigner",
  ]),
  rule("handover_issued", "once", ["handover_authorization"], [], ["signingDigest equals the authorization row's", "matches the vault record"]),
  rule(SOURCE_DISPLACED_EVENT, "many", ["source_settled"], [], ["not already displaced"]),
  rule(SOURCE_REALIASED_EVENT, "many", ["source_settled"], [], ["currently displaced"]),
  rule(HANDOVER_CLOSED_EVENT, "once", [SOURCE_CREDENTIAL_BOUND_EVENT], ["handover_issuance_reserved"], []),
  rule(SOURCE_RECONCILED_EVENT, "once", [SOURCE_CREDENTIAL_BOUND_EVENT], [], ["finalized needs source_settled", "paid_finalized needs no source_settled"]),
  rule(SOURCE_RECONCILE_ESCALATED_EVENT, "once", [SOURCE_CREDENTIAL_BOUND_EVENT], [SOURCE_RECONCILED_EVENT], []),
]);

// ───────────────────────── 4. 発行してよい条件（1 つの述語。4 か所で同じものを使う）

/**
 * journal に書かれた行だけから作る、1 つの注文の事実。store の列の中で作り、再生でも同じ値になる。
 * `source_settled` を書く時は、書こうとする行を合わせて評価する（`settled: true` として渡す。行は、述語が通った時だけ書く）。
 */
export interface EvidenceOrderFacts {
  readonly bound: boolean;
  readonly pending: boolean;
  readonly acknowledged: boolean;
  /** 受信レグが拒否で終わった（`source_failed`）。 */
  readonly rejected: boolean;
  /** 有効な `source_settled`（`rv: 3`。鎖の検査を通った行）がある。証拠が完全で互いに合うことは、この行の受け入れの条件に含まれる。 */
  readonly settled: boolean;
  /**
   * **今の状態**が `source_settled`（`source_settled` の行があるだけでは足りない: 再起動の照合が `paid_undelivered` で終わらせた注文、
   * `unknown` で終わった注文、発行済みの注文は、行があっても今の状態が違う）。`source_settled` を書く時は、行が書けたものとして真。
   */
  readonly statusSettled: boolean;
  /** `source_displaced` のまま（その後に `source_realiased` が無い）。 */
  readonly displaced: boolean;
  readonly escalated: boolean;
  readonly reconciled: ReconcileOutcome | undefined;
  readonly closed: boolean;
  /** この支払いに返金の保留がある（返金の行から）。 */
  readonly refundHold: boolean;
  /** 配備の全体の停止の中（`deployment_halted` の後、`deployment_halt_released` の前）。 */
  readonly deploymentHalted: boolean;
}

export type IssuanceBlocker =
  | "evidence_missing"
  | "status_not_settled"
  | "displaced"
  | "escalated"
  | "reconciled_unused_after_expiry"
  | "reconciled_canceled"
  | "reconciled_paid_finalized"
  | "assumption_broken"
  | "refund_hold"
  | "closed";

/** 発行を止める理由の一覧（空なら発行してよい）。4 か所: `source_settled` を書く時・予約を書く時・署名の前の記録を書く時・鍵を呼ぶ直前。 */
export function issuanceBlockersOf(facts: EvidenceOrderFacts): readonly IssuanceBlocker[] {
  const blockers: IssuanceBlocker[] = [];
  if (!facts.settled) blockers.push("evidence_missing");
  // 行はあるが、今の状態が `source_settled` でない（終わった注文に、後から予約・署名を足さない）。
  else if (!facts.statusSettled) blockers.push("status_not_settled");
  if (facts.displaced) blockers.push("displaced");
  // 格上げを解くのは、その後の `finalized` の決着だけ。
  if (facts.escalated && facts.reconciled !== "finalized") blockers.push("escalated");
  if (facts.reconciled === "unused_after_expiry") blockers.push("reconciled_unused_after_expiry");
  if (facts.reconciled === "canceled") blockers.push("reconciled_canceled");
  if (facts.reconciled === "paid_finalized") blockers.push("reconciled_paid_finalized");
  if (facts.deploymentHalted) blockers.push("assumption_broken");
  if (facts.refundHold) blockers.push("refund_hold");
  if (facts.closed) blockers.push("closed");
  return blockers;
}

export function mayIssue(facts: EvidenceOrderFacts): boolean {
  return issuanceBlockersOf(facts).length === 0;
}

/**
 * **決済を進めてよいか**（発行の述語とは別の決まり）。2 つの場面で、見るものが違う:
 *
 * - **受け付け**（`admission`）: 購入の要求が来て、この注文の決済の試みを新しく始める前（束縛の行・`source_pending` を書く前）。
 *   `source_pending` が既にある注文（決済中の別の要求、または途中で落ちた注文）は受けない: 試みは注文につき 1 つ。
 * - **続き**（`continuation`）: その試みを持っている購入が、verify を呼ぶ直前と settle を呼ぶ直前にもう一度見る。
 *   自分が書いた `source_pending` は妨げにならない。途中で入った停止・決着・閉じる行は、ここで止める。
 *
 * どちらでも、配備の全体の停止の中では進めない（買い手の資金を、発行できない配備へ動かさない）。
 */
export type SettlementBlocker = "assumption_broken" | "closed" | "reconciled" | "already_pending" | "already_acknowledged" | "already_rejected";
export type SettlementStage = "admission" | "continuation";

export function settlementBlockersOf(facts: EvidenceOrderFacts, stage: SettlementStage): readonly SettlementBlocker[] {
  const blockers: SettlementBlocker[] = [];
  if (facts.deploymentHalted) blockers.push("assumption_broken");
  if (facts.closed) blockers.push("closed");
  if (facts.reconciled !== undefined) blockers.push("reconciled");
  if (stage === "admission" && facts.pending && !facts.acknowledged && !facts.settled && !facts.rejected) blockers.push("already_pending");
  if (facts.acknowledged || facts.settled) blockers.push("already_acknowledged");
  if (facts.rejected) blockers.push("already_rejected");
  return blockers;
}

export function maySettle(facts: EvidenceOrderFacts, stage: SettlementStage): boolean {
  return settlementBlockersOf(facts, stage).length === 0;
}

// ───────────────────────── 5. 外への見え方

/**
 * 買い手に見せる受信レグの状態（印のある注文）。`settled`・`settled_finalized` の時だけ「決済済み」と言ってよく、
 * 成功の `PAYMENT-RESPONSE` を返してよい。
 */
export type SourceDisclosure =
  /** Router の決済は成立していない（未払い・拒否・閉じた・使われずに期限が切れた・取り消された）。 */
  | "not_settled"
  /** まだ言えない（決済中・受け付けただけ・途中で落ちた・載り直しの途中・格上げ中）。 */
  | "unresolved"
  /** 決済済み（Router が証拠を確かめた）。 */
  | "settled"
  /** 決済済みで、確定も確かめた。 */
  | "settled_finalized"
  /** 決済済みと記録したが、確定の時点で成立していなかった（失われた決着）。 */
  | "settlement_lost"
  /** Router は決済済みと記録していないが、確定した支払いがある（発行はしない。返金の候補）。 */
  | "paid_not_issued";

export function sourceDisclosureOf(facts: EvidenceOrderFacts): SourceDisclosure {
  if (facts.reconciled === "unused_after_expiry" || facts.reconciled === "canceled") return facts.settled ? "settlement_lost" : "not_settled";
  if (facts.reconciled === "paid_finalized") return "paid_not_issued";
  if (facts.settled) {
    if (facts.displaced) return "unresolved";
    if (facts.reconciled === "finalized") return "settled_finalized";
    if (facts.escalated) return "unresolved";
    return "settled";
  }
  if (facts.closed || facts.rejected) return "not_settled";
  if (facts.acknowledged || facts.pending) return "unresolved";
  return "not_settled";
}

/** 成功の `PAYMENT-RESPONSE` を返してよいか。 */
export function maySaySettled(disclosure: SourceDisclosure): boolean {
  return disclosure === "settled" || disclosure === "settled_finalized";
}

// ───────────────────────── 6. 時間の模型（起動時に検査する関係。設計 §3）

/** 全て ms（`acceptSeconds`・`maxTimeoutSeconds` は秒）。値は設定と定数の束から集める。 */
export interface TimingModel {
  readonly acceptSeconds: number;
  readonly maxTimeoutSeconds: number;
  readonly issueGraceMs: number;
  /** 決済の前の仕事 = 束縛と pending の書き込み + 読み直し + verify + 予算の予約の書き込み + anchor の読み取り。 */
  readonly preSettleWorkMs: number;
  /** Router の settle の待ち。 */
  readonly settleWaitMs: number;
  /** facilitator の期限（Router の settle の待ちの内側）。 */
  readonly facilitatorDeadlineMs: number;
  /** facilitator の期限と Router の待ちの間に残す通信の余裕。 */
  readonly facilitatorTransportMarginMs: number;
  readonly budgetMs: number;
  readonly searchReserveMs: number;
  /** 書く直前の確かめ直し（読み直し）。 */
  readonly recheckMs: number;
  /** 発行の書き込みの取り置き。 */
  readonly issueWriteReserveMs: number;
  /** 署名の取り置き。 */
  readonly signReserveMs: number;
  /** 余裕。 */
  readonly marginMs: number;
  /** 買い手に示す待ち時間。 */
  readonly advertisedWaitMs: number;
  /** proxy の待ち。 */
  readonly proxyWaitMs: number;
  /** 子プロセスの drain。 */
  readonly drainMs: number;
}

export type TimingViolation = "not_a_duration" | "G0" | "G1" | "G2" | "G2_search_reserve" | "G3_work" | "G3_proxy" | "G3_drain" | "facilitator_deadline";

/** 破れている関係の一覧（空でなければ起動しない）。 */
export function timingViolationsOf(model: TimingModel): readonly TimingViolation[] {
  const values = Object.values(model) as readonly unknown[];
  if (!values.every((value) => typeof value === "number" && Number.isSafeInteger(value) && value > 0)) return ["not_a_duration"];
  const violations: TimingViolation[] = [];
  const g2Left = model.settleWaitMs + model.budgetMs + model.recheckMs + model.issueWriteReserveMs + model.signReserveMs;
  if (!(model.acceptSeconds * 1000 >= model.preSettleWorkMs + model.marginMs)) violations.push("G0");
  if (!(model.maxTimeoutSeconds * 1000 >= model.preSettleWorkMs + model.settleWaitMs + model.marginMs)) violations.push("G1");
  if (!(g2Left <= model.issueGraceMs)) violations.push("G2");
  if (!(model.searchReserveMs < model.budgetMs)) violations.push("G2_search_reserve");
  if (!(model.preSettleWorkMs + g2Left + model.marginMs <= model.advertisedWaitMs)) violations.push("G3_work");
  if (!(model.advertisedWaitMs <= model.proxyWaitMs)) violations.push("G3_proxy");
  if (!(model.proxyWaitMs <= model.drainMs)) violations.push("G3_drain");
  if (!(model.facilitatorDeadlineMs + model.facilitatorTransportMarginMs <= model.settleWaitMs)) violations.push("facilitator_deadline");
  return violations;
}

// ───────────────────────── 7. 束縛の行の値の書式（印のある journal だけ）

const DECIMAL_UINT = /^(0|[1-9][0-9]*)$/;
const NONCE_32 = /^0x[0-9a-f]{64}$/;
/** uint256 の上限。 */
const UINT256_MAX = (1n << 256n) - 1n;

/** 10 進の文字列（先頭の 0 なし）を、uint256 の範囲で読む。形が違えば `undefined`。 */
export function decimalUintOf(value: unknown): bigint | undefined {
  if (typeof value !== "string" || !DECIMAL_UINT.test(value) || value.length > 78) return undefined;
  const parsed = BigInt(value);
  return parsed <= UINT256_MAX ? parsed : undefined;
}

/**
 * 秒の時刻（10 進の文字列）を、既存の数値の境界（`validBefore` を number で持つ所）へ渡す時の変換。
 * 安全な整数に収まらなければ `undefined`（呼ぶ側は、その注文を読めない注文にする。丸めない）。
 */
export function decimalSecondsToSafeNumber(value: unknown): number | undefined {
  const parsed = decimalUintOf(value);
  if (parsed === undefined || parsed > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return Number(parsed);
}

/** 足した欄を持つ束縛の行（印のある journal）。時刻は秒の整数の 10 進の文字列、アドレスと nonce は小文字の hex、額は 10 進の文字列。 */
export interface BoundAuthorization {
  readonly network: string;
  readonly asset: string;
  readonly from: string;
  readonly to: string;
  readonly value: string;
  readonly validAfter: string;
  readonly validBefore: string;
  readonly nonce: string;
}

const BOUND_KEYS = ["network", "asset", "from", "to", "value", "validAfter", "validBefore", "nonce"] as const;

/** 束縛の行の足した欄を読む（ほかの欄は見ない）。形が違えば `undefined`。 */
export function boundAuthorizationOf(patch: Readonly<Record<string, unknown>>): BoundAuthorization | undefined {
  const picked: Record<string, string> = {};
  for (const key of BOUND_KEYS) {
    const value = patch[key];
    if (typeof value !== "string") return undefined;
    picked[key] = value;
  }
  const b = picked as unknown as BoundAuthorization;
  if (!CAIP2_EVM.test(b.network)) return undefined;
  if (!LOWER_ADDRESS.test(b.asset) || !LOWER_ADDRESS.test(b.from) || !LOWER_ADDRESS.test(b.to)) return undefined;
  if (!NONCE_32.test(b.nonce)) return undefined;
  const value = decimalUintOf(b.value);
  const validAfter = decimalUintOf(b.validAfter);
  const validBefore = decimalUintOf(b.validBefore);
  if (value === undefined || value === 0n || validAfter === undefined || validBefore === undefined) return undefined;
  if (!(validAfter < validBefore)) return undefined;
  return Object.freeze({ ...b });
}

// ───────────────────────── 8. 支払いの同一性（設計 §2.5）

/** authorization の持ち主の索引の鍵（印のある journal だけ）。 */
export function authKeyOf(bound: Pick<BoundAuthorization, "network" | "asset" | "from" | "nonce">): string {
  return `eip3009|${bound.network}|${bound.asset}|${bound.from}|${bound.nonce}`;
}

/** 発行の予約の鍵（印のある journal だけ。取引の hash を含まない: 載り直しをまたいで同じ鍵）。 */
export function issuanceReservationKeyOf(bound: Pick<BoundAuthorization, "network" | "asset" | "from" | "nonce">): string {
  return `x402-auth|${bound.network}|${bound.asset}|${bound.from}|${bound.nonce}`;
}
