// A tiny client-side throttle: requests leave at least `minIntervalMs` apart, in call order.
// Hyperliquid limits info calls per IP by weight; spacing them is the polite default for a dashboard.

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const realClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export class Throttle {
  private next = 0;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    readonly minIntervalMs: number,
    private readonly clock: Clock = realClock,
  ) {
    if (!(minIntervalMs >= 0)) throw new RangeError("minIntervalMs must be >= 0");
  }

  /** Resolves when the caller may send its request. Calls are served in order. */
  wait(): Promise<void> {
    const turn = this.chain.then(async () => {
      const now = this.clock.now();
      const at = Math.max(now, this.next);
      this.next = at + this.minIntervalMs;
      if (at > now) await this.clock.sleep(at - now);
    });
    this.chain = turn;
    return turn;
  }
}
