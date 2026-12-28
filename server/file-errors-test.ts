// The answers from the server when a PLAN.md or PLAN-ARCHIVE.md cannot be read, and the error when
// the file is replaced while it is being opened (project-file.ts). The other refusals are in
// project-file-test.ts.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs, { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ProjectFileError, readProjectFile } from './project-file.ts';

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else {
    failed++;
    console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), 'wahss-file-errors-'));
const PLAN = '# P\n\n## Backlog\n\n### A card\nText.\n- **Id:** b:1\n- **Type:** task\n\n## Own\n\n## Done\n';
const file = (project: string, name = 'PLAN.md') => join(dir, project, name);
let server: ChildProcess | null = null;
try {
  // Replaced by a link while it is opened, and then put back.
  {
    mkdirSync(join(dir, 'swap'));
    const [plan, aside, other] = [file('swap'), file('swap', 'aside.md'), file('swap', 'other.md')];
    writeFileSync(plan, 'own');
    writeFileSync(other, 'other');
    const realOpen = fs.openSync;
    fs.openSync = ((...a: Parameters<typeof realOpen>) => {
      renameSync(plan, aside);
      symlinkSync(other, plan);
      try { return realOpen(...a); } finally { unlinkSync(plan); renameSync(aside, plan); }
    }) as typeof realOpen;
    syncBuiltinESMExports();
    let error: unknown;
    try { readProjectFile(plan); } catch (e) { error = e; } finally { fs.openSync = realOpen; syncBuiltinESMExports(); }
    // 409, as for every other change of the file, so that a client reads it again.
    eq(error instanceof ProjectFileError && [error.status, error.coded.code], [409, 'file-changed'], 'replaced while it is opened');
  }

  if (process.getuid?.() === 0) console.log('SKIPPED  file permissions: the tests run as root');
  else {
    const names = ['plan', 'archive', 'errors', 'odd', 'bug', 'partly'];
    for (const n of names) {
      mkdirSync(join(dir, n));
      writeFileSync(file(n), PLAN);
      writeFileSync(file(n, 'PLAN-ARCHIVE.md'), '# P\n\n### Old\n');
    }
    // A Done that is one card too full, and whose oldest card does not fit in the archive.
    const doneCards = Array.from({ length: 11 }, (_, i) => `\n### ${i === 10 ? 'TIGHT' : 'Card'}\nText.\n- **Id:** d:${i}\n- **Type:** task\n`).join('');
    for (const n of ['errors', 'odd', 'bug']) {
      writeFileSync(file(n), PLAN + doneCards);
      rmSync(file(n, 'PLAN-ARCHIVE.md'));
    }
    // One that is two cards too full, and only the oldest fits in the archive.
    writeFileSync(file('partly'), `${PLAN}${doneCards}\n### Oldest\nText.\n- **Id:** d:11\n- **Type:** task\n`);
    rmSync(file('partly', 'PLAN-ARCHIVE.md'));
    // Errors from the system in the server's own writes, by what is in the text. When the archive
    // does not fit, nothing after it does.
    const preload = join(dir, 'errors.mjs');
    writeFileSync(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const real = fs.writeFileSync;
let full = false;
fs.writeFileSync = (to, text, ...rest) => {
  if (/^# errors – Archive[^]*TIGHT/.test(text)) full = true;
  const code = /ODD ERROR|^# odd – Archive|^# partly – Archive[^]*TIGHT/.test(text) ? 'EIO' : /^# bug – Archive/.test(text) ? 'ERR_INVALID_ARG_TYPE' : /NO ROOM/.test(text) || (full && /TIGHT/.test(text)) ? 'ENOSPC' : null;
  if (code) throw Object.assign(new Error(code + ': /secret/path'), { code });
  if (/TEAPOT/.test(text)) throw Object.assign(new Error('teapot: /secret/path'), { status: 418 });
  return real(to, text, ...rest);
};
syncBuiltinESMExports();`);
    const registry = join(dir, 'config.json');
    writeFileSync(registry, JSON.stringify({ projects: names.map(n => ({ name: n, path: file(n) })) }));
    chmodSync(file('plan'), 0o000);
    chmodSync(file('archive', 'PLAN-ARCHIVE.md'), 0o000);
    const port = await new Promise<number>(r => {
      const s = createServer();
      s.listen(0, '127.0.0.1', () => { const n = (s.address() as AddressInfo).port; s.close(() => r(n)); });
    });
    const url = `http://127.0.0.1:${port}`;
    const env = { ...process.env, HOME: dir, PORT: String(port), WAHSS_URL: url, WAHSS_CONFIG: registry, WAHSS_STATE_DIR: join(dir, 'state'), XPC_SERVICE_NAME: '' };
    server = spawn(process.execPath, ['--import', preload, resolve(import.meta.dirname, 'index.ts')], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let log = '';
    server.stderr?.on('data', d => { log += d; });
    const end = Date.now() + 120_000;
    while (!(await fetch(`${url}/api/projects`).then(r => r.ok, () => false))) {
      if (Date.now() > end || server.exitCode !== null) throw new Error('the server did not start');
      await new Promise<void>(r => setTimeout(r, 100));
    }
    // Whatever goes wrong, the answer is JSON and says nothing about the paths of the server.
    const ask = async (path: string, method = 'GET', body?: object) => {
      const r = await fetch(`${url}/api/${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
      const answer = await r.text();
      let error: any = null;
      try { error = JSON.parse(answer); } catch { /* a page */ }
      return { status: r.status, data: error, leaks: /secret|node_modules|\.ts\b|\n\s+at /.test(answer) };
    };
    for (const [name, path, method, body, status, text] of [
      ['an address that cannot be read', 'board/%E0%A4%A', 'GET', undefined, 400, /address cannot be read/],
      ['one in a card', 'cards/plan/%', 'PATCH', { title: 'X' }, 400, /address cannot be read/],
      ['an unknown error', 'cards/errors/b:1', 'PATCH', { title: 'ODD ERROR' }, 500, /went wrong in the server/],
      ['a refusal from another part', 'cards/errors/b:1', 'PATCH', { title: 'TEAPOT' }, 418, /request cannot be answered/],
      ['a full disk', 'cards/errors/b:1', 'PATCH', { title: 'NO ROOM' }, 500, /no room left on the disk/],
    ] as const) {
      const r = await ask(path, method, body);
      eq([r.status, text.test(r.data?.error), r.leaks, readFileSync(file('errors'), 'utf8') === PLAN + doneCards], [status, true, false, true], `${name}: JSON without paths, and the plan is untouched`);
    }
    const logged = async (text: RegExp) => {
      for (let i = 0; i < 100 && !text.test(log); i++) await new Promise<void>(r => setTimeout(r, 50));
      return text.test(log);
    };
    eq([await logged(/PATCH \/api\/cards\/errors\/b:1: .*EIO: \/secret/), await logged(/teapot: \/secret/)], [true, true], 'what the answer does not say is in the log');
    {
      const r = await ask('cards/bug/b:1', 'PATCH', { column: 'done' });
      eq([r.status, /went wrong in the server/.test(r.data?.error), r.leaks], [500, true, false], 'an error in the program itself is not a notice');
    }
    {
      const r = await ask('cards/partly/b:1', 'PATCH', { column: 'done' });
      const [after, archive] = [readFileSync(file('partly'), 'utf8'), readFileSync(file('partly', 'PLAN-ARCHIVE.md'), 'utf8')];
      eq([r.status, r.data?.archived?.map((c: { id: string; }) => c.id), r.data?.notices?.length, after.match(/Id:\*\* d:/g)?.length, after.includes('d:10'), after.includes('d:11'), archive.includes('d:11')], [200, ['d:11'], 1, 11, true, false, true], 'an error at the second card for the archive: only the first one leaves the plan');
    }
    for (const [name, project, why, inLog] of [
      ['an unknown error in the archive', 'odd', /the log of the server says why$/, /odd\/PLAN\.md: .*EIO: \/secret/],
      // Last: nothing fits after it.
      ['no room for the archive', 'errors', /no room left on the disk$/, /errors\/PLAN\.md: .*ENOSPC: \/secret/],
    ] as const) {
      const r = await ask(`cards/${project}/b:1`, 'PATCH', { column: 'done' });
      const after = readFileSync(file(project), 'utf8');
      eq([r.status, r.data?.archived, r.data?.notices?.length, why.test(r.data?.notices?.[0]), r.leaks, after.match(/Id:\*\* d:/g)?.length, after.indexOf('b:1') > after.indexOf('## Done'), await logged(inLog)], [200, [], 1, true, false, 11, true, true], `${name}: the change is saved, the cards stay, and the answer says why`);
    }
    // What express.json refuses is answered as JSON too, or the clients think that another
    // program is on the port.
    for (const [name, body, status, text] of [
      ['too large', JSON.stringify({ title: 'X', body: 'x'.repeat(5 * 1024 * 1024) }), 413, /larger than 5 MB/],
      ['broken JSON', '{"title": ', 400, /not valid JSON/],
    ] as [string, string, number, RegExp][]) {
      const r = await fetch(`${url}/api/cards/archive`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      const answer = await r.text();
      let data: any = null;
      try { data = JSON.parse(answer); } catch { /* a page */ }
      eq([r.status, text.test(data?.error), /nothing was saved/.test(data?.error)], [status, true, true], `${name}: ${status} with JSON (${answer.slice(0, 200)})`);
    }
    const refused = async (method: string, path: string, body: object | undefined, unreadable: string) => {
      const r = await fetch(`${url}/api/${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
      const text = await r.text();
      let data: any = null;
      try { data = JSON.parse(text); } catch { /* a 500 from Express is a page */ }
      eq([r.status, data?.code, data?.error?.includes(unreadable)], [403, 'file-unreadable', true], `unreadable: ${method} ${path}`);
    };
    for (const [method, path, body] of [
      ['GET', 'board/plan'], ['PUT', 'board/plan', { columns: [] }], ['GET', 'cards/plan/b%3A1'], ['PATCH', 'cards/plan/b%3A1', { title: 'X' }],
      ['DELETE', 'cards/plan/b%3A1'], ['POST', 'cards/plan/b%3A1/archive', {}], ['POST', 'cards/plan', { title: 'X' }],
      ['POST', 'apply/plan', { ops: [{ op: 'delete', id: 'b:1' }] }], ['GET', 'repair/plan'], ['POST', 'columns/plan', { name: 'New' }],
      ['POST', 'headers/plan', { title: 'X', column: 'backlog' }], ['POST', 'doc-title/plan', { title: 'X' }],
    ] as [string, string, object?][]) await refused(method, path, body, file('plan'));
    for (const [method, path, body] of [
      ['GET', 'archive/archive'], ['POST', 'cards/archive/b%3A1/archive', {}], ['POST', 'apply/archive', { ops: [{ op: 'archive', id: 'b:1' }] }],
    ] as [string, string, object?][]) await refused(method, path, body, file('archive', 'PLAN-ARCHIVE.md'));
    eq(readFileSync(file('archive'), 'utf8'), PLAN, 'unreadable archive: the card stays in the plan');
  }
} finally {
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nfile-errors-test: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
