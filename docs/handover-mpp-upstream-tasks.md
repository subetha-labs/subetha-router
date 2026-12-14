# 上流が MPP（Tempo）の Provider への署名の引き渡し タスク v2（下書き）

入力: 要件 v2.2（`docs/handover-mpp-upstream-requirements.md`、以下 R）、設計 v3.1（`docs/handover-mpp-upstream-design.md`、以下 D。2026-12-13 にオーナーが承認）。
branch `task/handover-mpp-upstream`（基点 `origin/main` `5d6a70e`）。書き手は 1 人。
v1 は Codex（`gpt-6-astra`、CLI、read-only。`.claude_workflow/local/mpp-pull/tasks-review-1-result.md`）の独立レビューで **CHANGES_REQUIRED**（must 5、should 2）。v2 は全件を反映した（末尾の表）。

**順序**: M-T0 → M-T9 は上から順に 1 つずつ（同時に進めない）。**M-T10 と M-T11 は、どちらも M-T9 の後に、それぞれの条件が満たされたときに別々に行う**（互いに依らない）。

**各タスクの完了**: 書いた試験が通る、表の sabotage で名指しの試験が落ちる、`npm run types` が通る、**その時点で既存の試験が、M-T0 で控えた「基点で既に落ちる試験」を除いて全て通る**。基点で落ちる試験は M-T0 で名前と理由を記録し、この変更に依らないこと（基点の版でも落ちること）を確かめたものだけを除外にする（今分かっているのは環境に依る `tests/wire/guarded-transport.test.ts` の 3 件と、時々落ちる `tests/wire/multirail-compose.test.ts` の 1 件）。**それ以外の失敗が 1 件でもあれば完了にしない**（原因を書くだけでは足りない。直すか、基点でも落ちることを示して M-T0 の一覧に足す）。途中の状態でも型と既存の挙動が成り立つように、口を変えるタスクが、その口を使う側の合わせ込みも持つ。sabotage は実装のタスク（M-T1〜M-T8、M-T11）に適用し、確認・通し・実購入のタスク（M-T0・M-T9・M-T10）には適用しない。

**レビューの区切り**（Codex、read-only。指摘を直してからコミット）: R-a = M-T1〜M-T2、R-b = M-T3、R-c = M-T4a、R-d = M-T4b、R-e = M-T5〜M-T6、R-f = M-T7a〜M-T7b、R-g = M-T7c〜M-T8、R-h = M-T9（全体）、R-i = M-T11。

**返金の方針**: M-T11 が終わるまで、MPP のプロファイルを置く配備は返金の方針 `none` に限る（D §7）。M-T11 は 2026-12-14 に実装した（下の記録）。独立レビュー（R-i）は 6 回目で APPROVE WITH CHANGES（必須なし）。**この制限を外すかどうかはオーナーが決める**（それまで外さない）。

| # | 内容 | 触るファイル | 完了の条件 |
|---|---|---|---|
| M-T0 | 基準と未確認の解消（コードは変えない。記録は `.claude_workflow/local/mpp-pull/baseline/`）: `npm run types`・`npm test` の結果を**試験の名前つき**で（失敗した試験の一覧を含む）; 設定の golden と、x402 のプロファイルの指紋の値を fixture から計算して控える; D §10 の未確認 3 点（`getSignPayload` と鍵の署名の対象が同じ = 実際の署名から送金元を復元できる; 見積もりの読取に実際の calldata を渡せる; 合成の RPC で本物の `mppx/server` が検査・送出・領収まで通る）; PR 239 の道具が知らない行を読み飛ばすか（D §7）。**どれかが成り立たなければ、実装に進まずに設計へ戻す** | なし | 失敗の一覧つきの基準、golden と指紋の控え、4 点それぞれの答え（試した手順つき）がある |
| M-T1 | 設定（D §2・§1b）: `entry`、`rail: "mpp"` の検査、`handover.tempo` の 5 欄と範囲、Moderato だけ・mainnet の拒否、`feeAsset = destination.asset`、同じ `pay`・受信 rail・上流の方式は 1 つまで、指紋、`HandoverProfile` の判別共用体。**型を広げた分の合わせ込みもこのタスク**: `HandoverProfile` を読む既存の側（`src/core/handover.ts`・`handover-types.ts`・`src/main.ts`・`src/http/handover-entry.ts`）は、`rail: "mpp"` のプロファイルを「未対応」として明示的に断る分岐を足す（M-T7a・M-T8 で置き換える）。この時点で MPP のプロファイルを書いた設定は合成（`src/main.ts`）が起動時に拒否する（M-T8 で外す） | `src/config.ts`、上の 4 ファイル（型の合わせ込みだけ）、`tests/unit/handover-config.test.ts`（足す）、新規 `tests/unit/handover-mpp-config.test.ts` | M-T0 の golden と x402 の指紋が 1 バイトも変わらない。範囲の外の値を欄ごとに拒否。`entry` を省いた設定が今と同じ入口。既存の試験が変更なしで通る。sabotage: mainnet の拒否を外す → `handover-mpp-config` の「mainnet」; 指紋から `tempo` を外す → 同「fingerprint」 |
| M-T2 | 共有の関数の選択肢（既定は今の挙動。D §4.1・§4.3）: `checkDynamicMppChallenge` の `requireExpiry`、見積もりの読取の切り出しと `allowedMethods`・calldata の引数、`private-mpp.ts` の `readCandidates` と RPC の組み立ての切り出し | `src/adapters/outbound/mpp-dynamic.ts`、`src/adapters/outbound/private-mpp.ts`、新規 `src/adapters/outbound/tempo-shared.ts`、新規 `tests/unit/handover-tempo-shared.test.ts` | 既存の秘匿・動的の試験（`private-mpp-issue`・`private-mpp-mutation`・`mpp-dynamic-outbound`）が**変更なしで**通る。期限の無い challenge は選択肢ありで落ち、なしで通る。一覧に無い RPC のメソッドは接続の前に拒否（fill の道・`eth_estimateGas` に落ちる道の両方）。sabotage: 一覧の検査を外す → 「allowlist」; `requireExpiry` を無視 → 「no_expiry」 |
| M-T3 | 送信の口と用意（D §4.2・§5.1）: port `HandoverTempoRail`、`discover`・`estimateFee`（+5,000）・`sizeBound`（署名済みの最大の取引から）・`prepare`（ブロックの読取、時刻のずれ、ガスと単価、`validBefore` の 3 つの最小、残り、各欄の最大、深く不変の写し、`unsigned`・`signPayload`・記録の写し）。まだ core からは呼ばれない | 新規 `src/ports/handover-outbound.ts`、新規 `src/adapters/outbound/handover-tempo.ts`、新規 `tests/unit/handover-tempo-prepare.test.ts` | R AC-M3 の用意の部分（3 通りの最小、秒の切り捨て、期限なし・ブロックを読めない・ずれ・残り不足で失敗）、AC-M6（候補外の一覧を 1 件ずつ）、AC-M14、AC-M13 の見積もり（各欄が最大の境界、RLP と base64url の境界、乱数の性質）。用意は鍵を呼ばない（spy 0 回）。sabotage: (c) を外す → 「block time bound」; +5,000 を外す → 「gas cushion」; 最大の検査を外す → 「size bound」 |
| M-T4a | 署名口と credential（D §5.2・§5.3 の前半）: `createPreparedTempoSigner`（1 回だけ、要求と P の完全一致、`beforeSign` の待ち、直前の再確認 4 つ、写しだけから組む）、`Credential.serialize` での組み立て、SDK の client の credential と同じ形 | `src/adapters/outbound/handover-tempo.ts`、新規 `tests/unit/handover-tempo-sign.test.ts` | まず正しい署名の往復が通る。R AC-M7 の前半（欄ごとの表・欄の追加と削除で鍵の呼び出し 0 回）。`beforeSign` が投げると鍵 0 回。待ちの間の時計の進み・戻り・飛び、控えの古さ、`issueBy`、残り不足で鍵 0 回。待ちの間の入れ子の書き換えが鍵に届かない。AC-M2（RPC は一覧だけ、鍵は高々 1 回）。sabotage: 完全一致の検査を外す → 「mutation table」; 直前の再確認を外す → 「clock」; 2 回目の拒否を外す → 「second call」 |
| M-T4b | 独立の検査（D §5.3 の後半）: `checkRawPreparedTransfer`（封筒と取引の欄の 2 つの決まり、正規化 2 つ、再直列化、`signPayload`、送金元の復元、長さ） | `src/adapters/outbound/handover-tempo.ts`、新規 `tests/unit/handover-tempo-mutation.test.ts` | 正しい署名が通る。R AC-M7 の後半（署名口の検査を外した版で、独立の検査が欄ごとに止める）。知らない欄・別の鍵の署名・再直列化の不一致を拒否。sabotage: 送金元の復元の照合を外す → 「foreign signer」; `signPayload` の照合を外す → 「sign payload」 |
| M-T5 | store と journal（D §5.4・§8・§1b）: 行 `handover_tempo_authorization`（厳密な形、予約の後だけ、1 行まで、再生）、`created` の `handover` 欄に **`entry`**（MPP の注文は必須。無い行は `pay` と同じ = 今の行）と MPP の 3 欄（`rail`・`maxFee`・`estimate`）、射影の `upstreamRail`（MPP だけ）、再起動の照合（記録あり・発行なし → `unknown`）。受信の rail の名前はそのまま持ち、受信の版での分岐を足さない | `src/core/store.ts`、`src/core/intent.ts`、`tests/unit/handover-store.test.ts`（足す）、新規 `tests/unit/handover-mpp-store.test.ts` | 今の journal の fixture がそのまま再生できる（`entry` の無い行は `pay`）。形の違う行・2 行目・予約の前の行・`entry` の形が違う行を拒否。記録の行が、注文・受信支払いの識別子・発行の予約・読み直した challenge の id に結び付いている。再起動の表の新しい行。x402 の射影が 1 欄も変わらない。このタスクと M-T7a〜c の差分に、受信の rail の名前（`subetha-exact`）での新しい分岐が無い（差分の検索で確かめて記録）。sabotage: 1 行までの検査を外す → 「second row」; 予約の後だけの検査を外す → 「before reservation」 |
| M-T6 | 保管（D §6）: `reserve(paymentId, maxValueBytes?)`、購入ごとの上限での `put` の検査、設定に依らない読み出し・起動時の最大（8192） | `src/core/handover-vault.ts`、`tests/unit/handover-vault.test.ts`（足す） | x402 は今と同じ 3072 で落ちる（既存の試験が変更なし）。MPP の上限いっぱいの値が書けて、再起動の後・上限を下げた後も読める。全体の件数とバイト数の上限は今のまま。sabotage: 購入ごとの上限を外す → 「per-purchase limit」 |
| M-T7a | core・入口と開示（D §3・§6）: `entry` での振り分け、`order_mismatch`、既存の注文を引くのはプロファイルの有無の前、開示の差し替え、説明の応答の一覧、`deps.outbound` を方式ごとに（**`src/main.ts` の合わせ込みもこのタスク**: x402 の rail を新しい形で渡す。MPP の rail はまだ渡さない） | `src/core/handover.ts`、`src/core/handover-types.ts`、`src/http/handover-entry.ts`、`src/http/app.ts`、`src/main.ts`（渡し方だけ）、新規 `tests/unit/handover-mpp-entry.test.ts` | x402 の経路の順序・行・応答が変わらない（既存の `handover-*` の試験が変更なしで通る）。自分で名付けた `entry` の注文が再起動の後も引ける、違う `entry` で 409 `order_mismatch`、プロファイルを外した後も発行済みの注文を取り直せる。R FR-M13 の各文が説明の応答にある。sabotage: `entry` の比較を外す → 「wrong entry」 |
| M-T7b | core・価格と大きさと予算（D §4.2〜§4.4）: 見積もり → cap → `priceOf`、大きさの検査（注文・最初の credential の読み直し）、予約の区分 3 つ | `src/core/handover.ts`、`src/core/handover-types.ts`、新規 `tests/unit/handover-mpp-order.test.ts` | R AC-M8 の前半（cap が `maxFee` を超えると注文なし）と予算（3 区分・合算・戻らない・再起動・同時の購入で上限を超えない・未払いでは数えない）。**FR-M16: 門が受付を断ったとき、上流への HTTP の読み取りも見積もりの RPC も接続が 0 回**（頻度・同時数のそれぞれ）。AC-M13 の 2 つの時点（注文を作らない、settle を始めない）と「保管の全体の枠が足りないと settle の前に止まる」。sabotage: 見積もりを門の外に出す → 「gate before rpc」; 予約の区分からガス代を外す → 「fee leg」 |
| M-T7c | core・発行と再起動（D §5）: 用意 → 予約 → 再確認 → 署名口（記録はその中）→ 独立の検査 → ヘッダと寿命 → 保管 → 行 | `src/core/handover.ts`、新規 `tests/unit/handover-mpp-issue.test.ts`・`handover-mpp-recovery.test.ts` | R AC-M4、AC-M5、AC-M8 の後半（用意の時点でガス代が cap を超えると署名 0 回・`paid_undelivered`）、AC-M9（行の**追記の失敗**と **fsync の失敗**のそれぞれで鍵 0 回; 4 つの停止点で再起動して署名は合わせて高々 1 回、`unknown`）、AC-M13 の 3 つ目の時点と、上限いっぱいの credential の発行 → 保管 → 再起動 → 取り直し。受け継ぐ受入: 持ち主の値が違うと引けない、1 つの受信支払いからの発行は入口をまたいで高々 1 回（x402 の入口と MPP の入口の間を含む）。sabotage: 記録を待たずに署名 → 「record before sign」; 用意を予約の後に移す → 「prepare before reservation」; 発行の直前の大きさの検査を外す → 「size at issue」 |
| M-T8 | 合成（D §8）: `rail: "mpp"` のプロファイルがあるときだけ、Tempo の能力（`real-key` だけ）・守られた transport・rail。M-T1 の「起動時に拒否」を外す | `src/main.ts`、`tests/unit/handover-compose.test.ts`（足す） | R AC-M12（設定なしで入口が 404、M-T0 の golden と既存の試験が変更なし）。能力が無いのに MPP のプロファイルがあると起動しない。sabotage: 能力の検査を外す → 「missing capability」 |
| M-T9 | 全体（ローカルの実装の完了）: wire の試験（R AC-M1: 手を加えていない `@x402/fetch` で USDC・zUSDC のそれぞれで払い、`Authorization` を別の接続から本物の `mppx/server` + 合成の RPC に出し、領収の参照 = `expectedRef`。AC-M11 の「送出のあと応答なし」）、再起動の wire、**全試験を M-T0 の失敗の一覧・golden・指紋と直接比べる**、Codex の実装レビュー（全体）、指摘の反映、本書の実施の記録 | 新規 `tests/wire/handover-mpp-http.test.ts`・`handover-mpp-restart.test.ts`、本書 | R §5 の受入のうちローカルで示せる各項に、通った試験の名前が対応する。失敗する試験が M-T0 の一覧の内（一覧に無い失敗があれば完了にしない）。AC-M1 を本物の `mppx/server` で示せなければ「未達」と書いてオーナーに戻す。実装レビューが APPROVE |
| M-T10 | Moderato の実購入（**M-T9 の後、オーナーの確認のあとだけ**。範囲・額・鍵を先に書く）: Router の testnet の鍵で署名し、testnet の `mppx` の Provider が送出する | なし（記録は本書と `.claude_workflow/local/mpp-pull/`） | 1 件ごとに: Provider が `200` と領収を返す; 領収の参照 = Router が署名した取引の hash; チェーンの取引が成功で、送金元・受取先・額・memo が記録（`handover_tempo_authorization`）と一致; 使われたガス代 ≤ 記録の上限（+5,000 の余裕が足りた）; Router からの送出の RPC が 0 回（記録した RPC の一覧） |
| M-T11 | 返金との統合（**M-T9 の後、PR 239 が main に入り、この branch を載せ直した後**。M-T10 には依らない。D §7）: MPP の上流で発行の予約まで進んだ注文は常に U、`manual` の配備でも MPP の入口の開示が返金を約束しない、保留が 4 か所 + 記録の行の追記で効く | `src/core/refund-eligibility.ts`、`src/core/store.ts`、`src/core/handover.ts`、`tests/unit/refund-list.test.ts`・`refund-core.test.ts`（足す）、新規 `tests/unit/refund-mpp-handover.test.ts`、`tests/wire/refund-flow.test.ts`（変えない） | R AC-M10: どの証拠（未使用の確認を含む）を付けても R にならない; 保留中は記録の行が書かれず鍵が呼ばれない。**x402 の区分と保留の既存の試験が変更なしで通る**。載せ直しのあと、M-T9 の全試験と wire をもう一度走らせ、Codex のレビュー（R-i）を受ける。それまで AC-M10 は未達。sabotage: MPP の U の規則を外す → 「never R」; 記録の境界の保留を外す → 「hold at authorization」 |

## 受入条件との対応

| R | タスク |
|---|---|
| AC-M1・AC-M11 | M-T9（開示の文は M-T7a） |
| AC-M2 | M-T2・M-T4a |
| AC-M3 | M-T1（設定の範囲）・M-T3（用意）・M-T4a（直前の再確認） |
| AC-M4・AC-M5・AC-M9 | M-T7c（行と再生は M-T5） |
| AC-M6・AC-M14 | M-T2・M-T3 |
| AC-M7 | M-T4a・M-T4b |
| AC-M8 | M-T7b（注文・予算）・M-T7c（用意の時点） |
| AC-M10 | M-T11 |
| AC-M12 | M-T1・M-T8 |
| AC-M13 | M-T3（見積もり）・M-T6（保管）・M-T7b・M-T7c（3 つの時点と取り直し） |
| FR-M16 | M-T7b |
| 元の要件から受け継ぐ受入（持ち主、入口をまたぐ一意性） | M-T7a・M-T7c |
| D §1b（v2 と v3 の併存） | M-T1（`entry`）・M-T5（行）・M-T7a（振り分け） |
| 別のゲート | M-T10 |

## やらないこと

肩代わりの形、POST、Solana・Stripe の MPP、MPP での受信、mainnet・hosted への配備、Router が実行する今の MPP の経路の変更、SubEtha v3 の受け方（D §1b: 足せる形にしておくだけ）、PR 239 のマージ。

## オーナーに戻す点

- M-T0 で未確認の 4 点のどれかが成り立たない場合（設計に戻す）。
- M-T9 で、本物の `mppx/server` を合成の RPC で動かせない場合（AC-M1 が未達）。
- M-T10 の範囲の確認（2026-12-14 に承認、実施済み）。

## M-T10 の支払いの範囲（オーナーの承認、2026-12-14）

実購入の前に書く（AGENTS.md）。この範囲の外は行わない。

| 項目 | 範囲 |
|---|---|
| ネットワーク・資産 | testnet だけ。受信は Base Sepolia の USDC、上流への支払いは Tempo Moderato（`eip155:42431`）の pathUSD。ほかのネットワークは設定に書かない |
| Router | 手元（127.0.0.1）でこの branch の版。hosted には配備しない。journal と保管は新しい作業用の場所。終わったら止める |
| 入口 | `usdc-mpp` の 1 本 |
| 上流 | 自前の testnet の Provider（`provider-mpp.subethalabs.com/v1/eth/snapshot`。1 回 10,000 = 0.01 pathUSD） |
| 鍵 | 既存の testnet 用の鍵（買い手の EVM、Router の Tempo の送信鍵）。値は読み出さない・記録しない |
| 受信 | 専用の受取先（受け取るだけのアドレス）、facilitator は x402.org |
| 件数 | 計画 2 件、やり直しを含めて上限 3 件。1 件ずつ |
| 上限 | 買い手: USDC 0.05（1 件は最大 16,000）。Router: pathUSD 0.02 + ガス代 |
| しないこと | zUSDC の入口の実購入、mainnet、返金の送金、第三者の Provider、hosted への配備 |

| # | 内容 | 確かめること |
|---|---|---|
| 1 | `@x402/fetch` で買い、返った `Authorization` を別の接続から Provider に出す | `200` と領収; 領収の参照 = 記録の取引の hash; チェーンの取引が記録と一致; ガス代 ≤ 記録の上限; Router からの送出 0 回; 再起動の後の取り直しが同じ値 |
| 2 | 買って、使わない | 期限のあと Router の鍵の残高が動いていない; `credential_issued` のまま; 期限のあとに 1 回だけ出すと断られる |
| 3 | 予備（環境の理由でやり直しになった場合だけ） | 同上 |

**止める条件**: 範囲の外のネットワーク・相手・額が要ると分かったとき、上限に達したとき、想定と違う送金が 1 件でもあったとき。

### M-T10 の実施の結果（2026-12-14）

2 件を行った（予備の 3 件目は使っていない）。Router は手元で起動し、終わったあと止めた。額は最小単位（6 桁）。

| # | 買い手が払った（Base Sepolia USDC） | Router の鍵から出た（Tempo pathUSD） | 結果 |
|---|---|---|---|
| 1 | 11,000（受信 `0x2dcad6d2…6f49`） | 10,029（上流 10,000 + ガス代 29） | Provider が `200` と領収とデータを返した。Tempo の取引 `0x1fe78256…2570` |
| 2 | 11,000（受信 `0xf14bef17…d611`） | 0 | 使わなかった。期限のあとも取引はチェーンに無い |

合計: 買い手 22,000（上限 50,000 の内）、Router 10,029（上限 20,000 + ガス代の内）。Router の鍵の pathUSD は 78,262 → 68,233（前の値は実行時の画面の読み取りで、ファイルには残していない。チェーンの領収の引かれた額 10,029 と合う）。鍵の値は表示も記録もしていない（道具が env から読むだけ）。

**1 件目で確かめたこと**

- 手を加えていない `@x402/fetch` で払い、`credential_issued` と `Authorization`（1,603 バイト）を受け取った。行は `created` → … → `source_settled` → `handover_issuance_reserved` → `handover_tempo_authorization` → `handover_issued` の順。
- Provider に出す前、その取引（hash は値の中の署名済みの取引から計算）はチェーンに無かった（実行時の画面の読み取り。この読み取りの結果はファイルに残していない）。別の接続から Provider に出すと `200`、領収の参照 = その hash、`status: success`。
- チェーンの取引は成功。送金元は Router の鍵、宛先は pathUSD のコントラクト、呼び出しのデータ（`transferWithMemo`。受取先・10,000・memo）・gas の上限（59,278。使われたのは 46,683）・単価の上限・`validBefore`・手数料の資産が、記録（`handover_tempo_authorization`）と一致。肩代わり（fee payer）は無し。
- ガス代は 29。注文に結び付けた上限は 172（見積り 86）で、その内。設定の天井（5,000）には遠い。
- Router を再起動したあとの取り直しは、中の取引の hash と値の長さが同じで、行は増えなかった（値そのものの 1 バイトごとの比較はしていない）。
- 期限のあと、Router がこの注文に行 `handover_credential_expired` を 1 つ書いた（2 件目の確認の時の起動中）。

**2 件目で確かめたこと**

- 期限（`validBefore`）を 26 秒過ぎた時点（残高の読み取りのブロックの時刻）で、Router の鍵の残高は動いておらず、その直後の読み取りで取引はチェーンに無い。
- 期限のあとの取り直しは `410`（`handover_credential_expired`）。状態は `credential_issued` のままで、行 `handover_credential_expired` が 1 つ増えた。
- 期限の前に手元に置いた値を、期限のあとに 1 回だけ Provider に出した: Provider は `500`（`internal-payment-error`）と新しい challenge を返し、データは返さなかった。そのあとも残高は動かず、取引はチェーンに無い。置いた値は確認のあと消した。

**分かったこと・限界**

- 「Router からの送出の RPC が 0 回」は、RPC の一覧を記録して確かめたのではない。根拠は、Provider に出す前は取引がチェーンに無かったこと（1 件目。画面の読み取りだけ）と、出さなければ確認の時点まで無かったこと（2 件目。ファイルあり）。Router の RPC の呼び出しそのものは記録していない。
- 期限の切れた値への Provider の応答は `402` ではなく `500`（`internal-payment-error`）と新しい challenge だった。Provider の中で何が起きたか、期限が理由だったかは、この応答からは分からない。買い手からも区別できない。開示（`upstream_failure_not_proof`）の範囲内。
- 設定の予算（3 件、USDC 48,000、pathUSD 45,000）は承認の上限（Router の pathUSD 20,000 + ガス代）より広い。上限は、1 件ずつ結果を見て進めることで守った（設定では強制していない）。
- チェーンの読み取りはその時点の状態で、確定（finality）の確認ではない。受信（Base Sepolia）の取引は Router の記録の参照だけで、チェーンの領収は読んでいない。Router の再起動・停止、置いた値の削除は、実行時の操作で、証拠のファイルは無い。チェーンの読み取りのファイルには、問い合わせた hash を書いていない。
- 設定には、空にできない静的 route を 1 本（同じ 2 つのネットワーク）置いた。使ったのは `usdc-mpp` だけ。
- zUSDC の入口（`zusdc-mpp`）は実購入をしていない（wire の試験だけ）。件数は 2 件で、Provider は自前の 1 つだけ。

## 実施の記録

試験の実行: `openssl` は OpenSSL 3 系のものを使う（macOS の標準の LibreSSL は fixture の証明書を SHA-1 で署名し、Node が拒む）。

| タスク | 状態 | 記録 |
|---|---|---|
| M-T0 | 済（2026-12-13） | `npm run types` 通過。全体の試験 4910 通過・3 失敗・57 skip。**基準の失敗 3 件**: `tests/wire/guarded-transport.test.ts` の T-A5・T-A6・T-A8（この機械で 127.0.0.2 が使えない）。時間に依る試験が、負荷の高い全体の実行で時々落ちる（`sign-diagnostics-entry` の「送出の後に応答が止まる」は、この変更の無い枝でも 3 回中 2 回落ちた）。未確認の 4 点は全て成り立つ: (1) `getSignPayload` に署名したものから送金元を復元できる、(2) 見積もりの読取は実際の calldata を受ける、(3) 合成の RPC で本物の `mppx/server` が検査・送出・領収まで通り、領収の参照 = 署名済みの取引の hash、(4) PR 239 の道具は知らない行を読み飛ばす。設計に戻す点は無い |
| M-T1 | 済（2026-12-13、`eec8533`） | x402 のプロファイルの指紋は固定の値のまま（試験で固定）。設計に無い点: (a) MPP のプロファイルで `tokenProgram` も拒む、(b) zUSDC の上限の検査は `max(規則の手数料, maxFee)` で行う、(c) x402 で `entry` が `pay` と違うプロファイルは、入口の振り分け（M-T7a）までは起動しない（レビュー R-a の指摘から）。sabotage 2 件とも名指しの試験が落ちた |
| M-T2 | 済（2026-12-13、`eec8533`） | `estimateTempoTransferFee`・`tempo-shared.ts`（`readTempoCandidates`・`guardedTempoRpcOf`・`allowlistedRpcRequestOf`）。既存の 3 つの試験ファイル（226 件）は変更なしで通る。sabotage 2 件（「allowlist」「no_expiry」）とも落ちた |
| M-T3 | 済（2026-12-13） | 既知の限界: `validBefore < 2^40` の検査は、SDK が解析できる challenge の期限（9999 年まで）が先に縛るので到達できない（二重の守りとして残し、到達できないことを試験で確かめた）。`src/ports/handover-outbound.ts`・`src/adapters/outbound/handover-tempo.ts`。設計との違い: (a) 見積もりの関数が自分でもブロックを読むので、ブロックの読取は 2 回になる（P の単価と時刻は、見積もりの**後**の 1 回の読取だけから決める）、(b) 見積もりが取れない失敗に理由 `fee_estimate_unavailable` を足した、(c) 用意でも発行の期限（`issueBy`）を見る。sabotage 3 件（「block time bound」「gas cushion」「size bound」）とも落ちた。fixture の合成の RPC に、ブロックの時刻と読取の失敗の切り替えを足した（既定は今のまま） |
| M-T4a | 済（2026-12-13） | 署名口は別ファイル `src/adapters/outbound/handover-tempo-signer.ts`（タスク表の「`handover-tempo.ts` に足す」からの変更。検査とコードを分けるため）。設計 §5.3 に足した守り（レビュー R-c の 4 回の指摘から）: (a) 鍵に渡す serializer は渡された取引を読まず、用意が記録した `unsigned` のバイト列を返す（viem が取引を写し直す間に継承した欄が入るのを止める）。(b) 鍵を呼ぶ直前と、鍵が hash を取る時点に、組み込みの prototype（`Object`・`Array`・`Function`）が module の読み込みの時から増えていないことを確かめる（`handover_sign_environment`）。(c) 鍵が返した署名から `signPayload` に対する送金元を復元し、用意の鍵でなければ返さない（`handover_sign_digest_mismatch`）。(d) `rail.sign` は viem の秘密鍵の local account だけを受け、鍵の object と関数を待ちの前に 1 度だけ読む。**残る前提**（コードの注記にも書いた）: 組み込みの関数や global の差し替え・鍵の内部の 1 回の待ちへの割り込み・鍵の object の真正性は、この層では守れない（process の中で任意の code が動く場合）。試験 86 件。sabotage: 完全一致を外す → mutation table 41 件; 直前の再確認を外す → 時計の試験 8 件; 2 回目の拒否を外す → 「second call」; null prototype と hash の検査を外す → 「prototype」6 件; prototype の検査を外す → 「environment」5 件 |
| M-T4b | 済（2026-12-13） | 独立の検査は別ファイル `src/adapters/outbound/handover-tempo-check.ts`、`rail.sign(prepared, {beforeSign, issueBy})` は `handover-tempo.ts`。設計 §5.3 に足した点: 署名の前の直列化が用意の `unsigned` と一致、s は低い側だけ、credential は用意の challenge から組み直した文字列と完全一致（challenge の id 以外の欄も縛る）。`rail.sign` は、この rail の `prepare` が返した object だけを 1 回だけ受ける。試験 39 件（mutation table 17 欄 + 知らない欄 3、正規でない符号化 5 種、`rail.sign` の往復で実 `mppx/server` が受理）。sabotage: 署名の対象の照合を外す → 「sign payload」; 送金元の 2 つの照合を両方外す → 「foreign signer」（片方だけでは落ちない: 2 つは同じ守りの重ね）; 往復の照合を外す → 「canonical」 |
| M-T5 | 済（2026-12-13） | `src/core/store.ts`・`src/core/intent.ts`。注文の行の `entry`・`rail` は、MPP の注文（または `entry` が `pay` と違う注文）にだけ書く: x402 の行は 1 バイトも変わらない。受信側の方式の名前での分岐は足していない（設計 §1b）。設計 §5.4・§8 に足した点（レビュー R-e から）: (a) 受けられない `handover_tempo_authorization` の行（形が違う・2 行目・予約の前・注文より前・読めない注文・x402 の注文）は注文を読めない形にし、**再起動の照合が、行のある注文を「発行済み」か `unknown` でだけ終わらせる**（「送っていない」終端の後の行、行の後の終端の行を含む。理由は `handover_authorization_inconsistent`）。(b) challenge の id の上限（512 バイト）を、行の検査と rail の候補の選別・用意で同じ定数にした（長い id の challenge は注文を作らない）。(c) MPP の注文の行は `tempo/charge` と見積もりの鍵 4 つを要求、calldata は `transferWithMemo` の selector を要求。試験 35 件 + 用意の記録を行の検査に通す往復 1 件。sabotage: 1 行の制限を外す → 「second row」3 件; 予約の後の条件を外す → 「before reservation」2 件 |
| M-T6 | 済（2026-12-13） | `src/core/handover-vault.ts`。`reserve(paymentId, maxValueBytes = 3072)`、読み取りと起動時の検査は設定に依らない固定の最大（8192）。設計に無い点: (a) 保管のファイルは `put` が書く正規の形と 1 バイトも違わないものだけを受ける（読む上限が広がっても、空白で埋めたファイルを受けないため）、(b) 片付けの済んでいない予約（一時ファイル・書きかけの `.json`・返却待ち）は、小さい上限で取り直しても枠を縮めない、(c) `put` は書きかけの `.json` も片付けてから書く（1 購入のファイルは高々 1 つ）。既存の試験 35 件は変更なしで通る。足した試験 11 件。sabotage: 購入ごとの上限の検査を外す → 「per-purchase limit」; 枠を縮めない決まりを外す → 「resize unclean」2 件; `.json` の片付けを外す → 「resize unclean: 書きかけ」 |
| M-T7a | 済（2026-12-13） | 入口の名前（URL の `{entry}`）で注文を照合する（注文の検索・購入の両方）。MPP 用の開示の集合、説明の応答の MPP の項目（`entry`・`upstreamRail`・`maxFee`。x402 の項目は 1 欄も変えない）、パスの入口の名前の形を設定と同じに広げた。**タスク表との違い**: (a) `deps.outbound` の形は変えず、別の欄 `deps.outboundMpp` を足した（既存の試験と `src/main.ts` を変えないため。`src/main.ts` はこのタスクでは触っていない）、(b) x402 で `entry` が `pay` と違うプロファイルは、今も起動時に拒む（外すのは M-T8 で検討）、(c) 記録の読めない注文は方式が分からないので、開示は入口の今のプロファイルから（無ければ x402 の集合）。試験 12 件。sabotage: 注文の検索の `entry` の比較を外す → 「wrong entry」ほか 3 件; 購入の比較を外す → 「wrong entry: 購入も…」 |
| M-T7b | 済（2026-12-13） | 注文の作成: Tempo の rail で読み取り → 大きさの見積もり → 手数料の見積もり（quote の受付の枠の内・宛先ホストの枠の外）→ cap → `priceOf` → 3 区分の予算の検査。最初の credential の読み直しでも大きさを見る。保管の枠は `handover.tempo.maxCredentialBytes` で取る。新しい拒否の理由（`upstream_failed` の下）: `credential_too_large`・`fee_unavailable`・`fee_over_limit`。**設計 §4.2 との違い**: 実際の rail は上限を超える challenge を候補から外すので、最初の credential の読み直しでの理由は `offer_changed` になる（core 自身の検査が落とすときは設計どおり `offer_unavailable`）。どちらも settle を始めない。MPP の発行は M-T7c まで「未発行」（`handover_issue_unavailable`。署名しない）。試験 20 件。sabotage: 見積もりを門の外に出す → 「gate before rpc」ほか; 予約の区分からガス代を外す → 「fee leg」4 件 |
| M-T7c | 済（2026-12-13） | 発行（設計 §5）: 読み直し → 大きさ → 用意（予約の前。失敗は未発行で、理由は rail の固定の集合か `handover_prepare_failed`）→ 発行の予約 → 期限の再確認 → 署名口（`beforeSign` が `recordHandoverTempoAuthorization` を待ち、書けなければ投げる）→ ヘッダ（`Authorization`、1..=上限の VCHAR と空白、期限は用意の値と同じ）と寿命 → 保管 → 行。予約から先の失敗は `unknown`。x402 の枝は順序も行も変えていない。**タスク表との違い**: 再起動の試験は別のファイル（`handover-mpp-recovery.test.ts`）に分けず、`tests/unit/handover-mpp-issue.test.ts` に置いた。`expectedRef` は core では記録しない（今、読む側が無い）。試験 38 件。sabotage: `beforeSign` が書けなくても投げない → 「record before sign: core が渡す…」; 用意の失敗を `unknown` にする → 「prepare before reservation」6 件ほか; 発行の直前の大きさの検査を外す → 「size at issue」 |
| M-T8 | 済（2026-12-13） | 合成: MPP のプロファイルがあるときだけ Tempo の rail を、同じ守られた transport の上に 1 つ作り、core に `outboundMpp` として渡す。起動時に断るもの: Tempo の能力が無い・署名しない fixture（`signer_not_authorized`）、秘密鍵の local account でない、別の chain、client が素の http transport でない、RPC のホストを `dependencyUrls` で申告していない（どれも `ConfigError`）。M-T1 の「MPP は未対応」の拒否を外した。x402 で `entry` が `pay` と違うプロファイルは今も起動時に拒む。MPP のプロファイルの無い設定では、配線の形・受取先の検査・起動の順は今と同じ（Tempo の rail も確認も無い）。試験 6 件を足し、M-T1 の「未対応」の試験 1 件を置き換えた。sabotage: 能力の検査を外す → 「missing capability」ほか 1 件。全試験: 基点で落ちる 3 件（`tests/wire/guarded-transport.test.ts`）だけが失敗 |
| M-T9 | 済（2026-12-13。**AC-M10 と実購入を除く**） | wire の試験 2 本（実 `startRouter` の子・実 `mppx/server`・合成の RPC。Tempo の鍵は起動ごとの乱数、資金は動かない）。`tests/wire/handover-mpp-http.test.ts`（7 件）: 手を加えていない `@x402/fetch` で USDC・zUSDC のそれぞれで払い、受け取った `Authorization` を別の接続から本物の `mppx/server` に出して `200` と領収（参照 = Router が署名した取引の hash）。発行した取引を復号して記録の行の全欄・署名の対象・署名者と照らす。Router の RPC は一覧の読取だけで送出 0 回。元の鍵の呼び出しは 1 購入に 1 回（子の側で実測）。上流が送出のあと応答を返さない場合（接続を切る）も、状態は `credential_issued` のまま・取り直しは同じ値・署名は増えない。`tests/wire/handover-mpp-restart.test.ts`（8 件）: 予約の後、記録の後・鍵の前、署名の途中、署名の後、保管の後で止めて再起動 → `unknown`・再署名なし; 発行の記録の後 → 同じ値を取り直せて本物の `mppx/server` に通る; 上限（2048 バイト）に入る最大の実物の credential が発行 → 再起動 → 取り直し → 上流まで通り、1 段大きい challenge は注文を作らない。試験基盤（`tests/fixtures/handover-harness.ts`・`router-handover-process.ts`）は選択式の追加だけ（既定は今の構成）。**受入との対応**: AC-M1 = `wire/handover-mpp-http`; AC-M2 = `unit/handover-tempo-shared`・`-sign`、`wire/handover-mpp-http`・`-restart`; AC-M3 = `unit/handover-mpp-config`・`handover-tempo-prepare`・`-sign`・`handover-mpp-issue`; AC-M4・AC-M5 = `unit/handover-mpp-issue`; AC-M6 = `unit/handover-tempo-prepare`、`wire/handover-mpp-http`; AC-M7 = `unit/handover-tempo-sign`・`-mutation`; AC-M8 = `unit/handover-mpp-order`・`handover-tempo-prepare`・`handover-mpp-issue`; AC-M9 = `unit/handover-mpp-store`・`handover-mpp-issue`・`handover-tempo-sign`、`wire/handover-mpp-restart`; AC-M11 = `unit/handover-mpp-entry`、`wire/handover-mpp-http`・`-restart`; AC-M12 = `unit/handover-mpp-config`・`handover-compose`・`handover-mpp-entry`、既存の試験が変更なしで通ること; AC-M13 = `unit/handover-mpp-order`・`handover-mpp-issue`・`handover-vault`、`wire/handover-mpp-restart`。**未達**: AC-M10（返金との統合。M-T11）、Moderato の実購入（M-T10）。**設計との違い**: 実際の rail は上限を超える challenge を読み取りの段で候補から外すので、HTTP の拒否の理由は `no_matching_offer`（注文は作らない）。**全試験**（3 回）: 失敗は基点の 3 件（`tests/wire/guarded-transport.test.ts` の T-A5・T-A6・T-A8）と、時間に依って時々落ちる既知の 2 件（`sign-diagnostics-entry` の「送出の後に応答が止まる」= M-T0 に記録済み、`mcp-ingress` の「408」= 単独では通る。どちらもこの変更の触らない経路）。1 回だけ `subetha-exact-restart` の 1 件が落ちた（単独と、その後の 2 回の全体では通る）。golden と x402 の指紋の試験は変更なしで通る |
| R-j の反映 | 済（2026-12-14） | 新しいモデルでの見直し（下の R-j）の指摘を反映。**直したもの**: (1) ガス代の予算の区分を `destination.asset` の綴りで数える。設定を読んだ後の `feeAsset` も `asset` の綴りで持つ（綴りが違うと別のバケットに落ち、合算の上限を外れた）; (2) attribution memo は文字列を常に UTF-8 で hash する（`0x…` の形の challenge の id・realm を hex として読んでいて、SDK と食い違った。既存の秘匿購入の MPP の rail と共有の関数で、SDK の `Attribution.encode` との一致を試験で確かめる）; (3) Tempo の rail の運用者の集合に、この口の全プロファイルの専用の受取先を足す; (4) 署名の前の記録の無い MPP の発行を、store が書かない・replay でも発行にしない; (5) 手数料の上限の式を 1 つに（`feeBoundOf`）、使っていない引数を削除。新しい試験は、直す前の状態で落ちることを確かめた（予算・memo・store）。**指紋**: `feeAsset` の綴りは MPP の指紋を変えなくなった（x402 の指紋・golden は変更なし）。**全試験**（3 回、負荷の高い状態）: 失敗は基点の 3 件と、時間に依って落ちる試験（回ごとに違う: `mcp-ingress`、`multirail-compose`、`subetha-exact-restart`、`diagnostics-sink`、`dynamic-core`、`entry-drain`、`router-cli`。どれも単独では通る。`subetha-exact-restart` の §6 は 4 ファイルの実行で 1 回落ち、単独の 3 回は通った）。**残したもの（オーナーに戻す）**: 起動時の `eth_chainId` の確認（RPC の一覧が 5 つになり、起動時の読取が増える設計の変更。レビューは「今の設計では止めない」）; 整理の候補 3 つ（core の読み取り・rail の選択の共通化、署名の口の型を `never` から狭い型へ、用意とヘッダの検査の切り出し。中リスク）と、合成の二重の検査; **既存の x402 の受け渡しの rail にも同じ「別のプロファイルの受取先」の穴がある**（main にある。この branch では変えていない） |
| M-T10 | 済（2026-12-14。オーナーの承認の範囲で 2 件） | 上の「M-T10 の実施の結果」。コードの変更は無い。Router からの送出が無いことは、チェーンの状態からの間接の確認（RPC の一覧は記録していない） |
| M-T11 | 済（2026-12-14。R-i は 6 回目で APPROVE WITH CHANGES: 下の R-i） | main（PR 239 のマージの後）を merge で取り込んだ（rebase ではない。push 済みの履歴を書き換えない）。衝突は `src/core/handover.ts`・`src/core/store.ts`・`src/main.ts` の 3 つ。開示の関数は 2 つ目の引数を 1 つにまとめた（`false`・`true` = x402 で方針 none・manual、`"mpp"` = MPP の入口。両方の branch の既存の試験が変更なしで通る）。x402 の発行は main の署名の前の記録（`recordAuthorization`）を渡す。**入れたもの**: (1) 兄弟の印 `mppHandoverReserved`（上流が MPP で、予約の行・注文の欄・署名の前の記録の行のどれかがある）。印があれば、一覧は他のどの区分より先に U（`mpp_handover_reserved`）、予定はどの根拠でも同じ語で拒否、既にある予定への署名の印も拒否; (2) 署名の前の記録の追記でも保留を見る（`held`。行を書かず、鍵を呼ばない）; (3) MPP の入口の開示は方針に依らず同じ。開示の和には、MPP の入口と手作業の返金の入口が同じ配備にあるときだけ `refund_terms_differ_by_entry` を足し、一覧の返金の案内には MPP の入口がある配備だけ 1 文足す（無い配備の出力は今までと同じ）; (4) 読めない行を厳しい側に: `rail` の無い行を x402 と読むのは、上流の offer が `exact` で、network・asset が行の宛先と同じで、MPP でしか払えない network でない時だけ。x402 と読んだ注文に、3 区分以上か Tempo の区分のある予算の予約の行があれば読めない注文にする。予約・記録の行があるのに注文の欄が無い購入は読めない注文、読めない注文への応答は方針が `manual` でも手作業の返金を約束しない。**試験**: 新規 `tests/unit/refund-mpp-handover.test.ts`（51 件）、`refund-list.test.ts` に 2 行。既存の試験は期待値を変えていない。`refund-core.test.ts` には足していない（そこにあるのは静的・動的の経路の保留で、この変更は触らない。MPP の分は新しいファイルに置いた）。sabotage: 印の規則を外す → 「never R」の試験が落ちる; 記録の境界の保留を外す → 「hold at authorization」の 3 件が落ちる; `rail` の無い行の検査・読めない注文の開示を外す → それぞれの試験が落ちる。**全試験**（最終）: 5,554 件成功、失敗は基点の 3 件（`guarded-transport` の T-A5・T-A6・T-A8）と、時々落ちる既知の 1 件（`multirail-compose`。M-T0 に記録済み）。その 1 つ前の実行は基点の 3 件だけ。途中の実行では、負荷で揺れる試験が 1〜2 件落ちた回がある（`diagnostics-sink` の p99、`router-cli` の起動、`multirail-compose`、`mcp-ingress` の 408。単独では通る。この変更の触らない経路）。**確かめていないもの**: MPP の予約の境界で止めた時の、保管の枠の解放と予算の保持の直接の試験（R-i の 1 回目が読んで確かめた。コードは M-T7c のまま）; 実チェーン・実購入（コードの経路は M-T10 と同じで、返金の道具は資金を動かさない）。**残り（この変更の外）**: 設定にある受け渡しの受取先が、返金の「申告だけの支払い」の受取先の集合に入っていない（PR 239 から。断る側に倒れる。R-i S2） |

## 独立レビューの記録

| # | 日付 | reviewer | 結果 |
|---|---|---|---|
| K-1 | 2026-12-13 | `gpt-6-astra`（Codex CLI、read-only。v1） | **CHANGES_REQUIRED**（必須 5: 途中の状態で型が通らない順序、`entry` の永続化が無い、名指しの完了条件が無い項（FR-M16・AC-M9・AC-M13・受け継ぐ受入）、M-T10 と M-T11 が直列、M-T11 のファイルと不変の確認。推奨 2: M-T7・M-T4 が大きい、基準と実購入の証拠の精度）。**v2 で反映** |
| K-2 | 2026-12-13 | `gpt-6-astra`（v2 の読み直し） | **APPROVE WITH CHANGES**（前回の 7 件は全て解決。推奨 1: 「既存の試験が全て通る」と「基準の失敗は許す」が食い違う）。反映（完了の決まりを 1 つにした。この 1 点は再レビューしていない） |
| R-a | 2026-12-13 | `gpt-6-astra`（M-T1・M-T2 の差分） | **CHANGES_REQUIRED**（必須 2: 今の入口の引き当てが `pay` を見ていない、x402 の重複の文言が変わった。推奨 1: 探りの失敗の試験が検査を通っていない）→ 3 件とも反映 → 読み直しで **APPROVE**（新しい指摘なし） |
| R-b | 2026-12-13 | `gpt-6-astra`（M-T3 の差分） | **APPROVE WITH CHANGES**（推奨 4、どれも試験: 余裕の試験が循環、見積もりに渡る calldata を見ていない、2 回目のブロックの読取の失敗と値の違い、`gas` 以外の最大）。反映（4 件目の `validBefore` は到達できないと分かり、その事実の試験にした。反映の後は再レビューしていない） |
| R-c | 2026-12-13 | `gpt-6-astra`（M-T4a の差分、4 回） | 1 回目 **CHANGES_REQUIRED**（必須 1: 鍵に渡す object が `Object.prototype` を継承し、待ちの間に足された `feePayer` で署名の対象が変わる。推奨 1: 鍵が失敗したあとのやり直しの試験が無い）→ 2 回目 **CHANGES_REQUIRED**（viem が取引を普通の object に写し直すので、状態を持つ getter で検査のあとに対象が変わる）→ 3 回目 **CHANGES_REQUIRED**（`Object.prototype.prehash` が署名ライブラリの option に入り、別の hash に署名する。推奨 2: 一般の Account では保証できない、陽性対照が封筒の hash しか見ていない）→ 4 回目 **APPROVE WITH CHANGES**（推奨 2: 守りの境界を書き「常に」を消す、`signed` を鍵の関数を確かめた後に立てる）。全て反映（M-T4a の記録の (a)〜(d)。4 回目の推奨の反映の後は再レビューしていない） |
| R-d | 2026-12-13 | `gpt-6-astra`（M-T4b、2 回） | 1 回目 **CHANGES_REQUIRED**（必須 1: 用意の `unsigned` を読んでいない。推奨 3: 入力の読取が try の外・数でない上限、正規でない符号化の試験が無い、challenge の id 以外の欄を縛っていない）→ 反映 → 2 回目 **APPROVE**（新しい指摘なし） |
| R-e | 2026-12-13 | `gpt-6-astra`（M-T5 を 2 回、M-T6 を 3 回。別々の差分で） | M-T5: 1 回目 **CHANGES_REQUIRED**（必須 2: 終端・注文より前の署名の前の記録の行が fail closed にならない、challenge の id の上限が探り・用意と食い違う。推奨 3: MPP の行の `tempo/charge` と見積もりの鍵、selector、同時の呼び出しと fsync の失敗の試験）→ 反映 → 2 回目 **APPROVE**。M-T6: 1 回目 **CHANGES_REQUIRED**（必須 2: 取り直しで消せないファイルを数え落とす、数え直しの後に x402 の誤りの順が変わる）→ 2 回目 **CHANGES_REQUIRED**（必須 1: `put` が書きかけの `.json` を片付けずに次を書く）→ 3 回目 **APPROVE** |
| R-f | 2026-12-13 | `gpt-6-astra`（M-T7a・M-T7b の差分） | **APPROVE WITH CHANGES**（必須なし。推奨 3: 購入の側の入口の照合の試験が無い、同時数の試験が見積もりの RPC を止めていない・handle の一致を見ていない、実際の rail では上限超過の理由が `offer_changed` になる）。反映（試験 3 件を足し、理由の違いは M-T7b の記録に書いた。反映の後は再レビューしていない） |
| R-g | 2026-12-13 | `gpt-6-astra`（M-T7c の差分、M-T8 の差分を別々に） | M-T7c: **APPROVE WITH CHANGES**（必須なし。推奨 2: 署名の途中で止まる場合の再起動、署名の間に寿命が最小を割る場合の試験）。試験 2 件を足した（反映の後は再レビューしていない）。M-T8: 1 回目 **CHANGES_REQUIRED**（必須 3: rail が署名できない account を起動時に通す、能力の client を起動時に確かめていない、Tempo の RPC のホストが拒否ホストに入っていることを確かめていない）→ 2 回目 **APPROVE** |
| R-h | 2026-12-13 | `gpt-6-astra`（全体。branch の全ファイルと wire の試験） | 1 回目 **APPROVE WITH CHANGES**（実装の必須なし。推奨 4 はどれも受入の試験の証拠: 「応答なし」が完全な 500 だった、署名の回数を RPC の数から推していた・鍵の前後の実プロセスの停止点が無い、記録と署名済みの取引の照合が calldata だけ、上限いっぱいの実物の credential が無い）→ 試験を足して 2 回目 **APPROVE WITH CHANGES**（4 件は解消。推奨 1: 試験のポーリングの後始末）→ 反映（その後は再レビューしていない）。**実装の必須の指摘は 2 回とも無いが、判定の語は APPROVE ではなく APPROVE WITH CHANGES** |
| R-j | 2026-12-14 | **`gpt-6.3-astra`**（Codex CLI の既定が替わった。オーナーの指示で、branch の全体を新しいモデルで見直し。正しさと、整理の候補の 2 つの目的） | 1 回目 **CHANGES_REQUIRED**（必須 3: ガス代と上流の額が別の予算のバケットに落ち得る、attribution memo が `0x…` の形の文字列を hex として hash する、Tempo の rail の運用者の集合に別のプロファイルの受取先が無い。推奨 2: 記録の無い MPP の発行を store が受ける、起動時に RPC の chain を確かめない。整理 5）→ 2 回目 **CHANGES_REQUIRED**（必須 1: 過去の行の綴り違いの合算。推奨 3: 試験 2 つの弱さ、x402 の同じ穴の報告）→ 設定で綴りを揃え（この行は未配備の branch にしか無いので移行は無し）、試験を直して 3 回目 **APPROVE**（残る推奨 1: x402 の穴を別に追う）。古いモデル（`gpt-6-astra`）の R-a〜R-h が見落とした必須が 3 件あった |
| R-m | 2026-12-14 | `gpt-6.3-astra`（Codex CLI、read-only。M-T10 の記録を手元の証拠と照らす） | 1 回目 **CHANGES_REQUIRED**（必須 3: ファイルに残していない読み取りを証拠のように書いていた、取り直しの「同じ値」が言い過ぎ）→ 書き直して 2 回目 **APPROVE WITH CHANGES**（推奨 4: 時刻の書き方、gas の上限と実績の区別、問い合わせた hash が証拠に無い、静的 route の存在。反映）。範囲の逸脱・公開してはいけない記述は無し |
| R-i | 2026-12-14 | `gpt-6.3-astra`（Codex CLI、read-only。main の取り込みの衝突の直しと M-T11 の差分、3 回） | 1 回目 **CHANGES_REQUIRED**（衝突の直しは両方の親の発行と保留の道を保っていると確認。必須 4: 「常に U」が対象外・進行中・提供済みの区分の後ろにある、`rail` を落とした MPP の行が x402 として読まれ R になる、読めない注文の応答が手作業の返金を約束する、開示の和と一覧の案内が MPP の例外を言わない。推奨 3: 既にある予定への署名の印、設定の受け渡しの受取先（PR 239 から。S2）、試験の弱い所。細部 1: 設計の表）→ S2 以外を反映 → 2 回目 **CHANGES_REQUIRED**（M1・M4・細部は解決。必須 3: 方式の欄も落ちた行は R のまま、読めない予約のある購入の予定に署名の印が付く、`created` の読めない注文の拒否が手作業の返金を約束する。推奨: 試験 4 点。S2 の先送りは可）→ 反映（試験は 3 点を足し、保管の枠と予算の直接の試験は足していない）→ 3 回目は 1 度目が**判定なし**（reviewer の側の内容フィルタで、判定を書く前に実行が止まった。結果は空。ここまでを `462c6ab` で commit）。オーナーの指示で同じ入力のまま再実行 → **CHANGES_REQUIRED**（2 回目の 3 件は解決。必須 1: `rail` を落として方式を `exact` に書き換えた MPP の行が x402 として読まれる）→ 宛先の検査を足す（上流の offer の network・asset があり、行の宛先と同じで、MPP でしか払えない network でない）→ 4 回目 **CHANGES_REQUIRED**（必須 1: network も書き換えた行。予算の予約に Tempo の 3 区分が残る）→ 予算の予約の行との食い違いで読めない注文にする → 5 回目 **CHANGES_REQUIRED**（**Router の書き手から届く道（途中で落ちた場合を含む）は無い**と確認。必須 1: 予約の行の額の形を崩す・先に 1 区分の予約を置く、で検査を素通りする。推奨 2: `quoteFingerprint` を上流の offer から計算し直して照らす（S4）、試験の追加）→ 生の行と 2 行目以降にも検査を掛け、試験 4 通りを足した。**この最後の直しは独立レビューの判定を受けていない**（ここで止めた: 3〜5 回目の必須は、journal の複数の行を手で書き換えた形だけで、回ごとに書き換えの範囲が広がる。journal を書き換えられる者は返金の行も直接書ける）。S4 は入れていない（既存の試験の fixture の指紋を書き換えることになる。残りとして報告）。必須の指摘は 5 回とも、矛盾した journal からの回復の道 → 6 回目 **APPROVE WITH CHANGES**（必須なし。5 回目の必須は解決、書き手から届く道は残っていない。推奨 2: S4 は後続でよい、予算の予約のある x402 の対照（1 区分・2 区分）を足す。細部 1: 読んだ後の重複の検査を消す）→ 対照 2 通りを足し、重複の検査を消した（この反映の後は再レビューしていない） |
