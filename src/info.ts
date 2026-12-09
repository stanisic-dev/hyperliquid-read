// Read-only client for POST /info. There is deliberately no signing and no /exchange call anywhere in this package.
import type {
  Address,
  AllMids,
  ClearinghouseState,
  FundingRow,
  Fill,
  L2Book,
  Meta,
  MetaAndAssetCtxs,
  OpenOrder,
  Trade,
} from "./types.js";
import { Throttle, type Clock } from "./throttle.js";

export const MAINNET_API = "https://api.hyperliquid.xyz";
export const TESTNET_API = "https://api.hyperliquid-testnet.xyz";

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; statusText?: string; json(): Promise<unknown>; text?(): Promise<string> }>;

export interface InfoClientOptions {
  /** API root, default mainnet. "/info" is appended. */
  baseUrl?: string;
  /** Any fetch-compatible function. Defaults to the global fetch. */
  fetch?: FetchLike;
  /** Minimum gap between two requests from this client, in ms. 0 (default) = no throttle. */
  minIntervalMs?: number;
  /** Abort a request after this many ms. 0 = never. Default 10 000. */
  timeoutMs?: number;
  /** Clock for the throttle (tests). */
  clock?: Clock;
}

export class HyperliquidError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly body?: string,
  ) {
    super(message);
    this.name = "HyperliquidError";
  }
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function assertAddress(user: string): Address {
  if (!ADDRESS.test(user)) throw new TypeError(`not an address: ${user}`);
  return user.toLowerCase();
}

export interface BookOptions {
  /** Aggregate levels to 2–5 significant figures. */
  nSigFigs?: 2 | 3 | 4 | 5 | null;
  /** Only with nSigFigs 5: 1, 2 or 5. */
  mantissa?: 1 | 2 | 5 | null;
}

export class InfoClient {
  readonly url: string;
  private readonly fetchFn: FetchLike;
  private readonly throttle: Throttle | null;
  private readonly timeoutMs: number;

  constructor(opts: InfoClientOptions = {}) {
    this.url = (opts.baseUrl ?? MAINNET_API).replace(/\/+$/, "") + "/info";
    // Browsers throw "Illegal invocation" when window.fetch is called with another `this`, so bind the global.
    const f = opts.fetch ?? (globalThis.fetch ? (globalThis.fetch.bind(globalThis) as unknown as FetchLike) : undefined);
    if (!f) throw new TypeError("no fetch available; pass options.fetch");
    this.fetchFn = f;
    this.throttle = opts.minIntervalMs ? new Throttle(opts.minIntervalMs, opts.clock) : null;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  /** Send any info request body. The typed methods below are thin wrappers around this. */
  async post<T>(body: { type: string } & Record<string, unknown>): Promise<T> {
    if (this.throttle) await this.throttle.wait();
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
    } catch (e) {
      const aborted = ctrl?.signal.aborted;
      throw new HyperliquidError(aborted ? `${body.type}: timed out after ${this.timeoutMs} ms` : `${body.type}: ${(e as Error).message}`);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!res.ok) {
      const text = res.text ? await res.text().catch(() => "") : "";
      throw new HyperliquidError(`${body.type}: HTTP ${res.status}${res.statusText ? " " + res.statusText : ""}`, res.status, text);
    }
    return (await res.json()) as T;
  }

  meta(dex?: string): Promise<Meta> {
    return this.post({ type: "meta", ...(dex ? { dex } : {}) });
  }

  metaAndAssetCtxs(): Promise<MetaAndAssetCtxs> {
    return this.post({ type: "metaAndAssetCtxs" });
  }

  allMids(dex?: string): Promise<AllMids> {
    return this.post({ type: "allMids", ...(dex ? { dex } : {}) });
  }

  l2Book(coin: string, opts: BookOptions = {}): Promise<L2Book> {
    return this.post({ type: "l2Book", coin, ...opts });
  }

  recentTrades(coin: string): Promise<Trade[]> {
    return this.post({ type: "recentTrades", coin });
  }

  /** Hourly funding rows for a perp. Times are ms since epoch; the API returns at most 500 rows per call. */
  fundingHistory(coin: string, startTime: number, endTime?: number): Promise<FundingRow[]> {
    return this.post({ type: "fundingHistory", coin, startTime, ...(endTime !== undefined ? { endTime } : {}) });
  }

  clearinghouseState(user: string, dex?: string): Promise<ClearinghouseState> {
    return this.post({ type: "clearinghouseState", user: assertAddress(user), ...(dex ? { dex } : {}) });
  }

  openOrders(user: string): Promise<OpenOrder[]> {
    return this.post({ type: "openOrders", user: assertAddress(user) });
  }

  /** Most recent fills (the API caps this at 2000). */
  userFills(user: string, aggregateByTime = false): Promise<Fill[]> {
    return this.post({ type: "userFills", user: assertAddress(user), ...(aggregateByTime ? { aggregateByTime } : {}) });
  }
}
