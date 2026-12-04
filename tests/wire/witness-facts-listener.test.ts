/**
 * The facts-only listener wiring (`docs/witness-facts.md` §3): `ROUTER_PRIVATE_FACTS_PORT` starts a second listener on
 * 127.0.0.1 that serves only the facts route; the main listener never serves it. Real `src/main.ts` process, synthetic rails.
 */
import net from "node:net";
import { afterEach, expect, test } from "vitest";

import { startHarness, type Harness } from "../fixtures/router-harness.js";

let harness: Harness | undefined;
afterEach(async () => {
  await harness?.stopAll();
  harness = undefined;
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

test("ROUTER_PRIVATE_FACTS_PORT: a loopback facts-only listener; the main listener does not serve the route", async () => {
  const factsPort = await freePort();
  harness = await startHarness({ env: { ROUTER_PRIVATE_FACTS_PORT: String(factsPort) } });
  const auth = { "x-router-principal": "alice", authorization: `Bearer ${harnessToken()}`, "x-router-owner-key": "k" };
  const factsPath = "/internal/v1/private/purchases/pay-1/facts";
  expect(harness.router.stdout()).toContain(`"factsPort":${factsPort}`);
  // Facts listener: the route is answered (no private purchases in this configuration → not_found), unauthenticated → 401,
  // any other path → 404 even with valid credentials.
  const facts = await fetch(`http://127.0.0.1:${factsPort}${factsPath}`, { headers: auth });
  expect([facts.status, await facts.json()]).toEqual([404, { error: "not_found" }]);
  expect((await fetch(`http://127.0.0.1:${factsPort}${factsPath}`)).status).toBe(401);
  expect((await fetch(`http://127.0.0.1:${factsPort}/v1/routes`, { headers: auth })).status).toBe(404);
  // Main listener: the ordinary API works, the facts route is an unknown path.
  expect((await fetch(`${harness.router.baseUrl}/v1/routes`, { headers: auth })).status).toBe(200);
  expect((await fetch(`${harness.router.baseUrl}${factsPath}`, { headers: auth })).status).toBe(404);
});

test("without ROUTER_PRIVATE_FACTS_PORT there is no second listener", async () => {
  harness = await startHarness();
  expect(harness.router.stdout()).not.toContain("factsPort");
});

function harnessToken(): string {
  const tokens = harness?.routerEnv["ROUTER_PRINCIPAL_TOKENS"] ?? "";
  const alice = tokens.split(",").find((entry) => entry.startsWith("alice:"));
  return alice?.slice("alice:".length) ?? "";
}
