/**
 * 合成のチェーンを答える JSON-RPC の stub（**試験専用**。設計 `docs/mainnet-public-i1-design.md` §8 の「チェーンの fixture」、タスク P-T3）。
 * 本物の RPC にも、ネットワークにも触れない（同じプロセスの中で答える）。
 *
 * 仕込めるもの:
 * - block の列（番号・hash・親の hash・時刻）、receipt と log、`authorizationState`、実装の slot と `Upgraded` の log、`DOMAIN_SEPARATOR()`、
 *   EIP-2935 の履歴の contract（指定した block の祖先の hash を返す）。
 * - `safe`／`finalized` の tag の移動、載り直し（同じ高さの兄弟の block で置き換え、receipt は移る・消える）。
 * - 複数の node（それぞれが別の見え方を持つ。`route` で呼び出しごとに答える node を選ぶ）。
 * - 壊れた応答（`override` で、呼び出しごとに結果・error・生の文字列・止まる・遅れる・transport の失敗を返す）。receipt の欄の差し替え。
 * - `eth_getLogs` の範囲の拒否（`logRangeLimit`）、古い receipt・状態を持たない node（`receiptsFrom`・`stateFrom`）。
 * - 呼ばれた全てのメソッドと引数の記録（`calls`）。
 */
import { createHash } from "node:crypto";

import { domainSeparator, encodeAbiParameters, keccak256, toEventSelector, toFunctionSelector, toHex } from "viem";

import type { EvidenceRpcTransport } from "../../src/adapters/chain/evm-evidence-reader.js";

export const STUB_CHAIN_ID = 8453;
/** Base の USDC の proxy（小文字）。 */
export const STUB_PROXY = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
/** 承認した実装（小文字）。 */
export const STUB_IMPLEMENTATION = "0x2ce6311ddae708829bc0784c967b7d77d19fd779";
export const STUB_DOMAIN = { name: "USD Coin", version: "2" } as const;
export const STUB_HISTORY_CONTRACT = "0x0000f90827f1c53a10cb7a02335b175320002935";
export const STUB_IMPLEMENTATION_SLOT = keccak256(toHex("org.zeppelinos.proxy.implementation"));
/** 合成の chain の proxy と実装の bytecode（架空の短い値）と、その keccak256（試験の束の `codeHashes`。本番の値ではない）。 */
export const STUB_PROXY_CODE = "0x60806040523d3dfeab";
export const STUB_IMPLEMENTATION_CODE = "0x60806040526004361061";
export const STUB_CODE_HASHES = Object.freeze({ proxy: keccak256(STUB_PROXY_CODE), implementation: keccak256(STUB_IMPLEMENTATION_CODE) });

export const TOPIC_AUTHORIZATION_USED = toEventSelector("AuthorizationUsed(address,bytes32)");
export const TOPIC_AUTHORIZATION_CANCELED = toEventSelector("AuthorizationCanceled(address,bytes32)");
export const TOPIC_TRANSFER = toEventSelector("Transfer(address,address,uint256)");
export const TOPIC_UPGRADED = toEventSelector("Upgraded(address)");
const SELECTOR_AUTHORIZATION_STATE = toFunctionSelector("authorizationState(address,bytes32)");
const SELECTOR_DOMAIN_SEPARATOR = toFunctionSelector("DOMAIN_SEPARATOR()");

const ZERO_WORD = `0x${"0".repeat(64)}`;
const ONE_WORD = `0x${"0".repeat(63)}1`;

export function hashOf(label: string): string {
  return `0x${createHash("sha256").update(label).digest("hex")}`;
}

export function addressOf(label: string): string {
  return `0x${createHash("sha256").update(`address:${label}`).digest("hex").slice(0, 40)}`;
}

export function topicOfAddress(address: string): string {
  return `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;
}

export function wordOfAddress(address: string): string {
  return topicOfAddress(address);
}

export function wordOfUint(value: bigint): string {
  return `0x${value.toString(16).padStart(64, "0")}`;
}

const hex = (value: bigint | number): string => `0x${BigInt(value).toString(16)}`;

export const STUB_DOMAIN_SEPARATOR = domainSeparator({
  domain: { name: STUB_DOMAIN.name, version: STUB_DOMAIN.version, chainId: STUB_CHAIN_ID, verifyingContract: STUB_PROXY as `0x${string}` },
}).toLowerCase();

// ───────────────────────── 取引と log の組み立て

/** receipt の 1 つの log。`extra` は log の JSON に足す・上書きする欄（壊れた形を作る用。`undefined` の値はその欄を消す）。 */
export interface StubLog {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
  readonly extra?: Readonly<Record<string, unknown>>;
  /** receipt の答えにだけ掛ける差し替え。 */
  readonly receiptExtra?: Readonly<Record<string, unknown>>;
  /** block の log の答え（`eth_getLogs`）にだけ掛ける差し替え。 */
  readonly blockExtra?: Readonly<Record<string, unknown>>;
}

export interface StubTx {
  readonly hash: string;
  readonly status: "0x1" | "0x0";
  readonly logs: readonly StubLog[];
  /** 成功した時に使用済みにする `(from, nonce)`。 */
  readonly marksUsed?: readonly (readonly [string, string])[];
  /** receipt の JSON に足す・上書きする欄（`undefined` は消す）。 */
  readonly receiptPatch?: Readonly<Record<string, unknown>>;
  /** block の log の答え（`eth_getLogs`）からこの取引の log を落とす。 */
  readonly omitFromBlockLogs?: boolean;
}

/** 取り込みの block に先に入る、無関係の取引（ほかの発行元の log と proxy の Transfer。位置を 0 でなくする）。 */
export function fillerTx(label: string): StubTx {
  return {
    hash: hashOf(`tx:filler:${label}`),
    status: "0x1",
    logs: [
      { address: addressOf("dex"), topics: [hashOf("Swap")], data: "0x" },
      transferLog(addressOf("alice"), addressOf("bob"), 7n),
    ],
  };
}

export function usedLog(from: string, nonce: string, address = STUB_PROXY): StubLog {
  return { address, topics: [TOPIC_AUTHORIZATION_USED, topicOfAddress(from), nonce], data: "0x" };
}

export function canceledLog(from: string, nonce: string, address = STUB_PROXY): StubLog {
  return { address, topics: [TOPIC_AUTHORIZATION_CANCELED, topicOfAddress(from), nonce], data: "0x" };
}

export function transferLog(from: string, to: string, value: bigint, address = STUB_PROXY): StubLog {
  return { address, topics: [TOPIC_TRANSFER, topicOfAddress(from), topicOfAddress(to)], data: wordOfUint(value) };
}

export function upgradedLog(implementation: string, address = STUB_PROXY): StubLog {
  return { address, topics: [TOPIC_UPGRADED], data: wordOfAddress(implementation) };
}

/** `transferWithAuthorization` の成功した取引（`AuthorizationUsed` → `Transfer`）。 */
export function authorizationTx(input: { readonly label: string; readonly from: string; readonly to: string; readonly value: bigint; readonly nonce: string; readonly status?: "0x1" | "0x0"; readonly token?: string }): StubTx {
  const status = input.status ?? "0x1";
  const token = input.token ?? STUB_PROXY;
  return {
    hash: hashOf(`tx:${input.label}`),
    status,
    logs: [usedLog(input.from, input.nonce, token), transferLog(input.from, input.to, input.value, token)],
    marksUsed: status === "0x1" ? [[input.from, input.nonce]] : [],
  };
}

// ───────────────────────── 1 つの node の見え方

interface BlockState {
  /** 実装の slot の生の値（32 バイトの word。壊れた値も入れられる）。 */
  readonly implementationWord: string;
  readonly used: ReadonlySet<string>;
  readonly domainSeparator: string;
}

export interface StubBlock {
  readonly number: bigint;
  readonly hash: string;
  readonly parentHash: string;
  readonly timestamp: bigint;
  readonly txs: readonly StubTx[];
  readonly state: BlockState;
}

export interface MineSpec {
  readonly txs?: readonly StubTx[];
  /** この block の後の実装の slot の値（アドレスか、生の word）。 */
  readonly implementation?: string;
  readonly implementationWord?: string;
  readonly domainSeparator?: string;
  readonly salt?: string;
  readonly timestamp?: bigint;
}

const usedKey = (from: string, nonce: string): string => `${from.toLowerCase()}|${nonce.toLowerCase()}`;

/** 1 つの node の見え方。block は一度作ったら変えない（`clone` は block を共有し、正規の列と tag だけを写す）。 */
export class StubChain {
  readonly blocks: Map<string, StubBlock>;
  canonical: string[];
  tags: { safe: bigint | undefined; finalized: bigint | undefined };
  /** これより古い block の receipt は `null`（古い履歴を持たない node）。 */
  receiptsFrom: bigint | undefined;
  /** これより古い block の状態の読み取りは error（状態を持たない node）。 */
  stateFrom: bigint | undefined;
  /** `requireCanonical` を無視する node（正規でない block の状態も答える）。 */
  ignoresRequireCanonical = false;
  readonly label: string;
  readonly firstNumber: bigint;

  /**
   * `implementation`・`domainSeparator` は最初の block の状態（既定は Base mainnet の USDC の値。84532 の試験の束の chain だけが替える。タスク P-T11）。
   */
  constructor(options: { readonly label?: string; readonly firstNumber?: bigint; readonly firstTimestamp?: bigint; readonly implementation?: string; readonly domainSeparator?: string } = {}) {
    this.label = options.label ?? "main";
    this.firstNumber = options.firstNumber ?? 1_000_000n;
    this.blocks = new Map();
    this.canonical = [];
    this.tags = { safe: undefined, finalized: undefined };
    this.receiptsFrom = undefined;
    this.stateFrom = undefined;
    const genesis: StubBlock = Object.freeze({
      number: this.firstNumber,
      hash: hashOf(`block:${this.label}:${this.firstNumber}:genesis`),
      parentHash: hashOf(`block:${this.label}:${this.firstNumber - 1n}:before`),
      timestamp: options.firstTimestamp ?? 1_800_000_000n,
      txs: [],
      state: Object.freeze({ implementationWord: wordOfAddress(options.implementation ?? STUB_IMPLEMENTATION), used: new Set<string>(), domainSeparator: options.domainSeparator ?? STUB_DOMAIN_SEPARATOR }),
    });
    this.blocks.set(genesis.hash, genesis);
    this.canonical.push(genesis.hash);
  }

  clone(label?: string): StubChain {
    const copy = new StubChain({ label: label ?? this.label, firstNumber: this.firstNumber });
    Object.assign(copy, {
      blocks: new Map(this.blocks),
      canonical: [...this.canonical],
      tags: { ...this.tags },
      receiptsFrom: this.receiptsFrom,
      stateFrom: this.stateFrom,
      ignoresRequireCanonical: this.ignoresRequireCanonical,
      label: label ?? this.label,
      firstNumber: this.firstNumber,
    });
    return copy;
  }

  head(): StubBlock {
    return this.blocks.get(this.canonical[this.canonical.length - 1]!)!;
  }

  at(number: bigint): StubBlock | undefined {
    const index = Number(number - this.firstNumber);
    if (index < 0 || index >= this.canonical.length) return undefined;
    return this.blocks.get(this.canonical[index]!);
  }

  isCanonical(hash: string): boolean {
    const block = this.blocks.get(hash);
    return block !== undefined && this.at(block.number)?.hash === hash;
  }

  /** 親の block の上に 1 つ作る（正規の列の先頭に足す）。 */
  mine(spec: MineSpec = {}): StubBlock {
    const parent = this.head();
    const block = this.#build(parent, spec);
    this.blocks.set(block.hash, block);
    this.canonical.push(block.hash);
    return block;
  }

  mineMany(count: number, spec: (index: number) => MineSpec = () => ({})): StubBlock {
    let last = this.head();
    for (let i = 0; i < count; i += 1) last = this.mine(spec(i));
    return last;
  }

  #build(parent: StubBlock, spec: MineSpec): StubBlock {
    const number = parent.number + 1n;
    const used = new Set(parent.state.used);
    for (const tx of spec.txs ?? []) {
      if (tx.status === "0x1") for (const [from, nonce] of tx.marksUsed ?? []) used.add(usedKey(from, nonce));
    }
    const implementationWord = spec.implementationWord ?? (spec.implementation !== undefined ? wordOfAddress(spec.implementation) : parent.state.implementationWord);
    const timestamp = spec.timestamp ?? parent.timestamp + 1n;
    return Object.freeze({
      number,
      // hash は中身（親・時刻・取引の hash と状態・receipt の log の中身・実装の値）に依る: 中身の違う兄弟は違う hash を持つ。
      hash: hashOf(
        `block:${this.label}:${number}:${spec.salt ?? ""}:${parent.hash}:${timestamp}:${JSON.stringify((spec.txs ?? []).map((tx) => [tx.hash, tx.status, tx.logs.map((log) => [log.address, log.topics, log.data])]))}:${implementationWord}`,
      ),
      parentHash: parent.hash,
      timestamp,
      txs: Object.freeze([...(spec.txs ?? [])]),
      state: Object.freeze({ implementationWord, used, domainSeparator: spec.domainSeparator ?? parent.state.domainSeparator }),
    });
  }

  /**
   * 載り直し: `fromNumber` 以降の正規の block を、同じ高さの兄弟で置き換える。`rebuild` は置き換える高さごとの中身（既定は空の block）。
   * 置き換えた後の高さは `length`（既定は元と同じ数）。元の block の取引は、`rebuild` が入れない限り消える。
   */
  reorg(fromNumber: bigint, rebuild: (number: bigint, old: StubBlock | undefined) => MineSpec = () => ({}), length?: number): void {
    const keep = Number(fromNumber - this.firstNumber);
    const old = this.canonical.slice(keep).map((hash) => this.blocks.get(hash)!);
    this.canonical = this.canonical.slice(0, keep);
    const count = length ?? old.length;
    for (let i = 0; i < count; i += 1) {
      const number = fromNumber + BigInt(i);
      const spec = rebuild(number, old[i]);
      this.mine({ ...spec, salt: `${spec.salt ?? ""}reorg` });
    }
  }

  /** `tx` の入った正規の block と、その中の位置。 */
  findTx(hash: string): { readonly block: StubBlock; readonly index: number } | undefined {
    for (let i = this.canonical.length - 1; i >= 0; i -= 1) {
      const block = this.blocks.get(this.canonical[i]!)!;
      const index = block.txs.findIndex((tx) => tx.hash === hash);
      if (index >= 0) return { block, index };
    }
    return undefined;
  }

  /**
   * block の log の JSON（`logIndex` は block の中の通し番号）。`view` で receipt の答えと、block の log の答え（`eth_getLogs`）を別々に作る
   * （`StubLog.receiptExtra`・`blockExtra`・`StubTx.omitFromBlockLogs` で、2 つの答えを任意の欄で食い違わせられる）。
   */
  logsOf(block: StubBlock, txIndex?: number, view: "receipt" | "block" = "block"): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    let logIndex = 0;
    block.txs.forEach((tx, index) => {
      for (const log of tx.logs) {
        if ((txIndex === undefined || txIndex === index) && !(view === "block" && tx.omitFromBlockLogs === true)) {
          const json: Record<string, unknown> = {
            address: log.address,
            topics: [...log.topics],
            data: log.data,
            blockNumber: hex(block.number),
            blockHash: block.hash,
            transactionHash: tx.hash,
            transactionIndex: hex(index),
            logIndex: hex(logIndex),
            removed: false,
          };
          for (const [key, value] of Object.entries({ ...(log.extra ?? {}), ...((view === "receipt" ? log.receiptExtra : log.blockExtra) ?? {}) })) {
            if (value === undefined) delete json[key];
            else json[key] = value;
          }
          out.push(json);
        }
        logIndex += 1;
      }
    });
    return out;
  }

  blockJson(block: StubBlock): Record<string, unknown> {
    return {
      number: hex(block.number),
      hash: block.hash,
      parentHash: block.parentHash,
      timestamp: hex(block.timestamp),
      transactions: block.txs.map((tx) => tx.hash),
      gasLimit: "0x1c9c380",
      miner: "0x4200000000000000000000000000000000000011",
    };
  }
}

// ───────────────────────── 複数の node と JSON-RPC

export interface RecordedCall {
  readonly index: number;
  readonly node: string;
  readonly method: string;
  readonly params: unknown;
}

export type StubAnswer =
  | { readonly result: unknown }
  | { readonly error: { readonly code: number; readonly message: string } }
  /** 応答の本文をそのまま返す（壊れた JSON、別の id、余計な欄など）。 */
  | { readonly raw: string }
  /** 答えない（`signal` も無視する）。 */
  | { readonly hang: true }
  /** transport が失敗する。 */
  | { readonly fail: true }
  /** 遅れて、node の答え（または `then`）を返す。 */
  | { readonly delayMs: number; readonly then?: StubAnswer };

export type StubOverride = (call: RecordedCall) => StubAnswer | undefined;

class RpcFailure extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

export class ChainRpcStub {
  readonly nodes: Map<string, StubChain> = new Map();
  readonly calls: RecordedCall[] = [];
  /** 送られた要求の本文（batch でないことを試験が確かめる）。 */
  readonly bodies: string[] = [];
  /** 呼び出しごとに答える node を選ぶ。既定は最初の node。 */
  route: (call: { readonly index: number; readonly method: string; readonly params: unknown }) => string;
  readonly overrides: StubOverride[] = [];
  /** 答えの `result` を返す前に書き換える（override の答えにも掛かる。既定は無し）。 */
  decorate: ((call: RecordedCall, result: unknown) => unknown) | undefined;
  /** `eth_getLogs` の番号の範囲（両端を含む block の数）の上限。越えたら error。 */
  logRangeLimit: number | undefined;
  /** `eth_getCode` の答え（小文字のアドレス → bytecode）。既定は proxy と承認した実装。無いアドレスは `0x`。 */
  readonly codes = new Map<string, string>();

  /** 答える chain id と token の proxy（既定は Base mainnet の値。84532 の試験の束の chain だけが替える。タスク P-T11）。 */
  readonly #chainId: number;
  readonly #proxy: string;

  constructor(nodes: Record<string, StubChain> | StubChain, identity: { readonly chainId: number; readonly proxy: string } = { chainId: STUB_CHAIN_ID, proxy: STUB_PROXY }) {
    this.#chainId = identity.chainId;
    this.#proxy = identity.proxy.toLowerCase();
    const entries = nodes instanceof StubChain ? [["a", nodes] as const] : Object.entries(nodes);
    for (const [name, chain] of entries) this.nodes.set(name, chain);
    const first = entries[0]![0];
    this.route = () => first;
    this.logRangeLimit = undefined;
    this.decorate = undefined;
    this.codes.set(this.#proxy, STUB_PROXY_CODE);
    this.codes.set(STUB_IMPLEMENTATION, STUB_IMPLEMENTATION_CODE);
  }

  node(name = "a"): StubChain {
    const chain = this.nodes.get(name);
    if (chain === undefined) throw new Error(`no stub node ${name}`);
    return chain;
  }

  override(fn: StubOverride): void {
    this.overrides.push(fn);
  }

  methods(): string[] {
    return this.calls.map((call) => call.method);
  }

  transport(): EvidenceRpcTransport {
    return { send: (body) => this.#handle(body) };
  }

  async #handle(body: string): Promise<string> {
    this.bodies.push(body);
    const request = JSON.parse(body) as { id: unknown; method: string; params: unknown[] };
    const index = this.calls.length;
    const node = this.route({ index, method: request.method, params: request.params });
    const call: RecordedCall = Object.freeze({ index, node, method: request.method, params: JSON.parse(JSON.stringify(request.params)) });
    this.calls.push(call);
    let answer: StubAnswer | undefined;
    for (const fn of this.overrides) {
      answer = fn(call);
      if (answer !== undefined) break;
    }
    return this.#answer(request, call, answer);
  }

  async #answer(request: { id: unknown; method: string; params: unknown[] }, call: RecordedCall, answer: StubAnswer | undefined): Promise<string> {
    if (answer !== undefined) {
      if ("hang" in answer) return new Promise<string>(() => {});
      if ("fail" in answer) throw new Error("stub transport failure http://stub-secret.invalid/rpc-key");
      if ("raw" in answer) return answer.raw;
      if ("delayMs" in answer) {
        await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
        return this.#answer(request, call, answer.then);
      }
      if ("error" in answer) return JSON.stringify({ jsonrpc: "2.0", id: request.id, error: answer.error });
      return JSON.stringify({ jsonrpc: "2.0", id: request.id, result: this.decorate === undefined ? answer.result : this.decorate(call, answer.result) });
    }
    try {
      const dispatched = this.#dispatch(this.node(call.node), request.method, request.params);
      const result = this.decorate === undefined ? dispatched : this.decorate(call, dispatched);
      return JSON.stringify({ jsonrpc: "2.0", id: request.id, result });
    } catch (error) {
      const failure = error instanceof RpcFailure ? error : new RpcFailure(-32603, "internal error");
      return JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: failure.code, message: failure.message } });
    }
  }

  #blockOf(chain: StubChain, param: unknown): StubBlock {
    if (typeof param === "string") {
      if (param === "latest") return chain.head();
      if (param === "safe" || param === "finalized") {
        const number = chain.tags[param];
        const block = number === undefined ? undefined : chain.at(number);
        if (block === undefined) throw new RpcFailure(-32000, `${param} block not found`);
        return block;
      }
      const block = chain.at(BigInt(param));
      if (block === undefined) throw new RpcFailure(-32000, "header not found");
      return block;
    }
    const pinned = param as { blockHash?: string; requireCanonical?: boolean };
    const block = pinned.blockHash === undefined ? undefined : chain.blocks.get(pinned.blockHash.toLowerCase());
    if (block === undefined) throw new RpcFailure(-32000, "header not found");
    if (pinned.requireCanonical === true && !chain.ignoresRequireCanonical && !chain.isCanonical(block.hash)) throw new RpcFailure(-32000, "block not canonical");
    return block;
  }

  #stateOf(chain: StubChain, param: unknown): StubBlock {
    const block = this.#blockOf(chain, param);
    if (chain.stateFrom !== undefined && block.number < chain.stateFrom) throw new RpcFailure(-32000, "missing trie node");
    return block;
  }

  #dispatch(chain: StubChain, method: string, params: unknown[]): unknown {
    switch (method) {
      case "eth_chainId":
        return hex(this.#chainId);
      case "eth_getBlockByNumber": {
        try {
          return chain.blockJson(this.#blockOf(chain, params[0]));
        } catch {
          return null;
        }
      }
      case "eth_getBlockByHash": {
        const block = chain.blocks.get(String(params[0]).toLowerCase());
        return block === undefined ? null : chain.blockJson(block);
      }
      case "eth_getTransactionReceipt": {
        const found = chain.findTx(String(params[0]).toLowerCase());
        if (found === undefined) return null;
        if (chain.receiptsFrom !== undefined && found.block.number < chain.receiptsFrom) return null;
        const tx = found.block.txs[found.index]!;
        const receipt: Record<string, unknown> = {
          transactionHash: tx.hash,
          transactionIndex: hex(found.index),
          blockHash: found.block.hash,
          blockNumber: hex(found.block.number),
          from: addressOf("sender"),
          to: this.#proxy,
          status: tx.status,
          gasUsed: "0x151e4",
          cumulativeGasUsed: "0x151e4",
          effectiveGasPrice: "0x989680",
          contractAddress: null,
          type: "0x2",
          logs: chain.logsOf(found.block, found.index, "receipt"),
        };
        for (const [key, value] of Object.entries(tx.receiptPatch ?? {})) {
          if (value === undefined) delete receipt[key];
          else receipt[key] = value;
        }
        return receipt;
      }
      case "eth_getCode": {
        // 状態の読み取りと同じく、その block の状態が無ければ error。
        this.#stateOf(chain, params[1]);
        return this.codes.get(String(params[0]).toLowerCase()) ?? "0x";
      }
      case "eth_getStorageAt": {
        const block = this.#stateOf(chain, params[2]);
        const address = String(params[0]).toLowerCase();
        const slot = String(params[1]).toLowerCase();
        if (address === this.#proxy && slot === STUB_IMPLEMENTATION_SLOT) return block.state.implementationWord;
        return ZERO_WORD;
      }
      case "eth_call": {
        const call = params[0] as { to: string; data: string };
        const block = this.#stateOf(chain, params[1]);
        const to = call.to.toLowerCase();
        const data = call.data.toLowerCase();
        // calldata の長さは厳密に（実際の contract と同じく、長さの違う calldata は受けない）。
        if (to === this.#proxy && data.startsWith(SELECTOR_AUTHORIZATION_STATE)) {
          if (data.length !== 10 + 128) throw new RpcFailure(3, "execution reverted");
          const from = `0x${data.slice(10 + 24, 10 + 64)}`;
          const nonce = `0x${data.slice(10 + 64, 10 + 128)}`;
          return block.state.used.has(usedKey(from, nonce)) ? ONE_WORD : ZERO_WORD;
        }
        if (to === this.#proxy && data === SELECTOR_DOMAIN_SEPARATOR) return block.state.domainSeparator;
        if (to === STUB_HISTORY_CONTRACT) {
          if (data.length !== 66) throw new RpcFailure(3, "execution reverted");
          const wanted = BigInt(data);
          // EIP-2935: 指定した block の状態から、手前の 8,191 block の hash（その block 自身は含まない）。範囲の外は revert。
          if (wanted >= block.number || wanted < block.number - 8191n) throw new RpcFailure(3, "execution reverted");
          let cursor: StubBlock | undefined = block;
          while (cursor !== undefined && cursor.number > wanted) cursor = chain.blocks.get(cursor.parentHash);
          if (cursor === undefined) throw new RpcFailure(-32000, "missing trie node");
          return cursor.hash;
        }
        return "0x";
      }
      case "eth_getLogs": {
        const filter = params[0] as { address?: string; blockHash?: string; fromBlock?: string; toBlock?: string; topics?: (string | string[] | null)[] };
        let blocks: StubBlock[];
        if (filter.blockHash !== undefined) {
          const block = chain.blocks.get(filter.blockHash.toLowerCase());
          if (block === undefined) throw new RpcFailure(-32000, "unknown block");
          blocks = [block];
        } else {
          const from = BigInt(filter.fromBlock ?? "0x0");
          const to = filter.toBlock === undefined || filter.toBlock === "latest" ? chain.head().number : BigInt(filter.toBlock);
          if (this.logRangeLimit !== undefined && to - from + 1n > BigInt(this.logRangeLimit)) throw new RpcFailure(-32005, "query exceeds max block range");
          blocks = [];
          for (let n = from; n <= to; n += 1n) {
            const block = chain.at(n);
            if (block !== undefined) blocks.push(block);
          }
        }
        const topics = filter.topics ?? [];
        return blocks
          .flatMap((block) => chain.logsOf(block, undefined, "block"))
          .filter((log) => filter.address === undefined || String(log["address"]).toLowerCase() === filter.address.toLowerCase())
          .filter((log) =>
            topics.every((wanted, i) => {
              if (wanted === null) return true;
              const actual = (log["topics"] as string[])[i]?.toLowerCase();
              return Array.isArray(wanted) ? wanted.map((w) => w.toLowerCase()).includes(actual ?? "") : actual === wanted.toLowerCase();
            }),
          );
      }
      default:
        throw new RpcFailure(-32601, `method ${method} not found`);
    }
  }
}

/** 試験で使う架空の当事者（鍵は持たない）。 */
export const PAYER = addressOf("payer");
export const PAY_TO = addressOf("pay-to");
export const OTHER = addressOf("other");
export const NONCE = hashOf("nonce:1");
export const OTHER_NONCE = hashOf("nonce:2");

/** `eth_call` の引数の abi（試験で読む用）。 */
export function encodeHistoryCall(number: bigint): string {
  return encodeAbiParameters([{ type: "uint256" }], [number]);
}
