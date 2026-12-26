'use strict';

const assert = require('node:assert/strict');
const { Bench, PNG, pause, until } = require('../test/setup');

describe('account', () => {
    let bench;
    let fake;
    beforeEach(async () => {
        bench = await new Bench().open();
        fake = bench.fake;
    });
    afterEach(() => bench.close());

    describe('send', () => {
        it('sends a text to the owner', async () => {
            const { account } = await bench.start();
            const result = await account.send({ text: ' Hello ' });
            assert.equal(result.ok, true);
            assert.equal(result.sent, 1);
            assert.ok(result.id);
            assert.deepEqual(
                fake.sent.map(({ text, to }) => ({ text, to })),
                [{ text: 'Hello', to: undefined }],
            );
        });

        it('sends an image as a file', async () => {
            const { account } = await bench.start();
            await account.send({ text: 'Door', image: { data: PNG, contentType: 'image/png', filename: 'image.png' } });
            const [{ multipart }] = fake.sent;
            assert.ok(multipart.includes(PNG));
            assert.ok(multipart.includes('image/png'));
            assert.ok(multipart.includes('Door'));
        });

        it('sends to the team, a member by name, and the default recipient', async () => {
            fake.members = [{ id: 'm1', name: 'Anna', active: true, phone: '+********1111' }];
            const { account } = await bench.start({ defaultRecipient: 'Anna' });
            assert.equal((await account.send({ text: 'a', recipient: 'team' })).sent, 2);
            await account.send({ text: 'b', recipient: 'anna' });
            await account.send({ text: 'c' });
            await account.send({ text: 'd', recipient: 'me' });
            assert.deepEqual(
                fake.sent.map(({ to }) => to),
                ['team', ['m1'], ['m1'], undefined],
            );
        });

        it('takes the phone number of a CallMeBot script, never a stranger', async () => {
            const { account } = await bench.start();
            await account.send({ text: 'a', recipient: '+49 171 3920002' });
            await assert.rejects(account.send({ text: 'b', recipient: '+491713920099' }), {
                reason: 'NOT_FOUND',
                message: 'err_unknown_phone',
            });
            assert.equal(fake.sent.length, 1);
        });

        it('says that a held message waits', async () => {
            const { account } = await bench.start();
            fake.override('POST /v1/notify', { status: 202, body: { id: 'x', status: 'held', held_until: 'T' } });
            assert.equal((await account.send({ text: 'a', priority: 'low' })).heldUntil, 'T');
            assert.equal(fake.calls('POST /v1/notify')[0].json.priority, 'low');
        });

        it('reports a used quota once as a limit, and sends nothing', async () => {
            const { account, of } = await bench.start();
            fake.override('POST /v1/notify', {
                status: 402,
                body: { detail: { error: 'quota_exceeded', message: 'no' } },
            });
            await assert.rejects(account.send({ text: 'a' }), { message: 'err_quota_exceeded', reason: 'NOT_ALLOWED' });
            assert.equal(of('limit').length, 1);
            assert.equal(fake.calls('POST /v1/notify').length, 1);
        });

        it('repeats a lost request with the same key, so it sends once', async () => {
            const { account } = await bench.start();
            fake.override('POST /v1/notify', request => {
                fake.idempotent.set(request.headers['idempotency-key'], fake.post('/v1/notify', request));
                return 'drop';
            });
            await account.send({ text: 'once' });
            assert.equal(fake.calls('POST /v1/notify').length, 2);
            assert.equal(fake.sent.length, 1);
        });

        it('does not call a message sent that never left pingwa', async () => {
            const { account } = await bench.start();
            fake.override('POST /v1/notify', { status: 503, body: { detail: { error: 'delivery_enqueue_failed' } } });
            await assert.rejects(account.send({ text: 'a' }), { message: 'err_server(503)' });
            assert.equal(fake.calls('POST /v1/notify').length, 1);
        });

        it('refuses an empty text', async () => {
            const { account } = await bench.start();
            await assert.rejects(account.send({ text: '  ' }), { reason: 'BAD_REQUEST' });
        });
    });

    describe('ask', () => {
        const ask = { text: 'Open?', answers: ['Yes', 'No'], name: 'gate', timeoutSec: 60 };
        const asked = () => until(() => fake.questions.size, 'the question');
        const firstId = () => [...fake.questions.keys()][0];

        it('gives the answer to the caller and to the states', async () => {
            const { account, of, store } = await bench.start();
            const result = account.ask(ask, true);
            await asked();
            fake.answer(firstId(), { button: 1 });
            const { answer } = await result;
            assert.equal(answer.text, 'No');
            assert.equal(answer.index, 1);
            await until(() => of('answer').length);
            assert.equal(of('answer')[0].late, false);
            assert.equal(of('answer')[0].name, 'gate');
            assert.deepEqual(store.data.questions, []);
        });

        it('finds an answer that came before the question was stored', async () => {
            const { account } = await bench.start();
            fake.override('POST /v1/ask', request => {
                const posted = fake.post('/v1/ask', request);
                fake.answer(posted.body.message_id, { button: 0, inbox: false });
                return posted;
            });
            assert.equal((await account.ask(ask, true)).answer.index, 0);
        });

        it('answers a timeout, and gives the late answer to the states once', async () => {
            const { account, of } = await bench.start();
            const { id, answer } = await account.ask({ ...ask, timeoutSec: 1 }, true);
            assert.equal(answer, null);
            fake.answer(id, { button: 0 });
            fake.write('something else');
            await until(() => of('answer').length);
            await pause(150);
            assert.equal(of('answer').length, 1);
            assert.equal(of('answer')[0].late, true);
        });

        it('hands out an answer once when many checks run', async () => {
            const { account, of } = await bench.start();
            const { id } = await account.ask(ask, false);
            fake.answer(id, { button: 0 });
            await Promise.all([account.settle(), account.settle(), account.settle()]);
            await pause(100);
            assert.equal(of('answer').length, 1);
        });

        it('finds the answer after a restart', async () => {
            const first = await bench.start();
            const { id } = await first.account.ask(ask, false);
            await first.stop();
            fake.answer(id, { button: 0 });
            // the inbox position can be past the answer
            await first.store.update(data => void (data.cursor = fake.iso(fake.now() + 1000)));
            const second = await bench.start();
            await until(() => second.of('answer').length);
            assert.equal(second.of('answer')[0].question, 'Open?');
            await second.stop();
            const third = await bench.start();
            await pause(100);
            assert.equal(third.of('answer').length, 0);
        });

        it('gives an answer to the states when the instance stops at that moment', async () => {
            const life = await bench.start();
            const { id } = await life.account.ask(ask, false);
            const write = life.store.write.bind(life.store);
            let writing = false;
            life.store.write = async () => {
                writing = true;
                await pause(50);
                await write();
            };
            fake.answer(id, { button: 0, inbox: false });
            void life.account.settle();
            await until(() => writing);
            await life.stop();
            assert.equal(life.of('answer').length, 1);
        });

        it('starts nothing, but loses nothing, when the disk refuses a write', async () => {
            const life = await bench.start();
            const { id } = await life.account.ask(ask, false);
            life.store.write = async () => Promise.reject(new Error('ENOSPC'));
            fake.answer(id, { button: 0, inbox: false });
            await life.account.settle();
            assert.equal(life.of('answer').length, 0);
            assert.equal(life.of('missed').length, 1);
            assert.ok(life.log.lines.some(({ level, text }) => level === 'error' && text.includes('ENOSPC')));
        });

        it('finds an answer through the inbox also when the disk refuses every write', async () => {
            const life = await bench.start();
            const { id } = await life.account.ask(ask, false);
            await pause(100);
            life.store.write = async () => Promise.reject(new Error('ENOSPC'));
            fake.answer(id, { button: 0 });
            await until(() => life.of('missed').length);
            await until(() => life.of('message').length);
            assert.equal(life.of('answer').length, 0);
        });

        it('says which question it forgot when too many are open', async () => {
            const life = await bench.start();
            for (let i = 0; i <= 50; i++) {
                await life.account.ask({ ...ask, text: `Question ${i}` }, false);
            }
            assert.equal(life.store.data.questions.length, 50);
            assert.ok(life.log.lines.some(({ level, text }) => level === 'warn' && text.includes('"Question 0"')));
        });

        it('looks again when the check of a question failed', async () => {
            const { account, of } = await bench.start();
            const { id } = await account.ask(ask, false);
            fake.override(`GET /v1/messages/${id}/reply`, { status: 503 }, 2);
            fake.answer(id, { button: 0 });
            await until(() => of('answer').length);
        });

        it('starts nothing for an answer older than 10 minutes', async () => {
            const { account, of } = await bench.start();
            const { id } = await account.ask(ask, false);
            fake.answer(id, { button: 0, at: fake.now() - 11 * 60_000, inbox: false });
            await account.settle();
            assert.equal(of('answer').length, 0);
            assert.equal(of('missed')[0].text, 'Yes');
        });

        it('forgets a question that pingwa does not know', async () => {
            const { account, store } = await bench.start();
            const { id } = await account.ask(ask, false);
            fake.questions.delete(id);
            await account.settle();
            assert.deepEqual(store.data.questions, []);
        });

        it('ends the wait when the instance stops, and keeps the question', async () => {
            const life = await bench.start();
            const result = life.account.ask(ask, true);
            await until(() => life.store.data.questions.length);
            await life.stop();
            assert.equal((await result).answer, null);
            assert.equal(life.store.data.questions.length, 1);
        });

        it('refuses four buttons and a long button', async () => {
            const { account } = await bench.start();
            await assert.rejects(account.ask({ text: 'a', answers: ['1', '2', '3', '4'] }, false), {
                reason: 'BAD_REQUEST',
            });
            await assert.rejects(account.ask({ text: 'a', answers: ['x'.repeat(21)] }, false), {
                reason: 'BAD_REQUEST',
            });
            assert.equal(fake.sent.length, 0);
        });
    });

    describe('inbox', () => {
        it('hands out a new message once, also after a restart', async () => {
            const first = await bench.start();
            await until(() => first.store.data.cursor);
            await pause(5);
            fake.write('hello', { from: { name: 'Anna' } });
            await until(() => first.of('message').length);
            assert.equal(first.of('message')[0].from, 'Anna');
            await first.stop();
            const second = await bench.start();
            await pause(100);
            assert.equal(second.of('message').length, 0);
        });

        it('skips a message from a long time ago', async () => {
            const first = await bench.start();
            await until(() => first.store.data.cursor);
            await first.stop();
            await first.store.update(data => void (data.cursor = fake.iso(fake.now() - 3_600_000)));
            fake.write('open the gate', { created_at: fake.iso(fake.now() - 1_800_000) });
            const second = await bench.start();
            await pause(100);
            assert.equal(second.of('message').length, 0);
        });

        it('says when pingwa rejects the key', async () => {
            const { of } = await bench.start();
            await until(() => of('connected').includes(true));
            fake.keys.clear();
            fake.wake();
            await until(() => of('connected').at(-1) === false);
        });

        it('comes back after the network was lost', async () => {
            const { of } = await bench.start();
            fake.override('GET /v1/inbox', 'drop', 3);
            await until(() => of('connected').includes(false));
            await until(() => of('connected').at(-1) === true);
        });
    });

    it('stops every request and timer', async () => {
        const life = await bench.start({ rows: [{ label: 'Light' }] });
        await until(() => fake.calls('GET /v1/actions/events').length);
        const started = Date.now();
        await life.stop();
        assert.ok(Date.now() - started < 200);
        assert.equal(life.lifetime.open.size, 0);
        const { length } = fake.requests;
        await pause(150);
        assert.equal(fake.requests.length, length);
    });
});
