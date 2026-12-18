# mainnet の最初の公開 — 増分 I-1 のタスク v2.1（独立レビュー済み。オーナーの確認の前）

入力: 要件 `docs/mainnet-public-requirements.md`（以下 R。Q2 は 2026-12-16 に改め）、設計 `docs/mainnet-public-i1-design.md` v5.2（以下 D。2026-12-16 にオーナーが D1〜D8 を確認）。
branch は task 用のもの（基点 `origin/main` `341137b`）。書き手は 1 人。
v1 は独立レビューで REVISE（必須 3、推奨 14、細部 3）。v2 は全件を反映した（末尾の表）。

**このタスク書が許すもの**: 手元でのコードの変更、試験（合成の chain と試験用の鍵だけ）、鍵を使わない公開 RPC の読み取り。
**許さないもの**（それぞれ別の承認が要る）: mainnet の取引、本物の鍵の使用、口座への入金、配備、公開、実購入（testnet を含む）、push と PR、マージ。

## 進め方

- **順序**: P-T0 → P-T12 は上から順に 1 つずつ。P-T13 と P-T14 は、条件が満たされた時に別々に行う。
- **各タスクの完了**: 書いた試験が通る。表の sabotage（守りを 1 つ外した版）で、名指しの試験が落ちる。`npm run types` が通る。既存の試験が、P-T0 で控えた「基点で既に落ちる試験」を除いて全て通る。それ以外の失敗が 1 件でもあれば完了にしない。基点で落ちる試験が、同じ名前のまま別の理由で落ちていないことを、失敗の理由の文で比べる。
- **期待を変えてよい既存の試験**は D §8 の末尾の 4 種だけ（指紋の fixture、表の fixture の `environment`、混ざった network を受ける試験、10 月の実証の試験）。変えた試験は、タスクごとに名前と理由を記録する。
- **testnet の動きを変えない**: mainnet の形は、定数の束（D §1.1）を通した時だけ働く。testnet の journal・設定・応答が変わらないことを、タスクごとに既存の試験で示す。
- **本番の拒否（P-T13 まで外さない）は 3 か所に独立に置く**: (1) Router の設定の検査（`environment: "mainnet"`）、(2) 起動側（`tools/remote-mcp.ts`。鍵を読む前・子プロセスを作る前）、(3) facilitator の実行ファイルそのもの（鍵を読む前・listen の前・送る前）。P-T13 までの mainnet の形の試験は、**試験の入口だけが差し込める束と、合成の transport** で行う。本物の RPC に送る道の門は 2 つで、互いに別: **8453 は P-T13 の承認まで、どの入口からも作らない**。**84532 は P-T14 の承認の後に、P-T14 の中でだけ**、試験用の束に結び付ける（P-T11 と P-T12 は本物の送信ができない）。起動側の拒否には専用の試験を置く: 拒否を外した版で「launcher refuses mainnet」が落ち、鍵の読み取り・子プロセスの作成・listen・送信がどれも 0 回であることを、Router と facilitator の拒否に頼らずに示す（P-T9a）。
- **先に書く試験と、つないだ後の試験**: 作る側がまだ無い時点の試験は、組み立てた行と、差し替えた相手（送信の spy など）で書く。作る側ができたタスクで、同じ主張を実際の道でもう一度示す（P-T4c → P-T5b・P-T5d、P-T5c → P-T5d、P-T9b → P-T9c）。
- **レビューの区切り**（Codex CLI、read-only。指摘を直してからコミット）: R-a = P-T1、R-b = P-T2a〜b、R-c = P-T3、R-d1 = P-T4a、R-d2 = P-T4b、R-d3 = P-T4c、R-e1 = P-T5a、R-e2 = P-T5b、R-e3 = P-T5c、R-e4 = P-T5d、R-f = P-T6〜P-T8、R-g = P-T9a、R-h = P-T9b、R-i = P-T9c、R-j = P-T10〜P-T11、R-k = P-T12（全体）、R-l = P-T13 の差分。
- sabotage は実装のタスク（P-T2a〜P-T11）に適用する。確認・文書・通し・実測のタスクには適用しない。
- 新しいファイルの置き場所: chain の読み取りは `src/adapters/chain/`、口は `src/ports/`、道具は `tools/`、試験は `tests/unit/`（名前は `mainnet-` か `evm-facilitator-mainnet-` で始める）と `tests/wire/`、fixture は `tests/fixtures/`。

## タスク

### 準備

| # | 内容（D の節） | 触る所 | 完了の条件 |
|---|---|---|---|
| P-T0 | **基準と未確認の解消**（コードは変えない。記録は手元の作業用の場所）。 | なし | 下の (1)〜(6) のそれぞれに、答え・試した手順・日付がある。**成り立たないものがあれば、実装に進まずに設計へ戻す** |
| | (1) 基準: 基点の commit、`npm run types`・`npm test` の結果を試験の名前つきで。落ちる試験は、名前・失敗の理由の文・基点で再現した証拠。設定の golden と指紋の控え | | |
| | (2) **旧い実行ファイルが新しい journal を黙って受けないこと**（D §2.4）。【事実】今の journal の読み取りは、知らない名前の行を受け、注文に結び付かない行を無視する。基点のままの実行ファイルに、印の行を足した journal を読ませる実験をして、**旧い実行ファイルが起動に失敗する書き方**（行の枠の形）を決める | | |
| | (3) chain の読み取り（鍵を使わない公開 RPC）: D §2.2 が要る各メソッドと引数の形（hash で固定した状態・storage・log の読み取り、正規かどうか、`finalized` の anchor、古い取り込みの確かめ）が使えるか、過去のどこまで読めるか、探索が不完全な時の応答、離れた祖先を辿る手段。使えない能力は、設計に戻す条件 | | |
| | (4) USDC の proxy の前提: 実装の入れ替えの不変の条件を、公開されているコードか、十分に確かめた bytecode から立てる（過去の `Upgraded` の log だけでは証明にならない） | | |
| | (5) **L1 の分の上限**: oracle の契約と版、入力の作り方、上限の前提、ほかに掛かる手数料の成分、receipt の欄。過去の receipt と公開の読み取りで比べる。**公開の読み取りで言えることと、言えないこと（保証）を分けて書く**。送信の見積もり `maxFeePerGas` の出方（優先分と余裕） | | |
| | (6) 合成の RPC で: viem で nonce と手数料を明示して手元で署名し、hash を先に計算し、生の取引を再送なしで送れること。欄の欠けた receipt、予約を超える実費、古い見積もり、transport の再送の再現ができること | | |
| P-T1 | **記録と決まりを文書と型で決める**（D §2.4・§5.4・§3）: journal の初期化と印（P-T0 (2) の枠）、行の遷移の表、外への見え方の表、時間の模型（G0〜G3 の不等式）。**facilitator の応答の決まり（版 1）の全体**: 状態・body の欄・理由の組ごとの読み方、欄の有無と検査、理由の無い無効の扱い、3 つの理由の一覧（「未使用と読み直して断った」「送る前に断った」「署名・条件が無効」）。持ち越しの点 1（発行してよい条件を journal の行だけから計算する形: 検証の結果の持ち方、前提が崩れた状態の配備全体での停止と解除の行、再生での再現）と 4（束縛の行の時刻の書式） | 新規 `docs/mainnet-public-i1-records.md`、新規 `src/core/mainnet-records.ts`・`src/shared/facilitator-profile.ts`（型と表。まだ誰も呼ばない）、新規 `tests/unit/mainnet-facilitator-profile.test.ts` | 文書の各表が D の該当の節と 1 対 1 で対応する。型が通る。既存の試験が変更なし。応答の決まりの表が、今の facilitator の全ての状態と理由（`tools/evm-facilitator.ts` と `src/shared/payment-reasons.ts`）を 1 行ずつ分類している（分類の漏れを数える試験） |

### Router の側

| # | 内容（D の節） | 触る所 | 完了の条件 |
|---|---|---|---|
| P-T2a | **配備の種別: 表・設定・型**（D §1.1〜§1.4）: network の表の `environment`、設定の `router.environment`、定数の束（試験の入口だけが差し込める）、mainnet の形の設定の検査（D §1.1 の表の各行。静的な予算と facilitator の設定を必須にしている今の検査の扱いを含む）、署名を返す形の解析、EIP-3009 の domain、受取先の除外。**上流の一覧と上限の検査は、P-T7・P-T8 まで「mainnet の形では未対応として拒む」仮の拒否を置く**。10 月の実証の設定を読む既存の試験の期待をここで直す（生成の退役は P-T10）。**型の移り方**: testnet の設定の型と読み取りの約束は今のまま保ち、mainnet の形は別の型として足す（読む側が P-T2b で合わせるまで、既存の読む側は testnet の型だけを見る）。仮の拒否がある間の合成の試験のために、**検査済みの合成の設定の fixture**（試験の入口だけ）を用意する | `src/shared/networks.ts`、`src/config.ts`、`src/shared/eip3009.ts`、`tests/fixtures/known-networks.ts`、`tests/unit/network-table.test.ts`・`tests/unit/mainnet-first-route.test.ts`（期待の変更）、新規 `tests/fixtures/mainnet-shape-config.ts`、新規 `tests/unit/mainnet-config.test.ts` | D §1.1 の表の各行の違反を 1 件ずつ拒む。P-T0 の golden と指紋が、期待を変えてよい fixture を除いて 1 バイトも変わらない。無関係な mainnet の env があっても通常の生成が同じ。sabotage: 混在の検査を外す → 「mixed networks」; 本番の束の拒否を外す → 「production bundle refuses mainnet」; domain の照合を外す → 「domain mismatch」 |
| P-T2b | **配備の種別: 合成と入口**（D §1.1・§1.5）: 設定を読む側の合わせ込み（mainnet の形で使わない依存を作らない）、Router の入口の絞り込み（見積もり・購入・秘匿・MCP の口が無い）、Router を直接起動するすり抜けの拒否 | `src/main.ts`、`src/core/orchestrator.ts`、`src/core/budget.ts`、`src/http/app.ts`、新規 `tests/unit/mainnet-compose.test.ts` | mainnet の形で、使わない口が 404。直接の起動を拒む。既存の合成の試験が変更なし。sabotage: 入口の絞り込みを外す → 「quote route absent」 |
| P-T3 | **チェーンの fixture と証拠の読み取り**（D §2.2・§8）: block の列・receipt・log・`authorizationState`・実装の slot と `Upgraded`・`safe`／`finalized`・載り直し・複数の node の食い違い・壊れた応答・範囲の拒否と打ち切りを仕込める JSON-RPC の stub。`EvmEvidenceReader`（anchor を先に、祖先の検証、hash に固定した読み取り、実装の確かめ、log の厳密な復号、探す検索と確かめる読み取りの区別）。起動時の検査 | 新規 `tests/fixtures/chain-rpc.ts`、新規 `src/adapters/chain/evm-evidence-reader.ts`、新規 `src/ports/evidence.ts`、新規 `tests/unit/mainnet-evidence-reader.test.ts` | D §8 の「証拠」の行の、読み取りに関わる全ての場合。読み取りは許可したメソッドだけ（一覧に無いメソッドは接続の前に拒む）。sabotage: 祖先の検証を外す → 「foreign fork」; 実装の確かめを外す → 「implementation changed」; `removed` の検査を外す → 「removed log」 |
| P-T4a | **journal の枠・初期化・進み具合の控え**（D §2.4）: 初期化は別の道具、P-T0 (2) で決めた枠と `journal_feature`・`deploymentId`、控えの順序（不可逆の動きの前に同期）、起動時の検査 | `src/core/journal.ts`、`src/core/store.ts`、新規 `tools/journal-init.ts`、新規 `tests/unit/mainnet-journal-init.test.ts` | **基点の実行ファイルが、印のある journal（ほかは正しい）を、1 行も追記する前に拒む**ことを実演する。既存の journal の fixture がそのまま再生できる。起動の拒否: 無い・空・id 違い・行の境で切れた・控えが無い・控えより短い・書きかけの末尾・**journal が控えより長い所での digest の違い**。控えより進んだ正しい journal は回復する。sabotage: 控えの照合を外す → 「truncated at line boundary」; id の照合を外す → 「wrong deployment」 |
| P-T4b | **記録の全体の reducer と再生の不変の条件**（D §2.4 の行の表の全部。証拠・見届け・返金の事実の行を含む）: **組み立てた行だけ**で、鎖の検査（欠け・順序・重複・版・印の欠けた `created`・前の行の無い決着）、発行してよい条件の述語（行だけから計算。各時点の答えを再生で再現）、前提が崩れた状態の配備全体での停止と解除、別名の一括の更新、2 つの作業の列（発行の続きと見届け）を再生から別々に組み直すこと。束縛の行の時刻の、印のある journal だけの 10 進の文字列と、数値の境界での検査つきの変換。まだ行を作る側は無い | `src/core/store.ts`、`src/core/intent.ts`、`src/core/mainnet-records.ts`、新規 `tests/unit/mainnet-record-reducer.test.ts` | D §8 の「記録」の行の、鎖の違反の全て。旧い journal の再生が変わらない。決着の後の再起動、各境での再起動で同じ状態。sabotage: 順序の検査を外す → 「settled before acknowledged」; 予約の消費を再生で無視 → 「consumed reservation survives replay」 |
| P-T4c | **支払いの同一性と、署名の境目**（D §2.5・§2.4・§3 の「鍵を呼ぶ」）: 持ち主の索引（`authKey`。印のある journal だけ）、予約の鍵、`handover_authorization`（署名する文の全体と `signingDigest`）、`created` の `outboundSigner`（必須で正しいアドレス）。**送信の口と adapter を直す**: 【事実】今の署名の口は 5 つの欄だけを記録し、記録の待ちの後は期限だけを確かめる。→ 署名する文の全体を渡して記録し、**鍵の呼び出しと同じ同期の区間に、最後の守りの口**を置く（ここでは枠と、記録・控えの検査。述語・時計・上流の検査は P-T5b・P-T6・P-T7 がここに足す）。credential から署名者を独立に復元して照らす。署名者の入れ替え: 取る時点、前の署名者に結び付いた注文は決済の前に断る、前の署名者での再生と返金 | `src/ports/outbound.ts`、`src/adapters/outbound/x402-dynamic.ts`、`src/core/store.ts`、`src/core/handover.ts`、`src/core/handover-types.ts`、新規 `tests/unit/mainnet-identity.test.ts`・`mainnet-signing-boundary.test.ts` | 同じ authorization を別の digest で 2 つの注文に同時に出すと、印のある journal では断り、testnet の journal では今のまま進む。credential と `signingDigest` の違い、別の鍵の署名を拒む。保管のファイルが消えた後のすり替えた nonce を拒む。**記録の待ちの間に守りの条件が変わると、鍵の呼び出しが 0 回**。昇格の前・束縛の後の署名者の入れ替え。載り直し・同時の注文・再起動をまたいで、署名は高々 1 回。sabotage: 索引の検査を外す → 「same authorization two orders」; `signingDigest` の照合を外す → 「digest mismatch」; 発行の同一性を取引の hash に戻す → 「one signature across re-inclusion」; 最後の守りを待ちの前に移す → 「guard changes during write」 |
| P-T5a | **証拠の候補の確かめと探索**（D §2.3）: 分類 X・a〜d、成功の receipt が必須、着いた block の番号、置き換えの探索（範囲・拒否・打ち切り・重複・食い違う候補）、不完全な探索は発行に進めない | `src/core/handover.ts`（証拠の部分は新規 `src/core/mainnet-evidence.ts` に分ける）、新規 `tests/unit/mainnet-evidence-classify.test.ts` | D §8 の「証拠」の残りのうち、分類と探索の全て。sabotage: 不完全な探索を完全として受ける → 「incomplete replacement search」; 失敗の receipt + 一致する log を受ける → 「failed receipt with matching log」 |
| P-T5b | **受け入れと発行の直列の流れ**（D §2.3・§2.4）: `source_acknowledged`（成功の応答だけ）、書く直前の確かめ直し、`source_settled rv:3`、`source_displaced`・`source_realiased`、**発行してよい条件を 4 か所で使う**（`source_settled` を書く時・予約を書く時・署名の前の記録を書く時・鍵を呼ぶ直前 = P-T4c の最後の守り）。止める条件を見つけたら先にその行を書く | `src/core/handover.ts`、`src/core/store.ts`、新規 `tests/unit/mainnet-accept-issue.test.ts` | D §8 の「数える」。facilitator の成功だけ（証拠なし）では、予約も鍵の呼び出しも 0 回。別の注文で前提の崩れを見た直後に、鍵の直前で止まる。動いている間の実装の変更、2 回目の読み取りで log が変わる、書く直前に正規でなくなる。P-T4c の主張（載り直しと再起動をまたいで署名は高々 1 回）を、実際の別名の付け替えの道で示す。sabotage: facilitator の成功だけで進める → 「no issuance without evidence」; 不完全な探索のまま進める → 「incomplete search blocks issuance」（予約と鍵の呼び出しが 0 回）; 確かめ直しを外す → 「non-canonical before commit」; 述語を外す → 4 つの試験「predicate at settled」「predicate at reservation」「predicate at authorization record」「predicate at signer」のそれぞれ |
| P-T5c | **発行しない見届け・別名・外への見え方**（D §2.4）: `source_reconciled`（4 つの決着）、`source_reconcile_escalated`、`handover_closed`（決着と、注文を終わらせることは独立）、運用者が取引の hash を示して解く道具と口、`paid_finalized` が返金の事実を作る（前に失敗した注文でも）、買い手に見せる状態の表 | `src/core/handover.ts`、`src/core/store.ts`、`src/core/intent.ts`、`src/http/handover-entry.ts`、`src/http/refund-operator.ts`、`tools/refunds.ts`、新規 `tests/unit/mainnet-reconcile.test.ts`・`mainnet-disclosure.test.ts` | D §8 の「見届け」の行の全て。再生と、同時に動く操作（見届けと発行、見届けと返金）のそれぞれの試験。**載り直しで外れた注文・受け付けただけの注文は、成功の `PAYMENT-RESPONSE` を出さない**。診断と、認証の無い応答に、秘密・URL・署名が無い。sabotage: `paid_finalized` の後の発行の拒否を外す → 「no issue after paid_finalized」; 束縛だけの注文の見届けを外す → 「bound and abandoned」 |
| P-T5d | **返金とのつなぎ込み**（D §2.6・§7.2）: 返金の側も Router が chain を読む（受信と送信の両方）、集合の保留、衝突の決まり、受取先の履歴、実行済みの送金の記録、署名の許しの前に解く。**`quoteFingerprint` を、未払いの台帳と昇格した journal の両方の記録で計算し直す。申告だけの対象に、署名を返す形の受取先を足す**。1 つの取引につき返金は 1 回の制限 | `src/core/refund.ts`、`src/core/refund-eligibility.ts`、`src/core/refund-env.ts`、`src/core/inbound-key.ts`、`src/core/store.ts`、`src/core/handover.ts`、新規 `tests/unit/mainnet-refund.test.ts` | D §8 の「返金」の行の全て。offer を変えたのに指紋が同じ、を拒む。版 3 は旧い例外を通らない。x402 の区分と保留の既存の試験が変更なしで通る。返金の署名の許しで、控えの書き込みが**失敗・遅れ・不確か**のそれぞれ。前の署名者での返金と、見届けと返金が同時に動く場合を、実際の道で示す（P-T4c・P-T5c の主張の続き）。sabotage: 送信の側の読み取りを外す → 「unused claim alone」; 集合の保留を外す → 「hold set」 |
| P-T6 | **Router の側の応答の決まり、時計、書き込みの遅れ**（D §5.4・§3・§2.4）: P-T1 の表のとおりに verify と settle の応答を読む（証拠を要る注文だけ）、token は束が示す 1 つの origin の verify と settle にだけ付ける、時間の不等式の起動時の検査（`src/config.ts`）、各境の時刻の検査を最後の守りに足す、遅れて終わる書き込み。署名の前の記録と credential の公開で、控えの書き込みが**失敗・遅れ・不確か**のそれぞれ | `src/adapters/inbound/x402.ts`、`src/core/handover.ts`、`src/config.ts`、`src/main.ts`（渡し方）、新規 `tests/unit/mainnet-facilitator-contract.test.ts`・`mainnet-timing.test.ts` | D §5.4 の 2 つの表の全ての行と、状態と body が食い違う組、成功の応答で hash が空、認証を付ける先の違い。D §8 の「時間」の行のうち Router の中で決まるもの。**成功の応答の後に facilitator が落ちる: 証拠が足りる時はちょうど 1 回だけ発行、足りない時は発行なし、どちらも決済をもう一度試みない**。testnet の adapter の既存の試験が変更なし。sabotage: 503 `facilitator_not_ready` を拒否に読む → 「not ready is not invalid」; 一覧に無い 5xx を拒否に読む → 「unknown stays unknown」; 不確かな控えの完了を無視 → 「uncertain checkpoint no key call」と「uncertain checkpoint prevents publication」; 時刻の検査を外す → 「late result never reaches signer」 |
| P-T7 | **承認した上流だけ**（D §4）: `handover.upstreams`（origin・path・受取先）、正規化、3 つの読み取りの境と最後の守り。正規化した一覧の digest を `termsFingerprint` に入れる（一覧がある時だけ）。P-T2a の仮の拒否を外す | `src/config.ts`、`src/core/handover.ts`、`src/adapters/outbound/x402-dynamic.ts`、新規 `tests/unit/mainnet-upstreams.test.ts` | 許可の外の資源に読み取りの要求が 0 回、許可の外の受取先で決済と署名が 0 回、符号化と正規化のすり抜け、検査の間の一覧の変更。一覧が無い時の testnet の指紋が変わらない。一覧を変えた後の古い未払いの注文は断り、発行済みの署名は取り直せる。D §4 の 4 つの失敗の結果のそれぞれ。sabotage: 受取先の検査を外す → 「payTo not allowed」; digest を指紋から外す → 「stale order after allowlist change」 |
| P-T8 | **上限**（D §7.3）: 件数 200・1 件の上限・手数料・区分の上限（203,000 と 40,600,000）が、承認した値から計算した値と同じであること。A と B の合算の形。P-T2a の仮の拒否を外す | `src/core/budget.ts`、`src/config.ts`、新規 `tests/unit/mainnet-limits.test.ts` | 200 件目と 201 件目（再起動をまたいで）、形の違う予約の行、計算した値と違う設定の拒否。sabotage: 再起動の後の数え直しを外す → 「201st after restart」; 片方の足だけ数える・区分の名前の綴り違いを受ける → 「exact bucket limits」 |

### 自前の facilitator

| # | 内容（D の節） | 触る所 | 完了の条件 |
|---|---|---|---|
| P-T9a | **枠と、本番の拒否**（D §5.2 の「対象」「額」「守り」「起動」「認証」「準備ができていない時の verify」「検査の順」「RPC」「鍵」）: **facilitator の実行ファイルと起動側に、mainnet の本番の拒否を置く**（鍵を読む前）。mainnet の形は試験の入口と合成の transport でだけ動く。`eip155:8453` だけ・testnet との混在の拒否、額 103,000、全ての守りの対象、**確かめてから listen**（chain id・頭の新しさ・proxy と実装・domain・期待する署名者のアドレス・Router と testnet のアドレスとの別）、header の認証と `127.0.0.1` だけ、verify・settle の token と準備の口の token の別、準備ができていない時は 503、条件の検査を照合の前に、RPC は env で必須。応答は P-T1 の表のとおり | `tools/evm-facilitator.ts`、新規 `tools/evm-facilitator-mainnet.ts`、`src/shared/self-facilitator.ts`、`tools/remote-mcp.ts`（拒否だけ）、新規 `tests/unit/evm-facilitator-mainnet-frame.test.ts` | D §8 の「自前の facilitator」の行のうち枠に関わるもの。**実行ファイルを直接 mainnet の設定で起動すると、鍵を読む前に拒む**。**testnet の facilitator の既存の試験が期待を変えずに通る**（重ね合わせ、指紋の衝突の拒否、一致する `Transfer` がちょうど 1 つ、を含む）。sabotage: 実行ファイルの拒否を外す → 「standalone refuses mainnet」（送信 0 回）; 起動側の拒否を外す → 「launcher refuses mainnet」（鍵の読み取り・子の作成・listen・送信が 0 回）; 混在の拒否を外す → 「mixed with testnet」; path の token を受ける → 「token in path」; 起動の確かめを待たない → 「listen before preflight」; 額の上限を外す → 「103001」 |
| P-T9b | **gas と費用**（送信の変更より先に置く。D §5.2 の「gas の見積もり」「値段の上限」「累計の上限と残高」「記録」、§7.3）: L1 の分の上限を送る前に読む（P-T0 (5) の手段と前提）、手数料の成分ごとの新しい見積もりと追加の分の上限、実費を成分ごとに記録、L1 の欄が無い・予約を超えた・勘定の形を確かめられない時の止めと、解き方（原因を記録した運用者の解決だけ）、値段の上限（見積もりの値に掛ける）、1 件の gas の上限、累計の支出の上限、**入れた額の通算の枠**（今の残高とは別に数える）、準備の余裕（L1 を含む 5 件分）、上限を上げるのは停止中の道具だけ、誤った注釈の直し、1 件ごとの費用の記録（鍵・署名・token を入れない） | `tools/evm-facilitator.ts`、`tools/evm-facilitator-mainnet.ts`、新規 `tests/unit/evm-facilitator-mainnet-gas.test.ts` | gas の値段の上限・1 件の gas の上限・累計の上限・残高の不足のそれぞれで、送信が 0 件。上限に達した後の再起動。L1 の欄が無い receipt、予約を超える実費、古い見積もり。枠を超える補充の後の起動。失敗した取引の実費と未解決の予約が、再起動と運用者の解決をまたいで残る。費用の記録に秘密が無い（目印の値）。準備の余裕が L1 を含む 5 件分であること、上限を上げられるのは停止中の承認した操作だけで、その行も控えに載ること、receipt の取り込みや費用が後で変わった時に見抜くこと。**このタスクでは、送信の spy と、組み立てた記録の上の勘定で示す**（実際の送信と復旧の道での再確認は P-T9c）。sabotage: 値段の上限を外す → 「zero broadcasts when expensive」; 未解決の予約を数えない → 「unresolved reservation counted」; L1 の欄の欠けを 0 と読む → 「missing l1 fee」; 失敗の実費か入金の履歴を捨てる → 「spent capacity never restored」 |
| P-T9c | **送信と復旧**（D §5.2 の「送信」「復旧」「journal」「送る前の順序」）: 取引の nonce を明示・手元で署名・hash を計算、**意図の行（nonce と hash）を同期 → 控えを同期 → 準備の条件をその場で読み直す → 送る**、再送と置き換えなし（transport の再送も切る）、生の取引は保存しない。復旧は、買い手の支払いの結果と自分の取引の結果を別に決める。receipt の無い取引は未解決のまま止め、予約を保つ（期限だけでは解かない）。receipt は記録した hash・署名者・block に結び付け、取り込みと費用の変化を見抜く。journal の印（配備の id・chain・token・署名者・方針）と控え。運用者の解決の行（同じ順序で残す）。列の待ちから receipt までを facilitator の期限に収める | `tools/evm-facilitator.ts`、`tools/evm-facilitator-mainnet.ts`、新規 `tests/unit/evm-facilitator-mainnet-send.test.ts`・`evm-facilitator-mainnet-recovery.test.ts` | 送る直前・送った直後・receipt の後で記録の前・意図の行と控えの間・控えと送信の間、のそれぞれで落とす（送り直さない。十分な証拠から結果を決めるか、未解決の止めを保つ）。控えの書き込みが失敗・遅れ・不確か、のそれぞれで送らない。期限の後に取り込まれて失敗する取引。署名者の nonce が進んでいるのに receipt が無い。ほかの誰かが先に実行して自分の取引が失敗する。行の境で切れた journal の拒否。P-T9b の主張（上限での送信 0 件、再起動と運用者の解決をまたぐ勘定）を、実際の送信と復旧の道でもう一度示す。sabotage: 意図の行の前に送る → 「intent before broadcast」; 期限で解く → 「expiry does not resolve」; transport の再送を入れる・再起動の後に未解決の意図を送り直す → 「at most one broadcast」; 記録の後に古い準備の値を使う → 「readiness changes during write」 |

### つなぎ込み

| # | 内容（D の節） | 触る所 | 完了の条件 |
|---|---|---|---|
| P-T10 | **設定生成と入口**（D §6・§1.5）: `mainnetPublicConfigOf`、env `SUBETHA_MAINNET_PUBLIC=1` の branch（loopback で起動、ほかの branch の env との同時の指定を拒む。本番の拒否は残す）、route が 0 本でも proxy を作る、入口の名前の文法、MCP の handler を無効に、運用者の口が公開の入口から届かない、入口 `usdc-mpp` の拒否、運用者の口を買い手の口より先に listen、facilitator の子と Router の子の env の組み立て、**鍵の分離**（両向き）、送信用の RPC と証拠の RPC の host の比較（事業者が別であることの確認は、配備の手順に別の欄で記録）、初期化の道具のつなぎ込み。D6 のとおり 10 月の実証の構成の生成と起動の branch を退役 | `tools/remote-mcp.ts`、`tools/remote-mcp-config.ts`、`tools/rails-entry.ts`、`src/main.ts`、`src/mcp/ingress.ts`、`src/mcp/x402-proxy.ts`、`src/http/app.ts`、新規 `tests/fixtures/config-golden/` の mainnet の golden、新規 `tests/unit/mainnet-entry-config.test.ts`。退役で期待を直す既存の試験: `tests/unit/config-golden.test.ts`・`tests/unit/evm-testnets-config.test.ts`・`tests/unit/mainnet-first-route.test.ts`（通常の生成の golden の比べは保ち、10 月の実証に固有の主張は「退役した・合わない設定として拒む」に置き換える） | D §8 の「配備」と「分離」の行の全て。生成した JSON と、2 つの子の env を、bytes で golden と比べる。A で Tempo の依存も、証拠の RPC 以外の chain の依存も無い。sabotage: gas の鍵を Router の子に渡す → 「gas key not in router env」; Router の鍵を facilitator の子に渡す → 「router key not in facilitator env」; 準備の口の token で settle を受ける → 「readiness token not for settle」; host の比較を外す → 「same rpc host」; 同時の指定の拒否を外す → 「other branch env」 |
| P-T11 | **回復だけの状態と、testnet 用の試験の束**（D §6）: facilitator が立たない・落ちる・準備ができていない・上限を使い切った、のどれでも Router は立つ。新しい購入は settle を呼ぶ手前で断り、成立の読み取り・見届け・取り直し・返金の運用者の口は動く。facilitator だけを立て直す（送り直しなし）。戻った後の次の購入が通る。**84532 用の、試験の入口だけの束とプロセスの harness**（P-T14 のため。mainnet の形と同じ守りを 84532 で動かす。合成の chain での通しと、本番の束から届かないことの試験） | `tools/remote-mcp.ts`、`src/main.ts`、新規 `tests/fixtures/mainnet-shape-host.ts`、新規 `tests/wire/mainnet-recovery-only.test.ts` | D §8 の「回復だけの状態」の行の全て（listen の前に落ちる場合を含む）。sabotage: facilitator の終了で入口を止める → 「router survives facilitator exit」; 準備を起動の条件に戻す → 「starts without facilitator」 |
| P-T12 | **全体の通し**（手元の実装の完了）: 実プロセスの Router と facilitator を、試験用の束を差し込んだ mainnet の形で起動し、チェーンの fixture で、購入 → 証拠 → 発行 → 見届けを通す。途中の SIGKILL。proxy の切断と drain、買い手に示す待ち時間を、実プロセスで測る。**D §8 の全ての場合（D-R4 で足した行を含む）と、通った試験の名前の対応の表**を作る。全試験を P-T0 の基準と比べる。Codex の実装レビュー（全体）と反映。本書に実施の記録 | 新規 `tests/wire/mainnet-shape-flow.test.ts`・`mainnet-shape-restart.test.ts`、本書 | 対応の表に空きが無い（当てはまらない場合は理由を書く）。R §4.1 の各要求（FR-P1〜P14・P16・P16b と P35 の起動の条件）に試験が対応する。失敗する試験が P-T0 の一覧の内で、理由も同じ。実装レビューが必須の指摘なし |

### 承認が要るもの

| # | 内容 | 触る所 | 完了の条件 |
|---|---|---|---|
| P-T13 | **実測と値の出し直し、本番の拒否を外す**（**P-T12 の後。オーナーの承認が要る**）: 鍵を使わない読み取りと、P-T12 の実プロセスの測定で、確定までの深さと時間、祖先の読み取りと応答の遅れ、見積もりの出方、L1 の分を測る。D3（確認の深さ）、D8（ETH の上限）、**G0〜G3 の全ての関係**（確定の遅れと、offer の安定・買い手の待ち時間の関係を含む）を出し直す。公開の読み取りでは測れないもの（自前の決済の道の全体）は、残る不確かさとして書く。**承認を得てから**、3 か所の本番の拒否を外す（入口は loopback のまま）。外した差分は、別の独立レビュー（R-l）を受け、拒否の試験を、新しい門の試験（承認した値の束だけを受ける）に置き換え、全試験をもう一度走らせる | `src/` の定数の束、`tools/remote-mcp.ts`、`tools/evm-facilitator.ts`、本書 | 出し直した値と根拠がある。値と、拒否を外すことへのオーナーの承認の記録がある。R-l が必須の指摘なし。**外した後も、配備・鍵の使用・入金・取引は、それぞれ別の承認が要る** |
| P-T14 | **testnet（84532）の実購入**（**P-T12 の後。P-T13 には依らない**）: P-T11 の試験用の束で、証拠つきの購入と見届けを通す。**署名・送信・入金・購入の範囲（件数・額・鍵・上流）を先に本書に書き、それぞれの承認の記録を残してから**。上流の一覧は D7 の承認の後。**承認の後に、試験用の束を 84532 の本物の transport に結び付ける入口を足す**（8453・本番の入口・承認の記録が無い実行を拒む） | 新規 `tools/mainnet-shape-testnet.ts`（試験用の入口）と、その拒否の試験。記録は本書 | 1 件ごとに: 買い手の支払いの取引、Router の証拠の行、発行、上流の領収、見届けの決着が互いに合う。facilitator の費用の記録が receipt と合う |

## 設計の要求との対応

| D・R | タスク |
|---|---|
| FR-P1〜P5、P11、P12（配備の種別、domain、設定） | P-T2a、P-T2b、P-T10 |
| FR-P6・P8・P10（受信の成立の確かめ） | P-T3、P-T5a、P-T5b、P-T5c |
| FR-P7（facilitator）と Q2 の改め | P-T1（決まり）、P-T6（Router の側）、P-T9a〜c、P-T11 |
| FR-P9（期限） | P-T1（模型）、P-T6（Router の中）、P-T9c（facilitator の期限）、P-T12（実プロセス）、P-T13（出し直し） |
| FR-P13（記録と同一性） | P-T4a、P-T4b、P-T4c |
| FR-P14（返金との継ぎ目） | P-T5c（`paid_finalized` の事実）、P-T5d |
| FR-P16・D5（鍵の渡し方） | P-T10 |
| FR-P16b（承認した上流） | P-T7 |
| FR-P35 の起動の条件 | P-T2a、P-T4a、P-T10 |
| D §7.3 の上限（USDC と ETH） | P-T8、P-T9b、P-T13 |
| D-R5 の持ち越し 1〜4 | 1 → P-T1・P-T4b・P-T5b、2 → P-T4a・P-T5d・P-T6、3 → P-T4c、4 → P-T1・P-T4b |
| D-R6 の推奨（応答の決まりの全体、送る前の順序、入れた額の枠、見積もりへの上限） | P-T1、P-T9c、P-T9b |
| D-R8 の推奨（応答の後に facilitator が落ちる） | P-T6 |
| D §2.4 の「旧い実行ファイルが黙って受けない」 | P-T0 (2)、P-T4a |

## やらないこと

止める口（I-2）、通知（I-3）、流動性の検査とバックアップ・復元（I-4）、鍵を起動側に読ませない渡し方（I-5）、規制と規約（I-6）、段階 B（Tempo の MPP の上流）、第三者の facilitator、facilitator を他者に開くこと・課金・まとめ送り・手数料の付け替え、手数料の式の変更、公開の入口（この増分は loopback だけ）。

## オーナーに戻す点

- P-T0 で未確認の点のどれかが成り立たない場合（設計に戻す）。特に、L1 の分の上限を送る前に読めない場合、proxy の実装の前提が成り立たない場合、旧い実行ファイルを確実に拒ませる枠が作れない場合。
- P-T13: 出し直した値（確認の深さ、時間の関係、ETH の上限、gas の値段の上限）の承認と、本番の拒否を外すこと。
- P-T14: testnet の実購入の範囲。
- D7（最初に許可する上流の一覧と、専用の受取先のアドレス）は、生きた設定を作る前に別に伺う。このタスク書の範囲では、試験用の値だけを使う。
- push と PR、マージ。

## P-T0 の結果（2026-12-16）

コードは変えていない。6 点とも成り立ち、設計には戻さない。(3) と (5) は前提つき。

| 点 | 結果 | 後のタスクへの帰結 |
|---|---|---|
| (1) 基準 | 基点 `341137b0b801ca3e5aed8f834c279fc3fdf677b4`。`npm run types` は通る。試験は 5,623 件のうち、5,543 件が通り、15 件が落ち、残りは走らない試験（skip と、生きた環境が要る保留の試験） | 落ちる 15 件: 3 件は `tests/wire/guarded-transport.test.ts`（T-A5・T-A6・T-A8。`127.0.0.2` を割り当てていない macOS では動かない）。12 件は `tests/wire/handover-restart.test.ts` で、全体を同時に走らせた時だけ落ち、単独では 16 件とも通る（2 回）。**認める失敗は前の 3 件だけ**。後の 1 ファイルが全体で落ちたら単独で走らせ、16 件とも通ることを確かめる。試験用の証明書は `openssl` の CLI で作るので、OpenSSL 3 系が要る（LibreSSL の証明書は拒まれる） |
| (2) 旧い実行ファイルと journal | 印を普通の行（知らない名前の行）で足すと、基点の読み取りは黙って受ける。**1 行目を、行の形を満たさない見出し（`seq` の無い JSON の object）にすると、基点の読み取りは先頭で拒み、1 バイトも書かない**（実験で確認） | P-T1・P-T4a: 印のある journal は見出しの行で始め、その後の行は今の形のまま 1 から数える。空の journal・無い journal を旧い実行ファイルが開く場合は、枠では防げない（初期化の道具と設定の検査で防ぐ） |
| (3) chain の読み取り | 要る能力は全てある。block の間隔は 0.2 秒、`safe` は 31〜70 秒、`finalized` は約 914 秒（約 4,570 block）遅れ。hash に固定した読み取りは使える。**EIP-2935 の履歴の contract が Base で使える**（anchor の hash に固定した 1 回の読み取りで、手前の 8,191 block の内の、**選んだ 1 つの block** の hash が得られる。それより遠い祖先は、確かめ済みの hash に固定した読み取りを鎖にして辿る。その block の状態を node が持っていることが要る）。D §2.2 (ii) の未確認の点はこれで解ける | P-T3: 遠い祖先は EIP-2935 で確かめる（`parentHash` を辿るのは近い取り込みだけ）。呼び先の許可の一覧にこの contract を足す。receipt の `null` は「無い」の証拠にしない（古い履歴を持たない node が同じ形で返す）。log の検索の拒否は全て「不完全な探索」。`Upgraded(address)` は indexed でない。正規でない hash への `requireCanonical` の動きは未確認なので、これだけには頼らない。P-T13: 鍵なしの公開の入口 1 つでは賄えない（log の検索を断る・履歴が短い、が入口ごとに違う）。証拠の RPC の選び方と block の数の値は P-T13 で決める |
| (4) USDC の proxy | 成り立つ。実装は古い形の slot にあり（EIP-1967 の slot は 0）、入れ替えられるのは管理者だけで、必ず `Upgraded` が出る（公開のコードと、bytecode の書き込みの数え上げ）。`transferWithAuthorization` は、止められた時・拒否の一覧の時・無効な時に必ず失敗し、黙って成功しない。domain は `DOMAIN_SEPARATOR()` と合う。`eip712Domain()` は無い | P-T2a・P-T3: domain は `DOMAIN_SEPARATOR()` で照らす。実装の意味は `expectedImplementation` の一致に頼る（前提） |
| (5) L1 の分の上限 | **前提つきで成り立つ。** 今の手数料の形は Jovian。上限を返す口（`getL1FeeUpperBound`）は答え、実際の L1 の分の 1.48〜1.53 倍だった（5 件）。receipt の欄は実費を全て説明する（送信者の残高の減りと 5 件とも一致）。L1 の分は全体の約 0.3% | P-T9b: 読んだ後の値上がりは口の答えに入らないので、L1 の block ごとの上がり幅（基本の分は 1.125 倍まで）を、origin の遅れと待つ時間の分だけ掛けて予約する。運営者の手数料は今 0。0 でない時は receipt に額が載らないので、**0 でなければ送らない**。起動時に読んだ手数料の形（版の旗）が変わったら送らない。L1 の欄は明示して読み、欠けを 0 にしない。上限の前提（記録する）: (a) 口の圧縮の余裕は「ほとんどの取引を覆う」見積もりで、証明された上限ではない（こちらの取引の大きさ = 署名つきで 400〜460 バイトの範囲で使う。大きさが範囲を外れたら送らない）、(b) blob の分は L1 の block ごとに 1.0817 倍まで上がる（今の L1 の設定での値。L1 の設定が変われば変わる）。**P-T9b は、基本の分にも blob の分にも同じ 1.125 倍を block ごとに掛ける**（両方の上がり幅を覆う側）、(c) 掛ける幅は「決めた時間の内に取り込まれる」ことを仮定する。保証できないこと: 取り込みの期限が protocol に無い（遅れて取り込まれうる）、運営者が係数を変えられる、版の切り替え。これらは D の「予約を超えたら止める」が受ける |
| (6) 合成の RPC と viem | 成り立つ。明示の nonce と手数料で手元で署名でき（RPC の呼び出し 0 回）、hash は送る前に計算でき、送信は 1 回だけ届く。viem は送信を再送しない（読み取りは再送する）。答えが無い時、呼んだ側は届いたかどうかを知れない | P-T9c: 再送の sabotage は、送信を既定の再送つきで呼ぶ形か、transport の包みで作る。viem より下の再送（接続が切れた時）は、接続を切る stub で数える |

## 独立レビューの記録

| # | 日付 | reviewer | 結果 |
|---|---|---|---|
| T-R1 | 2026-12-16 | Codex CLI `gpt-6.3-astra`（read-only。v1） | **REVISE**（必須 3、推奨 14、細部 3）。v2 で反映（下の表） |

| T-R1 の指摘 | v2 |
|---|---|
| 必須 1: 旧い実行ファイルが新しい journal を黙って受ける | P-T0 (2) の実験と枠の決定、P-T4a の実演 |
| 必須 2: 署名の境目に実装の持ち主が無い | P-T4c（口と adapter、最後の守り）。P-T5b・P-T6・P-T7 が検査を足す |
| 必須 3: 本番の拒否が facilitator を守っていない | 「進め方」の 3 か所の拒否、P-T9a。gas の守り（P-T9b）を送信（P-T9c）の前に |
| 4・5: RPC の確かめと L1 の上限の証拠 | P-T0 (3)〜(6) |
| 6: 設定の変更と、読む側・移行の順 | P-T2a・P-T2b に分け、仮の拒否と、10 月の実証の試験の期待の変更 |
| 7: 再生と返金の依存が逆 | P-T4b（reducer を先に、組み立てた行で）、P-T5a〜d に分け、返金を最後に。レビューも分ける |
| 8: 持ち越しの点の完了の条件 | P-T4a・P-T4b・P-T4c・P-T5d・P-T6 |
| 9: 見届け・別名・見え方 | P-T4b・P-T5c |
| 10: FR-P14 の 2 つの義務 | P-T5d |
| 11: 期限の持ち主と測定 | P-T6・P-T9c・P-T12・P-T13 |
| 12: 上流の一覧の指紋と古い注文 | P-T7 |
| 13: 復旧と支出の試験 | P-T9b・P-T9c |
| 14: 入口のつなぎ込み | P-T10・P-T11 |
| 15: sabotage の不足 | 各タスクに追加 |
| 16: 受入が弱い | P-T12（対応の表）、P-T13（R-l、門の試験の置き換え、再実行） |
| 17: testnet の実購入の道が無い | P-T11（84532 用の試験の束）、P-T14 |
| 細部 18〜19 | 基準の出どころ（P-T0 (1)。基点は commit の完全な id で記録する）、ファイルの置き場所と名前 |

| T-R2 | 2026-12-16 | 同上（v2） | **APPROVE WITH CHANGES**（必須なし、推奨 7、細部 2）。必須 3 件は解決。推奨は全て反映した: 2 つの送信の門の区別と P-T14 の入口、設定の型の移り方と合成の fixture、先に書く試験とつないだ後の試験の対、P-T9b の spy と P-T9c での再確認、起動側の拒否の専用の試験、退役で直す既存の試験、sabotage 2 件。反映の後の再レビューはしていない |

## 実装のレビューの記録

reviewer は全て Codex CLI `gpt-6.3-astra`（read-only）。

| 区切り | 日付 | 結果 |
|---|---|---|
| R-a（P-T1 と P-T0 の結果）1 回目 | 2026-12-16 | **REVISE**（必須 3、推奨 5、細部 3）。必須: SDK が chain の読み取りの失敗を「署名が無効」の理由で返すので、無効の一覧から外す。配備の全体の停止が新しい決済も止めること・前提の崩れ方の全ての場合・解除の条件を決める。SDK の理由の漏れを、SDK から独立に抜き出して数える。全て反映 |
| R-a 2 回目 | 2026-12-16 | **REVISE**（必須 2、推奨 2、細部 2）。1 回目の必須は解決。必須: 足した決済の検査が最初の購入まで止めるので、受け付けと続きに分ける。予約と署名の前の記録に「今の状態が `source_settled`」を条件として足す。全て反映 |
| R-a 3 回目 | 2026-12-16 | **APPROVE**（必須なし、推奨なし、細部 1）。実際の道での試験（試みの持ち主、再起動）は、計画どおり P-T5b |
| R-b（P-T2a の分）1 回目 | 2026-12-16 | **REVISE**（必須 4、推奨 4、細部 3）。必須: 混ざった network の拒否が、表を渡さない読み取りと合成モードで抜ける。予算の区分と facilitator の鍵が対象に無い。禁じる環境変数に、送信の鍵・Tempo の RPC・レールの有効化が無い。mainnet の形の読み取りが印を自分で確かめていない。全て反映 |
| R-b（P-T2a の分）2 回目 | 2026-12-16 | **REVISE**（必須 3、推奨 2、細部 1）。必須: 証跡の読み取りの欄の鍵が対象に無い。testnet の読み取りの本体を直接呼ぶと印の検査を通らない。合成モードの例外は設計が認めていない（合成モードでも受信の credential は facilitator に送られる）。全て反映（例外は外した） |
| R-b（P-T2a の分）3 回目 | 2026-12-17 | **APPROVE**（必須なし、推奨なし、細部 1）。変更の前後の読み取り結果を 248 通りで比べ、差なし |
| R-b（P-T2b の分）1 回目 | 2026-12-17 | **REVISE**（必須 3、推奨 4、細部 1）。必須: 設計が求める死活確認の口が無い。経路の一覧が内部の URL を返す。直接起動の拒否と起動が、設定を別々に読む。全て反映 |
| R-b（P-T2b の分）2 回目 | 2026-12-17 | **REVISE**（必須 1、推奨 2、細部 2）。必須: 束との照合が見るプロファイルと、部品を組むプロファイルが別。照合を 1 つの関数にまとめ、設定の読み取りと合成の両方が通る形に直した |
| R-b（P-T2b の分）3 回目 | 2026-12-17 | **APPROVE**（必須なし、推奨なし、細部 2）。細部の 1 つ（env の名前の拒否が、env を読む前であることを記録つきの Proxy で確かめる試験）は未対応。P-T9a で起動の入口の試験と一緒に足す |

| R-c（P-T3）1〜7 回目 | 2026-12-17 | 全て **REVISE**。必須の数は 7 → 6 → 4 → 4 → 2 → 1 → 1。主な必須: block がその取引を含むことの確かめ、receipt の log の番号の連続、`Upgraded` の log の出どころ、`finalized` と `latest` の矛盾、期限を過ぎた結果を捨てること、送る直前の要求そのものの検査（1 回目）。続きの起点を基準の block に結び付けること、同じ block の実装の読み取りの食い違いを X にしないこと、送金の log を承認との組と別に返すこと（2 回目）。3 回目の後で、決まりを 3 つ（block の事実の表、続きの起点、log が取引に属する条件）にまとめ、どの経路も通る形に作り直した。設定を作る時に写して固定すること（5 回目）。結果を返す直前に基準の block を番号で読み直すこと（6・7 回目）。全て反映 |
| R-c（P-T3）8 回目 | 2026-12-17 | **APPROVE WITH CHANGES**（必須なし、推奨 1、細部 2）。推奨（1 ミリ秒未満の期限の丸め）と細部（時刻の順の検査の単独の試験）は反映。reviewer は検査を 1 つずつ外す確かめを 56 通り行い、55 通りで試験が落ちた |
| R-d1（P-T4a）1〜4 回目 | 2026-12-17 | 全て **REVISE**。必須の数は 3 → 2 → 1 → 1。必須: 再起動の時に journal を確定させる前に控えを進めること、決まった名前の一時ファイルを上書きで開くこと、書く側が読む側の拒む形の行を書けること（1 回目）。大文字と小文字を区別しない所で控えが lock と同じファイルになること、有限でない数でメモリの記録と読み直した記録が食い違うこと（2 回目）。journal・控え・lock を、ほかの部品が掃除する場所の中に置けること（3 回目）。初期化の道具だけが、管理する場所の一覧を書かれたままの文字列から作っていたこと（4 回目）。全て反映 |
| R-d1（P-T4a）5 回目 | 2026-12-17 | **APPROVE**（必須なし、推奨なし、細部 1）。細部（説明の位置）は反映 |
| R-d2（P-T4b）1〜3 回目 | 2026-12-17 | 全て **REVISE**。必須の数は 9 → 2 → 1。必須: 行を書いた後で検査が落ちて journal が読めなくなること、検査した値と書く値が別物になりうること、注文の重複の扱いが追記と再生で違うこと、注文と束縛の食い違い、高さが同じで hash の違う block の証拠、2 つの注文が同じ log の位置を持てること、置き換わった取引への返金の保留が見えないこと、閉じた注文が発行の列に残ること、支払者の表記の揺れで束縛が空になること（1 回目）。探索で見た取引への保留が決済の後に見えないこと、取引と log の位置の組を持ち主の鍵にすると正しい載り直しを拒むこと（2 回目）。store の側の保留の問い合わせが元の鍵だけを見ること（3 回目）。全て反映 |
| R-d2（P-T4b）4 回目 | 2026-12-17 | **APPROVE**（必須なし、推奨なし、細部なし） |
| R-d3（P-T4c）1 回目 | 2026-12-17 | **REVISE**（必須 2、推奨 5、細部 3）。必須: 最後の守りが通った後に、呼ぶ側の処理が動ける隙間が 2 つある（守りの列をたどる処理の最後の一歩、鍵の関数の取り出し）。守りが落ちたことを名前で表すので、名前の無い守りは落ちても通ったと読まれる。全て反映 |
| R-d3（P-T4c）2 回目 | 2026-12-17 | **APPROVE WITH CHANGES**（必須なし、推奨 2、細部 1）。壊れた UTF-8 を拒むこと、守りの列を 1 回だけ読むこと、続きの判定で欄の集合を比べること。全て反映（どれも直し方まで示された小さい変更なので、もう 1 回のレビューには回していない） |
| R-e1（P-T5a）1〜2 回目 | 2026-12-17 | どちらも **REVISE**。必須の数は 3 → 1。必須: 外向きの口が途中の手順をばらばらに出していて、読み直さずに通す・別の authorization の証拠をこの注文の行にする・不完全な探索から「着いた」にする、の 3 通りができた（1 回目）。読み取りの部品の network と資産を、注文の条件と照らしていない（2 回目）。全て反映 |
| R-e1（P-T5a）3 回目 | 2026-12-17 | **APPROVE WITH CHANGES**（必須なし、推奨 1、細部なし）。推奨（読み取りの部品の示す値を、実行時にも差し替えられない形にする）は反映 |
| R-e2（P-T5b）1〜3 回目 | 2026-12-17 | 全て **REVISE**。必須の数は 3 → 2 → 2。通常の経路の順序と、発行してよい条件の 4 か所は、1 回目から正しいと判定された。必須は全て、前提の崩れを見た後の停止の記録: 停止の行が書けないと再起動で停止が消える、停止の行を書いている間に別の注文が署名まで進める、証拠の読み取りの部品の無い組み立てで束縛済みの注文が決済まで進む（1 回目）。崩れを見てから記録が確定するまでの間に落ちると何も残らない、一時ファイルの名前の重なりを「印が書けた」と報告する（2 回目）。決済の後の読み直しの最中に落ちた場合が守られていない、印も行も書けなかったのに注文の「不明」の行だけ書けると回復の跡が消える（3 回目）。全て反映 |
| R-e2（P-T5b）4 回目 | 2026-12-17 | **APPROVE WITH CHANGES**（必須なし、推奨 2、細部 1）。推奨（載り直しの行の書き込みの失敗を「確かめ直しが済んだ」と数えない、確かめ直しの対象の注文に行を書ける権利を呼び出しごとにする）は反映（どちらも直し方まで示された変更なので、もう 1 回のレビューには回していない） |
| R-e3（P-T5c）1〜4 回目 | 2026-12-17 | 全て **REVISE**。必須の数は 6 → 3 → 2 → 1。1 回目: 停止を解く道具が、設定と違う実装を確かめて解除できる。時計が戻ると新しい停止の印を前の解除の残りと取り違える。見届けの最中に落ちると止まらない注文の種類がある。確定していない block での状態の読み取りと、失敗した取り消しの取引を取り消しと数える。載り直した後も受領証が古い取引を指し、置き換えられた注文が「支払い済み」と見える。確定した注文の返金で束縛した支払者が抜ける。2 回目: 読み取りごとに別の確定 block を取る。同じ nonce の使用と取り消しの並びを 1 つに決める。決済の取引が消えた注文が成功と見え続ける。3 回目: 遅れたノードの答えで確定した決済を「消えた」と判断できる。取り消しが確定しても確かめ直しが終わらない。4 回目: 運用者の経路だけ、書き込みの失敗の後も先に進む。全て反映 |
| R-e4（P-T5d）1〜3 回目 | 2026-12-17 | 全て **REVISE**。必須の数は 4 → 3 → 1。1 回目: 別名でつながった注文の押さえが漏れる、1 回だけ使えるはずの証拠から封を何度も作れて中身も変えられる、控えの同期を待つ間に立った停止を見ずに署名を返す。もう 1 点（上流への承認に署名した注文が返金できる）は、私が依頼文に「署名したら上流に払ったとみなす」という定義を書き足したことから出た指摘で、オーナーの定義ではない。設計 §2.6 のとおり残し、証明を厳しくした（2 回目からは依頼文で訂正した）。2 回目: 呼び出し側が承認の期限を偽れる、返金の署名の後で 2 段先につながった注文が漏れる、封の判定を差し替えられる。3 回目: 外から渡した block の指定で、確定していない block の証拠を作れる。全て反映 |
| R-e4（P-T5d）4 回目 | 2026-12-17 | **APPROVE WITH CHANGES**（必須なし、推奨 1、細部 1）。推奨（block の指定が無い時ははっきり断る）と細部（取り決めの説明）は反映（直し方まで示された小さな変更なので、もう 1 回のレビューには回していない） |
| R-f（P-T6）1〜3 回目 | 2026-12-17 | 全て **REVISE**。必須の数は 5 → 2 → 1。1 回目: 期限を過ぎた chain の確かめの結果が発行に使われる、上流の読み直しに期限が無い、書き込みの列を待つ間に期限を過ぎた行を書ける、時刻の設定の無い mainnet の組み立てで時刻の確かめが全て外れる、応答の本文の同じ項目の重なりで成功と失敗が入れ替わる。2 回目: 起動時の確かめと停止を解く道具が期限の確かめを通らない、単調な時計を直接読む所が残る。3 回目: 起動時の確かめと停止を解く道具が、確かめ付きでない単調な時計を読む。全て反映 |
| R-f（P-T6）4 回目 | 2026-12-17 | **APPROVE WITH CHANGES**（必須なし、推奨 2、細部 1）。推奨（読み取りの部品だけが時計の戻りを見た時に運用者へ知らせる、流れの本体の知らせに見届けも止まると書き足す）は反映（直し方まで示された小さな変更なので、もう 1 回のレビューには回していない）。細部（範囲の外の testnet の決済の部品 4 か所の単調な時計）は今回の範囲に入れない |
| R-f（P-T7）1〜2 回目 | 2026-12-17 | 全て **REVISE**。必須の数は 3 → 1。1 回目: 設定の origin に query を書くと承認していない path まで通る、受取先だけを一覧から外しても未払いの注文が受付中に見える、照合と指紋が別々の一覧を使い得る。2 回目: 一覧のほかの値（受付の期間、価格、金額の上限）を注文を作る途中で変えると、注文の内容と指紋が食い違う。全て反映 |
| R-f（P-T7）3 回目 | 2026-12-17 | **APPROVE**（必須なし、推奨なし）。x402 と MPP の両方で、注文の内容と指紋を同じ写しから作っていると確認 |
| R-f（P-T8）1〜2 回目 | 2026-12-17 | 全て **REVISE**。必須の数は 1 → 1。1 回目: 記録の行を書く時と読み直す時に、1 件ごとの金額（上流の上限、手数料、入ってくる額）を確かめず、区分の合計だけを見ていた（上流 100,001・手数料 2,998 などが通った）。2 回目: 組み立ての後に呼び出し側の設定が書き換えられると、起動の時の確かめが新しい値で計算し直し、201 件目の予約が通った。全て反映 |
| R-f（P-T8）3 回目 | 2026-12-17 | **APPROVE WITH CHANGES**（必須なし）。推奨: 停止の解除の道具が上限を確かめずに読み直していた、設定の写しで `__proto__` の項目が消えた。全て反映 |
| R-f（P-T8）4 回目 | 2026-12-17 | **APPROVE**（必須なし、推奨なし）。細部: 組み立ての時に上限を 2 回計算している（定数なので害はない） |
| R-g（P-T9a）1〜5 回目 | 2026-12-17 | 全て **REVISE**。必須の数は 4 → 2 → 1 → 1 → 1。1 回目: 起動側が環境変数の値を見ずにネットワークの選択を見落とす、設定のファイルが読めない時に mainnet ではないと扱う（鍵を読みうる）、facilitator の本体を直接使うと別のネットワーク・103,001・`0.0.0.0` が通る、ブロックの新しさを最初にしか確かめない。2 回目: 同じ高さで hash の違う最新のブロックを受ける、確かめ直しの後に待ち受けまで間が空く、本体を直接作ると確かめなしで待ち受けられる、`router` の欄が空・null・配列でも通る。3 回目: 本体の浅い写しは登録を失うが mainnet の処理を持ったまま待ち受けられる。4 回目: 登録した testnet の本体に mainnet の処理を上書きできる。5 回目: 返した server を閉じた後に待ち受け直せる。全て反映 |
| R-g（P-T9a）6 回目 | 2026-12-17 | **APPROVE**（必須なし、推奨なし）。2 つのファイルが公開する関数を全て挙げ、確かめを通った 1 回限りの許可なしに mainnet の本体を待ち受けさせる道は残っていないと結論 |
| P-T9b 1〜9 回目 | 2026-12-17 | 全て **REVISE**。必須の数は 4 → 3 → 3 → 3 → 4 → 6 → 2 → 1 → 1。送信の口は閉じたままで、実際の送信と支出は 0（全て手元での再現）。主な指摘: 入金の履歴が記録の外の出金で消える、読み直しで使った枠が戻る、手数料の見積もりの欄の欠け、動いている facilitator が lock を取らない、決済済みの予約が出金を隠す、一度見た食い違いが消える、署名者の入れ替え、保留を外す記録の大きさ・向き・繰り返しの動き・保留の行の上限・外せなかった試み、遅れて届く残高の読み取り（動いている間・起動・停止中の道具・待つ上限の後）、負の幅、送信の直前の確かめの順。6 回目の後に、保留を外す道を無くし、食い違いを 1 度でも見たら署名者と journal を引退させる決まりに切り替えた（下の「決めたこと」）。全て反映 |
| P-T9b 10 回目 | 2026-12-17 | **APPROVE**（必須なし、推奨なし）。受け入れた限界の外に、入れた額より多く gas を使う道も、閉じた送信の口に不当に届く道も無いと結論 |
| P-T9c 1 回目 | 2026-12-18 | 最初の依頼は OpenAI の側でサイバーセキュリティの危険の可能性として止められ、結果が空だった。中身を変えずに、普通のコードの正しさのレビューとして頼み方を書き直して取り直した（記録 `impl-r-i-review-1b-*`）。**REVISE**、必須 4（引退の決まりの抜け、買い手の証拠の扱い、確定と正規の別の履歴、期限の無い待ち） |
| P-T9c 2〜13 回目 | 2026-12-18 | 全て **REVISE**。必須の数は 5 → 4 → 3 → 2 → 2 → 3 → 5 → 6 → 5 → 3 → 3 → 2。1 回目から最後まで、1 つの注文の 2 回目の送信、意図の行と控えの前の送信、入れた額を超える支出の道は見つからなかった。指摘の大半は、外から来る答えを確かめる前に使う箇所、答えどうしの辻褄（受領書・ログ・ブロック・nonce・費用）、ほかの取引による実行を確定とする経路、testnet の動きの変化。直し方を、場面ごとから決まりごとの 1 つの関数（`evidenceOf`、`bindReceipt`、観測の台帳、自分の取引の位置の台帳、復旧の「先に決めてから書く」）へ切り替えた。9 回目の後に、ほかの取引による実行を mainnet では確定にしない決まりにした（下の「決めたこと」）。13 回目の後に、1 つの証拠の提供者の答えどうしのさらなる辻褄（P）を実装しない範囲とし、自分のコードの誤り（L）だけを直すことにした |
| P-T9c 14〜18 回目 | 2026-12-18〜19 | L に絞った確かめ。全て **APPROVE WITH CHANGES**（testnet の動きの残りの違いと、本書の記録の書き方の不正確さ、各 1〜3 点。直して確かめた）。L の必須なし。3 つの中心の性質の道は無いと毎回明言。18 回目で、残るコードの誤りも testnet の意図しない違いも無く、新しい P の点も無いと結論。2026-12-19 にオーナーが P の 4 点を限界として受け入れ、コミット（`ad887e5`） |
| P-T10 1 回目 | 2026-12-19 | **REVISE**、必須 4（ほかの分岐の環境変数の 3 つを黙って捨てる、facilitator が無いと Router も立たない、RPC の事業者が別であることの記録の欄が無い、停止を解く手順が無い）、推奨 6 |
| P-T10 2 回目 | 2026-12-19 | **REVISE**、必須 2（公開の入口と facilitator の port の重なり、停止を解いた直後に落ちた時の手順）、推奨 2（既存の golden の比べ方、ほかの試験のソースの文字列の確かめ） |
| P-T10 3 回目 | 2026-12-19 | **APPROVE**（必須なし、推奨なし）。鍵の両向きの分離、token の分離、運用者の口が公開の入口から届かないこと、運用者の口を先に listen、本番の拒否、testnet と通常の生成が 10 月の実証の退役を除いて変わらないこと、手順書の返金がオーナーの方針どおりであることを確かめた |
| P-T11 1 回目 | 2026-12-19 | **REVISE**、必須 3（運用者の道具が印の無い journal を受ける、§8 の再起動の場合の試験の不足、試験の偽物の接続先が絞られていない）、推奨 3（戻らない断りでも立て直しが続く、停止と立て直しの競合、lock の試験と手順書） |
| P-T11 2 回目 | 2026-12-19 | **REVISE**、必須 2（戻らない断りの一覧の抜けと、一時的なものを戻らないとする誤り）、推奨 3。手書きの一覧を、facilitator の側の 1 つの漏れの無い分類に替えることにした（controller の判断） |
| P-T11 3〜4 回目 | 2026-12-19 | どちらも **REVISE**。3 回目: 読めない答えと確かに違う答えの混じり（起動の確かめ・手数料の形）、nonce の確かめの順、停止の途中の失敗。4 回目: journal の範囲の内の nonce の遅れ、記録した受領書の費用の欄の欠け。どれも理由を分けて直した |
| P-T11 5 回目 | 2026-12-19 | **APPROVE**（必須なし、推奨なし、nit 1: 運用者の案内の文が外の取引と決めつける。controller が直した）。controller が残した 3 点（形の壊れた答え、記録した受領書のログの違い、証明済みの取引より小さい nonce は戻らないのまま）を、使えるかどうかにだけ関わり、起動の拒否・引退・停止・支払いの安全は弱めないとして妥当とした |
| R-e3（P-T5c）5 回目 | 2026-12-17 | **APPROVE**（必須なし、推奨なし）。4 回目の直しで処理の組み立てが変わったため、確かめのために回した。確かめ直しの経路で `verifyFinalized` を飛ばしても安全、との判定 |

P-T1 で触ったファイル: 新規 `docs/mainnet-public-i1-records.md`、`src/core/mainnet-records.ts`、`src/shared/facilitator-profile.ts`、`tests/unit/mainnet-facilitator-profile.test.ts`、`tests/unit/mainnet-records.test.ts`（最後の 1 つはタスクの表に無い追加。記録の決まりの型の試験）。既存の試験の期待は変えていない。

P-T1 の後の全体の試験: 型は通る。5,674 件のうち 5,604 件が通り、落ちたのは 5 件。3 件は P-T0 で認めた `guarded-transport` の 3 件。残りの 2 件（`tests/unit/diagnostics-sink.test.ts` の event loop の遅れの上限、`tests/wire/sign-diagnostics-entry.test.ts` の期限の試験）は時間を測る試験で、単独で走らせると 2 ファイルの 51 件が全て通る（P-T1 の新しいファイルはまだどこからも呼ばれない）。**全体の実行でだけ落ちる時間の試験は、P-T0 の `handover-restart` と同じ扱い**: 単独で走らせて全て通ることを確かめ、名前を記録する。単独でも落ちるものは本物の失敗。

**訂正（P-T2a の時に分かったこと）**: `tests/wire/sign-diagnostics-entry.test.ts` の「送出の後に応答が止まる」の試験は、単独で走らせても、落ちる時と通る時がある（続けて走らせて、半分ほど落ちる回もあった）。2 回の実行の stderr を丸ごと比べる試験で、差は node の内部の stack の行（timer から呼ばれたか、microtask から呼ばれたか）だけ。この増分の変更とは関わらない（P-T1 の時点でも落ちている）。**この 1 件は「既知の、時間によるゆらぎ」として扱う**: 落ちた時は、差が stack の行だけであることを確かめて記録する。試験そのものの直しは、この増分の外。

P-T2a で触ったファイル: 新規 `src/deployment-constants.ts`、`src/config-mainnet.ts`、`tests/fixtures/mainnet-shape-config.ts`、`tests/unit/mainnet-config.test.ts`。変更 `src/shared/networks.ts`（と、買い手のパッケージの写し `packages/payer/src/vendor/networks.ts`。1 バイトも違わない写しを置く決まりのため。タスクの表に無い追加）、`src/config.ts`、`src/shared/eip3009.ts`、`tools/evm-testnets-e2e.ts`（型の欄の追加だけ）。

P-T2a で変えた既存の試験:

| 試験 | 変えたこと | 種類 |
|---|---|---|
| `tests/unit/network-table.test.ts` の「mainnet の最初の 1 経路」 | 本番の表で通る → `mixed networks` で拒む | 混ざった network を受ける試験 |
| `tests/unit/mainnet-first-route.test.ts` | 本番の読み取りが `mixed networks` で拒む。生成した形は生成の結果で確かめ、送信先の桁は表の資産で確かめる | 10 月の実証の試験 |
| `tests/unit/evm-testnets-table.test.ts` | 表の行の期待に `environment` を足す | 表の `environment` |
| `tests/unit/dynamic-config.test.ts`、`tests/unit/handover-config.test.ts` | 指紋の変化を確かめる入力の「別の network」を、mainnet の id から testnet の id に替えた（確かめる内容は同じ） | 指紋の fixture |
| `tests/fixtures/known-networks.ts` | 合成の network に `environment: "testnet"` | 表の `environment` |

P-T2a の後の全体の試験: 型は通る。5,802 件のうち 5,733 件が通り、落ちたのは 4 件（`guarded-transport` の 3 件と、上の「既知のゆらぎ」の 1 件）。mainnet の形の設定は、試験用の束でも、上流の一覧（P-T7）と上限（P-T8）の仮の拒否で止まる。

P-T2b で触ったファイル: `src/main.ts`、`src/core/orchestrator.ts`、`src/http/app.ts`、新規 `tests/unit/mainnet-compose.test.ts`。タスクの表に無い追加: `src/config-mainnet.ts`（principal の読み取り、束との照合の関数、内部の URL の env の拒否）、`src/config.ts`（principal の解析の export だけ）、`tests/fixtures/mainnet-shape-config.ts`。`src/core/budget.ts` と `tools/remote-mcp.ts` は触っていない（静的な予算を作らない分岐は core の側。MCP の口は P-T9a・P-T10）。既存の試験の期待は変えていない。

P-T2b で決めたこと:

- mainnet の形の HTTP の口は、署名を返す購入の入口・経路の一覧・死活確認（`GET /healthz`、応答は `{"status":"ok"}` だけ）。どれも認証の後ろ（Router は loopback だけで待ち、呼ぶのは手前の proxy と監視）。認証の無い要求は、どの道でも同じ 401。ほかの口（見積もり、購入、状態、秘匿、MCP、標準の x402 の入口）は無く、知らない道と同じ 404。
- 内部の URL（`ROUTER_CANONICAL_BASE_URL`）は mainnet の形では使わない。与えたら拒む。一覧の URL は公開の https の URL からだけ作る。
- 束との照合（`assertMainnetConfigMatchesConstants`）は、設定の読み取りと、部品を組む直前の両方が通る。部品は、照合を通ったプロファイルそのものからだけ組む。
- 拒否の順: 本番の束と直接起動の拒否は、秘密の env を読む前。上流の一覧と上限の仮の拒否は、行ごとの検査（token の長さなど）の後（値は結果に持たない）。

**後のタスクで閉じる項目**（R-b の指摘）:

- **P-T9a**: 配備で使う起動の入口（`tools/remote-router-process.ts`）は、直接起動の拒否（`startRouterDirect`）を通らない。`tools/rails-entry.ts` は、Router の設定の拒否より前に鍵を読み、送信の部品を組める。今は本番の束が mainnet を拒むので起動できないが、P-T9a で、設定の種別を鍵より先に見る形にする。process の env `SUBETHA_X402_OUTBOUND_NETWORK` も network を名指す（同じ入口の検査の対象）。
- **P-T10**: 手前の proxy の principal を配る。死活確認も認証の後ろなので、監視の側もこの値を持つ。

P-T2b の後の全体の試験: 型は通る。5,843 件のうち 5,774 件が通り、落ちたのは 4 件（`guarded-transport` の 3 件と、既知のゆらぎの `sign-diagnostics-entry` の 1 件）。途中の実行で `tests/wire/router-drain.test.ts` の 1 件が全体の実行でだけ落ちた（単独では 3 回とも通る。負荷のゆらぎ）。

P-T3 で触ったファイル: 新規 `src/ports/evidence.ts`、`src/adapters/chain/evm-evidence-reader.ts`、`tests/fixtures/chain-rpc.ts`、`tests/unit/mainnet-evidence-reader.test.ts`、`tests/unit/chain-rpc-fixture.test.ts`（最後の 1 つはタスクの表に無い追加。試験用の代役そのものの試験）。既存のファイルは触っていない。本物の RPC にはつないでいない。

P-T3 で決めたこと:

- **呼べるメソッド**は 7 つ（`eth_chainId`、`eth_getBlockByNumber`、`eth_getBlockByHash`、`eth_getTransactionReceipt`、`eth_call`、`eth_getLogs`、`eth_getStorageAt`）。送る直前の本文そのものを検査する。状態の読み取りは block の hash に固定したものだけ。`eth_call` の先は USDC と履歴の contract だけで、calldata は形と長さが決まったものだけ。再試行と batch はしない。
- **結果は 3 種**: 観測（`observed`）、まだ（`not_yet`。理由つき）、前提の崩れ（`assumption_broken`）。読めない・古い・食い違うは「まだ」で、「未使用」「無い」「前提の崩れ」にしない。検索の結果は手がかり（`hint`）で、観測にしない。
- **3 つの決まり**: (a) header は全て、操作ごとの block の事実の表を通る（hash と高さは互いに 1 対 1、親の hash も事実として登録、取引は 1 つの block にだけ載る、時刻は高さの順）。(b) 続きの起点は、読み取りの部品が出したものだけを受け、出した時の基準の block に結び付ける。(c) log が取引に属すると言えるのは、その block の header が、その位置にその取引を載せている時だけ。
- **結果を返す直前に、基準の block を番号で読み直す**（公開の 6 つの操作の全て）。残る隙間（読み直しの後）は、発行の直前の確かめ（D §2.2。P-T5a）が受ける。
- **実装の slot の値が壊れている時**は、同じ読み取りを 2 回行い、1 バイトも違わない時だけ前提の崩れとする（D の「壊れた値は X」を、一度の壊れた応答で配備が止まらない形に狭めた）。
- **祖先の確かめ**: 近い所は親の hash を辿り、遠い所は履歴の contract（EIP-2935）を鎖にする。1 回の操作で届かない所は、続きの起点を返して次の呼び出しで続ける（`finalized` の基準の時だけ）。
- **receipt の最初の log の番号**: 「block の最初の取引なら 0 から始まる」だけを確かめる（block の log の読み取りは USDC の分に絞っているので、後ろの取引の始まりの番号は決められない）。
- **RPC を信頼する点**（D §11 の範囲。コードに明記）: block の hash を header から計算し直さない、`finalized` の指定、検索の結果の黙った欠け、receipt の成否、`authorizationState` の値。提供者の選定（P-T13）で扱う。log の `removed` の欄が無い応答は形の崩れとして扱うので、提供者がこの欄を必ず返すことも P-T13 で確かめる。

全体の実行でだけ落ちた試験（P-T3 の間。どれも単独では通る。この増分で触っていない部品）: `tests/wire/multirail-compose.test.ts`、`tests/wire/entry-drain.test.ts`、`tests/unit/evm-facilitator.test.ts`、`tests/unit/diagnostics-sink.test.ts`。**単独でも時々落ちる試験**が 1 つ増えた: `tests/wire/mcp-ingress.test.ts` の「本文が期限までに届かない要求は 408 で切る」（単独で 9 回走らせて 2 回落ちた。時間を測る試験）。`sign-diagnostics-entry` と同じ扱い。

P-T4a で触ったファイル: 新規 `tools/journal-init.ts`、`tests/unit/mainnet-journal-init.test.ts`。変更 `src/core/journal.ts`。タスクの表に無い追加: `src/core/mainnet-records.ts`（パスの決まり）、`src/config-mainnet.ts`（控えのパスの env、管理する場所の一覧）、`src/core/orchestrator.ts`（journal を開く関数の型）、`src/main.ts`（mainnet の分岐だけ）、`src/core/quote-ledger.ts`（控えの場所の名前の定数、symlink を開かない指定）、`tools/outbound-unused.ts`、`tests/fixtures/mainnet-shape-config.ts`、`tests/unit/mainnet-compose.test.ts`（準備の関数だけ）、`tests/unit/handover-compose.test.ts` と `tests/unit/quote-ledger.test.ts`（試験の追加だけ）。`src/core/store.ts` は触っていない。既存の試験の期待は変えていない。

P-T4a で決めたこと:

- **mainnet の形の journal は、Router が作らない**。初期化の道具（`tools/journal-init.ts`）だけが、見出しの行と最初の控えを作る。値は、検査を通った設定から、Router と同じ 1 つの関数で作る。既にあるファイルは上書きしない。ディレクトリも作らない。
- **控えのパス**は env `ROUTER_JOURNAL_CHECKPOINT_PATH`（mainnet の形では必須、既定なし）。P-T10 がこの値を配り、初期化の道具を手順に入れる。
- **控えは、全ての行のたびに書く**（設計は「取り消せない動きの前に同期」。より厳しい側）。行を書いて確定させ、重ならない名前の一時ファイルに控えを書いて確定させ、名前を替え、ディレクトリを確定させてから、追記が完了する。控えの書き込みが失敗したら、その journal への追記は止まり、次の起動が「journal が先」として扱う。
- **起動の検査の順**: パスと管理する場所の重なり → journal が普通のファイルであること → lock → 作らずに開く → lock・journal・控えが別のファイルであること（実体で比べる）→ 空でないこと → 控えがあること → 見出し（正準の形、配備の id・種別・network・資産）→ 行（正準の形、`at` が ISO の時刻、有限でない数が無いこと）→ 控えとの照合。通ったら、journal とディレクトリを確定させてから、控えを進める。拒む時は何も書き換えない。書きかけの末尾は拒む。
- **mainnet の形の行は、検査を通った値を正準の形に直して書く**。書く側と読む側が同じ 1 つの関数を使う。メモリの記録は、書いた内容を読み直して作る。testnet の形の書き方は変えていない。
- **管理する場所の一覧**（`src/config-mainnet.ts`）: 署名の保管の場所と、注文の控えの場所。journal・控え・lock は、そのどれの中にも置けない。保管の場所と注文の控えの場所は、互いに重なれない。設定を読む時（文字列）、初期化と起動の時（実際の場所）に確かめる。mainnet の形の注文の控えの場所は、journal の実際の置き場所から作る。
- **初期化が途中で落ちると、控えだけが残る**ことがある。起動も再初期化も拒むので、運用者が確かめて手で消す（道具の表示が案内する）。古い一時ファイルは消さない（害は無い。Router を止めている間に運用者が消せる）。
- **控えより後ろの行**は、控えでは守られない（設計 §2.4 のとおり）。中身の検査は P-T4b。

**後のタスクで閉じる項目**（R-d1）:

- **P-T4b**: 印のある journal の中身の検査。store は `isMainnetJournal()` で見分ける。
- **P-T5c・P-T5d**: 読むだけの道具（`tools/refunds.ts` は見出しで止まる、`tools/subetha-exact-inspect.ts` と `tools/outbound-unused.ts` の単独の表示は見出しを飛ばす）を、見出しを知る形にする。`outbound-unused` の一括の表示は、印のある journal に「対応していない形式」を返す（P-T4a で対応）。
- **P-T6**: 控えの書き込みの失敗（`appendFailure()`）を「行は確定したかもしれない」として扱う。Router を通した落ち方の試験が要るなら、journal のファイル操作の差し替え口を足す。
- **P-T9a**: 診断の出力ファイルが、journal・控え・管理する場所と重ならないことを、起動の入口で確かめる（出力先は設定の外で決まる）。
- **運用者の責任として残る点**: 別のディレクトリからの hard link による別名は検出しない。起動時の注文の控えの読み取りは symlink をたどる（読むだけ）。

P-T4b で触ったファイル: `src/core/mainnet-records.ts`（行を当てはめる関数）、`src/core/store.ts`、`src/core/intent.ts`、新規 `tests/unit/mainnet-record-reducer.test.ts`。タスクの表に無い追加: `src/core/journal.ts`（中身の検査を控えの前に呼ぶ口、書く内容を先に作って後で書く口）、`src/main.ts`（mainnet の分岐が、検査つきの開き方を使う）。既存の試験の期待は変えていない。行を作る側はまだ無い（P-T4c・P-T5・P-T6）。

P-T4b で決めたこと:

- **行を当てはめる入口は 1 つ**。起動時の再生・読み込み・動いている間の追記の全てが、同じ関数（行の決まり、store の元からの検査、索引の更新）を通る。testnet の journal は元の経路だけを通る。
- **動いている間の追記の順**: 書く内容（正準の bytes）を 1 回だけ作る → その内容で状態の変化を試す（状態を控え、当て、結果を取り、元に戻す。途中で待たない）→ 通ったら、その bytes そのものを書く → 書けた後で、試した結果の状態に切り替える。通らない行は 1 バイトも書かない。行を書いた後で落ちる検査は無い。
- **起動時は、中身の検査を通る前に 1 行も書かない**（控えを進める前、中断した注文の行を書く前）。store は、自分で検査した journal だけを受ける。
- **設計との違い（D §2.4）**: 行の鎖が壊れた journal は、その注文だけを読めない扱いにするのではなく、**配備の全体の起動を拒む**。注文だけを切り離しても、予約の消費・返金の制限・別名・予算・停止が正しく保たれることを、今は示せないため。可用性は設計より悪い。設計書の文言を合わせるかは、オーナーに伺う。
- **新しい状態**が 2 つ: `source_acknowledged`（受け付けた。外から見える状態は `awaiting_payment`、再起動で `unknown`）と `closed`（閉じた。外から見える状態は `unknown`）。どちらも印のある journal だけ。
- **注文に関わった取引の一覧**（受け付けた取引、決済の取引、探索で見た取引、載り直しの後の取引）を注文ごとに残す。返金の保留の確かめは、この一覧を返す 1 つの関数だけを使う（発行の条件、待ちの列、store の問い合わせ、予約の結果が同じ答えになる）。
- **載った位置の持ち主**は、block の hash と log の位置の組で決める（今の載り方だけ。載り直しで外れた位置は手放す。元と同じ位置への復帰は、空いていれば通る）。取引の hash と log の位置の組は使わない（log の位置は block ごとの番号）。
- **block の高さと hash**: 高さが同じなら hash も同じ、高さが違えば hash も違う。行が持つ組の全てと、注文に記録済みの組に当てる。
- **閉じた注文**は、発行の列と閉じる作業の列から外れる。決済の見届けの列には残る（D §2.4）。再起動で 2 つ目の決着は書かない。
- **数**: block の番号・log の位置・確認の数は、10 進の文字列（先頭の 0・符号・空白・指数・小数点・16 進は拒む。uint256 まで）。束縛の行の時刻は 10 進の文字列で、2^53−1 までを検査つきで数に直す（超えたら拒む。丸めない）。
- **書き手が厳しい側に倒した点**（reviewer が 1 つずつ確かめ、設計と矛盾しないと判定）: 決着した注文への発行の側の行を拒む。受け付けの後の `source_failed` を拒む。`paid_undelivered` は決済の後・予約の前だけ。`finalized` は今の載り方で、外れていない時だけ。行の欄は閉じた集合で、知らない行と欄は拒む。

**後のタスクで閉じる項目**（R-d2）:

- **P-T4c**: authorization の持ち主の索引（今は、2 つの注文が同じ authorization を束縛できる。2 つ目の発行を止めているのは予約の鍵だけ）。`created` の欄に `outboundSigner` を足す時は、store の元からの `created` の解析も合わせる。
- **P-T5a**: 探索で見た取引の数の上限（今は 64。設計に定めが無い。上限を超える探索を「不完全」として記録できる形にするかを決める）。引き上げの理由の文字列の形（今は小文字の英数字と `_` で 64 文字まで。設計に符号の一覧が無い）。人の手を借りた置き換えの列（元の載り方への復帰を含む）を明記する。
- **P-T5b**: 続きの処理は、生きている試みの持ち主を求め、決着した注文の続きを拒む（記録の関数だけでは持ち主は決められない）。
- **P-T5d**: 支払いの鍵 1 つについての保留の問い合わせ（返金の計画とその重複の確かめ）を、注文に関わった取引の一覧に合わせる。返金の索引は別名の更新に追従していない。
- **P-T6**: 行を作る側は、store の待ちの列と発行の条件の口を使う。
- **P-T8**: 予算の区分の名前と上限の検査（今は量だけを確かめる）。

P-T4c で触ったファイル: `src/core/mainnet-records.ts`、`src/core/store.ts`、`src/core/handover.ts`、`src/core/handover-types.ts`、`src/ports/outbound.ts`、`src/adapters/outbound/x402-dynamic.ts`、新規 `tests/unit/mainnet-identity.test.ts`、`tests/unit/mainnet-signing-boundary.test.ts`。タスクの表に無い追加: `src/shared/eip3009.ts`（署名する文の組み立て・digest・credential の確かめを 1 か所に置く）、`src/ports/private-outbound.ts` と `src/adapters/outbound/x402-issue.ts`（最後の守りを渡すだけ）、新規 `tests/unit/mainnet-signing-helpers.ts`（試験用の行と、その場で作る試験用の鍵）、`tests/unit/mainnet-record-reducer.test.ts`（P-T4b で足した試験。新しい欄を持つ行に合わせた。下の 1 件は準備を書き直した）。

P-T4c で変えた試験（この増分で足した試験）: `tests/unit/mainnet-record-reducer.test.ts` の「consumed reservation survives replay」。元の準備は、2 つの注文を同じ authorization に結び付けていた（P-T4c が禁じた）。名前と確かめる内容は残し、準備を、手で組んだ行の列に書き直した。対照（1 つ目の予約が無ければ通る）を足した。sabotage（再生で予約の消費を無視）で落ちることを確かめ直した。

P-T4c で決めたこと:

- **authorization の持ち主**: 索引の鍵は `authKeyOf`（`eip3009|network|asset|from|nonce`）。書くのは、束縛の行を当てはめる時だけ。注文が失敗や終了になっても手放さない（新しい注文には新しい authorization が要る）。2 つ目の注文は、1 バイトも書かずに断る。印のある journal だけ。
- **発行の同一性**は `x402-auth|network|asset|from|nonce`。取引の hash を含まない（載り直しをまたいで、署名は高々 1 回）。
- **`created` の `outboundSigner`** は必須（小文字の 0x のアドレス、0 でない）。署名者は注文を作る時点で決まる。
- **`handover_authorization` の行**は、署名する文の全体（宛先、額、期間、nonce、domain）と `signingDigest` を持つ。当てはめる時に、記録した上流の条件との一致、署名者が `created` の署名者であること、digest を計算し直した値との一致を確かめる。`handover_issued` は同じ `signingDigest` を持つ。
- **署名する文の組み立てと digest は 1 か所**（`src/shared/eip3009.ts`）。記録・送信の adapter・発行の後の確かめが同じものを使う。
- **鍵を呼ぶ区間**: 鍵の関数と守りの列は、署名の部品を作る時（発行ごと）に手元へ写して固定する。署名する内容は、記録の待ちの前に作って固定する。記録の待ちの後は、期限 → 守りを順に呼ぶ → 鍵を呼ぶ、だけ。この間に待ちは無く、呼ぶ側の持ち物に触れない。守りは、はっきり `true` を返した時だけ通る。形の崩れた守り・空の列は断る（記録を書く前にも断る）。守りの列が渡されないのは testnet の経路で、元のまま。
- **store が出す守り**は 2 つ: その注文の記録があり、digest が同じで、発行の行がまだ無いこと。控えが、その記録の行まで同期していること。P-T5b・P-T6・P-T7 は、この列に足す。
- **発行の後の確かめ**（印のある journal だけ）: できた credential を 1 回だけ読み、厳しく解いて（符号化は 1 通り、欄は閉じた集合、記録した上流の条件と URL に一致、署名の形は 1 通り）、digest を計算し直し、署名者を復元して記録と照らす。合わなければ、何も保存せず、注文は「不明」になる（予約と authorization は消費されたまま。2 回目の署名には進まない）。
- **署名者の入れ替え**: 今の署名者と違う署名者の注文は、作る行と決済に進む行を、1 バイトも書かずに断る。今の署名者が未設定でも断る。再生は確かめない（前の署名者の注文は読め、返金の事実も残る）。

**後のタスクで閉じる項目**（R-d3）:

- **P-T5b**: 本番の組み立てで、今の署名者を store に伝える（今は伝えていない。伝えるまで、印のある journal では注文を作れない）。支払い前の注文を作る時に `outboundSigner` と証拠の印を書く。支払い前の注文の読み取りと指紋を、新しい欄に合わせる。署名者の入れ替えによる拒否を、journal の失敗と分けて返す。束縛の口（`bindMarkedCredential`）を、正準の形の行で、確かめと決済の前に呼ぶ。上流の条件と URL は、後で SDK に渡すものと 1 字も違わない形で `created` に記録する。発行の処理を、印のある本物の経路で通す試験（今は、testnet の仕組みに印のある journal と答えさせている）。
- **P-T5b・P-T6・P-T7**: 守りは、署名の部品を作る前に列に足す（後から足した守りは無視される）。
- **P-T5d**: 返金の読み取りを、小文字の資産と支払者、前の署名者の注文に合わせる。

P-T5a で触ったファイル: 新規 `src/core/mainnet-evidence.ts`、`tests/unit/mainnet-evidence-classify.test.ts`。タスクの表に無い追加: `src/core/mainnet-records.ts`（引き上げの理由の符号の一覧を置き、行を受ける側もその一覧だけを受ける）、`src/ports/evidence.ts` と `src/adapters/chain/evm-evidence-reader.ts`（読み取りの部品が、見ている network と資産を示す。読み取りの動きは変えていない）、`tests/unit/mainnet-record-reducer.test.ts`（下の期待の変更）。`src/core/handover.ts` は触っていない（購入の経路への組み込みは P-T5b）。

P-T5a で変えた試験（この増分で足した試験。`tests/unit/mainnet-record-reducer.test.ts`）: 引き上げの理由に一覧に無い符号 `late` を使っていた 3 か所を、一覧の符号 `search_not_found` に替えた（確かめる内容は同じ）。符号の形と長さを確かめていた試験は、「一覧の符号は全て通り、一覧に無い符号は拒む」に変えた。

P-T5a で決めたこと:

- **外向きの口**: 決済を確かめる操作（`confirmSettlement`）が、元の取引の読み取り → 探索（要る時）→ 判定 → 書く直前の読み直しを、全て中で行う。確定を確かめる操作（`verifyFinalized`）は別の操作・別の型で、深さを当てはめない。互いの結果は取り違えられない。途中の手順（1 回の読み取りの分類、判定、比較）は外から呼べない。
- **証拠は、確かめた注文の条件を中に固定して持つ**（配備の id、注文、network、資産、支払者、宛先、額、nonce、確認の数）。行の内容は、登録済みの証拠からだけ作れ、別の注文には使えない。
- **読み取りの部品の network と資産を、最初に注文の条件と照らす**。違えば、1 回も読まずに断る（組み立ての誤りとして例外にする。「まだ」「無い」「前提の崩れ」のどれにもしない）。
- **分類**（D §2.3）: X は読み取りが前提の崩れを返した時だけ。読み取りの「まだ」は全て d（理由を保つ）。a は、log の形の崩れ・取り消し・2 回以上の使用・成功でない receipt に一致する使用・状態が未使用のままの event・続く log が送金でない、または支払者・宛先・額が違う時。一致する使用が無ければ c。ほかは b。深さが足りない時は d。
- **探索**: 手がかりは、取引を読み直して分類し直す。結果の優先順は、X → 不完全 → a → d → b が無い → b が 2 つ以上 → b が 1 つ。X を見たら残りは読まない。不完全になるのは、読み取りが不完全と答えた時、範囲が足りない時、手がかりの形が崩れている・範囲の外・同じ位置で内容が違う時、候補が 16 件を超えた時（理由は両方とも残す）。不完全な探索から「着いた」には進めない。
- **書く直前の読み直し**: 取引・block の番号と hash・位置・receipt の log の全てが同じ時だけ通る。基準の block が最初より低ければ「まだ」。読めなければ「まだ」（食い違いにしない）。
- **証拠の有効な範囲**: 確かめた証拠は、直後に行を書く時だけ有効。溜めない・遅らせない。確かめと書き込みは注文ごとに直列にする（P-T5b）。最後の守りは、署名の直前の確かめ（P-T6）。
- **持ち越していた 2 点**: 探索で見た取引の数は、候補が 16 件を超えたら不完全として記録する（記録の側の上限 64 より小さい）。引き上げの理由は、符号の一覧（`ESCALATION_REASON_CODES`）だけ。
- **記録する確認の数**は、設定の値（観測した深さではない。記録の検査の「1 ≦ 確認の数 ≦ 深さ」と合う）。
- **前提の崩れの行**: 原因と観測した値が食い違う報告は、記録が受ける形（`implementation_malformed`）で書き、元の値は結果に残す。形が崩れていて書けない時も、注文は止める。

**後のタスクで閉じる項目**（R-e1）:

- **P-T5b**: `confirmSettlement` → 行の書き込みを、注文ごとに直列に行う。証拠を溜めない。「まだ」の結果はもう一度呼ぶ。観測の予算を使い切ったら、探索を先に行う指定で呼ぶ。前提の崩れの行が書けない場合も、発行を止める。
- **P-T5c**: 引き上げる前に、D §2.4 の前提（確定の状態）を確かめる。**人の手で示された取引が、最新の block から辿れないほど古い時の回復は、今の記録の決まりでは通らない**（確定の確かめは通るが、外れた状態の注文には、確定の行をどちらの形でも書けない）。その注文は引き上げたままで、発行には進まない。P-T5c で決まりを決める。
- **P-T6**: 署名の直前の守りは、行から計算する発行の条件に頼る。

P-T5b で触ったファイル: `src/core/handover.ts`、`src/core/store.ts`、新規 `tests/unit/mainnet-accept-issue.test.ts`。タスクの表に無い追加: `src/core/handover-types.ts`（証拠の依存、結果の型）、`src/main.ts`（証拠の読み取りの受け渡し、起動時の検査、今の署名者を store に伝える、起動時の確かめ直しの呼び出し）、`src/core/journal.ts` と `src/core/mainnet-records.ts`（停止の印、停止の記録が欠けた journal の検査）、`src/core/intent.ts`（再起動で閉じる状態から `source_acknowledged` を外す）、`tests/unit/mainnet-record-reducer.test.ts`（下の期待の変更）。本物の RPC の接続は、どこにも作っていない（P-T13）。

P-T5b で変えた試験（この増分で足した試験。`tests/unit/mainnet-record-reducer.test.ts` の「再起動: 各境…」）: 受け付けの行で終わる注文は、再起動の後も `source_acknowledged` のまま（前は `unknown`）。最後の行が `source_acknowledged`・`source_settled`・`handover_issuance_reserved`・`handover_authorization`・`handover_issued` の時、再起動の後に回復中の止めが立つ。

P-T5b で決めたこと:

- **1 つの注文の流れ**（注文ごとに直列）: 注文を作る（止まっている時・今の署名者が無い時は断る）→ `created`（証拠の印、`outboundSigner`、上流の条件と URL）→ `source_credential_bound`（verify の前）→ `source_pending` → 予算の予約 → settle → 成功の応答（`settled` と、小文字の 32 byte の hash）の時だけ `source_acknowledged` → 証拠の確かめ（`confirmSettlement`）→ すぐに `source_settled rv:3` → 発行の予約 → `handover_authorization` → 鍵の呼び出し → できた credential の確かめ → 保管 → `handover_issued`。
- **発行してよい条件の 4 か所**: `source_settled` を書く時、予約を書く時、署名の前の記録を書く時（ここまでは、行を当てはめる関数の中）、鍵を呼ぶ直前（store の守り `authorization_recorded` に足した。鍵の呼び出しと同じ区間で、行から計算し直す）。
- **facilitator の成功だけでは進まない**: 証拠が確かめられなければ、予約も鍵の呼び出しも 0 回。成功でない応答は全て `unknown`（応答の表の全体は P-T6。明示の拒否は、今は `source_failed` のまま）。
- **確かめを待つ間**: 「まだ」は、間を置いて最初から確かめ直す。予算から探索の取り分を引いた時間を過ぎたら、探索を先に行う。期限か回数の上限で `unknown`。
- **持ち主**: 束縛の口が「束縛した」と答えた要求が、その試みの持ち主。同じ credential の出し直しには、状態だけを返す。束縛済みの注文の続きは、mainnet の形では行わない。
- **前提の崩れを見た時**（設計に無い追加。レビューで決めた）: (1) 待ちを挟まずに「止め」を立てる（下ろさない）。(2) **停止の印**を書く（控えの名前に `.halted` を付けたファイル。1 行で、版・配備の id・時刻・原因の符号。Router は消さない）。(3) `deployment_halted` の行を書く。(4) その注文の `unknown` の行を書く。印があれば、起動も初期化も拒む。印も行も書けなかった時は、その注文について何も書かない（受け付けの行が跡として残る）。「前提の崩れによる不明」の行があるのに停止が効いていない journal は、起動を拒む（`halt_unrecorded`）。
- **回復中の止め**（設計に無い追加。新しい行の種類は無い）: 再起動の時、(a) 受け付けの行で終わっている注文と、(b) 決済の行があり確定の行が無い注文を、確かめ直しの対象にする。全ての対象を 1 回ずつ確かめ直し終えるまで、配備の全体で発行・決済・新しい注文を止める（理由は `recovery_pending`）。(a) は、着いていれば `source_settled` と `paid_undelivered`（発行はしない）、はっきり無い・食い違いなら `unknown`、読めなければ何も書かず止めたまま。(b) は、載り方の読み直しが済めば終わり（書き込みの失敗は済んだことにしない）。対象の注文には、確かめ直しの操作だけが行を書ける（呼び出しごとの権利）。起動時に 1 回呼ぶ。続けて回すのは P-T5c。
- **設計との違い（D §2.4 の再起動の表）**: 受け付けただけの注文を、再起動で `unknown` にしない（上のとおり、受け付けのまま残して確かめ直す）。設計書と記録の文書を合わせるかは、オーナーに伺う。
- **証拠の読み取りの部品の無い組み立て**: 印のある journal では、注文を作る口と購入の口が、行を書く前・外を呼ぶ前に断る（部品の中で断る）。
- **残る限界**（コードに明記）: 印も行も書けない時、止めは動いている間だけ。落ちてから確かめ直すまでの間に実装が差し替えられて戻された場合は、読み取りの部品が見る範囲（起動時の先頭・観測の基準・載った block とその親での slot の値、載った block の `Upgraded` の log）でしか分からない。

**後のタスクで閉じる項目**（R-e2）:

- **P-T5c**: 確かめ直しを続けて回す（今は起動時の 1 回。読めないままだと止まったまま）。確定の行を書く（書くまでは、(b) に決済の済んだ全ての注文が入る）。**停止を解く運用者の道具**: Router を止め、journal の lock を取り、印がこの配備のものであることを確かめ、確定した block で実装を確かめ、停止の行が無ければ書き、解除の行を書いて控えを同期し、最後に印を消す（印がある間は開けないので、道具だけの開き方が要る）。`halt_unrecorded` の解除も同じ道具。確かめ直しの対象の注文を、確かめ直さずに閉じない。束縛だけ・受け付けただけ・`unknown` の注文の見届け。
- **P-T5d**: 条件で止まった予約は `paid_undelivered` で終わる（理由は `source_evidence_assumption`・`handover_issuance_blocked`・`source_confirmed_after_restart`）。返金の対象の確かめ。
- **P-T6**: settle の応答の表（今は成功の形だけを見る継ぎ目）。遅れて届いた成功の読み取りを捨てる。探索を先に行う指定の中の、段ごとの期限。
- **P-T13**: 本物の RPC の接続と読み取りの部品を、組み立てに渡す。

P-T5c で触ったファイル: `src/core/mainnet-records.ts`、`src/core/store.ts`、`src/core/handover.ts`、`src/http/handover-entry.ts`、`src/http/refund-operator.ts`、`tools/refunds.ts`、新規 `tests/unit/mainnet-reconcile.test.ts`・`tests/unit/mainnet-disclosure.test.ts`。タスクの表に無い追加: `src/core/mainnet-evidence.ts`（確定の見届けの操作、置き換えの確かめ）、`src/core/handover-types.ts`、`src/main.ts`（見届けの回の開始、運用者の口、読み取りの部品の実装の照合）、`src/core/journal.ts`（停止を解く関数と、道具だけの開き方）、新規 `tools/halt-release.ts`、`src/ports/evidence.ts` と `src/adapters/chain/evm-evidence-reader.ts`（承認済みの実装を部品の示す値に足す、読み取りを block に固定する指定、その高さの block を読む操作）、`src/core/refund-eligibility.ts`（返金の署名の宛先の検査）、`tools/subetha-exact-inspect.ts`（mainnet の journal を断る）。本物の RPC の接続は、どこにも作っていない（P-T13）。書き手は、Fable の利用の上限で 1 度止まったため（変更は残っていなかった）、Opus で最初からやり直した（金銭と安全の中核を Fable で書く方針から外れた。レビューは同じ条件）。

P-T5c で変えた試験（全てこの増分で足した試験）: 再起動の後に回復中の止めが立つのは、束縛の行から（前は受け付けの行から）。受け付けの後に落ちた注文は、載らなかった取引 T を無視できる条件の下で `paid_finalized` になる。決済の取引が消え、探索が完全で何も見つからない注文は、深さが足りるまで待ち、その後に置き換えられたと記録する。停止を解く道具をもう一度走らせると、停止と解除の行がもう 1 組増えることがある。返金の競り合いでは、2 つのうち 1 つだけが通る。読み取りの部品の示す値に、承認済みの実装が加わった。ほかは、新しく足した手助けの関数への置き換え。

P-T5c で決めたこと:

- **確定の見届け**（`witnessReconciliation`）: 確定した block F を 1 回だけ決め、全ての読み取りを F に固定する。F が `validBefore` より前なら「まだ期限前」。状態が未使用なら `unused_after_expiry`。手がかりと探索で見た全ての取引を集めてから決める。順は、前提の崩れ → 停止、不完全・読めない・F と違う答え → 待つ、成功した使用と取り消しの合計が 2 つ以上 → 引き上げ（`evidence_conflict`）、使用が 1 つ → 確定、取り消しが 1 つ → 取り消し済み、無い → 引き上げ（`search_not_found`）。見る取引は合計 32 件まで。
- **載らなかった取引 T**: 受領証の無い T は、同じ F で、承認が使用済み、探索が完全、成功した使用か取り消しがちょうど 1 つ、の 3 つが揃えば、無視してその 1 つで決める（EIP-3009 の nonce は 1 回しか使えないため）。探索が T を event として挙げている時は待つ。
- **置き換えの記録**（`confirmDisplacement`）: 1 つの固定した確定 block A で、A が載った block から確認の数以上先、その高さの block の hash が記録と違う、探す範囲がその高さを含み探索が完全、T の受領証が無いという答えが A での答え、の 4 つが揃った時だけ `source_displaced` を書く。ほかは待つ（行を書かない）。
- **確かめ直しの対象**: (a) 決済の確かめ、(b) 載り方、(c) 見届け（束縛の行があり、確定の行が無い注文）を、1 つの関数で出す。(c) は、この起動で 1 回の見届けが前提の崩れでも「待つ」でもない結果で済めば終わる。(b) の確かめ直しで決まらない時は、同じ操作の中で確定の見届けに進み、結果の行か引き上げの行が書ければ終わる。行が書けなかった時は、どの経路でもそこで止まる（1 か所）。
- **見届けの回**: 回ごとに注文 16 件まで、1 件ずつ。1 件の注文の時間の上限は 1 つ（確かめ直しと見届けで共有）。「待つ」は間を指数的に延ばす。確かめ直しは、通常の見届けがある時は回の半分まで。始める注文の位置を回ごとにずらす。chain を待つ間は store の列を持たない。停止の間も読み取りだけの見届けは続ける（確かめ直しは止まる）。閉じる時は、走っている回を待つ。
- **閉じる**: 決済の結果と注文の終了は別。発行しない結果なら `reconciled_without_settlement`。`created` のまま受付の期限と offer の期限を過ぎたら `expired_unsettled`。予約の後と、受け付けの後は閉じない。
- **古い取引での回復**（R-e1 からの持ち越し）: 置き換えられた注文は、確定したどの取引でも確定の行を書ける。参照は移るが、置き換えられたままで発行はしない（買い手には「未解決」）。置き換えられていない注文は、同じ取引でだけ確定する。
- **`paid_finalized`**: 決済の行の無い注文だけ。決済と発行を止める。返金の対象は 1 か所で 1 回だけ作り、宛先は束縛した支払者。mainnet では、運用者が示す支払者を、計画でも署名でも断る。
- **停止を解く道具**（`tools/halt-release.ts`）: 設定を Router と同じ読み込みで確かめる → 読み取りの部品の承認済みの実装が設定と同じか（違えば読む前に断る）→ lock → 印がこの配備のものか → 行を読み直す → 確定した block で実装を確かめる → 印があれば必ず停止と解除の行を 1 組書く（停止の原因と block は運用者が示す）→ 行と控えを同期 → 最後に印を消してディレクトリを同期。どこで落ちても「印が消えて解除の行が確定していない」状態にはならず、もう一度走らせれば終わる（行がもう 1 組増えることがある）。Router の組み立ては、印がある間は今までどおり開けない。確かめられない範囲: 崩れを見てから確定した block までの間に、実装が差し替えられて戻されたかどうか（`Upgraded` の log をその範囲で探していない）。
- **運用者の解決の口**: `POST /operator/handover/reconcile` とコマンド `refunds reconcile`。取引の hash の形を確かめ、同じ見届けを通し、確定した block で確かめてから書く。答えは決まった語だけで、記録に hash は残さない。行が書けなかった時は `journal_failed`（409）を返し、引き上げは行が書けた時だけ `escalated` と答える。
- **買い手への見え方**: 公開の状態と受領証は、今の記録から 1 つの関数で出す。受領証の取引は今の参照。「支払い済み」の類は、決済と言ってよい時だけ（ほかは `unknown`）。全ての状態について、秘密・URL・署名が出ないことを試験で確かめる。束縛だけで引き上げた注文は「決済されていない」のまま（記録の決まり §6 が「未解決」を決済の行がある時に限るため）。
- **読み取り専用の道具**: `tools/refunds.ts` は先頭行を確かめて読み飛ばす。`tools/subetha-exact-inspect.ts` は mainnet の journal を断る。

**後のタスクで閉じる項目**（R-e3）:

- **P-T5d**: `paid_finalized` の返金の対象の確かめ（rv:3 の扱い）と、返金の実行の chain の読み取り。
- **P-T6**: 期限の確かめに使う時刻（壁の時計か chain の時刻か）。
- **P-T9a / P-T10**: 設定の生成に、見届けの設定（`mainnetEvidence.witness`）を加える。停止を解く道具と運用者の口の手順書。
- **P-T13**: 停止を解く道具と運用者の解決の口に、本物の読み取りの部品を渡す（今は渡されなければ断る）。
- **文書**: 設計書と記録の文書に、`halt_unrecorded`・`recovery_owned`・回復中の止め・停止の印・`journal_failed` を書き足す（オーナーの了承の後）。

P-T11 で触ったファイル: `tools/remote-mcp.ts`（見守り・試験の入口・停止の順）、`tools/evm-facilitator-mainnet.ts`（運用者の道具のコマンドの入口）、新規 `tests/fixtures/mainnet-shape-host.ts`、新規 `tests/wire/mainnet-recovery-only.test.ts`、`docs/mainnet-self-facilitator-runbook.md`。タスクの表に無い追加: `tools/rails-entry.ts`（試験の表を渡す引数）、`tests/fixtures/chain-rpc.ts`（chain の id と token の差し替え。既定は同じ）、新規 `tests/fixtures/mainnet-shape-router-process.ts`・`mainnet-shape-facilitator-process.ts`（84532 の子と facilitator の偽物）、新規 `tests/unit/evm-facilitator-mainnet-cli.test.ts`・`mainnet-facilitator-supervisor.test.ts`・`mainnet-shape-fixture-transport.test.ts`。表に挙げた `src/main.ts` は触っていない。書き手は Opus。
R-j の 2 回目の直し（全て試験を先に書いた）: 立て直すかの判断を、入口の手書きの一覧から facilitator の側の 1 つの分類に移した（新規 `tools/evm-facilitator-startup-reasons.ts`: 2 つのモジュールの起動の断りの理由の union と `Record<理由, "permanent" | "transient">`、恒久の理由ごとの運用者の作業の文。新規 `tests/unit/evm-facilitator-startup-reasons.test.ts` がソースの `StartupError`・`orStartupError` を独立に数え上げて鍵と比べる）。一時の理由は 5 秒から倍にして 5 分で頭打ち、試みごとに理由の語だけの 1 行。混ざっていた 2 つの理由を `tools/evm-facilitator.ts` の起動の復旧の raise の所で分けた: 記録した receipt が今は見えない → `receipt_missing`（一時）、receipt の無い取引の後の nonce の進み（最初の観測と保留の上限）→ `signer_nonce_unreceipted`（一時）。確かめた食い違い（見えて記録と違う receipt、自分の署名者の別の取引、最後の確かめの nonce の食い違い）は `receipt_changed`・`signer_nonce_unexplained` のまま（恒久）。退役・保留の決め方は変えていない（起動しないことは同じで、語だけが変わる）。**既存の試験の期待を変えた**: `tests/unit/evm-facilitator-mainnet-recovery.test.ts` の 7 か所（receipt の無い nonce の進み 6 か所 → `signer_nonce_unreceipted`、「receipt が消えた」1 か所 → `receipt_missing`。理由: 上の分け方の通り、次の観測で変わり得る場合を一時の理由にするため）。止める途中に facilitator が自分で落ちたら drain を失敗にした（`drain: timeout`）。4 つの再起動の条件で返金の運用者の口を確かめ、背景の見届けだけで残った注文が `paid_finalized` になる場合を足した（試験だけ見届けの間隔を短くする env `MAINNET_SHAPE_TEST_WITNESS_INTERVAL_MS`）。偽物の facilitator に verify の遅れ（`verifyDelayMs`）を足した。testnet への影響は無い: 起動の復旧（`recoverAtStart`）は mainnet の枠・印・送る口がある時だけ走る（`tools/evm-facilitator.ts` の呼び出しの条件）ので、testnet は新しい理由の語に届かない（2 回目の報告の「testnet の文言が変わる」は誤り）。
R-j の 3 回目の直し（試験を先に書き、それぞれ mutation で確かめた）: 「読めない・形の違う答え」と「読めて確かめた違い」が同じ理由だった所を raise の所で分けた: `tools/evm-facilitator-mainnet.ts` の起動の確かめの実装・proxy・domain の形の違う答え → 一時の `preflight_rpc_unavailable`（chain id の形の違いと同じ）、手数料の形の読み取りの失敗・形の違い → 新しい一時の `l1_fee_form_unavailable`。読めて違う時は `preflight_implementation`・`preflight_proxy`・`preflight_domain`・`l1_fee_form_unverified` のまま（恒久）。ほかの恒久の理由を同じ目で見直した: 頭の古さ・載り直しは既に一時、`signer_not_fresh`・`initial_funding_mismatch`・`preflight_chain_id` は形を確かめた後の値の違い、journal・控えの理由はファイルの中身、`recovery_inconsistent` は読めない時を `recovery_unavailable` に分けてある、`receipt_changed` は 2 回目で分けた。分けたのは上の 4 つだけ。起動の復旧の最初の nonce の観測で、journal の次の nonce を越えた進みと pending < latest は receipt が無くても恒久の `signer_nonce_unexplained`（最後の確かめと同じ）にし、その内側だけを一時の `signer_nonce_unreceipted` にした。2 回目に変えた `tests/unit/evm-facilitator-mainnet-recovery.test.ts` の「chain の nonce が journal の次の nonce を越えていれば」の期待は `signer_nonce_unexplained` に戻した（ほかの 6 か所はそのまま）。**既存の試験の期待を変えた**: `tests/unit/evm-facilitator-mainnet-gas.test.ts` の起動時の手数料の形の 2 つ（`isJovian` の失敗・`operatorFeeScalar` の `0x`）を `l1_fee_form_unavailable` に（理由: 読めない答えを一時の理由に分けるため）。止める途中に起動中の立て直しが listen の前に落ちた時も drain を失敗にした。
R-j の 4 回目の直し（試験を先に書き、それぞれ mutation で確かめた）: 起動の復旧の nonce の観測で、journal の上限の内の pending < latest（最初の観測と最後の確かめの両方）は遅れた provider の観測として新しい一時の `signer_nonce_lagging`（起動しないことは同じ。上限を越えた進みは恒久の `signer_nonce_unexplained` のまま、上限の検査が先）。記録した結果の receipt の費用の証拠が欠けた・読めない形（L1 の欄が無い・数でない、数量の欄の形の違い）は新しい一時の `receipt_incomplete`。読めて違う値（実費・L1 の分の予約超過・結果・block・log）は `receipt_changed` のまま。**既存の試験の期待を変えた**: `tests/unit/evm-facilitator-mainnet-recovery.test.ts` の「latest = 1・pending = 0」（`signer_nonce_unexplained` → `signer_nonce_lagging`。続けて (1, 1) で起動することを足した）と、3 回目に足した「最初の観測で pending < latest」（同じ変更。上限を越えた時の恒久の場合を別の試験に足した）。理由: 2 つの読み取りは別々で、遅れた provider は次の観測で揃い得るため。見直しの結果（変えていない、運用者の判断に残す）: (a) `recovery_inconsistent` には、形の違う答え（読み取りの口の `inconsistent`、未解決の意図の receipt の数量の形の違い `*_shape`、`evidence_*`）からの道がある（Codex 9 (b) で「欄があって形が違う＝食い違い」と決めたもの）。(b) 記録した結果の receipt の `evidence_*`（log の形など）は `receipt_changed` に入る。(c) 載ったと証明した自分の取引より chain の nonce が低い（`provenNonce`）・保留の無い時に次の nonce より低いは、遅れた provider でも起こり得るが `signer_nonce_unexplained` のまま（後者には運用者が送っていない鍵を解いた後の確かな場合も含まれる）。**試験を先に書く決まりを 1 回目に崩した**: `tools/remote-mcp.ts` の見守りとコマンドの入口は試験より先に書き、名前のある 2 つの sabotage と検査を外して落ちることで確かめた。R-j の 1 回目の直し（6 項目）は全て試験を先に書いた。84532 の通しの facilitator は偽物（本物の mainnet の facilitator の入口は束の network を 8453 に固定し、84532 を拒む。上限を使い切った・nonce が止まった時の答えは、本物の答えに合わせた）。

P-T10 で触ったファイル: `tools/remote-mcp.ts`、`tools/remote-mcp-config.ts`、`tools/rails-entry.ts`、`src/mcp/ingress.ts`、`src/mcp/x402-proxy.ts`、新規 `tests/fixtures/config-golden/mainnet-public.json`、新規 `tests/unit/mainnet-entry-config.test.ts`。タスクの表に無い追加: 新規 `src/shared/handover-entry-name.ts`（入口の名前の文法）、`src/config.ts`・`src/config-mainnet.ts`（拒む環境変数の名前の 1 つの源）、`src/http/handover-entry.ts`、`src/shared/self-facilitator.ts`、`src/shared/diagnostics.ts`（`upstream_not_approved` を符号の一覧に）、`docs/mainnet-public-i1-records.md`（§9、P-T9c の欄の追加）、新規 `docs/mainnet-self-facilitator-runbook.md`（運用の手順書）。表に挙げた `src/main.ts` と `src/http/app.ts` は触っていない（運用者の口を先に listen する順は既にあった）。書き手は Opus。既存の試験の期待を変えたのは、表に挙げた 3 つ（10 月の実証の退役）だけ。`config-golden.test.ts` には、既存の 3 つの設定の 1 バイト単位の比べを足した（期待の値は変えていない）。

P-T10 で決めたこと:

- **起動の分岐**: `SUBETHA_MAINNET_PUBLIC=1` は専用の計画（`mainnetPublicPlanOf`）を作る。拒むもの: 本番の束、loopback 以外の bind、Router の mainnet の読み込みが拒む全ての環境変数（`src/config-mainnet.ts` の 1 つの一覧から）、鍵の共有と重なり、token の共有、送信と証拠の同じ RPC の host、入口・運用者・facilitator の port の重なり、出力先の重なり（ファイルとディレクトリの重なりを含む）、入口 `usdc-mpp`。
- **facilitator が使えない時も Router は立つ**: gas の鍵か送信の RPC が無い時は、Router だけの計画を作り、facilitator を `gas_key_missing`・`send_rpc_missing` と印す。食い違う値は引き続き拒む。子の起動と見守りは P-T11。
- **設計からの違い**: gas の上限は環境変数ではなく束から取る。証人の設定は設定の型ではなく子の環境変数（`SUBETHA_MAINNET_WITNESS`）で渡す。facilitator の環境変数の名前を 4 つ足した。`upstream_not_approved` は文書だけでなくコードの符号の一覧に足した。
- **10 月の実証の構成の生成と起動の分岐を退役**: その指定は「退役した」として拒む。
- **手順書**: 配備の記録に、送信と証拠の RPC の事業者が別であることの欄（オーナーが請求の口座と会社の記録で確かめる。host の名前が違うだけでは足りない）。停止を解く手順（解いた直後に落ちた時の手順を含む）。返金は「上流に払っていない場合だけ手作業で返す」。使われずに期限が切れた承認はオーナーの判断待ちで、運用者は返さない。

**後のタスクで閉じる項目**（P-T10）:

- **P-T11**: facilitator の子の起動と見守り。運用者の道具（`resolve`・`raise-cap`）のコマンドの入口。
- **P-T13**: 停止を解く道具は、証拠の読み取りがつながるまで拒む。`remote-router-process.ts` は mainnet を拒んだまま。
- **未実施**: `readRefundOutbound` の再利用（小さく使える箇所が無かった。手順書に未実施として残した）。

P-T9c で触ったファイル: `tools/evm-facilitator.ts`、`tools/evm-facilitator-mainnet.ts`、新規 `tests/unit/evm-facilitator-mainnet-send.test.ts`・`tests/unit/evm-facilitator-mainnet-recovery.test.ts`。タスクの表に無い追加: 新規 `tests/fixtures/mainnet-send.ts`（合成の chain と送信の偽物）、`tests/fixtures/chain-rpc.ts`・`tests/fixtures/mainnet-gas-oracle.ts`（ブロックの答えの欄と nonce の答えの追加）、`tests/unit/evm-facilitator-mainnet-frame.test.ts`・`evm-facilitator-mainnet-gas.test.ts`（材料の欄の追加と、ほかの取引による実行の期待の変更）、`tests/unit/evm-facilitator.test.ts`（testnet の動きを固定する試験）、`src/shared/payment-reasons.ts`（行の番号の固定だけ）。書き手は Opus。試験を先に書く決まりを、一部の直しで崩した（その都度、検査を外して落ちることで確かめた）。7 回目と 8 回目の直しで、mainnet 用の確かめが testnet の経路に効いて 5 件の既存の試験を落とした。全体の試験で見つけて戻した。

P-T9c で変えた試験: testnet の facilitator の試験の期待は変えていない（足したのは、以前の動きを固定する試験だけ）。この増分の mainnet の試験では、ほかの取引による実行の扱いを変えたため、以前は 200 だった 5 件ほどが 500 に、細かい証拠の表（16 件ほど）を削った。材料には、受領書の `type`・`cumulativeGasUsed`・`transactionIndex`・`to`・ログの番号、ブロックの `parentHash`・時刻、意図の `intrinsicGas` を足した。

P-T9c で決めたこと:

- **送る順**: nonce の一致（journal の次・chain の latest・pending）→ 手元で署名し、大きさ 400〜460、値 0、access list なし、署名者の復元、hash を手元で計算 → 意図の行（nonce・hash・gas の上限・手数料・予約・`intrinsicGas`）を同期 → 控えを同期（期限の手前まで）→ 準備・手数料・L1・残高・累計をその場で読み直す → 待ちを挟まない最後の確かめ（`ready()` を先に呼び、その後で時刻・閉じた状態・署名者・期限・新しさ）→ 1 回だけ送る → 答えが手元の hash と同じ時だけ `submitted` → 控え → receipt を待つ → 結び付ける → 結果の行 → 控え。署名した生の取引は保存もログも出さない。
- **送信は 1 回だけ**: 送り直しも置き換えもしない。答えが無い・違う時は注文を止める（500）。遅れて届いた答えも記録し、drain で数え、待つ間は lock を外さない。再起動の後は送らずに復旧だけ。運用者の解決の後も送らず、その nonce を再び使わない。
- **期限**: 意図・中止・結果・保留の書き込みと receipt の待ちを、facilitator の期限で区切る。時間切れは止めて予約を保ち、書き込みは終わるまで drain で数える。
- **受領書と証拠**: 外から来る値は全て、使う前に 1 つの確かめの関数を通す（使える・読めない・食い違う）。自分の受領書は、hash・署名者・宛先（token）・種類・gas の量（`intrinsicGas` 以上、上限以下）・値段（署名した手数料の範囲、ブロックの基本の手数料があればちょうど）・ログの全ての欄・正規のブロックに結び付ける（確定まで求めるのは、起動の時の未解決の取引の復旧だけ。動いている間の結び付けと、記録した結果の照らし直しは、正規のブロックであることを求め、確定は待たない）。成功は送金と承認の使用がちょうど 1 つずつ、失敗はログ 0。1 回の判断の中の観測は台帳で照らし、自分の取引の位置・ログの番号・nonce の順・ブロックの手数料は journal 全体で照らす。
- **ほかの取引による実行は mainnet では確定にしない**（設計 §5.2 の「復旧が買い手の側を決める」より厳しい読み方）: 動いている間は、自分の取引の記録が無いまま、すでにほかの取引が使った承認の決済（照らし合わせ）に、常に 500 `authorization_used_unmatched` を返す（自分の取引が失敗として記録済みの時は、既存の `submission_reverted` を返す）。起動の時は買い手の側を `used_elsewhere_unverified` と記録し、確定にしない。自分の取引の受領書が無い時は、予約を保って運用者の解決に回す。自分の取引が確定した失敗の受領書を持つ時は、自分の取引の結果を `reverted` として実費で記録し、買い手の側だけを未確定のまま残す。理由: この判定の証拠の辻褄の指摘が尽きず、誤った確定の害が大きいため。
- **復旧は先に決めてから書く**: 全ての取引の結果・買い手の側・nonce の確かめを決めてから、結果の行をまとめて書く。拒めば 0 行。説明のつかない nonce の進み・記録した結果の変化・読み取りの失敗・食い違う証拠は起動しない。受領書はあるが結び付けられない時（たとえば L1 の手数料の欄が欠けて費用を決められない時）は、起動を拒まずに、その取引を未解決のまま止め、予約を保つ。
- **控え**: 既存の JournalCheckpoint の鎖。配備の id と控えの両方を渡した時だけ送信の口が開く。切り詰め・巻き戻し・別の配備・控えの欠け・印の違いは起動しない。mainnet では、この起動で自分の受領書に結び付けた決済だけを 200 と答える。
- **運用者の解決の道具**: lock・印・控え・署名者を確かめ、未解決の注文だけに `resolved_by_operator` を書いてから控えに写す。
- **記録の文書に無い欄の追加**（行の種類は増やしていない）: 保留の行の `unsentKey`（送っていない意図を読み直しでも同じ決まりで扱うため）、意図の行の `intrinsicGas`（署名を残さずに、起動の時の復旧で gas の量の下限をちょうどに決めるため）、`gas_cap_init` の印の欄（配備の id・資産・方針の sha256）。P-T10 で記録の文書に書く。
- **testnet の動きの変更は 1 つだけ**: ファイルの journal の書き込みを、全てのバイトを書けるまで繰り返す（以前は OS が途中までしか書かない時に残りを黙って失っていた。意図した直し）。ほかは全て P-T9b の時点と同じで、試験で固定した。

**受け入れた限界**（R-i）: 1 つの証拠の提供者が、全て辻褄の合う嘘の歴史を返すことは見抜けない（提供者は P-T13 で決める）。ブロックの答えに取引の一覧や基本の手数料が無い時は、その照らし合わせを飛ばす。EIP-7623 の calldata の下限は数えていない。承認の期限切れで使われなかったことは確定できない（「使われていない」は確定にしない）。

**オーナーが受け入れた限界**（P、2026-12-19 にオーナーが受け入れを決定。13 回目以降の Codex の指摘のうち実装しなかったもの）: 同じブロックを 2 回目以降に読んだ答えの取引の一覧・基本の手数料・gas を最初の答えと照らすこと、隣り合う取引の累計の gas を受領書どうしで照らすこと、ブロックの最後の取引の累計の gas とブロックの gas の一致、ブロックの取引の一覧の中の hash の重複。どれも、1 つの提供者の答えどうしの辻褄で、送信の回数・送る順・支出の上限には関わらない。誤った答えの時に、取引の結果（決済済み・失敗）を誤って確定として記録しうる。

**後のタスクで閉じる項目**（P-T9c）:

- **P-T10**: 上の欄の追加を記録の文書に書く。運用者の解決の手順（ほかの取引による実行・引退・未解決）を手順書に書く。
- **P-T13**: 証拠の提供者を決める。上の P の限界を補う形として、提供者を 2 つにして照らす形を検討する。

P-T9b で触ったファイル: `tools/evm-facilitator.ts`、`tools/evm-facilitator-mainnet.ts`、新規 `tests/unit/evm-facilitator-mainnet-gas.test.ts`。タスクの表に無い追加: 新規 `tests/fixtures/mainnet-gas-oracle.ts`（合成の手数料の契約）、`tests/unit/evm-facilitator-mainnet-frame.test.ts`（試験の仕組みと journal の例）、`src/shared/payment-reasons.ts`（行の番号の固定だけ）。書き手は Opus。試験を先に書く決まりを、3 回目と 6 回目の直しで一部崩した（中心の直しを先に書き、検査を外して落ちることで確かめた）。ほかは全て先に書いた。

P-T9b で変えた試験（この増分で足した試験だけ。testnet の facilitator の試験の期待は変えていない）: P-T9a の枠の試験で、残高を枠に合わせて小さくした、手数料の契約と gas の読み取りの合成を足した、journal の例に成分の欄・入れた額・署名者を足した、起動の順に固定した読み取りが増えた、閉じた送信の口の試験は gas の読み取りが走ってから口に 1 回届き送信は 0 回。

P-T9b で決めたこと:

- **送る前の確かめ**（全て送信の口より前。断れば送信は 0 回。新しい応答の理由は足さず既存のものを使う）: gas の見積もり ×1.25 ≤ 200,000、gas の値段 ≤ 0.02 gwei、手数料の計算の形（Jovian、運用者の手数料 0、起動の時と同じ）、L1 の手数料の上限（Base の手数料の契約の `getL1FeeUpperBound(460)` を送るたびに読み、×1.125^10 を予約。予約の上限を超えれば断る）、累計の支出の上限、残高、残高の幅（下）、5 件分の準備の余裕（L1 を含む）、見積もりが 3 秒以内。数は全て、計算の前に 0 以上の整数であることを確かめる。1 回の判断の手数料の形と L1 の上限は、1 つの新しいブロックに固定して読む。準備ができていない時は決済も 503 で断る。
- **送信の直前の確かめ**（全ての待ちの後、一続きで、間に待ちを挟まない）: 閉じた状態 → 署名者（起動の時に一番内側の部品から 1 度だけ固定し、包みと内側の両方と比べる）→ 期限 → 見積もりの経過 3 秒以内 → ブロックの古さ 60 秒以内 → ブロックの時刻が 60 秒より先でない。
- **L1 の手数料が欠けたら 0 と読まない**: 受領書でも journal の読み直しでも止める。予約を超える実費、受領書の形・結び付き・運用者の手数料の問題でも止める。後で取り込みや費用が変わったことも見抜く。費用の記録は許した欄だけ（鍵・署名・token・URL が入らないことを目印の値で確かめた）。
- **勘定**（新しい行の種類は無し。既存の行に欄を足した）: 上限の計算は、取引ごとに記録したうちで最大の額（決済済みも予約の額）で数え、下げない。残高の確かめは、実費の分かった取引は実費、未解決の取引だけを幅として数える。取引ごとの状態の移り変わり（2 つ目の結果、送った後の中止、hash の食い違い、実費が下がる記録）は、読み直しで起動を拒む。幅を負にする行は書く前に断る。
- **入れた額**: 最初の起動の時に、確かめたブロックで残高と nonce を読み、署名者が一度も使われていない（nonce 0）こと、運用者が届けた最初の入金の額と一致することを確かめて、その額と署名者を最初の行に書く。後の入金は停止中の道具でだけ記録し、通算は 0.002 ETH の枠を超えない。
- **食い違いを見たら引退**（設計 §5.2 の「運用者の解決」より厳しい読み方。6 回のレビューで保留を外す道に抜け道が続いたため）: 残高が期待する幅の外、または幅が負になったら、その場でメモリ上の印を立て、保留の行を 1 行書き、その journal と署名者は以後、起動も受け付けもしない。外す道具は無い。続けるには、新しい署名者と新しい journal で配備し直す（運用者が行う）。保留の書き込みに失敗したら、そのプロセスは以後全てを 503 で断る。
- **lock**: 動いている facilitator は lock を取り続ける。停止は、許可の取り消し → 処理中の要求と残高の読み取りを終える → 待ち受けを閉じる → 何も動いていないことを待つ → lock を外す、の 1 つの関数だけを通る。起動の失敗でも同じ。停止中の道具は、自分が始めた残高の読み取りを全て待ち、待つ上限を過ぎても lock を持ったまま、届いた答えで保留を書けるようにする。上限を上げられるのは停止中の道具だけで、新しい上限は再起動の後に効く。
- **mainnet の本体の状態**: 起動が完全に成功するまで全てを 503 で断り、起動のどの失敗でも二度と使えない。

**受け入れた限界**（R-h）: 動いている間の残高の読み取りはブロックに固定していない（読み取りの部品がブロックを取れない）。保留の書き込みに失敗した時に、journal のほかに残る印は無い（次の起動が残高を読み直す）。2 回の読み取りの間の入出金は見えない。最初の入金の届け出は、今は試験の入口の引数だけ。

**後のタスクで閉じる項目**（P-T9b）:

- **P-T9c**: 署名した大きさ 400〜460 の確かめ。費用の記録と変化の見抜きを、送信と復旧の道につなぐ。意図の行の成分を送る前に書く。運用者の解決の道具。控えに上限の行・保留の行を含める。
- **P-T10**: 引退の手順（新しい署名者と journal での配備のし直し）を手順書に書く。最初の入金の届け出の環境変数の名前。
- **P-T13**: 仮の値（10 ブロック分の値上がり、L1 の予約の上限 1e12 wei、見積もりの有効期間 3 秒）を決め直す（`MAINNET_PROVISIONAL`。値上がりの係数は P-T0 (5) の前提による）。本番の上限の引き上げの道具。

P-T9a で触ったファイル: `tools/evm-facilitator.ts`、新規 `tools/evm-facilitator-mainnet.ts`、`src/shared/self-facilitator.ts`、`tools/remote-mcp.ts`、新規 `tests/unit/evm-facilitator-mainnet-frame.test.ts`。タスクの表に無い追加: `tools/rails-entry.ts` と `tools/remote-router-process.ts`（P-T2b から持ち越した Router のプロセスの拒否）、`tools/private-v2-joint-router-process.ts`・`tools/evm-testnets-router-process.ts`・`tools/t7-router-process.ts`（同じ拒否を鍵の前に置く）、`src/main.ts`（確かめた設定の文書を読み直さずに使う）、`src/shared/payment-reasons.ts`（行の番号の固定だけ）、新規 `tests/unit/mainnet-launcher-refusal.test.ts`、`tests/unit/evm-testnets-config.test.ts`（足した場合だけ）。書き手は Opus。試験を先に書く決まりを 1 回目に 2 か所で崩した（枠の試験はモジュールが無いための読み込みの失敗だけ、起動側と Router のプロセスの試験はコードの後に書いて検査を外して確かめた）。2 回目以降は全て先に書いた。

P-T9a で変えた試験（この増分で足した試験だけ）: 本体の試験は、種類と準備の状態だけで本体を作る。起動側の testnet の場合は、ネットワークの選択の値を 1 つ読む。起動の順の試験は、待ち受けの境で最新のブロックを 2 回多く読む。mainnet の待ち受けは `listenMainnetFacilitator` を通る。拒否の文: 起動側は「network selector」を名指し、Router のプロセスは「or the config could not be read」を足した。testnet の facilitator の既存の試験の期待は変えていない。

P-T9a で決めたこと:

- **本番の拒否**（鍵の読み取り・子のプロセス・ファイルの作成・待ち受け・送信の前、回数 0 を試験で数える）: 単体の実行ファイル（`EVM_FACILITATOR_MAINNET_*` の名前、`_8453`/`_4217` の接尾、ネットワークの一覧の mainnet）、起動側（`mainnetFirstRoute`、`SUBETHA_MAINNET_PUBLIC`、`SUBETHA_MAINNET_FIRST_ROUTE`、mainnet の facilitator の名前、`SUBETHA_`/`EVM_FACILITATOR_` で始まり `_NETWORK(S)` で終わる変数の値。大文字小文字・空白・先頭の 0・`eip155:` の有無を問わない。鍵の値は読まない）、試験の入口（本番の束は env を読む前に拒む。testnet との混在は `mainnet_mixed_with_testnet`）、Router のプロセス 4 つ（設定のファイルを 1 回だけ読み、読めない・JSON でない・`router` が中身のある値でない・環境の印の形が違う時は拒む。起動はその文書を読み直さずに使う）。
- **本体**: 呼び出し側は種類と準備の状態だけを渡す。mainnet の本体はネットワーク（8453）と上限（103,000、P-T8 の計算から）を自分で取る。作った本体は全て凍らせて登録簿に入れ、作った時の処理を控える。待ち受けは登録簿に無い物（写し・包んだ物・Proxy）を断り、控えた処理だけを使う。mainnet の本体は `listenFacilitator`（server を返す）では待ち受けず、`listenMainnetFacilitator`（閉じる操作と宛先だけを返す凍った物）を通る。閉じた後の要求には答えず、2 回目の待ち受けはすぐ閉じる。
- **起動の確かめ**（全て待ち受けの前。読み取りは確かめたブロックの hash に固定）: 署名者が期待するアドレスと一致し、Router・受取先・testnet のアドレスと別 → chain id → 最新のブロックの時刻が ±60 秒以内 → 古い形式の実装の欄が束の値と一致 → EIP-1967 の欄が 0 → `DOMAIN_SEPARATOR` が束から計算した値と一致。journal を読んだ後と、待ち受けの直前（間に別の待ちを挟まない）に、確かめた高さのブロックの hash と最新のブロックを確かめ直す（低い・同じ高さで hash が違う → `preflight_head_reorged`、古い → `preflight_head_stale`）。
- **待ち受けの許可**: 試験の入口が確かめと確かめ直しの後に出す、1 回限り・10 秒の許可が無ければ mainnet の本体は待ち受けない。許可は確かめ直しの前に使い、待ち受けの直前に期限を確かめ直す。
- **認証**: path は `/verify`・`/settle`・`/ready`・`/supported` だけ（path の token と query は 404）。`Bearer <token>` だけ（ほかは 403）。操作の token は verify と settle だけ、準備の token は ready と supported だけ。2 つの token は別の値。比べ方は hash の後に `timingSafeEqual`。待ち受けは `127.0.0.1` だけ。ログに token・鍵・RPC の URL を出さない。RPC の URL は env で必須、https、userinfo なし。RPC の部品の失敗は決まった文（`rpc_transport_unavailable`）。
- **応答**: P-T1 の表のとおり（新しい理由は足さない）。準備ができていない時の verify は 503 `facilitator_not_ready`。照合した取引の hash は小文字にそろえ、形が違えば 500 `authorization_used_unmatched`。
- **送信の口は閉じたまま**: settle は使用済みの確かめの後に 503 `network_unavailable` を返し、SDK の verify・gas と手数料の読み取り・意図の行・書き込みをしない。渡す書き手は断って回数を数える。準備の状態の既定は「できていない」。mainnet の本体は古い起動時の照合を動かさない（未解決の記録はチェーンを読まずに保つ）。

**後のタスクで閉じる項目**（R-g / P-T9a）:

- **P-T9b / P-T9c**: 送信の口を開ける時は、上の閉じた口を置き換える。mainnet の起動時の照合（P-T9c が足す守り）。
- **P-T10**: 診断の出力先が重なっていないかの確かめ（P-T4a から持ち越し）。P-T9a で起動側は mainnet を一律に拒むので、`SUBETHA_MAINNET_PUBLIC` の経路を作る時に行う。
- **P-T13 の前**: 待ち受けの許可を出す関数は公開のまま（同じプロセスの中のコードの間違いは防ぐが、悪意のあるコードは防がない）。本番の入口を作る前に、許可を出せる者を絞る。
- **まだ閉じていない、P-T9a に送られていた項目**（docs や運用の文に関わるため）: 期限の確かめで受け付けのまま残った注文の決まった文と、手順書の再起動の手順（P-T6）。時計の壊れの状態の運用者の文（P-T6）。`upstream_not_approved` を診断の符号の一覧に足す（P-T7）。証人の設定と手順書（P-T5c）。`readRefundOutbound` の再利用（P-T5d）。予約の枠を戻さないことの説明（P-T8）。P-T10（運用の手順書）でまとめて扱う。
- **試験の揺れ**: `entry-drain` と `evm-hosted-entry` の停止の信号の試験は、負荷の下でまれに 1 件落ちる。P-T9a の前のコード（P-T8 のコミット）でも、単独で 8 回のうち 1 回落ちたので、元からの揺れ。

P-T8 で触ったファイル: `src/core/budget.ts`、`src/config.ts`、新規 `tests/unit/mainnet-limits.test.ts`。タスクの表に無い追加: `src/config-mainnet.ts`（P-T2a の仮の拒否を外す、上限の確かめ、設定の写し）、`src/core/mainnet-records.ts`（予約の行の形を厳しくする。新しい行の種類は無い）、`src/core/store.ts`（予約の行の門、上限の設定）、`src/core/handover.ts`（記録の拒否を受ける）、`src/main.ts`（組み立て）、`tools/halt-release.ts`（読み直しで上限を確かめる）、`tests/unit/mainnet-reconcile.test.ts` と試験の仕組み。書き手は Opus。手順の違反は無し。

P-T8 で変えた試験（この増分で足した試験）: mainnet の設定と組み立ての試験で、仮の拒否を期待していた箇所が「設定を読める」に変わった。組み立ての試験で、journal を開く前に facilitator の受け口を 1 回作るようになった（前は 0 回。作るだけで外へは何も送らず、待ち受けも始めない。レビューで安全と確認）。mainnet の journal は起動の時に `loadHandoverFrom` を使い、`loadHandover` を呼ばない。

P-T8 で決めたこと:

- **上限の計算**は 1 か所（`approvedHandoverLimitsOf`）だけで、bigint で計算する。手数料 = max(最低額, 固定額 + 上流 × bps / 10000 の切り上げ) = 3,000。入ってくる額 = 上流 + 手数料 = 103,000。1 件の区分の額 = 入ってくる額 + 上流 = 203,000。区分の合計 = 1 件の区分の額 × 200 = 40,600,000。定数の束に書いた値が計算と違えば断る。
- **設定の確かめ**: 項目の欠け、余分、綴りの違い、2 つ目の区分、1 でも違う値、`__proto__`・`constructor`・`prototype` の名前を、全ての階層で断る。
- **1 件ごとの金額**（`approvedOrderAmountsRefusalOf`）: 入ってくる額 ≤ 103,000、上流 ≤ 100,000、換算は 1 対 1、手数料は式どおりの値とちょうど一致。記録の行を書く時（1 バイトも書く前）と、起動の時の読み直し（回復の行を書く前）の両方で確かめる。上限が設定されていない mainnet の記録には、注文の行を書かない。
- **数え方**: 予約の行だけから、1 つの関数（`budgetUsageOf`）で入ってくる側と上流の側の両方を数える。起動の時の数え直しも、確かめた予約から数える（`loadHandoverFrom`）。予約の枠は、後で注文がどうなっても戻さない（設計 §7.3 のとおり。決済の前の失敗でも枠を使う）。
- **同時の注文**: 予約の行を書く列の中で確かめるので、最後の枠を 2 つの注文が取ることはない。
- **予約の行の形**: 2 つの足が同じ区分にあり、綴りがネットワークの表のとおりで、注文の額と一致すること。違えば書く時に断り、読み直しでは起動を断る。上限を超えた journal も起動を断る（ちょうど 200 件なら起動する）。
- **記録が断った場合**: Budget が受けた後に記録が断れば、注文は決済の前に `budget_unavailable` で止まり、Budget は再起動まで止まる。
- **設定の写し**: 組み立ての最初（外の応答を待つ前）に設定を写して凍らせ、上限を確かめて 1 つの値にする（`checkedMainnetCompositionOf`）。起動の時の確かめ、記録の上限、数え直し、Router の価格と上限の読み取り、停止の解除の道具は、全てこの写しを使う。使い手の一覧（principal の Map）は写すが凍らせない（上限と価格には関わらない）。

**後のタスクで閉じる項目**（R-f / P-T8）:

- 持ち越していた P-T8 の項目（R-d2 の区分の名前と上限の確かめ、R-f / P-T7 の「まだ断る項目は limits だけ」）は閉じた。mainnet の設定で、仮に断る項目は無くなった。
- **P-T9a / P-T10**: 予約の枠は戻さないので、決済の前の失敗が続くと 200 件より少ない購入で上限に達する。運用者への説明と手順書に書く。

P-T7 で触ったファイル: `src/config.ts`、`src/core/handover.ts`、新規 `tests/unit/mainnet-upstreams.test.ts`。タスクの表に無い追加: `src/config-mainnet.ts`（P-T2a の仮の拒否を外す、自分の受取先の一覧）、試験の仕組み（`tests/fixtures/mainnet-shape-config.ts`、`tests/unit/mainnet-p6-rig.ts`）。`src/adapters/outbound/x402-dynamic.ts` は変えていない（転送を追わない形のまま）。書き手は Opus。書き手は作業の初めに、リポジトリの外の一時ファイルを 1 つ bash の heredoc で作った（リポジトリのファイルは全て Edit と Write）。

P-T7 で変えた試験（この増分で足した試験）: mainnet の設定と組み立ての試験で、まだ断る項目の一覧が `["limits"]` だけになった（前は上流の一覧も）。署名の境の試験で、最後の守りに `upstream_approved` が加わった。一覧から外れた URL の注文を開き直すと、外への読み取りの前に `ledger_conflict` で断る（前は `upstream_not_approved`）。

P-T7 で決めたこと:

- **一覧**（`handover.upstreams`）: `[{profile, origin, path = "/", payTo[]}]`。知らない項目は断る。origin は scheme と host だけで、読み込んだ値が設定の値とそのまま一致すること。path は正規化しても 1 文字も変わらないこと（`%` と末尾の `/` は不可）。受取先は 0x の 40 桁の 16 進で、0 でなく、重ならず、Router 自身の受取先でないこと。並べ替えて深く凍らせ、封をする。digest は 1 回だけ計算する（`sha256(JSON {v:1, entries})`）。
- **正規化**（1 つの関数）: https だけ。userinfo・fragment・番号を書いたポート（443 も）・IP の宛先・末尾の `.` は不可。読み込みで 1 文字も変わらないこと（大文字、`\`、Unicode の host、`..`、空白を断る）。path に `%2F`・`%5C`・`%2E`・`%25` と `//` があれば断る。query は照合に使わない（設計 §4 のとおり。承認した path では、どの query も通る）。
- **照合**（1 つの関数）: 同じ profile、origin が完全に一致、path は区切りごとの前方一致、受取先は小文字で比べる。
- **確かめる場所**: 注文を作る時（外への読み取りの前に URL、読み取りの後に受取先）、購入の時の読み直し（同じ 2 つと settle の直前 → `not_sent`）、発行の前の読み直し（→ `paid_undelivered`）、予約の後（→ `unknown`）、鍵を呼ぶ直前の最後の守り（`upstream_approved`、署名する承認の宛先）。一覧の外の URL には、外への要求を 1 回も送らない。転送は追わない。
- **指紋**: 一覧があれば、その digest を x402 と MPP の両方の指紋に入れる。一覧が無い時の指紋は前とバイト単位で同じ（testnet と mainnet の値を試験で固定）。
- **注文の条件の写し**: 注文を作り始めた時点（外の応答を待つ前）に設定を写して凍らせ、注文の内容と指紋をその写しだけから作る。購入の時は今の設定と比べ、変わっていれば `quote_changed` で断る。
- **一覧を変えた時**: 古い未払いの注文は、一覧に残っていれば指紋の違いで断り、外れていれば（URL でも受取先でも）期限切れとして扱う（取り出しは「見つからない」、開き直しは外への読み取りの前に断る）。発行済みの credential は取り出せる。
- **testnet では一覧を受けない**（設計 §4 は testnet でも一覧を任意で置けるとしているが、この増分では testnet の振る舞いを変えない方針のため、意図して範囲を絞った。コードにも明記）。

**後のタスクで閉じる項目**（R-f / P-T7）:

- **P-T8**: まだ断る項目は `limits` だけ。
- **P-T9a**: 期限の確かめで受け付けのまま残った注文の決まった文と、手順書の再起動の手順（P-T6 から持ち越し）。`upstream_not_approved` は診断の符号の一覧に無く、`unrecognized` と出る。
- **P-T13**: 本物の上流への接続でも、転送を追わない形と、送る URL の文字列がそのまま一致することを保つ。
- **後で決める**: testnet で一覧を受けるか。

P-T6 で触ったファイル: `src/adapters/inbound/x402.ts`、`src/core/handover.ts`、`src/config.ts`、`src/main.ts`、新規 `tests/unit/mainnet-facilitator-contract.test.ts`・`tests/unit/mainnet-timing.test.ts`。タスクの表に無い追加: `src/config-mainnet.ts`（`router.timing.buyerWaitMs` を必須に、時間の関係の確かめ）、`src/ports/inbound.ts`（応答の表を読む口）、`src/core/handover-types.ts`（時刻の設定を必須に）、`src/core/store.ts`（列の中の期限の確かめ、控えが行を覆うかの確かめ）、`src/core/mainnet-evidence.ts`（探索を先に行う指定で元の取引を読まない、元の取引の観測の期限）、新規 `src/shared/monotonic-clock.ts`（確かめ付きの単調な時計）、`src/adapters/chain/evm-evidence-reader.ts`（同じ時計と、時計の戻りの知らせ）、`tools/halt-release.ts`（期限の確かめ）、試験の仕組み（新規 `tests/unit/mainnet-p6-rig.ts`・`tests/unit/mainnet-profile-fake.ts`、`tests/fixtures/mainnet-shape-config.ts`、mainnet の既存の試験の偽の facilitator と時計）。書き手は Opus。書き手は 1 回目に読み取り専用の `git log` を 1 回走らせ、`sed -i` を 1 回試みた（auto モードが断り、実行されていない）。

P-T6 で変えた試験（全てこの増分で足した試験）: 受け付けの試験 2 件で「RPC の呼び出し 0 回」を「settle の後の RPC の呼び出し 0 回」に変えた（settle の前の確かめで基準の block を読むため）。試験の仕組み 3 つ（`mainnet-accept-issue`・`mainnet-reconcile`・`mainnet-refund`）は、chain の時刻を壁の時計の 1,000 秒前から始め、時計のずれの許容幅を大きく広げた（偽の単調な時計を壁の時計と別に進めるため。本番の値は変えていない。ずれの確かめ自体は `mainnet-p6-rig` の試験で確かめる）。4 つの試験で chain の時刻を `validBefore` の先へ進めた。

P-T6 で決めたこと:

- **応答の表**（mainnet の注文だけ。testnet は変えない）: verify は、200 で `isValid: true` かつ支払者が一致 → 有効。200 で `isValid: false` かつ一覧の理由 → 無効（`source_failed` 断り）。ほかは全て「使えない」で、settle を始めずに `source_failed`（`not_sent`）。settle は、200 の成功で小文字の 32 byte の hash、network と支払者が束縛の行と一致 → 受け付け。一覧の断り（400 `invalid_payment`・`recipient_mismatch`、503 `queue_full`）→ `source_failed` 断り。ほかは全て「不明」（空や大文字の hash、4xx/5xx での成功、503 `facilitator_not_ready`、500、502 `send_outcome_unknown`、network や支払者の違い、失敗に付いた hash、答え無し、遅れ）。同じ項目が重なった本文は、表に当てる前に「不明」（verify は「使えない」）。settle はもう一度試みない。
- **token**: 設定の宛先の `/verify` と `/settle` への POST にだけ付ける。宛先は origin だけ（path・query・userinfo を断る）で、作る時に確かめる。転送（redirect）は追わない。時間の上限と、本文の大きさの上限（16 KiB）。結果・誤り・診断には出さない。環境変数が無いか短ければ、組み立てを断る（値は出さない）。
- **時計**: 期限は壁の時計、段の時間は単調な時計、承認の有効期間は chain の時刻。単調な時計は確かめ付きの 1 か所だけから読み、1 度でも戻れば、再起動まで新しい決済を止め、新しい期限は全て過ぎたものとして扱う。壁の時計と単調な時計が 5 秒以上ずれた時も同じ。chain の読み取りの部品も同じ時計を使い、戻れば外への問い合わせを止める。どちらも運用者へ決まった文で知らせる（再起動が要る）。
- **境ごとの確かめ**: 受け付け（残りの時間が足りなければ何も始めない）。settle の前（基準の block を新しく読み、`validAfter` より後、`validBefore` までに余裕。読めなければ `source_time_unverified`。時計の異常は `clock_check_failed`）。`source_settled`（残りが足りなければ書かず、受け付けのまま見届けに渡す）。予約（足りなければ `paid_undelivered` `approval_expired`）。鍵の呼び出し（段の期限、時計、発行の期限を、store の守りに加えて確かめる）。決済の行と予約の行の期限は、書き込みの列の中で、書く直前に確かめ直す。
- **期限を過ぎた結果**: chain の読み取りは全て 1 つの包みを通し、待った後に毎回 1 つの関数で期限を確かめ、遅れた結果は「まだ」として捨てる。上流の読み直しと最初の注文の読み取りも同じ。探索を先に行う指定では、元の取引を読まずに探索から始める（P-T5b からの持ち越しを閉じた）。起動時の確かめと停止を解く道具も同じ包みと時計を通す。
- **遅れて終わる書き込み**: 発行の行の書き込みが遅れたら「記録が不明」と答え、保管は残す。書き込みが確定したら保管の期限を付け、取り出しは行に従う。
- **控え**: 署名の前の記録は、書き込みの失敗が無く、控えがその行まで進んでいる時だけ鍵を呼ぶ。発行の答えと取り出しは、発行の行が控えに確定している時だけ credential を出す。
- **見届けの期限の確かめ**（P-T5c からの持ち越し）: 壁の時計でまだ期限前に見える注文も、一定の間隔（`maxBackoffMs`）ごとに確定した block で読み、chain の時刻で決める。壁の時計が戻っても見届けは止まらない（ただし、先頭が古く見える間は確定しない）。`expired_unsettled` で閉じる判断は壁の時計のまま（決済の前の注文で、進んでも戻っても決済や発行を許さない）。
- **起動時の時間の関係**: `g0_accept_window`・`g1_before_settle`・`g2_settle_to_issue`・`g2_search_reserve`・`g3_end_to_end`・`facilitator_deadline` を、設定の読み込みと組み立ての両方で確かめ、決まった名前で断る。段の時間は定数で、設定できるのは `buyerWaitMs` だけ。

**後のタスクで閉じる項目**（R-f）:

- **P-T7 / P-T9a**: 期限の確かめで受け付けのまま残った注文と、時計の戻りで止まった状態の、運用者への決まった文。手順書に再起動の手順を書く。
- **P-T13**: 本物の facilitator への接続でも、origin だけの宛先と、転送を追わない形を保つ。token を出さない診断を足す。
- **範囲の外**: testnet の決済の部品 4 か所（`mpp-solana.ts`・`x402-svm.ts`・`subetha-exact.ts`・`handover-tempo-signer.ts`）は、単調な時計を直接読んだまま。

P-T5d で触ったファイル: `src/core/refund-eligibility.ts`、`src/core/refund-env.ts`、`src/core/inbound-key.ts`、`src/core/store.ts`、`src/core/handover.ts`、新規 `tests/unit/mainnet-refund.test.ts`。タスクの表に無い追加: `src/core/mainnet-evidence.ts`（返金の chain の読み取りと、1 回だけ使える封）、`src/core/handover-types.ts`、`src/main.ts`（運用者の計画と署名を流れの本体に通す）、`src/ports/evidence.ts` と `src/adapters/chain/evm-evidence-reader.ts`（状態の読み取りの block の指定と、確定の先頭の確かめ）。書き手は Opus（今のセッションのモデル）。

P-T5d で変えた試験（全てこの増分で足した試験）: 同時の返金は 1 つだけ通り、ほかは `already_planned_or_sent`。2 つの側の block が揃わない時の答え（読み取りを固定したため、固定した側で断る）。純粋な試験の値に digest を足し、記録の無い承認と、nonce の違う承認は `authorization_unconfirmed` になる。ほかは値の差し替え。

P-T5d で決めたこと:

- **返金の判断**（流れの本体で chain を読み、store で決める。計画と署名の 2 回とも、全てをやり直す）: 閉じた注文・停止中・回復中・鍵の形の崩れ・別の network は断る。入ってきた支払いを確定した block で読む（読めない・無い・食い違い・使用が 64 を超える → 断る。前提の崩れ → 停止）。署名の前の記録がある全ての注文（前の署名者、別名、置き換えも含む）について、記録した承認だけを、同じ block に固定して読む。承認の全文から digest を計算し直して記録と照らす。返金してよいのは、承認が期限を過ぎて未使用か、送金の無い取り消しが確定している時だけ（まだ期限内なら待つ。使われていれば断る）。返金先は束縛した支払者 1 人、額は注文の額。署名の時の判断が計画と違えば `chain_stale`。署名の許しは、控えがその行まで同期し、停止が立っていないことを確かめてから返す。
- **発行まで進んだ注文は返金しない**（設計 §2.6 より厳しい。オーナーの判断待ち。コードにも明記）。
- **押さえ**: 取引の hash（未索引の受け付けの hash と別名も含む）と承認の鍵でつながる全ての注文を、たどって 1 つの集まりにする（64 件まで。超えたら断り、押さえる側に倒す）。計画・署名・発行・読み直しで、その時点の集まりを計算し直して照らす。押さえを外せるのは、署名の前の取り消しだけ。
- **封**: 入ってきた側の読み取りと出ていった側の確かめを 1 回だけ使える封にし、計画用と署名用を分ける。中身は外から変えられない。読む block の指定は、確定した block を読んだ操作の中でだけ作れる札で、外からの値は断る。読み取りの部品も、確定の先頭の内側にあるかを確かめ直す。
- **offer の指紋**: 未払いの台帳と journal の `created` の両方から計算し直す。offer を変えたのに指紋が同じなら断る。
- **控えの書き込み**: 失敗 → `unavailable`（再起動の後は「署名済み」と読まれ、2 回目は `wrong_state`）。遅れ → 同期まで答えない。控えが行より遅れている → `unavailable`。
- **版 3** は mainnet の journal だけで受ける。署名を返す形の受取先は mainnet の journal だけで数える。`refund_planned` に任意の項目 `observed` を足した（新しい行の種類ではない）。

**後のタスクで閉じる項目**（R-e4）:

- **P-T6**: `tools/refunds` が返金の環境を渡すようにする（渡さないと署名は `chain_unverified`）。
- **P-T9a**: 出ていった側の読み取りは、新しい部品を足さずに `readRefundOutbound` を使う。
- **オーナーの判断**: 承認に署名したが使われないまま期限が切れた注文を返金するか（今は、署名の前の記録だけの注文は返金の対象、発行まで進んだ注文は対象外）。

P-T11 で controller が決めたこと: 立て直すかどうかの分け方（戻らない・一時）は、使えるかどうかにだけ関わる。どちらでも起動は拒み、送金・支出・引退・停止の決め方は変わらない。そのため、読み直しで変わりうる観測は一時とし、形の壊れた答え（P-T9c の「項目はあるのに形の壊れた答えは食い違い」の決まり）・記録した受領書の読めるログの違い・証明済みの取引より小さい chain の nonce は、戻らない（運用者が調べてから立て直す）のまま残した。

P-T11 の後の全体の試験（書き手を止めた状態。Codex の 5 回目と同時に走らせた）: 型は通る。7,926 件のうち 7,851 件が通り、10 件が落ちた。`guarded-transport` の既知の 3 件のほかは、時間に敏感な 7 件（`diagnostics-sink` 5 件・`evm-testnets-e2e`・`multirail-compose`）で、その 3 つの試験のファイルを単独で走らせると 82 件全てが通った。`handover-restart` は単独で 16 件全てが通る（重なると、合図のファイルを書き終わる前に読む既存の競合で落ちることがある）。

P-T10 の後の全体の試験（書き手を止めた状態）: 型は通る。7,730 件のうち 7,662 件が通り、落ちたのは `guarded-transport` の既知の 3 件だけ。

P-T9c の後の全体の試験（書き手を止めた状態）: 型は通る。7,653 件のうち 7,585 件が通り、落ちたのは `guarded-transport` の既知の 3 件だけ。reviewer の側では、一時ディレクトリと loopback の権限で一部の試験が走らなかった。その分は、この全体の実行で確かめた。

P-T9b の後の全体の試験: 型は通る。7,358 件のうち 7,289 件が通り、落ちたのは `guarded-transport` の既知の 3 件と、単独では通る時間によるゆらぎの `evm-testnets-matrix` 1 件。reviewer の側では、一時ディレクトリと loopback の権限で一部の試験（lock とファイルの journal の試験を含む）が走らなかった。その分は、この全体の実行で確かめた。

P-T9a の後の全体の試験: 型は通る。7,194 件のうち 7,126 件が通り、落ちたのは `guarded-transport` の既知の 3 件だけ。reviewer の側では、一時ディレクトリと loopback の権限で一部の試験（閉じた後の待ち受け直しの試験を含む）が走らなかった。その分は、この全体の実行で確かめた。

P-T8 の後の全体の試験: 型は通る。7,071 件のうち 7,003 件が通り、落ちたのは `guarded-transport` の既知の 3 件だけ（停止の解除の新しい試験と `handover-restart` を含めて通った。書き手の作業と重なった前の実行では `handover-restart` が 9 件落ちたが、重ならない実行では通った）。

P-T7 の後の全体の試験: 型は通る。6,989 件のうち 6,921 件が通り、落ちたのは `guarded-transport` の既知の 3 件だけ。reviewer の側では、一時ディレクトリと loopback の権限で一部の試験が走らなかった（1〜3 回目）。その分は、この全体の実行で確かめた。

P-T6 の後の全体の試験: 型は通る。6,865 件のうち 6,796 件が通り、落ちたのは 4 件（`guarded-transport` の 3 件と、全体の実行でだけ落ちる `evm-facilitator` の 1 件。単独では 219/219）。1 回目の全体の実行は、書き手の最後の直しと時間が重なり、`handover-restart` の 9 件が落ちた（取り直しでは通り、単独でも 16/16）。reviewer の側では、一時ディレクトリの権限で journal を使う試験が走らなかった（1〜4 回目）。その分は、この全体の実行で確かめた。

P-T5d の後の全体の試験: 型は通る。6,750 件のうち 6,678 件が通り、落ちたのは 7 件（`guarded-transport` の 3 件と、全体の実行でだけ落ちる `diagnostics-sink` の 4 件。単独では 45/45）。1 回目の全体の実行は、書き手が同時にファイルを書き換えて試験を走らせていたため 16 件が落ちた（ほかに `router-cli`・`handover-restart`・`http-contract`・`x402-cli`・`subetha-hosted-listing`）。書き手が止まってから取り直すと通り、単独でも全て通った。reviewer の側では、一時ディレクトリの権限で journal を使う試験が走らなかった（1〜4 回目）。その分は、この全体の実行で確かめた。

P-T5c の後の全体の試験: 型は通る。6,687 件のうち 6,618 件が通り、落ちたのは 4 件（`guarded-transport` の 3 件と、全体の実行でだけ落ちる `diagnostics-sink` の 1 件）。reviewer の側では、一時ディレクトリの権限で journal を使う試験が走らなかった（1〜5 回目）。その分は、この全体の実行で確かめた。

P-T5b の後の全体の試験: 型は通る。6,567 件のうち 6,498 件が通り、落ちたのは 4 件（`guarded-transport` の 3 件と、全体の実行でだけ落ちる `multirail-compose` の 1 件）。reviewer の側では、一時ディレクトリの権限で journal を使う試験が走らなかった（2〜4 回目）。その分は、この全体の実行で確かめた。

P-T5a の後の全体の試験: 型は通る。6,423 件のうち 6,353 件が通り、落ちたのは 5 件（`guarded-transport` の 3 件と、全体の実行でだけ落ちる `multirail-compose`・`diagnostics-sink` の各 1 件）。途中の実行で `tests/unit/evm-testnets-e2e.test.ts` と `tests/unit/evm-testnets-matrix.test.ts` の試験が全体の実行でだけ落ちた（書き手の確かめで、単独では通る。この増分で変えた部品を読み込まない）。

P-T4c の後の全体の試験: 型は通る。6,364 件のうち 6,293 件が通り、落ちたのは 6 件（`guarded-transport` の 3 件と、全体の実行でだけ落ちる `diagnostics-sink` の event loop の遅れの上限の 3 件）。途中の実行で `tests/wire/router-cli.test.ts` の 1 件（5 秒の時間切れ）が全体の実行でだけ落ちた（単独では 3 回とも 10 件が通る。負荷のゆらぎ）。

P-T4b の後の全体の試験: 型は通る。6,311 件のうち 6,243 件が通り、落ちたのは `guarded-transport` の 3 件だけ。

P-T4a の後の全体の試験: 型は通る。6,199 件のうち 6,128 件が通り、落ちたのは 6 件。`guarded-transport` の 3 件と、`tests/unit/diagnostics-sink.test.ts` の event loop の遅れの上限の 3 件（全体の実行でだけ落ちる。単独で走らせて全て通ることを確かめた）。
