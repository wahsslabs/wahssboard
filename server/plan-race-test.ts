// Another program saves PLAN.md while the server changes it: an editor, git, or an agent that
// writes the file by itself. Its change is never lost, whichever route it meets. Every route that
// writes the plan is tried on a real server, and the save happens at a chosen moment, so the test
// does not depend on time.
//
// A route cannot forget the version it read: `replaceProjectFile` is the only way to write over a
// file, and its type asks for it. This test shows that the version is the one that the change was
// worked out from.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const HERE = import.meta.dirname;
let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}

const card = (id: string) => `### Card ${id}\nText.\n- **Id:** ${id}\n- **Type:** task\n\n`;
const PLAN = `# P\n\n- **Agent codex:** Codex\n\n## Backlog\n\n${card('b:1')}${card('b:2')}## Doing\n\n## Own\n\n## Done\n\n`;
const THEIRS = '### By hand\nTheirs.\n- **Id:** x:1\n- **Type:** task\n\n';
const theirs = (text: string) => text.replace('## Doing\n', `${THEIRS}## Doing\n`);

type Answer = { status: number; data: any; };
type Call = (method: string, path: string, body?: object, headers?: Record<string, string>) => Promise<Answer>;
const layout = async (call: Call, p: string) => {
  const b = (await call('GET', `board/${p}`)).data;
  const columns = b.columns.map((c: any) => ({ id: c.id, cards: c.cards.map((k: any) => ({ id: k.id })) }));
  columns[0].cards.reverse();
  return { mtime: b.mtime, columns };
};
// `made`: what must be in the plan afterwards, once.
const routes: Record<string, { plan?: string; made?: string; run: (call: Call, p: string) => Promise<Answer>; }> = {
  'PUT board/:project': { run: async (call, p) => call('PUT', `board/${p}`, await layout(call, p)) },
  'PATCH cards/:project/:cardId': { made: '### Changed\n', run: (call, p) => call('PATCH', `cards/${p}/b%3A1`, { title: 'Changed' }) },
  'POST cards/:project': { made: '### New card\n', run: (call, p) => call('POST', `cards/${p}`, { title: 'New card' }) },
  'POST cards/:project/:cardId/archive': { run: (call, p) => call('POST', `cards/${p}/b%3A1/archive`, {}) },
  'DELETE cards/:project/:cardId': { run: (call, p) => call('DELETE', `cards/${p}/b%3A1`) },
  'POST apply/:project': { made: '### New card\n', run: (call, p) => call('POST', `apply/${p}`, { ops: [{ op: 'add', title: 'New card' }, { op: 'archive', id: 'b:1' }] }) },
  'POST repair/:project': { plan: PLAN.replace('- **Id:** b:2\n', ''), run: async (call, p) => call('POST', `repair/${p}`, { write: true, mtime: (await call('GET', `repair/${p}`)).data.mtime }) },
  'POST columns/:project': { made: '## New column\n', run: (call, p) => call('POST', `columns/${p}`, { name: 'New column' }) },
  'PATCH columns/:project/:columnId': { made: '## Renamed\n', run: (call, p) => call('PATCH', `columns/${p}/own`, { name: 'Renamed' }) },
  'DELETE columns/:project/:columnId': { run: (call, p) => call('DELETE', `columns/${p}/own`) },
  'POST team/:project': { made: 'Robin\n', run: (call, p) => call('POST', `team/${p}`, { kind: 'person', name: 'Robin' }) },
  'PATCH team/:project/:id': { made: 'Other\n', run: (call, p) => call('PATCH', `team/${p}/codex`, { name: 'Other' }) },
  'DELETE team/:project/:id': { run: (call, p) => call('DELETE', `team/${p}/codex`) },
  'POST doc-title/:project': { made: '# Title\n', run: (call, p) => call('POST', `doc-title/${p}`, { title: 'Title' }) },
  'POST headers/:project': { made: '### New heading\n', run: (call, p) => call('POST', `headers/${p}`, { title: 'New heading', column: 'backlog' }) },
};
// These change no plan that exists.
const OTHERS = ['POST plan/:project', 'POST prune/:project', 'POST pause/:project', 'DELETE pause/:project', 'DELETE pause/:project/:holder'];
{
  const inCode = [...readFileSync(join(HERE, 'index.ts'), 'utf8').matchAll(/^router\.(\w+)\('\/api\/([^']*:project[^']*)'/gm)].map(m => `${m[1].toUpperCase()} ${m[2]}`).filter(r => !r.startsWith('GET '));
  eq([...Object.keys(routes), ...OTHERS].sort(), inCode.sort(), 'every route that writes is in the list');
}

// The moment is the end of the name of the project folder. `read`: right after the first time that the
// route reads the file, so that a second reading would not know what it writes over. `between`: when the server opens the
// file to write. `during`: when it has compared the file and is writing the new text next to it.
// `same`: the file gets another time, and has the same text.
const MOMENTS = ['read', 'between', 'during', 'samebetween', 'sameduring'] as const;
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wahss-plan-race-')));
let server: ChildProcess | null = null;
try {
  writeFileSync(join(dir, 'save.mjs'), `import fs from 'node:fs'; import http from 'node:http'; import { syncBuiltinESMExports } from 'node:module';
const open = fs.openSync, close = fs.closeSync, done = new Set(), reading = new Map();
let isWriting = false;
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, ...rest) {
  if (event === 'request') isWriting = req.method !== 'GET';
  return emit.call(this, event, req, ...rest);
};
fs.closeSync = fd => {
  close(fd);
  const folder = reading.get(fd);
  reading.delete(fd);
  if (folder && !done.has(folder)) save(folder);
};
function save(folder, same) {
  done.add(folder);
  const plan = folder + '/PLAN.md', text = fs.readFileSync(plan, 'utf8');
  if (same) return fs.utimesSync(plan, 1, 1);
  fs.writeFileSync(folder + '/other', text.replace('## Doing\\n', ${JSON.stringify(`${THEIRS}## Doing\n`)}));
  fs.renameSync(folder + '/other', plan);
}
fs.openSync = (path, flags, ...rest) => {
  const [, folder, same, moment] = /^(.*-(same)?(read|between|during))\\/\\.?PLAN\\.md/.exec(path) ?? [];
  const isNow = moment === 'between' ? path.endsWith('/PLAN.md') && (flags & fs.constants.O_RDWR) : String(path).endsWith('.wahssboard-new');
  if (moment === 'read') {
    const fd = open(path, flags, ...rest);
    if (isWriting) reading.set(fd, folder);
    return fd;
  }
  if (folder && isNow && !done.has(folder)) save(folder, same);
  return open(path, flags, ...rest);
};
syncBuiltinESMExports();`);
  const keys = Object.keys(routes);
  const nameOf = (route: string, moment: string) => `r${keys.indexOf(route)}-${moment}`;
  const projects = keys.flatMap(r => MOMENTS.map(m => ({ name: nameOf(r, m), text: routes[r].plan ?? PLAN })))
    .concat(['queue', 'add', 'cliarchive'].map(n => ({ name: `${n}-between`, text: PLAN })));
  for (const { name, text } of projects) { mkdirSync(join(dir, name)); writeFileSync(join(dir, name, 'PLAN.md'), text); }
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects: projects.map(({ name }) => ({ name, path: join(dir, name, 'PLAN.md') })) }));
  const port = await new Promise<number>(r => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const n = (s.address() as AddressInfo).port; s.close(() => r(n)); }); });
  const url = `http://127.0.0.1:${port}`;
  const env = { ...process.env, HOME: dir, PORT: String(port), WAHSS_URL: url, WAHSS_CONFIG: join(dir, 'config.json'), WAHSS_STATE_DIR: join(dir, 'state'), WAHSS_LOCK_FILE: join(dir, 'lock.json'), XPC_SERVICE_NAME: '' };
  server = spawn(process.execPath, ['--import', join(dir, 'save.mjs'), resolve(HERE, 'index.ts')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  for (const s of [server.stdout, server.stderr]) s?.on('data', d => { log += d; });
  const end = Date.now() + 120_000;
  while (!(await fetch(`${url}/api/projects`).then(r => r.ok, () => false))) {
    if (Date.now() > end || server.exitCode !== null) throw new Error(`the server did not start: ${log}`);
    await new Promise<void>(r => setTimeout(r, 100));
  }
  const call: Call = async (method, path, body, headers = {}) => {
    const r = await fetch(`${url}/api/${path}`, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    return { status: r.status, data: await r.json() };
  };
  const plan = (name: string) => readFileSync(join(dir, name, 'PLAN.md'), 'utf8');
  const times = (text: string, part: string) => text.split(part).length - 1;

  for (const [route, { plan: own = PLAN, made, run }] of Object.entries(routes)) {
    for (const moment of MOMENTS) {
      const name = nameOf(route, moment), label = `${route}, ${moment}`, isSame = moment.startsWith('same');
      let r = await run(call, name);
      if (!isSame) {
        eq([r.status, r.data.code, typeof r.data.diskMtime, plan(name) === theirs(own)], [409, 'file-changed', 'number', true], `${label}: refused, and the file is as the other program saved it`);
        eq(readdirSync(join(dir, name)).filter(f => f !== 'PLAN-ARCHIVE.md'), ['PLAN.md'], `${label}: nothing half written is left`);
        r = await run(call, name);
      }
      const after = plan(name);
      eq([r.status, after === own || after === theirs(own), times(after, THEIRS), made ? times(after, made) : 1], [200, false, isSame ? 0 : 1, 1], isSame ? `${label}: the text is the same, so it is written` : `${label}: a new attempt is written once, and the other change is there`);
    }
  }

  // A queued change is tried again by the server: nobody waits for the answer.
  {
    const p = 'queue-between', pause = (await call('POST', `pause/${p}`, { ttlSeconds: 600 })).data;
    const queued = await call('POST', `apply/${p}`, { ops: [{ op: 'add', title: 'New card' }, { op: 'archive', id: 'b:1' }] }, { 'X-Wahss-Defer': '1' });
    eq(queued.status, 202, 'the queue: the change is queued');
    await call('DELETE', `pause/${p}/${pause.holder}`);
    let status = 'queued';
    const limit = Date.now() + 60_000;
    while (['queued', 'running'].includes(status) && Date.now() < limit) {
      await new Promise<void>(r => setTimeout(r, 50));
      status = (await call('GET', `queue/${p}`)).data.entries.find((e: any) => e.queueId === queued.data.queueId)?.status;
    }
    eq([status, times(plan(p), '### New card\n'), times(plan(p), THEIRS), times(readFileSync(join(dir, p, 'PLAN-ARCHIVE.md'), 'utf8'), '- **Id:** b:1\n')], ['written', 1, 1, 1], 'the queue: the change is saved once, and the other change is there');
  }
  // The command tries again by itself.
  const wahss = (...args: string[]) => new Promise<number | null>(done => {
    spawn(process.execPath, [resolve(HERE, '../bin/wahss'), ...args], { cwd: dir, env, stdio: 'ignore' }).on('close', done);
  });
  eq([await wahss('add', 'New card', '--project', 'add-between'), times(plan('add-between'), '### New card\n'), times(plan('add-between'), THEIRS)], [0, 1, 1], 'wahss add: one card, and the other change is there');
  eq([await wahss('archive', 'b:1', '--project', 'cliarchive-between'), times(plan('cliarchive-between'), '- **Id:** b:1\n'), times(plan('cliarchive-between'), THEIRS), times(readFileSync(join(dir, 'cliarchive-between', 'PLAN-ARCHIVE.md'), 'utf8'), '- **Id:** b:1\n')], [0, 0, 1, 1], 'wahss archive: the card is once in the archive, and the other change is there');
} finally {
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nplan-race-test: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
