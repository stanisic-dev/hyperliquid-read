// A tiny client-side throttle: requests leave at least `minIntervalMs` apart, in call order.
// Hyperliquid limits info calls per IP by weight; spacing them is the polite default for a dashboard.
export const realClock = {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};
export class Throttle {
    minIntervalMs;
    clock;
    next = 0;
    chain = Promise.resolve();
    constructor(minIntervalMs, clock = realClock) {
        this.minIntervalMs = minIntervalMs;
        this.clock = clock;
        if (!(minIntervalMs >= 0))
            throw new RangeError("minIntervalMs must be >= 0");
    }
    /** Resolves when the caller may send its request. Calls are served in order. */
    wait() {
        const turn = this.chain.then(async () => {
            const now = this.clock.now();
            const at = Math.max(now, this.next);
            this.next = at + this.minIntervalMs;
            if (at > now)
                await this.clock.sleep(at - now);
        });
        this.chain = turn;
        return turn;
    }
}
