/**
 * 自前の facilitator の mainnet の形の枠と、本番の拒否（タスク P-T9a。`docs/mainnet-public-i1-design.md` §5.2・§6・§8、`docs/mainnet-public-i1-records.md` §5）。
 *
 * - 実行ファイル（`tools/evm-facilitator.ts` の `main`）は、mainnet を名指す env を、鍵を読む前・lock・chain の I/O・journal・listen・送信の前に拒む。
 * - mainnet の形は、試験の入口（`tools/evm-facilitator-mainnet.ts` の `…ForTest`）と、試験の束・合成の transport（`tests/fixtures/chain-rpc.ts`）でだけ動く。
 * - 鍵はその場で作る試験用の鍵だけ。網には出ない（listen は 127.0.0.1 の使い捨ての port）。
 * - 送信（P-T9c）と gas・費用（P-T9b）は作らない: 送る口は閉じたまま（503 `network_unavailable`）で、準備の口は試験が差し込まない限り「準備なし」。
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { stableJson } from "../../src/core/intent.js";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import {
  createEvmFacilitator,
  listenFacilitator,
  listenMainnetFacilitator,
  main,
  runCli,
  StartupError,
  TRANSFER_TOPIC,
  type AuthorizationUsedLog,
  type ChainIo,
  type EvmFacilitator,
  type FacilitatorJournal,
  type FacilitatorRequest,
  type FacilitatorResponse,
  type Hex,
  type HttpGuard,
  type JournalRecord,
  type MainnetFeeForm,
  type MainnetGasReads,
  type ReceiptView,
  type VerifyResult,
} from "../../tools/evm-facilitator.js";
import { gasOracleOverride, gasOracleState } from "../fixtures/mainnet-gas-oracle.js";
import {
  createMainnetFacilitatorForTest,
  mainnetFacilitatorMaxAmountOf,
  MAINNET_HEAD_MAX_SKEW_SECONDS,
  MAINNET_LISTEN_GRANT_MS,
  startMainnetFacilitatorForTest,
  createProductionMainnetFacilitator,
  productionMainnetEntryRefusalOf,
  PRODUCTION_ENTRY_INJECTION_FIELDS,
  type MainnetChainReads,
  type MainnetFacilitatorEntryOptions,
} from "../../tools/evm-facilitator-mainnet.js";
import { FACILITATOR_MAINNET_REFUSAL, facilitatorEnvSelectsMainnet, MAINNET_FACILITATOR_ENV, SELF_FACILITATOR_NETWORKS } from "../../src/shared/self-facilitator.js";
import { PRODUCTION_DEPLOYMENT_CONSTANTS, type DeploymentConstants } from "../../src/deployment-constants.js";
import { readSettleReply, readVerifyReply } from "../../src/shared/facilitator-profile.js";
import { mainnetRuntimeConfigOfDocument } from "../../src/config-mainnet.js";
import { MAINNET_PRODUCTION_OVERRIDE_REFUSAL, PRODUCTION_ENTRY_OVERRIDE_REFUSAL, assertNoTestOverridesOnProductionMainnet, startProductionRouter, startRouter, testOverrideKeysOf, testOverrideNamesPresentIn } from "../../src/main.js";
import { INBOUND_EVIDENCE_RPC_URL_ENV, INBOUND_FACILITATOR_TOKEN_ENV } from "../../src/deployment-constants.js";
import { ROUTER_PROCESS_MAINNET_REFUSAL, routerProcessMainnetRefusalOf, X402_OUTBOUND_NETWORK_ENV } from "../../tools/rails-entry.js";
import { ChainRpcStub, StubChain, STUB_IMPLEMENTATION_SLOT, wordOfAddress, wordOfUint } from "../fixtures/chain-rpc.js";
import { MAINNET_NETWORK, MAINNET_USDC, TEST_MAINNET_SHAPE_CONSTANTS, validMainnetRaw } from "../fixtures/mainnet-shape-config.js";

const NETWORK = MAINNET_NETWORK;
const NOW_S = 1_800_000_000;
const NOW_MS = NOW_S * 1000;
const LATEST = 30_000_000n;
const FROM = "0xfCea8a897Af225BD00cf815Bf41966CA6Bf60bF1";
const ROUTER_PAYTO = "0x1111111111111111111111111111111111111111";
const ROUTER_SIGNER = "0x2222222222222222222222222222222222222222";
const ROUTER_REFUND = "0x3333333333333333333333333333333333333333";
const TESTNET_SIGNER = "0x4444444444444444444444444444444444444444";
const OTHER_PAYTO = "0x5555555555555555555555555555555555555555";
const OP_TOKEN = "op-token-0123456789abcdefghijklmnopqrstuv";
const READY_TOKEN = "ready-token-0123456789abcdefghijklmnopqr";
const RPC_URL = "https://send-rpc.example.invalid/v1/RPC-SECRET-KEY";
const EIP1967_IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
/** 束の origin の port（`TEST_FACILITATOR_ORIGIN`）。listen しない試験の `Host` に使う。 */
const BUNDLE_PORT = 18402;

const nonceOf = (i: number): Hex => `0x${i.toString(16).padStart(64, "0")}`;
const hashOf = (i: number): Hex => `0x${(0xfeed00 + i).toString(16).padStart(64, "0")}`;
const topicOf = (a: string): string => `0x${"0".repeat(24)}${a.slice(2).toLowerCase()}`;
const expectation = { network: NETWORK, payer: FROM };

/* ───────────────────────── env の記録 */

interface RecordingEnv {
  readonly env: NodeJS.ProcessEnv;
  /** 値を読んだ env の名前（`get` の順）。名前の一覧（`Object.keys`）は数えない。 */
  readonly reads: string[];
}

function recordingEnv(values: Record<string, string>): RecordingEnv {
  const reads: string[] = [];
  const env = new Proxy({ ...values } as NodeJS.ProcessEnv, {
    get(target, name, receiver) {
      if (typeof name === "string") reads.push(name);
      return Reflect.get(target, name, receiver) as unknown;
    },
  });
  return { env, reads };
}

/* ───────────────────────── 合成の chain（settle の読み取りと SDK の verify） */

interface Reads {
  readonly io: MainnetChainReads;
  readonly calls: string[];
  readonly used: Set<string>;
  readonly usedLogs: AuthorizationUsedLog[];
  readonly receipts: Map<string, ReceiptView>;
  sdk: () => Promise<VerifyResult>;
}

function transferReceipt(o: { to?: string; value?: bigint; count?: number; block?: bigint } = {}): ReceiptView {
  const log = { address: MAINNET_USDC, topics: [TRANSFER_TOPIC, topicOf(FROM), topicOf(o.to ?? ROUTER_PAYTO)], data: `0x${(o.value ?? 100_000n).toString(16).padStart(64, "0")}` };
  // receipt の block は log の block と同じ（P-T9c: 別の取引の実行の証明は 2 つが違えば食い違いとする）。
  return { status: "success", blockNumber: o.block ?? LATEST - 10n, gasUsed: 86_000n, effectiveGasPrice: 10_000_000n, logs: Array.from({ length: o.count ?? 1 }, () => log) };
}

function reads(): Reads {
  const r: Reads = {
    calls: [],
    used: new Set(),
    usedLogs: [],
    receipts: new Map(),
    sdk: async () => ({ isValid: true, payer: FROM }),
    io: undefined as unknown as MainnetChainReads,
  };
  const log = <T>(name: string, v: T): T => {
    r.calls.push(name);
    return v;
  };
  (r as { io: MainnetChainReads }).io = {
    maxLogRange: 5_000n,
    reader: {
      authorizationState: async (_a, _f, nonce) => log("authorizationState", r.used.has(nonce.toLowerCase())),
      blockNumber: async () => log("blockNumber", LATEST),
      blockTimestamp: async (n) => log("blockTimestamp", NOW_S - Number((LATEST - n) / 5n)),
      authorizationUsedLogs: async (_a, _f, _n, from, to) => log("getLogs", r.usedLogs.filter((l) => l.blockNumber >= from && l.blockNumber <= to)),
      receipt: async (hash) => log("receipt", r.receipts.get(hash)),
      waitForReceipt: async (hash) => log("waitForReceipt", r.receipts.get(hash)),
      feesPerGas: async () => log("feesPerGas", { maxFeePerGas: 10_000_000n, maxPriorityFeePerGas: 1n }),
      estimateTransferGas: async () => log("estimateGas", 88_000n),
      // 入れた額の通算の枠（0.002 ETH。P-T9b）の内の残高。
      nativeBalance: async () => log("balance", 10n ** 15n),
    },
    verify: async () => {
      r.calls.push("sdkVerify");
      return await r.sdk();
    },
  };
  return r;
}

/** この authorization を「使用済み」にし、ちょうど 1 つの一致する `Transfer` を持つ取引を置く（照合が 200 を返す形）。 */
function markUsed(r: Reads, nonce: Hex, o: { to?: string; value?: bigint; count?: number; block?: bigint } = {}): Hex {
  const hash = hashOf(Number(BigInt(nonce) % 1000n));
  r.used.add(nonce.toLowerCase());
  r.usedLogs.push({ transactionHash: hash, blockNumber: o.block ?? LATEST - 10n });
  r.receipts.set(hash, transferReceipt({ ...o, block: o.block ?? LATEST - 10n }));
  return hash;
}

/* ───────────────────────── 要求 */

function body(o: { amount?: string; payTo?: string; nonce?: Hex; validBefore?: number; network?: string; asset?: string; domain?: { name: string; version: string } } = {}): Record<string, unknown> {
  const amount = o.amount ?? "100000";
  const payTo = o.payTo ?? ROUTER_PAYTO;
  const requirements = { scheme: "exact", network: o.network ?? NETWORK, asset: o.asset ?? MAINNET_USDC, amount, payTo, maxTimeoutSeconds: 60, extra: o.domain ?? { name: "USD Coin", version: "2" } };
  const authorization = { from: FROM, to: payTo, value: amount, validAfter: "0", validBefore: String(o.validBefore ?? NOW_S + 3_000), nonce: o.nonce ?? nonceOf(1) };
  return { x402Version: 2, paymentPayload: { x402Version: 2, accepted: requirements, payload: { authorization, signature: `0x${"11".repeat(65)}` } }, paymentRequirements: requirements };
}

function request(method: string, url: string, payload: unknown, token: string | undefined, port = BUNDLE_PORT): FacilitatorRequest {
  return {
    method,
    url,
    headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
    body: payload === undefined ? "" : JSON.stringify(payload),
  };
}

/* ───────────────────────── 試験の入口の組み立て */

interface FakeJournal extends FacilitatorJournal {
  records: JournalRecord[];
}
function fakeJournal(initial: readonly JournalRecord[] = []): FakeJournal {
  const j: FakeJournal = {
    records: [...initial],
    load: async () => [...j.records],
    append: async (record) => {
      j.records.push(record);
    },
  };
  return j;
}

interface Signer {
  readonly key: Hex;
  readonly address: string;
}
function signer(): Signer {
  const key = generatePrivateKey();
  return { key, address: privateKeyToAccount(key).address };
}

function mainnetEnv(s: Signer, patch: Record<string, string | undefined> = {}): Record<string, string> {
  const base: Record<string, string | undefined> = {
    [MAINNET_FACILITATOR_ENV.networks]: NETWORK,
    [MAINNET_FACILITATOR_ENV.rpcUrl]: RPC_URL,
    [MAINNET_FACILITATOR_ENV.token]: OP_TOKEN,
    [MAINNET_FACILITATOR_ENV.readinessToken]: READY_TOKEN,
    [MAINNET_FACILITATOR_ENV.key]: s.key,
    [MAINNET_FACILITATOR_ENV.expectedSigner]: s.address,
    [MAINNET_FACILITATOR_ENV.payTo]: ROUTER_PAYTO,
    [MAINNET_FACILITATOR_ENV.routerAddresses]: [ROUTER_SIGNER, ROUTER_PAYTO, ROUTER_REFUND].join(","),
    [MAINNET_FACILITATOR_ENV.testnetAddresses]: TESTNET_SIGNER,
    ...patch,
  };
  return Object.fromEntries(Object.entries(base).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

/** head が今（`NOW_S`）の、正しい Base の USDC と、Jovian の手数料の口（P-T9b）を見せる合成の chain。 */
function preflightStub(): ChainRpcStub {
  const chain = new StubChain({ firstNumber: LATEST - 20n, firstTimestamp: BigInt(NOW_S - 20) });
  chain.mineMany(20);
  const stub = new ChainRpcStub(chain);
  stub.override(gasOracleOverride(gasOracleState()));
  return stub;
}

/** 核へ直接渡す手数料の口（P-T9b。Jovian・運用者の手数料 0・L1 の上限 1e9 wei）。 */
const JOVIAN_FORM: MainnetFeeForm = { ecotone: true, fjord: true, isthmus: true, jovian: true, operatorFeeScalar: 0n, operatorFeeConstant: 0n };
const fixedGasReads = (): MainnetGasReads => ({ startForm: JOVIAN_FORM, snapshot: async () => ({ form: JOVIAN_FORM, l1UpperBoundWei: 1_000_000_000n, headTimestampSeconds: BigInt(NOW_S) }), firstStartBalance: async () => 1_000_000_000_000_000n });

interface Frame {
  readonly s: Signer;
  readonly r: Reads;
  readonly stub: ChainRpcStub;
  readonly journal: FakeJournal;
  readonly events: Array<Readonly<Record<string, unknown>>>;
  readonly transports: string[];
  readonly created: Awaited<ReturnType<typeof createMainnetFacilitatorForTest>>;
  verify(b: unknown, token?: string): Promise<FacilitatorResponse>;
  settle(b: unknown, token?: string): Promise<FacilitatorResponse>;
  ready(token?: string): Promise<FacilitatorResponse>;
}

function entryOptions(o: { s?: Signer; r?: Reads; stub?: ChainRpcStub; journal?: FakeJournal; clock?: { now(): number }; envPatch?: Record<string, string | undefined>; ready?: boolean; constants?: DeploymentConstants; events?: Array<Readonly<Record<string, unknown>>>; transports?: string[] } = {}): MainnetFacilitatorEntryOptions & { s: Signer; r: Reads; stub: ChainRpcStub; journal: FakeJournal } {
  const s = o.s ?? signer();
  const r = o.r ?? reads();
  const stub = o.stub ?? preflightStub();
  const journal = o.journal ?? fakeJournal();
  const events = o.events ?? [];
  const transports = o.transports ?? [];
  return {
    s,
    r,
    stub,
    journal,
    constants: o.constants ?? TEST_MAINNET_SHAPE_CONSTANTS,
    // journal の lock（P-T9b R1 #4）。この試験は lock の競合を見ない（gas の試験が実の lock で見る）。
    lock: () => ({ release: () => {} }),
    // 最初の起動の申告した入れた額（P-T9b R2 should-fix (a)）= 合成の chain の確かめた頭の残高（`gasOracleState` の既定）。
    initialFundedWei: 1_000_000_000_000_000n,
    env: mainnetEnv(s, o.envPatch),
    transportOf: (url) => {
      transports.push(url);
      return stub.transport();
    },
    chainIoOf: () => r.io,
    clock: o.clock ?? { now: () => NOW_MS },
    log: (event) => events.push(event),
    ...(o.ready === undefined ? {} : { readinessForTest: () => o.ready === true }),
  };
}

async function frame(o: Parameters<typeof entryOptions>[0] = {}): Promise<Frame> {
  const events: Array<Readonly<Record<string, unknown>>> = [];
  const transports: string[] = [];
  const options = entryOptions({ ...o, events, transports });
  const created = await createMainnetFacilitatorForTest(options);
  return {
    s: options.s,
    r: options.r,
    stub: options.stub,
    journal: options.journal,
    events,
    transports,
    created,
    verify: (b, token = OP_TOKEN) => created.facilitator.handle(request("POST", "/verify", b, token), created.guard),
    settle: (b, token = OP_TOKEN) => created.facilitator.handle(request("POST", "/settle", b, token), created.guard),
    ready: (token = READY_TOKEN) => created.facilitator.handle(request("GET", "/ready", undefined, token), created.guard),
  };
}

/* ───────────────────────── listen の数 */

let listenSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  listenSpy = vi.spyOn(http.Server.prototype, "listen");
});
afterEach(() => {
  vi.restoreAllMocks();
});

/* ═════════════════════════ 1. 実行ファイルの本番の拒否 */

describe("standalone refuses mainnet（実行ファイル `main`: 鍵を読む前、lock・chain の I/O・journal・listen・送信の前）", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "fac-mainnet-refusal-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const testnetEnv = (): Record<string, string> => ({
    EVM_FACILITATOR_KEY: generatePrivateKey(),
    EVM_FACILITATOR_TOKEN: "t".repeat(40),
    EVM_FACILITATOR_NETWORKS: "eip155:84532",
    EVM_FACILITATOR_PAYTO_ALLOWLIST: ROUTER_PAYTO,
    EVM_FACILITATOR_GAS_CAP_84532: "1000000000000000",
    EVM_FACILITATOR_JOURNAL: path.join(dir, "journal.ndjson"),
    EVM_FACILITATOR_PORT: "1",
  });

  test.each([
    ["the network list names 8453", { EVM_FACILITATOR_NETWORKS: "eip155:8453" }],
    ["the network list mixes 8453 with a testnet", { EVM_FACILITATOR_NETWORKS: "eip155:84532,eip155:8453" }],
    ["the network list names the other mainnet (4217)", { EVM_FACILITATOR_NETWORKS: "eip155:4217" }],
    ["a per-chain env names 8453", { EVM_FACILITATOR_GAS_CAP_8453: "1", EVM_FACILITATOR_RPC_8453: "https://rpc.example.invalid" }],
    ["a mainnet-shape env is present beside a testnet config", { [MAINNET_FACILITATOR_ENV.rpcUrl]: RPC_URL }],
  ])("standalone refuses mainnet: %s — key reads 0, lock 0, chain I/O 0, journal 0, listen 0, send 0", async (_label, extra) => {
    const { env, reads: envReads } = recordingEnv({ ...testnetEnv(), ...extra });
    let locks = 0;
    let chainIos = 0;
    let journals = 0;
    let sends = 0;
    listenSpy.mockImplementation(() => {
      throw new Error("listen is blocked in this test");
    });
    const out = { stdout: vi.fn(), stderr: vi.fn() };
    const deps = {
      lock: () => {
        locks += 1;
        return { release() {} };
      },
      chainIoOf: async (): Promise<ChainIo> => {
        chainIos += 1;
        const r = reads();
        return { ...r.io, maxFeePerGas: 1n, gasCap: 1n, maxSettleGas: 1n, writer: { address: TESTNET_SIGNER as Hex, transferWithAuthorization: async () => ((sends += 1), hashOf(1)) } };
      },
      journalOf: () => {
        journals += 1;
        return { ...fakeJournal(), close: async () => {} };
      },
    };
    const error = await main(env, out, deps).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(StartupError);
    expect((error as Error).message).toBe(FACILITATOR_MAINNET_REFUSAL);
    // 値を読んだ env は、network の一覧だけ（鍵・token・RPC・journal の値は読まない）。
    expect(envReads.filter((name) => name !== "EVM_FACILITATOR_NETWORKS")).toEqual([]);
    expect({ locks, chainIos, journals, sends, listens: listenSpy.mock.calls.length }).toEqual({ locks: 0, chainIos: 0, journals: 0, sends: 0, listens: 0 });
    // CLI は固定の 1 行だけ（値は出さない）。
    const cli = { stdout: vi.fn(), stderr: vi.fn() };
    expect(await runCli(recordingEnv({ ...testnetEnv(), ...extra }).env, cli, deps)).toBe(1);
    expect(cli.stderr.mock.calls.map((c) => c[0])).toEqual([`evm-facilitator: ${FACILITATOR_MAINNET_REFUSAL}\n`]);
    expect(cli.stdout).not.toHaveBeenCalled();
  });

  test("testnet だけの env は mainnet と判定しない（判定は名前と network の一覧だけを読む）", () => {
    const { env, reads: envReads } = recordingEnv(testnetEnv());
    expect(facilitatorEnvSelectsMainnet(env)).toBe(false);
    expect(envReads).toEqual(["EVM_FACILITATOR_NETWORKS"]);
  });

  test("testnet の形は 8453 を拒む（核の組み立て: testnet の集合に無い network）", () => {
    expect(SELF_FACILITATOR_NETWORKS.has(NETWORK)).toBe(false);
    const r = reads();
    const io: ChainIo = { ...r.io, maxFeePerGas: 1n, gasCap: 1n, maxSettleGas: 1n, writer: { address: TESTNET_SIGNER as Hex, transferWithAuthorization: async () => hashOf(1) } };
    expect(() => createEvmFacilitator({ networks: [NETWORK], chains: new Map([[NETWORK, io]]), journal: fakeJournal(), payToAllowlist: [ROUTER_PAYTO] })).toThrow(/not one of the EVM testnets/);
  });
});

/* ═════════════════════════ 2. 試験の入口: 束・env・混在 */

describe("mainnet の形は試験の束でだけ動く（本番の束は env を読む前に拒む）", () => {
  test("本番の束: env を 1 つも読まず、transport・chain の読み取り・listen は 0 回", async () => {
    const s = signer();
    const { env, reads: envReads } = recordingEnv(mainnetEnv(s));
    let transports = 0;
    let chainIos = 0;
    const options: MainnetFacilitatorEntryOptions = {
      ...entryOptions({ s }),
      constants: PRODUCTION_DEPLOYMENT_CONSTANTS,
      env,
      transportOf: () => {
        transports += 1;
        throw new Error("no transport");
      },
      chainIoOf: () => {
        chainIos += 1;
        throw new Error("no chain");
      },
    };
    await expect(startMainnetFacilitatorForTest({ ...options, listenPortForTest: 0 })).rejects.toThrow(FACILITATOR_MAINNET_REFUSAL);
    expect({ envReads, transports, chainIos, listens: listenSpy.mock.calls.length }).toEqual({ envReads: [], transports: 0, chainIos: 0, listens: 0 });
  });
});

describe("mixed with testnet（testnet の network・env と混ぜたら起動しない）", () => {
  test.each([
    ["mixed with testnet: the mainnet network list adds 84532", { [MAINNET_FACILITATOR_ENV.networks]: `${NETWORK},eip155:84532` }],
    ["mixed with testnet: the mainnet network list names only a testnet", { [MAINNET_FACILITATOR_ENV.networks]: "eip155:84532" }],
    ["mixed with testnet: a testnet facilitator env is present", { EVM_FACILITATOR_NETWORKS: "eip155:84532" }],
    ["mixed with testnet: a testnet facilitator key is present", { EVM_FACILITATOR_KEY: "0x" + "ab".repeat(32) }],
  ])("%s → 鍵を読む前に拒み、transport は 0 回", async (_label, patch) => {
    const s = signer();
    const { env, reads: envReads } = recordingEnv(mainnetEnv(s, patch));
    const transports: string[] = [];
    await expect(createMainnetFacilitatorForTest({ ...entryOptions({ s, transports }), env })).rejects.toThrow("mainnet_mixed_with_testnet");
    expect(envReads).not.toContain(MAINNET_FACILITATOR_ENV.key);
    expect(transports).toEqual([]);
  });

  test("mixed with testnet: 核（frame）も、mainnet の network だけを受ける（testnet の network との混在・testnet だけ・知らない network を拒む）", () => {
    const build = (networks: string[]) => () => coreOf({ networks });
    expect(build([NETWORK, "eip155:84532"])).toThrow(/mixed with testnet/);
    expect(build(["eip155:84532"])).toThrow(/mixed with testnet/);
    expect(build(["eip155:4217"])).toThrow(/mixed with testnet/);
    expect(build([NETWORK])).not.toThrow();
    // 受取先の許可の一覧は Router の受取先の 1 つだけ。
    expect(() => coreOf({ payTo: [ROUTER_PAYTO, OTHER_PAYTO] })).toThrow(/exactly one payTo/);
  });
});

/* ═════════════════════════ 2b. 核の API そのもの（試験の入口を通さない）: mainnet の形の核は呼ぶ側の値に依らず自分の不変を守る */

/** 核を直接組む（試験の入口を通さない）。`frameExtra` は呼ぶ側が足す欄（核は受けない）。 */
function coreOf(o: { networks?: string[]; payTo?: string[]; frameExtra?: Record<string, unknown>; ready?: boolean; r?: Reads; journal?: FakeJournal } = {}) {
  const r = o.r ?? reads();
  const networks = o.networks ?? [NETWORK];
  const io: ChainIo = {
    ...r.io,
    maxFeePerGas: 1n,
    gasCap: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.gas.maxCumulativeSpendWei,
    maxSettleGas: 1n,
    mainnetGas: fixedGasReads(),
    writer: { address: TESTNET_SIGNER as Hex, transferWithAuthorization: async () => hashOf(1) },
  };
  const frameValue = { kind: "mainnet", ready: () => o.ready ?? true, ...(o.frameExtra ?? {}) } as never;
  return createEvmFacilitator({
    networks,
    chains: new Map(networks.map((n) => [n, io])),
    journal: o.journal ?? fakeJournal(),
    payToAllowlist: o.payTo ?? [ROUTER_PAYTO],
    clock: { now: () => NOW_MS },
    frame: frameValue,
  });
}

const coreGuard = (o: { token?: string; readinessToken?: string | undefined } = {}): HttpGuard => ({
  token: o.token ?? OP_TOKEN,
  port: () => BUNDLE_PORT,
  ...("readinessToken" in o ? (o.readinessToken === undefined ? {} : { readinessToken: o.readinessToken }) : { readinessToken: READY_TOKEN }),
});

describe("核の API: 枠の network・上限・bind・token は核が決める", () => {
  test("独立に選んだ 4217 の枠（network の欄つき）は組めない", () => {
    expect(() => coreOf({ networks: ["eip155:4217"], frameExtra: { network: "eip155:4217", maxAmount: 103_000n } })).toThrow(/mainnet frame/);
  });

  test("呼ぶ側が上限を差し込めない（103001・1 のどちらの欄も拒む）。核の上限は承認した束の計算の 103,000", async () => {
    expect(() => coreOf({ frameExtra: { network: NETWORK, maxAmount: 103_001n } })).toThrow(/mainnet frame/);
    expect(() => coreOf({ frameExtra: { maxAmount: 1n } })).toThrow(/mainnet frame/);
    const core = coreOf();
    await core.start();
    const over = await core.handle(request("POST", "/verify", body({ amount: "103001", nonce: nonceOf(40) }), OP_TOKEN), coreGuard());
    expect(over).toEqual({ status: 400, body: { isValid: false, invalidReason: "amount_out_of_range" } });
    const exact = await core.handle(request("POST", "/verify", body({ amount: "103000", nonce: nonceOf(41) }), OP_TOKEN), coreGuard());
    expect(exact).toEqual({ status: 200, body: { isValid: true, payer: FROM } });
  });

  test("準備の口の token が無い・2 つの token が同じ guard では、どの口も 403", async () => {
    const core = coreOf();
    await core.start();
    for (const guard of [coreGuard({ readinessToken: undefined }), coreGuard({ readinessToken: OP_TOKEN })]) {
      expect(await core.handle(request("POST", "/verify", body({ nonce: nonceOf(42) }), OP_TOKEN), guard)).toEqual({ status: 403, body: { error: "forbidden" } });
      expect(await core.handle(request("GET", "/ready", undefined, OP_TOKEN), guard)).toEqual({ status: 403, body: { error: "forbidden" } });
    }
  });

  test("listen: mainnet の核は、準備の口の token を省いても 0.0.0.0・127.0.0.1 のどちらにも bind しない（listen 0 回）", async () => {
    listenSpy.mockImplementation(() => {
      throw new Error("listen is blocked in this test");
    });
    const core = coreOf();
    await core.start();
    await expect(listenFacilitator(core, OP_TOKEN, 0, "0.0.0.0")).rejects.toThrow(/mainnet frame/);
    await expect(listenFacilitator(core, OP_TOKEN, 0, "127.0.0.1")).rejects.toThrow(/mainnet frame/);
    await expect(listenMainnetFacilitator(core, OP_TOKEN, 0, "0.0.0.0")).rejects.toThrow(/mainnet frame: bind/);
    await expect(listenMainnetFacilitator(core, OP_TOKEN, 0, "127.0.0.1")).rejects.toThrow(/mainnet frame: bind/);
    await expect(listenMainnetFacilitator(core, OP_TOKEN, 0, "0.0.0.0", READY_TOKEN)).rejects.toThrow(/mainnet frame: bind/);
    expect(listenSpy.mock.calls.length).toBe(0);
  });

  test("listen: 直接組んだ mainnet の核は、形どおりの 2 つの token と 127.0.0.1 でも、起動の確かめを通っていなければ bind しない（listen 0 回）", async () => {
    const core = coreOf();
    await core.start();
    await expect(listenMainnetFacilitator(core, OP_TOKEN, 0, "127.0.0.1", READY_TOKEN)).rejects.toThrow(/mainnet frame: no current preflight/);
    expect(listenSpy.mock.calls.length).toBe(0);
  });

  // P-T13b の 8: 待ち受けの許可を出せる者を絞る。
  test("待ち受けの許可を出す口は、入口が読み込みの時に取った 1 つだけ: 後から取れば投げる。許可を出す関数は公開していない", async () => {
    const core = await import("../../tools/evm-facilitator.js");
    const entry = await import("../../tools/evm-facilitator-mainnet.js");
    // 入口（この file が import している）が、もう取っている。
    expect(() => core.claimMainnetListenGrantor()).toThrow(/the listen grantor was already claimed/);
    expect(() => core.claimMainnetListenGrantor()).toThrow(/the listen grantor was already claimed/);
    for (const exported of [core, entry]) {
      const names = Object.keys(exported);
      expect(names.filter((name) => /grantMainnetListen|revokeMainnetListen|LISTEN_GRANTOR/.test(name))).toEqual([]);
      // 口そのもの（`grant` と `revoke` を持つ object）を値として出している公開の名前も無い。
      expect(names.filter((name) => typeof (exported as Record<string, unknown>)[name] === "object" && (exported as Record<string, unknown>)[name] !== null && "grant" in ((exported as Record<string, unknown>)[name] as object))).toEqual([]);
    }
  });

  test("新しい実体: 口は 1 度だけ・凍っている。入口より先に取られていれば、入口は読み込めない（起動しない）", async () => {
    vi.resetModules();
    try {
      const fresh = await import("../../tools/evm-facilitator.js");
      const grantor = fresh.claimMainnetListenGrantor();
      expect(Object.isFrozen(grantor)).toBe(true);
      expect(Object.keys(grantor).sort()).toEqual(["grant", "revoke"]);
      expect(() => fresh.claimMainnetListenGrantor()).toThrow(/the listen grantor was already claimed/);
      // mainnet の形の核でない object には許可を出せない。
      expect(() => grantor.grant({} as never, { clock: { now: () => 0 }, validMs: 1, recheck: async () => {} })).toThrow(/only for a mainnet core/);
      await expect(import("../../tools/evm-facilitator-mainnet.js")).rejects.toThrow(/the listen grantor was already claimed/);
    } finally {
      vi.resetModules();
    }
  });

  test("listen: Server を返す `listenFacilitator` は、許可のある mainnet の核でも受けない（mainnet は閉じるだけの口を返す道だけ）", async () => {
    const created = await createMainnetFacilitatorForTest(entryOptions({}));
    await expect(listenFacilitator(created.facilitator, OP_TOKEN, 0, "127.0.0.1", READY_TOKEN)).rejects.toThrow(/mainnet frame: a mainnet core listens only through listenMainnetFacilitator/);
    expect(listenSpy.mock.calls.length).toBe(0);
  });

  test("起動時の未解決の記録: 核は chain を読まず（旧い照合をしない）、network を保留にする。verify は 503、settle は 503 `network_held`、送出 0 回", async () => {
    const nonce = nonceOf(43);
    const key = [NETWORK, MAINNET_USDC.toLowerCase(), FROM.toLowerCase(), nonce].join("|");
    const journal = fakeJournal([
      // 入れた額（P-T9b R1 #1）= 合成の chain の残高（未解決の予約は勘定の範囲の内）。
      // 署名者（P-T9b R3 #3）= 直接組んだ核の writer。
      { type: "gas_cap_init", network: NETWORK, capWei: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.gas.maxCumulativeSpendWei.toString(), fundedWei: "1000000000000000", signer: TESTNET_SIGNER, at: NOW_MS },
      { type: "submit_intent", key, fingerprint: `sha256:${"00".repeat(32)}`, network: NETWORK, asset: MAINNET_USDC, from: FROM, to: ROUTER_PAYTO, value: "100000", nonce, validAfter: "0", validBefore: String(NOW_S + 3000), gasReservedWei: "2", executionReservedWei: "1", l1ReservedWei: "1", at: NOW_MS },
      { type: "submitted", key, hash: hashOf(43), at: NOW_MS },
    ]);
    const r = reads();
    const core = coreOf({ r, journal });
    await core.start();
    // 起動時に読むのは残高だけ（勘定の範囲の検査。P-T9b R1 #1）。旧い照合（receipt・nonce の使用）は読まない。
    expect(r.calls).toEqual(["balance"]);
    expect(core.heldNetworks()).toEqual([NETWORK]);
    expect(await core.handle(request("POST", "/verify", body({ nonce: nonceOf(44) }), OP_TOKEN), coreGuard())).toEqual({ status: 503, body: { isValid: false, invalidReason: "facilitator_not_ready" } });
    expect(await core.handle(request("POST", "/settle", body({ nonce: nonceOf(45) }), OP_TOKEN), coreGuard())).toEqual({ status: 503, body: { success: false, errorReason: "network_held", network: NETWORK } });
    expect(journal.records.length).toBe(3);
  });

  // P-T9c（Codex 10 #1）: mainnet の形の 200 は、この process の自分の結び付けた receipt（送った process の結び付け・起動の復旧の結び直し）
  // だけ。印の無い journal の結果の行（旧い形・別の取引の hash）は勘定には入るが、その hash で 200 を返さない。
  test("印の無い journal の意図と、別の取引の hash の `settled`、authorization は使用済み → settle は 500 `authorization_used_unmatched`（200 にしない）", async () => {
    const nonce = nonceOf(48);
    const key = [NETWORK, MAINNET_USDC.toLowerCase(), FROM.toLowerCase(), nonce].join("|");
    // 記録の指紋は、この要求の指紋（`identify` と同じ求め方。同じ要求の再送として結果の行を引く）。
    const paid = body({ nonce }) as Record<string, unknown>;
    const fingerprint = `sha256:${createHash("sha256").update(stableJson({ paymentPayload: paid["paymentPayload"], paymentRequirements: paid["paymentRequirements"] }), "utf8").digest("hex")}`;
    const journal = fakeJournal([
      // 入れた額 = 合成の chain の残高 + 記録した実費（勘定の範囲の内: 断る理由は印の無いことだけ）。
      { type: "gas_cap_init", network: NETWORK, capWei: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.gas.maxCumulativeSpendWei.toString(), fundedWei: "1000000000000002", signer: TESTNET_SIGNER, at: NOW_MS },
      { type: "submit_intent", key, fingerprint, network: NETWORK, asset: MAINNET_USDC, from: FROM, to: ROUTER_PAYTO, value: "100000", nonce, validAfter: "0", validBefore: String(NOW_S + 3000), gasReservedWei: "2", executionReservedWei: "1", l1ReservedWei: "1", at: NOW_MS },
      { type: "settled", key, hash: hashOf(48), blockNumber: String(LATEST - 10n), via: "receipt", gasUsedWei: "2", executionWei: "1", l1FeeWei: "1", at: NOW_MS },
    ] as JournalRecord[]);
    const r = reads();
    r.used.add(nonce.toLowerCase());
    const core = coreOf({ r, journal });
    await core.start();
    const reply = await core.handle(request("POST", "/settle", paid, OP_TOKEN), coreGuard());
    expect(reply).toEqual({ status: 500, body: { success: false, errorReason: "authorization_used_unmatched", network: NETWORK } });
    expect(journal.records.length).toBe(3);
  });

  // P-T9c（Codex 9 の後の決定）: mainnet の形の核は自分でない取引の実行を成功にしない（以前は大文字の hash を小文字にそろえて 200）。
  test("照合した tx の hash: 大文字の hex でも、形の違う hash でも、成功にしない（500 → unknown）", async () => {
    const r = reads();
    const upper = `0x${"AB".repeat(32)}` as Hex;
    const core = coreOf({ r });
    await core.start();
    r.used.add(nonceOf(46).toLowerCase());
    r.usedLogs.push({ transactionHash: upper, blockNumber: LATEST - 10n });
    r.receipts.set(upper, transferReceipt());
    const reply = await core.handle(request("POST", "/settle", body({ nonce: nonceOf(46) }), OP_TOKEN), coreGuard());
    expect(reply).toEqual({ status: 500, body: { success: false, errorReason: "authorization_used_unmatched", network: NETWORK } });
    expect(readSettleReply(reply, expectation).kind).toBe("unknown");
    const r2 = reads();
    const core2 = coreOf({ r: r2 });
    await core2.start();
    const short = "0x1234" as Hex;
    r2.used.add(nonceOf(47).toLowerCase());
    r2.usedLogs.push({ transactionHash: short, blockNumber: LATEST - 10n });
    r2.receipts.set(short, transferReceipt());
    const bad = await core2.handle(request("POST", "/settle", body({ nonce: nonceOf(47) }), OP_TOKEN), coreGuard());
    expect(bad).toEqual({ status: 500, body: { success: false, errorReason: "authorization_used_unmatched", network: NETWORK } });
    expect(readSettleReply(bad, expectation).kind).toBe("unknown");
  });
});

describe("env の検査（値は出さない。RPC は env で必須・既定なし）", () => {
  test.each([
    ["RPC の URL が無い", { [MAINNET_FACILITATOR_ENV.rpcUrl]: undefined }, `mainnet_env_invalid:${MAINNET_FACILITATOR_ENV.rpcUrl}`],
    ["RPC の URL が http", { [MAINNET_FACILITATOR_ENV.rpcUrl]: "http://send-rpc.example.invalid/v1" }, `mainnet_env_invalid:${MAINNET_FACILITATOR_ENV.rpcUrl}`],
    ["RPC の URL に userinfo", { [MAINNET_FACILITATOR_ENV.rpcUrl]: "https://user:pw@send-rpc.example.invalid/v1" }, `mainnet_env_invalid:${MAINNET_FACILITATOR_ENV.rpcUrl}`],
    ["token が短い", { [MAINNET_FACILITATOR_ENV.token]: "short" }, `mainnet_env_invalid:${MAINNET_FACILITATOR_ENV.token}`],
    ["準備の口の token が無い", { [MAINNET_FACILITATOR_ENV.readinessToken]: undefined }, `mainnet_env_invalid:${MAINNET_FACILITATOR_ENV.readinessToken}`],
    ["2 つの token が同じ", { [MAINNET_FACILITATOR_ENV.readinessToken]: OP_TOKEN }, "mainnet_tokens_not_distinct"],
    ["bind が 0.0.0.0", { [MAINNET_FACILITATOR_ENV.bind]: "0.0.0.0" }, "mainnet_bind_not_loopback"],
    ["bind が localhost", { [MAINNET_FACILITATOR_ENV.bind]: "localhost" }, "mainnet_bind_not_loopback"],
    ["受取先が 2 つ", { [MAINNET_FACILITATOR_ENV.payTo]: `${ROUTER_PAYTO},${OTHER_PAYTO}` }, `mainnet_env_invalid:${MAINNET_FACILITATOR_ENV.payTo}`],
    ["Router のアドレスが無い", { [MAINNET_FACILITATOR_ENV.routerAddresses]: undefined }, `mainnet_env_invalid:${MAINNET_FACILITATOR_ENV.routerAddresses}`],
    ["testnet のアドレスが無い", { [MAINNET_FACILITATOR_ENV.testnetAddresses]: undefined }, `mainnet_env_invalid:${MAINNET_FACILITATOR_ENV.testnetAddresses}`],
    ["鍵の形が違う", { [MAINNET_FACILITATOR_ENV.key]: "0x1234" }, `mainnet_env_invalid:${MAINNET_FACILITATOR_ENV.key}`],
    ["知らない mainnet の env", { EVM_FACILITATOR_MAINNET_SOMETHING: "1" }, "mainnet_env_unknown"],
  ])("%s → 固定の文で拒み、transport は 0 回", async (_label, patch, message) => {
    const transports: string[] = [];
    const error = await createMainnetFacilitatorForTest(entryOptions({ envPatch: patch, transports })).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(StartupError);
    expect((error as Error).message).toBe(message);
    expect((error as Error).message).not.toContain("RPC-SECRET-KEY");
    expect(transports).toEqual([]);
  });

  test("transport は env の RPC の URL で 1 回だけ作る（試験の transport。既定の URL は無い）", async () => {
    const f = await frame();
    expect(f.transports).toEqual([RPC_URL]);
  });
});

/* ═════════════════════════ 3. 確かめてから listen */

describe("listen before preflight（起動の確かめが全て通るまで、何も listen しない）", () => {
  const startWith = async (o: Parameters<typeof entryOptions>[0], mutate?: (stub: ChainRpcStub) => void): Promise<unknown> => {
    const options = entryOptions(o);
    mutate?.(options.stub);
    return await startMainnetFacilitatorForTest({ ...options, listenPortForTest: 0 }).then(
      async (running) => {
        await running.close();
        return undefined;
      },
      (e: unknown) => e,
    );
  };

  test.each([
    ["listen before preflight: expected signer differs", (s: Signer) => ({ envPatch: { [MAINNET_FACILITATOR_ENV.expectedSigner]: TESTNET_SIGNER.replace("44", "45") }, s }), undefined, "mainnet_signer_mismatch", 0],
    ["listen before preflight: signer equals a Router address", (s: Signer) => ({ envPatch: { [MAINNET_FACILITATOR_ENV.routerAddresses]: `${ROUTER_SIGNER},${s.address.toLowerCase()}` }, s }), undefined, "mainnet_signer_not_separate", 0],
    ["listen before preflight: signer equals the payTo", (s: Signer) => ({ envPatch: { [MAINNET_FACILITATOR_ENV.payTo]: s.address } , s }), undefined, "mainnet_signer_not_separate", 0],
    ["listen before preflight: signer equals a testnet address", (s: Signer) => ({ envPatch: { [MAINNET_FACILITATOR_ENV.testnetAddresses]: `${TESTNET_SIGNER},${s.address}` }, s }), undefined, "mainnet_signer_not_separate", 0],
    ["listen before preflight: chain id differs", (s: Signer) => ({ s }), (stub: ChainRpcStub) => stub.override((call) => (call.method === "eth_chainId" ? { result: "0x14a34" } : undefined)), "preflight_chain_id", 1],
    ["listen before preflight: chain id unreadable", (s: Signer) => ({ s }), (stub: ChainRpcStub) => stub.override((call) => (call.method === "eth_chainId" ? { fail: true } : undefined)), "preflight_rpc_unavailable", 1],
    ["listen before preflight: head is stale", (s: Signer) => ({ s }), (stub: ChainRpcStub) => stub.override((call) => (call.method === "eth_getBlockByNumber" ? { result: { ...stub.node().blockJson(stub.node().head()), timestamp: `0x${(NOW_S - MAINNET_HEAD_MAX_SKEW_SECONDS - 1).toString(16)}` } } : undefined)), "preflight_head_stale", 2],
    ["listen before preflight: head is in the future", (s: Signer) => ({ s }), (stub: ChainRpcStub) => stub.override((call) => (call.method === "eth_getBlockByNumber" ? { result: { ...stub.node().blockJson(stub.node().head()), timestamp: `0x${(NOW_S + MAINNET_HEAD_MAX_SKEW_SECONDS + 1).toString(16)}` } } : undefined)), "preflight_head_stale", 2],
    ["listen before preflight: implementation differs", (s: Signer) => ({ s }), (stub: ChainRpcStub) => void stub.node().mine({ implementation: OTHER_PAYTO, timestamp: BigInt(NOW_S) }), "preflight_implementation", 3],
    ["listen before preflight: the EIP-1967 slot is set", (s: Signer) => ({ s }), (stub: ChainRpcStub) => stub.override((call) => (call.method === "eth_getStorageAt" && (call.params as string[])[1] === EIP1967_IMPLEMENTATION_SLOT ? { result: wordOfAddress(OTHER_PAYTO) } : undefined)), "preflight_proxy", 4],
    ["listen before preflight: the token domain differs", (s: Signer) => ({ s }), (stub: ChainRpcStub) => void stub.node().mine({ domainSeparator: wordOfUint(1n), timestamp: BigInt(NOW_S) }), "preflight_domain", 5],
    // P-T11（R-j 3 回目）: 読めない・形の違う答えは、確かめた違い（上の 3 つ）と分けて一時の `preflight_rpc_unavailable`。
    ["listen before preflight: implementation unreadable", (s: Signer) => ({ s }), (stub: ChainRpcStub) => stub.override((call) => (call.method === "eth_getStorageAt" && (call.params as string[])[1] !== EIP1967_IMPLEMENTATION_SLOT ? { fail: true } : undefined)), "preflight_rpc_unavailable", 3],
    ["listen before preflight: implementation answer malformed", (s: Signer) => ({ s }), (stub: ChainRpcStub) => stub.override((call) => (call.method === "eth_getStorageAt" && (call.params as string[])[1] !== EIP1967_IMPLEMENTATION_SLOT ? { result: "0x12" } : undefined)), "preflight_rpc_unavailable", 3],
    ["listen before preflight: EIP-1967 answer malformed", (s: Signer) => ({ s }), (stub: ChainRpcStub) => stub.override((call) => (call.method === "eth_getStorageAt" && (call.params as string[])[1] === EIP1967_IMPLEMENTATION_SLOT ? { result: 7 } : undefined)), "preflight_rpc_unavailable", 4],
    ["listen before preflight: domain answer malformed", (s: Signer) => ({ s }), (stub: ChainRpcStub) => stub.override((call) => (call.method === "eth_call" ? { result: "0x" } : undefined)), "preflight_rpc_unavailable", 5],
  ])("%s → 固定の文、listen 0 回", async (_label, optionsOf, mutate, message, rpcCalls) => {
    const s = signer();
    const stub = preflightStub();
    const error = await startWith({ ...optionsOf(s), stub }, mutate);
    expect(error).toBeInstanceOf(StartupError);
    expect((error as Error).message).toBe(message);
    expect(listenSpy.mock.calls.length).toBe(0);
    // 署名者の検査は RPC の前（読み取り 0 回）。chain の検査は順に読み、落ちた所で止まる。
    expect(stub.calls.length).toBe(rpcCalls);
  });

  test("通る時: 署名者 → chain id → 頭 → 実装 → proxy → domain の順に確かめ、全て通ってから journal を読み、listen は最後の 1 回", async () => {
    const order: string[] = [];
    const options = entryOptions({});
    const journal = options.journal;
    const load = journal.load.bind(journal);
    journal.load = async () => {
      order.push(`journal:${listenSpy.mock.calls.length}`);
      return await load();
    };
    // 記録は最初の override に置く（手数料の口の答え（P-T9b）より前に、全ての呼び出しを見る）。
    options.stub.overrides.unshift((call) => {
      order.push(`${call.method}:${listenSpy.mock.calls.length}`);
      return undefined;
    });
    const running = await startMainnetFacilitatorForTest({ ...options, listenPortForTest: 0 });
    try {
      // journal の後、listen の直前に、確かめた頭がまだ正規（同じ高さの hash が同じ）で、最新の頭が新しいことを確かめ直す。
      // さらに listen の中で、bind の直前にもう一度確かめ直す（最後の 2 つ。どちらも listen の前）。
      // P-T9b: domain の後に、手数料の形（版の旗 4 つと運用者の手数料 2 つ）を同じ頭に固定して読む（6 回の `eth_call`）。
      // P-T9b R2: 最初の起動は journal の後に、入れた額の基準（署名者の残高と nonce）を確かめた頭に固定して読む。
      expect(order).toEqual([
        "eth_chainId:0",
        "eth_getBlockByNumber:0",
        "eth_getStorageAt:0",
        "eth_getStorageAt:0",
        "eth_call:0",
        ...Array<string>(6).fill("eth_call:0"),
        "journal:0",
        "eth_getBalance:0",
        "eth_getTransactionCount:0",
        "eth_getBlockByNumber:0",
        "eth_getBlockByNumber:0",
        "eth_getBlockByNumber:0",
        "eth_getBlockByNumber:0",
      ]);
      expect(options.stub.calls.slice(-2).map((c) => c.params)).toEqual([[`0x${options.stub.node().head().number.toString(16)}`, false], ["latest", false]]);
      expect(listenSpy.mock.calls.length).toBe(1);
      // 状態の読み取りは、読んだ頭の block の hash に固定する。
      const head = options.stub.node().head().hash;
      const pinned = options.stub.calls.filter((c) => c.method !== "eth_chainId" && c.method !== "eth_getBlockByNumber").map((c) => JSON.stringify(c.params));
      for (const params of pinned) expect(params).toContain(head);
      expect(options.stub.calls.find((c) => c.method === "eth_getStorageAt")!.params).toEqual([MAINNET_USDC.toLowerCase(), STUB_IMPLEMENTATION_SLOT, { blockHash: head }]);
      expect(running.host).toBe("127.0.0.1");
    } finally {
      await running.close();
    }
  });

  /** 実時間の 1 ms を合成の時計の 1 秒に引き伸ばす時計（遅い transport・遅い journal が、合成の chain の頭を古くする）。 */
  const warpedClock = (startMs = NOW_MS): { now: () => number } => {
    const t0 = Date.now();
    return { now: () => startMs + (Date.now() - t0) * 1000 };
  };

  test("頭の新しさ: 時計は頭を読んだ後に見る（最初の RPC の前の時計で測らない）", async () => {
    let now = NOW_MS + 30_000;
    const options = entryOptions({ clock: { now: () => now } });
    options.stub.override((call) => {
      if (call.method === "eth_chainId") now += 40_000;
      return undefined;
    });
    const error = await startMainnetFacilitatorForTest({ ...options, listenPortForTest: 0 }).then(
      async (running) => void (await running.close()),
      (e: unknown) => e,
    );
    expect((error as Error | undefined)?.message).toBe("preflight_head_stale");
    // 最初の確かめ（2 回目の RPC）で止まる（listen の直前の確かめ直しまで行かない）。
    expect(options.stub.calls.length).toBe(2);
    expect(listenSpy.mock.calls.length).toBe(0);
  });

  test("遅い transport: 確かめの途中で頭が古くなれば、listen の直前の確かめ直しで止まる（listen 0 回）", async () => {
    const options = entryOptions({ clock: warpedClock() });
    options.stub.override((call) => (call.method === "eth_call" ? { delayMs: 80 } : undefined));
    const error = await startMainnetFacilitatorForTest({ ...options, listenPortForTest: 0 }).then(
      async (running) => void (await running.close()),
      (e: unknown) => e,
    );
    expect((error as Error | undefined)?.message).toBe("preflight_head_stale");
    expect(listenSpy.mock.calls.length).toBe(0);
  });

  test("遅い journal の読み込み（長い復帰）: その間に頭が古くなれば止まる（listen 0 回）", async () => {
    let now = NOW_MS;
    const options = entryOptions({ clock: { now: () => now } });
    const load = options.journal.load.bind(options.journal);
    options.journal.load = async () => {
      now += 61_000;
      return await load();
    };
    const error = await startMainnetFacilitatorForTest({ ...options, listenPortForTest: 0 }).then(
      async (running) => void (await running.close()),
      (e: unknown) => e,
    );
    expect((error as Error | undefined)?.message).toBe("preflight_head_stale");
    expect(listenSpy.mock.calls.length).toBe(0);
  });

  test("確かめた頭がその後に載り直された（同じ高さの hash が違う）→ 止まる（listen 0 回）", async () => {
    const options = entryOptions({});
    const load = options.journal.load.bind(options.journal);
    options.journal.load = async () => {
      const head = options.stub.node().head();
      options.stub.node().reorg(head.number, () => ({ salt: "reorg", timestamp: BigInt(NOW_S) }));
      return await load();
    };
    const error = await startMainnetFacilitatorForTest({ ...options, listenPortForTest: 0 }).then(
      async (running) => void (await running.close()),
      (e: unknown) => e,
    );
    expect((error as Error | undefined)?.message).toBe("preflight_head_reorged");
    expect(listenSpy.mock.calls.length).toBe(0);
  });

  test.each([
    ["同じ高さで hash の違う最新の頭", (stub: ChainRpcStub) => (call: { method: string; params: unknown[] }) =>
      call.method === "eth_getBlockByNumber" && call.params[0] === "latest" ? { result: { ...stub.node().blockJson(stub.node().head()), hash: `0x${"ab".repeat(32)}` } } : undefined],
    ["確かめた高さより低い最新の頭", (stub: ChainRpcStub) => (call: { method: string; params: unknown[] }) =>
      call.method === "eth_getBlockByNumber" && call.params[0] === "latest" ? { result: stub.node().blockJson(stub.node().at(stub.node().head().number - 1n)!) } : undefined],
  ])("確かめ直しの最新の頭が確かめた頭と食い違う（%s）→ `preflight_head_reorged`（listen 0 回）", async (_label, overrideOf) => {
    const options = entryOptions({});
    const load = options.journal.load.bind(options.journal);
    options.journal.load = async () => {
      options.stub.override(overrideOf(options.stub) as never);
      return await load();
    };
    const error = await startMainnetFacilitatorForTest({ ...options, listenPortForTest: 0 }).then(
      async (running) => void (await running.close()),
      (e: unknown) => e,
    );
    expect((error as Error | undefined)?.message).toBe("preflight_head_reorged");
    expect(listenSpy.mock.calls.length).toBe(0);
  });

  test("listen の境目で確かめ直す: 組み立ての後に頭が載り直されれば、listen は bind しない（listen 0 回）", async () => {
    const options = entryOptions({});
    const created = await createMainnetFacilitatorForTest(options);
    const before = options.stub.calls.length;
    const head = options.stub.node().head();
    options.stub.node().reorg(head.number, () => ({ salt: "late", timestamp: BigInt(NOW_S) }));
    const error = await created.listen(0).then(
      async (l) => void (await l.listener.close()),
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(StartupError);
    expect((error as Error).message).toBe("preflight_head_reorged");
    // listen の中で読み直している（組み立ての時の結果を使い回さない）。
    expect(options.stub.calls.length).toBeGreaterThan(before);
    expect(listenSpy.mock.calls.length).toBe(0);
  });

  test("listen の境目で確かめ直す: 組み立ての後に頭が古くなれば bind しない。確かめの有効な時間を過ぎても bind しない（listen 0 回）", async () => {
    let now = NOW_MS;
    const options = entryOptions({ clock: { now: () => now } });
    const created = await createMainnetFacilitatorForTest(options);
    now += MAINNET_LISTEN_GRANT_MS + 1;
    await expect(created.listen(0)).rejects.toThrow(/mainnet frame: no current preflight/);
    const again = entryOptions({ clock: { now: () => now } });
    now = NOW_MS;
    const created2 = await createMainnetFacilitatorForTest(again);
    now = NOW_MS + (MAINNET_HEAD_MAX_SKEW_SECONDS + 1) * 1000;
    // 有効な時間の中でも、listen の直前の確かめ直しが頭の古さで止める（有効な時間の上限は確かめ直しの代わりにしない）。
    expect(MAINNET_LISTEN_GRANT_MS).toBeGreaterThan(0);
    const late = await created2.listen(0).then(
      async (l) => void (await l.listener.close()),
      (e: unknown) => e,
    );
    expect((late as Error | undefined)?.message).toMatch(/preflight_head_stale|no current preflight/);
    expect(listenSpy.mock.calls.length).toBe(0);
  });

  test("確かめは 1 回の listen だけに使える（同じ組み立てで 2 回目の listen は bind しない）", async () => {
    const options = entryOptions({});
    const created = await createMainnetFacilitatorForTest(options);
    const first = await created.listen(0);
    try {
      await expect(created.listen(0)).rejects.toThrow(/mainnet frame: no current preflight/);
      expect(listenSpy.mock.calls.length).toBe(1);
    } finally {
      await first.listener.close();
    }
  });

  test("mainnet の listen は閉じるだけの口を返す（Server を渡さない）。閉じた後は、捕まえた Server を bind し直しても何も答えない", async () => {
    const options = entryOptions({});
    const created = await createMainnetFacilitatorForTest(options);
    const listening = await created.listen(0);
    expect(Object.keys(listening).sort()).toEqual(["host", "listener", "port"]);
    expect(Object.isFrozen(listening.listener)).toBe(true);
    expect(Object.keys(listening.listener).sort()).toEqual(["address", "close"]);
    expect((listening.listener as unknown as Record<string, unknown>)["listen"]).toBeUndefined();
    expect(listening.listener.address()).toEqual({ host: "127.0.0.1", port: listening.port });
    // 外から届く参照（listen の this）を捕まえておく。
    const server = listenSpy.mock.contexts[0] as http.Server;
    await listening.listener.close();
    // 閉じた後に同じ Server を bind し直す: すぐ閉じる（listening にならない）。
    await new Promise<void>((resolve) => {
      server.once("close", () => resolve());
      server.listen(0, "127.0.0.1");
    });
    expect(server.listening).toBe(false);
    // 要求の道も閉じている: 届いた要求には答えない（応答 0 件）。
    const writes: unknown[] = [];
    const res = Object.assign(new (await import("node:events")).EventEmitter(), {
      writableFinished: false,
      writeHead: (...a: unknown[]) => writes.push(["head", a]),
      end: (...a: unknown[]) => writes.push(["end", a]),
      destroy: () => writes.push(["destroy"]),
    });
    const req = Object.assign(new (await import("node:events")).EventEmitter(), { method: "GET", url: "/supported", headers: { host: `127.0.0.1:${listening.port}`, authorization: `Bearer ${READY_TOKEN}` }, destroy: () => {} });
    server.emit("request", req, res);
    // 本文の終わりまで届ける（答える道なら、ここで応答を書く）。
    req.emit("end");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(writes.filter((w) => (w as unknown[])[0] !== "destroy")).toEqual([]);
  });

  test("testnet の listen は今までどおり Server を返す", async () => {
    const r = reads();
    const testnetIo: ChainIo = { ...r.io, maxFeePerGas: 1n, gasCap: 1n, maxSettleGas: 1n, writer: { address: TESTNET_SIGNER as Hex, transferWithAuthorization: async () => hashOf(1) } };
    const testnet = createEvmFacilitator({ networks: ["eip155:84532"], chains: new Map([["eip155:84532", testnetIo]]), journal: fakeJournal(), payToAllowlist: [ROUTER_PAYTO] });
    await testnet.start();
    const listening = await listenFacilitator(testnet, OP_TOKEN, 0);
    expect(listening.server).toBeInstanceOf(http.Server);
    await new Promise((resolve) => listening.server.close(() => resolve(undefined)));
  });

  test.each([
    ["浅い写し", (core: EvmFacilitator) => ({ ...core })],
    ["Object.assign", (core: EvmFacilitator) => Object.assign({}, core)],
    ["Proxy", (core: EvmFacilitator) => new Proxy(core, {})],
    ["包む object", (core: EvmFacilitator): EvmFacilitator => ({ start: () => core.start(), handle: (r, g) => core.handle(r, g), heldNetworks: () => core.heldNetworks(), gasSpent: (n) => core.gasSpent(n), gasCap: (n) => core.gasCap(n), drain: core.drain })],
  ])("listen は登録された核だけ: 許可のある mainnet の核の%sは bind しない（listen 0 回）", async (_label, disguise) => {
    const options = entryOptions({});
    const created = await createMainnetFacilitatorForTest(options);
    await expect(listenFacilitator(disguise(created.facilitator), OP_TOKEN, 0, "127.0.0.1", READY_TOKEN)).rejects.toThrow(/not a registered core/);
    await expect(listenFacilitator(disguise(created.facilitator), OP_TOKEN, 0, "127.0.0.1")).rejects.toThrow(/not a registered core/);
    expect(listenSpy.mock.calls.length).toBe(0);
  });

  test("登録された核は書き換えられない: testnet の核へ mainnet の核の口を写しても・defineProperty でも変わらず、listen は登録時の口で答える", async () => {
    const r = reads();
    const testnetIo: ChainIo = { ...r.io, maxFeePerGas: 1n, gasCap: 1n, maxSettleGas: 1n, writer: { address: TESTNET_SIGNER as Hex, transferWithAuthorization: async () => hashOf(1) } };
    const testnet = createEvmFacilitator({ networks: ["eip155:84532"], chains: new Map([["eip155:84532", testnetIo]]), journal: fakeJournal(), payToAllowlist: [ROUTER_PAYTO] });
    await testnet.start();
    const originalHandle = testnet.handle;
    const created = await createMainnetFacilitatorForTest(entryOptions({}));
    expect(() => Object.assign(testnet, created.facilitator)).toThrow(TypeError);
    expect(() => Object.defineProperty(testnet, "handle", { value: created.facilitator.handle })).toThrow(TypeError);
    expect(() => Object.assign(testnet.drain, { close: () => {} })).toThrow(TypeError);
    expect(testnet.handle).toBe(originalHandle);
    expect(Object.isFrozen(created.facilitator)).toBe(true);
    // listen は登録時の口で答える: testnet の形（path の token・`/supported` は 404 の mainnet の枠ではない）。
    const listening = await listenFacilitator(testnet, OP_TOKEN, 0);
    try {
      const reply = await fetch(`http://127.0.0.1:${listening.port}/${OP_TOKEN}/supported`);
      expect(reply.status).toBe(200);
      expect(JSON.stringify(await reply.json())).toContain("eip155:84532");
    } finally {
      await new Promise((resolve) => listening.server.close(() => resolve(undefined)));
    }
  });

  test("listen は登録時に捕まえた口を使い、object の今の欄は読まない（静的検査）", () => {
    const source = readFileSync(path.resolve(import.meta.dirname, "../../tools/evm-facilitator.ts"), "utf8");
    const listen = source.slice(source.indexOf("async function bindCore("), source.indexOf("/* ──", source.indexOf("async function bindCore(")));
    expect(listen.length).toBeGreaterThan(100);
    expect(listen).not.toMatch(/facilitator\.handle\(/);
    expect(listen).toMatch(/REGISTERED_HANDLERS\.get\(facilitator\)/);
  });

  test("許可の期限は、確かめ直しの後、bind の直前にも見る（確かめ直しの間に期限が切れれば listen 0 回）", async () => {
    let now = NOW_MS;
    const options = entryOptions({ clock: { now: () => now } });
    const created = await createMainnetFacilitatorForTest(options);
    // listen の中の確かめ直しの RPC の間に、許可の期限を過ぎる（頭はまだ新しい: 60 秒以内）。
    options.stub.override((call) => {
      if (call.method === "eth_getBlockByNumber") now = NOW_MS + MAINNET_LISTEN_GRANT_MS + 1;
      return undefined;
    });
    await expect(created.listen(0)).rejects.toThrow(/mainnet frame: no current preflight/);
    expect(listenSpy.mock.calls.length).toBe(0);
  });

  test("transport を作る関数が投げても、文は固定（RPC の URL・元の文を出さない）", async () => {
    const options = entryOptions({});
    const error = await createMainnetFacilitatorForTest({
      ...options,
      transportOf: (url) => {
        throw new Error(`cannot connect to ${url}`);
      },
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(StartupError);
    expect((error as Error).message).toBe("rpc_transport_unavailable");
  });
});

/* ═════════════════════════ 4. 認証（header だけ、2 つの token の別、127.0.0.1 だけ） */

describe("認証: header の token だけ（path・query の token は受けない）", () => {
  let running: Awaited<ReturnType<typeof startMainnetFacilitatorForTest>> | undefined;
  let events: Array<Readonly<Record<string, unknown>>>;
  let out: { stdout: ReturnType<typeof vi.fn<(text: string) => void>>; stderr: ReturnType<typeof vi.fn<(text: string) => void>> };
  let s: Signer;
  beforeEach(async () => {
    events = [];
    out = { stdout: vi.fn(), stderr: vi.fn() };
    s = signer();
    const options = entryOptions({ s, events, ready: true });
    running = await startMainnetFacilitatorForTest({ ...options, listenPortForTest: 0, out });
  });
  afterEach(async () => {
    await running?.close();
    running = undefined;
  });

  const call = async (method: string, urlPath: string, headers: Record<string, string>, payload?: unknown): Promise<{ status: number; body: unknown }> => {
    const response = await fetch(`http://127.0.0.1:${running!.port}${urlPath}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    });
    return { status: response.status, body: (await response.json()) as unknown };
  };
  const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

  test("token in path: `/<token>/verify`・`/<token>/ready` は、header が正しくても 404（token を path で受けない）", async () => {
    expect(await call("POST", `/${OP_TOKEN}/verify`, bearer(OP_TOKEN), body())).toEqual({ status: 404, body: { error: "not_found" } });
    expect(await call("POST", `/${OP_TOKEN}/settle`, {}, body())).toEqual({ status: 404, body: { error: "not_found" } });
    expect(await call("GET", `/${READY_TOKEN}/ready`, bearer(READY_TOKEN))).toEqual({ status: 404, body: { error: "not_found" } });
  });

  test("token in path: query の token・余分な query も 404", async () => {
    expect(await call("POST", `/verify?token=${OP_TOKEN}`, {}, body())).toEqual({ status: 404, body: { error: "not_found" } });
    expect(await call("POST", "/verify?x=1", bearer(OP_TOKEN), body())).toEqual({ status: 404, body: { error: "not_found" } });
  });

  test("verify・settle は運用の token だけ、準備の口と /supported は準備の token だけ（互いに使えない）", async () => {
    expect((await call("POST", "/verify", bearer(OP_TOKEN), body())).status).toBe(200);
    expect(await call("POST", "/verify", bearer(READY_TOKEN), body())).toEqual({ status: 403, body: { error: "forbidden" } });
    expect(await call("POST", "/settle", bearer(READY_TOKEN), body())).toEqual({ status: 403, body: { error: "forbidden" } });
    expect(await call("GET", "/ready", bearer(OP_TOKEN))).toEqual({ status: 403, body: { error: "forbidden" } });
    expect(await call("GET", "/supported", bearer(OP_TOKEN))).toEqual({ status: 403, body: { error: "forbidden" } });
    expect(await call("GET", "/ready", bearer(READY_TOKEN))).toEqual({ status: 200, body: { networks: { [NETWORK]: { ready: true } } } });
    expect((await call("GET", "/supported", bearer(READY_TOKEN))).status).toBe(200);
  });

  test("header の形: 無い・空・`bearer`（小文字）・違う token・余分な空白は 403", async () => {
    for (const headers of [{}, { authorization: "" }, { authorization: `bearer ${OP_TOKEN}` }, { authorization: `Bearer ${OP_TOKEN}x` }, { authorization: `Bearer  ${OP_TOKEN}` }, { authorization: `Basic ${OP_TOKEN}` }]) {
      expect(await call("POST", "/verify", headers, body()), JSON.stringify(headers)).toEqual({ status: 403, body: { error: "forbidden" } });
    }
  });

  test("bind は 127.0.0.1 だけ。token・鍵・RPC の URL は log と出力に出ない", async () => {
    expect(running!.host).toBe("127.0.0.1");
    await call("POST", "/verify", bearer(OP_TOKEN), body());
    await call("POST", "/settle", bearer(OP_TOKEN), body());
    await call("POST", "/verify", bearer(READY_TOKEN), body());
    const text = JSON.stringify({ events, out: out.stdout.mock.calls, err: out.stderr.mock.calls });
    for (const secret of [OP_TOKEN, READY_TOKEN, s.key, s.key.slice(2), "RPC-SECRET-KEY"]) expect(text).not.toContain(secret);
    expect(out.stdout.mock.calls.length).toBe(1);
  });
});

test("listen の層も、準備の口の token がある時は 127.0.0.1 だけ・2 つの token は違う値だけを受ける（listen 0 回）", async () => {
  const f = await frame();
  await expect(listenMainnetFacilitator(f.created.facilitator, OP_TOKEN, 0, "0.0.0.0", READY_TOKEN)).rejects.toThrow(/mainnet frame: bind/);
  await expect(listenMainnetFacilitator(f.created.facilitator, OP_TOKEN, 0, "127.0.0.1", OP_TOKEN)).rejects.toThrow(/mainnet frame: bind/);
  await expect(listenMainnetFacilitator(f.created.facilitator, OP_TOKEN, 0, "127.0.0.1", "short")).rejects.toThrow(/mainnet frame: bind/);
  expect(listenSpy.mock.calls.length).toBe(0);
});

test("token の比較は長さによらない一定時間の比較（静的検査: header の照合は `sameToken` だけを使う）", () => {
  const source = readFileSync(path.resolve(import.meta.dirname, "../../tools/evm-facilitator.ts"), "utf8");
  const section = source.slice(source.indexOf("function mainnetFrameRequest("), source.indexOf("/* ── mainnet の形の HTTP の枠: ここまで"));
  expect(section.length).toBeGreaterThan(100);
  expect(section).toContain("sameToken(");
  expect(section).not.toMatch(/===\s*guard\.(token|readinessToken)|guard\.(token|readinessToken)\s*===/);
});

/* ═════════════════════════ 5. 額の上限（P-T8 の 1 つの計算から） */

describe("額の上限 103,000（`approvedHandoverLimitsOf` から。新しい literal は置かない）", () => {
  test("上限は P-T8 の計算の受信の上限と同じ", () => {
    expect(mainnetFacilitatorMaxAmountOf(TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!)).toBe(103_000n);
    const source = readFileSync(path.resolve(import.meta.dirname, "../../tools/evm-facilitator-mainnet.ts"), "utf8");
    expect(source).not.toMatch(/103[_,]?000|103001/);
    expect(source).toContain("mainnetApprovedLimitsOf(");
  });

  test("103001: verify と settle は 103,001 を 400 `amount_out_of_range` で拒み、103,000 は条件の検査を通る", async () => {
    const f = await frame({ ready: true });
    const over = await f.verify(body({ amount: "103001", nonce: nonceOf(2) }));
    expect(over).toEqual({ status: 400, body: { isValid: false, invalidReason: "amount_out_of_range" } });
    expect(readVerifyReply(over, expectation)).toEqual({ kind: "invalid", reason: "amount_out_of_range" });
    const exact = await f.verify(body({ amount: "103000", nonce: nonceOf(3) }));
    expect(exact).toEqual({ status: 200, body: { isValid: true, payer: FROM } });
    const settleOver = await f.settle(body({ amount: "103001", nonce: nonceOf(4) }));
    expect(settleOver).toEqual({ status: 400, body: { success: false, errorReason: "amount_out_of_range", network: NETWORK } });
    expect(readSettleReply(settleOver, expectation)).toEqual({ kind: "refused", basis: "unused_or_condition", reason: "amount_out_of_range" });
  });
});

// P-T12（実プロセスの通しで見つけた食い違い）: Router の印のある offer（署名を返す形の入口）は `extra.entry = "handover"` を持ち、Router は
// それを requirements と accepted の両方にそのまま写す。mainnet の形の枠はこの 1 つの鍵と値だけを足して受ける（ほかの鍵・値は今までどおり拒む）。
describe("Router の印のある offer の extra（`entry: \"handover\"`）", () => {
  const routerExtra = { name: "USD Coin", version: "2", challengeNonce: `0x${"ab".repeat(32)}`, expiresAt: NOW_S + 600, routeBinding: "handover|usdc-base|x", fundsMoveOnCredential: false, entry: "handover" };
  test("mainnet の枠: Router が送る形の extra（`entry: \"handover\"` を含む）で verify は 200 の有効、settle も条件の検査を通る", async () => {
    const f = await frame({ ready: true });
    expect(await f.verify(body({ domain: routerExtra as never, nonce: nonceOf(7) }))).toEqual({ status: 200, body: { isValid: true, payer: FROM } });
    // settle: 条件の検査で `unexpected_extra_key` にならない（その先の送る道の答えはこの試験の外。R-k nit 1）。
    const settled = await f.settle(body({ domain: routerExtra as never, nonce: nonceOf(12) }));
    expect((settled.body as Record<string, unknown>)["errorReason"]).not.toBe("unexpected_extra_key");
  });
  test.each([
    ["`entry` の値が違う", { ...routerExtra, entry: "usdc" }],
    ["知らない鍵", { ...routerExtra, other: "x" }],
  ])("mainnet の枠: %s → verify も settle も 400 `unexpected_extra_key`", async (_label, extra) => {
    const f = await frame({ ready: true });
    expect(await f.verify(body({ domain: extra as never, nonce: nonceOf(8) }))).toEqual({ status: 400, body: { isValid: false, invalidReason: "unexpected_extra_key" } });
    expect(await f.settle(body({ domain: extra as never, nonce: nonceOf(13) }))).toEqual({ status: 400, body: { success: false, errorReason: "unexpected_extra_key", network: NETWORK } });
  });
});

// P-T9c（Codex 6）: SDK の verify の答えは欄を読む前に確かめる。無い・形が違う → 読めない時と同じ 502（internal_error にしない）。
describe("SDK の verify の答えの確かめ", () => {
  test.each([
    ["null", null],
    ["形が違う（`isValid` が無い）", { invalidReason: "x" }],
  ])("verify: SDK の答えが %s → 502 `verify_unavailable`", async (_label, answer) => {
    const f = await frame({ ready: true });
    f.r.sdk = async () => answer as never;
    expect(await f.verify(body())).toEqual({ status: 502, body: { isValid: false, invalidReason: "verify_unavailable" } });
  });
});

/* ═════════════════════════ 6. 準備ができていない時の verify・送る口は閉じたまま */

describe("準備ができていない時の verify は 503（Router は「決済を始めない」と読む）", () => {
  test("既定（準備の口は P-T9b・P-T9c まで閉じている）: verify は 503 `facilitator_not_ready`、/ready は false、SDK の verify は 0 回", async () => {
    const f = await frame();
    const reply = await f.verify(body());
    expect(reply).toEqual({ status: 503, body: { isValid: false, invalidReason: "facilitator_not_ready" } });
    // records §5.1 の 4 行目（503 `facilitator_not_ready` → `not_sent`）。
    expect(readVerifyReply(reply, expectation)).toEqual({ kind: "unavailable", diagnostic: "status_unlisted" });
    expect(f.r.calls).not.toContain("sdkVerify");
    expect(await f.ready()).toEqual({ status: 200, body: { networks: { [NETWORK]: { ready: false } } } });
  });

  test("条件の検査は準備の前（条件の違反は、準備が無くても 400 の無効）", async () => {
    const f = await frame();
    expect(await f.verify(body({ payTo: OTHER_PAYTO }))).toEqual({ status: 400, body: { isValid: false, invalidReason: "recipient_not_allowed" } });
  });
});

describe("送る口（P-T9c）は閉じたまま: 未使用の authorization の settle は送らずに 503 `network_unavailable`", () => {
  test("送信 0 回、意図の行 0 行。送る前の検査（P-T9b: SDK の verify・見積もり・手数料・残高）は全て送る口の前で走り、閉じた口に 1 回着くだけ。Router は「この呼び出しは送らなかった」と読む", async () => {
    const f = await frame({ ready: true });
    const reply = await f.settle(body());
    expect(reply).toEqual({ status: 503, body: { success: false, errorReason: "network_unavailable", network: NETWORK } });
    // records §5.2 の 3 行目（503 の「送る前に断った」の一覧）。
    expect(readSettleReply(reply, expectation)).toEqual({ kind: "refused", basis: "before_send", reason: "network_unavailable" });
    expect(f.created.sendSeamAttempts()).toBe(0);
    expect(f.created.sendSeamArrivals().length).toBe(1);
    expect(f.journal.records.filter((r) => r.type !== "gas_cap_init")).toEqual([]);
    for (const name of ["estimateGas", "feesPerGas", "sdkVerify", "balance"]) expect(f.r.calls).toContain(name);
  });
});

/* ═════════════════════════ 7. 検査の順: 条件を先に、照合は後 */

describe("条件の検査を照合の前に（不変の同一性と方針を確かめてから、照合の成功を受ける）", () => {
  test("使用済みで一致する Transfer がちょうど 1 つでも、受取先が許可の外なら 400（照合の 200 を返さない）", async () => {
    const f = await frame({ ready: true });
    markUsed(f.r, nonceOf(7), { to: OTHER_PAYTO });
    const reply = await f.settle(body({ payTo: OTHER_PAYTO, nonce: nonceOf(7) }));
    expect(reply).toEqual({ status: 400, body: { success: false, errorReason: "recipient_not_allowed", network: NETWORK } });
    expect(f.r.calls).not.toContain("authorizationState");
  });

  test("domain の違い・103,001 も、照合より先に 400", async () => {
    const f = await frame({ ready: true });
    markUsed(f.r, nonceOf(8));
    expect((await f.settle(body({ nonce: nonceOf(8), domain: { name: "USDC", version: "2" } }))).body).toMatchObject({ errorReason: "eip712_domain_mismatch" });
    markUsed(f.r, nonceOf(9), { value: 103_001n });
    expect((await f.settle(body({ nonce: nonceOf(9), amount: "103001" }))).body).toMatchObject({ errorReason: "amount_out_of_range" });
    expect(f.r.calls).not.toContain("authorizationState");
  });

  // P-T9c（Codex 9 の後の決定）: mainnet の形の核は自分でない取引の実行を成功にしない（以前は生の receipt で証明すれば 200）。
  test("期限の切れた使用済みの authorization（ちょうど 1 つの一致）→ 500 `authorization_used_unmatched`（unknown）、送信 0", async () => {
    const f = await frame({ ready: true });
    markUsed(f.r, nonceOf(10), { block: LATEST - 1_000n });
    const reply = await f.settle(body({ nonce: nonceOf(10), validBefore: NOW_S - 100 }));
    expect(reply).toEqual({ status: 500, body: { success: false, errorReason: "authorization_used_unmatched", network: NETWORK } });
    expect(readSettleReply(reply, expectation).kind).toBe("unknown");
    expect(f.created.sendSeamAttempts()).toBe(0);
  });

  test("未使用で期限が近い authorization は、照合の後に 400 `valid_before_too_soon`", async () => {
    const f = await frame({ ready: true });
    const reply = await f.settle(body({ nonce: nonceOf(11), validBefore: NOW_S + 1 }));
    expect(reply).toEqual({ status: 400, body: { success: false, errorReason: "valid_before_too_soon", network: NETWORK } });
    expect(readSettleReply(reply, expectation)).toEqual({ kind: "refused", basis: "unused_or_condition", reason: "valid_before_too_soon" });
  });
});

/* ═════════════════════════ 8. 応答は P-T1 の表のとおり（Router の読み方 `src/shared/facilitator-profile.ts` で読む） */

describe("応答の決まり（版 1。records §5）: facilitator の答えを Router の読み方で読む", () => {
  test("verify: 2 行目（200 `isValid: true`、払った者つき）→ valid", async () => {
    const f = await frame({ ready: true });
    expect(readVerifyReply(await f.verify(body()), expectation)).toEqual({ kind: "valid" });
  });

  test("verify: 3 行目（400、identify の理由）→ invalid", async () => {
    const f = await frame({ ready: true });
    const reply = await f.verify(body({ network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e" }));
    expect(reply).toEqual({ status: 400, body: { isValid: false, invalidReason: "network_not_enabled" } });
    expect(readVerifyReply(reply, expectation)).toEqual({ kind: "invalid", reason: "network_not_enabled" });
  });

  test("verify: 4 行目（502 `verify_unavailable`）→ unavailable", async () => {
    const f = await frame({ ready: true });
    f.r.sdk = async () => Promise.reject(new Error("rpc down"));
    const reply = await f.verify(body());
    expect(reply).toEqual({ status: 502, body: { isValid: false, invalidReason: "verify_unavailable" } });
    expect(readVerifyReply(reply, expectation).kind).toBe("unavailable");
  });

  test("settle: 1 行目（400 で network の無い形の拒否）→ unknown", async () => {
    const f = await frame({ ready: true });
    const reply = await f.settle({ x402Version: 1 });
    expect(reply).toEqual({ status: 400, body: { success: false, errorReason: "unsupported_x402_version" } });
    expect(readSettleReply(reply, expectation)).toEqual({ kind: "unknown", diagnostic: "missing_field" });
  });

  test("settle: 4 行目（使用済みで一致しない・一致が 2 つ → 500 `authorization_used_unmatched`）→ unknown", async () => {
    const f = await frame({ ready: true });
    markUsed(f.r, nonceOf(12), { count: 2 });
    const reply = await f.settle(body({ nonce: nonceOf(12) }));
    expect(reply).toEqual({ status: 500, body: { success: false, errorReason: "authorization_used_unmatched", network: NETWORK } });
    expect(readSettleReply(reply, expectation).kind).toBe("unknown");
  });

  test("settle: 記録の指紋の衝突（同じ鍵、違う要求）→ 500 `fingerprint_conflict` → unknown", async () => {
    const nonce = nonceOf(13);
    const key = [NETWORK, MAINNET_USDC.toLowerCase(), FROM.toLowerCase(), nonce].join("|");
    const s = signer();
    const journal = fakeJournal([
      // 入れた額（P-T9b R1 #1）= 合成の chain の残高 + 確定した実費 1 wei。署名者（P-T9b R3 #3）= この起動の鍵のアドレス。
      { type: "gas_cap_init", network: NETWORK, capWei: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.gas.maxCumulativeSpendWei.toString(), fundedWei: "1000000000000001", signer: s.address.toLowerCase(), at: NOW_MS },
      { type: "submit_intent", key, fingerprint: `sha256:${"ab".repeat(32)}`, network: NETWORK, asset: MAINNET_USDC, from: FROM, to: ROUTER_PAYTO, value: "100000", nonce, validAfter: "0", validBefore: String(NOW_S + 3000), gasReservedWei: "2", executionReservedWei: "1", l1ReservedWei: "1", at: NOW_MS },
      { type: "settled", key, hash: hashOf(13), blockNumber: "1", via: "receipt", gasUsedWei: "1", executionWei: "1", l1FeeWei: "0", at: NOW_MS },
    ]);
    const f = await frame({ ready: true, journal, s });
    const reply = await f.settle(body({ nonce }));
    expect(reply).toEqual({ status: 500, body: { success: false, errorReason: "fingerprint_conflict", network: NETWORK } });
    expect(readSettleReply(reply, expectation).kind).toBe("unknown");
  });
});

/* ═════════════════════════ 9. Router の process の入口（P-T2b からの持ち越し）と、Router の env の名前の拒否の順（R-b の細部） */

describe("Router の process の入口: 設定の種別と送信の network を、鍵を読む前に見る", () => {
  const testnetDoc = JSON.stringify({ router: { routes: {} } });
  const mainnetDoc = JSON.stringify({ router: { environment: "mainnet" } });
  const readOf = (text: string) => (file: string): string => {
    if (file !== "/cfg/router.json") throw new Error("no such file");
    return text;
  };

  test("設定の印が mainnet、送信の network が表で mainnet（大文字・空白・先頭の 0 を含む）→ 拒む。読んだ env は設定のパスと送信の network だけ（鍵は読まない）", () => {
    const keys = { SUBETHA_OUTBOUND_X402_KEY: generatePrivateKey(), SUBETHA_OUTBOUND_MPP_KEY: generatePrivateKey(), ROUTER_CONFIG_PATH: "/cfg/router.json" };
    for (const [text, extra, refused] of [
      [mainnetDoc, {}, true],
      [testnetDoc, { [X402_OUTBOUND_NETWORK_ENV]: NETWORK }, true],
      [testnetDoc, { [X402_OUTBOUND_NETWORK_ENV]: " EIP155:8453 " }, true],
      [testnetDoc, { [X402_OUTBOUND_NETWORK_ENV]: "eip155:08453" }, true],
      [testnetDoc, { [X402_OUTBOUND_NETWORK_ENV]: "eip155:4217" }, true],
      [testnetDoc, { [X402_OUTBOUND_NETWORK_ENV]: "eip155:84532" }, false],
      [testnetDoc, {}, false],
    ] as const) {
      const { env, reads: envReads } = recordingEnv({ ...keys, ...extra });
      const result = routerProcessMainnetRefusalOf(env, readOf(text));
      expect(result, `${text} ${JSON.stringify(extra)}`).toEqual(refused ? { refused: true } : { refused: false, document: JSON.parse(text) });
      expect(envReads.filter((name) => name !== "ROUTER_CONFIG_PATH" && name !== X402_OUTBOUND_NETWORK_ENV)).toEqual([]);
    }
    expect(ROUTER_PROCESS_MAINNET_REFUSAL).not.toMatch(/0x|https?:/);
  });

  test("設定が無い・読めない・JSON でない・object でない・印の形が違う → 拒む（鍵を読む前。fail closed）", () => {
    const missing = recordingEnv({ SUBETHA_OUTBOUND_X402_KEY: generatePrivateKey() });
    expect(routerProcessMainnetRefusalOf(missing.env, readOf(testnetDoc))).toEqual({ refused: true });
    expect(missing.reads.filter((name) => name !== "ROUTER_CONFIG_PATH" && name !== X402_OUTBOUND_NETWORK_ENV)).toEqual([]);
    const at = { ROUTER_CONFIG_PATH: "/cfg/router.json" };
    expect(routerProcessMainnetRefusalOf({ ROUTER_CONFIG_PATH: "/cfg/other.json" }, readOf(testnetDoc))).toEqual({ refused: true });
    for (const text of ["{", "[]", "null", "{}", '{"router":null}', '{"router":[]}', '{"router":"testnet"}', '{"router":1}', JSON.stringify({ router: { environment: "Mainnet" } })]) {
      expect(routerProcessMainnetRefusalOf(at, readOf(text)), text).toEqual({ refused: true });
    }
  });

  test("文書は 1 回だけ読む（後で読み直さない: 起動は同じ検査済みの文書を使う）", () => {
    let readsOfFile = 0;
    const result = routerProcessMainnetRefusalOf({ ROUTER_CONFIG_PATH: "/cfg/router.json" }, (file) => {
      readsOfFile += 1;
      return readOf(testnetDoc)(file);
    });
    expect(result).toEqual({ refused: false, document: JSON.parse(testnetDoc) });
    expect(readsOfFile).toBe(1);
  });

  test("`startRouter` は入口が検査した文書（`checkedConfigDocument`）をそのまま使い、設定のファイルを読み直さない", async () => {
    const original = process.env;
    // 設定のパスは無い: 読み直せば `ROUTER_CONFIG_PATH is required` で止まる。検査済みの文書（mainnet の印）を使えば、本番の束の拒否で止まる。
    const { ROUTER_CONFIG_PATH: _omit, ...rest } = original;
    void _omit;
    process.env = { ...rest };
    try {
      await expect(startRouter({ checkedConfigDocument: { router: { environment: "mainnet" } } } as never)).rejects.toThrow(/mainnet is not enabled/);
    } finally {
      process.env = original;
    }
  });

  // P-T13b の 7（実行時の守り）: 本番の束そのものでの mainnet の起動は、試験のための差し込みを受けない（env の中身を読む前）。
  test("`startRouter`: mainnet の印の文書と本番の束（束の差し込みなし）で、試験のための差し込みがあれば、その文で止まる。env の値は読まない", async () => {
    const original = process.env;
    const reads: string[] = [];
    process.env = new Proxy({} as NodeJS.ProcessEnv, {
      get(target, name, receiver) {
        if (typeof name === "string") reads.push(name);
        return Reflect.get(target, name, receiver) as unknown;
      },
    });
    try {
      const document = { router: { environment: "mainnet" } };
      for (const override of [{ transportHooksForTest: {} }, { dynamicTransportHooksForTest: {} }, { handoverHooksForTest: {} }, { coreHooksForTest: {} }, { knownNetworksForTest: [] }, { drainTimeoutMsForTest: 1 }, { fixtureFacilitators: true }]) {
        await expect(startRouter({ checkedConfigDocument: document, ...override } as never)).rejects.toThrow(MAINNET_PRODUCTION_OVERRIDE_REFUSAL);
      }
      expect(reads).toEqual([]);
      // 差し込みが無ければ、今までどおり本番の束の拒否で止まる（本番の拒否は残したまま）。
      await expect(startRouter({ checkedConfigDocument: document } as never)).rejects.toThrow(/mainnet is not enabled/);
      // testnet の文書には掛けない（試験の差し込みは今までどおり使える。ここでは、設定の検査まで進むことだけを見る）。
      await expect(startRouter({ checkedConfigDocument: { router: {} }, transportHooksForTest: {} } as never)).rejects.not.toThrow(MAINNET_PRODUCTION_OVERRIDE_REFUSAL);
    } finally {
      process.env = original;
    }
  });

  // P-T13b の 7（本番の入口）: `startProductionRouter` は、種別によらず差し込みの欄を拒み、束を選ぶ欄を通さない（束は本番の束そのものに決まる）。
  test("`startProductionRouter`: 試験のための差し込みの欄が 1 つでもあれば拒む（testnet の文書でも。値が `undefined`・継いだ欄・getter でも。env も値も読まない）。束の差し込み（試験の束・中身が同じ写し）も通らない", async () => {
    const original = process.env;
    const reads: string[] = [];
    process.env = new Proxy({} as NodeJS.ProcessEnv, {
      get(target, name, receiver) {
        if (typeof name === "string") reads.push(name);
        return Reflect.get(target, name, receiver) as unknown;
      },
    });
    try {
      let getterCalls = 0;
      const mainnet = { router: { environment: "mainnet" } };
      const overrides: object[] = [
        { transportHooksForTest: {} },
        { fixtureFacilitators: true },
        { knownNetworksForTest: undefined },
        // 束の差し込み: 試験の束と、本番の束と中身が同じ写し。
        { deploymentConstantsForTest: TEST_MAINNET_SHAPE_CONSTANTS },
        { deploymentConstantsForTest: { ...PRODUCTION_DEPLOYMENT_CONSTANTS } },
        { deploymentConstantsForTest: { ...PRODUCTION_DEPLOYMENT_CONSTANTS, mainnetShape: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape } },
        Object.defineProperty({}, "coreHooksForTest", { enumerable: false, value: {} }),
        Object.defineProperty({}, "handoverHooksForTest", { enumerable: true, get: () => ((getterCalls += 1), {}) }),
        Object.create({ drainTimeoutMsForTest: 1 }) as object,
      ];
      for (const document of [mainnet, { router: {} }]) {
        for (const override of overrides) {
          const capabilities = Object.defineProperties(Object.create(Object.getPrototypeOf(override) as object) as object, { ...Object.getOwnPropertyDescriptors(override), checkedConfigDocument: { enumerable: true, value: document } });
          await expect(startProductionRouter(capabilities as never)).rejects.toThrow(PRODUCTION_ENTRY_OVERRIDE_REFUSAL);
        }
      }
      expect(getterCalls).toBe(0);
      expect(reads).toEqual([]);
      expect(testOverrideNamesPresentIn({ diagnostics: undefined, mainnetEvidence: undefined, checkedConfigDocument: {} })).toEqual([]);
      expect(testOverrideNamesPresentIn(Object.assign(Object.create({ fixtureFacilitators: true }) as object, { transportHooksForTest: undefined }))).toEqual(["fixtureFacilitators", "transportHooksForTest"]);
      // 差し込みが無ければ、mainnet の文書は、今までどおり本番の束の拒否で止まる（本番の拒否は残したまま）。
      await expect(startProductionRouter({ checkedConfigDocument: mainnet })).rejects.toThrow(/mainnet is not enabled/);
    } finally {
      process.env = original;
    }
  });

  test("差し込みの名前の一覧と守り（試験も通る共通の道 `startRouter`）: 本番の束そのもの（同じ object）の時だけ拒む。試験の束には掛けない（本番の入口は `startProductionRouter` で、束を選べない）", () => {
    expect(testOverrideKeysOf({})).toEqual([]);
    expect(testOverrideKeysOf({ transportHooksForTest: undefined, diagnostics: undefined } as never)).toEqual([]);
    expect(testOverrideKeysOf({ transportHooksForTest: {}, fixtureFacilitators: true, deploymentConstantsForTest: TEST_MAINNET_SHAPE_CONSTANTS, dependencyUrls: [] } as never)).toEqual(["deploymentConstantsForTest", "fixtureFacilitators", "transportHooksForTest"]);
    expect(() => assertNoTestOverridesOnProductionMainnet(PRODUCTION_DEPLOYMENT_CONSTANTS, {})).not.toThrow();
    expect(() => assertNoTestOverridesOnProductionMainnet(PRODUCTION_DEPLOYMENT_CONSTANTS, { transportHooksForTest: {} })).toThrow(MAINNET_PRODUCTION_OVERRIDE_REFUSAL);
    expect(() => assertNoTestOverridesOnProductionMainnet(TEST_MAINNET_SHAPE_CONSTANTS, { transportHooksForTest: {} })).not.toThrow();
  });

  test("facilitator の本番の入口の組み立て: 束が本番の束そのものでない・試験のための差し替えがある → env を 1 つも読まずに拒む。本番の束は mainnet の形が無いので、その後も拒む", async () => {
    const reads: string[] = [];
    const watched = (env: Record<string, string | undefined>) =>
      new Proxy(env, {
        get(target, name, receiver) {
          if (typeof name === "string") reads.push(name);
          return Reflect.get(target, name, receiver) as unknown;
        },
      });
    const transports: string[] = [];
    const full = entryOptions({ transports });
    // 本番の入口が渡す形: chain の読み取り・時計・試験の欄を持たない。
    const { transportOf, chainIoOf, clock: _clock, timer: _timer, ...base } = full as typeof full & { clock?: unknown; timer?: unknown };
    void _clock;
    void _timer;
    for (const name of [...PRODUCTION_ENTRY_INJECTION_FIELDS, "readinessForTest"]) expect(name in base, name).toBe(false);
    // 試験の束（mainnet の形を持つ）と、本番の束と同じ中身の写し。
    for (const constants of [TEST_MAINNET_SHAPE_CONSTANTS, { ...PRODUCTION_DEPLOYMENT_CONSTANTS }, { ...PRODUCTION_DEPLOYMENT_CONSTANTS, mainnetShape: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape }]) {
      expect(productionMainnetEntryRefusalOf({ ...base, constants })).toBe("not_production_bundle");
      await expect(createProductionMainnetFacilitator({ ...base, constants, env: watched({ ...base.env }) })).rejects.toThrow("mainnet_bundle_mismatch");
    }
    const production = { ...base, constants: PRODUCTION_DEPLOYMENT_CONSTANTS };
    // 試験の欄と、chain の読み取り・時計を外から決める欄は、どれも拒む（値が `undefined` でも、継いだ欄でも、数えられない欄でも。getter は呼ばない）。
    let getterCalls = 0;
    const overrides: Record<string, unknown>[] = [
      { readinessForTest: () => true },
      { listenPortForTest: 0 },
      { readinessForTest: undefined },
      { transportOf },
      { chainIoOf },
      { clock: { now: () => 0 } },
      { timer: () => () => {} },
      Object.defineProperty({}, "transportOf", { enumerable: false, value: transportOf }) as Record<string, unknown>,
      Object.defineProperty({}, "chainIoOf", { enumerable: true, get: () => ((getterCalls += 1), chainIoOf) }) as Record<string, unknown>,
    ];
    for (const override of overrides) {
      const options = Object.defineProperties({ ...production, env: watched({ ...base.env }) }, Object.getOwnPropertyDescriptors(override));
      expect(productionMainnetEntryRefusalOf(options), Object.getOwnPropertyNames(override).join()).toBe("test_override");
      await expect(createProductionMainnetFacilitator(options as never)).rejects.toThrow("mainnet_test_override");
    }
    // 継いだ欄（prototype の上）も拒む。
    expect(productionMainnetEntryRefusalOf(Object.assign(Object.create({ transportOf }) as object, production))).toBe("test_override");
    expect(getterCalls).toBe(0);
    // 本番の束そのもの・差し替えなし: 守りは通るが、P-T13c では、いつも本番の拒否で止まる（env を読まず、何も作らない）。
    expect(productionMainnetEntryRefusalOf(production)).toBeUndefined();
    await expect(createProductionMainnetFacilitator({ ...production, env: watched({ ...base.env }) })).rejects.toThrow(FACILITATOR_MAINNET_REFUSAL);
    expect(reads).toEqual([]);
    expect(transports).toEqual([]);
  });

  test.each(["tools/remote-router-process.ts", "tools/evm-testnets-router-process.ts", "tools/private-v2-joint-router-process.ts", "tools/t7-router-process.ts"])(
    "静的検査: %s は、能力（鍵）を組む前に入口の拒否を通り、検査済みの文書を起動（`startRouter`。本番の Router の子は `startProductionRouter`）に渡す",
    (file) => {
      const source = readFileSync(path.resolve(import.meta.dirname, "../..", file), "utf8");
      const gate = source.indexOf("routerProcessMainnetRefusalOf(process.env");
      const keys = source.search(/(routerProcessCapabilitiesOf|evmTestnetsCapabilitiesOf)\(process\.env\)|process\.env\["T7_PAYER_PRIVATE_KEY"\]/);
      expect(gate).toBeGreaterThan(0);
      expect(keys).toBeGreaterThan(gate);
      expect(source).toContain("checkedConfigDocument");
    },
  );
});

test("Router の mainnet の形: 与えてはいけない env の名前の拒否は、token・証拠の RPC・鍵の値を読む前（記録つきの Proxy）", () => {
  const { document, env: valid } = validMainnetRaw();
  for (const forbidden of ["ROUTER_SUBETHA_FACILITATOR_URL", "ROUTER_SUBETHA_EXACT_ANYTHING", "SUBETHA_OUTBOUND_MPP_KEY"]) {
    const { env, reads: envReads } = recordingEnv({ ...valid, [forbidden]: "x" });
    expect(() => mainnetRuntimeConfigOfDocument(document, env, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).toThrow(`mainnet shape forbids env ${forbidden}`);
    for (const secret of [INBOUND_FACILITATOR_TOKEN_ENV, INBOUND_EVIDENCE_RPC_URL_ENV, "ROUTER_PRINCIPAL_TOKENS", "SUBETHA_OUTBOUND_X402_KEY", "ROUTER_REFUND_OPERATOR_TOKEN"]) {
      expect(envReads, `${forbidden} → ${secret}`).not.toContain(secret);
    }
  }
});
