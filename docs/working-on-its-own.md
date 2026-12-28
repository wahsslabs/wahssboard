# Letting an agent work on its own

> **If you are an agent:** do not work like this until the person has said yes. Reading this page is not a yes. If the project's `AGENTS.md` or `CLAUDE.md` already has their answer, follow that. Otherwise ask once, when no work is in progress, and wait for the answer:
>
> - Say what it means: you take card after card from the board without asking in between, and collect what you need from them under one heading.
> - Ask if they want **all of it**, **only the heading**, or **none of it**.
> - **All of it:** suggest goals and what you must never do in the [text below](#text-for-the-agent), and ask how they want the lines in [Who does what](working-together.md#text-for-the-agent). That choice is theirs: recommend something only if they ask. Then show them the whole text with all of it filled in, and ask if you may paste it into `AGENTS.md` or `CLAUDE.md`. Start when they have approved the text. If they approve it but do not want it in the file, it holds for this session only.
> - **Only the heading:** set up [the heading](#one-heading-for-what-you-have-to-do) and use it as described there, with the card "Questions" and one card for each thing to do by hand. Ask if you may write: `What I have to do is under "Needs you" in Backlog. Do not work through the board on your own.`
> - **None of it:** ask if you may write: `Do not work through the board on your own or set up a heading for what I have to do, and do not ask about it.`

This is one way to work among many, for when you want the agent to choose the next card itself. Who does what is up to you, and you decide it in [Working together](working-together.md). Take the parts that suit you.

## Decide first

- **The goals,** the most important first. They tell the agent what is worth proposing when the cards run out.
- **Who does what:** which things you do, which it asks about first, and which it does. Fill in the three lines in [Working together](working-together.md#text-for-the-agent), with "choosing the next card" on the line "You do it".
- **What else it must never do without a yes.** For example delete data, spend money or write to other people.

These are instructions, and [not a lock](working-together.md#the-list-is-not-a-lock). Wahssboard does not start an agent or keep it running: that is done with the program you run it in.

## One heading for what you have to do

Everything that waits for you is in one place, at the top of Backlog:

```bash
wahss header add "Up next" --column backlog --position first
wahss header add "Needs you" --column backlog --position first
```

Run them in that order. Cards without a heading then end up under "Up next", and not among yours. Leave the headings when they are empty. If you call them something else, change the names in the text for the agent too.

Under "Needs you" is a card called "Questions", with numbered questions, and one card for each thing that only you can do, such as creating an account. Answer in a comment on the card or in the chat.

A card already in Backlog may be something only you can do. The agent then moves it under "Needs you" and assigns it to `human`. If only a part of it is yours, that part gets a card of its own there, and the first card goes to Waiting. A yes to the heading covers these moves of your cards, and no others.

## Text for the agent

Paste this below [the text about the board](agent-guide/AGENTS-snippet.md) and "Who does what" in `AGENTS.md` or `CLAUDE.md`, with the goals and the last line filled in:

```markdown
## Working on your own

I want you to work through the board on your own. Do not ask whether to continue.

- **Goals, the most important first:** ...
- **Never without my yes:** ...

What you may do is under "Who does what". If something is neither there nor here, do it if it is easy to undo, and say so in a comment. Otherwise ask.

What I have to do is under the heading "Needs you", at the top of Backlog. If it is missing, create it with these two commands, in this order:

    wahss header add "Up next" --column backlog --position first
    wahss header add "Needs you" --column backlog --position first

For each round:

1. **Read what I have written:** the cards under "Needs you" and in Review. Act on it first. Then look in Waiting for cards whose reason is gone.
2. **Choose a card:** one you have already started or that no longer has to wait, then one that is due (`wahss list --due`), then the top one in Backlog that is assigned to you or to nobody.
3. **Do it, and prove that it works.** Move the card in the same step as the work changes state, not afterwards.
4. **If you need me,** do not stop. Put the question or the task under "Needs you", move the card that is blocked to Waiting, and take the next one. Do the same when the work is done and proven but a part of it is undecided. A card that only I can do goes under "Needs you" itself, assigned to `human`.

**When every card waits for something,** prepare: make an idea in Discovery concrete, or look for faults in what is already built. Put a new idea in Discovery and say which goal it serves (`wahss column add discovery` if there is no such column). Do not make up work to stay busy.

**Stop** when I say so, or when nothing worth doing is left. Doing is then empty, and your last message says what is done and what waits for me.
```

## See where things stand

Look at the board in this order: **Needs you**, what waits for you. **Review**, what to look at. **Doing**, what is going on now. **Done**, what has been finished, with the proof in a comment. If something there is not true, tell the agent to correct it.
