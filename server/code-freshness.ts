// Does the running process serve OLDER code than the disk?
//
// The server runs for a long time and keeps the modules it imported at start. A
// change to its code on disk has no effect until it is restarted, and nothing else
// would show that. So a fingerprint of the source is taken at start and compared
// with the disk. This only detects: a restart is always somebody's own choice
// (restart.ts).
//
// The fingerprint covers the modules that the process imports. It does not cover the
// project list or the bundle in `dist/`, which are read from disk at every request.

import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SERVER_DIR = dirname(fileURLToPath(import.meta.url));

// The only definition of "source file that runs": a module that Node loads and that
// is not a test. Everything that needs the set reads it here. A pattern of its own
// somewhere else gives an empty set the day the files change extension, and an empty
// set looks like "nothing to do". Tests are left out since the server never loads
// them, so a change in one must not raise the alarm.
const RUNTIME_SOURCE = /\.(js|mjs|ts)$/;
const TEST_FILE = /-test\.(js|mjs|ts)$/;
export function isRuntimeSource(name: string) {
  return RUNTIME_SOURCE.test(name) && !TEST_FILE.test(name);
}

// All such files under `dir`, in a stable order.
export function runtimeSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...runtimeSourceFiles(p));
    else if (entry.isFile() && isRuntimeSource(entry.name)) out.push(p);
  }
  return out.sort();
}

// A fingerprint of the content, not of mtime: a `touch` must not raise the alarm,
// and a clock that jumps back must not hide a change. The path is included, so that
// an added or removed file changes it.
export function fingerprintDir(dir: string) {
  const h = createHash('sha1');
  for (const f of runtimeSourceFiles(dir)) {
    h.update(f.slice(dir.length));
    h.update('\0');
    h.update(readFileSync(f));
    h.update('\0');
  }
  return h.digest('hex');
}

// Taken ONCE, when the module is loaded: this is the code the process serves.
const bootFingerprint = fingerprintDir(SERVER_DIR);
// Epoch milliseconds, not a date: a date made from UTC can be on the wrong side of
// midnight, and a test refuses that in the write path.
const bootedAtMs = Date.now();

// A short cache, so that repeated reads of /api/board do not hash all the time.
let cache: { at: number; value: string | null; } = { at: 0, value: null };
const TTL_MS = 2000;

function diskFingerprint() {
  const now = Date.now();
  if (cache.value !== null && now - cache.at < TTL_MS) return cache.value;
  const value = fingerprintDir(SERVER_DIR);
  cache = { at: now, value };
  return value;
}

export function codeFreshness() {
  const disk = diskFingerprint();
  return {
    stale: disk !== bootFingerprint,
    bootedAtMs,
    bootFingerprint,
    diskFingerprint: disk,
  };
}
