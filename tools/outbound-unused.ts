/**
 * 上流が 402 で断った支払いの EIP-3009 の `authorization` が、上流で使われていないことを確かめる（運用者の道具。読むだけ）。
 * `docs/outbound-rejected-unused-check.md` U-4。journal にも chain にも書かない。
 *
 *   npm run outbound:unused -- --journal <path> --payment <paymentId> --rpc <https URL> [--allow-loopback] [--all]
 *
 * `--all`（`docs/refund-design.md` §4.2・§7.2）: 署名の前の記録の行（`destination_authorization`・`handover_authorization`）と `dest_failed` の記録の**全部**を、
 * 1 件 1 行で確かめる。各行は network・asset・from・nonce を持つ（返金の `plan` の `evidence.unused` に貼る）。無指定の時の動きは今までと同じ。
 *
 * 結果（1 行の JSON）: `unused_after_expiry`（時刻が validBefore 以上の確定したブロックで未使用 = 上流は受け取っておらず、今後も受け取れない）、
 * `used_or_canceled`（使われたか取り消された。支払いの有無は Transfer で別に確かめる）、`too_early`、`no_authorization_recorded`、`chain_mismatch`、`rpc_error`、
 * `unsupported_journal_format`（`--all` だけ: 印のある journal。まだ読まない）。
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { isMarkedJournalFirstLine } from "../src/core/mainnet-records.js";

/** `authorizationState(address,bytes32)` の selector。 */
export const AUTHORIZATION_STATE_SELECTOR = "0xe94a0102";
const RPC_MAX_BYTES = 64 * 1024;
const RPC_TIMEOUT_MS = 10_000;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const NONCE = /^0x[0-9a-fA-F]{64}$/;
const SECONDS = /^[1-9][0-9]{0,15}$/;
const NETWORK = /^eip155:([1-9][0-9]{0,15})$/;
const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/;
const HASH = /^0x[0-9a-fA-F]{64}$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;

export type UnusedResult = "unused_after_expiry" | "used_or_canceled" | "too_early" | "no_authorization_recorded" | "chain_mismatch" | "rpc_error" | "unsupported_journal_format";
export interface UnusedReport {
  readonly paymentId: string;
  readonly result: UnusedResult;
  readonly validBefore?: string;
  readonly blockNumber?: number;
  readonly blockHash?: string;
  readonly blockTimestamp?: number;
}
export type Rpc = (method: string, params: readonly unknown[]) => Promise<unknown>;

interface Recorded {
  readonly network: string;
  readonly asset: string;
  readonly from: string;
  readonly nonce: string;
  readonly validBefore: string;
}

/** その `paymentId` の最後の `dest_failed` の行の `authorization`（形どおりの時だけ）。 */
export function recordedAuthorizationOf(journalText: string, paymentId: string): Recorded | undefined {
  let found: unknown;
  for (const line of journalText.split("\n")) {
    if (line.trim() === "") continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof row !== "object" || row === null) continue;
    const { paymentId: id, event, patch } = row as Record<string, unknown>;
    if (id !== paymentId || event !== "dest_failed") continue;
    found = typeof patch === "object" && patch !== null ? (patch as Record<string, unknown>)["authorization"] : undefined;
  }
  if (typeof found !== "object" || found === null) return undefined;
  const { network, asset, from, nonce, validBefore } = found as Record<string, unknown>;
  if (typeof network !== "string" || !NETWORK.test(network)) return undefined;
  if (typeof asset !== "string" || !ADDRESS.test(asset) || typeof from !== "string" || !ADDRESS.test(from)) return undefined;
  if (typeof nonce !== "string" || !NONCE.test(nonce) || typeof validBefore !== "string" || !SECONDS.test(validBefore)) return undefined;
  return { network, asset, from, nonce, validBefore };
}

/** `authorizationState(from, nonce)` の calldata。 */
export function authorizationStateCalldata(from: string, nonce: string): string {
  return `${AUTHORIZATION_STATE_SELECTOR}${"0".repeat(24)}${from.slice(2).toLowerCase()}${nonce.slice(2).toLowerCase()}`;
}

/** 署名の前の記録の行（`docs/refund-design.md` §4）。patch そのものが記録。 */
const AUTHORIZATION_ROWS: ReadonlySet<string> = new Set(["destination_authorization", "handover_authorization"]);

function recordedOf(found: unknown): Recorded | undefined {
  if (typeof found !== "object" || found === null) return undefined;
  const { network, asset, from, nonce, validBefore } = found as Record<string, unknown>;
  if (typeof network !== "string" || !NETWORK.test(network)) return undefined;
  if (typeof asset !== "string" || !ADDRESS.test(asset) || typeof from !== "string" || !ADDRESS.test(from)) return undefined;
  if (typeof nonce !== "string" || !NONCE.test(nonce) || typeof validBefore !== "string" || !SECONDS.test(validBefore)) return undefined;
  return { network, asset, from, nonce, validBefore };
}

/**
 * その `paymentId` の署名の記録の全部（`--all`。返金の判定は nonce ごとに確認を求める）: `destination_authorization`・`handover_authorization` の行と、
 * `dest_failed` の行の `authorization`。同じ組（network・asset・from・nonce）は 1 つにまとめる。形の違う記録が 1 つでもあれば `undefined`（全部を確かめたとは言えない）。
 */
export function recordedAuthorizationsOf(journalText: string, paymentId: string): readonly Recorded[] | undefined {
  const out = new Map<string, Recorded>();
  for (const line of journalText.split("\n")) {
    if (line.trim() === "") continue;
    // 読めない行・行の形でない値は、その支払いの署名の記録かもしれない: 飛ばさずに、全体を「確かめられない」にする（書きかけの最後の 1 行も同じ）。
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      return undefined;
    }
    if (typeof row !== "object" || row === null || Array.isArray(row)) return undefined;
    const { paymentId: id, event, patch } = row as Record<string, unknown>;
    // 行の形は全部を確かめる（`patch` が object でない行も、読めない行として扱う）。どの支払いの行でも同じ。
    if (typeof id !== "string" || id === "" || typeof event !== "string" || event === "" || typeof patch !== "object" || patch === null || Array.isArray(patch)) return undefined;
    if (id !== paymentId) continue;
    let found: unknown;
    if (AUTHORIZATION_ROWS.has(event)) found = patch;
    else if (event === "dest_failed" && "authorization" in patch) found = (patch as Record<string, unknown>)["authorization"];
    else continue;
    const recorded = recordedOf(found);
    if (recorded === undefined) return undefined;
    const key = [recorded.network, recorded.asset.toLowerCase(), recorded.from.toLowerCase(), recorded.nonce.toLowerCase()].join("|");
    const known = out.get(key);
    // 同じ署名の範囲で期限が違う記録があれば、遅い方を残す（短い方の期限で「もう使えない」と言わない）。
    if (known === undefined || BigInt(recorded.validBefore) > BigInt(known.validBefore)) out.set(key, recorded);
  }
  return [...out.values()];
}

export interface UnusedScopeReport extends UnusedReport {
  readonly network?: string;
  readonly asset?: string;
  readonly from?: string;
  readonly nonce?: string;
  /** 返金の `plan` の `evidence.unused` に貼る 1 件（未使用と確かめられた時だけ）。 */
  readonly evidence?: { readonly network: string; readonly asset: string; readonly from: string; readonly nonce: string; readonly result: "unused_after_expiry"; readonly block: { readonly number: string; readonly hash: string; readonly time: string } };
}

/** 記録の全部を 1 つずつ確かめる。出力の 1 件は、返金の `plan` の `evidence.unused` に貼る値（network・asset・from・nonce・結果・ブロック）を持つ。 */
export async function checkAllUnused(journalText: string, paymentId: string, rpc: Rpc): Promise<readonly UnusedScopeReport[]> {
  // 印のある journal（1 行目が見出し）は、まだ読めない形: 「記録が無い」と区別して、確かめられないことを返す（未使用の証拠は出さない）。
  if (isMarkedJournalFirstLine(journalText.split("\n", 1)[0] ?? "")) return [{ paymentId, result: "unsupported_journal_format" }];
  const all = recordedAuthorizationsOf(journalText, paymentId);
  if (all === undefined || all.length === 0) return [{ paymentId, result: "no_authorization_recorded" }];
  const out: UnusedScopeReport[] = [];
  for (const recorded of all) {
    const report = await checkRecorded(paymentId, recorded, rpc);
    const scope = { network: recorded.network, asset: recorded.asset, from: recorded.from, nonce: recorded.nonce };
    // 未使用と確かめられた時だけ、`evidence.unused` の 1 件をそのまま貼れる形で添える（ブロックの番号と時刻は 10 進の文字列）。
    const evidence =
      report.result === "unused_after_expiry" && report.blockNumber !== undefined && report.blockHash !== undefined && report.blockTimestamp !== undefined
        ? { evidence: { ...scope, result: "unused_after_expiry" as const, block: { number: String(report.blockNumber), hash: report.blockHash, time: String(report.blockTimestamp) } } }
        : {};
    out.push({ ...report, ...scope, ...evidence });
  }
  return out;
}

export async function checkUnused(journalText: string, paymentId: string, rpc: Rpc): Promise<UnusedReport> {
  const recorded = recordedAuthorizationOf(journalText, paymentId);
  if (recorded === undefined) return { paymentId, result: "no_authorization_recorded" };
  return checkRecorded(paymentId, recorded, rpc);
}

async function checkRecorded(paymentId: string, recorded: Recorded, rpc: Rpc): Promise<UnusedReport> {
  const base = { paymentId, validBefore: recorded.validBefore };
  try {
    const chainId = await rpc("eth_chainId", []);
    const expected = BigInt(NETWORK.exec(recorded.network)![1]!);
    if (typeof chainId !== "string" || !QUANTITY.test(chainId)) return { ...base, result: "rpc_error" };
    if (BigInt(chainId) !== expected) return { ...base, result: "chain_mismatch" };
    const block = await rpc("eth_getBlockByNumber", ["finalized", false]);
    if (typeof block !== "object" || block === null) return { ...base, result: "rpc_error" };
    const { number, hash, timestamp } = block as Record<string, unknown>;
    if (typeof number !== "string" || !QUANTITY.test(number) || typeof hash !== "string" || !HASH.test(hash) || typeof timestamp !== "string" || !QUANTITY.test(timestamp)) return { ...base, result: "rpc_error" };
    const at = { blockNumber: Number(BigInt(number)), blockHash: hash, blockTimestamp: Number(BigInt(timestamp)) };
    // EIP-3009: 使えるのは block.timestamp < validBefore の間だけ。確定したブロックの時刻が validBefore 以上なら、もう使えない。
    if (BigInt(timestamp) < BigInt(recorded.validBefore)) return { ...base, ...at, result: "too_early" };
    const word = await rpc("eth_call", [{ to: recorded.asset, data: authorizationStateCalldata(recorded.from, recorded.nonce) }, { blockHash: hash, requireCanonical: true }]);
    if (typeof word !== "string" || !WORD.test(word)) return { ...base, ...at, result: "rpc_error" };
    const state = BigInt(word);
    if (state === 0n) return { ...base, ...at, result: "unused_after_expiry" };
    if (state === 1n) return { ...base, ...at, result: "used_or_canceled" };
    return { ...base, ...at, result: "rpc_error" };
  } catch {
    return { ...base, result: "rpc_error" };
  }
}

/** JSON-RPC の呼び出し（https だけ。redirect は拒否、64 KiB、10 秒。URL・本文は例外に出さない）。 */
export function httpRpc(url: string, allowLoopback: boolean): Rpc {
  const parsed = new URL(url);
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
  if (!(parsed.protocol === "https:" || (allowLoopback && loopback && parsed.protocol === "http:"))) throw new Error("rpc must be an https URL");
  let id = 0;
  return async (method, params) => {
    const response = await fetch(parsed, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: (id += 1), method, params }),
      redirect: "error",
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    if (response.status !== 200 || response.body === null) throw new Error("rpc failed");
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > RPC_MAX_BYTES) {
        await reader.cancel();
        throw new Error("rpc failed");
      }
      chunks.push(value);
    }
    const envelope: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof envelope !== "object" || envelope === null || "error" in envelope || !("result" in envelope)) throw new Error("rpc failed");
    return (envelope as { result: unknown }).result;
  };
}

function argOf(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
}

export async function main(argv: readonly string[]): Promise<number> {
  const journal = argOf(argv, "--journal");
  const paymentId = argOf(argv, "--payment");
  const rpcUrl = argOf(argv, "--rpc");
  if (journal === undefined || paymentId === undefined || rpcUrl === undefined) {
    process.stderr.write("usage: npm run outbound:unused -- --journal <path> --payment <paymentId> --rpc <https URL> [--allow-loopback]\n");
    return 2;
  }
  let rpc: Rpc;
  try {
    rpc = httpRpc(rpcUrl, argv.includes("--allow-loopback"));
  } catch {
    process.stderr.write("rpc must be an https URL\n");
    return 2;
  }
  const settled = (result: UnusedResult): boolean => result === "unused_after_expiry" || result === "used_or_canceled";
  if (argv.includes("--all")) {
    // 署名の記録の全部（1 件 1 行）。全部が確かめられた時だけ 0。
    const reports = await checkAllUnused(readFileSync(journal, "utf8"), paymentId, rpc);
    for (const entry of reports) process.stdout.write(`${JSON.stringify(entry)}\n`);
    return reports.every((entry) => settled(entry.result)) ? 0 : 1;
  }
  const report = await checkUnused(readFileSync(journal, "utf8"), paymentId, rpc);
  process.stdout.write(`${JSON.stringify(report)}\n`);
  return settled(report.result) ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
