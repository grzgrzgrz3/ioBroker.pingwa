'use strict';

/* global Blockly, main */

Blockly.Words['pingwa_send'] = { en: 'WhatsApp message (pingwa)', de: 'WhatsApp-Nachricht (pingwa)' };
Blockly.Words['pingwa_ask'] = { en: 'WhatsApp question (pingwa)', de: 'WhatsApp-Frage (pingwa)' };
Blockly.Words['pingwa_text'] = { en: 'text', de: 'Text' };
Blockly.Words['pingwa_recipient'] = { en: 'to (name, optional)', de: 'an (Name, optional)' };
Blockly.Words['pingwa_file'] = { en: 'image (optional)', de: 'Bild (optional)' };
Blockly.Words['pingwa_priority'] = { en: 'priority', de: 'Priorität' };
Blockly.Words['pingwa_default'] = { en: 'default', de: 'Standard' };
Blockly.Words['pingwa_urgent'] = { en: 'urgent', de: 'dringend' };
Blockly.Words['pingwa_low'] = { en: 'can wait', de: 'kann warten' };
Blockly.Words['pingwa_wait'] = { en: 'wait seconds', de: 'Sekunden warten' };
Blockly.Words['pingwa_button'] = { en: 'button', de: 'Taste' };
Blockly.Words['pingwa_then'] = { en: 'then', de: 'dann' };
Blockly.Words['pingwa_else'] = { en: 'no answer in time', de: 'keine Antwort in der Zeit' };
Blockly.Words['pingwa_send_tooltip'] = {
    en: 'Sends a WhatsApp message through pingwa. Each message counts.',
    de: 'Sendet eine WhatsApp-Nachricht über pingwa. Jede Nachricht zählt.',
};
Blockly.Words['pingwa_ask_tooltip'] = {
    en: 'Asks a question with up to three buttons of 20 characters. Leave a button empty if you do not need it.',
    de: 'Stellt eine Frage mit bis zu drei Tasten zu 20 Zeichen. Lass eine Taste leer, wenn du sie nicht brauchst.',
};
Blockly.Words['pingwa_help'] = {
    en: 'https://github.com/grzgrzgrz3/ioBroker.pingwa/blob/main/README.md',
    de: 'https://github.com/grzgrzgrz3/ioBroker.pingwa/blob/main/README.md',
};

(function () {
    const HUE = Blockly.Sendto.HUE;
    const BUTTONS = [0, 1, 2];

    function text(word) {
        return Blockly.Translate(word);
    }

    /** The instances that exist; without the list, ten numbers to choose from. */
    function instances() {
        const options = [];
        if (typeof main !== 'undefined' && main.instances) {
            for (const id of main.instances) {
                const found = /^system\.adapter\.pingwa\.(\d+)$/.exec(id);
                if (found) {
                    options.push([`pingwa.${found[1]}`, `.${found[1]}`]);
                }
            }
        }
        if (!options.length) {
            for (let i = 0; i < 10; i++) {
                options.push([`pingwa.${i}`, `.${i}`]);
            }
        }
        return options;
    }

    function optional(input) {
        if (input.connection) {
            input.connection._optional = true;
        }
    }

    function finish(block, tooltip) {
        block.setInputsInline(false);
        block.setPreviousStatement(true, null);
        block.setNextStatement(true, null);
        block.setColour(HUE);
        block.setTooltip(text(tooltip));
        block.setHelpUrl(text('pingwa_help'));
    }

    function code(block, input) {
        return Blockly.JavaScript.valueToCode(block, input, Blockly.JavaScript.ORDER_ATOMIC);
    }

    function register(type, generator) {
        if (Blockly.JavaScript.forBlock) {
            Blockly.JavaScript.forBlock[type] = generator;
        } else {
            Blockly.JavaScript[type] = generator;
        }
    }

    function shadow(name, value) {
        return `<value name="${name}"><shadow type="text"><field name="TEXT">${value}</field></shadow></value>`;
    }

    // --- send --------------------------------------------------------------

    Blockly.Sendto.blocks['pingwa_send'] =
        `<block type="pingwa_send"><field name="INSTANCE">.0</field><field name="PRIORITY"></field>${shadow('TEXT', 'text')}</block>`;

    Blockly.Blocks['pingwa_send'] = {
        init: function () {
            this.appendDummyInput('INSTANCE')
                .appendField(text('pingwa_send'))
                .appendField(new Blockly.FieldDropdown(instances()), 'INSTANCE');
            this.appendValueInput('TEXT').appendField(text('pingwa_text'));
            optional(this.appendValueInput('RECIPIENT').appendField(text('pingwa_recipient')));
            optional(this.appendValueInput('FILE').appendField(text('pingwa_file')));
            this.appendDummyInput('PRIORITY')
                .appendField(text('pingwa_priority'))
                .appendField(
                    new Blockly.FieldDropdown([
                        [text('pingwa_default'), ''],
                        [text('pingwa_urgent'), 'urgent'],
                        [text('pingwa_low'), 'low'],
                    ]),
                    'PRIORITY',
                );
            finish(this, 'pingwa_send_tooltip');
        },
    };

    register('pingwa_send', block => {
        const recipient = code(block, 'RECIPIENT');
        const file = code(block, 'FILE');
        const priority = block.getFieldValue('PRIORITY');
        const fields = [`text: ${code(block, 'TEXT') || "''"}`];
        if (recipient) {
            fields.push(`recipient: ${recipient}`);
        }
        if (file) {
            fields.push(`file: ${file}`);
        }
        if (priority) {
            fields.push(`priority: '${priority}'`);
        }
        return `sendTo('pingwa${block.getFieldValue('INSTANCE')}', 'send', {\n  ${fields.join(',\n  ')},\n});\n`;
    });

    // --- ask ---------------------------------------------------------------

    Blockly.Sendto.blocks['pingwa_ask'] =
        `<block type="pingwa_ask"><field name="INSTANCE">.0</field><field name="WAIT">60</field>${shadow('TEXT', 'text')}${shadow('BUTTON0', 'OK')}</block>`;

    Blockly.Blocks['pingwa_ask'] = {
        init: function () {
            this.appendDummyInput('INSTANCE')
                .appendField(text('pingwa_ask'))
                .appendField(new Blockly.FieldDropdown(instances()), 'INSTANCE');
            this.appendValueInput('TEXT').appendField(text('pingwa_text'));
            optional(this.appendValueInput('RECIPIENT').appendField(text('pingwa_recipient')));
            this.appendDummyInput('WAIT')
                .appendField(text('pingwa_wait'))
                .appendField(new Blockly.FieldNumber(60, 1, 3600, 1), 'WAIT');
            for (const i of BUTTONS) {
                optional(this.appendValueInput(`BUTTON${i}`).appendField(`${text('pingwa_button')} ${i + 1}`));
                this.appendStatementInput(`DO${i}`).appendField(text('pingwa_then'));
            }
            this.appendStatementInput('ELSE').appendField(text('pingwa_else'));
            finish(this, 'pingwa_ask_tooltip');
        },
    };

    register('pingwa_ask', block => {
        const wait = Number(block.getFieldValue('WAIT')) || 60;
        const recipient = code(block, 'RECIPIENT');
        const used = BUTTONS.map(i => ({ label: code(block, `BUTTON${i}`), i })).filter(({ label }) => label);
        const fields = [`text: ${code(block, 'TEXT') || "''"}`, `timeoutSec: ${wait}`];
        if (used.length) {
            fields.push(`answers: [${used.map(({ label }) => label).join(', ')}]`);
        }
        if (recipient) {
            fields.push(`recipient: ${recipient}`);
        }
        // the index counts the buttons that were sent, not the rows of the block
        const branches = used
            .map(({ i }, index) => ({ index, body: Blockly.JavaScript.statementToCode(block, `DO${i}`) }))
            .filter(({ body }) => body)
            .map(({ index, body }) => `  if (result && result.index === ${index}) {\n${body}  }\n`);
        const otherwise = Blockly.JavaScript.statementToCode(block, 'ELSE');
        if (otherwise) {
            branches.push(`  if (!result || result.timeout || result.error === 'timeout') {\n${otherwise}  }\n`);
        }
        return (
            `sendTo('pingwa${block.getFieldValue('INSTANCE')}', 'ask', {\n  ${fields.join(',\n  ')},\n}, ` +
            `{ timeout: ${(wait + 30) * 1000} }, async (result) => {\n${branches.join('')}});\n`
        );
    });
})();
