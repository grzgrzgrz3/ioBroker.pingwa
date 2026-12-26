'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Account } = require('../lib/account');
const { Buttons, readRows } = require('../lib/buttons');
const { PingwaClient } = require('../lib/client');
const { Lifetime } = require('../lib/lifetime');
const { Store } = require('../lib/store');
const { FakePingwa, KEY } = require('./fake-pingwa');

/** The timers of the adapter run 100 times faster in the unit tests; so do the waits of the fake. */
const SCALE = 0.01;

const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
);

/** Translates to "key" or "key(values)", so tests read which text was chosen. */
const t = (key, ...args) => (args.length ? `${key}(${args.join(', ')})` : key);

function fastLifetime() {
    const timers = new Set();
    const lifetime = new Lifetime({
        setTimeout: (run, ms) => {
            const timer = setTimeout(() => {
                timers.delete(timer);
                run();
            }, ms * SCALE);
            timers.add(timer);
            return timer;
        },
        clearTimeout: timer => {
            timers.delete(timer);
            clearTimeout(timer);
        },
    });
    return Object.assign(lifetime, { open: timers });
}

/** @returns {any} a logger that keeps its lines */
function recordingLog() {
    /** @type {{level: string, text: string}[]} */
    const lines = [];
    const add = level => text => lines.push({ level, text });
    return {
        lines,
        level: 'debug',
        silly: add('silly'),
        debug: add('debug'),
        info: add('info'),
        warn: add('warn'),
        error: add('error'),
    };
}

/** Waits until a check is true; fails after two seconds. */
async function until(check, what = 'the condition') {
    const end = Date.now() + 2000;
    while (!(await check())) {
        if (Date.now() > end) {
            throw new Error(`${what} did not come`);
        }
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

/** The parts of one instance against a fake pingwa. `start()` again is a restart. */
class Bench {
    constructor() {
        /** @type {any[]} */
        this.lives = [];
        this.fake = new FakePingwa({ scale: SCALE });
        this.dir = '';
    }

    async open() {
        await this.fake.start();
        this.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pingwa-'));
        return this;
    }

    async close() {
        for (const life of this.lives) {
            await life.stop();
        }
        await this.fake.stop();
        await fs.rm(this.dir, { recursive: true, force: true });
    }

    async start({ apiKey = KEY, rows = [], devices = {}, defaultRecipient = '', run = true, dir = this.dir } = {}) {
        const lifetime = fastLifetime();
        const last = fastLifetime();
        const log = recordingLog();
        const store = new Store(dir);
        await store.load();
        /** @type {any[]} */
        const events = [];
        const record =
            name =>
            (...args) =>
                void events.push({ name, value: args[0], args });
        const make = life => new PingwaClient({ apiKey, userAgent: 'test', lifetime: life, apiBase: this.fake.url });
        const client = make(lifetime);
        const account = new Account({
            client,
            store,
            lifetime,
            t,
            log,
            defaultRecipient,
            on: {
                status: record('status'),
                message: record('message'),
                answer: record('answer'),
                missed: record('missed'),
                limit: record('limit'),
                connected: record('connected'),
            },
        });
        /** @type {{id: string, value: any}[]} */
        const writes = [];
        const buttons = new Buttons({
            client,
            lastClient: make(last),
            store,
            lifetime,
            t,
            log,
            rows: readRows(rows),
            states: {
                find: async id => devices[id]?.object,
                control: async (id, value, waitMs, confirmed) => {
                    await devices[id].before?.();
                    const ms = waitMs();
                    if (ms <= 0) {
                        throw new Error('too late');
                    }
                    writes.push({ id, value });
                    if (!confirmed) {
                        return null;
                    }
                    return devices[id].control ? devices[id].control({ value, ms, confirmed, lifetime }) : true;
                },
            },
            on: { synced: record('synced'), tap: record('tap') },
        });
        /** @type {any} */
        const life = {
            lifetime,
            last,
            log,
            store,
            client,
            account,
            buttons,
            events,
            writes,
            of: name => events.filter(event => event.name === name).map(({ value }) => value),
            stop: async () => {
                lifetime.end();
                await Promise.all([buttons.running, account.settling]);
                last.end();
                await life.done;
                await store.writing;
            },
        };
        this.lives.push(life);
        if (run) {
            const me = await account.refresh();
            await store.useAccount(me.account_id);
            life.done = Promise.all([account.run(), buttons.run()]);
        }
        return life;
    }
}

const device = (type, control, common = {}) => ({ object: { type: 'state', common: { type, ...common } }, control });

module.exports = { Bench, PNG, SCALE, device, fastLifetime, pause, recordingLog, t, until };
