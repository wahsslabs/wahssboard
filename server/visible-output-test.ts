// A PLAN.md from somebody else can have control characters in its titles, names and text. None of
// them may reach the terminal of the one who runs `wahss`, nor the server's log. A real server, the
// real `bin/wahss` and a real MCP server with such a file (visible-output.ts).
//
// Every command runs, and the ones that print something from the file must show the characters as
// \u001b: otherwise the test would also pass when the text never got there.
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { COMMAND_FLAGS } from '../bin/lib/command-flags.ts';
import { hasControl, makeVisible, visible } from './visible-output.ts';

const ROOT = resolve(import.meta.dirname, '..');
let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}

// Written out here and not taken from the code that is tested.
const RAW = new RegExp(String.raw`[\x00-\x08\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]`);

// ── The characters ──
for (let code = 0; code <= 0xffff; code++) {
  const c = String.fromCharCode(code);
  const expected = RAW.test(c) ? `\\u${code.toString(16).padStart(4, '0')}` : c;
  if (visible(c) !== expected || hasControl(c) !== RAW.test(c)) eq(visible(c), expected, `the character ${code.toString(16)}`);
}
eq(visible('Åsa 李雷 👩‍💻 ⏸️\ttab\nline'), 'Åsa 李雷 👩‍💻 ⏸️\ttab\nline', 'ordinary text, emoji, tabs and line breaks are as they were');
{
  const json = JSON.stringify({ a: 'x\u001b\u007f\u009b\u202e\\u001b' });
  eq([RAW.test(visible(json)), JSON.parse(visible(json))], [false, JSON.parse(json)], 'JSON means the same as before');
}


// ── The stream ──
{
  const open = (highWaterMark = 1000) => {
    const got: Buffer[] = [];
    const stream = new Writable({ highWaterMark, write(chunk, _encoding, done) { got.push(chunk); setImmediate(done); } });
    const flush = makeVisible(stream);
    return { stream, flush, text: (encoding: BufferEncoding = 'utf8') => Buffer.concat(got).toString(encoding), closed: () => new Promise(r => stream.on('finish', r)) };
  };
  const written = async (use: (stream: Writable) => void, encoding?: BufferEncoding) => {
    const { stream, text, closed } = open();
    const end = closed();
    use(stream);
    if (!stream.writableEnded) stream.end();
    await end;
    return text(encoding);
  };
  const byByte = (text: string) => (s: Writable) => { for (const b of Buffer.from(text)) s.write(Buffer.from([b])); };
  eq(await written(s => { s.write(Buffer.from('å 李 👩‍💻 \u001b')); }), 'å 李 👩‍💻 \\u001b', 'bytes are read as UTF-8');
  eq(await written(byByte('å 李 👩‍💻')), 'å 李 👩‍💻', 'bytes one at a time become the same characters');
  eq(await written(byByte('a\u009b\u202eb')), 'a\\u009b\\u202eb', 'a control character that is cut in two is found');
  eq(await written(s => { s.write(Buffer.from([0x61, 0xc3])); }), 'a\ufffd', 'half a character at the end is not lost');
  eq(await written(s => { s.write(Buffer.from([0xc3])); s.end(() => {}); }), '\ufffd', 'nor when end only has a callback');
  eq(await written(s => { s.write(Buffer.from([0xc3])); s.write('b'); }), '\ufffdb', 'nor when text follows it');
  eq(await written(s => { s.end('å\u001b'); }), 'å\\u001b', 'what is given to end is written in the same way');
  eq(await written(s => { s.write('å\u001b', 'latin1'); }, 'latin1'), 'å\\u001b', 'the encoding goes on to the stream');
  eq(await written(s => { s.write('\u011b', 'latin1'); }, 'latin1'), '\\u001b', 'a letter that latin1 makes an escape character of');
  eq(await written(s => { s.write('c3a51b', 'hex'); }), 'å\\u001b', 'bytes in hex');

  let called = 0;
  await written(s => { s.write('a', () => { called++; }); s.write('b', 'utf8', () => { called++; }); s.write(Buffer.from('c'), () => { called++; }); s.end('d', () => { called++; }); });
  await new Promise(r => setImmediate(r));
  eq(called, 4, 'every callback is called');

  // The MCP server waits for `drain` when the answer is false, and would otherwise fill the memory.
  const { stream } = open(4);
  const drained = new Promise(r => stream.once('drain', () => r('drain')));
  eq([stream.write('a'), stream.write('bcdef'), await drained], [true, false, 'drain'], 'the answer says whether to wait');

  const { stdout } = spawnSync('node', ['--input-type=module', '-e', `await import(${JSON.stringify(join(ROOT, 'server/visible-output.ts'))}); process.stdout.write(Buffer.from([0x61, 0xc3]));`], { encoding: 'utf8' });
  eq(stdout, 'a\ufffd', 'half a character when the program ends');
}
{
  // Node colours an error and an object when it writes to a terminal.
  const { stdout, stderr } = spawnSync('node', ['--input-type=module', '-e', `await import(${JSON.stringify(join(ROOT, 'server/visible-output.ts'))}); console.log({ a: 1 }); console.error(new Error('a\\u001b[2J'), { b: 'c' }); process.stdout.write(Buffer.from('d\\u001be'));`], { encoding: 'utf8', env: { ...process.env, FORCE_COLOR: '1' } });
  eq([stdout, RAW.test(stderr), stderr.match(/\\u001b/g)?.length, stderr.includes("{ b: 'c' }")], ['{ a: 1 }\nd\\u001be', false, 1, true], `console has no colours of its own, and bytes are taken too (${stderr})`);
}

// ── Every command ──
const BAD = 'x\u001b[2J\u001b]0;own\u0007\u007f\u009b31m\u202ey\u2066z\u200fq';
// A heading with a lone CR cannot be read at all, so that one is only in the text.
const BAD_TEXT = `${BAD}\r!`;
const [A, B, C, D, E] = ['1', '2', '3', '4', '5'].map(n => `${n.repeat(8)}-1111-4111-8111-111111111111`);
const card = (title: string, id: string, text = `text ${BAD_TEXT}`) => `### ${title}\n${text}\n- **Assigned:** ${BAD}\n- **Id:** ${id}\n`;
const PLAN = `# P ${BAD}\n\n## Backlog\n\n${card(`One ${BAD}`, A, `text ${BAD}\n\n- [ ] item ${BAD}`)}- **Planned:** 2020-01-01\n\n> - **2026-01-01 10:00 code:** first ${BAD}\n\n`
  + `### Section ${BAD}\n- **Id:** ${B}\n\n${card(`Two ${BAD}`, C)}\n## Own ${BAD}\n\n${card(`Three ${BAD}`, D)}\n## Doing\n\n${card(`Four ${BAD}`, E)}\n## Done\n`;
const ARCHIVE = `# P – Archive\n\n## 2020-01\n\n### Old ${BAD}\nx\n\n## Not a month ${BAD}\n\n### Other\nx\n`;

const dir = mkdtempSync(join(tmpdir(), 'wahss-visible-'));
const plan = join(dir, 'P', 'PLAN.md'), archive = join(dir, 'P', 'PLAN-ARCHIVE.md'), ops = join(dir, 'ops.json');
for (const p of ['P', 'Gone', 'New \u001b[31m']) mkdirSync(join(dir, p));
const reset = () => { writeFileSync(plan, PLAN); writeFileSync(archive, ARCHIVE); };
reset();
writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects: [{ name: 'P', path: plan }], team: [{ id: 'codex', kind: 'agent', name: `Codex ${BAD}` }] }));
for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '-qm', 'x']]) spawnSync('git', args, { cwd: join(dir, 'P') });
const port = await new Promise<number>(r => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => { const p = (probe.address() as AddressInfo).port; probe.close(() => r(p)); });
});
const url = `http://127.0.0.1:${port}`;
const env = { ...process.env, HOME: dir, WAHSS_URL: url, WAHSS_LOCK_FILE: join(dir, 'lock.json') };
const server = spawn('node', [join(ROOT, 'server/index.ts')], {
  env: { ...env, PORT: String(port), WAHSS_CONFIG: join(dir, 'config.json'), WAHSS_STATE_DIR: join(dir, 'state'), XPC_SERVICE_NAME: '' }, stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
for (const s of [server.stdout, server.stderr]) s.setEncoding('utf8').on('data', d => { log += d; });
const wahss = (args: string[], cwd = join(dir, 'P')) => new Promise<{ code: number | null; out: string; err: string; }>(done => {
  const child = spawn('node', [join(ROOT, 'bin/wahss'), ...args], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.setEncoding('utf8').on('data', d => { out += d; });
  child.stderr.setEncoding('utf8').on('data', d => { err += d; });
  child.on('close', code => done({ code, out, err }));
});

try {
  const until = Date.now() + 120_000;
  while (Date.now() < until && !(await fetch(`${url}/api/projects`).then(r => r.ok, () => false))) await new Promise(r => setTimeout(r, 50));

  // The arguments, and whether something from the file is printed. `null` is a command that prints
  // nothing from it. A command that is refused prints an error, which has the same promise.
  const RUNS: [string[], 'shows' | null][] = [
    [['list'], 'shows'], [['list', '--due'], 'shows'], [['list', '--archive'], 'shows'], [['list', '--column', 'nope'], null], [['list', '--json'], 'shows'], [['list', '--archive', '--json'], 'shows'],
    [['show', A], 'shows'], [['show', B], 'shows'], [['show', A, '--json'], 'shows'], [['show', 'nope'], null],
    [['search', 'text'], 'shows'], [['search', 'x', '--archive'], 'shows'], [['search', 'text', '--json'], 'shows'], [['search', `no ${BAD}`], 'shows'],
    [['related', `One ${BAD}`], null], [['projects'], null], [['repair'], 'shows'], [['repair', '--json'], 'shows'], [['repair', '--write'], null],
    [['prune-archive'], 'shows'], [['prune-archive', '--write'], 'shows'],
    [['add', `Made ${BAD}`], 'shows'], [['add', 'X', '--assigned', BAD], 'shows'], [['add', 'X', '--section', 'nope'], 'shows'], [['add', 'X', '--column', 'nope'], null],
    [['edit', A, '--value', 'low'], 'shows'], [['edit', A, '--assigned', BAD], 'shows'], [['move', C, 'doing'], 'shows'], [['comment', A, `c ${BAD}`], 'shows'], [['checklist', A, `i ${BAD}`], 'shows'],
    [['apply', ops], 'shows'], [['apply', ops, '--check'], 'shows'], [['archive', D], null], [['delete', E], null], [['history'], 'shows'],
    [['header', 'add', `H ${BAD}`, '--column', 'doing'], 'shows'], [['doc-title', `T ${BAD}`], 'shows'], [['column', 'add', `K ${BAD}`], null], [['column', 'rename', 'nope', BAD], null], [['column', 'delete', `nope ${BAD}`], null],
    [['team'], null], [['team', 'add', 'agent', BAD], null], [['team', 'rename', BAD, 'X'], 'shows'], [['team', 'delete', BAD], 'shows'],
    [['begin', A], null], [['end'], null], [['pause'], null], [['resume'], null], [[BAD], 'shows'], [['list', `--${BAD}`], 'shows'], [['start', BAD], 'shows'],
  ];
  const ran = new Set(RUNS.map(([args]) => args[0]));
  eq([...new Set(Object.keys(COMMAND_FLAGS).map(c => c.split(' ')[0]))].filter(c => !ran.has(c) && c !== 'init'), [], 'every command is run here');
  for (const [args, shows] of RUNS) {
    writeFileSync(ops, JSON.stringify({ ops: [{ op: 'add', title: `Batch ${BAD}` }, { op: 'edit', id: A, value: 'high' }] }));
    if (!['repair', 'history', 'end', 'resume'].includes(args[0])) reset();
    const r = await wahss(args);
    const all = r.out + r.err;
    eq([RAW.exec(all)?.index ?? null, !shows || /\\u001b/.test(all)], [null, true], `wahss ${args.join(' ').slice(0, 60)}: nothing raw${shows ? ', and it is shown' : ''} (${r.code}: ${all.slice(0, 300)})`);
  }
  const made = await wahss(['init', '--name', 'New'], join(dir, 'New \u001b[31m'));
  eq([RAW.test(made.out + made.err), /\\u001b/.test(made.out + made.err)], [false, true], `wahss init in a folder with such a name (${made.err})`);

  // What is copied from the terminal is not the text of the card, so that is said. JSON is.
  reset();
  const shown = await wahss(['show', C]);
  eq(/has control characters[^]*--json/.test(shown.err), true, 'wahss show says that the text is not shown as it is');
  const json = JSON.parse((await wahss(['show', C, '--json'])).out);
  eq([json.title, json.assigned, json.markdown ?? json.body], [`Two ${BAD}`, BAD, `text ${BAD_TEXT}`], '--json has the exact text');
  await wahss(['add', 'Plain', '--body', 'plain']);
  const plain = JSON.parse((await wahss(['list', '--json'])).out).flatMap((c: any) => c.cards ?? [c]).find((k: any) => k.title === 'Plain');
  eq((await wahss(['show', plain.id])).err, '', 'CONTROL nothing is said about a card without them');

  // ── MCP ──
  const mcp = spawn('node', [join(ROOT, 'bin/wahss-mcp.ts')], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let mcpOut = '', mcpErr = '';
  mcp.stdout.setEncoding('utf8').on('data', d => { mcpOut += d; });
  mcp.stderr.setEncoding('utf8').on('data', d => { mcpErr += d; });
  const send = (m: object) => mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  const lines = async (n: number) => { const end = Date.now() + 60_000; while (mcpOut.split('\n').length <= n && Date.now() < end) await new Promise(r => setTimeout(r, 25)); return mcpOut.split('\n').filter(Boolean); };
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } });
  await lines(1);
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/call', params: { name: 'wahssboard_show_card', arguments: { project: 'P', id: C } } });
  const answers = await lines(2);
  mcp.kill();
  eq(JSON.parse(answers[1] ?? '{}').result?.structuredContent?.title, `Two ${BAD}`, 'MCP: the client gets the exact title');
  eq(RAW.test(mcpOut + mcpErr), false, 'MCP: nothing raw on the streams');

  // ── The log ──
  // The folder above is named in it.
  eq([RAW.exec(log)?.index ?? null, /Project added: New \(.*\\u001b\[31m/.test(log)], [null, true], `the server's log (${log.slice(-600)})`);
  // Every program we have loads it, also the one that is not started here.
  for (const entry of ['bin/main.ts', 'bin/wahss-mcp.ts', 'bin/wahss-mcp-http.ts', 'server/index.ts']) eq(/^(?:await )?import\s*\(?'\.\.?\/(?:server\/)?visible-output\.ts'/m.test(readFileSync(join(ROOT, entry), 'utf8')), true, `${entry} loads visible-output.ts`);
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nvisible-output-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
