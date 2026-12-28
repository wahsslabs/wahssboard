// An id that the server has given out always leads to the same card, or to no card if it has
// left the board. Never to another card, whatever happens to titles in between.
//
// An id made from the title breaks this: a new title gives a new id, and the old one becomes
// free for a different card. Following aliases does not help, since the free id may be taken
// anywhere along the chain. The four scenarios below did just that before the id was stored in
// the card.
//
// They run on a real server, and every card is recognised by a unique marker in its body, not
// by its title, which is what changes and collides. Each has its own assertion right after its
// calls; the sweep at the end is a second level.
//
// Also: a handwritten card without an `Id` fails LOUDLY when its id would change instead of
// silently getting a new one, and no client can set or change `Id`.

import { execFile, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePlan } from './parser.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SERVER = resolve(__dirname, 'index.ts');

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

function freePort() {
  return new Promise<any>(r => {
    const probe = createServer();
    probe.listen(0, '127.0.0.1', () => {
      const { port } = (probe.address() as AddressInfo);
      probe.close(() => r(port));
    });
  });
}

// Handwritten cards and headings WITHOUT an Id, as after a hand edit. A card and a heading
// with an id of the old form keep it.
const PLAN = [
  '# Stable id – Plan', '', '---', '',
  '## 📋 Backlog', '',
  '### Handwritten card', 'A body.', '- **Added:** 2026-08-01', '',
  '### Handwritten heading', '',
  '### Migrated card', 'Body.', '- **Added:** 2026-08-01', '- **Id:** 2026-08-01:migrated-card', '',
  '### Migrated heading', '- **Id:** h:migrated-heading', '',
  '## 🚀 Doing', '', '## 👀 Review', '', '## ✅ Done', '',
].join('\n') + '\n';

const dir = mkdtempSync(resolve(tmpdir(), 'wahss-stableid-'));
const projDir = resolve(dir, 'S');
const planPath = resolve(projDir, 'PLAN.md');
const configPath = resolve(dir, 'config.json');
let server = null;

const plan = () => readFileSync(planPath, 'utf8');
const allCards = () => parsePlan(plan()).columns.flatMap(c => c.cards);

try {
  mkdirSync(projDir, { recursive: true });
  writeFileSync(planPath, PLAN, 'utf8');
  writeFileSync(configPath, JSON.stringify({ projects: [{ name: 'S', path: planPath }] }), 'utf8');

  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  server = spawn('node', [SERVER], {
    env: {
      ...process.env,
      PORT: String(port),
      WAHSS_CONFIG: configPath,
      WAHSS_STATE_DIR: resolve(dir, 'logs'),
      XPC_SERVICE_NAME: '',
      OPENAI_API_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let bootLog = '';
  server.stdout.on('data', d => { bootLog += d; });
  server.stderr.on('data', d => { bootLog += d; });
  {
    const end = Date.now() + 120_000;
    let up = false;
    while (!up && Date.now() < end) {
      try { up = (await fetch(`${url}/api/projects`)).ok; } catch { /* not up yet */ }
      if (!up) await new Promise<void>(r => setTimeout(r, 100));
    }
    if (!up) { console.log(bootLog); throw new Error('the server did not start'); }
  }

  // As the CLI: no check of mtime, strict about fields, the same way as `wahss`.
  const cli = { 'Content-Type': 'application/json', 'X-Wahss-Client': 'cli' };
  const web = { 'Content-Type': 'application/json' };
  const call = async (method, path, body?, headers: Record<string, string> = cli) => {
    const res = await fetch(`${url}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
    let data = null;
    try { data = await res.json(); } catch { /* empty body */ }
    return { status: res.status, data };
  };
  const enc = encodeURIComponent;

  // Which card it is = the marker in its body. `null` = no card answers to the id.
  const ident = async (id) => {
    const r = await call('GET', `/api/cards/S/${enc(id)}`);
    if (r.status === 404) return null;
    const m = /marker-(\w+)/.exec(r.data?.description || '');
    return m ? m[1] : `(card without marker: ${r.data?.title})`;
  };
  const create = async (title, marker) => {
    const r = await call('POST', '/api/cards/S', { title, description: `marker-${marker}`, column: 'backlog' });
    if (r.status !== 200) throw new Error(`create ${title}: ${r.status} ${JSON.stringify(r.data)}`);
    return r.data.created.id;
  };
  // Rename, and return the card's id AFTER it, the one a client gets back.
  const renameCard = async (id, title) => {
    const r = await call('PATCH', `/api/cards/S/${enc(id)}`, { title });
    if (r.status !== 200) throw new Error(`rename ${id}: ${r.status} ${JSON.stringify(r.data)}`);
    return r.data.card.id;
  };
  // Every id the server has given out → the marker it must lead to (null = gone).
  const given = new Map();

  // ── (1) The first card's id is used again ──
  // Card 1 is renamed; a new card is created with card 1's old title.
  {
    const k1 = await create('Alfa', 's1a');
    given.set(k1, 's1a');
    const k1After = await renameCard(k1, 'Beta');
    given.set(k1After, 's1a');
    const k2 = await create('Alfa', 's1b');
    given.set(k2, 's1b');
    eq(await ident(k2), 's1b', '(1) the new card\'s own id leads to the new card, not the first');
    eq(await ident(k1), 's1a', '(1) the first card\'s original id still leads to it');
    // Writing too: an edit with the new card's id must not land on the first card.
    await call('PATCH', `/api/cards/S/${enc(k2)}`, { appendBody: 'written-via-k2' });
    const sourceCard = allCards().find(c => c.description.includes('marker-s1a'));
    truthy(sourceCard && !sourceCard.description.includes('written-via-k2'), '(1) an edit with the new id does not touch the first card');
  }

  // ── (2) The id of the new title is used again ──
  // Card 1 is renamed to "Delta" and deleted; a NEW card "Delta" is created.
  {
    const k1 = await create('Gamma', 's2a');
    given.set(k1, null);
    const k1After = await renameCard(k1, 'Delta');
    given.set(k1After, null);
    eq((await call('DELETE', `/api/cards/S/${enc(k1After)}`)).status, 200, '(2) card 1 is deleted');
    const k3 = await create('Delta', 's2b');
    given.set(k3, 's2b');
    eq(await ident(k1), null, '(2) the original id of a deleted card leads to NO card (not to the new one with the same title)');
    eq(await ident(k3), 's2b', '(2) the new card is found by its own id');
  }

  // ── (3) The id of the title in between is used again ──
  // Card 1: Epsilon → Zeta → Eta. A new card is called "Zeta".
  {
    const k1 = await create('Epsilon', 's3a');
    given.set(k1, 's3a');
    const middle = await renameCard(k1, 'Zeta');
    given.set(middle, 's3a');
    const end = await renameCard(middle, 'Eta');
    given.set(end, 's3a');
    const k2 = await create('Zeta', 's3b');
    given.set(k2, 's3b');
    eq(await ident(k2), 's3b', '(3) the new card with the title in between is found by its own id');
    eq(await ident(k1), 's3a', '(3) card 1 is still found by its original id');
  }

  // ── (4) The title in between is used again and renamed, without any deletion ──
  // Card 1: Theta → Iota → Kappa. A new card "Iota" is created and renamed to "Lambda". An
  // edit with card 1's original id must not reach that UNRELATED card.
  {
    const k1 = await create('Theta', 's4a');
    given.set(k1, 's4a');
    const middle = await renameCard(k1, 'Iota');
    given.set(middle, 's4a');
    const end = await renameCard(middle, 'Kappa');
    given.set(end, 's4a');
    const k2 = await create('Iota', 's4b');
    given.set(k2, 's4b');
    const k2After = await renameCard(k2, 'Lambda');
    given.set(k2After, 's4b');
    const r = await call('PATCH', `/api/cards/S/${enc(k1)}`, { title: 'Kappa edited' });
    eq(r.status, 200, '(4) an edit with card 1\'s original id goes through');
    const card1 = allCards().find(c => c.description.includes('marker-s4a'));
    const card2 = allCards().find(c => c.description.includes('marker-s4b'));
    eq(card1 && card1.title, 'Kappa edited', '(4) an edit with the original id renames card 1');
    eq(card2 && card2.title, 'Lambda', '(4) ...and NOT the unrelated card');
  }

  // ── The sweep: every id given out leads to its card, or to none ──
  {
    const error = [];
    for (const [id, marker] of given) {
      const got = await ident(id);
      if (got !== marker) error.push(`${id} → ${got} (expected ${marker})`);
    }
    eq(error, [], 'sweep: no id given out leads to the wrong card');
  }

  // ── The id never changes: a rename keeps it ──
  {
    const k = await create('Immutable', 'imm');
    truthy(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(k),
      `a new card gets a UUID v4 as its id (got ${k})`);
    const theCard = allCards().find(c => c.id === k);
    eq(theCard && theCard.metadata.Id, k, 'a new card has its id as `- **Id:**` on disk');
    eq(await renameCard(k, 'A whole new title'), k, 'a rename leaves the id alone');
    const r = await call('PATCH', `/api/cards/S/${enc(k)}`, { title: 'Again' });
    eq('previousId' in (r.data || {}), false, 'the PATCH response has no previousId');
  }

  // ── A card and a heading with an id of the old form keep it through a rename ──
  {
    eq(await renameCard('2026-08-01:migrated-card', 'Migrated and renamed'), '2026-08-01:migrated-card',
      'a card with an old id keeps it after a rename');
    eq(await renameCard('h:migrated-heading', 'Renamed heading'), 'h:migrated-heading',
      'a heading with an old id keeps it after a rename');
    const headingItself = allCards().find(c => c.id === 'h:migrated-heading');
    eq(headingItself && headingItself.isHeader, true, 'a heading with an Id line is still a heading');
  }

  // ── A new heading gets an Id, and is still a heading ──
  {
    const r = await call('POST', '/api/headers/S', { column: 'backlog', title: 'New section' });
    eq(r.status, 200, 'create a heading');
    const headingItself = allCards().find(c => c.title === 'New section');
    truthy(headingItself && headingItself.isHeader, 'a new heading is a heading');
    truthy(headingItself && /^[0-9a-f-]{36}$/.test(headingItself.metadata.Id || ''), 'a new heading has a UUID as its Id');
    eq(headingItself && headingItself.id, headingItself && headingItself.metadata.Id, 'the heading\'s id is its Id');
    if (headingItself) {
      eq(await renameCard(headingItself.id, 'Section renamed'), headingItself.id, 'a new heading keeps its id after a rename');
    }
  }

  // ── A handwritten card or heading without an Id: a change of id fails LOUDLY ──
  {
    const before = plan();
    const r = await call('PATCH', `/api/cards/S/${enc('2026-08-01:handwritten-card')}`, { title: 'New name' });
    eq(r.status, 400, 'renaming a handwritten card without an Id → 400');
    truthy(/has no id of its own/.test(r.data?.error || '') && /wahss repair --write/.test(r.data?.error || ''),
      'the error says that the id is missing and points to the repair');
    eq(/2026-08-01:/.test(r.data?.error || ''), false, 'the error shows no internal id');
    truthy(!/migrate-ids/.test(r.data?.error || ''), '...not to a script that writes past the server');
    eq(plan(), before, '...and nothing was written');

    const h = await call('PATCH', `/api/cards/S/${enc('h:handwritten-heading')}`, { title: 'New heading title' });
    eq(h.status, 400, 'renaming a handwritten heading without an Id → 400');
    eq(plan(), before, '...and nothing was written (heading)');

    // An edit that does NOT change the id goes through: the check is about the id, not the
    // card.
    const b = await call('PATCH', `/api/cards/S/${enc('2026-08-01:handwritten-card')}`, { appendBody: 'addition' });
    eq(b.status, 200, 'an edit of the body of a handwritten card without an Id goes through (the id is unchanged)');
    eq(b.data?.card?.id, '2026-08-01:handwritten-card', '...with the same id');

    // The same check in a batch.
    const before2 = plan();
    const a = await call('POST', '/api/apply/S', { ops: [{ op: 'edit', id: '2026-08-01:handwritten-card', title: 'Batch-name' }] });
    eq(a.status, 400, 'apply: renaming a handwritten card without an Id → 400');
    eq(plan(), before2, 'apply: nothing was written');
  }

  // ── No client can set or change Id ──
  {
    const k = await create('Id-guard', 'id-guard');
    const diskId = () => (allCards().find(c => c.description.includes('marker-id-guard')) || {}).metadata?.Id;

    // The CLI: an unknown field gives 400.
    for (const field of ['Id', 'id']) {
      const p = await call('PATCH', `/api/cards/S/${enc(k)}`, { [field]: 'cut' });
      eq(p.status, 400, `CLI PATCH with the field ${field} → 400`);
      const c = await call('POST', '/api/cards/S', { title: 'Cut card', [field]: 'cut' });
      eq(c.status, 400, `CLI POST with the field ${field} → 400`);
    }
    // A web client: only the CLI's fields are checked, so the field is ignored, but it must
    // not reach the disk.
    const w = await call('PATCH', `/api/cards/S/${enc(k)}`, { Id: 'cut', id: 'cut', title: 'Id-guard web' }, web);
    eq(w.status, 200, 'web PATCH with an Id field goes through (the field is ignored)');
    eq(diskId(), k, 'web PATCH does not change the Id on disk');
    const wc = await call('POST', '/api/cards/S', { title: 'Web card', Id: 'cut', id: 'cut', column: 'backlog' }, web);
    eq(wc.status, 200, 'web POST with an Id field goes through');
    truthy(wc.data?.created?.id && wc.data.created.id !== 'cut', 'web POST gets an id from the server, not the client\'s');
    eq(allCards().some(c => c.metadata.Id === 'cut'), false, 'no card on disk has the client\'s Id');

    // Body text that looks like a field line must not become one.
    await call('PATCH', `/api/cards/S/${enc(k)}`, { description: 'marker-id-guard\n- **Id:** cut' });
    eq(diskId(), k, 'an Id line smuggled into the body does not replace Id');
    await call('PATCH', `/api/cards/S/${enc(k)}`, { title: 'Title\n- **Id:** cut' });
    eq(diskId(), k, 'an Id line smuggled into the title does not replace Id');

    // apply: an add operation with id → 400; an edit operation with Id → 400.
    const a1 = await call('POST', '/api/apply/S', { ops: [{ op: 'add', title: 'X', id: 'cut' }] });
    eq(a1.status, 400, 'apply add with id → 400');
    const a2 = await call('POST', '/api/apply/S', { ops: [{ op: 'edit', id: k, Id: 'cut' }] });
    eq(a2.status, 400, 'apply edit with Id → 400');
    const a3 = await call('POST', '/api/apply/S', { ops: [{ op: 'add', title: 'Batch card', ref: 'b' }, { op: 'edit', id: '$b', title: 'Batch card renamed' }, { op: 'move', id: '$b', column: 'doing' }] });
    eq(a3.status, 200, 'apply add → rename → move through $ref goes through');
    const batchCard = allCards().find(c => c.title === 'Batch card renamed');
    eq(batchCard && batchCard.columnId, 'doing', 'apply: $ref reaches the card after a rename without a chain of aliases');
    eq(a3.data?.results?.[0]?.id, batchCard && batchCard.id, 'apply: the id from add is the same after a rename');
  }

  // ── An id that may come to point to another card is refused ──
  // Handwritten cards with the same title, and a copied card that kept its Id. If the first
  // one goes away the next card gets its id, and a write sent once more would hit it
  // (card-lookup.ts).
  {
    const card = (title, text, ...field) => [`### ${title}`, text, ...field, ''];
    const file = (...lines) => ['# S – Plan', '', '## Backlog', '', ...lines, '## Doing', '', '## Done', ''].join('\n');
    const D = '- **Added:** 2026-08-01', CASES: [string, string, string[]][] = [
      ['without a date', file(...card('Alike', 'one'), ...card('Alike', 'two')), ['backlog:legacy:0:alike', 'backlog:legacy:1:alike']],
      ['with a date', file(...card('Alike', 'one', D), ...card('Alike', 'two', D)), ['2026-08-01:alike', '2026-08-01:alike-2']],
      ['with different dates', file(...card('Alike', 'one', D), ...card('Alike', 'two', '- **Added:** 2026-08-02')), ['2026-08-01:alike', '2026-08-02:alike']],
      ['in different case', file(...card('Alike!', 'one', D), ...card('alike', 'two', D)), ['2026-08-01:alike', '2026-08-01:alike-2']],
      ['the title is the id with a counter', file(...card('Alike 2', 'one', D), ...card('Alike', 'two', D), ...card('Alike', 'three', D)), ['2026-08-01:alike-2', '2026-08-01:alike', '2026-08-01:alike-3']],
      ['the same stored Id', file(...card('Alike', 'one', '- **Id:** abc'), ...card('Other', 'two', '- **Id:** abc')), ['abc', 'abc-2']],
      ['the same stored Id, and it ends in a number', file(...card('Alike', 'one', '- **Id:** abc-7'), ...card('Other', 'two', '- **Id:** abc-7')), ['abc-7', 'abc-7-2']],
      ['without a date, titles that are only alike in the id', file(...card('コーヒー', 'one'), ...card('紅茶', 'two')), ['backlog:legacy:0:untitled', 'backlog:legacy:1:untitled']],
      ['the same date, titles that are only alike in the id', file(...card('コーヒー', 'one', D), ...card('紅茶', 'two', D)), ['2026-08-01:untitled', '2026-08-01:untitled-2']],
      ['a stored Id of the old form', file(...card('Alike', 'one', D, '- **Id:** 2026-08-01:alike'), ...card('Alike', 'two', D)), ['2026-08-01:alike', '2026-08-01:alike-2']],
      ['headings', file('### Del', '', ...card('A', 'x', D), '### Del', ''), ['h:del', 'h:del-2']],
    ];
    const wahss = (...args) => new Promise<{ code; out; }>(r => execFile('node', [resolve(__dirname, '../bin/wahss.ts'), ...args, '--project', 'S'],
      { cwd: projDir, env: { ...process.env, HOME: dir, WAHSS_URL: url, WAHSS_CONFIG: configPath, WAHSS_STATE_DIR: resolve(dir, 'logs') } },
      (e, out, error) => r({ code: e ? e.code : 0, out: out + error })));
    // The MCP tools, over stdio as in a real host.
    const mcp = spawn('node', [resolve(__dirname, '../bin/wahss-mcp.ts')], { env: { ...process.env, HOME: dir, WAHSS_URL: url }, stdio: ['pipe', 'pipe', 'ignore'] });
    const waiting = new Map();
    let buf = '', nr = 0;
    mcp.stdout.on('data', d => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) { const m = JSON.parse(buf.slice(0, i)); waiting.get(m.id)?.(m); }
    });
    const rpc = (method, params) => new Promise<any>(r => { waiting.set(++nr, r); mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: nr, method, params }) + '\n'); });
    try {
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
      mcp.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      for (const [name, text, ids] of CASES) {
        writeFileSync(planPath, text);
        eq(allCards().map(c => c.id).filter(id => !id.endsWith(':a')), ids, `${name}: id:na`);
        for (const id of ids) {
          for (const [route, m, p, body] of [
            ['edit', 'PATCH', `/api/cards/S/${enc(id)}`, { title: 'New' }], ['comment', 'PATCH', `/api/cards/S/${enc(id)}`, { comment: 'x' }],
            ['delete', 'DELETE', `/api/cards/S/${enc(id)}`], ['batch', 'POST', '/api/apply/S', { ops: [{ op: 'move', id, column: 'doing' }] }],
            ...(id.startsWith('h:') ? [] : [['archive', 'POST', `/api/cards/S/${enc(id)}/archive`, {}]]),
          ] as [string, string, string, any?][]) {
            const r = await call(m, p, body);
            eq([r.status, r.data?.code, plan() === text], [409, 'card-id-shared', true], `${name}: ${route} ${id} is refused, and the file is untouched`);
          }
          eq((await call('GET', `/api/cards/S/${enc(id)}`)).status, 200, `${name}: ${id} can be read`);
        }
      }
      // Different titles without a–z and 0–9, and no id that can move: they can be written.
      writeFileSync(planPath, file(...card('コーヒー', 'one', D), ...card('紅茶', 'two', '- **Added:** 2026-08-02')));
      for (const c of allCards()) eq((await call('PATCH', `/api/cards/S/${enc(c.id)}`, { type: 'bug' })).status, 200, `CONTROL: ${c.title} has an id of its own and can be edited`);

      // Done is full: such a card stays, the rest of the surplus is archived.
      const full = (extra: string[]) => ['# S – Plan', '', '## Backlog', '', ...card('Move', 'x', '- **Id:** move'), '## Doing', '', '## Done', '',
        ...Array.from({ length: 10 }, (_, i) => card(`Finished ${i}`, 'x', `- **Id:** k-${i}`)).flat(), ...extra].join('\n');
      const surplus = [...card('Alike', 'one', D), ...card('Older', 'x', '- **Id:** old'), ...card('Alike', 'two', D)];
      for (const [what, m, p, body] of [
        ['move', 'PATCH', '/api/cards/S/move', { column: 'done' }], ['a new card', 'POST', '/api/cards/S', { title: 'New', column: 'done' }],
        ['batch', 'POST', '/api/apply/S', { ops: [{ op: 'move', id: 'move', column: 'done' }] }],
      ] as const) {
        writeFileSync(planPath, full(surplus));
        const r = await call(m, p, body);
        eq([r.status, r.data?.archived?.map(a => a.title).includes('Older'), r.data?.archived?.some(a => a.title === 'Alike'), allCards().filter(c => c.title === 'Alike').map(c => [c.id, c.description])],
          [200, true, false, [['2026-08-01:alike', 'one'], ['2026-08-01:alike-2', 'two']]], `full Done, ${what}: the cards with a shared id stay`);
        eq(r.data?.notices?.some(n => n.includes('"Alike", "Alike"') && n.includes('wahss repair --write')), true, `full Done, ${what}: the response says so`);
      }

      // The drag: the card may not change column or place with its double. Other cards may
      // move.
      writeFileSync(planPath, file(...card('Alike', 'one', D), ...card('Alike', 'two', D), ...card('Unique', 'x', D)));
      const [one, two, unique] = allCards().map(c => c.id);
      const before = plan();
      const drag = (backlog, doing) => call('PUT', '/api/board/S', { columns: [['backlog', backlog], ['doing', doing], ['done', []]].map(([id, k]) => ({ id, cards: k.map(x => ({ id: x })) })) }, web);
      for (const [name, b, d] of [['to another column', [two, unique], [one]], ['past its double', [two, one, unique], []]] as const) {
        const r = await drag(b, d);
        eq([r.status, r.data?.code, plan() === before], [409, 'card-id-shared', true], `drag ${name}: refused`);
      }
      eq((await drag([unique, one, two], [])).status, 200, 'drag: another card can be moved past them');

      const cliAnswer = await wahss('archive', one);
      eq([cliAnswer.code, cliAnswer.out.includes('wahss repair --write')], [1, true], `the CLI: the error says what to do (${cliAnswer.out})`);
      const mcpAnswer = JSON.stringify(await rpc('tools/call', { name: 'wahssboard_edit_card', arguments: { project: 'S', id: one, body: 'WROTE' } }));
      eq([/not-written/.test(mcpAnswer), mcpAnswer.includes('wahss repair --write'), plan().includes('WROTE')], [true, true, false], `MCP: nothing is written (${mcpAnswer.slice(0, 300)})`);

      // After the repair everything works, and a repeated call hits nothing.
      eq((await wahss('repair', '--write')).code, 0, 'wahss repair gives the cards ids of their own');
      const repaired = allCards().find(c => c.description === 'one').id;
      eq([(await call('POST', `/api/cards/S/${repaired}/archive`, {})).status, (await call('POST', `/api/cards/S/${repaired}/archive`, {})).status, allCards().map(c => c.description).sort()],
        [200, 404, ['two', 'x']], 'repaired: archiving once more gives 404, and the other card is still there');
      // CONTROL: a single handwritten card is written as before.
      writeFileSync(planPath, file(...card('Lone', 'x'), ...card('Lone 2', 'y')));
      eq((await call('PATCH', `/api/cards/S/${enc('backlog:legacy:0:lone')}`, { type: 'bug' })).status, 200, 'CONTROL: a single card without an Id can be edited');
    } finally { mcp.kill('SIGTERM'); }
  }
} finally {
  if (server) server.kill('SIGTERM');
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nstable-id-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
