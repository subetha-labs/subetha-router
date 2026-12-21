/**
 * b4 のレビュー 1 回目の後に足した部品（タスク P-T14b の b4）を、プロセスの中で見る:
 * - 鍵のファイルの読み方（`key-file.ts`）: 1 回だけ開く・symlink と普通でないファイルを拒む・mode は descriptor で見る。
 * - 許しの値の束ね方（`permit.ts` の digest）。
 * - 入口の門（`gate.ts`）: 許しを持つ試みの買い手の要求だけを通す。ほかは Router に届く前に断る。
 * - 試みの進め方（`attempt.ts`）: 1 件ずつ。全ての種類を予約してから許しを出し、それから門を開ける。
 * 相手は loopback の代わりだけ。鍵は試験の中で作る。
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, test } from "vitest";

import { liveAttemptsOf, type LiveAttemptOutcomes } from "../live/attempt.js";
import type { ApprovedLiveRecord } from "../live/approval.js";
import { liveEntryPathOf, startLiveGate, type LiveGate } from "../live/gate.js";
import { readLiveKeyFile } from "../live/key-file.js";
import { initCountLedger, openCountLedger, type CountLedger, type LedgerIdentity } from "../live/ledger.js";
import { allInCeilingWeiOf, ensurePermitDir, permitBoundDigestOf, permitMarkerPathOf, permitMarkerStateOf, permitTermsOf, routerSignBoundOf, sendBoundOf, validityWindowProblemOf } from "../live/permit.js";
import { LiveRefusal } from "../live/refusal.js";
import { offerProblemOf, parseLiveScope, type LiveScope } from "../live/scope.js";

const USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const KEY = generatePrivateKey();
const BUYER = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
const ROUTER = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
const GAS = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
const RECIPIENT = "0x00000000000000000000000000000000000c0ffe";
const PAY_TO = "0x0000000000000000000000000000000000000a11";
const ORDER = "ab".repeat(32);

function scopeOf(limits: Record<string, unknown> = {}): LiveScope {
  return parseLiveScope(
    Buffer.from(
      JSON.stringify({
        v: 1,
        chain: 84532,
        limits: { maxSuccesses: 3, maxAttempts: 6, maxBuyerSignatures: 6, maxRouterSignatures: 6, maxSends: 6, maxGasSpendWei: "1000", ...limits },
        upstream: { origin: "https://provider.test", path: "/v1/paid", payTo: PAY_TO, amount: "10000" },
        amounts: { upstream: "10000", fee: "3000", buyerPayment: "13000" },
        addresses: { buyer: BUYER, routerSigner: ROUTER, gasSigner: GAS, recipient: RECIPIENT },
        rpc: { operators: [{ name: "Operator A", hosts: ["rpc.operator-a.test"] }, { name: "Operator B", hosts: ["rpc.operator-b.test"] }], send: "Operator B", evidence: "Operator A" },
        entry: { bind: "127.0.0.1" },
        publicOrigin: "https://router.example",
      }),
    ),
  );
}

const dirs: string[] = [];
const ledgers: CountLedger[] = [];
const gates: LiveGate[] = [];
const servers: Server[] = [];
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "live-attempt-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const gate of gates.splice(0)) await gate.stop();
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
  for (const ledger of ledgers.splice(0)) ledger.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const codeOf = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    if (error instanceof LiveRefusal) return `${error.step}/${error.code}`;
    throw error;
  }
  return "no refusal";
};

describe("鍵のファイル（`readLiveKeyFile`）", () => {
  test("持ち主だけが読める普通のファイルから、鍵を読む（前後の空白を除く）", () => {
    const file = path.join(tempDir(), "a.key");
    writeFileSync(file, `${KEY}\n`, { mode: 0o600 });
    expect(readLiveKeyFile(file)).toBe(KEY);
  });

  test("symlink は拒む（指す先が正しい鍵のファイルでも、開かない）", () => {
    const dir = tempDir();
    const file = path.join(dir, "a.key");
    writeFileSync(file, `${KEY}\n`, { mode: 0o600 });
    const link = path.join(dir, "link.key");
    symlinkSync(file, link);
    expect(codeOf(() => readLiveKeyFile(link))).toBe("keys/key_file_symlink");
  });

  test("普通のファイルでないもの（directory）・無いファイル・大きすぎるファイルは拒む", () => {
    const dir = tempDir();
    mkdirSync(path.join(dir, "d.key"), { mode: 0o700 });
    expect(codeOf(() => readLiveKeyFile(path.join(dir, "d.key")))).toBe("keys/key_file_not_regular");
    expect(codeOf(() => readLiveKeyFile(path.join(dir, "none.key")))).toBe("keys/key_file_unreadable");
    const big = path.join(dir, "big.key");
    writeFileSync(big, "0".repeat(4096), { mode: 0o600 });
    expect(codeOf(() => readLiveKeyFile(big))).toBe("keys/key_file_not_regular");
  });

  test.each([0o640, 0o604, 0o660, 0o644])("持ち主のほかが読める・書ける mode（%o）は拒む", (mode) => {
    const file = path.join(tempDir(), "a.key");
    writeFileSync(file, `${KEY}\n`, { mode: 0o600 });
    chmodSync(file, mode);
    expect(codeOf(() => readLiveKeyFile(file))).toBe("keys/key_file_mode");
  });

  test("道の名前を 2 回開かない（mode の検査と読み取りは同じ descriptor。源の綴りで固定する）", () => {
    const source = readFileSync(path.resolve(import.meta.dirname, "../live/key-file.ts"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
    expect([...source.matchAll(/\bopenSync\(/g)]).toHaveLength(1);
    expect(source).toContain("O_NOFOLLOW");
    expect(source).toContain("fstatSync(fd)");
    expect(source).not.toMatch(/\b(?:statSync|lstatSync|readFileSync)\(/);
  });
});

describe("許しの値の束ね方（digest）", () => {
  const scope = scopeOf();
  test("試みの id・種類・値のどれか 1 つでも違えば、違う値になる。アドレスの大文字と小文字は区別しない", () => {
    const bound = routerSignBoundOf(scope, USDC);
    expect(bound).toEqual({ url: "https://provider.test/v1/paid", chainId: 84532, asset: USDC, payTo: PAY_TO, payer: ROUTER, amount: "10000", maxValiditySeconds: 600, maxValidAfterSkewSeconds: 5 });
    const base = permitBoundDigestOf("router_sign", "a-1", bound);
    expect(base).toMatch(/^[0-9a-f]{64}$/);
    expect(permitBoundDigestOf("router_sign", "a-1", { ...bound, payTo: PAY_TO.toUpperCase().replace("0X", "0x") })).toBe(base);
    const others = [
      permitBoundDigestOf("router_sign", "a-2", bound),
      permitBoundDigestOf("send", "a-1", bound),
      permitBoundDigestOf("router_sign", "a-1", { ...bound, url: "https://provider.test/v1/paid/more" }),
      permitBoundDigestOf("router_sign", "a-1", { ...bound, chainId: 8453 }),
      permitBoundDigestOf("router_sign", "a-1", { ...bound, asset: PAY_TO }),
      permitBoundDigestOf("router_sign", "a-1", { ...bound, payTo: RECIPIENT }),
      permitBoundDigestOf("router_sign", "a-1", { ...bound, payer: BUYER }),
      permitBoundDigestOf("router_sign", "a-1", { ...bound, amount: "10001" }),
      // 有効な時間の規則だけが違う。
      permitBoundDigestOf("router_sign", "a-1", { ...bound, maxValiditySeconds: 601 }),
      permitBoundDigestOf("router_sign", "a-1", { ...bound, maxValidAfterSkewSeconds: 6 }),
    ];
    expect(new Set([base, ...others]).size).toBe(others.length + 1);
  });

  test("送信の値: 買い手・この口の受取先・買い手の払う額・gas の署名者と、gas の上限（量・値段・L1 の分の予約・全部の上限 = 量 × 値段 + L1 の分）", () => {
    const gas = { gasLimitCeiling: 200_000n, maxFeePerGasCeilingWei: 20_000_000n, l1ReserveWei: 1_000_000_000_000n };
    expect(allInCeilingWeiOf(gas)).toBe(5_000_000_000_000n);
    const bound = sendBoundOf(scope, USDC, gas);
    expect(bound).toEqual({ chainId: 84532, asset: USDC, payer: BUYER, payTo: RECIPIENT, amount: "13000", signer: GAS, gasLimitCeiling: "200000", maxFeePerGasCeilingWei: "20000000", l1ReserveWei: "1000000000000", allInCeilingWei: "5000000000000" });
    // gas の上限のどれか 1 つだけが違っても、違う値になる（ほかの欄は全て同じ）。
    const base = permitBoundDigestOf("send", "a-1", bound);
    const others = [
      permitBoundDigestOf("send", "a-1", { ...bound, gasLimitCeiling: "200001" }),
      permitBoundDigestOf("send", "a-1", { ...bound, maxFeePerGasCeilingWei: "20000001" }),
      permitBoundDigestOf("send", "a-1", { ...bound, l1ReserveWei: "0" }),
      permitBoundDigestOf("send", "a-1", { ...bound, allInCeilingWei: "5000000000001" }),
      permitBoundDigestOf("send", "a-1", { ...bound, signer: BUYER }),
      permitBoundDigestOf("send", "a-1", { ...bound, asset: PAY_TO }),
      permitBoundDigestOf("send", "a-1", { ...bound, chainId: 8453 }),
    ];
    expect(new Set([base, ...others]).size).toBe(others.length + 1);
    // 許しの行に書く値そのもの（`terms`）は、同じ欄を全て持つ。
    expect(JSON.parse(permitTermsOf(bound))).toEqual(bound);
  });

  test("署名の有効な時間の規則: 終わりは今より後で、今から 600 秒以内。始まりは今 + 5 秒以前で、終わりより前", () => {
    const now = 1_800_000_000n;
    expect(validityWindowProblemOf(0n, now + 60n, now)).toBeUndefined();
    expect(validityWindowProblemOf(now - 600n, now + 600n, now)).toBeUndefined();
    expect(validityWindowProblemOf(now + 5n, now + 60n, now)).toBeUndefined();
    for (const [after, before] of [[0n, now + 601n], [0n, now], [0n, now - 1n], [now + 6n, now + 60n], [now + 3n, now + 3n], [-1n, now + 60n], [0n, now + 10_000_000n]] as const) {
      expect(validityWindowProblemOf(after, before, now), `${String(after)} ${String(before)}`).toBe("validity_window");
    }
  });
});

describe("見た offer を範囲と比べる（`offerProblemOf`。b5 の買い手の道具が、払う前に使う）", () => {
  const scope = scopeOf();
  const upstream = { scheme: "exact", network: "eip155:84532", asset: USDC, payTo: PAY_TO, amount: "10000" };
  const buyer = { scheme: "exact", network: "eip155:84532", asset: USDC, payTo: RECIPIENT, amount: "13000" };
  test("範囲と同じ offer は通る（アドレスの大文字と小文字は区別しない）", () => {
    expect(offerProblemOf(scope, "upstream", upstream, USDC)).toBeUndefined();
    expect(offerProblemOf(scope, "buyer", buyer, USDC)).toBeUndefined();
    expect(offerProblemOf(scope, "buyer", { ...buyer, asset: USDC.toUpperCase().replace("0X", "0x"), payTo: RECIPIENT.toUpperCase().replace("0X", "0x") }, USDC)).toBeUndefined();
  });
  test.each([
    ["scheme", { scheme: "upto" }],
    ["scheme", { scheme: undefined }],
    ["network", { network: "eip155:8453" }],
    ["asset", { asset: PAY_TO }],
    ["asset", { asset: "USDC" }],
    ["pay_to", { payTo: BUYER }],
    ["amount", { amount: "13001" }],
    ["amount", { amount: 13000 }],
  ] as const)("1 つの欄だけが違う offer は、その欄の符号で拒む（%s）", (code, patch) => {
    expect(offerProblemOf(scope, "buyer", { ...buyer, ...patch }, USDC)).toBe(code);
  });
  test("上流の offer と、買い手に示す offer は、受取先と額が違う（取り違えない）", () => {
    expect(offerProblemOf(scope, "upstream", buyer, USDC)).toBe("pay_to");
    expect(offerProblemOf(scope, "buyer", upstream, USDC)).toBe("pay_to");
    expect(offerProblemOf(scope, "upstream", { ...upstream, amount: "13000" }, USDC)).toBe("amount");
  });
});

/** 門の後ろの代わり（Router の入口の代わり）: 届いた要求を数える。 */
interface Inner {
  readonly port: number;
  readonly seen: string[];
  /** 払う要求への答えを、`release()` まで待たせる。 */
  hold(): void;
  release(): void;
}
async function innerServer(): Promise<Inner> {
  const seen: string[] = [];
  let held = false;
  const waiting: (() => void)[] = [];
  const server = createServer((req, res) => {
    const paid = req.headers["payment-signature"] !== undefined;
    seen.push(`${String(req.method)} ${String(req.url)}${paid ? " paid" : ""}`);
    const answer = (): void => {
      res.writeHead(paid ? 200 : 402, { "content-type": "application/json", "payment-required": "challenge" });
      res.end(JSON.stringify({ inner: true }));
    };
    if (paid && held) waiting.push(answer);
    else answer();
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    seen,
    hold: () => {
      held = true;
    },
    release: () => {
      held = false;
      for (const answer of waiting.splice(0)) answer();
    },
  };
}

const credentialOf = (from: string, to = RECIPIENT, value = "13000"): string => Buffer.from(JSON.stringify({ x402Version: 2, payload: { authorization: { from, to, value, validAfter: "0", validBefore: "1", nonce: `0x${"11".repeat(32)}` }, signature: "0x00" } }), "utf8").toString("base64");

async function gateWorld(): Promise<{ readonly gate: LiveGate; readonly inner: Inner; readonly path: string }> {
  const inner = await innerServer();
  const gate = await startLiveGate({ port: 0, innerPort: inner.port });
  gates.push(gate);
  return { gate, inner, path: liveEntryPathOf(ORDER, "https://provider.test/v1/paid") };
}

async function ask(gate: LiveGate, target: string, headers: Record<string, string> = {}, method = "GET"): Promise<{ readonly status: number; readonly body: string; readonly header: string | null }> {
  const response = await fetch(`${gate.url}${target}`, { method, headers });
  return { status: response.status, body: await response.text(), header: response.headers.get("payment-required") };
}

describe("入口の門（`gate.ts`）", () => {
  test("入口の path は、注文の値と、上流の URL ちょうど（base64url）", () => {
    expect(liveEntryPathOf(ORDER, "https://provider.test/v1/paid")).toBe(`/x402/v1/handover/usdc/${ORDER}/${Buffer.from("https://provider.test/v1/paid", "utf8").toString("base64url")}`);
  });

  test("許しを持つ試みが無い間は、どの要求も断る（後ろに 1 つも届かない）", async () => {
    const { gate, inner, path: target } = await gateWorld();
    expect((await ask(gate, target)).status).toBe(503);
    expect(JSON.parse((await ask(gate, target, { "PAYMENT-SIGNATURE": credentialOf(BUYER) })).body)).toEqual({ error: "live_gate", code: "closed" });
    expect(inner.seen).toEqual([]);
  });

  test("許しを持つ試みの要求は通る: 払う前の要求 1 回と、払う要求 1 回（答えと header はそのまま返る）", async () => {
    const { gate, inner, path: target } = await gateWorld();
    gate.admit({ attempt: "a-1", path: target, payer: BUYER, payTo: RECIPIENT, amount: "13000" });
    const quote = await ask(gate, target);
    expect([quote.status, quote.header, JSON.parse(quote.body)]).toEqual([402, "challenge", { inner: true }]);
    const paid = await ask(gate, target, { "PAYMENT-SIGNATURE": credentialOf(BUYER) });
    expect(paid.status).toBe(200);
    expect(inner.seen).toEqual([`GET ${target}`, `GET ${target} paid`]);
  });

  test("重ねた買い手の要求: 同じ試みの 2 回目の払う要求・2 回目の払う前の要求は断る（後ろに届かない）", async () => {
    const { gate, inner, path: target } = await gateWorld();
    gate.admit({ attempt: "a-1", path: target, payer: BUYER, payTo: RECIPIENT, amount: "13000" });
    await ask(gate, target);
    await ask(gate, target, { "PAYMENT-SIGNATURE": credentialOf(BUYER) });
    const again = await ask(gate, target, { "PAYMENT-SIGNATURE": credentialOf(BUYER) });
    expect([again.status, JSON.parse(again.body)]).toEqual([409, { error: "live_gate", code: "duplicate" }]);
    expect((await ask(gate, target)).status).toBe(409);
    expect(inner.seen).toHaveLength(2);
    // 同時に 2 つ届いても、通るのは 1 つ。
    gate.close("a-1");
    gate.admit({ attempt: "a-2", path: target, payer: BUYER, payTo: RECIPIENT, amount: "13000" });
    const both = await Promise.all([ask(gate, target, { "PAYMENT-SIGNATURE": credentialOf(BUYER) }), ask(gate, target, { "PAYMENT-SIGNATURE": credentialOf(BUYER) })]);
    expect(both.map((reply) => reply.status).sort()).toEqual([200, 409]);
    expect(inner.seen).toHaveLength(3);
  });

  test("2 人目の買い手: 別の払い手・別の受取先・別の額・読めない払いの値・別の注文・別の上流の URL・別の method は断る（後ろに届かない）", async () => {
    const { gate, inner, path: target } = await gateWorld();
    gate.admit({ attempt: "a-1", path: target, payer: BUYER, payTo: RECIPIENT, amount: "13000" });
    const refused: [string, Promise<{ readonly status: number; readonly body: string }>][] = [
      ["payer", ask(gate, target, { "PAYMENT-SIGNATURE": credentialOf(ROUTER) })],
      ["payer", ask(gate, target, { "PAYMENT-SIGNATURE": credentialOf(BUYER, PAY_TO) })],
      ["payer", ask(gate, target, { "PAYMENT-SIGNATURE": credentialOf(BUYER, RECIPIENT, "13001") })],
      ["payment_malformed", ask(gate, target, { "PAYMENT-SIGNATURE": "not-base64-json" })],
      ["payer", ask(gate, target, { "X-PAYMENT": credentialOf(ROUTER) })],
      ["url", ask(gate, liveEntryPathOf("cd".repeat(32), "https://provider.test/v1/paid"))],
      ["url", ask(gate, liveEntryPathOf(ORDER, "https://provider.test/v1/paid/more"))],
      ["url", ask(gate, liveEntryPathOf(ORDER, "https://provider.test/v1/other"))],
      ["url", ask(gate, `${target}?x=1`)],
      ["url", ask(gate, "/health")],
      ["method", ask(gate, target, {}, "POST")],
    ];
    for (const [code, reply] of refused) expect(JSON.parse((await reply).body), code).toEqual({ error: "live_gate", code });
    expect(inner.seen).toEqual([]);
    // 断った要求は、試みの 1 回ずつを使わない。
    expect((await ask(gate, target, { "PAYMENT-SIGNATURE": credentialOf(BUYER.toUpperCase().replace("0X", "0x")) })).status).toBe(200);
  });

  test("門を開けられるのは 1 つの試みだけ。閉じた後は、また全てを断る", async () => {
    const { gate, inner, path: target } = await gateWorld();
    gate.admit({ attempt: "a-1", path: target, payer: BUYER, payTo: RECIPIENT, amount: "13000" });
    expect(codeOf(() => gate.admit({ attempt: "a-2", path: target, payer: BUYER, payTo: RECIPIENT, amount: "13000" }))).toBe("attempt/busy");
    expect(gate.admitted()).toBe("a-1");
    gate.close("a-1");
    expect(gate.admitted()).toBeUndefined();
    expect((await ask(gate, target)).status).toBe(503);
    expect(inner.seen).toEqual([]);
  });

  test("渡した要求が済むのを待てる（`settled`）: 渡している要求が無ければすぐ `settled`。答えを返し終えるまでは戻らない。時間切れなら切って `timeout`", async () => {
    const { gate, inner, path: target } = await gateWorld();
    gate.admit({ attempt: "a-1", path: target, payer: BUYER, payTo: RECIPIENT, amount: "13000" });
    expect(await gate.settled("a-1", 50)).toBe("settled");
    await ask(gate, target);
    expect(await gate.settled("a-1", 50)).toBe("settled");
    // 払う要求の答えが、後ろで止まっている。
    inner.hold();
    const paid = ask(gate, target, { "PAYMENT-SIGNATURE": credentialOf(BUYER) });
    await waitFor(() => inner.seen.length === 2);
    gate.close("a-1");
    let done: string | undefined;
    const settling = gate.settled("a-1", 5_000).then((state) => (done = state));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(done).toBeUndefined();
    inner.release();
    expect((await paid).status).toBe(200);
    expect(await settling).toBe("settled");
    // 時間切れ: 答えが来ない要求は、切る（買い手には答えが届かない）。
    gate.admit({ attempt: "a-2", path: target, payer: BUYER, payTo: RECIPIENT, amount: "13000" });
    inner.hold();
    const stuck = ask(gate, target, { "PAYMENT-SIGNATURE": credentialOf(BUYER) }).then((reply) => reply.status, () => "cut");
    await waitFor(() => inner.seen.length === 3);
    gate.close("a-2");
    expect(await gate.settled("a-2", 100)).toBe("timeout");
    expect(await stuck).toBe("cut");
    inner.release();
  });

  test("買い手が途中で切った要求は `interrupted`（後ろの入口が、その後に何をしたかは、門からは分からない）", async () => {
    const { gate, inner, path: target } = await gateWorld();
    gate.admit({ attempt: "a-1", path: target, payer: BUYER, payTo: RECIPIENT, amount: "13000" });
    inner.hold();
    const controller = new AbortController();
    const cut = fetch(`${gate.url}${target}`, { headers: { "PAYMENT-SIGNATURE": credentialOf(BUYER) }, signal: controller.signal }).then(() => "answered", () => "cut");
    await waitFor(() => inner.seen.length === 1);
    controller.abort();
    expect(await cut).toBe("cut");
    gate.close("a-1");
    expect(await gate.settled("a-1", 2_000)).toBe("interrupted");
    inner.release();
  });

  test.each(["destroy", "reset"] as const)("後ろの入口の答えが、header の後・本文の途中で切れた（%s）: 買い手との接続を閉じ、`interrupted`（時間切れを待たない。答えを返し終えたとは言わない）", async (how) => {
    // 後ろの代わり: header と本文の一部だけを返して、接続を切る。
    const seen: string[] = [];
    const broken = createServer((req, res) => {
      seen.push(String(req.url));
      res.writeHead(200, { "content-type": "application/json", "content-length": "1000" });
      res.write('{"inner":');
      setTimeout(() => {
        if (how === "destroy") res.destroy();
        else res.socket?.resetAndDestroy();
      }, 30);
    });
    servers.push(broken);
    await new Promise<void>((resolve) => broken.listen(0, "127.0.0.1", resolve));
    const gate = await startLiveGate({ port: 0, innerPort: (broken.address() as AddressInfo).port });
    gates.push(gate);
    const target = liveEntryPathOf(ORDER, "https://provider.test/v1/paid");
    gate.admit({ attempt: "a-1", path: target, payer: BUYER, payTo: RECIPIENT, amount: "13000" });
    const started = Date.now();
    const reply = ask(gate, target, { "PAYMENT-SIGNATURE": credentialOf(BUYER) }).then((answer) => `answered ${String(answer.status)}`, () => "cut");
    await waitFor(() => seen.length === 1);
    gate.close("a-1");
    // 時間切れ（20 秒）よりずっと前に、切れたと分かる。
    expect(await gate.settled("a-1", 20_000)).toBe("interrupted");
    expect(await reply).toBe("cut");
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

async function waitFor(done: () => boolean, ms = 5_000): Promise<void> {
  const until = Date.now() + ms;
  while (!done()) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const IDENTITY = (scope: LiveScope): LedgerIdentity => ({ scopeSha256: "a".repeat(64), approvalId: "approval-1", limits: scope.limits });
const APPROVAL = { v: 1, task: "P-T14c", id: "approval-1", status: "approved", approvedOn: "2026-12-20", scopeSha256: "a".repeat(64), actions: { connect: true, buyerSign: true, routerSign: true, send: true, purchase: true }, funding: { recorded: true, by: "test", on: "2026-12-20" }, resumesStop: null } as ApprovedLiveRecord;
const OK: LiveAttemptOutcomes = { purchase: "succeeded", buyerSign: "succeeded", routerSign: "succeeded", send: "succeeded", gas: { outcome: "succeeded", wei: 90n } };

async function attemptWorld(limits: Record<string, unknown> = {}, approval: ApprovedLiveRecord = APPROVAL) {
  const scope = scopeOf(limits);
  const file = path.join(tempDir(), "counts.ndjson");
  initCountLedger(file, IDENTITY(scope));
  const ledger = openCountLedger(file, IDENTITY(scope));
  ledgers.push(ledger);
  const { gate, inner } = await gateWorld();
  const permitDir = path.join(path.dirname(file), "permits");
  ensurePermitDir(permitDir, true);
  const attempts = liveAttemptsOf({ approval, scope, ledger, gate, usdc: USDC, permitDir, l1ReserveWei: 10n, settleTimeoutMs: 300 });
  const rows = (): string[] => readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>).map((row) => `${String(row["type"])}${row["kind"] === undefined ? "" : `:${String(row["kind"])}`}${row["outcome"] === undefined ? "" : `=${String(row["outcome"])}`}`);
  return { scope, file, ledger, gate, inner, attempts, rows, permitDir };
}

/** 試みの gas の上限: 量 9 × 値段 10 + L1 の分の予約 10 = 全部で 100 wei。 */
const GAS_IN = { gasLimitCeiling: 9n, maxFeePerGasCeilingWei: 10n };
const GAS_BOUND = { ...GAS_IN, l1ReserveWei: 10n };

const codeOfAsync = async (work: () => Promise<unknown>): Promise<string> => {
  try {
    await work();
  } catch (error) {
    if (error instanceof LiveRefusal) return `${error.step}/${error.code}`;
    throw error;
  }
  return "no refusal";
};

describe("試みの進め方（`attempt.ts`）", () => {
  test("始める: 全ての種類を予約し（fsync 済み）、その後に 2 つの許しを出し、最後に門を開ける", async () => {
    const w = await attemptWorld();
    expect(w.gate.admitted()).toBeUndefined();
    const begun = w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    expect(begun.path).toBe(liveEntryPathOf(ORDER, "https://provider.test/v1/paid"));
    expect(w.rows()).toEqual(["init", "open", "reserve:purchase", "reserve:buyer_sign", "reserve:router_sign", "reserve:send", "reserve:gas", "grant:router_sign", "grant:send"]);
    expect(w.gate.admitted()).toBe("a-1");
    expect(w.attempts.active()).toBe("a-1");
    // 許しの行は、範囲の値を束ねた値を持つ。
    const sign = routerSignBoundOf(w.scope, USDC);
    const send = sendBoundOf(w.scope, USDC, GAS_BOUND);
    expect(w.ledger.reservation("router_sign", "a-1")).toEqual({ state: "open", granted: true, bound: permitBoundDigestOf("router_sign", "a-1", sign), terms: permitTermsOf(sign) });
    expect(w.ledger.reservation("send", "a-1")).toEqual({ state: "open", granted: true, bound: permitBoundDigestOf("send", "a-1", send), terms: permitTermsOf(send) });
    // gas の予約は、最悪の場合の全部の額（量の上限 × 値段の上限 + L1 の分の予約）。許しの「全部の上限」と同じ。
    expect(send.allInCeilingWei).toBe("100");
    expect(w.ledger.reservation("gas", "a-1")).toEqual({ state: "open", granted: false, wei: 100n });
  });

  test("同じ試みを名指す: 門の path・許しの行 2 つ・予約 5 つは、どれも同じ試みの id。次の試みの許しは、前の試みを終えた後にだけ出る（出ている許しは、いつも 1 つの試みのものだけ）", async () => {
    const w = await attemptWorld();
    const grantsOf = (): string[] => readFileSync(w.file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row["type"] === "grant").map((row) => `${String(row["kind"])}:${String(row["attempt"])}`);
    w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    expect(grantsOf()).toEqual(["router_sign:a-1", "send:a-1"]);
    expect(w.gate.admitted()).toBe("a-1");
    for (const kind of ["purchase", "buyer_sign", "router_sign", "send", "gas"] as const) expect(w.ledger.reservation(kind, "a-1")?.state).toBe("open");
    await w.attempts.finish("a-1", { purchase: "not_performed", buyerSign: "not_performed", routerSign: "not_performed", send: "not_performed", gas: { outcome: "not_performed" } });
    // 終えた後: 前の試みの許しは、取り消した印が残り、結果の行もある（使えるものは残っていない）。
    expect(permitMarkerStateOf(w.permitDir, "router_sign", "a-1")).toBe("revoked");
    expect(permitMarkerStateOf(w.permitDir, "send", "a-1")).toBe("revoked");
    w.attempts.begin({ attempt: "a-2", orderId: "cd".repeat(32), ...GAS_IN });
    expect(grantsOf()).toEqual(["router_sign:a-1", "send:a-1", "router_sign:a-2", "send:a-2"]);
    expect(w.gate.admitted()).toBe("a-2");
    expect(w.ledger.reservation("router_sign", "a-1")?.state).toBe("resolved");
    expect(permitMarkerStateOf(w.permitDir, "router_sign", "a-2")).toBe("unused");
  });

  test("終える順: 門を閉じる → 渡した要求が済むのを待つ → 許しを取り消す（印）→ 結果の行。買い手の要求の答えが返り終わるまで、結果を書かない", async () => {
    const w = await attemptWorld();
    const begun = w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    w.inner.hold();
    const paid = ask(w.gate, begun.path, { "PAYMENT-SIGNATURE": credentialOf(BUYER) });
    await waitFor(() => w.inner.seen.length === 1);
    const before = w.rows().length;
    let finished = false;
    const finishing = w.attempts.finish("a-1", OK).then((result) => {
      finished = true;
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 120));
    // 待っている間: 門は閉じている。結果も印も、まだ無い。次の試みは始められない。
    expect(finished).toBe(false);
    expect(w.gate.admitted()).toBeUndefined();
    expect(w.rows()).toHaveLength(before);
    expect(permitMarkerStateOf(w.permitDir, "send", "a-1")).toBe("unused");
    expect(codeOf(() => w.attempts.begin({ attempt: "a-2", orderId: "cd".repeat(32), ...GAS_IN }))).toBe("attempt/busy");
    expect(await codeOfAsync(() => w.attempts.finish("a-1", OK))).toBe("attempt/not_active");
    w.inner.release();
    expect((await paid).status).toBe(200);
    expect((await finishing).barrier).toBe("settled");
    expect(w.rows().slice(-5)).toEqual(["result:buyer_sign=succeeded", "result:router_sign=succeeded", "result:send=succeeded", "result:gas=succeeded", "result:purchase=succeeded"]);
  });

  test("渡した要求が時間の内に済まない: 要求を切り、購入は「分からない」と書く。取り消せた許し（使われていない）の行いは「行われなかった」のまま", async () => {
    const w = await attemptWorld();
    const begun = w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    w.inner.hold();
    const stuck = ask(w.gate, begun.path, { "PAYMENT-SIGNATURE": credentialOf(BUYER) }).then((reply) => reply.status, () => "cut");
    await waitFor(() => w.inner.seen.length === 1);
    // 呼ぶ側は「成功」と言っているが、要求は済んでいない。
    const result = await w.attempts.finish("a-1", { ...OK, routerSign: "not_performed", send: "not_performed", gas: { outcome: "not_performed" } });
    expect(await stuck).toBe("cut");
    expect(result.barrier).toBe("timeout");
    expect(result.recorded).toEqual({ purchase: "unknown", buyerSign: "succeeded", routerSign: "not_performed", send: "not_performed", gas: { outcome: "not_performed" } });
    expect(w.rows().slice(-5)).toEqual(["result:buyer_sign=succeeded", "result:router_sign=not_performed", "result:send=not_performed", "result:gas=not_performed", "result:purchase=unknown"]);
    // 未決が残るので、次の試みは始まらない。
    expect(codeOf(() => w.attempts.begin({ attempt: "a-2", orderId: "cd".repeat(32), ...GAS_IN }))).toBe("attempt/unresolved_reservation");
    w.inner.release();
  });

  test("許しが使われていた（子の印がある）のに、呼ぶ側が「行われなかった」と言う: 「分からない」と書く（送信なら gas も）。印が読めない時も同じ", async () => {
    const w = await attemptWorld();
    w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    // 子が使った印（子の書く形）。
    writeFileSync(permitMarkerPathOf(w.permitDir, "router_sign", "a-1"), "used 123\n", { mode: 0o600 });
    writeFileSync(permitMarkerPathOf(w.permitDir, "send", "a-1"), "used 123\n", { mode: 0o600 });
    const result = await w.attempts.finish("a-1", { purchase: "failed", buyerSign: "succeeded", routerSign: "not_performed", send: "not_performed", gas: { outcome: "not_performed" } });
    expect(result.recorded).toEqual({ purchase: "failed", buyerSign: "succeeded", routerSign: "unknown", send: "unknown", gas: { outcome: "unknown" } });
    expect(w.rows().slice(-5)).toEqual(["result:buyer_sign=succeeded", "result:router_sign=unknown", "result:send=unknown", "result:gas=unknown", "result:purchase=failed"]);
    expect(permitMarkerStateOf(w.permitDir, "send", "a-1")).toBe("used");
    // 印が読めない（directory の mode が変わった）: 取り消せたと言えないので「分からない」。
    const w2 = await attemptWorld();
    w2.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    chmodSync(w2.permitDir, 0o755);
    const result2 = await w2.attempts.finish("a-1", { purchase: "not_performed", buyerSign: "not_performed", routerSign: "not_performed", send: "not_performed", gas: { outcome: "not_performed" } });
    expect(result2.recorded).toMatchObject({ routerSign: "unknown", send: "unknown", gas: { outcome: "unknown" } });
    chmodSync(w2.permitDir, 0o700);
  });

  test("終える途中で落ちた（門を閉じた後・結果の行の前）: 開き直すと、その試みの予約は全て未決。出ていた許しは、新しい起動では使えない（結果の無い予約が「最後の起動のもの」でない）", async () => {
    const w = await attemptWorld();
    w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    // 落ちた代わり: 結果を書かずに、記録を放す。
    w.ledger.close();
    const again = openCountLedger(w.file, IDENTITY(w.scope));
    ledgers.push(again);
    expect(again.unresolved().map((row) => row.kind).sort()).toEqual(["buyer_sign", "gas", "purchase", "router_sign", "send"]);
    expect(again.reservation("router_sign", "a-1")).toMatchObject({ state: "unresolved", granted: true });
    const attempts = liveAttemptsOf({ approval: APPROVAL, scope: w.scope, ledger: again, gate: w.gate, usdc: USDC, permitDir: w.permitDir, l1ReserveWei: 10n });
    w.gate.close("a-1");
    expect(codeOf(() => attempts.begin({ attempt: "a-2", orderId: "cd".repeat(32), ...GAS_IN }))).toBe("attempt/unresolved_reservation");
  });

  test("1 件ずつ: 進んでいる試みがある間は、次の試みを始めない（何も書かない）", async () => {
    const w = await attemptWorld();
    w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    const before = readFileSync(w.file, "utf8");
    expect(codeOf(() => w.attempts.begin({ attempt: "a-2", orderId: "cd".repeat(32), ...GAS_IN }))).toBe("attempt/busy");
    expect(readFileSync(w.file, "utf8")).toBe(before);
    expect(w.gate.admitted()).toBe("a-1");
  });

  // b5（レビュー 2 回目の should-fix 5）: 止める行が書けなかった時、結果の行を 1 つも書かずに終える口。
  test("結果を書かずに終える（`withholdResults`）: 門を閉じ・関門を待ち・許しを取り消すが、結果の行は 1 つも書かない。試みは進んでいるまま（次を始めない）。開き直すと、全て未決", async () => {
    const w = await attemptWorld();
    w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    const before = w.rows().length;
    expect(await w.attempts.finish("a-1", OK, { withholdResults: true })).toEqual({ barrier: "settled", recorded: { purchase: "unknown", buyerSign: "unknown", routerSign: "unknown", send: "unknown", gas: { outcome: "unknown" } }, withheld: true });
    expect(w.rows().length).toBe(before);
    expect(w.rows().some((row) => row.startsWith("result"))).toBe(false);
    // 門は閉じていて、許しは取り消してある。
    expect(w.gate.admitted()).toBeUndefined();
    expect([permitMarkerStateOf(w.permitDir, "router_sign", "a-1"), permitMarkerStateOf(w.permitDir, "send", "a-1")]).toEqual(["revoked", "revoked"]);
    expect(w.attempts.active()).toBe("a-1");
    expect(codeOf(() => w.attempts.begin({ attempt: "a-2", orderId: "cd".repeat(32), ...GAS_IN }))).toBe("attempt/busy");
    w.ledger.close();
    const again = openCountLedger(w.file, IDENTITY(w.scope));
    ledgers.push(again);
    expect(again.unresolved().map((r) => r.kind).sort()).toEqual(["buyer_sign", "gas", "purchase", "router_sign", "send"]);
  });

  test("終える: 先に門を閉じ、それから結果を書く。次の試みを始められる", async () => {
    const w = await attemptWorld();
    w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    expect(await codeOfAsync(() => w.attempts.finish("a-2", OK))).toBe("attempt/not_active");
    expect(await w.attempts.finish("a-1", OK)).toEqual({ barrier: "settled", recorded: OK });
    expect(w.gate.admitted()).toBeUndefined();
    expect(w.attempts.active()).toBeUndefined();
    expect(w.rows().slice(-5)).toEqual(["result:buyer_sign=succeeded", "result:router_sign=succeeded", "result:send=succeeded", "result:gas=succeeded", "result:purchase=succeeded"]);
    expect(w.ledger.counts()).toMatchObject({ purchaseAttempts: 1, successes: 1, gasWei: 90n, unresolved: 0 });
    expect(codeOf(() => w.attempts.begin({ attempt: "a-2", orderId: "cd".repeat(32), ...GAS_IN }))).toBe("no refusal");
  });

  test("gas の実費が予約を越えた試みを終える: 実費と、購入の結果（成功）の両方が残る。その後の試みは、開き直しても始められない", async () => {
    const w = await attemptWorld();
    w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    // 実費 101 は、予約 100 を 1 wei 越える。`finish` は投げず、5 つの結果が全て残る（購入の結果も）。
    expect(await codeOfAsync(() => w.attempts.finish("a-1", { ...OK, gas: { outcome: "succeeded", wei: 101n } }))).toBe("no refusal");
    expect(w.rows().slice(-5).sort()).toEqual(["result:buyer_sign=succeeded", "result:gas=succeeded", "result:purchase=succeeded", "result:router_sign=succeeded", "result:send=succeeded"]);
    expect(w.rows().filter((row) => row.startsWith("stop"))).toEqual([]);
    expect(w.ledger.counts()).toMatchObject({ purchaseAttempts: 1, successes: 1, gasWei: 101n, unresolved: 0 });
    // 止まっている: 次の試みは始められない（何も書かない・門も開かない）。
    const before = readFileSync(w.file, "utf8");
    expect(codeOf(() => w.attempts.begin({ attempt: "a-2", orderId: "cd".repeat(32), ...GAS_IN }))).toBe("attempt/ledger_stopped");
    expect(readFileSync(w.file, "utf8")).toBe(before);
    expect(w.gate.admitted()).toBeUndefined();
    // 開き直しても止まったまま（同じ承認の記録では開けない）。
    w.ledger.close();
    const refused = (() => {
      try {
        openCountLedger(w.file, IDENTITY(w.scope));
      } catch (error) {
        return (error as { code?: string }).code;
      }
      return "no refusal";
    })();
    expect(refused).toBe("ledger_stopped");
    // 新しい承認（実費の行の hash を名指す）で再開すると、購入の成功と実費が、数に残っている。
    const overrun = readFileSync(w.file, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type: string; kind?: string; hash: string }).find((row) => row.type === "result" && row.kind === "gas")!;
    const resumed = openCountLedger(w.file, { ...IDENTITY(w.scope), approvalId: "approval-2", resumesStop: overrun.hash });
    ledgers.push(resumed);
    expect(resumed.counts()).toMatchObject({ purchaseAttempts: 1, successes: 1, buyerSignatures: 1, routerSignatures: 1, sends: 1, gasWei: 101n, unresolved: 0 });
  });

  test("未決が残る間は、次の試みを始めない（結果が「分からない」）。門は閉じたまま", async () => {
    const w = await attemptWorld();
    w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    await w.attempts.finish("a-1", { ...OK, send: "unknown", gas: { outcome: "unknown" }, purchase: "unknown" });
    expect(w.ledger.unresolved()).toHaveLength(3);
    expect(codeOf(() => w.attempts.begin({ attempt: "a-2", orderId: "cd".repeat(32), ...GAS_IN }))).toBe("attempt/unresolved_reservation");
    expect(w.gate.admitted()).toBeUndefined();
  });

  // レビュー 4 回目: 送信が「分からない」間は、gas の予約を放さない（呼ぶ側が gas を「行われなかった」と言っても）。
  const UNKNOWN_SEND: LiveAttemptOutcomes = { purchase: "unknown", buyerSign: "succeeded", routerSign: "succeeded", send: "unknown", gas: { outcome: "not_performed" } };
  const usedSend = (dir: string): void => writeFileSync(permitMarkerPathOf(dir, "send", "a-1"), "used 123\n", { mode: 0o600 });

  test("呼ぶ側が、送信は「分からない」・gas は「行われなかった」と言う: gas は「分からない」と書く（予約は数に残る）。開き直しても残り、送信と gas を別々に照らし合わせて決着する", async () => {
    const w = await attemptWorld();
    w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    expect(w.ledger.counts()).toMatchObject({ sends: 1, gasWei: 100n, unresolved: 0 });
    usedSend(w.permitDir);
    const result = await w.attempts.finish("a-1", UNKNOWN_SEND);
    expect(result.barrier).toBe("settled");
    expect(result.recorded).toMatchObject({ send: "unknown", gas: { outcome: "unknown" } });
    expect(w.rows().slice(-5)).toEqual(["result:buyer_sign=succeeded", "result:router_sign=succeeded", "result:send=unknown", "result:gas=unknown", "result:purchase=unknown"]);
    // 予約の全部の額（100 wei）が、数に残っている。
    expect(w.ledger.counts()).toMatchObject({ purchaseAttempts: 1, successes: 0, sends: 1, gasWei: 100n, unresolved: 3 });
    expect(codeOf(() => w.attempts.begin({ attempt: "a-2", orderId: "cd".repeat(32), ...GAS_IN }))).toBe("attempt/unresolved_reservation");
    // 開き直す: 同じ数のまま。
    w.ledger.close();
    const again = openCountLedger(w.file, IDENTITY(w.scope));
    ledgers.push(again);
    expect(again.counts()).toMatchObject({ purchaseAttempts: 1, successes: 0, sends: 1, gasWei: 100n, unresolved: 3 });
    expect(again.unresolved().map((row) => row.kind).sort()).toEqual(["gas", "purchase", "send"]);
    // 送信だけを照らし合わせても、gas の予約は放されない（gas は、まだ照らし合わせられる）。
    again.reconcile("send", "a-1", "succeeded");
    expect(again.counts()).toMatchObject({ sends: 1, gasWei: 100n, unresolved: 2 });
    again.reconcile("gas", "a-1", "succeeded", 90n);
    expect(again.counts()).toMatchObject({ sends: 1, gasWei: 90n, unresolved: 1 });
    again.reconcile("purchase", "a-1", "succeeded");
    expect(again.counts()).toMatchObject({ purchaseAttempts: 1, successes: 1, sends: 1, gasWei: 90n, unresolved: 0 });
    const attempts = liveAttemptsOf({ approval: APPROVAL, scope: w.scope, ledger: again, gate: w.gate, usdc: USDC, permitDir: w.permitDir, l1ReserveWei: 10n, settleTimeoutMs: 300 });
    expect(codeOf(() => attempts.begin({ attempt: "a-2", orderId: "cd".repeat(32), ...GAS_IN }))).toBe("no refusal");
    expect(again.counts()).toMatchObject({ sends: 2, gasWei: 190n });
  });

  test("送信の許しが使われていない（取り消せた）時も、呼ぶ側が送信を「分からない」と言えば、gas は「分からない」（「行われなかった」と書けるのは、送信が「行われなかった」時だけ）", async () => {
    const w = await attemptWorld();
    w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    const result = await w.attempts.finish("a-1", UNKNOWN_SEND);
    expect(permitMarkerStateOf(w.permitDir, "send", "a-1")).toBe("revoked");
    expect(result.recorded).toMatchObject({ send: "unknown", gas: { outcome: "unknown" } });
    expect(w.ledger.counts()).toMatchObject({ gasWei: 100n, unresolved: 3 });
    // 照らし合わせで「行われなかった」と分かれば、その時に放す。
    w.ledger.reconcile("send", "a-1", "not_performed");
    expect(w.ledger.counts()).toMatchObject({ sends: 0, gasWei: 100n, unresolved: 2 });
    w.ledger.reconcile("gas", "a-1", "not_performed");
    expect(w.ledger.counts()).toMatchObject({ sends: 0, gasWei: 0n, unresolved: 1 });
  });

  test("関門が `interrupted`（買い手が途中で切った）で、送信の許しは使われていた: 呼ぶ側が gas を「行われなかった」と言っても「分からない」。開き直して照らし合わせる", async () => {
    const w = await attemptWorld();
    const begun = w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    w.inner.hold();
    const controller = new AbortController();
    const cut = fetch(`${w.gate.url}${begun.path}`, { headers: { "PAYMENT-SIGNATURE": credentialOf(BUYER) }, signal: controller.signal }).then(() => "answered", () => "cut");
    await waitFor(() => w.inner.seen.length === 1);
    usedSend(w.permitDir);
    controller.abort();
    expect(await cut).toBe("cut");
    const result = await w.attempts.finish("a-1", UNKNOWN_SEND);
    w.inner.release();
    expect(result.barrier).toBe("interrupted");
    expect(result.recorded).toEqual({ purchase: "unknown", buyerSign: "succeeded", routerSign: "succeeded", send: "unknown", gas: { outcome: "unknown" } });
    expect(w.ledger.counts()).toMatchObject({ sends: 1, gasWei: 100n, unresolved: 3 });
    w.ledger.close();
    const again = openCountLedger(w.file, IDENTITY(w.scope));
    ledgers.push(again);
    expect(again.counts()).toMatchObject({ sends: 1, gasWei: 100n, unresolved: 3 });
    again.reconcile("send", "a-1", "failed");
    expect(again.counts()).toMatchObject({ sends: 1, gasWei: 100n, unresolved: 2 });
    again.reconcile("gas", "a-1", "failed", 40n);
    expect(again.counts()).toMatchObject({ sends: 1, gasWei: 40n, unresolved: 1 });
  });

  test("関門が `timeout` で、送信の許しは使われていた: 呼ぶ側が何と言っても、送信も gas も「分からない」（実費の値を付けて言っても、関門が済んでいなければ使わない）。開き直して照らし合わせる", async () => {
    for (const claimed of [UNKNOWN_SEND, { ...UNKNOWN_SEND, send: "succeeded", gas: { outcome: "succeeded", wei: 1n } }, { ...UNKNOWN_SEND, gas: { outcome: "failed", wei: 1n } }] as LiveAttemptOutcomes[]) {
      const w = await attemptWorld();
      const begun = w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
      w.inner.hold();
      const stuck = ask(w.gate, begun.path, { "PAYMENT-SIGNATURE": credentialOf(BUYER) }).then((reply) => reply.status, () => "cut");
      await waitFor(() => w.inner.seen.length === 1);
      usedSend(w.permitDir);
      const result = await w.attempts.finish("a-1", claimed);
      expect(await stuck).toBe("cut");
      w.inner.release();
      expect(result.barrier).toBe("timeout");
      expect(result.recorded).toMatchObject({ purchase: "unknown", send: "unknown", gas: { outcome: "unknown" } });
      expect(w.ledger.counts()).toMatchObject({ sends: 1, gasWei: 100n, unresolved: 3 });
      w.ledger.close();
      const again = openCountLedger(w.file, IDENTITY(w.scope));
      ledgers.push(again);
      expect(again.counts()).toMatchObject({ sends: 1, gasWei: 100n, unresolved: 3 });
      again.reconcile("send", "a-1", "succeeded");
      expect(again.counts()).toMatchObject({ gasWei: 100n, unresolved: 2 });
      again.reconcile("gas", "a-1", "succeeded", 100n);
      expect(again.counts()).toMatchObject({ gasWei: 100n, unresolved: 1 });
    }
  });

  test("送信が行われた（成功・失敗）と書く時に、gas を「行われなかった」とは書かない（「分からない」）。関門が済み、送信は「分からない」でも実費の値がある時は、その実費を書く", async () => {
    for (const send of ["succeeded", "failed"] as const) {
      const w = await attemptWorld();
      w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
      usedSend(w.permitDir);
      const result = await w.attempts.finish("a-1", { ...OK, send, gas: { outcome: "not_performed" } });
      expect(result.recorded).toMatchObject({ send, gas: { outcome: "unknown" } });
      expect(w.ledger.counts()).toMatchObject({ sends: 1, gasWei: 100n, unresolved: 1 });
    }
    // 実費の証拠（成功・失敗と wei）がある時は、そのまま（越えていれば、記録が止める）。
    const w = await attemptWorld();
    w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN });
    usedSend(w.permitDir);
    const result = await w.attempts.finish("a-1", { ...UNKNOWN_SEND, gas: { outcome: "failed", wei: 70n } });
    expect(result.recorded).toMatchObject({ send: "unknown", gas: { outcome: "failed", wei: 70n } });
    expect(w.ledger.counts()).toMatchObject({ sends: 1, gasWei: 70n, unresolved: 2 });
  });

  test.each([["maxBuyerSignatures", "buyer_sign"], ["maxRouterSignatures", "router_sign"], ["maxSends", "send"]] as const)("どれかの上限（%s）に達していたら、試みを始めない（何も書かず、門も開けない）", async (limit, kind) => {
    const w = await attemptWorld({ [limit]: 1 });
    w.ledger.reserve(kind, "old");
    w.ledger.result(kind, "old", "failed");
    const before = readFileSync(w.file, "utf8");
    expect(codeOf(() => w.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN }))).toBe("attempt/limit_reached");
    expect(readFileSync(w.file, "utf8")).toBe(before);
    expect(w.gate.admitted()).toBeUndefined();
  });

  test("gas の予約が上限に収まらない: 途中まで書いた予約を「行われなかった」と書いて、試みを始めない（許しを出さず、門も開けない）", async () => {
    const w = await attemptWorld();
    // 量 100 × 値段 10 + L1 の分 10 = 1010 > 上限 1000（L1 の分を足さなければ 1000 で収まる: 足して数える）。
    expect(codeOf(() => w.attempts.begin({ attempt: "a-1", orderId: ORDER, gasLimitCeiling: 100n, maxFeePerGasCeilingWei: 10n }))).toBe("attempt/limit_reached");
    expect(w.rows().filter((row) => row.startsWith("grant"))).toEqual([]);
    expect(w.rows().slice(-4)).toEqual(["result:send=not_performed", "result:router_sign=not_performed", "result:buyer_sign=not_performed", "result:purchase=not_performed"]);
    expect(w.ledger.counts()).toMatchObject({ purchaseAttempts: 0, sends: 0, unresolved: 0 });
    expect(w.gate.admitted()).toBeUndefined();
    expect(w.attempts.active()).toBeUndefined();
  });

  test("形の違う引数（試みの id・注文の値・gas の上限）と、行いの承認の無い記録では、何も書かない", async () => {
    const w = await attemptWorld();
    const before = readFileSync(w.file, "utf8");
    expect(codeOf(() => w.attempts.begin({ attempt: "a 1", orderId: ORDER, ...GAS_IN }))).toBe("attempt/invalid_argument");
    expect(codeOf(() => w.attempts.begin({ attempt: "a-1", orderId: "zz", ...GAS_IN }))).toBe("attempt/invalid_argument");
    expect(codeOf(() => w.attempts.begin({ attempt: "a-1", orderId: ORDER, gasLimitCeiling: 0n, maxFeePerGasCeilingWei: 10n }))).toBe("attempt/invalid_argument");
    expect(codeOf(() => w.attempts.begin({ attempt: "a-1", orderId: ORDER, gasLimitCeiling: 9n, maxFeePerGasCeilingWei: 0n }))).toBe("attempt/invalid_argument");
    expect(codeOf(() => w.attempts.begin({ attempt: "a-1", orderId: ORDER, gasCeilingWei: 100n } as never))).toBe("attempt/invalid_argument");
    const unapproved = await attemptWorld({}, { ...APPROVAL, actions: { ...APPROVAL.actions, purchase: false } });
    expect(codeOf(() => unapproved.attempts.begin({ attempt: "a-1", orderId: ORDER, ...GAS_IN }))).toBe("approval/purchase_not_approved");
    expect(readFileSync(w.file, "utf8")).toBe(before);
    expect(unapproved.rows()).toEqual(["init", "open"]);
  });
});
