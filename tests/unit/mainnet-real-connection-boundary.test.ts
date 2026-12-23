/**
 * 静的な守り（タスク P-T14b の b3）: 本物の接続の部品（https の JSON-RPC の transport、証拠の読み取りをつなぐ所、facilitator の本物の chain の読み取り）は、
 * `tools/`・`src/` のどの file からも届かない。例外は部品そのものと、部品どうしだけ。参照してよいのは `tests/` の下だけ。
 *
 * - import の到達: 部品を除いた `tools/`・`src/` の全ての file から、静的な import・re-export（`export … from`）・動的な import（文字列の literal）を
 *   辿った先に、部品が無い（`tools/` が import する `tests/fixtures/` の file の先も辿る）。文字列でない動的な import は、届く file のどこにも無い。
 * - 名前: 部品を除いた `tools/`・`src/` のどの file にも、部品の file の名前・export の名前が無い（子プロセスの script の名前や注記としても無い）。
 * - 部品の中: 部品が import する相手に、入口（実行ファイル）は無い。部品は env・process・引数を読まない。
 * やり方は `tests/unit/mainnet-shape-84532-boundary.test.ts`（b2）と同じ。そちらと、ほかの既にある静的な守りは変えていない。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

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

/** 本物の接続の部品（b3）。 */
const PARTS = ["src/adapters/chain/https-json-rpc.ts", "src/adapters/chain/evm-evidence-https.ts", "tools/evm-facilitator-mainnet-chain-io.ts"];
/** 部品どうしで許す import（ちょうどこれだけ）。 */
const PART_EDGES: Readonly<Record<string, readonly string[]>> = {
  "src/adapters/chain/https-json-rpc.ts": [],
  "src/adapters/chain/evm-evidence-https.ts": ["src/adapters/chain/https-json-rpc.ts"],
  "tools/evm-facilitator-mainnet-chain-io.ts": [],
};

const PRODUCTION_FILES = [...filesUnder("src"), ...filesUnder("tools")];
const OTHER_PRODUCTION_FILES = PRODUCTION_FILES.filter((file) => !PARTS.includes(rel(file)));

/** 注記を除いた source（文字列の中の `//` は URL だけなので、`://` は残す）。 */
function codeOf(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

/** file の import の先（静的・re-export・動的。相対の指定だけ）と、文字列でない動的な import の数。 */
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

/** `from` から import で届く全ての file（`tests/` の中へも辿る）。 */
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

describe("本物の接続の部品は、`tools/`・`src/` から届かない（P-T14b の b3）", () => {
  test("import の到達: 部品を除いた `tools/`・`src/` から、静的な import・re-export・動的な import を辿っても、部品に着かない", () => {
    const reached = new Set([...reachableFrom(OTHER_PRODUCTION_FILES)].map(rel));
    // 辿りが働いていることの対照: `tools/` が実際に import する `tests/fixtures/` の file と、部品が使う既にある module には着く。
    expect(reached.has("tests/fixtures/loopback.ts")).toBe(true);
    expect(reached.has("src/net/guarded-fetch.ts")).toBe(true);
    expect(reached.has("src/adapters/chain/evm-evidence-reader.ts")).toBe(true);
    expect(reached.has("tools/evm-facilitator-mainnet.ts")).toBe(true);
    expect(reached.size).toBeGreaterThan(100);
    for (const part of PARTS) {
      expect(existsSync(path.join(ROOT, part)), part).toBe(true);
      expect(reached.has(part), part).toBe(false);
    }
    // 部品を直接 import する file は、届く範囲のどこにも無い（`tests/fixtures/` を経た道も無い）。
    const importers = [...reachableFrom(OTHER_PRODUCTION_FILES)].filter((file) => importsOf(file).targets.some((target) => PARTS.includes(rel(target)))).map(rel);
    expect(importers).toEqual([]);
  });

  test("部品どうしの import は、決めた辺だけ。部品を import する file は、部品のほかは全て `tests/` の下", () => {
    for (const part of PARTS) {
      const toParts = importsOf(path.join(ROOT, part)).targets.map(rel).filter((target) => PARTS.includes(target)).sort();
      expect(toParts, part).toEqual([...PART_EDGES[part]!].sort());
    }
    const everything = [...PRODUCTION_FILES, ...filesUnder("tests"), ...filesUnder("packages").filter((file) => !file.includes(`${path.sep}node_modules${path.sep}`))].filter((file) => /\.(ts|mts|cts|js|mjs|cjs)$/.test(file));
    const importers = everything.filter((file) => importsOf(file).targets.some((target) => PARTS.includes(rel(target)))).map(rel);
    const outside = importers.filter((file) => !PARTS.includes(file) && !file.startsWith("tests/"));
    expect(outside).toEqual([]);
    // 対照: 試験は実際に部品を import している（辿りが部品への import を読めている）。
    expect(importers).toContain("tests/wire/mainnet-https-json-rpc.test.ts");
    expect(importers).toContain("tests/wire/mainnet-chain-io-https.test.ts");
    expect(importers).toContain("src/adapters/chain/evm-evidence-https.ts");
  });

  test("部品と、`tools/`・`src/` から届く全ての file に、文字列でない動的な import・require は無い（辿れない道を作らない）", () => {
    const files = [...reachableFrom(PRODUCTION_FILES)];
    for (const part of PARTS) expect(files.map(rel)).toContain(part);
    expect(files.filter((file) => importsOf(file).nonLiteralDynamic !== 0).map(rel)).toEqual([]);
  });

  test("名前: 部品を除いた `tools/`・`src/` のどの file にも、部品の file の名前・export の名前が無い", () => {
    const needles = [
      "https-json-rpc",
      "evm-evidence-https",
      "evm-facilitator-mainnet-chain-io",
      "mainnet-chain-io",
      "createHttpsJsonRpcTransport",
      "HttpsJsonRpc",
      "httpsEvidenceRpcTransport",
      // 渡せる形の値を作る組み立て（P-T13b の 9）は、試験の fixture（`tests/fixtures/live-evidence.ts`）にだけある。本番の source に名前が無いこと。
      "live-evidence",
      "liveEvidenceOf",
      "LiveEvidence",
      "LIVE_EVIDENCE_OPERATION",
      "mainnetChainIoOf",
      "mainnetVerifyClientOf",
      "MainnetChainIoError",
    ];
    const hits = OTHER_PRODUCTION_FILES.flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return needles.filter((needle) => text.includes(needle)).map((needle) => `${rel(file)}: ${needle}`);
    });
    expect(hits).toEqual([]);
    // 対照: 部品には名前がある（名前の一覧が古くなっていない）。
    const own = PARTS.map((part) => readFileSync(path.join(ROOT, part), "utf8")).join("\n");
    for (const needle of ["createHttpsJsonRpcTransport", "httpsEvidenceRpcTransport", "mainnetChainIoOf", "mainnetVerifyClientOf", "MainnetChainIoError"]) expect(own).toContain(needle);
    // package の script にも無い。
    expect(needles.filter((needle) => readFileSync(path.join(ROOT, "package.json"), "utf8").includes(needle))).toEqual([]);
  });

  test("部品は入口でない: 実行ファイルの形（argv・process・env の読み取り、listen）を持たず、試験の fixture を import しない", () => {
    for (const part of PARTS) {
      const code = codeOf(readFileSync(path.join(ROOT, part), "utf8"));
      expect(code, part).not.toMatch(/process\.|\benv\b|argv|import\.meta|\.listen\(|createServer|child_process/);
      expect(importsOf(path.join(ROOT, part)).targets.map(rel).filter((target) => target.startsWith("tests/")), part).toEqual([]);
    }
    // 部品から届く file に、入口（本番の起動側・facilitator の実行ファイルを起動する側）は無い。chain の読み取りの部品は、核の型と小さな関数のために
    // facilitator の 2 つの module を import する（向きは部品 → 核。逆は無い）。
    const fromParts = new Set([...reachableFrom(PARTS.map((part) => path.join(ROOT, part)))].map(rel));
    for (const entry of ["tools/remote-mcp.ts", "tools/remote-router-process.ts", "tools/rails-entry.ts", "src/main.ts"]) {
      expect(existsSync(path.join(ROOT, entry)), entry).toBe(true);
      expect(fromParts.has(entry), entry).toBe(false);
    }
  });

  test("`tools/rails-entry.ts` の注記: 本番の入口は P-T13 の承認まで本物の RPC の transport を作らない。例外は P-T14c の試験の入口の 1 つだけ", () => {
    const source = readFileSync(path.join(ROOT, "tools/rails-entry.ts"), "utf8");
    expect(source).toContain("**実際の RPC への transport は、P-T13 の承認まで、");
    expect(source).toContain("どの入口も作らない**");
    expect(source).toContain("例外は 1 つだけ");
    expect(source).toContain("P-T14c");
    // ふるまいは変えていない: この file は transport を作る関数を呼ばない。
    expect(codeOf(source)).not.toMatch(/createGuardedTransport|guardedEvidenceRpcTransport/);
  });
});
