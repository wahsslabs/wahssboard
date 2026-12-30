# The MCP server

`wahss mcp` is an MCP server over stdio. An MCP client starts it and gets tools that read and write cards. It talks to the Wahssboard server on the same computer, which must be running.

How to add it to Claude Code, Claude Desktop and other clients is in the [README](../README.md#connect-your-agent).

For Claude Desktop there is an extension, `wahssboard-X.Y.Z.mcpb` that the [README](../README.md#claude-desktop) links to. It has the same MCP server inside, with the same tools, and runs in the app's own Node. It only talks to 127.0.0.1. Wahssboard itself is not in it and must be installed and running. The app's own Node must be 24.12 or newer, and otherwise the app looks for one on the computer.

If the board runs on another port than 5004, set `WAHSS_URL`, or **Port** in the settings of the extension. In Claude Code:

```bash
claude mcp add --scope user wahssboard -e WAHSS_URL=http://127.0.0.1:5005 -- wahss mcp
```

## Tools

| Tool | Does |
|---|---|
| `wahssboard_list_projects` | Lists the projects, how many cards each column has and how many are due, and the [people and agents](format.md#people-and-agents) that have a name |
| `wahssboard_list_cards` | Lists the cards in a project, one line each, without their text |
| `wahssboard_show_card` | One card with its fields, text, checklist and comments |
| `wahssboard_search_cards` | Searches all projects. `archive: true` includes archived cards |
| `wahssboard_create_card` | Creates a card |
| `wahssboard_edit_card` | Changes title, text or fields. `prependBody` and `appendBody` add to the text, `body` replaces it, and `markdown` with `markdownKey` replaces a text on several lines |
| `wahssboard_comment_card` | Adds, edits or deletes a comment |
| `wahssboard_edit_checklist` | Adds, ticks, edits or deletes an item in the checklist |
| `wahssboard_move_card` | Moves a card, or a section heading. `withCards: true` takes the cards under the heading along |
| `wahssboard_archive_card` | Moves a card to `PLAN-ARCHIVE.md` |
| `wahssboard_create_header` | Creates a section heading |
| `wahssboard_delete_header` | Deletes a section heading. The cards under it stay |

There is no tool for deleting a card, for columns, for people and agents or for adding a project. Use the board or [`wahss`](cli.md).

## Answers

Every answer to a write has `outcome`:

| `outcome` | Means | What to do |
|---|---|---|
| `written` | Saved | Nothing |
| `queued` | The project is committing. The change is saved when the commit is done | Do not send it again |
| `unknown` | The connection broke, or the server took too long, after the change was sent. It may have been saved | Read the card before trying again |
| `not-written` | Nothing was saved | See `reason` |

A read that fails has `outcome: "not-read"` and the same reasons:

| `reason` | Means |
|---|---|
| `locked` | The card is open on the board, or another client is writing to it. Try again last |
| `paused` | The project is committing, and the change could not be queued |
| `rejected` | The server refused the call. The message says why |
| `not-found` | There is no such project or card |
| `conflict` | The file, the text, the comment or the checklist item changed at the same time. Read the card again |
| `unreachable` | The Wahssboard server is not running. Start it with `wahss start` |
| `wrong-address` | Another program answers at the address, or the address cannot be used. Check **Port** in the settings of the extension, or `WAHSS_URL`. After a write it can also stand with `unknown` |
| `timeout`, `unavailable` | The server did not answer in time. Nothing was saved |

If a queued change could not be saved, the answers for that project say so for 24 hours, under `queue`.

## What the agent is told

The server sends two texts to the client:

- **Instructions,** a short text that every client reads at start.
- **The skill `board`,** how to work with a board, for clients that support skills over MCP.

To use your own, create one or both of these. They replace the built-in ones completely:

| | |
|---|---|
| `~/.wahss/instructions.md` | The instructions. Claude Code cuts them off at 4,096 characters |
| `~/.wahss/skills/<name>/SKILL.md` | Skills. The folder replaces all built-in ones |

Restart the MCP server after a change. If one of them cannot be read, the server starts without it and says so on stderr. It never falls back to the built-in text.

## Who wrote it

Changes from Claude Code are recorded as `code`, like those from `wahss`. Changes from every other client are recorded as `chat`. A comment that a person writes with `wahss` in a terminal is recorded as `terminal`. The name is seen in the history, on comments and on the board. A comment can also be signed by an agent in your list of names: set `WAHSS_AGENT` to its id in the settings of the MCP server. See [People and agents](cli.md#people-and-agents).
