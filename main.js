'use strict';

const utils = require('@iobroker/adapter-core');
const { Account } = require('./lib/account');
const { Buttons, readRows } = require('./lib/buttons');
const { PingwaClient } = require('./lib/client');
const { UserError, errorAnswer, userError } = require('./lib/errors');
const { COMMANDS, HELP } = require('./lib/help');
const { loadTexts } = require('./lib/i18n');
const { ImageLoader } = require('./lib/image');
const { Lifetime } = require('./lib/lifetime');
const { LongPoll } = require('./lib/longpoll');
const { Pairing } = require('./lib/pairing');
const { canWork } = require('./lib/status');
const { Store } = require('./lib/store');

const DAY_MS = 86_400_000;
/** What a stopping instance may still take to send the result of a tap. */
const LAST_WORDS_MS = 1_500;
/** The quality of a state whose value did not reach the device. */
const FAILED = 0x44;
const PRICES_URL = 'https://pingwa.dev/pricing';
/** @type {Record<string, string>} */
const GUEST_STATUS = {
    invited: 'guest_invited',
    active: 'guest_active',
    expired: 'guest_expired',
    suspended: 'guest_suspended',
};

class Pingwa extends utils.Adapter {
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
     */
    constructor(options) {
        super({ ...options, name: 'pingwa' });
        this.lifetime = new Lifetime({
            setTimeout: (run, ms) => this.setTimeout(run, ms),
            clearTimeout: timer => this.clearTimeout(timer),
        });
        // js-controller refuses new timers in unload; onUnload ends this one after LAST_WORDS_MS
        this.lastWords = new Lifetime({ setTimeout, clearTimeout });
        /** @type {Map<string, Set<(state: ioBroker.State) => void>>} */
        this.watchers = new Map();
        /** @type {Account | null} */
        this.account = null;
        /** @type {Buttons | null} */
        this.buttons = null;
        /** @type {Pairing | null} */
        this.pairing = null;
        this.controllerVersion = 'unknown';
        this.pingwaConnected = false;
        /** Why pingwa does not work now; empty when it does. */
        this.trouble = '';
        this.keyRejected = false;
        this.limitReached = false;
        /** @type {Record<string, (message: any, wait: boolean) => Promise<any>>} */
        this.commands = {
            help: async () => ({ help: HELP, commands: COMMANDS }),
            send: message => this.send(message),
            ask: (message, wait) => this.ask(message, wait),
            getRecipients: () => this.getRecipients(),
            tapResult: message => this.tapResult(message),
            getHealth: async () => this.getHealth(),
            connectQr: () => this.connectLink(),
            connectLink: async () => ({ openUrl: await this.connectLink() }),
            recipientOptions: () => this.recipientOptions(),
            buttonOptions: () => this.buttonOptions(),
            guestOptions: () => this.guestOptions(),
            inviteGuest: message => this.inviteGuest(message),
            removeGuest: message => this.removeGuest(message),
        };
        this.on('ready', () => this.onReady().catch(err => this.log.error(`Start failed: ${err.message}`)));
        this.on('stateChange', (id, state) => this.onStateChange(id, state));
        this.on('message', obj => void this.onMessage(obj));
        this.on('unload', callback => void this.onUnload(callback));
    }

    // ------------------------------------------------------------ start and stop

    /** Reads the settings and starts what they allow. */
    async onReady() {
        await this.setState('info.connection', false, true);
        this.texts = await loadTexts(this);
        const { t } = this.texts;
        const host = await this.getForeignObjectAsync(`system.host.${this.host}`);
        this.controllerVersion = host?.common?.installedVersion || this.controllerVersion;
        const store = new Store(utils.getAbsoluteInstanceDataDir(this));
        await store.load();
        this.images = new ImageLoader({
            readFile: (adapter, path) => this.readFileAsync(adapter, path),
            lifetime: this.lifetime,
            t,
        });
        const apiKey = String(this.config.apiKey || '').trim();
        if (this.lifetime.ended) {
            return;
        }
        this.pairing = new Pairing({
            client: this.client(this.lifetime),
            lastClient: this.client(this.lastWords),
            store,
            encrypt: text => this.encrypt(text),
            decrypt: text => this.decrypt(text),
            lifetime: this.lifetime,
            t,
            apiKey,
            log: this.log,
            status: text => this.write('info.status', text),
            restore: () => this.showStatusText(),
            done: async key => {
                this.log.info('WhatsApp is connected; the adapter restarts with the new key');
                // js-controller encrypts the key and restarts the instance
                await this.updateConfig({ apiKey: key });
            },
        });
        await this.subscribeStatesAsync('sendMessage');
        if (!apiKey) {
            this.trouble = t('err_no_key');
            await this.write('info.status', this.trouble);
            this.log.info('No WhatsApp number is connected yet. Open the settings of this instance to connect one');
            this.pairing.resume();
            return;
        }
        this.pairing.resume();
        await this.write('info.status', t('status_starting'));
        const client = this.client(this.lifetime, apiKey);
        const account = new Account({
            client,
            store,
            lifetime: this.lifetime,
            t,
            log: this.log,
            defaultRecipient: String(this.config.defaultRecipient || '').trim(),
            on: {
                status: status => this.showStatus(status),
                message: message => this.showMessage(message),
                answer: answer => this.showAnswer(answer),
                missed: answer => this.showMissed(answer),
                limit: () => this.showLimit(true),
                connected: (connected, trouble) => this.showConnection(connected, trouble),
            },
        });
        const buttons = new Buttons({
            client,
            lastClient: this.client(this.lastWords, apiKey),
            store,
            lifetime: this.lifetime,
            t,
            log: this.log,
            rows: readRows(this.config.buttons),
            states: {
                find: id => this.getForeignObjectAsync(id),
                control: (...args) => this.control(...args),
            },
            on: { synced: byId => this.showButtons(byId), tap: tap => this.showTap(tap) },
        });
        this.account = account;
        this.buttons = buttons;
        const start = new LongPoll(
            async () => {
                const me = await account.refresh();
                if (!canWork(me)) {
                    throw new UserError(t('err_insufficient_scope'), 'NOT_ALLOWED');
                }
                await store.useAccount(String(me.account_id));
                this.showConnection(true);
                this.readGuests().catch(err => this.log.debug(`guests: ${err.message}`));
                await Promise.all([account.run(), buttons.run()]);
            },
            {
                lifetime: this.lifetime,
                failed: err => this.showConnection(false, userError(err, t).message),
            },
        );
        await start.run();
    }

    /**
     * @param {Lifetime} lifetime what ends its requests
     * @param {string} [apiKey] the key; a registration needs none
     * @returns {PingwaClient} a client
     */
    client(lifetime, apiKey) {
        return new PingwaClient({
            apiKey,
            lifetime,
            userAgent: `pingwa-iobroker/${this.version} ioBroker/${this.controllerVersion}`,
        });
    }

    /**
     * Stops every request, timer and wait. A tap that runs gets its result, a key that pingwa
     * just made gets into the settings, and an answer that was found gets into its states.
     *
     * @param {() => void} callback - must run in every case
     */
    async onUnload(callback) {
        try {
            this.lifetime.end();
            const over = new Promise(resolve => this.lastWords.signal.addEventListener('abort', resolve));
            this.lastWords.after(LAST_WORDS_MS, () => this.lastWords.end());
            await Promise.race([
                Promise.allSettled([this.buttons?.running, this.pairing?.claiming, this.account?.settling]),
                over,
            ]);
            await Promise.race([this.setState('info.connection', false, true), over]);
        } catch (err) {
            this.log.debug(`unload: ${err.message}`);
        } finally {
            this.lastWords.end();
            callback();
        }
    }

    // ------------------------------------------------------------ states

    /**
     * Writes a value of this instance. A stopped instance writes nothing.
     *
     * @param {string} id the state
     * @param {ioBroker.StateValue} value the value
     */
    async write(id, value) {
        if (!this.lifetime.ended) {
            await this.record(id, value);
        }
    }

    /**
     * Writes a value also while the instance stops, for what comes only once.
     *
     * @param {string} id the state
     * @param {ioBroker.StateValue} value the value
     */
    async record(id, value) {
        await this.setStateAsync(id, value, true).catch(err => this.log.warn(`${id}: ${err.message}`));
    }

    /**
     * Shows the connection; logs only a change.
     *
     * @param {boolean} connected whether pingwa answers and takes the key
     * @param {string} [trouble] why not
     */
    showConnection(connected, trouble = '') {
        if (this.lifetime.ended || (connected === this.pingwaConnected && trouble === this.trouble)) {
            return;
        }
        this.pingwaConnected = connected;
        this.trouble = trouble;
        this.keyRejected = !connected && trouble === this.text('err_unauthorized');
        if (connected) {
            this.log.info('Connected to pingwa');
        } else {
            this.log.warn(`Not connected to pingwa: ${trouble}`);
        }
        void this.write('info.connection', connected);
        this.showStatusText();
    }

    /** Shows the connection in words. */
    showStatusText() {
        void this.write(
            'info.status',
            this.pingwaConnected ? this.text('status_connected', this.account?.status?.phone) : this.trouble,
        );
    }

    /**
     * @param {string} key a key of admin/i18n
     * @param {...any} args the values for `%s`
     * @returns {string} the text
     */
    text(key, ...args) {
        return this.texts ? this.texts.t(key, ...args.map(arg => arg ?? '')) : key;
    }

    /** @param {ReturnType<typeof import('./lib/status').readStatus>} status the account */
    async showStatus(status) {
        const values = {
            'info.phone': status.phone,
            'info.plan': status.plan,
            'info.messagesLeft': status.messagesLeft,
            'info.messagesPerMonth': status.quota,
            'info.messagesSent': status.messagesSent,
            'info.country': status.market,
            'info.chatOpen': status.windowOpen,
        };
        for (const [id, value] of Object.entries(values)) {
            if (!this.lifetime.ended) {
                await this.setStateChangedAsync(id, value, true);
            }
        }
        await this.showLimit(status.messagesLeft <= 0);
    }

    /** @param {boolean} reached whether the messages of the month are used up */
    async showLimit(reached) {
        if (reached && !this.limitReached) {
            this.log.warn(`The WhatsApp messages of this month are used up. More: ${PRICES_URL}`);
        }
        this.limitReached = reached;
        if (!this.lifetime.ended) {
            await this.setStateChangedAsync('info.limitReached', reached, true);
        }
    }

    /** @param {{id: string, text: string, from: string, at: number}} message what somebody wrote */
    async showMessage(message) {
        await this.write('received.text', message.text);
        await this.write('received.from', message.from);
        await this.write('received.at', message.at);
        await this.write('received.json', JSON.stringify(message));
    }

    /** @param {import('./lib/account').Answer} answer an answer to a question */
    async showAnswer(answer) {
        // the text and the JSON come last: a script that starts on them reads the rest of the same answer
        await this.record('answer.late', answer.late);
        await this.record('answer.name', answer.name);
        await this.record('answer.question', answer.question);
        await this.record('answer.from', answer.from);
        await this.record('answer.at', answer.at);
        await this.record('answer.index', answer.index);
        await this.record('answer.text', answer.text);
        await this.record('answer.json', JSON.stringify(answer));
    }

    /** @param {import('./lib/account').Answer} answer an answer that came more than 10 minutes ago */
    async showMissed(answer) {
        this.log.warn(
            'An answer from WhatsApp is in answer.missed and started nothing: it is older than 10 minutes, or the disk refused a write',
        );
        await this.record('answer.missed', JSON.stringify(answer));
    }

    /** @param {Map<string, import('./lib/buttons').Row>} byId the menu buttons by their pingwa id */
    async showButtons(byId) {
        for (const [id, { label }] of byId) {
            await this.extendObjectAsync(`buttons.${id}`, { type: 'channel', common: { name: label }, native: {} });
            await this.setObjectNotExistsAsync(`buttons.${id}.tappedBy`, {
                type: 'state',
                common: { name: this.allTexts('st_tapped_by'), type: 'string', role: 'text', read: true, write: false },
                native: {},
            });
            await this.setObjectNotExistsAsync(`buttons.${id}.tappedAt`, {
                type: 'state',
                common: {
                    name: this.allTexts('st_tapped_at'),
                    type: 'number',
                    role: 'value.time',
                    read: true,
                    write: false,
                },
                native: {},
            });
        }
        const channels = await this.getChannelsOfAsync();
        for (const { _id: fullId } of channels || []) {
            const id = fullId.slice(this.namespace.length + 1);
            if (id.startsWith('buttons.') && !byId.has(id.slice('buttons.'.length))) {
                await this.delObjectAsync(id, { recursive: true });
            }
        }
    }

    /** @param {import('./lib/buttons').Tap} tap a tap that runs */
    async showTap(tap) {
        await this.write(`buttons.${tap.id}.tappedBy`, tap.from);
        await this.write(`buttons.${tap.id}.tappedAt`, tap.at);
        await this.write('buttons.lastTap', JSON.stringify(tap));
    }

    /**
     * @param {string} key a key of admin/i18n
     * @returns {ioBroker.StringOrTranslated} the text in all languages
     */
    allTexts(key) {
        return this.texts ? this.texts.all(key) : key;
    }

    /**
     * Sets a state of another adapter and waits until that adapter confirms it.
     *
     * @param {string} id the state
     * @param {ioBroker.StateValue} value the value
     * @param {() => number} waitMs how long to wait; read right before the value is written, 0: too late
     * @param {((state: ioBroker.State) => boolean) | null} confirmed whether a change confirms it; null: do not wait
     * @returns {Promise<boolean | null>} whether it is confirmed; null when nothing can confirm it
     */
    async control(id, value, waitMs, confirmed) {
        const time = () => {
            // the calls before this one can take long: a gate must not open late
            const ms = this.lifetime.ended ? 0 : waitMs();
            if (ms <= 0) {
                throw new UserError('ioBroker was too slow; nothing was switched', 'NOT_CONNECTED');
            }
            return ms;
        };
        if (!confirmed || id.startsWith(`${this.namespace}.`)) {
            time();
            await this.setForeignStateAsync(id, { val: value, ack: false });
            return null;
        }
        const watchers = this.watchers.get(id) || new Set();
        this.watchers.set(id, watchers);
        /** @type {(state: ioBroker.State) => void} */
        let watch = () => {};
        let stop = () => {};
        try {
            await this.subscribeForeignStatesAsync(id);
            const ms = time();
            const waiting = new Promise(resolve => {
                watch = state => confirmed(state) && resolve(true);
                stop = () => resolve(false);
            });
            watchers.add(watch);
            const cancel = this.lifetime.after(ms, stop);
            this.lifetime.signal.addEventListener('abort', stop);
            try {
                const written = this.setForeignStateAsync(id, { val: value, ack: false });
                // a write that hangs must not hold back the result
                return await Promise.race([waiting, written.then(() => waiting)]);
            } finally {
                cancel();
                this.lifetime.signal.removeEventListener('abort', stop);
            }
        } finally {
            watchers.delete(watch);
            if (!watchers.size && !this.lifetime.ended) {
                this.watchers.delete(id);
                await this.unsubscribeForeignStatesAsync(id);
            }
        }
    }

    /**
     * @param {string} id - State ID
     * @param {ioBroker.State | null | undefined} state - State object
     */
    onStateChange(id, state) {
        if (!state || this.lifetime.ended) {
            return;
        }
        for (const watch of this.watchers.get(id) || []) {
            watch(state);
        }
        if (id === `${this.namespace}.sendMessage` && !state.ack) {
            void this.sendFromState(state.val);
        }
    }

    /** @param {ioBroker.StateValue} value a text that somebody wrote into `sendMessage` */
    async sendFromState(value) {
        let failed = false;
        try {
            await this.send({ text: value });
        } catch (err) {
            failed = true;
            this.log.warn(`Message not sent: ${errorAnswer(err, (key, ...args) => this.text(key, ...args)).error}`);
        }
        if (!this.lifetime.ended) {
            await this.setStateAsync('sendMessage', { val: value, ack: true, ...(failed ? { q: FAILED } : {}) });
        }
    }

    // ------------------------------------------------------------ sendTo

    /**
     * Answers every command that has a callback, also an unknown one and a failed one.
     *
     * @param {ioBroker.Message} obj - the message
     */
    async onMessage(obj) {
        if (!obj || typeof obj !== 'object' || !obj.command) {
            return;
        }
        let answer;
        try {
            const command = Object.hasOwn(this.commands, obj.command) ? this.commands[obj.command] : null;
            if (!command) {
                throw new UserError(`Unknown command: ${obj.command}`, 'NOT_SUPPORTED');
            }
            answer = await command(obj.message, Boolean(obj.callback));
        } catch (err) {
            answer = errorAnswer(err, (key, ...args) => this.text(key, ...args));
            if (!obj.callback) {
                this.log.warn(`${obj.command}: ${answer.error}`);
            }
        }
        if (obj.callback) {
            this.sendTo(obj.from, obj.command, answer, obj.callback);
        }
    }

    /** @returns {Account} the number that is connected */
    ready() {
        if (!this.account) {
            throw new UserError(this.text('err_no_key'), 'NOT_CONNECTED');
        }
        return this.account;
    }

    /**
     * `send` of the shared catalog and of whatsapp-cmb.
     *
     * @param {any} message a text, or {text, recipient, phone, title, file, priority}
     * @returns {Promise<object>} the answer
     */
    async send(message) {
        const account = this.ready();
        const fields = message && typeof message === 'object' ? message : { text: message };
        const files = [fields.file ?? fields.image, fields.files].flat().filter(Boolean);
        if (files.length > 1) {
            throw new UserError(this.text('err_one_image'), 'BAD_REQUEST');
        }
        const title = String(fields.title ?? '').trim();
        const text = String(fields.text ?? '').trim();
        const result = await account.send({
            text: title && text ? `*${title}*\n${text}` : title || text,
            recipient: fields.recipient ?? fields.phone,
            priority: fields.priority,
            image: files.length ? await this.images?.load(files[0]) : undefined,
        });
        return { result: 'Message sent', ...result };
    }

    /**
     * `ask` of the shared catalog.
     *
     * @param {any} message {text, answers, recipient, timeoutSec, name, priority}
     * @param {boolean} wait whether the script waits for the answer
     * @returns {Promise<object>} the answer, or {timeout: true}
     */
    async ask(message, wait) {
        const fields = message && typeof message === 'object' ? message : { text: message };
        const { id, answer } = await this.ready().ask({ ...fields, recipient: fields.recipient ?? fields.phone }, wait);
        if (answer) {
            const { text, index, from } = answer;
            return { ok: true, id, answer: text, ...(index >= 0 ? { index } : {}), from };
        }
        if (wait && this.lifetime.ended) {
            return { error: this.text('err_stopped'), reason: 'NOT_CONNECTED', id };
        }
        return { timeout: true, id };
    }

    /** @returns {Promise<object>} everybody who can get a message */
    async getRecipients() {
        const account = this.ready();
        const chosen = account.defaultRecipient || 'me';
        const recipients = (await account.listPeople()).map(({ id, name, kind }) => ({
            id,
            name,
            kind,
            ...(id === chosen ? { default: true } : {}),
        }));
        return { recipients };
    }

    /**
     * @param {any} message {runId, ok, text}
     * @returns {Promise<object>} the answer
     */
    async tapResult(message) {
        this.ready();
        const text = String(message?.text ?? '').trim();
        const ok = message?.ok !== false && message?.ok !== 'false';
        if (!this.buttons?.scriptResult(String(message?.runId ?? ''), ok, text)) {
            throw new UserError(this.text('err_tap_over'), 'NOT_FOUND');
        }
        return { ok: true };
    }

    /** @returns {object[]} what the user must repair, for admin's system health */
    getHealth() {
        const finding = (check, severity, lens, message, subject = '') => ({
            check,
            severity,
            lens,
            title: this.allTexts(`health_${check}`),
            message,
            ...(subject ? { subject } : {}),
        });
        const findings = [];
        if (!this.account) {
            findings.push(finding('noNumber', 'warning', 'config', this.text('err_no_key')));
        } else if (this.keyRejected) {
            findings.push(finding('keyRejected', 'error', 'running', this.text('err_unauthorized')));
        }
        if (this.limitReached) {
            findings.push({
                ...finding('limitReached', 'warning', 'running', this.text('err_quota_exceeded')),
                link: PRICES_URL,
            });
        }
        for (const problem of this.buttons?.problems || []) {
            findings.push(finding('menuButton', 'warning', 'config', problem, problem.slice(0, 200)));
        }
        return findings;
    }

    // ------------------------------------------------------------ settings page

    /** @returns {Promise<string>} the WhatsApp link of a registration */
    async connectLink() {
        if (!this.pairing) {
            throw new UserError(this.text('status_starting'), 'NOT_CONNECTED');
        }
        const link = await this.pairing.start();
        if (!link.startsWith('https://')) {
            throw new UserError(this.text('err_other', 'link'), 'NOT_CONNECTED');
        }
        return link;
    }

    /** @returns {Promise<{value: string, label: string}[]>} the people, for a select */
    async recipientOptions() {
        const people = this.account ? await this.account.listPeople().catch(() => []) : [];
        const options = people.map(({ id, name }) => ({ value: id, label: name }));
        return options.length ? options : [{ value: 'me', label: this.text('people_me') }];
    }

    /** @returns {Promise<{value: string, label: string}[]>} the menu buttons of the settings, for a select */
    async buttonOptions() {
        return [...(this.buttons?.byId || [])].map(([id, { label }]) => ({ value: id, label }));
    }

    /**
     * Runs a call about guests.
     *
     * @template T
     * @param {(client: PingwaClient) => Promise<T>} run the call
     * @returns {Promise<T>} its answer
     */
    async guestCall(run) {
        const { client } = this.ready();
        try {
            return await run(client);
        } catch (err) {
            throw userError(err, (key, ...args) => this.text(key, ...args));
        }
    }

    /** @returns {Promise<any[]>} the guests; the state info.guests shows them too */
    async readGuests() {
        const guests = (await this.guestCall(client => client.guests())).filter(({ status }) => status !== 'removed');
        const names = guests.map(
            ({ name, status }) => `${name} (${GUEST_STATUS[status] ? this.text(GUEST_STATUS[status]) : status})`,
        );
        await this.write('info.guests', names.join(', ') || this.text('guests_none'));
        return guests;
    }

    /** @returns {Promise<{value: string, label: string}[]>} the guests, for a select */
    async guestOptions() {
        return this.account ? (await this.readGuests()).map(({ id, name }) => ({ value: id, label: name })) : [];
    }

    /**
     * @param {any} message {name, buttons, days}
     * @returns {Promise<object>} the invite link, for the dialog of the settings page
     */
    async inviteGuest(message) {
        const name = String(message?.name ?? '').trim();
        const actions = [message?.buttons ?? []].flat().map(String).filter(Boolean);
        const days = Number(message?.days);
        if (!name || !actions.length) {
            throw new UserError(this.text('err_guest_fields'), 'BAD_REQUEST');
        }
        if (!(days >= 1 && days <= 365)) {
            throw new UserError(this.text('err_guest_days'), 'BAD_REQUEST');
        }
        const { link } = await this.guestCall(client =>
            client.createGuest({
                name,
                actions,
                expires_at: new Date(client.serverNow() + days * DAY_MS).toISOString(),
            }),
        );
        await this.readGuests().catch(() => {});
        return { copyDialog: { title: this.allTexts('guest_link_title'), text: link, type: 'json' } };
    }

    /**
     * @param {any} message {guest}
     * @returns {Promise<object>} the answer
     */
    async removeGuest(message) {
        const guest = String(message?.guest ?? '');
        if (!guest) {
            throw new UserError(this.text('err_guest_choose'), 'BAD_REQUEST');
        }
        await this.guestCall(client => client.deleteGuest(guest));
        await this.readGuests().catch(() => {});
        return { ok: true };
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    /**
     * @param {Partial<utils.AdapterOptions>} [options] - Adapter options
     */
    module.exports = options => new Pingwa(options);
} else {
    // otherwise start the instance directly
    new Pingwa();
}
