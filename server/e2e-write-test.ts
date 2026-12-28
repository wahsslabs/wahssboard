// End-to-end test of the whole write path: a real Express server, the real `bin/wahss` and a
// real PLAN.md on disk. The other test files run pure logic or the CLI against a stub; only
// this one proves that CLI, route, parser, serializer and disk fit together.
//
// The server runs on a throwaway config in a temp folder through `WAHSS_CONFIG`, never on
// `~/.wahss/config.json`: a live server reads that file, and its plans are real.
//
// The OS picks the port, and `finally` kills the server even when a test throws. A leaked test
// server would answer the next run with old code.

import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localDateString } from './board-rules.ts';
import { publicDoc } from '../tools/package/public-docs.ts';
import { newArchive } from './archive-file.ts';
import { ALLOWED_HTML_TAGS } from './html-sanitize.ts';
import { parsePlan, __testing__ as parserTesting } from './parser.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const SERVER = resolve(REPO_ROOT, 'server/index.ts');
const WAHSS_BIN = resolve(REPO_ROOT, 'bin/wahss');

// Isolate the CLI's session lock file from the real ~/.wahss. Otherwise bin/wahss reads the
// developer's active-lock.json and sends someone else's X-Wahss-Lock-Id on every call, which
// can quietly make a locked card writable in the middle of a lock test. Everything the process
// reads and writes has to be isolated, not only the data source.
const CLI_ENV = (extra) => ({
  ...process.env,
  WAHSS_LOCK_FILE: resolve(tmpdir(), `wahss-e2e-lock-${process.pid}.json`),
  ...extra,
});

// Waiting for something that should happen is bounded by time, never by a number of rounds: a
// round costs a fetch, which takes seconds on a busy machine. The generous limit costs nothing
// normally, since the loop ends as soon as the condition holds.
const WAIT_LIMIT_MS = 120_000;
async function waitFor(condition, limitMs = WAIT_LIMIT_MS) {
  const end = Date.now() + limitMs;
  for (;;) {
    let value = null;
    try { value = await condition(); } catch { /* not up yet */ }
    if (value || Date.now() >= end) return value;
    await new Promise<void>(r => setTimeout(r, 100));
  }
}
const waitForServer = (serverUrl) =>
  waitFor(async () => (await fetch(`${serverUrl}/api/projects`)).ok);

// A card created through the server gets a UUID, so its id cannot be worked out from the
// title. `id(slug)` reads PLAN.md through the parser and returns the id of the first card
// whose title slugifies to `slug`. When there is none it returns an id that matches nothing,
// so a call for a deleted card still gives 404.
const id = slug => {
  const hit = parsePlan(readFileSync(planPath, 'utf8')).columns
    .flatMap(c => c.cards)
    .find(c => !c.isHeader && parserTesting.slugifyTitle(c.title) === slug);
  return hit ? hit.id : `__missing__:${slug}`;
};
// The same for headings: one created through the server carries a UUID, one in the fixture its
// stored or derived `h:` id.
const hid = slug => {
  const hit = parsePlan(readFileSync(planPath, 'utf8')).columns
    .flatMap(c => c.cards)
    .find(c => c.isHeader && parserTesting.slugifyTitle(c.title) === slug);
  return hit ? hit.id : `__missing__:h:${slug}`;
};

// Dates relative to today, from the server's own localDateString, so they follow its local
// time. A hard-coded Planned date would become overdue at some midnight and turn the suite
// red, and leak into the --due sweep further down.
const planDate = n => {
  const d = new Date();
  d.setDate(d.getDate() + n);
  return localDateString(d);
};

let failed = 0, passed = 0;
function eq(got, expected, label) {
  if (JSON.stringify(got) === JSON.stringify(expected)) { passed++; } else {
    failed++;
    console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`);
  }
}
function truthy(v, label) {
  if (v) { passed++; } else { failed++; console.log(`FAIL  ${label}  (expected truthy, got ${JSON.stringify(v)})`); }
}

// Ask the OS for a free port. A fixed one can collide with a live server or an earlier run
// that has not let go of it, and that failure is silent: the old process answers and the test
// measures the wrong code.
function freePort() {
  return new Promise<any>(r => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = (probe.address() as AddressInfo);
      probe.close(() => r(port));
    });
  });
}

// The column headings are plain, the form the server writes. `Last updated` and `---` in
// the header look like junk but are evidence: no code writes them any more, and the check at
// the end requires them to be byte-identical after the whole write path.
const PLAN = [
  '# E2E – Plan', '', 'Last updated: 2026-08-02', '', '---', '',
  '## Backlog', '',
  // Every card and heading in the fixture has a stored id. Handwritten cards without one are
  // covered by stable-id-test.ts.
  '### Free card', '- **Added:** 2026-08-01', '- **Id:** 2026-08-01:free-card', '',
  '### Decided', '- **Id:** h:decided', '',
  '### Already decided', '- **Added:** 2026-08-01', '- **Id:** 2026-08-01:already-decided', '',
  '### 💡 Ideas', '- **Id:** h:ideas', '',
  '### Already an idea', '- **Added:** 2026-08-01', '- **Id:** 2026-08-01:already-an-idea', '',
  '## Doing', '', '## Review', '', '## Done', '',
].join('\n') + '\n';

const dir = mkdtempSync(resolve(tmpdir(), 'wahss-e2e-'));
const projDir = resolve(dir, 'E2E');
const planPath = resolve(projDir, 'PLAN.md');
const configPath = resolve(dir, 'config.json');
let server = null;

// `stdin` is for `wahss apply -`, which reads the batch from standard input. `extraEnv`
// carries test hooks such as WAHSS_PAUSE_WAIT_MS.
type CliResult = { code: number | null; out: string; err: string; };
function run(url, args, stdin?, extraEnv?) {
  return new Promise<CliResult>(r => {
    const child = spawn('node', [WAHSS_BIN, ...args, '--project', 'E2E'], {
      env: CLI_ENV({ WAHSS_URL: url, ...extraEnv }),
    });
    if (stdin !== undefined) child.stdin.end(stdin);
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => r({ code, out, err }));
  });
}

// Without the appended `--project E2E`. The `--` marker ends the flags, so anything `run` adds
// after it would become part of the title. The caller puts `--project` before the marker.
function runNoProject(url, args) {
  return new Promise<CliResult>(r => {
    const child = spawn('node', [WAHSS_BIN, ...args], { env: CLI_ENV({ WAHSS_URL: url }) });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => r({ code, out, err }));
  });
}

const plan = () => readFileSync(planPath, 'utf8');
// Order in the file is the card's position, so comparing indexes is what proves a placement
// rule. A missing string gives -1, which would make every `<` true for the wrong reason, so a
// miss always fails here. Column headings are matched as whole lines: `## Waiting` is
// otherwise part of the card heading `### Waiting-section`.
const at = s => {
  const i = plan().indexOf(s);
  if (i === -1) {
    failed++;
    console.log(`FAIL  CONTROL at(): ${JSON.stringify(s)} is not in the plan, so an order assertion against it would be vacuously true`);
  }
  return i;
};

try {
  mkdirSync(projDir, { recursive: true });
  writeFileSync(planPath, PLAN, 'utf8');
  writeFileSync(configPath, JSON.stringify({ projects: [{ name: 'E2E', path: planPath }] }), 'utf8');

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  // WAHSS_STATE_DIR isolates the server's own state (audit log, UI state, writer attribution).
  // Without it, every run would write the temp project's cards into the live server's history
  // log.
  server = spawn('node', [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      WAHSS_CONFIG: configPath,
      WAHSS_STATE_DIR: resolve(dir, 'logs'),
      // The test server must never believe it is the launchd job: POST /api/restart could then
      // restart the live server.
      XPC_SERVICE_NAME: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let bootLog = '';
  server.stdout.on('data', d => { bootLog += d; });
  server.stderr.on('data', d => { bootLog += d; });

  // Wait until the server answers, with a time limit rather than a fixed sleep or a number of
  // rounds: starting node can take seconds on a busy machine.
  const up = await waitForServer(url);
  truthy(up, 'e2e: the server started on the temp config');
  if (!up) { console.log(bootLog); throw new Error('the server did not start'); }
  // The override has to announce itself, or a leftover .env line could silently redirect a
  // live server's write path.
  truthy(/WARNING: WAHSS_CONFIG/.test(bootLog), 'e2e: an active config override is warned about in the start log');

  // A proxy such as Tailscale must be the one to close idle keep-alive connections (after 90
  // s), never the server first: that gives sporadic 502s. Node announces its limit in the
  // Keep-Alive header; the test ties it to the proxy's limit, not to the server's number.
  {
    const TAILSCALE_IDLE_S = 90;
    const res = await fetch(`${url}/api/projects`);
    await res.arrayBuffer();
    const header = res.headers.get('keep-alive') || '';
    const m = /timeout=(\d+)/.exec(header);
    truthy(m && Number(m[1]) > TAILSCALE_IDLE_S,
      `e2e: the server keeps idle connections longer than the proxy's ${TAILSCALE_IDLE_S} s (Keep-Alive: "${header}")`);
  }

  // POST /api/restart. The path that succeeds restarts the launchd job, so it is only tested
  // as a pure function in unit-test.ts; this covers the wiring in the server.
  {
    // Without JSON: another website can send a simple POST with no preflight, so the endpoint
    // must refuse before it even looks at the state.
    const simple = await fetch(`${url}/api/restart`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x' });
    eq(simple.status, 415, 'restart: a POST without JSON is rejected (protection against calls from other websites)');
    const json = await fetch(`${url}/api/restart`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const jb = await json.json();
    eq([json.status, jb.reason], [409, 'not-launchd'], 'restart: a server that is not the launchd job refuses to restart');
    // Normally there is no `restart` field: it is only there while the server is stale, so git
    // is not asked on every poll.
    const b = await (await fetch(`${url}/api/board/E2E`)).json();
    eq([b.server.stale, 'restart' in b.server], [false, false], 'restart: an up-to-date server carries no restart field');
  }

  // `wahss init`, POST /api/plan. Two new projects are registered in the temp config, which
  // the server reads on every call, and removed afterwards so the rest of the suite only sees
  // E2E.
  {
    const { bootstrapPlanText } = await import('./bootstrap-plan.ts');
    const newDir = resolve(dir, 'New');
    mkdirSync(newDir);
    const newPlan = resolve(newDir, 'PLAN.md');
    const folderlessDir = resolve(dir, 'Folderless');
    const foreignDir = resolve(dir, 'Café');
    mkdirSync(foreignDir);
    const orgConfig = readFileSync(configPath, 'utf8');
    writeFileSync(configPath, JSON.stringify({ projects: [
      { name: 'E2E', path: planPath },
      { name: 'New Project', path: newPlan },
      { name: 'Folderless', path: resolve(folderlessDir, 'PLAN.md') },
      { name: 'Café', path: resolve(foreignDir, 'PLAN.md') },
    ] }), 'utf8');
    try {
      const r1 = await runNoProject(url, ['init', '--project', 'new project']);
      eq(r1.code, 0, 'init: a missing PLAN.md is created, exit 0');
      truthy(r1.out.includes(newPlan), 'init: the output gives the path');
      // The write is recorded as the server's own. Otherwise serverMtime is null until the
      // next write, and a hand edit in between goes unnoticed. Measured before `wahss add`,
      // which would hide it.
      const afterInit = (await (await fetch(`${url}/api/projects`)).json()).projects.find(p => p.name === 'New Project');
      eq(existsSync(newPlan) && afterInit ? afterInit.serverMtime === statSync(newPlan).mtimeMs : 'missing', true,
        'init: the write is recorded as made by the server (serverMtime = the file\'s mtime)');
      // A missing file should fail the assertion, not throw and take the rest of the suite
      // with it.
      eq(existsSync(newPlan) ? readFileSync(newPlan, 'utf8') : null, bootstrapPlanText('New Project'),
        'init: the file is exactly the skeleton, with the name from config');
      const b = await (await fetch(`${url}/api/board/${encodeURIComponent('New Project')}`)).json();
      eq(b.columns.map(c => [c.id, c.cards.length]), [['backlog', 0], ['doing', 0], ['review', 0], ['done', 0]],
        'init: the board reads the new project with four empty columns');

      // GET /api/archive for a project without PLAN-ARCHIVE.md gives 404, not empty text: the CLI
      // and the MCP server read 404 as "no archive".
      const withoutArchive = await fetch(`${url}/api/archive/${encodeURIComponent('New Project')}`);
      eq([withoutArchive.status, existsSync(resolve(newDir, 'PLAN-ARCHIVE.md'))], [404, false], 'archive-get: a project without PLAN-ARCHIVE.md gives 404');

      // A card is added the normal way, and after that init must never touch the file.
      const add = await runNoProject(url, ['add', 'First card', '--project', 'New Project']);
      eq(add.code, 0, 'init: the new project takes a card through wahss add');
      const before = existsSync(newPlan) ? readFileSync(newPlan, 'utf8') : null;
      const r2 = await runNoProject(url, ['init', '--project', 'New Project']);
      eq(r2.code, 1, 'init: an existing file gives exit 1');
      truthy(/already/.test(r2.err) && !/mtime/.test(r2.err),
        'init: the error says the file exists, not that an mtime conflict remained');
      truthy(r2.err.includes(newPlan), 'init: the error names the file that already exists');
      eq(existsSync(newPlan) ? readFileSync(newPlan, 'utf8') : null, before, 'init: an existing file with cards is byte-identical afterwards');

      // A positional name must not be ignored while the project is taken from the current
      // folder. Run from a registered project's folder: elsewhere the CLI fails anyway because
      // it finds no project, and the test could not tell the two apart.
      const rPos = await new Promise<any>(r => {
        const child = spawn('node', [WAHSS_BIN, 'init', 'Café'], { cwd: newDir, env: CLI_ENV({ WAHSS_URL: url }) });
        let out = '', err = '';
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { err += d; });
        child.on('close', code => r({ code, out, err }));
      });
      eq(rPos.code, 1, 'init: a positional name is rejected');
      truthy(/--project "Café"/.test(rPos.err),
        'init: the error says to give the name with --project');
      eq(existsSync(resolve(foreignDir, 'PLAN.md')), false, 'init: the project named positionally gets no file');

      const r3 = await runNoProject(url, ['init', '--project', 'Folderless']);
      eq(r3.code, 1, 'init: a missing project folder gives exit 1');
      truthy(/no such folder/.test(r3.err), 'init: the error says the project folder is missing');
      eq(existsSync(folderlessDir), false, 'init: no project folder is created');

      const r4 = await fetch(`${url}/api/plan/${encodeURIComponent('No Such')}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      });
      eq(r4.status, 404, 'init: an unregistered project gives 404');

      // Another website can send a simple POST with no preflight; it must not be able to
      // create a file.
      const simple = await fetch(`${url}/api/plan/${encodeURIComponent('Café')}`, {
        method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x',
      });
      eq(simple.status, 415, 'init: a POST without JSON is rejected');
      eq(existsSync(resolve(foreignDir, 'PLAN.md')), false, 'init: a POST without JSON creates no file');
    } finally {
      writeFileSync(configPath, orgConfig, 'utf8');
    }
  }

  // DNS rebinding: a page whose name has changed address to 127.0.0.1 sends its own name in
  // Host. It may neither read nor write, even with X-Forwarded-Host set, which it is free to
  // do same-origin. fetch does not allow setting Host, hence node:http.
  {
    const http = await import('node:http');
    const { port: p } = new URL(url);
    const raw = (method, path, headers, body?) => new Promise<any>((ok, error) => {
      const r = http.request({ host: '127.0.0.1', port: p, method, path, headers }, res => {
        let d = ''; res.on('data', c => { d += c; }); res.on('end', () => ok({ status: res.statusCode, body: d, headers: res.headers }));
      });
      r.on('error', error);
      if (body) r.write(body);
      r.end();
    });
    const foreign = { Host: `attacker.example:${p}` };
    const read = await raw('GET', '/api/board/E2E', foreign);
    eq(read.status, 421, 'rebinding: a foreign Host may not read the board');
    truthy(!read.body.includes('### '), 'rebinding: no card content in the response');
    const write = await raw('POST', '/api/pause/E2E', { ...foreign, 'Content-Type': 'application/json' }, '{"ttlSeconds":600}');
    eq(write.status, 421, 'rebinding: a foreign Host may not write');
    const xfh = await raw('GET', '/api/board/E2E', { ...foreign, 'X-Forwarded-Host': `127.0.0.1:${p}` });
    eq(xfh.status, 421, 'rebinding: X-Forwarded-Host does not get past');
    eq((await (await fetch(`${url}/api/pause/E2E`)).json()).paused, false, 'rebinding: the project is not paused');
    // Had the foreign pause gone through, it would make every later write wait, and a run
    // without the guard would hang instead of failing. Without a pause this does nothing.
    await fetch(`${url}/api/pause/E2E`, { method: 'DELETE' });
    // The board cannot be shown in a frame: every response carries the headers, refusals
    // included.
    for (const [what, answer] of [['rejected Host', read], ['the page', await raw('GET', '/', {})], ['a static file', await raw('GET', '/logo.svg', {})], ['the API', await raw('GET', '/api/projects', {})], ['unknown project', await raw('GET', '/api/board/No-such', {})]]) {
      eq([answer.headers['content-security-policy'], answer.headers['x-frame-options']], ["frame-ancestors 'none'", 'DENY'], `framing: ${what} may not be shown in a frame`);
    }
    // Counter-check: the tailnet name, which Tailscale serve passes on, and loopback are let
    // through.
    eq((await raw('GET', '/api/board/E2E', { Host: 'host.example.ts.net' })).status, 200, 'rebinding: the tailnet name is accepted');
    eq((await raw('GET', '/api/board/E2E', { Host: `localhost:${p}` })).status, 200, 'rebinding: localhost is accepted');
  }

  // CSRF: another website can send a simple POST (text/plain, a form, or no type) without a
  // preflight. None of them may pause, archive or create anything. Each route is checked by
  // its own effect, right after the call.
  {
    const add = await run(url, ['add', 'CSRF-target']);
    eq(add.code, 0, 'csrf: target created');
    const cardId = add.out.split('\t')[0].trim();
    const post = (path, init) => fetch(`${url}${path}`, { method: 'POST', ...init });
    const paused = async () => (await (await fetch(`${url}/api/pause/E2E`)).json()).paused;

    const p1 = await post('/api/pause/E2E', { headers: { 'Content-Type': 'text/plain' }, body: '{"ttlSeconds":600}' });
    eq(p1.status, 415, 'csrf: text/plain to the pause is rejected');
    const p2 = await post('/API/pause/E2E', { headers: { 'Content-Type': 'text/plain' }, body: 'x' });
    eq(p2.status, 415, 'csrf: capitals in the path do not get past');
    eq(await paused(), false, 'csrf: the project is not paused');
    await fetch(`${url}/api/pause/E2E`, { method: 'DELETE' }); // same reason as in the rebinding block

    const a1 = await post(`/api/cards/E2E/${encodeURIComponent(cardId)}/archive`, {});
    eq(a1.status, 415, 'csrf: a POST without a type to archive is rejected');
    truthy(plan().includes('### CSRF-target'), 'csrf: the card is still in PLAN.md');

    // Status check only: a simple POST could never create a card, since express.json only
    // parses JSON and the empty body gives 400. The point is that the guard answers first,
    // whatever the route.
    const c1 = await post('/api/cards/E2E', { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'title=Inserted' });
    eq(c1.status, 415, 'csrf: a form POST to create a card gets the guard\'s 415');

    // Counter-check: the same archiving with JSON goes through, so the guard does not block
    // everything.
    const a2 = await post(`/api/cards/E2E/${encodeURIComponent(cardId)}/archive`, { headers: { 'Content-Type': 'application/json' }, body: '{}' });
    eq(a2.status, 200, 'csrf: archiving with JSON goes through');
    eq(plan().includes('### CSRF-target'), false, 'csrf: and the card was archived');
  }

  // --section: the card lands last in its section, before the next heading.
  {
    const r = await run(url, ['add', 'Section card', '--section', 'Decided']);
    eq(r.code, 0, 'e2e: add --section exits 0');
    truthy(at('### Decided') < at('### Section card') && at('### Section card') < at('### 💡 Ideas'),
      'e2e: the card ends up last in its section, before the next heading');
  }

  // An unknown section fails and writes nothing. Falling back to the column's default would
  // put the card somewhere the caller does not expect.
  {
    const before = plan();
    const r = await run(url, ['add', 'Misplaced', '--section', 'No such']);
    eq(r.code, 1, 'e2e: an unknown section exits 1');
    truthy(/Decided/.test(r.err) && /Ideas/.test(r.err), 'e2e: the error lists the column\'s actual headings');
    eq(plan(), before, 'e2e: PLAN.md is byte-identical after a rejected section');
  }

  // --section with --position is rejected: one question, two answers.
  {
    const r = await run(url, ['add', 'Both', '--section', 'Decided', '--position', '2']);
    eq(r.code, 1, 'e2e: --section + --position exits 1');
  }

  // A move within the column into a middle section, from above it. The section must be
  // followed by another heading: positions are clamped to the end of the list, so a move into
  // the last section comes out right even with an off-by-one index and proves nothing.
  {
    const r = await run(url, ['move', '2026-08-01:free-card', 'backlog', '--section', 'Decided']);
    eq(r.code, 0, 'e2e: move --section exits 0');
    truthy(at('### Decided') < at('### Free card'), 'e2e: a card above the section lands in the section');
    truthy(at('### Already decided') < at('### Free card'), 'e2e: ...last in the section, after the existing card');
    truthy(at('### Free card') < at('### 💡 Ideas'), 'e2e: ...and before the next heading (an off-by-one would break this)');
  }

  // The same from below. Nothing is shifted by the removal here, so this catches the opposite
  // sign error.
  {
    const r = await run(url, ['move', '2026-08-01:already-an-idea', 'backlog', '--section', 'Decided']);
    eq(r.code, 0, 'e2e: move --section from below exits 0');
    truthy(at('### Free card') < at('### Already an idea'), 'e2e: a card from below ends up last in the section');
    truthy(at('### Already an idea') < at('### 💡 Ideas'), 'e2e: ...still before the next heading');
  }

  // --position last in Doing, where the default is the top: the word overrides the column's
  // default.
  {
    await run(url, ['add', 'First in', '--column', 'doing']);
    await run(url, ['add', 'Last in', '--column', 'doing']);
    const r = await run(url, ['move', id('last-in'), 'doing', '--position', 'last']);
    eq(r.code, 0, 'e2e: move --position last exits 0');
    truthy(at('### First in') < at('### Last in'), 'e2e: --position last overrides the top default of Doing');
  }

  // A capitalised column works when writing too, not only in `list`. Over HTTP, since the rule
  // sits at the server's request boundary and not in the CLI.
  {
    await run(url, ['add', 'Uppercase destination', '--column', 'backlog']);
    const r = await run(url, ['move', id('uppercase-destination'), 'Review']);
    eq(r.code, 0, 'e2e: a move to a capitalised column exits 0');
    // Exit 0 is not proof: a write that is acknowledged and does nothing is the worst outcome
    // there is, so check that the card changed column.
    {
      const p = plan();
      const revStart = p.indexOf('\n## Review\n');
      const next = p.indexOf('\n## ', revStart + 1);
      const card = p.indexOf('### Uppercase destination');
      truthy(revStart !== -1 && card > revStart && (next === -1 || card < next),
        'e2e: move to Review really moved the card, not only exit 0');
    }
    const e = await run(url, ['edit', id('uppercase-destination'), '--column', 'DOING']);
    eq(e.code, 0, 'e2e: edit --column with capitals exits 0');
    // The card should be in the Doing block, after its heading and before the next column. Its
    // position in there does not matter here.
    const p = plan();
    const doingStart = p.indexOf('\n## Doing\n');
    const nextCol = p.indexOf('\n## ', doingStart + 1);
    const cardPos = p.indexOf('### Uppercase destination');
    truthy(doingStart !== -1 && cardPos > doingStart && (nextCol === -1 || cardPos < nextCol),
      'e2e: the card really landed in Doing, not only exit 0');
    // CONTROL: a column that does not exist must still give 400, or the assertions above could
    // pass because the server stopped validating.
    const error = await run(url, ['move', id('uppercase-destination'), 'Nosuch']);
    truthy(error.code !== 0, 'e2e: CONTROL an unknown column still fails');

    // `header add` must look up the result by the server's lower-case column id, not by the
    // flag as typed. The echoed id is all the command outputs.
    const h = await run(url, ['header', 'add', 'Uppercase heading', '--column', 'Backlog']);
    eq(h.code, 0, 'e2e: header add with a capitalised column exits 0');
    truthy(h.out.startsWith(`${hid('uppercase-heading')}\t(header)\t`),
      'e2e: header add echoes the heading\'s id with a capitalised column (not the fallback "OK (heading in …)")');
  }

  // An empty string clears; the flag without a value fails. Both halves are needed: if a
  // missing value meant "clear", a forgotten one (`--typ --värde hög`) would silently delete
  // the Type field.
  {
    await run(url, ['edit', id('first-in'), '--värde', 'hög', '--storlek', 'M', '--typ', 'task']);
    truthy(/- \*\*Value:\*\* high$/m.test(plan()), 'e2e: --värde hög was written to disk, as the English word');
    const r = await run(url, ['edit', id('first-in'), '--värde', '', '--storlek', '']);
    eq(r.code, 0, 'e2e: --värde "" exits 0 (clears, does not fail on "nothing to update")');
    eq(/- \*\*Value:\*\*/.test(plan()), false, 'e2e: the Value line is gone from PLAN.md');
    eq(/- \*\*Size:\*\*/.test(plan()), false, 'e2e: the Size line is gone from PLAN.md');

    const swallowed = await run(url, ['edit', id('first-in'), '--typ', '--värde', 'hög']);
    eq(swallowed.code, 1, 'e2e: --typ without a value (swallowed by --värde) exits 1');
    truthy(/- \*\*Type:\*\* task/.test(plan()), 'e2e: ...and the Type field is untouched (no silent deletion)');
    eq(/- \*\*Value:\*\*/.test(plan()), false, 'e2e: ...and nothing from the rejected command was written');
  }

  // Auto-archiving is reported. Fill Done past its limit and check that the trimmed card is
  // named on stderr, ends up in PLAN-ARCHIVE.md, and leaves stdout (`id<TAB>title`) alone. The card
  // just created is protected from the sweep, so it takes a full Done plus one existing card
  // plus the new one before anything is archived.
  {
    for (let i = 1; i <= 11; i++) await run(url, ['add', `Finished ${i}`, '--column', 'done']);
    const r = await run(url, ['add', 'Twelfth finished', '--column', 'done']);
    eq(r.code, 0, 'e2e: an add that triggers auto-archiving exits 0');
    truthy(/archived "Finished 1"/.test(r.err), 'e2e: the archived card is reported on stderr by title');
    eq(r.out, `${id('twelfth-finished')}\tTwelfth finished\n`, 'e2e: stdout is not affected by the archive report');
    // The newest goes on top in Done, so the oldest is the bottom one, "Finished 1".
    let archive = '';
    try { archive = readFileSync(resolve(projDir, 'PLAN-ARCHIVE.md'), 'utf8'); } catch { /* reported below */ }
    truthy(/### Finished 1\b/.test(archive), 'e2e: the card is preserved in PLAN-ARCHIVE.md');
    eq((plan().match(/^### Finished \d+$/gm) || []).length, 10, 'e2e: Done was trimmed to its limit');
    // The server creates the archive here, so this is where a new archive file's header can be
    // measured. The exact header is required: "does not contain Last updated" would also
    // hold for a missing header or an empty file.
    truthy(archive.startsWith(newArchive('E2E') + '## '),
      'e2e-archive: a new PLAN-ARCHIVE.md gets a heading and intro, no timestamp line');
  }

  // Terminal events: the auto-archiving above must show in both read paths, `wahss history`
  // and `recentTerminalEvents` on /api/board, and be marked `auto`, unlike a manual one.
  {
    const hist = await run(url, ['history', '--json']);
    eq(hist.code, 0, 'e2e-history: wahss history exits 0');
    const { events, retentionDays } = JSON.parse(hist.out);
    truthy(retentionDays > 0, 'e2e-history: the retentionDays field is there and positive');
    const done1 = events.find(e => e.title === 'Finished 1');
    truthy(done1, 'e2e-history: the auto-archived "Finished 1" is in the history (not purged)');
    eq(done1.action, 'archive', 'e2e-history: action=archive');
    truthy(done1.auto === true, 'e2e-history: marked auto:true, unlike a manual archiving');
    // Who did it: "Finished 1" was archived by a CLI call through create-card.ts's own
    // autoArchiveOverflow, not the PATCH or apply path. Without writerFromReq(req) there, the
    // writer falls back to 'me' and the user is blamed for what an agent caused.
    eq(done1.writer, 'code', 'e2e-history: auto-archiving through wahss add is attributed to code, not me');

    const board = await (await fetch(`${url}/api/board/E2E`)).json();
    truthy(Array.isArray(board.recentTerminalEvents),
      'e2e-history: /api/board has the recentTerminalEvents field (array)');
    truthy(board.recentTerminalEvents.some(e => e.title === 'Finished 1' && e.auto === true),
      'e2e-history: the same auto-archiving shows on /api/board (CLI and board agree)');

    // A manual archiving must not carry auto:true, or the flag says nothing.
    await run(url, ['add', 'Manually archived', '--column', 'done']);
    await run(url, ['archive', id('manually-archived')]);
    const hist2 = await run(url, ['history', '--json']);
    const manual = JSON.parse(hist2.out).events.find(e => e.title === 'Manually archived');
    truthy(manual, 'e2e-history: a manually archived card shows in the history too');
    truthy(!manual.auto, 'e2e-history: a manual archiving does not carry auto:true');

    // A hard delete leaves a terminal event as well: same mechanism, other action.
    await run(url, ['add', 'To be deleted for good']);
    await run(url, ['delete', id('to-be-deleted-for-good')]);
    const hist3 = await run(url, ['history', '--json']);
    const deleted = JSON.parse(hist3.out).events.find(e => e.title === 'To be deleted for good');
    truthy(deleted, 'e2e-history: a hard delete leaves a terminal event');
    eq(deleted.action, 'delete', 'e2e-history: action=delete');

    // --since filters: a date far in the future matches nothing.
    const future = await run(url, ['history', '--since', '2099-01-01', '--json']);
    eq(JSON.parse(future.out).events.length, 0,
      'e2e-history: --since in the future gives an empty list, not a crash');

    // An invalid --since gives 400. Date.parse would give NaN, every comparison would be
    // false, and the empty list would look like "nothing happened".
    const invalid = await fetch(`${url}/api/history/E2E?since=junkdate`);
    eq(invalid.status, 400, 'e2e-history: an invalid ?since gives 400, not a silent empty list');
    const invalidBody = await invalid.json();
    truthy(/since/.test(invalidBody.error || ''), 'e2e-history: the error names the field');
  }

  // An existing timestamp line in PLAN-ARCHIVE.md must not be rewritten; older archives still carry
  // one. It takes an archive that has the line: in the one created above, a `replace` that
  // brought the stamping back would match nothing and pass unnoticed.
  {
    const archivePath = resolve(projDir, 'PLAN-ARCHIVE.md');
    const STAMP = 'Last updated: 2019-03-04';
    const before = readFileSync(archivePath, 'utf8');
    // Put the line where older files have it: right after the H1, before the intro.
    const withStamp = before.replace(/^(# .+ – Archive\n)\n/, `$1\n${STAMP}\n\n`);
    truthy(withStamp !== before && withStamp.includes(STAMP),
      'e2e-archive-stamp: CONTROL the timestamp line really was planted in the fixture');
    writeFileSync(archivePath, withStamp, 'utf8');

    await run(url, ['add', 'Archived against stamped archive', '--column', 'done']);
    const r = await run(url, ['archive', id('archived-against-stamped-archive')]);
    eq(r.code, 0, 'e2e-archive-stamp: archiving into a stamped archive exits 0');

    const after = readFileSync(archivePath, 'utf8');
    truthy(after.includes(`\n${STAMP}\n`),
      'e2e-archive-stamp: an existing timestamp line is byte-identical after archiving');
    truthy(/### Archived against stamped archive\b/.test(after),
      'e2e-archive-stamp: CONTROL the card really was written (or the line above measures nothing)');
  }

  // A move to a full Done with `--position last` puts the card at the bottom, where the sweep
  // takes cards. The moved card must never be archived in the request that moved it. Done
  // holds 10 cards after the steps above, and one more is added first so the sweep really
  // archives a card above the moved one. Otherwise nothing shifts, and a lookup by position
  // after the sweep would still find the right card.
  {
    // Order matters: the sweep runs on every create, whatever the column, so an add to Backlog
    // trims Done too. The filler card has to come last, or Done holds 10 at the move and
    // nothing is archived.
    await run(url, ['add', 'Must survive', '--column', 'backlog']);
    await run(url, ['add', 'Filler', '--column', 'done']);
    const r = await run(url, ['move', id('must-survive'), 'done', '--position', 'last']);
    eq(r.code, 0, 'e2e: a move to a full Done exits 0');
    truthy(/^wahss: archived "/m.test(r.err), 'e2e: the sweep really archived something (or this case measures nothing)');
    truthy(/^\S+\tdone\tMust survive\n$/.test(r.out),
      'e2e: move keeps its stdout, id<TAB>column<TAB>title, despite the sweep');
    truthy(/### Must survive/.test(plan()), 'e2e: the moved card is still in PLAN.md');
    const arch = readFileSync(resolve(projDir, 'PLAN-ARCHIVE.md'), 'utf8');
    eq(/### Must survive/.test(arch), false, 'e2e: the moved card was not archived in the same request');
  }

  // Editing the title does not change the card's id: it is stored, not derived from the title.
  {
    const before = id('last-in');
    const r = await run(url, ['edit', before, '--title', 'Renamed card']);
    eq(r.code, 0, 'e2e: a title edit exits 0');
    eq(/new id/i.test(r.err), false, 'e2e: no id change is reported');
    truthy(r.out.startsWith(`${before}\tRenamed card\n`), 'e2e: stdout carries the same id as before the rename');
    eq(id('renamed-card'), before, 'e2e: the card on disk keeps its id after the rename');
  }

  // `list` prints heading ids, so a heading can be addressed without guessing.
  {
    const r = await run(url, ['list', '--column', 'backlog']);
    truthy(/h:ideas\t--- 💡 Ideas/.test(r.out), 'e2e: list prints the heading\'s id');
  }

  // PATCH has its own --section guards.
  {
    // A heading cannot itself be placed in a section.
    const r = await run(url, ['move', 'h:ideas', 'backlog', '--section', 'Decided']);
    eq(r.code, 1, 'e2e: --section on a heading is rejected');
    truthy(/heading/.test(r.err) && /position/.test(r.err), 'e2e: ...with an error specific to headings');

    // A section of only spaces must not fall back to the column's default. The CLI stops it
    // earlier, so this guard is only reached through the API.
    const res = await fetch(`${url}/api/cards/E2E/${encodeURIComponent(id('first-in'))}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' },
      body: JSON.stringify({ column: 'backlog', section: '   ' }),
    });
    eq(res.status, 400, 'e2e: a section of only spaces gives 400 on PATCH');
    const body = await res.json();
    truthy(/only spaces/.test(body.error || ''), 'e2e: ...with the specific error');

    // --section together with --position is rejected on PATCH too.
    const both = await fetch(`${url}/api/cards/E2E/${encodeURIComponent(id('first-in'))}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' },
      body: JSON.stringify({ column: 'backlog', section: 'Decided', position: 1 }),
    });
    eq(both.status, 400, 'e2e: --section with --position is rejected on PATCH');
  }

  // --append-body and --prepend-body merge with the existing body on the server. Read, build
  // and write back the whole body loses text whenever the read is stale.
  {
    const addRes = await run(url, [
      'add', 'Append-prepend-card', '--column', 'backlog', '--body', 'original body',
    ]);
    eq(addRes.code, 0, 'e2e-append: CONTROL add exits 0 (or nothing below measures anything)');
    const cardId = id('append-prepend-card');
    const body = async () => JSON.parse((await run(url, ['show', cardId, '--json'])).out).body;

    const a1 = await run(url, ['edit', cardId, '--append-body', 'added last']);
    eq(a1.code, 0, 'e2e-append: --append-body exits 0');
    eq(await body(), 'original body<br><br>added last',
      'e2e-append: the existing body is kept and the new text added after a <br><br> separator, compared exactly and not with "contains"');

    const p1 = await run(url, ['edit', cardId, '--prepend-body', 'added first']);
    eq(p1.code, 0, 'e2e-append: --prepend-body exits 0');
    eq(await body(), 'added first<br><br>original body<br><br>added last',
      'e2e-append: prepend goes before the existing body, the rest untouched');

    // Both in one call: prepend first, then append, so the order is fixed.
    const addRes2 = await run(url, ['add', 'Append-prepend-both', '--column', 'backlog', '--body', 'middle']);
    eq(addRes2.code, 0, 'e2e-append: CONTROL card 2 created');
    const cardId2 = id('append-prepend-both');
    const body2 = async () => JSON.parse((await run(url, ['show', cardId2, '--json'])).out).body;
    const both1 = await run(url, ['edit', cardId2, '--prepend-body', 'before', '--append-body', 'after']);
    eq(both1.code, 0, 'e2e-append: --prepend-body and --append-body in one call exits 0');
    eq(await body2(), 'before<br><br>middle<br><br>after',
      'e2e-append: prepend and append in one write give a fixed order');

    // An empty body gets no separator before or after the new text.
    const addRes3 = await run(url, ['add', 'Append-empty-body', '--column', 'backlog']);
    eq(addRes3.code, 0, 'e2e-append: CONTROL card with an empty body created');
    const cardId3 = id('append-empty-body');
    const a3 = await run(url, ['edit', cardId3, '--append-body', 'only the text']);
    eq(a3.code, 0, 'e2e-append: append to an empty body exits 0');
    eq(JSON.parse((await run(url, ['show', cardId3, '--json'])).out).body, 'only the text',
      'e2e-append: append to an empty body gives only the new text, no stray separator');

    // Rejected together with --body: letting one win would hide that the other was ignored.
    // The CLI does not stop it, so this goes straight to the API.
    const excl = await fetch(`${url}/api/cards/E2E/${encodeURIComponent(cardId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' },
      body: JSON.stringify({ description: 'new whole body', appendBody: 'x' }),
    });
    eq(excl.status, 400, 'e2e-append: --body with --append-body is rejected');
    const exclBody = await excl.json();
    truthy(/not both/.test(exclBody.error || ''), 'e2e-append: ...with an error that names the conflict');
    // CONTROL: nothing was written by the rejected call.
    eq(await body(), 'added first<br><br>original body<br><br>added last',
      'e2e-append: a rejected --body plus --append-body leaves the body untouched');

    // appendBody: null with a description is no conflict: null means "leave the field alone",
    // as it does for description. A generated batch may set every field explicitly, with null
    // for the unused ones.
    const nullOk = await fetch(`${url}/api/cards/E2E/${encodeURIComponent(cardId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' },
      body: JSON.stringify({ description: 'replaced by the null check', appendBody: null, prependBody: null }),
    });
    eq(nullOk.status, 200, 'e2e-append: appendBody:null with a description is no conflict (null = leave the field alone)');
    eq(await body(), 'replaced by the null check',
      'e2e-append: the description was applied as usual, the null fields were ignored');

    // An empty string is a loud 400, not a write that is acknowledged and does nothing.
    const emptyAppend = await run(url, ['edit', cardId, '--append-body', '']);
    eq(emptyAppend.code, 1, 'e2e-append: --append-body "" is rejected, not a silent no-op');
    truthy(/needs text to add/.test(emptyAppend.err), 'e2e-append: ...with an error that says why');
    eq(await body(), 'replaced by the null check',
      'e2e-append: a rejected empty --append-body leaves the body untouched');

    // Only spaces, or only "<br>", counts as empty too.
    const wsAppend = await run(url, ['edit', cardId, '--append-body', '   ']);
    eq(wsAppend.code, 1, 'e2e-append: --append-body with only spaces is rejected, not a silent no-op');
    truthy(/needs text to add/.test(wsAppend.err), 'e2e-append: ...with the same error as an empty string');
    eq(await body(), 'replaced by the null check',
      'e2e-append: a rejected --append-body of only spaces leaves the body untouched');

    // The wrong type (a number) is rejected instead of silently deleting the body.
    const badType = await fetch(`${url}/api/cards/E2E/${encodeURIComponent(cardId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' },
      body: JSON.stringify({ appendBody: 42 }),
    });
    eq(badType.status, 400, 'e2e-append: appendBody of the wrong type (a number) is rejected');

    // The same HTML check as --body: a disallowed tag in the added text stops the whole write.
    const badHtml = await run(url, ['edit', cardId, '--append-body', '<table>x</table>']);
    eq(badHtml.code, 1, 'e2e-append: disallowed HTML in --append-body is rejected (the same check as --body)');
    eq(await body(), 'replaced by the null check',
      'e2e-append: a rejected append leaves the body untouched (nothing was written)');

    // `wahss apply` supports the same fields on edit and move operations.
    const ops = JSON.stringify({ ops: [{ op: 'edit', id: cardId3, appendBody: 'via apply' }] });
    const ap = await run(url, ['apply', '-'], ops);
    eq(ap.code, 0, 'e2e-append: appendBody in an apply operation exits 0');
    eq(JSON.parse((await run(url, ['show', cardId3, '--json'])).out).body, 'only the text<br><br>via apply',
      'e2e-append: appendBody in a batch goes the same way as the CLI flag');

    // prependBody gets its own test: apply.ts picks up the two fields separately, so one can
    // break while the other works.
    const ops2 = JSON.stringify({ ops: [{ op: 'edit', id: cardId3, prependBody: 'prefix via apply' }] });
    const ap2 = await run(url, ['apply', '-'], ops2);
    eq(ap2.code, 0, 'e2e-append: prependBody in an apply operation exits 0');
    eq(JSON.parse((await run(url, ['show', cardId3, '--json'])).out).body, 'prefix via apply<br><br>only the text<br><br>via apply',
      'e2e-append: prependBody in a batch goes the same way as the CLI flag');

    // A bare list without the `ops` wrapper is a documented alias. A dry run, so the rest of
    // the suite sees the same state.
    const apList = await run(url, ['apply', '-', '--check'], JSON.stringify([{ op: 'edit', id: cardId3, appendBody: 'list' }]));
    eq(apList.code, 0, 'e2e-apply-list: a JSON list without { ops } is accepted by apply --check');
    const apListEmpty = await run(url, ['apply', '-', '--check'], '[]');
    eq(apListEmpty.code, 1, 'e2e-apply-list: an empty list is rejected');
    const help = await run(url, ['--help']);
    truthy(/or just the list/.test(help.out + help.err), 'e2e-apply-list: --help documents the list form');
  }

  // A heading that gets a body or a field stops being a heading at the next parse, so PATCH
  // rejects it. The checks look at `isHeader` after a new parse: the field is written on a new
  // line, so comparing the heading line alone would miss the damage.
  {
    // Body text on a heading is rejected.
    const bodyOnHeader = await run(url, ['edit', 'h:ideas', '--body', 'this must not be written']);
    eq(bodyOnHeader.code, 1, 'e2e-header-guard: --body on a heading is rejected');
    truthy(/a text/.test(bodyOnHeader.err), 'e2e-header-guard: ...with an error that mentions body text');

    // --append-body on a heading gets its own test.
    const appendOnHeader = await run(url, ['edit', 'h:ideas', '--append-body', 'addition']);
    eq(appendOnHeader.code, 1, 'e2e-header-guard: --append-body on a heading is rejected');
    truthy(/a text/.test(appendOnHeader.err), 'e2e-header-guard: ...the same error as --body');

    // A field on a heading is rejected, and the error names the field.
    const typeOnHeader = await run(url, ['edit', 'h:ideas', '--type', 'bug']);
    eq(typeOnHeader.code, 1, 'e2e-header-guard: --type on a heading is rejected');
    truthy(/Typ/.test(typeOnHeader.err), 'e2e-header-guard: ...with the field\'s name in the error');

    // The same through `wahss apply`.
    const opsHeader = JSON.stringify({ ops: [{ op: 'edit', id: 'h:ideas', value: 'hög' }] });
    const apHeader = await run(url, ['apply', '-'], opsHeader);
    eq(apHeader.code, 1, 'e2e-header-guard: a value on a heading is rejected through apply too');

    // CONTROL after all the rejected attempts: still a heading, judged by a new parse.
    const after = JSON.parse((await run(url, ['show', 'h:ideas', '--json'])).out);
    eq(after.isHeader, true, 'e2e-header-guard: the heading is still isHeader after every rejected attempt');
    eq(after.body, '', 'e2e-header-guard: no body text got in through the rejected calls');

    // Renaming is the one text edit a heading allows. The title is changed back right away,
    // since later blocks find this heading by title.
    const renameHeader = await run(url, ['edit', 'h:ideas', '--title', '💡 Ideas (renamed)']);
    eq(renameHeader.code, 0, 'e2e-header-guard: --title on a heading is still allowed (rename)');
    const afterRename = JSON.parse((await run(url, ['show', 'h:ideas', '--json'])).out);
    eq(afterRename.isHeader, true, 'e2e-header-guard: ...and the heading is still isHeader after the rename');
    eq(afterRename.title, '💡 Ideas (renamed)', 'e2e-header-guard: ...with the new title');

    const renameBack = await run(url, ['edit', 'h:ideas', '--title', '💡 Ideas']);
    eq(renameBack.code, 0, 'e2e-header-guard: CONTROL renaming back to the original title exits 0 (the stored id survives the rename)');
    const afterRenameBack = JSON.parse((await run(url, ['show', 'h:ideas', '--json'])).out);
    eq(afterRenameBack.isHeader, true, 'e2e-header-guard: ...still isHeader after renaming back');
    eq(afterRenameBack.title, '💡 Ideas', 'e2e-header-guard: ...and the title is the original again, so later blocks are not affected');
  }

  // Every CLI write command with its fields, against a real server. The guard fails closed: a
  // field missing from WRITE_FIELDS gives 400 and takes out the whole command. unit-test.ts
  // pins the list; this shows that each field works all the way.
  {
    const sweep = [
      [['add', 'Sweep all fields', '--column', 'backlog', '--body', 'body', '--type', 'bug',
        '--value', 'hög', '--size', 'L', '--planerad', planDate(30), '--tilldelad', 'code'],
        'add with title+description+column+type+value+size+planned+assigned'],
      [['add', 'Sweep section', '--section', 'Decided'], 'add with section'],
      [['add', 'Sweep position', '--column', 'backlog', '--position', '2'], 'add with position'],
      [() => ['edit', id('sweep-all-fields'), '--body', 'new body', '--type', 'task',
        '--värde', 'låg', '--storlek', 'S', '--planerad', planDate(31), '--tilldelad', 'human'],
        'edit with description+type+value+size+planned+assigned'],
      [() => ['edit', id('sweep-all-fields'), '--append-body', 'sweep-addition'], 'edit with appendBody'],
      [() => ['edit', id('sweep-all-fields'), '--prepend-body', 'sweep-prefix'], 'edit with prependBody'],
      [() => ['edit', id('sweep-all-fields'), '--column', 'doing'], 'edit with column'],
      [() => ['edit', id('sweep-all-fields'), '--title', 'Sweep renamed'], 'edit with title'],
      [() => ['move', id('sweep-renamed'), 'backlog', '--position', 'last'], 'move with column+position'],
      [() => ['move', id('sweep-renamed'), 'backlog', '--section', 'Decided'], 'move with section'],
      [['header', 'add', 'Sweep-heading', '--column', 'review'], 'header add with column+title'],
      [['header', 'add', 'Sweep-heading 2', '--column', 'review', '--position', '1'], 'header add with position'],
      [['column', 'add', 'waiting'], 'column add with columnId'],
      [() => ['archive', id('sweep-position')], 'archive'],
      [() => ['delete', id('sweep-section')], 'delete'],
    ];
    // Rows with `id(...)` are functions: the id is looked up on disk when the row runs, after
    // the rows above have created the card.
    for (const [args, label] of sweep) {
      const r = await run(url, typeof args === 'function' ? args() : args);
      eq(r.code, 0, `flags: ${label}`);
      if (r.code !== 0) console.log(`         stderr: ${r.err.trim()}`);
    }
  }

  // Unknown body fields are rejected for CLI calls. Express ignores them, so a new CLI on an
  // old server would quietly write the wrong thing. This is the server's half of the
  // protection.
  {
    // Its own card: the block makes a write that succeeds as a counter-check, and that would
    // move a card a later block relies on.
    await run(url, ['add', 'Skew test', '--column', 'doing']);
    const patch = (body, client) => fetch(`${url}/api/cards/E2E/${encodeURIComponent(id('skew-test'))}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(client ? { 'X-Wahss-Client': client } : {}) },
      body: JSON.stringify(body),
    });

    const bad = await patch({ column: 'backlog', futureFlag: 'x' }, 'cli');
    eq(bad.status, 400, 'skew: an unknown field from the CLI gives 400');
    const badBody = await bad.json();
    truthy(/futureFlag/.test(badBody.error || ''), 'skew: the error names the unknown field');
    // The test server is not the launchd job; unit-test.ts covers the command shown for that.
    truthy(/restart it with wahss start/i.test(badBody.error || '') && !/launchctl/.test(badBody.error || ''), 'skew: the error says how to fix it');
    eq(JSON.stringify(badBody.unknownFields), '["futureFlag"]', 'skew: the fields are returned in structured form');

    // The web interface is exempt on purpose: a browser may hold an older cached bundle
    // against a newer server, and rejecting a field that has since been removed would break a
    // working tab. Require exactly 200: "not 400" would also pass for a 403.
    const uiOk = await patch({ column: 'backlog', futureFlag: 'x' }, null);
    eq(uiOk.status, 200, 'skew: the same unknown field from the web interface goes through (200)');

    // Counter-check: a known field from the CLI goes through, or the guard might just reject
    // every CLI call.
    const good = await patch({ column: 'backlog', section: 'Decided' }, 'cli');
    eq(good.status, 200, 'skew: a known field from the CLI goes through');
  }

  // The server announces its write fields, so the CLI can fail before sending.
  {
    const res = await fetch(`${url}/api/projects`);
    const body = await res.json();
    truthy(body.writeFields && typeof body.writeFields === 'object', 'skew: /api/projects announces writeFields');
    truthy((body.writeFields['cards.patch'] || []).includes('section'),
      'skew: the announced fields reflect real support (section is there)');
    // Looking for an invented name could never fail. Require instead that the server announces
    // exactly what it validates against, so a second list cannot appear.
    const { WRITE_FIELDS } = await import('./write-fields.ts');
    eq(body.writeFields, WRITE_FIELDS,
      'skew: the announcement is exactly the list the server validates against (no second list)');
  }

  // `edit --section`.
  {
    // Without --column, the section is looked up in the card's own column. A card in Doing
    // that points at a Backlog heading must fail, not end up somewhere unexpected.
    const error = await run(url, ['edit', id('first-in'), '--section', 'Decided']);
    eq(error.code, 1, 'e2e: edit --section with a heading in another column is rejected');
    truthy(/has no headings/.test(error.err), 'e2e: ...with an error specific to the column');

    // With --column it is a column move and a section placement in one call.
    await run(url, ['add', 'Edit-section-card', '--column', 'doing']);
    const r = await run(url, ['edit', id('edit-section-card'), '--column', 'backlog', '--section', 'Decided']);
    eq(r.code, 0, 'e2e: edit --column + --section exits 0');
    truthy(at('### Decided') < at('### Edit-section-card') && at('### Edit-section-card') < at('### 💡 Ideas'),
      'e2e: edit --section places the card in the section');
  }

  // Disallowed HTML gives 400 instead of being stripped. Stripping loses content without a
  // trace: table cells run together into one meaningless number, and nothing can see it
  // afterwards.
  {
    // add --body with <table>: exit 1, the error names the tag, nothing written.
    const before = plan();
    const r = await run(url, ['add', 'Table card',
      '--body', '<table><tr><td>Espresso</td><td>1 234</td></tr></table>']);
    eq(r.code, 1, 'e2e: add --body with <table> exits 1');
    truthy(/<table>/.test(r.err), 'e2e: the error names the disallowed tag');
    truthy(/backticks/.test(r.err), 'e2e: the error points to backticks as the way out');
    eq(plan(), before, 'e2e: PLAN.md is byte-identical after rejected HTML');

    // edit --body has the same check: protection on one write path only is no protection.
    await run(url, ['add', 'Editoffer']);
    const beforeEdit = plan();
    const e = await run(url, ['edit', id('editoffer'), '--body', 'x <h1>heading</h1> y']);
    eq(e.code, 1, 'e2e: edit --body with <h1> exits 1');
    truthy(/<h1>/.test(e.err), 'e2e: the edit error names the tag');
    eq(plan(), beforeEdit, 'e2e: PLAN.md untouched after a rejected edit');

    // A tag in backticks passes and is kept escaped on disk, so documentation survives.
    const s = await run(url, ['add', 'Span card', '--body', 'see `<table>` in doc']);
    eq(s.code, 0, 'e2e: a tag in backticks exits 0');
    truthy(plan().includes('see `&lt;table>` in doc'), 'e2e: the span\'s content is kept escaped on disk');

    // A loose "<" without ">" still passes: it is escaped without loss, and the check must not
    // be stricter than the damage.
    const l = await run(url, ['add', 'Foam card', '--body', 'cups<cups_per_day']);
    eq(l.code, 0, 'e2e: a loose <word exits 0');
    truthy(plan().includes('cups&lt;cups_per_day'), 'e2e: a loose < is escaped on disk');

    // Legacy presentational tags: Cmd+B/I/S in the panel sends <b>/<i>/<strike> through PATCH.
    // Check the line on disk for the allowed form; not getting 400 is only half of it.
    await run(url, ['add', 'Bold card']);
    const b = await run(url, ['edit', id('bold-card'),
      '--body', 'make <b>this</b> and <i>this</i> and <strike>not this</strike>']);
    eq(b.code, 0, 'e2e: edit --body with <b>/<i>/<strike> exits 0');
    truthy(plan().includes('make <strong>this</strong> and <em>this</em> and <s>not this</s>'),
      'e2e: legacy tags are normalised to the allowed form on disk');
    truthy(!/<b>|<i>|<strike>/.test(plan()),
      'e2e: no legacy tag reached the disk');

    // Creating a card behaves the same way.
    const bc = await run(url, ['add', 'Bold in a new card', '--body', 'new <b>bold</b> line']);
    eq(bc.code, 0, 'e2e: add --body with <b> exits 0');
    truthy(plan().includes('new <strong>bold</strong> line'),
      'e2e: a legacy tag is normalised when creating too');

    // A </code without an immediate ">" would silently swallow text up to an unrelated ">"
    // further on, since "code" itself is allowed.
    const beforeMalformed = plan();
    const m = await run(url, ['add', 'Malformed card',
      '--body', 'text before</code text that would have been swallowed > text after']);
    eq(m.code, 1, 'e2e: add --body with a malformed </code exits 1');
    truthy(/is broken/.test(m.err) && !/not allowed/.test(m.err), 'e2e: the error calls the tag broken, not disallowed (code is allowed)');
    eq(plan(), beforeMalformed, 'e2e: PLAN.md is byte-identical after a rejected malformed tag');

    // The same check on PATCH.
    await run(url, ['add', 'Editoffer malformed']);
    const beforeEditMalformed = plan();
    const em = await run(url, ['edit', id('editoffer-malformed'),
      '--body', 'x</strong swallowed text > y']);
    eq(em.code, 1, 'e2e: edit --body with a malformed </strong exits 1');
    eq(plan(), beforeEditMalformed, 'e2e: PLAN.md untouched after a rejected malformed edit');

    // Control: a plain closing tag that swallows nothing still goes through.
    const ok = await run(url, ['add', 'Clean code-tag', '--body', 'see <code>x</code> here']);
    eq(ok.code, 0, 'e2e: a plain </code> (nothing swallowed) exits 0');
    truthy(plan().includes('see <code>x</code> here'), 'e2e: a plain </code> is kept untouched on disk');
  }

  // Titles are plain text: tags are rejected on all three ways to write a title (add, edit
  // --title, header add). A tag in backticks is documentation and passes.
  {
    const before = plan();
    const a = await run(url, ['add', 'Fix <table> the bug']);
    eq(a.code, 1, 'e2e: add with a tag in the title exits 1');
    truthy(/<table>/.test(a.err) && /backticks/.test(a.err),
      'e2e: the title error names the tag and points to backticks');
    eq(plan(), before, 'e2e: PLAN.md untouched after a rejected title');

    await run(url, ['add', 'Rename card']);
    const e = await run(url, ['edit', id('rename-card'), '--title', 'now with <br> tag']);
    eq(e.code, 1, 'e2e: edit --title with a tag exits 1 (an allowed tag too)');

    const h = await run(url, ['header', 'add', '<h1>Heading', '--column', 'backlog']);
    eq(h.code, 1, 'e2e: header add with a tag exits 1');

    const doc = await run(url, ['add', 'strips `<table>` silently']);
    eq(doc.code, 0, 'e2e: a tag in backticks in the title exits 0');
    truthy(plan().includes('### strips `<table>` silently'),
      'e2e: the documentation title is written word for word');
  }

  // `--` ends the flags. Without it, a title that starts with a dash is read as a flag. Three
  // things matter: `--` works, the form without it fails with advice instead of a usage dump,
  // and the title check covers what the form check cannot see.
  {
    const before = plan();

    // The title after `--` reaches the disk word for word. `--project` must come before the
    // marker: everything after it is positional. Two dashes, not three: the server rejects
    // `---` in a heading.
    const ok = await runNoProject(url,
      ['header', 'add', '--column', 'backlog', '--project', 'E2E', '--', '--Section heading with dashes']);
    eq(ok.code, 0, 'e2e: header add with the title after -- exits 0');
    truthy(plan().includes('### --Section heading with dashes'),
      'e2e: the dash title is written to PLAN.md word for word');

    // `--- ` is how the list output shows a heading, not part of its title. The server rejects
    // it both when creating and when renaming, and the error gives the title without the
    // prefix. The error echoes the input, so the assertion requires both the fixed advice and
    // the stripped title.
    const fore1b = plan();
    const prefix = await runNoProject(url,
      ['header', 'add', '--column', 'backlog', '--project', 'E2E', '--', '--- Prefix heading']);
    truthy(prefix.code !== 0, 'e2e: header add with "--- " in the title is rejected (exit ≠ 0)');
    truthy(/wahss list/.test(prefix.err) && /Write "Prefix heading"/.test(prefix.err),
      'e2e: the error explains the marker and gives the title without the prefix');
    eq(plan(), fore1b, 'e2e: PLAN.md untouched when the prefixed heading was rejected');
    // Without a space after the dashes: the guard is about '---', not only '--- '.
    const taken = await runNoProject(url,
      ['header', 'add', '--column', 'backlog', '--project', 'E2E', '--', '---Tight heading']);
    truthy(taken.code !== 0, 'e2e: header add with "---" and no space is rejected (exit ≠ 0)');
    eq(plan(), fore1b, 'e2e: PLAN.md untouched when a prefixed heading without a space was rejected');

    const headingId = hid('section-heading-with-dashes');
    const renameRes = await run(url, ['edit', headingId, '--title=--- Renamed']);
    truthy(renameRes.code !== 0, 'e2e: renaming a heading to "--- …" is rejected (exit ≠ 0)');
    truthy(/Write "Renamed"/.test(renameRes.err),
      'e2e: the rename error gives the title without the prefix (covers PATCH, not only POST)');
    eq(plan(), fore1b, 'e2e: PLAN.md untouched when the heading rename was rejected');

    // Without `--` the command fails with advice. The message must name the marker: an exit
    // code check alone would also pass for a usage dump.
    const after = plan();
    const without = await run(url, ['header', 'add', '--- Other heading', '--column', 'backlog']);
    eq(without.code, 1, 'e2e: header add with a dash title and no -- exits 1');
    truthy(/after --/.test(without.err),
      'e2e: the error points to -- instead of dumping usage');
    truthy(/- Other heading/.test(without.err),
      'e2e: the error names the misread argument');
    eq(plan(), after, 'e2e: PLAN.md untouched when the dash title was rejected');

    // The form check is half on purpose: `--Rubrik`, without a space, is a well-formed key and
    // slips past it. The title check catches that half.
    const withoutSpace = await run(url, ['header', 'add', '--Rubrik', '--column', 'backlog']);
    eq(withoutSpace.code, 1, 'e2e: header add with --Rubrik exits 1');
    truthy(/after --/.test(withoutSpace.err),
      'e2e: the title check gives the same advice when the form check does not match');

    // The form check's space branch on its own. `--- Other heading` matches the dash branch
    // first; `--Two word` has a space but no leading dash, so only this branch can catch it.
    const space = await run(url, ['header', 'add', '--Two word', '--column', 'backlog']);
    eq(space.code, 1, 'e2e: a key with a space but no leading dash is rejected');
    truthy(/Two word/.test(space.err),
      'e2e: the space branch names the argument (covers that branch alone)');

    // `--` with nothing after it: the only way to that branch of the title check's message.
    const emptyMarker = await runNoProject(url, ['header', 'add', '--column', 'backlog', '--project', 'E2E', '--']);
    eq(emptyMarker.code, 1, 'e2e: -- with no title after it exits 1');
    truthy(/nothing after --/.test(emptyMarker.err),
      'e2e: the error says the marker was given but the title is missing');
    truthy(!/starts with a hyphen/.test(emptyMarker.err),
      'e2e: ...and does not repeat the advice to use -- when that was already done');

    // The same for ordinary cards, not only headings.
    const card = await runNoProject(url,
      ['add', '--column', 'backlog', '--project', 'E2E', '--', '--- Card with dashes']);
    eq(card.code, 0, 'e2e: add with the title after -- exits 0');
    truthy(plan().includes('### --- Card with dashes'),
      'e2e: the dash title of an ordinary card is written word for word');

    // The prefix guard is for headings only. A card may still be renamed to a title that
    // starts with `---`.
    const cardId = card.out.split('\t')[0].trim();
    const cardRename = await run(url, ['edit', cardId, '--title=--- Card renamed']);
    eq(cardRename.code, 0, 'e2e: renaming an ordinary card to "--- …" exits 0');
    truthy(plan().includes('### --- Card renamed'),
      'e2e: the card\'s dash title is written word for word after the rename');

    // `--` must not swallow the argument after it as the value of a flag with an empty name.
    // That only happens when the next argument does not start with a dash, hence an ordinary
    // title.
    const plain = await runNoProject(url,
      ['add', '--column', 'backlog', '--project', 'E2E', '--', 'Ordinary title after the marker']);
    eq(plain.code, 0, 'e2e: -- followed by a title without a dash exits 0');
    truthy(plan().includes('### Ordinary title after the marker'),
      'e2e: -- does not swallow the argument after it');

    // Compared with the next column heading, not by splitting on Backlog: that is the
    // fixture's first column, so the split would hold the rest of the file and pass for a card
    // in Done.
    truthy(at('### Ordinary title after the marker') < at('\n## Doing\n'),
      'e2e: ...and --column before the marker still applies (the card is in backlog)');

    truthy(plan() !== before, 'e2e: the block really wrote something (counter-check against a silent no-op)');
  }

  // `wahss apply`, an atomic batch: all or nothing in one write. A failing operation leaves
  // the file byte-identical, a locked card gives 423, and the auto-archive sweep protects
  // every card in the batch.
  {
    const applyFile = resolve(dir, 'batch.json');
    const writeOps = ops => writeFileSync(applyFile, JSON.stringify({ ops }), 'utf8');

    // A mixed batch that succeeds: add with a ref, edit through $ref, rename (the id stays),
    // another edit through the same $ref after the rename, a move and an archiving.
    writeOps([
      { op: 'add', ref: 'b1', title: 'Batch card one', type: 'bug', body: 'first' },
      { op: 'edit', id: '$b1', size: 'S' },
      { op: 'add', ref: 'b2', title: 'Batch card two' },
      { op: 'edit', id: '$b1', title: 'Batch card one renamed' },
      { op: 'edit', id: '$b1', value: 'hög' },
      { op: 'move', id: '$b2', column: 'doing' },
      { op: 'archive', id: '$b2' },
    ]);
    const a = await run(url, ['apply', applyFile]);
    eq(a.code, 0, 'e2e-apply: a mixed batch exits 0');
    eq(a.out.trim().split('\n').length, 7, 'e2e-apply: one stdout line per operation');
    const p = plan();
    truthy(p.includes('### Batch card one renamed'), 'e2e-apply: the rename was applied');
    truthy(!p.includes('### Batch card one\n'), 'e2e-apply: the old title is gone');
    const b1Block = p.slice(p.indexOf('### Batch card one renamed'));
    truthy(b1Block.includes('- **Size:** S') && b1Block.includes('- **Value:** high'),
      'e2e-apply: edits through $ref before and after the rename were applied');
    truthy(!p.includes('Batch card two'), 'e2e-apply: the archived card is gone from the plan');
    const archiveMd = readFileSync(resolve(projDir, 'PLAN-ARCHIVE.md'), 'utf8');
    truthy(archiveMd.includes('Batch card two (archived from '),
      'e2e-apply: the archived card is in PLAN-ARCHIVE.md, marked with its source column');

    // GET /api/archive returns the file byte for byte as text/markdown: clients read it as
    // text, not JSON.
    {
      const r = await fetch(`${url}/api/archive/E2E`);
      eq([r.status, (r.headers.get('content-type') || '').split(';')[0]], [200, 'text/markdown'], 'archive-get: 200 and text/markdown');
      eq(await r.text(), readFileSync(resolve(projDir, 'PLAN-ARCHIVE.md'), 'utf8'), 'archive-get: the body is the file byte for byte');
      const unknown = await fetch(`${url}/api/archive/Nosuch`);
      eq(unknown.status, 404, 'archive-get: an unknown project gives 404');
    }

    // A header operation: the batch creates a heading, puts a card under it with `section`,
    // and moves the heading with its cards through $ref, all in one write. --check first: same
    // outcome, but no id. The heading goes last in the column: a section runs to the next
    // heading, so at the top it would have taken in the column's loose cards.
    {
      const ops = [
        { op: 'header', ref: 'h', title: 'Batch section', column: 'backlog', position: 'last' },
        { op: 'add', ref: 'k', title: 'Card in the batch section', column: 'backlog', section: 'Batch section' },
        { op: 'move', id: '$h', column: 'review', withCards: true },
      ];
      const beforeCheck = plan();
      writeOps(ops);
      const dry = await run(url, ['apply', applyFile, '--check']);
      eq(dry.code, 0, 'e2e-apply-header: --check exits 0');
      eq(dry.out.split('\n')[0], '0\theader\t$h\tBatch section', 'e2e-apply-header: --check shows $ref, no id is created');
      eq(plan(), beforeCheck, 'e2e-apply-header: --check wrote nothing');
      const real = await run(url, ['apply', applyFile]);
      eq(real.code, 0, 'e2e-apply-header: the batch exits 0');
      const [hLine] = real.out.trim().split('\n');
      const hId = hLine.split('\t')[2];
      truthy(/^[0-9a-f-]{36}$/.test(hId), `e2e-apply-header: the heading gets a UUID (${hLine})`);
      const after = plan();
      truthy(after.includes(`### Batch section\n- **Id:** ${hId}\n\n### Card in the batch section`), 'e2e-apply-header: the card is right under the heading');
      const rev = (await fetch(`${url}/api/board/E2E`).then(r => r.json())).columns.find(c => c.id === 'review').cards;
      const hIdx = rev.findIndex(k => k.id === hId);
      eq([hIdx >= 0 && rev[hIdx].isHeader, rev[hIdx + 1]?.title], [true, 'Card in the batch section'],
        'e2e-apply-header: the heading (read as a heading) and the card under it moved to Review with withCards');
    }

    // A failing operation halfway: nothing is written, and the first operation's add is gone
    // too.
    const before = plan();
    writeOps([
      { op: 'add', title: 'Must never be written' },
      { op: 'edit', id: 'no-such-somewhere', size: 'S' },
    ]);
    const b = await run(url, ['apply', applyFile]);
    eq(b.code, 1, 'e2e-apply: a failing operation exits 1');
    truthy(/op 1/.test(b.err), 'e2e-apply: the error points out the index of the operation');
    eq(plan(), before, 'e2e-apply: PLAN.md byte-identical after an aborted batch');

    // An unknown id is caught by the check up front, so this case has to fail inside the core:
    // a valid card, an invalid target column. No intermediate state may reach the disk even
    // though the first operation was already applied in memory.
    await run(url, ['add', 'Foldoffer']);
    const beforeFold = plan();
    writeOps([
      { op: 'add', title: 'Must never be written 2' },
      { op: 'move', id: id('foldoffer'), column: 'nosuchcolumn' },
    ]);
    const b2 = await run(url, ['apply', applyFile]);
    eq(b2.code, 1, 'e2e-apply: a core error halfway through the batch exits 1');
    truthy(/op 1/.test(b2.err), 'e2e-apply: the error from the core points out the index of the operation');
    eq(plan(), beforeFold, 'e2e-apply: PLAN.md byte-identical, operation 0 never reached the disk');

    // An unknown field in an operation: 400 with index and field name, nothing written.
    const beforeField = plan();
    writeOps([{ op: 'edit', id: 'x', secretfield: 1 }]);
    const c = await run(url, ['apply', applyFile]);
    eq(c.code, 1, 'e2e-apply: an unknown field in an operation exits 1');
    truthy(/secretfield/.test(c.err) && /op 0/.test(c.err), 'e2e-apply: the error names the field and the index of the operation');
    eq(plan(), beforeField, 'e2e-apply: PLAN.md untouched after a field error');

    // A locked card stops the whole batch with 423 (exit 4) and nothing is written. Atomic
    // means no "skip and carry on".
    await run(url, ['add', 'Lock victim']);
    const beforeLock = plan();
    const lockRes = await fetch(`${url}/api/lock`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'E2E', cardId: id('lock-victim'), locker: 'test-panel', reason: 'e2e' }),
    });
    const lockData = await lockRes.json();
    const lockId = lockData?.lock?.lockId;
    truthy(lockRes.ok && lockId, 'e2e-apply: test lock taken');
    writeOps([
      { op: 'add', title: 'Before the lock' },
      { op: 'edit', id: id('lock-victim'), size: 'M' },
    ]);
    const d = await run(url, ['apply', applyFile]);
    eq(d.code, 4, 'e2e-apply: a locked card gives exit 4 for the whole batch');
    truthy(new RegExp(id('lock-victim')).test(d.err), 'e2e-apply: the error names the locked card');
    eq(plan(), beforeLock, 'e2e-apply: PLAN.md untouched, the add in operation 0 was not applied');
    await fetch(`${url}/api/lock/${encodeURIComponent(lockId)}`, { method: 'DELETE' });

    // The auto-archive sweep protects every card in the batch: twelve adds straight into Done
    // trim what was there before, never the batch's own cards.
    const preIds = [...plan().matchAll(/^### .+$/gm)].length; // only a sanity check
    truthy(preIds > 0, 'e2e-apply: fixture-sanity');
    // Count terminal events before the batch: apply.ts has its own sweep and its own auto:true
    // logging. "At least one auto:true" would not do, since an earlier block already left one
    // through the other path, so measure the difference over this batch.
    //
    // The surplus in Done is seeded, since earlier blocks may have used up what was there.
    // Each `wahss add` trims Done, so fifteen filler cards go into Backlog and are moved to
    // Done in one PUT /api/board with `skipAutoArchive: true`, the same switch the board uses
    // when dragging under a filter.
    writeOps(Array.from({ length: 15 }, (_, i) => ({ op: 'add', title: `Sweep trim ${i}` })));
    const seedRes = await run(url, ['apply', applyFile]);
    eq(seedRes.code, 0, 'e2e-apply: seeding fifteen filler cards exits 0');
    {
      const boardNow = await (await fetch(`${url}/api/board/E2E`)).json();
      const backlogCol = boardNow.columns.find(c => c.id === 'backlog');
      const sweepTrimIds = backlogCol.cards.filter(c => c.title?.startsWith('Sweep trim ')).map(c => ({ id: c.id }));
      truthy(sweepTrimIds.length === 15, 'e2e-apply: CONTROL all fifteen filler cards found in backlog');
      const newColumns = boardNow.columns.map(c => {
        if (c.id === 'done') return { id: 'done', cards: [...c.cards.map(x => ({ id: x.id })), ...sweepTrimIds] };
        if (c.id === 'backlog') return { id: 'backlog', cards: c.cards.filter(x => !x.title?.startsWith('Sweep trim ')).map(x => ({ id: x.id })) };
        return { id: c.id, cards: c.cards.map(x => ({ id: x.id })) };
      });
      const putRes = await fetch(`${url}/api/board/E2E`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mtime: boardNow.mtime, columns: newColumns, skipAutoArchive: true }),
      });
      truthy(putRes.ok, 'e2e-apply: CONTROL seeding the surplus in Done (skipAutoArchive) succeeded');
    }
    const autoBefore = JSON.parse((await run(url, ['history', '--json'])).out).events
      .filter(ev => ev.auto === true).length;
    writeOps(Array.from({ length: 12 }, (_, i) =>
      ({ op: 'add', ref: `d${i}`, title: `Batchdone ${i}`, column: 'done' })));
    const e = await run(url, ['apply', applyFile]);
    eq(e.code, 0, 'e2e-apply: twelve adds to done exit 0');
    const pe = plan();
    let allPresent = true;
    for (let i = 0; i < 12; i++) if (!pe.includes(`### Batchdone ${i}`)) allPresent = false;
    truthy(allPresent, 'e2e-apply: every done card in the batch protected from the sweep');
    truthy(!/auto-archived "Batchdone/.test(e.err),
      'e2e-apply: no card from the batch in the auto-archive report');
    {
      const histE = await run(url, ['history', '--json']);
      eq(histE.code, 0, 'e2e-apply: wahss history exits 0 after the batch\'s sweep');
      const eventsE = JSON.parse(histE.out).events;
      const autoAfter = eventsE.filter(ev => ev.auto === true);
      truthy(autoAfter.length > autoBefore,
        'e2e-apply: the sweep in apply.ts logs new auto:true events (difference over the batch)');
      truthy(autoAfter.some(ev => ev.title.startsWith('Sweep trim ')),
        'e2e-apply: the new auto events are the seeded filler cards, not the batch\'s own');
      truthy(!autoAfter.some(ev => ev.title.startsWith('Batchdone')),
        'e2e-apply: no protected card from the batch shows up as auto-archived');
    }

    // Placement in an ops file. Each domain has its own field, since a 0-based number under
    // the same name as the flag's 1-based `--position N` was placed one step off without
    // anyone noticing:
    //
    //   "position": "first" | "last"
    //   "index": N, 1-based, 1 = top
    //
    // This block checks that the right form lands on the right line. That every other form is
    // rejected is tested against `validateOps` in unit-test.ts.
    {
      await run(url, ['add', 'Position card A', '--column', 'review']);
      await run(url, ['add', 'Position card B', '--column', 'review']);

      // Placement is measured as the line number in Review, not as the order between the two
      // cards: with an off-by-one both shift the same way and their order stays the same. And
      // `at()` is an indexOf, so a card that disappeared would make a `<` true for the wrong
      // reason.
      const reviewLines = () => {
        const p = plan();
        const start = p.indexOf('\n## Review\n');
        const next = p.indexOf('\n## ', start + 1);
        const block = p.slice(start, next === -1 ? undefined : next);
        return [...block.matchAll(/^### (.+)$/gm)].map(m => m[1]);
      };
      truthy(reviewLines().includes('Position card A') && reviewLines().includes('Position card B'),
        'e2e-apply: CONTROL of the fixture, both position cards are in Review');

      writeOps([{ op: 'move', id: id('position-card-b'), column: 'review', position: 'first' }]);
      const f = await run(url, ['apply', applyFile]);
      eq(f.code, 0, 'e2e-apply: position "first" exits 0');
      eq(reviewLines()[0], 'Position card B', 'e2e-apply: ...and the card is on the first line');

      // "last" is the same vocabulary with the opposite outcome.
      writeOps([{ op: 'move', id: id('position-card-b'), column: 'review', position: 'last' }]);
      const l = await run(url, ['apply', applyFile]);
      eq(l.code, 0, 'e2e-apply: position "last" exits 0');
      eq(reviewLines().at(-1), 'Position card B', 'e2e-apply: ...and the card is on the last line');

      // `index` is 1-based, like the flag. The line number tells it from a 0-based reading,
      // which would put the card one line further down.
      writeOps([{ op: 'move', id: id('position-card-b'), column: 'review', index: 1 }]);
      const i1 = await run(url, ['apply', applyFile]);
      eq(i1.code, 0, 'e2e-apply: index 1 exits 0');
      eq(reviewLines()[0], 'Position card B', 'e2e-apply: ...and index 1 = the first line (1-based)');

      // Two values are needed: clamping at the end of the list can hide an error at one of
      // them.
      writeOps([{ op: 'move', id: id('position-card-b'), column: 'review', index: 2 }]);
      const i2 = await run(url, ['apply', applyFile]);
      eq(i2.code, 0, 'e2e-apply: index 2 exits 0');
      eq(reviewLines()[1], 'Position card B', 'e2e-apply: ...and index 2 = the second line');
    }

    // `allowedHtmlTags` in GET /api/projects lets a client look up which tags the server
    // accepts instead of guessing. The tag probe in create-card-test.ts shows that exactly
    // `ALLOWED_HTML_TAGS` survive a write; this shows that the response is that list. Compared
    // as equal sets: a list that announces too little would pass an inclusion check.
    {
      const answer = await (await fetch(`${url}/api/projects`)).json();
      const tags = answer.allowedHtmlTags;
      truthy(Array.isArray(tags) && tags.length > 0,
        'e2e: GET /api/projects announces a non-empty allowedHtmlTags');
      const sorted = a => [...a].sort().join(',');
      eq(sorted(tags || []), sorted(ALLOWED_HTML_TAGS),
        'e2e: the announced list is exactly ALLOWED_HTML_TAGS (the tag probe in create-card-test ties the list to the write)');
    }

    // Rename and rename back in one batch. Ids do not change when a card is renamed, so every
    // operation on the same id must reach the same card through both renames.
    {
      await run(url, ['add', 'Cycle card']);
      writeOps([
        { op: 'edit', id: id('cycle-card'), title: 'Cycle card renamed' },
        { op: 'edit', id: id('cycle-card'), title: 'Cycle card' },
        { op: 'edit', id: id('cycle-card'), size: 'XS' },
        { op: 'edit', id: id('cycle-card'), value: 'låg' },
      ]);
      const cyc = await run(url, ['apply', applyFile]);
      eq(cyc.code, 0, 'e2e-apply: renaming back and forth exits 0 (the server does not freeze)');
      const pc = plan();
      const cycBlock = pc.slice(pc.indexOf('### Cycle card'), pc.indexOf('### Cycle card') + 300);
      truthy(cycBlock.includes('- **Size:** XS') && cycBlock.includes('- **Value:** low'),
        'e2e-apply: every operation on the same id reaches the same card through rename and rename back');
    }

    // $ref before its definition gives 400 without a write.
    const beforeRef = plan();
    writeOps([{ op: 'edit', id: '$later', size: 'S' }, { op: 'add', ref: 'later', title: 'x' }]);
    const f = await run(url, ['apply', applyFile]);
    eq(f.code, 1, 'e2e-apply: $ref before its definition exits 1');
    eq(plan(), beforeRef, 'e2e-apply: PLAN.md untouched after a ref error');
  }

  // ── wahss list --due, wahss projects due:N ──
  // The whole chain: the CLI writes Planned, the server parses and counts in its own local
  // time, the CLI reads the list back. Dates are relative to today, see planDate at the top.
  {
    const YESTERDAY = planDate(-1), TODAY = planDate(0), TOMORROW = planDate(1);

    await run(url, ['add', 'Overdue yesterday', '--planerad', YESTERDAY]);
    await run(url, ['add', 'Due today', '--planerad', TODAY]);
    await run(url, ['add', 'Due tomorrow', '--planerad', TOMORROW]);
    // A card without Planned: a filter that lets everything through could otherwise look
    // right.
    await run(url, ['add', 'Without planned date']);
    // An overdue card in another column: the sweep covers every column, not only Backlog.
    await run(url, ['add', 'Overdue in review', '--column', 'review', '--planerad', YESTERDAY]);

    const due = await run(url, ['list', '--due']);
    eq(due.code, 0, 'e2e-due: list --due exits 0');
    const lines = due.out.trim().split('\n').filter(Boolean);
    eq(lines.length, 3, 'e2e-due: exactly the three overdue cards are listed (today counts as overdue)');
    truthy(lines.every(r => r.split('\t').length === 4),
      'e2e-due: stdout is id<TAB>column<TAB>planned<TAB>title');
    truthy(due.out.includes(`\tbacklog\t${YESTERDAY}\tOverdue yesterday`), 'e2e-due: yesterday\'s card with column and date');
    truthy(due.out.includes(`\tbacklog\t${TODAY}\tDue today`), 'e2e-due: today\'s card is included');
    truthy(due.out.includes(`\treview\t${YESTERDAY}\tOverdue in review`), 'e2e-due: the sweep covers every column');
    truthy(!due.out.includes('Due tomorrow'), 'e2e-due: a future date is not listed');
    truthy(!due.out.includes('Without planned date'), 'e2e-due: a card without Planned is not listed');

    // --column filters the list instead of being ignored.
    const dueRev = await run(url, ['list', '--due', '--column', 'review']);
    eq(dueRev.code, 0, 'e2e-due: --due --column exits 0');
    eq(dueRev.out.trim().split('\n').filter(Boolean).length, 1, 'e2e-due: --column filters the list');
    truthy(dueRev.out.includes('Overdue in review'), 'e2e-due: the right card is left after the filter');

    const dueJson = await run(url, ['list', '--due', '--json']);
    eq(dueJson.code, 0, 'e2e-due: --due --json exits 0');
    eq(JSON.parse(dueJson.out).length, 3, 'e2e-due: --json gives the same three entries');

    // ── The --column filter ──
    // A leak here gives an empty list, which looks exactly like "nothing is overdue".
    {
      // A capitalised column must match in reads as well as in writes.
      const upperCase = await run(url, ['list', '--due', '--column', 'Review']);
      eq(upperCase.code, 0, 'e2e-due-filter: a capitalised column exits 0');
      truthy(upperCase.out.includes('Overdue in review'),
        'e2e-due-filter: --column Review (capitalised) matches the same as lower case');
      // CONTROL: otherwise the line above could pass because the filter does nothing and the
      // whole list happens to hold the card.
      eq(upperCase.out.trim().split('\n').filter(Boolean).length, 1,
        'e2e-due-filter: ...and still filters (not the whole list)');

      // A legacy alias is normalised as it is when writing. Checked by requiring `[waiting]`:
      // "no [pausat]" would always hold, since the parser never gives that id.
      const legacy = await run(url, ['list', '--column', 'PAUSAT']);
      eq(legacy.code, 0, 'e2e-due-filter: a legacy alias in capitals exits 0');
      truthy(/\[waiting\]/.test(legacy.out),
        'e2e-due-filter: PAUSAT is normalised to the waiting column (positive assertion)');

      // An unknown column gives an empty list, and here that is the honest answer.
      const unknown = await run(url, ['list', '--due', '--column', 'nosuch']);
      eq(unknown.code, 0, 'e2e-due-filter: an unknown column exits 0');
      eq(unknown.out.trim(), '', 'e2e-due-filter: an unknown column gives an empty list');

      // A flag without a value must fail, not swallow the next flag and give an empty list
      // with exit 0.
      const swallows = await run(url, ['list', '--due', '--column', '--json']);
      eq(swallows.code, 1, 'e2e-due-filter: --column without a value exits 1 (not silently empty)');
      truthy(/--column needs a value/.test(swallows.err),
        'e2e-due-filter: ...and says why');

      // The warning about Done compares with exactly 'done', so it depends on the column being
      // normalised first.
      const doneUpperCase = await run(url, ['list', '--due', '--column', 'DONE']);
      eq(doneUpperCase.code, 0, 'e2e-due-filter: --column DONE exits 0');
      truthy(/--due leaves out Done/.test(doneUpperCase.err),
        'e2e-due-filter: the warning about done fires for a capitalised spelling too');
    }

    // `wahss projects` carries the signal for every project in one call.
    const projs = await run(url, ['projects']);
    eq(projs.code, 0, 'e2e-due: projects exits 0');
    truthy(/\bdue:3\b/.test(projs.out), 'e2e-due: wahss projects prints the due count');

    // ── Done is excluded, all the way through the CLI ──
    // The `Planned:` of a finished card is history, not something overdue.
    const doneCards = await run(url, ['add', 'Overdue but finished', '--planerad', YESTERDAY]);
    const doneId = doneCards.out.split('\t')[0];

    // CONTROL: the card must show while it is in Backlog. Otherwise the assertion after the
    // move could pass because it was never created or the date did not take.
    const beforeMove = await run(url, ['list', '--due']);
    truthy(beforeMove.out.includes('Overdue but finished'),
      'e2e-due: control, the card is listed as overdue before it moves to done');
    truthy(/\bdue:4\b/.test((await run(url, ['projects'])).out),
      'e2e-due: control, the count is 4 before the move');

    await run(url, ['move', doneId, 'done']);
    const afterMove = await run(url, ['list', '--due']);
    eq(afterMove.code, 0, 'e2e-due: list --due exits 0 after the move to done');
    truthy(!afterMove.out.includes('Overdue but finished'),
      'e2e-due: the same card is not listed when it is in done');
    eq(afterMove.out.trim().split('\n').filter(Boolean).length, 3,
      'e2e-due: the list is back to three, only the done card dropped out');

    // The count in GET /api/projects and the list in GET /api/board share dueCards; check that
    // they agree instead of assuming it. `--due --column done` can never match anything, so
    // the output has to explain why it is empty.
    const dueDone = await run(url, ['list', '--due', '--column', 'done']);
    eq(dueDone.code, 0, 'e2e-due: --due --column done exits 0 (nothing wrong was done)');
    eq(dueDone.out.trim(), '', 'e2e-due: --due --column done gives an empty list');
    truthy(/leaves out Done/.test(dueDone.err),
      'e2e-due: --due --column done explains why the list is empty');
    // CONTROL: a column that is included gets no such explanation.
    const dueBacklog = await run(url, ['list', '--due', '--column', 'backlog']);
    truthy(!/leaves out Done/.test(dueBacklog.err),
      'e2e-due: control, the explanation is not printed for a column that is included');

    const projsAfter = await run(url, ['projects']);
    truthy(/\bdue:3\b/.test(projsAfter.out),
      'e2e-due: the count in projects excludes done the same way as the list');
    const jsonAfter = JSON.parse((await run(url, ['list', '--due', '--json'])).out);
    eq(jsonAfter.length, 3, 'e2e-due: --json gives the same selection after the move to done');
    truthy(jsonAfter.every(d => d.column !== 'done'),
      'e2e-due: no entry in the --json selection is in done');

    // Clean up, so later blocks do not inherit an extra card.
    await run(url, ['delete', doneId]);

    // ── Planned must be a real calendar date ──
    // Checking only the digits would let 2026-02-30 through to the disk, and then list it as
    // overdue.
    for (const impossible of ['2026-02-30', '2026-00-00', '0000-00-00', '2026-13-45', '2027-02-29']) {
      const r = await run(url, ['add', `Impossible ${impossible}`, '--planerad', impossible]);
      eq(r.code, 1, `e2e-planned: add --planerad ${impossible} is rejected with exit 1`);
      truthy(/planned date/i.test(r.err),
        `e2e-planned: the error names the problem for ${impossible}`);
    }
    // CONTROL: a real leap day must go through, or the lines above could pass because
    // --planerad stopped working.
    const surplus = await run(url, ['add', 'A leap day is accepted', '--planerad', '2028-02-29']);
    eq(surplus.code, 0, 'e2e-planned: control, the leap day 2028-02-29 is accepted');
    const surplusId = surplus.out.split('\t')[0];

    // The same check on PATCH: a guard on one way in leaves the other open.
    const patchWrong = await run(url, ['edit', surplusId, '--planerad', '2026-02-30']);
    eq(patchWrong.code, 1, 'e2e-planned: edit --planerad 2026-02-30 is rejected too');
    const patchOk = await run(url, ['edit', surplusId, '--planerad', '2024-02-29']);
    eq(patchOk.code, 0, 'e2e-planned: control, edit accepts a real leap day');
    // Clearing still works: the calendar check must not catch the empty string.
    const patchClear = await run(url, ['edit', surplusId, '--planerad', '']);
    eq(patchClear.code, 0, 'e2e-planned: --planerad "" still clears the field');

    await run(url, ['delete', surplusId]);

    // ── A card body that disappears gives a notice on stderr ──
    // An empty string clears the body, and that is right, but a long text can be lost without
    // anyone knowing to look in git. It has to show.
    {
      const longBody = 'This is a long card body. '.repeat(150);
      const created = await run(url, ['add', 'Card with long body', '--body', longBody]);
      eq(created.code, 0, 'e2e-shrink: the card with a long body was created');
      const bodyId = created.out.split('\t')[0];

      // CONTROL: an edit that leaves the body alone gives no notice.
      const fieldEdit = await run(url, ['edit', bodyId, '--storlek', 'M']);
      eq(fieldEdit.code, 0, 'e2e-shrink: control, a field edit exits 0');
      truthy(!/characters shorter/.test(fieldEdit.err),
        'e2e-shrink: control, a field edit that leaves the body alone gives no notice');

      // An edit that keeps most of the text is silent too.
      const slightlySmaller = await run(url, ['edit', bodyId, '--body', longBody.slice(0, Math.round(longBody.length * 0.8))]);
      truthy(!/characters shorter/.test(slightlySmaller.err),
        'e2e-shrink: control, an ordinary edit that removes a fifth is silent');

      // The main case: the whole body is cleared with an empty string.
      const cleared = await run(url, ['edit', bodyId, '--body', '']);
      eq(cleared.code, 0, 'e2e-shrink: the clearing goes through, a notice never blocks it');
      truthy(/characters shorter/.test(cleared.err),
        'e2e-shrink: stderr carries the notice that the body disappeared');
      truthy(/EMPTY/.test(cleared.err), 'e2e-shrink: the notice says the body is empty');
      truthy(!/characters shorter/.test(cleared.out),
        'e2e-shrink: the notice is on stderr, not in stdout');

      // The same through apply, which builds its notices in its own code.
      const batchCard = await run(url, ['add', 'Card for apply-batch', '--body', longBody]);
      const batchId = batchCard.out.split('\t')[0];
      const batch = JSON.stringify({ ops: [{ op: 'edit', id: batchId, body: '' }] });
      const applyOut = await run(url, ['apply', '-'], batch);
      eq(applyOut.code, 0, 'e2e-shrink: the apply batch goes through (no 500, no blocking)');
      truthy(/characters shorter/.test(applyOut.err),
        'e2e-shrink: apply carries the same notice as PATCH');
      // CONTROL: a batch that shrinks no body is silent.
      const silentBatch = JSON.stringify({ ops: [{ op: 'edit', id: batchId, size: 'S' }] });
      const silentOut = await run(url, ['apply', '-'], silentBatch);
      eq(silentOut.code, 0, 'e2e-shrink: control, a silent apply batch exits 0');
      truthy(!/characters shorter/.test(silentOut.err),
        'e2e-shrink: control, an apply batch that shrinks no body gives no notice');
      await run(url, ['delete', batchId]);

      await run(url, ['delete', bodyId]);
    }

    // ── Structure warnings reach the API response ──
    // The web interface is the only one that shows them, so the chain from disk through
    // parsePlan and cardToJson to HTTP has to be tested, not only the parser. The file is
    // written by hand: that is where such warnings come from, and the server cannot create a
    // broken file.
    {
      const before = plan();
      writeFileSync(planPath, `${before}\n### Hand-edited broken card\nText.\n- **Added:** 2026-08-01\n<!-- forgotten comment\n- **Planned:** 2020-01-02\n`, 'utf8');

      const board = await (await fetch(`${url}/api/board/E2E`)).json();
      const all = board.columns.flatMap(c => c.cards);
      const broken = all.find(k => k.title === 'Hand-edited broken card');
      truthy(broken, 'e2e-warning: the hand-edited card is in the API response');
      // Optional chaining: if the card is missing, this assertion should fail with its label,
      // not throw a TypeError.
      truthy((broken?.warningCodes || []).some(w => w.code === 'warn-comment-open'),
        'e2e-warning: the structure warning survives all the way to GET /api/board');

      // CONTROL: healthy cards in the same response have no warnings, or every card might
      // happen to carry one.
      const healthy = all.filter(k => !k.isHeader && k.title !== 'Hand-edited broken card');
      truthy(healthy.length > 0, 'e2e-warning: control, there are healthy cards to compare with');
      eq(healthy.filter(k => (k.warnings || []).length > 0).length, 0,
        'e2e-warning: control, healthy cards in the same response carry no warnings');

      // Nor may the card have become a heading: it has fields before the comment.
      eq(broken?.isHeader, false, 'e2e-warning: the card is a card, not degraded to a heading');

      writeFileSync(planPath, before, 'utf8');
    }
  }

  // ── board.writer tells agents from the user at the web interface ──
  // `board.writer` drives the "edited by" chip. Every agent client must give `code`, not only
  // the CLI, or the chip claims the user made a change they did not make.
  //
  // The order matters: `detectWriter` compares the file's mtime with the last known write from
  // the web interface, within 100 ms. Each case therefore needs such a write as a reference
  // and a gap longer than that, or everything is reported as `me` and the test proves nothing.
  {
    await run(url, ['add', 'Writer probe', '--column', 'backlog']);
    const cardId = id('writer-probe');

    const write = (client, size) => fetch(`${url}/api/cards/E2E/${encodeURIComponent(cardId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', ...(client ? { 'X-Wahss-Client': client } : {}) },
      body: JSON.stringify({ size: size }),
    });
    const writer = async () => (await (await fetch(`${url}/api/board/E2E`)).json()).writer;
    const pause = () => new Promise<void>(r => setTimeout(r, 150));

    // A write from the web interface sets the reference and is reported as `me`.
    eq((await write(null, 'XS')).status, 200, 'e2e-writer: a write from the web interface goes through');
    eq(await writer(), 'me', 'e2e-writer: a write from the web interface is reported as me');

    // The other agent clients.
    await pause();
    eq((await write('cowork', 'S')).status, 200, 'e2e-writer: a cowork write goes through');
    eq(await writer(), 'code', 'e2e-writer: cowork is reported as code (the chip should say AI)');

    await pause();
    eq((await write('chat', 'M')).status, 200, 'e2e-writer: a chat write goes through');
    eq(await writer(), 'code', 'e2e-writer: chat is reported as code (the chip should say AI)');

    // The CLI.
    await pause();
    eq((await write('cli', 'L')).status, 200, 'e2e-writer: a cli write goes through');
    eq(await writer(), 'code', 'e2e-writer: cli is reported as code');

    // Counter-check: the web interface must still give `me`, or every write might have become
    // `code`.
    await pause();
    eq((await write(null, 'XL')).status, 200, 'e2e-writer: the second write from the web interface goes through');
    eq(await writer(), 'me', 'e2e-writer: the web interface is still reported as me (the chip should say me)');

    // An unknown client counts as the web interface, the same direction as writerFromReq.
    await pause();
    eq((await write('something-new', 'S')).status, 200, 'e2e-writer: an unknown client goes through');
    eq(await writer(), 'me', 'e2e-writer: an unknown client counts as the web interface (it has to be registered to show)');

    // The file changes without the server (an editor, git): no writer is named. The next write
    // through the server is known again.
    await pause();
    writeFileSync(planPath, readFileSync(planPath, 'utf8'), 'utf8');
    eq(await writer(), 'unknown', 'e2e-writer: a change behind the server\'s back has an unknown source');
    await pause();
    eq((await write('cli', 'M')).status, 200, 'e2e-writer: a cli write after it');
    eq(await writer(), 'code', 'e2e-writer: cli is reported as code again');

    await run(url, ['delete', cardId]);
  }

  // ── A CRLF file and the column endpoints ──
  // `parsePlan` normalises line endings, but POST and DELETE /api/columns also edit the lines
  // of the text themselves. On raw CRLF text the heading is not found, and slicing at
  // `undefined` returns the whole file twice: PLAN.md would double with HTTP 200, and a delete
  // would do nothing with HTTP 200.
  {
    const before = plan();
    const asCrlf = () => plan().split('\n').join('\u000D\n');

    // POST /api/columns on a CRLF file must not duplicate the content.
    writeFileSync(planPath, asCrlf(), 'utf8');
    const countBefore = (plan().match(/^## /gm) || []).length;
    const post = await fetch(`${url}/api/columns/E2E`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ columnId: 'discovery' }),
    });
    eq(post.status, 200, 'e2e-crlf: column add on a CRLF file answers 200');
    const afterPost = plan();
    eq((afterPost.match(/^## /gm) || []).length, countBefore + 1,
      'e2e-crlf: exactly one column was added, the file did not double');
    eq((afterPost.match(/^## Backlog$/gm) || []).length, 1,
      'e2e-crlf: Backlog appears once, not twice');
    // CONTROL for the absence checks below: the new heading has the form they look for.
    eq((afterPost.match(/^## Discovery$/gm) || []).length, 1,
      'e2e-crlf: CONTROL column add wrote the heading in plain form');
    truthy(!afterPost.includes('\u000D'),
      'e2e-crlf: the file was migrated to LF when written');

    // DELETE /api/columns must really remove the column, not answer 200 and leave the file
    // alone.
    writeFileSync(planPath, plan().split('\n').join('\u000D\n'), 'utf8');
    const del = await fetch(`${url}/api/columns/E2E/discovery`, { method: 'DELETE' });
    eq(del.status, 200, 'e2e-crlf: column delete on a CRLF file answers 200');
    truthy(!/^## Discovery$/m.test(plan()),
      'e2e-crlf: the column really was removed, not a silent no-op with 200');

    // CONTROL: the same two operations on an ordinary LF file.
    writeFileSync(planPath, before, 'utf8');
    const lfCount = (plan().match(/^## /gm) || []).length;
    const lfPost = await fetch(`${url}/api/columns/E2E`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ columnId: 'discovery' }),
    });
    eq(lfPost.status, 200, 'e2e-crlf: CONTROL column add on an LF file answers 200');
    eq((plan().match(/^## /gm) || []).length, lfCount + 1,
      'e2e-crlf: CONTROL an LF file gets exactly one new column');
    truthy(/^## Discovery$/m.test(plan()), 'e2e-crlf: CONTROL the new heading in an LF file has the plain form');
    await fetch(`${url}/api/columns/E2E/discovery`, { method: 'DELETE' });
    truthy(!/^## Discovery$/m.test(plan()),
      'e2e-crlf: CONTROL an LF file gets the column removed');

    writeFileSync(planPath, before, 'utf8');
  }

  // ── A file with Swedish field lines: the raw-text paths write English ──
  // The column endpoints and the document title work on the text, not on the model. That text
  // has to be the serialised one, or these three would be the only paths that write Swedish
  // field lines back.
  {
    const before = plan();
    const SV = [['Value', 'Värde'], ['Size', 'Storlek'], ['Type', 'Typ'], ['Assigned', 'Tilldelad'], ['Added', 'Tillagd'], ['Planned', 'Planerad'], ['Started', 'Startad'], ['Completed', 'Klar']];
    const swedish = t => (t.match(/^- \*\*(Värde|Storlek|Typ|Tilldelad|Tillagd|Planerad|Startad|Klar):\*\*/gm) || []).length;
    const change = (t, from, to) => t.split('\n').map((line) => {
      for (const par of SV) if (line.startsWith(`- **${par[from]}:**`)) return `- **${par[to]}:**${line.slice(`- **${par[from]}:**`.length)}`;
      return line;
    }).join('\n');
    // The same file with every field line in Swedish, and the expected result: the same file
    // with every field line in English.
    const asSwedish = change(before, 0, 1);
    const asEnglish = change(before, 1, 0);
    // A line that only exists in the Swedish form, so "English afterwards" cannot be true
    // because the file already was.
    const withValue = asSwedish.replace(/^(- \*\*Tillagd:\*\*.*)$/m, '- **Värde:** hög\n$1');
    const englishAnswerKey = asEnglish.replace(/^(- \*\*Added:\*\*.*)$/m, '- **Value:** high\n$1');
    truthy(swedish(withValue) > 3 && withValue !== englishAnswerKey, 'e2e-swedish: CONTROL the fixture has Swedish field lines');

    // column add
    writeFileSync(planPath, withValue, 'utf8');
    const post = await fetch(`${url}/api/columns/E2E`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ columnId: 'discovery' }),
    });
    eq(post.status, 200, 'e2e-swedish: column add on a Swedish file answers 200');
    eq(swedish(plan()), 0, 'e2e-swedish: column add leaves no Swedish field lines');
    eq((plan().match(/^## Discovery$/gm) || []).length, 1, 'e2e-swedish: column add added the column');
    eq(plan().split('\n').filter(r => r !== '## Discovery').join('\n').replace(/\n\n\n/g, '\n\n'),
      englishAnswerKey.replace(/\n\n\n/g, '\n\n'), 'e2e-swedish: column add, the rest of the file is the English form line by line');

    // column delete, on a mixed file: every other field line Swedish, as after half a hand
    // edit.
    let toggle = 0;
    writeFileSync(planPath, plan().split('\n').map(line => (/^- \*\*[A-Z][a-z]+:\*\*/.test(line) && toggle++ % 2 === 0 ? change(line, 0, 1) : line)).join('\n'), 'utf8');
    truthy(swedish(plan()) > 2 && /^- \*\*(Added|Type|Value|Id):\*\*/m.test(plan()) && (plan().match(/^- \*\*(Value|Size|Type|Assigned|Added|Planned|Started|Completed):\*\*/gm) || []).length > 2,
      'e2e-swedish: CONTROL the file has both Swedish and English field lines before column delete');
    const del = await fetch(`${url}/api/columns/E2E/discovery`, { method: 'DELETE' });
    eq(del.status, 200, 'e2e-swedish: column delete on a Swedish file answers 200');
    eq([swedish(plan()), /^## Discovery$/m.test(plan())], [0, false], 'e2e-swedish: column delete removed the column and leaves no Swedish field lines');
    truthy(/^- \*\*Value:\*\* hög$/m.test(plan()) === false && /^- \*\*Value:\*\* high$/m.test(plan()), 'e2e-swedish: the value word was written as high');

    // The document title.
    writeFileSync(planPath, withValue, 'utf8');
    const h1 = await run(url, ['doc-title', 'E2E Swedish – Plan']);
    eq(h1.code, 0, 'e2e-swedish: doc-title on a Swedish file exits 0');
    eq(plan(), englishAnswerKey.replace(/^# .*$/m, '# E2E Swedish – Plan'), 'e2e-swedish: doc-title writes a new H1 and the rest in English form');
    // The same title again is a no-op for a Swedish file too: nothing is written.
    writeFileSync(planPath, withValue.replace(/^# .*$/m, '# E2E Swedish – Plan'), 'utf8');
    const again = await run(url, ['doc-title', 'E2E Swedish – Plan']);
    truthy(again.code === 0 && again.out.includes('\tunchanged\t') && swedish(plan()) > 3, 'e2e-swedish: an unchanged title does not rewrite the file');

    writeFileSync(planPath, before, 'utf8');
  }

  // ── The column endpoints take only the optional columns ──
  // Without the check, `column delete backlog` could remove an empty Backlog, and `column add
  // backlog` would say it already exists instead of saying that the column is protected.
  {
    const before = plan();
    for (const [method, route, body, what] of [
      ['POST', '/api/columns/E2E', { columnId: 'backlog' }, 'add backlog'],
      ['DELETE', '/api/columns/E2E/backlog', null, 'delete backlog'],
      ['DELETE', '/api/columns/E2E/review', null, 'delete review'],
    ] as const) {
      const r = await fetch(`${url}${route}`, {
        method: method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      eq(r.status, 400, `e2e-column-guard: ${what} is rejected with 400, a required column`);
      eq(plan(), before, `e2e-column-guard: ${what} leaves the file byte-identical`);
    }

    // Compared as equal sets: a list with a column too many, or without the names, must fail
    // as well. The literal is the expected value.
    const board = await (await fetch(`${url}/api/board/E2E`)).json();
    eq(board.togglableColumns, [
      { id: 'discovery', emoji: '💡', name: 'Discovery' },
      { id: 'waiting', emoji: '⏸️', name: 'Waiting' },
      { id: 'later', emoji: '🚀', name: 'Later' },
    ], 'e2e-column-guard: GET /api/board announces exactly the optional columns with id, emoji and name');
  }

  // ── A CRLF file and PLAN-ARCHIVE.md ──
  // `appendCardToArchive` looks for the month heading and the `---` separator with line feeds
  // around them. On raw CRLF text neither matches, and the card would land at the end under a
  // second month heading in a file with mixed line endings.
  {
    const archivePath = resolve(projDir, 'PLAN-ARCHIVE.md');
    const archiveBefore = readFileSync(archivePath, 'utf8');
    const monthHeading = /^## \d{4}-\d{2}$/gm;
    truthy((archiveBefore.match(monthHeading) || []).length === 1,
      'e2e-archive-crlf: CONTROL the archive has exactly one month heading before the test');

    // Turn the archive into CRLF and archive a card the normal way.
    writeFileSync(archivePath, archiveBefore.split('\n').join('\u000D\n'), 'utf8');
    await run(url, ['add', 'Archived against CRLF-archive', '--column', 'done']);
    const archiveRes = await run(url, ['archive', id('archived-against-crlf-archive')]);
    eq(archiveRes.code, 0, 'e2e-archive-crlf: archiving into a CRLF archive exits 0');

    const archiveAfter = readFileSync(archivePath, 'utf8');
    eq((archiveAfter.match(monthHeading) || []).length, 1,
      'e2e-archive-crlf: the month heading was not duplicated');
    truthy(!archiveAfter.includes('\u000D'),
      'e2e-archive-crlf: the archive was migrated to LF');
    truthy(/### Archived against CRLF-archive/.test(archiveAfter),
      'e2e-archive-crlf: the card is in the archive');

    // CONTROL: the same operation on an LF archive.
    writeFileSync(archivePath, archiveBefore, 'utf8');
    await run(url, ['add', 'Archived against LF-archive', '--column', 'done']);
    const lfRes = await run(url, ['archive', id('archived-against-lf-archive')]);
    eq(lfRes.code, 0, 'e2e-archive-crlf: CONTROL archiving into an LF archive exits 0');
    const lfAfter = readFileSync(archivePath, 'utf8');
    eq((lfAfter.match(monthHeading) || []).length, 1,
      'e2e-archive-crlf: CONTROL the LF archive still has one month heading');
    truthy(/### Archived against LF-archive/.test(lfAfter),
      'e2e-archive-crlf: CONTROL the card is in the LF archive');

    writeFileSync(archivePath, archiveBefore, 'utf8');
  }

  // ── --force is refused against an active holder and allowed on an abandoned lock ──
  // Two servers, one per direction, so that a slow machine cannot flip either result. The main
  // one runs the production window, the panel's 90 s: with a short one the lock can age past
  // it while the CLI process starts, and the force goes through. The abandoned case needs a
  // lock older than the window, so it runs on a server with a short one
  // (WAHSS_LOCK_ACTIVE_WINDOW_MS), where slowness only makes the lock older.
  //
  // unit-test.ts checks that the window equals the lock's TTL; this checks the mechanics.
  {
    const fdir = mkdtempSync(resolve(tmpdir(), 'wahss-force-'));
    const servers = [];
    const WINDOW_MS = 1500;
    // Each server gets its own folder with its own PLAN.md, config and state, so they never
    // share locks or mtime.
    const startForceServer = async (name, extraEnv = {}) => {
      const proj = resolve(fdir, name, 'FORCE');
      const plan = resolve(proj, 'PLAN.md');
      const cfg = resolve(fdir, name, 'config.json');
      mkdirSync(proj, { recursive: true });
      writeFileSync(plan, [
        '# Force – Plan', '', 'Last updated: 2026-08-05', '', '---', '',
        '## 📋 Backlog', '', '### Locked card', '- **Added:** 2026-08-01', '', '### CLI-held card', '- **Added:** 2026-08-01', '', '### Own lock card', '- **Added:** 2026-08-01', '',
        '## 🚀 Doing', '', '## 👀 Review', '', '## ✅ Done', '',
      ].join('\n') + '\n', 'utf8');
      writeFileSync(cfg, JSON.stringify({ projects: [{ name: 'FORCE', path: plan }] }), 'utf8');
      const port = await freePort();
      const instans = { plan, url: `http://127.0.0.1:${port}`, log: '', up: false };
      const proc = spawn('node', [SERVER], {
        env: {
          ...process.env,
          PORT: String(port),
          WAHSS_CONFIG: cfg,
          WAHSS_STATE_DIR: resolve(fdir, name, 'logs'),
          ...extraEnv,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      servers.push(proc);
      proc.stdout.on('data', d => { instans.log += d; });
      proc.stderr.on('data', d => { instans.log += d; });
      instans.up = await waitForServer(instans.url);
      return instans;
    };
    try {
      const header = await startForceServer('head');
      truthy(header.up, 'e2e-force: the server started with the production window');
      // CONTROL: if the test process passed on an override, the cases below would silently
      // measure a short window.
      truthy(!/WARNING: WAHSS_LOCK_ACTIVE_WINDOW_MS/.test(header.log),
        'e2e-force: CONTROL the main server runs without a window override');
      const fplan = header.plan;
      const furl = header.url;

      const forceRun = (args, serverUrl = furl) => new Promise<CliResult>(r => {
        const child = spawn('node', [WAHSS_BIN, ...args, '--project', 'FORCE'], {
          env: CLI_ENV({ WAHSS_URL: serverUrl }),
        });
        let out = '', err = '';
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { err += d; });
        child.on('close', code => r({ code, out, err }));
      });

      // Runs with its own lock file, to prove that the override is used. `extraEnv` can point
      // HOME elsewhere: with a sandboxed HOME the default file is missing, and the
      // empty-string case would look the same with right and wrong code.
      const forceRunLock = (args, lockFile, extraEnv?) => new Promise<CliResult>(r => {
        const env = CLI_ENV({ WAHSS_URL: furl, ...extraEnv });
        if (lockFile === undefined) delete env.WAHSS_LOCK_FILE;
        else env.WAHSS_LOCK_FILE = lockFile;
        const child = spawn('node', [WAHSS_BIN, ...args, '--project', 'FORCE'], { env });
        let out = '', err = '';
        child.stdout.on('data', d => { out += d; });
        child.stderr.on('data', d => { err += d; });
        child.on('close', code => r({ code, out, err }));
      });

      const takePanelLock = (serverUrl = furl) => fetch(`${serverUrl}/api/lock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: 'FORCE', cardId: cardId, locker: 'ui-panel', reason: 'Panel öppen', ttlSeconds: 90 }),
      });
      const cardId = '2026-08-01:locked-card';
      const cliOwnCard = '2026-08-01:own-lock-card';

      // The panel's lock: another client, a long TTL, just taken. It is taken again before
      // every force that should be refused, since the block may run past the lock's TTL on a
      // slow machine.
      const lockRes = await takePanelLock();
      eq(lockRes.status, 200, 'e2e-force: the panel lock was taken');

      // (a) --force against an active holder: 423, exit 4, nothing written.
      const before = readFileSync(fplan, 'utf8');
      const refused = await forceRun(['edit', cardId, '--storlek', 'XL', '--force']);
      eq(refused.code, 4, 'e2e-force: --force against an active holder exits 4 (423)');
      truthy(/not overridden/.test(refused.err), 'e2e-force: the error says that force was refused');
      truthy(/in use/.test(refused.err), 'e2e-force: the error names the reason (an active session)');
      // The advice depends on who holds the lock. Here the panel does; (f) below covers a CLI
      // holder.
      truthy(/open on the board/.test(refused.err), 'e2e-force: a panel holder gets the panel advice');
      truthy(!/wahss end/.test(refused.err), 'e2e-force: a panel holder does not get the CLI advice');
      eq(readFileSync(fplan, 'utf8'), before, 'e2e-force: PLAN.md is untouched after a refused force');

      // (b) A lock that has aged past the window without a heartbeat is abandoned, and that is
      // what --force is for. On the server with the short window.
      const card = await startForceServer('card-window', { WAHSS_LOCK_ACTIVE_WINDOW_MS: String(WINDOW_MS) });
      truthy(card.up, 'e2e-force: the server started with a short window');
      // The override must announce itself, or a leftover env line could lower the guard in
      // production unseen.
      truthy(/WARNING: WAHSS_LOCK_ACTIVE_WINDOW_MS/.test(card.log),
        'e2e-force: an active override is warned about in the start log');
      eq((await takePanelLock(card.url)).status, 200, 'e2e-force: the panel lock was taken on the server with the short window');
      await new Promise<void>(r => setTimeout(r, WINDOW_MS + 250));
      const allowedNow = await forceRun(['edit', cardId, '--storlek', 'XL', '--force'], card.url);
      eq(allowedNow.code, 0, 'e2e-force: --force on an abandoned lock goes through');
      truthy(/- \*\*Size:\*\* XL/.test(readFileSync(card.plan, 'utf8')), 'e2e-force: ...and the write landed');

      // (c) Counter-check: without --force, a lock that is still valid gives 423.
      await takePanelLock();
      const withoutForce = await forceRun(['edit', cardId, '--storlek', 'S']);
      eq(withoutForce.code, 4, 'e2e-force: without --force a valid lock still gives 4');
      truthy(!/not overridden/.test(withoutForce.err), 'e2e-force: an ordinary lock conflict does not get the force text');
      truthy(/use --wait to wait/.test(withoutForce.err) && !/--force/.test(withoutForce.err), 'e2e-force: an ordinary lock conflict suggests --wait, and never --force');

      // (d) The hint must not stay when force was just refused, or the CLI advises doing the
      // rejected thing again.
      await takePanelLock();
      const refused2 = await forceRun(['edit', cardId, '--storlek', 'M', '--force']);
      eq(refused2.code, 4, 'e2e-force: force on a fresh lock is refused again');
      truthy(!/use --wait to wait/.test(refused2.err),
        'e2e-force: the --wait hint is left out when force was refused');

      // `forceRefused` must be false on an ordinary conflict, not missing: the CLI does not
      // notice the difference, but a stricter REST client would.
      await takePanelLock();
      const plainRaw = await fetch(`${furl}/api/cards/FORCE/${encodeURIComponent(cardId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' },
        body: JSON.stringify({ size: 'S' }),
      });
      eq(plainRaw.status, 423, 'e2e-force: an ordinary lock conflict is 423');
      eq((await plainRaw.json()).forceRefused, false,
        'e2e-force: an ordinary lock conflict carries forceRefused=false (not undefined)');

      // (e) apply builds its own message, so it is checked separately: a refused force must
      // not look like an ordinary conflict there.
      const opsFile = resolve(fdir, 'ops.json');
      writeFileSync(opsFile, JSON.stringify({ ops: [{ op: 'edit', id: cardId, size: 'L' }] }), 'utf8');
      await takePanelLock();
      const applyRefused = await forceRun(['apply', opsFile, '--force']);
      eq(applyRefused.code, 4, 'e2e-force: apply --force against an active holder exits 4');
      truthy(/not overridden/.test(applyRefused.err), 'e2e-force: apply also says that force was refused');
      truthy(/\(op 0\)/.test(applyRefused.err), 'e2e-force: the apply error still points out which operation');
      // The flag must be a field, not only text: the CLI reads `data.forceRefused` to suppress
      // the --force hint.
      await takePanelLock();
      const applyRaw = await fetch(`${furl}/api/apply/FORCE`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Wahss-Force': '1', 'X-Wahss-Client': 'cli' },
        body: JSON.stringify({ ops: [{ op: 'edit', id: cardId, size: 'L' }] }),
      });
      eq(applyRaw.status, 423, 'e2e-force: the apply response is 423');
      eq((await applyRaw.json()).forceRefused, true, 'e2e-force: the apply response carries forceRefused as a field');

      // The holder's own write is never blocked, not even with force: after `wahss begin` both
      // headers are sent.
      const ownLock = await (await fetch(`${furl}/api/lock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: 'FORCE', cardId: cliOwnCard, locker: 'cli@own', reason: 'wahss begin', ttlSeconds: 90 }),
      })).json();
      const ownWrite = await fetch(`${furl}/api/cards/FORCE/${encodeURIComponent(cliOwnCard)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'X-Wahss-Force': '1',
          'X-Wahss-Lock-Id': ownLock.lock.lockId,
        },
        body: JSON.stringify({ size: 'S' }),
      });
      eq(ownWrite.status, 200, 'e2e-force: the holder\'s own write (lock id and force) is not blocked by the guard');

      // (f) A CLI lock must not give the advice to close the panel. On a card of its own: a
      // card has one holder, and `cardId` is already held by the panel above, so a second
      // acquire would be refused and the panel's lock measured again.
      const cliCardId = '2026-08-01:cli-held-card';
      const cliLock = await fetch(`${furl}/api/lock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: 'FORCE', cardId: cliCardId, locker: 'cli@4711', reason: 'wahss begin', ttlSeconds: 3600 }),
      });
      eq(cliLock.status, 200, 'e2e-force: the CLI lock was taken on its own card');
      const cliHolder = await fetch(`${furl}/api/cards/FORCE/${encodeURIComponent(cliCardId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Wahss-Force': '1' },
        body: JSON.stringify({ size: 'XS' }),
      });
      eq(cliHolder.status, 423, 'e2e-force: force on a fresh CLI lock is refused');
      const cliBody = await cliHolder.json();
      truthy(/cli@4711/.test(cliBody.error), 'e2e-force: the message names the CLI holder');
      truthy(/wahss end/.test(cliBody.error), 'e2e-force: ...and gives the CLI advice');
      truthy(!/open on the board/.test(cliBody.error),
        'e2e-force: a CLI holder does not get the advice to close the panel');
      eq(cliBody.forceRefused, true, 'e2e-force: the response carries the forceRefused flag');

      // (g) pendingWriter means "someone is waiting to write" and drives the panel's banner
      // that asks the user to save and close. After a refused --force nobody waits, since the
      // CLI exits, so the signal must stay off. Both directions are measured: checking only
      // its absence would pass on a signal that never fires.
      const pendingFor = async (id) => {
        const { locks } = await (await fetch(`${furl}/api/locks/FORCE`)).json();
        return locks.find(l => l.cardId === id)?.pendingWriter ?? null;
      };

      // Reset between the cases by releasing the lock and taking a new one. Taking it again
      // also clears the signal today, but only because the lock object is rebuilt, and these
      // cases should not depend on that.
      const newPanelLock = async () => {
        const { locks } = await (await fetch(`${furl}/api/locks/FORCE`)).json();
        for (const l of locks) {
          await fetch(`${furl}/api/lock/${encodeURIComponent(l.lockId)}`, { method: 'DELETE' });
        }
        const r = await takePanelLock();
        eq(r.status, 200, 'e2e-pending: fresh panel lock taken');
        eq(await pendingFor(cardId), null, 'e2e-pending: a fresh lock starts without the signal');
      };

      // An ordinary conflict without --force: someone waits, so the signal is set.
      await newPanelLock();
      const waiting = await forceRun(['edit', cardId, '--storlek', 'S']);
      eq(waiting.code, 4, 'e2e-pending: an ordinary lock conflict gives 4');
      const g1 = await pendingFor(cardId);
      truthy(g1, 'e2e-pending: an ordinary lock conflict sets pendingWriter');
      // `by` through a real request: the unit test passes it in and skips this step.
      eq(g1?.by, 'code', 'e2e-pending: a CLI call is reported as by=code');

      // A client without a header is the user's own other device, so `me`.
      await newPanelLock();
      const nonCli = await fetch(`${furl}/api/cards/FORCE/${encodeURIComponent(cardId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ size: 'S' }),
      });
      eq(nonCli.status, 423, 'e2e-pending: a client other than the CLI gets 423 too');
      eq((await pendingFor(cardId))?.by, 'me',
        'e2e-pending: a client without a header is reported as by=me (the user\'s other device)');

      // `by` carries every kind of writer, not just code or not code. Otherwise the panel
      // would call an agent "another client", which means the user's own other device.
      for (const client of ['cowork', 'chat']) {
        await newPanelLock();
        const answer = await fetch(`${furl}/api/cards/FORCE/${encodeURIComponent(cardId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': client },
          body: JSON.stringify({ size: 'S' }),
        });
        eq(answer.status, 423, `e2e-pending: ${client} gets 423 on a locked card`);
        eq((await pendingFor(cardId))?.by, client,
          `e2e-pending: ${client} is reported by its own name, not as "another client"`);
      }

      // A refused --force on PATCH: nobody waits, no signal.
      await newPanelLock();
      const refusedPatch = await forceRun(['edit', cardId, '--storlek', 'S', '--force']);
      eq(refusedPatch.code, 4, 'e2e-pending: a refused force gives 4');
      eq(await pendingFor(cardId), null, 'e2e-pending: a refused force does not set pendingWriter');

      // apply makes its own notePendingWriter call.
      await newPanelLock();
      const applyWaiting = await forceRun(['apply', opsFile]);
      eq(applyWaiting.code, 4, 'e2e-pending: apply without force gives 4');
      truthy(await pendingFor(cardId), 'e2e-pending: apply sets pendingWriter');

      await newPanelLock();
      const applyRefusedPending = await forceRun(['apply', opsFile, '--force']);
      eq(applyRefusedPending.code, 4, 'e2e-pending: a refused apply --force gives 4');
      eq(await pendingFor(cardId), null, 'e2e-pending: a refused apply --force does not set pendingWriter');

      // DELETE and archive share respondLocked today; the cases below hold if one of them gets
      // its own code.
      await newPanelLock();
      const delWaiting = await forceRun(['delete', cardId]);
      eq(delWaiting.code, 4, 'e2e-pending: delete on a locked card gives 4');
      truthy(await pendingFor(cardId), 'e2e-pending: delete sets pendingWriter');

      await newPanelLock();
      const delRefused = await forceRun(['delete', cardId, '--force']);
      eq(delRefused.code, 4, 'e2e-pending: a refused delete --force gives 4');
      eq(await pendingFor(cardId), null, 'e2e-pending: a refused delete --force does not set pendingWriter');

      await newPanelLock();
      const archiveWaiting = await forceRun(['archive', cardId]);
      eq(archiveWaiting.code, 4, 'e2e-pending: archive on a locked card gives 4');
      truthy(await pendingFor(cardId), 'e2e-pending: archive sets pendingWriter');

      await newPanelLock();
      const archiveRefused = await forceRun(['archive', cardId, '--force']);
      eq(archiveRefused.code, 4, 'e2e-pending: a refused archive --force gives 4');
      eq(await pendingFor(cardId), null, 'e2e-pending: a refused archive --force does not set pendingWriter');

      // A batch that ends in 400 (unknown id) writes nothing and nobody waits, so the signal
      // must not have been set on the way.
      await newPanelLock();
      const brokenOps = resolve(fdir, 'ops-broken.json');
      writeFileSync(brokenOps, JSON.stringify({ ops: [
        { op: 'edit', id: cardId, size: 'L' },
        { op: 'edit', id: '2099-01-01:no-such', size: 'S' },
      ] }), 'utf8');
      const batch400 = await forceRun(['apply', brokenOps]);
      eq(batch400.code, 1, 'e2e-pending: apply with an unknown id gives 1 (400, nothing written)');
      eq(await pendingFor(cardId), null,
        'e2e-pending: an apply that gives 400 does not set pendingWriter on the locked card');

      // `--force --wait` gets the same 423 with forceRefused, but the CLI then polls for up to
      // 60 s. Someone really is waiting, so the banner must show. The server cannot tell; the
      // client says so with X-Wahss-Wait. The CLI is deliberately not awaited here: measure
      // the signal while it waits, then release the lock so it can finish.
      await newPanelLock();
      const waitingWithForce = forceRun(['edit', cardId, '--storlek', 'M', '--force', '--wait']);
      const sawSignal = await waitFor(() => pendingFor(cardId));
      truthy(sawSignal, 'e2e-pending: --force --wait sets pendingWriter while the CLI waits');
      // Release the lock so the CLI can finish instead of blocking for 60 s.
      {
        const { locks } = await (await fetch(`${furl}/api/locks/FORCE`)).json();
        for (const l of locks) {
          await fetch(`${furl}/api/lock/${encodeURIComponent(l.lockId)}`, { method: 'DELETE' });
        }
      }
      const waitResult = await waitingWithForce;
      eq(waitResult.code, 0, 'e2e-pending: --force --wait finishes writing when the lock is released');
      truthy(/- \*\*Size:\*\* M/.test(readFileSync(fplan, 'utf8')),
        'e2e-pending: ...and the write landed');

      // The same through apply, which builds its own 423 response and could get its own copy
      // of the condition without the --wait half.
      await newPanelLock();
      const applyWithWait = forceRun(['apply', opsFile, '--force', '--wait']);
      const sawApplySignal = await waitFor(() => pendingFor(cardId));
      truthy(sawApplySignal, 'e2e-pending: apply --force --wait sets pendingWriter while the CLI waits');
      {
        const { locks } = await (await fetch(`${furl}/api/locks/FORCE`)).json();
        for (const l of locks) {
          await fetch(`${furl}/api/lock/${encodeURIComponent(l.lockId)}`, { method: 'DELETE' });
        }
      }
      eq((await applyWithWait).code, 0, 'e2e-pending: apply --force --wait finishes writing when the lock is released');

      // A dry run (`check: true`) on locked cards never writes, so nobody waits: 423 with the
      // holders but no signal, not even with X-Wahss-Wait. The same batch without check,
      // above, is the control.
      const check = (headers, serverUrl = furl, ops = [{ op: 'edit', id: cardId, size: 'L' }]) =>
        fetch(`${serverUrl}/api/apply/FORCE`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli', ...headers },
          body: JSON.stringify({ ops, check: true }),
        });
      for (const [name, headers] of [['without headers', {}], ['with X-Wahss-Wait', { 'X-Wahss-Wait': '1' }]]) {
        await newPanelLock();
        const beforePlan = readFileSync(fplan, 'utf8');
        const answer = await check(headers);
        const body = await answer.json();
        eq([answer.status, body.lock?.locker, body.check], [423, 'ui-panel', undefined],
          `e2e-check: a dry run on a locked card (${name}) gives 423 with the holder`);
        eq(await pendingFor(cardId), null, `e2e-check: ...and does not set pendingWriter (${name})`);
        eq(readFileSync(fplan, 'utf8'), beforePlan, `e2e-check: ...and PLAN.md is untouched (${name})`);
      }
      // The holder's own lock id: the same outcome as a real run.
      {
        const { locks } = await (await fetch(`${furl}/api/locks/FORCE`)).json();
        for (const l of locks) await fetch(`${furl}/api/lock/${encodeURIComponent(l.lockId)}`, { method: 'DELETE' });
        const ownLock = await (await fetch(`${furl}/api/lock`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project: 'FORCE', cardId: cardId, locker: 'cli@control', reason: 'wahss begin', ttlSeconds: 90 }),
        })).json();
        const beforePlan = readFileSync(fplan, 'utf8');
        const foreign = await check({});
        eq(foreign.status, 423, 'e2e-check: CONTROL without the holder\'s lock id the dry run gives 423');
        const own = await check({ 'X-Wahss-Lock-Id': ownLock.lock.lockId });
        eq([own.status, (await own.json()).check], [200, true], 'e2e-check: with the holder\'s lock id (an active wahss begin) the dry run gives 200');
        eq(readFileSync(fplan, 'utf8'), beforePlan, 'e2e-check: ...and writes nothing');
        const real = await fetch(`${furl}/api/apply/FORCE`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli', 'X-Wahss-Lock-Id': ownLock.lock.lockId },
          body: JSON.stringify({ ops: [{ op: 'edit', id: cardId, size: 'L' }] }),
        });
        eq(real.status, own.status, 'e2e-check: ...the same status as the real run with the same lock id');
        await fetch(`${furl}/api/lock/${encodeURIComponent(ownLock.lock.lockId)}`, { method: 'DELETE' });
      }
      // Force on an abandoned lock: the dry run goes through but touches no lock. On the
      // server with the short window, as in (b).
      {
        const abandonedCard = '2026-08-01:cli-held-card';
        const lockRes = await fetch(`${card.url}/api/lock`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project: 'FORCE', cardId: abandonedCard, locker: 'ui-panel', reason: 'Panel öppen', ttlSeconds: 90 }),
        });
        eq(lockRes.status, 200, 'e2e-check: CONTROL the lock was taken on the server with the short window');
        await new Promise<void>(r => setTimeout(r, WINDOW_MS + 250));
        const lockBefore = (await (await fetch(`${card.url}/api/locks/FORCE`)).json()).locks;
        const planBefore = readFileSync(card.plan, 'utf8');
        const answer = await check({ 'X-Wahss-Force': '1' }, card.url, [{ op: 'edit', id: abandonedCard, size: 'L' }]);
        eq([answer.status, (await answer.json()).check], [200, true], 'e2e-check: a dry run with force on an abandoned lock gives 200');
        eq((await (await fetch(`${card.url}/api/locks/FORCE`)).json()).locks, lockBefore, 'e2e-check: ...and the locks are unchanged');
        eq(readFileSync(card.plan, 'utf8'), planBefore, 'e2e-check: ...and PLAN.md is untouched');
      }

      // (h) WAHSS_LOCK_FILE is really used. Without it bin/wahss reads the developer's
      // ~/.wahss/active-lock.json and sends someone else's lock id on every call, and the
      // server trusts it. Both directions are needed: a planted lock id that goes through
      // shows that the file is read, and 423 with an empty one shows that the header comes
      // from nowhere else.
      {
        const lockCard = '2026-08-01:own-lock-card';
        const foreignFile = resolve(fdir, 'planted-lock.json');
        const emptyFile = resolve(fdir, 'no-such-lock.json');

        // The server holds the card with a known lockId. The status is asserted before
        // `.lock.lockId` is read: a 423 response has `conflict` instead of `lock`, and would
        // crash the file with a TypeError.
        const ownAnswer = await fetch(`${furl}/api/lock`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project: 'FORCE', cardId: lockCard, locker: 'cli@seam test', reason: 'wahss begin', ttlSeconds: 90 }),
        });
        eq(ownAnswer.status, 200, 'e2e-lockfile: the test lock was taken (not held by an earlier case)');
        const ownLock = await ownAnswer.json();

        // (h1) The override points to a file with that lockId, so the holder's own write goes
        // through.
        writeFileSync(foreignFile, JSON.stringify({ lockId: ownLock.lock.lockId, project: 'FORCE', cardId: lockCard }), 'utf8');
        const withLock = await forceRunLock(['edit', lockCard, '--storlek', 'S'], foreignFile);
        eq(withLock.code, 0, 'e2e-lockfile: the CLI reads the lock id from WAHSS_LOCK_FILE (the holder\'s own write goes through)');

        // (h2) Counter-check: a file that does not exist gives no header and 423. Otherwise h1
        // could pass on a header from the real ~/.wahss.
        const withoutLock = await forceRunLock(['edit', lockCard, '--storlek', 'M'], emptyFile);
        eq(withoutLock.code, 4, 'e2e-lockfile: an empty override gives 423, the header comes from nowhere else');

        // (h4 to h6) An empty override must not fall back to the file in HOME, so the code has
        // to test for `undefined`, not for a truthy value. It takes a planted HOME to measure:
        // without a default file on disk, right and wrong code look the same.
        const fakeHome = resolve(fdir, 'fake-home');
        mkdirSync(resolve(fakeHome, '.wahss'), { recursive: true });
        writeFileSync(
          resolve(fakeHome, '.wahss', 'active-lock.json'),
          JSON.stringify({ lockId: ownLock.lock.lockId, project: 'FORCE', cardId: lockCard }),
          'utf8',
        );

        // h4, control: without the override, the lock id in HOME leaks into the request and
        // the write goes through.
        const withoutSeam = await forceRunLock(['edit', lockCard, '--storlek', 'XS'], undefined, { HOME: fakeHome });
        eq(withoutSeam.code, 0, 'e2e-lockfile: CONTROL without the override, the lock id from HOME leaks in');

        // h5: an override that points to a missing file wins over HOME.
        const overrideWins = await forceRunLock(['edit', lockCard, '--storlek', 'S'], emptyFile, { HOME: fakeHome });
        eq(overrideWins.code, 4, 'e2e-lockfile: the override wins over HOME, no leak');

        // h6: an empty override counts as an override, not as a missing one.
        const emptySeam = await forceRunLock(['edit', lockCard, '--storlek', 'XL'], '', { HOME: fakeHome });
        eq(emptySeam.code, 4, 'e2e-lockfile: an empty WAHSS_LOCK_FILE does not fall back to the file in HOME');

        // (h7) The override must not be silent when the lock is recorded elsewhere, but only
        // on begin and end: a warning on every read would soon be ignored.
        //
        // It has to come last. The block releases every lock in the project, since `begin` on
        // a taken card fails before it gets to writing the file, and h1 to h6 depend on
        // `lockCard` being locked.
        {
          const { locks } = await (await fetch(`${furl}/api/locks/FORCE`)).json();
          for (const l of locks) await fetch(`${furl}/api/lock/${encodeURIComponent(l.lockId)}`, { method: 'DELETE' });
        }
        const beginFile = resolve(fdir, 'begin-lock.json');
        const beginOut = await forceRunLock(['begin', cardId], beginFile);
        eq(beginOut.code, 0, 'e2e-lockfile: `begin` succeeds on an unlocked card');
        truthy(/WAHSS_LOCK_FILE is set/.test(beginOut.err),
          'e2e-lockfile: `begin` says when the lock file is redirected');

        // `end` changes the redirected file too and must warn the same way.
        const endOut = await forceRunLock(['end'], beginFile);
        eq(endOut.code, 0, 'e2e-lockfile: `end` releases the lock');
        truthy(/WAHSS_LOCK_FILE is set/.test(endOut.err),
          'e2e-lockfile: `end` also says when the lock file is redirected');
        eq(existsSync(beginFile), false, 'e2e-lockfile: `end` deleted the lock file at the given path');

        // A `begin` that cannot record the lock must fail, not report OK. A path below an
        // ordinary file (ENOTDIR) is the simplest unwritable target.
        const blocker = resolve(fdir, 'not-a-folder');
        writeFileSync(blocker, 'x', 'utf8');
        const beginBroken = await forceRunLock(['begin', cardId], resolve(blocker, 'under', 'lock.json'));
        eq(beginBroken.code, 1, 'e2e-lockfile: a `begin` that cannot record the lock exits 1 (not 0)');
        truthy(/could not be recorded/.test(beginBroken.err), 'e2e-lockfile: ...and says why');
        truthy(!/TTL \d+s/.test(beginBroken.out), 'e2e-lockfile: ...and does not print the success line');
        // The lock must be released again, or the card is blocked until it expires.
        const remaining = await (await fetch(`${furl}/api/locks/FORCE`)).json();
        eq(remaining.locks.filter(l => l.cardId === cardId).length, 0,
          'e2e-lockfile: ...and the lock was released, so the card is not blocked until it expires');
        const listOut = await forceRunLock(['list', '--column', 'backlog'], resolve(fdir, 'begin-lock.json'));
        truthy(!/WARNING: WAHSS_LOCK_FILE/.test(listOut.err),
          'e2e-lockfile: read commands do not warn');
      }
    } finally {
      for (const proc of servers) proc.kill('SIGKILL');
      rmSync(fdir, { recursive: true, force: true });
    }
  }

  // ── The Done limit from Settings ──
  // After a write that runs the sweep, Done holds at most N cards that the write did not
  // protect, where N is `doneKeep` (5, 10, 20 or 50, default 10). Its own server with an
  // exactly seeded Done, since other blocks rely on the limit 10. Eight cards are seeded,
  // fewer than ten, so a sweep that still compares with 10 before trimming archives nothing
  // and fails. Both sweeps are tested: POST /api/cards and POST /api/apply.
  {
    const gdir = mkdtempSync(resolve(tmpdir(), 'wahss-limit-'));
    const gproj = resolve(gdir, 'E2E');
    mkdirSync(gproj, { recursive: true });
    const gplan = resolve(gproj, 'PLAN.md');
    const gcfg = resolve(gdir, 'config.json');
    const card = t => [`### ${t}`, '- **Type:** task', '- **Added:** 2026-08-01', '- **Completed:** 2026-08-02', ''];
    // "Old 1" on top is the newest, "Old 8" at the bottom the oldest.
    writeFileSync(gplan, ['# E2E – Plan', '', '---', '', '## Backlog', '', '## Doing', '', '## Review', '', '## Done', '',
      ...Array.from({ length: 8 }, (_, i) => card(`Old ${i + 1}`)).flat()].join('\n') + '\n', 'utf8');
    writeFileSync(gcfg, JSON.stringify({ projects: [{ name: 'E2E', path: gplan }] }), 'utf8');
    const gport = await freePort();
    const gurl = `http://127.0.0.1:${gport}`;
    const gproc = spawn('node', [SERVER], {
      env: { ...process.env, PORT: String(gport), WAHSS_CONFIG: gcfg, WAHSS_STATE_DIR: resolve(gdir, 'logs'), XPC_SERVICE_NAME: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const doneTitles = () => {
      const t = readFileSync(gplan, 'utf8');
      return (t.slice(t.indexOf('## Done')).match(/^### .+$/gm) || []).map(l => l.slice(4));
    };
    const gArchive = () => { try { return readFileSync(resolve(gproj, 'PLAN-ARCHIVE.md'), 'utf8'); } catch { return ''; } };
    const putUi = patch => fetch(`${gurl}/api/ui-state`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ patch }),
    });
    try {
      truthy(await waitForServer(gurl), 'e2e-limit: the server started');

      // CONTROL: with the default 10, eight old cards and one new archive nothing.
      const k = await run(gurl, ['add', 'Control', '--column', 'done']);
      eq(k.code, 0, 'e2e-limit: add with the default exits 0');
      eq(doneTitles(), ['Control', ...Array.from({ length: 8 }, (_, i) => `Old ${i + 1}`)],
        'e2e-limit: CONTROL default 10, nine cards in Done, nothing archived');

      // A value outside the choices is rejected loudly and not saved.
      const bad = await putUi({ doneKeep: 7 });
      eq(bad.status, 400, 'e2e-limit: doneKeep 7 is rejected with 400');
      eq((await bad.json()).params?.choices, '5, 10, 20, 50', 'e2e-limit: the error lists the choices');
      eq((await (await fetch(`${gurl}/api/ui-state`)).json()).doneKeep, undefined, 'e2e-limit: the rejected value was not saved');

      const ok = await putUi({ doneKeep: 5 });
      eq(ok.status, 200, 'e2e-limit: doneKeep 5 is saved');

      // POST /api/cards: nine in Done and a protected new one, so the four oldest go.
      const r = await run(gurl, ['add', 'Limit five', '--column', 'done']);
      eq(r.code, 0, 'e2e-limit: add with limit 5 exits 0');
      eq(doneTitles(), ['Limit five', 'Control', 'Old 1', 'Old 2', 'Old 3', 'Old 4'],
        'e2e-limit: Done = the protected new card and five more');
      eq((gArchive().match(/^### Old \d+$/gm) || []).sort(), ['### Old 5', '### Old 6', '### Old 7', '### Old 8'],
        'e2e-limit: the four oldest are in PLAN-ARCHIVE.md');
      truthy(/archived "Old 8", because Done was full/.test(r.err),
        'e2e-limit: the CLI reports the archiving');

      // POST /api/apply: six in Done and a protected new one, so the oldest goes.
      const a = await run(gurl, ['apply', '-'], JSON.stringify({ ops: [{ op: 'add', title: 'Via apply', column: 'done' }] }));
      eq(a.code, 0, 'e2e-limit: apply exits 0');
      eq(doneTitles(), ['Via apply', 'Limit five', 'Control', 'Old 1', 'Old 2', 'Old 3'],
        'e2e-limit: the sweep in apply reads the same limit');
      truthy(/^### Old 4$/m.test(gArchive()), 'e2e-limit: apply archived the oldest');

      // The next write, an add to Backlog, no longer protects "Via apply": Done is trimmed to
      // five.
      eq((await run(gurl, ['add', 'Dragen', '--column', 'backlog'])).code, 0, 'e2e-limit: add to backlog exits 0');
      eq(doneTitles(), ['Via apply', 'Limit five', 'Control', 'Old 1', 'Old 2'], 'e2e-limit: the next write trims Done to five');

      // PUT /api/board, dragging on the board: a card dropped last in Done, where the sweep
      // takes the oldest, is protected. Five candidates and the protected card, so nothing is
      // archived.
      const b0 = await (await fetch(`${gurl}/api/board/E2E`)).json();
      const dragged = b0.columns.find(c => c.id === 'backlog').cards.find(c => c.title === 'Dragen');
      const dragCols = b0.columns.map(c => {
        if (c.id === 'done') return { id: 'done', cards: [...c.cards.map(x => ({ id: x.id })), { id: dragged.id }] };
        if (c.id === 'backlog') return { id: 'backlog', cards: c.cards.filter(x => x.id !== dragged.id).map(x => ({ id: x.id })) };
        return { id: c.id, cards: c.cards.map(x => ({ id: x.id })) };
      });
      const dragPut = await fetch(`${gurl}/api/board/E2E`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mtime: b0.mtime, columns: dragCols }),
      });
      eq(dragPut.status, 200, 'e2e-limit: PUT board with a dragged card succeeds');
      eq(doneTitles(), ['Via apply', 'Limit five', 'Control', 'Old 1', 'Old 2', 'Dragen'],
        'e2e-limit: PUT board, the dragged card stays last in Done');
      eq((gArchive().match(/^### Dragen$/gm) || []).length, 0, 'e2e-limit: PUT board, the dragged card is not in the archive');

      // Limit 20: a Done above 10 but below 20 must not be trimmed, through add or apply.
      eq((await putUi({ doneKeep: 20 })).status, 200, 'e2e-limit: doneKeep 20 is saved');
      eq((await run(gurl, ['apply', '-'], JSON.stringify({ ops: Array.from({ length: 7 }, (_, i) => ({ op: 'add', title: `Twenty ${i}`, column: 'done' })) }))).code, 0,
        'e2e-limit: seven adds to Done exit 0');
      eq(doneTitles().length, 13, 'e2e-limit: thirteen cards in Done after the batch');
      eq((await run(gurl, ['add', 'Even one', '--column', 'backlog'])).code, 0, 'e2e-limit: add to backlog with limit 20');
      eq(doneTitles().length, 13, 'e2e-limit: limit 20, the add sweep does not trim thirteen cards');
      eq((await run(gurl, ['apply', '-'], JSON.stringify({ ops: [{ op: 'add', title: 'Twenty last', column: 'done' }] }))).code, 0,
        'e2e-limit: apply with limit 20');
      eq(doneTitles().length, 14, 'e2e-limit: limit 20, the apply sweep does not trim fourteen cards');
    } finally {
      gproc.kill('SIGKILL');
      rmSync(gdir, { recursive: true, force: true });
    }
  }

  // ── An mtime of the wrong type is rejected in the HTTP layer ──
  // The type checks for the other optional fields are in create-card-test.ts, against the
  // cores. `mtime` is read by the HTTP layer.
  {
    // Its own card, created through POST, so the block does not depend on an earlier one.
    const baseAnswer = await fetch(`${url}/api/cards/E2E`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ column: 'backlog', title: 'Mtime test base' }),
    });
    eq(baseAnswer.status, 200, 'e2e-type: base card created');
    const baseId = (await baseAnswer.json()).created.id;

    // A wrong type here switches off a protection instead of dropping a value: the difference
    // to an ISO string is NaN, `NaN > 1` is false, and the 409 is skipped. A client that
    // believes it is protected against simultaneous writes would not be.
    for (const [name, value] of [['ISO string', '2026-08-06T09:12:00Z'], ['array', []], ['object', {}], ['boolean', true]]) {
      const post = await fetch(`${url}/api/cards/E2E`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ column: 'backlog', title: `Mtime test ${name}`, mtime: value }),
      });
      eq(post.status, 400, `e2e-type: POST mtime=${name} gives 400 (would otherwise silence the conflict check)`);
      const patch = await fetch(`${url}/api/cards/E2E/${encodeURIComponent(baseId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ size: 'S', mtime: value }),
      });
      eq(patch.status, 400, `e2e-type: PATCH mtime=${name} gives 400`);
    }
    // CONTROL: a valid mtime must still let the right write through and give 409 on a
    // conflict.
    const brd = await (await fetch(`${url}/api/board/E2E`)).json();
    const rightMtime = await fetch(`${url}/api/cards/E2E/${encodeURIComponent(baseId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ size: 'L', mtime: brd.mtime }),
    });
    eq(rightMtime.status, 200, 'e2e-type: CONTROL the right mtime goes through');
    const wrongMtime = await fetch(`${url}/api/cards/E2E/${encodeURIComponent(baseId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ size: 'S', mtime: 1 }),
    });
    eq(wrongMtime.status, 409, 'e2e-type: CONTROL a stale mtime still gives 409');

    // `PUT /api/board` rewrites the whole layout, so losing the conflict check does the most
    // damage there.
    const brd0 = await (await fetch(`${url}/api/board/E2E`)).json();
    for (const [name, value] of [['ISO string', '2026-08-06T09:12:00Z'], ['object', {}]]) {
      const put = await fetch(`${url}/api/board/E2E`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ columns: brd0.columns, mtime: value }),
      });
      eq(put.status, 400, `e2e-type: PUT board mtime=${name} gives 400 (would otherwise rewrite the whole layout)`);
    }
    // CONTROL: board.put deliberately has no exception for the CLI, so a stale number still
    // gives 409.
    const putOld = await fetch(`${url}/api/board/E2E`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' },
      body: JSON.stringify({ columns: brd0.columns, mtime: 1 }),
    });
    eq(putOld.status, 409, 'e2e-type: CONTROL board.put gives 409 for the CLI too (no exception there)');
  }

  // ── PUT /api/board: a layout that loses or duplicates cards is not written ──
  // The rule itself is tested in unit-test.ts (checkBoardLayout); this checks that the route
  // asks it and that nothing reaches the disk. The block creates its own cards.
  {
    const post = async (title: string) => (await (await fetch(`${url}/api/cards/E2E`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ column: 'backlog', title }),
    })).json()).created.id;
    const oneId = await post('Layout test one');
    const twoId = await post('Layout test two');
    const board = await (await fetch(`${url}/api/board/E2E`)).json();
    const whole = () => board.columns.map(c => ({ id: c.id, cards: c.cards.map(x => ({ id: x.id })) }));
    const put = (columns: unknown, mtime = statSync(planPath).mtimeMs) => fetch(`${url}/api/board/E2E`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mtime, columns }),
    });
    const without = (id: string) => whole().map(c => ({ ...c, cards: c.cards.filter(x => x.id !== id) }));
    const cases: [string, unknown, string][] = [
      ['a card is missing', without(oneId), oneId],
      ['a card appears twice', whole().map(c => (c.id === 'doing' ? { ...c, cards: [...c.cards, { id: twoId }] } : c)), twoId],
      ['the card is under a column id that is not in the file', [...without(oneId), { id: 'no-such', cards: [{ id: oneId }] }], 'no-such'],
    ];
    for (const [name, columns, pointsTo] of cases) {
      const before = plan();
      const r = await put(columns);
      const body = await r.json().catch(() => ({}));
      eq([r.status, plan() === before], [400, true], `e2e-layout: ${name}, 400 and the file is untouched`);
      truthy(typeof body.error === 'string' && body.error.includes(pointsTo), `e2e-layout: ${name}, the error points out ${pointsTo} (${body.error})`);
    }
    // CONTROL: a complete layout where the two cards change places is written.
    const changed = whole().map(c => ({ ...c, cards: c.cards.map(x => (x.id === oneId ? { id: twoId } : x.id === twoId ? { id: oneId } : x)) }));
    const order = () => parsePlan(plan()).columns.flatMap(c => c.cards).filter(x => x.id === oneId || x.id === twoId).map(x => x.title);
    const orderBefore = order();
    const ok = await put(changed);
    eq([ok.status, order()], [200, [...orderBefore].reverse()], 'e2e-layout: CONTROL a complete layout is written, and the two cards have changed places');
  }

  // ── A body that starts like structure, from the CLI to the file and back ──
  // Without escaping, `--body "### x"` would split the card in two, and `--prepend-body "-
  // **Typ:** x"` would give it a field. The cores are tested in create-card-test.ts.
  {
    const body = '### Heading in the body';
    const all = () => parsePlan(plan()).columns.flatMap(c => c.cards);
    const countBefore = all().length;
    const add = await run(url, ['add', 'Structure test', '--column', 'backlog', '--body', body]);
    eq(add.code, 0, 'e2e-structure: CONTROL add exits 0');
    const newCard = all().find(c => c.title === 'Structure test');
    eq([all().length - countBefore, newCard?.description, newCard?.isHeader], [1, body, false],
      'e2e-structure: exactly one card was added, with the body as it was written');
    truthy(plan().includes('\n### Structure test\n&#35;## Heading in the body\n'), 'e2e-structure: in the file the first character of the body is an entity');
    const newId = newCard?.id ?? 'missing';
    const show = await run(url, ['show', newId, '--json']);
    eq(show.code === 0 && JSON.parse(show.out).body, body, 'e2e-structure: wahss show gives back what was written');

    const pre = await run(url, ['edit', newId, '--prepend-body', '- **Typ:** tray']);
    eq(pre.code, 0, 'e2e-structure: CONTROL prepend-body exits 0');
    const after = await run(url, ['show', newId, '--json']);
    const shown = after.code === 0 ? JSON.parse(after.out) : {};
    eq([shown.body, shown.type, all().length - countBefore], [`- **Typ:** tray<br><br>${body}`, null, 1],
      'e2e-structure: a prepended field line comes first in the body, sets no field and splits no card');
  }

  // ── The side-effect table in docs/api.md matches real responses ──
  // A client cannot see that it ignores a field, so the table is checked against real
  // responses, not against another list that could drift as well. Both directions: every
  // documented field is seen in a real response, and every field in a real response beyond the
  // basic ones is in the table.
  {
    const apiMd = readFileSync(publicDoc('docs/api.md'), 'utf8');
    // Only the table under that heading: api.md has other tables. If the heading is missing,
    // the size check below fails instead of the wrong table being measured.
    const part = apiMd.split(/^## /m).find(s => s.startsWith('What else a write can do')) || '';
    // The names are first in the table's first column, as `` `name[]` `` or `` `name` ``. Only
    // the first name on each row counts: top-level keys are compared.
    const documented = new Set(
      [...part.matchAll(/^\| `([^`]+)`/gm)].map(m => m[1].replace(/\[\]$/, ''))
    );
    truthy(documented.size >= 4,
      `api.md: the side-effect table could be parsed (${documented.size} fields)`);

    // Keys that belong to every response's basic form and need no row in the table.
    const CORE_KEYS = new Set(['project', 'path', 'mtime', 'writer', 'card', 'columns', 'ok']);

    // The exceptions are listed both here and in api.md, and must be the same. Otherwise a
    // field could be added here and its row removed, and neither direction would see it. Line
    // breaks are flattened first, since the sentence wraps in the markdown. If it does not
    // match at all, the list is empty and the assertion fails.
    const exceptionsSentence = (part.replace(/\n/g, ' ')
      .match(/Every answer also has some of[^.]*\./) || [''])[0];
    const documentedExceptions = [...exceptionsSentence.matchAll(/`([^`]+)`/g)].map(m => m[1]);
    eq(documentedExceptions.slice().sort(), [...CORE_KEYS].sort(),
      'api.md: the list of exceptions in the text is identical to CORE_KEYS in the test');
    const observed = new Set<string>();
    const noteAnswer = (json) => {
      for (const k of Object.keys(json || {})) {
        if (!CORE_KEYS.has(k)) observed.add(k);
      }
    };

    const post = (p, body) => fetch(`${url}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(r => r.json());
    const patch = (id, body) => fetch(`${url}/api/cards/E2E/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(r => r.json());

    // notices[], from a long body that shrinks below half.
    const long = 'x'.repeat(400);
    const created = await post('/api/cards/E2E', {
      column: 'backlog', title: 'Side effect test notices', description: long,
    });
    noteAnswer(created);
    const noticeAnswer = await patch(id('side-effect-test-notices'), { description: 'card' });
    noteAnswer(noticeAnswer);
    truthy(Array.isArray(noticeAnswer.notices) && noticeAnswer.notices.length > 0,
      'api.md: notices[] was produced by a body that shrank drastically');

    // previousId is gone, since a title edit keeps the id. The response is still recorded, so
    // the second direction below fails if the field comes back undocumented.
    const beforeId = id('side-effect-test-notices');
    const changeAnswer = await patch(beforeId, { title: 'Side effect test renamed' });
    noteAnswer(changeAnswer);
    eq(changeAnswer.card && changeAnswer.card.id, beforeId, 'api.md: the response to a title edit carries the same id as before');
    eq('previousId' in changeAnswer, false, 'api.md: previousId is no longer sent');

    // results[], from an apply batch.
    const applyAnswer = await post('/api/apply/E2E', {
      ops: [{ op: 'add', title: 'Side effect test apply', column: 'backlog' }],
    });
    noteAnswer(applyAnswer);
    truthy(Array.isArray(applyAnswer.results),
      'api.md: results[] was seen in an apply response');
    // A dry run has fields of its own, `check` and `wouldArchive`.
    const checkAnswer = await post('/api/apply/E2E', {
      ops: [{ op: 'add', title: 'Side effect test check', column: 'backlog' }], check: true,
    });
    noteAnswer(checkAnswer);
    eq([checkAnswer.check, Array.isArray(checkAnswer.wouldArchive)], [true, true],
      'api.md: check and wouldArchive[] were seen in a dry-run response');

    // archived[] is returned by every write that can create or move cards, empty when nothing
    // was archived. The auto-archive blocks above check that it is filled.
    truthy(observed.has('archived'),
      'api.md: archived[] was seen as a response key');

    // The other write paths, so that a new undocumented field in one of their responses is
    // caught too.
    const createAnswer = await post('/api/cards/E2E', { title: 'Side effect test create', column: 'backlog' });
    noteAnswer(createAnswer);
    truthy(observed.has('created'),
      'api.md: created was seen in the POST cards response');

    const archivedId = id('side-effect-test-apply');
    noteAnswer(await post(`/api/cards/E2E/${encodeURIComponent(archivedId)}/archive`, {}));

    const deletedId = createAnswer.created && createAnswer.created.id;
    truthy(typeof deletedId === 'string', 'api.md: POST cards returned an id to delete');
    if (deletedId) {
      noteAnswer(await fetch(`${url}/api/cards/E2E/${encodeURIComponent(deletedId)}`, {
        method: 'DELETE',
      }).then(r => r.json()));
    }

    // First direction: the document must not claim fields that do not exist.
    const claimed = [...documented].filter(f => !observed.has(f));
    eq(claimed, [],
      'api.md: every documented side-effect field was seen in a real response');

    // Second direction: a field the server sends that nobody documented.
    const undocumented = [...observed].filter(f => !documented.has(f));
    eq(undocumented, [],
      'api.md: every side-effect field the server sends is in the table');
  }

  // ── emptiedSections: headings the write emptied ──
  // A column of its own with its own headings, removed again at the end, so no other block has
  // cards under them. One assertion per route, comparing the whole list.
  {
    const json = (method, p, body?) => fetch(`${url}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).then(r => r.json());
    eq((await fetch(`${url}/api/columns/E2E`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ columnId: 'discovery' }),
    })).status, 200, 'e2e-emptied: CONTROL the discovery column was added for the fixture');
    const headings = ['Clear test empty', 'Clear test P', 'Clear test R', 'Clear test D', 'Clear test B', 'Clear test A', 'Clear test end'];
    for (const t of headings) {
      await run(url, ['header', 'add', t, '--column', 'discovery', '--position', 'last']);
    }
    const cardId: Record<string, string> = {};
    for (const s of ['P', 'R', 'D', 'B', 'A']) {
      const r = await run(url, ['add', `Clear card ${s}`, '--column', 'discovery', '--section', `Clear test ${s}`, '--no-related']);
      cardId[s] = r.out.split('\t')[0];
    }
    const empty = answer => (answer.emptiedSections || []).map(h => h.title);
    // CONTROL that the fixture is as intended: each card under its heading.
    {
      const b = await json('GET', '/api/board/E2E');
      const disc = (b.columns.find(c => c.id === 'discovery') || { cards: [] }).cards.map(c => c.title);
      eq(disc, ['Clear test empty', 'Clear test P', 'Clear card P', 'Clear test R', 'Clear card R', 'Clear test D', 'Clear card D',
        'Clear test B', 'Clear card B', 'Clear test A', 'Clear card A', 'Clear test end'],
      'e2e-emptied: CONTROL the fixture has a card under every heading except empty and end');
    }

    eq(empty(await json('PATCH', `/api/cards/E2E/${encodeURIComponent(cardId.P)}`, { column: 'doing' })),
      ['Clear test P'], 'e2e-emptied: the PATCH move carries the heading it emptied, not the one that was already empty');
    eq(empty(await json('POST', `/api/cards/E2E/${encodeURIComponent(cardId.R)}/archive`, {})),
      ['Clear test R'], 'e2e-emptied: archive carries the heading it emptied');
    eq(empty(await json('DELETE', `/api/cards/E2E/${encodeURIComponent(cardId.D)}`)),
      ['Clear test D'], 'e2e-emptied: DELETE carries the heading it emptied');
    const dry = await json('POST', '/api/apply/E2E', { ops: [{ op: 'move', id: cardId.B, column: 'doing' }], check: true });
    eq('emptiedSections' in dry, false, 'e2e-emptied: a dry run carries no such field');
    eq(empty(await json('POST', '/api/apply/E2E', { ops: [{ op: 'move', id: cardId.B, column: 'doing' }] })),
      ['Clear test B'], 'e2e-emptied: apply carries the heading it emptied');

    // Through the CLI: warn once, when the write emptied the heading.
    const move = await run(url, ['move', cardId.A, 'doing']);
    eq(move.code, 0, 'e2e-emptied: wahss move exits 0');
    eq((move.err.match(/"Clear test A"/g) || []).length, 1, 'e2e-emptied: move mentions the heading it emptied exactly once');
    eq(/Clear test (empty|P|R|D|B)"/.test(move.err), false,
      'e2e-emptied: move does not mention headings that were already empty');
    // One more move: a warning about every empty heading would come again here.
    const next = await run(url, ['move', cardId.A, 'review']);
    eq(next.code, 0, 'e2e-emptied: the next write exits 0');
    eq(/section heading/.test(next.err), false, 'e2e-emptied: the next write repeats no heading warning');

    // Clean up after the assertions: the cards, the headings and the column.
    for (const s of ['P', 'B', 'A']) await json('DELETE', `/api/cards/E2E/${encodeURIComponent(cardId[s])}`);
    const b = await json('GET', '/api/board/E2E');
    for (const c of (b.columns.find(k => k.id === 'discovery') || { cards: [] }).cards) {
      await json('DELETE', `/api/cards/E2E/${encodeURIComponent(c.id)}`);
    }
    eq((await fetch(`${url}/api/columns/E2E/discovery`, { method: 'DELETE' })).status, 200,
      'e2e-emptied: CONTROL the fixture column was cleaned up');
  }


  // ── Moving a section from the CLI: `wahss move h:ID COLUMN --with-cards` ──
  // The whole section moves: the heading and the cards under it, up to the next heading or the
  // end of the column. Cards outside the section stay. Without the flag the heading moves
  // alone; that has its own block below.
  {
    // From Backlog to Waiting, which the sweep of CLI flags above has added.
    const h = await run(url, ['header', 'add', 'Movable section', '--column', 'backlog', '--position', 'last']);
    eq(h.code, 0, 'e2e-section: CONTROL the heading could be created');
    await run(url, ['add', 'Section card one', '--column', 'backlog', '--section', 'Movable section']);
    await run(url, ['add', 'Section card two', '--column', 'backlog', '--section', 'Movable section']);
    await run(url, ['header', 'add', 'Remaining section', '--column', 'backlog', '--position', 'last']);
    await run(url, ['add', 'Should stay', '--column', 'backlog', '--section', 'Remaining section']);

    const countBefore = (plan().match(/^#{3,4} /gm) || []).length;
    const headingLineBefore = plan().split('\n').find(l => l.trim() === '### Movable section');
    truthy(headingLineBefore !== undefined, 'e2e-section: CONTROL the heading exists before the move');

    const r = await run(url, ['move', hid('movable-section'), 'waiting', '--position', 'first', '--with-cards']);
    eq(r.code, 0, 'e2e-section: moving a heading between columns exits 0');

    // Order in the file is the placement, so compare indexes: a card can be in the file and
    // still be in the wrong column.
    const waitingPos = at('\n## Waiting\n');
    const later = plan().slice(waitingPos);
    const left = plan().slice(0, waitingPos);
    truthy(/### Movable section/.test(later), 'e2e-section: the heading is in the target column');
    truthy(/### Section card one/.test(later) && /### Section card two/.test(later),
      'e2e-section: both cards under the heading came along');
    truthy(/### Remaining section/.test(left) && /### Should stay/.test(left),
      'e2e-section: the next section and its card stay, nothing swept along');

    // The heading must not turn into a card. A field line such as Started would do that at the
    // next parse, so compare bytes.
    const headingLineAfter = plan().split('\n').find(l => l.trim() === '### Movable section');
    eq(headingLineAfter, headingLineBefore, 'e2e-section: the heading line is byte-identical after a column move');

    // CONTROL: no card disappeared or doubled. Counted over the whole file: a count per column
    // would miss a card that ended up in both.
    eq((plan().match(/^#{3,4} /gm) || []).length, countBefore,
      'e2e-section: CONTROL as many cards in the file after as before');

    // `--section` on a heading still gives 400: sections do not nest.
    const n = await run(url, ['move', hid('movable-section'), 'waiting', '--section', 'Remaining section']);
    eq(n.code, 1, 'e2e-section: --section on a heading still exits 1');
    // Requires this error's own wording; a looser match would also accept the "section not
    // found" error.
    truthy(/heading/.test(n.err) && /position/.test(n.err),
      'e2e-section: the error says that a section cannot be inside a section');

    // A move to Doing, the only column where `applyMoveSideEffects` writes something
    // (Started). Elsewhere the file is the same with or without the exception for headings.
    const headingBeforeDoing = plan().split('\n').find(l => l.trim() === '### Movable section');
    // Last, since Doing has loose cards at the top.
    const d = await run(url, ['move', hid('movable-section'), 'doing', '--position', 'last', '--with-cards']);
    eq(d.code, 0, 'e2e-section: moving a section to doing exits 0');
    const headingAfterDoing = plan().split('\n').find(l => l.trim() === '### Movable section');
    eq(headingAfterDoing, headingBeforeDoing,
      'e2e-section: the heading line is unchanged by a move to doing');

    // The line above is not enough: Started would go on a new line, leaving the heading line
    // identical while the heading has become a card. So check what it is read as: `list` marks
    // a heading with `--- `, and looks it up through the parser, like the board.
    const lst = await run(url, ['list', '--column', 'doing']);
    const movableId = hid('movable-section');
    truthy(lst.out.includes(`${movableId}\t--- Movable section`),
      'e2e-section: still listed as a heading after the move to doing (not degraded to a card)');
    // And in the file: no field line under the heading except its Id, which does not count as
    // metadata.
    const afterHeading = plan().split('\n');
    const rIdx = afterHeading.findIndex(l => l.trim() === '### Movable section');
    const blockLines = [];
    for (let i = rIdx + 1; rIdx >= 0 && i < afterHeading.length && !/^#{2,4} /.test(afterHeading[i]); i++) blockLines.push(afterHeading[i]);
    truthy(rIdx >= 0 && !blockLines.some(l => /^\s*-\s+\*\*(?!Id:)[^:*]+:\*\*/.test(l)),
      'e2e-section: no field line was put under the heading');
    // CONTROL that the side effect is on in this move, or the line above measures a column
    // where nothing is written.
    const doingBlock = plan().slice(at('\n## Doing\n'), at('\n## Review\n'));
    truthy(/### Section card one[\s\S]*?- \*\*Started:\*\*/.test(doingBlock),
      'e2e-section: CONTROL the cards under the heading did get Started, so the side effect was on');

    // ── Where it lands, not only that it moves ──
    // Every move above uses `--position first`. This covers `last` and the default, in
    // Waiting, a column this block sets up itself: one that earlier tests have filled would
    // tie the assertions to their leftovers instead of to the rule.
    await run(url, ['add', 'Anchor first in waiting', '--column', 'waiting', '--position', 'first']);
    await run(url, ['header', 'add', 'Waiting-section', '--column', 'waiting', '--position', 'last']);

    const lastRes = await run(url, ['move', hid('movable-section'), 'waiting', '--position', 'last', '--with-cards']);
    eq(lastRes.code, 0, 'e2e-section: --position last exits 0');
    {
      const w = plan().slice(at('\n## Waiting\n'));
      const anchorAt = w.indexOf('### Anchor first in waiting');
      const waitingSection = w.indexOf('### Waiting-section');
      const heading = w.indexOf('### Movable section');
      truthy(anchorAt >= 0 && waitingSection >= 0 && heading >= 0,
        'e2e-section: CONTROL all three are in waiting');
      truthy(heading > anchorAt && heading > waitingSection,
        'e2e-section: --position last put the section last, after both the anchor and the existing heading');
      truthy(w.indexOf('### Section card one') > heading && w.indexOf('### Section card two') > heading,
        'e2e-section: CONTROL the cards come after their heading, not before');
    }

    // The default for Waiting is before the first heading, not the top.
    await run(url, ['move', hid('movable-section'), 'backlog', '--position', 'last', '--with-cards']);
    const defRes = await run(url, ['move', hid('movable-section'), 'waiting', '--with-cards']);
    eq(defRes.code, 0, 'e2e-section: a move without --position exits 0');
    {
      const w = plan().slice(at('\n## Waiting\n'));
      const anchorAt = w.indexOf('### Anchor first in waiting');
      const waitingSection = w.indexOf('### Waiting-section');
      const heading = w.indexOf('### Movable section');
      truthy(heading > anchorAt,
        'e2e-section: the default put the section after the loose cards, not at the top');
      truthy(heading < waitingSection,
        'e2e-section: ...and before the first heading, as the column\'s rule says');
    }

    // Within the same column: the heading must not move alone and leave its cards behind.
    {
      const sc = await run(url, ['move', hid('movable-section'), 'waiting', '--position', 'last', '--with-cards']);
      eq(sc.code, 0, 'e2e-section: repositioning within the column exits 0');
      const w = plan().slice(at('\n## Waiting\n'));
      const headingIdx = w.indexOf('### Movable section');
      const cardIdx = w.indexOf('### Section card one');
      const waitingSection = w.indexOf('### Waiting-section');
      truthy(cardIdx > headingIdx,
        'e2e-section: within the column, the cards came along with the heading');
      truthy(headingIdx > waitingSection && waitingSection >= 0,
        'e2e-section: within the column, --position last put the section below the other one');
      // No unrelated card may end up between the heading and its first card.
      const middle = w.slice(headingIdx, cardIdx);
      eq((middle.match(/^### /gm) || []).length, 1,
        'e2e-section: no foreign card got in between the heading and its cards');
    }

    // Within the same column, to a position after the section: tells "count against the list
    // without the section" from "count against the whole list", since the same index then
    // points at different headings. The position must also be a valid section boundary, or
    // `snapToSectionSlot` moves it and the test measures the snapping instead. In a column of
    // its own.
    {
      // A section of its own too: the one above has no heading after it in Waiting and has
      // taken in unrelated cards.
      await run(url, ['column', 'add', 'later']);
      await run(url, ['add', 'L-card A', '--column', 'later', '--position', 'first']);
      await run(url, ['header', 'add', 'L-section-1', '--column', 'later', '--position', 'last']);
      await run(url, ['add', 'L-card-s1', '--column', 'later', '--section', 'L-section-1']);
      await run(url, ['header', 'add', 'L-section-2', '--column', 'later', '--position', 'last']);
      await run(url, ['add', 'L-card-s2', '--column', 'later', '--section', 'L-section-2']);
      await run(url, ['header', 'add', 'L-move', '--column', 'later', '--position', '2']);
      await run(url, ['add', 'L-move-card', '--column', 'later', '--section', 'L-move']);

      const lines = () => (plan().slice(at('\n## Later\n')).match(/^### .+$/gm) || []).map(r => r.slice(4));
      eq(lines(), ['L-card A', 'L-move', 'L-move-card', 'L-section-1', 'L-card-s1', 'L-section-2', 'L-card-s2'],
        'e2e-section: CONTROL the starting point is set up as intended');

      // `--position 4` is index 3. Without the section, the list is [L-card A, L-section-1,
      // L-card-s1, L-section-2, L-card-s2] and index 3 is L-section-2, a valid boundary.
      // Against the whole list it would be L-section-1, the wrong heading.
      const r3 = await run(url, ['move', hid('l-move'), 'later', '--position', '4', '--with-cards']);
      eq(r3.code, 0, 'e2e-section: within the column to position 4 exits 0');
      eq(lines(), ['L-card A', 'L-section-1', 'L-card-s1', 'L-move', 'L-move-card', 'L-section-2', 'L-card-s2'],
        'e2e-section: within the column, it landed where asked (after L-section-1), not at the wrong heading or silently last');

      // Remove the column again: the timestamp block below runs `column add later` and would
      // fail if it existed.
      for (const dying of ['l-card-a', 'l-card-s1', 'l-card-s2', 'l-move-card']) await run(url, ['delete', id(dying)]);
      await run(url, ['delete', hid('l-section-1')]);
      await run(url, ['delete', hid('l-section-2')]);
      await run(url, ['delete', hid('l-move')]);
      const cleared = await run(url, ['column', 'delete', 'later']);
      eq(cleared.code, 0, 'e2e-section: CONTROL the test column could be removed (or the next block fails)');
    }
  }

  // ── --position into an existing section in the target column ──
  // With [A, H:Y, y1, y2] in the target, a raw index 3 would put the moved section between y1
  // and y2, and y2 would silently become part of it. The section already in the target must
  // stay whole.
  {
    await run(url, ['column', 'add', 'later']);
    // A loose card A, then one heading Y that runs to the end of the column.
    await run(url, ['add', 'Snap-A', '--column', 'later', '--position', 'first']);
    await run(url, ['header', 'add', 'Snap-Y', '--column', 'later', '--position', 'last']);
    await run(url, ['add', 'Snap-y1', '--column', 'later', '--section', 'Snap-Y']);
    await run(url, ['add', 'Snap-y2', '--column', 'later', '--section', 'Snap-Y']);

    const lines = () => (plan().slice(at('\n## Later\n')).match(/^### .+$/gm) || []).map(r => r.slice(4));
    eq(lines(), ['Snap-A', 'Snap-Y', 'Snap-y1', 'Snap-y2'],
      'e2e-snap: CONTROL the target column is set up');

    // The section to move in: a heading with a card in Backlog.
    await run(url, ['header', 'add', 'Snap-X', '--column', 'backlog', '--position', 'last']);
    await run(url, ['add', 'Snap-x1', '--column', 'backlog', '--section', 'Snap-X']);

    // `--position 4` is index 3, right before Snap-y2 and so in the middle of section Y.
    const r = await run(url, ['move', hid('snap-x'), 'later', '--position', '4', '--with-cards']);
    eq(r.code, 0, 'e2e-snap: a move to a position inside an existing section exits 0 (snaps, no 400)');

    // Section Y must not be split: its heading is followed directly by both its cards.
    const later = plan().slice(at('\n## Later\n'));
    const yStart = later.indexOf('### Snap-Y');
    const betweenYandY2 = later.slice(yStart, later.indexOf('### Snap-y2'));
    eq((betweenYandY2.match(/^### /gm) || []).length, 2,
      'e2e-snap: section Y is whole, only its heading and y1 are between Y and y2');

    // The nearest valid slot below index 3 is before Y, after the loose card A (sectionSlots
    // in section-move.ts). A stays loose.
    eq(lines(), ['Snap-A', 'Snap-X', 'Snap-x1', 'Snap-Y', 'Snap-y1', 'Snap-y2'],
      'e2e-snap: snapped down to the nearest valid slot (before Y, after the loose card), never past the requested index');

    // Take the fixture down.
    for (const dying of ['snap-a', 'snap-x1', 'snap-y1', 'snap-y2']) await run(url, ['delete', id(dying)]);
    await run(url, ['delete', hid('snap-x')]);
    await run(url, ['delete', hid('snap-y')]);
    const cleared = await run(url, ['column', 'delete', 'later']);
    eq(cleared.code, 0, 'e2e-snap: CONTROL the test column could be removed (or the next block fails)');
  }

  // ── Moving a section without a position never takes over loose cards ──
  // The default for doing, review and done is the top. For a section that would make the loose
  // cards there part of it, silently. So the default lands before the first heading, or last
  // in a column without headings; an explicit first is refused (heading-cards-test.ts). Checked
  // through the parser: a card is loose if no heading comes before it in the column.
  {
    const column = colId => parsePlan(readFileSync(planPath, 'utf8')).columns.find(c => c.id === colId).cards;
    const dissolved = (colId, title) => {
      const card = column(colId);
      const i = card.findIndex(c => c.title === title);
      return i >= 0 && !card.slice(0, i).some(c => c.isHeader);
    };
    const follows = (colId, heading, title) => {
      const card = column(colId);
      const h = card.findIndex(c => c.isHeader && c.title === heading);
      const i = card.findIndex(c => c.title === title);
      return h >= 0 && i > h && !card.slice(h + 1, i).some(c => c.isHeader);
    };
    const section = async (title, cardTitle) => {
      await run(url, ['header', 'add', title, '--column', 'backlog', '--position', 'last']);
      await run(url, ['add', cardTitle, '--column', 'backlog', '--section', title]);
    };

    // (1) Doing with two loose cards on top and a heading below them.
    await run(url, ['header', 'add', 'Def-anchor', '--column', 'doing', '--position', 'first']);
    await run(url, ['add', 'Def-loose two', '--column', 'doing', '--position', 'first']);
    await run(url, ['add', 'Def-loose one', '--column', 'doing', '--position', 'first']);
    truthy(dissolved('doing', 'Def-loose one') && dissolved('doing', 'Def-loose two'),
      'e2e-default: CONTROL the two cards are loose at the top of doing before the move');
    await section('Def-section', 'Def-section-card');

    const r = await run(url, ['move', hid('def-section'), 'doing', '--with-cards']);
    eq(r.code, 0, 'e2e-default: moving a section to doing without a position exits 0');
    truthy(dissolved('doing', 'Def-loose one') && dissolved('doing', 'Def-loose two'),
      'e2e-default: the loose cards are still loose, the heading did not take them over');
    truthy(follows('doing', 'Def-section', 'Def-section-card'),
      'e2e-default: CONTROL the section arrived whole');
    {
      const card = column('doing');
      eq(card[card.findIndex(c => c.title === 'Def-section-card') + 1]?.title, 'Def-anchor',
        'e2e-default: the section landed right before the first heading');
    }

    // (2) An explicit first in the same column would take the loose cards, and is refused.
    await run(url, ['move', hid('def-section'), 'backlog', '--position', 'last', '--with-cards']);
    const f = await run(url, ['move', hid('def-section'), 'doing', '--position', 'first', '--with-cards']);
    eq(f.code, 1, 'e2e-default: explicit --position first over loose cards exits 1');
    truthy(dissolved('doing', 'Def-loose one') && dissolved('doing', 'Def-loose two') && follows('backlog', 'Def-section', 'Def-section-card'),
      'e2e-default: nothing has moved, and the loose cards are still loose');

    for (const t of ['def-loose-one', 'def-loose-two', 'def-section-card']) await run(url, ['delete', id(t)]);
    await run(url, ['delete', hid('def-section')]);
    await run(url, ['delete', hid('def-anchor')]);

    // (3) A column without headings but with loose cards, where the rule is the top: last. The
    // control checks that no heading is left in Doing.
    truthy(!column('doing').some(c => c.isHeader),
      'e2e-default: CONTROL doing has no headings at this point');
    await run(url, ['add', 'Def-doing-loose', '--column', 'doing', '--position', 'first']);
    await section('Def-last', 'Def-last-card');
    const s = await run(url, ['move', hid('def-last'), 'doing', '--with-cards']);
    eq(s.code, 0, 'e2e-default: moving a section to a column without headings exits 0');
    truthy(dissolved('doing', 'Def-doing-loose'),
      'e2e-default: without headings the section does not take over the loose cards');
    {
      const card = column('doing');
      eq(card.slice(-2).map(c => c.title), ['Def-last', 'Def-last-card'],
        'e2e-default: without headings the section landed last in the column');
    }
    await run(url, ['delete', id('def-doing-loose')]);
    await run(url, ['delete', id('def-last-card')]);
    await run(url, ['delete', hid('def-last')]);
  }

  // ── Moving a heading without --with-cards moves only the heading ──
  // That is what `move` means for every other id. Three things: the heading moves, its cards
  // stay, and the output says how many cards were left and where they now belong, so it never
  // happens silently.
  {
    await run(url, ['header', 'add', 'Lone-move', '--column', 'backlog', '--position', 'last']);
    await run(url, ['add', 'Stays one', '--column', 'backlog', '--section', 'Lone-move']);
    await run(url, ['add', 'Stays two', '--column', 'backlog', '--section', 'Lone-move']);

    // CONTROL: the cards must be under the heading, or there is nothing to leave behind.
    truthy(at('### Lone-move') < at('### Stays one')
      && at('### Stays one') < at('### Stays two'),
      'e2e-alone: CONTROL the fixture has two cards under the heading');

    // A heading that has cards may not take over others, so these moves go to places where it
    // takes none. The same moves to the top, where there are cards, are refused.
    const refused = (code: number | null, error: string, expected: number, before: string, what: string) => {
      eq(code, expected, `e2e-alone: ${what} over other cards is refused`);
      truthy(/has cards of its own, and would take over/.test(error), `e2e-alone: ...and says why (${error})`);
      eq(plan(), before, 'e2e-alone: ...and the file is untouched');
    };
    const loneFirst = plan();
    const first = await runNoProject(url,
      ['move', hid('lone-move'), 'review', '--position', 'first', '--project', 'E2E']);
    refused(first.code, first.err, 1, loneFirst, 'moving it to another column');

    const backlogBefore = at('\n## Backlog\n');
    const r = await runNoProject(url,
      ['move', hid('lone-move'), 'review', '--position', 'last', '--project', 'E2E']);
    eq(r.code, 0, 'e2e-alone: moving a heading without --with-cards exits 0');

    const reviewPos = at('\n## Review\n');
    truthy(at('### Lone-move') > reviewPos, 'e2e-alone: the heading moved to review');
    // The cards should still be in Backlog, measured against the column boundaries.
    truthy(at('### Stays one') > backlogBefore && at('### Stays one') < reviewPos,
      'e2e-alone: card one stayed in backlog');
    truthy(at('### Stays two') > backlogBefore && at('### Stays two') < reviewPos,
      'e2e-alone: card two stayed in backlog');

    // The notice must give the number of cards and the flag, not only be there.
    truthy(/2 cards were under the heading and did NOT move/.test(r.err),
      'e2e-alone: the notice gives the number of cards that stayed');
    truthy(/--with-cards/.test(r.err),
      'e2e-alone: ...and points to the flag that takes them along');

    // Counter-check: with the flag there is no such notice. The heading needs a card for that.
    await run(url, ['add', 'Comes along', '--column', 'review', '--section', 'Lone-move']);
    const withDate = await runNoProject(url,
      ['move', hid('lone-move'), 'backlog', '--position', 'last', '--project', 'E2E', '--with-cards']);
    eq(withDate.code, 0, 'e2e-alone: CONTROL moving the group back exits 0');
    truthy(!/did NOT move/.test(withDate.err),
      'e2e-alone: no notice about cards left behind when --with-cards was given');
    truthy(at('### Comes along') > at('### Lone-move') && at('### Comes along') < at('\n## Review\n'),
      'e2e-alone: CONTROL the card came along');
    await run(url, ['delete', id('comes-along')]);

    // Within the same column without the flag. Only here do before and after differ, so only
    // here does it show if the notice counts from the state before the move.
    {
      await run(url, ['header', 'add', 'Neighbour heading', '--column', 'review', '--position', 'last']);
      await run(url, ['add', 'Neighbour card', '--column', 'review', '--section', 'Neighbour heading']);
      await run(url, ['header', 'add', 'Same-column', '--column', 'review', '--position', 'last']);
      await run(url, ['add', 'Same card one', '--column', 'review', '--section', 'Same-column']);
      await run(url, ['add', 'Same card two', '--column', 'review', '--section', 'Same-column']);

      truthy(at('### Neighbour heading') < at('### Same-column')
        && at('### Same-column') < at('### Same card one'),
        'e2e-alone: CONTROL the same-column fixture is set up as intended');

      // Move Same-column up past Neighbour heading. Its two cards stay and end up under Neighbour heading.
      // The place right above Neighbour heading, where no cards are taken.
      const review = () => parsePlan(plan()).columns.find(c => c.id === 'review')!.cards.map(c => c.id);
      const above = String(review().indexOf(hid('neighbour-heading')) + 1);
      const beforeSame = plan();
      const top = await run(url, ['move', hid('same-column'), 'review', '--position', 'first']);
      refused(top.code, top.err, 1, beforeSame, 'moving it within the column');
      // A heading that is there already is never refused, also when it has cards.
      const still = await run(url, ['move', hid('same-column'), 'review', '--position', String(review().indexOf(hid('same-column')) + 1)]);
      eq([still.code, /did NOT move|take over/.test(still.err), plan() === beforeSame], [0, false, true],
        'e2e-alone: a no-op move of a heading with cards exits 0 and changes nothing');
      const sc = await run(url, ['move', hid('same-column'), 'review', '--position', above]);
      eq(sc.code, 0, 'e2e-alone: moving a heading within the column without the flag exits 0');
      truthy(at('### Same-column') < at('### Neighbour heading'),
        'e2e-alone: the heading moved up within the column');
      truthy(at('### Neighbour heading') < at('### Same card one'),
        'e2e-alone: the cards stayed below Neighbour heading (they did not follow)');
      // The notice must name the heading the cards really ended up under, so both number and
      // name are required.
      truthy(/2 cards were under the heading and did NOT move/.test(sc.err),
        'e2e-alone: the notice within a column gives the number');
      truthy(/Now under "Neighbour heading"/.test(sc.err),
        'e2e-alone: ...and names the heading they really ended up under');

      // No-op: the heading is already there. The file does not change, so there is nothing to
      // report.
      const before = plan();
      const noop = await run(url, ['move', hid('same-column'), 'review', '--position', above]);
      eq(noop.code, 0, 'e2e-alone: a no-op move exits 0');
      eq(plan(), before, 'e2e-alone: CONTROL the no-op left the file byte-identical');
      truthy(!/did NOT move/.test(noop.err),
        'e2e-alone: no notice when nothing changed heading');

      for (const dying of ['neighbour-card', 'same-card-one', 'same-card-two']) await run(url, ['delete', id(dying)]);
      await run(url, ['delete', hid('neighbour-heading')]);
      await run(url, ['delete', hid('same-column')]);
    }

    // ── Rename and move in one PATCH ──
    // The notice looks up the state after the write. If that lookup misses the renamed
    // heading, it throws inside an async handler, which kills the whole server process and
    // every write in flight.
    {
      // (a) with a card under it, to another column
      await run(url, ['header', 'add', 'Old name', '--column', 'backlog', '--position', 'last']);
      await run(url, ['add', 'Name card', '--column', 'backlog', '--section', 'Old name']);
      const beforeName = plan();
      const r0 = await run(url, ['edit', hid('old-name'), '--title', 'New name', '--column', 'review', '--position', 'first']);
      refused(r0.code, r0.err, 1, beforeName, 'renaming and moving it');
      const r1 = await run(url, ['edit', hid('old-name'), '--title', 'New name', '--column', 'review', '--position', 'last']);
      eq(r1.code, 0, 'e2e-alone: renaming and moving a heading to another column exits 0');
      truthy(plan().includes('### New name'), 'e2e-alone: ...and the heading got its new name');
      // The card stayed: the notice reports one card, not two, since the heading itself never
      // counts.
      truthy(/1 card was under the heading and did NOT move/.test(r1.err),
        'e2e-alone: the notice counts right after the rename');

      // (b) without cards, where the heading itself could be counted as left behind.
      await run(url, ['header', 'add', 'Empty old', '--column', 'backlog', '--position', 'last']);
      const r2 = await run(url, ['edit', hid('empty-old'), '--title', 'Empty new', '--column', 'review', '--position', 'first']);
      eq(r2.code, 0, 'e2e-alone: renaming and moving an empty heading exits 0');
      truthy(!/did NOT move/.test(r2.err),
        'e2e-alone: ...and gives no notice (there were no cards to leave)');

      // (b2) A group move with a rename: the cards come along, so there is no notice. Claiming
      // that they were left behind would be a lie about where data went, and (a) cannot catch
      // it since its card really is left.
      await run(url, ['header', 'add', 'Group old', '--column', 'backlog', '--position', 'last']);
      await run(url, ['add', 'Group card', '--column', 'backlog', '--section', 'Group old']);
      const rg = await runNoProject(url,
        ['edit', hid('group-old'), '--title', 'Group new', '--column', 'review', '--position', 'first',
          '--project', 'E2E', '--with-cards']);
      eq(rg.code, 0, 'e2e-alone: a group move with a rename exits 0');
      const revG = at('\n## Review\n');
      truthy(at('### Group new') > revG && at('### Group card') > revG,
        'e2e-alone: CONTROL the card really followed the heading');
      truthy(!/did NOT move/.test(rg.err),
        'e2e-alone: no notice about cards left behind when they came along');
      await run(url, ['delete', id('group-card')]);
      await run(url, ['delete', hid('group-new')]);

      // (c) within the same column, another branch.
      const r3 = await run(url, ['edit', hid('empty-new'), '--title', 'Empty again', '--position', 'last']);
      eq(r3.code, 0, 'e2e-alone: renaming and moving a heading within the column exits 0');

      // The server must still answer: this tells "the test passed" from "the server is alive".
      const ping = await fetch(`${url}/api/projects`);
      eq(ping.status, 200, 'e2e-alone: CONTROL the server is alive after rename and move');

      await run(url, ['delete', id('name-card')]);
      await run(url, ['delete', hid('new-name')]);
      await run(url, ['delete', hid('empty-again')]);
    }

    // The group move is available from an ops file too.
    {
      await run(url, ['header', 'add', 'Batch section', '--column', 'backlog', '--position', 'last']);
      await run(url, ['add', 'Batch section card', '--column', 'backlog', '--section', 'Batch section']);
      const applyF = resolve(dir, 'withcards.json');

      writeFileSync(applyF, JSON.stringify({ ops: [
        { op: 'move', id: hid('batch-section'), column: 'review', position: 'first', withCards: true },
      ] }), 'utf8');
      // Review has cards without a heading at the top. Refused until they have one.
      const beforeBatch = plan();
      const loose = await run(url, ['apply', applyF]);
      eq([loose.code, /cards at the top of review have no heading/.test(loose.err), plan() === beforeBatch], [1, true, true],
        'e2e-alone: CONTROL over cards without a heading the ops file is refused, and the file is untouched');
      await run(url, ['header', 'add', 'Top of review', '--column', 'review', '--position', 'first']);
      const b = await run(url, ['apply', applyF]);
      eq(b.code, 0, 'e2e-alone: withCards in an ops file is accepted');
      const rev = at('\n## Review\n');
      truthy(at('### Batch section') > rev && at('### Batch section card') > rev,
        'e2e-alone: ...and the group move happened, the card followed the heading');

      // An edit operation can move a heading as well, and is the only way to rename and move
      // the group in one write.
      writeFileSync(applyF, JSON.stringify({ ops: [
        { op: 'edit', id: hid('batch-section'), title: 'Batch section new', column: 'backlog', position: 'last', withCards: true },
      ] }), 'utf8');
      const e = await run(url, ['apply', applyF]);
      eq(e.code, 0, 'e2e-alone: withCards on an edit operation is accepted');
      const back = at('\n## Backlog\n');
      truthy(at('### Batch section new') > back && at('### Batch section new') < at('\n## Doing\n'),
        'e2e-alone: ...the heading was both renamed and moved');
      truthy(at('### Batch section card') > at('### Batch section new')
        && at('### Batch section card') < at('\n## Doing\n'),
        'e2e-alone: ...and the card followed despite the rename');
      truthy(!/did NOT move/.test(e.err),
        'e2e-alone: no notice about cards left behind, they really came along');

      for (const dying of ['batch-section-card']) await run(url, ['delete', id(dying)]);
      await run(url, ['delete', hid('batch-section-new')]);
      await run(url, ['delete', hid('top-of-review')]);
    }

    // `--with-cards` takes no value. `=false` would arrive as the string 'false', which is
    // truthy, and move the group on a word that means the opposite.
    {
      const false_ = await run(url, ['move', hid('lone-move'), 'review', '--with-cards=false']);
      eq(false_.code, 1, 'e2e-alone: --with-cards=false fails instead of moving the group');
      truthy(/takes no value/.test(false_.err),
        'e2e-alone: ...with an error saying the flag takes no value');
      const true_ = await run(url, ['move', hid('lone-move'), 'review', '--with-cards=true']);
      eq(true_.code, 1, 'e2e-alone: --with-cards=true fails too (or it would silently do nothing)');
    }

    // The server tests `withCards` with `=== true`, not for a truthy value: a raw PATCH can
    // carry the string "false", and moving the group is the larger of the two operations.
    {
      await run(url, ['header', 'add', 'Truthy-test', '--column', 'backlog', '--position', 'last']);
      await run(url, ['add', 'Truthy-card', '--column', 'backlog', '--section', 'Truthy-test']);
      const backlogNow = at('\n## Backlog\n');
      const raw = (position: number) => fetch(`${url}/api/cards/E2E/${encodeURIComponent(hid('truthy-test'))}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' },
        body: JSON.stringify({ column: 'review', position, withCards: 'false' }),
      });
      const beforeRaw = plan();
      const rawFirst = await raw(0);
      refused(rawFirst.status, (await rawFirst.json() as any).error, 400, beforeRaw, 'a raw PATCH with withCards:"false"');
      const res = await raw(99);
      eq(res.status, 200, 'e2e-alone: CONTROL a raw PATCH with withCards:"false" is accepted');
      const revNow = at('\n## Review\n');
      truthy(at('### Truthy-test') > revNow,
        'e2e-alone: CONTROL the heading moved (or the next line measures nothing)');
      truthy(at('### Truthy-card') > backlogNow && at('### Truthy-card') < revNow,
        'e2e-alone: withCards:"false" (a truthy string) does not move the group, the guard is === true');
      await run(url, ['delete', id('truthy-card')]);
      await run(url, ['delete', hid('truthy-test')]);
    }

    // A heading without cards gives no notice either.
    await run(url, ['header', 'add', 'Empty heading', '--column', 'backlog', '--position', 'last']);
    const empty = await run(url, ['move', hid('empty-heading'), 'review', '--position', 'first']);
    eq(empty.code, 0, 'e2e-alone: moving an empty heading exits 0');
    truthy(!/did NOT move/.test(empty.err),
      'e2e-alone: no notice when the heading had no cards');

    for (const dying of ['stays-one', 'stays-two']) await run(url, ['delete', id(dying)]);
    await run(url, ['delete', hid('lone-move')]);
    await run(url, ['delete', hid('empty-heading')]);
  }

  // ── A hook that finds writes made behind the server's back ──
  // .claude/hooks/detect-outofband-write.ts compares the file's mtime with `serverMtime` in
  // GET /api/projects. It catches what a check on the edit tools cannot, such as a script run
  // from the shell. The hook is run as a process, like the CLI.
  {
    const HOOK = resolve(REPO_ROOT, '.claude/hooks/detect-outofband-write.ts');
    // WAHSS_HOOK_TIMEOUT_MS: the hook gives up after 500 ms and exits 0, which a busy machine
    // can reach. With the longer limit, exit 0 means that it really compared.
    const hookState = resolve(dir, 'hook-state');
    mkdirSync(hookState, { recursive: true });
    function runHook(hookUrl, event = {}) {
      return new Promise<any>(r => {
        const child = spawn('node', [HOOK], {
          env: { ...process.env, WAHSS_URL: hookUrl, WAHSS_HOOK_TIMEOUT_MS: String(WAIT_LIMIT_MS), WAHSS_HOOK_STATE_DIR: hookState },
        });
        let err = '';
        child.stderr.on('data', d => { err += d; });
        child.stdin.end(JSON.stringify(event));
        child.on('close', code => r({ code, err }));
      });
    }

    // Check the API as well, not only how the hook reads it: `serverMtime` is a number and
    // equals the file's mtime exactly.
    {
      const projRes = await fetch(`${url}/api/projects`);
      const projData = await projRes.json();
      const e2e = projData.projects.find(p => p.name === 'E2E');
      truthy(typeof e2e?.serverMtime === 'number', 'e2e-hook: GET /api/projects announces serverMtime as a number for E2E');
      eq(e2e.serverMtime, statSync(planPath).mtimeMs,
        'e2e-hook: serverMtime equals the file\'s mtime exactly right after a CLI write');
    }

    // (a) The last write came through the CLI, so there is no difference.
    const clean = await runHook(url);
    eq(clean.code, 0, 'e2e-hook: no difference right after a legitimate CLI write');

    // (b) Write straight to disk while the server is running.
    const beforeHandEdit = plan();
    writeFileSync(planPath, beforeHandEdit + '\n<!-- hand-edited past the server -->\n', 'utf8');
    const dirty = await runHook(url);
    eq(dirty.code, 2, 'e2e-hook: a hand edit behind the server\'s back is flagged (exit 2)');
    truthy(/E2E/.test(dirty.err) && /WITHOUT the Wahssboard server/.test(dirty.err),
      'e2e-hook: the error names the project and explains what happened');

    // Once per change and session: the same session is not warned twice about one change, a
    // new change warns again, and another session gets its own warning. Without session_id it
    // warns every time.
    const s1a = await runHook(url, { session_id: 'sess-1' });
    eq(s1a.code, 2, 'e2e-hook: a session is warned the first time it sees the change');
    const s1b = await runHook(url, { session_id: 'sess-1' });
    eq(s1b.code, 0, 'e2e-hook: ...but not again for the same change');
    const s2 = await runHook(url, { session_id: 'sess-2' });
    eq(s2.code, 2, 'e2e-hook: another session is warned about the same change');
    const without = await runHook(url);
    eq(without.code, 2, 'e2e-hook: without session_id it warns every time');
    // The mtime resolution may be coarser than the time between two writes, so wait until the
    // second hand edit is sure to get a new one.
    await new Promise<void>(r => setTimeout(r, 20));
    writeFileSync(planPath, beforeHandEdit + '\n<!-- hand-edited again -->\n', 'utf8');
    const s1c = await runHook(url, { session_id: 'sess-1' });
    eq(s1c.code, 2, 'e2e-hook: a new change of the same file warns again in the same session');

    // Put the content back by hand, still out of step, and then make a real CLI write so that
    // serverMtime and the disk agree for the rest of the suite.
    writeFileSync(planPath, beforeHandEdit, 'utf8');
    const heal = await run(url, ['add', 'Hook-healing', '--column', 'backlog']);
    eq(heal.code, 0, 'e2e-hook: CONTROL a CLI write afterwards succeeds (the server is still healthy)');
    await run(url, ['delete', id('hook-healing')]);
    const healed = await runHook(url);
    eq(healed.code, 0, 'e2e-hook: after another CLI write the disk and serverMtime agree again');

    // (c) The server is down: let everything through. Points to a port nobody listens on.
    const down = await runHook('http://127.0.0.1:1');
    eq(down.code, 0, 'e2e-hook: with the server down the hook never blocks');

    // (d) `serverMtime === null` means that the server never wrote the file. That is unknown,
    // not a difference, so a second project written straight to disk is not flagged.
    const otherProjPath = resolve(dir, 'E2E2', 'PLAN.md');
    mkdirSync(resolve(dir, 'E2E2'), { recursive: true });
    writeFileSync(otherProjPath, PLAN, 'utf8');
    writeFileSync(configPath, JSON.stringify({
      projects: [{ name: 'E2E', path: planPath }, { name: 'E2E2', path: otherProjPath }]
    }), 'utf8');
    const unknown = await runHook(url);
    eq(unknown.code, 0, 'e2e-hook: a project the server never wrote (serverMtime null) is not flagged');

    // Only E2E left in the config, as the rest of the suite expects.
    writeFileSync(configPath, JSON.stringify({ projects: [{ name: 'E2E', path: planPath }] }), 'utf8');
  }

  // ── `wahss show CARD-ID`, GET /api/cards/:project/:cardId ──
  {
    const addRes = await run(url, [
      'add', 'Card to show', '--column', 'backlog', '--body', 'a <strong>raw</strong> body',
      '--type', 'bug', '--value', 'hög', '--size', 'M', '--tilldelad', 'code',
    ]);
    eq(addRes.code, 0, 'e2e-show: CONTROL add exits 0 (or nothing below measures anything)');
    const cardId = id('card-to-show');

    // --json: the fields PATCH and archive return, plus `column` and `lock`, plus the `body`
    // alias the CLI adds.
    const jsonOut = await run(url, ['show', cardId, '--json']);
    eq(jsonOut.code, 0, 'e2e-show: show --json exits 0');
    const card = JSON.parse(jsonOut.out);
    eq(card.id, cardId, 'e2e-show: --json id matches');
    eq(card.title, 'Card to show', 'e2e-show: --json title');
    eq(card.column, 'backlog', 'e2e-show: --json carries the column the card is in');
    eq(card.type, 'bug', 'e2e-show: --json type');
    eq(card.priority, 'high', 'e2e-show: --json priority (--value hög gives the English word)');
    eq(card.size, 'M', 'e2e-show: --json size');
    eq(card.assigned, 'code', 'e2e-show: --json assigned');
    eq(card.body, 'a <strong>raw</strong> body', 'e2e-show: --json body is raw (HTML not decoded, can go back in through --body)');
    eq(card.description, card.body, 'e2e-show: the body alias equals description exactly');
    truthy(Array.isArray(card.warnings), 'e2e-show: --json has warnings[] (may be empty)');
    eq(card.lock, null, 'e2e-show: --json lock is null when the card is not locked');

    // Plain text: the same data, readable, with the raw body last.
    const textOut = await run(url, ['show', cardId]);
    eq(textOut.code, 0, 'e2e-show: show in plain text exits 0');
    truthy(textOut.out.includes('Card to show'), 'e2e-show: plain text shows the title');
    truthy(textOut.out.includes('Column:    backlog'), 'e2e-show: plain text shows the column');
    truthy(textOut.out.includes('a <strong>raw</strong> body'), 'e2e-show: plain text shows the body undecoded');
    truthy(/^Lock:\s+none$/m.test(textOut.out), 'e2e-show: plain text shows that the card is not locked');

    // The id does not change with the title: `show` with the id from before the rename finds
    // the card and returns the same id.
    const editRes = await run(url, ['edit', cardId, '--title', 'Card to show, renamed']);
    eq(editRes.code, 0, 'e2e-show: CONTROL edit (rename) exits 0');
    const viaOldId = await run(url, ['show', cardId, '--json']);
    eq(viaOldId.code, 0, 'e2e-show: show with the id from before the rename finds the card');
    eq(JSON.parse(viaOldId.out).id, cardId, 'e2e-show: ...and returns the same id');
    eq(JSON.parse(viaOldId.out).title, 'Card to show, renamed', 'e2e-show: ...with the new title');

    // A heading has no body, but is looked up the same way as a card.
    const headingJson = await run(url, ['show', 'h:ideas', '--json']);
    eq(headingJson.code, 0, 'e2e-show: show on a heading exits 0');
    const heading = JSON.parse(headingJson.out);
    eq(heading.isHeader, true, 'e2e-show: --json isHeader on a heading');
    eq(heading.column, 'backlog', 'e2e-show: --json column on a heading');
    const headingText = await run(url, ['show', 'h:ideas']);
    eq(headingText.code, 0, 'e2e-show: plain text on a heading exits 0');
    // Shown as a heading: id and title, but none of a card's field lines.
    truthy(headingText.out.includes('h:ideas') && !/Assigned:|Warnings:/.test(headingText.out),
      'e2e-show: plain text shows a heading without a card\'s field lines');

    // Lock status: `begin` takes a lock that stays, `show` from another process reports it,
    // `end` releases it.
    const beginRes = await run(url, ['begin', cardId, '--reason', 'e2e-show-test']);
    eq(beginRes.code, 0, 'e2e-show: CONTROL begin takes the lock');
    const lockedJson = await run(url, ['show', cardId, '--json']);
    truthy(lockedJson.out.includes('"locker"'), 'e2e-show: --json has a lock object when the card is locked');
    eq(JSON.parse(lockedJson.out).lock.reason, 'e2e-show-test', 'e2e-show: --json lock.reason matches the begin call');
    const lockedText = await run(url, ['show', cardId]);
    truthy(/LOCKED by/.test(lockedText.out), 'e2e-show: plain text shows that the card is locked');
    const endRes = await run(url, ['end']);
    eq(endRes.code, 0, 'e2e-show: CONTROL end releases the lock');
    const unlockedAfter = await run(url, ['show', cardId, '--json']);
    eq(JSON.parse(unlockedAfter.out).lock, null, 'e2e-show: --json lock is null again after end');

    // An unknown id: 404 from the server, exit 1 from the CLI.
    const unknown = await run(url, ['show', 'no-such']);
    eq(unknown.code, 1, 'e2e-show: an unknown card id exits 1');
    truthy(/there is no card/.test(unknown.err), 'e2e-show: ...with an error that explains it');
  }

  // ── --body-file: the body from a file or stdin, past the shell ──
  // The same text through a file, through stdin and through `--body` (started without a shell,
  // so the argument arrives untouched) must come out byte-identical in `wahss show`. It holds
  // what a shell would break: backticks, `$(…)`, quotes and åäö.
  {
    const TEXT = 'backticks `<table>` and $(echo hello) and "quote" \'single\' åäö ÅÄÖ';
    const file = resolve(dir, 'body.txt');
    writeFileSync(file, TEXT + '\n', 'utf8');
    const body = async (title) => {
      const listed = JSON.parse((await run(url, ['list', '--json'])).out);
      const card = listed.flatMap(k => k.cards).find(c => c.title === title);
      if (!card) return null;
      return JSON.parse((await run(url, ['show', card.id, '--json'])).out);
    };

    const viaText = await run(url, ['add', 'Body test text', '--body', TEXT]);
    eq(viaText.code, 0, 'e2e-bodyfile: CONTROL add --body exits 0');
    const viaFile = await run(url, ['add', 'Body test file', '--body-file', file]);
    eq(viaFile.code, 0, 'e2e-bodyfile: add --body-file exits 0');
    const viaStdin = await run(url, ['add', 'Body test stdin', '--body-file', '-'], TEXT + '\n');
    eq(viaStdin.code, 0, 'e2e-bodyfile: add --body-file - (stdin) exits 0');
    const kText = await body('Body test text');
    const kFile = await body('Body test file');
    const kStdin = await body('Body test stdin');
    truthy(kText && kText.body.includes('$(echo hello)') && kText.body.includes('åäö'),
      'e2e-bodyfile: CONTROL the reference through --body carries the text untouched');
    eq(kFile?.body, kText?.body, 'e2e-bodyfile: --body-file ends up byte-identical to --body');
    eq(kStdin?.body, kText?.body, 'e2e-bodyfile: --body-file - ends up byte-identical to --body');

    // edit: replace and add, from stdin and from a file.
    const replacement = await run(url, ['edit', kFile.id, '--body-file', '-'], 'new body `x`\n');
    eq(replacement.code, 0, 'e2e-bodyfile: edit --body-file - exits 0');
    eq((await body('Body test file'))?.body, 'new body `x`', 'e2e-bodyfile: edit --body-file replaces the body, a final line break gives no extra line');
    // The file's final line break must not become an extra line, not in a prepend either,
    // where the text comes before the separator. The server normalises it.
    const forward = await run(url, ['edit', kFile.id, '--prepend-body-file', '-'], 'first\n');
    eq(forward.code, 0, 'e2e-bodyfile: edit --prepend-body-file - exits 0');
    eq((await body('Body test file'))?.body, 'first<br><br>new body `x`',
      'e2e-bodyfile: the file\'s final line break gives no extra <br> in a prepend');
    await run(url, ['edit', kFile.id, '--body', 'new body `x`']);
    const addition = await run(url, ['edit', kFile.id, '--append-body-file', file]);
    eq(addition.code, 0, 'e2e-bodyfile: edit --append-body-file exits 0');
    const afterAddition = (await body('Body test file'))?.body || '';
    truthy(afterAddition.startsWith('new body `x`') && afterAddition.endsWith(kText.body),
      'e2e-bodyfile: --append-body-file adds the file\'s text after the existing one');

    // The error cases write nothing.
    const before = plan();
    const both = await run(url, ['add', 'Body test both', '--body', 'a', '--body-file', file]);
    eq(both.code, 1, 'e2e-bodyfile: --body + --body-file exits 1');
    truthy(/not both/.test(both.err), 'e2e-bodyfile: ...with an error that says why');
    const twoStdin = await run(url, ['edit', kFile.id, '--append-body-file', '-', '--prepend-body-file', '-'], 'x\n');
    eq(twoStdin.code, 1, 'e2e-bodyfile: two flags reading stdin exit 1');
    // The server rejects the combinations too, so only the message tells the CLI's guard from
    // the server's.
    truthy(/only one option can read stdin/.test(twoStdin.err), 'e2e-bodyfile: ...with the CLI\'s own error about stdin');
    const missing = await run(url, ['add', 'Body test missing', '--body-file', resolve(dir, 'no-such.txt')]);
    eq(missing.code, 1, 'e2e-bodyfile: a missing file exits 1');
    truthy(/ENOENT/.test(missing.err), 'e2e-bodyfile: ...and the error names the reason');
    eq(plan(), before, 'e2e-bodyfile: none of the error cases changed PLAN.md');

    for (const k of [kText, kStdin]) if (k) await run(url, ['delete', k.id]);
    const left = await body('Body test file');
    if (left) await run(url, ['delete', left.id]);
  }

  // ── Finding a card by slug without date, or by a unique prefix ──
  // The server is tried first; on 404 the CLI looks through the board's ids. Reading accepts a
  // unique prefix, writing only the exact slug without date: a prefix may be the whole id of
  // an archived card that happens to start another. Ids with a date only exist on older cards,
  // so two are put straight into the file, which the server reads on every request.
  {
    writeFileSync(planPath, plan().replace('\n## Backlog\n', [
      '', '## Backlog', '',
      '### Id test alfa card', '- **Added:** 2026-08-01', '- **Id:** 2026-08-01:id-test-alfa-card', '',
      '### Id test beta card', '- **Added:** 2026-08-01', '- **Id:** 2026-08-01:id-test-beta-card', '',
    ].join('\n')), 'utf8');
    const listed = JSON.parse((await run(url, ['list', '--json'])).out).flatMap(k => k.cards);
    const alfa = listed.find(c => c.title === 'Id test alfa card');
    const beta = listed.find(c => c.title === 'Id test beta card');
    truthy(alfa && /^\d{4}-\d{2}-\d{2}:/.test(alfa.id), 'e2e-id: CONTROL alfa has a date id');
    const slug = alfa.id.slice(alfa.id.indexOf(':') + 1);

    // Reading: slug without date, and a unique prefix of the id.
    const viaSlug = await run(url, ['show', slug, '--json']);
    eq(viaSlug.code, 0, 'e2e-id: show with the slug without date exits 0');
    eq(JSON.parse(viaSlug.out || '{}').id, alfa.id, 'e2e-id: show with the slug without date finds the right card');
    truthy(viaSlug.err.includes(`using card ${alfa.id} for`), 'e2e-id: the interpretation is reported on stderr');
    const prefix = alfa.id.slice(0, alfa.id.indexOf(':') + 'id-test-a'.length + 1);
    const viaPrefix = await run(url, ['show', prefix, '--json']);
    eq(JSON.parse(viaPrefix.out || '{}').id, alfa.id, 'e2e-id: show with a unique id prefix finds the right card');

    // Ambiguous: both cards start with "id-test", so it fails and lists both ids.
    const ambiguous = await run(url, ['show', 'id-test']);
    eq(ambiguous.code, 1, 'e2e-id: an ambiguous prefix exits 1');
    truthy(ambiguous.err.includes(alfa.id) && ambiguous.err.includes(beta.id), 'e2e-id: the error lists every candidate');

    // Writing: the slug without date works, a prefix does not.
    const before = plan();
    const writePrefix = await run(url, ['edit', prefix, '--value', 'hög']);
    eq(writePrefix.code, 1, 'e2e-id: edit with a prefix (not the whole slug) exits 1');
    truthy(/whole id/.test(writePrefix.err), 'e2e-id: ...with an error that says why');
    eq(plan(), before, 'e2e-id: the write with a prefix changed nothing');
    const writeSlug = await run(url, ['edit', slug, '--value', 'hög']);
    eq(writeSlug.code, 0, 'e2e-id: edit with the slug without date exits 0');
    eq(JSON.parse((await run(url, ['show', alfa.id, '--json'])).out).priority, 'high',
      'e2e-id: the write through the slug landed on the right card');
    eq(JSON.parse((await run(url, ['show', beta.id, '--json'])).out).priority ?? null, null,
      'e2e-id: CONTROL the neighbouring card is untouched');

    // The slug comes from the current title, not from the id. A renamed card keeps its old
    // slug in the id, and a write to that old slug must not reach it.
    eq((await run(url, ['edit', alfa.id, '--title', 'Id test renamed'])).code, 0, 'e2e-id: CONTROL alfa is renamed');
    const tooOld = plan();
    const viaOldSlug = await run(url, ['edit', slug, '--size', 'S']);
    eq(viaOldSlug.code, 1, 'e2e-id: edit with the old slug of a renamed card exits 1');
    eq(plan(), tooOld, 'e2e-id: ...and wrote nothing');
    truthy(viaOldSlug.err.includes(`  ${alfa.id}\tId test renamed`), `e2e-id: ...but lists the card that has it in its id (${viaOldSlug.err})`);
    const viaNewSlug = await run(url, ['edit', 'id-test-renamed', '--size', 'S']);
    eq(viaNewSlug.code, 0, 'e2e-id: edit with the slug of the new title exits 0');
    truthy(viaNewSlug.err.includes(`using card ${alfa.id} for`), 'e2e-id: ...and is read as the card\'s unchanged id');

    // An unknown id: the server's original error stays.
    const unknown = await run(url, ['show', 'not-there-at-all']);
    eq(unknown.code, 1, 'e2e-id: an unknown id exits 1');
    truthy(/there is no card/.test(unknown.err), 'e2e-id: ...with the server\'s error');

    await run(url, ['delete', alfa.id]);
    await run(url, ['delete', beta.id]);

    // A title longer than 40 characters. Every command that changes a card takes the whole
    // title, also when another card begins in the same way.
    {
      const untouched = plan();
      const START = 'e2e-long-the-export-keeps-the-order-of-t';
      eq(START.length, 40, 'e2e-long: CONTROL the shared beginning is 40 characters');
      const [one, two] = [`${START}he-columns-in-the-list`, `${START}he-columns-on-the-board`];
      writeFileSync(planPath, untouched.replace('\n## Backlog\n', [
        '', '## Backlog', '',
        '### E2e long: the export keeps the order of the columns in the list', 'x', '- **Id:** 2026-08-01:long-1', '',
        '### E2e long: the export keeps the order of the columns on the board', 'x', '- **Id:** 2026-08-01:long-2', '',
      ].join('\n')), 'utf8');
      const cardNow = async n => JSON.parse((await run(url, ['show', `2026-08-01:long-${n}`, '--json'])).out);
      const columnOf = async n => JSON.parse((await run(url, ['list', '--json'])).out).find(k => k.cards.some(c => c.id === `2026-08-01:long-${n}`))?.id;
      const seeded = plan();
      for (const raw of [START, `${START}he`, START.slice(0, 30)]) {
        const x = await run(url, ['move', raw, 'doing']);
        eq([x.code, plan() === seeded], [1, true], `e2e-long: move ${raw}: exit 1, nothing was written`);
      }
      const moved = await run(url, ['move', two, 'doing']);
      eq([moved.code, await columnOf(2), await columnOf(1)], [0, 'doing', 'backlog'], `e2e-long: move with the whole title moves that card and not the other (${moved.err})`);
      for (const args of [['edit', one, '--size', 'S'], ['comment', one, 'A comment'], ['checklist', one, 'A step'], ['begin', one], ['end', one]]) {
        const x = await run(url, args);
        eq([x.code, (await cardNow(2)).size ?? null], [0, null], `e2e-long: ${args[0]} takes the whole title (${x.err})`);
      }
      const changed = await cardNow(1);
      eq([changed.size, changed.comments?.length, changed.checklist?.length], ['S', 1, 1], 'e2e-long: the changes are on the card with that title');
      const shown = await run(url, ['show', two, '--json']);
      eq(JSON.parse(shown.out || '{}').id, '2026-08-01:long-2', 'e2e-long: show with the whole title');
      eq((await run(url, ['archive', two])).code, 0, 'e2e-long: archive takes the whole title');
      const beforeOnly = plan();
      const only = await run(url, ['delete', START]);
      eq([only.code, plan() === beforeOnly], [1, true], 'e2e-long: the first 40 characters are not enough, also when one card has them');
      truthy(only.err.includes('  2026-08-01:long-1\tE2e long: the export keeps the order of the columns in the list'), `e2e-long: the error lists the card that begins so, with id and title (${only.err})`);

      // The title of the first card is exactly 40 characters, and the second begins in the same
      // way. A command that is repeated when the first is gone must never reach the second.
      const title = 'E2e twice exactly forty characters title';
      const raw = 'e2e-twice-exactly-forty-characters-title';
      const nextTitle = `${title} and then some more`;
      const NEXT = `### ${nextTitle}\nx\n- **Id:** 2026-08-01:next\n`;
      eq([raw.length, parserTesting.slugifyTitle(title), parserTesting.slugifyTitle(nextTitle)], [40, raw, raw], 'e2e-twice: CONTROL the text is the whole title of the first card, and the first 40 characters of the next');
      const seed = () => writeFileSync(planPath, untouched.replace('\n## Backlog\n', `\n## Backlog\n\n### ${title}\nx\n- **Id:** 2026-08-01:first\n\n${NEXT}\n`), 'utf8');
      const nextUntouched = () => plan().includes(NEXT) && plan().indexOf(NEXT) < plan().indexOf('\n## Doing');
      const changes = [['archive', raw], ['delete', raw], ['move', raw, 'doing'], ['edit', raw, '--title', 'E2e twice renamed'], ['comment', raw, 'No']];
      for (const first of changes) {
        seed();
        const x = await run(url, first);
        eq([x.code, x.err.includes('using card 2026-08-01:first for'), nextUntouched()], [0, true, true], `e2e-twice: ${first[0]} reaches the first card (${x.err})`);
        const stays = first[0] === 'move' || first[0] === 'comment';
        const y = await run(url, first);
        eq([y.code, nextUntouched()], [stays ? 0 : 1, true], `e2e-twice: ${first[0]} again leaves the next card alone (${y.err})`);
        if (stays) continue;
        truthy(y.err.includes(`  2026-08-01:next\t${nextTitle}`), `e2e-twice: ${first[0]} again lists the next card with id and title (${y.err})`);
        if (first[0] !== 'archive') continue;
        // The first card is in PLAN-ARCHIVE.md now.
        for (const other of changes) {
          const z = await run(url, other);
          eq([z.code, nextUntouched()], [1, true], `e2e-twice: ${other[0]} with the title of an archived card leaves the next one alone`);
        }
      }
      writeFileSync(planPath, untouched, 'utf8');
    }

    // A UUID can be read by a unique prefix too, like a date id.
    await run(url, ['add', 'Id test uuid card', '--column', 'backlog']);
    const uuidId = id('id-test-uuid-card');
    const viaUuidPrefix = await run(url, ['show', uuidId.slice(0, 8), '--json']);
    eq(JSON.parse(viaUuidPrefix.out || '{}').id, uuidId, 'e2e-id: show with a unique UUID prefix finds the right card');
    await run(url, ['delete', uuidId]);
  }

  // ── Angle brackets in text ──
  // B<A, x<y and brew_<name>_cups go through and are kept word for word; a disallowed tag is
  // still rejected.
  {
    const body = 'the formula B<A, x<y and the column brew_<name>_cups';
    const r = await run(url, ['add', 'Angle test', '--body', body]);
    eq(r.code, 0, 'e2e-angle: add with angle brackets in the text exits 0');
    const card = JSON.parse((await run(url, ['list', '--json'])).out).flatMap(k => k.cards)
      .find(c => c.title === 'Angle test');
    eq(card?.description, 'the formula B&lt;A, x&lt;y and the column brew_&lt;name>_cups',
      'e2e-angle: the text reaches the disk escaped, character by character');
    const before = plan();
    const script = await run(url, ['add', 'Angle test script', '--body', 'text <script>x</script>']);
    eq(script.code, 1, 'e2e-angle: CONTROL a real disallowed tag is still rejected');
    eq(plan(), before, 'e2e-angle: CONTROL the rejection wrote nothing');
    if (card) await run(url, ['delete', card.id]);
    // Titles follow the same definition: an unknown name is text.
    const title = await run(url, ['add', 'The column brew_<name>_cups missing']);
    eq(title.code, 0, 'e2e-angle: a title with an unknown name exits 0');
    truthy(plan().includes('### The column brew_<name>_cups missing'), 'e2e-angle: the title is on disk word for word');
    const tCard = JSON.parse((await run(url, ['list', '--json'])).out).flatMap(k => k.cards)
      .find(c => c.title === 'The column brew_<name>_cups missing');
    if (tCard) await run(url, ['delete', tCard.id]);
  }

  // ── wahss doc-title: the document's H1 ──
  // Only the first line changes; the rest of the file stays byte-identical. Restored
  // afterwards, since the timestamp block below compares the header with the fixture.
  {
    const archive = resolve(projDir, 'PLAN-ARCHIVE.md');
    const planBefore = plan();
    const archiveBefore = readFileSync(archive, 'utf8');
    const rest = (t) => t.slice(t.indexOf('\n'));

    const r = await run(url, ['doc-title', 'E2E renamed – Plan']);
    eq(r.code, 0, 'e2e-doctitle: doc-title exits 0');
    truthy(r.out.startsWith('plan\tchanged\t# E2E renamed – Plan'), 'e2e-doctitle: the output gives file, changed and the new line');
    truthy(plan().startsWith('# E2E renamed – Plan\n'), 'e2e-doctitle: the first line of PLAN.md is changed');
    eq(rest(plan()), rest(planBefore), 'e2e-doctitle: the rest of PLAN.md is byte-identical');
    const again = await run(url, ['doc-title', 'E2E renamed – Plan']);
    truthy(again.code === 0 && again.out.includes('\tunchanged\t'), 'e2e-doctitle: the same title again is a no-op');

    const a = await run(url, ['doc-title', 'E2E renamed – Archive', '--archive']);
    eq(a.code, 0, 'e2e-doctitle: --archive exits 0');
    truthy(readFileSync(archive, 'utf8').startsWith('# E2E renamed – Archive\n'), 'e2e-doctitle: the first line of PLAN-ARCHIVE.md is changed');
    eq(rest(readFileSync(archive, 'utf8')), rest(archiveBefore), 'e2e-doctitle: the rest of PLAN-ARCHIVE.md is byte-identical');

    // The mtime check compares with the target file: for file:'archive', PLAN-ARCHIVE.md's mtime
    // goes through and PLAN.md's gives 409.
    const postTitle = (body) => fetch(`${url}/api/doc-title/E2E`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const rightMtime = await postTitle({ title: 'E2E mtime – Archive', file: 'archive', mtime: statSync(archive).mtimeMs });
    eq(rightMtime.status, 200, 'e2e-doctitle: file:archive with PLAN-ARCHIVE.md\'s mtime goes through');
    const wrongMtime = await postTitle({ title: 'E2E wrong – Archive', file: 'archive', mtime: statSync(planPath).mtimeMs - 60000 });
    eq(wrongMtime.status, 409, 'e2e-doctitle: file:archive with another file\'s mtime gives 409');
    truthy(!readFileSync(archive, 'utf8').startsWith('# E2E wrong'), 'e2e-doctitle: the 409 wrote nothing');

    // The error cases write nothing.
    const middle = plan();
    for (const [args, name] of [[['doc-title', 'line one\nline two'], 'line break'], [['doc-title', '# double'], 'leading #'], [['doc-title', '   '], 'only spaces']]) {
      const f = await run(url, args);
      eq(f.code, 1, `e2e-doctitle: ${name} exits 1`);
    }
    eq(plan(), middle, 'e2e-doctitle: the error cases did not change PLAN.md');
    // Without an H1 on the first line none is created: the endpoint only replaces an existing
    // one.
    writeFileSync(planPath, middle.slice(middle.indexOf('\n') + 1), 'utf8');
    const withoutH1 = plan();
    const u = await run(url, ['doc-title', 'New line']);
    eq(u.code, 1, 'e2e-doctitle: a file without an H1 exits 1');
    eq(plan(), withoutH1, 'e2e-doctitle: a file without an H1 is left untouched');

    writeFileSync(planPath, planBefore, 'utf8');
    writeFileSync(archive, archiveBefore, 'utf8');
  }

  // ── Write pause during a commit ──
  // While paused, every write to the project gives 423 and the file stays byte-identical;
  // another project is not affected; after release or expiry the write goes through. The guard
  // is central, so every writing route is tested, not only those the CLI uses. pause and
  // resume run in temporary git repos: the holder is saved in the git folder, and the test
  // must never write in this repository's own.
  {
    const slept = (ms) => new Promise<void>(r => setTimeout(r, ms));
    const api = (method, path, body?) => fetch(`${url}${path}`, {
      method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
    });
    // The suite often runs from inside a pre-commit hook, where git has set GIT_DIR,
    // GIT_INDEX_FILE and others. Inherited, they would point the git calls here and in the CLI
    // at the real repository.
    const withoutGit = (env): any => Object.fromEntries(Object.entries(env).filter(([k]) => !k.startsWith('GIT_')));
    const git = (args) => spawnSync('git', args, { env: withoutGit(process.env) });
    const gitRepo = (name) => {
      const d = resolve(dir, name);
      mkdirSync(d, { recursive: true });
      git(['init', '-q', d]);
      return d;
    };
    const runIn = (cwd, u, args) => new Promise<CliResult>(r => {
      const child = spawn('node', [WAHSS_BIN, ...args], { cwd, env: withoutGit(CLI_ENV({ WAHSS_URL: u })) });
      let out = '', err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      child.on('close', code => r({ code, out, err }));
    });
    const gitA = gitRepo('pause-A'), gitB = gitRepo('pause-B'), gitC = gitRepo('pause-C');
    const paused = async (name = 'E2E') => (await (await api('GET', `/api/pause/${encodeURIComponent(name)}`)).json()).paused;

    const added = await run(url, ['add', 'Pause test', '--column', 'backlog']);
    eq(added.code, 0, 'e2e-pause: CONTROL the test card is created before the pause');
    const pCard = JSON.parse((await run(url, ['list', '--json'])).out).flatMap(k => k.cards).find(c => c.title === 'Pause test');

    const p = await runIn(gitA, url, ['pause', '--project', 'E2E']);
    eq(p.code, 0, 'e2e-pause: wahss pause exits 0');
    truthy(p.out.startsWith('paused\tE2E\t'), 'e2e-pause: the output confirms the pause');
    truthy(existsSync(resolve(gitA, '.git', 'wahss-pause-holder')), 'e2e-pause: the holder is saved in the repo\'s git folder');
    eq(await paused(), true, 'e2e-pause: GET shows paused');

    const before = plan();
    // The CLI waits out a pause without --wait too, but only up to its limit.
    // WAHSS_PAUSE_WAIT_MS lowers it from 90 s to 1 s; the pause here lasts 600 s.
    const addStart = Date.now();
    const add = await run(url, ['add', 'Under pause'], undefined, { WAHSS_PAUSE_WAIT_MS: '1000' });
    eq(add.code, 4, 'e2e-pause: wahss add during a pause that is not released within the limit exits 4 (like a lock)');
    truthy(/is committing|paused/.test(add.err), 'e2e-pause: ...with an error saying the project is paused');
    truthy(Date.now() - addStart >= 1000, `e2e-pause: ...after waiting out the limit (took ${Date.now() - addStart} ms)`);
    truthy(/Waited \d+ s/.test(add.err) && /--wait waits longer/.test(add.err),
      'e2e-pause: ...and the message says how long it waited and that --wait waits longer');
    const brd = await (await api('GET', '/api/board/E2E')).json();
    eq(brd.columns ? 'reading ok' : 'reading wrong', 'reading ok', 'e2e-pause: reads go through during a pause');
    const writeRoutes: [string, string, any?][] = [
      ['PUT', '/api/board/E2E', { columns: brd.columns.map(c => ({ id: c.id, cards: c.cards.map(k => ({ id: k.id })) })) }],
      ['POST', '/api/cards/E2E', { title: 'x' }],
      ['PATCH', `/api/cards/E2E/${encodeURIComponent(pCard.id)}`, { title: 'y' }],
      ['DELETE', `/api/cards/E2E/${encodeURIComponent(pCard.id)}`],
      ['POST', `/api/cards/E2E/${encodeURIComponent(pCard.id)}/archive`, {}],
      ['POST', '/api/apply/E2E', { ops: [{ op: 'add', title: 'z' }] }],
      ['POST', '/api/columns/E2E', { columnId: 'later' }],
      ['DELETE', '/api/columns/E2E/later'],
      ['POST', '/api/headers/E2E', { column: 'backlog', title: 'R' }],
      ['POST', '/api/doc-title/E2E', { title: 'Paused – Plan' }],
      // Without a pause the two below would give 409 (stale mtime, the file already exists),
      // so 423 can only come from the pause.
      ['POST', '/api/repair/E2E', { write: true, mtime: 0 }],
      ['POST', '/api/plan/E2E', {}],
    ];
    for (const [m, path, body] of writeRoutes) {
      eq((await api(m, path, body)).status, 423, `e2e-pause: ${m} ${path.replace(/\/[^/]*$/, '/…')} gives 423 during a pause`);
    }
    eq(plan(), before, 'e2e-pause: no write path touched PLAN.md during the pause');
    const lock = await api('POST', '/api/lock', { project: 'E2E', cardId: pCard.id, locker: 'me', ttlSeconds: 5 });
    eq(lock.status, 200, 'e2e-pause: the lock endpoint is not affected by the pause');
    const lockIdOf = (await lock.json()).lock?.lockId;
    truthy(lockIdOf, 'e2e-pause: CONTROL the lock got an id to release');
    if (lockIdOf) await api('DELETE', `/api/lock/${lockIdOf}`);

    // Another project is not affected, and a project name with a space and å is guarded just
    // as well as an ASCII name (the path is URL-encoded).
    const otherPath = resolve(dir, 'E2EP', 'PLAN.md');
    mkdirSync(resolve(dir, 'E2EP'), { recursive: true });
    writeFileSync(otherPath, PLAN, 'utf8');
    writeFileSync(configPath, JSON.stringify({ projects: [{ name: 'E2E', path: planPath }, { name: 'E2E Å', path: otherPath }] }), 'utf8');
    const other = await runNoProject(url, ['add', 'In other project', '--project', 'E2E Å']);
    eq(other.code, 0, 'e2e-pause: another project writes freely during the pause');
    await runIn(gitC, url, ['pause', '--project', 'E2E Å']);
    const otherPlanBefore = readFileSync(otherPath, 'utf8');
    eq((await api('POST', `/api/cards/${encodeURIComponent('E2E Å')}`, { title: 'å' })).status, 423,
      'e2e-pause: a project name with a space and å is guarded (URL-encoded path)');
    eq(readFileSync(otherPath, 'utf8'), otherPlanBefore, 'e2e-pause: ...and the file is untouched');
    await runIn(gitC, url, ['resume', '--project', 'E2E Å']);
    writeFileSync(configPath, JSON.stringify({ projects: [{ name: 'E2E', path: planPath }] }), 'utf8');

    // The same holder pauses again: extends to the later time, never shortens.
    const e1 = (await (await api('GET', '/api/pause/E2E')).json()).expiresAt;
    await runIn(gitA, url, ['pause', '--project', 'E2E', '--ttl', '1']);
    eq((await (await api('GET', '/api/pause/E2E')).json()).expiresAt, e1, 'e2e-pause: a shorter new pause does not shorten the existing one');

    // Two commits at once (two worktrees, so two git folders): A's resume must not open for
    // writes while B still pauses.
    await runIn(gitB, url, ['pause', '--project', 'E2E']);
    eq((await (await api('GET', '/api/pause/E2E')).json()).holders, 2, 'e2e-pause: two commits give two holders');
    const rA = await runIn(gitA, url, ['resume', '--project', 'E2E']);
    eq(rA.code, 0, 'e2e-pause: wahss resume exits 0');
    truthy(!existsSync(resolve(gitA, '.git', 'wahss-pause-holder')), 'e2e-pause: resume removes the holder file');
    eq(await paused(), true, 'e2e-pause: A\'s resume does not release B\'s pause');
    eq((await api('POST', '/api/cards/E2E', { title: 'x' })).status, 423, 'e2e-pause: ...writes are still blocked');
    // A repo without a pause of its own releases nothing.
    const rC = await runIn(gitC, url, ['resume', '--project', 'E2E']);
    truthy(rC.code === 0 && /no pause of its own/.test(rC.err), 'e2e-pause: resume without a pause of its own releases nothing');
    eq(await paused(), true, 'e2e-pause: ...and B\'s pause stays');
    await runIn(gitB, url, ['resume', '--project', 'E2E']);
    eq(await paused(), false, 'e2e-pause: when the last holder releases, the project is free');
    eq((await run(url, ['edit', pCard.id, '--value', 'låg'])).code, 0, 'e2e-pause: a write after resume goes through');

    // A worktree outside the project folder: the current folder matches no registered project,
    // but the root of the main worktree does. Without --project, pause must still find the
    // project and get its own holder.
    {
      const repo = gitRepo('pause-repo');
      const repoPlan = resolve(repo, 'PLAN.md');
      writeFileSync(repoPlan, PLAN, 'utf8');
      git(['-C', repo, '-c', 'user.name=e2e', '-c', 'user.email=e2e@x', 'commit', '-q', '--allow-empty', '-m', 'init']);
      const wt = resolve(dir, 'pause-wt');
      git(['-C', repo, 'worktree', 'add', '-q', wt]);
      truthy(existsSync(wt), 'e2e-pause: CONTROL the worktree was created (or the block measures nothing)');
      writeFileSync(configPath, JSON.stringify({ projects: [{ name: 'E2E', path: planPath }, { name: 'E2EW', path: repoPlan }] }), 'utf8');
      const wp = await runIn(wt, url, ['pause']);
      eq(wp.code, 0, 'e2e-pause: pause in a worktree outside the project folder exits 0');
      eq(await paused('E2EW'), true, 'e2e-pause: ...and pauses the project through the main worktree\'s root');
      const hp = await runIn(repo, url, ['pause']);
      eq(hp.code, 0, 'e2e-pause: CONTROL pause in the main worktree');
      eq((await (await api('GET', '/api/pause/E2EW')).json()).holders, 2, 'e2e-pause: the main worktree and the other one have a holder each');
      await runIn(wt, url, ['resume']);
      eq(await paused('E2EW'), true, 'e2e-pause: resume in the worktree leaves the main one\'s pause');
      await runIn(repo, url, ['resume']);
      eq(await paused('E2EW'), false, 'e2e-pause: ...until the main one is released too');
      writeFileSync(configPath, JSON.stringify({ projects: [{ name: 'E2E', path: planPath }] }), 'utf8');
    }

    // The way out for a person: --all releases every holder.
    await runIn(gitA, url, ['pause', '--project', 'E2E']);
    await runIn(gitB, url, ['pause', '--project', 'E2E']);
    await runIn(gitC, url, ['resume', '--project', 'E2E', '--all']);
    eq(await paused(), false, 'e2e-pause: resume --all releases every holder');
    for (const g of [gitA, gitB]) { try { rmSync(resolve(g, '.git', 'wahss-pause-holder')); } catch { /* */ } }

    // An aborted hook never gets to resume, so the pause must expire by itself. Five seconds,
    // not one: the CONTROL call has to fit in before, also on a slow machine. Slowness only
    // makes the wait afterwards longer.
    await runIn(gitA, url, ['pause', '--project', 'E2E', '--ttl', '5']);
    eq((await api('POST', '/api/cards/E2E', { title: 'ttl' })).status, 423, 'e2e-pause: CONTROL the pause holds before it expires');
    await slept(5300);
    eq((await run(url, ['edit', pCard.id, '--value', 'medel'])).code, 0, 'e2e-pause: a write after the expiry goes through');
    // If the pause did not expire, do not let it hold up the rest of the suite: every later
    // write would wait and the run would hang instead of failing.
    await fetch(`${url}/api/pause/E2E`, { method: 'DELETE' });
    // The default lifetime covers a hook that takes several minutes. Bounded by the times
    // before and after the call, since the server computes expiresAt somewhere in between.
    try { rmSync(resolve(gitA, '.git', 'wahss-pause-holder')); } catch { /* */ }
    const pauseBefore = Date.now();
    await runIn(gitA, url, ['pause', '--project', 'E2E']);
    const pauseAfter = Date.now();
    const { expiresAt } = await (await api('GET', '/api/pause/E2E')).json();
    truthy(expiresAt >= pauseBefore + 600_000 && expiresAt <= pauseAfter + 600_000,
      `e2e-pause: the default lifetime is 600 s (expiresAt ${expiresAt - pauseBefore} ms after the call started, ${expiresAt - pauseAfter} ms after it ended)`);
    await runIn(gitA, url, ['resume', '--project', 'E2E']);

    // --wait waits out the pause and succeeds. No other pause may be left: one that never
    // expires would hold the suite until it times out instead of failing.
    const freeBeforeWait = !(await paused());
    truthy(freeBeforeWait, 'e2e-pause: CONTROL no pause left before the --wait test (an expired one is cleared)');
    if (freeBeforeWait) {
      await runIn(gitA, url, ['pause', '--project', 'E2E', '--ttl', '2']);
      // The limit without --wait is lowered to 0.5 s, so that --wait is what carries the wait
      // for the 2 s pause. The --wait limit is lowered to 30 s, so a pause that never expires
      // gives exit 4 here instead of hanging.
      const expected = await run(url, ['edit', pCard.id, '--value', 'hög', '--wait'], undefined,
        { WAHSS_PAUSE_WAIT_MS: '500', WAHSS_PAUSE_WAIT_MAX_MS: '30000' });
      eq(expected.code, 0, 'e2e-pause: --wait succeeds when the pause expires');
    }

    // Without --wait the CLI waits out a pause that is released within the limit. It is
    // released only once the server has logged the 423, or the write could come after the
    // release and the test measure nothing.
    {
      const pauseLines = () => bootLog.split('\n').filter(l => l.startsWith('[conflict] '))
        .map(l => JSON.parse(l.slice('[conflict] '.length)));
      const pr = await runIn(gitA, url, ['pause', '--project', 'E2E']);
      eq(pr.code, 0, 'e2e-pause-default: CONTROL the pause was set');
      const { expiresAt: part } = await (await api('GET', '/api/pause/E2E')).json();
      const planBeforeStd = plan();
      const writing = run(url, ['edit', pCard.id, '--value', 'låg']);
      const hit = await waitFor(() => pauseLines().find(r => r.kind === 'pause' && r.episode === part && r.actor === 'code'));
      truthy(hit, 'e2e-pause-default: CONTROL the CLI write met the pause (a 423 is logged)');
      eq(hit && [hit.wait, hit.pauseWait], [false, true],
        'e2e-pause-default: the log line says waiting for a pause, not for a lock (X-Wahss-Pause-Wait, not X-Wahss-Wait)');
      eq(plan(), planBeforeStd, 'e2e-pause-default: CONTROL nothing was written during the pause');
      await runIn(gitA, url, ['resume', '--project', 'E2E']);
      const std = await writing;
      eq(std.code, 0, 'e2e-pause-default: a write without --wait during a pause released within the limit exits 0');
      truthy(/waited \d+ s for a commit in E2E/.test(std.err), 'e2e-pause-default: ...and says on stderr that it waited');
      truthy(plan() !== planBeforeStd, 'e2e-pause-default: ...and the write landed');
    }

    // Validation, and never blocking a commit.
    eq((await runIn(gitA, url, ['pause', '--project', 'E2E', '--ttl', '0'])).code, 1, 'e2e-pause: --ttl 0 exits 1');
    eq((await api('POST', '/api/pause/E2E', { ttlSeconds: 1801 })).status, 400, 'e2e-pause: ttlSeconds above the maximum gives 400');
    eq((await api('POST', '/api/pause/E2E', { holder: 'x' })).status, 400, 'e2e-pause: an invalid holder gives 400');
    const unregistered = await runIn(gitA, url, ['pause', '--project', 'Nosuch']);
    eq(unregistered.code, 0, 'e2e-pause: an unregistered project does not block (exit 0)');
    truthy(/Nosuch/.test(unregistered.err), 'e2e-pause: ...with a line on stderr');
    const down = await runIn(gitA, 'http://127.0.0.1:1', ['pause', '--project', 'E2E']);
    eq(down.code, 0, 'e2e-pause: a server that is down does not block (exit 0), a hook never stops a commit');
    await runIn(gitA, url, ['resume', '--project', 'E2E', '--all']);
    await run(url, ['delete', pCard.id]);
  }

  // ── The pause log: one line per event ──
  // Set, extended, released, unknown holder, released all and expired are written as `[pause]
  // {json}` on stdout. The lines are recognised by a holder prefix unique to this block. Only
  // the first eight characters of a holder are logged, so each holder here is longer.
  {
    const pauseLines = () => bootLog.split('\n').filter(l => l.startsWith('[pause] '))
      .map(l => JSON.parse(l.slice('[pause] '.length)));
    const waitLine = (pred) => waitFor(() => pauseLines().find(pred));
    const json = { 'Content-Type': 'application/json' };
    const post = (holder, ttlSeconds) => fetch(`${url}/api/pause/E2E`, {
      method: 'POST', headers: json, body: JSON.stringify({ holder, ttlSeconds }),
    });
    const A = 'pLoggA01-tail-that-not-is-logged', B = 'pLoggB01-tail-that-not-is-logged';

    eq((await post(A, 60)).status, 200, 'e2e-pauselog: CONTROL the pause was set');
    const set = await waitLine(r => r.holder === 'pLoggA01' && r.event === 'set');
    eq(set && [set.project, set.ttlS, set.holders], ['E2E', 60, 1], 'e2e-pauselog: set is logged with project, lifetime and number of holders');
    truthy(set && set.leftS > 50 && set.leftS <= 60, `e2e-pauselog: ...and the time left (${set?.leftS} s)`);
    truthy(!pauseLines().some(r => String(r.holder).includes('tail')), 'e2e-pauselog: the whole holder id is never logged, only the prefix');

    await post(A, 120);
    const lost = await waitLine(r => r.holder === 'pLoggA01' && r.event === 'extended');
    truthy(lost && lost.ttlS === 120 && lost.leftS > 110, `e2e-pauselog: the same holder again is logged as extended (${lost?.leftS} s left)`);

    await post(B, 60);
    await fetch(`${url}/api/pause/E2E/${A}`, { method: 'DELETE' });
    const released = await waitLine(r => r.holder === 'pLoggA01' && r.event === 'released');
    truthy(released && released.holders === 1 && released.leftS > 100, `e2e-pauselog: resume is logged as released, with time and holders left (${JSON.stringify(released)})`);

    await fetch(`${url}/api/pause/E2E/${A}`, { method: 'DELETE' });
    const unknown = await waitLine(r => r.holder === 'pLoggA01' && r.event === 'unknown holder');
    truthy(unknown && unknown.holders === 1, 'e2e-pauselog: resume by a holder that is not pausing is logged as an unknown holder');

    const beforeAll = pauseLines().filter(r => r.event === 'released all').length;
    await fetch(`${url}/api/pause/E2E`, { method: 'DELETE' });
    const all = await waitFor(() => pauseLines().filter(r => r.event === 'released all').slice(beforeAll)[0]);
    eq(all && [all.project, all.holders], ['E2E', 1], 'e2e-pauselog: resume --all is logged as released all, with the number of holders');

    // An expired pause is noticed only by the next call that reads it. One second of lifetime
    // and a 2.6 s wait make sinceS, which is rounded, at least 1. Slowness only makes the wait
    // longer.
    eq((await post(A, 1)).status, 200, 'e2e-pauselog: CONTROL a short pause was set');
    await new Promise<void>(r => setTimeout(r, 2600));
    await fetch(`${url}/api/pause/E2E`);
    const out = await waitLine(r => r.holder === 'pLoggA01' && r.event === 'expired');
    truthy(out && out.project === 'E2E' && out.holders === 0, `e2e-pauselog: a pause past its lifetime is logged as expired (${JSON.stringify(out)})`);
    truthy(out && out.sinceS >= 1, `e2e-pauselog: ...with how long ago it expired, not when it was noticed (sinceS ${out?.sinceS})`);
    // As above: a pause that did not expire must not hold up the rest of the suite.
    await fetch(`${url}/api/pause/E2E`, { method: 'DELETE' });
  }

  // ── The conflict log: one line per 409 and 423 on stdout ──
  // The server writes `[conflict] {json}`, read here from the test server's pipe. Each reason
  // is produced here and recognised by its episode key or path: "some line exists" would not
  // do, since earlier blocks have given 409 and 423 too.
  {
    const lines = () => bootLog.split('\n').filter(l => l.startsWith('[conflict] '))
      .map(l => JSON.parse(l.slice('[conflict] '.length)));
    // The line is written on 'finish', which may come before or after the client has its
    // response, so wait with a time limit.
    const waitLine = async pred => {
      const end = Date.now() + WAIT_LIMIT_MS;
      while (Date.now() < end) {
        const r = lines().find(pred);
        if (r) return r;
        await new Promise<void>(ok => setTimeout(ok, 50));
      }
      return null;
    };
    const json = { 'Content-Type': 'application/json' };

    await run(url, ['add', 'Friction victim secret title', '--body', 'secret body']);
    const cardId = id('friction-victim-secret-title');

    // (1) A card lock: the panel holds the card, the CLI writes without --wait.
    const lock = await (await fetch(`${url}/api/lock`, {
      method: 'POST', headers: json,
      body: JSON.stringify({ project: 'E2E', cardId: cardId, locker: 'ui-friction', reason: 'e2e' }),
    })).json();
    const lockId = lock?.lock?.lockId;
    truthy(lockId, 'e2e-friction: CONTROL the panel lock was taken');
    const locked = await run(url, ['edit', cardId, '--size', 'M']);
    eq(locked.code, 4, 'e2e-friction: CONTROL the CLI write to a locked card gave 423 (exit 4)');
    const lockLine = await waitLine(r => r.episode === lockId);
    eq(lockLine && [lockLine.status, lockLine.kind, lockLine.actor, lockLine.method, lockLine.project, lockLine.wait],
      [423, 'lock', 'code', 'PATCH', 'E2E', false],
      'e2e-friction: the card lock is logged as a lock, CLI actor, with the lock\'s id as episode');
    eq(lockLine && lockLine.path, `/api/cards/E2E/${cardId}`, 'e2e-friction: the path is logged without its query');
    await fetch(`${url}/api/lock/${encodeURIComponent(lockId)}`, { method: 'DELETE' });

    // (1b) The panel opens a card the CLI holds: POST /api/lock answers 423 with `conflict`.
    // The path has no project in it, so the project comes from the body.
    const cliLock = await (await fetch(`${url}/api/lock`, {
      method: 'POST', headers: { ...json, 'X-Wahss-Client': 'cli' },
      body: JSON.stringify({ project: 'E2E', cardId: cardId, locker: 'cli@friction', reason: 'e2e' }),
    })).json();
    const cliLockId = cliLock?.lock?.lockId;
    truthy(cliLockId, 'e2e-friction: CONTROL the CLI lock was taken');
    const panel = await fetch(`${url}/api/lock`, {
      method: 'POST', headers: json,
      body: JSON.stringify({ project: 'E2E', cardId: cardId, locker: 'ui-friction2', reason: 'e2e' }),
    });
    eq(panel.status, 423, 'e2e-friction: CONTROL the panel\'s attempt to lock a card held by the CLI gave 423');
    const conflictLine = await waitLine(r => r.episode === cliLockId);
    eq(conflictLine && [conflictLine.status, conflictLine.kind, conflictLine.actor, conflictLine.path, conflictLine.project],
      [423, 'lock', 'me', '/api/lock', 'E2E'],
      'e2e-friction: the panel\'s lock conflict is logged as a lock, with the CLI lock\'s id as episode and the project from the body');
    await fetch(`${url}/api/lock/${encodeURIComponent(cliLockId)}`, { method: 'DELETE' });

    // (2) A 409 for the web interface: a stale mtime.
    const m = await fetch(`${url}/api/cards/E2E/${encodeURIComponent(cardId)}?test=1`, {
      method: 'PATCH', headers: json, body: JSON.stringify({ size: 'S', mtime: 1 }),
    });
    eq(m.status, 409, 'e2e-friction: CONTROL a web write with an old mtime gave 409');
    const mLine = await waitLine(r => r.status === 409 && r.kind === 'mtime' && r.path === `/api/cards/E2E/${cardId}`);
    eq(mLine && [mLine.actor, mLine.episode, mLine.wait], ['me', null, false],
      'e2e-friction: an mtime 409 is logged as mtime, web actor, without an episode (path without ?test=1)');
    // The web interface does not send X-Wahss-Pause-Wait, so pauseWait is false here.
    // Otherwise the CLI's true would mean nothing.
    eq(mLine && mLine.pauseWait, false, 'e2e-friction: a line without X-Wahss-Pause-Wait has pauseWait false');

    // (3) A write pause: a CLI write that waits.
    const pause = await (await fetch(`${url}/api/pause/E2E`, {
      method: 'POST', headers: json, body: JSON.stringify({ ttlSeconds: 60, holder: 'friction-test01' }),
    })).json();
    truthy(pause?.expiresAt, 'e2e-friction: CONTROL the project was paused');
    const paused = await fetch(`${url}/api/cards/E2E/${encodeURIComponent(cardId)}`, {
      method: 'PATCH', headers: { ...json, 'X-Wahss-Client': 'cli', 'X-Wahss-Wait': '1' },
      body: JSON.stringify({ size: 'S' }),
    });
    eq(paused.status, 423, 'e2e-friction: CONTROL the write during the pause gave 423');
    const pLine = await waitLine(r => r.kind === 'pause' && r.episode === pause.expiresAt);
    eq(pLine && [pLine.status, pLine.actor, pLine.wait, pLine.project], [423, 'code', true, 'E2E'],
      'e2e-friction: the pause is logged as a pause, with its expiry as episode and wait from X-Wahss-Wait');
    await fetch(`${url}/api/pause/E2E/friction-test01`, { method: 'DELETE' });

    // (4) A 409 with no known reason is not dropped: the column already exists.
    const firstCol = await fetch(`${url}/api/columns/E2E`, {
      method: 'POST', headers: json, body: JSON.stringify({ columnId: 'waiting' }) });
    const col = await fetch(`${url}/api/columns/E2E`, {
      method: 'POST', headers: json, body: JSON.stringify({ columnId: 'waiting' }) });
    eq(col.status, 409, 'e2e-friction: CONTROL an existing column gave 409');
    const okLine = await waitLine(r => r.path === '/api/columns/E2E' && r.status === 409);
    eq(okLine && okLine.kind, 'unknown', 'e2e-friction: a 409 without a known reason is logged as unknown, not dropped');
    if (firstCol.status === 200) await fetch(`${url}/api/columns/E2E/waiting`, { method: 'DELETE' });

    // No card title or body in the log.
    truthy(!bootLog.split('\n').some(l => l.startsWith('[conflict] ') && /secret/.test(l)),
      'e2e-friction: no line carries the card\'s title or body');

    await run(url, ['delete', cardId]);
  }

  // ── `wahss apply --check`: a dry run all the way ──
  // On a valid file it leaves bytes and mtime alone and answers ok; on an invalid one it gives
  // the same exit code and error as apply. That history, archive, queue and pause are left
  // alone too is tested in write-queue-e2e-test.ts, locks in the force block above.
  {
    const kdir = mkdtempSync(resolve(tmpdir(), 'wahss-check-'));
    try {
      const created = await run(url, ['add', 'Control test card', '--column', 'backlog', '--no-related']);
      eq(created.code, 0, 'e2e-check: CONTROL the test card was created');
      const kId = created.out.split('\t')[0];
      const isValid = resolve(kdir, 'valid.json');
      writeFileSync(isValid, JSON.stringify({ ops: [
        { op: 'edit', id: kId, size: 'S' },
        { op: 'add', ref: 'n', title: 'Control test new', column: 'backlog' },
        { op: 'edit', id: '$n', size: 'M' },
      ] }), 'utf8');
      const expectedOut = `0\tedit\t${kId}\tControl test card\n1\tadd\t$n\tControl test new\n2\tedit\t$n\tControl test new\n`;
      for (const [name, args] of [['FILE --check', ['apply', isValid, '--check']], ['--check FILE', ['apply', '--check', isValid]]]) {
        const before = [plan(), statSync(planPath).mtimeMs];
        const r = await run(url, args);
        eq(r.code, 0, `e2e-check: apply ${name} on a valid file exits 0`);
        eq(r.out, expectedOut, `e2e-check: apply ${name}, one line per operation, $ref where no id was created`);
        truthy(r.err.startsWith('wahss: this was a check, nothing was saved\n'), `e2e-check: apply ${name} says on stderr that nothing was written`);
        eq([plan(), statSync(planPath).mtimeMs], before, `e2e-check: apply ${name} leaves the bytes and mtime of PLAN.md alone`);
      }
      // An invalid file: same exit code and text as a real apply, with the "did you mean"
      // suggestion. One file per suggestion, since validateOps stops at the first unknown
      // field.
      for (const [name, op, suggestion] of [
        ['prepend_body', { op: 'edit', id: kId, prepend_body: 'x' }, 'prependBody'],
        ['tilldelad', { op: 'add', title: 'Control test wrong', tilldelad: 'code' }, 'assigned'],
      ]) {
        const file = resolve(kdir, `${name}.json`);
        writeFileSync(file, JSON.stringify({ ops: [op] }), 'utf8');
        const before = [plan(), statSync(planPath).mtimeMs];
        const dry = await run(url, ['apply', file, '--check']);
        const real = await run(url, ['apply', file]);
        eq([dry.code, dry.err], [real.code, real.err], `e2e-check: ${name}, --check gives the same exit code and error as apply`);
        eq(dry.code, 1, `e2e-check: ${name}, CONTROL the error is exit 1`);
        truthy(dry.err.includes(`Did you mean '${suggestion}'?`), `e2e-check: ${name}, the error suggests ${suggestion}`);
        eq([plan(), statSync(planPath).mtimeMs], before, `e2e-check: ${name}, neither of them wrote anything`);
      }
      await run(url, ['delete', kId]);
    } finally {
      rmSync(kdir, { recursive: true, force: true });
    }
  }

  // ── No timestamp in the PLAN.md header ──
  // Last on purpose: by now the fixture has been through the whole write path, so this
  // measures every route at once. The line must be identical to the fixture's, whose date is
  // one no run can produce, not merely lack today's date.
  {
    const STAMP_LINE = '\nLast updated: 2026-08-02\n';

    // The two column endpoints edit the raw text themselves and get their own assertions,
    // right after the call. The sweep below only covers paths whose effect is still there when
    // it reads the file, and the CRLF block restores a snapshot after calling them.
    const addRes = await run(url, ['column', 'add', 'later']);
    eq(addRes.code, 0, 'e2e-column-stamp: CONTROL column add exits 0 (or the line below measures nothing)');
    truthy(plan().includes(STAMP_LINE),
      'e2e-column-stamp: POST /api/columns leaves the timestamp line byte-identical');

    const delRes = await run(url, ['column', 'delete', 'later']);
    eq(delRes.code, 0, 'e2e-column-stamp: CONTROL column delete exits 0');
    truthy(plan().includes(STAMP_LINE),
      'e2e-column-stamp: DELETE /api/columns leaves the timestamp line byte-identical');

    const final = plan();
    truthy(final.includes(STAMP_LINE),
      'e2e-header: the fixture\'s timestamp line is byte-identical after the whole write path');
    eq((final.match(/^Last updated:/gm) || []).length, 1,
      'e2e-header: CONTROL exactly one timestamp line, no write path has added a second');
  }
  // ── The wildcard route that serves the web interface ──
  // Express 5 needs named wildcards. `/{*splat}` was chosen over `/*splat`, which does not
  // match a bare `/` and would give 404 for the whole interface at the root URL. No other test
  // makes a GET outside `/api/`.
  //
  // `dist/` may be missing, as in a fresh clone, and the server then takes another branch; the
  // test follows the same condition.
  {
    const distIndex = resolve(REPO_ROOT, 'dist/index.html');
    const deepPath = `${url}/some/deep/nonexistent/path`;

    if (existsSync(distIndex)) {
      const indexHtml = readFileSync(distIndex, 'utf8');

      const root = await fetch(`${url}/`);
      eq(root.status, 200, 'e2e-spa-fallback: GET / gives 200 (the root URL, not only deep paths)');
      truthy((root.headers.get('content-type') || '').includes('text/html'),
        'e2e-spa-fallback: GET / answers text/html');
      eq(await root.text(), indexHtml, 'e2e-spa-fallback: GET / serves index.html byte for byte');

      const deep = await fetch(deepPath);
      eq(deep.status, 200, 'e2e-spa-fallback: a deep unknown path gives 200 (client-side routing)');
      eq(await deep.text(), indexHtml, 'e2e-spa-fallback: a deep path serves the same index.html');
    } else {
      // Without dist/ the same route gives a 503 placeholder.
      const root = await fetch(`${url}/`);
      eq(root.status, 503, 'e2e-spa-fallback (without dist/): GET / gives 503 on the root URL too');
      truthy((await root.text()).includes('npm run build'),
        'e2e-spa-fallback (without dist/): the 503 response points to npm run build');

      const deep = await fetch(deepPath);
      eq(deep.status, 503, 'e2e-spa-fallback (without dist/): a deep path gives the same 503');
    }

    // Counter-check: the wildcard must not catch API routes.
    const api = await fetch(`${url}/api/projects`);
    truthy((api.headers.get('content-type') || '').includes('application/json'),
      'e2e-spa-fallback: CONTROL /api/projects still goes to the API, not the fallback');
  }
} finally {
  // Kill the server and clean up even if a test threw: a leaked server would let the next run
  // measure old code.
  if (server) { server.kill('SIGTERM'); }
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\ne2e-write-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
