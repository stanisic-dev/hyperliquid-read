import { readFileSync } from "node:fs";
import type { FetchLike, Timers, WebSocketLike } from "../src/index.js";

// Tests are compiled into dist-test/test/, so fixtures are two levels up from the compiled file.
const root = new URL("../../", import.meta.url);
export function fixture<T = unknown>(name: string): T {
  return JSON.parse(readFileSync(new URL(`test/fixtures/${name}.json`, root), "utf8")) as T;
}

export interface Call {
  url: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
  signal?: AbortSignal;
}

/** fetch that answers from fixtures by request type. */
export function fixtureFetch(calls: Call[] = []): FetchLike {
  return async (url, init) => {
    const body = JSON.parse(init.body) as Record<string, unknown>;
    calls.push({ url, body, headers: init.headers, ...(init.signal ? { signal: init.signal } : {}) });
    const data = fixture(String(body.type));
    return { ok: true, status: 200, json: async () => data };
  };
}

/** Deterministic timers: nothing runs until advance(). */
export class FakeTimers implements Timers {
  t = 0;
  private seq = 0;
  private q: { id: number; at: number; fn: () => void }[] = [];
  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.q.push({ id, at: this.t + Math.max(0, ms), fn });
    return id;
  }
  clearTimeout(h: unknown): void {
    this.q = this.q.filter((x) => x.id !== h);
  }
  now(): number {
    return this.t;
  }
  get pending(): number[] {
    return this.q.map((x) => x.at - this.t).sort((a, b) => a - b);
  }
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      this.q.sort((a, b) => a.at - b.at || a.id - b.id);
      const next = this.q[0];
      if (!next || next.at > end) break;
      this.q.shift();
      this.t = next.at;
      next.fn();
    }
    this.t = end;
  }
}

/** A controllable WebSocket. Every instance is recorded in `FakeWs.all`. */
export class FakeWs implements WebSocketLike {
  static all: FakeWs[] = [];
  static failNext = 0;
  static reset(): void {
    FakeWs.all = [];
    FakeWs.failNext = 0;
  }
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  closedWith: { code?: number; reason?: string } | null = null;
  throwOnSend = false;
  onopen: WebSocketLike["onopen"] = null;
  onclose: WebSocketLike["onclose"] = null;
  onerror: WebSocketLike["onerror"] = null;
  onmessage: WebSocketLike["onmessage"] = null;
  constructor(readonly url: string) {
    if (FakeWs.failNext > 0) {
      FakeWs.failNext--;
      throw new Error("constructor failed");
    }
    FakeWs.all.push(this);
  }
  send(data: string): void {
    if (this.throwOnSend) throw new Error("send failed");
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.readyState = 3;
  }
  // test controls
  open(): void {
    this.readyState = 1;
    this.onopen?.({});
  }
  push(msg: unknown): void {
    this.onmessage?.({ data: typeof msg === "string" ? msg : JSON.stringify(msg) });
  }
  drop(code = 1006, reason = "abnormal"): void {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  error(e: unknown = "boom"): void {
    this.onerror?.(e);
  }
  static last(): FakeWs {
    const w = FakeWs.all[FakeWs.all.length - 1];
    if (!w) throw new Error("no socket yet");
    return w;
  }
}
