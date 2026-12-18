/**
 * mainnet の最初の 1 経路（`docs/mainnet-first-route.md` 案 B、FR-M2・FR-M3）: 10 月の実証の構成。
 * 生成（`mainnetFirstRouteConfigOf`）と起動の branch（`SUBETHA_MAINNET_FIRST_ROUTE`）は P-T10 で退役した（`docs/mainnet-public-i1-design.md` §1.1・§10 D6）。
 * 期待の変更（P-T10 の行が名指し）: 生成の中身の主張（Tempo の MPP 受信・CoinGecko の上流・予算の区分）は「退役した・拒む」に置き換えた。
 * process の x402 送信の network の能力（Base mainnet の署名の能力を作れること）は、mainnet の形でも使うので、そのまま残す。
 */
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { expect, test } from "vitest";
import { KNOWN_NETWORKS } from "../../src/config.js";
import { hostPlanOf, HostPlanError, launcherSelectsMainnet } from "../../tools/remote-mcp.js";
import * as remoteMcpConfig from "../../tools/remote-mcp-config.js";
import { ProcessEntryError, routerProcessCapabilitiesOf, X402_OUTBOUND_NETWORK_ENV } from "../../tools/rails-entry.js";

const RAILS_NONE = remoteMcpConfig.RAILS_NONE;
const RECEIVER = "0xF88b0f34B0d76a9f55cec6D015eC1dE849De6405";
const outboundKey = generatePrivateKey();
const env = { SUBETHA_OUTBOUND_PRIVATE_KEY: outboundKey, SUBETHA_ROUTER_RECEIVER: RECEIVER, SUBETHA_MPP_INBOUND_SECRET: "0123456789abcdef0123456789abcdef-mainnet-fixture" };
const options = { activation: RAILS_NONE, bind: "127.0.0.1", port: 0, journalPath: "/tmp/m.ndjson", mainnetFirstRoute: true as const };

function reasonOf(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(HostPlanError);
    return (error as HostPlanError).reason;
  }
  return undefined;
}

test("10 月の実証の生成は退役した: 生成の関数・定数は無く、選択肢を与えた計画は「退役した」で拒む（鍵の env を読む前）", () => {
  expect("mainnetFirstRouteConfigOf" in remoteMcpConfig).toBe(false);
  expect("MAINNET_FIRST_ROUTE" in remoteMcpConfig).toBe(false);
  expect(reasonOf(() => hostPlanOf(options, env))).toBe("retired");
  // 鍵の env が無くても、同じ理由（共有の鍵の env を読まない）。
  expect(reasonOf(() => hostPlanOf(options, {}))).toBe("retired");
});

test("10 月の実証の起動の branch は退役した: bind・秘密・RPC に関係なく計画を作らず、入口の本番の拒否もこの選択肢と env の名前を拒む", () => {
  expect(reasonOf(() => hostPlanOf({ ...options, bind: "0.0.0.0" }, env))).toBe("retired");
  expect(reasonOf(() => hostPlanOf(options, { ...env, SUBETHA_MPP_INBOUND_SECRET: "" }))).toBe("retired");
  expect(reasonOf(() => hostPlanOf(options, { ...env, SUBETHA_TEMPO_MAINNET_RPC_URL: "https://tempo-main.example/v1/SECRET" }))).toBe("retired");
  expect(launcherSelectsMainnet(options, {})).toBe(true);
  expect(launcherSelectsMainnet({}, { SUBETHA_MAINNET_FIRST_ROUTE: "1" })).toBe(true);
});

test("process の x402 送信の network: 省略時 Base Sepolia、eip155:8453 で Base mainnet の能力、表に無い・x402 送信の無い network は起動しない", () => {
  const key = generatePrivateKey(), keys = { SUBETHA_OUTBOUND_X402_KEY: key };
  expect(routerProcessCapabilitiesOf(keys).evmSigning!.network).toBe("eip155:84532");
  const mainnet = routerProcessCapabilitiesOf({ ...keys, [X402_OUTBOUND_NETWORK_ENV]: "eip155:8453" });
  expect(mainnet.evmSigning!.network).toBe("eip155:8453");
  expect(mainnet.evmSigning!.signer.address).toBe(privateKeyToAccount(key).address);
  expect(mainnet.mppTempo).toBeUndefined();
  for (const bad of ["eip155:1", "eip155:4217", "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", "nope"]) {
    try { routerProcessCapabilitiesOf({ ...keys, [X402_OUTBOUND_NETWORK_ENV]: bad }); expect.unreachable(bad); }
    catch (error) { expect((error as ProcessEntryError).code).toBe("x402_network"); }
  }
  expect(KNOWN_NETWORKS.find((n) => n.network === "eip155:8453")?.outbound).toContain("x402");
});
