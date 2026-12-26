'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { tests } = require('@iobroker/testing');
const { FakePingwa, KEY, NEW_KEY } = require('./fake-pingwa');

const ID = 'system.adapter.pingwa.0';

/** Waits until a value is right; fails after 20 seconds. */
async function until(read, check, what) {
    const end = Date.now() + 20_000;
    let value;
    do {
        value = await read();
        if (check(value)) {
            return value;
        }
        await new Promise(resolve => setTimeout(resolve, 100));
    } while (Date.now() < end);
    throw new Error(`${what} did not come; the last value was ${JSON.stringify(value)}`);
}

// Runs the adapter in a real js-controller, against a fake pingwa
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('with a fake pingwa', getHarness => {
            /** @type {any} */
            let harness;
            let fake;
            const state = id => harness.states.getStateAsync(`pingwa.0.${id}`).then(value => value?.val);
            const send = (command, message) =>
                new Promise(resolve => harness.sendTo('pingwa.0', command, message, resolve));
            /** Starts the adapter, also a second time: the harness allows only one start for each suite. */
            const start = async () => {
                harness._adapterExit = undefined;
                harness.removeAllListeners('failed');
                // the job of js-controller, which does not run here
                await harness.states.setStateAsync(`${ID}.alive`, { val: false, ack: true });
                await harness.startAdapter({
                    NODE_OPTIONS: `--require ${path.join(__dirname, 'use-fake.js')}`,
                    PINGWA_FAKE_URL: fake.url,
                });
                await until(
                    () => harness.states.getStateAsync(`${ID}.alive`),
                    value => value?.val === true,
                    'the start',
                );
            };
            const started = () =>
                until(
                    () => state('info.connection'),
                    value => value === true,
                    'info.connection',
                );

            before(async function () {
                this.timeout(45_000);
                harness = getHarness();
                fake = await new FakePingwa().start();
                await harness.objects.setObjectAsync('test.0.gate', {
                    type: 'state',
                    common: { name: 'gate', type: 'boolean', role: 'switch', read: true, write: true },
                    native: {},
                });
                await harness.enableSendTo();
            });
            after(() => fake.stop());
            // a failed test must not leave the adapter running for the next one
            afterEach(async function () {
                this.timeout(10_000);
                if (this.currentTest?.state === 'failed') {
                    await harness.stopAdapter();
                }
            });

            it('starts without a key, and connects with one message in WhatsApp', async function () {
                this.timeout(45_000);
                await start();
                const status = await until(() => state('info.status'), Boolean, 'info.status');
                assert.match(status, /No WhatsApp number/);
                assert.equal((await send('send', { text: 'x' })).reason, 'NOT_CONNECTED');
                assert.match((await send('connectLink', {})).openUrl, /^https:\/\/wa\.me\//);
                fake.verify();
                const stored = await until(
                    () => harness.objects.getObjectAsync(ID),
                    object => Boolean(object.native.apiKey),
                    'the key',
                );
                assert.match(stored.native.apiKey, /^\$\/aes-192-cbc:/);
                assert.deepEqual(stored.protectedNative, ['apiKey']);
                // js-controller does this in a real installation
                await harness.stopAdapter();
                await start();
                await started();
                assert.equal(fake.requests.at(-1).headers.authorization, `Bearer ${NEW_KEY}`);
                await harness.stopAdapter();
            });

            it('sends, asks and runs a menu button', async function () {
                this.timeout(45_000);
                await harness.changeAdapterConfig('pingwa', {
                    native: {
                        apiKey: KEY,
                        buttons: [{ label: 'Open gate', state: 'test.0.gate', value: 'true', reply: 'Gate is open' }],
                    },
                });
                await start();
                await started();
                assert.equal(await state('info.messagesLeft'), 8);

                const cmb = await send('send', { text: 'from a CallMeBot script', phone: '+491713920002' });
                assert.equal(cmb.result, 'Message sent');
                assert.equal((await send('send', 'plain text')).ok, true);
                assert.equal((await send('nonsense', {})).reason, 'NOT_SUPPORTED');
                assert.ok((await send('help', {})).commands.length > 5);
                assert.deepEqual(await send('getHealth', { lang: 'en' }), []);

                await harness.states.setStateAsync('pingwa.0.sendMessage', { val: 'from the state', ack: false });
                await until(
                    () => fake.sent.length,
                    count => count === 3,
                    'the message of the state',
                );
                await until(
                    () => harness.states.getStateAsync('pingwa.0.sendMessage'),
                    value => value.ack,
                    'the ack',
                );

                const answer = send('ask', { text: 'Open?', answers: ['Yes', 'No'], timeoutSec: 30 });
                await until(() => fake.questions.size, Boolean, 'the question');
                fake.answer([...fake.questions.keys()][0], { button: 0 });
                assert.equal((await answer).index, 0);
                await until(
                    () => state('answer.text'),
                    value => value === 'Yes',
                    'answer.text',
                );

                await until(() => fake.calls('GET /v1/actions/events').length, Boolean, 'the listener');
                harness.on('stateChange', (id, value) => {
                    if (id === 'test.0.gate' && value && !value.ack) {
                        void harness.states.setStateAsync(id, { val: value.val, ack: true });
                    }
                });
                fake.tap(fake.actions[0]);
                await until(() => fake.results.length, Boolean, 'the result');
                assert.equal(fake.results[0].reply, 'Gate is open');
                const lastTap = JSON.parse(String(await state('buttons.lastTap')));
                assert.equal(lastTap.label, 'Open gate');
            });

            it('stops at once, keeps an open question and starts again', async function () {
                this.timeout(45_000);
                await send('ask', { text: 'Later?', answers: ['OK'], timeoutSec: 1 });
                const question = String([...fake.questions.keys()].at(-1));
                const before = Date.now();
                await harness.stopAdapter();
                assert.ok(Date.now() - before < 5000);
                assert.equal(await state('info.connection'), false);
                fake.answer(question, { button: 0 });
                await start();
                const json = await until(
                    () => state('answer.json'),
                    value => String(value).includes('Later?'),
                    'the late answer',
                );
                assert.equal(JSON.parse(String(json)).late, true);
                assert.ok(!harness.getLogs().some(({ raw }) => raw.includes(KEY)), 'no key in the log');
                assert.deepEqual(harness.getLogs('error'), []);
            });
        });
    },
});
