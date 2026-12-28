// `wahss prune-archive`: takes the old months out of the archive. The present month and the
// three before it stay.
//
// What is removed must be possible to find again, so nothing is removed unless the file is in
// the latest commit exactly as it is on the disk. `committed` is the only check of that.
//
// Only whole months are removed, and what stays is not changed by a single byte. Whatever is not
// clearly a month stays too.
import { spawnSync } from 'node:child_process';
import { basename, dirname } from 'node:path';
import { hasMonth, isOldName } from './archive-file.ts';
import { parseArchiveHeadings } from './board-rules.ts';
import { fenceMask } from './checklist-line.ts';
import { commentMask } from './parser.ts';
import { isFolderIn } from './project-file.ts';

/** How many months before the present one stay. */
const MONTHS_BEFORE = 3;

/** A heading and what is under it, or what is before the first one (`heading` is null). */
export type Section = { heading: string | null; line: number; text: string; month: string | null; doubtful: boolean; };

// A `##` in a code block or an HTML comment is part of the card it is in. It may also be a real
// month below a block that was never closed. A `#` line can also be either: the text of a card, or
// another part that somebody has put below the archive. A month is never divided on a guess, so
// the section is doubtful, and stays whole.
export function archiveSections(text: string): Section[] {
  // With the line endings kept, so that the sections together are the text again.
  const lines = text.split(/(?<=\n)/);
  const bare = lines.map(l => l.replace(/\r?\n$/, ''));
  const { mask, unclosed } = commentMask(bare);
  // One line more, to see if the last block is closed.
  const fenced = fenceMask([...bare, '']);
  const sections: Section[] = [];
  let current: Section = { heading: null, line: 1, text: '', month: null, doubtful: false };
  lines.forEach((line, i) => {
    const inBlock = mask[i] || fenced[i];
    const level = /^(##?)(?:\s|$)/.exec(bare[i])?.[1];
    if (level === '##' && !inBlock) {
      sections.push(current);
      const month = /^## (\d{4}-(?:0[1-9]|1[0-2]))[ \t]*$/.exec(bare[i])?.[1] ?? null;
      current = { heading: bare[i].slice(2).trim(), line: i + 1, text: '', month, doubtful: false };
    } else if (level === (inBlock ? '##' : '#')) current.doubtful = true;
    current.text += line;
  });
  // What is below a block that is never closed can be anything.
  if (unclosed || fenced[lines.length]) current.doubtful = true;
  return [...sections, current];
}

export function firstMonthThatStays(now: Date): string {
  const d = new Date(now.getFullYear(), now.getMonth() - MONTHS_BEFORE, 1);
  return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export type MonthCount = { month: string; cards: number; bytes: number; };
export type Pruned = {
  /** The archive without the old months. */
  text: string;
  first: string;
  removed: MonthCount[];
  kept: MonthCount[];
  /** Old text that stays, since it is not clearly a month. */
  other: { heading: string | null; line: number; cards: number; why: 'not-a-month' | 'unclear'; }[];
};

const cardsIn = (text: string) => parseArchiveHeadings(text).filter(h => h.type === 'card').length;

function countMonths(sections: Section[]): MonthCount[] {
  const months = new Map<string, MonthCount>();
  for (const { month, text } of sections) {
    if (month === null) continue;
    const m = months.get(month) ?? { month, cards: 0, bytes: 0 };
    months.set(month, { month, cards: m.cards + cardsIn(text), bytes: m.bytes + Buffer.byteLength(text) });
  }
  return [...months.values()].sort((a, b) => (a.month < b.month ? 1 : -1));
}

export function pruneArchive(text: string, now: Date): Pruned {
  const first = firstMonthThatStays(now);
  const sections = archiveSections(text);
  const isOld = (s: Section) => s.month !== null && s.month < first;
  const goes = (s: Section) => isOld(s) && !s.doubtful;
  const stays = sections.filter(s => !goes(s));
  return {
    text: stays.map(s => s.text).join(''),
    first,
    removed: countMonths(sections.filter(goes)),
    kept: countMonths(stays.filter(s => !isOld(s))),
    // The introduction is only worth a word when there are cards in it.
    other: stays.map(s => ({ heading: s.heading, line: s.line, cards: cardsIn(s.text), why: isOld(s) ? 'unclear' as const : 'not-a-month' as const, s }))
      .filter(o => isOld(o.s) || (o.s.month === null && (o.heading !== null || o.cards > 0)))
      .map(({ s: _, ...o }) => o),
  };
}

/** For each call. The server does nothing else meanwhile. */
const GIT_TIMEOUT_MS = 10_000;

// Runs git, and throws an error with a sentence that says why it could not be done.
function runGit(folder: string, args: string[], timeout: number, input?: Buffer): Buffer {
  // From a commit hook, GIT_DIR and GIT_INDEX_FILE would point at another repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
  // SIGKILL: a program that does not listen to anything else would keep the server waiting.
  const r = spawnSync('git', args, { cwd: folder, env, input, timeout, killSignal: 'SIGKILL', maxBuffer: 1024 ** 3 });
  if (r.error) {
    const code = (r.error as NodeJS.ErrnoException).code;
    throw Object.assign(new Error(code === 'ETIMEDOUT' ? 'git did not answer in time' : `git could not be started (${code})`), { started: false });
  }
  if (r.status !== 0) {
    const said = r.stderr.toString().trim().split('\n')[0];
    throw Object.assign(new Error(`git could not read the archive (${said || `exit code ${r.status}`})`), { started: true });
  }
  return r.stdout;
}

/**
 * Is the file in the latest commit with exactly these bytes? Then the commit, or else why not.
 *
 * Not `git status`: it can be told to leave a file out (assume-unchanged). Two comparisons, since
 * a repository can have filters that change the text on its way in and out of git:
 *
 *   - What git would put on the disk is what is there. Otherwise a filter that takes lines out on
 *     the way in could hide lines that are nowhere in git. Windows line endings are no difference.
 *   - What git would save is what it has. Otherwise a filter that adds lines on the way out could
 *     make them look saved.
 *
 * Never when the folder is in the git directory itself, instead of beside or below a `.git`. A
 * folder in a cloned repository can have the files that git looks for (HEAD, objects, refs) and a
 * config of its own, and git would run the programs in it. A clone never brings a `.git`, so every
 * other git directory was made by the user's own git: also that of a worktree or a submodule, which
 * is somewhere else. git is asked, so that nothing here has to know how it searches.
 * `safe.bareRepository` does the same, but git before 2.38 does not know it, and says nothing about
 * that.
 */
export function committed(path: string, bytes: Buffer, timeoutMs = GIT_TIMEOUT_MS): { commit: string; } | { error: string; } {
  const file = basename(path);
  const git = (args: string[], input?: Buffer) => runGit(dirname(path), args, timeoutMs, input);
  const no = (why: string) => ({ error: `${why}. Nothing was removed. What is removed from the archive must be in git, so that it can be found again` });
  const cannotTell = (e: any) => no(`${e.message}, so the server cannot tell whether ${file} is committed`);
  let head: string;
  try {
    // First, and on its own: this call reads no objects, which can start a program too.
    const gitDirectory = git(['rev-parse', '--absolute-git-dir']).toString().replace(/\n$/, '');
    if (isFolderIn(dirname(path), gitDirectory)) return no(`the folder of ${file} is itself a git directory, and its settings could start another program`);
  } catch (e) { return e.started ? no(`${file} is not in the latest commit. Commit it first`) : cannotTell(e); }
  // Both from one call, so that they are about the same commit.
  try { head = git(['rev-parse', 'HEAD', `HEAD:./${file}`]).toString(); } catch (e) {
    return e.started ? no(`${file} is not in the latest commit. Commit it first`) : cannotTell(e);
  }
  const [commit, blob] = head.trim().split('\n');
  const lines = (b: Buffer) => b.toString('latin1').replaceAll('\r\n', '\n');
  try {
    const onDisk = lines(git(['cat-file', '--filters', `${commit}:./${file}`])) === lines(bytes);
    const saved = git(['hash-object', '--stdin', '--path', file], bytes).toString().trim() === blob;
    return onDisk && saved ? { commit } : no(`${file} is not the same as in the latest commit. Commit it first`);
  } catch (e) { return cannotTell(e); }
}

/**
 * Why the old name must be changed first, or null. ARCHIVE.md is recognized by its months, so
 * without any it would no longer be the archive, and what stays in it would disappear from the
 * board.
 */
export function wouldLoseItsName(path: string, text: string): string | null {
  if (!isOldName(path) || hasMonth(Buffer.from(text))) return null;
  return 'every month in ARCHIVE.md is old, and without a month Wahssboard does not know the file. Nothing was removed. Rename it to PLAN-ARCHIVE.md and commit that first';
}
