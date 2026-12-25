---
name: board
description: How to work with a Wahssboard board, a kanban view of a project's PLAN.md, through the wahss CLI or the wahssboard MCP tools. Use it when you pick up, start, finish, file or move a card, when the user asks what is planned or in progress, or when you find a bug or an idea that belongs in the backlog rather than in the chat.
---

# Working with the board

Wahssboard is a kanban board on top of `PLAN.md`. The file is the data and lives in the project's repository. The server owns the format: it validates, stamps dates, assigns ids and archives finished cards.

**Write only through the board's tools, never in `PLAN.md` directly.** The person may have the board open while you work, and the server is what keeps your writes and theirs from overwriting each other.

There are two ways in. They do the same things.

- **`wahss`, the command line tool.** Use it if you have a shell in the project. It picks the project from the current directory. `wahss --help` is the full reference.
- **The `wahssboard_*` MCP tools.** Use them if you have no shell, for example in a chat app. Their own descriptions say how to call them.

## Where things go

| Column | Means | Leaves when |
|---|---|---|
| Discovery | An idea that needs an experiment or a decision first | It holds up (→ Backlog) or is dropped |
| Backlog | Concrete work, in the order the person wants it done | Someone starts it |
| Doing | Being worked on right now | It is finished, or paused |
| Review | Finished, waiting for a person to look at it | They approve it |
| Done | Finished. Old cards are archived automatically | – |
| Waiting | Cannot be done until a date or an event | The date comes or the event happens |
| Later | Could be done now, but not a priority | The person wants it |

A board may lack some of these columns or have others. `wahss list` shows the ones it has. If the board uses other names, follow its own meaning.

## Taking a card from start to finish

1. **Look in Review first.** Has the person just told you what to do? Then do that first, and look in Review afterwards. `wahss list --column review`, then `wahss show ID` for each card there. Nothing else tells you that the person has written on one. A comment from a person (`human` or `terminal`) that nobody has answered comes before a new card from the backlog. If your own comments are signed `terminal`, tell yours apart by what they say:
   - A question: answer it in a comment.
   - A request for a change: take the card back with `wahss edit ID --column doing --assigned code`, make the change, and finish it as below. The comment that hands it over says what you changed.
   - An approval: move the card to Done.
2. **Choose.** If the person named a card, take that one. Otherwise take the top card in Backlog that is assigned to `code` or to nobody. A card assigned to `human`, `chat` or `design` is not yours to start.
3. **Read the whole card.** `wahss show ID`. The text says what the card is. The comments under it are its history, newest first, and a decision there can change what you should build.
4. **Move it to Doing before you begin**, not when you are done. `wahss move ID doing`. Doing should always show what is actually going on. If the card has no size, set it: `wahss edit ID --size S`. Leave the assignee as it is. If the work has no card, create one first. Typos and one-line fixes do not need a card.
5. **Do the work.** Status, findings and questions go in a comment: `wahss comment ID "..."`. Do not put them at the top of the card's text. Change the text only when what the card is has changed.
6. **Finish it.** Decide between Done and Review:
   - **Done** when the result is proven by something other than your opinion: a test that failed before and passes now, a run on real data, a measurement. Write the proof in a comment: what you checked and what came out.
   - **Review** when it takes a person to judge it: how something looks or feels, wording they own, whether an answer is reasonable. Write in a comment **what to look at, where to find it, and what counts as approved**. Then hand it over: `wahss edit ID --column review --assigned human`.
   - If you cannot say what the person should look at, there is nothing for them to review, and the card belongs in Done with its proof.
   - If you could not prove it and could not test it, say so in a comment and put it in Review.
7. **Commit `PLAN.md` together with the work it describes**, one commit per card. If `ARCHIVE.md` has changed, commit it too: a full Done moves its oldest cards there. Stage files by name, never `git add -A`: the person may have moved cards while you worked. Committing is part of this only if the project lets you commit.

If you have to stop before the card is finished, do not leave it in Doing. If something blocks it, move it to Waiting and say in a comment what it is waiting for. If it waits for a date, set that too: `wahss edit ID --column waiting --planned YYYY-MM-DD`. If the plan has no such column, run `wahss column add waiting` first. Otherwise move it back to the top of Backlog with a comment on what remains.

## Creating a card

- **Search first**, by meaning and not only by title: `wahss related "Title"` and `wahss search "words" --archive`. If a card already covers it, add to that card.
- **Check that it is true.** An invented problem in the backlog costs more than a missing one.
- **Write a title that can be understood on its own**, without opening the card. Say what should be achieved. No emoji, no dates.
- **Say what "finished" means** in the body: how will someone know that this is done?
- **Leave out the column and position** unless you have a reason. Bugs and tasks go to the top of Backlog, stories to the bottom. A bug that blocks work right now goes to Doing.

```bash
wahss add "Export keeps the order the user chose" --type bug --body "The CSV is sorted by id instead of by the order on screen. Done when a test covers a reordered list."
```

## Fields

| Field | Values | Who sets it |
|---|---|---|
| type | `story` (new or changed behavior), `task` (other work), `bug` | Whoever creates the card |
| size | `XS` (a line), `S` (minutes), `M` (a day by hand), `L` (days), `XL` (a week or more, consider splitting it) | The one who does the work, when they start it. In a chat, leave it empty |
| value | `high`, `medium`, `low` | The person. Leave it empty unless they told you |
| assigned | `code`, `human`, `chat`, `design` | Who does the next step. Empty means not decided |
| planned | `YYYY-MM-DD` | The first day the card can be acted on |

The server sets the added, started and completed dates and the id. The order of Backlog is the person's priority: do not rearrange it.

## Text in the body

The body you write is HTML, and it is saved as a single line. A line break becomes `<br>`, so either works. The exception is a checklist last in the text, see below. Allowed tags: `<br> <hr> <strong> <em> <u> <s> <code> <ul> <ol> <li>`, without attributes. For a heading, write `<strong>Heading</strong><br>`. Plain text is fine, and `<`, `>` and `&` in ordinary text or code need no escaping. To mention an HTML tag as text, write it in backticks or as `&lt;table&gt;`.

To add text to a card, use `--prepend-body` or `--append-body`. They keep what is there. They are for the card's own text; what happened while you worked goes in a comment. `--body` **replaces the whole text**. Use it only when that is what you mean.

A card written by hand can have text on several lines: paragraphs, lists, code blocks. `wahss show` marks such a card as Markdown and prints the text as it stands in the file. `--body` is refused for it, because it would replace all of that with one line. `--prepend-body` and `--append-body` work and add a paragraph before or after the text. To change the text itself, read it with `wahss show`, write the whole text to a file with your changes, and send it with `--markdown-file PATH --markdown-key KEY` (MCP: `markdown` and `markdownKey`). The key stands on the line `Text key` in `wahss show`, and says which text you have read. If somebody has changed the text or ticked an item since then, nothing is written: read the card again and make your change in the new text. Only the lines that differ are written. Title and fields are changed as usual.

Steps that will be ticked off go in a checklist: end the text with lines like `- [ ] step`, each on a line of its own. `wahss show` prints a key for each item, and `wahss checklist ID "step"`, `--done KEY`, `--undone KEY`, `--edit KEY "step"` and `--delete KEY` change one. In a chat, change a checklist only when the person asks for it. When you do the work on the card yourself, tick an item when it is proven done. `--body` leaves the checklist as it is.

If the text contains quotes, backticks or `$`, write it to a file so that the shell does not change it. Each option has a file form: `--prepend-body-file PATH`, `--append-body-file PATH` and `--body-file PATH`.

## When a write does not go through

An MCP answer always has `outcome`. When it is `not-written`, nothing was saved, and `reason` says why. A read that fails gives `not-read` with the same reasons.

| CLI | MCP | Do this |
|---|---|---|
| exit 0 | `written` | Nothing. The write is validated and saved |
| – | `queued` | Do not write it again. It is saved when the project's commit is finished |
| exit 1, "unknown outcome" | `unknown` | It may have been saved. Read the card before you retry, or you may write it twice |
| exit 4 | `not-written`, `locked` | The person has the card open. Go on with something else and try again last. If it is still locked, tell them |
| exit 4, "pause" | `not-written`, `paused` | The project is committing. Try again shortly |
| exit 1 | `not-written`, `rejected` | Read the message and correct the call. Do not guess |
| exit 1 | `not-written`, `not-found` | Read the message. A write needs the whole id. The card may have been moved or archived |
| exit 1, "conflict" | `not-written`, `conflict` | The file changed. Read the card again, then retry |
| exit 1 | `not-written`, `unreachable` | The server is not running, see below |
| – | `not-written`, `wrong-address` | Another program answers at the address, or the address cannot be used. Tell the person to check the port |
| – | `not-written`, `timeout` or `unavailable` | The server did not answer in time. Try again in a while |

Never use a write to test whether a card is locked. Never use `--force` to get past the person's lock.

If the server is not running, start it or ask the person to. Do not edit `PLAN.md` by hand instead: the server is what validates the format and keeps your changes and the person's from overwriting each other. If someone has edited the file by hand, `wahss repair` shows what needs mending and `wahss repair --write` mends it.

## Things only the person decides

- **Deleting.** `wahss delete` removes a card for good, without a copy. Archive instead, and only when asked.
- **Moving to Later**, merging cards, closing a card as no longer relevant.
- **Other projects' boards.** You may add a new card there if you have confirmed the problem. Say in the body where it came from. Do not edit or move their cards unless asked.

A card that has moved or disappeared was most likely moved by the person, or archived automatically. Check `wahss history` and `wahss list --archive` before you treat it as an error, and do not move it back.
