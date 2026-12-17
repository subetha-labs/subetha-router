/**
 * mainnet の形（受信の証拠を Router が自分で確かめる配備）の記録の決まり（`docs/mainnet-public-i1-records.md`、設計
 * `docs/mainnet-public-i1-design.md` §2.4・§2.5・§3）。
 *
 * ここにあるのは型・表・純粋な関数だけ。見出しの行・連鎖の digest・控えの照合は journal（`openMainnetJournal`、P-T4a）が使う。
 * 行の鎖・述語・停止・別名・作業の列は、記録の全体の reducer（§9 の `reduceMarkedRow`、P-T4b）が使い、store が印のある journal の全ての行を
 * この reducer に通す。行を作る側（handover）と外への見え方は、まだ呼ばない（後のタスクが 1 つずつつなぐ）。
 * testnet の journal の形と流れは変えない: ここの決まりは「印のある journal」（見出しの行で始まる journal）にだけ掛かる。
 */

import { createHash } from "node:crypto";
import path from "node:path";

import { eip3009SigningDigestOf, type Eip3009Statement } from "../shared/eip3009.js";
import { KNOWN_NETWORKS, knownAssetOf, knownNetworkOf } from "../shared/networks.js";
import { isTerminal, type InternalStatus } from "./intent.js";
import { REFUND_EVENTS } from "./refund-eligibility.js";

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
 * 停止の印のファイルの名前（控えと同じディレクトリ。`<控えの名前>.halted`）。名前を作るのはこの 1 つの関数だけ。
 * 前提の崩れ（設計 §2.4 の X）を見た時に、止める行（`deployment_halted`）より**先に**作る。止める行が書けた後も残る（印が在ることは、行が書けなかった
 * ことを意味しない: 行が在るかは journal を読む）。在る間、Router は起動しない
 * （`openMainnetJournal`）・初期化の道具は作らない（`initMainnetJournalFiles`）。Router は消さない（消すのは、止めている間の運用者の操作だけ）。
 * 控えの親に置くので、管理されるディレクトリの親の規則（`managedStorageProblemOf`）がそのまま覆う（この名前そのものも、同じ規則の対象に入れる）。
 */
export function haltMarkerPathOf(checkpointPath: string): string {
  return path.join(path.dirname(checkpointPath), `${path.basename(checkpointPath)}.halted`);
}

/**
 * 停止の印を書いた時の事情。ふつうは `observed_row_pending`: 前提の崩れを見た直後、止める行を追記する**前**に書いた（行がその後に書けたかは、印からは
 * 分からない: journal を読む）。残りは、その最初の書き込みが失敗し、止める行も残せなかった後の 2 度目の書き込み: 止める行を作れなかった
 * （`row_unbuildable`）、追記が 1 バイトも書かずに拒まれた（`row_refused`）、行の書き込みが失敗した（`row_write_failed`。行は残っているかもしれない）、
 * 行は書けたが控えの同期が済まなかった（`checkpoint_sync_failed`）。
 */
export type HaltMarkerCause = "observed_row_pending" | "row_unbuildable" | "row_refused" | "row_write_failed" | "checkpoint_sync_failed";

const HALT_MARKER_CAUSES: readonly HaltMarkerCause[] = ["observed_row_pending", "row_unbuildable", "row_refused", "row_write_failed", "checkpoint_sync_failed"];

/**
 * 再起動の後の確かめ直し（`HandoverCore.recoverObservations`）が支払いを確かめた時に、`source_settled` の直後に書く `paid_undelivered` の理由。
 * 受信は確かめたが、落ちた試みの発行はやり直さない（設計 §2.4 の再起動の表: 決済も発行もやり直さない。見届けが引き取る）。
 */
export const OBSERVATION_CONFIRMED_AFTER_RESTART_REASON = "source_confirmed_after_restart";

/** 停止の印の中身（秘密・URL・注文の値は入れない）。 */
export interface HaltMarker {
  readonly v: 1;
  readonly deploymentId: string;
  /** 書いた時刻（ISO）。 */
  readonly at: string;
  readonly cause: HaltMarkerCause;
}

/** 値としての停止の印の検査（欄の集合と各欄の形）。 */
export function haltMarkerOf(value: unknown): HaltMarker | undefined {
  if (!isPlainObject(value) || !exactKeys(value, ["v", "deploymentId", "at", "cause"])) return undefined;
  const { v, deploymentId, at, cause } = value;
  if (v !== 1) return undefined;
  if (typeof deploymentId !== "string" || !DEPLOYMENT_ID.test(deploymentId)) return undefined;
  if (typeof at !== "string" || !isIsoInstant(at)) return undefined;
  const known = HALT_MARKER_CAUSES.find((candidate) => candidate === cause);
  if (known === undefined) return undefined;
  return Object.freeze({ v: 1, deploymentId, at, cause: known });
}

/** 停止の印のファイルのバイト列（1 行。改行で終わる。欄の順は固定）。 */
export function haltMarkerTextOf(marker: HaltMarker): string {
  return `${JSON.stringify({ v: marker.v, deploymentId: marker.deploymentId, at: marker.at, cause: marker.cause })}\n`;
}

/** 停止の印のファイルを読む: `haltMarkerTextOf` の出力と 1 文字も違わない時だけ受ける。違えば `undefined`。 */
export function haltMarkerOfText(text: string): HaltMarker | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const marker = haltMarkerOf(parsed);
  return marker !== undefined && haltMarkerTextOf(marker) === text ? marker : undefined;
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
  // 停止の印の名前（`haltMarkerPathOf`）は、ほかのどのファイルにも使わせない（journal や lock がその名前なら、起動の度に「印がある」と読む）。
  const marker = haltMarkerPathOf(checkpointPath);
  if (names.includes(marker)) return "the journal and its lock must not take the name of the checkpoint's halt marker";
  const all = [...names, marker];
  for (const owner of [journalPath, checkpointPath, marker]) {
    for (const other of all) {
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
  // 停止の印（`haltMarkerPathOf`）も同じ規則に入れる（その名前で部品がディレクトリを作ると、印が書けない・起動の度に「印がある」と読む）。
  const files = [journalPath, checkpointPath, journalLockPathOf(journalPath), haltMarkerPathOf(checkpointPath)].map((file) => path.resolve(file));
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
  /**
   * 回復の柵の中（動いている store だけが立てる。行だけから作る時は無い）: 前のプロセスが、証拠の確かめの途中（`source_acknowledged` の後・結果の行の前）で
   * 落ちた注文があり、その確かめ直しがまだ済んでいない。落ちた確かめが前提の崩れ（X）を見ていたかもしれないので、済むまで配備の全体を止める
   * （記録した停止とは別の理由 `recovery_pending` で答える）。
   */
  readonly recoveryPending?: boolean;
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
  | "recovery_pending"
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
  if (facts.recoveryPending === true) blockers.push("recovery_pending");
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
export type SettlementBlocker = "assumption_broken" | "recovery_pending" | "closed" | "reconciled" | "already_pending" | "already_acknowledged" | "already_rejected";
export type SettlementStage = "admission" | "continuation";

export function settlementBlockersOf(facts: EvidenceOrderFacts, stage: SettlementStage): readonly SettlementBlocker[] {
  const blockers: SettlementBlocker[] = [];
  if (facts.deploymentHalted) blockers.push("assumption_broken");
  if (facts.recoveryPending === true) blockers.push("recovery_pending");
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

/**
 * 1 つの注文の、発行の同一性（タスク P-T4c）: 束縛の行の authorization から作る予約の鍵。**取引の hash・取り込み・別名からは作らない**（載り直しで
 * 取引の hash が変わっても、同じ authorization の発行は 1 つ）。記録の reducer（予約の行の照合）と、予約の行を書く側（store の問い合わせ）が、
 * この 1 つの関数を使う。束縛が無ければ `undefined`（発行しない）。
 */
export function markedIssuanceIdentityOf(order: Pick<MarkedOrder, "bound">): string | undefined {
  return order.bound === undefined ? undefined : issuanceReservationKeyOf(order.bound);
}

/** 1 つの注文の、受信の authorization の鍵（持ち主の索引の鍵）。束縛が無ければ `undefined`。 */
export function markedAuthKeyOf(order: Pick<MarkedOrder, "bound">): string | undefined {
  return order.bound === undefined ? undefined : authKeyOf(order.bound);
}

/** 上流用の署名の前の記録（`handover_authorization`）: 署名する文の全体と、その EIP-712 の digest（設計 §2.4）。 */
export interface MarkedSigningRecord {
  /** この記録の行の連番（最後の守りが、控えがこの行まで進んでいることを確かめる）。 */
  readonly seq: number;
  readonly network: string;
  readonly asset: string;
  readonly statement: Eip3009Statement;
  readonly signingDigest: string;
}

/** `created` に記録した上流の offer の、署名する文と照らす値（アドレスは小文字）。offer に文字列の欄が無ければ `undefined`（どの文とも同じにならない）。 */
export interface MarkedUpstreamFacts {
  readonly network: string | undefined;
  readonly asset: string | undefined;
  readonly payTo: string | undefined;
  readonly amount: string | undefined;
  /** token の EIP-712 の domain の名前と版（offer の `extra`）。 */
  readonly name: string | undefined;
  readonly version: string | undefined;
}

const AUTHORIZATION_ROW_KEYS = ["orderDigest", "authKey", "signingDigest", "network", "asset", "from", "to", "value", "validAfter", "validBefore", "nonce", "domain"] as const;
const AUTHORIZATION_DOMAIN_KEYS = ["name", "version", "chainId", "verifyingContract"] as const;
/** `handover_issued` の行が持てる欄（今の 4 つと `signingDigest`。4 つの形は store の既存の検査が確かめる）。 */
const ISSUED_ROW_KEYS: readonly string[] = ["headerName", "headerSha256", "expiresAtMs", "storedBytes", "signingDigest"];
const ZERO_ADDRESS = `0x${"0".repeat(40)}`;

/**
 * `handover_authorization` の行（閉じた欄の表）から、文の全体と digest を読む。ここは欄の集合と、値が文字列であることだけを確かめる。
 * 文の値の形（小文字のアドレス・10 進の数など）は、digest を計算し直す所（`eip3009SigningDigestOf`）が 1 か所で確かめる。
 */
function signingRecordOf(patch: Readonly<Record<string, unknown>>, seq: number): MarkedSigningRecord | undefined {
  const domain = patch["domain"];
  if (!onlyKeys(patch, AUTHORIZATION_ROW_KEYS) || !onlyKeys(domain, AUTHORIZATION_DOMAIN_KEYS)) return undefined;
  const text = (value: unknown): value is string => typeof value === "string";
  const { network, asset, from, to, value, validAfter, validBefore, nonce, signingDigest } = patch;
  const { name, version, chainId, verifyingContract } = domain;
  if (![network, asset, from, to, value, validAfter, validBefore, nonce, signingDigest, name, version, chainId, verifyingContract].every(text)) return undefined;
  return Object.freeze({
    seq,
    network: network as string,
    asset: asset as string,
    statement: Object.freeze({
      domain: Object.freeze({ name: name as string, version: version as string, chainId: chainId as string, verifyingContract: verifyingContract as string }),
      message: Object.freeze({ from: from as string, to: to as string, value: value as string, validAfter: validAfter as string, validBefore: validBefore as string, nonce: nonce as string }),
    }),
    signingDigest: signingDigest as string,
  });
}

/** 署名する文の宛先・額・資産・domain が、記録した上流の offer と同じか（設計 §2.4 の行の表）。 */
function signingMatchesUpstream(signing: MarkedSigningRecord, upstream: MarkedUpstreamFacts): boolean {
  const { domain, message } = signing.statement;
  return (
    signing.network === upstream.network &&
    signing.asset === upstream.asset &&
    message.to === upstream.payTo &&
    message.value === upstream.amount &&
    domain.name === upstream.name &&
    domain.version === upstream.version &&
    domain.verifyingContract === signing.asset &&
    `eip155:${domain.chainId}` === signing.network
  );
}

/** `created` の行の、この注文で署名に使う署名者（`handover.outboundSigner`）。正しいアドレス（小文字の hex、0 番地でない）でなければ `undefined`。 */
export function outboundSignerOfCreated(patch: Readonly<Record<string, unknown>>): string | undefined {
  const handover = patch["handover"];
  const signer = isPlainObject(handover) ? handover["outboundSigner"] : undefined;
  return typeof signer === "string" && LOWER_ADDRESS.test(signer) && signer !== ZERO_ADDRESS ? signer : undefined;
}

// ───────────────────────── 9. 記録の全体の reducer（印のある journal だけ。タスク P-T4b）

/*
 * 印のある journal の行の、記録の側の決まりを当てはめる関数（`reduceMarkedRow`）。store の 1 行の遷移（`IntentStore` の `#applyRow`: この関数と、
 * store の既存の行の検査・索引の更新を 1 つにしたもの）の一部で、起動時の再生、走っている間の追記（書く前に、書くのと同じ正準の行で遷移を作り、
 * 書けた時だけその遷移を公開する）、再起動の照合が書く行が、全てその遷移を通る。この記録は、この関数が返した値だけで変わる。
 *
 * - 受けられない行は「拒否」（理由つき）。走っている間は 1 バイトも書かずに断り、再生では起動しない（行を飛ばさない。読めないことを「無い」と読まない）。
 *   設計 §2.4 は「鎖が破れた注文は読めない注文」とするが、印のある journal に受けられない行があれば、配備の全体を起動しない（コントローラの
 *   決定。注文ごとに切り離すと、消費・返金の制限・別名・予算・停止を保てることを示せていないため。設計より厳しい側）。
 * - 注文の状態（`InternalStatus`）の決まりは store の reducer が持つ。この関数は、行の前の状態を受け取るだけ（決まりを二重に持たない）。
 * - 時計を見ない（行の `at` も見ない）: 書く前の確かめと、書いた行の反映が、同じ答えになるように。
 */

/** journal の 1 行（`JournalRecord` と同じ形。journal の module に依らないよう、ここで形だけを書く）。 */
export interface MarkedRow {
  readonly seq: number;
  readonly paymentId: string;
  readonly event: string;
  readonly patch: Readonly<Record<string, unknown>>;
}

/**
 * `created` の行から store が読んだ注文の値（照合の相手）。アドレスは小文字。受信の値は 2 つの所にある（`source` の欄と、買い手が署名する
 * `source.offer`）。reducer は、2 つが互いに同じであることを `created` で確かめ、束縛の行を両方と照らす。
 */
export interface MarkedCreatedFacts {
  readonly orderDigest: string;
  /** `source` の欄。 */
  readonly network: string;
  readonly asset: string;
  /** 買い手が払う額。 */
  readonly amount: string;
  /** `source.offer` の欄（買い手が署名する offer。資産は小文字）。受取先は offer にだけある（`payTo`）。 */
  readonly offer: { readonly network: string; readonly asset: string; readonly amount: string };
  readonly payTo: string;
  /** 上流の元本。 */
  readonly upstreamAmount: string;
  /** 換算した額と手数料（`handover.pricing`。`converted + fee = amount`。承認の上限の検査に使う。タスク P-T8）。 */
  readonly converted: string;
  readonly fee: string;
  /** 記録した上流の offer の、署名する文と照らす値（タスク P-T4c）。 */
  readonly upstream: MarkedUpstreamFacts;
}

/** block の番号と hash の組（証拠の行が持つ、全ての組）。 */
export interface MarkedBlockRef {
  readonly number: string;
  readonly hash: string;
}

/** 1 つの取り込み（取引・block・log の位置）。番号は 10 進の文字列、hash は小文字の hex。 */
export interface MarkedInclusion {
  readonly txRef: string;
  readonly blockNumber: string;
  readonly blockHash: string;
  readonly logIndex: string;
}

/** 1 つの注文の、行だけから作る記録。 */
export interface MarkedOrder {
  readonly created: MarkedCreatedFacts;
  /**
   * この注文で署名に使う署名者（`created` の `handover.outboundSigner`。小文字）。注文を作った時に決まり、以後は変わらない。署名の前の記録の `from` は
   * この値と同じでなければ受けない（署名者を入れ替えた後も、前の注文の再生は、前の署名者のまま通る）。
   */
  readonly outboundSigner: string;
  /** 署名の前の記録（`handover_authorization`）の文と digest。 */
  readonly authorization?: MarkedSigningRecord;
  /** 書かれた行の名前（最初に現れた順。同じ名前は 1 つ）。 */
  readonly rows: readonly string[];
  readonly bound?: BoundAuthorization;
  readonly ackTxRef?: string;
  /** 今の取り込み（`source_settled`・`source_realiased`・運用者の示した決着で決まる）。 */
  readonly alias?: MarkedInclusion;
  /** この注文の別名（取り込みの取引の hash。現れた順）。 */
  readonly aliases: readonly string[];
  /**
   * この注文に結び付いた全ての取引の hash（現れた順・重複なし）: 受け付けの hash、取り込みの hash（今と前）、`source_settled` の観測した別の hash、
   * 載り直しの前と後、運用者の示した決着の取り込み。返金の保留はこの組で探す（`markedHoldIdentitiesOf`）。減らない。
   */
  readonly identities: readonly string[];
  /**
   * 今の chain の見え方で記録した block の組（取り込み・観測した頭・確定の anchor）。外れ（`source_displaced`）で空にし、載り直しで新しい取り込みから
   * 始める（外れた chain の組と、新しい chain の組は、同じ高さで hash が違ってよい）。
   */
  readonly view: readonly MarkedBlockRef[];
  readonly displaced: boolean;
  readonly reconciled?: ReconcileOutcome;
  readonly escalated: boolean;
  readonly closed?: HandoverClosedReason;
  /** 受信レグが拒否で終わった（`source_failed`）。 */
  readonly rejected: boolean;
}

/** 印のある journal の全体の記録。 */
export interface MarkedLedger {
  readonly halt: DeploymentHaltState;
  /** 注文（journal に現れた順）。 */
  readonly orders: ReadonlyMap<string, MarkedOrder>;
  /** 消費した発行の予約の鍵（`issuanceReservationKeyOf`）。予約の行は消費したまま戻らない。 */
  readonly consumed: ReadonlySet<string>;
  /** 別名の索引: 取り込みの取引の hash → その hash を別名に持つ注文（1 つの取引に複数の authorization が入りうる）。 */
  readonly aliasIndex: ReadonlyMap<string, readonly string[]>;
  /**
   * 今の取り込みの持ち主: `<blockHash>|<logIndex>` → 注文。1 つの block の 1 つの log の位置は 1 つの authorization だけを表すので、別の注文は
   * 持てない。`logIndex` は block の中の位置なので、取引の hash との組は鍵にしない（reorg の後は、同じ取引の別の authorization が、別の注文の前の
   * 位置に来うる）。持ち主は今の取り込みだけ: 外れ（`source_displaced`）で、その注文の外れた位置を放す（外れた block の位置は、別の注文が持てる）。
   * 載り直しで新しい位置を持つ。元と同じ取り込みへ戻る載り直しは、その位置を持ち直す（その間に別の注文が持っていれば拒む）。決着の後も持ったまま。
   */
  readonly inclusionOwners: ReadonlyMap<string, string>;
  /** 注文の digest → 注文（1 つの digest は 1 つの注文だけ。追記と再生で同じ）。 */
  readonly orderDigests: ReadonlyMap<string, string>;
  /**
   * authorization の持ち主の索引（設計 §2.5）: `authKeyOf` → 束縛した注文。1 つの authorization は 1 つの注文だけ（束縛の行で決まり、注文が終わっても
   * 放さない: 同じ authorization を、別の注文に結び付け直さない）。
   */
  readonly authOwners: ReadonlyMap<string, string>;
  /**
   * 受けた予算の予約の行（`handover_budget_reserved`）の全て（journal に現れた順。凍結済み）。予算の数（件数と区分ごとの合計）は、この列からだけ
   * 数える（`budgetUsageOf`、設計 §7.3・タスク P-T8）。行は戻らない: 後で決済が失敗・不明・取り消し・決着になった注文の予約も、列に残ったまま。
   */
  readonly reservations: readonly MarkedReservation[];
}

/** 受けた予算の予約の行の 1 件（2 つの足: 受信の合計、上流の元本）。 */
export interface MarkedReservation {
  readonly paymentId: string;
  readonly legs: readonly { readonly network: string; readonly asset: string; readonly amount: string }[];
}

/** 空の記録（呼ぶ度に新しい値。共有の可変の集合を渡さない）。 */
export function emptyMarkedLedger(): MarkedLedger {
  return Object.freeze({
    halt: DEPLOYMENT_NOT_HALTED,
    orders: new Map<string, MarkedOrder>(),
    consumed: new Set<string>(),
    aliasIndex: new Map<string, readonly string[]>(),
    inclusionOwners: new Map<string, string>(),
    orderDigests: new Map<string, string>(),
    authOwners: new Map<string, string>(),
    reservations: Object.freeze([]),
  });
}

/** 記録の写し（集合は新しい値。読む側に、store の裏の集合を渡さない）。 */
export function snapshotMarkedLedger(ledger: MarkedLedger): MarkedLedger {
  return Object.freeze({
    halt: ledger.halt,
    orders: new Map(ledger.orders),
    consumed: new Set(ledger.consumed),
    aliasIndex: new Map(ledger.aliasIndex),
    inclusionOwners: new Map(ledger.inclusionOwners),
    orderDigests: new Map(ledger.orderDigests),
    authOwners: new Map(ledger.authOwners),
    // 列と中の行は凍結済み（置き換えでだけ変わる）。
    reservations: ledger.reservations,
  });
}

/** 行の前の、store の側の事実。 */
export interface MarkedRowContext {
  /** その注文の今の状態（行の前。注文が無ければ `undefined`）。 */
  readonly status: InternalStatus | undefined;
  /**
   * 返金の保留: 渡した取引の hash（この注文の今と前の別名・受け付けの hash・行が持つ新しい取り込みの hash）のどれかの支払いに、保留があるか
   * （store の返金の記録で答える）。authorization の全体での保留は P-T5d。
   */
  readonly refundHeld: (txRefs: readonly string[]) => boolean;
  /** `created` の行だけ: 行から読んだ注文の値（読めなければ `undefined`）。 */
  readonly created?: MarkedCreatedFacts | undefined;
}

/** 拒否の理由（数を決めた一覧）。 */
export type MarkedViolation =
  /** 印のある journal で受けない行の名前。 */
  | "unknown_event"
  /** `@deployment` を注文の行に使った、配備の行を `@deployment` 以外に書いた、注文に結び付かない行の id が違う。 */
  | "row_id"
  /** 配備の停止・解除の行として受けられない（形・停止の中の 2 つ目・効いていない停止の解除）。 */
  | "deployment_row"
  /** `created` の無い注文の行（停止の行が名指す注文を含む）。 */
  | "orphan_row"
  /** 1 度だけの行の 2 つ目。 */
  | "duplicate"
  /** 先に要る行が無い（順序）。 */
  | "missing_predecessor"
  /** あってはならない行がある。 */
  | "forbidden_predecessor"
  /** 印（`handover.evidence: 1`）の欠けた `created`。 */
  | "created_unmarked"
  /** 印はあるが、この口の注文として読めない `created`。 */
  | "created_unreadable"
  /** 注文が終わった状態（終端）の後の、発行の道の行。 */
  | "order_finished"
  /** 行の前の状態と両立しない（拒否の後の決済、予約の後の `paid_undelivered` など）。 */
  | "status_conflict"
  /** 欄の集合・形が違う（閉じた欄の表）。 */
  | "fields"
  /** `source_settled` の `rv` が 3 でない。 */
  | "version"
  /** 欄の値が、束縛・offer・前の行と食い違う。 */
  | "value_mismatch"
  /** 証拠の中の値が互いに合わない。 */
  | "evidence_inconsistent"
  /** 秒の時刻が、数値の境界（安全な整数）に収まらない。 */
  | "time_out_of_range"
  /** 決済を進めてよい条件（`settlementBlockersOf`）を満たさない。 */
  | "settlement_blocked"
  /** 発行してよい条件（`issuanceBlockersOf`）を満たさない。 */
  | "issuance_blocked"
  /** 発行の予約の鍵が、既に消費されている。 */
  | "reservation_consumed"
  /** 取り込みが外れている・いない、の状態と合わない。 */
  | "displacement_state"
  /** 決着の行の条件（`finalized` は `source_settled` が要る、など）を満たさない。 */
  | "reconcile_condition"
  /** 注文の digest が、別の注文のもの。 */
  | "order_digest_taken"
  /** 取り込みの位置（block の hash と、その block の中の log の位置）が、今、別の注文の取り込み。 */
  | "alias_collision"
  /** 束縛しようとした authorization（`authKey`）の持ち主が、既にいる（設計 §2.5）。 */
  | "credential_conflict"
  /** `created` の `handover.outboundSigner` が無い・正しいアドレスでない。 */
  | "outbound_signer"
  /** 署名する文の宛先・額・資産・domain が、記録した上流の offer と違う。 */
  | "signing_message"
  /** 署名する文の `from` が、この注文の `created` の署名者と違う。 */
  | "signer_mismatch"
  /** `signingDigest` が、行の中の文から計算し直した値（`handover_authorization`）・署名の前の記録の値（`handover_issued`）と違う。 */
  | "signing_digest"
  /**
   * 生きた追記だけ: 回復の柵のもとの注文（確かめ直しの済んでいない注文）の行を、確かめ直しの操作でない所が書こうとした。確かめずに柵を下ろさせない
   * （記録の reducer は返さない: store の行の門だけが返す）。
   */
  | "recovery_owned";

/**
 * **行だけから**: 前提の崩れを見た跡（理由が `source_evidence_assumption` の、注文を終わらせる行）があるのに、行の終わりで停止が効いておらず、
 * 跡の後に解除も無い。崩れを見たのに、止める行も停止の印も残せなかった配備の跡（タスク P-T5b）。真なら起動しない
 * （`openCheckedMainnetJournal` が `halt_unrecorded` で拒む。印と同じ扱い: 解くのは運用者）。
 * - 行の終わりで停止の行が効いていれば（跡の前でも後でも）、偽: 配備は行で止まっている（起動して、止まったまま。解くのは運用者の解除の行）。
 * - 跡の後の `deployment_halt_released`（運用者が確かめて解いた）は、それより前の跡を解く。
 */
export function markedUnrecordedHaltOf(records: readonly { readonly event: string; readonly patch: Readonly<Record<string, unknown>> }[]): boolean {
  let halted = false;
  let suspect = false;
  for (const record of records) {
    if (record.event === DEPLOYMENT_HALTED_EVENT) halted = true;
    else if (record.event === DEPLOYMENT_HALT_RELEASED_EVENT) {
      halted = false;
      suspect = false;
    } else if (ASSUMPTION_TRACE_EVENTS.includes(record.event) && record.patch["reason"] === "source_evidence_assumption") suspect = true;
  }
  return suspect && !halted;
}
/** 前提の崩れの跡になりうる行（崩れを見た注文の `unknown` と、見た停止の柵に止められたほかの注文の `source_failed`・`paid_undelivered`）。 */
const ASSUMPTION_TRACE_EVENTS: readonly string[] = ["unknown", "source_failed", "paid_undelivered"];

export type MarkedStep = { readonly ok: true; readonly ledger: MarkedLedger } | { readonly ok: false; readonly violation: MarkedViolation };

/** 注文に結び付かない、既存の行（決まりは store の既存の検査が持つ）。`paymentId` は固定。 */
export const MARKED_RECIPIENT_EVENT = "handover_recipient_registered";
export const MARKED_RECIPIENT_ROW_ID = "handover:recipient";
/** 注文の状態を終わらせる既存の行（印のある journal で受けるもの）。 */
const STATUS_EVENTS: readonly string[] = ["source_failed", "unknown", "paid_undelivered"];
const CREDENTIAL_EXPIRED_EVENT = "handover_credential_expired";
/** 発行の道の行（注文が終端の後は受けない）。見届けの行（外れ・別名・閉じる・決着・格上げ）は終端の後も受ける。 */
const ISSUANCE_PATH_EVENTS: ReadonlySet<string> = new Set([SOURCE_CREDENTIAL_BOUND_EVENT, "source_pending", "handover_budget_reserved", SOURCE_ACKNOWLEDGED_EVENT, "source_settled", "handover_issuance_reserved", "handover_authorization", "handover_issued", ...STATUS_EVENTS]);
const RULES: ReadonlyMap<string, RowRule> = new Map(EVIDENCE_ROW_RULES.map((entry) => [entry.event, entry]));

/**
 * 注文の決済・証拠・発行・見届けの行か（鎖の表の行と、状態を終わらせる行）。回復の柵のもとの注文には、確かめ直しの操作だけがこれらを書く
 * （store の行の門）。保管の期限の行（`handover_credential_expired`）と返金の行は入らない（確かめの状態を変えない）。
 */
export function isMarkedObservationRow(event: string): boolean {
  return RULES.has(event) || STATUS_EVENTS.includes(event);
}

const TX_HASH = /^0x[0-9a-f]{64}$/;
const DIGEST_HEX = /^[0-9a-f]{64}$/;
/**
 * 見届けの格上げ（`source_reconcile_escalated`）の理由の符号（閉じた一覧。設計 §2.4「真だが探索の範囲に見つからない、証拠が食い違う」）。
 * 行を作る側（`escalationPayloadOf`、`src/core/mainnet-evidence.ts`）と再生（reducer）が、この 1 つの定数を使う。確かめ直しの符号は発行の道だけのものなので入れない。
 */
export const ESCALATION_REASON_CODES = Object.freeze(["evidence_conflict", "search_incomplete", "search_not_found", "search_candidates_conflict", "search_candidate_pending"] as const);
export type EscalationReasonCode = (typeof ESCALATION_REASON_CODES)[number];
/**
 * `source_settled` の `evidence.observed` の数の上限（それ以上の行は受けない。守りとして残す）。証拠の道（P-T5a）は、1 回の探索で観測し直す候補を
 * `MAX_SEARCH_CANDIDATES`（`src/core/mainnet-evidence.ts`）までに絞り、越えた探索は「不完全」（`search_incomplete`、理由 `too_many_candidates`）として扱う。
 * よって証拠の道が作る `observed` は高々その数で、この上限を越える行は作られない（書けない行にも、「完全」にもならない）。
 */
export const MAX_OBSERVED_ALIASES = 64;
const BOUND_ROW_KEYS = ["digest", "payer", ...BOUND_KEYS] as const;

function onlyKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isPlainObject(value) && exactKeys(value, keys);
}

/** network の表（`KNOWN_NETWORKS`）に、この綴りのまま載っている資産か（大文字小文字も同じ）。予算の予約の足の区分の検査。 */
function isTableSpelling(network: string, asset: string): boolean {
  const entry = knownNetworkOf(KNOWN_NETWORKS, network);
  return entry !== undefined && knownAssetOf(entry, asset)?.id === asset;
}

/** 取り込みの位置（`txRef` を除く 3 つの欄）。 */
function blockPositionOf(value: unknown): Omit<MarkedInclusion, "txRef"> | undefined {
  if (!onlyKeys(value, ["blockNumber", "blockHash", "logIndex"])) return undefined;
  const { blockNumber, blockHash, logIndex } = value;
  if (decimalUintOf(blockNumber) === undefined || decimalUintOf(logIndex) === undefined || typeof blockHash !== "string" || !BLOCK_HASH.test(blockHash)) return undefined;
  return { blockNumber: blockNumber as string, blockHash, logIndex: logIndex as string };
}

/** 取り込み（4 つの欄ちょうど）。 */
export function markedInclusionOf(value: unknown): MarkedInclusion | undefined {
  if (!isPlainObject(value)) return undefined;
  const { txRef, ...position } = value;
  if (typeof txRef !== "string" || !TX_HASH.test(txRef)) return undefined;
  const parsed = blockPositionOf(position);
  return parsed === undefined ? undefined : Object.freeze({ txRef, ...parsed });
}

function sameInclusion(a: MarkedInclusion | undefined, b: MarkedInclusion): boolean {
  return a !== undefined && a.txRef === b.txRef && a.blockNumber === b.blockNumber && a.blockHash === b.blockHash && a.logIndex === b.logIndex;
}

/**
 * 2 つの block の組が、1 つの chain の見え方として両立する: 同じ高さなら同じ hash、違う高さなら違う hash（1 つの block の hash は 1 つの高さだけ）。
 * 証拠の行が持つ全ての組の対と、注文に記録した今の見え方の組に、この 1 つの関数を当てる。
 */
export function blockRefsConsistent(a: MarkedBlockRef, b: MarkedBlockRef): boolean {
  return a.number === b.number ? a.hash === b.hash : a.hash !== b.hash;
}

/** 組の列が、互いに、また今の見え方の組と、全て両立する。 */
function viewConsistent(view: readonly MarkedBlockRef[], refs: readonly MarkedBlockRef[]): boolean {
  const all = [...view, ...refs];
  return all.every((a, i) => all.every((b, j) => j <= i || blockRefsConsistent(a, b)));
}

function blockRefOfInclusion(inclusion: Pick<MarkedInclusion, "blockNumber" | "blockHash">): MarkedBlockRef {
  return Object.freeze({ number: inclusion.blockNumber, hash: inclusion.blockHash });
}

/** 取り込みの持ち主の鍵（block の中の log の位置）。 */
function inclusionOwnerKeyOf(inclusion: MarkedInclusion): string {
  return `${inclusion.blockHash}|${inclusion.logIndex}`;
}

/** 注文に取引の hash を足す（現れた順・重複なし）。 */
function identified(order: MarkedOrder, hashes: readonly string[]): MarkedOrder {
  const fresh = hashes.filter((hash, index) => !order.identities.includes(hash) && hashes.indexOf(hash) === index);
  return fresh.length === 0 ? order : { ...order, identities: Object.freeze([...order.identities, ...fresh]) };
}

/**
 * 返金の保留を探す取引の hash: この注文に結び付いた全ての取引の hash（今と前の別名・受け付けの hash・観測した別の hash）。述語の全ての時点
 * （決済・予約・署名の前の記録・列・store の問い合わせ）がこの 1 つの関数を使う。書こうとする行の hash は、行を当てた後の注文で数える。
 */
export function markedHoldIdentitiesOf(order: MarkedOrder): readonly string[] {
  return order.identities;
}

/** 行だけから作る、発行・決済の述語の入力（P-T1 の `EvidenceOrderFacts`）。述語そのものは `issuanceBlockersOf`・`settlementBlockersOf` だけ。 */
export function markedOrderFactsOf(order: MarkedOrder, halt: DeploymentHaltState, status: InternalStatus | undefined, refundHold: boolean): EvidenceOrderFacts {
  const has = (event: string): boolean => order.rows.includes(event);
  return Object.freeze({
    bound: has(SOURCE_CREDENTIAL_BOUND_EVENT),
    pending: has("source_pending"),
    acknowledged: has(SOURCE_ACKNOWLEDGED_EVENT),
    rejected: order.rejected,
    settled: has("source_settled"),
    statusSettled: status === "source_settled",
    displaced: order.displaced,
    escalated: order.escalated,
    reconciled: order.reconciled,
    closed: order.closed !== undefined,
    refundHold,
    deploymentHalted: halt.halted !== undefined,
  });
}

/**
 * 印のある journal の 1 行を当てはめる（純粋な関数）。受けられれば次の記録、受けられなければ理由。
 * 行の鎖（`EVIDENCE_ROW_RULES` の回数・先に要る行・あってはならない行）、行ごとの欄の表（閉じた表）、述語（`issuanceBlockersOf`・`settlementBlockersOf`）、
 * 停止（`applyDeploymentRow`）、予約の消費、別名の一括の更新を、この 1 か所で行う。
 */
export function reduceMarkedRow(ledger: MarkedLedger, row: MarkedRow, context: MarkedRowContext): MarkedStep {
  const refuse = (violation: MarkedViolation): MarkedStep => ({ ok: false, violation });
  const accept = (next: MarkedLedger): MarkedStep => ({ ok: true, ledger: Object.freeze(next) });
  const { event, paymentId, patch } = row;

  // 配備の行（`@deployment` だけ）。
  if (event === DEPLOYMENT_HALTED_EVENT || event === DEPLOYMENT_HALT_RELEASED_EVENT) {
    if (paymentId !== DEPLOYMENT_ROW_ID) return refuse("row_id");
    const halt = applyDeploymentRow(ledger.halt, row);
    if (halt === "invalid") return refuse("deployment_row");
    const found = event === DEPLOYMENT_HALTED_EVENT ? deploymentHaltOf(patch)?.paymentId : undefined;
    if (found !== undefined && !ledger.orders.has(found)) return refuse("orphan_row");
    return accept({ ...ledger, halt });
  }
  if (paymentId === DEPLOYMENT_ROW_ID) return refuse("row_id");
  // 注文に結び付かない既存の行（受取先の登録・返金）。形と状態の検査は store の既存の検査（読めない行は起動しない）。
  if (event === MARKED_RECIPIENT_EVENT) return paymentId === MARKED_RECIPIENT_ROW_ID ? accept(ledger) : refuse("row_id");
  if (REFUND_EVENTS.has(event)) return accept(ledger);
  if (!RULES.has(event) && !STATUS_EVENTS.includes(event) && event !== CREDENTIAL_EXPIRED_EVENT) return refuse("unknown_event");

  if (event === "created") {
    if (ledger.orders.has(paymentId)) return refuse("duplicate");
    const handover = patch["handover"];
    if (!isPlainObject(handover) || handover["evidence"] !== 1) return refuse("created_unmarked");
    // この注文で署名に使う署名者（必須。正しいアドレス）。注文を作った時の値が、以後この注文の署名者。
    const outboundSigner = outboundSignerOfCreated(patch);
    if (outboundSigner === undefined) return refuse("outbound_signer");
    const created = context.created;
    if (created === undefined) return refuse("created_unreadable");
    // 受信の値の 2 つの所（`source` の欄と、買い手が署名する offer）が同じ。
    if (created.offer.network !== created.network || created.offer.asset !== created.asset || created.offer.amount !== created.amount) return refuse("value_mismatch");
    // 1 つの注文の digest は 1 つの注文だけ（走っている間の検査と、再生で同じ）。
    if (ledger.orderDigests.has(created.orderDigest)) return refuse("order_digest_taken");
    const order: MarkedOrder = Object.freeze({ created, outboundSigner, rows: Object.freeze(["created"]), aliases: Object.freeze([]), identities: Object.freeze([]), view: Object.freeze([]), displaced: false, escalated: false, rejected: false });
    return accept({ ...ledger, orders: withEntry(ledger.orders, paymentId, order), orderDigests: withEntry(ledger.orderDigests, created.orderDigest, paymentId) });
  }

  const order = ledger.orders.get(paymentId);
  if (order === undefined) return refuse("orphan_row");
  const rule = RULES.get(event);
  if (rule !== undefined) {
    if (rule.repeat === "once" && order.rows.includes(event)) return refuse("duplicate");
    if (!rule.after.every((name) => order.rows.includes(name))) return refuse("missing_predecessor");
    if (rule.absent.some((name) => order.rows.includes(name))) return refuse("forbidden_predecessor");
  }
  if (ISSUANCE_PATH_EVENTS.has(event) && context.status !== undefined && isTerminal(context.status)) return refuse("order_finished");

  const facts = (next: MarkedOrder, status: InternalStatus | undefined): EvidenceOrderFacts => markedOrderFactsOf(next, ledger.halt, status, context.refundHeld(markedHoldIdentitiesOf(next)));
  const step = (next: MarkedOrder, changes: Partial<MarkedLedger> = {}): MarkedStep =>
    accept({ ...ledger, ...changes, orders: withEntry(ledger.orders, paymentId, Object.freeze({ ...next, rows: next.rows.includes(event) ? next.rows : Object.freeze([...next.rows, event]) })) });

  switch (event) {
    case SOURCE_CREDENTIAL_BOUND_EVENT: {
      if (!onlyKeys(patch, BOUND_ROW_KEYS)) return refuse("fields");
      const bound = boundAuthorizationOf(patch);
      const { digest, payer } = patch;
      // `payer` も束縛の欄と同じ正準の形（小文字の hex。設計 §2.4 の「アドレスは小文字の hex」）: 読み替えずに、そのまま既存の欄にも渡す。
      if (bound === undefined || typeof digest !== "string" || !DIGEST_HEX.test(digest) || typeof payer !== "string" || !LOWER_ADDRESS.test(payer)) return refuse("fields");
      // 数値の境界: 既存の欄（`boundCredential.validBefore`）は number で持つので、安全な整数に収まらない時刻は受けない（丸めない）。
      if (decimalSecondsToSafeNumber(bound.validBefore) === undefined) return refuse("time_out_of_range");
      const created = order.created;
      // offer の受取先・額・資産・network（`created` で、`source` の欄と offer が同じことを確かめた。よって片方と照らせば両方と同じ）。
      if (payer !== bound.from || bound.network !== created.network || bound.asset !== created.asset || bound.to !== created.payTo || bound.value !== created.amount) return refuse("value_mismatch");
      // authorization の持ち主（設計 §2.5）: 持ち主が既にいる authorization は束縛しない（この注文の 2 つ目の束縛は、上の「1 度だけ」が先に拒む）。
      const authKey = authKeyOf(bound);
      if (ledger.authOwners.has(authKey)) return refuse("credential_conflict");
      if (settlementBlockersOf(facts(order, context.status), "admission").length > 0) return refuse("settlement_blocked");
      return step({ ...order, bound }, { authOwners: withEntry(ledger.authOwners, authKey, paymentId) });
    }
    case "source_pending":
      if (!onlyKeys(patch, [])) return refuse("fields");
      if (settlementBlockersOf(facts(order, context.status), "admission").length > 0) return refuse("settlement_blocked");
      return step(order);
    case "handover_budget_reserved": {
      // 予算の予約（設計 §7.3。受信の合計と上流の元本の 2 つの足）。足の数・欄・額の形、額と区分が `created` の注文の値と同じこと、2 つの足が
      // 同じ区分（network と資産の綴りが 1 字も違わない）で、その綴りが表の綴りであること（段階 A の区分の形。タスク P-T8）。上限そのもの（件数・
      // 区分の 1 件・通算）は、配備の上限を知る store の行の門と起動時の当て直しが、この列（`reservations`）から数えて見る。
      const reservation = patch["reservation"];
      const legs = onlyKeys(patch, ["reservation"]) && onlyKeys(reservation, ["legs"]) && Array.isArray(reservation["legs"]) ? (reservation["legs"] as unknown[]) : undefined;
      if (legs === undefined || legs.length !== 2 || !legs.every((leg) => onlyKeys(leg, ["network", "asset", "amount"]) && typeof leg["network"] === "string" && typeof leg["asset"] === "string" && decimalUintOf(leg["amount"]) !== undefined)) return refuse("fields");
      const [inbound, upstream] = legs as { network: string; asset: string; amount: string }[];
      if (inbound!.amount !== order.created.amount || upstream!.amount !== order.created.upstreamAmount) return refuse("value_mismatch");
      // 区分: 受信の足は注文の受信の network と資産、上流の足は記録した上流の offer の network と資産（`created` の資産は小文字の形で持つ）。
      if (inbound!.network !== order.created.network || inbound!.asset.toLowerCase() !== order.created.asset) return refuse("value_mismatch");
      if (upstream!.network !== order.created.upstream.network || upstream!.asset.toLowerCase() !== order.created.upstream.asset) return refuse("value_mismatch");
      // 2 つの足は同じ区分の同じ綴り（合算の形）で、綴りは表の綴り（予算の照合は綴りを区別する: 違う綴りの足は別の区分として数えられてしまう）。
      if (inbound!.network !== upstream!.network || inbound!.asset !== upstream!.asset || !isTableSpelling(inbound!.network, inbound!.asset)) return refuse("value_mismatch");
      if (settlementBlockersOf(facts(order, context.status), "continuation").length > 0) return refuse("settlement_blocked");
      const recorded: MarkedReservation = Object.freeze({
        paymentId,
        legs: Object.freeze([inbound!, upstream!].map((leg) => Object.freeze({ network: leg.network, asset: leg.asset, amount: leg.amount }))),
      });
      return step(order, { reservations: Object.freeze([...ledger.reservations, recorded]) });
    }
    case SOURCE_ACKNOWLEDGED_EVENT: {
      const { ackTxRef, kind } = patch;
      if (!onlyKeys(patch, ["ackTxRef", "kind"]) || typeof ackTxRef !== "string" || !TX_HASH.test(ackTxRef) || kind !== "success") return refuse("fields");
      return step(identified({ ...order, ackTxRef }, [ackTxRef]));
    }
    case "source_settled":
      // 直前の状態が `source_acknowledged`（鎖の表の「先に要る行」とは別に、状態そのものを確かめる）。
      if (context.status !== "source_acknowledged") return refuse("status_conflict");
      return settledStep(ledger, order, row, refuse, step, facts);
    case "handover_issuance_reserved": {
      const { orderDigest, inboundIdentity } = patch;
      if (!onlyKeys(patch, ["orderDigest", "inboundIdentity"]) || typeof inboundIdentity !== "string") return refuse("fields");
      // 鍵は束縛の行から計算した形（取引の hash を含まない。`markedIssuanceIdentityOf`）。注文は `created` の注文。
      if (orderDigest !== order.created.orderDigest || inboundIdentity !== markedIssuanceIdentityOf(order)) return refuse("value_mismatch");
      if (issuanceBlockersOf(facts(order, context.status)).length > 0) return refuse("issuance_blocked");
      if (ledger.consumed.has(inboundIdentity)) return refuse("reservation_consumed");
      return step(order, { consumed: Object.freeze(new Set([...ledger.consumed, inboundIdentity])) });
    }
    case "handover_authorization": {
      // 署名する文の全体と digest（設計 §2.4 の行の表）。欄の表は閉じている。
      const signing = signingRecordOf(patch, row.seq);
      if (signing === undefined) return refuse("fields");
      // 文の値の形（正準の形だけ）を確かめ、digest を行の中の文から計算し直す。形が違えば計算しない。
      const recomputed = eip3009SigningDigestOf(signing.statement);
      const { message } = signing.statement;
      if (recomputed === undefined || !(BigInt(message.validAfter) < BigInt(message.validBefore))) return refuse("fields");
      // この注文のもの: 注文の digest と、受信の authorization の鍵。
      if (patch["orderDigest"] !== order.created.orderDigest || patch["authKey"] !== markedAuthKeyOf(order)) return refuse("value_mismatch");
      // 宛先・額・資産・domain は、記録した上流の offer と同じ。
      if (!signingMatchesUpstream(signing, order.created.upstream)) return refuse("signing_message");
      // 署名者は、この注文の `created` の署名者（再生では、入れ替える前の署名者のまま通る。今の設定の署名者との照合は、生きた追記の側）。
      if (message.from !== order.outboundSigner) return refuse("signer_mismatch");
      if (recomputed !== signing.signingDigest) return refuse("signing_digest");
      if (issuanceBlockersOf(facts(order, context.status)).length > 0) return refuse("issuance_blocked");
      return step({ ...order, authorization: signing });
    }
    case "handover_issued": {
      // 欄は、今の 4 つと `signingDigest` だけ（4 つの形は store の既存の検査）。`signingDigest` は、署名の前の記録の値と同じ。
      if (!Object.keys(patch).every((key) => ISSUED_ROW_KEYS.includes(key))) return refuse("fields");
      const digest = patch["signingDigest"];
      if (typeof digest !== "string" || digest !== order.authorization?.signingDigest) return refuse("signing_digest");
      return step(order);
    }
    case CREDENTIAL_EXPIRED_EVENT:
      if (!onlyKeys(patch, [])) return refuse("fields");
      if (!order.rows.includes("handover_issued")) return refuse("missing_predecessor");
      if (order.rows.includes(CREDENTIAL_EXPIRED_EVENT)) return refuse("duplicate");
      return step(order);
    case "source_failed":
      // facilitator が成功を返した注文を、拒否で終わらせない（結果は `source_settled` か `unknown`）。
      if (order.rows.includes(SOURCE_ACKNOWLEDGED_EVENT)) return refuse("status_conflict");
      return step({ ...order, rejected: true });
    case "paid_undelivered":
      // 「受信は成立・未発行」は `source_settled` の注文の、予約の前だけ（予約の後は `unknown`。設計 §2.4 の再起動の表）。
      if (context.status !== "source_settled" || order.rows.includes("handover_issuance_reserved")) return refuse("status_conflict");
      return step(order);
    case "unknown":
      return step(order);
    case SOURCE_DISPLACED_EVENT: {
      const lost = markedInclusionOf(patch["lost"]);
      if (!onlyKeys(patch, ["lost"]) || lost === undefined) return refuse("fields");
      if (order.displaced || order.reconciled !== undefined) return refuse("displacement_state");
      if (!sameInclusion(order.alias, lost)) return refuse("value_mismatch");
      // 外れた取り込みの chain の見え方は捨て（載り直しの chain では、同じ高さで hash が違ってよい）、外れた位置の持ち主を放す。
      // （外れた位置は、この注文の今の取り込み: 載った時に持ち主になり、外れるまで他の注文は持てない。）
      return step({ ...order, displaced: true, view: Object.freeze([]) }, { inclusionOwners: withoutEntry(ledger.inclusionOwners, inclusionOwnerKeyOf(lost)) });
    }
    case SOURCE_REALIASED_EVENT: {
      const inclusion = markedInclusionOf(patch["inclusion"]);
      const previous = markedInclusionOf(patch["previous"]);
      if (!onlyKeys(patch, ["inclusion", "previous"]) || inclusion === undefined || previous === undefined) return refuse("fields");
      if (!order.displaced || order.reconciled !== undefined) return refuse("displacement_state");
      // 前の取り込みは、外れた今の取り込み。新しい取り込みは、元と全く同じでもよい（receipt が一時的に消えて戻った場合。設計 §2.3・§2.4 は禁じない）。
      if (!sameInclusion(order.alias, previous)) return refuse("value_mismatch");
      return realias(ledger, paymentId, identified({ ...order, displaced: false, view: Object.freeze([blockRefOfInclusion(inclusion)]) }, [inclusion.txRef]), inclusion, refuse, step);
    }
    case HANDOVER_CLOSED_EVENT: {
      const reason = patch["reason"];
      if (!onlyKeys(patch, ["reason"]) || (reason !== "expired_unsettled" && reason !== "reconciled_without_settlement")) return refuse("fields");
      // 閉じるのは、まだ終わっていない注文だけ（設計 §2.4 の見届け: 注文が終わった状態になれば、終わらせる仕事は終わり）。閉じた注文は終わった状態になる
      // （store が状態を `closed` にする。再起動の照合は 2 つ目の終わりの行を書かない）。
      if (context.status !== undefined && isTerminal(context.status)) return refuse("status_conflict");
      // 期限で閉じるのは決済の無い注文、決着で閉じるのは発行しない決着の出た注文。
      // 期限で閉じるのは、facilitator の成功の応答（`source_acknowledged`）の無い注文だけ（タスク P-T5c。厳しい側の読み）: 応答を受けた注文は、支払いが
      // 載ったかもしれない。期限で閉じると「決済されていない」と見せてしまうので、決着（`paid_finalized`・`unused_after_expiry`・`canceled`）を待って閉じる。
      if (reason === "expired_unsettled" ? order.rows.includes("source_settled") || order.rows.includes(SOURCE_ACKNOWLEDGED_EVENT) : order.reconciled === undefined || order.reconciled === "finalized") return refuse("status_conflict");
      return step({ ...order, closed: reason });
    }
    case SOURCE_RECONCILED_EVENT:
      return reconciledStep(ledger, paymentId, order, patch, refuse, step);
    case SOURCE_RECONCILE_ESCALATED_EVENT: {
      const reason = patch["reason"];
      if (!onlyKeys(patch, ["reason"]) || typeof reason !== "string" || !(ESCALATION_REASON_CODES as readonly string[]).includes(reason)) return refuse("fields");
      return step({ ...order, escalated: true });
    }
    default:
      return refuse("unknown_event");
  }
}

type Refuse = (violation: MarkedViolation) => MarkedStep;
type Step = (next: MarkedOrder, changes?: Partial<MarkedLedger>) => MarkedStep;

/** `source_settled`（`rv: 3`）: 証拠の形と中の値、束縛との照合、書こうとする行を合わせた述語。 */
function settledStep(
  ledger: MarkedLedger,
  order: MarkedOrder,
  row: MarkedRow,
  refuse: Refuse,
  step: Step,
  facts: (next: MarkedOrder, status: InternalStatus | undefined) => EvidenceOrderFacts,
): MarkedStep {
  const { patch } = row;
  if (!onlyKeys(patch, ["txRef", "eventId", "rv", "payer", "evidence"])) return refuse("fields");
  if (patch["rv"] !== EVIDENCE_RECORD_VERSION) return refuse("version");
  const { txRef, eventId, payer, evidence } = patch;
  if (typeof txRef !== "string" || !TX_HASH.test(txRef) || typeof eventId !== "string" || typeof payer !== "string" || !LOWER_ADDRESS.test(payer)) return refuse("fields");
  if (!onlyKeys(evidence, ["inclusion", "observedHead", "confirmations", "observed"])) return refuse("fields");
  const position = blockPositionOf(evidence["inclusion"]);
  const head = blockRefOf(evidence["observedHead"]);
  const confirmations = decimalUintOf(evidence["confirmations"]);
  const observed = evidence["observed"];
  if (position === undefined || head === undefined || confirmations === undefined || !Array.isArray(observed) || observed.length > MAX_OBSERVED_ALIASES || !observed.every((hash) => typeof hash === "string" && TX_HASH.test(hash))) return refuse("fields");
  const bound = order.bound;
  if (bound === undefined || payer !== bound.from || eventId !== bound.nonce) return refuse("value_mismatch");
  // 証拠の中の値が互いに合う: 深さは 1 以上で、取り込みから頭までの数を超えない（よって頭は取り込みより前でない）。観測した別の hash は重複せず取り込みの hash を含まない。
  const depth = BigInt(head.number) - BigInt(position.blockNumber) + 1n;
  if (confirmations < 1n || confirmations > depth || new Set(observed).size !== observed.length || observed.includes(txRef)) return refuse("evidence_inconsistent");
  // block の組（取り込みと観測した頭）が、1 つの chain の見え方として両立する（同じ高さなら同じ hash、違う高さなら違う hash）。
  const refs = [blockRefOfInclusion(position), head];
  if (!viewConsistent(order.view, refs)) return refuse("evidence_inconsistent");
  // facilitator の成功の応答の hash が、取り込みか、観測した別の hash（載り直しの前の hash）であること。
  if (txRef !== order.ackTxRef && !observed.includes(order.ackTxRef)) return refuse("value_mismatch");
  const inclusion: MarkedInclusion = Object.freeze({ txRef, ...position });
  // 取り込みと観測した別の hash は、この注文の取引の hash として残す（以後の全ての時点の返金の保留の検索に入る）。
  const next: MarkedOrder = identified({ ...order, rows: Object.freeze([...order.rows, "source_settled"]), view: Object.freeze(refs) }, [txRef, ...(observed as string[])]);
  // 書こうとする行を合わせて述語を評価する（行が書けたものとして、今の状態も `source_settled`。返金の保留は、この行の hash も含めて探す）。
  if (issuanceBlockersOf(facts(next, "source_settled")).length > 0) return refuse("issuance_blocked");
  return realias(ledger, row.paymentId, next, inclusion, refuse, step);
}

/** 決着（4 つの結果）。`finalized`・`paid_finalized` は取り込みを持つ。 */
function reconciledStep(ledger: MarkedLedger, paymentId: string, order: MarkedOrder, patch: Readonly<Record<string, unknown>>, refuse: Refuse, step: Step): MarkedStep {
  const outcome = patch["outcome"];
  if (typeof outcome !== "string" || !(RECONCILE_OUTCOMES as readonly string[]).includes(outcome)) return refuse("fields");
  const withInclusion = outcome === "finalized" || outcome === "paid_finalized";
  if (!onlyKeys(patch, withInclusion ? ["outcome", "inclusion", "finalizedAnchor"] : ["outcome", "finalizedAnchor"])) return refuse("fields");
  const anchor = blockRefOf(patch["finalizedAnchor"]);
  const inclusion = withInclusion ? markedInclusionOf(patch["inclusion"]) : undefined;
  if (anchor === undefined || (withInclusion && inclusion === undefined)) return refuse("fields");
  if (inclusion !== undefined && BigInt(anchor.number) < BigInt(inclusion.blockNumber)) return refuse("evidence_inconsistent");
  // block の組（確定の anchor・取り込み）が、互いに、また今の見え方の組と両立する。
  const refs = inclusion === undefined ? [anchor] : [blockRefOfInclusion(inclusion), anchor];
  if (!viewConsistent(order.view, refs)) return refuse("evidence_inconsistent");
  const settled = order.rows.includes("source_settled");
  // `finalized` は `source_settled` のある注文だけ（今の取り込みは `source_settled` で初めて決まる）。外れていない注文は、今の取り込みの確定だけ。
  // **外れた注文**（タスク P-T5c の決め。`src/core/mainnet-evidence.ts` の冒頭の 5「古すぎる取り込み」）: 確定の anchor で確かめた取り込みなら、今の別名と
  // 違ってもよい（`latest` の祖先の確かめが届かない古い取り込みは、載り直しの行 `source_realiased` を書けない）。その取り込みに別名を付け替えるが、
  // **外れたまま**にする（外れを解くのは `source_realiased` だけ。記録 §4）: 発行は `displaced` で止まり続け、決済済みとも言わない（厳しい側）。
  // `paid_finalized` は `source_settled` の無い注文だけ。
  if (outcome === "finalized" && (!settled || (!order.displaced && !sameInclusion(order.alias, inclusion!)))) return refuse("reconcile_condition");
  if (outcome === "paid_finalized" && settled) return refuse("reconcile_condition");
  // 取り込みの持ち主: 外れていない注文の `finalized` の取り込みは今の別名（この注文のもの）。外れた注文の `finalized` と `paid_finalized` は `realias` が確かめる。
  // 決着の後に block の組を持つ行は来ない（決着は 1 度、決着の後の外れ・載り直し・決済は拒む）ので、見え方には足さない。
  const next: MarkedOrder = identified({ ...order, reconciled: outcome as ReconcileOutcome }, inclusion === undefined ? [] : [inclusion.txRef]);
  // 運用者が示した取引（`paid_finalized`）と、外れた注文の確定した取り込みも、別名の索引を同じ行の中で一度に更新する。
  return outcome === "paid_finalized" || (outcome === "finalized" && order.displaced) ? realias(ledger, paymentId, next, inclusion!, refuse, step) : step(next);
}

/** 取り込みの位置（block の中の log の位置）が、今、別の注文のもの。 */
function ownedByOther(ledger: MarkedLedger, paymentId: string, inclusion: MarkedInclusion): boolean {
  const owner = ledger.inclusionOwners.get(inclusionOwnerKeyOf(inclusion));
  return owner !== undefined && owner !== paymentId;
}

/**
 * 別名の一括の更新: 今の取り込み・注文の別名・全体の索引（取引の hash の索引と、取り込みの位置の持ち主）を、1 つの行の中で一度に変える。
 * 取り込みの位置が別の注文のものなら、何も変えずに拒む。
 */
function realias(ledger: MarkedLedger, paymentId: string, order: MarkedOrder, inclusion: MarkedInclusion, refuse: Refuse, step: Step): MarkedStep {
  if (ownedByOther(ledger, paymentId, inclusion)) return refuse("alias_collision");
  const known = order.aliases.includes(inclusion.txRef);
  const aliases = known ? order.aliases : Object.freeze([...order.aliases, inclusion.txRef]);
  const owners = ledger.aliasIndex.get(inclusion.txRef) ?? [];
  const aliasIndex = owners.includes(paymentId) ? ledger.aliasIndex : withEntry(ledger.aliasIndex, inclusion.txRef, Object.freeze([...owners, paymentId]));
  const key = inclusionOwnerKeyOf(inclusion);
  const inclusionOwners = ledger.inclusionOwners.get(key) === paymentId ? ledger.inclusionOwners : withEntry(ledger.inclusionOwners, key, paymentId);
  return step({ ...order, alias: inclusion, aliases }, { aliasIndex, inclusionOwners });
}

function withEntry<V>(map: ReadonlyMap<string, V>, key: string, value: V): ReadonlyMap<string, V> {
  const next = new Map(map);
  next.set(key, value);
  return next;
}

function withoutEntry<V>(map: ReadonlyMap<string, V>, key: string): ReadonlyMap<string, V> {
  const next = new Map(map);
  next.delete(key);
  return next;
}

/** 発行の続きの列: `source_settled` の今の状態で、まだ発行していない注文（止める理由つき。空なら進めてよい）。 */
export interface MarkedIssuanceWork {
  readonly paymentId: string;
  readonly blockers: readonly IssuanceBlocker[];
}

/**
 * 発行の続きの列を、記録と注文の状態から作る（見届けの列とは別に作る）。今の状態が `source_settled` の注文だけ（閉じた注文は状態が `closed` で、
 * 入らない）。返金の保留は、この注文の今と前の別名・受け付けの hash で探す（`markedHoldIdentitiesOf`）。
 */
export function markedIssuanceQueueOf(
  ledger: MarkedLedger,
  statusOf: (paymentId: string) => InternalStatus | undefined,
  refundHeld: (paymentId: string, txRefs: readonly string[]) => boolean,
  liveFactsOf?: (paymentId: string) => EvidenceOrderFacts | undefined,
): readonly MarkedIssuanceWork[] {
  const work: MarkedIssuanceWork[] = [];
  for (const [paymentId, order] of ledger.orders) {
    const status = statusOf(paymentId);
    if (status !== "source_settled" || order.rows.includes("handover_issued")) continue;
    // 動いている store は、鍵の直前の述語と同じ入力（`liveFactsOf`）を渡す: 行になっていない停止も、列と鍵の直前で同じに見える。行だけからの時は下の作り。
    const facts = liveFactsOf?.(paymentId) ?? markedOrderFactsOf(order, ledger.halt, status, refundHeld(paymentId, markedHoldIdentitiesOf(order)));
    work.push(Object.freeze({ paymentId, blockers: issuanceBlockersOf(facts) }));
  }
  return Object.freeze(work);
}

/**
 * 見届けの列（設計 §2.4）。2 つの仕事は互いに独立: `settlement` = 束縛があり、決着の行が無い注文（支払いの決着。閉じた注文も残る: 設計 §2.4 の (B)
 * 「発行しない見届け」。束縛した authorization は `validBefore` まで生きている）。`closing` = 束縛があり、閉じる行も予約も無く、状態が終端でない注文
 * （途中で止まった注文を終わらせる。決着が先に出ていても残る。閉じた注文は入らない）。
 */
export interface MarkedWitnessQueue {
  readonly settlement: readonly string[];
  readonly closing: readonly string[];
}

export function markedWitnessQueueOf(ledger: MarkedLedger, statusOf: (paymentId: string) => InternalStatus | undefined): MarkedWitnessQueue {
  const settlement: string[] = [];
  const closing: string[] = [];
  for (const [paymentId, order] of ledger.orders) {
    if (!order.rows.includes(SOURCE_CREDENTIAL_BOUND_EVENT)) continue;
    if (order.reconciled === undefined) settlement.push(paymentId);
    const status = statusOf(paymentId);
    // 閉じた注文は状態が `closed`（終端）なので、ここで外れる。
    if (!order.rows.includes("handover_issuance_reserved") && !(status !== undefined && isTerminal(status))) closing.push(paymentId);
  }
  return Object.freeze({ settlement: Object.freeze(settlement), closing: Object.freeze(closing) });
}
