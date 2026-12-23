/**
 * 自前の facilitator の起動の断りの理由の分類（タスク P-T11。持ち主は facilitator の側: `tools/evm-facilitator.ts` と `tools/evm-facilitator-mainnet.ts` の
 * `StartupError` の理由の全て）。入口の見守り（`tools/remote-mcp.ts` の `superviseMainnetFacilitator`）はこれだけを読んで、立て直すかを決める。
 *
 * - **恒久**（立て直しても変わらない。運用者の作業が要る）: 決まった設定の拒否、残る journal の状態（退役・印と控えの食い違い・欠け）、
 *   読み直しでは変わらない journal の中身の食い違い、確かめた食い違い、lock（見守りは自分の子の終了を待ってから立て直すので、持っているのはほかのもの）。
 * - **一時**（chain・RPC・ファイルの観測で、次の読み取りでは変わり得る）: 読めない・遅い・頭が古い・記録した receipt が今は見えない・receipt の無い取引の
 *   nonce の進み、など。見守りは間隔を倍にしながら立て直す。
 * 理由の一覧は、2 つのモジュールの `StartupError` を作る所をソースから数え上げた試験（`tests/unit/evm-facilitator-startup-reasons.test.ts`）とちょうど同じ。
 * facilitator 自身が退役・保留を決める仕方は変えない（ここは出力の読み方だけ）。
 */

/** 起動の断りの理由（出力の文の頭の語。testnet の設定の文 `EVM_FACILITATOR_*` は 1 つの理由 `testnet_config_invalid` に、使い方の文は `usage` にまとめる）。 */
export type FacilitatorStartupReason =
  | "chain_io_unavailable"
  | "deployment_id_invalid"
  | "facilitator_locked"
  | "facilitator_mainnet_refused"
  | "gas_balance_unavailable"
  | "gas_balance_unexplained"
  | "gas_cap_env_mismatch"
  | "gas_correction_inconsistent"
  | "gas_funded_over_frame"
  | "gas_signer_mismatch"
  | "initial_funding_mismatch"
  | "initial_funding_undeclared"
  | "journal_copy_mismatch"
  | "journal_copy_missing"
  | "journal_copy_unavailable"
  | "journal_cost_unverifiable"
  | "journal_gas_cap_invalid"
  | "journal_malformed"
  | "journal_mark_mismatch"
  | "journal_network_mismatch"
  | "journal_old_format"
  | "journal_transition_invalid"
  | "journal_unavailable"
  | "l1_fee_form_unavailable"
  | "l1_fee_form_unverified"
  | "listen_failed"
  | "listen_refused"
  | "lock_unavailable"
  | "log_unavailable"
  | "mainnet_bind_not_loopback"
  | "mainnet_bundle_mismatch"
  | "mainnet_env_invalid"
  | "mainnet_env_unknown"
  | "mainnet_mixed_with_testnet"
  | "mainnet_test_override"
  | "mainnet_records_incomplete"
  | "mainnet_signer_mismatch"
  | "mainnet_signer_not_separate"
  | "mainnet_tokens_not_distinct"
  | "preflight_chain_id"
  | "preflight_domain"
  | "preflight_head_reorged"
  | "preflight_head_stale"
  | "preflight_implementation"
  | "preflight_proxy"
  | "preflight_rpc_unavailable"
  | "raise_cap_refused"
  | "receipt_changed"
  | "receipt_incomplete"
  | "receipt_missing"
  | "recovery_inconsistent"
  | "recovery_unavailable"
  | "resolve_refused"
  | "rpc_check_failed"
  | "rpc_transport_unavailable"
  | "shutdown_incomplete"
  | "signer_nonce_lagging"
  | "signer_nonce_unexplained"
  | "signer_nonce_unreceipted"
  | "signer_not_fresh"
  | "testnet_config_invalid"
  | "usage";

/** 理由ごとの分類（欠けた理由はコンパイルで断る）。 */
export const FACILITATOR_STARTUP_REASONS = Object.freeze({
  // 決まった設定の拒否
  facilitator_mainnet_refused: "permanent",
  mainnet_bundle_mismatch: "permanent",
  mainnet_env_invalid: "permanent",
  mainnet_env_unknown: "permanent",
  mainnet_test_override: "permanent",
  mainnet_bind_not_loopback: "permanent",
  mainnet_mixed_with_testnet: "permanent",
  mainnet_signer_mismatch: "permanent",
  mainnet_signer_not_separate: "permanent",
  mainnet_tokens_not_distinct: "permanent",
  mainnet_records_incomplete: "permanent",
  deployment_id_invalid: "permanent",
  signer_not_fresh: "permanent",
  gas_signer_mismatch: "permanent",
  initial_funding_mismatch: "permanent",
  initial_funding_undeclared: "permanent",
  gas_cap_env_mismatch: "permanent",
  testnet_config_invalid: "permanent",
  usage: "permanent",
  // chain の決まった形（chain id・token の実装・proxy・domain・手数料の形）: 読み直しでは変わらない
  preflight_chain_id: "permanent",
  preflight_implementation: "permanent",
  preflight_proxy: "permanent",
  preflight_domain: "permanent",
  l1_fee_form_unverified: "permanent",
  // 残る journal の状態（退役・印と控え）
  gas_balance_unexplained: "permanent",
  journal_mark_mismatch: "permanent",
  journal_copy_mismatch: "permanent",
  journal_copy_missing: "permanent",
  journal_old_format: "permanent",
  // 読み直しでは変わらない journal の中身の食い違い
  gas_funded_over_frame: "permanent",
  gas_correction_inconsistent: "permanent",
  journal_malformed: "permanent",
  journal_transition_invalid: "permanent",
  journal_gas_cap_invalid: "permanent",
  journal_network_mismatch: "permanent",
  journal_cost_unverifiable: "permanent",
  // 確かめた食い違い
  recovery_inconsistent: "permanent",
  receipt_changed: "permanent",
  signer_nonce_unexplained: "permanent",
  // lock（ほかの持ち主）
  facilitator_locked: "permanent",
  // 停止中の道具の断り（同じ入力では同じ断り）
  raise_cap_refused: "permanent",
  resolve_refused: "permanent",
  // 一時: chain・RPC の観測
  preflight_rpc_unavailable: "transient",
  preflight_head_stale: "transient",
  preflight_head_reorged: "transient",
  rpc_transport_unavailable: "transient",
  rpc_check_failed: "transient",
  chain_io_unavailable: "transient",
  recovery_unavailable: "transient",
  gas_balance_unavailable: "transient",
  l1_fee_form_unavailable: "transient",
  receipt_missing: "transient",
  receipt_incomplete: "transient",
  signer_nonce_unreceipted: "transient",
  signer_nonce_lagging: "transient",
  // 一時: ファイル・listen・停止の途中
  journal_unavailable: "transient",
  journal_copy_unavailable: "transient",
  lock_unavailable: "transient",
  log_unavailable: "transient",
  listen_failed: "transient",
  listen_refused: "transient",
  shutdown_incomplete: "transient",
} as const satisfies Record<FacilitatorStartupReason, "permanent" | "transient">);

/** 恒久の理由。 */
export type FacilitatorPermanentReason = { [K in FacilitatorStartupReason]: (typeof FACILITATOR_STARTUP_REASONS)[K] extends "permanent" ? K : never }[FacilitatorStartupReason];

const CONFIG = "fix the facilitator configuration (environment or bundle) for this deployment, then restart the entry";
const CHAIN_SHAPE = "the chain or token no longer has the approved shape; stop the entry and investigate before any restart";
const RESTORE = "stop the entry; the facilitator journal or its checkpoint needs the operator restore procedure (runbook)";
const INVESTIGATE = "stop the entry and investigate the facilitator records against the chain; leave the records unchanged until the cause is known";

/** 恒久の理由ごとの運用者の作業（固定の文。手順は `docs/mainnet-self-facilitator-runbook.md`）。 */
export const FACILITATOR_PERMANENT_ADVICE: Readonly<Record<FacilitatorPermanentReason, string>> = Object.freeze({
  facilitator_mainnet_refused: "this facilitator executable refuses the deployment bundle; the deployment is not enabled for mainnet",
  mainnet_bundle_mismatch: "the bundle does not match the approved values; redeploy with the approved bundle",
  mainnet_env_invalid: CONFIG,
  mainnet_env_unknown: CONFIG,
  mainnet_test_override: "the production entry was started with a test-only override; start it through the production launcher without overrides",
  mainnet_bind_not_loopback: CONFIG,
  mainnet_mixed_with_testnet: CONFIG,
  mainnet_signer_mismatch: CONFIG,
  mainnet_signer_not_separate: CONFIG,
  mainnet_tokens_not_distinct: CONFIG,
  mainnet_records_incomplete: CONFIG,
  deployment_id_invalid: CONFIG,
  signer_not_fresh: "the gas signer has history on chain; a fresh signer and a new journal are required (runbook)",
  gas_signer_mismatch: "the gas key does not match the signer recorded in the journal; use the matching key or a new journal (runbook)",
  initial_funding_mismatch: "the declared initial funding does not match the signer balance; correct the declaration, then restart the entry",
  initial_funding_undeclared: "the initial funding is not declared; declare it, then restart the entry",
  gas_cap_env_mismatch: CONFIG,
  testnet_config_invalid: CONFIG,
  usage: CONFIG,
  preflight_chain_id: "the send RPC serves another chain; fix the RPC configuration, then restart the entry",
  preflight_implementation: CHAIN_SHAPE,
  preflight_proxy: CHAIN_SHAPE,
  preflight_domain: CHAIN_SHAPE,
  l1_fee_form_unverified: CHAIN_SHAPE,
  gas_balance_unexplained: "the gas signer and its journal are retired; deploy a new signer and journal (runbook)",
  journal_mark_mismatch: "the facilitator journal does not belong to this deployment; stop the entry and check the journal and checkpoint paths",
  journal_copy_mismatch: RESTORE,
  journal_copy_missing: RESTORE,
  journal_old_format: "the facilitator journal has an old format; start with a new journal (runbook)",
  gas_funded_over_frame: RESTORE,
  gas_correction_inconsistent: RESTORE,
  journal_malformed: RESTORE,
  journal_transition_invalid: RESTORE,
  journal_gas_cap_invalid: RESTORE,
  journal_network_mismatch: "the facilitator journal belongs to another network; stop the entry and check the journal path",
  journal_cost_unverifiable: RESTORE,
  recovery_inconsistent: INVESTIGATE,
  receipt_changed: "a recorded result changed on chain; stop the entry and investigate it (the stopped operator tool does not apply to recorded results)",
  signer_nonce_unexplained: "the gas signer's chain nonce does not match the records (an outside transaction, a lagging provider, or a resolved intent that was never sent); stop the entry and investigate; resolve an open key with the stopped tool only after confirming it (runbook section 5)",
  facilitator_locked: "another process holds the facilitator journal lock; stop it, then restart the entry",
  raise_cap_refused: CONFIG,
  resolve_refused: CONFIG,
});

/**
 * 出力の文（`StartupError` の文。入口は子の出力の `evm-facilitator(-mainnet)?: ` の後を渡す）から理由を読む。
 * 頭の小文字の語（`:`・空白・文の終わりまで）が理由。testnet の設定の文（`EVM_FACILITATOR_` で始まる）は `testnet_config_invalid`、使い方の文（`usage:`）は `usage`。
 * 一覧に無い文は `undefined`（見守りは一時として扱う）。
 */
export function facilitatorStartupReasonOf(message: string): FacilitatorStartupReason | undefined {
  if (message.startsWith("EVM_FACILITATOR_")) return "testnet_config_invalid";
  const token = /^([a-z][a-z0-9_]*)(?=$|[: ])/.exec(message)?.[1];
  if (token === undefined || !Object.hasOwn(FACILITATOR_STARTUP_REASONS, token)) return undefined;
  return token as FacilitatorStartupReason;
}
