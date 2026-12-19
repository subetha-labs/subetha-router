/**
 * 静的な守り（タスク P-T14b の b4）: P-T14c の試験の入口（`tests/live/`）と、その手元の通しの部品（`tests/fixtures/mainnet-live-demo/`）。
 *
 * - `tools/`・`src/` のどの file からも、import（静的・re-export・動的。`tools/` が import する `tests/fixtures/` の先も辿る）で `tests/live/` と
 *   通しの部品に届かない。`tools/`・`src/` のどの file にも、その path の綴りが無い（子の script の名前としても無い）。
 * - 本物の入口と 2 つの子（`tests/live/` の実行ファイル）から届く file に、通しの部品は無い。`tests/live/` のどの file にも、試験の差し替えの
 *   綴り（行き先の差し替え・試験の CA・通しの env の名前）を自分で作る所が無い（`child.ts` は、呼ぶコードが渡した値をそのまま渡すだけ）。
 * - 本物の実行ファイルは、引数の無い本物の道だけを呼ぶ。承認の記録（リポジトリの `approval-record.ts`）を使うのは、本物の道の 3 つの module だけ。
 *   承認の記録の module は何も import せず、env もファイルも読まない。
 * - 範囲の見本（`scope.example.json`）は、形の検査を通り、値は見本と分かる偽物。リポジトリに、本物の範囲のファイルは無い。
 * やり方は `tests/unit/mainnet-real-connection-boundary.test.ts`（b3）と同じ。既にある静的な守りは変えていない。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

import { parseLiveScope } from "../live/scope.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const rel = (file: string): string => path.relative(ROOT, file).split(path.sep).join("/");

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const name of readdirSync(current)) {
      const full = path.join(current, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|mts|cts|js|mjs|cjs|json)$/.test(name)) out.push(full);
    }
  };
  walk(path.join(ROOT, dir));
  return out;
}

function codeOf(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

function importsOf(file: string): { readonly targets: string[]; readonly nonLiteralDynamic: number } {
  const code = codeOf(readFileSync(file, "utf8"));
  const specifiers = new Set<string>();
  for (const match of code.matchAll(/\b(?:import|export)\b[^;'"`]*?\bfrom\s*["']([^"']+)["']/g)) specifiers.add(match[1]!);
  for (const match of code.matchAll(/\bimport\s*["']([^"']+)["']/g)) specifiers.add(match[1]!);
  for (const match of code.matchAll(/\b(?:import|require)\s*\(\s*["'`]([^"'`$]+)["'`]\s*\)/g)) specifiers.add(match[1]!);
  const dynamic = [...code.matchAll(/\b(?:import|require)\s*\(/g)].length;
  const literalDynamic = [...code.matchAll(/\b(?:import|require)\s*\(\s*["'`][^"'`$]+["'`]\s*\)/g)].length;
  const targets: string[] = [];
  for (const specifier of specifiers) {
    if (!specifier.startsWith(".")) continue;
    const base = path.resolve(path.dirname(file), specifier);
    const candidates = [base, base.replace(/\.js$/, ".ts"), base.replace(/\.mjs$/, ".mts"), `${base}.ts`, path.join(base, "index.ts")];
    const found = candidates.find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
    if (found !== undefined) targets.push(found);
  }
  return { targets, nonLiteralDynamic: dynamic - literalDynamic };
}

function reachableFrom(from: readonly string[]): Set<string> {
  const seen = new Set<string>();
  const queue = from.filter((file) => /\.(ts|mts|cts|js|mjs|cjs)$/.test(file));
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const target of importsOf(file).targets) if (!seen.has(target)) queue.push(target);
  }
  return seen;
}

const LIVE_DIR = "tests/live/";
const DEMO_DIR = "tests/fixtures/mainnet-live-demo/";
const PRODUCTION_FILES = [...filesUnder("src"), ...filesUnder("tools")];
const LIVE_FILES = filesUnder("tests/live");
const REAL_EXECUTABLES = ["tests/live/entry.ts", "tests/live/router-child.ts", "tests/live/facilitator-child.ts"];

describe("`tools/`・`src/` から、試験の入口に届かない", () => {
  test("import で届く file に、`tests/live/` と通しの部品は無い。届く file に、文字列でない動的な import は無い", () => {
    const reachable = reachableFrom(PRODUCTION_FILES);
    const hits = [...reachable].map(rel).filter((file) => file.startsWith(LIVE_DIR) || file.startsWith(DEMO_DIR));
    expect(hits).toEqual([]);
    const dynamic = [...reachable].filter((file) => importsOf(file).nonLiteralDynamic > 0).map(rel);
    expect(dynamic).toEqual([]);
    // 対照: 辿り方は働いている（`tools/` から `tests/fixtures/` の file に届いていて、試験の入口の file は自分に届く）。
    expect([...reachable].some((file) => rel(file).startsWith("tests/fixtures/"))).toBe(true);
    expect([...reachableFrom([path.join(ROOT, "tests/live/entry.ts")])].map(rel)).toContain("tests/live/startup.ts");
  });

  test("`tools/`・`src/` のどの file にも、試験の入口の path・env の名前の綴りが無い（注記にも無い）", () => {
    const hits: string[] = [];
    for (const file of PRODUCTION_FILES) {
      const source = readFileSync(file, "utf8");
      if (/tests\/live|\.\.\/live\/|mainnet-live-demo|MAINNET_LIVE_|LIVE_APPROVAL_RECORD|approval-record/.test(source)) hits.push(rel(file));
    }
    expect(hits).toEqual([]);
  });

  test("`package.json` の script に、試験の入口は無い", () => {
    const scripts = (JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts ?? {};
    expect(Object.values(scripts).filter((script) => /tests\/live|mainnet-live/.test(script))).toEqual([]);
  });
});

describe("本物の入口と子に、試験の差し替えは無い", () => {
  test("本物の実行ファイルから届く file に、通しの部品・試験の証明書・行き先の差し替えの部品は無い", () => {
    for (const script of REAL_EXECUTABLES) {
      const reachable = [...reachableFrom([path.join(ROOT, script)])].map(rel);
      expect(reachable.filter((file) => file.startsWith(DEMO_DIR) || file.startsWith("tests/fixtures/tls/") || file.startsWith("tests/fixtures/dynamic/") || /https-front|chain-server/.test(file)), script).toEqual([]);
    }
  });

  test("`tests/live/` のどの file も、通しの部品を import せず、試験の差し替えを自分で作らない", () => {
    for (const file of LIVE_FILES.filter((candidate) => candidate.endsWith(".ts"))) {
      const code = codeOf(readFileSync(file, "utf8"));
      expect(code, rel(file)).not.toMatch(/mainnet-live-demo|MAINNET_LIVE_DEMO|fixtures\/tls|fixtures\/dynamic/);
      // 行き先の差し替え・試験の CA・名前解決の差し替え・loopback を許す指定を、値として書く所は無い。
      expect(code, rel(file)).not.toMatch(/\bca\s*:|\blookup\s*:|allowLoopback\s*:\s*true|rejectUnauthorized|NODE_TLS|NODE_EXTRA_CA_CERTS/);
      // 行き先の差し替えを値として書く所は 1 つだけ: `synthetic.ts` の、「`127.0.0.1` の外なら止める」包み（差し替えを狭めるだけ）。
      const dials = [...code.matchAll(/dialForTest\s*:\s*([A-Za-z]+)/g)].map((match) => match[1]);
      expect(dials, rel(file)).toEqual(rel(file) === "tests/live/synthetic.ts" ? ["loopbackDial"] : []);
    }
    // 差し替えの欄（`hooks`）に触れるのは、合成の道を持つ module（子・入口）と、その包みだけ。本物の 3 つの実行ファイルは渡さない。
    const touching = LIVE_FILES.filter((file) => file.endsWith(".ts") && /\bhooks\b/.test(codeOf(readFileSync(file, "utf8")))).map(rel).sort();
    expect(touching).toEqual(["tests/live/child.ts", "tests/live/entry-core.ts", "tests/live/synthetic.ts"]);
    for (const script of REAL_EXECUTABLES) expect(codeOf(readFileSync(path.join(ROOT, script), "utf8")), script).not.toMatch(/hooks|ForTest\s*:/);
    // `child.ts` の本物の道の部品は、差し替えを持たない（`hooks: undefined`）。
    expect(codeOf(readFileSync(path.join(ROOT, "tests/live/child.ts"), "utf8"))).toMatch(/function realParts\([^)]*\): ChildParts \{[^}]*hooks: undefined,[^}]*\}/);
    // `entry-core.ts` も同じ: 本物の道（`runRealLiveEntry`）は `hooks: undefined`。差し替えを値として渡す所は、合成の道の 1 つだけで、
    // 必ず `synthetic.ts` の包み（loopback の外なら止める）を通す。
    const entryCore = codeOf(readFileSync(path.join(ROOT, "tests/live/entry-core.ts"), "utf8"));
    expect(entryCore).toMatch(/export async function runRealLiveEntry\(\)[\s\S]*?hooks: undefined,[\s\S]*?\n\}/);
    expect([...entryCore.matchAll(/\bhooks\s*:\s*([A-Za-z_.]+(?:\([^)]*\))?)/g)].map((match) => match[1]).filter((value) => !["DynamicTransportHooks", "unknown"].includes(value!)).sort()).toEqual(["syntheticLoopbackHooksOf(input.hooks)", "undefined"]);
    // 合成の道の module（入口・子・組み立て）は、渡された実行ファイルの名前を `synthetic.ts` の検査（`tests/fixtures/` の下だけ）に通す。
    for (const file of ["tests/live/entry-core.ts", "tests/live/child.ts", "tests/live/compose.ts"]) expect(codeOf(readFileSync(path.join(ROOT, file), "utf8")), file).toMatch(/\bassertSyntheticScripts\(/);
  });

  test("本物の実行ファイルは、引数の無い本物の道だけを呼ぶ（承認の記録・鍵の読み方・親の検査・差し替えを渡さない。合成の道に触れない）", () => {
    const calls: Record<string, RegExp> = {
      "tests/live/entry.ts": /\brunRealLiveEntry\(\)/,
      "tests/live/router-child.ts": /\brealLiveRouterChildPlan\(\)/,
      "tests/live/facilitator-child.ts": /\brunLiveFacilitatorChild\(realLiveFacilitatorChildOptions,/,
    };
    for (const script of REAL_EXECUTABLES) {
      const code = codeOf(readFileSync(path.join(ROOT, script), "utf8"));
      expect(code, script).toMatch(calls[script]!);
      expect(code, script).not.toMatch(/synthetic|approvalRecord|LIVE_APPROVAL_RECORD|approval-record|process\.env|process\.argv|readFile|node:fs|JSON\.parse\(/i);
    }
  });

  test("承認の記録を使うのは、本物の道の 3 つの module だけ（`child.ts`・`compose.ts`・`entry-core.ts`）。記録の module は何も import せず、何も読まない", () => {
    const users = LIVE_FILES.filter((file) => file.endsWith(".ts") && /approval-record\.js/.test(codeOf(readFileSync(file, "utf8")))).map(rel).sort();
    expect(users).toEqual(["tests/live/child.ts", "tests/live/compose.ts", "tests/live/entry-core.ts"]);
    // それぞれ、記録の値を使う所は 1 つ（本物の道の中）。合成の道は、渡された記録（`input.approvalRecord`）だけを使う。
    for (const file of ["tests/live/child.ts", "tests/live/entry-core.ts"]) {
      const code = codeOf(readFileSync(path.join(ROOT, file), "utf8"));
      // （型の宣言 `approvalRecord: unknown` と、module の中だけの部品 `parts.approvalRecord` の受け渡しは数えない。）
      const values = [...code.matchAll(/approvalRecord\s*:\s*([A-Za-z_.]+)/g)].map((match) => match[1]!).filter((value) => value !== "unknown" && value !== "parts.approvalRecord");
      expect(values.sort(), file).toEqual(["LIVE_APPROVAL_RECORD", "input.approvalRecord"]);
      expect([...code.matchAll(/\bLIVE_APPROVAL_RECORD\b/g)].length, file).toBe(2);
    }
    const compose = codeOf(readFileSync(path.join(ROOT, "tests/live/compose.ts"), "utf8"));
    expect([...compose.matchAll(/\bLIVE_APPROVAL_RECORD\b/g)].length).toBe(2);
    expect(compose).toMatch(/export async function composeRealLiveHost\([^)]*\)[^{]*\{\s*checkLiveApprovalRecord\(LIVE_APPROVAL_RECORD\);/);
    // 鍵のファイルを読む口（`readLiveKeyFile`）を使うのは、入口の本物の道だけ。
    const keyReaders = LIVE_FILES.filter((file) => file.endsWith(".ts") && /\breadLiveKeyFile\b/.test(codeOf(readFileSync(file, "utf8")))).map(rel).sort();
    expect(keyReaders).toEqual(["tests/live/entry-core.ts", "tests/live/key-file.ts"]);
    const record = path.join(ROOT, "tests/live/approval-record.ts");
    // import は型だけ（実行時には何も読み込まない）。
    expect(codeOf(readFileSync(record, "utf8")).replace(/^import type [^;]+;$/gm, "")).not.toMatch(/\bimport\b|process\.|readFile|require\(/);
    // 承認の記録を export する file は 1 つだけ。
    const exporters = LIVE_FILES.filter((file) => /export const LIVE_APPROVAL_RECORD\b/.test(readFileSync(file, "utf8"))).map(rel);
    expect(exporters).toEqual(["tests/live/approval-record.ts"]);
  });
});

describe("範囲のファイル", () => {
  test("見本は形の検査を通り、値は見本と分かる偽物（`.invalid` の host、続き番号のアドレス）", () => {
    const bytes = readFileSync(path.join(ROOT, "tests/live/scope.example.json"));
    const scope = parseLiveScope(bytes);
    expect(scope.chain).toBe(84532);
    expect(Object.isFrozen(scope)).toBe(true);
    const hosts = [new URL(scope.upstream.origin).hostname, new URL(scope.publicOrigin).hostname, ...scope.rpc.operators.flatMap((operator) => operator.hosts)];
    for (const host of hosts) expect(host).toMatch(/\.invalid$/);
    for (const address of [...Object.values(scope.addresses), scope.upstream.payTo]) expect(address).toMatch(/^0x0{38}[0-9a-f]{2}$/);
    for (const operator of scope.rpc.operators) expect(operator.name).toMatch(/^Example /);
  });

  test("`tests/live/` にある JSON は見本だけ（本物の範囲のファイルは commit しない）。数の記録・鍵のファイルも無い", () => {
    const others = LIVE_FILES.map(rel).filter((file) => !file.endsWith(".ts"));
    expect(others).toEqual(["tests/live/scope.example.json"]);
    expect(readdirSync(path.join(ROOT, "tests/live")).filter((name) => /\.(ndjson|key|pem|lock)$/.test(name))).toEqual([]);
  });
});
