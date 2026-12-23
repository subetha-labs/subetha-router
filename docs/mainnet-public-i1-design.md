# mainnet の最初の公開 — 増分 I-1（構成と、受信の成立の確かめ）の設計（v5.3、2026-12-20。実装（P-T0〜P-T12）に合わせた。**2026-12-16 にオーナーが §10 の D1〜D8 を案のとおり確認**。2026-12-20 のオーナーの決定は §10 の末尾）

> **v5.3 の変更（2026-12-20）**: オーナーの決定（§10 の末尾の 1）により、設計の文を実装に合わせた。実装のほうが厳しい所、実装で変えた所は、実装の決まりに書き直し、「（実装で変えた: タスクの番号）」と 1 行添えた。出どころは `docs/mainnet-public-i1-tasks.md` の各タスクの「決めたこと」。直した節: §0、§2.3、§2.4、§2.6、§3、§4、§5.2、§6、§7.3、§9、§10、§11、§12。

> 要件は `docs/mainnet-public-requirements.md`（v3、オーナー確認済み）の §4.1（FR-P1〜P16b）と、FR-P35 の起動の条件。基点は main `341137b`。【事実】はその時点のコードを読んだもの（行番号は基点のもの）、【調査】は 2026-12-14 の公開情報の読取（支払い・登録なし。契約上の保証ではない）、【未確認】は確かめていないもの。
>
> この設計は、実装・配備・mainnet の取引の承認ではない。数値は仮の値で、タスクの中で実測して出し直し、受入の前に承認を得る。「手段はタスクで決める」と書いた所は、義務と倒れる向きをここで決め、手段だけを残している。
>
> **範囲は段階 A（買い手は Base mainnet の USDC、上流も Base mainnet の x402）**。段階 B（上流が Tempo の MPP）は、使い回す境界（§7.1）だけを置き、B に固有の設計は要件 Q8・Q10（B）・Q13 の決定の後に別に書く。レビューの記録は §12。

## 0. この増分で作るもの

1. 配備の種別（testnet／mainnet）を設定に持ち、mainnet では「署名を返す形（段階 A）だけ」を起動できるようにする。
2. 受信の成立を Router が RPC で確かめる仕組み（証拠の読み取り、記録の遷移、確定までの見届け）。
3. 支払いの同一性を authorization で持つ。返金の側も同じ同一性で守る。
4. 承認した上流だけに署名を出す検査。
5. mainnet 用の設定生成と入口（この増分では loopback だけ）。
5b. Router 専用の自前の facilitator の mainnet の形（§5。2026-12-16 の決定）と、facilitator が使えない間の Router の「回復だけの状態」（§6）。
6. 返金との継ぎ目の直し。

作らないもの: 止める口（I-2）、流動性の検査とバックアップ・復元（I-4）、通知（I-3）、鍵の分離の検査と秘密の試験（I-5）、利用条件と配備の門（I-6）、段階 B。

**仕組みを減らすための決め**:
- **証拠つきの道は、初期化した journal でだけ使う。** 初期化は起動とは別の操作（§2.4）。旧い行からの読み替えは作らない。
- **証拠つきの道は、署名を返す形だけの構成でだけ使う。** その network で x402 を受ける発行の道がほかにある構成（秘匿購入、静的 route、動的プロファイル）では、証拠を有効にできない。
- **testnet の今の道は変えない。** この設計が足す検査・拒否・索引は、断りが無い限り、印のある journal（§2.4）か `environment: "mainnet"` でだけ働く。既存の試験の期待（例: 同じ authorization を出した 2 つ目の注文が verify・settle に進む、`tests/unit/handover-core-purchase.test.ts:760-794`）は変わらない。例外は 1 つ: facilitator のファイルの journal の書き込みを、全てのバイトを書けるまで繰り返す形に直した。testnet にも効く（以前は OS が途中までしか書かない時に、残りを黙って失っていた。意図した直し）。（実装で変えた: P-T9c）
- **返金では、Router 自身がチェーンを読む**（§2.6）。要求が運ぶ同一性も、「使われていない」という申告も、印のある journal では信じない。

## 1. 配備の種別

### 1.1 設定

- ネットワークの表（`src/shared/networks.ts`）の各行に `environment: "testnet" | "mainnet"` を足す（8453 と 4217 が `mainnet`）。試験用の表の fixture も直す。
- `router.environment`: 省略時 `testnet`。`testnet` は今の読み方のままで、表で `mainnet` の network を参照したら拒む（【事実】今は混ざった構成を受ける試験がある、`tests/unit/network-table.test.ts:110-119`。この試験の期待は変わる。直す試験の一覧に入れる）。印の無い mainnet の設定を通す例外は作らない。
- **10 月の実証の構成**（env `SUBETHA_MAINNET_FIRST_ROUTE` の branch と、その設定生成）は、この増分で退役させる案（§10 D6）。退役させるのはこの構成の生成と起動の branch だけで、静的 route などの一般の機能は testnet 用に残る。記録（`docs/mainnet-first-route.md`）は残す。要件 §6 は「既存の道の整理」を範囲の外にしているので、これは範囲を広げるご判断。残す場合は、2026-12-13 の決定（見積もり → 購入の入口を mainnet で開けない）への明示の例外になる。
- `environment: "mainnet"` の決まり（`loadRuntimeConfig`。破れば `ConfigError`。Router を直接起動しても同じ）:

| 決まり | 今の姿【事実】 | 変更 |
|---|---|---|
| `router.routes` は空。`router.dynamic`・秘匿プロファイル・`router.budget`・`approvalTtlMs` は無い | 空の routes は拒む（`config.ts:1747`）。budget は常に必須（`:1764`） | mainnet の時だけ空を必須にし、budget を書けば拒む。core は静的の予算を作らず、静的の実行の道を登録しない（`orchestrator.ts:693-704,1363`、`budget.ts:268-299`） |
| `ROUTER_SUBETHA_FACILITATOR_URL`・`ROUTER_SUBETHA_EXACT_*`・84532 用の facilitator・MPP と Solana の env は与えない | 最初のものは常に必須（`config.ts:2166`）。`subetha` の受信を必ず作る（`main.ts:1569`） | 与えたら拒む。`subetha` の受信を作らず、依存先の一覧にも入れない |
| `router.handover` は必須。プロファイルは「`pay: usdc`・`rail: x402`・入口 `usdc`」のちょうど 1 つ | 任意。MPP の入口は任意の名前を受ける（`config.ts:1370-1379`） | ほかのプロファイルがあれば拒む |
| 参照する network は全て表で `mainnet`。資産の綴りは表の綴りと同じ | 検査なし。予算の勘定は綴りを区別する（`budget.ts:33-35,298-301`） | 違えば拒む |
| 手数料の決まり（固定・率・最小）は承認した値と同じ | 別々に設定できる（`config.ts:1219-1224,1264-1267`） | 違えば拒む |
| `handover.upstreams`（§4）、受信の証拠の設定（§2.2）、journal の配備の id（§2.4）は必須 | — | 無ければ拒む |
| `router.refunds.policy` は `manual`、連絡先は承認した値 | `none`・省略を許す（`config.ts:1777-1794`） | 違えば拒む |
| 返金の運用者の口の port と token が要る（FR-P35） | 条件が足りないと口を立てずに動き続ける（`main.ts:2340`） | 足りなければ起動しない。運用者の口を先に立て、成功してから買い手の入口を開ける |
| 公開の資源の origin は https。Router の listen は loopback | origin は https か loopback の http（`config.ts:2353-2368`）。無ければ canonical に落ちる（`main.ts:2261`） | origin が無い・https でなければ拒む。listen が loopback でなければ拒む |
| 上限（§7.3） | — | 承認した値から計算した値と違えば拒む |
| 受信の facilitator は、設定の表 `x402.inboundFacilitators["eip155:8453"]` の 1 つで、束が示す loopback の origin（自前の facilitator。§5）。URL に秘密を含まない。token の env が要る | 8453 の loopback の URL は起動時に検査されず、通信の時に止まる（`main.ts:1358-1369,1567,1834-1842`） | 違う origin・https の外部の URL・token の欠けは起動時に拒む。loopback の通信は、この origin にだけ許す |

承認した組（オーナーの決定 Q1）: 買い手も上流 A も `eip155:8453`、USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`（6 桁、domain `USD Coin`／`2`）、x402 `exact`。

これらの定数（承認した組、domain、chain id、USDC の実装、手数料、上限、network の種別の読み方、facilitator の選び方、署名の能力の作り方）は 1 つの束（`DeploymentConstants`）にまとめ、【事実】今は別々の場所で決めているもの（`main.ts:1693-1704`、`rails-entry.ts:247-259,295-300`）を全てこの束から引く。本番の入口は組み込みの束しか渡さない。試験の入口（`tests/fixtures/` の Router のプロセス）だけが試験用の束を差し込める。本番のコードに、env や設定で束を替える口は作らない。

### 1.2 署名を返す形の解析

- 【事実】買い手の network は `eip155:84532` に固定で、USDC を domain 名 `USDC` で選ぶ（`config.ts:1320-1333`）。→ 束の定数にし、資産は表の id で選ぶ（testnet の結果は同じ）。Tempo の定数には触れない。

### 1.3 EIP-3009 の domain（FR-P5）

- 【事実】種類 `x402` の受信は、決まった testnet にだけ表の domain を渡し、ほかは `USDC`／`2` を既定にする（`main.ts:1772-1783`、`x402.ts:163`）。→ 表に domain がある資産は常に表の値を渡す（84532 は表も `USDC`／`2` で結果は同じ）。mainnet では、表に domain の無い資産の x402 受信は起動しない。
- 送信の側は、offer の domain を照らして署名のデータを組み直す検査が今もある（`x402-dynamic.ts:326-328,445-446,486-489`）。
- 署名の検査は今のまま EOA だけ（`src/shared/eip3009.ts:77-90`）。払った者を取引の送信者から推し量らない。

### 1.4 受取先の検査（FR-P12・P14）

- 【事実】`checkHandoverRecipients` は同じ network の署名者とだけ比べる（`main.ts:840`）。→ mainnet では、この口の受取先は Router が持つ全ての EVM の署名者のアドレスと違うこと（testnet の検査は今のまま）。
- 上流の `payTo` として受けないアドレスの集合に、全ての署名を返す形の受取先を入れる（Tempo の `handoverTempoOperatorAddressesOf` と同じ形。mainnet で）。

### 1.5 Router の入口（FR-P2）

- 【事実】Router の HTTP は、見積もり・購入・状態・秘匿購入の口を常に持つ（`src/http/app.ts:372-412`）。→ mainnet では、署名を返す形の入口・一覧・health だけを登録する。ほかは 404。

## 2. 受信の成立の確かめ（FR-P6・P8・P10）

### 2.1 今の流れ【事実】

`created → source_credential_bound → source_pending → handover_budget_reserved →（settle）→ source_settled → handover_issuance_reserved → handover_authorization → handover_issued`。`source_settled` は facilitator の応答だけで書く。再生は `source_settled` の前の行も証拠も検査せず（`store.ts:825-839`）、最初の予約をそのまま受け（`:982-985`）、x402 の発行に `handover_authorization` の行を要らない（`:1004-1011`）。`handover_authorization` の行は network・資産・署名者・nonce・期限だけを持ち（`:1420-1426,1576-1588`）、発行の記録は header の名前と digest だけ（`handover.ts:1047-1049`）。返金の判定は、この行の nonce と期限を頼る（`refund-eligibility.ts:245-276`）。

### 2.2 チェーンを読む部品

- port `EvmEvidenceReader`（`src/ports/`）と adapter（`src/adapters/chain/`）。通信は `guardedRpcTransport`。メソッドの許可の一覧: `eth_chainId`・`eth_getBlockByNumber`・`eth_getBlockByHash`・`eth_getTransactionReceipt`・`eth_call`・`eth_getLogs`・`eth_getStorageAt`・`eth_getCode`（8 つ）。一覧の外は接続の前に断る。`eth_getCode` は 2026-12-24 の P-T13c（P-T13b の 12）で足した: 起動時の検査だけが使い、宛先は proxy と承認した実装の 2 つだけ、block の hash に固定した読み取りだけ（束が bytecode の hash を持たない時は、全て断る。Base mainnet（8453）の束は hash を必ず持つ: 無ければ読み手を作らない）。
- RPC の URL は env `ROUTER_INBOUND_EVIDENCE_RPC_URL`（秘密。host は依存先の拒否の一覧に入れる）。facilitator と別の事業者の RPC を使う（配備の手順に書く）。
- 設定 `x402.inboundEvidence["eip155:8453"]`: `confirmations`・`pollMs`・`budgetMs`・`searchReserveMs`・`rpcTimeoutMs`・`blockSkewToleranceSeconds`・`logWindowBlocks`・`logChunkBlocks`・`witnessLogWindowBlocks`（`logWindowBlocks` 以上。見届けの探索だけの幅。本番の値は 12,000）・`maxAncestryBlocks`（1〜64。本番の値は 4）・`expectedImplementation`。
  - **`maxAncestryBlocks` は確認の深さより小さくてよい**（2026-12-23 の P-T13b の 3b で改めた。以前は `confirmations − 1` 以上）。これより深い祖先は、履歴の contract（EIP-2935）で読む。本番の値 4 では、確認の深さ 20 の取り込みも履歴の contract の道になる。**信頼の置き方の変化**: 親を辿る道は block の header だけに頼るが、履歴の contract の道は、RPC が contract の状態を正しく実行して返すことに頼る（遠い祖先では、以前からこの道）。オーナーが受け入れた。どの道でも残すもの: 正規の hash への固定、起動の時の履歴の contract の確かめ、0 でない hash、目当ての block の hash と高さの一致、取引がその block にあること、anchor の読み直し、独立した 2 回目の観測、確かめられない時は受け入れないこと。
  - **`witnessLogWindowBlocks`**（P-T13b の 3d）: 確定の block に固定した見届けの探索だけが使う。決済の時の探索・取り込みの見直しは `logWindowBlocks` のまま（残りの時間が短いことがあるため）。探し切れなかった時の扱い（格上げ）は変えない。
- 起動時（FR-P6）: `eth_chainId` が束の値でない・答えが無ければ起動しない。頭の block の時刻と時計の差が許容を越えていれば起動しない。USDC の proxy の実装が `expectedImplementation` と違えば起動しない。**proxy と実装の bytecode の hash**（P-T13b の 12。束の `usdc.codeHashes`。段階 A の束の値は、P-T13a で 4 つの入口から読んで一致した値）: 実装の slot を読んだのと同じ頭の block の hash に固定して `eth_getCode` で読み、keccak256 が束の値と違う・code が無い・形が違う時は起動しない（`code_mismatch`）。読めない時も起動しない。**これは、起動の時点で中身が入れ替わっていないことだけを確かめる。** P-T0 (4) の中身の前提（入れ替えは管理者だけ、など）を確かめ直すものではなく、起動の後の入れ替えを防ぐものでもない（動いている間は、読み取りごとの実装の slot の照合が守る）。
- 全ての読み取りは残りの期限（単調な時計）で縛る。再試行は「まだ」の読み直しだけ。

**つながりの確かめ（全ての判定の土台）**: 複数の読み取りをまとめて送っても、同じ見え方から答えが返る保証は無い（JSON-RPC の batch は順序も同時性も決めていない）。そこで:

- **義務**: 先に anchor（頭、または `finalized` の block の番号と hash）を得る。取り込みの block `(b, hb)` が、その anchor の祖先であることを、検証できる形で確かめる。受け入れの根拠にする状態・storage・log の読み取りは、確かめた hash に固定する（番号では読まない）。番号の範囲での log の検索は、候補を**探す**ためにだけ使い、見つけた候補は hash に固定した読み取りで確かめ直す。
- **新しさ**: 時計との差の許容（`blockSkewToleranceSeconds`）は `latest` の anchor にだけ掛ける。`finalized` の anchor は古くて当たり前なので、この許容を掛けない（確定の検査では、別に読んだ `latest` の新しさで、RPC が止まっていないことを確かめる）。
- **手段**（タスク 3 で実測して決める）: (i) 近い取り込みは、anchor から `parentHash` を辿る（`maxAncestryBlocks` まで）。(ii) 遠い取り込み（確定の検査、古い取引の返金）は、回ごとに上限を決めて少しずつ辿り、確かめ済みの点から続ける。または、anchor の hash に固定した読み取りで過去の block の hash を得る仕組み（EIP-2935 の履歴の contract）を、届く範囲ごとに繰り返す【未確認: Base で使えるか、届く範囲】。batch は速さのためにだけ使ってよい。
- **倒れる向き**: 確かめられない間は、発行の道は「まだ」、見届けは未決着、返金の予定は作らない。

**実装が変わっていないことの確かめ**: 義務は「取り込みの取引が実行された時の実装が、承認した実装だった」と言える証拠。前提（記録する）: この proxy の実装は、`Upgraded(address)` を出す操作でしか変わらない【調査。タスク 3 で proxy のコードを読んで確かめる。成り立たなければ別の手段を決めるまで発行を禁じる】。この前提の下で、(1) 取り込みの block の親と、取り込みの block で実装が承認した値、(2) 取り込みの block に proxy からの `Upgraded` の log が無い（block の hash で絞った `eth_getLogs`）、(3) anchor でも承認した値、を確かめる。同じ block の中で変えて戻す操作は (2) で落ちる。確定の検査と返金の読み取りにも同じ検査を掛ける。

### 2.3 確かめる内容

対象: 束縛した authorization の `(from, nonce)`、受取先 `payTo`、額 `value`、資産 `asset`（USDC の proxy）。

**前提（contract に固有。記録する）**: Base の USDC は proxy で、実装は FiatTokenV2_2【調査】。`transferWithAuthorization`・`receiveWithAuthorization` は、authorization を使用済みにして `AuthorizationUsed(authorizer, nonce)`（indexed 2 つ、data なし）を出し、続けて `Transfer` を出す。取り消しは `AuthorizationCanceled` を出し nonce を使用済みにする。有効期間は `validAfter < block の時刻 < validBefore`（両端とも含まない）。Router が求めるのは「その nonce で、払った者から受取先へ、その額が動いた」という効果で、メソッドの別はチェーンからは見ない。`authorizationState` が真であることだけでは成立にしない。

**log の読み方（厳密）**: 発行元が承認した proxy のアドレス、`removed` でない、`transactionHash`・`blockHash` が receipt と同じ、topic は各 32 バイト、アドレスの topic は上位 12 バイトが 0、`AuthorizationUsed` は topics がちょうど 3 つで data が空、`Transfer` は topics が 3 つで data がちょうど 32 バイト。合わない形は「食い違い」。

**1 つの候補の取引 `C` の観測**（最初の hash にも載り直しの hash にも同じ）:

1. anchor: `latest` の block `H`（番号・hash・時刻）。`H` の時刻と時計の差が許容の内。
2. `C` の receipt: `transactionHash` が `C`、block の番号 `b`・hash `hb`、`status`。
3. 深さ: `H.number − b + 1 ≥ confirmations`（取り込みの block を 1 と数える）。
4. つながり（§2.2）: `H` から辿って着いた block が、hash `hb` で番号がちょうど `b`。各段は、求めた hash の block が返り、番号がちょうど 1 減ること。
5. 実装（§2.2）。
6. 状態: `authorizationState(from, nonce)` を `H` の hash に固定（正規であることを要求）して読む。
7. log: `(from, nonce)` に一致する `AuthorizationUsed` と `AuthorizationCanceled` を数え、`AuthorizationUsed` の直後（同じ発行元の次の log）の `Transfer` を読む。

観測の分類（**上から順**）:

| 順 | 観測 | 分類 |
|---|---|---|
| X | 実装の確かめが通らない | 前提が崩れた → `unknown`（`source_evidence_assumption`）。配備の全体の停止に入り、新しい決済も発行も始めない。解くのは停止中の運用者の道具だけ（§2.4 の「停止」。実装で変えた: P-T5b・P-T5c） |
| a | 取り消しの log がある／一致する `AuthorizationUsed` が 2 つ以上／一致する `AuthorizationUsed` はあるが直後の `Transfer` が合わない／log の形が崩れている／**receipt が失敗なのに一致する log がある**／6 が偽なのに一致する log がある | 食い違い → `unknown` |
| b | receipt が成功、2〜4 と 6（真）が成り立ち、一致する `AuthorizationUsed` がちょうど 1 つで直後の `Transfer` が `from → payTo`・`value` | 受け入れ候補 |
| c | receipt が失敗か成功で、一致する event が 1 つも無い | 無関係。`C` を「観測」として残す（別名にはしない） |
| d | receipt が無い、深さが足りない、辿れない、読み取りが互いに合わない | まだ（その回は捨てる） |

**書く直前の確かめ直し**: 受け入れ候補になったら、新しい anchor `H2` を読み、**1〜7 の全部**をもう一度通す（時計の差、同じ `b`・`hb`、同じ log の位置と中身を含む）。通った時だけ `source_settled` を書く。1 回目と違う結果は「まだ」ではなく食い違い。

**進め方**（facilitator が成功を返した注文だけ。段階 A に「認めた保留」は無い。§5.4）:

1. 最初の hash `T` を `pollMs` ごとに観測する。使える時間は `budgetMs − searchReserveMs`。受け入れ → `source_settled`。X・a → `unknown`。
2. `T` が c、または 1 の時間が尽きた → 残した `searchReserveMs` の内で**載り直しの探索**。見つけた**全ての**候補を同じ観測に通す。`source_settled`（取り込みは `T′`、`T` は観測として記録）を書けるのは、**探索が完全で、X も a も d も 1 つも無く、受け入れ候補がちょうど 1 つ**の時だけ。
3. それ以外 → `unknown`（理由つき）。発行も決済もやり直さない。あとは §2.4 の「発行しない見届け」が引き取る。

**載り直しの探索**: `(from, nonce)` の `AuthorizationUsed` と `AuthorizationCanceled` を `[H.number − logWindowBlocks, H.number]` で、`logChunkBlocks` ごとに番号の小さい順に `eth_getLogs`。`(blockHash, logIndex)` で重複を除く。どれかの範囲が error・打ち切り・食い違いなら不完全。

### 2.4 記録の遷移

**journal の初期化と印**（配備の履歴を失ったことを、新しい配備と取り違えない）:

- 初期化は別の操作（道具 `tools/journal-init.ts`）。まだ無いファイルに、最初の行 `journal_feature { name: "inbound-evidence", v: 1, deploymentId, environment, network, asset }` を書く。`deploymentId` は初期化の時に作る乱数。
- mainnet の設定は `deploymentId` を持つ。**通常の起動は、journal が無い・空・最初の行が違う・`deploymentId` が設定と違う時は起動しない**（【事実】今は無いファイルを黙って作る、`journal.ts:321-330`）。パスの間違い・mount の欠け・空への切り詰めは、こうして起動の失敗になる。
- **行の境でちょうど切れた journal は、最初の行では見抜けない**（【事実】再生は JSON・改行・連番だけを見る、`journal.ts:195-232`。発行済みの注文が `source_settled` の直後で切れると `paid_undelivered` に見え、出した署名が返金の判定から消える）。そこで **進み具合の控え**を journal とは別に持つ:
  - 義務: journal の「最後の行の連番と、そこまでの行の連鎖の digest」を、journal とは別の場所（設定で与える別のパス。初期化の時に一緒に作る）に永続させる。順序は「journal の行を同期 → 控えを同期 → その行に依る戻れない動き」。戻れない動きは、鍵の呼び出し（署名の前の記録の後）、買い手への credential の公開、返金の署名の許し。
  - 実装は、控えを**全ての行のたびに**書く（より厳しい側）。控えの書き込みが失敗したら、その journal への追記は止まり、次の起動が「journal が先」として扱う。（実装で変えた: P-T4a）
  - 起動時: 控えが無い、journal が控えより短い、控えの連番の所の digest が合わない → 起動しない（journal が控えより 1 行以上長いのは、同期の間に落ちた正常な場合として受け、控えを進める）。
  - 控えの置き場所（別の volume・別のホストに置くか）と、復元の時の扱いは I-4 で決める。この増分では、別のパスと上の順序・検査までを作る。journal と控えを同時に同じ所まで巻き戻されると見抜けない（§11）。
- 復元（バックアップから戻す）の設計と承認の門は I-4。
- 印のある journal を、証拠の無い構成で開いたら起動しない。印のある journal では、署名を返す形の `created` は必ず `handover.evidence: 1` を持つ（無い行は書かず、再生で見つかれば起動を拒む。下の「鎖」。実装で変えた: P-T4b）。印は `termsFingerprint` にも入れる。この行を知らない旧い版が同じ journal に書けないことを、タスクの最初に確かめて手段を決める【未確認】（義務: 旧い版は起動に失敗する）。

**足す行**:

| 行 | いつ | 中身 |
|---|---|---|
| `created`（欄を足す） | 作成 | `handover.evidence: 1`、この注文で署名に使う署名者のアドレス（`outboundSigner`） |
| `source_credential_bound`（欄を足す） | 束縛 | 既にある欄（`validBefore` など）に加えて `network`・`asset`・`from`・`nonce`・`to`・`value`・`validAfter`。時刻は秒の整数の 10 進の文字列、アドレスと nonce は小文字の hex、額は 10 進の文字列 |
| `source_acknowledged`（新しい内部の状態） | facilitator の成功の応答の直後（段階 A は成功だけ） | `ackTxRef`、応答の種類 |
| `source_settled`（欄を足す） | §2.3 の後 | `txRef`、`eventId`（束縛の `nonce` の正規の形と同じ値）、`rv: 3`、`payer`、`evidence: { inclusion: { blockNumber, blockHash, logIndex }, observedHead: { number, hash }, confirmations, observed: [観測した別の hash] }` |
| `source_displaced`（新） | 記録した取り込みが正規でなくなった時 | 失われた取り込み |
| `source_realiased`（新。繰り返してよい） | 載り直しを受け入れた時 | 新しい取り込み（hash・block・log の位置）、前の取り込み。この行と、運用者が示した取引での決着は、別名の索引の全体（最後の取り込みの hash と log の位置を含む）を同じ列の中で一度に更新する |
| `handover_closed`（新。1 度だけ） | 途中で止まった注文を、発行しないまま終わらせる時 | `reason` |
| `source_reconciled`（新。1 度だけ） | 見届けの決着 | `outcome`: `finalized`／`paid_finalized`／`unused_after_expiry`／`canceled`、取り込み、確定した anchor |
| `source_reconcile_escalated`（新。1 度だけ） | 見届けが決められない時 | `reason` |
| `handover_authorization`（欄を足す） | 署名の前 | 署名する文の全体（domain・`from`・`to`・`value`・`validAfter`・`validBefore`・`nonce`）と、その EIP-712 の digest（`signingDigest`）、`orderDigest`、受信の `authKey` |
| `handover_issued`（欄を足す） | 発行 | 今の欄に加えて `signingDigest` |

**追記と再生の両方で守る鎖**（印のある journal の注文）。追記では、鎖を破る行は 1 バイトも書かない。再生で 1 つでも破れていたら、その注文だけを読めない注文にするのではなく、**配備の全体の起動を拒む**。注文だけを切り離しても、予約の消費・返金の制限・別名・予算・停止が正しく保たれることを、今は示せないため（可用性は前の設計より悪い）。（実装で変えた: P-T4b）

| 行 | 受け入れる条件 |
|---|---|
| `created` | `handover.evidence: 1` がある |
| `source_credential_bound` | `created` の後に 1 度だけ。足した欄があり、offer の受取先・額・資産と同じ。`authKey` の持ち主がこの注文（§2.5） |
| `source_pending` | 束縛の後に 1 度だけ |
| `handover_budget_reserved` | `source_pending` の後に 1 度だけ。額が §7.3 の形 |
| `source_acknowledged` | 予算の予約の後に 1 度だけ |
| `source_settled` | 直前の状態が `source_acknowledged`。1 度だけ。`rv` が 3。`payer` が束縛の `from`、`eventId` が束縛の `nonce` の正規の形。`txRef` が `ackTxRef` と同じか、`ackTxRef` が `evidence.observed` にある。証拠の形と中の値が互いに合う |
| `handover_issuance_reserved` | 状態が `source_settled` で、**発行してよい条件**（下）を満たし、`handover_closed` が無い。鍵が束縛の行から計算した形。1 度だけ |
| `handover_authorization` | 予約の後に 1 度だけ。発行してよい条件を満たす。`signingDigest` が、行の中の文から計算し直した値と同じ。`orderDigest`・受信の `authKey` がこの注文のもの。`to`・`value`・資産・domain が、記録した上流の offer と同じ。`from` が、この注文の `created` の `outboundSigner`（生きた署名では、さらに今の設定の署名者と同じこと。署名者を入れ替えた後も、前の注文の再生は前の署名者で通る） |
| `handover_issued` | 上の行の後に 1 度だけ。`signingDigest` が同じ。保管の記録（header の名前・digest・期限・大きさ）と合う |
| `source_displaced`・`source_realiased` | `source_settled` がある |
| `handover_closed` | 束縛があり、予約が無い |
| `source_reconciled` | 束縛がある。`finalized` は `source_settled` が要る。`paid_finalized` は `source_settled` が無いこと。`unused_after_expiry`・`canceled` はどちらでも。決着は 1 度だけ |
| `source_reconcile_escalated` | 束縛がある。決着の前に 1 度だけ |

**発行してよい条件（1 つの述語。4 か所で同じものを使う）**: `source_settled` を書く時、予約を書く時、署名の前の記録を書く時、鍵を呼ぶ直前（§3）。全て成り立つこと:

- 証拠が完全で互いに合う（探索が完全、X・a が無い）
- `source_displaced` のままでない（解くのは `source_realiased` だけ）
- `source_reconcile_escalated` が無い（解くのは、その後の `source_reconciled: finalized` だけ）
- 決着が `unused_after_expiry`・`canceled`・`paid_finalized` でない（`paid_finalized` が出た後は、`handover_closed` を書く前でも、`source_settled` の追記と、同じ署名での続きを断る）
- 実装の前提が崩れた状態（§2.3 の X）に入っていない
- この支払いに返金の保留が無い
- `handover_closed` が無い

発行を止める条件を見つけたら、**先にその行（`source_displaced`・`source_reconcile_escalated`・決着・`handover_closed`）を journal に書いてから**、ほかの動きを続ける。述語は store の列の中で、journal に書かれた行だけから計算する（見届けと発行の流れが別々に動いても、同じ答えになる）。

**発行の前の照らし合わせ**: 署名が返ったら、公開する前に、実際の credential を解いて、中の authorization の欄から digest を計算し直し、`signingDigest` と同じであること、署名から復元した署名者が `from` であることを確かめる。違えば公開しない（`unknown`）。`signingDigest` と文は journal に残るので、保管したファイルが期限で消えた後も、どの nonce の署名を出したかを独立に確かめられる。

印のある journal では、読めない注文を作らない（上のとおり、書く前に断り、再生では起動を拒む）。予算の予約の行も同じで、形が違えば書く時に断り、読み直しでは起動を拒む（P-T8）。testnet の journal の読めない注文は、今までどおり既存の `handoverInvalid` の扱い（発行しない、消費した同一性と返金の制限は残す、返金の区分は U）。（実装で変えた: P-T4b・P-T8）

**書き込みの遅れ**（【事実】journal の追記は、書き・同期・公開を非同期に行う、`journal.ts:290-301`）: 書き込みを期限で見捨てない。期限は書き込みを**始める前**に確かめ、始めた書き込みは、順に並んだ完了か、再起動の後の回復までは「未確定」として扱う。未確定の間は、それと両立しない結果（例: 予約の書き込みが未確定なのに `paid_undelivered`）を出さず、消費も戻さない。書き込みが遅れて終わったら、結果は書かれた行に従う（予約が書かれていれば、発行できなくても `unknown` で、消費したまま）。発行が不確かな時に保管のファイルを残す今の決まり（`handover.ts:1053-1056`）は保つ。

**再起動**:

| 落ちた所 | 再起動の後 |
|---|---|
| 束縛の後、`source_pending` の前 | 同じ credential が再び来ても、verify・settle・発行を起こさず、今の状態を返す（その要求は試みの持ち主ではない。違う credential は衝突）。止まった注文は、見届けが `handover_closed` で終わらせる。（実装で変えた: P-T5b） |
| `source_pending` | `unknown`。決済も発行もやり直さない（見届けが引き取る） |
| `source_acknowledged` | **`source_acknowledged` のまま残し、起動時に確かめ直す**: 着いていれば `source_settled` と `paid_undelivered`（発行はしない）、はっきり無い・食い違いなら `unknown`、読めなければ何も書かずに回復中の止めのまま。決済も発行もやり直さない。（実装で変えた: P-T5b） |
| `source_settled`、予約なし | `paid_undelivered`。発行をやり直さない |
| 予約・署名の前の記録あり、有効な発行なし | `unknown`。予約は消費したまま |
| 有効な発行あり | 取り直しだけ |

`source_acknowledged` と `handover_closed` を足すので、`isInterrupted`・公開の状態の対応・返金の進み具合の検査（`src/core/intent.ts:50,68-76,79-103`、`store.ts:1354-1380`）を直す。

**回復中の止め**（`recovery_pending`。新しい行の種類は無い）: 再起動の時、確かめ直しの対象を 1 つの関数で出す: (a) 受け付けの行で終わる注文（決済の確かめ）、(b) 決済の行があり確定の行が無い注文（載り方）、(c) 束縛の行があり確定の行が無い注文（見届け）。全ての対象を 1 回ずつ確かめ直し終えるまで、配備の全体で発行・決済・新しい注文を止める。対象の注文の決済・証拠・発行・見届けの行（鎖の表の行と、状態を終わらせる行）は、確かめ直しの操作だけが書ける（行の門 `recovery_owned`。ほかの所が書こうとすると断る）。保管の期限の行（`handover_credential_expired`）と返金の行は、この門の対象でない。行が書けなかった確かめ直しは、済んだと数えない。（実装で変えた: P-T5b・P-T5c）

**前提の崩れ（§2.3 の X）を見た時の停止**（実装で変えた: P-T5b・P-T5c。D より厳しい側）:

1. 待ちを挟まずにメモリの止めを立てる（下ろさない）。
2. **停止の印**を書く: 控えの名前に `.halted` を付けた別のファイル。1 行で、版・配備の id・時刻・原因の符号。Router は消さない。
3. `deployment_halted` の行を書く（記録の決まり §3）。
4. その注文の `unknown` の行を書く。

印があれば、起動も初期化も拒む（再起動では解けない）。印も行も書けなかった時は、その注文について何も書かない（受け付けの行が跡として残る）。「前提の崩れによる不明」の行があるのに停止の行が効いていない journal は、起動を拒む（`halt_unrecorded`）。解くのは停止中の運用者の道具（`tools/halt-release.ts`）だけ: lock → 印がこの配備のものか → 行を読み直す → 確定した block で実装を確かめる → 効いている停止の行があればそれを使い、無い時（印だけ・`halt_unrecorded`・前の実行が解除の行の後、印を消す前に落ちた）だけ新しい停止の行を書く → 解除の行を書く → 行と控えを同期 → 最後に印を消す。§2.3 の X の行の「解くのは、設定を直した再起動」は、この道具の操作に置き換える。

**見届け**（読むだけ。署名も決済もしない。発行の状態とは独立）:

対象は、印のある journal の、**束縛のある全ての注文**。仕事は 2 つあり、**互いに独立の義務**として、追記の時に列に入れ、起動時は journal からそれぞれ作り直す: (1) 支払いの決着（決着の行があれば終わり）、(2) 途中で止まった注文を終わらせること（注文が終わった状態になれば終わり。決着が先に出ていても残る）。判定は全て §2.2 の「つながりの確かめ」と「実装の確かめ」を通したものだけを使う。

- **途中で止まった注文を終わらせる**: 束縛があり、まだ終わっていない注文（束縛の直後に落ちて買い手が戻らない、など）は、次のどちらかの時に、`handover_closed` を書いて終わった注文にする: (a) `acceptBy` と offer の期限を過ぎた（`expired_unsettled`）、(b) 決着が出た（`paid_finalized`・`unused_after_expiry`・`canceled`。authorization はもう使えないので、期限の前でも閉じる。`reconciled_without_settlement`）。書くのは store の列の中で、進行中の購入が無いことを確かめてから。`handover_closed` の後は、同じ署名での続き・決済・発行を全て断る。買い手がもう一度来なくても終わる。元の facilitator の結果は別の欄に残す。
- (A) `source_settled` のある注文:
  - `finalized` の anchor `F` が `F.number ≥ b` で、取り込み `(b, hb)` が `F` の祖先、receipt がその block を指し、`F` に固定した `authorizationState` が真、実装の確かめが通る → `source_reconciled: finalized`。
  - 確定の前に、取り込みが最新の anchor の祖先でなくなった・receipt が消えた → **`source_displaced`**。この間、予約・署名の前の記録・署名は進めず、決済済みとも言わない。§2.3 の探索と観測で受け入れ候補が見つかれば `source_realiased`。発行済みの署名の取り直しは今の決まりのまま通す。
- (B) `source_settled` の無い注文（`unknown`・拒否・`not_sent`・`handover_closed`）: **発行しない見届け**。束縛した authorization は `validBefore` まで生きているため。
- (A)(B) 共通の決着（`F` の時刻が `validBefore` 以上になってから）:
  - `F` で `authorizationState` が偽 → `unused_after_expiry`（(A) で発行済みなら Router の損。オーナーの決定 Q10）。
  - 真で、確定した取り消しの log → `canceled`。
  - 真で、確定した取り込みが、§2.3 の 2・4〜7 を `F` を anchor にして満たす（1 の新しさと 3 の深さは掛けない。§2.2）→ (A) は `finalized`、(B) は **`paid_finalized`**。
  - 真だが探索の範囲に見つからない、証拠が食い違う → `source_reconcile_escalated` を 1 度書き、低い頻度で読み続ける。**運用者が取引の hash を示せば、同じ確定の検査を通して決着を書ける**（運用者の口の操作。Router が読んで確かめ、示された値は手がかりとしてだけ使う）。口は `POST /operator/handover/reconcile` とコマンド `refunds reconcile`。答えは決まった語だけで、行が書けなかった時は `journal_failed`（409）を返す。引き上げを `escalated` と答えるのは、行が書けた時だけ。（実装で決めた: P-T5c）
- **`paid_finalized` は返金の事実を作る**: 決着の行が、版 3 の返金の事実（network、取り込みの hash、払った者、`authKey`、束縛の行の受取先と額）を持ち、store はこの行で返金の索引と候補の一覧に入れる（【事実】今は `source_settled` の時だけ索引に入り、`source_failed` の注文は一覧から外れる、`store.ts:1517-1529,1819-1826`）。発行の道には決して入らない。

**外への見え方**（義務はここで決め、全ての状態の対応表はタスク書で書く）: 【事実】今は `source.txRef` が空でなければ、決済済みの受信として見せ、成功の `PAYMENT-RESPONSE` を返しうる（`handover.ts:294-313`、`handover-entry.ts:155-163`）。印のある注文では、決済済みと言ってよいのは「`source_settled` があり、`source_displaced` のままでなく、決着が `unused_after_expiry`・`canceled` でない」時だけ。受け付けただけ・途中で落ちた・載り直しの途中・格上げ中は、決済済みと言わない。確定した支払いと、失われた決着は別の符号で見せる。診断の符号は数を決めた一覧にし、診断（HTTP の error・stderr・返金の一覧）と、権利の無い相手への表示には、facilitator の応答の中身・token・上流の URL・署名を出さない（権利のある取り直しは、今までどおり credential を返す）。

### 2.5 支払いの同一性（FR-P8・P13）

- 【事実】発行の予約の鍵は `sourceRail|network|txRef|eventId`（`handover.ts:968`）。署名の digest の照合は同じ注文の中だけ（`:1423-1435,1496-1510`）。
- 印のある journal でだけ働く **authorization の持ち主の索引**（永続）: `authKey = eip3009|network|asset|from|nonce`（小文字）。`source_credential_bound` を追記する時、store の列の中で「持ち主が無い → この注文」「この注文 → 続き」「別の注文 → 断る（`credential_conflict`）」を原子的に決める。verify と settle の前。再生でも同じ索引を作る。
- 印のある journal の予約の鍵は `x402-auth|network|asset|from|nonce`（hash を含まない）。この journal には旧い形の鍵は無い。
- 秘匿購入は、証拠を有効にした構成に存在しない（§0）。testnet の journal の鍵と流れは今のまま。

### 2.6 返金の側（FR-P14）

【事実】返金の鍵と保留は `network|取引の hash` の 1 つ（`inbound-key.ts:10-33`、`store.ts:1434-1445`）。索引に無い hash の申告は、ほかの条件が通れば兄弟なしで予定を作れる（`refund-eligibility.ts:310-327`）。記録の版は 1 と 2。運用者の口は道具とは独立に要求を受ける。発行した署名が「送金なしで取り消された」という結果は、渡された申告だけで受ける（`refund-eligibility.ts:245-252`。手作業の信頼の境界として `docs/refund-design.md` に書かれている）。送金そのものは Router の外で行う。

塞ぐ競合: 取引 `T` で発行 → reorg で `T′` に載り直し → 見届けが記録する前に `T′` の申告が来る → 索引は `T` しか知らず、発行済みの検査をすり抜ける。

印のある journal での決まり:

- **受信の側は Router が読む**。運用者の口が予定の要求を受けたら、要求の中の同一性は使わず、`EvmEvidenceReader` で申告の取引を読む（確定した anchor、§2.2 のつながりと実装の確かめ）。取引が確定していること、proxy の log から**その取引の全ての** `AuthorizationUsed` の同一性の集合を取り出せること、返す対象（`authKey` と、その直後の `Transfer` の log の位置）がちょうど 1 つに決まること。対象の `Transfer` の受取先は、持ち主の注文があれば束縛の行の受取先、無ければ store が持つ受取先の履歴（【事実】`main.ts:830-851`、`store.ts:1642-1645`）に入っていること（設定を入れ替えた後の、前の受取先への支払いも扱える）。どれかが欠ければ予定を作らない。確かめない道は残さない。
- 集合の各 `authKey` を持ち主の索引で引く。持ち主の注文は全て兄弟として、既存の決まりを通す。取引の hash での兄弟の検査も残す。
- 持ち主の注文の見届けが決着していない時は予定を作らない。返してよいのは、決着が `finalized`・`paid_finalized` の時だけ。
- **送信の側も Router が読む**。兄弟の注文に、署名の前の記録（`handover_authorization`）がある時、その支払いを返してよいのは、記録した `(from, nonce)` について、確定した anchor で「`validBefore` を過ぎて `authorizationState` が偽」か「確定した取り消しの log があり、送金の log が無い」と Router が確かめた時だけ。運用者の申告だけでは放さない。
- 返金の記録に、取引の hash、選んだ対象（`authKey` と log の位置）、`authKey` の**集合**を残す。保留は集合の単位で、hash・別名・どの `authKey` でも効く。予定・署名の許し・送金の記録・取り消し・再生・発行の予約・署名の前の記録・別名の発見は、同じ列の中で順に決まる。
- **衝突は、署名の許しの前に解く**: 2 つの記録が同じ支払いに結び付く時、どちらも「署名してよい」に進めない。既に署名の許しが出た・送ったか不確か・送った、という記録の保留は、確かな解決（運用者が証拠つきで記録する）まで消えない。既に実行された送金を、事実として記録することは、衝突の中でも常にできる（嘘の無い記録を妨げない）。診断を出す。
- **1 つの取引に複数の支払いが入っている時の限界は、今のまま残す**（【事実】既存の返金の設計は、同じ取引の 2 件目以降の返金を扱わない、`docs/refund-design.md`）。取引の全体での兄弟の検査と、集合の単位の保留を保つので、同じ取引の中の 2 つの支払いが、それぞれ単独では返せる場合でも、進められるのは 1 つだけ。兄弟の 1 つに使われた署名がある時は、その取引のどの支払いも返さない。広げるにはオーナーの判断が要る（この増分ではしない）。
- 記録の版 3 を受ける（`isRefundRecordVersion` と事実の読み方。版 3 が旧い例外の道（`refund-eligibility.ts:346`）に入らないこと）。

守る不変条件は今のまま: 使える・使われた署名のある支払いは返さない。

**発行した注文の返金**:

- 実装は、兄弟の注文が**発行まで進んでいれば**（`handover_issued`）、上の送信の側の確かめが通っても返さない（返金の予定は `issued` で断る）。上の決まりより厳しい側。署名の前の記録だけの注文（鍵の呼び出しの前後で落ちた注文）は、上の送信の側の確かめで返せる。（実装で変えた: P-T5d）
- **オーナーの決定（2026-12-20）**: Router が上流に渡した署名（credential）が、使われずに期限が切れた、または取り消された注文は、手作業で返す。ただし、期限が過ぎ、**確定した block で、その authorization が使われていないと確かめた後だけ**。確かめる前は返さない。これは、方針「上流に払っていない場合だけ手作業で返す。上流に払った分は返さない」を細かくしたもの。確かめる中身は、上の「送信の側も Router が読む」と同じ（確定した anchor で「`validBefore` を過ぎて `authorizationState` が偽」か「確定した取り消しの log があり、送金の log が無い」）。
- 今のコードは、この決定の前の厳しい側のまま（`issued` で断る）。決定のとおりに返せるようにするのは、コードの別の変更で、まだしていない。それまでは、運用者の口ではこの場合を返せない（手順は `docs/mainnet-self-facilitator-runbook.md` §7）。

## 3. 期限と時計（FR-P9・P10）

【事実】`acceptBy = 作成 + acceptSeconds`、`issueBy = acceptBy + issueGraceMs`、offer の期限は `floor(acceptBy/1000) + maxTimeoutSeconds`（`handover.ts:605-608`）。authorization の有効期間は手元の時計とだけ比べ、offer より早く切れうる（`x402.ts:524-533`）。決済の直前の検査は `acceptBy` と offer の期限だけ（`handover.ts:1335-1362`）。鍵を呼ぶのは記録の後（`x402-dynamic.ts:479-489`）。proxy の待ちは既定 170 秒、drain は 300 秒。

**起動時に検査する関係**（破れば起動しない。「決済の前の仕事」= 束縛と pending の書き込み + 読み直し + verify + 予算の予約の書き込み + anchor の読み取り）:

| 群 | 関係 |
|---|---|
| G0 受け付けの窓 | `acceptSeconds × 1000 ≥ 決済の前の仕事 + 余裕` |
| G1 決済の前 | `maxTimeoutSeconds × 1000 ≥ 決済の前の仕事 + settle + 余裕` |
| G2 決済から発行まで | `settle + budgetMs + 読み直し + 発行の書き込みの取り置き + 署名の取り置き ≤ issueGraceMs`。`searchReserveMs < budgetMs` |
| G3 端から端 | `決済の前の仕事 + G2 の左辺 + 余裕 ≤ 買い手に示す待ち時間 ≤ proxy の待ち ≤ 子プロセスの drain`。買い手に示す待ち時間は、入口の説明に書く値で、設定に持つ |

**動いている間の検査**（戻れない境の直前に毎回。経過は単調な時計）:

| 境 | 直前に確かめること | 満たさない時 |
|---|---|---|
| 購入を受ける | `acceptBy` までの残りが「決済の前の仕事」以上 | 断る（何も動いていない） |
| settle を呼ぶ | 新しい anchor を読む。chain の時刻で `validAfter < anchor の時刻`（等しい時は不可）、`validBefore − anchor の時刻 ≥ settle の待ち + 余裕`。壁の時計で `acceptBy` と offer の期限の内。時計の差。上流の範囲（§4） | `not_sent` |
| `source_settled` を書く | §2.3 の確かめ直し。発行までの取り置きが残っている | `unknown` |
| 予約を書く | `issueBy` までに署名の取り置きが残っている。載り直しの途中でない。返金の保留が無い | `paid_undelivered` |
| 鍵を呼ぶ | 鍵の呼び出しと同じ同期の区間で（間に待ちを挟まない）: 署名の前の記録が書けていて控えも進んでいる（§2.4）、この段の期限の内、**発行してよい条件**（§2.4 の述語）、上流の範囲、時計の差 | `unknown`（予約は消費したまま） |

- 遅れて戻った読み取り・通信の結果は捨てる（各段は期限つきの札を持つ）。書き込みは §2.4 の「書き込みの遅れ」に従う（見捨てない）。
- 壁の時計と単調な時計の差が許容を越えたら（進み・戻りとも）、上の境で止め、新しい決済を始めない状態に入る（解くのは再起動）。
- 想定の block の間隔は大きさを決める仮定で、時間内の確認を保証しない。
- **block の時刻と確かめの窓の両立（P-T13 の公開の条件）**: facilitator の核の時刻の順の検査は、番号 N < M の 2 つの block に「時刻(M) ≥ 時刻(N) + (M − N)」（1 block に 1 秒以上）を求める。block の間隔が本当に 0.2 秒なら、続く block が同じ時刻を持ち、この検査が正しい block の組を拒む。逆に検査の前提が正しければ、確認 20 は 40 秒ほどになり、観測の窓（`budgetMs` − `searchReserveMs` = 約 22 秒）を越える。どちらかが誤り。次を全て満たすまで、本番の拒否を外さない（今の本番の値は変えていない）: (1) 続いた正規の block の番号と時刻を実測する。(2) 同じ時刻の続く block が正当なら、高さ 1 つに 1 秒の規則を「時刻は減らない」に置き換える（同じ高さの block の一致、隣り合う block の親の hash、authorization の有効な時間、正規であることの検査は残す）。(3) そうでなければ規則は残し、`budgetMs`・`searchReserveMs` と、それに依る時間の関係を出し直す。(4) `confirmations` 20 は残す（変えるのはオーナーの別の承認があった時だけ）。(5) 確定の後の探索の範囲（`logWindowBlocks`）は、確定の anchor と見込まれる見届けの遅れに合わせて決める。（P-T12 で見つけた。タスク書の「P-T13 の公開の条件」）
- 仮の値: `confirmations` 20、`pollMs` 500、`budgetMs` 30,000、`searchReserveMs` 8,000、`rpcTimeoutMs` 5,000、`blockSkewToleranceSeconds` 30、settle の待ち 20,000、`issueGraceMs` 120,000。値の組が上の関係を満たすことは、タスク 9 で実測の値を入れて確かめる（今の仮の値で満たすとは言っていない）。【調査】Base は 2026-11 から 200 ms の block、`safe` は 40〜60 秒遅れ、`finalized` は 15〜20 分遅れ。確定までの遅れは、注文の期限・上流の offer の安定・買い手の待ちに照らして記録する。

## 4. 承認した上流だけ（FR-P16b、オーナーの決定 Q12）

- 設定 `handover.upstreams`: `[{ profile, origin, path?, payTo: [...] }]`。mainnet では必須。**testnet では受けない**（この増分では testnet の動きを変えない方針のため。一覧が無い時の指紋の bytes は前と同じ。testnet で受けるかは後で決める）。（実装で変えた: P-T7）最初の一覧の中身は、生きた設定を作る前にオーナーの承認が要る（§10 D7）。
- 突き合わせ: **実際に送る URL の文字列**に対して行う。標準の解析で正規化した結果が入力と同じ文字列でなければ拒む。scheme は https、userinfo なし、origin は host（小文字）と実効の port の一致、`path` は区切り（`/`）の単位の前方一致。符号化された `/`・`\`・`.`、空の区切り、点の区切りは拒む。query は見ない。リダイレクトは追わない（【事実】既存の通信は `redirect: "error"`）。
- 掛ける場所:
  1. **3 つの読み取りのそれぞれの前**に origin と path: 注文の作成（`handover.ts:535-550`）、決済の前の読み直し（`:1273-1295`）、発行の前の読み直し。許可の外の資源には要求を送らない。
  2. それぞれの読み取りの後に、選んだ offer の `payTo` が、その行の `payTo` に入っていること。
  3. settle を呼ぶ直前（§3 の表）。
  4. **署名の前の記録を書いた後、鍵を呼ぶ直前**（`x402-dynamic.ts:479-489`。§3 の表）。
- 外れた時: 作成では断る（`upstream_not_approved`）。決済の前は `not_sent`。決済の後・予約の前は `paid_undelivered`。**予約の後は `unknown`**。
- 一覧の変更は設定の入れ替え。一覧を正規化した digest を `termsFingerprint` に入れる（一覧がある時だけ）。変更の前の未払いの注文は、既存の注文を返す道で今の一覧に照らし、外れていれば期限切れと同じに扱う。発行済みの署名の取り直しは今のまま通す。

## 5. facilitator（FR-P7、オーナーの決定 Q2）

### 5.1 決定: Router 専用の自前の facilitator（2026-12-16、オーナー）

受信の facilitator は、Router に組み込みの EVM facilitator（`tools/evm-facilitator.ts`。testnet の 4 チェーンで稼働中）を Base mainnet 向けに広げて使う。**利用者は Router だけ**で、他者には開けない。信頼する範囲（応答だけを信じず、Router が §2 で成立を確かめる）と、止まった時の扱い（受信を止める。自動で切り替えない）は変えない。

- 理由: 送信・失敗の診断・復旧を自分で握る。1 件ごとの実費の記録が取れる。受信の側の決済を第三者に預けない（製品の約束との一貫性）。応答の形が自分のコードで決まる（第三者の「保留」の形は未確認だった）。
- 費用は得にならない【調査。2026-12-14、公開 RPC の読取だけ。過去 30 日の 2,392 件の標本、180 区間のうち 41 は読めず】: 決済 1 件の実費は中央値 0.00144 USD、95% 点 0.00162、99% 点 0.00221、最大 0.0152（手数料 0.003 USDC の 48%・54%・74%・5.1 倍）。gas は約 86,500 でほぼ一定、gas の値段は中央値 0.010 gwei（最小 0.006、最大 0.116）、L1 の手数料はふつう全体の 0.3%。別の標本で、失敗は 993 件中 1 件。過去の値は上限を保証しない。
- 代わりに負うもの: gas を持つ鍵が 1 本増える。gas の補充、詰まった取引、RPC の障害、記録の復旧は SubEtha の責任。
- 使わないもの: protocol の settle facilitator（注文を結び付ける仕組みと一体で、外す設定が無い。将来の有料の製品の候補として残す。2 つを今まとめない）。
- この増分で作らないもの: 他者の利用者・登録・任意の受取先、課金・利用者の管理・公開の費用の口、まとめ送り、手数料の自動の付け替え（取引の置き換え）、ほかの facilitator への自動の切り替え、gas と送信用の USDC を 1 つの口座にまとめること。
- 見え方の限界（§11）: 段階 A は素の USDC なので、「買い手 → Router」と「Router → 上流」の 2 本は chain から誰でも結べる。自前にして減るのは、第三者の手元に集まる記録（Router の IP と口座の身元、chain に載らなかった試み）。送信に使う RPC の事業者は Router の IP と取引を見る。上流の側の facilitator は Router が選べない。

### 5.2 mainnet 向けに直すこと

【事実】は `tools/evm-facilitator.ts`（以下 F）を読んだもの。mainnet の動きは「mainnet の形」（定数の束から渡す。§1.1）でだけ変え、testnet の動きは変えない。

| 点 | 今の姿【事実】 | mainnet の形 |
|---|---|---|
| 対象の network | testnet の集合に限る（`src/shared/self-facilitator.ts:10`、F:872・1959・2196・2672）。同じ集合を Router の loopback の例外も使う（`main.ts:1316,1360`） | mainnet の形は `eip155:8453` だけを受け、testnet の network と混ぜたら起動しない。testnet の形は 8453 を拒む。Router の loopback の例外は、束が示す 1 つの origin と 8453 の組にだけ広げる |
| 額の上限 | 20,000（F:123,500） | 103,000（上流の上限 + 手数料。§7.3）。束から |
| 守りの対象 | 残高の検査・準備の門・保留からの復帰・遅らせた chain の確認は Base Sepolia だけ（F:101-103） | 8453 は全て対象。ただし保留からの復帰は無い（下の「累計の上限と残高」の引退。実装で変えた: P-T9b） |
| 起動 | Base の chain id の確認は listen の前に裏で始まるが、結果を待たない（F:1015-1032,1706,2384-2386,2556-2557）。未確認の間は使えないが、起動は成功する | chain id・頭の新しさ・USDC の proxy と実装・gas の署名者のアドレスが設定と同じ、を確かめてから listen する。通らなければ起動しない |
| 認証 | 秘密は URL の path（F:1762-1782）。秘密を含む URL を起動側が組み立て（`remote-mcp.ts:223`）、Router の設定と env に渡し（`:327,366`、`remote-mcp-config.ts:1335`）、設定ファイルに書く（`:693`）。bind は `127.0.0.1` か `0.0.0.0`（F:1871-1872） | 秘密は header（`Authorization: Bearer`）。URL には入れない。bind は `127.0.0.1` だけ（`0.0.0.0` は拒む）。Router には URL を設定の表で、token を env で渡す。呼び出し側の名前（`router`）を記録に残す |
| 送信 | `writeContract` で送り、hash は送った後に分かる。取引の nonce は指定せず、記録もしない。送る前の記録（`submit_intent`）に hash が無い（F:1461-1536,2346-2358）。その間に落ちると、hash の無い意図が残り、運用者の判断になる（F:1727-1744） | 取引の nonce を明示し、手元で署名して hash を計算し、**nonce と hash を記録（同期）してから**送る。署名済みの生の取引は保存しない。自動の送り直し・置き換えはしない。意図の行には、署名した calldata の intrinsic gas（`intrinsicGas`）も書く。署名を残さずに、起動の時の復旧で receipt の gas の量の下限をちょうどに決めるため（実装で足した: P-T9c） |
| 復旧 | hash の無い意図は解けないことがある | **買い手の支払いの結果と、自分の取引の結果は、別々の事実として決める**。(1) 買い手の支払い: **mainnet では、ほかの取引による実行を確定にしない**。動いている間は、自分の取引の記録が無いまま、すでにほかの取引が使った authorization の決済に、常に 500 `authorization_used_unmatched` を返す（自分の取引が失敗として記録済みなら `submission_reverted`）。起動の時は買い手の側を `used_elsewhere_unverified` と記録し、確定にしない。買い手の支払いの成否は、Router の見届け（§2.4）が確定した block の証拠で決める。「使われていない」も確定にしない（期限の後の未使用を、facilitator は確定できない）。（実装で変えた: P-T9c。証拠の辻褄の指摘が尽きず、誤った確定の害が大きいため）(2) 自分の取引（記録した hash と nonce）: receipt がある（記録した hash と署名者に一致）→ その結果と実費。receipt が無く、署名者の chain 上の nonce が進んでいない → **未解決のまま**（落ちる直前に送ったのか、送っていないのかは区別できない。送った取引は、authorization の期限の後に取り込まれて失敗し、gas を払うことがある）。gas の予約を保ち、この署名者の新しい送信を止める。nonce が進んでいるのに receipt が無い、証拠が食い違う・古い・読めない → 同じく止めて、運用者の突き合わせ。**期限が過ぎたことだけでは、nonce の使い回し・予約の解放・「送っていない」の判定をしない**。止めを解くのは、確かな証拠（その nonce を使った取引の確定した receipt）か、別に決める保守的な運用者の解決（記録に理由を残し、予約は実費の上限として数えたまま）だけ。**実装の決まり**（実装で変えた・足した: P-T9c）: (a) **先に決めてから書く**: 全ての取引の結果・買い手の側・nonce の確かめを決めてから、結果の行をまとめて書く。拒めば 0 行。説明のつかない nonce の進み・記録した結果の変化・読み取りの失敗・食い違う証拠では起動しない。**未解決の意図**の receipt はあるが結び付けられない時（L1 の欄が欠けて費用を決められない時など）は、起動を拒まずに、その取引を未解決のまま止めて予約を保つ。**すでに結果を記録した**取引の receipt を読み直して、費用の証拠が欠けた・読めない形の時は、起動を拒む（一時の `receipt_incomplete`。読めて記録と違えば恒久の `receipt_changed`）。(b) **自分の receipt に結び付けた結果だけを 200 にする**: この process が自分の receipt に結び付けた鍵（`ownBound`）の決済だけを成功と答える。記録はあっても結び付けていない確定の行は、ほかの取引による実行と同じ扱い（500）。(c) receipt の結び付け: hash・署名者・宛先・種類・gas の量（`intrinsicGas` 以上、上限以下）・値段・log の全ての欄・正規の block。成功した自分の取引の block の時刻は `validAfter < 時刻 < validBefore`（両端とも厳密。`validBefore` と等しければ食い違い）。確定まで求めるのは起動の時の未解決の取引の復旧だけ |
| 検査の順 | 使用済みの照合が、条件の完全な検査より前（F:1320-1326） | 不変の同一性と方針（network・資産・domain・受取先・額）を先に確かめてから、照合の成功を受ける。期限の切れた authorization の照合はできるまま。mainnet の形の条件の検査は、`extra` の鍵 `entry` が値 `"handover"` の時だけ受ける（Router の印のある offer がこの鍵を持ち、requirements と accepted に写すため。値が違う・ほかの鍵は今までどおり 400 `unexpected_extra_key`。testnet は前のまま）。（実装で変えた: P-T12） |
| gas の見積もり | 予約 = `gasLimit × maxFeePerGas + L1 の固定の見積もり`。L1 の見積もりは Base Sepolia 用で、上限ではない（F:86-90,1424）。復旧の注釈は「実費は予約を超えない」と仮定している（F:1721-1725） | L1 の分は、送る前に chain の oracle から上限を読む【未確認: Base mainnet での読み方。タスクで確かめる】。実費は実行分と L1 の分を分けて記録し、L1 の欄が無い時は「見積もり」と印を付ける。実費が予約を超えた・欄が無い時は、新しい送信を止める（保留）。誤った仮定を直す |
| gas の値段の上限 | Base Sepolia の既定は 1 gwei で、env で変えられる（F:157-163） | 承認した値（§7.3。仮に 0.02 gwei）。超える間は、準備ができていないと答え、この facilitator は送らない（下の「gas が高い時」）。値は env ではなく定数の束（`STAGE_A_APPROVED.gas`）から facilitator が自分で取る（実装で変えた: P-T10） |
| 累計の上限と残高 | env の上限を journal に書き、起動のたびに照らす。補充は停止中だけ（F:1678-1685,2648-2721）。準備の条件は 20 件分の余裕（F:106） | 値は承認した ETH の上限（§7.3）で、env ではなく束から取る。方針の digest を journal の印に書き、方針が変わった起動は印の違いで断る（P-T10）。余裕は 5 件分（L1 を含む）。**残高の食い違いを見たら引退**: 残高が期待する幅の外、または幅が負になったら、その場でメモリの止めの印を立て（この process は以後受け付けない）、書き込みの列の中で、前に並んだ行を全て写した後の幅でもう一度比べる。それでも説明できなければ保留の行を 1 行書き、その journal と署名者は以後、起動も受け付けもしない。列の中の幅で説明できた時は、行を書かず（引退しない）、この process だけが閉じたままで、次の起動がもう一度比べる。**外す道具は無い**（運用者の解決では解かない）。続けるには、新しい署名者と新しい journal で配備し直す。保留の行が書けなければ、その process は以後全てを 503 で断る。（実装で変えた: P-T9b。保留を外す道に抜け道が続いたため） |
| 準備ができていない時の verify | HTTP 200 で `isValid: false`・`facilitator_not_ready`（F:1637-1638）。Router は無効な署名と同じに読む（`x402.ts:440`） | 503 で返す。Router の読み方は §5.4 |
| journal | 追記と同期、排他の lock、起動時の再生（F:2089-2129,2433-2466） | mainnet 専用の場所。最初の行に配備の id・chain・token・署名者・方針。Router と同じ「進み具合の控え」（§2.4）で、行の境で切れた journal と巻き戻しを起動時に拒む。実装の形（実装で決めた: P-T9b・P-T9c。行の種類は足していない）: 印は既存の最初の行 `gas_cap_init` に 3 つの欄（`deploymentId`・`asset`・`policy`）を揃えて足し、chain と署名者は既存の欄が兼ねる。保留の行に、まだ送っていない意図の鍵（`unsentKey`）を書く。書式は記録の決まり §9。ファイルの journal の書き込みは、全てのバイトを書けるまで繰り返す（testnet にも効く。§0） |
| 記録 | 1 件ごとの gas は合計だけ。遅れは診断のファイルにだけ（F:1552,1567,767-786） | 1 件ごとに、結果・実行の gas・gas の値段・L1 の分・遅れ・呼び出し側を、費用の記録に残す（鍵・署名・token は入れない）。値付けの材料 |
| RPC | 既定の公開 RPC がある（F:136-142） | env で必須（既定なし）。**Router が成立を確かめる RPC（§2.2）と別の事業者**であること。起動側が 2 つの URL の host を比べ、同じなら起動しない |
| 鍵 | 起動側が自分の env の `SUBETHA_EVM_FACILITATOR_KEY` を読み、子に `EVM_FACILITATOR_KEY` として渡す。Router の子には渡らない（`remote-mcp.ts:109-110,201,226,387-388`） | ETH だけを持つ専用の鍵（Router の送信用・受取先・返金・testnet のどの鍵とも別）。渡し方は §10 D5 |

**送る前の順序**（facilitator の journal は、Router のものとは別の印と別の控えを持つ）: 意図の行（nonce と hash を含む）を同期 → facilitator の控えを同期 → 準備の条件を**その場で読み直す**（列の待ちと書き込みの後。【事実】今の準備の値は 5 秒まで使い回す、F:108,1038-1059）→ 送る。控えの書き込みが失敗・遅れ・不確かなら送らない。上限を上げる行と運用者の解決の行も、同じ順序で残す。復旧の時の receipt は、記録した hash と署名者に結び付けて読み（【事実】今の読み方は hash と block の hash を捨てる、F:2285-2294）、置き換え・載り直し・gas の勘定の変化を見抜ける証拠を残す。

**gas が高い時**: 値段の上限は、送信に使う見積もり（`maxFeePerGas`。優先分と見積もりの余裕を含む）に掛ける「受け付けの方針」で、黒字の保証ではない（ETH の値段・gas の使用量・L1 の分は別に動く）。上限を超える間、**この facilitator は 1 件も送らない**。ただし、買い手の authorization は、ほかの誰かが独立に実行しうる（検証の RPC に見せた後を含む）ので、「買い手の資金が決して動かない」とは言わない。その場合は §2.4 の発行しない見届けが拾う。

変えないもの: 記録を先に書く、同じ支払いの重ね合わせと指紋の衝突の検出、受取先の許可の一覧（mainnet は Router の受取先の 1 つだけ）、network ごとの直列、確かめずに送り直さないこと、成功は「receipt と、ちょうど 1 つの一致する `Transfer`」の後だけ（F:1562-1583。確認は 1 つ。その先の深さは Router が §2 で見る）。

### 5.3 比べた第三者の候補（参考。使わない）【調査。2026-12-14 の読取。料金・審査・稼働の目標・応答の形は各社の公開の文書の要約】

| | 認証 | 料金 | 審査 | settle の応答 | 読めなかったもの |
|---|---|---|---|---|---|
| Coinbase CDP | API key から作る短命の JWT | 月 1,000 件まで無料、以後 1 件 $0.001 | 払う側・受ける側を制裁と取引の危険で審査 | 確認を待つ。間に合わないと「保留」と hash。SLO を公開 | 利用規約（取得できず）、`/supported`（認証が要る） |
| PayAI | 受取先ごとに 1,000 件まで不要、以後 JWT | gas + 30%（当日 1 件 $0.00126） | 記載なし | 同じ形で「保留」あり。確認の深さは書かれていない | 利用規約、障害の記録 |
| Circle | API key（試用は受取先の鍵の署名） | 記載なし | 両方を審査 | 取り込み・receipt・Transfer を確かめて返す | 料金、標準の API との互換 |

### 5.4 応答の扱い

Router は、facilitator の**応答の決まり**（版つき。段階 A は「自前・版 1」の 1 つだけ）に従って読む。決まりは定数の束に持ち、自前の facilitator の試験と Router の試験が同じ表を使う。認証の token は、束が示す 1 つの origin の verify と settle にだけ付ける。**「保留でも発行に進む」形は、段階 A では持たない**（自前の facilitator は、決めた期限の中で receipt を待って答える。§2.3・§2.4 の「認めた保留」は、段階 A では空で、`source_acknowledged` を作るのも再生で受けるのも成功の応答だけ）。払った者と nonce は、どの結果でも手元の束縛の行から取る（【事実】今は、送った支払いの写しから、成功の時にだけ取る、`x402.ts:449-474`）。facilitator の期限は、Router の settle の待ちの内側に、通信の余裕を残して収める（列の待ち、検証、手数料の読み取り、署名、2 つの書き込み、送信、receipt の待ちを含む。【事実】今の F は 10 秒で、送る前に 6 秒の残りを要る、F:176-180）。遅れた・あいまいな結果は `unknown`。この節の決まりは証拠を要る注文にだけ掛かり、testnet の adapter の今の動きは変えない。

**verify**（【事実】今は 200 以外・形の崩れを「無効な署名」にまとめる、`x402.ts:437-441`。上から順）:

| 順 | 応答 | 結果 |
|---|---|---|
| 1 | 形が崩れている、欄が食い違う（`isValid: true` と拒否の理由の両方、払った者の違い） | 決済を始めず `not_sent`（`source_verify_unavailable`） |
| 2 | 200、`isValid: true` | 続ける |
| 3 | 200 で `isValid: false`、または 400 で、理由が「署名・条件が無効」の一覧にある（F の `identify`・`checkBinding` の理由と、検証の結果） | 拒否（`verify_failed`） |
| 4 | それ以外（503 `facilitator_not_ready`、502 `verify_unavailable`、一覧に無い理由、時間切れ、通信の失敗） | 決済を始めず `not_sent`（`source_verify_unavailable`） |

**settle**（上から順に当てはめ、最初に合った行だけ）:

| 順 | 応答 | 結果 |
|---|---|---|
| 1 | body が JSON でない、形が崩れている、欄が食い違う（`success: true` と理由の両方、払った者・版の違い、`network` が無い・違う） | `unknown`。発行しない |
| 2 | 状態 200、`success: true`、`network` が一致、`transaction` が 32 バイトの hex | `source_acknowledged`（成功）→ §2.3 |
| 3 | `success: false` と `network` と理由があり、「400 で、理由が『未使用と読み直して断った』の一覧（F の `refuseIfStillUnused` の理由と、条件の検査の理由）」か「503 で、理由が『送る前に断った』の一覧（`network_unavailable`・`network_held`・`queue_full`・`queue_timeout`）」 | 拒否。意味は「**この呼び出しは、新しい送信を始めなかった**」まで（前の呼び出しが送っていないことは言わない）。**発行の道には入らない** |
| 4 | それ以外（500・502・504、一覧に無い 503、時間切れ、通信の失敗。`send_outcome_unknown`・`receipt_timeout`・`transaction_reverted`・`transfer_mismatch` などを含む） | `unknown`。発行しない |

- 【事実】今の F は、失敗の応答に取引の hash を付けない。400 のうち、形の検査で返すもの（F:1606,1802）は `network` を持たず、authorization の状態も読んでいないので、1 に当たる（`unknown`）。記録からの答え直しには、hash が無い時に空の文字列を返す守りの分岐がある（F:1590。ふつうの決済と復旧は hash を記録する）。空なら 1 に当たる。
- 決まりの全体（状態・body の欄・理由の組ごとの読み方、欄の有無と検査、理由の無い無効の扱い = 形の崩れ）は、タスク 1 で表にして、facilitator と Router の両方の試験で固定する。x402 の protocol の版（2）は、この非公開の決まりの版（1）とは別に、要求の側で確かめる（【事実】今の応答には版の欄が無い、F:806-812）。
- 3 の「拒否」は、ほかの誰かがあとで同じ authorization を実行しないことを意味しない。3・4 で止まった注文も、束縛があるので §2.4 の「発行しない見届け」の対象。
- facilitator が応えない時: オーナーの決定 Q2 は「facilitator が止まったら受信を止める」。この増分での読み方（§10 D1 で確認を伺う）は「**応えない間は、その回の購入を、決済を始めずに断る**」（Router は新しい決済を始めず、facilitator は送らない。ほかの誰かが authorization を独立に実行した場合は、§2.4 の発行しない見届けが拾う）。続けて失敗した時に以後の受け付けをまとめて止め、戻す仕組みは I-2・I-3 で作る。別の facilitator に自動で切り替えない。
- 認証の秘密は、渡す先を決めた経路だけで渡す（§10 D5）。

### 5.5 第三者の facilitator を代わりに使う時

この増分では作らない。規制の整理で当事者の審査が要ると分かった時などに、オーナーの承認で別に設計する。その時の条件: 利用規約（仲介の用途）、認証、標準の API との互換、保留と拒否の応答の形（文書か実測）、出典の日付つきの記録、応答の決まりの版を足すこと。不確かな・断られた支払いを、別の facilitator に回すことはしない。

## 6. 設定生成と入口（FR-P4・P11）

- `tools/remote-mcp-config.ts` に `mainnetPublicConfigOf` を足す（`routerConfigOf` には触れない）。
- 実行の入口（`tools/remote-mcp.ts` の `start()`）: 【事実】今は 10 月の branch か、`0.0.0.0` の公開の branch を選ぶ（`:796-812`）。proxy は `x402EntryRouteIds` がある時だけ作る（`:752-755`）。`hostPlanOf` は branch を選ぶ前に `SUBETHA_OUTBOUND_PRIVATE_KEY` を必須にする（`:255-262`）。→ env `SUBETHA_MAINNET_PUBLIC=1` の branch を足す。`start()` はこの branch を loopback で起動する。`hostPlanOf` は鍵の検査より前にこの branch を選び、共有の鍵の env を読まない。route が 0 本でも proxy を作る。ほかの branch の env（rails の有効化、Tempo・Solana・84532 用の facilitator）が同時にあれば拒む。計画が拒むものは、実装では次のとおり: 本番の束、loopback 以外の bind、Router の mainnet の読み込みが拒む全ての env（`src/config-mainnet.ts` の 1 つの一覧。名前があるだけで拒み、子へ渡さずに捨てることはしない）、鍵の共有と重なり、token の共有、送信と証拠の同じ RPC の host、**入口・運用者・facilitator の port の重なり**、**出力先の重なり**（ファイルとディレクトリの重なりを含む）、入口 `usdc-mpp`。（実装で決めた: P-T10）
- **facilitator の子プロセス**（mainnet の形。§5.2）: 起動側が Router より先に立てる（【事実】今も facilitator は起動側の子で、Router の子より先に立つ、`remote-mcp.ts:660-710`）。env は、gas の鍵、期待する署名者のアドレス、verify・settle の token と準備の口の token、bind `127.0.0.1`、network `eip155:8453` だけ、受取先の一覧（Router の受取先 1 つ）、Router と testnet のアドレス、送信用の RPC、mainnet 専用の journal と控えの場所、配備の id、最初の入金の届け出。testnet 用の env が同時にあれば拒む。**ETH の累計の上限と gas の値段の上限は env で渡さず、facilitator が束から取る**。設計に無かった名前を 4 つ足した: `EVM_FACILITATOR_MAINNET_JOURNAL`・`_CHECKPOINT`・`_DEPLOYMENT_ID`・`_INITIAL_FUNDED_WEI`（`src/shared/self-facilitator.ts` の `MAINNET_FACILITATOR_ENV`）。（実装で変えた: P-T10）**facilitator が立つこと・準備ができていることは、Router の起動の条件にしない**。起動側は facilitator を先に立てようとするが、立たない（起動時の確かめに落ちる、送信用の RPC が使えない、鍵が無い）・途中で落ちる・準備ができていない・gas の上限を使い切った、のどの場合も、Router は自分の起動の検査（§1・§2）だけで立ち、**回復だけの状態**で動く（【事実】今の起動側は、facilitator が落ちると入口ごと止める、`remote-mcp.ts:665-666,705`。mainnet の形では止めず、facilitator だけを決めた間隔で立て直す。立て直しは新しいプロセスで、送り直しはしない）。
  - **gas の鍵か送信用の RPC が無い時**は、Router だけの計画を作り、facilitator を `gas_key_missing`・`send_rpc_missing` と印す（Router は回復だけの状態で立つ）。与えた値どうしの食い違いは、この時も拒む。（実装で決めた: P-T10）
  - **立て直すかの決め方**: facilitator の側の 1 つの分類（`tools/evm-facilitator-startup-reasons.ts` の `FACILITATOR_STARTUP_REASONS`。2 つのモジュールの起動の断りの理由の全てに「恒久」か「一時」を付けたもの）だけで決める。一時（chain・RPC・ファイルの観測で、次の読み取りで変わり得るもの。知らない出力も一時）は立て直し、恒久（設定・束・鍵の違い、確かめた食い違い、journal の状態、ほかの process が lock を持つ `facilitator_locked`）は立て直しをやめて（lock を取る操作そのものの失敗 `lock_unavailable` は一時で、立て直す）、理由ごとに決まった運用者の作業の文を 1 行出す。どちらでも起動は拒み、送金・支出・引退・停止の決め方は変わらない（使えるかどうかだけに関わる）。（実装で決めた: P-T11）
  - **立て直しの間隔**: 5 秒から倍にして 300 秒で頭打ち。listen できたら 5 秒に戻る。（実装で決めた: P-T11）
  - **止める順と drain**: 止める時は、facilitator の立て直しを止め、Router の子を先に止める。起動中の facilitator はその起動を待ち、動いている facilitator と一緒に drain する。止め始めた後に facilitator が自分で落ちた時（起動中の立て直しが listen の前に落ちた時を含む）は、静止を確かめられないので drain を失敗（`drain: timeout`）にする。（実装で決めた: P-T11）
  - **運用者の道具の入口**（`tools/evm-facilitator-mainnet.ts` の `resolve`・`raise-cap`。`runMainnetToolCli`）: facilitator と同じ lock を取り、印のある journal と、それに合う控え・配備の id だけを受ける（印が無い → `journal_mark_mismatch`、控えか配備の id が無い → `journal_copy_missing`、控えが合わない → `journal_copy_mismatch`）。無い journal は作らない。入口は本番の束だけを使うので、P-T13 で本番の拒否を外すまでは env を読む前に拒む。（実装で決めた: P-T11・P-T12）
  - 入り方と出方: Router は、状態を起動側から受け取らず、**購入ごとに facilitator の verify の応答で決める**（§5.4。応えない・準備ができていない → その回を `not_sent` で断る）。状態を持たないので、facilitator が戻れば次の購入から通る。見張り用の準備の口は、運用者と I-3 の通知のためのもの。
  - 止める境目は **settle を呼ぶ手前**（§3 の「settle を呼ぶ」の段）。回復だけの状態で、Router は新しい決済を始めず、facilitator は新しい送信をしない。
  - **すでに facilitator の成功の応答を受けた注文は、facilitator のその後の状態にかかわらず、§2.4 の述語のとおりに進める**（成立は Router 自身が別の RPC で確かめる。払った買い手に渡さない向きには倒さない）。再生も同じ。
  - 動き続けるもの: 成立の読み取り、見届け（`paid_finalized` を含む）、発行済みの署名の取り直し、返金の運用者の口。
  - 買い手の authorization は、ほかの誰かが独立に実行しうるので、「資金が動かない」とは言わない。その場合は §2.4 の発行しない見届けが拾う。準備の口の認証は起動側と見張りの用で、Router の verify・settle の token とは別の値にする。gas の署名者の**期待するアドレス**を鍵とは別に設定で与え、facilitator は起動時に、鍵から出したアドレスがそれと同じで、Router の送信用・受取先・返金のアドレスのどれとも違うことを確かめる。**gas の鍵は Router の子の env に入れない。Router の送信用の鍵は facilitator の子の env に入れない**（目印の値の試験で示す）。
- Router の子プロセスの env（A）: Base 用の署名の鍵、`SUBETHA_X402_OUTBOUND_NETWORK=eip155:8453`、証拠の RPC、facilitator の token（URL は設定の表 `x402.inboundFacilitators["eip155:8453"]` に、token を含まない形で）、返金の運用者の port と token、公開の origin。見届けの設定（間隔・1 回の件数・待ちの上限・格上げの後の間隔）は、設定の型ではなく子の env `SUBETHA_MAINNET_WITNESS`（生成の定数の JSON。形が違えば子は起動しない）で渡す（実装で変えた: P-T10）。MPP の鍵・Tempo の RPC は渡さず、子プロセスは Tempo の能力も既定の RPC の URL も作らない（【事実】今は既定の Moderato の URL を作って依存先に入れる、`rails-entry.ts:247-254,292-305`）。
- 鍵の渡し方（FR-P16）は §10 D5 の決定が前提。【事実】今の形では、親（起動側のプロセス）が生の鍵を読み、子の env を組み立てる（`remote-mcp.ts:255-262,273-281`）。
- 入口（ingress）: MCP の handler を任意にし、mainnet では渡さない（`/mcp` は 404）。proxy が通す入口の名前は設定のプロファイルの入口から作り、文法は設定の入口の名前の文法と同じにする（【事実】今は `["zusdc"]` に固定で英数字だけの正規表現、`remote-mcp.ts:755`、`x402-proxy.ts:59`）。
- **この増分では、mainnet の branch は入口の `bind` が loopback 以外だと拒む**（要件 FR-P40）。外す変更は I-6 の門の後。この設計とその確認は、配備と取引の許可を含まない。
- **組み上がるまで起動しない**: 本番の束では、`loadRuntimeConfig` は最後のタスクまで `environment: "mainnet"` を固定文で拒む。試験用の束を差し込んだ試験のプロセスだけが、それより前に mainnet の形の設定を起動できる（拒否は束の欄で、本番の束では真に固定）。外す条件は §8 の試験が全て通っていること。
- golden: 既存の fixture は、設定の JSON の bytes と子プロセスの env の両方で一致を見る（【事実】今は `toEqual`、`config-golden.test.ts:42-45`）。mainnet 用の fixture を 1 つ足す。

## 7. そのほか

### 7.1 段階 B のために置く境界（設計はしない）

`EvmEvidenceReader`、持ち主の索引、上流の範囲の `profile`、定数の束は、B が使える形にしておく。A の受入は B と独立。

### 7.2 返金との継ぎ目（FR-P14）

- 設定にある署名を返す形の受取先を、返金の「申告だけの支払い」の受取先の集合に入れる（【事実】`src/core/refund-env.ts:31-40` が外している）。
- 再生で `quoteFingerprint`（選んだ上流の offer から計算。設定から計算する `termsFingerprint` とは別、`handover.ts:666,680,785-790`）を計算し直して照らす。未払いの ledger の記録と、昇格した journal の記録の両方。合わない記録は読めない注文。既存の試験の fixture の置き物の指紋は正しい値に直す。

### 7.3 上限の守り方（Q3 の続き）

【事実】署名を返す形の予算は、予約の件数を再生で数え（`budget.ts:140-150`）、昇格のたびに足し（`:179-218`）、`maxPurchases` を越えたら断る（`:232-234`）。予約の額は受信の合計と送信の元本を足し、同じ network・資産の区分は合算する（`handover.ts:169-178`、`budget.ts:232-259`）。

新しい上限は足さず、既存の欄を承認した値から計算して、mainnet の設定がその値と同じであることを検査する。予約の行は、追記と再生の両方で、この形（2 つの足、表の綴りの資産）であることを確かめる。

**予約の枠は戻さない**: 注文がその後どうなっても（決済の前の失敗でも）、予約した枠は使ったまま数える。そのため、決済の前の失敗が続くと、200 件より少ない購入で上限に達する。1 件ごとの金額（入ってくる額 ≤ 103,000、上流 ≤ 100,000、手数料は式どおり）も、行を書く時と起動の時の読み直しの両方で確かめる。（実装で明記した: P-T8）

| 欄 | 値 | 元 |
|---|---|---|
| `handover.budget.maxPurchases` | 200 | 承認した件数。段階 B を足す時も、A と B で合わせて数える（Q3） |
| `maxUpstreamAmount` | 100,000（0.10 USDC） | 承認した 1 件の額 |
| 手数料 | 1 件 3,000（0.003 USDC）の固定 | 承認する値（D2。率を使う場合は、最大の手数料で下の 2 つを計算し直す） |
| 区分（Base の USDC）の `maxPerPurchase` | 203,000 | 受信 103,000 + 送信 100,000 |
| 区分の `maxTotal` | 40,600,000 | 上の 200 倍 |

**gas（ETH）の上限**（自前の facilitator。USDC の上限とは別に数える。値は仮で、§10 D8）:

| 値 | 仮の値 | 仕組み |
|---|---|---|
| 累計の支出の上限 | 0.002 ETH | 既存の gas の上限（journal の最初の行に書き、起動のたびに env と照らす。上げるのは、停止中の道具と、オーナーの承認）。再起動をまたいで数え、未解決の送信は予約の額で数える |
| 口座に置く額 | 0.002 ETH まで | 配備の手順。補充はオーナーの承認。残高の見張りは I-3 |
| gas の値段の上限 | 0.02 gwei | 超える間は準備ができていないと答える（受け付けない） |
| 1 件の gas の上限 | 200,000 | 既存の欄。見積もり × 1.25 が超えたら断る |
| 準備の余裕 | 5 件分 | 残りの上限と残高が、この件数分を下回ったら受け付けない |

見込み: 200 件で約 0.00018 ETH（1 件の中央値 8.7e-7 ETH）。上限は、見積もりの値段ではなく、累計の上限と口座の残高で守る。

- **入れた額の通算も数える**: 支出の上限とは別に、口座に入れた ETH の通算（最初の入金 + 補充）を、承認した枠（仮に 0.002 ETH）の内に保つ。枠を超える補充は、改めての承認が要る（勘定に載らない損があっても、失う額は入れた額までに収まる）。
- 未解決の予約と、失敗した取引の実費は、再起動と運用者の解決をまたいで数えたまま。
- 手数料の各成分（実行分、L1 の分、ほかに掛かるものがあれば）は、送るたびに新しく見積もる。追加の分に上限を置き、oracle が読めない・勘定の形を確かめられない時は送らない。超えた時の止めを解くのは、原因を記録した運用者の解決だけ。
- 準備の余裕 5 件分は、実行分だけで 5 × 200,000 × 0.02 gwei = 0.00002 ETH（上限の 1%）。L1 の分の上限を足して確定する。
- 0.02 gwei は、過去の**実際に払われた値段**（中央値 0.010、99% 点 0.017、最大 0.116 gwei）から置いた仮の値。上限を掛ける相手は**見積もりの値**なので、実際の見積もりの出方（優先分と余裕）に照らして、タスクで確かめて出し直す。

導かれる額: 上流の元本の通算は 200 × 0.10 = **20 USDC**。段階 A で、発行の後に受信が reorg で消えた時に負う額の上限はこれ。予約は消費したら戻らない。200 件の後に続けるには、上限を上げる設定の入れ替え（オーナーの承認）が要る。鍵に置く額と、流動性・残っている約束を含む全体の上限（要件 FR-P26）は、I-4・I-5 で別に承認を得る。

## 8. 試験

- **チェーンの fixture を作る**（【事実】無い）: block の列と親の hash、receipt、log、`authorizationState`、実装の slot と `Upgraded` の log、`safe`／`finalized`、載り直し、複数の node の食い違い（batch の中で見え方が混ざる場合を含む）、答えない・遅い・壊れた応答、`eth_getLogs` の範囲の拒否と打ち切りを仕込める JSON-RPC の stub。
- 証拠: §2.3 の分類の全ての行と進め方。すり替え、複数の authorization の入った取引、一致する log が 2 つ、実装のアドレスの log、topics・data・詰め物の崩れ、`removed` の log、取り消し、**一致する log を持つ失敗の receipt**、receipt の hash の食い違い、遅れて現れる receipt、頭の後戻り、fork をまたぐ応答、辿れない祖先、着いた block の番号の違い、探索の拒否・打ち切り・重複、探索で食い違う候補、書く直前に正規でなくなる、**2 回目の読み取りで log が変わる**、動いている間の実装の変更、**同じ block の中で変えて戻す**。
- 記録: 鎖の各行の違反（欠け、順序、重複、版、印の欠けた `created`、前の行の無い決着）、**保管のファイルが消えた後の、すり替えた nonce**、credential と `signingDigest` の違い、各境での再起動、決着の後の再起動、署名の前の記録を書く間の載り直し、**遅れて終わる書き込み**（予約、発行）、証拠の無い構成での起動の拒否、**journal が無い・空・`deploymentId` が違う起動の拒否**。
- 同一性: 同じ authorization を別の digest で 2 つの注文に同時に出す（印のある journal では断る。testnet の journal では今のまま進む）。
- 見届け: **束縛の直後に落ちて買い手が戻らない注文**、受け付けの後に落ちた注文が確定の後に `paid_finalized` になる、拒否の応答に付いた hash が実は支払いだった、独立に実行された authorization、`unused_after_expiry`・`canceled`・格上げ、**探索の範囲の外の確定した取引を運用者が示す**。
- 返金: 見つかっていない載り直しの hash での申告、要求が同一性を省く・すり替える、複数の authorization の入った取引、決着の前の予定の拒否、**受取先を入れ替えた後の、前の受取先への支払い**、発行した署名の「使われていない」という申告だけでは放さないこと、集合の保留、**署名の許しの後・送ったか不確かな記録との衝突**、実行済みの送金の記録、版 3。
- 時間: §3 の各境の「満たさない時」、遅れて戻った結果が鍵に届かないこと、verify の間に切れる authorization、`validAfter` が anchor の時刻と等しい、時計の進み・戻り、proxy の切断と drain、起動時の時計の差。
- 配備: §1.1 の表の各行の違反、Router を直接起動するすり抜け、ほかの branch の env との同時の指定、token が無い・短い、運用者の port の衝突、A で Tempo の依存が無いこと、見積もり・購入・秘匿・MCP の口が 404。
- 上流の範囲: 許可の外の資源に読み取りの要求が 0 回、許可の外の受取先で決済と署名が 0 回、符号化と正規化のすり抜け、検査の間の一覧の変更、古い注文。
- facilitator と Router の間: §5.4 の 2 つの表の全ての行と、状態と body が食い違う組、認証を付ける先の違い、成功の応答で hash が空。
- 自前の facilitator（mainnet の形。chain はチェーンの fixture、鍵は試験用。本物の支払いなし）: testnet の network との混在の拒否と、testnet の形での 8453 の拒否。額 103,000 と 103,001。path の token の拒否、header の token、`0.0.0.0` の拒否。chain id・実装・署名者・authorization の domain（名前と版）の違いで起動しない。gas の鍵が testnet のどの署名者とも同じなら起動しない。**送る直前・送った直後・receipt の後で記録の前、のそれぞれで落とす**（hash と nonce が記録に残り、送り直さない。復旧は、十分な証拠から結果を決めるか、未解決の止めを保つ）。署名者の nonce が記録より進んでいるのに receipt が無い。ほかの誰かが先に authorization を実行して自分の取引が失敗する（買い手の支払いは成立、gas は支出）。L1 の欄が無い receipt、予約を超える実費。gas の値段の上限・累計の上限・残高の不足で、送らずに断る。上限に達した後の再起動。行の境で切れた journal と控えの不一致。費用の記録に鍵・署名・token が無いこと。
- 分離: gas の鍵が Router の子に無く、Router の送信用の鍵が facilitator の子に無い（目印の値）。期待する署名者のアドレスと違う鍵、Router のアドレスと同じ鍵で起動しない。送信用の RPC と証拠の RPC が同じ host なら起動しない（host が違うだけでは事業者が別とは言えないので、配備の手順でも確かめる）。準備の口の token で verify・settle が通らないこと。
- **回復だけの状態**: gas の上限を使い切った・facilitator が居ない・署名者の nonce が止まっている、facilitator が listen の前に落ちる（起動の確かめの失敗、送信用の RPC が使えない）、のそれぞれで再起動して、Router が立ち、新しい購入を決済の前に断り、見届け・`paid_finalized`・取り直し・返金の運用者の口が動くこと。
- 成功の応答の後に facilitator が落ちる: Router 自身の証拠が足りる時はちょうど 1 回だけ発行し、足りない時は発行しない。どちらも、決済をもう一度試みない。
- facilitator の復旧: 送る直前と直後に落として、どちらも「未解決」のまま止まること（期限が過ぎても解けない）。期限の後に取り込まれて失敗する取引。意図の行と控えの間、控えと送信の間で落とす。控えの書き込みの失敗で送らないこと。gas が高い間の送信が 0 件。枠を超える補充の後の起動。
- testnet の facilitator の既存の試験が、期待を変えずに通る。
- 上限: 200 件目と 201 件目（再起動をまたいで）、形の違う予約の行。
- D-R4 で足した場合: Base mainnet の domain の正・誤（chain 違い・contract 違い）を受信と送信の両方で、上流の読み取りが不正な時に決済が 0 回（FR-P5）。保管のファイルの欠け、journal の書きかけ、**行の境でちょうど切れた journal の起動の拒否**、控えの欠け（FR-P13）。決着が先に出た後に閉じる注文、鍵を呼ぶ直前に格上げが入る、探索が不完全なままの候補。署名者の入れ替えの後の再生と返金。1 つの取引の複数の支払いの限界。入口 `usdc-mpp` の拒否、運用者の口が公開の入口から届かないこと（FR-P4・P35）。無関係な mainnet の env があっても通常の生成が bytes で同じ（FR-P11）。
- 数える: verify・settle・予約・鍵の呼び出し・返金の予定の回数。journal を開き直した後の結果。
- wire: 実プロセスの Router を、試験用の束を差し込んだ mainnet の形の設定で起動し、チェーンの fixture と検査する facilitator の fixture で、購入 → 証拠 → 発行 → 見届けを通す。途中の SIGKILL。
- 既存の全試験が期待を変えずに通る。期待が変わるのは: 指紋の fixture、表の fixture の `environment`、混ざった network を受ける試験（§1.1）、10 月の実証の試験（D6 による）。

## 9. 作業の順（タスク書で細かくする。書き手は 1 人）

1. 記録と決まりを先に決める: journal の初期化と印、遷移の表、外への見え方の表、応答の決まり、時間の模型（文書と型）
2. 表の `environment`、設定の種別（本番の束では mainnet を拒んだまま）、定数の束、解析、domain、受取先の除外
3. チェーンの fixture と `EvmEvidenceReader`、起動時の検査。つながりの確かめの手段と、proxy の前提を確かめて決める（読むだけの公開 RPC の呼び出し）
4. 持ち主の索引、予約の鍵、署名する文の記録、返金の守り、鎖の検査（まとめて入れる）
5. 証拠の状態と見届け、外への見え方
6. facilitator の応答の決まり、期限と時計、書き込みの遅れ
7. 上流の範囲
8. 上限の検査、返金との継ぎ目の残り
8b. 自前の facilitator の mainnet の形（§5.2）: 対象と混在の拒否、額、守り、起動の確かめ、header の認証、nonce と hash を先に記録する送信と復旧、gas の見積もりと上限、journal の印と控え、費用の記録。2 つか 3 つのタスクに分け、それぞれ試験と独立レビュー。Router の側（タスク 6 の応答の決まり）と同じ表を使う
9. Router の入口、設定生成（facilitator の子プロセスを含む）、実行の入口、初期化の道具。§8 の試験が全て通ってから mainnet の拒否を外す。実測（Base の深さ・確定までの時間、選んだ facilitator の応答）と値の出し直し
10. testnet（84532）で、証拠つきの購入と見届けを実購入で通す（範囲を書いて承認を得てから）

各段で試験と独立レビュー。

**実装の後の順（オーナーの決定、2026-12-20）**: 1〜8b と 9 の前半（入口・設定生成・初期化の道具）は P-T0〜P-T12 で済んだ。次は、10（タスク P-T14: testnet 84532 の実購入。範囲を先に書いて承認を得る）を、9 の後半（タスク P-T13: 実測、本番の値、本番の拒否を外す）より**先に**行う。

## 10. オーナーに確認する点

**2026-12-16: D1〜D8 を、下の案のとおりで確認済み。** この確認は、実装に進むことの確認で、配備・mainnet の取引・鍵の使用・公開の許可を含まない。仮の値（D3・D8）は、実測の後に出し直して改めて承認を得る。D7 は、生きた設定を作る前に別に伺う。

| # | 点 | 案 |
|---|---|---|
| D1 | facilitator（§5.1〜5.4）。**自前にすることは 2026-12-16 に決定済み**。Router だけが使い、他者に開けないことも決定済み。残る確認: (b) gas の補充と障害の対応は SubEtha の責任になる、(c) Q2 の「止まったら受信を止める」の読み方（§5.4）、(d) facilitator が使えない間も、Router は「回復だけの状態」で動かす（新しい購入は断り、見届けと返金の口は動かす。§6） | (b)(d) そのとおり。(c) この増分では「準備ができていない・応えない間、その回の購入を決済の前に断る」まで。以後の受け付けをまとめて止める仕組みは I-2・I-3。第三者に替えるのは、別に承認する時だけ（§5.5） |
| D2 | 段階 A の、元本の通算と、確定の前の reorg で負う額の上限、手数料（§7.3） | 200 件（B を足す時も A と合わせて数える）・1 件 0.10 USDC・通算 20 USDC・手数料は 1 件 0.003 USDC の固定。全体の上限は I-4・I-5 で別に伺う |
| D3 | 確認の深さ（§3） | block の数で持ち、仮に 20。`safe` までは待たない。つながりの確かめの手段と時間の模型の全体を合わせて実測し、出し直して承認を得る |
| D4 | この増分の間、mainnet の入口は loopback だけ（§6） | そのとおり。この確認は、配備と取引の許可を含まない |
| D5 | 鍵を信頼する境界（要件 Q4 のうち、FR-P16 の前に要る部分）: 起動側のプロセスが、生の署名の鍵と運用の秘密を読んでよいか | 最初は読んでよい（今と同じ: root だけが読める env のファイル → 起動側 → それぞれの子プロセス。Base 用の送信の鍵と、gas の鍵は、それぞれ専用）。**自前の facilitator にしたので、起動側が読む鍵は 2 本になる**（Router の送信用の USDC の鍵と、facilitator の gas の鍵）。子プロセスは自分の鍵しか受け取らないが、起動側と同じホストなので、侵害は同時に起こりうる。ホストか起動側が侵害されると、2 本の鍵に置いた額とその後に補充した額、保管中のまだ使える発行済みの署名、運用の秘密（facilitator の token、返金の運用者の token、RPC の URL）、2 つの journal が漏れうる・壊されうることを受け入れる。起動側に読ませない渡し方は、額を上げる前に I-5 で。この点が決まるまで、FR-P16 のつなぎ込みは確定しない |
| D6 | 10 月の実証の構成を退役させるか（§1.1）。要件の範囲を広げる判断 | 退役させる（その構成の生成と起動の branch だけ。一般の機能と記録の文書は残す）。残すなら、12/13 の決定への明示の例外として、生成物と全く同じ形だけを通す |
| D7 | 最初に許可する上流の一覧（origin・path・受取先）と、この口の専用の受取先のアドレス | この設計では決めない。生きた設定を作る前に、候補を調べて案を出し、承認を得る。受取先の鍵はオーナーが持つ（Q11）。受取先を替えた時は、前の受取先を履歴として残す（§2.6） |
| D8 | gas（ETH）の上限と、gas が高い時の扱い（§7.3） | 累計の支出の上限 0.002 ETH、口座に入れる額の通算も 0.002 ETH まで（約 3 USD。200 件の見込み 約 0.00018 ETH の約 10 倍。超える補充は改めて承認）。gas の見積もりの値段が 0.02 gwei（過去 30 日の中央値の 2 倍）を超える間は受け付けない（受け付けの方針で、黒字の保証ではない）。残りが 5 件分を下回ったら受け付けない。値は仮で、実測の後に出し直して承認を得る。固定の手数料 0.003 USDC は自前だと薄い（残りは 1 件 約 0.0016 USDC。ETH が約 3,400 USD で赤字）ので、件数を増やす前に実費に連動する式を検討する（この増分ではしない） |

**2026-12-20 のオーナーの決定**（3 は 2026-12-19）:

1. 設計の文を実装に合わせる。実装の厳しさはそのまま残す。これには、説明のつかない残高の動きで gas の署名者を引退させること（§5.2）と、mainnet で、ほかの取引による authorization の実行を確定にしないこと（§5.2）を含む。
2. Router が上流に渡した credential が、使われずに期限が切れた・取り消された注文の返金は、手作業で行う。ただし、期限が過ぎ、確定した block でその authorization が使われていないと確かめた後だけ。確かめる前は返さない。方針「上流に払っていない場合だけ手作業で返す。上流に払った分は返さない」を細かくしたもの（§2.6）。
3. （2026-12-19）1 つの証拠の提供者の答えどうしの 4 つの辻褄の確かめ（区分 P）を実装せず、限界として受け入れる（§11）。
4. 次のタスクの順は、P-T14（testnet 84532 の実購入。範囲を先に書いて承認を得る）が先、P-T13（実測、本番の値、本番の拒否を外す）が後（§9）。

## 11. 残る危険

- 自前の facilitator: gas の不足、gas の値段の急な上がり、L1 の分の見積もり超え、署名者の nonce の詰まり、journal と chain の食い違い、token の悪用は、どれも受信を止める（資金を失う向きではなく、止まる向きに倒す）。1 本の鍵と直列の列なので、1 つの詰まりが全体を止める。可用性は保証しない。
- Router と facilitator は同じホストで動く。侵害は同時に起こりうる（§10 D5）。
- 段階 A の 2 本の支払い（買い手 → Router、Router → 上流）は、額と時刻から chain の上で誰でも結べる。自前の facilitator はこれを変えない。送信に使う RPC の事業者は Router の IP と取引を見る。成立を確かめる RPC の事業者は、どの支払いを調べたかを見る。上流の側の facilitator は選べない。

- 証拠の RPC が一貫して嘘をつくと、成立していない支払いを成立と読む（別の事業者の RPC で下げる。無くせない）。
- **オーナーが受け入れた限界（区分 P、2026-12-19）**: facilitator は、1 つの証拠の提供者の答えどうしの、次の 4 つの辻褄を確かめない: (1) 同じ block を 2 回目以降に読んだ答えの取引の一覧・基本の手数料・gas を、最初の答えと照らすこと、(2) 隣り合う取引の累計の gas を receipt どうしで照らすこと、(3) block の最後の取引の累計の gas と block の gas の一致、(4) block の取引の一覧の中の hash の重複。どれも送信の回数・送る順・支出の上限には関わらない。提供者が誤った答えを返すと、自分の取引の結果（決済済み・失敗）を誤って確定として記録しうる。補う形（提供者を 2 つにして照らす）は P-T13 で検討する。（P-T9c）
- そのほか、実装のレビューで受け入れた限界（動いている間の残高の読み取りは block に固定しない、EIP-7623 の calldata の下限を数えない、など）は、タスク書の P-T9b・P-T9c の「受け入れた限界」にある。
- 深さの後の reorg は Router の損（上限は §7.3）。
- 載り直しの探索は `logWindowBlocks` の内だけ（見届けの探索は `witnessLogWindowBlocks` の内）。外は格上げで、人が取引を示して解く。
- journal と進み具合の控えを、同時に同じ所まで巻き戻されると見抜けない（控えの置き場所は I-4）。
- proxy の実装の前提（§2.2）が成り立たない場合、別の手段が決まるまで発行できない。
- 証拠つきの道と testnet の旧い道の 2 つが同じコードにある。受入は証拠つきで通す。
- 設計が大きい。タスクは小さく切り、各段でレビューする。

## 12. 独立レビューの記録

| # | 日付 | reviewer | 結果 |
|---|---|---|---|
| D-R1 | 2026-12-14 | Codex CLI `gpt-6.3-astra`（read-only。v1） | **REVISE**（必須 13、推奨 6、細部 4） |
| D-R2 | 2026-12-14 | 同上（v2） | **REVISE**（必須 11、推奨 5、細部 3） |
| D-R3 | 2026-12-14 | 同上（v3） | **REVISE**（必須 9、推奨 5、細部 4）。2 回目の必須のうち #4・#9 は解決、#11 はほぼ解決、#7・#8 はおおむね解決、#1〜3・#5・#6・#10 は一部。FR-P1〜P7・P11・P12・P14・P16・P16b は成り立つ、P8〜P10・P13 が残る、という評価。v4 で反映（下の表） |

| D-R3 の指摘 | v4 |
|---|---|
| M1 batch は一貫した見え方を保証しない | §2.2「つながりの確かめ」（anchor を先に、祖先の検証、hash に固定）。batch の前提を外した。§2.4・§2.6 はこれを使う |
| M2 受け入れの条件の穴 | §2.3: 成功の receipt を必須、失敗 + 一致する log は食い違い、着いた block の番号、確かめ直しは全部、探索の候補の食い違い |
| M3 同じ block の中の実装の変更 | §2.2「実装の確かめ」（`Upgraded` の log、前提の明記、確定と返金にも） |
| M4 送信の nonce のすり替え | §2.4: 署名する文と `signingDigest`、発行の前の照らし合わせ、決着の行の前提 |
| M5 返せなくなる支払い | §2.4: `handover_closed`、`paid_finalized` が返金の事実を作る、運用者が示す取引での解決。§2.6: 受取先の履歴 |
| M6 返金の証拠と衝突 | §2.6: 送信の側も Router が読む、対象の記録、署名の許しの前に解く、消えない保留、実行済みの送金の記録 |
| M7 遅れて終わる書き込み | §2.4「書き込みの遅れ」、§3 の鍵の直前の検査 |
| M8 期限 | §3: G0、購入を受ける時の検査、`validAfter` は厳密、買い手に示す待ち時間 |
| M9 空の journal | §2.4: 初期化は別の操作、`deploymentId`、通常の起動の拒否 |
| 推奨 1〜5 | §1.1（束が決める範囲、直接の起動、混ざった network の試験、testnet に掛けない範囲）、§5.4（`network` 必須、verify の食い違い、認証の先、止めるかどうか）、§7.3（手数料、行の形、A と B の合算）、§8、§10 |
| 細部 | `eventId` と `nonce`、署名を隠す範囲、予算の行と発行の行の違い、この記録 |

| # | 日付 | reviewer | 結果 |
|---|---|---|---|
| D-R4 | 2026-12-14 | 同上（v4） | **REVISE**（必須 3、推奨 5、細部 3）。3 回目の必須のうち M1・M3・M4・M6・M8 は解決、M2・M5・M7・M9 は一部。FR-P1〜P7・P11・P12・P14・P16・P16b・P35 は成り立つ、という評価。v4.1 で反映（下の表） |

| D-R4 の指摘 | v4.1 |
|---|---|
| M1 決着が先に出ると、止まった注文が終わらない | §2.4: 決着と、注文を終わらせることを独立の義務に。決着が出たら期限の前でも閉じる |
| M2 食い違い・不完全な証拠のまま発行に進める | §2.4「発行してよい条件」（1 つの述語を 4 か所で）、§2.3 の進め方 2、§3 の鍵の直前 |
| M3 行の境で切れた journal | §2.4: 進み具合の控え、順序、起動時の検査。誤った主張を直した |
| 推奨 1〜5 | §2.2（探す検索と確かめる読み取り、新しさ）、§2.4（`outboundSigner`）、§2.6（複数の支払いの限界）、§5.4 と D1（Q2 の読み方）、§8 |
| 細部 | 束縛の行の既存の欄と書式、別名の索引の一括の更新、この記録 |

| # | 日付 | reviewer | 結果 |
|---|---|---|---|
| D-R5 | 2026-12-14 | 同上（v4.1） | **APPROVE WITH CHANGES**（必須なし、推奨 4、細部 1）。4 回目の必須 3 件は解決。FR-P1〜P14・P16・P16b・P35 は成り立つ（P15 は B に送る）、という評価。推奨 2 は反映（`paid_finalized` を発行してよい条件から外す）。残りはタスク書に持ち越す（下）。反映の後の再レビューはしていない |

**タスク書に持ち越す点**（D-R5）:

1. 発行してよい条件を、journal の行だけから計算できる形にする: `source_settled` の前の検証の結果の持ち方（検証の行を足すか、書こうとする行と書かれた行を合わせて評価するか）、実装の前提が崩れた状態（X）の、配備の全体での停止と解除の行、再生が各時点の条件を再現すること。別の注文で X を見た直後の、鍵の直前の試験。（タスク 1）
2. 進み具合の控えの書き込みが、失敗・遅れ・不確かな時の試験を、署名の前の記録・credential の公開・返金の署名の許しのそれぞれで。控えより進んだ正しい journal の回復、同じ長さで digest が違う時の拒否。（タスク 4〜6）
3. 署名者の入れ替えと、未払いの注文: `outboundSigner` を取る時点、前の署名者に結び付いた注文は決済の前に断る、印のある `created` に正しい署名者のアドレスを必須にする。昇格の前・束縛の後の入れ替えの試験。（タスク 4）
4. 束縛の行の時刻を 10 進の文字列で持つのは、印のある journal だけ。既存の数値の境界では検査つきで変換し、旧い再生は保つ。（タスク 1）

**v5（2026-12-16）: 受信の facilitator を自前に改めた。** オーナーの決定（要件 Q2 の改め）を受けて、§5（5.1 決定、5.2 mainnet 向けに直すこと、5.3 第三者の候補は参考に、5.4 応答の決まり、5.5 第三者に替える時）、§6（facilitator の子プロセス）、§7.3（ETH の上限）、§8、§9（8b）、§10（D1・D5・D8）、§11 を直した。§2（Router が成立を確かめる仕組み）は変えていない。材料: Codex への相談（自前の 2 つの実装の比較と、mainnet 向けに要る変更）、組み込みの facilitator のコードの読取、Base mainnet の gas 代の読取の調査。

**D-R6（v5 への独立レビュー、Codex `gpt-6.3-astra`）: REVISE → v5.1。** 必須 2 点を直した: (M1) authorization の期限が過ぎたことから「送っていない」とは決めない。買い手の支払いの結果と自分の取引の結果を別に決め、receipt の無い取引は未解決のまま止める。(M2) facilitator の準備を Router の起動の条件にしない。使えない間は「回復だけの状態」で、見届けと返金の口を動かす。あわせて S1〜S6 と N1・N2 を反映した（拒否の意味を「この呼び出しは送信を始めなかった」に狭めた、送る前の順序と控え、入れた額の通算の枠、値段の上限は見積もりの値に掛ける受け付けの方針、保留の語の整理と期限の入れ子、期待する署名者のアドレスと準備の口の別の token、コードの参照の直し）。発行に抜ける道は表に無い、とのレビューの確認あり。

**D-R7: REVISE → v5.2。** 残った必須 1 点（M2 の続き）を直した: facilitator が立つことも Router の起動の条件から外した。回復だけの状態は、購入ごとに verify の応答で決まり（状態を持たない）、止める境目は settle を呼ぶ手前。成功の応答を受けた後の注文は、facilitator のその後の状態にかかわらず、Router 自身の証拠（§2.4 の述語）で進める（設計の判断。払った買い手に渡さない向きには倒さない）。「資金は動かない」の言い切りを除き、起動の確かめ（domain、testnet の署名者との別）と試験の期待を直した。M1 は解決と確認あり。

**D-R8: APPROVE WITH CHANGES（必須なし）。** 成功の応答の後に進める判断は、確かめのない発行を許さない、と確認あり。試験 1 点（応答の後に facilitator が落ちる）を §8 に足した。この追記の後の再レビューはしていない。

未了: Base mainnet での L1 の分の上限の読み方（タスクで確かめる）。第三者の facilitator の出典の日付つきの記録は、§5.5 で使う時の条件に移した。（L1 の分の上限は P-T0 (5) で、前提つきで成り立つと確かめた。）

**v5.3（2026-12-20）: 実装（P-T0〜P-T12。PR 241 で main に入った）に合わせた。** オーナーの決定（§10 の末尾）による。直したのは: 鎖が壊れた journal は配備の全体の起動を拒む（§2.4）、受け付けた注文は再起動で残して確かめ直す・回復中の止め・`recovery_owned`（§2.4）、停止の印・`halt_unrecorded`・停止を解く道具（§2.3・§2.4）、運用者の解決の口の `journal_failed`（§2.4）、発行した注文の返金と決定 2（§2.6）、block の時刻と確かめの窓の両立を P-T13 の公開の条件に（§3）、testnet は上流の一覧を受けない（§4）、引退・ほかの取引による実行・先に決めてから書く復旧・`ownBound`・`validBefore` の厳密な `<`・`intrinsicGas`・`unsentKey`・`gas_cap_init` の印の欄・ファイルの journal の書き込みの繰り返し（§0・§5.2）、`extra.entry = "handover"`（§5.2）、gas の上限は束から・見届けの設定は子の env・facilitator の env の名前 4 つ・Router だけの計画・port と出力先の重なりの拒否・起動の断りの分類・立て直しの間隔・drain・運用者の道具の入口（§6）、予約の枠を戻さない（§7.3）、次の順（§9）、受け入れた限界 P（§11）。この版は文書だけの変更で、再レビューはまだしていない。
