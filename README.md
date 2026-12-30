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

**Contents:** [Install](#install) · [The first five minutes](#the-first-five-minutes) · [The board](#the-board) · [Connect your agent](#connect-your-agent) · [Ways to work](#ways-to-work) · [Columns](#columns) · [Comments](#comments) · [Git and commits](#git-and-commits) · [Commands](#commands) · [Your files](#your-files) · [Security](#security) · [Upgrade](#upgrade) · [Uninstall](#uninstall) · [Limitations](#limitations) · [Development](#development)

## Install

You need Node 24.12 or newer, on macOS or Linux. On Windows, use WSL. Linux is tested in CI, not in daily use. WSL has not been tested.

```bash
npm install -g wahssboard
```

This gives you one command, `wahss`.

## The first five minutes

Start the server and leave the terminal open. It also prints a log there, for example when a change is refused because a card is locked:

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

`wahss list` shows each card with its id. A command takes the id, or the whole title in lower case with hyphens, as in `export-to-csv`.

**If you already have a `PLAN.md`,** `wahss init` does not change it, but it needs at least one column, for example a line with `## Backlog`. The agent text further down also uses Doing, Review and Done: add one that is missing with `wahss column add doing`. Three things to know first:

- Some changes to a card without an id in the file are refused, `wahss move` for example. `wahss init` tells you how many cards and headings have none, and `wahss repair --write` adds them.
- The board does not show text directly under a `##` heading, and it shows a `###` with nothing under it as a section heading. `wahss init` tells you how many of each it found.
- **Done keeps the 10 cards at the top.** The rest move to `PLAN-ARCHIVE.md`, next to `PLAN.md`, the next time a card is created, changed or moved. You can choose 5, 10, 20 or 50 in the settings before you do that.

**If port 5004 is taken,** start the server with `PORT=5005 wahss start`, and set `WAHSS_URL` in every terminal and for the MCP server: `export WAHSS_URL=http://127.0.0.1:5005`. Without it the other commands go to port 5004. If another board runs there, `wahss init` adds your project to that one.

To start the server when you log in: [docs/autostart.md](docs/autostart.md).

## The board

![A board with the columns Backlog, Doing, Review and Done](docs/images/board.png)

- **Drag** a card to move or sort it. Drag a section heading to move it with its cards.
- **Click** a card to edit its title, text and fields, tick its checklist and write comments. The **+** in a column adds a card there.
- **Search and filter** at the top, by words, value, type and assignee.
- **Archive** shows `PLAN-ARCHIVE.md`.
- **Settings** (the gear) has the theme, the language, the board's name (your own, or none), who new cards on the board are assigned to, the columns, and how many cards Done keeps.

The board reloads by itself when the file changes, whether an agent, an editor or git changed it.

<img src="docs/images/card.png" width="320" alt="An open card with its fields, text, checklist and comments">

A text on one line is edited on the board, with buttons for bold, lists and code. A text with paragraphs, lists or code blocks is shown as you wrote it in the file, and **Edit the text** opens it as plain text in one field. Title and fields can always be changed on the board, and a change touches only its own lines in the file. The details are in [docs/format.md](docs/format.md).

A checklist is ticked on the card. A tick is saved at once and changes only its own line. On a card with a text on one line you add, change and remove steps there too; on a card with a text on several lines the steps are lines in the text. The card on the board shows how many steps are done, and how many comments it has.

## Connect your agent

The agent can use the command line or MCP. Both do the same things.

![An agent moves a card to Doing, writes a comment and moves it to Review with three commands, and the board shows the card in Review](docs/images/agent.png)

### Any agent with a terminal

Paste [docs/agent-guide/AGENTS-snippet.md](docs/agent-guide/AGENTS-snippet.md) into the project's `AGENTS.md`, or into `CLAUDE.md` for Claude Code. It tells the agent to look at the board, move the card it works on, and leave the result there. If you installed with npm, the file is on your computer too, in the folder that this prints:

```bash
echo "$(npm root -g)/wahssboard/docs/agent-guide"
```

The longer guide is `skills/board/SKILL.md` in the same package. An MCP client gets its instructions from the server, so it needs neither.

#### If the agent runs commands in a sandbox

Some agents run commands without network access, and then `wahss` cannot reach the board, although it is on the same computer. The agent has to run `wahss` outside the sandbox. It can ask you each time, or you can add a rule that always allows it:

- **Codex** has no network in its sandbox by default. Add this line to `~/.codex/rules/default.rules` and restart Codex ([rules](https://developers.openai.com/codex/rules)):

  ```python
  prefix_rule(pattern = ["wahss"], decision = "allow")
  ```

  It can still ask when `wahss` is one of several commands on a line, or when the line has `$(...)` or a variable.
- **Antigravity** has no network in its sandbox by default. Add the allow rule `command(wahss)` in its permissions, or `unsandboxed(wahss)` on a business account ([sandbox](https://antigravity.google/docs/sandbox)). This is from its documentation. We have not tested it.

The agent can then run `wahss` without asking, also to delete cards.

### Claude Code with MCP

```bash
claude mcp add --scope user wahssboard -- wahss mcp
```

`--scope user` makes it available in all your projects.

### Hooks for Claude Code

Three optional hooks. `remind-cards` keeps the cards in the agent's mind: when a session starts it shows what is in Doing and Review and what is due, and when the agent has answered it says so if files have changed but nothing on the board has. It reminds once, and again only after a commit or a change on the board. The project must be in git for the reminder.

The other two keep the agent from going past the server. `check-plan-write` stops an edit of `PLAN.md` or `PLAN-ARCHIVE.md` and tells the agent to use `wahss`, except while the file has a conflict from a merge. `detect-outofband-write` tells the agent when the `PLAN.md` of any registered project has been changed in some other way, for example by a script or by `git pull`. All three stay silent when the server is not running.

Put this in the project's `.claude/settings.json`, with the folder that `echo "$(npm root -g)/wahssboard/hooks"` prints instead of `/PATH`:

```json
{
  "hooks": {
    "SessionStart": [{ "hooks": [{ "type": "command", "command": "node \"/PATH/remind-cards.js\"" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "node \"/PATH/remind-cards.js\"" }] }],
    "PreToolUse": [{ "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": "node \"/PATH/check-plan-write.js\"" }] }],
    "PostToolUse": [{ "matcher": ".*", "hooks": [{ "type": "command", "command": "node \"/PATH/detect-outofband-write.js\"" }] }]
  }
}
```

In a clone of the source, the hooks are in `.claude/hooks/` and end with `.ts`.

### Claude Desktop

Install the extension:

1. Download `wahssboard-X.Y.Z.mcpb` from [the latest release](https://github.com/wahsslabs/wahssboard/releases/latest).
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

The Wahssboard server must be running for the tools to work.

## Ways to work

The agent can do everything on the board and in the project, and you choose what it does. You can run the board yourself and let the agent read it, let the agent run all of it, or anything in between.

| You want to | Read |
|---|---|
| Decide what you do, what the agent asks about and what it does | [Working together](docs/working-together.md), with examples and a text to paste |
| Let the agent take card after card without asking in between | [Letting an agent work on its own](docs/working-on-its-own.md). The agent asks you before it works like that |
| Find ways to do what you did in Jira or Trello: epics, sprints, blocked cards, files and labels | [Epics, sprints, files and links](docs/common-needs.md) |
| See the MCP tools, or change the instructions the agent gets | [The MCP server](docs/mcp.md) |
| Open the board on your phone, or let an agent on another computer of yours use it | [The board on your phone and on other computers](docs/other-devices.md) |
| Read and change the board from a chat on claude.ai, in the browser or on the phone | [Reach your board from claude.ai](docs/claude-ai.md). It takes a tunnel and a sign-in that you set up yourself |
| Use an agent that works on another computer than yours: a cloud session, such as one you start in Claude Code on the web or in the phone app, or CI | [Agents that cannot reach the board](docs/cloud-sessions.md) |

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

The newest comment is first, with the author and the time. The author is you on the board, Terminal when you write with `wahss comment` in a terminal, and the agent when it writes. In the settings you give yourself and the agent names, and can add more people and agents. The names are the same in every project. **They are saved on your computer,** and `PLAN.md` only has the ids. An agent can add a comment while you have the card open. Comments are stored in `PLAN.md` with the card, and follow it to the archive.

Status, findings and questions go in a comment, not at the top of the card's text. The text says what the card is, and the comments say what has happened to it.

## Git and commits

`PLAN.md` and `PLAN-ARCHIVE.md` are ordinary files, so commit them like the rest of the project. The usual way is to commit the plan together with the work it describes:

```bash
git add PLAN.md src/export.js
git commit -m "Export to CSV"
```

Stage files by name rather than with `git add -A`. The board may have changed the file while you or the agent worked.

**Commit the plan before you merge, pull, rebase or switch branch.** The board saves to `PLAN.md` at any time, so an older copy that is put back removes every change made since it was taken, and nothing tells you. That happens when you or an agent:

- copies `PLAN.md` aside before a merge and copies it back afterwards
- runs `git checkout PLAN.md` or `git restore PLAN.md`
- undoes changes in an editor that had the file open, and saves

With the plan committed, git takes care of it: if a card has changed since then and the merge would touch the file, git refuses, and you commit once more. The [text for your agent](docs/agent-guide/AGENTS-snippet.md) says the same.

**If you have a pre-commit hook that takes a while** or puts changes aside with `git stash`, the board could write to `PLAN.md` in the middle of it. Pause the board in the hook:

```bash
#!/bin/sh
wahss pause
trap 'wahss resume' EXIT
npm test
```

Changes made during the pause are saved when it is over. If the server is not running, both commands do nothing and the commit goes on.

**`PLAN-ARCHIVE.md` grows for as long as you work.** `wahss prune-archive` shows the months before the current one and the three before it, and `--write` removes them. It only does that when the file is committed as it is, so what it removes is in git. To find an old card: `git log --oneline -S "words from the card" -- PLAN-ARCHIVE.md ARCHIVE.md`. The last line is the commit that archived it. (`ARCHIVE.md` is the name in older versions.)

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
| `wahss archive ID` | Moves a card to `PLAN-ARCHIVE.md` |
| `wahss delete ID` | Deletes a card for good |
| `wahss header add "Title"` | Adds a section heading to a column. `--column backlog` |
| `wahss column` | Adds, renames and deletes columns |
| `wahss team` | Lists, adds, renames and removes the people and agents that can take cards. `wahss team delete WHO --give-to WHO` gives the cards to somebody else first |
| `wahss repair` | Finds cards without a working id after you have edited the file by hand |
| `wahss prune-archive` | Shows the old months in the archive. `--write` removes them |
| `wahss mcp` | The MCP server. Your MCP client starts it |

`wahss --help` lists everything. All commands with options and exit codes: [docs/cli.md](docs/cli.md). There is also an [HTTP API](docs/api.md).

## Your files

| | |
|---|---|
| `PLAN.md`, `PLAN-ARCHIVE.md` | In each project. The [format](docs/format.md) |
| `~/.wahss/config.json` | The list of projects, and of people and agents |
| `~/.wahss/state` | Settings, tab order, hidden columns, and a log of which cards were changed. If you run a clone of the repository, this is `logs/` in the clone |

`wahss history` shows the cards that were archived or deleted in the last 30 days. For what a card said before, look in `git log -p PLAN.md`.

To take a project off the board, delete its entry in `~/.wahss/config.json`. `PLAN.md` stays where it is.

## Security

- **The server listens only on your own computer,** on 127.0.0.1. It sends nothing to anyone, and there is no telemetry.
- **There is no sign-in.** Every program and every user on the computer can read and change the boards.
- **Do not expose it** by putting it behind a proxy or a tunnel or binding it to another address. Whoever can reach the port can read every plan and archive on the board, change and delete cards, and create a `PLAN.md` in any folder you can write to. The way that has a sign-in is [docs/claude-ai.md](docs/claude-ai.md).
- **A project from somebody else** can have a `PLAN.md` made to do harm. The board shows its text without running anything in it, and does not read or write a `PLAN.md` or `PLAN-ARCHIVE.md` that is a link. That protects the board and your files, not the agent, and not the other programs you run in that project.
- **An agent that can read a plan can be influenced by it.** Text on a card is input to the agent, like any other file in the project, and Wahssboard cannot tell a task from an attempt to trick the agent. Read a plan that someone else has written before you let an agent work from it.

To report a vulnerability: [SECURITY.md](SECURITY.md). Everything else goes in [an issue](https://github.com/wahsslabs/wahssboard/issues).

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

`PLAN.md` and `PLAN-ARCHIVE.md` stay in your projects.

## Limitations

- One user on one computer. There are no accounts, no permissions and no syncing between computers, other than git.
- The plan must be called `PLAN.md`, and a project has one.
- Text on several lines is shown and edited as plain text. The board does not render Markdown.
- `##` and `###` at the start of a line count as columns and cards, also in a code block. More of these: [Known limits](docs/format.md#known-limits).
- Linux is tested in CI, not in daily use. WSL has not been tested, and Windows without WSL is not supported.

## Development

You need Node 24.12 or newer and a clone of [the repository](https://github.com/wahsslabs/wahssboard).

```bash
git clone https://github.com/wahsslabs/wahssboard.git
cd wahssboard
npm ci
npm test
```

How to run all checks, and what is accepted: [CONTRIBUTING.md](CONTRIBUTING.md).

The board is available in English, German, French, Spanish and Swedish. It follows the browser, and you can choose in the settings. The command line, the MCP server and the documentation are in English. Your cards can be in any language.

## License

[MIT](LICENSE), Copyright (c) 2026 Mikael Wahss, Wahss Labs AB. Licenses for the bundled fonts, icons and libraries are in `dist/licenses.md` in the npm package.
