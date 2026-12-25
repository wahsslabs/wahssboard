# Wahssboard

Wahssboard is a kanban board on top of a Markdown file, `PLAN.md`, that lives in your project. You use the board in the browser, and your coding agent reads and writes the same cards with the `wahss` command or with MCP tools. Everything runs on your own computer, and the file is the only place the cards are kept.

![The first part of a PLAN.md, and next to it the board with the same cards](docs/images/file-and-board.png)

A project's plan looks like this:

```markdown
# My project

## Backlog

### Export to CSV
The list as the user sees it, in the same order.
- **Type:** story
- **Size:** M

## Doing

## Done
```

Every `##` is a column, every `###` with something under it is a card, and the lines that start with `- **` are its fields. You can change the file in an editor whenever you want, and it goes into git with the rest of the project.

Lines like `- [ ] step` in the text of a card are its checklist, and the card shows how many are done. An agent ticks a step with `wahss checklist`.

> **Provided as is.** Wahssboard is made by Wahss Labs for its own use and shared in case it is useful to others. There is no warranty, no support and no promised response time. It writes to files in your projects, so keep them in git.

**Contents:** [Install](#install) · [The first five minutes](#the-first-five-minutes) · [The board](#the-board) · [Connect your agent](#connect-your-agent) · [Columns](#columns) · [Comments](#comments) · [Git and commits](#git-and-commits) · [Commands](#commands) · [Your files](#your-files) · [Security](#security) · [Upgrade](#upgrade) · [Uninstall](#uninstall) · [Limitations](#limitations) · [Development](#development)

## Install

You need Node 24.12 or newer, on macOS or Linux. On Windows, use WSL. Linux is tested in CI, not in daily use. WSL has not been tested.

```bash
npm install -g wahssboard
```

This gives you one command, `wahss`.

## The first five minutes

Start the server and leave the terminal open:

```bash
wahss start
```

Open <http://127.0.0.1:5004/>. The board is empty until you add a project. In another terminal, go to the folder of one of your projects:

```bash
wahss init
wahss add "My first card"
```

`wahss init` puts the project on the board and creates `PLAN.md` if there is none. The card is now on the board and in the file.

```bash
wahss add "Export to CSV" --type story --body "The list as the user sees it."
wahss list
wahss move export-to-csv doing
```

`wahss list` shows each card with its id. A command takes the id, or the title in lower case with hyphens, as in `export-to-csv`.

**If you already have a `PLAN.md`,** `wahss init` does not change it, but it needs at least one column, for example a line with `## Backlog`. Two things to know first:

- The board does not show text directly under a `##` heading, and it shows a `###` with nothing under it as a section heading. `wahss init` tells you how many of each it found.
- **Done keeps the 10 cards at the top.** The rest move to `ARCHIVE.md`, next to `PLAN.md`, the next time a card is created, changed or moved. You can choose 5, 10, 20 or 50 in the settings before you do that.

**If port 5004 is taken,** start the server with `PORT=5005 wahss start`, and set `WAHSS_URL` in every terminal and for the MCP server, or the other commands do not find it: `export WAHSS_URL=http://127.0.0.1:5005`.

To start the server when you log in: [docs/autostart.md](docs/autostart.md).

## The board

![A board with the columns Backlog, Doing, Review and Done](docs/images/board.png)

- **Drag** a card to move or sort it. Drag a section heading to move it with its cards.
- **Click** a card to edit its title, text and fields, tick its checklist and write comments. The **+** in a column adds a card there.
- **Search and filter** at the top, by words, value, type and assignee.
- **Archive** shows `ARCHIVE.md`.
- **Settings** (the gear) has the theme, the language, the columns, and how many cards Done keeps.

The board reloads by itself when the file changes, whether an agent, an editor or git changed it.

<img src="docs/images/card.png" width="320" alt="An open card with its fields, text, checklist and comments">

A text on one line is edited on the board, with buttons for bold, lists and code. A text with paragraphs, lists or code blocks is shown as you wrote it in the file, and **Edit the text** opens it as plain text in one field. Title and fields can always be changed on the board, and a change touches only its own lines in the file. The details are in [docs/format.md](docs/format.md).

A checklist is ticked on the card. A tick is saved at once and changes only its own line. On a card with a text on one line you add, change and remove steps there too; on a card with a text on several lines the steps are lines in the text. The card on the board shows how many steps are done, and how many comments it has.

## Connect your agent

The agent can use the command line or MCP. Both do the same things.

![An agent moves a card to Doing, writes a comment and moves it to Done with three commands, and the board shows the card in Done](docs/images/agent.png)

### Any agent with a terminal

Paste [docs/agent-guide/AGENTS-snippet.md](docs/agent-guide/AGENTS-snippet.md) into the project's `AGENTS.md`, or into `CLAUDE.md` for Claude Code. It tells the agent to look at the board, move the card it works on, and leave the result there. If you installed with npm, the file is on your computer too, in the folder that this prints:

```bash
echo "$(npm root -g)/wahssboard/docs/agent-guide"
```

The longer guide is `skills/board/SKILL.md` in the same package. An MCP client gets its instructions from the server, so it needs neither.

If you want the agent to take card after card without asking in between, [docs/working-on-its-own.md](docs/working-on-its-own.md) describes one way to do it, with a text to paste. The agent asks you before it works like that.

### Claude Code with MCP

```bash
claude mcp add --scope user wahssboard -- wahss mcp
```

`--scope user` makes it available in all your projects.

### Hooks for Claude Code

Two optional hooks keep the agent from going past the server. `check-plan-write` stops an edit of `PLAN.md` or `ARCHIVE.md` and tells the agent to use `wahss`. `detect-outofband-write` tells the agent when the `PLAN.md` of any registered project has been changed in some other way, for example by a script or by `git pull`. Both let everything through when the server is not running.

Put this in the project's `.claude/settings.json`, with the folder that `echo "$(npm root -g)/wahssboard/hooks"` prints instead of `/PATH`:

```json
{
  "hooks": {
    "PreToolUse": [{ "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "node \"/PATH/check-plan-write.js\"" }] }],
    "PostToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": "node \"/PATH/detect-outofband-write.js\"" }] }]
  }
}
```

In a clone of the source, the hooks are in `.claude/hooks/` and end with `.ts`.

### Claude Desktop

Install the extension:

1. Download `wahssboard-X.Y.Z.mcpb` from the release page.
2. In Claude Desktop, open **Settings > Desktop app** and click **Manage** next to **Extensions**. In older versions, open **Settings > Extensions**.
3. Click **Advanced settings**, then **Install Extension**, and choose the file.

You do not have to choose a folder or edit a file. The extension is only the tools: Wahssboard must be installed as above, and `wahss start` must be running. If the board runs on another port than 5004, change **Port** in the settings of the extension.

The extension has not been tested on Windows. If you cannot use it, add the server by hand as below.

### Other MCP clients

Desktop apps often cannot find `node` or `wahss` by name. Print the full paths:

```bash
command -v node
command -v wahss
```

A client that starts a program over stdio needs `node` as the command, and `wahss` and `mcp` as its arguments. To do it in Claude Desktop, open **Settings > Developer > Edit Config** and add the server with your own two paths:

```json
{
  "mcpServers": {
    "wahssboard": {
      "command": "/full/path/to/node",
      "args": ["/full/path/to/wahss", "mcp"]
    }
  }
}
```

Quit the app and open it again.

The Wahssboard server must be running for the tools to work. The tools, and how to replace the instructions the agent gets: [docs/mcp.md](docs/mcp.md).

claude.ai in the browser and on the phone cannot reach your computer. It takes a tunnel and a sign-in that you set up yourself: [docs/claude-ai.md](docs/claude-ai.md).

## Columns

A new plan has Backlog, Doing, Review and Done. Discovery, Waiting and Later are built in too, and you add them when you need them. Doing and Done write the dates a card was started and finished.

Every other `##` heading is a column of your own. Add, rename and delete columns in the board's settings, in the file, or like this:

```bash
wahss column add "Ready for deploy" --before done
wahss move export-to-csv "Ready for deploy"
```

## Comments

Comments keep a conversation about a card apart from its text. You write them on the card on the board, and an agent writes them with `wahss comment` or MCP:

```bash
wahss comment export-to-csv "The columns are in the right order now. Dates are next."
```

The newest comment is first, with the author and the time. The author is `human` on the board, `terminal` when you write with `wahss comment` in a terminal, and `code` when an agent does. An agent can add a comment while you have the card open. Comments are stored in `PLAN.md` with the card, and follow it to the archive.

Status, findings and questions go in a comment, not at the top of the card's text. The text says what the card is, and the comments say what has happened to it.

## Git and commits

`PLAN.md` and `ARCHIVE.md` are ordinary files, so commit them like the rest of the project. The usual way is to commit the plan together with the work it describes:

```bash
git add PLAN.md src/export.js
git commit -m "Export to CSV"
```

Stage files by name rather than with `git add -A`. The board may have changed the file while you or the agent worked.

**If you have a pre-commit hook that takes a while** or puts changes aside with `git stash`, the board could write to `PLAN.md` in the middle of it. Pause the board in the hook:

```bash
#!/bin/sh
wahss pause
trap 'wahss resume' EXIT
npm test
```

Changes made during the pause are saved when it is over. If the server is not running, both commands do nothing and the commit goes on.

A git worktree belongs to the project of its main checkout. Commands you run in it change the `PLAN.md` of the main checkout.

## Commands

| Command | Does |
|---|---|
| `wahss start` | Starts the server and the board |
| `wahss init` | Adds the current folder as a project |
| `wahss projects` | Lists the projects |
| `wahss list` | Lists the cards. `--column doing`, `--due`, `--archive` |
| `wahss show ID` | Shows one card with its text and comments |
| `wahss search "words"` | Searches titles, texts and comments. `--all-projects`, `--archive` |
| `wahss add "Title"` | Creates a card |
| `wahss edit ID` | Changes title, text or fields |
| `wahss comment ID "Text"` | Adds a comment |
| `wahss checklist ID "Text"` | Adds a step to the checklist. `--done KEY` ticks one |
| `wahss move ID COLUMN` | Moves a card |
| `wahss archive ID` | Moves a card to `ARCHIVE.md` |
| `wahss delete ID` | Deletes a card for good |
| `wahss column` | Adds, renames and deletes columns |
| `wahss repair` | Finds cards without a working id after you have edited the file by hand |
| `wahss mcp` | The MCP server. Your MCP client starts it |

`wahss --help` lists everything. All commands with options and exit codes: [docs/cli.md](docs/cli.md). There is also an [HTTP API](docs/api.md).

## Your files

| | |
|---|---|
| `PLAN.md`, `ARCHIVE.md` | In each project. The [format](docs/format.md) |
| `~/.wahss/config.json` | The list of projects |
| `~/.wahss/state` | Settings, tab order, hidden columns, and a log of which cards were changed. If you run a clone of the repository, this is `logs/` in the clone |

`wahss history` shows the cards that were archived or deleted in the last 30 days. For what a card said before, look in `git log -p PLAN.md`.

To take a project off the board, delete its entry in `~/.wahss/config.json`. `PLAN.md` stays where it is.

## Security

- **The server listens only on your own computer,** on 127.0.0.1. It sends nothing to anyone, and there is no telemetry.
- **There is no sign-in.** Every program and every user on the computer can read and change the boards.
- **Do not expose it** by putting it behind a proxy or a tunnel or binding it to another address. Whoever can reach the port can read every plan and archive on the board, change and delete cards, and create a `PLAN.md` in any folder you can write to. The way that has a sign-in is [docs/claude-ai.md](docs/claude-ai.md).
- **A project from somebody else** can have a `PLAN.md` made to do harm. The board shows its text without running anything in it, and does not read or write a `PLAN.md` or `ARCHIVE.md` that is a link. That protects the board and your files, not the agent, and not the other programs you run in that project.
- **An agent that can read a plan can be influenced by it.** Text on a card is input to the agent, like any other file in the project, and Wahssboard cannot tell a task from an attempt to trick the agent. Read a plan that someone else has written before you let an agent work from it.

To report a vulnerability: [SECURITY.md](SECURITY.md). Everything else goes in [an issue](https://github.com/mwahss/wahssboard/issues).

## Upgrade

```bash
npm install -g wahssboard@latest
```

Then stop `wahss start` with Ctrl+C and start it again, or restart the service if it starts at login. Restart the programs that use the MCP server, and reload the board in the browser. The extension for Claude Desktop is not upgraded by npm: download the new file and install it in the same way. Your files are not affected.

## Uninstall

1. Stop the server. If it starts at login, turn that off first: [docs/autostart.md](docs/autostart.md).
2. If you added the MCP server to Claude Code: `claude mcp remove wahssboard --scope user`. If you installed the extension in Claude Desktop, remove it in the app, in the list of extensions.
3. `npm uninstall -g wahssboard`
4. Delete `~/.wahss` to remove the list of projects and the settings.

`PLAN.md` and `ARCHIVE.md` stay in your projects.

## Limitations

- One user on one computer. There are no accounts, no permissions and no syncing between computers, other than git.
- The plan must be called `PLAN.md`, and a project has one.
- Text on several lines is shown and edited as plain text. The board does not render Markdown.
- `##` and `###` at the start of a line count as columns and cards, also in a code block. More of these: [Known limits](docs/format.md#known-limits).
- Linux is tested in CI, not in daily use. WSL has not been tested, and Windows without WSL is not supported.

## Development

You need Node 24.12 or newer and a clone of [the repository](https://github.com/mwahss/wahssboard).

```bash
git clone https://github.com/mwahss/wahssboard.git
cd wahssboard
npm ci
npm test
```

How to run all checks, and what is accepted: [CONTRIBUTING.md](CONTRIBUTING.md).

The board is available in English and Swedish. It follows the browser, and you can choose in the settings. The command line, the MCP server and the documentation are in English. Your cards can be in any language.

## License

[MIT](LICENSE), Copyright (c) 2026 Mikael Wahss, Wahss Labs AB. Licenses for the bundled fonts, icons and libraries are in `dist/licenses.md` in the npm package.
