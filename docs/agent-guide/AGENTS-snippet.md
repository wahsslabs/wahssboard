<!-- Paste this into AGENTS.md or CLAUDE.md in the project's root. -->

## Planning board

The plan for this project is `PLAN.md`, shown as a kanban board by Wahssboard. Read and write it with the `wahss` command, never by editing the file. `wahss --help` lists every command.

- **If the person has told you what to do,** do that first, and mention any unanswered comments afterwards. Otherwise start here.
- **Before you start:** `wahss list --column review`, and `wahss show ID` for each card there. Nothing else tells you that a person has written on one. An unanswered comment from a person comes before a new card. If it asks for a change, take the card back with `wahss edit ID --column doing --assigned code`, make the change, and hand the card over again with a comment on what you did. If it approves the work: `wahss move ID done`.
- **Then choose a card:** `wahss list --column doing` and `wahss list --column backlog`. Read the whole card with `wahss show ID`.
- **When you start:** `wahss move ID doing`. If the work has no card, create one with `wahss add "Title" --type story|task|bug`. Search with `wahss related "Title"` first.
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
- **Questions and status** go in a comment too. Yours are signed `code`. A comment signed `human` or `terminal` is from a person.
- **If Backlog has a heading for what the person has to do,** such as "Needs you", read its cards before you choose one. Put what you need there with `--section "Needs you" --assigned human`: one card with numbered questions, each with background, options and your recommendation, and one card for each thing to do by hand, with the steps. The blocked card says what it waits for. Clear what is answered or done at once. Give new stories another `--section`.
- **Working on your own:** if this file does not say whether the person wants that, you may ask once, when no work is in progress. How: `working-on-its-own.md` in the folder that `echo "$(npm root -g)/wahssboard/docs"` prints.
- **If you stop halfway:** move the card to `waiting` and say in a comment what it is waiting for, or back to `backlog` with a comment on what remains. To wait for a date: `wahss edit ID --column waiting --planned YYYY-MM-DD`. If the plan has no such column, run `wahss column add waiting` first. Doing shows only what is going on now.
- **Exit code 4** means that the card is locked, because the person has it open, or that the project is paused while it commits. The message says which. Continue with something else and try again last. Never use `--force`.
- **Do not** delete cards, reorder the backlog, or start a card that is assigned to `human`, `chat` or `design`.
- **Commit** `PLAN.md` together with the work it describes, and `ARCHIVE.md` when it has changed. Stage files by name, not with `git add -A`.
