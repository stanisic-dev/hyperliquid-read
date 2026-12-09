import { Throttle } from "./throttle.js";
export const MAINNET_API = "https://api.hyperliquid.xyz";
export const TESTNET_API = "https://api.hyperliquid-testnet.xyz";
export class HyperliquidError extends Error {
    status;
    body;
    constructor(message, status, body) {
        super(message);
        this.status = status;
        this.body = body;
        this.name = "HyperliquidError";
    }
}
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export function assertAddress(user) {
    if (!ADDRESS.test(user))
        throw new TypeError(`not an address: ${user}`);
    return user.toLowerCase();
}
export class InfoClient {
    url;
    fetchFn;
    throttle;
    timeoutMs;
    constructor(opts = {}) {
        this.url = (opts.baseUrl ?? MAINNET_API).replace(/\/+$/, "") + "/info";
        // Browsers throw "Illegal invocation" when window.fetch is called with another `this`, so bind the global.
        const f = opts.fetch ?? (globalThis.fetch ? globalThis.fetch.bind(globalThis) : undefined);
        if (!f)
            throw new TypeError("no fetch available; pass options.fetch");
        this.fetchFn = f;
        this.throttle = opts.minIntervalMs ? new Throttle(opts.minIntervalMs, opts.clock) : null;
        this.timeoutMs = opts.timeoutMs ?? 10_000;
    }
    /** Send any info request body. The typed methods below are thin wrappers around this. */
    async post(body) {
        if (this.throttle)
            await this.throttle.wait();
        const ctrl = this.timeoutMs > 0 ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), this.timeoutMs) : null;
        let res;
        try {
            res = await this.fetchFn(this.url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(body),
                ...(ctrl ? { signal: ctrl.signal } : {}),
            });
        }
        catch (e) {
            const aborted = ctrl?.signal.aborted;
            throw new HyperliquidError(aborted ? `${body.type}: timed out after ${this.timeoutMs} ms` : `${body.type}: ${e.message}`);
        }
        finally {
            if (timer)
                clearTimeout(timer);
        }
        if (!res.ok) {
            const text = res.text ? await res.text().catch(() => "") : "";
            throw new HyperliquidError(`${body.type}: HTTP ${res.status}${res.statusText ? " " + res.statusText : ""}`, res.status, text);
        }
        return (await res.json());
    }
    meta(dex) {
        return this.post({ type: "meta", ...(dex ? { dex } : {}) });
    }
    metaAndAssetCtxs() {
        return this.post({ type: "metaAndAssetCtxs" });
    }
    allMids(dex) {
        return this.post({ type: "allMids", ...(dex ? { dex } : {}) });
    }
    l2Book(coin, opts = {}) {
        return this.post({ type: "l2Book", coin, ...opts });
    }
    recentTrades(coin) {
        return this.post({ type: "recentTrades", coin });
    }
    /** Hourly funding rows for a perp. Times are ms since epoch; the API returns at most 500 rows per call. */
    fundingHistory(coin, startTime, endTime) {
        return this.post({ type: "fundingHistory", coin, startTime, ...(endTime !== undefined ? { endTime } : {}) });
    }
    clearinghouseState(user, dex) {
        return this.post({ type: "clearinghouseState", user: assertAddress(user), ...(dex ? { dex } : {}) });
    }
    openOrders(user) {
        return this.post({ type: "openOrders", user: assertAddress(user) });
    }
    /** Most recent fills (the API caps this at 2000). */
    userFills(user, aggregateByTime = false) {
        return this.post({ type: "userFills", user: assertAddress(user), ...(aggregateByTime ? { aggregateByTime } : {}) });
    }
}
