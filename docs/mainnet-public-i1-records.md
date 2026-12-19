# mainnet の最初の公開 — 増分 I-1 の記録と決まり（版 1）

入力: 設計 `docs/mainnet-public-i1-design.md`（以下 D）§2.4・§2.5・§3・§5.4、タスク `docs/mainnet-public-i1-tasks.md` の P-T0 の結果と P-T1。
この文書は、D が「タスクで表にする」とした決まりを決める。型と表は `src/core/mainnet-records.ts` と `src/shared/facilitator-profile.ts` にあり、この文書の表と 1 対 1 で対応する（まだ誰も呼ばない。後のタスクが 1 つずつつなぐ）。

決まりは全て「**印のある journal**」（§1 の見出しの行で始まる journal）の注文にだけ掛かる。testnet の journal・設定・応答は変えない。

2026-12-20 に、P-T12 までの実装（`src/core/mainnet-records.ts`・`src/core/journal.ts`・`tools/evm-facilitator.ts`）と照らした。直したのは §3（鎖が壊れた時は配備の全体の起動を拒む、停止の印、`recovery_owned`）と §9（印と控えの拒否の語）。

## 1. journal の見出しの行と初期化（D §2.4）

- 印のある journal の **1 行目は見出しの行**で、行の形（`seq`・`at`・`paymentId`・`event`・`patch`）を**満たさない** JSON の object:
  `{"journal_feature":{"name":"inbound-evidence","v":1},"deploymentId":"<16 バイトの小文字の hex>","environment":"mainnet"|"testnet","network":"<CAIP-2>","asset":"<小文字の hex>","at":"<ISO 8601>"}`
  欄はちょうどこの 6 つで、順も固定。
- 理由（P-T0 (2) の実験）: 印を普通の行（知らない名前の行）で足すと、基点の実行ファイルは黙って受ける。行の形を満たさない 1 行目は、基点の読み取りが先頭で拒み、1 バイトも書かない。D §2.4 の「最初の行 `journal_feature { … }`」は、この見出しの行のこと。
- 2 行目からは今までどおりの行で、`seq` は 1 から数える。
- 初期化は別の道具（`tools/journal-init.ts`。P-T4a）が、まだ無いファイルに見出しの行だけを書く。通常の起動は、journal が無い・空・1 行目が見出しでない・`deploymentId` が設定と違う時は起動しない。
- 行として読む時は**正準の形だけ**を受ける（欄の順・空白・時刻の書式が、書く時の出力と 1 バイトも違わないこと。時刻は UTC の ms つきの ISO の形）。連鎖の digest（§2）は見出しのバイト列から始まる。
- 「旧い実行ファイルが拒む」と言えるのは、**journal に書く入口**（Router の起動、返金の道具の再生）まで。行を 1 つずつ読んで形の違う行を飛ばす読み取り専用の道具（`tools/subetha-exact-inspect.ts`、`tools/outbound-unused.ts` の一部）は、見出しを黙って飛ばす。これらは印のある journal を対象にしない道具で、mainnet の形で使う読み取りは P-T4a・P-T5c・P-T5d が見出しを知る形に直す。試験の helper（行の数から次の `seq` を出すもの）も、印のある journal では見出しを数えない形に合わせる。
- 枠で防げないもの: 旧い実行ファイルが、空の journal・無い journal を開く場合（黙って作る）。これは初期化の道具と設定の検査で防ぐ（旧い実行ファイルは mainnet の形の設定を読めない）。

## 2. 進み具合の控え（D §2.4）

- 置き場所は journal とは別のパス（設定で与える）。中身は `{ "v": 1, "deploymentId", "seq", "digest" }` のちょうど 4 つの欄。
- `digest` は行の連鎖の sha256（小文字の hex）: `d(0) = sha256("subetha-router journal chain v1\n" ‖ 見出しの行)`、`d(n) = sha256(d(n−1) の 32 バイト ‖ n 行目のバイト列)`。どちらも改行を含まない。
- 順序: journal の行を同期 → 控えを同期 → その行に依る戻れない動き（鍵の呼び出し、買い手への credential の公開、返金の署名の許し）。
- 起動時の照合:

| 見たもの | 結果 |
|---|---|
| 控えが無い・形が違う | 起動しない（`missing`） |
| `deploymentId` が違う | 起動しない（`wrong_deployment`） |
| journal の最後の `seq` が控えより小さい（行の境で切れた journal を含む） | 起動しない（`journal_shorter`） |
| 控えの `seq` の所の digest が違う（journal が控えと同じ長さでも、控えより長くても確かめる） | 起動しない（`digest_mismatch`） |
| 同じ長さで digest が同じ | 続ける（`equal`） |
| journal が控えより 1 行以上長く、控えの所の digest は同じ | 正常（同期の間に落ちた）。控えを進めて続ける（`ahead`） |

## 3. 足す行と、行の鎖（D §2.4）

足す行と欄は D §2.4 の「足す行」の表のとおり。名前は `source_acknowledged`・`source_displaced`・`source_realiased`・`handover_closed`・`source_reconciled`・`source_reconcile_escalated`。`source_settled` の版は `rv: 3`。

これに加えて、**配備の全体の停止**の行を 2 つ足す（持ち越しの点 1。§4）。注文に結び付かない行で、`paymentId` は固定の `@deployment`:

| 行 | いつ | 中身 |
|---|---|---|
| `deployment_halted` | 実装の前提が崩れたのを見た時（D §2.3 の X）。見つけた注文のほかの動きより先に書く。停止の中では重ねて書かない | `reason: "source_evidence_assumption"`、`cause`（下）、見た block（番号と hash）、承認した実装、見た実装（読めた時だけ）、見つけた注文（あれば） |
| `deployment_halt_released` | 運用者が、停止中の道具で解く時だけ | `haltSeq`（**今効いている** `deployment_halted` の行の `seq`。違えば受けない）、理由、解く時の設定の承認した実装、道具が確かめた確定した anchor |

`cause` は X の全ての場合を表す: `implementation_mismatch`（取り込みの block の親・取り込みの block・anchor のどれかで、実装の slot の値が承認した値と違う。見た実装は必須で、承認した値と違う）、`upgraded_log`（取り込みの block に proxy からの `Upgraded` の log がある。見た実装が承認した値と同じでも）、`implementation_malformed`（slot の読み取りは答えたが、アドレスとして読めない値。見た実装は持たない）。**読み取りの失敗・時間切れは X ではなく「まだ」**（その回を捨てる。停止の行は書かない）。

`@deployment` は注文の id として使わない（reducer が予約する。P-T4b）。

**停止の印**（ファイル。行ではない）: 前提の崩れを見た Router は、`deployment_halted` の行より**先に**、控えの名前に `.halted` を付けたファイルを書く。1 行で、版・配備の id・時刻・原因の符号。Router は消さない。印がある間は、起動も初期化も拒む。消すのは停止を解く道具（`tools/halt-release.ts`）の最後の段だけ。印も行も書けなかった時は、その注文について何も書かない。「前提の崩れによる不明」の行があるのに停止の行が効いていない journal は、起動を拒む（`halt_unrecorded`）。（P-T5b・P-T5c）

行の鎖（追記と再生の両方で守る）は D §2.4 の表のとおりで、`EVIDENCE_ROW_RULES` が同じ 14 行を持つ。追記では、破る行を 1 バイトも書かない。再生で 1 つでも破れていたら、**配備の全体の起動を拒む**（その注文だけを読めない注文にはしない。P-T4b。D v5.3 も同じ）。回復中の止めの間、確かめ直しの対象の注文の決済・証拠・発行・見届けの行（下の表の行と、状態を終わらせる行。`isMarkedObservationRow`）は確かめ直しの操作だけが書け、ほかの所が書こうとすると `recovery_owned` で断る。保管の期限の行（`handover_credential_expired`）と返金の行は対象でない（P-T5b・P-T5c）:

| 行 | 回数 | 先に要る行 | あってはならない行 |
|---|---|---|---|
| `created` | 1 | — | — |
| `source_credential_bound` | 1 | `created` | — |
| `source_pending` | 1 | `source_credential_bound` | — |
| `handover_budget_reserved` | 1 | `source_pending` | — |
| `source_acknowledged` | 1 | `handover_budget_reserved` | — |
| `source_settled` | 1 | `source_acknowledged` | — |
| `handover_issuance_reserved` | 1 | `source_settled` | `handover_closed` |
| `handover_authorization` | 1 | `handover_issuance_reserved` | — |
| `handover_issued` | 1 | `handover_authorization` | — |
| `source_displaced` | 繰り返し | `source_settled` | —（既に外れている間は書かない） |
| `source_realiased` | 繰り返し | `source_settled` | —（外れている間だけ） |
| `handover_closed` | 1 | `source_credential_bound` | `handover_issuance_reserved` |
| `source_reconciled` | 1 | `source_credential_bound` | — |
| `source_reconcile_escalated` | 1 | `source_credential_bound` | `source_reconciled` |

行ごとの追加の条件（欄の値の照合）は D §2.4 の表のとおり。「先に要る行」は、行があることだけでは足りない所がある: **`handover_issuance_reserved` と `handover_authorization` は、今の状態が `source_settled` であること**を条件に持つ（`source_settled → paid_undelivered →` 予約、の並びは受けない）。

## 4. 発行してよい条件（持ち越しの点 1）

**1 つの述語を 4 か所で使う**: `source_settled` を書く時、予約を書く時、署名の前の記録を書く時、鍵を呼ぶ直前。

- 述語の入力は、**journal に書かれた行だけ**から作る 1 つの注文の事実（`EvidenceOrderFacts`）。store の列の中で作るので、見届けと発行の流れが別々に動いても同じ答えになり、再生でも同じ値になる。
- **検証の結果の持ち方**: 検証の行は足さない。証拠が完全で互いに合うことは、`source_settled`（`rv: 3`）の行の受け入れの条件に含める。`source_settled` を書く時は、**書こうとする行を合わせて**述語を評価し（行が書けたものとして事実を作る）、通った時だけ書く。後の 3 か所では、書かれた `source_settled` があることが「証拠がある」こと。
- **前提が崩れた状態（X）**: 配備の全体の停止として、`deployment_halted` の行で持つ。この行の後、`deployment_halt_released` の前は、どの注文でも述語が偽になる。別の注文で X を見た直後でも、鍵を呼ぶ直前の検査が同じ行を見て止まる。
- **停止は、決済も止める**（発行の述語とは別の決まり。`settlementBlockersOf`）。停止の中では、どの注文も束縛の行・verify・settle に進まない（買い手の資金を、発行できない配備へ動かさない）。見る場面は 2 つ:
  - **受け付け**: 購入の要求が来て、この注文の決済の試みを新しく始める前（束縛の行・`source_pending` を書く前）。`source_pending` が既にある注文（同時に来た別の要求、または途中で落ちて再起動した後）は受けない。試みは注文につき 1 つ。
  - **続き**: その試みを持っている購入が、verify を呼ぶ直前と settle を呼ぶ直前にもう一度見る。自分が書いた `source_pending` は妨げにならない（今の流れは verify の前に `source_pending` を書く）。段の間に入った停止・決着・閉じる行は、ここで止める。
  - どちらの場面でも、受け付けた・決済済み・拒否・閉じた・決着した注文は、決済をやり直さない。
  - 実際の道での試験（最初の試みが通る、段の間の停止、同時の要求、pending の後の再起動）は P-T5b で、この関数をつないだ所に置く。
- **解除**: 通常の起動は解かない（起動側が自動で再起動しても、停止は続く）。解くのは、運用者が停止中に道具で `deployment_halt_released` を書いた時だけ。道具は、今の設定の検査が通ること、確定した anchor で chain の実装が設定の承認した実装と同じことを確かめてから書く（確かめた anchor を行に残す）。D §2.3 の「解くのは、設定を直した再起動」を、行として残る運用者の操作に絞った（D より厳しい側）。停止の間も、証拠の読み取り・見届け・発行済みの署名の取り直し・返金の運用者の口は動く。
- 発行を止める理由（空なら発行してよい）:

| 理由 | 条件 |
|---|---|
| `evidence_missing` | 有効な `source_settled`（`rv: 3`）が無い。facilitator の成功の応答だけ（`source_acknowledged`）では発行しない |
| `status_not_settled` | `source_settled` の行はあるが、**今の状態**が `source_settled` でない（再起動の照合が `paid_undelivered` で終わらせた注文、`unknown` で終わった注文など）。終わった注文に、後から予約・署名を足さない |
| `displaced` | `source_displaced` のまま（解くのは `source_realiased` だけ） |
| `escalated` | `source_reconcile_escalated` があり、その後の決着が `finalized` でない |
| `reconciled_unused_after_expiry`・`reconciled_canceled`・`reconciled_paid_finalized` | その決着がある |
| `assumption_broken` | 配備の全体の停止の中 |
| `refund_hold` | この支払いに返金の保留がある |
| `closed` | `handover_closed` がある |

## 5. facilitator の応答の決まり（版 1。D §5.4）

Router は、自前の facilitator の応答を、この表だけで読む（証拠を要る注文だけ）。facilitator の試験と Router の試験が同じ表（`src/shared/facilitator-profile.ts`）を使う。x402 の protocol の版（2）は、この非公開の決まりの版（1）とは別。

共通の決まり:

- 理由は**完全一致だけ**で照らす（前方一致・大文字小文字の読み替えをしない）。
- 払った者と nonce は、どの結果でも手元の束縛の行から取る。応答の `payer`・`network` は、束縛の値と**照らすだけ**。
- 一覧に無い理由・欄の欠け・欄の食い違い・知らない欄は、安全な側に倒す（verify は「決済を始めない」、settle は「不明」）。
- 結果に応答の生の中身を残さない。診断に出すのは、数を決めた符号だけ（`no_response`・`body_not_object`・`unexpected_field`・`missing_field`・`field_type`・`field_conflict`・`payer_mismatch`・`network_mismatch`・`version_mismatch`・`status_body_conflict`・`transaction_malformed`・`reason_missing`・`reason_unlisted`・`status_unlisted`）。

### 5.1 verify

body の欄は `isValid`（必須、真偽）・`invalidReason`（文字列、空でない）・`payer`（アドレス）だけ。上から順:

| 順 | 応答 | 結果 |
|---|---|---|
| 1 | body が object でない、知らない欄、`isValid` が無い・真偽でない、`invalidReason` が文字列でない・空、`payer` が束縛と違う、`isValid: true` なのに理由がある・状態が 200 でない・`payer` が無い、`isValid: false` なのに理由が無い | 決済を始めず `not_sent`（`source_verify_unavailable`） |
| 2 | 200、`isValid: true`、`payer` が束縛と同じ | 続ける |
| 3 | 200 か 400 で `isValid: false`、理由が「署名・条件が無効」の一覧にある | 拒否（`verify_failed`） |
| 4 | それ以外（503 `facilitator_not_ready`、502 `verify_unavailable`、一覧に無い理由、200・400 以外の状態、応答なし） | 決済を始めず `not_sent`（`source_verify_unavailable`） |

### 5.2 settle

body の欄は `success`（必須、真偽）・`network`（必須）・`transaction`・`payer`・`errorReason` だけ。上から順に当てはめ、最初に合った行だけ:

| 順 | 応答 | 結果 |
|---|---|---|
| 1 | body が object でない、知らない欄（`x402Version` を含む）、`success` が無い・真偽でない、`network` が無い・束縛と違う、`payer` が束縛と違う、`success: true` なのに理由がある・状態が 200 でない・`payer` か `transaction` が無い、`success: false` なのに `transaction` がある・理由が無い | `unknown`。発行しない |
| 2 | 200、`success: true`、`network` が一致、`transaction` が 32 バイトの小文字の hex | `source_acknowledged`（成功）→ D §2.3 |
| 3 | `success: false`、`network` が一致、理由があり、「400 で 400 の一覧にある」か「503 で 503 の一覧にある」 | 拒否。意味は「**この呼び出しは、新しい送信を始めなかった**」まで。発行の道には入らない |
| 4 | それ以外（500・502・504、一覧に無い理由、一覧の理由が別の状態で来た場合、`transaction` が 32 バイトの hex でない成功、応答なし） | `unknown`。発行しない |

- 形の検査の 400（`network` を持たない）は 1 に当たる。記録からの答え直しが hash を持たない時の空の `transaction` は、32 バイトの hex でない成功として `unknown`（D §5.4 は 1 に数える。結果は同じ）。
- 3 の「拒否」は、ほかの誰かがあとで同じ authorization を実行しないことを意味しない。3・4 で止まった注文も、束縛があるので「発行しない見届け」の対象。

### 5.3 理由の一覧

表は、今の facilitator の全ての理由（`src/shared/payment-reasons.ts` の `self_facilitator` の節）を 1 つずつ分類する（漏れは試験で落ちる）。出どころごと:

| 出どころ | 理由 | verify で「無効」 | settle 400 で「拒否」 | settle 503 で「拒否」 |
|---|---|---|---|---|
| 要求の形（`identify`） | `malformed_request`・`unsupported_x402_version`・`malformed_payload`・`malformed_authorization` | はい | いいえ（settle では `network` が付かないので 1） | いいえ |
| 要求の形と条件の両方 | `network_not_enabled`・`asset_not_in_table` | はい | はい（`network` つきの時） | いいえ |
| 条件の検査（`checkBinding`） | `unsupported_scheme`・`missing_eip712_domain`・`eip712_domain_mismatch`・`unexpected_extra_key`・`unsupported_transfer_method`・`unexpected_payload_key`・`extensions_not_supported`・`network_mismatch`・`challenge_nonce_mismatch`・`unsupported_signature`・`amount_out_of_range`・`value_mismatch`・`recipient_mismatch`・`recipient_not_allowed`・`accepted_mismatch`・`valid_before_too_soon` | はい | はい | いいえ |
| 未使用と読み直して断った（`refuseIfStillUnused`） | `verify_unavailable`・`invalid_payment`・`gas_estimate_unavailable`・`gas_limit_too_high`・`fee_estimate_unavailable`・`fee_too_high`・`gas_cap_reached`・`gas_balance_unavailable`・`gas_balance_low`・`insufficient_time_before_broadcast`・`request_cancelled`（と `valid_before_too_soon`） | いいえ | はい | いいえ |
| 送る前に断った | `network_unavailable`・`network_held`・`queue_full`・`queue_timeout` | いいえ | いいえ | はい |
| 準備ができていない | `facilitator_not_ready`（と verify の 502 の `verify_unavailable`） | いいえ | — | いいえ |
| 結果を言えない | `rpc_unavailable`・`authorization_used_unmatched`・`journal_timeout`・`journal_unavailable`・`send_outcome_unknown`・`receipt_timeout`・`transaction_reverted`・`transfer_mismatch`・`fingerprint_conflict`・`submission_unresolved`・`submission_reverted`・`resolved_by_operator`・`internal_error` | いいえ | いいえ | いいえ |
| HTTP の枠 | `draining`・`starting`・`forbidden`・`not_found`・`method_not_allowed`・`unsupported_media_type`・`payload_too_large` | いいえ | いいえ | いいえ |
| SDK の検証: 無効 | `invalid_exact_evm_scheme`・`_network_mismatch`・`_missing_eip712_domain`・`_recipient_mismatch`・`_payload_authorization_valid_before`・`_payload_authorization_valid_after`・`_payload_authorization_value_mismatch`・`_token_name_mismatch`・`_token_version_mismatch`・`_nonce_already_used`・`_insufficient_balance` | はい | いいえ | いいえ |
| SDK の検証: 言い切れない | `invalid_exact_evm_signature`・`eip6492_factory_not_allowed`・`invalid_exact_evm_transaction_simulation_failed`・`invalid_exact_evm_eip3009_not_supported`・`asset_not_deployed_contract` | いいえ（検証が動かせない、と読む） | いいえ | いいえ |

- SDK の 16 の理由は、`@x402/evm` 2.28.0 の `exact` の EIP-3009 の検証と、模擬が失敗した時の診断が返しうる理由の全部（試験が SDK の dist から同じ集合を抜き出して照らす。SDK の版を上げたら見直す）。ほかの道（permit2・upto・batch-settlement）の理由は載せない。届けば「一覧に無い理由」。
- `invalid_exact_evm_signature` を「無効」に入れない理由: SDK は、払った者のコードの読み取りの失敗を握って、同じ理由で返す。通信の不調を拒否にしない（結果は「決済を始めない」で、資金は動かない）。
- `eip6492_factory_not_allowed` は、65 バイトの署名だけを受ける今の検査（`unsupported_signature`）の下では届かない。
- mainnet の形の facilitator が理由を足す時（P-T9a〜c）は、この表に 1 行ずつ足す。

## 6. 外への見え方（D §2.4）

買い手に見せる受信レグの状態は、行だけから決める。**決済済みと言ってよく、成功の `PAYMENT-RESPONSE` を返してよいのは `settled` と `settled_finalized` だけ。** 上から順に、最初に合った行:

| 行の状態 | 見せる状態 | 決済済みと言う |
|---|---|---|
| 決着が `unused_after_expiry`・`canceled` で、`source_settled` があった | `settlement_lost`（失われた決着） | いいえ |
| 決着が `unused_after_expiry`・`canceled` で、`source_settled` が無い | `not_settled` | いいえ |
| 決着が `paid_finalized` | `paid_not_issued`（確定した支払いがあるが、発行はしない。返金の候補） | いいえ |
| `source_settled` があり、`source_displaced` のまま | `unresolved` | いいえ |
| `source_settled` があり、決着が `finalized` | `settled_finalized` | はい |
| `source_settled` があり、格上げ中 | `unresolved` | いいえ |
| `source_settled` がある | `settled` | はい |
| `handover_closed` がある、または受信が拒否で終わった | `not_settled` | いいえ |
| `source_acknowledged`（受け付けただけ）、`source_pending`（決済中・途中で落ちた） | `unresolved` | いいえ |
| 束縛だけ、または未払い | `not_settled` | いいえ |

診断（HTTP の error・stderr・返金の一覧）と、権利の無い相手への表示には、facilitator の応答の中身・token・上流の URL・署名を出さない。

## 7. 時間の模型（D §3）

起動時に検査する関係（1 つでも破れば起動しない）。値は全て正の整数（ms。`acceptSeconds`・`maxTimeoutSeconds` は秒）。「決済の前の仕事」= 束縛と pending の書き込み + 読み直し + verify + 予算の予約の書き込み + anchor の読み取り。「G2 の左辺」= settle の待ち + `budgetMs` + 確かめ直し + 発行の書き込みの取り置き + 署名の取り置き。

| 群 | 関係 |
|---|---|
| G0 | `acceptSeconds × 1000 ≥ 決済の前の仕事 + 余裕` |
| G1 | `maxTimeoutSeconds × 1000 ≥ 決済の前の仕事 + settle の待ち + 余裕` |
| G2 | `G2 の左辺 ≤ issueGraceMs`、`searchReserveMs < budgetMs` |
| G3 | `決済の前の仕事 + G2 の左辺 + 余裕 ≤ 買い手に示す待ち時間 ≤ proxy の待ち ≤ 子プロセスの drain` |
| facilitator の期限 | `facilitator の期限 + 通信の余裕 ≤ settle の待ち` |

値の組は P-T13 で実測して決める（block の間隔は 0.2 秒。P-T0 (3)）。

## 8. 束縛の行の書式（持ち越しの点 4）と、支払いの同一性（D §2.5）

- 印のある journal の `source_credential_bound` は、今の欄に加えて `network`・`asset`・`from`・`to`・`value`・`validAfter`・`validBefore`・`nonce` を持つ。全て文字列: 時刻は秒の整数の 10 進（先頭の 0 なし）、額は 10 進、アドレスは小文字の hex、nonce は 32 バイトの小文字の hex。`validAfter < validBefore`、額は 0 でない。
- 10 進の文字列を使うのは印のある journal だけ。既存の数値の境界（`validBefore` を数値で持つ所）へ渡す時は、安全な整数に収まることを確かめて変換する。収まらなければ、その注文は読めない注文（丸めない）。testnet の journal の行と再生は変えない。
- authorization の持ち主の索引の鍵: `eip3009|<network>|<asset>|<from>|<nonce>`。発行の予約の鍵: `x402-auth|<network>|<asset>|<from>|<nonce>`。どちらも取引の hash を含まない（載り直しをまたいで同じ鍵）。

## 9. facilitator の journal の任意の欄（P-T9c。タスク P-T10 で記す）

自前の facilitator（`tools/evm-facilitator-mainnet.ts`）の journal に、P-T9c で欄を足した。**行の種類は足していない**（`submit_intent`・`gas_cap_init`・`gas_cap_raise` は既存の行）。どれも testnet の journal には書かず、testnet の再生は変えない。型は `tools/evm-facilitator.ts` の `JournalRecord`。

| 行 | 欄 | いつ書くか | 中身と検査 |
|---|---|---|---|
| `gas_cap_init`（最初の行。journal の印） | `deploymentId` | 印のある journal の最初の起動 | 配備の id。32 桁の小文字の hex。Router の journal の見出しと同じ値（起動側の `SUBETHA_MAINNET_DEPLOYMENT_ID`） |
| 同上 | `asset` | 同上 | 承認した USDC のアドレス（小文字） |
| 同上 | `policy` | 同上 | 方針の digest: `sha256:` + 64 桁の小文字の hex（`mainnetPolicyDigestOf`。束の gas の上限・L1 の倍率など、方針の値から求める） |
| `submit_intent`（意図の行） | `intrinsicGas` | 印のある journal では必須（送る口の意図の行） | 署名した取引の calldata の intrinsic gas（10 進）。起動の復旧が、receipt の gas の量のちょうどの下限として使う |
| `gas_cap_raise` の**保留の行**（`observedBalanceWei` を持つ行） | `unsentKey` | 保留の行を書いた時に、意図の行を書いたがまだ送っていない鍵があった時だけ | その鍵。その鍵の予約は勘定の範囲に入れていない（送っていない予約は残高を減らさない）。再生も同じ規則で範囲を確かめ、以後その鍵の送った証拠の行を受けない |

- 印の 3 つの欄（`deploymentId`・`asset`・`policy`）は**揃って**書く。chain は既存の `network`、署名者は既存の `signer` が印を兼ねる。
- 印の拒否は、検査の段ごとに語が違う: (1) ファイルの journal の行を読む段（`parseMainnetGasCapLine`）は、揃わない・形の違う印や、別の network の行を、行の形の誤りとして読まない。mainnet の入口（`tools/evm-facilitator-mainnet.ts`）では、この段の失敗は `journal_unavailable` と出る。(2) 読んだ行の検査（`checkMainnetGasJournal`）では、形の違う印は `journal_malformed`、別の network の行は `journal_network_mismatch`。(3) 印と控えの照合では、印が無い・期待（配備の id・chain・資産・方針）と違う時は `journal_mark_mismatch`（署名者の違いは `gas_signer_mismatch`）。
- 控え（`EVM_FACILITATOR_MAINNET_CHECKPOINT`）は Router と同じ形と連鎖（見出し = 最初の行、seq = その後の行の数）。控えが無い → `journal_copy_missing`。形が違う・別の配備・journal が短い・digest が違う → `journal_copy_mismatch`。
