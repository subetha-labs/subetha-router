/**
 * 支払いの同一性（`docs/mainnet-public-i1-design.md` §2.5・§2.4、タスク P-T4c）: authorization の持ち主の索引、発行の予約の鍵、`created` の署名者、
 * 署名の前の記録（署名する文の全体と `signingDigest`）、発行の記録の `signingDigest`、署名者の入れ替え。
 *
 * - 行を作る側はまだ印のある行を書かないので、組み立てた行で確かめる（実際の道での確かめは P-T5b・P-T5d）。
 * - 決まりは印のある journal だけ。同じ場面を testnet の journal（印の無い journal）で通すと、今までどおり進むことも確かめる。
 */
import { getAddress, hashTypedData } from "viem";
import { afterEach, describe, expect, test } from "vitest";

import { markedSigningBoundaryOf } from "../../src/core/handover.js";
import { emptyMarkedLedger, markedIssuanceIdentityOf, outboundSignerOfCreated, reduceMarkedRow, type MarkedLedger, type MarkedOrder } from "../../src/core/mainnet-records.js";
import { IntentStore, OutboundSignerChangedError, markedIntentPatchOf } from "../../src/core/store.js";
import { eip3009SigningDigestOf } from "../../src/shared/eip3009.js";
import {
  CHAIN_ID,
  NET,
  NO_SIGNER,
  SIGNER,
  UPSTREAM,
  UPSTREAM_PAY_TO,
  USDC,
  appendAll,
  authKeyFor,
  authorizationPatch,
  boundPatch,
  bytesOf,
  createSigningKit,
  createWorkspace,
  fromOf,
  happyRow,
  happyTo,
  hex,
  inclusionOf,
  issueThroughBoundary,
  issuedPatch,
  loadLive,
  markedCreated,
  nonceOf,
  orderDigestOf,
  pid,
  r,
  recordsOf,
  replay,
  reservationKeyFor,
  signUpstream,
  txOf,
  violationAtLast,
  type Row,
} from "./mainnet-signing-helpers.js";

const workspace = createWorkspace();
afterEach(() => workspace.cleanup());

/** 注文 `n` が、注文 `owner` の authorization（同じ network・資産・`from`・nonce）を束縛しようとする行。 */
const bindSame = (n: number, owner: number): Row => r(n, "source_credential_bound", boundPatch(n, { from: fromOf(owner), payer: fromOf(owner), nonce: nonceOf(owner) }));

/** testnet の journal の `created`（印も署名者も無い、今の行）。 */
function testnetCreated(n: number): Record<string, unknown> {
  const patch = markedCreated(n);
  const { evidence: _mark, outboundSigner: _signer, ...handover } = patch["handover"] as Record<string, unknown>;
  return { ...patch, handover };
}

describe("authorization の持ち主の索引（設計 §2.5）", () => {
  test("same authorization two orders: 印のある journal は 2 つ目の束縛を拒む（再生でも、走っている間も 0 バイトで）。testnet の journal は今までどおり受ける", async () => {
    // 再生: 注文 1 が束縛した authorization を、注文 2 が束縛する行は受けない。
    expect(violationAtLast([...happyTo(1, "source_credential_bound"), happyRow(2, "created"), bindSame(2, 1)])).toBe("credential_conflict");
    // 走っている間: 1 バイトも書かず、状態も変えない。
    const { config, journal } = await workspace.fresh();
    const store = await loadLive(journal);
    await appendAll(store, [...happyTo(1, "source_credential_bound"), happyRow(2, "created")]);
    const before = bytesOf(config);
    await expect(store.append(pid(2), "source_credential_bound", bindSame(2, 1).patch)).rejects.toMatchObject({ violation: "credential_conflict" });
    expect(await store.bindMarkedCredential(pid(2), bindSame(2, 1).patch)).toBe("credential_conflict");
    expect(bytesOf(config)).toBe(before);
    expect(store.byPaymentId(pid(2))!.boundCredential).toBeUndefined();
    expect([...store.markedLedger!.authOwners]).toEqual([[authKeyFor(1), pid(1)]]);
    // 別の authorization（nonce が違う）なら束縛できる。
    expect(await store.bindMarkedCredential(pid(2), boundPatch(2))).toBe("bound");
    expect(new Map(store.markedLedger!.authOwners)).toEqual(new Map([[authKeyFor(1), pid(1)], [authKeyFor(2), pid(2)]]));
    // 対照: testnet の journal（印の無い journal）では、同じ場面が今までどおり進む。印のある journal と同じく、2 つの注文が**同じ authorization
    // （同じ払った者）を、別の credential（digest が違う）で**束縛する行で、どちらも受ける（testnet の行は authorization の欄を持たない）。
    const first = { digest: hex("digest-1"), payer: fromOf(1), validBefore: 1_800_000_100 };
    const second = { digest: hex("digest-2"), payer: fromOf(1), validBefore: 1_800_000_100 };
    expect(bindSame(2, 1).patch["digest"]).toBe(second.digest);
    expect(boundPatch(1)["digest"]).toBe(first.digest);
    const testnet = IntentStore.replayReadOnly(
      recordsOf([
        { paymentId: "t-1", event: "created", patch: testnetCreated(1) },
        { paymentId: "t-1", event: "source_credential_bound", patch: first },
        { paymentId: "t-2", event: "created", patch: testnetCreated(2) },
        { paymentId: "t-2", event: "source_credential_bound", patch: second },
      ]),
    );
    expect(testnet.marked).toBe(false);
    expect([testnet.byPaymentId("t-1")!.boundCredential, testnet.byPaymentId("t-2")!.boundCredential]).toEqual([first, second]);
  });

  test("索引の鍵は network・資産・from・nonce: どれか 1 つが違えば別の authorization", () => {
    const first = happyTo(1, "source_credential_bound");
    // nonce だけ・from だけが違う束縛は受ける（払った者は from と同じ）。
    expect(violationAtLast([...first, happyRow(2, "created"), r(2, "source_credential_bound", boundPatch(2, { nonce: nonceOf(1) }))])).toBeUndefined();
    expect(violationAtLast([...first, happyRow(2, "created"), r(2, "source_credential_bound", boundPatch(2, { from: fromOf(1), payer: fromOf(1) }))])).toBeUndefined();
    // 額・時刻・digest が違っても、同じ authorization（同じ from と nonce）は同じ鍵。
    expect(violationAtLast([...first, happyRow(2, "created"), r(2, "source_credential_bound", { ...bindSame(2, 1).patch, validBefore: "1800000999", digest: hex("another") })])).toBe("credential_conflict");
  });

  test("持ち主は注文が終わっても放さない（拒否で終わった注文の authorization を、別の注文に結び付け直さない）", () => {
    const ended = [...happyTo(1, "source_credential_bound"), r(1, "source_failed", { outcome: "not_sent", reason: "verify_failed" })];
    expect(violationAtLast([...ended, happyRow(2, "created"), bindSame(2, 1)])).toBe("credential_conflict");
    const closed = [...happyTo(1, "source_credential_bound"), r(1, "handover_closed", { reason: "expired_unsettled" })];
    expect(violationAtLast([...closed, happyRow(2, "created"), bindSame(2, 1)])).toBe("credential_conflict");
  });

  test("束縛の口は列の中で原子的に決める: 持ち主が無い → この注文、この注文 → 続き、別の注文 → 断る", async () => {
    const { config, journal } = await workspace.fresh();
    const store = await loadLive(journal);
    await appendAll(store, [happyRow(1, "created"), happyRow(2, "created")]);
    expect(await store.bindMarkedCredential(pid(1), boundPatch(1))).toBe("bound");
    const after = bytesOf(config);
    // この注文の同じ束縛（全ての欄と digest が同じ）は続き。何も書かない。
    expect(await store.bindMarkedCredential(pid(1), boundPatch(1))).toBe("continuation");
    // この注文の、違う credential（digest が違う・authorization の欄が違う・形が違う）は衝突。
    expect(await store.bindMarkedCredential(pid(1), boundPatch(1, { digest: hex("other") }))).toBe("credential_conflict");
    expect(await store.bindMarkedCredential(pid(1), boundPatch(1, { validBefore: "1800000101" }))).toBe("credential_conflict");
    expect(await store.bindMarkedCredential(pid(1), boundPatch(1, { nonce: nonceOf(7) }))).toBe("credential_conflict");
    expect(await store.bindMarkedCredential(pid(1), { digest: hex("digest-1") })).toBe("credential_conflict");
    // 続きは、書いてある行と全ての欄が同じ行だけ: 払った者が違う・払った者の欄が無い・足した欄がある行は衝突（authorization と digest が同じでも）。
    expect(await store.bindMarkedCredential(pid(1), boundPatch(1, { payer: fromOf(7) }))).toBe("credential_conflict");
    const { payer: _payer, ...withoutPayer } = boundPatch(1);
    expect(await store.bindMarkedCredential(pid(1), withoutPayer)).toBe("credential_conflict");
    expect(await store.bindMarkedCredential(pid(1), boundPatch(1, { extra: 1 }))).toBe("credential_conflict");
    // 値が `undefined` の足した欄も、足した欄。
    expect(await store.bindMarkedCredential(pid(1), { ...boundPatch(1), extra: undefined })).toBe("credential_conflict");
    expect(await store.bindMarkedCredential(pid(1), boundPatch(1, { value: "0103000" }))).toBe("credential_conflict");
    const { digest: _digest, ...withoutDigest } = boundPatch(1);
    expect(await store.bindMarkedCredential(pid(1), withoutDigest)).toBe("credential_conflict");
    // 鍵の順だけが違う同じ行は続き。
    expect(await store.bindMarkedCredential(pid(1), Object.fromEntries(Object.entries(boundPatch(1)).reverse()))).toBe("continuation");
    // 別の注文は断る。知らない注文・受けられない行（値の食い違い）は `unavailable`。
    expect(await store.bindMarkedCredential(pid(2), bindSame(2, 1).patch)).toBe("credential_conflict");
    expect(await store.bindMarkedCredential(pid(9), boundPatch(9))).toBe("unavailable");
    expect(await store.bindMarkedCredential(pid(2), boundPatch(2, { value: "1" }))).toBe("unavailable");
    expect(bytesOf(config)).toBe(after);
    // 書いた行は 1 つで、再生も同じ索引を作る。
    expect(journal.records.filter((record) => record.event === "source_credential_bound")).toHaveLength(1);
    expect(IntentStore.replayMarked(journal.records).markedLedger!.authOwners).toEqual(store.markedLedger!.authOwners);
  });

  test("concurrent orders: 同じ authorization を同時に束縛しようとした 2 つの注文は、ちょうど 1 つだけが持ち主になる", async () => {
    const { journal } = await workspace.fresh();
    const store = await loadLive(journal);
    await appendAll(store, [happyRow(1, "created"), happyRow(2, "created"), happyRow(3, "created")]);
    const shared = (n: number): Record<string, unknown> => boundPatch(n, { from: fromOf(1), payer: fromOf(1), nonce: nonceOf(1) });
    const outcomes = await Promise.all([store.bindMarkedCredential(pid(1), shared(1)), store.bindMarkedCredential(pid(2), shared(2)), store.bindMarkedCredential(pid(3), shared(3))]);
    expect(outcomes).toEqual(["bound", "credential_conflict", "credential_conflict"]);
    expect([...store.markedLedger!.authOwners]).toEqual([[authKeyFor(1), pid(1)]]);
    expect(journal.records.filter((record) => record.event === "source_credential_bound").map((record) => record.paymentId)).toEqual([pid(1)]);
  });
});

describe("`created` の署名者（`handover.outboundSigner`）", () => {
  test("必須で、正しいアドレス（小文字の hex、0 番地でない）だけを受ける", () => {
    expect(violationAtLast([r(1, "created", markedCreated(1))])).toBeUndefined();
    const bad: unknown[] = [NO_SIGNER, `0x${"A".repeat(40)}`, getAddress(SIGNER.replace(/9/g, "a")), SIGNER.replace("0x", "0X"), `0x${"0".repeat(40)}`, `${SIGNER}00`, SIGNER.slice(0, 41), 7, null, { address: SIGNER }, [SIGNER]];
    for (const signer of bad) expect(violationAtLast([r(1, "created", markedCreated(1, signer))]), `signer ${String(signer)}`).toBe("outbound_signer");
    expect(replay([r(1, "created", markedCreated(1))]).markedLedger!.orders.get(pid(1))!.outboundSigner).toBe(SIGNER);
  });

  test("store の元からの `created` の読み取りは、署名者の欄を渡されない（鍵の集合の検査はそのまま）。testnet の journal の行に署名者の欄があれば、今までどおり読めない注文", () => {
    const store = replay([r(1, "created", markedCreated(1))]);
    const intent = store.byPaymentId(pid(1))!;
    expect(intent.handoverInvalid).toBeUndefined();
    expect(intent.handover!.orderDigest).toBe(orderDigestOf(1));
    expect(Object.keys((markedIntentPatchOf("created", markedCreated(1))["handover"] as Record<string, unknown>)).sort()).toEqual(Object.keys(testnetCreated(1)["handover"] as Record<string, unknown>).sort());
    expect(outboundSignerOfCreated(markedCreated(1))).toBe(SIGNER);
    // testnet の journal: 知らない鍵（`outboundSigner`）のある `handover` 欄は、今までどおり読まない。
    const { evidence: _mark, ...withSigner } = markedCreated(1)["handover"] as Record<string, unknown>;
    const testnet = IntentStore.replayReadOnly(recordsOf([{ paymentId: "t-1", event: "created", patch: { ...markedCreated(1), handover: withSigner } }]));
    expect(testnet.byPaymentId("t-1")!.handoverInvalid).toBe(true);
  });
});

describe("発行の予約の鍵", () => {
  const displace = (n: number, k: number): Row => r(n, "source_displaced", { lost: inclusionOf(n, k) });
  const realias = (n: number, from: number, to: number): Row => r(n, "source_realiased", { inclusion: inclusionOf(n, to), previous: inclusionOf(n, from) });

  test("one signature across re-inclusion: 鍵は束縛の authorization から作り、載り直しで変わらない。同じ authorization の 2 つ目の予約は、取引の hash が違っても消費済み", async () => {
    // (a) 載り直しの前と後で、同じ鍵（取引の hash を含まない）。
    const settled = happyTo(1, "source_settled");
    const before = replay(settled).markedIssuanceIdentityFor(pid(1));
    const after = replay([...settled, displace(1, 0), realias(1, 0, 1)]).markedIssuanceIdentityFor(pid(1));
    expect(before).toBe(reservationKeyFor(1));
    expect(after).toBe(before);
    expect(after).not.toContain(txOf(1, 0));
    expect(after).not.toContain(txOf(1, 1));
    // 束縛の無い注文に鍵は無い。取引の hash で作った鍵の予約の行は受けない。
    expect(replay([happyRow(1, "created")]).markedIssuanceIdentityFor(pid(1))).toBeUndefined();
    expect(violationAtLast([...settled, r(1, "handover_issuance_reserved", { orderDigest: orderDigestOf(1), inboundIdentity: `x402|${NET}|${txOf(1, 0)}|${nonceOf(1)}` })])).toBe("value_mismatch");

    // (b) 持ち主の索引を通らずに 2 つの注文が同じ authorization を持った記録（手で組む: 索引とは別の守り）: 注文 1 が予約した後、別の取引の hash で
    // 決済した注文 2 の予約は、消費済みとして拒む（鍵が取引の hash から作られていれば、別の鍵になって通ってしまう）。
    const base = replay([...happyTo(1, "handover_issuance_reserved"), ...happyTo(2, "source_settled")]).markedLedger!;
    const first = base.orders.get(pid(1))!;
    const second: MarkedOrder = { ...base.orders.get(pid(2))!, bound: first.bound! };
    expect(second.alias!.txRef).not.toBe(first.alias!.txRef);
    const ledger: MarkedLedger = { ...base, orders: new Map([...base.orders, [pid(2), second]]) };
    const reserve = { seq: 99, paymentId: pid(2), event: "handover_issuance_reserved", patch: { orderDigest: orderDigestOf(2), inboundIdentity: markedIssuanceIdentityOf(second)! } };
    expect(reduceMarkedRow(ledger, reserve, { status: "source_settled", refundHeld: () => false })).toEqual({ ok: false, violation: "reservation_consumed" });
    // 消費した鍵は、再生の後も消費したまま。
    expect(base.consumed.has(reservationKeyFor(1))).toBe(true);
    expect(emptyMarkedLedger().consumed.size).toBe(0);

    // (c) 走っている間: 決済 → 外れ → 別の取引で載り直し → 発行。鍵の呼び出しは 1 回。もう一度発行の手順を呼んでも、鍵は呼ばれない。
    const kit = createSigningKit();
    const { journal } = await workspace.fresh();
    const store = await loadLive(journal, kit.address);
    await appendAll(store, [...happyTo(1, "source_settled", kit.address), displace(1, 0), realias(1, 0, 1)]);
    const issued = await issueThroughBoundary(store, 1, kit);
    expect(issued).toMatchObject({ reserved: "reserved", recorded: "recorded" });
    expect(kit.calls()).toBe(1);
    expect(journal.records.find((record) => record.event === "handover_issuance_reserved")!.patch["inboundIdentity"]).toBe(reservationKeyFor(1));
    expect((await issueThroughBoundary(store, 1, kit)).reserved).toBe("unavailable");
    expect(kit.calls()).toBe(1);
  });

  test("restart: 予約の後・署名の前の記録の後に再起動した注文は、もう署名しない（鍵の呼び出しは、再起動をまたいで多くても 1 回）", async () => {
    for (const last of ["handover_issuance_reserved", "handover_authorization"] as const) {
      const kit = createSigningKit();
      const { config, journal } = await workspace.fresh();
      const store = await loadLive(journal, kit.address);
      await appendAll(store, happyTo(1, last, kit.address));
      await journal.close();
      const reloaded = await loadLive(await workspace.open(config), kit.address);
      expect(reloaded.statusOf(pid(1))).toBe("unknown");
      const again = await issueThroughBoundary(reloaded, 1, kit);
      expect(again.reserved).toBe("unavailable");
      // 予約を飛ばして署名の口だけを呼んでも、署名の前の記録が書けないので鍵は呼ばれない。
      const boundary = markedSigningBoundaryOf(reloaded, pid(1));
      expect(await signUpstream(kit, { recordAuthorization: boundary.recordAuthorization, lastGuard: boundary.lastGuard })).toMatchObject({ ok: false, reason: "destination_authorization_unrecorded" });
      expect(kit.calls()).toBe(0);
    }
  });
});

describe("署名の前の記録（`handover_authorization`）: 署名する文の全体と `signingDigest`", () => {
  const prefix = happyTo(1, "handover_issuance_reserved");
  const withRow = (patch: Record<string, unknown>): Row[] => [...prefix, r(1, "handover_authorization", patch)];

  test("正しい行は受け、文と digest を注文の記録に持つ。digest は、viem で別に計算した EIP-712 の digest と同じ", () => {
    const patch = authorizationPatch(1);
    const store = replay(withRow(patch));
    const record = store.handoverSigningRecordOf(pid(1))!;
    expect(record).toEqual({
      seq: prefix.length + 1,
      network: NET,
      asset: USDC,
      statement: { domain: { name: "USD Coin", version: "2", chainId: CHAIN_ID, verifyingContract: USDC }, message: { from: SIGNER, to: UPSTREAM_PAY_TO, value: "100000", validAfter: "0", validBefore: "1800000200", nonce: `0x${hex("out-1")}` } },
      signingDigest: patch["signingDigest"],
    });
    // 独立の計算（EIP-55 の綴りのアドレスと、数値の chain id で）。
    const independent = hashTypedData({
      domain: { name: "USD Coin", version: "2", chainId: Number(CHAIN_ID), verifyingContract: getAddress(USDC) },
      types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
      primaryType: "TransferWithAuthorization",
      message: { from: getAddress(SIGNER), to: getAddress(UPSTREAM_PAY_TO), value: 100000n, validAfter: 0n, validBefore: 1800000200n, nonce: `0x${hex("out-1")}` },
    });
    expect(record.signingDigest).toBe(independent.toLowerCase());
    // 返金の事実（既存の 5 つの欄）は、行の同じ値から。
    expect(store.factsOf(pid(1)).authorizations).toEqual([{ network: NET, asset: USDC, from: SIGNER, nonce: `0x${hex("out-1")}`, validBefore: "1800000200", source: "handover_authorization" }]);
    expect(replay(prefix).handoverSigningRecordOf(pid(1))).toBeUndefined();
  });

  test("digest mismatch: `signingDigest` が、行の中の文から計算し直した値と違えば拒む", () => {
    expect(violationAtLast(withRow(authorizationPatch(1, { signingDigest: `0x${hex("other")}` })))).toBe("signing_digest");
    // 別の nonce の文の digest を付けた行（文と digest の組が合わない）。
    const other = authorizationPatch(1, { nonce: `0x${hex("substituted")}` })["signingDigest"];
    expect(violationAtLast(withRow(authorizationPatch(1, { signingDigest: other })))).toBe("signing_digest");
    // 大文字の digest（値は同じ）も、正準の形でないので同じとは読まない。
    const upper = (authorizationPatch(1)["signingDigest"] as string).toUpperCase().replace("0X", "0x");
    expect(violationAtLast(withRow(authorizationPatch(1, { signingDigest: upper })))).toBe("signing_digest");
  });

  test("欄の表は閉じていて、文の値は正準の形だけ（読み替えない）", () => {
    const base = authorizationPatch(1);
    for (const key of Object.keys(base)) {
      const { [key]: _dropped, ...rest } = base;
      expect(violationAtLast(withRow(rest)), `without ${key}`).toBe("fields");
    }
    expect(violationAtLast(withRow({ ...base, extra: 1 }))).toBe("fields");
    expect(violationAtLast(withRow({ ...base, domain: { ...(base["domain"] as object), salt: "0x00" } }))).toBe("fields");
    expect(violationAtLast(withRow({ ...base, domain: "USD Coin" }))).toBe("fields");
    for (const key of ["name", "version", "chainId", "verifyingContract"]) {
      const { [key]: _dropped, ...domain } = base["domain"] as Record<string, unknown>;
      expect(violationAtLast(withRow({ ...base, domain })), `domain without ${key}`).toBe("fields");
    }
    // 文字列でない値。
    for (const key of ["network", "asset", "from", "to", "value", "validAfter", "validBefore", "nonce", "signingDigest"]) expect(violationAtLast(withRow({ ...base, [key]: 7 })), `${key} as a number`).toBe("fields");
    for (const key of ["name", "version", "chainId", "verifyingContract"]) expect(violationAtLast(withRow({ ...base, domain: { ...(base["domain"] as object), [key]: 7 } })), `domain ${key} as a number`).toBe("fields");
    // 正準の形でない値（大文字を含むアドレス・nonce、先頭の 0・符号・16 進の数、範囲の外、空の名前）。
    const nonCanonical: Array<[Record<string, unknown>, Record<string, unknown>]> = [
      [{ from: getAddress(SIGNER.replace(/9/g, "a")) }, {}],
      [{ to: getAddress(UPSTREAM_PAY_TO.replace(/2/g, "b")) }, {}],
      [{ to: UPSTREAM_PAY_TO.slice(0, 40) }, {}],
      [{ nonce: `0x${hex("out-1").toUpperCase()}` }, {}],
      [{ nonce: `0x${hex("out-1").slice(2)}` }, {}],
      [{ value: "0100000" }, {}],
      [{ value: "+100000" }, {}],
      [{ value: "0x186a0" }, {}],
      [{ value: (1n << 256n).toString() }, {}],
      [{ validAfter: "00" }, {}],
      [{ validBefore: "1800000200.0" }, {}],
      [{}, { chainId: "08453" }],
      [{}, { verifyingContract: getAddress(USDC) }],
      [{}, { name: "" }],
      [{}, { version: "" }],
      [{}, { name: "a\nb" }],
    ];
    for (const [change, domain] of nonCanonical) expect(violationAtLast(withRow(authorizationPatch(1, change, domain))), JSON.stringify([change, domain])).toBe("fields");
    // 有効の範囲: validAfter < validBefore。
    expect(violationAtLast(withRow(authorizationPatch(1, { validAfter: "1800000200" })))).toBe("fields");
    expect(violationAtLast(withRow(authorizationPatch(1, { validAfter: "1800000201" })))).toBe("fields");
    expect(violationAtLast(withRow(authorizationPatch(1, { validAfter: "1800000199" })))).toBeUndefined();
  });

  test("この注文のもの: 注文の digest と、受信の authorization の鍵", () => {
    expect(violationAtLast(withRow(authorizationPatch(1, { orderDigest: orderDigestOf(2) })))).toBe("value_mismatch");
    expect(violationAtLast(withRow(authorizationPatch(1, { authKey: authKeyFor(2) })))).toBe("value_mismatch");
    // 予約の鍵の形（`x402-auth|…`）は、持ち主の索引の鍵（`eip3009|…`）ではない。
    expect(violationAtLast(withRow(authorizationPatch(1, { authKey: reservationKeyFor(1) })))).toBe("value_mismatch");
    expect(violationAtLast(withRow(authorizationPatch(1, { authKey: 7 })))).toBe("value_mismatch");
  });

  test("宛先・額・資産・domain は、記録した上流の offer と同じ（1 つの欄ごと）", () => {
    const other = `0x${"3".repeat(40)}`;
    const cases: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
      ["to", { to: other }, {}],
      ["value", { value: "100001" }, {}],
      ["asset（domain の contract も同じ値に変えた）", { asset: other }, { verifyingContract: other }],
      ["network（domain の chain id も同じ値に変えた）", { network: "eip155:84532" }, { chainId: "84532" }],
      ["domain の名前", {}, { name: "USDC" }],
      ["domain の版", {}, { version: "1" }],
      ["domain の contract が資産と違う", {}, { verifyingContract: other }],
      ["domain の chain id が network と違う", {}, { chainId: "1" }],
    ];
    for (const [name, change, domain] of cases) expect(violationAtLast(withRow(authorizationPatch(1, change, domain))), name).toBe("signing_message");
    // 上流の offer に名前・版が無い注文（domain を照らせない）と、アドレスの大文字・小文字だけが違う offer。
    const withoutName = { ...UPSTREAM, extra: { version: "2" } };
    const reserved = (upstream: Record<string, unknown>): Row[] => [r(1, "created", markedCreated(1, SIGNER, upstream)), ...prefix.slice(1)];
    expect(violationAtLast([...reserved(withoutName), r(1, "handover_authorization", authorizationPatch(1))])).toBe("signing_message");
    const withoutVersion = { ...UPSTREAM, extra: { name: "USD Coin" } };
    expect(violationAtLast([...reserved(withoutVersion), r(1, "handover_authorization", authorizationPatch(1))])).toBe("signing_message");
    const checksummed = { ...UPSTREAM, payTo: getAddress(UPSTREAM_PAY_TO.replace(/2/g, "b")) };
    expect(violationAtLast([...reserved(checksummed), r(1, "handover_authorization", authorizationPatch(1, { to: checksummed.payTo.toLowerCase() }))])).toBeUndefined();
  });

  test("署名者は、この注文の `created` の署名者（別の鍵の文は受けない）", () => {
    expect(violationAtLast(withRow(authorizationPatch(1, { from: fromOf(1) })))).toBe("signer_mismatch");
    expect(violationAtLast(withRow(authorizationPatch(1, { from: UPSTREAM_PAY_TO })))).toBe("signer_mismatch");
  });

  test("発行の記録（`handover_issued`）の `signingDigest` は、署名の前の記録の値と同じ。欄は今の 4 つと `signingDigest` だけ", () => {
    const authorized = happyTo(1, "handover_authorization");
    const digest = authorizationPatch(1)["signingDigest"];
    expect(violationAtLast([...authorized, r(1, "handover_issued", issuedPatch(digest))])).toBeUndefined();
    for (const wrong of [undefined, `0x${hex("other")}`, (digest as string).slice(2), 7, null]) expect(violationAtLast([...authorized, r(1, "handover_issued", issuedPatch(wrong))]), `digest ${String(wrong)}`).toBe("signing_digest");
    expect(violationAtLast([...authorized, r(1, "handover_issued", issuedPatch(digest, { headerValue: "x" }))])).toBe("fields");
    // 署名の前の記録を持たない注文（鎖の表とは別の守り: 手で組んだ記録）: digest の無い発行の行を「同じ」と読まない。
    const base = replay(authorized).markedLedger!;
    const { authorization: _dropped, ...withoutRecord } = base.orders.get(pid(1))!;
    const ledger: MarkedLedger = { ...base, orders: new Map([[pid(1), withoutRecord as MarkedOrder]]) };
    const context = { status: "source_settled" as const, refundHeld: () => false };
    expect(reduceMarkedRow(ledger, { seq: 99, paymentId: pid(1), event: "handover_issued", patch: issuedPatch(undefined) }, context)).toEqual({ ok: false, violation: "signing_digest" });
    expect(reduceMarkedRow(base, { seq: 99, paymentId: pid(1), event: "handover_issued", patch: issuedPatch(digest) }, context)).toMatchObject({ ok: true });
  });

  test("走っている間の発行の記録: 違う digest は、1 バイトも書かずに `unavailable`（成否不明にしない）", async () => {
    const { config, journal } = await workspace.fresh();
    const store = await loadLive(journal);
    await appendAll(store, happyTo(1, "handover_authorization"));
    const before = bytesOf(config);
    const issued = { headerName: "PAYMENT-SIGNATURE", headerSha256: "e".repeat(64), expiresAtMs: 1_800_000_200_000, storedBytes: 612 };
    expect(await store.recordHandoverIssued(pid(1), { ...issued, signingDigest: `0x${hex("other")}` })).toBe("unavailable");
    expect(await store.recordHandoverIssued(pid(1), issued)).toBe("unavailable");
    expect(bytesOf(config)).toBe(before);
    expect(store.statusOf(pid(1))).toBe("source_settled");
    expect(await store.recordHandoverIssued(pid(1), { ...issued, signingDigest: authorizationPatch(1)["signingDigest"] as string })).toBe("recorded");
    expect(journal.records.at(-1)!.patch).toEqual({ ...issued, signingDigest: authorizationPatch(1)["signingDigest"] });
  });
});

describe("署名者の入れ替え（設計の D-R5 の 3）", () => {
  const A = `0x${"a".repeat(40)}`;
  const B = `0x${"b".repeat(40)}`;

  test("取る時点は注文を作った時（`created` の欄）。rotation before promotion: 前の署名者で作った注文は昇格させない（1 バイトも書かない）", async () => {
    const { config, journal } = await workspace.fresh();
    const store = await loadLive(journal, B);
    const before = bytesOf(config);
    const refused = await store.append(pid(1), "created", markedCreated(1, A)).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refused).toBeInstanceOf(OutboundSignerChangedError);
    expect((refused as OutboundSignerChangedError).code).toBe("outbound_signer_changed");
    expect(bytesOf(config)).toBe(before);
    expect(store.byPaymentId(pid(1))).toBeUndefined();
    // 今の署名者で作った注文は昇格する。
    await store.append(pid(1), "created", markedCreated(1, B));
    expect(store.markedLedger!.orders.get(pid(1))!.outboundSigner).toBe(B);
  });

  test("今の設定の署名者を置いていない store は、署名者に結び付いた行を書かない。置けるのは 1 度だけ、小文字の hex のアドレスだけ", async () => {
    const { config, journal } = await workspace.fresh();
    const store = await loadLive(journal, null);
    const before = bytesOf(config);
    await expect(store.append(pid(1), "created", markedCreated(1, A))).rejects.toBeInstanceOf(OutboundSignerChangedError);
    expect(bytesOf(config)).toBe(before);
    for (const bad of [getAddress(A), A.toUpperCase().replace("0X", "0x"), A.slice(0, 41), `${A}0`, "", undefined as unknown as string]) expect(() => store.setLiveOutboundSigner(bad)).toThrow(/lowercase hex address/);
    store.setLiveOutboundSigner(A);
    expect(() => store.setLiveOutboundSigner(A)).toThrow(/already set/);
    expect(() => store.setLiveOutboundSigner(B)).toThrow(/already set/);
    await store.append(pid(1), "created", markedCreated(1, A));
    await expect(store.append(pid(2), "created", markedCreated(2, B))).rejects.toBeInstanceOf(OutboundSignerChangedError);
  });

  test("rotation after binding: 前の署名者に結び付いた注文は、決済の前（`source_pending`）で断る。前の署名者のままなら進む", async () => {
    const { config, journal } = await workspace.fresh();
    const first = await loadLive(journal, A);
    await appendAll(first, happyTo(1, "source_credential_bound", A));
    await journal.close();
    // 署名者を B に入れ替えて再起動: 束縛までの注文は `created` のまま残る。決済の始まりの行は書かない。
    const rotatedJournal = await workspace.open(config);
    const rotated = await loadLive(rotatedJournal, B);
    expect(rotated.statusOf(pid(1))).toBe("created");
    const before = bytesOf(config);
    await expect(rotated.append(pid(1), "source_pending", {})).rejects.toBeInstanceOf(OutboundSignerChangedError);
    expect(bytesOf(config)).toBe(before);
    expect(rotated.statusOf(pid(1))).toBe("created");
    // 終わらせる行（拒否）は書ける（決まりは、注文を作る行と決済の始まりの行だけ）。
    await rotatedJournal.close();
    // 対照: 同じ journal を前の署名者のままで開けば、決済に進める。
    const same = await loadLive(await workspace.open(config), A);
    // P-T5c のレビュー: 束縛の行があり決着の無い注文は回復の柵の (c)。見届けの観測が 1 度済むまで決済に進めない（ここでは観測が済んだものとする）。
    expect(same.openObservations).toEqual([pid(1)]);
    await same.runObservationRecovery(pid(1), async (kind) => kind === "witness");
    expect(same.recoveryPending).toBe(false);
    await same.append(pid(1), "source_pending", {});
    expect(same.statusOf(pid(1))).toBe("source_pending");
  });

  test("replay under the previous signer: 入れ替えた後も、前の署名者の注文の行はそのまま再生でき、返金の事実は前の署名者の authorization を持つ", async () => {
    const { config, journal } = await workspace.fresh();
    const first = await loadLive(journal, A);
    await appendAll(first, [...happyTo(1, "handover_issued", A), ...happyTo(2, "handover_authorization", A), ...happyTo(3, "source_credential_bound", A)]);
    await first.append(pid(3), "source_failed", { outcome: "not_sent", reason: "verify_failed" });
    await journal.close();
    const rotated = await loadLive(await workspace.open(config), B);
    expect([1, 2, 3].map((n) => rotated.statusOf(pid(n)))).toEqual(["credential_issued", "unknown", "source_failed"]);
    expect([1, 2, 3].map((n) => rotated.markedLedger!.orders.get(pid(n))!.outboundSigner)).toEqual([A, A, A]);
    // 返金の側が「前の署名者の authorization が使われたか」を確かめるための事実（署名者と nonce）は、再生で同じ値。
    for (const n of [1, 2]) expect(rotated.factsOf(pid(n)).authorizations).toEqual([{ network: NET, asset: USDC, from: A, nonce: `0x${hex(`out-${n}`)}`, validBefore: "1800000200", source: "handover_authorization" }]);
    expect(rotated.handoverSigningRecordOf(pid(2))!.statement.message.from).toBe(A);
    // 前の署名者の注文を終わらせる行・見届けの行は、入れ替えた後も書ける。新しい注文は、今の署名者で作る。
    await rotated.append(pid(1), "handover_credential_expired", {});
    await rotated.append(pid(4), "created", markedCreated(4, B));
    // 再生の検査は、今の設定の署名者を見ない（行だけから）。
    expect(() => replay(happyTo(1, "handover_issued", A))).not.toThrow();
  });
});

describe("digest の計算（`eip3009SigningDigestOf`）", () => {
  test("正準の形の文だけを計算する。形の違う文は `undefined`（読み替えない）", () => {
    const statement = { domain: { name: "USD Coin", version: "2", chainId: CHAIN_ID, verifyingContract: USDC }, message: { from: SIGNER, to: UPSTREAM_PAY_TO, value: "100000", validAfter: "0", validBefore: "1800000200", nonce: `0x${hex("out-1")}` } };
    expect(eip3009SigningDigestOf(statement)).toMatch(/^0x[0-9a-f]{64}$/);
    expect(eip3009SigningDigestOf({ ...statement, message: { ...statement.message, value: ((1n << 256n) - 1n).toString() } })).toMatch(/^0x[0-9a-f]{64}$/);
    expect(eip3009SigningDigestOf({ ...statement, message: { ...statement.message, value: (1n << 256n).toString() } })).toBeUndefined();
    expect(eip3009SigningDigestOf({ ...statement, message: { ...statement.message, from: getAddress(SIGNER.replace(/9/g, "a")) } })).toBeUndefined();
    expect(eip3009SigningDigestOf({ ...statement, domain: { ...statement.domain, chainId: 8453 as unknown as string } })).toBeUndefined();
    // 文字列でない値は、文字列に読み替えない（1 つの要素の配列は、正規表現の中で文字列になる）。欄ごと。
    const coerced = (value: string): string => [value] as unknown as string;
    for (const key of ["name", "version", "chainId", "verifyingContract"] as const) expect(eip3009SigningDigestOf({ ...statement, domain: { ...statement.domain, [key]: coerced(statement.domain[key]) } }), `domain.${key}`).toBeUndefined();
    for (const key of ["from", "to", "value", "validAfter", "validBefore", "nonce"] as const) expect(eip3009SigningDigestOf({ ...statement, message: { ...statement.message, [key]: coerced(statement.message[key]) } }), `message.${key}`).toBeUndefined();
    // chain id は、number で正確に表せる範囲だけ（鍵に渡す typed data は number で持つ）。
    expect(eip3009SigningDigestOf({ ...statement, domain: { ...statement.domain, chainId: String(Number.MAX_SAFE_INTEGER) } })).toMatch(/^0x[0-9a-f]{64}$/);
    expect(eip3009SigningDigestOf({ ...statement, domain: { ...statement.domain, chainId: (BigInt(Number.MAX_SAFE_INTEGER) + 1n).toString() } })).toBeUndefined();
    // 1 つの欄でも違えば、別の digest。
    const changed = [
      { ...statement, message: { ...statement.message, nonce: `0x${hex("out-2")}` } },
      { ...statement, message: { ...statement.message, validBefore: "1800000201" } },
      { ...statement, domain: { ...statement.domain, chainId: "1" } },
      { ...statement, domain: { ...statement.domain, name: "USDC" } },
    ];
    expect(new Set([statement, ...changed].map((each) => eip3009SigningDigestOf(each))).size).toBe(5);
  });
});
