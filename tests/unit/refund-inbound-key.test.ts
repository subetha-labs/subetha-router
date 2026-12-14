/**
 * 受信の支払いの鍵と索引（`docs/refund-design.md` §2・§3.2、タスク T-1）。
 * 鍵は正規化した形だけ。store は記録した network と txRef から自分で導く。古い行（版の印なし）は読めて、印が無いと分かる。
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { claimPaymentIdOf, inboundKeyOf, isPayerShape, settledInboundKeyOf } from "../../src/core/inbound-key.js";
import { openJournal, type Journal } from "../../src/core/journal.js";
import { IntentStore } from "../../src/core/store.js";

const EVM = "eip155:84532";
const SOL = "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1";
const HASH = `0x${"ab".repeat(32)}`;
const SIG = "5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW";
const SOL_ADDRESS = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

describe("inboundKeyOf", () => {
  test("EVM: 大文字の hash も同じ鍵になる", () => {
    expect(inboundKeyOf(EVM, HASH)).toBe(`${EVM}|${HASH}`);
    expect(inboundKeyOf(EVM, HASH.toUpperCase().replace("0X", "0x"))).toBe(`${EVM}|${HASH}`);
  });

  test("EVM: 形の違う値は鍵なし", () => {
    for (const bad of ["", "0x", HASH.slice(0, -2), `${HASH}00`, HASH.replace("0x", ""), "0x" + "zz".repeat(32), SIG]) expect(inboundKeyOf(EVM, bad), bad).toBeUndefined();
  });

  test("settle の結果の鍵: EVM では `0x` の無い 64 桁の hex も同じ取引の同じ鍵。ほかは `inboundKeyOf` と同じ", () => {
    expect(settledInboundKeyOf(EVM, HASH)).toBe(`${EVM}|${HASH}`);
    expect(settledInboundKeyOf(EVM, HASH.replace("0x", ""))).toBe(`${EVM}|${HASH}`);
    expect(settledInboundKeyOf(EVM, HASH.replace("0x", "").toUpperCase())).toBe(`${EVM}|${HASH}`);
    for (const bad of ["", "0x", HASH.slice(0, -2), HASH.replace("0x", "").slice(2), "zz".repeat(32), 1, undefined]) expect(settledInboundKeyOf(EVM, bad), String(bad)).toBeUndefined();
    // Solana は変えない（署名は base58 のまま）。
    expect(settledInboundKeyOf(SOL, SIG)).toBe(inboundKeyOf(SOL, SIG));
    expect(settledInboundKeyOf(SOL, HASH.replace("0x", ""))).toBe(inboundKeyOf(SOL, HASH.replace("0x", "")));
  });

  test("Solana: 署名は大文字小文字を区別し、64 バイトに復号できる時だけ", () => {
    expect(inboundKeyOf(SOL, SIG)).toBe(`${SOL}|${SIG}`);
    expect(inboundKeyOf(SOL, SIG.toLowerCase())).not.toBe(`${SOL}|${SIG}`);
    for (const bad of ["", SOL_ADDRESS, HASH, `${SIG}1111`, SIG.replace("5", "0")]) expect(inboundKeyOf(SOL, bad), bad).toBeUndefined();
  });

  test("CAIP-2 でない network・文字列でない値は鍵なし", () => {
    for (const network of ["", "n", "base-sepolia", "eip155:", "eip155:0", "tempo:1", 84532, null, undefined]) expect(inboundKeyOf(network, HASH), String(network)).toBeUndefined();
    expect(inboundKeyOf(EVM, 1)).toBeUndefined();
    expect(inboundKeyOf(EVM, undefined)).toBeUndefined();
  });

  test("申告の paymentId", () => {
    expect(claimPaymentIdOf(`${EVM}|${HASH}`)).toBe(`claim:${EVM}|${HASH}`);
  });
});

describe("isPayerShape", () => {
  test("EVM のアドレスと Solana の公開鍵だけ", () => {
    expect(isPayerShape("0x" + "Ab".repeat(20))).toBe(true);
    expect(isPayerShape(SOL_ADDRESS)).toBe(true);
    for (const bad of ["", "0x" + "ab".repeat(19), "0x" + "ab".repeat(21), SIG, "not-an-address", 1, null, undefined, {}]) expect(isPayerShape(bad), String(bad)).toBe(false);
  });
});

describe("store の索引と事実", () => {
  let dir: string;
  const opened: Journal[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "refund-key-"));
  });
  afterEach(async () => {
    for (const journal of opened.splice(0)) await journal.close();
    await rm(dir, { recursive: true, force: true });
  });

  async function load(): Promise<IntentStore> {
    const journal = await openJournal({ journalPath: path.join(dir, "journal.ndjson") });
    opened.push(journal);
    return IntentStore.load(journal);
  }
  async function reopen(): Promise<IntentStore> {
    for (const journal of opened.splice(0)) await journal.close();
    return load();
  }
  function created(n: number, network: string): Record<string, unknown> {
    return { quoteId: `0xq-${n}`, routeId: "r", principalId: "alice", requestId: `req-${n}`, source: { amount: "1000", asset: "a", network, offer: {} }, destination: { quoted: "900", asset: "a", network } };
  }

  test("source_settled の行から鍵・版の印・返金先が決まり、再起動で戻る", async () => {
    const store = await load();
    await store.append("pay-1", "created", created(1, EVM));
    expect(store.factsOf("pay-1")).toEqual({ rv: false, reachedDestination: false, authorizations: [], handoverReserved: false, privateReserved: false });
    await store.append("pay-1", "source_pending", {});
    await store.append("pay-1", "source_settled", { txRef: HASH.toUpperCase().replace("0X", "0x"), payer: "0x" + "Cd".repeat(20), eventId: "ev-1", rv: 1 });
    const key = `${EVM}|${HASH}`;
    expect(store.factsOf("pay-1")).toMatchObject({ rv: true, inboundKey: key });
    expect(store.paymentsOfInbound(key)).toEqual(["pay-1"]);
    expect(store.byPaymentId("pay-1")?.source).toMatchObject({ payer: "0x" + "Cd".repeat(20), eventId: "ev-1" });

    await store.append("pay-2", "created", created(2, SOL));
    await store.append("pay-2", "source_pending", {});
    await store.append("pay-2", "source_settled", { txRef: SIG, payer: SOL_ADDRESS, rv: 2 });
    expect(store.byPaymentId("pay-2")?.source.payer).toBe(SOL_ADDRESS);
    expect(store.factsOf("pay-2")).toMatchObject({ rv: true, inboundKey: `${SOL}|${SIG}` });

    // 持ち主を確かめない版（rv: 1）が書いた Solana の返金先は読まない（委任の署名者かもしれない）。購入は「返金の記録のある版」のまま。
    const SIG_OLD = SIG.replace(/.$/, (last) => (last === "2" ? "3" : "2"));
    await store.append("pay-3", "created", created(3, SOL));
    await store.append("pay-3", "source_pending", {});
    await store.append("pay-3", "source_settled", { txRef: SIG_OLD, payer: SOL_ADDRESS, rv: 1 });
    expect(store.byPaymentId("pay-3")?.source.payer).toBeUndefined();
    expect(store.factsOf("pay-3").rv).toBe(true);

    const again = await reopen();
    expect(again.factsOf("pay-1")).toMatchObject({ rv: true, inboundKey: key });
    expect(again.paymentsOfInbound(key)).toEqual(["pay-1"]);
    expect(again.paymentsOfInbound(`${SOL}|${SIG}`)).toEqual(["pay-2"]);
    // 再起動の後も同じ: rv: 2 の Solana の返金先は読み、rv: 1 のものは読まない。
    expect(again.byPaymentId("pay-2")?.source.payer).toBe(SOL_ADDRESS);
    expect(again.byPaymentId("pay-3")?.source.payer).toBeUndefined();
    expect(again.factsOf("pay-3").rv).toBe(true);
  });

  test("同じ取引を参照する 2 つの購入は同じ鍵に入る（大文字小文字が違っても）", async () => {
    const store = await load();
    for (const [n, tx] of [[1, HASH], [2, HASH.toUpperCase().replace("0X", "0x")]] as const) {
      await store.append(`pay-${n}`, "created", created(n, EVM));
      await store.append(`pay-${n}`, "source_pending", {});
      await store.append(`pay-${n}`, "source_settled", { txRef: tx, rv: 1 });
    }
    expect([...store.paymentsOfInbound(`${EVM}|${HASH}`)].sort()).toEqual(["pay-1", "pay-2"]);
  });

  test("古い行（版の印なし）は読め、印が無い。形の違う返金先・txRef・network は落ちる", async () => {
    const store = await load();
    await store.append("pay-old", "created", created(1, EVM));
    await store.append("pay-old", "source_pending", {});
    await store.append("pay-old", "source_settled", { txRef: HASH });
    expect(store.factsOf("pay-old")).toMatchObject({ rv: false, inboundKey: `${EVM}|${HASH}` });
    expect(store.byPaymentId("pay-old")?.source).not.toHaveProperty("payer");

    await store.append("pay-bad", "created", created(2, EVM));
    await store.append("pay-bad", "source_pending", {});
    await store.append("pay-bad", "source_settled", { txRef: "mock-tx", payer: "someone", rv: "1" });
    expect(store.factsOf("pay-bad")).toEqual({ rv: false, reachedDestination: false, authorizations: [], handoverReserved: false, privateReserved: false });
    expect(store.byPaymentId("pay-bad")?.source).not.toHaveProperty("payer");
    expect(store.byPaymentId("pay-bad")?.source.txRef).toBe("mock-tx");

    await store.append("pay-net", "created", created(3, "n"));
    await store.append("pay-net", "source_pending", {});
    await store.append("pay-net", "source_settled", { txRef: HASH, rv: 1 });
    expect(store.factsOf("pay-net").inboundKey).toBeUndefined();
    expect(store.factsOf("pay-net").rv).toBe(true);
  });
});
