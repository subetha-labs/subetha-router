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
| T-9 | 文書と全体: README の節、`docs/zktls-router-acceptance.md` とは別の短い手順（ローカルで試す方法と、受取先を付け替える前に全ての authorization の期限を待つ運用の規則。D §5.3）、全試験（`npm test`、`npm run types`）を T-0 の基準と比べる、Codex の実装レビュー、指摘の反映、本書の実施の記録 | `README.md`、`docs/credential-handover-acceptance.md`、本書 | 基準から増えた失敗が無い。レビューが APPROVE（または APPROVE WITH CHANGES を反映） |

やらないこと: testnet の実購入、hosted への配備、`@subetha/payer`・MCP の購入の対応、上流が SubEtha v2・MPP・Solana、POST（R S-4〜S-9）。zUSDC の注文の上限を静的 route と分けるか（D §11）は、T-6 で今の adapter の上限をそのまま使い、結果を記録してオーナーに戻す。

## v1 → v1.1（Codex タスクレビュー 1 回目、REVISE）

| 指摘 | 対応 |
|---|---|
| must: 起動時の受取先の検査が未割り当て | T-7 に登録と両方の向きの検査・再起動の試験。T-9 に運用の規則 |
| must: 単独の合成の完了条件が無い | T-7（起動と照合）と T-8（両方の資産の wire）に追加 |
| should: T-4 の回帰の表 | 束縛の有無ごとに、一致は通り不一致は外への呼び出しの前に断る |
| should: T-6 が大きい | T-6a〜T-6d に分けた |
