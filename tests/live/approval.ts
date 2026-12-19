/**
 * 承認の記録の形と検査（タスク P-T14b の b4）。記録そのものは `approval-record.ts`（今は「未承認」）。
 *
 * 検査の順（前が拒めば後は見ない）: 形 → `approved` であること → 接続・買い手の署名・Router の署名・送信の承認 → **購入の承認（別）** →
 * 渡された範囲のファイルの sha256 が記録の値と同じこと。拒否は `LiveRefusal("approval", …)`。値は文に出さない。
 */
import { timingSafeEqual } from "node:crypto";

import { LiveRefusal } from "./refusal.js";
import { scopeSha256Of } from "./scope.js";

/** 行いの種類ごとの承認。入金は人が行うので、ここには無い（`funding` に記録だけ）。 */
export interface LiveApprovalActions {
  /** 本物の RPC と上流への接続。 */
  readonly connect: boolean;
  readonly buyerSign: boolean;
  readonly routerSign: boolean;
  /** facilitator の送信（gas の支出を含む）。 */
  readonly send: boolean;
  /** 購入そのもの（ほかの承認とは別に要る）。 */
  readonly purchase: boolean;
}

export interface LiveApprovalRecord {
  readonly v: 1;
  readonly task: "P-T14c";
  /** 承認の id（承認ごとに新しい値。数の記録に残る）。 */
  readonly id: string;
  readonly status: "unapproved" | "approved";
  /** 承認の日付（`YYYY-MM-DD`）。 */
  readonly approvedOn: string | null;
  /** 承認した範囲のファイルの sha256（小文字の hex）。 */
  readonly scopeSha256: string | null;
  readonly actions: LiveApprovalActions;
  /** 入金の記録（人が行う。入口は見ない）。 */
  readonly funding: { readonly recorded: boolean; readonly by: string | null; readonly on: string | null };
  /** 止めた後の再開だけ: 数の記録の、止めた行の hash。 */
  readonly resumesStop: string | null;
}

/** 検査を通った承認（凍った写し）。 */
export interface ApprovedLiveRecord extends LiveApprovalRecord {
  readonly status: "approved";
  readonly approvedOn: string;
  readonly scopeSha256: string;
}

const refuse = (code: string): LiveRefusal => new LiveRefusal("approval", code);
const ACTIONS = ["connect", "buyerSign", "routerSign", "send", "purchase"] as const;
const TOP = ["v", "task", "id", "status", "approvedOn", "scopeSha256", "actions", "funding", "resumesStop"] as const;
const SHA256 = /^[0-9a-f]{64}$/;

function plain(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw refuse("record_malformed");
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) throw refuse("record_malformed");
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const own = Reflect.ownKeys(descriptors);
  if (own.length !== keys.length || own.some((key) => typeof key !== "string" || !keys.includes(key))) throw refuse("record_malformed");
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    const descriptor = descriptors[key]!;
    // getter は呼ばない（読むたびに違う値を返す記録を受けない）。
    if (!("value" in descriptor)) throw refuse("record_malformed");
    out[key] = descriptor.value as unknown;
  }
  return out;
}

const nullableString = (value: unknown): string | null => {
  if (value !== null && typeof value !== "string") throw refuse("record_malformed");
  return value;
};

/** 記録の形だけを確かめて、凍った写しにする（承認の有無は見ない）。 */
export function liveApprovalRecordOf(record: unknown): LiveApprovalRecord {
  const top = plain(record, TOP);
  const actions = plain(top["actions"], ACTIONS);
  const funding = plain(top["funding"], ["recorded", "by", "on"]);
  if (top["v"] !== 1 || top["task"] !== "P-T14c" || typeof top["id"] !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(top["id"])) throw refuse("record_malformed");
  if (top["status"] !== "unapproved" && top["status"] !== "approved") throw refuse("record_malformed");
  for (const name of ACTIONS) if (typeof actions[name] !== "boolean") throw refuse("record_malformed");
  if (typeof funding["recorded"] !== "boolean") throw refuse("record_malformed");
  return Object.freeze({
    v: 1,
    task: "P-T14c",
    id: top["id"],
    status: top["status"],
    approvedOn: nullableString(top["approvedOn"]),
    scopeSha256: nullableString(top["scopeSha256"]),
    actions: Object.freeze({ connect: actions["connect"] as boolean, buyerSign: actions["buyerSign"] as boolean, routerSign: actions["routerSign"] as boolean, send: actions["send"] as boolean, purchase: actions["purchase"] as boolean }),
    funding: Object.freeze({ recorded: funding["recorded"], by: nullableString(funding["by"]), on: nullableString(funding["on"]) }),
    resumesStop: nullableString(top["resumesStop"]),
  });
}

/**
 * 承認の記録だけを確かめる（**範囲のファイルを開く前**に呼ぶ）: 形 → `approved` → 日付・sha256 の形 → 行いごとの承認 → 購入の承認。
 * 「未承認」の記録は、ここで必ず拒まれる（この後で初めて、env の指す範囲のファイルを開いてよい）。通れば凍った写しを返す。
 */
export function checkLiveApprovalRecord(record: unknown): ApprovedLiveRecord {
  const checked = liveApprovalRecordOf(record);
  if (checked.status !== "approved") throw refuse("not_approved");
  if (checked.approvedOn === null || !/^20[0-9]{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01])$/.test(checked.approvedOn)) throw refuse("date_missing");
  if (checked.scopeSha256 === null || !SHA256.test(checked.scopeSha256)) throw refuse("scope_sha_missing");
  if (checked.resumesStop !== null && !SHA256.test(checked.resumesStop)) throw refuse("record_malformed");
  if (!checked.actions.connect) throw refuse("connect_not_approved");
  if (!checked.actions.buyerSign) throw refuse("buyer_sign_not_approved");
  if (!checked.actions.routerSign) throw refuse("router_sign_not_approved");
  if (!checked.actions.send) throw refuse("send_not_approved");
  // 購入そのものの承認は、ほかの 4 つとは別に要る。
  if (!checked.actions.purchase) throw refuse("purchase_not_approved");
  return checked as ApprovedLiveRecord;
}

/** 承認済みの記録と、範囲のファイル（バイト列そのもの）の sha256 を比べる。 */
export function checkLiveApprovalScope(approved: ApprovedLiveRecord, scopeBytes: Uint8Array): void {
  const actual = Buffer.from(scopeSha256Of(scopeBytes), "hex");
  const expected = Buffer.from(approved.scopeSha256, "hex");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw refuse("scope_sha_mismatch");
}

/**
 * 承認の記録と、範囲のファイルを続けて確かめる: 記録の検査を全て通ってから、`readScope` で範囲のファイルを読む（未承認の間は呼ばない）。
 * 読めなければ `scope_unreadable`。通れば、凍った写しと、読んだバイト列を返す。
 */
export function approveThenReadScope(record: unknown, readScope: () => Uint8Array): { readonly approval: ApprovedLiveRecord; readonly scopeBytes: Uint8Array } {
  const approval = checkLiveApprovalRecord(record);
  let scopeBytes: Uint8Array;
  try {
    scopeBytes = readScope();
  } catch {
    throw refuse("scope_unreadable");
  }
  checkLiveApprovalScope(approval, scopeBytes);
  return { approval, scopeBytes };
}

/** 記録と、既に手元にあるバイト列を確かめる（記録の検査が先）。 */
export function checkLiveApproval(record: unknown, scopeBytes: Uint8Array): ApprovedLiveRecord {
  return approveThenReadScope(record, () => scopeBytes).approval;
}
