import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { HlSocket, backoffDelay, canonical, channelOf, defaultMatcher, MAINNET_WS, type SocketState } from "../src/index.js";
import { FakeTimers, FakeWs } from "./helpers.js";

beforeEach(() => FakeWs.reset());

function make(extra: ConstructorParameters<typeof HlSocket>[0] = {}) {
  const timers = new FakeTimers();
  const sock = new HlSocket({ WebSocket: FakeWs, timers, random: () => 0.5, ...extra });
  const states: SocketState[] = [];
  sock.on("state", (s) => states.push(s));
  return { timers, sock, states };
}

test("backoffDelay: exponential, capped, jittered", () => {
  const o = { initialMs: 100, maxMs: 1000, factor: 2, jitter: 0.5 };
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((a) => backoffDelay(a, o, () => 1)), [100, 200, 400, 800, 1000, 1000]);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((a) => backoffDelay(a, o, () => 0)), [50, 100, 200, 400, 500, 500]);
  assert.equal(backoffDelay(2, { ...o, jitter: 0 }, () => 0.123), 400);
  assert.equal(backoffDelay(2, { ...o, jitter: 1 }, () => 0.25), 100);
  assert.equal(backoffDelay(2, { ...o, jitter: 7 }, () => 0), 0, "jitter is clamped to 1");
  assert.equal(backoffDelay(-3, o, () => 1), 100);
  const d0 = backoffDelay(0); // defaults: 500 ms base, half jitter
  assert.ok(d0 >= 250 && d0 <= 500);
  for (let i = 0; i < 50; i++) {
    const d = backoffDelay(3, o);
    assert.ok(d >= 400 && d <= 800);
  }
});

test("subscribe connects lazily, sends subscriptions on open, routes by channel and coin", () => {
  const { sock, states } = make();
  assert.equal(sock.state, "idle");
  assert.equal(sock.url, MAINNET_WS);
  const btc: unknown[] = [];
  const eth: unknown[] = [];
  sock.subscribe({ type: "l2Book", coin: "BTC" }, (d) => btc.push(d));
  sock.subscribe({ type: "trades", coin: "ETH" }, (d) => eth.push(d));
  assert.equal(FakeWs.all.length, 1);
  const ws = FakeWs.last();
  assert.equal(sock.state, "connecting");
  assert.deepEqual(ws.sent, [], "nothing is sent before open");
  ws.open();
  assert.deepEqual(ws.sent, [
    { method: "subscribe", subscription: { type: "l2Book", coin: "BTC" } },
    { method: "subscribe", subscription: { type: "trades", coin: "ETH" } },
  ]);
  ws.push({ channel: "l2Book", data: { coin: "BTC", time: 1, levels: [[], []] } });
  ws.push({ channel: "l2Book", data: { coin: "ETH", time: 1, levels: [[], []] } });
  ws.push({ channel: "trades", data: [{ coin: "ETH", px: "1" }] });
  ws.push({ channel: "trades", data: [{ coin: "BTC", px: "1" }] });
  assert.equal(btc.length, 1);
  assert.equal(eth.length, 1);
  assert.deepEqual(states, ["connecting", "open"]);
  // a subscription added while open goes out immediately
  sock.subscribe({ type: "allMids" }, () => {});
  assert.deepEqual(ws.sent.at(-1), { method: "subscribe", subscription: { type: "allMids" } });
  assert.equal(sock.subscriptionCount, 3);
  sock.connect(); // no-op while open
  assert.equal(FakeWs.all.length, 1);
});

test("shared subscriptions, unsubscribe only when the last handler leaves", () => {
  const { sock } = make();
  const a: unknown[] = [];
  const b: unknown[] = [];
  const offA = sock.subscribe({ type: "trades", coin: "BTC" }, (d) => a.push(d));
  const offB = sock.subscribe({ coin: "BTC", type: "trades" }, (d) => b.push(d));
  const ws = FakeWs.last();
  ws.open();
  assert.equal(ws.sent.length, 1, "one server subscription for both handlers");
  ws.push({ channel: "trades", data: [{ coin: "BTC" }] });
  assert.equal(a.length + b.length, 2);
  offA();
  offA(); // idempotent
  assert.equal(ws.sent.length, 1);
  ws.push({ channel: "trades", data: [{ coin: "BTC" }] });
  assert.deepEqual([a.length, b.length], [1, 2]);
  offB();
  assert.deepEqual(ws.sent.at(-1), { method: "unsubscribe", subscription: { type: "trades", coin: "BTC" } });
  assert.equal(sock.subscriptionCount, 0);
  // unsubscribing while closed sends nothing
  const off = sock.subscribe({ type: "bbo", coin: "BTC" }, () => {});
  sock.close();
  const n = ws.sent.length;
  off();
  assert.equal(ws.sent.length, n);
});

test("reconnect with exponential backoff, then resubscribe everything", () => {
  const { sock, timers } = make({ backoff: { initialMs: 1000, maxMs: 8000, factor: 2, jitter: 0.5 } });
  const events: string[] = [];
  sock.on("reconnecting", ({ attempt, delayMs }) => events.push(`retry ${attempt} in ${delayMs}`));
  sock.on("open", ({ reconnect, subscriptions }) => events.push(`open ${reconnect} ${subscriptions}`));
  sock.on("close", ({ code, willReconnect }) => events.push(`close ${code} ${willReconnect}`));
  sock.subscribe({ type: "l2Book", coin: "BTC" }, () => {});
  sock.subscribe({ type: "userFills", user: "0x010461C14E146AC35FE42271BDC1134EE31C703A" }, () => {});
  FakeWs.last().open();

  // three failures in a row: 750, 1500, 3000 ms with random 0.5 and jitter 0.5
  FakeWs.last().drop();
  assert.deepEqual(timers.pending.filter((x) => x === 750), [750]);
  timers.advance(749);
  assert.equal(FakeWs.all.length, 1, "no reconnect before the delay");
  timers.advance(1);
  assert.equal(FakeWs.all.length, 2);
  FakeWs.last().drop();
  timers.advance(1500);
  assert.equal(FakeWs.all.length, 3);
  FakeWs.last().drop();
  timers.advance(2999);
  assert.equal(FakeWs.all.length, 3);
  timers.advance(1);
  const ws = FakeWs.last();
  ws.open();
  assert.deepEqual(
    ws.sent.map((m) => (m.subscription as { type: string }).type),
    ["l2Book", "userFills"],
    "every subscription is sent again on the new socket",
  );
  // success resets the attempt counter
  ws.drop();
  assert.ok(timers.pending.includes(750));
  assert.deepEqual(events, [
    "open false 2",
    "close 1006 true",
    "retry 1 in 750",
    "close 1006 true",
    "retry 2 in 1500",
    "close 1006 true",
    "retry 3 in 3000",
    "open true 2",
    "close 1006 true",
    "retry 1 in 750",
  ]);
});

test("backoff is capped at maxMs", () => {
  const { sock, timers } = make({ backoff: { initialMs: 1000, maxMs: 4000, factor: 2, jitter: 0 } });
  const delays: number[] = [];
  sock.on("reconnecting", ({ delayMs }) => delays.push(delayMs));
  sock.connect();
  for (let i = 0; i < 6; i++) {
    FakeWs.last().drop();
    timers.advance(10_000);
  }
  assert.deepEqual(delays, [1000, 2000, 4000, 4000, 4000, 4000]);
});

test("gives up after maxReconnects", () => {
  const { sock, timers, states } = make({ maxReconnects: 2, backoff: { initialMs: 10, jitter: 0 } });
  let gave = -1;
  sock.on("giveup", ({ attempts }) => (gave = attempts));
  sock.connect();
  FakeWs.last().drop();
  timers.advance(10);
  FakeWs.last().drop();
  timers.advance(20);
  FakeWs.last().drop();
  assert.equal(gave, 2);
  assert.equal(sock.state, "closed");
  assert.equal(states.at(-1), "closed");
  timers.advance(100_000);
  assert.equal(FakeWs.all.length, 3);
});

test("a throwing constructor counts as a failed attempt", () => {
  const { sock, timers } = make({ backoff: { initialMs: 100, jitter: 0 } });
  const errors: unknown[] = [];
  sock.on("error", (e) => errors.push(e));
  FakeWs.failNext = 2;
  sock.connect();
  assert.equal(errors.length, 1);
  assert.equal(sock.state, "reconnecting");
  timers.advance(100);
  assert.equal(errors.length, 2);
  timers.advance(200);
  assert.equal(FakeWs.all.length, 1);
  FakeWs.last().open();
  assert.equal(sock.state, "open");
});

test("ping keepalive, pong is swallowed, a silent socket is dropped and replaced", () => {
  const { sock, timers } = make({ pingIntervalMs: 10_000, staleMs: 25_000, backoff: { initialMs: 500, jitter: 0 } });
  const stale: number[] = [];
  const msgs: unknown[] = [];
  sock.on("stale", ({ silentMs }) => stale.push(silentMs));
  sock.on("message", (m) => msgs.push(m));
  sock.subscribe({ type: "trades", coin: "BTC" }, () => {});
  const ws = FakeWs.last();
  ws.open();
  timers.advance(10_000);
  assert.deepEqual(ws.sent.at(-1), { method: "ping" });
  ws.push({ channel: "pong" });
  assert.equal(msgs.length, 0, "pong is not a data message");
  timers.advance(10_000);
  assert.deepEqual(ws.sent.at(-1), { method: "ping" });
  // now the server goes silent: at 30 s since the pong we are past 25 s → stale
  timers.advance(10_000);
  assert.equal(stale.length, 0);
  timers.advance(10_000);
  assert.deepEqual(stale, [30_000]);
  assert.deepEqual(ws.closedWith, { code: 4000, reason: "stale" });
  ws.push({ channel: "trades", data: [{ coin: "BTC" }] });
  assert.equal(msgs.length, 0, "the dropped socket's handlers are detached");
  timers.advance(500);
  assert.equal(FakeWs.all.length, 2);
  FakeWs.last().open();
  assert.deepEqual(FakeWs.last().sent, [{ method: "subscribe", subscription: { type: "trades", coin: "BTC" } }]);
});

test("stale close that throws is tolerated", () => {
  const { sock, timers } = make({ pingIntervalMs: 1000, staleMs: 1000 });
  sock.connect();
  const ws = FakeWs.last();
  ws.open();
  ws.close = () => {
    throw new Error("already gone");
  };
  timers.advance(1000);
  assert.equal(sock.state, "reconnecting");
});

test("close() stops for good; connect() later resubscribes", () => {
  const { sock, timers, states } = make();
  const closes: unknown[] = [];
  sock.on("close", (c) => closes.push(c));
  sock.subscribe({ type: "allMids" }, () => {});
  const ws = FakeWs.last();
  ws.open();
  sock.close();
  assert.deepEqual(ws.closedWith, { code: 1000, reason: "client close" });
  assert.deepEqual(closes, [{ code: 1000, reason: "client close", willReconnect: false }]);
  timers.advance(60_000);
  assert.equal(FakeWs.all.length, 1);
  assert.equal(states.at(-1), "closed");
  sock.close(); // twice is fine, no extra event
  assert.equal(closes.length, 1);
  sock.connect();
  assert.equal(sock.state, "reconnecting");
  FakeWs.last().open();
  assert.deepEqual(FakeWs.last().sent, [{ method: "subscribe", subscription: { type: "allMids" } }]);
});

test("close() while waiting to reconnect cancels the retry; close on a throwing socket", () => {
  const { sock, timers } = make();
  sock.connect();
  FakeWs.last().drop();
  assert.equal(sock.state, "reconnecting");
  sock.close();
  timers.advance(60_000);
  assert.equal(FakeWs.all.length, 1);
  // explicit connect() during a backoff wait skips the wait
  const b = make();
  b.sock.connect();
  FakeWs.last().drop();
  b.sock.connect();
  assert.equal(FakeWs.all.length, 3);
  b.sock.connect(); // already connecting
  assert.equal(FakeWs.all.length, 3);
  const ws = FakeWs.last();
  ws.open();
  ws.close = () => {
    throw new Error("x");
  };
  b.sock.close();
  assert.equal(b.sock.state, "closed");
});

test("acks, server errors, bad JSON, socket errors, send failures and throwing handlers", () => {
  const { sock } = make();
  const acks: unknown[] = [];
  const errors: unknown[] = [];
  const lerr: unknown[] = [];
  sock.on("ack", (a) => acks.push(a));
  sock.on("error", (e) => errors.push(e));
  sock.on("listenererror", (e) => lerr.push(e));
  const got: unknown[] = [];
  sock.subscribe({ type: "trades", coin: "BTC" }, () => {
    throw new Error("handler bug");
  });
  sock.subscribe({ type: "trades", coin: "BTC" }, (d) => got.push(d));
  const ws = FakeWs.last();
  ws.open();
  ws.push({ channel: "subscriptionResponse", data: { method: "subscribe" } });
  ws.push({ channel: "error", data: "Invalid subscription" });
  ws.push("{not json");
  ws.push({ nochannel: true });
  ws.push("null");
  ws.error("socket error");
  ws.push({ channel: "trades", data: [{ coin: "BTC" }] });
  assert.equal(acks.length, 1);
  assert.deepEqual(errors.slice(0, 1), ["Invalid subscription"]);
  assert.match(String((errors[1] as Error).message), /unparsable/);
  assert.equal(errors[2], "socket error");
  assert.equal(got.length, 1, "the second handler still runs");
  assert.equal(lerr.length, 1);
  ws.throwOnSend = true;
  sock.subscribe({ type: "allMids" }, () => {});
  assert.match(String((errors.at(-1) as Error).message), /send failed/);
  // non-string payloads are stringified first
  ws.onmessage?.({ data: { toString: () => JSON.stringify({ channel: "trades", data: [{ coin: "BTC" }] }) } });
  assert.equal(got.length, 2);
  // a throwing listener on an event goes to listenererror
  sock.on("ack", () => {
    throw new Error("ack listener");
  });
  ws.push({ channel: "subscriptionResponse", data: {} });
  assert.equal(lerr.length, 3, "handler bug twice, then the ack listener");
  // a throwing listenererror listener propagates instead of looping
  sock.on("listenererror", () => {
    throw new Error("loop");
  });
  assert.throws(() => ws.push({ channel: "subscriptionResponse", data: {} }), /loop/);
});

test("events from an old socket are ignored after it was replaced", () => {
  const { sock, timers } = make({ backoff: { initialMs: 10, jitter: 0 } });
  const opens: unknown[] = [];
  const errors: unknown[] = [];
  sock.on("open", (o) => opens.push(o));
  sock.on("error", (e) => errors.push(e));
  sock.connect();
  const old = FakeWs.last();
  const h = { onopen: old.onopen, onmessage: old.onmessage, onerror: old.onerror, onclose: old.onclose };
  old.drop();
  timers.advance(10);
  FakeWs.last().open();
  h.onopen?.({});
  h.onmessage?.({ data: "{}" });
  h.onerror?.("late");
  h.onclose?.({});
  assert.equal(opens.length, 1);
  assert.equal(errors.length, 0);
  assert.equal(sock.state, "open");
});

test("default matcher: candles, users, userEvents channel, custom matcher", () => {
  assert.equal(channelOf({ type: "userEvents" }), "user");
  assert.equal(channelOf({ type: "trades" }), "trades");
  const candle = defaultMatcher({ type: "candle", coin: "BTC", interval: "1m" });
  assert.equal(candle({ channel: "candle", data: { s: "BTC", i: "1m" } }), true);
  assert.equal(candle({ channel: "candle", data: { s: "BTC", i: "5m" } }), false);
  assert.equal(candle({ channel: "candle", data: { s: "ETH", i: "1m" } }), false);
  assert.equal(candle({ channel: "candle", data: null }), true);
  const fills = defaultMatcher({ type: "userFills", user: "0xABC" });
  assert.equal(fills({ channel: "userFills", data: { user: "0xabc", fills: [] } }), true);
  assert.equal(fills({ channel: "userFills", data: { user: "0xdef", fills: [] } }), false);
  assert.equal(fills({ channel: "userFills", data: { fills: [] } }), true);
  assert.equal(fills({ channel: "trades", data: [] }), false);
  const trades = defaultMatcher({ type: "trades", coin: "BTC" });
  assert.equal(trades({ channel: "trades", data: [] }), true, "empty batch carries no coin");
  assert.equal(trades({ channel: "trades", data: 5 }), true);
  const user = defaultMatcher({ type: "userEvents", user: "0xabc" });
  assert.equal(user({ channel: "user", data: { fills: [] } }), true);

  const { sock } = make();
  const got: unknown[] = [];
  sock.subscribe({ type: "webData2", user: "0xabc" }, (d) => got.push(d), (m) => m.channel === "webData2");
  const ws = FakeWs.last();
  ws.open();
  ws.push({ channel: "webData2", data: { anything: 1 } });
  assert.equal(got.length, 1);
});

test("canonical keys ignore key order, undefined fields and address case", () => {
  assert.equal(canonical({ type: "l2Book", coin: "BTC" }), canonical({ coin: "BTC", type: "l2Book", nSigFigs: undefined }));
  assert.equal(canonical({ type: "userFills", user: "0xABC" }), canonical({ type: "userFills", user: "0xabc" }));
  assert.notEqual(canonical({ type: "l2Book", coin: "BTC" }), canonical({ type: "l2Book", coin: "ETH" }));
});

test("no WebSocket available → clear error; global WebSocket is used otherwise", () => {
  const g = globalThis as { WebSocket?: unknown };
  const saved = g.WebSocket;
  try {
    g.WebSocket = undefined;
    assert.throws(() => new HlSocket(), /no WebSocket available/);
    g.WebSocket = FakeWs;
    const s = new HlSocket({ url: "wss://example.test/ws" });
    s.connect();
    assert.equal(FakeWs.last().url, "wss://example.test/ws");
    s.close();
  } finally {
    g.WebSocket = saved;
  }
});

test("on() returns an unsubscribe for socket events", () => {
  const { sock } = make();
  const seen: SocketState[] = [];
  const off = sock.on("state", (s) => seen.push(s));
  sock.connect();
  off();
  FakeWs.last().open();
  assert.deepEqual(seen, ["connecting"]);
});
