/**
 * 上流が MPP の受け渡しの再起動（`docs/handover-mpp-upstream-tasks.md` M-T9、設計 `docs/handover-mpp-upstream-design.md` §5.4。要件 AC-M9・AC-M11）。
 *
 * 実 `startRouter` の子を、core の停止点で止めて SIGKILL し、**同じ journal・同じ保管のディレクトリ**で起動し直す（Tempo の鍵は起動ごとに別の乱数）。
 * - 発行の予約の後（署名の前）→ `unknown`。署名の前の記録の行は無い
 * - 署名の後（保管の前）・保管に書いた後 → `unknown`。署名の前の記録の行が 1 つあり、再署名しない。残った保管のファイルは受付の前に消える
 * - 発行の記録の後 → 同じ注文の値だけで同じ `Authorization` を取り直せ、その値が本物の `mppx/server` に通る（署名したのは止める前の鍵）
 * どの場合も、再起動の後に Router が出す RPC は 0 回（用意も署名もしない）。
 */
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import https from "node:https";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { decodePaymentRequiredHeader } from "@x402/core/http";
import { Credential, Receipt } from "mppx";
import { getAddress, keccak256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { ALICE, CHAIN_ID, USDC_MPP_ENTRY, ZUSDC_MPP_ENTRY, orderUrl, principalHeaders, removeHarnessDir, startHandoverHarness, type HandoverHarness } from "../fixtures/handover-harness.js";
import { generateTestTls, type TlsMaterial } from "../fixtures/tls/generate.js";

vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });

const UPSTREAM_PATH = "/v1/data?x=restart";
const AUTH_TYPES = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] } as const;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Accepted { scheme: string; network: string; asset: string; amount: string; payTo: string; maxTimeoutSeconds: number; extra: { name: string; version: string } }
interface Reply { readonly status: number; readonly headers: Headers; readonly text: string; readonly json: Record<string, unknown> }

let TLS: TlsMaterial;
let h: HandoverHarness;
beforeAll(async () => {
  TLS = generateTestTls();
  h = await startHandoverHarness({ tls: TLS, mpp: true, skipRouter: true });
});
afterAll(async () => {
  await h?.stopAll();
  if (h !== undefined) removeHarnessDir(h);
  TLS?.cleanup();
});

const upstreamUrl = (): string => `${h.mpp!.origin}${UPSTREAM_PATH}`;

async function waitFor(condition: () => boolean, label: string, ms = 20_000): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (condition()) return;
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

/** 標準クライアントと同じ形の credential（本物の EIP-3009 の署名）。 */
async function credentialFor(accepted: Accepted): Promise<string> {
  const account = privateKeyToAccount(generatePrivateKey());
  const validBefore = Math.floor(Date.now() / 1000) + Math.min(accepted.maxTimeoutSeconds, 100);
  const authorization = { from: account.address, to: getAddress(accepted.payTo), value: accepted.amount, validAfter: "0", validBefore: String(validBefore), nonce: `0x${randomBytes(32).toString("hex")}` };
  const signature = await account.signTypedData({
    domain: { name: accepted.extra.name, version: accepted.extra.version, chainId: CHAIN_ID, verifyingContract: getAddress(accepted.asset) },
    types: AUTH_TYPES,
    primaryType: "TransferWithAuthorization",
    message: { from: account.address, to: getAddress(accepted.payTo), value: BigInt(accepted.amount), validAfter: 0n, validBefore: BigInt(validBefore), nonce: authorization.nonce as Hex },
  });
  return Buffer.from(JSON.stringify({ x402Version: 2, accepted, payload: { authorization, signature } }), "utf8").toString("base64");
}

const rowsOf = (paymentId: string) => h.journal().filter((row) => row.paymentId === paymentId);
const eventsOf = (paymentId: string): string[] => rowsOf(paymentId).map((row) => row.event);
const vaultFiles = (): string[] => (existsSync(h.vaultDir) ? readdirSync(h.vaultDir).sort() : []);

interface Stopped {
  readonly entry: string;
  readonly order: string;
  readonly url: string;
  readonly credential: string;
  readonly paymentId: string;
  /** 止めた実行の Tempo の送信鍵。 */
  readonly tempoSignerAtStop: string;
  /** 止まった時点までに RPC が受けた method の数。 */
  readonly methodsAtStop: number;
  /** 購入の前の、送出された取引の数と、元の鍵の呼び出しの数。 */
  readonly sentBefore: number;
  readonly signsBefore: number;
}

/** 停止点つきで起動 → 新しい注文で 402 → 本物の credential を出す → 停止点の合図を待つ → SIGKILL。 */
async function stopAt(entry: string, point: string, upstream: string = upstreamUrl()): Promise<Stopped> {
  // 前の試験が途中で失敗しても、古い合図を読まない。
  if (existsSync(h.signalPath)) rmSync(h.signalPath);
  await h.startRouter({ stopAt: point });
  const sentBefore = h.mpp!.rpc.sentRaw.length;
  const signsBefore = h.tempoSignCount();
  const order = randomBytes(32).toString("hex");
  const url = orderUrl(h, entry, order, upstream);
  const opened = await get(url, principalHeaders(ALICE));
  expect([point, opened.status]).toEqual([point, 402]);
  const accepted = (decodePaymentRequiredHeader(opened.headers.get("payment-required")!) as unknown as { accepts: Accepted[] }).accepts[0]!;
  const credential = await credentialFor(accepted);
  const hanging = get(url, { ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": credential }).then(
    (reply) => reply.status,
    () => undefined,
  );
  // 合図は、書き終わったもの（JSON として読めるもの）だけを受ける。
  let signal: { point: string; paymentId?: string } | undefined;
  await waitFor(() => {
    try {
      signal = JSON.parse(readFileSync(h.signalPath, "utf8")) as { point: string; paymentId?: string };
      return true;
    } catch {
      return false;
    }
  }, `stop point ${point}`);
  expect(signal!.point).toBe(point);
  // 鍵の前後の停止点（子の account の包み）は購入の ID を持たない: この注文の行（最後の `created`）から引く。
  const paymentId = signal!.paymentId ?? h.journal().filter((row) => row.event === "created").at(-1)!.paymentId;
  const tempoSignerAtStop = h.tempoSigner;
  const methodsAtStop = h.mpp!.rpc.methods.length;
  await h.killRouter();
  expect(await hanging).toBeUndefined();
  rmSync(h.signalPath);
  return {
    entry,
    order,
    get url(): string {
      return orderUrl(h, entry, order, upstream);
    },
    credential,
    paymentId,
    tempoSignerAtStop,
    methodsAtStop,
    sentBefore,
    signsBefore,
  };
}

function submit(authorization: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const upstream = h.mpp!.upstream;
  return new Promise((resolve, reject) => {
    const request = https.request({ host: "127.0.0.1", port: upstream.port, servername: upstream.host, ca: TLS.ca, method: "GET", path: UPSTREAM_PATH, agent: false, headers: { host: upstream.host, authorization } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", reject);
    request.end();
  });
}

const SETTLED = ["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_settled"];

describe("USDC の MPP の入口: 停止点ごとの再起動（署名は合わせて高々 1 回）", () => {
  const cases: [string, boolean, number, boolean][] = [
    // 停止点、署名の前の記録の行があるか、止まるまでの元の鍵の呼び出しの数、保管のファイルが残るか
    ["issue_after_reservation", false, 0, false],
    // 署名の前の記録を fsync した後・鍵の前（AC-M9: 記録があって、署名は 0 回）
    ["tempo_before_key", true, 0, false],
    // 署名の途中（鍵は呼ばれたが、結果は core に戻っていない）
    ["tempo_after_key", true, 1, false],
    ["issue_after_sign", true, 1, false],
    ["issue_after_vault_put", true, 1, true],
  ];
  test.each(cases)("%s で止まる: 再起動の後は `unknown`。値は返らず、用意も署名もしない", async (point, recorded, signs, stored) => {
    const s = await stopAt(USDC_MPP_ENTRY, point);
    const rowsAtStop = [...SETTLED, "handover_issuance_reserved", ...(recorded ? ["handover_tempo_authorization"] : [])];
    expect(eventsOf(s.paymentId)).toEqual(rowsAtStop);
    const own = `${s.paymentId}.json`;
    expect(vaultFiles().includes(own)).toBe(stored);
    // 止まるまでに、元の鍵が呼ばれた回数は停止点のとおりで、Router が送出した取引は無い。
    expect(h.tempoSignCount()).toBe(s.signsBefore + signs);
    expect(h.mpp!.rpc.sentRaw.length).toBe(s.sentBefore);

    await h.startRouter();
    // listen した時点で照合は済んでいる: 帰結の行があり、発行の記録の無いファイルは消えている。
    expect(rowsOf(s.paymentId).at(-1)).toMatchObject({ event: "unknown", patch: { outcome: "unknown", reason: "interrupted_after_reservation" } });
    expect(vaultFiles().includes(own)).toBe(false);
    for (const headers of [{ ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": s.credential }, principalHeaders(ALICE)]) {
      const reply = await get(s.url, headers);
      expect([reply.status, reply.json["error"], reply.json["paymentId"], reply.json["status"], reply.json["terminalReason"]]).toEqual([409, "paid_no_credential", s.paymentId, "unknown", "interrupted_after_reservation"]);
      expect(reply.json).not.toHaveProperty("header");
      expect(reply.text).not.toContain("Payment ");
      expect(reply.json["legs"]).toEqual({ source: "settled", issuance: "reserved" });
    }
    // 再起動の後、Router は RPC を 1 回も呼んでいない（用意も署名もしていない）。記録の行は増えない。
    expect(h.mpp!.rpc.methods.length).toBe(s.methodsAtStop);
    expect(h.mpp!.rpc.sentRaw.length).toBe(s.sentBefore);
    expect(h.tempoSignCount()).toBe(s.signsBefore + signs);
    expect(eventsOf(s.paymentId)).toEqual([...rowsAtStop, "unknown"]);
    expect(eventsOf(s.paymentId).filter((event) => event === "handover_tempo_authorization")).toHaveLength(recorded ? 1 : 0);
  });

  test.each([USDC_MPP_ENTRY, ZUSDC_MPP_ENTRY])("%s: 発行の記録の後で止まる（200 は届いていない）→ 再起動の後、同じ URL で同じ Authorization を取り直せ、本物の mppx/server に通る", async (entry) => {
    const s = await stopAt(entry, "issue_after_recorded");
    const released = entry === ZUSDC_MPP_ENTRY ? ["source_released"] : [];
    const rowsAtStop = [...SETTLED, ...released, "handover_issuance_reserved", "handover_tempo_authorization", "handover_issued"];
    expect(eventsOf(s.paymentId)).toEqual(rowsAtStop);

    await h.startRouter();
    // 起動ごとに Tempo の鍵は別（署名したのは止める前の鍵）。
    expect(h.tempoSigner.toLowerCase()).not.toBe(s.tempoSignerAtStop.toLowerCase());
    const first = await get(s.url, principalHeaders(ALICE));
    expect([first.status, first.json["status"]]).toEqual([200, "credential_issued"]);
    const header = first.json["header"] as { name: string; value: string };
    expect(header.name).toBe("Authorization");
    // 取り直しと、同じ credential の再送は同じ値。
    expect((await get(s.url, principalHeaders(ALICE))).json["header"]).toEqual(header);
    expect((await get(s.url, { ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": s.credential })).json["header"]).toEqual(header);
    // 再起動の後、Router は RPC を呼んでいない。署名の前の記録は 1 行のまま。元の鍵の呼び出しは、止める前の 1 回だけ。
    expect(h.tempoSignCount()).toBe(s.signsBefore + 1);
    expect(h.mpp!.rpc.methods.length).toBe(s.methodsAtStop);
    expect(eventsOf(s.paymentId).filter((event) => event === "handover_tempo_authorization")).toHaveLength(1);
    expect(eventsOf(s.paymentId).filter((event) => event === "handover_issued")).toHaveLength(1);

    // 取り直した値が、別の接続から本物の mppx/server に通る。送金元は止める前の鍵。
    const raw = (Credential.deserialize(header.value) as unknown as { payload: { signature: Hex } }).payload.signature;
    const paid = await submit(header.value);
    expect(paid.status).toBe(200);
    expect((Receipt.deserialize(String(paid.headers["payment-receipt"])) as unknown as { reference: string }).reference).toBe(keccak256(raw));
    expect(h.mpp!.rpc.sentRaw.slice(s.sentBefore)).toEqual([raw]);
    expect(h.mpp!.rpc.lastSender?.toLowerCase()).toBe(s.tempoSignerAtStop.toLowerCase());
  });
});

describe("AC-M13: 上限いっぱいの実物の credential（実の直列化・実の署名）", () => {
  /** 上流の URL の query の長さで challenge（scope が URL を含む）の大きさを変える。 */
  const urlOf = (pad: number): string => `${h.mpp!.origin}/v1/data?x=${"a".repeat(pad)}`;
  const LIMIT = 2048;

  test("上限に入る最大の challenge は、発行 → 保管 → 再起動 → 取り直し → 本物の mppx/server まで通る。1 段大きい challenge は注文を作らない", async () => {
    const document = structuredClone(h.document) as { router: { handover: { tempo: Record<string, unknown> } } };
    document.router.handover.tempo = { maxCredentialBytes: LIMIT };
    h.mpp!.upstream.state.scope = "match";
    try {
      await h.startRouter({ document });
      const open = async (pad: number): Promise<Reply> => get(orderUrl(h, USDC_MPP_ENTRY, randomBytes(32).toString("hex"), urlOf(pad)), principalHeaders(ALICE));
      // 入る（402）・入らない（502）の境目を、query の長さの二分探索で見つける。
      // 実際の rail は、上限を超える challenge を候補から外す（払える offer が無い = `no_matching_offer`）。境目が大きさのものであることは、下で実物の長さから確かめる。
      let fits = 1;
      let over = 1200;
      expect((await open(fits)).status).toBe(402);
      const tooLarge = await open(over);
      expect([tooLarge.status, tooLarge.json["error"], tooLarge.json["reason"]]).toEqual([502, "upstream_failed", "no_matching_offer"]);
      while (over - fits > 1) {
        const middle = Math.floor((fits + over) / 2);
        if ((await open(middle)).status === 402) fits = middle;
        else over = middle;
      }
      // 1 段大きい challenge: 注文を作らない（行なし）。
      const rowsBefore = h.journal().length;
      const refused = await open(over);
      expect([refused.status, refused.json["reason"]]).toEqual([502, "no_matching_offer"]);
      expect(h.journal().length).toBe(rowsBefore);
      await h.stopRouter();

      // 入る最大の challenge で、発行の記録の後に止めて再起動する（同じ設定）。
      if (existsSync(h.signalPath)) rmSync(h.signalPath);
      const upstream = urlOf(fits);
      await h.startRouter({ document, stopAt: "issue_after_recorded" });
      const order = randomBytes(32).toString("hex");
      const opened = await get(orderUrl(h, USDC_MPP_ENTRY, order, upstream), principalHeaders(ALICE));
      expect(opened.status).toBe(402);
      const accepted = (decodePaymentRequiredHeader(opened.headers.get("payment-required")!) as unknown as { accepts: Accepted[] }).accepts[0]!;
      const credential = await credentialFor(accepted);
      const hanging = get(orderUrl(h, USDC_MPP_ENTRY, order, upstream), { ...principalHeaders(ALICE), "PAYMENT-SIGNATURE": credential }).then(
        (reply) => reply.status,
        () => undefined,
      );
      await waitFor(() => {
        try {
          return (JSON.parse(readFileSync(h.signalPath, "utf8")) as { point: string }).point === "issue_after_recorded";
        } catch {
          return false;
        }
      }, "stop point issue_after_recorded");
      const sentBefore = h.mpp!.rpc.sentRaw.length;
      await h.killRouter();
      expect(await hanging).toBeUndefined();
      rmSync(h.signalPath);

      await h.startRouter({ document });
      const taken = await get(orderUrl(h, USDC_MPP_ENTRY, order, upstream), principalHeaders(ALICE));
      expect([taken.status, taken.json["status"]]).toEqual([200, "credential_issued"]);
      const header = taken.json["header"] as { name: string; value: string };
      const bytes = Buffer.byteLength(header.value, "utf8");
      // 実物の credential は上限の内で、上限のすぐ下（見積もりは署名の最大の大きさで取るので、実物は少しだけ小さい）。
      expect(bytes).toBeLessThanOrEqual(LIMIT);
      expect(bytes).toBeGreaterThan(LIMIT - 64);
      // 取り直した値が本物の mppx/server に通る（scope はこの URL のもの）。
      const raw = (Credential.deserialize(header.value) as unknown as { payload: { signature: Hex } }).payload.signature;
      const paid = await new Promise<{ status: number; headers: Record<string, string | string[] | undefined> }>((resolve, reject) => {
        const target = new URL(upstream);
        const request = https.request({ host: "127.0.0.1", port: h.mpp!.upstream.port, servername: h.mpp!.upstream.host, ca: TLS.ca, method: "GET", path: `${target.pathname}${target.search}`, agent: false, headers: { host: h.mpp!.upstream.host, authorization: header.value } }, (response) => {
          response.resume();
          response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers }));
        });
        request.on("error", reject);
        request.end();
      });
      expect(paid.status).toBe(200);
      expect((Receipt.deserialize(String(paid.headers["payment-receipt"])) as unknown as { reference: string }).reference).toBe(keccak256(raw));
      expect(h.mpp!.rpc.sentRaw.slice(sentBefore)).toEqual([raw]);
    } finally {
      h.mpp!.upstream.state.scope = "none";
    }
  });
});
