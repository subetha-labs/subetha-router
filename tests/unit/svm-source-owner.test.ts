/**
 * Solana の返金先の確認の純粋な読み（`src/adapters/inbound/svm-source-owner.ts`。`docs/refund-design.md` §3.1）。
 * `getTransaction` の応答から、送金元の token account の「取引の直前の持ち主」を、形どおりの時だけ読む。条件を 1 つずつ外して `unreadable` を確かめる。
 * RPC つきの読み（回数・間隔・期限）は wire の試験（`tests/wire/svm-settle-followup.test.ts`、`tests/wire/mpp-solana-inbound.test.ts`）。
 */
import { beforeAll, describe, expect, test } from "vitest";
import { address, generateKeyPairSigner, getBase58Decoder } from "@solana/kit";
import { findAssociatedTokenPda, TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";

import { readSvmSourceOwner, SVM_SOURCE_OWNER_READ_CONFIG, SVM_SOURCE_OWNER_READ_DEFAULTS, svmSourceOwnerOf } from "../../src/adapters/inbound/svm-source-owner.js";
import type { GuardedTransport } from "../../src/net/guarded-fetch.js";
import type { SvmInboundPolicy } from "../../src/adapters/inbound/x402-svm.js";
import { preTokenBalancesOf } from "../fixtures/solana-rpc.js";
import { createSvmTestPayer, type SvmTestPayer } from "../fixtures/svm-payer.js";

const MINT = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const TOKEN_PROGRAM = String(TOKEN_PROGRAM_ADDRESS);

let payer: SvmTestPayer;
let base64: string;
let signature: string;
let other: string;

beforeAll(async () => {
  payer = await createSvmTestPayer(MINT);
  const recipient = await generateKeyPairSigner();
  const feePayer = await generateKeyPairSigner();
  other = String((await generateKeyPairSigner()).address);
  const destinationAta = String((await findAssociatedTokenPda({ mint: address(MINT), owner: recipient.address, tokenProgram: TOKEN_PROGRAM_ADDRESS }))[0]);
  const policy = { network: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", feePayer: String(feePayer.address), payTo: String(recipient.address), destinationAta, mint: MINT, decimals: 6, tokenProgram: TOKEN_PROGRAM } as unknown as SvmInboundPolicy;
  // fee payer の署名の枠にも値を入れる（取引の ID = 署名 [0]）。
  base64 = await payer.build(policy, "10000", `0x${"ab".repeat(32)}`, { signFeePayerSlot: true });
  signature = getBase58Decoder().decode(new Uint8Array(Buffer.from(base64, "base64").subarray(1, 65)));
});

function replyOf(overrides: { owner?: string; rows?: unknown[]; err?: unknown; transaction?: unknown; meta?: unknown } = {}): Record<string, unknown> {
  const rows = overrides.rows ?? preTokenBalancesOf(base64, overrides.owner);
  const meta = overrides.meta ?? { err: Object.hasOwn(overrides, "err") ? overrides.err : null, fee: 5000, preTokenBalances: rows, postTokenBalances: [] };
  return { jsonrpc: "2.0", id: 1, result: { slot: 1, blockTime: 1, version: 0, transaction: overrides.transaction ?? [base64, "base64"], meta } };
}

describe("readSvmSourceOwner の期限", () => {
  const stalled = <T,>(): Promise<T> => new Promise<T>(() => {});
  const transportOf = (fetch: GuardedTransport["fetch"]): GuardedTransport => ({ allowLoopback: false, boundsDns: false, fetch, report: () => {} }) as unknown as GuardedTransport;
  const base = () => ({ signature, source: payer.sourceAta, mint: MINT, tokenProgram: TOKEN_PROGRAM, routeId: "r", operation: "svm_refund_payer_owner", requestTimeoutMs: 10_000, clock: () => 0 });

  test("transport が中断に従わず戻らなくても、全体の期限で戻る（undefined）", async () => {
    let fetches = 0;
    const started = Date.now();
    const owner = await readSvmSourceOwner({ ...base(), rpc: { url: "https://rpc.provider.test", transport: transportOf(() => { fetches += 1; return stalled(); }) }, sleep: async () => {}, totalMs: 80 });
    expect(owner).toBeUndefined();
    expect(fetches).toBe(1);
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  test("sleep が戻らなくても全体の期限で戻り、期限の後は読み直しを始めない", async () => {
    let fetches = 0;
    let release: (() => void) | undefined;
    const transport = transportOf(async () => { fetches += 1; return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }), { status: 200, headers: { "content-type": "application/json" } }); });
    const owner = await readSvmSourceOwner({ ...base(), rpc: { url: "https://rpc.provider.test", transport }, sleep: () => new Promise<void>((resolve) => { release = resolve; }), totalMs: 80 });
    expect(owner).toBeUndefined();
    expect(fetches).toBe(1);
    // 期限の後に sleep が戻っても、次の読みは始まらない。
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fetches).toBe(1);
  });

  test("形どおりの応答なら持ち主を返す（期限の timer は残らない）", async () => {
    const reply = replyOf();
    const transport = transportOf(async () => new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } }));
    expect(await readSvmSourceOwner({ ...base(), rpc: { url: "https://rpc.provider.test", transport }, sleep: async () => {} })).toBe(payer.address);
  });
});

const expected = ():{ signature: string; source: string; mint: string; tokenProgram: string } => ({ signature, source: payer.sourceAta, mint: MINT, tokenProgram: TOKEN_PROGRAM });

describe("svmSourceOwnerOf", () => {
  test("既定の値: 全体 3 秒・間隔 1 秒・読み 3 回、引数は confirmed・version 0・base64", () => {
    expect(SVM_SOURCE_OWNER_READ_DEFAULTS).toEqual({ totalMs: 3_000, intervalMs: 1_000, maxReads: 3 });
    expect(SVM_SOURCE_OWNER_READ_CONFIG).toEqual({ commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "base64" });
  });

  test("形どおりの応答から、送金元の token account の持ち主を読む（署名者でも、別人でも、そのまま返す）", () => {
    expect(svmSourceOwnerOf(replyOf(), expected())).toEqual({ kind: "owner", owner: payer.address });
    // ATA のアドレスは署名者のもののまま、持ち主だけが別人（署名者は委任）。
    expect(svmSourceOwnerOf(replyOf({ owner: other }), expected())).toEqual({ kind: "owner", owner: other });
  });

  test("取引がまだ見えない（result が null）は absent。JSON-RPC の error・形の違う応答は unreadable", () => {
    expect(svmSourceOwnerOf({ jsonrpc: "2.0", id: 1, result: null }, expected())).toEqual({ kind: "absent" });
    for (const reply of [{ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "x" } }, { result: "text" }, { result: [] }, undefined, null, "text", []]) {
      expect(svmSourceOwnerOf(reply, expected()), JSON.stringify(reply)).toEqual({ kind: "unreadable" });
    }
  });

  test("条件を 1 つずつ外すと unreadable: 取引の失敗、別の取引、送金元が表に無い、行が無い・2 つ、mint・program 違い、owner の欄が無い・形違い", () => {
    const row = preTokenBalancesOf(base64, undefined)[0] as Record<string, unknown>;
    const unreadable = (reply: unknown, want = expected()): void => expect(svmSourceOwnerOf(reply, want)).toEqual({ kind: "unreadable" });
    // 取引が失敗している・`err` の欄が無い。
    unreadable(replyOf({ err: { InstructionError: [2, "Custom"] } }));
    unreadable(replyOf({ meta: { fee: 5000, preTokenBalances: [row] } }));
    unreadable(replyOf({ meta: "x" }));
    // 求めた署名と違う取引（RPC が別の取引を返した形）。
    unreadable(replyOf(), { ...expected(), signature: getBase58Decoder().decode(new Uint8Array(64).fill(7)) });
    // 送金元が口座の表に無い。
    unreadable(replyOf(), { ...expected(), source: other });
    // 送金元の行が無い（宛先の行だけ）・2 つある。
    unreadable(replyOf({ rows: [] }));
    unreadable(replyOf({ rows: [{ ...row, accountIndex: (row["accountIndex"] as number) + 1 }] }));
    unreadable(replyOf({ rows: [row, { ...row, owner: other }] }));
    unreadable(replyOf({ meta: { err: null } }));
    // mint・token program が表と違う。
    unreadable(replyOf({ rows: [{ ...row, mint: other }] }));
    unreadable(replyOf({ rows: [{ ...row, programId: "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" }] }));
    unreadable(replyOf(), { ...expected(), mint: other });
    // `owner` の欄が無い（古い RPC）・形違い。
    const { owner: _owner, ...withoutOwner } = row;
    unreadable(replyOf({ rows: [withoutOwner] }));
    for (const owner of ["", "0x" + "ab".repeat(20), 1, null, {}]) unreadable(replyOf({ rows: [{ ...row, owner }] }));
    // transaction の形: base64 でない encoding、正準でない base64、読み残しのある bytes。
    unreadable(replyOf({ transaction: [base64, "base58"] }));
    unreadable(replyOf({ transaction: { signatures: [signature] } }));
    unreadable(replyOf({ transaction: [`${base64.slice(0, -2)}!!`, "base64"] }));
    unreadable(replyOf({ transaction: [Buffer.concat([Buffer.from(base64, "base64"), Buffer.from([0])]).toString("base64"), "base64"] }));
    unreadable(replyOf({ transaction: ["", "base64"] }));
  });
});
