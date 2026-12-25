// May the tests pass when no project is registered? Used by roundtrip-test.ts and
// search-test.ts.
//
// In a new clone a warning is enough. But if the server has written in projects before, an
// empty registry is an error: the tests would pass without reading a single real PLAN.md. A git
// worktree has an empty logs/ of its own, so the main checkout is searched too.

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { LAST_SERVER_WRITES_PATH, REPO_ROOT } from '../server/paths.ts';
import { entryExists } from '../server/project-registry.ts';

/** The error when the registry is empty but the server has written. null: only warn. */
export function emptyRegistryError(registry: string): string | null {
  const histories = [LAST_SERVER_WRITES_PATH];
  if (existsSync(resolve(REPO_ROOT, '.git'))) {
    const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: REPO_ROOT, encoding: 'utf8' });
    if (git.status !== 0) {
      return `the registry ${registry} is empty or missing, and git could not point out the main checkout: ${(git.stderr || String(git.error)).trim()}`;
    }
    histories.push(resolve(dirname(git.stdout.trim()), 'logs', basename(LAST_SERVER_WRITES_PATH)));
  }
  const file = histories.find(entryExists);
  return file ? `the registry ${registry} is empty or missing, but the server has written in projects before (${file})` : null;
}

// ── The made-up plans (server/test-plans/) ──────────────────────────────────
//
// They stand in for registered projects in a clean clone, and are read in every
// run. The names are a list, so a folder that is missing or unknown is an error
// and never a shorter run. What the plans contain: server/test-plans-test.ts.
export const SAMPLE_PLANS_DIR = resolve(REPO_ROOT, 'server', 'test-plans');
const SAMPLE_PLANS = ['orchard', 'lighthouse', 'workshop', 'windows', 'rough-edges'];

export function samplePlans(dir = SAMPLE_PLANS_DIR): { plans: { name: string; path: string; }[]; error: string | null; } {
  const plans = SAMPLE_PLANS.map(name => ({ name, path: resolve(dir, name, 'PLAN.md') }));
  const onDisk = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name) : [];
  const usable = plans.filter(p => existsSync(p.path) && statSync(p.path).size > 0);
  const missing = plans.filter(p => !usable.includes(p)).map(p => p.name);
  const unknown = onDisk.filter(name => !SAMPLE_PLANS.includes(name));
  const error = [
    missing.length ? `missing or empty: ${missing.join(', ')}` : '',
    unknown.length ? `not in the list in tools/registry-check.ts: ${unknown.join(', ')}` : '',
  ].filter(Boolean).join('; ');
  return { plans: usable, error: error ? `the made-up plans in ${dir} – ${error}` : null };
}

/**
 * What a write must give for a made-up plan, before the Swedish field names are
 * translated: the same text, with LF line endings and a newline at the end.
 * Those are the only two changes a write makes to a file on its own. The rule is
 * for the made-up plans only – a registered plan must come back byte for byte.
 */
export function expectedAfterWrite(text: string): string {
  const lf = text.split('\r\n').join('\n');
  return lf.endsWith('\n') ? lf : `${lf}\n`;
}
