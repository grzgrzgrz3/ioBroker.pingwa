'use strict';

const { UserError } = require('./errors');

const MAX_BYTES = 5 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15_000;
const DATA_URL = /^data:[^,]*;base64,/i;
const BASE64 = /^[A-Za-z0-9+/_-]+={0,2}$/;
const IOB_FILE = /^iobfile:\/\/([^/]+)\/(.+)$/;

/**
 * @param {Buffer} data a file
 * @returns {string | null} its type, when WhatsApp can show it
 */
function imageType(data) {
    if (data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) {
        return 'image/png';
    }
    if (data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
        return 'image/jpeg';
    }
    if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') {
        return 'image/webp';
    }
    return null;
}

/** Loads the image of a message from what a script can give. */
class ImageLoader {
    /**
     * @param {{readFile: (adapter: string, path: string) => Promise<any>,
     *   lifetime: import('./lifetime').Lifetime, t: import('./i18n').Translate, fetch?: typeof globalThis.fetch}} options
     *   `readFile` reads ioBroker's file storage
     */
    constructor({ readFile, lifetime, t, fetch = globalThis.fetch }) {
        this.readFile = readFile;
        this.lifetime = lifetime;
        this.t = t;
        this.fetch = fetch;
    }

    /**
     * @param {any} file a Buffer, base64, a data URL, iobfile://, http(s)://, or {data}
     * @returns {Promise<{data: Buffer, contentType: string, filename: string}>} the image
     */
    async load(file) {
        const data = await this.read(file);
        if (!data.length) {
            throw this.refused('err_image_unreadable');
        }
        if (data.length > MAX_BYTES) {
            throw this.refused('err_image_too_large');
        }
        const contentType = imageType(data);
        if (!contentType) {
            throw this.refused('err_image_type');
        }
        return { data, contentType, filename: `image.${contentType.slice('image/'.length)}` };
    }

    /**
     * @param {string} key the text
     * @param {any} [cause] what happened
     * @returns {UserError} the error
     */
    refused(key, cause) {
        return new UserError(this.t(key), 'BAD_REQUEST', { cause });
    }

    /**
     * @param {any} file as for load()
     * @returns {Promise<Buffer>} the bytes
     */
    async read(file) {
        if (Buffer.isBuffer(file)) {
            return file;
        }
        if (file && typeof file === 'object') {
            // a Buffer that went through sendTo is {type: 'Buffer', data: [...]}
            return Array.isArray(file.data) ? Buffer.from(file.data) : this.read(file.data);
        }
        const text = String(file ?? '').trim();
        if (/^https?:\/\//i.test(text)) {
            return this.download(text);
        }
        const stored = IOB_FILE.exec(text);
        if (stored) {
            return this.readStored(stored[1], stored[2]);
        }
        const base64 = text.replace(DATA_URL, '').replace(/\s/g, '');
        if (!BASE64.test(base64)) {
            throw this.refused('err_image_unreadable');
        }
        return Buffer.from(base64, 'base64');
    }

    /**
     * @param {string} adapter the owner of the file, such as vis-2.0
     * @param {string} path the path in its storage
     * @returns {Promise<Buffer>} the bytes
     */
    async readStored(adapter, path) {
        try {
            const answer = await this.readFile(adapter, path);
            return Buffer.from(answer?.file ?? answer);
        } catch (err) {
            throw this.refused('err_image_unreadable', err);
        }
    }

    /**
     * Errors do not name the address: a camera's address can hold a password.
     *
     * @param {string} address http or https, with user:password@ if needed
     * @returns {Promise<Buffer>} the bytes, never more than one byte over the limit's chunk
     */
    async download(address) {
        const controller = new AbortController();
        const stop = () => controller.abort();
        const cancel = this.lifetime.after(DOWNLOAD_TIMEOUT_MS, stop);
        this.lifetime.signal.addEventListener('abort', stop);
        try {
            const url = new URL(address);
            /** @type {Record<string, string>} */
            const headers = {};
            if (url.username) {
                const login = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
                headers.Authorization = `Basic ${Buffer.from(login).toString('base64')}`;
                url.username = '';
                url.password = '';
            }
            const response = await this.fetch(url, { headers, signal: controller.signal });
            if (!response.ok || !response.body) {
                throw new Error(`HTTP ${response.status}`);
            }
            const chunks = [];
            let size = 0;
            for await (const chunk of response.body) {
                chunks.push(chunk);
                size += chunk.length;
                if (size > MAX_BYTES) {
                    break;
                }
            }
            return Buffer.concat(chunks);
        } catch (err) {
            throw this.refused('err_image_download', err);
        } finally {
            cancel();
            stop();
            this.lifetime.signal.removeEventListener('abort', stop);
        }
    }
}

module.exports = { ImageLoader, imageType };
