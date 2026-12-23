/**
 * facilitator の起動の断りの理由の分類（`tools/evm-facilitator-startup-reasons.ts`。タスク P-T11）。
 * - 理由の一覧は、2 つの facilitator のモジュールの `StartupError` を作る所を、ソースから**独立に**数え上げたものとちょうど同じ
 * - 恒久（立て直しても変わらない: 設定の拒否・残る journal の状態・読み直しでは変わらない journal の食い違い・lock）と一時（chain・RPC の観測で変わり得る）
 * - 恒久の理由ごとの運用者の作業の文（記録した結果の変化は「止めて調べる」で、解決の道具ではない）
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import { FACILITATOR_MAINNET_REFUSAL } from "../../src/shared/self-facilitator.js";
import { LOCKED_MESSAGE, OLD_FORMAT_MESSAGE, RAISE_CAP_USAGE } from "../../tools/evm-facilitator.js";
import { MAINNET_RAISE_CAP_USAGE, MAINNET_RESOLVE_USAGE } from "../../tools/evm-facilitator-mainnet.js";
import { FACILITATOR_PERMANENT_ADVICE, FACILITATOR_STARTUP_REASONS, facilitatorStartupReasonOf } from "../../tools/evm-facilitator-startup-reasons.js";

const SOURCES = ["tools/evm-facilitator.ts", "tools/evm-facilitator-mainnet.ts"];
const CONSTANTS: Record<string, string> = { FACILITATOR_MAINNET_REFUSAL, LOCKED_MESSAGE, OLD_FORMAT_MESSAGE, RAISE_CAP_USAGE, MAINNET_RAISE_CAP_USAGE, MAINNET_RESOLVE_USAGE };

/** `StartupError(`・`orStartupError(` の最初の引数の文（括弧の釣り合いで切る）。 */
function firstArguments(source: string): string[] {
  const out: string[] = [];
  const pattern = /(?:new StartupError|orStartupError)\(/g;
  for (let match = pattern.exec(source); match !== null; match = pattern.exec(source)) {
    let depth = 1;
    let i = match.index + match[0].length;
    const start = i;
    let quote: string | undefined;
    for (; i < source.length && depth > 0; i += 1) {
      const c = source[i]!;
      if (quote !== undefined) {
        if (c === "\\") i += 1;
        else if (c === quote) quote = undefined;
        continue;
      }
      if (c === "\"" || c === "`" || c === "'") quote = c;
      else if (c === "(") depth += 1;
      else if (c === ")") depth -= 1;
      else if (c === "," && depth === 1) break;
    }
    // 閉じ括弧で終わった時は、その括弧を含めない（`,` で止まった時は i が `,` を指す）。
    out.push(source.slice(start, depth === 0 ? i - 1 : i).trim());
  }
  return out;
}

/** 引数の文から、作り得る文の頭（文字列の literal と template の頭。名前は定数の値）を全て。 */
function messagesOf(argument: string, source: string): string[] {
  // template: 頭（最初の `${` か終わりまで）だけ。
  if (argument.startsWith("`")) return [/^`([^`$]*)/.exec(argument)![1]!];
  // 文字列の literal。
  if (argument.startsWith("\"")) return [/^"((?:[^"\\]|\\.)*)"/.exec(argument)![1]!];
  // 3 項の式: 2 つの枝の文字列の literal（条件の中の literal は数えない）。
  const branches = [...argument.matchAll(/[?:]\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => m[1]!);
  if (branches.length > 0) return branches;
  if (Object.hasOwn(CONSTANTS, argument)) return [CONSTANTS[argument]!];
  // 局所の定数（`const noInit = \`raise_cap_refused: …\``）。
  const local = new RegExp(`const ${argument} = [\`"]([^\`"$]*)`).exec(source);
  if (local !== null) return [local[1]!];
  // `orStartupError` の中の `new StartupError(code)`（code は呼ぶ側の literal。そちらで数える）。
  if (argument === "code") return [];
  throw new Error(`unrecognized StartupError argument: ${argument}`);
}

function enumeratedReasons(): Set<string> {
  const reasons = new Set<string>();
  for (const file of SOURCES) {
    const source = readFileSync(file, "utf8");
    for (const argument of firstArguments(source)) {
      for (const message of messagesOf(argument, source)) {
        const reason = facilitatorStartupReasonOf(message);
        if (reason === undefined) throw new Error(`no reason for message: ${message}`);
        reasons.add(reason);
      }
    }
  }
  return reasons;
}

describe("理由の一覧はソースの数え上げとちょうど同じ", () => {
  test("2 つのモジュールの `StartupError` の全ての理由 = 分類の鍵（欠けも余りも無い）", () => {
    const enumerated = enumeratedReasons();
    expect(enumerated.size).toBeGreaterThan(50);
    expect([...enumerated].sort()).toEqual(Object.keys(FACILITATOR_STARTUP_REASONS).sort());
  });

  test("恒久の理由には運用者の作業の文があり、一時の理由には無い", () => {
    const permanent = Object.entries(FACILITATOR_STARTUP_REASONS).filter(([, kind]) => kind === "permanent").map(([reason]) => reason);
    expect(Object.keys(FACILITATOR_PERMANENT_ADVICE).sort()).toEqual(permanent.sort());
    for (const advice of Object.values(FACILITATOR_PERMANENT_ADVICE)) expect(advice).toMatch(/^[ -~]+$/);
  });
});

describe("恒久と一時", () => {
  test.each([
    // 決まった設定の拒否
    "facilitator_mainnet_refused", "mainnet_bundle_mismatch", "mainnet_env_invalid", "mainnet_env_unknown", "mainnet_test_override", "mainnet_bind_not_loopback", "mainnet_mixed_with_testnet",
    "mainnet_signer_mismatch", "mainnet_signer_not_separate", "mainnet_tokens_not_distinct", "mainnet_records_incomplete", "deployment_id_invalid", "signer_not_fresh",
    "gas_signer_mismatch", "initial_funding_mismatch", "initial_funding_undeclared", "gas_cap_env_mismatch", "testnet_config_invalid", "usage",
    // 残る journal の状態（退役・印と控え）
    "gas_balance_unexplained", "journal_mark_mismatch", "journal_copy_mismatch", "journal_copy_missing", "journal_old_format",
    // 読み直しでは変わらない journal の中身の食い違い
    "gas_funded_over_frame", "gas_correction_inconsistent", "journal_malformed", "journal_transition_invalid", "journal_gas_cap_invalid", "journal_network_mismatch", "journal_cost_unverifiable",
    // 確かめた食い違い（意味は変えない）
    "recovery_inconsistent", "receipt_changed", "signer_nonce_unexplained",
    // lock（見守りは自分の子の終了を待つので、持っているのはほかのもの）
    "facilitator_locked",
    // 停止中の道具の断り（起動では出ない。出れば同じ入力で同じ断り）
    "raise_cap_refused", "resolve_refused",
  ])("%s は恒久", (reason) => {
    expect(FACILITATOR_STARTUP_REASONS[reason as keyof typeof FACILITATOR_STARTUP_REASONS]).toBe("permanent");
  });

  test.each([
    "preflight_rpc_unavailable", "rpc_transport_unavailable", "rpc_check_failed", "chain_io_unavailable", "recovery_unavailable", "gas_balance_unavailable",
    "preflight_head_stale", "preflight_head_reorged", "receipt_missing", "receipt_incomplete", "signer_nonce_unreceipted", "signer_nonce_lagging", "l1_fee_form_unavailable",
    "journal_unavailable", "journal_copy_unavailable", "lock_unavailable", "log_unavailable", "listen_failed", "listen_refused", "shutdown_incomplete",
  ])("%s は一時（次の観測で変わり得る）", (reason) => {
    expect(FACILITATOR_STARTUP_REASONS[reason as keyof typeof FACILITATOR_STARTUP_REASONS]).toBe("transient");
  });

  test("記録した結果の変化は「止めて調べる」（解決の道具は未解決の鍵だけを受けるので勧めない）。lock はほかの持ち主を止める", () => {
    expect(FACILITATOR_PERMANENT_ADVICE.receipt_changed).toMatch(/investigate/);
    expect(FACILITATOR_PERMANENT_ADVICE.receipt_changed).not.toMatch(/resolve/);
    expect(FACILITATOR_PERMANENT_ADVICE.recovery_inconsistent).not.toMatch(/resolve/);
    expect(FACILITATOR_PERMANENT_ADVICE.facilitator_locked).toMatch(/another process/);
    expect(FACILITATOR_PERMANENT_ADVICE.gas_balance_unexplained).toMatch(/retired/);
  });
});

describe("出力の文から理由を読む", () => {
  test.each([
    ["facilitator_locked: another facilitator or raise-cap holds the journal lock", "facilitator_locked"],
    ["mainnet_env_invalid:EVM_FACILITATOR_MAINNET_KEY", "mainnet_env_invalid"],
    ["gas_cap_env_mismatch:eip155:84532", "gas_cap_env_mismatch"],
    ["rpc_check_failed:eip155:84532", "rpc_check_failed"],
    ["EVM_FACILITATOR_RPC_84532 must be an https URL", "testnet_config_invalid"],
    ["usage: resolve --key <key> --gas-used-wei <wei> --reason <text>", "usage"],
    ["receipt_changed", "receipt_changed"],
  ])("%s → %s", (message, reason) => {
    expect(facilitatorStartupReasonOf(message)).toBe(reason);
  });

  test.each(["internal_error", "something else", "", "Receipt_changed"])("知らない文 %s → undefined", (message) => {
    expect(facilitatorStartupReasonOf(message)).toBeUndefined();
  });
});
