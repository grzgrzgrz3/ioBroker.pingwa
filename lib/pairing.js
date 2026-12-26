'use strict';

const { PingwaError } = require('./client');
const { explain } = require('./errors');

const POLL_MS = 3_000;

/** Gets a key with one message in WhatsApp: a registration, its link and its QR code. */
class Pairing {
    /**
     * @param {{client: import('./client').PingwaClient, lastClient: import('./client').PingwaClient,
     *   store: import('./store').Store, encrypt: (text: string) => string, decrypt: (text: string) => string,
     *   lifetime: import('./lifetime').Lifetime,
     *   t: import('./i18n').Translate, done: (apiKey: string) => Promise<void>, apiKey: string, log: ioBroker.Logger,
     *   status: (text: string) => void, restore: () => void}} options both clients have no key;
     *   `lastClient` still works for a moment while the instance stops; `done` stores the new key;
     *   `apiKey`: the key of the settings, or ''; `restore` shows the state of that number again
     */
    constructor({ client, lastClient, store, encrypt, decrypt, lifetime, t, done, status, restore, apiKey, log }) {
        this.client = client;
        this.lastClient = lastClient;
        this.store = store;
        this.encrypt = encrypt;
        this.decrypt = decrypt;
        /** The claim that runs now: a key that pingwa made must reach the settings. */
        this.claiming = Promise.resolve();
        this.lifetime = lifetime;
        this.t = t;
        this.done = done;
        this.status = status;
        this.restore = restore;
        this.apiKey = apiKey;
        this.log = log;
        /** @type {Promise<string> | null} */
        this.link = null;
    }

    /**
     * The link to WhatsApp. The QR code and the button ask for the same one.
     *
     * @returns {Promise<string>} the link
     */
    start() {
        this.link ??= this.register().catch(err => {
            this.link = null;
            throw err;
        });
        return this.link;
    }

    /**
     * Goes on after a restart: "Save" in the settings restarts the instance while the QR code
     * is on the screen.
     */
    resume() {
        const { registration } = this.store.data;
        if (registration?.apiKey) {
            // pingwa gives a key only once: the settings may not have it yet
            const apiKey = this.decrypt(registration.apiKey);
            // another key than before: the settings have the new one, or one that the user entered later
            const changed = this.apiKey !== this.decrypt(registration.replaces || '');
            this.claiming = (changed ? Promise.resolve() : this.done(apiKey))
                .then(() => this.forget())
                .catch(err => this.failed(err));
        } else if (registration && registration.expiresAt > Date.now()) {
            this.link = Promise.resolve(registration.link);
            void this.wait(registration.id, this.decrypt(registration.token));
        }
    }

    /** @returns {Promise<string>} the link of a new registration */
    async register() {
        const { id, claim_token: token, wa_link: link, expires_at: end } = await this.client.register();
        await this.store.update(data => {
            data.registration = { id, token: this.encrypt(token), link, expiresAt: Date.parse(end) || 0 };
        });
        this.status(this.t('status_waiting'));
        void this.wait(id, token);
        return link;
    }

    /**
     * Polls until the registration ends.
     *
     * @param {string} id the registration
     * @param {string} token its secret
     */
    async wait(id, token) {
        try {
            while (!(await this.check(id, token))) {
                await this.lifetime.sleep(POLL_MS);
                if (this.lifetime.ended) {
                    return;
                }
            }
        } catch (err) {
            if (this.lifetime.ended) {
                return;
            }
            this.failed(err);
            this.link = null;
            if (this.store.data.registration?.apiKey) {
                // the next start writes the key into the settings
                return;
            }
        }
        this.link = null;
        await this.forget().catch(() => {});
    }

    /**
     * Saves a new key: first in the store, then in the settings, which restarts the instance.
     *
     * @param {string} apiKey the key
     */
    async keep(apiKey) {
        await this.store
            .update(data => {
                if (data.registration) {
                    data.registration.apiKey = this.encrypt(apiKey);
                    data.registration.replaces = this.encrypt(this.apiKey);
                }
            })
            .catch(err => this.log.warn(`Cannot write ${this.store.file}: ${err.message}`));
        await this.done(apiKey);
    }

    /** @returns {Promise<void>} when the registration is no longer on the disk */
    forget() {
        return this.store.update(data => {
            data.registration = null;
        });
    }

    /** @param {any} err why there is no new key */
    failed(err) {
        const text = this.t('status_connect_failed', explain(err, this.t));
        if (this.apiKey) {
            // the number of the settings still works; most often nobody used the new code
            this.log[err.message === 'claimed' ? 'warn' : 'info'](`The new number is not connected. ${text}`);
            this.restore();
        } else {
            this.status(text);
        }
    }

    /**
     * One look at the registration.
     *
     * @param {string} id the registration
     * @param {string} token its secret
     * @returns {Promise<boolean>} true when the key is stored
     */
    async check(id, token) {
        try {
            const { status } = await this.client.registration(id, token);
            if (status === 'pending') {
                return false;
            }
            if (status !== 'verified') {
                throw new PingwaError('registration_expired', status);
            }
            const claim = this.lastClient.claim(id, token).then(({ api_key: apiKey }) => this.keep(apiKey));
            this.claiming = claim.catch(() => {});
            await claim;
            return true;
        } catch (err) {
            if (err.code === 'network' || err.status === 429 || err.status >= 500) {
                return false;
            }
            throw err;
        }
    }
}

module.exports = { Pairing };
