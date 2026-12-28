// The people and agents, end to end: a real server, the real `bin/wahss`, a real MCP server, and a real
// config.json and PLAN.md on disk. The rules themselves are in team-test.ts.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}

const PLAN = '# P\n\nIntro.\n\n## Backlog\n\n### One\nText\n- **Assigned:** human\n- **Id:** a:1\n\n### Two\nText\n- **Assigned:** codex\n- **Id:** a:2\n\n## Done\n\n### Three\nText\n- **Assigned:** codex\n- **Id:** a:3\n';
const person = (id: string, name: string) => ({ id, kind: 'person', name }), agent = (id: string, name: string) => ({ id, kind: 'agent', name });
const ROBIN = person('human', 'Robin'), CODEX = agent('codex', 'Codex'), NAMED = [ROBIN, CODEX];

const dir = mkdtempSync(join(tmpdir(), 'wahss-team-e2e-'));
const path = join(dir, 'P', 'PLAN.md'), other = join(dir, 'Q', 'PLAN.md'), config = join(dir, 'config.json');
// `codex` is a project too, since `/api/team/codex` must not be taken for it.
const QUIET = '# Q\n\n## Backlog\n\n## Done\n';
for (const p of ['P', 'Q', 'codex', 'outside']) mkdirSync(join(dir, p));
writeFileSync(join(dir, 'codex', 'PLAN.md'), QUIET);
const PROJECTS = ['P', 'Q', 'codex'].map(name => ({ name, path: join(dir, name, 'PLAN.md'), color: '#123456' }));
const REST = { note: 'mine', projects: PROJECTS, agents: { code: 'Old' } };
/** The list in config.json, and that everything else in the file is as it was. */
const saved = () => { const { team, ...rest } = JSON.parse(readFileSync(config, 'utf8')); return JSON.stringify(rest) === JSON.stringify(REST) ? team ?? 'none' : `the rest changed: ${JSON.stringify(rest)}`; };
const file = () => readFileSync(path, 'utf8');
/** The plans, and who is in the list. */
const reset = (team: unknown[] | null = null, text = PLAN, otherText = QUIET) => {
  writeFileSync(path, text); writeFileSync(other, otherText);
  writeFileSync(config, JSON.stringify(team ? { ...REST, team } : REST));
};
reset();
const port = await new Promise<number>(r => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => { const p = (probe.address() as AddressInfo).port; probe.close(() => r(p)); });
});
const url = `http://127.0.0.1:${port}`;
const env = { ...process.env, HOME: dir, WAHSS_URL: url, WAHSS_LOCK_FILE: join(dir, 'lock.json') };
const server = spawn('node', [join(ROOT, 'server/index.ts')], {
  env: { ...env, PORT: String(port), WAHSS_CONFIG: config, WAHSS_STATE_DIR: join(dir, 'state'), XPC_SERVICE_NAME: '' }, stdio: ['ignore', 'pipe', 'ignore'],
});
let log = '';
server.stdout.setEncoding('utf8').on('data', d => { log += d; });
// Without the variables that this test may inherit from an agent that runs it.
const AGENT_VARIABLES = ['CLAUDECODE', 'AI_AGENT', 'GEMINI_CLI', 'CODEX_THREAD_ID', 'CURSOR_AGENT', 'WAHSS_AGENT'];
for (const name of AGENT_VARIABLES) delete (env as Record<string, string | undefined>)[name];
const wahss = (...args: string[]) => wahssAs({}, ...args);
const wahssAs = (as: Record<string, string>, ...args: string[]) => wahssIn('P', as, ...args);
const wahssIn = (folder: string, as: Record<string, string>, ...args: string[]) => new Promise<{ code: number | null; out: string; err: string; }>(done => {
  const child = spawn('node', [join(ROOT, 'bin/wahss'), ...args], { env: { ...env, ...as }, cwd: join(dir, folder), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  child.on('close', code => done({ code, out, err }));
});
const call = async (method: string, route: string, body?: unknown, headers = {}) => {
  const res = await fetch(url + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};

try {
  const until = Date.now() + 120_000;
  while (Date.now() < until && !(await fetch(`${url}/api/projects`).then(r => r.ok, () => false))) await new Promise(r => setTimeout(r, 50));

  // ── The commands ──
  const builtIn = await wahss('team');
  eq([builtIn.code, builtIn.out], [0, 'human\tperson\t-\t1 card\ncode\tagent\t-\t0 cards\n'], 'wahss team, without a list');
  eq(/signed code/.test(builtIn.err), true, 'wahss team says how comments are signed');
  eq(saved(), 'none', 'wahss team saves nothing');
  eq((await wahss('team', 'rename', 'human', 'Robin')).out, 'renamed\thuman\t→ Robin\n', 'wahss team rename');
  const taken = await wahss('team', 'add', 'agent', 'Codex');
  eq([taken.code, /2 cards are already assigned to "codex"[^]*--id codex/.test(taken.err)], [1, true], `wahss team add, when cards already have the id (${taken.err})`);
  const added = await wahss('team', 'add', 'agent', 'Codex', '--id', 'codex');
  eq([added.out, added.err], ['added\tcodex\tagent\tCodex\n', 'wahss: 2 cards already had the id and now belong to Codex, Done included\n'], 'wahss team add, and it says that there were cards with the id');
  eq([saved(), file(), readFileSync(config, 'utf8').endsWith('}\n')], [NAMED, PLAN, true], 'I2: config.json has the two, the rest of it is as before, and no plan has changed');
  // Cards in two projects, and a folder that is in none.
  writeFileSync(other, PLAN);
  const listed = 'human\tperson\tRobin\t2 cards\ncode\tagent\t-\t0 cards\ncodex\tagent\tCodex\t2 cards\n';
  eq([(await wahss('team')).out, (await wahssIn('outside', {}, 'team')).out], [listed, listed], 'wahss team counts the cards outside Done in all projects, and works in any folder');
  eq((await wahssIn('outside', {}, 'team', 'rename', 'codex', 'Codex')).err.includes('already has the name'), true, 'and so does a change');
  eq(JSON.parse((await wahss('team', '--json')).out), { team: [{ ...ROBIN, cards: 2 }, { id: 'code', kind: 'agent', name: null, cards: 0 }, { ...CODEX, cards: 2 }], signsAs: 'code' }, 'wahss team --json');
  for (const args of [[], ['add', 'agent', 'Grok'], ['rename', 'codex', 'Cody'], ['delete', 'codex']]) {
    const r = await wahss('team', ...args, '--project', 'P');
    eq([r.code, /does not take --project: the people and agents are the same in every project\. Nothing was saved/.test(r.err), saved()], [1, true, NAMED], `wahss team ${args[0] ?? ''} --project is refused (${r.err})`);
  }
  await wahss('team', 'add', 'person', 'Søren', '--id', 'soren');
  eq(saved(), [...NAMED, person('soren', 'Søren')], 'wahss team add --id, last in the list');
  eq((await wahss('team', 'delete', 'SØREN')).out, 'deleted\tsoren\n', 'wahss team delete, by name');
  eq([(await wahss('team', 'delete', 'human')).out, saved()], ['deleted\tthe name of human\n', [CODEX]], 'wahss team delete, the name of a built-in one');

  reset(NAMED);
  const made = await wahss('add', 'New', '--assigned', 'CODEX');
  eq([made.code, /### New\n- \*\*Assigned:\*\* codex\n/.test(file())], [0, true], 'wahss add --assigned takes the name and stores the id');
  reset(NAMED);
  eq([(await wahss('edit', 'a:2', '--assigned', 'robin')).code, file()], [0, PLAN.replace('- **Assigned:** codex', '- **Assigned:** human')], 'wahss edit --assigned does too');
  reset(NAMED);
  const batch = await call('POST', '/api/apply/P', { ops: [{ op: 'add', title: 'B', assigned: 'Robin' }, { op: 'edit', id: 'a:1', assigned: 'Codex' }] });
  eq([batch.status, file().includes('### B\n- **Assigned:** human\n'), file().includes('### One\nText\n- **Assigned:** codex\n')], [200, true, true], 'so does a batch');

  // ── A plan with somebody from another computer ──
  reset();
  const foreign = (await call('GET', '/api/board/P')).body.columns[0].cards[1];
  eq([foreign.assigned, foreign.warnings], ['codex', []], 'I1: an id that is not in the list is read, without a warning');
  eq((await call('PATCH', '/api/cards/P/a%3A2', { column: 'done', position: 0 })).status, 200, 'the card can be moved');
  eq(file().replace(/- \*\*(Started|Completed):.*\n/g, ''), PLAN.replace('### Two\nText\n- **Assigned:** codex\n- **Id:** a:2\n\n', '').replace('## Done\n\n', '## Done\n\n### Two\nText\n- **Assigned:** codex\n- **Id:** a:2\n\n'), 'and the file is otherwise as before');
  reset();
  eq([(await call('PATCH', '/api/cards/P/a%3A2', { title: 'Second', assigned: 'codex' })).status, file()], [200, PLAN.replace('### Two', '### Second')], 'I4: a change that sends the same id back is saved');
  const strange = await call('PATCH', '/api/cards/P/a%3A1', { assigned: 'codex' });
  eq([strange.status, /To add somebody: wahss team add/.test(strange.body.error)], [400, true], 'I4: CONTROL the id cannot be given to another card');
  writeFileSync(path, PLAN);
  const checked = await call('POST', '/api/apply/P', { ops: [{ op: 'edit', id: 'a:1', value: 'low' }, { op: 'add', title: 'B', assigned: 'codex' }], check: true });
  eq([checked.status, file()], [400, PLAN], 'I4: a batch with an id that is not in the list is refused as a whole, also by a check');

  // What is refused saves nothing, and says why.
  reset(NAMED);
  for (const [args, says] of [
    [['team', 'delete', 'codex'], /1 card outside Done: "Two" \(a:2\) in backlog in P\./], [['team', 'delete', 'code'], /has no name to delete/], [['team', 'add', 'Codex'], /team add person\|agent "Name"/], [['team', 'add', 'Codex', 'agent'], /team add person\|agent "Name"/],
    [['team', 'add', 'agent', 'Søren'], /--id/], [['team', 'add', 'agent', 'Codex', '--id'], /--id needs a value/], [['team', 'add', 'agent', 'X', '--id', ''], /--id needs a value/], [['team', 'add', 'person', 'Kim', 'Berg'], /Put the name in quotation marks/],
    [['team', 'rename', 'codex'], /team rename WHO/], [['team', 'rename', 'stina', 'X'], /nobody called "stina"/], [['team', 'delete'], /team delete WHO/], [['team', 'remove', 'codex'], /wahss team delete/], [['team', 'remove'], /wahss team delete/],
    [['team', 'add', 'agent', 'Grok', '--dry-run'], /It has no preview/], [['team', 'delete', 'codex', '--dry-run'], /It has no preview/], [['add', 'X', '--assigned', 'stina'], /It should be human, code or codex\. To add somebody: wahss team add/],
  ] as [string[], RegExp][]) {
    const r = await wahss(...args);
    eq([r.code, says.test(r.err), file() === PLAN, saved()], [1, true, true, NAMED], `refused: wahss ${args.join(' ')} (${r.err})`);
  }

  // ── The API ──
  const ALL = [{ ...ROBIN, builtIn: true }, { id: 'code', kind: 'agent', name: null, builtIn: true }, { ...CODEX, builtIn: false }];
  const teamOf = async (project: string) => (await call('GET', `/api/board/${project}`)).body.team;
  eq([await teamOf('P'), await teamOf('Q')], [ALL, ALL], 'GET /api/board has everybody, the same in every project');
  const projects = (await call('GET', '/api/projects')).body;
  eq([projects.team, projects.projects.some((p: any) => 'team' in p)], [ALL, false], 'GET /api/projects has everybody once');
  eq((await call('GET', '/api/team')).body, { team: ALL.map(m => ({ ...m, cards: ['human', 'codex'].includes(m.id) ? 1 : 0 })), unread: [] }, 'GET /api/team has the number of cards too');
  const answer = await call('POST', '/api/team', { kind: 'person', name: 'Kim' });
  const kim = { ...person('kim', 'Kim'), builtIn: false };
  eq([answer.status, answer.body], [200, { member: kim, team: [...ALL, kim], unread: [] }], 'POST /api/team answers with the new one and the list');
  eq([(await call('PATCH', '/api/team/Kim', { name: 'Kim Berg' })).body.member, (await teamOf('Q')).at(-1).name], [{ ...kim, name: 'Kim Berg' }, 'Kim Berg'], 'PATCH /api/team/:id takes the name too, and the other projects have the new name');
  eq([(await call('DELETE', '/api/team/kim')).body, saved(), file()], [{ member: { ...kim, name: 'Kim Berg' }, team: ALL, unread: [] }, NAMED, PLAN], 'DELETE /api/team/:id');
  eq([(await call('DELETE', '/api/team/constructor')).status, (await call('POST', '/api/team/P', { kind: 'agent', name: 'X' }).catch(() => ({ status: 'not JSON' }))).status], [404, 'not JSON'], 'a person and a route that do not exist');
  // The rest of the file, and an entry that somebody wrote wrong by hand.
  const wrong = { id: 'Old Bot', kind: 'agent', name: '<b>' };
  reset([wrong, ...NAMED]);
  eq([await teamOf('P'), (await call('PATCH', '/api/team/codex', { name: 'Cody' })).status, saved()], [ALL, 200, [wrong, ROBIN, agent('codex', 'Cody')]], 'I2: an entry that is not right is not read, and stays in the file');
  writeFileSync(config, JSON.stringify({ ...REST, team: { codex: 'Codex' } }));
  const broken = await call('POST', '/api/team', { kind: 'agent', name: 'Grok' });
  eq([broken.status, /"team" must be a list/.test(broken.body.error), saved()], [503, true, { codex: 'Codex' }], 'a list that is not a list is said, and never written over');

  // I5 and I6: the cards of every project count. Codex has no card outside Done in P.
  const inQ = '# Q\n\n## Doing\n\n### Four\nText\n- **Assigned:** codex\n- **Id:** q:4\n\n## Done\n';
  const FREE = PLAN.replace('- **Assigned:** codex\n- **Id:** a:2', '- **Id:** a:2');
  reset(NAMED, FREE, inQ);
  const blocked = await call('DELETE', '/api/team/codex');
  eq([blocked.status, blocked.body.cards, saved()], [409, [{ project: 'Q', id: 'q:4', title: 'Four', column: 'doing' }], NAMED], 'I5: a card in another project stops DELETE, and is listed');
  eq([blocked.body.code, blocked.body.params], ['team-has-cards', { id: 'codex', who: 'Codex', count: 1, cards: '\u2022 Four (Q)' }], 'and a code and the values, for the text on the board');
  const conflict = () => log.split('\n').filter(l => l.startsWith('[conflict] ')).map(l => JSON.parse(l.slice('[conflict] '.length))).findLast(l => l.path === '/api/team/codex');
  const logged = Date.now() + 20_000;
  while (Date.now() < logged && !conflict()) await new Promise(r => setTimeout(r, 20));
  eq([conflict()?.status, conflict()?.project], [409, null], 'the log does not take the id for a project');
  reset([ROBIN], QUIET, inQ);
  const inherits = await call('POST', '/api/team', { kind: 'agent', name: 'Codex' });
  eq([inherits.status, inherits.body.code, inherits.body.cards, saved()], [409, 'team-id-on-cards', [{ project: 'Q', id: 'q:4', title: 'Four', column: 'doing' }], [ROBIN]], 'I6: a card in another project stops POST');
  reset([ROBIN], PLAN, inQ);
  eq([(await call('POST', '/api/team', { kind: 'agent', name: 'Codex', id: 'codex' })).body.gained, 'gained' in (await call('POST', '/api/team', { kind: 'agent', name: 'Grok', id: 'grok' })).body], [3, false], 'I6: with the id asked for, the answer has the number of cards in all projects, Done included, and nothing when there are none');
  reset(NAMED, FREE);
  eq([(await call('DELETE', '/api/team/codex')).status, saved(), file()], [200, [ROBIN], FREE], 'I5: a card in Done does not stop it, and keeps the id');
  // A project that cannot be read now does not stop a change, but it is said.
  for (const [what, text] of [['two columns with the same name', '## Backlog\n\n## Backlog\n'], ['no file', null]] as const) {
    reset(NAMED, FREE);
    if (text === null) rmSync(other); else writeFileSync(other, text);
    eq([(await call('GET', '/api/team')).body.unread, (await call('POST', '/api/team', { kind: 'agent', name: 'Grok' })).body.unread], [['Q'], ['Q']], `unread: ${what}`);
    const r = await wahss('team', 'delete', 'codex');
    eq([r.code, /could not be read in Q, so cards there are not counted/.test(r.err), saved()], [0, true, [ROBIN, agent('grok', 'Grok')]], `unread: ${what}, wahss team delete says so (${r.err})`);
  }
  reset(NAMED);
  // `id` is a field here. A client that sends a card back with its id must not be refused for it.
  eq((await call('PATCH', '/api/cards/P/a%3A1', { id: 'a:1', title: 'Uno' })).status, 200, 'PATCH /api/cards still takes a card with its id');

  // A pause is for a plan, and the names are in none. The project "codex" is paused, not the agent.
  reset(NAMED, FREE);
  const { body: { holder } } = await call('POST', '/api/pause/codex', { ttlSeconds: 600 });
  eq([(await call('PATCH', '/api/team/codex', { name: 'Cody' })).status, (await call('DELETE', '/api/team/codex')).status, (await call('POST', '/api/cards/codex', { title: 'X' })).status, saved()], [200, 200, 423, [ROBIN]], 'a paused project does not stop a change of the names');
  await call('DELETE', `/api/pause/codex/${holder}`);
  // Somebody unknown in a batch is refused at once: waiting does not help.
  const { body: { holder: ours } } = await call('POST', '/api/pause/P', { ttlSeconds: 600 });
  for (const op of [{ op: 'add', title: 'Q', assigned: 'stina' }, { op: 'edit', id: 'a:1', assigned: 'stina' }]) {
    const r = await call('POST', '/api/apply/P', { ops: [op] }, { 'X-Wahss-Defer': '1', 'X-Wahss-Client': 'chat' });
    eq([r.status, /unknown assignee 'stina'/.test(r.body.error), /older version/.test(r.body.error)], [400, true, false], `during a commit, ${op.op} with somebody unknown: ${r.body.error}`);
  }
  await call('DELETE', `/api/pause/P/${ours}`);

  // ── `chat` and `design` ── Built in before, and now added like everybody else.
  const CHAT_CARD = PLAN.replace('- **Assigned:** codex\n- **Id:** a:2', '- **Assigned:** Chat\n- **Id:** a:2');
  reset(null, CHAT_CARD);
  const old = (await call('GET', '/api/board/P')).body.columns[0].cards[1];
  eq([old.assigned, old.warnings, (await teamOf('P')).map((m: any) => m.id)], ['chat', [], ['human', 'code']], 'a card with chat is read without a warning, and nobody has added chat');
  eq((await call('PATCH', '/api/cards/P/a%3A2', { column: 'done', position: 0 })).status, 200, 'it can be moved');
  eq(file().includes('### Two\nText\n- **Assigned:** Chat\n'), true, 'and its line stays as it is, also the upper case');
  reset(null, CHAT_CARD);
  eq([(await call('PATCH', '/api/cards/P/a%3A2', { title: 'Second', assigned: 'chat' })).status, file()], [200, CHAT_CARD.replace('### Two', '### Second').replace('** Chat', '** chat')], 'chat can be sent back in a change, and is then written as the id');
  eq([(await call('PATCH', '/api/cards/P/a%3A2', { assigned: 'code' })).status, file().includes('- **Assigned:** code\n- **Id:** a:2')], [200, true], 'and be replaced');
  reset(null);
  eq([(await call('PATCH', '/api/cards/P/a%3A1', { comment: 'Hello' }, { 'X-Wahss-Client': 'chat' })).status, [...file().matchAll(/^> - \*\*\S+ \S+ (\S+):/gm)].map(m => m[1])], [200, ['chat']], 'the MCP server signs as chat, also when nobody has added it');
  eq([(await wahss('team', 'add', 'person', 'Chat')).code, saved()], [1, 'none'], 'I7: a person cannot be chat');
  eq([(await wahss('team', 'add', 'agent', 'Chat')).out, (await wahss('team', 'add', 'agent', 'Design')).out], ['added\tchat\tagent\tChat\n', 'added\tdesign\tagent\tDesign\n'], 'they are added like everybody else');
  const HAD = [agent('chat', 'Carl'), agent('design', 'Dora')];
  reset(HAD, CHAT_CARD);
  eq((await teamOf('P')).slice(2), HAD.map(m => ({ ...m, builtIn: false })), 'names from when they were built in are still there');
  eq([(await call('PATCH', '/api/cards/P/a%3A1', { assigned: 'Dora' })).status, file().includes('- **Assigned:** design\n- **Id:** a:1')], [200, true], 'and cards can be given to them by name');
  eq([(await call('DELETE', '/api/team/chat')).status, saved()], [409, HAD], 'one with a card cannot be removed');
  reset(HAD);
  eq([(await wahss('team', 'delete', 'chat')).out, (await wahss('team', 'delete', 'Dora')).out, saved()], ['deleted\tchat\n', 'deleted\tdesign\n', []], 'and without cards they can');

  // A server that has not been restarted keeps the names in each plan. Nothing but the first question
  // may reach it.
  const asked: string[] = [];
  const oldServer = createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    res.setHeader('Content-Type', 'application/json').end(JSON.stringify({ projects: [], writeFields: { 'team.create': ['kind', 'name', 'id', 'mtime'], 'team.rename': ['name', 'mtime'] }, restartCommand: 'restart me' }));
  });
  await new Promise<void>(r => { oldServer.listen(0, '127.0.0.1', () => r()); });
  try {
    for (const args of [[], ['add', 'agent', 'Grok'], ['rename', 'human', 'Bo'], ['delete', 'codex']]) {
      asked.length = 0;
      const r = await wahssAs({ WAHSS_URL: `http://127.0.0.1:${(oldServer.address() as AddressInfo).port}` }, 'team', ...args);
      eq([r.code, /older than wahss team\. Nothing was sent\. Restart it with: restart me/.test(r.err), asked], [1, true, ['GET /api/projects']], `an older server, wahss team ${args[0] ?? ''} (${r.err})`);
    }
  } finally { oldServer.close(); }

  // ── Who signs a comment ──
  const authors = () => [...file().matchAll(/^> - \*\*\S+ \S+ (\S+?)(?: \(edited \S+ \S+ (\S+)\))?:\*\*/gm)].map(m => m.slice(1).filter(Boolean).join('/'));
  for (const [as, author, what] of [
    [{}, 'code', 'no agent says who it is'],
    [{ CODEX_THREAD_ID: 't' }, 'codex', 'Codex, which is in the list'],
    [{ CODEX_THREAD_ID: 't', AI_AGENT: 'x' }, 'codex', 'AI_AGENT does not say which agent it is'],
    [{ GEMINI_CLI: '1' }, 'code', 'Gemini CLI, which is not in the list'],
    [{ CODEX_THREAD_ID: 't', CLAUDECODE: '1' }, 'code', 'one agent started by another'],
    [{ CURSOR_AGENT: '1' }, 'code', 'a variable that two agents use'],
    [{ WAHSS_AGENT: 'Codex', CLAUDECODE: '1' }, 'codex', 'WAHSS_AGENT goes first'],
    [{ WAHSS_AGENT: 'code' }, 'code', 'a built-in agent'],
    [{ WAHSS_AGENT: 'design' }, 'code', 'design, which is not in the list'],
    [{ WAHSS_AGENT: 'human' }, 'code', 'nobody signs as human'],
    [{ WAHSS_AGENT: 'kim' }, 'code', 'or as another person'],
    [{ WAHSS_AGENT: 'constructor' }, 'code', 'or as somebody who is not in the list'],
    [{ WAHSS_AGENT: '\u042e\u043b\u044f' }, 'code', 'a value that is not an id, and that a header cannot have'],
  ] as [Record<string, string>, string, string][]) {
    reset([...NAMED, person('kim', 'Kim')]);
    const r = await wahssAs(as, 'comment', 'a:1', 'Hello');
    eq([r.code, authors(), JSON.parse((await wahssAs(as, 'team', '--json')).out).signsAs], [0, [author], author], `signed ${author}: ${what} (${r.err})`);
  }
  reset(NAMED);
  eq(/signed code\. To sign as gemini: wahss team add agent NAME --id gemini/.test((await wahssAs({ GEMINI_CLI: '1' }, 'team')).err), true, 'wahss team says how an agent that is not in the list gets its name');
  reset([ROBIN, agent('code', 'Gemini')]);
  eq(/signed code\n/.test((await wahssAs({ GEMINI_CLI: '1' }, 'team')).err), true, 'and not when the only agent has a name');
  // Both have to be in the list. Otherwise the one that is not would give `code` anyway.
  reset([...NAMED, agent('gemini', 'Gemini')]);
  const signs = async (as: Record<string, string>) => JSON.parse((await wahssAs(as, 'team', '--json')).out).signsAs;
  eq([await signs({ GEMINI_CLI: '1' }), await signs({ CODEX_THREAD_ID: 't' }), await signs({ GEMINI_CLI: '1', CODEX_THREAD_ID: 't' })], ['gemini', 'codex', 'code'], 'two agents that both say who they are: neither signs');
  const comment = (headers: Record<string, string>, body: object = { comment: 'Hello' }) => call('PATCH', '/api/cards/P/a%3A1', body, headers);
  for (const [headers, author] of [[{}, 'human'], [{ 'X-Wahss-Agent': 'codex' }, 'human'], [{ 'X-Wahss-Client': 'terminal', 'X-Wahss-Agent': 'codex' }, 'terminal'], [{ 'X-Wahss-Client': 'chat', 'X-Wahss-Agent': 'codex' }, 'codex'], [{ 'X-Wahss-Client': 'chat', 'X-Wahss-Agent': 'human' }, 'chat']] as [Record<string, string>, string][]) {
    reset(NAMED);
    eq([(await comment(headers)).status, authors()], [200, [author]], `signed ${author}, by the API with ${JSON.stringify(headers)}`);
  }
  // The edit has an author of its own, and a batch signs like a command.
  reset(NAMED);
  await comment({ 'X-Wahss-Client': 'cli' });
  const { key } = (await call('GET', '/api/board/P')).body.columns[0].cards[0].comments[0];
  await comment({ 'X-Wahss-Client': 'cli', 'X-Wahss-Agent': 'codex' }, { comment: 'Hi', commentKey: key });
  eq(authors(), ['code/codex'], 'an edit is signed by the one who made it');
  reset(NAMED);
  await call('POST', '/api/apply/P', { ops: [{ op: 'edit', id: 'a:1', comment: 'Hello' }] }, { 'X-Wahss-Client': 'cli', 'X-Wahss-Agent': 'codex' });
  eq(authors(), ['codex'], 'a batch is signed too');
  // A comment that waits in the queue keeps who wrote it.
  reset(NAMED);
  const { body: { holder: again } } = await call('POST', '/api/pause/P', { ttlSeconds: 600 });
  const queued = await call('POST', '/api/apply/P', { ops: [{ op: 'edit', id: 'a:1', comment: 'Hello' }] }, { 'X-Wahss-Defer': '1', 'X-Wahss-Client': 'cli', 'X-Wahss-Agent': 'codex' });
  await call('DELETE', `/api/pause/P/${again}`);
  const written = Date.now() + 20_000;
  while (Date.now() < written && !authors().length) await new Promise(r => setTimeout(r, 50));
  eq([queued.status, authors()], [202, ['codex']], 'a queued comment is signed by the one who wrote it');

  // ── MCP ──
  reset(NAMED);
  const mcp = spawn('node', [join(ROOT, 'bin/wahss-mcp.ts')], { env: { ...env, WAHSS_AGENT: 'codex' }, stdio: ['pipe', 'pipe', 'ignore'] });
  try {
    const answers = new Map<number, (v: any) => void>();
    let buffer = '';
    mcp.stdout.on('data', d => {
      buffer += d;
      for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
        const m = JSON.parse(buffer.slice(0, at));
        buffer = buffer.slice(at + 1);
        answers.get(m.id)?.(m.result);
      }
    });
    let id = 0;
    const rpc = (method: string, params: unknown) => new Promise<any>(r => { answers.set(++id, r); mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const { structuredContent } = await rpc('tools/call', { name: 'wahssboard_list_projects', arguments: {} });
    eq([structuredContent.team, structuredContent.projects.some((p: any) => 'team' in p)], [NAMED, false], 'MCP: list_projects has the people and agents once');
    const { tools } = await rpc('tools/list', {});
    eq(tools.filter((t: any) => /team/.test(t.name)), [], 'MCP: no tool changes the list');
    for (const name of ['wahssboard_create_card', 'wahssboard_edit_card']) {
      const { type, description, enum: values } = tools.find((t: any) => t.name === name).inputSchema.properties.assigned;
      eq([type, values, /team from wahssboard_list_projects/.test(description)], ['string', undefined, true], `MCP: ${name} says where the people and agents are listed`);
    }

    const assign = async (assigned: string) => {
      reset(NAMED);
      const made = await rpc('tools/call', { name: 'wahssboard_create_card', arguments: { project: 'P', title: 'New', assigned } });
      const edited = await rpc('tools/call', { name: 'wahssboard_edit_card', arguments: { project: 'P', id: 'a:1', assigned } });
      return { made, edited, stored: [/### New\n- \*\*Assigned:\*\* (.*)\n/, /### One\nText\n- \*\*Assigned:\*\* (.*)\n/].map(re => file().match(re)?.[1]) };
    };
    for (const [value, stored] of [['human', 'human'], ['code', 'code'], ['människa', 'human'], ['codex', 'codex'], ['Codex', 'codex'], ['Robin', 'human']]) {
      const r = await assign(value);
      eq([r.made.structuredContent?.outcome, r.edited.structuredContent?.outcome, r.stored], ['written', 'written', [stored, stored]], `MCP: assigned "${value}" is stored as ${stored}`);
    }
    const [unknown, notAdded] = [await assign('stina'), await assign('chat')];
    for (const [what, r] of Object.entries({ create: unknown.made, edit: unknown.edited, 'create, chat that nobody has added,': notAdded.made })) {
      const says = r.content[0].text;
      eq([r.isError, /It should be human, code or codex\. To add somebody: wahss team add person\|agent "Name"/.test(says)], [true, true], `MCP: ${what} with somebody unknown gives the server's error (${says})`);
    }
    eq(file(), PLAN, 'MCP: and nothing is saved');
    await rpc('tools/call', { name: 'wahssboard_comment_card', arguments: { project: 'P', id: 'a:1', comment: 'Hello' } });
    eq(authors(), ['codex'], 'MCP: a comment is signed with WAHSS_AGENT');

    for (const type of ['discuss', 'design']) {
      const r = await rpc('tools/call', { name: 'wahssboard_create_card', arguments: { project: 'P', title: `To ${type}`, type } });
      eq([r.structuredContent?.outcome, file().includes(`### To ${type}\n- **Type:** ${type}\n`)], ['written', true], `MCP: a card of the type ${type}`);
      const list = await wahss('list', '--json');
      eq(JSON.stringify(JSON.parse(list.out)).includes(`"type":"${type}"`), true, `and wahss list has it: ${type}`);
    }
  } finally { mcp.kill(); }
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nteam-e2e-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
