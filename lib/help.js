'use strict';

/**
 * The commands of `sendTo`; `write` = it changes something, `standard` = it follows the shared catalog.
 *
 * @type {{command: string, write: boolean, standard?: string}[]}
 */
const COMMANDS = [
    { command: 'help', write: false },
    { command: 'send', write: true, standard: 'message.send' },
    { command: 'ask', write: true, standard: 'message.ask' },
    { command: 'getRecipients', write: false, standard: 'message.getRecipients' },
    { command: 'tapResult', write: true },
    { command: 'getHealth', write: false },
    { command: 'connectQr', write: true },
    { command: 'connectLink', write: true },
    { command: 'recipientOptions', write: false },
    { command: 'buttonOptions', write: false },
    { command: 'guestOptions', write: false },
    { command: 'inviteGuest', write: true },
    { command: 'removeGuest', write: true },
];

const HELP = `ioBroker.pingwa: sends WhatsApp messages and questions with buttons through pingwa, and gets the answers.
An agent can send a text or a picture to the owner or to people of the pingwa team, and ask a question.

Commands (sendTo pingwa.0):
- send {text, recipient?, title?, file?, priority?}: sends text (string, at most 1024 characters); recipient = an id or
  a name from getRecipients, or a list of them, default the one of the settings; phone = the same, as a number; file =
  one PNG, JPEG or WebP up to 5 MB as data URL, base64, iobfile:// or http(s):// address; priority = 'urgent', 'normal'
  or 'low' (normal and low hold a plain text to the owner until the quiet hours end; all else goes at once);
  answer {ok: true, result, sent, id?, heldUntil?}. The message can also be a plain string.
- ask {text, answers?, recipient?, timeoutSec?, name?, priority?}: sends a question with up to 3 buttons of at most 20
  characters; without answers the person writes a text; timeoutSec = 1 to 3600, default 60; name = a name for the
  question, it comes back in the states; answer {ok: true, id, answer, index?, from} or {timeout: true, id}
- getRecipients {}: answer {recipients: [{id, name, kind: 'user' | 'group', default?}]}
- tapResult {runId, ok?, text?}: the result of a script for a tap on a menu button; runId from the state
  buttons.lastTap, within about 12 seconds after the tap; ok = false for a failure; answer {ok: true}
- help {}: this text; answer {help, commands}
- getHealth {}: the problems of this instance for the system health of admin; answer a list of findings
- connectQr, connectLink, recipientOptions, buttonOptions, guestOptions, inviteGuest, removeGuest: for the settings, not
  for agents

An error is {error: text, reason: code, candidates?: names}. send, ask and getRecipients follow the shared catalog of
sendTo commands (message.send, message.ask, message.getRecipients).

States (pingwa.0.*):
- sendMessage: write a text to send it to the default recipient
- answer.*: the last answer to a question, also one that came after timeoutSec; answer.json is written last
- received.*: the last message that somebody wrote; received.json is written last
- buttons.lastTap: the last tap on a menu button, as JSON
- info.messagesLeft, info.limitReached: how many messages are left this month

How to talk to the user:
- Send and ask only on the user's request. Ask to whom, unless the user named the person.
- Every message costs a part of a small monthly quota (10 a month for a German number on the free plan). Do not send
  tests or repeats, and put several facts into one message.
- The caller of ask must wait longer than timeoutSec.
- Show names, not ids.`;

module.exports = { COMMANDS, HELP };
