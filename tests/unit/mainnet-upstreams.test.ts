/**
 * 承認した上流だけ（`docs/mainnet-public-i1-design.md` §4、タスク P-T7）。
 *
 * - 正規化と照合（1 つずつの関数）: 符号化・大文字小文字・末尾の `/`・点の区切り・既定の port・IDN・userinfo・query と fragment・IP の表記・二重の符号化。
 * - 一覧は起動の後に変わらない（深く凍った封の済んだ値）。digest は正準の直列化から 1 度だけ。指紋（`termsFingerprint`）には一覧がある時だけ入る。
 * - 境: 注文の作成の読み取りの前（origin と path）と後（選んだ offer の受取先）、決済の前の読み直しの前、発行の前の読み直しの前、鍵を呼ぶ直前の最後の守り。
 * - 一覧を替えた再起動: 古い未払いの注文は断る（既存の注文を返す道では期限切れと同じ）、発行済みの署名は取り直せる。
 *
 * 上流の未払いの読み取り（`discover`）は偽物で、呼ばれた回数と URL を数える（本物の通信は無い。transport は呼ばれたら投げる）。
 */
import { afterEach, describe, expect, test, vi } from "vitest";

const upstream = vi.hoisted(() => ({
  offers: [] as unknown[],
  discovered: [] as string[],
  lastGuard: undefined as unknown,
  onIssue: undefined as ((args: Record<string, unknown>) => unknown) | undefined,
}));
vi.mock("../../src/adapters/outbound/x402-issue.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/adapters/outbound/x402-issue.js")>();
  return {
    ...actual,
    createHandoverX402Rail: (...args: Parameters<typeof actual.createHandoverX402Rail>) => {
      const rail = actual.createHandoverX402Rail(...args);
      return {
        ...rail,
        discover: async (_profileId: string, target: { readonly url: string }) => {
          upstream.discovered.push(target.url);
          return { offers: upstream.offers, challenge: { accepts: upstream.offers, resource: { url: target.url } } };
        },
        issueCredential: async (issueArgs: Parameters<typeof rail.issueCredential>[0]) => {
          upstream.lastGuard = issueArgs.lastGuard;
          const instead = upstream.onIssue?.(issueArgs as unknown as Record<string, unknown>);
          return instead === undefined ? rail.issueCredential(issueArgs) : instead;
        },
      };
    },
  };
});

/**
 * 照合（`upstreamApproved`）の呼び出しを数え、n 回目から先を「外」にできる包み（境ごとの単独の試験。一覧は起動の後に変わらないので、実際の道では
 * 後の境だけが外れることは起きない。各境を外した時の帰結を、ほかの境に頼らずに確かめるための試験だけの差し替え）。既定は本物そのもの。
 */
const approval = vi.hoisted(() => ({ calls: [] as { readonly payTo: boolean }[], denyFrom: undefined as number | undefined }));
vi.mock("../../src/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/config.js")>();
  return {
    ...actual,
    upstreamApproved: (...args: Parameters<typeof actual.upstreamApproved>) => {
      approval.calls.push({ payTo: Object.hasOwn(args[1], "payTo") });
      if (approval.denyFrom !== undefined && approval.calls.length >= approval.denyFrom) return false;
      return actual.upstreamApproved(...args);
    },
  };
});

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

import { createX402ChallengeReader } from "../../src/adapters/outbound/x402-dynamic.js";
import { ConfigError, HANDOVER_TEMPO_DEFAULTS, handoverAuthoritativeTermsOf, isSealedHandoverUpstreams, parseHandover, parseHandoverUpstreams, upstreamApproved, upstreamResourceOf, type HandoverUpstreams } from "../../src/config.js";
import { handoverLedgerDirOf, mainnetRuntimeConfigOfDocument, type MainnetRuntimeConfig } from "../../src/config-mainnet.js";
import { fingerprintOf } from "../../src/core/intent.js";
import type { GuardedTransport } from "../../src/net/guarded-fetch.js";
import type { SigningGuardCheck, SigningStatement } from "../../src/ports/outbound.js";
import { TEST_HANDOVER_RECIPIENT, TEST_MAINNET_SHAPE_CONSTANTS, syntheticMainnetRouterConfig, validMainnetRaw } from "../fixtures/mainnet-shape-config.js";
import { USDC_PROFILE, ZUSDC_PROFILE, handoverConfig, presentedFor } from "./handover-core-helpers.js";
import { USDC_MPP_PROFILE } from "./handover-mpp-core-helpers.js";
import { URL_A, UPSTREAM, UPSTREAM_PAY_TO, fromOf, nonceOf } from "./mainnet-signing-helpers.js";
import { buy, closeRigs, counted, eventsOf, openOrder, orderInput, restart, rowOf, start, type Rig } from "./mainnet-p6-rig.js";

upstream.offers = [UPSTREAM];
afterEach(async () => {
  upstream.offers = [UPSTREAM];
  upstream.discovered = [];
  upstream.lastGuard = undefined;
  upstream.onIssue = undefined;
  approval.calls = [];
  approval.denyFrom = undefined;
  vi.restoreAllMocks();
  await closeRigs();
});

const PROFILE = "usdc-base";
const ORIGIN = "https://upstream.example";
const OUTSIDE_PAY_TO = "0x3333333333333333333333333333333333333333";
const listOf = (entries: unknown[]): HandoverUpstreams => parseHandoverUpstreams(entries, [{ profileId: PROFILE }], [TEST_HANDOVER_RECIPIENT]);
const LIST = listOf([{ profile: PROFILE, origin: ORIGIN, path: "/v1", payTo: [UPSTREAM_PAY_TO] }]);

function configError(run: () => unknown): ConfigError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return error as ConfigError;
  }
  throw new Error("expected a ConfigError");
}

// ───────────────────────── 一覧の読み取り（設定）

describe("handover.upstreams の読み取り", () => {
  test("正しい一覧は通る。行の順・受取先の順と大文字小文字が違っても、正規化の後の形と digest は同じ", () => {
    const a = listOf([
      { profile: PROFILE, origin: ORIGIN, path: "/v1", payTo: ["0x2222222222222222222222222222222222222222", "0xAAaaAAaaAAaaAAaaAAaaAAaaAAaaAAaaAAaaAAaa"] },
      { profile: PROFILE, origin: "https://xn--bcher-kva.example", payTo: ["0x2222222222222222222222222222222222222222"] },
    ]);
    const b = listOf([
      { profile: PROFILE, origin: "https://xn--bcher-kva.example", path: "/", payTo: ["0x2222222222222222222222222222222222222222"] },
      { profile: PROFILE, origin: ORIGIN, path: "/v1", payTo: ["0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "0x2222222222222222222222222222222222222222"] },
    ]);
    expect(a.entries).toEqual(b.entries);
    expect(a.digest).toBe(b.digest);
    expect(a.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(a.entries.map((entry) => entry.path)).toEqual(["/v1", "/"]);
    expect(a.entries[0]!.payTo).toEqual(["0x2222222222222222222222222222222222222222", "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]);
  });

  test("違う一覧は違う digest（受取先 1 つ、path 1 つの違いでも）", () => {
    const base = { profile: PROFILE, origin: ORIGIN, path: "/v1", payTo: [UPSTREAM_PAY_TO] };
    expect(listOf([{ ...base, path: "/v2" }]).digest).not.toBe(LIST.digest);
    expect(listOf([{ ...base, payTo: [UPSTREAM_PAY_TO, OUTSIDE_PAY_TO] }]).digest).not.toBe(LIST.digest);
    expect(listOf([base, { ...base, path: "/v2" }]).digest).not.toBe(LIST.digest);
  });

  test("一覧は深く凍り、封が済んでいる。写しは封が無い（core が受けない）", () => {
    expect(isSealedHandoverUpstreams(LIST)).toBe(true);
    expect(Object.isFrozen(LIST)).toBe(true);
    expect(Object.isFrozen(LIST.entries)).toBe(true);
    for (const entry of LIST.entries) {
      expect(Object.isFrozen(entry)).toBe(true);
      expect(Object.isFrozen(entry.payTo)).toBe(true);
    }
    const before = JSON.stringify(LIST);
    expect(() => (LIST.entries as unknown as unknown[]).push({ profile: PROFILE, origin: "https://evil.example", path: "/", payTo: [OUTSIDE_PAY_TO] })).toThrow();
    expect(() => ((LIST.entries[0]!.payTo as unknown as string[])[0] = OUTSIDE_PAY_TO)).toThrow();
    expect(() => ((LIST as unknown as { digest: string }).digest = "sha256:0")).toThrow();
    expect(JSON.stringify(LIST)).toBe(before);
    expect(isSealedHandoverUpstreams(structuredClone(LIST))).toBe(false);
    expect(isSealedHandoverUpstreams({ ...LIST })).toBe(false);
  });

  const valid = { profile: PROFILE, origin: ORIGIN, path: "/v1", payTo: [UPSTREAM_PAY_TO] };
  test.each<[string, unknown]>([
    ["not an array", { ...valid }],
    ["empty", []],
    ["unknown field", [{ ...valid, query: "a=1" }]],
    ["unknown profile", [{ ...valid, profile: "other" }]],
    ["http", [{ ...valid, origin: "http://upstream.example" }]],
    ["uppercase host", [{ ...valid, origin: "https://Upstream.example" }]],
    ["trailing slash on origin", [{ ...valid, origin: "https://upstream.example/" }]],
    ["default port", [{ ...valid, origin: "https://upstream.example:443" }]],
    ["explicit port", [{ ...valid, origin: "https://upstream.example:8443" }]],
    ["userinfo", [{ ...valid, origin: "https://user@upstream.example" }]],
    ["path in origin", [{ ...valid, origin: "https://upstream.example/v1", path: "/x" }]],
    ["query in origin", [{ ...valid, origin: "https://upstream.example?x=1" }]],
    // path を省くと、つないだ `/` が query に吸われる（`/?q=1/`）。書いた origin と正規化の origin の一致で拒む。
    ["query in origin without path", [{ profile: PROFILE, origin: "https://upstream.example/?q=1", payTo: [UPSTREAM_PAY_TO] }]],
    ["query in origin without path (no slash)", [{ profile: PROFILE, origin: "https://upstream.example?q=1", payTo: [UPSTREAM_PAY_TO] }]],
    ["fragment in origin", [{ ...valid, origin: "https://upstream.example#x" }]],
    ["IPv4", [{ ...valid, origin: "https://192.0.2.1" }]],
    ["IPv4 decimal", [{ ...valid, origin: "https://3221225985" }]],
    ["IPv6", [{ ...valid, origin: "https://[2001:db8::1]" }]],
    ["Unicode host", [{ ...valid, origin: "https://bücher.example" }]],
    ["trailing dot", [{ ...valid, origin: "https://upstream.example." }]],
    ["path without leading slash", [{ ...valid, path: "v1" }]],
    ["trailing slash on path", [{ ...valid, path: "/v1/" }]],
    ["empty segment", [{ ...valid, path: "/v1//x" }]],
    ["dot segment", [{ ...valid, path: "/v1/./x" }]],
    ["dot-dot segment", [{ ...valid, path: "/x/../v1" }]],
    ["encoded slash", [{ ...valid, path: "/v1%2Fx" }]],
    ["encoded dot", [{ ...valid, path: "/%2e/v1" }]],
    ["percent at all", [{ ...valid, path: "/v%31" }]],
    ["backslash", [{ ...valid, path: "/v1\\x" }]],
    ["query in path", [{ ...valid, path: "/v1?x=1" }]],
    ["fragment in path", [{ ...valid, path: "/v1#x" }]],
    ["no payTo", [{ ...valid, payTo: [] }]],
    ["bad payTo", [{ ...valid, payTo: ["0x22"] }]],
    ["zero payTo", [{ ...valid, payTo: ["0x0000000000000000000000000000000000000000"] }]],
    ["repeated payTo (case)", [{ ...valid, payTo: [UPSTREAM_PAY_TO, UPSTREAM_PAY_TO.toUpperCase().replace("0X", "0x")] }]],
    ["payTo is this Router's recipient", [{ ...valid, payTo: [TEST_HANDOVER_RECIPIENT.toLowerCase()] }]],
    ["repeated entry", [valid, { ...valid, payTo: [OUTSIDE_PAY_TO] }]],
  ])("拒む: %s（値は誤りの文に出さない）", (_name, raw) => {
    const error = configError(() => listOf(raw as unknown[]));
    expect(error.message).toMatch(/^router config invalid: handover\.upstreams/);
    expect(error.message).not.toMatch(/upstream\.example|192\.0\.2|2001|bücher|0x2222|0x3333|abcdef/i);
  });
});

// ───────────────────────── 正規化と照合

describe("正規化と照合（実際に送る URL の文字列）", () => {
  const ok = (url: unknown, payTo?: unknown): boolean => upstreamApproved(LIST, { profileId: PROFILE, url, ...(payTo === undefined ? {} : { payTo }) });

  test("path の区切りの単位の前方一致。query は照合に使わない", () => {
    expect(ok("https://upstream.example/v1")).toBe(true);
    expect(ok("https://upstream.example/v1/paid")).toBe(true);
    expect(ok("https://upstream.example/v1/paid?q=1&x=%2F")).toBe(true);
    expect(ok("https://upstream.example/v1x")).toBe(false);
    expect(ok("https://upstream.example/v2/paid")).toBe(false);
    expect(ok("https://upstream.example/")).toBe(false);
    expect(ok("https://other.example/v1/paid")).toBe(false);
    expect(ok("https://sub.upstream.example/v1/paid")).toBe(false);
    expect(upstreamApproved(LIST, { profileId: "other", url: "https://upstream.example/v1/paid" })).toBe(false);
  });

  test.each<[string, unknown]>([
    ["uppercase host", "https://UPSTREAM.example/v1/paid"],
    ["uppercase scheme", "HTTPS://upstream.example/v1/paid"],
    ["default port", "https://upstream.example:443/v1/paid"],
    ["other port", "https://upstream.example:8443/v1/paid"],
    ["http", "http://upstream.example/v1/paid"],
    ["userinfo", "https://user@upstream.example/v1/paid"],
    ["userinfo with password", "https://user:pw@upstream.example/v1/paid"],
    ["fragment", "https://upstream.example/v1/paid#x"],
    ["empty fragment", "https://upstream.example/v1/paid#"],
    ["dot segment", "https://upstream.example/v1/./paid"],
    ["dot-dot escaping the prefix", "https://upstream.example/v1/../v2/paid"],
    ["dot-dot into the prefix", "https://upstream.example/v2/../v1/paid"],
    ["encoded dot-dot", "https://upstream.example/v1/%2e%2e/v2/paid"],
    ["encoded dot (upper)", "https://upstream.example/v1/%2E%2E/v2"],
    ["encoded slash", "https://upstream.example/v1%2Fpaid"],
    ["encoded slash (lower)", "https://upstream.example/v1%2fpaid"],
    ["encoded backslash", "https://upstream.example/v1%5Cpaid"],
    ["double encoding", "https://upstream.example/v1%252Fpaid"],
    ["encoded slash under the prefix", "https://upstream.example/v1/a%2F..%2F..%2Fadmin"],
    ["encoded backslash under the prefix", "https://upstream.example/v1/a%5c..%5cadmin"],
    ["encoded dot under the prefix", "https://upstream.example/v1/a%2Eb"],
    ["double encoding under the prefix", "https://upstream.example/v1/%252e%252e/admin"],
    ["backslash", "https://upstream.example/v1\\paid"],
    ["empty segment", "https://upstream.example/v1//paid"],
    ["leading empty segment", "https://upstream.example//v1/paid"],
    ["trailing dot host", "https://upstream.example./v1/paid"],
    ["Unicode host", "https://bücher.example/v1"],
    ["IPv4", "https://192.0.2.1/v1/paid"],
    ["IPv4 decimal", "https://3221225985/v1/paid"],
    ["IPv4 hex", "https://0xc0000201/v1/paid"],
    ["IPv6", "https://[::1]/v1/paid"],
    ["IPv4-mapped IPv6", "https://[::ffff:192.0.2.1]/v1/paid"],
    ["whitespace", " https://upstream.example/v1/paid"],
    ["not a string", new URL("https://upstream.example/v1/paid")],
    ["undefined", undefined],
  ])("すり抜けを拒む: %s", (_name, url) => {
    expect(ok(url)).toBe(false);
  });

  test("IDN: punycode の綴りだけが一覧と照らせる（Unicode の綴りは正規化できず拒む）", () => {
    const idn = listOf([{ profile: PROFILE, origin: "https://xn--bcher-kva.example", payTo: [UPSTREAM_PAY_TO] }]);
    expect(upstreamApproved(idn, { profileId: PROFILE, url: "https://xn--bcher-kva.example/a" })).toBe(true);
    expect(upstreamApproved(idn, { profileId: PROFILE, url: "https://bücher.example/a" })).toBe(false);
  });

  test("受取先: 行の受取先だけ（大文字小文字は問わない）。形の違う値は入らない", () => {
    expect(ok(URL_A.replace("/v1/paid", "/v1/paid"), UPSTREAM_PAY_TO)).toBe(true);
    expect(ok("https://upstream.example/v1/paid", UPSTREAM_PAY_TO.toUpperCase().replace("0X", "0x"))).toBe(true);
    expect(ok("https://upstream.example/v1/paid", OUTSIDE_PAY_TO)).toBe(false);
    expect(ok("https://upstream.example/v1/paid", `${UPSTREAM_PAY_TO} `)).toBe(false);
    expect(ok("https://upstream.example/v1/paid", 0x2222)).toBe(false);
    // 別の行の受取先は、その行の資源にだけ。
    const two = listOf([
      { profile: PROFILE, origin: ORIGIN, path: "/v1", payTo: [UPSTREAM_PAY_TO] },
      { profile: PROFILE, origin: ORIGIN, path: "/v2", payTo: [OUTSIDE_PAY_TO] },
    ]);
    expect(upstreamApproved(two, { profileId: PROFILE, url: "https://upstream.example/v1/a", payTo: OUTSIDE_PAY_TO })).toBe(false);
    expect(upstreamApproved(two, { profileId: PROFILE, url: "https://upstream.example/v2/a", payTo: OUTSIDE_PAY_TO })).toBe(true);
  });

  test("正規化は origin と path だけを返す（照合はこの形だけ）", () => {
    expect(upstreamResourceOf("https://upstream.example/v1/paid?x=1")).toEqual({ origin: ORIGIN, path: "/v1/paid" });
    expect(upstreamResourceOf("https://upstream.example")).toBeUndefined();
    expect(upstreamResourceOf("https://upstream.example/")).toEqual({ origin: ORIGIN, path: "/" });
  });
});

// ───────────────────────── 指紋

describe("指紋（termsFingerprint）", () => {
  test("一覧が無い時の testnet の指紋は 1 バイトも変わらない（変更の前に控えた値）", () => {
    const h = handoverConfig("/vault");
    expect(fingerprintOf(handoverAuthoritativeTermsOf(USDC_PROFILE, h))).toBe("sha256:92f27095af1613854ac94fd2537593776c72d5eb988d0370ff434f94221cee2a");
    expect(fingerprintOf(handoverAuthoritativeTermsOf(ZUSDC_PROFILE, h))).toBe("sha256:196cfeadf3b2cb6b1a960f96847974071729096d27eeca4cd1c2ae7daff113e4");
    // mainnet の形の合成の設定から一覧を外した時も、P-T7 の前と同じ値。
    const m = syntheticMainnetRouterConfig();
    const { upstreams: _list, ...withoutList } = m.handover;
    expect(fingerprintOf(handoverAuthoritativeTermsOf(m.profile, withoutList))).toBe("sha256:5d32f2df05a27dc86e50afa594ce355aa46c3c9311cf9eefae15cf0d500c0a68");
  });

  test("一覧がある時だけ digest が入る。一覧が違えば指紋も違う", () => {
    const m = syntheticMainnetRouterConfig();
    const { upstreams: _list, ...withoutList } = m.handover;
    const plain = fingerprintOf(handoverAuthoritativeTermsOf(m.profile, withoutList));
    const withA = fingerprintOf(handoverAuthoritativeTermsOf(m.profile, { ...withoutList, upstreams: LIST }));
    const withB = fingerprintOf(handoverAuthoritativeTermsOf(m.profile, { ...withoutList, upstreams: listOf([{ profile: PROFILE, origin: ORIGIN, path: "/v2", payTo: [UPSTREAM_PAY_TO] }]) }));
    expect(withA).not.toBe(plain);
    expect(withB).not.toBe(withA);
    expect(handoverAuthoritativeTermsOf(m.profile, { ...withoutList, upstreams: LIST })).toMatchObject({ upstreams: LIST.digest });
  });

  test("MPP のプロファイルの指紋も同じ決まり（一覧が無ければ欄が無い、あれば digest）", () => {
    const h = { ...handoverConfig("/vault"), tempo: HANDOVER_TEMPO_DEFAULTS };
    expect(handoverAuthoritativeTermsOf(USDC_MPP_PROFILE, h)).not.toHaveProperty("upstreams");
    // 変更の前のコード（MPP の枝に欄を足す前）で控えた値。
    expect(fingerprintOf(handoverAuthoritativeTermsOf(USDC_MPP_PROFILE, h))).toBe("sha256:2c63de491aa94eefa8b35775bc1ba19a5a1d4dc807f877d201a999ad54cadff6");
    expect(handoverAuthoritativeTermsOf(USDC_MPP_PROFILE, { ...h, upstreams: LIST })).toMatchObject({ upstreams: LIST.digest });
  });
});

// ───────────────────────── 設定の読み取りの入口

describe("設定の読み取りの入口", () => {
  test("P-T2a の仮の拒否（上流の一覧）は無い。全ての行が通った設定は、残る仮の拒否（上限。P-T8）で止まる", () => {
    const raw = validMainnetRaw();
    const message = configError(() => mainnetRuntimeConfigOfDocument(raw.document, raw.env, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).message;
    expect(message).toMatch(/mainnet shape is not yet supported: limits/);
    expect(message).not.toMatch(/upstream allowlist/);
  });

  test("mainnet の形: 一覧の中身を検査する（受取先にこの口の受取先は置けない、正規でない origin は拒む）", () => {
    const raw = validMainnetRaw();
    raw.document["router"]["handover"]["upstreams"] = [{ profile: PROFILE, origin: "https://Upstream.example", payTo: [UPSTREAM_PAY_TO] }];
    expect(configError(() => mainnetRuntimeConfigOfDocument(raw.document, raw.env, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).message).toMatch(/handover\.upstreams\[0\]: origin must be a canonical/);
    raw.document["router"]["handover"]["upstreams"] = [{ profile: PROFILE, origin: ORIGIN, payTo: [TEST_HANDOVER_RECIPIENT] }];
    expect(configError(() => mainnetRuntimeConfigOfDocument(raw.document, raw.env, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).message).toMatch(/payTo must not be a recipient/);
    raw.document["router"]["handover"]["upstreams"] = [];
    expect(configError(() => mainnetRuntimeConfigOfDocument(raw.document, raw.env, { constants: TEST_MAINNET_SHAPE_CONSTANTS })).message).toMatch(/handover\.upstreams must be a non-empty array/);
  });

  test("testnet の設定は今のまま: handover.upstreams は知らない欄として拒む（testnet の動きを変えない）", () => {
    const h = handoverConfig("/vault");
    expect(configError(() => parseHandover({ upstreams: [] }, {}, undefined)).message).toMatch(/handover\.upstreams is not a known field/);
    expect(h.upstreams).toBeUndefined();
  });

  test("合成の設定（fixture）の一覧は、生の設定の一覧を同じ関数で読んだもの", () => {
    const m = syntheticMainnetRouterConfig();
    expect(isSealedHandoverUpstreams(m.handover.upstreams)).toBe(true);
    expect(m.handover.upstreams!.digest).toBe(parseHandoverUpstreams(validMainnetRaw().document["router"]["handover"]["upstreams"], [m.profile], [TEST_HANDOVER_RECIPIENT]).digest);
  });
});

// ───────────────────────── core の組み立て

describe("core の組み立て", () => {
  test("印のある journal の core は一覧が要る。封の無い一覧（写し）は受けない", async () => {
    const rig = await start();
    // rig の組み立てと同じ材料で、一覧だけを差し替えて組む（組み立ての時に投げる）。
    const rebuilt = await restart(rig, {
      configOf: (c) => {
        const { upstreams: _list, ...withoutList } = c.router.handover;
        // 型は一覧を必須にしている。型の外から一覧の無い設定を渡す（組み立てが拒むことを見る）。
        return { ...c, router: { ...c.router, handover: withoutList } } as unknown as MainnetRuntimeConfig;
      },
    }).catch((error: unknown) => error);
    expect(String(rebuilt)).toMatch(/approved upstream allowlist/);
    // 失敗した組み立ては journal の錠を持ったままなので、別の作業場で組む。
    const other = await start();
    const copied = await restart(other, { configOf: (c) => ({ ...c, router: { ...c.router, handover: { ...c.router.handover, upstreams: structuredClone(c.router.handover.upstreams!) } } }) }).catch((error: unknown) => error);
    expect(String(copied)).toMatch(/sealed/);
  });
});

// ───────────────────────── 境（実際の道）

const listWithout = (c: MainnetRuntimeConfig, entries: unknown[]): MainnetRuntimeConfig => ({
  ...c,
  router: { ...c.router, handover: { ...c.router.handover, upstreams: parseHandoverUpstreams(entries, c.router.handover.profiles, [TEST_HANDOVER_RECIPIENT]) } },
});
/** URL_A（`/v1/paid`）を外した一覧。 */
const withoutUrlA = (c: MainnetRuntimeConfig): MainnetRuntimeConfig => listWithout(c, [{ profile: PROFILE, origin: ORIGIN, path: "/v2", payTo: [UPSTREAM_PAY_TO] }]);
/** URL_A は入ったまま、行を 1 つ足した一覧（digest だけが変わる）。 */
const withExtraEntry = (c: MainnetRuntimeConfig): MainnetRuntimeConfig =>
  listWithout(c, [
    { profile: PROFILE, origin: ORIGIN, payTo: [UPSTREAM_PAY_TO] },
    { profile: PROFILE, origin: "https://other.example", payTo: [UPSTREAM_PAY_TO] },
  ]);

describe("注文の作成（読み取りの前と後）", () => {
  test.each<[string, string]>([
    ["一覧の外の origin", "https://other.example/v1/paid"],
    ["似た綴りの host", "https://upstream.example2/v1/paid"],
    ["符号化した区切り", "https://upstream.example/v1%2F..%2Fadmin"],
    ["二重の符号化", "https://upstream.example/v1/%252e%252e/admin"],
    ["大文字の host", "https://UPSTREAM.example/v1/paid"],
    ["既定の port", "https://upstream.example:443/v1/paid"],
    ["点の区切り", "https://upstream.example/x/../v1/paid"],
    ["userinfo", "https://a@upstream.example/v1/paid"],
    ["IP の表記", "https://[::1]/v1/paid"],
  ])("許可の外の資源（%s）には、読み取りの要求が 0 回", async (_name, url) => {
    const rig = await start(undefined, { configOf: (c) => listWithout(c, [{ profile: PROFILE, origin: ORIGIN, payTo: [UPSTREAM_PAY_TO] }]) });
    const result = await rig.core.open({ ...orderInput(1), url });
    expect(["invalid_upstream_url"]).toContain(result.kind);
    expect(upstream.discovered).toEqual([]);
    expect(eventsOf(rig)).toEqual([]);
  });

  test("一覧の外の資源: 固定の語で断る（URL を写さない）。読み取り 0 回", async () => {
    const rig = await start(undefined, { configOf: withoutUrlA });
    const result = await rig.core.open(orderInput(1));
    expect(result).toEqual({ kind: "invalid_upstream_url", reason: "upstream_not_approved" });
    expect(upstream.discovered).toEqual([]);
  });

  test("payTo not allowed: 選んだ offer の受取先が一覧の外なら、注文を作らない（決済・署名 0 回）", async () => {
    upstream.offers = [{ ...UPSTREAM, payTo: OUTSIDE_PAY_TO }];
    const rig = await start();
    const result = await rig.core.open(orderInput(1));
    expect(result).toEqual({ kind: "invalid_upstream_url", reason: "upstream_not_approved" });
    expect(upstream.discovered).toEqual([URL_A]);
    expect(JSON.stringify(result)).not.toContain(OUTSIDE_PAY_TO.slice(2));
    // 注文が無いので、同じ値の支払いは引けない（決済・署名に進む道が無い）。
    const presented = presentedFor({ scheme: "exact", network: "eip155:8453", asset: UPSTREAM.asset, amount: "103000", payTo: TEST_HANDOVER_RECIPIENT, maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } } as never, rig.world.clocks.wall, { from: fromOf(1), nonce: nonceOf(1) });
    expect((await rig.core.purchase({ ...orderInput(1), presented })).kind).toBe("not_found");
    expect(counted(rig)).toEqual({ verify: 0, settle: 0, reservations: 0, key: 0 });
    expect(eventsOf(rig)).toEqual([]);
  });

  test("一覧の中なら今までどおり作る（受取先は大文字小文字を問わない）", async () => {
    upstream.offers = [{ ...UPSTREAM, payTo: UPSTREAM_PAY_TO.toUpperCase().replace("0X", "0x") }];
    const rig = await start();
    expect((await rig.core.open(orderInput(1))).kind).toBe("created");
  });
});

/** 控えの未払いの注文の指紋を、今の設定の指紋に書き換える（一覧と食い違う注文を組み立てる。古い版・壊れた控えの代わり）。 */
function forgeLedgerFingerprint(config: MainnetRuntimeConfig): void {
  const dir = handoverLedgerDirOf(config.journalPath);
  const profile = config.router.handover.profiles[0]!;
  const fingerprint = fingerprintOf(handoverAuthoritativeTermsOf(profile, config.router.handover));
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    const lines = readFileSync(file, "utf8").split("\n").filter((line) => line !== "");
    const out = lines.map((line) => {
      const value = JSON.parse(line) as Record<string, any>;
      if (value["kind"] === "quote") value["record"]["handover"]["termsFingerprint"] = fingerprint;
      return JSON.stringify(value);
    });
    writeFileSync(file, `${out.join("\n")}\n`);
  }
}

describe("一覧を替えた再起動", () => {
  test("stale order after allowlist change: 資源が一覧に残っていても、一覧が変われば古い未払いの注文は断る（決済・署名 0 回、読み取り 0 回）", async () => {
    const rig = await start();
    const created = await openOrder(rig, 1);
    upstream.discovered = [];
    const again = await restart(rig, { configOf: withExtraEntry });
    const presented = presentedFor(created.offer, again.world.clocks.wall, { from: fromOf(1), nonce: nonceOf(1) });
    const result = await again.core.purchase({ ...orderInput(1), presented });
    expect(result).toMatchObject({ kind: "payment_not_accepted", reason: "quote_changed" });
    expect(counted(again)).toEqual({ verify: 0, settle: 0, reservations: 0, key: 0 });
    expect(upstream.discovered).toEqual([]);
    expect(eventsOf(again)).toEqual([]);
  });

  test("資源が一覧から外れた古い未払いの注文は、既存の注文を返す道で期限切れと同じ（作り直しは一覧で断る、読み取り 0 回）", async () => {
    const rig = await start();
    await openOrder(rig, 1);
    upstream.discovered = [];
    const again = await restart(rig, { configOf: withoutUrlA });
    expect(await again.core.retrieve(orderInput(1))).toEqual({ kind: "not_found" });
    // 古い注文の控えの鍵が残っている間は、同じ注文の作り直しを読み取りの前に固定の語で断る（期限で控えから消えるまで）。
    expect(await again.core.open(orderInput(1))).toEqual({ kind: "handover_unavailable", reason: "ledger_conflict" });
    expect(upstream.discovered).toEqual([]);
  });

  test("受取先だけを一覧から外しても、古い未払いの注文は期限切れと同じ（origin と path は残っている）", async () => {
    const rig = await start();
    await openOrder(rig, 1);
    upstream.discovered = [];
    const again = await restart(rig, { configOf: (c) => listWithout(c, [{ profile: PROFILE, origin: ORIGIN, payTo: [OUTSIDE_PAY_TO] }]) });
    expect(await again.core.retrieve(orderInput(1))).toEqual({ kind: "not_found" });
    expect(await again.core.open(orderInput(1))).toEqual({ kind: "handover_unavailable", reason: "ledger_conflict" });
    expect(upstream.discovered).toEqual([]);
  });

  test("期限切れと同じ扱いの注文の値を、一覧の中の別の URL で開き直しても、読み取りの前に固定の語で断る（読み取り 0 回）", async () => {
    const rig = await start();
    await openOrder(rig, 1);
    upstream.discovered = [];
    const again = await restart(rig, { configOf: withoutUrlA });
    expect(await again.core.open({ ...orderInput(1), url: "https://upstream.example/v2/paid" })).toEqual({ kind: "handover_unavailable", reason: "ledger_conflict" });
    expect(upstream.discovered).toEqual([]);
    expect(eventsOf(again)).toEqual([]);
  });

  /** 控えにある 1 つの未払いの注文の記録（`handover` の欄）。 */
  function ledgerHandoverOf(config: MainnetRuntimeConfig): Record<string, any> {
    const dir = handoverLedgerDirOf(config.journalPath);
    const quotes = readdirSync(dir)
      .flatMap((name) => readFileSync(path.join(dir, name), "utf8").split("\n"))
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, any>)
      .filter((line) => line["kind"] === "quote");
    expect(quotes).toHaveLength(1);
    return quotes[0]!["record"]["handover"];
  }

  test.each<[string, (handover: Record<string, any>) => void]>([
    ["acceptSeconds", (h) => (h["acceptSeconds"] = h["acceptSeconds"] - 30)],
    ["pricing (fee)", (h) => (h["profiles"][0]["fee"] = { ...h["profiles"][0]["fee"], flat: "4000" })],
    ["amount limit (maxUpstreamAmount)", (h) => (h["profiles"][0]["maxUpstreamAmount"] = "100001")],
  ])("注文を作る途中（受信の offer を待つ間）に %s が変わっても、記録した注文と指紋は同じ 1 つの写しから。後の購入は今までどおり断る", async (_name, change) => {
    const rig = await start();
    const handover = rig.config.router.handover;
    const before = structuredClone(handover);
    const expected = fingerprintOf(handoverAuthoritativeTermsOf(before.profiles[0]!, { ...before, upstreams: handover.upstreams }));
    rig.probes.stop = (point) => {
      if (point === "order_before_offer") change(handover as unknown as Record<string, any>);
    };
    const created = await openOrder(rig, 1);
    rig.probes.stop = () => {};
    const recorded = ledgerHandoverOf(rig.config);
    expect(recorded["termsFingerprint"]).toBe(expected);
    expect(recorded["issueBy"] - recorded["acceptBy"]).toBe(before.issueGraceMs);
    // 受付の期限と価格は、変わる前の値から（指紋と同じ写し）。
    expect(created.offer.amount).toBe(recorded["pricing"]["total"]);
    const presented = presentedFor(created.offer, rig.world.clocks.wall, { from: fromOf(1), nonce: nonceOf(1) });
    expect(await rig.core.purchase({ ...orderInput(1), presented })).toMatchObject({ kind: "payment_not_accepted", reason: "quote_changed" });
    expect(counted(rig)).toEqual({ verify: 0, settle: 0, reservations: 0, key: 0 });
  });

  test("注文を作る途中に何も変わらなければ、同じ写しの指紋で購入は通る（対照）", async () => {
    const rig = await start();
    const handover = rig.config.router.handover;
    const before = structuredClone(handover);
    const created = await openOrder(rig, 1);
    const recorded = ledgerHandoverOf(rig.config);
    expect(recorded["termsFingerprint"]).toBe(fingerprintOf(handoverAuthoritativeTermsOf(before.profiles[0]!, { ...before, upstreams: handover.upstreams })));
    const presented = presentedFor(created.offer, rig.world.clocks.wall, { from: fromOf(1), nonce: nonceOf(1) });
    expect((await rig.core.purchase({ ...orderInput(1), presented })).kind).toBe("issued");
  });

  test("組み立ての後に設定の欄（handover.upstreams）を差し替えても、照合と指紋は組み立ての時の 1 つの写しのまま", async () => {
    const rig = await start();
    const created = await openOrder(rig, 1);
    // 同じ資源を含む別の一覧（digest が違う）に差し替える。core は組み立ての時の写しだけを使うので、注文の指紋は変わらない。
    const other = parseHandoverUpstreams([{ profile: PROFILE, origin: ORIGIN, payTo: [UPSTREAM_PAY_TO] }, { profile: PROFILE, origin: "https://other.example", payTo: [UPSTREAM_PAY_TO] }], rig.config.router.handover.profiles, [TEST_HANDOVER_RECIPIENT]);
    (rig.config.router.handover as { upstreams: HandoverUpstreams }).upstreams = other;
    const presented = presentedFor(created.offer, rig.world.clocks.wall, { from: fromOf(1), nonce: nonceOf(1) });
    const result = await rig.core.purchase({ ...orderInput(1), presented });
    expect(result.kind).toBe("issued");
  });

  test("一覧が変わらなければ、古い未払いの注文は開いたまま（対照）", async () => {
    const rig = await start();
    await openOrder(rig, 1);
    const again = await restart(rig);
    expect(await again.core.open(orderInput(1))).toEqual({ kind: "order_open" });
  });

  test("発行済みの署名は、一覧を替えた後も取り直せる", async () => {
    const rig = await start();
    const { result } = await buy(rig, 1);
    expect(result.kind).toBe("issued");
    const again = await restart(rig, { configOf: withoutUrlA });
    const retrieved = await again.core.retrieve(orderInput(1));
    expect(retrieved.kind).toBe("issued");
    expect(again.world.kit.calls()).toBe(1);
  });

  test("決済の前（読み直しの前）: 指紋が合っても資源が一覧の外の注文は not_sent（読み取り・verify・settle・署名 0 回）", async () => {
    const rig = await start();
    const created = await openOrder(rig, 1);
    await rig.close();
    const forged = withoutUrlA(rig.config);
    forgeLedgerFingerprint(forged);
    upstream.discovered = [];
    const again = await restart(rig, { configOf: withoutUrlA });
    const presented = presentedFor(created.offer, again.world.clocks.wall, { from: fromOf(1), nonce: nonceOf(1) });
    const result = await again.core.purchase({ ...orderInput(1), presented });
    expect(result.kind).toBe("payment_not_completed");
    expect(rowOf(again, created.paymentId, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "upstream_not_approved" });
    expect(upstream.discovered).toEqual([]);
    expect(counted(again)).toEqual({ verify: 0, settle: 0, reservations: 0, key: 0 });
  });
});

// ───────────────────────── 最後の守り

function statementTo(to: string): SigningStatement {
  return Object.freeze({
    network: "eip155:8453",
    asset: UPSTREAM.asset.toLowerCase(),
    domain: { name: "USD Coin", version: "2", chainId: "8453", verifyingContract: UPSTREAM.asset.toLowerCase() },
    message: { from: fromOf(9), to: to.toLowerCase(), value: "100000", validAfter: "0", validBefore: "1", nonce: nonceOf(9) },
    signingDigest: `0x${"0".repeat(64)}`,
  }) as unknown as SigningStatement;
}

describe("鍵を呼ぶ直前の最後の守り", () => {
  test("発行の署名の口に渡る守りの列に `upstream_approved` がある。一覧の外の受取先の文は通らない", async () => {
    const rig = await start();
    const { result } = await buy(rig, 1);
    expect(result.kind).toBe("issued");
    const guard = upstream.lastGuard as readonly SigningGuardCheck[];
    const check = guard.find((candidate) => candidate.name === "upstream_approved");
    expect(check).toBeDefined();
    expect(check!.holds(statementTo(UPSTREAM_PAY_TO))).toBe(true);
    expect(check!.holds(statementTo(OUTSIDE_PAY_TO))).toBe(false);
    expect(check!.holds({} as SigningStatement)).toBe(false);
  });

  test("守りの照合は受取先の欄を必ず渡す（受取先の無い文を URL だけの照合に落とさない）", async () => {
    const rig = await start();
    await buy(rig, 1);
    const check = (upstream.lastGuard as readonly SigningGuardCheck[]).find((candidate) => candidate.name === "upstream_approved")!;
    const withoutTo = { ...statementTo(UPSTREAM_PAY_TO), message: { ...statementTo(UPSTREAM_PAY_TO).message, to: undefined } } as unknown as SigningStatement;
    expect(check.holds(withoutTo)).toBe(false);
    expect(upstreamApproved(LIST, { profileId: PROFILE, url: "https://upstream.example/v1/paid", payTo: undefined })).toBe(false);
  });
});

// ───────────────────────── 境ごとの帰結（照合の n 回目から先を外にする）

describe("境ごとの帰結（設計 §4 の 4 つの帰結）", () => {
  /** 1 つの購入で照合を呼ぶ順（受取先の欄の有無）。下の各試験の n はこの順の位置。 */
  const ORDER = [
    "open: 読み取りの前（URL）",
    "open: 読み取りの後（受取先）",
    "purchase: 読み直しの前（URL）",
    "purchase: 読み直しの後（受取先）",
    "purchase: settle の直前（受取先）",
    "issue: 読み直しの前（URL）",
    "issue: 読み直しの後（受取先）",
    "issue: 予約の後（受取先）",
    "issue: 鍵を呼ぶ直前の最後の守り（受取先）",
  ];

  test("照合は全ての境で呼ばれ、順はこの表のとおり（対照: 全て通れば発行）", async () => {
    const rig = await start();
    const { result } = await buy(rig, 1);
    expect(result.kind).toBe("issued");
    expect(approval.calls.map((call) => call.payTo)).toEqual([false, true, false, true, true, false, true, true, true]);
    expect(approval.calls).toHaveLength(ORDER.length);
  });

  test("作成の時（読み取りの前）: 注文を作らない。読み取り 0 回", async () => {
    approval.denyFrom = 1;
    const rig = await start();
    expect(await rig.core.open(orderInput(1))).toEqual({ kind: "invalid_upstream_url", reason: "upstream_not_approved" });
    expect(upstream.discovered).toEqual([]);
  });

  test("作成の時（読み取りの後）: 注文を作らない。読み取り 1 回", async () => {
    approval.denyFrom = 2;
    const rig = await start();
    expect(await rig.core.open(orderInput(1))).toEqual({ kind: "invalid_upstream_url", reason: "upstream_not_approved" });
    expect(upstream.discovered).toEqual([URL_A]);
    expect(eventsOf(rig)).toEqual([]);
  });

  test("決済の前（読み直しの前）: not_sent。読み直し・verify・settle・署名 0 回", async () => {
    approval.denyFrom = 3;
    const rig = await start();
    const { created } = await buy(rig, 1);
    expect(rowOf(rig, created.paymentId, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "upstream_not_approved" });
    expect(upstream.discovered).toEqual([URL_A]);
    expect(counted(rig)).toEqual({ verify: 0, settle: 0, reservations: 0, key: 0 });
  });

  test("決済の前（読み直しの後）: not_sent。verify・settle・署名 0 回", async () => {
    approval.denyFrom = 4;
    const rig = await start();
    const { created } = await buy(rig, 1);
    expect(rowOf(rig, created.paymentId, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "upstream_not_approved" });
    expect(upstream.discovered).toEqual([URL_A, URL_A]);
    expect(counted(rig)).toEqual({ verify: 0, settle: 0, reservations: 0, key: 0 });
  });

  test("settle の直前: not_sent。settle・署名 0 回（verify は済んでいる）", async () => {
    approval.denyFrom = 5;
    const rig = await start();
    const { created } = await buy(rig, 1);
    expect(rowOf(rig, created.paymentId, "source_failed")).toMatchObject({ outcome: "not_sent", reason: "upstream_not_approved", settleStarted: false });
    expect(counted(rig)).toEqual({ verify: 1, settle: 0, reservations: 0, key: 0 });
  });

  test("決済の後・予約の前（読み直しの前）: paid_undelivered。3 回目の読み取り・予約・署名 0 回", async () => {
    approval.denyFrom = 6;
    const rig = await start();
    const { created } = await buy(rig, 1);
    expect(rowOf(rig, created.paymentId, "paid_undelivered")).toMatchObject({ outcome: "not_sent", reason: "upstream_not_approved" });
    expect(upstream.discovered).toEqual([URL_A, URL_A]);
    expect(counted(rig)).toMatchObject({ settle: 1, reservations: 0, key: 0 });
  });

  test("決済の後・予約の前（読み直しの後）: paid_undelivered。予約・署名 0 回", async () => {
    approval.denyFrom = 7;
    const rig = await start();
    const { created } = await buy(rig, 1);
    expect(rowOf(rig, created.paymentId, "paid_undelivered")).toMatchObject({ outcome: "not_sent", reason: "upstream_not_approved" });
    expect(upstream.discovered).toEqual([URL_A, URL_A, URL_A]);
    expect(counted(rig)).toMatchObject({ settle: 1, reservations: 0, key: 0 });
  });

  test("予約の後: unknown（固定の語）。署名 0 回、再署名しない", async () => {
    approval.denyFrom = 8;
    const rig = await start();
    const { created } = await buy(rig, 1);
    expect(eventsOf(rig, created.paymentId)).toContain("handover_issuance_reserved");
    expect(rowOf(rig, created.paymentId, "unknown")).toMatchObject({ outcome: "unknown", reason: "upstream_not_approved" });
    expect(eventsOf(rig, created.paymentId)).not.toContain("handover_authorization");
    expect(rig.world.kit.calls()).toBe(0);
  });

  test("鍵を呼ぶ直前（署名の前の記録の後）: 本物の署名の口が守りで止まる。unknown、鍵の呼び出し 0 回", async () => {
    approval.denyFrom = 9;
    const rig = await start();
    const { created, result } = await buy(rig, 1);
    expect(result.kind).not.toBe("issued");
    expect(eventsOf(rig, created.paymentId)).toContain("handover_issuance_reserved");
    expect(rowOf(rig, created.paymentId, "unknown")).toMatchObject({ outcome: "unknown" });
    expect(rowOf(rig, created.paymentId, "unknown")).not.toMatchObject({ reason: "upstream_not_approved" });
    expect(rig.world.kit.calls()).toBe(0);
  });
});

// ───────────────────────── 転送（redirect）

describe("上流の読み取りは転送を追わない", () => {
  test("一覧の中の資源が一覧の外へ転送しても、要求は 1 回（転送の先には 0 回）。init は redirect: error", async () => {
    const calls: { url: string; redirect: unknown }[] = [];
    const transport = {
      allowLoopback: false,
      boundsDns: true,
      report: () => {},
      fetch: async (url: string, init: RequestInit) => {
        calls.push({ url, redirect: init.redirect });
        return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
      },
    } as unknown as GuardedTransport;
    const reader = createX402ChallengeReader({ transport, denyHosts: [], unpaidTimeoutMs: 1_000 });
    await expect(reader.getChallenge({ url: URL_A, method: "GET" }, { routeId: PROFILE, operation: "challenge" })).rejects.toThrow(/status/);
    expect(calls).toEqual([{ url: URL_A, redirect: "error" }]);
  });
});
