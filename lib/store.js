'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

/**
 * @typedef {{id: string, name: string, text: string, buttons: string[], askedAt: number}} Question
 * @typedef {{label: string, state: string, value: string, confirm: boolean}} OwnButton
 * @typedef {{id: string, token: string, link: string, expiresAt: number, apiKey?: string,
 *   replaces?: string}} Registration
 * @typedef {{account: string, cursor: string, questions: Question[], buttons: Record<string, OwnButton>,
 *   creating: OwnButton[], registration: Registration | null}} Memory
 */

/** @returns {Memory} the memory of a new account */
function empty() {
    return { account: '', cursor: '', questions: [], buttons: {}, creating: [], registration: null };
}

/**
 * What must survive a restart, in one file. A file and not states: the states database is
 * written with a delay, so a power cut could bring back a question that was answered.
 */
class Store {
    /**
     * @param {string} dir the data directory of the instance
     */
    constructor(dir) {
        this.dir = dir;
        this.file = path.join(dir, 'memory.json');
        /** @type {Memory} */
        this.data = empty();
        this.writing = Promise.resolve();
    }

    /** Reads the file. A missing or broken one starts empty. */
    async load() {
        await fs.mkdir(this.dir, { recursive: true });
        try {
            this.data = { ...empty(), ...JSON.parse(await fs.readFile(this.file, 'utf8')) };
        } catch {
            this.data = empty();
        }
    }

    /**
     * Changes the memory at once and resolves when the change is on the disk.
     *
     * @param {(data: Memory) => void} change changes the memory in place
     * @returns {Promise<void>}
     */
    update(change) {
        change(this.data);
        const write = this.writing.then(() => this.write());
        this.writing = write.catch(() => {});
        return write;
    }

    /**
     * The same, for a change that must not stop the work when the disk is full.
     *
     * @param {ioBroker.Logger} log says that the disk refused it
     * @param {(data: Memory) => void} change changes the memory in place
     * @returns {Promise<boolean>} whether the change is on the disk
     */
    save(log, change) {
        return this.update(change).then(
            () => true,
            err => {
                log.error(`Cannot write ${this.file}: ${err.message}. Check the disk`);
                return false;
            },
        );
    }

    /** Replaces the file in one step, so that a crash leaves the old or the new one. */
    async write() {
        const temporary = `${this.file}.tmp`;
        const handle = await fs.open(temporary, 'w', 0o600);
        try {
            await handle.writeFile(JSON.stringify(this.data));
            await handle.sync();
        } finally {
            await handle.close();
        }
        await fs.rename(temporary, this.file);
    }

    /**
     * Forgets everything when the key belongs to another number now.
     *
     * @param {string} account pingwa's account id
     */
    async useAccount(account) {
        if (this.data.account !== account) {
            await this.update(data => Object.assign(data, empty(), { account }));
        }
    }
}

module.exports = { Store };
