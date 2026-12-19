/**
 * 合成の chain（`tests/fixtures/chain-rpc.ts`）に、Base の手数料の口（GasPriceOracle と L1Block）の答えを足す（**試験専用**。タスク P-T9b）。
 *
 * - 答えるのは `eth_call` の 7 つの読み取りだけ: GasPriceOracle の `isEcotone()`・`isFjord()`・`isIsthmus()`・`isJovian()`・`getL1FeeUpperBound(uint256)`、
 *   L1Block の `operatorFeeScalar()`・`operatorFeeConstant()`。selector は viem で独立に求める（実装の定数を使わない）。
 * - 値・読めない口・生の答えは `GasOracleState` を書き換えて変える（試験の途中でも効く）。
 */
import { encodeAbiParameters, toFunctionSelector } from "viem";

import type { RecordedCall, StubAnswer, StubOverride } from "./chain-rpc.js";

export const GAS_PRICE_ORACLE = "0x420000000000000000000000000000000000000f";
export const L1_BLOCK = "0x4200000000000000000000000000000000000015";

export const SELECTORS = Object.freeze({
  isEcotone: toFunctionSelector("isEcotone()"),
  isFjord: toFunctionSelector("isFjord()"),
  isIsthmus: toFunctionSelector("isIsthmus()"),
  isJovian: toFunctionSelector("isJovian()"),
  getL1FeeUpperBound: toFunctionSelector("getL1FeeUpperBound(uint256)"),
  operatorFeeScalar: toFunctionSelector("operatorFeeScalar()"),
  operatorFeeConstant: toFunctionSelector("operatorFeeConstant()"),
});

export type OracleRead = keyof typeof SELECTORS;

export interface GasOracleState {
  ecotone: boolean;
  fjord: boolean;
  isthmus: boolean;
  jovian: boolean;
  operatorFeeScalar: bigint;
  operatorFeeConstant: bigint;
  l1UpperBound: bigint;
  /** 読めない口（transport の失敗）。 */
  readonly failing: Set<OracleRead>;
  /** 生の答え（形の崩れ）。 */
  readonly raw: Map<OracleRead, string>;
  /** `getL1FeeUpperBound` に渡された大きさ（10 進）。 */
  readonly sizes: bigint[];
  /** 読んだ順（読み取りの名前と、block の指定）。 */
  readonly reads: Array<{ readonly read: OracleRead; readonly block: unknown }>;
  /** 署名者の口座（`eth_getBalance`・`eth_getTransactionCount`。どのアドレスにも同じ値で答える）。 */
  accountBalance: bigint;
  accountNonce: bigint;
  /** 読めない口座の読み取り。 */
  readonly accountFailing: Set<"eth_getBalance" | "eth_getTransactionCount">;
  /** `eth_getTransactionCount` の答えを block の指定（`latest`・`pending`）ごとに差し替える（`null`・形の違う値を試す）。 */
  readonly nonceAnswers: Map<string, unknown>;
  /** 口座の読み取り（method と block の指定）。 */
  readonly accountReads: Array<{ readonly method: string; readonly block: unknown }>;
}

/** Jovian・運用者の手数料 0・L1 の上限 1,000,000,000 wei（0.000000001 ETH）。署名者の口座は残高 0.001 ETH・nonce 0。 */
export function gasOracleState(): GasOracleState {
  return {
    ecotone: true,
    fjord: true,
    isthmus: true,
    jovian: true,
    operatorFeeScalar: 0n,
    operatorFeeConstant: 0n,
    l1UpperBound: 1_000_000_000n,
    failing: new Set(),
    raw: new Map(),
    sizes: [],
    reads: [],
    accountBalance: 1_000_000_000_000_000n,
    accountNonce: 0n,
    accountFailing: new Set(),
    nonceAnswers: new Map(),
    accountReads: [],
  };
}

const word = (value: bigint): string => encodeAbiParameters([{ type: "uint256" }], [value]);

function readOf(call: RecordedCall): OracleRead | undefined {
  if (call.method !== "eth_call") return undefined;
  const target = (call.params as Array<{ to?: string; data?: string }>)[0];
  const to = target?.to?.toLowerCase();
  const data = target?.data?.toLowerCase() ?? "";
  for (const [name, selector] of Object.entries(SELECTORS) as Array<[OracleRead, string]>) {
    if (!data.startsWith(selector)) continue;
    const onOracle = name !== "operatorFeeScalar" && name !== "operatorFeeConstant";
    if (to === (onOracle ? GAS_PRICE_ORACLE : L1_BLOCK)) return name;
  }
  return undefined;
}

/** 合成の chain の override。手数料の口でない呼び出しには答えない（`undefined`）。 */
export function gasOracleOverride(state: GasOracleState): StubOverride {
  return (call): StubAnswer | undefined => {
    if (call.method === "eth_getBalance" || call.method === "eth_getTransactionCount") {
      const params = call.params as unknown[];
      state.accountReads.push({ method: call.method, block: params[1] });
      if (state.accountFailing.has(call.method)) return { fail: true };
      if (call.method === "eth_getTransactionCount" && state.nonceAnswers.has(String(params[1]))) return { result: state.nonceAnswers.get(String(params[1])) };
      return { result: `0x${(call.method === "eth_getBalance" ? state.accountBalance : state.accountNonce).toString(16)}` };
    }
    const read = readOf(call);
    if (read === undefined) return undefined;
    const params = call.params as Array<{ data?: string } | unknown>;
    state.reads.push({ read, block: params[1] });
    if (state.failing.has(read)) return { fail: true };
    const raw = state.raw.get(read);
    if (raw !== undefined) return { result: raw };
    switch (read) {
      case "getL1FeeUpperBound": {
        const data = (params[0] as { data: string }).data;
        if (data.length !== 10 + 64) return { error: { code: 3, message: "execution reverted" } };
        state.sizes.push(BigInt(`0x${data.slice(10)}`));
        return { result: word(state.l1UpperBound) };
      }
      case "isEcotone":
        return { result: word(state.ecotone ? 1n : 0n) };
      case "isFjord":
        return { result: word(state.fjord ? 1n : 0n) };
      case "isIsthmus":
        return { result: word(state.isthmus ? 1n : 0n) };
      case "isJovian":
        return { result: word(state.jovian ? 1n : 0n) };
      case "operatorFeeScalar":
        return { result: word(state.operatorFeeScalar) };
      case "operatorFeeConstant":
        return { result: word(state.operatorFeeConstant) };
    }
  };
}
