# The file format

Wahssboard keeps its data in two Markdown files in your project: `PLAN.md`, the board, and `PLAN-ARCHIVE.md`, the finished cards. There is no database. You can read, edit, diff and commit both files like any other text file.

This page describes how the files are read and written. The [README](../README.md) has a shorter introduction.

- [A complete example](#a-complete-example)
- [Columns](#columns)
- [Cards and section headings](#cards-and-section-headings)
- [The text of a card](#the-text-of-a-card)
- [Checklists](#checklists)
- [Fields](#fields)
- [People and agents](#people-and-agents)
- [Ids](#ids)
- [Comments](#comments)
- [What the board does not show](#what-the-board-does-not-show)
- [What is never changed](#what-is-never-changed)
- [The archive](#the-archive)
- [Older Swedish names](#older-swedish-names)
- [Known limits](#known-limits)

## A complete example

<!-- example: complete -->
```markdown
# Coffee timer – Plan

Text up here is for whoever opens the file. The board does not show it.

## Backlog

### Remember the last brew time
The timer starts at 4:00 every time. It should start at the time used last.
- **Value:** high
- **Size:** S
- **Type:** story
- **Added:** 2030-03-01
- **Id:** 5b0f7f0e-6d0f-4c1b-9d8c-2f3f6a1f0c11

### Ideas
- **Id:** 0c2c6d0a-8c1e-4b52-8a55-0d9f1c1c7a02

### Pour-over mode
A second timer for the bloom. Steps:

1. Bloom, 45 seconds
2. Pour, until 2:30
3. Wait

- **Type:** story
- **Added:** 2030-03-02
- **Id:** 9a4be1d2-7a53-4a0e-8a39-5b7f0f6a3e03

## Doing

### The alarm is silent when the screen is locked
- **Type:** bug
- **Assigned:** code
- **Added:** 2030-03-03
- **Started:** 2030-03-04
- **Id:** 1f6d2c3b-4e5a-4f6b-8c7d-9e0f1a2b3c04

## Testing on phones

## Done

### Choose the alarm sound
Three sounds, in Settings.
- **Type:** story
- **Added:** 2030-02-20
- **Started:** 2030-02-21
- **Completed:** 2030-02-23
- **Id:** 7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e05
```

The board shows four columns. Backlog has two cards, with the section heading *Ideas* between them. *Testing on phones* is a column of the project's own, and it is empty.

The file must be UTF-8 and be called `PLAN.md`. A file in another encoding is not read or written. It needs at least one column.

## Columns

A line that starts with `## ` and a name is a column. The columns come in the order of the file, except that the board shows Waiting and Later just before Backlog. Everything down to the next `## ` belongs to the column. The `##` must be first on the line, with a space after it.

Seven names are built in, in upper or lower case:

| Column | Meant for | What the server does |
|---|---|---|
| Discovery | Ideas that need a decision or an experiment first | Nothing |
| Backlog | Work to do, in priority order | New cards go here if no column is given |
| Doing | Work going on now | Writes `Started` when a card comes here |
| Review | Finished, waiting for a person to look at it | Nothing |
| Done | Finished | Writes `Completed` when a card comes here, removes it when the card is moved out, and [archives](#the-archive) old cards |
| Waiting | Blocked until a date or an event | Nothing |
| Later | Possible now, but not a priority | Nothing |

None of them is required. A `Started` or `Completed` date that is already there is kept.

**Any other name is a column of your own.** The server writes no dates there and archives nothing. If the file has no Backlog, a new card without a column goes to the first column in the file.

A card that is created in or moved to Doing, Review or Done goes to the top, unless a place is given. In every other column it goes before the first section heading, or last if there is none.

### Column ids

Commands and the API accept a column's name or its id. The id is made from the name: lower case, with a hyphen between the words. Emoji and punctuation do not count.

| Heading | Id |
|---|---|
| `## Ready for deploy` | `ready-for-deploy` |
| `## 🎯 Next up!` | `next-up` |
| `## Klar för test` | `klar-för-test` |
| `## 🚀` | `col-1f680` |
| `## Done.` | `done-column` |
| `## Archive` | `archive-column` |

The last two show what happens when a name would get an id that is taken. The ids of the built-in columns, `archive`, and the older `pausat` and `framtid` are taken. The column gets `-column` after its id and is a column of your own: `## Done.` is not Done.

**Two headings with the same id make the whole file unreadable** until you rename one of them. `## C++` and `## C#` both give `c`. The error message names both lines, and nothing is written in the meantime.

## Cards and section headings

A line that starts with `### ` or `#### ` starts a card. The rest of the line is the title: plain text, without HTML tags. The lines down to the next `##`, `###` or `####` belong to the card.

**A `###` with no text and no field under it is a section heading, not a card.** It groups the cards that follow it, until the next section heading or the end of the column.

<!-- example: sections -->
```markdown
## Backlog

### Before the release
- **Id:** 3d1b9a44-0d6e-4a51-9a53-6a1f4f0b7c01

### Write the release notes
- **Type:** task

### Check the links
- All pages
- The README

#### Update the screenshots

### After the release
<!-- Nothing here yet. -->
```

| Heading | Is | Because |
|---|---|---|
| Before the release | a section heading | An `Id` line does not count as a field here |
| Write the release notes | a card | It has a field |
| Check the links | a card | It has text. A list is text |
| Update the screenshots | a card | `####` is always a card |
| After the release | a section heading | A comment in HTML does not count as text |

A card with only a title is therefore written with `####`, or with a field under it. The board and `wahss add` always write at least the date and the id, so this matters only when you write in the file by hand. Apart from this, `###` and `####` mean the same thing. A `####` card that is moved to a column where no section heading stands above it becomes `###`.

**No change turns a card into a section heading.** If a change or a move would take the last text or field from a `###` card, the server refuses it. Give the card a text or a field first, or delete it. One case is left out: a `####` card with only a title becomes a section heading when a move makes it `###`.

`#####` and deeper is text.

## The text of a card

Everything under the title that is not a field, a comment, an HTML comment, a blank line or a `---` line is the card's text.

**Text on one line** can be edited on the board. This is the form the board, `wahss` and the API write. It is plain text with a few HTML tags for formatting:

`<br>` `<hr>` `<strong>` `<em>` `<u>` `<s>` `<code>` `<ul>` `<ol>` `<li>`

The tags take no attributes. A new text with any other tag is refused with a message that names the tag. To write about a tag, put it in backticks: `` `<table>` ``.

<!-- example: one-line -->
```markdown
### Print the recipe
<strong>Goal</strong><br>One page, no pictures.
- **Type:** story
```

**Text on several lines** is Markdown: paragraphs, lists, tables, code blocks. The board shows it exactly as it is written, without rendering it, with each checklist item as a box you can tick. You edit it on the board as plain text, in the file, or by sending the whole text with [`wahss edit --markdown-file`](cli.md#create-and-change-cards) or the API. Only the lines that differ are written. A line that would be read as a heading or a comment gets a space in front of it, and a line that would be read as a field is refused. `wahss edit --prepend-body` adds a paragraph before the text. Title and fields can be edited as usual.

<!-- example: markdown -->
````markdown
### Rounding is wrong for 0.5
Seen with these values:

```
round(0.5) -> 0
round(1.5) -> 2
```

- [ ] Add a test
- [ ] Decide which rule to follow
- **Type:** bug
````

A text on one line with a [checklist](#checklists) under it is still a text on one line.

A single line that holds something the board could not write back exactly, such as a tag outside the list or an HTML comment beside the text, is treated the same way.

**A text that would be read as structure is encoded.** If you save a text that starts with `### `, `## `, `---`, a field line or a checklist item on the board, the first character is written as `&#35;` or `&#45;`. The board, `wahss` and the API give it back as you wrote it.

## Checklists

A line that starts with a list mark and a box is a checklist item:

<!-- example: checklist -->
```markdown
### Release the new timer
<strong>Goal</strong><br>Out before the summer.
- [x] Test it on two phones
- [ ] Write the release notes
  - [ ] Pictures
- **Type:** story
```

- **The list mark** can be `-`, `*`, `+` or a number such as `1.` or `1)`. The box is `[ ]`, or `[x]` or `[X]` when the item is done.
- **Items can stand anywhere in the card.** Under a text on one line, or in a card without other text, they are a list of their own. In a text on several lines they are part of that text, in their place.
- **An item can be indented under another.** Each of them is ticked on its own.
- **Lines like these last in a text you save** become items, each on its own line. Saving a new text leaves the items that are there.
- **A box without text** is not an item. Nor is a line in a code block, in a quote, in an HTML comment, or with an HTML comment on it.

## Fields

A field is a line of its own in the card, in this form:

```markdown
- **Type:** bug
```

It starts with a hyphen, and the name is spelled with a capital first letter. It can be indented. Fields can stand anywhere in the card. The server puts a new one in the order of the table and does not move the ones that are there. All fields are optional.

| Field | Values | Meaning | Set by |
|---|---|---|---|
| `Value` | `high`, `medium`, `low` | How much it is worth | The person who owns the plan |
| `Size` | `XS`, `S`, `M`, `L`, `XL` | How much work it is | Whoever does the work |
| `Type` | `story`, `task`, `bug`, `discuss`, `design` | A change in what the product does, other work, a fault, something to talk through first, or something to draw first | Whoever creates the card |
| `Assigned` | `human`, `code` | Who takes the next step: a person or an agent. You can [add more](#people-and-agents) | Anyone |
| `Added` | `YYYY-MM-DD` | The card was created | The server |
| `Planned` | `YYYY-MM-DD` | The first day the card can be worked on. It then counts as due | Anyone |
| `Started` | `YYYY-MM-DD` | The card came to Doing for the first time | The server |
| `Completed` | `YYYY-MM-DD` | The card came to Done | The server |
| `Id` | see [Ids](#ids) | Identifies the card | The server |

*Set by* is how the fields are meant to be used, except for the four that the server sets. The board, `wahss` and the API have no way to change those four, but you can edit them in the file.

- **A value outside the table** is kept and shown with a warning on the card. Upper and lower case do not matter when a value is read. `Added`, `Started` and `Completed` are not checked.
- **The same field on two lines:** the last one is read. The field cannot be changed until one of the lines is gone, and the card has a warning.
- **A field with another name** (`- **Files:** a.ts`) is part of the card's text.
- **Four names are reserved** for later versions: `Parent`, `Blocked by`, `Related` and `Labels`. A line with one of them stays in the file, also when the text of the card is replaced. The board and the search do not show its value, and the card has a warning. The value is on the same line as the name. Only this exact spelling is reserved: `- **parent:** x` is a field with another name. Do not use the names for something of your own.
- **The folder `attachments/`** beside `PLAN.md` is reserved too, for files that belong to a card: `attachments/CARD-ID/`. Nothing reads or writes it yet.
- **A line that is almost one of the fields in the table** (`* **Planned:** …`, `- **planned:** …`) is not read as one, and the card has a warning.

## People and agents

A card can always be assigned to `human` and `code`. You can give them a name, and add more people and agents. The names are not part of `PLAN.md`, which only has the id in `Assigned`. They are saved on the computer that runs the board, in the list `team` in `~/.wahss/config.json`, and are the same in every project:

```json
{
  "projects": [],
  "team": [
    { "id": "human", "kind": "person", "name": "Robin" },
    { "id": "kim-berg", "kind": "person", "name": "Kim Berg" },
    { "id": "codex", "kind": "agent", "name": "Codex" }
  ]
}
```

[`wahss team`](cli.md#people-and-agents) writes the list, and you can edit it by hand.

- **An entry** has `id`, `kind` (`person` or `agent`) and `name`. One that is not right is not read, and stays in the file.
- **The id** is what `Assigned` has on a card. It has the same form as the author of a [comment](#comments): lower-case letters a to z, digits, `.`, `_` and `-`, starting with a letter, at most 32 characters. It never changes.
- **The name** has at most 40 characters: letters and digits in any script, spaces and `. , ' & ( ) + / _ -`. It starts with a letter or a digit. Two names are the same if they only differ in upper and lower case, in the number of spaces, or in a straight or curly apostrophe.
- **Words that can be neither an id nor a name,** in upper or lower case: `me`, `you`, `unknown`, `terminal`, `none`, `nobody`, `unassigned`, `all`, `anyone`, `everyone`, and the Swedish `du`, `ingen`, `alla` and `ej tilldelad`.
- **An entry for `human` or `code`** only gives it a name. `human` is always a person, and `code` an agent.
- **The id `chat`** is what the [MCP server](mcp.md#who-wrote-it) signs with, also when it is not in the list. An entry for it is always an agent, and nobody else can be called Chat.
- **Two entries with the same id:** the last one is read.
- **On a card,** a value in the form of an id is read in lower case, also when your list does not have it. A name is not looked up: `- **Assigned:** Kim Berg` is kept as it is, with a warning. `wahss` and the API take the id or the name, and write the id.

**Without the list,** on another computer or in a cloud session, the id is shown as text, without a warning. To give it a name there, add it with the same id: `wahss team add agent Codex --id codex`.

**In a shared repository,** give each person an id of their own, such as `kim` and `robin`. `human` means whoever reads the board, so everybody would see their own name on those cards.

## Ids

The `Id` line identifies the card, so that a command or an open board finds it after it has been renamed or moved. The server writes it when it creates a card or a section heading: a random UUID. Nothing ever changes it, and nothing reads a meaning into it.

- **Leave the line as it is,** and do not copy it to another card. When two cards have the same id, the first one in the file keeps it, and the second gets a warning.
- **A card you write by hand needs no id.** It works on the board, with a temporary id made from its date and title or from its place in the column. Changes that would give it another temporary id, such as a new title, are refused with a message.
- **`wahss repair` finds** cards and headings whose id is missing, empty, incomplete or used twice. It only reports. `wahss repair --write` gives them new ids. Run it after you have added cards by hand.

## Comments

A comment is one line in the card:

<!-- example: comments -->
```markdown
### Remember the last brew time
It should start at the time used last.
- **Type:** story
- **Id:** 5b0f7f0e-6d0f-4c1b-9d8c-2f3f6a1f0c11
> - **2030-03-04 14:05 human (edited 2030-03-04 14:09 human):** Good. Also after a restart?
> - **2030-03-04 09:00 code:** The time is saved now.<br>The test is not written yet.
```

- **The parts** are date and time, author, an optional mark in parentheses, and the text. The time is local, without a time zone.
- **The author is an id:** lower-case letters, digits and hyphens, at most 32 characters, starting with a letter. The board writes `human`. Agents write `code`, `chat` or `cowork`. A person who writes with `wahss` in a terminal gets `terminal`. An ordinary quote such as `> - **2030-03-04 14:05 Robin Berg:** …` is therefore text, not a comment.
- **The mark** says that the comment was edited, when and by whom. A line with any other mark is still a comment. It can be deleted but not edited.
- **The text** is on one line and uses the same tags as a card's text.
- **Newest first.** The order of the lines counts, not the times. The server adds a new comment above the others, or after the last line of text or fields if it is the first.
- **The server sets the author and the time.** They cannot be sent in.
- **A `###` with only a comment under it is a card.** A section heading cannot have comments.

An edit of the title, the text or a field leaves the comments as they are.

## What the board does not show

All of this stays in the file:

- Text before the first column.
- Text directly under a column heading, before the first card. `wahss init` says how many columns have any.
- HTML comments, `<!-- … -->`, on lines of their own. Fields inside one are not read.
- `---` lines and blank lines.

HTML comments and `---` lines after the last card in a column belong to the column. They stay last in it when the cards move.

## What is never changed

Reading the file never changes it. When the server writes, it writes the whole file, and every line it has no reason to touch is the same, byte for byte:

- **Moving or sorting cards** moves their lines as they are. The only additions and removals are the dates described under [Columns](#columns).
- **Changing a title or a field** changes that line only. A new field adds a line. Clearing a field removes it.
- **Changing a text** on one line changes that line only.
- **Text the board cannot edit** is never replaced.
- **Adding, renaming or deleting a column** changes no card. A column can be deleted only when it has no cards and no text.

Four things are normalized the first time the server writes to a file:

- Windows line endings (CRLF) become LF.
- A missing line break at the end of the file is added.
- [Swedish names](#older-swedish-names) of fields become English.
- Blank lines around the place in `PLAN-ARCHIVE.md` where a card is added are evened out.

The server reads the file again before every write. If the board shows an older version, it reloads instead of overwriting.

## The archive

`PLAN-ARCHIVE.md` lies next to `PLAN.md` and is created when the first card is archived.

An `ARCHIVE.md` from an earlier version, with at least one `## YYYY-MM`, is used until you [rename it](#rename-an-older-archive). Any other `ARCHIVE.md` is left alone. If both files are archives, neither is used: make sure that every card in `ARCHIVE.md` is in `PLAN-ARCHIVE.md` too, and then remove `ARCHIVE.md`.

<!-- example: archive -->
```markdown
# Coffee timer – Archive

Finished cards from `PLAN.md`. Newest first.

---

## 2030-03

### Choose the alarm sound
Three sounds, in Settings.
- **Type:** story
- **Added:** 2030-02-20
- **Started:** 2030-02-21
- **Completed:** 2030-02-23
- **Id:** 7c8d9e0f-1a2b-4c3d-8e4f-5a6b7c8d9e05

## 2030-02

### Start and stop
- **Type:** story
- **Completed:** 2030-02-11
```

Each `## YYYY-MM` is the month the cards were archived, with the newest month and the newest card first. The card's lines are moved as they are, comments included. A card that is archived from another column than Done gets a note after its title that says so.

**Done is trimmed automatically.** It keeps the 10 cards at the top. The cards below them move to the archive the next time the server creates, changes or moves a card in the project. This also applies to a plan that already had more cards when you registered it. You choose 5, 10, 20 or 50 in the board's settings, for all projects. A card touched by the same change is not archived by it, and section headings are neither counted nor moved.

To bring a card back, move its lines to `PLAN.md` by hand.

**Old months are removed only when you ask for it,** with [`wahss prune-archive --write`](cli.md#prune-the-archive). It removes whole `## YYYY-MM` sections and changes nothing else in the file. Other `##` sections are never removed.

### Rename an older archive

Do it when nobody else is committing in the project:

```bash
wahss pause
git mv ARCHIVE.md PLAN-ARCHIVE.md
git commit -m "Rename the archive" -- ARCHIVE.md PLAN-ARCHIVE.md
wahss resume
```

The pause keeps the board and the agents from archiving a card at the moment when the file gets its new name. Otherwise that change can be refused, the card can be left out of the commit, or the project can get two archives.

## Older Swedish names

Wahssboard first wrote the fields in Swedish. Those names are still read, and will be. A file that has them is written in English the next time the server writes to it. `wahss repair --write` does it at once.

| Swedish | English |
|---|---|
| `Värde` | `Value` |
| `Storlek` | `Size` |
| `Typ` | `Type` |
| `Tilldelad` | `Assigned` |
| `Tillagd` | `Added` |
| `Planerad` | `Planned` |
| `Startad` | `Started` |
| `Klar` | `Completed` |
| `hög`, `medel`, `låg` | `high`, `medium`, `low` |
| `människa` | `human` |

`Prioritet` is an even older name for `Value`. It is read, and is replaced when the value is changed.

The column headings `Pausat` and `Pausat / under utredning` are read as Waiting, and `Framtid` and `Framtid (väntar på beslut/data)` as Later. The built-in names are also recognized with the emoji they used to have, for example `## 📋 Backlog`. Headings are not rewritten.

## Known limits

- **`##`, `###` and `####` at the start of a line always count,** also in a code block or an HTML comment. In a code block, `## Setup` becomes a column. Indent the line by a space or more. `wahss repair` reports a column heading in a code block or comment.
- **Field lines in a code block** are read as fields.
- **An HTML comment that is never closed** hides the rest of its card, fields included. The card has a warning. The next card is not affected.
- **Headings underlined with `---` or `===`** are not columns.
- **A `##` with text after the name** is part of the name: `## Doing (this week)` is a column of your own, not Doing.
- **Only the exact form of a comment is a comment,** and it counts in a code block too.
