/**
 * 試験の入口（`entry.ts`）と 2 つの子が読む env の名前（タスク P-T14b の b4）。**鍵の値を運ぶ名前は無い**: 鍵はファイルで渡し、入口が (5) の段で読む。
 * Router と facilitator の設定の値（token・RPC の URL・受取先・上流の一覧など）は、mainnet の branch の起動側の名前（`MAINNET_PUBLIC_HOST_ENV`）で渡す。
 */
export const LIVE_ENV = Object.freeze({
  /** chain id の届け出（`84532` だけ。`8453` は最初に拒む）。 */
  chain: "MAINNET_LIVE_CHAIN",
  /** 承認された範囲のファイル。 */
  scopeFile: "MAINNET_LIVE_SCOPE_FILE",
  /** 数の記録のファイル。 */
  ledgerFile: "MAINNET_LIVE_LEDGER_FILE",
  /** `1` の時だけ、無い記録を初期化する（明示の操作。既にあれば拒む）。 */
  ledgerInit: "MAINNET_LIVE_LEDGER_INIT",
  /** 許しの「使った印」を置く directory（入口が、数の記録の初期化と一緒に作る。持ち主だけ。`permit.ts`）。 */
  permitDir: "MAINNET_LIVE_PERMIT_DIR",
  /**
   * 起動の印（64 桁の hex の乱数）。**入口は読まない**（入口の env に名前があれば拒む）: 入口が数の記録を開くたびに作り、記録には sha256 だけを
   * 書き、自分の子にだけ、起動の env のこの名前で渡す。子の許しは、この印が記録の最後の起動のものである時だけ通る（`permit.ts`）。
   */
  sessionNonce: "MAINNET_LIVE_SESSION_NONCE",
  /** 鍵のファイル（0x の 64 桁の hex を 1 行。持ち主だけが読める mode）。 */
  buyerKeyFile: "MAINNET_LIVE_BUYER_KEY_FILE",
  routerKeyFile: "MAINNET_LIVE_ROUTER_KEY_FILE",
  gasKeyFile: "MAINNET_LIVE_GAS_KEY_FILE",
  /** 届け出たアドレス（鍵とは別に与える。gas の署名者は起動側の名前 `SUBETHA_MAINNET_GAS_SIGNER`）。 */
  buyerAddress: "MAINNET_LIVE_BUYER_ADDRESS",
  routerSigner: "MAINNET_LIVE_ROUTER_SIGNER",
  /** RPC の事業者の名前（送信用・証拠用）。 */
  sendOperator: "MAINNET_LIVE_SEND_OPERATOR",
  evidenceOperator: "MAINNET_LIVE_EVIDENCE_OPERATOR",
  /** 受信の facilitator の port（束の loopback の origin）と、入口の port。 */
  facilitatorPort: "MAINNET_LIVE_FACILITATOR_PORT",
  entryPort: "MAINNET_LIVE_ENTRY_PORT",
  /** Router の journal。 */
  journal: "MAINNET_LIVE_JOURNAL",
  /** 子の pid を書くファイル（`router <pid>`・`facilitator <pid>`。任意）。 */
  pids: "MAINNET_LIVE_PIDS",
  /** facilitator の核の log を書くファイル（決まった欄だけ。任意）。 */
  events: "MAINNET_LIVE_EVENTS",
  /** b5: この起動で行う購入の数（任意。0〜99。既定 0 = 買わない）。入口が立った後の進め方（`driver-run.ts`）だけが読む。 */
  purchases: "MAINNET_LIVE_PURCHASES",
  /**
   * b5（レビュー 1 回目の後）: `1` の時だけ、**確かめるだけの起動**（鍵を読まない・子を起動しない・署名も送信も新しい試みもしない。数の記録の
   * 数を変えない）。成功の上限に達した後に、最後の購入の見届けを読むだけで確かめるのに使う。初期化の指定（`MAINNET_LIVE_LEDGER_INIT`）とは
   * 一緒に使えない。入口の中身（`entry-core.ts`）だけが読む。
   */
  verifyOnly: "MAINNET_LIVE_VERIFY_ONLY",
  /** 送信用の RPC が受ける `eth_getLogs` の block の幅（任意。既定 500）。 */
  maxLogRange: "MAINNET_LIVE_MAX_LOG_RANGE",
});

/** 入口が子へ足して渡す名前（子の設定の env を上書きしない）。 */
export const LIVE_CHILD_ENV_NAMES = [LIVE_ENV.chain, LIVE_ENV.scopeFile, LIVE_ENV.ledgerFile, LIVE_ENV.permitDir, LIVE_ENV.facilitatorPort, LIVE_ENV.pids, LIVE_ENV.events, LIVE_ENV.maxLogRange] as const;

/** 本物の入口と子の実行ファイル（リポジトリからの相対）。 */
export const LIVE_ENTRY_SCRIPT = "tests/live/entry.ts";
export const LIVE_ROUTER_CHILD_SCRIPT = "tests/live/router-child.ts";
export const LIVE_FACILITATOR_CHILD_SCRIPT = "tests/live/facilitator-child.ts";

/** port の値（1〜65535）。合わなければ `undefined`。 */
export function portOf(raw: string | undefined): number | undefined {
  if (raw === undefined || !/^[1-9][0-9]{0,4}$/.test(raw)) return undefined;
  const port = Number(raw);
  return port <= 65_535 ? port : undefined;
}
