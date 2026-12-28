// Shared by the browser tests: a server of its own against a throwaway PLAN.md in the temp
// folder, Playwright, and the assertions.
//
// The server gets a free port, its own project list (WAHSS_CONFIG) and its own state folder
// (WAHSS_STATE_DIR). A free port alone is not enough: without the other two the server reads
// the user's real project list and writes to their real plans.

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO = resolve(__dirname, '../..');
const SERVER = resolve(REPO, 'server/index.ts');

// The interface follows the browser's language, and the tests look for the Swedish texts, so
// every page is Swedish unless a test passes another `locale` to newContext (language.ts).
export const LOCALE = 'sv-SE';
export async function loadChromium() {
  let chromium;
  try {
    ({ chromium } = await import('playwright'));
  } catch (e) {
    console.error(`playwright is missing (${e.message})\nRun: npm install && npx playwright install chromium`);
    process.exit(1);
  }
  return {
    async launch(options?: Parameters<typeof chromium.launch>[0]) {
      const browser = await chromium.launch(options);
      // newPage() goes through newContext(), so this covers both.
      const newContext = browser.newContext.bind(browser);
      browser.newContext = o => newContext({ locale: LOCALE, ...o });
      return browser;
    },
  };
}

// The counters live in the module: one test per process.
let failed = 0, passed = 0;
export const eq = (got, exp, label) => {
  if (JSON.stringify(got) === JSON.stringify(exp)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(exp)}\n  got:      ${JSON.stringify(got)}`); }
};
export const truthy = (v, label) => {
  if (v) passed++; else { failed++; console.log(`FAIL  ${label}  (got ${JSON.stringify(v)})`); }
};
export const ok = (label) => { passed++; console.log(`  ok: ${label}`); };
export function finish() {
  console.log(`\n${passed} passed, ${failed} failed`);
  return failed ? 1 : 0;
}

export function freePort() {
  return new Promise(r => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => { const { port } = (probe.address() as import('node:net').AddressInfo); probe.close(() => r(port)); });
  });
}

// A copy of server/, bin/ and dist/ in the temp folder. Express answers 404 for a file whose
// path has a segment starting with a dot, so in a git worktree under a dot folder the page
// would never load.
export function codeCopy(prefix) {
  const copy = mkdtempSync(resolve(tmpdir(), `wahss-${prefix}-code-`));
  for (const d of ['server', 'bin', 'dist', 'package.json']) cpSync(resolve(REPO, d), resolve(copy, d), { recursive: true });
  symlinkSync(resolve(REPO, 'node_modules'), resolve(copy, 'node_modules'));
  return { serverPath: resolve(copy, 'server/index.ts'), remove: () => rmSync(copy, { recursive: true, force: true }) };
}

export const sleep = ms => new Promise(r => setTimeout(r, ms));

// Polls until the condition holds or the time runs out. Wait on a deadline, never on a number
// of attempts: attempts take longer on a busy machine.
export async function until(fn, ms, step = 100) {
  const end = Date.now() + ms;
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = false; }
    if (v) return v;
    if (Date.now() >= end) return false;
    await sleep(step);
  }
}

// Where an element is on the screen. boundingBox() is null for an element that the board is just
// drawing again, so wait until it has a place.
export async function boxOf(locator) {
  const box = await until(() => locator.boundingBox(), 5000);
  if (!box) throw new Error(`no place on the screen: ${locator}`);
  return box;
}

// Starts the server. `projectName` is both the folder name and the project's name.
//
//   extraProjects  [{ name, planText, color? }], added after the main project
//   uiState        written to ui-state.json before the server starts
//   team           [{ id, kind, name }], the people and agents in config.json
//   archiveText    PLAN-ARCHIVE.md next to the plan; without it there is none
//   serverPath     another server/index.ts than the repo's, usually from codeCopy
export async function startRig({ prefix, projectName, planText, archiveText = null, extraProjects = [], uiState = null, team = null, serverPath = SERVER }) {
  const dir = mkdtempSync(resolve(tmpdir(), `wahss-${prefix}-`));
  const projDir = resolve(dir, projectName);
  const planPath = resolve(projDir, 'PLAN.md');
  const archivePath = resolve(projDir, 'PLAN-ARCHIVE.md');
  const configPath = resolve(dir, 'config.json');
  mkdirSync(projDir, { recursive: true });
  writeFileSync(planPath, planText, 'utf8');
  if (archiveText !== null) writeFileSync(archivePath, archiveText, 'utf8');
  const projects = [{ name: projectName, path: planPath }];
  const extraPlanPaths: string[] = [];
  for (const extra of extraProjects) {
    const extraDir = resolve(dir, extra.name);
    mkdirSync(extraDir, { recursive: true });
    const extraPlan = resolve(extraDir, 'PLAN.md');
    writeFileSync(extraPlan, extra.planText, 'utf8');
    extraPlanPaths.push(extraPlan);
    projects.push({ name: extra.name, path: extraPlan, ...(extra.color ? { color: extra.color } : {}) });
  }
  writeFileSync(configPath, JSON.stringify({ projects, ...(team && { team }) }), 'utf8');
  if (uiState) {
    mkdirSync(resolve(dir, 'logs'), { recursive: true });
    writeFileSync(resolve(dir, 'logs', 'ui-state.json'), JSON.stringify(uiState), 'utf8');
  }

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const server = spawn('node', [serverPath], {
    env: { ...process.env, PORT: String(port), WAHSS_CONFIG: configPath, WAHSS_STATE_DIR: resolve(dir, 'logs') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', d => { log += d; });
  server.stderr.on('data', d => { log += d; });

  let up = false;
  for (let i = 0; i < 120 && !up; i++) {
    try { up = (await fetch(`${url}/api/projects`)).ok; } catch { await sleep(50); }
  }
  truthy(up, `${prefix}: the server started with the temporary config`);
  if (!up) { console.log(log); await stop(); throw new Error('the server did not start'); }
  truthy(/WAHSS_CONFIG is set/.test(log), `${prefix}: the startup log warns about the overridden config`);

  const post = (path, body) => fetch(`${url}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}),
  });
  async function stop() {
    if (server.exitCode === null) server.kill('SIGKILL');
    rmSync(dir, { recursive: true, force: true });
  }
  return {
    url, dir, configPath, extraPlanPaths, planPath, archivePath, projectName,
    bootLog: () => log,
    pause: (ttl = 600) => post(`/api/pause/${encodeURIComponent(projectName)}`, { ttlSeconds: ttl }),
    resume: () => fetch(`${url}/api/pause/${encodeURIComponent(projectName)}`, { method: 'DELETE' }),
    pauseState: () => fetch(`${url}/api/pause/${encodeURIComponent(projectName)}`).then(r => r.json()),
    board: () => fetch(`${url}/api/board/${encodeURIComponent(projectName)}`).then(r => r.json()),
    locks: () => fetch(`${url}/api/locks/${encodeURIComponent(projectName)}`).then(r => r.json()),
    stop,
  };
}
