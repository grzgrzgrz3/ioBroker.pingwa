'use strict';

const assert = require('node:assert/strict');
const { Bench, device, pause, until } = require('../test/setup');
const { castValue } = require('./buttons');

const GATE = { label: 'Open gate', state: 'hm.0.gate', value: 'true' };

describe('menu buttons', () => {
    let bench;
    let fake;
    const confirms = () => ({ 'hm.0.gate': device('boolean') });
    const ready = life => until(() => life.of('synced').length, 'the sync');
    beforeEach(async () => {
        bench = await new Bench().open();
        fake = bench.fake;
    });
    afterEach(() => bench.close());

    async function tapped(options, tapOptions) {
        const life = await bench.start({ rows: [GATE], devices: confirms(), ...options });
        await ready(life);
        fake.tap(fake.actions[0], tapOptions);
        await until(() => !fake.events.length);
        return life;
    }

    describe('sync', () => {
        it('creates, renames and removes only its own buttons', async () => {
            fake.actions.push({ id: 'other', label: 'From Homey', kind: 'trigger', target_url: null });
            const first = await bench.start({ rows: [GATE, { label: 'Light', state: 'a.0.b', value: '1' }] });
            await ready(first);
            const gate = fake.actions.find(({ label }) => label === 'Open gate').id;
            await first.stop();
            const second = await bench.start({ rows: [{ ...GATE, label: 'Gate', confirm: true }] });
            await ready(second);
            assert.deepEqual(
                fake.actions.map(({ id, label }) => [id, label]),
                [
                    ['other', 'From Homey'],
                    [gate, 'Gate'],
                ],
            );
            assert.equal(fake.actions[1].confirm, true);
        });

        it('swaps the labels of two rows', async () => {
            const rows = [
                { label: 'A', state: 'x.0.a' },
                { label: 'B', state: 'x.0.b' },
            ];
            const first = await bench.start({ rows });
            await ready(first);
            await first.stop();
            const second = await bench.start({
                rows: [
                    { label: 'B', state: 'x.0.a' },
                    { label: 'A', state: 'x.0.b' },
                ],
            });
            await ready(second);
            const byLabel = Object.fromEntries(
                [...second.buttons.byId.values()].map(({ label, state }) => [label, state]),
            );
            assert.deepEqual(byLabel, { A: 'x.0.b', B: 'x.0.a' });
            assert.deepEqual(second.buttons.problems, []);
        });

        it('uses a button that exists, asks "are you sure?" when the row wants it, and never deletes it', async () => {
            fake.actions.push({ id: 'old', label: 'Open gate', kind: 'trigger', target_url: null, confirm: false });
            const first = await bench.start({ rows: [{ ...GATE, confirm: true }] });
            await ready(first);
            assert.equal(fake.actions.length, 1);
            assert.equal(fake.actions[0].confirm, true);
            await first.stop();
            const second = await bench.start({ rows: [] });
            await pause(50);
            assert.equal(fake.actions.length, 1);
            assert.equal(fake.calls('GET /v1/actions/events').length <= 1, true);
            await second.stop();
        });

        it('keeps the other buttons when the plan refuses one', async () => {
            fake.override('POST /v1/actions', { status: 402, body: { detail: { error: 'plan_limit' } } });
            const life = await bench.start({ rows: [{ label: 'One' }, { label: 'Two' }] });
            await ready(life);
            assert.deepEqual(
                fake.actions.map(({ label }) => label),
                ['Two'],
            );
            assert.deepEqual(life.buttons.problems, ['One: err_plan_limit']);
        });

        it('keeps the other buttons when pingwa refuses a new name', async () => {
            const light = { label: 'Light', state: 'a.0.b' };
            const first = await bench.start({ rows: [GATE, light] });
            await ready(first);
            await first.stop();
            fake.actions.push({ id: 'url', label: 'Camera', kind: 'trigger', target_url: 'https://x' });
            const second = await bench.start({ rows: [{ ...GATE, label: 'Camera' }, light] });
            await ready(second);
            assert.deepEqual(second.buttons.problems, ['err_label_taken(Camera)']);
            assert.equal(second.buttons.byId.size, 2);
            await until(() => fake.calls('GET /v1/actions/events').length);
            // it still knows that the button is its own
            assert.equal(Object.keys(second.store.data.buttons).length, 2);
        });

        it('gives the name of a deleted button to another one, in other letters too', async () => {
            const door = { label: 'Door', state: 'a.0.door' };
            const first = await bench.start({ rows: [{ label: 'Gate', state: 'a.0.gate' }, door] });
            await ready(first);
            await first.stop();
            const second = await bench.start({ rows: [{ ...door, label: 'gate' }] });
            await ready(second);
            assert.deepEqual(second.buttons.problems, []);
            assert.deepEqual(
                fake.actions.map(({ label }) => label),
                ['gate'],
            );
        });

        it('takes away only an "are you sure?" that it set itself', async () => {
            const first = await bench.start({ rows: [GATE, { label: 'Light', confirm: true }] });
            await ready(first);
            await first.stop();
            const [gate, light] = fake.actions;
            gate.confirm = true;
            const second = await bench.start({ rows: [GATE, { label: 'Light' }] });
            await ready(second);
            assert.equal(gate.confirm, true);
            assert.equal(light.confirm, false);
        });

        it('still knows its own button when the answer of the creation was lost', async () => {
            fake.override('POST /v1/actions', request => {
                fake.action('POST', undefined, request.json, () => null);
                return { status: 502 };
            });
            const first = await bench.start({ rows: [GATE] });
            await ready(first);
            assert.equal(fake.actions.length, 1);
            await first.stop();
            const second = await bench.start({ rows: [] });
            await until(() => !fake.actions.length);
            await until(() => !Object.keys(second.store.data.buttons).length);
        });

        it('ends when the stop comes while the last button goes', async () => {
            const life = await bench.start({ run: false });
            life.store.data.buttons = { gone: { label: 'Gate', state: 'a.0.b', value: '1', confirm: false } };
            life.buttons.on.synced = () => life.lifetime.end();
            const ended = life.buttons.run().then(() => true);
            assert.equal(await Promise.race([ended, pause(500)]), true);
        });

        it('keeps an "are you sure?" of pingwa when a script button gets a new name', async () => {
            const first = await bench.start({ rows: [{ label: 'Garage', script: true }] });
            await ready(first);
            await first.stop();
            fake.actions[0].confirm = true;
            const second = await bench.start({ rows: [{ label: 'Garage door', script: true }] });
            await ready(second);
            assert.deepEqual(
                fake.actions.map(({ label, confirm }) => [label, confirm]),
                [['Garage door', true]],
            );
        });

        it('takes the "are you sure?" away later when pingwa refused it once', async () => {
            const first = await bench.start({ rows: [{ ...GATE, confirm: true }] });
            await ready(first);
            await first.stop();
            const [{ id }] = fake.actions;
            fake.override(`PATCH /v1/actions/${id}`, {
                status: 403,
                body: { detail: { error: 'insufficient_scope' } },
            });
            const second = await bench.start({ rows: [GATE] });
            await ready(second);
            assert.equal(fake.actions[0].confirm, true);
            await second.stop();
            const third = await bench.start({ rows: [GATE] });
            await ready(third);
            assert.equal(fake.actions[0].confirm, false);
        });

        it('runs taps also with a full disk', async () => {
            const life = await bench.start({ rows: [GATE], devices: confirms(), run: false });
            life.store.write = async () => Promise.reject(new Error('ENOSPC'));
            life.done = life.buttons.run();
            await ready(life);
            fake.tap(fake.actions[0]);
            await until(() => fake.results.length);
            assert.equal(life.writes.length, 1);
        });

        it('does not use a button without the "are you sure?" that the row wants', async () => {
            fake.actions.push({ id: 'old', label: 'Open gate', kind: 'trigger', target_url: null, confirm: false });
            fake.override('PATCH /v1/actions/old', { status: 403, body: { detail: { error: 'insufficient_scope' } } });
            const life = await bench.start({ rows: [{ ...GATE, confirm: true }] });
            await ready(life);
            assert.equal(life.buttons.byId.size, 0);
            assert.equal(life.buttons.problems.length, 1);
        });

        it('listens for no taps without a button', async () => {
            await bench.start({ rows: [] });
            await pause(100);
            assert.equal(fake.calls('GET /v1/actions/events').length, 0);
        });
    });

    describe('tap', () => {
        it('sets the state and sends one result', async () => {
            const life = await tapped({}, { actor: { role: 'guest', name: 'Anna' } });
            await until(() => fake.results.length);
            assert.deepEqual(life.writes, [{ id: 'hm.0.gate', value: true }]);
            assert.equal(fake.results[0].ok, true);
            assert.equal(fake.results[0].reply, 'tap_done');
            assert.equal(life.of('tap')[0].from, 'Anna');
            assert.equal(life.of('tap')[0].role, 'guest');
            assert.equal(fake.sent.length, 0);
        });

        it('runs once when the same tap comes twice', async () => {
            const life = await tapped({}, { runId: 'same' });
            await until(() => fake.results.length);
            fake.tap(fake.actions[0], { runId: 'same' });
            await until(() => !fake.events.length);
            await pause(80);
            assert.equal(life.writes.length, 1);
        });

        it('runs once with two instances on one number', async () => {
            const first = await bench.start({ rows: [GATE], devices: confirms() });
            await ready(first);
            const second = await bench.start({ rows: [GATE], devices: confirms(), dir: `${bench.dir}/second` });
            await ready(second);
            await until(() => fake.calls('GET /v1/actions/events').length >= 2);
            fake.tap(fake.actions[0]);
            await until(() => fake.results.length);
            await pause(80);
            assert.equal(first.writes.length + second.writes.length, 1);
            assert.equal(fake.results.length, 1);
        });

        it('does not repeat a tap after a restart in the middle', async () => {
            const slow = { 'hm.0.gate': device('boolean', ({ ms, lifetime }) => lifetime.sleep(ms).then(() => false)) };
            const life = await tapped({ devices: slow });
            await until(() => life.writes.length);
            await life.stop();
            assert.match(fake.results[0].reply, /^tap_unconfirmed/);
            const next = await bench.start({ rows: [GATE], devices: confirms() });
            await ready(next);
            await pause(80);
            assert.equal(next.writes.length, 0);
        });

        it('ignores a tap that is too old', async () => {
            const life = await tapped({}, { age: 11_000 });
            await pause(80);
            assert.equal(life.writes.length, 0);
            assert.equal(fake.results.length, 0);
        });

        it('reads the clock before each tap: this computer can have slept', async () => {
            const life = await bench.start({ rows: [GATE], devices: confirms() });
            await ready(life);
            await until(() => fake.calls('GET /v1/actions/events').length);
            // five minutes pass that this computer does not see
            fake.tap(fake.actions[0]);
            fake.clockOffset = 300_000;
            await pause(100);
            assert.equal(life.writes.length, 0);
        });

        it('switches nothing when the clock cannot be read', async () => {
            const life = await bench.start({ rows: [GATE], devices: confirms() });
            await ready(life);
            fake.override('GET /v1/me', { status: 503 }, 5);
            fake.tap(fake.actions[0]);
            await pause(100);
            assert.equal(life.writes.length, 0);
        });

        it('says that the device did not confirm', async () => {
            await tapped({ devices: { 'hm.0.gate': device('boolean', () => false) } });
            await until(() => fake.results.length);
            assert.equal(fake.results[0].reply, 'tap_unconfirmed(Open gate)');
        });

        it('fails for a missing state, a wrong value and a button of another program', async () => {
            fake.actions.push({ id: 'other', label: 'Other', kind: 'trigger', target_url: null });
            const rows = [GATE, { label: 'Bad', state: 'a.0.n', value: 'x' }];
            const life = await bench.start({ rows, devices: { 'a.0.n': device('number') } });
            await ready(life);
            for (const action of fake.actions) {
                fake.tap(action);
            }
            await until(() => fake.results.length === 3);
            assert.deepEqual(fake.results.map(({ ok, reply }) => `${ok} ${reply}`).sort(), [
                'false tap_bad_value',
                'false tap_no_state',
                'false tap_unknown',
            ]);
            assert.equal(life.writes.length, 0);
        });

        it('lets a script give the result', async () => {
            const life = await tapped({ rows: [{ label: 'Status', script: true }] });
            await until(() => life.of('tap').length);
            assert.equal(life.buttons.scriptResult(life.of('tap')[0].runId, true, 'All closed'), true);
            await until(() => fake.results.length);
            assert.equal(fake.results[0].reply, 'All closed');
            assert.equal(life.buttons.scriptResult(life.of('tap')[0].runId, true, 'again'), false);
        });

        it('switches nothing when ioBroker stalls before the write', async () => {
            const stalled = device('boolean');
            stalled.before = async () => {
                fake.clockOffset = 0;
                life.client.clock.wall -= 20_000;
            };
            const life = await bench.start({ rows: [GATE], devices: { 'hm.0.gate': stalled } });
            await ready(life);
            fake.tap(fake.actions[0]);
            await until(() => life.log.lines.some(({ text }) => text.includes('too late')));
            assert.deepEqual(life.writes, []);
        });

        it('says "got it", not "done", for a state that nothing confirms', async () => {
            await tapped({
                rows: [{ label: 'Garage', state: '0_userdata.0.garage' }],
                devices: { '0_userdata.0.garage': device('boolean') },
            });
            await until(() => fake.results.length);
            assert.equal(fake.results[0].reply, 'tap_received');
        });

        describe('with a state and a script', () => {
            const rows = [{ ...GATE, script: true }];

            it('says that the device did not confirm when the script gives no text', async () => {
                const life = await tapped({ rows, devices: { 'hm.0.gate': device('boolean', () => false) } });
                await until(() => life.of('tap').length);
                life.buttons.scriptResult(life.of('tap')[0].runId, true, '');
                await until(() => fake.results.length);
                assert.equal(fake.results[0].reply, 'tap_unconfirmed(Open gate)');
            });

            it('does not say "could not run" when only the script is silent', async () => {
                const life = await tapped({ rows });
                await until(() => fake.results.length);
                assert.equal(life.writes.length, 1);
                assert.equal(fake.results[0].ok, true);
                assert.equal(fake.results[0].reply, 'tap_script_silent(Open gate)');
            });
        });

        it('says that a script gave no result', async () => {
            await tapped({ rows: [{ label: 'Status', script: true }] });
            await until(() => fake.results.length);
            assert.equal(fake.results[0].ok, false);
            assert.equal(fake.results[0].reply, 'tap_no_result');
        });
    });

    it('casts values to the type of the state', () => {
        assert.equal(castValue('', 'boolean'), true);
        assert.equal(castValue('aus', 'boolean'), false);
        assert.equal(castValue('maybe', 'boolean'), undefined);
        assert.equal(castValue('21,5', 'number'), 21.5);
        assert.equal(castValue('', 'number'), undefined);
        assert.equal(castValue('5', 'string'), '5');
    });
});
