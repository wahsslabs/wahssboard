// Tries the extension for Claude Desktop without Claude Desktop: builds it, unpacks it in an empty
// folder outside the repository, and starts it as the manifest says, against a board of its own.
//
//   npm run test:mcpb        (also run by ./verify.sh --all)
//
// WAHSS_MCPB_NODE is another Node to start the extension with, since Claude Desktop has its own.
//
// Not tried here: the installation in the app.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { DEFAULT_BASE_URL } from '../../bin/lib/client-rules.ts';
import { ROOT, json } from './build.ts';
import { pack, packer, stage } from './mcpb.ts';
import { thirdPartyLicenses } from './mcpb-licenses.ts';

let failures = 0;
function check(ok: unknown, what: string, got: unknown = '') {
  if (!ok) failures++;
  console.log(`${ok ? '✓' : '✗'} ${what}${ok ? '' : `\n    got: ${typeof got === 'string' ? got : JSON.stringify(got)}`}`);
}
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const errorFrom = (f: () => unknown) => { try { f(); return ''; } catch (e) { return (e as Error).message; } };

const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'wahss-mcpb-')));
const [HOME_DIR, PROJECT, UNPACKED, EMPTY] = ['home', 'my project', 'extension', 'empty'].map(n => join(tmp, n));
for (const m of [HOME_DIR, PROJECT, EMPTY]) mkdirSync(m);
const environment: NodeJS.ProcessEnv = { HOME: HOME_DIR, PATH: process.env.PATH, TMPDIR: tmp };
const children = new Set<ReturnType<typeof spawn>>();
const stop = (p: ReturnType<typeof spawn>) => new Promise<void>(r => { p.on('exit', () => { children.delete(p); r(); }); if (!p.kill()) r(); });

/** An MCP client over stdio. */
async function mcp(command: string, args: string[], env: Record<string, string>) {
  const p = spawn(command, args, { cwd: EMPTY, env: { ...environment, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(p);
  let out = '', log = '', id = 0;
  p.stdout.on('data', d => { out += d; });
  p.stderr.on('data', d => { log += d; });
  p.on('error', e => { log += String(e); });
  p.stdin.on('error', () => { /* the process has ended, and `ask` says so */ });
  const send = (message: object) => p.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const ask = async (method: string, params: object) => {
    const nr = ++id;
    send({ id: nr, method, params });
    const end = Date.now() + 60_000;
    while (Date.now() < end && p.exitCode === null && p.signalCode === null) {
      const line = out.split('\n').slice(0, -1).map(x => JSON.parse(x)).find(x => x.id === nr);
      if (line) return line.result ?? line;
      await sleep(50);
    }
    throw new Error(`no answer to ${method}: ${log}`);
  };
  const hello = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } });
  send({ method: 'notifications/initialized' });
  const tools: string[] = (await ask('tools/list', {})).tools?.map(t => t.name);
  const call = (name: string, args: object = {}) => ask('tools/call', { name, arguments: args });
  return { hello, tools, ask, call, log: () => log, stop: () => stop(p) };
}

try {
  // ── The build ─────────────────────────────────────────────────────────────
  const file = pack(stage());
  const first = readFileSync(file);
  // The time in a zip has steps of two seconds.
  await sleep(2100);
  check(readFileSync(pack(stage())).equals(first), 'two builds are the same, byte for byte');

  const dir = stage();
  writeFileSync(join(dir, 'server', 'extra.js'), '');
  let error = errorFrom(() => pack(dir));
  check(/too many: server\/extra\.js/.test(error) && !existsSync(file), 'one file too many stops the build, and leaves no file', error);
  stage();
  rmSync(join(dir, 'skills', 'board', 'SKILL.md'));
  error = errorFrom(() => pack(dir));
  check(/missing: skills\/board\/SKILL\.md/.test(error) && !existsSync(file), 'a missing file stops the build', error);
  stage();
  const manifestFile = join(dir, 'manifest.json');
  writeFileSync(manifestFile, JSON.stringify({ ...json(manifestFile), foreign: 1 }));
  error = errorFrom(() => pack(dir));
  check(/[Uu]nrecognized key.*foreign/.test(error) && !existsSync(file), 'a field that the manifest format does not have stops the build', error);
  const lock = json(join(ROOT, 'package-lock.json')).packages;
  error = errorFrom(() => stage({ ...lock, 'node_modules/zod': { version: '0.0.1' } }));
  check(/node_modules has zod [\d.]+, and package-lock\.json has 0\.0\.1/.test(error), 'a dependency in another version than package-lock.json stops the build', error);
  pack(stage());

  // ── The content ───────────────────────────────────────────────────────────
  packer('unpack', file, UNPACKED);
  const files = readdirSync(UNPACKED, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => relative(UNPACKED, join(f.parentPath, f.name)));
  const size = files.reduce((sum, f) => sum + statSync(join(UNPACKED, f)).size, 0);
  console.log(`  (${files.length} files, ${(first.length / 1024).toFixed(0)} kB packed, ${(size / 1024).toFixed(0)} kB unpacked)`);
  const manifest = json(join(UNPACKED, 'manifest.json'));
  const pkg = json(join(ROOT, 'package.json'));
  check(manifest.version === pkg.version && manifest.compatibility.runtimes.node === pkg.engines.node && manifest.author.name === 'Wahss Labs AB' && manifest.license === 'MIT', 'the manifest: version and Node from package.json, publisher and license', manifest);
  const { port: setting } = manifest.user_config;
  check(setting.type === 'number' && !setting.required && `http://127.0.0.1:${setting.default}` === DEFAULT_BASE_URL, 'the setting Port: a number, not required, and the port that wahss start uses', setting);
  // The code of other projects that is baked into the files of the dependencies.
  const bakedIn = [...new Set(files.filter(f => /\.m?js$/.test(f)).flatMap(f => [...readFileSync(join(UNPACKED, f), 'utf8').matchAll(/^\s*\/\/#region .*node_modules\/((?:@[^/\n]+\/)?[^/\n]+)\//gm)].map(m => m[1])))].sort();
  if (files.some(f => /\.m?js$/.test(f) && readFileSync(join(UNPACKED, f), 'utf8').includes('#region rolldown:runtime'))) bakedIn.push('rolldown');
  const strange = join(EMPTY, 'strange.js');
  writeFileSync(strange, '//#region vendor/somebody/else.js\n');
  error = errorFrom(() => thirdPartyLicenses([strange]));
  rmSync(strange);
  check(/cannot read which package this is.*vendor\/somebody/.test(error), 'a mark of an unknown kind stops the build', error);
  const parts = existsSync(join(UNPACKED, 'third-party-licenses.txt')) ? readFileSync(join(UNPACKED, 'third-party-licenses.txt'), 'utf8').split(/^=+\n/m).slice(1) : [];
  const whole = parts.filter(p => /^Copyright /m.test(p) && /AS IS/.test(p)).map(p => p.split(' ')[0]);
  const byHand = ['mapOnSchema', 'valibot'];
  check(bakedIn.length > 0 && JSON.stringify([...bakedIn, ...byHand].sort()) === JSON.stringify([...whole].sort()), `third-party-licenses.txt: a copyright line and a license for each of ${bakedIn.join(', ')}, and nothing else than ${byHand}`, { bakedIn, whole });

  // ── The board is down ─────────────────────────────────────────────────────
  const port = await new Promise<number>(r => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => { const { port: n } = s.address() as AddressInfo; s.close(() => r(n)); });
  });
  // As Claude Desktop does: `node` is its own, and the variables are filled in.
  const fill = (s: string, setting = String(port)) => s.replaceAll('${__dirname}', UNPACKED).replaceAll('${user_config.port}', setting);
  const { command, args, env } = manifest.server.mcp_config;
  check(command === 'node' && args.length === 1 && fill(args[0]) === join(UNPACKED, manifest.server.entry_point) && Object.values(env).join() === 'http://127.0.0.1:${user_config.port}', 'the manifest: starts its own file, and talks only to this computer', manifest.server);
  const start = (setting?: string) => mcp(process.env.WAHSS_MCPB_NODE || process.execPath, args.map(a => fill(a)), Object.fromEntries(Object.entries(env).map(([k, v]) => [k, fill(v as string, setting)])));
  let extension = await start();
  console.log(`  (${/node v[\d.]+/.exec(extension.log())?.[0]})`);
  const down = await extension.call('wahssboard_list_projects');
  check(down.isError === true && down.structuredContent?.reason === 'unreachable' && /Start it with: wahss start/.test(down.content?.[0]?.text), 'the board is down: the tool says how to start it', down);
  await extension.stop();

  // Claude Desktop saves '' when the field is cleared. No tool is called here: a real board may
  // be running on 5004.
  extension = await start('');
  check(extension.log().includes(`server ${DEFAULT_BASE_URL},`), 'an empty Port is the usual one', extension.log());
  await extension.stop();
  extension = await start('99999');
  const invalid = await extension.call('wahssboard_list_projects');
  check(invalid.isError === true && /cannot be used/.test(invalid.content?.[0]?.text) && /setting Port/.test(invalid.content?.[0]?.text), 'an invalid Port: the tool names the setting', invalid);
  await extension.stop();

  // ── The board is up ───────────────────────────────────────────────────────
  writeFileSync(join(PROJECT, 'PLAN.md'), '# My project\n\n## Backlog\n\n## Done\n');
  const config = join(HOME_DIR, 'config.json');
  writeFileSync(config, JSON.stringify({ projects: [{ name: 'my project', path: join(PROJECT, 'PLAN.md') }] }));
  const board = spawn(process.execPath, [join(ROOT, 'server', 'index.ts')], {
    cwd: EMPTY, env: { ...environment, PORT: String(port), WAHSS_CONFIG: config, WAHSS_STATE_DIR: join(HOME_DIR, 'state') }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(board);
  let log = '';
  for (const s of [board.stdout, board.stderr]) s.on('data', d => { log += d; });
  const end = Date.now() + 120_000;
  let up = false;
  while (!up && Date.now() < end && board.exitCode === null) {
    up = await fetch(`http://127.0.0.1:${port}/api/projects`).then(s => s.ok, () => false);
    if (!up) await sleep(100);
  }
  check(up, 'a board of its own is running', log);

  const source = await mcp(process.execPath, [join(ROOT, 'bin', 'wahss-mcp.ts')], { WAHSS_URL: `http://127.0.0.1:${port}` });
  extension = await start();
  check(source.tools.length > 0 && JSON.stringify(extension.tools) === JSON.stringify(source.tools), `the same ${source.tools.length} tools as the source`, extension.tools);
  await source.stop();
  const skills = (await extension.ask('skills/list', {})).skills?.map(s => s.uri);
  check(extension.hello.serverInfo?.version === pkg.version && extension.hello.instructions?.startsWith('Wahssboard is ') && JSON.stringify(skills) === '["skill://board/SKILL.md"]', 'its version, the instructions and the skill board', { hello: extension.hello, skills });
  const created = await extension.call('wahssboard_create_card', { project: 'my project', title: 'From the extension' });
  check(created.structuredContent?.outcome === 'written' && readFileSync(join(PROJECT, 'PLAN.md'), 'utf8').includes('### From the extension\n'), 'creates a card, and it is in PLAN.md', created);
  await extension.stop();
  await stop(board);
} finally {
  for (const p of children) p.kill();
  rmSync(tmp, { recursive: true, force: true });
}
console.log(failures ? `\n✗ test of the extension: ${failures} failed` : '\n✓ test of the extension passed');
if (failures) process.exit(1);
