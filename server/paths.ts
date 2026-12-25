// Where the server keeps things on disk: the project list, its state and the built
// bundle. The paths are fixed for the life of the process. The CONTENT of the
// project list is read again at every request (project-registry.ts).
//
// This module loads the repo's .env FIRST and computes the paths after that, so
// import it before every module that reads the environment (it is first in
// index.ts). Otherwise a WAHSS_STATE_DIR in .env splits the state over two folders.

import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// Without a .env nothing happens. A variable that is already in the environment wins.
try { process.loadEnvFile(resolve(REPO_ROOT, '.env')); } catch { /* no .env */ }

type Env = Record<string, string | undefined>;

/**
 * The project list: WAHSS_CONFIG, or ~/.wahss/config.json. Never a file in the
 * repo: a fallback there would silently change which PLAN.md files are written the
 * day the file in the home folder disappears.
 */
export function registryPath(env: Env, home: string) {
  return env.WAHSS_CONFIG ? resolve(env.WAHSS_CONFIG) : resolve(home, '.wahss', 'config.json');
}

/**
 * The server's own state (history, view settings, write queue, latest writes):
 * WAHSS_STATE_DIR, or `logs/` in a git repo, or ~/.wahss/state for an installed
 * package, whose folder is replaced when it is upgraded. `.git` is a folder in a
 * clone and a file in a worktree. Both count.
 *
 * A test server must set BOTH variables: WAHSS_CONFIG only decides which PLAN.md
 * files are written, and without WAHSS_STATE_DIR the test cards end up in the real
 * history, where they are never removed.
 */
export function stateDirectory(env: Env, home: string, repoRoot: string) {
  if (env.WAHSS_STATE_DIR) return resolve(env.WAHSS_STATE_DIR);
  return existsSync(resolve(repoRoot, '.git')) ? resolve(repoRoot, 'logs') : resolve(home, '.wahss', 'state');
}

export const REGISTRY_PATH = registryPath(process.env, homedir());
export const STATE_DIR = stateDirectory(process.env, homedir(), REPO_ROOT);
export const DIST_DIR = resolve(REPO_ROOT, 'dist');

export const CARD_HISTORY_PATH = resolve(STATE_DIR, 'card-history.jsonl');
export const UI_STATE_PATH = resolve(STATE_DIR, 'ui-state.json');
export const LAST_UI_WRITES_PATH = resolve(STATE_DIR, 'last-ui-writes.json');
export const LAST_SERVER_WRITES_PATH = resolve(STATE_DIR, 'last-server-writes.json');
