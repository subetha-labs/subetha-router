/**
 * mainnet の形の通しで、途中で SIGKILL して立て直す（`docs/mainnet-public-i1-design.md` §8 の「wire」、タスク P-T12）。実プロセス・本物の facilitator・
 * Base mainnet の試験の束・合成の chain（`mainnet-shape-flow.test.ts` と同じ harness）。
 *
 * 落とす所:
 * 1a. facilitator を、送った直後（chain に載ったが答えを受ける前）に落とす → 見守りが立て直し、立て直した facilitator が起動の復旧で自分の取引を
 *    結び付ける（送り直さない）。Router の注文は「答えが無い」のまま発行せず、確定の block が期限を過ぎた後に、運用者の手がかり無しの見届けが
 *    探索で取引を見つけて `paid_finalized`。次の購入は通る。
 * 1b. 同じ落とし方で、取引の log が node の探索（`eth_getLogs`）に出ない（本当に見つからない）→ 見届けは格上げで止まり、運用者が取引の hash を示すと `paid_finalized`。
 * 2. facilitator を、送った取引が chain に届かず答えも無い間に落とす → 立て直した facilitator は送り直さない。注文は未決着のまま（払っていないと言わない）。
 * 3. Router の子を、facilitator の決済の後・Router の発行の前（Router の証拠の receipt を止めた間）に落とす → 入口ごと止まる。同じ配備で立て直すと、
 *    注文は見届けで決着し、送り直さない。次の購入は通る。
 * 本物の RPC・本物の鍵・資金は無い。
 */
import { readFileSync } from "node:fs";
import { describe, expect, test, vi } from "vitest";

import {
  alive,
  authorizationNonceOf,
  issued,
  launch,
  openOrder,
  pay,
  prepareDeployment,
  reconcile,
  reconciledOutcomeOf,
  sleep,
  startWorld,
  stopWorld,
  waitFor,
  type Deployment,
  type Host,
  type Order,
  type World,
} from "../fixtures/mainnet-shape-flow-harness.js";

vi.setConfig({ testTimeout: 300_000, hookTimeout: 120_000 });

async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const world = await startWorld();
  try {
    await run(world);
  } finally {
    await stopWorld(world);
  }
}

/** 本物の facilitator の子の記録（`start <pid>`・`listening <pid>`・`sigterm <pid>`）の数。 */
function countLines(host: Host, prefix: string): number {
  return readFileSync(host.deployment.callsFile, "utf8").split("\n").filter((line) => line.startsWith(prefix)).length;
}
const intentsFor = (host: Host, credential: string): number =>
  host.facilitatorJournal().filter((r) => r["type"] === "submit_intent" && String(r["key"]).endsWith(`|${authorizationNonceOf(credential)}`)).length;
const paymentIdFor = (host: Host, credential: string): unknown => {
  const nonce = authorizationNonceOf(credential);
  return host.journal().find((r) => r["event"] === "source_credential_bound" && JSON.stringify(r).toLowerCase().includes(nonce.slice(2)))?.["paymentId"];
};

/**
 * 送った直後（chain に載ったが答えを受ける前）に facilitator を SIGKILL する。期限の短い credential（30 秒）。立て直した facilitator が起動の復旧で
 * 自分の取引を `settled` に結び付けるまで待つ。Router の注文は「決済の答えが無い」（`unknown`）のまま。
 */
async function killFacilitatorAfterBroadcast(world: World, deployment: Deployment): Promise<{ readonly host: Host; readonly order: Order; readonly paymentId: unknown }> {
  const host = await launch(world, deployment);
  await waitFor(() => countLines(host, "listening ") === 1, "the real facilitator to listen", 60_000);
  const order = await openOrder(host, 30);
  world.chain.sendMode = "mine_then_hang";
  const paying = pay(order);
  await waitFor(() => world.chain.broadcasts() === 1, "the facilitator to broadcast", 60_000);
  const [first] = host.facilitatorPids();
  process.kill(first!, "SIGKILL");
  world.chain.sendMode = "mine";
  const answer = await paying;
  // 決済の答えが無いまま facilitator が消えた: 買い手には発行しない（払っていないとも言わない）。
  expect(issued(answer.reply)).toBe(false);
  expect(answer.reply.text).not.toMatch(/"status":"(rejected|not_paid)"/);
  await waitFor(() => countLines(host, "listening ") >= 2, "the facilitator to be restarted", 60_000);
  const paymentId = answer.reply.json["paymentId"] ?? paymentIdFor(host, order.credential);
  expect(paymentId).toBeDefined();
  await waitFor(() => host.facilitatorJournal().some((r) => r["type"] === "settled" && String(r["key"]).endsWith(`|${authorizationNonceOf(order.credential)}`)), "the restarted facilitator to recover the settlement", 60_000);
  expect(host.journal().filter((r) => r["paymentId"] === paymentId).map((r) => r["event"])).toContain("unknown");
  return { host, order, paymentId };
}

describe("mainnet の形: 途中で SIGKILL して立て直す（実プロセス、本物の facilitator）", () => {
  test("1a. facilitator を送った直後（載ったが答えの前）に SIGKILL → 立て直し、送り直さない。運用者の手がかり無しに、確定の block が期限を過ぎた後の見届けが自分で `paid_finalized` に決着させる。次の購入は通る", async () => {
    await withWorld(async (world) => {
      const deployment = await prepareDeployment(world, { witnessIntervalMs: 1_000, restartMs: 500 });
      const { host, order, paymentId } = await killFacilitatorAfterBroadcast(world, deployment);
      // 運用者の口は一度も呼ばない。見届けは、確定の block（`finalized`）の時刻が validBefore を過ぎてから、探索で取引を見つけて決着させる。
      await waitFor(() => reconciledOutcomeOf(host, paymentId) !== undefined, "the automatic witness to resolve the order", 180_000);
      expect(reconciledOutcomeOf(host, paymentId)).toBe("paid_finalized");
      const rows = host.journal().filter((r) => r["paymentId"] === paymentId);
      const reconciledAt = Date.parse(String(rows.find((r) => r["event"] === "source_reconciled")!["at"]));
      // 決着は期限の後（確定の block は今より遅れるので、壁の時計でも期限より後）。格上げ（運用者が要る）は無い。
      expect(reconciledAt).toBeGreaterThanOrEqual(order.validBefore * 1000);
      expect(rows.map((r) => r["event"])).not.toContain("source_reconcile_escalated");
      expect(rows.map((r) => r["event"])).not.toContain("handover_issued");
      expect(world.chain.broadcasts()).toBe(1);
      expect(intentsFor(host, order.credential)).toBe(1);
      expect(alive(host)).toBe(true);
      // 次の購入は通る（立て直した facilitator が送る）。
      const next = await openOrder(host);
      let paid = await pay(next);
      for (let i = 0; i < 20 && !issued(paid.reply) && paid.reply.status === 503; i += 1) {
        await sleep(1_000);
        paid = await pay(next);
      }
      expect(issued(paid.reply), paid.reply.text).toBe(true);
      expect(world.chain.broadcasts()).toBe(2);
      const stopped = await host.process.stopWithin(60_000);
      expect(stopped.code, stopped.stderrAfter).toBe(0);
    });
  });

  test("1b. 同じ SIGKILL で、取引の log が node の探索（`eth_getLogs`）に出ず本当に見つからない → 見届けは格上げで止まり（決着させない）、運用者が取引の hash を示すと `paid_finalized`", async () => {
    await withWorld(async (world) => {
      // 取引は chain に載り receipt もあるが、log の探索には出ない（node の log の索引に無い）。設定（探索の範囲）は本番の生成の値のまま。
      world.chain.hideFromLogSearch = true;
      const deployment = await prepareDeployment(world, { witnessIntervalMs: 1_000, restartMs: 500 });
      const { host, order, paymentId } = await killFacilitatorAfterBroadcast(world, deployment);
      // 見届けは期限の後に「使われた」を読むが、探索で取引を見つけられない → 格上げ（1 度）。決着はしない。
      await waitFor(() => host.journal().some((r) => r["paymentId"] === paymentId && r["event"] === "source_reconcile_escalated"), "the witness to escalate the undiscoverable payment", 180_000);
      await sleep(3_000);
      expect(reconciledOutcomeOf(host, paymentId)).toBeUndefined();
      expect(host.journal().filter((r) => r["paymentId"] === paymentId && r["event"] === "source_reconcile_escalated")).toHaveLength(1);
      // node の log の索引が追いつく（取り込みの block の log にも出る）。運用者の示す hash の確かめは、receipt と block の log を照らすので、
      // 索引に無い間は `pending` のまま決着しない（その間の決着は、偽の取引を通さないための正しい動き）。格上げの後の見届けは低い頻度なので、
      // この試験の間に自分では探し直さない。
      const txRefWhileHidden = world.chain.includedByNonce.get(authorizationNonceOf(order.credential));
      expect(await (await reconcile(host, paymentId, txRefWhileHidden)).json()).toMatchObject({ ok: true, outcome: "pending" });
      await sleep(3_000);
      expect(reconciledOutcomeOf(host, paymentId)).toBeUndefined();
      world.chain.hideFromLogSearch = false;
      // 運用者が取引の hash を示す（P-T11 と同じ口）→ 確定の検査を通って決着する。
      const txRef = world.chain.includedByNonce.get(authorizationNonceOf(order.credential));
      expect(txRef).toBeDefined();
      let lastAnswer = "";
      await waitFor(
        async () => {
          if (reconciledOutcomeOf(host, paymentId) === undefined) lastAnswer = await (await reconcile(host, paymentId, txRef)).text();
          return reconciledOutcomeOf(host, paymentId) !== undefined;
        },
        "the operator witness to resolve the order",
        60_000,
      ).catch((error: unknown) => {
        throw new Error(`${String(error)}; last operator answer: ${lastAnswer}`);
      });
      expect(reconciledOutcomeOf(host, paymentId)).toBe("paid_finalized");
      expect(host.journal().filter((r) => r["paymentId"] === paymentId).map((r) => r["event"])).not.toContain("handover_issued");
      expect(world.chain.broadcasts()).toBe(1);
      expect(intentsFor(host, order.credential)).toBe(1);
      await host.process.stopWithin(60_000);
    });
  });

  test("2. facilitator を、送った取引が chain に届かず答えも無い間に SIGKILL → 立て直した facilitator は送り直さない。注文は未決着のまま", async () => {
    await withWorld(async (world) => {
      const deployment = await prepareDeployment(world, { witnessIntervalMs: 1_000, restartMs: 500 });
      const host = await launch(world, deployment);
      await waitFor(() => countLines(host, "listening ") === 1, "the real facilitator to listen", 60_000);
      const order = await openOrder(host);
      world.chain.sendMode = "hang";
      const paying = pay(order);
      await waitFor(() => world.chain.broadcasts() === 1, "the facilitator to broadcast", 60_000);
      const [first] = host.facilitatorPids();
      process.kill(first!, "SIGKILL");
      world.chain.sendMode = "mine";
      const answer = await paying;
      expect(issued(answer.reply)).toBe(false);
      expect(answer.reply.text).not.toMatch(/"status":"(rejected|not_paid)"/);
      await waitFor(() => countLines(host, "start ") >= 2, "the facilitator to be restarted", 60_000);
      // 立て直しの後しばらく見ても、送り直さない（同じ authorization を 2 度送らない）。
      await sleep(5_000);
      expect(world.chain.broadcasts()).toBe(1);
      expect(world.chain.included).toHaveLength(0);
      expect(intentsFor(host, order.credential)).toBe(1);
      const paymentId = answer.reply.json["paymentId"] ?? paymentIdFor(host, order.credential);
      expect(reconciledOutcomeOf(host, paymentId)).toBeUndefined();
      // 同じ credential の出し直し: 発行しない（未決着のまま。送り直さない）。
      const again = await pay(order);
      expect(issued(again.reply)).toBe(false);
      expect(world.chain.broadcasts()).toBe(1);
      expect(alive(host)).toBe(true);
      await host.process.stopWithin(60_000);
    });
  });

  test("3. Router の子を決済の後・発行の前に SIGKILL → 入口ごと止まる。同じ配備で立て直すと注文は見届けで決着し、送り直さない。次の購入は通る", async () => {
    await withWorld(async (world) => {
      const deployment = await prepareDeployment(world, { witnessIntervalMs: 1_000, restartMs: 500 });
      const host = await launch(world, deployment);
      await waitFor(() => countLines(host, "listening ") === 1, "the real facilitator to listen", 60_000);
      const order = await openOrder(host);
      world.chain.holdEvidenceReceipts = true;
      const paying = pay(order).catch((error: unknown) => error);
      await waitFor(() => host.facilitatorJournal().some((r) => r["type"] === "settled"), "the facilitator to settle", 60_000);
      // 落とす点は「Router が決済の成功の答えを記録した後（`source_acknowledged`）・発行の前」。facilitator の `settled` だけを待つと、負荷の下では
      // Router がまだ答えを受けていない（記録の前に落ちる = 別の場合: 期限の後の共通の決着まで待つ）ことがあり、試験の場合が定まらない。
      await waitFor(() => host.journal().some((r) => r["event"] === "source_acknowledged"), "the Router to record the settlement answer", 60_000);
      const [router] = host.routerPids();
      process.kill(router!, "SIGKILL");
      await paying;
      await host.process.exited;
      expect(host.process.stderr()).toMatch(/exited: stopping the entry/);
      world.chain.holdEvidenceReceipts = false;
      expect(world.chain.broadcasts()).toBe(1);
      // 同じ配備（journal・鍵・port）で立て直す。
      const again = await launch(world, deployment);
      await waitFor(() => countLines(again, "listening ") >= 2, "the restarted facilitator to listen", 60_000);
      const paymentId = paymentIdFor(again, order.credential);
      expect(paymentId).toBeDefined();
      await waitFor(() => reconciledOutcomeOf(again, paymentId) !== undefined, "the witness to resolve the order", 120_000);
      expect(["finalized", "paid_finalized"]).toContain(reconciledOutcomeOf(again, paymentId));
      expect(world.chain.broadcasts()).toBe(1);
      expect(intentsFor(again, order.credential)).toBe(1);
      // 次の購入は通る。
      const next = await openOrder(again);
      const paid = await pay(next);
      expect(issued(paid.reply), paid.reply.text).toBe(true);
      expect(world.chain.broadcasts()).toBe(2);
      const stopped = await again.process.stopWithin(60_000);
      expect(stopped.code, stopped.stderrAfter).toBe(0);
    });
  });
});
