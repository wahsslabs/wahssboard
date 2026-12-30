// The archive (server/archive-file.ts): which file it is, with the name from this version or
// from earlier ones, and its text when it is new or already exists, in English or in Swedish. The
// expected texts are written by hand. The registered projects' own archives are read, never
// written.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { addToArchive, appendCardToArchive, archivePath, newArchive } from './archive-file.ts';
import { ProjectFileError, createProjectFile, readProjectVersion, replaceProjectFile } from './project-file.ts';
import { loadConfig, expandPath } from './project-registry.ts';
import { publicDoc } from '../tools/package/public-docs.ts';

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}

const JAN = new Date(2031, 0, 5);
const BACKLOG = { id: 'backlog', name: 'Backlog' };
const DONE = { id: 'done', name: 'Done' };
const CARD = '### New\n<!-- kept -->\nText.\n- **Id:** n-1\n\n---\n';
const BODY = '<!-- kept -->\nText.\n- **Id:** n-1';

// ── The same card again ──
{
  // The plan could not be written after the first attempt, so the card comes again.
  const once = addToArchive(addToArchive('# P\n\n---\n', 'P', CARD, BACKLOG, JAN), 'P', '### Later\n- **Id:** n-2\n', DONE, JAN);
  eq(addToArchive(once, 'P', CARD, BACKLOG, JAN), once, 'the same card in the same month is there once, also when another came after it');
  eq(addToArchive(once.trimEnd(), 'P', CARD, BACKLOG, JAN), once.trimEnd(), '...and when it is last in the file');
  for (const [what, raw, from, now] of [['another text', CARD.replace('Text.', 'More.'), BACKLOG, JAN], ['another column', CARD, DONE, JAN], ['another month', CARD, BACKLOG, new Date(2031, 1, 5)]] as const) {
    eq(addToArchive(once, 'P', raw, from, now).split('- **Id:** n-1\n').length - 1, 2, `${what}: it is added`);
  }
  const longer = addToArchive(null, 'P', CARD.replace('n-1\n\n---\n', 'n-1\n\nMore text.\n'), DONE, JAN);
  eq(addToArchive(longer, 'P', CARD, DONE, JAN).split('- **Id:** n-1\n').length - 1, 2, 'a card with more text is another version: both are kept');
  const february = addToArchive(once, 'P', '### In February\n- **Id:** n-3\n', DONE, new Date(2031, 1, 5));
  eq(addToArchive(february, 'P', CARD, BACKLOG, new Date(2031, 1, 5)).split('- **Id:** n-1\n').length - 1, 2, 'the card is in an earlier month: it is added to this one too');
  const bare = '### Equal\nText.\n';
  eq(addToArchive(addToArchive(null, 'P', bare, DONE, JAN), 'P', bare, DONE, JAN).split('### Equal\n').length - 1, 2, 'two equal cards without an Id are two cards');
}

// ── A new archive ───────────────────────────────────────────────────────────
eq(addToArchive(null, 'P', CARD, DONE, JAN),
  `# P – Archive\n\nFinished cards from \`PLAN.md\`. Newest first.\n\n---\n\n## 2031-01\n\n### New\n${BODY}\n\n`, 'new: heading, introduction, month and card');
eq(readFileSync(publicDoc('docs/format.md'), 'utf8').includes(newArchive('Coffee timer')), true, 'new: the same first lines as in format.md');
eq(addToArchive(null, 'P', CARD, BACKLOG, JAN).includes('### New (archived from Backlog, not done)\n'), true, 'new: a card from another column gets a note');
eq(addToArchive(null, 'P', CARD, undefined, JAN).includes('### New\n'), true, 'new: a card trimmed from Done gets none');
eq(addToArchive(null, 'P', '#### Small\nx\n', { id: 'a', name: 'A $& $1' }, JAN).includes('#### Small (archived from A $& $1, not done)\nx\n'), true, 'new: a #### card, and a $ in the name of the column');

// ── An archive that exists ──────────────────────────────────────────────────
const SV = '# P – Arkiv\n\nÄldre kort från `PLAN.md`. Nyaste överst.\n\n---\n\n';
const EN = newArchive('P');
const OLD = '### Old\nx\n- **Id:** o-1\n';
for (const [name, intro, note] of [['Swedish', SV, '(arkiverat utan åtgärd från Backlog)'], ['English', EN, '(archived from Backlog, not done)']]) {
  eq(addToArchive(`${intro}## 2031-01\n\n${OLD}`, 'P', CARD, BACKLOG, JAN), `${intro}## 2031-01\n\n### New ${note}\n${BODY}\n\n${OLD}`, `${name}: first in a month that exists`);
  eq(addToArchive(`${intro}## 2030-12\n\n${OLD}`, 'P', CARD, BACKLOG, JAN), `${intro}## 2031-01\n\n### New ${note}\n${BODY}\n\n## 2030-12\n\n${OLD}`, `${name}: a new month goes first, without a second introduction`);
}
const NO_RULE = '# P – Arkiv\n\n## Arkiverat 2030-06-17\n\n### Old\nx\n';
eq(addToArchive(NO_RULE, 'P', CARD, DONE, JAN), `${NO_RULE}\n## 2031-01\n\n### New\n${BODY}\n`, 'no --- after the introduction: the month goes last');
const RULE_IN_CARD = '# P – Archive\n\n## 2030-12\n\n### Old\na\n\n---\n\nb\n';
eq(addToArchive(RULE_IN_CARD, 'P', CARD, DONE, JAN), RULE_IN_CARD.replace('## 2030-12', `## 2031-01\n\n### New\n${BODY}\n\n## 2030-12`), 'no --- after the introduction, but one in a card: a new month goes before the first month');
const crlf = (text: string) => text.replace(/\n/g, '\r\n');
eq(addToArchive(crlf(`${SV}## 2031-01\n\n${OLD}`), 'P', CARD, DONE, JAN), `${SV}## 2031-01\n\n### New\n${BODY}\n\n${OLD}`, 'CRLF: the month is found, and the file gets LF');

// The language is the file's: the heading or an earlier note, never the text of a card.
eq(addToArchive('# P – Archive\n\n---\n\n## 2030-12\n\n### Old (arkiverat utan åtgärd från Later)\nx\n', 'P', CARD, BACKLOG, JAN).includes('### New (arkiverat utan åtgärd från Backlog)\n'), true, 'language: an English heading, but Swedish notes');
eq(addToArchive(`${EN}## 2030-12\n\n### Old\nIt said "# Arkiv" and (arkiverat utan åtgärd från Later).\n`, 'P', CARD, BACKLOG, JAN).includes('### New (archived from Backlog, not done)\n'), true, 'language: the text of a card does not count');

// A project called Arkiv has an English archive, and so has a card about a Swedish one.
for (const [name, text] of [
  ['a new archive of a project called Arkiv', newArchive('Arkiv')],
  ['a new archive of a project whose name ends in Arkiv', newArchive('Foto – Arkiv')],
  ['a card with a # line in its text', '# P – Archive\n\n## 2030-12\n\n### Old\n```\n# Arkiv\n```\n'],
  ['a card with a note in a code block', '# P – Archive\n\n## 2030-12\n\n### Old\n```\n### X (arkiverat utan åtgärd från Later)\n```\n'],
  ['a card whose text mentions a note', '# P – Archive\n\n## 2030-12\n\n### Old\nIt said (arkiverat utan åtgärd från Later)\n'],
  ['a card with a note in its title, in an archive from this version', `${EN}## 2030-12\n\n### X (arkiverat utan åtgärd från Later)\nx\n`],
]) eq(addToArchive(text, 'P', CARD, BACKLOG, JAN).includes('### New (archived from Backlog, not done)\n'), true, `language: ${name} is in English`);
for (const heading of ['# Arkiv', '# P – Arkiv', '# P - Arkivskett', '# Arkiv – Arkiv'])
  eq(addToArchive(`${heading}\n\n## 2030-12\n\n### Old\nx\n`, 'P', CARD, BACKLOG, JAN).includes('### New (arkiverat utan åtgärd från Backlog)\n'), true, `language: "${heading}" is a Swedish archive`);

// ── The registered archives, read only ──────────────────────────────────────
let read = 0;
for (const p of loadConfig().projects) {
  let path: string;
  try { path = archivePath(expandPath(p.path)); } catch { continue; }
  if (!existsSync(path)) continue;
  const text = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
  const swedish = /^# .*Arkiv|arkiverat utan åtgärd/m.test(text);
  for (const now of [new Date(), new Date(2099, 0, 1)]) {
    const got = addToArchive(text, p.name, CARD, BACKLOG, now);
    const block = `### New ${swedish ? '(arkiverat utan åtgärd från Backlog)' : '(archived from Backlog, not done)'}\n${BODY}`;
    const [before, after] = got.split(block);
    // Without the card and a heading for the new month, only blank lines may differ.
    const month = text.includes(`\n## ${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}\n`) ? '' : /## \d{4}-\d\d\n\n$/.exec(before ?? '')?.[0] ?? '(no month)';
    const rest = month ? before.slice(0, -month.length) + after : before + after;
    const lines = (t: string) => t.split('\n').filter(l => l !== '');
    eq(JSON.stringify(lines(rest)) === JSON.stringify(lines(text)), true, `${p.name} (${now.getFullYear()}): every line that was there is still there, in the same order`);
  }
  read++;
}
console.log(`Archives read: ${read}.`);

// ── Which file ──────────────────────────────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), 'wahss-archive-file-'));
const [OWN, EARLIER] = ['PLAN-ARCHIVE.md', 'ARCHIVE.md'];
const THEIRS = '# Old decisions\n\n## 2031\n\nNothing about cards. See ## 2031-01 and:\n\n  ## 2031-01\n## 2031-01-05\n';
const OURS = `${EN}## 2030-12\n\n${OLD}`;
const names = (folder: string) => readdirSync(folder).filter(n => n !== 'PLAN.md').sort();
const code = (f: () => unknown) => { try { f(); return 'nothing'; } catch (e) { return e instanceof ProjectFileError ? `${e.status} ${e.coded.code}` : String(e); } };
let server: ChildProcess | null = null;
try {
  const folder = (name: string, files: Record<string, string | Buffer> = {}) => {
    const at = join(dir, name);
    mkdirSync(at);
    for (const [f, text] of Object.entries(files)) writeFileSync(join(at, f), text);
    return at;
  };
  const chosen = (at: string) => { try { return basename(archivePath(join(at, 'PLAN.md'))); } catch (e) { return `${e.status} ${e.coded?.code}`; } };
  for (const [name, files, expected] of [
    ['only the new name', { [OWN]: OURS }, OWN], ['only the old name', { [EARLIER]: OURS }, EARLIER], ['neither', {}, OWN],
    ['both', { [OWN]: OURS, [EARLIER]: OURS }, '409 two-archives'], ['the new one is empty', { [OWN]: '', [EARLIER]: OURS }, '409 two-archives'],
    ['an ARCHIVE.md of somebody else', { [EARLIER]: THEIRS }, OWN], ['both, and ARCHIVE.md is of somebody else', { [OWN]: OURS, [EARLIER]: THEIRS }, OWN],
    ['an empty ARCHIVE.md', { [EARLIER]: '' }, OWN],
    ['a month in CRLF', { [EARLIER]: '# X\r\n\r\n## 2030-12\r\n' }, EARLIER], ['a month first, after a BOM', { [EARLIER]: '\ufeff## 2030-12 \t\n' }, EARLIER],
    ['a month last, without a line break', { [EARLIER]: '# X\n## 2030-12' }, EARLIER],
    ['latin1', { [EARLIER]: Buffer.from('# Smörgås\n## 2030-12\n', 'latin1') }, EARLIER], ['UTF-16', { [EARLIER]: Buffer.from('\ufeff# X\n## 2030-12\n', 'utf16le') }, EARLIER],
  ] as [string, Record<string, string | Buffer>, string][]) eq(chosen(folder(`which ${name}`, files)), expected, `which file: ${name}`);
  {
    const linked = folder('which link', { 'other.md': OURS }), asFolder = folder('which folder');
    symlinkSync('other.md', join(linked, EARLIER));
    mkdirSync(join(asFolder, EARLIER));
    eq([chosen(linked), chosen(asFolder)], [OWN, OWN], 'which file: an ARCHIVE.md that is a link or a folder is not ours');
    if (process.getuid?.() !== 0) {
      const at = folder('which unreadable', { [EARLIER]: OURS });
      chmodSync(join(at, EARLIER), 0o000);
      eq([chosen(at), code(() => appendCardToArchive(join(at, 'PLAN.md'), 'P', CARD)), names(at)], ['403 file-unreadable', '403 file-unreadable', [EARLIER]], 'which file: one that cannot be read is an error, and never a guess');
    }
  }

  // ── The file gets another name, or another text, between the read and the write ──
  // `closeSync` is swapped for one that does it after the last read of the file.
  const real = fs.closeSync;
  const afterRead = (reads: number, change: () => void, f: () => unknown) => {
    let n = 0;
    fs.closeSync = ((fd: number) => { real(fd); if (++n === reads) { fs.closeSync = real; syncBuiltinESMExports(); change(); } }) as typeof real;
    syncBuiltinESMExports();
    try { return [code(f), n]; } finally { fs.closeSync = real; syncBuiltinESMExports(); }
  };
  for (const [name, start, reads, change, left] of [
    // The first read is the one that looks for a month in ARCHIVE.md.
    ['the old name becomes the new one', EARLIER, 2, (at: string) => renameSync(join(at, EARLIER), join(at, OWN)), { [OWN]: OURS }],
    ['the new name becomes the old one', OWN, 1, (at: string) => renameSync(join(at, OWN), join(at, EARLIER)), { [EARLIER]: OURS }],
    ['somebody saves it', OWN, 1, (at: string) => writeFileSync(join(at, OWN), `${OURS}more\n`), { [OWN]: `${OURS}more\n` }],
    ['somebody saves it as a new file', OWN, 1, (at: string) => { writeFileSync(join(at, 'x'), OURS); renameSync(join(at, 'x'), join(at, OWN)); }, { [OWN]: OURS }],
    ['it is removed', OWN, 1, (at: string) => rmSync(join(at, OWN)), {}],
  ] as [string, string, number, (at: string) => void, Record<string, string>][]) {
    const at = folder(`race ${name}`, { [start]: OURS });
    const got = afterRead(reads, () => change(at), () => appendCardToArchive(join(at, 'PLAN.md'), 'P', CARD, DONE));
    eq([got, Object.fromEntries(names(at).map(f => [f, readFileSync(join(at, f), 'utf8')]))], [['409 file-changed', reads], left], `between the read and the write, ${name}: 409, and no new file`);
  }
  // The same at every other moment. `fs[call]` is swapped for one that changes the name first, at
  // the file that `at` is about.
  const toOwn = (at: string) => renameSync(join(at, EARLIER), join(at, OWN));
  const before = (name: 'openSync', isAt: (path: string) => boolean, change: () => void, f: () => unknown) => {
    const original = fs[name] as (...a: any[]) => any;
    let done = false;
    const restore = () => { (fs as any)[name] = original; syncBuiltinESMExports(); };
    (fs as any)[name] = (...a: any[]) => { if (!done && isAt(String(a[0]))) { done = true; restore(); change(); } return original(...a); };
    syncBuiltinESMExports();
    try { return [code(f), done]; } finally { restore(); }
  };
  const isOwn = (path: string) => basename(path) === OWN;
  const left = (at: string) => Object.fromEntries(readdirSync(at).sort().map(f => [f, readFileSync(join(at, f), 'utf8')]));
  const append = (at: string) => () => appendCardToArchive(join(at, 'PLAN.md'), 'P', CARD, DONE);
  {
    const at = folder('moment chosen', { [EARLIER]: OURS });
    let opened = 0;
    eq([before('openSync', path => basename(path) === EARLIER && ++opened === 2, () => toOwn(at), append(at)), left(at)], [['409 file-changed', true], { [OWN]: OURS }], 'the old name is chosen, and then the file gets the new one: ARCHIVE.md is not created');
    const during = folder('moment choosing', { [EARLIER]: OURS });
    eq([afterRead(1, () => toOwn(during), append(during))[0], names(during), left(during)[OWN].includes('### New')], ['nothing', [OWN], true], 'the file gets the new name while it is chosen: that is not two archives, and the card goes there');
  }
  // The name changes before each call to the file system: once, or there and back again. Then the
  // card is in the archive that counts, or the answer is 409, and what was there is never gone.
  {
    const calls = Object.keys(fs).filter(k => /Sync$/.test(k) && typeof (fs as any)[k] === 'function');
    const originals = Object.fromEntries(calls.map(c => [c, (fs as any)[c]]));
    // `changes`: the number of a call, and what happens before it. Gives the number of calls.
    const during = (changes: [number, () => void][], f: () => string): [string, number] => {
      let n = 0, isOurCall = false;
      for (const c of calls) (fs as any)[c] = (...a: any[]) => {
        if (isOurCall) return originals[c](...a);
        n++;
        isOurCall = true;
        try { for (const [at, change] of changes) if (at === n) change(); } finally { isOurCall = false; }
        // Waiting for the disk takes most of the time here, and is no part of this.
        return c === 'fsyncSync' ? undefined : originals[c](...a);
      };
      syncBuiltinESMExports();
      try { return [f(), n]; } finally { Object.assign(fs, originals); syncBuiltinESMExports(); }
    };
    const move = (from: string, to: string) => (at: string) => { if (existsSync(join(at, from))) renameSync(join(at, from), join(at, to)); };
    const wrong: string[] = [], answers: Record<string, number> = {};
    for (const [from, to] of [[EARLIER, OWN], [OWN, EARLIER]]) {
      const attempt = (...at: number[]) => {
        const project = folder('every', { [from]: OURS });
        const [answer, n] = during(at.map((k, i) => [k, () => (i ? move(to, from) : move(from, to))(project)]), () => code(append(project)));
        const all = left(project), used = all[chosen(project)] ?? '';
        const isRight = answer === 'nothing' ? used.includes('### New') : /^409 (file-changed|two-archives)$/.test(answer);
        if (!isRight || !Object.values(all).some(t => t.includes('o-1'))) wrong.push(`${from}, before ${at}: ${answer}, ${Object.keys(all)}`);
        const kind = `${answer}, ${Object.keys(all).length} file(s)`;
        answers[kind] = (answers[kind] ?? 0) + 1;
        rmSync(project, { recursive: true });
        return n;
      };
      const n = attempt();
      for (let i = 1; i <= n; i++) { attempt(i); for (let k = i; k <= n; k++) attempt(i, k); }
    }
    eq(wrong, [], 'the name changes at any moment: no card is gone, and the answer is right');
    eq(['nothing, 1 file(s)', '409 file-changed, 1 file(s)', '409 two-archives, 2 file(s)'].map(k => answers[k] > 10), [true, true, true], `CONTROL every kind of answer was given: ${JSON.stringify(answers)}`);
  }
  {
    const at = folder('moment comes');
    eq([before('openSync', isOwn, () => writeFileSync(join(at, EARLIER), OURS), append(at)), names(at), left(at)[EARLIER]], [['409 two-archives', true], [EARLIER, OWN], OURS], 'there is no archive, and an ARCHIVE.md comes right before one is created: 409, and neither is removed');
  }
  {
    const at = folder('surrogate', { [OWN]: OURS });
    eq(code(() => appendCardToArchive(join(at, 'PLAN.md'), 'P', '### Half \ud83d\n')), 'nothing', 'a card with half of a surrogate pair can be archived');
  }
  {
    const at = folder('moment foreign');
    eq([before('openSync', isOwn, () => writeFileSync(join(at, EARLIER), THEIRS), append(at)), names(at)], [['nothing', true], [EARLIER, OWN]], "CONTROL an ARCHIVE.md of somebody else that comes is no reason to stop");
    for (const write of [createProjectFile, (p: string, t: string) => replaceProjectFile(p, t, null)]) eq([code(() => write(join(folder(`never ${write.length}${write.name}`), EARLIER), 'x'))], ['409 file-changed'], 'no way of writing creates an ARCHIVE.md');
  }
  {
    const at = folder('created');
    writeFileSync(join(at, OWN), OURS);
    eq([code(() => replaceProjectFile(join(at, OWN), 'x', null)), readFileSync(join(at, OWN), 'utf8')], ['409 file-changed', OURS], 'a new archive never replaces one that somebody else just created');
    const was = readProjectVersion(join(at, OWN));
    replaceProjectFile(join(at, OWN), 'y', was);
    eq([readFileSync(join(at, OWN), 'utf8'), names(at), readProjectVersion(join(at, 'missing.md'))], ['y', [OWN], null], 'CONTROL the version that was read is replaced');
  }

  // ── Every way into the archive, with every combination of names ──
  const card = (id: string) => `### ${id}\nText.\n- **Id:** ${id}\n- **Type:** task\n`;
  const PLAN = `# P\n\n## Backlog\n\n${card('b:1')}\n## Doing\n\n## Done\n\n${Array.from({ length: 11 }, (_, i) => card(`d:${i}`)).join('\n')}`;
  const ID = 'b%3A1';
  type Call = (method: string, path: string, body?: object) => Promise<{ status: number; data: any; name: string | null; }>;
  // `archives`: the card that should end up in the archive. `saves`: the change is saved also when
  // the archive cannot be used.
  const ways: Record<string, { archives: string; saves: boolean; run: (call: Call, p: string) => ReturnType<Call>; }> = {
    archive: { archives: 'b:1', saves: false, run: (call, p) => call('POST', `cards/${p}/${ID}/archive`, {}) },
    batch: { archives: 'b:1', saves: false, run: (call, p) => call('POST', `apply/${p}`, { ops: [{ op: 'archive', id: 'b:1' }] }) },
    fullbatch: { archives: 'd:10', saves: false, run: (call, p) => call('POST', `apply/${p}`, { ops: [{ op: 'move', id: 'b:1', column: 'done' }] }) },
    create: { archives: 'd:10', saves: true, run: (call, p) => call('POST', `cards/${p}`, { title: 'New', column: 'done' }) },
    change: { archives: 'd:10', saves: true, run: (call, p) => call('PATCH', `cards/${p}/${ID}`, { column: 'done' }) },
    layout: { archives: 'd:10', saves: true, run: async (call, p) => {
      const b = (await call('GET', `board/${p}`)).data;
      return call('PUT', `board/${p}`, { mtime: b.mtime, columns: b.columns.map((c: any) => ({ id: c.id, cards: c.cards.map((k: any) => ({ id: k.id })) })) });
    } },
  };
  const states: Record<string, { files: Record<string, string>; used: string | null; }> = {
    new: { files: { [OWN]: OURS }, used: OWN }, old: { files: { [EARLIER]: OURS }, used: EARLIER },
    none: { files: {}, used: OWN }, foreign: { files: { [EARLIER]: THEIRS }, used: OWN },
    both: { files: { [OWN]: OURS, [EARLIER]: OURS }, used: null },
    // The file gets its other name right before the new text takes its place, see race.mjs.
    toown: { files: { [EARLIER]: OURS }, used: null }, toearlier: { files: { [OWN]: OURS }, used: null },
  };
  // The plan is saved by another program when the archive has been written, see race.mjs.
  const BY_HAND = '### By hand\n\n';
  const saved = Object.keys(ways).map(w => ({ way: w, at: folder(`${w}-planrace`, { 'PLAN.md': PLAN, [OWN]: OURS }) }));
  // For the server: the archive changes its name right after a change of its title has read it, in
  // both directions. The first read of an ARCHIVE.md looks for a month.
  const back = folder('title-back', { 'PLAN.md': PLAN, [OWN]: OURS.replace('# P', '# TITLE-BACK') });
  const race = folder('title-race', { 'PLAN.md': PLAN, [EARLIER]: OURS.replace('# P', '# TITLE-RACE') });
  writeFileSync(join(dir, 'race.mjs'), `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const real = fs.readFileSync, rename = fs.renameSync;
fs.renameSync = (from, to) => {
  const [, folder, state] = /^(.*-(toown|toearlier))\\/[^/]*ARCHIVE\\.md$/.exec(to) ?? [];
  const other = folder + (state === 'toown' ? '/${OWN}' : '/${EARLIER}');
  if (folder && !fs.existsSync(other)) rename(to, other);
  rename(from, to);
  const plan = /^(.*-planrace\\/)PLAN-ARCHIVE\\.md$/.exec(to)?.[1];
  if (plan && !fs.readFileSync(plan + 'PLAN.md', 'utf8').includes('### By hand')) fs.writeFileSync(plan + 'PLAN.md', fs.readFileSync(plan + 'PLAN.md', 'utf8').replace('## Doing\\n\\n', x => x + ${JSON.stringify(BY_HAND)}));
};
let n = 0;
fs.readFileSync = (f, ...rest) => {
  const x = real(f, ...rest);
  if (typeof f === 'number' && x.includes('TITLE-RACE') && ++n === 2) fs.renameSync(${JSON.stringify(join(race, EARLIER))}, ${JSON.stringify(join(race, OWN))});
  if (typeof f === 'number' && x.includes('TITLE-BACK') && fs.existsSync(${JSON.stringify(join(back, OWN))})) fs.renameSync(${JSON.stringify(join(back, OWN))}, ${JSON.stringify(join(back, EARLIER))});
  return x;
};
syncBuiltinESMExports();`);
  const projects = [{ name: 'title-race', path: join(race, 'PLAN.md') }, { name: 'title-back', path: join(back, 'PLAN.md') }, ...saved.map(({ way, at }) => ({ name: `${way}-planrace`, path: join(at, 'PLAN.md') }))].concat(Object.keys(ways).flatMap(w => Object.keys(states).map(s => ({ name: `${w}-${s}`, path: join(folder(`${w}-${s}`, { 'PLAN.md': PLAN, ...states[s].files }), 'PLAN.md') }))));
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects }));
  const port = await new Promise<number>(r => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const n = (s.address() as AddressInfo).port; s.close(() => r(n)); }); });
  const url = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ['--import', join(dir, 'race.mjs'), resolve(import.meta.dirname, 'index.ts')], {
    env: { ...process.env, HOME: dir, PORT: String(port), WAHSS_CONFIG: join(dir, 'config.json'), WAHSS_STATE_DIR: join(dir, 'state'), XPC_SERVICE_NAME: '' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  for (const s of [server.stdout, server.stderr]) s?.on('data', d => { log += d; });
  const end = Date.now() + 120_000;
  while (!(await fetch(`${url}/api/projects`).then(r => r.ok, () => false))) {
    if (Date.now() > end || server.exitCode !== null) throw new Error(`the server did not start: ${log}`);
    await new Promise<void>(r => setTimeout(r, 100));
  }
  const call: Call = async (method, path, body) => {
    const r = await fetch(`${url}/api/${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await r.text();
    let data: any = text;
    try { data = JSON.parse(text); } catch { /* the archive is text */ }
    return { status: r.status, data, name: r.headers.get('x-wahss-archive') };
  };
  const times = (text: string, id: string) => text.split(`- **Id:** ${id}\n`).length - 1;
  for (const [way, { archives, saves, run }] of Object.entries(ways)) {
    for (const [state, { files, used }] of Object.entries(states)) {
      const p = `${way}-${state}`, label = `${way}, ${state}`, isRace = state.startsWith('to');
      const read = (f: string) => readFileSync(join(dir, p, f), 'utf8');
      const r = await run(call, p);
      if (used === null) {
        eq([r.status, saves ? /two archives/.test(r.data.notices?.[0]) : r.data.code], saves ? [200, true] : [409, 'two-archives'], `${label}: the answer says that there are two`);
        // In a race one file has the card too, and it is still in the plan.
        const old = state === 'toown' ? OWN : EARLIER, other = old === OWN ? EARLIER : OWN;
        eq([names(join(dir, p)), read(old) === OURS, isRace ? [times(read(other), 'o-1'), times(read(other), archives)] : read(other) === OURS, times(read('PLAN.md'), archives), saves || read('PLAN.md') === PLAN], [[EARLIER, OWN], true, isRace ? [1, 1] : true, 1, true], `${label}: nothing is gone from the archives, and the card is still in the plan`);
        const shown = await call('GET', `archive/${p}`);
        eq([shown.status, shown.data.code], [409, 'two-archives'], `${label}: the archive cannot be shown`);
        continue;
      }
      eq([r.status, r.data.notices], [200, undefined], `${label}: saved`);
      eq([names(join(dir, p)), times(read(used), archives), times(read('PLAN.md'), archives)], [[...new Set([...Object.keys(files), used])].sort(), 1, 0], `${label}: the card is in ${used}, and there is no other new file`);
      for (const [f, text] of Object.entries(files)) if (f !== used) eq(read(f), text, `${label}: ${f} is untouched`);
      if (files[used]) eq(times(read(used), 'o-1'), 1, `${label}: what was in the archive is still there`);
      const shown = await call('GET', `archive/${p}`);
      eq([shown.status, shown.name, shown.data === read(used)], [200, used, true], `${label}: the archive that is shown, and its name`);
    }
  }
  // Another program saves the plan between the two writes: its change is never lost. The card is
  // then in both files, and a new attempt moves it.
  for (const { way, at } of saved) {
    const { archives, saves, run } = ways[way], p = `${way}-planrace`;
    const read = (f: string) => readFileSync(join(at, f), 'utf8');
    const r = await run(call, p);
    const plan = read('PLAN.md');
    eq([r.status, saves ? r.data.notices : r.data.code, saves ? r.data.archived : []], saves ? [200, ['the change was saved, but Done has more than 10 cards and they could not be moved to the archive. the file changed at the same time'], []] : [409, 'file-changed', []], `${way}, the plan is saved meanwhile: the answer says so`);
    eq([times(plan, archives), times(read(OWN), archives), plan.includes(BY_HAND), saves || plan === PLAN.replace('## Doing\n\n', x => x + BY_HAND)], [1, 1, true, true], `${way}, the plan is saved meanwhile: the other change is there, and the card is in both`);
    eq((await call('GET', `history/${p}`)).data.events, [], `${way}, the plan is saved meanwhile: the history does not say that a card was archived`);
    const again = await run(call, p), after = read('PLAN.md');
    eq([again.status, times(after, archives), times(read(OWN), archives), after.includes('### By hand')], [200, 0, 1, true], `${way}: the next attempt moves the card, and it is once in the archive`);
  }
  {
    const change = (p: string) => call('POST', `doc-title/${p}`, { file: 'archive', title: 'X' });
    const got = [(await change('archive-old')).status, (await change('archive-both')).data.code];
    eq([got, readFileSync(join(dir, 'archive-old', EARLIER), 'utf8').startsWith('# X\n'), names(join(dir, 'archive-old'))], [[200, 'two-archives'], true, [EARLIER]], 'the title of an archive with the old name');
    for (const [p, at, name, first] of [['title-race', race, OWN, '# TITLE-RACE'], ['title-back', back, EARLIER, '# TITLE-BACK']]) {
      const raced = await call('POST', `doc-title/${p}`, { file: 'archive', title: 'X' });
      eq([raced.status, raced.data.code, names(at), readFileSync(join(at, name), 'utf8').startsWith(first)], [409, 'file-changed', [name], true], `the title: the archive is called ${name} between the read and the write: 409, and no new file`);
    }
    // A test run says what the real one would.
    const tested = await call('POST', 'apply/batch-both', { check: true, ops: [{ op: 'archive', id: 'b:1' }] });
    eq([tested.status, tested.data.code], [409, 'two-archives'], 'a test run of a batch: two archives are refused there too');
  }
  // The command says what the server says, and where the archive is.
  {
    const wahss = (...args: string[]) => new Promise<string>(done => {
      const p = spawn(process.execPath, [resolve(import.meta.dirname, '../bin/wahss'), ...args], { cwd: dir, env: { ...process.env, HOME: dir, WAHSS_URL: url, WAHSS_LOCK_FILE: join(dir, 'lock.json') }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      for (const s of [p.stdout, p.stderr]) s.on('data', d => { out += d; });
      p.on('close', c => done(`${c} ${out}`));
    });
    const two = /there are two archives in .*Make sure that every card in ARCHIVE\.md is in PLAN-ARCHIVE\.md too/;
    const [list, search] = [await wahss('list', '--archive', '--project', 'archive-both'), await wahss('search', 'zebra', '--archive', '--project', 'archive-both')];
    eq([list.startsWith('1 '), two.test(list), two.test(search)], [true, true, true], 'wahss list and search: two archives are explained');
    const where = await Promise.all(['archive-old', 'archive-new'].map(p => wahss('show', 'o-1', '--project', p)));
    eq(where.map(t => /Read it in \S*\/(\S+),/.exec(t)?.[1]), [EARLIER, OWN], 'wahss show: the file that has the archived card');
  }
  // The hook stops an edit of the archive by hand, with both names.
  {
    const sameFile = existsSync(join(dir, 'archive-new', 'plan.md'));
    const hook = (file: string) => new Promise<number | null>(done => {
      const p = spawn(process.execPath, [resolve(import.meta.dirname, '../.claude/hooks/check-plan-write.ts')], { env: { ...process.env, WAHSS_URL: url, WAHSS_HOOK_TIMEOUT_MS: '60000' }, stdio: ['pipe', 'ignore', 'ignore'] });
      p.on('close', done);
      p.stdin.end(JSON.stringify({ tool_name: 'Edit', tool_input: { file_path: join(dir, 'archive-new', file) } }));
    });
    eq([await hook('PLAN.md'), await hook(OWN), await hook(EARLIER), await hook('NOT-PLAN-ARCHIVE.md')], [2, 2, 2, 0], 'the hook: the plan and the archive are only changed with wahss');
    eq(await hook('plan.md'), sameFile ? 2 : 0, `the hook: plan.md is stopped where it is the same file as PLAN.md (${sameFile})`);
    const plan = join(dir, 'archive-new', 'PLAN.md'), before = readFileSync(plan, 'utf8');
    writeFileSync(plan, `${before}\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> other\n`);
    eq(await hook('PLAN.md'), 0, 'the hook: a plan with a conflict from a merge can be edited, as the text for the agent says');
    const half: Array<number | null> = [];
    for (const left of ['=======\r\ntheirs\r\n>>>>>>> other', 'theirs\n>>>>>>> other', '||||||| base\nold', '=======']) { writeFileSync(plan, `${before}\n${left}\n`); half.push(await hook('PLAN.md')); }
    eq(half, [0, 0, 0, 0], 'the hook: … also when some of its lines are gone');
    mkdirSync(join(dir, 'archive-new', 'sub')); writeFileSync(join(dir, 'archive-new', 'sub', 'plan.md'), 'notes');
    eq(await hook('sub/plan.md'), 0, 'the hook: another file that is called plan.md is let through');
    writeFileSync(plan, before);
  }
  // The name is changed while the server is running.
  {
    renameSync(join(dir, 'change-old', EARLIER), join(dir, 'change-old', OWN));
    const r = await call('POST', 'cards/change-old/d%3A9/archive', {});
    eq([r.status, names(join(dir, 'change-old')), times(readFileSync(join(dir, 'change-old', OWN), 'utf8'), 'd:9')], [200, [OWN], 1], 'a new name counts at once, without a restart');
  }
} finally {
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\narchive-file-test: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
