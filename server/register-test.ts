// The project registry and the places on disk (server/paths.ts, server/project-registry.ts).
// Part of `npm run test:fast`.
//
// A process uses exactly one registry file, and an error in it gives 503 with the file's name,
// never another file and never an empty list.
//
// Everything runs on a COPY of server/ and bin/ in a temporary folder, with its own HOME and
// port and without any WAHSS_* variables: the default places are what is tested, so they must
// not lead to the computer's real registry or logs. The copy has a valid `server/config.json`
// with a project of its own; without it, code that does read the repository's file would pass
// too.

import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { registryPath, stateDirectory } from './paths.ts';
import { findNodeModulesUp } from '../tools/mutate/node-modules.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let failed = 0, passed = 0;
function eq(got, expected, label) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}
function truthy(v, label) {
  if (v) passed++; else { failed++; console.log(`FAIL  ${label}  (expected truthy, got ${JSON.stringify(v)})`); }
}

const PLAN = '# P – Plan\n\n---\n\n## Backlog\n\n### Card\nBody.\n- **Id:** card-1\n\n## Doing\n\n## Done\n';
const dir = mkdtempSync(resolve(tmpdir(), 'wahss-register-'));
const copy = join(dir, 'repo');
const children = new Set<any>();

function cleanEnv(home: string, extra: Record<string, string> = {}) {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of Object.keys(env)) if (/^(WAHSS|GIT)_/.test(k)) delete env[k];
  return { ...env, HOME: home, XPC_SERVICE_NAME: '', ...extra };
}
function newHome(name: string) {
  const home = join(dir, name);
  mkdirSync(join(home, '.wahss'), { recursive: true });
  return { home, register: join(home, '.wahss', 'config.json'), state: join(home, '.wahss', 'state') };
}
function newProject(name: string) {
  mkdirSync(join(dir, name), { recursive: true });
  const path = join(dir, name, 'PLAN.md');
  writeFileSync(path, PLAN);
  return { path, json: JSON.stringify({ projects: [{ name: name, path }], agents: { code: 'Code' } }) };
}
const freePort = () => new Promise<number>(r => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => { const { port } = probe.address() as AddressInfo; probe.close(() => r(port)); });
});

async function start(home: string, extra: Record<string, string> = {}) {
  const url = `http://127.0.0.1:${await freePort()}`;
  const proc = spawn('node', [join(copy, 'server', 'index.ts')], {
    cwd: dir, env: cleanEnv(home, { PORT: new URL(url).port, ...extra }), stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(proc);
  let log = '';
  proc.stdout.on('data', d => { log += d; });
  proc.stderr.on('data', d => { log += d; });
  // Any response will do: a broken registry answers 503.
  const end = Date.now() + 120_000;
  for (;;) {
    try { await fetch(`${url}/api/projects`); break; } catch { /* not up yet */ }
    if (Date.now() > end || proc.exitCode !== null) { console.log(log); throw new Error('the server did not start'); }
    await new Promise<void>(r => setTimeout(r, 50));
  }
  const call = async (method: string, path: string, body?: unknown, headers = {}) => {
    const res = await fetch(url + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const stop = () => new Promise<void>(r => { proc.on('exit', () => { children.delete(proc); r(); }); proc.kill(); });
  return { url, call, stop, log: () => log, names: async () => (await call('GET', '/api/projects')).data?.projects?.map(p => p.name) };
}
function wahss(home: string, url: string, ...args: string[]) {
  const r = spawnSync('node', [join(copy, 'bin', 'wahss'), ...args], { cwd: dir, env: cleanEnv(home, { WAHSS_URL: url }), encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

try {
  // ── The places ──
  eq(registryPath({}, '/home'), '/home/.wahss/config.json', 'place: the registry is in the home folder');
  eq(registryPath({ WAHSS_CONFIG: '/x/c.json' }, '/home'), '/x/c.json', 'place: WAHSS_CONFIG wins');
  for (const [name, create, expected] of [
    ['git-folder', p => mkdirSync(join(p, '.git')), 'logs'],
    ['git-file', p => writeFileSync(join(p, '.git'), 'gitdir: x\n'), 'logs'],
    ['without-git', () => {}, null],
  ] as [string, (p: string) => void, string | null][]) {
    const repo = join(dir, name);
    mkdirSync(repo);
    create(repo);
    eq(stateDirectory({}, '/home', repo), expected ? join(repo, expected) : '/home/.wahss/state', `place: the state, ${name}`);
    eq(stateDirectory({ WAHSS_STATE_DIR: '/s' }, '/home', repo), '/s', `place: WAHSS_STATE_DIR wins, ${name}`);
  }

  cpSync(join(ROOT, 'server'), join(copy, 'server'), { recursive: true });
  cpSync(join(ROOT, 'bin'), join(copy, 'bin'), { recursive: true });
  cpSync(join(ROOT, 'package.json'), join(copy, 'package.json'));
  cpSync(join(ROOT, 'tools', 'registry-check.ts'), join(copy, 'tools', 'registry-check.ts'));
  symlinkSync(findNodeModulesUp(ROOT) as string, join(copy, 'node_modules'));
  const decoy = newProject('Decoy');
  writeFileSync(join(copy, 'server', 'config.json'), decoy.json);

  // ── A new installation: no file, nothing written ──
  const a = newHome('home-a');
  const p = newProject('P');
  let s = await start(a.home);
  eq(await s.call('GET', '/api/projects').then(r => [r.status, r.data.projects]), [200, []], 'new installation: 200 and an empty list, not the repository\'s file');
  truthy(s.log().includes(`${a.register} (0 projects)`), 'the start log says which file');
  let c = wahss(a.home, s.url, 'projects');
  eq([c.code, c.out], [0, ''], 'wahss projects, empty list: exit 0, nothing on stdout');
  truthy(/~\/\.wahss\/config\.json/.test(c.err), 'wahss projects, empty list: one line on stderr');
  truthy(/wahss init/.test(c.err), 'the line says how to add a project');

  // ── The registry is read on every call ──
  writeFileSync(a.register, p.json);
  eq(await s.names(), ['P'], 'a new line shows without a restart');
  eq('agents' in (await s.call('GET', '/api/board/P')).data, false, 'names in the registry are not read: they are in PLAN.md');
  // As the CLI: then only last-server-writes.json is written, so that "gone" below tests the
  // right file and not last-ui-writes.json.
  eq((await s.call('POST', '/api/cards/P', { title: 'New', column: 'backlog' }, { 'X-Wahss-Client': 'cli' })).status, 200, 'a write with a working registry');
  eq(existsSync(join(a.state, 'last-ui-writes.json')), false, 'a write from the CLI leaves no last-ui-writes.json');
  truthy(existsSync(join(a.state, 'last-server-writes.json')) && existsSync(join(a.state, 'card-history.jsonl')), 'without .git: the state is in ~/.wahss/state');
  const afterWriting = readFileSync(p.path, 'utf8');

  // ── Every error gives 503 with the file name and the reason, for reads and writes ──
  const write = (t: string) => () => writeFileSync(a.register, t);
  const error: [string, () => void, string, string?][] = [
    ['broken JSON', write('{ "projects": ['), 'registry-not-json'],
    ['an empty file', write(''), 'registry-not-json'],
    ['BOM', write('\ufeff' + p.json), 'registry-not-json'],
    ['{}', write('{}'), 'registry-invalid', '"projects" must be a list'],
    ['null', write('null'), 'registry-invalid', '"projects" must be a list'],
    ['projects as an object', write('{"projects":{}}'), 'registry-invalid', '"projects" must be a list'],
    ['a line without a name', write(JSON.stringify({ projects: [{ name: 'A', path: '/a' }, { path: p.path }] })), 'registry-invalid', 'project 2 has no "name"'],
    ['a line without a path', write('{"projects":[{"name":"P"}]}'), 'registry-invalid', 'the project "P" needs a "path"'],
    ['a relative path', write('{"projects":[{"name":"P","path":"P/PLAN.md"}]}'), 'registry-invalid', 'the project "P" needs a "path"'],
    ['unreadable', () => { write(p.json)(); chmodSync(a.register, 0o000); }, 'registry-unreadable', 'EACCES'],
    ['a folder', () => mkdirSync(a.register), 'registry-unreadable', 'EISDIR'],
    ['a symlink without a target', () => symlinkSync(join(dir, 'no-such.json'), a.register), 'registry-broken-link'],
    ['gone', () => {}, 'registry-missing'],
    ['gone, with the state unreadable', () => chmodSync(a.state, 0o000), 'registry-missing'],
  ];
  // Permissions do not stop root, so this case cannot be tested as root.
  for (const [name, act, code, reason] of process.getuid?.() === 0 ? error.filter(f => !/unreadable/.test(f[0])) : error) {
    // Node 24.12 leaves a symlink without a target when rmSync has `force`.
    try { unlinkSync(a.register); } catch { rmSync(a.register, { recursive: true, force: true }); }
    act();
    for (const [method, route, body] of [['GET', '/api/projects'], ['GET', '/api/board/P'], ['POST', '/api/cards/P', { title: 'X', column: 'backlog' }]] as [string, string, unknown?][]) {
      const r = await s.call(method, route, body);
      eq(r.status, 503, `${name}: ${method} ${route} gives 503`);
      truthy(r.data?.error?.includes(a.register) && r.data.code === code, `${name}: ${method} ${route} says the file and the reason (${r.data?.code}: ${r.data?.error})`);
      if (reason) truthy(r.data?.params?.reason?.includes(reason) && r.data.error.includes(reason), `${name}: ${method} ${route} says what is wrong (${r.data?.params?.reason})`);
    }
  }
  chmodSync(a.state, 0o755);
  eq(readFileSync(p.path, 'utf8'), afterWriting, 'nothing was written in the project while the registry was broken');

  // The pause must never stop the hook, but the reason has to be true.
  c = wahss(a.home, s.url, 'pause', '--project', 'P');
  eq(c.code, 0, 'wahss pause with the registry gone: exit 0');
  truthy(/503/.test(c.err) && c.err.includes(a.register), `wahss pause says 503, not that the repository is not registered (${c.err})`);

  // ── Gone survives a restart; with the file back it works without one ──
  await s.stop();
  s = await start(a.home);
  eq((await s.call('GET', '/api/projects')).status, 503, 'gone: 503 after a restart too');
  truthy(/WARNING: .*missing/.test(s.log()), 'gone: the start log warns');
  c = wahss(a.home, s.url, 'projects');
  truthy(c.code === 1 && c.out === '' && c.err.includes(a.register), 'gone: wahss projects fails with the file\'s name');
  const real = join(dir, 'real.json');
  writeFileSync(real, p.json);
  symlinkSync(real, a.register);
  eq(await s.names(), ['P'], 'the file is back (as a symlink): the board answers without a restart');
  await s.stop();

  // ── WAHSS_CONFIG wins, and if it is broken the file in the home folder is not read ──
  const other = join(dir, 'other.json');
  writeFileSync(other, newProject('Other').json);
  s = await start(a.home, { WAHSS_CONFIG: other });
  eq(await s.names(), ['Other'], 'WAHSS_CONFIG wins over the file in the home folder');
  writeFileSync(other, '{');
  eq((await s.call('GET', '/api/projects')).status, 503, 'a broken WAHSS_CONFIG does not fall back to the file in the home folder');
  await s.stop();

  // ── .env is read before everything else: the whole state in ONE folder ──
  const d = newHome('home-d');
  writeFileSync(d.register, newProject('D').json);
  const envState = join(dir, 'state-ur-env');
  writeFileSync(join(copy, '.env'), `WAHSS_STATE_DIR=${envState}\nWAHSS_LOCK_ACTIVE_WINDOW_MS=1234\n`);
  s = await start(d.home);
  await s.call('POST', '/api/cards/D', { title: 'New', column: 'backlog' });
  await s.call('PUT', '/api/ui-state', { patch: { theme: 'dark' } });
  eq(['card-history.jsonl', 'ui-state.json', 'last-ui-writes.json', 'last-server-writes.json'].filter(f => !existsSync(join(envState, f))), [],
    'WAHSS_STATE_DIR in .env: every state file in that folder');
  eq(existsSync(d.state), false, 'WAHSS_STATE_DIR in .env: nothing in the default folder');
  truthy(/WAHSS_LOCK_ACTIVE_WINDOW_MS.* 1234 ms/.test(s.log()), '.env is loaded before lock.ts reads the environment');
  await s.stop();
  rmSync(join(copy, '.env'));

  eq(readFileSync(decoy.path, 'utf8'), PLAN, 'the repository\'s own config.json: the project in it is untouched');

  // ── The round trip test reads the same registry ──
  const roundtrip = (h: { home: string; }, extra = {}) => {
    const r = spawnSync('node', [join(copy, 'server', 'roundtrip-test.ts')], { cwd: dir, env: cleanEnv(h.home, extra), encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  let rt = roundtrip(d);
  truthy(rt.code === 0 && /Coverage: 1 of 1 /.test(rt.out) && !/no real PLAN\.md was tested/.test(rt.out), 'roundtrip: the project in the home folder\'s file is measured');
  rt = roundtrip(newHome('home-empty'));
  truthy(rt.code === 0 && /WARNING .*no real PLAN\.md was tested/.test(rt.out), 'roundtrip: an empty registry warns loudly but does not fail');
  const t = newHome('home-broken');
  writeFileSync(t.register, '{');
  rt = roundtrip(t, { WAHSS_FORCE_SAN_FAIL: '1' });
  truthy(rt.code === 1 && rt.out.includes('ERROR    ') && rt.out.includes(t.register), 'roundtrip: a broken registry fails with the file\'s name');
  truthy(/SAN {2}DIFF/.test(rt.out), 'roundtrip: the other checks run in spite of a broken registry');
  rt = roundtrip(t);
  eq(rt.code, 1, 'roundtrip: a broken registry fails on its own');

  // ── It must not pass on 0 of 0 when the server has written before ──
  // A real repository with a real worktree, whose own logs folder is empty.
  const header = join(dir, 'head');
  const tree = join(header, '.claude', 'worktrees', 'w');
  cpSync(copy, header, { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(header, '.gitignore'), 'node_modules\nlogs/\n');
  const g = newHome('home-gate');
  for (const args of [['init', '-q'], ['add', '.'],
    ['-c', 'user.name=x', '-c', 'user.email=x@x', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'x'],
    ['worktree', 'add', '-q', tree]]) {
    const r = spawnSync('git', args, { cwd: header, env: cleanEnv(g.home), encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  }
  const m = newProject('M');
  writeFileSync(join(dir, 'M', 'PLAN-ARCHIVE.md'), '# Archive\n\n## 2026-12\n\n#### One\n- **Id:** a-1\n');
  const gate = (repo: string, file: string, home = g.home) => {
    const r = spawnSync('node', [join(repo, 'server', file)], { cwd: dir, env: cleanEnv(home), encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  const states: [string, () => void][] = [
    ['the file is missing', () => rmSync(g.register, { force: true })],
    ['an empty list', () => writeFileSync(g.register, '{"projects":[]}')],
  ];
  for (const history of [false, true]) {
    if (history) {
      mkdirSync(join(header, 'logs'), { recursive: true });
      writeFileSync(join(header, 'logs', 'last-server-writes.json'), '{"M":1}');
    }
    for (const [state, act] of states) {
      act();
      for (const [variantName, repo] of [['main checkout', header], ['worktree', tree]]) for (const file of ['roundtrip-test.ts', 'search-test.ts']) {
        const r = gate(repo, file);
        const name = `${file}, ${variantName}, ${state}, ${history ? 'with' : 'without'} write history`;
        eq(r.code, history ? 1 : 0, name);
        truthy(history ? /last-server-writes\.json/.test(r.out) : /WARNING .*empty or missing/.test(r.out), `${name}: says why`);
      }
    }
  }
  writeFileSync(g.register, m.json);
  for (const file of ['roundtrip-test.ts', 'search-test.ts']) eq(gate(tree, file).code, 0, `${file}, worktree, a registry with projects and a write history: passes`);
  // Without git (a package) the history is in ~/.wahss/state.
  writeFileSync(a.register, '{"projects":[]}');
  eq(gate(copy, 'roundtrip-test.ts', a.home).code, 1, 'roundtrip, without git, an empty list with a write history in ~/.wahss/state: fails');
  // If the main checkout cannot be found the history is unknown, not absent.
  rmSync(g.register);
  writeFileSync(join(tree, '.git'), 'gitdir: /no-such\n');
  const unknown = gate(tree, 'roundtrip-test.ts');
  truthy(unknown.code === 1 && /git could not point out the main checkout/.test(unknown.out), 'roundtrip, git does not answer: fails');
} finally {
  for (const b of children) b.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nregister-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
