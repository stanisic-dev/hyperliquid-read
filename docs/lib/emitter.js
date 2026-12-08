export class Emitter {
    map = new Map();
    on(type, fn) {
        let set = this.map.get(type);
        if (!set)
            this.map.set(type, (set = new Set()));
        set.add(fn);
        return () => this.off(type, fn);
    }
    off(type, fn) {
        this.map.get(type)?.delete(fn);
    }
    emit(type, payload) {
        const set = this.map.get(type);
        if (!set)
            return;
        for (const fn of [...set]) {
            try {
                fn(payload);
            }
            catch (error) {
                if (type === "listenererror")
                    throw error;
                this.emit("listenererror", { type, error });
            }
        }
    }
}
