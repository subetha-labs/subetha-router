/**
 * mainnet の形の設定の fixture（**試験専用**。`docs/mainnet-public-i1-design.md` §1.1、タスク P-T2a）。
 *
 * - `TEST_MAINNET_SHAPE_CONSTANTS`: 試験だけが差し込める定数の束（名前に test を含む）。承認した値（`STAGE_A_APPROVED`）に、試験用の facilitator の
 *   loopback の origin と、試験用の返金の連絡先を足したもの。本番の束（`PRODUCTION_DEPLOYMENT_CONSTANTS`）は mainnet の形を持たない。
 * - `validMainnetRaw()`: 設計 §1.1 の表の全ての行を満たす生の設定と env（各試験はここから 1 行だけ壊す）。試験の束で読み込める
 *   （P-T2a の仮の拒否は P-T7・P-T8 が外した）。
 * - `syntheticMainnetRouterConfig()`／`syntheticMainnetRuntimeConfig()`: 検査済みの形を直接組んだもの（読み込みを通さない。後の合成の試験用）。
 * 鍵・token は架空の値（本物の秘密ではない）。
 */
import type { DeploymentConstants } from "../../src/deployment-constants.js";
import { STAGE_A_APPROVED } from "../../src/deployment-constants.js";
import { STUB_CODE_HASHES } from "./chain-rpc.js";
import type { MainnetRouterConfig, MainnetRuntimeConfig } from "../../src/config-mainnet.js";
import { DEFAULT_DYNAMIC_LIMITS, parseHandoverUpstreams, type HandoverX402Profile } from "../../src/config.js";

export const MAINNET_NETWORK = "eip155:8453";
/** Base mainnet の USDC（表と同じ綴り）。 */
export const MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
/** 試験用の受信の facilitator の loopback の origin。 */
export const TEST_FACILITATOR_ORIGIN = "http://127.0.0.1:18402";
export const TEST_REFUND_CONTACT = "refunds@example.invalid";
/** この口の受取先（架空）。大文字小文字の混じる英字の hex（EIP-55）で、受取先の比較が小文字に揃えることを試験で確かめられるように。 */
export const TEST_HANDOVER_RECIPIENT = "0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD";
export const TEST_DEPLOYMENT_ID = "0123456789abcdef0123456789abcdef";
/** 買い手に示す待ち時間（設計 §3 の G3 を満たす値）。 */
export const TEST_BUYER_WAIT_MS = 150_000;

/** 試験専用の束。**本番の入口からは渡らない**（`src/` はこの module を import しない）。 */
export const TEST_MAINNET_SHAPE_CONSTANTS: DeploymentConstants = Object.freeze({
  id: "test-only-mainnet-shape",
  mainnetShape: Object.freeze({
    ...STAGE_A_APPROVED,
    // bytecode の hash は、合成の chain の架空の code のもの（本番の値は、本物の code が無いと合わない）。
    usdc: Object.freeze({ ...STAGE_A_APPROVED.usdc, codeHashes: STUB_CODE_HASHES }),
    inboundFacilitator: Object.freeze({ ...STAGE_A_APPROVED.inboundFacilitator, origin: TEST_FACILITATOR_ORIGIN }),
    refunds: Object.freeze({ ...STAGE_A_APPROVED.refunds, contact: TEST_REFUND_CONTACT }),
  }),
});

type Json = Record<string, any>;

/** 全ての行を満たす `router` の節（毎回新しい object）。 */
export function validMainnetRouterRaw(): Json {
  return {
    environment: "mainnet",
    routes: {},
    deploymentId: TEST_DEPLOYMENT_ID,
    timing: { buyerWaitMs: TEST_BUYER_WAIT_MS },
    refunds: { policy: "manual", contact: TEST_REFUND_CONTACT },
    handover: {
      profiles: [
        {
          id: "usdc-base",
          pay: "usdc",
          sourceRail: "x402",
          rail: "x402",
          entry: "usdc",
          source: { network: MAINNET_NETWORK, asset: MAINNET_USDC, decimals: 6, payTo: TEST_HANDOVER_RECIPIENT },
          destination: { scheme: "exact", network: MAINNET_NETWORK, asset: MAINNET_USDC, decimals: 6, tokenDomain: { name: "USD Coin", version: "2" } },
          par: true,
          maxUpstreamAmount: "100000",
          fee: { flat: "3000", bps: 0, min: "0" },
        },
      ],
      budget: { maxPurchases: 200, buckets: [{ network: MAINNET_NETWORK, asset: MAINNET_USDC, maxTotal: "40600000", maxPerPurchase: "203000" }] },
      limits: { maxUnsettledPromotionsPerDay: 5 },
      acceptSeconds: 120,
      issueGraceMs: 120_000,
      minCredentialLifetimeMs: 40_000,
      vaultDir: "runtime/handover-vault",
      maxStoredCredentials: 64,
      maxStoredBytes: 1_048_576,
      // 承認した上流の一覧（設計 §4、P-T7）。合成の構成（`syntheticMainnetRouterConfig`）は、この値を同じ関数で読んだもの。
      upstreams: testUpstreamsRaw(),
    },
  };
}

/** 全ての行を満たす `x402` の節。 */
export function validMainnetX402Raw(): Json {
  return {
    inboundFacilitators: { [MAINNET_NETWORK]: { kind: "x402", url: TEST_FACILITATOR_ORIGIN } },
    inboundEvidence: {
      [MAINNET_NETWORK]: {
        confirmations: 20,
        pollMs: 500,
        budgetMs: 30_000,
        searchReserveMs: 8_000,
        rpcTimeoutMs: 5_000,
        blockSkewToleranceSeconds: 30,
        logWindowBlocks: 2_000,
        logChunkBlocks: 500,
        witnessLogWindowBlocks: 12_000,
        maxAncestryBlocks: 4,
        expectedImplementation: STAGE_A_APPROVED.usdc.expectedImplementation,
      },
    },
  };
}

/** 全ての行を満たす env（架空の値）。`ROUTER_CONFIG_PATH` は呼び出し側が足す。 */
export function validMainnetEnv(): Record<string, string> {
  return {
    ROUTER_ADAPTER_MODE: "real",
    ROUTER_HTTP_HOST: "127.0.0.1",
    ROUTER_HTTP_PORT: "8500",
    ROUTER_X402_ENTRY_BASE_URL: "https://router.example",
    ROUTER_REFUND_OPERATOR_PORT: "8510",
    ROUTER_REFUND_OPERATOR_TOKEN: "test-refund-operator-token-0123456789abcdef",
    ROUTER_INBOUND_FACILITATOR_TOKEN: "test-inbound-facilitator-token-0123456789abcdef",
    ROUTER_INBOUND_EVIDENCE_RPC_URL: "https://evidence-rpc.example/v1/test-key",
    ROUTER_JOURNAL_PATH: "runtime/mainnet-journal.ndjson",
    ROUTER_JOURNAL_CHECKPOINT_PATH: "runtime/mainnet-journal.checkpoint.json",
    ROUTER_PRINCIPAL_TOKENS: "buyer:test-principal-token-0123456789",
  };
}

/** 設定の文書と env の組（各試験はここから 1 行だけ壊す）。 */
export function validMainnetRaw(): { document: Json; env: Record<string, string> } {
  return { document: { router: validMainnetRouterRaw(), x402: validMainnetX402Raw() }, env: validMainnetEnv() };
}

/** 検査済みの合成の `MainnetRouterConfig`（読み込みを通さずに組む。後の合成の試験用）。 */
/** 試験の上流の一覧（生の形）。合成の上流（`https://upstream.example`、受取先 `0x2222…`）だけを承認する。 */
function testUpstreamsRaw(): Json[] {
  return [{ profile: "usdc-base", origin: "https://upstream.example", payTo: ["0x2222222222222222222222222222222222222222"] }];
}

export function syntheticMainnetRouterConfig(): MainnetRouterConfig {
  const profile: HandoverX402Profile = {
    profileId: "usdc-base",
    entry: "usdc",
    pay: "usdc",
    sourceRail: "x402",
    source: { network: MAINNET_NETWORK, asset: MAINNET_USDC, decimals: 6, payTo: TEST_HANDOVER_RECIPIENT },
    par: true,
    maxUpstreamAmount: "100000",
    fee: { flat: "3000", bps: 0, min: "0" },
    rail: "x402",
    destination: { scheme: "exact", network: MAINNET_NETWORK, asset: MAINNET_USDC, decimals: 6, tokenDomain: { name: "USD Coin", version: "2" } },
  };
  return {
    environment: "mainnet",
    constantsId: TEST_MAINNET_SHAPE_CONSTANTS.id,
    handover: {
      profiles: [profile],
      budget: { maxPurchases: 200, buckets: [{ network: MAINNET_NETWORK, asset: MAINNET_USDC, maxTotal: "40600000", maxPerPurchase: "203000" }] },
      limits: { ...DEFAULT_DYNAMIC_LIMITS, maxUnsettledPromotionsPerDay: 5 },
      acceptSeconds: 120,
      issueGraceMs: 120_000,
      minCredentialLifetimeMs: 40_000,
      vaultDir: "runtime/handover-vault",
      maxStoredCredentials: 64,
      maxStoredBytes: 1_048_576,
      upstreams: parseHandoverUpstreams(testUpstreamsRaw(), [profile], [TEST_HANDOVER_RECIPIENT]),
    },
    profile,
    refunds: { policy: "manual", contact: TEST_REFUND_CONTACT },
    deploymentId: TEST_DEPLOYMENT_ID,
    inboundDomain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: MAINNET_USDC },
    timing: { buyerWaitMs: TEST_BUYER_WAIT_MS },
  };
}

/** 合成の構成の principal（試験だけの値）。 */
export const TEST_PRINCIPAL_ID = "buyer";
export const TEST_PRINCIPAL_TOKEN = "test-principal-token-0123456789";

/** 検査済みの合成の `MainnetRuntimeConfig`（同上）。 */
export function syntheticMainnetRuntimeConfig(): MainnetRuntimeConfig {
  const evidence = validMainnetX402Raw()["inboundEvidence"][MAINNET_NETWORK];
  return {
    environment: "mainnet",
    router: syntheticMainnetRouterConfig(),
    http: { host: "127.0.0.1", port: 8500, x402EntryBaseUrl: "https://router.example", refundOperatorPort: 8510 },
    journalPath: "runtime/mainnet-journal.ndjson",
    checkpointPath: "runtime/mainnet-journal.checkpoint.json",
    principals: new Map([[TEST_PRINCIPAL_ID, TEST_PRINCIPAL_TOKEN]]),
    inboundFacilitator: { network: MAINNET_NETWORK, kind: "x402", url: TEST_FACILITATOR_ORIGIN, tokenEnv: "ROUTER_INBOUND_FACILITATOR_TOKEN" },
    inboundEvidence: { network: MAINNET_NETWORK, ...evidence, expectedImplementation: String(evidence.expectedImplementation).toLowerCase(), rpcUrlEnv: "ROUTER_INBOUND_EVIDENCE_RPC_URL" },
  };
}
