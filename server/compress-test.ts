// The answers are compressed for a client that asks for it and comes through a proxy, and nothing
// else about them changes.
//
// Read with node:http, since fetch unpacks an answer by itself and hides what came over the line.
// First the middleware in an app of its own, with every kind of answer the server has, and then the
// real server: the board, with and without compression, and the 304.
//
// Plain node, run by `npm run test:fast`.
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import express from 'express';
import { compress, SMALLEST } from './compress.ts';

const ROOT = resolve(import.meta.dirname, '..');
let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)?.slice(0, 300)}\n  got:      ${JSON.stringify(got)?.slice(0, 300)}`); }
}

type Answer = { status: number; headers: IncomingHttpHeaders; body: Buffer };
const askHere = (port: number, path: string, headers: Record<string, string> = {}, method = 'GET', body?: string) => new Promise<Answer>((done, fail) => {
  const req = request({ host: '127.0.0.1', port, path, method, headers }, res => {
    const parts: Buffer[] = [];
    res.on('data', d => parts.push(d));
    res.on('end', () => done({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(parts) }));
    res.on('error', fail);
  });
  req.setTimeout(20_000, () => req.destroy(new Error(`no answer: ${path}`)));
  req.on('error', fail);
  req.end(body);
});
const PROXY = { 'x-forwarded-for': '100.64.0.1' };
const ask: typeof askHere = (port, path, headers = {}, ...rest) => askHere(port, path, { ...PROXY, ...headers }, ...rest);
const unpacked = (a: Answer) => (a.headers['content-encoding'] === 'br' ? brotliDecompressSync(a.body)
  : a.headers['content-encoding'] === 'gzip' ? gunzipSync(a.body) : a.body).toString('utf8');
const BROWSER = { 'accept-encoding': 'gzip, deflate, br, zstd' };
const portOf = (s: Server) => (s.address() as AddressInfo).port;

const dir = mkdtempSync(join(tmpdir(), 'wahss-compress-'));
const big = { cards: Array.from({ length: 400 }, (_, i) => ({ title: `Kort ${i} – åäö 🎉`, text: 'The same text again and again.' })) };
const small = { ok: true };
const script = `// a script\n${'export const x = "åäö";\n'.repeat(200)}`;
const font = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7919) % 256));
mkdirSync(join(dir, 'files'));
writeFileSync(join(dir, 'files', 'app.js'), script);
writeFileSync(join(dir, 'files', 'app.css'), script);
writeFileSync(join(dir, 'files', 'font.woff2'), font);

const app = express();
app.use(compress);
app.get('/big', (_req, res) => { res.json(big); });
app.get('/small', (_req, res) => { res.json(small); });
app.get('/conflict', (_req, res) => { res.status(409).json(big); });
app.get('/sent', (_req, res) => { res.json(big); sentRightAway = res.headersSent; });
app.get('/edge/:n', (req, res) => { res.type('text').send('x'.repeat(Number(req.params.n))); });
app.get('/stream', (_req, res) => {
  res.type('text/event-stream');
  res.write(`data: ${'x'.repeat(3000)}\n\n`);
  setTimeout(() => res.end('data: last\n\n'), 20);
});
app.get('/empty', (_req, res) => { res.status(204).end(); });
app.use(express.static(join(dir, 'files'), { maxAge: '1y', immutable: true }));
let sentRightAway = false;

let child: ReturnType<typeof spawn> | null = null;
const own = await new Promise<Server>(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
try {
  const port = portOf(own);
  const plain = await ask(port, '/big');
  eq([plain.status, plain.headers['content-encoding'], plain.body.toString('utf8')], [200, undefined, JSON.stringify(big)], 'without Accept-Encoding nothing is compressed');
  for (const [accept, expected] of [[BROWSER['accept-encoding'], 'br'], ['gzip, deflate', 'gzip'], ['br;q=0, gzip', 'gzip'], ['deflate', undefined], ['identity', undefined], ['gzip;q=0', undefined]] as const) {
    const a = await ask(port, '/big', { 'accept-encoding': accept });
    eq([a.status, a.headers['content-encoding'], unpacked(a) === JSON.stringify(big)], [200, expected, true], `${accept}: ${expected ?? 'as it is'}, with the same content`);
    eq(a.headers['content-length'], String(a.body.length), `${accept}: the length is that of the bytes that were sent`);
    eq([a.headers.etag, a.headers['content-type']], [plain.headers.etag, plain.headers['content-type']], `${accept}: the ETag and the type are the same`);
    if (expected) eq(a.body.length < plain.body.length / 4, true, `${accept}: much smaller (${plain.body.length} → ${a.body.length})`);
  }
  for (const accept of [{}, BROWSER]) {
    eq((await ask(port, '/big', accept)).headers.vary, 'Accept-Encoding', 'a cache is told that the answer depends on the encoding');
    const same = await ask(port, '/big', { ...accept, 'if-none-match': plain.headers.etag! });
    eq([same.status, same.body.length, same.headers['content-encoding'], same.headers.etag], [304, 0, undefined, plain.headers.etag], 'what the client has already gives 304 without a body');
  }

  const here = await askHere(port, '/big', BROWSER);
  eq([here.status, here.headers['content-encoding'], here.headers.vary, here.headers['content-length'], here.body.toString('utf8') === JSON.stringify(big)],
    [200, undefined, undefined, String(Buffer.byteLength(JSON.stringify(big))), true], 'a client on this computer gets the answer as it is');
  eq((await askHere(port, '/app.js', BROWSER)).headers['content-encoding'], undefined, '… and so for a file');

  const little = await ask(port, '/small', BROWSER);
  eq([little.headers['content-encoding'], little.body.toString()], [undefined, JSON.stringify(small)], 'a small answer is not compressed');
  eq((await ask(port, `/edge/${SMALLEST - 1}`, BROWSER)).headers['content-encoding'], undefined, 'just below the limit: as it is');
  eq((await ask(port, `/edge/${SMALLEST}`, BROWSER)).headers['content-encoding'], 'br', 'at the limit: compressed');
  const conflict = await ask(port, '/conflict', BROWSER);
  eq([conflict.status, conflict.headers['content-encoding'], unpacked(conflict) === JSON.stringify(big)], [409, 'br', true], 'an error keeps its status and its text');
  await ask(port, '/sent', BROWSER);
  eq(sentRightAway, true, 'the answer has been sent when res.json() is done');
  const none = await ask(port, '/empty', BROWSER);
  eq([none.status, none.body.length, none.headers['content-encoding']], [204, 0, undefined], 'an answer without a body stays without one');
  const stream = await ask(port, '/stream', BROWSER);
  eq([stream.headers['content-encoding'], stream.headers['content-length'], stream.body.toString().endsWith('data: last\n\n'), stream.body.length], [undefined, undefined, true, 3020], 'a stream goes through part by part');
  const head = await ask(port, '/big', BROWSER, 'HEAD');
  eq([head.status, head.body.length, head.headers['content-encoding'], head.headers.etag], [200, 0, undefined, plain.headers.etag], 'HEAD has the headers and no body');

  const asIs = await ask(port, '/app.js');
  for (const name of ['app.js', 'app.css']) {
    const file = await ask(port, `/${name}`, BROWSER);
    eq([file.headers['content-encoding'], unpacked(file) === script, file.headers['content-length']], ['br', true, String(file.body.length)], `${name}: compressed, with the same content`);
    eq(file.headers['cache-control'], 'public, max-age=31536000, immutable', `${name}: still cached for good`);
  }
  eq(asIs.body.toString('utf8') === script, true, 'a file without Accept-Encoding: as on disk');
  eq((await ask(port, '/app.js', { ...BROWSER, 'if-none-match': asIs.headers.etag! })).status, 304, 'a file the client has already gives 304');
  const part = await ask(port, '/app.js', { ...BROWSER, range: 'bytes=0-1999' });
  eq([part.status, part.headers['content-encoding'], part.body.toString('utf8') === Buffer.from(script).subarray(0, 2000).toString('utf8')], [206, undefined, true], 'a part of a file is that part, uncompressed');
  const packed = await ask(port, '/font.woff2', BROWSER);
  eq([packed.headers['content-encoding'], packed.body.equals(font)], [undefined, true], 'a font is compressed already and goes as it is');

  // The real server.
  const plan = join(dir, 'P', 'PLAN.md');
  mkdirSync(join(dir, 'P'));
  writeFileSync(plan, `# P\n\n## Backlog\n\n${Array.from({ length: 60 }, (_, i) => `### Kort ${i} åäö\nText.\n- **Type:** task\n- **Id:** p:${i}\n`).join('\n')}\n## Doing\n\n## Review\n\n## Done\n`);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects: [{ name: 'P', path: plan }] }));
  const free = await new Promise<number>(r => { const probe = createServer(); probe.listen(0, '127.0.0.1', () => { const p = portOf(probe); probe.close(() => r(p)); }); });
  child = spawn(process.execPath, [join(ROOT, 'server/index.ts')], {
    env: { ...process.env, HOME: dir, PORT: String(free), WAHSS_CONFIG: join(dir, 'config.json'), WAHSS_STATE_DIR: join(dir, 'state'), XPC_SERVICE_NAME: '' }, stdio: 'ignore',
  });
  const end = Date.now() + 60_000;
  let up = false;
  while (!up && Date.now() < end) {
    up = await ask(free, '/api/projects').then(a => a.status === 200, () => false);
    if (!up) await new Promise(r => setTimeout(r, 50));
  }
  eq(up, true, 'the server started');
  const board = await ask(free, '/api/board/P');
  const compressed = await ask(free, '/api/board/P', BROWSER);
  eq([board.headers['content-encoding'], compressed.headers['content-encoding'], unpacked(compressed) === board.body.toString('utf8')], [undefined, 'br', true], 'the board of the real server is compressed, with the same content');
  eq((await ask(free, '/api/board/P', { ...BROWSER, 'if-none-match': compressed.headers.etag! })).status, 304, 'the board that the client has already gives 304');
  eq((await askHere(free, '/api/board/P', BROWSER)).headers['content-encoding'], undefined, 'the real server does not compress for this computer');
  // The CLI and the MCP server read with fetch.
  const read = await fetch(`http://127.0.0.1:${free}/api/board/P`).then(r => r.text());
  eq(read === board.body.toString('utf8'), true, 'fetch in Node reads the same board');
} catch (e) {
  eq(String((e as Error).stack), null, 'unexpected error');
} finally {
  child?.kill('SIGKILL');
  own.close();
  own.closeAllConnections();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\ncompress-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
