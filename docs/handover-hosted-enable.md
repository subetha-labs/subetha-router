# credential handover を hosted の Router に出す（要件と設計）v1

対象: 公開の Router（`router.subethalabs.com`、testnet）。入力: `docs/credential-handover-requirements.md`（v2.4）、`docs/credential-handover-design.md`（v3.1）、
`docs/hosted-exact-enable-design.md`（受信レール `subetha-exact` と標準の x402 入口の有効化。この文書は同じ型を使う）。
オーナーの決定（2026-12-04）: hosted に配備して zUSDC の実購入を試す。PR #232 は merge 済み（`beb1906`）。
独立レビュー（Codex）は、この文書と実装の差分を合わせて 1 回行う（結果は末尾の §8）。

## 1. 何を出すか

- **zUSDC で払うプロファイル 1 つだけ**（`ho-zusdc`）。買い手は Base Sepolia の zUSDC（`subetha-exact`）で払い、Router は Base Sepolia USDC の x402 の署名を返す。
  買い手はその署名で上流を自分で呼ぶ。Router は上流へ有料の要求を送らない。
- **USDC で払うプロファイルは出さない**。この口に専用の受取先（どの入口でも使ったことのないアドレス）の鍵が要り、hosted には無い。
- 受信の配線は今のまま使う: Coordinator の tenant `router-hosted`、自前の settle 先、adapter（`subetha-exact`）。host に足す秘密は無い。
- 既存の入口（静的 route・動的・MCP）の設定・一覧・挙動は変えない（試験: 生成物は `router.handover` を足すだけ。`tests/unit/handover-hosted-config.test.ts`）。

範囲外: USDC の受信、POST、MPP・Solana・SubEtha v2 の上流、`@subetha/payer`・MCP からの購入、状態の読み取り（`/v1/purchases/{id}`）の公開。

## 2. 値（`tools/remote-mcp-config.ts` の `HOSTED_HANDOVER`。変える場所はここだけ）

| 項目 | 値 | 意味 |
|---|---|---|
| 上流の額の上限 | 10,000（0.01 USDC） | これを越える上流の offer は断る |
| 手数料 | 固定 3,000（0.003 zUSDC） | 買い手の払う額 = 上流の額 + 3,000。最大 13,000（`subetha-exact` の 1 件の上限 20,000 の内側）。採算は問わない実証の値 |
| 購入の通算の上限 | 40 件 | 予算の予約に至った購入の数。**回復しない**。Router の持ち出しの上限 = 40 × 0.01 = 0.4 USDC |
| 予算の区分 | zUSDC: 1 件 13,000・総額 520,000 ／ USDC: 1 件 10,000・総額 400,000 | 受信と送信は資産が違うので、別々の区分に数える |
| 未決済の昇格の上限 | 1 日 20 件 | 資金の無い署名の繰り返しで verify を呼ばせ続けられない |
| 期限 | 受付 120 秒、発行の猶予 120 秒、署名の残りの寿命の下限 30 秒 | 受付は Coordinator の注文の期限（300 秒）より短い |
| 保管 | `<journal の directory>/handover-vault`（hosted では `/app/runtime/handover-vault` = host の `/var/lib/subetha-router/handover-vault`）、64 件・1 MiB | 永続のボリュームの中。0700／0600 |
| この口の門 | 注文の作成: 全体 毎分 12・送信元 毎分 3。購入: 同じ。同時: 全体 4・送信元 2 | 動的の門とは別の実体 |

**静的 route（`md-zusdc-eth-snapshot`）と共有するもの**（adapter が 1 つなので。`HOSTED_EXACT.limits`、変えない）:

| 上限 | 値 | この口への影響 |
|---|---|---|
| 注文の作成の総数 | 300（**戻らない**） | この口の 402（新しい注文）も 1 つ使う。尽きると静的 route の新しい offer も 503 `limit_total` になる |
| 未解決の注文 | 8 | 未払いの注文は両方の口の合計で 8 まで |
| 毎分の作成 | 12（送信元ごと 3） | 両方の口の合計 |
| 送信元ごとの占有 | 4（未払いは同時に 3 つまで） | 両方の口の合計 |

総数 300 の残りは host の ledger を見ないと分からない（2026-11-21 の時点で 7 件を使用）。配備の前に `subetha-exact:inspect` で数を読む（§6 の 0）。
静的 route の実証の件数（`maxCommitted` 40）はこの口の購入を数えない（別の予算）。

## 3. 設定生成と入口の計画

- `routerConfigOf` は、入口が保管の場所を渡したとき（`RailsOptions.handover`）だけ `router.handover` を出す。受信レール `subetha-exact` が無効なら固定文で止まる。
- 公開の入口（`tools/remote-mcp.ts` の `start()`）は `handover: HOSTED_HANDOVER.enabled` を渡す。計画（`hostPlanOf`）は保管の場所を journal の隣に決め、
  入口の proxy にこの口の経路を足す印（`x402HandoverEntry`）を持つ。子の env は変わらない（送信の鍵・tenant・settle 先・公開の origin は今のものを使う）。
- 買い手に示す `resource.url` と説明の応答の基点は、標準の x402 入口と同じ公開の origin（`ROUTER_X402_ENTRY_BASE_URL`。無ければ今までどおり canonical）。
  `src/main.ts` の 1 行。注文の照合には使わない値なので、既存の注文に影響しない。
- `RailsActivation`（内部の env で子に渡る有効化）には欄を足さない。この口は能力ではなく設定だけで決まる。

## 4. 止める口（`SUBETHA_HANDOVER`）

host の env（任意）。`off` なら、入口は節も proxy の経路も出さない: この口の全てのパスが、公開の入口でも Router の本体でも 404（支払いヘッダ付きでも）。
無い・空・`on` は定数のまま。それ以外の値は入口が起動の前に止まる（`swap-image.sh` は旧コンテナに戻す）。変えた後は、同じ image で container を作り直す。

止めている間:
- 新しい注文・購入・取り直しはできない。発行済みの署名のファイルと journal の行は残り、`off` を外すと同じ URL の素の GET で取り直せる（試験で確認）。
- この口の zUSDC の購入の `complete` の報告は送られない（報告はこの口の core が行う）。**一度開けた後に止めるのは、未報告の complete が無いことを inspect で確かめてから**にする。
  急いで止めるときは止めてよい（資金の安全には関わらない。報告は `off` を外した起動の掃き出しで送られる）。

## 5. 公開の入口（ingress）の経路

`src/mcp/x402-proxy.ts`。`handover` を渡したときだけ、次の 2 つの形の `GET` を、子の Router の同じパスへ渡す（生の文字列で判定。正規化しない）:

- `/x402/v1/handover`（説明）
- `/x402/v1/handover/zusdc/{小文字の hex 64 字}/{base64url、2,731 字まで}`

形に合わないもの（クエリ・末尾の `/`・符号化・dot segment・`usdc`・長すぎる target）は自分の経路ではなく、今までどおり 404。子へは届かない。
転送の規則は標準の route の経路と同じ: 子へは組み立てたヘッダーだけ（principal・その認証・入口が導いた送信元・`PAYMENT-SIGNATURE` 1 つ）、返すヘッダーは allowlist だけ、
署名付きの要求への 402・`PAYMENT-REQUIRED` は公開の応答にしない（502 `result_unknown`）。

- **数え方は標準の route の経路と別**: 送信元ごとに毎分 署名なし 6・署名付き 12、同時の転送 8。片方を埋めても、もう片方は通る。
- **記録**: この module と ingress の記録は固定文だけで、パスを引数に取らない。注文の値・target・上流の URL は入口のどの記録にも出ない（試験の canary）。
  Router の本体は、パスを記録するときに `{order}`・`{target}` に置き換える（既存）。Caddy は access log を出していない（`docs/DEPLOY.md` §2i）。ただし access log が無くても、
  ingress への接続の失敗は Caddy の実行時の error log に要求ごと載る（URI とヘッダーを含む。Codex レビュー 1 回目の must）。hosted の Caddyfile は、全体の
  `log default` の filter で `request>uri` を消している（2026-12-04 に実機で確認）。**この口を開く前に**、その filter が今も効いていることを実機で確かめる（§6 の canary）。
  filter が無ければ、入れてからでなければ開かない。log の設定を変えるときも同じ。`Payment-Signature` は受信の支払いの credential（1 回限り。既存の route の経路と同じ扱い）で、
  今の filter は消していない。
- 状態の読み取り（`/v1/purchases/{id}`）は公開しない。買い手は同じ URL の GET で取り直す。

残る性質（受け入れる）: 上流の URL に Router 自身の公開のホスト名を指定できる（この口の拒否ホストは依存先だけ）。Router の公開の x402 の口は zUSDC しか受けないので、
USDC の宛先の offer にならず、署名には至らない。回数は門と入口の数え方で抑えられる。上流の URL は設計どおり journal に残る（クエリに秘密を持つ上流は使わない）。

## 6. 配備の手順（`docs/DEPLOY.md` §2h・§2i の手順と同じ道具）

0. **読み取りだけ**: 今の image の tag（戻し先として記録）、`/etc/subetha-router.env` に `SUBETHA_EXACT_*` の行があること、container の中の
   `npm run --silent subetha-exact:inspect -- --remote`（§2i の「確かめること」の env で）で、未解決 0・不一致 0 と、注文の作成の総数の残りを確かめる。
   進行中の購入が無い時に行う。
   **Caddy の canary**（§5 の記録）: `/etc/caddy/Caddyfile` の全体の `log default` に `request>uri delete` の filter があること、`journalctl -u caddy` の既存の error の行
   （`http.log.error`。過去の入れ替えの間の接続の失敗など）の `request` に `uri` が無いことを確かめる。error の行が 1 つも無く確かめられないときは、第 1 段（止めたまま）の後に、
   `/x402/v1/handover/zusdc/<捨ての 64 hex>/<捨ての target>` を、container を作り直している間（ingress が閉じている間）に 1 回送り、Caddy の出力にその hex が無いことを確かめる。
   どちらでも確かめられなければ第 2 段に進まない。
   **ETH の価格**: `SUBETHA_EXACT_ETH_PRICE_AT` が 7 日を過ぎていれば（2026-12-03 に過ぎた）、`subetha-exact` の新しい offer は `pricing_unavailable` で断られる。
   第 1 段の env の変更で、`SUBETHA_EXACT_ETH_PRICE`・`SUBETHA_EXACT_ETH_PRICE_AT` も §2i の手順で更新する。
1. **image**: この変更を merge した後、`git archive origin/main` から build（`b-<sha>`）。手元で作って `docker save`／`load` し、layer の hash を照合する（§2h の記録と同じ）。
2. **第 1 段（止めたまま入れ替える）**: `/etc/subetha-router.env` の `.bak-<時刻>` を取り、`SUBETHA_HANDOVER=off` の 1 行を足す。`sudo bash deploy/swap-image.sh subetha-router:b-<sha>`。
   失敗すれば script が旧コンテナに戻す。この段では注文は 1 つも作られないので、旧 image に戻っても残るものは無い。
   確かめる: 公開の一覧（MCP の list と `/healthz`）が入れ替えの前と一致、`GET https://router.subethalabs.com/x402/v1/handover` が 404、既存の静的 route の quote が 1 回通る、egress の検査が合格。
3. **第 2 段（開ける）**: env からその行を消し、同じ image で作り直す（`swap-image.sh` に同じ tag）。この段の rollback 先は第 1 段の container。
   確かめる: `GET …/x402/v1/handover` が 200（プロファイルは `zusdc` だけ、URL は公開の origin）、一覧の既存の行が変わらない、`/var/lib/subetha-router/handover-vault` が 0700・uid 10001。
4. **実購入**（支払いの範囲を先に記録）: 手を加えていない `@x402/fetch`（設定は signer・network・`spendControls.allowedAssets` に zUSDC）で、
   `https://router.subethalabs.com/x402/v1/handover/zusdc/<新しい 64 hex>/<上流の URL の base64url>` を 1 回。返ったヘッダで上流を自分で呼ぶ。
   確かめる: 402 → 200、上流が 200 と領収（payer = Router の送信鍵）、同じ URL の素の GET が同じ値、inspect で注文が観測でき不一致 0、
   署名の値が保管のファイルにだけあること（件数だけを出す照合）、注文の値が journal・診断・log に無いこと。
5. **記録**: `docs/DEPLOY.md` §2j と `docs/credential-handover-acceptance.md` §6。

**rollback の規則**: 第 2 段より後は、**この口を知らない image（PR #232 より前）へは戻さない**（journal にこの口の購入が入る。古い image はこの口の行を知らず、読み飛ばして普通の購入として扱う。そのときの挙動は確かめていない）。
止めるのは `SUBETHA_HANDOVER=off` で作り直す（同じ image）。第 1 段の間だけは、旧 image に戻してよい。

journal の写しでの起動の確認は行わない: journal に依る起動時の検査（受取先の履歴）は、`source.payTo` を持つプロファイルにだけ働き、zUSDC だけの構成には入力が無い。
起動に失敗した場合は、どちらの段でも `swap-image.sh` が前の container に戻す。

## 7. 受け入れ（試験）

| # | 条件 | 試験 |
|---|---|---|
| AC-1 | 入口が求めなければ、生成物・計画・一覧は今までと同じ | `tests/unit/handover-hosted-config.test.ts`、既存の golden |
| AC-2 | 求めれば `router.handover`（zUSDC 1 つ・定数どおり）を足すだけ。本番と同じ読み方で読める | 同上 |
| AC-3 | 標準クライアントが公開の入口の URL だけで買え、受け取ったヘッダで上流が 200 と領収。Router の有料の送出は 0 回。`resource.url` は公開の origin | `tests/wire/handover-hosted-entry.test.ts`（入口 + 実 `startRouter`、および本物の `startHost`） |
| AC-4 | 取り直しは同じ URL の GET。`usdc` のパス・状態の読み取りは公開の入口に無い | 同上 |
| AC-5 | 注文の値・target・上流の URL が入口と Router の記録に無い。署名の値は保管のファイルにだけ | 同上、`tests/unit/x402-proxy-handover.test.ts` |
| AC-6 | 止めた状態では全てのパスが 404（支払いヘッダ付きでも）。注文は作られない。標準の route の経路は通る | 同上 |
| AC-7 | `SUBETHA_HANDOVER=off` → 外す、で発行済みの署名を取り直せる。不正な値では入口が起動しない | `tests/wire/handover-hosted-entry.test.ts`（本物の `startHost`） |
| AC-8 | 形に合わないパスは子へ届かない。毎分の数と同時の数は標準の route の経路と別 | `tests/unit/x402-proxy-handover.test.ts` |

sabotage（落ちることを確かめて戻した）: 注文の値の形の検査を外す → AC-8 が落ちる。`off` を読まない → AC-1・AC-6・AC-7 が落ちる。

## 8. repo からは確かめられなかった hosted の前提

- 今の image の tag と env の中身（`SUBETHA_EXACT_*`・settle 先・ETH の価格の行があること）。
- 注文の作成の総数（300）の残り。
- `/var/lib/subetha-router` が uid 10001 で書けること（保管の directory を Router が作る）。
- Coordinator の tenant `router-hosted` と自前の settle 先が今も動いていること、Router の送信鍵に Base Sepolia USDC の残高があること。
- Caddy の設定が §2i の記録のまま（`/x402/...` が ingress に届く、access log なし、`trusted_proxies` なし）であること。

## 9. オーナーの判断が要る点

- 手数料 3,000・上限 40 件・上流の上限 10,000 の値（実証の値として置いた）。
- 注文の作成の総数 300 を静的 route と共有したままにすること（残りが少なければ、値を上げる入れ替えが別に要る）。
- 配備そのもの（この変更の merge と、公開の Router の入れ替え）。

## 8. 独立レビューと試験の記録（2026-12-04）

Codex（`gpt-6-astra`、CLI）で、この文書と実装の差分を 1 回レビューした。判定は **REVISE**（must 1、should 1）。

| 指摘 | 対応 |
|---|---|
| must: access log が無くても、Caddy は ingress への接続の失敗を error log に要求ごと書く（URI に注文の値がある） | hosted の実機で確かめた: 全体の `log default` の filter が `request>uri` を消しており、既存の error の行（4 行）の `request` に `uri` は無い。§5 と §6 の 0 に「開く前に確かめる」手順として書いた |
| should: 止めた状態の試験が、Coordinator の側の注文の作成を数えていない | 試験に、止めた状態の要求の前後で Coordinator への呼び出しの数が変わらないことの検査を足した |

指摘が無かった範囲: 求めなければ生成物・計画・既存の route の転送・MCP が今までと同じこと、止める口が設定と入口の両方を外すこと、入口の形の検査・ヘッダーの絞り込み・記録、
守られた transport と拒否ホストがこの口にも掛かること、rollback の規則。反映の差分の再レビューは行っていない（文書の追記と試験の検査 1 つ）。

試験: `npm run types` は通過。`npm test` は 4893 件が通過、3 件が失敗（基準の `guarded-transport` T-A5・A6・A8。この変更によるものは無い）。全体の実行の後に直した試験 1 件は、単独で再実行して通過。
