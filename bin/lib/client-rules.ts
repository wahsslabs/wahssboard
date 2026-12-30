// Rules shared by the clients of the server, the command line and the MCP servers: when a
// call was never sent, how a card is found, and which project a folder belongs to. Time
// limits, texts and exit codes are each client's own.
//
// Nothing here may read, write or print when it is imported: an MCP server speaks its
// protocol on stdout, and one foreign line breaks it. The same goes for what is imported here.

import { dirname, join, resolve } from 'node:path';
import { asId } from '../../server/team.ts';

// The server when WAHSS_URL is not set.
export const DEFAULT_BASE_URL = 'http://127.0.0.1:5004';

// Errors where the call certainly never reached the server. Only then is "nothing was saved"
// true: after anything else (ECONNRESET, a timeout) a write may have gone through.
export const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT']);

// Node puts the code on `cause`, not on the error from fetch.
export function neverSent(e: any) {
  return NOT_SENT_CODES.has(e.cause?.code || e.code) || connectForbidden(e);
}

// The system refused the connection itself, before anything was sent. That is what a sandbox
// without network does, also for an address on this computer. A name with several addresses,
// such as localhost, has one error for each.
export function connectForbidden(e: any): boolean {
  const cause = e.cause ?? e;
  const errors: any[] = Array.isArray(cause.errors) && cause.errors.length > 0 ? cause.errors : [cause];
  return errors.every(x => (x.code === 'EPERM' || x.code === 'EACCES') && x.syscall === 'connect');
}

// Variables that agents set for the commands they run. Only ones that are documented or in
// the source of the agent: Claude Code, Gemini CLI, Codex and Cursor. AI_AGENT is shared.
// WAHSS_AGENT is our own, for any agent: its id in the list of people and agents.
export const AGENT_ENV = ['CLAUDECODE', 'AI_AGENT', 'GEMINI_CLI', 'CODEX_THREAD_ID', 'CURSOR_AGENT', 'WAHSS_AGENT'];
// The ones that say which agent it is. Not CURSOR_AGENT: the documentation of Grok Build has it too.
const AGENT_ID = new Map([['CODEX_THREAD_ID', 'codex'], ['GEMINI_CLI', 'gemini']]);

// Does a person or an agent write this comment? The value of X-Wahss-Client.
export function commentClient(stdinTTY: boolean | undefined, stdoutTTY: boolean | undefined, env: Record<string, string | undefined>): 'terminal' | 'cli' {
  if (!stdinTTY || !stdoutTTY) return 'cli';
  return AGENT_ENV.some(name => env[name]) ? 'cli' : 'terminal';
}

// Which agent writes: the value of X-Wahss-Agent. The server only uses it when there is an
// agent with that id. An agent that is started by another has the variables of both, and then
// neither is sent. The same for a WAHSS_AGENT that is not in the form of an id.
export function agentFromEnv(env: Record<string, string | undefined>): string | undefined {
  const own = env.WAHSS_AGENT?.trim();
  if (own) return asId(own) ?? undefined;
  const set = AGENT_ENV.filter(name => env[name] && name !== 'AI_AGENT');
  return set.length === 1 ? AGENT_ID.get(set[0]) : undefined;
}

// The launchd services that can run the server. `wahssboard` is the one in docs/autostart.md, and
// `se.wahssboard.webapp` is an older name for it.
export const SERVICE_LABELS = ['se.wahssboard.webapp', 'wahssboard'];
export const launchdRestart = (label: string) => `launchctl kickstart -k gui/$(id -u)/${label}`;

// What to say when launchd runs the server here, else null. `wahss start` would then take
// the port from the service.
export function serviceAdvice(home: string, exists: (path: string) => boolean): string | null {
  for (const label of SERVICE_LABELS) {
    const plist = join(home, 'Library', 'LaunchAgents', `${label}.plist`);
    if (exists(plist)) return `launchd runs the server on this computer (${plist}). Restart it with: ${launchdRestart(label)}`;
  }
  return null;
}

export function findProjectByName<P extends { name: string }>(projects: P[], name: string): P | undefined {
  return projects.find(p => p.name.toLowerCase() === name.toLowerCase());
}

// A server that has not been restarted since the codes came has only the old Swedish text.
export function isUnknownCard(status: number, data: any): boolean {
  return status === 404 && (data?.code === 'card-unknown' || /okänt card-id/.test(data?.error ?? ''));
}

// A title in lower case with hyphens, the whole of it. The same rule as slugifyTitle in
// parser.ts, which cuts it to 40 characters for the derived ids. A test compares the two.
export function wholeTitleSlug(title: string): string {
  return title
    .toLowerCase()
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

// A card by something other than its id. Reading takes the beginning of the id, or of the
// title in lower case with hyphens, and a card whose whole title it is comes first.
//
// Writing takes only the whole title. With a beginning, the same text would come to mean another
// card when the first one is archived, deleted or renamed: a command that is run twice would
// then change both, without a word. The first 40 characters are also a beginning, although older
// ids end with them. `near` has the cards that a refused write can list: they begin so, or have
// the text in their id after the date.
//
// More than one match never gives an id.
//
// The title is the one the card has now, never one read from the id: an id may have been made
// from an older title, and then another card can have that title today.
export function matchCardRef<C extends { id: string; title: string; }>(cards: C[], raw: string, { write }: { write: boolean; }): { id: string | null; matches: C[]; near: C[]; } {
  const exact = cards.filter(k => wholeTitleSlug(k.title) === raw);
  const begins = (k: C) => k.id.startsWith(raw) || wholeTitleSlug(k.title).startsWith(raw);
  const hits = write || exact.length === 1 ? exact : cards.filter(begins);
  if (hits.length === 1) {
    return { id: hits[0].id, matches: hits, near: [] };
  }
  const near = write && !hits.length ? cards.filter(k => begins(k) || k.id.slice(k.id.lastIndexOf(':') + 1) === raw) : [];
  return { id: null, matches: hits, near };
}

// ── Which project, and where can an ops file be? ───────────────────────────
//
// A session that cannot reach the server can leave its changes as `wahss-ops.json` in the root
// of its branch, or in the folder `plan-changes/` there (publikt/docs/cloud-sessions.md). They
// are easily forgotten, so `wahss projects` reminds of them. The branch
// may be checked out in a worktree, so both the root of that and the folder of the project
// are searched.

export const OPS_FILE_NAME = 'wahss-ops.json';
export const OPS_FOLDER_NAME = 'plan-changes';

/** What a `.git` file points to: the main checkout of a worktree (`main`), neither (a submodule), or something that cannot be read (`problem`). */
export type GitLink = { main?: string; problem?: string; };

/**
 * `isLinked`: does the git folder have `commondir`? Only a worktree does. A worktree of a
 * submodule also lies under `.git/modules/`, and its main checkout cannot be read from the path.
 */
export function parseGitLink(text: string, dir: string, isLinked: (gitDir: string) => boolean): GitLink {
  const pointer = /^gitdir: ([^\r\n]+)[\r\n]*$/.exec(text);
  if (!pointer) return { problem: 'it does not contain a gitdir line' };
  const gitDir = resolve(dir, pointer[1]);
  const tree = /^(.+)\/\.git\/worktrees\/[^/]+$/.exec(gitDir);
  if (tree) return { main: tree[1] };
  if (/\/\.git\/(worktrees\/[^/]+\/)?modules\//.test(gitDir) && !isLinked(gitDir)) return {};
  return { problem: `it points to ${gitDir}, which belongs neither to a worktree of an ordinary checkout nor to a submodule` };
}

export interface Location<P> {
  project?: P;
  /** Only when a project was found. */
  roots: string[];
  /** The folder of the worktree, when there is one. */
  worktree?: string;
  /** The repository itself, or the main checkout of the worktree, when it is not registered. */
  inner?: string;
  /** The project above, with `inner` or `problem`. */
  outer?: P;
  problem?: string;
}

// The deepest registered folder that is `cwd` or above it.
function deepest<P extends { path?: string; }>(projects: P[], cwd: string): { project?: P; dir: string; } {
  let project: P | undefined;
  let projectDir = '';
  for (const p of projects) {
    if (!p.path) continue;
    const folder = dirname(p.path);
    if (cwd !== folder && !cwd.startsWith(folder + '/')) continue;
    if (folder.length > projectDir.length) { project = p; projectDir = folder; }
  }
  return { project, dir: projectDir };
}

/**
 * Which project does the folder belong to, and where can an ops file be?
 *
 * The deepest registered folder at or above it wins. Otherwise a project inside another one
 * would get its cards on the outer board. The nearest `.git` on the way decides if that is
 * right:
 *   - a folder is a repository of its own, and does not belong to the project above
 *   - a file of a worktree gives the project in the same place in the main checkout, wherever
 *     the worktree is, and never one above the main checkout
 *   - a file of a submodule is no border
 *   - a file that cannot be read gives no project
 *
 * `roots`: the root of the checkout first, then the folder of the project.
 */
export function locateCwd<P extends { path?: string; }>(
  projects: P[], cwd: string, exists: (path: string) => boolean = () => false,
  isFolder: (path: string) => boolean = () => false, link: (dir: string) => GitLink = () => ({}),
): Location<P> {
  const { project, dir: projectDir } = deepest(projects, cwd);
  let root = projectDir;
  for (let dir = cwd; dir !== projectDir; dir = dirname(dir)) {
    const git = join(dir, '.git');
    if (isFolder(git)) return project ? { roots: [], inner: dir, outer: project } : { roots: [] };
    if (exists(git)) {
      const { main, problem } = link(dir);
      if (problem) return { roots: [], outer: project, problem: `${git} can't be used to tell which project this folder belongs to: ${problem}` };
      if (main) {
        const there = deepest(projects, main + cwd.slice(dir.length));
        if (there.dir !== main && !there.dir.startsWith(main + '/')) {
          return { roots: [], worktree: dir, inner: main, outer: there.project ?? project };
        }
        return { project: there.project, worktree: dir, roots: [dir + there.dir.slice(main.length), there.dir] };
      }
      if (root === projectDir) root = dir;
    }
    if (dirname(dir) === dir) break;
  }
  return project ? { project, roots: [...new Set([root, projectDir])] } : { roots: [] };
}

/**
 * The projects whose PLAN.md a commit from here touches: every one in the repository, but
 * not one that is in another repository inside it, or in a submodule. A worktree counts as
 * its main checkout. Empty without a repository, or when a `.git` file cannot be read.
 */
export function projectsInRepo<P extends { path?: string; }>(
  projects: P[], cwd: string, exists: (path: string) => boolean,
  isFolder: (path: string) => boolean, link: (dir: string) => GitLink,
): P[] {
  let tree = cwd;
  while (!exists(join(tree, '.git'))) {
    if (dirname(tree) === tree) return [];
    tree = dirname(tree);
  }
  const { main, problem }: GitLink = isFolder(join(tree, '.git')) ? {} : link(tree);
  if (problem) return [];
  const repo = main ?? tree;
  return projects.filter(p => {
    if (!p.path) return false;
    let dir = dirname(p.path);
    if (dir !== repo && !dir.startsWith(repo + '/')) return false;
    for (; dir !== repo; dir = dirname(dir)) if (exists(join(dir, '.git'))) return false;
    return true;
  });
}

/** `isFile` must be true for an empty file, but not for a folder with that name. `namesIn` gives the
    names in a folder, and none when it cannot be read. */
export function findOpsFiles(roots: string[], isFile: (path: string) => boolean, namesIn: (folder: string) => string[]): string[] {
  return roots.flatMap(r => {
    const folder = join(r, OPS_FOLDER_NAME);
    return [join(r, OPS_FILE_NAME), ...namesIn(folder).filter(n => n.endsWith('.json')).sort().map(n => join(folder, n))];
  }).filter(f => isFile(f));
}
