/**
 * 自前の facilitator の mainnet の形の、本物の chain の読み取りと SDK の verify（タスク P-T14b の b3。`docs/mainnet-public-i1-tasks.md` の
 * 「P-T14b の設計と小分け」）。`tools/evm-facilitator-mainnet.ts` の入口が受ける `chainIoOf` の本物の実装で、渡された transport
 * （https の JSON-RPC の transport。`src/adapters/chain/https-json-rpc.ts`）の上だけで動く。
 *
 * **どの入口からも参照しない部品。** `src/`・`tools/` の入口・ほかの module はこれを import しない（`tests/unit/mainnet-real-connection-boundary.test.ts`
 * が守る）。つなぐのは P-T14c（承認の記録がある時の、`tests/` の下の試験の入口）と P-T13（本番）。
 *
 * - network ごとの定数を持たない。chain id は、入口が確かめた束の network（`eip155:<id>`）から読み、資産は呼び出しごとに核が渡す。
 * - 読み取りは 1 つずつの JSON-RPC（batch にしない・再送しない・ほかの方法に落ちない）。答えの形はここで確かめる。核が自分で確かめる 4 つ
 *   （`authorizationState`・最新の block・block の時刻・見つける log）は、形の違う答え・無い答えを**そのまま核に渡す**（核の厳しい読み口
 *   `strictReaderOf` が「食い違い」「読めない」に分ける。ここで「読み取りの失敗」に丸めない）。
 * - 手数料の見積もり: `maxPriorityFeePerGas` = `eth_maxPriorityFeePerGas`、`maxFeePerGas` = 最新の block の基本料 × 1.2 + 優先分
 *   （testnet の形の読み取りが使う viem の見積もりと同じ式。2 回の読み取りで、`eth_gasPrice` への落ち方は無い）。上限は核が掛ける。
 * - SDK の verify は `@x402/evm` の `ExactEvmScheme` の verify だけ。SDK に渡す signer の送る関数は、呼ばれたら落とす。SDK の読み取り
 *   （`eth_getCode`・`eth_call`）は viem の client を通るが、再送は 0 回・CCIP の読み取りは無効。verify の失敗は決まった符号に変える
 *   （SDK・viem の文は外に出さない）。
 * - 送信はここに無い。mainnet の形の送信は、入口の送る口（`mainnetSendOf`）が同じ transport に 1 回だけ出す。`mainnetVerifyClientOf` の
 *   viem の client も、どの方法でも（生の取引の送信を含めて）transport を 1 回だけ呼ぶ。
 * - gas の見積もり（`estimateTransferGas`）: mainnet の形の核は、settle のたびに送る前に呼ぶ（読めなければ `gas_estimate_unreadable` で送らない）。
 *   `eth_estimateGas` を 1 回だけ出す（gas の署名者から資産へ、送る取引と同じ `transferWithAuthorization` の calldata。欄は `from`・`to`・`data`
 *   だけ）。答えは、正しい形の正の数（uint64 の内）だけを受ける。0・大きすぎる値・形の違う答えは `malformed_answer`、node の error（revert を
 *   含む）は `rpc_error`。再送しない・ほかの方法に落ちない。見積もりは上限ではない（上限は核が掛ける）。
 * - receipt を待つ読み取り（`waitForReceipt`）は作らない（呼べば失敗）。mainnet の形の核は使わない: 送った後の receipt は入口の送る口
 *   （`mainnetSend.receipt`）、起動の時の照合は `receipt`・`authorizationState` で読む（待つ読み取りは testnet の形の settle だけが使う）。
 * - 失敗の値は決まった符号だけ（URL・答えの本文・元の例外を持たない）。
 */
import { toFacilitatorEvmSigner } from "@x402/evm";
import { ExactEvmScheme } from "@x402/evm/exact/facilitator";
import { createPublicClient, custom, decodeAbiParameters, defineChain, encodeAbiParameters, toEventSelector, toFunctionSelector, type PublicClient } from "viem";

import type { EvidenceRpcTransport } from "../src/adapters/chain/evm-evidence-reader.js";
import { evmChainIdOf } from "../src/shared/networks.js";
import { l1FeeWeiOf, transferCalldataOf, type ChainReader, type Hex, type LogView, type ReceiptView, type SdkVerify, type TransferAuthorizationCall } from "./evm-facilitator.js";
import type { MainnetChainReads } from "./evm-facilitator-mainnet.js";

/** `eth_getLogs` 1 回の block の幅の上限の上限（呼ぶ側の値がこれを越えたら作らない）。 */
export const MAINNET_CHAIN_IO_MAX_LOG_RANGE = 10_000n;
/** network の不一致で verify が断る時の理由。 */
export const CHAIN_IO_NETWORK_MISMATCH = "chain_io_network_mismatch";

export type MainnetChainIoCode =
  /** 作る時の値が違う。 */
  | "config_invalid"
  /** transport の失敗（届かない・期限・形の違う envelope）。 */
  | "rpc_unavailable"
  /** node が JSON-RPC の error で答えた。 */
  | "rpc_error"
  /** 答えの形が違う。 */
  | "malformed_answer"
  /** この部品が作らない読み取り・送信。 */
  | "unsupported"
  /** SDK の verify が終わらなかった。 */
  | "verify_unavailable";

/** 読み取りの失敗。決まった符号だけを持つ（`rpcCode` は node の error の番号。文は持たない）。 */
export class MainnetChainIoError extends Error {
  override readonly name = "MainnetChainIoError";
  constructor(
    readonly code: MainnetChainIoCode,
    readonly rpcCode?: number,
  ) {
    super(`mainnet chain io ${code}`);
  }
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;
const QUANTITY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,63})$/;
const DATA = /^0x([0-9a-fA-F]{2})*$/;
const ZERO_WORD = `0x${"0".repeat(64)}`;
const ONE_WORD = `0x${"0".repeat(63)}1`;
const AUTHORIZATION_STATE = toFunctionSelector("authorizationState(address,bytes32)");
const TOPIC_AUTHORIZATION_USED = toEventSelector("AuthorizationUsed(address,bytes32)");
/** 形の違う答えの印（核の厳しい読み口が「食い違い」と読む。値として読める形にしない）。 */
const MALFORMED_ANSWER = Object.freeze({ malformedChainAnswer: true });

type Call = (method: string, params: readonly unknown[]) => Promise<unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const quantityOf = (value: unknown): bigint | undefined => (typeof value === "string" && QUANTITY.test(value) ? BigInt(value) : undefined);
const hexOf = (value: bigint): string => `0x${value.toString(16)}`;
const wordOfAddress = (address: string): string => address.slice(2).toLowerCase().padStart(64, "0");

/** transport の上の 1 回の JSON-RPC（再送なし）。答えは、同じ `id` で、`result` か `error` のちょうど 1 つであること。 */
function callOf(transport: EvidenceRpcTransport): Call {
  const send = transport.send.bind(transport);
  let id = 700_000;
  return async (method, params) => {
    const own = (id += 1);
    let answer: unknown;
    try {
      answer = JSON.parse(await send(JSON.stringify({ jsonrpc: "2.0", id: own, method, params }), new AbortController().signal));
    } catch {
      throw new MainnetChainIoError("rpc_unavailable");
    }
    if (!isRecord(answer) || answer["jsonrpc"] !== "2.0" || answer["id"] !== own) throw new MainnetChainIoError("rpc_unavailable");
    const hasResult = Object.hasOwn(answer, "result");
    const hasError = Object.hasOwn(answer, "error");
    if (hasResult === hasError) throw new MainnetChainIoError("rpc_unavailable");
    if (hasError) {
      const error = answer["error"];
      // node の error の文と `data` は持たない（文は外に出さない。`data` を上に渡すと、viem が revert の名指す外の URL を読みに行く道ができる）。
      const rpcCode = isRecord(error) && typeof error["code"] === "number" && Number.isSafeInteger(error["code"]) ? error["code"] : undefined;
      throw new MainnetChainIoError("rpc_error", rpcCode);
    }
    return answer["result"];
  };
}

function receiptViewOf(answer: unknown, hash: string): ReceiptView | undefined {
  if (answer === null) return undefined;
  if (!isRecord(answer)) throw new MainnetChainIoError("malformed_answer");
  const status = answer["status"];
  const blockNumber = quantityOf(answer["blockNumber"]);
  const gasUsed = quantityOf(answer["gasUsed"]);
  const effectiveGasPrice = quantityOf(answer["effectiveGasPrice"]);
  const logs = answer["logs"];
  if (typeof answer["transactionHash"] !== "string" || answer["transactionHash"].toLowerCase() !== hash.toLowerCase()) throw new MainnetChainIoError("malformed_answer");
  if ((status !== "0x1" && status !== "0x0") || blockNumber === undefined || gasUsed === undefined || effectiveGasPrice === undefined || !Array.isArray(logs)) throw new MainnetChainIoError("malformed_answer");
  const views: LogView[] = [];
  for (const log of logs as unknown[]) {
    if (!isRecord(log) || typeof log["address"] !== "string" || !ADDRESS.test(log["address"]) || typeof log["data"] !== "string" || !DATA.test(log["data"])) throw new MainnetChainIoError("malformed_answer");
    const topics = log["topics"];
    if (!Array.isArray(topics) || !topics.every((topic) => typeof topic === "string" && WORD.test(topic))) throw new MainnetChainIoError("malformed_answer");
    views.push({ address: log["address"], topics: [...(topics as string[])], data: log["data"] });
  }
  const l1FeeWei = l1FeeWeiOf(answer);
  return { status: status === "0x1" ? "success" : "reverted", blockNumber, gasUsed, effectiveGasPrice, ...(l1FeeWei === undefined ? {} : { l1FeeWei }), logs: views };
}

/** gas の見積もりとして受ける値の上限（EVM の gas は uint64）。 */
const MAX_GAS_ESTIMATE = 2n ** 64n - 1n;

/**
 * 送る取引と同じ calldata。**核が送る取引の data を作る関数そのもの**（`evm-facilitator.ts` の `transferCalldataOf`）を使う: 見積もる
 * calldata と送る calldata が、1 byte も違わない（ここで作り直さない）。作れない署名・値は `undefined`。
 */
function estimateCalldataOf(args: TransferAuthorizationCall): string | undefined {
  try {
    return transferCalldataOf(args);
  } catch {
    return undefined;
  }
}

function readerOf(call: Call, signer: string): ChainReader {
  const unsupported = (): Promise<never> => Promise.reject(new MainnetChainIoError("unsupported"));
  const latestBlock = (): Promise<unknown> => call("eth_getBlockByNumber", ["latest", false]);
  return Object.freeze({
    authorizationState: async (asset: Hex, from: Hex, nonce: Hex) => {
      const answer = await call("eth_call", [{ to: asset.toLowerCase(), data: `${AUTHORIZATION_STATE}${wordOfAddress(from)}${nonce.slice(2).toLowerCase()}` }, "latest"]);
      // 無い答えはそのまま、0 でも 1 でもない答えは形の違う印を核に渡す（核が「読めない」「食い違い」に分ける）。
      if (answer === null || answer === undefined) return answer as never;
      const word = typeof answer === "string" ? answer.toLowerCase() : undefined;
      return (word === ONE_WORD ? true : word === ZERO_WORD ? false : MALFORMED_ANSWER) as boolean;
    },
    blockNumber: async () => {
      const block = await latestBlock();
      if (block === null || block === undefined) return block as never;
      return (isRecord(block) ? (quantityOf(block["number"]) ?? MALFORMED_ANSWER) : MALFORMED_ANSWER) as bigint;
    },
    blockTimestamp: async (blockNumber: bigint) => {
      const block = await call("eth_getBlockByNumber", [hexOf(blockNumber), false]);
      if (block === null || block === undefined) return block as never;
      if (!isRecord(block) || quantityOf(block["number"]) !== blockNumber) return MALFORMED_ANSWER as never;
      const timestamp = quantityOf(block["timestamp"]);
      return (timestamp !== undefined && timestamp <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(timestamp) : MALFORMED_ANSWER) as number;
    },
    authorizationUsedLogs: async (asset: Hex, from: Hex, nonce: Hex, fromBlock: bigint, toBlock: bigint) => {
      const topics = [TOPIC_AUTHORIZATION_USED, `0x${wordOfAddress(from)}`, nonce.toLowerCase()];
      const answer = await call("eth_getLogs", [{ address: asset.toLowerCase(), fromBlock: hexOf(fromBlock), toBlock: hexOf(toBlock), topics }]);
      if (answer === null || answer === undefined) return answer as never;
      if (!Array.isArray(answer)) return MALFORMED_ANSWER as never;
      const out: { transactionHash: Hex; blockNumber: bigint }[] = [];
      for (const log of answer as unknown[]) {
        // 頼んだ contract・頼んだ 3 つの topic の log だけ（違う log を返す node は食い違い）。取り消された log（`removed`）も受けない。
        if (!isRecord(log) || typeof log["address"] !== "string" || log["address"].toLowerCase() !== asset.toLowerCase() || log["removed"] === true) return MALFORMED_ANSWER as never;
        const got = log["topics"];
        if (!Array.isArray(got) || got.length !== 3 || !topics.every((topic, i) => typeof got[i] === "string" && (got[i] as string).toLowerCase() === topic.toLowerCase())) return MALFORMED_ANSWER as never;
        const blockNumber = quantityOf(log["blockNumber"]);
        if (typeof log["transactionHash"] !== "string" || !WORD.test(log["transactionHash"]) || blockNumber === undefined) return MALFORMED_ANSWER as never;
        // 番号が頼んだ範囲の内であることは核が確かめる。
        out.push({ transactionHash: log["transactionHash"] as Hex, blockNumber });
      }
      return out;
    },
    receipt: async (hash: Hex) => receiptViewOf(await call("eth_getTransactionReceipt", [hash]), hash),
    waitForReceipt: unsupported,
    feesPerGas: async () => {
      const block = await latestBlock();
      const baseFee = isRecord(block) ? quantityOf(block["baseFeePerGas"]) : undefined;
      if (baseFee === undefined) throw new MainnetChainIoError("malformed_answer");
      const maxPriorityFeePerGas = quantityOf(await call("eth_maxPriorityFeePerGas", []));
      if (maxPriorityFeePerGas === undefined) throw new MainnetChainIoError("malformed_answer");
      // 基本料そのもの（余裕を掛ける前）も返す: その場の読み直しが、署名した値段の内かを比べる（P-T13b の 2d）。
      return { maxFeePerGas: (baseFee * 12n) / 10n + maxPriorityFeePerGas, maxPriorityFeePerGas, baseFeePerGas: baseFee };
    },
    estimateTransferGas: async (args: TransferAuthorizationCall) => {
      // calldata を作れない呼び出しは、要求を出さずに断る。
      const data = typeof args.asset === "string" && ADDRESS.test(args.asset) ? estimateCalldataOf(args) : undefined;
      if (data === undefined) throw new MainnetChainIoError("unsupported");
      const estimate = quantityOf(await call("eth_estimateGas", [{ from: signer.toLowerCase(), to: args.asset.toLowerCase(), data }]));
      // 0 の見積もり・uint64 を越える値は、読めた値として核に渡さない。
      if (estimate === undefined || estimate < 1n || estimate > MAX_GAS_ESTIMATE) throw new MainnetChainIoError("malformed_answer");
      return estimate;
    },
    nativeBalance: async (address: Hex) => {
      const balance = quantityOf(await call("eth_getBalance", [address.toLowerCase(), "latest"]));
      if (balance === undefined) throw new MainnetChainIoError("malformed_answer");
      return balance;
    },
  });
}

/**
 * transport の上の viem の client（SDK の verify の読み取り用）。再送は 0 回（viem は読み取りを既定で 3 回まで再送する: P-T0 (6)）、
 * CCIP の読み取り（contract の revert が名指す外の URL への fetch）は無効、batch は使わない。どの方法も transport を 1 回だけ呼ぶ。
 */
export function mainnetVerifyClientOf(transport: EvidenceRpcTransport, chainId: number): PublicClient {
  return clientOf(checkedCallOf(callOf(transport)), chainId);
}

/**
 * viem の client が使ってよい方法と、その答えの形。viem は答えの形を確かめない（出力の無い関数の `eth_call` は、`null` や `false` の答えでも
 * 「成功」と読む。`eth_getCode` の `true` は「code がある」と読まれる）。形の違う答えは viem に渡さず、読めない答えにする。
 */
const CLIENT_RESULT_SHAPES: ReadonlyMap<string, RegExp> = new Map([
  ["eth_getCode", DATA],
  ["eth_blockNumber", QUANTITY],
  ["eth_chainId", QUANTITY],
  ["eth_getBalance", QUANTITY],
  ["eth_sendRawTransaction", WORD],
]);

const TRY_AGGREGATE_INPUT = [{ type: "bool" }, { type: "tuple[]", components: [{ type: "address" }, { type: "bytes" }] }] as const;
const TRY_AGGREGATE_OUTPUT = [{ type: "tuple[]", components: [{ type: "bool" }, { type: "bytes" }] }] as const;
/** bytes4 の正しい ABI の形: 1 語ちょうどで、4 バイトの後ろの詰め物は 0。 */
const BYTES4_WORD = /^0x[0-9a-fA-F]{8}0{56}$/;

/**
 * viem の client を通る `eth_call` の、閉じた一覧（selector → 答えの形）。SDK の verify が支えている道で出す読み取りは、これで全て:
 * simulate の `transferWithAuthorization`（v・r・s の署名と、`bytes` の署名の 2 つ）、contract の wallet の `isValidSignature`（ERC-1271）、
 * simulate が失敗した時の診断の `tryAggregate`（Multicall3）。一覧に無い selector・宛先の無い `eth_call` は、要求を出さずに断る。
 * 答えは、偶数桁の hex であるだけでは足りない: viem は、出力の無い関数に 32 バイトの 0 の語が返っても成功と読み、bytes4 の詰め物を見ない。
 * - `transferWithAuthorization`: 出力が無いので `0x` ちょうど。
 * - `isValidSignature`: bytes4 の正しい 1 語。値の判断（魔法の値かどうか）は SDK のまま。
 * - `tryAggregate`: `(bool, bytes)[]` の正しい encoding（読み直して同じ並びに戻ること）で、頼んだ呼び出しと同じ数。中の値の判断は SDK のまま
 *   （診断は「無効」の理由を選ぶだけで、有効にはしない）。
 */
const CALL_RESULT_RULES: ReadonlyMap<string, (result: string, data: string) => boolean> = new Map([
  [toFunctionSelector("transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)"), (result: string) => result === "0x"],
  [toFunctionSelector("transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)"), (result: string) => result === "0x"],
  [toFunctionSelector("isValidSignature(bytes32,bytes)"), (result: string) => BYTES4_WORD.test(result)],
  [
    toFunctionSelector("tryAggregate(bool,(address,bytes)[])"),
    (result: string, data: string) => {
      const [, calls] = decodeAbiParameters(TRY_AGGREGATE_INPUT, `0x${data.slice(10)}`);
      const [results] = decodeAbiParameters(TRY_AGGREGATE_OUTPUT, result as Hex);
      return results.length === calls.length && encodeAbiParameters(TRY_AGGREGATE_OUTPUT, [results]) === result.toLowerCase();
    },
  ],
]);

/** viem の client の下に置く呼び出し: 表に無い方法・selector は要求を出さずに断り、形の違う答えは `malformed_answer` で落とす。 */
function checkedCallOf(call: Call): Call {
  return async (method, params) => {
    if (method === "eth_call") {
      const request = params[0];
      const data = isRecord(request) && typeof request["data"] === "string" && DATA.test(request["data"]) ? request["data"].toLowerCase() : undefined;
      const rule = data === undefined || data.length < 10 ? undefined : CALL_RESULT_RULES.get(data.slice(0, 10));
      if (data === undefined || rule === undefined || !isRecord(request) || typeof request["to"] !== "string" || !ADDRESS.test(request["to"])) throw new MainnetChainIoError("unsupported");
      const result = await call(method, params);
      let fits = false;
      try {
        fits = typeof result === "string" && DATA.test(result) && rule(result, data);
      } catch {
        fits = false;
      }
      if (!fits) throw new MainnetChainIoError("malformed_answer");
      return result;
    }
    const shape = CLIENT_RESULT_SHAPES.get(method);
    if (shape === undefined) throw new MainnetChainIoError("unsupported");
    const result = await call(method, params);
    if (typeof result !== "string" || !shape.test(result)) throw new MainnetChainIoError("malformed_answer");
    return result;
  };
}

function clientOf(call: Call, chainId: number): PublicClient {
  if (!Number.isSafeInteger(chainId) || chainId < 1) throw new MainnetChainIoError("config_invalid");
  const chain = defineChain({ id: chainId, name: `eip155:${String(chainId)}`, nativeCurrency: { name: "native", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [] } } });
  return createPublicClient({
    chain,
    ccipRead: false,
    cacheTime: 0,
    transport: custom({ request: ({ method, params }: { method: string; params?: unknown }) => call(method, Array.isArray(params) ? params : []) }, { retryCount: 0 }),
  });
}

/**
 * `chainIoOf`（`MainnetFacilitatorEntryOptions`）の本物の実装を作る。`maxLogRange` は、送信用の RPC が受ける `eth_getLogs` の block の幅
 * （呼ぶ側が、承認された RPC の事業者に合わせて決める）。返る関数は、入口が起動の確かめを全て通した後に 1 回だけ呼ぶ。
 */
export function mainnetChainIoOf(options: { readonly maxLogRange: bigint }): (input: { readonly network: string; readonly transport: EvidenceRpcTransport; readonly signer: string }) => MainnetChainReads {
  const maxLogRange = options.maxLogRange;
  if (typeof maxLogRange !== "bigint" || maxLogRange < 1n || maxLogRange > MAINNET_CHAIN_IO_MAX_LOG_RANGE) throw new MainnetChainIoError("config_invalid");
  return (input) => {
    const network = input.network;
    const chainId = typeof network === "string" ? evmChainIdOf(network) : undefined;
    if (chainId === undefined || typeof input.signer !== "string" || !ADDRESS.test(input.signer)) throw new MainnetChainIoError("config_invalid");
    const call = callOf(input.transport);
    const reader = readerOf(call, input.signer);
    const checked = checkedCallOf(call);
    // 作る時に 1 度、client が作れることを確かめる（verify ごとの client は下で作る）。
    clientOf(checked, chainId);
    const refuse = (): Promise<never> => Promise.reject(new MainnetChainIoError("unsupported"));
    const verify: SdkVerify = async (paymentPayload, paymentRequirements) => {
      // この読み取りの chain と違う network の要求は、SDK に渡す前に断る（SDK は要求の network から署名の domain の chain id を作る）。
      const accepted = isRecord(paymentPayload) ? paymentPayload["accepted"] : undefined;
      if (!isRecord(paymentRequirements) || paymentRequirements["network"] !== network || !isRecord(accepted) || accepted["network"] !== network) return { isValid: false, invalidReason: CHAIN_IO_NETWORK_MISMATCH };
      /*
       * 1 回の verify の読み取りを見張る。SDK は読み取りの失敗を自分で飲み込んで「無効」と答える所がある（simulate の失敗、支払う人の code の
       * 読み取りの失敗）。読めなかった読み取り（届かない・形の違う答え）が 1 つでもあれば、SDK の答えに関わらず「verify が読めない」にする
       * （読めないことを「無効」と読まない・「有効」とも読まない）。node が error で答えた `eth_call`（simulate の revert など）は SDK の判断のまま。
       * `getCode` は失敗しても reject しない: SDK は資産の code の確かめを先に始め、署名や額で先に断るとその結果を待たない。その読み取りが
       * reject すると、誰も受けない reject が process に残る（facilitator の実行ファイルは、受けられない reject で終了する）。
       * SDK が待たずに答えた後も、始めた読み取りが全て終わるのを待ってから、読めなかった印を見る（遅れて落ちる読み取りも数える）。
       * 待つ時間は、transport の 1 回の呼び出しの期限で限られる。
       */
      let unreadable = false;
      const outstanding = new Set<Promise<void>>();
      const watched: Call = (method, params) => {
        const work = checked(method, params).catch((error: unknown) => {
          // `eth_call` への node の error（revert）だけが SDK の判断に残る。`eth_getCode` の error は、ここで「読めない」にする
          // （SDK に渡す `getCode` の側の印は、この読み取りを待ち終えた後に立つことがある）。
          if (method !== "eth_call" || !(error instanceof MainnetChainIoError) || error.code !== "rpc_error") unreadable = true;
          throw error;
        });
        outstanding.add(work.then(() => {}, () => {}));
        return work;
      };
      const client = clientOf(watched, chainId);
      // SDK の verify だけに使う signer。送る関数は呼ばれたら落とす（verify は送らない。送信は入口の送る口だけ）。
      const scheme = new ExactEvmScheme(
        toFacilitatorEvmSigner({
          address: input.signer as Hex,
          readContract: (args) => client.readContract(args as never) as Promise<unknown>,
          verifyTypedData: (args) => client.verifyTypedData(args as never),
          writeContract: refuse,
          sendTransaction: refuse,
          waitForTransactionReceipt: refuse,
          getCode: (args) =>
            client.getCode(args).catch(() => {
              unreadable = true;
              return undefined;
            }),
        }),
      );
      let result: unknown;
      let threw = false;
      try {
        result = await scheme.verify(paymentPayload as never, paymentRequirements as never);
      } catch {
        threw = true;
      }
      // 始めた読み取りが全て終わるまで待つ（待つ間に始まった読み取りも）。
      while (outstanding.size > 0) {
        const pending = [...outstanding];
        outstanding.clear();
        await Promise.all(pending);
      }
      // SDK・viem の例外の文は出さない。
      if (threw) throw new MainnetChainIoError("verify_unavailable");
      if (unreadable) throw new MainnetChainIoError("verify_unavailable");
      if (!isRecord(result) || typeof result["isValid"] !== "boolean") throw new MainnetChainIoError("verify_unavailable");
      const reason = result["invalidReason"];
      const payer = result["payer"];
      return { isValid: result["isValid"], ...(typeof reason === "string" ? { invalidReason: reason } : {}), ...(typeof payer === "string" ? { payer } : {}) };
    };
    return Object.freeze({ reader, verify, maxLogRange });
  };
}
