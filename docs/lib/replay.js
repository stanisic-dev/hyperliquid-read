import { realTimers, channelOf } from "./ws.js";
/** Build frames from messages that carry their own time (`data.time`, or the last trade's `time`). */
export function framesFromMessages(msgs) {
    const timeOf = (m) => {
        const d = m.data;
        if (Array.isArray(d))
            return d[d.length - 1]?.time;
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
export function replaySocket(frames, opts = {}) {
    const timers = opts.timers ?? realTimers;
    const speed = opts.speed ?? 1;
    const loop = opts.loop ?? true;
    if (!(speed > 0))
        throw new RangeError("speed must be > 0");
    const duration = frames.length ? frames[frames.length - 1].t : 0;
    return class ReplaySocket {
        url;
        readyState = 0;
        onopen = null;
        onclose = null;
        onerror = null;
        onmessage = null;
        /** Channels the client subscribed to. Frames for other channels are not delivered. */
        channels = new Set();
        timer = null;
        i = 0;
        lap = 0;
        constructor(url) {
            this.url = url;
            this.timer = timers.setTimeout(() => {
                this.readyState = 1;
                this.onopen?.({});
                this.schedule();
            }, opts.openDelayMs ?? 0);
        }
        send(data) {
            if (this.readyState !== 1)
                throw new Error("not open");
            const m = JSON.parse(data);
            if (m.method === "ping")
                return this.deliver({ channel: "pong" });
            if (!m.subscription)
                return;
            const ch = channelOf(m.subscription);
            if (m.method === "subscribe") {
                this.channels.add(ch);
                this.deliver({ channel: "subscriptionResponse", data: m });
            }
            else if (m.method === "unsubscribe")
                this.channels.delete(ch);
        }
        close(code = 1000, reason = "") {
            if (this.readyState === 3)
                return;
            timers.clearTimeout(this.timer);
            this.readyState = 3;
            this.onclose?.({ code, reason });
        }
        deliver(m) {
            this.onmessage?.({ data: JSON.stringify(m) });
        }
        schedule() {
            if (this.readyState !== 1)
                return;
            if (this.i >= frames.length) {
                if (!loop || frames.length === 0)
                    return;
                this.i = 0;
                this.lap++;
            }
            const f = frames[this.i];
            const at = this.lap * (duration + 1000) + f.t; // 1 s gap between laps
            const prev = this.i > 0 ? this.lap * (duration + 1000) + frames[this.i - 1].t : this.lap > 0 ? (this.lap - 1) * (duration + 1000) + duration : 0;
            const wait = Math.max(0, (at - prev) / speed);
            this.timer = timers.setTimeout(() => {
                this.i++;
                if (this.channels.has(f.channel))
                    this.deliver({ channel: f.channel, data: f.data });
                this.schedule();
            }, wait);
        }
    };
}
