# Epics, sprints, files and links

Coming from Jira, Trello or GitHub Projects? Some of what you are used to has no button here. This page shows ways to get the same thing with columns, headings, checklists and text. They are examples: use the ones you like.

| You want | One way to do it |
|---|---|
| [An epic](#an-epic) | A section heading with its cards under it |
| [A sprint](#a-sprint) | A card at the top of Doing, with a checklist |
| [Subtasks](#subtasks) | A checklist on the card |
| [A blocked card](#a-blocked-card) | The column Waiting, and a line that says why |
| [A link to another card](#a-link-to-another-card) | The title or the id of the other card, in the text |
| [Pictures and files](#pictures-and-files) | A folder in the project, and the path on the card |
| [Labels](#labels) | A word with `#` in the title or the text |
| [A backlog of hundreds of cards](#a-big-backlog) | A column of your own for what comes next, and Backlog collapsed |
| [More steps on the way to Done](#more-steps) | Columns of your own |

## An epic

A section heading holds the cards that stand under it. You can drag the whole section, or move it with a command:

```bash
wahss header add "Checkout" --column backlog
wahss add "Pay by card" --type story --column backlog --section "Checkout"
wahss move HEADING-ID doing --with-cards
```

`wahss list` shows the id of the heading. A section stands in one column. If the cards of an epic are spread over several columns, use a card with a checklist instead, as for a sprint.

## A sprint

Put a card at the top of Doing with the goal as its title, and a checklist of the cards that belong to it. Tick them off as they are finished.

```bash
wahss add "Sprint: guests can pay" --type story --column doing
wahss checklist CARD-ID "Pay by card"
wahss checklist CARD-ID "Pay by invoice"
```

The checklist is text of its own: it does not follow the other cards. Ask your agent to tick a line when it finishes that card.

## Subtasks

Small steps go in a checklist on the card. If a step needs a text, a size or somebody of its own, make it a card.

## A blocked card

Move the card to Waiting and write what it waits for. A new plan does not have that column, so add it first. If you know the day, set `Planned`, and the card counts as due when the day comes.

```bash
wahss column add "Waiting" --before doing
wahss move pay-by-invoice waiting
wahss edit pay-by-invoice --append-body "Waits for: Pay by card"
wahss edit pay-by-invoice --planned 2030-03-04
wahss search "Waits for"
```

The last line finds every card that waits for another, if you always write it the same way.

## A link to another card

Write the title or the id of the other card in the text. `wahss search` and the search on the board find it, and an agent can open the card with `wahss show`. The board does not make it a link you can click.

## Pictures and files

Put the file in a folder in the project, such as `docs/images/`, and write the path on the card: "The error: docs/images/payment-error.png". The agent can open the file, and it goes with the project in git. The board shows the path, not the picture.

Films and other big files make a git repository slow to clone, and they stay in its history. Keep them somewhere else and write the address on the card.

## Labels

Write a word with `#`, such as `#mobile`, in the title or the text, and search for it:

```bash
wahss add "Buttons are too small #mobile" --type bug
wahss search "#mobile"
```

What kind of card it is, such as a bug or a story, is the field `Type`, and the board can show one type at a time.

## A big backlog

Make a column for what comes next, and collapse Backlog with the arrow at the top of the column. The cards are still there, and still found by a search.

```bash
wahss column add "Next" --before doing
```

Tell your agent which of the two columns it takes cards from. To go through a long backlog, open it as a list with the button at the top of the column.

## More steps

A step of your own is a column of your own. This one comes between Doing and Review:

```bash
wahss column add "Test" --before review
```

The columns after Doing collapse to the right, and the ones before it to the left. Read more about [columns](format.md#columns) and [commands](cli.md).
