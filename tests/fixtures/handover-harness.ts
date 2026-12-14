/**
 * credential handover の wire の harness（試験基盤。`docs/credential-handover-design.md` §10、タスク T-8）。
 * - Router: 実 `startRouter` の子（`router-handover-process.ts`。実合成・実 adapter・守られた transport・journal・照合）
 * - USDC の受信: 署名を実際に検証する x402 facilitator の fixture（プロセス内、TLS）
 * - zUSDC の受信: 合成 Coordinator（子、loopback）
 * - 上流: x402 の Provider の fixture（プロセス内、TLS）。支払いつきの要求は全て `seen.payments` に残る（Router が有料の送出をしていないことの確かめ）
 * 資金は動かない。外へは出ない（表に無いホスト名への接続は失敗する）。
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";

import { MPP_FIXTURE_CURRENCY, startMppUpstream, type MppUpstream } from "./dynamic/mpp-upstream.js";
import { startTempoRpc, type TempoRpc } from "./dynamic/tempo-rpc.js";
import { startVerifyingFacilitator, type VerifyingFacilitator } from "./dynamic/verifying-facilitator.js";
import { FIXTURE_ASSET, FIXTURE_NETWORK, FIXTURE_PAY_TO, FIXTURE_TX, standardAccept, startX402Upstream, type X402Upstream } from "./dynamic/x402-upstream.js";
import { runToExit, startListening, type Listening, type RunResult } from "./loopback.js";
import type { TlsMaterial } from "./tls/generate.js";

export const NETWORK = FIXTURE_NETWORK;
export const CHAIN_ID = 84532;
export const USDC = FIXTURE_ASSET;
export const ZUSDC = "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f";
export const PROVIDER_PAY_TO = FIXTURE_PAY_TO;
/** この口の USDC の専用の受取先。 */
export const HANDOVER_PAY_TO = "0x00000000000000000000000000000000000C0FFE";
/** 既存の入口（静的 route）の受取先と、動的プロファイルの受取先。 */
export const STATIC_PAY_TO = "0x00000000000000000000000000000000000000A1";
export const DYNAMIC_PAY_TO = "0x00000000000000000000000000000000000000A2";
export const CANONICAL_BASE_URL = "http://127.0.0.1:8500";
export const ALICE = { id: "alice", token: "tok-alice-synthetic" };
export const BOB = { id: "bob", token: "tok-bob-synthetic" };
export const HOSTS = { provider: "provider.test", facilitator: "facilitator.other.test", staticUpstream: "static.provider.test", mppProvider: "mpp.provider.test" } as const;
export const USDC_PROFILE = "ho-usdc";
export const ZUSDC_PROFILE = "ho-zusdc";
/** 上流が MPP の入口（`mpp: true` のときだけ置く）。 */
export const USDC_MPP_PROFILE = "ho-usdc-mpp";
export const ZUSDC_MPP_PROFILE = "ho-zusdc-mpp";
export const USDC_MPP_ENTRY = "usdc-mpp";
export const ZUSDC_MPP_ENTRY = "zusdc-mpp";
export const TEMPO_NETWORK = "eip155:42431";
/** ガス代の上限（設定の `destination.maxFee`。fixture の見積もりに余裕を掛けた cap が入り、zUSDC の 1 件の上限（上流の額の上限 + 手数料の最大 ≤ 20000）にも収まる大きさ）。 */
export const MPP_MAX_FEE = "8000";
export const STATIC_ROUTE = "r-static-usdc";
export const EXACT_ROUTE = "md-zusdc-exact";
export const DYNAMIC_PROFILE = "dyn-usdc";
/** 上流の額（1000）+ 手数料（flat 1000）= 注文の額。静的 route の額と同じにしてある（同額の入口またぎ）。 */
export const UPSTREAM_AMOUNT = "1000";
export const ORDER_AMOUNT = "2000";
const COORDINATOR_PROVIDER = "router-test";
const COORDINATOR_BEARER = "fixture-provider-token-0123";
const runtimeRoot = path.resolve(import.meta.dirname, "../../runtime");

export type Pay = "usdc" | "zusdc";

export interface HandoverHarnessOptions {
  readonly tls: TlsMaterial;
  /** この口のプロファイル（既定は両方）。空の配列 = `handover` 節そのものが無い構成。 */
  readonly pays?: readonly Pay[];
  /** `subetha-exact` の静的 route と動的 x402 プロファイルも同じ Router に置く。既定は置かない（`dynamic`・`private` の無い構成: x402 の USDC の静的 route 1 本 + この口）。 */
  readonly entries?: boolean;
  readonly acceptSeconds?: number;
  readonly issueGraceMs?: number;
  /** 起動時の停止点（`HandoverStopPoint`）。 */
  readonly stopAt?: string;
  readonly coordinatorArgs?: readonly string[];
  /** Router を起動しない（試験が `startRouter` を呼ぶ）。 */
  readonly skipRouter?: boolean;
  /**
   * 上流が MPP の入口（`usdc-mpp`・`zusdc-mpp`）も置く（`docs/handover-mpp-upstream-design.md`）: 実 `mppx/server` の上流の fixture（`mpp.provider.test`）と
   * 合成の Tempo の RPC（`other.test`）を立て、Router の子に Tempo の能力（乱数鍵）を渡す。既定は置かない（今の構成と同じ）。
   */
  readonly mpp?: boolean;
}

/** 上流が MPP の fixture（`mpp: true` のときだけ）。 */
export interface HandoverMppFixtures {
  readonly rpc: TempoRpc;
  readonly upstream: MppUpstream;
  /** 上流の URL の origin（`https://mpp.provider.test`）。 */
  readonly origin: string;
}

export interface JournalRow {
  readonly paymentId: string;
  readonly event: string;
  readonly patch: Record<string, unknown>;
}

export interface HandoverHarness {
  readonly dir: string;
  readonly journalPath: string;
  readonly vaultDir: string;
  readonly signalPath: string;
  /** Router の子に渡す env（試験が同じ設定を process 内で読むため）。 */
  readonly env: Readonly<Record<string, string>>;
  readonly provider: X402Upstream;
  readonly facilitator: VerifyingFacilitator;
  /** 合成 Coordinator（zUSDC のプロファイルか `subetha-exact` の route があるときだけ）。 */
  readonly coordinator: Listening | undefined;
  router: Listening;
  /** Router の送信鍵のアドレス（今の子のもの）。 */
  signer: string;
  /** Router の Tempo の送信鍵のアドレス（今の子のもの。`mpp: true` のときだけ）。 */
  tempoSigner: string;
  /** 上流が MPP の fixture（`mpp: true` のときだけ）。 */
  readonly mpp: HandoverMppFixtures | undefined;
  /** 設定の文書（試験が書き換えて `startRouter({ document })` に渡せる）。 */
  readonly document: Record<string, unknown>;
  startRouter(options?: { stopAt?: string; document?: Record<string, unknown> }): Promise<void>;
  /** 起動に失敗することを確かめる（終了まで走らせる）。 */
  runRouterToExit(document: Record<string, unknown>): Promise<RunResult>;
  killRouter(): Promise<void>;
  stopRouter(): Promise<void>;
  stopAll(): Promise<void>;
  journal(): JournalRow[];
  coordinatorCalls(): Promise<{ byRoute: Record<string, number>; byOrder: Record<string, Record<string, number>> }>;
  /** Router の子（これまでの全て）が、Tempo の元の鍵の `signTransaction` を呼んだ回数。 */
  tempoSignCount(): number;
  /** これまでの全ての Router の子の stdout・stderr。 */
  logs(): string;
  /** 外への呼び出しの数（facilitator の verify・settle、Coordinator の全呼び出し、上流の読み取りと支払い）。 */
  externalCalls(): Promise<{ verify: number; settle: number; coordinator: number; challenges: number; payments: number }>;
}

export function principalHeaders(principal: { id: string; token: string } = ALICE): Record<string, string> {
  return { "x-router-principal": principal.id, authorization: `Bearer ${principal.token}` };
}

/** この口の URL。 */
export function orderUrl(harness: Pick<HandoverHarness, "router">, pay: string, order: string, upstreamUrl: string): string {
  return `${harness.router.baseUrl}/x402/v1/handover/${pay}/${order}/${Buffer.from(upstreamUrl, "utf8").toString("base64url")}`;
}

function documentOf(options: HandoverHarnessOptions, vaultDir: string): Record<string, unknown> {
  const pays = options.pays ?? ["usdc", "zusdc"];
  const entries = options.entries === true;
  const destination = { scheme: "exact", network: NETWORK, asset: USDC, decimals: 6, tokenDomain: { name: "USDC", version: "2" } };
  const fee = { flat: "1000", bps: 0, min: "1000" };
  const x402Profiles = pays.map((pay) =>
    pay === "usdc"
      ? { id: USDC_PROFILE, pay, sourceRail: "x402", source: { network: NETWORK, asset: USDC, decimals: 6, payTo: HANDOVER_PAY_TO }, destination, maxUpstreamAmount: "10000", fee }
      : { id: ZUSDC_PROFILE, pay, sourceRail: "subetha-exact", source: { network: NETWORK, asset: ZUSDC, decimals: 6 }, destination, maxUpstreamAmount: "10000", fee },
  );
  // 上流が MPP の入口: 同じ `pay` の x402 の入口と並べて置く（USDC の受取先は同じ専用のアドレス）。
  const mppDestination = { scheme: "tempo/charge", network: TEMPO_NETWORK, asset: MPP_FIXTURE_CURRENCY, decimals: 6, feeAsset: MPP_FIXTURE_CURRENCY, maxFee: MPP_MAX_FEE };
  const mppProfiles =
    options.mpp === true
      ? pays.map((pay) =>
          pay === "usdc"
            ? { id: USDC_MPP_PROFILE, entry: USDC_MPP_ENTRY, pay, sourceRail: "x402", rail: "mpp", source: { network: NETWORK, asset: USDC, decimals: 6, payTo: HANDOVER_PAY_TO }, destination: mppDestination, maxUpstreamAmount: "10000", fee }
            : { id: ZUSDC_MPP_PROFILE, entry: ZUSDC_MPP_ENTRY, pay, sourceRail: "subetha-exact", rail: "mpp", source: { network: NETWORK, asset: ZUSDC, decimals: 6 }, destination: mppDestination, maxUpstreamAmount: "10000", fee },
        )
      : [];
  const profiles = [...x402Profiles, ...mppProfiles];
  const wide = { quotesPerMinuteGlobal: 1000, quotesPerMinutePerSource: 1000, purchasesPerMinuteGlobal: 1000, purchasesPerMinutePerSource: 1000, perHostPerMinute: 1000, perAddressPerMinute: 1000, perAddressConcurrent: 64, perHostConcurrent: 64, concurrentGlobal: 64, concurrentPerSource: 64 };
  // 静的 route は 1 本は要る（`router.routes` は空にできない）: x402 の USDC の静的 route を常に置く。`entries` で `subetha-exact` の静的 route と動的プロファイルを足す。
  const routes: Record<string, unknown> = {
    [STATIC_ROUTE]: { routeId: STATIC_ROUTE, canonicalPath: `/v1/routes/${STATIC_ROUTE}/resource`, rail: "x402", sourceRail: "x402", source: { amount: ORDER_AMOUNT, asset: USDC, decimals: 6, network: NETWORK, payTo: STATIC_PAY_TO }, destination: { scheme: "exact", network: NETWORK, asset: USDC, payTo: PROVIDER_PAY_TO } },
    ...(entries
      ? { [EXACT_ROUTE]: { routeId: EXACT_ROUTE, canonicalPath: `/v1/routes/${EXACT_ROUTE}/resource`, rail: "x402", sourceRail: "subetha-exact", source: { amount: ORDER_AMOUNT, asset: ZUSDC, decimals: 6, network: NETWORK }, destination: { scheme: "exact", network: NETWORK, asset: USDC, payTo: PROVIDER_PAY_TO } } }
      : {}),
  };
  return {
    router: {
      approvalTtlMs: 60_000,
      routes,
      budget: { maxPurchases: 16, buckets: [{ network: NETWORK, asset: USDC, maxTotal: "1000000", maxPerPurchase: "20000" }, ...(entries ? [{ network: NETWORK, asset: ZUSDC, maxTotal: "1000000", maxPerPurchase: "20000" }] : [])] },
      ...(entries
        ? {
            dynamic: {
              enabled: true,
              profiles: {
                [DYNAMIC_PROFILE]: { profileId: DYNAMIC_PROFILE, sourceRail: "x402", source: { network: NETWORK, asset: USDC, decimals: 6, payTo: DYNAMIC_PAY_TO }, rail: "x402", destination, par: true, maxUpstreamAmount: "10000", fee },
              },
              budget: { maxPurchases: 50, buckets: [{ network: NETWORK, asset: USDC, maxTotal: "10000000", maxPerPurchase: "20000" }] },
              limits: wide,
              denyHosts: [],
            },
          }
        : {}),
      ...(pays.length === 0
        ? {}
        : {
            handover: {
              profiles,
              budget: {
                maxPurchases: 200,
                buckets: [
                  { network: NETWORK, asset: USDC, maxTotal: "10000000", maxPerPurchase: "20000" },
                  { network: NETWORK, asset: ZUSDC, maxTotal: "10000000", maxPerPurchase: "20000" },
                  ...(options.mpp === true ? [{ network: TEMPO_NETWORK, asset: MPP_FIXTURE_CURRENCY, maxTotal: "10000000", maxPerPurchase: "100000" }] : []),
                ],
              },
              ...(options.mpp === true ? { tempo: {} } : {}),
              limits: { ...wide, maxUnsettledPromotionsPerDay: 100 },
              acceptSeconds: options.acceptSeconds ?? 120,
              issueGraceMs: options.issueGraceMs ?? 60_000,
              minCredentialLifetimeMs: 20_000,
              vaultDir,
              maxStoredCredentials: 64,
              maxStoredBytes: 1_048_576,
            },
          }),
    },
    // zUSDC の注文は静的 route と同じ adapter の上限（未解決の注文の数。既定 3）を使う（設計 §11）。試験は未払いの注文を並べるので広げる。
    ...(pays.includes("zusdc") || entries ? { subethaExact: { limits: { maxRequestsTotal: 5000, maxUnresolved: 64, requestsPerMinute: 1000 } } } : {}),
    x402: { upstreams: { [STATIC_ROUTE]: `https://${HOSTS.staticUpstream}/v1/static`, ...(entries ? { [EXACT_ROUTE]: `https://${HOSTS.staticUpstream}/v1/static` } : {}) } },
  };
}

/**
 * 上流の Provider の支払いつきの要求への応答: v2 の封筒で、`accepted` が今の offer と同じ受取先・額なら 200 と領収（payer = 署名の `from`）。
 * それ以外は 402（払えていない）。署名そのものの検証は試験が `seen.payments` に対して行う（`verifyUpstreamPayment`）。
 */
function providerPay(payment: unknown): { status: number; body: string; contentType?: string; receipt?: Record<string, unknown> } {
  const p = payment as { x402Version?: unknown; accepted?: Record<string, unknown>; payload?: { authorization?: Record<string, unknown>; signature?: unknown } } | undefined;
  const authorization = p?.payload?.authorization;
  if (p?.x402Version !== 2 || authorization === undefined || typeof authorization["from"] !== "string" || typeof p.payload?.signature !== "string") return { status: 402, body: JSON.stringify({ error: "payment_invalid" }) };
  if (String(authorization["to"]).toLowerCase() !== PROVIDER_PAY_TO.toLowerCase() || authorization["value"] !== UPSTREAM_AMOUNT) return { status: 402, body: JSON.stringify({ error: "payment_invalid" }) };
  return { status: 200, body: JSON.stringify({ ok: true, data: { symbol: "ETH" } }), contentType: "application/json", receipt: { success: true, network: NETWORK, transaction: FIXTURE_TX, payer: authorization["from"] } };
}

export async function startHandoverHarness(options: HandoverHarnessOptions): Promise<HandoverHarness> {
  mkdirSync(runtimeRoot, { recursive: true });
  const dir = mkdtempSync(path.join(runtimeRoot, "t8-handover-"));
  const journalPath = path.join(dir, "journal.ndjson");
  const vaultDir = path.join(dir, "vault");
  const signalPath = path.join(dir, "stop.signal");
  const tempoSignLog = path.join(dir, "tempo-sign.log");
  const configPath = path.join(dir, "router.config.json");
  const caPath = path.join(dir, "ca.pem");
  const tokenFile = path.join(dir, "provider.token");
  writeFileSync(caPath, options.tls.ca);
  writeFileSync(tokenFile, `${COORDINATOR_BEARER}\n`, { mode: 0o600 });
  chmodSync(tokenFile, 0o600);
  const pays = options.pays ?? ["usdc", "zusdc"];
  const document = documentOf(options, vaultDir);

  const provider = await startX402Upstream(options.tls, HOSTS.provider);
  provider.state.accepts = [standardAccept({ amount: UPSTREAM_AMOUNT })];
  provider.state.pay = ({ payment }) => providerPay(payment);
  const facilitator = await startVerifyingFacilitator({ tls: options.tls });
  const needsCoordinator = pays.includes("zusdc") || options.entries === true;
  const coordinator = needsCoordinator
    ? await startListening("tests/fixtures/subetha-exact-facilitator.ts", [...(options.coordinatorArgs ?? []), "--provider-id", COORDINATOR_PROVIDER, "--bearer", COORDINATOR_BEARER, "--chain-id", String(CHAIN_ID), "--asset", ZUSDC, "--ttl-seconds", "600"])
    : undefined;

  // 上流が MPP の fixture: 合成の Tempo の RPC（ブロックの時刻は実時間）と、実 `mppx/server` の上流。
  let mpp: HandoverMppFixtures | undefined;
  if (options.mpp === true) {
    const rpc = await startTempoRpc({ tls: options.tls });
    rpc.blockTimestamp = () => Math.floor(Date.now() / 1000);
    const upstream = await startMppUpstream(options.tls, rpc.plainUrl, HOSTS.mppProvider);
    mpp = { rpc, upstream, origin: `https://${HOSTS.mppProvider}` };
  }
  const env: Record<string, string> = {
    ROUTER_CONFIG_PATH: configPath,
    ROUTER_JOURNAL_PATH: journalPath,
    ROUTER_HTTP_PORT: "0",
    ROUTER_CANONICAL_BASE_URL: CANONICAL_BASE_URL,
    ROUTER_PRINCIPAL_TOKENS: `${ALICE.id}:${ALICE.token},${BOB.id}:${BOB.token}`,
    ROUTER_ADAPTER_MODE: "real",
    ROUTER_SUBETHA_FACILITATOR_URL: "http://127.0.0.1:1",
    ROUTER_X402_INBOUND_FACILITATOR_URL: `https://${HOSTS.facilitator}`,
    ...(coordinator === undefined
      ? {}
      : {
          ROUTER_SUBETHA_EXACT_FACILITATOR_URL: `${coordinator.baseUrl}/p/${COORDINATOR_PROVIDER}`,
          ROUTER_SUBETHA_EXACT_SETTLE_FACILITATOR_URL: `${coordinator.baseUrl}/xfac`,
          ROUTER_SUBETHA_EXACT_TOKEN_FILE: tokenFile,
        }),
    SUBETHA_TEST_CA_PATH: caPath,
    SUBETHA_TEST_DIAL_MAP: JSON.stringify({
      [HOSTS.provider]: provider.port,
      [HOSTS.staticUpstream]: provider.port,
      [HOSTS.facilitator]: facilitator.port,
      ...(mpp === undefined ? {} : { [HOSTS.mppProvider]: mpp.upstream.port, [new URL(mpp.rpc.url).hostname]: mpp.rpc.port }),
    }),
    HANDOVER_STOP_SIGNAL: signalPath,
    ...(mpp === undefined ? {} : { SUBETHA_TEST_TEMPO_RPC_URL: mpp.rpc.url, SUBETHA_TEST_TEMPO_SIGN_LOG: tempoSignLog }),
  };
  const past: string[] = [];
  const childEnv = (stopAt: string | undefined): Record<string, string> => ({ ...env, ...(stopAt === undefined ? {} : { HANDOVER_STOP_AT: stopAt }) });
  const keep = (): void => {
    if (harness.router !== undefined) past.push(harness.router.stdout(), harness.router.stderr());
  };

  const harness: HandoverHarness = {
    dir,
    journalPath,
    vaultDir,
    signalPath,
    env,
    provider,
    facilitator,
    coordinator,
    router: undefined as unknown as Listening,
    signer: "",
    tempoSigner: "",
    mpp,
    document,
    async startRouter(start = {}) {
      if (harness.router !== undefined) {
        await harness.router.stop().catch(() => undefined);
        keep();
      }
      writeFileSync(configPath, JSON.stringify(start.document ?? document, null, 2));
      harness.router = await startListening("tests/fixtures/router-handover-process.ts", [], childEnv(start.stopAt), { listenTimeoutMs: 30_000 });
      const operator = harness.router.stdout().split("\n").filter((line) => line.startsWith("{")).map((line) => JSON.parse(line) as { event?: string; address?: string; tempoAddress?: string }).find((line) => line.event === "operator");
      harness.signer = operator?.address ?? "";
      harness.tempoSigner = operator?.tempoAddress ?? "";
    },
    async runRouterToExit(failing) {
      if (harness.router !== undefined) {
        await harness.router.stop().catch(() => undefined);
        keep();
        harness.router = undefined as unknown as Listening;
      }
      writeFileSync(configPath, JSON.stringify(failing, null, 2));
      const result = await runToExit("tests/fixtures/router-handover-process.ts", [], childEnv(undefined));
      past.push(result.stdout, result.stderr);
      return result;
    },
    async killRouter() {
      await harness.router.kill("SIGKILL");
      keep();
      harness.router = undefined as unknown as Listening;
    },
    async stopRouter() {
      if (harness.router === undefined) return;
      await harness.router.stop().catch(() => undefined);
      keep();
      harness.router = undefined as unknown as Listening;
    },
    async stopAll() {
      await harness.stopRouter();
      await Promise.all([provider.close(), facilitator.close(), coordinator?.stop(), mpp?.upstream.close(), mpp?.rpc.close()]);
    },
    journal: () =>
      (existsSync(journalPath) ? readFileSync(journalPath, "utf8") : "")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as JournalRow),
    coordinatorCalls: async () =>
      coordinator === undefined ? { byRoute: {}, byOrder: {} } : ((await (await fetch(`${coordinator.baseUrl}/_fixture/calls`)).json()) as { byRoute: Record<string, number>; byOrder: Record<string, Record<string, number>> }),
    tempoSignCount: () => (existsSync(tempoSignLog) ? readFileSync(tempoSignLog, "utf8").split("\n").filter((line) => line !== "").length : 0),
    logs: () => [...past, ...(harness.router === undefined ? [] : [harness.router.stdout(), harness.router.stderr()])].join("\n"),
    async externalCalls() {
      const calls = await harness.coordinatorCalls();
      return {
        verify: facilitator.calls.verify,
        settle: facilitator.calls.settle,
        coordinator: Object.values(calls.byRoute).reduce((sum, count) => sum + count, 0),
        challenges: provider.seen.challenges,
        payments: provider.seen.payments.length,
      };
    },
  };
  if (options.skipRouter !== true) {
    try {
      await harness.startRouter(options.stopAt === undefined ? {} : { stopAt: options.stopAt });
    } catch (error) {
      await Promise.all([provider.close(), facilitator.close(), coordinator?.stop(), mpp?.upstream.close(), mpp?.rpc.close()]);
      throw error;
    }
  }
  return harness;
}

/** 走査の対象のファイル（`dir` の下の全ての通常ファイル。相対パスと中身）。 */
export function filesUnder(dir: string): { readonly file: string; readonly text: string }[] {
  const out: { file: string; text: string }[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const full = path.join(current, name);
      const stat = statSync(full);
      if (stat.isDirectory()) walk(full);
      else if (stat.isFile()) out.push({ file: path.relative(dir, full), text: readFileSync(full, "latin1") });
    }
  };
  walk(dir);
  return out;
}

export function removeHarnessDir(harness: Pick<HandoverHarness, "dir">): void {
  rmSync(harness.dir, { recursive: true, force: true });
}
