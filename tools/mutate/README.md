# The mutation runner

Shows that a test really guards the code it is about. The runner breaks the code in one way at a time and requires the tests to fail each time. A mutation that **survives** means that the tests pass also with the code broken.

## Run it

```bash
node tools/mutate/run.ts mutations.json
```

`-` instead of a file reads the list from stdin. Exit 0 means that every mutation was killed. Everything else is exit 1.

| Option | |
|---|---|
| `--list` | Check that every target is still in the code, without running anything |
| `--file PATH` | Only the targets in that file. Can be given several times |
| `--part K/N` | Only part K of N, see [Parts](#parts) |
| `--budget-s N` | Another time limit for the whole run than 25 minutes |
| `--long` | Run although the estimate is over the limit |
| `--keep` | Keep the copy, to look at it afterwards |

## The list

```json
{
  "mutations": [
    {
      "name": "a card is due also before its day",
      "file": "server/board-rules.ts",
      "from": "return p <= today;",
      "to": "return true;",
      "command": "node server/unit-test.ts"
    }
  ]
}
```

| Field | |
|---|---|
| `name` | What the mutation does |
| `file` | The path from the root of the repository |
| `from` | The exact text to replace |
| `to` | The new text. An empty string deletes the code |
| `count` | How many times `from` must be in the file. 1 if you leave it out. All of them are replaced |
| `command` | The tests to run for this target |

At the top of the list you can also give `command`, for targets that have none (`npm test` if you leave it out), `timeoutMs` for one run of a command (15 minutes), and `weights`, see below.

**Give each target the narrowest command that catches it.** The command is run once per mutation, so `npm test` on every target takes hours.

## What it does

1. Copies the working tree to a temporary folder, uncommitted changes included. The tree itself is never changed.
2. Checks that every target is in the copy, the right number of times.
3. Runs each command once without mutations. This baseline must pass, or a mutation would seem to be killed by a test that already fails.
4. Estimates the time of the whole run from the baselines, and stops if it is over the limit.
5. Makes one mutation at a time, runs the command and restores the file.

## The list in the repository

`guards.json` has the guards of the code that reads and writes `PLAN.md`. If you change one of those files, run its targets:

```bash
node tools/mutate/run.ts tools/mutate/guards.json --list
npm run mutate:guards -- --file server/parser.ts
```

`--list` fails when a guard has been rewritten or moved. Update the target then. It does not show that the mutations are killed; only a real run does.

For a guard of your own, write a small list outside the repository. Add the target to `guards.json` if the guard is there to stay.

## Parts

A list with `weights` is divided into parts of at most 20 minutes, and the runner refuses to run all of them at once without `--long`:

```json
"weights": { "node server/e2e-write-test.ts": 101, "node server/unit-test.ts": 4 }
```

A weight is the time of one run of that command, in seconds, rounded up. `--list` shows the parts, and `--part 3/14` runs the third of fourteen. N must be right, since a new target or weight can change how many parts there are. Every run of a part prints a hash of the list, so that you can see if two parts were run with different versions of it.

## Traps

- **The runner tests the working tree it is started from.** A git worktree does not have the uncommitted changes of another one. That is why a target that is missing stops the run instead of counting as a mutation that survived.
- **A timeout is not a kill.** Usually the mutation caused an endless loop, and no assertion was tried.
- **A crash is weaker proof than an assertion.** It can come from something else than what you wanted to try. The runner says which it was.
- **The round-trip test can pass without reading your plans.** It only warns when a registered `PLAN.md` is missing. So the runner reads how many files it read, and stops if it was not all of them. In a new clone the made-up plans in `server/test-plans/` are enough.
- **The tests run with a `HOME` of their own**, with a copy of your registry in it. If a test is about choosing one file over another, it must create both of them itself. Otherwise the wrong choice may give the same result, since the other file is not there.
