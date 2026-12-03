# 上流用の支払いの署名を返す購入（credential handover）設計 v3.1（下書き）

対象: branch `task/credential-handover`（基点 `origin/main` `5b0aef4`）。入力は要件定義 v2.4（`docs/credential-handover-requirements.md`、以下 R）。
設計フェーズの成果物であり、実装は含まない。オーナーの確認の前の下書き。
v1 は Codex（`gpt-6-astra`、CLI、`.claude_workflow/local/ch-design-review1.md`）の独立レビューで **REVISE**（must-fix 9、should-fix 1）。v2 は全件を反映した。v2 の再レビュー（`ch-design-review2.md`）は **REVISE**（前回の fixed 4・partly 6、うち新規・残りの must 5・should 1）で、v3 はそれを反映した（§13）。（§12 に v1 → v2 の対応表）。
印: 【事実】出典付き（基点のコード）。【決定】本書の設計としての決め。【未確認】確かめていない（実装の前に確かめる）。

## 1. 方針

**今ある部品をつなぎ、新しい core を 1 つ足す。** 既存の口の経路で変えるのは 1 点だけ（§5.3 の、x402 の受信 preflight に足す `to` の検査）。

| 部品 | 今の持ち主 | この口での使い方 |
|---|---|---|
| 標準クライアントの受け方（402 の発行、手元の署名の検査、最初の credential の耐久の結び付け、**verify の前の `source_pending`**、challenge を返さない応答） | 標準入口（`src/http/x402-entry.ts`、`orchestrator.ts` の `quoteStandard`／`purchaseStandardLocked`、`:1192-1197`） | 同じ手順を新しい core に写す（静的 route 専用の関数は呼ばない） |
| 上流の価格の確認と、送らない署名（`discover`・`issueCredential`） | 秘匿購入の x402 の送信 rail（`src/adapters/outbound/private-x402.ts`） | 中身を共有の関数に切り出して両方から使う（§5.4。秘匿の挙動は変えない） |
| 発行の予約（1 支払い 1 発行、再起動をまたぐ） | `store.ts` の `#consumedInbound`（秘匿購入の予約行から作る） | 予約行をもう 1 種類足し、**同じ集合**に入れる |
| 未払いで起こせる仕事の上限 | `src/core/dynamic-gate.ts`（quote の受付、購入の lease、宛先ホストの lease。`:225, 251, 262, 285`） | 同じ型の門をこの口のために 1 つ作る（§4.3） |

新しく作るもの: core `src/core/handover.ts`、HTTP の口 `src/http/handover-entry.ts`、署名の値の私的な保管 `src/core/handover-vault.ts`、設定の `handover` 節。

## 2. 設定（`src/config.ts`）

- 【決定】`router.handover`（無指定ならこの口は存在しない: パスは今と同じ 404。config golden は不変。R SR-H2）。**`router.dynamic`・`router.private` が無くても単独で有効にできる**:
  ```
  handover: {
    profiles: [ { id, pay: "usdc" | "zusdc", sourceRail: "x402" | "subetha-exact", source: {network, asset, decimals, payTo?}, destination: {…動的プロファイルと同じ形…}, maxUpstreamAmount, fee } ],
    budget:   { maxPurchases, buckets: [{network, asset, maxPerPurchase, maxTotal}] },      // 今の dynamic.budget と同じ形・同じ意味
    limits:   { …今の dynamic の門の設定と同じ形（送信元・全体・宛先ホストの頻度と同時数）…, maxUnsettledPromotionsPerDay },
    acceptSeconds, issueGraceMs, minCredentialLifetimeMs, vaultDir, maxStoredCredentials, maxStoredBytes
  }
  ```
  `profiles` は動的プロファイルと同じ形の検査（destination の規則・`fee`・`maxUpstreamAmount`）を通すが、**`dynamic.profiles` には入れない**。型は別（`HandoverProfile`。`DynamicProfile.sourceRail` の許す値は変えない【事実】`config.ts:191, 855-857`）。
  `pay` は同じ値を 1 つまで（R FR-H3 の allowlist）。destination は x402 の EVM だけ。受信と送信の資産は 1:1 の組だけ（今の動的と同じ表の検査）。
- 【決定】**予算はこの口のもの**（`handover.budget`）: 今の `Budget` の実装（`src/core/budget.ts`）の実体を別に 1 つ持ち、`dynamic.budget`・`router.budget` の数え方に触れない。予約は **verify が通った後・settle の前**に、行 `handover_budget_reserved {reservation}` と不可分に行う（§5.1 の 9）。
  再起動の再生はこの行を数える（今の `dynamic.reservation` の再生【事実】`budget.ts:84-85` と同じ仕組みの、別の行）。数えるのは **verify を通って settle に進んだ購入**（その後 `unknown` になった分を含む。今の動的と同じ意味。R FR-H19）。
- 【決定】**USDC の受取先はこの口に専用**: `pay: "usdc"` の `source.payTo` は、同じ network・資産を受ける全ての静的 route・動的プロファイル・秘匿プロファイルの受取先と**違う**こと、Router の送信鍵のアドレスでもないことを起動時に検査する（同じなら `ConfigError`）。
  理由は §5.3。運用の含意: 自前の facilitator を使う network では、送金先の許可リストにこのアドレスを足す（`docs/base-sepolia-facilitator-requirements.md` SR-B3。実購入の前のオーナーのゲート）。
- `pay: "zusdc"` は `source.payTo` を持たない（受取先は注文ごと）。額の上限は今の `SUBETHA_EXACT_MAX_AMOUNT`（20,000）をこの口の合計にも適用する。
- 指紋: `handoverAuthoritativeTermsOf(profile, handover)` = プロファイルの全体 + `acceptSeconds`・`issueGraceMs`・`minCredentialLifetimeMs`。注文に写し、購入の各段で照合する（変わっていれば `quote_changed`。R FR-H8）。

## 3. URL と振り分け（`src/http/app.ts` に 1 分岐、`src/http/handover-entry.ts`）

- 【決定】`GET /x402/v1/handover/{pay}/{order}/{target}`
  - `pay`: `usdc`／`zusdc`。
  - `order`: 買い手が作る注文の値。**小文字の hex ちょうど 64 字**。それ以外は 400（何も作らない。R FR-H1b）。Router が持つのは `orderDigest = sha256("handover-order-v1" ‖ principalId ‖ order)` だけ。
  - `target`: 上流の URL の base64url（padding なし、復号後 ≤ 2048 B、復号した文字列が `parseUpstreamUrl` を通り、**再符号化が入力と一致**すること）。上流の URL のクエリは `target` の中に入る。
- 【決定】`GET /x402/v1/handover`（後ろに何も無い）= **説明の応答**: 200、プロファイルの一覧と開示の全項（§8）。注文も offer も作らず、上流へも送らない（R FR-H17・AC-11）。
- 認証は今のまま Bearer の principal。`GET` 以外は 405。`handover` 節が無ければ全部 404。
- `402` の `resource.url` は `<canonicalBaseUrl>/x402/v1/handover/{pay}`（注文の値と上流の URL を入れない: `resource` は買い手の payload に写され、facilitator に渡る）。
- この口のパスは、Router の診断・一般ログに書く前に `{order}` と `{target}` を固定の語に置き換える（R FR-H14）。

## 4. 注文の作成（支払いヘッダの無い GET）

**直列化**【決定】: 検索から記録までを `withKey("handover-order\0" + orderDigest)` の中で行う（同じ値への同時の最初の GET は 1 つだけが作り、残りは作られた注文を見て §7 の `order_open` になる）。購入（§5）も同じ鍵を取る。

1. 形の検査（§3）。`PAYMENT-SIGNATURE`・`X-PAYMENT` があれば §5 へ。
2. 鍵を取り、`orderDigest` で注文を引く（§4.1）。**あれば 402 を返さない**（§7）。
3. 受付（§4.3 の門の quote の口）。超過は 429（I/O 無し）。
4. 上流の読み取り: 送信 rail の `discover(profileId, {url, method: "GET"})`。宛先ホストの lease を取ってから送り、読み終えたら返す。動的と同じ規則で offer を 1 つ選ぶ。失敗は 502（402 にしない）。
5. 価格: 今の `priceOf(profile, 上流の額)`。1 件の上限と `handover.budget` の区分の検査（予約はまだしない）。
6. 受信の offer: `inbound.createOffer`（印 `entry: "handover"`）。core は注文の作成のたびに**作成の乱数** `gen`（128 bit）を作り、`routeBinding = handover|<profileId>|GET|<url>|<orderDigest>|<gen>`（各要素 `encodeURIComponent`）とする。
7. 記録: **控え（今の `QuoteLedger` の実装の、この口の実体）**に 1 行。行は `{orderDigest, pay, profileId, principalId, url, upstreamOffer, sourceOffer, pricing, acceptBy, issueBy, terms 指紋}`。満杯なら 503（402 にしない）。
8. 応答: 402、`PAYMENT-REQUIRED`（ヘッダと本文）。`accepts[0]` は requirements の 8 項目だけ。本文に開示（§8）を添える。

### 4.1 注文の索引と値の寿命
- core は `orderDigest → 記録` の索引を、**journal（昇格した注文。永続）**と**控え（未払いの注文。期限まで）**の両方から作る（再起動で作り直す）。journal を先に見る。
  同じ `orderDigest` に journal の記録が 2 つ現れたら「曖昧」として以後どちらも引かない（fail closed）。
- 【決定】**値と注文の対応**（R FR-H1b）: 昇格した注文の値は**永久に**その注文のもの（同じ値で新しい 402 は出ない）。
  未払いのまま期限が切れて控えから消えた注文【事実: 控えは期限切れの行を落とす】（`src/core/quote-ledger.ts:210-215, 440-442`）の値は、**新しい注文**に使える。古い offer を再び見せることはない: 新しい注文は新しい期限と新しい `gen` を持つ。
  zUSDC では、facilitator に渡す資源の digest（`routeBinding` から）と requester の digest（内部の requestId `ho:<orderDigest>:<gen>` から）が `gen` で毎回変わるので、facilitator から見て新しい組になる
  （同じ digest の組を送ると、古い注文が facilitator に残っていれば `existing` で返り、今の規則で `order_exists` として断られる【事実】`subetha-exact.ts:379-390, 410-414`）。
  それでも facilitator が `existing` を返したら、今と同じく `order_exists` の 503（402 にしない）。
  昇格の時（§5.1 の 5）、同じ鍵の中で journal の索引に同じ `orderDigest` が無いことをもう一度確かめる。
- 引いた注文の `pay`・`url` が要求と一致しなければ、何も作らずに 409 `order_mismatch`。principal が違えば digest が違うので「存在しない」になる（R FR-H14）。

### 4.2 期限【決定】（どれも注文の作成時に絶対時刻で決め、控えと journal に写す）
- `acceptBy = 発行 + acceptSeconds`: Router が credential を受ける上限。
- 注文の受信の期限 `offer.extra.expiresAt`: USDC は `acceptBy + maxTimeoutSeconds`、zUSDC は facilitator の注文の期限。`validBefore ≤ これ`を要る。
- **`issueBy = acceptBy + issueGraceMs`: 上流用の署名を作ってよい上限**（R FR-H8 の「注文の期限内」）。受信の settle・release が長引いてこれを過ぎたら未発行で止める。
- `validBefore`: 買い手の署名の値。「払われたかもしれない」上限として開示する。
- zUSDC は `maxTimeoutSeconds + 余裕 > 注文の残り`なら今と同じ `order_window_short` で 503。

### 4.3 門（R FR-H18）
- 【決定】`handover.limits` から今の `createDynamicGate` と同じ型の門を 1 つ作る（`router.dynamic` に依らない）。使う口は今の動的と同じ 3 つ:
  **quote の受付**（§4 の 3。送信元・全体の頻度）、**購入の lease**（§5.1 の 1。送信元・全体の同時数と頻度。無効な購入の繰り返しを数える）、**宛先ホストの lease**（上流の読み取りのたび。別名で増やせない）。
- 上流への通信は、今の動的と同じ作りの守られた transport（解決した**アドレス**の枠・リダイレクト不可・期限・大きさの上限）を、`handover` があるときに作って送信 rail に渡す
  （今は `router.dynamic` があるときだけ作る【事実】`main.ts:802-812`。作り方は同じ関数で、動的の実体とは別）。facilitator・RPC への通信は今の経路のまま。

## 5. 購入（`PAYMENT-SIGNATURE` 付きの GET）

形の検査（今の標準入口と同じ: `X-PAYMENT` は 400、base64 の JSON、`x402Version: 2`、authorization の 6 項目と署名の形）→ 注文の鍵（§4）を取る → `orderDigest` で注文を引く（無ければ固定の 404）→ 記録を読み直して判断する。

### 5.1 最初の credential（順序が要点。**外へ credential を送るのは 8 から**）
1. **購入の lease**（§4.3）を取る（取れなければ 429、何も書かない）。この lease は**要求の終わりに必ず返す**（成功でも失敗でも。保管の枠とは別）。以下の 2・3 で落ちる無効な購入もこの lease で数える。
2. 同じ credential か: 今の `standardCredentialDigest`。結び付いた digest と同じなら §5.5、違えば 409 `credential_conflict`（外へ送らない）。
3. 手元の検査（1 つでも落ちれば 409 `payment_not_accepted`。結び付けない、外へ送らない、何も書かない。今の標準入口の「最初の credential が手元の検査に落ちた」と同じ扱いで、署名が本物なら応答に `presentedValidBefore` を示す）:
   (a) `inbound.checkSignature(offer, credential)`; (b) 買い手の `accepted` の 8 項目が保存した offer と一致;
   (c) adapter の同期の `preflight`（印 `handover` の規則: `to === offer.payTo`、`value === offer.amount`、`validAfter ≤ 今`、`validBefore ≤ offer.extra.expiresAt`、`extra` の許す鍵）;
   (d) `now < acceptBy`、指紋が今の設定と一致。
4. **未決済の昇格の上限**（`handover.limits.maxUnsettledPromotionsPerDay`。昇格したが `source_settled` に至らなかった注文の、直近 24 時間の数。journal から数え直せる）と**保管の枠**（§6.1）。どちらかが足りなければ 503（何も書かない）。
   保管の枠は、発行に至らない終端で返し、発行したら署名の期限まで持つ。
5. **昇格と結び付け**: 直前に §4.1 の再確認をして、journal に `created`（**この口の形**: 静的の `created` と同じ共通の欄 + `handover` 欄。**`dynamic` 欄を持たない**。予算の予約はまだ書かない）→ `source_credential_bound {digest, payer, validBefore}`（今の行）。どちらも fsync を待つ。
   ここから先の停止は必ず耐久の行を残す（R FR-H7 の「払われたかもしれない」期限の記録。今の標準入口と同じく、結び付けを先に書く【事実】`orchestrator.ts:970-973`）。
   **`dynamic` 欄を持たせない理由**【事実】: 今の動的の予算の再生は、`dynamic` 欄を持つ `created` を全て数え、予約の無い行があると以後の昇格を止める（`src/core/budget.ts:96-114`）。store の復元もそういう行を `dynamicInvalid` にする（`src/core/store.ts:142-144, 399, 448, 788-795`）。
   この口の行は `handover` 欄だけを持ち、store は**専用の復元**（`handoverFieldsOf`。読めなければ `handoverInvalid` として fail closed）で読む。動的の検査と再生には 1 行も触れない。
   静的の予算の再生は、route の予約を持たないこの行を数えない（今の静的の再生が動的の行を無視するのと同じ扱い【事実】`budget.ts:227-232`。この口の行も無視されることを試験で固定する）。
   持ち主の値の照合（§7 の `readable()`）と入口の振り分けは `handover` 欄の有無で決める（`dynamic` 欄の有無に相乗りしない）。
6. 上流の読み直し（1 回目。R FR-H7）: 宛先ホストの lease → `discover` → 保存した上流の offer と `stableJson` 一致。外れたら `source_failed {not_sent, reason: offer_changed | offer_unavailable}` を書いて 409（credential は Router の外へ出ていない。`validBefore` の開示は残る）。
7. **`source_pending`**（今の標準の購入と同じく **verify の前**【事実】`orchestrator.ts:1192-1197`）。
8. verify。拒否・失敗は今の規則の終端（`rejected`／`source_failed`）。**再起動で状態が `source_pending` なら、今の規則どおり受信レグ `unknown`**（verify を送ったかもしれないので、再び送らない。R FR-H5・AC-6）。
9. **予算の予約**: `handover.budget` の検査と行 `handover_budget_reserved {reservation}` を不可分に（同じ mutex の中で検査 → append → 加算）。足りなければ `source_failed {not_sent: settle を始めていない, reason: budget_exhausted}`（verify は送った。`validBefore` の開示は残る）。
   資金の無い本物の署名は verify で落ちるので、予算を消費しない（R FR-H19。買い手の残高を読む口は今の `InboundRail` に無い【事実】`src/ports/inbound.ts:175-210`）。
10. 期限 → settle → `source_settled {txRef, eventId}`（今の標準の購入の段）。settle の拒否・不明は今の規則の終端（受信レグ `unknown` を含む）。
11. 5 の後・7 の前で戻る・止まる場合は、今の標準入口と同じく `source_failed {not_sent}` を書いて終わらせる（再開の時に期限・設定が外れていた場合を含む）。

### 5.2 受信 adapter の変更
- `src/adapters/inbound/x402.ts`【決定】:
  - 印 `entry: "handover"`: `createOffer` が受けて `extra.entry` に写す。印のある offer の `preflight` は `payload.challengeNonce` を要らず、`to`・`value`・`validAfter`・`validBefore` を手元で検査する
    （今の nonce 束縛の検査は `nonce`・`to`・`value`・`validBefore` を見る。`validAfter` は見ない【事実】`:329-352`）。nonce は任意。`checkSignature` を足す（今は無い【事実】）。
  - この口の USDC 用に adapter を**別に 1 つ**作る（受取先 = §2 の専用のアドレス、`entry` 必須: 印の無い `createOffer` を拒む）。既存の rail の生成と引数は変えない。
  - **既存の全ての実体に足す 1 つの検査**（§5.3。R SR-H2 の明示の例外）。
- `src/adapters/inbound/subetha-exact.ts`【決定】: 今の標準 offer の印 `entry: "x402"` と同じ規則を `entry: "handover"` にも当てる。requester の digest は内部の requestId `ho:<orderDigest>:<gen>` から（§4.1）。`sourceTag` を渡す。
  adapter は `handover` に `zusdc` があるときも作る（今は静的 route か台帳があるときだけ【事実】`main.ts:1028-1032`）。
- 合成（`src/main.ts`）: `inboundByRoute` に `handover:<profileId>` の鍵で登録し、**`forOffer()` に `routeBinding` の先頭語 `handover` の分岐を足す**（今は既存の binding・プロファイルしか引かない【事実】`main.ts:629-632`）。

### 5.3 入口をまたがない（R FR-H6・AC-4。**どちらの向きも外への呼び出しの前に断る**）
- **既存の入口の authorization → この口**: この口の USDC の受取先は専用（§2）なので、既存の入口のための authorization（`to` = 既存の受取先）は §5.1 の 3 (c) の `to` の検査で落ちる。zUSDC は注文ごとの受取先なので同じ。包みを載せ替えても、再起動の後でも同じ（`to` は署名に入る）。
- **この口の authorization → 既存の入口**: 今の x402 の受信 preflight は、nonce 束縛が無効な実体（静的 route）では署名の `to` を見ない【事実】（`x402.ts:329-352`）。載せ替えた包みは上流の読み取りと facilitator の verify まで届いてしまう。
  【決定】x402（EVM）の受信 adapter の `preflight` に、**束縛の有無に依らず**次を足す: **`payload.authorization` が object であるとき**、その `to` が address の形で `offer.payTo` と一致すること（外れたら今の `offer_mismatch` と同じ拒否。外への呼び出しの前）。
  **`payload.authorization` を持たない payload は今のまま通す**【事実】（T-4 の実装の前の確認、2026-12-04）: nonce 束縛の無い実体（静的 route）は、今 payload から `challengeNonce` しか読まず（`x402.ts:287-355`）、
  標準の facilitator（`@x402/evm` 2.28.0 の `exact`）は `permit2Authorization` を持つ payload を Permit2 として verify する（`node_modules/@x402/evm/dist/esm/exact/facilitator/index.mjs:814-861`）。
  つまり `authorization` の無い正当な credential（Permit2）が今は通り得る（`docs/base-sepolia-facilitator-requirements.md:87` も同じことを書いている）。v3.1 の「既存の正当な credential は必ず `to === offer.payTo`」は誤りだったので取り消す。
  この条件付きの検査で FR-H6 は保たれる: この口の authorization は必ず EIP-3009 の形（§5.1 の 3 (c) が `authorization` の全項目を要る）なので、既存の入口に載せ替えれば `payload.authorization.to` = この口の専用の受取先を持ち、手元で落ちる。
  EIP-3009 の署名は Permit2 の署名として使えないので、`authorization` を外して持ち込んでも支払いにならない（ただしその形の要求は手元では止まらず、今と同じく facilitator まで届いて断られる。「外への呼び出しの前に断る」が成り立つのは、authorization をそのまま保って載せ替えた場合）。
  **変わること**: `authorization` を持ち `to` が受取先と違う（または読めない）credential が、今は facilitator まで行って落ちるところを手元で落ちる（結果の語と呼び出し回数が変わる）。
  **もう 1 つ、今は通り得て以後は通らなくなる形がある**【事実】（実装レビュー 1 回目）: 標準の facilitator は `permit2Authorization` の有無だけで Permit2 を選ぶので、正しい Permit2 の payload に、使われない余分な `authorization`（中身が空・`to` が違う）が付いたものは今は通り得る。
  この形は以後、手元で断られる。標準のクライアントはこの形を作らない。この差を既存の試験で確かめて記録する。
  秘匿購入・動的の実体は束縛が有効で、今も `to` を見ている。
- **印**: core は `extra.entry === "handover"` の offer だけをこの口で扱い、既存の口は印のある offer を今の「入口をまたがない」検査で断る。
- **設定の変更をまたぐ分離**【決定】: 「専用」は今の設定だけでなく**過去にも**成り立たせる。Router は、この口の USDC の受取先として使ったアドレスを journal の行
  `handover_recipient_registered {network, asset, payTo}` に残す（起動時、未登録なら 1 行。store が再生して集合を持つ）。起動時の検査は次の両方（どちらかに当たれば `ConfigError`）:
  (i) 今の静的 route・動的・秘匿の受取先が、**登録済みの（今または過去の）この口の受取先**と同じ network・資産で一致する;
  (ii) 今のこの口の受取先が、journal にある**この口でない購入**の受信の受取先（`source.payTo`）と同じ network・資産で一致する。
  これで、受取先を付け替えても、古い authorization（期限内）が別の入口で `to` の検査を通ることは無い。(ii) は購入の記録のあるアドレスしか拾えない。既存の入口に設定しただけで購入の無いアドレスをこの口に付け替える場合と、journal を捨てて作り直した場合は、Router には検出できない。
  **運用の規則**【決定】（手順書に書く。実装レビュー 1 回目で訂正）: **一度どれかの入口の受取先に使ったアドレスを、もう一方の種類の入口（既存の入口 ⇔ この口）の受取先に使い回さない。この口の受取先には新しく作ったアドレスを使う。**
  「期限を待てばよい」とはしない: nonce 束縛の無い既存の x402 受信は署名の `validBefore` を注文の期限で縛っておらず【事実】（その検査は束縛が有効なときだけ。`src/adapters/inbound/x402.ts` の `bindAuthorizationNonce` の分岐）、
  facilitator も残り時間が足りることしか見ないので、古い authorization がいつ切れるかを Router は確かめられない。既存の検査は変えない。
  受取先・プロファイルを変えれば指紋が変わり、保持中の注文は `quote_changed` で止まる。
- **USDC の注文どうし**（R D-8）: 同じ額の別の注文 B に、B の値・B の principal で出された A の署名は、B の手元の検査を全て満たせば B として通る。その支払いは §5.4 の集合で 1 回しか発行に使えない。

### 5.4 発行（`source_settled` の後、同じ鍵の中）
1. zUSDC だけ: `inbound.release`（今の `deliver()` の先頭と同じ呼び出し・同じ行 `source_released`）。`released` でなければ `paid_undelivered`（未発行）。
2. 上流の読み直し（2 回目。R FR-H8）: 宛先ホストの lease → `discover` → 保存した上流の offer と `stableJson` 一致、`now < issueBy`、指紋の一致。外れたら `paid_undelivered`（`offer_changed`／`offer_unavailable`／`approval_expired`／`quote_changed`）。
3. `inboundIdentity = ${sourceRail}|${network}|${txRef}|${eventId}`（秘匿と同じ形）。`eventId` が無ければ `paid_undelivered`／`handover_inbound_identity_missing`。
4. **予約**: `store.reserveHandoverIssuance(paymentId, orderDigest, inboundIdentity)`。同じ mutex の中で `#issuedOrders`（新）と `#consumedInbound`（**秘匿と共有**）を検査 → 行 `handover_issuance_reserved` を append（fsync）→ 集合を更新。
   `collision` → `unknown`／`handover_issuance_duplicate`、書けたか不明 → `unknown`／`handover_issuance_unknown`。
5. **署名の直前にもう一度** `now < issueBy` と指紋（1〜4 の待ちの後）。外れたら `unknown`／`handover_issue_deadline`（予約は消費済み。署名していない）。
6. 署名: 送信 rail の `issueCredential`（transport に触れない）。失敗 → `unknown`／`handover_issue_failed`。
7. ヘッダの検査（名前 `PAYMENT-SIGNATURE`、値は 1..=3072 B の VCHAR）と寿命（`expiresAtMs − now ≥ minCredentialLifetimeMs`）。外れたら値を捨て `unknown`。
8. **保管 → 記録の順**（§6・§8）: 保管に書いて fsync → 行 `handover_issued {headerName, headerSha256, expiresAtMs, storedBytes}`。状態 `credential_issued`。
9. zUSDC だけ: `complete` の報告（§5.6）。応答 200（§7）。

**送信 rail**【決定】: `createPrivateX402Rail` の中身（未払いの読み取り、offer の検査、`signX402PaymentOnly`、領収の検査）を共有の関数に切り出し、運用者アドレスの集合を**引数**にする。
秘匿の rail は今と同じ集合を渡す包みになる（挙動不変。既存の秘匿の試験で確かめる）。今の `operatorAddressesOf` は `sourceRail === "subetha"` 以外で `profile.source.payTo` を集合に入れるので、
受取先を持たない `subetha-exact` のプロファイルでは `undefined` が入り、offer の検査で落ちる【事実】（`private-x402.ts:66-68`、`x402-dynamic.ts:237-238, 298`）。
この口の集合は `[Router の送信鍵, USDC の専用の受取先（あれば）, 設定の運用者アドレス]`（`undefined` を入れない）。

### 5.5 結び付いた credential の再送・再開
- 状態が `created` で結び付きがある（`source_pending` の前に止まった）→ その要求が §5.1 の 1 で取った購入の lease を**そのまま使い**（1 つの要求に lease は 1 つ。取り直さない）、保管の枠（§5.1 の 4）を**取り直してから**、§5.1 の 6（読み直し）→ 7 → 8 と続ける。取れない・期限や設定が外れた → `source_failed {not_sent}`。
- 状態が `created` で結び付きが無い（昇格の `created` を書いた直後に止まった）→ 注文は開いたまま。次に来た credential を §5.1 の 1 から「最初の credential」として扱う（5 では `created` を書き直さず、結び付けだけを書く）。
- `credential_issued` → §7 の取り直し。それ以外 → 今の状態を challenge なしで返す。verify・settle・発行は起こさない。

### 5.6 facilitator への complete（zUSDC）
- 【決定】`credential_issued` → `outcome: "delivered"`、未発行の終端（`paid_undelivered`）→ `"failed"`、`unknown` → 送らない（今の `reportComplete` と同じ分け方）。
- 【事実】（2026-12-04 に protocol `origin/main` `6ac6b09` で確認）complete を受けるのは **SubEtha Coordinator**（2026-11-27 より前の呼び名は「multi-Provider facilitator」。`docs/NAMES.md`）。
  Coordinator は取引を送らず gas も払わない（それは x402 の facilitator = settle facilitator の役目）。本書の「facilitator の注文」「facilitator への complete」は Coordinator のこと。
  complete は「Provider／Router からの配達結果の**報告**であり、ちょうど 1 回の物理的な配達の証明ではない」と定義されている（`packages/zerc20-v2-adapter/src/burn-sale-backend.ts:1820-1824`）。
  Coordinator 側での効果は帳簿だけ: (a) その注文を終端として扱い、同じ requester・資源の新しい注文を妨げなくなる（`:760-767`）; (b) Provider の削除の可否（`:1059-1068`）;
  (c) 運用者の一覧で「配達が不確か」から外れる（`:1868`）; (d) 状態の表示が `authorized` から `delivered`／`failed` になる（`:1798, 1913`）; (e) 以後の release は `already-delivered`／`already-failed`（`:1388`）。
  返金・手数料・買い手への開示の判断には使われていない（`docs/FEES.md`・`docs/PROTOCOL.md` に complete の記述は無い）。
  したがって、Router の定義（結果を保存し、持ち主が取り出せる状態にした = `delivered`）のまま「署名を引き渡せる状態にした」を `delivered` と報告してよい。
  `unknown` で報告しない注文は、Coordinator の運用者の一覧に「配達が不確か」として残る（今の経路と同じ）。

## 6. 署名の値の保管（`src/core/handover-vault.ts`）

- 場所: `handover.vaultDir`（0700）。1 購入 1 ファイル `<paymentId>.json`（0600、`{headerName, headerValue, expiresAtMs}`）。乱数名の一時ファイル `<paymentId>.tmp-<乱数>` を排他作成 → 書く → `fsync` → rename → ディレクトリを `fsync`。
- 値があってよい場所はこのファイル・発行側のメモリ・持ち主への応答だけ（R FR-H15）。journal には sha256 と大きさだけ。
- **6.1 枠**: `reserve(paymentId)` は `count + 1 ≤ maxStoredCredentials` かつ `bytes + 上限 ≤ maxStoredBytes` のときだけ成功（同期・プロセス内の 1 つの状態）。**受信へ credential を送る前**に取り、未発行の終端で返す。
  再起動時は、照合（§8）の後に**残した保管のファイルの件数とバイト数を数えて**始める。再開できる注文（状態 `created`）は枠を持たずに始まり、再開の時に取り直す（§5.5）。数え終わるまで受付を開かない。
- **6.2 期限**: `expiresAtMs` で**ファイルを削除してから**行 `handover_credential_expired` を書く（状態は変えない。射影の `handover.artifact = "expired"`）。
- **6.3 読み出し**: 取り出すたびに `sha256(値) === 記録の headerSha256` を確かめる。違う・無い → 409 `handover_credential_unavailable`（再署名しない）。
- **6.4 発行の記録が書けなかったとき**【決定】: `handover_issued` の append が失敗・不明のとき（行が disk に届いた後で fsync が失敗し、journal が以後使えなくなる場合を含む【事実】`src/core/journal.ts:290-297`）、
  **保管のファイルを消さない**。その要求には署名を返さず、実行を閉じる（`unknown` の行を書けるとは仮定しない）。帰結は再起動の照合（§8）が、**再生できた行と残ったファイルの組**で決める。

## 7. 応答（`PAYMENT-SIGNATURE` 付き、および既に注文のある値への GET）

**402 は 1 つも無い。`PAYMENT-REQUIRED` も、署名できる offer も付けない**（`PAYMENT-SIGNATURE`・`X-PAYMENT` のどちらでも。R FR-H5・FR-H6）。

| 場合 | status | 本文 |
|---|---|---|
| `credential_issued`、保管あり | **200** | `{paymentId, status: "credential_issued", upstream: {url, method: "GET"}, header: {name, value}, expiresAt, disclosures}`。`PAYMENT-RESPONSE` = 受信の領収 |
| `credential_issued`、期限切れ | **410** `handover_credential_expired` | 射影 |
| `credential_issued`、保管が読めない | **409** `handover_credential_unavailable` | 射影 |
| settle 済みで未発行・`unknown` | **409** `paid_no_credential` | 射影 + どのレグが成立したか |
| 進行中・受信が未確定 | **409** `payment_unresolved` | 射影 + 開示（`mayStillSettleUntil`） |
| 手元の検査に落ちた／違う credential／受信の拒否 | **409** `payment_not_accepted`／`credential_conflict`／`payment_not_completed` | 射影（あれば）+ 開示 |
| 注文が未払いのまま（402 を見せた後の、支払いの無い再 GET） | **409** `order_open` | 「この値の注文は既にある。買い直すなら新しい値で」 |
| 値は同じで `pay`・上流が違う | **409** `order_mismatch` | 固定 |
| 引けない | **404** `not_found` | 固定 |

- 取り直し（R FR-H15）= 同じ URL への支払いの無い GET が表の 1 行目に当たること。新しい署名は作らない。
- 状態の参照は今の `GET /v1/purchases/{paymentId}` も使える: この口の購入は `x-router-owner-key` に**注文の値**を要る（今の動的の `ownerKey` と同じ比べ方。`readable()` に 1 分岐）。合わなければ今と同じ 404。射影は署名の値を含まない。

## 8. 状態・journal・再起動の照合

- 新しい状態: `credential_issued`（意味は R FR-H16）。`delivered` は使わない。
- 新しい行: `handover_budget_reserved`、`handover_issuance_reserved`、`handover_issued`、`handover_credential_expired`、`handover_recipient_registered`（§5.3）。既存の行は形を変えずに使う。
- **再起動の照合**（R FR-H11。再 settle・再署名はしない。受付は照合が済むまで開かない）。**最後の 1 行ではなく、再生した行の全体から store が導く状態と欄で決める**
  （`source_completed`・`source_complete_unreported`・`handover_credential_expired` は状態を変えない行で、後ろに付いていても下の判定を変えない【事実: complete の行は状態を保つ】`store.ts:493-511`）:

  | 再生した行から導く状態 | 保管のファイル | 帰結 |
  |---|---|---|
  | `created`、結び付きなし | — | 開いた注文（§5.5） |
  | `created`、結び付きあり | — | 再開できる（§5.5） |
  | `source_pending` | — | 受信レグ `unknown`（今の規則） |
  | `source_settled`（release の有無に依らず。発行の予約の行なし） | あれば削除 | `paid_undelivered`／`interrupted_at_restart`（未発行） |
  | 発行の予約の行あり、`handover_issued` の行なし | あれば削除 | `unknown`／`interrupted_after_reservation` |
  | `handover_issued` の行あり、期限の行なし、期限内 | あり・sha256 一致 | `credential_issued`（取り直せる） |
  | 同上 | なし・不一致 | `credential_issued` のまま、取り出しは 409（再署名しない）。不一致のファイルは削除 |
  | `handover_issued` の行あり、期限を過ぎた・期限の行あり | あれば削除 | `credential_issued`、artifact は `expired`（期限の行が無ければ書く） |
  | その他の終端（`rejected`・`source_failed`・`paid_undelivered`・`unknown`） | あれば削除 | 変えない |

  加えて、`vaultDir` の一時ファイル（`*.tmp-*`）と、store に対応する購入の無いファイルは全て削除する。zUSDC の complete の未報告は今の起動時の掃き出しが続ける（`credential_issued` → `delivered`、未発行の終端 → `failed`）。
- journal に書けない・fsync できないとき: 今の store の規則（実行を閉じ、先の段へ進まない）。その時点の値の扱いは §6.4、帰結は上の表。
- 開示（R FR-H17）: 説明の応答（§3）・402 の本文・200 の本文に同じ固定の文の集合。USDC のプロファイルだけ「署名は注文に暗号的に結び付かない」を足す。

## 9. 既存コードの接続点

| ファイル | 変更 |
|---|---|
| `src/config.ts` | `handover` 節の解析と検査（§2）。無指定のときの値は今と同じ |
| `src/http/app.ts` | `handover` の分岐 1 つ（今の標準入口の分岐の前）。記録の置き換え（§3） |
| `src/core/store.ts` | `handover` 欄の専用の復元（`handoverFieldsOf`／`handoverInvalid`）、行 5 種の適用、`#issuedOrders`、`reserveHandoverIssuance`、`#consumedInbound` を両方の予約行から作る、登録済みの受取先の集合、未決済の昇格の数、再起動の照合 |
| `src/core/intent.ts`・`orchestrator.ts` | 状態 `credential_issued` の射影、`readable()` の 1 分岐、入口をまたがない検査に印 `handover` |
| `src/core/budget.ts` | この口の実体は行 `handover_budget_reserved` から再生する（再生の入口を 1 つ足す）。今の実体の挙動は不変 |
| `src/adapters/inbound/x402.ts` | 印 `handover` の規則と `checkSignature`。**全ての実体の preflight に `to` の検査**（§5.3。既存の挙動の唯一の変更） |
| `src/adapters/inbound/subetha-exact.ts` | 印 `handover` を標準 offer と同じ規則に |
| `src/adapters/outbound/private-x402.ts` | 中身を共有の関数に切り出す（運用者アドレスを引数に）。秘匿の rail は包み |
| `src/main.ts` | `handover` があるときだけ: 2 つの受信 adapter、`forOffer()` の分岐、送信 rail・門・守られた transport・budget・core・vault の合成（`dynamic`・`private` の有無に依らない） |
| 新規 | `src/core/handover.ts`、`src/core/handover-vault.ts`、`src/http/handover-entry.ts` |

MCP・`@subetha/payer`・一覧の既存の項目は変えない（一覧に `handover` の項目を 1 つ足すだけ）。

## 10. 試験の計画（R の受入条件との対応）

| R | 試験 |
|---|---|
| AC-1・AC-2 | wire: 実物の `@x402/fetch` + `@x402/evm`（hook なし。zUSDC は `spendControls` だけ）× 合成 facilitator × x402 の Provider の fixture。受け取ったヘッダで fixture が 200 と領収（payer = Router の送信鍵）。署名を遅らせた場合（`acceptBy`・注文の期限の内と外）。資産ごと。`dynamic`・`private` の設定なしの構成でも |
| AC-3 | 送信 rail の transport の spy: この口の全経路で有料の送出 0 回 |
| AC-4 | 同時・再送・再起動での一意性; 違う authorization; zUSDC の注文またぎの拒否; USDC の「保証しないこと」（A の署名 + B の `accepted`・値・principal で通り、その後 A は発行されない）; 額違い・値を知らない・principal 違いの拒否; **両方の向きの入口またぎが外への呼び出し 0 回**（既存の入口の authorization を載せ替えてこの口へ; この口の authorization を載せ替えて静的・動的・秘匿・標準入口へ。再起動後も）; 資産またぎ; 秘匿の予約とこの口の予約が同じ支払いで衝突する |
| AC-5 | 上流の条件を 402 の後・settle の間・release の間に変える; 設定を変える; `issueBy` を settle・release の間に過ぎさせる。facilitator の呼び出し回数と行を確かめる |
| AC-6 | 停止点を各境界に置き再起動の照合の表を再現（`source_pending` の後の再起動で verify が再び送られないこと）; journal の書き込み・fsync の失敗の注入（`handover_issued` が disk に届いて fsync が失敗する場合を含む）; 保管の一時ファイル・期限の削除の途中の中断; 再開の時の枠の取り直し |
| AC-7 | 値の形; `order_mismatch`; `order_open`（402 を返さない）; 同じ値への同時の最初の GET が注文を 1 つだけ作る; 期限切れで控えから消えた値の再利用が新しい注文になり、昇格した値は再起動後も新しい 402 を出さない; 取り直し（応答を捨てた後・再起動後）; 期限後の 410 と削除; 壊した保管で 409 と再署名 0 回; **取り直しの URL と `GET /v1/purchases/{id}` の両方で**、別の値・principal だけ・識別子だけでは読めない |
| AC-8 | 上流の `maxTimeoutSeconds` を最小値未満にして `unknown` |
| AC-9 | `PAYMENT-SIGNATURE`・`X-PAYMENT` のどちらを付けた応答（成功・各失敗・壊れた credential・500）にも 402・`PAYMENT-REQUIRED`・署名できる offer が無い |
| AC-10 | 別名での宛先の枠; 無効な購入の繰り返し（購入の lease）; 資金の無い本物の署名の繰り返しが、予算を消費せず、未決済の昇格の 1 日の上限で止まる（止まった後は何も書かれない）; 控えの満杯; 保管の枠の枯渇（再起動後を含む）; `handover.budget` の上限 |
| AC-11・AC-12 | 説明の応答と 402・200 の開示。署名の値の canary（保管の外: journal・射影・診断・ログ・子の出力・保管の一時ファイルの残り）と注文の値の canary |
| AC-13 | `handover` 無しの config golden と既存の試験が不変。§5.3 の `to` の検査で結果が変わる既存の試験があれば、その差を記録して承認を得る |

## 11. 残す危険・未確認

- 【未確認】USDC の専用の受取先を自前の facilitator の許可リストに足す運用（実購入の前のゲート）。
- 本物の署名を持つ買い手は、資金が無くても、注文を昇格させて journal に行（`created`・結び付け・`source_pending`・verify の拒否）を残せる（昇格を verify の前に置くため。今の標準入口は 402 の時点で `created` を書くので、それより遅い）。
  これを、購入の lease・送信元ごとの頻度と、**未決済の昇格の 1 日の上限**（§5.1 の 4）で有界にする。予算は verify を通った購入だけが使う。
- zUSDC の注文は 402 のたびに facilitator の注文を 1 つ作り、静的 route の標準入口と同じ adapter の上限を使う。上限をこの口と分けるかは実装の前に決める。

## 12. v1 → v2 の対応（Codex 設計レビュー 1 回目、REVISE）

| 指摘 | 対応 |
|---|---|
| 1 入口またぎの拒否が遅い | §5.3: 既存の x402 の受信 preflight に `to` の検査を足す（既存の挙動の唯一の変更。R SR-H2 の例外）。両方の向きで外への呼び出しの前。§10 AC-4 |
| 2 verify の再送の窓 | §5.1: 結び付けの後・verify の前に `source_pending`（標準の購入と同じ）。再起動は受信レグ `unknown`。§5.5 |
| 3 注文の一意性 | §4: 作成を注文の鍵で直列化。§4.1: 値の寿命（昇格は永久、未払いの期限切れは再利用可）と昇格時の再確認。R FR-H1b を合わせて直した。§10 AC-7 |
| 4 予算と未払いの journal | §2: `handover.budget`（別の実体、`handover.reservation`）。§5.1: 昇格の前に手元の検査・読み直し・残高。§11 に残る性質 |
| 5 購入の受付と単独の合成 | §4.3: この口の門（quote・購入・宛先ホスト）と守られた transport を `dynamic` に依らずに作る。§5.1 の 3、§9 |
| 6 送信 rail の再利用と振り分け | §5.4: 共有の関数に切り出し運用者アドレスを引数に。§5.2: `forOffer()` の分岐。§9 |
| 7 保管と journal の照合 | §6.4（記録が書けなかったときファイルを消さない）、§8 の照合の表（一時ファイル・終端・期限の途中）。§10 AC-6 |
| 8 再起動で枠を失う | §6.1・§5.5: 再開の時に枠と lease を取り直してから進む |
| 9 発行の期限 | §4.2: `issueBy`（作成時に決める絶対時刻、指紋に `issueGraceMs`）。§5.4 の 2 と 5 で 2 回確かめる。§10 AC-5 |
| 10 事実と試験 | §5.2: `validAfter` の記述を訂正。§10: 両方の取り直しの口、両方の支払いヘッダ、保管の外の canary |

## 13. v2 → v3 の対応（Codex 設計レビュー 2 回目、REVISE。前回の 10 件は fixed 4・partly 6）

| 指摘 | 対応 |
|---|---|
| A（1 の残り）設定の変更をまたぐ分離 | §5.3: この口の受取先を行 `handover_recipient_registered` に残し、起動時に過去の受取先・journal の受取先との重なりを両方の向きで検査。拾えない場合の運用の規則 |
| B（3 の残り）期限切れの値の再利用と zUSDC | §4 の 6・§4.1・§5.2: 作成の乱数 `gen` を `routeBinding` と requester の digest に入れる。`existing` は今と同じ `order_exists` |
| C（4 の残り）残高の口が無い・拒否の記録 | §5.1: 残高の段を削除。結び付けを読み直しの前に書き、読み直しの不一致は `source_failed` として残す。予算の予約を verify の後に移す（§2）。未決済の昇格の 1 日の上限。昇格の直後の停止（結び付きなしの `created`）を §5.5・§8 に |
| D（5 の残り）無効な購入の数え方と lease の返却 | §5.1 の 1: 購入の lease を手元の検査の前に取り、要求の終わりに必ず返す。保管の枠は別（§5.1 の 4・§6.1） |
| E（7 の残り）complete の行と照合 | §8: 最後の行ではなく、再生した行から導く状態と欄で照合。complete・期限の行は判定を変えない |
| F（8 の残り）枠の再構成 | §6.1: 残した保管のファイルの件数とバイト数を数えてから受付を開く |
| 注 | R AC-13 に SR-H2 の例外を反映 |

v3 の再レビュー（`ch-design-review3.md`）は **REVISE**（A〜F は全て fixed。新規 must 1・should 1）で、v3.1 に反映した:
昇格の `created` は `dynamic` 欄を持たないこの口の形にし、専用の復元で読む（§5.1 の 5。今の動的の予算の再生と store の検査に触れない）; 再開の時に購入の lease を取り直さない（§5.5）。その 2 点だけの再レビュー（`ch-design-review4.md`）は **APPROVE**（新規の指摘なし）。
**オーナーの確認は未了**。
