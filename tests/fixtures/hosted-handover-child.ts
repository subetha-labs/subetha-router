/**
 * 試験用の Router の子（`tests/fixtures/hosted-exact-host.ts` が `HX_CHILD` で起動する）。**製品コードではない。**
 * 入口が書いた hosted の設定（`ROUTER_CONFIG_PATH`）から、**実証の route・予算・`subethaExact` の節・`router.handover` の節（あれば）はそのまま**残し、外へ出るものだけを落とす・差し替える:
 * - ほかの静的 route と動的の節（起動時に外の RPC・facilitator を読む）
 * - 静的 route の上流の URL（`HX_TEST_UPSTREAM` の fixture へ）
 * その後、実 `startRouter` を credential handover の試験の能力（実の署名能力・fixture への dial・loopback の facilitator を許す）で起動する（`router-handover-process.ts`）。
 * `router.handover` の節は入口の計画が決めたまま（保管の場所も）: 入口が出さなければ、この子にも無い。
 */
import { readFileSync, writeFileSync } from "node:fs";

import { HOSTED_EXACT } from "../../tools/remote-mcp-config.js";

const configPath = process.env["ROUTER_CONFIG_PATH"] ?? "";
const document = JSON.parse(readFileSync(configPath, "utf8")) as { router: { routes: Record<string, Record<string, unknown>>; dynamic?: unknown }; x402: Record<string, unknown>; subethaExact?: unknown };
const route = document.router.routes[HOSTED_EXACT.routeId];
if (route === undefined || document.subethaExact === undefined) throw new Error("the hosted config has no subetha-exact demonstration route");
const { dynamic: _dynamic, ...router } = document.router;
writeFileSync(configPath, JSON.stringify({ ...document, router: { ...router, routes: { [HOSTED_EXACT.routeId]: route } }, x402: { upstreams: { [HOSTED_EXACT.routeId]: process.env["HX_TEST_UPSTREAM"] ?? "" } } }));
await import("./router-handover-process.js");
