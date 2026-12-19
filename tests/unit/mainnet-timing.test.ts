/**
 * 期限と時計、書き込みの遅れ（`docs/mainnet-public-i1-design.md` §3・§2.4・§8 の「時間」と「記録」の行のうち Router の中で決まるもの、タスク P-T6）。
 *
 * - 起動時の時間の関係（G0〜G3 と facilitator の期限）: 破れれば固定の名前で起動しない（設定の解析と合成）。
 * - 動いている間の各境: 購入を受ける・settle を呼ぶ（chain の時刻、`validAfter` は厳密）・`source_settled` を書く・予約を書く・鍵を呼ぶ。時計の進み・戻り。
 * - 遅れて戻った結果は鍵に届かない（deferred の約束と試験の時計。固定の待ちは使わない）。
 * - 控えの書き込みの失敗・遅れ・不確かを、署名の前の記録（鍵の呼び出し）と credential の公開のそれぞれで。再起動の表。
 */
import { afterEach, describe, expect, test, vi } from "vitest";

const upstream = vi.hoisted(() => ({ offers: [] as unknown[], beforeDiscover: undefined as (() => void | Promise<void>) | undefined }));
vi.mock("../../src/adapters/outbound/x402-issue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/adapters/outbound/x402-issue.js")>();
  return {
    ...actual,
    createHandoverX402Rail: (...args: Parameters<typeof actual.createHandoverX402Rail>) => {
      const rail = actual.createHandoverX402Rail(...args);
      return {
        ...rail,
        discover: async (_profileId: string, target: { readonly url: string }) => {
          await upstream.beforeDiscover?.();
          return { offers: upstream.offers, challenge: { accepts: upstream.offers, resource: { url: target.url } } };
        },
      };
    },
  };
});

import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { generatePrivateKey } from "viem/accounts";
import { ConfigError, MAINNET_STAGE_TIMING, mainnetTimingProblemOf, preSettleWorkMsOf, type MainnetTimingInputs } from "../../src/config.js";
import { mainnetRuntimeConfigOfDocument, mainnetTimingInputsOf } from "../../src/config-mainnet.js";
import { DEPLOYMENT_HALTED_EVENT, DEPLOYMENT_ROW_ID } from "../../src/core/mainnet-records.js";
import { composeMainnet } from "../../src/main.js";
import type { InboundProfileReply } from "../../src/ports/inbound.js";
import { createRealEvmCapability } from "../../tools/real-evm-capability.js";
import { MAINNET_NETWORK, TEST_MAINNET_SHAPE_CONSTANTS, syntheticMainnetRuntimeConfig, validMainnetRaw } from "../fixtures/mainnet-shape-config.js";
import { presentedFor } from "./handover-core-helpers.js";
import { UPSTREAM, fromOf, nonceOf } from "./mainnet-signing-helpers.js";
import { advance, buy, closeRigs, counted, deferred, eventsOf, hookedFs, killFs, openOrder, orderInput, published, restart, rowOf, start, type FsHooks, type Rig } from "./mainnet-p6-rig.js";

upstream.offers = [UPSTREAM];
afterEach(async () => {
  upstream.beforeDiscover = undefined;
  vi.restoreAllMocks();
  await closeRigs();
});

// ───────────────────────── 起動時の関係

describe("起動時の時間の関係（G0〜G3 と facilitator の期限）", () => {
  const valid = (): MainnetTimingInputs => mainnetTimingInputsOf(syntheticMainnetRuntimeConfig());
  const stage = (patch: Partial<typeof MAINNET_STAGE_TIMING>) => ({ ...MAINNET_STAGE_TIMING, ...patch });

  test("試験の設定の値（仮の値）は全ての関係を満たす", () => {
    expect(mainnetTimingProblemOf(valid())).toBeUndefined();
  });

  test.each<[string, (input: MainnetTimingInputs) => MainnetTimingInputs]>([
    ["g0_accept_window", (i) => ({ ...i, acceptSeconds: Math.floor((preSettleWorkMsOf(i.stage) + i.stage.marginMs - 1) / 1000) })],
    ["g1_before_settle", (i) => ({ ...i, maxTimeoutSeconds: 50 })],
    ["g2_settle_to_issue", (i) => ({ ...i, issueGraceMs: 60_000 })],
    ["g2_search_reserve", (i) => ({ ...i, searchReserveMs: i.budgetMs })],
    ["g3_end_to_end", (i) => ({ ...i, buyerWaitMs: 99_999 })],
    ["g3_end_to_end", (i) => ({ ...i, buyerWaitMs: i.proxyWaitMs + 1 })],
    ["g3_end_to_end", (i) => ({ ...i, proxyWaitMs: i.drainMs + 1, buyerWaitMs: i.drainMs })],
    ["facilitator_deadline", (i) => ({ ...i, stage: stage({ facilitatorDeadlineMs: 18_001 }) })],
  ])("%s が破れれば、その名前で止める", (name, broken) => {
    expect(mainnetTimingProblemOf(broken(valid()))).toBe(name);
  });

  test("境の値ちょうどは通る（G3 の下限、facilitator の期限）", () => {
    const i = valid();
    const g2Left = i.stage.settleWaitMs + i.budgetMs + i.stage.upstreamReadMs + i.stage.issueWriteReserveMs + i.stage.signReserveMs;
    expect(mainnetTimingProblemOf({ ...i, buyerWaitMs: preSettleWorkMsOf(i.stage) + g2Left + i.stage.marginMs })).toBeUndefined();
    expect(mainnetTimingProblemOf({ ...i, stage: stage({ facilitatorDeadlineMs: 18_000 }) })).toBeUndefined();
  });

  test("形の崩れた値は止める（NaN・0・負・小数）", () => {
    for (const bad of [Number.NaN, 0, -1, 1.5]) expect(mainnetTimingProblemOf({ ...valid(), buyerWaitMs: bad })).toBeDefined();
  });

  test("設定の解析: `router.timing.buyerWaitMs` は必須、関係が破れれば起動しない（固定の文言）", () => {
    const missing = validMainnetRaw();
    delete missing.document["router"].timing;
    expect(() => mainnetRuntimeConfigOfDocument(missing.document, missing.env, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toThrow(/requires router.timing/);
    const short = validMainnetRaw();
    short.document["router"].timing = { buyerWaitMs: 99_999 };
    expect(() => mainnetRuntimeConfigOfDocument(short.document, short.env, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toThrow(/the timing relation g3_end_to_end does not hold/);
    const extra = validMainnetRaw();
    extra.document["router"].timing = { buyerWaitMs: 150_000, other: 1 };
    expect(() => mainnetRuntimeConfigOfDocument(extra.document, extra.env, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toThrow(/exactly buyerWaitMs/);
  });

  test("合成も同じ関係を確かめる（呼ぶ側が作った構成をそのまま信じない）", () => {
    const base = syntheticMainnetRuntimeConfig();
    const config = { ...base, router: { ...base.router, timing: { buyerWaitMs: 1 } } };
    const env = { ROUTER_REFUND_OPERATOR_TOKEN: "test-refund-operator-token-0123456789abcdef", ROUTER_INBOUND_EVIDENCE_RPC_URL: "https://evidence-rpc.example/v1/test-key", ROUTER_INBOUND_FACILITATOR_TOKEN: "test-inbound-facilitator-token-0123456789abcdef" };
    const signer = createRealEvmCapability(generatePrivateKey());
    expect(() => composeMainnet(config, TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: signer.capability(MAINNET_NETWORK) }, env, () => {})).toThrow(ConfigError);
    expect(() => composeMainnet(config, TEST_MAINNET_SHAPE_CONSTANTS, { evmSigning: signer.capability(MAINNET_NETWORK) }, env, () => {})).toThrow(/g3_end_to_end/);
  });
});

// ───────────────────────── 動いている間の各境

const PRE_SETTLE = preSettleWorkMsOf(MAINNET_STAGE_TIMING);
const ACCEPT_MS = 120_000;
const headTime = (rig: Rig): bigint => rig.world.chain.head().timestamp;

describe("購入を受ける（`acceptBy` までの残り、時計の差）", () => {
  test("残りが「決済の前の仕事」に足りなければ断る（何も動いていない）。ちょうど足りれば受ける", async () => {
    const rig = await start();
    const order = await openOrder(rig, 1);
    advance(rig.world, ACCEPT_MS - PRE_SETTLE + 1);
    const refused = await rig.core.purchase({ ...orderInput(1), presented: presentedFor(order.offer, rig.world.clocks.wall, { from: fromOf(1), nonce: nonceOf(1) }) });
    expect(refused).toMatchObject({ kind: "payment_not_accepted", reason: "order_expired" });
    expect(counted(rig)).toEqual({ verify: 0, settle: 0, reservations: 0, key: 0 });
    expect(eventsOf(rig, order.paymentId)).not.toContain("source_pending");
  });

  test.each([
    ["壁の時計の進み", 5_001],
    ["壁の時計の戻り", -5_001],
  ])("%s（単調な時計と許容を越えて食い違う）: 新しい決済を始めない。以後も（再起動まで）", async (_name, jump) => {
    const rig = await start();
    rig.world.clocks.wall += jump;
    const { result } = await buy(rig, 1);
    expect(result).toMatchObject({ kind: "payment_not_accepted", reason: "order_expired" });
    rig.world.clocks.wall -= jump;
    const { result: later } = await buy(rig, 2);
    expect(later).toMatchObject({ kind: "payment_not_accepted", reason: "order_expired" });
    expect(counted(rig).verify).toBe(0);
    expect(rig.notes.some((note) => note.includes("clock check"))).toBe(true);
    // 再起動で解ける。
    const again = await restart(rig);
    expect(published((await buy(again, 3)).result)).toBe(true);
  });

  test("許容の内の差は止めない", async () => {
    const rig = await start();
    rig.world.clocks.wall += 4_999;
    expect(published((await buy(rig, 1)).result)).toBe(true);
  });
});

describe("settle を呼ぶ直前（chain の時刻、時計の差）", () => {
  test("`validAfter` が anchor の時刻と等しい → `not_sent`（settle 0 回）。1 秒前なら通る", async () => {
    const rig = await start();
    const { created } = await buy(rig, 1, { validAfter: String(headTime(rig)) });
    expect(rowOf(rig, created.paymentId, "source_failed")).toMatchObject({ settleStarted: false, outcome: "not_sent", reason: "approval_expired" });
    expect(counted(rig)).toEqual({ verify: 1, settle: 0, reservations: 0, key: 0 });
    const { result } = await buy(rig, 2, { validAfter: String(headTime(rig) - 1n) });
    expect(published(result)).toBe(true);
  });

  test("`validBefore − anchor の時刻` が settle の待ち + 余裕に足りない → `not_sent`。ちょうどなら通る", async () => {
    const need = BigInt(Math.ceil((MAINNET_STAGE_TIMING.settleWaitMs + MAINNET_STAGE_TIMING.marginMs) / 1000));
    const rig = await start();
    const { created } = await buy(rig, 1, { validBefore: String(headTime(rig) + need - 1n) });
    expect(rowOf(rig, created.paymentId, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "approval_expired" });
    expect(counted(rig).settle).toBe(0);
    const { result } = await buy(rig, 2, { validBefore: String(headTime(rig) + need) });
    expect(published(result)).toBe(true);
  });

  test("verify の間に切れる authorization（chain の時刻が進んだ）→ `not_sent`", async () => {
    const rig = await start();
    const validBefore = headTime(rig) + 40n;
    rig.facilitator.verifyReply = async (_offer, credential) => {
      rig.world.chain.mine({ timestamp: headTime(rig) + 30n });
      return { status: 200, body: { isValid: true, payer: (credential.payload["authorization"] as { from: string }).from } };
    };
    const { created } = await buy(rig, 1, { validBefore: String(validBefore) });
    expect(rowOf(rig, created.paymentId, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "approval_expired" });
    expect(counted(rig)).toEqual({ verify: 1, settle: 0, reservations: 0, key: 0 });
  });

  test("anchor が読めない → `not_sent`（`source_time_unverified`）", async () => {
    const rig = await start(undefined, { anchorInstead: () => ({ kind: "not_yet", reason: "stale_head" }) });
    const { created } = await buy(rig, 1);
    expect(rowOf(rig, created.paymentId, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "source_time_unverified" });
    expect(counted(rig).settle).toBe(0);
  });

  test("anchor を読む間に `acceptBy` を過ぎた → `not_sent`（settle の直前にもう一度見る）", async () => {
    let world: Rig["world"] | undefined;
    let armed = false;
    const rig = await start(undefined, {
      anchorInstead: () => {
        if (armed && world !== undefined) advance(world, 4_000);
        return undefined;
      },
    });
    world = rig.world;
    const order = await openOrder(rig, 1);
    // 受け付けの検査をちょうど通る残り → 読み直しの後に 20 秒、verify の間に 9 秒、anchor の間に 4 秒（どの段も期限の内）。
    advance(rig.world, ACCEPT_MS - PRE_SETTLE);
    rig.probes.stop = (point) => {
      if (point === "purchase_after_reread") advance(rig.world, 20_000);
    };
    rig.facilitator.verifyReply = async (_offer, credential) => {
      advance(rig.world, 9_000);
      armed = true;
      return { status: 200, body: { isValid: true, payer: (credential.payload["authorization"] as { from: string }).from } };
    };
    await rig.core.purchase({ ...orderInput(1), presented: presentedFor(order.offer, rig.world.clocks.wall, { from: fromOf(1), nonce: nonceOf(1) }) });
    expect(rowOf(rig, order.paymentId, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "approval_expired" });
    expect(counted(rig).settle).toBe(0);
  });

  test("anchor を読む間に停止が記録された → `not_sent`（決済の述語を settle の直前にもう一度見る）", async () => {
    let target: Rig | undefined;
    let armed = false;
    let failure: string | undefined;
    const rig = await start(undefined, {
      anchorInstead: async () => {
        if (armed && target !== undefined) {
          armed = false;
          const head = target.world.chain.head();
          // 停止を見た注文として、行のある注文（この注文）を書く（行の無い注文の名は、記録の決まりが拒む）。
          const other = target.journal.records.at(-1)!.paymentId;
          await target.store.append(DEPLOYMENT_ROW_ID, DEPLOYMENT_HALTED_EVENT, { reason: "source_evidence_assumption", cause: "implementation_malformed", block: { number: head.number.toString(), hash: head.hash }, expectedImplementation: target.config.inboundEvidence.expectedImplementation, paymentId: other }).catch((error: unknown) => {
            failure = String(error);
          });
        }
        return undefined;
      },
    });
    target = rig;
    rig.facilitator.verifyReply = async (_offer, credential) => {
      armed = true;
      return { status: 200, body: { isValid: true, payer: (credential.payload["authorization"] as { from: string }).from } };
    };
    const { created } = await buy(rig, 1);
    expect(failure).toBeUndefined();
    expect(rig.store.markedHalted).toBe(true);
    expect(rowOf(rig, created.paymentId, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "source_evidence_assumption" });
    expect(counted(rig).settle).toBe(0);
  });

  test("verify の間に時計が食い違った → `not_sent`（`clock_check_failed`）", async () => {
    const rig = await start();
    rig.facilitator.verifyReply = async (_offer, credential) => {
      rig.world.clocks.wall += 60_000;
      return { status: 200, body: { isValid: true, payer: (credential.payload["authorization"] as { from: string }).from } };
    };
    const { created } = await buy(rig, 1);
    expect(rowOf(rig, created.paymentId, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "clock_check_failed" });
    expect(counted(rig).settle).toBe(0);
  });
});

describe("`source_settled` を書く・予約を書く（`issueBy` までの取り置き）", () => {
  test("証拠の確かめの間に発行の取り置きが無くなった → `source_settled` を書かない（未解決のまま）。予約・鍵は 0 回", async () => {
    const rig = await start(undefined, { settings: { budgetMs: 400_000, searchReserveMs: 8_000 } });
    const order = await openOrder(rig, 1);
    let moved = false;
    rig.probes.beforeObserve = () => {
      if (moved) return;
      moved = true;
      const issueBy = rig.store.byPaymentId(order.paymentId)!.handover!.issueBy;
      advance(rig.world, issueBy - rig.world.clocks.wall - 10_000);
    };
    await rig.core.purchase({ ...orderInput(1), presented: presentedFor(order.offer, rig.world.clocks.wall, { from: fromOf(1), nonce: nonceOf(1) }) });
    expect(eventsOf(rig, order.paymentId)).toContain("source_acknowledged");
    expect(eventsOf(rig, order.paymentId)).not.toContain("source_settled");
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0 });
  });

  test("上流の読み直しの間に署名の取り置きが無くなった → 予約しない（`paid_undelivered`）。鍵は 0 回", async () => {
    const rig = await start();
    const order = await openOrder(rig, 1);
    rig.probes.stop = (point, paymentId) => {
      if (point !== "issue_after_reread" || paymentId !== order.paymentId) return;
      const issueBy = rig.store.byPaymentId(order.paymentId)!.handover!.issueBy;
      advance(rig.world, issueBy - rig.world.clocks.wall - (MAINNET_STAGE_TIMING.signReserveMs - 1));
    };
    await rig.core.purchase({ ...orderInput(1), presented: presentedFor(order.offer, rig.world.clocks.wall, { from: fromOf(1), nonce: nonceOf(1) }) });
    expect(rowOf(rig, order.paymentId, "paid_undelivered")).toMatchObject({ reason: "approval_expired" });
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0 });
  });
});

// ───────────────────────── 鍵の呼び出しと公開: 控えの失敗・遅れ・不確か

/** 指定の行を書いた後の、次の控えの rename に `act` を 1 度だけ掛ける。 */
function onCheckpointAfterRow(rig: { config: { checkpointPath: string } } | undefined, hooks: FsHooks, event: string, checkpointPath: () => string, act: { before?: () => void | Promise<void>; after?: () => void | Promise<void> }): { armed(): boolean } {
  let armed = false;
  let done = false;
  // 控えのパスは、開く時に親を実際の場所へ解いたもの（macOS の一時の場所は symlink の先）なので、名前で比べる。
  const isCheckpoint = (to: string): boolean => path.basename(to) === path.basename(checkpointPath());
  hooks.beforeWrite = (data) => {
    if (!done && data.includes(`"${event}"`)) armed = true;
  };
  hooks.beforeRename = async (to) => {
    if (armed && !done && isCheckpoint(to)) {
      await act.before?.();
      if (act.after === undefined) done = true;
    }
  };
  hooks.afterRename = async (to) => {
    if (armed && !done && isCheckpoint(to)) {
      done = true;
      await act.after?.();
    }
  };
  void rig;
  return { armed: () => armed };
}

async function startHooked(): Promise<{ rig: Rig; hooks: FsHooks }> {
  const hooks: FsHooks = {};
  const rig = await start(undefined, { fs: hookedFs(hooks) });
  return { rig, hooks };
}

describe("署名の前の記録（鍵の呼び出し）", () => {
  test("late result never reaches signer: 記録の控えが遅れて終わり、署名の段の期限を過ぎた → 鍵は 0 回（予約は消費したまま `unknown`）", async () => {
    const { rig, hooks } = await startHooked();
    const gate = deferred<void>();
    let reached!: () => void;
    const atCheckpoint = new Promise<void>((resolve) => (reached = resolve));
    onCheckpointAfterRow(undefined, hooks, "handover_authorization", () => rig.config.checkpointPath, {
      before: async () => {
        reached();
        await gate.promise;
      },
    });
    const pending = buy(rig, 1);
    await atCheckpoint;
    advance(rig.world, MAINNET_STAGE_TIMING.signReserveMs);
    gate.resolve();
    const { created, result } = await pending;
    expect(published(result)).toBe(false);
    expect(eventsOf(rig, created.paymentId)).toContain("handover_authorization");
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 1, key: 0 });
    expect(rig.store.statusOf(created.paymentId)).toBe("unknown");
  });

  test("記録の控えの間に時計が食い違った → 鍵は 0 回", async () => {
    const { rig, hooks } = await startHooked();
    onCheckpointAfterRow(undefined, hooks, "handover_authorization", () => rig.config.checkpointPath, {
      before: () => {
        rig.world.clocks.wall += 6_000;
      },
    });
    const { result } = await buy(rig, 1);
    expect(published(result)).toBe(false);
    expect(counted(rig).key).toBe(0);
  });

  test("控えの書き込みの失敗 → 鍵は 0 回。再起動の後も 0 回（行は残り、控えは起動が進める。発行はしない）", async () => {
    const { rig, hooks } = await startHooked();
    onCheckpointAfterRow(undefined, hooks, "handover_authorization", () => rig.config.checkpointPath, {
      before: () => {
        throw new Error("checkpoint rename failed");
      },
    });
    const { created, result } = await buy(rig, 1);
    expect(published(result)).toBe(false);
    expect(counted(rig).key).toBe(0);
    const again = await restart(rig);
    expect(eventsOf(again, created.paymentId)).toContain("handover_authorization");
    expect((await again.core.retrieve(orderInput(1))).kind).not.toBe("issued");
    expect(again.world.kit.calls()).toBe(0);
    expect(again.facilitator.settleCalls).toBe(0);
  });

  test("uncertain checkpoint no key call: 行は書けたが journal の追記が「不確か」を記録した → 鍵は 0 回", async () => {
    const { rig, hooks } = await startHooked();
    const marker = onCheckpointAfterRow(undefined, hooks, "handover_authorization", () => rig.config.checkpointPath, {});
    vi.spyOn(rig.journal, "appendFailure").mockImplementation(() => (marker.armed() ? "checkpoint_sync_failed" : undefined));
    const { result } = await buy(rig, 1);
    expect(published(result)).toBe(false);
    expect(counted(rig)).toMatchObject({ reservations: 1, key: 0 });
  });

  test("控えが記録の行まで届いていない（同期の位置が前のまま）→ 鍵は 0 回", async () => {
    const { rig, hooks } = await startHooked();
    const marker = onCheckpointAfterRow(undefined, hooks, "handover_authorization", () => rig.config.checkpointPath, {});
    const real = rig.journal.syncedCheckpoint.bind(rig.journal);
    vi.spyOn(rig.journal, "syncedCheckpoint").mockImplementation(() => (marker.armed() ? { ...real(), seq: real().seq - 1 } : real()));
    const { result } = await buy(rig, 1);
    expect(published(result)).toBe(false);
    expect(counted(rig).key).toBe(0);
  });

  test("記録の行の後・控えの前に落ちる → 再起動の後、鍵は 0 回のまま（予約は消費、発行しない）", async () => {
    const { rig, hooks } = await startHooked();
    onCheckpointAfterRow(undefined, hooks, "handover_authorization", () => rig.config.checkpointPath, {
      before: () => {
        killFs(hooks);
        throw new Error("the process is gone");
      },
    });
    const { created } = await buy(rig, 1);
    const again = await restart(rig);
    expect(eventsOf(again, created.paymentId)).toContain("handover_issuance_reserved");
    expect(eventsOf(again, created.paymentId)).not.toContain("handover_issued");
    expect((await again.core.retrieve(orderInput(1))).kind).not.toBe("issued");
    expect(rig.world.kit.calls()).toBe(0);
  });
});

describe("credential の公開（発行の行の控え）", () => {
  const vaultCount = (rig: Rig): number => (existsSync(rig.config.router.handover.vaultDir) ? readdirSync(rig.config.router.handover.vaultDir).length : 0);

  test("控えの書き込みの失敗 → 公開しない（保管は残す）。再起動の後は、行と控えが揃うので取り直せる", async () => {
    const { rig, hooks } = await startHooked();
    onCheckpointAfterRow(undefined, hooks, "handover_issued", () => rig.config.checkpointPath, {
      before: () => {
        throw new Error("checkpoint rename failed");
      },
    });
    const { result } = await buy(rig, 1);
    expect(published(result)).toBe(false);
    expect(JSON.stringify(result)).toContain("handover_issue_record_unknown");
    expect(vaultCount(rig)).toBeGreaterThan(0);
    expect((await rig.core.retrieve(orderInput(1))).kind).not.toBe("issued");
    const again = await restart(rig);
    expect((await again.core.retrieve(orderInput(1))).kind).toBe("issued");
    expect(again.world.kit.calls()).toBe(1);
  });

  test("uncertain checkpoint prevents publication: 行は書けたが追記が「不確か」→ 購入の応答にも取り直しにも出さない", async () => {
    const { rig, hooks } = await startHooked();
    const marker = onCheckpointAfterRow(undefined, hooks, "handover_issued", () => rig.config.checkpointPath, {});
    vi.spyOn(rig.journal, "appendFailure").mockImplementation(() => (marker.armed() ? "checkpoint_sync_failed" : undefined));
    const { created, result } = await buy(rig, 1);
    expect(eventsOf(rig, created.paymentId)).toContain("handover_issued");
    expect(published(result)).toBe(false);
    expect((await rig.core.retrieve(orderInput(1))).kind).toBe("handover_credential_unavailable");
    vi.restoreAllMocks();
    const again = await restart(rig);
    expect((await again.core.retrieve(orderInput(1))).kind).toBe("issued");
  });

  test("遅れて終わる発行の書き込み: 取り置きを過ぎたら「不確か」と答え（見捨てない）、書き終われば結果は書かれた行に従う", async () => {
    const { rig, hooks } = await startHooked();
    const gate = deferred<void>();
    let reached!: () => void;
    const atCheckpoint = new Promise<void>((resolve) => (reached = resolve));
    onCheckpointAfterRow(undefined, hooks, "handover_issued", () => rig.config.checkpointPath, {
      before: async () => {
        reached();
        await gate.promise;
      },
    });
    const pending = buy(rig, 1);
    await atCheckpoint;
    advance(rig.world, MAINNET_STAGE_TIMING.issueWriteReserveMs + 1);
    gate.resolve();
    const { created, result } = await pending;
    expect(published(result)).toBe(false);
    expect(JSON.stringify(result)).toContain("handover_issue_record_unknown");
    // 書き込みは止めていない: 行は書け、控えも届いた。
    expect(rig.store.statusOf(created.paymentId)).toBe("credential_issued");
    expect(rig.store.markedIssuedRowSynced(created.paymentId)).toBe(true);
    expect((await rig.core.retrieve(orderInput(1))).kind).toBe("issued");
    expect(rig.world.kit.calls()).toBe(1);
  });

  test("発行の行の後・控えの前に落ちる → 再起動の後に取り直せる（署名は 1 回のまま）", async () => {
    const { rig, hooks } = await startHooked();
    onCheckpointAfterRow(undefined, hooks, "handover_issued", () => rig.config.checkpointPath, {
      before: () => {
        killFs(hooks);
        throw new Error("the process is gone");
      },
    });
    const { result } = await buy(rig, 1);
    expect(published(result)).toBe(false);
    const again = await restart(rig);
    expect((await again.core.retrieve(orderInput(1))).kind).toBe("issued");
    expect(rig.world.kit.calls()).toBe(1);
  });
});

describe("遅れて戻った応答は鍵に届かない（verify・settle）", () => {
  test("settle の成功が settle の待ちを過ぎて戻る → `unknown`、予約・鍵は 0 回", async () => {
    const rig = await start();
    const held = deferred<void>();
    let reached!: () => void;
    const at = new Promise<void>((resolve) => (reached = resolve));
    rig.facilitator.settleReply = async (offer, credential): Promise<InboundProfileReply> => {
      reached();
      await held.promise;
      return { status: 200, body: { success: true, transaction: `0x${"cd".repeat(32)}`, network: offer.network, payer: (credential.payload["authorization"] as { from: string }).from } };
    };
    const pending = buy(rig, 1);
    await at;
    advance(rig.world, MAINNET_STAGE_TIMING.settleWaitMs + 1);
    held.resolve();
    const { created } = await pending;
    expect(rowOf(rig, created.paymentId, "unknown")).toMatchObject({ reason: "source_settle_unknown" });
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0 });
  });
});

// ───────────────────────── 1 回目のレビューの直し（P-T6）

/** 次の控えの rename を止める（`reached` は止まった時、`release` で進める）。止める前に `event` の行が書かれること。 */
function holdCheckpointAfter(rig: Rig, hooks: FsHooks, event: string): { readonly reached: Promise<void>; release(): void; readonly renamed: Promise<void> } {
  const gate = deferred<void>();
  const renamed = deferred<void>();
  let reached!: () => void;
  const atCheckpoint = new Promise<void>((resolve) => (reached = resolve));
  onCheckpointAfterRow(undefined, hooks, event, () => rig.config.checkpointPath, {
    before: async () => {
      reached();
      await gate.promise;
    },
    after: () => renamed.resolve(),
  });
  return { reached: atCheckpoint, release: () => gate.resolve(), renamed: renamed.promise };
}

describe("証拠の読み取りの段の期限（結果を使う前の 1 か所）", () => {
  test("late evidence never reaches source_settled: 観測が期限の後に（成功で）戻る → 捨てる。`source_settled` を書かず、予約・鍵は 0 回", async () => {
    const rig = await start();
    // 書く直前の確かめ直し（各回の 2 つ目の観測）だけが、成功のまま期限の後に戻る（読み手はその期限の内に読み終えた）。
    let observed = 0;
    rig.probes.afterObserve = (request) => {
      observed += 1;
      if (observed % 2 === 0) advance(rig.world, Math.max(0, request.deadlineAt - rig.world.clocks.mono) + 1);
    };
    const { created } = await buy(rig, 1);
    expect(eventsOf(rig, created.paymentId)).toContain("source_acknowledged");
    expect(eventsOf(rig, created.paymentId)).not.toContain("source_settled");
    expect(rowOf(rig, created.paymentId, "unknown")).toMatchObject({ outcome: "unknown" });
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0 });
  });

  test("探索の段は最初の hash を観測せずに探索から始める（探索の取り分を食わない）。取り分の内で確かめて発行する", async () => {
    // 観測の段を短くする（上流用の署名の寿命の検査に、試験の時計の進みが届かないように）。
    const rig = await start(undefined, { settings: { budgetMs: 12_000, searchReserveMs: 8_000 } });
    let observeUntil: number | undefined;
    rig.probes.afterObserve = (request, result) => {
      if (observeUntil !== undefined) return result;
      // 最初の観測（観測の段）は遅く、「まだ」で戻る: 観測の段の終わりまで時計を進める。
      observeUntil = request.deadlineAt;
      advance(rig.world, request.deadlineAt - rig.world.clocks.mono);
      return { kind: "not_yet", reason: "rpc_timeout" };
    };
    const { created, result } = await buy(rig, 1);
    expect(observeUntil).toBeDefined();
    const after = rig.reads.filter((read) => read.at >= observeUntil!);
    expect(after[0]?.kind).toBe("search");
    expect(published(result)).toBe(true);
    expect(eventsOf(rig, created.paymentId)).toContain("handover_issued");
  });
});

describe("探索から始める確かめ（取り込みの見直し）の段の期限", () => {
  test("最初の hash の観測は観測の段の終わりまでに縛る（探索と確かめ直しの取り分を食わない）", async () => {
    const rig = await start();
    const { created, result } = await buy(rig, 1);
    expect(published(result)).toBe(true);
    rig.reads.length = 0;
    await rig.core.recheckInclusion(created.paymentId);
    const e = rig.config.inboundEvidence;
    const first = rig.reads[0]!;
    expect(first.kind).toBe("observe");
    expect(first.deadlineAt).toBeLessThanOrEqual(first.at + e.budgetMs - e.searchReserveMs);
  });
});

describe("上流の読み直しの段の期限（`upstreamReadMs`、単調な時計）", () => {
  test("注文を作る時の最初の読み取りが期限の後に戻る → 使わない（`upstream_failed offer_unavailable`、注文の行は書かない）", async () => {
    const rig = await start();
    const rows = rig.journal.records.length;
    upstream.beforeDiscover = () => {
      advance(rig.world, MAINNET_STAGE_TIMING.upstreamReadMs + 1);
    };
    expect(await rig.core.open(orderInput(1))).toEqual({ kind: "upstream_failed", reason: "offer_unavailable" });
    expect(rig.journal.records.length).toBe(rows);
    upstream.beforeDiscover = undefined;
    expect((await rig.core.open(orderInput(1))).kind).toBe("created");
  });

  test("購入の読み直しが期限の後に戻る → 使わない（`not_sent offer_unavailable`、verify 0 回）", async () => {
    const rig = await start();
    const order = await openOrder(rig, 1);
    upstream.beforeDiscover = () => {
      advance(rig.world, MAINNET_STAGE_TIMING.upstreamReadMs + 1);
    };
    await rig.core.purchase({ ...orderInput(1), presented: presentedFor(order.offer, rig.world.clocks.wall, { from: fromOf(1), nonce: nonceOf(1) }) });
    expect(rowOf(rig, order.paymentId, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "offer_unavailable" });
    expect(counted(rig)).toEqual({ verify: 0, settle: 0, reservations: 0, key: 0 });
  });

  test("発行の前の読み直しが期限の後に戻る → 使わない（`paid_undelivered offer_unavailable`、予約・鍵は 0 回）", async () => {
    const rig = await start();
    const settle = rig.facilitator.settleReply;
    rig.facilitator.settleReply = async (offer, credential) => {
      const reply = await settle(offer, credential);
      upstream.beforeDiscover = () => {
        advance(rig.world, MAINNET_STAGE_TIMING.upstreamReadMs + 1);
      };
      return reply;
    };
    const { created } = await buy(rig, 1);
    expect(rowOf(rig, created.paymentId, "paid_undelivered")).toMatchObject({ reason: "offer_unavailable" });
    expect(counted(rig)).toEqual({ verify: 1, settle: 1, reservations: 0, key: 0 });
  });
});

describe("期限のある行は、store の列の順が来た時に確かめる（ほかの注文の控えの遅れ）", () => {
  test("予約: 別の注文の控えが止まっている間に取り置きが尽きた → 予約の行を書かない（`paid_undelivered approval_expired`）。鍵は 0 回", async () => {
    const { rig, hooks } = await startHooked();
    const order = await openOrder(rig, 1);
    let other: Promise<unknown> | undefined;
    rig.probes.stop = async (point, paymentId) => {
      if (point !== "issue_after_reread" || paymentId !== order.paymentId) return;
      const issueBy = rig.store.byPaymentId(order.paymentId)!.handover!.issueBy;
      const held = holdCheckpointAfter(rig, hooks, "created");
      other = buy(rig, 2).catch(() => undefined);
      await held.reached;
      // この注文の予約が列に並んだ後で、時計を進めて列を流す（検査の後に取り置きが尽きる）。
      setTimeout(() => {
        advance(rig.world, issueBy - rig.world.clocks.wall - (MAINNET_STAGE_TIMING.signReserveMs - 1));
        held.release();
      }, 0);
    };
    await rig.core.purchase({ ...orderInput(1), presented: presentedFor(order.offer, rig.world.clocks.wall, { from: fromOf(1), nonce: nonceOf(1) }) });
    await other;
    expect(rowOf(rig, order.paymentId, "paid_undelivered")).toMatchObject({ reason: "approval_expired" });
    expect(eventsOf(rig, order.paymentId)).not.toContain("handover_issuance_reserved");
    expect(rig.world.kit.calls()).toBe(0);
  });

  test("`source_settled`: 別の注文の控えが止まっている間に発行の取り置きが尽きた → 書かない（未解決のまま）。予約・鍵は 0 回", async () => {
    const { rig, hooks } = await startHooked();
    const order = await openOrder(rig, 1);
    let other: Promise<unknown> | undefined;
    let observed = 0;
    rig.probes.afterObserve = async (_request, result) => {
      observed += 1;
      // 2 回目の観測（書く直前の確かめ直し）の後。
      if (observed !== 2) return result;
      const issueBy = rig.store.byPaymentId(order.paymentId)!.handover!.issueBy;
      const held = holdCheckpointAfter(rig, hooks, "created");
      other = buy(rig, 2).catch(() => undefined);
      await held.reached;
      setTimeout(() => {
        advance(rig.world, issueBy - rig.world.clocks.wall - 10_000);
        held.release();
      }, 0);
      return result;
    };
    await rig.core.purchase({ ...orderInput(1), presented: presentedFor(order.offer, rig.world.clocks.wall, { from: fromOf(1), nonce: nonceOf(1) }) });
    await other;
    expect(eventsOf(rig, order.paymentId)).toContain("source_acknowledged");
    expect(eventsOf(rig, order.paymentId)).not.toContain("source_settled");
    expect(rig.world.kit.calls()).toBe(0);
    expect(rig.notes.some((note) => note.includes("no issuance reserve is left"))).toBe(true);
  });
});

describe("段の時間の無い・崩れた証拠の道は組まない", () => {
  test("段の時間が無い → 組み立てを断る（検査を省いて動かない）", async () => {
    await expect(start(undefined, { timing: "omit" })).rejects.toThrow(/needs the stage timing/);
  });

  test("段の時間の形が崩れている（0・欠け）→ 組み立てを断る", async () => {
    await expect(start(undefined, { timing: { ...MAINNET_STAGE_TIMING, signReserveMs: 0 } })).rejects.toThrow(/needs the stage timing/);
    const { verifyMs: _dropped, ...partial } = MAINNET_STAGE_TIMING;
    await expect(start(undefined, { timing: partial as typeof MAINNET_STAGE_TIMING })).rejects.toThrow(/needs the stage timing/);
  });
});

describe("単調な時計の後戻り", () => {
  test("前に読んだ値より小さい（許容の内の小さな戻りでも）→ 新しい決済を始めない。再起動まで", async () => {
    const rig = await start();
    // 戻る前に作った注文（P-T6 の 2 回目のレビューの後: 戻った後は、注文を作る最初の読み取りも段の期限の外 = 使わない）。
    const orders = [await openOrder(rig, 1), await openOrder(rig, 2)];
    rig.world.clocks.mono -= 1;
    rig.world.clocks.wall -= 1;
    const pay = (n: number) => rig.core.purchase({ ...orderInput(n), presented: presentedFor(orders[n - 1]!.offer, rig.world.clocks.wall, { from: fromOf(n), nonce: nonceOf(n) }) });
    expect(await pay(1)).toMatchObject({ kind: "payment_not_accepted", reason: "order_expired" });
    // 時計が戻った後も（再起動まで）。
    advance(rig.world, 10);
    expect(await pay(2)).toMatchObject({ kind: "payment_not_accepted", reason: "order_expired" });
    expect(await rig.core.open(orderInput(4))).toEqual({ kind: "upstream_failed", reason: "offer_unavailable" });
    expect(counted(rig).verify).toBe(0);
    expect(rig.notes.some((note) => note.includes("monotonic clock went backwards"))).toBe(true);
    expect(published((await buy(await restart(rig), 3)).result)).toBe(true);
  });

  test("署名の段の始まりが最後の読みより進み、控えの同期の間に（最後の読みよりは上で）戻った → 鍵は 0 回（P-T6 の 2 回目のレビュー）", async () => {
    const { rig, hooks } = await startHooked();
    // 予約の後（最後の時刻の検査の後）に単調な時計だけを進める（許容の内）。署名の段はこの値から始まる。
    const jump = 2_000;
    let before = Number.NaN;
    rig.probes.stop = (point) => {
      if (point !== "issue_after_reservation") return;
      before = rig.world.clocks.mono;
      rig.world.clocks.mono += jump;
    };
    // 控えの同期の間に、段の始まりより下・最後の読みより上へ戻す（本当は時間が経っている）。
    onCheckpointAfterRow(undefined, hooks, "handover_authorization", () => rig.config.checkpointPath, {
      before: () => {
        rig.world.clocks.mono = before + 1;
      },
    });
    const { result } = await buy(rig, 1);
    expect(Number.isFinite(before)).toBe(true);
    expect(published(result)).toBe(false);
    expect(counted(rig)).toMatchObject({ reservations: 1, key: 0 });
    expect(rig.notes.some((note) => note.includes("monotonic clock went backwards"))).toBe(true);
  });
});

describe("発行の行の書き込みが取り置きを過ぎても止まったまま（本当の期限切れ）", () => {
  test("止まっている間に「不確か」と答え、取り直しにも出さない。書き終われば取り直せ、保管の期限の timer が立つ", async () => {
    const { rig, hooks } = await startHooked();
    const held = holdCheckpointAfter(rig, hooks, "handover_issued");
    const timers = vi.spyOn(globalThis, "setTimeout");
    const { created, result } = await buy(rig, 1);
    // 控えはまだ止まっている（応答の待ちの期限で戻った）。
    expect(published(result)).toBe(false);
    expect(JSON.stringify(result)).toContain("handover_issue_record_unknown");
    expect((await rig.core.retrieve(orderInput(1))).kind).not.toBe("issued");
    const expiresAtMs = rig.store.byPaymentId(created.paymentId)?.handover?.issuance?.expiresAtMs;
    held.release();
    await held.renamed;
    // 書き終わった行は控えまで届いた: 取り直せる（控えの rename の後の fsync を待つ）。
    await vi.waitFor(() => expect(rig.store.markedIssuedRowSynced(created.paymentId)).toBe(true));
    const issuance = rig.store.byPaymentId(created.paymentId)!.handover!.issuance!;
    expect(expiresAtMs === undefined || expiresAtMs === issuance.expiresAtMs).toBe(true);
    // 保管の期限の timer（期限までの ms）が立っている。鳴らすと、取り直しを待たずに保管から消える。
    const expiry = timers.mock.calls.find(([, delay]) => delay === Math.min(Math.max(issuance.expiresAtMs - rig.world.clocks.wall, 0), 2_147_483_647));
    expect(expiry).toBeDefined();
    expect((await rig.core.retrieve(orderInput(1))).kind).toBe("issued");
    advance(rig.world, issuance.expiresAtMs - rig.world.clocks.wall + 1);
    (expiry![0] as () => void)();
    await vi.waitFor(() => expect(eventsOf(rig, created.paymentId)).toContain("handover_credential_expired"));
    expect(existsSync(rig.config.router.handover.vaultDir) ? readdirSync(rig.config.router.handover.vaultDir) : []).toHaveLength(0);
  }, 10_000);
});
