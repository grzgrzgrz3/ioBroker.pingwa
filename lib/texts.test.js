'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { COMMANDS, HELP } = require('./help');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const LANGUAGES = ['en', 'de', 'ru', 'pt', 'nl', 'fr', 'it', 'es', 'pl', 'uk', 'zh-cn'];

describe('texts', () => {
    const words = Object.fromEntries(LANGUAGES.map(lang => [lang, JSON.parse(read(`admin/i18n/${lang}.json`))]));

    it('has every text in every language, with the same placeholders', () => {
        const marks = text => (text.match(/%s/g) || []).length;
        for (const lang of LANGUAGES) {
            assert.deepEqual(Object.keys(words[lang]).sort(), Object.keys(words.en).sort(), lang);
            for (const [key, text] of Object.entries(words[lang])) {
                assert.ok(text.trim(), `${lang} ${key}`);
                assert.equal(marks(text), marks(words.en[key]), `${lang} ${key}`);
            }
        }
    });

    it('keeps names and commands as they are in every language', () => {
        const names = [
            ...['buttons.lastTap', 'tapResult', 'whatsapp-cmb.0', 'pingwa.0', 'sendMessage', 'getRecipients'],
            ...['timeoutSec', 'sendTo', '"menu"', '"keys"', '"start"', 'pingwa.dev', 'WhatsApp', 'ioBroker'],
            ...['CallMeBot', 'Blockly', 'Home Assistant', 'under answer'],
        ];
        for (const [key, english] of Object.entries(words.en)) {
            for (const name of names.filter(name => english.includes(name))) {
                for (const lang of LANGUAGES) {
                    assert.ok(words[lang][key].includes(name.replace('under ', '')), `${lang} ${key}: ${name}`);
                }
            }
        }
    });

    it('has a text for every key that the code and the settings page use', () => {
        const code = [
            'main.js',
            ...fs
                .readdirSync(__dirname)
                .filter(f => /^[^.]+\.js$/.test(f))
                .map(f => `lib/${f}`),
        ]
            .map(read)
            .join('\n');
        const used = [
            ...code.matchAll(
                /'((?:err|tap|status|people|skipped|st|health)_\w+|guest_(?:link_title|invited|active|expired|suspended)|guests_none)'/g,
            ),
        ].map(m => m[1]);
        const known = [
            ...code
                .slice(code.indexOf('KNOWN = new Set'))
                .split(']')[0]
                .matchAll(/'(\w+)'/g),
        ].map(m => `err_${m[1]}`);
        const page = [
            ...read('admin/jsonConfig.json').matchAll(/"(?:label|title|help|text|sendFirstByClick)": "([^"]+)"/g),
        ]
            .map(m => m[1])
            .filter(text => /^[a-z_]+$/.test(text));
        for (const key of [...used, ...known, ...page]) {
            assert.ok(words.en[key], key);
        }
    });

    it('describes every command that the adapter answers', () => {
        const source = read('main.js');
        const start = source.indexOf('this.commands = {');
        const handled = [...source.slice(start, source.indexOf('};', start)).matchAll(/^\s{12}(\w+):/gm)].map(
            m => m[1],
        );
        assert.deepEqual(COMMANDS.map(({ command }) => command).sort(), handled.sort());
        for (const { command } of COMMANDS) {
            assert.ok(HELP.includes(command), command);
        }
        assert.ok(HELP.split('\n').every(line => line.length <= 120));
    });
});

describe('Blockly', () => {
    const generators = {};
    const Blockly = {
        Words: {},
        Blocks: {},
        Sendto: { HUE: 1, blocks: {} },
        Translate: word => Blockly.Words[word].en,
        JavaScript: {
            forBlock: generators,
            ORDER_ATOMIC: 0,
            valueToCode: (block, name) => block.values[name] || '',
            statementToCode: (block, name) => block.statements?.[name] || '',
        },
    };
    vm.runInNewContext(read('admin/blockly.js'), { Blockly });
    const run = (type, block) => {
        const calls = [];
        const done = [];
        const code = generators[type]({ ...block, getFieldValue: name => block.fields[name] });
        vm.runInNewContext(code, { sendTo: (...args) => calls.push(args), act: what => done.push(what) });
        return { call: calls[0], done };
    };

    it('sends', () => {
        const { call } = run('pingwa_send', {
            fields: { INSTANCE: '.0', PRIORITY: 'urgent' },
            values: { TEXT: '"Hi"', RECIPIENT: '"Anna"' },
        });
        assert.equal(JSON.stringify(call), '["pingwa.0","send",{"text":"Hi","recipient":"Anna","priority":"urgent"}]');
    });

    it('asks, and runs the branch of the button that was tapped', async () => {
        const { call, done } = run('pingwa_ask', {
            fields: { INSTANCE: '.0', WAIT: 90 },
            values: { TEXT: '"Open?"', BUTTON0: '"Yes"', BUTTON2: '"No"' },
            statements: { DO0: 'act("yes");\n', DO2: 'act("no");\n', ELSE: 'act("none");\n' },
        });
        const [, , message, options, callback] = call;
        assert.deepEqual([...message.answers], ['Yes', 'No']);
        assert.equal(message.timeoutSec, 90);
        assert.ok(options.timeout > 90_000);
        await callback({ index: 1 });
        await callback({ index: 0 });
        await callback({ timeout: true });
        assert.deepEqual(done, ['no', 'yes', 'none']);
    });
});
