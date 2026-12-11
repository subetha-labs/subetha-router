/**
 * credential handover の再起動（`docs/credential-handover-design.md` §5.3・§5.6・§8・§10、タスク T-8。要件 AC-4・AC-6・AC-7・AC-12）。
 *
 * 実 `startRouter` の子を、core の停止点（`handoverHooksForTest`）で止めて SIGKILL し、**同じ journal・同じ保管のディレクトリ**で起動し直す。
 * 帰結は HTTP の口から、同じ注文の値で確かめる:
 * - `source_pending` の後・verify の後 → 受信レグ `unknown`（verify を送り直さない。settle もしない）
 * - `source_settled` の後 → `paid_no_credential`（未発行。settle をやり直さない）
 * - 発行の予約の後・保管に書いた後 → `unknown`（予約は消費済み。署名を返さない。残った保管のファイルは受付の前に消える）
 * - 発行の記録の後 → 同じ値だけで取り直せる（再署名しない）
 * - zUSDC: complete の報告は再起動の後にちょうど 1 回（release の後に止まった未発行 = `failed`、発行済み = `delivered`）
 * 受取先の付け替え（両方の向き）は起動しない。最後に、実行のディレクトリと記録の全体を canary で走査する。
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import https from "node:https";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader } from "@x402/core/http";
import { getAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import {
  ALICE,
  BOB,
  CHAIN_ID,
  HANDOVER_PAY_TO,
  NETWORK,
  STATIC_PAY_TO,
  STATIC_ROUTE,
  filesUnder,
  orderUrl,
  principalHeaders,
  removeHarnessDir,
  startHandoverHarness,
  type HandoverHarness,
  type Pay,
} from "../fixtures/handover-harness.js";
import { generateTestTls, type TlsMaterial } from "../fixtures/tls/generate.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const PAYS = ["usdc", "zusdc"] as const;
const UPSTREAM = "https://provider.test/v1/paid?symbol=RESTART";
const UPSTREAM_PATH = "/v1/paid?symbol=RESTART";
const AUTH_TYPES = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] } as const;
const freshOrder = (): string => randomBytes(32).toString("hex");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Accepted { scheme: string; network: string; asset: string; amount: string; payTo: string; maxTimeoutSeconds: number; extra: { name: string; version: string } }
interface Reply { readonly status: number; readonly headers: Headers; readonly text: string; readonly json: Record<string, unknown> }

let TLS: TlsMaterial;
let h: HandoverHarness;
/** 使った注文の値と、取り直した署名の値（最後の canary の走査の対象）。 */
const orders: string[] = [];
const issued: { paymentId: string; value: string }[] = [];

beforeAll(async () => {
  TLS = generateTestTls();
  // `dynamic`・`private` の設定の無い構成（実合成）。Router は試験ごとに起動する。
  h = await startHandoverHarness({ tls: TLS, skipRouter: true });
});
afterAll(async () => {
  await h?.stopAll();
  if (h !== undefined) removeHarnessDir(h);
  TLS?.cleanup();
});

async function waitFor(condition: () => Promise<boolean> | boolean, label: string, ms = 20_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await condition()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function get(url: string, headers: Record<string, string>): Promise<Reply> {
  const response = await fetch(url, { headers: { ...headers, connection: "close" } });
  const text = await response.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    json = {};
  }
  return { status: response.status, headers: response.headers, text, json };
}
const noChallenge = (reply: Reply): void => {
  expect(reply.status).not.toBe(402);
  expect(reply.headers.get("payment-required")).toBeNull();
  expect(reply.json).not.toHaveProperty("accepts");
  expect(reply.json).not.toHaveProperty("header");
};

/** 標準クライアントと同じ形の credential（本物の EIP-3009 の署名、`validBefore` = 今 + `maxTimeoutSeconds`、乱数の nonce）。 */
async function credentialFor(accepted: Accepted, account = privateKeyToAccount(generatePrivateKey())): Promise<{ header: string; validBefore: number; payer: string }> {
  const validBefore = Math.floor(Date.now() / 1000) + Math.min(accepted.maxTimeoutSeconds, 100);
  const authorization = { from: account.address, to: getAddress(accepted.payTo), value: accepted.amount, validAfter: "0", validBefore: String(validBefore), nonce: `0x${randomBytes(32).toString("hex")}` };
  const signature = await account.signTypedData({
    domain: { name: accepted.extra.name, version: accepted.extra.version, chainId: CHAIN_ID, verifyingContract: getAddress(accepted.asset) },
    types: AUTH_TYPES,
    primaryType: "TransferWithAuthorization",
    message: { from: account.address, to: getAddress(accepted.payTo), value: BigInt(accepted.amount), validAfter: 0n, validBefore: BigInt(validBefore), nonce: authorization.nonce as Hex },
  });
  return { header: Buffer.from(JSON.stringify({ x402Version: 2, accepted, payload: { authorization, signature } }), "utf8").toString("base64"), validBefore, payer: account.address };
}

const rowsOf = (paymentId: string) => h.journal().filter((row) => row.paymentId === paymentId);
const eventsOf = (paymentId: string): string[] => rowsOf(paymentId).map((row) => row.event);
const vaultFiles = (): string[] => (existsSync(h.vaultDir) ? readdirSync(h.vaultDir).sort() : []);
/** zUSDC の注文の、Coordinator の呼び出しの数。 */
async function coordinatorOrder(paymentId: string): Promise<Record<string, number>> {
  const created = rowsOf(paymentId).find((row) => row.event === "created")!;
  const orderId = String((created.patch["source"] as { offer: { extra: { challengeNonce: string } } }).offer.extra.challengeNonce);
  return (await h.coordinatorCalls()).byOrder[orderId] ?? {};
}

interface Stopped {
  readonly pay: Pay;
  readonly order: string;
  readonly url: string;
  readonly accepted: Accepted;
  readonly credential: { header: string; validBefore: number; payer: string };
  readonly paymentId: string;
  /** 止まった時点（SIGKILL の直前）の外への呼び出しの数と、保管のファイル。 */
  readonly atStop: Awaited<ReturnType<HandoverHarness["externalCalls"]>>;
  readonly filesAtStop: string[];
  /** 止めた実行の Router の送信鍵。 */
  readonly signerAtStop: string;
}

/**
 * 停止点つきで起動 → 新しい注文の値で 402 → 本物の credential を出す → 停止点の合図を待つ → SIGKILL。再起動はしない（呼び出し側が、必要なら細工の後に行う）。
 */
async function stopAt(pay: Pay, point: string): Promise<Stopped> {
  await h.startRouter({ stopAt: point });
  const order = freshOrder();
  orders.push(order);
  const url = orderUrl(h, pay, order, UPSTREAM);
  const opened = await get(url, principalHeaders(ALICE));
  expect([point, opened.status]).toEqual([point, 402]);
  const accepted = (decodePaymentRequiredHeader(opened.headers.get("payment-required")!) as unknown as { accepts: Accepted[] }).accepts[0]!;
  const credential = await credentialFor(accepted);
  const hanging = get(url, { ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": credential.header }).then(
    (reply) => reply.status,
    () => undefined,
  );
  await waitFor(() => existsSync(h.signalPath), `stop point ${point}`);
  const signal = JSON.parse(readFileSync(h.signalPath, "utf8")) as { point: string; paymentId: string };
  expect(signal.point).toBe(point);
  const atStop = await h.externalCalls();
  const filesAtStop = vaultFiles();
  const signerAtStop = h.signer;
  await h.killRouter();
  // 応答のバイトは出ていない（接続が切れただけ）。
  expect(await hanging).toBeUndefined();
  rmSync(h.signalPath);
  return {
    pay,
    order,
    // port は起動のたびに変わる: URL は今の Router のものを毎回組む。
    get url(): string {
      return orderUrl(h, pay, order, UPSTREAM);
    },
    accepted,
    credential,
    paymentId: signal.paymentId,
    atStop,
    filesAtStop,
    signerAtStop,
  };
}

/** 再起動の後の共通の確かめ: 違う credential は 409 `credential_conflict` で、外へ送られない。 */
async function conflictStays(stopped: Stopped): Promise<void> {
  const before = await h.externalCalls();
  const other = await get(stopped.url, { ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": (await credentialFor(stopped.accepted)).header });
  expect([other.status, other.json["error"]]).toEqual([409, "credential_conflict"]);
  noChallenge(other);
  expect(await h.externalCalls()).toEqual(before);
}

/** 受け取ったヘッダを付けた通常の HTTP 要求を上流の Provider に送る（Router を通らない）。 */
function requestProvider(header: { name: string; value: string }): Promise<{ status: number; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const request = https.request(
      { host: "127.0.0.1", port: h.provider.port, servername: "provider.test", ca: TLS.ca, method: "GET", path: UPSTREAM_PATH, agent: false, headers: { host: "provider.test", [header.name]: header.value } },
      (response) => {
        response.resume();
        response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers }));
      },
    );
    request.on("error", reject);
    request.end();
  });
}

describe.each(PAYS)("再起動の照合（%s。実合成、`dynamic`・`private` なし）", (pay) => {
  test.each(["purchase_after_source_pending", "purchase_after_verify"] as const)("%s で止まる: 再起動の後は受信レグ `unknown`（409 `payment_unresolved`）。verify を送り直さず、settle もしない", async (point) => {
    const baseline = await h.externalCalls();
    const s = await stopAt(pay, point);
    // 止まった時点: `source_pending` の後は verify を送っていない。verify の後は 1 回だけ送っている。settle はどちらも 0。
    const verifySent = point === "purchase_after_verify" ? 1 : 0;
    if (pay === "usdc") expect([s.atStop.verify - baseline.verify, s.atStop.settle - baseline.settle]).toEqual([verifySent, 0]);
    expect(eventsOf(s.paymentId)).toEqual(["created", "source_credential_bound", "source_pending"]);
    await h.startRouter();
    // 受付が開いた時点で、照合は済んでいる（journal に帰結の行がある）。
    expect(rowsOf(s.paymentId).at(-1)).toMatchObject({ event: "unknown", patch: { reason: "interrupted_at_restart" } });
    if (pay === "zusdc") expect([(await coordinatorOrder(s.paymentId))["verify"] ?? 0, (await coordinatorOrder(s.paymentId))["submit"] ?? 0]).toEqual([verifySent, 0]);
    const afterBoot = await h.externalCalls();

    // 同じ credential の再送・支払いの無い GET: 今の状態（未確定）。challenge は無い。開示は結び付いた credential の `validBefore`。
    for (const headers of [{ ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": s.credential.header }, principalHeaders(ALICE)]) {
      const reply = await get(s.url, headers);
      expect([reply.status, reply.json["error"], reply.json["paymentId"], reply.json["status"]]).toEqual([409, "payment_unresolved", s.paymentId, "unknown"]);
      noChallenge(reply);
      expect(reply.json["mayStillSettleUntil"]).toBe(s.credential.validBefore);
      expect(reply.json["legs"]).toEqual({ source: "unresolved", issuance: "none" });
      expect(reply.headers.get("payment-response")).toBeNull();
    }
    await conflictStays(s);
    // verify は送り直されず、settle も上流の読み取りも起きていない（再起動の後の外への呼び出しは 0 回）。
    const after = await h.externalCalls();
    expect([after.verify, after.settle, after.challenges, after.payments]).toEqual([afterBoot.verify, afterBoot.settle, afterBoot.challenges, afterBoot.payments]);
    if (pay === "usdc") expect([after.verify - baseline.verify, after.settle - baseline.settle]).toEqual([verifySent, 0]);
    else expect([(await coordinatorOrder(s.paymentId))["verify"] ?? 0, (await coordinatorOrder(s.paymentId))["submit"] ?? 0, (await coordinatorOrder(s.paymentId))["release"] ?? 0]).toEqual([verifySent, 0, 0]);
    expect(eventsOf(s.paymentId)).toEqual(["created", "source_credential_bound", "source_pending", "unknown"]);
    expect(vaultFiles()).toEqual(s.filesAtStop);
    // 別の principal・別の値では読めない（その値の新しい注文の 402 か、固定の 404）。
    const asBob = await get(s.url, { ...principalHeaders(BOB), "PAYMENT-SIGNATURE": s.credential.header });
    expect([asBob.status, asBob.text]).toEqual([404, JSON.stringify({ error: "not_found" })]);
  });

  test("`source_settled` の後で止まる: 再起動の後は 409 `paid_no_credential`（支払いは成立・未発行）。settle をやり直さず、発行もしない", async () => {
    const baseline = await h.externalCalls();
    const s = await stopAt(pay, "purchase_after_settle");
    expect(eventsOf(s.paymentId)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_settled"]);
    if (pay === "usdc") expect([s.atStop.verify - baseline.verify, s.atStop.settle - baseline.settle]).toEqual([1, 1]);
    await h.startRouter();
    expect(rowsOf(s.paymentId).at(-1)).toMatchObject({ event: "paid_undelivered", patch: { outcome: "not_sent", reason: "interrupted_at_restart" } });
    const afterBoot = await h.externalCalls();
    const txRef = String(rowsOf(s.paymentId).find((row) => row.event === "source_settled")!.patch["txRef"]);
    for (const headers of [{ ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": s.credential.header }, principalHeaders(ALICE)]) {
      const reply = await get(s.url, headers);
      expect([reply.status, reply.json["error"], reply.json["paymentId"], reply.json["terminalReason"]]).toEqual([409, "paid_no_credential", s.paymentId, "interrupted_at_restart"]);
      noChallenge(reply);
      expect(reply.json["legs"]).toEqual({ source: "settled", issuance: "none" });
      // 受信は成立している: 領収が付き、「まだ払われ得る」は言わない。
      expect(decodePaymentResponseHeader(reply.headers.get("payment-response")!)).toMatchObject({ success: true, transaction: txRef, network: NETWORK, payer: s.credential.payer });
    }
    await conflictStays(s);
    const after = await h.externalCalls();
    expect([after.verify, after.settle, after.challenges, after.payments]).toEqual([afterBoot.verify, afterBoot.settle, afterBoot.challenges, afterBoot.payments]);
    if (pay === "usdc") expect([after.verify - baseline.verify, after.settle - baseline.settle]).toEqual([1, 1]);
    else expect(await coordinatorOrder(s.paymentId)).toMatchObject({ verify: 1, submit: 1 });
    // release の前に止まった zUSDC は release も complete も送らない（release の行が無い）。
    if (pay === "zusdc") expect([(await coordinatorOrder(s.paymentId))["release"] ?? 0, (await coordinatorOrder(s.paymentId))["complete"] ?? 0]).toEqual([0, 0]);
    expect(eventsOf(s.paymentId)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_settled", "paid_undelivered"]);
    expect(vaultFiles()).toEqual(s.filesAtStop);
  });

  test.each(["issue_after_reservation", "issue_after_vault_put"] as const)("%s で止まる: 再起動の後は `unknown`（予約は消費済み・署名を返さない）。残った保管のファイルは、受付が開く前に消えている", async (point) => {
    const s = await stopAt(pay, point);
    const settledRows = ["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_settled", ...(pay === "zusdc" ? ["source_released"] : []), "handover_issuance_reserved", ...(point === "issue_after_vault_put" ? ["handover_authorization"] : [])];
    expect(eventsOf(s.paymentId)).toEqual(settledRows);
    // 保管に書いた後で止まった場合だけ、発行の記録の無いファイルが残っている。
    const own = `${s.paymentId}.json`;
    const filesBefore = vaultFiles();
    expect(filesBefore.includes(own)).toBe(point === "issue_after_vault_put");
    // 購入の無いファイルと、書きかけの一時ファイルも置く（中断の残り）。
    const orphan = `${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}.json`;
    const temp = `${s.paymentId}.tmp-${"ab".repeat(8)}`;
    writeFileSync(path.join(h.vaultDir, orphan), JSON.stringify({ headerName: "PAYMENT-SIGNATURE", headerValue: "orphan", expiresAtMs: Date.now() + 60_000 }), { mode: 0o600 });
    writeFileSync(path.join(h.vaultDir, temp), "partial", { mode: 0o600 });

    await h.startRouter();
    // listen した時点（最初の要求の前）で、照合は済んでいる: 帰結の行があり、残すべきでないファイルは全て消えている。
    expect(rowsOf(s.paymentId).at(-1)).toMatchObject({ event: "unknown", patch: { outcome: "unknown", reason: "interrupted_after_reservation" } });
    expect(vaultFiles()).toEqual(filesBefore.filter((file) => file !== own));
    const afterBoot = await h.externalCalls();
    for (const headers of [{ ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": s.credential.header }, principalHeaders(ALICE)]) {
      const reply = await get(s.url, headers);
      expect([reply.status, reply.json["error"], reply.json["paymentId"], reply.json["status"], reply.json["terminalReason"]]).toEqual([409, "paid_no_credential", s.paymentId, "unknown", "interrupted_after_reservation"]);
      noChallenge(reply);
      expect(reply.json["legs"]).toEqual({ source: "settled", issuance: "reserved" });
      expect(reply.headers.get("payment-response")).not.toBeNull();
    }
    await conflictStays(s);
    // 再 settle・上流の読み取り・発行は起きていない（発行の記録の行も保管のファイルも無い）。zUSDC の complete は `unknown` では送らない。
    const after = await h.externalCalls();
    expect([after.verify, after.settle, after.challenges, after.payments]).toEqual([afterBoot.verify, afterBoot.settle, afterBoot.challenges, afterBoot.payments]);
    expect(eventsOf(s.paymentId)).toEqual([...settledRows, "unknown"]);
    expect(vaultFiles().includes(own)).toBe(false);
    if (pay === "zusdc") expect(await coordinatorOrder(s.paymentId)).toMatchObject({ submit: 1, release: 1 });
    if (pay === "zusdc") expect((await coordinatorOrder(s.paymentId))["complete"] ?? 0).toBe(0);
  });

  test("発行の記録の後で止まる（200 は届いていない）: 再起動の後、同じ注文の値だけで同じ署名を取り直せる。再署名も再 settle もしない", async () => {
    const s = await stopAt(pay, "issue_after_recorded");
    const issuedRows = ["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_settled", ...(pay === "zusdc" ? ["source_released"] : []), "handover_issuance_reserved", "handover_authorization", "handover_issued"];
    expect(eventsOf(s.paymentId)).toEqual(issuedRows);
    const own = `${s.paymentId}.json`;
    expect(s.filesAtStop).toContain(own);
    const storedBefore = readFileSync(path.join(h.vaultDir, own), "utf8");
    expect(statSync(path.join(h.vaultDir, own)).mode & 0o777).toBe(0o600);
    expect(statSync(h.vaultDir).mode & 0o777).toBe(0o700);

    await h.startRouter();
    const afterBoot = await h.externalCalls();
    // 支払いの無い GET（同じ値）: 200 と署名。値は発行の記録の sha256 と一致する（止まる前に作られた値そのもの）。
    const again = await get(s.url, principalHeaders(ALICE));
    expect([again.status, again.json["paymentId"], again.json["status"]]).toEqual([200, s.paymentId, "credential_issued"]);
    expect(again.headers.get("payment-required")).toBeNull();
    const header = again.json["header"] as { name: string; value: string };
    issued.push({ paymentId: s.paymentId, value: header.value });
    const issuedRow = rowsOf(s.paymentId).find((row) => row.event === "handover_issued")!;
    expect(issuedRow.patch).toMatchObject({ headerName: header.name, headerSha256: createHash("sha256").update(header.value, "utf8").digest("hex"), expiresAtMs: again.json["expiresAt"] });
    // 同じ credential の再送も同じ値。違う credential は 409。
    const resent = await get(s.url, { ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": s.credential.header });
    expect([resent.status, (resent.json["header"] as { value: string }).value]).toEqual([200, header.value]);
    const other = await get(s.url, { ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": (await credentialFor(s.accepted)).header });
    expect([other.status, other.json["error"]]).toEqual([409, "credential_conflict"]);
    // 別の principal・別の値・識別子だけでは読めない。
    const asBob = await get(s.url, { ...principalHeaders(BOB), "PAYMENT-SIGNATURE": s.credential.header });
    expect(asBob.status).toBe(404);
    const statusUrl = `${h.router.baseUrl}/v1/purchases/${s.paymentId}`;
    expect((await get(statusUrl, { ...principalHeaders(ALICE), "x-router-owner-key": s.order })).status).toBe(200);
    for (const headers of [principalHeaders(ALICE), { ...principalHeaders(ALICE), "x-router-owner-key": freshOrder() }, { ...principalHeaders(BOB), "x-router-owner-key": s.order }]) expect((await get(statusUrl, headers)).status).toBe(404);

    // 再署名・再 settle・上流の読み取りは起きていない: 保管のファイルは止まる前と byte 単位で同じ、発行の行は 1 つずつ。
    const after = await h.externalCalls();
    expect([after.verify, after.settle, after.challenges, after.payments]).toEqual([afterBoot.verify, afterBoot.settle, afterBoot.challenges, afterBoot.payments]);
    expect(readFileSync(path.join(h.vaultDir, own), "utf8")).toBe(storedBefore);
    expect(eventsOf(s.paymentId).filter((event) => event !== "source_completed")).toEqual(issuedRows);

    // 取り直した署名で上流が通る。署名者は**発行した実行**の Router の送信鍵（再起動の後の鍵で作り直していない）。
    const paid = await requestProvider(header);
    expect(paid.status).toBe(200);
    const payer = String((decodePaymentResponseHeader(String(paid.headers["payment-response"])) as unknown as { payer: string }).payer);
    expect(getAddress(payer)).toBe(getAddress(s.signerAtStop));
    expect(getAddress(h.signer)).not.toBe(getAddress(s.signerAtStop));

    if (pay === "zusdc") {
      // complete（`delivered`）は止まる前には送られておらず、再起動の掃き出しがちょうど 1 回送る。
      await waitFor(async () => ((await coordinatorOrder(s.paymentId))["complete"] ?? 0) >= 1 && eventsOf(s.paymentId).includes("source_completed"), "complete report after restart");
      await sleep(300);
      expect((await coordinatorOrder(s.paymentId))["complete"]).toBe(1);
      expect(rowsOf(s.paymentId).filter((row) => row.event === "source_completed" || row.event === "source_complete_unreported").map((row) => [row.event, row.patch["outcome"]])).toEqual([["source_completed", "delivered"]]);
    }
  });
});

describe("zUSDC: complete の報告は 1 つの口だけが行う（`docs/credential-handover-design.md` §5.6）", () => {
  test("release の後・発行の前で止まる: 再起動の後は未発行（`paid_no_credential`）で、Coordinator への complete（`failed`）はちょうど 1 回", async () => {
    const s = await stopAt("zusdc", "issue_after_release");
    expect(eventsOf(s.paymentId)).toEqual(["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_settled", "source_released"]);
    expect((await coordinatorOrder(s.paymentId))["complete"] ?? 0).toBe(0);
    await h.startRouter();
    expect(rowsOf(s.paymentId).find((row) => row.event === "paid_undelivered")).toMatchObject({ patch: { outcome: "not_sent", reason: "interrupted_at_restart" } });
    // 起動時の掃き出し（この口の core のもの）が `failed` を報告する。core の掃き出しは、この口の購入を報告しない。
    await waitFor(async () => ((await coordinatorOrder(s.paymentId))["complete"] ?? 0) >= 1 && eventsOf(s.paymentId).includes("source_completed"), "complete report after restart");
    await sleep(500);
    expect(await coordinatorOrder(s.paymentId)).toMatchObject({ release: 1, complete: 1 });
    expect(rowsOf(s.paymentId).filter((row) => row.event === "source_completed" || row.event === "source_complete_unreported").map((row) => [row.event, row.patch["outcome"]])).toEqual([["source_completed", "failed"]]);
    const reply = await get(s.url, principalHeaders(ALICE));
    expect([reply.status, reply.json["error"], reply.json["terminalReason"]]).toEqual([409, "paid_no_credential", "interrupted_at_restart"]);
    noChallenge(reply);
    // もう一度起動しても、報告は増えない。
    await h.startRouter();
    await sleep(500);
    expect((await coordinatorOrder(s.paymentId))["complete"]).toBe(1);
    expect(eventsOf(s.paymentId).filter((event) => event === "source_completed")).toHaveLength(1);
  });
});

describe("受取先の付け替え（設計 §5.3: 設定の変更をまたぐ分離）", () => {
  test("この口の受取先だったアドレスを既存の入口に・既存の入口で購入のあるアドレスをこの口に付け替えると、起動しない（何も書かない）。元の設定なら起動する", async () => {
    // 実行 1: この口の受取先は起動時に登録済み。既存の入口（静的 route）に quote を 1 件作る（journal に、その受取先の購入が残る）。
    await h.startRouter();
    expect(h.journal().filter((row) => row.event === "handover_recipient_registered").map((row) => row.patch["payTo"])).toEqual([HANDOVER_PAY_TO]);
    const quoted = await fetch(`${h.router.baseUrl}/v1/quotes`, { method: "POST", headers: { ...principalHeaders(ALICE), "content-type": "application/json" }, body: JSON.stringify({ routeId: STATIC_ROUTE, requestId: "req-recipient-1" }) });
    expect(quoted.status).toBe(200);
    expect(((await quoted.json()) as { source: { offer: { payTo: string } } }).source.offer.payTo).toBe(STATIC_PAY_TO);
    await h.stopRouter();
    const journalBefore = readFileSync(h.journalPath, "utf8");

    const NEW_ADDRESS = "0x00000000000000000000000000000000000000B7";
    const rewritten = (staticPayTo: string, handoverPayTo: string): Record<string, unknown> => {
      const document = JSON.parse(JSON.stringify(h.document)) as { router: { routes: Record<string, { source: { payTo: string } }>; handover: { profiles: { pay: string; source: { payTo?: string } }[] } } };
      document.router.routes[STATIC_ROUTE]!.source.payTo = staticPayTo;
      document.router.handover.profiles.find((profile) => profile.pay === "usdc")!.source.payTo = handoverPayTo;
      return document as unknown as Record<string, unknown>;
    };
    // 向き (i): 過去のこの口の受取先を、今の静的 route の受取先に（この口は新しいアドレスへ）。
    const first = await h.runRouterToExit(rewritten(HANDOVER_PAY_TO, NEW_ADDRESS));
    expect(first.code).not.toBe(0);
    expect(first.stdout).not.toContain('"event":"listening"');
    expect(first.stderr).toContain("is or was a handover recipient");
    // 向き (ii): journal に購入のある既存の入口の受取先を、今のこの口の受取先に（静的 route は新しいアドレスへ）。
    const second = await h.runRouterToExit(rewritten(NEW_ADDRESS, STATIC_PAY_TO));
    expect(second.code).not.toBe(0);
    expect(second.stdout).not.toContain('"event":"listening"');
    expect(second.stderr).toContain("already received purchases of another entry");
    // どちらも journal に 1 行も足していない（新しい受取先の登録もしていない）。
    expect(readFileSync(h.journalPath, "utf8")).toBe(journalBefore);

    // 元の設定なら起動し、登録は増えない。この口は動く（説明の応答）。
    await h.startRouter();
    expect((await get(`${h.router.baseUrl}/x402/v1/handover`, principalHeaders(ALICE))).status).toBe(200);
    expect(h.journal().filter((row) => row.event === "handover_recipient_registered")).toHaveLength(1);
  });

  test("この口を設定から丸ごと外しても、過去のこの口の受取先を既存の入口に付け替えると起動しない（何も書かない）。付け替えなければ起動し、この口は 404", async () => {
    await h.startRouter();
    expect(h.journal().filter((row) => row.event === "handover_recipient_registered").map((row) => row.patch["payTo"])).toEqual([HANDOVER_PAY_TO]);
    await h.stopRouter();
    const journalBefore = readFileSync(h.journalPath, "utf8");
    const withoutHandover = (staticPayTo?: string): Record<string, unknown> => {
      const document = JSON.parse(JSON.stringify(h.document)) as { router: { routes: Record<string, { source: { payTo: string } }>; handover?: unknown } };
      delete document.router.handover;
      if (staticPayTo !== undefined) document.router.routes[STATIC_ROUTE]!.source.payTo = staticPayTo;
      return document as unknown as Record<string, unknown>;
    };
    // この口の節が無く、静的 route の受取先が過去のこの口の受取先: 起動しない。
    const refused = await h.runRouterToExit(withoutHandover(HANDOVER_PAY_TO));
    expect(refused.code).not.toBe(0);
    expect(refused.stdout).not.toContain('"event":"listening"');
    expect(refused.stderr).toContain("is or was a handover recipient");
    expect(readFileSync(h.journalPath, "utf8")).toBe(journalBefore);

    // 対照: 節を外すだけ（付け替えない）なら起動し、この口の道は既存の 404。
    await h.startRouter({ document: withoutHandover() });
    expect((await get(`${h.router.baseUrl}/x402/v1/handover`, principalHeaders(ALICE))).status).toBe(404);
    await h.stopRouter();
    // 元の設定に戻せば起動し、登録は増えない。
    await h.startRouter();
    expect((await get(`${h.router.baseUrl}/x402/v1/handover`, principalHeaders(ALICE))).status).toBe(200);
    expect(h.journal().filter((row) => row.event === "handover_recipient_registered")).toHaveLength(1);
  });
});

describe("AC-12（再起動をまたいだ実行の全体）", () => {
  test("署名の値は保管のファイルと 200 の本文にだけ。注文の値は disk にも記録にも無い。上流の宛先は記録のどの行にも無い", async () => {
    expect(orders.length).toBeGreaterThanOrEqual(13);
    expect(issued).toHaveLength(2);
    await h.stopRouter();
    const logs = h.logs();
    const files = filesUnder(h.dir);
    for (const { paymentId, value } of issued) {
      const signature = (JSON.parse(Buffer.from(value, "base64").toString("utf8")) as { payload: { signature: string } }).payload.signature;
      expect(files.filter((file) => file.text.includes(value)).map((file) => file.file)).toEqual([`vault/${paymentId}.json`]);
      expect(files.filter((file) => file.text.includes(signature.slice(2))).map((file) => file.file)).toEqual([]);
      expect(logs.includes(value) || logs.includes(signature.slice(2))).toBe(false);
    }
    // 保管に残っているのは、発行の記録のある 2 件だけ（止めた実行の残りは照合が消した）。
    expect(vaultFiles()).toEqual(issued.map((entry) => `${entry.paymentId}.json`).sort());
    for (const order of orders) {
      expect(files.filter((file) => file.text.includes(order)).map((file) => file.file), "order value on disk").toEqual([]);
      expect(logs.includes(order)).toBe(false);
    }
    const target = Buffer.from(UPSTREAM, "utf8").toString("base64url");
    for (const needle of [UPSTREAM, target, "provider.test", "/v1/paid", "symbol=RESTART"]) expect(logs.includes(needle), needle).toBe(false);
    expect(readFileSync(h.journalPath, "utf8")).not.toMatch(/"signature"/);
  });
});
