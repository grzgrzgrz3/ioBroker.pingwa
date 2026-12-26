# Development

[DESIGN.md](DESIGN.md) says why the adapter works as it does. [AGENTS.md](AGENTS.md) has the rules of ioBroker.

## Commands

| Command | What it does |
| --- | --- |
| `npm run check` | type check |
| `npm run lint` | ESLint |
| `npm test` | unit tests and package tests |
| `npm run test:integration` | starts the adapter in a real js-controller |
| `npm run translate` | translates new English texts |

## Tests

No test talks to pingwa. `test/fake-pingwa.js` is a small server with the rules that matter. The unit tests run its waits and the timers of the adapter 100 times faster (`test/setup.js`).

The integration test loads `test/use-fake.js` before the adapter, which sends its requests to the fake. Do not rely on it in a complete ioBroker: there, the adapter still reached the real pingwa. Use a test installation, block `pingwa.dev` in its hosts file, and change `DEFAULT_API_BASE` in the installed `lib/client.js`. The adapter itself has no switch for another server, because its key goes to that address.
