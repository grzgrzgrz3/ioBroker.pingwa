# Script reference

Start with the [README](../../README.md). This page lists the fields and states for your scripts.

## Send

```js
sendTo('pingwa.0', 'send', { text: 'The washing machine is done' });

// to everybody in your pingwa team, with a picture
sendTo('pingwa.0', 'send', {
    text: 'Somebody is at the door',
    recipient: 'team',
    file: 'http://user:password@192.168.1.20/snapshot.jpg',
});
```

| Field | Meaning |
| --- | --- |
| `text` | up to 1024 characters; a longer text is cut |
| `recipient` | `me`, `team`, a name or an id, or a list; without it the default recipient of the settings |
| `title` | a bold first line |
| `file` | one PNG, JPEG or WebP up to 5 MB: a Buffer, base64, a data URL, `iobfile://vis-2.0/main/a.png` or an `http(s)://` address |
| `priority` | `urgent`, `normal` or `low`; in your quiet hours, `normal` and `low` hold a plain text to you until they end. A picture, and a message to the team or a member, goes at once |

You get back `{ ok: true, result: 'Message sent', sent: 1, id }` or `{ error, reason }`. No script? Write a text into the state `pingwa.0.sendMessage`. If it can't be sent, the state gets the quality `0x44` and the log tells you why.

You can only write to people who joined your pingwa account themselves. Other numbers don't work, and that's on purpose.

A picture shows up right in the chat if you wrote to pingwa in the last 24 hours (`info.chatOpen`).

## Ask

- You can have up to three buttons with 20 characters each. Leave out `answers`, and the person writes a text instead.
- You get `{ ok: true, id, answer, index, from }`, or `{ timeout: true, id }` after `timeoutSec` (60 by default, at most 3600).
- The `timeout` of `sendTo` must be longer than `timeoutSec`. Without it, the javascript adapter gives up after 20 seconds.

**Late answers.** A question stays open for 7 days, at most 50 at the same time. Each answer also goes to the states under `answer`, also after a restart of ioBroker. `answer.late` is `true` when no callback got the answer. Pick one, the callback or the states. A script that does its work in both does it twice.

```js
on({ id: 'pingwa.0.answer.json', change: 'any' }, obj => {
    const answer = JSON.parse(obj.state.val);
    if (answer.late && answer.name === 'garage') {
        log(`${answer.from} answered late: ${answer.text}`);
    }
});
```

If ioBroker gets an answer more than 10 minutes after the tap, it only goes to `answer.missed`. You don't want it to open a door hours later. The same happens when the disk is full.

## Menu buttons

A tap writes the value as a command (`ack: false`). WhatsApp shows your text or "Done" when the device confirms it, and tells you if the device says nothing for 8 seconds.

With "A script sends the result", your script answers within about 12 seconds after the tap:

```js
on({ id: 'pingwa.0.buttons.lastTap', change: 'any' }, obj => {
    const tap = JSON.parse(obj.state.val);
    if (tap.label === 'Status') {
        sendTo('pingwa.0', 'tapResult', { runId: tap.runId, text: 'All windows are closed' });
    }
});
```

Use the menu buttons in one program only: not in two instances, and not in Home Assistant or Homey at the same time.

## States

| State | Meaning |
| --- | --- |
| `sendMessage` | write a text to send it |
| `answer.*` | the last answer to a question; `answer.json` is written last |
| `answer.missed` | an answer that came too late to start anything |
| `received.*` | the last message that somebody wrote; `received.json` is written last. A message that ioBroker gets more than 10 minutes late is skipped |
| `buttons.lastTap`, `buttons.<id>.*` | taps on menu buttons |
| `info.connection` | pingwa answers and accepts the key |
| `info.messagesLeft`, `info.messagesPerMonth`, `info.limitReached` | the messages of this month |
| `info.plan`, `info.country`, `info.chatOpen`, `info.guests` | the account |
