/**
 * 許し（タスク P-T14b の b4。`docs/mainnet-public-i1-tasks.md` の「b4 のレビューを受けて足した決まり」）: Router の子の「上流用の署名」と、
 * facilitator の子の「送信」は、**親（入口）が出した、1 回きりの、試みに結びついた許し**が無ければ行わない。`tools/`・`src/` は変えず、
 * 子の組み立て（`child.ts`）が、Router の署名の能力と、facilitator の送る側の transport を、ここの包みでくるむ。
 *
 * **許しの道 = 数の記録そのもの**（`ledger.ts` の `grant` の行）と、**使った印 = 親の持つ directory の中のファイル**。こう決めた理由:
 * - 数の記録は、親だけが（ファイルそのものへの lock を持って）追記し、行ごとに fsync し、鎖でつながっている。`grant` は、予約の行が残った後に
 *   しか書けない（`ledger.grant` が、この起動の結果の無い予約を求める）。許しを別のファイルや socket で運ぶと、「予約が残っている」ことと
 *   「許しが出ている」ことの間に、別の真実の置き場所ができる。記録に載せれば、置き場所は 1 つ。
 * - 子の起動は `tools/remote-mcp.ts` が行う（stdin は閉じ、IPC の口は無い: `tests/fixtures/loopback.ts` の `spawnApp`）。子に届くのは env と
 *   ファイルだけ。**env は許しを作る材料を何も持たない**: env にあるのは記録と directory の場所だけで、許しは「親が lock を持って書いた鎖の行」。
 *   env を持つだけのプロセス（子の実行ファイルを直接に起動した者）は、自分の親が記録の持ち主でないので拒まれ、許しの行も作れない。
 * - **親に結びつける（3 つがそろった時だけ）**: 子は使うたびに、(a) 記録の lock が今持たれていること、(b) 記録の最後の起動の行の pid が
 *   **自分の親の pid** であること、(c) **自分の持つ起動の印（秘密の乱数）の sha256 が、最後の起動の行のものと同じ**ことを確かめる。
 *   起動の印は、入口が記録を開くたびに新しく作り、記録には sha256 だけを書き、自分の子にだけ、起動の env で渡す（入口自身の env には無い）。
 *   pid だけに頼らない: pid が使い回されても・同じ pid の親が記録を開き直しても、前の起動の子は、前の印しか持たない。
 *   親が終われば lock は解け、子の親の pid も変わる。別の入口が記録を開き直せば、起動の行の pid と印が変わる。
 *   **この保証が成り立つのは「許しを使う時」**（`consumeLivePermit` の中。印を置く前と、置いた直後の 2 回）。最後の持ち主の検査と、
 *   その後に包みが委ねる行い（署名・送信）は、別々の操作で、間に時間がある: 検査の後・行いの前や途中に親が終わる・記録が開き直される
 *   ことは、ここでは防げない。**使った印があることは、行いが済んだことを示さない**（始まったかも、終わったかも分からない。
 *   親は、証拠が無ければ「分からない」として扱う: `attempt.ts`）。
 * - **1 回きり**: 子は行いの前に、使った印のファイルを「無ければ作る」（`O_EXCL`）で作り、ファイルと directory を fsync する。既にあれば拒む。
 *   印はファイルなので、子が立て直されても（facilitator の子は見張りが立て直す）残る: 使った許しは使ったまま。**印を置いた後・行いの前に
 *   子が落ちた時も、その許しは使った後**（行いは起きない。親は、その行いの結果を「分からない」として扱う: `attempt.ts`）。
 * - **取り消し**: 親は、試みを終える時（門を閉じた後・結果の行の前）に、同じ名前の印を自分で置く（`revokeLivePermit`。中身は `revoked`）。
 *   `O_EXCL` なので、子の「使った」と親の「取り消した」は、どちらか一方だけが成り立つ。取り消した後は、結果の行の前でも、遅れた子は使えない。
 *   親は、取り消そうとして「使われていた」と分かれば、その行いを「行われなかった」とは書かない。
 * - **値を束ねる**: `grant` の行は、試みの id・種類・値の sha256（`bound`）と、値そのもの（`terms`）を持つ。sha256 は、下の「束ねる欄」の
 *   全てを覆う。子は、自分が今署名・送信しようとしている値から同じ式で計算し、違えば拒む。
 *
 * **どの欄を sha256 で束ね、どの欄を規則で確かめるか**:
 * - Router の署名（`TransferWithAuthorization`）:
 *   - sha256 で束ねる: 試みの id・種類・上流の URL・chain（`domain.chainId`）・asset（`domain.verifyingContract`）・払い手（`from`）・
 *     受取先（`to`）・額（`value`）・**規則の値 2 つ**（有効な時間の上限・始まりのずれの許し）。
 *   - 規則で確かめる（署名の時に SDK が決める値で、許しを出す時には分からない）: `validBefore`（今より後で、今から
 *     `LIVE_MAX_AUTHORIZATION_VALIDITY_SECONDS` 秒以内）・`validAfter`（今 + `LIVE_MAX_VALID_AFTER_SKEW_SECONDS` 秒以前で、`validBefore`
 *     より前）・`nonce`（32 バイトの hex の形。値は SDK の乱数。同じ許しで 2 つ目の署名はできないので、nonce の数は許しの数を越えない）。
 * - facilitator の送信（`eth_sendRawTransaction`）:
 *   - sha256 で束ねる: 試みの id・種類・chain（tx の `chainId`）・tx の署名者（`from` = gas の署名者）・tx の宛先（`to` = USDC の contract）・
 *     払い手・受取先・額（calldata）・**gas の量の上限・1 gas の値段（`maxFeePerGas`）の上限・L1 の分の予約・全部の上限（wei）**。
 *   - 規則で確かめる: tx の `gas` ≤ gas の量の上限、`maxFeePerGas` ≤ 値段の上限、`gas × maxFeePerGas + L1 の分の予約` ≤ 全部の上限、
 *     同じ試みの gas の予約の額 = 全部の上限、ETH の `value` = 0、関数 = `transferWithAuthorization`。tx の nonce・優先分の値段は束ねない
 *     （facilitator の核が決める。優先分は `maxFeePerGas` を越えられない）。calldata の中の買い手の署名の時間・nonce は束ねない
 *     （買い手の署名の検査は Router と facilitator の核が行う）。
 *
 * **限界**（記録にも書く）:
 * - 記録と directory は、運用者が信頼できる手元の disk にある前提（`ledger.ts` と同じ）。同じ利用者の権限でファイルを書き換える相手からは
 *   守らない（その相手は鍵のファイルも読める）。
 * - Router の署名の口（`signTypedData`）に届くのは署名する値だけで、**上流の URL は届かない**。子が確かめられるのは chain・asset・受取先・
 *   払い手・額・時間と、「許しの URL が、この子の範囲の URL と同じこと」まで。実際の要求の URL が範囲の URL ちょうどであることは、入口の門
 *   （`gate.ts`）が、Router に届く前に確かめる。
 * - L1 の data の手数料は tx からは分からない。予約は「L1 の分の予約の上限」（束の値）を足した保守的な額で、実費がそれを越えた時は、
 *   実費を結果として記録して記録が止まる（`ledger.ts`。2 本目の線）。1 本目の線は、gas の署名者が上限より多くを持たないこと（`entry-core.ts`）。
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import path from "node:path";

import type { ClientEvmSigner } from "@x402/evm";
import { parseTransaction, recoverTransactionAddress, toFunctionSelector, type Hex } from "viem";

import type { EvidenceRpcTransport } from "../../src/adapters/chain/evm-evidence-reader.js";
import { ledgerHeldByParent, readLedgerView, sessionNonceHashOf, type LedgerView } from "./ledger.js";
import { LiveRefusal } from "./refusal.js";
import { upstreamUrlOf, type LiveScope } from "./scope.js";

export type PermitKind = "router_sign" | "send";

/** Router の上流用の署名が束ねる値。 */
export interface RouterSignBound {
  /** 上流の URL ちょうど（origin と path）。 */
  readonly url: string;
  readonly chainId: number;
  readonly asset: string;
  /** 上流の受取先。 */
  readonly payTo: string;
  /** 払い手（Router の送信用のアドレス）。 */
  readonly payer: string;
  /** 上流の額。 */
  readonly amount: string;
  /** 規則の値: 署名の終わり（`validBefore`）が、今から何秒先まで許されるか。 */
  readonly maxValiditySeconds: number;
  /** 規則の値: 署名の始まり（`validAfter`）が、今より何秒先まで許されるか。 */
  readonly maxValidAfterSkewSeconds: number;
}

/**
 * Router の署名の有効な時間の上限（秒）。署名の終わりは、SDK が「今 + 上流の示す `maxTimeoutSeconds`」で決める。これより長い時間を示す
 * 上流には署名しない（署名が長く使える状態で残らない）。
 */
export const LIVE_MAX_AUTHORIZATION_VALIDITY_SECONDS = 600;
/** Router の署名の始まりが、今より先にあってよい秒数（時計のずれの許し）。 */
export const LIVE_MAX_VALID_AFTER_SKEW_SECONDS = 5;

/** facilitator の送信の、子の範囲の値（決まった欄。gas の上限は入らない）。 */
export interface SendFixed {
  readonly chainId: number;
  /** tx の宛先（USDC の contract）。 */
  readonly asset: string;
  /** 払い手（買い手）。 */
  readonly payer: string;
  /** この口の受取先。 */
  readonly payTo: string;
  /** 買い手の払う額。 */
  readonly amount: string;
  /** tx の署名者（gas の署名者）。 */
  readonly signer: string;
}

/** facilitator の送信が束ねる値（買い手の払いを決済する tx）。gas の値は wei・gas の 10 進。 */
export interface SendBound extends SendFixed {
  /** tx の `gas` の上限。 */
  readonly gasLimitCeiling: string;
  /** tx の `maxFeePerGas` の上限（wei）。 */
  readonly maxFeePerGasCeilingWei: string;
  /** L1 の分の予約（wei。束の「L1 の分の予約の上限」）。 */
  readonly l1ReserveWei: string;
  /** 全部の上限（wei）= gas の量の上限 × 値段の上限 + L1 の分の予約。同じ試みの gas の予約の額と同じ。 */
  readonly allInCeilingWei: string;
}

/** 子が送信の許しを確かめる時の、子の範囲の値（決まった欄と、L1 の分の予約）。 */
export interface SendExpected extends SendFixed {
  readonly l1ReserveWei: string;
}

/** 試みの gas の上限（呼ぶ側が試みごとに決める 2 つと、束の L1 の分の予約）。 */
export interface SendGasCeilings {
  readonly gasLimitCeiling: bigint;
  readonly maxFeePerGasCeilingWei: bigint;
  readonly l1ReserveWei: bigint;
}

/** 1 件の送信の、最悪の場合の全部の額（wei）= gas の量の上限 × 値段の上限 + L1 の分の予約。 */
export function allInCeilingWeiOf(gas: SendGasCeilings): bigint {
  return gas.gasLimitCeiling * gas.maxFeePerGasCeilingWei + gas.l1ReserveWei;
}

export function routerSignBoundOf(scope: LiveScope, usdc: string): RouterSignBound {
  return {
    url: upstreamUrlOf(scope),
    chainId: scope.chain,
    asset: usdc.toLowerCase(),
    payTo: scope.upstream.payTo,
    payer: scope.addresses.routerSigner,
    amount: scope.upstream.amount,
    maxValiditySeconds: LIVE_MAX_AUTHORIZATION_VALIDITY_SECONDS,
    maxValidAfterSkewSeconds: LIVE_MAX_VALID_AFTER_SKEW_SECONDS,
  };
}

export function sendFixedOf(scope: LiveScope, usdc: string): SendFixed {
  return { chainId: scope.chain, asset: usdc.toLowerCase(), payer: scope.addresses.buyer, payTo: scope.addresses.recipient, amount: scope.amounts.buyerPayment, signer: scope.addresses.gasSigner };
}

export function sendBoundOf(scope: LiveScope, usdc: string, gas: SendGasCeilings): SendBound {
  return {
    ...sendFixedOf(scope, usdc),
    gasLimitCeiling: gas.gasLimitCeiling.toString(),
    maxFeePerGasCeilingWei: gas.maxFeePerGasCeilingWei.toString(),
    l1ReserveWei: gas.l1ReserveWei.toString(),
    allInCeilingWei: allInCeilingWeiOf(gas).toString(),
  };
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/** 欄を名前の順に並べた綴り（アドレスは小文字にそろえる）。 */
function canonicalOf(fields: Record<string, unknown>): string {
  const text = Object.keys(fields)
    .sort()
    .map((key) => {
      const value = fields[key];
      return `${JSON.stringify(key)}:${JSON.stringify(typeof value === "string" && ADDRESS.test(value) ? value.toLowerCase() : value)}`;
    })
    .join(",");
  return `{${text}}`;
}

/** 許しが束ねる値の sha256（束ねる値の全ての欄と、種類・試みの id）。 */
export function permitBoundDigestOf(kind: PermitKind, attempt: string, bound: RouterSignBound | SendBound): string {
  return createHash("sha256").update(canonicalOf({ ...bound, kind, attempt }), "utf8").digest("hex");
}

/** 許しの行に書く、束ねた値そのもの（JSON の文字列。子が、gas の上限などの値を読む）。 */
export function permitTermsOf(bound: RouterSignBound | SendBound): string {
  return canonicalOf({ ...bound });
}

const UINT = /^(?:0|[1-9][0-9]{0,77})$/;
const SEND_TERM_KEYS = ["allInCeilingWei", "amount", "asset", "chainId", "gasLimitCeiling", "l1ReserveWei", "maxFeePerGasCeilingWei", "payTo", "payer", "signer"] as const;

/** 許しの行の `terms` から、送信が束ねる値を読む（形が違えば `undefined`）。 */
function sendTermsOf(text: string | undefined): SendBound | undefined {
  if (text === undefined) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== SEND_TERM_KEYS.join(",")) return undefined;
  const { chainId, asset, payer, payTo, signer, amount, gasLimitCeiling, maxFeePerGasCeilingWei, l1ReserveWei, allInCeilingWei } = record;
  if (typeof chainId !== "number" || !Number.isSafeInteger(chainId)) return undefined;
  for (const address of [asset, payer, payTo, signer]) if (typeof address !== "string" || !ADDRESS.test(address)) return undefined;
  for (const amountLike of [amount, gasLimitCeiling, maxFeePerGasCeilingWei, l1ReserveWei, allInCeilingWei]) if (typeof amountLike !== "string" || !UINT.test(amountLike)) return undefined;
  return record as unknown as SendBound;
}

const refuse = (code: string): LiveRefusal => new LiveRefusal("permit", code);

/** 使った印を置く directory が、持ち主だけの本物の directory か（symlink でない・mode 0700・自分のもの）。 */
function permitDirOk(dir: string): boolean {
  try {
    const stat = lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0 && (typeof process.getuid !== "function" || stat.uid === process.getuid());
  } catch {
    return false;
  }
}

/**
 * 親（入口）が、使った印を置く directory を用意する。`create` の時は新しく作る（既にあれば拒む: 数の記録の初期化と対）。
 * そうでない時は、既にある directory を確かめるだけ（無ければ拒む: 消された印を、無かったことにしない）。拒否は `LiveRefusal("ledger", …)`。
 */
export function ensurePermitDir(dir: string, create: boolean): void {
  if (create) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (error) {
      throw new LiveRefusal("ledger", (error as { code?: unknown }).code === "EEXIST" ? "permit_dir_exists" : "permit_dir");
    }
  }
  if (!permitDirOk(dir)) throw new LiveRefusal("ledger", "permit_dir");
}

/** 使った印のファイル。 */
export function permitMarkerPathOf(dir: string, kind: PermitKind, attempt: string): string {
  return path.join(dir, `${kind}.${attempt}.used`);
}

/**
 * 印の様子。`used` = 子が使った。`revoked` = 親が取り消した。`unused` = **無いと確かめた**。`unreadable` = 分からない（directory が本物でない・
 * 印の名前の所に普通のファイルでないものがある・読めない）。「分からない」を「無い」にしない。
 */
export type PermitMarkerState = "used" | "revoked" | "unused" | "unreadable";

const REVOKED = "revoked\n";

/** 印の様子を見る（親が、試みの後で見る）。 */
export function permitMarkerStateOf(dir: string, kind: PermitKind, attempt: string): PermitMarkerState {
  if (!permitDirOk(dir)) return "unreadable";
  const file = permitMarkerPathOf(dir, kind, attempt);
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink()) return "unreadable";
  } catch (error) {
    // 無いと言えるのは、ENOENT の時だけ。
    return (error as { code?: unknown }).code === "ENOENT" ? "unused" : "unreadable";
  }
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return "unreadable";
  }
  try {
    return readFileSync(fd, "utf8") === REVOKED ? "revoked" : "used";
  } catch {
    return "unreadable";
  } finally {
    closeSync(fd);
  }
}

/** 印を「無ければ作る」で置いて、ファイルと directory を fsync する。既にあれば `exists`。置けなければ拒む。 */
function placeMarker(dir: string, kind: PermitKind, attempt: string, content: string): "placed" | "exists" {
  if (!permitDirOk(dir)) throw refuse("permit_dir");
  let fd: number;
  try {
    fd = openSync(permitMarkerPathOf(dir, kind, attempt), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  } catch (error) {
    if ((error as { code?: unknown }).code === "EEXIST") return "exists";
    throw refuse("permit_dir");
  }
  try {
    writeSync(fd, content);
    fsyncSync(fd);
  } catch {
    throw refuse("permit_dir");
  } finally {
    closeSync(fd);
  }
  try {
    const handle = openSync(dir, "r");
    try {
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
  } catch {
    throw refuse("permit_dir");
  }
  return "placed";
}

/**
 * **親の側**: 試みを終える時に、許しを取り消す（門を閉じた後・結果の行の前に呼ぶ）。`revoked` = 取り消した（子は使っていない。この後も使えない）。
 * `was_used` = 子が先に使っていた（行いは起きたかもしれない）。印が読めない・置けない時は拒む（`LiveRefusal("permit", "permit_dir")`）。
 */
export function revokeLivePermit(dir: string, kind: PermitKind, attempt: string): "revoked" | "was_used" {
  if (placeMarker(dir, kind, attempt, REVOKED) === "placed") return "revoked";
  // 子が印を作って中身を書く前に読むと空（= 使った）。取り消しの中身は、親が書き終えたものだけ。
  const state = permitMarkerStateOf(dir, kind, attempt);
  if (state === "revoked") return "revoked";
  if (state === "used") return "was_used";
  throw refuse("permit_dir");
}

export interface PermitContext {
  /** 数の記録（親が持つ）。 */
  readonly ledgerFile: string;
  /** 使った印を置く directory（親が作る）。 */
  readonly permitDir: string;
  /** 起動の印（親が、起動の env で渡した秘密の乱数）。sha256 が、記録の最後の起動の行のものと同じ時だけ、許しが通る。 */
  readonly sessionNonce: string;
}

const NONCE = /^[0-9a-f]{64}$/;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function viewOf(file: string): LedgerView | undefined {
  // 親が別の行を書いている途中に読むと、切れた行で読めないことがある。少し待って読み直す（それでも読めなければ拒む）。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const view = readLedgerView(file);
    if (view !== undefined) return view;
    sleepSync(25);
  }
  return undefined;
}

/**
 * **子の側**: この種類の許しを 1 つ使う。通れば試みの id を返す（呼ぶ側は、その後で 1 回だけ行う）。拒否は `LiveRefusal("permit", …)`。
 * `problemOf` は、見つかった許し（試みの id・束ねた値）と、同じ試みの gas の予約の額から、今しようとしている行いが合わない理由（符号）を返す。
 */
export function consumeLivePermit(ctx: PermitContext, kind: PermitKind, problemOf: (grant: { readonly attempt: string; readonly bound: string; readonly terms: string | undefined }, gasWei: bigint | undefined) => string | undefined): string {
  // 親: lock が今持たれていて、最後の起動の行の pid が、このプロセスの親。
  if (!ledgerHeldByParent(ctx.ledgerFile)) throw refuse("parent_gone");
  const view = viewOf(ctx.ledgerFile);
  if (view === undefined) throw refuse("ledger_unreadable");
  if (view.holderPid !== process.ppid) throw refuse("parent_gone");
  // 起動: この子の持つ印が、最後の起動のもの（pid が合うだけでは足りない）。
  const sessionOk = (nonceHash: string): boolean => typeof ctx.sessionNonce === "string" && NONCE.test(ctx.sessionNonce) && sessionNonceHashOf(ctx.sessionNonce) === nonceHash;
  if (!sessionOk(view.nonceHash)) throw refuse("session_mismatch");
  // 許し: 最後の起動の、結果の無い予約のうち、この種類の、許しの行のあるもの。購入は 1 件ずつなので、ちょうど 1 つ。
  const grants = view.open.filter((row) => row.kind === kind && row.granted && row.bound !== undefined);
  if (grants.length === 0) throw refuse("no_permit");
  if (grants.length !== 1) throw refuse("ambiguous");
  const grant = grants[0]!;
  const gas = view.open.find((row) => row.kind === "gas" && row.attempt === grant.attempt);
  const problem = problemOf({ attempt: grant.attempt, bound: grant.bound!, terms: grant.terms }, gas?.wei);
  if (problem !== undefined) throw refuse(problem);
  // 使った印: 無ければ作る。既にあれば、この許しはもう使われたか、親が取り消した（立て直した子でも同じ）。
  if (placeMarker(ctx.permitDir, kind, grant.attempt, `used ${String(process.pid)}\n`) === "exists") throw refuse("already_used");
  // 印を置く間に親が終わっていた・別の起動に替わっていたら、行わない（許しは使ったまま）。
  if (!ledgerHeldByParent(ctx.ledgerFile)) throw refuse("parent_gone");
  const after = viewOf(ctx.ledgerFile);
  if (after === undefined) throw refuse("ledger_unreadable");
  if (!sessionOk(after.nonceHash)) throw refuse("session_mismatch");
  // ここまでが「許しを使う時」の保証。この後に呼ぶ側が委ねる行い（署名・送信）は別の操作で、この関数が戻ったことは、行いが済んだことを示さない。
  return grant.attempt;
}

const BYTES32 = /^0x[0-9a-fA-F]{64}$/;

/** 署名の有効な時間の規則（`now` は秒）。通れば `undefined`。 */
export function validityWindowProblemOf(validAfter: bigint, validBefore: bigint, now: bigint): string | undefined {
  if (validBefore <= now || validBefore - now > BigInt(LIVE_MAX_AUTHORIZATION_VALIDITY_SECONDS)) return "validity_window";
  if (validAfter < 0n || validAfter > now + BigInt(LIVE_MAX_VALID_AFTER_SKEW_SECONDS) || validAfter >= validBefore) return "validity_window";
  return undefined;
}

/**
 * Router の子の署名の能力の包み: `TransferWithAuthorization` の署名だけを、許しを 1 つ使ってから、元の署名器に渡す。
 * ほかの口（chain の読み取り・tx の署名）は持たせない。`url` は、この子の範囲の上流の URL（許しの URL と同じであること）。
 */
export function permitGatedSigner(signer: ClientEvmSigner, ctx: PermitContext, url: string): ClientEvmSigner {
  return Object.freeze({
    address: signer.address,
    async signTypedData(message: { domain: Record<string, unknown>; types: Record<string, unknown>; primaryType: string; message: Record<string, unknown> }): Promise<`0x${string}`> {
      if (message.primaryType !== "TransferWithAuthorization") throw refuse("unsupported_signature");
      const { domain, message: inner } = message;
      const chainId = domain["chainId"];
      const asset = domain["verifyingContract"];
      const payer = inner["from"];
      const payTo = inner["to"];
      const value = inner["value"];
      const validAfter = inner["validAfter"];
      const validBefore = inner["validBefore"];
      const nonce = inner["nonce"];
      if ((typeof chainId !== "number" && typeof chainId !== "bigint") || typeof asset !== "string" || typeof payer !== "string" || typeof payTo !== "string" || typeof value !== "bigint") throw refuse("unsupported_signature");
      if (typeof validAfter !== "bigint" || typeof validBefore !== "bigint" || typeof nonce !== "string" || !BYTES32.test(nonce)) throw refuse("unsupported_signature");
      // 束ねる値（規則の値 2 つは、この子の持つ値。親が違う規則で束ねた許しは、sha256 が合わない）。
      const observed: RouterSignBound = { url, chainId: Number(chainId), asset, payTo, payer, amount: value.toString(), maxValiditySeconds: LIVE_MAX_AUTHORIZATION_VALIDITY_SECONDS, maxValidAfterSkewSeconds: LIVE_MAX_VALID_AFTER_SKEW_SECONDS };
      consumeLivePermit(ctx, "router_sign", (grant) => {
        if (permitBoundDigestOf("router_sign", grant.attempt, observed) !== grant.bound || grant.terms !== permitTermsOf(observed)) return "bound_mismatch";
        // 規則で確かめる値（署名の時に決まる）: 有効な時間。
        return validityWindowProblemOf(validAfter, validBefore, BigInt(Math.floor(Date.now() / 1000)));
      });
      return signer.signTypedData(message);
    },
  });
}

const TRANSFER_SELECTORS: readonly string[] = [
  toFunctionSelector("transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,uint8,bytes32,bytes32)"),
  toFunctionSelector("transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)"),
];

/** 署名済みの tx から、送ろうとしている値を読む（読めない・形の違う tx は `undefined`）。 */
async function observedSendOf(raw: string): Promise<{ readonly fixed: SendFixed; readonly gas: bigint; readonly maxFeePerGas: bigint } | undefined> {
  try {
    if (!/^0x[0-9a-fA-F]+$/.test(raw)) return undefined;
    const tx = parseTransaction(raw as Hex);
    if (tx.type !== "eip1559" || tx.to === undefined || tx.to === null || (tx.value ?? 0n) !== 0n || tx.chainId === undefined || tx.gas === undefined || tx.maxFeePerGas === undefined) return undefined;
    const data = (tx.data ?? "0x").toLowerCase();
    // selector（4 バイト）の後の最初の 3 語が from・to・value（2 つの形に共通）。
    if (data.length < 10 + 3 * 64 || !TRANSFER_SELECTORS.includes(data.slice(0, 10))) return undefined;
    const word = (index: number): string => data.slice(10 + index * 64, 10 + (index + 1) * 64);
    if (!/^0{24}/.test(word(0)) || !/^0{24}/.test(word(1))) return undefined;
    const signer = await recoverTransactionAddress({ serializedTransaction: raw as `0x02${string}` });
    return {
      fixed: { chainId: tx.chainId, asset: tx.to, payer: `0x${word(0).slice(24)}`, payTo: `0x${word(1).slice(24)}`, amount: BigInt(`0x${word(2)}`).toString(), signer },
      gas: tx.gas,
      maxFeePerGas: tx.maxFeePerGas,
    };
  } catch {
    return undefined;
  }
}

/**
 * facilitator の子の、送る側の transport の包み: `eth_sendRawTransaction` だけを、許しを 1 つ使ってから、元の transport に渡す。
 * ほかの呼び出し（読み取り）はそのまま通す。送信の形が読めないもの（batch・引数の違い・決済の tx でないもの）は渡さない。
 */
export function permitGatedTransport(inner: EvidenceRpcTransport, ctx: PermitContext, expected: SendExpected): EvidenceRpcTransport {
  const fixedKeys = ["chainId", "asset", "payer", "payTo", "amount", "signer"] as const;
  const fixedTextOf = (value: SendFixed): string => canonicalOf(Object.fromEntries(fixedKeys.map((key) => [key, value[key]])));
  return Object.freeze({
    async send(body: string, signal: AbortSignal): Promise<string> {
      // 綴りが本文のどこかにあれば、送信として扱う（別の形に包んだ送信を、読み取りとして通さない）。
      if (!body.includes("eth_sendRawTransaction")) return inner.send(body, signal);
      let call: unknown;
      try {
        call = JSON.parse(body);
      } catch {
        throw refuse("send_malformed");
      }
      if (typeof call !== "object" || call === null || Array.isArray(call)) throw refuse("send_malformed");
      const { method, params } = call as { method?: unknown; params?: unknown };
      if (method !== "eth_sendRawTransaction" || !Array.isArray(params) || params.length !== 1 || typeof params[0] !== "string") throw refuse("send_malformed");
      const observed = await observedSendOf(params[0]);
      if (observed === undefined) throw refuse("send_malformed");
      consumeLivePermit(ctx, "send", (grant, gasWei) => {
        // 束ねた値そのもの（gas の上限を含む）が、sha256 と合うこと。
        const terms = sendTermsOf(grant.terms);
        if (terms === undefined || permitBoundDigestOf("send", grant.attempt, terms) !== grant.bound) return "bound_mismatch";
        // 決まった欄: tx の値 = 許しの値 = この子の範囲の値。L1 の分の予約 = この子の持つ束の値。
        if (fixedTextOf(observed.fixed) !== fixedTextOf(terms) || fixedTextOf(terms) !== fixedTextOf(expected) || terms.l1ReserveWei !== expected.l1ReserveWei) return "bound_mismatch";
        // 規則: gas の量・値段が上限の内。
        if (observed.gas > BigInt(terms.gasLimitCeiling)) return "gas_limit";
        if (observed.maxFeePerGas > BigInt(terms.maxFeePerGasCeilingWei)) return "gas_price";
        // 同じ試みの gas の予約の額 = 許しの全部の上限。
        if (gasWei === undefined) return "gas_unreserved";
        if (gasWei !== BigInt(terms.allInCeilingWei)) return "gas_reservation_mismatch";
        // この tx の最悪の場合（L2 の実行の上限 + L1 の分の予約）が、全部の上限の内。
        return observed.gas * observed.maxFeePerGas + BigInt(terms.l1ReserveWei) <= BigInt(terms.allInCeilingWei) ? undefined : "gas_ceiling";
      });
      return inner.send(body, signal);
    },
  });
}
