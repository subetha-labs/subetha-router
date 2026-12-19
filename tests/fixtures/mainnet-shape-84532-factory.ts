/**
 * 本物の facilitator の核を 84532（Base Sepolia）の試験の束で動かす、**試験だけの factory**（タスク P-T14b の b2）。
 *
 * - 受けるのは、変えられない・辻褄の合った 84532 の組 **1 つだけ**（`BASE_SEPOLIA_SHAPE_CORE_FRAME`: network・chain id・資産・domain・承認した実装・
 *   network の表が 1 組）。factory に組を選ぶ引数は無い。network・上限・除外を別々に上書きする口も無い。
 * - 組は、この試験の束（`mainnet-shape-host.ts` の値）から作る。核（`tools/evm-facilitator.ts`）は自分の閉じた 2 つの組と値で比べ、同じ時だけ動く
 *   （束の値と核の値が 1 つでも食い違えば、env を読む前に拒む）。
 * - 起動の確かめ・journal の印と控え・lock・送る順・receipt の結び付け・起動の復旧・上限・gas の方針は、本番の道と同じ 1 つの実装
 *   （`tools/evm-facilitator-mainnet.ts` の中継を通す）。
 * - `src/`・`tools/` はこの module も 84532 の束も参照しない（直接にも、re-export・動的な import を通しても。`tests/unit/mainnet-shape-84532-boundary.test.ts` で固定する）。
 * 本物の RPC・本物の鍵・資金は無い（つなぐ transport は試験が渡す合成のものだけ）。
 */
import type { CliOutput, MainnetCoreFrame } from "../../tools/evm-facilitator.js";
import {
  createMainnetFacilitatorWithCoreFrame,
  startMainnetFacilitatorWithCoreFrame,
  type CreatedMainnetFacilitator,
  type MainnetFacilitatorEntryOptions,
  type RunningMainnetFacilitator,
} from "../../tools/evm-facilitator-mainnet.js";
import { TEST_BASE_SEPOLIA_CHAIN_ID, TEST_BASE_SEPOLIA_IMPLEMENTATION, TEST_BASE_SEPOLIA_NETWORK, TEST_BASE_SEPOLIA_SHAPE_NETWORKS, TEST_BASE_SEPOLIA_USDC } from "./mainnet-shape-host.js";

/** 84532 の組（凍った 1 つの object。値は試験の束と同じ）。 */
export const BASE_SEPOLIA_SHAPE_CORE_FRAME: MainnetCoreFrame = Object.freeze({
  network: TEST_BASE_SEPOLIA_NETWORK,
  chainId: TEST_BASE_SEPOLIA_CHAIN_ID,
  asset: TEST_BASE_SEPOLIA_USDC,
  domain: Object.freeze({ name: "USDC", version: "2" }),
  expectedImplementation: TEST_BASE_SEPOLIA_IMPLEMENTATION,
  networks: TEST_BASE_SEPOLIA_SHAPE_NETWORKS,
});

/** 84532 の束で本物の核を組む（listen しない）。 */
export function createBaseSepoliaShapeFacilitatorForTest(options: MainnetFacilitatorEntryOptions): Promise<CreatedMainnetFacilitator> {
  return createMainnetFacilitatorWithCoreFrame(options, BASE_SEPOLIA_SHAPE_CORE_FRAME);
}

/** 84532 の束で本物の核を組み、起動の確かめが全て通った後でだけ 127.0.0.1 に listen する。 */
export function startBaseSepoliaShapeFacilitatorForTest(options: MainnetFacilitatorEntryOptions & { readonly listenPortForTest?: number; readonly out?: CliOutput }): Promise<RunningMainnetFacilitator> {
  return startMainnetFacilitatorWithCoreFrame(options, BASE_SEPOLIA_SHAPE_CORE_FRAME);
}
