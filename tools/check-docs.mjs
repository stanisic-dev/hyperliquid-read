// CI guard: the demo in docs/ runs exactly the code `npm run build` produces, and its recording replays.
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
let bad = 0;
const fail = (m) => { console.error(m); bad++; };
for (const f of readdirSync("dist").filter((f) => f.endsWith(".js"))) {
  if (!existsSync(`docs/lib/${f}`) || readFileSync(`dist/${f}`, "utf8") !== readFileSync(`docs/lib/${f}`, "utf8")) fail(`docs/lib/${f} is out of date, run npm run demo`);
}
const size = statSync("docs/replay.json").size;
if (size > 500_000) fail(`docs/replay.json is ${size} bytes, keep it under 500 kB`);

// Play the recording through HlSocket with instant timers and check both channels arrive and parse.
const { HlSocket, replaySocket, parseBook, parseTrades } = await import("../dist/index.js");
const q = [];
let now = 0;
const timers = { setTimeout: (fn, ms) => (q.push({ at: now + ms, fn }), q.length), clearTimeout: () => {}, now: () => now };
const frames = JSON.parse(readFileSync("docs/replay.json", "utf8"));
const sock = new HlSocket({ WebSocket: replaySocket(frames, { timers, loop: false }), timers, url: "replay://" });
let books = 0, trades = 0;
sock.subscribe({ type: "l2Book", coin: "BTC" }, (d) => { const b = parseBook(d); if (!(b.bestAsk > b.bestBid)) fail("crossed book in replay"); books++; });
sock.subscribe({ type: "trades", coin: "BTC" }, (d) => { trades += parseTrades(d).length; });
for (let i = 0; i < 1e6 && q.length; i++) {
  q.sort((a, b) => a.at - b.at);
  const t = q.shift();
  now = t.at;
  if (now > 600_000) break;
  t.fn();
}
if (books < 50) fail(`replay delivered only ${books} books`);
if (trades < 100) fail(`replay delivered only ${trades} trades`);

const html = readFileSync("docs/index.html", "utf8");
if (/<script[^>]+src="https?:/.test(html)) fail("index.html loads a third-party script");
if (/\b(alert|confirm|prompt)\(/.test(readFileSync("docs/app.js", "utf8"))) fail("native dialog in app.js");
if (bad) process.exit(1);
console.log(`docs ok: replay ${books} books, ${trades} trades, ${size} bytes`);
