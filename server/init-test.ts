// The first run: `wahss init` and POST /api/projects (server/project-registry.ts,
// registerProject), `wahss start` and `wahss mcp` (bin/main.ts).
//
//   node server/init-test.ts everything (npm run test:heavy)
//   node server/init-test.ts --core only the core below (npm run test:fast)
//
// The core runs at every commit and tests what matters most: a card is written in the right
// project, and an existing file never changes. The rest is slow.
//
// A registration never changes an existing PLAN.md, two names never point to one file, and the
// registry is written completely or not at all.
//
// The server and the CLI are started from this checkout with their own HOME, state folder and
// port, so the computer's real registry and logs are never touched.

import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SERVICE_LABELS, locateCwd, parseGitLink } from '../bin/lib/client-rules.ts';
import { bootstrapPlanText } from './bootstrap-plan.ts';
import { LAUNCHD_LABEL } from './restart.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const WAHSS = join(ROOT, 'bin', 'wahss');

let failed = 0, passed = 0;
function eq(got, expected, label) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}
function truthy(v, label) {
  if (v) passed++; else { failed++; console.log(`FAIL  ${label}  (expected truthy, got ${JSON.stringify(v)})`); }
}

// realpath, since process.cwd() in the CLI gives the real path (/private/var on macOS).
const dir = realpathSync(mkdtempSync(resolve(tmpdir(), 'wahss-init-')));
const children = new Set<any>();

function home(name: string) {
  const home = join(dir, name);
  mkdirSync(home);
  return { home, register: join(home, '.wahss', 'config.json'), state: join(home, 'state') };
}
type HomeDir = ReturnType<typeof home>;
function cleanEnv(h: HomeDir, extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) if (/^(WAHSS|GIT)_/.test(k)) delete env[k];
  return { ...env, HOME: h.home, WAHSS_STATE_DIR: h.state, XPC_SERVICE_NAME: '', ...extra };
}
const freePort = () => new Promise<number>(r => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as AddressInfo; probe.close(() => r(port)); });
});
function run(args: string[], h: HomeDir, cwd: string, extra: Record<string, string> = {}): Promise<{ code: number | null; out: string; err: string; }> {
  return new Promise(r => {
    const p = spawn('node', [WAHSS, ...args], { cwd, env: cleanEnv(h, extra), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    // With this limit a process that keeps running (`wahss start` when it should have refused)
    // is a failed test and not a suite that hangs.
    const limit = setTimeout(() => p.kill('SIGKILL'), 60_000);
    p.on('close', code => { clearTimeout(limit); r({ code, out, err }); });
  });
}
// `job`: started as the launchd job with that name, with its plist in place.
async function start(h: HomeDir, job = '') {
  if (job) {
    mkdirSync(join(h.home, 'Library', 'LaunchAgents'), { recursive: true });
    writeFileSync(join(h.home, 'Library', 'LaunchAgents', `${job}.plist`), '');
  }
  const url = `http://127.0.0.1:${await freePort()}`;
  const proc = spawn('node', [WAHSS, 'start'], { cwd: dir, env: cleanEnv(h, { PORT: new URL(url).port, XPC_SERVICE_NAME: job }), stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(proc);
  let log = '';
  proc.stdout.on('data', d => { log += d; });
  proc.stderr.on('data', d => { log += d; });
  const end = Date.now() + 120_000;
  for (;;) {
    try { await fetch(`${url}/api/projects`); break; } catch { /* not up yet */ }
    if (Date.now() > end || proc.exitCode !== null) { console.log(log); throw new Error('the server did not start'); }
    await new Promise<void>(r => setTimeout(r, 50));
  }
  const call = async (method: string, path: string, body?: unknown, headers = {}) => {
    const res = await fetch(url + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  return {
    url, call, pid: proc.pid, log: () => log, register: (d: unknown, name?: unknown) => call('POST', '/api/projects', { dir: d, name }),
    wahss: (cwd: string, ...args: string[]) => run(args, h, cwd, { WAHSS_URL: url }),
    stop: () => new Promise<void>(r => { proc.on('exit', () => { children.delete(proc); r(); }); proc.kill(); }),
  };
}
const folder = (...parts: string[]) => { const p = join(dir, ...parts); mkdirSync(p, { recursive: true }); return p; };
const planI = (name: string, text: string) => { const m = folder(name); writeFileSync(join(m, 'PLAN.md'), text); return m; };
const lines = (h: HomeDir) => JSON.parse(readFileSync(h.register, 'utf8')).projects;
const read = (p: string) => (existsSync(p) ? readFileSync(p, 'utf8') : null);

const git = (cwd: string, ...args: string[]) => {
  const g = spawnSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@x', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', '-c', 'protocol.file.allow=always', ...args], { cwd, env: cleanEnv({ home: dir, register: '', state: '' }), encoding: 'utf8' });
  if (g.status !== 0) throw new Error(`git ${args.join(' ')}: ${g.stderr}`);
};
const line = (name: string, m: string) => ({ name, path: join(m, 'PLAN.md') });

// A block with its own registry and server, so that it can run alongside the others. An error
// is kept and thrown when all are done: a rejected promise that nobody waits for would end the
// process and leave the servers running.
const block: Promise<void>[] = [];
const blockErrors: unknown[] = [];
function atOnce(name: string, probe: (a: HomeDir, s: Awaited<ReturnType<typeof start>>) => Promise<void>) {
  block.push((async () => {
    const a = home(name);
    mkdirSync(dirname(a.register));
    writeFileSync(a.register, '{"projects":[]}');
    const s = await start(a);
    await probe(a, s);
    await s.stop();
  })().catch(e => { blockErrors.push(e); }));
}

async function core() {
  const a = home('home-core');
  const s = await start(a);

  // An existing file is byte-identical after init, accepted or refused.
  for (const [n, text, code] of [
    ['k-swedish', Buffer.from('# S\r\n\r\n## 📋 Backlog\r\n\r\n### Card\r\n- **Typ:** bug'), 0],
    ['k-bom', Buffer.from('\ufeff# B\n\n## Backlog\n'), 0],
    ['k-free-text', Buffer.from('# My plans\n\nBuy paper.\n'), 1],
    ['k-latin1', Buffer.from('## Backlog\n\n### Café visit\n', 'latin1'), 1],
  ] as [string, Buffer, number][]) {
    const m = folder(n);
    writeFileSync(join(m, 'PLAN.md'), text);
    const x = await s.wahss(m, 'init');
    eq([x.code, readFileSync(join(m, 'PLAN.md')).equals(text)], [code, true], `core, ${n}: init does not change the file (${x.err})`);
  }

  // A project in another one: the outer folder, a repository of its own inside it, and that
  // one's worktree.
  const outer = folder('k-outer'), inner = folder('k-outer', 'inner'), wt = join(outer, 'inner-wt');
  for (const m of [outer, inner]) { git(m, 'init', '-q'); git(m, 'commit', '-qm', 'x', '--allow-empty'); }
  git(inner, 'worktree', 'add', '-q', wt);
  const plan = (m: string) => read(join(m, 'PLAN.md'));
  eq((await s.wahss(outer, 'init')).code, 0, 'core: the outer folder is registered');
  const untouched = plan(outer);
  for (const cwd of [inner, wt]) {
    const x = await s.wahss(cwd, 'add', 'Wrong place');
    eq([x.code, plan(outer)], [1, untouched], `core: a repository that is not registered, ${cwd.slice(outer.length)}: nothing is written in the project above`);
  }
  eq((await s.wahss(inner, 'init')).code, 0, 'core: the inner repository is registered');
  const created = plan(inner);
  eq([(await s.wahss(inner, 'init')).code, plan(inner)], [1, created], 'core: init again does not change the file');
  writeFileSync(join(inner, 'PLAN.md'), `${created}\nOwn line.\n`);
  eq([(await s.call('POST', '/api/plan/inner', {})).status, plan(inner)], [409, `${created}\nOwn line.\n`], 'core: creating the plan again does not overwrite a file with content');
  for (const [i, projects] of [[line('outer', outer), line('inner', inner)], [line('inner', inner), line('outer', outer)]].entries()) {
    writeFileSync(a.register, JSON.stringify({ projects }));
    for (const cwd of [inner, wt]) {
      const title = `Card ${i} ${cwd === wt ? 'worktree' : 'repo'}`;
      const x = await s.wahss(cwd, 'add', title, '--no-related');
      eq([x.code, plan(inner)?.includes(`### ${title}`), plan(outer), existsSync(join(wt, 'PLAN.md'))], [0, true, untouched, false], `core: "${title}" is only written in the inner project (${x.err})`);
    }
    const p = await s.wahss(inner, 'pause');
    eq([p.code, p.out.replace(/\d+ s/, 'N s'), p.err], [0, 'paused\tinner\tN s\n', ''], 'core: the pause is only for the inner project');
    await s.wahss(inner, 'resume');
  }

  // Done has more cards than it keeps: init says that they will be moved at the next change.
  for (const [n, count, says] of [['k-done-11', 11, ['Done has 11 cards and keeps 10. The rest move to PLAN-ARCHIVE.md']], ['k-done-10', 10, null]] as const) {
    const m = planI(n, `## Backlog\n\n## Done\n\n${'### Card\nx\n\n'.repeat(count)}`);
    const x = await s.wahss(m, 'init');
    eq([x.code, x.err.match(/Done has \d+ cards.*?PLAN-ARCHIVE\.md/)], [0, says], `init: ${count} cards in Done (${x.err})`);
  }
  // The steps in README.md with a plan written by hand, to a card that has been moved. The
  // command is taken from what init prints.
  {
    const text = '# Mine\n\n## Backlog\n\n### Export to CSV\nThe list as the user sees it.\n- **Type:** story\n\n### Next up\n\n### Has an id\nx\n- **Id:** 0b0c3a52-6f0e-4d0e-9d0a-5a4c1f0e7a11\n\n## Doing\n\n## Done\n';
    const m = planI('k-no-ids', text);
    const ids = (e: string) => e.split('\n').filter(l => /valid id/.test(l));
    const x = await s.wahss(m, 'init');
    eq([x.code, plan(m) === text, ids(x.err).length], [0, true, 1], `init, cards without an id: registered, unchanged, and says so once (${x.err})`);
    truthy(ids(x.err)[0]?.startsWith('wahss: 2 card(s) and heading(s) have no valid id'), `init, cards without an id: how many (${x.err})`);
    const early = await s.wahss(m, 'move', 'export-to-csv', 'doing');
    eq([early.code, plan(m) === text], [1, true], 'init, cards without an id: CONTROL the move is refused until they have one');
    const dry = await s.wahss(m, 'repair');
    truthy(dry.out.includes('Found 2 ids to repair'), `init, cards without an id: wahss repair finds as many (${dry.out})`);
    const command = /with: wahss (.+)$/.exec(ids(x.err)[0] ?? '')?.[1].split(' ') ?? ['no command'];
    const repaired = await s.wahss(m, ...command);
    eq([repaired.code, plan(m)?.match(/^- \*\*Id:\*\*/gm)?.length], [0, 3], `init, cards without an id: the command in the text adds them (${command.join(' ')}: ${repaired.err})`);
    const moved = await s.wahss(m, 'move', 'export-to-csv', 'doing');
    eq([moved.code, (plan(m)?.indexOf('### Export to CSV') ?? -1) > (plan(m)?.indexOf('## Doing') ?? 0)], [0, true], `init, cards without an id: then the card can be moved (${moved.err})`);
    const n = planI('k-all-ids', plan(m) as string);
    const y = await s.wahss(n, 'init');
    eq([y.code, ids(y.err)], [0, []], 'init: CONTROL nothing about ids when every card has one');
  }
  await s.stop();

  // Errors before anything has started.
  const unknown = await run(['foo'], a, dir);
  eq([unknown.code, unknown.out, unknown.err], [1, '', 'wahss: unknown command: foo\nSee the commands with: wahss --help\n'], 'unknown command: two lines, not the whole help');
  for (const PORT of ['abc', '5005x', '0', '70000', '80.5']) {
    const x = await run(['start'], a, dir, { PORT });
    eq([x.code, x.err.split('. ')[0]], [1, `PORT must be a whole number from 1 to 65535 (got "${PORT}")`], `PORT=${PORT}: says what is wrong`);
  }
  // An older Node: the version is changed before wahss is loaded.
  for (const [version, code] of [['20.19.0', 1], ['24.11.1', 1], ['24.12.0', 0], ['25.0.0', 0]] as const) {
    const change = `data:text/javascript,Object.defineProperty(process.versions,'node',{value:'${version}'})`;
    const x = await run(['--version'], a, dir, { NODE_OPTIONS: `--import="${change}"` });
    eq([x.code, x.err], [code, code ? `wahss: Wahssboard needs Node 24.12 or newer, and this is ${version}. Install a newer version and try again.\n` : ''], `Node ${version}`);
  }
}

async function everything() {
  const a = home('home-a');
  let s = await start(a);
  truthy(s.log().trimEnd().endsWith(`${s.url}/`), `wahss start: the address comes last (${s.log()})`);
  eq((await s.call('GET', '/api/projects')).data.restartCommand, 'wahss start', 'wahss start: the server says how to restart it');

  // ── The port is taken ──
  // The queue's file is named after the port. A second start must not rewrite it, or queued
  // entries become "failed" although the running server still has them.
  {
    const port = new URL(s.url).port;
    const queue = join(a.state, `write-queue-${port}.json`);
    mkdirSync(a.state, { recursive: true });
    const text = JSON.stringify({ entries: [{ id: 'q', project: 'P', status: 'queued', enqueuedAt: Date.now(), ops: [] }] });
    writeFileSync(queue, text);
    const other = await run(['start'], a, dir, { PORT: port });
    eq([other.code, /is running/.test(other.out)], [1, false], 'port taken: exit 1, and no line saying that the server is listening');
    truthy(other.err.includes(`Port ${port} on 127.0.0.1 is already in use – nothing was started`) && other.err.includes(`${s.url}/`), `port taken: says so (${other.err})`);
    eq(read(queue), text, 'port taken: the running server\'s queue file is untouched');
    rmSync(queue);
    const otherServer = createServer((_q, answer) => answer.end());
    await new Promise<void>(ok => otherServer.listen(0, '127.0.0.1', ok));
    const third = await run(['start'], a, dir, { PORT: String((otherServer.address() as AddressInfo).port) });
    truthy(third.code === 1 && /already in use/.test(third.err), 'port taken by another program: exit 1');
    otherServer.close();
  }
  for (const args of [['start', '--port', '5005'], ['mcp', '--help']]) {
    const x = await run(args, a, dir, { PORT: '0' });
    eq([x.code, x.out, /takes no arguments/.test(x.err)], [1, '', true], `wahss ${args.join(' ')}: rejected, not ignored`);
  }

  // ── wahss mcp: only the protocol on stdout ──
  {
    const p = spawn('node', [WAHSS, 'mcp'], { cwd: dir, env: cleanEnv(a, { WAHSS_URL: s.url }), stdio: ['pipe', 'pipe', 'ignore'] });
    children.add(p);
    let out = '';
    p.stdout.on('data', d => { out += d; });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n');
    const end = Date.now() + 60_000;
    while (!out.includes('\n') && Date.now() < end && p.exitCode === null) await new Promise<void>(ok => setTimeout(ok, 50));
    let answer: any = null;
    try { answer = JSON.parse(out.trim()); } catch { /* fails below */ }
    eq([answer?.id, answer?.result?.serverInfo?.name], [1, 'wahssboard'], 'wahss mcp: answers the handshake and writes nothing else on stdout');
    p.kill();
    children.delete(p);
  }

  // ── The texts say how to start the server, without launchctl ──
  {
    const down = await run(['projects'], a, dir, { WAHSS_URL: `http://127.0.0.1:${await freePort()}` });
    truthy(down.code === 1 && /Start it with: wahss start/.test(down.err) && !/launchctl/.test(down.err), `server down: says wahss start (${down.err})`);
    // A server that is older than the CLI but says how to restart it.
    const old = createServer((q, answer) => {
      answer.setHeader('Content-Type', 'application/json');
      answer.end(JSON.stringify(q.url === '/api/projects'
        ? { projects: [{ name: 'P', path: '/x/PLAN.md', exists: true, counts: {} }], writeFields: { 'cards.create': [] }, restartCommand: 'THE COMMAND' }
        : { columns: [] }));
    });
    await new Promise<void>(ok => old.listen(0, '127.0.0.1', ok));
    const url = `http://127.0.0.1:${(old.address() as AddressInfo).port}`;
    for (const args of [['projects'], ['list', '--due', '--project', 'P'], ['add', 'X', '--project', 'P'], ['init']]) {
      const x = await run(args, a, dir, { WAHSS_URL: url });
      truthy(/THE COMMAND/.test(x.err) && !/launchctl/.test(x.err), `older server, wahss ${args[0]}: shows the server's own command (${x.err})`);
    }
    old.close();
    old.closeAllConnections();
  }

  // ── When launchd runs the server, `wahss start` would take the port from it ──
  {
    const downPort = await freePort();
    const extra = { PORT: String(downPort), WAHSS_URL: `http://127.0.0.1:${downPort}` };
    for (const label of SERVICE_LABELS) {
      const t = home(`service-${label}`);
      const plist = join(t.home, 'Library', 'LaunchAgents', `${label}.plist`);
      mkdirSync(dirname(plist), { recursive: true });
      writeFileSync(plist, '');
      const advice = `launchd runs the server on this computer (${plist}). Restart it with: launchctl kickstart -k gui/$(id -u)/${label}`;
      const down = await run(['projects'], t, dir, extra);
      truthy(down.code === 1 && down.err.includes(advice) && !/wahss start/.test(down.err), `${label}, server down: gives the launchctl command (${down.err})`);
      const start = await run(['start'], t, dir, extra);
      eq([start.code, start.out, start.err], [1, '', `wahss: nothing was started – ${advice}\n`], `${label}: wahss start refuses with the same message`);
    }
    // The launchd job in docs/autostart.md runs `wahss start` itself.
    const job = await start(home('job-home'), SERVICE_LABELS[1]);
    await job.stop();
    eq(SERVICE_LABELS[0], LAUNCHD_LABEL, 'the service has the same name in the CLI and the server');
  }

  // ── From an empty home folder to a card on the board ──
  // The folder's name is NFD, like one made by older macOS programs.
  const nfd = 'My project åäö'.normalize('NFD');
  const first = folder(nfd);
  let r = await s.wahss(first, 'init');
  const name = nfd.normalize('NFC');
  eq([r.code, r.out], [0, `registered\t${name}\t${join(first, 'PLAN.md')}\n`], 'init: exit 0, and it prints the name and path that were registered');
  truthy(/created PLAN\.md/.test(r.err) && r.err.includes(`${s.url}/`), 'init: says that the file was created and where the board is');
  eq(read(join(first, 'PLAN.md')), bootstrapPlanText(name), 'init: PLAN.md is the template');
  truthy(!/standards/.test(bootstrapPlanText('X')), 'init: the template does not refer to a file that a new user lacks');
  eq(lines(a), [{ name: name, path: join(first, 'PLAN.md') }], 'init: the registry has the name in NFC and the path untouched');
  const listed = (await s.call('GET', '/api/projects')).data.projects[0];
  eq(listed.serverMtime, statSync(join(first, 'PLAN.md')).mtimeMs, 'init: the created file is recorded as a write by the server');
  r = await s.wahss(first, 'add', 'My first card');
  eq(r.code, 0, 'init: wahss add works in the folder right away');
  const board = (await s.call('GET', `/api/board/${encodeURIComponent(name)}`)).data;
  eq(board.columns?.flatMap(k => k.cards.map(c => c.title)), ['My first card'], 'init: the card is on the board');

  // ── The folder already belongs to a project ──
  const before = read(a.register);
  const planBefore = read(join(first, 'PLAN.md'));
  for (const cwd of [first, folder(nfd, 'src')]) {
    r = await s.wahss(cwd, 'init');
    truthy(r.code === 1 && /already belongs to the project/.test(r.err) && r.err.includes(join(first, 'PLAN.md')), `init again: exit 1 and the project's file (${r.err})`);
  }
  r = await s.wahss(first, 'init', '--project', name, '--name', 'Other');
  truthy(r.code === 1 && /--name only applies/.test(r.err), 'init: --name on a registered project is rejected, not ignored');
  r = await s.wahss(folder('unknown'), 'init', '--project', 'No such');
  truthy(r.code === 1 && /there is no project/.test(r.err) && !existsSync(join(dir, 'unknown', 'PLAN.md')), 'init --project UNKNOWN: never registers');
  eq([read(a.register), read(join(first, 'PLAN.md'))], [before, planBefore], 'init again: the registry and the plan are untouched');
  eq(existsSync(join(first, 'src', 'PLAN.md')), false, 'init in a subfolder: no new file');
  truthy((await s.wahss(join(first, 'src'), 'init')).err.includes('To give this folder a board of its own, create an empty PLAN.md in it and run wahss init again. To remove'), 'init in a subfolder: says how to give it a board of its own');
  truthy(/delete its entry in ~\/\.wahss\/config\.json/.test((await s.wahss(first, 'init')).err), 'init again: says how to remove a project');

  // ── A project in a project: the closest folder wins ──
  atOnce('home-nested', async (a, s) => {
    let r;
    const outer = folder('outer');
    await s.register(outer);
    folder('outer', 'own-repo', '.git');
    planI(join('outer', 'own-plan'), '## Backlog\n');
    for (const n of ['own-repo', 'own-plan']) {
      r = await s.wahss(join(outer, n), 'init');
      eq([r.code, lines(a).at(-1).name], [0, n], `subfolder with ${n}: registered although the outer folder is a project`);
      r = await s.wahss(folder('outer', n, 'src'), 'add', `Card in ${n}`);
      eq([r.code, r.err], [0, ''], `wahss add under ${n}: works with no text on stderr`);
      truthy(/^[^\t\n]+\tCard in [a-z-]+\n$/.test(r.out), 'wahss add: stdout is unchanged, id and title');
      truthy(read(join(outer, n, 'PLAN.md'))?.includes(`Card in ${n}`) && !read(join(outer, 'PLAN.md'))?.includes('Card in'), `wahss add under ${n}: the card ends up in the inner project`);
    }
    r = await s.wahss(folder('outer', 'own-repo-2'), 'add', 'Card outer');
    eq([r.code, read(join(outer, 'PLAN.md'))?.includes('Card outer')], [0, true], 'a sibling folder with a similar name: the outer project');
  });
  {
    // The order in the registry does not matter, and a worktree in the project's folder
    // belongs to the project.
    const y = { path: '/r/a/PLAN.md' }, i = { path: '/r/a/pkg/PLAN.md' };
    for (const list of [[y, i], [i, y]]) {
      eq(['/r/a', '/r/a/.claude/worktrees/x', '/r/a/pkg', '/r/a/pkg/src', '/r/a/pkg2', '/r/ab'].map(c => locateCwd(list, c).project?.path),
        [y.path, y.path, i.path, i.path, y.path, undefined], 'lookup: the deepest folder wins, in both orders');
    }
    eq(locateCwd([y, i], '/r/a/pkg/src', p => p === '/r/a/pkg/.git').roots, ['/r/a/pkg'], 'lookup: the root of the worktree counts in the inner project');
    // A repository in the project that is not registered is a border, a worktree is not.
    const lookup = (cwd: string, folders: string[]) => {
      const u = locateCwd([y], cwd, p => folders.includes(p) || p === '/r/a/wt/.git', p => folders.includes(p));
      return [u.project?.path, u.inner, u.outer?.path, u.roots];
    };
    eq(lookup('/r/a/pkg/src', ['/r/a/pkg/.git', '/r/a/.git']), [undefined, '/r/a/pkg', y.path, []], 'lookup: a repository of its own gives no project, but its folder and the project above');
    eq(lookup('/r/a/wt/src', ['/r/a/.git']), [y.path, undefined, undefined, ['/r/a/wt', '/r/a']], 'lookup: a worktree and the project\'s own repository are no border');
  }

  // ── A repository of its own in a project, not registered ──
  // Its cards must not end up on the outer project's board.
  atOnce('home-own-repo', async (a, s) => {
    let r;
    const newRepo = (...parts: string[]) => { const m = folder(...parts); git(m, 'init', '-q'); git(m, 'commit', '-qm', 'x', '--allow-empty'); return m; };
    const outer = newRepo('collection');
    const inner = newRepo('collection', 'app');
    const [plan, archive] = ['PLAN.md', 'PLAN-ARCHIVE.md'].map(f => join(outer, f));
    // The card lacks an id and has a Swedish field line, so repair --write has something to
    // write.
    writeFileSync(plan, '# Collection\n\n## Backlog\n\n### Old card\n- **Typ:** bug\n\n## Done\n');
    writeFileSync(archive, '# Archive\n');
    eq((await s.register(outer)).status, 201, 'CONTROL the outer folder is registered');
    writeFileSync(join(dir, 'ops.json'), JSON.stringify({ ops: [{ op: 'add', title: 'Zebra', column: 'backlog' }] }));
    const commands = [
      ['list'], ['search', 'Old'], ['add', 'Giraffe'], ['apply', join(dir, 'ops.json')], ['header', 'add', 'Heading', '--column', 'backlog'],
      ['doc-title', 'Changed'], ['doc-title', 'Changed', '--archive'], ['column', 'add', 'later'], ['repair', '--write'],
    ];
    const files = [read(plan), read(archive)];
    const messages = `wahss: ${inner} is a git repository of its own and is not registered as a project, so nothing was done. `
      + 'To give it a board, run wahss init in that folder. To use the project "collection" above it, add --project "collection".\n';
    for (const cwd of [inner, folder('collection', 'app', 'src')]) {
      for (const args of commands) {
        r = await s.wahss(cwd, ...args);
        eq([r.code, r.out, r.err], [1, '', messages], `own repository in ${cwd.slice(outer.length)}, wahss ${args[0]}: exit 1 and the same message`);
      }
    }
    eq([read(plan), read(archive)], files, 'own repository: the outer project\'s files are byte-identical');
    r = await s.wahss(inner, 'pause');
    truthy(r.code === 0 && r.out === '' && /no project on the board/.test(r.err), `own repository: no pause, exit 0 (${r.err})`);
    // If a pause was made anyway, every write below would wait for it to run out.
    await s.call('DELETE', '/api/pause/collection');
    for (const args of commands) {
      r = await s.wahss(inner, ...args, '--project', 'collection');
      eq(r.code, 0, `own repository, wahss ${args[0]} --project: works (${r.err})`);
    }
    eq([/### Giraffe/, /### Zebra/, /### Heading/, /^# Changed/, /## Later/, /\*\*Type:\*\* bug/].map(x => x.test(read(plan) ?? '')), Array(6).fill(true), 'CONTROL with --project every change was written in the outer project');

    // The project's own folders: the root, a subfolder, a worktree and a submodule.
    git(outer, 'worktree', 'add', '-q', join(outer, '.claude', 'worktrees', 'x'));
    writeFileSync(join(folder('collection', 'module'), '.git'), 'gitdir: ../.git/modules/module\n');
    for (const [n, cwd] of [['the root', outer], ['a subfolder', folder('collection', 'docs')], ['worktree', join(outer, '.claude', 'worktrees', 'x')], ['a submodule', join(outer, 'module')]]) {
      r = await s.wahss(cwd, 'add', `The card ${n}`, '--no-related');
      eq([r.code, r.err, read(plan)?.includes(`### The card ${n}`)], [0, '', true], `${n}: belongs to the project, no text on stderr`);
    }

    // The pause: the right project in both orders of the registry, never the other one.
    const wt = join(dir, 'collection-wt');
    git(inner, 'worktree', 'add', '-q', wt);
    r = await s.wahss(inner, 'init');
    eq(r.code, 0, 'own repository: wahss init registers it');
    symlinkSync(outer, join(dir, 'collection-link'));
    const orders = [[line('collection', outer), line('app', inner)], [line('app', inner), line('collection', outer)],
      [line('collection', join(dir, 'collection-link')), line('app', join(dir, 'collection-link', 'app'))]];
    for (const [i, projects] of orders.entries()) {
      writeFileSync(a.register, JSON.stringify({ projects }));
      for (const [cwd, expected] of [[inner, 'app'], [join(inner, 'src'), 'app'], [wt, 'app'], [outer, 'collection']]) {
        r = await s.wahss(cwd, 'pause');
        const paused: string[] = [];
        for (const p of projects) if ((await s.call('GET', `/api/pause/${p.name}`)).data.paused) paused.push(p.name);
        eq([r.code, paused], [0, [expected]], `pause from ${cwd.slice(dir.length)}, registry order ${i}: only ${expected}`);
        await s.wahss(cwd, 'resume');
        for (const p of projects) await s.call('DELETE', `/api/pause/${p.name}`);
      }
      r = await s.wahss(join(inner, 'src'), 'add', `Own ${i}`, '--no-related');
      eq([r.code, read(join(inner, 'PLAN.md'))?.includes(`### Own ${i}`)], [0, true], `registry order ${i}: the card ends up in the inner project`);
    }
  });

  // ── A worktree belongs to the main checkout's project, wherever it is ──
  {
    const link = (text: string, linked = false) => parseGitLink(text, '/r/a/wt', () => linked);
    eq(link('gitdir: /r/b/.git/worktrees/wt\n'), { main: '/r/b' }, '.git file: worktree');
    eq(link('gitdir: ../../b/.git/worktrees/wt\n'), { main: '/r/b' }, '.git file: worktree with a relative path');
    eq([link('gitdir: ../.git/modules/m\n'), link('gitdir: /r/b/.git/worktrees/x/modules/m\n')], [{}, {}], '.git file: submodule, also in a worktree');
    for (const [n, x] of [['empty', link('')], ['junk', link('hello\n')], ['a bare repository', link('gitdir: /r/b.git/worktrees/wt\n')], ['a worktree of a submodule', link('gitdir: /r/b/.git/modules/m/worktrees/wt\n', true)]] as const) {
      eq([typeof x.problem, x.main], ['string', undefined], `.git file, ${n}: cannot be decided`);
    }
  }
  atOnce('home-worktree', async (a, s) => {
    let r;
    const saml = folder('treecoll'), app = folder('treecoll', 'app'), subProject = folder('treecoll', 'app', 'package');
    const source = folder('module-source');
    for (const m of [saml, app, source]) { git(m, 'init', '-q'); git(m, 'commit', '-qm', 'x', '--allow-empty'); }
    git(app, 'submodule', '--quiet', 'add', source, 'module');
    writeFileSync(join(subProject, 'x'), '');
    git(app, 'add', 'package/x', 'module', '.gitmodules');
    git(app, 'commit', '-qm', 'y');
    const beside = join(saml, 'app-wt'), inside = join(app, '.claude', 'worktrees', 'x'), outside = join(dir, 'app-ute');
    for (const wt of [beside, inside, outside]) git(app, 'worktree', 'add', '-q', wt);
    for (const [m, n] of [[saml, 'saml'], [app, 'app'], [subProject, 'package']]) writeFileSync(join(m, 'PLAN.md'), `## Backlog\n\n### Card in ${n}\n`);
    const plans = () => [saml, app, subProject].map(m => read(join(m, 'PLAN.md')));
    const [rSaml, rApp, rPackage] = [line('saml', saml), line('app', app), line('package', subProject)];
    const writeRegistry = (...projects: object[]) => writeFileSync(a.register, JSON.stringify({ projects }));
    let nr = 0;
    const paused = async () => {
      const out: string[] = [];
      for (const p of lines(a)) if ((await s.call('GET', `/api/pause/${p.name}`)).data.paused) out.push(p.name);
      return out.sort();
    };
    // The same answer for reads and writes, and only that project's file changes. The pause
    // also covers the other projects in the same repository (`inRepo`).
    const belongsTo = async (text: string, cwd: string, name: string, inRepo = [name]) => {
      const before = plans();
      const list = await s.wahss(cwd, 'list');
      eq([list.code, list.err, list.out.match(/Card in \w+/g)], [0, '', [`Card in ${name}`]], `${text}, list: ${name}`);
      const title = `Added ${++nr}`;
      const add = await s.wahss(cwd, 'add', title, '--no-related');
      const changed = plans().flatMap((p, i) => (p === before[i] ? [] : [['saml', 'app', 'package'][i]]));
      eq([add.code, add.err, changed], [0, '', [name]], `${text}, add: ${name}`);
      await s.wahss(cwd, 'pause');
      eq(await paused(), inRepo, `${text}, pause: ${inRepo}`);
      await s.wahss(cwd, 'resume');
      for (const p of lines(a)) await s.call('DELETE', `/api/pause/${p.name}`);
    };
    const isRefused = async (text: string, cwd: string, messages: string, inRepo: string[] = []) => {
      const before = plans();
      for (const args of [['list'], ['add', 'Wrong place']]) {
        const x = await s.wahss(cwd, ...args);
        eq([x.code, x.out, x.err], [1, '', `wahss: ${messages}\n`], `${text}, ${args[0]}: exit 1 and the message`);
      }
      const p = await s.wahss(cwd, 'pause');
      eq([p.code, p.out.match(/^paused\t\w+/gm) ?? [], p.err.split('\n').length, await paused()], [0, inRepo.map(n => `paused\t${n}`), inRepo.length ? 1 : 2, inRepo], `${text}, pause: ${inRepo.length ? inRepo : 'no pause, one line'} and exit 0`);
      for (const q of lines(a)) await s.call('DELETE', `/api/pause/${q.name}`);
      eq(plans(), before, `${text}: no project's file changes`);
    };

    for (const [i, order] of [[rSaml, rApp, rPackage], [rPackage, rApp, rSaml]].entries()) {
      writeRegistry(...order);
      // The order can only matter where the outer folder is above.
      for (const [n, wt] of [['beside', beside], ['inside', inside], ['outside', outside]].slice(0, i ? 1 : 3)) {
        await belongsTo(`worktree ${n}, registry order ${i}`, wt, 'app', ['app', 'package']);
        await belongsTo(`worktree ${n}, the folder of a deeper project, registry order ${i}`, join(wt, 'package'), 'package', ['app', 'package']);
      }
    }
    await belongsTo('a submodule', join(app, 'module'), 'app');
    // The submodule checked out in a worktree: its .git file points into the worktree's git
    // folder.
    git(beside, 'submodule', '--quiet', 'update', '--init');
    await belongsTo('a submodule in a worktree beside it', join(beside, 'module'), 'app');

    // init never registers a worktree, and creates no file.
    const register = read(a.register);
    for (const wt of [beside, inside, outside]) {
      r = await s.wahss(wt, 'init');
      eq([r.code, r.err.includes(`${wt} is a linked git worktree`), read(a.register), existsSync(join(wt, 'PLAN.md'))], [1, true, register, false], `init in ${wt.slice(dir.length)}: refused (${r.err})`);
    }

    // An operations file in the worktree's root is noticed also when the worktree is outside.
    writeFileSync(join(outside, 'wahss-ops.json'), '{"ops":[]}');
    r = await s.wahss(outside, 'projects');
    truthy(r.code === 0 && r.err.includes(join(outside, 'wahss-ops.json')), `worktree outside: an operations file left behind is mentioned (${r.err})`);

    // The main checkout is not registered: never the project above.
    writeRegistry(rSaml);
    for (const wt of [beside, inside, outside]) {
      await isRefused(`main checkout not registered, ${wt.slice(dir.length)}`, wt, `${wt} is a git worktree of ${app}, which is not registered as a project, so nothing was done. `
        + `To give it a board, run wahss init in ${app}. To use the project "saml" above it, add --project "saml".`);
    }
    writeRegistry(rPackage);
    await isRefused('only a deeper project registered, the worktree\'s root', outside, `${outside} is a git worktree of ${app}, which is not registered as a project, so nothing was done. To give it a board, run wahss init in ${app}.`, ['package']);

    // A .git file that cannot be understood.
    writeRegistry(rSaml, rApp);
    const broken = folder('treecoll', 'broken');
    writeFileSync(join(broken, '.git'), 'hello\n');
    await isRefused('broken .git-file', broken, `${join(broken, '.git')} can't be used to tell which project this folder belongs to: it does not contain a gitdir line. Nothing was done. Choose a project with --project NAME.`);
    const moduleTree = join(saml, 'module-wt');
    git(join(app, 'module'), 'worktree', 'add', '-q', moduleTree);
    await isRefused('a worktree of a submodule', moduleTree, `${join(moduleTree, '.git')} can't be used to tell which project this folder belongs to: it points to ${join(app, '.git', 'modules', 'module', 'worktrees', 'module-wt')}, `
      + 'which belongs neither to a worktree of an ordinary checkout nor to a submodule. Nothing was done. Choose a project with --project NAME.');

    // ── The pause covers every project whose PLAN.md is in the repository ──
    // The commit touches the whole repository. The output for a single project must stay as it
    // is, since a hook may read it.
    writeRegistry(rSaml, rApp, rPackage);
    const without = (x: { out: string; }) => x.out.replace(/\d+ s$/gm, 'N s');
    const holderFile = join(app, '.git', 'wahss-pause-holder');
    for (const [cwd, name] of [[app, ['app', 'package']], [subProject, ['package', 'app']], [saml, ['saml']]] as [string, string[]][]) {
      const p = await s.wahss(cwd, 'pause');
      eq([p.code, without(p), p.err, await paused()], [0, name.map(n => `paused\t${n}\tN s\n`).join(''), '', [...name].sort()], `pause from ${cwd.slice(dir.length)}: ${name}`);
      const u = await s.wahss(cwd, 'resume');
      eq([u.code, u.out, u.err, await paused()], [0, name.map(n => `resumed\t${n}\tfree\n`).join(''), '', []], `resume from ${cwd.slice(dir.length)}: releases the same projects`);
      eq(existsSync(holderFile), false, 'resume: the holder\'s file is gone');
    }
    await s.wahss(app, 'pause', '--project', 'package');
    eq(await paused(), ['package'], 'pause with --project: only that project');
    await s.wahss(app, 'pause');
    const all = await s.wahss(app, 'resume', '--all');
    eq([all.out, await paused()], ['resumed\tapp\tall\nresumed\tpackage\tall\n', []], 'resume --all: the same projects');
    rmSync(holderFile, { force: true });
    // A server that only manages one of them: the other is paused anyway, and the holder's
    // file, the key to the pause that was not released, stays.
    {
      const stub = createServer((q, answer) => {
        answer.setHeader('Content-Type', 'application/json');
        if (q.url === '/api/projects') return void answer.end(JSON.stringify({ projects: [rApp, rPackage] }));
        if (q.url?.startsWith('/api/pause/app')) { answer.statusCode = 500; return void answer.end('{}'); }
        answer.end(JSON.stringify({ project: 'package', holder: 'the-owner-123', expiresAt: Date.now() + 600_000, paused: false }));
      });
      await new Promise<void>(ok => stub.listen(0, '127.0.0.1', ok));
      const url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
      const p = await run(['pause'], a, app, { WAHSS_URL: url });
      eq([p.code, without(p), /500/.test(p.err)], [0, 'paused\tpackage\tN s\n', true], 'pause where one project fails: the other is paused, exit 0');
      const u = await run(['resume'], a, app, { WAHSS_URL: url });
      eq([u.code, u.out, read(holderFile)], [0, 'resumed\tpackage\tfree\n', 'the-owner-123\n'], 'resume where one project fails: the holder\'s file stays');
      stub.close();
      stub.closeAllConnections();
      rmSync(holderFile, { force: true });
    }

    // ── The path in the registry or the .git file is not the one on disk ──
    writeRegistry(rSaml, rApp);
    symlinkSync(saml, join(dir, 'treelink'));
    const pointer = read(join(outside, '.git')) as string;
    writeFileSync(join(outside, '.git'), pointer.replace(saml, join(dir, 'treelink')));
    eq(read(join(outside, '.git')) === pointer, false, 'CONTROL the .git file points through the symlink');
    await belongsTo('a worktree whose .git file points through a symlink', outside, 'app');
    writeFileSync(join(outside, '.git'), pointer);
    if (existsSync(join(saml, 'APP'))) {
      // The folder was called APP when it was registered and when the worktree was created.
      writeRegistry(rSaml, line('app', join(saml, 'APP')));
      await belongsTo('the folder\'s case has changed since it was registered', app, 'app');
      writeRegistry(rSaml, rApp);
      writeFileSync(join(outside, '.git'), pointer.replace(app, join(saml, 'APP')));
      eq(read(join(outside, '.git')) === pointer, false, 'CONTROL the .git file has the old case');
      await belongsTo('the main checkout\'s case has changed since the worktree was created', outside, 'app');
      writeFileSync(join(outside, '.git'), pointer);
    } else console.log('SKIPPED  case: the file system tells upper from lower case');
  });

  // ── Help, and the way in ──
  for (const args of [['--help'], ['-h'], ['add', '--help']]) {
    const x = await s.wahss(first, ...args);
    truthy(x.code === 0 && /wahss init/.test(x.err + x.out) && !/edit PLAN\.md|by hand/i.test(x.err + x.out), `wahss ${args.join(' ')}: exit 0, without advice to edit by hand`);
  }
  eq((await s.wahss(first)).code, 1, 'wahss without a command: exit 1');
  r = await s.wahss(folder('unknown'), 'add', 'X');
  truthy(r.code === 1 && /To add this folder as a project, run: wahss init/.test(r.err), 'wahss add outside every project: mentions wahss init');

  // ── An existing PLAN.md never changes ──
  const plans: [string, string][] = [
    ['swedish', '# S – Plan\n\n---\n\n## 📋 Backlog\n\n### Card\nText.\n- **Typ:** bug\n- **Id:** k-1\n\n## ✅ Done\n'],
    ['english', '# E – Plan\n\n## Backlog\n\n### Card\nText.\n- **Type:** bug\n- **Id:** k-1\n\n## Done\n'],
    ['crlf', '# C\r\n\r\n## Backlog\r\n\r\n### Card\r\n- **Id:** k-1\r\n'],
    ['without-line-ending', '# U\n\n## Backlog\n\n### Card\n- **Id:** k-1'],
    ['without-heading', '## Backlog\n'],
    ['bom', '\ufeff# B\n\n## Backlog\n'],
  ];
  for (const [n, text] of plans) {
    const m = planI(n, text);
    r = await s.wahss(m, 'init');
    truthy(r.code === 0 && /already existed and was not changed/.test(r.err), `existing plan, ${n}: registered (${r.err})`);
    eq(read(join(m, 'PLAN.md')), text, `existing plan, ${n}: byte-identical`);
    eq(lines(a).at(-1), { name: n, path: join(m, 'PLAN.md') }, `existing plan, ${n}: is in the registry`);
  }

  // A BOM comes along through a write.
  r = await s.wahss(join(dir, 'bom'), 'add', 'Card after BOM');
  const withBom = readFileSync(join(dir, 'bom', 'PLAN.md'));
  eq([r.code, withBom.subarray(0, 6).toString('hex'), withBom.includes('### Card after BOM')], [0, 'efbbbf232042', true], 'BOM: still first in the file after wahss add');

  // ── Refused: nothing is registered and no file is changed or created ──
  const count = lines(a).length;
  const untouched = read(a.register);
  const isRefused = async (label: string, d: unknown, name: unknown, status: number, re: RegExp) => {
    const x = await s.register(d, name);
    eq(x.status, status, `${label}: ${status}`);
    truthy(re.test(x.data?.error ?? ''), `${label}: says why (${x.data?.error})`);
    eq(read(a.register), untouched, `${label}: the registry untouched`);
  };
  for (const [n, text, re] of [
    // Every `##` heading is a column, so a file without columns is one without `##`. A file
    // with only an own heading is accepted: column-e2e-test.ts.
    ['free-text', '# My plans\n\nBuy paper.\n\n### Notes\n', /no columns.*"## Backlog"/],
    ['bom-directly-before-the-column', '\ufeff## Backlog\n', /starts with an invisible byte order mark \(BOM\).*without BOM/],
    ['bom-hidden-first-column', '\ufeff## Backlog\n\n### Card\n\n## Done\n', /starts with an invisible byte order mark \(BOM\)/],
    ['bom-without-columns', '\ufeff# Free text\n', /no columns/],
    ['double-column', '# D\n\n## Doing\n\n## 🚀 Doing\n', /can't be read as a plan: .*two headings/],
  ] as [string, string, RegExp][]) {
    const m = planI(n, text);
    await isRefused(n, m, undefined, 422, re);
    eq(read(join(m, 'PLAN.md')), text, `${n}: the file byte-identical`);
  }
  folder('plan-folder', 'PLAN.md');
  // Latin-1: å is a single byte. Read as UTF-8 it becomes a replacement character, which the
  // first change would write back.
  const latin = folder('latin1');
  const latinText = Buffer.from('# L\n\n## Backlog\n\n### Café visit\n', 'latin1');
  writeFileSync(join(latin, 'PLAN.md'), latinText);
  await isRefused('not UTF-8', latin, undefined, 422, /is not UTF-8 text\. Save it as UTF-8/);
  eq(readFileSync(join(latin, 'PLAN.md')).equals(latinText), true, 'not UTF-8: the file byte-identical');
  await isRefused('PLAN.md is a folder', join(dir, 'plan-folder'), undefined, 422, /EISDIR/);
  const tree = folder('worktree');
  writeFileSync(join(tree, '.git'), 'gitdir: /x/.git/worktrees/w\n');
  await isRefused('worktree', tree, undefined, 400, /linked git worktree/);
  eq(existsSync(join(tree, 'PLAN.md')), false, 'worktree: no file');
  {
    // A real worktree outside the repository.
    const repo = folder('mono', 'repo');
    folder('mono', 'repo', 'app', 'src');
    writeFileSync(join(repo, 'app', 'PLAN.md'), '## Backlog\n');
    writeFileSync(join(repo, 'app', 'src', 'x'), '');
    for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=x', '-c', 'user.email=x@x', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'x'], ['worktree', 'add', '-q', join(dir, 'mono', 'wt')]]) {
      const g = spawnSync('git', args, { cwd: repo, env: cleanEnv(a), encoding: 'utf8' });
      if (g.status !== 0) throw new Error(`git ${args.join(' ')}: ${g.stderr}`);
    }
    const wt = join(dir, 'mono', 'wt');
    symlinkSync(join(wt, 'app'), join(dir, 'mono', 'shortcut'));
    writeFileSync(a.register, JSON.stringify({ projects: [...lines(a), { name: 'app', path: join(repo, 'app', 'PLAN.md') }] }));
    const withNew = read(a.register);
    for (const [n, cwd, args] of [['the root', wt, []], ['a subfolder', join(wt, 'app', 'src'), []], ['wt/app --name', join(wt, 'app'), ['--name', 'Copy']], ['a symlink into the worktree', join(dir, 'mono', 'shortcut'), []]] as [string, string, string[]][]) {
      r = await s.wahss(cwd, 'init', ...args);
      truthy(r.code === 1 && r.err.includes(`${wt} is a linked git worktree`), `worktree outside, ${n}: refused (${r.err})`);
      eq([read(a.register), existsSync(join(wt, 'app', 'src', 'PLAN.md')), existsSync(join(wt, 'PLAN.md'))], [withNew, false, false], `worktree outside, ${n}: nothing registered, no file`);
    }
    eq((await s.register(join(dir, 'mono', 'shortcut'), 'Via API')).status, 400, 'worktree outside through a symlink in the call: 400');
    writeFileSync(a.register, untouched as string);
    // CONTROL: the subfolder in the main checkout, with .git as a folder above, works.
    eq((await s.register(join(repo, 'app'))).status, 201, 'a subfolder in the main checkout: registered');
    writeFileSync(a.register, untouched as string);
  }
  const dangling = folder('dangling');
  symlinkSync(join(dir, 'target.md'), join(dangling, 'PLAN.md'));
  await isRefused('a dangling symlink', dangling, undefined, 409, /already a PLAN\.md/);
  eq(existsSync(join(dir, 'target.md')), false, 'dangling symlink: the target is not created');
  await isRefused('the folder is missing', join(dir, 'no-such'), undefined, 404, /no such folder/);
  eq(existsSync(join(dir, 'no-such')), false, 'the folder is missing: not created');
  await isRefused('a relative path', 'project', undefined, 400, /absolute path/);
  await isRefused('no path', undefined, undefined, 400, /absolute path/);
  const newDir = folder('new');
  for (const [n, re] of [['', /needs a name/], ['  ', /needs a name/], ['a\nb', /single line/], ['a\tb', /single line/], ['a\u2028b', /single line/], ['..', /can't be used/], ['.', /can't be used/], [7, /must be text/]] as [unknown, RegExp][]) {
    await isRefused(`the name ${JSON.stringify(n)}`, newDir, n, 400, re);
  }
  // The same real file: locks are counted per name, so two names would get past them.
  symlinkSync(first, join(dir, 'shortcut'));
  await isRefused('the same folder through a symlink', join(dir, 'shortcut'), 'Shortcut', 409, /already registered as "My project/);
  const linked = folder('linked');
  symlinkSync(join(dir, 'english', 'PLAN.md'), join(linked, 'PLAN.md'));
  await isRefused('PLAN.md is a symlink to another project\'s', linked, undefined, 409, /already registered as "english"/);
  if (existsSync(join(dir, 'ENGLISH'))) await isRefused('the same folder in capitals', join(dir, 'ENGLISH'), 'Uppercase', 409, /already registered as "english"/);
  await isRefused('a taken name, in another case and NFD', newDir, 'MY PROJECT ÅÄÖ'.normalize('NFD'), 409, /already named .*--name NAME/);
  eq(existsSync(join(newDir, 'PLAN.md')), false, 'refused name: no file is created');

  // An entry whose file is missing counts too: the folder is the identity.
  const withoutFile = folder('without-file');
  writeFileSync(a.register, JSON.stringify({ projects: [...lines(a), { name: 'Waiting', path: join(withoutFile, 'PLAN.md') }] }));
  symlinkSync(withoutFile, join(dir, 'shortcut-2'));
  eq((await s.register(join(dir, 'shortcut-2'), 'Double')).status, 409, 'the same folder without a file yet, through a symlink: 409');
  r = await s.wahss(withoutFile, 'init');
  truthy(r.code === 0 && existsSync(join(withoutFile, 'PLAN.md')), 'registered without a file: wahss init creates it');
  // ── An interrupted init leaves a PLAN.md of 0 bytes ──
  {
    const empty = planI('aborted-file', '');
    writeFileSync(a.register, untouched as string);
    r = await s.wahss(empty, 'init');
    eq([r.code, read(join(empty, 'PLAN.md'))], [0, bootstrapPlanText('aborted-file')], 'a PLAN.md of 0 bytes: init fills it');
    writeFileSync(join(empty, 'PLAN.md'), '');
    r = await s.wahss(empty, 'init');
    eq([r.code, read(join(empty, 'PLAN.md'))], [0, bootstrapPlanText('aborted-file')], 'a PLAN.md of 0 bytes in a registered project: init fills it');
    writeFileSync(a.register, untouched as string);
    const blank = planI('blank-file', '\n');
    await isRefused('a PLAN.md with only a blank line', blank, undefined, 422, /no columns/);
    eq(read(join(blank, 'PLAN.md')), '\n', 'a PLAN.md with only a blank line: not changed');
  }

  // ── A moved folder: the entry in the registry points to a file that does not exist ──
  {
    const old = join(dir, 'earlier', 'moved', 'PLAN.md');
    const newDir = planI(join('now', 'moved'), '## Backlog\n');
    writeFileSync(a.register, JSON.stringify({ projects: [{ name: 'moved', path: old }] }));
    const x = await s.register(newDir);
    truthy(x.status === 409 && x.data.error.includes(old) && x.data.error.includes(`change its path in ${a.register} to ${join(newDir, 'PLAN.md')}`) && !/another name/.test(x.data.error), `moved folder: says which entry to change (${x.data?.error})`);
    writeFileSync(a.register, untouched as string);
  }

  // ── Two projects with the same folder name ──
  await s.register(folder('job', 'app'));
  r = await s.wahss(folder('home', 'app'), 'init');
  truthy(r.code === 1 && /another project is already named "app"/.test(r.err) && !existsSync(join(dir, 'home', 'app', 'PLAN.md')), 'the same name: refused, no file');
  r = await s.wahss(join(dir, 'home', 'app'), 'init', '--name', 'App home');
  eq([r.code, lines(a).slice(count).map(p => p.name)], [0, ['app', 'App home']], 'the same name: --name solves it');
  mkdirSync(join(dir, 'job', 'app', '.git'), { recursive: true });

  // ── A strange web page cannot register ──
  const earlier = read(a.register);
  const simple = await fetch(`${s.url}/api/projects`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ dir: newDir }) });
  eq(simple.status, 415, 'text/plain: 415');
  const foreign = await new Promise<number | undefined>((ok, error) => {
    const q = request(`${s.url}/api/projects`, { method: 'POST', headers: { Host: 'evil.example', 'Content-Type': 'application/json' } }, answer => { answer.resume(); ok(answer.statusCode); });
    q.on('error', error);
    q.end(JSON.stringify({ dir: newDir }));
  });
  eq(foreign, 421, 'a strange Host: 421');
  eq([read(a.register), existsSync(join(newDir, 'PLAN.md'))], [earlier, false], 'strange calls: nothing registered, no file');
  const unknown = await s.call('POST', '/api/projects', { dir: newDir, color: '#fff' }, { 'X-Wahss-Client': 'cli' });
  eq(unknown.status, 400, 'an unknown field from the CLI: 400');

  // ── Calls at the same time ──
  const par = await Promise.all(['p1', 'p2', 'p3'].map(n => s.wahss(folder(n), 'init')));
  eq([par.map(x => x.code), lines(a).slice(-3).map(p => p.name).sort()], [[0, 0, 0], ['p1', 'p2', 'p3']], 'init at the same time: every entry is there');
  const same = await Promise.all([1, 2].map(i => s.register(folder('shared'), `Shared ${i}`)));
  eq(same.map(x => x.status).sort(), [201, 409], 'init at the same time in one folder: one wins');

  // ── The registry: a symlink, permissions and unknown keys are kept ──
  const real = join(dir, 'dotfiles.json');
  writeFileSync(real, JSON.stringify({ agents: { code: 'Code' }, own: 1, projects: [{ name: 'Old', path: '~/x/PLAN.md', color: '#123456' }] }));
  chmodSync(real, 0o600);
  rmSync(a.register);
  symlinkSync(real, a.register);
  // A reader that has already opened the registry must see the whole old list: the file is
  // replaced with rename and never rewritten in place.
  const before2 = read(real);
  const reader = openSync(real, 'r');
  eq((await s.register(newDir)).status, 201, 'a symlinked registry: registered');
  eq(readFileSync(reader, 'utf8'), before2, 'the registry: a file already open does not change under its reader');
  closeSync(reader);
  eq(lstatSync(a.register).isSymbolicLink(), true, 'a symlinked registry: the link is still there');
  eq(JSON.parse(read(real) as string), {
    agents: { code: 'Code' }, own: 1,
    projects: [{ name: 'Old', path: '~/x/PLAN.md', color: '#123456' }, { name: 'new', path: join(newDir, 'PLAN.md') }],
  }, 'the registry: old entries, agents and unknown keys are kept');
  eq(statSync(real).mode & 0o777, 0o600, 'the registry: the permissions are kept');
  eq([...readdirSync(dir), ...readdirSync(dirname(a.register))].filter(f => /\.tmp-/.test(f)), [], 'the registry: no temporary file left');

  // If the temporary file cannot be written it is cleaned up, so the next attempt works.
  if (process.getuid?.() !== 0) {
    const temp = `${real}.tmp-${s.pid}`;
    writeFileSync(temp, 'rest', { mode: 0o400 });
    const m = folder('tidied');
    const before2 = read(real);
    eq([(await s.register(m)).status, existsSync(temp), read(real)], [503, false, before2], 'failed write: 503, the registry untouched, no temporary file left');
    eq((await s.register(m)).status, 201, 'failed write: the next attempt works');
    // A write-protected project folder is for the user to correct, not a 500.
    const locked = folder('locked');
    chmodSync(locked, 0o500);
    const x = await s.register(locked);
    truthy(x.status === 403 && x.data?.error.includes(locked) && /read-only/.test(x.data?.error), `write-protected folder: 403 with the folder's name (${x.status} ${x.data?.error})`);
    chmodSync(locked, 0o700);
  }

  // ── A broken registry is never overwritten ──
  const left = folder('left');
  for (const text of ['{ "projects": [', '{}']) {
    writeFileSync(real, text);
    const x = await s.register(left);
    eq([x.status, read(real), existsSync(join(left, 'PLAN.md'))], [503, text, false], `broken registry ${text}: 503, untouched, no PLAN.md`);
  }
  r = await s.wahss(left, 'init');
  truthy(r.code === 1 && r.err.includes(a.register), 'broken registry: wahss init gives the file\'s name');
  rmSync(a.register);
  eq([(await s.register(left)).status, existsSync(a.register)], [503, false], 'registry gone: 503, no new one is created');
  // The error says how to start over, and the advice works without a restart.
  const history = join(a.state, 'last-server-writes.json');
  const missing = (await s.call('GET', '/api/projects')).data.error;
  truthy(missing.includes(`To start over with no projects instead, delete ${history}`), `registry gone: says how to start over (${missing})`);
  rmSync(history);
  eq([(await s.register(left)).status, lines(a).map(p => p.name)], [201, ['left']], 'starting over: init registers in a new registry');
  await s.stop();

  // ── A new computer where the registry cannot be written ──
  if (process.getuid?.() !== 0) {
    const b = home('home-b');
    mkdirSync(dirname(b.register));
    chmodSync(dirname(b.register), 0o500);
    s = await start(b);
    const m = folder('aborted');
    const x = await s.register(m);
    truthy(x.status === 503 && /could not write the project list/.test(x.data?.error), `the registry cannot be written: 503 (${x.data?.error})`);
    eq((await s.call('GET', '/api/projects')).status, 200, 'interrupted registration: the server is not locked');
    chmodSync(dirname(b.register), 0o700);
    r = await s.wahss(m, 'init');
    eq([r.code, lines(b).length], [0, 1], 'interrupted registration: wahss init again repairs it');
    await s.stop();
  }
  await Promise.all(block);
  if (blockErrors.length) throw blockErrors[0];
}

try {
  await core();
  if (!process.argv.includes('--core')) await everything();
} finally {
  for (const b of children) b.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\ninit-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
