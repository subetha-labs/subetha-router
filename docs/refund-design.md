# 上流に払っていない購入を手作業で返金する — 設計 v3

要件: `docs/refund-requirements.md` v3（オーナーの回答つき、2026-12-11）。
読んだ版: main `5d6a70e`。行番号はその時点のもの。
版: v1 → v2 は独立レビュー D-1（§14）の反映。
この設計は、秘密を増やさず、既存の購入の結果・応答・予算を変えない。足すのは記録の欄、行、読むだけの道具、運用者だけが届く書き込みの口。

## 1. 全体

| 部品 | 役割 | 要件 |
|---|---|---|
| A. 返金先の記録 | `source_settled` の行に `payer` と版の印 | FR-R1・FR-R3 |
| B. 上流用の署名の記録 | **署名する前に**、公開の値を行に書く | FR-R2 |
| C. MPP の申告の記録 | 断った MPP の credential の取引の参照を行に書く | FR-R4 |
| D. 返金の行と保留 | 返金の予定・署名・済み・取り消しの行。保留中の支払いを使う実行を止める | FR-R7・FR-R7b |
| E. 運用者の口 | 返金の行を書く唯一の入口（loopback） | FR-R7 |
| F. 一覧の道具 | journal を読んで区分を出す CLI | FR-R5・FR-R6 |
| G. 射影と案内文 | `status` に返金の状態。案内文と既存の要件の書き換え | FR-R7・FR-R8・FR-R9 |

journal は 1 プロセスだけが書ける（`flock` の排他、`src/core/journal.ts:120-133`）。Router の動作中に別のプロセスは追記できない。だから返金の行は、**Router 自身が運用者の口（E）で受けて書く**。Router を止めたまま返金の行を書く方法は作らない（store を開くだけで再起動の回復の行が書かれ、保管の照合は行われないので、Router の起動と同じにならない。`src/core/store.ts:991`、`src/core/handover.ts:999`）。

## 2. 受信の支払いの識別子（inbound key）

返金の照合と上限は、購入ではなく受信の支払いごとに行う（要件 3.1 の 4）。

- `inboundKey = "<network>|<tx>"`。**正規化した形だけ**を鍵にする。作るのは 1 つの関数 `inboundKeyOf(network, txRef)`:
  - `network` は表（`KNOWN_NETWORKS`）にある CAIP-2 の文字列そのもの。無ければ鍵を作らない。
  - EVM: `txRef` を小文字にし、`^0x[0-9a-f]{64}$` に合う時だけ。
  - Solana: 署名の base58（大文字小文字を区別する）。復号して 64 バイトになる時だけ。
  - 合わない値からは鍵を作らない（その購入は `inboundKey` なし = 返金の候補にしない）。
- 購入の鍵は、store が**記録した `source.network` と `source.txRef` から自分で導く**。運用者が渡した鍵は使わない。運用者が取引を渡すのは、`txRef` の無い購入と申告だけで、その値も同じ関数を通す（§6.2）。
- 既存の `inboundIdentity`（`<rail>|<network>|<txRef>|<eventId>`、`src/core/handover.ts:807`、`src/core/private.ts:742`）は発行の一意性のための鍵で、変えない。
- 鍵は取引の単位。1 つの取引に `payTo` への送金が 2 つ入っていても、その取引への返金は 1 回だけになる（保守的な側）。2 つ目は道具では扱わず、運用者が個別に判断して記録する（§12）。
- store に索引 `inboundKey → paymentId の集合` を足す（`source_settled` の行、C の申告の行、返金の行から。replay で復元。intent の無い `paymentId` の行も、既存の早い return（`src/core/store.ts:1113-1116`）の**前**で索引に入れる）。

## 3. A — 返金先の記録

### 3.1 ポート

`SettleResult` の `settled` に任意の `payer?: string` を足す（`src/ports/inbound.ts:168`）。**返金先として検証できた時だけ**返す。

| rail | `payer` | 根拠 |
|---|---|---|
| x402（EVM） | 検証した payload の `authorization.from`（EIP-55 に正規化） | 引き落とされるアドレスそのもの。facilitator の応答の `payer` は使わない（今のまま、`src/adapters/inbound/x402.ts:581`） |
| MPP（Solana） | 取引の署名者（fee payer = 転送の authority）。**取引の記録で、送金元の token account の持ち主が署名者である時だけ** | 検査が「署名者 1 つ = authority」と、送金元が署名者の ATA であることを縛っている（`src/adapters/inbound/mpp-solana.ts`）。持ち主は下の「Solana の持ち主の確認」 |
| x402（Solana） | 転送の authority。**送金元の token account が、authority と mint から導いた ATA に一致し、取引の記録でその持ち主が authority である時だけ** | 今の検査は authority の署名だけを見る（`src/adapters/inbound/x402-svm.ts`）。ATA に一致しなければ委任の可能性があるので返さない。持ち主は下の「Solana の持ち主の確認」 |
| MPP（Tempo） | settle のあと、`txRef` の receipt を 1 回読み、`asset` のコントラクトの `Transfer(from, payTo, amount)` がちょうど 1 つある時の `from` | 今は receipt の参照しか取っていない（`src/adapters/inbound/mpp.ts:359-386`）。読み取りは上限 3 秒、失敗・不一致・複数は `payer` なし。**settle の結果は変えない** |

**Solana の持ち主の確認（2026-12-14 に追加）。** ATA のアドレスは持ち主を示さない。旧来の SPL Token では token account の持ち主を付け替えられるので、A と mint から導いた ATA が今は B のもので、A は委任として転送に署名しただけ、という形があり得る。その時に引かれたのは B の残高で、A を返金先に記録してはいけない。そこで、settle した取引そのものの記録を読む（`src/adapters/inbound/svm-source-owner.ts`）。

- 読むのは `getTransaction`（confirmed、base64）の `meta.preTokenBalances`: その取引の**直前**の token account の状態で、`owner` が持ち主。今の口座を読む `getAccountInfo` と違い、取引の後に口座が閉じられても、持ち主が替わっても、答えは変わらない。
- 記録する条件: 取引が成功、返ってきた取引の署名 [0] が settle した署名、送金元の行がちょうど 1 つ、`mint` と `programId` が表どおり、`owner` が署名者（authority）。1 つでも外れれば `payer` なし。
- 読む時: x402（Solana）と MPP の `transaction` 型は、settle が `settled` に決まった後（上限 3 秒、間隔 1 秒、3 回まで。confirmed の直後は取引がまだ見えないことがある）。MPP の `signature` 型は、verify が既に読む `getTransaction` の応答から読む（RPC を足さない。settle は呼び直さない）。
- **settle の結果は変えない**。読めない・RPC が無い（x402 で追跡の RPC を渡していない構成）は、`payer` なしの `settled`。その購入の返金には運用者の根拠（`evidence.payer`）が要る（§6.2 の今の扱いのまま）。
- 記録済みの行: 持ち主を確かめない版が書いた行は `rv: 1`、確かめる版は `rv: 2`（§3.2）。`rv: 1` の行の Solana の返金先は読まない（`settledPayerOf`）。EVM の返金先は版に依らず読む。

MPP（Tempo）の読み取りは購入の経路に RPC を 1 回足す。`mppx` が検証済みの送り主を返すなら、そちらを使って RPC を足さない（タスクの最初に確かめる。この設計の時点では未確認）。

### 3.2 行

- core は `source_settled` の行に `payer` を写す（`src/core/orchestrator.ts:1408` の `{ txRef }` と、動的の書き込み `src/core/dynamic.ts:846` の両方。形どおりの時だけ）。秘匿購入の今の `payer` は同じ欄。
- `source_settled` の行に **版の印 `rv`** を足す（静的・動的・署名を返す形）。「この購入は、返金の記録（A・B）を書く版の Router が settle した」の意味。**印の無い購入は古い購入として扱い、道具は R にしない**（FR-R3。§8）。今書く値は `2`。`1` は、Solana の返金先を ATA の一致だけで記録していた版（§3.1 の「Solana の持ち主の確認」の前）で、版の印としては `2` と同じに扱い、Solana の返金先だけ読まない。以下の節の「`rv: 1` のある購入」「`rv` がある」は、`1` と `2` のどちらも指す。
- reducer（`src/core/store.ts:621-629`）は今 `0x` 40 桁だけを受ける。Solana の base58（32〜44 字）も受ける。形の違う値は落とす（今と同じ）。
- `payer` は公開の射影に出さない（今の注記のまま）。読むのは一覧の道具と運用者の口だけ。
- `source_settled` の行に `eventId` も写す（adapter が返す時。静的な購入は今は落としている）。

## 4. B — 上流用の署名の記録

目的は「**作られた署名には、必ずその前に耐久の記録がある**」。署名のあとに書く形では、payload の照合・寿命の検査・保管の失敗・送信の例外で記録が残らない（`src/adapters/outbound/x402.ts:565-611`、`src/core/handover.ts:821-847`）。だから**署名器へ渡す直前に**書く。

### 4.1 書く場所

x402（EVM）の署名は、どの経路も「検査つきの署名器」を通る（静的は `guardedSigner`、`src/adapters/outbound/x402.ts:525` の `capability.signer.signTypedData(message)` の直前。作り直す署名器 `createRebuildingSigner`、`src/adapters/outbound/x402.ts:374` も同じ。動的と署名を返す形は `signX402PaymentOnly`、`src/adapters/outbound/x402-dynamic.ts:456,609`）。実装では、`signTypedData` を呼ぶ箇所をすべて洗い、1 つの関数にまとめてから記録を入れる。署名する typed data の `message` には `from`・`nonce`・`validBefore` が入っている。

- 署名器の検査を通ったあと、`signTypedData` を呼ぶ**前**に、`recordAuthorization({ network, asset, from, nonce, validBefore })` を呼ぶ。`recorded` が返った時だけ署名する。それ以外は署名せずに止める（静的・動的は `not_sent`、理由 `destination_authorization_unrecorded`。署名を返す形は `handover_issue_failed`）。
- 行は「この値の署名が存在しうる」の意味。署名に失敗しても行は残る（その nonce は使われないだけ）。

### 4.2 経路ごと

| 経路 | callback を渡す側 | 行 |
|---|---|---|
| 静的・動的な購入の `pay` | core が `PayRequest.recordAuthorization` で渡す（`src/ports/outbound.ts`）。行は `destination_authorization { network, asset, from, nonce, validBefore, attempt }`。対象の intent が `destination_pending` でなければ `unavailable` | 状態は変えない |
| 署名を返す形の発行 | `IssueCredentialArgs` に同じ callback。行は `handover_authorization { network, asset, from, nonce, validBefore }`。発行の予約の行がある注文にだけ書ける | 状態は変えない。`handover_issued` の行は今のまま |
| 秘匿購入の発行 | **渡さない**。秘匿購入は返金の範囲外で、`planRefund` が常に拒否する（§6.2 の 1） | 変えない |

- adapter の option `authorizationRecord`（`"required"` が既定）: `"required"` で callback が無ければ**署名しない**。起動の合成（`src/main.ts`）は、静的・動的・署名を返す形に必ず callback を渡す。`"off"` は秘匿購入の発行と試験の fixture だけ。
- `dest_failed` の `authorization` 欄（U-1）は今のまま残す。`npm run outbound:unused` は `destination_authorization` と `handover_authorization` の行も読む（`--nonce` で 1 つを選ぶ）。
- Solana と MPP の上流には、この記録が無い。送信に進んだ購入（`destination_pending` の行がある）は、結果が何であっても道具は U にする（§8）。

### 4.3 これで言えること

`rv: 1` のある購入について:
- `destination_authorization`・`handover_authorization` の行が**無い** ⇒ x402（EVM）の上流用の署名は作られていない。
- 行が**ある** ⇒ 作られたかもしれない。その nonce ごとに、期限のあとの未使用の確認が要る。

`rv` の無い購入、古い `handover_issued`（前に `handover_authorization` が無い）、秘匿購入については、何も言えない（U か範囲外）。

## 5. C — MPP の申告の記録

MPP の credential は、Router が断った時点で買い手の資金が動いている、または動きうる（Tempo は送金済み、Solana の `signature` 型は送出済み）。

- 入口（`src/http/app.ts` の購入の処理。MCP も同じ core の関数）で、断る応答を返す前に、credential から取引の参照を**読めた時だけ**、store の `recordInboundClaim` を呼ぶ。行は `inbound_claim { network, asset, payTo, tx, quoteId?, reason, rail }`。
  - `paymentId` は、購入が journal にあればその値。無ければ `claim:<inboundKey>`。
  - 欄の上限: `network` 32 字、`asset`・`payTo` 64 字、`tx` 96 字、`quoteId` 64 字、`reason` 64 字（固定の token だけ）、`rail` 16 字。超える値・形の違う値は書かない。
  - 重複の検査と追記は store の同じ queue の中で行う（同じ `inboundKey` の申告は 1 行だけ）。
  - 取引の中身は検証しない（申告）。`inboundKeyOf` を通る形だけ受ける。
- 量の上限: 直近 24 時間で 1,000 行、直近 1 分で 10 行。数は journal の行の時刻から数える（再起動しても戻らない）。超えた時は書かず、運用者向けの記録に 1 行残す（買い手への応答は変えない）。書けなかった申告は、FR-R8 の申告の経路で受ける。
- 封筒を読めない拒否（`invalid_payment_header`）は書けない。同じく FR-R8 の経路。
- この行は状態・予算・応答を変えない。

## 6. D — 返金の行と保留

### 6.1 行

どの行も `paymentId` は「返金の対象の購入」。申告だけの支払いは `claim:<inboundKey>`。

| 行 | 欄 | 書く時 |
|---|---|---|
| `refund_planned` | `refundId`（UUID）、`inboundKey`、`to`、`amount`、`asset`、`network`、`reason`、`evidence`（§6.2 の 5 つ。全体で 8 KiB まで） | 送金の前 |
| `refund_signed` | `refundId` | 運用者が返金の取引に署名する直前 |
| `refund_sent` | `refundId`、`txRef` | 送金が確定したあと |
| `refund_cancelled` | `refundId`、`why`（`unsigned` または `cannot_settle`）、`evidence`（`cannot_settle` の時は必須） | 予定をやめる時 |

### 6.2 `planRefund`: 通すのは、次を**すべて**満たした時だけ

除外の一覧ではなく、**満たすべき条件の積**で決める。1 つでも言えなければ拒否し、何も書かない。検査と追記は store の同じ queue の中で不可分に行う。

1. **範囲**: 対象の購入が静的・動的・署名を返す形のどれかで、受信が zUSDC（`subetha`・`subetha-exact`）でなく、秘匿購入でない（購入が journal に無い支払いは §6.2b）。`router.refunds.policy` が `manual`。
2. **受信の確認**: `inboundKey` が作れる。`evidence.inbound` に、運用者がチェーンで確かめた結果（確定したブロックの番号と hash、`payTo` への送金の額）がある。額は購入の `source.amount` と等しい。
3. **1 回だけ**: その `inboundKey` に、`refund_sent` も、取り消されていない `refund_planned` も無い。
4. **全額**: `amount` は `source.amount` に等しい（オーナーの回答 Q1）。資産とチェーンは受信と同じ。
5. **宛先**: `to` は購入の `payer` に等しい（EVM は大文字小文字を無視して比べる）。`payer` の無い購入は、`evidence.payer` に運用者が確かめた根拠がある時だけ通す（SR-R2）。
6. **版**: その `inboundKey` を参照するすべての購入に `rv: 1` がある。無い購入が 1 つでもあれば、`evidence.legacy` に運用者の確認（送信用のアドレスの履歴の調査、`docs/outbound-rejected-unused-check.md` §5 の方法）がある時だけ通す。
7. **兄弟がすべて終端で、同じ受取先に実行中の購入が無い**:
   - その `inboundKey` を参照するすべての購入が `isTerminal`。
   - 同じ `network`・`asset`・`payTo` に向かう、journal 上で進行中の購入（`source_pending`・`source_settled`・`destination_pending`・`destination_submitted`、発行の予約の途中）が 1 つも無い。
   - **プロセスの中で実行中の購入が 1 つも無い**。credential を受け取った購入の処理（静的・動的・署名を返す形・秘匿購入）は、最初の検査の前から終わるまで、受取先（`network`・`asset`・`payTo`）ごとの実行中の数（メモリ上の計数）に入る。動的な購入は昇格の前（journal に行が無いうち、`src/core/dynamic.ts:747-806`）に verify を走らせ、署名を返す形は `created` のまま上流を読みに行く（`src/core/handover.ts:1062-1098`）ので、journal の状態だけでは見えない。この計数が 0 でなければ拒否する。計数は処理の関数の終わり（応答の送信ではなく）で戻す。運用者の口は同じプロセスなので、この値を直接読める。
   - settle の前の購入は取引がまだ分からず、同じ受信の支払いを使っているかを見分けられない。だから同じ受取先に実行中の購入がある間は予定を書かせない（数分で終わる。運用者はやり直す）。
8. **提供が無い**: 兄弟のどれも `delivered`・`delivered_private` でなく、`outcome: paid` でない。
9. **上流用の署名が残っていない**: 兄弟の**それぞれ**を、種類で 1 つの場合に当てはめる。当てはまる場合の条件を満たさなければ拒否する。行が無いことを証拠に使えるのは、署名の記録（§4）が効く種類だけ。
   - **静的・動的で、`destination_pending` の行が無い**: 通る（送信に進んでいない）。
   - **静的・動的で、送信が x402（EVM）、`destination_pending` に進んだ**: `destination_authorization` と `dest_failed.authorization` の行が 1 つも無ければ通る（§4.3）。1 つでもあれば、**そのすべての** nonce について `evidence.unused` に確認（nonce、結果 `unused_after_expiry` か「取り消しだけで送金なし」、確定したブロックの番号と hash）が要る。
   - **静的・動的で、送信が Solana・MPP、`destination_pending` に進んだ**: `evidence.outbound` に運用者の確認（送信用の鍵の取引の調査）が**必ず**要る。署名の行が無いことでは通らない。
   - **署名を返す形で、発行の予約の行が無い**: 通る。
   - **署名を返す形（上流が x402）で、発行の予約の行がある**: `handover_authorization` の行が無ければ通る。あれば、すべての nonce の確認が要る（`credential_issued` を含む。`validBefore` を過ぎたことは確認のブロックの時刻で示す）。
   - **署名を返す形で上流が MPP（Tempo）、発行の予約まで進んだ**: **どの根拠を付けても拒否**（`mpp_handover_reserved`。一覧では常に U で、注記も同じ語）。
     署名した取引は誰でも送出でき、「使われなかった」を確かめる手順がまだ無い（`docs/handover-mpp-upstream-requirements.md` FR-M15・FR-M15b）。
     予約の行・注文の欄・署名の前の記録の行（`handover_tempo_authorization`）のどれか 1 つがあれば当てはまる。予約の前に止まった注文は、上の「発行の予約の行が無い」と同じ。
     保留は、x402 と同じ 4 か所に加えて、この口の署名の前の記録の追記でも見る（保留中は行を書かず、鍵を呼ばない。§6.3）。
     既に書いてある予定にこの形の購入が結び付いた場合（一貫した journal では起きない）、署名の印（`refund_signed`）も同じ語で断る。保留は残り、取り消しはできる。
     `rail` の欄が無い行を x402 と読むのは、上流の offer の方式が `exact` の時だけ。方式が無い・別の方式の行は読めない注文（下の「どれにも当てはまらない兄弟」）。
     発行の予約・署名の前の記録の行があるのに注文の欄が無い（読めない）購入も、読めない注文として扱い、署名の印も断る（方式を言えない = MPP かもしれない）。
     記録が読めない注文への応答の開示は、方針が `manual` の配備でも手作業の返金を約束しない（`no_refund` の集合）。
   - **`handover_issuance_duplicate`**: 同じ受信の支払いを使った別の発行が兄弟に入る。その兄弟が上の条件を満たす時だけ通る。
   - **秘匿購入の兄弟**: 発行の予約の行（`private_issuance_reserved`）が無ければ通る。あれば、`evidence.outbound` に運用者の確認が**必ず**要る（秘匿購入には署名の記録が無いので、行が無いことでは通らない）。
   - **どれにも当てはまらない兄弟**（読めない形の intent など）: 拒否。

### 6.2b 申告だけの支払い（購入が journal に無い）

MPP で資金が動いたあとに断られ、購入の行が無い支払い（§5 の `claim:<inboundKey>`、または FR-R8 の申告で行も無いもの）は、購入の値の代わりに、運用者が確かめた支払いの事実で同じ条件を満たす。

- `evidence.inbound` に、確定したブロックの番号と hash、取引、`asset` のコントラクト、送り主 `from`、受取先 `payTo`、額が要る。
- `payTo` は、Router がその `network`・`asset` で受取先として使ったことのあるアドレス（今の設定の `source.payTo`、または journal の `created` の行の `source.offer.payTo`）でなければ拒否する。
- 4 の「全額」は確かめた額、5 の「宛先」は確かめた `from`（`evidence.payer` と同じ扱い）。
- 3（1 回だけ）、7（同じ受取先に実行中・進行中の購入が無い）、8・9（その `inboundKey` を参照する購入が journal にあれば、その全員）はそのまま。6（版）は、兄弟がいなければ問わない。
- `inbound_claim` の行が無い申告は、運用者が `manualClaim: true` を付けた時だけ通す。行の `paymentId` は `claim:<inboundKey>`。

store は `evidence` の**形と網羅**（どの nonce にも確認があるか、ブロックの欄があるか）を検査する。中身の真偽（チェーンの状態）は検査しない。真偽は運用者の責任で、根拠は行に残る。

`markRefundSigned`・`recordRefundSent`・`cancelRefund` は、対象の `refundId` の状態が合う時だけ書く。`cancelRefund` は、`refund_signed` が無ければ `why: unsigned` で通し、あれば `why: cannot_settle` と `evidence`（すでに成立しておらず、今後も成立しえないことの両方。要件 FR-R7）が要る。

### 6.3 保留（FR-R7b）

store に `#refundHolds`（`inboundKey` の集合。取り消されていない `refund_planned` と `refund_sent` から）を足す。実行を先へ進める次の点で、その購入の `inboundKey` が保留にあれば進めず、理由 `refund_hold` を書く。

| 経路 | 検査する点 | 止めた時の行 |
|---|---|---|
| 静的・動的 | `deliver` の最初（`src/core/orchestrator.ts:1439`。release・読み直し・`destination_pending` の前。動的も `src/core/dynamic.ts:861` からここへ来る） | `paid_undelivered { outcome: "not_sent", reason: "refund_hold" }` |
| 静的・動的 | `destination_pending` を追記する store の中（`deliver` の検査のあとに予定が書かれた場合のため。同じ queue） | 追記を拒否 → 同じ終端 |
| 署名を返す形 | 発行の予約 `#reserveHandoverLocked`（`src/core/store.ts:1237-1244`。`#consumedInbound` の検査と同じ場所） | 予約しない → `unknown` ではなく未発行の終端（`paid_undelivered`、`not_sent`、`refund_hold`） |
| 秘匿購入 | 発行の予約 `#reservePrivateLocked`（`src/core/store.ts:1208-1220`） | 予約しない（今の `collision` と同じ扱い） |
| 署名を返す形（上流が MPP） | 上の発行の予約に加えて、署名の前の記録 `recordHandoverTempoAuthorization`（行 `handover_tempo_authorization` の追記。同じ queue） | 行を書かない（`held`）→ 署名口が止まり、鍵は呼ばれない。予約は消費済みなので終端は `unknown`（`handover_issue_failed`） |

- 予定を書く前から進行中の購入は §6.2 の 7 が拒否する。予定を書いたあとに settle した購入は、`source_settled` で `inboundKey` が決まり、上の点で止まる。
- 再起動の回復（`#resolveInterrupted`）は送信を再開しないので、保留を破らない。

## 7. E・F — 運用者の口と一覧

### 7.1 運用者の口

- 設定 `http.refundOperatorPort`（任意）。ある時だけ、`127.0.0.1` に専用の listener を立てる（証人向けの facts の listener と同じ作り、`src/main.ts:2216-2221`）。**公開の listener にこの経路を載せない。proxy やトンネルでこの port を外へ出さない**（`docs/DEPLOY.md` に書く。公開の listener に `/operator/` が無いことを試験する）。
- 認証は env `ROUTER_REFUND_OPERATOR_TOKEN`（32 バイト以上。無ければ listener を立てない）。定数時間で比べる。
- 経路: `POST /operator/refunds/plan`・`/signed`・`/sent`・`/cancel`、`GET /operator/refunds/candidates`。本文は 16 KiB まで。
- この口は鍵を持たず、送金もしない。書くのは §6 の行だけ。

### 7.2 CLI `npm run refunds`

- `list --journal <path>`: journal を**読むだけ**（排他を取らず、store も開かない。改行で終わっていない最後の 1 行は無視する）。Router が止まっていても使える。出力は要件 FR-R6 の 1 件 1 行の JSON に、支払いからの日数と、7 日を過ぎた R の印を足す（オーナーの回答 Q3）。
- `plan`・`signed`・`sent`・`cancel`: 運用者の口へ送る。Router が動いていなければ失敗する（止めたまま書く方法は無い）。
- 鍵も RPC も使わない。チェーンの確認は `npm run outbound:unused`（§4.2 で広げる）と運用者の手作業。確認の出力を `plan` の `evidence` に貼る。

## 8. 区分の決め方（一覧）

**R は、§6.2 の 1・6〜9 を道具が行から言える時だけ。言えなければ U。** 既定は U で、R へ落ちる既定の行は無い。同じ `inboundKey` の兄弟はまとめて判定する。

| 条件（上から順に見る） | 区分 |
|---|---|
| 兄弟に、署名を返す形で上流が MPP（Tempo）、発行の予約まで進んだ購入がある（**他のどの行より先**。zUSDC・進行中・提供済みの兄弟と組でも） | U（`mpp_handover_reserved`。返さない: 予定はどの根拠でも拒否） |
| zUSDC の受信、秘匿購入 | 範囲外（一覧には出すが候補にしない） |
| 終端でない。または同じ受取先に進行中の購入がある（journal 上。プロセスの中の実行中は、止まった Router の journal からは見えないので、`plan` の時に運用者の口が確かめる） | 進行中 |
| 兄弟に `delivered`・`delivered_private`・`outcome: paid` がある | N |
| 兄弟に秘匿購入があり、発行の予約の行がある | U（運用者が送信用の鍵の取引を確かめる） |
| `inboundKey` が作れない（`txRef` なし、形の違う値） | U（受信の入金をチェーンで確かめる） |
| 兄弟に `rv` の無い購入がある | U（古い行。送信用のアドレスの履歴で確かめる） |
| 兄弟に `destination_authorization`・`handover_authorization`・`dest_failed.authorization` の行がある | U（nonce ごとに、期限のあとの未使用を確かめる。期限の前は「待ち」と出す） |
| 兄弟に、Solana・MPP の送信で `destination_pending` に進んだ購入がある | U（送信用の鍵の取引を確かめる） |
| 兄弟に、どの種類にも読めない intent がある | U |
| 上のどれでもない（全員が静的・動的・署名を返す形で `rv` があり、全員が終端で、送信・発行に進んでいないか、x402（EVM）の送信・発行で署名の行が無い） | **R** |

- R でも、返金の予定には受信の確認（§6.2 の 2）が要る。一覧は「受信の確認が要る」と出す。
- R の行には `payer`・額・`inboundKey`・`source.payTo` を出す。`payer` が無ければ「返金先の記録なし」と出し、申告の経路に回す。
- 申告の行だけの支払い（購入が journal に無い）は U。

## 9. G — 射影と案内文

- `status`（`src/http/projection.ts`）に、返金の行がある購入だけ `refund: { state: "planned" | "sent" | "cancelled", amount, asset, network, txRef? }` を足す。`to`・`evidence` は出さない。持ち主の照合は今の `status` のまま。
- 案内文と既存の要件の書き換えは要件 FR-R9 のとおり。配備が mainnet かどうかは、設定の `router.refunds.policy`（`"none"` が既定 = testnet の今の文、`"manual"` = この文書の文）で切り替える。`"manual"` でなければ、運用者の口は立てず、返金の行も受けない。`rv` の印・`payer`・署名の記録・保留の検査は、どちらの設定でも動く（記録は常に残す）。
- 返金用の連絡先は設定 `router.refunds.contact`（`"manual"` の時は必須）。値は `refunds@subethalabs.com`（オーナーの決定、2026-12-13。要件 Q5）。
- 運用の手順（`docs/DEPLOY.md` に節を足す）: 一覧を週に 1 回以上見る、R は支払いから 7 日以内に返す、申告は支払いから 90 日まで受ける、返金は全額、まとめて送ってよい（オーナーの回答 Q1〜Q4）。手順の順番は「一覧 → チェーンの確認 → `plan` → `signed` → 送金 → 確定を確かめる → `sent`」。

## 10. 互換と失敗の扱い

- 足す行（`destination_authorization`・`handover_authorization`・`inbound_claim`・`refund_*`）は、古い版の Router が読むと無視される（`reduce` の既定、`src/core/store.ts:738-739,766-767`）。ただし古い版は保留を守らないので、**返金の行を書いたあとに古い版へ戻さない**（`docs/DEPLOY.md` に書く）。
- `refund_*` の行は形を厳しく検査し、壊れていれば起動を止める（予約の行と同じ扱い、`src/core/store.ts:1046-1052`）。読めない返金の記録を黙って忘れると、二重の返金になる。
- 署名の前の記録に失敗したら署名しない（§4.1）。journal が使えなくなった時の今の扱い（writer を止める）は変えない。
- `payer` の取得の失敗は購入を変えない。
- 予算は変えない。返金しても予算は戻さない（通算のまま）。

## 11. 試験（受け入れに対応）

- 単体:
  - 4 つの受信 adapter の `payer`（x402 Solana の ATA 不一致で欄なし、Tempo の receipt の 0 個・2 個・timeout で欄なし）。reducer の形の検査。`rv` の印。
  - `inboundKeyOf`（EVM の大文字の hash が同じ鍵になる、形の違う値は鍵なし、表に無い network は鍵なし）。
  - 署名の前の記録: 記録の前に署名器が呼ばれない、記録の失敗で署名しない、`"required"` で callback が無ければ署名しない、payload の不一致・期限・保管の失敗でも行が残っている。秘匿購入の発行は変わらない。
  - 実行中の計数: 昇格の前の動的な購入の verify の最中、`created` のままの発行の最中に `plan` が拒否され、終わると通る。秘匿購入の兄弟に発行の予約があれば、運用者の確認なしでは通らない。Solana・MPP の送信に進んだ購入は、署名の行が無くても確認なしでは通らない。申告だけの支払い（§6.2b）の条件を 1 つずつ外して拒否を確かめる。
  - `planRefund` の 9 つの条件を 1 つずつ外して拒否を確かめる（古い `dest_failed/rejected` が確認なしで通らない、`rv` の無い購入が通らない、額が違えば通らない、同じ受取先に進行中の購入があれば通らない、nonce の確認が 1 つ欠ければ通らない）。
  - 保留で `deliver`・`destination_pending` の追記・発行の予約（署名を返す形と秘匿購入）が止まる。`cancelRefund` の 2 つの道。壊れた `refund_*` の行で起動が止まる。古い journal（fixture）がそのまま読め、すべて U か範囲外になる。
  - 申告の行: 欄の上限、重複、再起動をまたぐ量の上限、intent の無い `paymentId` の索引。
  - 公開の listener に `/operator/` の経路が無い。token なしでは運用者の口が立たない。
- wire: 実物の x402 クライアントで、上流が 402 で断る → 一覧が U → 期限のあと `outbound:unused` が未使用 → `plan` が通る → `sent`。同じ受信の支払いで 2 つ目の発行を試みる → 進行中の間 `plan` が拒否され、予定のあとは発行が `refund_hold` で止まる。
- 既存の試験と golden（`tests/unit/config-golden.test.ts`）: `router.refunds` を書かない設定の生成は byte 単位で今と同じ。journal の行に欄が増える試験の期待値は、増えた欄だけを直す。
- testnet の実購入（オーナーの許可のあと）: x402（EVM）と MPP（Solana）で `payer` が入ること、x402（Solana）と MPP（Tempo）がどちらになるか。

## 12. 範囲外・先送り

- 自動の返金、返金の送金、チェーンの確認の自動化。
- zUSDC の受信と秘匿購入の返金。
- Solana・MPP の上流の「署名の記録」（送信に進んだら U、手作業）。
- 申告の行の検証（チェーンの照合）。運用者の手作業。
- 1 つの取引に複数の送金が入っている場合の 2 つ目以降の返金、一部だけの返金。
- Router を止めたまま返金の行を書く方法。
- 運用者の口の公開（loopback だけ）。

## 13. 実装の順（タスク化の材料）

1. store: `inboundKeyOf` と索引、`refund_*` の行と 4 つの関数、保留、起動時の検査。
2. core: 保留の検査（`deliver`、`destination_pending`、発行の予約）。`source_settled` に `payer`・`eventId`・`rv`。
3. 受信 adapter: `payer`（EVM、MPP Solana、x402 Solana、Tempo の順。Tempo は `mppx` の確認から）。
4. 送信: 署名の前の記録（静的、動的、署名を返す形）。`outbound:unused` の拡張。
5. `inbound_claim`。
6. 運用者の口、CLI。
7. 射影、設定（`router.refunds`）、案内文、既存の要件の書き換え、`docs/DEPLOY.md`。

## 14. 独立レビューの記録

| # | 日付 | reviewer | 結果 |
|---|---|---|---|
| D-1 | 2026-12-11 | `gpt-6-astra`（Codex CLI、read-only。v1） | **CHANGES_REQUIRED**（必須 7 点: 署名の記録が payload の照合のあとで遅い、callback が任意で秘匿購入と古い行の扱いが未定義、返金の条件が除外の一覧で古い `rejected` が通る、受信の鍵の正規化、settle の前の兄弟が見えない、一覧の既定が R、全額の決定が入っていない。推奨 3 点: 申告の行の上限、止めたままの書き込みをやめる、運用者の口を外へ出さない）。**v2 で反映** |
| D-2 | 2026-12-11 | `gpt-6-astra`（v2 の読み直し） | **CHANGES_REQUIRED**（D-1 の 10 点のうち 7 点は解消。残りと新規で必須 3 点: 昇格の前の動的な購入と `created` のままの発行が進行中として見えない、署名の行が無いことを秘匿購入の兄弟や Solana・MPP の送信にも証拠として使えてしまう、申告だけの支払いを返す道が無い）。**v3 で反映**（§6.2 の 7・9、§6.2b、§8、§4.1） |
| D-3 | 2026-12-11 | `gpt-6-astra`（v3 の変更点だけ） | **APPROVE** |
