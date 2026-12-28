// The server only reads and writes the project's own files (server/project-file.ts): the
// module by itself, every route on a real server, and that no other module touches those
// files. Everything is in a temporary folder.
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs, { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { assertProjectFileWritable, createProjectFile, fillEmptyProjectFile, projectFileExists, readProjectFile, readProjectVersion, replaceProjectFile, statProjectFile } from './project-file.ts';

const HERE = import.meta.dirname;
// What every route does: reads the file, and writes over what it read.
const writeProjectFile = (path: string, text: string) => replaceProjectFile(path, text, readProjectVersion(path));
let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}
// The error's code, or what the call returned.
const code = (f: () => unknown) => { try { return f(); } catch (e) { return e.coded?.code ?? e.code ?? String(e); } };

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wahss-project-file-')));
const root = process.getuid?.() === 0;
const SECRET = '# Secret\n\n## Backlog\n\n### Password\nabc123\n- **Id:** h:1\n- **Type:** task\n\n## Done\n';
let server: ChildProcess | null = null;
try {
  const outsideDir = join(dir, 'ute');
  mkdirSync(outsideDir);
  const secret = join(outsideDir, 'PLAN.md');
  writeFileSync(secret, SECRET);
  const project = (name: string) => { const m = join(dir, name); mkdirSync(m); return m; };

  // ── The module ──
  {
    const p = join(project('ordinary'), 'PLAN.md');
    eq([projectFileExists(p), code(() => readProjectFile(p)), code(() => statProjectFile(p))], [false, 'ENOENT', 'ENOENT'], 'ordinary file: missing');
    writeProjectFile(p, 'first, and longer\n');
    chmodSync(p, 0o640);
    const before = statSync(p);
    writeProjectFile(p, 'since åäö\n');
    const after = statSync(p);
    eq([readProjectFile(p), after.ino !== before.ino, after.mode === before.mode, statProjectFile(p).size], ['since åäö\n', true, true, 13], 'ordinary file: written whole, in a new file with the same permissions');
    eq([code(() => createProjectFile(p, 'x')), fillEmptyProjectFile(p, 'x'), readProjectFile(p)], ['EEXIST', false, 'since åäö\n'], 'ordinary file: never created over one that exists');
    writeFileSync(p, '');
    eq([fillEmptyProjectFile(p, 'new'), readProjectFile(p)], [true, 'new'], 'empty file: filled');
    const other = join(dir, 'ordinary', 'copy.md');
    linkSync(p, other);
    eq(readProjectFile(p), 'new', 'hard link: read as the ordinary file it is');
  }

  const uses: [string, (p: string) => unknown][] = [
    ['exists', projectFileExists], ['stat', statProjectFile], ['read', readProjectFile], ['write', p => writeProjectFile(p, 'X')],
    ['fill', p => fillEmptyProjectFile(p, 'X')], ['writable', assertProjectFileWritable],
  ];
  const refused = (name: string, p: string, expected: string) => {
    for (const [what, f] of uses) eq(code(() => f(p)), expected, `${name}: ${what}`);
  };
  {
    const p = join(project('bom'), 'PLAN.md');
    writeFileSync(p, '\ufeff# P\nåäö\n');
    eq(readProjectFile(p), '\ufeff# P\nåäö\n', 'a BOM comes with the text, so that it is still there after a write');
  }
  // Only an ordinary file will do, wherever a link leads.
  for (const [i, [name, target]] of [
    ['out of the project', secret], ['relative, out of the project', '../ute/PLAN.md'], ['to a file in the project', 'docs/plan.md'],
    ['in i .git', '.git/config'], ['without a target', join(outsideDir, 'new.md')], ['to itself', 'PLAN.md'],
  ].entries()) {
    const m = project(`link-${i}`), p = join(m, 'PLAN.md');
    for (const [d, f] of [['docs', 'plan.md'], ['.git', 'config']]) { mkdirSync(join(m, d)); writeFileSync(join(m, d, f), 'untouched'); }
    symlinkSync(target, p);
    refused(`link ${name}`, p, 'file-is-link');
    eq([code(() => createProjectFile(p, 'X')), existsSync(join(outsideDir, 'new.md'))], ['EEXIST', false], `link ${name}: no file is created behind it`);
    eq([readFileSync(join(m, 'docs', 'plan.md'), 'utf8'), readFileSync(join(m, '.git', 'config'), 'utf8'), lstatSync(p).isSymbolicLink()], ['untouched', 'untouched', true], `link ${name}: the target and the link are untouched`);
  }
  eq(readFileSync(secret, 'utf8'), SECRET, 'the file outside is untouched');
  {
    const p = join(project('folder'), 'PLAN-ARCHIVE.md');
    mkdirSync(p);
    refused('a folder', p, 'file-is-folder');
    // A named pipe without a reader: an ordinary open would wait forever.
    const q = join(dir, 'folder', 'PLAN.md');
    spawnSync('mkfifo', [q]);
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `import { readProjectFile } from ${JSON.stringify(join(HERE, 'project-file.ts'))}; try { readProjectFile(${JSON.stringify(q)}); } catch (e) { console.log(e.coded?.code); }`], { encoding: 'utf8', timeout: 60_000 });
    eq(r.stdout.trim(), 'file-is-special', 'a pipe: the read does not wait');
    if (r.stdout) refused('a pipe', q, 'file-is-special');
  }
  {
    const m = project('inside'), g = join(dir, 'shortcut');
    writeFileSync(join(m, 'PLAN.md'), 'b');
    symlinkSync(m, g);
    writeProjectFile(join(g, 'PLAN-ARCHIVE.md'), 'c');
    writeProjectFile(join(g, 'PLAN.md'), 'd');
    eq([readProjectFile(join(g, 'PLAN.md')), readFileSync(join(m, 'PLAN-ARCHIVE.md'), 'utf8')], ['d', 'c'], 'the project folder is a link: read, written and given new files');
  }
  // The file is replaced while it is being opened. `openSync` is swapped for one that replaces
  // the file first, so that it happens every time.
  {
    const real = fs.openSync;
    const under = (before: () => void, after: () => void, f: () => unknown) => {
      fs.openSync = ((...a: Parameters<typeof real>) => { before(); try { return real(...a); } finally { after(); } }) as typeof real;
      syncBuiltinESMExports();
      try { return code(f); } finally { fs.openSync = real; syncBuiltinESMExports(); }
    };
    const p = join(project('byte'), 'PLAN.md'), movedAside = join(dir, 'byte', 'aside.md');
    for (const [what, f, afterwards] of [['read', readProjectFile, 'own'], ['write', (x: string) => writeProjectFile(x, 'X'), 'X']] as [string, (p: string) => unknown, string][]) {
      writeFileSync(p, 'own');
      const removed = () => { renameSync(p, movedAside); symlinkSync(secret, p); };
      const returned = () => { unlinkSync(p); renameSync(movedAside, p); };
      const returnedFromAside = () => renameSync(movedAside, p);
      eq(under(removed, () => {}, () => f(p)), 'file-is-link', `the file is replaced by a link: ${what}`);
      returned();
      eq([under(removed, returned, () => f(p)), readFileSync(p, 'utf8')], ['file-changed', 'own'], `the file is replaced by a link and back: ${what}`);
      eq([under(() => renameSync(p, movedAside), returnedFromAside, () => f(p)), readFileSync(p, 'utf8')], ['file-changed', 'own'], `the file is gone and comes back: ${what}`);
      // An editor or git writes a new file and renames it: the new one counts.
      let first = true;
      under(() => {}, () => { if (first) { first = false; writeFileSync(movedAside, 'own'); renameSync(movedAside, p); } }, () => f(p));
      eq([first, readFileSync(p, 'utf8')], [false, afterwards], `the file is replaced by a new one: ${what}`);
    }
    eq(readFileSync(secret, 'utf8'), SECRET, 'the file outside is untouched after the swaps');
  }
  // An error or a crash in the middle of a write: the file has the old text or the new one, never
  // a part of one, and nothing else is left in the folder.
  {
    const m = project('interrupted'), p = join(m, 'PLAN.md'), other = join(m, 'other.md');
    const OLD = `# P\n${'old åäö\n'.repeat(300)}`;
    const full = () => Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    const real = { writeFileSync: fs.writeFileSync, writeSync: fs.writeSync, renameSync: fs.renameSync, fsyncSync: fs.fsyncSync, openSync: fs.openSync, fstatSync: fs.fstatSync, fchownSync: fs.fchownSync, fchmodSync: fs.fchmodSync, lstatSync: fs.lstatSync };
    const whileBroken = (broken: Partial<Record<keyof typeof real, (...a: any[]) => unknown>>, f: () => unknown) => {
      Object.assign(fs, broken);
      syncBuiltinESMExports();
      try { return code(f); } finally { Object.assign(fs, real); syncBuiltinESMExports(); }
    };
    const half = { writeFileSync: (fd: number, text: string) => { real.writeFileSync(fd, text.slice(0, text.length / 2)); throw full(); } };
    const forbidden = { openSync: (path: string, flags: string | number, mode?: number) => {
      if (path.includes('wahssboard-new')) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
      return real.openSync(path, flags, mode);
    } };
    // The disk is full after so many bytes, and an error leaves room for putting the old text back.
    const room = (bytes: number) => {
      let left = bytes;
      return { writeSync: (fd: number, buffer: Buffer, from: number, length: number, at: number) => {
        if (left === 0) { left = Infinity; throw full(); }
        const n = real.writeSync(fd, buffer, from, Math.min(length, left), at);
        left -= n;
        return n;
      } };
    };
    for (const [size, text] of [['longer', 'new öäå\n'.repeat(900)], ['shorter', 'new\n']]) {
      const reset = () => { rmSync(m, { recursive: true }); mkdirSync(m); writeFileSync(p, OLD); };
      reset();
      eq([whileBroken(half, () => writeProjectFile(p, text)), readFileSync(p, 'utf8') === OLD, readdirSync(m)], ['ENOSPC', true, ['PLAN.md']], `full disk, ${size}: the old text stays`);
      eq([whileBroken({ fsyncSync: () => { throw full(); } }, () => writeProjectFile(p, text)), readFileSync(p, 'utf8') === OLD, readdirSync(m)], ['ENOSPC', true, ['PLAN.md']], `the text does not reach the disk, ${size}: the old text stays`);
      eq([whileBroken({ renameSync: () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); } }, () => writeProjectFile(p, text)), readFileSync(p, 'utf8') === text, readdirSync(m)], [undefined, true, ['PLAN.md']], `the file cannot be replaced, ${size}: written in place`);
      // Another program saves the file while the new text is written.
      eq([whileBroken({ fsyncSync: () => { writeFileSync(other, 'theirs'); real.renameSync(other, p); } }, () => writeProjectFile(p, text)), readFileSync(p, 'utf8'), readdirSync(m)], ['file-changed', 'theirs', ['PLAN.md']], `replaced by another program, ${size}: theirs stays`);
      // In place: with a second name, and in a folder that allows no new file.
      for (const [what, broken, prepare] of [['two names', {}, () => linkSync(p, other)], ['no new files', forbidden, () => {}]] as const) {
        for (const bytes of [0, 1, 1000, 2500, 5000]) {
          reset(); prepare();
          const got = whileBroken({ ...broken, ...room(bytes) }, () => writeProjectFile(p, text));
          const now = readFileSync(p, 'utf8');
          eq([got === 'ENOSPC' ? now === OLD : got === undefined && now === text, readdirSync(m).length], [true, what === 'two names' ? 2 : 1], `in place, ${what}, ${size}, room for ${bytes}: whole`);
        }
        if (size === 'longer') {
          reset(); prepare();
          eq([whileBroken({ ...broken, writeSync: () => { throw full(); } }, () => writeProjectFile(p, text)), readFileSync(p, 'utf8') === OLD], ['ENOSPC', true], `in place, ${what}: no room at all, and the old text is not touched`);
        }
        reset(); prepare();
        const before = statSync(p).ino;
        eq([whileBroken(broken, () => writeProjectFile(p, text)), readFileSync(p, 'utf8') === text, statSync(p).ino === before], [undefined, true, true], `in place, ${what}, ${size}: written`);
        if (what === 'two names') eq(readFileSync(other, 'utf8') === text, true, `${size}: the other name has the new text`);
      }
      // The process is killed at each step. The next write clears what it left.
      for (const step of ['writeFileSync', 'fsyncSync', 'renameSync']) for (const when of ['before', 'after']) {
        reset();
        const r = spawnSync(process.execPath, ['--input-type=module', '-e', `
          import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
          import { readProjectVersion, replaceProjectFile } from ${JSON.stringify(join(HERE, 'project-file.ts'))};
          const real = fs[${JSON.stringify(step)}];
          fs[${JSON.stringify(step)}] = (...a) => { if (${when === 'after'}) real(...a); process.kill(process.pid, 'SIGKILL'); };
          syncBuiltinESMExports();
          replaceProjectFile(${JSON.stringify(p)}, ${JSON.stringify(text)}, readProjectVersion(${JSON.stringify(p)}));`], { timeout: 60_000 });
        const replaced = step === 'renameSync' && when === 'after';
        eq([r.signal, readFileSync(p, 'utf8') === (replaced ? text : OLD), readdirSync(m).length], ['SIGKILL', true, replaced ? 1 : 2], `killed ${when} ${step}, ${size}: whole`);
        writeProjectFile(p, 'next\n');
        eq([readFileSync(p, 'utf8'), readdirSync(m)], ['next\n', ['PLAN.md']], `killed ${when} ${step}, ${size}: the next write works and clears`);
      }
    }
    const a = join(m, 'PLAN-ARCHIVE.md');
    eq([whileBroken(half, () => writeProjectFile(a, OLD)), existsSync(a)], ['ENOSPC', false], 'full disk: a new file is not left with half the text');
    writeFileSync(p, '');
    eq([whileBroken(half, () => fillEmptyProjectFile(p, OLD)), readFileSync(p, 'utf8'), readdirSync(m)], ['ENOSPC', '', ['PLAN.md']], 'full disk: an empty file stays empty');
    const reset = () => { rmSync(m, { recursive: true }); mkdirSync(m); writeFileSync(p, OLD); };
    const fails = (code: string) => () => { throw Object.assign(new Error(code), { code }); };
    const isNew = (path: unknown) => String(path).endsWith('.wahssboard-new');
    // The descriptor of the new file, for the calls after the open.
    let fresh = -1;
    const noted = { openSync: (path: string, flags: string | number, mode?: number) => {
      const fd = real.openSync(path, flags, mode);
      if (isNew(path)) fresh = fd;
      return fd;
    } };

    // Another program saves while the new text is written: 409, and theirs stays.
    for (const [what, save] of [
      ['as a new file', () => { writeFileSync(other, 'theirs'); real.renameSync(other, p); }],
      ['as a new file with the same length and time', () => { writeFileSync(other, 'x'.repeat(Buffer.byteLength(OLD))); utimesSync(other, 1_900_000_000, 1_900_000_000); real.renameSync(other, p); }],
      ['in place, another length', () => writeFileSync(p, 'theirs')],
      ['in place, the same length', () => { writeFileSync(p, 'x'.repeat(Buffer.byteLength(OLD))); utimesSync(p, 1, 1); }],
      ['in place, the same time', () => { const s = statSync(p, { bigint: false }); writeFileSync(p, 'theirs'); utimesSync(p, s.atime, s.mtime); }],
      ['by removing it', () => unlinkSync(p)],
    ] as const) {
      reset();
      utimesSync(p, 1_900_000_000, 1_900_000_000);
      let theirs: string | null = null, status = 0;
      const got = whileBroken({ fsyncSync: () => { save(); theirs = existsSync(p) ? readFileSync(p, 'utf8') : null; } }, () => {
        try { writeProjectFile(p, 'mine'); } catch (e) { status = e.status; throw e; }
      });
      eq([got, status, existsSync(p) ? readFileSync(p, 'utf8') === theirs : theirs === null, readdirSync(m).filter(isNew)], ['file-changed', 409, true, []], `saved by another program meanwhile, ${what}`);
    }
    // Somebody reads the file, another program saves it, and then the first one writes.
    for (const [what, save, isTheirs] of [
      ['another text', () => { writeFileSync(other, 'theirs'); real.renameSync(other, p); }, true],
      ['another text with the same length and time', () => { const s = statSync(p); writeFileSync(p, 'x'.repeat(Buffer.byteLength(OLD))); utimesSync(p, s.atime, s.mtime); }, true],
      ['another text at the end', () => writeFileSync(p, `${OLD}theirs`), true],
      ['another time', () => utimesSync(p, 1, 1), false],
      ['other permissions', () => chmodSync(p, 0o600), false],
      ['a new file with the same text', () => { writeFileSync(other, OLD); real.renameSync(other, p); }, true],
    ] as const) for (const when of ['before the write', 'during it'] as const) {
      reset();
      utimesSync(p, 1_900_000_000, 1_900_000_000);
      const was = readProjectVersion(p);
      if (what === 'another text with the same length and time' && when === 'during it') continue; // tried above
      const got = whileBroken(when === 'during it' ? { fsyncSync: save } : {}, () => { if (when === 'before the write') save(); return replaceProjectFile(p, 'mine', was); });
      eq([got, readFileSync(p, 'utf8') === 'mine', readdirSync(m)], isTheirs ? ['file-changed', false, ['PLAN.md']] : [undefined, true, ['PLAN.md']], `the file gets ${what} ${when}: ${isTheirs ? '409' : 'it is written'}`);
    }
    // The archive is created by another program at the same moment.
    reset();
    eq([whileBroken({ openSync: (path: string, flags: string | number, mode?: number) => {
      if (path === a && flags === 'wx') writeFileSync(a, 'theirs');
      return real.openSync(path, flags, mode);
    } }, () => writeProjectFile(a, 'mine')), readFileSync(a, 'utf8')], ['file-changed', 'theirs'], 'a new file that another program creates first');
    // An error after another program has put its own file there: theirs is not removed.
    reset();
    eq([whileBroken({ writeFileSync: (fd: number) => { real.writeFileSync(other, 'theirs'); real.renameSync(other, a); real.writeFileSync(fd, 'half'); throw full(); } }, () => writeProjectFile(a, 'mine')), readFileSync(a, 'utf8')], ['ENOSPC', 'theirs'], 'an error in a new file that another program has replaced');

    // The text must reach the disk in every way of writing.
    reset();
    eq([whileBroken({ fsyncSync: fails('EIO') }, () => createProjectFile(a, 'new')), existsSync(a)], ['EIO', false], 'a new file whose text does not reach the disk');
    linkSync(p, other);
    eq([whileBroken({ fsyncSync: fails('EIO') }, () => writeProjectFile(p, 'new')), readFileSync(p, 'utf8') === OLD], ['EIO', true], 'in place, a text that does not reach the disk');
    // A file system without permissions, or that cannot say when a text is on the disk.
    for (const missing of ['EINVAL', 'ENOTSUP', 'ENOSYS']) {
      reset();
      const without = { fsyncSync: fails(missing), fchmodSync: fails(missing) };
      eq([whileBroken(without, () => { writeProjectFile(p, 'new'); writeProjectFile(a, 'new'); }), readFileSync(p, 'utf8'), readFileSync(a, 'utf8')], [undefined, 'new', 'new'], `${missing} from the file system: written`);
      linkSync(p, other);
      eq([whileBroken(without, () => writeProjectFile(p, 'newer')), readFileSync(other, 'utf8')], [undefined, 'newer'], `${missing} from the file system, in place: written`);
    }

    // The new file belongs to somebody else until it gets the old one's owner.
    const foreign = { ...noted, fstatSync: (fd: number) => { const s = real.fstatSync(fd); if (fd === fresh) s.gid++; return s; } };
    for (const [answer, inPlace] of [[null, false], ['EPERM', true], ['ENOSYS', true]] as const) {
      reset();
      const before = statSync(p);
      let asked: unknown[] = [];
      fresh = -1;
      const got = whileBroken({ ...foreign, fchownSync: (fd: number, uid: number, gid: number) => { asked = [fd === fresh, uid, gid]; if (answer) fails(answer)(); } }, () => writeProjectFile(p, 'new'));
      eq([got, asked, readFileSync(p, 'utf8'), statSync(p).ino === before.ino, readdirSync(m)], [undefined, [true, before.uid, before.gid], 'new', inPlace, ['PLAN.md']], `another owner, ${answer ?? 'which can be set'}: ${inPlace ? 'in place' : 'a new file'}`);
    }
    // Nobody else can open the new file before it has the permissions of the old one.
    reset();
    let first = -1;
    whileBroken({ fchmodSync: (fd: number, mode: number) => { first = real.fstatSync(fd).mode & 0o777; real.fchmodSync(fd, mode); } }, () => writeProjectFile(p, 'new'));
    eq(first, 0o600, 'the new file is closed to others until its permissions are set');
    // A link that gets the name of the new file just before it is made is not followed.
    reset();
    eq([whileBroken({ openSync: (path: string, flags: string | number, mode?: number) => { if (isNew(path)) symlinkSync(secret, path); return real.openSync(path, flags, mode); } }, () => writeProjectFile(p, 'new')), readFileSync(p, 'utf8') === OLD, readFileSync(secret, 'utf8') === SECRET], ['file-changed', true, true], 'a link with the name of the new file');

    // What a crash left behind is removed when its process is gone, and nothing else is.
    reset();
    const gone = spawnSync(process.execPath, ['-e', '']).pid, hex = '0123456789ab';
    const left = (pid: number, name = 'PLAN.md') => `.${name}.${pid}-${hex}.wahssboard-new`;
    // 1 belongs to another user: it runs, but may not be signalled.
    const kept = [left(process.ppid), left(1), left(gone, 'PLAN-ARCHIVE.md'), '.PLAN.md.wahssboard-new', `.PLAN.md.${gone}-short.wahssboard-new`, `PLAN.md.${gone}-${hex}.wahssboard-new`, `.PLAN.md.${gone}-${hex}.wahssboard-new.md`];
    for (const n of [...kept, left(gone), left(process.pid)]) writeFileSync(join(m, n), 'half');
    writeProjectFile(p, 'new');
    eq([readFileSync(p, 'utf8'), readdirSync(m).sort()], ['new', [...kept, 'PLAN.md'].sort()], 'left behind: only what a process that is gone was writing');
    for (const [what, make] of [['a link', (x: string) => symlinkSync(secret, x)], ['a folder', (x: string) => mkdirSync(x)]] as const) {
      reset();
      make(join(m, left(gone)));
      make(join(m, '.PLAN.md.wahssboard-new'));
      writeProjectFile(p, 'new');
      eq([readFileSync(p, 'utf8'), readdirSync(m).length, readFileSync(secret, 'utf8') === SECRET], ['new', 3, true], `${what} with such a name: stays, and stops nothing`);
    }
    // Another process writes and is killed halfway, between the check and the renaming here.
    reset();
    const interrupted = `
      import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
      import { readProjectVersion, replaceProjectFile } from ${JSON.stringify(join(HERE, 'project-file.ts'))};
      const real = fs.writeFileSync;
      fs.writeFileSync = fd => { real(fd, 'ha'); process.kill(process.pid, 'SIGKILL'); };
      syncBuiltinESMExports();
      replaceProjectFile(${JSON.stringify(p)}, 'half', readProjectVersion(${JSON.stringify(p)}));`;
    let signal: unknown = null;
    eq([whileBroken({ renameSync: (from: string, to: string) => { signal = spawnSync(process.execPath, ['--input-type=module', '-e', interrupted], { timeout: 60_000 }).signal; real.renameSync(from, to); } }, () => writeProjectFile(p, 'mine')), signal, readFileSync(p, 'utf8'), readdirSync(m).length], [undefined, 'SIGKILL', 'mine', 2], 'two processes, and the other one is killed halfway: this text is whole');
    writeProjectFile(p, 'next');
    eq(readdirSync(m), ['PLAN.md'], 'two processes: what the other one left is removed');
    // The new file is taken for one that was left behind, as when the process is in a container.
    reset();
    eq([whileBroken({ renameSync: (from: string, to: string) => { unlinkSync(from); real.renameSync(from, to); } }, () => writeProjectFile(p, 'mine')), readFileSync(p, 'utf8') === OLD], ['file-changed', true], 'the new file is removed by another program');
  }
  if (root) console.log('SKIPPED  file permissions: the tests run as root');
  else {
    const p = join(project('permissions'), 'PLAN.md');
    writeFileSync(p, 'x');
    chmodSync(p, 0o444);
    eq([readProjectFile(p), code(() => writeProjectFile(p, 'y')), code(() => assertProjectFileWritable(p)), readProjectFile(p)], ['x', 'file-read-only', 'file-read-only', 'x'], 'a write-protected file');
    chmodSync(p, 0o000);
    eq(code(() => readProjectFile(p)), 'file-unreadable', 'an unreadable file');
    chmodSync(p, 0o644);
    chmodSync(join(dir, 'permissions'), 0o555);
    eq(code(() => writeProjectFile(join(dir, 'permissions', 'PLAN-ARCHIVE.md'), 'y')), 'file-read-only', 'a write-protected folder: a new file');
    const existing = statSync(p).ino;
    eq([code(() => writeProjectFile(p, 'z')), readFileSync(p, 'utf8'), statSync(p).ino === existing], [undefined, 'z', true], 'a write-protected folder: the file in it is written in place');
    chmodSync(join(dir, 'permissions'), 0o755);
  }

  // ── No other module touches the files ──
  // A new module that reads or writes files stops here until somebody has looked at which
  // files they are.
  {
    const importers = readdirSync(HERE).filter(f => f.endsWith('.ts') && !f.endsWith('-test.ts') && /^import (?!type ).*'node:fs(\/promises)?'/m.test(readFileSync(join(HERE, f), 'utf8')));
    eq(importers.sort(), ['card-history.ts', 'code-freshness.ts', 'index.ts', 'paths.ts', 'project-file.ts', 'project-registry.ts', 'ui-state.ts', 'write-queue.ts'], 'the modules in server/ that use the file system');
    const call = (f: string) => [...readFileSync(join(HERE, f), 'utf8').matchAll(/\b(?:readFileSync|writeFileSync|existsSync|renameSync|mkdirSync|statSync|openSync)\(([^,)]+)/g)].map(m => m[1]);
    eq([...new Set(call('index.ts'))].sort(), ['DIST_DIR', 'LAST_SERVER_WRITES_PATH', 'LAST_UI_WRITES_PATH', 'STATE_DIR', 'tmpPath'], 'index.ts: only the state and the bundle are read directly');
    eq(/(?:readFileSync|writeFileSync)\((?!path, 'utf8'|tmp,)/.test(readFileSync(join(HERE, 'project-registry.ts'), 'utf8')), false, 'project-registry.ts: only the registry is read and written directly');
  }

  // ── The server ──
  const card = (id: string, title = id) => `### ${title}\nText.\n- **Id:** ${id}\n- **Type:** task\n`;
  const PLAN = `# P\n\n## Backlog\n\n${card('b:1')}\n### Heading\n\n## Doing\n\n## Own\n\n## Done\n\n${Array.from({ length: 11 }, (_, i) => card(`d:${i}`)).join('\n')}`;
  const name = ['linked', 'archivelink', 'without', 'last', 'whole', 'queue', 'latin', 'latinarchive', 'totheplan', 'folder', 'pipe'];
  const plans = Object.fromEntries(name.map(n => [n, join(project(`s-${n}`), 'PLAN.md')]));
  const archive = (n: string) => join(dir, `s-${n}`, 'PLAN-ARCHIVE.md');
  symlinkSync(secret, plans.linked);
  symlinkSync(secret, archive('linked'));
  symlinkSync(join(outsideDir, 'missing.md'), plans.without);
  for (const n of ['archivelink', 'last', 'whole', 'queue']) writeFileSync(plans[n], PLAN);
  symlinkSync(secret, archive('archivelink'));
  for (const n of ['totheplan', 'folder']) writeFileSync(plans[n], PLAN);
  symlinkSync('PLAN.md', archive('totheplan'));
  mkdirSync(archive('folder'));
  spawnSync('mkfifo', [plans.pipe]);
  chmodSync(plans.last, 0o444);
  const LATIN = Buffer.from(PLAN.replace('Heading', 'Smörgåsbord'), 'latin1'), LATIN_ARCHIVE = Buffer.from('# P – Archive\n\n### Smörgåsbord\n', 'latin1');
  writeFileSync(plans.latin, LATIN);
  writeFileSync(plans.latinarchive, PLAN);
  writeFileSync(archive('latinarchive'), LATIN_ARCHIVE);
  const register = join(dir, 'config.json');
  writeFileSync(register, JSON.stringify({ projects: name.map(n => ({ name: n, path: plans[n] })) }));
  const port = await new Promise<number>(r => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const n = (s.address() as AddressInfo).port; s.close(() => r(n)); }); });
  const url = `http://127.0.0.1:${port}`;
  const env = { ...process.env, HOME: dir, PORT: String(port), WAHSS_URL: url, WAHSS_CONFIG: register, WAHSS_STATE_DIR: join(dir, 'state'), XPC_SERVICE_NAME: '' };
  server = spawn(process.execPath, [resolve(HERE, 'index.ts')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const s of [server.stdout, server.stderr]) s?.on('data', d => { log += d; });
  const end = Date.now() + 120_000;
  while (!(await fetch(`${url}/api/projects`).then(r => r.ok, () => false))) {
    if (Date.now() > end || server.exitCode !== null) throw new Error(`the server did not start: ${log}`);
    await new Promise<void>(r => setTimeout(r, 100));
  }
  const call = async (method: string, path: string, body?: object, headers = {}) => {
    const r = await fetch(`${url}/api/${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const text = await r.text();
    let data: any = null;
    try { data = JSON.parse(text); } catch { /* the archive is text */ }
    return { status: r.status, text, data };
  };

  // Every route with a project, on a plan that is a link out. The list is compared with the
  // code, so a new route must be added here.
  const ID = 'h%3A1';
  const touchedRoutes: [string, string, object?][] = [
    ['GET', 'board/:project'], ['PUT', 'board/:project', { columns: [{ id: 'backlog', cards: [] }] }],
    ['GET', 'cards/:project/:cardId'], ['PATCH', 'cards/:project/:cardId', { title: 'X' }], ['DELETE', 'cards/:project/:cardId'],
    ['POST', 'cards/:project/:cardId/archive', {}], ['POST', 'cards/:project', { title: 'X' }],
    ['POST', 'apply/:project', { ops: [{ op: 'delete', id: 'h:1' }] }],
    ['GET', 'repair/:project'], ['POST', 'repair/:project', { write: true, mtime: 1 }],
    ['POST', 'columns/:project', { name: 'New' }], ['PATCH', 'columns/:project/:columnId', { name: 'New' }], ['DELETE', 'columns/:project/:columnId'],
    ['POST', 'team/:project', { kind: 'agent', name: 'New' }], ['PATCH', 'team/:project/:id', { name: 'New' }], ['DELETE', 'team/:project/:id'],
    ['POST', 'doc-title/:project', { title: 'X' }], ['POST', 'headers/:project', { title: 'X', column: 'backlog' }],
    ['GET', 'archive/:project'], ['GET', 'prune/:project'], ['POST', 'prune/:project', {}],
  ];
  const untouchedRoutes = ['POST plan/:project', 'GET queue/:project', 'GET pause/:project', 'POST pause/:project', 'DELETE pause/:project', 'DELETE pause/:project/:holder', 'GET locks/:project', 'GET history/:project'];
  const inCodeRoutes = [...readFileSync(join(HERE, 'index.ts'), 'utf8').matchAll(/^router\.(\w+)\('\/api\/([^']*:project[^']*)'/gm)].map(m => `${m[1].toUpperCase()} ${m[2]}`);
  eq([...touchedRoutes.map(([m, p]) => `${m} ${p}`), ...untouchedRoutes].sort(), inCodeRoutes.sort(), 'every route with a project is in the list');
  for (const [method, route, body] of touchedRoutes) {
    const r = await call(method, route.replace(':project', 'linked').replace(':cardId', ID).replace(':columnId', 'own'), body);
    eq([r.status, r.data?.code, /Password|abc123/.test(r.text)], [403, 'file-is-link', false], `link out: ${method} ${route}`);
  }
  eq([(await call('POST', 'plan/linked', {})).status, (await call('POST', 'plan/without', {})).status, existsSync(join(outsideDir, 'missing.md'))], [409, 409, false], 'link out and link without a target: the plan is not created');
  const g = await call('GET', 'board/without');
  eq([g.status, g.data.code, g.data.params.file], [403, 'file-is-link', 'PLAN.md'], 'link without a target: the board says so');
  const list = await call('GET', 'projects');
  eq([list.data.projects.map((p: any) => [p.name, p.exists, p.counts === null]), /Password/.test(list.text)],
    [[['linked', true, true], ['archivelink', true, false], ['without', true, true], ['last', true, false], ['whole', true, false], ['queue', true, false], ['latin', true, true], ['latinarchive', true, false], ['totheplan', true, false], ['folder', true, false], ['pipe', true, true]], false], 'the project list: the other projects are counted, the linked one is not');

  // A file in another encoding is neither read nor written, by any route.
  for (const [method, route, body] of touchedRoutes) {
    if (/archive\/:project|prune|doc-title/.test(route)) continue; // about the archive, below
    const r = await call(method, route.replace(':project', 'latin').replace(':cardId', ID).replace(':columnId', 'own'), method === 'POST' && route.startsWith('repair') ? {} : body); // repair checks mtime first
    eq([r.status, r.data?.code, r.data?.error?.includes(plans.latin), readFileSync(plans.latin).equals(LATIN)], [422, 'file-not-utf8', true, true], `not UTF-8: ${method} ${route}`);
  }
  for (const [what, r] of [
    ['the-archive', await call('GET', 'archive/latinarchive')],
    ['archive', await call('POST', 'cards/latinarchive/b%3A1/archive', {})],
    ['archive in a batch', await call('POST', 'apply/latinarchive', { ops: [{ op: 'archive', id: 'b:1' }] })],
    ['prune', await call('POST', 'prune/latinarchive', {})],
    ['the archive\'s heading', await call('POST', 'doc-title/latinarchive', { title: 'X', file: 'archive' })],
  ] as const) eq([r.status, r.data?.code, readFileSync(archive('latinarchive')).equals(LATIN_ARCHIVE), readFileSync(plans.latinarchive, 'utf8') === PLAN], [422, 'file-not-utf8', true, true], `not UTF-8: ${what}`);
  {
    const r = await call('PATCH', 'cards/latinarchive/b%3A1', { column: 'done' });
    eq([r.status, r.data.archived, /is not UTF-8/.test(r.data.notices?.[0]), readFileSync(archive('latinarchive')).equals(LATIN_ARCHIVE)], [200, [], true, true], 'not UTF-8: a full Done is saved, and the cards stay');
  }

  eq([(await call('GET', 'board/pipe')).data?.code, (await call('PATCH', 'cards/pipe/x', { title: 'X' })).data?.code], ['file-is-special', 'file-is-special'], 'the plan is a pipe: the server answers');

  // The archive is a link to the plan, or a folder: the card never disappears, and the
  // response says that a change is saved when it is.
  for (const [n, code, says] of [['totheplan', 'file-is-link', 'PLAN-ARCHIVE.md is a link to PLAN.md'], ['folder', 'file-is-folder', 'PLAN-ARCHIVE.md is a folder']]) {
    for (const [what, r] of [
      ['archive', await call('POST', `cards/${n}/b%3A1/archive`, {})],
      ['archive in a batch', await call('POST', `apply/${n}`, { ops: [{ op: 'archive', id: 'b:1' }] })],
      ['a move to a full Done in a batch', await call('POST', `apply/${n}`, { ops: [{ op: 'move', id: 'b:1', column: 'done' }] })],
      ['the-archive', await call('GET', `archive/${n}`)],
    ] as const) eq([r.status, r.data?.code, readFileSync(plans[n], 'utf8') === PLAN], [403, code, true], `${n}: ${what} is refused, the plan is untouched`);
    const newCard = await call('POST', `cards/${n}`, { title: 'Only one', column: 'done' });
    eq([newCard.status, newCard.data?.archived, newCard.data?.notices?.[0].startsWith('the change was saved, but '), newCard.data?.notices?.[0].includes(says)], [200, [], true, true], `${n}: a new card in a full Done is saved, and the response says so`);
    eq([readFileSync(plans[n], 'utf8').split('### Only one').length, readFileSync(plans[n], 'utf8').match(/Id:\*\* d:/g)?.length], [2, 11], `${n}: the card is there once, and nothing has disappeared`);
  }

  // Only the archive is a link out: the plan works, and nothing leaves it.
  {
    eq((await call('GET', 'archive/archivelink')).data?.code, 'file-is-link', 'archive link: the archive is not read');
    for (const [what, r] of [
      ['archive', await call('POST', 'cards/archivelink/b%3A1/archive', {})],
      ['archive in a batch', await call('POST', 'apply/archivelink', { ops: [{ op: 'archive', id: 'b:1' }] })],
      ['the archive\'s heading', await call('POST', 'doc-title/archivelink', { title: 'X', file: 'archive' })],
    ] as const) eq([r.status, r.data?.code, readFileSync(plans.archivelink, 'utf8') === PLAN], [403, 'file-is-link', true], `archive link: ${what}, the plan is untouched`);
    // Done gets too full: the change is saved, no card disappears, and the response says why.
    const r = await call('PATCH', 'cards/archivelink/b%3A1', { column: 'done' });
    const after = readFileSync(plans.archivelink, 'utf8').split('## Done')[1];
    eq([r.status, r.data.archived, r.data.notices?.length, r.data.notices?.[0].includes('PLAN-ARCHIVE.md is a link to'), after.match(/^- \*\*Id:/gm)?.length], [200, [], 1, true, 12], 'archive link: a move to a full Done');
    const b = (await call('GET', 'board/archivelink')).data;
    const put = await call('PUT', 'board/archivelink', { mtime: b.mtime, columns: b.columns.map((k: any) => ({ id: k.id, cards: k.cards.map((c: any) => ({ id: c.id })) })) });
    eq([put.status, put.data.notices?.length], [200, 1], 'archive link: a drag');
    const newCard = await call('POST', 'cards/archivelink', { title: 'New', column: 'done' });
    eq([newCard.status, newCard.data.notices?.length], [200, 1], 'archive link: a new card');
  }
  eq(readFileSync(secret, 'utf8'), SECRET, 'the file outside is untouched by every route');

  // CONTROL: the same calls on a project without links go through.
  {
    const r = await call('PATCH', 'cards/whole/b%3A1', { column: 'done' });
    eq([r.status, r.data.archived.length, r.data.notices, existsSync(archive('whole'))], [200, 1, undefined, true], 'CONTROL without a link: the surplus is archived');
  }
  if (!root) {
    const r = await call('PATCH', 'cards/last/b%3A1', { title: 'X' });
    eq([r.status, r.data?.code, r.data?.error.includes(plans.last)], [403, 'file-read-only', true], 'write-protected plan: an error with the file\'s name');
    // The archive is written after the plan when Done is full, so a refusal there is enough.
    for (const [what, a] of [['a move to a full Done', await call('PATCH', 'cards/last/b%3A1', { column: 'done' })], ['a new card in a full Done', await call('POST', 'cards/last', { title: 'New', column: 'done' })], ['archive', await call('POST', 'cards/last/b%3A1/archive', {})], ['in a batch', await call('POST', 'apply/last', { ops: [{ op: 'archive', id: 'b:1' }] })]] as const) {
      eq([a.status, a.data?.code, existsSync(archive('last'))], [403, 'file-read-only', false], `write-protected plan: ${what}, the card does not end up in the archive`);
    }
  }
  // A queued change, and the plan is replaced by a link while it waits.
  {
    const pause = (await call('POST', 'pause/queue', { ttlSeconds: 600 })).data;
    const queued = await call('POST', 'apply/queue', { ops: [{ op: 'edit', id: 'b:1', title: 'X' }] }, { 'X-Wahss-Defer': '1' });
    eq(queued.status, 202, 'queue: the change is queued');
    unlinkSync(plans.queue);
    symlinkSync(secret, plans.queue);
    await call('DELETE', `pause/queue/${pause.holder}`);
    let post: any;
    const limit = Date.now() + 60_000;
    do { post = (await call('GET', 'queue/queue')).data.entries?.[0]; if (post?.status === 'queued') await new Promise<void>(r => setTimeout(r, 100)); } while (post?.status === 'queued' && Date.now() < limit);
    eq([post?.status, /is a link to/.test(JSON.stringify(post)), readFileSync(secret, 'utf8') === SECRET], ['failed', true, true], 'queue: the change fails and says why');
  }
  // The CLI: the error, and init in a cloned repository.
  {
    const clone = project('clone');
    const other = join(outsideDir, 'other.md');
    writeFileSync(other, SECRET);
    symlinkSync(other, join(clone, 'PLAN.md'));
    const wahss = (...args: string[]) => spawnSync(process.execPath, [resolve(HERE, '..', 'bin', 'wahss'), ...args], { cwd: clone, env, encoding: 'utf8' });
    const list = wahss('list', '--project', 'linked');
    eq([list.status, list.stdout, list.stderr.includes(`PLAN.md is a link to ${secret}, so Wahssboard does not read or write it`)], [1, '', true], `wahss list: says what is wrong (${list.stderr})`);
    const init = wahss('init');
    eq([init.status, init.stderr.includes(`PLAN.md is a link to ${other}`), readFileSync(register, 'utf8').includes('clone')], [1, true, false], `wahss init: a link out is not registered (${init.stderr})`);
  }
} finally {
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nproject-file-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
