# The `wahss` command

`wahss` reads and writes the board from a terminal. People and agents use the same command. It talks to the Wahssboard server, which checks and saves every change, so the server must be running (`wahss start`).

- [Projects and cards](#projects-and-cards)
- [Start and set up](#start-and-set-up)
- [Read](#read)
- [Create and change cards](#create-and-change-cards)
- [Section headings and columns](#section-headings-and-columns)
- [Many changes at once](#many-changes-at-once)
- [Commits](#commits)
- [Repair](#repair)
- [Locks](#locks)
- [Values, places and special characters](#values-places-and-special-characters)
- [Exit codes and output](#exit-codes-and-output)
- [Settings](#settings)

`wahss --help` has the same information in short, and `wahss --version` prints the version.

## Projects and cards

**The project** is the one whose folder you are in, or the closest one above it. `--project NAME` chooses another and works with every command that concerns a project. A git repository inside a project's folder is not part of that project. A git worktree belongs to the project of its main checkout.

**A card** is named by its id, which `wahss list` shows. Instead of the id you can write the title in lower case with hyphens, at most 40 characters: `export-to-csv`. When you only read, the beginning is enough if it fits one card. In the examples below, `ID` stands for either.

**A column** is named by its name or its id: `"Ready for deploy"` or `ready-for-deploy`.

## Start and set up

```bash
wahss start
PORT=5005 wahss start
```

Runs the server and the board in the terminal until you press Ctrl+C. The second line uses another port. All other commands, and `wahss mcp`, then need to know it, or they look for the server on 5004:

```bash
export WAHSS_URL=http://127.0.0.1:5005
```

```bash
wahss init
wahss init --name "My project"
```

Adds the current folder as a project and creates `PLAN.md` if it is missing or empty. An existing file is never changed. It must be UTF-8 and have at least one `##` heading. The project gets the folder's name, or the one after `--name`. If Done has more cards than it keeps, `wahss init` says so: the rest move to `ARCHIVE.md` at the next change.

If a registered project has lost its `PLAN.md`, `wahss init` in the folder, or with `--project NAME`, creates a new one.

```bash
wahss projects
```

One line per project, with the number of cards in each column and the number that are due.

```bash
wahss doc-title "My project – Plan"
```

Changes the first line of `PLAN.md`, the `#` heading. `--archive` changes it in `ARCHIVE.md`.

## Read

```bash
wahss list
wahss list --column backlog
wahss list --due
wahss list --archive
```

Lists the cards, column by column, with section headings marked `---`. `--due` lists the cards whose `Planned` date is today or earlier, in every column but Done. `--archive` lists the titles in `ARCHIVE.md`.

```bash
wahss show ID
```

One card: fields, lock, warnings, text, checklist and comments. If the card is in the archive, it says so and where to read it.

```bash
wahss search "csv export"
wahss search "csv export" --all-projects --archive
```

Finds the cards that contain all the words, in the title, the text, the checklist or a comment. Parts of words count. Upper and lower case and accents do not matter. Matches in titles come first, and at most 50 are shown. Without options it searches the board of the current project, and not its archive.

```bash
wahss related "Export the list as CSV"
```

Open cards whose title shares at least two of its less common words, to see whether a card exists before you add one. It prints nothing if there are none, which is usual on a small board. `wahss search` finds more.

```bash
wahss history
wahss history --since 2030-01-31
```

Cards that were archived or deleted in the last 30 days, when and by whom. It shows no other changes: those are in the git log of `PLAN.md`. The time is your local time, and in UTC with `--json`.

`list`, `show`, `search` and `history` take `--json`.

## Create and change cards

```bash
wahss add "Export to CSV"
wahss add "Export to CSV" --type story --value high --size M --body "The list as the user sees it."
wahss add "The last row is missing" --type bug --assigned code --column doing
wahss add "Renew the certificate" --type task --planned 2030-01-31
```

| Option | Value |
|---|---|
| `--type` | `story`, `task`, `bug` |
| `--value` | `high`, `medium`, `low` |
| `--size` | `XS`, `S`, `M`, `L`, `XL` |
| `--assigned` | `human`, `code`, `chat`, `design` |
| `--planned` | A date, `YYYY-MM-DD` |
| `--body` | The text |
| `--column` | The column |
| `--position`, `--section` | The place, see [below](#places) |

What the fields mean is described in [the file format](format.md#fields). Without a column, bugs and tasks go to the top of Backlog and everything else to the end of it, before the first section heading.

After it has created a card, `wahss add` lists the open cards that `wahss related` would have found. `--no-related` turns that off.

```bash
wahss edit ID --title "Export to CSV and JSON"
wahss edit ID --size S --assigned human
wahss edit ID --planned ""
wahss edit ID --prepend-body "Decided: JSON waits."
wahss edit ID --append-body "See also the import."
wahss edit ID --body "A new text."
```

`edit` takes the same options as `add`. What you do not mention is left as it is, and an empty value clears a field.

`--prepend-body` and `--append-body` add to the text. `--body` replaces all of it. A card with [text on several lines](format.md#the-text-of-a-card) refuses `--body`. Send its whole text as Markdown instead:

```bash
wahss edit ID --markdown-file text.md --markdown-key KEY
```

`wahss show` prints the key of the text on the line `Text key`. If the text has changed since you read it, also by a ticked item, nothing is saved. Read the card again, and make your change in the new text. `--force` does not go past this.

Only the lines that differ are written. Fields and comments stay where they are, also when they stand between the lines of the text.

```bash
wahss checklist ID "Test it with an empty list"
wahss checklist ID --done KEY
wahss checklist ID --undone KEY
wahss checklist ID --edit KEY "Test it with an empty list and a long one"
wahss checklist ID --delete KEY
```

Adds an item to the [checklist](format.md#checklists) of the card, ticks one, takes the tick away, or changes or deletes one. The key of a new item is printed when you add it, and `wahss show` prints the key of each item. The key stays the same when the item is ticked. You can add an item or tick one while the card is open on the board.

To give a card several items at once, end its text with them:

```bash
wahss add "Export to CSV" --body "The list as the user sees it.
- [ ] Write the export
- [ ] Test it with an empty list"
```

`--body` replaces the text and leaves the checklist as it is.

```bash
wahss comment ID "The columns are in the right order now."
wahss comment ID --edit KEY "The columns and the dates are right now."
wahss comment ID --delete KEY
```

Adds, changes or deletes a comment. `wahss show` prints the key of each comment. The key changes when the comment does, so read the card again before you change the same comment twice. You can add a comment while the card is open on the board. The server sets the time.

The author is `terminal` when a person writes the comment in a terminal, otherwise `code`. A person is assumed when both input and output are a terminal and no agent has set `CLAUDECODE`, `AI_AGENT`, `GEMINI_CLI`, `CODEX_THREAD_ID` or `CURSOR_AGENT`. A script, or text through a pipe, gives `code`. So does a terminal inside an editor if the editor's agent extension sets one of them there. An agent that sets none of them and runs `wahss` in a real terminal is shown as Terminal.

```bash
wahss move ID doing
wahss move ID "Ready for deploy"
wahss move ID backlog --position first
```

Moves a card. In Doing, Review and Done it goes to the top. In other columns it goes last, before the first section heading.

```bash
wahss archive ID
wahss delete ID
```

`archive` moves the card to `ARCHIVE.md`. **`delete` removes it for good,** without a copy.

### Text from a file

The shell changes quotes, backticks and `$` in a text. To avoid that, read it from a file, or from standard input with `-`:

```bash
wahss add "Rounding is wrong" --body-file notes.txt
wahss edit ID --prepend-body-file notes.txt
wahss comment ID --file - < notes.txt
```

`--append-body-file` works the same way. The text is saved on one line, with `<br>` for each line break. Markdown is not interpreted, except that lines like `- [ ] step` last in the text become a checklist. The [tags you can use](format.md#the-text-of-a-card) are few, and any other tag is refused.

## Section headings and columns

```bash
wahss header add "Next release" --column backlog
wahss add "Write the release notes" --section "Next release"
wahss move HEADING-ID doing --with-cards
```

A section heading has an id like a card, and `edit --title`, `move` and `delete` work on it. `move` takes only the heading, and the cards under it stay where they are. `--with-cards` takes them along.

```bash
wahss column add "Ready for deploy" --before done
wahss column rename "Ready for deploy" "Ready to ship"
wahss column delete "Ready to ship"
```

A built-in column that is missing, such as `waiting`, goes to its usual place. A column of your own goes last, unless `--before` says otherwise. Only your own columns can be renamed, and their id changes with the name. You can delete your own columns and Discovery, Waiting and Later, when they have no cards and no text.

## Many changes at once

`wahss apply` makes up to 100 changes in one write. Either all of them are made, or none.

```json
{
  "ops": [
    { "op": "header", "title": "Next release", "column": "backlog", "position": "last", "ref": "next" },
    { "op": "add", "title": "Write the release notes", "type": "task", "section": "Next release", "ref": "notes" },
    { "op": "edit", "id": "$notes", "prependBody": "Start from the closed cards." },
    { "op": "move", "id": "ID", "column": "doing", "index": 1 }
  ]
}
```

```bash
wahss apply changes.json --check
wahss apply changes.json
```

`--check` runs the same checks and prints the same errors, without saving. `-` instead of the file name reads standard input.

- **Operations:** `add`, `edit`, `move`, `archive`, `delete`, `header`.
- **Fields** have the names of the options, written like this: `title`, `body`, `prependBody`, `appendBody`, `type`, `value`, `size`, `assigned`, `planned`, `column`, `section`, `withCards`, `comment`, `commentKey`, `deleteComment`, `item`, `itemKey`, `itemDone`, `deleteItem`, `markdown`, `markdownKey`.
- **`position`** is `"first"` or `"last"`. **`index`** is a number, where 1 is the top.
- **`id`** must be the whole id, not the title. `"ref": "name"` on an `add` or a `header` lets later operations use `"$name"` as the id.

## Commits

```bash
wahss pause
wahss resume
```

Meant for a pre-commit hook, see [Git and commits](../README.md#git-and-commits). Between them, nothing is written to any `PLAN.md` in the repository. The board and MCP save what was changed when the pause is over, and other `wahss` commands wait up to 90 seconds before they give up with exit code 4.

A pause ends by itself after 600 seconds. `wahss pause --ttl 1200` gives it more time, at most 1800. `wahss resume` releases the pause of its own commit, and `wahss resume --all` releases every pause in the project. Run `pause` inside a git repository: outside one, only `resume --all` or the time ends it. If the server does not answer, both commands exit with 0, so that a commit is not stopped. If another program answers on the port, `pause` exits with 1: set `WAHSS_URL` to the address of the board.

## Repair

```bash
wahss repair
wahss repair --write
```

Run it after you have added or copied cards in the file by hand. It finds cards and section headings whose id is missing, empty, incomplete or used twice, and field names in Swedish from [older versions](format.md#older-swedish-names). Without `--write` it only reports. It also reports values it does not know and column headings in code blocks or comments. Those you correct yourself.

## Locks

A card that is open on the board is locked, so that your text and an agent's do not overwrite each other. A command that would change it stops with exit code 4. Do something else and try again later.

| Option | Does |
|---|---|
| `--wait` | Waits up to 60 seconds for the lock. Waits for a pause as long as it lasts |
| `--force` | Writes past a lock that has been abandoned. Refused if the lock was renewed in the last 90 seconds |

```bash
wahss begin ID --reason "Rewriting the text"
wahss edit ID --prepend-body "First part."
wahss edit ID --append-body "Second part."
wahss end
```

`begin` locks a card for several changes in a row. The lock lasts 30 seconds, or as long as `--ttl SECONDS` says, and is not renewed. Always run `end`. `--no-lock` makes a command ignore a lock you have left behind.

## Values, places and special characters

### Places

- `--position first`, `--position last` or a number, where 1 is the top. Section headings count.
- `--section "Heading"` puts the card last under that heading.

Use one of them, not both. A section moved with `--with-cards` never lands in the middle of another section. It goes to the closest place above.

### Values

- Swedish names of options and values from older versions, such as `sist` for `last`, are still read.
- An option must have a value. `--size` with nothing after it is an error, and `--size ""` clears the field.
- A title, a comment or a step that starts with a hyphen goes after `--`: `wahss add -- "--verbose does nothing"`. An option's value goes after `=`: `--title="--verbose does nothing"`.
- Titles are plain text, without HTML tags. The symbols 🔴 🟡 🟢 🟠 🔵 🟣 ⚪ ⚠️ ✅ ❗ are removed from titles, since the board has fields for what they usually mean.

## Exit codes and output

| Code | Means |
|---|---|
| 0 | Done |
| 1 | Not done: a wrong id or value, a conflict, or the server is not running. The message says which |
| 4 | The card is locked, or the project is paused for a commit. Try again later |

Results go to standard output, with tabs between the parts. Everything else, such as errors, warnings and hints, goes to standard error and starts with `wahss:`. If a card was archived because Done was full, it says so there.

If the connection breaks after a change was sent, the message says that the outcome is unknown. Read the card before you try again.

## Settings

| Variable | Default | Used by | Does |
|---|---|---|---|
| `PORT` | `5004` | `wahss start` | The port |
| `WAHSS_URL` | `http://127.0.0.1:5004` | All other commands, and `wahss mcp` | Where the server is |
| `WAHSS_CONFIG` | `~/.wahss/config.json` | `wahss start` | The list of projects |
| `WAHSS_STATE_DIR` | `~/.wahss/state`, or `logs/` in a clone of the repository | `wahss start` | History, settings and tab order |
| `WAHSS_LOCK_FILE` | `~/.wahss/active-lock.json` | `wahss begin`, `wahss end` and every change | Where your own lock is noted |
| `WAHSS_HOST` | `127.0.0.1` | `wahss start` | The address the server listens on. **Leave it as it is:** there is no sign-in, so any other address opens your boards to the network. See [SECURITY.md](../SECURITY.md#what-is-known-and-intended) |
| `WAHSS_REMOTE_CONFIG` | `~/.wahss/remote.json` | The remote process | Its settings. See [claude-ai.md](claude-ai.md) |

For a second server, for example to try something out, set the first five, for the server and in every terminal where you use it. Otherwise a lock on one server is sent to the other. `wahss begin` and `wahss end` remind you when `WAHSS_LOCK_FILE` is set. Two servers must not share the same projects.

In a clone, the server also reads these variables from a file called `.env` in the root of the clone. The other commands do not, and a variable that is already set wins. If the server behaves in a way you did not expect, look there.

These are for Wahssboard's own tests, and are not meant to be set: `WAHSS_HOOK_STATE_DIR`, `WAHSS_HOOK_TIMEOUT_MS`, `WAHSS_LOCK_ACTIVE_WINDOW_MS`, `WAHSS_MCP_BUDGET_MS`, `WAHSS_PAUSE_WAIT_MAX_MS`, `WAHSS_PAUSE_WAIT_MS`, `WAHSS_QUEUE_TICK_MS`, `WAHSS_REMOTE_STOP_MS` and `WAHSS_WAIT_TIMEOUT_MS`.

`~/.wahss/config.json` can be edited while the server runs:

```json
{
  "projects": [
    { "name": "my-project", "path": "~/code/my-project/PLAN.md", "color": "#0a7" }
  ],
  "agents": { "code": "Claude", "chat": "Assistant" }
}
```

`path` starts with `/` or `~/`. `color` is optional. `agents` is optional and changes what the board calls the agents.
