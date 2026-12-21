/**
 * 承認された枝の組み立て（タスク P-T14b の b4。入口の (6) の段）: mainnet の branch の計画を、本番と同じ組み立て（`startMainnetShapeHostForTest` →
 * `runHost`: facilitator の子の見守りと立て直し・運用者の口・drain）で起動する。子は入口が選んだ実行ファイル（Router の子と、本物の facilitator）。
 *
 * 鍵は、ここで初めて、このプロセスの env の起動側の名前に置く（起動側の計画が、それぞれの子に要る鍵だけを、子の読む名前に写す: gas の鍵は
 * Router の子に渡らず、Router の鍵は facilitator の子に渡らない）。子が立ったら、このプロセスの env から消す。
 *
 * **2 つの道**（レビュー 1 回目の後。両方が通る中身 `start` は export しない）:
 * - `composeRealLiveHost`: 渡された鍵（本物の鍵のファイルから読んだもの）で起動する。**この関数そのものが、リポジトリの承認の記録を確かめる**
 *   （引数で記録を受けない）。「未承認」の間は、鍵を env に置く前・子を作る前に拒む。別の script が直接 import して呼んでも同じ。
 * - `composeSyntheticLiveHost`: 鍵を受けない。種から求めた合成の鍵（`synthetic.ts`）だけで起動する。
 */
import { MAINNET_PUBLIC_HOST_ENV, startMainnetShapeHostForTest, type HostOptions, type HostOverridesForTest } from "../../tools/remote-mcp.js";
import { initMainnetShapeJournal, TEST_BASE_SEPOLIA_SHAPE_NETWORKS } from "../fixtures/mainnet-shape-host.js";
import { LIVE_APPROVAL_RECORD } from "./approval-record.js";
import { checkLiveApprovalRecord } from "./approval.js";
import { LiveRefusal } from "./refusal.js";
import { assertSyntheticScripts, syntheticLiveKeysOf } from "./synthetic.js";

/** 立った起動側（後ろの入口の port・Router の port など）。 */
export interface LiveHostStarted {
  readonly mcpPort: number;
  readonly routerPort: number;
  readonly facilitatorPort?: number;
  readonly journalPath: string;
}

export interface LiveHostComposeInput {
  /** 起動側の選択肢（84532 の試験の束・loopback・mainnet の branch）。 */
  readonly options: HostOptions;
  /** 子の実行ファイルと、子へ足す env（子の設定の env を上書きしない）。 */
  readonly overrides: HostOverridesForTest;
}

async function start(input: LiveHostComposeInput, keyEnv: Readonly<Record<string, string>>): Promise<LiveHostStarted> {
  const names = Object.keys(keyEnv);
  for (const name of names) process.env[name] = keyEnv[name];
  try {
    // Router の journal が無ければ作る（本番の初期化の道具と同じ読み取り・同じ検査。束と表は 84532 の試験のもの）。
    await initMainnetShapeJournal(input.options, process.env, TEST_BASE_SEPOLIA_SHAPE_NETWORKS);
    return await startMainnetShapeHostForTest(input.options, input.overrides);
  } finally {
    for (const name of names) delete process.env[name];
  }
}

/** 本物の道。`keyEnv` は、起動側が読む鍵の env（Router の送信用の鍵と gas の鍵。値は秘密）。 */
export async function composeRealLiveHost(input: LiveHostComposeInput & { readonly keyEnv: Readonly<Record<string, string>> }): Promise<LiveHostStarted> {
  // リポジトリの承認の記録（「未承認」なら、ここで拒む。鍵を env に置く前）。
  checkLiveApprovalRecord(LIVE_APPROVAL_RECORD);
  return start({ options: input.options, overrides: input.overrides }, input.keyEnv);
}

/**
 * 合成の道。鍵は種から求める（受け取らない）。起動する子の実行ファイルは、2 つとも名指しで、`tests/fixtures/` の下だけ
 * （本物の子 `tests/live/…` や、起動側の既定の子を、合成の鍵で起動しない）。listen する先は loopback だけ。
 * 保証することと、信頼に依ることは `synthetic.ts` の注記のとおり（`tests/fixtures/` の下の子が何をするかは、ここでは縛れない）。
 */
export async function composeSyntheticLiveHost(input: LiveHostComposeInput, seed: string): Promise<LiveHostStarted> {
  assertSyntheticScripts([input.overrides.childScriptForTest, input.overrides.facilitatorScriptForTest]);
  if (input.options.bind !== "127.0.0.1") throw new LiveRefusal("invocation", "synthetic_bind");
  const keys = syntheticLiveKeysOf(seed);
  return start({ options: input.options, overrides: input.overrides }, { [MAINNET_PUBLIC_HOST_ENV.routerKey]: keys.router, [MAINNET_PUBLIC_HOST_ENV.gasKey]: keys.gas });
}
