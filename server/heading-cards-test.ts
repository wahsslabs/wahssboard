// A heading that is moved or created over other cards, end to end: a real server, the real
// `bin/wahss`, a real MCP server and a real PLAN.md. A section with cards never takes over loose
// cards, and a heading without cards says which ones it took. unit-test.ts tries the same rules on
// random plans.
//
// The commands in the refusal and in the notice are carried out as they stand in the text.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parsePlan } from './parser.ts';

const ROOT = resolve(import.meta.dirname, '..');
let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}

const card = (title: string) => `### ${title}\n- **Type:** task\n- **Id:** a:${title.toLowerCase()}\n`;
const heading = (title: string) => `### ${title}\n- **Id:** h:${title.toLowerCase()}\n`;
const PLAN = `# P

## Backlog

${[card('Alfa'), card('Beta'), card('Gamma'), heading('Nu'), card('N1'), heading('Sen'), card('S1'), card('S2'), heading('Tom')].join('\n')}
## Doing

${[card('D1'), card('D2'), heading('Mitt'), card('M1')].join('\n')}
## Review

${[card('R1')].join('\n')}
## Done

${Array.from({ length: 10 }, (_, i) => card(`Klar${i}`)).join('\n')}
## Later

${[heading('Stor'), ...Array.from({ length: 12 }, (_, i) => card(`Stor${i}`))].join('\n')}
`;

const dir = mkdtempSync(join(tmpdir(), 'wahss-heading-cards-'));
const path = join(dir, 'P', 'PLAN.md');
mkdirSync(join(dir, 'P'));
writeFileSync(path, PLAN);
writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects: [{ name: 'P', path }] }));
const port = await new Promise<number>(r => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => { const p = (probe.address() as AddressInfo).port; probe.close(() => r(p)); });
});
const url = `http://127.0.0.1:${port}`;
const env = { ...process.env, HOME: dir, WAHSS_URL: url, WAHSS_LOCK_FILE: join(dir, 'lock.json') };
const server = spawn('node', [join(ROOT, 'server/index.ts')], {
  env: { ...env, PORT: String(port), WAHSS_CONFIG: join(dir, 'config.json'), WAHSS_STATE_DIR: join(dir, 'state'), XPC_SERVICE_NAME: '' }, stdio: 'ignore',
});
const file = () => readFileSync(path, 'utf8');
const reset = () => writeFileSync(path, PLAN);
// The cards of a column in order, with the headings in brackets.
const column = (id: string) => parsePlan(file()).columns.find(c => c.id === id)!.cards.map(k => (k.isHeader ? `[${k.title}]` : k.title)).join(' ');
const wahss = (...args: string[]) => new Promise<{ code: number | null; out: string; err: string; }>(done => {
  const child = spawn('node', [join(ROOT, 'bin/wahss'), ...args], { env, cwd: join(dir, 'P'), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  child.on('close', code => done({ code, out, err }));
});
// The command `wahss …` in a text, up to the end of its place, as a shell would split it.
const commandIn = (text: string) => {
  const found = /wahss (header add "[^"]*" --column \S+ --position \w+)/.exec(text);
  return found ? [...found[1].matchAll(/"([^"]*)"|\S+/g)].map(m => m[1] ?? m[0]) : [];
};
const call = async (method: string, route: string, body?: unknown, headers = {}) => {
  const res = await fetch(url + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
const mtime = async () => (await call('GET', '/api/board/P')).body.mtime;
const moves = () => readFileSync(join(dir, 'state', 'card-history.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(e => e.action === 'move');

const REFUSED = 'the 3 cards at the top of backlog have no heading and would end up under "Sen". Nothing was saved. Give them a heading first: wahss header add "TITLE" --column backlog --position first, and then move "Sen" again, still with --with-cards (withCards). Or put "Sen" below them with --position 4 (index 4)';

try {
  const until = Date.now() + 120_000;
  while (Date.now() < until && !(await fetch(`${url}/api/projects`).then(r => r.ok, () => false))) await new Promise(r => setTimeout(r, 50));

  // ── A section with cards is refused at the top ──
  const first = await wahss('move', 'h:sen', 'backlog', '--position', 'first', '--with-cards');
  eq([first.code, first.err.includes(REFUSED), file() === PLAN], [1, true, true], `wahss move is refused, and the file is untouched (${first.err})`);
  // Counted from 1 like the option, the second place is between two loose cards, and it snaps to
  // the top.
  const second = await wahss('move', 'h:sen', 'backlog', '--position', '2', '--with-cards');
  eq([second.code, second.err.includes(REFUSED), file() === PLAN], [1, true, true], 'also for a place among them');
  const sen = { column: 'backlog', position: 'first', withCards: true };
  for (const [what, r] of [
    ['PATCH', await call('PATCH', '/api/cards/P/h:sen', { column: 'backlog', position: 0, withCards: true })],
    ['a batch', await call('POST', '/api/apply/P', { ops: [{ op: 'edit', id: 'a:alfa', title: 'X' }, { op: 'move', id: 'h:sen', ...sen }] })],
    ['a test run', await call('POST', '/api/apply/P', { check: true, ops: [{ op: 'move', id: 'h:sen', ...sen }] })],
    ['an edit in a batch', await call('POST', '/api/apply/P', { ops: [{ op: 'edit', id: 'h:sen', title: 'Senare', ...sen }] })],
  ] as const) eq([r.status, r.body.error?.endsWith(REFUSED), file() === PLAN], [400, true, true], `${what} is refused and saves nothing (${r.body.error})`);
  const one = await wahss('move', 'h:sen', 'review', '--position', 'first', '--with-cards');
  eq([one.code, one.err.includes('the card at the top of review has no heading and would end up under "Sen". Nothing was saved. Give it a heading first'), one.err.includes('put "Sen" below it with --position 2 (index 2)')], [1, true, true], `one card has its own words (${one.err})`);

  // The advice, as it stands.
  eq((await wahss(...commandIn(first.err))).code, 0, 'the command in the refusal works');
  eq([(await wahss('move', 'h:sen', 'backlog', '--position', 'first', '--with-cards')).code, column('backlog')], [0, '[Sen] S1 S2 [TITLE] Alfa Beta Gamma [Nu] N1 [Tom]'], 'and then the move goes through');
  reset();
  eq([(await wahss('move', 'h:sen', 'backlog', '--position', /--position (\d+) \(index/.exec(first.err)?.[1] ?? '', '--with-cards')).code, column('backlog')], [0, 'Alfa Beta Gamma [Sen] S1 S2 [Nu] N1 [Tom]'], 'so does the other advice');
  reset();
  const index = Number(/\(index (\d+)\)/.exec(first.err)?.[1]);
  eq([(await call('POST', '/api/apply/P', { ops: [{ op: 'move', id: 'h:sen', column: 'backlog', index, withCards: true }] })).status, column('backlog')], [200, 'Alfa Beta Gamma [Sen] S1 S2 [Nu] N1 [Tom]'], 'also as index in a batch');
  reset();
  eq([(await wahss('move', 'h:sen', 'backlog', '--position', 'last', '--with-cards')).code, column('backlog')], [0, 'Alfa Beta Gamma [Nu] N1 [Tom] [Sen] S1 S2'], 'CONTROL a place that takes no cards works as before');

  // ── A heading with cards that is moved alone, and would take others ──
  reset();
  const LOOSE = '"Sen" has cards of its own, and would take over 2 cards that had no heading. Nothing was saved. To move the whole section, give those without a heading one first: wahss header add "TITLE" --column backlog --position first, and then make the same move with --with-cards (withCards). To put another card under "Sen", move that card, not the heading';
  const forgot = await wahss('move', 'h:sen', 'backlog', '--position', 'first');
  const FORGOT = '"Sen" has cards of its own, and would take over 1 card that was under "Nu". Nothing was saved. To move the whole section, make the same move with --with-cards (withCards). To put another card under "Sen", move that card, not the heading';
  const same = PLAN.replace(`${heading('Nu')}\n${card('N1')}\n${heading('Sen')}\n${card('S1')}\n${card('S2')}\n`, `${heading('Sen')}\n${card('S1')}\n${card('S2')}\n${heading('Nu')}\n${card('N1')}\n`);
  // Past another heading, its own cards would have been left behind.
  eq([forgot.code, forgot.err.includes(LOOSE.replace('2 cards', '3 cards')), file() === PLAN], [1, true, true], `also past another heading (${forgot.err})`);
  const other = await wahss('move', 'h:sen', 'doing', '--position', 'first');
  eq([other.code, other.err.includes(LOOSE.replace('backlog', 'doing')), file() === PLAN], [1, true, true], `and to another column (${other.err})`);
  writeFileSync(path, same);
  for (const [what, r] of [
    ['wahss move', await wahss('move', 'h:sen', 'backlog', '--position', '2').then(x => ({ status: x.code, error: x.err.trim() }))],
    ['wahss edit', await wahss('edit', 'h:sen', '--position', '2').then(x => ({ status: x.code, error: x.err.trim() }))],
    ['PATCH', await call('PATCH', '/api/cards/P/h:sen', { position: 1 }).then(x => ({ status: x.status, error: x.body.error }))],
    ['a batch', await call('POST', '/api/apply/P', { ops: [{ op: 'edit', id: 'a:alfa', title: 'X' }, { op: 'move', id: 'h:sen', column: 'backlog', index: 2 }] }).then(x => ({ status: x.status, error: x.body.error }))],
  ] as const) eq([r.status, r.error?.endsWith(LOOSE), file() === same], [what.startsWith('wahss') ? 1 : 400, true, true], `${what}: a forgotten --with-cards over loose cards is refused (${r.error})`);
  eq([(await wahss(...commandIn(LOOSE))).code, (await wahss('move', 'h:sen', 'backlog', '--position', '2', '--with-cards')).code, column('backlog')], [0, 0, '[Sen] S1 S2 [TITLE] Alfa Beta Gamma [Nu] N1 [Tom]'], 'and the two steps in the message work');
  reset();
  const among = await wahss('move', 'h:sen', 'backlog', '--position', '5');
  eq([among.code, among.err.includes(FORGOT), file() === PLAN], [1, true, true], `also over the cards of another heading (${among.err})`);
  eq([(await wahss('move', 'h:sen', 'backlog', '--position', '5', '--with-cards')).code, column('backlog')], [0, 'Alfa Beta Gamma [Sen] S1 S2 [Nu] N1 [Tom]'], 'and there the same move with --with-cards is enough');
  eq([(await wahss('move', 'h:sen', 'backlog', '--position', '5')).code, column('backlog')], [0, 'Alfa Beta Gamma S1 [Sen] S2 [Nu] N1 [Tom]'], 'CONTROL downwards it only leaves cards, and that is allowed');

  // ── A heading without cards ──
  reset();
  const empty = await wahss('move', 'h:tom', 'backlog', '--position', 'first', '--with-cards');
  eq([empty.code, column('backlog')], [0, '[Tom] Alfa Beta Gamma [Nu] N1 [Sen] S1 S2'], 'a heading without cards goes to the top, also with --with-cards');
  eq(empty.err, 'wahss: 3 cards that had no heading are now under "Tom". If that was not the intention, give them a heading of their own: wahss header add "TITLE" --column backlog --position 2\n', 'and the answer says which cards it took');
  eq([(await wahss(...commandIn(empty.err))).code, column('backlog')], [0, '[Tom] [TITLE] Alfa Beta Gamma [Nu] N1 [Sen] S1 S2'], 'the command in the notice works');

  reset();
  const made = await wahss('header', 'add', 'X', '--column', 'backlog', '--position', 'first');
  eq([made.code, /3 cards that had no heading are now under "X"/.test(made.err), commandIn(made.err)], [0, true, ['header', 'add', 'TITLE', '--column', 'backlog', '--position', '2']], 'a new heading says it too');
  const inside = await wahss('header', 'add', 'Y', '--column', 'backlog', '--position', '3');
  eq([column('backlog'), /^wahss: 2 cards that were under "X" are now under "Y"\./.test(inside.err)], ['[X] Alfa [Y] Beta Gamma [Nu] N1 [Sen] S1 S2 [Tom]', true], `also when the cards had a heading, and which one (${inside.err})`);
  eq([(await wahss(...commandIn(inside.err))).code, column('backlog')], [0, '[X] Alfa [Y] [TITLE] Beta Gamma [Nu] N1 [Sen] S1 S2 [Tom]'], 'and that command works');
  reset();
  const alone = await wahss('move', 'h:sen', 'backlog', '--position', '4');
  eq([column('backlog'), /^wahss: 2 cards were under the heading and did NOT move with it\./.test(alone.err) && !alone.err.includes('now under "Sen"')], ['Alfa Beta Gamma [Sen] [Nu] N1 S1 S2 [Tom]', true], `CONTROL a heading with cards may be moved alone to a place where it takes none (${alone.err})`);
  reset();
  eq([(await wahss('header', 'add', 'X', '--column', 'backlog')).err, column('backlog').endsWith('[Tom] [X]')], ['', true], 'CONTROL a new heading without a place goes last and says nothing');

  // Without a place it never takes any, also where the rule of the column is the top.
  for (const [to, after] of [['doing', 'D1 D2 [Tom] [Mitt] M1'], ['review', 'R1 [Tom]'], ['done', 'Klar0 Klar1 Klar2 Klar3 Klar4 Klar5 Klar6 Klar7 Klar8 Klar9 [Tom]'], ['later', `[Tom] [Stor] ${Array.from({ length: 12 }, (_, i) => `Stor${i}`).join(' ')}`]]) {
    reset();
    const r = await wahss('move', 'h:tom', to);
    eq([r.code, r.err, column(to)], [0, '', after], `a heading moved to ${to} without a place takes no cards`);
  }
  reset();
  eq([(await wahss('move', 'h:sen', 'doing')).code, column('doing'), column('backlog')], [0, 'D1 D2 [Sen] [Mitt] M1', 'Alfa Beta Gamma [Nu] N1 S1 S2 [Tom]'], 'nor does one that leaves its cards');

  // The two commands in the guide, in their order.
  reset();
  await wahss('header', 'add', 'Up next', '--column', 'backlog', '--position', 'first');
  const guide = await wahss('header', 'add', 'Needs you', '--column', 'backlog', '--position', 'first');
  eq([guide.code, guide.err, column('backlog')], [0, '', '[Needs you] [Up next] Alfa Beta Gamma [Nu] N1 [Sen] S1 S2 [Tom]'], 'the two headings of the guide');
  eq(file().replace(/### (Up next|Needs you)\n- \*\*Id:\*\* \S+\n\n/g, ''), PLAN, 'and nothing else in the file has changed');

  // ── The notices of a batch ──
  const batch = (...ops: object[]) => call('POST', '/api/apply/P', { ops });
  const taking = (r: { body: any; }) => (r.body.notices ?? []).filter((s: string) => s.includes(' now under "'));
  reset();
  const twice = await batch({ op: 'header', title: 'X', column: 'backlog', position: 'first' }, { op: 'header', title: 'Y', column: 'backlog', index: 6 });
  eq([column('backlog'), taking(twice).map((s: string) => commandIn(s).at(-1))], ['[X] Alfa Beta Gamma [Nu] [Y] N1 [Sen] S1 S2 [Tom]', ['7', '2']], 'two notices about one column: the lowest first, so that the first command does not move the second place');
  for (const s of taking(twice)) await wahss(...commandIn(s));
  eq(column('backlog'), '[X] [TITLE] Alfa Beta Gamma [Nu] [Y] [TITLE] N1 [Sen] S1 S2 [Tom]', 'and both commands work in that order');
  reset();
  const below = await batch({ op: 'move', id: 'h:tom', column: 'backlog', position: 'first' }, { op: 'move', id: 'a:r1', column: 'backlog', section: 'Tom' });
  eq([column('backlog'), taking(below)], ['[Tom] Alfa Beta Gamma R1 [Nu] N1 [Sen] S1 S2', ['3 cards that had no heading are now under "Tom"']], 'no command when it would take another card along');
  reset();
  const gone = await batch({ op: 'move', id: 'h:tom', column: 'backlog', position: 'first' }, { op: 'move', id: 'a:alfa', column: 'review', position: 'last' });
  eq(taking(gone).map((s: string) => /^\d+ cards/.exec(s)?.[0]), ['2 cards'], 'a card that was moved on in the same batch is not counted');
  reset();
  const back = await batch({ op: 'move', id: 'h:stor', column: 'doing' }, { op: 'move', id: 'h:stor', column: 'later', position: 'first' });
  eq([file() === PLAN, taking(back)], [true, []], 'nor are cards that are back under the heading they had');
  // Done keeps 10. The heading takes 11, and the oldest is archived by the same write.
  writeFileSync(path, PLAN.replace('## Later', `${card('Klar10')}\n## Later`));
  const full = await call('PATCH', '/api/cards/P/h:tom', { column: 'done', position: 0 });
  eq([full.status, full.body.archived.length, taking(full).map((s: string) => /^\d+ cards/.exec(s)?.[0])], [200, 1, ['10 cards']], 'nor is a card that Done archived');

  // ── What the board sends ──
  reset();
  const board = (id: string, to: string, more = {}) => ({ ops: [{ op: 'header', title: 'Övriga kort', column: to, position: 'first' }, { op: 'move', id, column: to, position: 'first', withCards: true }], ...more });
  const old = await mtime();
  const sent = await call('POST', '/api/apply/P', board('h:sen', 'backlog', { mtime: old }));
  eq([sent.status, sent.body.writer, column('backlog')], [200, 'me', '[Sen] S1 S2 [Övriga kort] Alfa Beta Gamma [Nu] N1 [Tom]'], 'a heading for the loose cards and the move, in one write');
  const notice = sent.body.notices?.join('\n') ?? '';
  eq([/^3 cards that had no heading are now under "Övriga kort"\./.test(notice), commandIn(notice).at(-1)], [true, '5'], 'the place in the notice is the one after the whole batch');
  const saved = file();
  eq([(await call('POST', '/api/apply/P', board('h:nu', 'doing', { mtime: old }))).status, file() === saved], [409, true], 'an old mtime saves nothing');
  await call('POST', '/api/pause/P', { ttlSeconds: 60 });
  eq([(await call('POST', '/api/apply/P', board('h:nu', 'doing', { mtime: await mtime() }))).status, file() === saved], [423, true], 'nor does it during a commit');

  // ── Queued during a commit ──
  reset();
  const defer = { 'X-Wahss-Defer': '1', 'X-Wahss-Client': 'chat' };
  const no = await call('POST', '/api/apply/P', { ops: [{ op: 'move', id: 'h:sen', ...sen }] }, defer);
  eq([no.status, no.body.error?.endsWith(REFUSED)], [400, true], 'a queued move is refused at once');
  const queued = await call('POST', '/api/apply/P', { ops: [{ op: 'move', id: 'h:tom', column: 'backlog', position: 'first' }] }, defer);
  eq([queued.status, /3 cards that had no heading are now under "Tom"/.test(queued.body.notices?.join()), file() === PLAN], [202, true, true], 'a queued heading says what it will take');
  await call('DELETE', '/api/pause/P');
  while (Date.now() < until && file() === PLAN) await new Promise(r => setTimeout(r, 50));
  eq(column('backlog').startsWith('[Tom] Alfa Beta Gamma'), true, 'and takes it afterwards');

  // ── The cards of a section are moved, not only its heading ──
  // Done keeps 10 and has 11, besides the section of 12 that lands last, where the archiving
  // starts.
  const stor = Array.from({ length: 12 }, (_, i) => `Stor${i}`);
  for (const [what, send] of [
    ['a batch', () => call('POST', '/api/apply/P', { ops: [{ op: 'move', id: 'h:stor', column: 'done', position: 'last', withCards: true }] })],
    ['PATCH', () => call('PATCH', '/api/cards/P/h:stor', { column: 'done', position: 99, withCards: true })],
    ['the board', async () => call('POST', '/api/apply/P', board('h:stor', 'done', { mtime: await mtime() }))],
  ] as const) {
    writeFileSync(path, PLAN.replace('## Later', `${card('Klar10')}\n## Later`));
    const before = moves().length;
    const r = await send();
    eq([r.status, r.body.archived.map((a: any) => a.title), stor.every(t => column('done').split(' ').includes(t))], [200, ['Klar10'], true], `${what}: Done archives a card that was there, never those that were moved`);
    eq(moves().slice(before).map(e => [e.title, e.from, e.to]), ['Stor', ...stor].map(t => [t, 'later', 'done']), `${what}: the history has every card`);
  }

  // ── MCP ──
  reset();
  const mcp = spawn('node', [join(ROOT, 'bin/wahss-mcp.mjs')], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  const answers = new Map<number, (v: any) => void>();
  let rest = '';
  mcp.stdout.on('data', d => {
    rest += d;
    for (let i = rest.indexOf('\n'); i >= 0; i = rest.indexOf('\n')) {
      const message = JSON.parse(rest.slice(0, i));
      rest = rest.slice(i + 1);
      answers.get(message.id)?.(message.result ?? message);
    }
  });
  let n = 0;
  const ask = (method: string, params: unknown) => new Promise<any>(done => {
    const id = ++n;
    answers.set(id, done);
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  try {
    await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '1' } });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const tool = (name: string, args: object) => ask('tools/call', { name, arguments: { project: 'P', ...args } });
    const refused = await tool('wahssboard_move_card', { id: 'h:sen', ...sen });
    eq([refused.isError, JSON.stringify(refused.structuredContent)?.includes('Or put \\"Sen\\" below them with --position 4 (index 4)'), file() === PLAN], [true, true, true], `MCP refuses it (${refused.content?.[0]?.text})`);
    const took = await tool('wahssboard_create_header', { title: 'X', column: 'backlog', position: 'first' });
    eq([took.isError ?? false, /3 cards that had no heading are now under "X"/.test(took.structuredContent?.notices?.join())], [false, true], 'MCP says what a heading took');

    // ── Random moves by every way in ──
    // A heading that had cards has them or some of them after a move, and never others. A refusal
    // saves nothing, and every command that is given is carried out.
    let seed = 2026;
    const rnd = (k: number) => { seed = (seed + 0x6D2B79F5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) % k; };
    // Which heading each card is under, by title.
    const under = () => new Map(parsePlan(file()).columns.flatMap(c => {
      let above = `- ${c.id}`;
      return c.cards.flatMap((k): [string, string][] => { if (k.isHeader) { above = k.title; return []; } return [[k.title, above]]; });
    }));
    const equal = (a: Map<string, string>, b: Map<string, string>) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
    type Answer = { ok: boolean; text: string; };
    const ways: Record<string, (id: string, to: string, position: number, withCards: boolean) => Promise<Answer>> = {
      wahss: async (id, to, position, w) => { const r = await wahss('move', id, to, '--position', String(position + 1), ...(w ? ['--with-cards'] : [])); return { ok: r.code === 0, text: r.err }; },
      PATCH: async (id, to, position, withCards) => { const r = await call('PATCH', `/api/cards/P/${id}`, { column: to, position, withCards }); return { ok: r.status === 200, text: r.body.error ?? (r.body.notices ?? []).join('\n') }; },
      batch: async (id, to, position, withCards) => { const r = await batch({ op: 'move', id, column: to, index: position + 1, withCards }); return { ok: r.status === 200, text: r.body.error ?? (r.body.notices ?? []).join('\n') }; },
      MCP: async (id, to, position, withCards) => { const r = await tool('wahssboard_move_card', { id, column: to, index: position + 1, withCards }); return { ok: !r.isError, text: r.structuredContent?.notices?.join('\n') || JSON.stringify(r.structuredContent).replaceAll('\\"', '"') }; },
    };
    // By the API too, since starting the command takes a quarter of a second.
    const obey = async (way: string, command: string[]) => {
      if (command.length === 0) return;
      if (way === 'wahss') await wahss(...command);
      else await call('POST', '/api/headers/P', { title: command[2], column: command[4], position: command[6] === 'first' ? 0 : Number(command[6]) - 1 });
    };
    const wrong: string[] = [];
    for (const [way, send] of Object.entries(ways)) {
      const seen = { kept: 0, took: 0, section: 0, alone: 0 };
      for (let round = 0; round < (way === 'wahss' ? 50 : 150); round++) {
        let k = 0;
        const plan = `# P\n${['Backlog', 'Doing'].map(c => `\n## ${c}\n\n${Array.from({ length: 2 + rnd(5) }, () => (rnd(100) < 30 ? heading(`H${++k}`) : card(`C${++k}`))).join('\n')}`).join('')}`;
        writeFileSync(path, plan);
        const headings = parsePlan(plan).columns.flatMap(c => c.cards).filter(c => c.isHeader);
        if (!headings.length) continue;
        const h = headings[rnd(headings.length)];
        // Every third one is a heading that moves up in its own column without its cards.
        const home = parsePlan(plan).columns.find(c => c.cards.some(x => x.id === h.id))!;
        const forgot = rnd(3) === 0;
        const to = forgot ? home.id : ['backlog', 'doing'][rnd(2)], position = rnd(forgot ? home.cards.findIndex(x => x.id === h.id) + 1 : 4), withCards = !forgot && rnd(2) === 0;
        const note = `${way} ${round}: ${h.title}${withCards ? ' with cards' : ''} to ${to} ${position}`;
        const was = under();
        const r = await send(h.id, to, position, withCards);
        const now = under();
        const taken = [...now].filter(([c, o]) => o === h.title && was.get(c) !== o).map(([c]) => c);
        const own = [...was].filter(([, o]) => o === h.title).length;
        if (!r.ok) {
          seen[withCards ? 'section' : 'alone']++;
          if (file() !== plan) wrong.push(`${note}: refused, but written`);
          await obey(way, commandIn(r.text));
          const again = await send(h.id, to, position, true);
          if (!again.ok || [...under()].filter(([, o]) => o === h.title).length !== own) wrong.push(`${note}: the advice does not work: ${r.text} / ${again.text}`);
          continue;
        }
        if (taken.length && own) wrong.push(`${note}: had ${own} cards and took ${taken}`);
        seen[taken.length ? 'took' : 'kept']++;
        if (taken.length !== Number(/(?:^|\n|: )(\d+) cards? that .* now under/.exec(r.text)?.[1] ?? 0)) wrong.push(`${note}: took ${taken}, the answer says ${r.text}`);
        if (taken.length) {
          await obey(way, commandIn(r.text));
          if (!equal(under(), new Map([...now, ...taken.map((c): [string, string] => [c, 'TITLE'])]))) wrong.push(`${note}: the command is wrong: ${r.text}`);
        }
      }
      eq(Object.values(seen).every(x => x > 2), true, `CONTROL ${way}: every outcome was tried (${JSON.stringify(seen)})`);
    }
    // Several headings in one batch, and all commands in the order they are given.
    let several = 0, without = 0;
    for (let round = 0; round < 500; round++) {
      let k = 0;
      const plan = `# P\n${['Backlog', 'Doing'].map(c => `\n## ${c}\n\n${Array.from({ length: 2 + rnd(6) }, () => (rnd(100) < 35 ? heading(`H${++k}`) : card(`C${++k}`))).join('\n')}`).join('')}`;
      writeFileSync(path, plan);
      const all = parsePlan(plan).columns.flatMap(c => c.cards);
      const moved = new Set<string>();
      const ops = Array.from({ length: 2 + rnd(3) }, (_, i): { op: string; column: string; index: number; id?: string; title?: string; withCards?: boolean; } => {
        const to = { column: ['backlog', 'doing'][rnd(2)], index: 1 + rnd(8) };
        const it = all[rnd(all.length)];
        if (rnd(3) === 0) return { op: 'header', title: `N${i}`, ...to };
        if (!it.isHeader) moved.add(it.title);
        return { op: 'move', id: it.id, ...to, ...(it.isHeader ? { withCards: rnd(2) === 0 } : {}) };
      });
      const was = under();
      const r = await batch(...ops);
      if (r.status !== 200) { if (file() !== plan) wrong.push(`batch ${round}: refused, but written`); continue; }
      const now = under();
      const notices: string[] = taking(r);
      if (notices.length > 1) several++;
      const given = notices.map((s, i) => { const command = commandIn(s); if (command.length) command[2] = `T${i}`; else without++; return command; });
      for (const command of given) await obey('batch', command);
      const then = under();
      const note = `batch ${round} ${JSON.stringify(ops)} ${JSON.stringify(notices)}`;
      // Also the notice about cards that a heading left behind, under the one above.
      const told = new Set([...(r.body.notices ?? []).join('\n').matchAll(/ow under "([^"]+)"/g)].map(m => m[1]));
      for (const [c, o] of now) if (!moved.has(c) && was.get(c) !== o && !o.startsWith('- ') && !told.has(o) && ops.some(op => op.title === o || op.id === `h:${o.toLowerCase()}`)) wrong.push(`${note}: ${c} is under ${o}, and nothing says so`);
      notices.forEach((s, i) => {
        const title = / now under "([^"]+)"/.exec(s)![1];
        const got = [...then].filter(([, o]) => o === `T${i}`).map(([c]) => c);
        const taken = [...now].filter(([c, o]) => o === title && was.get(c) !== o).map(([c]) => c);
        if (given[i].length && (got.length !== parseInt(s) || got.some(c => !taken.includes(c)) || taken.some(c => !moved.has(c) && !got.includes(c)))) wrong.push(`${note}: T${i} has ${got}, taken ${taken}`);
      });
    }
    eq(several > 10 && without > 3, true, `CONTROL batches with several notices (${several}) and without a command (${without}) were tried`);
    eq(wrong.slice(0, 5), [], `no heading with cards takes others, and every advice works (${wrong.length})`);
  } finally { mcp.kill(); }
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
