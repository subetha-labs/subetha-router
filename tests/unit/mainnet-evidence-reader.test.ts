/**
 * 受信の証拠の読み取り（`EvmEvidenceReader`。設計 `docs/mainnet-public-i1-design.md` §2.2・§2.3・§8 の「証拠」、タスク P-T3）。
 * chain は全て合成の JSON-RPC の stub（`tests/fixtures/chain-rpc.ts`）。本物の RPC にもネットワークにも触れない。
 * 分類（X・a〜d）は P-T5a。ここでは、分類に要る事実を読み手が正しく返すこと（X と「まだ」を分けること、確かめる読み取りだけで観測を作ること）を示す。
 * 独立レビュー R-c 1 回目の probe の再現は、名前が「R-c」で始まる試験。
 */
import { domainSeparator as viemDomainSeparator } from "viem";
import { describe, expect, it } from "vitest";

import {
  AUTHORIZATION_CANCELED_TOPIC,
  AUTHORIZATION_STATE_SELECTOR,
  AUTHORIZATION_USED_TOPIC,
  DEFAULT_MAX_RESPONSE_BYTES,
  DOMAIN_SEPARATOR_SELECTOR,
  EVIDENCE_RPC_METHODS,
  EvidenceRpcRefusedError,
  EvmEvidenceReader,
  HISTORY_CONTRACT,
  LEGACY_IMPLEMENTATION_SLOT,
  TRANSFER_TOPIC,
  UPGRADED_TOPIC,
  checkEvidenceRpcRequest,
  createEvidenceRpc,
  guardedEvidenceRpcTransport,
  type EvidenceRpcTransport,
} from "../../src/adapters/chain/evm-evidence-reader.js";
import { EVIDENCE_HTTPS_LIMITS } from "../../src/adapters/chain/evm-evidence-https.js";
import type { InboundEvidenceConfig } from "../../src/config-mainnet.js";
import type { TransactionObservation, TransactionObservationResult, VerifiedAncestor } from "../../src/ports/evidence.js";
import { AUTHORIZATION_USED_TOPIC as FACILITATOR_USED_TOPIC, TRANSFER_TOPIC as FACILITATOR_TRANSFER_TOPIC } from "../../tools/evm-facilitator.js";
import {
  ChainRpcStub,
  NONCE,
  OTHER,
  OTHER_NONCE,
  PAYER,
  PAY_TO,
  STUB_HISTORY_CONTRACT,
  STUB_IMPLEMENTATION,
  STUB_IMPLEMENTATION_CODE,
  STUB_IMPLEMENTATION_SLOT,
  STUB_PROXY_CODE,
  STUB_PROXY,
  StubChain,
  addressOf,
  authorizationTx,
  canceledLog,
  encodeHistoryCall,
  fillerTx,
  hashOf,
  transferLog,
  upgradedLog,
  usedLog,
  wordOfAddress,
  type StubLog,
  type StubTx,
} from "../fixtures/chain-rpc.js";
import { TEST_MAINNET_SHAPE_CONSTANTS, syntheticMainnetRuntimeConfig } from "../fixtures/mainnet-shape-config.js";

const SHAPE = TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!;
const BASE_CONFIG: InboundEvidenceConfig = (() => {
  const { rpcUrlEnv: _unused, ...rest } = syntheticMainnetRuntimeConfig().inboundEvidence;
  // この file の既定は、親を辿る道（深さ 64 まで）。本番の値（4。P-T13b の 3b）の境は、下の「辿る深さの上限が確認の深さより小さい時」で確かめる。
  return { ...rest, maxAncestryBlocks: 64 };
})();
/** 本番の値のままの設定（辿る深さの上限 4、見届けの探索の幅 12,000）。 */
const PRODUCTION_CONFIG: InboundEvidenceConfig = (() => {
  const { rpcUrlEnv: _unused, ...rest } = syntheticMainnetRuntimeConfig().inboundEvidence;
  return rest;
})();
const VALUE = 103_000n;
const BINDING = { from: PAYER, nonce: NONCE } as const;
const far = (): number => performance.now() + 60_000;
const POLICY = { proxy: STUB_PROXY, maxLogRange: 500 };
const PINNED = { blockHash: hashOf("x"), requireCanonical: true };
const hexOf = (n: bigint): string => `0x${n.toString(16)}`;

interface Setup {
  readonly stub: ChainRpcStub;
  readonly chain: StubChain;
  readonly reader: EvmEvidenceReader;
  readonly tx: StubTx;
}

interface ReaderOptions {
  readonly wallNode?: string;
  readonly wallOffsetSeconds?: number;
  readonly maxHistoryHops?: number;
  readonly maxSearchHints?: number;
  readonly maxResponseBytes?: number;
  readonly now?: () => number;
}

function readerFor(stub: ChainRpcStub, config: Partial<InboundEvidenceConfig> = {}, options: ReaderOptions = {}): EvmEvidenceReader {
  return new EvmEvidenceReader({
    config: { ...BASE_CONFIG, ...config },
    shape: SHAPE,
    transport: stub.transport(),
    wallClockMs: () => (Number(stub.node(options.wallNode ?? "a").head().timestamp) + (options.wallOffsetSeconds ?? 0)) * 1000,
    ...(options.maxHistoryHops === undefined ? {} : { maxHistoryHops: options.maxHistoryHops }),
    ...(options.maxSearchHints === undefined ? {} : { maxSearchHints: options.maxSearchHints }),
    ...(options.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.maxResponseBytes }),
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

/**
 * 正直な chain: 5 block → 取り込みの block（無関係の取引の後の 2 番目、`tx`）→ `after` block。既定で深さ 26（確認 20 を越える）。
 * 取り込みの block の log: 0 = ほかの発行元、1 = 無関係の proxy の Transfer、2 = AuthorizationUsed、3 = Transfer。
 */
function honest(input: { readonly tx?: StubTx; readonly after?: number; readonly before?: number; readonly config?: Partial<InboundEvidenceConfig>; readonly reader?: ReaderOptions } = {}): Setup {
  const chain = new StubChain();
  chain.mineMany(input.before ?? 5);
  const tx = input.tx ?? authorizationTx({ label: "pay", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE });
  chain.mine({ txs: [fillerTx("pay"), tx] });
  chain.mineMany(input.after ?? 25);
  chain.tags.safe = chain.head().number - 5n;
  chain.tags.finalized = chain.head().number - 10n;
  const stub = new ChainRpcStub(chain);
  return { stub, chain, tx, reader: readerFor(stub, input.config, input.reader) };
}

function inclusionOf(setup: Setup): { readonly block: ReturnType<StubChain["head"]>; readonly index: number } {
  return setup.chain.findTx(setup.tx.hash)!;
}

/** この取引の log（block の答え）。 */
function ownLogs(setup: Setup): Record<string, unknown>[] {
  const { block } = inclusionOf(setup);
  return setup.chain.logsOf(block).filter((log) => log["transactionHash"] === setup.tx.hash);
}

function txWith(label: string, logs: readonly StubLog[], extra: Partial<StubTx> = {}): StubTx {
  return { hash: hashOf(`tx:${label}`), status: "0x1", logs, marksUsed: [[PAYER, NONCE]], ...extra };
}

function observed(result: TransactionObservationResult): TransactionObservation {
  if (result.kind !== "observed") throw new Error(`expected an observation, got ${JSON.stringify(result, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  return result;
}

/** `binding` に "none" を渡すと束縛なし（返金の道の読み取り）。 */
async function observe(setup: Setup, anchor: "latest" | "finalized" = "latest", binding: { from: string; nonce: string } | "none" = BINDING): Promise<TransactionObservationResult> {
  return setup.reader.observeTransaction({ transaction: setup.tx.hash, ...(binding === "none" ? {} : { binding }), anchor, deadlineAt: far() });
}

const isHistoryCall = (call: { method: string; params: unknown }): boolean => call.method === "eth_call" && (call.params as { to: string }[])[0]!.to === STUB_HISTORY_CONTRACT;

/** 確かめる読み取りが全て hash に固定されていること（状態・storage）。 */
function expectHashPinned(stub: ChainRpcStub): void {
  for (const call of stub.calls) {
    const params = call.params as unknown[];
    if (call.method === "eth_call") expect(params[1]).toEqual({ blockHash: expect.stringMatching(/^0x[0-9a-f]{64}$/), requireCanonical: true });
    if (call.method === "eth_getStorageAt") expect(params[2]).toEqual({ blockHash: expect.stringMatching(/^0x[0-9a-f]{64}$/), requireCanonical: true });
  }
}

function expectOnlyAllowedMethods(stub: ChainRpcStub): void {
  for (const method of stub.methods()) expect(EVIDENCE_RPC_METHODS).toContain(method);
  for (const body of stub.bodies) expect(Array.isArray(JSON.parse(body))).toBe(false);
}

describe("定数", () => {
  it("topic と slot は既存の facilitator・P-T0 の値と同じ", () => {
    expect(AUTHORIZATION_USED_TOPIC).toBe(FACILITATOR_USED_TOPIC);
    expect(TRANSFER_TOPIC).toBe(FACILITATOR_TRANSFER_TOPIC);
    expect(UPGRADED_TOPIC).toBe("0xbc7cd75a20ee27fd9adebab32041f755214dbc6bffa90cc0225b39da2e5c2d3b");
    expect(AUTHORIZATION_CANCELED_TOPIC).toBe("0x1cdd46ff242716cdaa72d159d339a485b3438398348d68f09d7c8c0a59353d81");
    expect(LEGACY_IMPLEMENTATION_SLOT).toBe("0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3");
    expect(LEGACY_IMPLEMENTATION_SLOT).toBe(STUB_IMPLEMENTATION_SLOT);
    expect(HISTORY_CONTRACT).toBe(STUB_HISTORY_CONTRACT);
    expect(STUB_IMPLEMENTATION).toBe(SHAPE.usdc.expectedImplementation.toLowerCase());
    expect(STUB_PROXY).toBe(SHAPE.usdc.asset.toLowerCase());
  });

  it("許可のメソッドは設計 §2.2 の 7 つと、起動の確かめの `eth_getCode`（P-T13b の 12）ちょうど", () => {
    expect([...EVIDENCE_RPC_METHODS].sort()).toEqual(["eth_call", "eth_chainId", "eth_getBlockByHash", "eth_getBlockByNumber", "eth_getCode", "eth_getLogs", "eth_getStorageAt", "eth_getTransactionReceipt"]);
  });

  it("`eth_getCode` は、proxy と承認した実装だけ・block の hash に固定した時だけ。hash を持たない束では全て断る", () => {
    const pinned = { blockHash: hashOf("some block"), requireCanonical: true };
    const policy = { proxy: STUB_PROXY, maxLogRange: 500, codeAddresses: [STUB_PROXY, STUB_IMPLEMENTATION] };
    expect(() => checkEvidenceRpcRequest("eth_getCode", [STUB_PROXY, pinned], policy)).not.toThrow();
    expect(() => checkEvidenceRpcRequest("eth_getCode", [STUB_IMPLEMENTATION, pinned], policy)).not.toThrow();
    for (const params of [[`0x${"12".repeat(20)}`, pinned], [STUB_PROXY, "latest"], [STUB_PROXY, "0x10"], [STUB_PROXY, { blockHash: pinned.blockHash }], [STUB_PROXY], [STUB_PROXY, pinned, pinned], [7, pinned]]) {
      expect(() => checkEvidenceRpcRequest("eth_getCode", params, policy)).toThrow(EvidenceRpcRefusedError);
    }
    expect(() => checkEvidenceRpcRequest("eth_getCode", [STUB_PROXY, pinned], { proxy: STUB_PROXY, maxLogRange: 500 })).toThrow(EvidenceRpcRefusedError);
  });

  it("設定と束の network・実装が違えば作れない", () => {
    const stub = new ChainRpcStub(new StubChain());
    expect(() => new EvmEvidenceReader({ config: { ...BASE_CONFIG, network: "eip155:84532" }, shape: SHAPE, transport: stub.transport() })).toThrow(RangeError);
    expect(() => new EvmEvidenceReader({ config: { ...BASE_CONFIG, expectedImplementation: OTHER }, shape: SHAPE, transport: stub.transport() })).toThrow(RangeError);
  });
});

describe("許可の一覧（接続の前に、送る本文で断る）", () => {
  function spyTransport(): { transport: EvidenceRpcTransport; sends: string[] } {
    const sends: string[] = [];
    return { sends, transport: { send: async (body) => (sends.push(body), JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(body).id, result: "0x2105" })) } };
  }
  const rpcWith = (transport: EvidenceRpcTransport) => createEvidenceRpc(transport, { rpcTimeoutMs: 1000, maxResponseBytes: 1 << 20, now: () => performance.now(), policy: POLICY });

  it("unknown method refused before connect: 一覧に無いメソッドは transport に届かない", async () => {
    const { transport, sends } = spyTransport();
    const rpc = rpcWith(transport);
    for (const method of ["eth_sendRawTransaction", "eth_getCode", "eth_getBalance", "debug_traceTransaction", "eth_subscribe", "eth_getProof", "eth_blockNumber"]) {
      await expect(rpc.request(method, [], far())).rejects.toBeInstanceOf(EvidenceRpcRefusedError);
    }
    expect(sends).toEqual([]);
  });

  it("tag や番号で状態を読む要求は、transport に届く前に断る（hash に固定した読み取りだけ）", async () => {
    const { transport, sends } = spyTransport();
    const rpc = rpcWith(transport);
    const call = { to: STUB_PROXY, data: DOMAIN_SEPARATOR_SELECTOR };
    for (const block of ["latest", "finalized", "0x10", { blockNumber: "0x10" }, { blockHash: hashOf("x") }, { blockHash: hashOf("x"), requireCanonical: false }]) {
      await expect(rpc.request("eth_call", [call, block], far())).rejects.toThrow(EvidenceRpcRefusedError);
      await expect(rpc.request("eth_getStorageAt", [STUB_PROXY, STUB_IMPLEMENTATION_SLOT, block], far())).rejects.toThrow(EvidenceRpcRefusedError);
    }
    expect(sends).toEqual([]);
  });

  it("R-c 7 serialized request: toJSON で別の要求に化ける引数は、送る本文で検査して断る", async () => {
    const { transport, sends } = spyTransport();
    const rpc = rpcWith(transport);
    const sneaky = [{ to: STUB_PROXY, data: DOMAIN_SEPARATOR_SELECTOR }, PINNED] as unknown[] & { toJSON?: () => unknown };
    sneaky.toJSON = () => [{ to: OTHER, data: "0x" }, "latest"];
    await expect(rpc.request("eth_call", sneaky, far())).rejects.toBeInstanceOf(EvidenceRpcRefusedError);
    const sneakyBlock = { blockHash: hashOf("x"), requireCanonical: true, toJSON: () => "latest" };
    await expect(rpc.request("eth_getStorageAt", [STUB_PROXY, STUB_IMPLEMENTATION_SLOT, sneakyBlock], far())).rejects.toBeInstanceOf(EvidenceRpcRefusedError);
    expect(sends).toEqual([]);
  });

  it("R-c 7 log range: 番号の範囲は順序どおり・幅の上限の内・探索の topics の形だけ", () => {
    const topics = [[AUTHORIZATION_USED_TOPIC, AUTHORIZATION_CANCELED_TOPIC], wordOfAddress(PAYER), NONCE];
    const range = (fromBlock: string, toBlock: string, t: unknown = topics) => [{ address: STUB_PROXY, fromBlock, toBlock, topics: t }];
    checkEvidenceRpcRequest("eth_getLogs", range("0x10", "0x10"), POLICY);
    checkEvidenceRpcRequest("eth_getLogs", range("0x0", hexOf(499n)), POLICY);
    expect(() => checkEvidenceRpcRequest("eth_getLogs", range("0x11", "0x10"), POLICY)).toThrow(/log_range/);
    expect(() => checkEvidenceRpcRequest("eth_getLogs", range("0x0", hexOf(500n)), POLICY)).toThrow(/log_range/);
    expect(() => checkEvidenceRpcRequest("eth_getLogs", range("0x0", `0x${"f".repeat(30)}`), POLICY)).toThrow(/log_range/);
    expect(() => checkEvidenceRpcRequest("eth_getLogs", range("latest", "latest"), POLICY)).toThrow(/log_range/);
    expect(() => checkEvidenceRpcRequest("eth_getLogs", range("0x1", "0x2", []), POLICY)).toThrow(/log_topics/);
    expect(() => checkEvidenceRpcRequest("eth_getLogs", range("0x1", "0x2", [TRANSFER_TOPIC, null, null]), POLICY)).toThrow(/log_topics/);
  });

  it("R-c 7 calldata and slot: eth_call は承認した関数の正しい長さだけ、storage は実装の slot だけ", () => {
    const stateData = `${AUTHORIZATION_STATE_SELECTOR}${wordOfAddress(PAYER).slice(2)}${NONCE.slice(2)}`;
    checkEvidenceRpcRequest("eth_call", [{ to: STUB_PROXY, data: stateData }, PINNED], POLICY);
    checkEvidenceRpcRequest("eth_call", [{ to: STUB_PROXY, data: DOMAIN_SEPARATOR_SELECTOR }, PINNED], POLICY);
    checkEvidenceRpcRequest("eth_call", [{ to: STUB_HISTORY_CONTRACT, data: encodeHistoryCall(5n) }, PINNED], POLICY);
    for (const data of [`${stateData}00`, stateData.slice(0, -2), "0xa9059cbb", `0x70a08231${wordOfAddress(PAYER).slice(2)}`, `${DOMAIN_SEPARATOR_SELECTOR}00`, "0x"]) {
      expect(() => checkEvidenceRpcRequest("eth_call", [{ to: STUB_PROXY, data }, PINNED], POLICY)).toThrow(/calldata/);
    }
    // 長さはちょうどでも、16 進でない文字（nonce の中）・address の上位 12 バイトが 0 でない calldata は断る。
    const nonHex = `${stateData.slice(0, -2)}zz`;
    const padded = `${AUTHORIZATION_STATE_SELECTOR}${"0".repeat(22)}01${PAYER.slice(2)}${NONCE.slice(2)}`;
    expect([nonHex.length, padded.length]).toEqual([stateData.length, stateData.length]);
    for (const data of [nonHex, padded]) {
      expect(() => checkEvidenceRpcRequest("eth_call", [{ to: STUB_PROXY, data }, PINNED], POLICY)).toThrow(/calldata/);
    }
    for (const data of [`${encodeHistoryCall(5n)}00`, "0x05", `0x${"f".repeat(64)}`]) {
      expect(() => checkEvidenceRpcRequest("eth_call", [{ to: STUB_HISTORY_CONTRACT, data }, PINNED], POLICY)).toThrow(/calldata/);
    }
    expect(() => checkEvidenceRpcRequest("eth_call", [{ to: STUB_PROXY, data: DOMAIN_SEPARATOR_SELECTOR, from: OTHER }, PINNED], POLICY)).toThrow(EvidenceRpcRefusedError);
    expect(() => checkEvidenceRpcRequest("eth_getStorageAt", [STUB_PROXY, `0x${"0".repeat(64)}`, PINNED], POLICY)).toThrow(/storage_slot/);
    expect(() => checkEvidenceRpcRequest("eth_getStorageAt", [STUB_PROXY, "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc", PINNED], POLICY)).toThrow(/storage_slot/);
  });

  it("承認していない呼び先・対象・tag は断る", () => {
    expect(() => checkEvidenceRpcRequest("eth_call", [{ to: OTHER, data: "0x" }, PINNED], POLICY)).toThrow(/call_target/);
    expect(() => checkEvidenceRpcRequest("eth_getStorageAt", [OTHER, STUB_IMPLEMENTATION_SLOT, PINNED], POLICY)).toThrow(EvidenceRpcRefusedError);
    expect(() => checkEvidenceRpcRequest("eth_getLogs", [{ address: OTHER, blockHash: hashOf("x") }], POLICY)).toThrow(EvidenceRpcRefusedError);
    expect(() => checkEvidenceRpcRequest("eth_getBlockByNumber", ["safe", false], POLICY)).toThrow(/block_tag/);
    expect(() => checkEvidenceRpcRequest("eth_getBlockByNumber", ["pending", false], POLICY)).toThrow(/block_tag/);
    expect(() => checkEvidenceRpcRequest("eth_getBlockByNumber", [`0x${"f".repeat(20)}`, false], POLICY)).toThrow(/block_tag/);
    expect(() => checkEvidenceRpcRequest("eth_getBlockByHash", [hashOf("x"), true], POLICY)).toThrow(EvidenceRpcRefusedError);
    checkEvidenceRpcRequest("eth_getLogs", [{ address: STUB_PROXY, blockHash: hashOf("x") }], POLICY);
    checkEvidenceRpcRequest("eth_getBlockByNumber", ["finalized", false], POLICY);
  });

  it("only allowed methods, only hash-pinned reads: 全ての操作で呼ばれたのは一覧のメソッドだけ、確かめる読み取りは全て hash に固定、batch なし", async () => {
    const setup = honest();
    expect((await setup.reader.startupCheck(far())).ok).toBe(true);
    observed(await observe(setup));
    observed(await observe(setup, "finalized"));
    expect((await setup.reader.readAuthorizationState({ binding: BINDING, anchor: "finalized", deadlineAt: far() })).kind).toBe("observed");
    expect((await setup.reader.readImplementation({ anchor: "finalized", deadlineAt: far() })).kind).toBe("observed");
    expect((await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).complete).toBe(true);
    expectOnlyAllowedMethods(setup.stub);
    expectHashPinned(setup.stub);
    const ranged = setup.stub.calls.filter((c) => c.method === "eth_getLogs" && "fromBlock" in (c.params as Record<string, unknown>[])[0]!);
    const pinned = setup.stub.calls.filter((c) => c.method === "eth_getLogs" && "blockHash" in (c.params as Record<string, unknown>[])[0]!);
    expect(pinned.length).toBe(2);
    expect(ranged.length).toBeGreaterThan(0);
  });

  it("anchor first: 観測の最初の読み取りは anchor で、receipt・状態・log はその後", async () => {
    const setup = honest();
    observed(await observe(setup));
    const methods = setup.stub.calls.map((c) => [c.method, (c.params as unknown[])[0]]);
    expect(methods[0]).toEqual(["eth_getBlockByNumber", "latest"]);
    const firstReceipt = methods.findIndex(([m]) => m === "eth_getTransactionReceipt");
    expect(firstReceipt).toBeGreaterThan(0);
    expect(methods.slice(1, firstReceipt).every(([m]) => m === "eth_getStorageAt")).toBe(true);
  });
});

describe("起動時の検査（§2.2）", () => {
  it("正直な chain で通る（chain id・頭の新しさ・実装・DOMAIN_SEPARATOR・履歴の contract・finalized）", async () => {
    const { reader, chain, stub } = honest();
    const result = await reader.startupCheck(far());
    expect(result).toEqual({ ok: true, head: expect.objectContaining({ kind: "latest", number: chain.head().number, hash: chain.head().hash }) });
    expect(new Set(stub.methods())).toEqual(new Set(["eth_chainId", "eth_getBlockByNumber", "eth_getBlockByHash", "eth_getStorageAt", "eth_call", "eth_getCode"]));
  });

  it("chain id が違えば起動しない", async () => {
    const { reader, stub } = honest();
    stub.override((call) => (call.method === "eth_chainId" ? { result: "0x14a34" } : undefined));
    expect(await reader.startupCheck(far())).toEqual({ ok: false, refusal: "chain_id_mismatch" });
  });

  it("答えが無ければ起動しない（止まる・transport の失敗）", async () => {
    const hang = honest({ config: { rpcTimeoutMs: 30 } });
    hang.stub.override((call) => (call.method === "eth_chainId" ? { hang: true } : undefined));
    expect(await hang.reader.startupCheck(far())).toEqual({ ok: false, refusal: "no_answer" });
    const fail = honest();
    fail.stub.override(() => ({ fail: true }));
    expect(await fail.reader.startupCheck(far())).toEqual({ ok: false, refusal: "no_answer" });
  });

  it("起動時の時計の差: 頭の時刻と時計の差が許容を越えれば起動しない（進み・遅れとも）", async () => {
    for (const offset of [31, -31]) {
      const setup = honest();
      const reader = readerFor(setup.stub, {}, { wallOffsetSeconds: offset });
      expect(await reader.startupCheck(far())).toEqual({ ok: false, refusal: "clock_skew" });
    }
    const fine = honest();
    expect((await readerFor(fine.stub, {}, { wallOffsetSeconds: 30 }).startupCheck(far())).ok).toBe(true);
  });

  it("実装が承認した値と違えば起動しない", async () => {
    const setup = honest();
    setup.chain.mine({ implementation: OTHER });
    expect(await setup.reader.startupCheck(far())).toEqual({ ok: false, refusal: "implementation_mismatch" });
  });

  it("実装の slot がアドレスとして読めなければ起動しない", async () => {
    const setup = honest();
    setup.chain.mine({ implementationWord: `0x01${"0".repeat(22)}${STUB_IMPLEMENTATION.slice(2)}` });
    expect(await setup.reader.startupCheck(far())).toEqual({ ok: false, refusal: "implementation_malformed" });
  });

  it("DOMAIN_SEPARATOR が束の domain（名前・版・chain・contract）と違えば起動しない", async () => {
    const setup = honest();
    setup.chain.mine({ domainSeparator: hashOf("other domain") });
    expect(await setup.reader.startupCheck(far())).toEqual({ ok: false, refusal: "domain_mismatch" });
  });

  describe("proxy と実装の bytecode の hash（P-T13b の 12）", () => {
    const codeCalls = (stub: ChainRpcStub) => stub.calls.filter((call) => call.method === "eth_getCode");

    it("頭の block の hash に固定して、proxy と実装の 2 つを読む（実装の slot を読んだのと同じ block）", async () => {
      const { reader, chain, stub } = honest();
      expect((await reader.startupCheck(far())).ok).toBe(true);
      const pin = { blockHash: chain.head().hash, requireCanonical: true };
      expect(codeCalls(stub).map((call) => call.params)).toEqual([[STUB_PROXY, pin], [STUB_IMPLEMENTATION, pin]]);
      const slot = stub.calls.find((call) => call.method === "eth_getStorageAt")!;
      expect((slot.params as unknown[])[2]).toEqual(pin);
    });

    it("code が違う・無い（`0x`）・hex でない・文字列でない → 起動しない（code_mismatch）。proxy でも実装でも", async () => {
      for (const address of [STUB_PROXY, STUB_IMPLEMENTATION]) {
        for (const code of [`${STUB_PROXY_CODE}00`, "0x", "0x6", "0xzz", "", null, 7, { code: STUB_PROXY_CODE }]) {
          const setup = honest();
          setup.stub.override((call) => (call.method === "eth_getCode" && (call.params as unknown[])[0] === address ? { result: code } : undefined));
          expect(await setup.reader.startupCheck(far())).toEqual({ ok: false, refusal: "code_mismatch" });
        }
      }
      // proxy と実装の code を取り違えた chain も通さない。
      const swapped = honest();
      swapped.stub.codes.set(STUB_PROXY, STUB_IMPLEMENTATION_CODE);
      swapped.stub.codes.set(STUB_IMPLEMENTATION, STUB_PROXY_CODE);
      expect(await swapped.reader.startupCheck(far())).toEqual({ ok: false, refusal: "code_mismatch" });
    });

    it("code の読み取りが答えない・error → 起動しない（no_answer）", async () => {
      for (const answer of [{ error: { code: -32000, message: "header not found" } }, { hang: true }] as const) {
        const setup = honest();
        setup.stub.override((call) => (call.method === "eth_getCode" ? answer : undefined));
        expect(await setup.reader.startupCheck(performance.now() + ("hang" in answer ? 300 : 60_000))).toEqual({ ok: false, refusal: "no_answer" });
      }
    });

    it("大文字の hex の答えも、同じ bytecode なら合う（hash は小文字に揃えて計算する）", async () => {
      const setup = honest();
      setup.stub.codes.set(STUB_PROXY, `0x${STUB_PROXY_CODE.slice(2).toUpperCase()}`);
      expect((await setup.reader.startupCheck(far())).ok).toBe(true);
    });

    it("束が hash を持たない時は読まない（`eth_getCode` は 0 回）。形の違う hash の束では読み手を作れない", async () => {
      const chain = new StubChain();
      chain.mineMany(30);
      chain.tags.safe = chain.head().number - 5n;
      chain.tags.finalized = chain.head().number - 10n;
      const stub = new ChainRpcStub(chain);
      const { codeHashes: _dropped, ...usdc } = SHAPE.usdc;
      // Base mainnet（8453）の束は、hash を必ず持つ: 無ければ読み手を作れない（検査が黙って外れない）。
      expect(SHAPE.chainId).toBe(8453);
      expect(() => new EvmEvidenceReader({ config: BASE_CONFIG, shape: { ...SHAPE, usdc }, transport: stub.transport() })).toThrow(/no code hashes/);
      // ほかの chain（84532 の試験の束の形）は、持たなければ検査しない（`eth_getCode` は 0 回。許可の一覧でも断る）。
      const sepoliaChain = new StubChain({ domainSeparator: viemDomainSeparator({ domain: { name: usdc.domain.name, version: usdc.domain.version, chainId: 84532, verifyingContract: usdc.asset as `0x${string}` } }) });
      sepoliaChain.mineMany(30);
      sepoliaChain.tags.safe = sepoliaChain.head().number - 5n;
      sepoliaChain.tags.finalized = sepoliaChain.head().number - 10n;
      const sepoliaStub = new ChainRpcStub(sepoliaChain, { chainId: 84532, proxy: usdc.asset.toLowerCase() });
      const sepoliaShape = { ...SHAPE, chainId: 84532, network: "eip155:84532", usdc };
      const without = new EvmEvidenceReader({ config: { ...BASE_CONFIG, network: "eip155:84532" }, shape: sepoliaShape as never, transport: sepoliaStub.transport(), wallClockMs: () => Number(sepoliaChain.head().timestamp) * 1000 });
      // 起動の検査は最後まで通り（domain の検査の後の、code の検査の場所を通る）、`eth_getCode` は 1 回も出ない。
      expect(await without.startupCheck(far())).toMatchObject({ ok: true });
      expect(sepoliaStub.calls.length).toBeGreaterThan(4);
      expect(codeCalls(sepoliaStub)).toHaveLength(0);
      for (const bad of [{ proxy: "0x12", implementation: SHAPE.usdc.codeHashes!.implementation }, { proxy: SHAPE.usdc.codeHashes!.proxy, implementation: 7 }, { proxy: SHAPE.usdc.codeHashes!.proxy }]) {
        expect(() => new EvmEvidenceReader({ config: BASE_CONFIG, shape: { ...SHAPE, usdc: { ...usdc, codeHashes: bad as never } }, transport: stub.transport() })).toThrow();
      }
    });

    it("起動の後の読み取り（観測・探索・状態）は `eth_getCode` を呼ばない", async () => {
      const setup = honest({ after: 25 });
      // 先に起動の検査を通し（code を 2 回読む）、記録を空にしてから、起動の後の読み取りを見る。
      expect((await setup.reader.startupCheck(far())).ok).toBe(true);
      expect(codeCalls(setup.stub)).toHaveLength(2);
      setup.stub.calls.length = 0;
      expect((await observe(setup)).kind).toBe("observed");
      await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() });
      expect(setup.stub.calls.length).toBeGreaterThan(0);
      expect(codeCalls(setup.stub)).toHaveLength(0);
    });
  });

  it("履歴の contract が答えない・違う hash を返せば起動しない", async () => {
    for (const answer of [{ error: { code: 3, message: "execution reverted" } }, { result: "0x" }, { result: hashOf("not the parent") }]) {
      const setup = honest();
      setup.stub.override((call) => (isHistoryCall(call) ? answer : undefined));
      expect(await setup.reader.startupCheck(far())).toEqual({ ok: false, refusal: "history_unavailable" });
    }
  });

  it("finalized が読めない・頭より新しければ起動しない", async () => {
    const none = honest();
    none.chain.tags.finalized = undefined;
    expect(await none.reader.startupCheck(far())).toEqual({ ok: false, refusal: "finalized_unavailable" });
    const ahead = honest();
    const head = ahead.chain.head();
    ahead.stub.override((call) => ((call.params as unknown[])[0] === "finalized" ? { result: { ...ahead.chain.blockJson(head), number: hexOf(head.number + 1n) } } : undefined));
    expect(await ahead.reader.startupCheck(far())).toEqual({ ok: false, refusal: "finalized_unavailable" });
  });

  it("R-c 4 startup: finalized が頭と同じ高さで hash が違う・頭の祖先でなければ起動しない", async () => {
    const same = honest();
    const head = same.chain.head();
    same.stub.override((call) => ((call.params as unknown[])[0] === "finalized" ? { result: { ...same.chain.blockJson(head), hash: hashOf("other fork head") } } : undefined));
    expect(await same.reader.startupCheck(far())).toEqual({ ok: false, refusal: "finalized_unavailable" });
    const fork = honest();
    const other = fork.chain.clone("fork");
    other.reorg(fork.chain.head().number - 12n, () => ({ salt: "f" }), 3);
    const forged = other.at(fork.chain.head().number - 10n)!;
    fork.stub.override((call) => ((call.params as unknown[])[0] === "finalized" ? { result: other.blockJson(forged) } : undefined));
    expect(await fork.reader.startupCheck(far())).toEqual({ ok: false, refusal: "finalized_unavailable" });
  });

  it("R-c 6 oversized number: あり得ない番号の頭は投げずに断り、後の正直な頭を後戻りと見ない", async () => {
    const setup = honest();
    let poison = true;
    setup.stub.override((call) => (poison && (call.params as unknown[])[0] === "latest" ? { result: { ...setup.chain.blockJson(setup.chain.head()), number: `0x${"f".repeat(40)}` } } : undefined));
    expect(await setup.reader.startupCheck(far())).toEqual({ ok: false, refusal: "no_answer" });
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "malformed_response" });
    poison = false;
    expect((await setup.reader.startupCheck(far())).ok).toBe(true);
    observed(await observe(setup));
  });

  it("R-c 6 oversized receipt and log quantities: 壊れた応答として「まだ」", async () => {
    const big = honest({ tx: { ...authorizationTx({ label: "big", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE }), receiptPatch: { blockNumber: `0x${"f".repeat(40)}` } } });
    expect(await observe(big)).toEqual({ kind: "not_yet", reason: "malformed_response" });
    const timestamp = honest();
    timestamp.stub.override((call) => ((call.params as unknown[])[0] === "latest" ? { result: { ...timestamp.chain.blockJson(timestamp.chain.head()), timestamp: `0x${"f".repeat(30)}` } } : undefined));
    expect(await observe(timestamp)).toEqual({ kind: "not_yet", reason: "malformed_response" });
  });
});

describe("§2.3 の観測: 受け入れ候補の事実（b）", () => {
  it("正直な取り込み: anchor の祖先、実装の確かめ、一致する AuthorizationUsed と直後の Transfer、hash に固定した authorizationState", async () => {
    const setup = honest();
    const result = observed(await observe(setup));
    const { block: inclusion } = inclusionOf(setup);
    expect(result.anchor).toMatchObject({ kind: "latest", number: setup.chain.head().number, hash: setup.chain.head().hash });
    expect(result.inclusion).toEqual({ number: inclusion.number, hash: inclusion.hash, transactionIndex: 1 });
    expect(result.status).toBe("success");
    expect(result.depth).toBe(26n);
    expect(result.depthSufficient).toBe(true);
    expect(result.ancestry).toBe("parent_hash_walk");
    expect(result.authorizationUsed).toBe(true);
    expect(result.matched?.uses).toEqual([{ logIndex: 2, authorizer: PAYER, nonce: NONCE, next: { kind: "transfer", transfer: { logIndex: 3, from: PAYER, to: PAY_TO, value: VALUE } } }]);
    expect(result.matched?.cancels).toEqual([]);
    const state = setup.stub.calls.find((c) => c.method === "eth_call")!;
    expect((state.params as unknown[])[1]).toEqual({ blockHash: setup.chain.head().hash, requireCanonical: true });
    const slots = setup.stub.calls.filter((c) => c.method === "eth_getStorageAt").map((c) => ((c.params as unknown[])[2] as { blockHash: string }).blockHash);
    expect(slots).toEqual([setup.chain.head().hash, inclusion.parentHash, inclusion.hash]);
  });

  it("深さが足りない時は事実として返す（depthSufficient が偽。分類 d は P-T5a）", async () => {
    const result = observed(await observe(honest({ after: 10 })));
    expect(result.depth).toBe(11n);
    expect(result.depthSufficient).toBe(false);
  });

  it("取り込みの block が anchor そのもの（深さ 1）", async () => {
    const result = observed(await observe(honest({ after: 0 })));
    expect(result.ancestry).toBe("anchor");
    expect(result.depth).toBe(1n);
  });

  it("同じ払った者で別の nonce の取引: 一致しない", async () => {
    const tx = authorizationTx({ label: "other-nonce", from: PAYER, to: PAY_TO, value: VALUE, nonce: OTHER_NONCE });
    const result = observed(await observe(honest({ tx })));
    expect(result.matched).toEqual({ uses: [], cancels: [] });
    expect(result.authorizationUsed).toBe(false);
  });

  it("同じ nonce で別の払った者の取引: 一致しない", async () => {
    const tx = authorizationTx({ label: "other-payer", from: OTHER, to: PAY_TO, value: VALUE, nonce: NONCE });
    const result = observed(await observe(honest({ tx })));
    expect(result.matched).toEqual({ uses: [], cancels: [] });
    expect(result.authorizationUsed).toBe(false);
  });

  it("一致する log はあるが、anchor での authorizationState が偽", async () => {
    const tx = txWith("state-false", [usedLog(PAYER, NONCE), transferLog(PAYER, PAY_TO, VALUE)], { marksUsed: [] });
    const result = observed(await observe(honest({ tx })));
    expect(result.status).toBe("success");
    expect(result.matched?.uses.length).toBe(1);
    expect(result.authorizationUsed).toBe(false);
  });

  it("無関係の失敗した receipt: 失敗で、一致する log は無い", async () => {
    const tx: StubTx = { hash: hashOf("tx:unrelated-revert"), status: "0x0", logs: [] };
    const result = observed(await observe(honest({ tx })));
    expect(result.status).toBe("reverted");
    expect(result.matched).toEqual({ uses: [], cancels: [] });
    expect(result.logs).toEqual({ wellFormed: true, uses: [], cancels: [], transfers: [] });
  });
});

describe("§8 証拠: log の厳密な読み方（a の材料）", () => {
  it("すり替え: 一致する AuthorizationUsed の直後の Transfer が別の受取先・別の額", async () => {
    const tx = txWith("swap", [usedLog(PAYER, NONCE), transferLog(PAYER, OTHER, VALUE - 1n)]);
    expect(observed(await observe(honest({ tx }))).matched?.uses[0]?.next).toEqual({ kind: "transfer", transfer: { logIndex: 3, from: PAYER, to: OTHER, value: VALUE - 1n } });
  });

  it("直後の Transfer の送り手が払った者でない", async () => {
    const tx = txWith("wrong-sender", [usedLog(PAYER, NONCE), transferLog(OTHER, PAY_TO, VALUE)]);
    expect(observed(await observe(honest({ tx }))).matched?.uses[0]?.next).toEqual({ kind: "transfer", transfer: { logIndex: 3, from: OTHER, to: PAY_TO, value: VALUE } });
  });

  it("直後が Transfer でない・直後の log が無い", async () => {
    const other = txWith("other-next", [usedLog(PAYER, NONCE), canceledLog(OTHER, OTHER_NONCE)]);
    expect(observed(await observe(honest({ tx: other }))).matched?.uses[0]?.next).toEqual({ kind: "other_event", logIndex: 3 });
    const missing = txWith("missing-next", [usedLog(PAYER, NONCE)]);
    expect(observed(await observe(honest({ tx: missing }))).matched?.uses[0]?.next).toEqual({ kind: "missing" });
  });

  it("ほかの発行元の log を挟んでも、直後は「同じ発行元の次の log」", async () => {
    const tx = txWith("interleaved", [usedLog(PAYER, NONCE), { address: OTHER, topics: [hashOf("t")], data: "0x" }, transferLog(PAYER, PAY_TO, VALUE)]);
    expect(observed(await observe(honest({ tx }))).matched?.uses[0]?.next).toEqual({ kind: "transfer", transfer: { logIndex: 4, from: PAYER, to: PAY_TO, value: VALUE } });
  });

  it("複数の authorization の入った取引: それぞれの AuthorizationUsed を自分の直後の Transfer と組にし、一致するのは束縛の 1 つだけ", async () => {
    const tx = txWith("multi", [usedLog(OTHER, OTHER_NONCE), transferLog(OTHER, PAY_TO, 5n), usedLog(PAYER, NONCE), transferLog(PAYER, PAY_TO, VALUE)], {
      marksUsed: [
        [OTHER, OTHER_NONCE],
        [PAYER, NONCE],
      ],
    });
    const result = observed(await observe(honest({ tx })));
    if (!result.logs.wellFormed) throw new Error("expected well-formed logs");
    expect(result.logs.uses.map((u) => [u.authorizer, u.next.kind === "transfer" ? u.next.transfer.value : undefined])).toEqual([
      [OTHER, 5n],
      [PAYER, VALUE],
    ]);
    expect(result.matched?.uses.map((u) => u.logIndex)).toEqual([4]);
  });

  it("一致する log が 2 つ", async () => {
    const tx = txWith("two", [usedLog(PAYER, NONCE), transferLog(PAYER, PAY_TO, VALUE), usedLog(PAYER, NONCE), transferLog(PAYER, PAY_TO, VALUE)]);
    expect(observed(await observe(honest({ tx }))).matched?.uses.length).toBe(2);
  });

  it("実装のアドレスの log は数えない（発行元は承認した proxy だけ）", async () => {
    const tx = txWith("impl-log", [usedLog(PAYER, NONCE, STUB_IMPLEMENTATION), transferLog(PAYER, PAY_TO, VALUE, STUB_IMPLEMENTATION)]);
    expect(observed(await observe(honest({ tx }))).matched).toEqual({ uses: [], cancels: [] });
  });

  it("取り消し: 一致する AuthorizationCanceled を返す", async () => {
    const tx = txWith("cancel", [canceledLog(PAYER, NONCE)]);
    const result = observed(await observe(honest({ tx })));
    expect(result.matched).toEqual({ uses: [], cancels: [{ logIndex: 2, authorizer: PAYER, nonce: NONCE }] });
    expect(result.authorizationUsed).toBe(true);
  });

  it("一致する log を持つ失敗の receipt: 失敗と log の両方を事実として返す（log を捨てない）", async () => {
    const tx = authorizationTx({ label: "reverted", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE, status: "0x0" });
    const result = observed(await observe(honest({ tx })));
    expect(result.status).toBe("reverted");
    expect(result.matched?.uses.length).toBe(1);
    expect(result.authorizationUsed).toBe(false);
  });

  it("removed log: receipt の removed が true の log は形の崩れ（食い違い）", async () => {
    const tx = txWith("removed", [{ ...usedLog(PAYER, NONCE), receiptExtra: { removed: true } }, transferLog(PAYER, PAY_TO, VALUE)]);
    const result = observed(await observe(honest({ tx })));
    expect(result.logs).toEqual({ wellFormed: false, defect: "removed" });
    expect(result.matched).toBeUndefined();
  });

  it("removed の欄が無い log も受けない", async () => {
    const tx = txWith("removed-missing", [{ ...usedLog(PAYER, NONCE), receiptExtra: { removed: undefined } }, transferLog(PAYER, PAY_TO, VALUE)]);
    expect(observed(await observe(honest({ tx }))).logs).toEqual({ wellFormed: false, defect: "field_missing" });
  });

  const used = usedLog(PAYER, NONCE);
  const transfer = transferLog(PAYER, PAY_TO, VALUE);
  const malformed: readonly (readonly [string, readonly StubLog[], string])[] = [
    ["AuthorizationUsed の topics が 4 つ", [{ ...used, receiptExtra: { topics: [...used.topics, hashOf("extra")] } }, transfer], "topic_count"],
    ["AuthorizationUsed の topics が 2 つ", [{ ...used, receiptExtra: { topics: used.topics.slice(0, 2) } }, transfer], "topic_count"],
    ["AuthorizationUsed に data がある", [{ ...used, receiptExtra: { data: `0x${"00".repeat(32)}` } }, transfer], "data_length"],
    ["Transfer の data が 32 バイトでない", [used, { ...transfer, receiptExtra: { data: `0x${"00".repeat(33)}` } }], "data_length"],
    ["Transfer の topics が 4 つ（ERC-721 の形）", [used, { ...transfer, receiptExtra: { topics: [...transfer.topics, hashOf("id")] } }], "topic_count"],
    ["アドレスの topic の上位 12 バイトが 0 でない（詰め物の崩れ）", [{ ...used, receiptExtra: { topics: [AUTHORIZATION_USED_TOPIC, `0x01${"0".repeat(22)}${PAYER.slice(2)}`, NONCE] } }, transfer], "topic_address_padding"],
    ["Transfer の受取先の topic の詰め物の崩れ", [used, { ...transfer, receiptExtra: { topics: [TRANSFER_TOPIC, wordOfAddress(PAYER), `0xff${"0".repeat(22)}${PAY_TO.slice(2)}`] } }], "topic_address_padding"],
    ["topic が 32 バイトでない", [{ ...used, receiptExtra: { topics: [AUTHORIZATION_USED_TOPIC, PAYER, NONCE] } }, transfer], "topic_malformed"],
    ["data が hex でない", [{ ...used, receiptExtra: { data: "0xzz" } }, transfer], "data_malformed"],
    ["発行元のアドレスが壊れている", [{ ...used, receiptExtra: { address: "0x1234" } }, transfer], "address_malformed"],
    ["log の取引の hash が receipt と違う", [{ ...used, receiptExtra: { transactionHash: hashOf("tx:elsewhere") } }, transfer], "transaction_hash_mismatch"],
    ["log の block の hash が receipt と違う", [{ ...used, receiptExtra: { blockHash: hashOf("block:elsewhere") } }, transfer], "block_mismatch"],
    ["log の取引の位置が receipt と違う", [{ ...used, receiptExtra: { transactionIndex: "0x5" } }, transfer], "transaction_index_mismatch"],
    ["logIndex が増えない", [used, { ...transfer, receiptExtra: { logIndex: "0x2" } }], "log_index_order"],
  ];
  for (const [name, logs, defect] of malformed) {
    it(`log の形の崩れ: ${name}`, async () => {
      const result = observed(await observe(honest({ tx: txWith(name, logs) })));
      expect(result.logs).toMatchObject({ wellFormed: false, defect });
      expect(result.matched).toBeUndefined();
    });
  }

  it("R-c 2 consecutive log index: receipt の logIndex が飛ぶ（途中の log が両方の答えから欠けた）なら組にしない", async () => {
    // 0 = Used、1・2 = ほかの発行元、3 = Transfer。receipt から 1・2 を落とす（ほかの発行元なので block の log にも無い）。
    const tx = txWith("gap", [usedLog(PAYER, NONCE), { address: OTHER, topics: [hashOf("a")], data: "0x" }, { address: OTHER, topics: [hashOf("b")], data: "0x" }, transferLog(PAYER, PAY_TO, VALUE)]);
    const setup = honest({ tx });
    setup.stub.override((call) => {
      if (call.method !== "eth_getTransactionReceipt") return undefined;
      const { block, index } = inclusionOf(setup);
      const logs = setup.chain.logsOf(block, index, "receipt").filter((log) => log["address"] !== OTHER);
      return { result: { transactionHash: tx.hash, transactionIndex: hexOf(BigInt(index)), blockHash: block.hash, blockNumber: hexOf(block.number), status: "0x1", logs } };
    });
    const result = observed(await observe(setup));
    expect(result.logs).toMatchObject({ wellFormed: false, defect: "log_index_order" });
    expect(result.matched).toBeUndefined();
  });

  it("R-c 2 block positions: receipt の log の位置が、block の中のほかの取引の log と重なる", async () => {
    // 本当の位置: 0・1 = 前の取引（1 が proxy の Transfer）、2 = ほかの発行元、3・4 = 自分の proxy の log。
    // 両方の答えが自分の log を 1 つずつ前（1・2・3）と名乗る: proxy の log だけなら順序は保たれるが、receipt の最初（1）が前の取引の log（1）と重なる。
    const tx = txWith("overlap", [{ address: OTHER, topics: [hashOf("o")], data: "0x" }, usedLog(PAYER, NONCE), transferLog(PAYER, PAY_TO, VALUE)]);
    const setup = honest({ tx });
    const { block, index } = inclusionOf(setup);
    const shift = (log: Record<string, unknown>): Record<string, unknown> => (log["transactionHash"] === tx.hash ? { ...log, logIndex: hexOf(BigInt(log["logIndex"] as string) - 1n) } : log);
    const receiptLogs = setup.chain.logsOf(block, index, "receipt").map(shift);
    const blockLogs = setup.chain.logsOf(block).filter((log) => log["address"] === STUB_PROXY).map(shift);
    setup.stub.override((call) => {
      if (call.method === "eth_getTransactionReceipt") return { result: { transactionHash: tx.hash, transactionIndex: hexOf(BigInt(index)), blockHash: block.hash, blockNumber: hexOf(block.number), status: "0x1", logs: receiptLogs } };
      if (call.method === "eth_getLogs") return { result: blockLogs };
      return undefined;
    });
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });
});

describe("§8 証拠: receipt と読み取りの食い違い（d の材料）", () => {
  it("null receipt is not yet: receipt が null は「まだ」で「無い」ではない（古い履歴を持たない node を含む）", async () => {
    const setup = honest();
    setup.stub.override((call) => (call.method === "eth_getTransactionReceipt" ? { result: null } : undefined));
    // receipt の無さは、読んだ操作の anchor（番号で読み直して確かめたもの）を持つ（P-T5c の 3 回目のレビュー）。
    const head = setup.chain.head();
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "receipt_absent", anchor: { kind: "latest", number: head.number, hash: head.hash, parentHash: head.parentHash, timestamp: head.timestamp } });
    const pruned = honest();
    pruned.chain.receiptsFrom = pruned.chain.head().number;
    expect(await observe(pruned)).toMatchObject({ kind: "not_yet", reason: "receipt_absent" });
  });

  it("遅れて現れる receipt: 最初は「まだ」、後で観測できる", async () => {
    const chain = new StubChain();
    chain.mineMany(30);
    const stub = new ChainRpcStub(chain);
    const reader = readerFor(stub);
    const tx = authorizationTx({ label: "late", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE });
    expect(await reader.observeTransaction({ transaction: tx.hash, binding: BINDING, anchor: "latest", deadlineAt: far() })).toMatchObject({ kind: "not_yet", reason: "receipt_absent" });
    chain.mine({ txs: [tx] });
    chain.mineMany(20);
    expect(observed(await reader.observeTransaction({ transaction: tx.hash, binding: BINDING, anchor: "latest", deadlineAt: far() })).depthSufficient).toBe(true);
  });

  it("receipt の hash の食い違い: 別の取引の receipt が返る", async () => {
    const tx: StubTx = { ...authorizationTx({ label: "hash-mismatch", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE }), receiptPatch: { transactionHash: hashOf("tx:someone-else") } };
    expect(await observe(honest({ tx }))).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("receipt の欄の欠け・型の違い・長さの違い・知らない status は「まだ」（malformed_response）", async () => {
    const patches: Record<string, unknown>[] = [{ blockHash: undefined }, { blockNumber: 5 }, { blockHash: `${hashOf("x")}00` }, { transactionIndex: "0x" }, { status: "0x2" }, { status: 1 }, { logs: undefined }];
    for (const receiptPatch of patches) {
      const tx: StubTx = { ...authorizationTx({ label: `patch:${JSON.stringify(receiptPatch)}`, from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE }), receiptPatch };
      expect(await observe(honest({ tx }))).toEqual({ kind: "not_yet", reason: "malformed_response" });
    }
  });

  it("silent omission: block の log（hash に固定）がこの取引の log を黙って落とすと、receipt と合わない", async () => {
    const tx: StubTx = { ...authorizationTx({ label: "omitted", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE }), omitFromBlockLogs: true };
    expect(await observe(honest({ tx }))).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("receipt と block の log が任意の欄で食い違う（data・topic・位置）", async () => {
    for (const blockExtra of [{ data: `0x${"00".repeat(31)}01` }, { topics: [TRANSFER_TOPIC, wordOfAddress(PAYER), wordOfAddress(OTHER)] }, { logIndex: "0x4" }]) {
      const tx = txWith(`differ:${JSON.stringify(blockExtra)}`, [usedLog(PAYER, NONCE), { ...transferLog(PAYER, PAY_TO, VALUE), blockExtra }]);
      expect(await observe(honest({ tx }))).toEqual({ kind: "not_yet", reason: "reads_disagree" });
    }
  });

  it("receipt と block の両方で同じ形の崩れなら、出どころを確かめられないので「まだ」", async () => {
    const tx = txWith("both-broken", [{ ...usedLog(PAYER, NONCE), extra: { removed: true } }, transferLog(PAYER, PAY_TO, VALUE)]);
    expect(await observe(honest({ tx }))).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("foreign block log: block の log に、別の block・別の取引・別の発行元の log が混ざる", async () => {
    const setup = honest();
    const own = ownLogs(setup);
    const foreign = { ...own[0], address: OTHER, blockHash: hashOf("block:foreign"), blockNumber: "0x5", transactionHash: hashOf("tx:foreign"), transactionIndex: "0x7", logIndex: "0x9" };
    setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: [...setup.chain.logsOf(inclusionOf(setup).block).filter((l) => l["address"] === STUB_PROXY), foreign] } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c 1 conflicting transaction index: block の log が取引を一覧と違う位置に置く", async () => {
    const tx = txWith("index-conflict", [usedLog(PAYER, NONCE), { ...transferLog(PAYER, PAY_TO, VALUE), blockExtra: { transactionIndex: "0x0" } }]);
    expect(await observe(honest({ tx }))).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("head going backwards: 頭の後戻りは「まだ」", async () => {
    const setup = honest();
    observed(await observe(setup));
    const lower = setup.chain.at(setup.chain.head().number - 1n)!;
    setup.stub.override((call) => (call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "latest" ? { result: setup.chain.blockJson(lower) } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "head_regressed" });
  });

  it("頭の時刻と時計の差が許容を越えた latest は「まだ」（stale_head）", async () => {
    const setup = honest({ reader: { wallOffsetSeconds: 120 } });
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "stale_head" });
  });

  it("foreign fork: receipt の block が anchor の祖先でない（兄弟の fork の block。中身も別）", async () => {
    const setup = honest();
    const { block: inclusion, index } = inclusionOf(setup);
    const fork = setup.chain.clone("fork");
    fork.reorg(inclusion.number, (_n, old) => ({ txs: old?.txs ?? [], salt: "foreign" }), 1);
    const sibling = fork.at(inclusion.number)!;
    expect(sibling.hash).not.toBe(inclusion.hash);
    expect(sibling.parentHash).toBe(inclusion.parentHash);
    setup.chain.blocks.set(sibling.hash, sibling);
    setup.stub.override((call) =>
      call.method === "eth_getTransactionReceipt"
        ? { result: { transactionHash: setup.tx.hash, transactionIndex: hexOf(BigInt(index)), blockHash: sibling.hash, blockNumber: hexOf(sibling.number), status: "0x1", logs: fork.logsOf(sibling, index, "receipt") } }
        : undefined,
    );
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "ancestry_mismatch" });
  });

  it("foreign fork with a node that ignores requireCanonical: 祖先の確かめで落ちる", async () => {
    const setup = honest();
    setup.chain.ignoresRequireCanonical = true;
    const { block: inclusion, index } = inclusionOf(setup);
    const fork = setup.chain.clone("fork2");
    fork.reorg(inclusion.number, (_n, old) => ({ txs: old?.txs ?? [], salt: "foreign2" }), 1);
    const sibling = fork.at(inclusion.number)!;
    setup.chain.blocks.set(sibling.hash, sibling);
    setup.stub.override((call) =>
      call.method === "eth_getTransactionReceipt"
        ? { result: { transactionHash: setup.tx.hash, transactionIndex: hexOf(BigInt(index)), blockHash: sibling.hash, blockNumber: hexOf(sibling.number), status: "0x1", logs: fork.logsOf(sibling, index, "receipt") } }
        : undefined,
    );
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "ancestry_mismatch" });
  });

  it("fork をまたぐ応答: receipt を答える node と、block を答える node の正規の列が違う", async () => {
    const a = new StubChain();
    a.mineMany(5);
    const tx = authorizationTx({ label: "cross", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE });
    a.mine({ txs: [tx] });
    a.mineMany(25);
    const b = a.clone();
    // node b では取り込みの高さから載り直し（空の 2 block）、取引はその後の block へ移った。
    b.reorg(a.findTx(tx.hash)!.block.number, () => ({}), 2);
    b.mine({ txs: [tx] });
    b.mineMany(25);
    const stub = new ChainRpcStub({ a, b });
    stub.route = (call) => (call.method === "eth_getTransactionReceipt" ? "a" : "b");
    const reader = readerFor(stub, {}, { wallNode: "b" });
    expect(await reader.observeTransaction({ transaction: tx.hash, binding: BINDING, anchor: "latest", deadlineAt: far() })).toEqual({ kind: "not_yet", reason: "ancestry_mismatch" });
  });

  it("複数の node の食い違い: anchor より先の node が receipt を答える", async () => {
    const a = new StubChain();
    a.mineMany(30);
    const b = a.clone();
    const tx = authorizationTx({ label: "ahead", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE });
    b.mine({ txs: [tx] });
    const stub = new ChainRpcStub({ a, b });
    stub.route = (call) => (call.method === "eth_getTransactionReceipt" ? "b" : "a");
    expect(await readerFor(stub).observeTransaction({ transaction: tx.hash, binding: BINDING, anchor: "latest", deadlineAt: far() })).toEqual({ kind: "not_yet", reason: "not_included_by_anchor" });
  });

  it("複数の node の食い違い: 呼び出しごとに node が替わり、状態の読み取りが別の見え方の hash を知らない", async () => {
    const a = new StubChain();
    a.mineMany(5);
    const tx = authorizationTx({ label: "alternate", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE });
    a.mine({ txs: [tx] });
    a.mineMany(25);
    const b = new StubChain({ label: "other-network" });
    b.mineMany(31);
    const stub = new ChainRpcStub({ a, b });
    stub.route = (call) => (call.index % 2 === 0 ? "a" : "b");
    expect((await readerFor(stub).observeTransaction({ transaction: tx.hash, binding: BINDING, anchor: "latest", deadlineAt: far() })).kind).toBe("not_yet");
  });

  it("辿れない祖先: 途中の block が返らない", async () => {
    const setup = honest();
    const missing = setup.chain.at(setup.chain.head().number - 3n)!.hash;
    setup.stub.override((call) => (call.method === "eth_getBlockByHash" && (call.params as unknown[])[0] === missing ? { result: null } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "ancestry_unreachable" });
  });

  it("着いた block の番号の違い: 辿った block の番号がちょうど 1 減らない", async () => {
    const setup = honest();
    const target = setup.chain.at(setup.chain.head().number - 2n)!;
    setup.stub.override((call) => (call.method === "eth_getBlockByHash" && (call.params as unknown[])[0] === target.hash ? { result: { ...setup.chain.blockJson(target), number: hexOf(target.number - 1n) } } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "ancestry_mismatch" });
  });

  it("求めた hash と違う block が返る", async () => {
    const setup = honest();
    const target = setup.chain.at(setup.chain.head().number - 2n)!;
    setup.stub.override((call) => (call.method === "eth_getBlockByHash" && (call.params as unknown[])[0] === target.hash ? { result: { ...setup.chain.blockJson(target), hash: hashOf("imposter") } } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "ancestry_mismatch" });
  });

  it("receipt の番号は合うが、辿って着いた block の hash が receipt と違う", async () => {
    const setup = honest();
    const { block: inclusion, index } = inclusionOf(setup);
    setup.stub.override((call) => (call.method === "eth_getTransactionReceipt" ? { result: { transactionHash: setup.tx.hash, transactionIndex: hexOf(BigInt(index)), blockHash: hashOf("elsewhere"), blockNumber: hexOf(inclusion.number), status: "0x1", logs: [] } } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "ancestry_mismatch" });
  });

  it("壊れた block の応答（欄の欠け・型・長さ・取引の一覧）は「まだ」", async () => {
    for (const patch of [{ hash: undefined }, { number: 7 }, { parentHash: "0x12" }, { timestamp: "soon" }, { transactions: undefined }, { transactions: ["0x12"] }]) {
      const setup = honest();
      setup.stub.override((call) => {
        if (call.method !== "eth_getBlockByNumber") return undefined;
        const json: Record<string, unknown> = { ...setup.chain.blockJson(setup.chain.head()), ...patch };
        for (const [k, v] of Object.entries(patch)) if (v === undefined) delete json[k];
        return { result: json };
      });
      expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "malformed_response" });
    }
  });

  it("状態の読み取りの答えが 0・1 の word でなければ「まだ」", async () => {
    for (const result of ["0x2", `0x${"0".repeat(63)}2`, true, null]) {
      const setup = honest();
      setup.stub.override((call) => (call.method === "eth_call" ? { result } : undefined));
      expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "malformed_response" });
    }
  });
});

describe("R-c 1 transaction membership: 取り込みの block の一覧のその位置に取引があること（3 つの道）", () => {
  const emptied = (setup: Setup, hash: string, transactions: unknown[]) => (call: { method: string; params: unknown }) => {
    const target = setup.chain.blocks.get(hash)!;
    const json = { ...setup.chain.blockJson(target), transactions };
    if (call.method === "eth_getBlockByHash" && (call.params as unknown[])[0] === hash) return { result: json };
    if (call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "latest" && setup.chain.head().hash === hash) return { result: json };
    // 操作の最後の番号での読み直し（R-c6）も同じ答えにする（読み直しが先に落とさず、一覧の位置の検査だけが当たる）。
    if (call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === hexOf(target.number)) return { result: json };
    return undefined;
  };

  // log の無い取引（block の log の位置の検査では見抜けない）。block の一覧の位置 1 を別の取引にすり替える。
  const quiet = (): StubTx => ({ hash: hashOf("tx:quiet"), status: "0x1", logs: [] });
  const swapped = (setup: Setup): string[] => [inclusionOf(setup).block.txs[0]!.hash, hashOf("tx:not-ours")];

  it("R-c 1 membership walk: 辿って着いた block の一覧のその位置に取引が無い", async () => {
    const setup = honest({ tx: quiet() });
    observed(await observe(setup));
    setup.stub.override(emptied(setup, inclusionOf(setup).block.hash, swapped(setup)));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
    const empty = honest({ tx: quiet() });
    empty.stub.override(emptied(empty, inclusionOf(empty).block.hash, []));
    expect((await observe(empty)).kind).toBe("not_yet");
  });

  it("R-c 1 membership anchor: 取り込みが anchor そのもので、anchor の一覧に取引が無い", async () => {
    const setup = honest({ tx: quiet(), after: 0 });
    setup.stub.override(emptied(setup, inclusionOf(setup).block.hash, swapped(setup)));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c 1 membership history: 履歴で確かめた block の一覧のその位置に取引が無い", async () => {
    const setup = honest({ tx: quiet(), after: 3000 });
    setup.stub.override(emptied(setup, inclusionOf(setup).block.hash, swapped(setup)));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });
});

describe("§8 証拠: 書く直前の確かめ直しで変わるもの（1 回目と比べるのは P-T5a）", () => {
  it("書く直前に正規でなくなる: 載り直しで取引が兄弟の block へ移ると、取り込みが変わる", async () => {
    const setup = honest();
    const first = observed(await observe(setup));
    setup.chain.reorg(first.inclusion.number, (_number, old) => ({ txs: old?.txs ?? [] }));
    setup.chain.mine();
    const second = observed(await observe(setup));
    expect(second.inclusion.number).toBe(first.inclusion.number);
    expect(second.inclusion.hash).not.toBe(first.inclusion.hash);
  });

  it("書く直前に正規でなくなる: 載り直しで取引が消えると receipt は「まだ」", async () => {
    const setup = honest();
    const first = observed(await observe(setup));
    setup.chain.reorg(first.inclusion.number, () => ({}));
    setup.chain.mine();
    expect(await observe(setup)).toMatchObject({ kind: "not_yet", reason: "receipt_absent" });
  });

  it("2 回目の読み取りで log が変わる: 同じ取り込みで、読み取ったとおりの log を返す", async () => {
    const setup = honest();
    const first = observed(await observe(setup));
    const { block, index } = inclusionOf(setup);
    const proxyBlockLogs = setup.chain.logsOf(block).filter((l) => l["address"] === STUB_PROXY);
    const change = (log: Record<string, unknown>): Record<string, unknown> =>
      log["transactionHash"] === setup.tx.hash && log["logIndex"] === "0x3" ? { ...log, topics: [TRANSFER_TOPIC, wordOfAddress(PAYER), wordOfAddress(OTHER)] } : log;
    const receiptLogs = setup.chain.logsOf(block, index, "receipt").map(change);
    setup.stub.override((call) => {
      if (call.method === "eth_getLogs") return { result: proxyBlockLogs.map(change) };
      if (call.method === "eth_getTransactionReceipt") return { result: { transactionHash: setup.tx.hash, transactionIndex: hexOf(BigInt(index)), blockHash: block.hash, blockNumber: hexOf(block.number), status: "0x1", logs: receiptLogs } };
      return undefined;
    });
    const second = observed(await observe(setup));
    expect(second.inclusion).toEqual(first.inclusion);
    expect(second.matched?.uses[0]?.next).toEqual({ kind: "transfer", transfer: { logIndex: 3, from: PAYER, to: OTHER, value: VALUE } });
    expect(second.matched).not.toEqual(first.matched);
  });
});

describe("§2.2 実装の確かめ（X と「まだ」を分ける）", () => {
  it("implementation changed: 動いている間の実装の変更は X（anchor で implementation_mismatch）", async () => {
    const setup = honest();
    observed(await observe(setup));
    setup.chain.mine({ implementation: OTHER, txs: [{ hash: hashOf("tx:upgrade"), status: "0x1", logs: [upgradedLog(OTHER)] }] });
    expect(await observe(setup)).toEqual({ kind: "assumption_broken", break: { cause: "implementation_mismatch", block: { number: setup.chain.head().number, hash: setup.chain.head().hash }, observedImplementation: OTHER } });
  });

  it("取り込みの block の親で実装が違えば X", async () => {
    const chain = new StubChain();
    chain.mineMany(4);
    const parent = chain.mine({ implementation: OTHER });
    const tx = authorizationTx({ label: "parent-impl", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE });
    chain.mine({ txs: [tx], implementation: STUB_IMPLEMENTATION });
    chain.mineMany(25);
    const result = await readerFor(new ChainRpcStub(chain)).observeTransaction({ transaction: tx.hash, binding: BINDING, anchor: "latest", deadlineAt: far() });
    expect(result).toEqual({ kind: "assumption_broken", break: { cause: "implementation_mismatch", block: { number: parent.number, hash: parent.hash }, observedImplementation: OTHER } });
  });

  it("取り込みの block で実装が違えば X", async () => {
    const chain = new StubChain();
    chain.mineMany(5);
    const tx = authorizationTx({ label: "incl-impl", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE });
    const inclusion = chain.mine({ txs: [tx], implementation: OTHER });
    chain.mineMany(25, () => ({ implementation: STUB_IMPLEMENTATION }));
    const result = await readerFor(new ChainRpcStub(chain)).observeTransaction({ transaction: tx.hash, binding: BINDING, anchor: "latest", deadlineAt: far() });
    expect(result).toEqual({ kind: "assumption_broken", break: { cause: "implementation_mismatch", block: { number: inclusion.number, hash: inclusion.hash }, observedImplementation: OTHER } });
  });

  it("同じ block の中で変えて戻す: slot は承認した値のままでも、取り込みの block の Upgraded の log で X", async () => {
    const chain = new StubChain();
    chain.mineMany(5);
    const tx = authorizationTx({ label: "flip", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE });
    const flip: StubTx = { hash: hashOf("tx:flip-back"), status: "0x1", logs: [upgradedLog(OTHER), upgradedLog(STUB_IMPLEMENTATION)] };
    const inclusion = chain.mine({ txs: [flip, tx] });
    chain.mineMany(25);
    const stub = new ChainRpcStub(chain);
    const result = await readerFor(stub).observeTransaction({ transaction: tx.hash, binding: BINDING, anchor: "latest", deadlineAt: far() });
    expect(result).toEqual({ kind: "assumption_broken", break: { cause: "upgraded_log", block: { number: inclusion.number, hash: inclusion.hash }, observedImplementation: OTHER } });
    expect(stub.calls.some((c) => c.method === "eth_getLogs" && (c.params as { blockHash?: string }[])[0]?.blockHash === inclusion.hash)).toBe(true);
  });

  it("確かめた Upgraded の log は、引数が読めなくても X（見た実装は持たない）", async () => {
    const chain = new StubChain();
    chain.mineMany(5);
    const tx = authorizationTx({ label: "flip-bad", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE });
    const inclusion = chain.mine({ txs: [{ hash: hashOf("tx:bad-upgrade"), status: "0x1", logs: [{ ...upgradedLog(OTHER), data: "0x1234" }] }, tx] });
    chain.mineMany(25);
    const result = await readerFor(new ChainRpcStub(chain)).observeTransaction({ transaction: tx.hash, binding: BINDING, anchor: "latest", deadlineAt: far() });
    expect(result).toEqual({ kind: "assumption_broken", break: { cause: "upgraded_log", block: { number: inclusion.number, hash: inclusion.hash } } });
  });

  it("R-c 3 upgraded provenance: 別の block の removed の Upgraded を混ぜても X にしない（「まだ」）", async () => {
    const setup = honest();
    const { block } = inclusionOf(setup);
    const injected = { address: STUB_PROXY, topics: [UPGRADED_TOPIC], data: wordOfAddress(OTHER), blockHash: hashOf("block:old"), blockNumber: "0x10", transactionHash: hashOf("tx:old"), transactionIndex: "0x0", logIndex: "0x0", removed: true };
    setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: [injected, ...setup.chain.logsOf(block).filter((l) => l["address"] === STUB_PROXY)] } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c 3 upgraded provenance: block の一覧に無い取引の Upgraded は X にしない", async () => {
    const setup = honest();
    const { block } = inclusionOf(setup);
    const stranger = { address: STUB_PROXY, topics: [UPGRADED_TOPIC], data: wordOfAddress(OTHER), blockHash: block.hash, blockNumber: hexOf(block.number), transactionHash: hashOf("tx:not-in-block"), transactionIndex: "0x2", logIndex: "0x9", removed: false };
    setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: [...setup.chain.logsOf(block).filter((l) => l["address"] === STUB_PROXY), stranger] } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c 3 upgraded provenance: receipt にだけある Upgraded は X にしない（hash に固定した block の log と合わない）", async () => {
    const tx = txWith("receipt-only-upgrade", [usedLog(PAYER, NONCE), transferLog(PAYER, PAY_TO, VALUE), upgradedLog(OTHER)]);
    const setup = honest({ tx });
    const { block } = inclusionOf(setup);
    setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: setup.chain.logsOf(block).filter((l) => l["address"] === STUB_PROXY && (l["topics"] as string[])[0] !== UPGRADED_TOPIC) } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("slot の値がアドレスとして読めない: 2 回とも同じ値なら X（implementation_malformed）", async () => {
    for (const word of [`0x01${"0".repeat(62)}`, "0x1234", `0x${"0".repeat(65)}`]) {
      const setup = honest();
      setup.stub.override((call) => (call.method === "eth_getStorageAt" ? { result: word } : undefined));
      expect(await observe(setup)).toMatchObject({ kind: "assumption_broken", break: { cause: "implementation_malformed" } });
      expect(setup.stub.methods().filter((m) => m === "eth_getStorageAt").length).toBe(2);
    }
  });

  it("slot の値がアドレスとして読めない: 2 回目が違う値なら食い違い（「まだ」）", async () => {
    const setup = honest();
    let n = 0;
    setup.stub.override((call) => (call.method === "eth_getStorageAt" ? { result: (n += 1) === 1 ? `0x01${"0".repeat(62)}` : wordOfAddress(STUB_IMPLEMENTATION) } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("slot の答えが文字列でなければ「まだ」", async () => {
    for (const result of [null, 7, { slot: 1 }]) {
      const setup = honest();
      setup.stub.override((call) => (call.method === "eth_getStorageAt" ? { result } : undefined));
      expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "malformed_response" });
    }
  });

  it("slot の読み取りの失敗・時間切れは X ではなく「まだ」", async () => {
    const setup = honest({ config: { rpcTimeoutMs: 30 } });
    setup.stub.override((call) => (call.method === "eth_getStorageAt" ? { error: { code: -32000, message: "missing trie node" } } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "rpc_error" });
    setup.stub.overrides.length = 0;
    setup.stub.override((call) => (call.method === "eth_getStorageAt" ? { hang: true } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "rpc_timeout" });
  });

  it("状態を持たない node（古い block の状態）は「まだ」", async () => {
    const setup = honest();
    setup.chain.stateFrom = setup.chain.head().number;
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "rpc_error" });
  });

  it("authorizationState だけの読み取りでも anchor の実装を確かめる", async () => {
    const setup = honest();
    setup.chain.mine({ implementation: OTHER });
    setup.chain.tags.finalized = setup.chain.head().number;
    expect(await setup.reader.readAuthorizationState({ binding: BINDING, anchor: "finalized", deadlineAt: far() })).toMatchObject({ kind: "assumption_broken", break: { cause: "implementation_mismatch" } });
  });

  it("確定した anchor での実装の確かめ（停止の解除の前）: 承認した値なら観測、違えば X", async () => {
    const setup = honest();
    const result = await setup.reader.readImplementation({ anchor: "finalized", deadlineAt: far() });
    expect(result).toMatchObject({ kind: "observed", implementationVerified: true, anchor: { kind: "finalized", number: setup.chain.tags.finalized }, freshHead: { kind: "latest" } });
    setup.chain.mine({ implementation: OTHER });
    setup.chain.tags.finalized = setup.chain.head().number;
    expect(await setup.reader.readImplementation({ anchor: "finalized", deadlineAt: far() })).toMatchObject({ kind: "assumption_broken", break: { cause: "implementation_mismatch" } });
  });
});

describe("§2.2 finalized の anchor と遠い祖先（見届け・返金の読み取り）", () => {
  it("finalized の anchor には時計の差の許容を掛けず、別に読んだ latest の新しさで確かめる", async () => {
    const setup = honest({ after: 80 });
    setup.chain.tags.finalized = setup.chain.head().number - 50n;
    const result = observed(await observe(setup, "finalized"));
    expect(result.anchor).toMatchObject({ kind: "finalized", number: setup.chain.head().number - 50n });
    expect(result.freshHead).toMatchObject({ kind: "latest", number: setup.chain.head().number });
    expect(result.depthSufficient).toBe(true);
    const stale = readerFor(setup.stub, {}, { wallOffsetSeconds: 100 });
    expect(await stale.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "finalized", deadlineAt: far() })).toEqual({ kind: "not_yet", reason: "stale_head" });
  });

  it("固定（pin）: 観測と探索の anchor は固定した確定の block（finalized の札が進んでも同じ）。latest の祖先でない固定は「まだ」・探索は不完全", async () => {
    const setup = honest({ after: 80 });
    const pinned = setup.chain.at(setup.chain.head().number - 50n)!;
    const pin = { number: pinned.number, hash: pinned.hash };
    setup.chain.tags.finalized = setup.chain.head().number - 10n;
    const result = observed(await setup.reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "finalized", deadlineAt: far(), pin }));
    expect(result.anchor).toMatchObject({ kind: "finalized", number: pinned.number, hash: pinned.hash });
    const search = await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far(), pin });
    expect(search).toMatchObject({ complete: true, toBlock: pinned.number, anchor: { kind: "finalized", number: pinned.number, hash: pinned.hash } });
    // 状態の読み取りも固定できる（返金の送信の側が、受信の側の anchor で読む）。
    expect(await setup.reader.readAuthorizationState({ binding: BINDING, anchor: "finalized", deadlineAt: far(), pin })).toMatchObject({ kind: "observed", anchor: { kind: "finalized", number: pinned.number, hash: pinned.hash } });
    // 見届けの幅（`window: "witness"`）は、固定がある時だけ受ける（呼ぶ側の誤りは投げる）。知らない値も投げる。
    await expect(setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far(), window: "witness" })).rejects.toThrow(RangeError);
    await expect(setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far(), pin, window: "wide" as never })).rejects.toThrow(RangeError);
    // 同じ高さの別の hash（正規の列に無い block）を固定にした: 読めない・祖先でない → 「まだ」。探索は不完全。
    const forged = { number: pinned.number, hash: hashOf("not canonical") };
    expect((await setup.reader.readAuthorizationState({ binding: BINDING, anchor: "finalized", deadlineAt: far(), pin: forged })).kind).toBe("not_yet");
    await expect(setup.reader.readAuthorizationState({ binding: BINDING, anchor: "latest", deadlineAt: far(), pin })).rejects.toThrow(RangeError);
    // 正規の列にあるが、まだ確定していない block（今の finalized より上）を固定にした: latest の祖先でも「まだ」。
    const unfinalized = setup.chain.at(setup.chain.head().number - 5n)!;
    const early = { number: unfinalized.number, hash: unfinalized.hash };
    expect((await setup.reader.readAuthorizationState({ binding: BINDING, anchor: "finalized", deadlineAt: far(), pin: early })).kind).toBe("not_yet");
    expect((await setup.reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "finalized", deadlineAt: far(), pin: early })).kind).toBe("not_yet");
    expect((await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far(), pin: early })).complete).toBe(false);
    expect((await setup.reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "finalized", deadlineAt: far(), pin: forged })).kind).toBe("not_yet");
    expect((await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far(), pin: forged })).complete).toBe(false);
    // 固定は finalized の anchor でだけ受ける。
    await expect(setup.reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "latest", deadlineAt: far(), pin })).rejects.toThrow(RangeError);
  });

  it("固定した確定の block の下の、ある高さの正規の block（readCanonicalBlock）。番号の答えが祖先でない・固定より上・偽の固定は「まだ」。receipt の無さは固定の anchor を持つ", async () => {
    const setup = honest({ after: 80 });
    const pinned = setup.chain.at(setup.chain.head().number - 50n)!;
    const pin = { number: pinned.number, hash: pinned.hash };
    const target = setup.chain.at(pinned.number - 30n)!;
    expect(await setup.reader.readCanonicalBlock({ number: target.number, pin, deadlineAt: far() })).toEqual({
      kind: "observed",
      anchor: { kind: "finalized", number: pinned.number, hash: pinned.hash, parentHash: pinned.parentHash, timestamp: pinned.timestamp },
      block: { number: target.number, hash: target.hash },
    });
    // 番号で読んだ block が、固定した block の祖先でない（node が別の列を答える）→ 「まだ」。
    setup.stub.override((call) => (call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === `0x${target.number.toString(16)}` ? { result: { ...setup.chain.blockJson(target), hash: hashOf("other branch") } } : undefined));
    expect((await setup.reader.readCanonicalBlock({ number: target.number, pin, deadlineAt: far() })).kind).toBe("not_yet");
    setup.stub.override(() => undefined);
    expect(await setup.reader.readCanonicalBlock({ number: pinned.number + 1n, pin, deadlineAt: far() })).toEqual({ kind: "not_yet", reason: "not_included_by_anchor" });
    expect((await setup.reader.readCanonicalBlock({ number: target.number, pin: { number: pinned.number, hash: hashOf("forged pin") }, deadlineAt: far() })).kind).toBe("not_yet");
    // 固定した観測の receipt の無さは、固定した block を anchor に持つ。
    expect(await setup.reader.observeTransaction({ transaction: hashOf("tx:absent"), binding: BINDING, anchor: "finalized", deadlineAt: far(), pin })).toEqual({
      kind: "not_yet",
      reason: "receipt_absent",
      anchor: { kind: "finalized", number: pinned.number, hash: pinned.hash, parentHash: pinned.parentHash, timestamp: pinned.timestamp },
    });
  });

  it("finalized が latest より新しいと答える node は「まだ」（reads_disagree）", async () => {
    const setup = honest();
    const head = setup.chain.head();
    setup.stub.override((call) => (call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "latest" ? { result: setup.chain.blockJson(setup.chain.at(head.number - 20n)!) } : undefined));
    expect(await setup.reader.readAnchor("finalized", far())).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c 4 same height: finalized と latest が同じ高さで違う hash なら「まだ」", async () => {
    const setup = honest();
    const head = setup.chain.head();
    setup.stub.override((call) => ((call.params as unknown[])[0] === "finalized" ? { result: { ...setup.chain.blockJson(head), hash: hashOf("fork at head") } } : undefined));
    expect(await setup.reader.readAnchor("finalized", far())).toEqual({ kind: "not_yet", reason: "reads_disagree" });
    expect(await observe(setup, "finalized")).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c 4 parent: latest の親が finalized でない（1 つ下の高さ）", async () => {
    const setup = honest();
    const head = setup.chain.head();
    const below = setup.chain.at(head.number - 1n)!;
    setup.stub.override((call) => ((call.params as unknown[])[0] === "finalized" ? { result: { ...setup.chain.blockJson(below), hash: hashOf("not the parent") } } : undefined));
    expect(await setup.reader.readAnchor("finalized", far())).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c 4 far fork: 遠い finalized が latest の祖先でない（履歴の contract で落ちる）", async () => {
    const setup = honest({ after: 3000 });
    const fork = setup.chain.clone("finalized-fork");
    const height = setup.chain.head().number - 2000n;
    fork.reorg(height - 1n, () => ({ salt: "ff" }), 2);
    const forged = fork.at(height)!;
    setup.stub.override((call) => ((call.params as unknown[])[0] === "finalized" ? { result: fork.blockJson(forged) } : undefined));
    expect(await setup.reader.readAnchor("finalized", far())).toEqual({ kind: "not_yet", reason: "reads_disagree" });
    expect(setup.stub.calls.some(isHistoryCall)).toBe(true);
  });

  it("finalized で読む状態は latest と違いうる（finalized の後に使われた nonce は finalized では未使用）", async () => {
    const setup = honest();
    const later = authorizationTx({ label: "after-finalized", from: PAYER, to: PAY_TO, value: VALUE, nonce: OTHER_NONCE });
    setup.chain.mine({ txs: [later] });
    expect(await setup.reader.readAuthorizationState({ binding: { from: PAYER, nonce: OTHER_NONCE }, anchor: "finalized", deadlineAt: far() })).toMatchObject({ kind: "observed", used: false });
    expect(await setup.reader.readAuthorizationState({ binding: { from: PAYER, nonce: OTHER_NONCE }, anchor: "latest", deadlineAt: far() })).toMatchObject({ kind: "observed", used: true });
  });

  it("finalized より新しい取り込みは「まだ」（not_included_by_anchor）", async () => {
    expect(await observe(honest({ before: 20, after: 3 }), "finalized")).toEqual({ kind: "not_yet", reason: "not_included_by_anchor" });
  });

  it("探索の範囲の外の確定した取引を運用者が示す: 遠い取り込みは履歴の contract を anchor の hash に固定して確かめる", async () => {
    const setup = honest({ after: 3000 });
    const result = observed(await observe(setup, "finalized"));
    expect(result.ancestry).toBe("history_contract");
    const history = setup.stub.calls.filter(isHistoryCall);
    expect(history.length).toBe(1);
    expect((history[0]!.params as unknown[])[1]).toEqual({ blockHash: result.anchor.hash, requireCanonical: true });
    // parentHash は近い分（finalized → latest の 10 段）と、取り込みの block の 1 回だけ（3,000 段を辿らない）。
    expect(setup.stub.calls.filter((c) => c.method === "eth_getBlockByHash").length).toBe(11);
  });

  describe("辿る深さの上限が確認の深さより小さい時（本番の値 4。P-T13b の 3b）", () => {
    const walked = (setup: Setup): number => setup.stub.calls.filter((c) => c.method === "eth_getBlockByHash").length;

    it("本番の値は、辿る深さ 4・確認 20・見届けの幅 12,000", () => {
      expect([PRODUCTION_CONFIG.maxAncestryBlocks, PRODUCTION_CONFIG.confirmations, PRODUCTION_CONFIG.witnessLogWindowBlocks, PRODUCTION_CONFIG.logWindowBlocks]).toEqual([4, 20, 12_000, 2_000]);
    });

    it("境: anchor − 取り込み = 4 は親を辿り、5 は履歴の contract（anchor の hash に固定した 1 回）", async () => {
      const near = honest({ after: 4, config: PRODUCTION_CONFIG });
      expect(observed(await observe(near)).ancestry).toBe("parent_hash_walk");
      expect(near.stub.calls.filter(isHistoryCall).length).toBe(0);
      const far5 = honest({ after: 5, config: PRODUCTION_CONFIG });
      const result = observed(await observe(far5));
      expect(result.ancestry).toBe("history_contract");
      const history = far5.stub.calls.filter(isHistoryCall);
      expect(history.length).toBe(1);
      expect((history[0]!.params as unknown[])[1]).toEqual({ blockHash: result.anchor.hash, requireCanonical: true });
    });

    it("確認の深さ（20）を越えた取り込み: 親を 1 つずつ辿らない（block の読み取りの数が、深さに比例しない）", async () => {
      const deep = honest({ after: 25, config: PRODUCTION_CONFIG });
      const result = observed(await observe(deep));
      expect(result.ancestry).toBe("history_contract");
      expect([result.depth, result.depthSufficient]).toEqual([26n, true]);
      const walkedDeep = walked(deep);
      const deeper = honest({ after: 60, config: PRODUCTION_CONFIG });
      expect(observed(await observe(deeper)).ancestry).toBe("history_contract");
      // 深さ 26 と 61 で、block の読み取りの数は同じ（辿っていない）。
      expect(walked(deeper)).toBe(walkedDeep);
      // 同じ深さを、親を辿る設定で読むと、深さの分だけ多い。
      const byWalk = honest({ after: 25 });
      expect(observed(await observe(byWalk)).ancestry).toBe("parent_hash_walk");
      expect(walked(byWalk) - walkedDeep).toBeGreaterThanOrEqual(20);
      expectHashPinned(deep.stub);
    });

    it("履歴の contract の答えが取り込みの block の hash と違えば、受け入れない（「まだ」: ancestry_mismatch）", async () => {
      const setup = honest({ after: 25, config: PRODUCTION_CONFIG });
      setup.stub.overrides.unshift((call) => (isHistoryCall(call) ? { result: hashOf("forged-ancestor") } : undefined));
      expect(await observe(setup)).toMatchObject({ kind: "not_yet", reason: "ancestry_mismatch" });
    });

    it("履歴の contract の答えが 0・語でない・error なら、受け入れない（「まだ」）", async () => {
      for (const answer of [{ result: `0x${"0".repeat(64)}` }, { result: "0x1234" }, { error: { code: -32000, message: "no state" } }]) {
        const setup = honest({ after: 25, config: PRODUCTION_CONFIG });
        setup.stub.overrides.unshift((call) => (isHistoryCall(call) ? answer : undefined));
        expect((await observe(setup)).kind).toBe("not_yet");
      }
    });

    it("ちょうど確認の深さ（anchor − 取り込み = 19、深さ 20）: 履歴の道で、深さは足りる。1 つ浅ければ足りない", async () => {
      const exact = observed(await observe(honest({ after: 19, config: PRODUCTION_CONFIG })));
      expect([exact.ancestry, exact.depth, exact.depthSufficient]).toEqual(["history_contract", 20n, true]);
      const shallow = observed(await observe(honest({ after: 18, config: PRODUCTION_CONFIG })));
      expect([shallow.ancestry, shallow.depth, shallow.depthSufficient]).toEqual(["history_contract", 19n, false]);
    });

    it("finalized が latest の 10 block 下: finalized が latest の祖先であることも履歴の道で確かめる。履歴の答えが違えば「まだ」", async () => {
      const good = honest({ after: 25, config: PRODUCTION_CONFIG });
      expect((await good.reader.readAnchor("finalized", far())).kind).toBe("anchor");
      expect(good.stub.calls.filter(isHistoryCall).length).toBe(1);
      const bad = honest({ after: 25, config: PRODUCTION_CONFIG });
      bad.stub.overrides.unshift((call) => (isHistoryCall(call) ? { result: hashOf("not-finalized") } : undefined));
      expect((await bad.reader.readAnchor("finalized", far())).kind).toBe("not_yet");
      expect((await observe(bad, "finalized")).kind).toBe("not_yet");
    });

    it("履歴の道で祖先を確かめた後に latest が置き換わっていたら、受け入れない（anchor の読み直し）", async () => {
      const setup = honest({ after: 25, config: PRODUCTION_CONFIG });
      let historySeen = false;
      setup.stub.overrides.unshift((call) => {
        if (isHistoryCall(call)) historySeen = true;
        // 履歴の読み取りの後の、番号での読み直しに、同じ高さの別の block を返す。
        if (historySeen && call.method === "eth_getBlockByNumber" && typeof (call.params as unknown[])[0] === "string" && /^0x[0-9a-f]+$/.test((call.params as string[])[0]!)) {
          return { result: { ...setup.chain.blockJson(setup.chain.head()), hash: hashOf("replaced-head") } };
        }
        return undefined;
      });
      expect((await observe(setup)).kind).toBe("not_yet");
    });

    it("readCanonicalBlock（固定の下の正規の block）: 距離 5 は履歴の道。答えの hash・高さが合わなければ「まだ」", async () => {
      const setup = honest({ after: 40, config: PRODUCTION_CONFIG });
      const finalized = setup.chain.at(setup.chain.tags.finalized as bigint)!;
      const pin = { number: finalized.number, hash: finalized.hash };
      const target = setup.chain.at(pin.number - 5n)!;
      expect(await setup.reader.readCanonicalBlock({ number: target.number, pin, deadlineAt: far() })).toMatchObject({ kind: "observed", block: { number: target.number, hash: target.hash } });
      const other = setup.chain.at(pin.number - 6n)!;
      const wrongHeight = honest({ after: 40, config: PRODUCTION_CONFIG });
      wrongHeight.stub.overrides.unshift((call) => (call.method === "eth_getBlockByHash" && (call.params as unknown[])[0] === target.hash ? { result: wrongHeight.chain.blockJson(wrongHeight.chain.at(other.number)!) } : undefined));
      const wf = wrongHeight.chain.at(wrongHeight.chain.tags.finalized as bigint)!;
      expect((await wrongHeight.reader.readCanonicalBlock({ number: target.number, pin: { number: wf.number, hash: wf.hash }, deadlineAt: far() })).kind).toBe("not_yet");
    });

    it("ちょうど 8,191 block 前は履歴の読み取り 1 回、8,192 block 前は 2 回（鎖）", async () => {
      const one = honest({ after: 8_191, config: PRODUCTION_CONFIG });
      expect(observed(await observe(one)).ancestry).toBe("history_contract");
      expect(one.stub.calls.filter(isHistoryCall).length).toBe(1);
      const two = honest({ after: 8_192, config: PRODUCTION_CONFIG });
      expect(observed(await observe(two)).ancestry).toBe("history_contract");
      expect(two.stub.calls.filter(isHistoryCall).length).toBe(2);
    });

    it("取引が、その block の一覧のその位置に無ければ、受け入れない（履歴の道でも）", async () => {
      const setup = honest({ after: 25, config: PRODUCTION_CONFIG });
      const { block } = inclusionOf(setup);
      setup.stub.overrides.unshift((call) => {
        if (call.method !== "eth_getBlockByHash" || (call.params as unknown[])[0] !== block.hash) return undefined;
        return { result: { ...setup.chain.blockJson(block), transactions: [hashOf("tx:other"), hashOf("tx:other-2")] } };
      });
      expect((await observe(setup)).kind).toBe("not_yet");
    });
  });

  describe("見届けの探索の幅（固定した探索だけ。P-T13b の 3d）", () => {
    const logCalls = (setup: Setup): { fromBlock: bigint; toBlock: bigint }[] =>
      setup.stub.calls
        .filter((c) => c.method === "eth_getLogs" && typeof (c.params as { fromBlock?: unknown }[])[0]?.fromBlock === "string")
        .map((c) => {
          const filter = (c.params as { fromBlock: string; toBlock: string }[])[0]!;
          return { fromBlock: BigInt(filter.fromBlock), toBlock: BigInt(filter.toBlock) };
        });
    const pinOf = (setup: Setup): { number: bigint; hash: string } => {
      const block = setup.chain.at(setup.chain.tags.finalized as bigint)!;
      return { number: block.number, hash: block.hash };
    };

    it("幅 12,000: 2,000 block より古い取り込みを、見届けの幅では見つけ、決済の幅（同じ固定）では範囲の外", async () => {
      const setup = honest({ after: 5_000, config: PRODUCTION_CONFIG });
      const pin = pinOf(setup);
      const { block } = inclusionOf(setup);
      const narrow = await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far(), pin });
      expect(narrow).toMatchObject({ complete: true, toBlock: pin.number, fromBlock: pin.number - 2_000n, hints: [] });
      setup.stub.calls.length = 0;
      const wide = await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far(), pin, window: "witness" });
      expect(wide).toMatchObject({ complete: true, toBlock: pin.number, fromBlock: pin.number - 12_000n, anchor: { kind: "finalized", number: pin.number, hash: pin.hash } });
      if (!wide.complete) throw new Error("unreachable");
      expect(wide.hints.map((hint) => [hint.transaction, hint.blockNumber])).toEqual([[setup.tx.hash, block.number]]);
      // 1 回の要求は 500 block まで・番号の小さい順・切れ目なし。
      const calls = logCalls(setup);
      expect(calls[0]!.fromBlock).toBe(pin.number - 12_000n);
      expect(calls.length).toBe(25);
      for (const [i, call] of calls.entries()) {
        expect(call.toBlock - call.fromBlock).toBeLessThanOrEqual(499n);
        if (i > 0) expect(call.fromBlock).toBe(calls[i - 1]!.toBlock + 1n);
      }
      expect(calls.at(-1)!.toBlock).toBe(pin.number);
    });

    it("幅はちょうど 12,000 block（頭 − 12,000 から。25 回の要求）。それより古い取り込みは、見届けの幅でも範囲の外", async () => {
      const setup = honest({ after: 12_100, config: PRODUCTION_CONFIG });
      const pin = pinOf(setup);
      const wide = await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far(), pin, window: "witness" });
      expect(wide).toMatchObject({ complete: true, toBlock: pin.number, fromBlock: pin.number - 12_000n, hints: [] });
      expect(logCalls(setup).length).toBe(25);
    });

    it("途中の 1 回が断られれば、探索は不完全（見つけた分を完全と言わない）。期限が尽きれば budget_exhausted", async () => {
      const setup = honest({ after: 5_000, config: PRODUCTION_CONFIG });
      const pin = pinOf(setup);
      let seen = 0;
      setup.stub.overrides.unshift((call) => {
        if (call.method !== "eth_getLogs" || typeof (call.params as { fromBlock?: unknown }[])[0]?.fromBlock !== "string") return undefined;
        seen += 1;
        return seen === 7 ? { error: { code: -32005, message: "limit" } } : undefined;
      });
      expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far(), pin, window: "witness" })).toMatchObject({ complete: false, reason: "range_refused" });
      const late = honest({ after: 5_000, config: PRODUCTION_CONFIG });
      expect(await late.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: performance.now() - 1, pin: pinOf(late), window: "witness" })).toMatchObject({ complete: false });
    });

    it("設定の検査: 見届けの幅は、決済の幅以上の正の整数", () => {
      const stub = new ChainRpcStub(new StubChain());
      expect(() => readerFor(stub, { ...PRODUCTION_CONFIG, witnessLogWindowBlocks: 1_999 })).toThrow(RangeError);
      expect(() => readerFor(stub, { ...PRODUCTION_CONFIG, witnessLogWindowBlocks: 0 })).toThrow(RangeError);
      expect(() => readerFor(stub, { ...PRODUCTION_CONFIG, witnessLogWindowBlocks: 2_000 })).not.toThrow();
      // 設定の読み込みと同じ上限: 辿る深さは 64 まで、見届けの探索は 32 回まで。
      expect(() => readerFor(stub, { ...PRODUCTION_CONFIG, maxAncestryBlocks: 65 })).toThrow(RangeError);
      expect(() => readerFor(stub, { ...PRODUCTION_CONFIG, maxAncestryBlocks: 64 })).not.toThrow();
      expect(() => readerFor(stub, { ...PRODUCTION_CONFIG, witnessLogWindowBlocks: 16_000 })).toThrow(RangeError);
      expect(() => readerFor(stub, { ...PRODUCTION_CONFIG, witnessLogWindowBlocks: 15_999 })).not.toThrow();
    });

    it("探索の途中で期限が尽きる（25 回目の前）→ 不完全（budget_exhausted）。途中までの結果を完全と言わない", async () => {
      let now = 0;
      const setup = honest({ after: 5_000, config: PRODUCTION_CONFIG, reader: { now: () => now } });
      const pin = pinOf(setup);
      let seen = 0;
      setup.stub.overrides.unshift((call) => {
        if (call.method !== "eth_getLogs" || typeof (call.params as { fromBlock?: unknown }[])[0]?.fromBlock !== "string") return undefined;
        seen += 1;
        // 24 回目の答えの後に、期限を過ぎる。
        if (seen === 24) now = 40_000;
        return undefined;
      });
      const result = await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: 30_000, pin, window: "witness" });
      expect(result).toMatchObject({ complete: false, reason: "budget_exhausted" });
      expect(seen).toBe(24);
    });

    it("1 回の要求の期限は、残りが 5 秒より長ければ 5 秒（答えない node で、5 秒より前には切れない）", async () => {
      const setup = honest({ config: PRODUCTION_CONFIG });
      setup.stub.overrides.unshift(() => ({ hang: true }));
      const started = performance.now();
      const pending = setup.reader.readAnchor("latest", performance.now() + 60_000);
      const early = await Promise.race([pending.then(() => "done"), new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 1_500))]);
      expect(early).toBe("waiting");
      expect((await pending).kind).toBe("not_yet");
      const elapsed = performance.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(4_900);
      expect(elapsed).toBeLessThan(8_000);
    }, 15_000);

    it("取り込みの block の読み取りが上限（2 MiB）を越える時: 受け入れの証拠にならない（何度読んでも「まだ」: response_too_large）", async () => {
      const setup = honest({ after: 25, config: PRODUCTION_CONFIG });
      const { block } = inclusionOf(setup);
      setup.stub.decorate = (call, result) => {
        const filter = (call.params as { blockHash?: unknown }[])[0];
        if (call.method !== "eth_getLogs" || filter?.blockHash !== block.hash) return result;
        // 形は正しいが、上限を越える大きさの答え（余計な欄で膨らませる）。
        return (result as Record<string, unknown>[]).map((log) => ({ ...log, padding: "f".repeat(1_200_000) }));
      };
      for (let round = 0; round < 2; round += 1) expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "response_too_large" });
    });
  });

  it("8,191 block より遠い祖先は、確かめた block から履歴の読み取りを鎖にして辿る", async () => {
    const setup = honest({ after: 9000 });
    const result = observed(await observe(setup, "latest"));
    expect(result.ancestry).toBe("history_contract");
    const history = setup.stub.calls.filter(isHistoryCall);
    expect(history.length).toBe(2);
    const hop = setup.chain.at(setup.chain.head().number - 8191n)!;
    expect((history[1]!.params as unknown[])[1]).toEqual({ blockHash: hop.hash, requireCanonical: true });
  });

  it("履歴を辿る段の上限を越えれば「まだ」（ancestry_unreachable）", async () => {
    const setup = honest({ after: 9000, reader: { maxHistoryHops: 0 } });
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "ancestry_unreachable" });
  });

  it("continuation: 段の上限を越えた finalized の観測は途中の点を返し、次の呼び出しがそこから続ける（偽の点は受けない）", async () => {
    const setup = honest({ after: 17_000, reader: { maxHistoryHops: 1 } });
    const first = await observe(setup, "finalized");
    expect(first).toMatchObject({ kind: "not_yet", reason: "ancestry_unreachable", progress: { kind: "verified_ancestor" } });
    const progress = (first as { progress: VerifiedAncestor }).progress;
    expect(setup.chain.at(progress.number)!.hash).toBe(progress.hash);
    const second = await setup.reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "finalized", deadlineAt: far(), resumeFrom: progress });
    expect(observed(second).ancestry).toBe("history_contract");
    // 呼ぶ側が作った点（中身が同じでも）は受けない。latest の anchor では受けない。
    const forged: VerifiedAncestor = { kind: "verified_ancestor", number: progress.number, hash: progress.hash, anchor: progress.anchor };
    expect(await setup.reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "finalized", deadlineAt: far(), resumeFrom: forged })).toEqual({ kind: "not_yet", reason: "ancestry_unreachable" });
    await expect(setup.reader.observeTransaction({ transaction: setup.tx.hash, anchor: "latest", deadlineAt: far(), resumeFrom: progress })).rejects.toThrow(RangeError);
  });

  it("履歴の contract が別の hash を返せば祖先でない（ancestry_mismatch）", async () => {
    const setup = honest({ after: 3000 });
    setup.stub.override((call) => (isHistoryCall(call) ? { result: hashOf("forged ancestor") } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "ancestry_mismatch" });
  });

  it("使われずに期限が切れた支払い: finalized で authorizationState が偽", async () => {
    const setup = honest();
    expect(await setup.reader.readAuthorizationState({ binding: { from: PAYER, nonce: OTHER_NONCE }, anchor: "finalized", deadlineAt: far() })).toMatchObject({ kind: "observed", used: false, anchor: { kind: "finalized" } });
  });
});

describe("§2.3 載り直しの探索（探す検索。結果は手がかりだけ）", () => {
  const moved = (): Setup => honest({ before: 100, after: 1500 });
  const inRange = (call: { params: unknown }, number: bigint): boolean => {
    const range = (call.params as { fromBlock: string; toBlock: string }[])[0]!;
    return BigInt(range.fromBlock) <= number && number <= BigInt(range.toBlock);
  };

  it("完全な探索: 窓を chunk ごとに番号の小さい順に読み、手がかりを返す（手がかりは観測でない）", async () => {
    const setup = moved();
    const result = await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() });
    if (!result.complete) throw new Error(JSON.stringify(result));
    const { block } = inclusionOf(setup);
    expect(result.hints).toEqual([{ kind: "hint", event: "used", transaction: setup.tx.hash, blockNumber: block.number, blockHash: block.hash, logIndex: 2 }]);
    const ranges = setup.stub.calls.filter((c) => c.method === "eth_getLogs").map((c) => (c.params as { fromBlock: string; toBlock: string }[])[0]!);
    const head = setup.chain.head().number;
    expect(BigInt(ranges[0]!.fromBlock)).toBe(head - 2000n);
    expect(BigInt(ranges[ranges.length - 1]!.toBlock)).toBe(head);
    for (let i = 1; i < ranges.length; i += 1) expect(BigInt(ranges[i]!.fromBlock)).toBe(BigInt(ranges[i - 1]!.toBlock) + 1n);
    for (const range of ranges) expect(BigInt(range.toBlock) - BigInt(range.fromBlock) + 1n <= 500n).toBe(true);
    expect(observed(await setup.reader.observeTransaction({ transaction: result.hints[0]!.transaction, binding: BINDING, anchor: "latest", deadlineAt: far() })).matched?.uses.length).toBe(1);
  });

  it("silent omission: 形の正しい答えが黙って log を落とすと、探索は完全に見える（RPC を信じる前提。手がかりは無い）", async () => {
    const setup = moved();
    setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: [] } : undefined));
    expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: true, hints: [] });
  });

  it("探索の拒否: どれかの範囲が error なら不完全", async () => {
    const setup = moved();
    setup.stub.logRangeLimit = 100;
    expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "range_refused" });
  });

  it("打ち切り: 結果が多すぎるという error、途中で切れた応答は不完全", async () => {
    const tooMany = moved();
    let n = 0;
    tooMany.stub.override((call) => (call.method === "eth_getLogs" && (n += 1) === 3 ? { error: { code: -32005, message: "query returned more than 10000 results" } } : undefined));
    expect(await tooMany.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "range_refused" });
    const cut = moved();
    cut.stub.override((call) => (call.method === "eth_getLogs" ? { raw: '{"jsonrpc":"2.0","id":5,"result":[{"address":' } : undefined));
    expect(await cut.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "malformed_response" });
  });

  it("重複: 同じ (blockHash, logIndex) で全ての欄が同じなら 1 つにまとめる", async () => {
    const setup = moved();
    const { block } = inclusionOf(setup);
    const log = ownLogs(setup)[0]!;
    setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: inRange(call, block.number) ? [log, log] : [] } : undefined));
    const merged = await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() });
    expect(merged).toMatchObject({ complete: true, hints: [{ transaction: setup.tx.hash }] });
    expect(merged.hints.length).toBe(1);
  });

  it("重複の食い違い: 同じ位置で取引の hash・取引の位置が違えば食い違い", async () => {
    for (const patch of [{ transactionHash: hashOf("tx:other") }, { transactionIndex: "0x5" }]) {
      const setup = moved();
      const { block } = inclusionOf(setup);
      const log = ownLogs(setup)[0]!;
      setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: inRange(call, block.number) ? [log, { ...log, ...patch }] : [] } : undefined));
      expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "search_disagreement" });
    }
  });

  it("同じ高さに違う block の hash があれば食い違い", async () => {
    const setup = moved();
    const { block } = inclusionOf(setup);
    const log = ownLogs(setup)[0]!;
    setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: inRange(call, block.number) ? [log, { ...log, blockHash: hashOf("sibling"), logIndex: "0x9" }] : [] } : undefined));
    expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "search_disagreement" });
  });

  it("探索で食い違う候補: 別々の取引の手がかりを全て返す（ちょうど 1 つでないことの判断は P-T5a）", async () => {
    const chain = new StubChain();
    chain.mineMany(10);
    const one = authorizationTx({ label: "candidate-1", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE });
    const two: StubTx = { hash: hashOf("tx:candidate-2"), status: "0x1", logs: [canceledLog(PAYER, NONCE)] };
    chain.mine({ txs: [one] });
    chain.mineMany(700);
    chain.mine({ txs: [two] });
    chain.mineMany(30);
    const result = await readerFor(new ChainRpcStub(chain)).searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() });
    expect(result).toMatchObject({ complete: true });
    expect(result.hints.map((h) => [h.event, h.transaction])).toEqual([
      ["used", one.hash],
      ["canceled", two.hash],
    ]);
  });

  it("範囲の外の log は食い違い", async () => {
    const setup = moved();
    const log = ownLogs(setup)[0]!;
    setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: [{ ...log, blockNumber: "0x1" }] } : undefined));
    expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "search_disagreement" });
  });

  it("filter に合わない log（別の nonce・別の払った者）は、範囲の内でも食い違い", async () => {
    for (const topics of [
      [AUTHORIZATION_USED_TOPIC, wordOfAddress(PAYER), OTHER_NONCE],
      [AUTHORIZATION_USED_TOPIC, wordOfAddress(OTHER), NONCE],
    ]) {
      const setup = moved();
      const { block } = inclusionOf(setup);
      const log = ownLogs(setup)[0]!;
      setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: inRange(call, block.number) ? [{ ...log, topics }] : [] } : undefined));
      expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "search_disagreement" });
    }
  });

  it("removed の log は範囲の内でも食い違い", async () => {
    const setup = moved();
    const { block } = inclusionOf(setup);
    const log = ownLogs(setup)[0]!;
    setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: inRange(call, block.number) ? [{ ...log, removed: true }] : [] } : undefined));
    expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "search_disagreement" });
  });

  it("探索の間に anchor が正規でなくなれば不完全（anchor_moved）", async () => {
    const setup = moved();
    let ranges = 0;
    setup.stub.override((call) => {
      if (call.method === "eth_getLogs") ranges += 1;
      if (call.method === "eth_getLogs" && ranges === 5) setup.chain.reorg(setup.chain.head().number - 2n, () => ({}), 3);
      return undefined;
    });
    expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "anchor_moved" });
  });

  it("読み直した anchor の番号が違えば不完全（hash が同じでも）", async () => {
    const setup = moved();
    setup.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] !== "latest" ? { result: { ...setup.chain.blockJson(setup.chain.head()), number: hexOf(setup.chain.head().number + 1n) } } : undefined,
    );
    expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "anchor_moved" });
  });

  it("手がかりの上限: ちょうど上限なら完全、越えれば不完全で上限の数だけ返す", async () => {
    const build = (count: number) => {
      const chain = new StubChain();
      chain.mineMany(10);
      for (let i = 0; i < count; i += 1) chain.mine({ txs: [{ hash: hashOf(`tx:many-${count}-${i}`), status: "0x1", logs: [usedLog(PAYER, NONCE)] }] });
      chain.mineMany(10);
      return readerFor(new ChainRpcStub(chain), {}, { maxSearchHints: 2 });
    };
    expect(await build(2).searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: true });
    const over = await build(3).searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() });
    expect(over).toMatchObject({ complete: false, reason: "too_many_hints" });
    expect(over.hints.length).toBe(2);
  });

  it("探索の途中の時間切れ・期限切れは不完全", async () => {
    const hang = honest({ before: 100, after: 1500, config: { rpcTimeoutMs: 30 } });
    hang.stub.override((call) => (call.method === "eth_getLogs" ? { hang: true } : undefined));
    expect(await hang.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "rpc_unavailable" });
    const late = moved();
    late.stub.override((call) => (call.method === "eth_getLogs" ? { delayMs: 40 } : undefined));
    expect(await late.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: performance.now() + 100 })).toMatchObject({ complete: false, reason: "budget_exhausted" });
  });
});

describe("R-c 5 遅れた結果を捨てる（設計 §3）", () => {
  /** 指定の呼び出しの間に単調な時計を進める。 */
  function clocked(setup: Setup, advanceOn: (call: { method: string; params: unknown }) => boolean, by: number, config: Partial<InboundEvidenceConfig> = {}) {
    const clock = { t: 0 };
    let done = false;
    setup.stub.override((call) => {
      if (!done && advanceOn(call)) {
        done = true;
        clock.t += by;
      }
      return undefined;
    });
    return { clock, reader: readerFor(setup.stub, config, { now: () => clock.t }) };
  }

  it("R-c 5 late observation: 最後の状態の読み取りの間に期限を過ぎた観測は使わない", async () => {
    const setup = honest();
    const { reader } = clocked(setup, (c) => c.method === "eth_call", 900);
    expect(await reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "latest", deadlineAt: 500 })).toEqual({ kind: "not_yet", reason: "budget_exhausted" });
  });

  it("R-c 5 late rpc answer: 1 つの RPC の期限の後に届いた答えは、全体の期限の内でも使わない", async () => {
    const setup = honest();
    const { reader } = clocked(setup, (c) => c.method === "eth_getTransactionReceipt", 200, { rpcTimeoutMs: 100 });
    expect(await reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "latest", deadlineAt: 1_000_000 })).toEqual({ kind: "not_yet", reason: "rpc_timeout" });
  });

  it("R-c 5 late X: 遅れて見つけた前提の崩れも使わない", async () => {
    const setup = honest();
    setup.chain.mine({ implementation: OTHER });
    const { reader } = clocked(setup, (c) => c.method === "eth_getStorageAt", 900);
    expect(await reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "latest", deadlineAt: 500 })).toEqual({ kind: "not_yet", reason: "budget_exhausted" });
  });

  it("R-c 5 late startup: 遅れた起動の検査は通らない", async () => {
    const setup = honest();
    const { reader } = clocked(setup, (c) => c.method === "eth_getBlockByHash", 900);
    expect(await reader.startupCheck(500)).toEqual({ ok: false, refusal: "no_answer" });
  });

  it("R-c 5 late search: 遅れた探索は不完全", async () => {
    const setup = honest({ before: 100, after: 1500 });
    const { reader } = clocked(setup, (c) => c.method === "eth_getBlockByNumber" && (c.params as unknown[])[0] !== "latest", 900);
    expect(await reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: 500 })).toMatchObject({ complete: false, reason: "budget_exhausted" });
  });

  it("R-c 5 clock regression: 操作の中で単調な時計が戻った（10,000 → 9,000）→ 使わない（観測は「まだ」、起動の検査は答え無し）。以後も同じ", async () => {
    for (const which of ["observe", "startup"] as const) {
      const setup = honest();
      const clock = { t: 10_000 };
      let done = false;
      setup.stub.override((call) => {
        if (!done && call.method === (which === "observe" ? "eth_call" : "eth_getBlockByHash")) {
          done = true;
          clock.t = 9_000;
        }
        return undefined;
      });
      const reader = readerFor(setup.stub, {}, { now: () => clock.t });
      if (which === "observe") {
        expect((await reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "latest", deadlineAt: 20_000 })).kind).toBe("not_yet");
      } else {
        expect(await reader.startupCheck(20_000)).toEqual({ ok: false, refusal: "no_answer" });
      }
      // 後戻りは固定（再び進んでも、作り直すまで使わない）。
      clock.t = 30_000;
      expect((await reader.readAnchor("latest", 40_000)).kind).toBe("not_yet");
    }
  });

  it("R-c 5 late result does not move the head mark: 遅れた操作の頭は覚えない", async () => {
    const setup = honest();
    const { clock, reader } = clocked(setup, (c) => c.method === "eth_call", 900);
    const head = setup.chain.head();
    expect((await reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "latest", deadlineAt: 500 })).kind).toBe("not_yet");
    // 遅れた操作の頭（head）を覚えていれば、1 つ下の頭は後戻り。覚えていないので受ける。
    const lower = setup.chain.at(head.number - 1n)!;
    setup.stub.override((call) => (call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "latest" ? { result: setup.chain.blockJson(lower) } : undefined));
    expect((await reader.readAnchor("latest", clock.t + 10_000)).kind).toBe("anchor");
  });
});

describe("頭の後戻りの決まり（同時の呼び出し）", () => {
  it("先に始めた観測は、後に始めた観測が先に終わって頭を上げても、自分の anchor で評価される", async () => {
    const setup = honest();
    const oldHead = setup.chain.head();
    let delayed = true;
    setup.stub.override((call) => (delayed && call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "latest" ? { delayMs: 60, then: { result: setup.chain.blockJson(oldHead) } } : undefined));
    const slow = observe(setup);
    await new Promise((resolve) => setTimeout(resolve, 5));
    delayed = false;
    setup.chain.mineMany(3);
    const fast = observed(await observe(setup));
    expect(fast.anchor.number).toBe(oldHead.number + 3n);
    const older = observed(await slow);
    expect(older.anchor.number).toBe(oldHead.number);
    // 新しく始めた操作は、覚えた頭より下の latest を受けない。
    setup.stub.override((call) => (call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "latest" ? { result: setup.chain.blockJson(oldHead) } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "head_regressed" });
  });

  it("呼ぶ側の値は最初の await の前に写し取る（後から書き換えても使う値は変わらない）", async () => {
    const setup = honest();
    const binding = { from: PAYER, nonce: NONCE };
    const request = { transaction: setup.tx.hash, binding, anchor: "latest" as "latest" | "finalized", deadlineAt: far() };
    const pending = setup.reader.observeTransaction(request);
    binding.nonce = OTHER_NONCE;
    request.transaction = hashOf("tx:swapped");
    request.anchor = "finalized";
    const result = observed(await pending);
    expect(result.transaction).toBe(setup.tx.hash);
    expect(result.anchor.kind).toBe("latest");
    expect(result.matched?.uses.length).toBe(1);
    const state = setup.stub.calls.find((c) => c.method === "eth_call")!;
    expect(((state.params as { data: string }[])[0]!.data).endsWith(NONCE.slice(2))).toBe(true);
  });
});

describe("期限・壊れた応答・再試行なし・URL を出さない", () => {
  it("timeouts: 答えない node は rpcTimeoutMs で見捨てる（「まだ」）", async () => {
    const setup = honest({ config: { rpcTimeoutMs: 40 } });
    setup.stub.override((call) => (call.method === "eth_getTransactionReceipt" ? { hang: true } : undefined));
    const started = performance.now();
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "rpc_timeout" });
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("全体の期限（deadlineAt）で 1 つの RPC の期限を縮める（budget_exhausted）。残りが無ければ要求を出さない", async () => {
    const setup = honest();
    setup.stub.override((call) => (call.method === "eth_getTransactionReceipt" ? { hang: true } : undefined));
    const started = performance.now();
    expect(await setup.reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "latest", deadlineAt: performance.now() + 60 })).toEqual({ kind: "not_yet", reason: "budget_exhausted" });
    expect(performance.now() - started).toBeLessThan(2_000);
    const before = setup.stub.calls.length;
    expect(await setup.reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "latest", deadlineAt: performance.now() - 1 })).toEqual({ kind: "not_yet", reason: "budget_exhausted" });
    expect(setup.stub.calls.length).toBe(before);
  });

  it("遅い応答も期限の内なら受ける", async () => {
    const setup = honest({ config: { rpcTimeoutMs: 500 } });
    setup.stub.override((call) => (call.method === "eth_getTransactionReceipt" ? { delayMs: 20 } : undefined));
    expect((await observe(setup)).kind).toBe("observed");
  });

  it("再試行しない: 失敗した読み取りは 1 回だけで「まだ」", async () => {
    const setup = honest();
    setup.stub.override((call) => (call.method === "eth_getTransactionReceipt" ? { error: { code: -32603, message: "internal" } } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "rpc_error" });
    expect(setup.stub.methods().filter((m) => m === "eth_getTransactionReceipt").length).toBe(1);
  });

  it("壊れた JSON-RPC の封筒（JSON でない・別の id・余計な欄・result と error の両方・batch の配列・jsonrpc の版）", async () => {
    const answers = [
      "not json",
      '{"jsonrpc":"2.0","id":999999,"result":"0x2105"}',
      '{"jsonrpc":"2.0","id":1,"result":"0x2105","extra":1}',
      '{"jsonrpc":"2.0","id":1,"result":"0x2105","error":{"code":1,"message":"x"}}',
      '[{"jsonrpc":"2.0","id":1,"result":"0x2105"}]',
      '{"jsonrpc":"1.0","id":1,"result":"0x2105"}',
      '{"jsonrpc":"2.0","id":1}',
      '{"jsonrpc":"2.0","id":1,"error":"boom"}',
    ];
    for (const raw of answers) {
      const setup = honest();
      setup.stub.override((call) => (call.method === "eth_chainId" ? { raw } : undefined));
      expect(await setup.reader.startupCheck(far())).toEqual({ ok: false, refusal: "no_answer" });
    }
  });

  it("応答の大きさの既定の上限は 2 MiB、https の transport の上限は 5 秒・2 MiB（P-T13b の 3e）。1 回の要求の期限は、5 秒と残りの予算の短い方", async () => {
    expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(2 * 1024 * 1024);
    expect(EVIDENCE_HTTPS_LIMITS).toEqual({ deadlineMs: 5_000, maxResponseBytes: 2 * 1024 * 1024 });
    expect(PRODUCTION_CONFIG.rpcTimeoutMs).toBe(5_000);
    // 残りが 5 秒より短い時は、残りで切る（transport に渡る期限 = 中断までの時間）。答えない node で確かめる。
    let now = 0;
    const setup = honest({ reader: { now: () => now } });
    const aborted: number[] = [];
    const reader = new EvmEvidenceReader({
      config: BASE_CONFIG,
      shape: SHAPE,
      now: () => now,
      wallClockMs: () => Number(setup.chain.head().timestamp) * 1000,
      transport: {
        send: (_body, signal) =>
          new Promise<string>((_resolve, reject) => {
            const started = performance.now();
            signal.addEventListener("abort", () => {
              aborted.push(performance.now() - started);
              reject(new Error("aborted"));
            });
          }),
      },
    });
    const started = performance.now();
    const result = await reader.readAnchor("latest", 120);
    expect(result.kind).toBe("not_yet");
    // 5 秒を待たない: 残りの予算（120 ms）で切れている。
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(aborted.length).toBe(1);
    now = 1_000;
    // 期限を過ぎていれば、要求を出さない。
    expect((await reader.readAnchor("latest", 120)).kind).toBe("not_yet");
    expect(aborted.length).toBe(1);
  });

  it("大きすぎる応答は「まだ」（response_too_large）", async () => {
    const setup = honest({ reader: { maxResponseBytes: 600 } });
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "response_too_large" });
  });

  it("transport の失敗の結果と error に RPC の URL が出ない", async () => {
    const setup = honest();
    setup.stub.override(() => ({ fail: true }));
    const result = await observe(setup);
    expect(result).toEqual({ kind: "not_yet", reason: "transport_failed" });
    expect(JSON.stringify(result)).not.toContain("stub-secret");
    const failing = guardedEvidenceRpcTransport({
      url: "https://rpc.example.invalid/v1/SECRET-RPC-KEY-MARKER",
      context: { operation: "inbound_evidence" },
      fetch: async (url) => {
        throw new Error(`connect failed to ${url}`);
      },
    });
    const error = await failing.send("{}", new AbortController().signal).catch((e: unknown) => e as Error);
    expect(String(error)).not.toContain("SECRET-RPC-KEY-MARKER");
    expect(JSON.stringify(error)).not.toContain("SECRET-RPC-KEY-MARKER");
    expect((error as Error).cause).toBeUndefined();
  });

  it("guarded の transport: 200 以外・大きすぎる本文は失敗、URL は fetch にだけ渡る", async () => {
    const seen: string[] = [];
    const fine = guardedEvidenceRpcTransport({
      url: "https://rpc.example.invalid/key",
      context: { operation: "inbound_evidence" },
      maxResponseBytes: 64,
      fetch: async (url, init) => {
        seen.push(url, String(init.method), String(init.redirect));
        return new Response('{"jsonrpc":"2.0","id":1,"result":"0x2105"}', { status: 200 });
      },
    });
    expect(await fine.send("{}", new AbortController().signal)).toBe('{"jsonrpc":"2.0","id":1,"result":"0x2105"}');
    expect(seen).toEqual(["https://rpc.example.invalid/key", "POST", "error"]);
    const status = guardedEvidenceRpcTransport({ url: "https://rpc.example.invalid/key", context: { operation: "x" }, fetch: async () => new Response("no", { status: 429 }) });
    await expect(status.send("{}", new AbortController().signal)).rejects.toMatchObject({ code: "http_status" });
    const big = guardedEvidenceRpcTransport({ url: "https://rpc.example.invalid/key", context: { operation: "x" }, maxResponseBytes: 8, fetch: async () => new Response("x".repeat(64), { status: 200 }) });
    await expect(big.send("{}", new AbortController().signal)).rejects.toMatchObject({ name: "EvidenceResponseTooLargeError" });
  });

  it("読み手は guarded の transport を通して合成の応答を読める（P-T5 のつなぎ方）", async () => {
    const setup = honest();
    const viaFetch = guardedEvidenceRpcTransport({
      url: "https://rpc.example.invalid/key",
      context: { operation: "inbound_evidence" },
      fetch: async (_url, init) => new Response(await setup.stub.transport().send(String(init.body), new AbortController().signal), { status: 200 }),
    });
    const reader = new EvmEvidenceReader({ config: BASE_CONFIG, shape: SHAPE, transport: viaFetch, wallClockMs: () => Number(setup.chain.head().timestamp) * 1000 });
    expect((await reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "latest", deadlineAt: far() })).kind).toBe("observed");
  });

  it("小文字でない取引の hash・束縛は呼ぶ側の誤り（例外）", async () => {
    const setup = honest();
    await expect(setup.reader.observeTransaction({ transaction: setup.tx.hash.toUpperCase().replace("0X", "0x"), anchor: "latest", deadlineAt: far() })).rejects.toThrow(RangeError);
    await expect(setup.reader.readAuthorizationState({ binding: { from: addressOf("x").toUpperCase(), nonce: NONCE }, anchor: "latest", deadlineAt: far() })).rejects.toThrow(RangeError);
  });
});

describe("独立レビュー R-c 2 回目の probe（R-c2）", () => {
  const progressOf = (result: TransactionObservationResult): VerifiedAncestor => {
    expect(result).toMatchObject({ kind: "not_yet", reason: "ancestry_unreachable", progress: { kind: "verified_ancestor" } });
    return (result as { progress: VerifiedAncestor }).progress;
  };
  const resume = (setup: Setup, progress: VerifiedAncestor) => setup.reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "finalized", deadlineAt: far(), resumeFrom: progress });
  const farSetup = (reader: ReaderOptions = {}): Setup => honest({ after: 17_000, reader: { maxHistoryHops: 1, ...reader } });
  const inRangeOf = (call: { params: unknown }, number: bigint): boolean => {
    const range = (call.params as { fromBlock?: string; toBlock?: string }[])[0]!;
    return range.fromBlock !== undefined && BigInt(range.fromBlock) <= number && number <= BigInt(range.toBlock!);
  };
  const proxyBlockLogs = (setup: Setup): Record<string, unknown>[] => setup.chain.logsOf(inclusionOf(setup).block).filter((l) => l["address"] === STUB_PROXY);
  const blockLogsAre = (setup: Setup, logs: Record<string, unknown>[]): void => setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: logs } : undefined));
  const finalizedPatched = (setup: Setup, patch: Record<string, unknown>): void =>
    setup.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "finalized" ? { result: { ...setup.chain.blockJson(setup.chain.at(setup.chain.tags.finalized!)!), ...patch } } : undefined,
    );

  // ── 1. 続きの点のつながり

  it("R-c2 1 anchor advanced on the same chain: 前の anchor の子孫と確かめて続ける", async () => {
    const setup = farSetup();
    const progress = progressOf(await observe(setup, "finalized"));
    expect(progress.anchor).toEqual({ number: setup.chain.tags.finalized, hash: setup.chain.at(setup.chain.tags.finalized!)!.hash });
    setup.chain.mineMany(100);
    setup.chain.tags.finalized = setup.chain.head().number - 10n;
    expect(observed(await resume(setup, progress)).ancestry).toBe("history_contract");
  });

  it("R-c2 1 finalized chain replaced: 今の anchor が前の anchor の子孫でなければ続けない", async () => {
    const setup = farSetup();
    const progress = progressOf(await observe(setup, "finalized"));
    setup.chain.reorg(inclusionOf(setup).block.number + 100n);
    setup.chain.mineMany(5);
    setup.chain.tags.finalized = setup.chain.head().number - 10n;
    expect(await resume(setup, progress)).toEqual({ kind: "not_yet", reason: "ancestry_mismatch" });
  });

  it("R-c2 1 anchor regressed: 前の anchor より低い finalized では続けない", async () => {
    const setup = farSetup();
    const progress = progressOf(await observe(setup, "finalized"));
    setup.chain.tags.finalized = progress.anchor.number - 5n;
    expect(await resume(setup, progress)).toEqual({ kind: "not_yet", reason: "ancestry_mismatch" });
  });

  it("R-c2 1 node ignoring requireCanonical: 置き換えた chain の古い点からは続けない", async () => {
    const setup = farSetup();
    setup.chain.ignoresRequireCanonical = true;
    const progress = progressOf(await observe(setup, "finalized"));
    setup.chain.reorg(inclusionOf(setup).block.number + 100n);
    setup.chain.mineMany(5);
    setup.chain.tags.finalized = setup.chain.head().number - 10n;
    expect(await resume(setup, progress)).toEqual({ kind: "not_yet", reason: "ancestry_mismatch" });
  });

  it("R-c2 late progress is discarded: 期限の後に返る途中の点は捨てる", async () => {
    const { inTime, late } = await lateAfterParsing(
      (now) => farSetup({ now }),
      (s) => s.reader.observeTransaction({ transaction: s.tx.hash, binding: BINDING, anchor: "finalized", deadlineAt: 1000 }),
    );
    progressOf(inTime);
    expect(late).toEqual({ kind: "not_yet", reason: "budget_exhausted" });
  });

  // ── 2. Upgraded は照らし合わせの後

  it("R-c2 2 block-only Upgraded attributed to the candidate: receipt に無いので reads_disagree（X にしない）", async () => {
    const setup = honest();
    const logs = proxyBlockLogs(setup);
    const upgrade = { ...logs[logs.length - 1]!, topics: [UPGRADED_TOPIC], data: wordOfAddress(OTHER), logIndex: "0x4" };
    blockLogsAre(setup, [...logs, upgrade]);
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c2 2 candidate Upgraded with a malformed receipt: 確かめられないので reads_disagree", async () => {
    const tx = txWith("upgrade-malformed", [{ ...usedLog(PAYER, NONCE), receiptExtra: { data: "0xzz" } }, transferLog(PAYER, PAY_TO, VALUE), upgradedLog(OTHER)]);
    expect(await observe(honest({ tx }))).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c2 2 upgrade in another transaction of the inclusion block stays X", async () => {
    const chain = new StubChain();
    chain.mineMany(5);
    const tx = authorizationTx({ label: "other-upgrade", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE });
    const inclusion = chain.mine({ txs: [tx, { hash: hashOf("tx:later-upgrade"), status: "0x1", logs: [upgradedLog(OTHER)] }] });
    chain.mineMany(25);
    const result = await readerFor(new ChainRpcStub(chain)).observeTransaction({ transaction: tx.hash, binding: BINDING, anchor: "latest", deadlineAt: far() });
    expect(result).toEqual({ kind: "assumption_broken", break: { cause: "upgraded_log", block: { number: inclusion.number, hash: inclusion.hash }, observedImplementation: OTHER } });
  });

  // ── 3. header の照らし合わせと時刻

  it("R-c2 3 finalized header with a different parent or transactions: 読み直した header と違えば「まだ」", async () => {
    for (const patch of [{ parentHash: hashOf("other parent") }, { transactions: [hashOf("tx:phantom")] }]) {
      const setup = honest();
      finalizedPatched(setup, patch);
      expect(await setup.reader.readAnchor("finalized", far())).toEqual({ kind: "not_yet", reason: "reads_disagree" });
      expect(await setup.reader.readAuthorizationState({ binding: BINDING, anchor: "finalized", deadlineAt: far() })).toEqual({ kind: "not_yet", reason: "reads_disagree" });
    }
  });

  it("R-c2 3 finalized timestamp ahead of latest: 期限の判断に使わない（起動でも断る）", async () => {
    for (const patch of [{ timestamp: "later" }, { parentHash: hashOf("p") }]) {
      const setup = honest();
      const ahead = { timestamp: hexOf(setup.chain.head().timestamp + 49_990n), ...(patch.parentHash === undefined ? {} : { parentHash: patch.parentHash }) };
      finalizedPatched(setup, ahead);
      expect(await setup.reader.readAnchor("finalized", far())).toEqual({ kind: "not_yet", reason: "reads_disagree" });
      expect(await setup.reader.readAuthorizationState({ binding: BINDING, anchor: "finalized", deadlineAt: far() })).toEqual({ kind: "not_yet", reason: "reads_disagree" });
      expect(await setup.reader.startupCheck(far())).toEqual({ ok: false, refusal: "finalized_unavailable" });
    }
  });

  it("R-c2 3 startup: finalized header with a different parent is refused", async () => {
    const setup = honest();
    finalizedPatched(setup, { parentHash: hashOf("other parent") });
    expect(await setup.reader.startupCheck(far())).toEqual({ ok: false, refusal: "finalized_unavailable" });
  });

  it("R-c2 3 parent later than child: 辿る親の時刻が子より新しければ「まだ」", async () => {
    const setup = honest();
    const target = setup.chain.at(setup.chain.head().number - 2n)!;
    setup.stub.override((call) =>
      call.method === "eth_getBlockByHash" && (call.params as unknown[])[0] === target.hash ? { result: { ...setup.chain.blockJson(target), timestamp: hexOf(setup.chain.head().timestamp + 5n) } } : undefined,
    );
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  // ── 4. 実装の読み取りの照らし合わせ

  it("R-c2 4 same-hash slot reads within one operation must agree (never X)", async () => {
    const setup = honest({ after: 0 });
    const anchorHash = setup.chain.head().hash;
    let reads = 0;
    setup.stub.override((call) => {
      if (call.method !== "eth_getStorageAt" || ((call.params as unknown[])[2] as { blockHash: string }).blockHash !== anchorHash) return undefined;
      reads += 1;
      return reads === 1 ? undefined : { result: wordOfAddress(OTHER) };
    });
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c2 4 malformed slot answers must be byte-identical", async () => {
    const differ = honest();
    let n = 0;
    differ.stub.override((call) => (call.method === "eth_getStorageAt" ? { result: (n += 1) === 1 ? "ERR" : "err" } : undefined));
    expect(await observe(differ)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
    const same = honest();
    same.stub.override((call) => (call.method === "eth_getStorageAt" ? { result: "ERR" } : undefined));
    expect(await observe(same)).toMatchObject({ kind: "assumption_broken", break: { cause: "implementation_malformed" } });
  });

  // ── 5. 探索の高さと位置

  it("R-c2 5 a matching event at the anchor height with a different block hash: 不完全", async () => {
    const setup = honest({ before: 100, after: 1500 });
    const head = setup.chain.head();
    const log = { ...ownLogs(setup)[0]!, blockNumber: hexOf(head.number), blockHash: hashOf("other head") };
    setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: inRangeOf(call, head.number) ? [log] : [] } : undefined));
    expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "search_disagreement" });
  });

  it("R-c2 5 conflicting transaction assignments across log positions: 不完全", async () => {
    for (const patch of [{ transactionIndex: "0x5" }, { transactionHash: hashOf("tx:other") }]) {
      const setup = honest({ before: 100, after: 1500 });
      const { block } = inclusionOf(setup);
      const log = ownLogs(setup)[0]!;
      setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: inRangeOf(call, block.number) ? [log, { ...log, logIndex: "0x9", ...patch }] : [] } : undefined));
      expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "search_disagreement" });
    }
  });

  // ── 6. receipt の Transfer の全て

  it("R-c2 6 cancellation only vs cancellation followed by a standalone Transfer: 観測が違う", async () => {
    const only = observed(await observe(honest({ tx: txWith("cancel-only", [canceledLog(PAYER, NONCE)]) }), "finalized", "none"));
    const withTransfer = observed(await observe(honest({ tx: txWith("cancel-transfer", [canceledLog(PAYER, NONCE), transferLog(PAYER, PAY_TO, VALUE)]) }), "finalized", "none"));
    expect(only.logs).toMatchObject({ wellFormed: true, uses: [], cancels: [{ authorizer: PAYER, nonce: NONCE }], transfers: [] });
    expect(withTransfer.logs).toMatchObject({ wellFormed: true, uses: [], cancels: [{ authorizer: PAYER, nonce: NONCE }], transfers: [{ logIndex: 3, from: PAYER, to: PAY_TO, value: VALUE }] });
    expect(only.logs).not.toEqual(withTransfer.logs);
  });

  it("R-c2 refund path without binding: authorizationState を読まず、log を全て返す", async () => {
    const setup = honest();
    const result = observed(await observe(setup, "finalized", "none"));
    expect(result.matched).toBeUndefined();
    expect(result.authorizationUsed).toBeUndefined();
    expect(result.logs).toMatchObject({ wellFormed: true, uses: [{ authorizer: PAYER, nonce: NONCE }], transfers: [{ logIndex: 3, from: PAYER, to: PAY_TO, value: VALUE }] });
    expect(setup.stub.calls.some((c) => c.method === "eth_call" && (c.params as { data: string }[])[0]!.data.startsWith(AUTHORIZATION_STATE_SELECTOR))).toBe(false);
  });

  // ── 要求の形

  it("R-c2 nested singleton arrays are not accepted as topic strings", () => {
    const filter = { address: STUB_PROXY, fromBlock: "0x1", toBlock: "0x2", topics: [[[AUTHORIZATION_USED_TOPIC], [AUTHORIZATION_CANCELED_TOPIC]], wordOfAddress(PAYER), NONCE] };
    expect(() => checkEvidenceRpcRequest("eth_getLogs", [filter], POLICY)).toThrow(/log_topics/);
  });

  // ── 試験の強さ（1 つの検査を外すと落ちる）

  it("R-c2 block log identity: ほかの取引の log の block の hash・番号・発行元が違えば「まだ」", async () => {
    for (const patch of [{ blockHash: hashOf("block:elsewhere") }, { blockNumber: "0x5" }, { address: OTHER }]) {
      const setup = honest();
      blockLogsAre(
        setup,
        proxyBlockLogs(setup).map((l) => (l["transactionHash"] === setup.tx.hash ? l : { ...l, ...patch })),
      );
      expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
    }
  });

  it("R-c2 block log ordering: block の log の順序が取引の位置と合わなければ「まだ」", async () => {
    const setup = honest();
    const logs = proxyBlockLogs(setup);
    blockLogsAre(setup, [...logs.filter((l) => l["transactionHash"] === setup.tx.hash), ...logs.filter((l) => l["transactionHash"] !== setup.tx.hash)]);
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c2 bounds: 上限ちょうどは受け、上限 + 1 は断る", async () => {
    checkEvidenceRpcRequest("eth_getBlockByNumber", [hexOf(2n ** 40n), false], POLICY);
    expect(() => checkEvidenceRpcRequest("eth_getBlockByNumber", [hexOf(2n ** 40n + 1n), false], POLICY)).toThrow(/block_tag/);
    for (const [index, reason] of [
      [2n ** 24n, "reads_disagree"],
      [2n ** 24n + 1n, "malformed_response"],
    ] as const) {
      const tx: StubTx = { ...authorizationTx({ label: `position-${index}`, from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE }), receiptPatch: { transactionIndex: hexOf(index) } };
      expect(await observe(honest({ tx }))).toEqual({ kind: "not_yet", reason });
    }
    const head = honest();
    head.stub.override((call) => ((call.params as unknown[])[0] === "latest" ? { result: { ...head.chain.blockJson(head.chain.head()), number: hexOf(2n ** 40n + 1n) } } : undefined));
    expect(await observe(head)).toEqual({ kind: "not_yet", reason: "malformed_response" });
  });

  it("R-c2 readImplementation reads the finalized anchor, not latest", async () => {
    const chain = new StubChain();
    chain.mineMany(5);
    const changed = chain.mine({ implementation: OTHER });
    chain.mineMany(15, () => ({ implementation: STUB_IMPLEMENTATION }));
    chain.tags.finalized = changed.number;
    const reader = readerFor(new ChainRpcStub(chain));
    expect(await reader.readImplementation({ anchor: "finalized", deadlineAt: far() })).toEqual({
      kind: "assumption_broken",
      break: { cause: "implementation_mismatch", block: { number: changed.number, hash: changed.hash }, observedImplementation: OTHER },
    });
    expect(await reader.readImplementation({ anchor: "latest", deadlineAt: far() })).toMatchObject({ kind: "observed", anchor: { kind: "latest" } });
  });

  it("R-c2 late after parsing: 最後の RPC を解いた後に期限を過ぎた結果は、どの操作でも捨てる", async () => {
    const late = { kind: "not_yet", reason: "budget_exhausted" };
    const plain = (now: () => number): Setup => honest({ reader: { now } });
    const observeRun = await lateAfterParsing(plain, (s) => s.reader.observeTransaction({ transaction: s.tx.hash, binding: BINDING, anchor: "latest", deadlineAt: 1000 }));
    expect(observeRun.inTime.kind).toBe("observed");
    expect(observeRun.late).toEqual(late);
    const stateRun = await lateAfterParsing(plain, (s) => s.reader.readAuthorizationState({ binding: BINDING, anchor: "finalized", deadlineAt: 1000 }));
    expect(stateRun.inTime.kind).toBe("observed");
    expect(stateRun.late).toEqual(late);
    const implementationRun = await lateAfterParsing(plain, (s) => s.reader.readImplementation({ anchor: "finalized", deadlineAt: 1000 }));
    expect(implementationRun.inTime.kind).toBe("observed");
    expect(implementationRun.late).toEqual(late);
    const anchorRun = await lateAfterParsing(plain, (s) => s.reader.readAnchor("finalized", 1000));
    expect(anchorRun.inTime.kind).toBe("anchor");
    expect(anchorRun.late).toEqual(late);
    const brokenRun = await lateAfterParsing(
      (now) => {
        const s = plain(now);
        s.chain.mine({ implementation: OTHER });
        return s;
      },
      (s) => s.reader.observeTransaction({ transaction: s.tx.hash, binding: BINDING, anchor: "latest", deadlineAt: 1000 }),
    );
    expect(brokenRun.inTime.kind).toBe("assumption_broken");
    expect(brokenRun.late).toEqual(late);
    const searchRun = await lateAfterParsing(
      (now) => honest({ before: 100, after: 1500, reader: { now } }),
      (s) => s.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: 1000 }),
    );
    expect(searchRun.inTime.complete).toBe(true);
    expect(searchRun.late).toMatchObject({ complete: false, reason: "budget_exhausted" });
  });

  // ── 独立に書いた応答

  it("R-c2 independent response vector: 手で書いた receipt と block の log は、fixture の組み立てと同じ観測になる", async () => {
    const build = (): Setup => {
      const chain = new StubChain();
      chain.mineMany(5);
      const tx = authorizationTx({ label: "vector", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE });
      chain.mine({ txs: [tx] });
      chain.mineMany(25);
      const stub = new ChainRpcStub(chain);
      return { chain, stub, tx, reader: readerFor(stub) };
    };
    const viaFixture = build();
    const expected = observed(await observe(viaFixture));
    const literal = build();
    const block = literal.chain.findTx(literal.tx.hash)!.block;
    const blockHash = block.hash;
    const blockNumber = hexOf(block.number);
    const transactionHash = "0xc3f2538ced2c7af4f2c67bbbeeb8759c48f9c41a2a0fda0074754af6a8f03f53";
    const logs = [
      {
        address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
        topics: [
          "0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5",
          "0x00000000000000000000000098a709f1299d474fee017399dd930ecd76b044bb",
          "0x486f3a17671894b9f142dc26b22212b8712e93a11186c917b42a841c6cf842b4",
        ],
        data: "0x",
        blockHash,
        blockNumber,
        transactionHash,
        transactionIndex: "0x0",
        logIndex: "0x0",
        removed: false,
      },
      {
        address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
        topics: [
          "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
          "0x00000000000000000000000098a709f1299d474fee017399dd930ecd76b044bb",
          "0x000000000000000000000000324045ada125e0464e0818b414c488c386b6d42e",
        ],
        data: "0x0000000000000000000000000000000000000000000000000000000000019258",
        blockHash,
        blockNumber,
        transactionHash,
        transactionIndex: "0x0",
        logIndex: "0x1",
        removed: false,
      },
    ];
    const receipt = { transactionHash, transactionIndex: "0x0", blockHash, blockNumber, status: "0x1", logs };
    expect(literal.tx.hash).toBe(transactionHash);
    literal.stub.override((call) => (call.method === "eth_getTransactionReceipt" ? { result: receipt } : call.method === "eth_getLogs" ? { result: logs } : undefined));
    const fromLiteral = observed(await observe(literal));
    expect(fromLiteral).toEqual(expected);
    expect(fromLiteral.matched?.uses).toEqual([
      {
        logIndex: 0,
        authorizer: "0x98a709f1299d474fee017399dd930ecd76b044bb",
        nonce: "0x486f3a17671894b9f142dc26b22212b8712e93a11186c917b42a841c6cf842b4",
        next: { kind: "transfer", transfer: { logIndex: 1, from: "0x98a709f1299d474fee017399dd930ecd76b044bb", to: "0x324045ada125e0464e0818b414c488c386b6d42e", value: 103_000n } },
      },
    ]);
  });
});

describe("独立レビュー R-c 3 回目の probe（R-c3）と、1 つの検査だけを外すと落ちる試験", () => {
  const farSetup = (): Setup => honest({ after: 17_000, reader: { maxHistoryHops: 1 } });
  const progressOf = (result: TransactionObservationResult): VerifiedAncestor => {
    expect(result).toMatchObject({ kind: "not_yet", reason: "ancestry_unreachable", progress: { kind: "verified_ancestor" } });
    return (result as { progress: VerifiedAncestor }).progress;
  };
  const resume = (setup: Setup, progress: VerifiedAncestor) => setup.reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "finalized", deadlineAt: far(), resumeFrom: progress });
  /** `hash` の block を、`eth_getBlockByHash` の答えでだけ書き換える。 */
  const patchByHash = (setup: Setup, hash: string, patch: Record<string, unknown>): void =>
    setup.stub.override((call) => (call.method === "eth_getBlockByHash" && (call.params as unknown[])[0] === hash ? { result: { ...setup.chain.blockJson(setup.chain.blocks.get(hash)!), ...patch } } : undefined));
  /** 取り込みの block の取引を自分で並べる（候補は `tx`）。 */
  const blockWith = (txs: StubTx[], tx: StubTx): Setup => {
    const chain = new StubChain();
    chain.mineMany(5);
    chain.mine({ txs });
    chain.mineMany(25);
    chain.tags.finalized = chain.head().number - 10n;
    const stub = new ChainRpcStub(chain);
    return { chain, stub, tx, reader: readerFor(stub) };
  };
  const proxyLogsOf = (setup: Setup): Record<string, unknown>[] => setup.chain.logsOf(inclusionOf(setup).block).filter((l) => l["address"] === STUB_PROXY);
  const blockLogsAre = (setup: Setup, logs: Record<string, unknown>[]): void => setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: logs } : undefined));

  // ── 4 つの再現

  it("R-c3 1 resume keeps timestamp ordering: 続きの点より後の時刻を持つ古い block は「まだ」", async () => {
    const setup = farSetup();
    const progress = progressOf(await observe(setup, "finalized"));
    const point = setup.chain.at(progress.number)!;
    const hop = setup.chain.at(progress.number - 8191n)!;
    patchByHash(setup, hop.hash, { timestamp: hexOf(point.timestamp + 1n) });
    expect(await resume(setup, progress)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c3 2 malformed receipt never contributes to X: ほかの取引の Upgraded が候補の最初の位置にあっても X にしない", async () => {
    const tx = txWith("malformed-with-upgrade", [{ ...usedLog(PAYER, NONCE), receiptExtra: { data: "0xzz" } }, transferLog(PAYER, PAY_TO, VALUE)]);
    const setup = honest({ tx });
    const filler = proxyLogsOf(setup).filter((l) => l["transactionHash"] !== tx.hash);
    const upgrade = { ...filler[0]!, topics: [UPGRADED_TOPIC], data: wordOfAddress(OTHER), logIndex: "0x2" };
    blockLogsAre(setup, [...filler, upgrade]);
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c3 3 search at the anchor height checks the anchor's transaction list", async () => {
    const setup = honest({ before: 100, after: 1500 });
    const head = setup.chain.head();
    expect(head.txs.length).toBe(0);
    const log = { ...ownLogs(setup)[0]!, blockNumber: hexOf(head.number), blockHash: head.hash };
    setup.stub.override((call) => {
      if (call.method !== "eth_getLogs") return undefined;
      const range = (call.params as { fromBlock: string; toBlock: string }[])[0]!;
      return { result: BigInt(range.fromBlock) <= head.number && head.number <= BigInt(range.toBlock) ? [log] : [] };
    });
    expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "search_disagreement" });
  });

  it("R-c3 4 contradictory parent reference: 取り込みの block の親が latest の頭を名指すなら、親の実装を読む前に「まだ」", async () => {
    const setup = honest();
    patchByHash(setup, inclusionOf(setup).block.hash, { parentHash: setup.chain.head().hash });
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
    expect(setup.stub.methods().filter((m) => m === "eth_getStorageAt").length).toBe(1);
  });

  // ── 6 つの行（それぞれ 1 つの決まりだけに当たる）

  it("R-c3 row duplicate transactions: header の取引の一覧に同じ hash が 2 度", async () => {
    const setup = honest();
    const walked = setup.chain.at(setup.chain.head().number - 2n)!;
    patchByHash(setup, walked.hash, { transactions: [hashOf("tx:dup"), hashOf("tx:dup")] });
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c3 row same-hash timestamp: 同じ hash の時刻の違い（順序は保ったまま）", async () => {
    const setup = honest();
    const finalized = setup.chain.at(setup.chain.tags.finalized!)!;
    setup.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "finalized" ? { result: { ...setup.chain.blockJson(finalized), timestamp: hexOf(finalized.timestamp - 1n) } } : undefined,
    );
    expect(await setup.reader.readAnchor("finalized", far())).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c3 row same-height anchor replacement: 元の anchor と同じ高さの別の block では続けない", async () => {
    const setup = farSetup();
    const progress = progressOf(await observe(setup, "finalized"));
    setup.chain.reorg(progress.anchor.number, () => ({ salt: "same-height" }));
    setup.chain.tags.finalized = progress.anchor.number;
    expect(setup.chain.at(progress.anchor.number)!.hash).not.toBe(progress.anchor.hash);
    expect(await resume(setup, progress)).toEqual({ kind: "not_yet", reason: "ancestry_mismatch" });
  });

  it("R-c3 row history hop timestamp: 履歴の段の block の時刻が anchor より後", async () => {
    const setup = honest({ after: 9000 });
    const hop = setup.chain.at(setup.chain.head().number - 8191n)!;
    patchByHash(setup, hop.hash, { timestamp: hexOf(setup.chain.head().timestamp + 1n) });
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c3 row history target timestamp: 履歴で確かめた target の時刻が anchor より後", async () => {
    const setup = honest({ after: 3000 });
    patchByHash(setup, inclusionOf(setup).block.hash, { timestamp: hexOf(setup.chain.head().timestamp + 1n) });
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c3 row log index ordering alone: 同じ取引の 2 つの log の logIndex が減る（取引の位置は減らない）", async () => {
    const filler: StubTx = { hash: hashOf("tx:two-transfers"), status: "0x1", logs: [transferLog(OTHER, PAY_TO, 1n), transferLog(OTHER, PAY_TO, 2n)] };
    const tx = authorizationTx({ label: "log-order", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE });
    const setup = blockWith([filler, tx], tx);
    const logs = proxyLogsOf(setup);
    const [first, second, ...rest] = logs;
    blockLogsAre(setup, [{ ...first!, logIndex: "0x1" }, { ...second!, logIndex: "0x0" }, ...rest]);
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c3 row transaction index ordering alone: logIndex は増えるが取引の位置が減る", async () => {
    const a: StubTx = { hash: hashOf("tx:filler-a"), status: "0x1", logs: [transferLog(OTHER, PAY_TO, 1n)] };
    const b: StubTx = { hash: hashOf("tx:filler-b"), status: "0x1", logs: [transferLog(OTHER, PAY_TO, 2n)] };
    const tx = authorizationTx({ label: "tx-order", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE });
    const setup = blockWith([a, b, tx], tx);
    const logs = proxyLogsOf(setup);
    const [logA, logB, ...rest] = logs;
    blockLogsAre(setup, [{ ...logB!, logIndex: "0x0" }, { ...logA!, logIndex: "0x1" }, ...rest]);
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c3 row search reread fields: 読み直した anchor の hash と番号は同じで親が違えば不完全", async () => {
    const setup = honest({ before: 100, after: 1500 });
    setup.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] !== "latest" ? { result: { ...setup.chain.blockJson(setup.chain.head()), parentHash: hashOf("other parent") } } : undefined,
    );
    expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "search_disagreement" });
  });
});

describe("独立レビュー R-c 4 回目の probe（R-c4）: 高さと hash の対応・取引の hash・続きの header の全ての欄", () => {
  const farSetup = (): Setup => honest({ after: 17_000, reader: { maxHistoryHops: 1 } });
  const progressOf = (result: TransactionObservationResult): VerifiedAncestor => {
    expect(result).toMatchObject({ kind: "not_yet", reason: "ancestry_unreachable", progress: { kind: "verified_ancestor" } });
    return (result as { progress: VerifiedAncestor }).progress;
  };
  const resume = (setup: Setup, progress: VerifiedAncestor) => setup.reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "finalized", deadlineAt: far(), resumeFrom: progress });
  const patchByHash = (setup: Setup, hash: string, patch: Record<string, unknown>): void =>
    setup.stub.override((call) => (call.method === "eth_getBlockByHash" && (call.params as unknown[])[0] === hash ? { result: { ...setup.chain.blockJson(setup.chain.blocks.get(hash)!), ...patch } } : undefined));
  const storageReads = (setup: Setup): number => setup.stub.methods().filter((m) => m === "eth_getStorageAt").length;
  /** 探索の範囲の log を、`logs`（高さで選ぶ）に替える。 */
  const searchLogsAre = (setup: Setup, logs: Record<string, unknown>[]): void =>
    setup.stub.override((call) => {
      if (call.method !== "eth_getLogs") return undefined;
      const range = (call.params as { fromBlock?: string; toBlock?: string }[])[0]!;
      if (range.fromBlock === undefined) return undefined;
      return { result: logs.filter((log) => BigInt(range.fromBlock!) <= BigInt(log["blockNumber"] as string) && BigInt(log["blockNumber"] as string) <= BigInt(range.toBlock!)) };
    });
  const search = (setup: Setup) => setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() });

  // ── 1. 親の名指し（登録の時に、親の storage を読む前に落ちる）

  it("R-c4 1 block naming itself as parent: 取り込みの block の親が自分", async () => {
    const setup = honest();
    const inclusion = inclusionOf(setup).block;
    patchByHash(setup, inclusion.hash, { parentHash: inclusion.hash });
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
    expect(storageReads(setup)).toBe(1);
  });

  it("R-c4 1 two distant blocks naming the same parent: 取り込みの block が anchor と同じ親を名指す（親は header として読まない）", async () => {
    const setup = honest({ after: 3000 });
    const head = setup.chain.head();
    patchByHash(setup, inclusionOf(setup).block.hash, { parentHash: head.parentHash });
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
    expect(storageReads(setup)).toBe(1);
  });

  it("R-c4 1 control: 履歴の道の正直な chain は観測になる", async () => {
    expect(observed(await observe(honest({ after: 3000 }))).ancestry).toBe("history_contract");
  });

  // ── 2. 探索の名指しも同じ登録を通る

  it("R-c4 2 search log just below the anchor contradicting its parentHash: 不完全", async () => {
    const setup = honest();
    const head = setup.chain.head();
    searchLogsAre(setup, [{ ...ownLogs(setup)[0]!, blockNumber: hexOf(head.number - 1n), blockHash: hashOf("not the parent") }]);
    expect(await search(setup)).toMatchObject({ complete: false, reason: "search_disagreement" });
  });

  it("R-c4 2 control: anchor の親と同じ hash を名指す log は手がかりになる", async () => {
    const setup = honest();
    const head = setup.chain.head();
    searchLogsAre(setup, [{ ...ownLogs(setup)[0]!, blockNumber: hexOf(head.number - 1n), blockHash: head.parentHash }]);
    expect(await search(setup)).toMatchObject({ complete: true, hints: [{ blockNumber: head.number - 1n, blockHash: head.parentHash }] });
  });

  it("R-c4 2 one non-anchor hash at two heights: 不完全", async () => {
    const setup = honest();
    const head = setup.chain.head();
    const used = ownLogs(setup)[0]!;
    expect(used["topics"]).toContain(AUTHORIZATION_USED_TOPIC);
    const shared = hashOf("one hash two heights");
    searchLogsAre(setup, [
      { ...used, blockNumber: hexOf(head.number - 12n), blockHash: shared, logIndex: "0x1" },
      { ...used, blockNumber: hexOf(head.number - 6n), blockHash: shared, logIndex: "0x5" },
    ]);
    expect(await search(setup)).toMatchObject({ complete: false, reason: "search_disagreement" });
  });

  // ── 3. 続きの点と元の anchor の header は全ての欄を持つ

  it("R-c4 3 origin header parent changed on resume: 読み直した元の anchor の親が違えば「まだ」", async () => {
    const setup = farSetup();
    const progress = progressOf(await observe(setup, "finalized"));
    setup.chain.mineMany(100);
    setup.chain.tags.finalized = setup.chain.head().number - 10n;
    patchByHash(setup, progress.anchor.hash, { parentHash: hashOf("rewritten origin parent") });
    expect(await resume(setup, progress)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c4 3 control: 元の anchor を変えなければ続けて観測になる", async () => {
    const setup = farSetup();
    const progress = progressOf(await observe(setup, "finalized"));
    setup.chain.mineMany(100);
    setup.chain.tags.finalized = setup.chain.head().number - 10n;
    expect(observed(await resume(setup, progress)).ancestry).toBe("history_contract");
  });

  it("R-c4 isolate point bound: 続きの点が target より下なら使わない（持ち主の読み手でも）", async () => {
    const setup = farSetup();
    const progress = progressOf(await observe(setup, "finalized"));
    const second = authorizationTx({ label: "above the point", from: OTHER, to: PAY_TO, value: VALUE, nonce: hashOf("other nonce") });
    setup.chain.mine({ txs: [second] });
    setup.chain.mineMany(30);
    setup.chain.tags.finalized = setup.chain.head().number - 10n;
    expect(setup.chain.findTx(second.hash)!.block.number).toBeGreaterThan(progress.number);
    expect(await setup.reader.observeTransaction({ transaction: second.hash, anchor: "finalized", deadlineAt: far(), resumeFrom: progress })).toEqual({
      kind: "not_yet",
      reason: "ancestry_unreachable",
    });
  });

  // ── 4. 1 つの取引の hash は 1 つの block にだけ

  it("R-c4 4 candidate tx hash also listed in the latest header: 「まだ」", async () => {
    const setup = honest();
    const head = setup.chain.head();
    setup.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "latest" ? { result: { ...setup.chain.blockJson(head), transactions: [setup.tx.hash] } } : undefined,
    );
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  // ── should-fix

  it("R-c4 receipt position: 最初の取引の receipt の log は logIndex 0 から", async () => {
    const at = (logIndex: number): Record<string, unknown> => ({ logIndex: hexOf(BigInt(logIndex)) });
    const shifted = txWith("first-at-seven", [
      { ...usedLog(PAYER, NONCE), receiptExtra: at(7), blockExtra: at(7) },
      { ...transferLog(PAYER, PAY_TO, VALUE), receiptExtra: at(8), blockExtra: at(8) },
    ]);
    const chain = new StubChain();
    chain.mineMany(5);
    chain.mine({ txs: [shifted] });
    chain.mineMany(25);
    const stub = new ChainRpcStub(chain);
    expect(chain.findTx(shifted.hash)!.index).toBe(0);
    expect(await observe({ chain, stub, tx: shifted, reader: readerFor(stub) })).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c4 receipt position control: 最初の取引で logIndex 0 からなら観測になる", async () => {
    const tx = txWith("first-at-zero", [usedLog(PAYER, NONCE), transferLog(PAYER, PAY_TO, VALUE)]);
    const chain = new StubChain();
    chain.mineMany(5);
    chain.mine({ txs: [tx] });
    chain.mineMany(25);
    const stub = new ChainRpcStub(chain);
    expect(observed(await observe({ chain, stub, tx, reader: readerFor(stub) })).kind).toBe("observed");
  });

  it("R-c4 incomplete search deadline: 期限の後の不完全な探索は手がかりを返さない", async () => {
    const make = (now: () => number): Setup => {
      const setup = honest({ reader: { now } });
      setup.stub.override((call) =>
        call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] !== "latest" ? { result: setup.chain.blockJson(setup.chain.at(setup.chain.head().number - 1n)!) } : undefined,
      );
      return setup;
    };
    const { inTime, late } = await lateAfterParsing(make, (s) => s.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: 1000 }));
    expect(inTime).toMatchObject({ complete: false, reason: "anchor_moved" });
    expect(inTime.hints.length).toBeGreaterThan(0);
    expect(late).toEqual({ kind: "search", complete: false, reason: "budget_exhausted", hints: [] });
  });

  it("R-c4 isolate strict log ordering: 同じ logIndex の 2 つの block の log（ほかの取引の分）は「まだ」", async () => {
    const setup = honest();
    const logs = setup.chain.logsOf(inclusionOf(setup).block).filter((l) => l["address"] === STUB_PROXY);
    const filler = logs.filter((l) => l["transactionHash"] !== setup.tx.hash);
    expect(filler.length).toBe(1);
    setup.stub.override((call) => (call.method === "eth_getLogs" ? { result: [filler[0]!, { ...filler[0]! }, ...logs.slice(1)] } : undefined));
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });
});

describe("独立レビュー R-c 5 回目の probe（R-c5）", () => {
  it("R-c5 1 same transaction at two different blocks in search: chunk ごとには正直な 2 つの答えでも不完全", async () => {
    // 2 つの log は別々の chunk（500 block ずつ。窓 2,000 の 2 番目と 4 番目）にある: 表は chunk をまたいで 1 つ。
    const setup = honest({ after: 1500 });
    const head = setup.chain.head();
    const used = ownLogs(setup)[0]!;
    expect(used["topics"]).toContain(AUTHORIZATION_USED_TOPIC);
    expect(BASE_CONFIG.logChunkBlocks).toBe(500);
    const logs = [
      { ...used, blockNumber: hexOf(head.number - 1200n), blockHash: hashOf("backend one block") },
      { ...used, blockNumber: hexOf(head.number - 6n), blockHash: hashOf("backend two block") },
    ];
    setup.stub.override((call) => {
      if (call.method !== "eth_getLogs") return undefined;
      const range = (call.params as { fromBlock?: string; toBlock?: string }[])[0]!;
      if (range.fromBlock === undefined) return undefined;
      return { result: logs.filter((log) => BigInt(range.fromBlock!) <= BigInt(log.blockNumber) && BigInt(log.blockNumber) <= BigInt(range.toBlock!)) };
    });
    expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: false, reason: "search_disagreement" });
    // 2 つの log を答えた要求は別々（同じ chunk ではない）。
    const ranges = setup.stub.calls.filter((c) => c.method === "eth_getLogs").map((c) => (c.params as { fromBlock: string; toBlock: string }[])[0]!);
    const chunkOf = (number: bigint): number => ranges.findIndex((r) => BigInt(r.fromBlock) <= number && number <= BigInt(r.toBlock));
    expect(chunkOf(head.number - 1200n)).toBeGreaterThanOrEqual(0);
    expect(chunkOf(head.number - 6n)).toBeGreaterThan(chunkOf(head.number - 1200n));
  });

  it("R-c5 1 control: 同じ取引の log が 1 つの block にだけあれば完全", async () => {
    const setup = honest();
    expect(await setup.reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: true, hints: [{ transaction: setup.tx.hash }] });
  });

  it("R-c5 2 config mutated mid-read and between reads: 確認の数は作った時の値のまま（深さ 5 で depthSufficient は偽）", async () => {
    const chain = new StubChain();
    chain.mineMany(5);
    const tx = authorizationTx({ label: "pay", from: PAYER, to: PAY_TO, value: VALUE, nonce: NONCE });
    chain.mine({ txs: [fillerTx("pay"), tx] });
    chain.mineMany(4);
    chain.tags.finalized = chain.head().number - 2n;
    const stub = new ChainRpcStub(chain);
    const config = { ...BASE_CONFIG, confirmations: 20 } as { -readonly [K in keyof InboundEvidenceConfig]: InboundEvidenceConfig[K] };
    const reader = new EvmEvidenceReader({ config, shape: SHAPE, transport: stub.transport(), wallClockMs: () => Number(chain.head().timestamp) * 1000 });
    stub.override((call) => {
      if (call.method === "eth_getTransactionReceipt") config.confirmations = 1;
      return undefined;
    });
    const during = observed(await reader.observeTransaction({ transaction: tx.hash, binding: BINDING, anchor: "latest", deadlineAt: far() }));
    expect(config.confirmations).toBe(1);
    expect(during.depth).toBe(5n);
    expect(during.depthSufficient).toBe(false);
    const after = observed(await reader.observeTransaction({ transaction: tx.hash, binding: BINDING, anchor: "latest", deadlineAt: far() }));
    expect(after.depthSufficient).toBe(false);
  });

  it("R-c5 2 shape and options mutated after construction: proxy・期待の実装・上限は作った時の値のまま", async () => {
    const setup = honest();
    const shape = structuredClone(SHAPE) as { usdc: { asset: string; expectedImplementation: string }; chainId: number };
    const options = { config: { ...BASE_CONFIG }, shape: shape as unknown as typeof SHAPE, transport: setup.stub.transport(), wallClockMs: () => Number(setup.chain.head().timestamp) * 1000, maxSearchHints: 8 };
    const reader = new EvmEvidenceReader(options);
    shape.usdc.asset = OTHER;
    shape.usdc.expectedImplementation = OTHER;
    shape.chainId = 1;
    options.maxSearchHints = 0;
    (options.config as { logChunkBlocks: number }).logChunkBlocks = 1;
    expect(await reader.startupCheck(far())).toMatchObject({ ok: true });
    expect(observed(await reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "latest", deadlineAt: far() })).kind).toBe("observed");
    expect(await reader.searchAuthorizationEvents({ binding: BINDING, deadlineAt: far() })).toMatchObject({ complete: true });
  });

  it("R-c5 canonicality matters: anchor が読み取りの途中で正規でなくなる（ほかの決まりでは先に落ちない）", async () => {
    const run = async (ignores: boolean) => {
      const setup = honest();
      setup.chain.ignoresRequireCanonical = ignores;
      const anchor = setup.chain.head();
      let reorged = false;
      setup.stub.override((call) => {
        if (call.method === "eth_getStorageAt" && !reorged) {
          reorged = true;
          setup.chain.reorg(anchor.number, () => ({ salt: "replaced head" }));
        }
        return undefined;
      });
      const result = await setup.reader.readImplementation({ anchor: "latest", deadlineAt: far() });
      expect(setup.chain.isCanonical(anchor.hash)).toBe(false);
      return result;
    };
    expect(await run(false)).toEqual({ kind: "not_yet", reason: "rpc_error" });
    // requireCanonical を無視する node は、正規でなくなった anchor の状態も答える（読み手は頼らない。P-T0）。
    // 状態の読み取りは通り、操作の最後の anchor の読み直し（R-c6）で落ちる。
    expect(await run(true)).toEqual({ kind: "not_yet", reason: "anchor_moved" });
  });

  it("R-c5 malformed slot whose confirming read fails: 2 回目の失敗の理由をそのまま「まだ」にする", async () => {
    const setup = honest();
    let reads = 0;
    setup.stub.override((call) => {
      if (call.method !== "eth_getStorageAt") return undefined;
      reads += 1;
      return reads === 1 ? { result: "0x1234" } : { error: { code: -32000, message: "upstream failure" } };
    });
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "rpc_error" });
    expect(reads).toBe(2);
  });
});

describe("独立レビュー R-c 6 回目の probe（R-c6）: 操作の最後に anchor を番号で読み直す", () => {
  /** 最初の `method` の要求の時に、`from` の高さから chain を置き換える（requireCanonical を無視する node）。 */
  const reorgOnFirst = (setup: Setup, method: string, from: bigint): void => {
    setup.chain.ignoresRequireCanonical = true;
    let done = false;
    setup.stub.override((call) => {
      if (call.method === method && !done) {
        done = true;
        setup.chain.reorg(from, () => ({ salt: "reorg during the read" }));
      }
      return undefined;
    });
  };

  it("R-c6 1 reorg from the inclusion block during the pre-commit observation: 2 回目の観測は anchor_moved", async () => {
    const setup = honest();
    const first = observed(await observe(setup));
    expect(first.depthSufficient).toBe(true);
    const inclusion = inclusionOf(setup).block;
    const anchor = setup.chain.head();
    reorgOnFirst(setup, "eth_getBlockByHash", inclusion.number);
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "anchor_moved" });
    expect(setup.chain.isCanonical(inclusion.hash)).toBe(false);
    // 最後の要求は anchor の番号の読み直し。
    const last = setup.stub.calls[setup.stub.calls.length - 1]!;
    expect(last.method).toBe("eth_getBlockByNumber");
    expect((last.params as unknown[])[0]).toBe(hexOf(anchor.number));
  });

  it("R-c6 1 readAuthorizationState: 状態を読んだ後の載り直しは anchor_moved", async () => {
    const setup = honest();
    reorgOnFirst(setup, "eth_call", inclusionOf(setup).block.number);
    expect(await setup.reader.readAuthorizationState({ binding: BINDING, anchor: "latest", deadlineAt: far() })).toEqual({ kind: "not_yet", reason: "anchor_moved" });
  });

  it("R-c6 1 X rests on the anchor too: 載り直しの後の Upgraded の X は返さない", async () => {
    const tx = txWith("upgrade-then-reorg", [usedLog(PAYER, NONCE), transferLog(PAYER, PAY_TO, VALUE), upgradedLog(OTHER)]);
    const control = honest({ tx });
    expect(await observe(control)).toMatchObject({ kind: "assumption_broken", break: { cause: "upgraded_log" } });
    const setup = honest({ tx });
    reorgOnFirst(setup, "eth_getLogs", inclusionOf(setup).block.number);
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "anchor_moved" });
  });

  it("R-c6 1 finalized anchor changing is a contradiction: reads_disagree", async () => {
    const setup = honest();
    reorgOnFirst(setup, "eth_getStorageAt", setup.chain.tags.finalized! - 1n);
    expect(await setup.reader.readImplementation({ anchor: "finalized", deadlineAt: far() })).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c6 1 unavailable re-read: ふつうの読み取りの失敗の理由", async () => {
    const setup = honest();
    const head = setup.chain.head();
    setup.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === hexOf(head.number) ? { error: { code: -32000, message: "upstream failure" } } : undefined,
    );
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "rpc_error" });
  });

  it("R-c6 resume: 確かめた点から続けた後の、最後の履歴の答えが違えば ancestry_mismatch", async () => {
    const setup = honest({ after: 17_000, reader: { maxHistoryHops: 1 } });
    const progress = await observe(setup, "finalized");
    expect(progress).toMatchObject({ kind: "not_yet", reason: "ancestry_unreachable", progress: { kind: "verified_ancestor" } });
    const target = inclusionOf(setup).block.number;
    setup.stub.override((call) =>
      isHistoryCall(call) && (call.params as { data: string }[])[0]!.data === encodeHistoryCall(target) ? { result: hashOf("wrong final history answer") } : undefined,
    );
    const resumed = await setup.reader.observeTransaction({ transaction: setup.tx.hash, binding: BINDING, anchor: "finalized", deadlineAt: far(), resumeFrom: (progress as { progress: VerifiedAncestor }).progress });
    expect(resumed).toEqual({ kind: "not_yet", reason: "ancestry_mismatch" });
    expect(setup.stub.calls.some((c) => isHistoryCall(c) && (c.params as { data: string }[])[0]!.data === encodeHistoryCall(target))).toBe(true);
  });
});

describe("独立レビュー R-c 7 回目の probe（R-c7）: 起動の検査と anchor の読み取りも最後に番号で読み直す", () => {
  /** 最初の `match` の要求の時に、`from` の高さから chain を置き換える（requireCanonical を無視する node）。 */
  const reorgOn = (setup: Setup, match: (call: { method: string; params: unknown }) => boolean, from: bigint, implementation?: string): void => {
    setup.chain.ignoresRequireCanonical = true;
    let done = false;
    setup.stub.override((call) => {
      if (match(call) && !done) {
        done = true;
        setup.chain.reorg(from, () => ({ salt: "replaced during the read", ...(implementation === undefined ? {} : { implementation }) }));
      }
      return undefined;
    });
  };

  it("R-c7 1 startupCheck: 確かめた頭が承認していない実装の block に置き換わったら通さない", async () => {
    const control = honest();
    expect(await control.reader.startupCheck(far())).toMatchObject({ ok: true });
    const setup = honest();
    const head = setup.chain.head();
    reorgOn(setup, (call) => call.method === "eth_getStorageAt", head.number, OTHER);
    expect(await setup.reader.startupCheck(far())).toEqual({ ok: false, refusal: "no_answer" });
    expect(setup.chain.head().state.implementationWord).toBe(wordOfAddress(OTHER));
    const last = setup.stub.calls[setup.stub.calls.length - 1]!;
    expect([last.method, (last.params as unknown[])[0]]).toEqual(["eth_getBlockByNumber", hexOf(head.number)]);
  });

  it("R-c7 1 readAnchor latest: tag の読み取りと読み直しの間に頭が置き換われば anchor_moved", async () => {
    const setup = honest();
    // tag の答えの後、番号での読み直しが届いた時に置き換える。
    reorgOn(setup, (call) => call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] !== "latest", setup.chain.head().number);
    expect(await setup.reader.readAnchor("latest", far())).toEqual({ kind: "not_yet", reason: "anchor_moved" });
    expect(setup.stub.methods()).toEqual(["eth_getBlockByNumber", "eth_getBlockByNumber"]);
  });

  it("R-c7 1 readAnchor finalized: finalized の block が置き換われば reads_disagree", async () => {
    const setup = honest();
    // 祖先の確かめの後、番号での読み直しが届いた時に、finalized の高さから置き換える。
    const finalized = setup.chain.tags.finalized!;
    reorgOn(setup, (call) => call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === hexOf(finalized), finalized);
    expect(await setup.reader.readAnchor("finalized", far())).toEqual({ kind: "not_yet", reason: "reads_disagree" });
  });

  it("R-c7 1 control: 置き換えが無ければ readAnchor は両方とも anchor を返す", async () => {
    const setup = honest();
    expect(await setup.reader.readAnchor("latest", far())).toMatchObject({ kind: "anchor", anchor: { hash: setup.chain.head().hash } });
    expect(await setup.reader.readAnchor("finalized", far())).toMatchObject({ kind: "anchor", anchor: { number: setup.chain.tags.finalized } });
  });

  for (const [field, patch] of [
    ["parent", { parentHash: hashOf("other parent") }],
    ["timestamp", { timestamp: "0x1" }],
    ["transactions", { transactions: [hashOf("tx:extra")] }],
  ] as const) {
    it(`R-c7 final re-read keeps hash and height but changes the ${field}: reads_disagree`, async () => {
      const setup = honest();
      const head = setup.chain.head();
      setup.stub.override((call) => (call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === hexOf(head.number) ? { result: { ...setup.chain.blockJson(head), ...patch } } : undefined));
      expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
    });
  }
});

describe("独立レビュー R-c 8 回目の probe（R-c8）", () => {
  it("R-c8 fractional budget: timer の 1 ms への切り上げで、操作の期限（端数）の後の答えを受けない", async () => {
    const clock = [0, 0.75];
    let reads = 0;
    const transport: EvidenceRpcTransport = { send: async (body) => JSON.stringify({ jsonrpc: "2.0", id: (JSON.parse(body) as { id: number }).id, result: "0x2105" }) };
    const rpc = createEvidenceRpc(transport, { rpcTimeoutMs: 1000, maxResponseBytes: 1 << 20, now: () => clock[Math.min(reads++, clock.length - 1)]!, policy: POLICY });
    expect(await rpc.request("eth_chainId", [], 0.25)).toEqual({ ok: false, reason: "budget_exhausted" });
    // 期限の内（0.75 < 1.0）なら受ける（対照）。
    reads = 0;
    expect(await rpc.request("eth_chainId", [], 1.0)).toEqual({ ok: true, result: "0x2105" });
  });

  it("R-c8 timestamp ordering alone: 親を辿る途中の block の時刻が anchor より後なら、その先を読まずに「まだ」", async () => {
    const setup = honest();
    const head = setup.chain.head();
    const walked = setup.chain.at(head.number - 2n)!;
    setup.stub.override((call) =>
      call.method === "eth_getBlockByHash" && (call.params as unknown[])[0] === walked.hash ? { result: { ...setup.chain.blockJson(walked), timestamp: hexOf(head.timestamp + 1n) } } : undefined,
    );
    expect(await observe(setup)).toEqual({ kind: "not_yet", reason: "reads_disagree" });
    // 辿ったのは anchor の親と、時刻の違う block の 2 つだけ（その先の祖先の要求は送らない）。
    expect(setup.stub.methods().filter((m) => m === "eth_getBlockByHash").length).toBe(2);
    expect(setup.stub.calls[setup.stub.calls.length - 1]!.method).toBe("eth_getBlockByHash");
  });

  it("R-c8 timestamp ordering alone (lower block first): finalized の時刻が後に読んだ latest より後なら、祖先を辿らずに「まだ」", async () => {
    const setup = honest();
    const finalized = setup.chain.at(setup.chain.tags.finalized!)!;
    setup.stub.override((call) =>
      call.method === "eth_getBlockByNumber" && (call.params as unknown[])[0] === "finalized" ? { result: { ...setup.chain.blockJson(finalized), timestamp: hexOf(setup.chain.head().timestamp + 1n) } } : undefined,
    );
    expect(await setup.reader.readAnchor("finalized", far())).toEqual({ kind: "not_yet", reason: "reads_disagree" });
    expect(setup.stub.methods()).toEqual(["eth_getBlockByNumber", "eth_getBlockByNumber"]);
  });
});

/**
 * 単調な時計を、最後の RPC の答えを解いて確かめた後にだけ期限の後へ進める。1 回目は時計を 0 のまま走らせて RPC の数を数える
 * （数えるのは時計の読みでなく stub に届いた要求なので、読み手の側の確かめの有無に左右されない）。2 回目は、最後の要求が届いた後の
 * 最初の読み（その答えの、解いた後の確かめ）までは 0、その後の読み（操作の終わりの確かめ）から期限の後の値を返す。
 */
async function lateAfterParsing<T>(make: (now: () => number) => Setup, run: (setup: Setup) => Promise<T>): Promise<{ readonly inTime: T; readonly late: T }> {
  const first = make(() => 0);
  const inTime = await run(first);
  const sends = first.stub.calls.length;
  let second: Setup | undefined;
  let readsAfterLast = 0;
  second = make(() => {
    if (second === undefined || second.stub.calls.length < sends) return 0;
    readsAfterLast += 1;
    return readsAfterLast === 1 ? 0 : 1_000_000_000;
  });
  const late = await run(second);
  return { inTime, late };
}
