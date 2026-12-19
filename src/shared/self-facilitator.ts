/**
 * 自前の facilitator（`tools/evm-facilitator.ts`）が扱う network（`docs/base-sepolia-facilitator-design.md` §2.1）。
 * `EVM_TESTNET_NETWORKS`（Router の受信の domain・期限・送信の束ねに効く）とは別の集合で、使うのは facilitator と、Router の**受信**の
 * loopback の例外（`src/main.ts` の `localCounterpartyPlanOf`）だけ。
 *
 * mainnet の形（タスク P-T9a。`docs/mainnet-public-i1-design.md` §5.2）: 実行ファイルは testnet だけを扱い、mainnet を名指す env を、鍵を読む前に拒む
 * （`facilitatorEnvSelectsMainnet`）。mainnet の形は試験の入口（`tools/evm-facilitator-mainnet.ts`）だけが組む。その env の名前は `MAINNET_FACILITATOR_ENV`。
 */
import { EVM_TESTNET_NETWORKS, KNOWN_NETWORKS, evmChainIdOf, type KnownNetwork } from "./networks.js";

export const BASE_SEPOLIA_NETWORK = "eip155:84532";

export const SELF_FACILITATOR_NETWORKS: ReadonlySet<string> = Object.freeze(new Set([...EVM_TESTNET_NETWORKS, BASE_SEPOLIA_NETWORK]));

/** Router の受信の facilitator の HTTP 期限（Base Sepolia を自前の facilitator で受けるとき。hosted の新 3 と同じ。facilitator の締め切り 10 秒の外側）。 */
export const BASE_SELF_FACILITATOR_TIMEOUT_MS = 20_000;

/** mainnet の形の facilitator の env の名前の頭。testnet の実行ファイルは、この頭の名前が 1 つでもあれば起動しない。 */
export const MAINNET_FACILITATOR_ENV_PREFIX = "EVM_FACILITATOR_MAINNET_";

/**
 * mainnet の形の facilitator の env（試験の入口が読む名前の全部。ほかの `EVM_FACILITATOR_MAINNET_` の名前は拒む）。値は秘密を含む（鍵・token・RPC の URL）。
 * 既定の値は無い（RPC の URL も必須）。port は束の受信の facilitator の origin から取る（env では選ばない）。
 */
export const MAINNET_FACILITATOR_ENV = Object.freeze({
  /** 有効な network（束の network ちょうど 1 つ）。 */
  networks: "EVM_FACILITATOR_MAINNET_NETWORKS",
  /** 送る側の RPC の URL（https。必須）。 */
  rpcUrl: "EVM_FACILITATOR_MAINNET_RPC_URL",
  /** verify・settle の token（`Authorization: Bearer`）。 */
  token: "EVM_FACILITATOR_MAINNET_TOKEN",
  /** 準備の口（`/ready`・`/supported`）の token。verify・settle の token と違う値。 */
  readinessToken: "EVM_FACILITATOR_MAINNET_READINESS_TOKEN",
  /** gas を払う専用の鍵（ETH だけを持つ）。 */
  key: "EVM_FACILITATOR_MAINNET_KEY",
  /** 鍵のアドレスとして期待する値（別に与え、起動時に鍵から求めた値と照らす）。 */
  expectedSigner: "EVM_FACILITATOR_MAINNET_EXPECTED_SIGNER",
  /** 受取先（Router の受取先ちょうど 1 つ）。 */
  payTo: "EVM_FACILITATOR_MAINNET_PAYTO",
  /** Router の鍵・受取先・返金のアドレス（カンマ区切り。署名者はこのどれとも違うこと）。 */
  routerAddresses: "EVM_FACILITATOR_MAINNET_ROUTER_ADDRESSES",
  /** testnet の facilitator・payer のアドレス（カンマ区切り。署名者はこのどれとも違うこと）。 */
  testnetAddresses: "EVM_FACILITATOR_MAINNET_TESTNET_ADDRESSES",
  /** bind するアドレス（省略時 `127.0.0.1`。それ以外は拒む）。 */
  bind: "EVM_FACILITATOR_MAINNET_BIND",
  /**
   * 以下の 4 つは入口（`tools/remote-mcp.ts` の mainnet の branch。タスク P-T10）が facilitator の子に渡す名前。process の組み立て（P-T11）が読み、
   * 試験の入口（`createMainnetFacilitator` の `journal`・`copy`・`deploymentId`・`initialFundedWei`）に渡す。
   */
  /** mainnet 専用の journal のパス（Router の journal とは別のディレクトリ）。 */
  journal: "EVM_FACILITATOR_MAINNET_JOURNAL",
  /** facilitator の進み具合の控えのパス。 */
  checkpoint: "EVM_FACILITATOR_MAINNET_CHECKPOINT",
  /** journal の印の配備の id（32 桁の小文字の hex。Router と同じ値）。 */
  deploymentId: "EVM_FACILITATOR_MAINNET_DEPLOYMENT_ID",
  /** 最初の入金の届け出（wei の 10 進。最初の起動だけが使い、確かめた頭の署名者の残高と同じでなければ起動しない）。 */
  initialFundedWei: "EVM_FACILITATOR_MAINNET_INITIAL_FUNDED_WEI",
});

/** 実行ファイルの本番の拒否の固定の文（値・env の名前は入れない）。 */
export const FACILITATOR_MAINNET_REFUSAL = "facilitator_mainnet_refused: this executable serves EVM testnets only (mainnet runs only through its test entry)";

/** 表で `mainnet` の EVM の chain id（`eip155:<id>` の id）。 */
function mainnetChainIdsOf(table: readonly KnownNetwork[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const entry of table) {
    if (entry.environment !== "mainnet") continue;
    const id = evmChainIdOf(entry.network);
    if (id !== undefined) ids.add(String(id));
  }
  return ids;
}

/**
 * testnet の実行ファイルの env が mainnet を選んでいるか（**鍵・token・RPC の値は読まない**。読む値は `EVM_FACILITATOR_NETWORKS` だけ、ほかは名前だけ）。
 * 厳しい側で読む: 次のどれか 1 つでも mainnet と判定する。
 * - `EVM_FACILITATOR_MAINNET_` で始まる名前がある（mainnet の形の env が testnet の env に混ざっている）。
 * - `EVM_FACILITATOR_` で始まり `_<chain id>` で終わる名前の chain id が、表で `mainnet` の EVM の network（8453・4217）。
 * - `EVM_FACILITATOR_NETWORKS` の要素のどれかの chain id（大文字小文字・前後の空白・先頭の 0 を問わない）が、表で `mainnet`。
 */
export function facilitatorEnvSelectsMainnet(env: Readonly<Record<string, string | undefined>>, table: readonly KnownNetwork[] = KNOWN_NETWORKS): boolean {
  const mainnetIds = mainnetChainIdsOf(table);
  for (const name of Object.keys(env)) {
    if (name.startsWith(MAINNET_FACILITATOR_ENV_PREFIX)) return true;
    if (!name.startsWith("EVM_FACILITATOR_")) continue;
    const suffix = /_0*([0-9]+)$/.exec(name);
    if (suffix !== null && mainnetIds.has(suffix[1]!)) return true;
  }
  return networkListSelectsMainnet(env["EVM_FACILITATOR_NETWORKS"], table);
}

/**
 * network を選ぶ値（`eip155:<id>` のカンマ区切り。秘密ではない）のどれかが、表で `mainnet` の EVM の network か。
 * 厳しい側で読む: 大文字小文字・前後の空白・先頭の 0 を問わず、`eip155:` の無い数字だけの要素も chain id と読む。
 */
export function networkListSelectsMainnet(raw: string | undefined, table: readonly KnownNetwork[] = KNOWN_NETWORKS): boolean {
  if (raw === undefined) return false;
  const mainnetIds = mainnetChainIdsOf(table);
  for (const item of raw.split(",")) {
    const id = /^(?:eip155:)?0*([0-9]+)$/i.exec(item.trim());
    if (id !== null && mainnetIds.has(id[1]!)) return true;
  }
  return false;
}
