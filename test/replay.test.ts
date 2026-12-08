import assert from "node:assert/strict";
import { test } from "node:test";
import { HlSocket, Throttle, framesFromMessages, replaySocket, type Frame, type L2Book, type Trade } from "../src/index.js";
import { FakeTimers, fixture } from "./helpers.js";

const book = fixture<L2Book>("l2Book");
const trades = fixture<Trade[]>("recentTrades");

const frames: Frame[] = [
  { t: 0, channel: "l2Book", data: book },
  { t: 100, channel: "trades", data: trades.slice(0, 2) },
  { t: 300, channel: "l2Book", data: { ...book, time: book.time + 300 } },
  { t: 300, channel: "candle", data: { s: "BTC", i: "1m" } },
];

test("a recording plays through HlSocket like a live connection", () => {
  const timers = new FakeTimers();
  const sock = new HlSocket({ WebSocket: replaySocket(frames, { timers, loop: false }), timers, pingIntervalMs: 50 });
  const seen: string[] = [];
  const acks: unknown[] = [];
  sock.on("ack", (a) => acks.push(a));
  sock.subscribe<L2Book>({ type: "l2Book", coin: "BTC" }, (d) => seen.push(`book@${timers.t}:${d.time - book.time}`));
  const off = sock.subscribe<Trade[]>({ type: "trades", coin: "BTC" }, (d) => seen.push(`trades@${timers.t}:${d.length}`));
  timers.advance(0);
  assert.equal(sock.state, "open");
  assert.equal(acks.length, 2);
  timers.advance(100);
  off(); // unsubscribed channels are no longer delivered
  timers.advance(1000);
  assert.deepEqual(seen, ["book@0:0", "trades@100:2", "book@300:300"]);
  assert.equal(sock.state, "open", "pings are answered with pong, so the replay is never stale");
  sock.close();
  assert.equal(sock.state, "closed");
});

test("speed, loop with a 1 s gap, and close", () => {
  const timers = new FakeTimers();
  const Ctor = replaySocket(frames.slice(0, 3), { timers, speed: 2, openDelayMs: 10 });
  const ws = new Ctor("replay://");
  const got: [number, string][] = [];
  ws.onmessage = (ev) => got.push([timers.t, (JSON.parse(String(ev.data)) as { channel: string }).channel]);
  assert.throws(() => ws.send("{}"), /not open/);
  timers.advance(10);
  ws.send(JSON.stringify({ method: "subscribe", subscription: { type: "l2Book", coin: "BTC" } }));
  ws.send(JSON.stringify({ method: "subscribe", subscription: { type: "trades", coin: "BTC" } }));
  ws.send(JSON.stringify({ method: "ping" }));
  ws.send(JSON.stringify({ method: "other" }));
  timers.advance(1000);
  // The frame at t=0 went out on open, before we subscribed, so it is skipped on the first lap.
  // Then 50 and 150 ms (half speed); lap two starts after a 1 s gap, halved: 150 + 500 = 650.
  const times = got.filter(([, c]) => c === "l2Book" || c === "trades").map(([t]) => t - 10);
  assert.deepEqual(times.slice(0, 5), [50, 150, 650, 700, 800]);
  let closed: unknown = null;
  ws.onclose = (e) => (closed = e);
  ws.close();
  ws.close();
  assert.deepEqual(closed, { code: 1000, reason: "" });
  const n = got.length;
  timers.advance(5000);
  assert.equal(got.length, n);
  // unsubscribe works on the raw socket too
  const ws2 = new Ctor("replay://");
  timers.advance(10);
  ws2.send(JSON.stringify({ method: "subscribe", subscription: { type: "trades", coin: "BTC" } }));
  ws2.send(JSON.stringify({ method: "unsubscribe", subscription: { type: "trades", coin: "BTC" } }));
  const g2: unknown[] = [];
  ws2.onmessage = (e) => g2.push(e);
  timers.advance(1000);
  assert.equal(g2.length, 0);
  ws2.close(4001, "bye");
});

test("empty recordings and bad speed", () => {
  const timers = new FakeTimers();
  const ws = new (replaySocket([], { timers }))("x");
  timers.advance(100);
  assert.equal(ws.readyState, 1);
  assert.throws(() => replaySocket([], { speed: 0 }), /speed/);
  const real = new (replaySocket([]))("x"); // default timers
  real.close();
});

test("framesFromMessages uses data.time / last trade time, relative and monotonic", () => {
  const fs = framesFromMessages([
    { channel: "l2Book", data: { time: 1000 } },
    { channel: "trades", data: [{ time: 1200 }, { time: 1250 }] },
    { channel: "l2Book", data: { time: 1100 } }, // out of order → clamped
    { channel: "pong", data: null },
    { channel: "trades", data: [] },
  ]);
  assert.deepEqual(
    fs.map((f) => f.t),
    [0, 250, 250, 250, 250],
  );
  assert.deepEqual(framesFromMessages([]), []);
});

test("Throttle with the real clock and argument checks", async () => {
  assert.throws(() => new Throttle(-1), RangeError);
  const t = new Throttle(5);
  const start = Date.now();
  await t.wait();
  await t.wait();
  assert.ok(Date.now() - start >= 4);
});
