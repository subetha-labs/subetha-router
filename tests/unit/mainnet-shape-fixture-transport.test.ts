/**
 * 回復だけの状態の試験（タスク P-T11）の fixture の transport は、試験が立てた合成の chain（loopback の http）だけに届く。
 * - URL は `http://127.0.0.1:<port>` ちょうど（path・query・認証・別の host・https は、fetch の前に断る）
 * - redirect は辿らない（3xx は失敗。行き先には 1 回も届かない）
 * - Router の子と facilitator の偽物のプロセスは、合わない URL では何も読まずに 2 で終わる
 */
import http from "node:http";
import { describe, expect, test, vi } from "vitest";

import { runToExit } from "../fixtures/loopback.js";
import { MAINNET_SHAPE_TEST_ENV, SYNTHETIC_CHAIN_URL_REFUSAL, syntheticChainTransportOf } from "../fixtures/mainnet-shape-host.js";

const REFUSED = [
  "https://mainnet.base.org",
  "https://base-sepolia.example/v1/key",
  "http://localhost:8545",
  "http://10.0.0.1:8545",
  "http://[::1]:8545",
  "http://127.0.0.1",
  "http://127.0.0.1:8545/v1/key",
  "http://127.0.0.1:8545/?key=x",
  "http://user:pass@127.0.0.1:8545",
  "https://127.0.0.1:8545",
  "not a url",
  "",
];

async function serve(handler: http.RequestListener): Promise<{ readonly port: number; readonly hits: () => number; close(): Promise<void> }> {
  let hits = 0;
  const server = http.createServer((request, response) => {
    hits += 1;
    handler(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as { port: number }).port,
    hits: () => hits,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe("合成の chain の transport", () => {
  test.each(REFUSED)("%s → fetch の前に断る", (url) => {
    const fetchSpy = vi.fn<typeof fetch>();
    expect(() => syntheticChainTransportOf(url, fetchSpy)).toThrow(SYNTHETIC_CHAIN_URL_REFUSAL);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("loopback の合成の chain には届く（本文をそのまま返す）。redirect は辿らずに失敗し、行き先には届かない", async () => {
    const target = await serve((_request, response) => response.end("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":\"0x1\"}"));
    const redirecting = await serve((_request, response) => {
      response.writeHead(307, { location: `http://127.0.0.1:${String(target.port)}/` });
      response.end();
    });
    try {
      const ok = syntheticChainTransportOf(`http://127.0.0.1:${String(target.port)}`);
      expect(await ok.send("{}", AbortSignal.timeout(5_000))).toContain("\"result\":\"0x1\"");
      expect(target.hits()).toBe(1);
      const moved = syntheticChainTransportOf(`http://127.0.0.1:${String(redirecting.port)}`);
      await expect(moved.send("{}", AbortSignal.timeout(5_000))).rejects.toThrow();
      await expect(moved.include("{}")).rejects.toThrow();
      expect(redirecting.hits()).toBe(2);
      expect(target.hits()).toBe(1);
    } finally {
      await target.close();
      await redirecting.close();
    }
  });

  test.each(["tests/fixtures/mainnet-shape-router-process.ts", "tests/fixtures/mainnet-shape-facilitator-process.ts"])("%s: 合わない URL では何もせずに 2 で終わる", async (script) => {
    const run = await runToExit(script, [], { [MAINNET_SHAPE_TEST_ENV.chainUrl]: "https://mainnet.base.org" });
    expect(run.code).toBe(2);
    expect(run.stderr).toBe(`${SYNTHETIC_CHAIN_URL_REFUSAL}\n`);
    expect(run.stdout).toBe("");
  });
});
