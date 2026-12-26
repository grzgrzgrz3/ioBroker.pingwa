'use strict';

const assert = require('node:assert/strict');

/** Loads main.js with a base class that needs no js-controller. */
function load() {
    const core = require.resolve('@iobroker/adapter-core');
    const main = require.resolve('./main');
    const saved = require.cache[core];
    class Adapter {
        constructor() {
            this.namespace = 'pingwa.0';
            this.written = [];
            this.log = { debug() {}, info() {}, warn() {}, error() {} };
        }
        on() {}
        setTimeout(run, ms) {
            return setTimeout(run, ms);
        }
        clearTimeout(timer) {
            clearTimeout(timer);
        }
        async subscribeForeignStatesAsync() {}
        async unsubscribeForeignStatesAsync() {}
        async setForeignStateAsync(id, state) {
            this.written.push([id, state]);
        }
        async setStateAsync(id, val) {
            this.written.push([id, val]);
        }
        async setState(id, val) {
            this.written.push([id, val]);
        }
    }
    try {
        require.cache[core] = /** @type {any} */ ({ id: core, loaded: true, exports: { Adapter, I18n: {} } });
        delete require.cache[main];
        return require('./main')({});
    } finally {
        delete require.cache[main];
        delete require.cache[core];
        if (saved) {
            require.cache[core] = saved;
        }
    }
}

describe('adapter', () => {
    /** @type {any} */
    let adapter;
    beforeEach(() => {
        adapter = load();
    });
    afterEach(() => adapter.lifetime.end());

    it('sets a state as a command and waits for its confirmation', async () => {
        const done = adapter.control(
            'hm.0.gate',
            true,
            () => 1000,
            state => state.ack && state.val === true,
        );
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(adapter.written, [['hm.0.gate', { val: true, ack: false }]]);
        adapter.onStateChange('hm.0.gate', { val: false, ack: true });
        adapter.onStateChange('hm.0.gate', { val: true, ack: true });
        assert.equal(await done, true);
        assert.equal(adapter.watchers.size, 0);
        assert.equal(adapter.lifetime.pending.size, 0);
    });

    it('does not set a state when the calls before it took too long', async () => {
        let late = false;
        adapter.subscribeForeignStatesAsync = async () => {
            late = true;
        };
        await assert.rejects(
            adapter.control(
                'hm.0.gate',
                true,
                () => (late ? 0 : 1000),
                () => true,
            ),
        );
        assert.deepEqual(adapter.written, []);
        assert.equal(adapter.lifetime.pending.size, 0);
        assert.equal(adapter.watchers.size, 0);
    });

    it('waits only as long as the tap has time after slow calls, also when the write hangs', async () => {
        let left = 1000;
        adapter.subscribeForeignStatesAsync = async () => {
            left = 30;
        };
        adapter.setForeignStateAsync = () => new Promise(() => {});
        const start = Date.now();
        assert.equal(
            await adapter.control(
                'hm.0.gate',
                true,
                () => left,
                () => true,
            ),
            false,
        );
        assert.ok(Date.now() - start < 500);
        assert.equal(adapter.lifetime.pending.size, 0);
    });

    it('ends a stop also when the states database hangs', async () => {
        adapter.setState = () => new Promise(() => {});
        const start = Date.now();
        await new Promise(resolve => void adapter.onUnload(resolve));
        assert.ok(Date.now() - start < 2500);
        assert.equal(adapter.lastWords.pending.size, 0);
    });

    it('writes an answer also while the instance stops, and nothing else', async () => {
        adapter.lifetime.end();
        await adapter.write('info.status', 'x');
        assert.deepEqual(adapter.written, []);
        await adapter.showAnswer({ late: true, text: 'Yes' });
        assert.equal(adapter.written.at(-1)[0], 'answer.json');
    });

    it('tells the system health about a key that is refused later', () => {
        adapter.texts = { t: key => key, all: key => key };
        adapter.account = { status: {} };
        adapter.showConnection(true);
        adapter.showConnection(false, 'err_unauthorized');
        assert.deepEqual(
            adapter.getHealth().map(({ check }) => check),
            ['keyRejected'],
        );
        adapter.showConnection(true);
        assert.deepEqual(adapter.getHealth(), []);
    });
});
