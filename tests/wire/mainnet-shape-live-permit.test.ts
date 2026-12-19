/**
 * 子の中の許しの検査（`tests/live/permit.ts`。タスク P-T14b の b4、レビュー 1 回目の後）を、実プロセスで見る。
 *
 * この試験のプロセスが「親（入口）」になる: 数の記録を開いて持ち、予約して、許しを出す。子（`tests/fixtures/mainnet-live-demo/permit-child.ts`）は、
 * Router の署名の能力の包みと、facilitator の送る側の transport の包みを、記録つきの代わり（署名も送信もしない）にかぶせて動かす。
 * 見ること: 許しが無ければ行わない・1 回きり（同じ子の 2 回目、立て直した子）・値が違えば行わない・親が終われば行わない（SIGKILL）・
 * 記録の持ち主が自分の親でなければ行わない・結果を書いた後と、開き直した後の許しは使えない。
 * 鍵は試験の中で作る。どの host にも接続しない。
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { encodeFunctionData, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterEach, describe, expect, test, vi } from "vitest";

import { runToExit, startListening, type Listening } from "../fixtures/loopback.js";
import { waitFor } from "../fixtures/mainnet-shape-flow-harness.js";
import { initCountLedger, openCountLedger, type CountLedger, type LedgerIdentity } from "../live/ledger.js";
import { ensurePermitDir, LIVE_MAX_AUTHORIZATION_VALIDITY_SECONDS, LIVE_MAX_VALID_AFTER_SKEW_SECONDS, permitBoundDigestOf, permitMarkerStateOf, permitTermsOf, revokeLivePermit, type PermitKind, type RouterSignBound, type SendBound } from "../live/permit.js";

vi.setConfig({ testTimeout: 120_000 });

const CHILD = "tests/fixtures/mainnet-live-demo/permit-child.ts";
const PARENT = "tests/fixtures/mainnet-live-demo/permit-parent.ts";
const LEDGER_CHILD = "tests/fixtures/mainnet-live-demo/ledger-child.ts";
const USDC = "0x036cbd53842c5426634e7929541ec2318f3dcf7e";
const GAS_KEY = generatePrivateKey();
const GAS = privateKeyToAccount(GAS_KEY).address.toLowerCase();
const BUYER = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
const ROUTER = privateKeyToAccount(generatePrivateKey()).address.toLowerCase();
const RECIPIENT = "0x00000000000000000000000000000000000c0ffe";
const PAY_TO = "0x0000000000000000000000000000000000000a11";
const IDENTITY: LedgerIdentity = { scopeSha256: "a".repeat(64), approvalId: "approval-1", limits: { maxSuccesses: 3, maxAttempts: 6, maxBuyerSignatures: 6, maxRouterSignatures: 6, maxSends: 6, maxGasSpendWei: "100000000" } };
const SIGN: RouterSignBound = { url: "https://provider.test/v1/paid", chainId: 84532, asset: USDC, payTo: PAY_TO, payer: ROUTER, amount: "10000", maxValiditySeconds: LIVE_MAX_AUTHORIZATION_VALIDITY_SECONDS, maxValidAfterSkewSeconds: LIVE_MAX_VALID_AFTER_SKEW_SECONDS };
/** 送信の値: 決まった欄と、gas の上限 3 つ（gas の量・1 gas の値段・L1 の分を足した全部の上限 = 100000 × 10 + 7）。 */
const SEND: SendBound = { chainId: 84532, asset: USDC, payer: BUYER, payTo: RECIPIENT, amount: "13000", signer: GAS, gasLimitCeiling: "100000", maxFeePerGasCeilingWei: "10", l1ReserveWei: "7", allInCeilingWei: "1000007" };
const SEND_EXPECTED = { chainId: SEND.chainId, asset: SEND.asset, payer: SEND.payer, payTo: SEND.payTo, amount: SEND.amount, signer: SEND.signer, l1ReserveWei: SEND.l1ReserveWei };
/** 許しを出す（束ねた値の sha256 と、値そのもの）。 */
const grant = (ledger: CountLedger, kind: PermitKind, attempt: string, bound: RouterSignBound | SendBound): void => ledger.grant(kind, attempt, permitBoundDigestOf(kind, attempt, bound), permitTermsOf(bound));
const ABI = parseAbi(["function transferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce,uint8 v,bytes32 r,bytes32 s)", "function transfer(address to,uint256 value)"]);

const dirs: string[] = [];
const ledgers: CountLedger[] = [];
const children: Listening[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) await child.kill("SIGKILL").catch(() => {});
  for (const ledger of ledgers.splice(0)) ledger.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface World {
  readonly dir: string;
  readonly file: string;
  readonly permitDir: string;
  ledger: CountLedger;
  /** 子を最後まで走らせて、出力の行を返す。子には、今の起動の印を渡す（`env` で上書きできる）。 */
  run(steps: unknown[][], env?: Record<string, string>): Promise<string[]>;
  /** 子に渡す env（今の起動の印つき）。 */
  childEnv(steps: unknown[][]): Record<string, string>;
  reopen(): void;
}

function world(): World {
  const dir = mkdtempSync(path.join(tmpdir(), "live-permit-"));
  dirs.push(dir);
  const file = path.join(dir, "counts.ndjson");
  const permitDir = path.join(dir, "permits");
  initCountLedger(file, IDENTITY);
  ensurePermitDir(permitDir, true);
  const w: World = {
    dir,
    file,
    permitDir,
    ledger: openCountLedger(file, IDENTITY),
    childEnv: (steps) => ({ PERMIT_CHILD_LEDGER: file, PERMIT_CHILD_DIR: permitDir, PERMIT_CHILD_NONCE: w.ledger.sessionNonce, PERMIT_CHILD_SEND_EXPECTED: JSON.stringify(SEND_EXPECTED), PERMIT_CHILD_STEPS: JSON.stringify(steps) }),
    run: async (steps, env = {}) => {
      const result = await runToExit(CHILD, [], { ...w.childEnv(steps), ...env });
      expect(result.stderr).toBe("");
      return result.stdout.trim().split("\n");
    },
    reopen: () => {
      w.ledger.close();
      w.ledger = openCountLedger(file, IDENTITY);
      ledgers.push(w.ledger);
    },
  };
  ledgers.push(w.ledger);
  return w;
}

/** 試みを予約して、2 つの許しを出す（`attempt.ts` の `begin` と同じ順）。 */
function grantAll(w: World, attempt: string, gasWei = 1_000_007n, send: SendBound = SEND): void {
  for (const kind of ["purchase", "buyer_sign", "router_sign", "send"] as const) w.ledger.reserve(kind, attempt);
  w.ledger.reserve("gas", attempt, gasWei);
  grant(w.ledger, "router_sign", attempt, SIGN);
  grant(w.ledger, "send", attempt, send);
}

async function rawTx(patch: { readonly from?: string; readonly to?: string; readonly value?: bigint; readonly asset?: string; readonly chainId?: number; readonly gas?: bigint; readonly maxFeePerGas?: bigint; readonly key?: `0x${string}`; readonly plainTransfer?: boolean; readonly ethValue?: bigint } = {}): Promise<string> {
  const data =
    patch.plainTransfer === true
      ? encodeFunctionData({ abi: ABI, functionName: "transfer", args: [RECIPIENT, 13_000n] })
      : encodeFunctionData({ abi: ABI, functionName: "transferWithAuthorization", args: [(patch.from ?? BUYER) as `0x${string}`, (patch.to ?? RECIPIENT) as `0x${string}`, patch.value ?? 13_000n, 0n, 1n, `0x${"33".repeat(32)}`, 27, `0x${"44".repeat(32)}`, `0x${"55".repeat(32)}`] });
  return privateKeyToAccount(patch.key ?? GAS_KEY).signTransaction({ type: "eip1559", chainId: patch.chainId ?? 84532, nonce: 0, to: (patch.asset ?? USDC) as `0x${string}`, data, gas: patch.gas ?? 100_000n, maxFeePerGas: patch.maxFeePerGas ?? 10n, maxPriorityFeePerGas: 1n, value: patch.ethValue ?? 0n });
}

describe("Router の署名の許し", () => {
  test("許しが無ければ署名しない: 記録に何も無い時・予約だけで許しの行が無い時", async () => {
    const w = world();
    expect(await w.run([["sign", SIGN]])).toEqual(["refused no_permit", "inner sign=0 send=0 read=0"]);
    for (const kind of ["purchase", "buyer_sign", "router_sign", "send"] as const) w.ledger.reserve(kind, "a-1");
    expect(await w.run([["sign", SIGN]])).toEqual(["refused no_permit", "inner sign=0 send=0 read=0"]);
    expect(readdirSync(w.permitDir)).toEqual([]);
  });

  test("許しがあれば 1 回だけ署名する。同じ子の 2 回目（許しの使い直し）は拒む。使った印が残る", async () => {
    const w = world();
    grantAll(w, "a-1");
    expect(permitMarkerStateOf(w.permitDir, "router_sign", "a-1")).toBe("unused");
    expect(await w.run([["sign", SIGN], ["sign", SIGN]])).toEqual(["ok sign", "refused already_used", "inner sign=1 send=0 read=0"]);
    expect(permitMarkerStateOf(w.permitDir, "router_sign", "a-1")).toBe("used");
    // 送信の許しは別（使われていない）。
    expect(permitMarkerStateOf(w.permitDir, "send", "a-1")).toBe("unused");
  });

  test("使った印の様子は 3 つに分ける: 使った・使っていない（無いと確かめた）・読めない（directory が本物でない・印が読めない）。「読めない」を「使っていない」にしない", async () => {
    const w = world();
    grantAll(w, "a-1");
    expect(permitMarkerStateOf(w.permitDir, "router_sign", "a-1")).toBe("unused");
    // directory が無い・symlink・ほかが読める mode → 読めない（無いとは言えない）。
    expect(permitMarkerStateOf(path.join(w.dir, "nowhere"), "router_sign", "a-1")).toBe("unreadable");
    chmodSync(w.permitDir, 0o755);
    expect(permitMarkerStateOf(w.permitDir, "router_sign", "a-1")).toBe("unreadable");
    chmodSync(w.permitDir, 0o700);
    // 印の名前の所に、普通のファイルでないもの（directory・symlink）がある → 読めない。
    mkdirSync(path.join(w.permitDir, "send.a-1.used"));
    expect(permitMarkerStateOf(w.permitDir, "send", "a-1")).toBe("unreadable");
    symlinkSync(path.join(w.dir, "counts.ndjson"), path.join(w.permitDir, "router_sign.a-9.used"));
    expect(permitMarkerStateOf(w.permitDir, "router_sign", "a-9")).toBe("unreadable");
    // 空の印（作った直後に落ちた）は「使った」。
    writeFileSync(path.join(w.permitDir, "router_sign.a-8.used"), "");
    expect(permitMarkerStateOf(w.permitDir, "router_sign", "a-8")).toBe("used");
  });

  test("印を置いた後・行いの前に子が落ちた: 立て直した子にとって、その許しは使った後。行いは 1 回も起きない", async () => {
    const w = world();
    grantAll(w, "a-1");
    // 署名器が呼ばれた瞬間（= 印を置いて fsync した後・署名の前）に、子が SIGKILL で落ちる。
    const crashed = await runToExit(CHILD, [], { ...w.childEnv([["sign", SIGN]]), PERMIT_CHILD_CRASH: "sign" });
    expect(crashed.code).not.toBe(0);
    expect(crashed.stdout).not.toContain("ok sign");
    expect(permitMarkerStateOf(w.permitDir, "router_sign", "a-1")).toBe("used");
    expect(await w.run([["sign", SIGN]])).toEqual(["refused already_used", "inner sign=0 send=0 read=0"]);
    // 送信も同じ。
    const crashedSend = await runToExit(CHILD, [], { ...w.childEnv([["send", await rawTx()]]), PERMIT_CHILD_CRASH: "send" });
    expect(crashedSend.code).not.toBe(0);
    expect(permitMarkerStateOf(w.permitDir, "send", "a-1")).toBe("used");
    expect(await w.run([["send", await rawTx()]])).toEqual(["refused already_used", "inner sign=0 send=0 read=0"]);
  });

  test("試みを終えた後の、遅れた子の行い: 親が終える時に置く「取り消し」の印の後は、結果の行の前でも・後でも、署名も送信もできない", async () => {
    const w = world();
    grantAll(w, "a-1");
    // 親が試みを終える: まず 2 つの許しを取り消す（まだ使われていなかった）。
    expect(revokeLivePermit(w.permitDir, "router_sign", "a-1")).toBe("revoked");
    expect(revokeLivePermit(w.permitDir, "send", "a-1")).toBe("revoked");
    expect(permitMarkerStateOf(w.permitDir, "router_sign", "a-1")).toBe("revoked");
    // 結果の行がまだ無い（取り消しと結果の間）: 許しの行は残っているが、使えない。
    expect(await w.run([["sign", SIGN], ["send", await rawTx()]])).toEqual(["refused already_used", "refused already_used", "inner sign=0 send=0 read=0"]);
    // 結果の行の後: 許しそのものが無い。
    w.ledger.result("router_sign", "a-1", "not_performed");
    w.ledger.result("send", "a-1", "not_performed");
    expect(await w.run([["sign", SIGN], ["send", await rawTx()]])).toEqual(["refused no_permit", "refused no_permit", "inner sign=0 send=0 read=0"]);
    // 取り消しは 2 回しても同じ。使われた許しを取り消そうとすると「使われていた」と分かる。
    expect(revokeLivePermit(w.permitDir, "send", "a-1")).toBe("revoked");
    const w2 = world();
    grantAll(w2, "a-1");
    expect(await w2.run([["sign", SIGN]])).toEqual(["ok sign", "inner sign=1 send=0 read=0"]);
    expect(revokeLivePermit(w2.permitDir, "router_sign", "a-1")).toBe("was_used");
    expect(permitMarkerStateOf(w2.permitDir, "router_sign", "a-1")).toBe("used");
  });

  test("進んでいる試みの許しだけが使える: 許しの行・使った印は試みの id を持ち、前の試みの値で束ねた許しは、次の試みでは通らない", async () => {
    const w = world();
    grantAll(w, "a-1");
    expect(await w.run([["sign", SIGN]])).toEqual(["ok sign", "inner sign=1 send=0 read=0"]);
    for (const kind of ["buyer_sign", "router_sign", "send", "purchase"] as const) w.ledger.result(kind, "a-1", "succeeded");
    w.ledger.result("gas", "a-1", "succeeded", 5n);
    // 次の試み: 新しい許し（試みの id が違うので、束ねた値の sha256 も違う）。印も別。
    grantAll(w, "a-2");
    expect(readdirSync(w.permitDir)).toEqual(["router_sign.a-1.used"]);
    expect(await w.run([["sign", SIGN], ["sign", SIGN]])).toEqual(["ok sign", "refused already_used", "inner sign=1 send=0 read=0"]);
    expect(readdirSync(w.permitDir).sort()).toEqual(["router_sign.a-1.used", "router_sign.a-2.used"]);
  });

  test("署名の有効な時間（署名の時に決まる値。規則で確かめる）: 終わりが今から上限より先・もう過ぎている・始まりが今より先（ずれの許しを越える）は署名しない。nonce の形が違う署名もしない", async () => {
    const w = world();
    grantAll(w, "a-1");
    const steps = [
      ["sign", SIGN, { validBeforeOffset: LIVE_MAX_AUTHORIZATION_VALIDITY_SECONDS + 5 }],
      ["sign", SIGN, { validBeforeOffset: -1 }],
      ["sign", SIGN, { validAfterOffset: LIVE_MAX_VALID_AFTER_SKEW_SECONDS + 5 }],
      ["sign", SIGN, { validAfterOffset: 30, validBeforeOffset: 20 }],
      ["sign", SIGN, { nonce: "0x1234" }],
    ];
    expect(await w.run(steps)).toEqual(["refused validity_window", "refused validity_window", "refused validity_window", "refused validity_window", "refused unsupported_signature", "inner sign=0 send=0 read=0"]);
    expect(readdirSync(w.permitDir)).toEqual([]);
    // 規則の内（終わりが上限ちょうど・始まりが 10 分前）なら署名する。
    expect(await w.run([["sign", SIGN, { validAfterOffset: -600, validBeforeOffset: LIVE_MAX_AUTHORIZATION_VALIDITY_SECONDS }]])).toEqual(["ok sign", "inner sign=1 send=0 read=0"]);
  });

  test("有効な時間の規則だけが違う許し（ほかの値は全て同じ）は通らない: 規則の値も、束ねた値の sha256 に入っている", async () => {
    const w = world();
    for (const kind of ["purchase", "buyer_sign", "router_sign", "send"] as const) w.ledger.reserve(kind, "a-1");
    // 親が、長い有効な時間を許す規則で束ねた（子の規則と違う）。
    grant(w.ledger, "router_sign", "a-1", { ...SIGN, maxValiditySeconds: LIVE_MAX_AUTHORIZATION_VALIDITY_SECONDS * 10 });
    expect(await w.run([["sign", SIGN]])).toEqual(["refused bound_mismatch", "inner sign=0 send=0 read=0"]);
    const w2 = world();
    for (const kind of ["purchase", "buyer_sign", "router_sign", "send"] as const) w2.ledger.reserve(kind, "a-1");
    grant(w2.ledger, "router_sign", "a-1", { ...SIGN, maxValidAfterSkewSeconds: LIVE_MAX_VALID_AFTER_SKEW_SECONDS + 1 });
    expect(await w2.run([["sign", SIGN]])).toEqual(["refused bound_mismatch", "inner sign=0 send=0 read=0"]);
    expect(readdirSync(w2.permitDir)).toEqual([]);
  });

  test("署名器に届いた値が、子の範囲の値と違う（許しは範囲の値で出ている）→ 署名しない", async () => {
    const w = world();
    grantAll(w, "a-1");
    const steps = [["sign", SIGN, { message: { value: "10001" } }], ["sign", SIGN, { message: { to: RECIPIENT } }], ["sign", SIGN, { message: { from: BUYER } }], ["sign", SIGN, { domain: { chainId: 8453 } }], ["sign", SIGN, { domain: { verifyingContract: PAY_TO } }]];
    expect(await w.run(steps)).toEqual([...steps.map(() => "refused bound_mismatch"), "inner sign=0 send=0 read=0"]);
    expect(readdirSync(w.permitDir)).toEqual([]);
  });

  test("試みの途中で子が立て直された: 前の子が使った許しは、新しい子でも使ったまま（署名は合わせて 1 回）", async () => {
    const w = world();
    grantAll(w, "a-1");
    expect(await w.run([["sign", SIGN]])).toEqual(["ok sign", "inner sign=1 send=0 read=0"]);
    expect(await w.run([["sign", SIGN]])).toEqual(["refused already_used", "inner sign=0 send=0 read=0"]);
    expect(await w.run([["sign", SIGN]])).toEqual(["refused already_used", "inner sign=0 send=0 read=0"]);
  });

  test.each([
    ["url", { url: "https://provider.test/v1/paid/more" }],
    ["chainId", { chainId: 8453 }],
    ["asset", { asset: PAY_TO }],
    ["payTo", { payTo: RECIPIENT }],
    ["payer", { payer: BUYER }],
    ["amount", { amount: "10001" }],
  ] as const)("束ねた値と違う値（%s）は署名しない。許しは使われない（正しい値なら、その後で署名できる）", async (_name, patch) => {
    const w = world();
    grantAll(w, "a-1");
    expect(await w.run([["sign", { ...SIGN, ...patch }]])).toEqual(["refused bound_mismatch", "inner sign=0 send=0 read=0"]);
    expect(readdirSync(w.permitDir)).toEqual([]);
    expect(await w.run([["sign", SIGN]])).toEqual(["ok sign", "inner sign=1 send=0 read=0"]);
  });

  test("別の試みの id で束ねた許し・`TransferWithAuthorization` でない署名は拒む", async () => {
    const w = world();
    for (const kind of ["purchase", "buyer_sign", "router_sign", "send"] as const) w.ledger.reserve(kind, "a-1");
    w.ledger.grant("router_sign", "a-1", permitBoundDigestOf("router_sign", "a-0", SIGN), permitTermsOf(SIGN));
    expect(await w.run([["sign", SIGN]])).toEqual(["refused bound_mismatch", "inner sign=0 send=0 read=0"]);
    // 束ねた値そのもの（`terms`）の無い許しの行も通らない。
    const w0 = world();
    for (const kind of ["purchase", "buyer_sign", "router_sign", "send"] as const) w0.ledger.reserve(kind, "a-1");
    w0.ledger.grant("router_sign", "a-1", permitBoundDigestOf("router_sign", "a-1", SIGN));
    expect(await w0.run([["sign", SIGN]])).toEqual(["refused bound_mismatch", "inner sign=0 send=0 read=0"]);
    const w2 = world();
    grantAll(w2, "a-1");
    expect(await w2.run([["sign", SIGN, "Permit"]])).toEqual(["refused unsupported_signature", "inner sign=0 send=0 read=0"]);
  });

  test("結果を書いた後の許しは使えない。親が記録を開き直した後（新しい起動）も、前の許しは使えない", async () => {
    const w = world();
    grantAll(w, "a-1");
    w.ledger.result("router_sign", "a-1", "not_performed");
    expect(await w.run([["sign", SIGN]])).toEqual(["refused no_permit", "inner sign=0 send=0 read=0"]);
    const w2 = world();
    grantAll(w2, "a-1");
    w2.reopen();
    expect(w2.ledger.unresolved().length).toBeGreaterThan(0);
    expect(await w2.run([["sign", SIGN]])).toEqual(["refused no_permit", "inner sign=0 send=0 read=0"]);
    expect(readdirSync(w2.permitDir)).toEqual([]);
  });

  test("止めた記録・印の directory が本物でない時（symlink・ほかが読める mode）は拒む", async () => {
    const w = world();
    grantAll(w, "a-1");
    const real = path.join(w.dir, "real-permits");
    renameSync(w.permitDir, real);
    symlinkSync(real, w.permitDir);
    expect(await w.run([["sign", SIGN]])).toEqual(["refused permit_dir", "inner sign=0 send=0 read=0"]);
    rmSync(w.permitDir);
    renameSync(real, w.permitDir);
    chmodSync(w.permitDir, 0o755);
    expect(await w.run([["sign", SIGN]])).toEqual(["refused permit_dir", "inner sign=0 send=0 read=0"]);
    chmodSync(w.permitDir, 0o700);
    w.ledger.stop("test_stop");
    expect(await w.run([["sign", SIGN]])).toEqual(["refused ledger_unreadable", "inner sign=0 send=0 read=0"]);
  });
});

describe("親に結びつける", () => {
  test("記録を誰も持っていない（親が lock を放した）→ 許しの行が残っていても使えない", async () => {
    const w = world();
    grantAll(w, "a-1");
    w.ledger.close();
    expect(await w.run([["sign", SIGN], ["send", await rawTx()]])).toEqual(["refused parent_gone", "refused parent_gone", "inner sign=0 send=0 read=0"]);
    expect(readdirSync(w.permitDir)).toEqual([]);
  });

  test("記録を持っているのが自分の親でない（別のプロセスが持っている）→ 許しの行があっても使えない（「誰かが lock を持っている」では足りない）", async () => {
    const w = world();
    w.ledger.close();
    const holder = await startListening(LEDGER_CHILD, [], {
      LEDGER_CHILD_FILE: w.file,
      LEDGER_CHILD_IDENTITY: JSON.stringify(IDENTITY),
      LEDGER_CHILD_STEPS: JSON.stringify([["open"], ["reserve", "router_sign", "a-1"], ["grant", "router_sign", "a-1", permitBoundDigestOf("router_sign", "a-1", SIGN), permitTermsOf(SIGN)], ["hold"]]),
    });
    children.push(holder);
    expect(holder.stdout()).toContain("ok grant\n");
    // この子の親は試験のプロセス。記録の持ち主は別のプロセス（2 つ目の入口）。子の持つ印は、前の起動（試験のプロセスの起動）のもの。
    expect(await w.run([["sign", SIGN]])).toEqual(["refused parent_gone", "inner sign=0 send=0 read=0"]);
    expect(readdirSync(w.permitDir)).toEqual([]);
  });

  test("pid は合うが、起動の印が違う → 使えない（lock・親の pid・起動の印の 3 つがそろった時だけ）。印の無い子も使えない", async () => {
    const w = world();
    grantAll(w, "a-1");
    // 記録の持ち主は、この子の親（試験のプロセス）。lock も持っている。違うのは、子の持つ印だけ。
    expect(await w.run([["sign", SIGN], ["send", await rawTx()]], { PERMIT_CHILD_NONCE: "ab".repeat(32) })).toEqual(["refused session_mismatch", "refused session_mismatch", "inner sign=0 send=0 read=0"]);
    expect(await w.run([["sign", SIGN]], { PERMIT_CHILD_NONCE: "" })).toEqual(["refused session_mismatch", "inner sign=0 send=0 read=0"]);
    // 印の sha256（記録に書いてある値）を印の代わりに渡しても通らない。
    const nonceHash = (JSON.parse(readFileSync(w.file, "utf8").trim().split("\n")[1]!) as { nonceHash: string }).nonceHash;
    expect(await w.run([["sign", SIGN]], { PERMIT_CHILD_NONCE: nonceHash })).toEqual(["refused session_mismatch", "inner sign=0 send=0 read=0"]);
    expect(readdirSync(w.permitDir)).toEqual([]);
    expect(await w.run([["sign", SIGN]])).toEqual(["ok sign", "inner sign=1 send=0 read=0"]);
  });

  test("前の起動の子（古い印を持つ）は、同じ pid の親が記録を開き直して、新しい許しを出した後でも、使えない。新しい印の子は使える", async () => {
    const w = world();
    grantAll(w, "a-1");
    const stale = w.ledger.sessionNonce;
    // 親（同じプロセス = 同じ pid）が開き直す。前の起動の予約を照らし合わせて片づけ、新しい試みに許しを出す。
    w.reopen();
    for (const kind of ["purchase", "buyer_sign", "router_sign", "send", "gas"] as const) w.ledger.reconcile(kind, "a-1", "not_performed");
    grantAll(w, "a-2");
    expect(await w.run([["sign", SIGN], ["send", await rawTx()]], { PERMIT_CHILD_NONCE: stale })).toEqual(["refused session_mismatch", "refused session_mismatch", "inner sign=0 send=0 read=0"]);
    expect(readdirSync(w.permitDir)).toEqual([]);
    expect(await w.run([["sign", SIGN]])).toEqual(["ok sign", "inner sign=1 send=0 read=0"]);
  });

  test("試みの途中で親が落ちた（SIGKILL）: 残った子は、出ていた許しを使えない", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "live-permit-"));
    dirs.push(dir);
    const file = path.join(dir, "counts.ndjson");
    const permitDir = path.join(dir, "permits");
    const out = path.join(dir, "child.out");
    const go = path.join(dir, "go");
    writeFileSync(out, "");
    const env = {
      PERMIT_CHILD_LEDGER: file,
      PERMIT_CHILD_DIR: permitDir,
      PERMIT_CHILD_OUT: out,
      PERMIT_PARENT_IDENTITY: JSON.stringify(IDENTITY),
      PERMIT_PARENT_BOUND: permitBoundDigestOf("router_sign", "a-1", SIGN),
      PERMIT_PARENT_TERMS: permitTermsOf(SIGN),
      PERMIT_CHILD_STEPS: JSON.stringify([["ready"], ["wait", go], ["sign", SIGN]]),
    };
    // 対照: 親が生きていれば、同じ手順で署名できる（別の記録で）。
    const controlDir = mkdtempSync(path.join(tmpdir(), "live-permit-"));
    dirs.push(controlDir);
    const controlOut = path.join(controlDir, "child.out");
    writeFileSync(controlOut, "");
    const control = await startListening(PARENT, [], { ...env, PERMIT_CHILD_LEDGER: path.join(controlDir, "counts.ndjson"), PERMIT_CHILD_DIR: path.join(controlDir, "permits"), PERMIT_CHILD_OUT: controlOut, PERMIT_CHILD_STEPS: JSON.stringify([["ready"], ["sign", SIGN]]) });
    children.push(control);
    await waitFor(() => readFileSync(controlOut, "utf8").includes("inner sign="), "the control child to finish", 30_000);
    expect(readFileSync(controlOut, "utf8").trim().split("\n").slice(1)).toEqual(["ok sign", "inner sign=1 send=0 read=0"]);

    const parent = await startListening(PARENT, [], env);
    children.push(parent);
    await waitFor(() => readFileSync(out, "utf8").includes("ready "), "the child to start", 30_000);
    const childPid = Number(/ready ([0-9]+)/.exec(readFileSync(out, "utf8"))![1]);
    await parent.kill("SIGKILL");
    writeFileSync(go, "");
    await waitFor(() => readFileSync(out, "utf8").includes("inner sign="), "the orphaned child to finish", 30_000);
    expect(readFileSync(out, "utf8").trim().split("\n").slice(1)).toEqual(["ok wait", "refused parent_gone", "inner sign=0 send=0 read=0"]);
    expect(existsSync(path.join(permitDir, "router_sign.a-1.used"))).toBe(false);
    // 残った子は自分で終わっている。
    await waitFor(() => {
      try {
        process.kill(childPid, 0);
        return false;
      } catch {
        return true;
      }
    }, "the orphaned child to exit", 10_000);
  });
});

describe("facilitator の送信の許し", () => {
  test("読み取りは許し無しで通る。送信は、許しが無ければ 1 つも渡さない", async () => {
    const w = world();
    expect(await w.run([["read"], ["send", await rawTx()], ["read"]])).toEqual(["ok read", "refused no_permit", "ok read", "inner sign=0 send=0 read=2"]);
  });

  test("許しがあれば 1 回だけ送る。2 回目（同じ子・立て直した子）は拒む", async () => {
    const w = world();
    grantAll(w, "a-1");
    const raw = await rawTx();
    expect(await w.run([["send", raw], ["send", raw]])).toEqual(["ok send", "refused already_used", "inner sign=0 send=1 read=0"]);
    expect(await w.run([["send", await rawTx({ gas: 90_000n })]])).toEqual(["refused already_used", "inner sign=0 send=0 read=0"]);
    expect(permitMarkerStateOf(w.permitDir, "send", "a-1")).toBe("used");
    expect(permitMarkerStateOf(w.permitDir, "router_sign", "a-1")).toBe("unused");
  });

  test("束ねた値と違う tx（払い手・受取先・額・asset・chain・tx の署名者）は送らない。許しは使われない", async () => {
    const w = world();
    grantAll(w, "a-1");
    const wrong = [await rawTx({ from: ROUTER }), await rawTx({ to: PAY_TO }), await rawTx({ value: 13_001n }), await rawTx({ asset: PAY_TO }), await rawTx({ chainId: 8453 }), await rawTx({ key: generatePrivateKey() })];
    expect(await w.run(wrong.map((raw) => ["send", raw]))).toEqual([...wrong.map(() => "refused bound_mismatch"), "inner sign=0 send=0 read=0"]);
    expect(readdirSync(w.permitDir)).toEqual([]);
    expect(await w.run([["send", await rawTx()]])).toEqual(["ok send", "inner sign=0 send=1 read=0"]);
  });

  test("gas の上限 3 つ（許しに束ねてある）: gas の量・1 gas の値段のどちらかが上限を 1 でも越える tx は送らない。ちょうどなら送る。gas の予約が無い・予約の額が許しの「全部の上限」と違う時は送らない", async () => {
    const w = world();
    grantAll(w, "a-1");
    expect(await w.run([["send", await rawTx({ gas: 100_000n, maxFeePerGas: 11n })], ["send", await rawTx({ gas: 100_001n, maxFeePerGas: 10n })], ["send", await rawTx({ gas: 1_000_000n, maxFeePerGas: 1n })]])).toEqual(["refused gas_price", "refused gas_limit", "refused gas_limit", "inner sign=0 send=0 read=0"]);
    expect(readdirSync(w.permitDir)).toEqual([]);
    expect(await w.run([["send", await rawTx({ gas: 100_000n, maxFeePerGas: 10n })]])).toEqual(["ok send", "inner sign=0 send=1 read=0"]);
    const w2 = world();
    for (const kind of ["purchase", "send"] as const) w2.ledger.reserve(kind, "a-1");
    grant(w2.ledger, "send", "a-1", SEND);
    expect(await w2.run([["send", await rawTx()]])).toEqual(["refused gas_unreserved", "inner sign=0 send=0 read=0"]);
    // 予約の額が、許しの「全部の上限」より 1 wei 少ない・多い。
    for (const reserved of [1_000_006n, 1_000_008n]) {
      const w3 = world();
      grantAll(w3, "a-1", reserved);
      expect(await w3.run([["send", await rawTx()]])).toEqual(["refused gas_reservation_mismatch", "inner sign=0 send=0 read=0"]);
    }
  });

  test("全部の上限（gas の量 × 値段 + L1 の分の予約）: tx の最悪の場合がそれを 1 wei でも越えるなら送らない（L1 の分を数えずに通さない）", async () => {
    // 許しの「全部の上限」が、gas の量 × 値段ちょうど（L1 の分 7 を足していない）。上限いっぱいの tx の最悪の場合は 1000007 で、越える。
    const tight: SendBound = { ...SEND, allInCeilingWei: "1000000" };
    const w = world();
    grantAll(w, "a-1", 1_000_000n, tight);
    expect(await w.run([["send", await rawTx()]])).toEqual(["refused gas_ceiling", "inner sign=0 send=0 read=0"]);
    // gas の量を減らして、最悪の場合が上限ちょうど（99999 × 10 + 7 = 999997 ≤ 1000000）なら送る。
    expect(await w.run([["send", await rawTx({ gas: 99_999n })]])).toEqual(["ok send", "inner sign=0 send=1 read=0"]);
  });

  test("gas の上限だけが違う許し（ほかの値は全て同じ）は通らない: gas の上限も、束ねた値の sha256 に入っている", async () => {
    for (const patch of [{ gasLimitCeiling: "200000" }, { maxFeePerGasCeilingWei: "20" }, { allInCeilingWei: "9000007" }, { l1ReserveWei: "0" }] as const) {
      const w = world();
      for (const kind of ["purchase", "buyer_sign", "router_sign", "send"] as const) w.ledger.reserve(kind, "a-1");
      w.ledger.reserve("gas", "a-1", 1_000_007n);
      // sha256 は元の値のもの。値そのもの（`terms`）は、gas の上限だけを書き換えたもの。
      w.ledger.grant("send", "a-1", permitBoundDigestOf("send", "a-1", SEND), permitTermsOf({ ...SEND, ...patch }));
      expect(await w.run([["send", await rawTx()]]), JSON.stringify(patch)).toEqual(["refused bound_mismatch", "inner sign=0 send=0 read=0"]);
      expect(readdirSync(w.permitDir)).toEqual([]);
    }
  });

  test("許しの決まった欄が、子の範囲の値と違う（親と子で範囲が食い違う）→ 送らない", async () => {
    const w = world();
    grantAll(w, "a-1");
    expect(await w.run([["send", await rawTx()]], { PERMIT_CHILD_SEND_EXPECTED: JSON.stringify({ ...SEND_EXPECTED, payTo: PAY_TO }) })).toEqual(["refused bound_mismatch", "inner sign=0 send=0 read=0"]);
    expect(readdirSync(w.permitDir)).toEqual([]);
  });

  test("決済の tx でない送信（別の関数・ETH を送る tx・batch・形の違う本文・読み取りに包んだ送信）は渡さない", async () => {
    const w = world();
    grantAll(w, "a-1");
    const raw = await rawTx();
    const call = { jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] };
    const steps = [
      ["send", await rawTx({ plainTransfer: true })],
      ["send", await rawTx({ ethValue: 1n })],
      ["send", "0x1234"],
      ["send_body", JSON.stringify([call])],
      ["send_body", JSON.stringify({ ...call, params: [raw, raw] })],
      ["send_body", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ note: "eth_sendRawTransaction" }] })],
      ["send_body", `not json eth_sendRawTransaction ${raw}`],
    ];
    expect(await w.run(steps)).toEqual([...steps.map(() => "refused send_malformed"), "inner sign=0 send=0 read=0"]);
    expect(readdirSync(w.permitDir)).toEqual([]);
  });
});
