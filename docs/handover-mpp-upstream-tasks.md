# 上流が MPP（Tempo）の Provider への署名の引き渡し タスク v2（下書き）

入力: 要件 v2.2（`docs/handover-mpp-upstream-requirements.md`、以下 R）、設計 v3.1（`docs/handover-mpp-upstream-design.md`、以下 D。2026-12-13 にオーナーが承認）。
branch `task/handover-mpp-upstream`（基点 `origin/main` `5d6a70e`）。書き手は 1 人。
v1 は Codex（`gpt-6-astra`、CLI、read-only。`.claude_workflow/local/mpp-pull/tasks-review-1-result.md`）の独立レビューで **CHANGES_REQUIRED**（must 5、should 2）。v2 は全件を反映した（末尾の表）。

**順序**: M-T0 → M-T9 は上から順に 1 つずつ（同時に進めない）。**M-T10 と M-T11 は、どちらも M-T9 の後に、それぞれの条件が満たされたときに別々に行う**（互いに依らない）。

**各タスクの完了**: 書いた試験が通る、表の sabotage で名指しの試験が落ちる、`npm run types` が通る、**その時点で既存の試験が、M-T0 で控えた「基点で既に落ちる試験」を除いて全て通る**。基点で落ちる試験は M-T0 で名前と理由を記録し、この変更に依らないこと（基点の版でも落ちること）を確かめたものだけを除外にする（今分かっているのは環境に依る `tests/wire/guarded-transport.test.ts` の 3 件と、時々落ちる `tests/wire/multirail-compose.test.ts` の 1 件）。**それ以外の失敗が 1 件でもあれば完了にしない**（原因を書くだけでは足りない。直すか、基点でも落ちることを示して M-T0 の一覧に足す）。途中の状態でも型と既存の挙動が成り立つように、口を変えるタスクが、その口を使う側の合わせ込みも持つ。sabotage は実装のタスク（M-T1〜M-T8、M-T11）に適用し、確認・通し・実購入のタスク（M-T0・M-T9・M-T10）には適用しない。

**レビューの区切り**（Codex、read-only。指摘を直してからコミット）: R-a = M-T1〜M-T2、R-b = M-T3、R-c = M-T4a、R-d = M-T4b、R-e = M-T5〜M-T6、R-f = M-T7a〜M-T7b、R-g = M-T7c〜M-T8、R-h = M-T9（全体）、R-i = M-T11。

**返金の方針**: M-T11 が終わるまで、MPP のプロファイルを置く配備は返金の方針 `none` に限る（D §7）。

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
- M-T10 の範囲の確認。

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
