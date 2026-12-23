# mainnet の最初の公開（増分 I-1）— 自前の facilitator と Router の運用の手順書（版 1）

対象: `SUBETHA_MAINNET_PUBLIC=1` の branch（`tools/remote-mcp.ts`、タスク P-T10）で動かす、Base の USDC の 1 つの口（入口の名前 `usdc`、署名を返す形）と、その受信の自前の facilitator（`tools/evm-facilitator-mainnet.ts`）。設計は `docs/mainnet-public-i1-design.md`、記録の書式は `docs/mainnet-public-i1-records.md`。

**今の状態**: 入口の本番の拒否（`launcherSelectsMainnet`）と Router の子の拒否は残っている。外すのは P-T13（オーナーの承認）。facilitator の子を立てて見張り、落ちたら立て直す組み立ては P-T11 で入った（試験の束でだけ動く。§1）。この文書は、それらが入った後の手順を先に決めておくもの。手順の中の値（鍵・token・RPC の URL）はこの文書にもログにも書かない。

## 1. 起動側の env（root だけが読める env のファイル）

起動側だけが読み、子にはそれぞれの子が要る値だけを写す（`MAINNET_PUBLIC_HOST_ENV`）。共有の鍵の env（`SUBETHA_OUTBOUND_PRIVATE_KEY` など）は読まない。ほかの branch の env（多レール・Tempo・MPP・Solana・Arc・testnet の EVM の facilitator・`SUBETHA_HANDOVER`・退役した `SUBETHA_MAINNET_FIRST_ROUTE`、子の名前 `EVM_FACILITATOR_…`）が 1 つでもあれば、値に関係なく計画を作らない（`other_branch_env`）。

| env | 中身 | 渡る先 |
|---|---|---|
| `SUBETHA_MAINNET_ROUTER_KEY` | Router の送信用の鍵（上流へ払う USDC） | Router の子だけ |
| `SUBETHA_MAINNET_GAS_KEY` | facilitator の gas の鍵（ETH だけを持つ） | facilitator の子だけ |
| `SUBETHA_MAINNET_GAS_SIGNER` | gas の鍵のアドレスとして期待する値 | facilitator の子 |
| `SUBETHA_MAINNET_FACILITATOR_TOKEN` | verify・settle の token | Router の子・facilitator の子・初期化の道具 |
| `SUBETHA_MAINNET_FACILITATOR_READINESS_TOKEN` | 準備の口（`/ready`・`/supported`）の token | facilitator の子・見張りだけ |
| `SUBETHA_MAINNET_SEND_RPC_URL` | facilitator の送信の RPC（https） | facilitator の子だけ |
| `SUBETHA_MAINNET_EVIDENCE_RPC_URL` | Router の受信の証拠の RPC（https。送信の RPC と別の host） | Router の子・初期化の道具 |
| `SUBETHA_MAINNET_REFUND_OPERATOR_PORT` / `_TOKEN` | 返金の運用者の口（loopback） | Router の子・初期化の道具 |
| `SUBETHA_MAINNET_PROXY_TOKEN` | 手前の proxy の principal の token | Router の子（`ROUTER_PRINCIPAL_TOKENS` の唯一の値）・初期化の道具（同じ設定を読むため）・入口・見張り |
| `SUBETHA_MAINNET_PUBLIC_ORIGIN` | 買い手に示す https の origin | Router の子・初期化の道具 |
| `SUBETHA_MAINNET_DEPLOYMENT_ID` | 配備の id（`tsx tools/journal-init.ts new-id`） | Router の設定・facilitator の子 |
| `SUBETHA_MAINNET_RECIPIENT` | この口の専用の受取先 | Router の設定・facilitator の子 |
| `SUBETHA_MAINNET_UPSTREAMS` | 承認した上流の一覧（JSON の配列） | Router の設定 |
| `SUBETHA_MAINNET_TESTNET_ADDRESSES` | testnet の facilitator・payer のアドレス（カンマ区切り） | facilitator の子 |
| `SUBETHA_MAINNET_INITIAL_FUNDED_WEI` | **最初の入金の届け出**（wei の 10 進。任意） | facilitator の子（`EVM_FACILITATOR_MAINNET_INITIAL_FUNDED_WEI`） |
| `SUBETHA_MAINNET_JOURNAL_PATH` | Router の journal のパス（既定 `runtime/mainnet/journal.ndjson`） | 起動側 |

計画が拒む組み合わせ（理由の語はログに出る。値は出ない）: 2 つの鍵が同じ・gas の署名者が鍵と違う・gas の署名者が受取先や testnet のアドレスと同じ（`keys_not_separate`・`gas_signer_mismatch`）、4 つの token のどれか 2 つが同じ（`tokens_not_distinct`）、送信と証拠の RPC が同じ host（大文字小文字・末尾の点・port の違いは同じとみなす。`same_rpc_host`）、運用者の port が入口・facilitator の port と同じ（`operator_port`）、bind が loopback でない（`bind_not_loopback`）、出力先の重なり（`outputs_overlap`）。

Router の mainnet の読み込みが拒む env（`src/config-mainnet.ts` の `isMainnetForbiddenEnvName` の一覧: SubEtha・`subetha-exact`・84532 の受信の facilitator・MPP の受信・Solana の RPC・MPP と Solana の送信の鍵・Tempo の RPC・`SUBETHA_RAILS_ACTIVATION`・`ROUTER_CANONICAL_BASE_URL`）も、起動側の env に名前があるだけで計画を作らない（`other_branch_env`。子へ渡さずに捨てることはしない）。一覧は 1 か所だけにある。

**facilitator が使えない起動**: gas の鍵（`SUBETHA_MAINNET_GAS_KEY`）か送信の RPC（`SUBETHA_MAINNET_SEND_RPC_URL`）が無い時、計画は Router だけで作る（`facilitatorUnavailable` = `gas_key_missing` / `send_rpc_missing`）。Router の子（回復・見届け・返金の運用者の口）は立ち、新しい決済は facilitator の不在で断る。与えた値どうしの食い違い（鍵が同じ・署名者の違い・token の重なり・同じ RPC の host・形の違う値）は、facilitator が使えない時も拒む。

**facilitator の子（P-T11）**: 入口は facilitator の子を Router の子より先に立てるが、その成否・準備（`/ready`）を起動の条件にしない。listen の前に落ちた・途中で落ちた時は、入口と Router の子は動いたまま（回復だけの状態: 新しい購入は決済の前に `source_verify_unavailable` で断り、取り直し・背景の見届け・見届けと返金の運用者の口は動く）。立て直すかは facilitator の側の分類（`tools/evm-facilitator-startup-reasons.ts` の `FACILITATOR_STARTUP_REASONS`。facilitator の 2 つのモジュールの起動の断りの理由の全て）だけで決める。標準エラーの行は理由の語だけを載せる（子の文は出さない）。
- **一時の理由**（chain・RPC・ファイルの観測で、次の読み取りでは変わり得る: `preflight_rpc_unavailable`（読めない答えと、実装・proxy・domain の形の違う答え）・`l1_fee_form_unavailable`（手数料の形が読めない・形の違う答え）・`recovery_unavailable`・`receipt_missing`（記録した receipt が今は見えない）・`receipt_incomplete`（記録した receipt の費用の証拠が欠けた・読めない形）・`signer_nonce_lagging`（journal の上限の内で pending < latest: 遅れた provider）・`signer_nonce_unreceipted`（receipt の無い取引の後に署名者の nonce が進んだ）・`journal_unavailable` など。知らない出力は `unrecognized`）: `mainnet facilitator: could not start (<語>)` / `mainnet facilitator: exited (<語>)` と `restarting in <ms> ms` の 1 行を出し、facilitator だけを新しいプロセスで立て直す。間隔は 5 秒から倍にして約 5 分（300 秒）で頭打ち、listen できたら 5 秒に戻る。立て直しは断った購入を送り直さない。戻れば `mainnet facilitator: listening on port …` を出し、次の購入から通る。
- **恒久の理由**（立て直しても変わらない）: `mainnet facilitator: not restarting (<語>); operator action required: <作業>` の 1 行を出して立て直しをやめる（入口と Router の子は回復だけの状態のまま）。その作業の後で入口ごと立て直す。作業の文は理由ごとに決まっている:
  - 決まった設定の拒否（`mainnet_env_invalid`・`deployment_id_invalid`・`signer_not_fresh`・`gas_signer_mismatch`・`mainnet_bundle_mismatch`・`facilitator_mainnet_refused`・chain の形を読めて承認した値と違う `preflight_chain_id`/`preflight_proxy`/`preflight_implementation`/`preflight_domain`/`l1_fee_form_unverified` など）: 設定・束・鍵を直す、または chain の形を調べる。
  - 残る journal の状態: 退役 `gas_balance_unexplained`（新しい署名者と journal。§7）、印と控え `journal_mark_mismatch`（journal と控えのパスを確かめる）・`journal_copy_mismatch`・`journal_copy_missing`（運用者の戻しの手順）、古い形式 `journal_old_format`。
  - 読み直しでは変わらない journal の食い違い（`gas_funded_over_frame`・`gas_correction_inconsistent`・`journal_malformed`・`journal_transition_invalid`・`journal_gas_cap_invalid`・`journal_cost_unverifiable`・`journal_network_mismatch`）: 入口ごと止め、運用者の戻しの手順。
  - 確かめた食い違い: `recovery_inconsistent`（記録と chain が食い違う）と `receipt_changed`（記録した結果が chain で変わった）は**止めて調べる**。記録は原因が分かるまで変えない。§5 の解決の道具は未解決の鍵だけを受けるので、記録した結果（`receipt_changed`）には使えない。`signer_nonce_unexplained`（署名者の chain の nonce が記録と合わない。原因は、記録に無い取引が nonce を使った・nonce が journal の次の nonce を越えた、のほか、証拠の提供者の遅れや、解決したが送っていなかった意図のこともある。receipt が無くても同じ）は止めて調べ、未解決の鍵があれば確かめた後でだけ §5 の解決を書く。
  - lock `facilitator_locked`: 見守りは自分の子の終了を待ってから立て直すので、lock を持つのはほかのプロセス（運用者の道具・別の facilitator）。それを止めてから入口を立て直す。
準備ができていない（gas の上限を使い切った・署名者の nonce が止まった）facilitator は動いたまま verify を 503 で断るので、立て直しはしない（上限は §5 の道具で、停止中に）。止める時は facilitator の立て直しを止め、Router の子を先に止めてから、起動中の facilitator はその起動を待ち、動いている facilitator と一緒に drain する（その drain の結果が最後の行 `drain: complete` / `drain: timeout` に入る）。止め始めた後に facilitator が自分で落ちた時（Router の子の drain の間を含む。起動中の立て直しが listen の前に落ちた時も）は、静止を確かめられないので `drain: timeout`（exit 1）。

**gas の上限の出どころ**: gas の方針（累計の支出の上限・入れる額の上限・gas の値段と 1 取引の gas の上限・準備の余裕）は、承認した組の定数（`src/deployment-constants.ts` の `STAGE_A_APPROVED.gas`。**仮の値**で P-T13 で出し直す）と、L1 の予約のコードの定数から、facilitator が自分で取る（`mainnetGasPolicyOf`）。env では与えない（testnet の `EVM_FACILITATOR_GAS_CAP_<chainId>` に当たる env は mainnet の形に無い。設計 §6 の「gas の上限の env」はこの形に読み替える）。方針の digest は journal の印（`gas_cap_init.policy`）に書かれ、方針の値が変わった起動は印の違いで断る。記録の上限を上げるのは停止中の `raise-cap` と、オーナーの承認だけ。

**最初の入金の届け出**: gas の鍵のアドレスに ETH を入れた後、その額（wei）を `SUBETHA_MAINNET_INITIAL_FUNDED_WEI` に書いて最初の起動をする。facilitator は確かめた頭の block の残高がこの額と同じ時だけ `gas_cap_init.fundedWei` に書いて起動する。2 回目以降の起動はこの値を使わない（消してよい）。追加の入金は停止中の `raise-cap --add-funded-wei` で記録する。

## 2. 置き場所と初期化の道具

journal のディレクトリ（`SUBETHA_MAINNET_JOURNAL_PATH` の親）の下に、計画が次を決める。どれも別のファイルで、管理されるディレクトリの中に無く、facilitator と診断は Router の journal と別のディレクトリ（`mainnetOutputsProblemOf` が確かめる）。

| もの | パス |
|---|---|
| Router の journal / lock | `<dir>/journal.ndjson` / `<dir>/journal.lock` |
| Router の控え（`ROUTER_JOURNAL_CHECKPOINT_PATH`） | `<dir>/journal.checkpoint.json` |
| credential の保管 | `<dir>/handover-vault` |
| facilitator の journal / 控え | `<dir>/facilitator/journal.ndjson` / `<dir>/facilitator/journal.checkpoint.json` |
| Router の診断（`SUBETHA_DIAGNOSTICS=off` で無し） | `<dir>/diagnostics/router.ndjson` |

**初期化**: 最初の起動の前に 1 回だけ、`tsx tools/journal-init.ts init` を、計画の初期化の env（Router の子の env から鍵・診断・見届けの設定を除いたもの）と、生成した設定を書いたファイルの `ROUTER_CONFIG_PATH` で走らせる。見出しの行と最初の控えを作る。既に journal がある時は断る（上書きしない）。Router は journal が無い・空・`deploymentId` が違う時に起動しない。

## 2a. 配備の記録の欄（起動の前に埋める。値は秘密を含めない）

配備ごとに 1 枚、非公開の運用の記録（このリポジトリの外）に次の欄を埋める。空の欄がある配備は起動しない。

| 欄 | 書くこと | 確かめる人と方法 |
|---|---|---|
| 配備の id | `SUBETHA_MAINNET_DEPLOYMENT_ID` の値 | 運用者。`journal-init new-id` の出力と、起動側の env の値が同じこと |
| **RPC の事業者の独立** | 送信の RPC の事業者名と、証拠の RPC の事業者名（URL・鍵は書かない）。2 つが**別の会社が運営する独立の事業者**であること（同じ会社の別の名前・別の region・再販の関係は独立に数えない） | **オーナー**が確かめて署名する。方法: 2 つの RPC の契約（アカウントの請求元）と、各事業者の公開の会社情報で、運営する会社が別であることを見る。host 名が違うだけでは足りない（計画が自動で見るのは host が同じでないことだけ）。事業者を替えた時は、この欄を書き直してから再起動する |
| gas の署名者 | `SUBETHA_MAINNET_GAS_SIGNER` の値と、最初の入金の額・取引の hash | 運用者が入金し、オーナーがアドレスを確かめる |
| 受取先 | `SUBETHA_MAINNET_RECIPIENT` | オーナー（鍵を持つ人） |
| 承認した上流の一覧 | `SUBETHA_MAINNET_UPSTREAMS` の digest | オーナー |

## 3. 監視と proxy の principal

Router の子の principal は手前の proxy の 1 つだけ（id `proxy`）。Router の health（`GET /healthz`）も principal の認証の後ろにあるので、**見張りも同じ proxy の token を持つ**（入口・見張り・Router の子の 3 か所）。token を替える時は 3 か所を同時に替えて再起動する。公開の入口の `/healthz` は入口そのものの生存だけを答える。facilitator の準備は準備の token で `/ready` を読む。

公開の入口が子へ渡すのは、入口の説明（`GET /x402/v1/handover`）と `/x402/v1/handover/usdc/…` だけ。`/mcp`・見積もり・購入・状態・秘匿・返金・運用者の口・`usdc-mpp` は 404 で、子へ渡らない。返金の運用者の口は loopback の別の port だけで受け、入口は、その port が接続を受けることを確かめてから買い手の口を開く。

## 4. 見届け（witness）の設定と手順

見届けの繰り返しの設定は生成の定数（`MAINNET_PUBLIC.witness`）で、Router の子に `SUBETHA_MAINNET_WITNESS`（JSON）として渡る: `intervalMs` 60000、`maxOrdersPerPass` 16、`maxBackoffMs` 900000、`escalatedIntervalMs` 1800000。形が違えば Router の子は起動しない。運用者が変える値ではない（変えるのはコードの変更とレビュー）。

見届けは読むだけ（署名も決済もしない）。束縛のある全ての注文を、確定した block で、決着と「途中で止まった注文を終わらせる」の 2 つの義務で追う。運用者が取引の hash を知っている時は、運用者の口で示せる:

```
POST http://127.0.0.1:<運用者の port>/operator/handover/reconcile
Authorization: Bearer <運用者の token>
{"paymentId": "...", "txRef": "0x..."}
```

見届けが確かめられない注文は `source_reconcile_escalated` になり、間隔が `escalatedIntervalMs` に延びる。手で決めることはしない（証拠が出るのを待つ）。

**決着までの時間の目安**（2026-12-23 の P-T13b の 5。約束ではない。値は testnet の実購入 3 件と、mainnet の確定の遅れ 14〜20 分からの見込みで、mainnet での実測は実購入の段で取る）:

- 買い手が受け取るもの（払う要求の答えと API の答え）は、testnet の 3 件では 30〜40 秒だった。買い手に示す待ち時間の上限は 150 秒で、これは変えない。
- 確定での決着の記録（`source_reconciled`）は、普通は 30 分前後。長い時は、確定の遅れ + 15 分。Router が止まっていた時は、それ以上（起動し直した後に追う）。
- 遅いのは記録の決着だけで、買い手の受け取りは変わらない。決着の記録が 30 分ほど無いことは、それだけでは異常ではない。
- 見届けが log を探す範囲は、確定の block から 12,000 block（block の間隔 0.2 秒で約 40 分）まで。**これは、取引を log から見つける時の範囲。** 扱いは 3 つに分かれる:
  - 決済の記録がもうある注文（決済の時に facilitator が返した取引で、成立まで確かめたもの）の確定の確かめは、その取引を直接読む。log の探索の範囲によらない。
  - それ以外（見届けの共通の決着。運用者が取引の hash を上の口で示した時も、これ）は、知っている取引を範囲の外でも直接読むが、**それに加えて、確定の block に固定した範囲の探索が、欠けなく、食い違いなく終わることが要る。** 探索が終わらない間（RPC が答えない・範囲が足りない）は、取引が読めていても「まだ」のまま。hash を示しても、すぐに決着するとは限らない。
  - 取引の hash がどこにも無く、取り込みが範囲より古い注文は、見届けでは見つからず格上げになる（運用者が取引を調べ、hash を上の口で示す）。
- 取り込みの block の読み取りの答えが 2 MiB を越える時は、その注文の見届けは「まだ」のまま進まない（決着も格上げも書かない）。長く決着しない注文は、運用者が取引を調べる。

## 5. facilitator の未解決の送信と「ほかの取引が使った（未確認）」

- **未解決の送信**: 意図の行（`submit_intent`）があり、結果（`settled`・`reverted`）・中止・運用者の解決が無い鍵。予約の額で gas の累計に数えたまま。入口ごと止めて（facilitator の子だけを止めると見守りが立て直す）、送った取引の hash（意図の行の `txHash`）を確定した block で確かめ、receipt があれば次の起動の復旧が結果を書く。receipt が無く、署名者の nonce がその取引の nonce を越えた（ほかの取引で埋まった）ことを確かめた時だけ、停止中に解決を書く:

  ```
  resolve --key <key> --gas-used-wei <確かめた実費、無ければ 0> --reason <原因>
  ```

  **コマンドの入口（P-T11）**: `tsx tools/evm-facilitator-mainnet.ts resolve …` と `tsx tools/evm-facilitator-mainnet.ts raise-cap …`（`runMainnetToolCli`）。facilitator と同じ env の名前（`EVM_FACILITATOR_MAINNET_JOURNAL`・`EVM_FACILITATOR_MAINNET_CHECKPOINT`・`EVM_FACILITATOR_MAINNET_DEPLOYMENT_ID` と鍵などの値）を読み、facilitator と同じ lock（journal の隣の `facilitator.lock`）を取る。facilitator が動いている間は、標準エラーに `evm-facilitator-mainnet: facilitator_locked: another facilitator or raise-cap holds the journal lock` を出して何も書かない。**道具を使う前に入口ごと止める**（drain の `drain: complete <id>` を確かめる）: facilitator の子だけを止めると、入口の見守りが新しい facilitator を立て直し、lock を取り直す。両方の道具とも、印のある journal と、それに合う控え・配置の id だけを受ける（印の無い journal は `journal_mark_mismatch`、控えか配置の id の env が無い時は `journal_copy_missing`、控えが合わない時は `journal_copy_mismatch`）。無い journal は作らない。**この版の入口は本番の束だけを使い、env を 1 つも読む前に `facilitator_mainnet_refused` で拒む**（段階 A の束を入口に渡すことは P-T12 でしなかった。P-T13 で本番の拒否と一緒に外す）。そのため、まだ mainnet の運用者の解決と上限の補充はできない。また、入れた額・損失の記録（`raise-cap --add-funded-wei`・`--add-loss-wei`）に要る残高の読み取りの transport を入口は作らない（`gas_balance_unavailable`。本番の transport は P-T13）。上限だけを上げる `--add-wei` は残高を読まない。

  結果の確かめ方: 成功すると終了の符号 0 で、標準出力に `{"event":"resolved_by_operator","network":"eip155:8453","gasUsedWei":"…"}` の 1 行を出す。失敗は 0 でない符号と、標準エラーに決まった語（`resolve_refused: the key is not unresolved` など）。その後の facilitator の起動が通り、準備の口（`/ready`）が ready を返し、その鍵が未解決として数えられていないこと（journal の最後の行が `resolved_by_operator` で、控えがその行まで進んでいること）を確かめる。

  累計は予約と実費の大きい方を数え続ける（下げない）。その鍵とその nonce は二度と使わない。
- **`used_elsewhere_unverified`**（起動の復旧の買い手の側）: 自分の取引の記録が無いまま、authorization がほかの取引で使われていた。mainnet ではこれを確定にしない。動いている間の settle は 500 `authorization_used_unmatched` を返す。Router の側の注文は見届けが確定した block の証拠で決める（`source_reconciled` か `source_reconcile_escalated`）。facilitator の側で運用者がすることは、自分の意図の鍵が残っていれば上の「未解決の送信」と同じ手順で閉じることだけ。買い手の支払いの成否を facilitator の記録で決めない。

## 6. 保留（`balance_unexplained`）と退役

gas の署名者の残高が勘定の範囲（入れた額 − 確定した額 − 未解決の予約 〜 入れた額 − 確定した額）の外に見えたら、facilitator は保留の行（`gas_cap_raise` の `observedBalanceWei` の行。まだ送っていない鍵があれば `unsentKey`）を 1 行書き、以後その journal と署名者を使わない。**解く道は無い。**

**退役（やり直し）**: 新しい gas の鍵（新しい署名者）を作り、ETH を入れ、facilitator の新しい journal のディレクトリで、新しい配備として起動する。Router の journal の印（`deploymentId`）と facilitator の印は同じ値でなければならないので、**Router も新しい配備の id と新しい journal で立て直す**（`journal-init new-id` → 起動側の env を更新 → `journal-init init`）。古い journal は消さずに保存する（返金と記録の確かめに使う。削除の処理は無い）。古い journal の未決の注文は、古い配備を読むだけの手順（見届けと返金の運用者の口）で扱う。

## 6a. 配備の全体の停止を解く（`tools/halt-release.ts`）

Router が受信の証拠の前提の崩れ（実装の slot の値が承認した値と違う・`Upgraded` の log・読めない実装の値）を見ると、`deployment_halted` の行（書けなければ停止の印のファイル）を書き、新しい決済と発行を止める（記録の決まり §3・§4）。**再起動だけでは解けない**（印がある間、Router の組み立ては journal を開かない）。

1. 入口と Router の子を止める（journal の lock が放されていること。lock が取れなければ道具は何も書かずに拒む）。
2. 原因を調べる: 停止の行（またはログ）の `cause`・見た block の番号と hash・見た実装。USDC の proxy の実装が本当に変わったなら、**解かない**（オーナーに上げる。承認した実装を変えるのは束の変更と新しい配備）。
3. 読み違い・一時の異常で、確定した block の実装が承認した値のままだと確かめたら、Router と同じ設定・env（`ROUTER_CONFIG_PATH` と、初期化の道具と同じ env）で走らせる:

   ```
   tsx tools/halt-release.ts release --reason <1 行の理由>
   ```

   停止の行が書けずに印だけが残っている時（`halt_unrecorded`）は、調べた崩れ方と block を示す:

   ```
   tsx tools/halt-release.ts release --reason <理由> --halt-cause <implementation_mismatch|upgraded_log|implementation_malformed> --halt-block-number <10 進> --halt-block-hash <0x..> [--observed-implementation <0x..>]
   ```

4. 道具は、lock → 印がこの配備のものか → journal を読み直す → 確定した anchor で実装が承認した値か、を確かめてから、効いている停止の行が無ければ停止の行を書き、解除の行を書き、控えを同期し、最後に印を消す。停止の印のファイルは、Router が停止の行より**先に**書き、停止の後も残る（消すのはこの道具の最後の段だけ）。

   **解除の行まで書いた後、印を消す前に落ちた時**（`src/core/journal.ts` の `releaseMainnetDeploymentHalt`）: journal では停止はもう解かれている（最後の `deployment_halted` に対応する `deployment_halt_released` がある）が、印が残っている。この時、理由だけの実行（`release --reason …`）は `halt_details_required` で拒まれる（効いている停止の行が無く、印があるので、道具は新しい停止の行を書こうとし、その中身を運用者に求める）。もう一度走らせる時は、**journal の最後の `deployment_halted` の行の値をそのまま**渡す:

   ```
   tsx tools/halt-release.ts release --reason <理由> --halt-cause <その行の cause> --halt-block-number <その行の block.number> --halt-block-hash <その行の block.hash> [--observed-implementation <その行の observedImplementation。行に無ければ付けない>]
   ```

   道具は停止と解除の行をもう 1 組書いてから印を消す（余分な組が 1 つ残るが害は無い）。`--halt-cause` は `implementation_mismatch`・`upgraded_log`・`implementation_malformed` のどれかで、`implementation_mismatch` は見た実装が要り、`implementation_malformed` は見た実装を持たない（記録の決まり §3）。形が合わなければ同じく `halt_details_required` で拒む（何も書かない）。
5. 成功は終了の符号 0 と標準出力の JSON 1 行（解除の結果）。失敗は決まった文の拒否か種類の符号だけ（パス・秘密・RPC の URL は出さない）。
6. §7 の手順で再起動する。

**今の制限**: 道具に渡す証拠の読み手（chain の RPC）はまだ組み立てない。この版では `halt release refused: no evidence reader is wired (the chain RPC connection is not approved yet)` で拒む（P-T13 で渡す）。確かめられない範囲: 崩れを見てから確定した block までの間に実装が差し替えられて戻されたか（その範囲の `Upgraded` の log は探していない）。

## 7. 再起動の手順と、期限の確かめで受け付けのまま残った注文

1. 入口を止める（買い手の口を閉じる → drain）。
2. Router の子と facilitator の子が終わったことを確かめる（journal の lock が放されている）。
3. 起動側の env を確かめる（§1。`SUBETHA_MAINNET_INITIAL_FUNDED_WEI` は最初の起動だけ）。
4. 起動する。順は facilitator → Router の子（運用者の口 → 買い手の口）→ 入口。
5. 起動の後の各注文は設計 §2.4「再起動」の表のとおり: 決済も発行もやり直さない。予約は消費したまま。

`source_settled` を書く時の期限の確かめで残りが足りなかった注文は、**受け付けのまま見届けに渡る**。買い手と運用者に示す決まった文:

> The payment was accepted but could not be confirmed before the order's time limit. The Router will not issue a credential for this order. If the payment settles on chain, contact the refund address shown in the order; refunds follow the published refund policy.

**返金（オーナーの方針）**: 上流に払っていない場合だけ手作業で返す。上流に払った分は返さない。運用者が返してよいのは、返金の運用者の口（`/operator/refunds/candidates` → `plan` → `signed` → `sent`）が対象として出した注文だけで、方針は `router.refunds.policy` = `manual`。

**上流に渡した署名が使われなかった注文（オーナーの決定、2026-12-20）**: Router が上流用の署名（authorization）を**発行した**注文で、その署名が使われずに期限が切れた、または取り消された時は、手作業で返す。ただし、**期限が過ぎ、確定した block で、その authorization が使われていないと確かめた後だけ**。確かめる前は返さない。上の方針「上流に払っていない場合だけ返す」を細かくしたもの（設計 §2.6・§10）。

確かめる順（1 つでも満たさなければ、そこで止めて返さない）:

1. 受信の支払いが確定している: その注文の見届けの決着が `finalized` で、外れていない（`source_displaced` のままでない）。配備が止まっていない・回復中の止めが済んでいる。
2. 署名の期限が過ぎた: 署名の前の記録の行（`handover_authorization`）の `validBefore` より、**確定した block の時刻**が後か等しい。壁の時計では決めない。
3. 署名が使われていない: 2 と同じ確定した block で、記録した `from` と `nonce` の `authorizationState` が偽（使われずに期限が切れた）。または、確定した取り消しの log があり、その nonce の送金の log が無い（取り消し）。使われていれば返さない（上流に払った分）。
4. 1〜3 の後でだけ、返金の運用者の口で返す。返金先は束縛した支払者 1 人、額は注文の額。

**今の道具でできること・できないこと**（2026-12-20 の時点）:

- 返金の運用者の口（`plan`）は、3 の確かめを Router が行う読み取り（`readRefundOutbound`）を、**発行した注文を含む**、署名の前の記録のある全ての兄弟の注文に、判定より先に走らせる（`src/core/handover.ts` の返金の chain の読み取り、`src/core/store.ts` の `markedRefundOutboundTargetsOf`）。使われた・確かめられない時は、そこで `outbound_used`・`outbound_unresolved` で断る。読み取りが通っても、その後の判定（`src/core/refund-eligibility.ts` の `markedSiblingRefusal`）で、発行した注文は **`issued` で断る**（決定の前の、より厳しい決まりのまま。ほかの検査が先に断れば、その理由が返る）。**今の道具では、この場合を返せない。** 決定のとおりに返すには、コードの変更（3 の確かめが通った時に `issued` の拒否を外す）が要り、まだしていない。
- 一覧の道具（`npm run refunds -- list --journal <path>`）は、兄弟の注文がまだ終わっていない・受取先が返金の途中なら `in_progress` と出し、そうでなければ、発行した注文を区分 U（`authorization_recorded`）として出す。運用者は手で chain を読んで返すことはしない。
- 本番の証拠の読み手（Base mainnet の実際の RPC への接続）は、P-T13 までどの入口も作らない。そのため、本番の配備で 2・3 の確かめを今の道具で行う道は、発行していない注文を含めて、まだ無い（P-T14 の testnet の試験の入口は別の話で、本番の配備には使わない）。
- コードが変わるまで、運用者はこの場合を返さない。その注文は記録を保ったまま、オーナーに一覧を渡す。

## 8. 時計の壊れ

単調な時計が戻った、または壁の時計と単調な時計が許容（5 秒）を越えてずれた時、Router は新しい決済を止め、ログに次の決まった文を出す:

- `handover clock check: the monotonic clock went backwards; new settlements and evidence-dependent reconciliation stop until restart`
- `handover clock check: the wall clock and the monotonic clock disagree beyond the tolerance; new settlements stop until restart`

運用者の文: 「時計の異常で新しい支払いの受け付けを止めた。ホストの時刻同期を確かめてから、§7 の手順で再起動する。止まった間の注文は再起動の後に見届けが引き取る。」 再起動の前に時刻同期を直さないと、同じ状態に戻る。

## 9. 予約の枠は戻らない

上限は 200 件・区分の合計 40,600,000（USDC の最小単位）。予約の枠は、注文がその後どうなっても戻さない（決済の前の失敗でも枠を使う。設計 §7.3）。**決済の前の失敗が続くと、200 件より少ない購入で上限に達する。** 上限に達した後の新しい注文は `purchase_count_limit` か `bucket_limit` で断る。上限を広げるには、オーナーの承認の後、新しい束で配備をやり直す（§6 の退役と同じ手順）。

## 10. 診断の符号

Router の診断の符号の一覧（`src/shared/diagnostics.ts` の `DIAG_CODES`）に、承認した上流の一覧の外の断り `upstream_not_approved` を足した（P-T10。前は `unrecognized` と出ていた）。作成の時の断り（`invalid_upstream_url`）と、決済の前の `not_sent` の理由に出る。

## 11. この版に無いもの

- 本番の拒否を外すこと、実際の RPC への接続、本物の値での起動（P-T13。オーナーの承認）。
- facilitator の運用者の道具（`resolve`・`raise-cap`）の入口に段階 A の束を渡すこと（§5。入口は P-T11 で足したが、本番の束で拒む。P-T12 ではせず、P-T13 で本番の拒否と一緒に外す）と、残高の読み取りの transport（P-T13）。
- 停止を解く道具の証拠の読み手（§6a。P-T13）。
- 発行して使われなかった・期限切れの authorization の返金を、返金の運用者の口で行うこと（§7。扱いは 2026-12-20 にオーナーが決めたが、口は今も `issued` で断る。コードの変更が要る）。
- **持ち越し（未解決）**: 返金の送信の側の読み取り（`readRefundOutbound`）の再利用（P-T5d から持ち越し）。P-T10 では小さな再利用の場所が見つからず、手を付けていない。次に返金か facilitator の復旧を触るタスクで、使い回すか、使い回さない理由を書いて閉じる。
