// All reading and writing of a project's PLAN.md and its archive goes through this
// module. server/project-file-test.ts fails on a module that does it on its own.
//
// The server reads and writes only the project's own files. A repo can be cloned
// from somebody else, and git keeps symlinks: PLAN.md could point at any file on the
// computer, and PLAN-ARCHIVE.md at PLAN.md. Both must therefore be ordinary files in the
// project folder. A link, a folder or a special file is refused, wherever it leads.
//
// The project folder itself may be a symlink: it is in the project list, so the user
// chose it.
//
// The check is on the file that is open: it is compared with what is at the path
// after opening, and only then used. O_NONBLOCK: otherwise a named pipe would make
// the server wait forever.
//
// A hard link cannot be told from an ordinary file, but git cannot carry one, so a
// clone never has any.
//
// After an error or a crash the file has the old text or the new one, never half of one or
// nothing. The new text goes into a file of its own next to it, which then takes its name.
import { randomBytes } from 'node:crypto';
import { closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Stats } from 'node:fs';
import { message } from './messages.ts';
import type { Message } from './messages.ts';

export const ARCHIVE_NAME = 'PLAN-ARCHIVE.md';
// The name of the archive in earlier versions. Such a file is used until the user renames it.
export const OLD_ARCHIVE_NAME = 'ARCHIVE.md';

/** The file may not or cannot be used. The server answers with `status` and the text. */
export class ProjectFileError extends Error {
  readonly status: number;
  readonly coded: Message;
  /** When the file was saved, if somebody else saved it. The clients read it as: read again and redo. */
  readonly diskMtime: number | undefined;
  constructor(coded: Message, status = 403, diskMtime?: number) {
    super(coded.error);
    this.status = status;
    this.coded = coded;
    this.diskMtime = diskMtime;
  }
}

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException)?.code ?? '';
const isMissing = (e: unknown) => codeOf(e) === 'ENOENT' || codeOf(e) === 'ENOTDIR';

// The errors from the system that the user can do something about. The rest go on.
function explained(e: unknown, path: string, code: 'file-unreadable' | 'file-read-only'): unknown {
  if (!['EACCES', 'EPERM', 'EROFS'].includes(codeOf(e))) return e;
  return new ProjectFileError(message(code, { file: basename(path), path, reason: codeOf(e) }));
}

// The ordinary file at the path, or null when there is nothing.
function plainFile(path: string): Stats | null {
  let s: Stats;
  try { s = lstatSync(path); } catch (e) {
    if (isMissing(e)) return null;
    throw explained(e, path, 'file-unreadable');
  }
  if (s.isSymbolicLink()) throw new ProjectFileError(message('file-is-link', { file: basename(path), path, target: readlinkSync(path) }));
  if (s.isDirectory()) throw new ProjectFileError(message('file-is-folder', { path }));
  if (!s.isFile()) throw new ProjectFileError(message('file-is-special', { path }));
  return s;
}

// Opens the file and runs `use` on it. null when it does not exist.
function withFile<T>(path: string, flags: number, use: (fd: number) => T): T | null {
  // If the file is replaced right then (git and editors write a new one and rename it), open
  // the new one.
  for (let attempt = 0; attempt < 3; attempt++) {
    let fd: number;
    try { fd = openSync(path, flags | constants.O_NONBLOCK); } catch (e) {
      if (plainFile(path) === null) return null;
      // It was gone and came back.
      if (isMissing(e)) continue;
      throw e;
    }
    try {
      const [there, opened] = [plainFile(path), fstatSync(fd)];
      if (there !== null && there.dev === opened.dev && there.ino === opened.ino) return use(fd);
    } finally { closeSync(fd); }
  }
  throw changed(path);
}

function changed(path: string): ProjectFileError {
  let mtime: number | undefined;
  try { mtime = lstatSync(path).mtimeMs; } catch { /* it is gone */ }
  return new ProjectFileError(message('file-changed'), 409, mtime);
}
const missing = (path: string) => Object.assign(new Error(`ENOENT: no such file, ${path}`), { code: 'ENOENT' });

export function projectFileExists(path: string): boolean {
  return plainFile(path) !== null;
}

/**
 * Is the folder `outer`, or somewhere in it? Links are followed. Throws when one is missing.
 *
 * The folders are compared and not their paths: one folder can have several, such as
 * /System/Volumes/Data/Users and /Users on a Mac.
 */
export function isFolderIn(folder: string, outer: string): boolean {
  const { dev, ino } = statSync(outer, { bigint: true });
  for (let at = realpathSync.native(folder); ; at = dirname(at)) {
    const s = statSync(at, { bigint: true });
    if (s.dev === dev && s.ino === ino) return true;
    if (at === dirname(at)) return false;
  }
}

/** Like `statSync`: throws ENOENT when the file is missing. */
export function statProjectFile(path: string): Stats {
  const s = plainFile(path);
  if (s === null) throw missing(path);
  return s;
}

/** The bytes of the file. Throws ENOENT when it is missing. */
export function readProjectBytes(path: string): Buffer {
  let bytes: Buffer | null;
  try { bytes = withFile(path, constants.O_RDONLY, fd => readFileSync(fd)); } catch (e) {
    throw explained(e, path, 'file-unreadable');
  }
  if (bytes === null) throw missing(path);
  return bytes;
}

/**
 * The text of the file, with a BOM kept. A file in another encoding is refused: it
 * would be read with replacement characters, which the next change would write back.
 * Every write reads the file first, so it is not written either.
 */
export function readProjectFile(path: string): string {
  return decoded(path, readProjectBytes(path));
}

function decoded(path: string, bytes: Buffer): string {
  try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch {
    throw new ProjectFileError(message('file-not-utf8', { path }), 422);
  }
}

/** A file as it was read. Whoever writes the file must have one, see `replaceProjectFile`. */
export type ReadVersion = { bytes: Buffer; text: string; stat: Stats; };

/** The file and which one it was, or null when it is missing. */
export function readProjectVersion(path: string): ReadVersion | null {
  try {
    // The stat is taken first: a save during the read then makes the file another one.
    return withFile(path, constants.O_RDONLY, fd => {
      const stat = fstatSync(fd), bytes = readFileSync(fd);
      return { bytes, text: decoded(path, bytes), stat };
    });
  } catch (e) { throw explained(e, path, 'file-unreadable'); }
}

/** The bytes of an ordinary file, or null for anything else: nothing there, a link, a folder. */
export function readIfOrdinary(path: string): Buffer | null {
  try {
    if (!lstatSync(path).isFile()) return null;
    return withFile(path, constants.O_RDONLY, fd => readFileSync(fd));
  } catch (e) {
    if (isMissing(e)) return null;
    throw explained(e, path, 'file-unreadable');
  }
}

// Removes the file at the path if it still is the one that is open.
function removeOwn(path: string, fd: number): void {
  try {
    const [there, own] = [lstatSync(path), fstatSync(fd)];
    if (there.dev === own.dev && there.ino === own.ino) unlinkSync(path);
  } catch { /* the first error is the one to tell */ }
}

/**
 * Creates the file. Throws EEXIST when the name is taken, also by a link without a target.
 *
 * Never an archive with the old name: whoever wants one has read it, and then it got its new
 * name. Every way to a new file goes through here.
 */
export function createProjectFile(path: string, text: string): void {
  if (basename(path) === OLD_ARCHIVE_NAME) throw changed(path);
  const fd = openSync(path, 'wx');
  try {
    writeFileSync(fd, text, 'utf8');
    ifSupported(() => fsyncSync(fd));
  } catch (e) {
    removeOwn(path, fd);
    throw e;
  } finally { closeSync(fd); }
}

// The name of the new file until it takes the place of the old one. Every write has its own, so
// that no other process can put half a text there between the check and the renaming.
const NEW_END = '.wahssboard-new';
const newName = (path: string) => join(dirname(path), `.${basename(path)}.${process.pid}-${randomBytes(6).toString('hex')}${NEW_END}`);

// A write is over before the next one starts, so a file with the number of this process is left
// from an earlier one with the same number.
function isRunning(pid: number): boolean {
  if (pid === process.pid) return false;
  try { process.kill(pid, 0); } catch (e) { return codeOf(e) !== 'ESRCH'; }
  return true;
}

// Removes what a crash left behind: ordinary files with exactly such a name, when the process that
// wrote them is gone. If it runs after all, in a container or on another computer, its write gives
// 409 and nothing is lost.
function removeLeftovers(path: string): void {
  const start = `.${basename(path)}.`;
  try {
    for (const name of readdirSync(dirname(path))) {
      if (!name.startsWith(start) || !name.endsWith(NEW_END)) continue;
      const pid = /^(\d{1,10})-[0-9a-f]{12}$/.exec(name.slice(start.length, -NEW_END.length))?.[1];
      if (pid === undefined || isRunning(Number(pid))) continue;
      const left = join(dirname(path), name);
      if (lstatSync(left).isFile()) unlinkSync(left);
    }
  } catch { /* they are only in the way of a tidy folder */ }
}

// Some file systems have no permissions, or cannot say when a text is on the disk. The write goes
// on without it.
const notSupported = (e: unknown) => ['EINVAL', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(codeOf(e));
function ifSupported(f: () => void): void {
  try { f(); } catch (e) { if (!notSupported(e)) throw e; }
}

// The folder or the file does not allow a new file in its place. EBUSY: the file is mounted on
// its own, as in a container.
const notAllowed = (e: unknown) => ['EACCES', 'EPERM', 'EROFS', 'EBUSY'].includes(codeOf(e));

// An empty file next to the old one, with the same owner and permissions. null when one cannot be
// made here. Extended attributes, such as the tags in Finder, do not follow: Node cannot read them.
function openNew(fresh: string, old: Stats): number | null {
  let fd: number;
  try { fd = openSync(fresh, 'wx', 0o600); } catch (e) {
    if (notAllowed(e)) return null;
    throw e;
  }
  try {
    const own = fstatSync(fd);
    if (own.uid !== old.uid || own.gid !== old.gid) fchownSync(fd, old.uid, old.gid);
    ifSupported(() => fchmodSync(fd, old.mode & 0o7777));
    return fd;
  } catch (e) {
    removeOwn(fresh, fd);
    closeSync(fd);
    if (notAllowed(e) || notSupported(e)) return null;
    throw e;
  }
}

// Writes in the file itself, for when no other can take its place. What is longer than the old
// text goes first: a full disk then stops the write before the old text is touched. After an
// error the old text is put back. Only a crash in the middle can leave a mixture.
function writeInPlace(fd: number, text: string, old: Buffer): void {
  const bytes = Buffer.from(text, 'utf8');
  const put = (from: Buffer, start: number, end: number) => {
    for (let at = start; at < end;) at += writeSync(fd, from, at, end - at, at);
  };
  try {
    put(bytes, old.length, bytes.length);
    put(bytes, 0, Math.min(old.length, bytes.length));
    ftruncateSync(fd, bytes.length);
    ifSupported(() => fsyncSync(fd));
  } catch (e) {
    ftruncateSync(fd, old.length);
    put(old, 0, old.length);
    throw e;
  }
}

const isSameFile = (a: Stats | undefined, b: Stats) => a?.dev === b.dev && a.ino === b.ino;

// From the beginning, wherever the last read ended.
function bytesOf(fd: number, size: number): Buffer {
  const bytes = Buffer.alloc(size);
  let at = 0;
  for (let n = -1; n !== 0 && at < size; at += n) n = readSync(fd, bytes, at, size - at, at);
  return bytes.subarray(0, at);
}

// The only way to write over a file. `fd` is the open file at the path, and `was` is what it had
// when it was read. Another file, or another text in it, is somebody else's change and gives 409.
// The time alone does not: a virus scanner, a backup or `touch` can change it and leave the text.
//
// A file with several names (hard links) is written in place, or the other names would keep the
// old text.
function replaceText(path: string, fd: number, text: string, was: { bytes: Buffer; stat: Stats; }): true {
  // Before the bytes are read: a save after that makes the file another one below.
  const old = fstatSync(fd);
  if (!isSameFile(old, was.stat) || !bytesOf(fd, old.size).equals(was.bytes)) throw changed(path);
  removeLeftovers(path);
  const name = newName(path);
  const fresh = old.nlink > 1 ? null : openNew(name, old);
  if (fresh === null) {
    writeInPlace(fd, text, was.bytes);
    return true;
  }
  let refused = false;
  try {
    writeFileSync(fresh, text, 'utf8');
    // Without this a power cut could leave the new name with nothing in it.
    ifSupported(() => fsyncSync(fresh));
    // Another program may have saved the file meanwhile, in place or as a new one. A save between
    // this and the renaming is lost: no file system can compare and rename in one step.
    const now = lstatSync(path, { throwIfNoEntry: false });
    if (!now || !isSameFile(now, old)) throw changed(path);
    if ((now.mtimeMs !== old.mtimeMs || now.size !== old.size) && !bytesOf(fd, now.size).equals(was.bytes)) throw changed(path);
    try { renameSync(name, path); } catch (e) {
      // Somebody took the new file for one that was left behind.
      if (isMissing(e)) throw changed(path);
      if (!notAllowed(e)) throw e;
      refused = true;
    }
  } finally {
    removeOwn(name, fresh);
    closeSync(fresh);
  }
  if (refused) writeInPlace(fd, text, was.bytes);
  return true;
}

// EEXIST: somebody else created it first.
const notWritten = (e: unknown, path: string) => (codeOf(e) === 'EEXIST' ? changed(path) : explained(e, path, 'file-read-only'));

/**
 * Writes the whole file, but only over the version that was read (null: there was none). 409
 * otherwise, also when the file has got another name meanwhile: it is never created again under
 * the old one.
 *
 * There is no way to write without the version: whatever another program saved after the read
 * would be gone without a word.
 */
export function replaceProjectFile(path: string, text: string, was: ReadVersion | null): void {
  try {
    if (was === null) return createProjectFile(path, text);
    const replaced = withFile(path, constants.O_RDWR, fd => replaceText(path, fd, text, was));
    if (replaced === null) throw changed(path);
  } catch (e) { throw notWritten(e, path); }
}

/** Fills a file of 0 bytes. false when it is missing or has content. */
export function fillEmptyProjectFile(path: string, text: string): boolean {
  return withFile(path, constants.O_RDWR, fd => {
    const stat = fstatSync(fd);
    return stat.size === 0 && replaceText(path, fd, text, { bytes: Buffer.alloc(0), stat });
  }) ?? false;
}

/**
 * Throws when the file exists but cannot be written. For whoever writes two files: a
 * card must never end up in the archive without being able to leave the plan.
 */
export function assertProjectFileWritable(path: string): void {
  try { withFile(path, constants.O_RDWR, () => true); } catch (e) { throw explained(e, path, 'file-read-only'); }
}
