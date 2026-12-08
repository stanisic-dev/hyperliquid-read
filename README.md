# hyperliquid-read

[![CI](https://github.com/stanisic-dev/hyperliquid-read/actions/workflows/ci.yml/badge.svg)](https://github.com/stanisic-dev/hyperliquid-read/actions/workflows/ci.yml)

A small, typed, **read-only** client for Hyperliquid's public API. It covers the calls I actually use: markets and
asset contexts, mid prices, the L2 order book, recent trades, funding history, and for any address its positions,
open orders and fills. On top of that there is a WebSocket helper that reconnects with exponential backoff and
jitter, sends every subscription again after a reconnect, and pings so quiet connections are not dropped. No
dependencies; `fetch`, the WebSocket constructor and the timers are all injectable.

**It cannot trade.** There is no signing code, no private key handling and no call to the `/exchange` endpoint
anywhere in this package. It only talks to `POST /info` and to read-only WebSocket subscriptions.

**Live demo:** https://stanisic-dev.github.io/hyperliquid-read/ — the BTC order book and trade tape, straight from
Hyperliquid in your browser. If the API cannot be reached, it switches to three recorded minutes and says so.

![demo](docs/demo.png)

## Background

Formion is the trading analytics platform I build. A few of its tabs read Hyperliquid: whale positions, the trade
tape with who bought and who sold, funding, the book. Every trade on Hyperliquid carries both addresses, which makes
it one of the few venues where you can see who is trading, not only how much.

The code that read all this grew inside the app next to collectors, storage and UI. The reading part was the piece I
kept copying into scripts and studies, and the piece that broke in the most annoying ways: sockets that went silent
without closing, reconnects that forgot half the subscriptions, string numbers sneaking into math. This repository is
that part on its own, with the reconnect logic tested against a fake socket instead of against my patience.

## How it works

```text
 InfoClient ── POST /info {type, ...} ──► typed JSON (decimal strings)
     │  optional throttle: requests leave ≥ minIntervalMs apart
     ▼
 parse.ts  ── parseBook / parseTrades / parseMarkets / parseAccount / parseFills ──► numbers

 HlSocket
   subscribe(sub, handler) ─► one server subscription per distinct sub, any number of handlers
        open ──► send all subscriptions ──► ping every 20 s
         │                                   │ nothing heard for 45 s → treat as dead
       close / error / stale ◄───────────────┘
         ▼
   wait min(max, initial · 2^n) with jitter ──► reconnect ──► resubscribe everything
```

- **Typed responses.** `src/types.ts` describes what the API returns, strings and all. Hyperliquid sends prices and
  sizes as decimal strings; the `parse*` helpers convert them where a number is what you want (display, sums,
  imbalance) and keep `null` where the API sends `null` (no mid, no liquidation price).
- **Backoff.** `backoffDelay(attempt)` is a pure function: base `min(maxMs, initialMs · factor^attempt)`, then
  jitter between `base · (1 − jitter)` and `base`. Defaults 500 ms, ×2, capped at 30 s, half jitter. The attempt
  counter resets on a successful open. `maxReconnects` makes it give up and emit `giveup`.
- **Stale detection.** A half-open TCP connection can stay "open" forever without delivering anything. The socket
  pings every 20 s; if nothing at all (data or pong) arrives for 45 s it drops the socket itself and reconnects.
- **Routing.** Several handlers on the same subscription share one server subscription; the server unsubscribe
  goes out when the last handler leaves. Messages are routed by channel plus coin or user, or by your own matcher
  for channels the library does not know.
- **Replay.** `replaySocket(frames)` returns a WebSocket stand-in that plays a recording with real timing. Pass it as
  `WebSocket` to `HlSocket` and the rest of your code runs unchanged. The demo uses it as a fallback and the tests use
  the same idea.
- **Throttle.** `minIntervalMs` spaces requests from one client in call order. Hyperliquid limits info requests per
  IP by weight; a dashboard polling a few endpoints stays polite with 500–1000 ms.

## Quick start

```bash
npm install
npm test            # 39 tests on recorded responses, node:test
npm run coverage
npm run demo        # build and copy into docs/lib
```

```ts
import { InfoClient, HlSocket, parseBook, parseAccount, parseTrades } from "hyperliquid-read";

const info = new InfoClient({ minIntervalMs: 500 });
const book = parseBook(await info.l2Book("BTC"));
console.log(book.mid, book.spreadBps);

// any public address; this one is HLP's "Strategy A" vault
const acct = parseAccount(await info.clearinghouseState("0x010461c14e146ac35fe42271bdc1134ee31c703a"));
for (const p of acct.positions) console.log(p.coin, p.side, p.size, p.unrealizedPnl);

const ws = new HlSocket({ backoff: { initialMs: 1000, maxMs: 15_000 } });
ws.on("reconnecting", ({ attempt, delayMs }) => console.log(`retry ${attempt} in ${delayMs} ms`));
const off = ws.subscribe({ type: "trades", coin: "BTC" }, (trades) => {
  for (const t of parseTrades(trades)) console.log(t.side, t.px, t.sz);
});
// later: off(); ws.close();
```

Info methods: `meta`, `metaAndAssetCtxs`, `allMids`, `l2Book`, `recentTrades`, `fundingHistory`,
`clearinghouseState`, `openOrders`, `userFills`, plus `post({ type, ... })` for anything else on `/info`.
Socket events: `state`, `open`, `close`, `reconnecting`, `giveup`, `stale`, `message`, `ack`, `error`.

## Tests

`test/fixtures/` holds real responses I recorded once from the public API and trimmed: a 5-level BTC book, 10
trades, 6 funding rows, five markets with their contexts, and the positions, open orders and fills of HLP's public
Strategy A vault. Buyer and seller addresses in the trade fixture are replaced with synthetic ones. The socket tests
run on a fake WebSocket and fake timers: they drop connections, fail constructors, go silent, and check exact
backoff delays, resubscription, ping timing and that events from a replaced socket are ignored.

Coverage is 100 % of lines, about 99 % of branches.

## The demo

`docs/` is a static page with no build step at view time; it imports the compiled library from `docs/lib/`. The
Hyperliquid info endpoint answers with `access-control-allow-origin: *` (preflight included), so the page reads
the book over REST and the trades over the WebSocket directly from your browser. The socket pushes book snapshots
only every few seconds, so the page also refreshes the book over REST every 2 s through the throttled client. If
the REST call fails it carries on with the socket alone; if the socket does not open, it falls back to
`docs/replay.json` (about 180 kB: three minutes of BTC, a book every 1.5 s and every trade) played through
`replaySocket`. `#replay` in the URL starts in replay mode, `#theme=dark|light` picks the theme.

## Limits

- Read only, by design. If you need to place orders, use Hyperliquid's official SDKs.
- Numbers become JavaScript doubles. That is fine for prices, sizes and display; for exact accounting keep the
  original strings, which every raw response still has.
- Only the endpoints listed above are typed. Everything else works through `post()` and `subscribe()` with your own
  types.
- Rate limits are per IP and shared by everything on that IP. The throttle keeps one client polite; it does not
  know about your other processes. A 429 surfaces as a `HyperliquidError` with `status: 429`.
- The socket's default routing assumes one address per user subscription channel, which is how the API behaves for
  `userFills`. For anything unusual, pass a matcher.

## License

MIT
