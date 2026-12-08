// Minimal typed event emitter. A listener that throws is reported on "listenererror" and does not stop the others.
export type Listener<T> = (payload: T) => void;

export class Emitter<E extends Record<string, unknown>> {
  private readonly map = new Map<keyof E, Set<Listener<never>>>();

  on<K extends keyof E>(type: K, fn: Listener<E[K]>): () => void {
    let set = this.map.get(type);
    if (!set) this.map.set(type, (set = new Set()));
    set.add(fn as Listener<never>);
    return () => this.off(type, fn);
  }

  off<K extends keyof E>(type: K, fn: Listener<E[K]>): void {
    this.map.get(type)?.delete(fn as Listener<never>);
  }

  protected emit<K extends keyof E>(type: K, payload: E[K]): void {
    const set = this.map.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        (fn as Listener<E[K]>)(payload);
      } catch (error) {
        if (type === "listenererror") throw error;
        this.emit("listenererror" as K, { type, error } as E[K]);
      }
    }
  }
}
