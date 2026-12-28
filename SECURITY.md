# Security

## Report a vulnerability

Use GitHub's private reporting: open <https://github.com/wahsslabs/wahssboard/security> and choose **Report a vulnerability**. Please do not open a public issue about it.

Write what happens, how to repeat it and which version you have (`wahss --version`).

Wahssboard is provided as is. Reports are read, but there is no promised response time, no promise of a fix and no bounty. Only the latest version is maintained.

## What it is built to withstand

The server listens on 127.0.0.1 and has no sign-in. The computer and everyone who uses it are trusted. It defends against two things: a web page you happen to visit, and a plan somebody else has written.

- It answers only when the address in the request is `127.0.0.1`, `localhost` or a name that ends in `.ts.net`, so a page cannot reach it under a name of its own.
- Every POST must be JSON, which a page on another site cannot send.
- HTML in `PLAN.md` and `PLAN-ARCHIVE.md` is reduced to a short list of tags without attributes before the board shows it. The page also has a Content Security Policy that lets it run only its own scripts.
- `PLAN.md` and `PLAN-ARCHIVE.md` must be ordinary files in the project folder. A symbolic link, a folder or a special file with that name is not read or written, wherever it leads.

A way around any of these is a vulnerability. So is a way for a card, a plan file or an API call to write outside the project's `PLAN.md` and `PLAN-ARCHIVE.md`, or a way past the sign-in in [the remote process](docs/claude-ai.md).

## What is known and intended

- Any program or user on the same computer can read and change the boards.
- `WAHSS_HOST`, in the environment or in a `.env` file in a clone, makes the server listen on another address than 127.0.0.1. It still has no sign-in, so everyone on that network can then read and change the boards. Leave it unset, unless something else keeps the network out, such as a container whose port is published only on 127.0.0.1.
- Anyone who can reach the port over a tunnel, a proxy or a private network that you have set up can do the same. The check of the address stops browsers, not programs, which can send any name.
- The locks on open cards keep clients from overwriting each other. They are not protection against someone who wants to.
- The project folder may itself be a link, since you chose it. If you add a folder inside somebody else's repository as a project, a later `git pull` can replace that folder with a link, and Wahssboard then uses the files it leads to.
- A hard link looks like any other file, so a `PLAN.md` that is one is read and written. Git cannot store hard links, so a clone never has any.
- The names in the history and in comments say which client wrote. They are not proof of who it was.
