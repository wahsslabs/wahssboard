// Restart from the board, when the process runs older code than the disk
// (code-freshness.ts). This decides whether the board may do it.
//
// A restart puts new code on the write path of every plan, so only committed code is
// allowed: the commit hook has normally tested it. Uncommitted code under server/
// means that somebody is working on it, and they restart when they are done.

import { execFileSync, spawn } from 'node:child_process';
import { basename } from 'node:path';
import { SERVICE_LABELS, launchdRestart } from '../bin/lib/client-rules.ts';
import { codeFreshness, isRuntimeSource } from './code-freshness.ts';
import { errorBody, message } from './messages.ts';
import type { Message } from './messages.ts';

export const LAUNCHD_LABEL = SERVICE_LABELS[0];
export const RESTART_COOLDOWN_MS = 30_000;

// launchd sets XPC_SERVICE_NAME to the label of the job. A server started in another
// way (a test, dev) is not a service, and a kickstart from there would restart the
// REAL server.
const serviceLabel = (env: NodeJS.ProcessEnv) => SERVICE_LABELS.find(label => label === env.XPC_SERVICE_NAME);
export function isLaunchdJob(env = process.env) {
  return serviceLabel(env) !== undefined;
}

// The command that restarts this server, for the texts in the board and the CLI. Only
// the server knows how it was started, so they read it here (`GET /api/projects`,
// and `server` on `GET /api/board`).
export function restartCommand(env = process.env): string {
  const label = serviceLabel(env);
  return label ? launchdRestart(label) : 'wahss start';
}

// Uncommitted source files under server/, the same set as in the fingerprint, so
// that both questions are about the same code. null = git could not answer. Then we
// do not know that the code is committed, and the restart is refused.
export function uncommittedRuntimeFiles(repoRoot: string): string[] | null {
  let out;
  try {
    // --no-optional-locks: the board asks again and again while the server is stale,
    // which is just when somebody commits server code. A plain `git status` takes
    // index.lock and can make their `git add` or `git commit` fail.
    out = execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--', 'server'], {
      cwd: repoRoot, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return null;
  }
  const entries = out.split('\0');
  const files = [];
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.length < 4) continue;
    const status = e.slice(0, 2);
    const path = e.slice(3);
    // For a rename or copy the original path is the next entry. Both are changed.
    if (status.includes('R') || status.includes('C')) {
      const orig = entries[++i];
      if (orig && isRuntimeSource(basename(orig))) files.push(orig);
    }
    if (isRuntimeSource(basename(path))) files.push(path);
  }
  return files;
}

export type RestartDecision = Message & { ok: false; status: number; reason: string; } | { ok: true; status: number; reason?: undefined; error?: undefined; };

// A pure function, so that every branch can be tested without launchd.
export function restartDecision({ launchd, stale, dirty, sinceLastMs }: { launchd: boolean; stale: boolean; dirty: string[] | null; sinceLastMs: number | null; }): RestartDecision {
  if (!launchd) {
    return { ok: false, status: 409, reason: 'not-launchd', ...message('restart-not-service') };
  }
  if (!stale) {
    return { ok: false, status: 409, reason: 'fresh', ...message('restart-fresh') };
  }
  if (dirty === null) {
    return { ok: false, status: 409, reason: 'git-unknown', ...message('restart-git-unknown') };
  }
  if (dirty.length > 0) {
    return { ok: false, status: 409, reason: 'uncommitted', ...message('restart-uncommitted', { files: dirty.join(', ') }) };
  }
  if (sinceLastMs !== null && sinceLastMs < RESTART_COOLDOWN_MS) {
    return { ok: false, status: 429, reason: 'cooldown', ...message('restart-cooldown') };
  }
  return { ok: true, status: 202 };
}

// When a restart was last ordered. It is in memory, so the restart itself clears it.
let scheduledAt: number | null = null;
const sinceLast = (now: number) => (scheduledAt === null ? null : now - scheduledAt);

// The whole check, shared by the endpoint and the board's answer. git is only asked
// for the launchd job, and only when the code is stale.
export function checkRestart({ env = process.env, repoRoot, now = Date.now(), freshness = codeFreshness }: { env?: NodeJS.ProcessEnv; repoRoot: string; now?: number; freshness?: () => { stale: boolean; }; }) {
  const launchd = isLaunchdJob(env);
  const stale = freshness().stale;
  const dirty = launchd && stale ? uncommittedRuntimeFiles(repoRoot) : [];
  return restartDecision({ launchd, stale, dirty, sinceLastMs: sinceLast(now) });
}

// The `server` field on GET /api/board. Only a stale server says whether the button
// may restart it, and with which command, so a fresh one never asks git.
export function serverStatus({ freshness = codeFreshness, ...opts }: { freshness?: typeof codeFreshness; env?: NodeJS.ProcessEnv; now?: number; repoRoot: string; }) {
  const f = freshness();
  if (!f.stale) return f;
  const d = checkRestart({ ...opts, freshness: () => f });
  return { ...f, restartCommand: restartCommand(opts.env), restart: d.ok ? { allowed: true, reason: null, error: null } : { allowed: false, reason: d.reason, ...errorBody(d) } };
}

export function requestRestart({ env = process.env, now = Date.now(), spawnFn = spawn, ...opts }: { env?: NodeJS.ProcessEnv; now?: number; spawnFn?: typeof spawn; freshness?: typeof codeFreshness; repoRoot: string; }) {
  const d = checkRestart({ env, now, ...opts });
  if (!d.ok) return d;
  scheduleKickstart({ env, spawnFn });
  scheduledAt = now;
  return d;
}

// Only for tests.
export function __resetRestartStateForTest() { scheduledAt = null; }

// Runs in a session of its own (detached), after a delay: the answer gets out before
// the process is killed, and launchd kills the process group of the job, which the
// child is then no longer in. The launchd check is made here too, not left to the
// caller: a test server would otherwise restart the REAL service. `spawnFn` is there
// so that a test of that check can never start anything, not even when the check is
// broken.
export function scheduleKickstart({ env = process.env, spawnFn = spawn } = {}) {
  const label = serviceLabel(env);
  if (!label) {
    throw new Error(`not restarted: the process is not the launchd job ${SERVICE_LABELS.join(' or ')}`);
  }
  if (typeof process.getuid !== 'function') throw new Error('not restarted: process.getuid is missing');
  const uid = process.getuid();
  const child = spawnFn('/bin/sh', ['-c', `sleep 1 && /bin/launchctl kickstart -k gui/${uid}/${label}`], {
    detached: true, stdio: 'ignore',
  });
  child.unref();
}
