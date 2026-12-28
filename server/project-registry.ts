// The project list: which PLAN.md files the server reads and writes. paths.ts
// decides where the file is, this module reads and checks it.
//
// A process uses exactly one list during its life, and an error in it gives an error,
// never another file and never an empty list: that looks like "no projects" in the
// board and the CLI, so it may only mean just that.
//
// Adding a project never changes an existing PLAN.md, two names never point at the
// same file, and the list is written whole or not at all.

import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { createPlanFile } from './bootstrap-plan.ts';
import { parsePlan } from './parser.ts';
import { LAST_SERVER_WRITES_PATH, REGISTRY_PATH } from './paths.ts';
import { ProjectFileError, readProjectBytes } from './project-file.ts';
import { message } from './messages.ts';
import type { Coded, Message } from './messages.ts';

export type Project = { name: string; path: string; color?: string; };
/**
 * `team` is the people and agents, as they stand in the file (team.ts). Unknown keys at the top are
 * kept, but the server does not read them.
 */
export type Registry = { projects: Project[]; team?: unknown[]; };

/** The project list cannot be used. The server answers 503 with the message. */
export class RegistryError extends Error {
  readonly coded: Coded;
  constructor(problem: string | Message) {
    const coded: Coded = typeof problem === 'string' ? { error: problem } : problem;
    super(coded.error);
    this.coded = coded;
  }
}

const reasonOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Is there an entry in the folder? `lstat`, so that a symlink without a target counts
// as one. Only ENOENT means that it is missing: an error about permissions says
// nothing about the file.
export function entryExists(path: string) {
  try { lstatSync(path); return true; } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

function formError(cfg: any): string | null {
  if (!Array.isArray(cfg?.projects)) return '"projects" must be a list';
  if (cfg.team !== undefined && !Array.isArray(cfg.team)) return '"team" must be a list';
  for (const [i, p] of cfg.projects.entries()) {
    if (typeof p?.name !== 'string') return `project ${i + 1} has no "name" (text)`;
    if (typeof p.path !== 'string' || !/^(\/|~\/)/.test(p.path)) {
      return `the project "${p.name}" needs a "path" that starts with / or ~/`;
    }
  }
  return null;
}

/**
 * Reads the project list. Throws `RegistryError` with the name of the file and the
 * reason.
 *
 * A missing file is an empty list only if the server has never written anything.
 * `last-server-writes.json` is written at every write, so it tells a new installation
 * from a list that has disappeared, also after a restart. In an installed package
 * both are under ~/.wahss, and if that whole folder disappears it looks like a new
 * installation.
 */
export function loadConfig(path = REGISTRY_PATH, writesPath = LAST_SERVER_WRITES_PATH): Registry {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new RegistryError(message('registry-unreadable', { path, reason: reasonOf(e) }));
    }
    if (entryExists(path)) {
      throw new RegistryError(message('registry-broken-link', { path }));
    }
    if (entryExists(writesPath)) {
      throw new RegistryError(message('registry-missing', { path, writes: writesPath }));
    }
    return { projects: [] };
  }
  let cfg: any;
  try {
    cfg = JSON.parse(raw);
  } catch (e) {
    throw new RegistryError(message('registry-not-json', { path, reason: reasonOf(e) }));
  }
  const problem = formError(cfg);
  if (problem) throw new RegistryError(message('registry-invalid', { path, reason: problem }));
  return cfg;
}

export function expandPath(p: string) {
  return p.startsWith('~/') ? resolve(homedir(), p.slice(2)) : resolve(p);
}

export function findProject(name: string) {
  return loadConfig().projects.find(p => p.name === name);
}

// ── Adding a project (POST /api/projects, `wahss init`) ──

// A temporary file in the same folder and a rename, so that a reader sees either the
// old or the new list. The target is the REAL file: a rename onto a symlink would
// replace the link with an ordinary file.
function writeRegistry(cfg: Registry) {
  let tmp: string | null = null;
  try {
    const exists = entryExists(REGISTRY_PATH);
    const target = exists ? realpathSync(REGISTRY_PATH) : REGISTRY_PATH;
    mkdirSync(dirname(target), { recursive: true });
    tmp = `${target}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { encoding: 'utf8', flush: true });
    if (exists) chmodSync(tmp, statSync(target).mode & 0o777);
    renameSync(tmp, target);
  } catch (e) {
    if (tmp) rmSync(tmp, { force: true });
    throw new RegistryError(`could not write the project list ${REGISTRY_PATH}: ${reasonOf(e)}`);
  }
}

/** Saves the people and agents. Everything else in the file stays. */
export function saveTeam(team: unknown[]) {
  writeRegistry({ ...loadConfig(), team });
}

// Which file a path really is: device and inode, so that symlinks, hard links and
// another case on a case-insensitive disk are the same file. When the file does not
// exist yet its folder counts. null = cannot be decided (the folder is missing).
function fileIdentity(path: string): string | null {
  const id = (p: string) => { const s = statSync(p, { bigint: true }); return `${s.dev}:${s.ino}`; };
  try { return id(path); } catch { /* the file does not exist */ }
  try { return `${id(dirname(path))}/${basename(path)}`; } catch { return null; }
}

// The folder whose `.git` is a FILE, if `dir` is in a linked worktree or a submodule.
// The nearest `.git` upwards decides, so a subfolder counts as its checkout. realpath:
// a symlink into a worktree is still the worktree.
function linkedCheckout(dir: string): string | null {
  let d: string;
  try { d = realpathSync(dir); } catch { return null; } // the folder is missing: createPlanFile says so
  for (;;) {
    try { return statSync(join(d, '.git')).isFile() ? d : null; } catch { /* no .git here */ }
    const parent = dirname(d);
    if (parent === d) return null;
    d = parent;
  }
}

// The name is the key in every URL, on the tabs and in the tab-separated lines of
// `wahss projects`. '.' and '..' do not work: they are removed when a URL is parsed.
function projectNameError(name: string): string | null {
  if (!name) return 'the project needs a name: wahss init --name NAME';
  if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(name)) return 'the project name must be a single line without control characters. Choose one with: wahss init --name NAME';
  if (name === '.' || name === '..') return `"${name}" can't be used as a project name. Choose one with: wahss init --name NAME`;
  return null;
}

const nameKey = (name: string) => name.normalize('NFC').toLowerCase();

type Registered = { ok: true; status: 201; project: string; path: string; created: boolean; };
type NotRegistered = { ok: false; status: number; error: string; path?: string; };

/**
 * Adds the folder `dir` as a project and creates PLAN.md if it is missing. Throws
 * `RegistryError` when the list cannot be read or written. A broken list is never
 * overwritten, since it is read before anything else.
 *
 * The whole function is synchronous, so two calls at the same time run in order.
 *
 * PLAN.md is created BEFORE the list is written. If it stops in between, a valid file
 * is left and `wahss init` adds it the next time. The other way round, the list would
 * point at a file that does not exist.
 */
export function registerProject(dir: unknown, wantedName: unknown): Registered | NotRegistered {
  const refuse = (status: number, error: string, path?: string): NotRegistered => ({ ok: false, status, error, path });
  if (typeof dir !== 'string' || !isAbsolute(dir)) return refuse(400, 'dir must be the absolute path of the project folder');
  const wanted = wantedName ?? basename(resolve(dir));
  if (typeof wanted !== 'string') return refuse(400, 'name must be text');
  const path = join(dir, 'PLAN.md');
  // NFC: the name of a folder can be stored as NFD, and then does not match what is
  // typed after --project. Only the name is normalized, never the path.
  const name = wanted.normalize('NFC').trim();
  const nameError = projectNameError(name);
  if (nameError) return refuse(400, nameError);

  const cfg = loadConfig();
  // The files of a linked worktree are copies of those in the main checkout, so adding
  // it would give the same plan two boards.
  const checkout = linkedCheckout(dir);
  if (checkout) {
    return refuse(400, `${checkout} is a linked git worktree or a submodule (.git is a file) – nothing was registered. Run wahss init in the main checkout.`, path);
  }
  const identity = fileIdentity(path);
  const sameFile = identity === null ? undefined : cfg.projects.find(p => fileIdentity(expandPath(p.path)) === identity);
  if (sameFile) return refuse(409, `${path} is already registered as "${sameFile.name}" – nothing was changed`, path);
  const taken = cfg.projects.find(p => nameKey(p.name) === nameKey(name));
  if (taken && !existsSync(expandPath(taken.path))) {
    return refuse(409, `"${taken.name}" is registered at ${expandPath(taken.path)}, but there is no file there – nothing was changed. If you moved the project, change its path in ${REGISTRY_PATH} to ${path}`, path);
  }
  if (taken) {
    return refuse(409, `another project is already named "${taken.name}" (${expandPath(taken.path)}) – nothing was changed. Choose another name: wahss init --name NAME`, path);
  }

  let text: string | null = null;
  try {
    // fatal: a file in another encoding is otherwise read with replacement characters,
    // which the first change would write back. A BOM is kept.
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readProjectBytes(path));
  } catch (e) {
    if (e instanceof TypeError) return refuse(422, `${path} is not UTF-8 text. Save it as UTF-8 and run wahss init again. The file was not changed and nothing was registered.`, path);
    if (e instanceof ProjectFileError && e.coded.code === 'file-is-folder') return refuse(422, `${e.message} (EISDIR). Nothing was registered`, path);
    // A link is a PLAN.md that exists: createPlanFile answers as for any other.
    if (e instanceof ProjectFileError && e.coded.code !== 'file-is-link') return refuse(e.status, `${e.message}. Nothing was registered`, path);
    // A missing file or folder is left to createPlanFile below, which has the errors.
    const code = (e as NodeJS.ErrnoException).code;
    if (!(e instanceof ProjectFileError) && code !== 'ENOENT' && code !== 'ENOTDIR') return refuse(422, `${path} can't be read: ${reasonOf(e)} – nothing was registered`, path);
  }
  // 0 bytes is an interrupted creation, not a plan: createPlanFile fills it.
  if (!text) {
    const created = createPlanFile(path, name);
    if (!created.ok) return refuse(created.status, created.error ?? 'PLAN.md could not be created', path);
  } else {
    // An existing file is only read. A file with CRLF or Swedish field names is valid,
    // and is not rewritten until somebody changes something.
    let columnCount = 0, hidden = false;
    try {
      columnCount = parsePlan(text).columns.length;
      hidden = text.startsWith('\ufeff') && parsePlan(text.slice(1)).columns.length > columnCount;
    } catch (e) {
      return refuse(422, `${path} exists, but it can't be read as a plan: ${reasonOf(e)}. The file was not changed and nothing was registered.`, path);
    }
    // A BOM directly before `## Backlog` hides the heading from the parser. The file
    // would be added without that column, or be said to have none.
    if (hidden) {
      return refuse(422, `${path} starts with an invisible byte order mark (BOM), directly before its first heading, so that column can't be read. Save the file as UTF-8 without BOM, or put a title line such as "# My project" first, and run wahss init again. The file was not changed and nothing was registered.`, path);
    }
    if (columnCount === 0) {
      return refuse(422, `${path} exists, but it has no columns. Add at least one heading, for example "## Backlog", and run wahss init again. The file was not changed and nothing was registered.`, path);
    }
  }
  writeRegistry({ ...cfg, projects: [...cfg.projects, { name, path }] });
  return { ok: true, status: 201, project: name, path, created: !text };
}
