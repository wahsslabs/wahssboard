# Browser tests

Each file runs a part of the interface for real: the actual server, the built app and a real
browser. They cover what unit tests cannot reach, mostly faults in how two asynchronous flows share
state, and most of them check the result in the plan file on disk.

Every test starts a server of its own on a free port, against a throwaway `PLAN.md`, project list
and state folder in the temp folder, and removes them afterwards. Your own board and plans are never
touched.

## Running

```bash
npm install && npx playwright install chromium   # once
npm run build
node tools/browser-e2e/conflict.ts
```

The tests find the parts of the interface by `data-fidelity`, an attribute that names them and has no
effect on how they look or work.

Build again after every change in `src/`: the server serves `dist/`, so an old build tests old code.

`./verify.sh --full` runs `smoke.ts` and `foreign-file.ts`. The others are run by hand when the flow
they cover changes.

| Variable | |
|---|---|
| `WAHSS_E2E_WIDTH=390` | Phone width with a touch screen, in `appearance`, `checklist`, `comments`, `conflict`, `field-edits` and `field-from-file`. In `side-snap` any width, 390 by default |
| `WAHSS_SCREENSHOTS=<folder>` | Saves screenshots, in `appearance`, `checklist`, `collapse-right`, `columns`, `comments`, `field-edits`, `loading`, `loose-cards` and `markdown-cards` |
| `WAHSS_E2E_FIELDS=all` | Every field instead of title and description, in `field-from-file` |
| `WAHSS_E2E_STEPS=150` | More random steps, in `new-card-drafts` and `drop-conflict` |

## The tests

The scenarios are listed at the top of each file, with the same codes as in the output.

| File | What it shows |
|---|---|
| `smoke.ts` | The board loads, a card can be opened, saved and moved, and nothing is fetched from outside the server. |
| `foreign-file.ts` | A `PLAN.md` or `PLAN-ARCHIVE.md` written by someone else cannot run code, fetch anything or insert elements the format does not have. |
| `agent-names.ts` | The people and agents in `config.json` have their names everywhere on the board, and are changed in Settings. |
| `appearance.ts` | The contrast of grey text, the icons, and how unsaved and locked rows look. |
| `archive-409.ts` | Archiving when the file has changed, and how drafts are kept, restored and discarded. |
| `card-move.ts` | Moving a card with the menu instead of dragging, also with the keyboard only. |
| `checklist.ts` | The checklist in the card panel. Each change writes one line and does not wait for Save. |
| `collapse-right.ts` | Review and Done collapsed to the right: dropping cards on them, the stored choice, and that they can never be hidden. |
| `columns.ts` | Adding, renaming and deleting columns. |
| `comments.ts` | The comments in the card panel. |
| `concurrent-write.ts` | An agent writes to the file while a card is open with unsaved text. |
| `conflict.ts` | The same field changed on both sides, and what happens to the text, the draft and the lock. |
| `delete-heading.ts` | Deleting a heading leaves the cards under it. |
| `drop-conflict.ts` | A card or a section is dropped while others move cards: their moves stay, and the drop lands by its neighbour or gives the banner. Also with random steps in two browsers. |
| `field-edits.ts` | Text in the comment and checklist fields survives failed writes, reloads and pauses. |
| `field-from-file.ts` | A field changed in the file reaches the open panel, and a save does not overwrite it. |
| `language.ts` | The interface follows the browser's language or the choice in Settings. |
| `list-heading.ts` | Adding a heading in the list view. |
| `loading.ts` | The grey columns while a board is read: at the first load and at a slow change of project, never at a quick one, still with reduced motion, and gone when there is an error. |
| `loose-cards.ts` | A section moved over cards without a heading: the dialog that asks for one, what happens when the file changes meanwhile, and that nothing is written before the answer. |
| `markdown-cards.ts` | Cards whose text is Markdown are shown and saved line by line. |
| `new-card-drafts.ts` | Text in new cards is kept until it is saved or thrown away, also with two tabs and random steps. |
| `panel-keyboard.ts` | The card panel with a keyboard and a screen reader: Enter saves, focus goes in, stays and goes back, and every field has its label. |
| `panel-size.ts` | The card panel made large and small again: nothing that is being written is lost, and the choice is remembered. |
| `pasted-link.ts` | A pasted link keeps its address. |
| `no-id.ts` | A card without an id gets a new title: the repair is offered in the panel, and what was typed is still there. Also on a phone. |
| `paused-save.ts` | A save during a commit waits, and lands when writing is allowed again. |
| `many-tabs.ts` | Eight tabs of the board load, save, move and follow each other, and a tab that is shown again is up to date. |
| `project-change.ts` | Changing project goes from cards to cards without an empty page, and never shows or saves something old for long. |
| `project-file.ts` | The plan file goes away, comes back or cannot be read, and text in a new card survives it. |
| `project-row.ts` | One project, and very many: the tab row, the switcher and the search. |
| `queue-banner.ts` | What the board shows of writes that are queued or have failed. |
| `same-id.ts` | Two projects have a card with the same id: drafts and unsent text stay in their project. |
| `section-move.ts` | Moving a heading with its cards, with the menu and by dragging. |
| `settings.ts` | Default assignee, optional columns and theme, on this device and another. |
| `side-snap.ts` | On a touch screen the row of columns snaps and still scrolls all the way to both ends. |
| `shared-title.ts` | Two cards with the same title and no id: the change is refused, and the banner repairs them. |
| `tab-row.ts` | Pinning and unpinning projects, and the project menu. |

`rig.ts` holds what they share: the server, Playwright and the assertions.

## Writing one

- Pages are in Swedish unless you pass another `locale` to `newContext`, and most tests look for the
  Swedish texts. Take a text from `src/i18n/` rather than writing it out.
- Read the result on disk. What the page shows may be a value that is still waiting to be written.
- Wait for a condition with `until`, not for a fixed time or a number of attempts.
- Do not wait for `networkidle`. The board reads the settings again all the time.
- Use `boxOf` for a position on the screen. `boundingBox()` is null while the board redraws a card.
- Close the panel before you leave a page. An open panel holds the card's lock, and the next page
  cannot use the card.
- Click a locked card with `force: true`. It is marked `aria-disabled`, and Playwright refuses to
  click it although a person can.
- Express answers 404 for files below a folder whose name starts with a dot. In such a folder, run
  the server from a copy with `codeCopy`.
- See the test fail before you trust it: undo the change it covers, build and run it.
