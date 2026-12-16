/**
 * credential handover の合成の下地（`docs/credential-handover-design.md` §2・§4.3・§5.2・§5.3・§9、タスク T-7、要件 SR-H2・FR-H6・FR-H18）。
 * 受取先の検査（純粋関数）、`composeRails` が返す配線（`handover` 無し → 今と同じ形、有り → `dynamic`・`private` 無しで組める）、
 * `forOffer()` の振り分け、設定を付け替えた再起動（両方の向き）、起動時の不足（facilitator・Coordinator の env・署名能力）。
 * 外へは何も送らない（adapter は作るだけ。journal・控え・保管は一時ディレクトリ）。
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createClient, custom, http } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { tempo as tempoMainnet, tempoModerato } from "viem/tempo/chains";
import { afterEach, describe, expect, test, vi } from "vitest";

import { ConfigError, loadRuntimeConfig, type RuntimeConfig } from "../../src/config.js";
import { Budget } from "../../src/core/budget.js";
import { DynamicGate } from "../../src/core/dynamic-gate.js";
import { openJournal } from "../../src/core/journal.js";
import { QuoteLedger } from "../../src/core/quote-ledger.js";
import { HANDOVER_RECIPIENT_EVENT, IntentStore, handoverBindingOf, handoverCreatedPatch, type HandoverCreatedInput, type HandoverRecipient } from "../../src/core/store.js";
import {
  HANDOVER_LEDGER_DIR,
  HANDOVER_RECIPIENT_REFUSALS,
  assertHandoverRecipientsAtStartup,
  assertHandoverTempoClient,
  assertNoPastHandoverRecipient,
  checkHandoverRecipients,
  composeHandover,
  composeRails,
  handoverInboundKeyOf,
  handoverProfileIdOfBinding,
  handoverTempoCapabilityOf,
  handoverTempoOperatorAddressesOf,
  startRouter,
  type HandoverRecipientCheckInput,
  type RouterCapabilities,
} from "../../src/main.js";
import type { InboundOffer, PaymentCredential } from "../../src/ports/inbound.js";
import type { EvmSigningCapability } from "../../src/ports/outbound.js";
import { TEST_NETWORKS } from "../fixtures/known-networks.js";
import { createPayerSpy } from "../fixtures/mpp-payer-spy.js";

const BASE = "eip155:84532";
const OTHER_NETWORK = "eip155:11155111";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const ZUSDC = "0x32c83780bc6Ac14e8A2938d4Fd192d3721ef3D9f";
const SYNTHETIC_ASSET = "0x0000000000000000000000000000000000005ce7";
/** この口に専用の受取先（R）と、付け替え先（R2）。 */
const R = "0x00000000000000000000000000000000000C0FFE";
const R2 = "0x00000000000000000000000000000000000C0FF2";
/** ほかの口の購入が払われたアドレス（A）。 */
const A = "0xF88b0f34B0d76a9f55cec6D015eC1dE849De6405";
const SIGNER = "0x0000000000000000000000000000000000000501";
const URL_PAID = "https://provider.test/v1/paid?x=1";
const DIGEST = "a".repeat(64);
const GEN = "0123456789abcdef0123456789abcdef";

type Doc = Record<string, unknown>;
/** 中身を読ませない credential（adapter は spy か、束縛の段で断る）。 */
const CREDENTIAL = {} as unknown as PaymentCredential;

/** 実鍵の能力のつもりの object（署名には触れない: adapter は作るだけ）。 */
const REAL_EVM: EvmSigningCapability = {
  network: BASE,
  signer: { address: SIGNER, signTypedData: async () => "0x" } as unknown as EvmSigningCapability["signer"],
  kind: "real-key",
};

const destination = (): Doc => ({ scheme: "exact", network: BASE, asset: USDC, decimals: 6, tokenDomain: { name: "USDC", version: "2" } });
const usdcProfile = (payTo: string = R): Doc => ({ id: "ho-usdc", pay: "usdc", sourceRail: "x402", source: { network: BASE, asset: USDC, decimals: 6, payTo }, destination: destination(), maxUpstreamAmount: "10000", fee: { flat: "1000", bps: 0, min: "1000" } });
const zusdcProfile = (): Doc => ({ id: "ho-zusdc", pay: "zusdc", sourceRail: "subetha-exact", source: { network: BASE, asset: ZUSDC, decimals: 6 }, destination: destination(), maxUpstreamAmount: "10000", fee: { flat: "1000", bps: 0, min: "1000" } });

interface Setup {
  /** この口のプロファイル（`null` なら `handover` 節そのものが無い）。 */
  readonly profiles?: Doc[] | null;
  /** `handover` 節に足す・置き換える欄（上流が MPP のプロファイルの `tempo`・予算）。 */
  readonly handover?: Doc;
  /** 静的 route を足す（x402 受信で `payTo` に受ける）。 */
  readonly staticX402Recipient?: string;
  readonly env?: Record<string, string | undefined>;
  /** journal・控え・保管の置き場（再起動の試験で使い回す）。 */
  readonly dir?: string;
}

/** `dynamic`・`private` の無い構成: MPP 送信（SubEtha 受信）の静的 route 1 本 + この口。 */
function setup(options: Setup = {}): { env: Record<string, string>; dir: string; journalPath: string; vaultDir: string } {
  const dir = options.dir ?? mkdtempSync(path.join(os.tmpdir(), "handover-compose-"));
  const vaultDir = path.join(dir, "vault");
  const routes: Record<string, Doc> = {
    "r-mpp": {
      routeId: "r-mpp",
      canonicalPath: "/v1/routes/r-mpp/resource",
      rail: "mpp",
      source: { amount: "1500", asset: SYNTHETIC_ASSET, decimals: 6, network: OTHER_NETWORK },
      destination: { scheme: "tempo/charge", network: "eip155:42431", asset: "0x20c0000000000000000000000000000000000000", payTo: "0x00000000000000000000000000000000000000b1" },
    },
  };
  if (options.staticX402Recipient !== undefined) {
    routes["r-usdc"] = {
      routeId: "r-usdc",
      canonicalPath: "/v1/routes/r-usdc/resource",
      rail: "mpp",
      sourceRail: "x402",
      source: { amount: "1500", asset: USDC, decimals: 6, network: BASE, payTo: options.staticX402Recipient },
      destination: { scheme: "tempo/charge", network: "eip155:42431", asset: "0x20c0000000000000000000000000000000000000", payTo: "0x00000000000000000000000000000000000000b1" },
    };
  }
  const profiles = options.profiles === undefined ? [usdcProfile(), zusdcProfile()] : options.profiles;
  const document = {
    router: {
      approvalTtlMs: 60_000,
      routes,
      budget: {
        maxPurchases: 8,
        buckets: [
          { network: OTHER_NETWORK, asset: SYNTHETIC_ASSET, maxTotal: "100000", maxPerPurchase: "5000" },
          { network: BASE, asset: USDC, maxTotal: "100000", maxPerPurchase: "5000" },
          { network: "eip155:42431", asset: "0x20c0000000000000000000000000000000000000", maxTotal: "100000", maxPerPurchase: "5000" },
        ],
      },
      ...(profiles === null
        ? {}
        : {
            handover: {
              profiles,
              budget: { maxPurchases: 20, buckets: [{ network: BASE, asset: USDC, maxTotal: "1000000", maxPerPurchase: "20000" }] },
              limits: { maxUnsettledPromotionsPerDay: 5 },
              acceptSeconds: 120,
              issueGraceMs: 60_000,
              minCredentialLifetimeMs: 40_000,
              vaultDir,
              maxStoredCredentials: 64,
              maxStoredBytes: 1_048_576,
              ...options.handover,
            },
          }),
    },
    x402: { upstreams: Object.fromEntries(Object.keys(routes).map((routeId) => [routeId, "http://127.0.0.1:9/v1/eth/snapshot"])) },
  };
  const file = path.join(dir, "router.config.json");
  writeFileSync(file, JSON.stringify(document));
  const tokenFile = path.join(dir, "subetha-exact.token");
  writeFileSync(tokenFile, "t".repeat(32));
  chmodSync(tokenFile, 0o600);
  const journalPath = path.join(dir, "journal.ndjson");
  const env: Record<string, string> = {
    ROUTER_CONFIG_PATH: file,
    ROUTER_PRINCIPAL_TOKENS: "a:b",
    ROUTER_ADAPTER_MODE: "real",
    ROUTER_SUBETHA_FACILITATOR_URL: "https://facilitator.other.test",
    ROUTER_X402_INBOUND_FACILITATOR_URL: "https://x402-facilitator.other.test",
    ROUTER_SUBETHA_EXACT_FACILITATOR_URL: "https://facilitator-testnet.subethalabs.com/p/router-hosted",
    ROUTER_SUBETHA_EXACT_TOKEN_FILE: tokenFile,
    ROUTER_JOURNAL_PATH: journalPath,
    ROUTER_HTTP_PORT: "0",
  };
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return { env, dir, journalPath, vaultDir };
}

const capabilitiesOf = (extra: Partial<RouterCapabilities> = {}): RouterCapabilities => ({ evmSigning: REAL_EVM, mppTempo: createPayerSpy().capability(), knownNetworksForTest: TEST_NETWORKS, ...extra });

function load(env: Record<string, string>): RuntimeConfig {
  return loadRuntimeConfig(env, (file) => readFileSync(file, "utf8"), { networks: TEST_NETWORKS });
}

function compose(options: Setup = {}, capabilities: RouterCapabilities = capabilitiesOf()) {
  const made = setup(options);
  const config = load(made.env);
  const notes: string[] = [];
  const rails = composeRails(config, capabilities, () => {}, (message) => notes.push(message));
  return { ...made, config, rails, notes };
}

const offerOf = (routeBinding: string): InboundOffer =>
  ({ scheme: "exact", network: BASE, asset: USDC, amount: "11000", payTo: R, maxTimeoutSeconds: 60, extra: { entry: "handover", challengeNonce: "0x01", routeBinding } }) as unknown as InboundOffer;

/** journal の行（1 行 1 JSON）。 */
const rowsOf = (journalPath: string): Array<{ event: string; patch: Record<string, unknown> }> =>
  existsSync(journalPath) ? readFileSync(journalPath, "utf8").split("\n").filter((line) => line !== "").map((line) => JSON.parse(line) as { event: string; patch: Record<string, unknown> }) : [];

afterEach(() => {
  vi.restoreAllMocks();
});

describe("受取先の検査（純粋関数。設計 §5.3）", () => {
  const own: HandoverRecipient = { network: BASE, asset: USDC, payTo: R };
  const base: HandoverRecipientCheckInput = { current: [own], others: [], registered: [], journal: [], signers: [] };

  test("どれにも当たらなければ通り、未登録の今の受取先を返す", () => {
    expect(checkHandoverRecipients(base)).toEqual({ ok: true, register: [own] });
    expect(checkHandoverRecipients({ ...base, current: [] })).toEqual({ ok: true, register: [] });
  });

  test("(i) 今のほかの口の受取先が、登録済みの（今または過去の）この口の受取先と一致 → 起動しない", () => {
    // 過去の受取先（今の設定には無い）にも当たる。
    expect(checkHandoverRecipients({ ...base, current: [{ ...own, payTo: R2 }], others: [{ network: BASE, asset: USDC, payTo: R }], registered: [own] })).toEqual({ ok: false, reason: "entry_recipient_is_handover_recipient" });
    expect(checkHandoverRecipients({ ...base, others: [{ network: BASE, asset: USDC, payTo: R }], registered: [own] })).toEqual({ ok: false, reason: "entry_recipient_is_handover_recipient" });
  });

  test("この口が設定に無い起動でも、今の route・動的プロファイルの受取先が過去のこの口の受取先なら起動しない（`assertNoPastHandoverRecipient`）", () => {
    const routerOf = (staticPayTo: string, dynamicPayTo?: string): RuntimeConfig["router"] =>
      ({
        routes: { "r-1": { source: { network: BASE, asset: USDC, payTo: staticPayTo } } },
        ...(dynamicPayTo === undefined ? {} : { dynamic: { profiles: { "d-1": { source: { network: BASE, asset: USDC.toLowerCase(), payTo: dynamicPayTo } } } } }),
      }) as unknown as RuntimeConfig["router"];
    const message = HANDOVER_RECIPIENT_REFUSALS.entry_recipient_is_handover_recipient;
    expect(() => assertNoPastHandoverRecipient(routerOf(R), [own])).toThrow(new ConfigError(message));
    expect(() => assertNoPastHandoverRecipient(routerOf(R2, R.toLowerCase()), [own])).toThrow(new ConfigError(message));
    // 当たらなければ通る（登録が無い・別のアドレス・別の network の登録）。
    expect(() => assertNoPastHandoverRecipient(routerOf(R), [])).not.toThrow();
    expect(() => assertNoPastHandoverRecipient(routerOf(R2, R2), [own])).not.toThrow();
    expect(() => assertNoPastHandoverRecipient(routerOf(R), [{ ...own, network: OTHER_NETWORK }])).not.toThrow();
  });

  test("(ii) 今のこの口の受取先が、journal のこの口でない購入の受取先と一致 → 起動しない", () => {
    expect(checkHandoverRecipients({ ...base, journal: [{ network: BASE, asset: USDC, payTo: R }] })).toEqual({ ok: false, reason: "handover_recipient_has_other_purchases" });
  });

  test("(iii) 今のこの口の受取先が、その network の送信鍵のアドレスと一致 → 起動しない", () => {
    expect(checkHandoverRecipients({ ...base, signers: [{ network: BASE, address: R }] })).toEqual({ ok: false, reason: "handover_recipient_is_signer" });
    // 別の network の送信鍵は当たらない。
    expect(checkHandoverRecipients({ ...base, signers: [{ network: OTHER_NETWORK, address: R }] })).toEqual({ ok: true, register: [own] });
  });

  test("address と資産は大文字小文字を区別しない（3 つとも）", () => {
    const upper = R.toUpperCase().replace("0X", "0x");
    const lowerAsset = USDC.toLowerCase();
    expect(checkHandoverRecipients({ ...base, current: [{ ...own, payTo: R2 }], others: [{ network: BASE, asset: lowerAsset, payTo: upper }], registered: [{ ...own, payTo: R.toLowerCase() }] }).ok).toBe(false);
    expect(checkHandoverRecipients({ ...base, journal: [{ network: BASE, asset: lowerAsset, payTo: upper }] }).ok).toBe(false);
    expect(checkHandoverRecipients({ ...base, signers: [{ network: BASE, address: upper }] }).ok).toBe(false);
  });

  test("network か資産が違えば衝突ではない", () => {
    expect(checkHandoverRecipients({ ...base, others: [{ network: OTHER_NETWORK, asset: USDC, payTo: R }, { network: BASE, asset: ZUSDC, payTo: R }], registered: [own] })).toEqual({ ok: true, register: [] });
    expect(checkHandoverRecipients({ ...base, journal: [{ network: OTHER_NETWORK, asset: USDC, payTo: R }, { network: BASE, asset: ZUSDC, payTo: R }] })).toEqual({ ok: true, register: [own] });
  });

  test("登録は 1 回だけ: 登録済み（綴り違いを含む）は返さず、同じ受取先を 2 度返さない", () => {
    expect(checkHandoverRecipients({ ...base, registered: [{ network: BASE, asset: USDC.toLowerCase(), payTo: R.toLowerCase() }] })).toEqual({ ok: true, register: [] });
    expect(checkHandoverRecipients({ ...base, current: [own, { ...own, payTo: R.toLowerCase() }] })).toEqual({ ok: true, register: [own] });
  });

  test("検査の順は (i) → (ii) → (iii)、固定文に address は無い", () => {
    const all: HandoverRecipientCheckInput = { current: [own], others: [{ network: BASE, asset: USDC, payTo: R }], registered: [own], journal: [own], signers: [{ network: BASE, address: R }] };
    expect(checkHandoverRecipients(all)).toEqual({ ok: false, reason: "entry_recipient_is_handover_recipient" });
    expect(checkHandoverRecipients({ ...all, others: [] })).toEqual({ ok: false, reason: "handover_recipient_has_other_purchases" });
    expect(checkHandoverRecipients({ ...all, others: [], journal: [] })).toEqual({ ok: false, reason: "handover_recipient_is_signer" });
    for (const message of Object.values(HANDOVER_RECIPIENT_REFUSALS)) expect(message).not.toMatch(/0x[0-9a-fA-F]{6,}/);
  });
});

describe("束縛の読み取り（`handoverBindingOf` の逆）", () => {
  test("この口の形ならプロファイルの ID、ほかの形は undefined、この口の形で読めないものは profileId 無し", () => {
    expect(handoverProfileIdOfBinding(handoverBindingOf("ho-usdc", URL_PAID, DIGEST, GEN))).toEqual({ profileId: "ho-usdc" });
    // 静的 route（3 要素。routeId が `handover` でも）・動的・秘匿の束縛はこの口の形ではない。
    expect(handoverProfileIdOfBinding("handover|GET|%2Fv1%2Froutes%2Fhandover%2Fresource")).toBeUndefined();
    expect(handoverProfileIdOfBinding("dynamic|p|GET|https%3A%2F%2Fprovider.test%2F")).toBeUndefined();
    expect(handoverProfileIdOfBinding("r1|GET|%2Fv1%2Froutes%2Fr1%2Fresource")).toBeUndefined();
    // 6 要素で先頭語が `handover` だが、method 違い・復号できない・符号化し直すと一致しない。
    expect(handoverProfileIdOfBinding(`handover|ho-usdc|POST|${encodeURIComponent(URL_PAID)}|${DIGEST}|${GEN}`)).toEqual({ profileId: undefined });
    expect(handoverProfileIdOfBinding(`handover|%E0%A4%A|GET|x|${DIGEST}|${GEN}`)).toEqual({ profileId: undefined });
    expect(handoverProfileIdOfBinding(`handover|ho-usdc|GET|${URL_PAID}|${DIGEST}|${GEN}`)).toEqual({ profileId: undefined });
  });
});

describe("合成: `handover` 無し", () => {
  test("返る合成は今と同じ形で、この口の配線は無い（`handover` の束縛は今と同じ拒否）", async () => {
    const without = compose({ profiles: null, env: { ROUTER_X402_INBOUND_FACILITATOR_URL: undefined, ROUTER_SUBETHA_EXACT_FACILITATOR_URL: undefined, ROUTER_SUBETHA_EXACT_TOKEN_FILE: undefined } });
    expect(without.rails).not.toHaveProperty("handover");
    // 静的 route だけの構成の今の鍵（`startup`・`shutdown`・`private`・`dynamic`・`exactPricing` は無い）。
    expect(Object.keys(without.rails).sort()).toEqual(["balanceOf", "bindConsumed", "inbound", "outbound"]);
    expect(without.notes).toEqual([]);
    const offer = offerOf(handoverBindingOf("ho-usdc", URL_PAID, DIGEST, GEN));
    expect(() => without.rails.inbound.preflight(offer, CREDENTIAL, Date.now())).toThrow("no inbound rail for offer route binding");
    await expect(without.rails.inbound.checkSignature!(offer, CREDENTIAL)).resolves.toBe(false);
    // 設定に無ければ、保管も控えも作られない。
    expect(existsSync(without.vaultDir)).toBe(false);
    expect(existsSync(path.join(without.dir, HANDOVER_LEDGER_DIR))).toBe(false);
  });
});

describe("合成: `handover` 有り・`dynamic` 無し・`private` 無し", () => {
  test("配線が組まれる（2 つの受信 adapter・送信 rail・門・守られた transport）。`dynamic`・`private` の配線は無い", () => {
    const { rails, config } = compose();
    expect(config.router.dynamic).toBeUndefined();
    expect(config.router.private).toBeUndefined();
    expect(rails).not.toHaveProperty("dynamic");
    expect(rails).not.toHaveProperty("private");
    const wiring = rails.handover!;
    expect(wiring.config).toBe(config.router.handover);
    expect(Object.keys(wiring.inbound).sort()).toEqual(["ho-usdc", "ho-zusdc"]);
    // USDC はこの口に専用の実体（手元の署名の検査を持つ）、zUSDC は `subetha-exact` の adapter（別の実体）。
    expect(typeof wiring.inbound["ho-usdc"]!.checkSignature).toBe("function");
    expect(wiring.inbound["ho-zusdc"]).not.toBe(wiring.inbound["ho-usdc"]);
    expect(typeof wiring.inbound["ho-zusdc"]!.release).toBe("function");
    // 送信 rail: 送らない x402（宛先の network が同じなら 1 つを共有）。
    expect(wiring.rails["ho-usdc"]!.rail).toBe("x402");
    expect(wiring.rails["ho-zusdc"]).toBe(wiring.rails["ho-usdc"]);
    expect(typeof wiring.rails["ho-usdc"]!.discover).toBe("function");
    expect(typeof wiring.rails["ho-usdc"]!.issueCredential).toBe("function");
    expect(wiring.rails["ho-usdc"]).not.toHaveProperty("pay");
    expect(wiring.gate).toBeInstanceOf(DynamicGate);
    expect(wiring.transport.allowLoopback).toBe(false);
    expect(wiring.transport.boundsDns).toBe(true);
    expect(wiring.recipients.current).toEqual([{ network: BASE, asset: USDC, payTo: R }]);
    expect(wiring.recipients.signers).toEqual([{ network: BASE, address: SIGNER }]);
    // `subetha-exact` の adapter は静的 route が使っていなくても作られ、ledger の open（startup）と lock の解放（shutdown）が合成に載る。
    expect(typeof rails.startup).toBe("function");
    expect(typeof rails.shutdown).toBe("function");
  });

  test("守られた transport は loopback に接続せず、宛先アドレスの枠はこの口の門が数える", async () => {
    const { rails } = compose();
    const wiring = rails.handover!;
    await expect(wiring.rails["ho-usdc"]!.discover("ho-usdc", { url: "https://127.0.0.1:9/paid", method: "GET" })).rejects.toThrow();
    // 門はこの口の `handover.limits` から（既定の上限）。同じアドレスの同時数の上限を超えると門が断る。
    const leases = [];
    for (;;) {
      const admitted = wiring.gate.admitAddresses(["203.0.113.7"]);
      if (!admitted.ok) {
        expect(admitted.reason).toMatch(/address/);
        break;
      }
      leases.push(admitted.lease);
      expect(leases.length).toBeLessThan(10_000);
    }
    expect(leases.length).toBeGreaterThan(0);
    for (const lease of leases) lease.release();
  });

  test("`forOffer()` は `handover|…` の束縛をそのプロファイルの adapter に届け、知らない束縛は今と同じ拒否", async () => {
    const { rails } = compose();
    const wiring = rails.handover!;
    const usdc = wiring.inbound["ho-usdc"]!;
    const zusdc = wiring.inbound["ho-zusdc"]!;
    const accepted = { ok: true } as unknown as ReturnType<typeof usdc.preflight>;
    const usdcPreflight = vi.spyOn(usdc, "preflight").mockReturnValue(accepted);
    const zusdcPreflight = vi.spyOn(zusdc, "preflight").mockReturnValue(accepted);
    const usdcCheck = vi.spyOn(usdc, "checkSignature").mockResolvedValue(true);
    const usdcOffer = offerOf(handoverBindingOf("ho-usdc", URL_PAID, DIGEST, GEN));
    const zusdcOffer = offerOf(handoverBindingOf("ho-zusdc", URL_PAID, DIGEST, GEN));

    expect(rails.inbound.preflight(usdcOffer, CREDENTIAL, 1)).toBe(accepted);
    expect(usdcPreflight).toHaveBeenCalledTimes(1);
    expect(zusdcPreflight).toHaveBeenCalledTimes(0);
    expect(rails.inbound.preflight(zusdcOffer, CREDENTIAL, 1)).toBe(accepted);
    expect(zusdcPreflight).toHaveBeenCalledTimes(1);
    expect(usdcPreflight).toHaveBeenCalledTimes(1);

    // 手元の署名の検査は包みを通る: adapter が `true` を返したときだけ `true`、それ以外（`true` でない値・例外・知らない束縛）は `false`。
    await expect(rails.inbound.checkSignature!(usdcOffer, CREDENTIAL)).resolves.toBe(true);
    usdcCheck.mockResolvedValue("yes" as unknown as boolean);
    await expect(rails.inbound.checkSignature!(usdcOffer, CREDENTIAL)).resolves.toBe(false);
    usdcCheck.mockRejectedValue(new Error("boom"));
    await expect(rails.inbound.checkSignature!(usdcOffer, CREDENTIAL)).resolves.toBe(false);

    // 知らないプロファイル・読めない束縛・ほかの口の束縛。
    for (const binding of [
      handoverBindingOf("ho-unknown", URL_PAID, DIGEST, GEN),
      `handover|ho-usdc|POST|${encodeURIComponent(URL_PAID)}|${DIGEST}|${GEN}`,
      `handover|ho-usdc|GET|${URL_PAID}|${DIGEST}|${GEN}`,
      "handover|ho-usdc",
      "nobody|GET|%2Fv1%2Froutes%2Fnobody%2Fresource",
    ]) {
      expect(() => rails.inbound.preflight(offerOf(binding), CREDENTIAL, 1), binding).toThrow("no inbound rail for offer route binding");
      await expect(rails.inbound.checkSignature!(offerOf(binding), CREDENTIAL)).resolves.toBe(false);
    }
    expect(usdcPreflight).toHaveBeenCalledTimes(1);
    expect(zusdcPreflight).toHaveBeenCalledTimes(1);
  });

  test("`createOffer` は profileId でこの口の adapter に届き、USDC の実体は印の無い要求を拒む", async () => {
    const { rails } = compose();
    const usdc = rails.handover!.inbound["ho-usdc"]!;
    const request = { routeId: "ho-usdc", amount: "11000", asset: USDC, network: BASE, routeBinding: handoverBindingOf("ho-usdc", URL_PAID, DIGEST, GEN), nowMs: Date.now() };
    await expect(rails.inbound.createOffer(request)).rejects.toThrow(/only offers marked for the handover entry/);
    const offer = await rails.inbound.createOffer({ ...request, entry: "handover" });
    expect(offer.payTo).toBe(R);
    expect(offer.extra["entry"]).toBe("handover");
    // 同じ offer は包み越しに同じ実体へ戻る（束縛の先頭語で引く）。
    const preflight = vi.spyOn(usdc, "preflight");
    rails.inbound.preflight(offer, CREDENTIAL, Date.now());
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(handoverInboundKeyOf("ho-usdc")).toBe("handover:ho-usdc");
  });

  test("`open`: 受取先を登録し、予算・控え・保管を作る（保管は照合まで閉じたまま）。2 度目の登録は書かない", async () => {
    const { rails, journalPath, dir, vaultDir } = compose();
    const wiring = rails.handover!;
    const journal = await openJournal({ journalPath });
    try {
      const store = await IntentStore.load(journal);
      const storage = await wiring.open({ journal, store, journalPath });
      try {
        expect(storage.budget).toBeInstanceOf(Budget);
        expect(storage.ledger).toBeInstanceOf(QuoteLedger);
        expect(statSync(path.join(dir, HANDOVER_LEDGER_DIR)).isDirectory()).toBe(true);
        expect(existsSync(path.join(dir, "dynamic-quotes"))).toBe(false);
        expect(storage.vault.dir).toBe(vaultDir);
        expect(statSync(vaultDir).mode & 0o777).toBe(0o700);
        // `recount` はまだ（core の照合が呼ぶ）: 枠は取れない。
        expect(storage.vault.reserve("pay-1")).toBe(false);
        expect(store.handoverRecipients()).toEqual([{ network: BASE, asset: USDC, payTo: R }]);
        await wiring.assertRecipients(store);
      } finally {
        await storage.ledger.close();
      }
    } finally {
      await journal.close();
    }
    expect(rowsOf(journalPath).filter((row) => row.event === HANDOVER_RECIPIENT_EVENT)).toEqual([expect.objectContaining({ patch: { network: BASE, asset: USDC, payTo: R } })]);
    // 再起動（同じ設定）: 登録済みなので行は増えない。
    await assertHandoverRecipientsAtStartup(wiring, journalPath);
    expect(rowsOf(journalPath).filter((row) => row.event === HANDOVER_RECIPIENT_EVENT)).toHaveLength(1);
  });

  test("testnet の合成の `open` は、注文の控えを今までどおりの開き方で開く（symlink を拒む旗は mainnet の形だけ）", async () => {
    const { rails, journalPath } = compose();
    const journal = await openJournal({ journalPath });
    const spy = vi.spyOn(QuoteLedger, "open");
    try {
      const store = await IntentStore.load(journal);
      const storage = await rails.handover!.open({ journal, store, journalPath });
      await storage.ledger.close();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]?.[0]).not.toHaveProperty("refuseSymlinkFiles");
    } finally {
      spy.mockRestore();
      await journal.close();
    }
  });

  test("zUSDC だけの構成でも組める（x402 の facilitator は要らない。登録する受取先は無い）", async () => {
    const { rails, journalPath } = compose({ profiles: [zusdcProfile()], env: { ROUTER_X402_INBOUND_FACILITATOR_URL: undefined } });
    expect(Object.keys(rails.handover!.inbound)).toEqual(["ho-zusdc"]);
    await assertHandoverRecipientsAtStartup(rails.handover!, journalPath);
    expect(rowsOf(journalPath)).toEqual([]);
  });
});

describe("設定を付け替えた再起動は起動しない（設計 §5.3、両方の向き）", () => {
  test("この口の受取先 R を登録した後、R を静的 route の受取先にする → 起動しない", async () => {
    const first = compose({ profiles: [usdcProfile(R)] });
    await assertHandoverRecipientsAtStartup(first.rails.handover!, first.journalPath);
    expect(rowsOf(first.journalPath).map((row) => row.event)).toEqual([HANDOVER_RECIPIENT_EVENT]);

    // 2 回目: この口の受取先は R2 に替え、R は静的 route（x402 受信）の受取先に。設定の検査（今の設定どうし）は通る。
    const second = compose({ dir: first.dir, profiles: [usdcProfile(R2)], staticX402Recipient: R.toLowerCase() });
    const refusal = assertHandoverRecipientsAtStartup(second.rails.handover!, second.journalPath);
    await expect(refusal).rejects.toThrow(ConfigError);
    await expect(refusal).rejects.toThrow(HANDOVER_RECIPIENT_REFUSALS.entry_recipient_is_handover_recipient);
    // 断ったときは何も登録しない（R2 の行は無い）。lock は返っている。
    expect(rowsOf(first.journalPath).map((row) => row.patch["payTo"])).toEqual([R]);
    await (await openJournal({ journalPath: first.journalPath })).close();

    // 実合成（`startRouter`）も同じ所で止まり、listen しない。
    const saved: Record<string, string | undefined> = {};
    for (const key of new Set([...Object.keys(second.env), "ROUTER_SUBETHA_EXACT_FACILITATOR_URL", "ROUTER_SUBETHA_EXACT_TOKEN_FILE"])) saved[key] = process.env[key];
    Object.assign(process.env, second.env);
    const written: string[] = [];
    const originalWrite = process.stdout.write;
    process.stdout.write = ((chunk: unknown) => { written.push(String(chunk)); return true; }) as typeof process.stdout.write;
    try {
      await expect(startRouter(capabilitiesOf())).rejects.toThrow(HANDOVER_RECIPIENT_REFUSALS.entry_recipient_is_handover_recipient);
    } finally {
      process.stdout.write = originalWrite;
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    expect(written.join("")).not.toContain("listening");
    await (await openJournal({ journalPath: first.journalPath })).close();
  });

  test("journal にこの口でない購入（受取先 A）がある → A をこの口の受取先にすると起動しない。この口の購入は数えない", async () => {
    const made = setup({ profiles: [usdcProfile(A)] });
    const input: HandoverCreatedInput = {
      quoteId: "0xquote-1",
      principalId: "alice",
      requestId: "req-1",
      source: { amount: "11000", asset: USDC.toLowerCase(), network: BASE, offer: { scheme: "exact", network: BASE, asset: USDC, amount: "11000", payTo: A.toLowerCase(), maxTimeoutSeconds: 60, extra: { challengeNonce: "0xquote-1", expiresAt: 1_800_000_110, routeBinding: "r-usdc|GET|%2Fv1%2Froutes%2Fr-usdc%2Fresource" } } as HandoverCreatedInput["source"]["offer"] },
      destination: { quoted: "10000", asset: USDC, network: BASE },
      quoteFingerprint: `sha256:${"0".repeat(64)}`,
      approvalDeadlineMs: 1_800_000_050_000,
      handover: { orderDigest: DIGEST, pay: "usdc", profileId: "ho-usdc", url: URL_PAID, gen: GEN, upstreamOffer: { scheme: "exact", network: BASE, asset: USDC, amount: "10000", payTo: "0x901404CCf8A4e61050fc3CAe4A26b05fDc136fE1", extra: {} }, pricing: { upstreamAmount: "10000", converted: "10000", fee: "1000", total: "11000" }, acceptBy: 1_800_000_050_000, issueBy: 1_800_000_080_000, termsFingerprint: `sha256:${"7".repeat(64)}` },
    };
    // この口の購入の行（受取先 A）だけなら当たらない。
    const ownPatch = handoverCreatedPatch({ ...input, source: { ...input.source, offer: { ...input.source.offer, extra: { entry: "handover", challengeNonce: "0xquote-1", expiresAt: 1_800_000_110, routeBinding: handoverBindingOf("ho-usdc", URL_PAID, DIGEST, GEN) } } as HandoverCreatedInput["source"]["offer"] } });
    let journal = await openJournal({ journalPath: made.journalPath });
    await (await IntentStore.load(journal)).append("pay-own", "created", ownPatch);
    await journal.close();
    const wiring = composeRails(load(made.env), capabilitiesOf(), () => {}, () => {}).handover!;
    await assertHandoverRecipientsAtStartup(wiring, made.journalPath);
    expect(rowsOf(made.journalPath).filter((row) => row.event === HANDOVER_RECIPIENT_EVENT)).toHaveLength(1);

    // ほかの口の購入（`handover` 欄の無い `created`。受取先は綴り違いの A）。
    const { handover: _dropped, ...staticPatch } = handoverCreatedPatch({ ...input, quoteId: "0xquote-2", requestId: "req-2" }) as Record<string, unknown>;
    journal = await openJournal({ journalPath: made.journalPath });
    await (await IntentStore.load(journal)).append("pay-static", "created", staticPatch);
    await journal.close();
    const refusal = assertHandoverRecipientsAtStartup(wiring, made.journalPath);
    await expect(refusal).rejects.toThrow(ConfigError);
    await expect(refusal).rejects.toThrow(HANDOVER_RECIPIENT_REFUSALS.handover_recipient_has_other_purchases);

    // 新しい journal で、まだ登録の無い A に同じ購入がある場合（付け替えの直後）も、登録せずに断る。
    const fresh = setup({ profiles: [usdcProfile(A)] });
    journal = await openJournal({ journalPath: fresh.journalPath });
    await (await IntentStore.load(journal)).append("pay-static", "created", staticPatch);
    await journal.close();
    const freshWiring = composeRails(load(fresh.env), capabilitiesOf(), () => {}, () => {}).handover!;
    await expect(assertHandoverRecipientsAtStartup(freshWiring, fresh.journalPath)).rejects.toThrow(HANDOVER_RECIPIENT_REFUSALS.handover_recipient_has_other_purchases);
    expect(rowsOf(fresh.journalPath).filter((row) => row.event === HANDOVER_RECIPIENT_EVENT)).toEqual([]);
    // 別の network の購入なら当たらない。
    const elsewhere = setup({ profiles: [usdcProfile(A)] });
    journal = await openJournal({ journalPath: elsewhere.journalPath });
    await (await IntentStore.load(journal)).append("pay-static", "created", { ...staticPatch, source: { ...(staticPatch["source"] as Record<string, unknown>), network: OTHER_NETWORK } });
    await journal.close();
    await assertHandoverRecipientsAtStartup(composeRails(load(elsewhere.env), capabilitiesOf(), () => {}, () => {}).handover!, elsewhere.journalPath);
  });

  test("この口の受取先が Router の送信鍵のアドレス → 合成の時に起動しない", () => {
    expect(() => compose({ profiles: [usdcProfile(SIGNER.toUpperCase().replace("0X", "0x"))] })).toThrow(HANDOVER_RECIPIENT_REFUSALS.handover_recipient_is_signer);
    expect(() => compose({ profiles: [usdcProfile(SIGNER)] })).toThrow(ConfigError);
  });
});

describe("合成: 上流が MPP のプロファイル（`docs/handover-mpp-upstream-design.md` §8）", () => {
  const MODERATO = "eip155:42431";
  const PATH_USD = "0x20c0000000000000000000000000000000000000";
  /** その場で作る試験の鍵（資金は無い。署名には使わない）。 */
  const TEMPO_ACCOUNT = privateKeyToAccount(generatePrivateKey());
  const TEMPO_SIGNER = TEMPO_ACCOUNT.address;
  const RPC_URL = "https://rpc.tempo.other.test";
  const plainClient = (chain: typeof tempoModerato = tempoModerato) => createClient({ chain, transport: http(RPC_URL, { retryCount: 0 }) });
  const mppDestination = (): Doc => ({ scheme: "tempo/charge", network: MODERATO, asset: PATH_USD, decimals: 6, feeAsset: PATH_USD, maxFee: "5000" });
  const usdcMpp = (payTo: string = R): Doc => ({ ...usdcProfile(payTo), id: "ho-usdc-mpp", entry: "usdc-mpp", rail: "mpp", destination: mppDestination() });
  const zusdcMpp = (): Doc => ({ ...zusdcProfile(), id: "ho-zusdc-mpp", entry: "zusdc-mpp", rail: "mpp", destination: mppDestination() });
  const MPP_HANDOVER: Doc = {
    tempo: {},
    budget: { maxPurchases: 20, buckets: [{ network: BASE, asset: USDC, maxTotal: "1000000", maxPerPurchase: "20000" }, { network: MODERATO, asset: PATH_USD, maxTotal: "1000000", maxPerPurchase: "20000" }] },
  };
  /** 実鍵のつもりの Tempo の能力（署名には触れない: rail は作るだけ）。 */
  const realTempo = (overrides: Record<string, unknown> = {}): NonNullable<RouterCapabilities["mppTempo"]> =>
    createPayerSpy({ chainId: 42431 }).capability({ kind: "real-key", account: TEMPO_ACCOUNT as never, getClient: () => plainClient() as never, ...overrides } as never);
  const mixed = (): Doc[] => [usdcProfile(), zusdcProfile(), usdcMpp(), zusdcMpp()];

  test("MPP のプロファイルがあるときだけ Tempo の rail が組まれる。x402 のプロファイルの配線は今と同じ", () => {
    const { rails } = compose({ profiles: mixed(), handover: MPP_HANDOVER }, capabilitiesOf({ mppTempo: realTempo() }));
    const wiring = rails.handover!;
    expect(Object.keys(wiring.inbound).sort()).toEqual(["ho-usdc", "ho-usdc-mpp", "ho-zusdc", "ho-zusdc-mpp"]);
    // x402 の送信 rail は x402 のプロファイルにだけ。MPP のプロファイルは Tempo の rail（用意と署名だけ。送る口は無い）。
    expect(Object.keys(wiring.rails).sort()).toEqual(["ho-usdc", "ho-zusdc"]);
    expect(wiring.tempoRail?.rail).toBe("mpp");
    for (const method of ["discover", "estimateFee", "sizeBound", "prepare", "sign"] as const) expect(typeof wiring.tempoRail![method]).toBe("function");
    expect(wiring.tempoRail).not.toHaveProperty("pay");
    // 送信鍵の検査に Tempo の送信鍵が入る。
    expect(wiring.recipients.signers).toEqual([{ network: BASE, address: SIGNER }, { network: MODERATO, address: TEMPO_SIGNER }]);
    // x402 だけの構成では Tempo の rail は無い（今と同じ形）。
    const plain = compose().rails.handover!;
    expect(plain).not.toHaveProperty("tempoRail");
    expect(plain.recipients.signers).toEqual([{ network: BASE, address: SIGNER }]);
  });

  test("MPP のプロファイルだけの構成でも組める（x402 の送信の署名能力は要らない）", () => {
    const { evmSigning: _dropped, ...withoutEvm } = capabilitiesOf({ mppTempo: realTempo() });
    const { rails } = compose({ profiles: [usdcMpp(), zusdcMpp()], handover: MPP_HANDOVER }, withoutEvm);
    expect(rails.handover!.rails).toEqual({});
    expect(rails.handover!.tempoRail?.rail).toBe("mpp");
  });

  test("missing capability: MPP のプロファイルがあるのに Tempo の能力が無い・署名しない fixture → `signer_not_authorized`（起動しない）", () => {
    const made = setup({ profiles: mixed(), handover: MPP_HANDOVER });
    const attempt = (capabilities: RouterCapabilities): unknown => composeRails(load(made.env), capabilities, () => {}, () => {});
    const { mppTempo: _dropped, ...withoutTempo } = capabilitiesOf();
    // 静的 route の MPP 送信も能力を使うので、この口の検査そのものは `composeHandover` で見る。
    const config = load(made.env);
    const deps = { evmByNetwork: new Map([[BASE, REAL_EVM]]), operatorAddresses: [], denyHosts: [], guardedTransport: () => ({ allowLoopback: false, boundsDns: true }) as never, usdcInbound: () => ({ rail: {} }) as never, zusdcInbound: () => ({}) as never };
    expect(() => composeHandover(config, deps)).toThrow(expect.objectContaining({ code: "signer_not_authorized" }));
    expect(() => composeHandover(config, { ...deps, mppTempo: createPayerSpy({ chainId: 42431 }).capability() })).toThrow(expect.objectContaining({ code: "signer_not_authorized" }));
    expect(() => composeHandover(config, { ...deps, mppTempo: realTempo() })).not.toThrow();
    // 合成の全体でも起動しない。
    expect(() => attempt(withoutTempo)).toThrow();
    expect(() => attempt(capabilitiesOf())).toThrow(expect.objectContaining({ code: "signer_not_authorized" }));
  });

  test("Tempo の rail の運用者の集合は、この口の全てのプロファイルの専用の受取先を含む（受取先の無い zUSDC のプロファイルの rail でも、USDC の受取先に払う challenge を通さない）", () => {
    const made = setup({ profiles: mixed(), handover: MPP_HANDOVER });
    const all = load(made.env).router.handover!.profiles;
    const receivers = all.flatMap((profile) => (profile.source.payTo === undefined ? [] : [profile.source.payTo]));
    expect(receivers.length).toBeGreaterThan(0);
    expect(all.some((profile) => profile.rail === "mpp" && profile.source.payTo === undefined)).toBe(true);
    const operator = `0x${"7".repeat(40)}`;
    // 受取先は最初の一覧に無い: 足されるのは関数の仕事。
    expect(handoverTempoOperatorAddressesOf(all, [operator])).toEqual([...new Set([operator, ...receivers])]);
    // プロファイルごとに受取先が違っても全部入る（重複は 1 つ）。
    const first = `0x${"a".repeat(40)}`;
    const second = `0x${"b".repeat(40)}`;
    const synthetic = [{ source: { payTo: first } }, { source: {} }, { source: { payTo: second } }, { source: { payTo: first } }] as never;
    expect(handoverTempoOperatorAddressesOf(synthetic, [operator])).toEqual([operator, first, second]);
    expect(handoverTempoOperatorAddressesOf([], [operator])).toEqual([operator]);
  });

  test("能力が別の chain・local でない account → 起動しない", () => {
    const made = setup({ profiles: mixed(), handover: MPP_HANDOVER });
    const config = load(made.env);
    const profiles = config.router.handover!.profiles.filter((profile) => profile.rail === "mpp") as never;
    expect(() => handoverTempoCapabilityOf(createPayerSpy({ chainId: 4217 }).capability({ kind: "real-key", account: TEMPO_ACCOUNT as never }), profiles)).toThrow("the Tempo capability is for another chain");
    // rail の署名口が受けるのは、秘密鍵の local account だけ: json-rpc・印の無い local・署名の関数の無いものは起動しない。
    const unsupported = "must hold a local private-key account that can sign transactions";
    expect(() => handoverTempoCapabilityOf(realTempo({ account: { address: TEMPO_SIGNER, type: "json-rpc" } }), profiles)).toThrow(unsupported);
    expect(() => handoverTempoCapabilityOf(realTempo({ account: { address: TEMPO_SIGNER, type: "local", signTransaction: async () => "0x" } }), profiles)).toThrow(unsupported);
    expect(() => handoverTempoCapabilityOf(realTempo({ account: { address: TEMPO_SIGNER, type: "local", source: "privateKey" } }), profiles)).toThrow(unsupported);
    expect(() => handoverTempoCapabilityOf(realTempo({ account: { address: TEMPO_SIGNER, type: "local", source: "custom", signTransaction: async () => "0x" } }), profiles)).toThrow(ConfigError);
    expect(handoverTempoCapabilityOf(realTempo(), profiles).account.address).toBe(TEMPO_SIGNER);
  });

  test("起動時の確認: 能力の client は素の http transport・プロファイルの chain、RPC のホストは拒否ホストに申告済み（上流の宛先にできない）", async () => {
    const declared = capabilitiesOf({ mppTempo: realTempo(), dependencyUrls: [RPC_URL] });
    const { rails } = compose({ profiles: mixed(), handover: MPP_HANDOVER }, declared);
    expect(rails.handover!.denyHosts).toContain("rpc.tempo.other.test");
    await expect(rails.handover!.verify!()).resolves.toBeUndefined();
    // 申告していない RPC のホスト → 起動しない（そのホストを上流の宛先にできてしまうため）。
    const undeclared = compose({ profiles: mixed(), handover: MPP_HANDOVER }, capabilitiesOf({ mppTempo: realTempo() })).rails.handover!;
    await expect(undeclared.verify!()).rejects.toThrow("the Tempo capability's RPC host must be declared in RouterCapabilities.dependencyUrls (handover deny hosts)");
    await expect(undeclared.verify!()).rejects.toBeInstanceOf(ConfigError);
    // 素の http でない transport、別の chain の client → 起動しない。
    const config = load(setup({ profiles: mixed(), handover: MPP_HANDOVER }).env);
    const profiles = config.router.handover!.profiles.filter((profile) => profile.rail === "mpp") as never;
    const plainHttp = "must use viem's plain http transport on the profile's chain";
    await expect(assertHandoverTempoClient(realTempo({ getClient: () => createClient({ chain: tempoModerato, transport: custom({ request: async () => null }) }) }), profiles, ["rpc.tempo.other.test"])).rejects.toThrow(plainHttp);
    await expect(assertHandoverTempoClient(realTempo({ getClient: () => plainClient(tempoMainnet as never) }), profiles, ["rpc.tempo.other.test"])).rejects.toThrow(plainHttp);
    await expect(assertHandoverTempoClient(realTempo(), profiles, ["rpc.tempo.other.test"])).resolves.toBeUndefined();
    await expect(assertHandoverTempoClient(realTempo(), profiles, [])).rejects.toBeInstanceOf(ConfigError);
    // x402 だけの構成には、この確認そのものが無い。
    expect(compose().rails.handover).not.toHaveProperty("verify");
  });

  test("この口の受取先が Tempo の送信鍵のアドレスでも、network が違えば衝突ではない（受取先は Base、送信鍵は Tempo）", () => {
    expect(() => compose({ profiles: [usdcMpp(TEMPO_SIGNER)], handover: MPP_HANDOVER }, capabilitiesOf({ mppTempo: realTempo() }))).not.toThrow();
  });
});

describe("起動時の不足（`handover` 有り）", () => {
  test("USDC の network の x402 facilitator が無い → 動的の x402 受信と同じ起動失敗", () => {
    const { env } = setup({ env: { ROUTER_X402_INBOUND_FACILITATOR_URL: undefined } });
    expect(() => load(env)).toThrow(ConfigError);
    expect(() => load(env)).toThrow('ROUTER_X402_INBOUND_FACILITATOR_URL is required when a route uses sourceRail "x402"');
    // 表の照合を通らない構成（設定を直接渡す）でも、合成が同じ文で止める。
    const config = load(setup().env);
    const { x402InboundFacilitatorUrl: _dropped, ...real } = config.real!;
    expect(() => composeRails({ ...config, real }, capabilitiesOf(), () => {}, () => {})).toThrow('ROUTER_X402_INBOUND_FACILITATOR_URL is required when a route uses sourceRail "x402"');
  });

  test("zUSDC のプロファイルがあるのに Coordinator の env が無い → 静的 route と同じ起動失敗", () => {
    expect(() => load(setup({ env: { ROUTER_SUBETHA_EXACT_FACILITATOR_URL: undefined, ROUTER_SUBETHA_EXACT_TOKEN_FILE: undefined } }).env)).toThrow(/ROUTER_SUBETHA_EXACT_FACILITATOR_URL is required/);
    expect(() => load(setup({ env: { ROUTER_SUBETHA_EXACT_TOKEN_FILE: undefined } }).env)).toThrow(/ROUTER_SUBETHA_EXACT_TOKEN_FILE is required/);
    expect(() => load(setup({ env: { ROUTER_SUBETHA_EXACT_TOKEN_FILE: undefined } }).env)).toThrow(ConfigError);
    // 設定を直接渡しても、adapter が無ければ合成が止める。
    const config = load(setup().env);
    const { subethaExact: _dropped, ...real } = config.real!;
    const direct = (): unknown => composeRails({ ...config, real }, capabilitiesOf(), () => {}, () => {});
    expect(direct).toThrow(ConfigError);
    expect(direct).toThrow(/ROUTER_SUBETHA_EXACT_FACILITATOR_URL and ROUTER_SUBETHA_EXACT_TOKEN_FILE are required when a handover profile uses sourceRail "subetha-exact"/);
    // token のファイルが 0600 でなければ、静的 route のときと同じく合成で止まる。
    const loose = setup();
    chmodSync(loose.env["ROUTER_SUBETHA_EXACT_TOKEN_FILE"]!, 0o644);
    expect(() => composeRails(load(loose.env), capabilitiesOf(), () => {}, () => {})).toThrow(/the secret file must have mode 0600/);
  });

  test("宛先の network の署名能力が無い → `signer_not_authorized`（偽の署名者で代替しない）", () => {
    const { env } = setup();
    const attempt = (capabilities: RouterCapabilities): unknown => composeRails(load(env), capabilities, () => {}, () => {});
    const { evmSigning: _dropped, ...withoutEvm } = capabilitiesOf();
    expect(() => attempt(withoutEvm)).toThrow(expect.objectContaining({ code: "signer_not_authorized" }));
    // 別の network の能力だけでも同じ。
    expect(() => attempt({ ...withoutEvm, evmSigning: { ...REAL_EVM, network: OTHER_NETWORK } })).toThrow(expect.objectContaining({ code: "signer_not_authorized" }));
    // 署名しない fixture の能力は送信 rail が受けない。
    expect(() => attempt({ ...withoutEvm, evmSigning: { ...REAL_EVM, kind: "non-signing-fixture" } })).toThrow(/does not accept a non-signing fixture capability/);
  });

  test("合成レール（synthetic）ではこの口は組めない（動的・秘匿と同じ扱い）", () => {
    const made = setup({ profiles: [usdcProfile()] });
    const document = JSON.parse(readFileSync(made.env["ROUTER_CONFIG_PATH"]!, "utf8")) as { router: Doc; x402?: unknown; synthetic?: unknown };
    delete document.x402;
    document.synthetic = { facilitatorUrl: "http://127.0.0.1:9", upstreams: { "r-mpp": "http://127.0.0.1:9/v1/eth/snapshot" } };
    writeFileSync(made.env["ROUTER_CONFIG_PATH"]!, JSON.stringify(document));
    const config = loadRuntimeConfig({ ...made.env, ROUTER_ADAPTER_MODE: "synthetic" }, (file) => readFileSync(file, "utf8"));
    expect(() => composeRails(config, {}, () => {}, () => {})).toThrow("credential handover is not available with the synthetic rails");
    expect(() => composeRails(config, {}, () => {}, () => {})).toThrow(ConfigError);
  });
});
