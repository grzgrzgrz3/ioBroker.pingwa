'use strict';

const { userError } = require('./errors');
const { LongPoll } = require('./longpoll');

const LABEL_MAX = 20;
const REPLY_MAX = 1024;
/** How long a device may take to confirm a value. */
const CONFIRM_MS = 8_000;
/** The result must reach pingwa before the deadline of the tap. */
const RESULT_MARGIN_MS = 2_500;
/** With less time than this a tap does not start: its result would come too late. */
const START_MS = 5_000;
/** With less time than this no state is set any more. */
const WAIT_MIN_MS = 1_000;
const RUNS_MAX = 200;
/**
 * @param {any} err an error of pingwa
 * @returns {boolean} true when a later try can work; every other refusal is about one row
 */
const passing = err => !err.status || err.status === 401 || err.status === 429 || err.status >= 500;
/**
 * @param {string} a a label
 * @param {string} b another one
 * @returns {boolean} whether pingwa takes them as the same
 */
const sameLabel = (a, b) => a.toLowerCase() === b.toLowerCase();
/** Nothing confirms the values of these: they are only stored. */
const STORED_ONLY = /^(0_userdata|javascript)\./;

/**
 * @typedef {{label: string, state: string, value: string, confirm: boolean, reply: string, script: boolean}} Row
 * @typedef {{runId: string, id: string, label: string, from: string, role: string, at: number}} Tap
 */

/**
 * The value of a row as the type that the state wants.
 *
 * @param {string} value the text of the settings
 * @param {string | undefined} type common.type of the state
 * @returns {string | number | boolean | undefined} undefined when it does not fit
 */
function castValue(value, type) {
    const text = String(value ?? '').trim();
    if (type === 'boolean') {
        if (/^(true|1|on|ein|an|)$/i.test(text)) {
            return true;
        }
        return /^(false|0|off|aus)$/i.test(text) ? false : undefined;
    }
    if (type === 'number') {
        const number = Number(text.replace(',', '.'));
        return text && Number.isFinite(number) ? number : undefined;
    }
    return text;
}

/**
 * @param {any[] | undefined} rows the table of the settings
 * @returns {Row[]} the rows with every field
 */
function readRows(rows) {
    return (Array.isArray(rows) ? rows : []).map(row => ({
        label: String(row?.label ?? '').trim(),
        state: String(row?.state ?? '').trim(),
        value: String(row?.value ?? '').trim(),
        confirm: Boolean(row?.confirm),
        reply: String(row?.reply ?? '').trim(),
        script: Boolean(row?.script),
    }));
}

/**
 * @param {Row} row a row
 * @returns {import('./store').OwnButton} what the store keeps of it
 */
function remembered({ label, state, value, confirm }) {
    return { label, state, value, confirm };
}

/** The menu buttons of the settings: keeps pingwa's menu the same, and runs the taps. */
class Buttons {
    /**
     * @param {{client: import('./client').PingwaClient, store: import('./store').Store,
     *   lastClient: import('./client').PingwaClient, lifetime: import('./lifetime').Lifetime, t: import('./i18n').Translate, log: ioBroker.Logger, rows: Row[],
     *   states: {find: (id: string) => Promise<any>, control: (id: string, value: any, waitMs: () => number,
     *   confirmed: ((state: ioBroker.State) => boolean) | null) => Promise<boolean | null>},
     *   on: Record<'synced' | 'tap', (...args: any[]) => any>, confirmMs?: number}} options `states` reads and sets foreign states;
     *   `lastClient` still works for a moment while the instance stops
     */
    constructor({ client, lastClient, store, lifetime, t, log, rows, states, on, confirmMs = CONFIRM_MS }) {
        this.client = client;
        this.lastClient = lastClient;
        this.store = store;
        this.lifetime = lifetime;
        this.t = t;
        this.log = log;
        this.rows = rows;
        this.states = states;
        this.on = on;
        this.confirmMs = confirmMs;
        /** @type {Map<string, Row>} */
        this.byId = new Map();
        /**
         * What the store shall keep of each button.
         *
         * @type {Map<string, import('./store').OwnButton>}
         */
        this.known = new Map();
        /** @type {string[]} */
        this.problems = [];
        this.synced = false;
        /** The taps that run now. */
        this.running = Promise.resolve();
        /** @type {Set<string>} */
        this.runs = new Set();
        /** @type {Map<string, (result: {ok: boolean, text: string, silent?: boolean}) => void>} */
        this.scripts = new Map();
        this.failing = false;
        this.poll = new LongPoll(() => this.round(), {
            lifetime,
            worked: () => {
                this.failing = false;
            },
            failed: err => {
                const text = `Menu buttons: ${userError(err, t).message}`;
                this.log[this.failing ? 'debug' : 'warn'](text);
                this.failing = true;
            },
        });
    }

    /** Syncs once; listens only when there is a button to listen for. */
    async run() {
        if (this.rows.length || Object.keys(this.store.data.buttons).length) {
            await this.poll.run();
        }
    }

    /** One long poll; the first one syncs before it. */
    async round() {
        if (!this.synced) {
            await this.sync();
            this.synced = true;
        }
        if (!this.byId.size) {
            // nothing to listen for: a poll would only take taps from another listener
            if (!this.lifetime.ended) {
                await new Promise(resolve => this.lifetime.signal.addEventListener('abort', resolve));
            }
            return;
        }
        const { events = [] } = await this.client.actionEvents();
        if (!events.length || this.lifetime.ended) {
            return;
        }
        // always, not only when a tap looks old: this computer may have been paused
        const clock = await this.client.measureClock().then(
            () => true,
            () => false,
        );
        this.running = Promise.all(events.map(event => this.handle(event, clock))).then(() => {});
        await this.running;
    }

    // ------------------------------------------------------------ menu

    /** Makes pingwa's menu show the rows. Touches only buttons that this instance made. */
    async sync() {
        this.byId.clear();
        this.problems = [];
        const rows = this.usableRows();
        const remote = (await this.client.actions()).filter(a => a.kind !== 'report' && !a.target_url);
        const own = this.store.data.buttons;
        for (const { id, label } of remote) {
            // made by this instance, but the answer with the id was lost
            const made = this.store.data.creating.find(button => sameLabel(button.label, label));
            if (made && !own[id]) {
                own[id] = made;
            }
        }
        this.known.clear();
        const free = new Map(remote.map(action => [action.id, action]));
        /** @type {Row[]} */
        const missing = [];
        for (const row of rows) {
            const same = remote.find(action => sameLabel(action.label, row.label));
            if (same) {
                free.delete(same.id);
                await this.bind(row, same, own[same.id]);
            } else {
                missing.push(row);
            }
        }
        /** @type {Row[]} */
        const fresh = [];
        /** @type {[Row, any][]} */
        const renames = [];
        // rows without a state look the same: one of them is a new name only when there is just one
        const single =
            missing.filter(({ state }) => !state).length === 1 &&
            [...free.keys()].filter(id => own[id] && !own[id].state).length === 1;
        for (const row of missing) {
            const renamed = [...free.values()].find(
                ({ id }) => own[id]?.state === row.state && (row.state ? own[id].value === row.value : single),
            );
            if (renamed) {
                free.delete(renamed.id);
                renames.push([row, renamed]);
            } else {
                fresh.push(row);
            }
        }
        // first delete: a plan allows only some buttons, and a new label can be the one of a deleted button
        for (const { id, label } of free.values()) {
            if (own[id]) {
                await this.client.deleteAction(id);
                this.log.info(`Menu button "${label}" removed from WhatsApp`);
            }
        }
        for (const [row, action] of renames) {
            await this.bind(row, action, own[action.id]);
        }
        for (const row of fresh) {
            await this.create(row);
        }
        await this.store.save(this.log, data => {
            data.creating = [];
            for (const id of Object.keys(data.buttons)) {
                const button = this.known.get(id);
                if (button) {
                    data.buttons[id] = button;
                } else if (free.has(id) || !remote.some(action => action.id === id)) {
                    delete data.buttons[id];
                }
            }
        });
        await this.on.synced(this.byId, this.problems);
    }

    /** @returns {Row[]} the rows that can be a button */
    usableRows() {
        const labels = new Set();
        return this.rows.filter(({ label }) => {
            const taken = labels.has(label.toLowerCase());
            if (!label || [...label].length > LABEL_MAX || taken) {
                const key = !label ? 'err_button_empty' : taken ? 'err_label_taken' : 'err_answer_too_long';
                this.problem(this.t(key, label));
                return false;
            }
            labels.add(label.toLowerCase());
            return true;
        });
    }

    /** @param {string} text what is wrong with a row */
    problem(text) {
        this.problems.push(text);
        this.log.warn(`Menu buttons: ${text}`);
    }

    /**
     * @param {Row} row a row that pingwa refused
     * @param {any} err why
     */
    refused(row, err) {
        if (passing(err)) {
            throw err;
        }
        this.problem(
            err.code === 'label_taken'
                ? this.t('err_label_taken', row.label)
                : `${row.label}: ${userError(err, this.t).message}`,
        );
    }

    /**
     * Uses a button that exists. One that this instance did not make keeps its settings, but
     * gets the "are you sure?" when the row wants it. An "are you sure?" that somebody set in
     * pingwa stays: only the row that asked for it can take it away.
     *
     * @param {Row} row the row
     * @param {any} action the button in pingwa
     * @param {import('./store').OwnButton | undefined} own what this instance knows of a button that it made
     */
    async bind(row, action, own) {
        const change = {};
        if (own) {
            if (action.label !== row.label) {
                change.label = row.label;
            }
            if (own.confirm && !row.confirm && action.confirm) {
                change.confirm = false;
            }
        } else {
            this.log.info(`Menu button "${row.label}" was in pingwa already; ioBroker uses it`);
        }
        if (row.confirm && !action.confirm) {
            change.confirm = true;
        }
        if (Object.keys(change).length) {
            try {
                await this.client.updateAction(action.id, change);
            } catch (err) {
                this.refused(row, err);
                if (change.confirm) {
                    // without its "are you sure?" this button must not switch anything
                    return;
                }
                if (own && change.confirm === false) {
                    // still there, and still set by this instance
                    this.known.set(action.id, { ...remembered(row), confirm: true });
                }
            }
        }
        if (!this.known.has(action.id)) {
            this.known.set(action.id, remembered(row));
        }
        this.byId.set(action.id, row);
    }

    /** @param {Row} row a row that pingwa has no button for */
    async create(row) {
        // before the call: when its answer is lost, the next sync still knows who made the button
        await this.store.save(this.log, data => void data.creating.push(remembered(row)));
        try {
            const { id } = await this.client.createAction({ label: row.label, confirm: row.confirm });
            this.known.set(id, remembered(row));
            await this.store.save(this.log, data => {
                data.buttons[id] = remembered(row);
                data.creating = data.creating.filter(({ label }) => label !== row.label);
            });
            this.byId.set(id, row);
        } catch (err) {
            this.refused(row, err);
        }
    }

    // ------------------------------------------------------------ taps

    /**
     * Runs one tap and tells pingwa the result. Never throws.
     *
     * @param {any} event the tap from pingwa
     * @param {boolean} clock whether pingwa's clock was read a moment ago
     */
    async handle(event, clock) {
        const runId = String(event.run_id);
        if (this.runs.has(runId)) {
            this.log.warn(`Tap ${runId} came twice; it ran once`);
            return;
        }
        this.runs.add(runId);
        if (this.runs.size > RUNS_MAX) {
            this.runs.delete([...this.runs][0]);
        }
        try {
            const deadline = Date.parse(event.take_deadline || event.expires_at);
            if (this.lifetime.ended || !clock || !(this.timeLeft(deadline) >= START_MS)) {
                this.log.warn(`Tap on "${event.label}" came too late or without a clock; nothing was switched`);
                return;
            }
            const result = await this.execute(event, runId, deadline);
            await this.report(runId, result);
        } catch (err) {
            this.log.warn(`Tap on "${event.label}": ${err.message}`);
        }
    }

    /**
     * @param {number} deadline when pingwa stops to wait for the result
     * @returns {number} milliseconds until the result must leave
     */
    timeLeft(deadline) {
        return deadline - RESULT_MARGIN_MS - this.client.serverNow();
    }

    /**
     * @param {string} runId the run of the tap
     * @param {{ok: boolean, reply: string}} result what happened
     */
    async report(runId, result) {
        const body = { ok: result.ok, reply: result.reply.slice(0, REPLY_MAX) };
        try {
            await (this.lifetime.ended ? this.lastClient : this.client).actionResult(runId, body);
        } catch (err) {
            if (err.code !== 'network' && err.code !== 'aborted' && err.status < 500) {
                throw err;
            }
            await this.lastClient.actionResult(runId, body);
        }
    }

    /**
     * @param {any} event the tap from pingwa
     * @param {string} runId the run of the tap
     * @param {number} deadline when pingwa stops to wait for the result
     * @returns {Promise<{ok: boolean, reply: string}>} what the person reads
     */
    async execute(event, runId, deadline) {
        const id = String(event.action_id);
        const row = this.byId.get(id);
        if (!row) {
            this.log.warn(`Tap on "${event.label}": this button is not in the settings of this instance`);
            return { ok: false, reply: this.t('tap_unknown') };
        }
        const name = event.actor?.name;
        /** @type {Tap} */
        const tap = {
            runId,
            id,
            label: row.label,
            from: !name || name === 'me' ? this.t('people_me') : name,
            role: String(event.actor?.role || ''),
            at: this.client.serverNow(),
        };
        const script = row.script ? this.waitForScript(runId, deadline) : null;
        this.log.info(`${tap.from} tapped "${row.label}"`);
        /** @type {{ok: boolean, reply: string, stored?: boolean}} */
        const result = row.state ? await this.control(row, deadline) : { ok: true, reply: '', stored: true };
        if (!result.ok) {
            this.scripts.get(runId)?.({ ok: false, text: result.reply });
            return result;
        }
        if (!this.lifetime.ended) {
            await this.on.tap(tap);
        }
        if (script) {
            const { ok, text, silent } = await script;
            if (silent && row.state) {
                // the state is set: "could not run" would make the person tap again
                return { ok: true, reply: result.reply || this.t('tap_script_silent', row.label) };
            }
            return { ok, reply: text || (ok && (result.reply || row.reply)) || this.t(ok ? 'tap_done' : 'tap_failed') };
        }
        const plain = this.t(result.stored ? 'tap_received' : 'tap_done');
        return { ok: true, reply: result.reply || row.reply || plain };
    }

    /**
     * Sets the state of a row.
     *
     * @param {Row} row the row
     * @param {number} deadline when pingwa stops to wait for the result
     * @returns {Promise<{ok: boolean, reply: string, stored?: boolean}>} an empty reply is a plain success;
     *   `stored`: nothing can confirm this state
     */
    async control(row, deadline) {
        const object = await this.states.find(row.state);
        if (object?.type !== 'state') {
            this.log.warn(`Menu button "${row.label}": the state ${row.state} does not exist`);
            return { ok: false, reply: this.t('tap_no_state') };
        }
        const value = castValue(row.value, object.common?.type);
        if (value === undefined) {
            this.log.warn(`Menu button "${row.label}": "${row.value}" does not fit the state ${row.state}`);
            return { ok: false, reply: this.t('tap_bad_value') };
        }
        const isButton = String(object.common?.role || '').startsWith('button');
        const confirmed = STORED_ONLY.test(row.state)
            ? null
            : state => state.ack && (isButton || String(state.val) === String(value));
        // read right before the write: the result must leave in time, also when the calls before it were slow
        const waitMs = () => {
            const left = this.timeLeft(deadline);
            return left >= WAIT_MIN_MS ? Math.min(this.confirmMs, left) : 0;
        };
        const done = await this.states.control(row.state, value, waitMs, confirmed);
        return {
            ok: true,
            reply: done === false ? this.t('tap_unconfirmed', row.label) : '',
            stored: done === null,
        };
    }

    /**
     * @param {string} runId the run of the tap
     * @param {number} deadline when pingwa stops to wait for the result
     * @returns {Promise<{ok: boolean, text: string, silent?: boolean}>} what the script said; `silent`: nothing
     */
    waitForScript(runId, deadline) {
        return new Promise(resolve => {
            const done = result => {
                cancel();
                this.scripts.delete(runId);
                this.lifetime.signal.removeEventListener('abort', stop);
                resolve(result);
            };
            const stop = () => done({ ok: false, text: this.t('tap_no_result'), silent: true });
            const cancel = this.lifetime.after(Math.max(this.timeLeft(deadline), 0), stop);
            this.lifetime.signal.addEventListener('abort', stop);
            this.scripts.set(runId, done);
        });
    }

    /**
     * The result of a script for a tap.
     *
     * @param {string} runId the run of the tap
     * @param {boolean} ok whether it worked
     * @param {string} text what the person reads
     * @returns {boolean} false when nobody waits for it any more
     */
    scriptResult(runId, ok, text) {
        const done = this.scripts.get(runId);
        done?.({ ok, text });
        return Boolean(done);
    }
}

module.exports = { Buttons, castValue, readRows };
