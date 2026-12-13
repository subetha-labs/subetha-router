/**
 * 返金の条件の判定（`docs/refund-design.md` §6.2 の 9 条件と §6.2b、タスク T-6a）。純粋な関数を、条件を 1 つずつ外して確かめる。
 */
import { describe, expect, test } from "vitest";

import { decideRefund, REFUND_EVIDENCE_MAX_BYTES, refundEvidenceOf, type RefundContext, type RefundPlanRequest, type RefundSibling } from "../../src/core/refund-eligibility.js";
import { EMPTY_FACTS, type AuthorizationFact, type PurchaseFacts } from "../../src/core/refund.js";
import { SUBETHA_ZERC20_ASSETS } from "../../src/shared/networks.js";

const NET = "eip155:84532";
const SOL = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const PAY_TO = `0x${"11".repeat(20)}`;
const PAYER = `0x${"Cd".repeat(20)}`;
const OTHER = `0x${"ee".repeat(20)}`;
const TX = `0x${"ab".repeat(32)}`;
const KEY = `${NET}|${TX}`;
const NONCE_A = `0x${"01".repeat(32)}`;
const NONCE_B = `0x${"02".repeat(32)}`;
const BLOCK = { number: "123", hash: `0x${"be".repeat(32)}` };
/** 確認が指す署名の範囲（`authz` の作る署名と同じ）。 */
const SCOPE = { network: NET, asset: ASSET, from: OTHER };

const facts = (patch: Partial<PurchaseFacts> = {}): PurchaseFacts => ({ ...EMPTY_FACTS, rv: true, inboundKey: KEY, ...patch });
const authz = (nonce: string, source: AuthorizationFact["source"] = "destination_authorization", validBefore = "1800000300"): AuthorizationFact => ({ network: NET, asset: ASSET, from: OTHER, nonce, validBefore, source });

function sibling(patch: Partial<RefundSibling> = {}): RefundSibling {
  return {
    paymentId: "pay-1",
    kind: "static",
    sourceRail: "x402",
    status: "paid_undelivered",
    destinationOutcome: "not_sent",
    source: { network: NET, asset: ASSET, amount: "1500", payTo: PAY_TO, payer: PAYER },
    destinationRecorded: true,
    facts: facts(),
    ...patch,
  };
}
const evidence = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({ inbound: { block: BLOCK, amount: "1500", payTo: PAY_TO }, ...patch });
const request = (patch: Partial<RefundPlanRequest> = {}): RefundPlanRequest => ({ inboundKey: KEY, paymentId: "pay-1", to: PAYER, amount: "1500", asset: ASSET, network: NET, reason: "not_sent", evidence: evidence(), ...patch });
const context = (patch: Partial<RefundContext> = {}): RefundContext => ({ policy: "manual", siblings: [sibling()], held: false, claimRecorded: false, inProgress: [], activePurchases: 0, knownRecipients: [], unindexedSettlements: [], ...patch });
const codeOf = (r: RefundPlanRequest, c: RefundContext): string => {
  const decision = decideRefund(r, c);
  return decision.ok ? "ok" : decision.code;
};

describe("全ての条件を満たす購入", () => {
  test("通る。返す値は行に書く値（evidence は知っている欄だけ）", () => {
    const decision = decideRefund(request(), context());
    expect(decision).toEqual({ ok: true, plan: { paymentId: "pay-1", inboundKey: KEY, to: PAYER, amount: "1500", asset: ASSET, network: NET, reason: "not_sent", evidence: { inbound: { block: BLOCK, amount: "1500", payTo: PAY_TO } } } });
  });
  test("EVM のアドレスは大文字小文字を無視して比べる（返金先・資産・受取先）", () => {
    expect(codeOf(request({ to: PAYER.toLowerCase(), asset: ASSET.toLowerCase(), evidence: evidence({ inbound: { block: BLOCK, amount: "1500", payTo: PAY_TO.toUpperCase().replace("0X", "0x") } }) }), context())).toBe("ok");
  });
});

describe("入力の形", () => {
  test.each([
    ["鍵が正規化されていない", { inboundKey: `${NET}|${TX.toUpperCase().replace("0X", "0x")}` }],
    ["鍵の network が違う", { inboundKey: `eip155:1|${TX}` }],
    ["鍵の取引の形が違う", { inboundKey: `${NET}|0x12` }],
    ["鍵が文字列でない", { inboundKey: 1 }],
    ["額が 0", { amount: "0" }],
    ["額が数でない", { amount: "1.5" }],
    ["額が負", { amount: "-1" }],
    ["返金先の形が違う", { to: "someone" }],
    ["返金先が別の種類のチェーンのアドレス", { to: "11111111111111111111111111111111" }],
    ["理由が自由文", { reason: "because I said so" }],
    ["対象の購入が兄弟に無い", { paymentId: "pay-x" }],
    ["対象の購入が無い", { paymentId: undefined }],
    ["資産が購入と違う", { asset: `0x${"99".repeat(20)}` }],
    ["manualClaim が真偽値でない", { manualClaim: "yes" }],
  ] as const)("%s → malformed", (_name, patch) => {
    expect(codeOf(request(patch as Partial<RefundPlanRequest>), context())).toBe("malformed");
  });

  test("evidence の形: 受信の確認が無い・知らない欄・形の違う欄は 1 つでも拒否（黙って捨てない）", () => {
    for (const bad of [
      undefined,
      null,
      "x",
      {},
      { inbound: { amount: "1500", payTo: PAY_TO } },
      { inbound: { block: { number: "x", hash: "0xab" }, amount: "1500", payTo: PAY_TO } },
      { inbound: { block: { number: "1" }, amount: "1500", payTo: PAY_TO } },
      { inbound: { block: BLOCK, amount: 1500, payTo: PAY_TO } },
      { inbound: { block: BLOCK, amount: "1500" } },
      evidence({ extra: true }),
      evidence({ payer: { from: PAYER } }),
      evidence({ payer: { from: "x", basis: "checked" } }),
      evidence({ legacy: {} }),
      evidence({ legacy: { basis: "   " } }),
      evidence({ legacy: { basis: "line\nbreak" } }),
      evidence({ unused: {} }),
      evidence({ unused: [{ ...SCOPE, nonce: NONCE_A, result: "probably", block: BLOCK }] }),
      evidence({ unused: [{ ...SCOPE, nonce: "0x01", result: "unused_after_expiry", block: BLOCK }] }),
      evidence({ unused: [{ ...SCOPE, nonce: NONCE_A, result: "unused_after_expiry" }] }),
      // 署名の範囲（チェーン・token・署名者）の無い確認は受けない。
      evidence({ unused: [{ nonce: NONCE_A, result: "cancelled_without_transfer", block: BLOCK }] }),
      evidence({ unused: [{ ...SCOPE, from: "someone", nonce: NONCE_A, result: "cancelled_without_transfer", block: BLOCK }] }),
      evidence({ unused: [{ ...SCOPE, asset: undefined, nonce: NONCE_A, result: "cancelled_without_transfer", block: BLOCK }] }),
      evidence({ unused: [{ ...SCOPE, network: "", nonce: NONCE_A, result: "cancelled_without_transfer", block: BLOCK }] }),
      // 文字列でない値（1 要素の配列は文字列に化ける）。
      evidence({ unused: [{ ...SCOPE, from: [OTHER], nonce: NONCE_A, result: "cancelled_without_transfer", block: BLOCK }] }),
      evidence({ unused: [{ ...SCOPE, asset: [ASSET], nonce: NONCE_A, result: "cancelled_without_transfer", block: BLOCK }] }),
      evidence({ outbound: [{ paymentId: "pay-1" }] }),
      evidence({ outbound: "checked" }),
    ]) {
      expect(codeOf(request({ evidence: bad }), context()), JSON.stringify(bad)).toBe("evidence_malformed");
    }
    expect(refundEvidenceOf(evidence({ unused: [{ ...SCOPE, nonce: NONCE_A.toUpperCase().replace("0X", "0x"), result: "cancelled_without_transfer", block: BLOCK }] }))?.unused?.[0]?.nonce).toBe(NONCE_A);
  });

  test("evidence は全体で 8 KiB まで", () => {
    const basis = "x".repeat(1_024);
    const outbound = Array.from({ length: 9 }, (_v, i) => ({ paymentId: `pay-${i}`, basis }));
    expect(Buffer.byteLength(JSON.stringify(outbound))).toBeGreaterThan(REFUND_EVIDENCE_MAX_BYTES);
    expect(codeOf(request({ evidence: evidence({ outbound }) }), context())).toBe("evidence_too_large");
  });
});

describe("条件を 1 つずつ外す（§6.2）", () => {
  test("1. 方針が manual でない", () => {
    expect(codeOf(request(), context({ policy: "none" }))).toBe("policy_off");
  });

  test("1. 範囲: 対象が秘匿購入、受信が zUSDC、レールを引けない、兄弟に zUSDC", () => {
    expect(codeOf(request(), context({ siblings: [sibling({ kind: "private" })] }))).toBe("out_of_scope");
    for (const sourceRail of ["subetha", "subetha-exact", "other"]) expect(codeOf(request(), context({ siblings: [sibling({ sourceRail })] })), sourceRail).toBe("out_of_scope");
    const { sourceRail: _dropped, ...noRail } = sibling();
    expect(codeOf(request(), context({ siblings: [noRail] }))).toBe("out_of_scope");
    expect(codeOf(request(), context({ siblings: [sibling(), sibling({ paymentId: "pay-2", sourceRail: "subetha-exact" })] }))).toBe("out_of_scope");
    expect(codeOf(request(), context({ siblings: [sibling({ kind: "unreadable" })] }))).toBe("sibling_unreadable");
  });

  test("2. 受信の確認: 額・受取先・取引が購入の値と合わない", () => {
    expect(codeOf(request({ evidence: evidence({ inbound: { block: BLOCK, amount: "1499", payTo: PAY_TO } }) }), context())).toBe("inbound_unconfirmed");
    expect(codeOf(request({ evidence: evidence({ inbound: { block: BLOCK, amount: "1500", payTo: OTHER } }) }), context())).toBe("inbound_unconfirmed");
    expect(codeOf(request({ evidence: evidence({ inbound: { block: BLOCK, amount: "1500", payTo: PAY_TO, tx: `0x${"cd".repeat(32)}` } }) }), context())).toBe("inbound_unconfirmed");
    expect(codeOf(request({ evidence: evidence({ inbound: { block: BLOCK, amount: "1500", payTo: PAY_TO, tx: TX.toUpperCase().replace("0X", "0x") } }) }), context())).toBe("ok");
  });

  test("3. 1 回だけ: その鍵に予定・送金済みがある", () => {
    expect(codeOf(request(), context({ held: true }))).toBe("already_planned_or_sent");
  });

  test("4. 全額: 一部の額・多い額は通らない", () => {
    expect(codeOf(request({ amount: "1499" }), context())).toBe("amount_mismatch");
    expect(codeOf(request({ amount: "1501" }), context())).toBe("amount_mismatch");
  });

  test("5. 宛先: 記録した返金先と違えば拒否。記録が無い・兄弟で食い違う時は運用者の根拠と同じ宛先だけ", () => {
    expect(codeOf(request({ to: OTHER }), context())).toBe("payer_mismatch");
    // 根拠に送り主・資産が書いてあれば、申請と食い違うものは通さない（記録した返金先と申請が合っていても）。
    expect(codeOf(request({ evidence: evidence({ inbound: { block: BLOCK, amount: "1500", payTo: PAY_TO, from: OTHER } }) }), context())).toBe("payer_mismatch");
    expect(codeOf(request({ evidence: evidence({ inbound: { block: BLOCK, amount: "1500", payTo: PAY_TO, asset: OTHER } }) }), context())).toBe("inbound_unconfirmed");
    expect(codeOf(request({ evidence: evidence({ inbound: { block: BLOCK, amount: "1500", payTo: PAY_TO, from: PAYER.toUpperCase().replace("0X", "0x"), asset: ASSET } }) }), context())).toBe("ok");
    // 記録があれば、根拠を付けても別の宛先には送れない。
    expect(codeOf(request({ to: OTHER, evidence: evidence({ payer: { from: OTHER, basis: "claimed" } }) }), context())).toBe("payer_mismatch");
    const noPayer = sibling({ source: { network: NET, asset: ASSET, amount: "1500", payTo: PAY_TO } });
    expect(codeOf(request(), context({ siblings: [noPayer] }))).toBe("payer_mismatch");
    expect(codeOf(request({ evidence: evidence({ payer: { from: OTHER, basis: "explorer" } }) }), context({ siblings: [noPayer] }))).toBe("payer_mismatch");
    expect(codeOf(request({ evidence: evidence({ payer: { from: PAYER, basis: "explorer: transfer from" } }) }), context({ siblings: [noPayer] }))).toBe("ok");
    const disagree = sibling({ paymentId: "pay-2", source: { network: NET, asset: ASSET, amount: "1500", payTo: PAY_TO, payer: OTHER } });
    expect(codeOf(request(), context({ siblings: [sibling(), disagree] }))).toBe("payer_mismatch");
  });

  test("6. 版: rv の無い兄弟が 1 つでもあれば、運用者の確認が要る", () => {
    const legacy = sibling({ paymentId: "pay-2", facts: facts({ rv: false }) });
    expect(codeOf(request(), context({ siblings: [sibling(), legacy] }))).toBe("legacy_unconfirmed");
    expect(codeOf(request({ evidence: evidence({ legacy: { basis: "outbound address history checked to block 123" } }) }), context({ siblings: [sibling(), legacy] }))).toBe("ok");
  });

  test("7. 兄弟が終端でない／同じ受取先に進行中の購入がある／プロセスの中で実行中", () => {
    for (const status of ["created", "source_pending", "source_settled", "destination_pending", "destination_submitted", "private_issuance_reserved", "private_awaiting_session"] as const) {
      expect(codeOf(request(), context({ siblings: [sibling(), sibling({ paymentId: "pay-2", status })] })), status).toBe("sibling_not_terminal");
    }
    expect(codeOf(request(), context({ inProgress: [{ network: NET, asset: ASSET.toLowerCase(), payTo: PAY_TO }] }))).toBe("recipient_busy");
    // 別の受取先・別の資産・別のチェーンの進行中は妨げない。
    expect(codeOf(request(), context({ inProgress: [{ network: NET, asset: ASSET, payTo: OTHER }, { network: NET, asset: OTHER, payTo: PAY_TO }, { network: "eip155:1", asset: ASSET, payTo: PAY_TO }] }))).toBe("ok");
    expect(codeOf(request(), context({ activePurchases: 1 }))).toBe("purchases_active");
  });

  test("8. 提供が無い: 兄弟のどれかが届けていれば拒否", () => {
    expect(codeOf(request(), context({ siblings: [sibling(), sibling({ paymentId: "pay-2", status: "delivered", destinationOutcome: "paid" })] }))).toBe("delivered");
    expect(codeOf(request(), context({ siblings: [sibling(), sibling({ paymentId: "pay-2", kind: "private", status: "delivered_private" })] }))).toBe("delivered");
    // 状態は終端の unknown でも、送信が paid と記録されていれば拒否。
    expect(codeOf(request(), context({ siblings: [sibling({ status: "unknown", destinationOutcome: "paid" })] }))).toBe("delivered");
  });
});

describe("9. 上流用の署名が残っていない（兄弟のそれぞれ）", () => {
  const reached = facts({ reachedDestination: true });
  const unusedA = { ...SCOPE, nonce: NONCE_A, result: "unused_after_expiry", block: { ...BLOCK, time: "1800000300" } };
  const unusedB = { ...SCOPE, nonce: NONCE_B, result: "cancelled_without_transfer", block: BLOCK };

  test("確認は署名の全体（チェーン・token・署名者・nonce）に結び付く: 同じ nonce の別の署名を 1 つの確認で消せない", () => {
    const sameNonce = sibling({ status: "unknown", destinationOutcome: "unknown", facts: facts({ reachedDestination: true, authorizations: [authz(NONCE_B), { ...authz(NONCE_B), from: PAYER }] }) });
    expect(codeOf(request({ evidence: evidence({ unused: [unusedB] }) }), context({ siblings: [sameNonce] }))).toBe("authorization_unconfirmed");
    expect(codeOf(request({ evidence: evidence({ unused: [unusedB, { ...unusedB, from: PAYER }] }) }), context({ siblings: [sameNonce] }))).toBe("ok");
    const one = sibling({ status: "unknown", destinationOutcome: "unknown", facts: facts({ reachedDestination: true, authorizations: [authz(NONCE_B)] }) });
    for (const wrong of [{ network: "eip155:1" }, { asset: OTHER }, { from: PAYER }]) expect(codeOf(request({ evidence: evidence({ unused: [{ ...unusedB, ...wrong }] }) }), context({ siblings: [one] })), JSON.stringify(wrong)).toBe("authorization_unconfirmed");
    // 大文字小文字の違いは同じ署名。
    expect(codeOf(request({ evidence: evidence({ unused: [{ ...unusedB, asset: ASSET.toLowerCase(), from: OTHER.toUpperCase().replace("0X", "0x") }] }) }), context({ siblings: [one] }))).toBe("ok");
  });

  test("静的・動的: 送信に進んでいなければ通る。x402（EVM）の送信に進み、署名の行が無ければ通る", () => {
    expect(codeOf(request(), context({ siblings: [sibling({ kind: "dynamic" })] }))).toBe("ok");
    expect(codeOf(request(), context({ siblings: [sibling({ status: "dest_failed", destinationOutcome: "failed", facts: reached })] }))).toBe("ok");
  });

  test("署名の行があれば、その全ての nonce に確認が要る（1 つ欠けても拒否）", () => {
    const two = sibling({ status: "unknown", destinationOutcome: "unknown", facts: facts({ reachedDestination: true, authorizations: [authz(NONCE_A), authz(NONCE_B, "dest_failed")] }) });
    expect(codeOf(request(), context({ siblings: [two] }))).toBe("authorization_unconfirmed");
    expect(codeOf(request({ evidence: evidence({ unused: [unusedA] }) }), context({ siblings: [two] }))).toBe("authorization_unconfirmed");
    expect(codeOf(request({ evidence: evidence({ unused: [unusedB] }) }), context({ siblings: [two] }))).toBe("authorization_unconfirmed");
    expect(codeOf(request({ evidence: evidence({ unused: [unusedA, unusedB] }) }), context({ siblings: [two] }))).toBe("ok");
    // 兄弟の署名も同じ扱い（対象の購入に行が無くても）。
    expect(codeOf(request(), context({ siblings: [sibling(), { ...two, paymentId: "pay-2" }] }))).toBe("authorization_unconfirmed");
  });

  test("期限の後の未使用は、確認のブロックの時刻が validBefore 以降であることが要る", () => {
    const one = sibling({ status: "unknown", destinationOutcome: "unknown", facts: facts({ reachedDestination: true, authorizations: [authz(NONCE_A)] }) });
    const at = (time?: string) => evidence({ unused: [{ ...SCOPE, nonce: NONCE_A, result: "unused_after_expiry", block: time === undefined ? BLOCK : { ...BLOCK, time } }] });
    expect(codeOf(request({ evidence: at() }), context({ siblings: [one] }))).toBe("authorization_unconfirmed");
    expect(codeOf(request({ evidence: at("1800000299") }), context({ siblings: [one] }))).toBe("authorization_unconfirmed");
    expect(codeOf(request({ evidence: at("1800000300") }), context({ siblings: [one] }))).toBe("ok");
  });

  test("Solana・MPP の送信に進んだ購入: 署名の行が無いことでは通らない。その購入を名指しした確認が要る", () => {
    const svm = sibling({ status: "unknown", destinationOutcome: "unknown", destinationRecorded: false, facts: reached });
    expect(codeOf(request(), context({ siblings: [svm] }))).toBe("outbound_unconfirmed");
    expect(codeOf(request({ evidence: evidence({ outbound: [{ paymentId: "pay-other", basis: "checked" }] }) }), context({ siblings: [svm] }))).toBe("outbound_unconfirmed");
    expect(codeOf(request({ evidence: evidence({ outbound: [{ paymentId: "pay-1", basis: "outbound key history: no transfer" }] }) }), context({ siblings: [svm] }))).toBe("ok");
    // 送信に進んでいなければ確認は要らない。
    expect(codeOf(request(), context({ siblings: [sibling({ destinationRecorded: false })] }))).toBe("ok");
  });

  test("署名を返す形: 予約が無ければ通る。予約があって署名の行が無ければ通る。行があれば全ての nonce の確認。発行済みで行が無ければ拒否", () => {
    const base = { kind: "handover" as const, status: "paid_undelivered" as const };
    expect(codeOf(request(), context({ siblings: [sibling(base)] }))).toBe("ok");
    expect(codeOf(request(), context({ siblings: [sibling({ ...base, status: "unknown", facts: facts({ handoverReserved: true }) })] }))).toBe("ok");
    const signed = sibling({ ...base, status: "unknown", facts: facts({ handoverReserved: true, authorizations: [authz(NONCE_A, "handover_authorization")] }) });
    expect(codeOf(request(), context({ siblings: [signed] }))).toBe("authorization_unconfirmed");
    expect(codeOf(request({ evidence: evidence({ unused: [unusedA] }) }), context({ siblings: [signed] }))).toBe("ok");
    const issued = sibling({ ...base, status: "credential_issued", facts: facts({ handoverReserved: true, authorizations: [authz(NONCE_A, "handover_authorization")] }) });
    expect(codeOf(request({ evidence: evidence({ unused: [unusedA] }) }), context({ siblings: [issued] }))).toBe("ok");
    expect(codeOf(request(), context({ siblings: [sibling({ ...base, status: "credential_issued", facts: facts({ handoverReserved: true }) })] }))).toBe("authorization_unconfirmed");
  });

  test("秘匿購入の兄弟: 発行の予約が無ければ通る。あれば確認が必ず要る", () => {
    const priv = (patch: Partial<PurchaseFacts>) => sibling({ paymentId: "pay-2", kind: "private", status: "unknown", facts: facts(patch) });
    expect(codeOf(request(), context({ siblings: [sibling(), priv({})] }))).toBe("ok");
    expect(codeOf(request(), context({ siblings: [sibling(), priv({ privateReserved: true })] }))).toBe("outbound_unconfirmed");
    expect(codeOf(request({ evidence: evidence({ outbound: [{ paymentId: "pay-2", basis: "outbound key history: no transfer" }] }) }), context({ siblings: [sibling(), priv({ privateReserved: true })] }))).toBe("ok");
  });

  test("どの種類にも読めない兄弟がいれば拒否", () => {
    expect(codeOf(request(), context({ siblings: [sibling(), sibling({ paymentId: "pay-2", kind: "unreadable" })] }))).toBe("sibling_unreadable");
  });
});

describe("§6.2b 申告だけの支払い（購入が journal に無い）", () => {
  const seen = { block: BLOCK, amount: "1500", payTo: PAY_TO, tx: TX, asset: ASSET, from: PAYER };
  const claimRequest = (patch: Partial<RefundPlanRequest> = {}): RefundPlanRequest => request({ paymentId: undefined, evidence: { inbound: seen }, ...patch });
  const claimContext = (patch: Partial<RefundContext> = {}): RefundContext => context({ siblings: [], claimRecorded: true, knownRecipients: [{ network: NET, asset: ASSET, payTo: PAY_TO }], ...patch });

  test("確かめた支払いの事実が揃えば通る。行の paymentId は `claim:<鍵>`", () => {
    const decision = decideRefund(claimRequest(), claimContext());
    expect(decision).toMatchObject({ ok: true, plan: { paymentId: `claim:${KEY}`, to: PAYER, amount: "1500" } });
  });

  test("確かめた事実が欠ける・鍵や資産と合わない", () => {
    for (const drop of ["tx", "asset", "from"] as const) {
      const partial: Record<string, unknown> = { ...seen };
      delete partial[drop];
      expect(codeOf(claimRequest({ evidence: { inbound: partial } }), claimContext()), drop).toBe("inbound_unconfirmed");
    }
    expect(codeOf(claimRequest({ evidence: { inbound: { ...seen, tx: `0x${"cd".repeat(32)}` } } }), claimContext())).toBe("inbound_unconfirmed");
    expect(codeOf(claimRequest({ evidence: { inbound: { ...seen, asset: OTHER } } }), claimContext())).toBe("inbound_unconfirmed");
  });

  test("受取先が Router の使ったことのあるアドレスでなければ拒否", () => {
    expect(codeOf(claimRequest(), claimContext({ knownRecipients: [] }))).toBe("claim_unknown_recipient");
    expect(codeOf(claimRequest(), claimContext({ knownRecipients: [{ network: "eip155:1", asset: ASSET, payTo: PAY_TO }, { network: NET, asset: OTHER, payTo: PAY_TO }] }))).toBe("claim_unknown_recipient");
  });

  test("zUSDC（zERC20 の表の資産）は、受取先を知っていても範囲外", () => {
    const zusdc = SUBETHA_ZERC20_ASSETS[0]!;
    const key = `${zusdc.network}|${TX}`;
    const inbound = { ...seen, asset: zusdc.token };
    const known = [{ network: zusdc.network, asset: zusdc.token, payTo: PAY_TO }];
    expect(codeOf(claimRequest({ inboundKey: key, network: zusdc.network, asset: zusdc.token, manualClaim: true, evidence: { inbound } }), claimContext({ knownRecipients: known }))).toBe("out_of_scope");
    expect(codeOf(claimRequest({ inboundKey: key, network: zusdc.network, asset: zusdc.token.toUpperCase().replace("0X", "0x"), manualClaim: true, evidence: { inbound: { ...inbound, asset: zusdc.token.toUpperCase().replace("0X", "0x") } } }), claimContext({ knownRecipients: known }))).toBe("out_of_scope");
  });

  test("同じ受取先に、鍵を作れなかった settle 済みの購入があれば拒否（その購入の支払いかもしれない）", () => {
    expect(codeOf(claimRequest({ manualClaim: true }), claimContext({ unindexedSettlements: [{ network: NET, asset: ASSET, payTo: PAY_TO }] }))).toBe("claim_ambiguous_settlement");
    expect(codeOf(claimRequest({ manualClaim: true }), claimContext({ unindexedSettlements: [{ network: NET, asset: ASSET, payTo: PAY_TO.toUpperCase().replace("0X", "0x") }] }))).toBe("claim_ambiguous_settlement");
    // 別の受取先・別の資産の購入は関係しない。
    expect(codeOf(claimRequest({ manualClaim: true }), claimContext({ unindexedSettlements: [{ network: NET, asset: OTHER, payTo: PAY_TO }, { network: NET, asset: ASSET, payTo: OTHER }] }))).toBe("ok");
  });

  test("全額 = 確かめた額、宛先 = 確かめた送り主", () => {
    expect(codeOf(claimRequest({ amount: "1000" }), claimContext())).toBe("amount_mismatch");
    expect(codeOf(claimRequest({ to: OTHER }), claimContext())).toBe("payer_mismatch");
  });

  test("申告の行が無ければ、運用者が manualClaim を付けた時だけ", () => {
    expect(codeOf(claimRequest(), claimContext({ claimRecorded: false }))).toBe("claim_not_recorded");
    expect(codeOf(claimRequest({ manualClaim: false }), claimContext({ claimRecorded: false }))).toBe("claim_not_recorded");
    expect(codeOf(claimRequest({ manualClaim: true }), claimContext({ claimRecorded: false }))).toBe("ok");
  });

  test("1 回だけ・進行中・実行中・方針はそのまま。購入を名指しした申告は形の違い", () => {
    expect(codeOf(claimRequest(), claimContext({ held: true }))).toBe("already_planned_or_sent");
    expect(codeOf(claimRequest(), claimContext({ inProgress: [{ network: NET, asset: ASSET, payTo: PAY_TO }] }))).toBe("recipient_busy");
    expect(codeOf(claimRequest(), claimContext({ activePurchases: 2 }))).toBe("purchases_active");
    expect(codeOf(claimRequest(), claimContext({ policy: "none" }))).toBe("policy_off");
    expect(codeOf(claimRequest({ paymentId: "pay-1" }), claimContext())).toBe("malformed");
  });

  test("Solana の支払いも同じ形で通る（アドレスは大文字小文字を区別する）", () => {
    const sig = "1".repeat(64);
    const owner = "11111111111111111111111111111112";
    const mint = "So11111111111111111111111111111111111111112";
    const payTo = "Vote111111111111111111111111111111111111111";
    const solSeen = { block: { number: "5", hash: "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi" }, amount: "1500", payTo, tx: sig, asset: mint, from: owner };
    const r = claimRequest({ inboundKey: `${SOL}|${sig}`, network: SOL, asset: mint, to: owner, evidence: { inbound: solSeen } });
    const c = claimContext({ knownRecipients: [{ network: SOL, asset: mint, payTo }] });
    expect(codeOf(r, c)).toBe("ok");
    expect(codeOf({ ...r, to: PAYER }, c)).toBe("malformed");
    expect(codeOf(r, claimContext({ knownRecipients: [{ network: SOL, asset: mint, payTo: payTo.toLowerCase() }] }))).toBe("claim_unknown_recipient");
  });
});
