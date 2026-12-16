/**
 * 合成の JSON-RPC の stub（`tests/fixtures/chain-rpc.ts`）そのものの試験。読み手の試験が頼る stub の振る舞い
 * （calldata の長さの厳密さ・`requireCanonical` を無視する node・中身に依る block の hash）を、読み手を通さずに確かめる。
 * 本物の RPC にもネットワークにも触れない。
 */
import { encodeAbiParameters, toFunctionSelector } from "viem";
import { describe, expect, it } from "vitest";

import { ChainRpcStub, NONCE, PAYER, STUB_HISTORY_CONTRACT, STUB_IMPLEMENTATION_SLOT, STUB_PROXY, StubChain, encodeHistoryCall, hashOf, transferLog, type StubTx } from "../fixtures/chain-rpc.js";

const SELECTOR_AUTHORIZATION_STATE = toFunctionSelector("authorizationState(address,bytes32)");

async function rpc(stub: ChainRpcStub, method: string, params: unknown[]): Promise<{ result?: unknown; error?: { code: number; message: string } }> {
  const text = await stub.transport().send(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), new AbortController().signal);
  return JSON.parse(text) as { result?: unknown; error?: { code: number; message: string } };
}

const pinned = (hash: string) => ({ blockHash: hash, requireCanonical: true });

function chainOf(length = 10): StubChain {
  const chain = new StubChain();
  chain.mineMany(length);
  return chain;
}

describe("chain-rpc の stub", () => {
  it("authorizationState の calldata は長さがちょうどの時だけ答える", async () => {
    const chain = chainOf();
    const stub = new ChainRpcStub(chain);
    const args = encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [PAYER as `0x${string}`, NONCE as `0x${string}`]).slice(2);
    const exact = `${SELECTOR_AUTHORIZATION_STATE}${args}`;
    expect((await rpc(stub, "eth_call", [{ to: STUB_PROXY, data: exact }, pinned(chain.head().hash)])).result).toMatch(/^0x[0-9a-f]{64}$/);
    for (const data of [`${exact}00`, exact.slice(0, -2)]) {
      expect((await rpc(stub, "eth_call", [{ to: STUB_PROXY, data }, pinned(chain.head().hash)])).error).toMatchObject({ code: 3 });
    }
  });

  it("履歴の contract の calldata は 32 バイトちょうどの時だけ答える", async () => {
    const chain = chainOf();
    const stub = new ChainRpcStub(chain);
    const head = chain.head();
    const exact = encodeHistoryCall(head.number - 1n);
    expect((await rpc(stub, "eth_call", [{ to: STUB_HISTORY_CONTRACT, data: exact }, pinned(head.hash)])).result).toBe(head.parentHash);
    // 同じ数を表す、長すぎる（先頭に 0 を足す）・短すぎる（先頭の 0 を削る）calldata。
    for (const data of [`0x00${exact.slice(2)}`, `0x${exact.slice(4)}`]) {
      expect(BigInt(data)).toBe(head.number - 1n);
      expect((await rpc(stub, "eth_call", [{ to: STUB_HISTORY_CONTRACT, data }, pinned(head.hash)])).error).toMatchObject({ code: 3 });
    }
  });

  it("requireCanonical: 既定の node は正規でない block を断り、無視する node は答える", async () => {
    const chain = chainOf();
    const old = chain.head();
    chain.reorg(old.number, () => ({ salt: "sibling" }));
    expect(chain.isCanonical(old.hash)).toBe(false);
    const stub = new ChainRpcStub(chain);
    const read = () => rpc(stub, "eth_getStorageAt", [STUB_PROXY, STUB_IMPLEMENTATION_SLOT, pinned(old.hash)]);
    expect((await read()).error).toMatchObject({ message: "block not canonical" });
    expect((await rpc(stub, "eth_getStorageAt", [STUB_PROXY, STUB_IMPLEMENTATION_SLOT, { blockHash: old.hash, requireCanonical: false }])).result).toMatch(/^0x[0-9a-f]{64}$/);
    chain.ignoresRequireCanonical = true;
    expect((await read()).result).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it("block の hash は中身に依る: 取引の hash・status・log の発行元・topics・data のどれが違っても別の hash", async () => {
    const base: StubTx = { hash: hashOf("tx:content"), status: "0x1", logs: [transferLog(PAYER, PAYER, 1n)] };
    const variants: StubTx[] = [
      base,
      { ...base, hash: hashOf("tx:content-other") },
      { ...base, status: "0x0" },
      { ...base, logs: [transferLog(PAYER, PAYER, 1n, PAYER)] },
      { ...base, logs: [transferLog(PAYER, STUB_PROXY, 1n)] },
      { ...base, logs: [transferLog(PAYER, PAYER, 2n)] },
    ];
    const parent = chainOf();
    const hashes = variants.map((tx) => {
      const chain = parent.clone();
      return chain.mine({ txs: [tx] }).hash;
    });
    expect(new Set(hashes).size).toBe(variants.length);
    // 同じ中身なら同じ hash（違いは中身からだけ来る）。
    expect(parent.clone().mine({ txs: [base] }).hash).toBe(hashes[0]);
  });
});
