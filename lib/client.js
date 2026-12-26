'use strict';

const { randomUUID } = require('node:crypto');

const DEFAULT_API_BASE = 'https://pingwa.dev';
/** The signup tag of this adapter. */
const JOIN_TAG = 'iobroker';
const ID = /^[A-Za-z0-9_-]{1,64}$/;

const REQUEST_TIMEOUT_MS = 20_000;
const IMAGE_TIMEOUT_MS = 60_000;
/** Added to a long poll's own wait, so the request outlives the server's wait. */
const WAIT_MARGIN_MS = 10_000;
const POLL_WAIT_S = 25;
const RETRY_DELAY_MS = 2_000;
/** A slower answer says nothing about the time now: this computer may have slept meanwhile. */
const CLOCK_MAX_TRIP_MS = 5_000;
/** What an HTTP header can carry without a space. */
const KEY = /^[\x21-\x7e]+$/;

/**
 * A refused or failed pingwa call. `code` is pingwa's error code, or `network`,
 * `aborted`, `invalid_id`, `invalid_request`, `http_<status>`.
 */
class PingwaError extends Error {
    /**
     * @param {string} code the error code
     * @param {string} [message] what pingwa said
     * @param {{status?: number, fields?: Record<string, any>, retryAfter?: number | null}} [details] the rest
     */
    constructor(code, message, { status = 0, fields = {}, retryAfter = null } = {}) {
        super(message || code);
        this.name = 'PingwaError';
        this.code = code;
        this.status = status;
        this.fields = fields;
        this.retryAfter = retryAfter;
    }
}

/**
 * pingwa answers {detail: {error, message}}, a list of field errors, or a flat body.
 *
 * @param {any} body the parsed answer
 * @returns {Record<string, any>} the fields of the error
 */
function errorFields(body) {
    if (!body || typeof body !== 'object') {
        return {};
    }
    if (!('detail' in body)) {
        return body;
    }
    const { detail } = body;
    if (typeof detail === 'string') {
        return { message: detail };
    }
    if (Array.isArray(detail)) {
        const message = detail
            .map(d => d?.msg)
            .filter(Boolean)
            .join('; ');
        return { error: 'invalid_request', message };
    }
    return detail || {};
}

/**
 * @param {Headers} headers of an answer
 * @returns {number | null} seconds, at most an hour
 */
function retryAfterSeconds(headers) {
    const seconds = Number.parseInt(headers.get('retry-after') || '', 10);
    return Number.isFinite(seconds) ? Math.min(Math.max(seconds, 0), 3600) : null;
}

/**
 * @param {unknown} id an id for a path
 * @returns {string} the same id, when it cannot change the path
 */
function pathId(id) {
    if (typeof id !== 'string' || !ID.test(id)) {
        throw new PingwaError('invalid_id', 'Not a pingwa id');
    }
    return id;
}

/**
 * Drops undefined, null and "" so the body says only what the caller set.
 *
 * @param {Record<string, any>} object the fields
 * @returns {Record<string, any>} the fields with a value
 */
function compact(object) {
    return Object.fromEntries(
        Object.entries(object).filter(([, value]) => value !== undefined && value !== null && value !== ''),
    );
}

/**
 * @param {Record<string, any>} message the fields, `image` as {data, contentType, filename}
 * @returns {FormData} the form
 */
function multipart({ image, ...fields }) {
    const form = new FormData();
    for (const [name, value] of Object.entries(fields)) {
        for (const item of [value].flat()) {
            form.append(name, item);
        }
    }
    form.append('image', new Blob([image.data], { type: image.contentType }), image.filename);
    return form;
}

/** Every call to the pingwa API. */
class PingwaClient {
    /**
     * @param {{apiKey?: string, userAgent: string, lifetime: import('./lifetime').Lifetime, apiBase?: string,
     *   fetch?: typeof globalThis.fetch, now?: () => number, uptime?: () => number, retryDelayMs?: number}} options
     *   `now` is the wall clock, `uptime` a clock that nobody can set
     */
    constructor({
        apiKey,
        userAgent,
        lifetime,
        apiBase = DEFAULT_API_BASE,
        fetch = globalThis.fetch,
        now = Date.now,
        uptime = () => performance.now(),
        retryDelayMs = RETRY_DELAY_MS,
    }) {
        this.apiKey = apiKey;
        this.userAgent = userAgent;
        this.lifetime = lifetime;
        this.apiBase = apiBase.replace(/\/+$/, '');
        this.fetch = fetch;
        this.now = now;
        this.uptime = uptime;
        this.retryDelayMs = retryDelayMs;
        /** @type {{server: number, wall: number, uptime: number} | null} */
        this.clock = null;
    }

    /**
     * pingwa's clock. The wall clock of this computer can be wrong or jump, and the uptime
     * stands still while it sleeps: the later of the two never makes an old tap look new.
     *
     * @returns {number} milliseconds since 1970
     */
    serverNow() {
        if (!this.clock) {
            return this.now();
        }
        const { server, wall, uptime } = this.clock;
        return Math.round(server + Math.max(this.now() - wall, this.uptime() - uptime));
    }

    /**
     * @param {Headers} headers of an answer
     * @param {number} wall the wall clock when the request left
     * @param {number} uptime the uptime when the request left
     */
    readClock(headers, wall, uptime) {
        const server = Date.parse(headers.get('date') || '');
        const trip = Math.max(Math.abs(this.now() - wall), this.uptime() - uptime);
        if (Number.isFinite(server) && trip < CLOCK_MAX_TRIP_MS) {
            this.clock = { server, wall: this.now(), uptime: this.uptime() };
        }
    }

    /**
     * One HTTP call. Its timer and its abort listener are gone when it ends.
     *
     * @param {string} method the HTTP method
     * @param {string} path the path, from /v1
     * @param {{query?: Record<string, any>, body?: any, form?: FormData, headers?: Record<string, string>,
     *   timeoutMs?: number}} [options] what to send
     * @returns {Promise<any>} the parsed answer
     */
    async request(method, path, { query, body, form, headers, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
        if (this.lifetime.ended) {
            throw new PingwaError('aborted');
        }
        if (this.apiKey && !KEY.test(this.apiKey)) {
            // fetch would refuse the header, and name the key in its error
            throw new PingwaError('invalid_key', 'The key has a character that no key has', { status: 401 });
        }
        const url = new URL(this.apiBase + path);
        for (const [name, value] of Object.entries(compact(query || {}))) {
            url.searchParams.set(name, value);
        }
        const controller = new AbortController();
        const stop = () => controller.abort();
        let timedOut = false;
        const cancelTimeout = this.lifetime.after(timeoutMs, () => {
            timedOut = true;
            stop();
        });
        this.lifetime.signal.addEventListener('abort', stop);
        const wall = this.now();
        const uptime = this.uptime();
        let response;
        let text;
        try {
            response = await this.fetch(url, {
                method,
                headers: {
                    'User-Agent': this.userAgent,
                    ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
                    ...(body ? { 'Content-Type': 'application/json' } : {}),
                    ...headers,
                },
                body: body ? JSON.stringify(body) : form,
                // the key goes to pingwa only
                redirect: 'error',
                signal: controller.signal,
            });
            this.readClock(response.headers, wall, uptime);
            text = await response.text();
        } catch (err) {
            if (this.lifetime.ended) {
                throw new PingwaError('aborted');
            }
            const reason = err?.cause?.code || err?.message || String(err);
            throw new PingwaError('network', timedOut ? 'timed out' : reason);
        } finally {
            cancelTimeout();
            this.lifetime.signal.removeEventListener('abort', stop);
        }

        let data = null;
        try {
            data = JSON.parse(text);
        } catch {
            // a proxy's page: the status says enough
        }
        if (response.ok) {
            if (!data || typeof data !== 'object') {
                throw new PingwaError('network', 'the answer is not from pingwa');
            }
            return data;
        }
        const fields = errorFields(data);
        throw new PingwaError(fields.error || `http_${response.status}`, fields.message, {
            status: response.status,
            fields,
            retryAfter: retryAfterSeconds(response.headers),
        });
    }

    /**
     * One retry with the same idempotency key: pingwa then never sends twice.
     *
     * @param {string} path the path
     * @param {object} options as for request()
     * @returns {Promise<any>} the answer
     */
    async send(path, options) {
        const headers = { 'Idempotency-Key': randomUUID() };
        try {
            return await this.request('POST', path, { ...options, headers });
        } catch (err) {
            // after this code pingwa answers the same key with a success, but the message never left
            const lost = err.code === 'delivery_enqueue_failed';
            if (lost || (err.code !== 'network' && err.status < 500)) {
                throw err;
            }
            await this.lifetime.sleep(this.retryDelayMs);
            return this.request('POST', path, { ...options, headers });
        }
    }

    /**
     * @param {Record<string, any>} message text, to, priority, image
     * @returns {Promise<any>} the answer
     */
    notify({ image, ...fields }) {
        const message = compact(fields);
        return image
            ? this.send('/v1/notify', { form: multipart({ ...message, image }), timeoutMs: IMAGE_TIMEOUT_MS })
            : this.send('/v1/notify', { body: message });
    }

    /**
     * Posts a question and does not wait for its answer.
     *
     * @param {Record<string, any>} question text, buttons, to, priority
     * @returns {Promise<any>} the answer, with message_id
     */
    ask(question) {
        return this.send('/v1/ask', { body: { ...compact(question), timeout: 0, timeout_ok: true } });
    }

    /**
     * @param {string} messageId the id of a question
     * @returns {Promise<any>} its answer, or null while there is none
     */
    async reply(messageId) {
        try {
            return await this.request('GET', `/v1/messages/${pathId(messageId)}/reply`, { query: { wait: 0 } });
        } catch (err) {
            if (err.status === 408) {
                return null;
            }
            throw err;
        }
    }

    /**
     * @param {{since?: string, wait?: number}} options where to start, and how long to wait
     * @returns {Promise<any>} messages and the next cursor
     */
    inbox({ since, wait = POLL_WAIT_S }) {
        return this.request('GET', '/v1/inbox', {
            query: { since, wait, limit: 100 },
            timeoutMs: wait * 1000 + WAIT_MARGIN_MS,
        });
    }

    /** @returns {Promise<any>} the taps that waited for a listener */
    actionEvents() {
        return this.request('GET', '/v1/actions/events', {
            query: { wait: POLL_WAIT_S },
            timeoutMs: POLL_WAIT_S * 1000 + WAIT_MARGIN_MS,
        });
    }

    /**
     * @param {string} runId the run of a tap
     * @param {{ok: boolean, reply?: string}} result what happened
     * @returns {Promise<any>} the answer
     */
    async actionResult(runId, result) {
        return this.request('POST', `/v1/actions/events/${pathId(runId)}/result`, {
            body: compact(result),
            timeoutMs: 10_000,
        });
    }

    /** @returns {Promise<any>} the account */
    me() {
        return this.request('GET', '/v1/me');
    }

    /**
     * Reads pingwa's clock again. Before something acts on a time, this must work: a computer
     * that was paused does not know it, and an old tap would look new.
     *
     * @returns {Promise<any>} the account, as from me()
     */
    async measureClock() {
        const before = this.clock;
        const me = await this.me();
        if (this.clock === before) {
            throw new PingwaError('network', 'the answer was too slow to read the clock');
        }
        return me;
    }

    /** @returns {Promise<any[]>} the people of the account */
    async team() {
        return (await this.request('GET', '/v1/team')).members || [];
    }

    /** @returns {Promise<any[]>} the menu buttons */
    async actions() {
        return (await this.request('GET', '/v1/actions')).actions || [];
    }

    /**
     * @param {Record<string, any>} fields label, confirm, reply_ok
     * @returns {Promise<any>} the new menu button
     */
    createAction(fields) {
        return this.request('POST', '/v1/actions', { body: compact(fields) });
    }

    /**
     * @param {string} id a menu button
     * @param {Record<string, any>} fields what to change
     * @returns {Promise<any>} the menu button
     */
    async updateAction(id, fields) {
        return this.request('PATCH', `/v1/actions/${pathId(id)}`, { body: fields });
    }

    /**
     * @param {string} id a menu button
     * @returns {Promise<any>} the answer
     */
    async deleteAction(id) {
        return this.request('DELETE', `/v1/actions/${pathId(id)}`);
    }

    /** @returns {Promise<any[]>} the guests */
    async guests() {
        return (await this.request('GET', '/v1/guests')).guests || [];
    }

    /**
     * @param {Record<string, any>} fields name, actions, expires_at
     * @returns {Promise<any>} the guest and the invite link
     */
    createGuest(fields) {
        return this.request('POST', '/v1/guests', { body: compact(fields) });
    }

    /**
     * @param {string} id a guest
     * @returns {Promise<any>} the answer
     */
    async deleteGuest(id) {
        return this.request('DELETE', `/v1/guests/${pathId(id)}`);
    }

    /** @returns {Promise<any>} a registration: id, claim_token, wa_link, qr_png */
    register() {
        return this.request('POST', '/v1/registrations', { body: { key_name: JOIN_TAG, tag: JOIN_TAG } });
    }

    /**
     * @param {string} id a registration
     * @param {string} claimToken its secret
     * @returns {Promise<any>} its status
     */
    async registration(id, claimToken) {
        return this.request('GET', `/v1/registrations/${pathId(id)}`, { headers: { 'X-Claim-Token': claimToken } });
    }

    /**
     * @param {string} id a verified registration
     * @param {string} claimToken its secret
     * @returns {Promise<any>} the api_key, shown once
     */
    async claim(id, claimToken) {
        return this.request('POST', `/v1/registrations/${pathId(id)}/claim`, {
            headers: { 'X-Claim-Token': claimToken },
        });
    }
}

module.exports = { PingwaClient, PingwaError, DEFAULT_API_BASE, JOIN_TAG };
