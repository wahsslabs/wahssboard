#!/usr/bin/env node
// The `wahss` command line: a thin client of the local Wahssboard server, which owns the
// format, the checks and the writing. The commands are in usage() below and in docs/cli.md.
//
// Every write takes and releases a lock on the server by itself. `wahss begin` is only for
// several changes in a row to one card that nobody else may write between.

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  parseArchiveHeadings, normalizeColumnId, localMinuteString, TOGGLABLE_COLUMNS,
  VALID_TYPES, VALID_PRIORITIES, VALID_SIZES, VALID_ASSIGNED,
} from '../server/board-rules.ts';
import { columnDef } from '../server/columns.ts';
import { LEGACY_SERVER_FIELDS, WRITE_FIELDS, POSITION_LAST, PAUSE_HOLDER_RE, FLAG_ALIASES } from '../server/write-fields.ts';
import { relatedCards } from '../server/board-hints.ts';
import { hasControl } from '../server/visible-output.ts';
import { unusedInput } from './lib/command-flags.ts';
import type { Parsed } from './lib/command-flags.ts';
import { archiveCards, searchCards, queryWords, SEARCH_MAX_HITS } from './lib/search.ts';
import type { SearchSource } from './lib/search.ts';
import { agentFromEnv, commentClient, DEFAULT_BASE_URL, neverSent, connectForbidden, AGENT_ENV, isUnknownCard, findProjectByName, matchCardRef, wholeTitleSlug, locateCwd, projectsInRepo, parseGitLink, findOpsFiles, SERVICE_LABELS, launchdRestart, serviceAdvice } from './lib/client-rules.ts';

import type { GitLink } from './lib/client-rules.ts';
import type { Card } from '../server/parser.ts';
// The server's answers are untyped (`any`). The ones that are read field by field have their
// shape here.
export type Opts = { _: string[];[flag: string]: any; };

export type Project = { name: string; path?: string; } & Record<string, any>;

export type ApiCard = Pick<Card, 'id' | 'title' | 'isHeader' | 'description'>;

export type Column = { id: string; name: string; cards: ApiCard[]; };

export type DueRow = { id: string; column: string; planned: string; title: string; };

export type BoardAnswer = { columns: Column[]; due?: DueRow[]; };

function cliVersion() {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    return JSON.parse(readFileSync(pkgPath, 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
}

const BASE_URL = process.env.WAHSS_URL || DEFAULT_BASE_URL;
const RETRY_LIMIT = 3;
// Where `wahss begin` records its lock. Tests point it elsewhere: a lock left behind in the
// real ~/.wahss would otherwise be sent with every call and change what they measure.
//
// Both values come from the same check, `!== undefined`. An empty string means "no file":
// with a truthy check it would fall back to the real one, while the warning said otherwise.
const LOCK_FILE_IS_OVERRIDDEN = process.env.WAHSS_LOCK_FILE !== undefined;
const LOCK_FILE = LOCK_FILE_IS_OVERRIDDEN
  ? (process.env.WAHSS_LOCK_FILE as string)
  : join(homedir(), '.wahss', 'active-lock.json');
// WAHSS_WAIT_TIMEOUT_MS, WAHSS_PAUSE_WAIT_MAX_MS and WAHSS_PAUSE_WAIT_MS are for tests.
// Anything but digits gives the default.
const WAIT_TIMEOUT_MS = /^\d+$/.test(process.env.WAHSS_WAIT_TIMEOUT_MS ?? '')
  ? Number(process.env.WAHSS_WAIT_TIMEOUT_MS)
  : 60_000;
const WAIT_POLL_MS = 1_000;
// With --wait a pause is waited out for as long as the server can let it live
// (PAUSE_MAX_TTL_S in server/index.ts): a commit hook can take many minutes.
const PAUSE_WAIT_MAX_MS = /^\d+$/.test(process.env.WAHSS_PAUSE_WAIT_MAX_MS ?? '')
  ? Number(process.env.WAHSS_PAUSE_WAIT_MAX_MS)
  : 1_800_000;
// Without --wait a pause is waited out too, but not for that long: a command must not hang
// silently for minutes. This is below the 120 s that Claude Code gives a command by default.
const PAUSE_DEFAULT_WAIT_MS = /^\d+$/.test(process.env.WAHSS_PAUSE_WAIT_MS ?? '')
  ? Number(process.env.WAHSS_PAUSE_WAIT_MS)
  : 90_000;

// How api() talks to the server, not what it sends. Set by main().
const runtimeFlags = {
  wait: false,
  force: false,
  noLock: false,
  json: false,
};

// The limit for --wait as a whole, from the start of the command. Per lock there would be no
// upper bound: every new lock on the card would start a new wait.
let waitDeadline: number | null = null;
// A pause has a limit of its own. With a shared one, the wait for a card that somebody has
// open would get the 30 minutes of the pause.
let pauseWaitDeadline: number | null = null;
// The message about a pause counts from here, as the limit does. Counted from the first
// answer it said "waited 0 s" when a slow start had already used up the time.
let commandStart: number = 0;

// The lock of `wahss begin`, or null. Its id goes with every write, so that the server lets
// the owner through.
function readActiveLock() {
  try {
    if (!existsSync(LOCK_FILE)) return null;
    const raw = readFileSync(LOCK_FILE, 'utf8');
    const data = JSON.parse(raw);
    if (!data?.lockId) return null;
    return data;
  } catch {
    return null;
  }
}
function writeActiveLock(data: { lockId: string; project: string; cardId: string; }) {
  // Said here and not when the module loads: `wahss projects` runs at the start of every
  // session, and a warning on every call is soon not read.
  if (LOCK_FILE_IS_OVERRIDDEN) {
    process.stderr.write(`wahss: WAHSS_LOCK_FILE is set, so the lock is recorded in ${LOCK_FILE}, not in ~/.wahss/active-lock.json.\n`);
  }
  // The caller must act on false. If `begin` said that all is well without a recorded lock,
  // the user's own next write would be stopped by it.
  try {
    mkdirSync(dirname(LOCK_FILE), { recursive: true });
    writeFileSync(LOCK_FILE, JSON.stringify(data, null, 2), 'utf8');
    return true;
  } catch (e) {
    process.stderr.write(`wahss: WARNING: the lock file ${LOCK_FILE} could not be saved: ${e.message}\n`);
    return false;
  }
}
function clearActiveLock() {
  // `end` also reads and deletes the redirected file.
  if (LOCK_FILE_IS_OVERRIDDEN) {
    process.stderr.write(`wahss: WAHSS_LOCK_FILE is set, so the lock is read from ${LOCK_FILE}, not from ~/.wahss/active-lock.json.\n`);
  }
  try { if (existsSync(LOCK_FILE)) unlinkSync(LOCK_FILE); } catch { /* noop */ }
}

// Locked has an exit code of its own, so that a script can take the card last instead of
// reading the message to see if something went wrong.
const EXIT_LOCKED = 4;

function die(msg: string, exitCode: number = 1): never {
  process.stderr.write(`wahss: ${msg}\n`);
  process.exit(exitCode);
}

// What the server refused. The HTTP status means nothing to a person, so only --json has it.
function refused(status: number, error: string | undefined, statusText: string): string {
  if (!error) return `the server answered ${status} (${statusText})`;
  return runtimeFlags.json ? `${status} ${error}` : error;
}

// Who has a card. The board's lock is `ui-` and the id of a tab, which says nothing.
function lockHolder(lock: any, what = 'the card'): string {
  if (String(lock.locker || '').startsWith('ui-')) return `${what} is locked, because it is open on the board`;
  return `${what} is locked by ${lock.locker || 'someone'}${lock.reason ? ` (${lock.reason})` : ''}`;
}

// How to start the server. Where launchd runs it, `wahss start` would take its port.
function startAdvice(): string {
  return serviceAdvice(homedir(), existsSync) ?? 'Start it with: wahss start. If it runs as a service, restart the service instead.';
}
const errorReason = (e: any): string => e.cause?.code || e.code || e.cause?.message || e.message;
// What to do when the server did not answer. In some sandboxes the error is the same as when the
// server is down, so an agent hears about both.
function noAnswerAdvice(e: any): string {
  if (!connectForbidden(e)) {
    return sentence(startAdvice()) + (AGENT_ENV.some(name => process.env[name])
      ? ' But if this command ran in a sandbox without network access, the server may be running all the same. Then run wahss outside the sandbox first' : '');
  }
  return 'The command seems to run in a sandbox without network access, and the server may be running all the same. Run wahss outside the sandbox, and ask the person for permission if you need it. Do not edit PLAN.md instead';
}
// The server's errors may or may not end with a full stop.
const sentence = (text: string) => text.replace(/[.\s]*$/, '.');

// An error that nobody caught becomes a `wahss: …` line and exit 1. A stack trace is easily
// lost in `wahss … | head`, where the exit code is the one of `head`.
//
// An error on stdout is something else: the reader had enough and closed the pipe, and that is
// exit 0. It is not always EPIPE. On macOS the pipes of a child process are sockets, which can
// give ECONNRESET or ENOTCONN, and a write after that gives ERR_STREAM_DESTROYED.
function isEpipe(e: any) {
  return e && (e.code === 'EPIPE' || (e.message && e.message.includes('EPIPE')));
}
// Only for stdout. Anywhere else ECONNRESET is a real network error that must be shown.
function isBenignStdoutError(e: any) {
  return isEpipe(e)
    || (e && (e.code === 'ECONNRESET' || e.code === 'ENOTCONN' || e.code === 'ERR_STREAM_DESTROYED'));
}
process.stdout.on('error', (e) => {
  if (isBenignStdoutError(e)) process.exit(0);
  die(`stdout failed: ${e.message}`);
});
process.on('uncaughtException', (e) => {
  if (isEpipe(e)) process.exit(0);
  die(e && e.message ? e.message : String(e));
});
process.on('unhandledRejection', (e: any) => {
  if (isEpipe(e)) process.exit(0);
  die(e && e.message ? e.message : String(e));
});

function usage(exitCode = 1): never {
  process.stderr.write(`Usage:
  wahss start                       # start the server and the board in this terminal (PORT=5005 wahss start for another port)
  wahss mcp                         # MCP server over stdio, started by an MCP client
  wahss add "Title" [--column COLUMN] [--type ${TYPE_DOMAIN}] [--value ${VALUE_DOMAIN}] [--size ${SIZE_DOMAIN}] [--planned YYYY-MM-DD] [--assigned ${ASSIGNED_DOMAIN}] [--body "..." | --body-file PATH|-] [--position first|last|N] [--section "Heading"]
                    # without --column: bugs and tasks go to the top of Backlog, everything else to the end of it
                    # --assigned also takes people and agents that you have added: wahss team lists them
                    # afterwards it lists related open cards on stderr. --no-related turns that off
  wahss related "Title" [--body "..."]
                    # open cards that resemble the title, one per line: id<TAB>column<TAB>title.
                    # Prints nothing if there are none
  wahss move CARD-ID COLUMN [--position first|last|N] [--section "Heading"] [--with-cards]
                    # a column is its name ("Ready for deploy") or its id (ready-for-deploy). wahss list shows them.
                    # The built-in ones are discovery, backlog, doing, review, done, waiting and later
                    # without --position and --section: the top of Doing, Review and Done; in other columns
                    #   before the first section heading, or last if there is none
                    # a section heading moves alone, and its cards stay. --with-cards takes them along
  wahss edit CARD-ID [--title "..."] [--body "..."] [--prepend-body "..."] [--append-body "..."] [--markdown "..." --markdown-key KEY] [--type ...] [--value ...] [--size ...] [--planned ...] [--assigned ...] [--column ...] [--position ...] [--section "Heading"] [--with-cards]
                    # --assigned takes an id or a name. wahss team lists them
                    # --prepend-body and --append-body add to the text. --body replaces all of it
                    # --body-file, --prepend-body-file, --append-body-file PATH|-: the text from a file or
                    #   stdin, so that the shell does not change it
                    # --markdown, --markdown-file PATH|-: the whole text of a card that wahss show marks as
                    #   Markdown, as it should stand in PLAN.md. Only the lines that differ are written.
                    #   --markdown-key KEY is needed with it: wahss show prints the key of the text
  wahss comment CARD-ID "text"
                    # add a comment to the card, newest first. It works while the card is open in the
                    #   board, and the server sets the author and the time.
                    # --file PATH|-: read the text from a file or stdin, past the shell
                    # --edit KEY "new text" / --delete KEY: change or remove one comment. The key is
                    #   shown by wahss show and changes when the comment does
                    # the author is terminal when a person writes in a terminal, else code
  wahss checklist CARD-ID "step"
                    # add an item last in the checklist of the card. This and ticking work while the card
                    #   is open on the board. Several at once: end the text of the card with lines "- [ ] step"
                    # --done KEY / --undone KEY: tick an item, or take the tick away. wahss show prints the
                    #   keys. A key stays the same when the item is ticked
                    # --edit KEY "new text" / --delete KEY: change or remove one item
  wahss archive CARD-ID             # move the card to PLAN-ARCHIVE.md
  wahss delete CARD-ID              # remove the card for good, without a copy
  wahss apply FILE.json|- [--check]
                    # many changes in one write: all of them or none
                    #   { "ops": [ { "op": "add|edit|move|archive|delete|header", ... } ] }
                    #   or just the list: [ { "op": ... } ]
                    # --check: run the same checks against the file as it is now, and save nothing
                    # it takes only ${APPLY_FLAGS.map(f => `--${f}`).join(', ')} and the lock options
                    # the fields have the names of the options: title, body, prependBody, column, section, ...
                    # "position" is "first" or "last". "index" is a number, where 1 is the top
                    # "ref": "name" on an add or a header lets later operations use "id": "$name"
                    # prints one line per operation: number<TAB>op<TAB>id<TAB>title
  wahss list [--column COLUMN] [--json] [--archive] [--due]
                    # --column with a name that is neither a built-in column nor in the file: exit 1 (with --due: a message on stderr, exit 0)
                    # --due: cards whose Planned date is today or earlier, in every column but Done
                    # --archive: the titles in PLAN-ARCHIVE.md
                    # section headings are marked with ---
  wahss search "words" [--all-projects] [--archive] [--json]
                    # cards that contain all the words, in the title, the text or a comment. Parts of
                    #   words count; upper and lower case and accents do not matter. At most ${SEARCH_MAX_HITS} are shown
                    # one line per card: project<TAB>column<TAB>id<TAB>title
                    # a project that cannot be read is named on stderr, and the search goes on
  wahss show CARD-ID [--json]       # one card: fields, lock, warnings, text and comments
  wahss history [--since YYYY-MM-DD] [--json]
                    # cards that were archived or deleted, newest first: when and by whom
  wahss projects                    # the projects, with the number of cards in each column and how many are due
  wahss header add "Title" --column COLUMN [--position first|last|N]
                    # a section heading. Rename, move and delete it with edit --title, move and delete.
                    # The cards below it, down to the next heading, end up under it, and the answer says so.
                    # Without --position it goes last
  wahss init [--name NAME]          # register the current folder as a project; creates PLAN.md if it is missing
                    # The name defaults to the folder name. An existing PLAN.md is never changed.
                    # --project NAME: only create the missing PLAN.md of a project that is already registered
  wahss doc-title "Name – Plan" [--archive]
                    # change the first line of PLAN.md, the # heading, or of PLAN-ARCHIVE.md with --archive
  wahss pause [--ttl SECONDS]       # write nothing to the project while it commits; for a commit hook
                    # every registered project whose PLAN.md is in the repository is paused, one line each
                    # --ttl should cover the longest run of the hook (600 if you leave it out, at most 1800)
  wahss resume [--all]              # release the pause of this commit (--all: every pause)
                    # if the server does not answer, both exit with 0, so that a commit is never stopped
  wahss repair [--write] [--json]
                    # find cards and section headings whose id is missing, empty, incomplete or used
                    #   twice, and Swedish field names from older versions. Nothing is saved without --write
                    # it also reports what you have to correct yourself
  wahss prune-archive [--write] [--json]
                    # show the months in PLAN-ARCHIVE.md before the present one and the three before it.
                    #   --write removes them, and only when the file is committed as it is, so that they
                    #   can be found in git. It does not commit. Other ## sections stay
  wahss column add NAME [--before COLUMN]
                    # adds the heading "## NAME" to PLAN.md. A built-in name (Discovery, Waiting, Later, …)
                    # that the file lacks goes to its standard place; a name of your own goes
                    # just before Done, or before the column given with --before. Never after Done
  wahss column rename COLUMN "New name"
                    # only columns of your own. The id follows the name, so it changes too
  wahss column delete COLUMN
                    # a column of your own, or Discovery, Waiting or Later – and only when it has no
                    # cards and no text under its heading
  wahss team [--json]               # who can take a card: id, person or agent, name, and the number of cards
                    # outside Done. The same in every project, so there is no --project.
                    # --assigned takes the id or the name
  wahss team add person|agent "Name" [--id ID]
                    # saved on the computer that runs the board. PLAN.md only has the id.
                    # The id is made from the name and never changes. --id chooses another
  wahss team rename WHO "New name"  # WHO is the id or the name. human and code can be named too
  wahss team delete WHO [--give-to WHO]
                    # refused while somebody has cards outside Done in any project. --give-to gives
                    # them to somebody else first, in every project, and does not wait for a lock or
                    # a commit, also with --wait. For human and code it only removes the name
  wahss begin CARD-ID [--reason "..."] [--ttl SECONDS]
                    # lock a card for several changes in a row, 30 seconds if you leave out --ttl.
                    # The lock is not renewed. Always run wahss end
  wahss end                         # release that lock

  wahss --version

The project is the one whose folder you are in. --project NAME chooses another.
The server is ${BASE_URL}. WAHSS_URL changes it.

Places:
  --position first|last|N   1 is the top, and section headings count. A section moved with --with-cards
                            never lands inside another section: it goes to the closest place above. A
                            heading that has cards may not take over others: the move is refused
  --section "Heading"       last under that heading. Not together with --position

Values:
  An option must have a value: --size with nothing after it is an error. --size "" clears the field.
  An option that the command does not have is an error too, and so is a word too many. Nothing is saved.
  A title, a comment or a step that starts with a hyphen goes after --:
                              wahss add --column backlog -- "--verbose does nothing"
  An option's value that starts with a hyphen goes after =:
                              wahss edit CARD-ID --title="--verbose does nothing"

When a card is locked by someone else:
  --wait        wait up to 60 s for the lock, and for a commit up to 1800 s
  --force       write past a lock that has been abandoned. Refused if the lock was renewed in the last 90 s
  --no-lock     ignore a lock of your own that you have left behind

While the project commits, every command waits up to 90 s before it gives up with exit code 4.

Exit codes:
  0   done
  1   not done: a wrong id or value, a conflict, or the server is not running
  4   the card is locked, or the project is paused for a commit. Try again later
`);
  process.exit(exitCode);
}

// The options without a value. parseArgs must know them, or `wahss --force delete ID` would
// take the command as the value of --force.
const BOOLEAN_FLAGS = new Set([
  'wait', 'force', 'no-lock', 'json', 'archive', 'version', 'help', 'h', 'due',
  'with-cards', 'med-kort', 'all', 'no-related', 'write', 'check', 'all-projects',
]);

// `--name value`, `--name=value` or `--name`. Everything after a lone `--` is an argument: a
// title that starts with a hyphen could not be written otherwise.
//
// sawEndOfFlags is for the message about a missing title: it was forgotten, or read as an
// option. Kept outside opts, so that it can never end up in a request.
let sawEndOfFlags = false;
// What unusedInput needs for its advice. Of an option given twice with different values only the last
// one would be used. --project may be there twice, since a shell alias can set one that is then
// changed.
let parsed: Parsed = { repeated: [], afterValueless: {}, afterSwitch: {} };

function parseArgs(argv: string[]): Opts {
  const opts: Opts = { _: [] };
  sawEndOfFlags = false;
  parsed = { repeated: [], afterValueless: {}, afterSwitch: {} };
  // The option just before that has no value: one that needs it, or one that takes none.
  let valueless: string | null = null;
  let bareSwitch: string | null = null;
  const values = new Map<string, string | true>();
  const set = (name: string, value: string | true) => {
    const flag = canonicalFlag(name);
    if (flag !== 'project' && values.has(flag) && values.get(flag) !== value) parsed.repeated.push(flag);
    values.set(flag, value);
    opts[name] = value;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      sawEndOfFlags = true;
      opts._.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (valueless !== null) parsed.afterValueless[canonicalFlag(eq >= 0 ? a.slice(2, eq) : a.slice(2))] = { option: valueless, raw: a };
      valueless = bareSwitch = null;
      if (eq >= 0) {
        set(a.slice(2, eq), a.slice(eq + 1));
      } else {
        const name = a.slice(2);
        const next = argv[i + 1];
        if (BOOLEAN_FLAGS.has(name) || next === undefined || next.startsWith('--')) {
          set(name, true);
          if (BOOLEAN_FLAGS.has(name)) bareSwitch = a;
          else valueless = canonicalFlag(name);
        } else {
          set(name, next);
          i++;
        }
      }
    } else {
      if (bareSwitch !== null) parsed.afterSwitch[opts._.length] = bareSwitch;
      bareSwitch = null;
      opts._.push(a);
    }
  }
  return opts;
}

// The values in usage() come from the lists the server checks against. Sizes are shown in
// upper case, as on the board; the check does not care about case.
const TYPE_DOMAIN = VALID_TYPES.join('|');
const VALUE_DOMAIN = VALID_PRIORITIES.join('|');
const SIZE_DOMAIN = VALID_SIZES.map(s => s.toUpperCase()).join('|');
const ASSIGNED_DOMAIN = VALID_ASSIGNED.join('|');

// `--title --size M` gives title the value true. An option that has lost its value must stop
// the command: sent on, or read as "clear the field", it would erase data without a word.
// Only "" clears a field.
function requireStringFlag(opts: Opts, name: string): string | undefined {
  const v = opts[name];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') {
    die(`--${name} needs a value. Check that the next option did not take its place.`);
  }
  return v;
}

// The text from a file or stdin, past the shell, which interprets backticks, `$(…)` and
// quotes. These are options of their own, since `--body -` already means the text "-". The
// same field in both forms is an error, and so are two options that read stdin: the second
// would get nothing.
const BODY_FILE_FLAGS = [
  ['body-file', 'body', 'description'],
  ['append-body-file', 'append-body', 'appendBody'],
  ['prepend-body-file', 'prepend-body', 'prependBody'],
  ['markdown-file', 'markdown', 'markdown'],
  // `wahss comment` takes its text as an argument, and checks that itself.
  ['file', '', 'comment'],
];
function readBodyFiles(opts: Opts, allowed: string[]) {
  const out: Record<string, string> = {};
  const fromStdin = [];
  for (const [fileFlag, textFlag, field] of BODY_FILE_FLAGS) {
    if (!allowed.includes(fileFlag)) continue;
    const source = requireStringFlag(opts, fileFlag);
    if (source === undefined) continue;
    if (opts[textFlag] !== undefined) {
      die(`use either --${textFlag} or --${fileFlag}, not both.`);
    }
    if (source === '') die(`--${fileFlag} needs a path, or - for stdin.`);
    if (source === '-') fromStdin.push(fileFlag);
    let text;
    try {
      text = readFileSync(source === '-' ? 0 : source, 'utf8');
    } catch (e) {
      die(`${source === '-' ? 'stdin' : source} (--${fileFlag}) could not be read: ${e.code || e.message}`);
    }
    out[field] = text;
  }
  if (fromStdin.length > 1) {
    die(`only one option can read stdin (got ${fromStdin.map(f => `--${f} -`).join(' and ')}).`);
  }
  return out;
}

// The same for numbers. A --ttl that was dropped would give a lock of 30 s with exit 0 to
// somebody who asked for an hour.
function requireIntFlag(opts: Opts, name: string, { min = 1 }: { min?: number; } = {}): number | undefined {
  const v = opts[name];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') {
    die(`--${name} needs a value. Check that the next option did not take its place.`);
  }
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) {
    die(`--${name} must be a whole number, ${min} or more (got '${v}').`);
  }
  return n;
}

// An invalid --position stops the command. If it were dropped, the card would go to the
// default place with exit 0. That place differs between columns, so there is also first and last.
function requirePositionIndex(raw: any): number {
  // Number(true) is 1, so --position without a value would mean the top.
  if (typeof raw === 'boolean') {
    die('--position needs a value: first, last or a number, where 1 is the top. Check that the next option did not take its place.');
  }
  if (typeof raw === 'string') {
    const word = raw.trim().toLowerCase();
    if (word === 'first' || word === 'först') return 0;
    if (word === 'last' || word === 'sist') return POSITION_LAST;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    die(`--position "${raw}" is not valid: use first, last or a number, where 1 is the top.`);
  }
  return n - 1;
}

// The server looks up the heading, and lists the ones there are if it finds none.
function requireSection(opts: Opts) {
  if (opts.section === undefined) return undefined;
  if (typeof opts.section !== 'string' || opts.section.trim() === '') {
    die('--section needs the title of a section heading, for example --section "Next release".');
  }
  return opts.section;
}

// The archive is Markdown and not JSON. Without one the text is empty. `file` is its name; a server
// that does not say it knows only the old one.
async function getArchive(project: string): Promise<{ text: string; file: string; }> {
  const [method, path] = ['GET', `/api/archive/${encodeURIComponent(project)}`];
  let res;
  try {
    res = await fetch(`${BASE_URL}${path}`, { method, headers: { 'X-Wahss-Client': 'cli' }, redirect: 'error' });
  } catch (e) {
    if (isRedirect(e)) die(otherProgram(), 1);
    die(
      `the server at ${BASE_URL} did not answer (${errorReason(e)}). ${noAnswerAdvice(e)}`,
      1,
    );
  }
  const file = res.headers.get('x-wahss-archive') ?? 'ARCHIVE.md';
  if (res.status === 404) return { text: '', file };
  if (!res.ok) die(refused(res.status, (await res.json().catch(() => null))?.error, res.statusText));
  if (/html/.test(res.headers.get('content-type') ?? '')) die(otherProgram(), 1);
  return { text: await res.text(), file };
}

// Where a card can be that was removed from the archive (`wahss prune-archive`). git finds only
// what is in the file, letter for letter. `text` is null when it is not: several words that can be
// in any order, or a title in lower case with hyphens.
const inGitAdvice = (text: string | null) => (text === null
  ? 'An older card can be in git. Search the archive for its id, or for words in quotation marks exactly as they are in the card, and wahss shows the git command that finds it.'
  : `An older card can be in git. This finds exactly this text, and upper and lower case matter. In the folder of the project: git log --oneline -S '${text.replaceAll("'", `'\\''`)}' -- PLAN-ARCHIVE.md ARCHIVE.md`);
// An id has a colon or is a UUID, or the beginning of one.
const isSlug = (raw: string) => raw.includes('-') && raw === wholeTitleSlug(raw) && !/^[0-9a-f]{8}-[0-9a-f-]*$/.test(raw);

// The name of an option has no spaces and does not start with a hyphen. Such a key is a title
// that was read as an option. The form is checked and not a list of options, which would stop
// valid commands when somebody forgot to add a new one. `--Title` without a space gets
// through, and requireTitle catches it.
function rejectMisparsedPositionals(opts: Opts) {
  for (const k of Object.keys(opts)) {
    if (k === '_') continue;
    if (k === '' || k.startsWith('-') || /\s/.test(k)) {
      const before = parsed.afterValueless[k];
      if (before) die(`"--${k}" was read as an option and not as the value of --${before.option}. Write --${before.option}="${before.raw}". Nothing was saved.`);
      const cmd = opts._[0];
      if (cmd === 'comment' || cmd === 'checklist') die(`"--${k}" was read as an option. A text that starts with a hyphen goes after --: wahss ${cmd} CARD-ID -- "--${k}". Nothing was saved.`);
      die(
        `"--${k}" is not an option. It looks like a title that starts with a hyphen.\n`
        + `  Put such a title after --:\n`
        + `      wahss add --column backlog -- "--${k}"\n`
        + `  (A section heading is written without "--- ". That is only how wahss list marks it.)\n`
        + `  An option's value that starts with a hyphen goes after =: --title="--${k}"`,
      );
    }
  }
}

// Says why the title is missing: forgotten, or read as an option. The callers have already
// made sure that it is a string.
function requireTitle(title: string | undefined, command: string): string {
  if (title) return title;
  const advice = sawEndOfFlags
    ? '  (There was nothing after --.)'
    : '  A title that starts with a hyphen goes after --:\n'
      + `      wahss ${command}${command === 'add' || command === 'header add' ? ' --column backlog' : ''} -- "--verbose does nothing"`;
  die(`wahss ${command} needs a title.\n${advice}`);
}

// NFC: a terminal can send `å` and `ä` as two characters.
const canonicalFlag = (name: string) => FLAG_ALIASES[name.normalize('NFC').toLowerCase()] || name;

function normaliseFlags(opts: Opts): Opts {
  const out: Opts = { _: opts._ };
  for (const [k, v] of Object.entries(opts)) {
    if (k === '_') continue;
    const canonical = canonicalFlag(k);
    out[canonical] = v;
  }
  return out;
}

// Polls until the lock is gone (true) or the time is out (false). An answer that makes no
// sense counts as still locked.
async function waitForLockRelease(projectName: string, conflictLockId: string): Promise<boolean> {
  // Never past the limit for the whole command.
  const perCallDeadline = Date.now() + WAIT_TIMEOUT_MS;
  const deadline = waitDeadline !== null ? Math.min(perCallDeadline, waitDeadline) : perCallDeadline;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, WAIT_POLL_MS));
    let res;
    try {
      res = await fetch(`${BASE_URL}/api/locks/${encodeURIComponent(projectName)}`, { redirect: 'error' });
    } catch {
      // The server may be restarting.
      continue;
    }
    if (!res.ok) continue;
    let data = null;
    try { data = await res.json(); } catch { continue; }
    const locks: { lockId?: string; }[] = Array.isArray(data?.locks) ? data.locks : [];
    const stillHeld = locks.some(l => l.lockId === conflictLockId);
    if (!stillHeld) return true;
  }
  return false;
}

// What the server did besides the change. A card that Done had no room for moves to
// the archive, and without a word about it the card looks lost. On stderr, since scripts read
// stdout.
function reportArchived(data: any) {
  // First, since the notices below say what has happened, and here nothing has.
  if (data?.check === true) process.stderr.write('wahss: this was a check, nothing was saved\n');
  const would = data?.check === true && Array.isArray(data?.wouldArchive) ? data.wouldArchive : [];
  for (const c of would) {
    process.stderr.write(`wahss: a real run would archive "${c.title}", because Done is full (id ${c.id})\n`);
  }
  const archived = Array.isArray(data?.archived) ? data.archived : [];
  for (const c of archived) {
    process.stderr.write(
      `wahss: archived "${c.title}", because Done was full (id ${c.id})\n`,
    );
  }
  // Every notice is printed, also kinds that `wahss` does not know.
  const notices = Array.isArray(data?.notices) ? data.notices : [];
  for (const n of notices) process.stderr.write(`wahss: ${n}\n`);
}

// ── Hints after a write ────────────────────────────────────────────────────
//
// A hint never changes the outcome of the write it follows. If the exit code were 1 after a
// card was created, the caller would try again and make a duplicate. So hints do not use
// api(), which stops the command on an error, and each one runs in a try.

function hint(fn: () => void) {
  try { fn(); } catch { /* only a hint */ }
}

function formatRelated(hits: { id: string; column: string; title: string; }[]) {
  return hits.map(h => `  ${h.id}\t${h.column}\t${h.title}\n`).join('');
}

function writeRelatedHint(columns: any[] | null | undefined, newId: string) {
  hint(() => {
    if (!Array.isArray(columns) || !newId) return;
    const card = columns.flatMap(c => c.cards || []).find(c => c.id === newId);
    if (!card) return;
    const hits = relatedCards(columns, card);
    if (hits.length === 0) return;
    process.stderr.write(
      `wahss: related open cards. If the new one belongs on one of them, say it there with ` +
      `wahss comment ID "…" and remove the new one with wahss delete ${newId}:\n` +
      formatRelated(hits),
    );
  });
}

// Headings that this change emptied. The server works it out, since only it has the file from
// before the change. An older server does not send the field.
function writeEmptiedSectionsHint(data: any) {
  hint(() => {
    const list = data?.emptiedSections;
    if (!Array.isArray(list)) return;
    for (const h of list) {
      if (!h || typeof h.id !== 'string' || typeof h.title !== 'string') continue;
      process.stderr.write(
        `wahss: the section heading "${h.title}" in ${h.column} has no cards left after this change. ` +
        `Remove it with wahss delete ${h.id}, or leave it (it is not mentioned again)\n`,
      );
    }
  });
}

// Ready to paste into a shell. Quoted only when needed.
function shellPath(p: string) {
  return /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}

function isRegularFile(p: string) {
  return statSync(p).isFile();
}

const isEmptyFile = (p: string) => { try { return statSync(p).size === 0; } catch { return false; } };
const isDirectory = (p: string) => { try { return statSync(p).isDirectory(); } catch { return false; } };

// Which project does a folder belong to? The rule is locateCwd in lib/client-rules.ts, for
// every command. Real paths are compared: getcwd and git give those (/private/var on macOS),
// but the registry can hold a link. `.native` also gives the case that the disk has: the
// registry keeps the old one when a folder is renamed from `app` to `App`.
const realPath = (p: string) => { try { return realpathSync.native(p); } catch { return p; } };
function gitLink(dir: string): GitLink {
  try {
    const link = parseGitLink(readFileSync(join(dir, '.git'), 'utf8'), dir, gitDir => existsSync(join(gitDir, 'commondir')));
    return link.main ? { main: realPath(link.main) } : link;
  } catch (e) { return { problem: e.message }; }
}
function resolved<P extends { path?: string; }>(projects: P[]) {
  return projects.flatMap(p => (p.path ? [{ path: join(realPath(dirname(p.path)), 'PLAN.md'), p }] : []));
}
function locate<P extends { path?: string; }>(projects: P[]) {
  const { project, outer, ...rest } = locateCwd(resolved(projects), realPath(process.cwd()), existsSync, isDirectory, gitLink);
  return { ...rest, project: project?.p, outer: outer?.p };
}

// Ops files that were left behind. A folder with that name does not count.
function opsFilesFor(projects: { path?: string; }[]) {
  const { roots } = locate(projects);
  return findOpsFiles(roots, p => { try { return isRegularFile(p); } catch { return false; } },
    folder => { try { return readdirSync(folder); } catch { return []; } });
}

// Another program on the port. The server always answers with JSON, except for its archive and for
// an error that Express itself reports.
const otherProgram = () => `something other than Wahssboard answers at ${BASE_URL}. `
  + 'If Wahssboard runs on another port, set WAHSS_URL, for example WAHSS_URL=http://127.0.0.1:5005';
const isRedirect = (e: any) => e.cause?.message === 'unexpected redirect';

/** `notJson`: the whole answer arrived, and it is not JSON. */
async function readAnswer(res: Response): Promise<{ data: any; notJson: boolean; failed: boolean; }> {
  try { return { data: await res.json(), notJson: false, failed: false }; } catch (e) {
    return { data: null, notJson: e instanceof SyntaxError, failed: true };
  }
}

/** Is this an answer that Wahssboard never gives to GET /api/projects? */
const notProjectList = (res: Response, { data, notJson, failed }: { data: any; notJson: boolean; failed: boolean; }) =>
  res.status === 404 || (notJson && res.status < 500) || (res.ok && !failed && !Array.isArray(data?.projects));

function dieUnknownOutcome(why: string): never {
  die(
    `unknown outcome: ${why}. ` +
    `The change MAY have been saved. Check with wahss show or wahss list before you try again, ` +
    `and do not edit PLAN.md by hand.`,
    1,
  );
}

async function api(method: string, path: string, body?: Record<string, any>, { allowUnknownCard = false, client = 'cli' }: { allowUnknownCard?: boolean; client?: 'cli' | 'terminal'; } = {}): Promise<any> {
  let lastErr = null;
  // Without this header the server would record the change as made by the user on the board.
  const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Wahss-Client': client };
  const agent = agentFromEnv(process.env);
  if (agent) headers['X-Wahss-Agent'] = agent;
  if (!runtimeFlags.noLock) {
    const active = readActiveLock();
    if (active?.lockId) headers['X-Wahss-Lock-Id'] = active.lockId;
  }
  if (runtimeFlags.force) headers['X-Wahss-Force'] = '1';
  // Says that somebody is really waiting, and the board then asks the user to save and close
  // the card. The server cannot tell by itself: after a refused --force most callers give up.
  // Not sent when the time to wait is used up.
  if (runtimeFlags.wait && waitDeadline !== null && Date.now() < waitDeadline) {
    headers['X-Wahss-Wait'] = '1';
  }
  // After a network error or 5xx a call is made again only if doing it twice is harmless. A
  // POST that did reach the server would make a second card, and added text or a comment would
  // be there twice. A changed or deleted comment, a whole text and a checklist item would get
  // 409, since the key no longer fits, though the change went through. That goes for a new text
  // with checklist items too. Ticking an item is harmless: the call says what the box should be.
  // After a 409 nothing was written, so that can always be tried again. Not when some of the cards of
  // somebody were given away (`moved`, from `wahss team delete --give-to`): a new try would only answer
  // with what was moved then, or that nobody has the name.
  const adds = method === 'PATCH' && body
    && (typeof body.appendBody === 'string' || typeof body.prependBody === 'string'
      || typeof body.comment === 'string' || typeof body.deleteComment === 'string'
      || typeof body.item === 'string' || typeof body.deleteItem === 'string' || typeof body.markdown === 'string'
      || (typeof body.description === 'string' && /\[[ xX]\]/.test(body.description)));
  const idempotent = method === 'GET' || (method === 'DELETE' && body?.giveTo === undefined) || (method === 'PATCH' && !adds);
  // Once an attempt has reached the server, "nothing was saved" is no longer known to be true,
  // even if the last attempt was refused.
  let reachedServer = false;
  // Said after the write, so that a delay is never unexplained.
  let waitedMs = 0;
  let pausedProject = null;
  for (let attempt = 0; attempt < RETRY_LIMIT; attempt++) {
    // Not X-Wahss-Wait: that one tells the board that somebody waits for a card. This is only
    // for the server's log. Set for each attempt, since the limit may have passed.
    if (pauseWaitDeadline !== null && Date.now() < pauseWaitDeadline) headers['X-Wahss-Pause-Wait'] = '1';
    else delete headers['X-Wahss-Pause-Wait'];
    let res;
    try {
      res = await fetch(`${BASE_URL}${path}`, {
        method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        // The server never redirects. Another program on the port could send the card on.
        redirect: 'error',
      });
    } catch (e) {
      if (method === 'GET' && isRedirect(e)) die(otherProgram(), 1);
      if (!neverSent(e)) reachedServer = true;
      if (idempotent && attempt < RETRY_LIMIT - 1) {
        await new Promise(r => setTimeout(r, 200 * (attempt + 1)));
        continue;
      }
      // If the connection broke after the call was sent, the change may have been saved.
      // Called "not saved", it would be made again, and there would be two cards.
      const reason = errorReason(e);
      const attempts = attempt + 1;
      if (reason === 'bad port') die(`web browsers and wahss refuse the port in ${BASE_URL}. Choose another one, for example 5005: PORT=5005 wahss start, and WAHSS_URL=http://127.0.0.1:5005`, 1);
      if (!reachedServer || method === 'GET') {
        die(
          `the server at ${BASE_URL} did not answer (${reason}) after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}` +
          `${method === 'GET' ? '' : ', and nothing was saved'}. ${noAnswerAdvice(e)}`,
          1,
        );
      }
      dieUnknownOutcome(`the connection to ${BASE_URL} broke before the server answered (${reason}) after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}`);
    }
    const answer = await readAnswer(res);
    const { data } = answer;
    if (path === '/api/projects' && method === 'GET' && notProjectList(res, answer)) die(otherProgram(), 1);
    if (res.ok && answer.failed) {
      if (method !== 'GET') dieUnknownOutcome(`the answer from ${BASE_URL} could not be read`);
      die(answer.notJson ? otherProgram() : `the answer from ${BASE_URL} was cut off. Try again`, 1);
    }
    if (res.ok) {
      if (waitedMs > 0) {
        process.stderr.write(`wahss: waited ${Math.max(1, Math.round(waitedMs / 1000))} s for a commit in ${pausedProject}\n`);
      }
      reportArchived(data);
      return data;
    }
    // callWithCardId gets to try the title first. Only for a card: an unknown project stops here.
    if (allowUnknownCard && isUnknownCard(res.status, data)) {
      return { __unknownCard: true, error: data.error };
    }
    if (res.status >= 500) reachedServer = true;
    if (res.status >= 500 && idempotent && attempt < RETRY_LIMIT - 1) {
      lastErr = data?.error || `${res.status} ${res.statusText}`;
      await new Promise(r => setTimeout(r, 200 * (attempt + 1)));
      continue;
    }
    // Another write came between, and nothing was saved.
    if (res.status === 409 && data?.moved === undefined && attempt < RETRY_LIMIT - 1) {
      lastErr = data?.error || 'the file has changed';
      await new Promise(r => setTimeout(r, 200 * (attempt + 1)));
      continue;
    }
    // 423 with `pause`: the project is committing. Waited out until pauseWaitDeadline, also
    // without --wait. Without `pause` the card is locked, and that needs --wait.
    if (res.status === 423 && data?.pause) {
      const pr = data.pause;
      if (pauseWaitDeadline !== null && Date.now() < pauseWaitDeadline) {
        const limitLeft = Math.ceil((pauseWaitDeadline - Date.now()) / 1000);
        process.stderr.write(`wahss: ${pr.project} is paused for a commit. Waiting up to ${limitLeft} s...\n`);
        const waitStart = Date.now();
        let pauseEnded = false;
        while (Date.now() < pauseWaitDeadline) {
          await new Promise(r => setTimeout(r, 500));
          let status = null;
          try {
            const g = await pauseFetch(`/api/pause/${encodeURIComponent(pr.project)}`, { headers: { 'X-Wahss-Client': 'cli' } });
            status = await g.json();
          } catch { /* the server may be restarting: keep polling */ }
          if (status && status.paused === false) { pauseEnded = true; break; }
        }
        waitedMs += Date.now() - waitStart;
        pausedProject = pr.project;
        if (pauseEnded) {
          // The wait for a card starts over: its 60 s were used up by the pause.
          waitDeadline = Math.max(waitDeadline ?? 0, Date.now() + WAIT_TIMEOUT_MS);
          attempt = -1;
          continue;
        }
      }
      const waitedS = Math.round((Date.now() - commandStart) / 1000);
      const left = pr.expiresAt ? Math.max(0, Math.round((pr.expiresAt - Date.now()) / 1000)) : '?';
      if (runtimeFlags.wait) {
        die(`--wait gave up after ${waitedS} s (the limit is ${PAUSE_WAIT_MAX_MS / 1000} s): ${pr.project} is still paused for a commit. The pause ends in ${left} s at the latest.`, EXIT_LOCKED);
      }
      // --check and --wait cannot be used together, so a check gets other advice.
      die(
        `${sentence(data.error)} Waited ${waitedS} s (the limit without --wait is ${PAUSE_DEFAULT_WAIT_MS / 1000} s). ` +
        `The pause ends with the commit, in ${left} s at the latest. ` +
        (body?.check === true
          ? 'The check saved nothing. Run it again when the pause is over.'
          : `--wait waits longer, up to ${PAUSE_WAIT_MAX_MS / 1000} s.`),
        EXIT_LOCKED,
      );
    }
    if (res.status === 423) {
      const lk = data?.lock || data?.conflict || {};
      if (runtimeFlags.wait && lk.lockId && lk.project && waitDeadline !== null && Date.now() < waitDeadline) {
        process.stderr.write(
          `wahss: ${lockHolder(lk)}. Waiting up to 60 s...\n`,
        );
        const released = await waitForLockRelease(lk.project, lk.lockId);
        if (released) {
          // Waiting for a lock is not a failed attempt.
          attempt = -1;
          continue;
        }
        die(
          `--wait gave up after 60 s: ${lockHolder(lk)}. Nothing was saved. Go on with something else and try again later.`,
          EXIT_LOCKED,
        );
      }
      // True when earlier locks on the card have used up the time.
      const waitedOut = runtimeFlags.wait && waitDeadline !== null && Date.now() >= waitDeadline;
      const ttl = Math.max(0, Math.round((lk.expiresAt - Date.now()) / 1000));
      const renewed = String(lk.locker || '').startsWith('ui-') ? ', and is renewed while the card is open' : '';
      const left = lk.expiresAt ? ` The lock has ${ttl} s left${renewed}.` : '';
      // A refused --force and a batch have a message with more in it than "the card is locked".
      const several = ['cards-locked', 'repair-locked'].includes(data?.code);
      const reason = refused(res.status, data?.forceRefused ? sentence(data.error)
        : several ? `${sentence(data.error)} ${lockHolder(lk, 'One of them')}.`
          : `${lockHolder(lk)}. Nothing was saved.`, res.statusText);
      die(
        waitedOut
          ? `--wait gave up after 60 s. Someone else locked the card while you waited: ${lockHolder(lk)}. Nothing was saved.`
          // --force is never suggested: an agent would use it on a card that the person has
          // open. A check gets other advice, as above.
          : `${reason}${left}` +
            (body?.check === true
              ? ' The check saved nothing. Run it again when the lock is gone.'
              : data?.forceRefused ? '' : ' Go on with something else and try again later, or use --wait to wait up to 60 s.'),
        EXIT_LOCKED,
      );
    }
    die(refused(res.status, data?.error, res.statusText));
  }
  die(`the change was not saved after ${RETRY_LIMIT} attempts: ${lastErr}`);
}

// The fields that the server says it takes, for each kind of call. null: it does not say, so
// it is older than that list.
let serverWriteFields: Record<string, string[]> | null = null;
// Whether it has one list of people and agents for all projects. An older one does not.
let serverHasTeam = false;

async function listProjects(): Promise<Project[]> {
  const data = await api('GET', '/api/projects');
  if (data && typeof data.writeFields === 'object' && data.writeFields) {
    serverWriteFields = data.writeFields;
  }
  serverHasTeam = Array.isArray(data?.team);
  if (typeof data?.restartCommand === 'string') restartCommand = data.restartCommand;
  return data.projects || [];
}

// The server says how to restart it. One that does not is from the time when launchd always
// ran it.
let restartCommand = launchdRestart(SERVICE_LABELS[0]);

function assertServerAccepts(endpoint: string, body: Record<string, any>) {
  // `wahss` is often newer than a server that has not been restarted, and an old server may
  // ignore a field and report that all went well. So this is checked before anything is sent.
  // The list is complete: an endpoint that is not in it also means an older server.
  if (serverWriteFields) {
    const advertised = serverWriteFields[endpoint];
    if (!advertised) {
      die(
        `the server does not know ${endpoint}. It is older than wahss. Restart it with: ${restartCommand}`,
      );
    }
    const unknown = Object.keys(body).filter(k => !advertised.includes(k));
    if (unknown.length === 0) return;
    die(
      `the server does not know ${unknown.join(', ')} on ${endpoint}. `
      + `It may be older than wahss. Restart it with: ${restartCommand}`,
    );
  }

  // No list at all. This is a guess, from what the oldest servers took, and is worded as one.
  const known = (LEGACY_SERVER_FIELDS as Readonly<Record<string, readonly string[] | undefined>>)[endpoint];
  if (!known) {
    die(
      `the server does not say what it can do, so it may be older than ${endpoint}. `
      + `Nothing was sent. Restart it with: ${restartCommand}`,
    );
  }
  const unknown = Object.keys(body).filter(k => !known.includes(k));
  if (unknown.length === 0) return;
  die(
    `the server does not say what it can do, so it may be older than ${unknown.join(', ')} and ignore it. `
    + `Nothing was sent. Restart it with: ${restartCommand}`,
  );
}

// From --project, else from the folder. The same for reading as for writing: after reading the
// wrong board, the next write would end up there too.
async function resolveProject(explicit: any): Promise<Project> {
  if (explicit !== undefined && typeof explicit !== 'string') {
    die('--project needs the name of a project.');
  }
  const projects = await listProjects();
  if (explicit) {
    const hit = findProjectByName(projects, explicit);
    if (!hit) {
      die(`there is no project '${explicit}'. Projects: ${projects.map(p => p.name).join(', ')}`);
    }
    return hit;
  }
  const cwd = process.cwd();
  const { project, inner, outer, worktree, problem } = locate(projects);
  if (project) return project;
  if (problem) die(`${problem}. Nothing was done. Choose a project with --project NAME.`);
  if (inner) {
    die(
      (worktree
        ? `${worktree} is a git worktree of ${inner}, which is not registered as a project, so nothing was done. `
        : `${inner} is a git repository of its own and is not registered as a project, so nothing was done. `) +
      `To give it a board, run wahss init in ${worktree ? inner : 'that folder'}.` +
      (outer ? ` To use the project "${outer.name}" above it, add --project "${outer.name}".` : ''),
    );
  }
  die(
    `${cwd} does not belong to a project. ` +
    `Choose one with --project NAME. Projects: ${projects.map(p => p.name).join(', ') || '(none)'}. ` +
    'To add this folder as a project, run: wahss init',
  );
}

async function getBoard(projectName: string): Promise<BoardAnswer> {
  return await api('GET', `/api/board/${encodeURIComponent(projectName)}`);
}

// ── Commands ───────────────────────────────────────────────────────────────

// `--no-related=false` gives the string 'false', which is truthy: the opposite of what it
// says. So any value stops the command.
function requireNoValueFlag(opts: Opts, name: string) {
  const v = opts[name];
  if (v === undefined) return false;
  if (v !== true) die(`--${name} takes no value (got '${v}'). Write only --${name}.`);
  return true;
}

async function cmdRelated(opts: Opts) {
  const title = requireTitle(opts._[1], 'related');
  const project = await resolveProject(opts.project);
  const board = await getBoard(project.name);
  const card: { id: any; title: string; description: string; } = { id: null, title, description: requireStringFlag(opts, 'body') ?? '' };
  for (const h of relatedCards(board.columns, card)) {
    process.stdout.write(`${h.id}\t${h.column}\t${h.title}\n`);
  }
}

// Not through api(), which stops the command on an error: one project that cannot be read must
// not stop the search in the others.
async function cmdSearch(opts: Opts) {
  // All the arguments: `wahss search two words` would otherwise search only for the first.
  const query = opts._.slice(1).join(' ');
  if (queryWords(query).length === 0) {
    die('wahss search needs something to search for: wahss search "words" [--all-projects] [--archive]');
  }
  const allProjects = requireNoValueFlag(opts, 'all-projects');
  const archive = requireNoValueFlag(opts, 'archive');
  if (allProjects && opts.project !== undefined) die('use either --all-projects or --project, not both.');
  const projects = allProjects ? await listProjects() : [await resolveProject(opts.project)];
  const skipped: { project: string; reason: string; }[] = [];
  const load = async (path: string): Promise<{ status: number; body: string; } | { status: null; body: string; }> => {
    try {
      const res = await fetch(`${BASE_URL}${path}`, { headers: { 'X-Wahss-Client': 'cli' }, redirect: 'error' });
      return { status: res.status, body: await res.text() };
    } catch (e) {
      if (neverSent(e)) die(`the server at ${BASE_URL} did not answer (${errorReason(e)}). ${noAnswerAdvice(e)}`, 1);
      return { status: null, body: e.code || e.message };
    }
  };
  const errorIn = (body: string): string | undefined => { try { return JSON.parse(body).error; } catch { return undefined; } };
  const sources: SearchSource[] = [];
  for (const p of projects) {
    if (p.exists === false) { skipped.push({ project: p.name, reason: 'PLAN.md is missing' }); continue; }
    const b = await load(`/api/board/${encodeURIComponent(p.name)}`);
    let columns;
    try { columns = b.status === 200 ? JSON.parse(b.body).columns : undefined; } catch { columns = undefined; }
    if (!Array.isArray(columns)) { skipped.push({ project: p.name, reason: b.status === null ? b.body : `${b.status}` }); continue; }
    let archiveMd: string | null = null;
    if (archive) {
      const a = await load(`/api/archive/${encodeURIComponent(p.name)}`);
      if (a.status === 200) archiveMd = a.body;
      // 404: the project has no archive.
      else if (a.status !== 404) skipped.push({ project: `${p.name} (the archive)`, reason: a.status === null ? a.body : errorIn(a.body) ?? `${a.status}` });
    }
    sources.push({ project: p.name, columns, archiveMd });
  }
  const r = searchCards(sources, query);
  for (const h of skipped) process.stderr.write(`wahss: ${h.project} could not be read (${h.reason}), so it was not searched\n`);
  if (r.truncated) process.stderr.write(`wahss: ${r.total} matches, showing the first ${SEARCH_MAX_HITS}. Search for something more specific\n`);
  if (r.total === 0 && sources.length > 0) process.stderr.write(`wahss: no cards match "${query}"${archive ? '' : '. Add --archive to search the archive too'}\n`);
  if (r.total === 0 && archive && sources.length > 0) process.stderr.write(`wahss: ${inGitAdvice(opts._.length === 2 ? query : null)}\n`);
  if (opts.json) {
    process.stdout.write(JSON.stringify({ query, total: r.total, truncated: r.truncated, hits: r.hits, skipped }, null, 2) + '\n');
    return;
  }
  for (const h of r.hits) {
    const column = h.section ? `${h.column} (${h.section})` : h.column;
    process.stdout.write(`${h.project}\t${column}\t${h.id ?? '-'}\t${h.isHeader ? '[heading] ' : ''}${h.title}\n`);
    if (h.snippet) process.stdout.write(`    ${h.snippet}\n`);
  }
}

async function cmdAdd(opts: Opts) {
  // The title is an argument, but --title works too. It must never be ignored: `wahss add Foo
  // --title "X"` would create "Foo".
  const positionalTitle = opts._[1];
  const flagTitle = typeof opts.title === 'string' ? opts.title : undefined;
  if (positionalTitle && flagTitle && positionalTitle !== flagTitle) {
    die(`there are two titles: "${positionalTitle}" and --title "${flagTitle}". ` +
      `Write the title without --title: wahss add "${flagTitle}" ...`);
  }
  const title = requireTitle(positionalTitle || flagTitle, 'add');
  const noHint = requireNoValueFlag(opts, 'no-related');
  const project = await resolveProject(opts.project);
  // Without --column the server chooses the place, from the type of the card.
  const body: Record<string, any> = {
    title,
  };
  if (opts.column) body.column = requireStringFlag(opts, 'column');
  if (opts.body) body.description = requireStringFlag(opts, 'body');
  Object.assign(body, readBodyFiles(opts, ['body-file']));
  if (opts.type) body.type = requireStringFlag(opts, 'type');
  if (opts.value) body.value = requireStringFlag(opts, 'value');
  if (opts.size) body.size = requireStringFlag(opts, 'size');
  if (opts.planned) body.planned = requireStringFlag(opts, 'planned');
  if (opts.assigned) body.assigned = requireStringFlag(opts, 'assigned');
  if (opts.position !== undefined) {
    body.position = requirePositionIndex(opts.position);
  }
  const section = requireSection(opts);
  if (section !== undefined) body.section = section;
  assertServerAccepts('cards.create', body);
  const data = await api('POST', `/api/cards/${encodeURIComponent(project.name)}`, body);
  // The id comes from the server. Found by title, it could be an older card with the same one.
  if (data.created && data.created.id) {
    process.stdout.write(`${data.created.id}\t${title}\n`);
    if (!noHint) writeRelatedHint(data.columns, data.created.id);
  } else {
    // An older server does not say which card it made.
    process.stdout.write(`OK (${project.name})\n`);
  }
}

// For every command that can move a heading, or it would be ignored on one of them. It takes
// no value, for the same reason as in requireNoValueFlag.
function applyWithCards(opts: Opts, body: Record<string, any>) {
  const v = opts['with-cards'];
  if (v === undefined) return;
  if (v !== true) {
    die(`--with-cards takes no value (got '${v}'). Write only --with-cards.`);
  }
  body.withCards = true;
}

// An id that the server does not know may be the title of a card or the beginning of an id. The
// server is asked first, so an exact id always wins. The rules: matchCardRef in
// lib/client-rules.ts.
async function resolveCardFallback(project: Project, raw: string, { write }: { write: boolean; }, originalError: string): Promise<string> {
  const board: { columns?: { cards?: { id: string; title: string; }[]; }[]; } | null = await api('GET', `/api/board/${encodeURIComponent(project.name)}`);
  const cards = (board?.columns || []).flatMap(c => c.cards || []);
  const { id: onlyId, matches: hits, near } = matchCardRef(cards, raw, { write });
  if (onlyId !== null) {
    process.stderr.write(`wahss: using card ${onlyId} for '${raw}'\n`);
    return onlyId;
  }
  if (hits.length > 1) {
    die(`'${raw}' fits ${hits.length} cards. Use the whole id:\n${cardLines(hits)}`);
  }
  if (!write) {
    // The same rule for the title as on the board. A card from an older version has no id.
    const { text, file } = await getArchive(project.name);
    const archived = archiveCards(text)
      .filter(c => matchCardRef([{ id: c.id ?? '', title: c.title }], raw, { write }).id !== null);
    const where = `Read ${archived.length === 1 ? 'it' : 'them'} in ${project.path ? join(dirname(project.path), file) : file}, or under Archive on the board.`;
    if (archived.length === 1) die(`'${raw}' is in the archive, with the title "${archived[0].title}". ${where}`);
    if (archived.length > 1) {
      die(`'${raw}' fits ${archived.length} cards in the archive. ${where}\n`
        + archived.slice(0, 10).map(c => `  ${c.title}`).join('\n') + (archived.length > 10 ? '\n  …' : ''));
    }
  }
  if (!write) die(`${sentence(originalError)} ${inGitAdvice(isSlug(raw) ? null : raw)}`);
  die(`${sentence(originalError)} To change a card, use its whole id or its whole title in lower case with hyphens.${near.length ? ` Do you mean:\n${cardLines(near)}` : ''}`);
}

const cardLines = (cards: { id: string; title: string; }[]) => cards.slice(0, 10).map(c => `  ${c.id}\t${c.title}`).join('\n') + (cards.length > 10 ? '\n  …' : '');

async function callWithCardId(project: Project, rawId: string, { write }: { write: boolean; }, call: (id: string, allowUnknown: boolean) => Promise<any>): Promise<{ data: any; id: string; }> {
  const first = await call(rawId, true);
  if (!first || !first.__unknownCard) return { data: first, id: rawId };
  const id = await resolveCardFallback(project, rawId, { write }, first.error);
  return { data: await call(id, false), id };
}

async function cmdMove(opts: Opts) {
  const cardId = opts._[1];
  // The column is an argument or --column. Compared as ids: `Done` and `done` are the same.
  const positional = opts._[2];
  const flagColumn = requireStringFlag(opts, 'column');
  if (!cardId) die('wahss move needs a card id: wahss move CARD-ID COLUMN [--position …]');
  if (positional !== undefined && flagColumn !== undefined
      && normalizeColumnId(positional) !== normalizeColumnId(flagColumn)) {
    die(`wahss move got two columns: '${positional}' and --column '${flagColumn}'. Use one of them.`);
  }
  const target = positional !== undefined ? positional : flagColumn;
  if (!target) {
    die('wahss move needs a column: wahss move CARD-ID COLUMN');
  }
  const project = await resolveProject(opts.project);
  const body: Record<string, any> = { column: target };
  if (opts.position !== undefined) {
    body.position = requirePositionIndex(opts.position);
  }
  const section = requireSection(opts);
  if (section !== undefined) body.section = section;
  applyWithCards(opts, body);
  assertServerAccepts('cards.patch', body);
  const { data, id: usedId } = await callWithCardId(project, cardId, { write: true }, (id, allowUnknown) =>
    api('PATCH', `/api/cards/${encodeURIComponent(project.name)}/${encodeURIComponent(id)}`, body, { allowUnknownCard: allowUnknown }));
  const card = data?.card;
  if (card) {
    process.stdout.write(`${card.id}\t${target}\t${card.title}\n`);
  } else {
    process.stdout.write(`OK (${usedId} → ${target})\n`);
  }
  writeEmptiedSectionsHint(data);
}

async function cmdEdit(opts: Opts) {
  const cardId = opts._[1];
  if (!cardId) usage();
  const project = await resolveProject(opts.project);
  const body: Record<string, any> = {};
  // `!== undefined` and not truthy, since "" clears a field. An option without a value stops in
  // requireStringFlag: `--type --value high` must not clear the type.
  if (opts.title !== undefined) body.title = requireStringFlag(opts, 'title');
  if (opts.body !== undefined) body.description = requireStringFlag(opts, 'body');
  // Only the new text is sent. The server adds it to what is there at that moment.
  if (opts['append-body'] !== undefined) body.appendBody = requireStringFlag(opts, 'append-body');
  if (opts['prepend-body'] !== undefined) body.prependBody = requireStringFlag(opts, 'prepend-body');
  if (opts.markdown !== undefined) body.markdown = requireStringFlag(opts, 'markdown');
  // The key of the text that was read. The server refuses if it has changed since.
  if (opts['markdown-key'] !== undefined) body.markdownKey = requireStringFlag(opts, 'markdown-key');
  Object.assign(body, readBodyFiles(opts, ['body-file', 'append-body-file', 'prepend-body-file', 'markdown-file']));
  if (opts.type !== undefined) body.type = requireStringFlag(opts, 'type');
  if (opts.value !== undefined) body.value = requireStringFlag(opts, 'value');
  if (opts.size !== undefined) body.size = requireStringFlag(opts, 'size');
  if (opts.planned !== undefined) body.planned = requireStringFlag(opts, 'planned');
  if (opts.assigned !== undefined) body.assigned = requireStringFlag(opts, 'assigned');
  if (opts.column !== undefined) body.column = requireStringFlag(opts, 'column');
  applyWithCards(opts, body);
  if (opts.position !== undefined) {
    body.position = requirePositionIndex(opts.position);
  }
  const section = requireSection(opts);
  if (section !== undefined) body.section = section;
  // --with-cards only says how a heading moves.
  if (Object.keys(body).every(k => k === 'withCards')) {
    die('nothing to change. Use at least one of --title, --body, --prepend-body, --append-body, --markdown, --type, --value, --size, --assigned, --planned, --column, --position, --section');
  }
  assertServerAccepts('cards.patch', body);
  const { data } = await callWithCardId(project, cardId, { write: true }, (id, allowUnknown) =>
    api('PATCH', `/api/cards/${encodeURIComponent(project.name)}/${encodeURIComponent(id)}`, body, { allowUnknownCard: allowUnknown }));
  const card = data?.card;
  if (card) {
    process.stdout.write(`${card.id}\t${body.column === undefined ? '' : `${body.column}\t`}${card.title}\n`);
  } else {
    process.stdout.write(`OK (${cardId})\n`);
  }
  // Also a change of a field can empty a heading, when Done archives a card.
  writeEmptiedSectionsHint(data);
}

// The server sets the author and the time.
async function cmdComment(opts: Opts) {
  const [, cardId, text] = opts._;
  if (!cardId) die('wahss comment needs a card id: wahss comment CARD-ID "text"');
  const edit = requireStringFlag(opts, 'edit');
  const remove = requireStringFlag(opts, 'delete');
  const file = readBodyFiles(opts, ['file']).comment;
  if (text !== undefined && file !== undefined) die('give the text either as an argument or with --file, not both.');
  const comment = text ?? file;
  if (remove !== undefined && (comment !== undefined || edit !== undefined)) die('--delete takes only the key of the comment.');
  if (remove === undefined && comment === undefined) die('wahss comment needs a text: wahss comment CARD-ID "text", or --file PATH|-.');
  const body: Record<string, any> = remove !== undefined ? { deleteComment: remove } : { comment, ...(edit !== undefined ? { commentKey: edit } : {}) };
  const project = await resolveProject(opts.project);
  assertServerAccepts('cards.patch', body);
  const client = commentClient(process.stdin.isTTY, process.stdout.isTTY, process.env);
  const { data, id: usedId } = await callWithCardId(project, cardId, { write: true }, (id, allowUnknown) =>
    api('PATCH', `/api/cards/${encodeURIComponent(project.name)}/${encodeURIComponent(id)}`, body, { allowUnknownCard: allowUnknown, client }));
  process.stdout.write(data?.card ? `${data.card.id}\t${data.card.title}\n` : `OK (${usedId})\n`);
}

async function cmdChecklist(opts: Opts) {
  const [, cardId, text] = opts._;
  if (!cardId) die('wahss checklist needs a card id: wahss checklist CARD-ID "step"');
  const given = (['done', 'undone', 'edit', 'delete'] as const).filter(flag => requireStringFlag(opts, flag) !== undefined);
  if (given.length > 1) die(`use only one of ${given.map(flag => `--${flag}`).join(' and ')}.`);
  const [flag] = given;
  const needsText = flag === undefined || flag === 'edit';
  if (needsText && text === undefined) die(flag === 'edit' ? '--edit needs the new text: wahss checklist CARD-ID --edit KEY "step"' : 'wahss checklist needs a text, or --done, --undone, --edit or --delete with a key.');
  if (!needsText && text !== undefined) die(`--${flag} takes only the key of the item.`);
  const key = flag && opts[flag];
  const body = flag === undefined ? { item: text } : flag === 'edit' ? { itemKey: key, item: text } : flag === 'delete' ? { deleteItem: key } : { itemKey: key, itemDone: flag === 'done' };
  const project = await resolveProject(opts.project);
  assertServerAccepts('cards.patch', body);
  const { data, id: usedId } = await callWithCardId(project, cardId, { write: true }, (id, allowUnknown) =>
    api('PATCH', `/api/cards/${encodeURIComponent(project.name)}/${encodeURIComponent(id)}`, body, { allowUnknownCard: allowUnknown }));
  process.stdout.write(data?.card ? `${data.card.id}\t${data.card.title}\n` : `OK (${usedId})\n`);
  // A new item is always last.
  const added = flag === undefined ? data?.card?.checklist?.at(-1) : undefined;
  if (added) process.stdout.write(`${added.key}\t${added.text}\n`);
}

async function cmdDelete(opts: Opts) {
  const cardId = opts._[1];
  if (!cardId) usage();
  const project = await resolveProject(opts.project);
  const { data, id: usedId } = await callWithCardId(project, cardId, { write: true }, (id, allowUnknown) =>
    api('DELETE', `/api/cards/${encodeURIComponent(project.name)}/${encodeURIComponent(id)}`, undefined, { allowUnknownCard: allowUnknown }));
  process.stdout.write(`deleted\t${usedId}\n`);
  writeEmptiedSectionsHint(data);
}

// Many changes in one write, all or none. The list is sent as it was written: the server owns
// every name and value in it, also what `position` means.
//
// An unknown option stops the command, as in every command that writes (lib/command-flags.ts).
// Apply has a list of its own, since it takes neither --json nor the other options that the others
// let through. It is checked before the file, as `--dry-run FILE` takes the file name for its value.
const APPLY_FLAGS = ['check', 'project'];
// Does it look like somebody wants to see what would happen first?
function looksLikeCheck(word: string) {
  const t = word.replace(/^-+/, '').toLowerCase().replace(/[-_]/g, '');
  return t.startsWith('dry') || ['torr', 'torrkörning', 'torrkorning', 'n', 'check', 'checks', 'kontroll', 'preview'].includes(t);
}
function assertApplyArgs(opts: Opts) {
  const unknown = Object.keys(opts).find(k => k !== '_' && !APPLY_FLAGS.includes(k));
  const extra = opts._.slice(2);
  if (unknown === undefined && extra.length === 0) return;
  const what = unknown !== undefined ? `unknown option --${unknown}` : `unexpected argument '${extra[0]}'`;
  const word = unknown !== undefined ? unknown : extra[0];
  let tip = looksLikeCheck(word) ? ' To check without saving: wahss apply FILE --check.' : '';
  if (unknown === undefined && parsed.afterSwitch[2]) tip = ` ${parsed.afterSwitch[2]} takes no value.`;
  die(
    `wahss apply: ${what}. It takes one file (or -), ${APPLY_FLAGS.map(f => `--${f}`).join(', ')} `
    + `and the lock options.${tip} Nothing was saved.`,
  );
}
async function cmdApply(opts: Opts) {
  assertApplyArgs(opts);
  const file = opts._[1];
  if (!file) usage();
  const check = opts.check;
  if (check !== undefined && check !== true) {
    die(`--check takes no value (got '${check}'). Write only --check.`);
  }
  if (check && runtimeFlags.wait) {
    die('use either --check or --wait, not both. A check saves nothing, so it does not wait for a lock.');
  }
  let rawText;
  try {
    rawText = file === '-'
      ? readFileSync(0, 'utf8')
      : readFileSync(file, 'utf8');
  } catch (e) {
    die(`${file === '-' ? 'stdin' : file} could not be read: ${e.code || e.message}`);
  }
  let payload;
  try {
    payload = JSON.parse(rawText);
  } catch (e) {
    die(`${file === '-' ? 'stdin' : file} is not valid JSON: ${e.message}`);
  }
  const ops = Array.isArray(payload) ? payload : payload?.ops;
  // Only the operations are sent. A `check` that was dropped would write what somebody wanted to
  // test, and a `project` would write in another one. Any other name is the author's own note.
  const dropped = Object.keys(Array.isArray(payload) ? [] : payload ?? {}).filter(f => f !== 'ops' && payload[f] && !(f === 'check' && check)
    && (WRITE_FIELDS.apply.includes(f) || f === 'project' || /^dry[-_]?run$/i.test(f)));
  if (dropped.length) {
    die(`wahss apply reads only "ops" from the file, not ${dropped.map(f => `"${f}"`).join(', ')}. Nothing was saved.`
      + (dropped.some(looksLikeCheck) ? ' To check without saving: wahss apply FILE --check.' : '')
      + (dropped.includes('project') ? ' Choose the project with --project.' : ''));
  }
  if (!Array.isArray(ops) || ops.length === 0) {
    die('the file must contain { "ops": [...] } or a JSON list, with at least one operation');
  }
  const project = await resolveProject(opts.project);
  // An older server would ignore `check` and write. assertServerAccepts stops that.
  const body = check ? { ops, check: true } : { ops };
  assertServerAccepts('apply', body);
  const data = await api('POST', `/api/apply/${encodeURIComponent(project.name)}`, body);
  // One line per operation, for scripts. A check makes no ids, so a new card is shown by its ref.
  for (const r of data.results || []) {
    const shownId = r.id ?? (r.ref ? `$${r.ref}` : '?');
    process.stdout.write(`${r.index}\t${r.op}\t${shownId}\t${r.title ?? ''}\n`);
  }
  writeEmptiedSectionsHint(data);
  // An ops file that has been applied should go. `wahss` never deletes it itself.
  if (!check) {
    hint(() => {
      if (file === '-') return;
      const applied = realpathSync(resolve(file));
      for (const f of opsFilesFor([project])) {
        if (realpathSync(f) !== applied) continue;
        process.stderr.write(
          `wahss: ${shellPath(f)} has been applied. Remove the file (rm ${shellPath(f)}) and commit the removal.\n`,
        );
      }
    });
  }
}

async function cmdArchive(opts: Opts) {
  const cardId = opts._[1];
  if (!cardId) usage();
  const project = await resolveProject(opts.project);
  const { data, id: usedId } = await callWithCardId(project, cardId, { write: true }, (id, allowUnknown) =>
    api('POST', `/api/cards/${encodeURIComponent(project.name)}/${encodeURIComponent(id)}/archive`, {}, { allowUnknownCard: allowUnknown }));
  process.stdout.write(`archived\t${usedId}\n`);
  writeEmptiedSectionsHint(data);
}

async function cmdList(opts: Opts) {
  const project = await resolveProject(opts.project);
  if (opts.archive) {
    const { text: md } = await getArchive(project.name);
    if (opts.json) {
      process.stdout.write(JSON.stringify({ raw: md, headings: parseArchiveHeadings(md) }, null, 2) + '\n');
      return;
    }
    const headings = parseArchiveHeadings(md);
    if (headings.length === 0) {
      process.stdout.write('(the archive is empty)\n');
      return;
    }
    for (const h of headings) {
      if (h.type === 'section') process.stdout.write(`\n[${h.text}]\n`);
      else process.stdout.write(`  ${h.text}\n`);
    }
    return;
  }
  const board = await getBoard(project.name);
  // The same for text, --json and --due. A --column without a value, or `Done` for `done`,
  // would otherwise give an empty list, which looks like an answer.
  const rawFilter = requireStringFlag(opts, 'column');
  const filter = rawFilter === undefined ? undefined : normalizeColumnId(rawFilter.toLowerCase());
  // An unknown column is an error. A built-in one that the file lacks is just empty: scripts
  // read doing and review in every project. With --due the exit code stays 0.
  if (filter && !columnDef(filter) && !board.columns.some(c => c.id === filter)) {
    const message = `the column '${filter}' does not exist. Columns in the file: ${board.columns.map(c => c.id).join(', ') || '(none)'}`;
    if (!opts.due) die(message, 1);
    process.stderr.write(`wahss: ${message}\n`);
  }

  // The server works out what is due, so that the board and `wahss` always agree, also about
  // what day it is.
  if (opts.due) {
    if (!Array.isArray(board.due)) {
      // An empty list would read as "nothing is due".
      die(
        `the server does not say which cards are due. It is older than wahss. Restart it with: ${restartCommand}`,
      );
    }
    const rows = filter ? board.due.filter(d => d.column === filter) : board.due;
    // The server never counts Done, and an empty list would look like an answer.
    if (filter === 'done') {
      process.stderr.write(
        'wahss: --due leaves out Done, so this list is always empty.\n',
      );
    }
    if (opts.json) {
      process.stdout.write(JSON.stringify(rows, null, 2) + '\n');
      return;
    }
    for (const d of rows) {
      process.stdout.write(`${d.id}\t${d.column}\t${d.planned}\t${d.title}\n`);
    }
    return;
  }

  if (opts.json) {
    // `body` is what the option is called.
    const addBody = (c: ApiCard) => ({ ...c, body: c.description ?? '' });
    const out = filter
      ? (board.columns.find(c => c.id === filter) || { cards: [] }).cards.map(addBody)
      : board.columns.map(col => ({ ...col, cards: col.cards.map(addBody) }));
    process.stdout.write(JSON.stringify(out, null, 2) + '\n');
    return;
  }
  for (const col of board.columns) {
    if (filter && col.id !== filter) continue;
    process.stdout.write(`\n[${col.id}] ${col.name} (${col.cards.filter(c => !c.isHeader).length})\n`);
    for (const c of col.cards) {
      if (c.isHeader) {
        process.stdout.write(`  ${c.id}\t--- ${c.title}\n`);
      } else {
        process.stdout.write(`  ${c.id}\t${c.title}\n`);
      }
    }
  }
}

function formatField(v: any) {
  return v === null || v === undefined || v === '' ? '(not set)' : v;
}
function formatLock(lock: any) {
  if (!lock) return 'none';
  const ttl = lock.expiresAt ? Math.max(0, Math.round((lock.expiresAt - Date.now()) / 1000)) : '?';
  const base = `LOCKED by ${lock.locker || 'someone'}${lock.reason ? ` (${lock.reason})` : ''}, for ${ttl} s more`;
  return lock.pendingWriter ? `${base}. Somebody is waiting to write` : base;
}
function formatChecklist(items: Card['checklist'] | undefined): string {
  if (!items?.length) return '';
  return `\nChecklist (${items.filter(i => i.done).length}/${items.length} done):\n` + items.map(i =>
    `${i.key}  ${'  '.repeat(i.depth)}[${i.done ? 'x' : ' '}] ${i.text}\n`).join('');
}
function formatComments(comments: { key: string; at: string; author: string; text: string; edited?: { at: string; author: string; }; }[] | undefined): string {
  if (!comments?.length) return '';
  return `\nComments (${comments.length}, newest first):\n` + comments.map(c =>
    `${c.key}  ${c.at} ${c.author}${c.edited ? ` (edited ${c.edited.at} ${c.edited.author})` : ''}: ${c.text}\n`).join('');
}
async function cmdShow(opts: Opts) {
  const cardId = opts._[1];
  if (!cardId) die('wahss show needs a card id: wahss show CARD-ID');
  const project = await resolveProject(opts.project);
  const { data: card } = await callWithCardId(project, cardId, { write: false }, (id, allowUnknown) =>
    api('GET', `/api/cards/${encodeURIComponent(project.name)}/${encodeURIComponent(id)}`, undefined, { allowUnknownCard: allowUnknown }));
  if (opts.json) {
    // The same form as in `wahss list --json`.
    process.stdout.write(JSON.stringify({ ...card, body: card.description ?? '' }, null, 2) + '\n');
    return;
  }
  if (card.isHeader) {
    // Comments in HTML under a heading are not shown on the board. They are deleted with the
    // heading, so they are shown here.
    const hidden = String(card.raw || '').split('\n').slice(1).filter(l => l.trim() !== '' && !/^\s*-\s+\*\*Id:\*\*/.test(l));
    process.stdout.write(
      `ID:      ${card.id}\n` +
      `Heading: --- ${card.title}\n` +
      `Column:  ${card.column}\n` +
      (hidden.length
        ? `(section heading, no text. Lines under it that the board does not show:)\n${hidden.join('\n')}\n`
        : `(section heading, no text)\n`)
    );
    return;
  }
  const text = typeof card.markdown === 'string'
    ? `(Markdown. Add to this text with --prepend-body/--append-body, or replace it with --markdown-file PATH --markdown-key ${card.markdownKey}, not with --body)\n${card.markdown}`
    : (card.description || '(no text)');
  const shown = `ID:        ${card.id}\n` +
    `Title:     ${card.title}\n` +
    `Column:    ${card.column}\n` +
    `Type:      ${formatField(card.type)}\t\tSize: ${formatField(card.size)}\t\tValue: ${formatField(card.priority)}\n` +
    `Assigned:  ${formatField(card.assigned)}\n` +
    `Added:     ${formatField(card.added)}\t\tPlanned: ${formatField(card.planned)}\n` +
    `Started:   ${formatField(card.started)}\t\tCompleted: ${formatField(card.done)}\n` +
    `Lock:      ${formatLock(card.lock)}\n` +
    `Warnings:  ${card.warnings && card.warnings.length ? card.warnings.join('; ') : '(none)'}\n` +
    `Text key:  ${formatField(card.markdownKey)}   (for --markdown-key, to replace the whole text)\n` +
    `\n${text}\n${formatChecklist(card.checklist)}${formatComments(card.comments)}`;
  process.stdout.write(shown);
  // Copied from here and saved, the text would be another one.
  if (hasControl(shown)) {
    process.stderr.write('wahss: this card has control characters, shown as \\u and four digits. To change its text and keep them, read it with --json\n');
  }
}

// Archived and deleted cards, so that one that is gone from the board can be explained.
async function cmdHistory(opts: Opts) {
  const project = await resolveProject(opts.project);
  const since = requireStringFlag(opts, 'since');
  const qs = since ? `?since=${encodeURIComponent(since)}` : '';
  const res = await api('GET', `/api/history/${encodeURIComponent(project.name)}${qs}`);
  const events = [...res.events].reverse();
  if (opts.json) {
    process.stdout.write(JSON.stringify({ ...res, events }, null, 2) + '\n');
    return;
  }
  if (events.length === 0) {
    process.stdout.write(`(no cards were archived or deleted${since ? ` since ${since}` : ''}; the history goes back ${res.retentionDays} days)\n`);
    return;
  }
  for (const e of events) {
    const who = e.auto ? `${e.writer} (automatic)` : e.writer;
    process.stdout.write(`${localMinuteString(new Date(e.ts))}\t${e.action}\t${who}\t${e.cardId}\t${e.title}\n`);
  }
}

async function cmdProjects(_opts: Opts) {
  const projects = await listProjects();
  // A server without `due` gives a warning and not an error: this command runs at the start of
  // every session, and `wahss` may be newer than a server that has not been restarted.
  // `due: null` is something else: that project's file could not be read.
  if (projects.length > 0 && projects.some(p => !('due' in p))) {
    process.stderr.write(
      `wahss: WARNING: the server does not say how many cards are due, so due is MISSING below. `
      + `It is older than wahss, and there may be cards that are due. `
      + `Restart it with: ${restartCommand}\n`,
    );
  }
  if (projects.length === 0) {
    process.stderr.write(
      'wahss: there are no projects. The server reads them from ~/.wahss/config.json, '
      + 'or the file in WAHSS_CONFIG. To add a project, run this in its folder: wahss init\n',
    );
  }
  for (const p of projects) {
    const counts = p.counts
      ? Object.entries(p.counts).map(([k, v]) => `${k}:${v}`).join(' ')
      : '–';
    // 0 is printed too, since "nothing is due" is an answer. After null, MISSING says why.
    const due = typeof p.due === 'number' ? ` due:${p.due}` : '';
    process.stdout.write(`${p.name}\t${p.exists ? 'OK' : 'MISSING'}\t${counts}${due}\n`);
  }
  // On stderr after the list, and without changing the exit code, as with the warning above.
  hint(() => {
    for (const f of opsFilesFor(projects)) {
      process.stderr.write(
        // Whether it has been applied is not known, and a second time makes the new cards again.
        `wahss: ${shellPath(f)} has changes for the board, from a session that could not reach it. If they are not on the board yet: `
        + `wahss apply ${shellPath(f)} --check, and then wahss apply ${shellPath(f)} && rm ${shellPath(f)}. If they are, only remove the file.\n`,
      );
    }
  });
}

async function cmdHeader(opts: Opts) {
  const sub = opts._[1];
  if (sub !== 'add') {
    die('wahss header only has "add". To rename a heading: wahss edit HEADING-ID --title "..."; to delete it: wahss delete HEADING-ID');
  }
  const title = requireTitle(opts._[2], 'header add');
  if (!opts.column) die('wahss header add needs --column COLUMN');
  const columnId = requireStringFlag(opts, 'column');
  const project = await resolveProject(opts.project);
  const body: Record<string, any> = { column: columnId, title };
  if (opts.position !== undefined) {
    body.position = requirePositionIndex(opts.position);
  }
  assertServerAccepts('headers.create', body);
  const data: { columns?: Column[]; created?: any; } = await api('POST', `/api/headers/${encodeURIComponent(project.name)}`, body);
  // The ids in the answer are in lower case, so `Review` must be made an id first. An older
  // server does not send `created`, and then the title decides.
  const col = (data.columns || []).find(c => c.id === normalizeColumnId(columnId));
  const created = (data.created?.id
    ? col?.cards.find(c => c.id === data.created.id)
    : col?.cards.find(c => c.isHeader && c.title === title)) || null;
  if (created) {
    process.stdout.write(`${created.id}\t(header)\t${created.title}\n`);
  } else {
    process.stdout.write(`OK (heading in ${normalizeColumnId(columnId)})\n`);
  }
}

// The server writes the registry. In a folder that already belongs to a project, or with
// --project, only a missing PLAN.md is created. The server never writes over one.
async function cmdInit(opts: Opts) {
  // A name as an argument would be ignored, and the project of the folder used instead.
  if (opts._.length > 1) die(`wahss init takes no argument. To name a new project: wahss init --name "${opts._[1]}"; for one that is registered: --project "${opts._[1]}"`);
  const name = requireStringFlag(opts, 'name');
  if (opts.project === undefined) {
    const { project: here, worktree } = locate(await listProjects());
    // A worktree is never registered: the server refuses, and says why.
    if (!here?.path || worktree) return registerCwd(name);
    // A folder in a project becomes a project of its own when it has a PLAN.md.
    const subfolder = realPath(dirname(here.path)) !== process.cwd();
    if (subfolder && existsSync('PLAN.md')) return registerCwd(name);
    // An empty file is left from an init that was interrupted, and is filled in below.
    if (here.exists && !isEmptyFile(here.path)) {
      die(`${process.cwd()} already belongs to the project "${here.name}" (${here.path}) – nothing was changed. `
        + (subfolder ? 'To give this folder a board of its own, create an empty PLAN.md in it and run wahss init again. ' : '')
        + 'To remove a project from the board, delete its entry in ~/.wahss/config.json (or the file in WAHSS_CONFIG). PLAN.md stays where it is.');
    }
  }
  if (name !== undefined) die('--name only applies when a folder is registered for the first time – nothing was changed');
  const project = await resolveProject(opts.project);
  assertServerAccepts('plan.create', {});
  const data = await api('POST', `/api/plan/${encodeURIComponent(project.name)}`, {});
  process.stdout.write(`created\t${data.path}\n`);
}

async function registerCwd(name: string | undefined) {
  const body: Record<string, any> = { dir: process.cwd() };
  if (name !== undefined) body.name = name;
  assertServerAccepts('projects.create', body);
  const data = await api('POST', '/api/projects', body);
  process.stdout.write(`registered\t${data.project}\t${data.path}\n`);
  process.stderr.write(
    `wahss: ${data.created ? 'created PLAN.md' : 'PLAN.md already existed and was not changed'}. `
    + `Open ${BASE_URL}/ to see the board, and add a card with: wahss add "My first card"\n`,
  );
  // What the board does not show as cards, in a file that was already there.
  const notes = data.notes || {};
  if (notes.columnsWithText > 0) {
    process.stderr.write(`wahss: ${notes.columnsWithText} column(s) have text directly under the ## heading, outside any card. The board does not show that text; it stays in PLAN.md.\n`);
  }
  if (notes.sectionHeadings > 0) {
    process.stderr.write(`wahss: ${notes.sectionHeadings} ### heading(s) have no text under them and are shown as section headings, not as cards.\n`);
  }
  // Counted as wahss repair does. Only the person decides whether the file is changed.
  const idIssues = data.repair?.idIssues ?? 0;
  if (idIssues > 0) {
    process.stderr.write(`wahss: ${idIssues} card(s) and heading(s) have no valid id in PLAN.md, so some changes to them can be refused. Add the ids with: wahss repair --write\n`);
  }
  if (notes.doneCards > 0) {
    process.stderr.write(`wahss: Done has ${notes.doneCards} cards and keeps ${notes.doneKeep}. The rest move to PLAN-ARCHIVE.md the next time a card is created, changed or moved. To keep more, choose another number in the settings on the board first.\n`);
  }
}

async function cmdDocTitle(opts: Opts) {
  const title = requireTitle(opts._[1], 'doc-title');
  const project = await resolveProject(opts.project);
  const body = { title, file: opts.archive ? 'archive' : 'plan' };
  assertServerAccepts('doc.title', body);
  const data = await api('POST', `/api/doc-title/${encodeURIComponent(project.name)}`, body);
  process.stdout.write(`${data.file}\t${data.changed ? 'changed' : 'unchanged'}\t${data.title}\n`);
}

// `wahss pause` goes before a commit hook and `wahss resume` after it. Unlike the other commands
// they never stop when the server is down, slow or old, or when the repository has no project:
// the board must not hold up a commit. Only a 400 stops them, since that is a mistake in the
// hook. The calls have a time limit, as a server that never answers would hold the commit too.
//
// The holder of the pause is saved in the git folder, so that `resume`, in another process,
// releases that pause and no other. Every worktree has a git folder of its own, so two commits at
// once have different holders. If the hook is interrupted the file stays: the next pause takes
// it over, or the server ends the pause when its time is out.
//
// Every project with its PLAN.md in the repository is paused, since a commit and a hook's stash
// touch the whole repository.
const PAUSE_TIMEOUT_MS = 10_000;

function pauseFetch(path: string, init: RequestInit = {}) {
  return fetch(`${BASE_URL}${path}`, { ...init, redirect: 'error', signal: AbortSignal.timeout(PAUSE_TIMEOUT_MS) });
}

// A TimeoutError has no `code`.
function pauseErrorReason(e: any) {
  return e.name === 'TimeoutError' ? `no answer in ${PAUSE_TIMEOUT_MS / 1000} s` : errorReason(e);
}

function pauseHolderFile() {
  const r = spawnSync('git', ['rev-parse', '--absolute-git-dir'], { encoding: 'utf8' });
  if (r.status !== 0 || !r.stdout.trim()) return null;
  return join(r.stdout.trim(), 'wahss-pause-holder');
}

// Another program on the port says nothing about the plan: Wahssboard may run on another port and
// write to it during the commit. So `pause` stops. `resume` never does, as it only ends one.
function pauseMeetsOther(pausing: boolean): void {
  if (pausing) die(`${otherProgram()}. No pause was taken`, 1);
  process.stderr.write(`wahss: ${otherProgram()}. No pause was released.\n`);
}

async function pauseProjects(opts: Opts, pausing: boolean): Promise<Project[]> {
  let projects: Project[];
  try {
    const r = await pauseFetch(`/api/projects`, { headers: { 'X-Wahss-Client': 'cli' } });
    const answer = await readAnswer(r);
    const { data } = answer;
    if (notProjectList(r, answer)) { pauseMeetsOther(pausing); return []; }
    if (r.ok && answer.failed) throw new Error('the answer was cut off');
    if (!r.ok) {
      process.stderr.write(`wahss: the server answered ${r.status} (${data?.error || r.statusText}). No pause was taken, continuing.\n`);
      return [];
    }
    projects = data.projects || [];
  } catch (e) {
    if (isRedirect(e)) { pauseMeetsOther(pausing); return []; }
    process.stderr.write(`wahss: the server did not answer (${pauseErrorReason(e)}). No pause was taken, continuing.\n`);
    return [];
  }
  let chosen: (Project | undefined)[];
  if (typeof opts.project === 'string') {
    chosen = [findProjectByName(projects, opts.project)];
  } else {
    const { project: here, problem } = locate(projects);
    if (problem) {
      process.stderr.write(`wahss: ${problem}. No pause was taken, continuing.\n`);
      return [];
    }
    const inRepo = projectsInRepo(resolved(projects), realPath(process.cwd()), existsSync, isDirectory, gitLink).map(u => u.p);
    chosen = [here, ...inRepo.filter(p => p !== here)];
  }
  const found = chosen.filter(p => p !== undefined);
  if (found.length === 0) {
    const missing = typeof opts.project === 'string' ? `there is no project '${opts.project}'` : 'this repository has no project on the board';
    process.stderr.write(`wahss: ${missing}. No pause is needed, continuing.\n`);
  }
  return found;
}

// null: the commit goes on without a pause.
async function pauseRequest(method: string, path: string, body?: Record<string, any>): Promise<any> {
  try {
    const r = await pauseFetch(path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const { data, notJson, failed } = await readAnswer(r);
    if (r.status === 400) die(refused(r.status, data?.error, r.statusText));
    if (!r.ok) {
      process.stderr.write(`wahss: the server answered ${r.status} to the pause. Continuing without it.\n`);
      return null;
    }
    if (notJson) { pauseMeetsOther(method === 'POST'); return null; }
    if (failed) throw new Error('the answer was cut off');
    return data;
  } catch (e) {
    if (isRedirect(e)) { pauseMeetsOther(method === 'POST'); return null; }
    process.stderr.write(`wahss: the server did not answer (${pauseErrorReason(e)}). Continuing without a pause.\n`);
    return null;
  }
}

async function cmdPause(opts: Opts) {
  const ttl = opts.ttl !== undefined ? requireIntFlag(opts, 'ttl') : undefined;
  const projects = await pauseProjects(opts, true);
  if (projects.length === 0) return;
  const file = pauseHolderFile();
  let holder;
  try { holder = file && existsSync(file) ? readFileSync(file, 'utf8').trim() : undefined; } catch { holder = undefined; }
  if (holder && !PAUSE_HOLDER_RE.test(holder)) holder = undefined;
  // The holder is saved before the call. If the time runs out here, the server may still have
  // taken the pause, and `resume` could not release it without the holder.
  if (!holder && file) {
    holder = randomBytes(12).toString('hex');
    try { writeFileSync(file, holder + '\n', 'utf8'); } catch { holder = undefined; }
  }
  const body = { ...(ttl !== undefined ? { ttlSeconds: ttl } : {}), ...(holder ? { holder } : {}) };
  // All at once, so that a server that does not answer costs one time limit, not one per project.
  const answers = (await Promise.all(projects.map(p => pauseRequest('POST', `/api/pause/${encodeURIComponent(p.name)}`, body)))).filter(Boolean);
  if (answers.length === 0) return;
  if (file) {
    try { writeFileSync(file, answers[0].holder + '\n', 'utf8'); } catch { /* without the file, the pause ends when its time is out */ }
  } else {
    process.stderr.write('wahss: this is not a git repository, so wahss resume cannot find the pause. It ends when its time is out.\n');
  }
  for (const data of answers) process.stdout.write(`paused\t${data.project}\t${Math.round((data.expiresAt - Date.now()) / 1000)} s\n`);
}

async function cmdResume(opts: Opts) {
  const projects = await pauseProjects(opts, false);
  if (projects.length === 0) return;
  if (opts.all) {
    const answers = await Promise.all(projects.map(p => pauseRequest('DELETE', `/api/pause/${encodeURIComponent(p.name)}`)));
    for (const data of answers) if (data) process.stdout.write(`resumed\t${data.project}\tall\n`);
    return;
  }
  const file = pauseHolderFile();
  let holder = null;
  try { holder = file && existsSync(file) ? readFileSync(file, 'utf8').trim() : null; } catch { holder = null; }
  if (!holder || !file) {
    process.stderr.write('wahss: this repository has no pause of its own to release. Any other pause ends when its time is out.\n');
    return;
  }
  const answers = await Promise.all(projects.map(p => pauseRequest('DELETE', `/api/pause/${encodeURIComponent(p.name)}/${encodeURIComponent(holder)}`)));
  // Removed only when every release is confirmed. Until then the file is the only key to the
  // pause: the next `pause` here takes it over, and the next `resume` releases it.
  if (answers.every(Boolean)) { try { unlinkSync(file); } catch { /* already gone */ } }
  for (const data of answers) {
    if (data) process.stdout.write(`resumed\t${data.project}\t${data.paused ? `still paused by ${data.holders} other commit${data.holders === 1 ? '' : 's'}` : 'free'}\n`);
  }
}

// Without --write nothing is saved. With it, the mtime of the check is sent, so that what is
// written is what was reported: if the file changed between, the server answers 409. The ids are
// made when it is written.
const REPAIR_KIND_LABELS: Readonly<Record<string, string>> = { missing: 'missing', empty: 'empty', malformed: 'incomplete', duplicate: 'duplicate' };

function printRepairReport(data: any, write: boolean) {
  for (const ch of data.changes) {
    const what = ch.isHeader ? 'heading' : 'card';
    const newId = write ? ch.newId : 'a new id';
    process.stdout.write(`${REPAIR_KIND_LABELS[ch.kind] || ch.kind}\t${ch.oldId}\t→ ${newId}\t${ch.column}\t${what}: ${ch.title}\n`);
  }
  // An older server does not send `fieldLines`.
  if (data.fieldLines > 0) {
    process.stdout.write(`fields\t${data.fieldLines} lines\tSwedish names ${write ? 'were written' : 'will be written'} in English\n`);
  }
  for (const s of data.structure) {
    const place = s.lineNo ? `line ${s.lineNo}\t${s.line}` : `${s.column}\t${s.id}\t${s.title}`;
    for (const w of s.warnings) process.stdout.write(`structure\t${place}\t${w}\n`);
  }
}

async function cmdRepair(opts: Opts) {
  if (opts._[1] !== undefined) die(`wahss repair takes no argument. Choose a project with --project "${opts._[1]}"`);
  const project = await resolveProject(opts.project);
  assertServerAccepts('repair', {});
  const path = `/api/repair/${encodeURIComponent(project.name)}`;
  const check = await api('GET', path);
  if (!check.ok) die(`the repair did not pass its own checks, and nothing was saved:\n  ${check.errors.join('\n  ')}`);
  if (!opts.write) {
    if (opts.json) { process.stdout.write(JSON.stringify(check, null, 2) + '\n'); return; }
    printRepairReport(check, false);
    const n = check.changes.length;
    const f = check.fieldLines || 0;
    const what = [n ? `${n} ${n === 1 ? 'id' : 'ids'} to repair` : '', f ? `${f} field ${f === 1 ? 'line' : 'lines'} to write in English` : ''].filter(Boolean).join(' and ');
    process.stdout.write(what
      ? `\nFound ${what} in ${check.path}${check.crlf ? ' (CRLF line endings become LF)' : ''}. Nothing was saved. To repair: wahss repair --write\n`
      : `\nNo ids to repair in ${check.path}.${check.structure.length ? ' Correct the lines above by hand.' : ''}\n`);
    return;
  }
  assertServerAccepts('repair', { write: true, mtime: check.mtime });
  const data = await api('POST', path, { write: true, mtime: check.mtime });
  if (opts.json) { process.stdout.write(JSON.stringify(data, null, 2) + '\n'); return; }
  printRepairReport(data, true);
  if (data.history?.error) {
    process.stderr.write(`wahss: PLAN.md was repaired, but the history still has the old ids: ${data.history.error}\n`);
  }
  const written = data.fieldLines > 0 ? ` ${data.fieldLines} field ${data.fieldLines === 1 ? 'line was' : 'lines were'} written in English.` : '';
  process.stdout.write(data.changes.length
    ? `\nRepaired ${data.changes.length} ${data.changes.length === 1 ? 'id' : 'ids'} in ${data.path}. ${data.history?.translated ?? 0} lines in the history follow the new ids.${written}\n`
    : (written ? `\nNo ids to repair in ${data.path}.${written}\n` : `\nNo ids to repair in ${data.path}. Nothing was saved.\n`));
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

async function cmdPruneArchive(opts: Opts) {
  if (opts._[1] !== undefined) die(`wahss prune-archive takes no argument. Choose a project with --project "${opts._[1]}"`);
  const write = requireNoValueFlag(opts, 'write');
  const project = await resolveProject(opts.project);
  assertServerAccepts('prune', {});
  const path = `/api/prune/${encodeURIComponent(project.name)}`;
  const data = write ? await api('POST', path, {}) : await api('GET', path);
  if (opts.json) { process.stdout.write(JSON.stringify(data, null, 2) + '\n'); return; }

  const out = (line: string) => process.stdout.write(`${line}\n`);
  const cards = (list: { cards: number; }[]) => plural(list.reduce((sum, m) => sum + m.cards, 0), 'card');
  // Newest first.
  const { removed, kept, other, file } = data;
  const months = kept.length > 1 ? `${kept.at(-1).month} to ${kept[0].month} stay` : kept.length ? `${kept[0].month} stays` : `no month from ${data.first} on`;
  out(`${file}: ${months}${kept.length ? `, ${cards(kept)}` : ''}.`);
  for (const m of removed) out(`${m.month}  ${plural(m.cards, 'card').padStart(10)}  ${Math.ceil(m.bytes / 1000)} kB`);
  const list = (why: string, one: string, several: string) => {
    const found = other.filter((o: any) => o.why === why);
    if (!found.length) return;
    out(`${found.length === 1 ? `1 section ${one}` : `${found.length} sections ${several}`}: `
      + found.map((o: any) => `${o.heading === null ? 'the text before the first heading' : JSON.stringify(o.heading)}, line ${o.line} (${plural(o.cards, 'card')})`).join('; '));
  };
  list('not-a-month', 'is not a month and stays', 'are not months and stay');
  list('unclear', 'has a # or ## line in its text, or a block that is never closed, and stays', 'have a # or ## line in their text, or a block that is never closed, and stay');
  if (!removed.length) { out('There is nothing to remove. Nothing was saved.'); return; }
  const what = `${plural(removed.length, 'month')}, ${cards(removed)}`;
  if (!write) {
    out(`Would remove ${what}. Nothing was saved.${data.refused ? '' : ' To remove them: wahss prune-archive --write'}`);
    if (data.refused) process.stderr.write(`wahss: --write would be refused: ${sentence(data.refused)}\n`);
    return;
  }
  out(`Removed ${what}. They are in the commit ${data.commit.slice(0, 12)}. To save the change in git:`);
  out(`git commit -m "Prune the archive before ${data.first}" -- ${file}`);
}

async function cmdColumn(opts: Opts) {
  const sub = opts._[1];
  const project = await resolveProject(opts.project);
  const base = `/api/columns/${encodeURIComponent(project.name)}`;
  if (sub === 'add') {
    const name = opts._[2];
    if (!name) die('wahss column add NAME [--before COLUMN], for example: wahss column add "Ready for deploy" --before done');
    const before = requireStringFlag(opts, 'before');
    // An optional built-in column is sent as `columnId`, which every server knows. An older one
    // does not know `name`, and then assertServerAccepts says so.
    const builtinId = normalizeColumnId(name);
    const body: Record<string, any> = before === undefined && TOGGLABLE_COLUMNS.has(builtinId)
      ? { columnId: builtinId }
      : { name };
    if (before !== undefined) body.before = before;
    assertServerAccepts('columns.create', body);
    const data: { column?: { id: string; }; } | null = await api('POST', base, body);
    process.stdout.write(`added\t${data?.column?.id ?? builtinId}\n`);
  } else if (sub === 'rename') {
    const columnId = opts._[2];
    const name = opts._[3];
    if (!columnId || !name) die('wahss column rename COLUMN "New name", for example: wahss column rename ready-for-deploy "Ready to ship"');
    const body = { name };
    assertServerAccepts('columns.rename', body);
    const data: { column?: { id: string; name: string; }; previousId?: string; } | null = await api('PATCH', `${base}/${encodeURIComponent(columnId)}`, body);
    const col = data?.column;
    process.stdout.write(`renamed\t${data?.previousId ?? columnId}\t→ ${col?.id ?? ''}\t${col?.name ?? name}\n`);
    // The id follows the name. Whoever has the old one in a script must hear it now.
    if (col && data?.previousId && col.id !== data.previousId) {
      process.stderr.write(`wahss: the column id is now ${col.id} (was ${data.previousId}) – commands and ops files that use the old id will fail until they are updated.\n`);
    }
  } else if (sub === 'delete') {
    const columnId = opts._[2];
    if (!columnId) die('wahss column delete needs a column: wahss column delete COLUMN. The column must be empty');
    await api('DELETE', `${base}/${encodeURIComponent(columnId)}`);
    process.stdout.write(`deleted\t${normalizeColumnId(columnId)}\n`);
  } else {
    die('wahss column: add | rename | delete');
  }
}

// The list is the same in every project, so this works in any folder.
async function cmdTeam(opts: Opts) {
  const sub = opts._[1];
  if (opts.project !== undefined) die('wahss team does not take --project: the people and agents are the same in every project. Nothing was saved. Run it again without --project');
  await listProjects();
  if (!serverHasTeam) die(`the server is older than wahss team. Nothing was sent. Restart it with: ${restartCommand}`);
  type Row = { id: string; kind: string; name: string | null; };
  type Changed = { member: Row & { builtIn: boolean; }; unread: string[]; gained?: number; moved?: { cards: number; projects: number; }; };
  const sayUnread = (unread: string[]) => {
    if (unread.length) process.stderr.write(`wahss: PLAN.md could not be read in ${unread.join(', ')}, so cards there are not counted\n`);
  };
  if (sub === undefined) {
    const answer: { team: (Row & { cards: number; })[]; unread: string[]; } = await api('GET', '/api/team');
    // Persons first. The built-in ones are always there.
    const team = answer.team.map(({ id, kind, name, cards }) => ({ id, kind, name, cards }))
      .sort((a, b) => Number(b.kind === 'person') - Number(a.kind === 'person'));
    // What the server writes as the author of a comment from here.
    const client = commentClient(process.stdin.isTTY, process.stdout.isTTY, process.env);
    const agent = agentFromEnv(process.env);
    const listed = team.some(m => m.id === agent && m.kind === 'agent');
    const signsAs = client === 'terminal' ? client : agent && listed ? agent : 'code';
    // Not when `code` has a name: with one agent that is enough.
    const hint = agent && signsAs === 'code' && !team.some(m => m.id === agent || (m.id === 'code' && m.name));
    sayUnread(answer.unread);
    if (opts.json) { process.stdout.write(JSON.stringify({ team, signsAs }, null, 2) + '\n'); return; }
    for (const m of team) process.stdout.write(`${m.id}\t${m.kind}\t${m.name ?? '-'}\t${plural(m.cards, 'card')}\n`);
    process.stderr.write(`wahss: comments from here are signed ${signsAs}${hint ? `. To sign as ${agent}: wahss team add agent NAME --id ${agent}` : ''}\n`);
  } else if (sub === 'add') {
    const [kind, name] = opts._.slice(2);
    if ((kind !== 'person' && kind !== 'agent') || !name) die('wahss team add person|agent "Name" [--id ID], for example: wahss team add agent Codex');
    const id = requireStringFlag(opts, 'id');
    if (id === '') die('--id needs a value. Leave it out to make the id from the name.');
    const body = { kind, name, ...(id === undefined ? {} : { id }) };
    assertServerAccepts('team.create', body);
    const { member, unread, gained }: Changed = await api('POST', '/api/team', body);
    process.stdout.write(`added\t${member.id}\t${member.kind}\t${member.name}\n`);
    if (gained) process.stderr.write(`wahss: ${plural(gained, 'card')} already had the id and now ${gained === 1 ? 'belongs' : 'belong'} to ${member.name}, Done included\n`);
    sayUnread(unread);
  } else if (sub === 'rename') {
    const [who, name] = opts._.slice(2);
    if (!who || !name) die('wahss team rename WHO "New name", for example: wahss team rename human "Robin"');
    const body = { name };
    assertServerAccepts('team.rename', body);
    const { member }: Changed = await api('PATCH', `/api/team/${encodeURIComponent(who)}`, body);
    process.stdout.write(`renamed\t${member.id}\t→ ${member.name}\n`);
  } else if (sub === 'delete') {
    const who = opts._[2];
    if (!who) die('wahss team delete WHO [--give-to WHO], for example: wahss team delete codex --give-to code');
    const giveTo = requireStringFlag(opts, 'give-to');
    if (giveTo !== undefined && !giveTo.trim()) die('--give-to needs a value: the id or the name of the one who gets the cards.');
    const body = giveTo === undefined ? undefined : { giveTo };
    if (body) assertServerAccepts('team.delete', body);
    const { member, unread, moved }: Changed = await api('DELETE', `/api/team/${encodeURIComponent(who)}`, body);
    process.stdout.write(`deleted\t${member.builtIn ? `the name of ${member.id}` : member.id}\n`);
    if (moved?.cards) process.stderr.write(`wahss: ${plural(moved.cards, 'card')} in ${plural(moved.projects, 'project')} now ${moved.cards === 1 ? 'belongs' : 'belong'} to ${giveTo}\n`);
    sayUnread(unread);
  } else {
    die('wahss team: add | rename | delete');
  }
}

async function cmdBegin(opts: Opts) {
  const rawId = opts._[1];
  if (!rawId) die('wahss begin CARD-ID [--reason "..."] [--ttl 30]');
  const project = await resolveProject(opts.project);
  const body: Record<string, any> = {
    project: project.name,
    cardId: rawId,
    locker: requireStringFlag(opts, 'locker') || `cli@${process.pid}`,
    reason: requireStringFlag(opts, 'reason') || '',
  };
  const wantedTtl = requireIntFlag(opts, 'ttl');
  if (wantedTtl !== undefined) body.ttlSeconds = wantedTtl;
  assertServerAccepts('lock.create', body);
  const { data, id: cardId } = await callWithCardId(project, rawId, { write: true }, (id, allowUnknown) =>
    api('POST', '/api/lock', { ...body, cardId: id }, { allowUnknownCard: allowUnknown }));
  const lock = data?.lock;
  if (!lock) die('the server returned no lock');
  // Without the record, this lock would stop our own next commands. Better to release it and fail.
  if (!writeActiveLock({ lockId: lock.lockId, project: project.name, cardId })) {
    // fetch and not api(), which stops the command on an error: the message below must be shown
    // also when the server has gone away.
    try {
      await fetch(`${BASE_URL}/api/lock/${encodeURIComponent(lock.lockId)}`, { method: 'DELETE', redirect: 'error' });
    } catch { /* the lock ends when its time is out */ }
    die(
      `the lock could not be recorded in ${LOCK_FILE || '(empty WAHSS_LOCK_FILE)'}, so it was released again. `
      + `Your own commands would have been stopped by it. Check that the file can be written.`,
    );
  }
  const ttl = Math.max(0, Math.round((lock.expiresAt - Date.now()) / 1000));
  process.stdout.write(`${lock.lockId}\t${cardId}\tTTL ${ttl}s\n`);
}

// `wahss begin` also takes the title of the card, so `end` must too.
async function isTitleOf(active: { project: string; cardId: string; }, raw: string): Promise<boolean> {
  try {
    const r = await fetch(`${BASE_URL}/api/board/${encodeURIComponent(active.project)}`, { headers: { 'X-Wahss-Client': 'cli' }, redirect: 'error' });
    const board: { columns?: { cards?: { id: string; title: string; }[]; }[]; } = await r.json();
    return matchCardRef((board.columns || []).flatMap(c => c.cards || []), raw, { write: true }).id === active.cardId;
  } catch { return false; }
}

async function cmdEnd(opts: Opts) {
  const active = readActiveLock();
  // The lock is in the file, so an id here can only be compared with it. For another card the
  // command stops: exit 0 would confirm something that did not happen.
  const wantedCard = opts._[1];
  if (wantedCard && active?.cardId && wantedCard !== active.cardId && !(await isTitleOf(active, wantedCard))) {
    die(
      `your lock is on ${active.cardId}, not on ${wantedCard} (from ${LOCK_FILE || '(empty WAHSS_LOCK_FILE)'}). `
      + `Run wahss end without an id to release it.`,
    );
  }
  if (!active?.lockId) {
    process.stdout.write(
      `you have no lock (there is no ${LOCK_FILE || '(empty WAHSS_LOCK_FILE)'})`
      + (wantedCard ? `. ${wantedCard} was not used: wahss end takes no card id` : '')
      + '\n',
    );
    return;
  }
  await api('DELETE', `/api/lock/${encodeURIComponent(active.lockId)}`);
  clearActiveLock();
  process.stdout.write(`released\t${active.lockId}\t${active.cardId}\n`);
}

async function main() {
  const raw = parseArgs(process.argv.slice(2));
  // Before normaliseFlags, which could hide such a key behind the name of a real option.
  rejectMisparsedPositionals(raw);
  const opts = normaliseFlags(raw);
  // These are for api(), and no command reads them.
  commandStart = Date.now();
  pauseWaitDeadline = Date.now() + PAUSE_DEFAULT_WAIT_MS;
  if (opts.wait) {
    runtimeFlags.wait = true;
    waitDeadline = Date.now() + WAIT_TIMEOUT_MS;
    pauseWaitDeadline = Date.now() + PAUSE_WAIT_MAX_MS;
    delete opts.wait;
  }
  runtimeFlags.json = opts.json === true;
  if (opts.force) { runtimeFlags.force = true; delete opts.force; }
  if (opts['no-lock']) { runtimeFlags.noLock = true; delete opts['no-lock']; }
  if (opts.version) {
    process.stdout.write(`wahss ${cliVersion()}\n`);
    process.exit(0);
  }
  const cmd = opts._[0];
  if (opts.help || opts.h || cmd === '-h') usage(0);
  if (!cmd) usage();
  // Any other command would ignore it, and write.
  if (opts.check !== undefined && cmd !== 'apply') {
    die(`only wahss apply has --check, not wahss ${cmd}. Nothing was saved.`);
  }
  const unused = cmd === 'apply' ? null : unusedInput(opts._, opts, parsed, looksLikeCheck);
  if (unused?.warn) process.stderr.write(`wahss: ${unused.error}\n`);
  else if (unused) die(`${unused.error} Nothing was saved.`);
  switch (cmd) {
    case 'add':      return cmdAdd(opts);
    case 'related':  return cmdRelated(opts);
    case 'search':   return cmdSearch(opts);
    case 'apply':    return cmdApply(opts);
    case 'move':     return cmdMove(opts);
    case 'edit':     return cmdEdit(opts);
    case 'comment':  return cmdComment(opts);
    case 'checklist': return cmdChecklist(opts);
    case 'delete':   return cmdDelete(opts);
    case 'archive':  return cmdArchive(opts);
    case 'list':     return cmdList(opts);
    case 'show':     return cmdShow(opts);
    case 'history':  return cmdHistory(opts);
    case 'projects': return cmdProjects(opts);
    case 'header':   return cmdHeader(opts);
    case 'doc-title': return cmdDocTitle(opts);
    case 'init':     return cmdInit(opts);
    case 'pause':    return cmdPause(opts);
    case 'resume':   return cmdResume(opts);
    case 'repair':   return cmdRepair(opts);
    case 'prune-archive': return cmdPruneArchive(opts);
    case 'column':   return cmdColumn(opts);
    case 'team':     return cmdTeam(opts);
    case 'begin':    return cmdBegin(opts);
    case 'end':      return cmdEnd(opts);
    default:         die(`unknown command: ${cmd}\nSee the commands with: wahss --help`);
  }
}

main().catch(e => die(e.message || String(e)));
