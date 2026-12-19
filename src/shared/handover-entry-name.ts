/**
 * credential handover の入口の名前の文法（1 つだけ。`docs/mainnet-public-i1-design.md` §6「入口（ingress）」、タスク P-T10）。
 * 設定の `handover.profiles[].entry`（`src/config.ts`）、Router の入口のパスの `{pay}`（`src/http/handover-entry.ts`）、公開の入口の proxy が通す名前
 * （`src/mcp/x402-proxy.ts`）が、この同じ正規表現を使う（`usdc-mpp` などの `-` を含む名前を通す）。依存の無い module（循環の import を作らない）。
 */
export const HANDOVER_ENTRY_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
