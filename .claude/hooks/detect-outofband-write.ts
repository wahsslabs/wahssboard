#!/usr/bin/env node
// A PostToolUse hook for Claude Code: tells the agent when a PLAN.md has been changed without
// the Wahssboard server, for example by a script or `sed` in the shell. check-plan-write.ts
// only sees the edit tools.
//
// It does not guess from the command which files it writes: that can never be complete. It
// compares the file's mtime with the one that the server had after its own last write
// (`serverMtime` in GET /api/projects). So a `git checkout` or `git pull` that changes the
// file is reported too. The next write through the server clears it.
//
// Only PLAN.md. The archive is written so seldom that a warning about it would stay for long,
// and it is only history.
//
// The write has already happened, so the hook cannot stop it, only make it known at once. It
// says nothing when the server does not answer (then an edit by hand is the right way), when
// the server has never written the file (nothing to compare with), and when the hook itself
// fails.
//
// Exit 0: nothing to report. Exit 2: a difference, and the agent reads stderr.

import { statSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const WAHSS_URL = process.env.WAHSS_URL || 'http://127.0.0.1:5004';
// Short, since the hook runs after every tool call. The tests raise it: on a busy machine the
// server may need longer, and the hook would then exit 0 without having compared.
const TIMEOUT_OVERRIDE = Number(process.env.WAHSS_HOOK_TIMEOUT_MS);
const PING_TIMEOUT_MS = TIMEOUT_OVERRIDE > 0 ? TIMEOUT_OVERRIDE : 500;
// The same tolerance as in the server (`mtimeGate` in server/index.ts): one and the same write
// can be rounded differently.
const MTIME_TOLERANCE_MS = 1;

// Each change is reported once per session. A project that nobody writes to through the server
// would otherwise give the same warning after every tool call. The session remembers the mtime
// it has reported for each file. Without a session_id there is nothing to remember by, and the
// hook reports every time.
const STATE_DIR = process.env.WAHSS_HOOK_STATE_DIR || tmpdir();

function stateFile(sessionId: string) {
  return join(STATE_DIR, `wahss-outofband-${sessionId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);
}

function readSeen(sessionId: string): Record<string, number> {
  try {
    const seen = JSON.parse(readFileSync(stateFile(sessionId), 'utf8'));
    return seen && typeof seen === 'object' && !Array.isArray(seen) ? seen : {};
  } catch {
    return {};
  }
}

async function readStdin() {
  let buf = '';
  for await (const chunk of process.stdin) buf += chunk;
  return buf;
}

async function fetchProjects() {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), PING_TIMEOUT_MS);
  try {
    const res = await fetch(`${WAHSS_URL}/api/projects`, { signal: ac.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

async function main() {
  // Which tool ran does not matter: a shell command can write any file without naming it. So
  // every project is checked every time.
  let sessionId: string | null = null;
  try {
    const event = JSON.parse(await readStdin());
    if (typeof event?.session_id === 'string' && event.session_id !== '') sessionId = event.session_id;
  } catch {
    return;
  }

  const data = await fetchProjects();
  if (!data || !Array.isArray(data.projects)) return;

  const seen: Record<string, number> = sessionId ? readSeen(sessionId) : {};
  const changes = [];

  for (const p of data.projects) {
    if (!p.exists || typeof p.serverMtime !== 'number') continue; // unknown is not a difference
    let diskMtime;
    try {
      diskMtime = statSync(p.path).mtimeMs;
    } catch {
      continue; // the file has just disappeared
    }
    const diff = diskMtime - p.serverMtime;
    // Only a NEWER file: the server reads the mtime after its own write, so an older one only
    // means that the clock was changed.
    if (diff > MTIME_TOLERANCE_MS && seen[p.path] !== diskMtime) {
      changes.push({ name: p.name, path: p.path, diff, diskMtime });
    }
  }

  if (changes.length === 0) return;
  if (sessionId) {
    for (const c of changes) seen[c.path] = c.diskMtime;
    try { writeFileSync(stateFile(sessionId), JSON.stringify(seen), 'utf8'); } catch { /* better to report it again */ }
  }

  const lines = changes
    .map(c => `  - ${c.name}: ${c.path} (${Math.round(c.diff)} ms newer than the server's last write)`)
    .join('\n');
  process.stderr.write(
    `wahss-hook: PLAN.md was changed WITHOUT the Wahssboard server:\n${lines}\n\n` +
    `The server is running and did not make this change. It was probably made in the shell or ` +
    `an editor, or by git, so the format was not checked, no dates were set and no cards were ` +
    `archived.\n\n` +
    `Check that the file says what was meant, and use \`wahss\` for every change (wahss --help). ` +
    `This hook does not stop a write, it only reports it afterwards.\n`
  );
  process.exit(2);
}

main().catch(() => { /* say nothing */ });
