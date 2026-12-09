import assert from "node:assert/strict";
import { test } from "node:test";
import { InfoClient, HyperliquidError, assertAddress, MAINNET_API, TESTNET_API, type FetchLike, type Clock } from "../src/index.js";
import { fixtureFetch, type Call } from "./helpers.js";

const HLP_A = "0x010461C14E146AC35FE42271BDC1134EE31C703A";

test("every typed method sends the right body to /info and returns the fixture", async () => {
  const calls: Call[] = [];
  const c = new InfoClient({ fetch: fixtureFetch(calls) });
  assert.equal(c.url, `${MAINNET_API}/info`);

  const meta = await c.meta();
  assert.equal(meta.universe[0]?.name, "BTC");
  const [m2, ctxs] = await c.metaAndAssetCtxs();
  assert.equal(m2.universe.length, ctxs.length);
  const mids = await c.allMids();
  assert.ok(Number(mids.BTC) > 0);
  const book = await c.l2Book("BTC", { nSigFigs: 5 });
  assert.equal(book.coin, "BTC");
  const trades = await c.recentTrades("BTC");
  assert.equal(trades.length, 10);
  const funding = await c.fundingHistory("BTC", 1_796_000_000_000);
  assert.equal(funding.length, 6);
  await c.fundingHistory("BTC", 1, 2);
  const st = await c.clearinghouseState(HLP_A);
  assert.equal(st.assetPositions.length, 3);
  const oo = await c.openOrders(HLP_A);
  assert.equal(oo.length, 6);
  const fills = await c.userFills(HLP_A);
  assert.equal(fills.length, 8);
  await c.userFills(HLP_A, true);
  await c.meta("xyz");
  await c.allMids("xyz");
  await c.clearinghouseState(HLP_A, "xyz");

  assert.deepEqual(
    calls.map((x) => x.body),
    [
      { type: "meta" },
      { type: "metaAndAssetCtxs" },
      { type: "allMids" },
      { type: "l2Book", coin: "BTC", nSigFigs: 5 },
      { type: "recentTrades", coin: "BTC" },
      { type: "fundingHistory", coin: "BTC", startTime: 1_796_000_000_000 },
      { type: "fundingHistory", coin: "BTC", startTime: 1, endTime: 2 },
      { type: "clearinghouseState", user: HLP_A.toLowerCase() },
      { type: "openOrders", user: HLP_A.toLowerCase() },
      { type: "userFills", user: HLP_A.toLowerCase() },
      { type: "userFills", user: HLP_A.toLowerCase(), aggregateByTime: true },
      { type: "meta", dex: "xyz" },
      { type: "allMids", dex: "xyz" },
      { type: "clearinghouseState", user: HLP_A.toLowerCase(), dex: "xyz" },
    ],
  );
  for (const x of calls) {
    assert.equal(x.url, "https://api.hyperliquid.xyz/info");
    assert.equal(x.headers["Content-Type"], "application/json");
    assert.ok(x.signal, "requests carry an abort signal by default");
  }
});

test("base URL: trailing slashes trimmed, testnet constant", () => {
  assert.equal(new InfoClient({ fetch: fixtureFetch(), baseUrl: TESTNET_API + "//" }).url, `${TESTNET_API}/info`);
});

test("addresses are validated before any request", async () => {
  const calls: Call[] = [];
  const c = new InfoClient({ fetch: fixtureFetch(calls) });
  assert.throws(() => assertAddress("0x123"), TypeError);
  assert.throws(() => c.openOrders("not-an-address"), TypeError);
  assert.equal(calls.length, 0);
});

test("HTTP errors become HyperliquidError with status and body", async () => {
  const f: FetchLike = async () => ({ ok: false, status: 429, statusText: "Too Many Requests", json: async () => null, text: async () => "slow down" });
  const err = await new InfoClient({ fetch: f }).allMids().catch((e: unknown) => e);
  assert.ok(err instanceof HyperliquidError);
  assert.equal(err.status, 429);
  assert.equal(err.body, "slow down");
  assert.match(err.message, /allMids: HTTP 429 Too Many Requests/);

  const noText: FetchLike = async () => ({ ok: false, status: 500, json: async () => null });
  const e2 = await new InfoClient({ fetch: noText }).meta().catch((e: unknown) => e);
  assert.ok(e2 instanceof HyperliquidError);
  assert.equal(e2.message, "meta: HTTP 500");
  assert.equal(e2.body, "");

  const badText: FetchLike = async () => ({ ok: false, status: 502, json: async () => null, text: async () => { throw new Error("x"); } });
  const e3 = await new InfoClient({ fetch: badText }).meta().catch((e: unknown) => e);
  assert.equal((e3 as HyperliquidError).body, "");
});

test("network errors and timeouts", async () => {
  const net: FetchLike = async () => {
    throw new Error("ECONNRESET");
  };
  const e1 = await new InfoClient({ fetch: net }).meta().catch((e: unknown) => e);
  assert.ok(e1 instanceof HyperliquidError);
  assert.equal(e1.message, "meta: ECONNRESET");

  const hang: FetchLike = (_url, init) =>
    new Promise((_res, rej) => init.signal?.addEventListener("abort", () => rej(new Error("aborted"))));
  const e2 = await new InfoClient({ fetch: hang, timeoutMs: 20 }).meta().catch((e: unknown) => e);
  assert.match((e2 as Error).message, /meta: timed out after 20 ms/);

  // timeoutMs 0: no signal is attached
  const calls: Call[] = [];
  await new InfoClient({ fetch: fixtureFetch(calls), timeoutMs: 0 }).meta();
  assert.equal(calls[0]?.signal, undefined);
});

test("no fetch available → clear error", () => {
  const saved = globalThis.fetch;
  try {
    (globalThis as { fetch?: unknown }).fetch = undefined;
    assert.throws(() => new InfoClient(), /no fetch available/);
  } finally {
    globalThis.fetch = saved;
  }
  assert.ok(new InfoClient()); // global fetch is used when present
});

test("default fetch is called with globalThis as this (browsers throw Illegal invocation otherwise)", async () => {
  const saved = globalThis.fetch;
  try {
    (globalThis as { fetch?: unknown }).fetch = function (this: unknown) {
      if (this !== globalThis) throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      return Promise.resolve(new Response(JSON.stringify({ BTC: "1" }), { status: 200 }));
    };
    assert.deepEqual(await new InfoClient().allMids(), { BTC: "1" });
  } finally {
    globalThis.fetch = saved;
  }
});

test("throttle spaces requests by minIntervalMs", async () => {
  let t = 1000;
  const slept: number[] = [];
  const clock: Clock = { now: () => t, sleep: async (ms) => { slept.push(ms); t += ms; } };
  const sentAt: number[] = [];
  const f: FetchLike = async (_u, init) => {
    sentAt.push(t);
    return fixtureFetch()(_u, init);
  };
  const c = new InfoClient({ fetch: f, minIntervalMs: 250, clock, timeoutMs: 0 });
  await Promise.all([c.meta(), c.allMids(), c.l2Book("BTC")]);
  assert.deepEqual(sentAt, [1000, 1250, 1500]);
  assert.deepEqual(slept, [250, 250]);
  t += 10_000; // long idle: no wait
  await c.meta();
  assert.equal(slept.length, 2);
});
