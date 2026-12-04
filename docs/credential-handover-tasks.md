# 上流用の支払いの署名を返す購入（credential handover）タスク v1.1

入力: 要件 v2.4（R）、設計 v3.1（D）。オーナーの承認（2026-12-04「進めて良いです。実装まで進めてテストも進めて良いですよ」）: タスク分解・実装・ローカルの試験まで。
実購入（testnet）、push、PR、hosted への配備は含まない（別の承認）。
v1 は Codex（`gpt-6-astra`、CLI、`.claude_workflow/local/ch-tasks-review1.md`）で **REVISE**（must 2、should 2）。v1.1 は全件を反映した（末尾）。小さな訂正なので単独の再レビューはせず、実装のレビューの入力に含める。

各タスクは「実装 → その試験 → sabotage（対応する試験が落ちることを確かめて戻す）」で閉じる。順に行い、前のタスクの試験が通ってから次へ進む。
タスクごとに `npm run types` と、そのタスクの試験 + 隣の既存の試験を走らせる。commit はタスクごと（レビュー済みの差分）。実装の独立レビュー（Codex）は T-5 の後と T-9 で行う。

| # | 内容 | 触るファイル | 完了の条件 |
|---|---|---|---|
| T-0 | 基準の記録: 依存の導入（`npm ci`。`package.json` と lockfile は変えない）、`npm run types` と `npm test` の今の結果を記録（既知の flake を含む） | なし（記録は `.claude_workflow/local/`） | 基準の数字がある |
| T-1 | 設定: `router.handover` の解析と検査（D §2。プロファイル、`budget`、`limits`、期限、vault、`pay` の重複、destination は x402 の EVM、1:1 の組、USDC の専用の受取先の検査、zUSDC の額の上限）、`HandoverProfile`、`handoverAuthoritativeTermsOf` | `src/config.ts`、`tests/unit/handover-config.test.ts` | 無指定の config golden が不変。各検査の拒否の試験。sabotage: 専用の受取先の検査 |
| T-2 | store・intent・budget: `handover` 欄の専用の復元（`handoverFieldsOf`／`handoverInvalid`）、行 5 種（D §8）、`#issuedOrders`、`reserveHandoverIssuance`（`#consumedInbound` を秘匿と共有）、未決済の昇格の数、登録済みの受取先の集合、状態 `credential_issued` と射影、再起動の照合の状態の導出（保管の照合は T-6）、この口の予算の再生 | `src/core/{store,intent,budget}.ts`、`tests/unit/handover-store.test.ts` | D §8 の表の「行から導く状態」の全行。秘匿の予約との衝突。動的・静的の予算の再生がこの口の行を数えない。既存の store・budget の試験が無変更で通る。sabotage: 共有の集合、`dynamic` 欄を足した場合 |
| T-3 | 保管: `src/core/handover-vault.ts`（D §6: 0700／0600、一時ファイル → fsync → rename、枠、期限の削除、sha256 の照合、再起動の掃除と数え直し） | 新規 + `tests/unit/handover-vault.test.ts` | 枠の上限、壊れたファイル、一時ファイルの掃除、期限。sabotage: sha256 の照合 |
| T-4 | 受信 adapter と port: `CreateOfferRequest.entry` に `"handover"`; `x402.ts` の印 `handover`（`challengeNonce` 不要、`to`・`value`・`validAfter`・`validBefore` の手元の検査、nonce 自由、`checkSignature`、印の無い `createOffer` を拒む実体の option）; **全ての x402（EVM）の実体の preflight に `to` の検査**（D §5.3。R SR-H2 の例外）; `subetha-exact.ts` の印 `handover` を標準 offer と同じ規則に | `src/ports/inbound.ts`、`src/adapters/inbound/{x402,subetha-exact}.ts`、試験 | 印の無い offer の既存の試験が通る。**`to` の検査の表**: x402（EVM）の受信の今ある構成のそれぞれ（nonce 束縛が有効な実体 = 動的・秘匿、無効な実体 = 静的 route）について、受取先が一致する credential は今と同じに通り、違う credential は外への呼び出しの前に断られること。今の nonce 束縛の挙動は変えない。`to` の検査で結果が変わる既存の試験があれば差を記録して直す（R AC-13）。sabotage: `to` の検査、nonce の分岐 |
| T-5 | 送信 rail: `private-x402.ts` の中身を共有の関数に切り出し（運用者アドレスを引数に）、秘匿の rail は包み、この口の rail を作る口 | `src/adapters/outbound/private-x402.ts`（+ 新しい共有のファイル）、試験 | 秘匿の既存の試験が無変更で通る。受取先の無いプロファイルで `undefined` が集合に入らない。有料の送出 0 回（spy） |
| T-6a | core（注文）: `src/core/handover.ts` の注文の作成（D §4: 直列化、索引と値の寿命、`gen`、quote の受付と宛先ホストの lease、上流の読み取り、価格、受信の offer、控え、3 つの期限） | 新規 + `tests/unit/handover-core-order.test.ts`（偽の rail・偽の clock） | 同時の最初の GET が注文を 1 つだけ作る。値の再利用（期限切れ後は新しい注文、昇格後は不可）。`order_mismatch`。上限は外部接続の前（R AC-10 の該当分）。sabotage: 直列化 |
| T-6b | core（購入から settle まで）: D §5.1・§5.3・§5.5（購入の lease、digest、手元の検査、未決済の昇格の上限と保管の枠、昇格と結び付け、読み直し 1 回目、`source_pending`、verify、予算の予約、settle、再送・再開、入口をまたがない検査、USDC の注文どうし） | `src/core/handover.ts`、`tests/unit/handover-core-purchase.test.ts` | R AC-4（発行の前まで）・AC-5（402 と支払いの間）・AC-9 の core の分・AC-10。停止点ごとの再起動（`source_pending` の後に verify が再び送られない）。sabotage: `source_pending` を verify の後に、予算の予約を外す |
| T-6c | core（発行）: D §5.4・§6.4（release、読み直し 2 回目、`issueBy`、発行の予約、署名の直前の再検査、署名、ヘッダと寿命、保管 → 記録） | `src/core/handover.ts`、`tests/unit/handover-core-issue.test.ts` | R AC-3・AC-4（一意性、秘匿の予約との衝突）・AC-5（settle・release の間）・AC-8。journal の書き込み・fsync の失敗の注入。sabotage: 発行の予約を署名の後に、2 回目の読み直しを外す |
| T-6d | core（照合と報告）: D §8 の再起動の照合（行から導く状態 × 保管のファイル）、期限の削除、取り直し、zUSDC の complete の報告と起動時の掃き出し | `src/core/handover.ts`、`tests/unit/handover-core-recovery.test.ts` | R AC-6・AC-7 の core の分。D §8 の表の全行。sabotage: 予約あり・記録なしのファイルを残す |
| T-7 | HTTP と合成: `src/http/handover-entry.ts`（URL の検査、説明の応答、402、応答の表、記録の置き換え）、`app.ts` の分岐、`readable()` の分岐、入口をまたがない検査の印、一覧の 1 項目、**受取先の登録と起動時の検査**（D §5.3: 行 `handover_recipient_registered` を書く、今の既存の入口の受取先 × 過去のこの口の受取先、今のこの口の受取先 × journal の既存の購入の受取先、のどちらかに当たれば起動しない）、`main.ts` の合成（2 つの受信 adapter、`forOffer()`、送信 rail、門、守られた transport、予算、core、vault。`dynamic`・`private` 無しで動く） | `src/http/{handover-entry,app,projection}.ts`、`src/core/orchestrator.ts`、`src/main.ts`、`tests/wire/handover-http.test.ts` | R AC-7・AC-9・AC-11・AC-13。支払いヘッダ付きの全応答に challenge が無い。`handover` 無しで 404。受取先の付け替えを両方の向きで行って再起動すると起動しない。**`dynamic`・`private` の設定の無い構成**で実合成が起動し、照合が済むまで受付を開かない。sabotage: 409 → 402、持ち主の値の照合、起動時の検査 |
| T-8 | 実物のクライアントの wire: `@x402/fetch` + `@x402/evm`（hook なし）× 合成 facilitator（USDC・zUSDC）× x402 の Provider の fixture。受け取ったヘッダで上流が 200 と領収。再起動。入口またぎ（両方の向き、外への呼び出し 0 回）。canary。**`dynamic`・`private` の設定の無い構成でも、両方の資産で**同じ経路を通す（実合成、`forOffer()` の振り分け、守られた transport、再起動の照合） | `tests/wire/handover-client.test.ts`、`tests/wire/handover-restart.test.ts`、`tests/fixtures/`（要れば） | R AC-1・AC-2・AC-4・AC-12（資産ごと）。`src/` が `@x402/fetch` を import していない |
| T-9 | 文書と全体: README の節、`docs/zktls-router-acceptance.md` とは別の短い手順（ローカルで試す方法と、受取先のアドレスを入口の種類をまたいで使い回さない運用の規則。D §5.3）、全試験（`npm test`、`npm run types`）を T-0 の基準と比べる、Codex の実装レビュー、指摘の反映、本書の実施の記録 | `README.md`、`docs/credential-handover-acceptance.md`、本書 | 基準から増えた失敗が無い。レビューが APPROVE（または APPROVE WITH CHANGES を反映） |

やらないこと: testnet の実購入、hosted への配備、`@subetha/payer`・MCP の購入の対応、上流が SubEtha v2・MPP・Solana、POST（R S-4〜S-9）。zUSDC の注文の上限を静的 route と分けるか（D §11）は、T-6 で今の adapter の上限をそのまま使い、結果を記録してオーナーに戻す。

## v1 → v1.1（Codex タスクレビュー 1 回目、REVISE）

| 指摘 | 対応 |
|---|---|
| must: 起動時の受取先の検査が未割り当て | T-7 に登録と両方の向きの検査・再起動の試験。T-9 に運用の規則 |
| must: 単独の合成の完了条件が無い | T-7（起動と照合）と T-8（両方の資産の wire）に追加 |
| should: T-4 の回帰の表 | 束縛の有無ごとに、一致は通り不一致は外への呼び出しの前に断る |
| should: T-6 が大きい | T-6a〜T-6d に分けた |

## 実施の記録（2026-12-04）

冒頭の「実購入（testnet）、push、PR、hosted への配備は含まない」は、オーナーの 2026-12-04 の指示（ハッカソンの期間中は、testnet と秘密鍵を使う操作・検証を確認なしで進めてよい）で置き換わった: **testnet の実購入と task branch の push は範囲に入った。merge は入っていない**（オーナーの明示の指示が要る）。hosted への配備はしていない。

### タスクごとの commit（`5b0aef4..HEAD`、branch `task/credential-handover`）

| タスク | commit | 内容 |
|---|---|---|
| T-0 | なし | 基準の記録（`.claude_workflow/local/`、git の外） |
| T-1 | `71c2039` | 設定。単体 100 件 |
| T-2 | `2d7fa0b` | store・intent・budget。単体 29 件 |
| T-3 | `a6bb3f2` | 保管。単体 23 件 |
| T-5 | `f1e55b8` | 送信 rail の切り出し。単体 10 件 |
| T-4 | `d9851c5` | 受信 adapter と `to` の検査。単体 20 件。設計 §5.3・SR-H2 の訂正（`authorization` の無い payload はこれまでどおり通す） |
| レビューの反映 | `dc50606`、`c84e77c` | Codex 実装レビュー 1 回目（REVISE、must 3）: 保管の一時ファイルと枠、受取先を入口の種類をまたいで使い回さない規則、受信の資産の組の制約 |
| T-6a | `2f85d91` | core の契約と注文の作成。単体 62 件 |
| T-7b | `e040a98` | HTTP の入口。単体 145 件 |
| T-7a | `15e0ce2` | 合成の土台と受取先の登録・起動時の検査。単体 23 件 |
| T-6b | `d44b0ab` | 購入から settle まで。単体 50 件 |
| T-6c・T-6d | `66cc57d` | 発行、照合と報告。単体 85 件 |
| T-7c | `5b85734` | 配線。wire 12 件 |
| T-8 | `3806b39` | 実物のクライアントの wire と再起動。wire 35 件。後追いの修正 2 件 |
| T-9 | この記録を含む commit と、その直前の「レビュー 2 回目の反映」の commit | README の節、`docs/credential-handover-acceptance.md`、本記録 |

### T-8 の結果

- `tests/wire/handover-client.test.ts` 20 件、`tests/wire/handover-restart.test.ts` 15 件。計 35 件が通る（続けて 3 回）。`npm run types` は通る。
- 全体（`npm test`、1 回）: **失敗 6、成功 4853、skip 33**。失敗の内訳:
  - `tests/wire/guarded-transport.test.ts` の T-A5・T-A6・T-A8（3 件）: T-0 の基準にある失敗（`EADDRNOTAVAIL 127.0.0.2`。この機械の loopback の設定）。
  - `tests/unit/diagnostics-sink.test.ts` の p99 の計時（3 件）: 負荷による揺れ。単独では 45 件すべて通る。
  - この作業による失敗は無い。
- sabotage: 印の無い x402 の preflight の `to` の検査を外すと、この口の credential が静的 route の facilitator まで届く試験が落ちる。印のある preflight の検査を外すと、逆向きの試験が落ちる。どちらも戻した。

### T-8 で見つけて直したこと（`3806b39`）

| 件 | 直す前 | 直した後 |
|---|---|---|
| 起動時の complete の掃き出し（`src/core/orchestrator.ts`） | 既存の掃き出しがこの口の購入も拾い、再起動の後に Coordinator への complete の報告が 2 回届いた | この口の購入（`handover` 欄がある、または読めなかった）を既存の掃き出しから外した。報告は 1 回で、さらに再起動しても増えない |
| zUSDC の release の期限（`src/core/handover.ts`） | `acceptBy` を渡していた。`acceptBy` の間際に settle が済んだ購入は release の時間が残らず、`paid_data_unavailable` になった | 発行の期限 `issueBy` を渡す（設計 §4.2 のとおり）。同じ場面で 200 |

### タスクの記述からの差

- **T-8 の完了条件「`src/` が `@x402/fetch` を import していない」は、基準の commit の時点で成り立っていなかった**（送信 adapter の 4 ファイルが import している）。試験は、その 4 ファイルの集合を固定し、この口のファイルがそこに入っていないことを確かめる形にした。
- **「`dynamic`・`private` の設定の無い構成」にも静的 route が 1 本は要る**（`router.routes` は空にできない）。最小の構成は、x402 の USDC の静的 route 1 本 + `handover`。
- **zUSDC の注文は、`subetha-exact` の adapter の未解決の注文の上限（既定 3）を静的 route と共有する**。4 つ目の未払いの注文は 503。分けるかどうかは設計 §11 の未決の項目で、**オーナーの判断待ち**（試験の harness は上限を広げている）。
- ほかの principal の支払いなしの GET は 404 ではなく 402（その principal の新しい注文になり、先の注文については何も分からない。設計 §4・§7 のとおり）。404 になるのは、credential つきの GET と状態の読み取り。
- `validBefore` が offer の期限を越える credential の拒否の理由は `credential_mismatch`（`offer_expired` ではない）。試験は実際の値を固定した。
- 「照合が済むまで受付を開かない」は間接に確かめている（実物の入口は照合の後にしか listen しない。listen の時点で照合の行があり、残り物のファイルが消えていること）。

### 残っていること

- **Codex の実装の最終レビュー（T-6〜T-8 の差分。`gpt-6-astra`、CLI、`.claude_workflow/local/ch-impl-review2.md`）: REVISE**（must 2、should 1）。
  - must: 設定から `handover` の節を外して受取先を既存の入口に付け替えると、過去の受取先との照合を通らずに起動する → **反映**。照合は `handover` の設定の有無によらず必ず行う。
  - must: 上流の URL が journal と 409 の本文に入る → **反映しない**。要件が秘密にするのは注文の値だけ（FR-H14）で、URL を journal に残すのは設計どおり。409 は、その URL を自分で送った相手に返る。レビューの依頼文が要件より厳しく書いていた。URL のクエリに秘密を持つ上流の扱いは、ハッカソンの後の整理（要件 §6）に加える。
  - should: 別々の注文を同時に出すと未決済の昇格の上限を超える → **反映**。処理中の昇格を同期して数える。
  - 指摘が無かった範囲: settle の前に署名しないこと、予算の予約、発行の一意性、再起動で verify・settle を送り直さないこと、支払いヘッダ付きの応答に challenge が無いこと。
  - **反映の差分の再レビュー（3 回目、`.claude_workflow/local/ch-impl-review3.md`）: REVISE**（should 2）。受取先の照合の修正は指摘なし。昇格の上限の数え方に 2 件: 保管の枠の確保が投げると数が残る、`created` が store に入った直後に二重に数える。**どちらも反映**（途中の購入を paymentId の集合で持ち、store にまだ無いものだけを数える。枠の確保を `try/finally` の中に入れる）。二重に数える側は、順序を固定して再現する試験は書けておらず、上限に余裕がある同時の購入が断られないことの試験だけを足した。この反映は 4 回目のレビュー（`.claude_workflow/local/ch-impl-review4.md`）で **APPROVE**（指摘なし）。
  - 反映の後の全体の試験（`npm test`）: 6 件が失敗、4857 件が通過。失敗は基準の 3 件（`guarded-transport` T-A5・A6・A8）、負荷で揺れる `diagnostics-sink` の p99 の 2 件、`multirail-compose` の 1 件（単独では通過）。この口の変更によるものは無い。
- **testnet の実購入（2026-12-04）**: USDC は通過、zUSDC は未実施（Coordinator の tenant の登録が要る）。`docs/credential-handover-acceptance.md` §6。
- testnet の実購入（USDC・zUSDC）: `docs/credential-handover-acceptance.md` §6 に記録する。
- 再起動の試験は子プロセスを約 30 回起動する（約 22 秒）。停止点の検出は 20 秒の上限つきの待ちで、強い負荷の下では揺れる可能性がある。
- 上流の fixture は署名を自分では検証しない（試験が、記録された支払いを後から検証する）。
- **その後（2026-12-04）**: PR #232 を main に merge。hosted での有効化は PR #233（`docs/handover-hosted-enable.md`）、配備と zUSDC の実購入の記録は `docs/DEPLOY.md` §2j と `docs/credential-handover-acceptance.md` §6。
