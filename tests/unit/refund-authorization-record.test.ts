/**
 * 上流用の署名の記録（`docs/refund-design.md` §4、タスク T-3）: 署名器は、記録が書けた時だけ元の署名器を呼ぶ。
 * 署名器の境界（`createRebuildingSigner`）と、store の行（`destination_authorization`・`handover_authorization`）。
 */
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getAddress } from "viem";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { createRebuildingSigner, recordBeforeSigning, SigningRefusedError } from "../../src/adapters/outbound/x402-dynamic.js";
import { openJournal, type Journal } from "../../src/core/journal.js";
import { IntentStore } from "../../src/core/store.js";
import type { DestinationOffer, SentAuthorization } from "../../src/ports/outbound.js";

const NETWORK = "eip155:84532";
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const SIGNER = getAddress(`0x${"11".repeat(20)}`);
const PAY_TO = getAddress(`0x${"22".repeat(20)}`);
const NONCE = `0x${"AB".repeat(32)}`;
const NOW = 1_800_000_000_000;
const OFFER: DestinationOffer = { scheme: "exact", network: NETWORK, asset: ASSET, amount: "1000", payTo: PAY_TO, extra: { name: "USDC", version: "2" } };
const BEFORE = BigInt(NOW / 1000) + 300n;

type Typed = Parameters<ReturnType<typeof createRebuildingSigner>["signer"]["signTypedData"]>[0];

function typed(): Typed {
  return {
    domain: { name: "USDC", version: "2", chainId: 84532, verifyingContract: getAddress(ASSET) },
    types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] },
    primaryType: "TransferWithAuthorization",
    message: { from: SIGNER, to: PAY_TO, value: 1000n, validAfter: BigInt(NOW / 1000) - 60n, validBefore: BEFORE, nonce: NONCE },
  } as unknown as Typed;
}

function guardWith(extra: Partial<Parameters<typeof createRebuildingSigner>[0]>, order: string[], clock: { now: number } = { now: NOW }) {
  return createRebuildingSigner({
    signer: { address: SIGNER, signTypedData: async () => { order.push("sign"); return "0x00"; } } as never,
    destination: { network: NETWORK, asset: ASSET, tokenDomain: { name: "USDC", version: "2" } },
    offer: OFFER,
    now: () => clock.now,
    deadlineMs: NOW + 60_000,
    ...extra,
  });
}

describe("署名器: 記録 → 署名の順", () => {
  test("記録が書けた後にだけ元の署名器を呼ぶ。記録の値は公開の値だけ（nonce は小文字、validBefore は 10 進の秒）", async () => {
    const order: string[] = [];
    const seen: SentAuthorization[] = [];
    // 記録は時間がかかる（fsync）。署名はそれが終わるまで待つ。
    const guard = guardWith({ recordAuthorization: async (sent) => { await new Promise((done) => setTimeout(done, 5)); order.push("record"); seen.push(sent); return "recorded"; } }, order);
    guard.arm();
    await guard.signer.signTypedData(typed());
    expect(order).toEqual(["record", "sign"]);
    expect(seen).toEqual([{ network: NETWORK, asset: ASSET, from: SIGNER, nonce: NONCE.toLowerCase(), validBefore: BEFORE.toString() }]);
    expect(guard.signatures()).toBe(1);
  });

  test("記録が unavailable・例外なら署名しない", async () => {
    for (const record of [async () => "unavailable" as const, async () => { throw new Error("disk"); }, async () => "ok" as never]) {
      const order: string[] = [];
      const guard = guardWith({ recordAuthorization: record }, order);
      guard.arm();
      await expect(guard.signer.signTypedData(typed())).rejects.toMatchObject({ reason: "destination_authorization_unrecorded" });
      expect(order).toEqual([]);
      expect(guard.signatures()).toBe(0);
    }
  });

  test("必須なのに callback が無ければ署名しない。必須でなければ今までどおり署名する", async () => {
    const order: string[] = [];
    const required = guardWith({ requireAuthorizationRecord: true }, order);
    required.arm();
    await expect(required.signer.signTypedData(typed())).rejects.toBeInstanceOf(SigningRefusedError);
    expect(order).toEqual([]);
    const legacy = guardWith({}, order);
    legacy.arm();
    await legacy.signer.signTypedData(typed());
    expect(order).toEqual(["sign"]);
  });

  test("検査で落ちる typed data は記録もしない（記録は全ての検査の後）", async () => {
    const order: string[] = [];
    const guard = guardWith({ recordAuthorization: async () => { order.push("record"); return "recorded"; } }, order);
    const bad = typed();
    (bad.message as Record<string, unknown>)["value"] = 1001n;
    guard.arm();
    await expect(guard.signer.signTypedData(bad)).rejects.toMatchObject({ reason: "destination_signing_args_mismatch" });
    expect(order).toEqual([]);
  });

  test("記録の間に期限を過ぎたら署名しない（行は残る）", async () => {
    const order: string[] = [];
    const clock = { now: NOW };
    const guard = guardWith({ recordAuthorization: async () => { order.push("record"); clock.now = NOW + 60_000; return "recorded"; } }, order, clock);
    guard.arm();
    await expect(guard.signer.signTypedData(typed())).rejects.toMatchObject({ reason: "destination_deadline" });
    expect(order).toEqual(["record"]);
  });

  test("recordBeforeSigning の単体", async () => {
    const sent: SentAuthorization = { network: NETWORK, asset: ASSET, from: SIGNER, nonce: NONCE.toLowerCase(), validBefore: "1" };
    await expect(recordBeforeSigning({}, sent)).resolves.toBeUndefined();
    await expect(recordBeforeSigning({ requireAuthorizationRecord: true }, sent)).rejects.toBeInstanceOf(SigningRefusedError);
    await expect(recordBeforeSigning({ recordAuthorization: async () => "recorded" }, sent)).resolves.toBeUndefined();
    await expect(recordBeforeSigning({ recordAuthorization: async () => "unavailable" }, sent)).rejects.toBeInstanceOf(SigningRefusedError);
  });
});

describe("store の行", () => {
  let dir: string;
  const opened: Journal[] = [];
  const SENT: SentAuthorization = { network: NETWORK, asset: ASSET, from: SIGNER, nonce: NONCE, validBefore: "1800000300" };

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "refund-authz-"));
  });
  afterEach(async () => {
    for (const journal of opened.splice(0)) await journal.close();
    await rm(dir, { recursive: true, force: true });
  });
  async function load(): Promise<{ store: IntentStore; journal: Journal }> {
    const journal = await openJournal({ journalPath: path.join(dir, "journal.ndjson") });
    opened.push(journal);
    return { store: await IntentStore.load(journal), journal };
  }
  const created = { quoteId: "0xq-1", routeId: "r", principalId: "alice", requestId: "req-1", source: { amount: "1000", asset: "a", network: NETWORK, offer: {} }, destination: { quoted: "900", asset: ASSET, network: NETWORK } };

  test("destination_pending の購入にだけ書ける。値は公開の値だけで、署名の欄は無い", async () => {
    const { store, journal } = await load();
    await store.append("pay-1", "created", created);
    expect(await store.recordDestinationAuthorization("pay-1", SENT, 1)).toBe("unavailable");
    await store.append("pay-1", "source_pending", {});
    await store.append("pay-1", "source_settled", { txRef: `0x${"cd".repeat(32)}`, rv: 1 });
    expect(await store.recordDestinationAuthorization("pay-1", SENT, 1)).toBe("unavailable");
    await store.append("pay-1", "destination_pending", { attempt: 1 });
    expect(store.factsOf("pay-1")).toMatchObject({ reachedDestination: true, authorizations: [] });
    expect(await store.recordDestinationAuthorization("pay-1", SENT, 1)).toBe("recorded");
    const row = journal.records.at(-1)!;
    expect(row.event).toBe("destination_authorization");
    expect(row.patch).toEqual({ network: NETWORK, asset: ASSET, from: SIGNER, nonce: NONCE.toLowerCase(), validBefore: "1800000300", attempt: 1 });
    expect(store.factsOf("pay-1").authorizations).toEqual([{ network: NETWORK, asset: ASSET, from: SIGNER, nonce: NONCE.toLowerCase(), validBefore: "1800000300", source: "destination_authorization" }]);
    // 状態は変わらない。
    expect(store.byPaymentId("pay-1")?.status).toBe("destination_pending");
    expect(await store.recordDestinationAuthorization("nope", SENT, 1)).toBe("unavailable");
    // 今の試行と違う番号では書けない。
    expect(await store.recordDestinationAuthorization("pay-1", { ...SENT, nonce: `0x${"02".repeat(32)}` }, 2)).toBe("unavailable");
  });

  test("形の違う値は書かない", async () => {
    const { store, journal } = await load();
    await store.append("pay-1", "created", created);
    await store.append("pay-1", "source_pending", {});
    await store.append("pay-1", "source_settled", { txRef: "t", rv: 1 });
    await store.append("pay-1", "destination_pending", { attempt: 1 });
    const before = journal.records.length;
    for (const bad of [{ ...SENT, nonce: "0x12" }, { ...SENT, from: "someone" }, { ...SENT, asset: "usdc" }, { ...SENT, validBefore: "soon" }, { ...SENT, validBefore: "0" }, { ...SENT, network: "" }]) {
      expect(await store.recordDestinationAuthorization("pay-1", bad, 1)).toBe("unavailable");
    }
    expect(journal.records.length).toBe(before);
  });

  test("再起動で戻る。断られた送信の authorization（古い形）も事実に入る。同じ nonce は 1 つ", async () => {
    {
      const { store } = await load();
      await store.append("pay-1", "created", created);
      await store.append("pay-1", "source_pending", {});
      await store.append("pay-1", "source_settled", { txRef: "t", rv: 1 });
      await store.append("pay-1", "destination_pending", { attempt: 1 });
      await store.recordDestinationAuthorization("pay-1", SENT, 1);
      await store.append("pay-1", "dest_failed", { outcome: "rejected", reason: "destination_rejected", authorization: SENT });
      await store.append("pay-2", "created", { ...created, quoteId: "0xq-2", requestId: "req-2" });
      await store.append("pay-2", "source_pending", {});
      await store.append("pay-2", "source_settled", { txRef: "t2" });
      await store.append("pay-2", "destination_pending", { attempt: 1 });
      await store.append("pay-2", "dest_failed", { outcome: "rejected", reason: "destination_rejected", authorization: { ...SENT, nonce: `0x${"01".repeat(32)}` } });
    }
    for (const journal of opened.splice(0)) await journal.close();
    const { store } = await load();
    expect(store.factsOf("pay-1").authorizations.map((entry) => entry.source)).toEqual(["destination_authorization"]);
    expect(store.factsOf("pay-2")).toMatchObject({ rv: false, reachedDestination: true, authorizations: [{ nonce: `0x${"01".repeat(32)}`, source: "dest_failed" }] });
  });

  test("読めない署名の記録の行があれば起動しない", async () => {
    {
      const { store, journal } = await load();
      await store.append("pay-1", "created", created);
      await journal.append({ paymentId: "pay-1", event: "destination_authorization", patch: { network: NETWORK, asset: ASSET, from: SIGNER, nonce: "0x12", validBefore: "1" } });
    }
    for (const journal of opened.splice(0)) await journal.close();
    await expect(load()).rejects.toThrow("malformed destination_authorization row");
  });
});
