'use strict';

const FIRST_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 60_000;
/** After a refusal that only a new key fixes: doubles from the first to the second. */
const FIRST_REFUSED_MS = 300_000;
const MAX_REFUSED_MS = 3_600_000;
/** An empty answer faster than this did not wait: pause, never spin. */
const MIN_ROUND_MS = 1_000;

/**
 * Up to half as much again, so that many installs do not come back in the same second.
 *
 * @param {number} ms the pause
 * @param {() => number} random a number from 0 to 1
 * @returns {number} the longer pause
 */
function spread(ms, random = Math.random) {
    return Math.round(ms * (1 + random() / 2));
}

/**
 * Runs a round for ever, until the lifetime ends. A round is one long poll plus the
 * handling of what it returned. Errors back off and never end the loop.
 */
class LongPoll {
    /**
     * @param {() => Promise<void>} round one round
     * @param {{lifetime: import('./lifetime').Lifetime, failed?: (err: any) => void, worked?: () => void,
     *   random?: () => number, now?: () => number}} options `failed` and `worked` hear of each round
     */
    constructor(round, { lifetime, failed = () => {}, worked = () => {}, random = Math.random, now = Date.now }) {
        this.round = round;
        this.lifetime = lifetime;
        this.failed = failed;
        this.worked = worked;
        this.random = random;
        this.now = now;
    }

    /** @returns {Promise<void>} ends with the lifetime */
    async run() {
        let backoff = FIRST_BACKOFF_MS;
        let refused = FIRST_REFUSED_MS;
        while (!this.lifetime.ended) {
            const started = this.now();
            try {
                await this.round();
                if (this.lifetime.ended) {
                    return;
                }
                backoff = FIRST_BACKOFF_MS;
                refused = FIRST_REFUSED_MS;
                this.worked();
                if (this.now() - started < MIN_ROUND_MS) {
                    await this.lifetime.sleep(MIN_ROUND_MS);
                }
            } catch (err) {
                if (this.lifetime.ended) {
                    return;
                }
                this.failed(err);
                let pause;
                if (err.status === 401 || err.status === 403) {
                    pause = refused;
                    refused = Math.min(refused * 2, MAX_REFUSED_MS);
                } else if (err.retryAfter) {
                    pause = err.retryAfter * 1000;
                } else {
                    pause = backoff;
                    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
                }
                await this.lifetime.sleep(spread(pause, this.random));
            }
        }
    }
}

module.exports = { LongPoll, spread };
