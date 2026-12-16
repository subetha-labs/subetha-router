/**
 * 自前の facilitator の応答の決まり（版 1）: 表の分類に漏れが無いことと、設計 §5.4 の 2 つの表の読み方。
 * `docs/mainnet-public-i1-design.md` §5.4、`docs/mainnet-public-i1-records.md` §5。
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  SELF_FACILITATOR_PROFILE_REASONS,
  SELF_FACILITATOR_PROFILE_VERSION,
  SETTLE_REFUSED_400_REASONS,
  SETTLE_REFUSED_503_REASONS,
  VERIFY_INVALID_REASONS,
  profileReasonOf,
  readSettleReply,
  readVerifyReply,
} from "../../src/shared/facilitator-profile.js";
import { REASON_MANIFEST } from "../../src/shared/payment-reasons.js";

const NETWORK = "eip155:8453";
const PAYER = "0xabcdef1111111111111111111111111111abcdef";
const OTHER = "0x2222222222222222222222222222222222222222";
const HASH = `0x${"ab".repeat(32)}`;
const expected = { network: NETWORK, payer: PAYER };

const facilitatorSource = readFileSync(path.resolve(import.meta.dirname, "../../tools/evm-facilitator.ts"), "utf8");

describe("応答の決まりの表: 分類の漏れを数える", () => {
  const selfReasons: readonly string[] = REASON_MANIFEST.filter((entry) => entry.section === "self_facilitator").map((entry) => entry.raw);
  const sdkReasons = new Set<string>(REASON_MANIFEST.filter((entry) => entry.section === "x402_evm").map((entry) => entry.raw));
  const profileRaw = SELF_FACILITATOR_PROFILE_REASONS.map((entry) => entry.raw);

  it("版は 1", () => {
    expect(SELF_FACILITATOR_PROFILE_VERSION).toBe(1);
  });

  it("自前の facilitator の全ての理由（理由の表の節）が、表に 1 行ずつある（漏れ 0）", () => {
    expect(selfReasons.length).toBeGreaterThan(40);
    const missing = selfReasons.filter((raw) => profileReasonOf(raw) === undefined);
    expect(missing).toEqual([]);
  });

  it("表に重複が無く、表の理由は「自前の節」か「SDK の節」のどちらかに必ずある（知らない値を足していない）", () => {
    expect(new Set(profileRaw).size).toBe(profileRaw.length);
    const self = new Set<string>(selfReasons);
    const stray = profileRaw.filter((raw) => !self.has(raw) && !sdkReasons.has(raw));
    expect(stray).toEqual([]);
  });

  it("自前の節の理由は、facilitator のコードに文字列として現れる", () => {
    const self = new Set<string>(selfReasons);
    const absent = profileRaw.filter((raw) => self.has(raw) && !facilitatorSource.includes(`"${raw}"`));
    expect(absent).toEqual([]);
  });

  it("SDK の EIP-3009 の検証が返しうる理由（dist から抜き出す）と、表の SDK の理由が、ちょうど同じ集合", () => {
    const esm = path.resolve(import.meta.dirname, "../../node_modules/@x402/evm/dist/esm");
    const chunks = readdirSync(esm).filter((name) => name.endsWith(".mjs")).map((name) => readFileSync(path.join(esm, name), "utf8"));
    const verifier = readFileSync(path.join(esm, "exact/facilitator/index.mjs"), "utf8");
    const between = (source: string, from: string, to: string): string => {
      const start = source.indexOf(from);
      const end = source.indexOf(to, start + from.length);
      expect(start, from).toBeGreaterThanOrEqual(0);
      expect(end, to).toBeGreaterThan(start);
      return source.slice(start, end);
    };
    // 検証の本体、模擬が失敗した時の診断、資産が contract かの検査。
    const body = between(verifier, "async function verifyEIP3009(", "async function awaitEIP3009Settlement(");
    const diagnosisChunk = chunks.find((source) => source.includes("async function diagnoseEip3009SimulationFailure(")) as string;
    expect(diagnosisChunk).toBeDefined();
    const diagnosis = between(diagnosisChunk, "async function diagnoseEip3009SimulationFailure(", "\nfunction verifyEip3009TransferEvent(");
    const names = new Set([...`${body}\n${diagnosis}`.matchAll(/invalidReason: (Err[A-Za-z0-9]+)/g)].map((match) => match[1] as string));
    // 資産が contract かの検査: 検証の本体が結果をそのまま理由として返す。検査の実装が返す名前を抜き出す。
    expect(body).toContain("const assetReason = await assetCheck.await();");
    expect(body).toContain("invalidReason: assetReason");
    const assetChunk = chunks.find((source) => source.includes("function startAssetContractCheck(")) as string;
    expect(assetChunk).toBeDefined();
    const assetReturns = [...assetChunk.matchAll(/return (Err[A-Za-z0-9]+);/g)].map((match) => match[1] as string);
    expect(new Set(assetReturns)).toEqual(new Set(["ErrAssetNotDeployedContract"]));
    for (const name of assetReturns) names.add(name);
    // 名前 → 値。`exact` の検証が import する値だけ（batch-settlement の同じ名前の定数は別の chunk にある）。
    const reachable = new Set<string>();
    for (const name of names) {
      const values = new Set(chunks.flatMap((source) => [...source.matchAll(new RegExp(`var ${name} = "([^"]+)";`, "g"))].map((match) => match[1] as string)).filter((value) => !value.startsWith("invalid_batch_settlement_")));
      expect([...values], name).toHaveLength(1);
      reachable.add([...values][0] as string);
    }
    const table = SELF_FACILITATOR_PROFILE_REASONS.filter((entry) => entry.origins.includes("sdk_invalid") || entry.origins.includes("sdk_inconclusive")).map((entry) => entry.raw);
    expect([...table].sort()).toEqual([...reachable].sort());
    expect(table).toHaveLength(16);
    // SDK の理由は、理由の表（manifest）にもある。
    for (const raw of table) expect(sdkReasons.has(raw), raw).toBe(true);
  });

  it("どの理由にも出どころが 1 つ以上あり、3 つの一覧は出どころから決まる", () => {
    for (const entry of SELF_FACILITATOR_PROFILE_REASONS) {
      expect(entry.origins.length, entry.raw).toBeGreaterThan(0);
      const has = (origin: string): boolean => (entry.origins as readonly string[]).includes(origin);
      expect(entry.verifyInvalid, entry.raw).toBe(has("identify") || has("binding") || has("sdk_invalid"));
      expect(entry.settleRefused400, entry.raw).toBe(has("binding") || has("unused_reconfirmed"));
      expect(entry.settleRefused503, entry.raw).toBe(has("before_send"));
    }
  });

  it("「送る前に断った」の一覧は、設計 §5.4 の 4 つちょうど", () => {
    expect([...SETTLE_REFUSED_503_REASONS].sort()).toEqual(["network_held", "network_unavailable", "queue_full", "queue_timeout"]);
  });

  it("結果を言えない理由は、どの一覧にも入っていない", () => {
    for (const raw of [
      "send_outcome_unknown",
      "receipt_timeout",
      "transaction_reverted",
      "transfer_mismatch",
      "rpc_unavailable",
      "authorization_used_unmatched",
      "journal_timeout",
      "journal_unavailable",
      "fingerprint_conflict",
      "submission_unresolved",
      "submission_reverted",
      "resolved_by_operator",
      "internal_error",
      "facilitator_not_ready",
      "draining",
      "starting",
    ]) {
      expect(VERIFY_INVALID_REASONS.has(raw), raw).toBe(false);
      expect(SETTLE_REFUSED_400_REASONS.has(raw), raw).toBe(false);
      expect(SETTLE_REFUSED_503_REASONS.has(raw), raw).toBe(false);
    }
  });

  it("facilitator が `refuseIfStillUnused` に渡す理由は、全て 400 の一覧にある", () => {
    const direct = [...facilitatorSource.matchAll(/refuseIfStillUnused\("([a-z_]+)"/g)].map((match) => match[1] as string);
    expect(direct.length).toBeGreaterThan(5);
    // `verified === undefined ? "verify_unavailable" : "invalid_payment"` と、時刻の検査（`timeProblem`）の理由。
    const indirect = ["verify_unavailable", "invalid_payment", "request_cancelled", "insufficient_time_before_broadcast", "valid_before_too_soon"];
    for (const raw of [...direct, ...indirect]) expect(SETTLE_REFUSED_400_REASONS.has(raw), raw).toBe(true);
  });
});

describe("verify の応答（設計 §5.4 の表、上から順）", () => {
  it("2: 200、`isValid: true`、払った者が束縛と同じ → 続ける", () => {
    expect(readVerifyReply({ status: 200, body: { isValid: true, payer: PAYER } }, expected)).toEqual({ kind: "valid" });
    const upper = `0x${PAYER.slice(2).toUpperCase()}`;
    expect(upper).not.toBe(PAYER);
    expect(readVerifyReply({ status: 200, body: { isValid: true, payer: upper } }, expected)).toEqual({ kind: "valid" });
  });

  it("3: 200 の `isValid: false` か 400 で、理由が一覧にある → 拒否", () => {
    expect(readVerifyReply({ status: 200, body: { isValid: false, invalidReason: "invalid_exact_evm_recipient_mismatch", payer: PAYER } }, expected)).toEqual({ kind: "invalid", reason: "invalid_exact_evm_recipient_mismatch" });
    expect(readVerifyReply({ status: 400, body: { isValid: false, invalidReason: "recipient_not_allowed" } }, expected)).toEqual({ kind: "invalid", reason: "recipient_not_allowed" });
    expect(readVerifyReply({ status: 400, body: { isValid: false, invalidReason: "malformed_request" } }, expected)).toEqual({ kind: "invalid", reason: "malformed_request" });
  });

  it("not ready is not invalid: 503 の `facilitator_not_ready` も、今の 200 の形も、拒否ではなく「決済を始めない」", () => {
    expect(readVerifyReply({ status: 503, body: { isValid: false, invalidReason: "facilitator_not_ready" } }, expected)).toEqual({ kind: "unavailable", diagnostic: "status_unlisted" });
    expect(readVerifyReply({ status: 200, body: { isValid: false, invalidReason: "facilitator_not_ready", payer: PAYER } }, expected)).toEqual({ kind: "unavailable", diagnostic: "reason_unlisted" });
  });

  it("4: 502 `verify_unavailable`、一覧に無い理由、言い切れない SDK の理由、応答なし → 決済を始めない", () => {
    expect(readVerifyReply({ status: 502, body: { isValid: false, invalidReason: "verify_unavailable" } }, expected).kind).toBe("unavailable");
    expect(readVerifyReply({ status: 200, body: { isValid: false, invalidReason: "something_new", payer: PAYER } }, expected)).toEqual({ kind: "unavailable", diagnostic: "reason_unlisted" });
    expect(readVerifyReply({ status: 200, body: { isValid: false, invalidReason: "invalid_exact_evm_transaction_simulation_failed", payer: PAYER } }, expected).kind).toBe("unavailable");
    expect(readVerifyReply(undefined, expected)).toEqual({ kind: "unavailable", diagnostic: "no_response" });
    // 一覧にある理由でも、状態が 200・400 でなければ拒否にしない。
    expect(readVerifyReply({ status: 500, body: { isValid: false, invalidReason: "invalid_exact_evm_recipient_mismatch" } }, expected)).toEqual({ kind: "unavailable", diagnostic: "status_unlisted" });
    // SDK は、払った者のコードの読み取りの失敗も「署名が無効」の理由で返す。通信の不調を拒否にしない。
    expect(readVerifyReply({ status: 200, body: { isValid: false, invalidReason: "invalid_exact_evm_signature", payer: PAYER } }, expected)).toEqual({ kind: "unavailable", diagnostic: "reason_unlisted" });
  });

  it("1: 形が崩れている・欄が食い違う → 決済を始めない", () => {
    const cases: readonly [unknown, number, string][] = [
      [undefined, 200, "body_not_object"],
      ["ok", 200, "body_not_object"],
      [[], 200, "body_not_object"],
      [{}, 200, "missing_field"],
      [{ isValid: "true", payer: PAYER }, 200, "field_type"],
      [{ isValid: true, invalidReason: "invalid_exact_evm_recipient_mismatch", payer: PAYER }, 200, "field_conflict"],
      [{ isValid: true, payer: OTHER }, 200, "payer_mismatch"],
      [{ isValid: true }, 200, "missing_field"],
      [{ isValid: true, payer: PAYER }, 400, "status_body_conflict"],
      [{ isValid: false, payer: PAYER }, 200, "reason_missing"],
      [{ isValid: false, invalidReason: "", payer: PAYER }, 200, "field_type"],
      [{ isValid: false, invalidReason: 7 }, 400, "field_type"],
      [{ isValid: false, invalidReason: "recipient_not_allowed", payer: OTHER }, 400, "payer_mismatch"],
      [{ isValid: true, payer: PAYER, invalidMessage: "x" }, 200, "unexpected_field"],
      [{ error: "starting" }, 503, "unexpected_field"],
    ];
    for (const [body, status, diagnostic] of cases) {
      expect(readVerifyReply({ status, body }, expected), JSON.stringify(body)).toEqual({ kind: "unavailable", diagnostic });
    }
  });

  it("大文字小文字の違う理由・前後の空白は一覧に当たらない（完全一致だけ）", () => {
    expect(readVerifyReply({ status: 400, body: { isValid: false, invalidReason: "Recipient_Not_Allowed" } }, expected).kind).toBe("unavailable");
    expect(readVerifyReply({ status: 400, body: { isValid: false, invalidReason: " recipient_not_allowed" } }, expected).kind).toBe("unavailable");
  });
});

describe("settle の応答（設計 §5.4 の表、上から順）", () => {
  const success = { success: true, transaction: HASH, network: NETWORK, payer: PAYER };

  it("2: 200、`success: true`、network が一致、32 バイトの hash → 受け付けた", () => {
    expect(readSettleReply({ status: 200, body: success }, expected)).toEqual({ kind: "acknowledged", transaction: HASH });
  });

  it("3: 400 で一覧の理由 → 拒否（未使用と読み直した・条件の検査）。503 で一覧の理由 → 拒否（送る前）", () => {
    for (const raw of SETTLE_REFUSED_400_REASONS) {
      expect(readSettleReply({ status: 400, body: { success: false, errorReason: raw, network: NETWORK } }, expected), raw).toEqual({ kind: "refused", basis: "unused_or_condition", reason: raw });
    }
    for (const raw of SETTLE_REFUSED_503_REASONS) {
      expect(readSettleReply({ status: 503, body: { success: false, errorReason: raw, network: NETWORK } }, expected), raw).toEqual({ kind: "refused", basis: "before_send", reason: raw });
    }
  });

  it("3 の一覧は状態と組: 400 の一覧の理由が 503 で来ても、503 の一覧の理由が 400 で来ても、不明", () => {
    expect(readSettleReply({ status: 503, body: { success: false, errorReason: "fee_too_high", network: NETWORK } }, expected)).toEqual({ kind: "unknown", diagnostic: "reason_unlisted" });
    expect(readSettleReply({ status: 400, body: { success: false, errorReason: "queue_full", network: NETWORK } }, expected)).toEqual({ kind: "unknown", diagnostic: "reason_unlisted" });
  });

  it("unknown stays unknown: 4 の全て（500・502・504、一覧に無い 503、結果を言えない理由、応答なし）は不明", () => {
    const cases: readonly [number, string][] = [
      [500, "send_outcome_unknown"],
      [504, "receipt_timeout"],
      [502, "transaction_reverted"],
      [502, "transfer_mismatch"],
      [502, "rpc_unavailable"],
      [500, "authorization_used_unmatched"],
      [504, "journal_timeout"],
      [500, "journal_unavailable"],
      [500, "fingerprint_conflict"],
      [500, "submission_unresolved"],
      [500, "submission_reverted"],
      [500, "resolved_by_operator"],
      [500, "internal_error"],
      [503, "something_new"],
      [500, "fee_too_high"],
      [200, "fee_too_high"],
    ];
    for (const [status, raw] of cases) {
      expect(readSettleReply({ status, body: { success: false, errorReason: raw, network: NETWORK } }, expected).kind, `${status} ${raw}`).toBe("unknown");
    }
    expect(readSettleReply(undefined, expected)).toEqual({ kind: "unknown", diagnostic: "no_response" });
  });

  it("1: 形が崩れている・欄が食い違う・network が無い／違う → 不明", () => {
    const cases: readonly [unknown, number, string][] = [
      [undefined, 200, "body_not_object"],
      ["", 200, "body_not_object"],
      [{}, 200, "missing_field"],
      [{ ...success, success: "true" }, 200, "field_type"],
      [{ ...success, errorReason: "fee_too_high" }, 200, "field_conflict"],
      [{ ...success, payer: OTHER }, 200, "payer_mismatch"],
      [{ success: true, transaction: HASH, payer: PAYER }, 200, "missing_field"],
      [{ ...success, network: "eip155:84532" }, 200, "network_mismatch"],
      [{ ...success, x402Version: 1 }, 200, "version_mismatch"],
      [{ ...success, extra: 1 }, 200, "unexpected_field"],
      [success, 201, "status_body_conflict"],
      [{ success: true, network: NETWORK, payer: PAYER }, 200, "missing_field"],
      [{ success: true, transaction: HASH, network: NETWORK }, 200, "missing_field"],
      // 記録からの答え直しが hash を持たない時の空の文字列。
      [{ ...success, transaction: "" }, 200, "transaction_malformed"],
      [{ ...success, transaction: HASH.toUpperCase().replace("0X", "0x") }, 200, "transaction_malformed"],
      [{ ...success, transaction: `${HASH}00` }, 200, "transaction_malformed"],
      [{ ...success, transaction: 5 }, 200, "field_type"],
      // 形の検査の 400 は `network` を持たない（authorization の状態も読んでいない）。
      [{ success: false, errorReason: "malformed_request" }, 400, "missing_field"],
      [{ success: false, errorReason: "fee_too_high", network: "eip155:84532" }, 400, "network_mismatch"],
      [{ success: false, network: NETWORK }, 400, "reason_missing"],
      [{ success: false, errorReason: "", network: NETWORK }, 400, "field_type"],
      [{ success: false, errorReason: "fee_too_high", network: NETWORK, transaction: HASH }, 400, "field_conflict"],
      [{ error: "draining" }, 503, "unexpected_field"],
    ];
    for (const [body, status, diagnostic] of cases) {
      expect(readSettleReply({ status, body }, expected), JSON.stringify(body)).toEqual({ kind: "unknown", diagnostic });
    }
  });

  it("結果に応答の生の中身を残さない（不明の時は符号だけ）", () => {
    const reading = readSettleReply({ status: 500, body: { success: false, errorReason: "secret-looking-raw-value", network: NETWORK } }, expected);
    expect(JSON.stringify(reading)).not.toContain("secret-looking-raw-value");
  });
});
