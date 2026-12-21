/**
 * mainnet の形の通しの試験の合成の chain（**試験専用**。タスク P-T12）。試験のプロセスの中の loopback の http の JSON-RPC で、2 つの port を持つ:
 * - 証拠の口（Router の子の `EvmEvidenceReader` が読む。`MAINNET_SHAPE_TEST_CHAIN_URL`）
 * - 送信の口（本物の facilitator の子が読み、送る。`MAINNET_SHAPE_TEST_SEND_CHAIN_URL`）
 * 2 つの口は同じ 1 つの chain（`StubChain`）を見る。口を分けたのは、片方だけを止める試験（証拠の読み取りが止まる間に落とす）のため。
 *
 * 答えるもの: `chain-rpc.ts` の block・receipt・log・状態の読み取り、`mainnet-gas-oracle.ts` の手数料の口、署名者ごとの残高と nonce、
 * `eth_sendRawTransaction`（生の取引を解き、署名者を復元し、`transferWithAuthorization` の calldata の authorization から取引を作って載せる。
 * 実費 = gas の量 × 値段 + L1 の分 を署名者の残高から引き、nonce を進める）、偽物の facilitator の `/include`（P-T11 と同じ）。
 * 本物の RPC・本物の鍵・資金は無い。
 */
import http from "node:http";

import { decodeFunctionData, domainSeparator, keccak256, parseAbi, parseTransaction, recoverTransactionAddress, recoverTypedDataAddress, serializeSignature, type Hex } from "viem";

import { ChainRpcStub, StubChain, authorizationTx, fillerTx, type StubTx } from "./chain-rpc.js";
import { gasOracleOverride, gasOracleState, type GasOracleState } from "./mainnet-gas-oracle.js";

const EIP3009_ABI = parseAbi(["function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)"]);

const AUTHORIZATION_TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

/** node が送信を断る（JSON-RPC の error で答える。載せない）。 */
class NodeRejection extends Error {}

/** 載せた取引の実費の成分（receipt に載せる値）。 */
export const SYNTHETIC_GAS_USED = 80_000n;
export const SYNTHETIC_GAS_PRICE = 5_000_000n;
export const SYNTHETIC_L1_FEE = 1_000_000n;
export const SYNTHETIC_TX_COST = SYNTHETIC_GAS_USED * SYNTHETIC_GAS_PRICE + SYNTHETIC_L1_FEE;

export interface ShapeChainOptions {
  readonly chainId: number;
  readonly usdc: string;
  readonly implementation: string;
  readonly domainName: string;
}

export interface ShapeChainServer {
  /** 証拠の口（Router の子）。 */
  readonly url: string;
  /** 送信の口（facilitator の子）。 */
  readonly sendUrl: string;
  readonly chain: StubChain;
  readonly oracle: GasOracleState;
  /** 載せた取引の hash（`/include` と `eth_sendRawTransaction` の両方。順に）。 */
  readonly included: string[];
  /** authorization の nonce（小文字）→ 載せた取引の hash。 */
  readonly includedByNonce: Map<string, string>;
  /** 届いた `eth_sendRawTransaction` の数（送り直しを数える）。 */
  broadcasts(): number;
  /** 署名者（小文字）の残高を決める（最初の入金）。 */
  fund(address: string, wei: bigint): void;
  balanceOf(address: string): bigint;
  /**
   * 送信の口の `eth_sendRawTransaction` の扱い: `"mine"`（載せて答える）、`"mine_then_hang"`（載せるが答えない = 送った直後に落とす試験）、
   * `"hang"`（載せずに答えない）。
   */
  sendMode: "mine" | "mine_then_hang" | "hang";
  /** 真の間、証拠の口の `eth_getTransactionReceipt` は答えない（決済の後・発行の前に落とす試験）。 */
  holdEvidenceReceipts: boolean;
  /**
   * 真の間に載せた取引の log は、真の間だけ block の log の答え（`eth_getLogs`）に出ない（receipt には出る）。node の log の索引にまだ無い取引 =
   * その間の探索では本当に見つからない支払い（運用者が取引の hash を示す場合の試験）。偽に戻すと索引が追いついた形（block の log にも出る）。
   */
  hideFromLogSearch: boolean;
  /** 証拠の口の要求の数（方法ごと）。 */
  readonly evidenceCalls: Map<string, number>;
  close(): Promise<void>;
}

export async function startShapeChainServer(options: ShapeChainOptions): Promise<ShapeChainServer> {
  const nowSeconds = (): bigint => BigInt(Math.floor(Date.now() / 1000));
  const usdc = options.usdc.toLowerCase();
  const chain = new StubChain({
    firstTimestamp: nowSeconds() - 120n,
    implementation: options.implementation,
    domainSeparator: domainSeparator({ domain: { name: options.domainName, version: "2", chainId: options.chainId, verifyingContract: options.usdc as Hex } }).toLowerCase(),
  });
  const stub = new ChainRpcStub(chain, { chainId: options.chainId, proxy: options.usdc });
  const oracle = gasOracleState();
  const balances = new Map<string, bigint>();
  const nonces = new Map<string, bigint>();
  let broadcasts = 0;
  // 署名者ごとの残高と nonce（手数料の口の override より先）。
  stub.override((call) => {
    if (call.method !== "eth_getBalance" && call.method !== "eth_getTransactionCount") return undefined;
    const address = String((call.params as unknown[])[0]).toLowerCase();
    const value = call.method === "eth_getBalance" ? (balances.get(address) ?? 0n) : (nonces.get(address) ?? 0n);
    return { result: `0x${value.toString(16)}` };
  });
  stub.override(gasOracleOverride(oracle));
  // この合成の chain は block の時刻を 1 秒ずつ進める（核の `chronological` は「時刻は減らない」だけを求める: P-T14b の b1）。送った後に確認の数だけ block をまとめて掘る（1 回 21 block）ので、
  // 頭は普段は今より `LAG_SECONDS` 前に置き、まとめて掘った分は今を越えてよい。許しは Router の証拠の読み手が ±30 秒、facilitator が ±60 秒:
  // 続けて 2 回の送信までは越えない（頭は今 + 22 秒まで）。刻みは頭が今 − LAG に追いつくまで止まる。
  const LAG_SECONDS = 20n;
  const stamp = (): bigint => {
    const head = chain.head().timestamp + 1n;
    const floor = nowSeconds() - LAG_SECONDS;
    return floor > head ? floor : head;
  };
  const tags = (): void => {
    chain.tags.safe = chain.head().number - 5n;
    chain.tags.finalized = chain.head().number - 10n;
  };
  chain.mineMany(30, (i) => ({ timestamp: nowSeconds() - LAG_SECONDS - 29n + BigInt(i) }));
  tags();
  const included: string[] = [];
  const includedByNonce = new Map<string, string>();
  const ticker = setInterval(() => {
    if (chain.head().timestamp >= nowSeconds() - LAG_SECONDS) return;
    chain.mine({ timestamp: stamp() });
    tags();
  }, 1_000);
  /** 使った authorization（`from|nonce`。小文字）。同じ authorization の 2 回目は失敗の取引になる。 */
  const usedAuthorizations = new Set<string>();
  /** `hideFromLogSearch` が真の間に載せた取引の hash（その間だけ log を探索に出さない）。 */
  const hiddenFromLogSearch = new Set<string>();
  const includeBlock = (txs: StubTx[], nonce: string, hash: string, timestamp: bigint = stamp(), succeeded = true): void => {
    chain.mine({ txs, timestamp });
    chain.mineMany(20, () => ({ timestamp: stamp() }));
    tags();
    included.push(hash);
    if (succeeded) includedByNonce.set(nonce.toLowerCase(), hash);
  };

  /**
   * 生の取引を確かめて載せる（送信の口。R-k should-fix 5）。返すのは取引の hash。
   * - node の拒否（`NodeRejection`。載せない・nonce を進めない）: 取引の chain id が chain と違う、取引の nonce が署名者の次の nonce と違う、
   *   宛先が USDC でない・calldata が `transferWithAuthorization` でない。
   * - 載るが失敗（status `0x0`、log なし、authorization は使わない。実費は引き、nonce は進む）: 署名の v が 27・28 でない、authorization の EIP-712 の署名が `from` に戻らない
   *   （domain は chain の USDC: 名前・版 2・chain id・contract）、取り込みの block の時刻が `validAfter < 時刻 < validBefore` でない、使用済み。
   */
  const mineRaw = async (raw: Hex): Promise<string> => {
    const tx = parseTransaction(raw);
    if (tx.chainId !== options.chainId) throw new NodeRejection("invalid chain id");
    const signer = (await recoverTransactionAddress({ serializedTransaction: raw as never })).toLowerCase();
    if (BigInt(tx.nonce ?? -1) !== (nonces.get(signer) ?? 0n)) throw new NodeRejection("nonce mismatch");
    if (tx.to?.toLowerCase() !== usdc || tx.data === undefined) throw new NodeRejection("unexpected transaction");
    let args: readonly [Hex, Hex, bigint, bigint, bigint, Hex, number, Hex, Hex];
    try {
      args = decodeFunctionData({ abi: EIP3009_ABI, data: tx.data }).args as typeof args;
    } catch {
      throw new NodeRejection("unexpected calldata");
    }
    const [from, to, value, validAfter, validBefore, nonce, v, r, s] = args;
    const hash = keccak256(raw).toLowerCase();
    const timestamp = stamp();
    const authorizationKey = `${from.toLowerCase()}|${nonce.toLowerCase()}`;
    // USDC の `ecrecover` は v に 27 か 28 だけを受ける（0/1 や EIP-155 の形は失敗）。署名を戻す前に確かめる。
    const signedBy = v !== 27 && v !== 28 ? undefined : await recoverTypedDataAddress({
      domain: { name: options.domainName, version: "2", chainId: options.chainId, verifyingContract: options.usdc as Hex },
      types: AUTHORIZATION_TYPES,
      primaryType: "TransferWithAuthorization",
      message: { from, to, value, validAfter, validBefore, nonce },
      signature: serializeSignature({ r, s, v: BigInt(v) }),
    }).catch(() => undefined);
    const succeeded = signedBy?.toLowerCase() === from.toLowerCase() && validAfter < timestamp && timestamp < validBefore && !usedAuthorizations.has(authorizationKey);
    const receiptPatch = {
      from: signer,
      gasUsed: `0x${SYNTHETIC_GAS_USED.toString(16)}`,
      cumulativeGasUsed: `0x${SYNTHETIC_GAS_USED.toString(16)}`,
      effectiveGasPrice: `0x${SYNTHETIC_GAS_PRICE.toString(16)}`,
      l1Fee: `0x${SYNTHETIC_L1_FEE.toString(16)}`,
    };
    if (server.hideFromLogSearch) hiddenFromLogSearch.add(hash);
    const own: StubTx = succeeded
      ? Object.defineProperty({ ...authorizationTx({ label: `raw:${hash}`, from: from.toLowerCase(), to: to.toLowerCase(), value, nonce: nonce.toLowerCase(), token: usdc }), hash, receiptPatch }, "omitFromBlockLogs", {
          enumerable: true,
          get: () => server.hideFromLogSearch && hiddenFromLogSearch.has(hash),
        })
      : { hash, status: "0x0", logs: [], marksUsed: [], receiptPatch };
    if (succeeded) usedAuthorizations.add(authorizationKey);
    includeBlock([own], nonce, hash, timestamp, succeeded);
    balances.set(signer, (balances.get(signer) ?? 0n) - SYNTHETIC_TX_COST);
    nonces.set(signer, (nonces.get(signer) ?? 0n) + 1n);
    return hash;
  };

  const server: ShapeChainServer = {
    url: "",
    sendUrl: "",
    chain,
    oracle,
    included,
    includedByNonce,
    broadcasts: () => broadcasts,
    fund: (address, wei) => void balances.set(address.toLowerCase(), wei),
    balanceOf: (address) => balances.get(address.toLowerCase()) ?? 0n,
    sendMode: "mine",
    holdEvidenceReceipts: false,
    hideFromLogSearch: false,
    evidenceCalls: new Map(),
    close: async () => {},
  };

  const handlerOf = (side: "evidence" | "send") => (request: http.IncomingMessage, response: http.ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      void (async () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const reply = (text: string): void => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(text);
        };
        if (request.url === "/include") {
          // 偽物の facilitator（P-T11）が取引を載せる口。
          const a = JSON.parse(body) as { from: string; to: string; value: string; nonce: string };
          const tx = authorizationTx({ label: `pay:${a.nonce}`, from: a.from.toLowerCase(), to: a.to.toLowerCase(), value: BigInt(a.value), nonce: a.nonce.toLowerCase(), token: usdc });
          includeBlock([fillerTx(tx.hash), tx], a.nonce, tx.hash);
          return reply(JSON.stringify({ hash: tx.hash }));
        }
        const parsed = JSON.parse(body) as { id: unknown; method: string; params: unknown[] };
        if (side === "evidence") {
          server.evidenceCalls.set(parsed.method, (server.evidenceCalls.get(parsed.method) ?? 0) + 1);
          if (server.holdEvidenceReceipts && parsed.method === "eth_getTransactionReceipt") return; // 答えない
        }
        if (side === "send" && parsed.method === "eth_sendRawTransaction") {
          broadcasts += 1;
          const mode = server.sendMode;
          if (mode === "hang") return;
          let hash: string;
          try {
            hash = await mineRaw(parsed.params[0] as Hex);
          } catch (error) {
            if (!(error instanceof NodeRejection)) throw error;
            return reply(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, error: { code: -32000, message: error.message } }));
          }
          if (mode === "mine_then_hang") return;
          return reply(JSON.stringify({ jsonrpc: "2.0", id: parsed.id, result: hash }));
        }
        reply(await stub.transport().send(body, AbortSignal.timeout(5_000)));
      })().catch(() => {
        response.writeHead(500);
        response.end();
      });
    });
  };
  const listen = async (side: "evidence" | "send"): Promise<http.Server> => {
    const s = http.createServer(handlerOf(side));
    await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve));
    return s;
  };
  const evidence = await listen("evidence");
  const send = await listen("send");
  const urlOf = (s: http.Server): string => `http://127.0.0.1:${String((s.address() as { port: number }).port)}`;
  Object.assign(server, {
    url: urlOf(evidence),
    sendUrl: urlOf(send),
    close: async () => {
      clearInterval(ticker);
      for (const s of [evidence, send]) {
        s.closeAllConnections();
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
    },
  });
  return server;
}
