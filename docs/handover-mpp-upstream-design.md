# 上流が MPP（Tempo）の Provider への署名の引き渡し 設計 v3.1（オーナー承認済み、2026-12-13）

対象: branch `task/handover-mpp-upstream`（基点 `origin/main` `5d6a70e`）。入力は要件定義 v2.2（`docs/handover-mpp-upstream-requirements.md`、以下 R。2026-12-13 にオーナーが U-M1〜U-M5 を案のとおり決定）。
元の設計は `docs/credential-handover-design.md`（以下 D0）。本書はその増分で、D0 を変えると書いた所を除いて D0 のまま。
設計フェーズの成果物であり、実装は含まない。**オーナーの承認（2026-12-13）: v3.1 を承認、タスク化に進む。**
v1 は Codex（`gpt-6-astra`、CLI、read-only。`.claude_workflow/local/mpp-pull/design-review-1-result.md`）の独立レビューで **REVISE**（must-fix 8、should-fix 2）。v2 は全件を反映した（§11）。v2 の再レビュー（`design-review-2-result.md`）は **REVISE**（前回の 10 件は fixed 9・partly 1、新規 must 2・should 3）で、v3 はそれを反映した（§12）。3 回目（`design-review-3-result.md`）は **APPROVE**（指摘なし）。v3.1 は、そのあとのオーナーの指示（2026-12-13: Router は SubEtha の v2 と v3 の両方を使える状況にしておく）で §2・§3 の入口の決め方を変え、§1b を足した（**この変更は再レビューしていない**）。
印: 【事実】出典付き（基点のコード、または記録した試行）。【決定】本書の設計としての決め。【未確認】確かめていない（実装の前に確かめる）。

## 0. 設計の最初の確認（R FR-M17）: `feePayer: true` に自己払いの取引は通らない

【事実】（2026-12-13、Tempo Moderato、乱数の鍵と faucet、手元の `mppx/server` 0.11.0。記録 `.claude_workflow/local/mpp-pull/run-3.log`、手順は同じ場所の `feepayer-selfpaid-trial.ts`。各 0.01 pathUSD）

| 提供者の設定 | 署名した取引 | 結果 |
|---|---|---|
| 肩代わりなし | 自己払い（対照） | 200。領収の参照 = 署名した取引の hash。送金元の残高 −10,770（額 10,000 + ガス代 770）、手数料の支払者 = 送金元 |
| 肩代わりあり（手元の支払者） | SDK の肩代わりの形（対照） | 200。領収の参照 ≠ 署名した取引の hash。ガス代は支払者の口座から |
| 肩代わりあり（手元の支払者） | **自己払い**（肩代わりの印なし、`feeToken` 入り） | **500（2 回とも）。送金元・支払者・受取先の残高はどれも変わらない** |

理由【事実】: `mppx` の server は、手元の支払者があり challenge の `feePayer` が `false` でなければ、取引の形に依らず肩代わりの手続きに入る（`node_modules/mppx/dist/tempo/server/Charge.js:410-440`）。

【決定】**`feePayer: true` の challenge は、本スライスでは候補にしない**（今の pull の検査のまま。理由 `fee_payer`）。R AC-M14 は「候補にしない・署名 0 回」で固定する。外部の支払者（hosted）の設定は確かめていないので、同じく候補にしない（R FR-M17 の「確かめていない設定は候補にしない」）。
帰結: §2.2 の調査で読めた 45 件のうち、対象になり得るのは `feePayer: true` でない 26 件（うち GET の口を持つものだけ）。

## 1. 方針

**今ある部品をつなぐ。新しい core は作らない。** 署名の引き渡しの core（`src/core/handover.ts`）に、上流の方式で分かれる所を 4 つ足す（価格、発行、ヘッダ、開示）。Tempo の署名は、秘匿購入の pull の rail（`src/adapters/outbound/private-mpp.ts`）と署名口（`createGuardedTempoAccount`）を土台にする。

| 要るもの | 今ある部品 | 変えること |
|---|---|---|
| 未払いで challenge を読み、候補を選ぶ | `createPrivateMppRail` の `discover`（pull の検査） | 期限の無い challenge を候補にしない選択肢を足す（§4.1） |
| ガス代の見積もりと上限 | `estimateFee`、`capOf`、`priceOf(…, cap)`（動的 MPP） | core から呼ぶ（今の署名の引き渡しは呼ばない） |
| 署名だけして送出しない | `issueCredential`（読取だけの RPC、独立の再検査） | **取引は Router が組む。SDK の client（取引を組む側）は使わない**。credential の直列化だけ SDK の関数を使う（§5） |
| 署名の中身の検査 | `createGuardedTempoAccount`、`checkRawTempoTransfer` | **変えない**。この口は、用意した取引と完全一致の要求だけを通す別の署名口と、別の独立検査を持つ（§5.3） |
| 1 支払い 1 発行・保管・取り直し・再起動の照合 | D0 §5.4・§6・§8 | 行を 1 種類足す。保管の 1 件の上限を方式ごとにする（§6） |

秘匿購入と動的購入の経路は、挙動も journal の形も変えない（R SR-M2）。共有の関数に手を入れるのは `checkDynamicMppChallenge` の選択肢 1 つ（§4.1）と、見積もりの読取の許可リスト（§4.3）だけで、どちらも既定は今の挙動。

## 1b. SubEtha の v2 と v3 の併存（オーナーの指示、2026-12-13）

【決定】Router は、zUSDC の受け方として今の v2（`subetha-exact`）を残したまま、v3 の受け方をあとから**並べて**足せる作りにしておく。v3 そのものの設計は、zERC20 の v3 の SDK の公開を待つ（2026-12-10 の決定のまま。本スライスでは作らない）。本スライスが守ること:

- **入口の名前は設定で付ける**（§2・§3）。`(pay, 上流の方式)` から 1 つに決まる作りにしない。同じ `zusdc` を、v2 で受ける入口と v3 で受ける入口の両方として置ける。
- **受け方の違いは受信の rail（`InboundRail`）の中に閉じる**。本スライスが core に足す分岐は上流の方式（`rail`）だけで、受信の rail の名前（`subetha-exact`）での分岐は 1 つも足さない。今ある分岐（release、settle の前の印。`handover.ts:746, 1068, 1247`）は変えない。
- **journal の行と注文の記録は、受信の rail の名前をそのまま持つ**（今と同じ）。v3 の rail を足しても、v2 の行の読み方は変わらない。
- 本スライスで足す欄・行（`rail: "mpp"`、`handover_tempo_authorization`）は上流の側だけで、受信の版に依らない。

【未確認】v3 では、買い手が公式の x402 クライアントのままでは払えない見込み（2026-12-10 の見立て）。そうなら、この口の前提（買い手から見た Router は標準の x402 の Provider。R M-2）は v3 の入口では成り立たず、v3 の入口は別の受け方の要件から書くことになる。SDK が出てから確かめる。

## 2. 設定（`src/config.ts`）

- 【決定】`handover.profiles[]` に、上流が MPP のプロファイルを置ける:
  ```
  { id, pay: "usdc" | "zusdc", rail: "mpp", sourceRail, source: {…今と同じ…},
    destination: { scheme: "tempo/charge", network: "eip155:42431", asset, decimals, feeAsset, maxFee, feeMargin },
    maxUpstreamAmount, fee }
  ```
  `rail` を省くか `"x402"` なら今と同じ（今の検査・今の型）。`rail: "mpp"` では `tokenDomain` を禁じ、`feeAsset`・`maxFee`・`feeMargin` を必須にする（今の x402 の検査の裏返し【事実】`config.ts:1247-1272`）。destination の検査は動的 MPP のプロファイルと同じ関数を通す。
- 【決定】**network は Tempo Moderato（`eip155:42431`）だけ**。mainnet（`eip155:4217`）を書いた設定は起動時に `ConfigError`（R SR-M4・M-10）。受信と送信の組は 1:1 の表にある組だけ（Base Sepolia の USDC／zUSDC → Moderato の pathUSD。R FR-M2）。`feeAsset` は `destination.asset` と同じであること（本スライス。別の資産は扱わない）。
- 【決定】プロファイルに `entry`（入口の名前。小文字の英数字と `-`、32 字まで）を足す。**一意なのは `entry`**（今は `pay` ごとに 1 つ【事実】`config.ts:1371`）。省いたときは `pay` と同じ（今の設定はそのまま読め、入口も指紋も変わらない）。`rail: "mpp"` のプロファイルは `entry` が必須。同じ `pay`・同じ受信の rail・同じ上流の方式のプロファイルは 1 つまで。型は `HandoverProfile` を判別共用体にする（`rail: "x402"` は今の形のまま）。
- 【決定】`handover.tempo`（`rail: "mpp"` のプロファイルがあるとき必須、無いとき禁止）:
  ```
  tempo: { credentialLifetimeSeconds, minCredentialLifetimeMs, blockSkewToleranceSeconds, validityMarginSeconds, maxCredentialBytes }
  ```
  どれも safe integer で、範囲の外は起動時に `ConfigError`（R AC-M3 の「上限を超える設定は拒否」）:

  | 欄 | 既定 | 範囲 |
  |---|---|---|
  | `credentialLifetimeSeconds` | 240 | 30..=285 |
  | `minCredentialLifetimeMs` | 120000 | 10000..=`credentialLifetimeSeconds × 1000` |
  | `blockSkewToleranceSeconds` | 30 | 1..=60 |
  | `validityMarginSeconds` | 15 | 5..=120 |
  | `maxCredentialBytes` | 6144 | 2048..=8192 |

  加えて `credentialLifetimeSeconds + validityMarginSeconds ≤ 300`。チェーンの上限（ブロックの時刻から 300 秒）そのものは、§5.1 の 4 の (c) が読んだブロックの時刻から直接守る。
- 【決定】USDC の専用の受取先は、この口のプロファイルどうしでは同じでよい（x402 の上流と MPP の上流）。受信の支払いは発行の集合で 1 回しか使えない（D0 §5.4）ので、D0 §5.3 の「USDC の注文どうし」と同じ水準。既存の入口との分離の検査は今のまま。
- 指紋: `handoverAuthoritativeTermsOf` に、`rail: "mpp"` のプロファイルでは `handover.tempo` の全体を足す。x402 のプロファイルの指紋は 1 バイトも変えない（保持中の注文を止めない。試験で固定）。
- 予算: `handover.budget.buckets` に送信側の区分（Moderato の pathUSD）が要る（無ければ今と同じ `bucket_not_allowed`）。
- Tempo の送信鍵と RPC は、今の動的 MPP と同じ env・同じ能力（`MppTempoCapability`、`real-key` だけ）。`rail: "mpp"` のプロファイルがあるのに能力が無ければ起動しない。

## 3. URL と振り分け

- 【決定】買い手は**パスで入口を選ぶ**: `GET /x402/v1/handover/{entry}/{order}/{target}`。`{entry}` は設定の入口の名前（§2）で、`usdc`・`zusdc` は今のまま（上流が x402）。上流が MPP の入口は、運用の決まりとして `usdc-mpp`・`zusdc-mpp` と名付ける。
  `{entry}` → プロファイル（1 つ）。該当のプロファイルが無ければ今と同じ `unknown_pay` の 404。受け方の版が増えたら、入口を足すだけで済む（§1b）。
  自動で判別する案（両方の方式で上流を読む）は採らない: 未払いで起こせる上流への要求が倍になり、どちらの条件で注文したかが曖昧になる。
- `402` の `resource.url` は `<canonicalBaseUrl>/x402/v1/handover/{entry}`。説明の応答（`GET /x402/v1/handover`）の一覧に、方式ごとの入口と開示を足す。
- 注文の値の digest・索引・`order_mismatch` の検査は D0 のまま。**既にある注文を引くのは、プロファイルの有無を見る前**（発行済みの注文は、プロファイルを設定から外したあとも取り直せる。§6。新しい注文だけが `unknown_pay` になる）。引いた注文の `entry` が要求と違えば `order_mismatch`（今の `pay` の比較を `entry` の比較に広げる。x402 の注文では同じ結果）。
- 買い手が Router に払う側（`PAYMENT-SIGNATURE`、`X-PAYMENT` の拒否、402 の形）は変えない（R M-2）。

## 4. 注文の作成（D0 §4 への差分）

### 4.1 上流の読み取りと候補
- `discover` は秘匿購入の rail と同じ中身（`readCandidates` → `checkDynamicMppChallenge(…, {mode: "pull", method: "GET"})`）。この口のために rail の実体を別に 1 つ作る（`createHandoverTempoRail`。§5.2）。
- 【決定】`checkDynamicMppChallenge` の選択肢に `requireExpiry?: boolean` を足す（既定 `false` = 今の挙動）。この口は `true`: `expires` の無い challenge は候補にしない（新しい理由 `no_expiry`。R FR-M3・FR-M7）。
- 候補にならないもの（R AC-M6）は今の検査がそのまま落とす: `supportedModes` に `pull` が無い、`splits`・`memo` などの `methodDetails`、`session`、チェーン違い、運用者のアドレスが受取先、`feePayer: true`（§0）。運用者の集合は D0 §5.4 と同じ作り（`[Tempo の送信鍵, USDC の専用の受取先（あれば）, 設定の運用者アドレス]`）。

### 4.2 大きさの見積もり（R FR-M12b）
- credential は Router が組む（§5.2）ので、形は 1 通りに決まる: `"Payment " ‖ base64url(JSON({challenge: {…challenge の欄、request は base64url…}, payload: {signature: raw, type: "transaction"}, source}))`（`mppx` の `Credential.serialize`【事実】`node_modules/mppx/dist/Credential.js:145-160`）。
  `source` は SDK の client と同じ `Proof.proofSource({address: 送金元, chainId})`【事実】（`dist/tempo/client/Charge.js:226`）。
- 【決定】`credentialSizeBoundOf(challenge, sender, chainId)`: 上の関数で、**`raw` を長さが上限の仮の値**にして組んだ長さを返す（鍵は使わない）。仮の `raw` は、§5.1 の P の各欄を次の最大にし、**形の正しい固定の secp256k1 の署名（`r`・`s` が 32 バイトいっぱい、`yParity` 1）を付けた署名済みの取引の全体を `TxEnvelopeTempo.serialize` で直列化したもの**（署名なしの直列化に 65 を足す計算はしない: 署名の RLP の前置きと外側の一覧の前置きの分だけ短く見積もる。レビューの確認では、最大の欄で署名なし 214 バイト・署名つき 282 バイト）:
  `gas ≤ 30,000,000`、`maxFeePerGas < 2^64`、`maxPriorityFeePerGas = 1`、`validBefore < 2^40`、`chainId` は設定の値、`nonce = 0`、`nonceKey = 2^256−1`、call は 1 件で `data` は `transferWithMemo` の固定長（4 + 32×3 バイト）、`value = 0`、`feeToken`・`to` は 20 バイト。
  **§5.1 の用意は、この最大を超える欄を持つ P を作らない**（超えたら失敗。署名の前）。よって実際の credential ≤ 見積もり。
  試験: 各欄が最大の P に実際の鍵で署名した credential の長さ ≤ 見積もり（決定的な境界の試験。RLP の前置きが変わる長さと、base64url の 3 バイトの境界を含む）と、乱数の challenge・P での `実際 ≤ 見積もり`。
- 見積もりが `handover.tempo.maxCredentialBytes` を超える challenge は**候補から外す**（注文を作らない）。同じ検査を、最初の credential の読み直し（D0 §5.1 の 6。受信 settle の前）と発行の直前の読み直し（§5 の 2）でも行う。前者は `source_failed {not_sent, offer_unavailable}`、後者は `paid_undelivered`（未発行）。
- 保管の枠（D0 §6.1）は、方式ごとの 1 件の上限で取る（§6）。

### 4.3 価格（R FR-M4）
- `discover` で offer を選んだあと、`estimateFee(profileId, offer)`（読取の RPC だけ。宛先ホストの枠とは別に、門の quote の受付の中で行う）→ `capOf(profile, bound)` → `cap > destination.maxFee` なら注文を作らない（`upstream_failed`／`fee_over_limit`。402 にしない）→ `priceOf(profile, 額, {maxFee: cap, estimate})`。
  動的 MPP の quote と同じ式・同じ関数【事実】（`src/core/dynamic.ts:104-111, 191-227`）。手数料は `max(規則の手数料, cap)`。
- `HandoverPricing` に `maxFee?`・`estimate?` を足し、控えと journal の `created` に写す（x402 の注文には無い欄。x402 の行の形は変えない）。
- 見積もりの RPC は外部への読取なので、D0 §4.3 の門の受付（quote の頻度と同時数）の内側でだけ行う（R FR-M16）。
- 【決定】**この口の RPC は、許可リストにある読取だけ**（R AC-M2）: `eth_chainId`、`eth_getBlockByNumber`、`eth_estimateGas`、`eth_fillTransaction`（署名も送出もしない、欄を埋めるだけの読取。今の見積もりが使う）。これ以外は接続の前に拒否する。
  今の見積もり（`createMppDynamicPath` の `estimateFee`）は「送出・署名の名前を拒む」だけで、ほかのメソッドは通す【事実】（`mpp-dynamic.ts:848-852`）。見積もりの中身を共有の関数に切り出し、選択肢 `allowedMethods?` を足す（既定は今の挙動。この口は上の一覧を渡す）。
  注文の見積もり・用意（§5.1）のどちらも同じ包み（`privateReadOnlyRequestOf` と同じ作りで、一覧だけが違う）を通す。SDK は RPC を呼ばない（§5.2）。

### 4.4 予算（R FR-M4b）
- `handoverReservationOf` は、MPP のプロファイルでは区分を 3 つ返す: 受信の合計、上流の額、**ガス代の上限**（`{destination.network, feeAsset, maxFee}`）。`feeAsset = destination.asset` なので後ろの 2 つは同じ区分に合算される（今の `handoverBudgetCheck` の合算【事実】`handover.ts:147-153`）。
- 取る時点（verify の後・settle の前）、行（`handover_budget_reserved`）、戻さないこと、再生は D0 のまま。行の `reservation` に区分が 1 つ増えるだけで、再生は行の区分をそのまま数える。

## 5. 発行（D0 §5.4 への差分）

順序（太字が MPP で足す・変える段）:

1. zUSDC の release（今のまま）。
2. 上流の読み直し → 保存した offer と一致・`issueBy`・指紋（今のまま）。**大きさの見積もり（§4.2）**。
3. **用意（§5.1）**: ブロックを読み、取引 P を組む。組めなければ `paid_undelivered`（未発行。予約はまだ無い）。
4. 受信支払いの識別子 → **発行の予約**（今のまま。行 `handover_issuance_reserved`）。ここから先の失敗は全て `unknown`。
5. 期限と指紋の再確認（今のまま）。
6. **署名（§5.2・§5.3）**: 署名口の中で「記録（§5.4）→ 直前の再確認 → 鍵の呼び出し」をこの順に 1 回だけ行う。**記録を書くのはここだけ**（core は別に行を書かない）。
7. **独立の検査（§5.3）** → credential を組む。
8. ヘッダの検査（**名前 `Authorization`、値は `1..=maxCredentialBytes` の VCHAR と空白**）と寿命（**`min(validBefore × 1000, challenge の期限) − now ≥ minCredentialLifetimeMs`**。R FR-M8）。
9. 保管 → 行 `handover_issued` → 応答（今のまま）。

### 5.1 用意（署名しない。RPC は §4.3 の一覧の読取だけ）
`rail.prepare({profileId, offer, target, challenge, maxFee, issueBy})` が次を行い、凍結した `PreparedTempoTransfer` を返す:

1. 候補の中から、保存した offer と `stableJson` 一致の challenge を選ぶ。`maxFee`（注文に結び付けた cap）が `destination.maxFee` 以下であること。
2. `eth_getBlockByNumber("latest")` を 1 回: `baseFeePerGas` と `timestamp`。読めない → 失敗。**`|timestamp − floor(now/1000)| > blockSkewToleranceSeconds` → 失敗**（R FR-M7）。読んだ時刻を、壁時計（`now()`）と単調時計（`performance.now()`）の両方で控える。
3. ガスの上限: 見積もりと同じ読取を、**実際の calldata**（challenge に束縛した memo の `transferWithMemo`）で行い、**`gas = 見積もり + 5,000`**（`mppx` の client が足すのと同じ余裕【事実】`dist/tempo/client/Charge.js:235`）。手数料の上限・大きさの最大・記録に入るのはこの最終の `gas`。注文の時点の見積もり（§4.3）も同じ規則（見積もり + 5,000）で `bound` を出す（今の動的 MPP の見積もりの値は変えない: 足すのはこの口の側）。注文の時点の見積もりを P に流用する道は作らない。単価は今の規則（priority 1、`maxFeePerGas = min(feePerGasOf(baseFee), floor(cap × 10^12 / gas))`、`< baseFee` なら失敗）。`ceil(gas × maxFeePerGas / 10^12) ≤ cap`。各欄は §4.2 の最大の内。
4. `validBefore = min((a) floor(now/1000) + credentialLifetimeSeconds, (b) floor(challenge の期限/1000), (c) timestamp + 300 − validityMarginSeconds)`（R FR-M7）。
5. 残り: `min(validBefore × 1000, challenge の期限) − now ≥ minCredentialLifetimeMs`。満たなければ失敗。
6. P（**切り離した、深く不変の写し**: `calls` とその要素を含めて再帰的に凍結し、元の challenge・offer の object への参照を持たない。challenge と記録（§5.4）も同じく写しを取って凍結する）= `{type: "tempo", chainId, calls: [{to: asset, data, value: 0n}], gas, maxFeePerGas, maxPriorityFeePerGas: 1n, nonce: 0, nonceKey: 2^256−1, validBefore, feeToken}`。
   あわせて、送金元（Router の送信鍵のアドレス）、`signPayload = TxEnvelopeTempo.getSignPayload(P)`（署名の対象の hash）、`unsigned = TxEnvelopeTempo.serialize(P)`、challenge の id と期限、2 の控え。
   **P に無い欄は「無い」ことが決まっている**（`validAfter`・access list・`keyAuthorization`・authorization の一覧・`feePayerSignature`・肩代わりの印）。

2・3・5 の失敗は予約の前なので `paid_undelivered`（理由 `chain_time_unavailable`／`fee_over_cap`／`credential_lifetime`）。Router は署名を作っていない。

### 5.2 署名と credential（`rail.sign(prepared, {beforeSign, issueBy})`）
- 【決定】**SDK の client（`mppx/client` の `tempo.charge`。取引を組み、RPC を呼び、期限を決める側）はこの口では使わない**。理由: SDK は `gas`・単価・`validBefore`（既定 25 秒）を自分で決めるので、「署名の要求が P そのもの」にならない（R FR-M9）。
  Router は P を自分で組み（§5.1）、署名口（§5.3）に **P そのもの**を渡す。署名の要求を出すのは Router のこの 1 か所だけで、上流や SDK が署名の要求を作る経路は無い。
- 署名のあと、credential を SDK の直列化の関数で組む: `Credential.serialize({challenge, payload: {signature: raw, type: "transaction"}, source: Proof.proofSource({address, chainId})})`。challenge は読み直しで選んだものをそのまま（`opaque` を変えない）。
- SDK の client が同じ入力から作る credential と**同じ形**であることを、固定の SDK（`mppx` 0.11.0）で試験する: 同じ challenge・同じ鍵で SDK の client に pull の credential を作らせ、`validBefore`・`gas`・単価を除いて、credential の JSON の鍵の集合・`payload.type`・`source`・challenge の欄・取引の欄の集合と calldata が一致すること（§0 の試行で、署名の直前に `validBefore` だけ差し替えた取引が `mppx/server` に通ることは確かめてある）。
- 返すのは `{name: "Authorization", value, expiresAtMs: min(validBefore × 1000, challenge の期限), expectedRef: keccak256(raw)}`（R FR-M12）。Router は Tempo へ何も送らない（R FR-M6）。

### 5.3 この口の署名口と独立の検査（新規。既存の `createGuardedTempoAccount`・`checkRawTempoTransfer` は 1 行も変えない）
`createPreparedTempoSigner({account, prepared, beforeSign, now, monotonicNow, issueBy, limits})` は `sign(request)` を 1 つだけ持つ:

1. 2 回目以降の呼び出しは拒否（1 つの用意に署名は高々 1 回）。
2. **要求が P と完全一致**: `request` の自分の鍵の集合が P の鍵の集合と同じで、各欄が厳密に等しい（`calls` は 1 件で `to`・`data`・`value` が等しい、bigint は値、address は小文字化して比較）。加えて `TxEnvelopeTempo.serialize(request) === prepared.unsigned`。
   1 つでも違えば、**元の鍵を呼ばずに**投げる（R AC-M7: 受取先・額・資産・memo・`feeToken`・ガスの上限・単価・ガス代の合計・nonce の種類・`validBefore`・チェーン・呼び出しの追加・value・authorization の欄・肩代わりの印のどれを変えても 0 回）。
3. `await beforeSign(record)`（§5.4。fsync まで）。失敗 → 鍵を呼ばずに投げる。
4. **鍵を呼ぶ直前の再確認**（3 の待ちの後。P は計算し直さない。外れたら鍵を呼ばずに投げる → core は `unknown`）:
   - `now < issueBy`;
   - `min(validBefore × 1000, challenge の期限) − now ≥ minCredentialLifetimeMs`、かつ `validBefore ≤ floor(now/1000) + 300`;
   - ブロックの控えの新しさ: 単調時計で、§5.1 の 2 から `maxPreparedAgeMs`（定数 10 秒）以内;
   - 時計の飛び: 壁時計の経過と単調時計の経過の差が 2 秒以内（進む・戻るのどちらも。壁時計が飛んだら、(a)・(c) の前提が崩れるので署名しない）。
5. 元の鍵に渡す object は、**`prepare` が作った不変の写し（P）だけから**、この時点で新しく組む（`sign(request)` に渡された `request` の object は 2 の比較にしか使わない）。直後に `TxEnvelopeTempo.serialize(組んだ object) === prepared.unsigned` をもう一度確かめてから、`TempoTransaction.serialize` で渡す。鍵の呼び出しはここだけ。
   試験: `beforeSign` の待ちの間に `request`・`calls`・challenge の入れ子を書き換えようとしても、鍵に届く取引は記録と同じ（または凍結で書き換えが失敗する）。

独立の検査 `checkRawPreparedTransfer(raw, prepared)`（2 つ目の守り。R FR-M9。今の `checkRawTempoTransfer` は「今 + 60 秒以内」を要る【事実】（`mpp-dynamic.ts:389, 598`）ので使わない）:
`raw` を `TxEnvelopeTempo.deserialize` で復号する。復号した**署名済みの封筒**は、署名の前の取引と形が違う【事実】（`ox` は `signature` と復元した `from` を足し、`nonce` を `0n` で返し、call の 0 の `value` を省く。`node_modules/ox/tempo/TxEnvelopeTempo.ts:323`）。よって 2 つの決まりに分ける:
(i) **封筒**: 鍵の集合が「P の鍵 + `signature` + `from`」ちょうど（ほかの欄があれば拒否）。`signature` は secp256k1 の形、`from` は Router の送信鍵;
(ii) **取引の欄**: P と欄ごとに一致。正規化するのは 2 つだけ（`nonce` の `0`／`0n`、call の `value` の「無い」／`0n`）。ほかは厳密に等しい;
(iii) 再直列化が `raw` と一致; (iv) `getSignPayload(封筒から署名を除いた取引) === prepared.signPayload`; (v) 署名と `signPayload` から復元した送金元 = Router の送信鍵;
(vi) 組んだ credential の長さ ≤ §4.2 の見積もり ≤ `maxCredentialBytes`。
試験は、まず**正しい署名が通ること**（実際の鍵で署名した P の往復）を置き、そのうえで欄ごとの改変を行う。
1 つでも外れたら値を渡さない（core は `unknown`）。署名口の検査を外した試験で、この検査が単独で止めることを示す。

### 5.4 署名の前の記録（R FR-M11）
- 【決定】新しい行 `handover_tempo_authorization`（fsync を待つ。x402 の記録の形とは別）。**書くのは §5.3 の 3 の `beforeSign` だけ**:
  ```
  { rv: 1, network, chainId, from, to (資産), data (calldata の全体), value: "0", feeToken, gas, maxFeePerGas, maxPriorityFeePerGas,
    nonce: "0", nonceKey (16 進), validBefore, absent: ["validAfter","accessList","keyAuthorization","authorizationList","feePayerSignature"],
    unsigned (署名の前の直列化の全体), signPayload, challengeId, challengeExpiresAtMs, recipient, amount, memo }
  ```
  `unsigned` と `signPayload` で、署名に入る全ての欄が一意に決まる（R FR-M11 の「全ての欄」）。値はどれもチェーンに出る公開の値（署名・credential を含まない）。`recipient`・`amount`・`memo` は `data` の写し（運用者が読むため）。
  `beforeSign` に渡す記録は、凍結した P から `prepare` の中で 1 度だけ作る。
- store（`recordHandoverTempoAuthorization`）: `handover_issuance_reserved` の後にだけ受け、1 購入に 1 行まで（2 行目は拒否）。行の形は厳密に検査する（再生も同じ検査。形が違えば `handoverInvalid`）。書けない・不明 → `beforeSign` が投げ、鍵は呼ばれない（`unknown`。予約は消費済み）。
- **再起動**: この行があって `handover_issued` が無い購入は、今の「予約の行あり・発行の行なし」と同じ `unknown`／`interrupted_after_reservation`（D0 §8 の表。行が 1 つ増えても帰結は同じ）。再署名しない。
- 記録のあとは P を変えない（期限を計算し直さない、別の challenge に替えない）。§5.3 の 4 が外れたら、やり直さずに止める。

## 6. 保管・応答・開示

- 保管（`src/core/handover-vault.ts`）【事実】: 今は 1 件の値の上限 3072 B が、枠（`reserve`）・書き込みの検査（`put`）・読み出しの上限（`readBounded`）・起動時の検査に固定で入っている。ヘッダの名前は形だけを見ており、`Authorization` は今も通る。
  【決定】
  - `reserve(paymentId, maxValueBytes?)`: 省けば 3072（x402。今と同じ枠）。MPP は `handover.tempo.maxCredentialBytes`。枠はその値から今と同じ式で求め、**その購入の上限として覚える**。`put` はその購入の上限で値を検査する（x402 の注文は今と同じ 3072 で落ちる）。
  - **読み出しと起動時の検査は、設定に依らない固定の最大（8192 B の値から求めた大きさ）で行う**。設定から MPP のプロファイルを外した・`maxCredentialBytes` を下げたあとの再起動でも、既に発行した credential のファイルは読めて、期限まで取り直せる（期限・sha256 の照合は今のまま）。起動時に数え直す枠は、ファイルの実際の大きさ（今と同じ）。
  - 件数とバイト数の全体の上限は変えない（R FR-M12b）。再開の時の枠の取り直し（D0 §5.5）は、注文の方式の上限で取る。
- `200` の本文は D0 §7 と同じ形で、`header.name = "Authorization"`、`upstream.method = "GET"`。取り直し・期限切れ（410）・読めない（409）も同じ。保管の削除は `expiresAtMs`。
- 開示（R FR-M13）: MPP のプロファイルでは、固定の文の集合を**差し替える**（x402 の集合は変えない）。x402 と共通の 5 つ（`may_pay_without_credential`、`issued_once_not_executed_once`、`router_does_not_see_upstream`、`payer_is_router_key`、`order_value_is_secret`）に次を足す:
  - `no_refund_mpp`: 返金は無い（返金の方針が `manual` の配備でも、この入口では手作業の返金を約束しない。R FR-M15）。
  - `credential_expires_minutes`: 署名は発行から数分で切れる（`expiresAt`）。切れたら使えない。期限切れは未払いの証明でも返金でもない。
  - `bound_to_one_challenge`: 署名は上流の 1 つの challenge に結び付く。上流が URL や本文に結び付けるかは上流の実装による。
  - `anyone_can_broadcast`: 署名済みの取引は誰でもチェーンに送出できる。送出されると送金は成立するが、上流がデータを返すとは限らない。値を外に出さないこと。
  - `upstream_failure_not_proof`: 上流の拒否・応答の喪失・時間切れは、送金されなかったことの証明ではない。Router は代わりの署名を発行しない。
  USDC のプロファイルの追加の文（`usdc_not_bound_to_order`）は同じ。
- 状態の語・射影は D0 のまま（`credential_issued`。R FR-M14）。**MPP の注文の射影にだけ** `upstreamRail: "mpp"` を足す。x402 の注文の射影は 1 欄も変えない（欄が無いこと = x402）。

## 7. 返金との関係（PR 239 が main に入った後）

- 本スライスの journal の行（`handover_tempo_authorization`）は、PR 239 の x402 の記録（EIP-3009 の形）と名前も形も別。PR 239 の道具は知らない行を読み飛ばす【未確認】（T-0 で確かめる）。
- 【決定】R FR-M15・AC-M10 の実装（MPP の上流で発行の予約まで進んだ注文は常に U、どの証拠でも R にしない。`manual` の配備で MPP の入口の開示が返金を約束しない）は、**PR 239 が main に入り、この branch を main に載せ直した後の最後のタスク**にする。
  そのタスクは AC-M10 の残りも持つ: 保留（`refund_hold`）が x402 の場合と同じ 4 か所（`deliver` の最初、`destination_pending` の追記、署名を返す形の発行の予約、秘匿購入の発行の予約）で効くことに加えて、**この口の新しい境界（§5.3 の 3 の記録の行の追記）でも保留を見て、保留中なら行を書かず鍵を呼ばない**こと。受入（AC-M10）は、その統合を試験で確かめるまで未達として扱う。
  それまでは、PR 239 の区分の既定（知らない形は U）に依る。PR 239 が先に入らないまま本スライスを出す場合、返金の方針は `none` の配備に限る（testnet の配備は `none`）。
- 予約の前に止まった MPP の注文（§5.1 の失敗）は、Router が署名を作っていないので、x402 の場合と同じ扱い（PR 239 の規則で R になり得る）。

## 8. 既存コードの接続点

| ファイル | 変更 |
|---|---|
| `src/config.ts` | `HandoverProfile` を判別共用体に。`rail: "mpp"` の検査、`handover.tempo`、`pay` × 方式の一意、指紋（§2） |
| `src/http/handover-entry.ts`・`src/http/app.ts` | `{entry}` に `usdc-mpp`・`zusdc-mpp`。記録の置き換えは今のまま |
| `src/core/handover.ts`・`handover-types.ts` | 方式で分かれる 4 か所: 価格（§4.3）、予約の区分（§4.4）、発行（§5）、ヘッダと開示（§6）。`deps.outbound` を方式ごとの rail に（x402 は今の実体）。x402 の経路の順序と行は変えない |
| `src/ports/private-outbound.ts` | 変えない。新しい口 `HandoverTempoRail`（`discover`・`estimateFee`・`sizeBound`・`prepare`・`sign`）を `src/ports/handover-outbound.ts` に置く |
| `src/adapters/outbound/private-mpp.ts` | 未払いの読み取り（`readCandidates`）と RPC の組み立てを共有の関数に切り出す（秘匿の rail は包み。挙動不変を既存の試験で確かめる）。新規 `src/adapters/outbound/handover-tempo.ts`（用意・署名口・独立の検査・credential の組み立て） |
| `src/adapters/outbound/mpp-dynamic.ts` | `checkDynamicMppChallenge` に `requireExpiry`、見積もりの読取に `allowedMethods`（どちらも既定は今の挙動）。`createGuardedTempoAccount`・`checkRawTempoTransfer` は変えない |
| `src/core/store.ts`・`intent.ts` | 行 `handover_tempo_authorization` の適用・厳密な形の検査・1 行まで。`created` の `handover` 欄は、**MPP の注文だけ** `rail: "mpp"`・`maxFee`・`estimate` を持つ（3 つとも必須で検査）。**`rail` の無い行は x402**で、今の x402 の行の形・鍵の集合の検査は変えない（今の journal がそのまま再生できる。試験で固定）。射影の `upstreamRail` も MPP だけ |
| `src/core/handover-vault.ts` | 購入ごとの値の上限、読み出しの固定の最大（§6） |
| `src/main.ts` | `rail: "mpp"` のプロファイルがあるときだけ: Tempo の能力、守られた transport（今の作り）、rail の合成 |

MCP・`@subetha/payer`・静的 route・動的・秘匿の経路は変えない。

## 9. 試験の計画（R の受入条件との対応）

| 受入 | 試験 |
|---|---|
| AC-M1 | wire: 手を加えていない `@x402/fetch` で払い（USDC、zUSDC）、`200` の `Authorization` を別の接続から**本物の `mppx/server`** の fixture に出す。fixture のチェーンは合成の RPC で、`mppx/server` が検査・送出・領収の作成に使う読取と送出に答えるもの（今の秘匿購入の試験の合成 RPC を広げる【未確認】。T-0 で確かめる）。領収の参照 = `expectedRef`。**`mppx/server` を別の合成の Provider で代えない**: 合成の RPC を作れなければ AC-M1 は未達として報告し、オーナーに戻す |
| AC-M2 | 全経路（注文・用意・署名）で、RPC の呼び出しを記録し、§4.3 の一覧の 4 つだけであること（見積もりの 2 つの道: `eth_fillTransaction` が使える場合と、使えず `eth_estimateGas` に落ちる場合の両方）。一覧に無いメソッド（`eth_sendRawTransaction`・`eth_call`・`wallet_*`・未知の名前）は接続の前に拒否。元の鍵の spy が高々 1 回 |
| AC-M3 | `validBefore` の 3 通り（寿命・challenge の期限・ブロックの時刻がそれぞれ最小）と秒の切り捨ての境界。期限なし・ブロックを読めない・時刻のずれ（古い・先）・残り不足で署名 0 回かつ `paid_undelivered`。設定の範囲の外の拒否（欄ごと）。記録の待ちの間に、時計が進む・戻る・飛ぶ、ブロックの控えが古くなる、`issueBy` を過ぎる、残りが最小値を割る、のそれぞれで鍵の呼び出しが 0 回かつ `unknown` |
| AC-M4 | 署名のあとに時計を進め、返す前の寿命が足りない → `unknown`、値は渡らない |
| AC-M5・AC-M6 | 読み直しで額・受取先・資産・realm・条件が違う → 未発行。id と期限だけ違う → 発行。候補外の challenge の一覧（1 件ずつ）で注文が作られない |
| AC-M7 | 署名口に、P から 1 欄だけ変えた要求を渡す（欄ごとに 1 件の表。欄の追加・削除を含む）→ 元の鍵の呼び出しが 0 回。上流が challenge を変えた場合は §5.1 の 1 で止まる。署名口の検査を外した版で、独立の検査（§5.3）が欄ごとに止めることを別に示す。SDK の client の credential と同じ形であること（§5.2） |
| AC-M8 | cap が `maxFee` を超える見積もりで注文なし。用意の時点でガス代が cap を超える → 署名 0 回・`paid_undelivered`。予算の 3 区分・合算・戻らない・再起動・同時の購入 |
| AC-M9 | 記録の行が書けない → 署名 0 回。行から P の全欄と `signPayload` が読め、発行した取引と一致。4 つの停止点（記録の前・後、署名の最中・後）で再起動して署名が合わせて高々 1 回、`unknown` |
| AC-M10 | §7 の最後のタスク（PR 239 の後） |
| AC-M11 | 開示の各項が 402・200・説明の応答にある。fixture が送出のあと応答を返さない場合、状態は `credential_issued` のまま、取り直しは同じ値、署名は増えない |
| AC-M12 | 設定なしで MPP の入口が 404。既存の試験と golden が変更なしで通る。x402 のプロファイルの指紋が変わらない |
| AC-M13 | 上限いっぱいの credential が発行・保管・再起動の後の取り直しまで通る（再起動の前に MPP のプロファイルを外す・上限を下げる場合を含む）。上限を超える challenge が 3 つの時点でそれぞれ止まる。全体の枠が足りないと settle の前に止まる。x402 の注文は今と同じ 3072 B で落ちる。見積もりの境界の試験（各欄が最大）と `実際 ≤ 見積もり`の性質の試験 |
| AC-M14 | `feePayer: true` の challenge で注文が作られず、署名 0 回 |

別のゲート（Moderato での実購入）は、実装のあとに支払いの範囲を書いてオーナーの確認をもらう。

## 10. 残す危険・未確認

- **寿命の間のガス代の上昇**: 単価は署名の時点の baseFee の 2.4 倍まで（cap の内）。240 秒の間にそれを超えて上がると、Provider が送出しても取り込まれない（買い手から見ると期限切れと同じ）。
- **Router の時計**: `validBefore` は Router の時計とブロックの時刻の両方で縛る。時計が許容（30 秒）を超えてずれていると発行できない（fail closed）。許容の内のずれは、寿命が最大 30 秒短く・長くなる（上限 300 秒は `validityMarginSeconds` で守る）。
- **`getSignPayload` と元の鍵の署名の対象が同じであること**【未確認】: viem の Tempo の直列化と `ox` の `getSignPayload` が同じ hash を与えることを、T-0 で実際の署名から確かめる（署名から復元した送金元が鍵のアドレスになること）。違えば設計を直してから実装に進む（§5.3 の (iv)・(v) が依る）。
- **Router が組んだ credential が `mppx/server` に通ること**: §0 の試行は SDK の client が組んだ取引の `validBefore` だけを差し替えたもの。Router が全欄を組む形は、AC-M1 の fixture（本物の `mppx/server`）と、実装のあとの Moderato の実購入（別のゲート）で確かめる。
- **見積もりの口が実際の calldata を受けられるか**【未確認】: 今の `estimateFee` は仮の memo で見積もる。§5.1 の 3 のために calldata を引数にできるかを T-0 で確かめる（切り出した共有の関数に引数を足す。できなければ設計を直してから進む。注文の時点の見積もりは流用しない）。
- **`gas` の余裕（+5,000）が足りるか**: Router が組んだ取引で、AC-M1 の fixture と Moderato の実購入（別のゲート）で確かめる。§0 の試行では、自己払いの取引の実際のガスは 295,983（上限 311,353）だった。
- **実在の Provider**（R §7 のまま）: 確かめたのは `mppx/server` だけ。
- **使える Provider の数**: §0 の帰結と GET だけの制限で、今の一覧では少数。POST と肩代わりの形は次の増分（R U-M1・U-M3）。

## 11. v1 → v2 の対応（Codex 設計レビュー 1 回目、REVISE）

| # | 指摘 | 対応 |
|---|---|---|
| 1 must | SDK の値を無視して P に署名するのは、「違えば署名 0 回」（R FR-M9・AC-M7）を弱める | SDK の client を使わない。署名の要求は Router が組んだ P だけで、署名口は要求と P の完全一致を見る（§5.2・§5.3）。試験の「または」を削った |
| 2 must | 独立の検査（`checkRawTempoTransfer`）が 60 秒の上限を持つ | この口の別の検査 `checkRawPreparedTransfer`（§5.3）。既存の検査は変えない |
| 3 must | 記録を書く所が 2 つある | 署名口の `beforeSign` の 1 か所だけ（§5 の 6、§5.4） |
| 4 must | 最後の待ちのあとの時刻の再確認が無い | §5.3 の 4（`issueBy`・残りの寿命・ブロックの控えの新しさ・時計の飛び）。P は計算し直さない |
| 5 must | 保管の読み出し・書き込みの上限が固定 | 購入ごとの上限と、設定に依らない読み出しの最大（§6）。ヘッダの名前の懸念は事実でなかったので削った |
| 6 must | AC-M1 の代わりの fixture は受入を弱める | 削った。本物の `mppx/server` だけ。作れなければ未達として戻す（§9） |
| 7 must | 見積もりの読取が許可リストでない | この口の全ての RPC に 4 つの一覧（§4.3）。既存の経路の既定は変えない |
| 8 must | `rail`・`upstreamRail` を無条件に足すと x402 の行・射影が変わる | MPP の注文だけ。欄が無いこと = x402（§6・§8） |
| 9 should | 大きさの見積もりの直列化の決まり | credential の形、`source`、各欄の最大、用意での強制、境界の試験（§4.2） |
| 10 should | 設定の値の範囲 | §2 の表 |

## 12. v2 → v3 の対応（Codex 設計レビュー 2 回目、REVISE。前回の 10 件は fixed 9・partly 1）

| # | 指摘 | 対応 |
|---|---|---|
| 1 must | 復号した封筒は署名の前の取引と形が違う（`signature`・`from`、`nonce` の型、0 の `value`）。文字どおりの一致は正しい取引も落とす | §5.3: 封筒の決まりと取引の欄の決まりに分け、正規化は 2 つだけ。正しい署名が通る試験を先に置く |
| 2 must（前回 9 の残り） | 大きさの見積もりが RLP の前置きを数えていない（+65 ではなく +68） | §4.2: 固定の署名を付けた署名済みの取引の全体を直列化して求める。境界の試験 |
| 3 should | 凍結が浅い。記録の待ちの間の書き換え | §5.1 の 6・§5.3 の 5: 切り離した深く不変の写し、鍵に渡す object はその写しだけから組む。試験 |
| 4 should | SDK が足す 5,000 の余裕が無くなる。古い見積もりの流用 | §5.1 の 3: `gas = 見積もり + 5,000`。流用の道を削った（§10） |
| 5 should | AC-M10 の保留の 4 か所が書かれていない | §7: 4 か所と、新しい記録の境界 |
| 6 note | 既存の注文を引くのはプロファイルの有無の前、見積もりの 2 つの道の試験 | §3・§9 |
