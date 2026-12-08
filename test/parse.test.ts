import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bookImbalance,
  num,
  parseAccount,
  parseBook,
  parseFills,
  parseFunding,
  parseMarkets,
  parseMids,
  parseOrders,
  parseTrade,
  parseTrades,
  req,
  summarizeFills,
  type AllMids,
  type ClearinghouseState,
  type Fill,
  type FundingRow,
  type L2Book,
  type MetaAndAssetCtxs,
  type OpenOrder,
  type Trade,
} from "../src/index.js";
import { fixture } from "./helpers.js";

const near = (a: number | null, b: number, eps = 1e-9) => assert.ok(a !== null && Math.abs(a - b) < eps, `${a} != ${b}`);

test("num / req", () => {
  assert.equal(num("47613.0"), 47613);
  assert.equal(num("-0.0003358311"), -0.0003358311);
  assert.equal(num(5), 5);
  assert.equal(num(null), null);
  assert.equal(num(undefined), null);
  assert.equal(num(""), null);
  assert.throws(() => num("abc"), /not a number: abc/);
  assert.throws(() => num(Infinity), TypeError);
  assert.equal(req("1.5"), 1.5);
  assert.throws(() => req(null, "price"), /missing price/);
  assert.throws(() => req(undefined), /missing value/);
});

test("book from a recorded BTC snapshot", () => {
  const raw = fixture<L2Book>("l2Book");
  const b = parseBook(raw);
  assert.equal(b.coin, "BTC");
  assert.equal(b.bids.length, 5);
  assert.equal(b.asks.length, 5);
  assert.equal(b.bestBid, Number(raw.levels[0][0]!.px));
  assert.equal(b.bestAsk, Number(raw.levels[1][0]!.px));
  assert.ok(b.bestAsk! > b.bestBid!, "book is not crossed");
  near(b.mid, (b.bestBid! + b.bestAsk!) / 2);
  near(b.spread, b.bestAsk! - b.bestBid!);
  near(b.spreadBps, (b.spread! / b.mid!) * 1e4);
  // bids descend, asks ascend, cumulative size grows
  for (let i = 1; i < 5; i++) {
    assert.ok(b.bids[i]!.px < b.bids[i - 1]!.px);
    assert.ok(b.asks[i]!.px > b.asks[i - 1]!.px);
    near(b.bids[i]!.cum, b.bids[i - 1]!.cum + b.bids[i]!.sz);
  }
  const imb = bookImbalance(b)!;
  assert.ok(imb >= -1 && imb <= 1);
  const bidSum = b.bids.reduce((s, l) => s + l.sz, 0);
  const askSum = b.asks.reduce((s, l) => s + l.sz, 0);
  near(imb, (bidSum - askSum) / (bidSum + askSum));
  near(bookImbalance(b, 1), (b.bids[0]!.sz - b.asks[0]!.sz) / (b.bids[0]!.sz + b.asks[0]!.sz));
});

test("one-sided and empty books", () => {
  const empty = parseBook({ coin: "X", time: 1, levels: [[], []] });
  assert.equal(empty.mid, null);
  assert.equal(empty.spread, null);
  assert.equal(empty.spreadBps, null);
  assert.equal(bookImbalance(empty), null);
  const oneSide = parseBook({ coin: "X", time: 1, levels: [[{ px: "10", sz: "2", n: 1 }], []] });
  assert.equal(oneSide.bestBid, 10);
  assert.equal(oneSide.bestAsk, null);
  assert.equal(oneSide.mid, null);
  assert.equal(bookImbalance(oneSide), 1);
  assert.throws(() => parseBook({ coin: "X", time: 1, levels: [[{ px: "", sz: "1", n: 1 }], []] }), /missing price/);
});

test("trades: aggressor side, notional", () => {
  const raw = fixture<Trade[]>("recentTrades");
  const ts = parseTrades(raw);
  assert.equal(ts.length, 10);
  for (const [i, t] of ts.entries()) {
    assert.equal(t.side, raw[i]!.side === "B" ? "buy" : "sell");
    near(t.notional, t.px * t.sz, 1e-6);
    assert.equal(t.tid, raw[i]!.tid);
  }
  assert.equal(parseTrade({ coin: "ETH", side: "A", px: "2", sz: "3", time: 1, hash: "0x", tid: 9 }).side, "sell");
});

test("funding rows and APR", () => {
  const rows = parseFunding(fixture<FundingRow[]>("fundingHistory"));
  assert.equal(rows.length, 6);
  near(rows[0]!.rate, 0.0000125);
  near(rows[0]!.apr, 0.0000125 * 24 * 365);
  assert.ok(rows.every((r, i) => i === 0 || r.time > rows[i - 1]!.time));
});

test("mids include perps and spot ids", () => {
  const m = parseMids(fixture<AllMids>("allMids"));
  assert.ok(m.get("BTC")! > 1000);
  assert.ok(m.has("@107"));
});

test("markets join universe and contexts by index", () => {
  const raw = fixture<MetaAndAssetCtxs>("metaAndAssetCtxs");
  const ms = parseMarkets(raw);
  assert.equal(ms.length, raw[0].universe.length);
  const btc = ms.find((m) => m.name === "BTC")!;
  assert.equal(btc.index, 0);
  near(btc.openInterestUsd, btc.openInterest * btc.markPx, 1e-3);
  near(btc.change24h, btc.markPx / btc.prevDayPx - 1);
  assert.equal(btc.delisted, false);
  assert.equal(ms.find((m) => m.name === "MATIC")?.delisted, true);
  // missing mid and zero prev-day price
  const ctx = { ...raw[1][0]!, midPx: null, prevDayPx: "0" };
  const odd = parseMarkets([{ universe: [raw[0].universe[0]!] }, [ctx]]);
  assert.equal(odd[0]!.midPx, null);
  assert.equal(odd[0]!.change24h, null);
  assert.throws(() => parseMarkets([{ universe: raw[0].universe }, []]), /contexts/);
});

test("account: HLP sub-vault positions, long and short", () => {
  const a = parseAccount(fixture<ClearinghouseState>("clearinghouseState"));
  assert.ok(a.accountValue > 0);
  assert.equal(a.positions.length, 3);
  const btc = a.positions.find((p) => p.coin === "BTC")!;
  assert.equal(btc.side, "long");
  assert.equal(btc.liquidationPx, null);
  const short = a.positions.find((p) => p.side === "short")!;
  assert.ok(short.size > 0);
  assert.ok(short.liquidationPx !== null);
  assert.ok(["cross", "isolated"].includes(short.leverageType));
});

test("open orders: side and filled fraction", () => {
  const raw = fixture<OpenOrder[]>("openOrders");
  const os = parseOrders(raw);
  assert.equal(os.length, raw.length);
  assert.equal(os[0]!.side, raw[0]!.side === "B" ? "buy" : "sell");
  for (const o of os) assert.ok(o.filled >= 0 && o.filled <= 1);
  const partial = parseOrders([{ coin: "X", side: "B", limitPx: "1", sz: "25", origSz: "100", oid: 1, timestamp: 2 }]);
  near(partial[0]!.filled, 0.75);
  assert.equal(parseOrders([{ coin: "X", side: "A", limitPx: "1", sz: "0", origSz: "0", oid: 1, timestamp: 2 }])[0]!.filled, 0);
});

test("fills and per-coin summary", () => {
  const raw = fixture<Fill[]>("userFills");
  const fs = parseFills(raw);
  assert.equal(fs.length, 8);
  assert.equal(fs[0]!.taker, raw[0]!.crossed);
  const s = summarizeFills(fs);
  let n = 0;
  for (const [coin, v] of s) {
    const mine = fs.filter((f) => f.coin === coin);
    assert.equal(v.fills, mine.length);
    near(v.volume, mine.reduce((x, f) => x + f.notional, 0), 1e-6);
    near(v.fees, mine.reduce((x, f) => x + f.fee, 0), 1e-9);
    near(v.closedPnl, mine.reduce((x, f) => x + f.closedPnl, 0), 1e-9);
    n += v.fills;
  }
  assert.equal(n, 8);
  assert.equal(parseFills([{ ...raw[0]!, side: "A" }])[0]!.side, "sell");
  assert.equal(parseFills([{ ...raw[0]!, side: "B" }])[0]!.side, "buy");
});
