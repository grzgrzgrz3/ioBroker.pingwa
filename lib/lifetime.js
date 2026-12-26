'use strict';

/**
 * Every timer and the abort signal of one running instance. After end() nothing of it
 * runs: timers are cleared, waits return and requests that use the signal stop.
 */
class Lifetime {
    /**
     * @param {{setTimeout: (run: () => void, ms: number) => any, clearTimeout: (timer: any) => void}} timers
     *   the timer functions of the adapter
     */
    constructor(timers) {
        this.timers = timers;
        this.controller = new AbortController();
        /** @type {Set<() => void>} */
        this.pending = new Set();
    }

    /** The signal that aborts when the instance stops. */
    get signal() {
        return this.controller.signal;
    }

    /** True after end(). */
    get ended() {
        return this.controller.signal.aborted;
    }

    /**
     * Runs a function once, later.
     *
     * @param {number} ms the delay
     * @param {() => void} run the function
     * @returns {() => void} cancels it
     */
    after(ms, run) {
        if (this.ended) {
            return () => {};
        }
        const timer = this.timers.setTimeout(() => {
            this.pending.delete(cancel);
            run();
        }, ms);
        const cancel = () => {
            this.pending.delete(cancel);
            this.timers.clearTimeout(timer);
        };
        this.pending.add(cancel);
        return cancel;
    }

    /**
     * Waits. Returns early, without an error, when the instance stops.
     *
     * @param {number} ms the time to wait
     * @returns {Promise<void>}
     */
    sleep(ms) {
        return new Promise(resolve => {
            if (this.ended) {
                resolve();
                return;
            }
            const done = () => {
                cancel();
                this.signal.removeEventListener('abort', done);
                resolve();
            };
            const cancel = this.after(ms, done);
            this.signal.addEventListener('abort', done);
        });
    }

    /** Stops everything. */
    end() {
        this.controller.abort();
        for (const cancel of [...this.pending]) {
            cancel();
        }
    }
}

module.exports = { Lifetime };
