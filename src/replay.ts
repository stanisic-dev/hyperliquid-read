// A WebSocket stand-in that plays a recording. Plug it into HlSocket ({ WebSocket: replaySocket(frames) })
// and the rest of your code runs unchanged: same subscribe calls, same handlers. The demo uses it when the
// live API cannot be reached, and it is handy for tests.
import type { WebSocketCtor, WebSocketLike, Timers } from "./ws.js";
import { realTimers, channelOf } from "./ws.js";
import type { WsMessage } from "./types.js";

export interface Frame<T = unknown> extends WsMessage<T> {
  /** Milliseconds since the start of the recording. */
  t: number;
}

export interface ReplayOptions {
  /** Playback speed. 2 = twice as fast. Default 1. */
  speed?: number;
  /** Start over at the end. Default true. */
  loop?: boolean;
  timers?: Timers;
  /** Delay before onopen fires, ms. Default 0. */
  openDelayMs?: number;
}

/** Build frames from messages that carry their own time (`data.time`, or the last trade's `time`). */
export function framesFromMessages(msgs: WsMessage[]): Frame[] {
  const timeOf = (m: WsMessage): number | undefined => {
    const d = m.data as { time?: number } | { time?: number }[];
    if (Array.isArray(d)) return d[d.length - 1]?.time;
    return d?.time;
  };
  let last = 0;
  const timed = msgs.map((m) => {
    const t = timeOf(m) ?? last;
    last = Math.max(last, t);
    return { t, m };
  });
  const t0 = timed.reduce((a, x) => Math.min(a, x.t), Infinity);
  let prev = 0;
  return timed.map(({ t, m }) => {
    const rel = Math.max(prev, t - t0); // keep order monotonic
    prev = rel;
    return { t: rel, channel: m.channel, data: m.data };
  });
}

export function replaySocket(frames: Frame[], opts: ReplayOptions = {}): WebSocketCtor {
  const timers = opts.timers ?? realTimers;
  const speed = opts.speed ?? 1;
  const loop = opts.loop ?? true;
  if (!(speed > 0)) throw new RangeError("speed must be > 0");
  const duration = frames.length ? (frames[frames.length - 1] as Frame).t : 0;

  return class ReplaySocket implements WebSocketLike {
    readyState = 0;
    onopen: WebSocketLike["onopen"] = null;
    onclose: WebSocketLike["onclose"] = null;
    onerror: WebSocketLike["onerror"] = null;
    onmessage: WebSocketLike["onmessage"] = null;
    /** Channels the client subscribed to. Frames for other channels are not delivered. */
    readonly channels = new Set<string>();
    private timer: unknown = null;
    private i = 0;
    private lap = 0;

    constructor(readonly url: string) {
      this.timer = timers.setTimeout(() => {
        this.readyState = 1;
        this.onopen?.({});
        this.schedule();
      }, opts.openDelayMs ?? 0);
    }

    send(data: string): void {
      if (this.readyState !== 1) throw new Error("not open");
      const m = JSON.parse(data) as { method: string; subscription?: { type: string } };
      if (m.method === "ping") return this.deliver({ channel: "pong" });
      if (!m.subscription) return;
      const ch = channelOf(m.subscription);
      if (m.method === "subscribe") {
        this.channels.add(ch);
        this.deliver({ channel: "subscriptionResponse", data: m });
      } else if (m.method === "unsubscribe") this.channels.delete(ch);
    }

    close(code = 1000, reason = ""): void {
      if (this.readyState === 3) return;
      timers.clearTimeout(this.timer);
      this.readyState = 3;
      this.onclose?.({ code, reason });
    }

    private deliver(m: object): void {
      this.onmessage?.({ data: JSON.stringify(m) });
    }

    private schedule(): void {
      if (this.readyState !== 1) return;
      if (this.i >= frames.length) {
        if (!loop || frames.length === 0) return;
        this.i = 0;
        this.lap++;
      }
      const f = frames[this.i] as Frame;
      const at = this.lap * (duration + 1000) + f.t; // 1 s gap between laps
      const prev = this.i > 0 ? this.lap * (duration + 1000) + (frames[this.i - 1] as Frame).t : this.lap > 0 ? (this.lap - 1) * (duration + 1000) + duration : 0;
      const wait = Math.max(0, (at - prev) / speed);
      this.timer = timers.setTimeout(() => {
        this.i++;
        if (this.channels.has(f.channel)) this.deliver({ channel: f.channel, data: f.data });
        this.schedule();
      }, wait);
    }
  };
}
