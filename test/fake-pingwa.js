'use strict';

const http = require('node:http');

const KEY = 'pw_test_0000000000000000';
const NEW_KEY = 'pw_test_1111111111111111';

/**
 * A small pingwa for the tests: the parts of the public API that the adapter uses, with
 * the rules that matter: a tap goes to one listener once, an answer stays readable, one
 * Idempotency-Key sends once.
 */
class FakePingwa {
    /** @param {{scale?: number}} [options] `scale` 0.01 makes a wait of 25 seconds 250 ms */
    constructor({ scale = 1 } = {}) {
        this.scale = scale;
        this.keys = new Set([KEY]);
        /** pingwa's clock minus the clock of this computer */
        this.clockOffset = 0;
        this.me = {
            account_id: 'acc1',
            phone: '+********0002',
            plan: 'free',
            active: true,
            window_open: true,
            usage: {
                paid_used: 2,
                paid_quota: 10,
                total_used: 7,
                quota_reason: 'country_rate',
                quota_market_name: 'Germany',
            },
        };
        this.members = [];
        this.sent = [];
        this.questions = new Map();
        this.replies = new Map();
        this.inbox = [];
        this.actions = [];
        this.events = [];
        this.results = [];
        this.guests = [];
        this.registrations = new Map();
        this.requests = [];
        this.idempotent = new Map();
        /** @type {{match: string, answer: any, times: number}[]} */
        this.overrides = [];
        this.counter = 0;
        this.wakers = new Set();
        this.server = http.createServer((req, res) => void this.serve(req, res));
    }

    async start() {
        await new Promise(resolve => this.server.listen(0, '127.0.0.1', () => resolve(undefined)));
        // @ts-expect-error a TCP server has a port
        this.url = `http://127.0.0.1:${this.server.address().port}`;
        return this;
    }

    async stop() {
        const closed = new Promise(resolve => this.server.close(resolve));
        this.server.closeAllConnections();
        await closed;
    }

    now() {
        return Date.now() + this.clockOffset;
    }

    iso(ms = this.now()) {
        return new Date(ms).toISOString();
    }

    id(prefix) {
        this.counter += 1;
        return `${prefix}${this.counter}`;
    }

    /**
     * The next answers to "METHOD /path": {status, body, headers}, a function of the
     * request, or 'drop' to cut the connection.
     */
    override(match, answer, times = 1) {
        this.overrides.push({ match, answer, times });
    }

    calls(match) {
        return this.requests.filter(({ route }) => route === match);
    }

    wake() {
        for (const waker of [...this.wakers]) {
            waker();
        }
    }

    // ---------------------------------------------------- what a person does

    write(text, extra = {}) {
        const message = {
            id: this.id('in'),
            body: text,
            button_id: null,
            created_at: this.iso(),
            from: null,
            ...extra,
        };
        this.inbox.push(message);
        this.wake();
        return message;
    }

    /**
     * @param {string} questionId the question
     * @param {{button?: number, text?: string, at?: number, name?: string, inbox?: boolean}} [options] the answer
     */
    answer(questionId, { button, text, at = this.now(), name, inbox = true } = {}) {
        const question = this.questions.get(questionId);
        const reply = {
            answer_id: this.id('ans'),
            text: text ?? question.buttons?.[button ?? -1] ?? '',
            button_id: button === undefined ? null : `b${button}`,
            created_at: this.iso(at),
        };
        this.replies.set(questionId, { answered: true, reply, ...(name ? { answered_by: { name } } : {}) });
        if (inbox) {
            this.write(reply.text, { id: reply.answer_id, button_id: reply.button_id, created_at: reply.created_at });
        }
    }

    tap(action, { age = 0, actor = { role: 'owner', name: 'me' }, runId = this.id('run') } = {}) {
        this.events.push({ run_id: runId, action_id: action.id, label: action.label, actor, at: this.now() - age });
        this.wake();
        return runId;
    }

    verify() {
        for (const registration of this.registrations.values()) {
            registration.status = 'verified';
        }
    }

    // ---------------------------------------------------- HTTP

    async serve(req, res) {
        const url = new URL(req.url, 'http://fake');
        const chunks = [];
        for await (const chunk of req) {
            chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks);
        const isJson = String(req.headers['content-type']).startsWith('application/json');
        const request = {
            method: req.method,
            path: url.pathname,
            route: `${req.method} ${url.pathname}`,
            query: Object.fromEntries(url.searchParams),
            headers: req.headers,
            raw,
            json: isJson ? JSON.parse(raw.toString()) : null,
        };
        this.requests.push(request);
        let answer;
        try {
            answer = await this.answerTo(request, req);
        } catch (err) {
            answer = { status: 500, body: { detail: err.message } };
        }
        if (answer === 'drop') {
            req.socket.destroy();
            return;
        }
        const { status = 200, body = {}, headers = {} } = answer;
        res.writeHead(status, {
            'content-type': 'application/json',
            date: new Date(this.now()).toUTCString(),
            ...headers,
        });
        res.end(typeof body === 'string' ? body : JSON.stringify(body));
    }

    async answerTo(request, req) {
        const override = this.overrides.find(({ match, times }) => times > 0 && match === request.route);
        if (override) {
            override.times -= 1;
            return typeof override.answer === 'function' ? override.answer(request) : override.answer;
        }
        const refuse = (status, error, extra = {}) => ({
            status,
            body: { detail: { error, message: error, ...extra } },
        });
        const { method, path, json } = request;
        const parts = path.split('/').slice(2);

        if (parts[0] === 'registrations') {
            return this.registration(request, parts, refuse);
        }
        if (!this.keys.has(String(request.headers.authorization).replace('Bearer ', ''))) {
            return refuse(401, 'invalid_key');
        }
        if (path === '/v1/me') {
            return { body: this.me };
        }
        if (path === '/v1/team') {
            return { body: { members: this.members } };
        }
        if (path === '/v1/notify' || path === '/v1/ask') {
            const key = String(request.headers['idempotency-key']);
            if (!this.idempotent.has(key)) {
                this.idempotent.set(key, this.post(path, request));
            }
            return this.idempotent.get(key);
        }
        if (parts[0] === 'messages') {
            const reply = this.replies.get(parts[1]);
            if (reply) {
                return { body: reply };
            }
            return this.questions.has(parts[1]) ? refuse(408, 'no_reply_yet') : refuse(404, 'message_not_found');
        }
        if (path === '/v1/inbox') {
            const since = Date.parse(request.query.since);
            const read = () => this.inbox.filter(({ created_at: at }) => Date.parse(at) > since);
            const messages = await this.poll(read, Number(request.query.wait), req);
            return { body: { messages, cursor: messages.at(-1)?.created_at || request.query.since } };
        }
        if (path === '/v1/actions/events') {
            const taken = await this.poll(() => this.events.splice(0), Number(request.query.wait), req);
            const events = taken.map(({ at, ...event }) => ({
                ...event,
                expires_at: this.iso(at + 60_000),
                take_deadline: this.iso(at + 15_000),
            }));
            return { body: { events } };
        }
        if (parts[0] === 'actions' && parts[1] === 'events') {
            if (this.results.some(({ runId }) => runId === parts[2])) {
                return refuse(409, 'result_already_sent');
            }
            this.results.push({ runId: parts[2], ...json });
            this.wake();
            return { body: { ok: true } };
        }
        if (parts[0] === 'actions') {
            return this.action(method, parts[1], json, refuse);
        }
        if (parts[0] === 'guests') {
            return this.guest(method, parts[1], json, refuse);
        }
        return refuse(404, 'not_found');
    }

    /** Waits like a long poll, until there is something, the time is over or the caller is gone. */
    async poll(read, seconds, req) {
        const end = Date.now() + seconds * 1000 * this.scale;
        for (;;) {
            if (req.socket.destroyed) {
                return [];
            }
            const found = read();
            const left = end - Date.now();
            if (found.length || left <= 0) {
                return found;
            }
            await new Promise(resolve => {
                const done = () => {
                    clearTimeout(timer);
                    this.wakers.delete(done);
                    req.socket.off('close', done);
                    resolve(undefined);
                };
                const timer = setTimeout(done, left);
                this.wakers.add(done);
                req.socket.once('close', done);
            });
        }
    }

    post(path, request) {
        const fields = request.json || { multipart: request.raw };
        const id = this.id('msg');
        this.sent.push({ path, id, ...fields });
        this.wake();
        if (path === '/v1/ask') {
            this.questions.set(id, fields);
            return { body: { message_id: id, answered: false, reply: null } };
        }
        if (Array.isArray(fields.to) || fields.to === 'team') {
            const recipients = (fields.to === 'team' ? [{ id: 'me' }, ...this.members] : fields.to).map(to => ({
                member_id: to.id || to,
                message_id: this.id('msg'),
            }));
            return { status: 202, body: { group_id: id, recipients, skipped: [] } };
        }
        return { status: 202, body: { id, status: 'queued' } };
    }

    registration({ method, headers }, parts, refuse) {
        if (method === 'POST' && parts.length === 1) {
            const id = this.id('reg');
            this.registrations.set(id, { status: 'pending', token: `token-${id}` });
            return {
                status: 201,
                body: {
                    id,
                    claim_token: `token-${id}`,
                    wa_link: `https://wa.me/10000000000?text=verify%20${id}`,
                    expires_at: this.iso(this.now() + 1_800_000),
                    status: 'pending',
                },
            };
        }
        const registration = this.registrations.get(parts[1]);
        if (!registration || registration.token !== headers['x-claim-token']) {
            return refuse(404, 'not_found');
        }
        if (parts[2] !== 'claim') {
            return { body: { status: registration.status } };
        }
        if (registration.status !== 'verified') {
            return refuse(410, 'already_claimed');
        }
        registration.status = 'claimed';
        this.keys.add(NEW_KEY);
        return { body: { api_key: NEW_KEY } };
    }

    action(method, id, json, refuse) {
        const action = this.actions.find(a => a.id === id);
        const taken =
            json?.label && this.actions.some(a => a.label.toLowerCase() === json.label.toLowerCase() && a !== action);
        if (taken) {
            return refuse(409, 'label_taken');
        }
        if (method === 'GET') {
            return { body: { actions: this.actions } };
        }
        if (method === 'POST') {
            const created = { id: this.id('act'), kind: 'trigger', target_url: null, active: true, ...json };
            this.actions.push(created);
            return { status: 201, body: created };
        }
        if (!action) {
            return refuse(404, 'action_not_found');
        }
        if (method === 'DELETE') {
            this.actions.splice(this.actions.indexOf(action), 1);
            return { body: { deleted: true } };
        }
        return { body: Object.assign(action, json) };
    }

    guest(method, id, json, refuse) {
        if (method === 'GET') {
            return { body: { guests: this.guests } };
        }
        if (method === 'POST') {
            const guest = { id: this.id('gst'), status: 'invited', ...json };
            this.guests.push(guest);
            return { status: 201, body: { guest, link: `https://wa.me/10000000000?text=join%20${guest.id}` } };
        }
        const guest = this.guests.find(g => g.id === id);
        if (!guest) {
            return refuse(404, 'guest_not_found');
        }
        guest.status = 'removed';
        return { body: { removed: true } };
    }
}

module.exports = { FakePingwa, KEY, NEW_KEY };
