/** Parse a decimal string. `null`, `undefined` and "" become `null`; anything unparsable throws. */
export function num(v) {
    if (v === null || v === undefined || v === "")
        return null;
    const n = typeof v === "number" ? v : Number(v);
    if (!Number.isFinite(n))
        throw new TypeError(`not a number: ${String(v)}`);
    return n;
}
/** Like `num`, but a missing value is an error. */
export function req(v, what = "value") {
    const n = num(v);
    if (n === null)
        throw new TypeError(`missing ${what}`);
    return n;
}
export function parseBook(b) {
    const side = (ls) => {
        let cum = 0;
        return ls.map((l) => {
            const sz = req(l.sz, "size");
            cum += sz;
            return { px: req(l.px, "price"), sz, n: l.n, cum };
        });
    };
    const bids = side(b.levels[0]);
    const asks = side(b.levels[1]);
    const bestBid = bids[0]?.px ?? null;
    const bestAsk = asks[0]?.px ?? null;
    const both = bestBid !== null && bestAsk !== null;
    const mid = both ? (bestBid + bestAsk) / 2 : null;
    const spread = both ? bestAsk - bestBid : null;
    return {
        coin: b.coin,
        time: b.time,
        bids,
        asks,
        bestBid,
        bestAsk,
        mid,
        spread,
        spreadBps: mid && spread !== null ? (spread / mid) * 1e4 : null,
    };
}
/** Size-weighted imbalance of the first `depth` levels: +1 = all bids, −1 = all asks. */
export function bookImbalance(book, depth = 10) {
    const sum = (ls) => ls.slice(0, depth).reduce((s, l) => s + l.sz, 0);
    const b = sum(book.bids);
    const a = sum(book.asks);
    return b + a > 0 ? (b - a) / (b + a) : null;
}
/** Side is the aggressor: "B" = a buyer lifted the ask. */
export function parseTrade(t) {
    const px = req(t.px, "price");
    const sz = req(t.sz, "size");
    return { coin: t.coin, side: t.side === "B" ? "buy" : "sell", px, sz, notional: px * sz, time: t.time, tid: t.tid, hash: t.hash };
}
export const parseTrades = (ts) => ts.map(parseTrade);
export function parseFunding(rows) {
    return rows.map((r) => {
        const rate = req(r.fundingRate, "fundingRate");
        return { coin: r.coin, time: r.time, rate, premium: req(r.premium, "premium"), apr: rate * 24 * 365 };
    });
}
export function parseMids(m) {
    const out = new Map();
    for (const [k, v] of Object.entries(m))
        out.set(k, req(v, `mid of ${k}`));
    return out;
}
/** Join the universe with its asset contexts by position, which is how the API pairs them. */
export function parseMarkets([meta, ctxs]) {
    if (meta.universe.length !== ctxs.length)
        throw new Error(`universe has ${meta.universe.length} assets but ${ctxs.length} contexts`);
    return meta.universe.map((a, i) => {
        const c = ctxs[i];
        const markPx = req(c.markPx, "markPx");
        const prevDayPx = req(c.prevDayPx, "prevDayPx");
        const openInterest = req(c.openInterest, "openInterest");
        return {
            name: a.name,
            index: i,
            szDecimals: a.szDecimals,
            maxLeverage: a.maxLeverage,
            delisted: a.isDelisted === true,
            markPx,
            oraclePx: req(c.oraclePx, "oraclePx"),
            midPx: num(c.midPx),
            prevDayPx,
            change24h: prevDayPx > 0 ? markPx / prevDayPx - 1 : null,
            funding: req(c.funding, "funding"),
            openInterest,
            openInterestUsd: openInterest * markPx,
            dayNtlVlm: req(c.dayNtlVlm, "dayNtlVlm"),
        };
    });
}
export function parseAccount(s) {
    return {
        accountValue: req(s.marginSummary.accountValue, "accountValue"),
        totalNotional: req(s.marginSummary.totalNtlPos, "totalNtlPos"),
        marginUsed: req(s.marginSummary.totalMarginUsed, "totalMarginUsed"),
        withdrawable: req(s.withdrawable, "withdrawable"),
        time: s.time,
        positions: s.assetPositions.map(({ position: p }) => {
            const szi = req(p.szi, "szi");
            return {
                coin: p.coin,
                side: szi < 0 ? "short" : "long",
                size: Math.abs(szi),
                entryPx: num(p.entryPx),
                positionValue: req(p.positionValue, "positionValue"),
                unrealizedPnl: req(p.unrealizedPnl, "unrealizedPnl"),
                returnOnEquity: req(p.returnOnEquity, "returnOnEquity"),
                liquidationPx: num(p.liquidationPx),
                leverage: p.leverage.value,
                leverageType: p.leverage.type,
                marginUsed: req(p.marginUsed, "marginUsed"),
                fundingSinceOpen: req(p.cumFunding.sinceOpen, "cumFunding.sinceOpen"),
            };
        }),
    };
}
export function parseOrders(os) {
    return os.map((o) => {
        const sz = req(o.sz, "sz");
        const origSz = req(o.origSz, "origSz");
        return {
            coin: o.coin,
            side: o.side === "B" ? "buy" : "sell",
            px: req(o.limitPx, "limitPx"),
            sz,
            origSz,
            filled: origSz > 0 ? 1 - sz / origSz : 0,
            oid: o.oid,
            time: o.timestamp,
        };
    });
}
export function parseFills(fs) {
    return fs.map((f) => {
        const px = req(f.px, "px");
        const sz = req(f.sz, "sz");
        return {
            coin: f.coin,
            side: f.side === "B" ? "buy" : "sell",
            dir: f.dir,
            px,
            sz,
            notional: px * sz,
            closedPnl: req(f.closedPnl, "closedPnl"),
            fee: req(f.fee, "fee"),
            feeToken: f.feeToken,
            taker: f.crossed,
            time: f.time,
            oid: f.oid,
            tid: f.tid,
        };
    });
}
/** Sum fills per coin: volume, fees and realised PnL. */
export function summarizeFills(fs) {
    const out = new Map();
    for (const f of fs) {
        const s = out.get(f.coin) ?? { fills: 0, volume: 0, fees: 0, closedPnl: 0 };
        s.fills++;
        s.volume += f.notional;
        s.fees += f.fee;
        s.closedPnl += f.closedPnl;
        out.set(f.coin, s);
    }
    return out;
}
