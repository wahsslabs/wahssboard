# Agents that cannot reach the board

The board runs on your computer. An agent that works somewhere else, in a cloud session or in CI, has a copy of the repository but no board. It can read `PLAN.md` in its branch, but it should not edit it: your board changes the same file in the meantime, and nothing checks what the agent writes.

**Is yours a cloud session?** In Claude Code it is one if you start it on [claude.ai/code](https://claude.ai/code) or in the phone app and it runs in the cloud. It then works with a copy of the repository on [another computer than yours](https://code.claude.com/docs/en/claude-code-on-the-web). Two things look like it but are not:

- **Remote Control,** where you use the phone or the browser to steer [a session that runs on your computer](https://code.claude.com/docs/en/remote-control). It uses `wahss` as usual.
- **A chat on claude.ai.** It does not work in a branch. It can use [a connection to your board](claude-ai.md).

In a cloud session, the agent writes the changes to a file in the branch. When the branch is merged, you or the agent on your computer makes the changes on the board with that file.

**This or a connection from claude.ai?** They are for different things:

- **A file in the branch,** this page, is for changes that belong to the code in the branch. They reach the board when the code is merged. Nothing on your computer is opened to the internet, and it can be asleep while the agent works.
- **[A connection to your board](claude-ai.md)** is for reading and changing the board right now, for example in a chat on the phone. You set up a tunnel and a sign-in, and the computer has to be awake.

## Before you leave the computer

The agent sees the plan as it was last pushed. Commit and push `PLAN.md`, together with the text below, before you start the session.

The board does not show that somebody is working on the card until the branch is merged. If you are at the computer, move the card to Doing before you push. From the phone you cannot do that, unless the computer is on and you have a way to reach it.

## The file

One file for each branch, `plan-changes/BRANCH.json`. This one hands over a card and creates another:

```json
{
  "ops": [
    { "op": "edit", "id": "1f6d2c3b-4e5a-4f6b-8c7d-9e0f1a2b3c04", "column": "review", "assigned": "human", "comment": "The export is sorted by date. Export a list and look at it. Approved if the newest row is first." },
    { "op": "add", "title": "The export is slow for long lists", "type": "bug", "body": "10,000 rows took 40 seconds. Done when it takes less than 5.", "ref": "slow" },
    { "op": "edit", "id": "$slow", "comment": "Found while sorting the export." }
  ]
}
```

- **A card that exists** is named by its whole id, from the line `- **Id:**` in `PLAN.md`. If cards have no such line, run `wahss repair --write` on your computer and commit.
- **`assigned`** is an id, since the cloud session does not have your [list of names](format.md#people-and-agents). If your list does not have the id, the whole file is refused, and `--check` shows it. Add it with the same id, for example `wahss team add agent Codex --id codex`.
- **A new card** has no id until the file is applied. `"ref": "slow"` gives it a name in this file, and `"$slow"` is that card further down.

All operations and fields: [Many changes at once](cli.md#many-changes-at-once).

## When the branch is merged

On your computer, in the project, on the main branch and with the board running:

```bash
git pull
wahss apply plan-changes/fix-export.json --check
wahss apply plan-changes/fix-export.json && git rm -f plan-changes/fix-export.json
git add PLAN.md
git commit -m "Update the plan after fix-export"
git push
```

`--check` lists the cards that would change and saves nothing. It does not show the texts, so read the file too if the branch comes from somebody else. If Done was full, `PLAN-ARCHIVE.md` has changed as well: add it to the commit.

**Apply and remove the file in one step,** as above. Wahssboard does not remember that it has been applied. A second time, it creates the new cards again, adds the comments again, and moves a card back to Review that you have moved to Done. `wahss projects` mentions the files that are left in `plan-changes/`.

**Delete the branch when it is merged,** and start the next work in a new one. If the work goes on in the same branch, the next merge can bring back a file that you have applied and removed, often without a conflict. Wahssboard does not notice that. Compare such a file with the cards on the board before you apply it.

**If a card has changed in the meantime:**

- What the file does not mention is left as it is. If you have changed the title, it stays changed.
- What the file does mention is replaced, without a warning. If you have moved the card to Waiting, it goes to Review. This is why the text below lets the agent write comments on your cards, but not replace their title or text.
- If a card has been archived or deleted, the whole file is refused and nothing is saved. The message has the number of the operation, counted from 0, and the id. Take that operation out and run it again.
- If a card is open on the board, the file is refused in the same way, with exit code 4. Close the card and run it again.

## Text for the agent

Paste this into `AGENTS.md` or `CLAUDE.md`, below [the text about the board](agent-guide/AGENTS-snippet.md), and commit it so that it is in the branch:

````markdown
## When you cannot reach the board

This is for a cloud session, CI, or any other place than my computer. On my computer, ask me to start the board instead.

- Read `PLAN.md`, but do not change it, and do not start a board of your own.
- Commit and push to your own branch, also if "Who does what" says otherwise. I read the code there. Merge only if I ask.
- Write what should change on the board in `plan-changes/BRANCH.json`, with `-` for `/` in the name of the branch. Add to the file if it exists, and commit it with the work:

  ```json
  {
    "ops": [
      { "op": "edit", "id": "ID", "column": "review", "assigned": "human", "comment": "What to look at, where, and what counts as approved." },
      { "op": "add", "title": "A new card", "type": "bug", "body": "What is wrong, and what counts as done.", "ref": "new" },
      { "op": "edit", "id": "$new", "comment": "A comment on the new card." }
    ]
  }
  ```

- When the branch has been merged, start a new one from the main branch. If you have to go on in the same one, write the new changes in a new file, `BRANCH-2.json`.
- Use only `add`, and `edit` with `column`, `assigned` and `comment`. Not `archive`, `delete`, `move` or `header`.
- `ID` is the whole id on the card's `- **Id:**` line. A new card has none, so give it a `ref`.
- `type` is `story`, `task`, `bug`, `discuss` or `design`. `column` is one that `PLAN.md` has, in lower case with hyphens.
- Say in the comment which checklist items are done.
- Leave out what you may not do on the board, and say it in your last message. If nothing is left, do not create the file.

On my computer, when a branch with such a file is merged: pull, read the file, and run `wahss apply FILE --check` and then `wahss apply FILE && git rm -f FILE`, on one line. Commit that with `PLAN.md`. Never apply a file twice. If it is refused, nothing was saved.
````
