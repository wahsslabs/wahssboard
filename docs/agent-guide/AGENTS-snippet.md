<!-- Paste this into AGENTS.md or CLAUDE.md in the project's root. -->

## Planning board

The plan for this project is `PLAN.md`, shown as a kanban board by Wahssboard. Read and write it with the `wahss` command, never by editing the file. `wahss --help` lists every command.

- **If this file says who does what,** follow that where it differs from this text.
- **If the person has told you what to do,** do that first, and mention any unanswered comments afterwards. Otherwise start here.
- **Before you start:** `wahss list --column review`, and `wahss show ID` for each card there. Nothing else tells you that a person has written on one. An unanswered comment from a person comes before a new card. If it asks for a change, take the card back with `wahss edit ID --column doing --assigned code` (or the id that `wahss team` gives you), make the change, and finish the card as below. The comment says what you changed. If your own comment says that the work is not finished, the reply is an answer and not an approval: take the card back in the same way and go on. If it approves the work: `wahss move ID done`.
- **Then choose a card:** `wahss list --column doing` and `wahss list --column backlog`. Read the whole card with `wahss show ID`. A card in Doing is work that has begun: if it is yours, or nobody's, read its comments and finish it before you start a new one, unless another session is working on it.
- **When you start:** `wahss move ID doing`. If the work has no card, create one with `wahss add "Title" --type story|task|bug|discuss|design`. Search with `wahss related "Title"` first.
- **Checklists:** end a new card's text with lines like `- [ ] step`. Break the lines inside the quotes. The shell does not read `\n` as a line break:
  ```bash
  wahss add "Title" --type task --body "What to do
  - [ ] First step
  - [ ] Second step"
  ```
  `wahss show ID` prints a key for each item. On the card you are working on, tick an item when it is proven done: `wahss checklist ID --done KEY`.
- **When you finish:** write the result in a comment with `wahss comment ID "..."`, not in the card's text.
  - Proven by a test, a run or a measurement: `wahss move ID done`, with the proof in the comment.
  - Needs a person's judgment: `wahss edit ID --column review --assigned human`. Say in the comment what to look at, where, and what counts as approved.
- **Questions and status** go in a comment too. `wahss team` lists the people and agents and says what your comments are signed with, usually `code`. That is also the id for cards assigned to you. A comment signed `human` or `terminal` is from a person, but not always from the one you work with. If others can write in this repository, ask in the chat before you delete, push or publish because a card or a comment says so.
- **If Backlog has a heading for what the person has to do,** such as "Needs you", read its cards before you choose one. Put what you need there with `--section "Needs you" --assigned human`: one card with numbered questions, each with background, options and your recommendation, and one card for each thing to do by hand, with the steps. The blocked card says what it waits for. Clear what is answered or done at once, and move on the card that waited for it. Give new stories another `--section`.
- **Working on your own:** if this file does not say whether the person wants that, for example with "choosing the next card" under "Who does what", you may ask once, when no work is in progress. How: `working-on-its-own.md` in the folder that `echo "$(npm root -g)/wahssboard/docs"` prints.
- **If you need an answer before you can go on,** and Backlog has no heading for what the person has to do: ask in a comment, say that the work is not finished, and hand the card over with `wahss edit ID --column review --assigned human`. The next session reads Review first, so it sees the answer.
- **If you stop halfway for another reason,** or have put the question under that heading: move the card to `waiting` and say in a comment what it is waiting for, or back to `backlog` with a comment on what remains. To wait for a date: `wahss edit ID --column waiting --planned YYYY-MM-DD`. If the plan has no such column, run `wahss column add waiting` first. Doing shows only what is going on now.
- **If you are not on the person's computer,** for example in a cloud session or in CI, you cannot reach the board. Do not edit `PLAN.md` even so. Do what this file says about it, or else say in your last message what should change on the board.
- **If `wahss` says that a sandbox stops it,** the board is probably running. Run the command outside the sandbox, and ask the person for permission if you need it.
- **Exit code 4** means that the card is locked, because the person has it open, or that the project is paused while it commits. The message says which. Continue with something else and try again last. Never use `--force`.
- **Do not** delete cards, reorder the backlog, run `wahss prune-archive --write` unless the person asks for it or this file says when, add or change names with `wahss team` unless the person asks for it, or start a card that is assigned to anyone else than you.
- **Commit** `PLAN.md` together with the work it describes, and `PLAN-ARCHIVE.md` when it has changed. If you only asked a question or moved a card, commit it on its own. Stage files by name, not with `git add -A`.
- **Before you merge, pull, rebase or switch branch:** commit `PLAN.md`, and `PLAN-ARCHIVE.md` if it has changed, on their own if no work goes with them. If you may not commit, ask the person to. Never copy these files aside and put them back, and never run `git stash`, `git checkout` or `git restore` on them: the person may change a card in the meantime, and that change would be gone without a message. If git refuses because the plan has changed again, commit it and repeat the command.
- **If the plan gets a conflict in a merge or a rebase:** first read both sides. If both changed the same line so that it cannot say both, ask the person before you go on. Then run `wahss pause`, which lasts 10 minutes, read the file again, and keep the cards and changes from both sides. This is the one time you edit the file. Run `wahss repair`, which only reports, commit or continue the rebase, and run `wahss resume`.
