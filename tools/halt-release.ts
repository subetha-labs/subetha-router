/**
 * 配備の停止を解く運用者の道具（`docs/mainnet-public-i1-records.md` §4、タスク P-T5c）。
 *
 *   tsx tools/halt-release.ts release --reason <1 行の理由>
 *       [--halt-cause <implementation_mismatch|upgraded_log|implementation_malformed> --halt-block-number <10 進> --halt-block-hash <0x..>
 *        [--observed-implementation <0x..>]]
 *
 * - Router を止めてから使う（journal の lock が取れなければ、何も書かずに拒む）。設定は Router と同じ読み取り・同じ検査（mainnet の形だけ）。
 * - 順: lock → 停止の印がこの配備の正準の印であること → journal を開く（行の中身の検査つき。印が在っても開けるのは、この道具の道だけ）→
 *   確定した anchor で実装が承認した値であること → 停止の行が効いていなければ書く（`--halt-*` で崩れ方と block を示す。道具は値を作らない）→
 *   解除の行 → 控えの同期 → その後でだけ印を消してディレクトリを fsync。`halt_unrecorded` の journal も同じ道で解く。
 * - 途中で落ちても、もう一度同じ実行で終わらせられる（`releaseMainnetDeploymentHalt` の説明）。
 * - 失敗の文は、決まった文言の拒否か、種類の符号だけ（設定したパス・秘密・RPC の URL を出さない）。
 * - 証拠の読み手（chain の RPC）は、組み立てる側が渡す（`HaltReleaseDeps.readerOf`）。実際の RPC への接続は、P-T13 の承認まで作らない: 渡されなければ拒む。
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { ConfigError, KNOWN_NETWORKS } from "../src/config.js";
import { checkedMainnetCompositionOf, loadMainnetRuntimeConfig, mainnetJournalIdentityOf, resolvedMainnetManagedStorageOf, type MainnetRuntimeConfig } from "../src/config-mainnet.js";
import { HaltReleaseRefusedError, JournalLockedError, MainnetJournalRefusedError, releaseMainnetDeploymentHalt, type DurableFs, type ReleaseDeploymentHaltResult } from "../src/core/journal.js";
import { stageBoundReaderOf } from "../src/core/handover.js";
import { trackedMonotonicClockOf } from "../src/shared/monotonic-clock.js";
import { IntentStore } from "../src/core/store.js";
import { MarkedBudgetRefusedError } from "../src/core/budget.js";
import { PRODUCTION_DEPLOYMENT_CONSTANTS, type DeploymentConstants } from "../src/deployment-constants.js";
import type { EvidenceReader } from "../src/ports/evidence.js";
import type { KnownNetwork } from "../src/shared/networks.js";

export interface HaltReleaseRequest {
  readonly reason: string;
  /** 停止の行が効いていない時だけ使う（運用者が調べた崩れ方と、崩れを見た block）。 */
  readonly recordedHalt?: { readonly cause: string; readonly block: { readonly number: string; readonly hash: string }; readonly observedImplementation?: string };
}

export interface HaltReleaseEvidence {
  readonly reader: EvidenceReader;
  readonly monotonicNow: () => number;
  /**
   * 読み手の接続を閉じる口（P-T13b の 9。**型だけ**: 本物の読み取りを渡せる形のため。合成の読み手は持たない）。P-T13c では、この道具は呼ばない
   * （ふるまいは変えない）。いつ・どう呼ぶか（閉じるのを待つ上限を含む）は、本物の読み手をつなぐ P-T13d で決める。
   */
  readonly close?: () => Promise<void>;
}

export interface HaltReleaseOptions {
  /** 試験だけ: ファイルの操作の差し替え（途中で落ちる場合を作る）。 */
  readonly fs?: DurableFs;
  readonly networks?: readonly KnownNetwork[];
}

/**
 * 検査済みの構成で停止を解く。構成は、最初の await の前に深く凍らせて写し、束と照らし直し、承認の上限を 1 度だけ計算する（Router の合成と同じ
 * `checkedMainnetCompositionOf`。以後は写しだけを読む）。読み手は、この口の受信の network と資産の読み手であることを確かめ、lock の中で、
 * 起動と同じ検査（`startupCheck`）と、確定した anchor での実装の確かめ（`readImplementation`）の両方が通った時だけ書く。
 */
export async function releaseHalt(
  liveConfig: MainnetRuntimeConfig,
  constants: DeploymentConstants,
  request: HaltReleaseRequest,
  evidence: HaltReleaseEvidence,
  options: HaltReleaseOptions = {},
): Promise<ReleaseDeploymentHaltResult> {
  const { config, approvedLimits } = checkedMainnetCompositionOf(liveConfig, constants, options.networks ?? KNOWN_NETWORKS);
  const profile = config.router.handover.profiles[0]!;
  const identity = evidence.reader.identity;
  if (identity.network !== profile.source.network || identity.asset !== profile.source.asset.toLowerCase()) {
    throw new ConfigError("mainnet shape: the evidence reader does not read the handover profile's inbound network and asset");
  }
  // 承認した実装は、検査済みの設定（束と照らした値）だけから取る。読み手が照らす値が同じでなければ、読む前に拒む（読み手が別の実装を「確かめた」
  // まま、解除の行に設定の値を書くことを防ぐ）。
  const expectedImplementation = config.inboundEvidence.expectedImplementation.toLowerCase();
  if (identity.expectedImplementation !== expectedImplementation) {
    throw new ConfigError("mainnet shape: the evidence reader verifies a different implementation than the checked config approves");
  }
  const { managedStorage } = await resolvedMainnetManagedStorageOf(config, options.fs);
  const budgetMs = config.inboundEvidence.budgetMs;
  return releaseMainnetDeploymentHalt({
    journalPath: config.journalPath,
    checkpointPath: config.checkpointPath,
    expect: mainnetJournalIdentityOf(config),
    managedStorage,
    ...(options.fs === undefined ? {} : { fsForTest: options.fs }),
    // Router の起動と同じ、行の中身の検査（store の 1 行の遷移の再生）と、承認の上限の当て直し（`setMarkedLimits`。注文の額・予約の行が上限に
    // 収まらない journal は、起動と同じく 1 バイトも書かずに拒む。タスク P-T8）。`halt_unrecorded` の拒否だけは掛けない（それを解くのがこの道具）。
    checkRows: (records) => {
      IntentStore.replayMarked(records).setMarkedLimits(approvedLimits);
    },
    verifyImplementation: async () => {
      // 期限を過ぎて届いた答え・単調な時計が戻った間の答えは、成功でも使わない（core と同じ包み。後戻りを見張る時計は、2 つの確かめで 1 つ。
      // 設計 §3）。遅れ・後戻りなら解かず、何も書かない。
      const clock = trackedMonotonicClockOf(() => evidence.monotonicNow());
      const reader = stageBoundReaderOf(evidence.reader, clock);
      const startedAt = clock.read();
      if (startedAt === undefined) return undefined;
      const startup = await reader.startupCheck(startedAt + budgetMs);
      if (!startup.ok) return undefined;
      const readAt = clock.read();
      if (readAt === undefined) return undefined;
      const read = await reader.readImplementation({ anchor: "finalized", deadlineAt: readAt + budgetMs });
      if (clock.broken) return undefined;
      if (read.kind !== "observed" || read.implementationVerified !== true || read.anchor.kind !== "finalized") return undefined;
      return { number: read.anchor.number, hash: read.anchor.hash };
    },
    expectedImplementation,
    reason: request.reason,
    ...(request.recordedHalt === undefined ? {} : { recordedHalt: request.recordedHalt }),
  });
}

export interface HaltReleaseIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly readFile: (file: string) => string;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

export interface HaltReleaseMainDeps {
  /** 証拠の読み手を作る（設定から）。無ければ拒む（実際の RPC への接続は P-T13 まで作らない）。 */
  readonly evidenceOf?: (config: MainnetRuntimeConfig) => HaltReleaseEvidence;
  readonly constants?: DeploymentConstants;
  readonly options?: HaltReleaseOptions;
}

const USAGE =
  "usage: halt-release release --reason <text> [--halt-cause <cause> --halt-block-number <n> --halt-block-hash <0x..> [--observed-implementation <0x..>]]";
const FLAGS = ["--reason", "--halt-cause", "--halt-block-number", "--halt-block-hash", "--observed-implementation"] as const;

function argsOf(argv: readonly string[]): Map<string, string> | undefined {
  if (argv[0] !== "release" || argv.length % 2 !== 1) return undefined;
  const values = new Map<string, string>();
  for (let index = 1; index < argv.length; index += 2) {
    const flag = argv[index]!;
    if (!(FLAGS as readonly string[]).includes(flag) || values.has(flag)) return undefined;
    values.set(flag, argv[index + 1]!);
  }
  if (!values.has("--reason")) return undefined;
  const halt = ["--halt-cause", "--halt-block-number", "--halt-block-hash"].filter((flag) => values.has(flag));
  // 停止の行の欄は、3 つ揃うか、どれも無いか。`--observed-implementation` は、ほかの 3 つと一緒の時だけ。
  if (halt.length !== 0 && halt.length !== 3) return undefined;
  if (values.has("--observed-implementation") && halt.length === 0) return undefined;
  return values;
}

/** CLI。終了の符号を返す（0 = 解いた・何も無かった、1 = 拒んだ・失敗、2 = 使い方の誤り）。 */
export async function main(argv: readonly string[], io: HaltReleaseIo, deps: HaltReleaseMainDeps = {}): Promise<number> {
  const args = argsOf(argv);
  if (args === undefined) {
    io.err(USAGE);
    return 2;
  }
  try {
    const config = loadMainnetRuntimeConfig(io.env, io.readFile);
    if (deps.evidenceOf === undefined) {
      io.err("halt release refused: no evidence reader is wired (the chain RPC connection is not approved yet)");
      return 1;
    }
    const observed = args.get("--observed-implementation");
    const request: HaltReleaseRequest = {
      reason: args.get("--reason")!,
      ...(args.has("--halt-cause")
        ? {
            recordedHalt: {
              cause: args.get("--halt-cause")!,
              block: { number: args.get("--halt-block-number")!, hash: args.get("--halt-block-hash")! },
              ...(observed === undefined ? {} : { observedImplementation: observed }),
            },
          }
        : {}),
    };
    const result = await releaseHalt(config, deps.constants ?? PRODUCTION_DEPLOYMENT_CONSTANTS, request, deps.evidenceOf(config), deps.options);
    io.out(JSON.stringify(result));
    return 0;
  } catch (error) {
    io.err(haltReleaseErrorTextOf(error));
    return 1;
  }
}

/**
 * 失敗の文: 決まった文言の拒否（設定・journal の拒否・解除の拒否。値は出さない）はそのまま。lock が取れない時は決まった文（lock のパスを出さない）。
 * ほかの失敗は種類の符号だけ。
 */
export function haltReleaseErrorTextOf(error: unknown): string {
  if (error instanceof ConfigError || error instanceof MainnetJournalRefusedError || error instanceof HaltReleaseRefusedError || error instanceof MarkedBudgetRefusedError) return error.message;
  if (error instanceof JournalLockedError) return "halt release refused: the journal lock is held (stop the Router first)";
  const code = (error as { code?: unknown } | null)?.code;
  return `halt release failed (${typeof code === "string" && /^[A-Za-z0-9_]{1,32}$/.test(code) ? code : "unexpected error"})`;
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
