/**
 * 上流が MPP の受け渡しの rail の試験の共通部分（署名口・独立の検査の試験が使う）。
 * 実 TCP / TLS の fixture（実 `mppx/server` と合成の Tempo RPC）。鍵は乱数。資金は動かない。
 */
import https from "node:https";

import { createClient, http, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { tempoModerato } from "viem/tempo/chains";

import { createHandoverTempoRail } from "../../src/adapters/outbound/handover-tempo.js";
import { HANDOVER_TEMPO_DEFAULTS, type HandoverMppProfile, type HandoverTempoConfig } from "../../src/config.js";
import { DYNAMIC_RESPONSE_LIMITS } from "../../src/net/bounded-body.js";
import { createGuardedTransport } from "../../src/net/guarded-fetch.js";
import type { HandoverTempoRail, PreparedTempoTransfer } from "../../src/ports/handover-outbound.js";
import { dialTo, publicLookup } from "../fixtures/dynamic/dial.js";
import { MPP_FIXTURE_CHAIN_ID, MPP_FIXTURE_CURRENCY, startMppUpstream, type MppUpstream } from "../fixtures/dynamic/mpp-upstream.js";
import { startTempoRpc, type TempoRpc } from "../fixtures/dynamic/tempo-rpc.js";
import type { TlsMaterial } from "../fixtures/tls/generate.js";

export const TEMPO_PROFILE_ID = "ho-usdc-mpp";
export const TEMPO_URL = "https://provider.test/v1/data?x=1";

export const tempoProfile = (maxFee = "5000"): HandoverMppProfile => ({
  profileId: TEMPO_PROFILE_ID,
  pay: "usdc",
  entry: "usdc-mpp",
  sourceRail: "x402",
  source: { network: "eip155:84532", asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e", decimals: 6, payTo: "0x00000000000000000000000000000000000000b0" },
  rail: "mpp",
  destination: { scheme: "tempo/charge", network: "eip155:42431", asset: MPP_FIXTURE_CURRENCY, decimals: 6, feeAsset: MPP_FIXTURE_CURRENCY, maxFee, feeMargin: 0 },
  par: true,
  maxUpstreamAmount: "100000",
  fee: { flat: "1000", bps: 0, min: "1000" },
});

export interface TempoHarness {
  readonly rpc: TempoRpc;
  readonly upstream: MppUpstream;
  readonly rail: HandoverTempoRail;
  /** 元の鍵（spy なし。試験が自分で署名を作るとき用）。 */
  readonly real: PrivateKeyAccount;
  readonly privateKey: Hex;
  /** rail と署名口に渡す account（どの署名の関数も呼び出しを数える）。 */
  readonly account: PrivateKeyAccount;
  /** 元の鍵の `signTransaction` に渡った取引（順に）。 */
  readonly signedTransactions: unknown[];
  readonly keyCalls: () => number;
  /** 壁時計と単調時計（ミリ秒）。 */
  readonly clock: { ms: number; mono: number };
  readonly now: () => number;
  readonly monotonicNow: () => number;
  /** 探り → 最初の offer で用意（成功を要求する）。 */
  prepare(): Promise<PreparedTempoTransfer>;
  /** credential を、別の接続から上流（実 `mppx/server`）に出す。 */
  submit(authorization: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>;
}

export async function startTempoHarness(tls: TlsMaterial, closers: (() => Promise<void>)[], options: { tempo?: Partial<HandoverTempoConfig> } = {}): Promise<TempoHarness> {
  const rpc = await startTempoRpc({ tls });
  closers.push(rpc.close);
  const upstream = await startMppUpstream(tls, rpc.plainUrl);
  closers.push(upstream.close);
  const privateKey = generatePrivateKey();
  const real = privateKeyToAccount(privateKey);
  let keyCalls = 0;
  const signedTransactions: unknown[] = [];
  const count = <T extends (...args: never[]) => unknown>(fn: T): T =>
    ((...args: never[]) => {
      keyCalls += 1;
      return fn(...args);
    }) as T;
  const account = {
    ...real,
    sign: count(real.sign),
    signMessage: count(real.signMessage),
    signTypedData: count(real.signTypedData),
    signAuthorization: count(real.signAuthorization),
    signTransaction: (async (transaction: never, signOptions?: never) => {
      keyCalls += 1;
      signedTransactions.push(transaction);
      return real.signTransaction(transaction, signOptions);
    }) as PrivateKeyAccount["signTransaction"],
  } as PrivateKeyAccount;
  // 実時間に合わせる（実 `mppx/server` が同じ時刻で `validBefore` を見る）。秒の境界から 400 ms。
  const clock = { ms: Math.floor(Date.now() / 1000) * 1000 + 400, mono: 5_000 };
  rpc.blockTimestamp = () => Math.floor(clock.ms / 1000);
  const transport = createGuardedTransport({
    allowLoopback: false,
    report: () => {},
    interfaces: () => [],
    tls: { ca: [tls.ca] },
    lookup: (hostname, lookupOptions, callback) => publicLookup()(hostname, lookupOptions, callback),
    dialForTest: dialTo({ "provider.test": upstream.port, "other.test": rpc.port }),
    maxHeaderSize: DYNAMIC_RESPONSE_LIMITS.maxHeaderBytes,
    dns: { timeoutMs: 2_000, maxInFlight: 16 },
  });
  const client = createClient({ chain: tempoModerato, transport: http(rpc.url, { retryCount: 0 }) });
  const now = (): number => clock.ms;
  const monotonicNow = (): number => clock.mono;
  const rail = createHandoverTempoRail(
    { chainId: MPP_FIXTURE_CHAIN_ID, account: account as never, getClient: () => client as never, mode: "pull", kind: "real-key" },
    { profiles: { [TEMPO_PROFILE_ID]: tempoProfile() }, tempo: { ...HANDOVER_TEMPO_DEFAULTS, ...options.tempo }, transport, now, monotonicNow },
  );
  return {
    rpc,
    upstream,
    rail,
    real,
    privateKey,
    account,
    signedTransactions,
    keyCalls: () => keyCalls,
    clock,
    now,
    monotonicNow,
    prepare: async () => {
      const found = await rail.discover(TEMPO_PROFILE_ID, { url: TEMPO_URL, method: "GET" });
      const outcome = await rail.prepare({ profileId: TEMPO_PROFILE_ID, offer: found.offers[0]!, challenge: found.challenge, maxFee: "5000", issueBy: clock.ms + 60_000 });
      if (!outcome.ok) throw new Error(`prepare failed: ${outcome.reason}`);
      return outcome.prepared;
    },
    submit: (authorization) =>
      new Promise((resolve, reject) => {
        const request = https.request({ host: "127.0.0.1", port: upstream.port, path: "/v1/data?x=1", method: "GET", headers: { host: "provider.test", authorization }, servername: "provider.test", ca: tls.ca, agent: false }, (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString("utf8") }));
        });
        request.on("error", reject);
        request.end();
      }),
  };
}

/** P の写し（凍結していない、要求として渡す用）。 */
export function requestOf(prepared: PreparedTempoTransfer): Record<string, unknown> {
  const transaction = prepared.transaction;
  return { ...transaction, calls: [{ ...transaction.calls[0] }] };
}
