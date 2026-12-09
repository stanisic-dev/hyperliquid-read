// Demo page: live BTC book + trades through hyperliquid-read, with a recorded replay as fallback.
import { InfoClient, HlSocket, replaySocket, parseBook, parseTrades, bookImbalance } from "./lib/index.js";

const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const hashTheme = (location.hash.match(/theme=(dark|light)/) || [])[1];
root.dataset.theme = hashTheme || localStorage.getItem("hlr-theme") || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
$("theme").onclick = () => {
  root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
  localStorage.setItem("hlr-theme", root.dataset.theme);
};

const COIN = "BTC";
const LEVELS = 12;
const MAX_TRADES = 60;
const fmtPx = (v) => v.toLocaleString("en-US", { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const fmtSz = (v) => v.toLocaleString("en-US", { minimumFractionDigits: 4, maximumFractionDigits: 4 });
const fmtUsd = (v) => (v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}k` : `$${v.toFixed(0)}`);
const fmtTime = (t) => new Date(t).toLocaleTimeString("en-GB", { hour12: false });

let mode = null; // "live" | "replay"
let sock = null;
let poll = null;
let watchdog = null;
let paused = false;
let trades = [];
let seen = new Set();
let lastBook = null;
let restNote = "";

function setBadge(kind, text) {
  const b = $("badge");
  b.className = `badge ${kind}`;
  b.lastElementChild.textContent = text;
}
const status = (t) => ($("status").textContent = t);

function row(cls, cells, style) {
  const tr = document.createElement("tr");
  tr.className = cls;
  if (style) tr.style.setProperty("--w", style);
  for (const c of cells) {
    const td = document.createElement("td");
    td.textContent = c;
    tr.append(td);
  }
  return tr;
}

function renderBook(raw) {
  const b = parseBook(raw);
  lastBook = b;
  const asks = b.asks.slice(0, LEVELS);
  const bids = b.bids.slice(0, LEVELS);
  const max = Math.max(asks.at(-1)?.cum ?? 0, bids.at(-1)?.cum ?? 0) || 1;
  const body = $("book");
  const rows = [];
  for (const l of [...asks].reverse()) rows.push(row("ask", [fmtPx(l.px), fmtSz(l.sz), fmtSz(l.cum), String(l.n)], `${((l.cum / max) * 100).toFixed(1)}%`));
  const mid = row("mid", [b.mid !== null ? fmtPx(b.mid) : "—", b.spread !== null ? `spread ${b.spread.toFixed(1)}` : ""]);
  mid.cells[0].colSpan = 2;
  mid.cells[1].colSpan = 2; // the spread label gets two columns so it is never cut on phones
  rows.push(mid);
  for (const l of bids) rows.push(row("bid", [fmtPx(l.px), fmtSz(l.sz), fmtSz(l.cum), String(l.n)], `${((l.cum / max) * 100).toFixed(1)}%`));
  body.replaceChildren(...rows);
  $("booktime").textContent = `${fmtTime(b.time)} · ${b.bids.length + b.asks.length} levels`;
  $("k-mid").textContent = b.mid !== null ? fmtPx(b.mid) : "—";
  $("k-spread").textContent = b.spreadBps !== null ? `${b.spread.toFixed(1)} · ${b.spreadBps.toFixed(2)} bp` : "—";
  const imb = bookImbalance(b, 10);
  $("k-imb").textContent = imb === null ? "—" : `${imb >= 0 ? "+" : ""}${(imb * 100).toFixed(0)}% ${imb >= 0 ? "bids" : "asks"}`;
}

function addTrades(raw) {
  const fresh = parseTrades(raw).filter((t) => !seen.has(t.tid));
  if (!fresh.length) return;
  for (const t of fresh) seen.add(t.tid);
  trades = [...fresh.sort((a, b) => b.time - a.time), ...trades].slice(0, MAX_TRADES);
  if (seen.size > 5000) seen = new Set(trades.map((t) => t.tid));
  const freshIds = new Set(fresh.map((t) => t.tid));
  $("trades").replaceChildren(...trades.map((t) => row(`${t.side}${freshIds.has(t.tid) ? " fresh" : ""}`, [fmtTime(t.time), fmtPx(t.px), fmtSz(t.sz), fmtUsd(t.notional)])));
  $("tradecount").textContent = `${trades.length} trades`;
  const last = trades.slice(0, 50);
  const buy = last.filter((t) => t.side === "buy").reduce((s, t) => s + t.notional, 0);
  const all = last.reduce((s, t) => s + t.notional, 0);
  $("k-flow").textContent = all ? `${((buy / all) * 100).toFixed(0)}% buys` : "—";
}

function stop() {
  clearInterval(poll);
  clearTimeout(watchdog);
  poll = watchdog = null;
  if (sock) sock.close();
  sock = null;
}

function wire(s) {
  s.subscribe({ type: "l2Book", coin: COIN }, (d) => !paused && renderBook(d));
  s.subscribe({ type: "trades", coin: COIN }, (d) => !paused && addTrades(d));
  return s;
}

function press(which) {
  $("live").setAttribute("aria-pressed", String(which === "live"));
  $("replay").setAttribute("aria-pressed", String(which === "replay"));
  $("pause").disabled = false;
  paused = false;
  $("pause").lastElementChild.textContent = "Pause";
}

async function startLive() {
  stop();
  mode = "live";
  restNote = "";
  press("live");
  setBadge("", "Connecting");
  status("Asking api.hyperliquid.xyz for the book and recent trades…");
  const info = new InfoClient({ minIntervalMs: 1000, timeoutMs: 8000 });
  try {
    const [book, recent] = await Promise.all([info.l2Book(COIN), info.recentTrades(COIN)]);
    if (mode !== "live") return;
    renderBook(book);
    addTrades(recent);
  } catch (e) {
    // REST may be rate limited per IP; the WebSocket is separate, so try it before giving up on live.
    if (mode !== "live") return;
    restNote = `REST snapshot failed (${e.message}); waiting for the WebSocket.`;
    status(restNote);
  }
  const s = wire(new HlSocket({ maxReconnects: 4, backoff: { initialMs: 1000, maxMs: 8000 } }));
  sock = s;
  s.on("state", (st) => {
    if (sock !== s) return;
    if (st === "open") { setBadge("live", "Live"); status(restNote ? "Connected over the WebSocket. REST is unavailable, so the book updates only when the socket pushes it." : "Connected. Trades stream over the WebSocket; the book refreshes over REST every 2 s."); }
    if (st === "reconnecting") setBadge("down", "Reconnecting");
  });
  s.on("reconnecting", ({ attempt, delayMs }) => sock === s && status(`Connection lost, retry ${attempt} in ${(delayMs / 1000).toFixed(1)} s…`));
  s.on("giveup", () => sock === s && fallback("The WebSocket did not come back."));
  watchdog = setTimeout(() => sock === s && s.state !== "open" && fallback("The WebSocket did not open in 10 s."), 10_000);
  // Hyperliquid pushes book snapshots over the socket only every few seconds; a throttled REST poll keeps it fresh.
  poll = setInterval(async () => {
    if (paused || sock !== s) return;
    try {
      const b = await info.l2Book(COIN);
      if (sock === s && !paused) renderBook(b);
    } catch { /* the socket keeps going; the next poll retries */ }
  }, 2000);
}

let frames = null;
async function startReplay(reason) {
  stop();
  mode = "replay";
  press("replay");
  setBadge("replay", "Replay");
  status(reason ? `${reason} Showing recorded data instead.` : "Replaying three recorded minutes of BTC (book every 1.5 s, every trade).");
  try {
    frames ??= await (await fetch("./replay.json")).json();
  } catch (e) {
    setBadge("down", "Offline");
    status(`Could not load the recording: ${e.message}`);
    return;
  }
  if (mode !== "replay") return;
  trades = [];
  seen = new Set();
  sock = wire(new HlSocket({ WebSocket: replaySocket(frames, { loop: true }), url: "replay://btc" }));
}

function fallback(reason) {
  startReplay(reason);
}

$("live").onclick = () => startLive();
$("replay").onclick = () => startReplay();
$("pause").onclick = () => {
  paused = !paused;
  $("pause").lastElementChild.textContent = paused ? "Resume" : "Pause";
  setBadge(paused ? "" : mode === "live" ? "live" : "replay", paused ? "Paused" : mode === "live" ? "Live" : "Replay");
  if (!paused && mode === "live" && lastBook) status("Resumed.");
};

if (/replay/.test(location.hash)) startReplay();
else startLive();
