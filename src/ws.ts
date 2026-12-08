// WebSocket subscriptions with reconnect, exponential backoff with jitter, resubscribe and keepalive.
// The socket constructor and the timers are injectable, so every path is testable without a network.
import { Emitter } from "./emitter.js";
import type { Subscription, WsMessage } from "./types.js";

export const MAINNET_WS = "wss://api.hyperliquid.xyz/ws";
export const TESTNET_WS = "wss://api.hyperliquid-testnet.xyz/ws";

/** The part of the WHATWG WebSocket this helper uses. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
}

export type WebSocketCtor = new (url: string) => WebSocketLike;

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

export const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

export interface BackoffOptions {
  /** First retry delay in ms. Default 500. */
  initialMs?: number;
  /** Upper bound in ms. Default 30 000. */
  maxMs?: number;
  /** Growth per attempt. Default 2. */
  factor?: number;
  /** 0 = no jitter, 1 = full jitter (0..base). Default 0.5: base/2 .. base. */
  jitter?: number;
}

/** Delay before reconnect attempt `attempt` (0-based): base = min(max, initial·factor^attempt), then jitter. */
export function backoffDelay(attempt: number, opts: BackoffOptions = {}, random: () => number = Math.random): number {
  const { initialMs = 500, maxMs = 30_000, factor = 2, jitter = 0.5 } = opts;
  const j = Math.min(1, Math.max(0, jitter));
  const base = Math.min(maxMs, initialMs * Math.pow(factor, Math.max(0, attempt)));
  return Math.round(base * (1 - j) + random() * base * j);
}

export type SocketState = "idle" | "connecting" | "open" | "reconnecting" | "closed";

export interface SocketEvents extends Record<string, unknown> {
  state: SocketState;
  open: { reconnect: boolean; subscriptions: number };
  close: { code?: number; reason?: string; willReconnect: boolean };
  reconnecting: { attempt: number; delayMs: number };
  giveup: { attempts: number };
  stale: { silentMs: number };
  message: WsMessage;
  ack: unknown;
  error: unknown;
  listenererror: { type: unknown; error: unknown };
}

export interface HlSocketOptions {
  url?: string;
  /** WebSocket constructor. Defaults to the global WebSocket (browsers, Node 22+). */
  WebSocket?: WebSocketCtor;
  timers?: Timers;
  random?: () => number;
  backoff?: BackoffOptions;
  /** Give up after this many failed reconnects in a row. Default: never. */
  maxReconnects?: number;
  /** Send {"method":"ping"} this often. The server drops connections that are silent for 60 s. Default 20 000. */
  pingIntervalMs?: number;
  /** No message (not even a pong) for this long = the connection is dead; reconnect. Default 45 000. */
  staleMs?: number;
}

export type Handler<T = unknown> = (data: T, msg: WsMessage<T>) => void;
export type Matcher = (msg: WsMessage) => boolean;

/** WebSocket channel name for a subscription type (they differ only for userEvents). */
export function channelOf(sub: { type: string }): string {
  return sub.type === "userEvents" ? "user" : sub.type;
}

function dataCoin(data: unknown): string | undefined {
  if (Array.isArray(data)) return dataCoin(data[0]);
  if (data && typeof data === "object") {
    const d = data as Record<string, unknown>;
    if (typeof d.coin === "string") return d.coin;
    if (typeof d.s === "string") return d.s; // candles
  }
  return undefined;
}

/** Default routing: same channel, and the same coin / user when both sides name one. */
export function defaultMatcher(sub: Record<string, unknown> & { type: string }): Matcher {
  const channel = channelOf(sub);
  return (msg) => {
    if (msg.channel !== channel) return false;
    if (typeof sub.coin === "string") {
      const c = dataCoin(msg.data);
      if (c !== undefined && c !== sub.coin) return false;
    }
    if (sub.type === "candle") {
      const i = (msg.data as { i?: string } | null)?.i;
      if (i !== undefined && i !== sub.interval) return false;
    }
    if (typeof sub.user === "string") {
      const u = (msg.data as { user?: string } | null)?.user;
      if (typeof u === "string" && u.toLowerCase() !== sub.user.toLowerCase()) return false;
    }
    return true;
  };
}

interface Entry {
  sub: Record<string, unknown> & { type: string };
  match: Matcher;
  handlers: Set<Handler<never>>;
}

const OPEN = 1;

export class HlSocket extends Emitter<SocketEvents> {
  readonly url: string;
  private readonly Ctor: WebSocketCtor;
  private readonly timers: Timers;
  private readonly random: () => number;
  private readonly backoff: BackoffOptions;
  private readonly maxReconnects: number;
  private readonly pingIntervalMs: number;
  private readonly staleMs: number;

  private ws: WebSocketLike | null = null;
  private subs = new Map<string, Entry>();
  private attempt = 0;
  private everOpened = false;
  private retryTimer: unknown = null;
  private pingTimer: unknown = null;
  private lastSeen = 0;
  private _state: SocketState = "idle";

  constructor(opts: HlSocketOptions = {}) {
    super();
    this.url = opts.url ?? MAINNET_WS;
    const C = opts.WebSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
    if (!C) throw new TypeError("no WebSocket available; pass options.WebSocket");
    this.Ctor = C;
    this.timers = opts.timers ?? realTimers;
    this.random = opts.random ?? Math.random;
    this.backoff = opts.backoff ?? {};
    this.maxReconnects = opts.maxReconnects ?? Infinity;
    this.pingIntervalMs = opts.pingIntervalMs ?? 20_000;
    this.staleMs = opts.staleMs ?? 45_000;
  }

  get state(): SocketState {
    return this._state;
  }

  /** Number of distinct subscriptions that will be (re)sent on every open. */
  get subscriptionCount(): number {
    return this.subs.size;
  }

  private setState(s: SocketState): void {
    if (s === this._state) return;
    this._state = s;
    this.emit("state", s);
  }

  /** Open the connection. Called automatically by the first `subscribe`. */
  connect(): void {
    if (this.ws || this._state === "connecting" || this._state === "open") return;
    if (this.retryTimer !== null) {
      this.timers.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.setState(this.everOpened || this.attempt > 0 ? "reconnecting" : "connecting");
    let ws: WebSocketLike;
    try {
      ws = new this.Ctor(this.url);
    } catch (e) {
      this.emit("error", e);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      const reconnect = this.everOpened;
      this.everOpened = true;
      this.attempt = 0;
      this.lastSeen = this.timers.now();
      this.setState("open");
      for (const e of this.subs.values()) this.sendRaw({ method: "subscribe", subscription: e.sub });
      this.armPing();
      this.emit("open", { reconnect, subscriptions: this.subs.size });
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastSeen = this.timers.now();
      this.handle(ev.data);
    };
    ws.onerror = (ev) => {
      if (this.ws === ws) this.emit("error", ev);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.dropSocket();
      const willReconnect = this._state !== "closed";
      this.emit("close", { code: ev?.code, reason: ev?.reason, willReconnect });
      if (willReconnect) this.scheduleReconnect();
    };
  }

  /** Close for good: no reconnect. Subscriptions are kept, so a later `connect()` resubscribes. */
  close(): void {
    this.setState("closed");
    if (this.retryTimer !== null) {
      this.timers.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const ws = this.ws;
    this.dropSocket();
    if (ws) {
      try {
        ws.close(1000, "client close");
      } catch {
        /* already closed */
      }
      this.emit("close", { code: 1000, reason: "client close", willReconnect: false });
    }
  }

  /**
   * Subscribe a handler. Several handlers on the same subscription share one server subscription.
   * Returns a function that removes this handler (and unsubscribes on the server when it was the last one).
   */
  subscribe<T = unknown>(sub: Subscription | (Record<string, unknown> & { type: string }), handler: Handler<T>, match?: Matcher): () => void {
    const key = canonical(sub);
    let entry = this.subs.get(key);
    if (!entry) {
      const s = sub as Record<string, unknown> & { type: string };
      entry = { sub: s, match: match ?? defaultMatcher(s), handlers: new Set() };
      this.subs.set(key, entry);
      if (this._state === "open") this.sendRaw({ method: "subscribe", subscription: s });
    }
    entry.handlers.add(handler as Handler<never>);
    if (this._state === "idle") this.connect();
    const e = entry;
    let done = false;
    return () => {
      if (done) return;
      done = true;
      e.handlers.delete(handler as Handler<never>);
      if (e.handlers.size === 0 && this.subs.get(key) === e) {
        this.subs.delete(key);
        if (this._state === "open") this.sendRaw({ method: "unsubscribe", subscription: e.sub });
      }
    };
  }

  private handle(raw: unknown): void {
    let msg: WsMessage;
    try {
      msg = JSON.parse(typeof raw === "string" ? raw : String(raw)) as WsMessage;
    } catch {
      this.emit("error", new Error("unparsable message"));
      return;
    }
    if (!msg || typeof msg.channel !== "string") return;
    if (msg.channel === "pong") return;
    if (msg.channel === "subscriptionResponse") {
      this.emit("ack", msg.data);
      return;
    }
    if (msg.channel === "error") {
      this.emit("error", msg.data);
      return;
    }
    this.emit("message", msg);
    for (const e of this.subs.values()) {
      if (!e.match(msg)) continue;
      for (const h of [...e.handlers]) {
        try {
          (h as Handler)(msg.data, msg);
        } catch (error) {
          this.emit("listenererror", { type: e.sub.type, error });
        }
      }
    }
  }

  private sendRaw(obj: unknown): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== OPEN) return;
    try {
      ws.send(JSON.stringify(obj));
    } catch (e) {
      this.emit("error", e);
    }
  }

  private armPing(): void {
    this.pingTimer = this.timers.setTimeout(() => {
      this.pingTimer = null;
      if (this._state !== "open") return;
      const silent = this.timers.now() - this.lastSeen;
      if (silent >= this.staleMs) {
        // A half-open TCP connection may never fire onclose; drop it ourselves.
        this.emit("stale", { silentMs: silent });
        const ws = this.ws;
        this.dropSocket();
        try {
          ws?.close(4000, "stale");
        } catch {
          /* ignore */
        }
        this.emit("close", { code: 4000, reason: "stale", willReconnect: true });
        this.scheduleReconnect();
        return;
      }
      this.sendRaw({ method: "ping" });
      this.armPing();
    }, this.pingIntervalMs);
  }

  private dropSocket(): void {
    if (this.pingTimer !== null) {
      this.timers.clearTimeout(this.pingTimer);
      this.pingTimer = null;
    }
    const ws = this.ws;
    this.ws = null;
    if (ws) ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
  }

  private scheduleReconnect(): void {
    if (this._state === "closed") return;
    if (this.attempt >= this.maxReconnects) {
      this.emit("giveup", { attempts: this.attempt });
      this.setState("closed");
      return;
    }
    const delayMs = backoffDelay(this.attempt, this.backoff, this.random);
    this.attempt++;
    this.setState("reconnecting");
    this.emit("reconnecting", { attempt: this.attempt, delayMs });
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, delayMs);
  }
}

/** Stable key for a subscription: sorted keys, undefined dropped. */
export function canonical(sub: object): string {
  const o = sub as Record<string, unknown>;
  const keys = Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort();
  return JSON.stringify(keys.map((k) => [k, typeof o[k] === "string" && k === "user" ? (o[k] as string).toLowerCase() : o[k]]));
}
