# 上流に払っていない購入を手作業で返金する — タスク v2

入力: 要件 `docs/refund-requirements.md` v3（R）、設計 `docs/refund-design.md` v3（D）。
オーナーの承認（2026-12-11「タスク化に進む」）: タスク分解まで。**実装は、このタスク書をオーナーが確認してから始める。**
含まない（別の承認）: testnet の実購入、push、PR、hosted への配備、mainnet の操作、返金の送金。

各タスクは「実装 → その試験 → sabotage（対応する試験が落ちることを確かめて戻す）」で閉じる。順に行い、前のタスクの試験が通ってから次へ進む。
タスクごとに `npm run types` と、そのタスクの試験 + 隣の既存の試験を走らせる。commit はタスクごと（レビュー済みの差分）。実装の独立レビュー（Codex、`gpt-6-astra`）は T-6b の後と T-11 で行う。
書き手は 1 人で、タスクは表の順に 1 つずつ進める（`AGENTS.md` の「one writer」。受信と送信の adapter は wire の試験を共有するので、同時には進めない）。
**完了は 2 段**: T-11 までが「ローカルの実装の完了」。R §7 の受け入れのうち testnet の実購入が要る項は T-12 で、オーナーの許可のあとに行う。fixture で代えない。

| # | 内容 | 触るファイル | 完了の条件 |
|---|---|---|---|
| T-0 | 基準の記録: `npm ci`（`package.json` と lockfile は変えない）、`npm run types` と `npm test` の今の結果（既知の flake を含む）。`signTypedData` を呼ぶ箇所と、`source_settled`・`destination_pending` を書く箇所の一覧。返金の文言を持つファイル（Router と `packages/payer` の表示・schema）と、それを確かめている試験の一覧（T-10 の入力）。`mppx` が Tempo の検証済みの送り主を返すかの確認（D §3.1） | なし（記録は `.claude_workflow/local/refund/`） | 基準の数字、2 つの一覧、`mppx` の答えがある |
| T-1 | store（読む側）: `inboundKeyOf`（D §2）、索引 `inboundKey → paymentId`（`source_settled` の行から。intent の無い `paymentId` の行も早い return の前で扱う土台）、reducer が `payer` の Solana の形、`eventId`、`rv` を受ける | `src/core/store.ts`、`src/core/intent.ts`、新規 `src/core/inbound-key.ts`、`tests/unit/refund-inbound-key.test.ts` | EVM の大文字の hash が同じ鍵。形の違う値・表に無い network は鍵なし。古い journal の fixture がそのまま読める。sabotage: 小文字化を外す |
| T-2 | core（書く側）: `source_settled` に `payer`・`eventId`・`rv: 1`（静的 `orchestrator.ts`、動的 `dynamic.ts`、署名を返す形）。`SettleResult.settled` に `payer?`（port だけ。adapter は T-4）。**実行中の計数**（D §6.2 の 7: 受取先ごと、credential を受け取った処理の最初から関数の終わりまで。静的・動的・署名を返す形・秘匿購入） | `src/ports/inbound.ts`、`src/core/orchestrator.ts`、`src/core/dynamic.ts`、`src/core/handover.ts`、`src/core/private.ts`、新規 `src/core/activity.ts`、試験 | 3 つの経路の行に `rv` が入る。偽の rail が返した `payer` が行に入り、形の違う値は落ちる。計数が、昇格の前の動的な verify の最中と `created` のままの発行の最中に 1、例外で終わっても 0 に戻る。既存の journal の期待値は増えた欄だけを直す |
| T-3 | 送信: 署名の前の記録（D §4）。`signTypedData` の呼び出しを 1 つの関数にまとめ、その直前で `recordAuthorization`。option `authorizationRecord`（既定 `required`、callback が無ければ署名しない）。行 `destination_authorization`（`attempt` つき）と `handover_authorization`。秘匿購入の発行は `off`。起動の合成が静的・動的・署名を返す形に callback を渡す | `src/ports/outbound.ts`、`src/ports/private-outbound.ts`（`IssueCredentialArgs`）、`src/adapters/outbound/x402.ts`、`x402-dynamic.ts`、`x402-issue.ts`、`private-x402.ts`、`src/core/orchestrator.ts`、`src/core/handover.ts`、`src/core/store.ts`、`src/main.ts`、試験 | 記録の前に署名器が呼ばれない。記録の失敗で署名しない（`destination_authorization_unrecorded`／`handover_issue_failed`）。payload の不一致・期限・保管の失敗でも行が残る。署名を行に書いていない。秘匿購入の既存の試験が無変更で通る。sabotage: 記録と署名の順を入れ替える |
| T-4 | 受信 adapter の `payer`（D §3.1）: x402（EVM）、MPP（Solana）、x402（Solana。ATA に一致する時だけ）、MPP（Tempo。T-0 の答えに従い、`mppx` の値か receipt の読み取り 1 回・上限 3 秒） | `src/adapters/inbound/x402.ts`、`mpp-solana.ts`、`x402-svm.ts`、`mpp.ts`、それぞれの試験 | rail ごとに、検証できた時だけ値が返る。x402 Solana の ATA 不一致、Tempo の `Transfer` が 0 個・2 個・timeout で欄なし。どの失敗でも settle の結果が変わらない。sabotage: ATA の照合を外す |
| T-5 | 申告の行（D §5）: `recordInboundClaim`、行 `inbound_claim`、欄の上限、同じ鍵の重複、journal の時刻から数える量の上限（1 分 10 行、24 時間 1,000 行）、`claim:<inboundKey>` の索引。HTTP と MCP の入口で、MPP の credential を断る前に呼ぶ | `src/core/store.ts`、`src/http/app.ts`（と購入の core の関数）、`src/adapters/inbound/mpp.ts`・`mpp-solana.ts`（参照を読む関数）、試験 | 参照を読めた拒否で 1 行、同じ取引の 2 回目は 0 行。上限を超えると書かず、運用者向けの記録に 1 行残り、再起動しても数が戻らない。応答・状態・予算が変わらない。読めない封筒は書かない |
| T-6a | 返金の条件の判定（D §6.2 の 9 条件と §6.2b）を純粋な関数として: 入力は「その鍵を参照する購入の行」「`evidence`」「`policy`」「今と過去の受取先の集合」「実行中の計数」。どれも引数で受け取り、設定の配線（T-8）を待たない | 新規 `src/core/refund.ts`、`tests/unit/refund-eligibility.test.ts` | 9 条件と §6.2b の条件を 1 つずつ外して拒否（D §11 の列挙どおり）。読めない形の兄弟で拒否。sabotage: 条件 3、条件 9 の「すべての nonce」、Solana・MPP の送信の確認 |
| T-6b | store（返金）: 行 `refund_planned`・`refund_signed`・`refund_sent`・`refund_cancelled`、`planRefund`（T-6a の判定を同じ queue の中で呼び、T-2 の計数を読む）、`markRefundSigned`・`recordRefundSent`・`cancelRefund`、`#refundHolds`、起動時の厳しい検査 | `src/core/store.ts`、`tests/unit/refund-store.test.ts` | 同じ鍵に 2 つ目の予定が書けない。`cancel` の 2 つの道。replay で保留と索引が戻る。壊れた `refund_*` の行で起動が止まる。返金の行を書いても予算の数字が変わらない。計数が 0 でない間は拒否 |
| T-7 | core（保留、D §6.3）: `deliver` の最初、`destination_pending` の追記、`#reserveHandoverLocked`、`#reservePrivateLocked`。理由 `refund_hold` | `src/core/orchestrator.ts`、`src/core/store.ts`、`src/core/handover.ts`、`src/core/private.ts`、`tests/unit/refund-hold.test.ts` | 4 つの点で止まり、外への呼び出しが 0 回。`deliver` の検査のあとに予定が書かれた場合も `destination_pending` で止まる。再起動の回復が保留を破らない。sabotage: 4 つの検査を 1 つずつ外す |
| T-8 | 設定と運用者の口（D §7.1・§9）: `router.refunds { policy, contact }`、`http.refundOperatorPort`、env `ROUTER_REFUND_OPERATOR_TOKEN`、loopback の listener、5 つの経路（`candidates` の区分は、ここで `src/core/refund.ts` に置く関数が出し、T-9 の `list` が同じ関数を使う）、本文 16 KiB、`policy` が `manual` でなければ立てない | `src/config.ts`、新規 `src/http/refund-operator.ts`、`src/main.ts`、試験 | 無指定の config golden が byte 単位で不変。token なし・32 バイト未満の token・`policy: none` で listener が無い。応答と記録に credential・`ownerKey`・token が出ない。公開の listener に `/operator/` が無い。token の誤りで 401、定数時間の比較。`manual` で `contact` が無ければ起動しない |
| T-9 | 道具（D §7.2・§8）: `npm run refunds`（`list` は journal を読むだけ、`plan`・`signed`・`sent`・`cancel` は運用者の口へ）、区分の表、7 日を過ぎた R の印。`npm run outbound:unused` が `destination_authorization`・`handover_authorization` を読む | 新規 `tools/refunds.ts`、`tools/outbound-unused.ts`、`package.json`（script の行だけ）、`tests/unit/refund-list.test.ts` | D §8 の表の全行に fixture。既定が U（知らない形は R にならない）。古い journal がすべて U か範囲外。改行で終わらない最後の行を無視。`list` が排他を取らず、Router の動作中に読める。道具が鍵を読まず、RPC を呼ばない（import と通信の試験） |
| T-10 | 射影と文書（D §9、R FR-R8・FR-R9）: `status` の `refund` 欄、案内文の切り替え（`policy`）、`docs/credential-handover-requirements.md` の FR-H11・FR-H17、`docs/requirements.md` の FR-13・D-01、`docs/dynamic-upstream-requirements.md` §7、`docs/DEPLOY.md` の運用の節（手順、7 日・90 日、古い版へ戻さない、port を外へ出さない） | `src/http/projection.ts`、案内文を持つファイル（`src/mcp/tools.ts`、`src/mcp/server.ts`、`src/shared/payment-reasons.ts`、`src/core/handover.ts`、`src/core/private.ts`、`packages/payer/src/protocol/summary.ts`、`packages/payer/src/ui/render.ts`、`packages/payer/src/shim/server.ts`。T-0 で一覧を確定）、上の文書、それぞれの試験 | `policy: none` の応答と案内文が今と同じ。`manual` で `refund` の状態が出て、`to`・`evidence` が出ない。`manual` の配備で、無条件の「何も返金しない」の文（日本語・英語の両方。T-0 の一覧の 1 つずつ）が条件つきの文に置き換わっている。どちらの `policy` でも「上流が受け取ったあとにデータが返らなくても返金しない」の警告が残っている（肯定の試験）。連絡先の値は仮置きにせず、設定から読む |
| T-11 | 全体（ローカルの実装の完了）: wire の試験（D §11: 上流が断る → U → 未使用 → `plan` → `sent`。2 つ目の発行が進行中は拒否、予定のあとは `refund_hold`）、全試験を T-0 の基準と比べる、Codex の実装レビュー、指摘の反映、本書の実施の記録 | `tests/wire/refund-flow.test.ts`、本書 | R §7 の受け入れのうち、ローカルで示せる各項に、通った試験の名前が対応する。実購入が要る項は「T-12 待ち」と書く。実装レビューが APPROVE |
| T-12 | 実購入の受け入れ（**オーナーの許可のあとだけ**。範囲・額・チェーンを先に書いて確認をもらう）: testnet で x402（EVM）と MPP（Solana）の購入を行い `payer` が入ること、x402（Solana）と MPP（Tempo）がどちらになるか、上流が断った購入が一覧に出ること | なし（記録は本書と `.claude_workflow/local/refund/`） | R §7 の残りの項に実際の記録が対応する。返金の送金そのものはオーナーが行う |

## 要件との対応

| 要件 | タスク |
|---|---|
| FR-R1（返金先） | T-1、T-2、T-4 |
| FR-R2（署名の記録） | T-3 |
| FR-R3（古い行） | T-1（`rv`）、T-6a（条件 6）、T-9 |
| FR-R4（MPP の申告） | T-5 |
| FR-R5（U の振り分け） | T-9（`outbound:unused`）、T-10（手順） |
| FR-R6（一覧） | T-9 |
| FR-R7（返金の記録） | T-6a、T-6b、T-8 |
| FR-R7b（実行を止める） | T-2（計数）、T-6b、T-7 |
| FR-R8（申告の経路）・FR-R9（文の書き換え） | T-10 |
| SR-R1〜R6 | T-3（署名を行に書かない）、T-6a（宛先・1 回・全額）、T-6b（予算を戻さない）、T-8（口の隔離、credential・`ownerKey` を出さない）、T-9（道具が鍵と RPC を使わない）、T-10（射影に `to`・`evidence` を出さない） |
| R §7 の受け入れ | ローカルの分は T-11、実購入の分は T-12 |

## やらないこと

testnet の実購入（T-12 として分け、許可を待つ）、hosted への配備、mainnet の操作、返金の送金と鍵の操作（オーナーが行う）、D §12 の全項（自動の返金、zUSDC と秘匿購入の返金、Solana・MPP の上流の署名の記録、申告の検証、一部の返金、止めたままの書き込み、口の公開）。

## オーナーに戻す点

- 返金用の連絡先（R Q5）: T-10 までに値が要る。無ければ、設定の欄だけ作り、文書には「配備の時に設定する」と書く。
- T-0 で `mppx` が送り主を返さないと分かった場合: 購入ごとに RPC を 1 回足す（D §3.1）。足したくなければ、Tempo は「返金先の記録なし」のまま申告で受ける。どちらにするかを戻す。

## オーナーの決定（2026-12-13）

| 点 | 決定 |
|---|---|
| payer と MCP の文（下の 16） | mainnet では、見積もり → 購入の入口（静的 route・動的 URL・MCP の購入）を開けない。`@subetha/payer` は testnet 専用のまま。よって payer と MCP の文は変えない |
| 返金用の連絡先（R Q5） | `refunds@subethalabs.com`（同日、追って決定。今のドメインのまま、`SECURITY.md` の `contact@` とは別）。`manual` の配備で `router.refunds.contact` に設定する |
| MPP（Tempo）で受けた支払いの送り主 | RPC は足さない。返金先の記録なしのまま、申告だけで扱う（下の 10 のまま） |
| T-12（testnet の実購入） | 進めてよい。範囲・額・チェーンを先に書き、確認をもらってから行う |

### T-12 の支払いの範囲（オーナーの承認、2026-12-13）

| 項目 | 範囲 |
|---|---|
| ネットワーク・資産 | testnet だけ: Base Sepolia の USDC、Tempo Moderato の pathUSD、Solana devnet の USDC（と手数料の SOL）。mainnet は使わない |
| Router | 手元（127.0.0.1）で `task/refund-policy` の版。hosted・デモ機には配備しない。journal は新しい作業用のファイル |
| 鍵 | 既存の testnet 用の鍵（買い手と Router の送信）。値は記録・表示しない |
| 上流 | 自前の testnet の Provider。1 回 10,000（0.01） |
| 件数 | 計画 10 件、やり直しを含めて上限 12 件。1 件ずつ |
| 買い手の支払いの上限 | Base Sepolia USDC 0.05、Solana devnet USDC 0.06、pathUSD 0.03（手数料は別） |
| Router の送信の上限 | Base Sepolia USDC 0.08、pathUSD 0.03 |
| 内訳 | 受信レール 4 種 × 静的・動的の 8 件、上流が断る 1 件、署名を返す形で署名を使わない 1 件 |
| しないこと | 返金の送金、mainnet、hosted の変更 |
| PR のマージ | まだしない |

### T-12 の実施の結果（2026-12-13）

手元の Router（127.0.0.1、`task/refund-policy` の版、`router.refunds = { policy: "manual", contact: "refunds@subethalabs.com" }`、新しい journal）で 10 件。受信の facilitator は x402.org。鍵は 10 月の受け入れで使った testnet 用のもの（買い手の EVM・Solana、Router の送信）。faucet は使っていない。終わったあと Router は止めた。

| # | 受信レール → 上流 | 買い手の支払い | 結果 | 一覧（`npm run refunds -- list`） |
|---|---|---|---|---|
| 1 | x402（Base Sepolia USDC）静的 → MPP（Tempo） | 10,000 | delivered | N、`payer` あり |
| 2 | 同、動的 | 11,000 | delivered | N、`payer` あり |
| 3 | MPP（Solana devnet USDC）静的 → x402 | 10,000 | delivered | N、`payer` あり |
| 4 | 同、動的 | 11,000 | delivered | N、`payer` あり |
| 5 | x402（Solana devnet USDC）静的 → x402 | 10,000 | delivered | N、`payer` あり |
| 6 | 同、動的 | 11,000 | delivered | N、`payer` あり |
| 7 | MPP（Tempo pathUSD）静的 → x402 | 10,000 | delivered | N、`payer` なし（決定どおり申告で扱う） |
| 8 | 同、動的 | 11,000 | delivered | N、`payer` なし |
| 9 | x402（Base Sepolia USDC）→ Arc testnet の x402 の上流 | 10,000 | **delivered（想定と違う）** | N、`payer` あり |
| 10 | 署名を返す形（USDC、専用の受取先） | 11,000 | `credential_issued`。署名は使っていない | **U**（`authorization_recorded`）、`payer` あり |

- **9 は「上流が断る」を再現できなかった。** Router の送信鍵に Arc testnet の USDC の残高が無い前提で選んだが、残高があり、上流が通って Router が Arc testnet の USDC を 10,000 払った。**Arc testnet は承認した範囲のネットワークの一覧に入っていない**（testnet の少額だが、範囲の外の送信が 1 件あった）。ほかの起こし方は試していない。「上流が断る → U → 未使用」の流れは、合成レールの通しの試験（T-11）だけで確かめている。
- 10 の額は、範囲の表の見込み（2,000）ではなく 11,000（上流 10,000 + 手数料 1,000）。買い手の上限の内。
- 残高の動き（最小単位）: 買い手 Base Sepolia USDC −42,000（上限 50,000）、Solana devnet USDC −42,000（上限 60,000）、pathUSD −21,244（上限 30,000 + 手数料）。Router の送信 Base Sepolia USDC −60,000（上限 80,000）、pathUSD −20,000 と手数料（上限 30,000）、Arc testnet USDC −10,000（範囲の外）。
- 10 の署名は、期限のあと `npm run outbound:unused -- --all` で `unused_after_expiry`（確定したブロックの時刻が `validBefore` を過ぎてから。Base Sepolia の確定は 20 分ほど遅れるので、それまでは `too_early`）。
- 返金の送金はしていない。運用者の口（`/operator/refunds/*`）への書き込みもしていない（一覧と未使用の確認は読むだけ）。

## 実施の記録

基準（T-0、`origin/main` `5d6a70e`）: `npm run types` は通る。`npm test` は 4909 通過・4 失敗・57 skip。失敗は環境に依るもので、この変更の前からある（`tests/wire/guarded-transport.test.ts` の T-A5・T-A6・T-A8、`tests/wire/multirail-compose.test.ts` の 1 件。後者は通る回もある）。

| タスク | 状態 | 確かめたこと |
|---|---|---|
| T-0 | 済 | 基準の記録。署名の呼び出しは `x402.ts` の静的の署名者と `x402-dynamic.ts` の `createRebuildingSigner` の 2 か所。`mppx` は検証した Tempo の送り主を返さない |
| T-1〜T-3 | 済（`54f9711`） | 新しい試験 26 件。sabotage: 鍵の小文字化を外す、記録を待たずに署名する。全試験は基準と同じ失敗だけ |
| T-4 | 済 | x402（EVM）・MPP Solana・x402 Solana（送金元が authority の ATA の時だけ）で `payer` を返す。sabotage: ATA の照合を外す。**2026-12-14 に条件を足した**: Solana の 2 つは、取引の記録で送金元の token account の持ち主が署名者である時だけ（下の「R-o の反映」） |
| T-5 | 済 | 試験 15 件。sabotage: settle 済みの支払いとの照合を外す。全試験は基準と同じ失敗だけ（3 件） |
| T-6a | 済 | 試験 41 件。sabotage: 条件 3、「すべての nonce」、Solana・MPP の送信の確認 |
| T-6b | 済（T-4〜T-6b は `b2ab7b9`） | 試験 14 件 |
| T-7 | 済 | 保留の 4 か所（`deliver` の最初、`destination_pending` の追記、署名を返す形の発行の予約、秘匿購入の発行の予約）。理由は `refund_hold`。sabotage: store の検査を外す（4 件が落ちる）、`deliver` の検査も外す（core の試験が落ちる）。試験は `refund-hold` の 1 ファイルではなく、既存の 5 ファイルに足した |
| T-8 | 済 | `router.refunds`、env `ROUTER_REFUND_OPERATOR_PORT`・`ROUTER_REFUND_OPERATOR_TOKEN`、`src/http/refund-operator.ts`（loopback だけ、5 経路、16 KiB）。公開の listener に `/operator/` が無い試験 |
| T-9 | 済 | 区分（`classifyRefundCandidate`）、`npm run refunds`、`npm run outbound:unused -- --all`。区分の表の全行に試験。試験が「知らない種類が R に落ちる」を見つけ、既定を U に直した |
| T-10 | 一部 | 済: `status` の `refund` 欄、一覧（`GET /v1/routes`）の `refunds`（`manual` だけ）、署名を返す形の開示の差し替え（USDC の注文、`manual` だけ）、既存の要件 4 文書・`README.md`・`CLAUDE.md` の例外、`docs/DEPLOY.md` §6b。**していない**: 見積もりごとの動的な `disclosures`・`src/mcp/tools.ts`・`@subetha/payer` の文（下の 13） |
| T-11 | 済（ローカル） | `tests/wire/refund-flow.test.ts`（合成レール + 実際の運用者の口 + 道具）。全試験: 基準と同じ 4 件の失敗だけ（下） |
| T-12 | 済（9 を除く） | testnet の実購入 10 件（上の「T-12 の実施の結果」）。受信レール 4 種 × 静的・動的は delivered、`payer` は決定どおり。署名を返す形は U、期限のあと未使用。**「上流が断る」は再現できていない** |

設計の文面と違えた点（どれも厳しい側、または文面の誤りの訂正）:

1. 実行中の購入の計数は、受取先ごとではなく全体で 1 つ（store の `beginPurchase`）。別の受取先の購入が動いている間も予定を書けない。
2. 「署名の前の記録が必須」は、部品の既定ではなく本番の組み立て（`src/main.ts`）で指定する。部品だけを使う既存の試験が callback なしで動くため。core は常に callback を渡す。
3. network の種類は、設定の表ではなく CAIP-2 の形で決める（表から外した network の古い行も同じ鍵に読める）。
4. 静的・動的の `source_settled` の行に `eventId` は足していない（今までどおり）。
5. `rv` と署名の記録は `Intent` ではなく store の別の表（`PurchaseFacts`）に持つ（公開の射影に出さない）。`destination_pending` の行に印は足していない。
6. 申告の行の `network` の上限は 32 字ではなく 64 字。Solana の CAIP-2 は 39 字あり、32 字では Solana の申告が 1 行も書けない（設計 §5 の誤り）。
7. 申告を書くのは、買い手が自分で送出した形（Tempo の `hash` 型、Solana の `signature` 型）だけ。`network`・`asset`・`payTo` は credential の封筒の値（買い手の申告）。購入の結果が決まった後、その取引が settle 済みとして記録されていなければ書く。
8. 判定の関数は `src/core/refund.ts` ではなく `src/core/refund-eligibility.ts` に置いた。
9. `evidence.outbound` は購入を名指しした確認の並び（`paymentId` ごと）。`unused_after_expiry` は確認のブロックの時刻（`validBefore` 以上）が要る。`refund_sent` は `refund_signed` の後にだけ書ける。
10. MPP Tempo の受信は返金先を記録しない（`mppx` が返さない）。「オーナーに戻す点」の 2 つ目。
11. `evidence.unused` の 1 件は nonce だけでなく、network・asset・from・nonce の 4 つで署名を指す。同じ 4 つで期限の違う記録があれば、遅い方の期限を使う（store と道具の両方）。
12. 申告の行の量の上限は、呼び出し側の時計ではなく、store の queue の中の壁時計で数える。
13. 運用者の口の port は設定ファイルではなく env `ROUTER_REFUND_OPERATOR_PORT`（証人向けの facts の listener と同じ作り）。token は設定に写さず、`src/main.ts` が env から直接読む。
14. 道具の `list` は「store を開かない」ではなく、store の読むだけの写し（`IntentStore.replayReadOnly`）を使う。journal のファイルは開かず、排他も取らず、追記は全て失敗する。中断した購入を `unknown` に確定しないので、一覧では進行中に出る。連番（1 から、欠け・重複なし）は Router の読み込みと同じに検査する。`--config` が無いと静的な購入の受信レールを引けず、U（`source_rail_unknown`）になる。
15. 一覧は、settle の行が無いまま `unknown` で終わった購入（受信の settle の結果が不明）も U として出す（要件 §3.2・FR-R5）。
16. 見積もりごとの動的な `disclosures`・`src/mcp/tools.ts`・`@subetha/payer` の文は変えていない。`@subetha/payer` は `disclosures` を `strict()` の schema で検査しており、欄を足すと testnet の payer が壊れる。payer は testnet 専用。`manual` の配備の方針は一覧の `refunds` に出す。**mainnet の配備の前に、payer と MCP の文をどうするかを決める必要がある。**
17. 署名を返す形の status（`handover` の view）には `refund` の欄を出していない（静的・動的の `status` だけ）。
18. 通しの試験（T-11）は合成レール。実物の x402 クライアントでの確認は T-12。
19. 購入の入口は、計数を戻す処理を鍵つきの実行の中に入れ、今までと同じ Promise を返す（`.then`・`.finally` で作り直した版は、結果を待たない呼び出し側で未処理の失敗になり、`tests/wire/multirail-integration.test.ts` に基準に無いエラーが出ていた。T-5 の時点から出ていたのを T-11 の全試験で見つけて直した）。

全試験（T-11 の後、ほかに何も走らせない状態で）: `npm run types` は通る。`npm test` は 5071 通過・4 失敗・57 skip。失敗は基準と同じ 4 件（`tests/wire/guarded-transport.test.ts` の T-A5・T-A6・T-A8、`tests/wire/multirail-compose.test.ts` の 1 件。環境に依る）。未処理のエラーは 0。Codex のレビューを同時に走らせた回は、時間の上限を見る試験が追加で落ちた（`diagnostics-sink` の p99、`mcp-ingress` の 408、`sign-diagnostics-entry` の「送出の後に応答が止まる」。どれもこの変更が触っていないファイルで、単独の回では通る。基準の版で同じ負荷をかけた確認はしていない）。

実装の独立レビュー（`gpt-6-astra`、Codex CLI、read-only。生の出力は `.claude_workflow/local/refund/impl-review-*`）:

| # | 範囲 | 結果 |
|---|---|---|
| I-1 | T-1〜T-3 | **APPROVE**（推奨 2 点を反映） |
| I-2 | T-4〜T-6b | **CHANGES_REQUIRED**（必須 3 点: 未使用の確認が nonce だけで照合、申告の上限が呼び出し側の時計、再生が拒む行を書きうる）。反映 |
| I-3 | 同（読み直し） | **CHANGES_REQUIRED**（必須 1 点: 署名の記録の重複の判定が 2 欄だけ）。反映 |
| I-4 | 同（読み直し） | **APPROVE** |
| I-5 | T-7〜T-11 | **CHANGES_REQUIRED**（必須 4 点: `--all` が壊れた行を飛ばす、重複で期限の遅い方を落とす、`list` が連番を見ない、settle の結果が不明の購入が一覧に出ない。推奨 1 点: 保留の試験が再起動していない）。反映 |
| I-6 | 同（読み直し） | **CHANGES_REQUIRED**（必須 1 点: `--all` が `patch` の形の壊れた行をまだ飛ばす。ほかの 4 点は解決）。反映 |
| I-7 | 同（残り 1 点の読み直し） | **APPROVE**（指摘なし） |

## 独立レビューの記録

| # | 日付 | reviewer | 結果 |
|---|---|---|---|
| K-1 | 2026-12-11 | `gpt-6-astra`（Codex CLI、read-only。v1） | **CHANGES_REQUIRED**（必須 3 点: 実購入の受け入れが割り当てられていない、T-3 と T-4 の同時進行は「書き手は 1 人」に反する、「返金しない」の grep は残すべき警告と矛盾する。推奨 3 点: 依存の境界、ファイルの割り当て、SR の完了条件）。**v2 で反映** |
| K-2 | 2026-12-11 | `gpt-6-astra`（v2 の読み直し） | **APPROVE**（妨げにならない指摘 2 点: T-10 の payer の schema と試験の名前、T-0 に文言の一覧。後者は反映、前者は T-0 の一覧で確定する） |
| R-n | 2026-12-14 | **`gpt-6.3-astra`**（Codex CLI の既定が替わった。オーナーの指示で、branch の全体を新しいモデルで見直し） | 1 回目 **CHANGES_REQUIRED**（必須 3・推奨 5・整理 5）→ 2 回目 **CHANGES_REQUIRED**（必須 2・推奨 3）→ 3 回目 **CHANGES_REQUIRED**（**残る必須は 1 つ: Solana の返金先の持ち主**。推奨 1: 鍵を作れない settle の保留を orchestrator の段でも試験する）。下の「R-n の反映」 |
| R-o | 2026-12-14 | `gpt-6.3-astra`（Solana の返金先の持ち主の確認） | 1 回目 **CHANGES_REQUIRED**（必須 1: 古い版が書いた Solana の返金先への予定に署名できる。推奨 2: 読みの期限を実時間でも切る、要件の文）→ 2 回目 **APPROVE WITH CHANGES**（推奨 1: 申告から書いた予定に後から購入が結び付く場合）。指摘はすべて反映。最後の 1 件の反映の後の読み直しはしていない。下の「R-o の反映」 |

## R-n の反映（2026-12-14）

新しいモデルでの見直しで、古いモデルの各ゲートが見落とした点が出た。**直したもの**（どれも厳しい側）:

1. **settle の取引の参照が正規の形でない購入**: `0x` の無い 64 桁の hex は同じ取引として索引に入れる（`settledInboundKeyOf`。買い手の申告・運用者の依頼の検査は正規の形のまま）。それでも鍵を作れない settle 済みの購入があれば、同じ受取先への「購入の無い支払い」の予定は書けない（`claim_ambiguous_settlement`）。逆の順（予定が先）では、鍵を作れない購入は**同じ受取先に予定があれば保留**（`refundHeldPayment`）。直す前は、届けた購入の支払いを申告の形で返せ、予定のある支払いの購入が上流へ進めた。
2. **購入の無い支払いの範囲**: zERC20 の資産は範囲外。「知っている受取先」は、範囲内の購入（受信が x402・mpp）と、受信が x402・mpp の route・プロファイルのものだけ（静的 route の無指定は `subetha` = 範囲外）。直す前は、zUSDC の受取先への別の取引で予定を書けた。
3. 購入のある予定で、根拠の `inbound.from`・`inbound.asset` が申請と食い違えば拒否。
4. 一覧の返金先は、判定と同じ見方（EVM は大文字・小文字を区別しない）で 1 つにまとめる。
5. 道具（`npm run refunds`）の JSON の読み取りの失敗は固定の文言（入力の一部を出さない）。

**R-n の時点で残っていた必須: Solana の返金先（解決済み。オーナーは 2026-12-14 に (a) を選んだ。実装は下の「R-o の反映」）。** x402（Solana）と MPP（Solana）は、送金元の token account が「署名者と mint から導いた ATA」であれば署名者を返金先に記録する。旧来の SPL Token では token account の持ち主を付け替えられるので、ATA のアドレスが同じでも持ち主が別人（署名者は委任）になり得る。その場合、引かれたのは別人の残高なのに、記録の返金先は署名者になる。選択肢: (a) settle の時に RPC で token account の持ち主を読み、署名者と同じ時だけ記録する; (b) Solana では返金先を記録せず、Tempo と同じく運用者がチェーンで確かめた根拠で決める（T-12 で確かめた「Solana で `payer` が入る」をやめる。記録済みの行の扱いも決める）。

**残したもの**: 以前の journal にある申告の予定が、今は届けた購入の支払いに当たる場合の `refund_signed` の拒否（この branch は未配備で、該当する journal は無い）; 署名を返す口の説明（`GET /x402/v1/handover`）に USDC と zUSDC の返金の文が並ぶ; 運用者の一覧に購入の状態・終端の理由と、購入も申告も無い返金の記録が出ない; 整理の候補 5 つ（一覧と判定の共通の述語、署名の同一性の共通化、一覧の索引、署名の失敗の分類の共通化、古いコメント）; 鍵を作れない settle の保留の、orchestrator の段の試験。

**試験**: 新しい試験は `tests/unit/refund-store.test.ts`・`refund-eligibility.test.ts`・`refund-inbound-key.test.ts`・`refund-list.test.ts`・`refund-core.test.ts`。全試験（2 回、負荷の高い状態）: 失敗は基点の 3 件（`guarded-transport`）と、時間に依って落ちる試験（`multirail-compose`・`diagnostics-sink`・`entry-drain`・`evm-facilitator`。単独では通る）。T-12 の journal（67 行）の再生は、レビュー側の読み取りで前と同じ結果（N 9・U 1）。

## R-o の反映（2026-12-14）

オーナーの決定（2026-12-14）: Solana の返金先は、settle の時に持ち主を確かめる形で直す。

**直したもの**

1. **持ち主の確認**（新規 `src/adapters/inbound/svm-source-owner.ts`）: settle した取引の記録（`getTransaction`、confirmed、base64）の `meta.preTokenBalances` から、送金元の token account の、取引の直前の持ち主を読む。持ち主が署名者の時だけ `payer` を返す。settle の結果は変えない（読めなければ `payer` なしの `settled`）。
   - x402（Solana）: `settled` に決まった後に読む（上限 3 秒・間隔 1 秒・3 回まで。期限は実時間でも切る）。追跡の RPC の無い構成では記録しない。
   - MPP（Solana）の `transaction` 型: Router の送出の確定の後に同じ読み。`signature` 型: verify が既に読む `getTransaction` の応答から読む（RPC を足さない）。
2. **版の印**: `source_settled` の行に書く印を `rv: 2` にした。`rv: 1` の行の Solana の返金先は読まない（EVM の返金先は版に依らない）。版の印としては `1` も `2` も同じ扱い。
3. **書いてある予定**: 署名の印（`refund_signed`）の直前に、宛先の条件（設計 §6.2 の 5）を今の記録で確かめ直す。通らなければ `payer_unverified`（行は書かない。保留は残る。取り消して、運用者の根拠つきで書き直す）。署名済み・送金済みの記録は変えない。申告から書いた予定は、申告の `inbound.from` を根拠に数える。
4. R-n の残りの推奨: 鍵を作れない settle の保留を、orchestrator の段でも試験する（`tests/unit/refund-core.test.ts`）。

**購入の経路への影響**: Solana の受信の購入 1 件につき、settle の後に RPC の読みが 1 回増える（`signature` 型は増えない）。取引がまだ見えない時は最大 3 秒待つ。

**確かめていないもの**: 実チェーンの RPC の応答での確認はしていない（fixture の RPC だけ。`preTokenBalances` の `owner` の欄は Solana の RPC の仕様に沿って読んでいる）。T-12 の実購入で Solana の `payer` が入ったのは、この確認を足す前の版の結果で、新しい版での実購入はしていない（実購入にはオーナーの許可が要る）。持ち主は設定の RPC が返す記録を信じる（settle の追跡と同じ前提）。

**試験**: 新規 `tests/unit/svm-source-owner.test.ts`（読みの条件を 1 つずつ外す、期限）。`tests/wire/svm-settle-followup.test.ts`・`tests/wire/mpp-solana-inbound.test.ts`（持ち主が別人 = 委任、行が無い、`owner` の欄が無い、読めない、2 回目の読みで見える）。`tests/unit/refund-store.test.ts`（`rv: 1` の journal の再生と予定、申告から書いた予定）。`tests/unit/refund-core.test.ts`・`refund-inbound-key.test.ts`。既存の試験は、RPC の読みが 1 回増えた分の期待値を直した（`multirail-integration`・`mpp-solana-cli`）。全試験: 5,101 件成功、失敗は基点の 3 件（`guarded-transport` の T-A5・T-A6・T-A8）だけ。`tsc --noEmit` は通る。
