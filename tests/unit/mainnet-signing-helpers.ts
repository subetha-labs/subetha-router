/**
 * 支払いの同一性と署名の境目の試験（タスク P-T4c: `mainnet-identity.test.ts`・`mainnet-signing-boundary.test.ts`）が使う、組み立てた行と署名の道具。
 *
 * - 行を作る側（handover の実際の道）はまだ印のある行を書かないので、行は組み立てて store の追記の口か再生に渡す（実際の道での確かめは P-T5b・P-T5d）。
 * - 鍵は、試験の中で作る使い捨ての鍵だけ。network・RPC には触れない（署名は手元の計算）。
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { signX402PaymentOnly, type X402SignOnlyResult } from "../../src/adapters/outbound/x402-dynamic.js";
import { approvedHandoverLimitsOf, type ApprovedHandoverLimits } from "../../src/config.js";
import { mainnetJournalIdentityOf, resolvedMainnetManagedStorageOf, type MainnetRuntimeConfig } from "../../src/config-mainnet.js";
import { markedSigningBoundaryOf } from "../../src/core/handover.js";
import { fingerprintOf } from "../../src/core/intent.js";
import type { Journal, JournalRecord, MainnetJournal } from "../../src/core/journal.js";
import { authKeyOf, issuanceReservationKeyOf } from "../../src/core/mainnet-records.js";
import { IntentStore, handoverBindingOf, handoverCreatedPatch, openCheckedMainnetJournal, type HandoverCreatedInput } from "../../src/core/store.js";
import type { DestinationOffer, EvmSigningCapability, RecordAuthorization, SigningLastGuard } from "../../src/ports/outbound.js";
import { eip3009SigningDigestOf } from "../../src/shared/eip3009.js";
import { initMainnetJournal } from "../../tools/journal-init.js";
import { MAINNET_NETWORK, MAINNET_USDC, TEST_HANDOVER_RECIPIENT, TEST_MAINNET_SHAPE_CONSTANTS, syntheticMainnetRuntimeConfig } from "../fixtures/mainnet-shape-config.js";

export const AT = "2026-12-17T00:00:00.000Z";
export const NET = MAINNET_NETWORK;
export const USDC = MAINNET_USDC.toLowerCase();
export const PAY_TO = TEST_HANDOVER_RECIPIENT.toLowerCase();
export const URL_A = "https://upstream.example/v1/paid";
const GEN = "0123456789abcdef0123456789abcdef";
/** 組み立てた行の既定の署名者（鍵を使わない試験）。 */
export const SIGNER = "0x9999999999999999999999999999999999999999";
export const UPSTREAM_PAY_TO = "0x2222222222222222222222222222222222222222";
export const UPSTREAM = { scheme: "exact", network: NET, asset: MAINNET_USDC, amount: "100000", payTo: UPSTREAM_PAY_TO, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } };
export const CHAIN_ID = NET.slice("eip155:".length);

export const hex = (label: string): string => createHash("sha256").update(label).digest("hex");
export const orderDigestOf = (n: number): string => hex(`order-${n}`);
export const fromOf = (n: number): string => `0x${hex(`from-${n}`).slice(0, 40)}`;
export const nonceOf = (n: number): string => `0x${hex(`nonce-${n}`)}`;
export const txOf = (n: number, k: number): string => `0x${hex(`tx-${n}-${k}`)}`;
export const blockHashOf = (label: string): string => `0x${hex(`block-${label}`)}`;
export const pid = (n: number): string => `m-${n}`;

export interface Row {
  readonly paymentId: string;
  readonly event: string;
  readonly patch: Record<string, unknown>;
}
export const r = (n: number, event: string, patch: Record<string, unknown> = {}): Row => ({ paymentId: pid(n), event, patch });

/** 欄を書かないことを表す値（`markedCreated` の `signer`）。 */
export const NO_SIGNER = Symbol("no outbound signer");

/** 段階 A の注文の額（上流 100,000・換算 100,000・手数料 3,000・受信 103,000）。 */
export const STAGE_A_PRICING = Object.freeze({ upstreamAmount: "100000", converted: "100000", fee: "3000", total: "103000" });

/**
 * 印のある `created`（`signer`: この注文で署名に使う署名者。`NO_SIGNER` なら欄を書かない。`upstream`: 記録する上流の offer。
 * `pricing`: 記録する額。受信の額と受信の offer の額は `total`、宛先の見積もりは `converted` にそろえる）。
 */
export function markedCreated(n: number, signer: unknown = SIGNER, upstream: Record<string, unknown> = UPSTREAM, pricing: { upstreamAmount: string; converted: string; fee: string; total: string } = STAGE_A_PRICING): Record<string, unknown> {
  const orderDigest = orderDigestOf(n);
  const input: HandoverCreatedInput = {
    quoteId: `0xq-${n}`,
    principalId: "alice",
    requestId: `ho:${orderDigest}:${GEN}`,
    source: {
      amount: pricing.total,
      asset: MAINNET_USDC,
      network: NET,
      offer: { scheme: "exact", network: NET, asset: MAINNET_USDC, amount: pricing.total, payTo: TEST_HANDOVER_RECIPIENT, maxTimeoutSeconds: 60, extra: { entry: "usdc", challengeNonce: `0xq-${n}`, expiresAt: 1_800_000_110, routeBinding: handoverBindingOf("usdc-base", URL_A, orderDigest, GEN) } } as HandoverCreatedInput["source"]["offer"],
    },
    destination: { quoted: pricing.converted, asset: MAINNET_USDC, network: NET },
    // 選んだ上流の offer の指紋（印のある journal の再生は計算し直して照らす: 設計 §7.2、P-T5d）。
    quoteFingerprint: fingerprintOf(upstream),
    approvalDeadlineMs: 1_800_000_050_000,
    handover: { orderDigest, pay: "usdc", profileId: "usdc-base", url: URL_A, gen: GEN, upstreamOffer: upstream as unknown as DestinationOffer, pricing: { ...pricing }, acceptBy: 1_800_000_050_000, issueBy: 1_800_000_080_000, termsFingerprint: `sha256:${"7".repeat(64)}` },
  };
  const patch = handoverCreatedPatch(input) as Record<string, unknown>;
  const handover: Record<string, unknown> = { ...(patch["handover"] as Record<string, unknown>), evidence: 1 };
  if (signer !== NO_SIGNER) handover["outboundSigner"] = signer;
  return { ...patch, handover };
}

export function boundPatch(n: number, change: Record<string, unknown> = {}): Record<string, unknown> {
  return { digest: hex(`digest-${n}`), payer: fromOf(n), network: NET, asset: USDC, from: fromOf(n), to: PAY_TO, value: "103000", validAfter: "0", validBefore: "1800000100", nonce: nonceOf(n), ...change };
}

export function inclusionOf(n: number, k: number): Record<string, string> {
  return { txRef: txOf(n, k), blockNumber: String(100 + k), blockHash: blockHashOf(`${n}-${k}`), logIndex: "3" };
}

export function settledPatch(n: number, change: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    txRef: txOf(n, 0),
    eventId: nonceOf(n),
    rv: 3,
    payer: fromOf(n),
    evidence: { inclusion: { blockNumber: "100", blockHash: blockHashOf(`${n}-0`), logIndex: "3" }, observedHead: { number: "120", hash: blockHashOf("head") }, confirmations: "20", observed: [] },
    ...change,
  };
}

export const authKeyFor = (n: number): string => authKeyOf({ network: NET, asset: USDC, from: fromOf(n), nonce: nonceOf(n) });
export const reservationKeyFor = (n: number): string => issuanceReservationKeyOf({ network: NET, asset: USDC, from: fromOf(n), nonce: nonceOf(n) });

/**
 * 署名の前の記録の行。`change` は行の欄、`domain` は domain の欄を置き換える。`signingDigest` は、置き換えた後の文から計算する（`change` に
 * `signingDigest` があれば、その値）。文の形が違って計算できなければ、0 の digest を置く。
 */
export function authorizationPatch(n: number, change: Record<string, unknown> = {}, domain: Record<string, unknown> = {}, signer: string = SIGNER): Record<string, unknown> {
  const row: Record<string, unknown> = {
    orderDigest: orderDigestOf(n),
    authKey: authKeyFor(n),
    network: NET,
    asset: USDC,
    from: signer,
    to: UPSTREAM_PAY_TO,
    value: UPSTREAM.amount,
    validAfter: "0",
    validBefore: "1800000200",
    nonce: `0x${hex(`out-${n}`)}`,
    domain: { name: UPSTREAM.extra.name, version: UPSTREAM.extra.version, chainId: CHAIN_ID, verifyingContract: USDC, ...domain },
    ...change,
  };
  const d = row["domain"] as Record<string, string>;
  let digest: string | undefined;
  try {
    digest = eip3009SigningDigestOf({ domain: { name: d["name"]!, version: d["version"]!, chainId: d["chainId"]!, verifyingContract: d["verifyingContract"]! }, message: { from: row["from"] as string, to: row["to"] as string, value: row["value"] as string, validAfter: row["validAfter"] as string, validBefore: row["validBefore"] as string, nonce: row["nonce"] as string } });
  } catch {
    digest = undefined;
  }
  return { signingDigest: digest ?? `0x${"0".repeat(64)}`, ...row };
}

export function issuedPatch(signingDigest: unknown, change: Record<string, unknown> = {}): Record<string, unknown> {
  return { headerName: "PAYMENT-SIGNATURE", headerSha256: "e".repeat(64), expiresAtMs: 1_800_000_200_000, storedBytes: 612, ...(signingDigest === undefined ? {} : { signingDigest }), ...change };
}

export const HAPPY = ["created", "source_credential_bound", "source_pending", "handover_budget_reserved", "source_acknowledged", "source_settled", "handover_issuance_reserved", "handover_authorization", "handover_issued"] as const;
export type HappyEvent = (typeof HAPPY)[number];

/** 1 つの注文の正しい行（`signer`: この注文の署名者）。 */
export function happyRow(n: number, event: HappyEvent, signer: string = SIGNER): Row {
  switch (event) {
    case "created":
      return r(n, event, markedCreated(n, signer));
    case "source_credential_bound":
      return r(n, event, boundPatch(n));
    case "source_pending":
      return r(n, event);
    case "handover_budget_reserved":
      return r(n, event, { reservation: { legs: [{ network: NET, asset: MAINNET_USDC, amount: "103000" }, { network: NET, asset: MAINNET_USDC, amount: "100000" }] } });
    case "source_acknowledged":
      return r(n, event, { ackTxRef: txOf(n, 0), kind: "success" });
    case "source_settled":
      return r(n, event, settledPatch(n));
    case "handover_issuance_reserved":
      return r(n, event, { orderDigest: orderDigestOf(n), inboundIdentity: reservationKeyFor(n) });
    case "handover_authorization":
      return r(n, event, authorizationPatch(n, {}, {}, signer));
    case "handover_issued":
      return r(n, event, issuedPatch(authorizationPatch(n, {}, {}, signer)["signingDigest"]));
  }
}

export function happyTo(n: number, last: HappyEvent, signer: string = SIGNER): Row[] {
  return HAPPY.slice(0, HAPPY.indexOf(last) + 1).map((event) => happyRow(n, event, signer));
}

export function recordsOf(rows: readonly Row[]): JournalRecord[] {
  return rows.map((row, index) => ({ seq: index + 1, at: AT, paymentId: row.paymentId, event: row.event, patch: JSON.parse(JSON.stringify(row.patch)) as Record<string, unknown> }));
}

export function replay(rows: readonly Row[]): IntentStore {
  return IntentStore.replayMarked(recordsOf(rows));
}

/** 再生が、最後の行で拒む理由（その前の行までは受けること）。受ければ `undefined`。 */
export function violationAtLast(rows: readonly Row[]): string | undefined {
  replay(rows.slice(0, -1));
  try {
    replay(rows);
  } catch (error) {
    return (error as { violation?: string }).violation ?? `threw: ${String(error)}`;
  }
  return undefined;
}

// ───────────────────────── 実際の journal（印のある journal のファイル）

export interface MarkedFiles {
  readonly config: MainnetRuntimeConfig;
  readonly journal: MainnetJournal;
}

/** 試験ごとの一時の directory と、開いた journal の後始末。 */
export function createWorkspace(): { fresh(): Promise<MarkedFiles>; open(config: MainnetRuntimeConfig): Promise<MainnetJournal>; track(journal: Journal): void; tempDir(): string; cleanup(): Promise<void> } {
  const dirs: string[] = [];
  const opened: Journal[] = [];
  const tempDir = (): string => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "mainnet-signing-"));
    dirs.push(dir);
    return dir;
  };
  const open = async (config: MainnetRuntimeConfig): Promise<MainnetJournal> => {
    const managedStorage = (await resolvedMainnetManagedStorageOf(config)).managedStorage;
    const journal = await openCheckedMainnetJournal({ journalPath: config.journalPath, checkpointPath: config.checkpointPath, expect: mainnetJournalIdentityOf(config), managedStorage });
    opened.push(journal);
    return journal;
  };
  return {
    tempDir,
    open,
    track: (journal) => void opened.push(journal),
    fresh: async () => {
      const dir = tempDir();
      const base = syntheticMainnetRuntimeConfig();
      const config: MainnetRuntimeConfig = {
        ...base,
        http: { ...base.http, port: 0, refundOperatorPort: 0 },
        journalPath: path.join(dir, "journal.ndjson"),
        checkpointPath: path.join(dir, "journal.checkpoint.json"),
        router: { ...base.router, handover: { ...base.router.handover, vaultDir: path.join(dir, "vault") } },
      };
      await initMainnetJournal(config, TEST_MAINNET_SHAPE_CONSTANTS, { now: () => Date.parse(AT) });
      return { config, journal: await open(config) };
    },
    cleanup: async () => {
      for (const journal of opened.splice(0)) await journal.close().catch(() => undefined);
      for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function bytesOf(config: MainnetRuntimeConfig): string {
  return `${readFileSync(config.journalPath).toString("hex")}|${readFileSync(config.checkpointPath).toString("hex")}`;
}

/** 試験の束の承認の値から計算した上限（段階 A: 200 件、1 件の上流 100,000、受信 103,000、区分の 1 件 203,000、通算 40,600,000。タスク P-T8）。 */
export const TEST_STAGE_A_LIMITS: ApprovedHandoverLimits = approvedHandoverLimitsOf({
  network: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.network,
  asset: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.usdc.asset,
  maxPurchases: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.limits.maxPurchases,
  maxUpstreamAmount: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.limits.maxUpstreamAmount,
  fee: TEST_MAINNET_SHAPE_CONSTANTS.mainnetShape!.fee,
});

/** 今の設定の署名者（`null` なら置かない）と承認の上限（既定は段階 A。`null` なら置かない）を置いた store。 */
export async function loadLive(journal: Journal, signer: string | null = SIGNER, limits: ApprovedHandoverLimits | null = TEST_STAGE_A_LIMITS): Promise<IntentStore> {
  const store = await IntentStore.load(journal);
  if (limits !== null && store.marked) store.setMarkedLimits(limits);
  if (signer !== null) store.setLiveOutboundSigner(signer);
  return store;
}

export async function appendAll(store: IntentStore, rows: readonly Row[]): Promise<void> {
  for (const row of rows) await store.append(row.paymentId, row.event, row.patch);
}

// ───────────────────────── 使い捨ての鍵と、署名の口（送らない署名）

export interface SigningKit {
  /** 署名者のアドレス（小文字）。 */
  readonly address: string;
  /** 使い捨ての鍵そのもの（同じ鍵で、数えない別の署名を作る試験のため）。 */
  readonly key: `0x${string}`;
  readonly capability: EvmSigningCapability;
  /** 鍵を呼んだ回数。 */
  calls(): number;
  /** 鍵に渡った typed data（呼んだ順）。 */
  readonly seen: unknown[];
}

/** 試験の中で作る使い捨ての鍵（呼び出しを数える）。 */
export function createSigningKit(): SigningKit {
  const key = generatePrivateKey();
  const account = privateKeyToAccount(key);
  let calls = 0;
  const seen: unknown[] = [];
  const signer = {
    address: account.address,
    signTypedData: (message: unknown): Promise<`0x${string}`> => {
      calls += 1;
      seen.push(message);
      return account.signTypedData(message as Parameters<typeof account.signTypedData>[0]);
    },
  };
  return { address: account.address.toLowerCase(), key, capability: { network: NET, signer: signer as EvmSigningCapability["signer"], kind: "real-key" }, calls: () => calls, seen };
}

/**
 * 署名の口（`signX402PaymentOnly`: 発行の rail が使うのと同じ関数）を、上流の offer で呼ぶ。時計は実際の時計（SDK が有効の範囲を実際の時刻から作る）。
 * プロファイルの宛先（network・資産・token の domain）は、offer から作る。`lastGuard` は、渡した時だけ（どんな値でも）署名の口に渡す。
 */
export function signUpstream(
  kit: SigningKit,
  hooks: { readonly recordAuthorization?: RecordAuthorization; readonly lastGuard?: unknown; readonly offer?: Record<string, unknown>; readonly url?: string; readonly signer?: EvmSigningCapability["signer"] },
): Promise<X402SignOnlyResult> {
  const offer = (hooks.offer ?? UPSTREAM) as unknown as DestinationOffer & { readonly extra: { readonly name: string; readonly version: string } };
  const profile = { rail: "x402", destination: { scheme: "exact", network: offer.network, asset: offer.asset, decimals: 6, tokenDomain: { name: offer.extra.name, version: offer.extra.version } }, maxUpstreamAmount: "1000000" };
  return signX402PaymentOnly({
    capability: { ...kit.capability, network: offer.network, ...(hooks.signer === undefined ? {} : { signer: hooks.signer }) },
    profile: profile as never,
    approved: offer,
    challenge: { accepts: [offer], resource: { url: hooks.url ?? URL_A } } as never,
    now: Date.now,
    deadlineMs: Date.now() + 60_000,
    recordAuthorization: hooks.recordAuthorization,
    requireAuthorizationRecord: true,
    ...("lastGuard" in hooks ? { lastGuard: hooks.lastGuard as SigningLastGuard } : {}),
  });
}

export function headerOf(signed: X402SignOnlyResult): string {
  if (!signed.ok) throw new Error(`not signed: ${signed.reason}`);
  const entry = Object.entries(signed.headers).find(([name]) => name.toUpperCase() === "PAYMENT-SIGNATURE");
  if (entry === undefined) throw new Error("no PAYMENT-SIGNATURE header");
  return entry[1];
}

/** 発行の手順の、署名の境目の部分（`issue()` と同じ順: 予約 → 署名の口（記録・最後の守り）→ 照らし合わせ → 発行の記録）。 */
export async function issueThroughBoundary(store: IntentStore, n: number, kit: SigningKit): Promise<{ readonly reserved: string; readonly signed?: X402SignOnlyResult; readonly verified?: unknown; readonly recorded?: string }> {
  const boundary = markedSigningBoundaryOf(store, pid(n));
  const identity = boundary.identity();
  if (identity === undefined) return { reserved: "no_identity" };
  const reserved = await store.reserveHandoverIssuance(pid(n), orderDigestOf(n), identity);
  if (reserved !== "reserved") return { reserved };
  const signed = await signUpstream(kit, { recordAuthorization: boundary.recordAuthorization, lastGuard: boundary.lastGuard });
  if (!signed.ok) return { reserved, signed };
  const verified = await boundary.verifyIssued(headerOf(signed));
  if (!verified.ok) return { reserved, signed, verified };
  const recorded = await store.recordHandoverIssued(pid(n), { headerName: "PAYMENT-SIGNATURE", headerSha256: "e".repeat(64), expiresAtMs: 1_800_000_200_000, storedBytes: 612, signingDigest: verified.signingDigest });
  return { reserved, signed, verified, recorded };
}
