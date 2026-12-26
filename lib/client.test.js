'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { Bench, PNG, fastLifetime, pause, t, until } = require('../test/setup');
const { KEY, NEW_KEY } = require('../test/fake-pingwa');
const { ImageLoader } = require('./image');
const { LongPoll, spread } = require('./longpoll');
const { Pairing } = require('./pairing');
const { phoneFits } = require('./recipients');

describe('client', () => {
    let bench;
    let fake;
    beforeEach(async () => {
        bench = await new Bench().open();
        fake = bench.fake;
    });
    afterEach(() => bench.close());

    it('says that a key is wrong', async () => {
        const { client } = await bench.start({ apiKey: 'wrong', run: false });
        await assert.rejects(client.me(), { status: 401 });
    });

    it('calls a cut or broken key a wrong key, and does not name it', async () => {
        for (const apiKey of ['pw_live_abc…', 'pw_live\nabc']) {
            const { client } = await bench.start({ apiKey, run: false });
            await assert.rejects(
                client.me(),
                (/** @type {any} */ err) => err.status === 401 && !err.message.includes('pw_live'),
            );
        }
        assert.equal(fake.requests.length, 0);
    });

    it('reads Retry-After', async () => {
        const { client } = await bench.start({ run: false });
        fake.override('GET /v1/me', { status: 429, headers: { 'retry-after': '7' } });
        await assert.rejects(client.me(), { status: 429, retryAfter: 7 });
    });

    it('times out, and leaves no timer', async () => {
        const { client, lifetime } = await bench.start({ run: false });
        fake.override('GET /v1/me', () => new Promise(() => {}));
        await assert.rejects(client.me(), { code: 'network', message: 'timed out' });
        assert.equal(lifetime.open.size, 0);
    });

    it('uses the later of two clocks, so nothing old looks new', async () => {
        const { client } = await bench.start({ run: false });
        await client.measureClock();
        const { wall, uptime, server } = client.clock;
        client.now = () => wall - 3_600_000;
        client.uptime = () => uptime + 5000;
        assert.equal(client.serverNow(), server + 5000);
        client.now = () => wall + 60_000;
        assert.equal(client.serverNow(), server + 60_000);
    });

    it('does not read the clock from a slow answer', async () => {
        const { client } = await bench.start({ run: false });
        let now = 0;
        client.now = () => (now += 6000);
        await assert.rejects(client.measureClock(), { code: 'network' });
    });

    describe('long poll', () => {
        async function pauses(errors, random) {
            const seen = [];
            const lifetime = fastLifetime();
            lifetime.sleep = async ms => {
                seen.push(ms);
                if (seen.length === errors.length) {
                    lifetime.end();
                }
            };
            let i = 0;
            const poll = new LongPoll(() => Promise.reject(Object.assign(new Error('x'), errors[i++])), {
                lifetime,
                random,
            });
            await poll.run();
            return seen;
        }

        it('backs off, obeys Retry-After and slows down for a refused key', async () => {
            assert.deepEqual(
                await pauses([{}, {}, {}, {}, {}, {}], () => 0),
                [5000, 10000, 20000, 40000, 60000, 60000],
            );
            assert.deepEqual(await pauses([{ status: 429, retryAfter: 30 }], () => 0), [30000]);
            assert.deepEqual(await pauses([{ status: 401 }, { status: 401 }], () => 0), [300000, 600000]);
        });

        it('adds a random part to each pause', () => {
            assert.equal(
                spread(1000, () => 0),
                1000,
            );
            assert.equal(
                spread(1000, () => 1),
                1500,
            );
        });
    });

    describe('connect', () => {
        function pairing(life, extra = {}) {
            const keys = [];
            const texts = [];
            const pair = new Pairing({
                client: life.client,
                lastClient: life.client,
                store: life.store,
                lifetime: life.lifetime,
                t,
                encrypt: text => `#${text}`,
                decrypt: text => text.slice(1),
                apiKey: '',
                log: life.log,
                done: async key => void keys.push(key),
                status: text => void texts.push(text),
                restore: () => void texts.push('restored'),
                ...extra,
            });
            return { pair, keys, texts };
        }

        it('keeps the status of a connected number when a new code is not used', async () => {
            const life = await bench.start({ run: false });
            const { pair, keys, texts } = pairing(life, { apiKey: 'old' });
            await pair.start();
            fake.registrations.clear();
            await until(() => texts.length === 2);
            assert.equal(texts[1], 'restored');
            assert.deepEqual(keys, []);
            assert.equal(pair.link, null);
        });

        it('gets a key with one message in WhatsApp, tag iobroker', async () => {
            const life = await bench.start({ run: false });
            const { pair, keys } = pairing(life);
            const [link, same] = await Promise.all([pair.start(), pair.start()]);
            assert.equal(link, same);
            assert.deepEqual(
                fake.calls('POST /v1/registrations').map(({ json }) => json),
                [{ key_name: 'iobroker', tag: 'iobroker' }],
            );
            fake.verify();
            await until(() => keys.length);
            assert.deepEqual(keys, [NEW_KEY]);
            await until(() => life.store.data.registration === null);
        });

        it('goes on after a restart', async () => {
            const first = await bench.start({ run: false });
            await pairing(first).pair.start();
            assert.equal(first.store.data.registration.token.startsWith('#'), true);
            await first.stop();
            fake.verify();
            const second = await bench.start({ run: false });
            const { pair, keys } = pairing(second);
            pair.resume();
            await until(() => keys.length);
        });

        it('writes the key into the settings at the next start when the first try failed', async () => {
            const first = await bench.start({ run: false });
            const { pair } = pairing(first, { done: async () => Promise.reject(new Error('no objects')) });
            await pair.start();
            fake.verify();
            await until(() => first.store.data.registration?.apiKey);
            await pause(50);
            assert.equal(first.store.data.registration.apiKey, `#${NEW_KEY}`);
            await first.stop();
            const second = await bench.start({ run: false });
            const next = pairing(second);
            next.pair.resume();
            await until(() => next.keys.length);
            assert.deepEqual(next.keys, [NEW_KEY]);
            await until(() => second.store.data.registration === null);
        });

        it('leaves a key alone that the user entered later', async () => {
            const life = await bench.start({ run: false });
            await life.store.update(data => {
                data.registration = { id: 'r', token: '#t', link: '', expiresAt: 0, apiKey: '#new', replaces: '#old' };
            });
            const { pair, keys } = pairing(life, { apiKey: 'typed' });
            pair.resume();
            await until(() => life.store.data.registration === null);
            assert.deepEqual(keys, []);
        });

        it('does not write a key again that the settings have', async () => {
            const life = await bench.start({ run: false });
            await life.store.update(data => {
                data.registration = {
                    id: 'r',
                    token: '#t',
                    link: 'https://x',
                    expiresAt: 0,
                    apiKey: `#${NEW_KEY}`,
                    replaces: '#',
                };
            });
            const { pair, keys } = pairing(life, { apiKey: NEW_KEY });
            pair.resume();
            await until(() => life.store.data.registration === null);
            assert.deepEqual(keys, []);
        });

        it('says so when the answer with the new key was lost', async () => {
            const life = await bench.start({ run: false });
            const { pair, keys, texts } = pairing(life, { apiKey: 'old' });
            await pair.start();
            [...fake.registrations.values()][0].status = 'claimed';
            await until(() => texts.includes('restored'));
            assert.deepEqual(keys, []);
            assert.ok(life.log.lines.some(({ level, text }) => level === 'warn' && /not connected/.test(text)));
        });

        it('says that the link expired', async () => {
            const life = await bench.start({ run: false });
            const { pair, texts } = pairing(life);
            await pair.start();
            [...fake.registrations.values()][0].status = 'expired';
            await until(() => texts.some(text => text.includes('err_registration_expired')));
        });
    });

    describe('image', () => {
        const loader = (readFile = async () => ({ file: PNG })) =>
            new ImageLoader({ readFile, lifetime: fastLifetime(), t });

        it('takes a Buffer, base64, a data URL and a stored file', async () => {
            const forms = [
                PNG,
                JSON.parse(JSON.stringify(PNG)),
                PNG.toString('base64'),
                `data:image/png;base64,${PNG.toString('base64')}`,
                { data: PNG.toString('base64') },
                'iobfile://vis.0/a/b.png',
            ];
            for (const form of forms) {
                const { data, contentType } = await loader().load(form);
                assert.ok(data.equals(PNG));
                assert.equal(contentType, 'image/png');
            }
        });

        it('loads an address with a password, and never names it in an error', async () => {
            let login;
            const camera = http.createServer((req, res) => {
                login = req.headers.authorization;
                res.end(req.url === '/ok' ? PNG : 'no');
            });
            await new Promise(resolve => camera.listen(0, '127.0.0.1', () => resolve(undefined)));
            /** @type {any} */
            const address = camera.address();
            const host = `127.0.0.1:${address.port}`;
            try {
                assert.ok((await loader().load(`http://user:secret@${host}/ok`)).data.equals(PNG));
                assert.equal(login, `Basic ${Buffer.from('user:secret').toString('base64')}`);
                await assert.rejects(loader().load(`http://user:secret@${host}/bad`), { message: 'err_image_type' });
            } finally {
                camera.closeAllConnections();
                camera.close();
            }
            await assert.rejects(
                loader().load('http://user:secret@127.0.0.1:1/x'),
                error => !String(error).includes('secret'),
            );
        });

        it('refuses a disk path, another type and more than 5 MB', async () => {
            await assert.rejects(loader().load('/etc/passwd.'), { reason: 'BAD_REQUEST' });
            await assert.rejects(loader().load(Buffer.from('GIF89a')), { message: 'err_image_type' });
            await assert.rejects(loader().load(Buffer.alloc(5 * 1024 * 1024 + 1)), { message: 'err_image_too_large' });
        });
    });

    it('compares a phone number with a masked one', () => {
        const masked = '+********0002';
        assert.equal(phoneFits('+491713920002', masked), true);
        assert.equal(phoneFits('00491713920002', masked), true);
        assert.equal(phoneFits('01713920002', masked), true);
        assert.equal(phoneFits('+49171390002', masked), false);
        assert.equal(phoneFits('+491713920003', masked), false);
        assert.equal(phoneFits('+491713920002', ''), false);
    });

    it('never has the key in a log line', async () => {
        const life = await bench.start({ rows: [{ label: 'A' }] });
        fake.override('GET /v1/inbox', { status: 500 }, 2);
        await life.account.send({ text: 'x' });
        assert.ok(!JSON.stringify(life.log.lines).includes(KEY));
    });
});
