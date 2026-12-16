/**
 * mainnet の形の記録の決まり（型と表だけ。まだ誰も呼ばない）: 見出しの行、控えの照合、発行してよい条件、外への見え方、
 * 時間の模型、束縛の行の書式。`docs/mainnet-public-i1-records.md`。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { JournalCorruptError, openJournal } from "../../src/core/journal.js";
import { createHash } from "node:crypto";

import {
  DEPLOYMENT_HALTED_EVENT,
  DEPLOYMENT_HALT_RELEASED_EVENT,
  DEPLOYMENT_NOT_HALTED,
  DEPLOYMENT_ROW_ID,
  EVIDENCE_ROW_RULES,
  applyDeploymentRow,
  deploymentHaltOf,
  deploymentHaltReleaseOf,
  journalHeaderOfLine,
  maySettle,
  settlementBlockersOf,
  authKeyOf,
  boundAuthorizationOf,
  chainDigestNext,
  chainDigestOfHeader,
  compareCheckpoint,
  decimalSecondsToSafeNumber,
  decimalUintOf,
  issuanceBlockersOf,
  issuanceReservationKeyOf,
  journalCheckpointOf,
  journalHeaderLine,
  journalHeaderOf,
  mayIssue,
  maySaySettled,
  sourceDisclosureOf,
  timingViolationsOf,
  type EvidenceOrderFacts,
  type JournalHeader,
  type TimingModel,
} from "../../src/core/mainnet-records.js";

const header: JournalHeader = {
  journal_feature: { name: "inbound-evidence", v: 1 },
  deploymentId: "0123456789abcdef0123456789abcdef",
  environment: "mainnet",
  network: "eip155:8453",
  asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  at: "2026-12-16T00:00:00.000Z",
};

const dir = mkdtempSync(path.join(tmpdir(), "mainnet-records-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("見出しの行", () => {
  it("書いた行を読み戻せる。欄の順は固定で、`seq` を持たない", () => {
    const line = journalHeaderLine(header);
    expect(journalHeaderOf(JSON.parse(line))).toEqual(header);
    expect(Object.keys(JSON.parse(line) as object)).toEqual(["journal_feature", "deploymentId", "environment", "network", "asset", "at"]);
    expect(line).not.toContain("seq");
  });

  it("形の違う見出しを拒む", () => {
    const bad: readonly unknown[] = [
      null,
      [],
      { ...header, extra: 1 },
      { ...header, journal_feature: { name: "inbound-evidence", v: 2 } },
      { ...header, journal_feature: { name: "other", v: 1 } },
      { ...header, journal_feature: { name: "inbound-evidence", v: 1, x: 1 } },
      { ...header, deploymentId: "0123" },
      { ...header, deploymentId: header.deploymentId.toUpperCase() },
      { ...header, environment: "production" },
      { ...header, network: "base" },
      { ...header, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
      { ...header, at: "yesterday" },
      (() => {
        const { at: _at, ...rest } = header;
        return rest;
      })(),
    ];
    for (const value of bad) expect(journalHeaderOf(value), JSON.stringify(value)).toBeUndefined();
  });

  it("行として読む時は正準の形だけ: 欄の順の違い・空白・別の時刻の綴りを、同じ見出しとして受けない", () => {
    const line = journalHeaderLine(header);
    expect(journalHeaderOfLine(line)).toEqual(header);
    const reordered = JSON.stringify({ deploymentId: header.deploymentId, journal_feature: header.journal_feature, environment: header.environment, network: header.network, asset: header.asset, at: header.at });
    expect(journalHeaderOf(JSON.parse(reordered))).toEqual(header);
    expect(journalHeaderOfLine(reordered)).toBeUndefined();
    expect(journalHeaderOfLine(line.replace('{"journal_feature"', '{ "journal_feature"'))).toBeUndefined();
    expect(journalHeaderOfLine(`${line} `)).toBeUndefined();
    expect(journalHeaderOfLine("not json")).toBeUndefined();
    // `Date.parse` が読めても、ISO の正準の形でない時刻は拒む。
    for (const at of ["2026-12-16", "2026-12-16T00:00:00Z", "2026-12-16T09:00:00.000+09:00", "Wed, 16 Dec 2026 00:00:00 GMT"]) expect(journalHeaderOf({ ...header, at }), at).toBeUndefined();
  });

  it("今の journal の読み取りは、見出しで始まる journal を先頭で拒み、1 バイトも書かない（旧い実行ファイルが黙って受けない）", async () => {
    const journalPath = path.join(dir, "marked.ndjson");
    const row = JSON.stringify({ seq: 1, at: header.at, paymentId: "p-1", event: "created", patch: {} });
    const before = `${journalHeaderLine(header)}\n${row}\n`;
    writeFileSync(journalPath, before);
    const failure = await openJournal({ journalPath, lockPath: path.join(dir, "marked.lock") }).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(JournalCorruptError);
    expect((failure as JournalCorruptError).reason).toBe("invalid_record");
    expect((failure as JournalCorruptError).byteOffset).toBe(0);
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(journalPath, "utf8")).toBe(before);
  });
});

describe("進み具合の控え", () => {
  const lines = ["row-1", "row-2", "row-3"];
  const d0 = chainDigestOfHeader(journalHeaderLine(header));
  const digests = [d0];
  for (const line of lines) digests.push(chainDigestNext(digests[digests.length - 1] as string, line));
  const digestAt = (seq: number): string | undefined => digests[seq];
  const id = header.deploymentId;

  it("連鎖の digest は、行の中身と順序で変わる", () => {
    expect(new Set(digests).size).toBe(digests.length);
    expect(chainDigestNext(d0, "row-2")).not.toBe(digests[1]);
    expect(chainDigestOfHeader(journalHeaderLine({ ...header, deploymentId: "f".repeat(32) }))).not.toBe(d0);
  });

  it("digest は定義どおり（独立に計算した値と同じ）で、前の digest が次に入る", () => {
    const sha = (...parts: readonly (string | Buffer)[]): string => {
      const hash = createHash("sha256");
      for (const part of parts) hash.update(part);
      return hash.digest("hex");
    };
    const expected0 = sha("subetha-router journal chain v1\n", journalHeaderLine(header));
    expect(d0).toBe(expected0);
    // 固定の値（別の道具で計算したもの）。
    expect(d0).toBe("d53d2562a2e87270e15a94601efff36cfb32494089d925a7bc6d928cc6083b7f");
    expect(digests[1]).toBe("d014cd3f48f1909d28d5913c50d0ca9f8118b10c59a84e0cf5379593da3666eb");
    expect(digests[1]).toBe(sha(Buffer.from(expected0, "hex"), "row-1"));
    expect(digests[2]).toBe(sha(Buffer.from(digests[1] as string, "hex"), "row-2"));
    // 最後の行が同じでも、手前が違えば digest は違う（今の行だけを hash していない）。
    const other = chainDigestNext(chainDigestNext(d0, "row-X"), "row-2");
    expect(other).not.toBe(digests[2]);
    expect(chainDigestNext("0".repeat(64), "row-1")).not.toBe(digests[1]);
  });

  it("控えの形の検査", () => {
    expect(journalCheckpointOf({ v: 1, deploymentId: id, seq: 2, digest: digests[2] })).toEqual({ v: 1, deploymentId: id, seq: 2, digest: digests[2] });
    for (const value of [null, { v: 2, deploymentId: id, seq: 2, digest: digests[2] }, { v: 1, deploymentId: id, seq: -1, digest: digests[2] }, { v: 1, deploymentId: id, seq: 1.5, digest: digests[2] }, { v: 1, deploymentId: id, seq: 2, digest: "00" }, { v: 1, deploymentId: id, seq: 2, digest: digests[2], x: 1 }]) {
      expect(journalCheckpointOf(value), JSON.stringify(value)).toBeUndefined();
    }
  });

  it("照合: 同じ・進んでいる（正常）・無い・id 違い・journal が短い・digest が違う", () => {
    const at = (seq: number) => journalCheckpointOf({ v: 1, deploymentId: id, seq, digest: digests[seq] });
    expect(compareCheckpoint(at(3), id, 3, digestAt)).toBe("equal");
    expect(compareCheckpoint(at(2), id, 3, digestAt)).toBe("ahead");
    // 2 行以上進んでいても同じ。
    expect(compareCheckpoint(at(0), id, 3, digestAt)).toBe("ahead");
    expect(compareCheckpoint(at(1), id, 3, digestAt)).toBe("ahead");
    expect(compareCheckpoint(at(0), id, 0, digestAt)).toBe("equal");
    expect(compareCheckpoint(undefined, id, 3, digestAt)).toBe("missing");
    expect(compareCheckpoint(at(3), "f".repeat(32), 3, digestAt)).toBe("wrong_deployment");
    // 行の境でちょうど切れた journal。
    expect(compareCheckpoint(at(3), id, 2, digestAt)).toBe("journal_shorter");
    // 同じ長さで digest が違う。
    expect(compareCheckpoint({ v: 1, deploymentId: id, seq: 3, digest: "0".repeat(64) }, id, 3, digestAt)).toBe("digest_mismatch");
    // journal が控えより長い所での digest の違い（控えの所までが書き換わっている）。
    expect(compareCheckpoint({ v: 1, deploymentId: id, seq: 2, digest: "0".repeat(64) }, id, 3, digestAt)).toBe("digest_mismatch");
  });
});

describe("行の鎖の表", () => {
  it("設計 §2.4 の表の行が全てあり、重複が無い", () => {
    const events = EVIDENCE_ROW_RULES.map((entry) => entry.event);
    expect(events).toEqual([
      "created",
      "source_credential_bound",
      "source_pending",
      "handover_budget_reserved",
      "source_acknowledged",
      "source_settled",
      "handover_issuance_reserved",
      "handover_authorization",
      "handover_issued",
      "source_displaced",
      "source_realiased",
      "handover_closed",
      "source_reconciled",
      "source_reconcile_escalated",
    ]);
  });

  it("先に要る行は、表の中の行だけを指す", () => {
    const events = new Set(EVIDENCE_ROW_RULES.map((entry) => entry.event));
    for (const entry of EVIDENCE_ROW_RULES) for (const name of [...entry.after, ...entry.absent]) expect(events.has(name), `${entry.event} -> ${name}`).toBe(true);
  });
});

const facts = (over: Partial<EvidenceOrderFacts> = {}): EvidenceOrderFacts => ({
  bound: true,
  pending: true,
  acknowledged: true,
  rejected: false,
  settled: true,
  statusSettled: true,
  displaced: false,
  escalated: false,
  reconciled: undefined,
  closed: false,
  refundHold: false,
  deploymentHalted: false,
  ...over,
});

describe("発行してよい条件", () => {
  it("証拠があり、止める条件が 1 つも無い時だけ発行してよい", () => {
    expect(issuanceBlockersOf(facts())).toEqual([]);
    expect(mayIssue(facts())).toBe(true);
    expect(mayIssue(facts({ reconciled: "finalized" }))).toBe(true);
  });

  it("止める条件のそれぞれ", () => {
    expect(issuanceBlockersOf(facts({ settled: false }))).toEqual(["evidence_missing"]);
    // facilitator の成功だけ（受け付けただけ）では発行しない。
    expect(mayIssue(facts({ settled: false, acknowledged: true }))).toBe(false);
    expect(issuanceBlockersOf(facts({ displaced: true }))).toEqual(["displaced"]);
    expect(issuanceBlockersOf(facts({ escalated: true }))).toEqual(["escalated"]);
    expect(issuanceBlockersOf(facts({ reconciled: "unused_after_expiry" }))).toEqual(["reconciled_unused_after_expiry"]);
    expect(issuanceBlockersOf(facts({ reconciled: "canceled" }))).toEqual(["reconciled_canceled"]);
    expect(issuanceBlockersOf(facts({ settled: false, reconciled: "paid_finalized" }))).toEqual(["evidence_missing", "reconciled_paid_finalized"]);
    expect(issuanceBlockersOf(facts({ deploymentHalted: true }))).toEqual(["assumption_broken"]);
    expect(issuanceBlockersOf(facts({ refundHold: true }))).toEqual(["refund_hold"]);
    expect(issuanceBlockersOf(facts({ closed: true }))).toEqual(["closed"]);
  });

  it("`source_settled` の行があっても、今の状態が `source_settled` でなければ発行しない（`source_settled → paid_undelivered →` 予約、を断る）", () => {
    // 再起動の照合が `paid_undelivered` で終わらせた注文: 行はあるが、今の状態が違う。
    const afterRestart = facts({ statusSettled: false });
    expect(issuanceBlockersOf(afterRestart)).toEqual(["status_not_settled"]);
    expect(mayIssue(afterRestart)).toBe(false);
    // 行の鎖の表も、予約と署名の前の記録に「今の状態」を条件として持つ。
    for (const event of ["handover_issuance_reserved", "handover_authorization"]) {
      expect(EVIDENCE_ROW_RULES.find((entry) => entry.event === event)?.conditions, event).toContain("current status is source_settled");
    }
  });

  it("格上げを解くのは、その後の `finalized` の決着だけ", () => {
    expect(mayIssue(facts({ escalated: true, reconciled: "finalized" }))).toBe(true);
    expect(mayIssue(facts({ escalated: true, reconciled: "canceled" }))).toBe(false);
  });
});

describe("決済を進めてよいか（発行の述語とは別。受け付けと続き）", () => {
  const fresh = facts({ pending: false, acknowledged: false, settled: false, statusSettled: false });
  const mine = { ...fresh, pending: true };

  it("最初の試みは通る: 受け付け（束縛だけ）→ 自分の `source_pending` の後の verify の前 → settle の前", () => {
    expect(maySettle(fresh, "admission")).toBe(true);
    // 今の流れは verify の前に `source_pending` を書く。自分の pending は続きを妨げない。
    expect(settlementBlockersOf(mine, "continuation")).toEqual([]);
    expect(maySettle(mine, "continuation")).toBe(true);
  });

  it("試みは注文につき 1 つ: 同時に来た 2 つ目の要求も、pending の後に落ちて再起動した後の要求も、受け付けで断る", () => {
    expect(settlementBlockersOf(mine, "admission")).toEqual(["already_pending"]);
  });

  it("段の間に入った停止は、続きの検査（verify の前・settle の前）で止まる。受け付けでも止まる", () => {
    expect(settlementBlockersOf({ ...mine, deploymentHalted: true }, "continuation")).toEqual(["assumption_broken"]);
    expect(settlementBlockersOf({ ...fresh, deploymentHalted: true }, "admission")).toEqual(["assumption_broken"]);
  });

  it("受け付けた・決済済み・拒否・閉じた・決着した注文は、どちらの場面でも決済をやり直さない", () => {
    for (const stage of ["admission", "continuation"] as const) {
      expect(settlementBlockersOf(facts({ settled: false, statusSettled: false }), stage), stage).toEqual(["already_acknowledged"]);
      expect(settlementBlockersOf(facts(), stage), stage).toEqual(["already_acknowledged"]);
      expect(settlementBlockersOf({ ...mine, rejected: true }, stage), stage).toEqual(["already_rejected"]);
      expect(settlementBlockersOf({ ...fresh, closed: true }, stage), stage).toEqual(["closed"]);
      expect(settlementBlockersOf({ ...mine, reconciled: "unused_after_expiry" }, stage).includes("reconciled"), stage).toBe(true);
      expect(settlementBlockersOf({ ...fresh, reconciled: "paid_finalized" }, stage), stage).toEqual(["reconciled"]);
    }
  });
});

describe("配備の全体の停止の行", () => {
  const expectedImplementation = "0x2ce6311ddae708829bc0784c967b7d77d19fd779";
  const block = { number: "71185126", hash: `0x${"cd".repeat(32)}` };
  const halt = { reason: "source_evidence_assumption", cause: "implementation_mismatch", block, expectedImplementation, observedImplementation: `0x${"ee".repeat(20)}`, paymentId: "p-1" };
  const release = { haltSeq: 7, reason: "implementation reviewed and configuration updated", expectedImplementation: `0x${"ee".repeat(20)}`, verifiedAt: block };
  const row = (seq: number, event: string, patch: Record<string, unknown>, paymentId: string = DEPLOYMENT_ROW_ID) => ({ seq, paymentId, event, patch });

  it("前提の崩れ方の全ての場合を表せる", () => {
    expect(deploymentHaltOf(halt)).toEqual(halt);
    // `Upgraded` の log: 見た実装が承認した値と同じでも表せる。見た実装が無くてもよい。
    expect(deploymentHaltOf({ ...halt, cause: "upgraded_log", observedImplementation: expectedImplementation })?.cause).toBe("upgraded_log");
    const { observedImplementation: _o, paymentId: _p, ...bare } = halt;
    expect(deploymentHaltOf({ ...bare, cause: "upgraded_log" })?.cause).toBe("upgraded_log");
    // アドレスとして読めない値: 見た実装は持たない。
    expect(deploymentHaltOf({ ...bare, cause: "implementation_malformed" })?.cause).toBe("implementation_malformed");
  });

  it("形の違う停止の行・崩れ方と値が合わない行を拒む", () => {
    const { observedImplementation: _o, ...withoutObserved } = halt;
    const bad: readonly Record<string, unknown>[] = [
      { ...halt, reason: "other" },
      { ...halt, cause: "rpc_error" },
      { ...halt, block: { number: "1" } },
      { ...halt, block: { number: "01", hash: block.hash } },
      { ...halt, expectedImplementation: "0x2Ce6311ddAE708829bc0784C967b7d77D19FD779" },
      // 違う、と言うのに同じ値・値が無い。
      { ...halt, observedImplementation: expectedImplementation },
      withoutObserved,
      { ...halt, cause: "implementation_malformed" },
      { ...halt, paymentId: DEPLOYMENT_ROW_ID },
      { ...halt, extra: 1 },
    ];
    for (const value of bad) expect(deploymentHaltOf(value), JSON.stringify(value)).toBeUndefined();
  });

  it("解除は、今効いている停止の行を指す時だけ受ける。通常の行では解けない", () => {
    expect(deploymentHaltReleaseOf(release)).toEqual(release);
    for (const value of [{ ...release, reason: " " }, { ...release, haltSeq: 0 }, { ...release, verifiedAt: undefined }, { ...release, extra: 1 }, { haltSeq: 7, reason: "x", expectedImplementation }]) {
      expect(deploymentHaltReleaseOf(value as Record<string, unknown>), JSON.stringify(value)).toBeUndefined();
    }
    const halted = applyDeploymentRow(DEPLOYMENT_NOT_HALTED, row(7, DEPLOYMENT_HALTED_EVENT, halt));
    expect(halted).toEqual({ halted: 7 });
    // 停止の中での 2 つ目の停止の行、違う行を指す解除、停止していない時の解除、注文の id の行、知らない名前の行。
    expect(applyDeploymentRow({ halted: 7 }, row(8, DEPLOYMENT_HALTED_EVENT, halt))).toBe("invalid");
    expect(applyDeploymentRow({ halted: 7 }, row(9, DEPLOYMENT_HALT_RELEASED_EVENT, { ...release, haltSeq: 6 }))).toBe("invalid");
    expect(applyDeploymentRow(DEPLOYMENT_NOT_HALTED, row(9, DEPLOYMENT_HALT_RELEASED_EVENT, release))).toBe("invalid");
    expect(applyDeploymentRow(DEPLOYMENT_NOT_HALTED, row(7, DEPLOYMENT_HALTED_EVENT, halt, "p-1"))).toBe("invalid");
    expect(applyDeploymentRow({ halted: 7 }, row(9, "source_settled", {}))).toBe("invalid");
    expect(applyDeploymentRow({ halted: 7 }, row(9, DEPLOYMENT_HALT_RELEASED_EVENT, release))).toEqual(DEPLOYMENT_NOT_HALTED);
    // 解いた後の、次の停止。
    expect(applyDeploymentRow(DEPLOYMENT_NOT_HALTED, row(12, DEPLOYMENT_HALTED_EVENT, halt))).toEqual({ halted: 12 });
  });
});

describe("外への見え方", () => {
  it("決済済みと言ってよいのは、`source_settled` があり、載り直しの途中でなく、失われていない時だけ", () => {
    const table: readonly [Partial<EvidenceOrderFacts>, string][] = [
      [{ pending: false, acknowledged: false, settled: false }, "not_settled"],
      [{ acknowledged: false, settled: false }, "unresolved"],
      // 受け付けただけ。
      [{ settled: false }, "unresolved"],
      [{}, "settled"],
      [{ displaced: true }, "unresolved"],
      [{ escalated: true }, "unresolved"],
      [{ reconciled: "finalized" }, "settled_finalized"],
      [{ escalated: true, reconciled: "finalized" }, "settled_finalized"],
      [{ reconciled: "unused_after_expiry" }, "settlement_lost"],
      [{ reconciled: "canceled" }, "settlement_lost"],
      [{ settled: false, reconciled: "unused_after_expiry" }, "not_settled"],
      [{ settled: false, reconciled: "canceled" }, "not_settled"],
      [{ settled: false, reconciled: "paid_finalized" }, "paid_not_issued"],
      [{ settled: false, acknowledged: false, rejected: true }, "not_settled"],
      [{ settled: false, pending: false, acknowledged: false, closed: true }, "not_settled"],
      [{ settled: false, closed: true, reconciled: "paid_finalized" }, "paid_not_issued"],
    ];
    for (const [over, disclosure] of table) expect(sourceDisclosureOf(facts(over)), JSON.stringify(over)).toBe(disclosure);
    expect(["not_settled", "unresolved", "settled", "settled_finalized", "settlement_lost", "paid_not_issued"].filter((d) => maySaySettled(d as never))).toEqual(["settled", "settled_finalized"]);
  });
});

describe("時間の模型（G0〜G3）", () => {
  const model: TimingModel = {
    acceptSeconds: 60,
    maxTimeoutSeconds: 120,
    issueGraceMs: 120_000,
    preSettleWorkMs: 10_000,
    settleWaitMs: 20_000,
    facilitatorDeadlineMs: 15_000,
    facilitatorTransportMarginMs: 2_000,
    budgetMs: 30_000,
    searchReserveMs: 8_000,
    recheckMs: 5_000,
    issueWriteReserveMs: 5_000,
    signReserveMs: 5_000,
    marginMs: 5_000,
    advertisedWaitMs: 90_000,
    proxyWaitMs: 170_000,
    drainMs: 300_000,
  };

  it("満たす組は違反なし", () => {
    expect(timingViolationsOf(model)).toEqual([]);
  });

  it("関係を 1 つずつ破ると、その群だけが出る", () => {
    expect(timingViolationsOf({ ...model, acceptSeconds: 14 })).toEqual(["G0"]);
    expect(timingViolationsOf({ ...model, maxTimeoutSeconds: 34 })).toEqual(["G1"]);
    expect(timingViolationsOf({ ...model, issueGraceMs: 64_999 })).toEqual(["G2"]);
    expect(timingViolationsOf({ ...model, searchReserveMs: 30_000 })).toEqual(["G2_search_reserve"]);
    expect(timingViolationsOf({ ...model, advertisedWaitMs: 79_999 })).toEqual(["G3_work"]);
    expect(timingViolationsOf({ ...model, proxyWaitMs: 89_999 })).toEqual(["G3_proxy"]);
    expect(timingViolationsOf({ ...model, drainMs: 169_999 })).toEqual(["G3_drain"]);
    expect(timingViolationsOf({ ...model, facilitatorDeadlineMs: 18_001 })).toEqual(["facilitator_deadline"]);
  });

  it("境の値はちょうどで通る", () => {
    expect(timingViolationsOf({ ...model, acceptSeconds: 15, maxTimeoutSeconds: 35, issueGraceMs: 65_000, advertisedWaitMs: 80_000, proxyWaitMs: 80_000, drainMs: 80_000, facilitatorDeadlineMs: 18_000 })).toEqual([]);
  });

  it("数でない・0 以下・小数は、関係を見る前に拒む", () => {
    expect(timingViolationsOf({ ...model, budgetMs: 0 })).toEqual(["not_a_duration"]);
    expect(timingViolationsOf({ ...model, budgetMs: 1.5 })).toEqual(["not_a_duration"]);
    expect(timingViolationsOf({ ...model, budgetMs: Number.NaN })).toEqual(["not_a_duration"]);
  });
});

describe("束縛の行の書式と同一性の鍵", () => {
  const bound = {
    network: "eip155:8453",
    asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    from: "0x1111111111111111111111111111111111111111",
    to: "0x2222222222222222222222222222222222222222",
    value: "103000",
    validAfter: "0",
    validBefore: "1797400000",
    nonce: `0x${"0a".repeat(32)}`,
  };

  it("10 進の文字列だけを受ける（先頭の 0・符号・小数・指数・数値を拒む）", () => {
    expect(decimalUintOf("0")).toBe(0n);
    expect(decimalUintOf("1797400000")).toBe(1797400000n);
    expect(decimalUintOf(((1n << 256n) - 1n).toString())).toBe((1n << 256n) - 1n);
    for (const value of ["", "01", "-1", "+1", "1.0", "1e3", " 1", "0x10", (1n << 256n).toString(), 1797400000, null, undefined]) expect(decimalUintOf(value), String(value)).toBeUndefined();
  });

  it("数値の境界への変換は、安全な整数に収まる時だけ（丸めない）", () => {
    expect(decimalSecondsToSafeNumber("1797400000")).toBe(1797400000);
    expect(decimalSecondsToSafeNumber(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
    expect(decimalSecondsToSafeNumber("9007199254740992")).toBeUndefined();
    expect(decimalSecondsToSafeNumber(1797400000)).toBeUndefined();
  });

  it("足した欄の形: 小文字の hex、10 進の文字列、`validAfter < validBefore`、額は 0 でない", () => {
    expect(boundAuthorizationOf({ ...bound, digest: "x", payer: bound.from })).toEqual(bound);
    const bad: readonly Record<string, unknown>[] = [
      { ...bound, from: "0x1111111111111111111111111111111111111111".replace("1", "A") },
      { ...bound, asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
      { ...bound, nonce: "0x0a" },
      { ...bound, nonce: bound.nonce.toUpperCase().replace("0X", "0x") },
      { ...bound, value: "0" },
      { ...bound, value: 103000 },
      { ...bound, validBefore: 1797400000 },
      { ...bound, validAfter: "1797400000" },
      { ...bound, network: "base" },
      (() => {
        const { to: _to, ...rest } = bound;
        return rest;
      })(),
    ];
    for (const value of bad) expect(boundAuthorizationOf(value), JSON.stringify(value)).toBeUndefined();
  });

  it("持ち主の索引の鍵と、予約の鍵は、取引の hash を含まない", () => {
    expect(authKeyOf(bound)).toBe(`eip3009|eip155:8453|${bound.asset}|${bound.from}|${bound.nonce}`);
    expect(issuanceReservationKeyOf(bound)).toBe(`x402-auth|eip155:8453|${bound.asset}|${bound.from}|${bound.nonce}`);
  });
});
