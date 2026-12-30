#!/usr/bin/env node
// A PreToolUse hook for Claude Code: stops Edit and Write on PLAN.md and its archive while the
// Wahssboard server is running, so that the agent uses `wahss` instead.
//
// Everything else is let through: another file, a plan with a conflict from a merge, which only an
// edit can solve, a server that does not answer, broken input, and an error in the hook itself.
// The hook must never stop other work.
//
// Exit 0 allows the tool. Exit 2 stops it, and the agent reads stderr.

import { readFileSync, realpathSync } from 'node:fs';
import { basename } from 'node:path';

const WAHSS_URL = process.env.WAHSS_URL || 'http://127.0.0.1:5004';
// Only the tests set it: on a busy machine 500 ms is not enough, and the hook then lets the edit
// through, which a test cannot tell from a hook that does not stop it.
const TIMEOUT_OVERRIDE = Number(process.env.WAHSS_HOOK_TIMEOUT_MS);
const PING_TIMEOUT_MS = TIMEOUT_OVERRIDE > 0 ? TIMEOUT_OVERRIDE : 500;

async function readStdin() {
  let buf = '';
  for await (const chunk of process.stdin) buf += chunk;
  return buf;
}

const read = (path: string) => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
// On a disk that does not tell upper case from lower case, plan.md is the same file as PLAN.md.
const nameOnDisk = (path: string) => { try { return basename(realpathSync.native(path)); } catch { return basename(path); } };

async function serverIsUp() {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), PING_TIMEOUT_MS);
  try {
    const res = await fetch(`${WAHSS_URL}/api/projects`, { signal: ac.signal });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

async function main() {
  let event;
  try {
    const raw = await readStdin();
    event = JSON.parse(raw);
  } catch {
    return;
  }

  const tool = event?.tool_name;
  if (tool !== 'Edit' && tool !== 'Write') return;

  // Before the request, so that an edit of any other file costs nothing.
  const filePath = event?.tool_input?.file_path || '';
  if (!/(^|\/)(PLAN|PLAN-ARCHIVE|ARCHIVE)\.md$/i.test(filePath)) return;
  if (!/^(PLAN|PLAN-ARCHIVE|ARCHIVE)\.md$/.test(nameOnDisk(filePath))) return;
  // Any of the markers: the first of them may already be gone when the last ones are to be removed.
  if (/^(<{7}|\|{7}|={7}|>{7})( |\r?$)/m.test(read(filePath))) return;

  if (!(await serverIsUp())) return;

  process.stderr.write(
    `wahss-hook: ${filePath} must be changed with \`wahss\` while the Wahssboard server is running.\n` +
    `\n` +
    `The server at ${WAHSS_URL} checks the format, stops two writers from overwriting each other, sets the dates and archives old cards. An edit by hand goes past all of that.\n` +
    `\n` +
    `Commands: wahss add | move | edit | delete | archive | list | projects | header | column\n` +
    `A project without a PLAN.md: run wahss init in its folder\n` +
    `More: wahss --help\n`
  );
  process.exit(2);
}

main().catch(() => { /* let the tool through */ });
