/**
 * 受信 adapter x402（EVM）の、署名を返す購入の口の分（`docs/credential-handover-design.md` §4.2・§5.1 の 3・§5.2・§5.3、タスク T-4）。
 * 印 `handover` の offer・`requireEntry` の実体・手元の検査・`checkSignature`、そして**全ての実体に足した `to` の検査の表**（要件 SR-H2 の例外）。
 * 鍵は試験の中で作る使い捨て（資金は無い）。外への呼び出しは数えるだけの偽の transport。
 */
import { describe, expect, test } from "vitest";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

import { createX402Inbound, type X402InboundOptions } from "../../src/adapters/inbound/x402.js";
import type { GuardedTransport } from "../../src/net/guarded-fetch.js";
import type { CreateOfferRequest, InboundOffer, PaymentCredential } from "../../src/ports/inbound.js";

const CHAIN_ID = 84532;
const NETWORK = `eip155:${CHAIN_ID}`;
const ASSET = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
/** この口の専用の受取先と、既存の入口の受取先（別のアドレス）。 */
const HANDOVER_PAY_TO = "0x1111111111111111111111111111111111111111";
const STATIC_PAY_TO = "0xF88b0f34B0d76a9f55cec6D015eC1dE849De6405";
const NOW_MS = 1_800_000_000_000;
const NOW_SEC = NOW_MS / 1000;
const BINDING = "handover|p-usdc|GET|https%3A%2F%2Fprovider.example%2Fdata|digest|gen";
const TYPES = {
  TransferWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;

interface Spy {
  readonly transport: GuardedTransport;
  readonly calls: string[];
}
/** facilitator の代わり: 呼ばれた path を数え、verify・settle に成功を返す。 */
function spyTransport(): Spy {
  const calls: string[] = [];
  const transport: GuardedTransport = {
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      calls.push(path);
      const body = path === "/verify" ? { isValid: true } : { success: true, network: NETWORK, transaction: `0x${"ab".repeat(32)}` };
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    },
    report: () => undefined,
    allowLoopback: true,
    boundsDns: false,
  };
  return { transport, calls };
}

function railOf(spy: Spy, overrides: Partial<X402InboundOptions> = {}) {
  return createX402Inbound({ facilitatorUrl: "http://127.0.0.1:9", transport: spy.transport, payTo: STATIC_PAY_TO, ...overrides });
}
const handoverRail = (spy: Spy, overrides: Partial<X402InboundOptions> = {}) => railOf(spy, { payTo: HANDOVER_PAY_TO, requireEntry: "handover", ...overrides });
const request = (extra: Partial<CreateOfferRequest> = {}): CreateOfferRequest => ({ routeId: "handover:p-usdc", amount: "10000", asset: ASSET, network: NETWORK, routeBinding: BINDING, nowMs: NOW_MS, ...extra });
const marked = (extra: Partial<CreateOfferRequest> = {}): CreateOfferRequest => request({ entry: "handover", expiresAtSeconds: NOW_SEC + 420, ...extra });

interface SignOptions {
  readonly key?: `0x${string}`;
  readonly to?: string;
  readonly value?: string;
  readonly validAfter?: string;
  readonly validBefore?: string;
  readonly nonce?: `0x${string}`;
  readonly chainId?: number;
  readonly domainName?: string;
  /** 標準クライアントは `payload.challengeNonce` を持たない。既存の入口の credential は持つ。 */
  readonly challengeNonce?: boolean;
}
/** 標準クライアントの形の credential（乱数の nonce、`validAfter` は過去、`validBefore` は今 + maxTimeoutSeconds）。本物の EIP-712 署名。 */
async function sign(offer: InboundOffer, options: SignOptions = {}): Promise<PaymentCredential> {
  const account = privateKeyToAccount(options.key ?? generatePrivateKey());
  const authorization = {
    from: account.address,
    to: (options.to ?? offer.payTo) as `0x${string}`,
    value: options.value ?? offer.amount,
    validAfter: options.validAfter ?? String(NOW_SEC - 600),
    validBefore: options.validBefore ?? String(NOW_SEC + offer.maxTimeoutSeconds),
    nonce: options.nonce ?? (`0x${"5a".repeat(32)}` as const),
  };
  const signature = await account.signTypedData({
    domain: { name: options.domainName ?? String(offer.extra["name"]), version: String(offer.extra["version"]), chainId: options.chainId ?? CHAIN_ID, verifyingContract: offer.asset as `0x${string}` },
    types: TYPES,
    primaryType: "TransferWithAuthorization",
    message: { ...authorization, value: BigInt(authorization.value), validAfter: BigInt(authorization.validAfter), validBefore: BigInt(authorization.validBefore) },
  });
  const payload = { ...(options.challengeNonce === true ? { challengeNonce: offer.extra.challengeNonce } : {}), authorization, signature };
  return { x402Version: 2, accepted: offer, payload } as unknown as PaymentCredential;
}
const patchAuthorization = (credential: PaymentCredential, patch: Record<string, unknown>): PaymentCredential =>
  ({ ...credential, payload: { ...credential.payload, authorization: { ...(credential.payload["authorization"] as Record<string, unknown>), ...patch } } }) as PaymentCredential;

describe("印 handover の offer と requireEntry の実体（§5.2）", () => {
  test("作成の形: extra.entry = handover、expiresAt は呼び出し側の絶対時刻、ほかは今までの形。expiresAtSeconds が無ければ今までの計算", async () => {
    const spy = spyTransport();
    const rail = handoverRail(spy);
    const offer = await rail.createOffer(marked());
    expect(offer).toMatchObject({ scheme: "exact", network: NETWORK, asset: ASSET, amount: "10000", payTo: HANDOVER_PAY_TO, maxTimeoutSeconds: 120 });
    expect(Object.keys(offer.extra).sort()).toEqual(["challengeNonce", "entry", "expiresAt", "fundsMoveOnCredential", "name", "routeBinding", "version"]);
    expect(offer.extra).toMatchObject({ entry: "handover", expiresAt: NOW_SEC + 420, routeBinding: BINDING, name: "USDC", version: "2", fundsMoveOnCredential: false });
    expect((await rail.createOffer(request({ entry: "handover" }))).extra.expiresAt).toBe(NOW_SEC + 120);
    await expect(rail.createOffer(marked({ expiresAtSeconds: 1.5 }))).rejects.toThrow("expiresAtSeconds");
    await expect(rail.createOffer(marked({ expiresAtSeconds: 0 }))).rejects.toThrow("expiresAtSeconds");
    expect(typeof rail.checkSignature).toBe("function");
    expect(spy.calls).toEqual([]);
  });

  test("印の無い実体の offer は今までの形のまま（entry も expiresAtSeconds も読まない。checkSignature を持たない）", async () => {
    const rail = railOf(spyTransport());
    const offer = await rail.createOffer(request({ expiresAtSeconds: NOW_SEC + 9999 }));
    expect(Object.keys(offer.extra).sort()).toEqual(["challengeNonce", "expiresAt", "fundsMoveOnCredential", "name", "routeBinding", "version"]);
    expect(offer.extra.expiresAt).toBe(NOW_SEC + 120);
    // 既存の標準入口の印は、この adapter は今までどおり読まない。
    expect((await rail.createOffer(request({ entry: "x402" }))).extra).not.toHaveProperty("entry");
    expect(rail.checkSignature).toBeUndefined();
  });

  test("requireEntry の拒否（両方の向き）: この口の実体は印の無い作成と印の無い offer を断り、ほかの実体は印のある作成と印のある offer を断る", async () => {
    const spy = spyTransport();
    const handover = handoverRail(spy);
    const plain = railOf(spy, { payTo: HANDOVER_PAY_TO });
    await expect(handover.createOffer(request())).rejects.toThrow("only offers marked");
    await expect(handover.createOffer(request({ entry: "x402" }))).rejects.toThrow("only offers marked");
    await expect(plain.createOffer(marked())).rejects.toThrow("does not issue");

    const markedOffer = await handover.createOffer(marked());
    const plainOffer = await plain.createOffer(request());
    // 印のある offer を、印の無い実体で買えない（credential がその offer に対して完全に正しくても）。
    const forMarked = await sign(markedOffer, { challengeNonce: true });
    expect(handover.preflight(markedOffer, forMarked, NOW_MS)).toEqual({ ok: true });
    expect(plain.preflight(markedOffer, forMarked, NOW_MS)).toEqual({ ok: false, reason: "offer_mismatch" });
    // 印の無い offer を、この口の実体で買えない。
    const forPlain = await sign(plainOffer, { challengeNonce: true });
    expect(plain.preflight(plainOffer, forPlain, NOW_MS)).toEqual({ ok: true });
    expect(handover.preflight(plainOffer, forPlain, NOW_MS)).toEqual({ ok: false, reason: "offer_mismatch" });
    // 別の印の offer も断る。
    const otherMark = { ...markedOffer, extra: { ...markedOffer.extra, entry: "x402" } } as InboundOffer;
    expect(handover.preflight(otherMark, await sign(otherMark), NOW_MS)).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(spy.calls).toEqual([]);
  });

  test("requireEntry は nonce 束縛と併用できない（合成の誤りは起動時に落ちる）", () => {
    expect(() => handoverRail(spyTransport(), { bindAuthorizationNonce: true })).toThrow("bindAuthorizationNonce");
    expect(() => railOf(spyTransport(), { requireEntry: "x402" as never })).toThrow("requireEntry");
  });
});

describe("印 handover の offer の preflight（§5.1 の 3 (c)）", () => {
  test("標準クライアントの credential（乱数の nonce、payload.challengeNonce なし）が通り、verify・settle まで進める", async () => {
    const spy = spyTransport();
    const rail = handoverRail(spy);
    const offer = await rail.createOffer(marked());
    const credential = await sign(offer);
    expect(credential.payload).not.toHaveProperty("challengeNonce");
    expect((credential.payload["authorization"] as { nonce: string }).nonce).not.toBe(offer.extra.challengeNonce);
    expect(rail.preflight(offer, credential, NOW_MS)).toEqual({ ok: true });
    expect(spy.calls).toEqual([]);
    // 大文字小文字の違う address は同じ受取先。
    expect(rail.preflight(offer, patchAuthorization(credential, { to: HANDOVER_PAY_TO.toUpperCase().replace("0X", "0x") }), NOW_MS)).toEqual({ ok: true });
    // validBefore は offer の期限ちょうどまで。
    expect(rail.preflight(offer, patchAuthorization(credential, { validBefore: String(offer.extra.expiresAt) }), NOW_MS)).toEqual({ ok: true });
    expect(await rail.verify(offer, credential, { routeId: "handover:p-usdc" })).toEqual({ isValid: true });
    expect(await rail.settle(offer, credential, { routeId: "handover:p-usdc" })).toMatchObject({ outcome: "settled", eventId: `0x${"5a".repeat(32)}` });
    expect(spy.calls).toEqual(["/verify", "/settle"]);
  });

  test("手元の検査の拒否: to・value・validAfter・validBefore・EIP-3009 の形（どれも外への呼び出しの前）", async () => {
    const spy = spyTransport();
    const rail = handoverRail(spy);
    const offer = await rail.createOffer(marked());
    const good = await sign(offer);
    const refused = (patch: Record<string, unknown>) => rail.preflight(offer, patchAuthorization(good, patch), NOW_MS);
    // 既存の入口の受取先宛ての authorization（載せ替え）は受取先で落ちる。
    expect(refused({ to: STATIC_PAY_TO })).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(refused({ to: "0x1234" })).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(refused({ value: "9999" })).toEqual({ ok: false, reason: "credential_mismatch" });
    expect(refused({ value: "10001" })).toEqual({ ok: false, reason: "credential_mismatch" });
    expect(refused({ validAfter: String(NOW_SEC + 1) })).toEqual({ ok: false, reason: "credential_mismatch" });
    expect(refused({ validAfter: String(NOW_SEC) }).ok).toBe(true);
    expect(refused({ validBefore: String(offer.extra.expiresAt + 1) })).toEqual({ ok: false, reason: "credential_mismatch" });
    expect(refused({ validBefore: String(NOW_SEC) })).toEqual({ ok: false, reason: "credential_mismatch" });
    expect(refused({ validBefore: String(NOW_SEC - 1) })).toEqual({ ok: false, reason: "credential_mismatch" });
    // 形: 6 項目と署名は必須。`authorization` の無い payload（Permit2 など）は印のある offer では断る。
    expect(refused({ nonce: "0x12" })).toEqual({ ok: false, reason: "credential_mismatch" });
    expect(refused({ from: undefined })).toEqual({ ok: false, reason: "credential_mismatch" });
    expect(refused({ value: 10000 })).toEqual({ ok: false, reason: "credential_mismatch" });
    expect(rail.preflight(offer, { ...good, payload: { signature: good.payload["signature"] } } as unknown as PaymentCredential, NOW_MS)).toEqual({ ok: false, reason: "credential_mismatch" });
    expect(rail.preflight(offer, { ...good, payload: { permit2Authorization: { witness: { to: HANDOVER_PAY_TO } }, signature: "0x00" } } as unknown as PaymentCredential, NOW_MS)).toEqual({ ok: false, reason: "credential_mismatch" });
    expect(rail.preflight(offer, { ...good, payload: { authorization: good.payload["authorization"] } } as unknown as PaymentCredential, NOW_MS)).toEqual({ ok: false, reason: "credential_mismatch" });
    // offer の期限が過ぎた後。
    expect(rail.preflight(offer, good, offer.extra.expiresAt * 1000)).toEqual({ ok: false, reason: "offer_expired" });
    expect(spy.calls).toEqual([]);
  });

  test("accepted の拒否: 書き換えた項目、知らない extra の鍵、印の欠落・違い、route の束縛", async () => {
    const spy = spyTransport();
    const rail = handoverRail(spy);
    const offer = await rail.createOffer(marked());
    const good = await sign(offer);
    const withAccepted = (accepted: unknown) => rail.preflight(offer, { ...good, accepted } as PaymentCredential, NOW_MS);
    expect(withAccepted({ ...offer, amount: "1" })).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(withAccepted({ ...offer, payTo: STATIC_PAY_TO })).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(withAccepted({ ...offer, asset: STATIC_PAY_TO })).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(withAccepted({ ...offer, network: "eip155:1" })).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(withAccepted({ ...offer, maxTimeoutSeconds: 121 })).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(withAccepted({ ...offer, scheme: "upto" })).toEqual({ ok: false, reason: "credential_mismatch" });
    expect(withAccepted({ ...offer, extra: { ...offer.extra, more: 1 } })).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(withAccepted({ ...offer, extra: { ...offer.extra, name: "Other" } })).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(withAccepted({ ...offer, extra: { ...offer.extra, expiresAt: offer.extra.expiresAt + 1 } })).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(withAccepted({ ...offer, extra: { ...offer.extra, entry: "x402" } })).toEqual({ ok: false, reason: "offer_mismatch" });
    const { entry: _entry, ...withoutEntry } = offer.extra;
    expect(withAccepted({ ...offer, extra: withoutEntry })).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(withAccepted({ ...offer, extra: { ...offer.extra, routeBinding: "other" } })).toEqual({ ok: false, reason: "route_binding_mismatch" });
    // 標準クライアントが足す最上位の鍵（resource・extensions）は今までどおり束縛の外。
    expect(withAccepted({ ...offer, resource: "https://router.example/x", extensions: {} })).toEqual({ ok: true });
    expect(spy.calls).toEqual([]);
  });
});

describe("checkSignature（手元の署名の検査。facilitator を呼ばない）", () => {
  test("本物の署名だけ true。署名者違い・domain 違い・chain 違い・書き換え・壊れた形は false", async () => {
    const spy = spyTransport();
    const rail = handoverRail(spy);
    const offer = await rail.createOffer(marked());
    const good = await sign(offer);
    await expect(rail.checkSignature!(offer, good)).resolves.toBe(true);
    // 署名者違い: 別の鍵の署名に、元の from を載せる。
    const other = await sign(offer);
    await expect(rail.checkSignature!(offer, { ...good, payload: { ...good.payload, signature: other.payload["signature"] } } as PaymentCredential)).resolves.toBe(false);
    await expect(rail.checkSignature!(offer, patchAuthorization(good, { from: privateKeyToAccount(generatePrivateKey()).address }))).resolves.toBe(false);
    // domain 違い（token の名前）、chain 違い（署名した chain と offer の network）。
    await expect(rail.checkSignature!(offer, await sign(offer, { domainName: "Other Dollar" }))).resolves.toBe(false);
    await expect(rail.checkSignature!(offer, await sign(offer, { chainId: 1 }))).resolves.toBe(false);
    await expect(rail.checkSignature!({ ...offer, network: "eip155:1" }, good)).resolves.toBe(false);
    await expect(rail.checkSignature!({ ...offer, asset: STATIC_PAY_TO }, good)).resolves.toBe(false);
    // この実体の domain は構成値（offer の extra を信じない）。
    const otherDomain = handoverRail(spy, { assetDomain: { name: "Global Dollar", version: "1" } });
    await expect(otherDomain.checkSignature!(offer, good)).resolves.toBe(false);
    // 署名に入る項目の書き換え。
    await expect(rail.checkSignature!(offer, patchAuthorization(good, { value: "1" }))).resolves.toBe(false);
    await expect(rail.checkSignature!(offer, patchAuthorization(good, { nonce: `0x${"00".repeat(32)}` }))).resolves.toBe(false);
    await expect(rail.checkSignature!(offer, patchAuthorization(good, { to: STATIC_PAY_TO }))).resolves.toBe(false);
    // 壊れた形（どれも例外にならず false）。
    await expect(rail.checkSignature!(offer, { ...good, payload: {} } as unknown as PaymentCredential)).resolves.toBe(false);
    await expect(rail.checkSignature!(offer, { ...good, payload: { ...good.payload, signature: "0x1234" } } as PaymentCredential)).resolves.toBe(false);
    await expect(rail.checkSignature!(offer, { ...good, payload: { ...good.payload, signature: "nothex" } } as PaymentCredential)).resolves.toBe(false);
    await expect(rail.checkSignature!(offer, patchAuthorization(good, { from: "0x12" }))).resolves.toBe(false);
    await expect(rail.checkSignature!({ ...offer, network: "solana:devnet" }, good)).resolves.toBe(false);
    await expect(rail.checkSignature!({ ...offer, asset: "not-an-address" }, good)).resolves.toBe(false);
    await expect(rail.checkSignature!({ ...offer, scheme: "upto" }, good)).resolves.toBe(false);
    const { entry: _entry, ...withoutEntry } = offer.extra;
    await expect(rail.checkSignature!({ ...offer, extra: withoutEntry } as InboundOffer, good)).resolves.toBe(false);
    await expect(rail.checkSignature!(offer, null as unknown as PaymentCredential)).resolves.toBe(false);
    expect(spy.calls).toEqual([]);
  });
});

/**
 * `to` の検査の表（タスク T-4、設計 §5.3、要件 SR-H2 の例外・AC-13）: 今ある構成（nonce 束縛が有効 = 動的・秘匿、無効 = 静的 route）のそれぞれで、
 * 受取先の一致する credential は今と同じに通り、違う credential は外への呼び出しの前に断られる。`authorization` の無い payload は今のまま通す。
 */
describe("全ての x402（EVM）の実体: payload.authorization.to の検査（§5.3）", () => {
  const bound = [["nonce 束縛が無効（静的 route）", false], ["nonce 束縛が有効（動的・秘匿）", true]] as const;

  test.each(bound)("%s: 受取先の一致する credential は今と同じに通る（preflight → verify → settle）", async (_name, bind) => {
    const spy = spyTransport();
    const rail = railOf(spy, bind ? { bindAuthorizationNonce: true } : {});
    const offer = await rail.createOffer(request());
    // 既存の入口の payer と同じ形: nonce は quote の challengeNonce、validBefore は offer の期限。
    const credential = await sign(offer, { challengeNonce: true, nonce: offer.extra.challengeNonce as `0x${string}`, validBefore: String(offer.extra.expiresAt), validAfter: "0" });
    expect(rail.preflight(offer, credential, NOW_MS)).toEqual({ ok: true });
    expect(rail.preflight(offer, patchAuthorization(credential, { to: STATIC_PAY_TO.toLowerCase() }), NOW_MS)).toEqual({ ok: true });
    expect(await rail.verify(offer, credential, { routeId: "r" })).toEqual({ isValid: true });
    expect(await rail.settle(offer, credential, { routeId: "r" })).toMatchObject({ outcome: "settled" });
    expect(spy.calls).toEqual(["/verify", "/settle"]);
  });

  test("nonce 束縛が無効: 受取先の違う・読めない authorization は preflight で断る（offer_mismatch、外への呼び出し 0 回）", async () => {
    const spy = spyTransport();
    const rail = railOf(spy);
    const offer = await rail.createOffer(request());
    // この口のための authorization（受取先 = 専用のアドレス）を、既存の入口の quote の包みに載せ替える。
    const credential = await sign(offer, { challengeNonce: true, to: HANDOVER_PAY_TO });
    expect(rail.preflight(offer, credential, NOW_MS)).toEqual({ ok: false, reason: "offer_mismatch" });
    for (const to of [undefined, 7, "", "0x1234", `${STATIC_PAY_TO}00`, null]) {
      expect(rail.preflight(offer, patchAuthorization(credential, { to }), NOW_MS)).toEqual({ ok: false, reason: "offer_mismatch" });
    }
    expect(rail.preflight(offer, { ...credential, payload: { challengeNonce: offer.extra.challengeNonce, authorization: {}, signature: "0x00" } } as unknown as PaymentCredential, NOW_MS)).toEqual({ ok: false, reason: "offer_mismatch" });
    // 静的 route は乱数の nonce を今までどおり受ける（束縛は足していない）。
    expect(rail.preflight(offer, await sign(offer, { challengeNonce: true }), NOW_MS)).toEqual({ ok: true });
    expect(spy.calls).toEqual([]);
  });

  test("nonce 束縛が有効: 受取先の違う credential は今までどおりの語で断る（credential_mismatch、外への呼び出し 0 回）。nonce の束縛の挙動は変わらない", async () => {
    const spy = spyTransport();
    const rail = railOf(spy, { bindAuthorizationNonce: true });
    const offer = await rail.createOffer(request());
    const nonce = offer.extra.challengeNonce as `0x${string}`;
    const validBefore = String(offer.extra.expiresAt);
    expect(rail.preflight(offer, await sign(offer, { challengeNonce: true, nonce, validBefore, to: HANDOVER_PAY_TO }), NOW_MS)).toEqual({ ok: false, reason: "credential_mismatch" });
    // 乱数の nonce は nonce_mismatch（受取先が違っていても、今までどおり nonce が先）。
    expect(rail.preflight(offer, await sign(offer, { challengeNonce: true, validBefore }), NOW_MS)).toEqual({ ok: false, reason: "nonce_mismatch" });
    expect(rail.preflight(offer, await sign(offer, { challengeNonce: true, validBefore, to: HANDOVER_PAY_TO }), NOW_MS)).toEqual({ ok: false, reason: "nonce_mismatch" });
    // authorization の無い payload は、束縛が有効な実体では今までどおり credential_mismatch。
    expect(rail.preflight(offer, { x402Version: 2, accepted: offer, payload: { challengeNonce: offer.extra.challengeNonce, signature: "0x00" } } as PaymentCredential, NOW_MS)).toEqual({ ok: false, reason: "credential_mismatch" });
    expect(spy.calls).toEqual([]);
  });

  test("nonce 束縛が無効: authorization を持たない payload（Permit2 など）は今のまま通り、facilitator まで届く", async () => {
    const spy = spyTransport();
    const rail = railOf(spy);
    const offer = await rail.createOffer(request());
    const shapes: Record<string, unknown>[] = [
      { signature: "0xdeadbeef" },
      { signature: "0xdeadbeef", permit2Authorization: { from: STATIC_PAY_TO, witness: { to: HANDOVER_PAY_TO } } },
      // object でない `authorization` は「持たない」と同じ扱い（今までどおり facilitator が判断する）。
      { signature: "0xdeadbeef", authorization: "opaque" },
    ];
    for (const shape of shapes) {
      const credential = { x402Version: 2, accepted: offer, payload: { challengeNonce: offer.extra.challengeNonce, ...shape } } as PaymentCredential;
      expect(rail.preflight(offer, credential, NOW_MS)).toEqual({ ok: true });
      expect(await rail.verify(offer, credential, { routeId: "r" })).toEqual({ isValid: true });
    }
    expect(spy.calls).toEqual(["/verify", "/verify", "/verify"]);
  });

  test("kind circle の実体にも同じ検査（束縛の有無に依らない）", async () => {
    const spy = spyTransport();
    const proof = { network: NETWORK, address: STATIC_PAY_TO, proofFor: async () => "proof" };
    const rail = railOf(spy, { kind: "circle", sellerProof: proof });
    const offer = await rail.createOffer(request());
    expect(rail.preflight(offer, await sign(offer, { challengeNonce: true }), NOW_MS)).toEqual({ ok: true });
    expect(rail.preflight(offer, await sign(offer, { challengeNonce: true, to: HANDOVER_PAY_TO }), NOW_MS)).toEqual({ ok: false, reason: "offer_mismatch" });
    expect(spy.calls).toEqual([]);
  });
});
