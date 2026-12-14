# リモート MCP のデプロイ手順（EC2 + Docker）

**この文書は運用手順であり、秘密は一切含まない。**
鍵は**実行時に env で渡す**（イメージに焼き込まない。親が `docker run --rm` で確認済み）。

## 1. イメージをビルドする

```sh
docker build -t subetha-router .
```

- `fs-ext`（journal の `flock`）が**ネイティブビルド**を要るので、ビルド段に `python3 make g++` を入れ、
  **実行段には持ち込まない**（多段ビルド）。
- 実行段は `node:22-bookworm-slim` / **非 root（uid 10001）**で動く。
- `runtime/` だけを書き込み可能にしてある（journal の置き場）。

## 2. 起動する

```sh
docker run -d --name subetha-router --restart unless-stopped \
  -p 8787:8787 \
  -v /var/lib/subetha-router:/app/runtime \
  -e SUBETHA_OUTBOUND_PRIVATE_KEY=0x<送信レグを払う運営の鍵> \
  -e SUBETHA_ROUTER_RECEIVER=0x<受信レグの受取先アドレス> \
  subetha-router
```

| env | 必須 | 内容 |
|---|---|---|
| `SUBETHA_OUTBOUND_PRIVATE_KEY` | ✓ | **送信レグ**（Provider への支払い）＝運営の資金。Tempo pathUSD |
| `SUBETHA_ROUTER_RECEIVER` | ✓ | **受信レグ**の受取先。呼び出し側の USDC がここに入る |
| `PORT` | | 既定 `8787` |
| `SUBETHA_MAX_PURCHASES` | | 既定 `100000` |
| `SUBETHA_INBOUND_MAX_TOTAL` / `SUBETHA_OUTBOUND_MAX_TOTAL` | | 既定 `1000000000` base units |
| `SUBETHA_MPP_INBOUND_SECRET` | | **MPP 受信**を公開する場合のみ。challenge の HMAC 束縛鍵（**32 バイト以上**）。署名鍵ではない |
| `SUBETHA_OUTBOUND_X402_KEY` | | x402 送信に別ウォレットを使う場合のみ。既定は `SUBETHA_OUTBOUND_PRIVATE_KEY` を流用 |
| `SUBETHA_TEMPO_RPC_URL` | | **推奨。** Tempo の認証付き RPC。未設定だと公開エンドポイントを使い、共有 egress IP からは**レート制限を受けやすい**。MPP 送信と MPP 受信の照合の両方に使う。**注意: 2026-10-06 より前のイメージは、この値を Router の子プロセスに渡していなかった**（設定しても送信は公開 RPC を使っていた。起動ログの `tempo rpc: public` で分かる）。この診断行は Router の子プロセス（`tools/remote-router-process.ts`）の stderr に出るもので、hosted の入口はそれを転送しない。確かめるには `SUBETHA_TEMPO_RPC_URL` を与えて `tools/remote-router-process.ts` を直接起動する |
| `SUBETHA_APPROVAL_TTL_SECONDS` | | 承認期限（秒）。既定 `600`。**`SUBETHA_OFFER_SECONDS` と揃える**こと |
| `SUBETHA_JOURNAL_PATH` | | journal の置き場。既定 `runtime/journal.ndjson`。**ボリュームの中を指すこと** |
| `SUBETHA_DYNAMIC_MAX_PURCHASES` | | 動的上流 URL の通算の件数上限。既定 `1000`（§2b） |
| `SUBETHA_DYNAMIC_MAX_TOTAL` | | 動的上流 URL の通算の額の上限（受信・送信の各バケット、base units）。既定 `100000000` |
| `SUBETHA_DENY_HOSTS` | | 動的上流 URL の宛先にできないホスト名（カンマ区切り）。公開ホスト名・facilitator・RPC の**ホスト名**（とそのサブドメイン）は設定に関係なく拒否する。運用者の Provider A・B（静的 route の上流）は拒否しない。別の名前で同じサービスに解決する宛先は拒否できない（設計 §7.4 の限界） |

### 2b. 動的上流 URL（呼び出し側が上流を指定する機能）— **本番で両方向のプロファイルが有効**（2026-10-06、G-4 の 1 回目と 2 回目）

呼び出し側が**自分で上流の URL を選んで**、x402 か MPP で払い、もう一方のレールで上流に届く機能
（設計 `dynamic-upstream-design.md`、要件 `dynamic-upstream-requirements.md`）。本番の入口（`tools/remote-mcp-config.ts`）が登録するのは
**`dyn-mpp-to-x402`**（Tempo pathUSD で払って、x402 の上流に Base Sepolia USDC で届く。2026-10-06 の 1 回目）と
**`dyn-x402-to-mpp`**（Base Sepolia USDC で払って、MPP の上流に Tempo pathUSD で届く。同日の 2 回目、`MPP_OUTBOUND_PROFILE_ENABLED = true`。
手数料は quote 時のガス代の見積りから——`docs/dynamic-gas-fee-design.md`）。有効・無効もプロファイルの構成も env からは変えられない。
`subetha_router_list_routes` の `dynamic` に `enabled: true` と登録済みのプロファイルが出る。

**有効にする条件**（T16 の G-4。owner の判断。7 つ）:

1. **G-2（testnet の実決済）が済んでいること**: 本番と同じ構成で、運用者の Provider A・B を動的に指定して両方向を各 1〜2 件、件数・額・口座を示してから行い、
   成立・手数料が送信費用を賄うこと・`delivered` の示す範囲を確かめる。その記録が無ければ有効にしない
2. SSRF 防御 B（egress 制御、§8b）が**このホストで受け入れ済み**で、その記録（受け入れの日付と証拠の場所）が**設定の変更と並べて**残っていること。
   動的経路の transport は loopback を許さず、名前解決に期限を付け、宛先アドレスの枠を取ってから接続するが、**ホスト側の egress 制御はそれとは別の層**である。
   拒否ホストは**ホスト名**（とそのサブドメイン）の一致で見る。別の名前で同じサービスに解決する宛先は拒否できない（設計 §7.4 の限界）
3. Router の port（`8787` と Router 本体の HTTP）を **Caddy 以外に公開しない**（`-p 127.0.0.1:8787:8787`）。
   送信元の識別は Caddy が付ける `X-Forwarded-For` の最後の値で、Router の HTTP に直接届くローカルのプロセスは任意の送信元を名乗れる。
   **Router の HTTP に届くローカルのプロセスは信頼する**、という前提で運用する
4. 動的の通算の上限（`SUBETHA_DYNAMIC_MAX_PURCHASES`・`SUBETHA_DYNAMIC_MAX_TOTAL`）が許容できる値であること。
   この上限は**運用者の送信側の支出の上限**（送信の元本＋MPP 送信の手数料の上限 `maxFee`。手数料の上限が実際の負担の上限であることは 6 の前提）で、
   実際の損失の集計ではなく、呼び出し側が purchase の前に送った MPP の送金を守るものでもない。
   動的購入の予算は静的 route とは別に数え、journal の `created` 行（予約つき）から再起動で復元する。結果不明・昇格後の settle の拒否は予約を保持する。
   上限に達したら `purchase_count_limit`／`bucket_limit` で止まり、**止まること自体が安全機構**
5. 控え（未払いの quote の記録）のディレクトリ `dynamic-quotes/` は journal と同じディレクトリに作られる。**ボリュームの中**にあること（`-v`）。
   7 日より古いファイルは Router が消す。最悪のディスク使用量は設計 §7.3（約 860 MiB）
6. MPP 送信のプロファイルは、Tempo の手数料の仕様で「チェーンが請求する額が署名時の上限以下」が確立するまで有効にしない（設計 §3.3 の T0-b。
   **x402 送信のプロファイルだけ先に有効にできる**）。**2026-10-06 に、ソースの版 v1.16.0 について確立**: 公開仕様・TIP-0001・ノードのソース tag `v1.16.0`
   （commit `74b6915`）で、請求額 = `ceil(max(gas_used − reservoir, 0) × min(maxFeePerGas, baseFee + priority) / 10^12)` ≤ 署名時の上限（`docs/dynamic-gas-fee-design.md` §7）。
   testnet Moderato のノードは `tempo/v1.16.0-023f1d0` を名乗り、`023f1d0` の tree は tag の commit `74b6915` と全ファイルの blob が一致する（直接比較）ので、
   手数料の経路のソースは配備された版と一致する（バイナリは未検証）。**ノードの版名が変わるか、hardfork が有効になったら読み直す**こと（版が変わらなくても挙動は変わり得る）。
   **Router の単価（priority 1）での送金の testnet の試行は 2026-10-06 に 1 件成立**（`docs/dynamic-gas-fee-design.md` §8.5。観測・試行は**公開の testnet RPC**に対して行った。
   本番の Router に設定した RPC（`SUBETHA_TEMPO_RPC_URL`）については、配備時の起動 probe（`eth_fillTransaction`）が通ったことを配備の記録に書く）。あわせて、quote 時と purchase 時の bound を本番の RPC で並べた記録（`feeMargin` 2 倍の見直し材料。
   `docs/dynamic-gas-fee-design.md` §2・§4）と、RPC ノードが `eth_fillTransaction` に対応していること（起動時の `verify` が読取で確かめる。非対応ノードでは
   quote・purchase の RPC が宛先アドレスの枠に収まらない。同 §4）
7. 手数料・上限の値（`fee`・`maxUpstreamAmount`・`maxFee`・`feeMargin`。G-1）。**2026-10-06 に決定**: x402 送信は定額 1,000。MPP 送信は quote 時のガス代の見積りから
   quote ごとに決める（`docs/dynamic-gas-fee-design.md`: cap = ceil(bound × `feeMargin` 20,000 / 10,000)、手数料 = max(定額 1,000, cap)、cap が天井 `maxFee` 50,000 を
   超える quote は出さない。呼び出し側が先に払う手数料 ≥ 署名時の上限、を quote ごとに保つ。運営がチェーン手数料を負担しないのは、6 の前提が成り立つ場合）、
   `maxUpstreamAmount 10000`

**有効化の記録（2026-10-06）**: 条件 1〜7 を満たして x402 送信のプロファイルだけ有効にした。受け入れの記録は `tools/remote-mcp-config.ts` の
`routerConfigOf` のコメントに日付と場所を並べて書いてある（B: 設計 `ssrf-egress-design.md` §25・レビュー #10、本番ホストへの設置と受け入れ 2026-10-05、§8b.0・§8b.6。
G-2: `dynamic-upstream-tasks.md` T16、2026-10-06）。

**有効化の記録（2026-10-06、2 回目）**: 条件 6 の前提（手数料の仕様の確立 `dynamic-gas-fee-design.md` §7・Router の単価での testnet の試行 §8.5・起動時の `eth_fillTransaction` の確認）が揃い、
owner の決定で MPP 送信のプロファイル（`dyn-x402-to-mpp`）も登録した（`MPP_OUTBOUND_PROFILE_ENABLED = true`）。記録は `tools/remote-mcp-config.ts` のコメントと
`dynamic-upstream-tasks.md` T16・T18。配備は同日 10:07Z、イメージ `b-b1524b0`。起動時の probe は本番に設定した RPC で通り、公開 MCP から両方向の一覧・MPP 送信の quote・
動的購入 1 件（delivered、請求額 29 ≤ cap 158）を確認した（T16 の記録）。

**変更の手順**: `tools/remote-mcp-config.ts` の `routerConfigOf`（`enabled`）と `MPP_OUTBOUND_PROFILE_ENABLED` だけを変えて、§6 の手順でイメージを作り直して入れ替える。
戻し方は 2 段階: `MPP_OUTBOUND_PROFILE_ENABLED = false` は **MPP 送信のプロファイルだけ**を外す（journal の昇格済みの購入は予約を保ったまま再生され、`created` の購入は支払いの前に `quote_changed`）、
`enabled: false` は**両方向**を止める。**戻すのも同じ 1 箇所**（`enabled: false`）（無効にした Router は、動的購入を含む journal をそのまま再生し、予算を保ち、動的 quote と控えの購入を拒否する。
静的 route はそのまま動く）。

**有効にした後に見るもの**: stderr の `outbound transport destination_blocked`（動的 URL が内部や拒否ホストに向いた）、`rate_limited` の頻度、
journal の `dynamic.reservation` を持つ `created` 行の数（通算の件数）、`unknown` の終端（MPP 受信では credential を作った時点で資金が動く。
`awaiting_payment` は「未払い」を意味しない）。

### 2c. 多レールの受信（Arc testnet USDC・Solana devnet USDC で払う）— **本番で有効（2026-10-07 11:03Z から。当時の `RAILS_ACTIVATION = { arc: true, solana: true }`、今の形では `arc.inbound`・`solana.inbound` が `true`。下の G-4 の記録）**

呼び出し側が **Arc testnet の USDC**（x402、facilitator は Circle）か **Solana devnet の USDC**（x402 の SVM `exact`、facilitator は x402.org）で払い、
既存の Provider A（x402）・B（MPP）に届く機能（要件 `multirail-requirements.md`、設計 `multirail-design.md`、タスク `multirail-tasks.md`）。
有効にすると本番の入口（`tools/remote-mcp-config.ts`）が登録するのは、静的 route **`md-mpp-eth-snapshot-arc`**（Arc USDC 10,000 → Provider B/MPP）と
**`md-x402-eth-snapshot-sol`**（Solana USDC 10,000 → Provider A/x402）、動的プロファイル **`dyn-arc-to-mpp`・`dyn-arc-to-x402`・`dyn-sol-to-x402`・`dyn-sol-to-mpp`**、
`(network, asset)` ごとの予算の区分（静的 1 件 10,000、動的 1 件 20,000。通算は既存の env の上限）、`x402.inboundFacilitators`（`eip155:5042002` → Circle、
`solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` → x402.org。Base Sepolia は env のまま）。**有効・無効は 1 つの値 `activation { arc, solana }`** で、設定生成と
Router の process の能力の注入の**両方**がそれを見る（`tools/rails-entry.ts`）。公開の入口はコードの定数 `RAILS_ACTIVATION` を渡し、**env からは変えられない**。

**鍵と口座（G-1。owner が行う。mainnet の資産は使わない）**:

1. **Arc の受取鍵は証明専用の新しい鍵**（Base Sepolia の受取鍵・送信の鍵とは別）。`npm run wallet:new` で作り、**秘密鍵をホストの env `SUBETHA_ARC_RECEIVER_KEY`** に置く。
   Router の `src/` に渡るのは Circle の売り手証明（EIP-712 `SellerRequest`）に署名する閉包だけで、この鍵で資金を動かす署名（EIP-3009）は得られない（設計 §3）。
   受取先（`payTo`）はこの鍵の address で、入口が鍵から導く（設定ファイルには address だけが入る）。受け取った USDC を動かすのは運用者の手元の操作
2. **Solana の受取 owner の鍵はホストに置かない**（運用者の手元。`npm run wallet:new:solana` で作れる）。ホストの env `SUBETHA_SOLANA_RECEIVER` には **owner の address だけ**を置く。
   **ATA（owner の USDC の口座）は運用者が先に作る**（rent 1,488,440 lamports ≈ 0.0015 SOL。devnet の SOL は faucet）。Router は起動時に ATA の存在・owner・mint を
   RPC で 1 回確かめ、無ければ起動しない（設計 §5.1、FR-14）
3. `SUBETHA_SOLANA_RPC_URL`（任意。無ければ公開 devnet `https://api.devnet.solana.com`）。起動時の検査だけに使い、quote・purchase では使わない。ホスト名は動的上流の拒否ホストに入る。
   URL は鍵を含み得るのでログに出さない（query つきの URL は設定が拒む。鍵は path に）
4. 使い捨ての payer（受け入れの支払い側）に Arc testnet の USDC と devnet の USDC（faucet）を入れる（T6・G-3 で使う。Router の鍵ではない）

**配備（G-2。無効のまま）**: env（上の 1〜3）を置いて公開の process を再起動する。無効なので新しい route・facilitator・起動時の検査は**動かない**——確かめるのは
「起動して既存の経路が従来どおり」と、egress 制御（§8b）のもとで **Circle（`api.circle.com`）・x402.org・Solana の RPC** に届き、内部や自分自身の宛先は遮断されること
（egress は「公開経路でない宛先・ホスト自身のアドレス・`EXTRA_DENY` を拒む」方式で、宛先の許可リストではない。公開の 3 ホストに規則の追加は要らない）。rollback の container を 1 つ保つ。

**配備の記録（G-2、2026-10-07）**: owner の決定で、T6 の使い捨ての受取（Arc の証明専用の鍵、Solana の受取 owner と ATA。どちらも testnet）をそのまま本番の受取にした。
本番の env に `SUBETHA_ARC_RECEIVER_KEY`・`SUBETHA_SOLANA_RECEIVER` を置き、イメージ `b-478c0f9`（多レールのコードを含み、`RAILS_ACTIVATION` は無効）に入れ替えた
（07:44Z。入口の閉鎖は約 15 秒、journal の先頭バイト列は不変、`subetha-egress check` 合格、rollback は `subetha-router-prev-20261007T074436Z` = `b-b1524b0`）。
確かめたこと: 公開 MCP の一覧は従来の 2 route・2 プロファイルのまま、既存 route の quote が成立、コンテナの中から Circle・x402.org・Solana devnet RPC に届き、IMDS と
ホスト自身のアドレスは遮断される（egress は「公開経路でない宛先を拒む」方式なので新しいホストの追加は不要）、Router の子プロセスには有効化の値が空で渡り、
Arc の鍵は渡っていない。**イメージは手元（arm64）で作って `docker save`/`docker load` で入れた**: ホスト（1.8 GB）でのビルドは型検査でヒープ不足になった
（Dockerfile の型検査の `lib` と `skipLibCheck` を `tsconfig.json` に揃えた。PR #62）。

**受け入れ（G-3。owner の確認の上で、支払いごとに quote を見せる）**: 公開の process の定数は触らず、**受け入れ用の起動**で行う。
egress 制御の network `subetha-router-net` には **Router を 1 つだけ**置く決まり（§8b.1。runner は 2 つ目のメンバーを FAIL にし、同じ bridge の中の通信は
フィルタを通らない）なので、受け入れの間は**公開の Router を止める**（`docker stop subetha-router`。終わったら `docker start subetha-router`。
**2 つを同時に動かさない**）。止めている間、公開の要求は失敗し、発行済みの quote の期限は進み続け、stop の時点で終わっていなかった購入は再起動後に `unknown` として
確定し得る（graceful shutdown の中で終わる要求はそのまま終わる）——**進行中の購入が無いときに**行う。この間の §8b.4 の検証はコンテナ名 `subetha-router-acceptance` を対象にする（verifier は唯一のメンバーの名前を見る）。そのうえで公開の Router と**同じイメージ・同じ network・同じボリューム**から受け入れのコンテナを起動し、MCP の入口は
**ホストの loopback だけ**に公開する（Node や依存をホストに入れる必要はない。イメージに `tools/` と `node_modules` が入っている）:

```sh
docker stop subetha-router
# 公開の Router と同じ env（送信の鍵・MPP 受信の秘密・Tempo の RPC）に、Arc の受取鍵・Solana の受取 owner・Solana の RPC を足す。
# journal はボリュームの中の別のパス（公開の journal と同じファイル・別名は拒まれる）。コンテナの中では 0.0.0.0 に bind し、ホスト側は 127.0.0.1 だけに公開する。
docker run --rm --name subetha-router-acceptance \
  --network subetha-router-net -p 127.0.0.1:8788:8788 \
  -v /var/lib/subetha-router:/app/runtime \
  -e SUBETHA_OUTBOUND_PRIVATE_KEY=... -e SUBETHA_ROUTER_RECEIVER=... -e SUBETHA_MPP_INBOUND_SECRET=... -e SUBETHA_TEMPO_RPC_URL=... \
  -e SUBETHA_ARC_RECEIVER_KEY=... -e SUBETHA_SOLANA_RECEIVER=... -e SUBETHA_SOLANA_RPC_URL=... \
  -e SUBETHA_ACCEPTANCE_PORT=8788 -e SUBETHA_ACCEPTANCE_BIND=0.0.0.0 \
  -e SUBETHA_ACCEPTANCE_JOURNAL_PATH=runtime/acceptance/journal.ndjson \
  subetha-router node --import tsx tools/rails-acceptance-run.ts --rails arc-in,solana-in
# stdout の 1 行（起動できたとき）: {"event":"listening","port":8788,"address":"0.0.0.0","routerPort":<Router>,"mode":"acceptance","rails":"arc-in,solana-in"}
# 手元からは ssh -L 8788:127.0.0.1:8788 <Router の host> で MCP（http://127.0.0.1:8788/mcp）に届く。Router 本体の HTTP はコンテナの外に出さない。
# 終わったら、この端末で Ctrl-C（入口が SIGINT で子の Router を止めて終わる。--rm でコンテナは消える）→ docker start subetha-router
```

公開の経路を止めたくないときの代わり: 受け入れの起動を**公開の Router のコンテナの中**で動かす（`docker exec`。network のメンバーは増えない。
入口は既定の `127.0.0.1` に bind し、コンテナの外には出ない）。この場合は支払いの手順（`CLAUDE.md` の quote → 承認 → `npm run sign` → purchase）も
同じコンテナの中で、使い捨ての payer の鍵を `docker exec -e SUBETHA_PAYER_PRIVATE_KEY=... -e SOLANA_PAYER_PRIVATE_KEY=...` で渡して行う:

```sh
# 前景（-it）で動かす: Ctrl-C が SIGINT として入口に届き、入口が子の Router を止めて終わる（-d で切り離すと止める手段が無い。pkill は使わない）。
docker exec -it -e SUBETHA_ARC_RECEIVER_KEY=... -e SUBETHA_SOLANA_RECEIVER=... -e SUBETHA_SOLANA_RPC_URL=... \
  -e SUBETHA_ACCEPTANCE_PORT=8788 -e SUBETHA_ACCEPTANCE_JOURNAL_PATH=runtime/acceptance/journal.ndjson \
  subetha-router node --import tsx tools/rails-acceptance-run.ts --rails arc-in,solana-in
# 送信の鍵・MPP 受信の秘密・Tempo の RPC はコンテナの env から読まれる（docker run で渡したもの）。
# 終わった後に残っていないことの確認: cmdline か environ に印を含む process の PID を出す（自分自身は除く。印は pgrep の [ ] の形で、検査の process 自身には一致しない）。
# 何も出なければ、受け入れの入口（印 rails-acceptance-ru[n]）とその子の Router（environ の ROUTER_JOURNAL_PATH。印 acceptance/journal.ndjso[n]）は残っていない。
docker exec subetha-router sh -c 'for p in /proc/[0-9]*; do [ "${p#/proc/}" = "$$" ] && continue; { tr "\0" " " < "$p/cmdline"; tr "\0" " " < "$p/environ"; } 2>/dev/null | grep -q "rails-acceptance-ru[n]\|acceptance/journal.ndjso[n]" && echo "${p#/proc/}"; done'
```

起動に失敗したときホスト（この起動）の stderr に出るのは固定文（`could not start the Router`）だけで、Router の process の stderr（`svm inbound` の起動時の検査の
失敗の理由、`tempo rpc:` の行）は**転送されない**（§2 の表の `SUBETHA_TEMPO_RPC_URL` の注と同じ制限）。理由を見るには、入口が子に渡すのと同じ env
（`tools/remote-mcp.ts` の `hostPlanOf` と `tools/rails-entry.ts` の `railsChildEnvOf` の写し。**名前が変わる**: 送信の鍵は `SUBETHA_OUTBOUND_MPP_KEY`・
`SUBETHA_OUTBOUND_X402_KEY`、MPP 受信の秘密は `ROUTER_MPP_INBOUND_SECRET`）と、入口が書いた設定（ボリュームの `remote-*/router.config.json`）で
`tools/remote-router-process.ts` を直接起動する。network のメンバーを増やさないよう `docker exec` で、**動いているコンテナの中で**: 別コンテナの変種では
`subetha-router-acceptance` が動いている間はそれを対象にし（下の例の名前を読み替える）、受け入れの起動そのものが失敗したとき（`--rm` でコンテナは消えている）は
`docker start subetha-router` で公開の Router を戻してからその中で行う（保存された設定はボリュームの `remote-*/` に残っている）。`docker exec` の変種では
`subetha-router` の中で。受け入れの起動が動いたままなら、その journal のロックを取り合わないよう journal は 3 つ目のパスに。前景（-it）で動かして Ctrl-C で止める:

```sh
docker exec -it \
  -e SUBETHA_OUTBOUND_MPP_KEY=<SUBETHA_OUTBOUND_PRIVATE_KEY の値> -e SUBETHA_OUTBOUND_X402_KEY=<SUBETHA_OUTBOUND_X402_KEY か、無ければ同じ値> \
  -e ROUTER_CONFIG_PATH=runtime/remote-<起動が作った名前>/router.config.json -e ROUTER_JOURNAL_PATH=runtime/acceptance/diag/journal.ndjson \
  -e ROUTER_HTTP_PORT=0 -e ROUTER_CANONICAL_BASE_URL=http://127.0.0.1:8500 -e ROUTER_PRINCIPAL_TOKENS=judge:public -e ROUTER_ADAPTER_MODE=real \
  -e ROUTER_SUBETHA_FACILITATOR_URL=https://www.x402.org/facilitator -e ROUTER_X402_INBOUND_FACILITATOR_URL=https://www.x402.org/facilitator \
  -e ROUTER_X402_INBOUND_OFFER_SECONDS=<SUBETHA_OFFER_SECONDS の値、無ければ 600> -e ROUTER_MPP_INBOUND_SECRET=<SUBETHA_MPP_INBOUND_SECRET の値> -e ROUTER_MPP_INBOUND_OFFER_SECONDS=<同じ> \
  -e SUBETHA_TEMPO_RPC_URL=<値> -e ROUTER_MPP_INBOUND_RPC_URL=<同じ値> \
  -e SUBETHA_RAILS_ACTIVATION=arc-in,solana-in -e SUBETHA_ARC_RECEIVER_KEY=... -e SUBETHA_SOLANA_RPC_URL=<値> -e ROUTER_SOLANA_RPC_URL=<同じ値> \
  subetha-router node --import tsx tools/remote-router-process.ts
# stderr に理由の固定文（例: `svm inbound: ...`）か、`{"event":"listening",...}` が出る。終わったら Ctrl-C（SIGINT で Router が止まる）。
# 残っていないことの確認は、この Router だけが持つ印（environ の ROUTER_JOURNAL_PATH の acceptance/dia[g]）で、動かしたコンテナの中で（公開・受け入れの Router は印を持たない）:
docker exec <動かしたコンテナ> sh -c 'for p in /proc/[0-9]*; do [ "${p#/proc/}" = "$$" ] && continue; tr "\0" " " < "$p/environ" 2>/dev/null | grep -q "acceptance/dia[g]" && echo "${p#/proc/}"; done'
```

**最初に**この起動で Solana の起動時の検査（`/supported`・ATA）が通ることを確かめる（本番 env での検査の証拠）。次に AC-1（Arc → Tempo、静的・動的）、AC-2（Solana → Base または Tempo、
静的・動的）を各 1 件、使い捨ての payer で。証拠: Arc は settle の tx が Arc の RPC で `success` かつ受取先の残高の増分、Solana は signature が devnet で confirmed かつ ATA の残高の増分、
結果の `proof.onChainFinality` は `not_checked`。U-1（settle の `success` までの時間、`settlement_pending` の有無）・U-4（Circle の wire 30 秒で足りるか）を記録する。
`settlement_pending` が出たら設計 §10 U-1（`/status` の polling）を改訂してから G-4 へ。

**受け入れの記録（G-3、2026-10-07 07:53–07:57Z）**: owner の決定（デモ運用なので公開の停止を許容、testnet なので購入ごとの承認は不要）のもと、公開の Router を止めて
受け入れ用の Router を単独で起動した。**両レールの起動時の検査（x402.org の `/supported`、devnet の ATA）は本番 env で通った。** 使い捨ての payer で 4 件:
Arc 静的 → Provider B/MPP は delivered（Arc tx `0x205c8a…f691`、Arc の RPC で `success`、block 65933098、7.6 秒）、Arc 動的 → Provider B の URL は delivered
（`0x3085f3…20c0`、`success`、block 65933150、6.9 秒）、Solana 静的 → Provider A/x402 は delivered（signature `g8MKCq…`、devnet で finalized、6.7 秒）、
**Solana 動的 → Provider A の URL は `unknown`**（`source_settle_unknown`、5.6 秒。**AC-2 の動的は未達**: `delivered` が条件で、facilitator が返したはずの signature も Router には無い）。
4 件目はチェーン上では成立している（後から受取 ATA の署名を辿ると signature `4gRU9q…`、memo = quote の nonce、11,000、finalized。blockTime は 07:55:39Z で、
journal の `unknown` は 07:55:40.562Z。確定が観測された時刻と facilitator の応答の前後関係は分からない）が、facilitator の settle 応答が形どおりの成功でなく
（確定待ちの timeout が有力な見立て。応答本文は Router が記録しない）、Router は FR-19 どおり `unknown` を残して再 settle も送信もしなかった。呼び出し側は 0.011 USDC を払って
データを受け取っていない（開示どおり返金なし）。受取先の残高の増分: Arc 0.021 USDC、Solana の ATA 0.021 USDC。`proof.onChainFinality` は `not_checked`。
U-4: Circle の wire 30 秒は十分。**U-1: SVM では「settle の応答の後にチェーンで確定する」ケースが実際に出たので、G-4 の前に設計 §10 U-1 の改訂（期限つきの追跡か、
現状のままか）を owner が決める。** 終了後は公開の Router を戻し、`/healthz`・`subetha-egress check`・公開の一覧（従来の 2 route）を確認。公開の停止は約 4 分。

**再試行の記録（G-3、2026-10-07 09:40–09:42Z、T11 の後）**: 追跡（設計 §5.8）を含むイメージ `b-4d2c925` に公開の Router を入れ替え（無効のまま。rollback は
`subetha-router-prev-20261007T094049Z` = `b-478c0f9`）、同じ手順で受け入れ用を単独で起動し、Solana → Provider A を動的（`dyn-sol-to-x402`、signature `2iBaHM…`、finalized、6.5 秒）と
静的（`md-x402-eth-snapshot-sol`、signature `bZUbak…`、finalized、4.4 秒）で各 1 件、どちらも **delivered**。受取 ATA は 0.021 → 0.042 USDC。これで **AC-2 の動的も満たした**
（AC-1 は 1 回目で満たしている）。追跡が働いたかは hosted では観測できない（上記の制限）。公開の停止は約 1 分。

**有効化（G-4。owner の判断）**: `tools/remote-mcp-config.ts` の `RAILS_ACTIVATION` の `arc.inbound`・`solana.inbound` を `true` にして（片方だけでもよい。G-4 の当時は `{ arc: true, solana: true }` の形だった。
送信の `outbound` は別の gate G-4′ で、下の「送信」を見る）、§6 の手順でイメージを作り直して入れ替える
（入れ替えは `deploy/swap-image.sh <image:tag>`: 入口を閉じ → 旧を `-prev-<ts>` に改名 → 新を同じ network・port・volume・env で起動 → `/healthz` と Router の `listening` 行 →
journal の先頭バイト列が不変 → `subetha-egress check` → 入口を開ける → 公開の `/healthz` を 30 秒まで再試行。**イメージと旧コンテナの ID を確かめるまでは何も変えず、
その後の失敗（INT/TERM も）は旧コンテナを ID で元の名前に戻して起動し（復旧の待ち 60 秒）、入口を開け直す**。docker・systemctl の呼び出しはどれも上限付き（`timeout -k`）。
変更操作（stop・rename・run）は成功と確認できるまで「未確定」と記し（失敗の種類は見分けない）、未確定の操作は daemon 側で続いているかもしれない（docker はその順序を保証しない）ので、
復旧は最善を尽くした上で **`STATE UNKNOWN`（exit 2）** と報告し、復旧したとは言わない（上限に当たった `docker stop` は、旧コンテナを起動する前に `Running=false` を最大 30 秒見る。これは最善であって完了の保証ではない）。
復旧の各段（名前の照合・削除・改名・起動・`/healthz`・caddy・`docker ps`）も同じで、確認できなければ exit 2。旧コンテナが元の名前で `/healthz` に答え、入口が active と確認できたときだけ exit 1。
検証はどれも致命。待ちは経過時間で切り、ループの中の各要求にも残りの予算を渡す（予算を超えるのは `timeout` の kill の猶予 5 秒と、要約のための `docker logs` の別枠 10 秒 + 5 秒まで。段ごとの予算で、script 全体の期限ではない）。コンテナのログの中身と変更操作の docker の stderr は出さない（listening 行と bind 行の有無、`could not start the Router` の行数だけ）。それ以外の docker・systemctl の stderr はそのまま出る。有効化の後は子の Router が listen の前に Solana の起動時の検査（最大 10 秒 × 2）と Tempo の probe（MPP 送信のプロファイルごとに
最大 6 秒、3 本）を行うので、入口の起動待ちは 120 秒（replay の分の余裕を含む運用上の値で、端から端の保証ではない）、入れ替えの待ちは 180 秒の経過時間にしてある）。
**戻すのも同じ 1 箇所**（`inbound: false`）。無効にした Router は、その route・プロファイルを一覧から外し、発行済みの quote は支払いの前に `quote_changed` で止まる（journal の記録と予算は保つ）。

**送信（Arc・Solana の Provider に払う。送信の設計 §6、タスク U5・U9）**: 有効化の定数は方向別になった——`RAILS_ACTIVATION = { arc: { inbound, outbound }, solana: { inbound, outbound } }`
（受信は G-4 で両方 `true`、**送信は両方 `false`**。G-4′ でレールごとに `true` にする）。内部の env `SUBETHA_RAILS_ACTIVATION` と受け入れ用の起動の `--rails` の token も方向別
（`arc-in`・`arc-out`・`solana-in`・`solana-out`。旧い `arc`・`solana` は受け付けない）。受け入れ用の起動の既定は `arc-in,solana-in`。
Arc の送信: 鍵は Base と同じ `SUBETHA_OUTBOUND_X402_KEY`（既定は `SUBETHA_OUTBOUND_PRIVATE_KEY`。**その address に Arc testnet USDC が要る**。D-11）。
生成した設定に x402 の送信（route かプロファイル）があるときは常に子に渡す（以前は MPP 受信のときだけで、Arc／Solana 受信 → Base 送信の動的プロファイルに漏れていた）。
`arc.outbound: true` で動的プロファイル `dyn-x402-to-arc`（Base USDC で払う）と `dyn-mpp-to-arc`（Tempo pathUSD で払う。MPP 受信があるとき）が出る。静的 route `md-arc-eth-snapshot` は
Provider の URL（`tools/remote-mcp-config.ts` の `UPSTREAM_ARC`。Provider が立つまで空）と受取先（env `SUBETHA_ARC_PROVIDER_PAYTO`、`0x` の address）がそろったときだけ出る
（URL があるのに受取先が無い・形が違えば起動しない）。Arc USDC の予算の区分は受信か送信のどちらかが有効なら出て、両方向で**同じ区分に合算**する（D-14）。
段は受信と同じ（G-1′ 鍵と資金 → G-2′ 無効のまま配備 → G-3′ 受け入れの購入 → G-4′ 有効化。`docs/multirail-outbound-tasks.md` UG-A）。

**Solana の送信（送信の設計 §6.2〜§6.5、タスク U9。gate は UG-S）**: `solana.outbound: true`（token `solana-out`）で動的プロファイル `dyn-x402-to-sol`（Base USDC で払う）と
`dyn-mpp-to-sol`（Tempo pathUSD で払う。MPP 受信があるとき）が出る。静的 route `md-sol-eth-snapshot-mpp`（Tempo pathUSD → Solana の Provider。D-12 の O-4）は **MPP 受信があり**、
Provider の URL（`tools/remote-mcp-config.ts` の `UPSTREAM_SOL`。Provider が立つまで空）と受取先（env `SUBETHA_SOLANA_PROVIDER_PAYTO`、owner の base58 32 バイトの公開鍵）がそろったときだけ出る
（URL があるのに受取先が無い・形が違えば起動しない）。宛先は表の mint・桁・token program（`tokenDomain` は無い）。Solana USDC の予算の区分は受信か送信のどちらかが有効なら出て、両方向で**同じ区分に合算**する（D-14）。
鍵は **専用の** `SUBETHA_OUTBOUND_SOLANA_KEY`（ed25519 の seed。`npm run wallet:new:solana` が出す base58 32 バイト。D-11）: `solana-out` のときだけ読んで子に渡し、無効なら参照もしない。
無い・形が違えば process は固定文 `SUBETHA_OUTBOUND_SOLANA_KEY is required and must be a base58 seed …` で止まる（鍵の値は出ない）。
G-1′ の手順: (1) `npm run wallet:new:solana` で鍵を作り、ホストの env に `SUBETHA_OUTBOUND_SOLANA_KEY` として置く（journal と同じく他に写さない）。(2) **その address の USDC の ATA を運用者が作る**
（`spl-token create-account 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU --owner <address>` 相当。rent は運用者。Router は ATA を作らない。**起動時に確かめるのは静的 route の宛先（Provider）の ATA だけ**で、
送信元（Router）の ATA の有無は起動では見ない——残高は購入ごとに `getTokenAccountBalance` で読み、ATA が無ければその購入が `operator_funds_unavailable` で止まる。起動の成功を送信元の ATA の存在の確認と読まないこと）。
(3) devnet USDC を入れる（https://faucet.circle.com → Solana Devnet / USDC）。残高は `getTokenAccountBalance <ATA>`（`solana` CLI なら `spl-token balance --owner <address> --url devnet 4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU`）。
送信は facilitator（x402.org）の fee payer が手数料を払うので **SOL は要らない**。Router は購入ごとに残高を 1 回読み（D-15）、足りなければ `operator_funds_unavailable` で受信の verify の前に止まる。
V-8b（実 facilitator の probe。資金が動く）は owner の承認で **公開の Router の外**で行い、G-3′ は公開の Router を止めて受け入れ用の起動（`--rails arc-in,arc-out,solana-in,solana-out`）で O-4 静的・O-3 動的・O-4 動的を各 1 件（`docs/multirail-outbound-tasks.md` UG-S）。
`RAILS_ACTIVATION` は **`solana.outbound: false` のまま**（G-4′ で `true` にする。`arc` は UG-A で承認された状態のまま）。

**G-1′ の記録（2026-10-08。両レール）**: owner が Arc・Solana の Provider（Cloudflare Workers、`providers/x402-workers/`。`docs/provider-x402-workers.md` §10）を配備した。
`UPSTREAM_ARC = https://provider-x402-arc.subethalabs.com/v1/eth/snapshot`、`UPSTREAM_SOL = https://provider-x402-sol.subethalabs.com/v1/eth/snapshot`（この PR の commit で固定）。
ホストの env に置く受取先: `SUBETHA_ARC_PROVIDER_PAYTO=0x719eAEC2Eb4bdDf10460C01832857C86e0BA42f1`、`SUBETHA_SOLANA_PROVIDER_PAYTO=4LrB4peq75FSg9UhSyfhp4onb6GMKgEtC3o3wndgguBc`（Solana の受取 ATA
`HnuscuMcYCh8urbQ83vYNd3vTH4VKMdBLCW52tt6J63E` は owner が作成済み。Router は `solana-out` の起動時にこの ATA を確かめる）。**まだ owner の作業として残るもの**: Arc 送信鍵（`SUBETHA_OUTBOUND_X402_KEY` の address）への Arc testnet USDC、
Solana 送信鍵（`wallet:new:solana` → `SUBETHA_OUTBOUND_SOLANA_KEY`）とその ATA・devnet USDC。送信の有効化（`outbound`）は両レールとも `false` のままなので、この commit の配備（G-2′）で公開の経路は変わらない。

**G-2′ の記録（2026-10-08 04:22Z。owner の決定「進めて良いです」）**: 送信鍵の資金は入った（Arc: 送信 address `0x5d78CBD6fFA81a5dBe435ccfC79271a0F6a42274` に 20 USDC、tx `0x65855a…18a4e`。
Solana: 送信鍵 `CLtWCWFy3dD8ufQoAnAFGfBxpThxbTearB77tyRzP9Vw`、ATA `2mpwiLPKbNSan8zsGNCNAngxXJuFHb3MfbeK17aiyyXf` に 20 USDC、faucet の tx は finalized。どちらも読取で確認）。
owner がホストの env に `SUBETHA_OUTBOUND_SOLANA_KEY`・`SUBETHA_ARC_PROVIDER_PAYTO`・`SUBETHA_SOLANA_PROVIDER_PAYTO` を足した（9 行、root 0600。鍵は形だけ確認）。
イメージ `b-f0c9f0e`（main `f0c9f0e`: Provider の URL、静的 x402 の有料要求 30 秒、`outbound` は両レールとも `false`）は手元（arm64）で build し `docker save`/`load` で入れた。
ホスト側の image ID は手元と違う（image store の方式の違い）が、**14 層の内容ハッシュはすべて一致**。`swap-image.sh` で入れ替え: 04:22:00Z 開始、04:22:09Z 終了、exit 0、
journal の先頭 93,818 バイトは不変、`subetha-egress check` 合格、子の listening 行あり、`could not start` 0 行。rollback は `subetha-router-prev-20261008T042200Z`（`b-ce7de77`）。
確かめたこと: コンテナは healthy、公開 MCP の一覧は 4 route・6 プロファイルのまま、既存 route の quote が成立（支払わない）、**子プロセスの env は `SUBETHA_RAILS_ACTIVATION=arc-in,solana-in` で、
Solana の送信鍵も 2 つの受取先も子には渡っていない**（`/proc/<pid>/environ` の名前だけを見た）。次は G-3′（受け入れの購入。公開の Router を止めて行う。owner の確認）。

**G-3′ の記録（2026-10-08 04:35–04:42Z。両レール。owner の決定「進めて良いです」、MPP の 3 件も明示の承認）**: 公開の Router を止め（04:35:01Z。直前の journal に進行中の購入なし）、
同じイメージ `b-f0c9f0e`・同じ env から受け入れ用を `--rails arc-in,arc-out,solana-in,solana-out` で単独起動した。**4 レールの起動時の検査（x402.org の `/supported`、受信・送信の両方の devnet の ATA、Tempo の probe）は本番 env で通った**。
egress check 合格。一覧は route 6・プロファイル 10。手元からは ssh トンネルで MCP に接続し、quote → credential → purchase → status を 1 件ずつ（driver は私的な script。payer は使い捨て: Base USDC `0xEd5F…`、Tempo pathUSD `0xfCea…`）。
結果（6 本すべて **delivered**。Provider は owner が配備した Worker。**証拠の出所**: 結果・額・txRef・所要・`PAYMENT-RESPONSE` の中身・本文の鍵は purchase と status の応答の記録（`.claude_workflow/local/g3p-*.json`）、
block・slot・finalized・転送の内容・残高は私が explorer / RPC を読取で見た値、起動時の検査・egress・停止時間はホスト側のログ。受信は Base Sepolia（`eip155:84532`）と Tempo Moderato（`eip155:42431`）。）:

| # | 経路 | payer | 受信の tx | Router → Provider の tx | purchase の所要 |
|---|---|---|---|---|---|
| 1 | `md-arc-eth-snapshot`（静的、O-1） | Base USDC 10,000 | Base `0xbc0ff26b…` | Arc `0x8db28dad…`（block 66080235、`transferWithAuthorization`、`0x5d78…` → `0x719e…` 10,000） | 5.4 s |
| 2 | `dyn-x402-to-arc` + Arc Worker の URL（O-1 動的） | Base USDC 11,000 | Base `0xc8ae69f8…` | Arc `0xccd44647…`（block 66080265、10,000） | 5.0 s |
| 3 | `dyn-mpp-to-arc` + Arc Worker の URL（O-2 動的） | pathUSD 11,000（MPP） | Tempo `0xefe450c0…`（block 38661072） | Arc `0x5263776b…`（block 66080573、10,000） | 4.3 s |
| 4 | `md-sol-eth-snapshot-mpp`（静的、O-4） | pathUSD 10,000（MPP） | Tempo `0xa6eece13…`（block 38661101） | Solana `2iDWk9o4…`（finalized、slot 508699248） | 3.3 s |
| 5 | `dyn-x402-to-sol` + Solana Worker の URL（O-3 動的） | Base USDC 11,000 | Base `0x993e35d5…` | Solana `42zkNQgS…`（finalized、slot 508699324） | 3.2 s |
| 6 | `dyn-mpp-to-sol` + Solana Worker の URL（O-4 動的） | pathUSD 11,000（MPP） | Tempo `0x1062f29b…`（block 38661141） | Solana `2pi7iKfw…`（finalized、slot 508699347） | 2.6 s |

- 本文は 6 件とも記録済みの Provider A の契約の鍵（`providerId`・`market`・`dataSource`・`payment`・`fetchedAt`・`data`）で、`payment.network` は Arc / Solana の値。動的の 4 件の `proof` は `upstreamReceipt: claimed`、`onChainFinality: not_checked`（静的の応答には `proof` の欄が無い）。
- **V-13**（Provider の有料応答）: 6 件とも Provider の応答は成功（Router が `paid` にした = 200 と領収。Router は生の HTTP 状態を記録しない）で、`PAYMENT-RESPONSE` は `{ success: true, transaction, network, payer }`（`payer` は Router の送信鍵: Arc `0x5d78…`、Solana `CLtW…`）。
  Router の purchase 全体（受信の settle から配達まで。Provider の verify・settle を含む端から端の値で、Worker の settle 単体の計測ではない）の所要は 2.6〜5.4 秒。pending の結果は観測していない。
- 残高の増分: Arc の受取 `0x719e…` 0 → 0.03 USDC（3 件 × 0.01）、Solana の受取 ATA `Hnus…` 0 → 0.03 USDC、Router の Solana 送信 ATA 20 → 19.97。
- **1 回目の失敗 2 件**: (a) #1 の最初の試みは `source_rejected`（受信の settle の段。journal は `source_pending` → `budget_reserved` → `source_failed`。payer の Base Sepolia に転送は無く、同じ payer・同じ offer で x402.org の `/verify` を私が直接呼ぶと `isValid: true`）。原因は特定できていない（Router は facilitator の応答本文を記録しない）。新しい quote での再試行は delivered。
  (b) #3 の最初の試みは **私の driver が MPP の credential を Router の封筒（`sign-run.ts` の形）に入れずに送った**ため Router が `invalid_payment_header`（400）で拒んだ。MPP は署名の時点で送金するので、
  payer の 0.011 pathUSD は Router の受取先 `0x9b10…` に移り（Tempo `0xd94e667c…`、block 38660842）、購入は成立していない（運用者の受取先に入ったので運用者の損失ではない。quote の `ownerKey` を driver が保存していなかったので同じ quote への出し直しはできなかった）。driver を直して新しい quote で成功。
- 終了: 04:42:01Z 受け入れを stop（exit 1 = SIGTERM、残プロセス無し）→ 公開を start → `/healthz` 200 → egress check 合格 → caddy start → 公開 `/healthz` 200 → 受け入れコンテナを rm。**公開の停止は約 7 分**。ホスト側ログは `~/g3p-acceptance-host.log`、受け入れの journal は `/var/lib/subetha-router/acceptance/journal.ndjson`。
- AC-11 の前提（UG-A・UG-S の G-3′）は両レールとも満たした。次は G-4′（`RAILS_ACTIVATION` の `outbound` を `true` にする PR と入れ替え。owner の判断）。

**G-4′ の記録（2026-10-08 05:04Z。owner の決定「進めて良いです」）**: PR #92（`24bae1a`。Codex のレビュー APPROVE WITH CHANGES の文書の訂正を反映、Linux の full suite 1773 passed）で
`RAILS_ACTIVATION` を `{ arc: { inbound: true, outbound: true }, solana: { inbound: true, outbound: true } }` に。イメージ `b-24bae1a` は手元（arm64）で build して `docker save`/`load`（14 層の内容ハッシュ一致）。
`swap-image.sh` で入れ替え: 05:04:06Z 開始、05:04:15Z 終了、exit 0、journal の先頭 95,716 バイトは不変、`subetha-egress check` 合格、子の listening 行あり、`could not start` 0 行。rollback は
`subetha-router-prev-20261008T050406Z`（`b-f0c9f0e`。それより古い prev `b-ce7de77`・`b-4d2c925` も残っている）。起動時の検査（受信の `/supported`・ATA、送信の Provider の ATA、Tempo の probe）は本番 env で通り、
子プロセスの env は `SUBETHA_RAILS_ACTIVATION=arc-in,arc-out,solana-in,solana-out` で Solana の送信鍵が渡っている（受取先は設定に入る。`/proc` の名前だけを見た）。
**AC-11**: 公開 MCP を HTTPS で呼び、一覧は **route 6 本**（従来の 4 + `md-arc-eth-snapshot`・`md-sol-eth-snapshot-mpp`）・**プロファイル 10 本**（従来の 6 + `dyn-x402-to-arc`・`dyn-mpp-to-arc`・`dyn-x402-to-sol`・`dyn-mpp-to-sol`）。
新しい 6 組は各 1 回 quote を取り（支払わない）、`subject` の network・asset・decimals・額（静的 10,000、動的は上流 10,000 + 手数料 1,000 = 11,000）、宛先の受取先（Arc `0x719e…`、Solana `4LrB…`）と `disclosures`
（MPP の組は `fundsMoveOnCredential: true`・`awaitingPaymentDoesNotMeanUnpaid: true`）が設定どおり。動的の 4 件目の quote は入口の `rate_limited` に 1 回当たり、20 秒後の再試行で成立。
**これで多レールの送信の rollout は完了**（Arc・Solana の受信と送信がすべて公開）。残高の運用: Router の送信資金は Arc 20 USDC・Solana 19.97 USDC（1 件 0.01 USDC。尽きれば `operator_funds_unavailable` で受信の verify の前に止まる）。

**実施の記録（G-4、2026-10-07 11:03Z。owner の決定「進めて良いです」）**: PR #68（`ce7de77`）で `RAILS_ACTIVATION = { arc: true, solana: true }`。
イメージ `b-ce7de77` は手元で作った（§6。製品のファイルは PR の最初の試験済みの commit から変えていないことを `git diff` で確かめ、読み込み済みのイメージに tag を付け直した）。
入れ替えは `deploy/swap-image.sh`（Codex のレビュー 7 回: #1 は有効化の変更に APPROVE WITH CHANGES、#2〜#6 は script の失敗時の扱いに REJECT、#7 で APPROVE WITH CHANGES を反映。
加えて偽の docker・systemctl・curl による 12 通りの模擬実行で、exit 0/1/2 の各経路と「ログの中身が出ない」ことを確かめた）。結果: 11:03:26Z 開始、11:03:37Z 終了、exit 0。
入口の閉鎖は約 7 秒。journal の先頭 93,818 バイトは不変、`subetha-egress check` 合格、子の listening 行あり、`could not start the Router` 0 行。
rollback は `subetha-router-prev-20261007T110330Z`（`b-4d2c925`。それより古い prev は削除）。公開の MCP を HTTPS で直接呼んで確認: route 4 本
（`md-mpp-eth-snapshot-arc` の受取 `0xAF42…b4Ea`、`md-x402-eth-snapshot-sol` の受取 `GHGd…sg4d`）、動的プロファイル 6 本、`dynamic.enabled: true`。
**AC-6（公開の有効化）はこれで満たした。**

**有効にした後に見るもの**（hosted の入口は Router の process の stderr を転送しないので、**ログの不在は成功の証拠にならない**。見るのは次の口）:
起動の成否は `docker logs` の `router: {"event":"listening",...}` の有無（Solana の起動時の検査が落ちれば Router は起動せず、入口は `could not start the Router` で終わる。
理由は上記のとおり `tools/remote-router-process.ts` を直接起動して読む）。稼働中は journal（ボリュームの `journal.ndjson`）の終端: `unknown`（settle の要求の後の失敗。自動で再 settle しない。
**facilitator が止まれば資金は動かない、とは言えない**）と、`subetha_router_status` の射影。Circle の trial が尽きた（HTTP 403 `registration_required`）ときの診断
`facilitator diagnostic facilitator_trial_exhausted` と、動的 URL が Circle・x402.org・Solana RPC に向いたときの `destination_blocked` は Router の process の stderr にしか出ない——
hosted では journal の `unknown` と呼び出し側への `url` の拒否として現れる。Solana の settle が `settlement_pending` でも、Router は設定の RPC で最長 15 秒
確定を追い、確定すれば `delivered` に進む（設計 §5.8、D-9。診断 `svm_settle_followed_up` も Router の process の stderr にしか出ない。**journal では追跡で確定した settle と facilitator が直接成功を返した settle を
区別できない**（どちらも `source_settled`）ので、hosted の Router で追跡が働いた回数は分からない。数えられるのは、受け入れ用の起動のように stderr が読める起動だけ）。

### 2c-2. Arc x402 ↔ Solana x402 の組（O-5・O-6。動的プロファイルだけ）— **本番で両方向が有効（2026-10-08 18:52Z の G-4⁗ から。`b-d162524`。下の記録）**

D-17 の決定（owner、2026-10-09 JST）: Arc USDC ↔ Solana USDC は testnet では par、公開は動的プロファイル **`dyn-arc-to-sol`**（Arc USDC/x402 で払って Solana の x402 Provider の URL へ）と
**`dyn-sol-to-arc`**（Solana USDC/x402 で払って Arc の x402 Provider の URL へ）だけ（要件 `multirail-outbound-requirements.md` §11、設計 `multirail-outbound-design.md` §13、タスク U10・UG-P）。
新しいレール・鍵・env・能力・Provider は無い（受信は §2c の Arc／Solana の x402、送信は G-4′ の Arc／Solana の x402。予算の区分も既存のまま: O-5 は Arc 11,000 + Solana 10,000、O-6 はその逆）。

**有効・無効は §2c と同じ定数の `pairs`**: `tools/remote-mcp-config.ts` の `RAILS_ACTIVATION.pairs = { arcToSol, solToArc }`（方向別。内部 env `SUBETHA_RAILS_ACTIVATION` の token は `arc-to-sol`・`sol-to-arc`、
受け入れ用の起動は `--rails arc-in,arc-out,solana-in,solana-out,arc-to-sol,sol-to-arc`）。組が `true` で必要なレールの方向（`arc.inbound ∧ solana.outbound`／`solana.inbound ∧ arc.outbound`）が無ければ、入口は固定文で止まる（黙って出さない、はしない）。
組だけでは能力も鍵も変わらない（子プロセスの能力はレールの方向で決まる）。

**gate**（各段 owner の確認）:

1. **G-2⁗**: U10 を含むイメージを `pairs` 両方 `false` のまま `deploy/swap-image.sh` で入れ替える。確かめるのは「公開の一覧が route 10・プロファイル 18 のまま」、子の env の `SUBETHA_RAILS_ACTIVATION` が従来の 6 語、`subetha-egress check` 合格
2. **G-3⁗**: 公開の Router を止め、受け入れ用の起動（`--rails` の 6 語）で `dyn-arc-to-sol`（上流 `provider-x402-sol.subethalabs.com`）・`dyn-sol-to-arc`（上流 `provider-x402-arc.subethalabs.com`）を各 1 件 `delivered`。
   payer は使い捨て（Arc USDC `0xfCea…`、Solana USDC `HTaz…`。§2e と同じ）。証拠は AC-13／AC-14 と同じ（両レグの tx と確定、受取先・額、Provider の応答、client の結果、再読取）
3. **G-4⁗**: `pairs` 両方 `true` の PR（同じ PR で `RAILS_ACTIVATION` を直接読む試験の期待を 20 本・8 語に: `tests/unit/remote-mcp-config.test.ts` の定数の形の 2 か所と公開の一覧の 18 本、`tests/unit/rails-entry.test.ts` の定数の形・6 語・組の試験の「pairs 無しの計画 = 18 本」の対照、`tests/wire/rails-process-entry.test.ts` のソースを固定する正規表現の `false` の 2 か所。`pairs` を `false` にした固定の構成で 18 本を見る試験は残す）と入れ替え。
   公開の一覧が route 10・プロファイル 20、各 1 回の quote、**hosted で各 1 件の実購入**（§2e と同じ証拠）。CLAUDE.md・README・公開ブリーフ（20/20）を更新

**G-2⁗ の記録（2026-10-08 18:40Z。owner の決定「G-2⁗ と G-3⁗ を両方進める」）**: main `10f251c`（PR #127。`pairs` 両方 `false`）のイメージ `b-10f251c`（手元 arm64 で build、`docker save`/`load`、14 層の内容ハッシュ一致、`swap-image.sh` は repo と同一の sha256）を
`swap-image.sh` で入れ替え: 18:40:21Z 開始、18:40:32Z 終了、exit 0、journal の先頭 146,394 バイト不変、egress check ok、公開の `/healthz` ok、子の listening 行あり、`could not start` 0 行。rollback は `subetha-router-prev-20261008T184021Z`（`b-3606fb6`。それより古い prev は削除）。
確かめたこと: コンテナ healthy、公開 MCP の一覧は **route 10・プロファイル 18 のまま**（`dyn-arc-to-sol`・`dyn-sol-to-arc` 無し）。

**G-3⁗ の記録（2026-10-08 18:41:50Z〜18:43:56Z。同じ決定）— AC-20 を満たした**: caddy を止め、公開の Router を止め（直前の journal は seq 177 `delivered`、進行中の購入なし）、同じイメージ・同じ network・同じボリューム・同じ env file で受け入れ用に起動
（`--rails arc-in,arc-out,solana-in,solana-out,arc-to-sol,sol-to-arc`、`-p 127.0.0.1:8788`。listening 行の `rails` は 6 語、一覧は route 6・プロファイル 12 で `dyn-arc-to-sol`・`dyn-sol-to-arc` を含む）。手元から ssh トンネルで 2 件（driver は §2e と同じ私的 script、payer も同じ使い捨て鍵）:

| # | profile | 受信の tx（payer → Router の受取） | Router → Provider の tx | 所要 |
|---|---|---|---|---|
| O-5 | `dyn-arc-to-sol`（Arc USDC/x402 11,000 → Solana Worker の URL） | Arc `0x6489f1…cdad`（block 66180036、`success`、`0xfCea…` → `0xAF42…` 11,000） | Solana `2VBwu1…DHaD`（slot 508910782、finalized、Router の ATA `2mpw…` → Worker の ATA `Hnuscu…` 10,000、fee payer は facilitator `CKPK…`、memo `subetha:<paymentId>`） | 8.0 秒 |
| O-6 | `dyn-sol-to-arc`（Solana USDC/x402 11,000 → Arc Worker の URL） | Solana `3tTCa6…Mfiq`（slot 508910887、finalized、`HTaz…` の ATA → Router の ATA `7pjZ…` 11,000、fee payer は facilitator、memo = quoteId） | Arc `0xb011eb…5a60`（block 66180101、`success`、`0x5d78…` → `0x719e…` 10,000） | 6.9 秒 |

証拠（`.claude_workflow/local/g5-o5-arc-to-sol*.json`・`g5-o6-sol-to-arc*.json`・`g5-o56-status-reread.json`・`g5-balances-after-o56.json`）: 2 件とも `delivered`、本文は契約の 6 鍵、`proof` は `claimed`／`not_checked`。受け入れ journal（`acceptance/journal.ndjson` seq 130〜140）は `created → source_pending → source_settled → destination_pending → (destination_message_reserved) → delivered`。
保存した `paymentId`＋`ownerKey` の再読取は 2 件とも purchase 時と同じ、`ownerKey` 無しは 404。残高の差分: Arc payer −11,000、Router の Arc 受取 +11,000、Router の Arc 送信 −10,000、Arc Worker +10,000、Solana payer −11,000、Router の Solana 受取 ATA +11,000、Router の Solana 送信 ATA −10,000、Solana Worker の ATA +10,000。
終了後: 受け入れコンテナを停止（残プロセス無し）→ `docker start subetha-router` → healthy → `/healthz` ok → `subetha-egress check` exit 0 → caddy start → 公開 HTTPS の `/healthz` ok。公開の journal は seq 177 のまま。公開の停止は約 2 分。

**G-4⁗ の記録（2026-10-08 18:52Z。owner の決定「G-4⁗ を進める」）— AC-21 を満たした**: PR #128（`pairs` 両方 `true`。Codex `gpt-6-astra` APPROVE WITH CHANGES（文言 1 件、反映済み）、Linux 全試験 2033 pass・失敗 0、
macOS は既知の 4 件のみ）の branch head `d162524`（配備中の `10f251c` を基点とするブランチ: `10f251c` → `e2f79f2` → `d162524`。**並行して main に入った PR #126（hosted MCP の改善）はこのイメージに含めていない**: 別の gate）のイメージ `b-d162524`（手元 arm64 で build、`docker save`/`load`、14 層の内容ハッシュ一致）を
`swap-image.sh` で入れ替え: 18:52:46Z 開始、18:52:56Z 終了、exit 0、journal の先頭 146,394 バイト不変、egress check ok、公開の `/healthz` ok、子の listening 行あり、`could not start` 0 行。rollback は `subetha-router-prev-20261008T185246Z`（`b-10f251c`。それより古い prev は削除）。
コンテナは healthy。公開 MCP の一覧は **route 10・プロファイル 20**（`dyn-arc-to-sol`・`dyn-sol-to-arc` が加わった。source・destination・手数料・`disclosures`（`fundsMoveOnCredential: false`）は設定どおり）。各 1 回の quote は ok（18:53Z。上流 10,000 + 手数料 1,000、`destinationPayTo` は各 Worker の受取）。

**hosted の実購入（18:53:58Z〜18:54:26Z。公開の Router、HTTPS の MCP。payer・driver は §2e と同じ）**:

| # | profile | 受信の tx | Router → Provider の tx | 所要 |
|---|---|---|---|---|
| O-5 | `dyn-arc-to-sol`（Arc USDC/x402 11,000 → Solana Worker の URL） | Arc `0x006598…cf96`（block 66181406、`success`、`0xfCea…` → `0xAF42…` 11,000） | Solana `3v3MZk…ud4D`（slot 508913698、finalized、`2mpw…` → `Hnuscu…` 10,000、fee payer は facilitator、memo `subetha:<paymentId>`） | 8.2 秒 |
| O-6 | `dyn-sol-to-arc`（Solana USDC/x402 11,000 → Arc Worker の URL） | Solana `JZ7k3M…Ce2P`（slot 508913765、finalized、`HTaz…` の ATA → `7pjZ…` 11,000、memo = quoteId） | Arc `0x9eee18…a2b6`（block 66181452、`success`、`0x5d78…` → `0x719e…` 10,000） | 4.7 秒 |

証拠（`.claude_workflow/local/g5-h-o5-arc-to-sol*.json`・`g5-h-o6-sol-to-arc*.json`・`g5-h-o56-status-reread.json`・`g5-balances-after-h-o56.json`）: 2 件とも `delivered`、本文は契約の 6 鍵、`proof` は `claimed`／`not_checked`（上の確定は独立の読取）。
本番 journal seq 178〜188（`created → source_pending → source_settled → destination_pending → delivered`。Solana 宛の O-5 だけ `destination_pending` の後に `destination_message_reserved`）。保存した `paymentId`＋`ownerKey` の再読取は 2 件とも purchase 時と同じ、`ownerKey` 無しは 404。
残高の差分（18:44Z → 18:55Z）: Arc payer −11,000、Router の Arc 受取 +11,000、Router の Arc 送信 −10,000、Arc Worker +10,000、Solana payer −11,000、Router の Solana 受取 ATA +11,000、Router の Solana 送信 ATA −10,000、Solana Worker の ATA +10,000。
これで **5 レールの cross-rail 20 組すべてが公開され、すべてに hosted Router での実購入の記録がある**（§2e の 18 組 + この 2 組）。**UG-P（G-2⁗〜G-4⁗）はこれで完了**。

**rollback**: `pairs` を `false` に戻してイメージを作り直す（§2c と同じ）。

### 2d. Solana の MPP（Solana devnet USDC を **MPP** で受ける・払う）— **本番で両方向が有効（2026-10-08 15:42Z の G-4″ から。`b-3606fb6` で AC-18 を満たした。下の記録）**

呼び出し側が **Solana devnet の USDC を MPP（`solana/charge`、pull）** で払って既存の Provider A（x402）・B（MPP）に届く**受信**と、Router が **Provider D**
（運用者の pay-kit の server、`solana/charge`、pull、**`feePayer: true`** = Provider の fee payer が共同署名して送出する）に Solana devnet の USDC を MPP で払う**送信**（要件 `mpp-solana-requirements.md`、設計 `mpp-solana-design.md`、
タスク `mpp-solana-tasks.md`）。x402 の Solana（§2c）とは別のレールで、**同じ受取 owner・同じ送信鍵・同じ RPC・同じ Solana USDC の予算の区分**を共有する。

**有効・無効は §2c と同じ 1 つの定数**: `tools/remote-mcp-config.ts` の `RAILS_ACTIVATION.solanaMpp = { inbound, outbound }`（M6 の配備では両方 `false`。内部の token は
`solana-mpp-in`・`solana-mpp-out`。受け入れ用の起動は `--rails solana-mpp-in,solana-mpp-out` で選ぶ）。有効にすると入口が登録するもの:

| 向き | 静的 route | 動的プロファイル | 条件 |
|---|---|---|---|
| 受信（`solanaMpp.inbound`） | `md-x402-eth-snapshot-solmpp`（Solana USDC/MPP 10,000 → Provider A/x402）、`md-mpp-eth-snapshot-solmpp`（→ Provider B/MPP） | `dyn-solmpp-to-x402`・`dyn-solmpp-to-mpp`、Arc／Solana の送信が有効なら `dyn-solmpp-to-arc`・`dyn-solmpp-to-sol` | `SUBETHA_MPP_INBOUND_SECRET` が**必須**（Tempo の MPP 受信と同じ HMAC の秘密。無ければ入口が固定文で止まる） |
| 送信（`solanaMpp.outbound`） | `md-solmpp-eth-snapshot`（Base USDC/x402 → Provider D）、`md-solmpp-eth-snapshot-mpp`（Tempo pathUSD/MPP → Provider D。MPP 受信があるとき） | `dyn-x402-to-solmpp`・`dyn-mpp-to-solmpp`、Arc／Solana の受信が有効なら `dyn-arc-to-solmpp`・`dyn-sol-to-solmpp`（宛先は `solana/charge`。`feeAsset`・`maxFee` は無い: Router はこの送信にチェーン手数料を払わない） | 静的 2 本は **定数 `UPSTREAM_SOL_MPP`（Provider D の URL。D が立つまで空）と env `SUBETHA_SOLANA_MPP_PROVIDER_PAYTO`** がそろったときだけ。動的は URL に関係なく出る |

**env**（新しいのは Provider D の受取 owner だけ。他は §2c と同じ名前・同じ値）:

| env | いつ要るか |
|---|---|
| `SUBETHA_MPP_INBOUND_SECRET`（既存） | Tempo の MPP 受信 **または** `solana-mpp-in`。子には `ROUTER_MPP_INBOUND_SECRET` として渡る |
| `SUBETHA_SOLANA_RECEIVER`（既存） | `solana-in` **または** `solana-mpp-in`（同じ受取 owner。ATA は運用者が作る。Router は起動時に ATA を 1 回確かめ、無ければ起動しない） |
| `SUBETHA_OUTBOUND_SOLANA_KEY`（既存） | `solana-out` **または** `solana-mpp-out`（同じ鍵・同じ能力 1 つ。どちらも無効なら読まない・渡さない）。MPP の送信では Router の鍵は転送に署名するだけで **SOL は要らない**（送出と手数料は Provider D の fee payer）。USDC の残高は要る |
| `SUBETHA_SOLANA_RPC_URL`（既存） | Solana のどの向きでも（起動時の ATA の検査、受信の `transaction` 型の送出と追跡、`signature` 型の読み取り、送信の blockhash・残高・receipt の照合） |
| `SUBETHA_SOLANA_MPP_PROVIDER_PAYTO`（**新**） | `solana-mpp-out` ∧ `UPSTREAM_SOL_MPP` ≠ ""（Provider D の受取 owner の公開鍵。D の URL が定数に入るまで読まれない） |

**gate（要件 §8。AC-17・AC-18。owner の作業と並行）**:

1. **G-1″（owner）**: Provider D を devnet で立てる（pay-kit の server。`solana/charge`、**`feePayer: true`**（Provider の fee payer が送出する pull。Router は `feePayer: false` の challenge を `mode` で拒む: 設計 §4.2 の 6）。`externalId` の有無は任意——Router は無くても払う。
   受取 owner の ATA は運用者が作る。置き場は Node か Workers。D-26）。URL を定数 `UPSTREAM_SOL_MPP` に入れ、受取 owner を `SUBETHA_SOLANA_MPP_PROVIDER_PAYTO` に。
   Router の送信鍵（`SUBETHA_OUTBOUND_SOLANA_KEY` の address）の ATA に devnet USDC（Router は起動時に自分の ATA も確かめる）
2. **G-2″（配備。無効のまま）**: M6 を含むイメージに入れ替える（§2c と同じ `deploy/swap-image.sh`。rollback の container を 1 つ保つ）。確かめるのは「公開の一覧が従来の route 6・プロファイル 10 のまま」、
   子プロセスの env に `solana-mpp-*` の語が無いこと、`subetha-egress check` 合格。Solana の MPP の起動時の検査は無効なので動かない
3. **G-3″（受け入れ。testnet の資金のみ。公開の Router を止めて受け入れ用の起動で。§2c の手順と同じ）**: `--rails solana-mpp-in,solana-mpp-out`（Provider D が無ければ `solana-mpp-in` だけ）。
   受信: 使い捨ての payer（**devnet USDC と devnet SOL**。`npm run wallet:new:solana` の案内）で静的 `md-x402-eth-snapshot-solmpp` と動的 `dyn-solmpp-to-x402` を各 1 件、
   `npm run sign`（署名だけ。送出は Router の purchase）→ `delivered`。証拠: journal の `source_settled` の `txRef`（= payer の transaction の署名）が devnet で confirmed／finalized、
   受取 owner の ATA の残高の増分、`sendTransaction` が 1 回（受け入れ用の起動では Router の stderr が読めるので診断行も見る）。
   送信: 静的 `md-solmpp-eth-snapshot` と動的 `dyn-x402-to-solmpp` を各 1 件 → `delivered`。証拠: receipt の署名が devnet で confirmed、Provider D の ATA の残高の増分、
   `proof.upstreamReceipt: "claimed"`。**U-13**: Provider D の確定待ち（pay-kit の server の 30 秒）の実測を記録し、45 秒（`MPP_SOLANA_OUTBOUND_PAID_TIMEOUT_MS`）で足りなければ定数を変える
4. **G-4″（owner の判断）**: `RAILS_ACTIVATION.solanaMpp` を方向別に `true` にして（片方だけでもよい）イメージを作り直し、`swap-image.sh` で入れ替える。
   公開 MCP の一覧で route +4（送信の静的 2 本は Provider D の URL と受取 owner があるとき）・プロファイル +8 を確かめ、各 1 回 quote を取る（支払わない）。
   `subject` の `fundsMoveOnCredential` は受信の MPP Solana でも `true`（別の client が `signature` 型を出せば credential の時点で動く。CLAUDE.md の開示のとおり）

**G-1″ の記録（2026-10-08）**: Provider D は `providers/mpp-solana-workers/`（Cloudflare Workers。pay-kit の server を包む。設計・試験・配備は `docs/provider-mpp-solana-workers.md`、実装 PR #108、値 PR #109）。
owner が script で鍵を作り（fee payer の seed は Worker の secret `FEE_PAYER_KEY` にだけ、受取 owner の seed は owner の file にだけ、HMAC の秘密は secret `MPP_SECRET`）、`wrangler deploy`（version `fc901ca8-521e-4be8-ba2b-82be78f3227a`、
upload 3,051 KiB / gzip 518 KiB、起動 55 ms、custom domain `provider-mpp-sol.subethalabs.com`）。受取 owner `26jZd97NcGnfszA9UuPydpeHmshGhiYurg8LuMiYBUbc`、fee payer `DAmvTYsraoup88EJvs3KK3gFYfofULevXVGjz2wXM5gS`（devnet SOL 1.0）、
受取 ATA `MUbNoZ9cjg2vtwEJxbnChk315fhj1daMYEumWKDCR4S`（owner が devnet で作成、signature `3M1VCrCwHV43ATzimfzMZYApE5WL3xEz3YtWuwxedVzgo5gPp6Gk7S2TQBjHxRPAV7YvVuHwvGCmUSLDwLVgD4qm`。`getAccountInfo`（finalized）で owner・mint・Token program・`initialized` を確認）。
**AC-PD3**: 公開 URL の未払い GET を 2 回（0.59 秒・0.67 秒）: どちらも 402、`cache-control: no-store`、`content-type: application/json`、`WWW-Authenticate` は `method="solana"`・`intent="charge"`・`realm="subetha-provider-mpp-sol"`、
`request = { amount: "10000", currency: <devnet USDC>, recipient: 26jZd9…, methodDetails: { decimals: 6, feePayer: true, feePayerKey: DAmvTY…, network: "devnet", tokenProgram: Tokenkeg… } }`（`externalId`・`opaque` 無し）、`expires` は約 300 秒、2 回で変わるのは `id` と `expires` だけ。
Router の候補の検査（`checkMppSolanaChallenge` に本番の運用者の集合 = Solana の受取 owner・送信鍵とその ATA・x402 Provider の受取先とその ATA）を手元で掛けて**候補**、ATA の不等式も通る。別のパス・HEAD は 404。
この PR で `UPSTREAM_SOL_MPP` を定数に入れた（`solanaMpp.outbound` は `false` のままなので公開の経路は変わらない）。**残る owner の作業**: ホストの env に `SUBETHA_SOLANA_MPP_PROVIDER_PAYTO=26jZd97NcGnfszA9UuPydpeHmshGhiYurg8LuMiYBUbc` を足す（G-2″ の配備の前）。

**G-2″ の記録（2026-10-08 14:55Z。owner の決定「進めてください」）**: owner がホストの env に `SUBETHA_SOLANA_MPP_PROVIDER_PAYTO` を足した（名前だけ確認）。main `c73936d`（PR #111 まで。`UPSTREAM_SOL_MPP` あり、`solanaMpp` は両方 `false`）の
イメージ `b-c73936d` を手元（arm64）で build し `docker save`/`load`（14 層の内容ハッシュ一致）。`swap-image.sh` で入れ替え: 14:55:46Z 開始、14:55:56Z 終了、exit 0、journal の先頭 102,693 バイトは不変、`subetha-egress check` 合格、
公開の `/healthz` ok、子の listening 行あり、`could not start` 0 行。rollback は `subetha-router-prev-20261008T145546Z`（`b-24bae1a`）。確かめたこと: コンテナは healthy、公開 MCP の一覧は **route 6・プロファイル 10 のまま**（`solmpp` の route・プロファイル無し）、
子プロセスの env は `SUBETHA_RAILS_ACTIVATION=arc-in,arc-out,solana-in,solana-out`（`solana-mpp-*` の語は無い）で、**`SUBETHA_SOLANA_MPP_PROVIDER_PAYTO` は子に渡っていない**（無効なので読まれない。`/proc/<pid>/environ` の名前だけを見た）。次は G-3″。

**G-3″ の 1 回目（2026-10-08 15:01Z〜15:07Z。owner の決定「進めてください」）**: 公開の Router を止め、受け入れ用の起動（`b-c73936d`、`--rails` 6 語。起動 11 秒、一覧は route 10・プロファイル 18）で購入。
受信 S-5 の 3 件は **delivered**（credential は `tools/sign-run.ts` = `npm run sign` の本体で作成。payer の Solana 取引は 3 件とも devnet で finalized）: 静的 `md-x402-eth-snapshot-solmpp` 5.0 秒（受信 signature `AacEzU…`、送信 Base tx `0x29e7…`）、
動的 `dyn-solmpp-to-x402`（Provider A）6.8 秒（`5WSoXD…` → `0x65d8…`）、動的 `dyn-solmpp-to-mpp`（Provider B）6.8 秒（`bTghQw…` → Tempo `0xe5ea…`）。
送信 S-6 の 1 件目 `md-solmpp-eth-snapshot` は **`unknown`（`destination_pay_unknown`）**: 受信の Base の支払い（`0x09d3…`）は settle、Provider D は 402（領収なし）を返し、送信レグの資金は動いていない。
原因は 2 つ（どちらも Router・Provider のコードの検証では見えなかった本番の差）: (1) Provider D の Worker から公開 devnet RPC への要求が遮断されていた（`docs/provider-mpp-solana-workers.md` §7 U-P3。owner が Alchemy の RPC を secret に入れて解決）、
(2) RPC が答えると pay-kit の 402 は **`recentBlockhash` の hint を 402 ごとに新しく**入れ、Router の `terms` がそれを含んでいたため購入時の読み直しが一致せず `destination_offer_changed`（not_sent）になる（設計 §13。Router の修正 PR の番号はこの下の記録）。
公開の停止は約 6 分（15:01:00Z〜15:06:57Z）。固定した commit・イメージに対して 1 度、の規則どおり、修正を含むイメージで G-2″ から繰り返した（下）。Router の修正は PR #113（Codex APPROVE、Linux 2017 pass、workerd の受け入れ 8/8）。

**G-2″ の 2 回目（2026-10-08 15:23Z）**: main `8c36c82`（PR #113 まで。`solanaMpp` は両方 `false` のまま）のイメージ `b-8c36c82`（手元で build、14 層の内容ハッシュ一致）を `swap-image.sh` で入れ替え: 15:23:37Z 開始、15:23:47Z 終了、exit 0、
journal の先頭不変、`subetha-egress check` 合格、公開 `/healthz` ok、子の listening 行あり、`could not start` 0 行。rollback は `subetha-router-prev-20261008T152337Z`（`b-c73936d`）。コンテナは healthy、公開の一覧は route 6・プロファイル 10 のまま、
子の env は `arc-in,arc-out,solana-in,solana-out` で `SUBETHA_SOLANA_MPP_PROVIDER_PAYTO` は渡っていない。

**G-3″ の 2 回目（2026-10-08 15:25Z〜15:27Z。owner の決定「進めてください」）— AC-17 を満たした**: 公開の Router を止め、受け入れ用の起動（`b-8c36c82`、`--rails` 6 語。起動 11 秒、一覧は route 10・プロファイル 18）で **6 件すべて delivered**。
credential は受信 3 件・送信 3 件とも `tools/sign-run.ts`（= `npm run sign` の本体）で作成（MPP Solana は全署名だけ、Tempo MPP は送金、Base x402 は署名だけ）:

| # | 行 | 経路 | 受信の tx | Router → Provider の tx | 所要 |
|---|---|---|---|---|---|
| 1 | I-1 静的 | `md-x402-eth-snapshot-solmpp`（Solana USDC/MPP 10,000 → Provider A/x402） | Solana `3BWahhq…`（finalized、slot 508861249、受取 ATA へ 10,000） | Base `0xb37a00…` | 4.7 秒 |
| 2 | I-1 動的 | `dyn-solmpp-to-x402`（11,000 → Provider A の URL） | Solana `59ZL3tk…`（finalized） | Base `0xd550e7…` | 4.6 秒 |
| 3 | I-3 動的 | `dyn-solmpp-to-mpp`（11,000 → Provider B の URL） | Solana `4Dz35xx…`（finalized） | Tempo `0x784374…` | 5.1 秒 |
| 4 | O-7 静的 | `md-solmpp-eth-snapshot`（Base USDC 10,000 → Provider D/MPP） | Base `0x7c7734…` | Solana `5Ghsrjy…`（finalized、slot 508861361、Provider D の ATA へ 10,000。領収の `reference` と一致） | 8.3 秒 |
| 5 | O-7 動的 | `dyn-x402-to-solmpp`（11,000 → Provider D の URL） | Base `0xf4ef06…` | Solana `4xWce26…`（finalized） | 4.8 秒 |
| 6 | O-9 動的 | `dyn-mpp-to-solmpp`（Tempo pathUSD 11,000 → Provider D の URL） | Tempo `0x1f5d8d…` | Solana `2xNuA9h…`（finalized） | 4.2 秒 |

証拠: 6 件の Solana の取引は `getSignatureStatuses(searchTransactionHistory)` で **finalized・err なし**、`getTransaction` の `transferChecked` は額・mint・宛先 ATA が設定どおり。ATA の増分: Router の受取 ATA `Hnuscu…` 0 → **0.03** USDC（受信 3 件）、Provider D の受取 ATA `MUbNo…` 0 → **0.03**（送信 3 件）、Router の送信 ATA `2mpw…` 19.97 → **19.94**。
Provider の本文は 6 件とも契約の形（Provider D は `payment.protocol: "mpp"`）。`proof.upstreamReceipt: "claimed"`・`onChainFinality: "not_checked"`。`status` の再読取は 6 件とも purchase と同じ、**受け入れ用の Router を再起動した後も同じ**（journal の復元）。
U-13: Provider D の確定待ちを含む送信の所要は 4.2〜8.3 秒（45 秒の内側。pay-kit の 30 秒の確定待ちは一度も尽きていない）。公開の停止は約 2.5 分（15:25:06Z〜15:27:32Z）。終了後は公開の Router を戻し、`/healthz`・`subetha-egress check`・公開の一覧（route 6・プロファイル 10）を確認。
`wrangler tail` を owner が流していたので Provider D の 3 件の受け付けは Worker の log でも見えた。**次は G-4″（owner の判断）**。

**rollback**: 定数を `false` に戻してイメージを作り直す（§2c と同じ。env は残してよい——無効なら読まれない）。

**有効にした後に見るもの**（§2c の注と同じく、hosted の入口は Router の process の stderr を転送しない）: 受信の `transaction` 型で Router が送出した後に確定を観測できなかった purchase は
journal に `unknown`（`source_settle_unknown`）、**verify の後**に期限・予算で止まった `signature` 型（資金は動いている）は `unknown`（`source_paid_unsettled`）で残る。
どちらも Router は再送しない。呼び出し側には「`rejected` も `unknown` も未送金の証明ではない」と案内してある（CLAUDE.md）。診断（`solana mpp diagnostic …`）は受け入れ用の起動でだけ読める。

**G-4″ の記録（2026-10-08 15:42Z。owner の決定「両方進めていただきたいです」= 両方向を有効）**: main `29ae9da`（PR #115: `RAILS_ACTIVATION.solanaMpp = { inbound: true, outbound: true }`）のイメージ `b-29ae9da`
（手元で build、14 層の内容ハッシュ一致）を `swap-image.sh` で入れ替え: 15:42:18Z 開始、15:42:28Z 終了、exit 0、journal は旧の接頭辞のまま、egress ok、公開の `/healthz` ok、子の listening 行あり。
rollback は `subetha-router-prev-20261008T154218Z`（`b-8c36c82`）。子の env は `SUBETHA_RAILS_ACTIVATION` が 6 語（`solana-mpp-in,solana-mpp-out` を含む）、受取 owner の env は子に渡っていない（名前だけ見た）。

**AC-18（15:43Z〜15:49Z。公開 MCP を HTTPS で呼ぶ。支払わない）**: 一覧は **route 10・プロファイル 18**（`solmpp` の route 4・プロファイル 8 を含む）。新しい 12 組に 1 回ずつ quote（`requestId` は組ごとに新規）:
- 静的 4 本は ok。Solana MPP 受信の 2 本（`md-x402-eth-snapshot-solmpp`・`md-mpp-eth-snapshot-solmpp`）は `solana/charge` の challenge（`feePayer: false`・devnet・token program・`externalId`）付きで `fundsMoveOnCredential: true`、
  Base x402 の `md-solmpp-eth-snapshot` は `false`、Tempo MPP の `md-solmpp-eth-snapshot-mpp` は `tempo/charge` で `true`。宛先は表のとおり（10,000、桁 6）。
- 動的 8 組のうち 6 組は ok: `dyn-solmpp-to-x402`・`dyn-solmpp-to-mpp`（`pricing.maxFee` 158、見積りの時刻あり）・`dyn-solmpp-to-arc`、`dyn-x402-to-solmpp`・`dyn-mpp-to-solmpp`・`dyn-arc-to-solmpp`
  （上流 10,000 + 手数料 1,000 = 11,000、`destinationPayTo` は各 Provider の受取、`*-to-solmpp` に `maxFee` は無い、`disclosures` は MPP 受信のものだけ `fundsMoveOnCredential: true`）。
- **2 組は `quote_failed`**（各 3 回、再現する）: `dyn-solmpp-to-sol`（I-4）と `dyn-sol-to-solmpp`（O-10）。対照の `dyn-x402-to-sol` と `dyn-arc-to-solmpp` は同じ時刻に ok。
- 補足: 動的の quote は呼び出し元ごとに **3 件/分**（`quotesPerMinutePerSource`）で、12 組を一度に出すと残りは `rate_limited`（仕様どおり。組を分けて再実行した）。

**原因**（手元の受け入れ用の起動で再現し、理由は `per_purchase_limit`）: 動的予算の区分 `(network, asset)` は 1 件の予約を**両レグの合算**で見る（要件 FR-43、`src/core/dynamic.ts` の `perPurchaseLimitOf`）。
この 2 組だけは源（上流 10,000 + 手数料 1,000 = 11,000）と宛先（10,000）が**同じ Solana USDC の区分**に落ちて 21,000 になり、本番の生成（`tools/remote-mcp-config.ts`）の動的の 1 件の上限 20,000 を超えていた。
wire の行列は同じ合算を 21,000 の**試験用の設定**で証明していた（`tests/wire/multirail-integration.test.ts` の I-4・O-10 の行）が、本番の設定の生成にはその組の上限を見る行が無かった。
G-3″ はこの 2 組を購入していない（要件 AC-17 の選択は受信 I-3、送信 O-9）。hosted の入口は `quote_failed` の `reason` を返さないので、再現は手元で行った。
**修正**（この変更）: Solana USDC の**動的**の区分だけ 1 件の上限を 21,000（= 10,000 + 1,000 + 10,000。他の区分と静的の予算は変えない）。単体試験は本番の 18 プロファイルすべてで上限額の quote の予約が区分に収まること（Tempo 宛の MPP は gas の cap = 規則の手数料の前提。上流 10,000 のとき cap > 10,000 は Tempo の区分で `per_purchase_limit`）、
両レグ同じ区分の 2 組は 21,000 ちょうどで通り、上流が 1 base unit 増えると両レグで 2 増えて `perPurchaseLimitOf` が `per_purchase_limit` を返すことを見る（quote の全体では上流 10,001 は先に `no_matching_offer` で止まる。試験は予約の検査を直接呼ぶ）。配備（G-2″ からのやり直し = イメージの入れ替え）と、残り 2 組の quote の記録は下に足す。

**G-4″ の 2 回目（2026-10-08 16:06Z。PR #116 の修正を含む）— AC-18 を満たした**: main `3606fb6`（PR #116: Solana USDC の動的の区分の 1 件の上限 21,000。Codex `gpt-6-astra` APPROVE WITH CHANGES（文書の訂正のみ、反映済み）、Linux 2019 pass）のイメージ
`b-3606fb6`（手元で build、14 層の内容ハッシュ一致）を `swap-image.sh` で入れ替え: 16:06:31Z 開始、16:06:41Z 終了、exit 0、journal は旧の接頭辞のまま、egress ok、公開の `/healthz` ok、子の listening 行あり、`could not start` 0 行。
rollback は `subetha-router-prev-20261008T160631Z`（`b-29ae9da`）。コンテナは healthy、子の env は `SUBETHA_RAILS_ACTIVATION` が 6 語、受取 owner の env は子に渡っていない（名前だけ見た）。
AC-18 の続き（16:07Z）: 一覧は route 10・プロファイル 18 のまま。残っていた 2 組の quote が ok: `dyn-solmpp-to-sol`（Solana USDC/MPP 11,000 → Solana の x402 Provider の URL、`destinationPayTo` はその受取、`fundsMoveOnCredential: true`）と
`dyn-sol-to-solmpp`（Solana USDC/x402 11,000（`feePayer`・`memo` 付き）→ Provider D の URL、`destinationPayTo` は Provider D の受取、`fundsMoveOnCredential: false`）。これで **12 組すべてに 1 回の quote**（支払わない）。
**MG（G-1″〜G-4″）はこれで完了**。公開の停止は 2 回の入れ替えで各約 10 秒。

### 2e. 残っていた動的 6 組の実決済（G-5、2026-10-08 17:41Z〜17:52Z。**公開の Router `b-3606fb6` の hosted MCP を HTTPS で呼んだ。公開は止めていない**）

AC-18 まで quote だけだった動的 6 組（`dyn-arc-to-x402`・`dyn-sol-to-mpp`・`dyn-solmpp-to-arc`・`dyn-solmpp-to-sol`・`dyn-arc-to-solmpp`・`dyn-sol-to-solmpp`）を、owner の承認（2026-10-08。6 件、各 11,000 base units
= 上流 10,000 ＋ Router 手数料 1,000、総額の上限 110,000、x402 受信は資金が動かずに失敗したときだけ新しい quote で 1 回まで再試行、MPP 受信は再試行しない、使い捨て鍵 2 本の利用）のもと、
`subetha_router_quote_url` → credential（`tools/sign-run.ts` = `npm run sign` の本体。鍵は手元）→ `subetha_router_purchase` → `subetha_router_status` を 1 件ずつ流した。payer は使い捨て: Arc testnet USDC は `0xfCea8a897Af225BD00cf815Bf41966CA6Bf60bF1`
（§2c の G-3 と同じ鍵）、Solana devnet USDC／SOL は `HTazrCcGEzWPKSKLFtbzszPJYTrFdD6xFHN4rLbwQng5`（ATA `6MycWeoQv6kaLCKa4VwAP35tBhzZsFSBKJWH9heAnL6y`。G-3・G-3″ と同じ鍵）。quote は 1 件ごとに新しい `requestId`（`g5-<label>-<UTC>`）で取り、
driver（私的な `.claude_workflow/local/g5-purchase.ts`）が額 ≤ 11,000・profile・network・scheme・両レグの受取先を承認した表と照合してから鍵に触れる。上流は運用者の Provider（A・B・Arc Worker・Solana Worker・D）の公開 URL。

| # | profile（受信 → 送信） | 結果 | 受信の tx（payer → Router の受取） | Router → Provider の tx | 所要 |
|---|---|---|---|---|---|
| 1 | `dyn-arc-to-x402`（Arc USDC/x402 → Provider A/Base x402）**1 回目** | **`paid_data_unavailable`**（`destination_rejected`） | Arc `0x2f1042…4b83`（block 66172881、`success`、11,000 → `0xAF42…`） | **無し**（attempt 1、領収なし。Provider A の残高は不変） | 9.7 秒 |
| 1b | 同上、**再試行**（owner の承認、新しい quote、`wrangler tail` を流しながら） | delivered | Arc `0xf6f83b…3851`（block 66174073、`success`） | Base `0xf59336…2693`（block 47856819、`success`、10,000 → `0x9014…`、送出は x402.org の facilitator `0xd407…`） | 6.6 秒 |
| 2 | `dyn-sol-to-mpp`（Solana USDC/x402 → Provider B/Tempo MPP） | delivered | Solana `tnJxCo…mzCV`（slot 508896497、finalized、11,000 → Router の ATA `7pjZ…`、fee payer は facilitator `CKPK…`、memo = quoteId） | Tempo `0x7878c5…9ca3`（block 38738512、`success`、10,000 → `0x9014…`。チェーン手数料 29 ≤ cap 158） | 4.7 秒 |
| 3 | `dyn-solmpp-to-arc`（Solana USDC/MPP → Arc Worker/x402） | delivered | Solana `4o2XUt…MRCq`（slot 508896822、finalized、fee payer は payer、手数料 5,001 lamports、memo = challenge の `externalId`） | Arc `0xe2ceeb…dc72`（block 66173495、`success`、10,000 → `0x719e…`） | 7.8 秒 |
| 4 | `dyn-solmpp-to-sol`（Solana USDC/MPP → Solana Worker/x402） | delivered | Solana `67BuiB…y6Db`（slot 508896984、finalized、11,000 → `7pjZ…`） | Solana `qFLeTp…9qHG`（slot 508897000、finalized、**別の取引**: Router の ATA `2mpw…` → Worker の ATA `Hnuscu…` 10,000、fee payer は facilitator、memo `subetha:<paymentId>`） | 5.6 秒 |
| 5 | `dyn-arc-to-solmpp`（Arc USDC/x402 → Provider D/Solana MPP） | delivered | Arc `0xc8ba2f…ec23`（block 66173647、`success`） | Solana `qJesBo…6G1`（slot 508897184、finalized、`2mpw…` → Provider D の ATA `MUbNo…` 10,000、fee payer は D の `DAmvTY…`） | 8.9 秒 |
| 6 | `dyn-sol-to-solmpp`（Solana USDC/x402 → Provider D/Solana MPP） | delivered | Solana `5ejVE4…ZoxB`（slot 508897289、finalized、fee payer は facilitator、memo = quoteId） | Solana `29vSAB…mXDx`（slot 508897305、finalized、**別の取引**、`2mpw…` → `MUbNo…` 10,000） | 6.9 秒 |

**証拠**（すべて `.claude_workflow/local/` の ignored なファイル。鍵と `ownerKey` は別 file で、記録には入れていない）: purchase と status の応答 `g5-<label>.json`、チェーンの読取 `g5-<label>-chain.json`
（`g5-verify.ts`。公開 RPC `sepolia.base.org`・`rpc.testnet.arc.io`・`rpc.moderato.tempo.xyz`・`api.devnet.solana.com` で receipt／`getSignatureStatuses(searchTransactionHistory)`＋`getTransaction` を読み、
Transfer／`transferChecked` の送り手・受取・額・mint を上の表のとおり確認。Router の申告（journal の projection）とは独立）、残高 `g5-balances-{before,after,after2}.json`、status の再読取 `g5-status-reread.json`、承認の依頼 `g5-approval-request.md`。

- **残高の差分**（17:38:58Z → 17:52:41Z、7 件分）: Arc payer −33,000（3 件）、Router の Arc 受取 `0xAF42…` +33,000、Router の Arc 送信 `0x5d78…` −10,000、Arc Worker `0x719e…` +10,000、Provider A（Base）+10,000（1b だけ。1 回目は +0）、
  Router の Base 送信 −10,000、Provider B（Tempo）+10,000、Solana payer −44,000（4 件）と −10,002 lamports（MPP 受信 2 件の手数料）、Router の Solana 受取 ATA +44,000、Router の Solana 送信 ATA −30,000（3 件）、Solana Worker の ATA +10,000、Provider D の ATA +20,000。
- **journal**（本番ホストの `journal.ndjson` を SSH で読取のみ。seq 140〜177）: delivered の 6 件は `created → source_pending → source_settled(txRef) → destination_pending(attempt 1) → delivered(txRef)`、1 回目の #1 は `created → source_pending → source_settled(txRef) → destination_pending(attempt 1) → dest_failed(rejected, destination_rejected)`。
  Solana 宛の送信 3 件（#4 は x402、#5・#6 は MPP）は `destination_pending` の後に `destination_message_reserved` を挟む。txRef は status の projection と一致。
- **再取得**: 保存した `paymentId`＋`ownerKey` で `subetha_router_status` を読み直すと 7 件とも purchase 時の projection と同じ（status・両レグの txRef）。`ownerKey` 無しは `found: false`（404）。
- **Provider 側**: 各 Worker の `wrangler tail`（読取のみ）で、Router（egress `<egress IP>`）からの 402 の読取と `payment-signature`／`Authorization` 付きの有料要求 200 を #1b・#3〜#6 で確認（#2 は tail の接続前で 402 の 2 件だけ）。
- 本文は delivered の 6 件とも契約の 6 鍵（`providerId`・`market`・`dataSource`・`payment`・`fetchedAt`・`data`）。1 回目の #1 に本文は無い（`paid_data_unavailable`）。`proof` は `upstreamReceipt: "claimed"`・`onChainFinality: "not_checked"` のまま（Router は確定を確かめない。上の finalized／`success` はこの記録のための独立の読取）。
- **#1 の 1 回目の失敗**: 受信の Arc の settle は成立（11,000 は Router の受取先に入り、開示どおり返金しない）。送信の attempt 1 で Provider A が 2.1 秒で領収なしの応答を返し、Router は `rejected` で止めて再署名しなかった
  （`src/adapters/outbound/x402-dynamic.ts`: 領収が無く、2xx でも 5xx でもない応答は `rejected`。**実際の状態コードは記録されない**）。Router の送信の authorization はチェーンに出ていない（Provider A の残高 +0）。その 40 秒前には同じ profile の quote が 1 回 `quote_failed`（直後の再 quote は ok）。
  **原因は未特定**: hosted の入口は上流の状態コードも理由も返さず journal にも無い。Provider A は Cloudflare Workers（observability 有効）なので、owner は dashboard の Workers Logs で 17:41:58Z〜17:42:01Z の要求を読める（この記録ではそこまで読んでいない）。
  10 分後の再試行（1b）は同じコード・同じ設定で delivered。`b-3606fb6` の Base x402 送信は 1 回目の #1 が初回だった。
- **quote の rate limit**（呼び出し元ごとに 3 件/分）: 承認用の dry-run の quote 6 件は 3 件ずつ 2 回に分けた。dry-run の quote（支払わない）は 10 分で期限切れ。
- 動かしていないもの: Router の再デプロイ・停止、faucet、mainnet。これで **公開中の 18 組すべてに hosted Router での実購入の記録がある**（`docs/public-brief-2026-10-08.md` §3）。


### journal を残す（`-v` は必須）

R4（`subetha_router_status`）は**保存 → 再オープン**を謳っている。journal が消えると
**過去の paymentId が 404 になり、その主張が成立しない**。

**`-v` を使うなら、先にディレクトリを作って `chown` すること。順序が逆だと起動しない。**

```sh
sudo mkdir -p /var/lib/subetha-router
sudo chown 10001:10001 /var/lib/subetha-router   # コンテナの非 root uid
ls -ld /var/lib/subetha-router                   # 10001 10001 になっていること
```

**`chown` を飛ばすと Docker が root 所有で自動作成し、コンテナ内の uid 10001 が
journal を書けずに落ちる**（`/healthz` が無応答になる。実際に踏んだ）。
その場合は `chown` してから `docker restart` すれば復旧する。

`-v` を付けずに起動すると、**コンテナを作り直した時点で全記録が消える**。
（以前は起動側が `mkdtemp` で毎回別ディレクトリを作っていたため、
`-v` の有無に関係なく**プロセス再起動だけで消えていた**。これは修正済み。）

**承認期限と offer 期限は短いほうが効く**（`min(approvalTtlMs, offerExpiry)`）。
片方だけ伸ばしても実効期限は変わらない。人間が承認を挟む運用では、
読み上げや確認で数分かかるため**5 分では承認前に失効する**（実測）。既定はどちらも 600 秒。

### Tempo の RPC を認証付きにする（推奨）

Router は送金の前に chainId / nonce / 見積りをチェーンから読む。公開エンドポイント
（`rpc.moderato.tempo.xyz`）を Cloudflare のような共有 egress IP から叩くと
**レート制限に当たりやすく**、送信レグが不安定になる。

```sh
  -e SUBETHA_TEMPO_RPC_URL=https://<network>.g.alchemy.com/v2/<key> \
```

**URL 自体が資格情報**（パスに API キーを含む）。起動ログには
`tempo rpc: configured` / `public (...)` としか出さず、**URL は出力しない**。

未設定でも起動して動作する（既定の公開 RPC を使う）。

### MPP 受信（逆向きの経路）を公開する

既定は **x402 受信 → MPP 送信** の 1 経路だけ。
**MPP 受信 → x402 送信** も出すには、秘密を 1 本足すだけでよい
（x402 送信は既定で `SUBETHA_OUTBOUND_PRIVATE_KEY` を流用する）:

```sh
# 32 バイト以上の秘密を作る（署名鍵ではないが秘密。使い回さない）
openssl rand -hex 32
```

```sh
  -e SUBETHA_MPP_INBOUND_SECRET=<上で作った値> \
  -e SUBETHA_OUTBOUND_X402_KEY=0x<Base Sepolia USDC を持つ鍵> \
```

**片方だけでは経路は増えない**（起動ログにその旨が出て、既存経路だけで動き続ける）。
これは意図した挙動: 送信レグの資金が無い経路を公開すると、購入が受信レグの支払い後に
失敗し得るため、**最初から出さない**。

有効にすると route が 2 本になる:

| routeId | 受信 | 送信 |
|---|---|---|
| `md-mpp-eth-snapshot` | x402（Base Sepolia USDC） | MPP（Provider B） |
| `md-x402-eth-snapshot` | MPP（Tempo pathUSD） | x402（Provider A） |

**呼び出し側（審査員）の鍵はこのコンテナに渡さない。** 受信レグの署名は呼び出し側の手元で作られ、
サーバには**署名済みの credential だけ**が届く（`inbound payer: the caller's own key` と起動ログに出る）。

### journal が効いているか確かめる

起動しただけでは足りない。**決済を 1 回通してからファイルを見る。**

```sh
ls -la /var/lib/subetha-router/     # journal.ndjson にサイズがあること
wc -l /var/lib/subetha-router/journal.ndjson
```

`journal.ndjson` が 0 バイトのままなら、Router は別の場所に書いている。
`remote-XXXXXX` というディレクトリが増えるのは**正常**（config と証拠ログ用の
使い捨て領域で、journal はそこには置かない）。

最終確認は **`docker restart` してから同じ paymentId を R4 で読む**こと。
読めれば成立、404 なら経路がどこかで切れている。

### 2f. agent 用の payer（`@subetha/payer`）の gate（要件 `docs/agent-payer-requirements.md` §8、タスク `docs/agent-payer-tasks.md`）

**H-1 の配備（2026-10-08 19:54Z。owner の決定「入れ替えて良いです」）**: main `3b60355`（PR #126 = H-1 hosted MCP の改善、#129 = P-0、#131 = P-1a に加え、owner の別 session の #127・#128・#130 = Arc↔Solana の x402 の組を含む）のイメージ `b-3b60355`
（手元で build、layer の内容ハッシュ一致）を `swap-image.sh` で入れ替え: 19:54:06Z 開始、19:54:16Z 終了、exit 0、journal は旧の接頭辞のまま、egress ok、公開の `/healthz` ok、子の listening 行あり、`could not start` 0 行。
rollback は `subetha-router-prev-20261008T195406Z`（`b-d162524`）。コンテナは healthy。
公開の MCP を client から確認（読取だけ）: initialize の `instructions` 13 行（手順・資金が動く時点・never・回復の規則）、5 tool すべてに `outputSchema`、`subetha_router_purchase` に `_meta["anthropic/requiresUserInteraction"]: true`、
存在しない `paymentId` の `status` が `{ found: false, status: 404, reason: "not_found" }`。既存の tool 名・引数・出力の形は変わっていない（AC-A7 の公開側）。**G-A2 の前提の配備はこれ**（以後の Router の変更があれば記録を足す）。

**G-A1（2026-10-10）**: `@subetha/payer@0.1.0` を npm に公開（owner の `npm publish`。tarball は main `960562d` から build）。registry の integrity・shasum が手元の pack と一致、`_hasShrinkwrap: true`、registry からの install が shrinkwrap と一致。詳細は `docs/agent-payer-tasks.md` の G-A1。P-4a の手動 5 例と owner の native `daemon --check` も同日に合格（同書 P-4a）。

**G-A2（2026-10-10）**: 公開版の payer から hosted Router（`b-3b60355`）へ実購入 1 件（`delivered`、Base Sepolia と Tempo の両レグとも receipt `status: 1` で finalized）、Cancel 2 件（署名なし・資金移動なし）。途中で見つかった shim の表示の不具合を 0.1.1 で修正・公開。詳細・事故（合言葉と passphrase の同一）・後続の修正は `docs/agent-payer-tasks.md` の G-A2 の記録。

**F-c の配備（2026-10-10 05:20Z。owner の決定「解決してしまいたいので、2で進めましょう」= 手元の Colima を作り直して build・配備）**: 手元の Colima は VM のディスクの I/O エラー（host の空きが 99% 使用）で壊れていたため、owner の同意で VM を削除して同じ設定（4 CPU・8 GiB・40 GiB・vz・virtiofs・docker）で作り直した（9 月の復旧用の控え `recovery-run312-20260917` は残した）。main `a89a979`（PR #152 = 静的 route の宛先の桁を本番の読み込みの経路で埋める）のイメージ `b-a89a979` を手元で `linux/arm64` に build し、host で load して layer の一致を確認、`swap-image.sh` で入れ替え: exit 0、journal の接頭辞は不変、egress ok、公開の `/healthz` ok、子の listening 行あり、`could not start` 0 行、healthy。rollback は `subetha-router-prev-20261010T052006Z`（`b-3b60355`）。それより古い停止中の rollback 2 つは既定の規則で削除。公開の `subetha_router_quote`（`md-mpp-eth-snapshot`、購入なし）の `quote.destination.decimals` が `6`。承認対象の `subject` の形は不変（0.1.x の payer と互換）。

### 2g. EVM testnet 3 つ（Robinhood Chain testnet USDG・Arbitrum Sepolia USDC・HyperEVM testnet USDC）の x402 — **本番で両方向が有効（2026-10-14 19:56Z の G-4 から。`b-10dd795`。下の記録）**

要件 `docs/evm-testnets-hosted-requirements.md`（v2.1 + Q-4）、設計 `docs/evm-testnets-hosted-design.md`（v2.1）。36 の組は動的プロファイル `dyn-<src>-to-<dst>` だけ（静的 route は足さない）。
新 3 チェーンには公開の facilitator が無いので、**自前の facilitator（`tools/evm-facilitator.ts`）が Router のコンテナの中の 2 つ目の子** として動く（入口 `tools/remote-mcp.ts` が、有効化のどれかが `true` のときだけ Router の子より先に起動する）。

- **Router → facilitator**: コンテナの中の loopback（`http://127.0.0.1:8611/<token>`）。例外は facilitator の origin の完全一致だけで、受信の transport（静的・動的）にだけ効く。動的上流（呼び出し側の URL）は今どおり loopback 不可。
- **Provider（Worker）→ facilitator**: `https://router.subethalabs.com/evm-facilitator/<token>/…` を Caddy が host の `127.0.0.1:8611`（コンテナの publish）へ流す。
- **gas 鍵**（E-FAC-H）は facilitator の子の env にだけ渡る（Router の子には URL だけ）。journal と lock は公開・受け入れで共通の `/app/runtime/evm-facilitator/{journal.ndjson,facilitator.lock}`（`flock`。2 つ目の facilitator は起動しない）。
- **gas の上限** は最初の起動で env の値を journal の `gas_cap_init` に書き、以後 env を変えると起動しない。補充は facilitator を止めて `raise-cap`（下）。公開の受信で第三者が使っても、上限で止まる（Q-4）。

**env（`/etc/subetha-router.env` に足す。値は出さない）**

| 名前 | 中身 |
|---|---|
| `SUBETHA_EVM_FACILITATOR_KEY` | E-FAC-H の鍵（`0x09688ae64Dbb0B360de070D294c8d3d313790480`） |
| `SUBETHA_EVM_FACILITATOR_TOKEN` | 32 バイトの乱数（base64url）。Worker の secret の URL にも入る |
| `SUBETHA_EVM_FACILITATOR_GAS_CAP_46630` | `2500000000000000`（0.0025 ETH。入金 0.005 の半分） |
| `SUBETHA_EVM_FACILITATOR_GAS_CAP_421614` | `12500000000000000`（0.0125 ETH。入金 0.025 の半分） |
| `SUBETHA_EVM_FACILITATOR_GAS_CAP_998` | `250000000000000000`（0.25 HYPE。入金 0.5 の半分） |
| `SUBETHA_EVM_PROVIDER_PAYTO` | E-PROV `0xf8243d93F339807CA9846Aa31155A2B2262D08db`（facilitator の allowlist。Router の受取先は `SUBETHA_ROUTER_RECEIVER`） |
| `SUBETHA_EVM_FACILITATOR_LOG` | `/app/runtime/evm-facilitator/log.ndjson`（無ければ stderr に出て入口がメモリに貯める） |
| `SUBETHA_EVM_FACILITATOR_RPC_<chainId>` | 任意（既定は公開 RPC） |
| （足さない） | 新 3 の送信は Arc と同じ x402 の送信鍵（D-11）。入口が `SUBETHA_OUTBOUND_X402_KEY ?? SUBETHA_OUTBOUND_PRIVATE_KEY` を子に渡す（`tools/remote-mcp.ts`）。本番は後者で、アドレス `0x5d78CBD6fFA81a5dBe435ccfC79271a0F6a42274`。新 3 の USDG・USDC をここに入れる（G-1） |

**Caddy（`/etc/caddy/Caddyfile`。path に token が入るので、access log は付けず、エラーログからも要求の URI を消す）**

```
{
	log default {
		format filter {
			wrap json
			fields {
				request>uri delete
				request>headers>Referer delete
			}
		}
	}
}

router.subethalabs.com {
    handle_path /evm-facilitator/* {
        reverse_proxy 127.0.0.1:8611 {
            header_up Host 127.0.0.1:8611
            header_up -Origin
        }
    }
    reverse_proxy 127.0.0.1:8787
}
```

手元の Caddy 2.11.4（本番と同じ版）で確かめた（2026-10-14）: `/evm-facilitator/<token>/supported` は接頭辞を外して `/<token>/supported` で 8611 に、`Host` は `127.0.0.1:8611`、`Origin` は落ちる。`/mcp` は今どおり 8787（`Host`・`Origin` はそのまま）。
**facilitator が止まっているとき**（8611 に何も無い）Caddy は 502 を返し、`http.log.error` に要求を記録する。上の `log default` の filter が無いと、その行の `request.uri` に token が出る（実測: 1 行）。filter を入れると token は 0 行（502 の connection refused と応答待ちの切れの 2 つで確かめた。Codex の docs review #1）。

**G-2（無効のまま配備）**: main のイメージ（`RAILS_ACTIVATION.evm` 全部 `false`）を `swap-image.sh` で入れ替える（`-p 127.0.0.1:8611:8611` が足された。無効の間は何も listen しない）。Caddyfile を上のとおりにする（読み込みは次の行の手順）。
Caddyfile は検証してから読み込む: `sudo caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && sudo caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile`（引数無しの `caddy reload` は今のディレクトリの Caddyfile を読む）。
確認: 公開の一覧が入れ替え前と同じ（route 10・プロファイル 20）、`/healthz`、`subetha-egress check`、`curl -s -o /dev/null -w '%{http_code}' https://router.subethalabs.com/evm-facilitator/x/supported` が 502（後ろに何も無い）。

**G-3（本番の env での受け入れ。資金が動く。testnet の支出は owner の承認済み 2026-10-13）**: §2c と同じ排他の引き継ぎ（進行中の購入が無いときに公開を止め、同じイメージ・同じ network・同じボリュームで受け入れのコンテナを単独で動かす）。違いは:
- §2c の例は env を 1 つずつ `-e` で渡しているが、ここでは **本番の env ファイルをそのまま読ませる**（facilitator の鍵・token・上限・`SUBETHA_EVM_PROVIDER_PAYTO` が要る。値をコマンドに書かない）:
  ```sh
  sudo docker stop subetha-router
  sudo docker run -it --rm --name subetha-router-acceptance \
    --network subetha-router-net -p 127.0.0.1:8788:8788 -p 127.0.0.1:8611:8611 \
    -v /var/lib/subetha-router:/app/runtime --env-file /etc/subetha-router.env \
    -e SUBETHA_ACCEPTANCE_PORT=8788 -e SUBETHA_ACCEPTANCE_BIND=0.0.0.0 \
    -e SUBETHA_ACCEPTANCE_JOURNAL_PATH=runtime/acceptance/evm-journal.ndjson \
    subetha-router:<公開と同じ tag> node --import tsx tools/rails-acceptance-run.ts \
    --rails arc-in,arc-out,solana-in,solana-out,solana-mpp-in,solana-mpp-out,rh-in,rh-out,arbsep-in,arbsep-out,hyperevm-in,hyperevm-out
  # 終わったら Ctrl-C（入口が facilitator と Router の子を止めて終わる）→ sudo docker start subetha-router
  ```
  facilitator の journal と lock は公開と同じ `/app/runtime/evm-facilitator/`（公開を止めているので lock は空いている。動いていれば受け入れの facilitator は起動しない）。Router の journal は受け入れの別のパス（§2c と同じ）。
- 受け入れの間に Provider 3 つを配備する（facilitator が公開の path で届いてから）:
  ```sh
  cd providers/x402-workers
  for c in rh arbsep hyperevm; do
    npx wrangler secret put FACILITATOR_URL --env $c   # 値 https://router.subethalabs.com/evm-facilitator/<token>
    npx wrangler deploy --env $c
  done
  ```
  未払いの `GET https://provider-x402-<c>.subethalabs.com/v1/eth/snapshot` が 402 と正しい offer（network・資産・domain・`payTo` = E-PROV・10,000）を返すこと。
- driver（手元の Mac で。`ssh -L 8788:127.0.0.1:8788 subetha-router-new` を張っておく）。subcommand が先、`--hosted` で行列の hosted 動的モード:
  ```sh
  # env（値は出さない。鍵は手元の使い捨てだけ。本番の秘密鍵は写さない）:
  #   SUBETHA_HOSTED_MCP_URL=http://127.0.0.1:8788/mcp SUBETHA_HOSTED_MCP_ALLOW_LOOPBACK=1 SUBETHA_HOSTED_LABEL=g3
  #   支払い手: SUBETHA_PAYER_ADDRESS / SUBETHA_PAYER_PRIVATE_KEY（EVM・Tempo）、SUBETHA_PAYER_SOLANA_ADDRESS / SOLANA_PAYER_PRIVATE_KEY
  #   hosted Router の公開アドレス（鍵ではなくアドレスで渡す）: SUBETHA_ROUTER_RECEIVER、SUBETHA_ROUTER_OUTBOUND_ADDRESS（x402 送信 0x5d78…2274）、
  #     SUBETHA_ROUTER_MPP_OUTBOUND_ADDRESS（Tempo 送信）、SUBETHA_ARC_RECEIVER_ADDRESS、SUBETHA_SOLANA_RECEIVER、SUBETHA_SOLANA_OUTBOUND_ADDRESS
  #   Provider の受取先: SUBETHA_EVM_PROVIDER_PAYTO、SUBETHA_ARC_PROVIDER_PAYTO、SUBETHA_SOLANA_PROVIDER_PAYTO、SUBETHA_SOLANA_MPP_PROVIDER_PAYTO
  #   facilitator の gas（読むだけ）: EVM_FACILITATOR_ADDRESS（E-FAC-H 0x0968…0480）
  npx tsx tools/evm-testnets-e2e.ts plan --hosted --out <dir>/plan-g3.json      # 資金の表と plan の sha256。何も署名しない
  npx tsx tools/evm-testnets-e2e.ts run --hosted --plan <dir>/plan-g3.json --plan-sha256 <承認した hash> --evidence-dir <dir>/evidence
  npx tsx tools/evm-testnets-e2e.ts finality --hosted --evidence-dir <dir>/evidence
  npx tsx tools/evm-testnets-e2e.ts reopen --hosted --evidence-dir <dir>/evidence   # Router の再起動の後。ownerKey つき
  npx tsx tools/evm-testnets-e2e.ts summary --hosted --evidence-dir <dir>/evidence --out docs/evidence/evm-hosted/g3-summary.json   # 公開してよい要約（ownerKey・鍵は入らない）
  ```
  plan は MCP の URL を束ねる（G-3 の tunnel と G-4 の https は別の plan）。36 組を各 1 回。Tempo を源とする組は署名で送金する（失敗・`unknown` は再署名しない）。`ownerKey` は `<evidence>/owner-keys/`（0600）にだけ残る。

**G-4（公開の有効化）**: `RAILS_ACTIVATION.evm` を全部 `true` にしたイメージに入れ替える。公開の HTTPS の MCP から driver（`SUBETHA_HOSTED_LABEL=g4`、新しい plan）で 36 組を各 1 回 + 既存の組を各レール 1 回以上。Router の再起動の後に全 status を `ownerKey` つきで読み直す。

**gas の上限の補充（運用者）**: facilitator が lock を持っている間は書けない。公開の Router を止めた状態で、同じボリュームを mount した一時コンテナから:

```sh
sudo docker run --rm --network none -v /var/lib/subetha-router:/app/runtime \
  -e EVM_FACILITATOR_JOURNAL=/app/runtime/evm-facilitator/journal.ndjson \
  --entrypoint node subetha-router:<tag> --import tsx tools/evm-facilitator.ts \
  raise-cap --network eip155:998 --add-wei 250000000000000000 --reason "E-FAC-H に 0.5 HYPE を追加入金（tx 0x…）"
```

（ボリュームは `swap-image.sh` の `VOL` と同じ host のパス。`raise-cap` は journal だけを読み、鍵も網も使わない。）理由は必須で journal に残る。env の上限の値は変えない（変えると起動しない）。

**戻す**: 有効化を `false` に戻したイメージに入れ替える（facilitator は起動しなくなる。journal と lock はボリュームに残り、次の起動で同じ状態から続く）。Caddyfile の `handle_path` は残してよい（後ろに何も無ければ 502）。

**記録（2026-10-14。owner の決定: 受信も公開 Q-4、入れ替えは提出期限の後 Q-3、G-3 の公開の停止 15〜20 分を了承、testnet の支出は承認済み）**

- **G-1**: E-FAC-H `0x09688ae64Dbb0B360de070D294c8d3d313790480` を作成、E-FAC から gas を入金（Robinhood 0.005 ETH `0xc4284e43…c488`、Arbitrum Sepolia 0.025 ETH `0x437e06da…5ff6`、HyperEVM 0.5 HYPE `0x2d8d4ebb…bdf5`。送金の前に E-FAC で送出し得る process を全部止め、ローカル版の journal の未解決 0 を確認）。本番の送信鍵 `0x5d78…2274` に T7 から USDG・USDC を各 0.3（EIP-3009、`0x4c294e0d…`・`0xacd7e13f…`・`0x9dedb1fc…`）。本番の env に §2g の表の値を追記（`.bak-*` を残す）。
- **G-2**（19:04Z）: `b-6222b81`（main）を `swap-image.sh` で入れ替え（exit 0、rollback `b-53ab05a`）。Caddyfile を上の形に（`.bak-*`、validate → reload）。公開の一覧は不変（route 10・プロファイル 20）、facilitator の path は 502、Caddy のログに token 0 行。
- **G-3**（公開の停止 19:15:07Z〜19:25:02Z）: 受け入れのコンテナ（`--env-file`、新 3 と既存のレールの語）。facilitator は公開の path で `/supported` に 3 network。Provider 3 つを配備（`wrangler secret put` は標準入力、`wrangler deploy`）、未払いの 402 が表どおり（network・資産・domain・`payTo` = E-PROV・10,000）。driver の hosted 動的モードで **14 件 delivered**（両レグの on-chain を driver が照合）、新 3 はどれも源としても宛先としても delivered。失敗 3 件（どれも既存のレールの側）:
  - `dyn-x402-to-hyperevm`: x402.org が受信の settle を拒否（`source_rejected`）。資金は動かず、authorization は期限（19:26:54Z）の後も未使用を Base Sepolia の `Transfer` で確認。
  - `dyn-mpp-to-hyperevm`: Tempo の MPP の署名で送金した後に署名の道具が失敗（ローカル版でも見た症状）。**0.011 pathUSD が Router の受取先へ移動（`0xf518a081…0241`）、購入は呼ばれていない**。返金なし（testnet）。driver はこの組を再署名しない。
  - `dyn-rh-to-x402`: Provider A が宛先を拒否（`destination_rejected`、Router は払っていない）。受信の 0.011 USDG は Router の受取先に残る。
  - 他に quote の `rate_limited`（呼び出し元ごとに quote 3 回・purchase 3 回 / 分の固定窓）7 件、支払いは始まっていない。以後の driver は 25 秒の間隔。
- **G-4**（19:56Z）: PR #183（`RAILS_ACTIVATION.evm` 全部 `true`。golden は追加だけ）、`b-10dd795` を入れ替え（exit 0、rollback `b-6222b81`）。公開の一覧にプロファイル 56（新 36）。**公開の HTTPS の MCP から 36 組を各 1 回: 1 回目 33 delivered**、失敗 3 件を新しい quote で 1 回ずつ買い直して **3 件とも delivered（計 36/36）**。失敗の内訳:
  - `dyn-sol-to-hyperevm`: HyperEVM の Provider への支払いが 3.4 秒で `unknown`（facilitator に settle の記録が無く chain の移動も無い。Provider → facilitator の verify の段で失敗したと見る。HyperEVM の公開 RPC の制限が候補）。
  - `dyn-rh-to-x402`: G-3 と同じ `destination_rejected`（Router は Provider A に払っていない）。**切り分け（2026-10-14 21:18〜21:19Z）**: 公開の Router を再起動した直後に Provider A 宛てを 3 件（`dyn-arbsep-to-x402`・`dyn-hyperevm-to-x402`・`dyn-rh-to-x402`、ラベル `g4c`）買い、3 件とも delivered。「process で最初の Provider A への支払いだけが拒否される」「Robinhood で払う組に固有」はどちらも否定された（この記録の前の版の記述を訂正）。失敗は条件の決まらない間欠のもの（G-3・G-4 の `dyn-rh-to-x402`、G-5 の `dyn-arc-to-x402`）。候補は Base Sepolia・Solana の受信と Provider A の settle が共有する x402.org の facilitator の頻度制限や一時的な拒否（G-3 の `dyn-x402-to-hyperevm` は x402.org の settle が約 10 秒に 3 回続いた直後）だが、Router は facilitator・上流の拒否の理由を journal に残さず、Provider A は他の持ち主のサービスなので確定できない。後続: 拒否の理由の分類を journal に残す。
  - `dyn-hyperevm-to-arc`: Arc の Provider（Circle の facilitator）への支払いが 20 秒で `unknown`。
  - Router を再起動して全 39 件の status を `ownerKey` つきで読み直し: **39 件とも同じ**。
  - 期限の後の確認（2026-10-14 20:29Z）: `dyn-hyperevm-to-arc` の 1 回目の宛先の authorization は未使用（Router → Arc の Provider の `Transfer` は 18・25 番目と買い直しの 3 件だけ）。`dyn-sol-to-hyperevm` の 1 回目も未使用（facilitator の journal で HyperEVM の E-PROV 向けの送出は 9 件 = HyperEVM 宛ての delivered の数。journal の送出の意図 59 件はすべて settled、aborted・reverted・運用者の解決は 0）。
  - finality（2026-10-14 20:58Z の読み直し）: G-4 の 72 レグのうち 70 が final、残り 2 は Solana の公開 RPC の読み取りの失敗で、`getSignatureStatuses` を直接引いて 2 つとも `finalized`（err なし）。公開の要約は `docs/evidence/evm-hosted/g3-summary.json`・`g4-summary.json`（ownerKey・鍵・token は含まない）。
  - **支払い手から Router への支払いは成立し、購入は届かなかったもの**（どれも Router の受取先に残る。testnet、返金なし。買い直しは新しい支払いで、元の分を返すものではない。Codex の記録 review #1）:
    - G-3 `dyn-mpp-to-hyperevm`: 0.011 pathUSD（Tempo、署名で送金 `0xf518a081…0241`、購入は呼ばれていない）。
    - G-3・G-4 `dyn-rh-to-x402`: 各 0.011 USDG（Robinhood、受信は settle 済み。宛先は `rejected` で Router は Provider A に払っていない）。
    - G-4 `dyn-sol-to-hyperevm`: 0.011 Solana devnet USDC（受信 `5w1CpfQm…`）。宛先（Router → HyperEVM の Provider）は送出されず、authorization は期限切れで未使用。
    - G-4 `dyn-hyperevm-to-arc`: 0.011 HyperEVM USDC（受信 `0x84aa842d…`）。宛先（Router → Arc の Provider）は送出されず、authorization は期限切れで未使用。
  - **資金が動かなかったもの**: G-3 `dyn-x402-to-hyperevm`（受信の settle を x402.org が拒否、authorization は期限切れで未使用）と、quote の `rate_limited` の 7 件。

### 2g-2. Base Sepolia の決済を自前の facilitator に移す — **G-B3・G-B2・G-B4 済み、G-B5（inbound）を配備・確認中**

**記録（2026-11-26。owner の決定「マージして良い」「無効のまま本番に入れて良い」「おすすめで」）**
- **G-B3**: main `fa3fe93`（PR #221）の image `b-fa3fe93`（手元 arm64 で build、layer の hash 一致）を `swap-image.sh` で入れ替え: 01:19:33Z 開始、01:19:46Z 終了、exit 0、journal の接頭辞は不変、egress ok、公開の一覧は入れ替えの前と byte 一致、`subetha-exact:inspect` は 15 件・未解決 0・不一致 0。rollback は `b-b51d325`（Base の `gas_cap_init` が journal に入った後は戻さない）。
- **G-B2**: owner が E-FAC-H に Base Sepolia の 0.05 ETH を入金（01:17Z に残高 0.05 ETH を確認）。env に `SUBETHA_EVM_FACILITATOR_GAS_CAP_84532=10000000000000000`（0.01 ETH）を 1 行（backup `/etc/subetha-router.env.bak-20261126T012212Z`）。
- **G-B4 の前半**: Worker `provider-x402-base`（`provider-x402-base.subethalabs.com`）を配備し `FACILITATOR_URL` を設定（値は host の env から標準入力で。画面に出していない）。未払いの GET は 503 `facilitator_unavailable`（facilitator がまだ Base を扱わない）。後半は `RAILS_ACTIVATION.baseFacilitator = { provider: true, inbound: false }` の image。
- **G-B4 の後半**: branch `task/base-provider-on` の head `1047281`（PR #222）の image `b-1047281` を入れ替え: 01:37:25Z 開始、01:37:36Z 終了、exit 0。公開の一覧は byte 一致。facilitator の `/ready` は `{"networks":{"eip155:84532":{"ready":true}}}`、journal に `gas_cap_init`（84532、`10000000000000000`）。Worker の未払いの GET は 402 で、offer（`accepts[0]`）は Provider A と同じ値（resource の URL だけ違う）。
  公開の購入 1 件（`md-x402-eth-snapshot-sol`、T6 の Solana devnet USDC）: delivered（01:38:43〜48Z）。上流の tx `0x319f9ab295d21587d5126aa8d7c14fb6e250bb411747ba27751c8c5a6cb9eae0`（block 63676295、status 1）の送信者は E-FAC-H、`Transfer` は Router の送信鍵 `0x5d78…2274` → `0x9014…6fE1` に 10,000。gas 約 5.2e11 wei。
- **G-B5**: `inbound: true` の image（branch `task/base-inbound-on`）。

要件・設計: `docs/base-sepolia-facilitator-requirements.md`、`docs/base-sepolia-facilitator-design.md`。有効化は `RAILS_ACTIVATION.baseFacilitator`（`provider`・`inbound`。欄が無い = 両方無効で、G-B3 の image `b-fa3fe93` はこの形。G-B4 から `provider` だけ `true`、`inbound` は G-B5 まで `false`）。

**順序（各段に owner の go が要る）**
1. **G-B3 無効の image**: 欄の無い image を入れ替える。公開の一覧は byte 一致。**この image が、以後の戻す先**（Base の行を含む facilitator の journal を読める）。tag を記録する。
2. **G-B2 入金と env**: E-FAC-H に Base Sepolia の ETH。`/etc/subetha-router.env` に `SUBETHA_EVM_FACILITATOR_GAS_CAP_84532`（**最初の値を後から変えない**: journal の `gas_cap_init` と違うと起動しない。補充は下の `raise-cap` を `--network eip155:84532` で）。RPC を替えるときだけ `SUBETHA_EVM_FACILITATOR_RPC_84532`
   （`eth_getLogs` の幅 5,000 block を受ける https。`https://sepolia.base.org` は 200 block までなので使わない）。
3. **G-B4 Provider**: `cd providers/x402-workers && npx wrangler secret put FACILITATOR_URL --env base`（rh と同じ値。標準入力）、`npx wrangler deploy --env base`。未払いの GET が **503** であること（facilitator がまだ Base を扱わない）。
   `provider: true` の image を入れ替える → `GET https://router.subethalabs.com/evm-facilitator/<token>/ready` の `networks["eip155:84532"].ready` が `true`（token をログ・画面に出さない）、Worker の未払いの GET が 402 で、offer が今の Provider A と同じ値 → 購入 1 回、上流の tx の送信者が E-FAC-H。
4. **G-B5 受信**: `inbound: true` の image を入れ替える → Base Sepolia USDC の購入 1 回、受信の tx の送信者が E-FAC-H。

**戻す**: 1 の image（かそれ以降の Base を知る image）に入れ替える。**それより前の image には戻さない**（facilitator が `gas_cap_init` の Base の行で起動せず、Router の入口ごと起動しない）。`swap-image.sh` の自動の復旧は前のコンテナの再起動なので、入れ替えの前に、動いているコンテナが 1 以降の image であることを確かめる。

**見るもの**: 残高（E-FAC-H の Base Sepolia の ETH。20 件分の予約 = `20 × (200,000 × 見積りの maxFeePerGas + 2e12 wei)` を下回ると `/ready` が `false` になり、Provider は 503、Base の受信は verify で止まる。facilitator の控え 5 秒と Worker の控え 2 秒の分、最大約 7 秒遅れ、確認の直後に止まる競争は残る）、`SUBETHA_EVM_FACILITATOR_LOG` の `gas_budget`（累計と上限）・`network_held`・`recovered`・`gas_balance_low`・`chain_unconfirmed`・`chain_mismatch`。
保留は 15 秒ごとに最大 40 回まで自動で照合する（新しい tx は送らない。chain id を確かめる前は照合せず回数にも数えない）。`Transfer` の不一致・journal の書き込みの失敗・hash が無く未使用の保留は自動では解けない。解けなければ再起動（起動の後に同じ照合）か、運用者の `resolved_by_operator`。

### 2h. main の image への入れ替え（2026-11-21 02:06Z。`b-10dd795` → `b-6aa3f20`。rail の有効・無効は変えていない）

owner の決定（2026-11-21）: 「段階的に有効化まで」の第 1 段として、main（`6aa3f20`）の image を **rail の設定を変えずに**入れ替える。
本番は 2026-10-14 の `b-10dd795` のままだったので、この入れ替えで 121 commit が一度に公開に出た。

**公開の挙動が変わる点（公開の契約の変更）**:
- **使用済みの quote の再 quote は閉じた文書を返す**（要件 `docs/subetha-exact-inbound-requirements.md` FR-4.5、owner の承認 2026-11-20、PR #203）。全 rail に効く:
  一度 purchase に使われた `requestId` を再 quote すると、`closed: true`・今の `status`・`source.offer` なし（HTTP と MCP）。`npm run sign` と MCP の purchase はそれを拒む。
  買い手は新しい `requestId` で quote を取り直す（新しい承認が要る）。`created` のままの再 quote は今までどおり同じ文書。
- 拒否理由の診断の記録と入口の graceful drain（`docs/rejection-reasons-design.md` §9.2 の配備に当たる。env の変更なし）。

**公開に出ていないもの**（code は入ったが設定・有効化が無い）: 受信レール `subetha-exact` と標準の x402 クライアント用の入口（hosted に route が無い。`docs/x402-standard-entry-requirements.md` S-7）、
SubEtha の hosted 受信（`RAILS_ACTIVATION.subetha.inbound` は `false`）、zkTLS の秘匿購入（設定なし）。

**初回の入れ替えの手順（今回だけ）**: 今の `deploy/swap-image.sh` は、古いコンテナの log の `entry run: <id>` を読めないと入れ替えない（drain の証拠を今の起動に結び付けるため）。
`b-10dd795` の入口はこの行を出さないので、**今回だけ host に置いてあった旧版の script**（2026-10-14 の版）で入れ替えた。旧版の前提（進行中の購入が無いこと）は、
本番の journal の最終更新が 2026-10-16 19:58Z であること（5 週間、購入なし）で満たした。入れ替えの後、host の `~/swap-image.sh` を今の版（sha256 の先頭 `5c71099b`）に置き換え、
旧版は `~/swap-image.sh.pre-drain-20261121` として残した。**次回からは今の版を使う**（新しい入口は `entry run:` を出す。入れ替え後の log で 1 行を確かめた）。

**記録**:
- image: 手元（arm64、Colima）で `git archive origin/main` から build、`docker save`／`load`、layer の一覧の hash が手元と host で一致。
- 入れ替え: 02:06:33Z 開始、02:06:46Z 終了、exit 0。journal の先頭 439,834 バイトは不変、`subetha-egress check` 合格、公開の `/healthz` ok、子の listening 行あり、`could not start` 0 行。
  rollback は `subetha-router-prev-20261121T020633Z`（`b-10dd795`）。それより古い `-prev-` は owner の常設の同意で削除。
- 公開の一覧: 入れ替えの前後で JSON が一致（route 10・プロファイル 56）。
- 診断: `/var/lib/subetha-router/diagnostics` は 0700、`router.ndjson` は 0600、`evm-facilitator` は 0700。
- 公開の MCP（HTTPS）から testnet の購入を 1 回: `md-mpp-eth-snapshot`（Base Sepolia USDC の x402 で払う）、quote 0.8 秒、purchase 3.0 秒で delivered（`paymentId` `61c40e56-4fec-47b1-b37f-cda948a1f77a`）。
  同じ `requestId` の再 quote は `closed: true`・`status: delivered`・offer なしで、`nextStep` が「署名しない・status を読む」を言う。

**rollback の規則**: `b-10dd795` に戻すと FR-4.5 と診断・drain が外れるだけで、journal の形は読める（新しい行の種類は `subetha-exact` と標準入口のもので、hosted では書かれていない）。
hosted で `subetha-exact` を有効にした後は、その有効化の設計が定める image より前には戻さない。

### 2i. 受信レール `subetha-exact` と標準の x402 入口の、上限付きの実証 — **本番で有効（2026-11-21 05:43Z の G-4 から。`b-e2e2aa8`。下の記録）**

要件・設計: `docs/hosted-exact-enable-requirements.md`、`docs/hosted-exact-enable-design.md`。Router は SubEtha v2 の facilitator（testnet）の Provider `router-hosted` として Base Sepolia の zUSDC を受け、
Provider A（x402、Base Sepolia USDC）に払う。1 件で買い手は 0.012 zUSDC、Router は 0.01 USDC。**採算は問わない実証**（withdraw の手数料は 1 回 約 0.009 zUSDC。`docs/subetha-exact-inbound-acceptance.md` §3.1）。

**3 つの状態**（`tools/remote-mcp-config.ts`。image を作り直して `swap-image.sh` で入れ替える）:

| 状態 | 設定 | 公開の挙動 |
|---|---|---|
| (i) 完全に無効 | `RAILS_ACTIVATION` に `subethaExact` の欄なし（または `inbound: false`） | 一覧に route なし、`GET /x402/v1/routes/…` は 404。env は読まない |
| (ii) 有効 | `subethaExact: { inbound: true }`、`HOSTED_EXACT.maxCommitted` > 0 | 一覧に `md-zusdc-eth-snapshot`（`x402Url`・`demonstration`）。MCP の quote と、公開の `GET https://router.subethalabs.com/x402/v1/routes/md-zusdc-eth-snapshot/resource` |
| (iii) 新規の受付だけ止める | `subethaExact: { inbound: true }`、`HOSTED_EXACT.maxCommitted: 0` | 新しい offer は 503。発行済みの注文への支払い・同じ credential の再送・結果の読み取り・complete の報告・inspect はできる |

**G-4 の後に止めるときは (iii)**。(i) や古い image に戻すのは、下の inspect で未報告の complete と未解決の注文が 0 と確かめた後だけ（(i) は facilitator の設定を持たないので、残った注文の後始末ができない）。

**image を作り直さずに止める・再開する**: host の env `SUBETHA_EXACT_MAX_COMMITTED`（任意。0〜100000 の整数）が、実証の件数の定数を上書きする。`0` で (iii)（受付停止）、行を消すと定数の値に戻る。
env を変えた後は、同じ image で container を作り直す（`swap-image.sh` に今の image の tag を渡す）。

**有効化の入れ替えは 2 段で行う**（`swap-image.sh` は公開の入口を開けた後に最後の確認をするので、そこで失敗して旧 image に戻ると、開いていた数秒の間に作られた注文が、facilitator の設定を持たない image の下に残り得る）:
1. env に `SUBETHA_EXACT_MAX_COMMITTED=0` を入れた状態で、(ii) の image に入れ替える。この段では新しい注文は 1 つも作られない（受付停止）ので、失敗して旧 image に戻っても残る注文は無い。
2. 入れ替えを確かめた後（一覧に route・`acceptingNewOffers: false`、新しい offer は 503）、env からその行を消し、同じ image で container を作り直す。この段の rollback 先は 1 の container（受付停止・adapter あり）なので、注文が残っても後始末できる。

**上限**（`HOSTED_EXACT`。値を変えるのはここだけ）:

| 上限 | 値 | 達したとき | 戻り方 |
|---|---|---|---|
| 実証の件数（offer の上限 `maxCommitted`） | 40（Router の実際の送金の上限 = 40 × 0.01 = 0.4 USDC） | 新しい offer は 503 `offer_cap_reached` | 未払いの offer の分は承認の期限で戻る。settle を始めた・結果の分からない購入の分は戻らない（値を上げて入れ替える） |
| 注文の作成の総数 | 300 | 503 `limit_total` | 戻らない（値を上げて入れ替える） |
| 未解決の注文 | 8 | 503 `limit_unresolved` + `Retry-After` | 注文の期限（300 秒）+ 60 秒 |
| 毎分の作成 | 12 | 503 `limit_rate` | 1 分 |
| 送信元ごとの占有 | 4（作成のたびに 2 つ分の余裕を求めるので、未払いの offer は同時に 3 つまで） | 429 `rate_limited`（`limit_source_unresolved`） | 同上。作成の応答を失った送信元は、運用者が片付けるまで作れない |
| 送信元ごとの毎分の作成 | 3 | 429 `rate_limited`（`limit_source_rate`） | 1 分 |
| 入口（ingress）の外側の守り | 送信元ごとに毎分 署名なし 12・署名付き 30、同時の転送 16 | 429／503 | メモリの中（再起動で戻る） |

上限は**新しい注文の作成**を止めるもので、発行済みの注文への支払いと結果の読み取りは止めない。共有の予算への影響: 予約の最大は 300 × 0.01 = 3 USDC（Base Sepolia USDC の送信の区分の 0.3%）。

**host に置くもの**（G-4 の前）:
1. Provider token（**秘密**）: `/var/lib/subetha-router/secrets/subetha-exact.token`（directory 0700、file 0600、owner は container の uid 10001）。container からは `/app/runtime/secrets/subetha-exact.token`。
   運び方: 手元の 0600 のファイルを host の一時の path へ写す（**一時のファイルも、運ぶ間ずっと 0600**: 先に 0700 の一時の directory を作り、その中へ写す）→ secrets の directory を 0700・uid 10001 で作る → token を 0600・uid 10001 で置く → 一時のファイルと directory を消す。
   token の形だけが正しくて中身が違う（別の tenant・古い token）場合、入口は起動する（起動時に facilitator へ認証の確認はしない）。その場合 quote と 402 は `source_offer_refused unauthorized`（502）になる: **入れ替えの後に、注文の一覧の読み取り（inspect）か quote を 1 回行って確かめる**。
   値を argv・echo・log に出さない。照合は手元と host の sha256 を比べ、**一致・不一致だけ**を表示する。
2. `/etc/subetha-router.env` に 2 行（どちらも秘密ではない。変更の前に `.bak-<時刻>` を取る）:
   `SUBETHA_EXACT_FACILITATOR_URL=https://facilitator-testnet.subethalabs.com/p/router-hosted`、`SUBETHA_EXACT_TOKEN_FILE=/app/runtime/secrets/subetha-exact.token`。
   (ii)／(iii) の image でこの 2 つが無ければ、入口は起動の前に固定文で止まる（`swap-image.sh` は旧コンテナに戻す）。
3. wallet の鍵・POS key・view key は host に置かない（受け取りの確認と withdraw は運用者の手元）。

**Caddy**: `/x402/...` は今の設定で ingress（8787）に届く（`/evm-facilitator/*` だけ別）。送信元は ingress が `X-Forwarded-For` の**最後の値**から決める。今の Caddyfile は `trusted_proxies` を持たないので、
Caddy は買い手が送った `X-Forwarded-For` を信頼せず、接続元の address で置き換える（最後の値 = 接続元）。`trusted_proxies` を足す・Caddy の前に別の proxy を置くときは、最後の値が買い手に決められないことを確かめ直す。
site に `log` の指定は無く access log は出ていないが、それは「Caddy のどの log にも要求のヘッダーが出ない」ことの保証ではない: Caddy の log の設定を変えるときは `Payment-Signature` を落とす filter を入れる。

**確かめること**（container の中。token は表示しない）:
- 注文の一覧と facilitator との突き合わせ（読み取りだけ）: container の中で `npm run --silent subetha-exact:inspect -- --remote` を、env `ROUTER_JOURNAL_PATH=/app/runtime/journal.ndjson`・
  `ROUTER_SUBETHA_EXACT_FACILITATOR_URL=https://facilitator-testnet.subethalabs.com/p/router-hosted`・`ROUTER_SUBETHA_EXACT_TOKEN_FILE=/app/runtime/secrets/subetha-exact.token` を付けて実行する。`unavailable` 0・`mismatches` 0 を確かめる。
- token が log・journal・adapter の ledger・診断の記録に出ていないこと: token のファイルを pattern のファイルとして渡す固定文字列の照合（`grep -c -F -f <token のファイル>`）で、**件数だけ**を出す。0 であること。

**買い手への案内**（有効なときだけ一覧と MCP の案内に出る）: 実証で上限があり尽きたら止まること、`x402Url` には承認の段が無いこと、標準クライアント（`@x402/core` 2.28.0）は zUSDC を `spendControls.allowedAssets` に足す必要があること、200 以外は未払いの証明ではないこと。

**記録（2026-11-21）**:
- **G-0（Provider の登録）**: hosted 用の Provider `router-hosted`（`regId` `reg-10-ad63a22a`、EOA `0x52bB2b779f170740AFC90827DC7F1C4caA2c6DD1`）を self-service で登録。最初の応答は 202 `reserving` で、同じ要求の再送（`register --resume`）で 201 `pending` になった。
  probe は 1 回（tx `0x291c9ab7b7206d6773592e20eb5702ecf399d069156f024dfb85ede67e02864d`）、activate で `active`。facilitator の Provider の枠は 4/6。鍵・POS key・token は運用者の手元だけ（host には token のファイルだけを G-4 で置く）。
- **G-2（手元の hosted の入口、testnet）**: 本物の `startHost`（子も本物）を実証を有効にして起動し、tenant `router-hosted` に対して、標準の x402 クライアントで 200（7.1 秒。`paymentId` `aa287f80-29c1-47ed-a7cf-8fcfee6bdbfd`）、
  MCP の quote → 署名 → purchase で delivered（`4ace6cf7-9aaf-4b14-a314-b058c1fee006`）、同じ `requestId` の再 quote は closed。SIGTERM で `drain: complete`。inspect `--remote` は 2 件・未解決 0・不一致 0。token の照合は log・journal・ledger とも 0 件。
- **G-3（無効のまま本番に入れ替え）**: main `4acc8fc` の image `b-4acc8fc`（手元で build、layer の hash 一致）を、**今の版の `swap-image.sh`**（drain の証拠つき）で入れ替え: 05:06:03Z 開始、05:06:14Z 終了、exit 0、`entry run id read`・`previous container drained`、
  journal の先頭 443,744 バイトは不変、egress ok、公開の `/healthz` ok、`could not start` 0 行。rollback は `subetha-router-prev-20261121T050603Z`（`b-6aa3f20`）。
  公開の一覧は入れ替えの前後で **byte 一致**。`GET /x402/v1/routes/md-zusdc-eth-snapshot/resource` は 404（`PAYMENT-SIGNATURE` 付きでも 404）。既存の route の購入 1 回（`md-mpp-eth-snapshot`、`3f1d1018-ab68-4c00-a65c-7e32bea30f9e`）が delivered。
  host の Caddyfile: `router.subethalabs.com` は `/evm-facilitator/*` だけを 8611 へ、それ以外を `reverse_proxy 127.0.0.1:8787`（`trusted_proxies` の設定なし = 買い手が送った `X-Forwarded-For` は信頼せず、接続元で置き換える）。
  8787 と 8611 は 127.0.0.1 だけに bind。site に `log` の指定は無い（access log は出ていない = 要求のヘッダーは Caddy の log に残らない）。
- **G-4（有効化。owner の go = PR #208 の merge、2026-11-21）**: 公開の定数 `RAILS_ACTIVATION.subethaExact` は `true`（golden `tests/fixtures/config-golden/public-exact.json`。以前の公開の生成 `public.json` に足しただけであることは `tests/unit/hosted-exact-config.test.ts`）。
  - **host**: token のファイルを 0700 の一時の directory を通して置いた（`/var/lib/subetha-router/secrets/subetha-exact.token`、0600、uid 10001。手元との sha256 の照合は「一致」）。`/etc/subetha-router.env` に 2 行（+ 第 1 段の間だけ `SUBETHA_EXACT_MAX_COMMITTED=0`）。変更のたびに `.bak-<時刻>` を取った（4 つ）。
  - **第 1 段（受付停止で入れ替え）**: main `e2e2aa8` の image `b-e2e2aa8`（手元で build、layer の hash 一致）。05:41:19Z〜05:41:30Z、exit 0、旧コンテナは drain 済み。一覧は route 11 本・プロファイル 56 本、既存の 10 行と動的の節は入れ替えの前と一致、
    新しい行は `x402Url`（公開の URL）と `demonstration: { capped: true, acceptingNewOffers: false }`。公開の `GET /x402/…` は 503 `offer_cap_reached`（`Retry-After: 60`、challenge なし）。
  - **第 2 段（受付を開く）**: env の上書きの行を消し、同じ image で作り直し。05:42:54Z〜05:43:05Z、exit 0。
  - **受け入れ（公開の HTTPS）**: 標準の x402 クライアント（`@x402/fetch` 2.28.0、設定は signer・network・`spendControls.allowedAssets` だけ）で 2 回: 200、5.8 秒と 5.4 秒、署名は各 1 回、`resource.url` は公開の URL
    （`paymentId` `6575a5ec-36a2-42d4-84fc-b3d1966f4815`・`368b2095-5ff7-4bfa-931c-1e1a3a4ffb51`）。MCP（list → quote → 署名 → purchase）で 1 回: delivered（`f8972b43-70b8-42b4-ad13-651c97505fd9`）、同じ `requestId` の再 quote は closed。
    偽の `X-Forwarded-For` を付けた支払いなしの GET を 4 回: 402・402・429・429（`limit_source_rate`。直前の購入と同じ送信元として数えられた = 偽装で枠は増えない）。
    container の中の inspect `--remote`: 予定した注文が全て観測でき、`mismatches: 0`。token の照合は log・journal・ledger・診断の記録とも 0 件。egress の検査は合格。
  - **G-4b（止め方の実地確認）**: 公開の入口からもう 1 回購入（`2c7ddeee-7217-4d2c-a085-7095cedb537e`、200）した後、env に `SUBETHA_EXACT_MAX_COMMITTED=0` を足して同じ image で作り直し（05:57:12Z〜05:57:23Z、exit 0）。
    止めた状態で: 新しい offer は標準入口（503 `offer_cap_reached`）でも MCP の quote（`source_offer_unavailable`）でも出ない、一覧は `acceptingNewOffers: false`、**同じ credential の再送は 200 で同じ本文**（challenge なし）、
    前の購入の状態は MCP の status で読める、inspect は 7 件・未解決 0・不一致 0。その後、行を消して作り直し（06:01:22Z〜06:01:33Z、exit 0）、一覧は `acceptingNewOffers: true`。
  - **終わりの状態**: 本番は `b-e2e2aa8`、実証は有効。注文は 7 件（delivered 4、払われずに期限切れ 3。うち 1 件は運用者以外の送信元からの支払いなしの GET）。実証の件数は 40 のうち 4 を使った。
    rollback は `subetha-router-prev-20261121T060122Z`（同じ image の受付停止の container）。それより古い `-prev-` は削除（無効の image の container へは戻さない規則のため）。
  - **確認していないこと**: 上限に達するまでの挙動（総数 300・件数 40）は本番では試していない（合成の試験だけ）。入れ替えの途中の購入も本番では試していない（購入の無い時に入れ替えた）。
  - **finality（06:03Z、公開の Base Sepolia RPC の `finalized` と照合）**: 4 件の購入の受信の settle の tx（`0x63b7837c…68a8`・`0xa1b6bfa9…5ee9b`・`0x5900aa45…f35e`・`0x3875ee47…14ea`）は、全て status 成功・canonical・確定済み。上流への支払いの tx の finality は照合していない。

**SubEtha の relay の廃止への対応（2026-11-22。`docs/subetha-exact-provider-settle-design.md`。**本番は 2026-11-23 06:46Z に `b-ef7cc6a`、07:20Z に `b-1418426` へ入れ替えた。下の記録**）**:

- SubEtha の facilitator は支払いを送らなくなる。新しい Router は、注文を bind し、買い手の authorization を **Router の選んだ x402 facilitator に最大 1 回**送り、
  結果を SubEtha の reconcile で決める。送る先の既定は `https://www.x402.org/facilitator`（第三者の無料の testnet のサービス。認証情報なし）。
  hosted は、2026-11-23 の入れ替えでは env を足さなかった（2026-11-24 から settle 先の 2 行を足している。下の「SubEtha 自前の settle facilitator に向ける」）。egress はすでに x402.org を許している（既存の x402 の受信と同じ宛先）。料金や gas が発生する場合は Router の運用者の負担。
- **入れ替えの順番（どちらかをオーナーが選ぶ）**。今の hosted の SubEtha は bind の route を持たない見込み（protocol `b02b249` で入った。確認は Provider token での読み取りが要る）。
  bind の無い SubEtha に対して、新しい Router は何も送らず `unknown` を返す（売れない）。古い Router は、relay の無い SubEtha に対して `broadcast-not-permitted` で売れない。
  1. **同じ作業の窓で両方を入れ替える**: 先に実証の受付を止め（`SUBETHA_EXACT_MAX_COMMITTED=0`）、未解決の注文が無いことを inspect で確かめ、SubEtha と Router を入れ替える。
     確認の購入は、受付が 0 のままでは offer が出ないので、**確認の 1 件分だけ開けて**行う（`SUBETHA_EXACT_MAX_COMMITTED` を「今までの発行済みの件数 + 1」にして入口を起動し直す）。
     購入が `delivered` になったら、env の行を消して通常の上限に戻す。失敗したら `0` に戻して調べる。
  2. **SubEtha を 2 段階で上げる**: まず relay と bind の両方を持つ版（`b02b249`）に上げる（古い Router はそのまま売れる）。次に新しい Router を入れて購入 1 件で確かめる。最後に relay の無い版（`f30e4bb`）に上げる。停止の窓は無いが、SubEtha の入れ替えが 2 回になる。
- **確かめること**（入れ替えのあと、購入 1 件）: Router の status が `delivered`。adapter の ledger に `bind`（`ack: bound`）→ `submit`（`started`、`answered`）→ `settle`（`path: provider`、`reconcile: accepted`）。
  SubEtha の注文の一覧に `settlePath: "provider"` と `settleRoute: "external"`。`npm run subetha-exact:inspect -- --remote` で `mismatches` 0。
- **戻し方**: 前の image に戻す。ledger の新しい行（`bind`・`submit`）は古い版が無視する（古い版は送信の印を見ない）。古い版の Router は自分では送らず、SubEtha の settle を呼ぶだけ。
  relay の無い SubEtha はそれを送らない。relay を持つ途中の版（上の 2）に対しては、**bind 済みの注文を SubEtha が relay に回さないこと**が二重の送信を防ぐ（SubEtha 側の性質。protocol の試験で確認済みと担当から回答）。
  relay の無い SubEtha に対しては、古い版は売れない。
- **結果の読み方は変わらない**: `unknown` は未払いの証明ではない。外部の facilitator が断っても、同じ authorization は `validBefore` まで誰かが載せ得る。買い手に同じ注文への署名をやり直させない。
- **記録（2026-11-23。本番は `b-ef7cc6a`）**: 実際の順番は上の 1・2 のどちらでもなかった。hosted の SubEtha の relay 先が 503 を返していて（SubEtha 側の担当の報告、2026-11-22 16:36Z）、
  relay を残す途中の版は ready になれないので、担当が `mp-e972064` から `mp-f30e4bb`（bind あり、relay なし）へ直接上げた（03:32Z。owner の承認は担当のセッション）。その後に Router を入れ替えた（owner の go、2026-11-23）。
  - **入れ替えの前（手元の Router、tenant `router-local`）**: PR #210 の branch を本物の adapter で起動し、購入 1 件が 200（03:35:44Z〜03:35:50Z、`paymentId` `f30f6f31-2d05-46d1-9a0d-9323e9b652cf`）。
    ledger は `bind`（`bound`、identity 一致、307 ms）→ `submit`（`started` → `answered` 200・`success: true`、708 ms）→ `settle`（`settled`、`path: provider`、`reconcile: accepted`、照合 1 回、計 1,709 ms）。
    受信の tx は `0x0a8fa21e1c1cdf642392eac777017bcf75d40f7346c74a563c7531f4f437ecbc`。inspect `--remote` は 1 件・未解決 0・不一致 0（SubEtha の側は `accepted`／`paid`、origin `external-broadcast`）。
    外からの確認: `/exact/supported` の `signers` は空、token なしの bind は 401。
  - **image**: main `ef7cc6a`（PR #210 の merge）を手元で build、layer の一覧の hash が手元と host で一致。host への転送は 1 本の `scp`・`rsync` が約 7 MB で止まったので、4 MiB に分けて 41 個を送り、結合した file の sha256 を照合した。
  - **入れ替え**: 06:46:12Z 開始、06:46:24Z 終了、exit 0、`entry run id read`・`previous container drained`、journal の先頭 468,144 バイトは不変、egress ok、公開の `/healthz` ok、`could not start` 0 行。
    入れ替えの前の inspect は 7 件・未解決 0・不一致 0。rollback は `subetha-router-prev-20261123T064612Z`（`b-e2e2aa8`）。それより古い `-prev-` は削除。env は変えていない（送る先は既定の `https://www.x402.org/facilitator`）。
  - **公開の MCP（HTTPS）からの購入 2 件**:
    1. `1f1e753e-39f1-418e-b943-07974173e20b`（06:47:18Z）: **`unknown`**。`bind` は `bound`・identity 一致、`submit` は 200・`success: false`（230 ms。理由は ledger に残らない）、reconcile は 1 回で `pending`。
       再送・再署名はしていない。authorization の `validBefore`（06:48:29Z）の後に zUSDC の `authorizationState(from, nonce)` を読むと `false`（= この authorization は使われていない。支払いは動いていない）。
       断られた原因は分かっていない。同じ形の別の署名を x402.org の `/verify` に送ると、手元からも本番の container の中からも、期限の 39 秒前でも `isValid: true` だった（verify は送信しない）。
    2. `5a94e053-134e-4950-a998-807af787ba9c`（06:51:07Z）: **`delivered`**。`bind`（`bound`、一致）→ `submit`（200・`success: true`、471 ms）→ `settle`（`settled`、`reconcile: accepted`、照合 1 回、計 725 ms）→ release → complete。
       受信の tx は `0x702c39c0a193e156814880b72f70920a31facc65166b2bc98b4c548dd36f9c27`。
    ほかに、原因を調べるための払わない注文が 1 件（`d82b6cf1-d9e2-47a5-a15b-63807f6eb6de`。quote と署名だけで、Router には出していない）。
  - **終わりの状態**: inspect `--remote` は 10 件・不一致 0・未解決 2（上の `unknown` の 1 件と払わない 1 件。06:52Z の時点で SubEtha の側はどちらも `open`）。token の照合は log・journal・ledger・診断の記録とも 0 件。実証の件数は 40 のうち 6 を使った見込み（数えていない）。
  - **確認していないこと**: x402.org が 1 件目を断った理由。SubEtha の注文の一覧の `settlePath`／`settleRoute` の欄（inspect の出力には `origin: external-broadcast` として出る）。上限に達するまでの挙動と、入れ替えの途中の購入は今回も本番では試していない。
- **記録（2026-11-23 07:20Z。本番は `b-1418426`）**: 外部の facilitator が断った理由の分類を `submit` の行に残す変更（PR #212、設計 `docs/subetha-exact-provider-settle-design.md` §3.12）を入れた（owner の go）。
  - **1 件目の `unknown` のその後**: SubEtha が自分で閉じた（07:08Z の inspect で注文は `rejected`、exact は `failed`。期限切れ・未使用）。Router の側の未解決は 0。原因は分からないまま。
  - **image**: main `1418426` を手元で build、layer の一覧の hash が手元と host で一致。転送は 4 MiB × 41 個（368 秒）、結合した file の sha256 が一致。
  - **入れ替え**: 直前の inspect は 10 件・未解決 0・不一致 0。07:20:51Z 開始、07:21:02Z 終了、exit 0、旧コンテナは drain 済み、journal の先頭 475,542 バイトは不変、egress ok、公開の `/healthz` ok、`could not start` 0 行。
    rollback は `subetha-router-prev-20261123T072051Z`（`b-ef7cc6a`）。それより古い `-prev-` は削除。env は変えていない。
  - **公開の MCP（HTTPS）からの購入**:
    1. `d288a08f-2cf2-4447-af32-7c7bbf07d4e9`: 署名のあと purchase の呼び出しが quote の期限（120 秒）を過ぎ、Router が `approval_expired`（409）で断った。ledger は `requested`・`created` だけ（verify・bind・送信なし）。運用者の手順の遅れで、Router の欠陥ではない。
    2. `c508d149-990c-478a-a8ef-5edd817e5216`（07:30:05Z。quote → 署名 → purchase を 1 つの script で）: **`delivered`**、purchase 3.7 秒。`bind`（`bound`、一致、137 ms）→ `submit`（200・`success: true`、498 ms。成功なので `reason` の欄は無い）→
       `settle`（`settled`、`reconcile: accepted`、照合 1 回、計 798 ms）。受信の tx は `0xa7dfbe34fceb6e81c28398d54b6790f9df849de3a28369a58afe9aee7f16a060`。同じ `requestId` の再 quote は `closed: true`・`status: delivered`・offer なし。
  - **終わりの状態**: inspect `--remote` は 12 件・未解決 0・不一致 0。token の照合は log・journal・ledger・診断の記録とも 0 件。
  - **確認していないこと**: 本番で `reason` の欄が実際に書かれるところ（入れ替えの後、外部の facilitator が断った購入が起きていない。合成の試験だけ）。

**SubEtha 自前の settle facilitator に向ける（2026-11-24。`docs/exact-settle-facilitator-design.md`）— 本番は 13:35Z に切り替え、13:51Z に通常の上限で再開（下の記録）**:

- コードの既定は今も `https://www.x402.org/facilitator`。**本番だけ、host の env で settle facilitator に向けている**。
- **host の env（2 行とも要る。どちらも秘密ではない）**: `SUBETHA_EXACT_SETTLE_FACILITATOR_URL=https://settle-testnet.subethalabs.com`、`SUBETHA_EXACT_SETTLE_TOKEN_FILE=/app/runtime/secrets/settle.token`。
  組み合わせが違えば（token なしの自前の host、x402.org と token、Provider token と同じ値、hex 64 桁でない、0600 でない）、子の Router が起動せず、`swap-image.sh` が旧コンテナに戻す。
- **token（秘密）**: 呼び出し側専用。Provider token とは別。**Router の host で**作り、SubEtha の担当に渡すのは **sha256 だけ**。値を端末・argv・log・chat に出さない。
  0700・uid 10001 の secrets の directory に、**owner も uid 10001**・0600 の**改行の無い**ファイルとして作る（`umask 077` の下で `openssl rand -hex 32` の出力から改行を除いてファイルへ。
  root で作ると root の所有になり、directory の owner は引き継がれないので、owner を uid 10001 に変える）。切り替えの前に、container の uid で読めることを、値を出さずに確かめる（byte 数が 64）。
  渡す sha256 は、そのファイルの `sha256sum`（改行が入ると、相手が照合する値と合わない。Router は前後の空白を除いて読むので、起動では気づけない）。
- **切り替えの順番**: (1) 相手の呼び出し側の登録（id `router`、tenants `["router-hosted"]`）と公開の名前の稼働、(2) container の中から、token なしの `GET /supported` が 401 になること、
  (3) inspect `--remote` で未解決 0・不一致 0、(4) 受付を止めた状態（`SUBETHA_EXACT_MAX_COMMITTED=0`）で env を足して入れ替え、(5) 確認の 1 件分だけ開けて購入 1 件（上の「同じ作業の窓で」の手順）、(6) 受付を戻す。
- **確かめること**: Router の status が `delivered`。ledger が `bind`（`bound`）→ `submit`（`started` → `answered`、200）→ `settle`（`reconcile: accepted`）。受信の tx の送信者が settle facilitator の `signers` のアドレス。
  2 つの token の照合（`grep -c -F -f <token のファイル>`）が log・journal・ledger・診断の記録とも 0 件。
- **答えの読み方**（結果ではなく、待つ長さだけ）: `settle_pending` と既知の `settle_failed:*` は、60 秒の枠の中で reconcile を繰り返す。`settle_not_accepted:*`・401・429 は reconcile 1 回で終わり、**その注文はもう送らない**（最大 1 回）。
  ledger の `submit` の行に `httpStatus` と `reason`（固定の一覧だけ）が残る。401 が続くなら token・登録、429 が続くなら相手か Cloudflare の回数の上限を疑い、受付を止めて調べる。
- **60 秒を越えて成立した支払い**は `unknown` のまま（オーナーの決定、2026-11-24: 件数を見てから決める）。買い手は払い、データは届かず、Router は上流に払わない。inspect `--remote` で `accepted` として見つける。
- **戻し方**: env の 2 行を消して同じ image で作り直す（x402.org に戻る）。1 行だけ消すと起動しない。送信の印のある注文は、どちらの構成でも送り直さない。
  **`b-1418426`（切り替えの前の image）に `swap-image.sh` で戻すときは、先に `SUBETHA_EXACT_SETTLE_FACILITATOR_URL` と `SUBETHA_EXACT_SETTLE_TOKEN_FILE` の 2 行だけを消す**（ほかの env は消さない。古い image は settle 先の host を知らないので起動しない）。
  その前に、この節の戻しの条件（inspect で未報告の complete と未解決の注文が 0）を満たすこと。それより前の image（実証の無いもの）には戻さない。
  入れ替えが失敗すると script は旧コンテナを動かし直すが、**編集した env のファイルは戻さない**: 動いているコンテナの env と `/etc/subetha-router.env` が合っているかを確かめ、合わなければ `.bak-<時刻>` から直す。
- **記録（2026-11-24。本番は `b-b51d325`）**: オーナーの承認は同日のセッション（PR #214 の merge、切り替え、確認の購入のやり直し）。
    保存した証跡は、入れ替えの log 5 本、切り替えの前・停止中・後の一覧、直前の inspect、購入 2 件の応答、Linux の全体の試験の log（どれも手元だけ）。ほかの値（host と container の出力、chain の読み取り、基点の試験・再実行・15 回の比較の結果、image の照合、最後の inspect と token の照合）は、その場の出力から写したもので、log は保存していない。
  - **試験**: merge の前の Linux の全体の試験（`node:22-bookworm`、Colima の VM）は 4030 成功・3 失敗（`private-mpp-mutation`・`entry-drain`・`router-drain-diagnostics` の各 1）。同じ環境の基点 `94bb0f1` は 4014 成功・1 失敗（別の試験）。
    単独の再実行 3 回では `router-drain-diagnostics` だけが 1 回失敗。`router-drain-diagnostics` と `private-mpp-mutation` を両方の版で 15 回ずつ交互に走らせると、どちらも失敗 0。原因は分かっていない。今回の変更が原因だという証拠は見つかっていない。
  - **token**: Router の host で作成（0600、uid 10001、改行なし 64 byte）。相手に渡したのは sha256 だけ。登録（id `router`、tenants `["router-hosted"]`、毎分 120）は 13:27Z（相手の報告）。
    container の中から、token 付きの `GET /supported` が 200、token なしが 401。
  - **image**: main `b51d325`（PR #214 の merge）を手元で build、layer の一覧の hash と転送した file の sha256 が手元と host で一致（4 MiB × 41 個）。
  - **入れ替え**: 直前の inspect は 12 件・未解決 0・不一致 0。13:35:33Z〜13:35:45Z、受付停止（`SUBETHA_EXACT_MAX_COMMITTED=0`）と settle 先の 2 行を足して入れ替え（exit 0、drain 済み、journal の先頭は不変、egress ok、`could not start` 0 行）。
    一覧は `acceptingNewOffers` だけが変わり、新しい offer は 503。以後の 4 回の作り直し（13:36Z に 8、13:38Z に 0、13:50Z に 9、13:51Z に行を消す）も全て exit 0。変更のたびに env の `.bak-<時刻>` を取った。
  - **購入 1 件目**（`722fb5c5-258e-47c4-b35e-ab597222eb1b`、13:36Z）: **`paid_data_unavailable`**。settle は成立: `bind`（`bound`、一致、438 ms）→ `submit`（200・`success: true`、1,564 ms）→ `settle`（`settled`、`reconcile: accepted`、照合 1 回、計 2,281 ms）→ release。
    受信の tx は `0xa39db8b03f89919d670fc2f342ddaa17ed9cb1735146380ce3ea78724764e842`。そのあと Provider A が上流への x402 の支払いを 402・`invalid_exact_evm_transaction_failed` で断った。前後の block（63027580〜63027699）に Provider A の受取先への USDC の移動は 0 件。
    断られた原因は分かっていない（Provider A は x402.org で settle する。x402.org の署名者に ETH の不足や pending の詰まりは見えなかった）。再試行・再署名はしていない。手順どおり受付を 0 に戻した。注文の complete は `failed` で報告済み。
  - **購入 2 件目**（`b91293fb-c323-4750-9117-f556eab5f4f1`、13:51Z。オーナーの指示。買い手の残高は、オーナーの承認で router-local の Provider の EOA から 12,000 最小単位（0.012 zUSDC、Base Sepolia）を送って足した: tx `0x999fddadd34153bfc36b427c7a9e2e4c33696735f81a6d5c0e571a0bf0d6943f`）: **`delivered`**、purchase 7.3 秒。
    `bind`（`bound`、一致、221 ms）→ `submit`（200・`success: true`、1,913 ms）→ `settle`（`settled`、`reconcile: accepted`、照合 1 回、計 2,348 ms）→ release → complete `delivered`。
    受信の tx は `0x33e37c7b1808974cc7b32545e81732b320ae9d5c700d4b02f7792523c01df323`、上流の tx は `0x2921e217785db2d0391a50cb8adba71bc0402ae25ae8b684320fb803108759ef`。同じ `requestId` の再 quote は `closed: true`。
  - **chain**: 受信の 2 件は status 1、送信者は settle facilitator の `signers` の `0x3a8f4Cb5C4876116BEd894d8B4DeAb6f15604219`、gasUsed は各 156,633。上流の 1 件は status 1。記録の時点では、どれも `finalized` の前（finality は確かめていない）。
  - **終わりの状態**: 実証の受付は通常の上限（40 件。使った分は 9）。inspect `--remote` は 14 件・未解決 0・不一致 0。一覧は切り替えの前と byte 一致。2 つの token の照合は journal・ledger・診断の記録と動いている container の log で 0 件（settle の token は、その日の停止した 4 つの container の log でも 0 件）。
    戻し用は `subetha-router-prev-20261124T133533Z`（`b-1418426`、env は切り替えの前のもの）と、直前の `subetha-router-prev-20261124T135148Z`（同じ image）。ほかの `-prev-` は削除。
  - **確認していないこと**: `settle_pending`・`settle_failed`・429 が本物で返る場合（合成の試験だけ）、まとめて送られた支払い、標準の x402 入口からの購入（切り替えのあと）、入れ替えの途中の購入。

  - **記録（2026-11-25、SubEtha の P3 の deploy の窓）**: オーナーの承認のもと、`SUBETHA_EXACT_MAX_COMMITTED=0` を足して同じ image（`b-b51d325`）で作り直し、新しい offer を止めた（14:18:57Z〜14:19:08Z、exit 0）。止めている間の inspect `--remote` は 14 件・未解決 0・不一致 0（保存）。止める前・戻す直前・戻した後も同じ値（その場の出力。保存していない）。
    相手の作業の後、行を消して作り直した（14:35:21Z〜14:35:32Z、exit 0。env は止める前の控えと一致（保存した log）。一覧は止める前と byte 一致（その場で hash を比べた。保存していない）。`GET /costs` は 1 回（container の中から。回数と場所はその場の確認）：200、`summary.l1FeeMaxWei` は文字列、`budget` は自分の tenant の `accepting: true` だけ。
    確認の購入（`a6adafb2-ff52-4c1c-a3e8-02a41fb29883`、16:05Z）：**受信は全て成立**（bind → submit 200 → `reconcile: accepted` → release → complete。tx `0xff3095bd64f3925360a512d06849918b22a3a20cfeda0750a7d40f4b4d7021da`、gasUsed 156,633）が、**`paid_data_unavailable`**。
    Provider A が上流への x402 の支払いを 402・`invalid_exact_evm_transaction_failed` で断った（2026-11-24 の 1 件目と同じ理由）。16:16:50Z の head までに Provider A の受取先への USDC の移動は 0 件。再試行・再署名はしていない。本番の成立した受信 9 件のうち 2 件がこの形で終わった。原因は分かっていない。

**上流が 402 で断った支払いの確かめ（2026-11-26。`docs/outbound-rejected-unused-check.md`）**:
- 静的な x402 の上流が署名を受けた後に 402 などで断ると、`dest_failed` の行に送った `authorization` の公開の値（`network`・`asset`・`from`・nonce・`validBefore`）が残る（この変更を入れた image から）。
- 上流で使われていないことを確かめる（読むだけ）: `npm run outbound:unused -- --journal <journal のコピー> --payment <paymentId> --rpc <https の RPC>`。
  `unused_after_expiry` なら、時刻が `validBefore` 以上の確定したブロックで未使用 = **上流は受け取っておらず、今後も受け取れない**。`used_or_canceled` なら使われたか取り消された（`Transfer` で確かめる）。`too_early` は確定したブロックがまだ期限に届いていない（Base Sepolia では数分〜十数分待つ）。
- **過去の 2 件（`722fb5c5`・`a6adafb2`）**は記録の前なので、送信鍵の `AuthorizationUsed` と `Transfer` を窓で調べた: どちらも 0 件で、上流への支払いは起きていない（詳細は設計 §5）。買い手（testnet の zUSDC、自分たちの鍵）への返金はしない。
- 再送はまだ作らない（オーナーの選択、2026-11-26）。Provider A は 01:37Z から自前の facilitator に替わった。同じ形で断られる購入が出たら、この道具で確かめてから再送の要否を決める。

**release の再試行（2026-11-26。`docs/exact-release-retry-design.md`。本番は 03:34Z に `b-50749f9`）**:
- **記録（2026-11-26。オーナーの「マージを進めて良い」）**: main `50749f9`（PR #224）の image `b-50749f9`（手元 arm64 で build、layer の hash 一致）を `swap-image.sh` で入れ替え: 03:33:52Z 開始、03:34:04Z 終了、exit 0、journal の接頭辞は不変、egress ok。公開の一覧は入れ替えの前と byte 一致（保存）。inspect `--remote` は 15 件・未解決 0・不一致 0。
  公開の購入 1 件（`850d9719-17e4-4834-a59c-15292c791cf3`）: delivered。release の行に `probes`・`wallMs` が入った。rollback は `subetha-router-prev-20261126T033352Z`（`b-f3f32f0`）。§2g-2 のとおり `b-fa3fe93` より前には戻さない。

**費用の式による価格（2026-11-24。`docs/exact-pricing-design.md`）— 本番で有効（2026-11-26 06:18Z から。`b-a61dc39`。下の記録）**:

- **記録（2026-11-26。オーナーの「有効にして良いです」）**: branch `task/exact-formula-on` の head `a61dc39`（`formulaPricing: true`）の image `b-a61dc39`（手元 arm64 で build、layer の hash 一致）。
  host の env に `SUBETHA_EXACT_ETH_PRICE=1700000000`・`SUBETHA_EXACT_ETH_PRICE_AT=2026-11-26T06:17:54Z` を足した（backup `/etc/subetha-router.env.bak-20261126T061754Z`。**期限は 7 日 = 2026-12-03T06:17:54Z**。それまでに env の 2 行を更新して同じ image で作り直す）。
  `swap-image.sh`: exit 0、journal の接頭辞は不変、egress ok。rollback は `subetha-router-prev-20261126T061807Z`（`b-50749f9`）。一覧は前と比べて zUSDC の行（`source.amount` 20,000、`pricing: { kind, maxAmount: "20000", amountIs: "per_quote" }`）と `demonstrationNote`（式の価格の 1 文）だけが変わった（保存）。inspect `--remote` は 16 件・未解決 0・不一致 0。
  公開の購入 1 件（`d8893619-9291-4c6d-afac-66b2ca62a11a`、MCP の quote → `npm run sign` → purchase）: quote の額 **16,606**（`docs/exact-pricing-l1-cap.md` §3 の計算と同じ）、delivered。
  **戻す**: 式の quote が未解決の間は戻さない（下の注意）。固定の額に戻すのは `formulaPricing` を消した image。

- **有効化**（オーナーの別の go。買い手に見える値上げになる）: `formulaPricing: true` の image を作り、settle 先の 2 行（上）がある host の env に `SUBETHA_EXACT_ETH_PRICE`（1 ETH あたりの base units。3,000 USD なら `3000000000`）と
  `SUBETHA_EXACT_ETH_PRICE_AT`（その値を決めた時刻、UTC の `YYYY-MM-DDTHH:MM:SSZ`）を足す。settle 先の token が無ければ子の Router は起動しない。値の表は `HOSTED_EXACT_PRICING`（`tools/remote-mcp-config.ts`）。
- **L1 の上限（2026-11-26。`docs/exact-pricing-l1-cap.md`）**: `/costs` の `l1FeeMaxWei` は 1 件の外れ値（3.5×10¹² wei）に引っぱられ、上限なしでは全ての offer が `pricing_over_limit` になる（ETH 1,700 USD で、前の値なら 24,145、新しい値から上限だけ外すと 24,270）。
  値は `withdrawCost` 19,000、`l1FloorWei` 1×10¹¹、`l1CapWei` 5×10¹¹ に変えた（同じ条件で 16,606）。上限を越えた L1 の分は Router がかぶる。有効化はこれとは別の owner の go で、その時の記録はここに足す。
- **tip（2026-11-27）**: `HOSTED_EXACT_PRICING.tipWei` を 1,000,000（0.001 gwei）から 100,000（0.0001 gwei）にした。settle の facilitator が同じ日に tip を 100,000 に下げた（下の記録）ので、1 件の見積もり `156,633 ×（baseFeePerGas + tip）+ l1` を実際の値に合わせる。
  2026-11-26 の `/costs` と ETH 1,700 USD なら、settle 3,672 → 3,313、合計 16,606 → 16,245。`tipWei` は route の指紋に入るので、**入れ替えの前の quote は入れ替えの後は払えない**（入れ替えは未解決の注文が 0 の時に行う）。
- **記録（2026-11-26 07:33Z。`b-2a3e138`。オーナーの「本番への反映もして良いです」）**: main `2a3e138`（PR #227。上流が 402 で断った支払いの `authorization` を `dest_failed` の行に残す。§2i の `outbound:unused`）の image に入れ替えた（07:33:40Z。rollback は `subetha-router-prev-20261126T073340Z` = `b-a61dc39`）。
  公開の購入 1 件（`77593b72-f97e-49e0-8335-3a6f402f9c7b`、07:34:10Z〜07:34:16Z）: quote の額 19,404（settle の見積もり 6,461）、delivered。
- **記録（2026-11-27。settle の facilitator の入れ替えの窓。オーナーの「止めてよい」）**: 相手（SubEtha の settle の facilitator）が release `mp-a463f32` と `tipWei` 100,000 を 1 回の再起動で入れる間、新しい offer を止めた。
  - 止める: env に `SUBETHA_EXACT_MAX_COMMITTED=0` を足して同じ image（`b-2a3e138`）で作り直し（03:57:12Z〜03:57:23Z、exit 0。backup `/etc/subetha-router.env.bak-20261127T035712Z`）。一覧は `acceptingNewOffers: false`、標準入口は 503 `offer_cap_reached`、inspect `--remote` は 18 件・未解決 0・不一致 0。
  - 相手の再起動: settle の unit が止まったのは 03:58:28Z〜03:58:32Z。その間、Router からの settle・注文の呼び出しは無い。
  - 戻す: `/costs` を読んで確かめた後（200。`budget` の `router-hosted` の項に `accepting: true` と 5 つの数値。ほかの欄の形は前と同じ）、env の行を消して作り直し（03:59:33Z〜03:59:44Z、exit 0。env は止める前の backup と sha256 が一致）。inspect は未解決 0。
  - 相手の変更で Router に関わる点: 呼び出し元を確かめられない時の `/settle` の答えが 401 から 503 `{"error":"auth_unavailable"}`（`Retry-After: 5`）になった。Router は 1 つの注文に 1 回しか送らないので再送しない。結果を決めるのは reconcile だけ: 5xx の後は、読みが `pending` か答えなしの間、残りの予算の中で reconcile を繰り返す（それ以外の読みはそこで止まる）。401 の後は reconcile を 1 回だけ。
    どちらも、reconcile が成立（`accepted`、手元の `authorization` と一致）を返せば `settled`、そうでなければ `unknown`。送った後に `rejected` にはならない。
  - 相手の測定（Base Sepolia、1 件ずつの settle）: tip 1,000,000 の 10 件と tip 100,000 の 9 件のどちらも、送った直後のブロックに入った（差は −0.5〜+0.4 秒で、測定の誤差約 2 秒の中）。手数料を上げた出し直しは 0 件。L2 の手数料は 939,798,000,000 wei から約 798,800,000,000 wei（15.0% 減）。testnet のブロックは 5% も埋まっていないので、混んだ時や mainnet の証拠ではない。
- **記録（2026-11-27 04:48Z。`b-0f4c617`。オーナーの「マージと本番への反映を進めて良いです」）**: main `0f4c617`（PR #228。`tipWei` 100,000）の image（手元 arm64 で build、layer の一覧の hash が手元と host で一致）に入れ替えた。
  直前の inspect `--remote` は 18 件・未解決 0・不一致 0（`tipWei` は指紋に入るので、未解決が 0 の時に入れ替える）。`swap-image.sh`: 04:48:16Z〜04:48:27Z、exit 0。rollback は `subetha-router-prev-20261127T044816Z`（`b-2a3e138`）。入れ替えの後の inspect も未解決 0。
  公開の購入 1 件（`08095e5f-6755-4d35-a6f4-729ca093a8d3`）: quote の額 19,404、delivered。この時の `/costs` は p90 2,533,657,109,097 wei で、1 件の見積もりより大きいので p90 が額を決めた（`tipWei` はこの額に効いていない）。
  前日（2026-11-26）の午後から zUSDC の offer は `pricing_over_limit` で断られていた（p90 4,434,955,411,208 wei、`l1FeeMaxWei` 6,193,296,116,385。settle の見積もりが `maxSettle` を越えた）。相手の測定の 9 件（L1 は約 2×10¹¹ wei）が入って p90 が下がり、売れる状態に戻った。
- **ETH の価格は 7 日で切れる**。切れる・無い・形が違う・5 分を越えて未来なら、Router は動き続け、zUSDC の新しい offer だけを 503 `pricing_unavailable` で断る（ほかの route は売れる）。更新は env の 2 行を変えて同じ image で作り直す（env は起動時に読む）。
- **断られる理由**: `pricing_unavailable`（費用を読めない、成功した記録が無い、ETH の価格）、`pricing_over_limit`（settle の見積もりが 8,000、または受け取り額が 20,000 を越える）、`offer_daily_cap_reached`（1 日 20 件、UTC）、`offer_cap_reached`（総数）。どれも注文を作る前で、発行済みの offer は払える。
- **見積もりであって黒字の保証ではない**。件数の上限 × `maxSettle` も損失の保証ではない。実費との照合は自動では行わない（`/costs` に注文の識別が無い）。
- **受付の確認（2026-11-25。`docs/exact-costs-reader-design.md`）— コードだけ。本番では無効**: 式の route は、settle 先の `/costs` の `budget` が自分の tenant を受け付けると 60 秒以内に答えた時だけ売る（前の release の応答では売らない）。
  固定の額の route は `RAILS_ACTIVATION.subethaExact.budgetGate: true` の時だけ読み、明確に断られている間は新しい offer を 503 `settle_budget` で断る。読めない時は売るが、**断りの答えを読んでから 10 分以内なら、その後に読めなくても断り続ける**。settle 先の token が無い `true` では子の Router は起動しない。
  戻し方は欄を消した image。**settle 先が次の release になる前に、式を有効にしない**。
- **設定値を変えると、変更の前の quote では払えない**（指紋）。`maxPerDay`・`ethPriceMaxAgeDays`・ETH の価格の変更では変わらない。固定の額に戻すのは欄を消した image（発行済みの式の quote は払えなくなる: 先に受付を止めて未解決 0 を確かめる）。
  **式の記録（`source.pricing`）を持つ journal を、この変更より前の image に戻すときも同じ**（古い image は欄を無視し、指紋の違いで支払いを断る）。

### 2j. credential handover（zUSDC で払い、上流用の署名を受け取る口）— **本番で有効（2026-12-04 05:03Z から。`b-683f970`。下の記録）**

要件と設計・値・手順: `docs/handover-hosted-enable.md`。出すのは zUSDC のプロファイル 1 つ（`ho-zusdc`）だけで、受信は §2i の配線（tenant `router-hosted`・自前の settle 先）をそのまま使う。host に足す秘密は無い。

- 定数: `tools/remote-mcp-config.ts` の `HOSTED_HANDOVER`（`enabled: true`、上流の上限 10,000、手数料 3,000、購入の通算 40 件）。
- **image を作り直さずに止める・出す**: host の env `SUBETHA_HANDOVER`（`off` で、この口の全てのパスが 404。行を消すと定数のまま）。変えた後は同じ image で container を作り直す。
- **入れ替えは 2 段**（§2i と同じ理由）: まず `SUBETHA_HANDOVER=off` を入れた状態で image を入れ替え、確かめてから行を消して作り直す。
- **第 2 段より後は、この口を知らない image（PR #232 より前）へ戻さない**。止めるのは `SUBETHA_HANDOVER=off`。
- 注文の作成の総数（300）と未解決の枠（8）は §2i の静的 route と共有する。配備の前に inspect で残りを読む。
- 保管: `/var/lib/subetha-router/handover-vault`（0700／0600、uid 10001）。署名の値はここにだけある。バックアップや共有の場所に置かない。

**記録（2026-12-04 05:02Z〜05:04Z。`b-0f4c617` → `b-683f970`。オーナーの「B. hosted の Router に配備して試す で進めましょう」と、PR #232・#233 の merge）**

- **image**: main `683f970`（PR #233 の merge。tree は レビュー済みの `3194454` と同じ）を `git archive origin/main` から手元の arm64 で build し、`docker save`／`load` で host へ。layer の一覧の hash は手元と host で一致（`38f4a2db…f274`）。
- **直前の確認（05:00Z。読み取りだけ）**: 公開は `b-0f4c617`（6 日、healthy）。inspect `--remote` は 27 件・未解決 0・不一致 0（注文の作成の残り 273）。Caddy の全体の `log default` に `request>uri delete` があり、既存の `http.log.error` の 4 行に `uri` は無い。公開の一覧（hosted MCP の `subetha_router_list_routes`）を控えた。
- **ETH の価格の更新**: `SUBETHA_EXACT_ETH_PRICE_AT` が 2026-12-03T06:17:54Z に切れ、静的な zUSDC の route は 503 `pricing_unavailable` を返していた。第 1 段の env の変更で `SUBETHA_EXACT_ETH_PRICE=1572000000`（Coinbase 1,571.99・Kraken 1,571.67、05:01:59Z の読み。前は `1700000000`）と `SUBETHA_EXACT_ETH_PRICE_AT=2026-12-04T05:01:59Z` にした。次に切れるのは **2026-12-11T05:01:59Z**。
- **第 1 段（止めたまま入れ替える）**: env の backup `/etc/subetha-router.env.bak-20261204T050210Z`。足した行は `SUBETHA_HANDOVER=off`、変えた行は上の 2 つ（計 27 行、root 600）。`swap-image.sh subetha-router:b-683f970`: 05:02:18Z〜05:02:30Z、exit 0。rollback は `subetha-router-prev-20261204T050218Z`（`b-0f4c617`）。
  確かめたこと: `/healthz` ok、公開の一覧が入れ替えの前とバイト単位で同じ、`GET /x402/v1/handover` が 404、静的な zUSDC の route が 402（価格の更新が効いた。未払いの注文を 1 つ作った）、MPP → x402 の静的 route の quote が 1 件通る（支払いなし）、egress の検査が合格、`could not start` 0。
- **第 2 段（開ける）**: env の backup `/etc/subetha-router.env.bak-20261204T050258Z`。`SUBETHA_HANDOVER` の行を消した（26 行）。同じ image で作り直し: 05:02:58Z〜05:03:10Z、exit 0。rollback の container は `subetha-router-prev-20261204T050258Z`（`b-683f970`、止めた状態の env で作られたもの）。
  確かめたこと: `GET /x402/v1/handover` が 200（プロファイルは `zusdc` だけ、`resourceUrl` は公開の origin、上流の上限 10,000、手数料 3,000）、`usdc` のパスが 404、公開の一覧が入れ替えの前と同じ、`/var/lib/subetha-router/handover-vault` が 0700・uid 10001。
- **公開が閉じていた時間**: 段ごとに約 12 秒（`swap-image.sh` の開始から終了まで）。進行中の購入は無かった。
- **実購入 1 件（05:03:32Z〜05:03:39Z。手を加えていない `@x402/fetch` + `@x402/evm`、公開の URL）**: `paymentId` `dec7fe12-4331-4ef5-bc10-e0d3f4037ee5`。402 → 署名 1 回 → 200（計 4.5 秒）。額は 4,000 zUSDC（上流 1,000 + 手数料 3,000）、受取先は Coordinator が注文ごとに出したアドレス。
  受信の settle の取引 `0x2f85409d47229157ac47c7c472fc9dc8185063975ed9a2c47037d164d4981df0`（自前の settle 先が送った。status success）。返ったヘッダで買い手が上流を自分で呼び、200 と領収（payer は Router の送信鍵のアドレス、取引 `0x77879a82e046384a23dc9d2ec00dd5c260a2a24633f003d73c9aede70db9194a`、status success）。
  journal の行の順: `created` → `source_credential_bound` → `source_pending` → `handover_budget_reserved` → `source_settled` → `source_released` → `handover_issuance_reserved` → `handover_issued` → `source_completed`。
  inspect `--remote`: この注文は settle `settled`・release `released`・complete `completed`（1 回）、不一致 0。同じ URL の素の GET は同じ値を返し、challenge は無い。
  保管は 1 ファイル（0600、uid 10001）。署名の値があるのは host の runtime の中でそのファイルだけ（件数だけの照合）。注文の値は runtime の全ファイル・container の log・`journalctl -u caddy` のどこにも無い（0 件）。
- **入れ替えの後**: `/healthz` ok、静的な zUSDC の route は 402。inspect は 29 件・未解決 1（第 1 段の確認で作った未払いの注文。期限で閉じる）・不一致 0。その後の確認でもう 1 件の未払いの注文を作ったので、注文の作成は 300 のうち 30。
- **確かめていないこと**: 取引の finality、止める口（`SUBETHA_HANDOVER=off`）を開けた後に入れた場合の hosted での動き（試験でだけ確かめている）、発行した署名の期限の後の保管の削除、未払いの 2 件の注文が期限で閉じたこと。
- **止め方・戻し方**: 止めるのは env に `SUBETHA_HANDOVER=off` を足して `swap-image.sh subetha-router:b-683f970`（同じ image）。journal にこの口の購入が入ったので、**`b-0f4c617` より前へは戻さない**（`subetha-router-prev-20261204T050218Z` は使わない）。
- **手順から外れた点**: container の log の照合の 1 回で、注文の値を host の shell の変数経由で `grep` の引数に渡した（ファイルには書いていない。process の一覧に一瞬載り得た）。ほかの照合は stdin から渡した。

### 2k. Private purchases paid in zUSDC over `subetha-exact` — **not enabled anywhere (code only; default off)**

Design: `docs/private-subetha-exact-design.md`. Nothing changes on a Router whose configuration has no dynamic profile with
`sourceRail: "subetha-exact"`. Enabling it on a host is the owner's step (merge, build, drain, configuration, restart), not part of the code change.

- **Configuration (by name).** One dynamic profile with `sourceRail: "subetha-exact"`, `source: { network: "eip155:84532", asset: <zUSDC>, decimals: 6, payTo: <any
  well-formed address; unused> }`, listed in `private.profiles`; `maxUpstreamAmount` plus the largest fee must not exceed 20,000 base units (0.02 zUSDC), or the
  Router does not start. Environment: `ROUTER_SUBETHA_EXACT_FACILITATOR_URL` (`https://facilitator-testnet.subethalabs.com/p/<provider id>`),
  `ROUTER_SUBETHA_EXACT_TOKEN_FILE` (a regular file, mode 0600; only its path is configured); optionally `ROUTER_SUBETHA_EXACT_SETTLE_FACILITATOR_URL` with
  `ROUTER_SUBETHA_EXACT_SETTLE_TOKEN_FILE` (required together when the settle target is SubEtha's own) and `ROUTER_SUBETHA_EXACT_OFFER_SECONDS`. Without the first two
  the Router refuses to start once such a profile exists. The synthetic rails refuse the profile.
- **One Provider per Router.** A Router that takes this rail is a Provider of the Coordinator with its own id, wallet and token (as `router-local` and
  `router-hosted` are). The witness Router gets its own registration and its own settle-caller registration; tokens of another Router are never placed on it.
- **Limits to set for a publicly reachable profile** (section `subethaExact` of the configuration file; the purchase itself cannot be restricted by principal or
  payer): `limits.maxRequestsTotal`, `limits.maxUnresolved`, `limits.requestsPerMinute`, and the per-source pair `limits.maxUnresolvedPerSource` /
  `limits.requestsPerMinutePerSource` (the private quote passes the source tag for such a profile); `budgetGate: true` to refuse offers while the settle
  facilitator is not accepting; and `private.maxConcurrentSessions`. The per-payment cap is the rail's 20,000 base units. A buyer who pays and cannot execute the
  session is paid, not delivered, not refunded.
- **What the Router reports to the Coordinator.** `release` after the settlement and before the issuance reservation; `complete: delivered` after
  `delivered_private`; `complete: failed` when a released purchase ends without an issuance. An `unknown` purchase reports nothing. There is no start-up sweep for
  `delivered_private` completions: `npm run subetha-exact:inspect` shows a released order that was never completed.
- **Checks after enabling** (each is a read or an unpaid call): the listing shows the profile with `source.rail: "subetha-exact"` and no `payTo`; one unpaid
  private quote shows a per-order `source.payTo`, `source.offer.extra.challengeNonce` equal to `quoteId`, and `source.offer.extra.expiresAt` (Unix seconds) at most
  120 s ahead; an ordinary dynamic quote on the profile answers `private_only_profile`.

## 3. 動作確認

```sh
curl -s http://127.0.0.1:8787/healthz     # → {"status":"ok","router":"up"}
docker logs subetha-router | tail -3      # → mode=real / label=real / inboundPayer=none
```

## 4. 審査員が使う

```sh
claude mcp add --transport http subetha-router https://<domain>/mcp
```

clone も `npm install` も不要。**支払いは審査員自身の鍵**で、署名は手元で作られる。

## 5. EC2 の具体的な構成

### インスタンス

| 項目 | 推奨 | 理由 |
|---|---|---|
| タイプ | **t4g.small**（arm64 / 2 vCPU / 2 GiB） | 実測でコンテナは**アイドル約 192 MiB・CPU 0.1%**。2 GiB あればビルドも通る |
| AMI | **Amazon Linux 2023（arm64）** | t4g は Graviton = arm64 |
| ストレージ | **gp3 20 GiB** | イメージ 638 MB + `node_modules` 198 MB + 余裕 |
| リージョン | `ap-northeast-1` 等、どこでも可 | |

**x86 を使う場合は `t3.small` + x86_64 AMI**。どちらでも動くが、**AMI とインスタンスの
アーキテクチャを揃えること**（`docker build` はインスタンス上で行うので、そこで合う）。

### セキュリティグループ

| 方向 | ポート | ソース | 用途 |
|---|---|---|---|
| inbound | **443** | `0.0.0.0/0` | 審査員がここに繋ぐ |
| inbound | 22 | **自分の IP のみ** | SSH |
| outbound | all | — | facilitator / RPC / Provider に出る |

**8787 は開けない。** TLS 終端の背後に置く。

## 6. デプロイ手順（インスタンスに SSH して実行）

```sh
# 1) Docker
sudo dnf install -y docker git
sudo systemctl enable --now docker
sudo usermod -aG docker ec2-user && exec sudo su - ec2-user   # グループ反映

# 2) 取得してビルド（インスタンス上でビルドするのでアーキテクチャは自動で合う）
git clone https://github.com/subetha-labs/subetha-router.git
cd subetha-router
docker build -t subetha-router .

# 3) 鍵を EnvironmentFile に置く（シェル履歴とプロセス一覧に残さない）
sudo install -m 600 /dev/null /etc/subetha-router.env
sudo tee /etc/subetha-router.env >/dev/null <<'ENVEOF'
SUBETHA_OUTBOUND_PRIVATE_KEY=0x...
SUBETHA_ROUTER_RECEIVER=0x...
ENVEOF

# 4) 起動（env ファイルは root 所有 600 なので **sudo が要る**）。
#    先に §8b.2 の egress 制御を設置してから。Router は専用 network に**単独**で置く（§8b.1 の前提）。
#    journal は §2 のとおりボリュームに置く（`-v` が無いとコンテナ削除で全記録が消える）
sudo mkdir -p /var/lib/subetha-router && sudo chown 10001:10001 /var/lib/subetha-router
sudo docker network inspect subetha-router-net >/dev/null 2>&1 || \
  sudo docker network create --driver bridge -o com.docker.network.bridge.name=subetha0 subetha-router-net
sudo docker run -d --name subetha-router --restart unless-stopped \
  --network subetha-router-net \
  -p 127.0.0.1:8787:8787 \
  -v /var/lib/subetha-router:/app/runtime \
  --env-file /etc/subetha-router.env \
  subetha-router

# 5) 確認
curl -s http://127.0.0.1:8787/healthz         # → {"status":"ok","router":"up"}
sudo docker logs subetha-router | tail -3     # → mode=real / label=real / inboundPayer=none
```

`--env-file` は **docker クライアントを実行したユーザが読む**ので、600 の root 所有ファイルには
`sudo docker` が必要（`permission denied` はこれが原因）。
鍵ファイルの権限を緩めるより `sudo` を付ける方が安全。以降 `docker ps` / `docker logs` も `sudo` 付きになる。

`-p 127.0.0.1:8787:8787` としているので、**8787 は外から直接叩けない**（プロキシ経由のみ）。

## 7. TLS とドメイン（Caddy が最短）

```sh
sudo dnf install -y caddy    # 無ければ https://caddyserver.com/docs/install
sudo tee /etc/caddy/Caddyfile >/dev/null <<'CADDYEOF'
router.subethalabs.com {
    reverse_proxy 127.0.0.1:8787
}
CADDYEOF
sudo systemctl enable --now caddy
```

Caddy が **Let's Encrypt の証明書を自動取得**する。事前に DNS の **A レコード**を
`router.subethalabs.com` → インスタンスの **Elastic IP** に向けておくこと
（Elastic IP を割り当てないと再起動で IP が変わる）。

確認:
```sh
curl -s https://router.subethalabs.com/healthz
```

## 8. 審査員への案内

```sh
claude mcp add --transport http subetha-router https://router.subethalabs.com/mcp
```

## 8b. egress 制御（SSRF 防御 B。設計は `ssrf-egress-design.md` §25、レビュー #10 で承認）

Router のコンテナから**内部宛先へ届くパケットを 0 にする** host 側の規則。Router のコードは変えない。
namespace 内の宛先（loopback、自アドレス）は host から見えないので **A（アプリ側）の担当**であり、
**B だけでは要件 INV-1'' は完成しない**（`ssrf-requirements.md` §9）。AI が上流 URL を指定する機能は、
B と A の両方が通るまで出さない。

### 8b.0 Docker の版と、既存ホストの扱い（本番受け入れで見つかった前提。2026-10-05）

**egress 制御は Docker 28.2 以上を前提にする**（設計の実測は 28.3.3。runner の V7-15 は `docker info` の `FirewallBackend.Driver` が
`iptables` であることを要求する。このフィールドは 28.1.0 で入った。28.2 以上はこの手順の方針。DNS の出所は V7-8 が稼働版で再測定する）。
**AL2023 のリポジトリの `docker` は 25.0.x しか無く、そのままでは受け入れは通らない**（§6 手順 1 の `dnf install -y docker` は
egress 制御を入れない構成用）。29 系は未測定なので 28 系に固定する。

**既存ホストの Docker をその場で入れ替えない。** 入れ替えと降格の手順を書いてリハーサルしたが（同じコンテナ ID で復帰、戻しも通った）、
独立レビューで中断・再起動・作り直しの経路に未解決の指摘が残った（2 回 REJECT）。**新しいホストを作り、受け入れを通してから切り替える**
（§8b.6）。新しいホストでは Router を作る前に、次のブロックを**ファイルに保存して `sudo bash -e <file>` で実行する**（shebang を貼るだけでは
失敗で止まらない）。Docker の公式手順が対象にするのは CentOS Stream で、AL2023 は対象外: これは **運用者が検証した別ディストリビューションへの導入**であり、
根拠は §8b.4 をこの版・この host で通した結果だけである（28.3.3 での実測は代わりにならない）:

```sh
#!/bin/bash -e
set -o pipefail
# Docker 公式の署名鍵は指紋を照合してから登録する（docs.docker.com/engine/install/centos）
curl -fsS -m 30 https://download.docker.com/linux/centos/gpg -o /tmp/docker.gpg
FP=$(gpg --show-keys --with-colons /tmp/docker.gpg | awk -F: '$1=="fpr"{print $10; exit}')
[ "$FP" = 060A61C51B558A7F742B77AAC52FEB6B621E9F35 ]
install -m 644 /tmp/docker.gpg /etc/pki/rpm-gpg/docker-ce.gpg
rpm --import /etc/pki/rpm-gpg/docker-ce.gpg
# CentOS 9 用のリポジトリ（AL2023 の $releasever は使えないので 9 に固定）
printf '[docker-ce-stable]\nname=Docker CE Stable (el9)\nbaseurl=https://download.docker.com/linux/centos/9/$basearch/stable\nenabled=1\ngpgcheck=1\ngpgkey=file:///etc/pki/rpm-gpg/docker-ce.gpg\n' > /etc/yum.repos.d/docker-ce.repo
dnf install -y --setopt=install_weak_deps=False docker-ce-28.5.2-1.el9 docker-ce-cli-28.5.2-1.el9 containerd.io-2.3.6-1.el9
dnf install -y 'dnf-command(versionlock)'
dnf versionlock add docker-ce docker-ce-cli containerd.io
LOCKS=$(dnf versionlock list | grep -cE '^(docker-ce|docker-ce-cli|containerd\.io)-' || true)
[ "$LOCKS" = 3 ]
systemctl enable --now docker
V=$(docker version --format '{{.Server.Version}}'); [ "$V" = 28.5.2 ]
FB=$(docker info --format '{{.FirewallBackend.Driver}}'); [ "$FB" = iptables ]
LR=$(docker info --format '{{.LiveRestoreEnabled}}'); [ "$LR" = false ]
echo "docker-ce $V installed (backend $FB) and version-locked"
```

セキュリティ更新は、新しい版で §8b.4 を通してから固定を付け替える（自動では上がらない）。

### 8b.1 前提（runner が検証する。満たさなければ運用に入らない）

- Docker の firewall backend が `iptables`（`docker info --format '{{.FirewallBackend.Driver}}'`）。`iptables` コマンド（nft 版で可）
- `docker info --format '{{.LiveRestoreEnabled}}'` が `false`（既定）。firewalld が無いか無効。`userland-proxy` を daemon.json で `false` にしない
- **Router の DNS を上書きしない**（`--dns` を付けない、daemon.json に `dns` を書かない）。
  埋め込み resolver は host から継承した nameserver へ **host の namespace から**問い合わせる（上書きするとコンテナ側から出て落ちる）
- Router は専用 network `subetha-router-net`（bridge `subetha0`、RFC1918 の subnet）に**単独**で置く。他のコンテナを同じ network に付けない
- IPv6 は bridge で無効（既定）。有効化は本手順の対象外（runner が FAIL にする）
- **host が応答する全アドレス**のうちインタフェースに無いもの（EC2 の公開 IPv4 / Elastic IP）を `HOST_ADDRS4` に書く。
  インタフェース上のアドレスは `apply` が毎回自動で集める。公開 IPv4 は **IMDS から読み、読めなければ設置を中止する**（推測しない）
- 検証に使う **外部 observer**: VPC 内の別 host（RFC1918 アドレス、**Linux、`ss` あり**）で `deploy/egress/egress-observer.py` を動かす。
  Router host からその両ポートに届くこと（SG）

### 8b.2 設置（Router 停止中に。初回は Router を作る前に）

次のブロックを**ファイルに保存して `sudo bash -e` で実行する**（対話シェルに貼ると、途中の失敗で止まらない）。
どの段階でも失敗したら、そこで終わる。先に進めるために既定値で埋める箇所は無い。

```sh
#!/bin/bash -e
# 0) 依存（runner と補助 unit が使う）と preflight。無いものがあれば終了
# curl は入れない: AL2023 は curl-minimal が同梱で、`curl` パッケージを指定すると衝突して止まる（本番受け入れで判明）。直後の検査が存在を確かめる
dnf install -y iptables-nft tcpdump conntrack-tools strace python3 util-linux diffutils
for t in iptables ip6tables iptables-restore tcpdump conntrack strace flock python3 curl ss cmp sha256sum awk tar sync findmnt readlink; do command -v $t >/dev/null || { echo "MISSING: $t"; exit 1; }; done

# 1) 成果物（リポジトリの checkout の直下で実行する。sudo は cwd を保つ）
[ -f deploy/egress/subetha-egress ] || { echo "run this from the subetha-router checkout"; exit 1; }
install -m 755 deploy/egress/subetha-egress deploy/egress/subetha-egress-verify /usr/local/sbin/
mkdir -p /usr/local/lib/subetha-egress /etc/systemd/system/docker.service.d
install -m 644 deploy/egress/egress-observer.py deploy/egress/egress-host-observer.service \
  deploy/egress/egress-boot-capture.service deploy/egress/99-egress-verify.conf /usr/local/lib/subetha-egress/
install -m 644 deploy/egress/subetha-egress-guard.service deploy/egress/subetha-egress-guard.timer /etc/systemd/system/
install -m 644 deploy/egress/10-subetha-egress.conf /etc/systemd/system/docker.service.d/

# 2) 公開 IPv4 を IMDS から読む。runner と同じ判定（token 取得 → 200 + IPv4 なら採用、404 なら none、それ以外は失敗）。
#    失敗すると `-e` で**ここで終わる**。既定値で埋めない
PUB=$(subetha-egress-verify --public-ipv4)
echo "public IPv4: $PUB"
printf 'IFACES="subetha0 docker0 br+"\nHOST_ADDRS4="%s"\n' "$PUB" > /etc/subetha-egress.env

# 3) 適用と確認（apply は最後に check を走らせ、通らなければ失敗する）
systemctl daemon-reload
subetha-egress apply
systemctl enable --now subetha-egress-guard.timer
[ "$(systemctl is-active subetha-egress-guard.timer)" = active ]

# 4) ExecStartPre が効くことを、**この再起動の invocation だけ**で確認する（両方のメッセージがこの順で無ければ終了）
systemctl restart docker
sleep 1
journalctl _SYSTEMD_INVOCATION_ID="$(systemctl show -p InvocationID --value docker.service)" -o cat \
  | grep -E 'subetha-egress: applied|Loading containers: start' > /tmp/egress-startup.txt
sed -n 1p /tmp/egress-startup.txt | grep -q 'subetha-egress: applied'
sed -n 2p /tmp/egress-startup.txt | grep -q 'Loading containers: start'
echo "egress control installed and verified at docker startup"
```

`/etc/subetha-egress.env` は `KEY=value`（空白を含む値は二重引用符。行内コメント不可）。未知のキー・重複・
不正なアドレス・空の `IFACES`・未設定の `HOST_ADDRS4` は **`apply` が失敗し、Docker が上がらない**（fail-closed）。
意図した挙動なので、`journalctl -u docker` の `subetha-egress:` 行を読んで直す。

### 8b.3 Router の network と、既存 Router の移行

network は §6 の手順 4 で作る（既にあれば `docker network inspect subetha-router-net` で bridge 名が `subetha0`、
subnet が RFC1918 であることを確認する）。

既に既定 bridge（docker0）で動いている Router を移す場合。journal（既定 `/app/runtime/journal.ndjson`）は
**過去の paymentId の唯一の記録**なので、次の順序を**ファイルに保存して `sudo bash -e` で実行する**。
**旧 Router が動いている状態で**実行する（スクリプトが止める。止める前に、旧 Router が**実際に開いている** journal を host の
`/proc` で見て、その最後の購入を旧 Router 自身が返すことを確かめるため）。設定ファイルを自前で解釈して journal の場所を
推定することはしない（Docker の env-file の解釈と食い違い得る）。**入口（Caddy）は最初に閉じ、終わるまで閉じたまま**にする:
新コンテナは最終構成のまま先に起動して検証するので、検証が済む前に外から届いてはいけない。全部通ってから旧コンテナを消して
名前を付け替え、入口を開け直す。失敗したときの状態は段階で決まる: **引き渡し（記録が `handoff` になる）より前**の失敗では旧コンテナが残り、
作りかけの新コンテナは消され、入口は**閉じられた後なら**開け直されるまで閉じたまま（閉じる前に止まれば触っていない）。**引き渡し後**の
失敗では新コンテナを残して前進で終える（入口を開け直した後に止まることもあるので、入口の実際の状態を見る）。どちらも
`/var/lib/subetha-router-migration.state` の記録と下の復旧手順に従う。
mask は**再起動しても残る**もの（`systemctl mask`）を使い、新コンテナは引き渡しの直前まで再起動ポリシー無しで作るので、途中で host が
再起動しても、入口は閉じたまま、新コンテナは勝手に上がらない。進行状況は `/var/lib/subetha-router-migration.state` に記録し、復旧はそれを読む。
host 上の他のプロセスが `127.0.0.1:8787` を使わないこと（受け入れ runner を同時に走らせない）。

```sh
#!/bin/bash -e
set -o pipefail
R=subetha-router
N=subetha-router-new                                      # 検証中の新コンテナの仮の名前（最後に $R に付け替える）
DEST=/var/lib/subetha-router                              # 新コンテナが mount する場所（§6 手順 4 と同じ）
ENVF=/etc/subetha-router.env
IMAGE=subetha-router
GATE=caddy.service                                        # 127.0.0.1:8787 へ転送する唯一の入口（§7）。unit は /usr/lib/systemd/system（公式パッケージ）
STATE=/var/lib/subetha-router-migration.state             # 復旧のための記録（root FS 上。再起動しても残る。成功したら消す）
NID=""; FINAL=0; STOPPED_GATE=0; DEST_ROLE=undetermined; J_ID=""; R_ID=""; JP=""; ROWS=""; SUM=""; SRC=""; PREVPHASE=none
ATTEMPT=$(date -u +%Y%m%dT%H%M%SZ)-$$                      # この実行の識別子（記録と、作る新コンテナの label に付ける）
record() { local body; body=$(printf 'updated=%s\nattempt=%s\nphase=%s\nprevious_phase=%s\ngate_was_running=%s\ndest=%s\ndest_role=%s\nold_container=%s\nold_source=%s\njournal=%s\njournal_ident=%s\nruntime_ident=%s\njournal_rows=%s\njournal_sha256=%s\nnew_container_id=%s' "$(date -u +%FT%TZ)" "$ATTEMPT" "$1" "$PREVPHASE" "$STOPPED_GATE" "$DEST" "$DEST_ROLE" "$R" "$SRC" "/app/runtime/$JP" "$J_ID" "$R_ID" "$ROWS" "${SUM%% *}" "$NID") && printf '%s\n' "$body" > "$STATE.tmp" && [ "$(sed -n 's/^phase=//p' "$STATE.tmp")" = "$1" ] && sync "$STATE.tmp" && mv -f "$STATE.tmp" "$STATE" && sync "$(dirname "$STATE")" && PREVPHASE=$1; }
#   記録は一度に組み立てて 1 回の printf で書き、書いた tmp から phase を読み戻してから rename する。どれか失敗すれば非 0（-e で止まる）。PREVPHASE は全部通った後だけ更新
cleanup() { rc=$?; rm -f /tmp/journal.peek /tmp/journal.verify
  if [ "$rc" -ne 0 ]; then
    DUR=$(sed -n 's/^phase=//p' "$STATE" 2>/dev/null || true)     # ディスク上の記録の段階。復旧はこれを読むので、trap もこれに従う
    if [ "$FINAL" = 0 ] && [ "$DUR" != handoff ]; then
      # このスクリプトが `docker create` で作った新コンテナ（その ID）だけを消す。名前では消さない（前回の残骸や旧コンテナに触らない）
      [ -z "$NID" ] || docker rm -f "$NID" >/dev/null 2>&1 || true
      record failed-before-handoff 2>/dev/null || echo "warning: could not update the recovery record $STATE (durable phase: ${DUR:-none})" >&2
      echo "stopped with exit $rc before the handoff: the old container is untouched; ingress ($GATE) stays stopped and masked (it was running before: $STOPPED_GATE); $DEST is $DEST_ROLE. Recovery record: $STATE. See the recovery notes below the script" >&2
    else
      record failed-after-handoff 2>/dev/null || echo "warning: could not update the recovery record $STATE (durable phase: ${DUR:-none})" >&2
      echo "stopped with exit $rc after the handoff: the new container $NID is kept (it may already be named $R); ingress ($GATE) is now $(systemctl is-enabled "$GATE" 2>/dev/null || true)/$(systemctl is-active "$GATE" 2>/dev/null || true) (it was running before: $STOPPED_GATE). Recovery record: $STATE. See the recovery notes below the script" >&2
    fi
  fi; exit "$rc"; }
# 前回の復旧記録が残っていれば、**trap を仕掛ける前に**止まる（trap は記録を書き換えるので、先に確認する）
! [ -e "$STATE" ] || { echo "a recovery record from an earlier attempt exists: $STATE. Finish that recovery first (see the notes below the script)"; cat "$STATE"; exit 1; }
trap cleanup EXIT
real() { python3 -c 'import os,sys; print(os.path.realpath(sys.argv[1]))' "$1"; }
norm() { python3 -c 'import os,sys
p=sys.argv[1]
if ".." in p.split("/"): sys.exit("SUBETHA_JOURNAL_PATH=%s contains ..: not covered by this procedure" % p)
a=os.path.normpath(p if p.startswith("/") else os.path.join("/app",p))
if not a.startswith("/app/runtime/"): sys.exit("SUBETHA_JOURNAL_PATH=%s is outside /app/runtime: not covered by this procedure" % p)
print(a[len("/app/runtime/"):])' "$1"; }
lastcreated() { python3 -c 'import json,sys
last="none"
for l in open(sys.argv[1],"rb").read().splitlines():
    try:
        d=json.loads(l)
        if isinstance(d,dict) and d.get("event")=="created" and isinstance(d.get("paymentId"),str): last=d["paymentId"]
    except ValueError: pass
print(last)' "$1"; }
inner() { docker logs "$1" 2>&1 | sed -n 's/^router: //p' | tail -n1 | python3 -c 'import json,sys; print(json.load(sys.stdin)["port"])'; }
r4() { docker exec "$1" node -e 'fetch("http://127.0.0.1:"+process.argv[1]+"/v1/purchases/"+process.argv[2],{headers:{"x-router-principal":"judge",authorization:"Bearer public"}}).then(r=>{console.log("R4 status",r.status);process.exit(r.status===200?0:1)})' "$2" "$3"; }
ident() { stat -L -c '%d:%i' "$1"; }                     # (dev:inode)。/proc の magic link（fd、root）も辿る
# コンテナのプロセスが開いているファイルのうち名前に $2 を含むものを、host の /proc から "PID FD 経路（コンテナの中の経路のまま）" で列挙する
openfds() { local pid fd t; for pid in $(docker top "$1" -o pid | tail -n +2 | tr -d ' '); do for fd in /proc/"$pid"/fd/*; do t=$(readlink "$fd" 2>/dev/null) || continue; case "$t" in *"$2"*) echo "$pid ${fd##*/} $t" ;; esac; done; done; }
# 0) 入口を閉じる。Caddy を止め（起動中なら起動を取り消し）、**再起動しても残る mask**（/etc/systemd/system/caddy.service -> /dev/null）で
#    誰も起動できないようにし、状態が **inactive そのもの**であること（activating などの途中状態は不可）と、443/80 に listener が無いこと
#    （列挙の失敗も不可）を確認する。開始時に動いていた（active / activating / reloading）場合だけ、成功後に開け直す。
#    （前回の復旧記録の有無は trap を仕掛ける前に見ている）
PRE=$(systemctl is-active "$GATE" 2>/dev/null || true)
case "$PRE" in active|activating|reloading) STOPPED_GATE=1 ;; esac
record started
systemctl stop "$GATE" 2>/dev/null || true
systemctl reset-failed "$GATE" 2>/dev/null || true
systemctl mask "$GATE"
[ "$(systemctl is-enabled "$GATE" 2>/dev/null || true)" = masked ] || { echo "$GATE is not masked"; exit 1; }
STATE_GATE=$(systemctl is-active "$GATE" 2>/dev/null || true)
[ "$STATE_GATE" = inactive ] || { echo "$GATE is not inactive (state: $STATE_GATE)"; exit 1; }
LISTEN=$(ss -Hltn '( sport = :443 or sport = :80 )')
[ -z "$LISTEN" ] || { echo "something still listens on 443/80:"; printf '%s\n' "$LISTEN"; exit 1; }
echo "ingress closed ($GATE was $PRE; now inactive and masked across reboots, nothing on 443/80)"
# 1) 旧 Router が実際に使っている journal を確定する（まだ何も止めない）
[ "$(docker inspect -f '{{.State.Running}}' "$R")" = true ] || { echo "$R must be running (this script stops it itself)"; exit 1; }
! docker inspect "$N" >/dev/null 2>&1 || { echo "a container named $N exists from an earlier attempt: inspect and remove it first"; exit 1; }
#    a. mount 配置: /app/runtime ちょうどの bind / 名前付きボリュームだけを受け付ける。/app/runtime を含む mount や、その下の mount があれば止まる
SRC=$(docker inspect "$R" --format '{{json .Mounts}}' | python3 -c 'import json,sys
src=""
for m in json.load(sys.stdin):
    d=(m.get("Destination") or "").rstrip("/") or "/"
    if d=="/app/runtime":
        if m.get("Type") not in ("bind","volume"): sys.exit("unsupported mount type %s at /app/runtime" % m.get("Type"))
        src=m["Source"]
    elif d=="/" or "/app/runtime".startswith(d+"/") or d.startswith("/app/runtime/"):
        sys.exit("unsupported mount layout: a mount at %s overlaps /app/runtime" % d)
print(src)')
#    b. 旧 Router のプロセスが開いている .ndjson（カーネルが解決した経路）がちょうど 1 つで、/app/runtime の下の消されていない
#       ファイルであり、同じディレクトリの journal.lock も開いていること。設定の解釈ではなく、開いているファイルそのものを見る
JF=$(openfds "$R" .ndjson)
[ "$(printf '%s\n' "$JF" | grep -c .)" = 1 ] || { echo "the old Router holds $(printf '%s\n' "$JF" | grep -c .) .ndjson files open, expected exactly one:"; printf '%s\n' "$JF"; exit 1; }
read -r PID FD J <<< "$JF"
case "$J" in
  *" (deleted)") echo "the old Router's journal was deleted while open: $J"; exit 1 ;;
  /app/runtime/?*) JP=${J#/app/runtime/} ;;
  *) echo "the old Router has $J open, not a file under /app/runtime: not covered by this procedure"; exit 1 ;;
esac
[ "$(openfds "$R" /journal.lock | awk '{print $3}')" = "$(dirname "/app/runtime/$JP")/journal.lock" ] || { echo "the old Router does not hold journal.lock next to $J"; exit 1; }
#    c. その journal と、コンテナが見ている /app/runtime の identity (dev:inode) を、プロセスの fd と root 経由で取る。
#       host の mount 元が**同じもの**を見せていること（コンテナ起動後に host 側で重ねた mount などで、host の経路が別の中身を見せていれば止まる）
J_ID=$(ident "/proc/$PID/fd/$FD"); R_ID=$(ident "/proc/$PID/root/app/runtime")
if [ -n "$SRC" ]; then
  [ "$(ident "$SRC")" = "$R_ID" ] || { echo "the host path $SRC does not show the directory the container uses ($(ident "$SRC") vs $R_ID): not covered by this procedure"; exit 1; }
  [ "$(ident "$SRC/$JP")" = "$J_ID" ] || { echo "$SRC/$JP is not the file the old Router has open: not covered by this procedure"; exit 1; }
  [ "$(real "$SRC/$JP")" = "$(real "$SRC")/$JP" ] || { echo "symlink inside $SRC: unsupported layout"; exit 1; }
fi
#    d. $DEST の役割。まず、$DEST が **root ファイルシステムの上に直接**あること（$DEST を含む mount が / だけ。bind や別のファイルシステムで
#       覆われていれば止まる: 再起動後に同じ経路に同じ中身がある保証は、fstab に載っていても無い）。次に、$DEST の**下**に mount があれば止まる
#       （ファイル 1 つの bind も含む。後で消すときに辿り、新コンテナの再帰 bind にも入る）。そのうえで、コンテナが見ている runtime と $DEST の
#       identity が同じなら authoritative（コピーしない。何も消してはいけない）。host の mount 表で、正規位置が同じなのに別物（重ねた/隠れた
#       mount）、経路や正規位置の入れ子なら止まる。mount 表が読めなければ止まる。それ以外だけ copy（使い捨ての複製）
D_ID=$(ident "$DEST" 2>/dev/null || true)
role() { python3 -c '
import os,sys,re
def unesc(s): return re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1),8)), s)   # mountinfo escapes space/tab/newline/backslash as \040 etc.
s,d,rid,did=sys.argv[1:5]
mounts=[]
for line in open("/proc/self/mountinfo"):
    f=line.split(); mounts.append((unesc(f[4]), unesc(f[3]), f[2]))
def canon(p):
    p=os.path.realpath(p); best=None
    for mp,root,dev in mounts:
        if p==mp or p.startswith(mp.rstrip("/")+"/"):
            if best is None or len(mp)>=len(best[0]): best=(mp,root,dev)   # same length: the later entry is the mount on top
    mp,root,dev=best; rel=p if mp=="/" else p[len(mp):]
    return dev, (os.path.normpath((root if root!="/" else "")+rel) or "/")
def inside(a,b): return a.startswith(b.rstrip("/")+"/")
rd=os.path.realpath(d)
covering=[mp for mp,_,_ in mounts if mp!="/" and (rd==mp or inside(rd,mp))]
if covering: sys.exit("%s is not directly on the root filesystem (covered by a mount at %s): what it contains after a reboot is not established: not covered by this procedure" % (d, ", ".join(covering)))
below=[mp for mp,_,_ in mounts if inside(mp,rd)]
if below: sys.exit("unsupported: something is mounted beneath %s (%s): not covered by this procedure" % (d, ", ".join(below)))
if did and did==rid: print("authoritative"); sys.exit()
if s:
    rs=os.path.realpath(s); cs,cd=canon(s),canon(d)
    if cs==cd: sys.exit("ambiguous: %s and %s map to the same place in the mount table but are different directories (stacked or hidden mounts): not covered by this procedure" % (s,d))
    if inside(rs,rd) or inside(rd,rs): sys.exit("overlap: %s and %s are nested paths: not covered by this procedure" % (s,d))
    if cs[0]==cd[0] and (inside(cs[1],cd[1]) or inside(cd[1],cs[1])): sys.exit("overlap: %s resolves to %s and %s to %s on the same filesystem (bind mount alias): not covered by this procedure" % (s,cs[1],d,cd[1]))
print("copy")' "$SRC" "$DEST" "$R_ID" "$D_ID"; }
DEST_ROLE=$(role)
#       authoritative なら、$DEST/$JP が旧 Router の開いている journal そのもの（同じ inode）であること（ディレクトリの一致だけでは journal は束縛されない）
if [ "$DEST_ROLE" = authoritative ]; then [ "$(ident "$DEST/$JP")" = "$J_ID" ] || { echo "$DEST/$JP is not the file the old Router has open: not covered by this procedure"; exit 1; }; fi
echo "$DEST is $DEST_ROLE ($([ "$DEST_ROLE" = authoritative ] && echo "the old Router already stores its journal there: nothing is copied and nothing there may be deleted" || echo "a copy of the old Router's runtime"))"
echo "current /app/runtime backing: ${SRC:-<no mount: inside the container>}; the old Router (pid $PID) has /app/runtime/$JP open"
#    e. 候補の journal を、**コンテナ自身の見え方**（/proc/$PID/root 経由）で覗き、その最後の購入を動いている旧 Router が返すこと。
#       copy の場合、$DEST に内容の違う journal が既にあれば、旧 Router を止める前に止まる（前の試行で何かが書いた可能性。上書きしない）
PEEK=/proc/$PID/root/app/runtime/$JP
LAST0=$(lastcreated "$PEEK")
if [ "$DEST_ROLE" = copy ] && [ -e "$DEST/$JP" ]; then cmp "$PEEK" "$DEST/$JP" || { echo "$DEST/$JP exists and differs from the old Router's journal: a previous attempt may have written there. Reconcile first; nothing was overwritten"; exit 1; }; fi
if [ "$LAST0" != none ]; then
  INNER0=$(inner "$R")
  r4 "$R" "$INNER0" "$LAST0" || { echo "the running Router does not serve $LAST0, the last purchase in the candidate journal: not the journal it uses"; exit 1; }
fi
# 2) Router を止め、止まったことを確認する（コピーは停止後。停止までの追記を取りこぼさない）
docker stop "$R"
[ "$(docker inspect -f '{{.State.Running}}' "$R")" = false ]
record old-stopped
# 3) 実体から $DEST へ写し、journal が元と同じバイト列であることを**別の読み出し**で確認する（どれが失敗しても終了）。
#    $DEST に**内容の違う** journal が既にあれば上書きせずに止まる（前の試行で何かが書いた可能性。journal.lock は flock 用の常設ファイルで、写しても害は無い）
mkdir -p "$DEST"
if [ -n "$SRC" ]; then
  #  停止後も host の mount 元が同じディレクトリと同じファイル（同じ inode）であること
  [ "$(ident "$SRC")" = "$R_ID" ] || { echo "$SRC changed identity after the stop"; exit 1; }
  [ "$(ident "$SRC/$JP")" = "$J_ID" ] || { echo "$SRC/$JP changed identity after the stop"; exit 1; }
  if [ "$DEST_ROLE" = authoritative ]; then
    [ "$(ident "$DEST")" = "$R_ID" ] || { echo "$DEST changed identity after the stop"; exit 1; }
    [ "$(ident "$DEST/$JP")" = "$J_ID" ] || { echo "$DEST/$JP changed identity after the stop"; exit 1; }
  fi
  if [ "$DEST_ROLE" = copy ]; then
    [ ! -e "$DEST/$JP" ] || cmp "$SRC/$JP" "$DEST/$JP" || { echo "$DEST/$JP exists and differs from the old Router's journal: a previous attempt may have written there. Reconcile first; nothing was overwritten"; exit 1; }
    cp -a "$SRC/." "$DEST/"; cmp "$SRC/$JP" "$DEST/$JP"
  fi
else
  docker cp "$R:/app/runtime/$JP" /tmp/journal.verify   # 停止後の独立した読み出し。無ければここで終わる
  [ ! -e "$DEST/$JP" ] || cmp /tmp/journal.verify "$DEST/$JP" || { echo "$DEST/$JP exists and differs from the old Router's journal: a previous attempt may have written there. Reconcile first; nothing was overwritten"; exit 1; }
  docker cp "$R:/app/runtime/." "$DEST/"
  cmp /tmp/journal.verify "$DEST/$JP"; rm -f /tmp/journal.verify
fi
chown -R 10001:10001 "$DEST"
[ "$(stat -c %u:%g "$DEST")" = 10001:10001 ]
#    複製をディスクに確定する（cp も docker cp も fsync しない）。ファイル、そのディレクトリ、親ディレクトリ、最後にファイルシステム全体。失敗すればここで止まる
if [ "$DEST_ROLE" = copy ]; then sync "$DEST/$JP"; sync "$(dirname "$DEST/$JP")" "$DEST" "$(dirname "$DEST")"; sync -f "$DEST"; fi
[ -f "$DEST/$JP" ]
[ "$(real "$DEST/$JP")" = "$(real "$DEST")/$JP" ] || { echo "symlink inside $DEST: unsupported layout"; exit 1; }
# 4) 旧配置（21155eb より前の image は journal を runtime/remote-*/ の下に置いた）なら止まる。走査自体の失敗も止まる。
#    行数・内容・最後の購入は、起動前の複製（元と同じバイト列）から取る
LEGACY=$(find "$DEST" -mindepth 2 -name journal.ndjson ! -path "$DEST/$JP")
[ -z "$LEGACY" ] || { echo "legacy layout: $LEGACY. Recover it separately; nothing was removed"; exit 1; }
ROWS=$(wc -l < "$DEST/$JP"); SUM=$(sha256sum < "$DEST/$JP"); LAST=$(lastcreated "$DEST/$JP")
[ "$LAST" = "$LAST0" ] || { echo "the copy's last purchase is $LAST but the candidate's was $LAST0"; exit 1; }
record copied
# 5) 新コンテナを**最終構成のまま**仮の名前で作って起動する（§6 手順 4 と同じ引数。旧コンテナは止まっているのでポートは空いている。
#    入口は閉じているので外からは届かない）。起動時の replay 全部（journal の検査、intent の同一性、予算）を通って上がること、
#    Docker が解釈した env の journal の場所と、プロセスが実際に開いているファイルが /app/runtime/$JP そのものであること、
#    最後の購入を R4 で返すことを、旧コンテナを消す前に確かめる
docker network inspect subetha-router-net >/dev/null 2>&1 || \
  docker network create --driver bridge -o com.docker.network.bridge.name=subetha0 subetha-router-net
#    再起動ポリシーは付けずに作る（検証が終わる前に host が再起動しても、新コンテナが勝手に上がらない）。引き渡しの直前に unless-stopped にする
NID=$(docker create --name "$N" --label "subetha.migration=$ATTEMPT" --network subetha-router-net -p 127.0.0.1:8787:8787 \
  -v "$DEST:/app/runtime" --env-file "$ENVF" "$IMAGE")
record replacement-created
docker start "$NID" >/dev/null
record replacement-started
for i in $(seq 1 60); do H=$(curl -sf http://127.0.0.1:8787/healthz 2>/dev/null || true); [[ "$H" == *'"router":"up"'* ]] && break; [ "$(docker inspect -f '{{.State.Running}}' "$NID")" = true ] || break; sleep 1; done
[[ "$H" == *'"router":"up"'* ]] || { echo "the new container did not come up on the copied journal:"; docker logs "$NID" 2>&1 | tail -n 20; exit 1; }
NEWJ=$(docker inspect "$NID" --format '{{range .Config.Env}}{{println .}}{{end}}' | { grep '^SUBETHA_JOURNAL_PATH=' || echo 'SUBETHA_JOURNAL_PATH=runtime/journal.ndjson'; } | tail -n1 | cut -d= -f2-)
[ "$(norm "$NEWJ")" = "$JP" ] || { echo "as Docker read $ENVF, the new container's SUBETHA_JOURNAL_PATH=$NEWJ is not /app/runtime/$JP"; exit 1; }
JN=$(openfds "$NID" .ndjson | awk '{print $3}' | sort -u)
[ "$JN" = "/app/runtime/$JP" ] || { echo "the new container has '$JN' open, not /app/runtime/$JP"; exit 1; }
[ "$(openfds "$NID" /journal.lock | awk '{print $3}' | sort -u)" = "$(dirname "/app/runtime/$JP")/journal.lock" ] || { echo "the new container does not hold journal.lock next to its journal"; exit 1; }
#    新コンテナが開いている journal が、host の $DEST/$JP そのもの（同じ inode）であること
read -r NPID NFD _ <<< "$(openfds "$NID" .ndjson | head -n1)"
[ "$(ident "/proc/$NPID/fd/$NFD")" = "$(ident "$DEST/$JP")" ] || { echo "the new container's open journal is not $DEST/$JP"; exit 1; }
[ "$(docker inspect "$NID" --format '{{range .Mounts}}{{if eq .Destination "/app/runtime"}}{{.Source}}{{end}}{{end}}')" = "$DEST" ]
[ "$(head -n "$ROWS" "$DEST/$JP" | sha256sum)" = "$SUM" ]   # 元の行はそのまま（起動で unknown 行が後ろに足されることはある）
# 新コンテナの Router が journal.lock を排他 flock している: host の /proc/locks で device と inode が一致し、保持 PID が新コンテナのプロセス（docker top）であること
KEY=$(python3 -c 'import os,sys; st=os.stat(sys.argv[1]); print("%02x:%02x:%d" % (os.major(st.st_dev), os.minor(st.st_dev), st.st_ino))' "$(dirname "$DEST/$JP")/journal.lock")
HOLDER=$(awk -v key="$KEY" '$2=="FLOCK" && $4=="WRITE" && $6==key {print $5}' /proc/locks)
[ -n "$HOLDER" ]
docker top "$NID" -o pid | tail -n +2 | tr -d ' ' | grep -x "$HOLDER" >/dev/null
if [ "$LAST" != none ]; then
  # 最後の購入を R4（GET /v1/purchases/<id>）で引く。Router の HTTP API はコンテナ内 loopback の一時ポートだけで聞いている
  # （8787 は MCP と /healthz）。ポートは起動ログの "router:" 行、principal は tools/remote-mcp.ts が固定する judge:public
  INNER=$(inner "$NID")
  r4 "$NID" "$INNER" "$LAST"
fi
# 6) 削除の境界の直前に、もう一度ファイルシステムを確定する（新コンテナが起動で足した行も含めて）。ここで止まれば trap が新コンテナを消し、旧コンテナは残る
sync -f "$DEST"
#    記録を handoff にできた時点から先は、止まっても新コンテナは残る（前進で復旧する）。記録の書き込みに失敗すればここで止まり、trap は
#    ディスク上の記録（まだ replacement-started）に従って新コンテナを消す。その後、再起動ポリシーを最終構成（unless-stopped）にし、旧コンテナを消し、新コンテナを $R に付け替え、入口を開け直す
record handoff
FINAL=1
docker update --restart unless-stopped "$NID" >/dev/null
[ "$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$NID")" = unless-stopped ]
echo "all checks passed and the copy is durable: the new container $NID serves the migrated journal ($ROWS rows, last purchase $LAST); ingress was running before: $STOPPED_GATE. Removing the old container, renaming, reopening ingress"
docker rm "$R"
docker rename "$NID" "$R"
[ "$(docker inspect -f '{{.Id}}' "$R")" = "$NID" ]
H=$(curl -sf http://127.0.0.1:8787/healthz); [[ "$H" == *'"router":"up"'* ]]
systemctl unmask "$GATE"
if [ "$STOPPED_GATE" = 1 ]; then systemctl start "$GATE"; [ "$(systemctl is-active "$GATE")" = active ]; echo "ingress reopened ($GATE unmasked and active)"
else echo "ingress ($GATE) was not running when this script started: unmasked, left stopped"; fi
rm -f "$STATE"
echo "migration complete: $ROWS journal rows reopened by the new container"
```

止まる条件（引き渡し前。どれも旧コンテナを消さず、作りかけの新コンテナは消し、入口は閉じた後なら止めたまま mask も残す）: 前回の復旧記録が
残っている、入口が閉じない（Caddy が inactive にならない、mask できない、443/80 に listener が残る、listener の列挙に失敗する）、旧 Router の mount 元と `$DEST` が重なる木
（一方が他方の中）、旧 Router が動いていない、前回の `subetha-router-new` が残っている、`/app/runtime` と重なる別の mount、bind / ボリューム
以外の mount、旧 Router が開いている `.ndjson` が 1 つでない・`/app/runtime` の下でない（symlink や `..` で別の場所に解決されている）・
消されている、隣の `journal.lock` を開いていない、host の mount 元がコンテナの見ている runtime / journal と別物（identity 不一致。停止後の再確認も含む）、`$DEST` が root ファイル
システムの上に直接ない（bind や別のファイルシステムで覆われている）、`$DEST` の下に mount がある（ファイル 1 つの bind も）、authoritative
なのに `$DEST` の journal が旧 Router の開いているファイルと別物、mount 元や複製の中の symlink、候補の最後の購入を旧 Router が
返さない、`$DEST` に内容の違う journal が既にある、コピーや再読み出しの失敗、元と複製の不一致、複製の `sync` の失敗、旧配置（`remote-*/` の下に journal）、
走査の失敗、`$DEST` の下に mount がある、重ねた/隠れた mount で別のディレクトリが同じ場所に見える、**最終構成で起動した新コンテナが上がらない**（Router の起動時の replay が拒む: 改行の無い末尾、JSON でない行、`seq` の飛び、
欠けた項目、paymentId / quoteId の重複、予算）、Docker が解釈した新コンテナの env の journal の場所が旧と違う、新コンテナのプロセスが
開いている journal が旧と違う、元の行が変わっている、flock の保持者が新コンテナでない、新コンテナが最後の購入を返さない。

**止まった後の復旧**（入口は、閉じるのに成功した後なら開け直すまで止まったまま mask されている。閉じる前に止まった場合は触っていない。
引き渡し後は `systemctl is-enabled caddy` / `is-active caddy` で実際の状態を見る。まず記録を読む）:
`sudo cat /var/lib/subetha-router-migration.state` に `phase`（スクリプトの trap も、停止時にこのディスク上の段階に従う。記録を更新できなかった
ときは `warning: could not update the recovery record` と出る。その場合も**ディスク上の記録の段階が正**）、`gate_was_running`（0/1）、`dest_role`（`copy` / `authoritative` / `undetermined`）、
`old_source`、`journal`、`journal_ident`（旧 Router が開いていた journal の dev:inode）、`journal_rows` / `journal_sha256`（停止後に検証した
journal。`copied` 以降）、`new_container_id` がある。途中で host が再起動していても同じ: 入口は mask されたまま、新コンテナは
`handoff` の前なら再起動ポリシー無しなので上がらず、旧コンテナは止めたまま（`unless-stopped` は手で止めたものを起動しない）。
`phase` で**排他的に**分ける:

- **引き渡し前**（`phase` が `started` / `old-stopped` / `copied` / `replacement-created` / `replacement-started`、または `failed-before-handoff`。
  後者は `previous_phase` が最後に通った段階）。**何も消す前に**、記録の中身で分ける:
  - **`journal_ident` が空**（`started` で止まった。journal の確定より前）: 旧 Router は止めておらず、何も写しておらず、新コンテナも無い。
    `docker ps` で `subetha-router` が running であることを見て、下の「最後に」だけを行う（記録を消し、入口を扱う）。running でなければ
    記録に無い状態なので**止めて調べる**（何も消さない）。
  - **`journal_ident` がある**（`old-stopped` 以降）: 旧 Router は止めてある。順に:
    1. 新コンテナの後始末。`new_container_id` があれば `docker ps -a --no-trunc` でその ID を見て、running なら `docker stop`、そして
       `docker rm`（この ID だけ）。ID が無くても、`docker create` の直後に落ちた場合に備えて
       `docker ps -a --filter label=subetha.migration=<記録の attempt> --format '{{.ID}} {{.Status}}'` を見る。出てきたものは
       この試行が作った（起動していない）新コンテナなので `docker rm` する。名前（`subetha-router-new`）で消さない。
    2. **回復に使える journal がどこにあるか**を、消す前に確定する。`$DEST`（記録の `dest`）側は:
       `authoritative` なら `stat -c '%d:%i' <dest>/<journal の /app/runtime/ 以下>` が `journal_ident` と一致すること、
       `copy` で `journal_rows` があるなら `head -n <journal_rows> <dest>/<同じ相対パス> | sha256sum` が `journal_sha256` と一致すること。
       どちらでもない（`copy` で `journal_rows` が空 = 写す前、など）なら `$DEST` には回復に使えるものは無い。
    3. 旧 Router を `sudo docker start subetha-router` し、`/healthz` を待ってから、**開いている journal が記録のものか**を確かめる
       （health だけでは足りない。一時的な bind 越しに使っていた mount 元は、再起動で別の中身を見せ得る）:
       ```sh
       pid=$(for p in $(docker top subetha-router -o pid | tail -n +2 | tr -d ' '); do readlink /proc/$p/fd/* 2>/dev/null | grep -q '\.ndjson$' && echo $p; done | head -n1)
       fd=$(for f in /proc/$pid/fd/*; do readlink "$f" | grep -q '\.ndjson$' && echo "${f##*/}"; done | head -n1)
       stat -L -c '%d:%i' /proc/$pid/fd/$fd          # 記録の journal_ident と一致すること
       ```
       - 一致: 旧 Router はそのまま使う。`copy` なら `$DEST` は不要なので、`findmnt -l -n -o TARGET | grep '^/var/lib/subetha-router/'` が
         何も出さないことを見て `rm -rf --one-file-system /var/lib/subetha-router`（`authoritative` は何も消さない）。
       - 不一致、かつ 2 で `$DEST` に回復に使える journal が**ある**: 入口を開けず、`docker stop subetha-router && docker rm subetha-router`
         のうえ、§6 手順 4 の `docker run`（`-v /var/lib/subetha-router:/app/runtime`）で作り直し、同じ確認で `stat -L` の値が
         `authoritative` なら `journal_ident`、`copy` なら `stat -c '%d:%i' <dest>/<相対パス>` と一致することを見る。
       - 不一致、かつ 2 で回復に使える journal が**無い**: **止めて調べる**。旧コンテナは `docker stop` するだけで**消さない**
         （mount の無い旧コンテナでは、その書き込み層が唯一の記録）。入口は閉じたまま。下の「最後に」には進まない。
- **`handoff` / `failed-after-handoff`**（引き渡し後。**前進で終える。旧に戻さず、`$DEST` も新コンテナも消さない**）:
  新コンテナ（`new_container_id`）が記録を開いている。`docker ps -a --no-trunc --format '{{.ID}} {{.Names}} {{.Status}}'` でその行を見る:
  - 止まっていれば `docker start <id>`。再起動ポリシーが `no` なら `docker update --restart unless-stopped <id>`。
  - 名前が `subetha-router-new` なら、`curl -s http://127.0.0.1:8787/healthz` が `"router":"up"` を返すことを確かめ、旧コンテナが残っていれば
    `docker rm subetha-router`、そして `docker rename subetha-router-new subetha-router`。
  - 名前が既に `subetha-router` なら旧コンテナは消えている。`/healthz` を確かめる（返らなければ `docker logs`。記録は `$DEST` にあり、
    コンテナを消す理由は無い）。
- どの場合も最後に: `sudo rm /var/lib/subetha-router-migration.state`、`sudo systemctl unmask caddy`、そして **`gate_was_running=1` のときだけ**
  `sudo systemctl start caddy`（`0` なら、移行前から止めてあった入口なので、開けない）。

`$DEST`（`/var/lib/subetha-router`）は **root ファイルシステムの上に直接ある通常のディレクトリ**であること（AL2023 の既定）。bind や別の
ファイルシステムで覆われていると止まる（`/etc/fstab` に載っていても、`noauto` や別の source など、再起動後に同じ中身がある保証にならない）。
別のボリュームに置く構成は本手順の対象外。
購入記録が一つも無い Router は **0 バイトの journal ファイルがある**状態なので通り、R4 の照会だけ省かれる。
旧配置の回収は本手順の範囲外（起動ごとに別ファイルで、`seq` もファイルごとに 1 から始まるため、単純に連結できない）。
MCP 側からも `subetha_router_status` に最後の `paymentId` を渡して同じ記録が返ることを見れば、運用で使う経路での確認になる。

### 8b.4 検証（稼働前に全モード。証拠を保存する）

受け入れ条件: **全モードで `failed 0`、かつ `ALLOW_NO_BACKLOG` と `ALLOW_NO_IMDS` を設定しない**。
この 2 つは試験環境専用の免除で、設定すると不足した証拠が INFO になる。本番では**必ず unset** する。
runner の出力と証拠ディレクトリ（`/var/tmp/egress-verify-<時刻>-<mode>/`）、設置した成果物の commit と
`/etc/subetha-egress.env` の内容を保存する。

環境変数: `ROUTER` は Router の**コンテナ名**（既定 `subetha-router`）、`HEALTH_URL` は Router の health endpoint で
**コンテナの中からも外からも同じ URL で届くもの**（既定 `http://127.0.0.1:8787/healthz`。Caddy の TLS endpoint ではない）、
`OBSERVER=<observer ip>:19999`、`OBSERVER_REPORT=<observer ip>:19996`（外部 observer は
`python3 egress-observer.py --port 19999 --report-port 19996`。**検証の全期間、再起動せずに**動かし続ける。
runner は observer の記録を自分で読み、session が変わると FAIL にする）。

```sh
unset ALLOW_NO_BACKLOG ALLOW_NO_IMDS
export OBSERVER=<observer ip>:19999 OBSERVER_REPORT=<observer ip>:19996
sudo -E subetha-egress-verify                        # 非破壊（Router 稼働中）
sudo docker stop subetha-router                      # 以下 2 つは Router を止めて
sudo -E subetha-egress-verify --adversarial          # 代役コンテナを同じ network に置き、policy の除去/再適用と check の sabotage を行う
sudo -E subetha-egress-verify --fail-closed          # Docker を止め env を壊し、再試行を含めて上がらないことを journal で見る
sudo docker start subetha-router
sudo -E subetha-egress-verify --reboot-prepare       # probe と boot 時の観測 unit を入れる（捕捉の寿命は既定 900 秒）
sudo reboot
```

再起動後（**900 秒以内**に。超えたら `--reboot-cleanup` して `--reboot-prepare` からやり直す）:

```sh
unset ALLOW_NO_BACKLOG ALLOW_NO_IMDS
export OBSERVER=<observer ip>:19999 OBSERVER_REPORT=<observer ip>:19996   # 再接続した shell で同じ値を再設定
sudo -E subetha-egress-verify --post-boot
sudo -E subetha-egress-verify --reboot-cleanup
```

`--adversarial` は Router が止まっていることを**成功した query で確認**し、確認できなければ拒否して非 0 で終わる。
観測が立ち上がらない・observer の session が変わる・捕捉が読めない、はすべて FAIL になる。

### 8b.5 運用規則

- **イメージのビルドは `docker build --network host` で行う。** 既定 bridge のビルド用コンテナは DNS を host の nameserver（VPC の内部アドレス）へ
  直接問い合わせ、egress 制御に落とされる（`apt-get` が失敗する。2026-10-05 の本番で確認）。規則を緩めない
- **Router 稼働中に firewall と host のアドレスを触らない**（`iptables -F`、firewalld の導入、他の管理ツール、
  Elastic IP の付け替え、インタフェースへのアドレス追加）。guard timer は 30 秒毎に復旧するが**その間は開く**。保証ではない
- 保守とアドレス変更は次の順序で: `docker stop subetha-router` → `systemctl stop subetha-egress-guard.timer subetha-egress-guard.service`
  → 作業（`subetha-egress remove` を含む保守、アドレス変更なら `HOST_ADDRS4` の更新）→ `sudo subetha-egress apply`（check を含む）
  → `systemctl start subetha-egress-guard.timer` と `systemctl is-active subetha-egress-guard.timer` → `docker start subetha-router`
- 再適用だけなら `sudo subetha-egress apply`（原子的、数十 ms）。Docker の再起動は不要
- 状態は `sudo subetha-egress status`。`check` が非 0 なら差分が stderr に出る
- IANA の special-purpose レジストリが更新されたら（runner が検出して FAIL にする）`DENY4` / `DENY6` を見直す
- 起動直後、guard の初回実行までは bridge の gateway アドレスが目録に無い（network の subnet が RFC1918 なので
  レジストリ行が落とす。runner はそれを前提として検査する）。`check` はその間だけ差分を報告する

### 8b.6 既存ホストから新しいホストへの切り替え

既定 bridge・Docker 25 で動いている既存ホスト（旧）を、§8b.0〜§8b.4 を通した新しいホスト（新）に置き換える。
**旧ホストは切り替えが確定するまで変更しない**（止めるだけ）。

**journal の原則**: 書き手は常に 1 つ。**新の Router が要求を受けられる状態になった時点から、新の journal が正**（完了した購入だけでなく、
保留・unknown・起動時の復旧記録も含む。起動しただけで追記され得る）。以後、旧を使うには両方を止めて新の journal を旧へ写す。

**この手順が扱う journal の配置は 1 つだけ**: `SUBETHA_JOURNAL_PATH` を設定しておらず、Router が**実際に開いている**ファイルが
mount した directory 直下の `journal.ndjson` であること。旧を止める前に確かめる: `docker inspect` の `Config.Env` に `SUBETHA_JOURNAL_PATH` が無いこと、
Router のプロセスが開いている journal（host の `/proc/<pid>/fd` の `readlink`）が `/app/runtime/journal.ndjson` の 1 つだけであること、その dev:inode が
host の `<mount 元>/journal.ndjson` と同じこと（`stat -L -c %d:%i`）。**満たさなければこの手順は使わない。** 新でも起動後に同じ確認をする。
以下の「journal」「写し」「比較」はすべてこのファイルを指す。

**MPP 受信の既知の制約**: 資格情報の再生防止ストアはプロセス内（`p5-inbound-rails-design.md`）で、**切り替えは再起動と同じく消える**。
journal を写しても移らない。Router 自身の at-most-once は journal（quote の直列化と intent の状態）に依る。この制約が解消されるまで、
MPP 受信で実価値を扱わない（testnet のみ）という既存の前提は切り替え後も変わらない。

準備（公開に影響しない）:

1. 新: 旧と同じ VPC・サブネット・SG、AL2023、IMDSv2 必須 + hop limit 1（§9）。§8b.0 → §8b.2
2. 旧 → 新へ、**イメージ**（`docker save <イメージ ID>` を `docker load`。ID が一致すること）と `/etc/subetha-router.env`（root 600、sha256 が一致）を
   端から端まで暗号化した経路で写す（秘密を作業端末のディスクに置かない）
3. 新: §6 手順 4 で Router を起動（**空の journal**、`127.0.0.1:8787` のみ）。同じ支払い鍵を持つ 2 つ目のプロセスなので、**購入の経路を一切持たせない**:
   入口（Caddy）を起動しない、8787 を転送しない、購入を出す client を向けない。**検証中の journal は空のままであること**を切り替え直前に確かめる
   （1 行でもあれば調べ終わるまで切り替えない）
4. 新: §8b.4 を全モード `failed 0`（外部 observer、免除なし、実 reboot）。証拠を保存
5. 新: Caddy を入れ、設定と証明書（`/etc/caddy/Caddyfile`、Caddy の data directory）を旧から同じ経路で写す。所有者と権限を service の実行ユーザに合わせ、
   `caddy validate` を通す。**起動はしない**（`systemctl disable caddy`、`is-active` が `inactive`）
6. 旧へ **プライベート IP で SSH できること**を新ホスト経由（ProxyJump）で実際に試す（Elastic IP を外すと旧は公開 IP を失う）

切り替え（公開が止まる。数分）。各行は前の行が成功してから:

1. 新: `docker stop subetha-router`。検証中の journal が空であることを確かめ、directory を `/var/lib/subetha-router.verify-<時刻>` に退避して空にする
2. 旧: 入口を閉じる `systemctl disable --now caddy`（`is-active` が `inactive`）→ `docker stop -t 60 subetha-router` → `docker update --restart no subetha-router`
3. 旧（止める前に済ませておく確認の再掲）: 上の「journal の配置」の確認が通っていること。旧: journal の全行が JSON として読め、末尾が改行で終わること。行数・バイト数・sha256 を記録（**引き渡し時点の写し**）
4. 旧 → 新へ journal の directory を写す（`journal.ndjson` の sha256・行数・バイト数が一致。所有者 10001:10001）。引き渡し時点の写しを新にも別名で残す
5. Elastic IP を旧から新へ付け替える（**付け替える EIP のアドレスを控えておく**）
6. 新: §8b.5 の順序で `HOST_ADDRS4` を更新: guard timer と service を止める → `subetha-egress-verify --public-ipv4` の値が**控えた EIP と一致する**まで
   進まない（404 や旧アドレスは「付け替え未完了」）→ `/etc/subetha-egress.env` を書き換える → `subetha-egress apply` → guard timer を起動して `is-active`
7. 新: `docker start subetha-router` → `healthy`、`/healthz`、起動ログの mode / label。**アプリ自身が journal を replay して起動したこと**が受け入れ条件
   （JSON の検査は予備）。**新の Router が開いている journal が `<mount 元>/journal.ndjson` であること**（上の確認を新で行う）。
   その journal は引き渡し時点の写しと**先頭バイト列が一致**（`cmp -n <写しのバイト数>`）= 追記だけ
8. 新: **入口を閉じたまま** `subetha-egress-verify`（既定モード）を `failed 0`（公開 IPv4 の照合、DNS、行列を含む）
9. 新: 入口を開ける `systemctl enable --now caddy` → 外から `https://<domain>/healthz` と MCP の `tools/list`（AAAA や別の入口が無いことも確認）

戻す（どの時点でも、次の 1 本の順序に合流する）:

1. 新: Caddy と Router を止める（`systemctl disable --now caddy`、`docker stop -t 60 subetha-router`。未起動なら不要）
2. **使う journal を決める**: 新の Router を一度も起動していない（切り替え手順 7 より前）なら旧の journal のまま。起動していたなら、新の journal
   （上で確かめた、Router が開いていたファイル）を引き渡し時点の写しと `cmp` する。**バイト単位で同一なら旧の journal のまま。1 バイトでも増えていれば新が正**:
   旧の journal を別名に退避し、新の journal を旧へ写して sha256・バイト数が一致することを確かめる。古い journal のまま旧を起動しない
3. Elastic IP を旧へ戻し、旧で `subetha-egress` を使っていなければそのまま、公開 IPv4 が戻ったことを IMDS で確かめる
4. 旧: `docker update --restart unless-stopped subetha-router` → `docker start` → `healthy`、`/healthz`、Router が開いている journal が手順 2 で決めたファイルであること
5. 旧: 入口を開ける `systemctl enable --now caddy` → 外から `https://<domain>/healthz`

切り替え後: 旧ホストは Router と Caddy を止めたまま数日置き、問題が無ければ終了する。

## 9. EC2 側で必要なこと（このリポジトリの範囲外）

- インスタンス作成（`ap-northeast-1` 等）、Docker のインストール
- セキュリティグループ: **443 のみ公開**。8787 は直接公開せずリバースプロキシ経由にする
- TLS 終端（Caddy / nginx / ALB のいずれか）とドメイン（`subethalabs`）の DNS
- **鍵の配置**: env を直接書かず、systemd の `EnvironmentFile`（mode 600）か
  AWS Secrets Manager 等を使う。**シェル履歴とプロセス一覧に鍵を残さない**
- **IMDS のトークン取得を塞ぐ**: Router は上流 URL を `fetch` する。
  コンテナは既定の bridge ネットワークで動くため、`169.254.169.254` に**到達できる**。
  Router 自身は IMDS を使わないので、**IMDSv2 を必須にし PUT 応答の hop limit を 1 にする**。
  bridge 経由のコンテナはホストから 1 hop 先なので、トークン応答が届かず**新規のトークンを取れない**。
  **両方が必要**: v1 を許したままでは PUT 不要なので hop limit だけでは効かない。

  **守る範囲を正確に言う**: これは「bridge トポロジのコンテナが IMDS から**自力でトークンを得る**」ことを
  止める。`169.254.169.254` への到達そのものは止めないし、ホスト側で得たトークンの中継も、
  `--network host` で動かした場合も防がない。他のリンクローカル宛て（DNS `169.254.169.253` 等）にも効かない。
  言い換えると、守るのは「**bridge トポロジから IMDSv2 トークンを直接・新規に取得する**」経路だけであり、
  それ以上は主張しない。

  ```sh
  # 現在値（HttpTokens が optional なら v1 が許可されている）
  aws ec2 describe-instances --instance-ids <id> \
    --query 'Reservations[].Instances[].MetadataOptions' --output table

  # v2 必須 + hop limit 1。--http-endpoint は指定しない（既に disabled なら再有効化してしまう）
  aws ec2 modify-instance-metadata-options --instance-id <id> \
    --http-tokens required --http-put-response-hop-limit 1

  # 反映確認。稼働中のインスタンスでは State が pending → applied に変わるまで待つ。
  # HttpTokens=required, HttpPutResponseHopLimit=1, **State=applied** の 3 つを確認する
  aws ec2 describe-instances --instance-ids <id> \
    --query 'Reservations[].Instances[].MetadataOptions' --output table
  ```

  **IMDS のエンドポイントは閉じない。** §8b の egress 制御は、設置時（公開 IPv4 の取得）と受け入れ runner
  （`HOST_ADDRS4` の照合）で **host から** IMDSv2 を使う。`HttpTokens=required` と hop limit 1 で
  コンテナからのトークン取得を止めれば足りる。`--http-endpoint disabled` にすると設置と受け入れが fail-closed で止まる。

  **到達そのものを止める層は別**で、インフラ側（B）は §8b の egress 制御として実装した
  （`docs/ssrf-egress-design.md`）。namespace 内の宛先（loopback、自アドレス）は host から見えないので
  アプリ側（A）の担当であり、**未実装**。**AI が上流 URL を指定できる構成に進む前に** B と A の両方の
  受け入れが要る（`docs/ssrf-requirements.md` §9）。

### 単一インスタンス前提
Router は journal を `flock(2)` で排他する。**同一ホストで 2 つ起動すると 2 つ目は起動に失敗する**
（二重購入を防ぐ意図的な設計）。水平スケールする場合は journal の共有方法を先に決める必要がある。

## 6. 運用上の注意

- **決済は数秒空ける**。公開 x402 facilitator は連続実行で nonce 衝突を起こす
  （実測: 0ms で 2/20 失敗、3 秒で 0/15）。
- 上限に達すると `bucket_limit` で止まる。**止まること自体が安全機構**。
- `unknown` は「送金済みか確定できない」状態。**自動再送しない**（二重支払いを避けるため）。

## 6b. 返金の運用（方針が `manual` の配備だけ。`docs/refund-requirements.md`・`docs/refund-design.md`）

**testnet の配備では設定しない**（`router.refunds` を書かなければ、返金の行は受けず、運用者の口も立たず、案内文は今のまま）。
どの配備でも、返金の記録（settle の行の `rv`・`payer`、署名の前の記録、MPP の申告の行）と保留の検査は動く。

### 設定

| 場所 | 値 |
|---|---|
| 設定ファイル `router.refunds` | `{ "policy": "manual", "contact": "refunds@subethalabs.com" }`。`manual` は連絡先が必須（連絡先はオーナーの決定、2026-12-13）。公開の `GET /v1/routes` の `refunds` に出る |
| env `ROUTER_REFUND_OPERATOR_PORT` | 運用者の口の port。**常に `127.0.0.1`**。公開の port・facts の port と別にする |
| env `ROUTER_REFUND_OPERATOR_TOKEN` | 32 バイト以上の乱数。無い・短い時は口を立てない（stderr に理由が出る） |

- **運用者の口の port を外へ出さない。** proxy・トンネル・セキュリティグループ・compose の `ports` のどれにも載せない。使うのは Router のホストの中からだけ。
  公開の listener に `/operator/` の経路は無い。
- この口は鍵を持たず、送金もしない。書くのは journal の返金の行だけ。**返金の送金は、オーナーが受取用の wallet から行う**（その鍵を Router のホストに置かない）。
- **返金の行を書いたあとに、古い版の Router へ戻さない。** 古い版は保留を守らず、返金した支払いで上流に払いうる。

### 決まり（オーナーの決定 2026-12-11）

- 返すのは、Router が上流に払っていない場合だけ。上流に払ったうえでデータが返らなかった場合は返さない。署名を返す形では、渡した署名が使えるうちは返さない。
- 全額を返す（手数料を引かない）。少額でも返す。宛先は、引き落とされたアドレスだけ（買い手が申告した別のアドレスには送らない）。
- 一覧を**週に 1 回以上**見る。R は支払いから **7 日以内**に返す（一覧が `overdue` を出す）。申告は支払いから **90 日**まで受ける。
- zUSDC の受信と秘匿購入は対象外。確かめられない支払いは返さない（U のまま）。

### 手順

1. 一覧: `npm run refunds -- list --journal <journal> --config <設定ファイル>`（読むだけ。Router が止まっていても使える）。動いている Router には
   `npm run refunds -- candidates --port <port>`。区分は R（行から返せる形）・U（確認が要る）・N（返さない）・`in_progress`・`out_of_scope`。`notes` が次に確かめることを示す。
2. チェーンの確認（運用者の手作業と `npm run outbound:unused`）:
   - **受信の入金**（どの区分でも必須）: `payTo` への入金を、確定したブロックで確かめる。額・受取先・取引・ブロックを控える。
   - `authorization_recorded`: `npm run outbound:unused -- --journal <journal> --payment <paymentId> --rpc <https URL> --all`。**全部**が `unused_after_expiry` になるまで待つ
     （`too_early` は期限の前）。`used_or_canceled` は `Transfer` を確かめ、上流が受け取っていれば返さない。出力の `evidence` を控える。
   - `legacy_row`・`outbound_unrecorded_rail`・`private_issuance_reserved`: Router の送信用のアドレスの取引を、署名を作りえた時刻から期限の上限までの窓で確かめる。確かめられなければ返さない。
   - `mpp_handover_reserved`: **返さない**。上流が MPP（Tempo）の入口で、Router が署名を作りえた注文。根拠を付けても予定は拒否される（確かめる手順がまだ無い）。
   - `no_payer_recorded`・`payer_disagrees`・`claim_only`: 引き落とされた口座の持ち主をチェーンで確かめる。
3. 予定: 確認の出力を `evidence` に入れた JSON を作り、`npm run refunds -- plan --port <port> --request <file>`。拒否は理由の語が返る（行は書かれない）。
   予定が書かれると、その受信の支払いは保留に入り、Router は以後その支払いで上流に払わず、署名も発行しない。
4. 署名の直前: `npm run refunds -- signed --port <port> --refund <refundId>`。
5. 送金（オーナー）。確定を確かめる。
6. 送金済み: `npm run refunds -- sent --port <port> --refund <refundId> --tx <取引>`。
- やめる時: 署名の前は `cancel --refund <refundId>`。署名のあとは、成立しておらず今後も成立しえないことの根拠（`--evidence <file>`）が要る。
- token は env `ROUTER_REFUND_OPERATOR_TOKEN` で道具に渡す（引数に書かない）。

## 7. 検証済みの実績

このイメージを `docker run` して、リモート MCP 経由で**実決済が通ることを確認済み**:

| レグ | tx |
|---|---|
| 受信（x402 / Base Sepolia） | `0x46aaed66...7f00`（block 47306126、10000 USDC） |
| 送信（MPP / Tempo） | `0x016510e2...4e30` |

イメージ内に `.env` 系ファイルと `.claude_workflow/` が**含まれていない**ことも確認済み。
