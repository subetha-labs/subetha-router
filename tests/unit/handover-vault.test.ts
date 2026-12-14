/**
 * 署名の値の保管（設計 §6・§8、T-3）: 0700／0600、枠（件数・バイト数・縮小・返却）、往復、壊れたファイル、注入した失敗で `.json` も一時ファイルも残らない、
 * 経路をさかのぼる id の拒否、`scan` の掃除、`recount` まで閉じる、数え直し、期限、値がエラーに出ない。
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import {
  HANDOVER_CREDENTIAL_ALLOWANCE_BYTES,
  HANDOVER_MAX_HEADER_VALUE_BYTES,
  HANDOVER_MAX_STORED_VALUE_BYTES,
  HandoverVaultError,
  createHandoverVault,
  type CreateHandoverVaultOptions,
  type HandoverVault,
  type VaultFsOp,
} from "../../src/core/handover-vault.js";

const ALLOWANCE = HANDOVER_CREDENTIAL_ALLOWANCE_BYTES;
const CANARY = "CANARY-bearer-7f3a9c1e5b2d-do-not-leak";
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "handover-vault-"));
  roots.push(root);
  return root;
}

function sha(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function vault(overrides: Partial<CreateHandoverVaultOptions> = {}, open = true): { v: HandoverVault; dir: string } {
  const dir = overrides.dir ?? path.join(tempRoot(), "vault");
  const v = createHandoverVault({ dir, maxStoredCredentials: 3, maxStoredBytes: 10 * ALLOWANCE, ...overrides });
  if (open) v.recount([]);
  return { v, dir };
}

const cred = (headerValue = CANARY, expiresAtMs = 2_000_000): { headerName: string; headerValue: string; expiresAtMs: number } => ({ headerName: "PAYMENT-SIGNATURE", headerValue, expiresAtMs });

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(HandoverVaultError);
    return (error as HandoverVaultError).code;
  }
  throw new Error("expected a throw");
}

const modeOf = (file: string): number => statSync(file).mode & 0o777;

describe("ディレクトリとファイルの権限", () => {
  test("ディレクトリは 0700 で作られ、保管のファイルは 0600", () => {
    const { v, dir } = vault();
    expect(modeOf(dir)).toBe(0o700);
    v.reserve("p1");
    v.put("p1", cred());
    expect(readdirSync(dir)).toEqual(["p1.json"]);
    expect(modeOf(path.join(dir, "p1.json"))).toBe(0o600);
  });

  test("広い権限の既存ディレクトリは 0700 に直す", () => {
    const dir = path.join(tempRoot(), "wide");
    mkdirSync(dir, { mode: 0o755 });
    chmodSync(dir, 0o755);
    vault({ dir });
    expect(modeOf(dir)).toBe(0o700);
  });

  test("symlink のディレクトリ・ディレクトリでないものは拒否する", () => {
    const root = tempRoot();
    const real = path.join(root, "real");
    mkdirSync(real, { mode: 0o700 });
    const link = path.join(root, "link");
    symlinkSync(real, link);
    expect(codeOf(() => createHandoverVault({ dir: link, maxStoredCredentials: 1, maxStoredBytes: ALLOWANCE }))).toBe("vault_dir_unsafe");
    const file = path.join(root, "file");
    writeFileSync(file, "x");
    expect(codeOf(() => createHandoverVault({ dir: file, maxStoredCredentials: 1, maxStoredBytes: ALLOWANCE }))).toBe("vault_dir_unsafe");
  });
});

describe("枠", () => {
  test("件数の上限: count + 1 <= maxStoredCredentials のときだけ。同じ id は冪等", () => {
    const { v } = vault({ maxStoredCredentials: 2 });
    expect(v.reserve("p1")).toBe(true);
    expect(v.reserve("p1")).toBe(true);
    expect(v.snapshot()).toEqual({ count: 1, bytes: ALLOWANCE, reconciled: true });
    expect(v.reserve("p2")).toBe(true);
    expect(v.reserve("p3")).toBe(false);
    expect(v.release("p1")).toBe(true);
    expect(v.release("p1")).toBe(true);
    expect(v.snapshot().count).toBe(1);
    expect(v.reserve("p3")).toBe(true);
  });

  test("バイト数の上限: bytes + 上限 <= maxStoredBytes のときだけ。put の後は実測に縮み、remove まで保つ", () => {
    const { v, dir } = vault({ maxStoredCredentials: 10, maxStoredBytes: 2 * ALLOWANCE - 1 });
    expect(v.reserve("p1")).toBe(true);
    expect(v.reserve("p2")).toBe(false);
    const { storedBytes } = v.put("p1", cred());
    expect(storedBytes).toBe(statSync(path.join(dir, "p1.json")).size);
    expect(storedBytes).toBeLessThan(ALLOWANCE);
    expect(v.snapshot()).toEqual({ count: 1, bytes: storedBytes, reconciled: true });
    expect(v.reserve("p2")).toBe(true);
    expect(v.reserve("p3")).toBe(false);
    // 保管済みは release では返らない。
    expect(v.release("p1")).toBe(false);
    expect(v.snapshot().count).toBe(2);
    v.remove("p1");
    v.remove("p1");
    expect(v.snapshot()).toEqual({ count: 1, bytes: ALLOWANCE, reconciled: true });
    expect(existsSync(path.join(dir, "p1.json"))).toBe(false);
  });

  test("上限は最大の値（全部が JSON で 2 バイトになる文字）でも実測を下回らない", () => {
    const { v } = vault();
    v.reserve("p1");
    const { storedBytes } = v.put("p1", { headerName: "X".repeat(64), headerValue: "\\".repeat(HANDOVER_MAX_HEADER_VALUE_BYTES), expiresAtMs: Number.MAX_SAFE_INTEGER });
    expect(storedBytes).toBeLessThanOrEqual(ALLOWANCE);
  });

  test("put は予約が要る。二重の put は拒否", () => {
    const { v, dir } = vault();
    expect(codeOf(() => v.put("p1", cred()))).toBe("not_reserved");
    expect(readdirSync(dir)).toEqual([]);
    v.reserve("p1");
    v.put("p1", cred());
    expect(codeOf(() => v.put("p1", cred("other")))).toBe("already_stored");
    expect(v.get("p1", sha(CANARY)).ok).toBe(true);
  });
});

describe("put / get", () => {
  test("往復: headerSha256 は値の sha256、get は同じ 3 欄を返す", () => {
    const { v } = vault();
    v.reserve("p1");
    const out = v.put("p1", cred());
    expect(out.headerSha256).toBe(sha(CANARY));
    expect(v.get("p1", out.headerSha256)).toEqual({ ok: true, credential: cred() });
  });

  test("値と名前の検査", () => {
    const { v, dir } = vault();
    v.reserve("p1");
    const bad = [
      cred(""),
      cred("a".repeat(HANDOVER_MAX_HEADER_VALUE_BYTES + 1)),
      cred("line\nbreak"),
      cred("non-ascii-é"),
      { ...cred(), headerName: "" },
      { ...cred(), headerName: "bad name" },
      { ...cred(), expiresAtMs: 1.5 },
      { ...cred(), extra: 1 },
    ];
    for (const c of bad) expect(codeOf(() => v.put("p1", c))).toBe("invalid_credential");
    expect(readdirSync(dir)).toEqual([]);
    expect(v.put("p1", cred("a b~".padEnd(HANDOVER_MAX_HEADER_VALUE_BYTES, "x"))).storedBytes).toBeGreaterThan(HANDOVER_MAX_HEADER_VALUE_BYTES);
  });

  test("無い → unavailable", () => {
    const { v } = vault();
    expect(v.get("p1", sha(CANARY))).toEqual({ ok: false, reason: "unavailable" });
  });

  test("sha256 が違う・切れたファイル・余分な鍵・大きすぎるファイル・形の違い → corrupt", () => {
    const { v, dir } = vault();
    v.reserve("p1");
    const { headerSha256 } = v.put("p1", cred());
    const file = path.join(dir, "p1.json");
    const good = readFileSync(file, "utf8");
    const corrupt = { ok: false, reason: "corrupt" };

    expect(v.get("p1", sha("something else"))).toEqual(corrupt);
    expect(v.get("p1", "not-a-digest")).toEqual(corrupt);

    // 形は正しいが値が差し替わっている（記録の sha256 と合わない）。
    writeFileSync(file, JSON.stringify(cred("swapped-value")));
    expect(v.get("p1", headerSha256)).toEqual(corrupt);

    writeFileSync(file, good.slice(0, good.length - 7));
    expect(v.get("p1", headerSha256)).toEqual(corrupt);

    writeFileSync(file, JSON.stringify({ ...cred(), extra: true }));
    expect(v.get("p1", headerSha256)).toEqual(corrupt);

    writeFileSync(file, JSON.stringify({ headerName: "PAYMENT-SIGNATURE", headerValue: CANARY }));
    expect(v.get("p1", headerSha256)).toEqual(corrupt);

    writeFileSync(file, JSON.stringify({ ...cred(), expiresAtMs: "2000000" }));
    expect(v.get("p1", headerSha256)).toEqual(corrupt);

    writeFileSync(file, good + " ".repeat(ALLOWANCE));
    expect(v.get("p1", headerSha256)).toEqual(corrupt);

    writeFileSync(file, good);
    expect(v.get("p1", headerSha256).ok).toBe(true);
  });
});

describe("注入した失敗", () => {
  const failingAt = (target: VaultFsOp): { hooks: { before: (op: VaultFsOp) => void }; arm: () => void; disarm: () => void } => {
    let armed = false;
    return {
      hooks: {
        before: (op) => {
          if (armed && op === target) throw new Error(`injected ${CANARY}`);
        },
      },
      arm: () => {
        armed = true;
      },
      disarm: () => {
        armed = false;
      },
    };
  };

  for (const op of ["open", "write", "fsync", "rename", "dirsync"] as const) {
    test(`${op} の失敗: 固定の code で失敗し、.json も一時ファイルも残さず、予約は保たれて返せる`, () => {
      const inject = failingAt(op);
      const { v, dir } = vault({ fsHooksForTest: inject.hooks });
      v.reserve("p1");
      inject.arm();
      let thrown: unknown;
      try {
        v.put("p1", cred());
      } catch (error) {
        thrown = error;
      }
      inject.disarm();
      expect(thrown).toBeInstanceOf(HandoverVaultError);
      expect((thrown as HandoverVaultError).code).toBe("write_failed");
      expect(`${String(thrown)} ${JSON.stringify(thrown)} ${(thrown as Error).stack}`).not.toContain(CANARY);
      expect(readdirSync(dir).filter((name) => name.endsWith(".json"))).toEqual([]);
      expect(v.scan()).toEqual([]);
      expect(readdirSync(dir)).toEqual([]);
      expect(v.get("p1", sha(CANARY))).toEqual({ ok: false, reason: "unavailable" });
      // 予約は上限のまま残り、返せる。もう一度 put もできる。
      expect(v.snapshot()).toEqual({ count: 1, bytes: ALLOWANCE, reconciled: true });
      expect(v.put("p1", cred()).headerSha256).toBe(sha(CANARY));
      v.remove("p1");
      expect(v.snapshot()).toEqual({ count: 0, bytes: 0, reconciled: true });
    });
  }

  test("remove の失敗は枠を返さず、もう一度呼べる", () => {
    const inject = failingAt("unlink");
    const { v, dir } = vault({ fsHooksForTest: inject.hooks });
    v.reserve("p1");
    const { storedBytes } = v.put("p1", cred());
    inject.arm();
    expect(codeOf(() => v.remove("p1"))).toBe("remove_failed");
    inject.disarm();
    expect(v.snapshot().bytes).toBe(storedBytes);
    v.remove("p1");
    expect(v.snapshot().count).toBe(0);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("注入した失敗: 書き込みと後始末の両方が失敗する", () => {
  const failingAtAll = (): { hooks: { before: (op: VaultFsOp) => void }; arm: (...ops: VaultFsOp[]) => void; disarm: () => void } => {
    let armed: VaultFsOp[] = [];
    return {
      hooks: {
        before: (op) => {
          if (armed.includes(op)) throw new Error(`injected ${CANARY}`);
        },
      },
      arm: (...ops) => {
        armed = ops;
      },
      disarm: () => {
        armed = [];
      },
    };
  };
  const failedPut = (v: HandoverVault, paymentId: string): void => {
    let thrown: unknown;
    try {
      v.put(paymentId, cred());
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(HandoverVaultError);
    expect((thrown as HandoverVaultError).code).toBe("write_failed");
    expect(`${String(thrown)} ${JSON.stringify(thrown)} ${(thrown as Error).stack} ${String((thrown as { cause?: unknown }).cause)}`).not.toContain(CANARY);
  };
  const held = { count: 1, bytes: ALLOWANCE, reconciled: true };
  const empty = { count: 0, bytes: 0, reconciled: true };

  for (const op of ["write", "fsync", "rename"] as const) {
    test(`${op} と unlink の失敗: 一時ファイルが残る間 release は false で枠を保ち、消せたら返す`, () => {
      const inject = failingAtAll();
      const { v, dir } = vault({ fsHooksForTest: inject.hooks });
      v.reserve("p1");
      inject.arm(op, "unlink");
      failedPut(v, "p1");
      const left = readdirSync(dir);
      expect(left).toHaveLength(1);
      expect(left[0]).toMatch(/^p1\.tmp-[0-9a-f]{24}$/);
      expect(v.release("p1")).toBe(false);
      expect(v.release("p1")).toBe(false);
      expect(v.snapshot()).toEqual(held);
      expect(readdirSync(dir)).toEqual(left);
      inject.disarm();
      expect(v.release("p1")).toBe(true);
      expect(v.snapshot()).toEqual(empty);
      expect(readdirSync(dir)).toEqual([]);
    });

    test(`${op} と unlink の失敗: remove も枠を保って失敗し、消せたら返す`, () => {
      const inject = failingAtAll();
      const { v, dir } = vault({ fsHooksForTest: inject.hooks });
      v.reserve("p1");
      inject.arm(op, "unlink");
      failedPut(v, "p1");
      expect(codeOf(() => v.remove("p1"))).toBe("remove_failed");
      expect(v.snapshot()).toEqual(held);
      expect(readdirSync(dir)).toHaveLength(1);
      inject.disarm();
      v.remove("p1");
      expect(v.snapshot()).toEqual(empty);
      expect(readdirSync(dir)).toEqual([]);
    });

    test(`${op} と unlink の失敗を繰り返しても、残るファイルは件数とバイト数の上限を超えない`, () => {
      for (const limits of [
        { maxStoredCredentials: 3, maxStoredBytes: 100 * ALLOWANCE, most: 3 },
        { maxStoredCredentials: 100, maxStoredBytes: 2 * ALLOWANCE + 1, most: 2 },
      ]) {
        const inject = failingAtAll();
        const { v, dir } = vault({ maxStoredCredentials: limits.maxStoredCredentials, maxStoredBytes: limits.maxStoredBytes, fsHooksForTest: inject.hooks });
        let reserved = 0;
        for (let i = 0; i < 12; i += 1) {
          inject.disarm();
          // 掃除も失敗し続ける（reserve の頭の消し直しを含む）。
          inject.arm("unlink");
          if (!v.reserve(`p${i}`)) continue;
          reserved += 1;
          inject.arm(op, "unlink");
          // 同じ購入の put を繰り返しても一時ファイルは増えない。
          failedPut(v, `p${i}`);
          failedPut(v, `p${i}`);
          expect(v.release(`p${i}`)).toBe(false);
        }
        expect(reserved).toBe(limits.most);
        const files = readdirSync(dir);
        expect(files).toHaveLength(limits.most);
        expect(files.length).toBeLessThanOrEqual(limits.maxStoredCredentials);
        expect(files.reduce((sum, name) => sum + statSync(path.join(dir, name)).size, 0)).toBeLessThanOrEqual(limits.maxStoredBytes);
        expect(v.snapshot()).toEqual({ count: limits.most, bytes: limits.most * ALLOWANCE, reconciled: true });
        // 消せるようになれば、次の reserve が消し直して枠を返す。
        inject.disarm();
        expect(v.reserve("fresh")).toBe(true);
        expect(readdirSync(dir)).toEqual([]);
        expect(v.snapshot()).toEqual(held);
      }
    });
  }

  test("一時ファイルが残った購入は、消せるまで put をやり直せない。消せたら保管できる", () => {
    const inject = failingAtAll();
    const { v, dir } = vault({ fsHooksForTest: inject.hooks });
    v.reserve("p1");
    inject.arm("fsync", "unlink");
    failedPut(v, "p1");
    inject.arm("unlink");
    failedPut(v, "p1");
    expect(readdirSync(dir)).toHaveLength(1);
    inject.disarm();
    expect(v.put("p1", cred()).headerSha256).toBe(sha(CANARY));
    expect(readdirSync(dir)).toEqual(["p1.json"]);
    v.remove("p1");
    expect(v.snapshot()).toEqual(empty);
  });

  test("dirsync と unlink の失敗: 残った .json が消せる間まで release は false で枠を保つ", () => {
    const inject = failingAtAll();
    const { v, dir } = vault({ fsHooksForTest: inject.hooks });
    v.reserve("p1");
    inject.arm("dirsync", "unlink");
    failedPut(v, "p1");
    expect(readdirSync(dir)).toEqual(["p1.json"]);
    expect(v.release("p1")).toBe(false);
    expect(v.snapshot()).toEqual(held);
    expect(readdirSync(dir)).toEqual(["p1.json"]);
    // 返却待ちは reserve の消し直しでも返らない間は枠を占める。
    const tight = v.reserve("p2") && v.reserve("p3");
    expect(tight).toBe(true);
    expect(v.reserve("p4")).toBe(false);
    inject.disarm();
    expect(v.reserve("p4")).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
    expect(v.snapshot().count).toBe(3);
    expect(v.release("p1")).toBe(true);
  });

  test("再起動の recount は残った一時ファイルを消し、枠を作り直す", () => {
    const inject = failingAtAll();
    const { v, dir } = vault({ fsHooksForTest: inject.hooks });
    v.reserve("p1");
    inject.arm("rename", "unlink");
    failedPut(v, "p1");
    expect(v.release("p1")).toBe(false);
    inject.disarm();
    expect(v.recount([])).toEqual({ count: 0, bytes: 0 });
    expect(readdirSync(dir)).toEqual([]);
    expect(v.snapshot()).toEqual(empty);
  });
});

describe("paymentId の検査", () => {
  test("経路をさかのぼる id は fs を呼ぶ前に拒否する", () => {
    const calls: string[] = [];
    const { v, dir } = vault({ fsHooksForTest: { before: (op) => calls.push(op) } });
    calls.length = 0;
    const bad = ["../evil", "..", ".", "a/b", "a\\b", "", "a.json", "a\u0000b", "x".repeat(129), "p1.tmp-1"];
    for (const id of bad) {
      expect(codeOf(() => v.reserve(id))).toBe("invalid_payment_id");
      expect(codeOf(() => v.release(id))).toBe("invalid_payment_id");
      expect(codeOf(() => v.put(id, cred()))).toBe("invalid_payment_id");
      expect(codeOf(() => v.get(id, sha(CANARY)))).toBe("invalid_payment_id");
      expect(codeOf(() => v.remove(id))).toBe("invalid_payment_id");
      expect(codeOf(() => v.recount([id]))).toBe("invalid_payment_id");
    }
    expect(calls).toEqual([]);
    expect(v.snapshot().count).toBe(0);
    expect(readdirSync(path.dirname(dir))).toEqual(["vault"]);
  });
});

describe("起動時の照合", () => {
  test("recount まで reserve / put は閉じている", () => {
    const { v, dir } = vault({}, false);
    expect(v.snapshot().reconciled).toBe(false);
    expect(v.reserve("p1")).toBe(false);
    expect(codeOf(() => v.put("p1", cred()))).toBe("not_reconciled");
    expect(readdirSync(dir)).toEqual([]);
    // scan だけでは開かない。
    v.scan();
    expect(v.reserve("p1")).toBe(false);
    v.recount([]);
    expect(v.reserve("p1")).toBe(true);
  });

  test("scan は一時ファイルと規則外の名前を消し、.json の一覧と大きさを返す", () => {
    const { v, dir } = vault({}, false);
    writeFileSync(path.join(dir, "p1.json"), "12345");
    writeFileSync(path.join(dir, "p2.json"), "1234567");
    writeFileSync(path.join(dir, "p1.tmp-abcdef"), "partial");
    writeFileSync(path.join(dir, "p9.tmp-012345"), "partial");
    writeFileSync(path.join(dir, "notes.txt"), "foreign");
    writeFileSync(path.join(dir, "bad.name.json"), "foreign");
    writeFileSync(path.join(dir, ".hidden"), "foreign");
    mkdirSync(path.join(dir, "subdir"));
    writeFileSync(path.join(dir, "subdir", "inner"), "x");
    mkdirSync(path.join(dir, "p7.json"));
    expect(v.scan()).toEqual([
      { paymentId: "p1", bytes: 5 },
      { paymentId: "p2", bytes: 7 },
    ]);
    expect(readdirSync(dir).sort()).toEqual(["p1.json", "p2.json"]);
  });

  test("recount は keepIds に無いファイルを消し、残したファイルから件数とバイト数を作り直す", () => {
    const root = tempRoot();
    const dir = path.join(root, "vault");
    const first = vault({ dir }).v;
    for (const id of ["p1", "p2", "p3"]) {
      first.reserve(id);
      first.put(id, cred(`${CANARY}-${id}`));
    }
    writeFileSync(path.join(dir, "p4.tmp-aaaa"), "partial");
    const sizes = Object.fromEntries(first.scan().map((f) => [f.paymentId, f.bytes]));
    writeFileSync(path.join(dir, "p4.tmp-aaaa"), "partial");

    // 再起動。
    const { v } = vault({ dir, maxStoredCredentials: 3 }, false);
    expect(v.recount(["p1", "p3", "p-missing"])).toEqual({ count: 2, bytes: sizes["p1"]! + sizes["p3"]! });
    expect(readdirSync(dir).sort()).toEqual(["p1.json", "p3.json"]);
    expect(v.snapshot()).toEqual({ count: 2, bytes: sizes["p1"]! + sizes["p3"]!, reconciled: true });
    expect(v.get("p1", sha(`${CANARY}-p1`)).ok).toBe(true);
    expect(v.get("p2", sha(`${CANARY}-p2`))).toEqual({ ok: false, reason: "unavailable" });
    // 残した 2 件が枠を占める。
    expect(v.reserve("p5")).toBe(true);
    expect(v.reserve("p6")).toBe(false);
    v.remove("p1");
    expect(v.snapshot().count).toBe(2);
    expect(v.reserve("p6")).toBe(true);
  });
});

describe("期限", () => {
  test("dueIds は期限を過ぎた保管だけを返し（再起動の後も）、remove で枠が返る", () => {
    let clock = 1_000;
    const root = tempRoot();
    const dir = path.join(root, "vault");
    const { v } = vault({ dir, now: () => clock });
    v.reserve("p1");
    v.reserve("p2");
    v.reserve("p3");
    v.put("p1", cred(CANARY, 5_000));
    v.put("p2", cred(CANARY, 9_000));
    expect(v.dueIds()).toEqual([]);
    clock = 5_000;
    expect(v.dueIds()).toEqual(["p1"]);

    const restarted = vault({ dir, now: () => clock }, false).v;
    restarted.recount(["p1", "p2"]);
    expect(restarted.dueIds()).toEqual(["p1"]);
    restarted.remove("p1");
    expect(restarted.dueIds()).toEqual([]);
    expect(restarted.snapshot().count).toBe(1);
    expect(existsSync(path.join(dir, "p1.json"))).toBe(false);
    clock = 9_000;
    expect(restarted.dueIds()).toEqual(["p2"]);
  });
});

describe("値を漏らさない", () => {
  test("canary の値は、投げたエラーにも返したエラーの結果にも出ない", () => {
    const seen: string[] = [];
    const note = (value: unknown): void => {
      seen.push(JSON.stringify(value) ?? "", String(value), value instanceof Error ? `${value.message} ${value.stack} ${String((value as { cause?: unknown }).cause)}` : "");
    };
    const attempt = (fn: () => unknown): void => {
      try {
        const out = fn();
        if (typeof out === "object" && out !== null && (out as { ok?: unknown }).ok === false) note(out);
      } catch (error) {
        note(error);
      }
    };
    let fail: VaultFsOp | undefined;
    const { v, dir } = vault({
      fsHooksForTest: {
        before: (op) => {
          if (op === fail) throw new Error(CANARY);
        },
      },
    });
    attempt(() => v.put("unreserved", cred()));
    attempt(() => v.put("../x", cred()));
    attempt(() => v.put("p1", { ...cred(), headerName: `bad ${CANARY}` }));
    attempt(() => v.put("p1", cred(`${CANARY}\n`)));
    v.reserve("p1");
    for (const op of ["open", "write", "fsync", "rename", "dirsync"] as const) {
      fail = op;
      attempt(() => v.put("p1", cred()));
    }
    fail = undefined;
    v.put("p1", cred());
    attempt(() => v.put("p1", cred()));
    attempt(() => v.get("p1", sha("wrong")));
    attempt(() => v.get("p1", CANARY));
    writeFileSync(path.join(dir, "p1.json"), `{"headerValue":"${CANARY}"`);
    attempt(() => v.get("p1", sha(CANARY)));
    fail = "read";
    attempt(() => v.get("p1", sha(CANARY)));
    fail = "unlink";
    attempt(() => v.remove("p1"));
    fail = "readdir";
    attempt(() => v.scan());
    attempt(() => v.recount([]));
    expect(seen.length).toBeGreaterThan(30);
    for (const text of seen) expect(text).not.toContain(CANARY);
  });
});

describe("購入ごとの値の上限（`docs/handover-mpp-upstream-design.md` §6、M-T6）", () => {
  const MPP_MAX = 6144;
  const allowanceOf = (maxValueBytes: number): number => 2 * maxValueBytes + 64 + 256;
  const mppCred = (bytes: number, expiresAtMs = 2_000_000): { headerName: string; headerValue: string; expiresAtMs: number } => ({ headerName: "Authorization", headerValue: `Payment ${"A".repeat(bytes - 8)}`, expiresAtMs });

  test("固定の最大は 8192。既定の上限と枠は今のまま", () => {
    expect(HANDOVER_MAX_STORED_VALUE_BYTES).toBe(8192);
    expect(HANDOVER_MAX_HEADER_VALUE_BYTES).toBe(3072);
    expect(ALLOWANCE).toBe(allowanceOf(3072));
  });

  test("per-purchase limit: 上限を省いた予約（x402）は今と同じ 3072 で落ちる。MPP の上限の予約は上限いっぱいまで書ける", () => {
    const { v } = vault({ maxStoredBytes: 10 * allowanceOf(8192) });
    v.reserve("x402");
    expect(codeOf(() => v.put("x402", cred("a".repeat(3073))))).toBe("invalid_credential");
    expect(v.put("x402", cred("a".repeat(3072))).storedBytes).toBeGreaterThan(3072);
    v.reserve("mpp", MPP_MAX);
    expect(codeOf(() => v.put("mpp", mppCred(MPP_MAX + 1)))).toBe("invalid_credential");
    const stored = v.put("mpp", mppCred(MPP_MAX));
    expect(v.get("mpp", stored.headerSha256)).toEqual({ ok: true, credential: mppCred(MPP_MAX) });
    // 予約の無い購入は既定の上限（今と同じ順: 値の検査が先）。
    expect(codeOf(() => v.put("none", cred("a".repeat(3073))))).toBe("invalid_credential");
    expect(codeOf(() => v.put("none", cred("a".repeat(3072))))).toBe("not_reserved");
    // 固定の最大を超える値は、どの上限の予約でも形として拒否。
    v.reserve("big", 8192);
    expect(codeOf(() => v.put("big", mppCred(8193)))).toBe("invalid_credential");
    expect(v.put("big", mppCred(8192)).storedBytes).toBeGreaterThan(8192);
  });

  test("resize unclean: 消せない一時ファイルが残る間は、小さい上限で取り直しても枠を縮めない（ディスクの大きさ ≤ 数えた大きさ）", () => {
    let armed: readonly VaultFsOp[] = [];
    const { v, dir } = vault({ maxStoredBytes: 10 * allowanceOf(8192), fsHooksForTest: { before: (op) => { if (armed.includes(op)) throw new Error("injected"); } } });
    v.reserve("p", 8192);
    armed = ["fsync", "unlink"];
    expect(codeOf(() => v.put("p", mppCred(8192)))).toBe("write_failed");
    // 一時ファイル（8192 バイト超）が残っている。小さい上限で取り直しても、枠は前のまま。
    expect(readdirSync(dir)).toHaveLength(1);
    expect(v.reserve("p", 1)).toBe(true);
    expect(v.snapshot().bytes).toBe(allowanceOf(8192));
    // 上限そのものは新しい値（1 バイトを超える値は書けない）。
    expect(codeOf(() => v.put("p", mppCred(100)))).toBe("invalid_credential");
    // 片付けができるようになれば、取り直しで枠が縮む。
    armed = [];
    expect(v.reserve("p", 3072)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
    expect(v.reserve("p", 1024)).toBe(true);
    expect(v.snapshot().bytes).toBe(allowanceOf(1024));
    expect(v.release("p")).toBe(true);
    expect(v.snapshot()).toEqual({ count: 0, bytes: 0, reconciled: true });
  });

  test("resize unclean: 書きかけの .json が残る間は、次の put は新しいファイルを作らない（1 購入のファイルは高々 1 つ）", () => {
    let armed: readonly VaultFsOp[] = [];
    const { v, dir } = vault({ maxStoredBytes: 10 * allowanceOf(8192), fsHooksForTest: { before: (op) => { if (armed.includes(op)) throw new Error("injected"); } } });
    const quotes = (bytes: number): { headerName: string; headerValue: string; expiresAtMs: number } => ({ headerName: "Authorization", headerValue: '"'.repeat(bytes), expiresAtMs: 2_000_000 });
    v.reserve("p", 8192);
    // rename の後の dirsync と、後始末の unlink が失敗: 大きい .json が残る（dirty）。
    armed = ["dirsync", "unlink"];
    expect(codeOf(() => v.put("p", quotes(8192)))).toBe("write_failed");
    expect(readdirSync(dir)).toEqual(["p.json"]);
    // 小さい上限で取り直す（取り直しは一時ファイルの記録だけを片付ける。.json は書きかけのまま）。
    // 片付けられないまま書こうとする: 新しい一時ファイルは作らない。
    armed = [];
    expect(v.reserve("p", 3072)).toBe(true);
    expect(readdirSync(dir)).toEqual(["p.json"]);
    expect(v.snapshot().bytes).toBe(allowanceOf(8192));
    armed = ["fsync", "unlink"];
    expect(codeOf(() => v.put("p", quotes(3072)))).toBe("write_failed");
    expect(readdirSync(dir)).toEqual(["p.json"]);
    // 片付けられるようになれば書ける。枠は実際の大きさになる。
    armed = [];
    const stored = v.put("p", quotes(3072));
    expect(readdirSync(dir)).toEqual(["p.json"]);
    expect(v.snapshot()).toEqual({ count: 1, bytes: stored.storedBytes, reconciled: true });
  });

  test("resize unclean: 返却待ち（release が消せなかった）の予約も、取り直しで枠を縮めない", () => {
    let armed: readonly VaultFsOp[] = [];
    const { v } = vault({ maxStoredBytes: 10 * allowanceOf(8192), fsHooksForTest: { before: (op) => { if (armed.includes(op)) throw new Error("injected"); } } });
    v.reserve("p", 8192);
    armed = ["fsync", "unlink"];
    expect(codeOf(() => v.put("p", mppCred(8192)))).toBe("write_failed");
    expect(v.release("p")).toBe(false);
    expect(v.reserve("p", 1)).toBe(true);
    expect(v.snapshot().bytes).toBe(allowanceOf(8192));
    armed = [];
    expect(v.release("p")).toBe(true);
    expect(v.snapshot()).toEqual({ count: 0, bytes: 0, reconciled: true });
  });

  test("recount order: 数え直しの後も、保管済みの購入への大きすぎる値は今と同じ invalid_credential（already_stored より先）", () => {
    const { v } = vault();
    v.reserve("p");
    v.put("p", cred());
    expect(codeOf(() => v.put("p", cred("a".repeat(3073))))).toBe("invalid_credential");
    v.recount(["p"]);
    expect(codeOf(() => v.put("p", cred("a".repeat(3073))))).toBe("invalid_credential");
    expect(codeOf(() => v.put("p", cred("a".repeat(3072))))).toBe("already_stored");
  });

  test("枠は購入ごとの上限から求める。全体の件数とバイト数の上限は今のまま", () => {
    const { v } = vault({ maxStoredCredentials: 3, maxStoredBytes: allowanceOf(MPP_MAX) + ALLOWANCE });
    expect(v.reserve("mpp", MPP_MAX)).toBe(true);
    expect(v.snapshot()).toMatchObject({ count: 1, bytes: allowanceOf(MPP_MAX) });
    expect(v.reserve("x402")).toBe(true);
    expect(v.snapshot()).toMatchObject({ count: 2, bytes: allowanceOf(MPP_MAX) + ALLOWANCE });
    // バイト数の上限に達した: どちらの上限でも、もう取れない。
    expect(v.reserve("more")).toBe(false);
    expect(v.reserve("more", MPP_MAX)).toBe(false);
    // 書いたら、枠は実際の大きさになる。
    const stored = v.put("mpp", mppCred(1400));
    expect(v.snapshot().bytes).toBe(stored.storedBytes + ALLOWANCE);
    expect(v.release("x402")).toBe(true);
    expect(v.snapshot()).toMatchObject({ count: 1, bytes: stored.storedBytes });
  });

  test("上限の範囲の外は invalid_limits（枠は取らない）", () => {
    const { v } = vault();
    for (const bad of [0, -1, 8193, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "6144" as never]) {
      expect(codeOf(() => v.reserve("p1", bad))).toBe("invalid_limits");
    }
    expect(v.snapshot()).toMatchObject({ count: 0, bytes: 0 });
    // 範囲の両端は取れる。
    expect(v.reserve("p1", 1)).toBe(true);
    expect(v.reserve("p2", 8192)).toBe(true);
    expect(v.snapshot()).toMatchObject({ count: 2, bytes: allowanceOf(1) + allowanceOf(8192) });
  });

  test("保管前の予約を別の上限で取り直すと、枠を取り直す。入らなければ元の予約のまま。保管済みには効かない", () => {
    const { v } = vault({ maxStoredBytes: allowanceOf(MPP_MAX) });
    expect(v.reserve("p1")).toBe(true);
    expect(v.snapshot().bytes).toBe(ALLOWANCE);
    expect(v.reserve("p1", MPP_MAX)).toBe(true);
    expect(v.snapshot()).toMatchObject({ count: 1, bytes: allowanceOf(MPP_MAX) });
    // 全体の上限を超える取り直しは false。元の予約（6144）は残る。
    expect(v.reserve("p1", 8192)).toBe(false);
    expect(v.snapshot()).toMatchObject({ count: 1, bytes: allowanceOf(MPP_MAX) });
    expect(v.put("p1", mppCred(MPP_MAX)).storedBytes).toBeGreaterThan(MPP_MAX);
    // 小さく取り直すと、その上限で落ちる。
    const { v: w } = vault();
    w.reserve("p2", MPP_MAX);
    w.reserve("p2");
    expect(w.snapshot().bytes).toBe(ALLOWANCE);
    expect(codeOf(() => w.put("p2", mppCred(3073)))).toBe("invalid_credential");
    const stored = w.put("p2", mppCred(3000));
    // 保管済みには効かない（枠は実際の大きさのまま）。
    expect(w.reserve("p2", 8192)).toBe(true);
    expect(w.snapshot().bytes).toBe(stored.storedBytes);
  });

  test("再起動の後・上限を下げた後も、発行済みの値は読める（読み出しと起動時の検査は設定に依らない固定の最大）", () => {
    const root = path.join(tempRoot(), "vault");
    const { v } = vault({ dir: root, maxStoredBytes: 4 * allowanceOf(8192) });
    v.reserve("mpp", MPP_MAX);
    const stored = v.put("mpp", mppCred(MPP_MAX, 9_000_000));
    v.reserve("max", 8192);
    const storedMax = v.put("max", mppCred(8192, 9_000_000));
    // 再起動: 新しい vault は、どの購入がどの上限だったかを知らない（MPP のプロファイルを設定から外した場合も同じ）。
    const { v: restarted } = vault({ dir: root, maxStoredBytes: 4 * allowanceOf(8192) }, false);
    expect(restarted.recount(["mpp", "max"])).toEqual({ count: 2, bytes: stored.storedBytes + storedMax.storedBytes });
    expect(restarted.get("mpp", stored.headerSha256)).toEqual({ ok: true, credential: mppCred(MPP_MAX, 9_000_000) });
    expect(restarted.get("max", storedMax.headerSha256)).toEqual({ ok: true, credential: mppCred(8192, 9_000_000) });
    // 期限は読めていて、期限が来れば削除の対象になる。
    const { v: later } = vault({ dir: root, maxStoredBytes: 4 * allowanceOf(8192), now: () => 9_000_000 }, false);
    later.recount(["mpp", "max"]);
    expect(later.dueIds().sort()).toEqual(["max", "mpp"]);
    // 起動時に数え直す枠は、ファイルの実際の大きさ（全体の上限が小さくても読める）。
    const { v: small } = vault({ dir: root, maxStoredBytes: ALLOWANCE }, false);
    small.recount(["mpp"]);
    expect(small.get("mpp", stored.headerSha256).ok).toBe(true);
    expect(small.reserve("new")).toBe(false);
  });

  test("固定の最大を超えるファイル・書いた形でないファイルは corrupt", () => {
    const root = path.join(tempRoot(), "vault");
    const { v } = vault({ dir: root, maxStoredBytes: 4 * allowanceOf(8192) });
    v.reserve("p1", 8192);
    const stored = v.put("p1", mppCred(8192));
    const file = path.join(root, "p1.json");
    const good = readFileSync(file, "utf8");
    const corrupt = { ok: false, reason: "corrupt" };
    writeFileSync(file, `${good}${" ".repeat(allowanceOf(8192))}`);
    expect(v.get("p1", stored.headerSha256)).toEqual(corrupt);
    // 余白を足しただけ（固定の最大の内）でも、書いた形でないので読まない。
    writeFileSync(file, `${good} `);
    expect(v.get("p1", stored.headerSha256)).toEqual(corrupt);
    writeFileSync(file, ` ${good}`);
    expect(v.get("p1", stored.headerSha256)).toEqual(corrupt);
    // 鍵の順が違う。
    const parsed = JSON.parse(good) as { headerName: string; headerValue: string; expiresAtMs: number };
    writeFileSync(file, JSON.stringify({ expiresAtMs: parsed.expiresAtMs, headerName: parsed.headerName, headerValue: parsed.headerValue }));
    expect(v.get("p1", stored.headerSha256)).toEqual(corrupt);
    // 値が固定の最大を超える。
    writeFileSync(file, JSON.stringify({ ...parsed, headerValue: "a".repeat(8193) }));
    expect(v.get("p1", sha("a".repeat(8193)))).toEqual(corrupt);
    writeFileSync(file, good);
    expect(v.get("p1", stored.headerSha256).ok).toBe(true);
  });
});
