/**
 * 署名の境目（`docs/mainnet-public-i1-design.md` §2.4・§3「鍵を呼ぶ」、タスク P-T4c）: 署名する文の全体を署名の前に耐久に書く、最後の守りを鍵の呼び出しと
 * 同じ同期の区間で見る、作った credential から署名者を独立に復元して記録と照らし合わせる。
 *
 * - 鍵は、試験の中で作る使い捨ての鍵。署名の口は、発行の rail が使うのと同じ関数（`signX402PaymentOnly`）。network には触れない。
 * - 行を作る側はまだ印のある行を書かないので、決済までの行は組み立てて追記する（実際の道での確かめは P-T5b）。
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { getAddress, hashTypedData, recoverAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, test, vi } from "vitest";

import { createRebuildingSigner, signingGuardDecisionOf, signingGuardSnapshotOf } from "../../src/adapters/outbound/x402-dynamic.js";
import { issuedSnapshotOf, markedSigningBoundaryOf, type HandoverOrderCreated } from "../../src/core/handover.js";
import type { MainnetJournal } from "../../src/core/journal.js";
import { IntentStore } from "../../src/core/store.js";
import type { RecordAuthorization, SentAuthorization, SigningGuardCheck, SigningStatement } from "../../src/ports/outbound.js";
import { eip3009SigningOf, issuedCredentialProblemOf } from "../../src/shared/eip3009.js";
import { BEARER_CANARY, ORDER_A, T0, UPSTREAM_OFFER, URL_A as HARNESS_URL, everythingWritten, makeWorkDir, openHarness, presentedFor, removeWorkDir, vaultFileOf, vaultFilesOf, type Harness } from "./handover-core-helpers.js";
import {
  CHAIN_ID,
  NET,
  UPSTREAM,
  UPSTREAM_PAY_TO,
  URL_A,
  USDC,
  appendAll,
  authKeyFor,
  bytesOf,
  createSigningKit,
  createWorkspace,
  happyTo,
  headerOf,
  issueThroughBoundary,
  loadLive,
  orderDigestOf,
  pid,
  signUpstream,
  type SigningKit,
} from "./mainnet-signing-helpers.js";

const workspace = createWorkspace();
afterEach(async () => {
  vi.restoreAllMocks();
  await workspace.cleanup();
});

/** 決済済みで、発行の予約までを書いた注文 1 の store（署名者は `kit`）。 */
async function reservedStore(kit: SigningKit): Promise<{ store: IntentStore; journal: MainnetJournal; config: Awaited<ReturnType<typeof workspace.fresh>>["config"] }> {
  const { config, journal } = await workspace.fresh();
  const store = await loadLive(journal, kit.address);
  await appendAll(store, happyTo(1, "handover_issuance_reserved", kit.address));
  return { store, journal, config };
}

const TYPES = { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] } as const;

interface Decoded {
  payload: { authorization: Record<string, string>; signature: string };
  [key: string]: unknown;
}
const decode = (header: string): Decoded => JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Decoded;
const encode = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64");

/** 記録した文と同じ domain で、`change` を当てた authorization に、`key` で署名した credential（header の値）。 */
async function resigned(header: string, key: `0x${string}`, change: Record<string, string> = {}): Promise<string> {
  const decoded = decode(header);
  const authorization = { ...decoded.payload.authorization, ...change };
  const signature = await privateKeyToAccount(key).signTypedData({
    domain: { name: "USD Coin", version: "2", chainId: Number(CHAIN_ID), verifyingContract: getAddress(USDC) },
    types: TYPES,
    primaryType: "TransferWithAuthorization",
    message: { from: getAddress(authorization["from"]!), to: getAddress(authorization["to"]!), value: BigInt(authorization["value"]!), validAfter: BigInt(authorization["validAfter"]!), validBefore: BigInt(authorization["validBefore"]!), nonce: authorization["nonce"] as `0x${string}` },
  });
  return encode({ ...decoded, payload: { authorization, signature } });
}

describe("署名の前の記録: 署名する文の全体を渡して、書く", () => {
  test("記録の口は、今までの 5 つの欄と、署名する文の全体（正準の形）と digest を受け取る。digest は鍵に渡った typed data の EIP-712 の digest", async () => {
    const kit = createSigningKit();
    const seen: Array<{ sent: SentAuthorization; statement: SigningStatement | undefined; callsBefore: number }> = [];
    const record: RecordAuthorization = async (sent, statement) => {
      seen.push({ sent, statement, callsBefore: kit.calls() });
      return "recorded";
    };
    const signed = await signUpstream(kit, { recordAuthorization: record });
    expect(signed.ok).toBe(true);
    expect(kit.calls()).toBe(1);
    expect(seen).toHaveLength(1);
    // 記録は、鍵を呼ぶ前。
    expect(seen[0]!.callsBefore).toBe(0);
    const authorization = decode(headerOf(signed)).payload.authorization;
    const statement = seen[0]!.statement!;
    expect(statement).toEqual({
      network: NET,
      asset: USDC,
      domain: { name: "USD Coin", version: "2", chainId: CHAIN_ID, verifyingContract: USDC },
      message: { from: kit.address, to: UPSTREAM_PAY_TO, value: UPSTREAM.amount, validAfter: authorization["validAfter"], validBefore: authorization["validBefore"], nonce: authorization["nonce"]!.toLowerCase() },
      signingDigest: hashTypedData(kit.seen[0] as Parameters<typeof hashTypedData>[0]).toLowerCase(),
    });
    expect(Object.isFrozen(statement) && Object.isFrozen(statement.domain) && Object.isFrozen(statement.message)).toBe(true);
    expect(seen[0]!.sent).toEqual({ network: NET, asset: UPSTREAM.asset, from: getAddress(kit.address), nonce: statement.message.nonce, validBefore: statement.message.validBefore });
    // 作った credential は、記録した文と digest に合う（独立の復元）。
    expect(await issuedCredentialProblemOf(headerOf(signed), { statement, signingDigest: statement.signingDigest, accepted: UPSTREAM, resourceUrl: URL_A })).toBeUndefined();
  });

  test("印のある journal: 行は、文の全体・digest・注文の digest・受信の authorization の鍵。行が書けてから鍵を呼ぶ", async () => {
    const kit = createSigningKit();
    const { store, journal } = await reservedStore(kit);
    const boundary = markedSigningBoundaryOf(store, pid(1));
    const signed = await signUpstream(kit, { recordAuthorization: boundary.recordAuthorization, lastGuard: boundary.lastGuard });
    expect(signed.ok).toBe(true);
    expect(kit.calls()).toBe(1);
    const row = journal.records.at(-1)!;
    const authorization = decode(headerOf(signed)).payload.authorization;
    expect(row.event).toBe("handover_authorization");
    expect(row.patch).toEqual({
      orderDigest: orderDigestOf(1),
      authKey: authKeyFor(1),
      signingDigest: hashTypedData(kit.seen[0] as Parameters<typeof hashTypedData>[0]).toLowerCase(),
      network: NET,
      asset: USDC,
      from: kit.address,
      to: UPSTREAM_PAY_TO,
      value: UPSTREAM.amount,
      validAfter: authorization["validAfter"],
      validBefore: authorization["validBefore"],
      nonce: authorization["nonce"]!.toLowerCase(),
      domain: { name: "USD Coin", version: "2", chainId: CHAIN_ID, verifyingContract: USDC },
    });
    expect(await boundary.verifyIssued(headerOf(signed))).toEqual({ ok: true, signingDigest: row.patch["signingDigest"] });
  });

  test("印のある journal: 文が渡らない・行を受けられない記録は `unavailable`（鍵は呼ばれない、1 バイトも書かない）", async () => {
    const kit = createSigningKit();
    const other = createSigningKit();
    const { store, config } = await reservedStore(kit);
    const boundary = markedSigningBoundaryOf(store, pid(1));
    const before = bytesOf(config);
    // 文を渡さない呼び出し（今までの 5 つの欄だけ）は、印のある journal では書かない。
    const sent = { network: NET, asset: UPSTREAM.asset, from: getAddress(kit.address), nonce: `0x${"1".repeat(64)}`, validBefore: "1800000200" };
    expect(await store.recordHandoverAuthorization(pid(1), sent)).toBe("unavailable");
    expect(await signUpstream(kit, { recordAuthorization: (each) => store.recordHandoverAuthorization(pid(1), each), lastGuard: boundary.lastGuard })).toMatchObject({ ok: false, reason: "destination_authorization_unrecorded" });
    // 別の鍵（この注文の `created` の署名者でない）で署名しようとすると、行が拒まれて、鍵は呼ばれない。
    expect(await signUpstream(other, { recordAuthorization: boundary.recordAuthorization, lastGuard: boundary.lastGuard })).toMatchObject({ ok: false, reason: "destination_authorization_unrecorded" });
    // 記録した上流の offer と違う宛先・額の offer に署名しようとしても同じ。
    for (const offer of [{ ...UPSTREAM, payTo: `0x${"3".repeat(40)}` }, { ...UPSTREAM, amount: "100001" }]) {
      expect(await signUpstream(kit, { recordAuthorization: boundary.recordAuthorization, lastGuard: boundary.lastGuard, offer }), JSON.stringify(offer)).toMatchObject({ ok: false, reason: "destination_authorization_unrecorded" });
    }
    expect([kit.calls(), other.calls()]).toEqual([0, 0]);
    expect(bytesOf(config)).toBe(before);
    expect(store.handoverSigningRecordOf(pid(1))).toBeUndefined();
    // 正しい署名は 1 回だけ: 2 度目は、署名の前の記録が既にあるので書けず、鍵は呼ばれない。
    expect((await signUpstream(kit, { recordAuthorization: boundary.recordAuthorization, lastGuard: boundary.lastGuard })).ok).toBe(true);
    expect(await signUpstream(kit, { recordAuthorization: boundary.recordAuthorization, lastGuard: boundary.lastGuard })).toMatchObject({ ok: false, reason: "destination_authorization_unrecorded" });
    expect(kit.calls()).toBe(1);
  });

  test("testnet の道は今までどおり: 最後の守りを渡さない署名は、記録の後にそのまま鍵を呼ぶ", async () => {
    const kit = createSigningKit();
    const signed = await signUpstream(kit, { recordAuthorization: async () => "recorded" });
    expect(signed.ok).toBe(true);
    expect(kit.calls()).toBe(1);
    // 記録が書けなければ、今までどおり署名しない。
    expect(await signUpstream(kit, { recordAuthorization: async () => "unavailable" })).toMatchObject({ ok: false, reason: "destination_authorization_unrecorded" });
    expect(kit.calls()).toBe(1);
  });
});

describe("最後の守り: 鍵の呼び出しと同じ同期の区間", () => {
  const recorded: RecordAuthorization = async () => "recorded";
  /** 列を写して、確かめる（署名の口がするのと同じ 2 つの関数）。 */
  const decide = (list: unknown, statement: SigningStatement) => signingGuardDecisionOf(signingGuardSnapshotOf(list), statement);
  /** 「通った」ではない答え。 */
  const FAILING_ANSWERS: Array<[string, () => unknown]> = [
    ["false", () => false],
    ["promise", () => Promise.resolve(true)],
    ["truthy", () => 1],
    ["undefined", () => undefined],
    ["throws", () => {
      throw new Error("boom");
    }],
  ];

  test("guard changes during write: 記録を書いている間に守りの条件が変わったら、鍵は呼ばれない", async () => {
    const kit = createSigningKit();
    // 記録を書く前は成り立ち、書いている間（await の間）に成り立たなくなる条件。
    let holds = true;
    const evaluations: boolean[] = [];
    const guard: SigningGuardCheck[] = [{ name: "condition", holds: () => (evaluations.push(holds), holds) }];
    const record: RecordAuthorization = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      holds = false;
      return "recorded";
    };
    expect(await signUpstream(kit, { recordAuthorization: record, lastGuard: guard })).toEqual({ ok: false, reason: "destination_signing_guard_refused" });
    expect(kit.calls()).toBe(0);
    // 守りは、書いた後の値を見ている。
    expect(evaluations.at(-1)).toBe(false);
    // 対照: 条件が変わらなければ、同じ道で署名する。
    holds = true;
    const steady: RecordAuthorization = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return "recorded";
    };
    expect((await signUpstream(kit, { recordAuthorization: steady, lastGuard: guard })).ok).toBe(true);
    expect(kit.calls()).toBe(1);
  });

  test("guard changes during write（印のある journal）: 署名の前の記録が書けた直後に、控え・追記の失敗・発行の記録が変わったら、鍵は呼ばれない", async () => {
    const changes: Array<[string, (journal: MainnetJournal, store: IntentStore) => void]> = [
      ["控えが、署名の前の記録の行まで進んでいない", (journal) => void vi.spyOn(journal, "syncedCheckpoint").mockReturnValue({ ...journal.syncedCheckpoint(), seq: journal.syncedCheckpoint().seq - 1 })],
      ["追記の失敗が残っている", (journal) => void vi.spyOn(journal, "appendFailure").mockReturnValue({ seq: 1 } as unknown as ReturnType<MainnetJournal["appendFailure"]>)],
    ];
    for (const [name, change] of changes) {
      const kit = createSigningKit();
      const { store, journal } = await reservedStore(kit);
      const boundary = markedSigningBoundaryOf(store, pid(1));
      const record: RecordAuthorization = async (sent, statement) => {
        const outcome = await boundary.recordAuthorization(sent, statement);
        change(journal, store);
        return outcome;
      };
      expect(await signUpstream(kit, { recordAuthorization: record, lastGuard: boundary.lastGuard }), name).toEqual({ ok: false, reason: "destination_signing_guard_refused" });
      expect(kit.calls(), name).toBe(0);
      expect(journal.records.at(-1)!.event, name).toBe("handover_authorization");
      vi.restoreAllMocks();
    }
  });

  test("守りと鍵の呼び出しの間に、microtask は 1 つも走らない（await・callback が無い）", async () => {
    const order: string[] = [];
    const account = privateKeyToAccount(generatePrivateKey());
    const signer = {
      address: account.address,
      signTypedData: (message: unknown): Promise<`0x${string}`> => {
        order.push("key");
        return account.signTypedData(message as Parameters<typeof account.signTypedData>[0]);
      },
    };
    const kit: SigningKit = { address: account.address.toLowerCase(), key: "0x", capability: { network: NET, signer: signer as SigningKit["capability"]["signer"], kind: "real-key" }, calls: () => order.filter((each) => each === "key").length, seen: [] };
    const guard: SigningGuardCheck[] = [
      {
        name: "ordering",
        holds: () => {
          order.push("guard");
          queueMicrotask(() => order.push("microtask"));
          return true;
        },
      },
    ];
    expect((await signUpstream(kit, { recordAuthorization: recorded, lastGuard: guard })).ok).toBe(true);
    expect(order).toEqual(["guard", "key", "microtask"]);
  });

  test("守りは、`true` をそのまま返した時だけ通る（Promise・ほかの値・例外は拒否）。どれか 1 つでも通らなければ署名しない", async () => {
    const statement = {} as SigningStatement;
    const pass: SigningGuardCheck = { name: "pass", holds: () => true };
    expect(decide([pass], statement)).toEqual({ ok: true });
    expect(decide([pass, pass], statement)).toEqual({ ok: true });
    for (const [name, holds] of FAILING_ANSWERS) {
      const check = { name, holds } as unknown as SigningGuardCheck;
      expect(decide([pass, check, pass], statement), name).toEqual({ ok: false, name });
      expect(decide([check], statement), name).toEqual({ ok: false, name });
      const kit = createSigningKit();
      expect(await signUpstream(kit, { recordAuthorization: recorded, lastGuard: [pass, check] }), name).toEqual({ ok: false, reason: "destination_signing_guard_refused" });
      expect(kit.calls(), name).toBe(0);
    }
    // 守りには、これから署名する文が渡る（`this` は検査の object のまま）。
    const kit = createSigningKit();
    const given: SigningStatement[] = [];
    let recordedStatement: SigningStatement | undefined;
    const withThis = {
      name: "sees",
      expected: true,
      holds(this: { expected: boolean }, each: SigningStatement): boolean {
        given.push(each);
        return this.expected;
      },
    };
    const signed = await signUpstream(kit, { recordAuthorization: async (_sent, each) => ((recordedStatement = each), "recorded"), lastGuard: [withThis] });
    expect(signed.ok).toBe(true);
    expect(given).toEqual([recordedStatement]);
    expect(given[0]).toBe(recordedStatement);
  });

  test("通ったかどうかと診断の名前は別: 名前が無い・undefined・空・文字列でない検査は、何を返しても（true でも）通らない", async () => {
    const statement = {} as SigningStatement;
    const pass: SigningGuardCheck = { name: "pass", holds: () => true };
    const names: Array<[string, Record<string, unknown>]> = [
      ["名前の欄が無い", {}],
      ["undefined", { name: undefined }],
      ["空", { name: "" }],
      ["数", { name: 7 }],
      ["null", { name: null }],
      ["object", { name: { toString: () => "x" } }],
    ];
    const answers: Array<[string, () => unknown]> = [...FAILING_ANSWERS, ["true", () => true]];
    for (const [nameCase, nameField] of names) {
      for (const [answer, holds] of answers) {
        const label = `${nameCase} / ${answer}`;
        const check = { ...nameField, holds };
        expect(decide([check], statement), label).toEqual({ ok: false, name: "malformed_check_0" });
        expect(decide([pass, check], statement), label).toEqual({ ok: false, name: "malformed_check_1" });
        const kit = createSigningKit();
        let records = 0;
        expect(await signUpstream(kit, { recordAuthorization: async () => ((records += 1), "recorded"), lastGuard: [pass, check] }), label).toEqual({ ok: false, reason: "destination_signing_guard_refused" });
        // 形の違う列は、署名の前の記録を書く前に断る。
        expect([kit.calls(), records], label).toEqual([0, 0]);
      }
    }
    // 検査そのものの形が違う（object でない・`holds` が関数でない）。
    const entries: unknown[] = [undefined, null, 7, "check", () => true, { name: "no-holds" }, { name: "holds-true", holds: true }, { name: "holds-promise", holds: Promise.resolve(true) }];
    for (const entry of entries) {
      expect(decide([entry], statement), String(entry)).toEqual({ ok: false, name: "malformed_check_0" });
      const kit = createSigningKit();
      expect(await signUpstream(kit, { recordAuthorization: recorded, lastGuard: [pass, entry] }), String(entry)).toEqual({ ok: false, reason: "destination_signing_guard_refused" });
      expect(kit.calls(), String(entry)).toBe(0);
    }
  });

  test("渡された守りの列が空・配列でない・読めないなら署名しない（記録も書かない）。守りを渡さない署名（testnet）は今までどおり", async () => {
    const statement = {} as SigningStatement;
    const unreadable = new Proxy([{ name: "pass", holds: () => true }], {
      get: (target, key, receiver) => {
        if (key === "length") throw new Error("unreadable");
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    const lists: Array<[string, unknown]> = [["空", []], ["null", null], ["object", { 0: { name: "pass", holds: () => true }, length: 1 }], ["文字列", "guard"], ["関数", () => true], ["読めない", unreadable]];
    for (const [name, list] of lists) {
      expect(decide(list, statement), name).toEqual({ ok: false, name: "guard_list_malformed" });
      const kit = createSigningKit();
      let records = 0;
      expect(await signUpstream(kit, { recordAuthorization: async () => ((records += 1), "recorded"), lastGuard: list }), name).toEqual({ ok: false, reason: "destination_signing_guard_refused" });
      expect([kit.calls(), records], name).toEqual([0, 0]);
    }
    // 守りを渡さない（`undefined`）署名は、今までどおり記録の後に鍵を呼ぶ。
    const kit = createSigningKit();
    expect((await signUpstream(kit, { recordAuthorization: recorded, lastGuard: undefined })).ok).toBe(true);
    expect((await signUpstream(kit, { recordAuthorization: recorded })).ok).toBe(true);
    expect(kit.calls()).toBe(2);
  });

  test("proxy iterator: 守りの列は組み立ての時に写す。記録を書き始めた後、列（iterator・添え字・length）には 1 度も触れない", async () => {
    const kit = createSigningKit();
    let condition = true;
    let writing = false;
    const touchedAfterWrite: PropertyKey[] = [];
    const list = new Proxy([{ name: "condition", holds: () => condition }], {
      get: (target, key, receiver) => {
        // 記録の後に列へ触れる実装なら、ここで条件を変えられる（最後の検査が通った後に、鍵の前で）。
        if (writing) {
          touchedAfterWrite.push(key);
          condition = false;
        }
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    let conditionAtKey: boolean | undefined;
    const signer = { address: getAddress(kit.address), signTypedData: (message: unknown) => ((conditionAtKey = condition), kit.capability.signer.signTypedData(message as never)) };
    const record: RecordAuthorization = async () => ((writing = true), "recorded");
    expect((await signUpstream(kit, { recordAuthorization: record, lastGuard: list, signer: signer as never })).ok).toBe(true);
    expect(touchedAfterWrite).toEqual([]);
    // 鍵が呼ばれた時、最後の守りが見た条件はそのまま。
    expect(conditionAtKey).toBe(true);
  });

  test("signer getter: 署名器のアドレスと署名の関数は組み立ての時に 1 度だけ読む。記録を書き始めた後、署名器の欄は読まない", async () => {
    const kit = createSigningKit();
    let condition = true;
    let writing = false;
    const readsAfterWrite: string[] = [];
    let functionReads = 0;
    let conditionAtKey: boolean | undefined;
    const sign = (message: unknown) => ((conditionAtKey = condition), kit.capability.signer.signTypedData(message as never));
    const signer = {
      get address() {
        if (writing) readsAfterWrite.push("address");
        return getAddress(kit.address);
      },
      get signTypedData() {
        functionReads += 1;
        // 最後の守りの後に getter が走る実装なら、ここで条件を変えられる。
        if (writing) {
          readsAfterWrite.push("signTypedData");
          condition = false;
        }
        return sign;
      },
    };
    const record: RecordAuthorization = async () => ((writing = true), "recorded");
    expect((await signUpstream(kit, { recordAuthorization: record, lastGuard: [{ name: "condition", holds: () => condition }], signer: signer as never })).ok).toBe(true);
    expect(readsAfterWrite).toEqual([]);
    expect(functionReads).toBe(1);
    expect(conditionAtKey).toBe(true);
    expect(kit.calls()).toBe(1);
  });

  test("守りの列を記録の待ちの間に書き換えても届かない（写しは組み立ての時）: 足した検査・差し替えた関数・消した検査は使わず、渡した時の検査を使う", async () => {
    const kit = createSigningKit();
    const calls: string[] = [];
    const first = { name: "first", holds: () => (calls.push("first"), true) };
    const second = { name: "second", holds: () => (calls.push("second"), true) };
    const list: Array<{ name: string; holds: () => boolean }> = [first, second];
    const record: RecordAuthorization = async () => {
      // 待ちの間: 必ず通らない検査を足し、元の検査の関数と名前を書き換え、1 つ消す。
      list.push({ name: "added", holds: () => (calls.push("added"), false) });
      first.holds = () => (calls.push("replaced"), false);
      first.name = "";
      list.splice(1, 1);
      return "recorded";
    };
    expect((await signUpstream(kit, { recordAuthorization: record, lastGuard: list })).ok).toBe(true);
    expect(calls).toEqual(["first", "second"]);
    expect(kit.calls()).toBe(1);
    // 逆も同じ: 渡した時に通らない検査を、待ちの間に通る検査へ書き換えても、署名しない。
    const failing = { name: "failing", holds: () => false };
    const loosened: RecordAuthorization = async () => ((failing.holds = () => true), "recorded");
    expect(await signUpstream(kit, { recordAuthorization: loosened, lastGuard: [failing] })).toEqual({ ok: false, reason: "destination_signing_guard_refused" });
    expect(kit.calls()).toBe(1);
  });

  test("守りの列の欄は 1 度だけ読む: 「あるか」と「中身」は同じ 1 回の読みで決まる（読むたびに違う値を返す引数でも）", async () => {
    const kit = createSigningKit();
    const pass = [{ name: "pass", holds: () => true }];
    const message = { from: getAddress(kit.address), to: getAddress(UPSTREAM_PAY_TO), value: BigInt(UPSTREAM.amount), validAfter: BigInt(Math.floor(Date.now() / 1000)) - 60n, validBefore: BigInt(Math.floor(Date.now() / 1000)) + 60n, nonce: `0x${"ab".repeat(32)}` };
    const typed = { domain: { name: UPSTREAM.extra.name, version: UPSTREAM.extra.version, chainId: Number(CHAIN_ID), verifyingContract: getAddress(USDC) }, types: { TransferWithAuthorization: [{ name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" }, { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }] }, primaryType: "TransferWithAuthorization", message };
    const run = async (values: unknown[]): Promise<{ reads: number; calls: number; outcome: string }> => {
      let reads = 0;
      let calls = 0;
      const args = {
        signer: { address: getAddress(kit.address), signTypedData: async () => ((calls += 1), "0x00") },
        destination: { network: NET, asset: USDC, tokenDomain: { name: UPSTREAM.extra.name, version: UPSTREAM.extra.version } },
        offer: UPSTREAM,
        now: Date.now,
        recordAuthorization: recorded,
        get lastGuard() {
          reads += 1;
          return values[Math.min(reads, values.length) - 1];
        },
      };
      const rebuilt = createRebuildingSigner(args as never);
      rebuilt.arm();
      const outcome = await rebuilt.signer.signTypedData(typed as never).then(() => "signed", (error: { reason?: string }) => String(error.reason));
      return { reads, calls, outcome };
    };
    // 1 度目が `undefined`（守りなし）、2 度目が必ず通らない列: 1 度目の読みに従う（守りなしで署名）。
    expect(await run([undefined, [{ name: "never", holds: () => false }]])).toEqual({ reads: 1, calls: 1, outcome: "signed" });
    // 逆: 1 度目が通る列、2 度目が `undefined`: 1 度目の列で確かめて署名する（2 度目を読めば、形の違う列として断る）。
    expect(await run([pass, undefined])).toEqual({ reads: 1, calls: 1, outcome: "signed" });
    // 1 度目が必ず通らない列、2 度目が通る列: 署名しない。
    expect(await run([[{ name: "never", holds: () => false }], pass])).toEqual({ reads: 1, calls: 0, outcome: "destination_signing_guard_refused" });
  });

  test("鍵に渡る typed data は、共有の組み立てが作った凍った object。その digest は、記録した `signingDigest` と同じ", async () => {
    const kit = createSigningKit();
    let statement: SigningStatement | undefined;
    const signed = await signUpstream(kit, { recordAuthorization: async (_sent, each) => ((statement = each), "recorded") });
    expect(signed.ok).toBe(true);
    const given = kit.seen[0] as { domain: object; types: { EIP712Domain: object[]; TransferWithAuthorization: object[] }; message: object };
    expect(hashTypedData(given as never).toLowerCase()).toBe(statement!.signingDigest);
    expect(given).toEqual(eip3009SigningOf(statement!)!.typedData);
    for (const part of [given, given.domain, given.types, given.types.EIP712Domain, given.types.TransferWithAuthorization, ...given.types.EIP712Domain, ...given.types.TransferWithAuthorization, given.message]) expect(Object.isFrozen(part)).toBe(true);
    // 鍵の側が書き換えようとしても、変わらない。
    expect(() => {
      "use strict";
      (given.message as { value: bigint }).value = 1n;
    }).toThrow(TypeError);
  });

  test("store の守り（`authorization_recorded`・`checkpoint_synced`）: それぞれの条件", async () => {
    const kit = createSigningKit();
    const { store, journal } = await reservedStore(kit);
    const boundary = markedSigningBoundaryOf(store, pid(1));
    const [recordedCheck, syncedCheck] = store.signingGuardFor(pid(1));
    expect(store.signingGuardFor(pid(1)).map((check) => check.name)).toEqual(["authorization_recorded", "checkpoint_synced"]);
    const anyStatement = { signingDigest: `0x${"0".repeat(64)}` } as SigningStatement;
    // 署名の前の記録が無い間は、どちらも成り立たない。
    expect([recordedCheck!.holds(anyStatement), syncedCheck!.holds(anyStatement)]).toEqual([false, false]);
    let statement: SigningStatement | undefined;
    const signed = await signUpstream(kit, { recordAuthorization: (sent, each) => ((statement = each), boundary.recordAuthorization(sent, each)), lastGuard: boundary.lastGuard });
    expect(signed.ok).toBe(true);
    // 記録の後: 同じ digest の文だけが通る。
    expect([recordedCheck!.holds(statement!), syncedCheck!.holds(statement!)]).toEqual([true, true]);
    expect(recordedCheck!.holds({ ...statement!, signingDigest: `0x${"1".repeat(64)}` })).toBe(false);
    // 別の注文・知らない注文の守りは成り立たない。
    expect(store.signingGuardFor(pid(2)).map((check) => check.holds(statement!))).toEqual([false, false]);
    // 控え: 行の seq ちょうどまで進んでいれば成り立ち、1 つ手前なら成り立たない。
    const seq = store.handoverSigningRecordOf(pid(1))!.seq;
    const checkpoint = journal.syncedCheckpoint();
    vi.spyOn(journal, "syncedCheckpoint").mockReturnValue({ ...checkpoint, seq });
    expect(syncedCheck!.holds(statement!)).toBe(true);
    vi.spyOn(journal, "syncedCheckpoint").mockReturnValue({ ...checkpoint, seq: seq - 1 });
    expect(syncedCheck!.holds(statement!)).toBe(false);
    vi.restoreAllMocks();
    vi.spyOn(journal, "appendFailure").mockReturnValue({ seq } as unknown as ReturnType<MainnetJournal["appendFailure"]>);
    expect(syncedCheck!.holds(statement!)).toBe(false);
    vi.restoreAllMocks();
    expect(syncedCheck!.holds(statement!)).toBe(true);
    // 発行の記録の後は、もう署名できない。
    const verified = await boundary.verifyIssued(headerOf(signed));
    expect(verified.ok).toBe(true);
    expect(await store.recordHandoverIssued(pid(1), { headerName: "PAYMENT-SIGNATURE", headerSha256: "e".repeat(64), expiresAtMs: 1_800_000_200_000, storedBytes: 612, signingDigest: statement!.signingDigest })).toBe("recorded");
    expect(recordedCheck!.holds(statement!)).toBe(false);
    // journal の無い store（再生だけ）では、控えの守りは成り立たない（署名しない）。
    const replayed = IntentStore.replayMarked(journal.records.slice(0, -1));
    expect(decide([replayed.signingGuardFor(pid(1))[0]!], statement!)).toEqual({ ok: true });
    expect(decide(replayed.signingGuardFor(pid(1)), statement!)).toEqual({ ok: false, name: "checkpoint_synced" });
  });
});

describe("発行の前の照らし合わせ: 作った credential から、digest と署名者を独立に確かめる", () => {
  async function signedOrder(): Promise<{ kit: SigningKit; store: IntentStore; journal: MainnetJournal; header: string; boundary: ReturnType<typeof markedSigningBoundaryOf> }> {
    const kit = createSigningKit();
    const { store, journal } = await reservedStore(kit);
    const boundary = markedSigningBoundaryOf(store, pid(1));
    const signed = await signUpstream(kit, { recordAuthorization: boundary.recordAuthorization, lastGuard: boundary.lastGuard });
    return { kit, store, journal, header: headerOf(signed), boundary };
  }

  test("正しい credential は通る。記録の無い注文は確かめられない", async () => {
    const { store, header, boundary } = await signedOrder();
    expect(await boundary.verifyIssued(header)).toEqual({ ok: true, signingDigest: store.handoverSigningRecordOf(pid(1))!.signingDigest });
    expect(await markedSigningBoundaryOf(store, pid(2)).verifyIssued(header)).toEqual({ ok: false, problem: "signing_record_missing" });
  });

  test("digest mismatch: credential の中の authorization の欄が、記録した文と 1 つでも違えば公開しない（同じ鍵の正しい署名でも）", async () => {
    const { kit, header, boundary } = await signedOrder();
    const authorization = decode(header).payload.authorization;
    // 同じ鍵（この注文の署名者）が、別の nonce・別の額に付けた正しい署名: 署名者は合うので、止めるのは digest の照らし合わせだけ。
    for (const change of [{ nonce: `0x${"5".repeat(64)}` }, { value: String(BigInt(authorization["value"]!) + 1n) }]) {
      expect(await boundary.verifyIssued(await resigned(header, kit.key, change)), `same key ${JSON.stringify(change)}`).toEqual({ ok: false, problem: "credential_digest_mismatch" });
    }
    expect((await boundary.verifyIssued(await resigned(header, kit.key))).ok).toBe(true);
    const key = generatePrivateKey();
    const changes: Array<Record<string, string>> = [
      { nonce: `0x${"5".repeat(64)}` },
      { value: String(BigInt(authorization["value"]!) + 1n) },
      { to: getAddress(`0x${"3".repeat(40)}`) },
      { validBefore: String(BigInt(authorization["validBefore"]!) + 1n) },
      { validAfter: String(BigInt(authorization["validAfter"]!) + 1n) },
      { from: privateKeyToAccount(key).address },
    ];
    for (const change of changes) expect(await boundary.verifyIssued(await resigned(header, key, change)), JSON.stringify(change)).toEqual({ ok: false, problem: "credential_digest_mismatch" });
    // 署名はそのままで、欄だけを差し替えた credential も同じ。
    const decoded = decode(header);
    expect(await boundary.verifyIssued(encode({ ...decoded, payload: { ...decoded.payload, authorization: { ...authorization, nonce: `0x${"5".repeat(64)}` } } }))).toEqual({ ok: false, problem: "credential_digest_mismatch" });
  });

  test("別の鍵の署名: 文は記録と同じでも、復元した署名者が違えば公開しない", async () => {
    const { header, boundary } = await signedOrder();
    expect(await boundary.verifyIssued(await resigned(header, generatePrivateKey()))).toEqual({ ok: false, problem: "credential_signer_mismatch" });
  });

  test("解けない credential は公開しない（base64 でない字・JSON でない・authorization の形でない・復元できない署名・正準でない数）", async () => {
    const { header, boundary } = await signedOrder();
    const decoded = decode(header);
    const authorization = decoded.payload.authorization;
    const unreadable: Array<[string, string]> = [
      ["空", ""],
      ["base64 でない字が混ざる", `${header.slice(0, 10)}!${header.slice(10)}`],
      ["前に空白", ` ${header}`],
      ["後ろに改行", `${header}\n`],
      ["base64url の字", header.replace(/[+/]/g, "-").concat("-")],
      ["JSON でない", Buffer.from("not json", "utf8").toString("base64")],
      ["JSON の配列", encode([decoded])],
      ["payload が無い", encode({ x402Version: 2 })],
      ["署名が無い", encode({ ...decoded, payload: { authorization } })],
      ["復元できない署名", encode({ ...decoded, payload: { authorization, signature: "0x1234" } })],
      ["先頭に 0 のある額", encode({ ...decoded, payload: { ...decoded.payload, authorization: { ...authorization, value: `0${authorization["value"]}` } } })],
      ["アドレスでない from", encode({ ...decoded, payload: { ...decoded.payload, authorization: { ...authorization, from: "0x1234" } } })],
    ];
    for (const [name, value] of unreadable) expect(await boundary.verifyIssued(value), name).toEqual({ ok: false, problem: "credential_unreadable" });
    // 対照: 同じ中身を同じ書き方で詰め直した credential は、同じ字の列になって通る。
    expect(encode(decoded)).toBe(header);
    expect((await boundary.verifyIssued(encode(decoded))).ok).toBe(true);
  });

  test("符号化は 1 通りだけ: 正準でない base64・書き方の違う JSON・重複した鍵は、解いた中身が同じでも公開しない", async () => {
    const { header, boundary } = await signedOrder();
    const decoded = decode(header);
    const text = JSON.stringify(decoded);
    const b64 = (value: string): string => Buffer.from(value, "utf8").toString("base64");
    // 詰め物（`=`）で終わる、通る credential を作る（resource の説明の長さで合わせる。説明は受ける欄）。
    const resource = decoded["resource"] as Record<string, unknown>;
    const canonical = ["a", "aa", "aaa"].map((description) => encode({ ...decoded, resource: { ...resource, description } })).find((each) => each.endsWith("="))!;
    expect((await boundary.verifyIssued(canonical)).ok).toBe(true);
    // 正準でない base64: 詰め物を外した形と、最後の字の余りのビットを立てた形（どちらも、緩い復号では同じバイト列になる）。
    const index = canonical.indexOf("=") - 1;
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    const twisted = `${canonical.slice(0, index)}${alphabet[alphabet.indexOf(canonical[index]!) + 1]}${canonical.slice(index + 1)}`;
    const stripped = canonical.replace(/=+$/, "");
    for (const variant of [twisted, stripped]) {
      expect(variant).not.toBe(canonical);
      expect(Buffer.from(variant, "base64").equals(Buffer.from(canonical, "base64"))).toBe(true);
    }
    expect(text).toContain('"x402Version":2');
    const cases: Array<[string, string]> = [
      ["余りのビットを立てた base64", twisted],
      ["詰め物を外した base64", stripped],
      ["後ろに空白のある JSON", b64(`${text} `)],
      ["整形した JSON", b64(JSON.stringify(decoded, null, 1))],
      ["数を別の書き方にした JSON", b64(text.replace('"x402Version":2', '"x402Version":2.0'))],
      // 重複した鍵（後の値が勝つ: 解いた中身は元と同じ）。
      ["重複した鍵", b64(text.replace('"x402Version":2', '"x402Version":1,"x402Version":2'))],
    ];
    for (const [name, value] of cases) expect(await boundary.verifyIssued(value), name).toEqual({ ok: false, problem: "credential_unreadable" });
    // 正しくない UTF-8: resource の説明（受ける欄）の中の U+FFFD（EF BF BD）を、単独の継続バイト・切れた列に替える。緩い復号はどれも U+FFFD に
    // 読み替えるので、JSON の字は通る credential と同じになる。先頭の BOM も同じ（緩い復号は読み飛ばす）。
    const withReplacement = Buffer.from(JSON.stringify({ ...decoded, resource: { ...resource, description: "a�" } }), "utf8");
    expect((await boundary.verifyIssued(withReplacement.toString("base64"))).ok).toBe(true);
    const at = withReplacement.indexOf(Buffer.from([0xef, 0xbf, 0xbd]));
    for (const bad of [[0x80], [0xff], [0xc3], [0xed, 0xa0, 0x80]]) {
      const bytes = Buffer.concat([withReplacement.subarray(0, at), Buffer.from(bad), withReplacement.subarray(at + 3)]);
      expect(bytes.toString("utf8"), String(bad)).toContain("�");
      expect(bytes.toString("base64")).toBe(Buffer.from(bytes.toString("base64"), "base64").toString("base64"));
      expect(await boundary.verifyIssued(bytes.toString("base64")), String(bad)).toEqual({ ok: false, problem: "credential_unreadable" });
    }
    expect(await boundary.verifyIssued(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, "utf8")]).toString("base64"))).toEqual({ ok: false, problem: "credential_unreadable" });
  });

  test("欄の集合は閉じている: 外側・payload・authorization に足した欄は公開しない。外側の欄は記録と同じ", async () => {
    const { header, boundary } = await signedOrder();
    const decoded = decode(header);
    const { payload } = decoded;
    expect(Object.keys(decoded).sort()).toEqual(["accepted", "payload", "resource", "x402Version"]);
    const unreadable: Array<[string, unknown]> = [
      ["外側に足した欄", { ...decoded, extensions: {} }],
      ["payload に足した欄", { ...decoded, payload: { ...payload, extra: 1 } }],
      ["authorization に足した欄", { ...decoded, payload: { ...payload, authorization: { ...payload.authorization, extra: "1" } } }],
      ["accepted が無い", { x402Version: 2, payload, resource: decoded["resource"] }],
      ["版が無い", { accepted: decoded["accepted"], payload, resource: decoded["resource"] }],
      ["数の額", { ...decoded, payload: { ...payload, authorization: { ...payload.authorization, value: Number(payload.authorization["value"]) } } }],
      ["文字列でない from", { ...decoded, payload: { ...payload, authorization: { ...payload.authorization, from: 7 } } }],
      ["文字列でない to", { ...decoded, payload: { ...payload, authorization: { ...payload.authorization, to: [payload.authorization["to"]] } } }],
      ["文字列でない nonce", { ...decoded, payload: { ...payload, authorization: { ...payload.authorization, nonce: null } } }],
      ["文字列でない署名", { ...decoded, payload: { ...payload, signature: [payload.signature] } }],
    ];
    for (const [name, value] of unreadable) expect(await boundary.verifyIssued(encode(value)), name).toEqual({ ok: false, problem: "credential_unreadable" });
    const accepted = decoded["accepted"] as Record<string, unknown>;
    const resource = decoded["resource"] as Record<string, unknown>;
    const mismatched: Array<[string, unknown]> = [
      ["版が 1", { ...decoded, x402Version: 1 }],
      ["版が文字列", { ...decoded, x402Version: "2" }],
      ["accepted の network が違う", { ...decoded, accepted: { ...accepted, network: "eip155:1" } }],
      ["accepted の scheme が違う", { ...decoded, accepted: { ...accepted, scheme: "upto" } }],
      ["accepted の額が違う", { ...decoded, accepted: { ...accepted, amount: "1" } }],
      ["accepted に足した欄", { ...decoded, accepted: { ...accepted, extra2: 1 } }],
      ["accepted の欄が欠けた", { ...decoded, accepted: { ...accepted, extra: undefined } }],
      ["accepted の extra が違う", { ...decoded, accepted: { ...accepted, extra: { name: "USD Coin", version: "1" } } }],
      ["resource の URL が違う", { ...decoded, resource: { ...resource, url: "https://other.example/v1/paid" } }],
      ["resource に足した欄", { ...decoded, resource: { ...resource, extra: "x" } }],
      ["resource の説明が文字列でない", { ...decoded, resource: { ...resource, description: 7 } }],
      ["resource が object でない", { ...decoded, resource: URL_A }],
    ];
    for (const [name, value] of mismatched) expect(await boundary.verifyIssued(encode(value)), name).toEqual({ ok: false, problem: "credential_envelope_mismatch" });
    // 対照: accepted の鍵の順だけが違う・resource に文字列の説明がある・resource が無い credential は通る（中身は記録と同じ）。
    const reordered = Object.fromEntries(Object.entries(accepted).reverse());
    expect((await boundary.verifyIssued(encode({ ...decoded, accepted: reordered }))).ok).toBe(true);
    expect((await boundary.verifyIssued(encode({ ...decoded, resource: { ...resource, description: "paid", mimeType: "application/json" } }))).ok).toBe(true);
    expect((await boundary.verifyIssued(encode({ x402Version: 2, accepted, payload }))).ok).toBe(true);
  });

  test("署名の符号化は 1 通りだけ: high-S・v が 0/1 の変種・長さの違う変種・大文字の hex は、同じ署名者を復元できても公開しない", async () => {
    const { kit, header, boundary } = await signedOrder();
    const decoded = decode(header);
    const signature = decoded.payload.signature;
    expect(signature).toMatch(/^0x[0-9a-f]{128}(1b|1c)$/);
    const r = signature.slice(2, 66);
    const s = signature.slice(66, 130);
    const v = signature.slice(130);
    const ORDER = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
    const highS = (ORDER - BigInt(`0x${s}`)).toString(16).padStart(64, "0");
    const flipped = v === "1b" ? "1c" : "1b";
    const digest = (await boundary.verifyIssued(header)) as { signingDigest: `0x${string}` };
    const variants: Array<[string, string, boolean]> = [
      ["high-S（v を反転）", `0x${r}${highS}${flipped}`, true],
      ["v が 0/1", `0x${r}${s}${v === "1b" ? "00" : "01"}`, true],
      ["v の無い 64 バイト", `0x${r}${s}`, false],
      ["大文字の hex", `0x${(r + s).toUpperCase()}${v}`, true],
      ["0X の接頭辞", `0X${r}${s}${v}`, false],
      ["後ろに 1 バイト足した", `${signature}00`, false],
      ["奇数の長さ", `${signature}0`, false],
      ["v が 29", `0x${r}${s}1d`, false],
      // 長さだけが違う（小文字の hex で、v で終わる）。
      ["前に 1 バイト足した 66 バイト", `0x00${r}${s}${v}`, false],
      ["r を 1 バイト削った 64 バイト", `0x${r.slice(2)}${s}${v}`, false],
      ["v だけ", `0x${v}`, false],
    ];
    for (const [name, variant, recoversSame] of variants) {
      // 緩い復元（viem）は、この変種からも同じ署名者を復元する（だから、形を先に確かめる）。
      if (recoversSame) expect((await recoverAddress({ hash: digest.signingDigest, signature: variant as `0x${string}` })).toLowerCase(), name).toBe(kit.address);
      expect(await boundary.verifyIssued(encode({ ...decoded, payload: { ...decoded.payload, signature: variant } })), name).toEqual({ ok: false, problem: "credential_unreadable" });
    }
  });

  test("vault のファイルが無くなった後も、journal の行だけから確かめられる: 記録と違う nonce の credential は拒み、記録した credential は通る", async () => {
    const { journal, header } = await signedOrder();
    // 行だけから作り直した store（credential の保管先は読まない）。
    const fromRows = IntentStore.replayMarked(journal.records);
    const boundary = markedSigningBoundaryOf(fromRows, pid(1));
    expect((await boundary.verifyIssued(header)).ok).toBe(true);
    expect(await boundary.verifyIssued(await resigned(header, generatePrivateKey(), { nonce: `0x${"6".repeat(64)}` }))).toEqual({ ok: false, problem: "credential_digest_mismatch" });
  });

  test("発行の手順の全体: 予約 → 記録 → 守り → 鍵 1 回 → 照らし合わせ → 発行の記録（`signingDigest` 付き）", async () => {
    const kit = createSigningKit();
    const { store, journal } = await reservedStore(kit);
    // 予約は済んでいるので、署名の口から。
    const boundary = markedSigningBoundaryOf(store, pid(1));
    const signed = await signUpstream(kit, { recordAuthorization: boundary.recordAuthorization, lastGuard: boundary.lastGuard });
    const verified = await boundary.verifyIssued(headerOf(signed));
    expect(verified.ok).toBe(true);
    expect(await store.recordHandoverIssued(pid(1), { headerName: "PAYMENT-SIGNATURE", headerSha256: "e".repeat(64), expiresAtMs: 1_800_000_200_000, storedBytes: 612, signingDigest: (verified as { signingDigest: string }).signingDigest })).toBe("recorded");
    expect(kit.calls()).toBe(1);
    expect(journal.records.slice(-2).map((record) => record.event)).toEqual(["handover_authorization", "handover_issued"]);
    expect(journal.records.at(-1)!.patch["signingDigest"]).toBe(journal.records.at(-2)!.patch["signingDigest"]);
    expect(store.statusOf(pid(1))).toBe("credential_issued");
    // 予約から始める道（別の注文）でも同じ。
    await appendAll(store, happyTo(2, "source_settled", kit.address));
    expect(await issueThroughBoundary(store, 2, kit)).toMatchObject({ reserved: "reserved", recorded: "recorded" });
    expect(kit.calls()).toBe(2);
  });
});

/*
 * 発行の手順（core の `issue()`）の配線だけを確かめる。core はまだ印のある行を書かないので（P-T5b）、testnet の harness の store に
 * 「印のある journal の store として答える」差し替えを当てて、core が境目の 4 つの口（同一性・記録・最後の守り・照らし合わせ）を使うことを見る。
 * 印のある journal の実際の道での確かめは P-T5b。
 */
describe("発行の手順の配線（core の `issue()`）", () => {
  const ALICE = "alice";
  const IDENTITY = `x402-auth|${NET}|${USDC}|0x${"7".repeat(40)}|0x${"8".repeat(64)}`;
  let workDir: string;
  const opened: Harness[] = [];
  afterEach(async () => {
    while (opened.length > 0) await opened.pop()!.close().catch(() => undefined);
    if (workDir !== undefined) await removeWorkDir(workDir);
  });

  interface Marking {
    readonly identity?: string | undefined;
    readonly record?: ReturnType<IntentStore["handoverSigningRecordOf"]>;
  }
  const SENTINEL_GUARD: readonly SigningGuardCheck[] = Object.freeze([{ name: "sentinel", holds: () => true }]);
  /** harness の上流の offer（SDK が有効の範囲を作るための `maxTimeoutSeconds` を足したもの。注文は、これを上流の offer として記録する）。 */
  const WIRING_OFFER = { ...UPSTREAM_OFFER, maxTimeoutSeconds: 60 };

  /** 決済まで進む注文を買う（`marking` があれば、store が印のある journal の store として答える）。 */
  async function buyWith(marking: Marking | undefined, value: string, issuedOf?: () => unknown): Promise<{ h: Harness; paymentId: string; result: unknown }> {
    workDir = await makeWorkDir("mainnet-signing-wiring-");
    const wide = { purchasesPerMinutePerSource: 100, purchasesPerMinuteGlobal: 100, quotesPerMinutePerSource: 100, quotesPerMinuteGlobal: 100, perHostPerMinute: 100 };
    const h = await openHarness(workDir, { limits: wide });
    opened.push(h);
    if (marking !== undefined) {
      Object.defineProperty(h.store, "marked", { get: () => true });
      vi.spyOn(h.store, "markedIssuanceIdentityFor").mockReturnValue(marking.identity);
      vi.spyOn(h.store, "handoverSigningRecordOf").mockReturnValue(marking.record);
      vi.spyOn(h.store, "signingGuardFor").mockReturnValue(SENTINEL_GUARD);
    }
    h.outbound.offers = [WIRING_OFFER];
    h.outbound.issueImpl = async () => ({ ok: true, issued: issuedOf === undefined ? { name: "PAYMENT-SIGNATURE", value, expiresAtMs: T0 + 600_000 } : issuedOf() }) as never;
    const created = (await h.core.open({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: HARNESS_URL })) as HandoverOrderCreated;
    expect(created.kind).toBe("created");
    const result = await h.core.purchase({ principalId: ALICE, pay: "usdc", order: ORDER_A, url: HARNESS_URL, presented: presentedFor(created.offer, h.clock.now()) });
    return { h, paymentId: created.paymentId, result };
  }
  const lastRowOf = (h: Harness) => h.journal.records.at(-1)!;

  /** 使い捨ての鍵で作った本物の credential と、その署名の前の記録。 */
  async function realCredential(): Promise<{ header: string; record: NonNullable<Marking["record"]> }> {
    const kit = createSigningKit();
    let statement: SigningStatement | undefined;
    // harness の注文が記録する上流の offer と URL で作る（照らし合わせは、credential の外側の欄もそれと比べる）。
    const signed = await signUpstream(kit, { recordAuthorization: async (_sent, each) => ((statement = each), "recorded"), offer: WIRING_OFFER as unknown as Record<string, unknown>, url: HARNESS_URL });
    return { header: headerOf(signed), record: { seq: 1, network: statement!.network, asset: statement!.asset, statement: { domain: statement!.domain, message: statement!.message }, signingDigest: statement!.signingDigest } };
  }

  test("同一性が無い（束縛の記録が無い）注文は発行しない: 予約も署名もしない", async () => {
    const { h } = await buyWith({ identity: undefined }, BEARER_CANARY);
    expect(h.outbound.issueCalls).toBe(0);
    expect(h.journal.records.some((row) => row.event === "handover_issuance_reserved")).toBe(false);
    expect(lastRowOf(h).patch["reason"]).toBe("handover_inbound_identity_missing");
    expect(vaultFilesOf(h)).toEqual([]);
  });

  test("予約の鍵は store の同一性（取引の hash を含まない）。署名の口には、記録の口（文を渡す）と最後の守りが渡る", async () => {
    const { header, record } = await realCredential();
    const { h, paymentId } = await buyWith({ identity: IDENTITY, record }, header);
    expect(h.journal.records.find((row) => row.event === "handover_issuance_reserved")!.patch["inboundIdentity"]).toBe(IDENTITY);
    const args = h.outbound.issueArgs[0]!;
    // store の列が先、core が足す検査（承認した上流の一覧。タスク P-T7）が後。
    expect(args.lastGuard![0]).toBe(SENTINEL_GUARD[0]);
    expect(args.lastGuard!.map((check) => check.name)).toEqual(["sentinel", "upstream_approved"]);
    // 記録の口は、文をそのまま store に渡す。
    const spy = vi.spyOn(h.store, "recordHandoverAuthorization").mockResolvedValue("recorded");
    const sent = { network: NET, asset: USDC, from: record.statement.message.from, nonce: record.statement.message.nonce, validBefore: record.statement.message.validBefore };
    const statement = { ...record.statement, network: record.network, asset: record.asset, signingDigest: record.signingDigest };
    await args.recordAuthorization!(sent, statement);
    expect(spy).toHaveBeenCalledWith(paymentId, sent, statement);
  });

  test("照らし合わせを通った credential だけを保管し、発行の記録に `signingDigest` を渡す", async () => {
    const { header, record } = await realCredential();
    const workSpy: Array<unknown> = [];
    const original = IntentStore.prototype.recordHandoverIssued;
    const spy = vi.spyOn(IntentStore.prototype, "recordHandoverIssued").mockImplementation(function (this: IntentStore, paymentId, issued) {
      workSpy.push(issued);
      return original.call(this, paymentId, issued);
    });
    const { h, paymentId } = await buyWith({ identity: IDENTITY, record }, header);
    spy.mockRestore();
    expect(workSpy).toHaveLength(1);
    expect(workSpy[0]).toMatchObject({ headerName: "PAYMENT-SIGNATURE", signingDigest: record.signingDigest });
    expect(h.store.statusOf(paymentId)).toBe("credential_issued");
    expect(vaultFilesOf(h)).toHaveLength(1);
  });

  test("rail が返した header の値は 1 度だけ読む: 確かめた値が、保管・発行の記録・応答に出る値（2 度目の読みで別の値を返す rail でも）", async () => {
    const { header, record } = await realCredential();
    const other = await realCredential();
    const reads = { name: 0, value: 0, expiresAtMs: 0 };
    const issued = {
      get name() {
        reads.name += 1;
        return reads.name === 1 ? "PAYMENT-SIGNATURE" : "X-OTHER";
      },
      // 1 度目は記録と合う credential、2 度目からは別の（形は正しい）credential。
      get value() {
        reads.value += 1;
        return reads.value === 1 ? header : other.header;
      },
      get expiresAtMs() {
        reads.expiresAtMs += 1;
        return reads.expiresAtMs === 1 ? T0 + 600_000 : T0 + 900_000;
      },
    };
    const { h, paymentId, result } = await buyWith({ identity: IDENTITY, record }, header, () => issued);
    expect(reads).toEqual({ name: 1, value: 1, expiresAtMs: 1 });
    expect(h.store.statusOf(paymentId)).toBe("credential_issued");
    // 保管したファイル・発行の行・応答は、確かめた値。
    const stored = readFileSync(vaultFileOf(h, paymentId), "utf8");
    expect(stored).toContain(header);
    expect(stored).not.toContain(other.header);
    const row = h.journal.records.at(-1)!;
    expect(row.event).toBe("handover_issued");
    expect(row.patch).toMatchObject({ headerName: "PAYMENT-SIGNATURE", headerSha256: createHash("sha256").update(header, "utf8").digest("hex"), expiresAtMs: T0 + 600_000 });
    expect(JSON.stringify(result)).toContain(header);
    expect(JSON.stringify(result)).not.toContain(other.header);
    // 対照: 写しは凍っていて、3 つの値だけを持つ。成功の形でない結果は写さない。
    const snapshot = issuedSnapshotOf({ ok: true, issued: { name: "n", value: "v", expiresAtMs: 1, extra: 2 } });
    expect(snapshot).toEqual({ name: "n", value: "v", expiresAtMs: 1 });
    expect(Object.isFrozen(snapshot)).toBe(true);
    for (const bad of [undefined, null, {}, { ok: false, issued: {} }, { ok: true }, { ok: true, issued: "x" }, { ok: "true", issued: {} }]) expect(issuedSnapshotOf(bad)).toBeUndefined();
  });

  test("照らし合わせを通らない credential は公開しない: 保管に書かず、発行の記録も書かず、成否不明で終える", async () => {
    const { header, record } = await realCredential();
    const other = await realCredential();
    const cases: Array<[string, Marking, string, string]> = [
      ["別の文の credential（digest が違う）", { identity: IDENTITY, record }, other.header, "credential_digest_mismatch"],
      ["解けない credential", { identity: IDENTITY, record }, BEARER_CANARY, "credential_unreadable"],
      ["署名の前の記録が無い", { identity: IDENTITY, record: undefined }, header, "signing_record_missing"],
    ];
    for (const [name, marking, value, problem] of cases) {
      const { h, paymentId } = await buyWith(marking, value);
      expect(h.outbound.issueCalls, name).toBe(1);
      expect(lastRowOf(h).event, name).toBe("unknown");
      expect(lastRowOf(h).patch["reason"], name).toBe("handover_credential_mismatch");
      expect(h.journal.records.some((row) => row.event === "handover_issued"), name).toBe(false);
      expect(vaultFilesOf(h), name).toEqual([]);
      expect(h.notes.some((line) => line.includes(problem) && line.includes(paymentId)), name).toBe(true);
      // 値そのものは、書いたものにも note にも出ない。
      expect(everythingWritten(h).includes(value), name).toBe(false);
      await opened.pop()!.close().catch(() => undefined);
      await removeWorkDir(workDir);
      vi.restoreAllMocks();
    }
  });

  test("testnet の journal（印の無い store）は今までどおり: 同じ場面で、照らし合わせも最後の守りも無く発行する", async () => {
    const { h, paymentId } = await buyWith(undefined, BEARER_CANARY);
    expect(h.store.marked).toBe(false);
    expect(h.store.statusOf(paymentId)).toBe("credential_issued");
    expect("lastGuard" in h.outbound.issueArgs[0]!).toBe(false);
    // 予約の鍵は今までの形（rail・network・取引の hash・イベントの識別子）。
    expect(String(h.journal.records.find((row) => row.event === "handover_issuance_reserved")!.patch["inboundIdentity"])).toMatch(/^x402\|eip155:\d+\|0x[0-9a-f]{64}\|/);
    expect(Object.keys(lastRowOf(h).patch).sort()).toEqual(["expiresAtMs", "headerName", "headerSha256", "storedBytes"]);
    expect(vaultFilesOf(h)).toHaveLength(1);
  });
});
