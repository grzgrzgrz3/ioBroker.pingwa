'use strict';

const { UserError, userError, skippedText } = require('./errors');
const { LongPoll, spread } = require('./longpoll');
const { findRecipient } = require('./recipients');
const { readStatus } = require('./status');

const TEXT_MAX = 1024;
/** pingwa adds a "reply to this message" line to some questions. */
const QUESTION_MAX = 980;
const ANSWER_MAX = 20;
const ANSWERS_MAX = 3;
/** A late answer must not open a door: an older one starts nothing. */
const FRESH_MS = 10 * 60_000;
const QUESTION_TTL_MS = 7 * 86_400_000;
const QUESTIONS_MAX = 50;
const DEFAULT_WAIT_S = 60;
const MAX_WAIT_S = 3600;
/** The answer can reach the inbox just before pingwa links it to its question. */
const SETTLE_AGAIN_MS = 5_000;
/** The same, after an error. */
const SETTLE_FAILED_MS = 60_000;
const REFRESH_SOON_MS = 3_000;
const REFRESH_MS = 3_600_000;
const PEOPLE_MS = 60_000;

/**
 * @typedef {{id: string, name: string, question: string, text: string, index: number, from: string, at: number,
 *   askedAt: number, late: boolean}} Answer
 */

/**
 * @param {string} text a text
 * @param {number} max the most characters
 * @returns {string} the text, cut with "…" when it is longer
 */
function cut(text, max) {
    if (text.length <= max) {
        return text;
    }
    // never leave half an emoji: pingwa refuses such a text
    return `${text.slice(0, max - 1).replace(/[\ud800-\udbff]$/, '')}…`;
}

/**
 * @param {unknown} value what a script gave
 * @returns {string | undefined} pingwa's priority, undefined for its default
 */
function priorityOf(value) {
    const text = String(value ?? '').toLowerCase();
    if (text === 'urgent' || text === 'high' || Number(text) > 0) {
        return 'urgent';
    }
    if (text === 'low' || Number(text) < 0) {
        return 'low';
    }
    return text === 'normal' ? 'normal' : undefined;
}

/** One pingwa number: what it sends, asks and hears back. */
class Account {
    /**
     * @param {{client: import('./client').PingwaClient, store: import('./store').Store,
     *   lifetime: import('./lifetime').Lifetime, t: import('./i18n').Translate, log: ioBroker.Logger,
     *   defaultRecipient?: string, on: Record<'status' | 'message' | 'answer' | 'missed' | 'limit' | 'connected',
     *   (...args: any[]) => any>}} options `on` hears what happens
     */
    constructor({ client, store, lifetime, t, log, defaultRecipient = '', on }) {
        this.client = client;
        this.store = store;
        this.lifetime = lifetime;
        this.t = t;
        this.log = log;
        this.defaultRecipient = defaultRecipient;
        this.on = on;
        /** @type {ReturnType<typeof readStatus> | null} */
        this.status = null;
        /** @type {Map<string, (answer: Answer | null) => void>} */
        this.waiting = new Map();
        this.settling = Promise.resolve();
        this.failures = 0;
        this.refreshPlanned = false;
        this.settlePlanned = false;
        /** @type {{at: number, list: import('./recipients').Person[]} | null} */
        this.people = null;
        this.inboxPoll = new LongPoll(() => this.pollInbox(), {
            lifetime,
            worked: () => {
                this.failures = 0;
                this.on.connected(true);
            },
            failed: err => this.pollFailed(err),
        });
    }

    /** Runs until the lifetime ends. */
    async run() {
        this.planRefresh();
        // an answer can have come while the adapter was off
        void this.settle();
        await this.inboxPoll.run();
    }

    /**
     * One lost request is normal; the second one in a row, or a refused key, is not.
     *
     * @param {any} err why the poll failed
     */
    pollFailed(err) {
        this.failures += 1;
        this.log.debug(`inbox: ${err.code} ${err.message}`);
        if (this.failures > 1 || err.status === 401 || err.status === 403) {
            this.on.connected(false, userError(err, this.t).message);
        }
    }

    // ------------------------------------------------------------ outgoing

    /**
     * Runs a call that sends something and reads what it means for the account.
     *
     * @param {() => Promise<any>} run the call
     * @returns {Promise<any>} its answer
     */
    async deliver(run) {
        let answer;
        try {
            answer = await run();
        } catch (err) {
            if (err.code === 'quota_exceeded') {
                this.on.limit();
            }
            throw userError(err, this.t);
        }
        this.refreshSoon();
        if (answer.skipped?.length) {
            this.log.warn(`Not delivered to ${skippedText(answer.skipped, this.t)}`);
        }
        return answer;
    }

    /**
     * @param {unknown} value the text of a script
     * @param {number} max the most characters
     * @returns {string} the text to send
     */
    text(value, max) {
        const text = String(value ?? '').trim();
        if (!text) {
            throw new UserError(this.t('err_empty_text'), 'BAD_REQUEST');
        }
        if (text.length > max) {
            this.log.warn(`A text of ${text.length} characters was cut to ${max}`);
        }
        return cut(text, max);
    }

    /**
     * @param {{text: unknown, recipient?: unknown, priority?: unknown, image?: object}} message what to send
     * @returns {Promise<{ok: true, sent: number, id?: string, heldUntil?: string}>} what pingwa did
     */
    async send({ text, recipient, priority, image }) {
        const message = {
            text: this.text(text, TEXT_MAX),
            to: await this.recipient(recipient),
            priority: priorityOf(priority),
            image,
        };
        const answer = await this.deliver(() => this.client.notify(message));
        const id = answer.id || answer.message_id || answer.recipients?.[0]?.message_id;
        return {
            ok: true,
            sent: answer.recipients ? answer.recipients.length : 1,
            ...(id ? { id } : {}),
            ...(answer.status === 'held' ? { heldUntil: answer.held_until } : {}),
        };
    }

    /**
     * Sends a question. Its answer goes to the caller within the wait time, else to `on`.
     *
     * @param {{text: unknown, answers?: unknown, recipient?: unknown, name?: unknown, timeoutSec?: unknown,
     *   priority?: unknown}} question what to ask
     * @param {boolean} wait whether the caller waits
     * @returns {Promise<{id: string, answer: Answer | null}>} null: no answer in time
     */
    async ask({ text, answers, recipient, name, timeoutSec, priority }, wait) {
        const buttons = this.answers(answers);
        const question = {
            name: String(name ?? '').trim(),
            text: this.text(text, QUESTION_MAX),
            buttons,
        };
        const to = await this.recipient(recipient);
        const { message_id: id } = await this.deliver(() =>
            this.client.ask({
                text: question.text,
                buttons: buttons.length ? buttons : undefined,
                to,
                priority: priorityOf(priority),
            }),
        );
        const answer = wait ? this.waitFor(id, timeoutSec) : Promise.resolve(null);
        await this.store.update(data => {
            data.questions.push({ id, ...question, askedAt: this.client.serverNow() });
            if (data.questions.length > QUESTIONS_MAX) {
                const [oldest] = data.questions.splice(0, 1);
                this.waiting.get(oldest.id)?.(null);
                this.log.warn(`More than ${QUESTIONS_MAX} questions are open; the adapter forgot "${oldest.text}"`);
            }
        });
        // somebody can answer before the line above: the inbox then knew no question
        this.settleLater();
        return { id, answer: await answer };
    }

    /**
     * @param {unknown} answers the buttons of a script
     * @returns {string[]} the texts
     */
    answers(answers) {
        const list = (Array.isArray(answers) ? answers : [answers]).map(a => String(a ?? '').trim()).filter(Boolean);
        if (list.length > ANSWERS_MAX) {
            throw new UserError(this.t('err_too_many_answers'), 'BAD_REQUEST');
        }
        const long = list.find(label => [...label].length > ANSWER_MAX);
        if (long) {
            throw new UserError(this.t('err_answer_too_long', long), 'BAD_REQUEST');
        }
        return list;
    }

    /**
     * @param {string} id a question
     * @param {unknown} timeoutSec how long the caller waits
     * @returns {Promise<Answer | null>} null after the time, or when the instance stops
     */
    waitFor(id, timeoutSec) {
        const seconds = Math.min(Math.max(Number(timeoutSec) || DEFAULT_WAIT_S, 1), MAX_WAIT_S);
        return new Promise(resolve => {
            const done = answer => {
                cancel();
                this.waiting.delete(id);
                this.lifetime.signal.removeEventListener('abort', stop);
                resolve(answer);
            };
            const stop = () => done(null);
            const cancel = this.lifetime.after(seconds * 1000, stop);
            this.lifetime.signal.addEventListener('abort', stop);
            this.waiting.set(id, done);
        });
    }

    // ------------------------------------------------------------ incoming

    /**
     * Whether something happened a moment ago, on pingwa's clock. Call it right after a short
     * request, which reads that clock. What has no time is old.
     *
     * @param {number} time when it happened
     * @returns {boolean} true when it may still start something
     */
    isFresh(time) {
        return this.client.serverNow() - time <= FRESH_MS;
    }

    /**
     * @param {string | undefined} name a name from pingwa
     * @returns {string} the name to show
     */
    person(name) {
        return !name || name === 'me' ? this.t('people_me') : name;
    }

    /** One look at every open question. Two looks never run at the same time. */
    settle() {
        this.settling = this.settling
            .then(() => this.settleAll())
            .catch(err => this.log.debug(`questions: ${err.message}`));
        return this.settling;
    }

    /**
     * Checks the questions again in a moment. A burst of calls is one check.
     *
     * @param {number} [ms] the moment
     */
    settleLater(ms = SETTLE_AGAIN_MS) {
        if (!this.settlePlanned) {
            this.settlePlanned = true;
            this.lifetime.after(ms, () => {
                this.settlePlanned = false;
                void this.settle();
            });
        }
    }

    /** Hands out each answer once: the question leaves the store first. */
    async settleAll() {
        for (const question of [...this.store.data.questions]) {
            if (this.lifetime.ended) {
                return;
            }
            let gone = this.client.serverNow() - question.askedAt > QUESTION_TTL_MS;
            let found = null;
            if (!gone) {
                try {
                    found = await this.client.reply(question.id);
                } catch (err) {
                    gone = err.status === 404;
                    if (!gone) {
                        this.settleLater(SETTLE_FAILED_MS);
                    }
                    this.log.debug(`question ${question.id}: ${err.message}`);
                }
            }
            if ((!gone && !found?.answered) || this.lifetime.ended) {
                continue;
            }
            if (found?.answered) {
                try {
                    // now, not only when the answer looks old: this computer may have been paused
                    await this.client.measureClock();
                } catch (err) {
                    this.log.debug(`question ${question.id}: ${err.message}`);
                    this.settleLater(SETTLE_FAILED_MS);
                    continue;
                }
            }
            // from here on the instance can stop: the answer still goes to the states
            const stored = await this.store.save(this.log, data => {
                data.questions = data.questions.filter(({ id }) => id !== question.id);
            });
            if (found?.answered) {
                await this.handOut(question, found.reply, stored);
            }
        }
    }

    /**
     * @param {import('./store').Question} question the question
     * @param {any} reply its answer from pingwa
     * @param {boolean} stored whether the disk knows that the question is over; if not, a restart
     *   finds the answer again, so it may start nothing now
     */
    async handOut(question, reply, stored) {
        const button = /^b([0-2])$/.exec(reply.button_id || '');
        const index = button ? Number(button[1]) : -1;
        const at = Date.parse(reply.created_at);
        const answer = {
            id: question.id,
            name: question.name,
            question: question.text,
            text: question.buttons[index] || reply.text || '',
            index,
            from: this.person(reply.name || reply.answered_by?.name),
            at: Number.isFinite(at) ? at : 0,
            askedAt: question.askedAt,
            late: false,
        };
        const fresh = stored && this.isFresh(at);
        const waiting = this.waiting.get(question.id);
        if (!fresh) {
            waiting?.(null);
            await this.on.missed(answer);
            return;
        }
        waiting?.(answer);
        await this.on.answer({ ...answer, late: !waiting });
    }

    /** One long poll of the inbox. */
    async pollInbox() {
        if (!this.store.data.cursor) {
            const since = new Date(this.client.serverNow()).toISOString();
            await this.store.save(this.log, data => {
                data.cursor = since;
            });
        }
        const { messages = [], cursor } = await this.client.inbox({ since: this.store.data.cursor });
        if (!messages.length || this.lifetime.ended) {
            return;
        }
        // reads the counters and the clock; when it fails, the next round gets the same messages
        await this.refresh();
        if (cursor) {
            await this.store.save(this.log, data => {
                data.cursor = cursor;
            });
        }
        if (this.store.data.questions.length) {
            await this.settle();
            if (this.store.data.questions.length) {
                this.settleLater();
            }
        }
        for (const message of messages) {
            const at = Date.parse(message.created_at);
            if (this.isFresh(at)) {
                await this.on.message({
                    id: String(message.id),
                    text: message.body || '',
                    from: this.person(message.from?.name),
                    at,
                });
            } else {
                this.log.info('A WhatsApp message older than 10 minutes was skipped');
            }
        }
    }

    // ------------------------------------------------------------ account

    /**
     * Reads the account.
     *
     * @returns {Promise<any>} the answer of pingwa
     */
    async refresh() {
        const me = await this.client.measureClock();
        this.status = readStatus(me);
        await this.on.status(this.status);
        return me;
    }

    /** Each message changes the counters; a burst of them costs one request. */
    refreshSoon() {
        if (!this.refreshPlanned) {
            this.refreshPlanned = true;
            this.lifetime.after(REFRESH_SOON_MS, () => {
                this.refreshPlanned = false;
                this.refresh().catch(err => this.log.debug(`status: ${err.message}`));
            });
        }
    }

    /** Reads the account about once an hour, at no fixed minute. */
    planRefresh() {
        this.lifetime.after(spread(REFRESH_MS), () => {
            this.refresh()
                .catch(err => this.log.debug(`status: ${err.message}`))
                .finally(() => this.planRefresh());
        });
    }

    /** @returns {Promise<import('./recipients').Person[]>} everybody who can get a message */
    async listPeople() {
        const now = this.client.uptime();
        if (this.people && now - this.people.at < PEOPLE_MS) {
            return this.people.list;
        }
        let members;
        try {
            members = (await this.client.team()).filter(({ active }) => active);
        } catch (err) {
            throw userError(err, this.t);
        }
        /** @type {import('./recipients').Person[]} */
        const list = [{ id: 'me', name: this.t('people_me'), kind: 'user', phone: this.status?.phone }];
        if (members.length) {
            list.push({ id: 'team', name: this.t('people_team'), kind: 'group' });
        }
        list.push(
            ...members.map(({ id, name, phone }) => ({
                id,
                name: String(name || id),
                kind: /** @type {const} */ ('user'),
                phone,
            })),
        );
        this.people = { at: now, list };
        return list;
    }

    /**
     * @param {unknown} wanted the recipient of a script; empty is the one of the settings
     * @returns {Promise<string | string[] | undefined>} pingwa's `to`
     */
    async recipient(wanted) {
        const chosen = Array.isArray(wanted) ? wanted.length : String(wanted ?? '').trim();
        const target = chosen ? wanted : this.defaultRecipient;
        if (!target || target === 'me') {
            return undefined;
        }
        return target === 'team' ? 'team' : findRecipient(target, await this.listPeople(), this.t);
    }
}

module.exports = { Account, DEFAULT_WAIT_S, MAX_WAIT_S };
