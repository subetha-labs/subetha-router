/**
 * 静的な守り（タスク P-T14b の b2）: 84532 の試験の束と、本物の核を 84532 で動かす試験だけの factory は、`tools/`・`src/` から届かない。
 *
 * - import の到達: `tools/`・`src/` の全ての file から、静的な import・re-export（`export … from`）・動的な import（文字列の literal）を辿った先に、
 *   factory・84532 の部品・84532 の束（`mainnet-shape-host.ts`）・本物の facilitator の試験の入口が無い（`tools/` が import する `tests/fixtures/` の
 *   file の先も辿る）。文字列でない動的な import は `tools/`・`src/` に無い。
 * - 名前: `tools/`・`src/` のどの file にも、factory・84532 の組・84532 の束の名前が無い（子プロセスの script の名前としても無い）。
 * - 中継の呼び出し: 組を受ける入口（`…WithCoreFrame`）と組の検査（`knownCoreFrameOf`）は、決めた 2 つの file の決めた場所にだけある。
 *   本番の入口は組を渡さない呼び出しのまま。84532 の値（実装）は核の 1 か所にだけあり、export されない。
 * 既にある静的な守り（`tests/wire/mainnet-recovery-only.test.ts`・`tests/wire/mainnet-shape-flow.test.ts`）は変えていない（こちらは足しただけ）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "vitest";

import * as facilitatorModule from "../../tools/evm-facilitator.js";
import * as mainnetEntryModule from "../../tools/evm-facilitator-mainnet.js";
import { BASE_SEPOLIA_SHAPE_CORE_FRAME } from "../fixtures/mainnet-shape-84532-factory.js";
import { MAINNET_SHAPE_84532_BUNDLE_ID, TEST_BASE_SEPOLIA_IMPLEMENTATION } from "../fixtures/mainnet-shape-host.js";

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

const PRODUCTION_FILES = [...filesUnder("src"), ...filesUnder("tools")];

/** 注記を除いた source（import の辿りと呼び出しの数え上げに使う。文字列の中の `//` は URL だけなので、`://` は残す）。 */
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

/** `tools/`・`src/` から import で届く全ての file（`tests/` の中へも辿る）。 */
function reachable(): Set<string> {
  const seen = new Set<string>();
  const queue = PRODUCTION_FILES.filter((file) => /\.(ts|mts|cts|js|mjs|cjs)$/.test(file));
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const target of importsOf(file).targets) if (!seen.has(target)) queue.push(target);
  }
  return seen;
}

/** 試験だけの部品（`tools/`・`src/` から届いてはいけない）。 */
const TEST_ONLY = [
  "tests/fixtures/mainnet-shape-84532-factory.ts",
  "tests/fixtures/mainnet-shape-84532-rig.ts",
  "tests/fixtures/mainnet-shape-host.ts",
  "tests/fixtures/mainnet-shape-real-facilitator-process.ts",
  "tests/fixtures/mainnet-shape-flow-harness.ts",
];

describe("84532 の試験の束と試験だけの factory は、`tools/`・`src/` から届かない（P-T14b の b2）", () => {
  test("import の到達: `tools/`・`src/` から、静的な import・re-export・動的な import を辿っても、試験だけの部品に着かない", () => {
    const reached = new Set([...reachable()].map(rel));
    // 辿りが働いていることの対照: `tools/` が実際に import する `tests/fixtures/` の file には着く。
    expect(reached.has("tests/fixtures/loopback.ts")).toBe(true);
    expect(reached.has("tools/evm-facilitator-mainnet.ts")).toBe(true);
    expect(reached.size).toBeGreaterThan(100);
    for (const file of TEST_ONLY) {
      expect(existsSync(path.join(ROOT, file)), file).toBe(true);
      expect(reached.has(file), file).toBe(false);
    }
    // 試験だけの部品へ着く file は、全て `tests/` の下。
    const importers = [...reachable()].filter((file) => importsOf(file).targets.some((target) => TEST_ONLY.includes(rel(target)))).map(rel);
    expect(importers).toEqual([]);
  });

  test("対照: 辿りは re-export と動的な import も見る（factory は 84532 の束へ、本物の facilitator の試験の入口は factory へ着く）", () => {
    const factory = importsOf(path.join(ROOT, "tests/fixtures/mainnet-shape-84532-factory.ts")).targets.map(rel);
    expect(factory).toContain("tests/fixtures/mainnet-shape-host.ts");
    expect(factory).toContain("tools/evm-facilitator-mainnet.ts");
    expect(importsOf(path.join(ROOT, "tests/fixtures/mainnet-shape-real-facilitator-process.ts")).targets.map(rel)).toContain("tests/fixtures/mainnet-shape-84532-factory.ts");
    // 動的な import と re-export の形を読めること（`tools/` の実際の行で）。
    const dynamic = importsOf(path.join(ROOT, "tools/evm-testnets-e2e.ts")).targets.map(rel);
    expect(dynamic).toContain("tools/evm-testnets-matrix.ts");
    const reexports = PRODUCTION_FILES.filter((file) => /\bexport\b[^;'"`]*?\bfrom\s*["']\./.test(codeOf(readFileSync(file, "utf8"))));
    for (const file of reexports) expect(importsOf(file).targets.length, rel(file)).toBeGreaterThan(0);
  });

  test("`tools/`・`src/` に、文字列でない動的な import・require は無い（辿れない道を作らない）", () => {
    const offenders = PRODUCTION_FILES.filter((file) => /\.(ts|mts|cts|js|mjs|cjs)$/.test(file) && importsOf(file).nonLiteralDynamic !== 0).map(rel);
    expect(offenders).toEqual([]);
    // `tools/`・`src/` から辿って届く全ての file（`tests/fixtures/` の中も）にも無い。
    const reached = [...reachable()];
    expect(reached.some((file) => rel(file).startsWith("tests/"))).toBe(true);
    expect(reached.filter((file) => importsOf(file).nonLiteralDynamic !== 0).map(rel)).toEqual([]);
  });

  test("名前: `tools/`・`src/` のどの file にも、factory・84532 の組・84532 の束・試験の部品の名前が無い", () => {
    const needles = [
      "mainnet-shape-84532",
      "BASE_SEPOLIA_SHAPE_CORE_FRAME",
      "createBaseSepoliaShapeFacilitatorForTest",
      "startBaseSepoliaShapeFacilitatorForTest",
      "baseSepoliaShapeConstantsOf",
      "TEST_BASE_SEPOLIA",
      MAINNET_SHAPE_84532_BUNDLE_ID,
      "mainnet-shape-host",
      "mainnet-shape-real-facilitator-process",
      "MAINNET_SHAPE_TEST_",
    ];
    const hits = PRODUCTION_FILES.flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return needles.filter((needle) => text.includes(needle)).map((needle) => `${rel(file)}: ${needle}`);
    });
    expect(hits).toEqual([]);
  });

  test("中継の場所: 組を受ける入口と組の検査は、決めた 2 つの file の決めた場所にだけある。本番の入口は組を渡さない", () => {
    const core = "tools/evm-facilitator.ts";
    const entry = "tools/evm-facilitator-mainnet.ts";
    const names = ["createEvmFacilitatorWithCoreFrame", "createMainnetFacilitatorWithCoreFrame", "startMainnetFacilitatorWithCoreFrame", "knownCoreFrameOf", "MainnetCoreFrame", "KnownCoreFrame", "PRODUCTION_KNOWN_CORE_FRAME"];
    const mentions = PRODUCTION_FILES.filter((file) => names.some((name) => readFileSync(file, "utf8").includes(name))).map(rel).sort();
    expect(mentions).toEqual([entry, core]);
    const coreCode = codeOf(readFileSync(path.join(ROOT, core), "utf8"));
    const entryCode = codeOf(readFileSync(path.join(ROOT, entry), "utf8"));
    const count = (code: string, needle: string): number => code.split(needle).length - 1;
    // 核: 定義が 1 つずつ。`knownCoreFrameOf` を呼ぶのは組を受ける入口だけ。本番の入口は本番の組だけを渡す。
    expect(count(coreCode, "createEvmFacilitatorWithCoreFrame(")).toBe(1);
    expect(count(coreCode, "knownCoreFrameOf(")).toBe(2);
    expect(coreCode).toContain("const known = knownCoreFrameOf(coreFrame);");
    expect(coreCode).toMatch(/export function createEvmFacilitator\(options: EvmFacilitatorOptions\): EvmFacilitator \{\s*return createEvmFacilitatorOn\(options, PRODUCTION_KNOWN_CORE_FRAME\);\s*\}/);
    expect(count(coreCode, "createEvmFacilitatorOn(")).toBe(3);
    // 入口: 組を受ける核の入口を呼ぶのは 1 か所で、本番の組ではない時だけ。組を受ける入口を呼ぶのは listen つきの中継だけ。
    expect(count(entryCode, "createEvmFacilitatorWithCoreFrame(")).toBe(1);
    expect(entryCode).toContain("known.production ? createEvmFacilitator(coreOptions) : createEvmFacilitatorWithCoreFrame(coreOptions, known.frame)");
    expect(count(entryCode, "knownCoreFrameOf(")).toBe(1);
    expect(entryCode).toContain("return createMainnetFacilitatorOn(options, knownCoreFrameOf(coreFrame));");
    expect(count(entryCode, "createMainnetFacilitatorWithCoreFrame(")).toBe(2);
    expect(count(entryCode, "startMainnetFacilitatorWithCoreFrame(")).toBe(1);
    expect(entryCode).toMatch(/export async function createMainnetFacilitatorForTest\(options: MainnetFacilitatorEntryOptions\): Promise<CreatedMainnetFacilitator> \{\s*return createMainnetFacilitatorOn\(options, PRODUCTION_KNOWN_CORE_FRAME\);\s*\}/);
    // 本番の入口の組み立て（P-T13b の 7）は、P-T13c では何も作らない（確かめの後、いつも本番の拒否。組み立てを呼ばない）。
    expect(entryCode).toMatch(/export async function createProductionMainnetFacilitator\(options: ProductionMainnetFacilitatorOptions\): Promise<never> \{[^}]*throw new StartupError\(FACILITATOR_MAINNET_REFUSAL\);\s*\}/);
    expect(count(entryCode, "createMainnetFacilitatorOn(")).toBe(3);
    // 待ち受けの許可を出す口（P-T13b の 8）を取るのは、`tools/`・`src/` の中で mainnet の枠の module の 1 か所だけ（核には定義だけ）。
    const claimers = PRODUCTION_FILES.filter((file) => codeOf(readFileSync(file, "utf8")).includes("claimMainnetListenGrantor(")).map(rel).sort();
    expect(claimers).toEqual([core, entry].sort());
    expect(count(coreCode, "claimMainnetListenGrantor(")).toBe(1);
    expect(count(entryCode, "claimMainnetListenGrantor(")).toBe(1);
    expect(entryCode).toContain("const LISTEN_GRANTOR = claimMainnetListenGrantor();");
    expect(entryCode).not.toMatch(/export[^;\n]*LISTEN_GRANTOR/);
    // 停止中の道具は、束の検査に組を渡さない（いつも本番の組）。
    expect(count(entryCode, "bundlePortOf(shape, known)")).toBe(1);
    expect(count(entryCode, "bundlePortOf(shape);")).toBe(2);
    expect(count(entryCode, "bundlePortOf(")).toBe(4);
  });

  test("84532 の値は核の 1 か所にだけあり、export されない。組の検査は env・引数を読まない", () => {
    const withImplementation = PRODUCTION_FILES.filter((file) => readFileSync(file, "utf8").toLowerCase().includes(TEST_BASE_SEPOLIA_IMPLEMENTATION.toLowerCase())).map(rel);
    expect(withImplementation).toEqual(["tools/evm-facilitator.ts"]);
    const source = readFileSync(path.join(ROOT, "tools/evm-facilitator.ts"), "utf8");
    expect(source.toLowerCase().split(TEST_BASE_SEPOLIA_IMPLEMENTATION.toLowerCase()).length - 1).toBe(1);
    expect(source).toContain("const BASE_SEPOLIA_SHAPE_KNOWN_CORE_FRAME: KnownCoreFrame");
    expect(source).not.toMatch(/export\s+(const|let|var)\s+BASE_SEPOLIA_SHAPE_KNOWN_CORE_FRAME/);
    expect(source).not.toMatch(/export\s*\{[^}]*BASE_SEPOLIA_SHAPE_KNOWN_CORE_FRAME/);
    // 実行時の export: 84532 の組そのもの（か、それを持つ object）は、2 つの module のどの export にも無い。
    const holdsSepoliaFrame = (value: unknown): boolean => {
      if (typeof value !== "object" || value === null) return false;
      const record = value as Record<string, unknown>;
      const frame = (typeof record["frame"] === "object" && record["frame"] !== null ? record["frame"] : record) as Record<string, unknown>;
      return frame["chainId"] === BASE_SEPOLIA_SHAPE_CORE_FRAME.chainId || frame["expectedImplementation"] === BASE_SEPOLIA_SHAPE_CORE_FRAME.expectedImplementation;
    };
    for (const module of [facilitatorModule, mainnetEntryModule] as Array<Record<string, unknown>>) {
      for (const [name, value] of Object.entries(module)) {
        expect(holdsSepoliaFrame(value), name).toBe(false);
        if (Array.isArray(value)) for (const item of value) expect(holdsSepoliaFrame(item), name).toBe(false);
        expect(name).not.toMatch(/SEPOLIA_SHAPE/);
      }
    }
    // 組の定義から枠の検査までの間に、env・引数・process の読み取りは無い。
    const section = codeOf(source.slice(source.indexOf("export interface MainnetCoreFrame"), source.indexOf("/* ──", source.indexOf("function coreFrameOf("))));
    expect(section.length).toBeGreaterThan(1_000);
    expect(section).not.toMatch(/\benv\b|process\.|argv/);
  });
});
