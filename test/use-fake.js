'use strict';

/**
 * Loaded before the adapter with `node --require`: sends its pingwa requests to PINGWA_FAKE_URL.
 * The adapter itself has no such switch, because its key goes to that address.
 */
const { DEFAULT_API_BASE } = require('../lib/client');

const real = globalThis.fetch;
const target = process.env.PINGWA_FAKE_URL;

if (target) {
    globalThis.fetch = (input, init) => {
        const url = String(input);
        return real(url.startsWith(`${DEFAULT_API_BASE}/`) ? target + url.slice(DEFAULT_API_BASE.length) : input, init);
    };
}
