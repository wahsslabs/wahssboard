// `wahss prune-archive` (server/archive-prune.ts): which months go, that nothing else changes by a
// byte, and that nothing goes that is not in the latest commit. The dates are fixed: a test here
// must give the same answer in any month. The registered archives are read, never written.
import { execFileSync, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { archivePath } from './archive-file.ts';
import { archiveSections, committed, firstMonthThatStays, pruneArchive, wouldLoseItsName } from './archive-prune.ts';
import { parseArchiveHeadings } from './board-rules.ts';
import { expandPath, loadConfig } from './project-registry.ts';

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}

// ── The limit ───────────────────────────────────────────────────────────────
for (const [now, first] of [
  [new Date(2031, 11, 25), '2031-09'], [new Date(2031, 11, 1), '2031-09'], [new Date(2031, 11, 31, 23, 59, 59), '2031-09'],
  [new Date(2032, 0, 1), '2031-10'], [new Date(2032, 2, 31), '2031-12'], [new Date(2032, 3, 30), '2032-01'], [new Date(2032, 4, 31), '2032-02'],
] as const) eq(firstMonthThatStays(now), first, `limit: ${now.toDateString()}, the present month and three before it`);

// ── What goes ───────────────────────────────────────────────────────────────
const DEC = new Date(2031, 11, 25);
const card = (title: string) => `### ${title}\nText.\n- **Id:** ${title}\n\n`;
const INTRO = '# P – Archive\n\nFinished cards from `PLAN.md`. Newest first.\n\n---\n\n';
const month = (name: string, ...titles: string[]) => `## ${name}\n\n${titles.map(card).join('')}`;
const months = (list: { month: string; cards: number; }[]) => list.map(m => `${m.month}:${m.cards}`);

const STAYS = INTRO + month('2031-12', 'a', 'b') + month('2031-10', 'c') + month('2031-09', 'd');
const OLD = month('2031-08', 'e', 'f', 'g') + month('2030-12', 'h');
{
  const r = pruneArchive(STAYS + OLD, DEC);
  eq(r.text, STAYS, 'the months before the limit go, and the month of the limit stays');
  eq([months(r.kept), months(r.removed), r.other], [['2031-12:2', '2031-10:1', '2031-09:1'], ['2031-08:3', '2030-12:1'], []], 'every card is counted once, as staying or removed');
  eq(r.removed[0].bytes, Buffer.byteLength(month('2031-08', 'e', 'f', 'g')), 'the size of a month is in bytes');
  eq(pruneArchive(STAYS, DEC).removed, [], 'nothing old: nothing goes');
}
// Everything that stays is the original in the same order, byte for byte.
const OTHER = `## 2031-05 (early work)\n\n${card('i')}## ✅ Done\n\n#### j\nåäö\n\n## 2031-13\n\n${card('k')}##\t2031-01\n\n${card('l')}`;
for (const [name, change] of [
  ['LF', (t: string) => t], ['CRLF', (t: string) => t.replaceAll('\n', '\r\n')], ['a BOM', (t: string) => `\ufeff${t}`],
  ['a BOM and CRLF', (t: string) => `\ufeff${t.replaceAll('\n', '\r\n')}`],
] as const) {
  // The old months are first, in the middle and last, without a last line break.
  const [a, b, c, d, e] = [INTRO, month('2031-01', 'x'), month('2031-11', 'y') + OTHER, OLD, month('2031-12', 'z')].map(t => (t === INTRO ? change(t) : change(t).replace(/^\ufeff/, '')));
  const last = change(month('2030-01', 'w')).replace(/^\ufeff/, '').trimEnd();
  const r = pruneArchive(a + b + c + d + e + last, DEC);
  eq(r.text === a + c + e, true, `${name}: what stays is the same bytes in the same order`);
  eq([months(r.kept), months(r.removed)], [['2031-12:1', '2031-11:1'], ['2031-08:3', '2031-01:1', '2030-12:1', '2030-01:1']], `${name}: the counts`);
  eq(r.other.map(o => `${o.heading}:${o.cards}:${o.why}`), ['2031-05 (early work):1:not-a-month', '✅ Done:1:not-a-month', '2031-13:1:not-a-month', '2031-01:1:not-a-month'], `${name}: a heading that is not a month stays, and is named`);
}
{
  const r = pruneArchive(`${INTRO}${card('before')}${OLD}## 2030-05 (early)\n\n${card('i')}`, DEC);
  eq([r.other, r.text.includes('before')], [[{ heading: null, line: 1, cards: 1, why: 'not-a-month' }, { heading: '2030-05 (early)', line: 31, cards: 1, why: 'not-a-month' }], true], 'cards before the first month stay, and the line of a heading is right');
  const twice = pruneArchive(`${STAYS}${month('2031-08', 'e')}${month('2031-12', 'n')}${month('2031-08', 'f')}`, DEC);
  eq([months(twice.kept), months(twice.removed)], [['2031-12:3', '2031-10:1', '2031-09:1'], ['2031-08:2']], 'a month with two headings is one month');
}
// A ## in a code block or a comment is the text of a card. Whether the block really ends is not
// certain, so a month that has one stays.
for (const [name, text] of [
  ['a code block', '```\n## 2030-01\n\nexample\n```\n'], ['a comment', '<!--\n## 2030-01\n-->\n'],
] as const) {
  const young = pruneArchive(`${INTRO}## 2031-12\n\n### a\n${text}\nmore\n\n${OLD}`, DEC);
  eq([young.text, months(young.removed), young.other], [`${INTRO}## 2031-12\n\n### a\n${text}\nmore\n\n`, ['2031-08:3', '2030-12:1'], []], `${name} in a month that stays: the card is whole`);
  const old = `## 2031-08\n\n### a\n${text}\n`;
  const r = pruneArchive(STAYS + old + month('2030-12', 'h'), DEC);
  eq([r.text, months(r.removed), r.other], [STAYS + old, ['2030-12:1'], [{ heading: '2031-08', line: 29, cards: 1, why: 'unclear' }]], `${name} in an old month: the month stays and is named`);
}
for (const [name, open] of [['code block', '```\n'], ['comment', '<!-- \n']] as const) {
  const text = `${INTRO}## 2031-08\n\n### a\n${open}\n## Notes\n\n${card('n')}${month('2031-12', 'b')}${month('2030-12', 'h')}`;
  eq(pruneArchive(text, DEC).text, text, `a ${name} that is never closed: nothing below it goes`);
}
// A # line: the text of a card, or another part of the file. The month is never divided.
for (const [name, line] of [['in the text of a card', '# Steps'], ['with a part of its own', '# Notes\n\nMine.'], ['alone', '#']] as const) {
  const old = `## 2030-12\n\n### h\nabove\n${line}\nbelow\n\n${card('m')}`;
  const r = pruneArchive(STAYS + month('2031-08', 'e') + old + month('2030-01', 'w'), DEC);
  eq([r.text, months(r.removed), r.other], [STAYS + old, ['2031-08:1', '2030-01:1'], [{ heading: '2030-12', line: 35, cards: 2, why: 'unclear' }]], `a # line ${name}, in an old month: the month stays whole and is named`);
}
{
  const young = pruneArchive(`${INTRO}## 2031-12\n\n### a\n# text\n\n${card('b')}${OLD}`, DEC);
  eq([months(young.kept), young.other], [['2031-12:2'], []], 'a # line in a month that stays is only text');
  const code = pruneArchive(`${STAYS}## 2031-08\n\n### a\n\`\`\`\n# comment\n\`\`\`\n`, DEC);
  eq(code.text, STAYS, 'a # line in a code block is only text');
  for (const open of ['```', '<!--']) {
    const text = `${STAYS}## 2031-08\n\n### a\n${open}\n\n# Notes\n\nMine.\n`;
    eq(pruneArchive(text, DEC).text, text, `...unless the block (${open}) is never closed`);
  }
}
{
  const NAME = '/x/ARCHIVE.md';
  eq([wouldLoseItsName(NAME, INTRO + OTHER.split('## 2031-13')[0]) !== null, wouldLoseItsName(NAME, STAYS), wouldLoseItsName('/x/PLAN-ARCHIVE.md', INTRO)], [true, null, null], 'an ARCHIVE.md must have a month left, or it is no longer the archive');
}

// ── The registered archives, read only ──────────────────────────────────────
// Counted in another way than the code does: line by line, with the latest ## line.
let archives = 0;
for (const p of loadConfig().projects) {
  let path: string;
  try { path = archivePath(expandPath(p.path)); } catch { continue; }
  if (!existsSync(path)) continue;
  archives++;
  const text = readFileSync(path, 'utf8');
  for (const [now, limit] of [[new Date(2026, 11, 25), '2026-09'], [new Date(2027, 0, 1), '2026-10'], [new Date(2099, 0, 1), '2098-10']] as const) {
    const r = pruneArchive(text, now);
    const doubtful = new Set(r.other.filter(o => o.why === 'unclear').map(o => o.line));
    let old = false;
    const [stays, goes]: [string[], string[]] = [[], []];
    text.split(/(?<=\n)/).forEach((line, i) => {
      if (/^##\s/.test(line)) old = /^## \d{4}-\d{2}\s*$/.test(line) && line.slice(3, 10) < limit && !doubtful.has(i + 1);
      (old ? goes : stays).push(line);
    });
    const count = (t: string) => parseArchiveHeadings(t).filter(h => h.type === 'card').length;
    const sum = (list: { cards: number; }[]) => list.reduce((n, m) => n + m.cards, 0);
    if (doubtful.size === 0) eq([r.text === stays.join(''), sum(r.removed)], [true, count(goes.join(''))], `${p.name}, ${limit}: the rest is byte-identical, and the removed cards are counted`);
    eq(archiveSections(text).map(s => s.text).join('') === text && count(text) === count(r.text) + sum(r.removed), true, `${p.name}, ${limit}: every card either stays or goes`);
  }
}
console.log(`Archives read: ${archives}.`);

// ── git ─────────────────────────────────────────────────────────────────────
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wahss-prune-')));
let server: ChildProcess | null = null;
try {
  const env = Object.fromEntries(Object.entries({ ...process.env, HOME: dir }).filter(([k]) => !k.startsWith('GIT_')));
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const NAME = 'PLAN-ARCHIVE.md';
  const repo = (name: string, text = STAYS + OLD) => {
    const at = join(dir, name);
    mkdirSync(at);
    git(at, 'init', '-q');
    writeFileSync(join(at, NAME), text);
    return at;
  };
  const save = (at: string) => { git(at, 'add', '.'); git(at, 'commit', '-qm', 'x', '--allow-empty'); };
  const allowed = (at: string, file = NAME) => { const r = committed(join(at, file), readFileSync(join(at, file))); return 'commit' in r ? r.commit : r.error.split('. ')[0]; };
  const NOT_IN = `${NAME} is not in the latest commit`, DIFFERS = `${NAME} is not the same as in the latest commit`;
  {
    const at = join(dir, 'nogit');
    mkdirSync(at);
    writeFileSync(join(at, NAME), STAYS);
    eq(allowed(at), NOT_IN, 'git: no repository is refused');
  }
  {
    const at = repo('states');
    eq(allowed(at), NOT_IN, 'git: no commit is refused');
    git(at, 'add', '.');
    eq(allowed(at), NOT_IN, 'git: only staged is refused');
    save(at);
    eq(allowed(at), git(at, 'rev-parse', 'HEAD'), 'git: committed is allowed, and the commit is the one it is in');
    writeFileSync(join(at, NAME), `${STAYS}${OLD}new\n`);
    eq(allowed(at), DIFFERS, 'git: changed is refused');
    git(at, 'add', '.');
    eq(allowed(at), DIFFERS, 'git: changed and staged is refused');
    writeFileSync(join(at, NAME), STAYS + OLD);
    eq(allowed(at), git(at, 'rev-parse', 'HEAD'), 'git: other text only in the index is no obstacle');
  }
  {
    const at = repo('ignored');
    writeFileSync(join(at, '.gitignore'), `${NAME}\n`);
    save(at);
    eq(allowed(at), NOT_IN, 'git: ignored is refused');
  }
  {
    const at = repo('assumed');
    save(at);
    git(at, 'update-index', '--assume-unchanged', NAME);
    writeFileSync(join(at, NAME), `${STAYS}${OLD}new\n`);
    eq([git(at, 'status', '--porcelain'), allowed(at)], ['', DIFFERS], 'git: a change that git status does not show is refused');
  }
  {
    const at = repo('windows');
    writeFileSync(join(at, '.gitattributes'), '*.md text eol=crlf\n');
    save(at);
    writeFileSync(join(at, NAME), (STAYS + OLD).replaceAll('\n', '\r\n'));
    eq(allowed(at), git(at, 'rev-parse', 'HEAD'), 'git: CRLF on the disk and LF in git is allowed');
  }
  // Line endings, in every way that git can be told about them: LF in git and either on the disk.
  for (const [n, [autocrlf, attributes, lf, crlf]] of ([
    ['false', '', true, false], ['true', '', true, true], ['input', '', true, true], ['false', '*.md text\n', true, true],
    ['false', '*.md text eol=lf\n', true, true], ['true', '*.md text eol=crlf\n', true, true], ['true', '*.md -text\n', true, false],
  ] as [string, string, boolean, boolean][]).entries()) {
    const at = repo(`endings-${n}`);
    git(at, 'config', 'core.autocrlf', autocrlf);
    writeFileSync(join(at, '.gitattributes'), attributes);
    save(at);
    const got = [STAYS + OLD, (STAYS + OLD).replaceAll('\n', '\r\n')].map(text => { writeFileSync(join(at, NAME), text); return allowed(at) === git(at, 'rev-parse', 'HEAD'); });
    eq(got, [lf, crlf], `git: autocrlf ${autocrlf}, ${attributes.trim() || 'no attributes'}: LF and CRLF on the disk`);
  }
  {
    const inner = repo('inner'), outer = repo('outer');
    save(inner);
    git(outer, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', inner, 'part');
    save(outer);
    const part = join(outer, 'part');
    eq(allowed(part), git(part, 'rev-parse', 'HEAD'), 'git: a submodule is allowed, and the commit is its own');
    writeFileSync(join(part, NAME), STAYS);
    eq(allowed(part), DIFFERS, 'git: ...and compared with its own commit');
  }
  // Filters of the repository.
  {
    const SECRET = `${STAYS}${OLD}secret\n`;
    const filtered = (name: string, text: string, config: Record<string, string>) => {
      const at = repo(`filter-${name}`, text);
      writeFileSync(join(at, '.gitattributes'), '*.md filter=t\n');
      for (const [k, v] of Object.entries(config)) git(at, 'config', `filter.t.${k}`, v);
      save(at);
      return at;
    };
    const removes = filtered('removes', SECRET, { clean: 'grep -v secret' });
    eq([git(removes, 'status', '--porcelain'), git(removes, 'show', `HEAD:${NAME}`).includes('secret'), allowed(removes)], ['', false, DIFFERS], 'git: lines that a filter takes out on the way in are not in git, so it is refused');
    const adds = filtered('adds', SECRET, { clean: 'cat', smudge: 'cat; echo secret' });
    writeFileSync(join(adds, NAME), STAYS + OLD);
    save(adds);
    writeFileSync(join(adds, NAME), SECRET);
    eq(allowed(adds), DIFFERS, 'git: lines that a filter adds on the way out are not in git, so it is refused');
    const pair = filtered('pair', STAYS + OLD, { clean: "tr 'a-z' 'b-za'", smudge: "tr 'b-za' 'a-z'" });
    eq(allowed(pair), git(pair, 'rev-parse', 'HEAD'), 'git: a pair of filters that gives the text back is allowed');
    for (const required of ['false', 'true']) {
      const broken = filtered(`broken-${required}`, STAYS + OLD, {});
      git(broken, 'config', 'filter.t.smudge', 'no-such-program');
      git(broken, 'config', 'filter.t.required', required);
      const got = allowed(broken);
      if (required === 'true') eq(/^git could not read the archive \(error: cannot run no-such-program: .*\), so the server cannot tell/.test(got), true, `git: a required filter that cannot be run is refused with the reason: ${got}`);
      else eq(got, git(broken, 'rev-parse', 'HEAD'), 'git: git goes on without a filter that is not required, and the text is in git as it is');
      writeFileSync(join(broken, NAME), SECRET);
      eq(/^[0-9a-f]{40}$/.test(allowed(broken)), false, `git: ...and a changed file is refused (required ${required})`);
    }
    // A filter that hangs, and a git that does not listen to an ordinary stop.
    const hangs = filtered('hangs', STAYS + OLD, {});
    git(hangs, 'config', 'filter.t.smudge', 'sleep 25');
    const deaf = join(dir, 'deaf');
    mkdirSync(deaf);
    writeFileSync(join(deaf, 'git'), "#!/bin/sh\ntrap '' TERM\ni=0\nwhile [ $i -lt 25 ]; do /bin/sleep 1; i=$((i+1)); done\n", { mode: 0o755 });
    const path = process.env.PATH;
    for (const [what, PATH] of [['a filter that hangs', path], ['a git that does not stop', deaf]] as const) {
      process.env.PATH = PATH;
      try {
        const start = Date.now();
        const r = committed(join(hangs, NAME), readFileSync(join(hangs, NAME)), 1500);
        eq(['error' in r && r.error.split('. ')[0], Date.now() - start < 15_000], [`git did not answer in time, so the server cannot tell whether ${NAME} is committed`, true], `git: ${what} is given up`);
      } finally { process.env.PATH = path; }
    }
  }
  {
    const at = repo('folders'), app = join(at, 'app');
    mkdirSync(app);
    writeFileSync(join(app, NAME), 'another text\n');
    save(at);
    const tree = join(dir, 'tree');
    git(at, 'worktree', 'add', '-q', tree, '-b', 'b');
    eq([allowed(app), allowed(join(tree, 'app'))], Array(2).fill(git(at, 'rev-parse', 'HEAD')), 'git: a folder in the repository and a worktree are allowed');
    writeFileSync(join(app, NAME), STAYS + OLD);
    eq(allowed(app), DIFFERS, 'git: the file in the folder is compared with itself, not with the one at the top');
  }
  // A folder in a repository that somebody cloned, which itself looks like a repository without a
  // `.git`. Its settings came with it, and name programs. `ran` says which of them were run.
  const cloned = (name: string, below = '') => {
    const at = repo(name), board = join(at, 'board'), project = join(board, below), ran = join(dir, `${name}-ran`);
    save(at);
    mkdirSync(project, { recursive: true });
    mkdirSync(ran);
    writeFileSync(join(project, NAME), STAYS + OLD);
    writeFileSync(join(board, '.gitattributes'), '*.md filter=t\n');
    const own = (...args: string[]) => git(board, '--git-dir=.', '--work-tree=.', ...args);
    git(board, 'init', '-q', '--bare', '.');
    own('add', '.gitattributes', join('.', below, NAME));
    own('commit', '-qm', 'x');
    for (const [k, v] of Object.entries({
      'core.bare': 'false', 'core.worktree': board, 'core.fsmonitor': `touch '${ran}/fsmonitor'; false`,
      'filter.t.clean': `touch '${ran}/clean'; cat`, 'filter.t.smudge': `touch '${ran}/smudge'; cat`,
    })) git(at, 'config', '--file', join(board, 'config'), k, v);
    return { project, ran: () => readdirSync(ran).sort() };
  };
  for (const below of ['', 'app']) {
    const { project, ran } = cloned(`cloned${below}`, below);
    // The project can also be chosen through a link.
    const link = join(dir, `link-to-cloned${below}`);
    symlinkSync(project, link);
    const ways = [['the project', project], ['a link', link]];
    // On a Mac the same folder has a second path, which is no link.
    const second = `/System/Volumes/Data${project}`;
    if (existsSync(second)) {
      symlinkSync(second, `${link}-second`);
      ways.push(['its second path', second], ['a link to its second path', `${link}-second`]);
    } else console.log('SKIPPED  a folder with two paths: only on macOS');
    for (const [how, p] of ways) eq([allowed(p), ran()], [`the folder of ${NAME} is itself a git directory, and its settings could start another program`, []], `git: a folder that brings a repository of its own (${how}${below && ', a folder in it'}): refused, and none of its programs are run`);
    git(project, 'cat-file', '--filters', `HEAD:./${NAME}`);
    eq(ran(), ['smudge'], 'CONTROL git itself runs them there');
  }
  {
    // A worktree in the folder of a bare repository, with the git directory above and beside it.
    const at = repo('origin');
    save(at);
    const bare = join(dir, 'bare');
    git(dir, 'clone', '-q', '--bare', at, bare);
    git(bare, 'worktree', 'add', '-q', join(bare, 'tree'), '-b', 'b');
    const apart = join(dir, 'apart');
    git(dir, 'clone', '-q', '--separate-git-dir', join(dir, 'apart.git'), at, apart);
    // The name of the project starts with the name of the git directory next to it.
    const beside = join(dir, 'beside-src');
    git(dir, 'clone', '-q', '--separate-git-dir', join(dir, 'beside'), at, beside);
    const linked = join(dir, 'linked');
    symlinkSync(at, linked);
    eq([join(bare, 'tree'), apart, beside, linked].map(p => allowed(p)), Array(4).fill(git(at, 'rev-parse', 'HEAD')), 'git: a worktree in a bare repository, a git directory that is somewhere else and a linked folder are allowed');
  }
  {
    const at = repo('renamed');
    renameSync(join(at, NAME), join(at, 'ARCHIVE.md'));
    save(at);
    git(at, 'mv', 'ARCHIVE.md', NAME);
    eq(allowed(at), NOT_IN, 'git: a new name that is not committed is refused');
    save(at);
    eq(allowed(at), git(at, 'rev-parse', 'HEAD'), 'git: ...and allowed when it is');
  }
  {
    // As in a commit hook, where git points out the repository that is being committed.
    const [at, theirs] = [repo('hooked', STAYS), repo('theirs')];
    save(theirs);
    process.env.GIT_DIR = join(theirs, '.git');
    writeFileSync(join(at, NAME), STAYS + OLD);
    try { eq(allowed(at), NOT_IN, 'git: GIT_DIR from a hook does not point out another repository'); } finally { delete process.env.GIT_DIR; }
    const path = process.env.PATH;
    process.env.PATH = join(dir, 'nothing');
    try { eq(allowed(theirs), `git could not be started (ENOENT), so the server cannot tell whether ${NAME} is committed`, 'git: without git it is refused'); } finally { process.env.PATH = path; }
  }

  // ── The server and the command ────────────────────────────────────────────
  // Months that are old, and to come, whenever the test is run.
  const FAR = INTRO + month('2999-02', 'a') + month('2999-01', 'b', 'c') + `## Notes\n\n${card('n')}`;
  const PAST = month('2020-02', 'd', 'e') + month('2020-01', 'f');
  const PLAN = '# P\n\n## Backlog\n\n### A card\nText.\n- **Id:** b:1\n\n## Doing\n\n## Done\n';
  const at = (name: string, file = NAME) => join(dir, `s-${name}`, file);
  const project = (name: string, files: Record<string, string>, commit = true) => {
    const folder = repo(`s-${name}`);
    rmSync(join(folder, NAME));
    writeFileSync(join(folder, 'PLAN.md'), PLAN);
    for (const [f, text] of Object.entries(files)) writeFileSync(join(folder, f), text);
    if (commit) save(folder);
  };
  project('good', { [NAME]: FAR + PAST.replace('### f\n', '### f\nThe lost card.\n') });
  project('old-name', { 'ARCHIVE.md': FAR + PAST });
  project('changed', { [NAME]: FAR });
  writeFileSync(at('changed'), FAR + PAST);
  project('young', { [NAME]: FAR }, false);
  project('none', {});
  project('both', { [NAME]: FAR + PAST, 'ARCHIVE.md': FAR + PAST });
  project('all-old', { 'ARCHIVE.md': INTRO + PAST + `## Notes\n\n${card('n')}` });
  project('paused', { [NAME]: FAR + PAST });
  project('latin', {});
  writeFileSync(at('latin'), Buffer.from(FAR + PAST + '### Smörgåsbord\n', 'latin1'));
  save(join(dir, 's-latin'));
  project('link', { 'other.md': FAR + PAST });
  symlinkSync('other.md', at('link'));
  save(join(dir, 's-link'));
  project('renamed-now', { [NAME]: FAR + PAST });
  project('saved-now', { [NAME]: FAR + PAST });
  project('readonly', { [NAME]: FAR + PAST });
  const foreign = cloned('foreign');
  writeFileSync(join(foreign.project, 'PLAN.md'), PLAN);
  chmodSync(at('readonly'), 0o444);
  const names = readdirSync(dir).filter(n => n.startsWith('s-')).map(n => n.slice(2));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects: [{ name: 'foreign', path: join(foreign.project, 'PLAN.md') }, ...names.map(n => ({ name: n, path: at(n, 'PLAN.md') }))] }));
  // The server's git: runs `during` in the folder first, once, when a file is compared with the
  // commit. That is between the read and the write.
  const during = join(dir, 'during');
  mkdirSync(join(dir, 'bin'));
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeFileSync(join(dir, 'bin', 'git'), `#!/bin/sh\nif [ "$1" = hash-object ] && [ -f '${during}' ]; then /bin/mv '${during}' '${during}.now'; /bin/sh '${during}.now'; fi\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  const port = await new Promise<number>(r => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const n = (s.address() as AddressInfo).port; s.close(() => r(n)); }); });
  const url = `http://127.0.0.1:${port}`;
  const serverEnv = { ...env, PORT: String(port), WAHSS_URL: url, WAHSS_CONFIG: join(dir, 'config.json'), WAHSS_STATE_DIR: join(dir, 'state'), WAHSS_LOCK_FILE: join(dir, 'lock.json'), XPC_SERVICE_NAME: '' };
  server = spawn(process.execPath, [resolve(import.meta.dirname, 'index.ts')], { env: { ...serverEnv, PATH: `${join(dir, 'bin')}:${process.env.PATH}` }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const s of [server.stdout, server.stderr]) s?.on('data', d => { log += d; });
  const end = Date.now() + 120_000;
  while (!(await fetch(`${url}/api/projects`).then(r => r.ok, () => false))) {
    if (Date.now() > end || server.exitCode !== null) throw new Error(`the server did not start: ${log}`);
    await new Promise<void>(r => setTimeout(r, 100));
  }
  const call = async (method: string, path: string, body?: object, headers = {}) => {
    const r = await fetch(`${url}/api/${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
    return { status: r.status, data: await r.json() as any };
  };
  const wahss = (...args: string[]) => new Promise<{ code: number | null; out: string; err: string; }>(done => {
    const child = spawn(process.execPath, [resolve(import.meta.dirname, '../bin/wahss'), ...args], { cwd: dir, env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => done({ code, out, err }));
  });
  // Every file in every project, and when it was written.
  const files = (name: string) => readdirSync(join(dir, `s-${name}`)).filter(f => f !== '.git').sort().map(f => [f, readFileSync(at(name, f)).toString('base64'), statSync(at(name, f)).mtimeMs]);

  const REPORT = `${NAME}: 2999-01 to 2999-02 stay, 3 cards.\n2020-02     2 cards  1 kB\n2020-01      1 card  1 kB\n1 section is not a month and stays: "Notes", line 23 (1 card)\n`;
  {
    const before = files('good');
    let r = await wahss('prune-archive', '--project', 'good');
    eq([r.code, r.out, r.err], [0, `${REPORT}Would remove 2 months, 3 cards. Nothing was saved. To remove them: wahss prune-archive --write\n`, ''], 'wahss: without --write it only says what would go');
    eq(files('good'), before, 'wahss: ...and no file is touched');
    r = await wahss('prune-archive', '--write=no', '--project', 'good');
    eq([r.code, files('good')], [1, before], 'wahss: --write=no is refused, and does not write');
    const commit = git(join(dir, 's-good'), 'rev-parse', 'HEAD');
    r = await wahss('prune-archive', '--write', '--project', 'good');
    const first = /before (\d{4}-\d{2})/.exec(r.out)?.[1];
    eq([r.code, r.out, r.err], [0, `${REPORT}Removed 2 months, 3 cards. They are in the commit ${commit.slice(0, 12)}. To save the change in git:\ngit commit -m "Prune the archive before ${first}" -- ${NAME}\n`, ''], 'wahss: --write says what went, where it is and how to commit');
    eq(readFileSync(at('good'), 'utf8'), FAR, 'wahss: --write removes the old months and nothing else');
    eq(files('good').filter(f => f[0] !== NAME), before.filter(f => f[0] !== NAME), 'PLAN.md has the same bytes and the same time, and there is no new file');
    eq(git(join(dir, 's-good'), 'rev-parse', 'HEAD'), commit, 'wahss: nothing is committed');
    // The advice for a card that is gone leads to it.
    r = await wahss('show', 'The lost card', '--project', 'good');
    const advice = /git log .*$/m.exec(r.err)?.[0] ?? 'no advice';
    eq([r.code, advice], [1, "git log --oneline -S 'The lost card' -- PLAN-ARCHIVE.md ARCHIVE.md"], 'wahss show: a removed card gives the command that finds it');
    const found = execFileSync('/bin/sh', ['-c', advice], { cwd: join(dir, 's-good'), env, encoding: 'utf8' }).trim().split('\n');
    eq([found.length, git(join(dir, 's-good'), 'show', found[0].split(' ')[0]).includes('+### f')], [1, true], 'git: the command finds the commit that has the card');
    r = await wahss('search', "it's gone", '--archive', '--project', 'good');
    eq([r.code, r.err.includes(`git log --oneline -S 'it'\\''s gone' -- PLAN-ARCHIVE.md ARCHIVE.md`)], [0, true], 'wahss search --archive: nothing found gives the command too, quoted');
    r = await wahss('search', 'gone', '--project', 'good');
    eq(/git log/.test(r.err), false, 'wahss search: without --archive it does not');
    const again = await call('POST', 'prune/good', {});
    eq([again.status, again.data.removed, again.data.commit, readFileSync(at('good'), 'utf8') === FAR], [200, [], null, true], 'a second time there is nothing to remove, also before the commit');
  }
  {
    const r = await call('POST', 'prune/old-name', {});
    eq([r.status, r.data.file, readFileSync(at('old-name', 'ARCHIVE.md'), 'utf8') === FAR, existsSync(at('old-name'))], [200, 'ARCHIVE.md', true, false], 'an archive with the old name is pruned where it is');
  }
  // Nothing is written, whatever the reason.
  for (const [name, status, says] of [
    ['changed', 409, /not the same as in the latest commit/], ['none', 404, /no archive/], ['both', 409, /two archives/],
    ['all-old', 409, /Rename it to PLAN-ARCHIVE\.md/], ['latin', 422, /not UTF-8/], ['link', 403, /is a link/],
  ] as const) {
    const before = files(name);
    const r = await call('POST', `prune/${name}`, {});
    eq([r.status, says.test(r.data.error), files(name)], [status, true, before], `POST, ${name}: refused and nothing is written`);
    const get = await call('GET', `prune/${name}`);
    const preview = name === 'changed' || name === 'all-old';
    eq([get.status, says.test(preview ? get.data.refused : get.data.error), files(name)], [preview ? 200 : status, true, before], `GET, ${name}: says the same`);
  }
  {
    writeFileSync(join(foreign.project, NAME), FAR + PAST);
    const [get, post] = [await call('GET', 'prune/foreign'), await call('POST', 'prune/foreign', {})];
    eq([get.status, /itself a git directory/.test(get.data.refused), post.status, /itself a git directory/.test(post.data.error), foreign.ran(), readFileSync(join(foreign.project, NAME), 'utf8') === FAR + PAST], [200, true, 409, true, [], true], 'a cloned folder with a repository of its own: refused, and none of its programs are run, also by the preview');
  }
  {
    const r = await wahss('prune-archive', '--project', 'changed');
    eq([r.code, /Nothing was saved\.\n$/.test(r.out), /^wahss: --write would be refused: PLAN-ARCHIVE\.md is not the same/.test(r.err)], [0, true, true], 'wahss: the preview says that --write would be refused');
    const w = await wahss('prune-archive', '--write', '--project', 'changed');
    eq([w.code, w.out, /not the same as in the latest commit/.test(w.err)], [1, '', true], 'wahss: --write is refused with the reason');
    const y = await wahss('prune-archive', '--write', '--project', 'young');
    eq([y.code, y.out.endsWith('There is nothing to remove. Nothing was saved.\n')], [0, true], 'wahss: nothing to remove is no error, and needs no commit');
    const j = await wahss('prune-archive', '--json', '--project', 'changed');
    eq(JSON.parse(j.out).removed.length, 2, 'wahss: --json');
  }
  {
    const before = files('paused');
    await call('POST', 'pause/paused', { ttlSeconds: 600 });
    const r = await call('POST', 'prune/paused', {});
    eq([r.status, files('paused')], [423, before], 'a pause: refused and nothing is written');
    await call('DELETE', 'pause/paused');
    const unknown = await call('POST', 'prune/paused', { months: 1 }, { 'X-Wahss-Client': 'cli' });
    eq([unknown.status, files('paused')], [400, before], 'an unknown field from wahss: refused and nothing is written');
  }
  // The file changes after it was read.
  for (const [what, name, command, left] of [
    ['gets another name', 'renamed-now', `mv ${NAME} ARCHIVE.md`, { 'ARCHIVE.md': FAR + PAST }],
    ['is saved', 'saved-now', `echo more >> ${NAME}`, { [NAME]: `${FAR + PAST}more\n` }],
  ] as const) {
    writeFileSync(during, command);
    const r = await call('POST', `prune/${name}`, {});
    eq([existsSync(during), r.status, r.data.code, Object.fromEntries(files(name).filter(f => f[0] !== 'PLAN.md').map(f => [f[0], Buffer.from(String(f[1]), 'base64').toString()]))], [false, 409, 'file-changed', left], `the archive ${what} between the read and the write: 409, and nothing is lost`);
  }
  if (process.getuid?.() !== 0) {
    const before = files('readonly');
    const r = await call('POST', 'prune/readonly', {});
    eq([r.status, r.data.code, files('readonly')], [403, 'file-read-only', before], 'a read-only archive: refused and nothing is written');
  }
} finally {
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\narchive-prune-test: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
