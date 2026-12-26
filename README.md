![Logo](admin/pingwa.png)

# ioBroker.pingwa

[![NPM version](https://img.shields.io/npm/v/iobroker.pingwa.svg)](https://www.npmjs.com/package/iobroker.pingwa)
[![Downloads](https://img.shields.io/npm/dm/iobroker.pingwa.svg)](https://www.npmjs.com/package/iobroker.pingwa)
![Number of Installations](https://iobroker.live/badges/pingwa-installed.svg)
![Current version in stable repository](https://iobroker.live/badges/pingwa-stable.svg)

**Tests:** ![Test and Release](https://github.com/grzgrzgrz3/ioBroker.pingwa/workflows/Test%20and%20Release/badge.svg)

## pingwa adapter for ioBroker

Get WhatsApp messages from ioBroker, answer its questions with a button, and open the gate from your WhatsApp chat.

The messages go through [pingwa](https://pingwa.dev), a small service that I run on top of the official WhatsApp Business API. You don't link your WhatsApp account to anything.

[Deutsch](docs/de/README.md)

**How many messages you get:** 10 a month for free with a German number, because WhatsApp charges me more for those. It's 30 in Austria and Switzerland. Pro costs $9 a month and gives you about 130 in Germany. [All prices](https://pingwa.dev/pricing). The adapter itself is free.

## Your first message

1. Open the settings of the instance and scan the QR code with your phone.
2. Send the message that is ready in WhatsApp. The adapter connects and restarts.
3. Run this in a script:

```js
sendTo('pingwa.0', 'send', { text: 'The washing machine is done' });
```

That's it, the message is on your phone. In Blockly, use the block "WhatsApp message (pingwa)" in the group "Sendto".

## Ask a question

```js
sendTo('pingwa.0', 'ask', {
    text: 'The garage is still open. Close it?',
    answers: ['Close it', 'Leave it open'],
    timeoutSec: 120,
}, { timeout: 130000 }, result => {
    if (result.index === 0) {
        setState('hm-rpc.0.garage.close', true);
    }
});
```

You can have up to three buttons. The Blockly block is "WhatsApp question (pingwa)".

## Buttons in WhatsApp

Add a row under "Menu buttons" in the settings: a name, a state and a value. Then write `menu` to pingwa in WhatsApp and tap your button. The free plan has two of them.

You can also give a guest a single button for a few days, for example the gate for a dog sitter.

## Coming from CallMeBot

Connect as above, then change `whatsapp-cmb.0` to `pingwa.0` in your scripts. In Blockly, replace the block.

## Good to know

- Every message to you counts, and so does the reply to a tap. What you write is free.
- Turn on "are you sure?" for a door or a gate. If ioBroker is off, a tap is gone after a minute, so nothing opens hours later.
- If you export the instance settings to a file, your pingwa key is in there as plain text. Don't share that file.

Pictures, more recipients, late answers and all states: [script reference](docs/en/scripts.md). What pingwa stores: [privacy](https://pingwa.dev/privacy).

## Trademark

WhatsApp is a trademark of Meta. This adapter and pingwa are not made or endorsed by Meta or CallMeBot.

## Changelog

<!--
    Placeholder for the next version (at the beginning of the line):
    ### **WORK IN PROGRESS**
-->
### **WORK IN PROGRESS**

- (grzgrzgrz3) Fixed: the menu buttons did not end when the instance stopped right after the last button was removed

### 0.0.1 (2026-12-26)

- (grzgrzgrz3) First version: connect with one message, send texts and pictures, questions with buttons, menu buttons, guests, Blockly blocks

## License

MIT License

Copyright (c) 2026 Grzegorz Grzywacz <grzgrzgrz3@gmail.com>

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
