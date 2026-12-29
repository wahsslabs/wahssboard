// Tries the npm package as a new user: builds and packs it, installs the tarball globally with
// an empty prefix and a HOME of its own, and runs start → init → add → the board → mcp →
// restart.
//
//   npm run test:package        (also run by ./verify.sh --all)
//
// The prefix is a folder whose name starts with a dot, like the one nvm uses: the board once gave
// 404 from there, since Express does not serve files under such folders without `root`.
//
// Installs from npm's cache, without the network. What is missing there is fetched from the
// registry, and the test says so.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROOT, buildPackage, filesIn } from './build.ts';

let failures = 0;
function check(ok: unknown, what: string, got: unknown = '') {
  if (!ok) failures++;
  console.log(`${ok ? '✓' : '✗'} ${what}${ok ? '' : `\n    got: ${typeof got === 'string' ? got : JSON.stringify(got)}`}`);
}
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

const tarball = await buildPackage();
const files = filesIn(tarball);
console.log(`✓ the package: ${files.length} files as listed in tools/package/files.txt, ${(statSync(tarball).size / 1024).toFixed(0)} kB packed`);

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'wahss-package-')));
const HOME_DIR = join(tmp, 'home');
const PREFIX = join(tmp, '.like-nvm');
const PROJECT = join(tmp, 'my project');
for (const m of [HOME_DIR, PREFIX, PROJECT]) mkdirSync(m);
const PACKAGE = join(PREFIX, 'lib', 'node_modules', 'wahssboard');
const WAHSS = join(PREFIX, 'bin', 'wahss');

// Only what a new computer has: none of the variables of Wahssboard, git or npm.
const environment: NodeJS.ProcessEnv = { HOME: HOME_DIR, PATH: process.env.PATH, TMPDIR: tmp };
const children = new Set<ReturnType<typeof spawn>>();
function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = {}, cwd = PROJECT) {
  return new Promise<{ code: number | null; out: string; err: string; }>(done => {
    const p = spawn(cmd, args, { cwd, env: { ...environment, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(p);
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => { err += String(e); });
    const timer = setTimeout(() => p.kill('SIGKILL'), 300_000);
    p.on('close', code => { clearTimeout(timer); children.delete(p); done({ code, out, err }); });
  });
}
const port = await new Promise<number>(r => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const { port: n } = s.address() as AddressInfo; s.close(() => r(n)); });
});
const url = `http://127.0.0.1:${port}`;
async function start() {
  const p = spawn(WAHSS, ['start'], { cwd: tmp, env: { ...environment, PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(p);
  let log = '';
  p.stdout.on('data', d => { log += d; });
  p.stderr.on('data', d => { log += d; });
  p.on('error', e => { log += String(e); });
  const end = Date.now() + 120_000;
  while (Date.now() < end && p.exitCode === null) {
    if (await fetch(`${url}/api/projects`).then(s => s.ok, () => false)) break;
    await sleep(100);
  }
  return {
    log: () => log,
    stop: () => new Promise<void>(r => { p.on('exit', () => { children.delete(p); r(); }); if (!p.kill()) r(); }),
  };
}
const cardTitles = async () => {
  const s = await fetch(`${url}/api/board/my%20project`).then(r => r.json(), () => null);
  return s?.columns?.flatMap(k => k.cards.map(c => c.title));
};

try {
  // ── Install ───────────────────────────────────────────────────────────────
  const cache = process.env.npm_config_cache || join(homedir(), '.npm');
  const install = (network: string) => run('npm', ['install', '-g', network, '--prefix', PREFIX, '--cache', cache, '--no-audit', '--no-fund', '--no-update-notifier', tarball], {}, tmp);
  let i = await install('--offline');
  const offline = i.code === 0;
  if (!offline) i = await install('--prefer-offline');
  check(i.code === 0, `installed globally under a folder that starts with a dot, ${offline ? "from npm's cache without the network" : "WITH THE NETWORK (npm's cache did not have everything)"}`, i.err);
  const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
  const lock = json(join(ROOT, 'package-lock.json')).packages;
  const direct = Object.keys(json(join(PACKAGE, 'package.json')).dependencies).map(n => `node_modules/${n}`);
  const differing = Object.keys(json(join(PACKAGE, 'npm-shrinkwrap.json')).packages).filter(Boolean).flatMap(m => {
    const f = join(PACKAGE, m, 'package.json');
    const got = existsSync(f) ? json(f).version : null;
    return got === lock[m]?.version ? [] : [{ m, text: `${m.slice(13)} ${lock[m]?.version} → ${got ?? 'not installed'}` }];
  });
  check(!differing.some(a => direct.includes(a.m)), `${direct.length} direct dependencies in the version that this repository tests`, differing);
  // Their own dependencies are not locked when a tarball is installed (build.ts).
  if (differing.length) console.log(`  (${differing.length} indirect ones differ from package-lock.json: ${differing.map(a => a.text).join(', ')})`);

  // ── start → init → add → the board ────────────────────────────────────────
  const env = { WAHSS_URL: url };
  let server = await start();
  check(server.log().trimEnd().endsWith(`${url}/`), 'wahss start: the server answers', server.log());
  let r = await run(WAHSS, ['init'], env);
  check(r.code === 0 && existsSync(join(PROJECT, 'PLAN.md')), 'wahss init: the project is registered and PLAN.md created', r.err);
  r = await run(WAHSS, ['add', 'My first card'], env);
  check(r.code === 0, 'wahss add', r.err);
  check(JSON.stringify(await cardTitles()) === '["My first card"]', 'the card is on the board', await cardTitles());
  const page = await fetch(`${url}/`).then(async s => ({ status: s.status, text: await s.text() }));
  const assets = [...page.text.matchAll(/(?:src|href)="(?:\.\/)?(assets\/[^"]+)"/g)].map(m => m[1]);
  const answers = await Promise.all(assets.map(a => fetch(`${url}/${a}`).then(async s => `${s.status} ${s.headers.get('content-type')?.split(';')[0]}`)));
  check(page.status === 200 && answers.length >= 2 && answers.every(s => /^200 text\/(javascript|css)$/.test(s)), 'the page, the script and the style sheet load', { status: page.status, answers });

  // ── The hooks for Claude Code ──────────────────────────────────────────────
  const hook = (name: string, event: object) => new Promise<{ code: number | null; out: string; err: string; }>(done => {
    const p = spawn(process.execPath, [join(PACKAGE, 'hooks', name)], { env: { ...environment, ...env, WAHSS_HOOK_TIMEOUT_MS: '60000', WAHSS_HOOK_STATE_DIR: tmp }, stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(p);
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('close', code => { children.delete(p); done({ code, out, err }); });
    p.stdin.end(JSON.stringify(event));
  });
  const edit = (file: string) => ({ tool_name: 'Edit', tool_input: { file_path: join(PROJECT, file) } });
  const [stopped, other, unchanged] = [await hook('check-plan-write.js', edit('PLAN.md')), await hook('check-plan-write.js', edit('notes.md')), await hook('detect-outofband-write.js', {})];
  appendFileSync(join(PROJECT, 'PLAN.md'), '\n');
  const changed = await hook('detect-outofband-write.js', {});
  const started = await hook('remind-cards.js', { hook_event_name: 'SessionStart', cwd: PROJECT, session_id: 'package' });
  check(started.code === 0 && started.out.includes('Doing ('), 'the hook shows the cards when a session starts', started);
  check(stopped.code === 2 && other.code === 0, 'the hook stops an edit of PLAN.md, and no other', { stopped, other });
  check(unchanged.code === 0 && changed.code === 2, 'the hook reports a change made without the server', { unchanged, changed });

  // ── mcp ───────────────────────────────────────────────────────────────────
  const mcp = (command: string, args: string[]) => {
    const p = spawn(command, args, { cwd: tmp, env: { ...environment, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(p);
    let out = '', log = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { log += d; });
    let id = 0;
    const ask = async (method: string, params: object) => {
      const nr = ++id;
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: nr, method, params }) + '\n');
      const end = Date.now() + 60_000;
      while (Date.now() < end && p.exitCode === null) {
        const line = out.split('\n').slice(0, -1).map(x => JSON.parse(x)).find(x => x.id === nr);
        if (line) return line.result ?? line;
        await sleep(50);
      }
      throw new Error(`mcp: no answer to ${method}: ${log}`);
    };
    const start = async () => {
      const hello = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      return { hello, tools: (await ask('tools/list', {})).tools?.map(t => t.name) as string[] };
    };
    const stop = () => { p.kill(); children.delete(p); };
    return { start, ask, stop, log: () => log };
  };
  {
    // The package must have the same tools as the source, whichever they are.
    const fromSource = mcp(process.execPath, [join(ROOT, 'bin/wahss-mcp.ts')]);
    const expected = (await fromSource.start()).tools;
    fromSource.stop();
    const fromPackage = mcp(WAHSS, ['mcp']);
    const { hello, tools } = await fromPackage.start();
    const { ask } = fromPackage;
    const skills = (await ask('skills/list', {})).skills?.map(s => s.uri);
    check(hello.instructions?.startsWith('Wahssboard is ') && expected.length > 0 && JSON.stringify(tools) === JSON.stringify(expected) && JSON.stringify(skills) === '["skill://board/SKILL.md"]', 'wahss mcp: instructions, the same tools as the source, and the skill board', { hello, tools, expected, skills, log: fromPackage.log() });
    const created = await ask('tools/call', { name: 'wahssboard_create_card', arguments: { project: 'my project', title: 'From MCP' } });
    check(created.structuredContent?.outcome === 'written', 'wahss mcp: creates a card', created);
    fromPackage.stop();
  }

  // ── Restart ───────────────────────────────────────────────────────────────
  await server.stop();
  r = await run(WAHSS, ['list'], env);
  check(r.code === 1 && /Start it with: wahss start/.test(r.err), 'the server is down: wahss says how to start it', r.err);
  server = await start();
  check(JSON.stringify([...(await cardTitles() ?? [])].sort()) === '["From MCP","My first card"]', 'after a restart: the project and both cards are still there', { cardTitles: await cardTitles(), log: server.log() });
  r = await run(WAHSS, ['move', 'my-first-card', 'doing'], env);
  check(r.code === 0, 'after a restart: wahss move', r.err);
  await server.stop();
  const inHome = readdirSync(HOME_DIR).filter(f => !['.npm', '.wahss'].includes(f));
  check(existsSync(join(HOME_DIR, '.wahss', 'state', 'card-history.jsonl')) && !existsSync(join(PACKAGE, 'logs')) && inHome.length === 0, 'the state is in ~/.wahss/state, and nothing in the folder of the package', inHome);

  // ── Licenses and comments ─────────────────────────────────────────────────
  const licenses = readFileSync(join(PACKAGE, 'dist', 'licenses.md'), 'utf8');
  const missing = ['@dnd-kit/core', 'react', 'react-dom', 'scheduler', '@fontsource-variable/inter', '@fontsource-variable/geist-mono', 'Lucide', 'tailwindcss', 'vite', 'rolldown']
    .filter(n => !new RegExp(`^## ${n}( - [\\d.]+)? \\(`, 'm').test(licenses));
  check(missing.length === 0 && ['Lucide Icons and Contributors', 'Cole Bemis', 'Tailwind Labs, Inc.'].every(n => licenses.includes(n)), 'licenses.md: the libraries, the fonts, Lucide, Tailwind, Vite and Rolldown', missing);
  const html = readFileSync(join(PACKAGE, 'dist', 'index.html'), 'utf8');
  check(!/<!--|^\s*\/\/|\/\*|[åäö]/im.test(html), 'index.html: no comments', html);
  check(/setAttribute\('data-theme', theme\)/.test(html) && /'\/\/' \+ window\.location\.host/.test(html), 'index.html: the scripts are still there', html);
} finally {
  for (const p of children) p.kill();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures ? `\n✗ test of the package: ${failures} failed` : '\n✓ test of the package passed');
if (failures) process.exit(1);
