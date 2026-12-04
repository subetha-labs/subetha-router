# 上流用の支払いの署名を返す購入（credential handover）試し方と運用の規則

対象: 要件 `docs/credential-handover-requirements.md`、設計 `docs/credential-handover-design.md`、タスク `docs/credential-handover-tasks.md`（T-9）。
testnet だけ。hosted の Router には置いていない。

## 1. 何をする口か

買い手は Router に払う。Router は上流の Provider に支払いつきの要求を送らず、上流で使える x402（`exact`、EIP-3009）の支払いヘッダを自分の送信鍵で署名して買い手に返す。買い手はそのヘッダで上流を自分で呼ぶ。
Router が上流に送るのは、価格を読むための支払いなしの要求だけ（1 件の購入で 3 回: 注文の作成、読み直し 2 回）。

```
GET /x402/v1/handover                                  説明（プロファイル、手数料、期限、開示）
GET /x402/v1/handover/{usdc|zusdc}/{order}/{target}    注文
```

- `order`: 買い手が作る 64 桁の小文字の hex（購入ごとに乱数）。結果を後から読める唯一の値なので、秘密として扱う。
- `target`: 上流の URL の base64url。
- Router の principal のヘッダ（`x-router-principal` と `Authorization: Bearer …`）は、ほかの入口と同じく要る。

## 2. 設定

`router.handover` を書いたときだけ有効（無ければ、この口のパスはどれも既存の 404）。`router.dynamic`・`router.private` は要らない。`router.routes` は空にできないので、静的 route が 1 本は要る。
知らない欄があると起動しない。下は試験の harness（`tests/fixtures/handover-harness.ts`）と同じ形。アドレスは自分のものに置き換える。

```json
{
  "router": {
    "handover": {
      "profiles": [
        {
          "id": "ho-usdc",
          "pay": "usdc",
          "sourceRail": "x402",
          "source": { "network": "eip155:84532", "asset": "<Base Sepolia USDC>", "decimals": 6, "payTo": "<この口に専用の受取先>" },
          "destination": { "scheme": "exact", "network": "eip155:84532", "asset": "<上流が受ける USDC>", "decimals": 6, "tokenDomain": { "name": "USDC", "version": "2" } },
          "maxUpstreamAmount": "10000",
          "fee": { "flat": "1000", "bps": 0, "min": "1000" }
        },
        {
          "id": "ho-zusdc",
          "pay": "zusdc",
          "sourceRail": "subetha-exact",
          "source": { "network": "eip155:84532", "asset": "<Base Sepolia zUSDC>", "decimals": 6 },
          "destination": { "scheme": "exact", "network": "eip155:84532", "asset": "<上流が受ける USDC>", "decimals": 6, "tokenDomain": { "name": "USDC", "version": "2" } },
          "maxUpstreamAmount": "10000",
          "fee": { "flat": "1000", "bps": 0, "min": "1000" }
        }
      ],
      "budget": {
        "maxPurchases": 20,
        "buckets": [
          { "network": "eip155:84532", "asset": "<Base Sepolia USDC>", "maxTotal": "400000", "maxPerPurchase": "20000" },
          { "network": "eip155:84532", "asset": "<Base Sepolia zUSDC>", "maxTotal": "200000", "maxPerPurchase": "20000" }
        ]
      },
      "limits": {
        "quotesPerMinuteGlobal": 60, "quotesPerMinutePerSource": 20,
        "purchasesPerMinuteGlobal": 30, "purchasesPerMinutePerSource": 10,
        "perHostPerMinute": 30, "perAddressPerMinute": 30,
        "perAddressConcurrent": 4, "perHostConcurrent": 4,
        "concurrentGlobal": 8, "concurrentPerSource": 4,
        "maxUnsettledPromotionsPerDay": 20
      },
      "acceptSeconds": 120,
      "issueGraceMs": 60000,
      "minCredentialLifetimeMs": 20000,
      "vaultDir": "runtime/handover-vault",
      "maxStoredCredentials": 64,
      "maxStoredBytes": 1048576
    }
  }
}
```

設定の決まり（`src/config.ts` の検査。破ると起動しない）:

| 欄 | 決まり |
|---|---|
| `profiles[].id` | route・動的プロファイルと同じ名前空間。重複は不可 |
| `profiles[].pay` | `usdc` か `zusdc`。同じ値は 1 つまで |
| `sourceRail` | `usdc` は `x402`、`zusdc` は `subetha-exact` |
| `source` | Base Sepolia（`eip155:84532`）の USDC／zUSDC だけ。`payTo` は `usdc` に必須、`zusdc` には書かない（注文ごとに Coordinator が決める） |
| `destination` | EVM の x402、`scheme: "exact"`、`tokenDomain` 必須。桁は `source` と同じ（1:1、換算なし） |
| `zusdc` の額 | `maxUpstreamAmount` + 最大の手数料が `subetha-exact` の上限（20,000）以下 |
| `budget.buckets` | 1 件の購入で、受信の資産に合計（上流の額 + 手数料）、送信の資産に上流の額を数える。両方の資産の区分が要る（同じ資産なら合算）。静的・動的の予算とは別に数え、通算で回復しない |
| `limits` | 動的の門と同じ欄（書いた欄だけ上書き）+ `maxUnsettledPromotionsPerDay`（必須） |
| `acceptSeconds` | 3600 以下 |
| `usdc` の `source.payTo` | この口に専用（§5） |

env は既存の入口と同じものを使う: USDC の受信は network ごとの x402 の facilitator（`ROUTER_X402_INBOUND_FACILITATOR_URL`）、zUSDC の受信は Coordinator（`ROUTER_SUBETHA_EXACT_FACILITATOR_URL`、`ROUTER_SUBETHA_EXACT_TOKEN_FILE`、settle 用の `ROUTER_SUBETHA_EXACT_SETTLE_FACILITATOR_URL`）。送信鍵は既存の x402 の送信と同じ。
zUSDC の注文は、静的の `subetha-exact` の route と同じ adapter の上限（未解決の注文の数。既定 3）を共有する。払われていない注文が 3 つ並ぶと、次の注文は 503 になる。

## 3. ローカルで試す（資金は動かない）

```bash
npm ci
```

```bash
npm run types
```

```bash
npx vitest run tests/wire/handover-client.test.ts tests/wire/handover-restart.test.ts tests/wire/handover-http.test.ts
```

- `handover-client`: 改造していない `@x402/fetch` + `@x402/evm` のクライアントで、402 → 署名 → 200。返ったヘッダで上流の fixture が 200 と領収を返す。USDC と zUSDC の両方。入口をまたぐ credential の拒否（両方の向き）。
- `handover-restart`: 停止点ごとの強制終了と、同じ journal・保管での再起動。受取先の使い回しで起動しないこと。
- 単体の試験は `npx vitest run tests/unit/handover-*.test.ts`。

買い手の側の最小の形（principal のヘッダは自分の Router のもの）:

```ts
import { randomBytes } from "node:crypto";
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactEvmScheme } from "@x402/evm/exact/client";

const order = randomBytes(32).toString("hex");
const target = Buffer.from(upstreamUrl, "utf8").toString("base64url");
const url = `${routerBaseUrl}/x402/v1/handover/usdc/${order}/${target}`;
const client = x402Client.fromConfig({ schemes: [{ network: "eip155:84532", client: new ExactEvmScheme(account) }] });
const issued = await (await wrapFetchWithPayment(fetch, client)(url, { headers })).json();
// 上流は自分で呼ぶ。`issued.expiresAt` までに使う。
const data = await fetch(issued.upstream.url, { headers: { [issued.header.name]: issued.header.value } });
```

zUSDC で払うときは、クライアントに `spendControls.allowedAssets` で zUSDC を許す（README の標準 x402 クライアントの例と同じ）。

## 4. 買い手に返る応答

| 場面 | 応答 |
|---|---|
| 説明（`GET /x402/v1/handover`） | 200。プロファイル、手数料、期限、開示。支払いヘッダつきは 400 `invalid_payment` |
| 新しい注文（支払いなしの最初の GET） | 402 と `PAYMENT-REQUIRED`。`accepts` は 1 つ（上流の額 + 手数料）。`extensions.subethaRouter` に期限・上流・価格の内訳・開示 |
| 支払い済みで署名を発行 | 200。`paymentId`、`status: "credential_issued"`、`upstream { url, method }`、`header { name, value }`、`expiresAt` |
| 発行後の同じ URL の GET（支払いなし、または同じ credential の再送） | 200。同じ値（新しい支払い・新しい署名は無い） |
| 期限切れ | 410 `handover_credential_expired` |
| 未払いの注文への 2 回目の支払いなしの GET | 409 `order_open` |
| 同じ `order` で `pay` か上流が違う | 409 `order_mismatch` |
| credential を受けなかった（期限、額、受取先、ほかの入口の credential など） | 409 `payment_not_accepted`（`reason` つき）。外へは送られていない |
| 同じ注文に別の credential | 409 `credential_conflict`。送られていない |
| 支払いの結果が確定していない | 409 `payment_unresolved`。**払われていない証拠ではない** |
| 支払いが完了しなかった | 409 `payment_not_completed` |
| 払われたが署名を発行できなかった | 409 `paid_no_credential` |
| 発行済みだが値を読めない | 409 `handover_credential_unavailable` |
| 形の違う `order`・`target`、v1 のヘッダ、重複した支払いヘッダ | 400（`invalid_order`、`invalid_target`、`invalid_upstream_url`、`invalid_payment`） |
| 上流の読み取りに失敗 | 502 `upstream_failed` |
| 流量・枠・上限 | 429 `rate_limited`、503（`handover_capacity`、`handover_unavailable`、`over_limit`、`source_offer_unavailable` など） |
| ほかの principal・違う `order` の値で credential つき、または `GET /v1/purchases/{paymentId}` を正しい `order` の値なしで | 404 |

支払いヘッダつきの要求への応答は、どれも 402 ではなく `PAYMENT-REQUIRED` も付かない。
返ったヘッダが上流に断られた場合と、使わずに期限が切れた場合の返金は無い。

## 5. 運用の規則: 受取先のアドレスを入口の種類をまたいで使い回さない

USDC の注文は、署名が URL を束縛しない（標準の x402 と同じ水準。要件 D-8）。ほかの入口の credential をこの口に、この口の credential をほかの入口に持ち込めないことは、**受取先のアドレスが入口の種類ごとに別であること**で守っている（設計 §5.3）。

- `handover.profiles[].source.payTo`（USDC）は、この口だけのアドレスにする。静的 route・動的プロファイル（秘匿を含む）の受取先にしない。Router の送信鍵のアドレスにもしない。
- 一度この口の受取先にしたアドレスは、後からほかの入口の受取先にしない。逆も同じ（ほかの入口で購入を受けたことのあるアドレスを、この口の受取先にしない）。
- 受取先を替えるときは、新しいアドレスを作る。

Router は起動時に次を調べ、当たれば起動しない（`src/main.ts` の `checkHandoverRecipients`）:

| 検査 | 起動しないときの文言（先頭） |
|---|---|
| 設定の中で、この口の受取先が route・動的プロファイルの受取先と同じ | `handover.profiles[n].source.payTo must be dedicated to handover` |
| 今のほかの入口の受取先が、journal に登録済みの（今または過去の）この口の受取先と同じ | `handover: a route or dynamic profile receives at an address that is or was a handover recipient` |
| 今のこの口の受取先が、journal にあるほかの入口の購入の受取先と同じ | `handover.profiles: source.payTo already received purchases of another entry` |
| この口の受取先が Router の送信鍵のアドレス | `handover.profiles: source.payTo must not be the Router's outbound signer address` |

2 行目の検査は、設定から `handover` の節を外した起動でも行う（外した後も、過去のこの口の受取先はほかの入口の受取先にできない）。

この口の受取先は、検査を通った起動で journal に登録される（行 `handover_recipient_registered`。未登録のものだけ）。journal を消すと過去の登録も消えるので、journal を作り直すときは受取先も新しくする。

ほかの運用の注意:

- 保管の場所（`vaultDir`）は 0700、ファイルは 0600。署名の値はここにだけあり、journal・ログには書かれない。バックアップや共有の場所に置かない。
- 再起動の後、照合が済むまで受付は開かない。照合で「予約あり・記録なし」になった購入は `unknown` として残る（署名し直さない）。
- zUSDC の `complete` の報告は、この口の core だけが送る。

## 6. testnet の実購入の記録

署名の値・`order` の値・鍵は書かない。

### 2026-12-04 USDC（Base Sepolia）: 通過

ローカルの Router（この branch、`3806b39`）に、手を入れていない `@x402/fetch` + `@x402/evm` のクライアントで購入した。

| 項目 | 値 |
|---|---|
| `paymentId` | `ca6a0549-df95-4989-b5d6-a324d66a4404` |
| 額 | 2,000（上流 1,000 + 手数料 1,000。atomic） |
| 受信の取引 | `0x992f9562bd50246ffdccfb3cfa30681d62a32a9391a32167aafafadd6a77fe19` |
| 上流の取引 | `0x1d199a849f198f8e3ff621df254835ff94330814a0be7261c536af6944188794`（領収の支払者は Router の送信鍵のアドレス） |
| 受信の facilitator | `https://facilitator.payai.network`（第三者。x402.org の Base Sepolia の facilitator は gas 切れだった） |
| 所要 | 402 から 200 まで 1.9 秒、買い手の署名は 1 回 |

確かめたこと:
- 返ったヘッダで、買い手が自分で上流を呼んで 200。Router は有料の要求を上流に送っていない。
- journal の行の順: `created` → `source_credential_bound` → `source_pending` → `handover_budget_reserved` → `source_settled` → `handover_issuance_reserved` → `handover_issued`。
- 取り直し: 素の GET と、Router の再起動の後の GET が同じ値を返し、journal の行は増えない。
- 状態の読み取り（`GET /v1/purchases/{id}`）: `order` の値を `x-router-owner-key` に付けると 200 `credential_issued`、無ければ 404。本文にヘッダの値は無い。
- ヘッダの値は保管のファイル（0600）にだけある。`order` の値は journal・保管・診断・ログのどこにも無い。

確かめていないこと: 取引の finality（3 件とも status は success）。

設定で気を付ける点: USDC で受けて USDC で払うと、受信の合計と上流の額が同じ予算の区分に数えられる。`maxPerPurchase` は両方の合計（この購入では 3,000）以上にする。足りないと支払いの前に `per_purchase_limit` で断られる。

証跡: 提出用リポジトリ `subetha-labs/subetha-proof-of-call` の `evidence/testnet-20261204-handover.json`。

### 2026-12-04 zUSDC（hosted の Router、Base Sepolia）: 通過

公開の Router（`https://router.subethalabs.com`、image `b-683f970`。配備の記録は `docs/DEPLOY.md` §2j）に、手を入れていない `@x402/fetch` + `@x402/evm` のクライアントで購入した。

| 項目 | 値 |
|---|---|
| `paymentId` | `dec7fe12-4331-4ef5-bc10-e0d3f4037ee5` |
| 額 | 4,000 zUSDC（上流 1,000 + 手数料 3,000。atomic） |
| 受信の settle の取引 | `0x2f85409d47229157ac47c7c472fc9dc8185063975ed9a2c47037d164d4981df0` |
| 上流の取引 | `0x77879a82e046384a23dc9d2ec00dd5c260a2a24633f003d73c9aede70db9194a`（領収の支払者は Router の送信鍵のアドレス） |
| 受信 | SubEtha の Coordinator（tenant `router-hosted`）が注文ごとに出したアドレス。settle は自前の settle 先 |
| 所要 | 402 から 200 まで 4.5 秒、買い手の署名は 1 回 |

確かめたこと:
- 返ったヘッダで、買い手が自分で上流を呼んで 200。Router は有料の要求を上流に送っていない。
- journal の行の順: `created` → `source_credential_bound` → `source_pending` → `handover_budget_reserved` → `source_settled` → `source_released` → `handover_issuance_reserved` → `handover_issued` → `source_completed`（release の後に発行、complete の報告は 1 回）。
- Coordinator の読み（inspect `--remote`）: この注文は settle・release・complete が済み、不一致 0。
- 取り直し: 同じ URL の素の GET が同じ値を返す（challenge なし）。
- 署名の値は保管のファイル（0600）にだけある。`order` の値は host の runtime・container の log・Caddy の log のどこにも無い。
- `usdc` のパスは公開の入口で 404（hosted は zUSDC だけ）。

確かめていないこと: 取引の finality（2 件とも status は success）、Router の再起動の後の取り直し（hosted では行っていない。ローカルの USDC の実行と wire の試験で確かめている）。

### 2026-12-04 zUSDC（ローカルの Router）: 未実施

ローカルの Router は署名の前に 503 `source_offer_refused`（`unknown_tenant`）を返した。理由は 2 つあり、どちらも運用者の側の作業が要る（上の hosted の実行は、この 2 つが揃っている構成で行った）。

- ローカルの Router 用の tenant `router-local` は、予定どおり Coordinator から削除されている（`docs/exact-settle-facilitator-requirements.md`）。新しい tenant には、運用者の招待の発行（Coordinator の host での操作）、Provider 専用の wallet、probe、activate が要る。
- settle 先が無い。既定の x402.org の Base Sepolia の signer は gas が無い（2026-12-04 の時点で約 1.1e-7 ETH）。自前の settle facilitator は、呼び出し側 `router`・tenant `router-hosted` だけを受け付ける。

zUSDC の経路は、合成の Coordinator を使う wire の試験（`tests/wire/handover-client.test.ts`、`tests/wire/handover-restart.test.ts`）でだけ確かめている。hosted の Router（tenant `router-hosted`）での実購入は上の記録のとおり。
