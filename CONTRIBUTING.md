# Contributing

Issues and pull requests are open. Wahssboard is built for its maker's own work and shared as is, so there is no promise that an issue is answered or a pull request is merged, and no promised time for either. You are free to fork it.

## What fits

- **Bug reports** with steps that repeat the bug. If a plan file is part of it, include the smallest one that shows it, without private content. Add your version (`wahss --version`), Node version and operating system.
- **Fixes** with a test that fails without the fix.
- **Reports from Linux and WSL.** Linux is tested in CI, not in daily use. WSL has not been tested.

Open an issue before you build something larger. These are unlikely to be accepted: accounts and permissions, a database, a hosted version, syncing with other services, and changes to the file format that make existing files read differently.

Report vulnerabilities [privately](SECURITY.md), not in an issue.

## Run it from the source

You need Node 24.12 or newer. The code is TypeScript that Node runs directly. Only the board is built.

```bash
npm ci
npm run build
PORT=5005 WAHSS_CONFIG=/tmp/wahss-dev/config.json WAHSS_STATE_DIR=/tmp/wahss-dev/state node server/index.ts
```

The three variables keep the development server away from your own board. In another terminal, use the command from the source:

```bash
export WAHSS_URL=http://127.0.0.1:5005
node bin/wahss projects
```

## Tests

| Command | Runs |
|---|---|
| `npm test` | All tests of the server, `wahss` and MCP |
| `npm run test:fast` | The quick ones |
| `npm run lint`, `npm run typecheck` | Lint and types |
| `./verify.sh` | Lint, types, the quick tests and the build. Run it before you open a pull request |
| `./verify.sh --all` | Everything, also the board in a browser, the npm package installed, and the extension for Claude Desktop. Needs `npx playwright install chromium` once |

The tests need no projects of your own. They start servers on free ports and write to temporary folders. They also read any plans you have registered in `~/.wahss/config.json`, and never write to them.

## Translations

The board is translated in `src/i18n/`. Corrections are welcome, also of a single word. `src/i18n/README.md` says how to correct a text or add a language, and there are word lists for German, French and Spanish. Open an issue before you start on a new one: every later text has to be translated too, so somebody must want to look after it.

## Changes to how files are read or written

Wahssboard writes to files that people care about, so this part has the strictest rules:

- A file that is read and written back without a change must be identical, byte for byte. `server/roundtrip-test.ts` checks it against the plans in `server/test-plans/`.
- A change to one card must not touch any other line.
- What older versions could read must still be readable.
- The format is described in [docs/format.md](docs/format.md), and `server/format-spec-test.ts` compares the page with the code. Change them together.

A new file in `server/` or `bin/` that belongs in the npm package is added to `tools/package/files.txt`. The build stops if the list and the package differ. The extension for Claude Desktop (`npm run mcpb`) has a list of its own, `tools/package/mcpb-files.txt`.
