# The HTTP API

The board, the `wahss` command and the MCP server all use this API. Use [`wahss`](cli.md) if you can: it handles pauses, retries and errors for you. The API is for programs that cannot run it. It can change between versions.

- [Basics](#basics)
- [Endpoints](#endpoints)
- [A card](#a-card)
- [Create and change cards](#create-and-change-cards)
- [Many changes at once](#many-changes-at-once)
- [Columns](#columns)
- [People and agents](#people-and-agents)
- [Status codes](#status-codes)
- [What else a write can do](#what-else-a-write-can-do)
- [Pauses and the queue](#pauses-and-the-queue)
- [Locks](#locks)
- [The whole layout](#the-whole-layout)
- [Repair](#repair)

## Basics

The address is `http://127.0.0.1:5004/api/`. There is no sign-in, and the server answers only when it is called as `127.0.0.1`, `localhost` or a name ending in `.ts.net`. Read [Security](../README.md#security) before you let anything else reach it.

```bash
curl -s http://127.0.0.1:5004/api/projects
```

```bash
curl -s -X POST http://127.0.0.1:5004/api/cards/my-project \
  -H 'Content-Type: application/json' -H 'X-Wahss-Client: chat' \
  -d '{"title":"Export to CSV","type":"story"}'
```

- **Bodies are JSON.** Every POST needs `Content-Type: application/json`, also one without a body.
- **`:project`** is the project's name, and **`:cardId`** the card's whole id. Encode both for a URL: an older id can contain a colon.
- **Send `X-Wahss-Client`,** so that the history says who made the change:

| Header | Value |
|---|---|
| `X-Wahss-Client` | `cli` (recorded as `code`), `terminal` (a person at the command line), `chat` or `cowork`. Anything else, or nothing, is recorded as the person at the board. It is a label, not a proof |
| `X-Wahss-Agent` | The id of the agent that writes, for example `codex`. A comment is signed with it if there is an agent with that id in [`team`](#people-and-agents). It cannot be a person |
| `X-Wahss-Lock-Id` | The id of a lock you hold, so that your own changes go through |
| `X-Wahss-Force` | `1` writes past a lock that has been abandoned |
| `X-Wahss-Wait` | `1` says that you will wait for the lock. The board then tells the person that somebody wants to write |
| `X-Wahss-Pause-Wait` | `1` says that you will wait for a pause to end. Only for the server's log |
| `X-Wahss-Defer` | `1` on `POST /api/apply/:project` queues the change if the project is paused |

- **A field that belongs to another call**, for example `markdown` when you create a card, is refused with `400`, and nothing is saved. The message lists what the call takes. `null`, `""` and `false` are let through.
- **Unknown fields** in a body are refused for `X-Wahss-Client: cli` and ignored for everyone else. Check your spelling against `writeFields` in `GET /api/projects`, which lists the fields the running server accepts for each kind of write.
- **`mtime`** is optional on every write except repair and the calls for [people and agents](#people-and-agents), which do not take it. Send the `mtime` you got when you read the board, and the write is refused with `409` if the file has changed since. For `X-Wahss-Client: cli` it is only checked by `PUT /api/board/:project` and repair.
- **Without `mtime` the last write wins.** Nothing is checked for a new title, a new `description`, other fields, a move, archiving, a renamed column or a whole layout: what somebody else saved after you read it is replaced. Send `mtime` with all of these. A new `markdown`, and a change to a comment or an item, are protected by their keys instead.
- **The `DELETE` calls for a card and a column take no `mtime`.** A card is deleted as it is now, also if it has changed since you read it. To protect it, send a `delete` operation to `POST /api/apply/:project` with `mtime`. A column is only deleted while it is empty.
- **A card without an id of its own**, written by hand, gets one from its title. If another card has the same title or id, that id could come to mean the other card. Every write to such a card is refused with `409` and the code `card-id-shared`. If no other card has it, only a change that would give the card another id is refused, such as a new title: `400` and the code `id-would-change`. [Repair](#repair) the file, and read the board again.

## Endpoints

| Method and path | Body | Does |
|---|---|---|
| `GET /api/projects` | | The projects with `counts` per column and `due`, and also [`team`](#people-and-agents), `writeFields`, `allowedHtmlTags` and `restartCommand` |
| `POST /api/projects` | `dir`, `name` | Adds a folder as a project, like `wahss init`. `dir` is an absolute path. If `PLAN.md` was already there, `repair.idIssues` is the number of cards and headings to [repair](#repair) |
| `GET /api/board/:project` | | The board: `columns` with their cards, `mtime`, `due`, `team`, `locks`, `queue` and more |
| `PUT /api/board/:project` | `columns`, `mtime`, `skipAutoArchive` | [The whole layout](#the-whole-layout) |
| `POST /api/plan/:project` | | Creates a missing `PLAN.md` for a registered project |
| `GET /api/cards/:project/:cardId` | | One card, with `column` and `lock` |
| `POST /api/cards/:project` | see [below](#create-and-change-cards) | Creates a card |
| `PATCH /api/cards/:project/:cardId` | see [below](#create-and-change-cards) | Changes or moves a card or a section heading |
| `POST /api/cards/:project/:cardId/archive` | `mtime` | Moves a card to `PLAN-ARCHIVE.md` |
| `DELETE /api/cards/:project/:cardId` | | Deletes a card or a section heading for good |
| `POST /api/headers/:project` | `column`, `title`, `position`, `mtime` | Creates a section heading |
| `POST /api/apply/:project` | `ops`, `mtime`, `check` | [Many changes at once](#many-changes-at-once) |
| `POST /api/columns/:project` | `name`, `before`, `columnId`, `mtime` | Adds a [column](#columns) |
| `PATCH /api/columns/:project/:columnId` | `name`, `mtime` | Renames a column |
| `DELETE /api/columns/:project/:columnId` | | Deletes an empty column |
| `GET /api/team` | | The [people and agents](#people-and-agents) |
| `POST /api/team` | `kind`, `name`, `id` | Adds a person or an agent |
| `PATCH /api/team/:id` | `name` | Changes the name |
| `DELETE /api/team/:id` | `giveTo` | Deletes somebody. `giveTo` gets the cards outside Done |
| `POST /api/doc-title/:project` | `title`, `file`, `mtime` | Changes the first line of `PLAN.md` (`"file": "plan"`) or `PLAN-ARCHIVE.md` (`"archive"`) |
| `GET /api/archive/:project` | | `PLAN-ARCHIVE.md` as it is, as `text/markdown`. Windows line endings become LF. The header `X-Wahss-Archive` has the name of the file, which is `ARCHIVE.md` in a project [from an earlier version](format.md#the-archive). `404` if there is none |
| `GET /api/prune/:project` | | What [pruning the archive](#prune-the-archive) would remove |
| `POST /api/prune/:project` | | Removes it |
| `GET /api/history/:project` | | Cards archived or deleted in the last 30 days. `?since=` takes a date |
| `GET /api/repair/:project` | | What [repair](#repair) would do |
| `POST /api/repair/:project` | `write`, `mtime` | Repairs the file |
| `GET /api/pause/:project` | | Whether the project is [paused](#pauses-and-the-queue) |
| `POST /api/pause/:project` | `ttlSeconds`, `holder` | Pauses it, or extends the pause of the same `holder` |
| `DELETE /api/pause/:project/:holder` | | Releases one holder's pause |
| `DELETE /api/pause/:project` | | Releases all of them |
| `GET /api/queue/:project` | | The queue, with the result of each change |
| `GET /api/locks/:project` | | The [locks](#locks) |
| `POST /api/lock` | `project`, `cardId`, `locker`, `reason`, `ttlSeconds` | Locks a card |
| `PUT /api/lock/:lockId/refresh` | `ttlSeconds` | Renews a lock |
| `DELETE /api/lock/:lockId` | | Releases a lock |
| `GET /api/ui-state` | | The board's settings |
| `PUT /api/ui-state` | `patch` | Changes them |
| `POST /api/restart` | | Restarts a server that runs as a service from a clone of the source on macOS. `409` everywhere else |

## A card

This is a card in `GET /api/board/:project`:

```json
{
  "id": "09d178ed-5443-4902-880d-52c4243adf02",
  "title": "Export to CSV",
  "description": "The list as the user sees it.",
  "markdown": null,
  "markdownKey": "3ce370dfc9d5",
  "checklist": [
    { "key": "ecb2ff4fe6f6", "text": "Write the test", "done": true, "depth": 0, "row": null }
  ],
  "priority": "high",
  "size": "M",
  "type": "story",
  "assigned": null,
  "added": "2030-03-01",
  "planned": null,
  "started": null,
  "done": null,
  "isHeader": false,
  "headingLevel": 3,
  "metadata": { "Value": "high", "Size": "M", "Type": "story", "Added": "2030-03-01", "Id": "09d178ed-5443-4902-880d-52c4243adf02" },
  "warnings": [],
  "warningCodes": [],
  "comments": [
    { "key": "46ac5faa9be3", "at": "2030-03-04 09:00", "author": "code", "text": "The columns are in the right order now." }
  ],
  "raw": "### Export to CSV\nThe list as the user sees it.\n- [x] Write the test\n…"
}
```

- **`priority`** is the field `Value` in the file, and **`done`** is the date `Completed`.
- **`description`** is the text as safe HTML. **`markdown`** is the text exactly as it stands in the file, when it has several lines or cannot be edited as one. It is otherwise `null`.
- **`markdownKey`** is the key of the text and the checklist, as they stand in the file. It changes when they do, also when an item is ticked. It is `null` for a section heading.
- **`checklist`** has the lines `- [ ] step` in the text, in the order of the file. `key` points out an item. It is made from the text of the item, so it stays the same when the item is ticked. `text` is safe HTML, and `depth` is the number of items it is indented under. `row` is the line in `markdown`, counted from 0. When `markdown` is `null`, `row` is too, and the items are not part of `description`.
- **`isHeader`** is `true` for a section heading.
- **`raw`** is the card's lines in the file.
- **`warnings`** says what is wrong with the lines of the card, in English. **`warningCodes`** has a `code`, and `params` with the values, for each of them in the same order.
- **`comments`** come newest first. An edited one also has `edited`, with `at` and `author`. `key` points out a comment and changes when the comment does.

The meaning of the fields, the text and the ids is described in [the file format](format.md).

## Create and change cards

`POST /api/cards/:project` and `PATCH /api/cards/:project/:cardId` take these fields:

| Field | |
|---|---|
| `title` | Required when you create. Plain text |
| `description` | The text, with the tags in `allowedHtmlTags`. On a change it replaces the whole text, and is refused if `markdown` is not `null` |
| `markdown` | Only on a change. The whole text as it should stand in the file, for a card where `markdown` is not `null`. Only the lines that differ are written. `""` empties the text. Not together with the other fields for the text or the checklist |
| `markdownKey` | Required with `markdown`: the card's `markdownKey` when you read the text. If the text has changed since then, the answer is `409` with the code `markdown-changed`, and nothing is saved |
| `prependBody`, `appendBody` | Only on a change. Adds text before or after what is there |
| `type`, `value`, `size`, `assigned`, `planned` | The fields. `""` or `null` clears one. `assigned` takes an id or a name in [`team`](#people-and-agents), and the id is saved. The value that the card already has is also accepted. `priority` is another name for `value` |
| `column` | A column's id or name |
| `position` | A number, **where 0 is the top**. Section headings count |
| `section` | The title of a section heading. The card goes last under it. Not together with `position` |
| `withCards` | Only on a change. `true` moves a section heading with its cards. A heading that has cards may not take over others: the move gives `400`, with or without it |
| `comment` | Only on a change. Adds a comment |
| `commentKey` | With `comment`: changes the comment with this key instead |
| `deleteComment` | Deletes the comment with this key |
| `item` | Only on a change. Adds an item last in the checklist, ticked if `itemDone` is `true` |
| `itemKey`, `itemDone` | Ticks the item with this key (`true`) or takes the tick away (`false`). `itemKey` with `item` changes its text |
| `deleteItem` | Deletes the item with this key |
| `mtime` | See [Basics](#basics) |

What you leave out is not changed. The answer to a create has the new card's id in `created.id`. You cannot choose an id, a date the server sets, or the author and time of a comment.

Lines like `- [ ] step` last in `description`, `prependBody` or `appendBody` become items in the checklist. If there are such lines in the middle of the text too, all of them stay in the text, and the answer says so in `notices`. A new `description` leaves the checklist as it is, and is refused if it repeats an item that is there.

A key that is not on the card gives 409: the item has been changed or deleted, so read the card again.

A change that would leave a `###` card without text and fields gives 400, because the card would become a [section heading](format.md#cards-and-section-headings). This also applies to moves, and to `PUT /api/board/:project`.

A body that only adds a comment, adds an item or ticks one goes through even if the card is locked.

## Many changes at once

`POST /api/apply/:project` takes up to 100 operations and saves all of them or none:

```json
{ "ops": [
  { "op": "add", "title": "Write the release notes", "ref": "notes" },
  { "op": "edit", "id": "$notes", "prependBody": "Start from the closed cards." }
] }
```

The operations and their fields are the same as in the file for [`wahss apply`](cli.md#many-changes-at-once). Two names differ from the endpoints above: the text is `body`, and the place is `position` with `"first"` or `"last"`, or `index` with a number **where 1 is the top**. An unknown field is always refused, for every client, and the message suggests the right name if it can.

An error says which operation it is about, counted from 0. The answer has `results`, one per operation.

**`"check": true`** runs every check and saves nothing. The answer has `wouldArchive` instead of `archived`, and new cards have `id: null`. The value must be the boolean `true`. The answer is about the file as it is now, and does not promise that a later write goes through.

## Columns

`GET /api/board/:project` gives each column `id`, `name` and `custom`, which is `true` for a column of your own.

- **Add:** `{ "name": "Ready for deploy", "before": "done" }`. Without `before`, a column of your own goes just before Done. It cannot be added after Done. A built-in column goes to its usual place. `columnId` is an older way to add `discovery`, `waiting` or `later`.
- **Rename:** `{ "name": "Ready to ship" }`. Only a column of your own. Its id follows the name. The answer has `previousId`. Cards without an `Id` line get another temporary id, so read the board again.
- **Delete:** only a column of your own, or Discovery, Waiting or Later, and only without cards and text.

Read the id in the answer's `column`. Do not work it out from the name.

## People and agents

The list is the same in every project. It is saved in [`~/.wahss/config.json`](format.md#people-and-agents), not in `PLAN.md`. `GET /api/team` has everybody who can take a card:

```json
{
  "team": [
    { "id": "human", "kind": "person", "name": "Robin", "builtIn": true, "cards": 2, "projects": 1 },
    { "id": "code", "kind": "agent", "name": null, "builtIn": true, "cards": 5, "projects": 2 },
    { "id": "codex", "kind": "agent", "name": "Codex", "builtIn": false, "cards": 0, "projects": 0 }
  ],
  "unread": []
}
```

`human` and `code` are always there, and `name` is `null` for one that has none. `cards` is the number of cards outside Done in all projects, and `projects` is how many projects they are in. `unread` names the projects whose `PLAN.md` cannot be read now, so their cards are not counted. `GET /api/projects` and `GET /api/board/:project` have the same list in `team`, without `cards` and `projects`.

- **Add:** `{ "kind": "agent", "name": "Codex" }`. The id is made from the name, or is the one in `id`.
  `409` if cards already have the id that was made from the name. They are in `cards`. Send it as `id` to give them to the new one.
- **Rename:** `{ "name": "Codex in the cloud" }`. The id stays.
- **Delete:** no body. `409` lists the cards that stop it in `cards`, with `project`, `id`, `title` and `column`. `human` and `code` only lose their name.
- **Delete, and give the cards to somebody else:** `{ "giveTo": "kim" }`, an id or a name. The cards outside Done in every project are moved first, and the answer has the numbers in `moved`: `{ "cards": 12, "projects": 3 }`.
  If a project cannot be written now, the others are still done, and nobody is deleted. The answer is `409` with the code `team-cards-left`, what was done in `moved`, and each project that remains in `left`, with `project`, `cards`, `title`, `error`, `code` and `params`. `cards` is `null` if the plan cannot be read, and `title` is only there when one card is in the way. Send the same request again to take the rest.
  Another error also has `moved` if cards had been moved before it.

`:id` can also be the name. Encode it for the URL. The answer has the changed one in `member`, the new `team` and `unread`. When you add somebody with an `id` that cards already have, `gained` is the number of those cards in all projects, Done included. It is left out when there are none. A refusal has a `code` and its values in `params`. A pause only stops a `DELETE` with `giveTo`, and only in the project that is paused.

A card's `assigned` is the id. A value in the form of an id is given in lower case, without a warning, also when `team` does not have it. Anything else is given as it stands, with a warning.

## Status codes

An error has a message in English in `error`. Many errors also have a `code`, which never changes, and `params` with the values in the message. To act on an error or show it in another language, read the code. The plan was not changed, with one exception: if the connection breaks or you get another `5xx` than the ones here, read the board before you try again.

| Status | Means | Do |
|---|---|---|
| `200` | Done | |
| `201` | Done, for `POST /api/projects` and `POST /api/plan/:project`. `created` says whether `PLAN.md` was created | |
| `202` | Queued, not saved yet. Only with `X-Wahss-Defer` | See [Pauses and the queue](#pauses-and-the-queue) |
| `400` | Something in the call is wrong: a value, a column, a tag, an unknown field | Correct it |
| `403` | `PLAN.md` or `PLAN-ARCHIVE.md` cannot be read or changed: it is read-only, or it is a link or a folder and not an ordinary file | The message says which file and what to do |
| `404` | No such project, card, lock or archive | A card may have been archived or deleted. Look in `GET /api/history/:project` |
| `409` | With `diskMtime`: the file has changed since you read it, or another program saved it while the server was writing. The second can happen without `mtime` too. The plan is unchanged. If you were archiving, the archive can already have a copy of the card | Read again and redo |
| `409` | Without: the column exists or is not empty, the person or agent exists or has cards, the project is already registered, the comment has changed, the project has two archives, or the archive is not committed | Trying again does not help, except when `error` is `the file changed at the same time`: read again and redo |
| `413` | The body of the call is larger than 5 MB | Make the text shorter, or send it in parts |
| `415` | A POST without `Content-Type: application/json` | |
| `421` | The server was called under a name it does not accept | |
| `422` | `PLAN.md` or `PLAN-ARCHIVE.md` is not UTF-8. `POST /api/projects` and repair: the plan file cannot be read, or has no columns | Correct the file |
| `423` | With `lock` or `locks`: a card is locked | Go on with something else and try again last |
| `423` | With `pause`: the project is paused | Wait and try again |
| `429` | `POST /api/restart`: a restart is already on its way | |
| `500` | With a message about lines in `PLAN.md`: the file cannot be read, for example because two columns have the same id | Correct the file |
| `503` | The list of projects cannot be read, or the queue could not be saved | The message says which |

## What else a write can do

A write can have effects you did not ask for. The answer tells you about them, in these fields:

| Field | On | Means |
|---|---|---|
| `archived[]` | Create, change, layout, apply | Cards that were moved from Done to `PLAN-ARCHIVE.md` because Done was full. Both files have changed |
| `notices[]` | Change, apply | Messages for the user, for example that a text became much shorter |
| `emptiedSections[]` | Change, apply, archive, delete | Section headings that this write left without cards |
| `results[]` | Apply | One entry per operation |
| `created` | Create card, create heading | The new card or heading |
| `check` | Apply with `check` | `true`: nothing was saved |
| `wouldArchive[]` | Apply with `check` | Cards that a real run would have archived |

Every answer also has some of `ok`, `project`, `path`, `mtime`, `writer`, `card` and `columns`. New fields can come in later versions.

## Pauses and the queue

A project is paused while it commits, so that nothing is written in the middle. `POST /api/pause/:project` starts a pause of `ttlSeconds` (600 if you leave it out, at most 1800) and returns `holder`, which you use to release it. The project is paused until every holder has released it or its time is out.

During a pause every write to the project gets `423` with `pause`. [People and agents](#people-and-agents) are not in a project and can still be changed, but the cards of the paused project cannot be given to somebody else. A client that cannot wait sends `X-Wahss-Defer: 1` to `POST /api/apply/:project`. The change is then checked and queued, and the answer is `202` with `queueId`. **It is not saved yet.** It is saved when the pause is released, before any later change.

`GET /api/queue/:project` shows what happened. Each entry has `queueId` and `status`:

| `status` | Means |
|---|---|
| `queued` | Waiting |
| `written` | Saved. New ids are in `results` |
| `failed` | Not saved. `error` says why. Send it again if it is still wanted |
| `unknown` | It may have been saved. Read the board first |

- If a pause runs out instead of being released, the queued changes fail with the reason `pause-expired`, because the commit may still be going on. If the server restarts, they fail with `restart`.
- At most 20 changes per project are queued. After that you get `423` with `queueFull`.
- `X-Wahss-Defer` cannot be combined with `mtime`, a lock, `X-Wahss-Force` or `check`.
- During a pause the file may be an older version. If a card you know of is missing, wait. Do not create it again.

## Locks

`POST /api/lock` locks a card for `ttlSeconds`, a number above 0, or 30 if you leave it out. The answer has `lock.lockId`. Send it as `X-Wahss-Lock-Id` with your own changes, renew the lock if you need more time, and delete it when you are done. If another `locker` has the card you get `423` with `conflict`. A card that does not exist gives `404`. If the plan cannot be read at that moment, because something else is writing it, the card is not checked and you get the lock.

When a write is refused because of a lock, the answer has `forceRefused`. If it is `true` you sent `X-Wahss-Force`, but the lock was renewed in the last 90 seconds, so somebody is using the card. Do not try to force it again.

Locks are in memory, and everyone who can reach the server can see them. They are for programs that cooperate.

## The whole layout

`PUT /api/board/:project` sets the order of all cards. It is what the board sends when you drag a card:

```json
{ "columns": [
  { "id": "backlog", "cards": [{ "id": "…" }, { "id": "…" }] },
  { "id": "doing", "cards": [] }
], "mtime": 1893495600000 }
```

Every card in the file must be there exactly once, otherwise the answer is `400` and nothing is saved. A column you leave out is not changed. To move one card, use `PATCH`. `skipAutoArchive: true` leaves Done as it is.

## Repair

`GET /api/repair/:project` lists the cards and headings whose id is missing (`missing`), empty (`empty`), incomplete (`malformed`) or used before in the file (`duplicate`) in `changes`, the number of field lines with older Swedish names in `fieldLines`, and problems you have to correct yourself in `structure`.

To repair, send `{ "write": true, "mtime": … }` with the `mtime` from that answer. Ids and Swedish field names are the only things that change. If a card that would be changed is locked, nothing is saved.

## Prune the archive

`GET /api/prune/:project` shows which months of the archive are older than the current one and the three before it. `first` is the first month that stays. `removed` and `kept` list the months with `cards` and `bytes`, and `other` lists the sections that stay because they are not months (`not-a-month`) or have a `#` line outside code blocks and HTML comments, a `##` line in one or in a comment, or a block that is never closed (`unclear`). `refused` says why a write would be refused, and is `null` otherwise.

`POST` takes no fields. It removes the months in `removed` if the file is in the latest commit exactly as it is, and `commit` is that commit. Otherwise nothing is saved, and the answer is `409`.
