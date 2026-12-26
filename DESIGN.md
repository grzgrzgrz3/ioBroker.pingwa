# Design

The adapter connects one WhatsApp number, through [pingwa](https://pingwa.dev), to one ioBroker instance. It uses only the public pingwa API and opens no port.

## Decisions

### Standard commands instead of our own

ioBroker has a [catalog of shared `sendTo` commands](https://github.com/ioBroker/ioBroker.docs/blob/master/docs/en/dev/sharedcommands.md) since November 2026 (it calls itself a proposal). `send`, `ask` and `getRecipients` follow it (`message.send`, `message.ask`, `message.getRecipients`), and `help` describes them. Scripts, the assistant and the MCP server then know the adapter without a parser of its own.

`send` also takes what `whatsapp-cmb` takes: a plain text, or `{text, phone}`. The state `sendMessage` has the same name too. A script moves with a change of the instance name only.

`phone` cannot pick a stranger. pingwa shows numbers masked (`+********0002`), so the adapter compares the length and the last four digits with the owner and the team. No match, or two matches: it sends nothing and says so.

### Questions: ask first, wait later

`ask` posts the question with no wait on the server and stores its id at once. The inbox poll says that something came, and `/reply` says what the answer is. One mechanism serves the callback and the states. The other way, one long request for each question, loses the id when ioBroker stops in the middle.

The adapter looks for answers at the start, a few seconds after each question, after each inbox message, and again a minute after an error. So an answer that came before the id was stored, or while the adapter was off, is found. One gap stays: a stop during the post itself, before pingwa answered, loses the id. The answer is then only in `received`.

- The wait time (`timeoutSec`, 60 by default, at most 3600) ends the callback only, not the question. A later answer goes to the states with `late: true`.
- The adapter removes a question from its store before it hands out the answer. A crash between the two loses an answer; the other order could open a gate twice. A normal stop waits for the answer. If the disk refuses the write, the answer goes to `answer.missed` and starts nothing, because the next start would find it again.
- Two checks never run at the same time.
- The store is a file, written with fsync and rename. The states database writes with a delay of up to a minute: after a power cut, an answered question would be back and could act again.
- An answer that is more than 10 minutes old when the adapter gets it goes to `answer.missed` and starts nothing.

### Menu buttons: rows in the settings

Each row has a label and, if wanted, a state with a value. At the start the adapter compares the rows with the buttons in pingwa: it creates missing ones, renames a row that kept its state and value, and deletes only those that it made itself. It stores the label before it creates a button, so it knows its own button also when the answer was lost.

A tap:

1. pingwa hands it to one listener, once. The server does this in one atomic step, and drops a tap that nobody took within 60 seconds.
2. The adapter reads pingwa's clock again, always. A virtual machine that was paused does not know it, and an old tap would look new. Without a clock nothing runs.
3. It refuses a run id that it saw before, and a tap with less than about 7 seconds left before `take_deadline`: its result would come too late, and the person would tap again.
4. It sets the target state with `ack=false`, and waits up to 8 seconds for `ack=true` with the same value. A device that reports its old value does not confirm. It reads the time once more right before it writes, and waits only as long as the result can still arrive. A stall inside the states database after that point can still delay the write.
5. It writes the tap states and sends one result. Without a confirmation the text says so.

A button of another program gets `ok: false` and "This ioBroker does not know this button".

A row whose label exists in pingwa already uses that button, so a new installation works at once. The adapter never deletes a button that it did not make.

A row can leave the result to a script (`tapResult`), up to about 12 seconds.

The adapter listens for taps only when there is at least one row. A second listener on the same number, such as Home Assistant, would take some of the taps.

### Clock

A Raspberry Pi can start with a wrong clock. The adapter uses pingwa's clock from the `Date` header, but only from requests that took less than 5 seconds: the header of a long poll that a sleeping computer reads hours later is hours old. Between two readings it adds the larger of the wall clock and the uptime. The wall clock can jump back, and the uptime stands still during sleep; the larger one never makes something old look new.

### Connect

"Connect WhatsApp" creates a registration with the tag `iobroker` and shows its link and QR code. The adapter polls it, claims the key and writes it, encrypted, into its own instance object. js-controller then restarts the instance. The new key goes into the store first, encrypted, because pingwa gives it only once: if the settings refuse it, the next start tries again, unless the user entered another key meanwhile. If the answer with the key is lost on the way, the user must connect again. The registration is stored, with its secret encrypted, until it ends: "Save" restarts the instance too, also while the QR code is on the screen. The settings page stays open meanwhile; admin 8.3.11 and later keep a value that the adapter wrote, so that is the minimum version.

### Load

- Two long polls for each instance at most, 25 seconds each.
- Back-off from 5 to 60 seconds after an error, with up to 50 percent random time added, and `Retry-After` with the same kind of random time. A pingwa restart does not bring all installs back in one second.
- A rejected key waits 5 minutes, then doubles up to an hour.
- The status call runs a few seconds after each message, and about once an hour with a random part.

### Stop

One `Lifetime` object for each instance holds every timer and the abort signal of every request, wait and long poll. `unload` ends it. Open `ask` callbacks get an error, and their questions stay stored.

Three things may still finish, within 1.5 seconds: the result of a tap whose state is already set, the claim of a new key, and an answer that left the store. Without this the person would read "No answer" and tap again, or a key would be lost. `common.stopTimeout` is 3 seconds for this.

### No extra WhatsApp messages

System events never go to WhatsApp, because each message costs the user a part of a small quota. They go to states, the log and admin's system health (`getHealth`). The result of a tap is part of the tap: pingwa charges it once, with or without a text.

## Not in 0.1

- `sendNotification` for notification-manager: system notes could use up the ten German messages of a month.
- Hours for guests, snooze, quiet hours: the pingwa panel has them.
- More than one image for each message: WhatsApp takes one.

## Files

| File | Job |
| --- | --- |
| `main.js` | ioBroker side: objects, states, messages, start and stop |
| `lib/client.js` | every pingwa call, errors, retry, clock |
| `lib/longpoll.js` | the endless loop with back-off |
| `lib/lifetime.js` | timers and the abort signal of one instance |
| `lib/pairing.js` | the one-message join |
| `lib/account.js` | send, ask, inbox, status |
| `lib/buttons.js` | sync of the rows, taps |
| `lib/recipients.js` | people, phone numbers |
| `lib/image.js` | loads and checks an image |
| `lib/store.js` | the file that survives a restart |
| `lib/errors.js`, `lib/i18n.js`, `lib/help.js` | texts |
| `admin/jsonConfig.json`, `admin/blockly.js` | settings page, Blockly blocks |
| `test/fake-pingwa.js` | a small pingwa for the tests |
