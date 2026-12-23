/**
 * 配備の定数の束（`docs/mainnet-public-i1-design.md` §1.1 の最後の段落）。mainnet の形（段階 A）の承認した組・domain・chain id・USDC の実装・手数料・上限・
 * プロファイルの形・受信の facilitator の選び方・返金の方針を 1 つにまとめる。
 *
 * - **束はコードからだけ渡す**: `parseRouterConfig`／`loadRuntimeConfig`／`loadMainnetRuntimeConfig` の選択肢の欄（`constants`）。env・設定の欄で束を選んだり
 *   値を変えたりする口は作らない。
 * - **本番の拒否**: 本番の束 `PRODUCTION_DEPLOYMENT_CONSTANTS` は `mainnetShape: undefined`。この束では `router.environment: "mainnet"` を
 *   `mainnet is not enabled` で拒む（タスク P-T13 まで外さない）。試験だけが、mainnet の形を持つ束（`tests/fixtures/mainnet-shape-config.ts`）を差し込める。
 *
 * この module は Router の他の部分に依存しない（純粋な定数と型）。
 */

/** 段階 A の承認した組の network（オーナーの決定 Q1: 買い手も上流 A も Base mainnet）。 */
export const STAGE_A_NETWORK = "eip155:8453";

/** 受信の facilitator の token を渡す env の名前（URL には秘密を入れない。設計 §5.2 の「認証」）。 */
export const INBOUND_FACILITATOR_TOKEN_ENV = "ROUTER_INBOUND_FACILITATOR_TOKEN";

/** 受信の成立を確かめる RPC の env（設計 §2.2。秘密）。 */
export const INBOUND_EVIDENCE_RPC_URL_ENV = "ROUTER_INBOUND_EVIDENCE_RPC_URL";

/** mainnet の形の定数（段階 A）。全ての欄が承認した値で、設定はこれと同じであることを検査される。 */
export interface MainnetShapeConstants {
  /** CAIP-2（承認した組の network。買い手と上流の両方）。 */
  readonly network: string;
  readonly chainId: number;
  /** 束の network が表で持つべき種別。参照する network は全てこの種別であること。 */
  readonly networkEnvironment: "mainnet";
  readonly usdc: {
    /** 表の綴りと同じ（大文字小文字を区別して比べる）。 */
    readonly asset: string;
    readonly decimals: number;
    readonly domain: { readonly name: string; readonly version: string };
    /** USDC の proxy の承認した実装（設計 §2.2。`x402.inboundEvidence[...].expectedImplementation` はこれと同じ）。 */
    readonly expectedImplementation: string;
    /**
     * proxy と実装の、動いている bytecode の keccak256（小文字の hex。P-T13b の 12）。あれば、証拠の読み取りの起動の確かめが、頭の block の hash に
     * 固定して `eth_getCode` で読み、合わない・無い・形が違う時は起動しない。**P-T0 (4) の中身の前提を確かめ直すものでも、起動の後の入れ替えを
     * 防ぐものでもない**（動いている間は、読み取りごとの実装の slot の照合が守る）。段階 A の束は必ず持つ。
     */
    readonly codeHashes?: { readonly proxy: string; readonly implementation: string };
  };
  /** x402 の scheme。 */
  readonly scheme: "exact";
  /** 手数料の規則（設計 §7.3。1 件 0.003 USDC の固定）。 */
  readonly fee: { readonly flat: string; readonly bps: number; readonly min: string };
  /** USDC の上限（設計 §7.3。検査は P-T8）。 */
  readonly limits: {
    readonly maxPurchases: number;
    readonly maxUpstreamAmount: string;
    /** 受信の 1 件の上限（上流の上限 + 手数料）。自前の facilitator の額の上限と同じ。 */
    readonly maxInboundAmount: string;
    readonly bucketMaxPerPurchase: string;
    readonly bucketMaxTotal: string;
  };
  /** gas（ETH）の上限（設計 §7.3・§10 D8。**仮の値**で、P-T13 で出し直す。使うのは P-T9b）。 */
  readonly gas: {
    readonly maxCumulativeSpendWei: bigint;
    readonly maxFundedWei: bigint;
    readonly maxGasPriceWei: bigint;
    readonly maxGasPerTransaction: number;
    readonly readinessMarginTransactions: number;
  };
  /** 許すプロファイルの形（ちょうど 1 つ）。 */
  readonly handoverProfile: { readonly pay: "usdc"; readonly rail: "x402"; readonly entry: "usdc" };
  /** 受信の facilitator（自前。設計 §5）: 束が示す 1 つの loopback の origin、URL に秘密を入れない、token は env。 */
  readonly inboundFacilitator: { readonly kind: "x402"; readonly origin: string; readonly tokenEnv: string };
  /** 受信の成立を確かめる RPC の env の名前。 */
  readonly evidenceRpcUrlEnv: string;
  readonly refunds: { readonly policy: "manual"; readonly contact: string };
}

export interface DeploymentConstants {
  /** 束の名前（記録と診断に使う。値の比較には使わない）。 */
  readonly id: string;
  /** mainnet の形。**`undefined` の束では `environment: "mainnet"` を拒む**（本番の拒否）。 */
  readonly mainnetShape: MainnetShapeConstants | undefined;
}

/**
 * 段階 A の承認した値のうち、配備に依らないもの（設計 §1.1 の承認した組、§7.3 の上限と手数料、P-T0 (4) の USDC の実装）。
 * 受信の facilitator の origin と返金の連絡先は配備ごとの値なので、束を作る側が足す（本番は P-T13 で、承認を得てから）。
 */
export const STAGE_A_APPROVED: Omit<MainnetShapeConstants, "inboundFacilitator" | "refunds"> & {
  readonly inboundFacilitator: Omit<MainnetShapeConstants["inboundFacilitator"], "origin">;
  readonly refunds: Omit<MainnetShapeConstants["refunds"], "contact">;
} = Object.freeze({
  network: STAGE_A_NETWORK,
  chainId: 8453,
  networkEnvironment: "mainnet",
  usdc: Object.freeze({
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    decimals: 6,
    domain: Object.freeze({ name: "USD Coin", version: "2" }),
    expectedImplementation: "0x2Ce6311ddAE708829bc0784C967b7d77D19FD779",
    // P-T13a の 6 で、4 つの入口から読んで一致した値（proxy 1,852 バイト、実装 23,464 バイト）。
    codeHashes: Object.freeze({
      proxy: "0xa6705a10bb756b5dea144591118be77d7af0c3eee3bf2dfe2583dcb0364fefab",
      implementation: "0x11b75a237997ab8328f65b2d5a55c10f0346d0a175741ed42ddf4f2c66b9e873",
    }),
  }),
  scheme: "exact",
  fee: Object.freeze({ flat: "3000", bps: 0, min: "0" }),
  limits: Object.freeze({
    maxPurchases: 200,
    maxUpstreamAmount: "100000",
    maxInboundAmount: "103000",
    bucketMaxPerPurchase: "203000",
    bucketMaxTotal: "40600000",
  }),
  gas: Object.freeze({
    // 0.002 ETH（累計の支出の上限と、入れた額の通算の枠。仮）。
    maxCumulativeSpendWei: 2_000_000_000_000_000n,
    maxFundedWei: 2_000_000_000_000_000n,
    // 0.02 gwei（見積もりの値段の上限。仮）。
    maxGasPriceWei: 20_000_000n,
    maxGasPerTransaction: 200_000,
    readinessMarginTransactions: 5,
  }),
  handoverProfile: Object.freeze({ pay: "usdc", rail: "x402", entry: "usdc" }),
  inboundFacilitator: Object.freeze({ kind: "x402", tokenEnv: INBOUND_FACILITATOR_TOKEN_ENV }),
  evidenceRpcUrlEnv: INBOUND_EVIDENCE_RPC_URL_ENV,
  refunds: Object.freeze({ policy: "manual" }),
});

/**
 * 本番の束。**`mainnetShape` は `undefined`**: 本番の入口では mainnet の形の設定を起動しない（設計 §6「組み上がるまで起動しない」。外すのは P-T13）。
 */
export const PRODUCTION_DEPLOYMENT_CONSTANTS: DeploymentConstants = Object.freeze({
  id: "production",
  mainnetShape: undefined,
});
