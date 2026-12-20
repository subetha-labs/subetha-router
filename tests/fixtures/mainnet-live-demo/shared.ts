/**
 * P-T14c の試験の入口（`tests/live/`）の**手元の通し**の部品（**試験専用**。タスク P-T14b の b4）。
 *
 * 承認された枝を、リポジトリの承認の記録（「未承認」のまま）に触れずに通すための、差し込む合成の部品。`tests/live/` の**合成の道**
 * （`runSyntheticLiveEntry`・`syntheticLive…`）だけを使う:
 * - 承認の記録: 試験が作って一時ファイルに置いた合成の記録（`MAINNET_LIVE_DEMO_APPROVAL_FILE`）。
 * - 鍵: 試験が作った種（`MAINNET_LIVE_DEMO_SEED`）から求めた合成の鍵だけ（合成の道は、鍵のファイルを読む口を持たず、ほかの鍵を拒む）。
 * - transport の差し替え: 試験の CA、どの名前も公開アドレスに解決する名前解決、TCP の行き先を loopback の決めた port へ向ける差し替え。
 *   **表に無い host へは接続しない**（`UnmappedFixtureHostError`）。合成の道は、差し替えが無ければ起動せず、行き先が `127.0.0.1` でなければ止める。
 *   したがって、この通しの子は loopback の外へ出られない（本物の RPC・本物の上流には届かない）。
 * 本物の入口と子（`tests/live/entry.ts`・`router-child.ts`・`facilitator-child.ts`）は、この module を import しない（試験で固定する）。
 */
import { readFileSync } from "node:fs";

import type { DynamicTransportHooks } from "../../../src/main.js";
import { FIXTURE_PUBLIC_ADDRESS, UnmappedFixtureHostError } from "../dynamic/dial.js";

export const LIVE_DEMO_ENV = Object.freeze({
  /** 合成の承認の記録（JSON）。 */
  approvalFile: "MAINNET_LIVE_DEMO_APPROVAL_FILE",
  /** host → loopback の port（JSON）。 */
  dialMap: "MAINNET_LIVE_DEMO_DIAL_MAP",
  /** 試験の CA。 */
  caPath: "MAINNET_LIVE_DEMO_CA_PATH",
  /** 合成の鍵の種（32 桁の hex）。 */
  seed: "MAINNET_LIVE_DEMO_SEED",
});

/** 通しの入口だけが読む: 試験が「試みを始める・終える」を頼むファイルを置く directory（子には渡さない）。 */
export const LIVE_DEMO_COMMAND_DIR_ENV = "MAINNET_LIVE_DEMO_COMMAND_DIR";

/**
 * 任意（b5）。通しの Router の子だけが読む: 見届けの間隔（ms）。入口が生成した見届けの設定（`SUBETHA_MAINNET_WITNESS`）の `intervalMs` だけを
 * 短くする（P-T12 の試験の入口の `MAINNET_SHAPE_TEST_WITNESS_INTERVAL_MS` と同じ扱い。本番の既定は変えない）。
 */
export const LIVE_DEMO_WITNESS_INTERVAL_ENV = "MAINNET_LIVE_DEMO_WITNESS_INTERVAL_MS";

/** 任意（b5）。通しの購入の道具の入口（`driver.ts`）だけが読む、試験の口（JSON。落とす段・取り消す段・待つ時間）。 */
export const LIVE_DEMO_DRIVER_ENV = "MAINNET_LIVE_DEMO_DRIVER";

export const LIVE_DEMO_SCRIPTS = Object.freeze({
  entry: "tests/fixtures/mainnet-live-demo/entry.ts",
  /** b5: 買い手の道具と照らし合わせを動かす入口。 */
  driver: "tests/fixtures/mainnet-live-demo/driver.ts",
  router: "tests/fixtures/mainnet-live-demo/router-child.ts",
  facilitator: "tests/fixtures/mainnet-live-demo/facilitator-child.ts",
});

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") {
    process.stderr.write(`${name} is required\n`);
    process.exit(2);
  }
  return value;
}

/** 合成の承認の記録（試験が作ったもの）。 */
export function demoApprovalRecord(): unknown {
  return JSON.parse(readFileSync(required(LIVE_DEMO_ENV.approvalFile), "utf8")) as unknown;
}

/** 合成の鍵の種。 */
export function demoSeed(): string {
  return required(LIVE_DEMO_ENV.seed);
}

/** loopback の決めた port にだけ届く差し替え。 */
export function demoHooks(): DynamicTransportHooks {
  const dial = JSON.parse(required(LIVE_DEMO_ENV.dialMap)) as Record<string, number>;
  const ca = readFileSync(required(LIVE_DEMO_ENV.caPath), "utf8");
  return {
    interfaces: () => [],
    tls: { ca: [ca] },
    lookup: (_hostname, _options, callback) => {
      callback(null, [{ address: FIXTURE_PUBLIC_ADDRESS, family: 4 }]);
    },
    dialForTest: (target) => {
      if (!Object.hasOwn(dial, target.hostname)) throw new UnmappedFixtureHostError();
      return { host: "127.0.0.1", port: dial[target.hostname]! };
    },
  };
}

/** 子へ渡す、通しの env（そのまま写す）。 */
export function demoChildEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.values(LIVE_DEMO_ENV)) out[name] = required(name);
  const witness = process.env[LIVE_DEMO_WITNESS_INTERVAL_ENV];
  if (witness !== undefined && witness !== "") out[LIVE_DEMO_WITNESS_INTERVAL_ENV] = witness;
  return out;
}
