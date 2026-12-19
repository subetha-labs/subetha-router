/**
 * 返金の運用者の道具（`docs/refund-design.md` §7.2・§8）。鍵も RPC も使わない。送金もしない。
 *
 *   npm run refunds -- list --journal <path> [--config <path>] [--class R|U|N|in_progress|out_of_scope]
 *   npm run refunds -- candidates --port <n>
 *   npm run refunds -- plan   --port <n> --request <json file>
 *   npm run refunds -- signed --port <n> --refund <refundId>
 *   npm run refunds -- sent   --port <n> --refund <refundId> --tx <txRef>
 *   npm run refunds -- cancel --port <n> --refund <refundId> [--evidence <json file>]
 *   npm run refunds -- reconcile --port <n> --payment <paymentId> --tx <txRef>
 *
 * - `reconcile`（印のある journal の配備だけ）: 運用者が示した取引の hash で、その注文の見届けを Router に走らせる。Router が確定の anchor で観測して
 *   通った時だけ決着の行を書く（示した値は手がかり）。出力は固定の語だけ。
 * - `list` は journal を**読むだけ**（排他を取らず、journal を開かず、1 バイトも書かない。改行で終わっていない最後の 1 行は無視する）。Router が止まっていても使える。
 *   出力は 1 件 1 行の JSON（受信の支払いごと）。`--config`（Router の設定ファイル）が無いと、静的な購入の受信レールを引けないので U（`source_rail_unknown`）になる。
 * - ほかは運用者の口（`127.0.0.1` の専用の port）へ送る。token は env `ROUTER_REFUND_OPERATOR_TOKEN`。Router が動いていなければ失敗する。
 * - チェーンの確認は `npm run outbound:unused` と運用者の手作業。確認の出力を `plan` の `evidence` に貼る。
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { parseRouterConfig, type RouterConfig } from "../src/config.js";
import type { JournalRecord } from "../src/core/journal.js";
import { isMarkedJournalFirstLine, journalHeaderOfLine } from "../src/core/mainnet-records.js";
import { refundEnvOf } from "../src/core/refund-env.js";
import { IntentStore, type RefundCandidate } from "../src/core/store.js";
import { HANDOVER_RECONCILE_PATH } from "../src/http/refund-operator.js";

/** 支払いからこの日数を過ぎた R に印を付ける（オーナーの回答 Q3: 7 日以内に返す）。 */
export const REFUND_DUE_DAYS = 7;
/** 申告を受ける期限（支払いから 90 日）。過ぎた申告だけの支払いに印を付ける。 */
export const REFUND_CLAIM_DAYS = 90;
const DAY_MS = 86_400_000;
const CLASSES = ["R", "U", "N", "in_progress", "out_of_scope"] as const;

export interface RefundListRow extends RefundCandidate {
  /** 支払い（settle の行。申告だけなら申告の行）からの日数（切り捨て）。 */
  readonly ageDays?: number;
  /** R で、返金が送金済みでなく、支払いから 7 日を過ぎている。 */
  readonly overdue?: true;
  /** 申告だけの支払いで、90 日を過ぎている。 */
  readonly claimWindowPassed?: true;
}

/** journal の本文を行に読む。改行で終わっていない最後の 1 行は無視する（書いている途中かもしれない）。途中の壊れた行は失敗（黙って飛ばさない）。 */
export function recordsOf(journalText: string): JournalRecord[] {
  return journalOf(journalText).records;
}

/**
 * journal の本文を読む（見出しを知る形。タスク P-T5c）: 1 行目が印のある journal の見出し（`isMarkedJournalFirstLine`）なら、それを行として読まずに
 * `marked` とし、行の `seq` は 2 行目から 1 で数える。見出しに似た 1 行目（印の名前を持つが正準の形でない）も、行としては読まない（失敗）。
 */
export function journalOf(journalText: string): { readonly marked: boolean; readonly records: JournalRecord[] } {
  const lines = journalText.split("\n");
  lines.pop();
  const marked = lines.length > 0 && isMarkedJournalFirstLine(lines[0]!);
  if (marked && journalHeaderOfLine(lines[0]!) === undefined) throw new Error("journal line 1 is not the canonical header line");
  const offset = marked ? 1 : 0;
  const out: JournalRecord[] = [];
  lines.slice(offset).forEach((rawLine, rawIndex) => {
    const line = rawLine;
    const index = rawIndex + offset;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      throw new Error(`journal line ${index + 1} is not JSON`);
    }
    const { seq, at, paymentId, event, patch } = (row ?? {}) as Record<string, unknown>;
    if (typeof seq !== "number" || typeof at !== "string" || typeof paymentId !== "string" || typeof event !== "string" || patch === null || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error(`journal line ${index + 1} is not a journal row`);
    }
    // 連番は Router の読み込みと同じ（1 から、欠け・重複・入れ替えなし）。行が 1 つ欠けた journal から「署名していない」と読まない。
    if (seq !== out.length + 1) throw new Error(`journal line ${index + 1} has seq ${String(seq)}, expected ${out.length + 1}`);
    out.push({ seq, at, paymentId, event, patch: patch as Record<string, unknown> });
  });
  return { marked, records: out };
}

/** 一覧（読むだけ）。`config` が無ければ静的な購入の受信レールは引けない。 */
export function listRefunds(journalText: string, config: RouterConfig | undefined, nowMs: number): RefundListRow[] {
  // 印のある journal は、Router の読み込みと同じ reducer で再生する（見出しを行として読まない。`paid_finalized` の返金の事実もここから）。
  const journal = journalOf(journalText);
  const store = journal.marked ? IntentStore.replayMarked(journal.records) : IntentStore.replayReadOnly(journal.records);
  return store.refundCandidates(refundEnvOf(config)).map((candidate) => {
    const since = Date.parse(candidate.settledAt ?? candidate.claimedAt ?? candidate.pendingAt ?? "");
    if (!Number.isFinite(since)) return candidate;
    const ageDays = Math.max(0, Math.floor((nowMs - since) / DAY_MS));
    const overdue = candidate.class === "R" && candidate.refund?.state !== "sent" && nowMs - since > REFUND_DUE_DAYS * DAY_MS;
    const late = candidate.paymentIds.length === 0 && nowMs - since > REFUND_CLAIM_DAYS * DAY_MS;
    return { ...candidate, ageDays, ...(overdue ? { overdue: true as const } : {}), ...(late ? { claimWindowPassed: true as const } : {}) };
  });
}

function argOf(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

const USAGE = "usage: refunds list --journal <path> [--config <path>] [--class <R|U|N|in_progress|out_of_scope>] | candidates|plan|signed|sent|cancel|reconcile --port <n> ...";

export interface RefundsIo {
  readonly read: (file: string) => string;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly nowMs: () => number;
  readonly fetch: typeof fetch;
}

/** 運用者の口へ送る。宛先は常に `127.0.0.1`（host は引数で変えられない）。redirect は追わない。 */
async function callOperator(io: RefundsIo, port: number, method: "GET" | "POST", path: string, body?: unknown): Promise<number> {
  const token = io.env["ROUTER_REFUND_OPERATOR_TOKEN"] ?? "";
  if (token === "") {
    io.err("ROUTER_REFUND_OPERATOR_TOKEN is required");
    return 2;
  }
  let response: Response;
  try {
    response = await io.fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    io.err("the refund operator listener did not answer (is the Router running with ROUTER_REFUND_OPERATOR_PORT set?)");
    return 1;
  }
  const text = await response.text();
  io.out(text);
  return response.status === 200 ? 0 : 1;
}

/** 入力のファイルを JSON として読む。失敗の文言は固定（`JSON.parse` の例外は入力の一部を含むので、そのまま出さない）。 */
function jsonOf(text: string, role: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${role} is not valid JSON`);
  }
}

export async function main(argv: readonly string[], io: RefundsIo): Promise<number> {
  const command = argv[0];
  if (command === "list") {
    const journal = argOf(argv, "--journal");
    const cls = argOf(argv, "--class");
    if (journal === undefined || (cls !== undefined && !(CLASSES as readonly string[]).includes(cls))) {
      io.err(USAGE);
      return 2;
    }
    let config: RouterConfig | undefined;
    const configPath = argOf(argv, "--config");
    if (configPath !== undefined) {
      const document: unknown = jsonOf(io.read(configPath), "the config file");
      config = parseRouterConfig((document as { router?: unknown } | null)?.router);
    }
    for (const row of listRefunds(io.read(journal), config, io.nowMs())) {
      if (cls === undefined || row.class === cls) io.out(JSON.stringify(row));
    }
    return 0;
  }
  if (command !== "candidates" && command !== "plan" && command !== "signed" && command !== "sent" && command !== "cancel" && command !== "reconcile") {
    io.err(USAGE);
    return 2;
  }
  const portRaw = argOf(argv, "--port") ?? "";
  const port = /^[0-9]{1,5}$/.test(portRaw) ? Number(portRaw) : Number.NaN;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    io.err(USAGE);
    return 2;
  }
  if (command === "candidates") return callOperator(io, port, "GET", "/operator/refunds/candidates");
  if (command === "reconcile") {
    // 運用者が示した取引の hash での見届け（印のある journal の配備だけ）。Router が確定の anchor で読んで確かめた時だけ行を書く。
    const paymentId = argOf(argv, "--payment");
    const txRef = argOf(argv, "--tx");
    if (paymentId === undefined || txRef === undefined) {
      io.err(USAGE);
      return 2;
    }
    return callOperator(io, port, "POST", HANDOVER_RECONCILE_PATH, { paymentId, txRef });
  }
  if (command === "plan") {
    const request = argOf(argv, "--request");
    if (request === undefined) {
      io.err(USAGE);
      return 2;
    }
    return callOperator(io, port, "POST", "/operator/refunds/plan", jsonOf(io.read(request), "the request file"));
  }
  const refundId = argOf(argv, "--refund");
  if (refundId === undefined) {
    io.err(USAGE);
    return 2;
  }
  if (command === "signed") return callOperator(io, port, "POST", "/operator/refunds/signed", { refundId });
  if (command === "sent") {
    const txRef = argOf(argv, "--tx");
    if (txRef === undefined) {
      io.err(USAGE);
      return 2;
    }
    return callOperator(io, port, "POST", "/operator/refunds/sent", { refundId, txRef });
  }
  const evidence = argOf(argv, "--evidence");
  return callOperator(io, port, "POST", "/operator/refunds/cancel", { refundId, ...(evidence === undefined ? {} : { evidence: jsonOf(io.read(evidence), "the evidence file") }) });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2), {
    read: (file) => readFileSync(file, "utf8"),
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    env: process.env,
    nowMs: () => Date.now(),
    fetch,
  }).then(
    (code) => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`${error instanceof Error ? error.message : "failed"}\n`);
      process.exit(1);
    },
  );
}
