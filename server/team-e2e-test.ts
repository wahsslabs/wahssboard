// The people and agents of a project, end to end: a real server, the real `bin/wahss`, a real MCP
// server and a real PLAN.md on disk. The rules themselves are in team-test.ts.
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

const PLAN = '# P\n\nIntro.\n\n## Backlog\n\n### One\nText\n- **Assigned:** human\n- **Id:** a:1\n\n### Two\nText\n- **Assigned:** Codex\n- **Id:** a:2\n\n## Done\n\n### Three\nText\n- **Assigned:** codex\n- **Id:** a:3\n';
const LINES = '- **Person human:** Robin\n- **Agent codex:** Codex\n';
const NAMED = PLAN.replace('Intro.\n\n', `Intro.\n\n${LINES}\n`);

const dir = mkdtempSync(join(tmpdir(), 'wahss-team-e2e-'));
const path = join(dir, 'P', 'PLAN.md');
for (const p of ['P', 'Q']) { mkdirSync(join(dir, p)); writeFileSync(join(dir, p, 'PLAN.md'), PLAN); }
writeFileSync(join(dir, 'config.json'), JSON.stringify({ projects: ['P', 'Q', 'Gone'].map(name => ({ name, path: join(dir, name, 'PLAN.md') })) }));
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
const reset = (text = PLAN) => writeFileSync(path, text);
// Without the variables that this test may inherit from an agent that runs it.
const AGENT_VARIABLES = ['CLAUDECODE', 'AI_AGENT', 'GEMINI_CLI', 'CODEX_THREAD_ID', 'CURSOR_AGENT', 'WAHSS_AGENT'];
for (const name of AGENT_VARIABLES) delete (env as Record<string, string | undefined>)[name];
const wahss = (...args: string[]) => wahssAs({}, ...args);
const wahssAs = (as: Record<string, string>, ...args: string[]) => new Promise<{ code: number | null; out: string; err: string; }>(done => {
  const child = spawn('node', [join(ROOT, 'bin/wahss'), ...args], { env: { ...env, ...as }, cwd: join(dir, 'P'), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  child.on('close', code => done({ code, out, err }));
});
const call = async (method: string, route: string, body?: unknown, headers = {}) => {
  const res = await fetch(url + route, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
};
const mtime = async () => (await call('GET', '/api/board/P')).body.mtime;

try {
  const until = Date.now() + 120_000;
  while (Date.now() < until && !(await fetch(`${url}/api/projects`).then(r => r.ok, () => false))) await new Promise(r => setTimeout(r, 50));

  // ── A new title ──
  // It is above the names in the file, so it could hide them: a comment that starts in it ends at
  // the next `-->`, or never.
  for (const [title, text, status] of [
    ['Draft <!-- ', NAMED, 400], ['Draft <!--', NAMED.replace('Intro.', 'Intro. -->'), 200],
    // Without a line break last, and with one.
    ['Draft', NAMED.trimEnd(), 200], ['Draft', NAMED, 200],
  ] as const) {
    reset(text);
    const r = await call('POST', '/api/doc-title/P', { title });
    eq([r.status, file().trimEnd()], [status, (status === 200 ? text.replace('# P', `# ${title}`) : text).trimEnd()], `the title "${title}": ${status === 200 ? 'the names can still be read' : 'it would hide the names, so nothing is saved'}`);
  }
  reset();

  // ── The commands ──
  const builtIn = await wahss('team');
  eq([builtIn.code, builtIn.out], [0, 'human\tperson\t-\t1 card\ncode\tagent\t-\t0 cards\nchat\tagent\t-\t0 cards\ndesign\tagent\t-\t0 cards\n'], 'wahss team, without a list');
  eq(/signed code/.test(builtIn.err), true, 'wahss team says how comments are signed');
  eq(file(), PLAN, 'wahss team saves nothing');
  eq((await wahss('team', 'rename', 'human', 'Robin')).out, 'renamed\thuman\t→ Robin\n', 'wahss team rename');
  const taken = await wahss('team', 'add', 'agent', 'Codex');
  eq([taken.code, /2 cards are already assigned to "codex"[^]*--id codex/.test(taken.err)], [1, true], `wahss team add, when cards already have the id (${taken.err})`);
  eq((await wahss('team', 'add', 'agent', 'Codex', '--id', 'codex')).out, 'added\tcodex\tagent\tCodex\n', 'wahss team add');
  eq(file(), NAMED, 'the file has the two lines, and nothing else is changed');
  eq((await wahss('team')).out, 'human\tperson\tRobin\t1 card\ncode\tagent\t-\t0 cards\nchat\tagent\t-\t0 cards\ndesign\tagent\t-\t0 cards\ncodex\tagent\tCodex\t1 card\n', 'wahss team counts the cards outside Done, also one with the name');
  eq(JSON.parse((await wahss('team', '--json')).out), { project: 'P', team: [{ id: 'human', kind: 'person', name: 'Robin', cards: 1 }, ...['code', 'chat', 'design'].map(id => ({ id, kind: 'agent', name: null, cards: 0 })), { id: 'codex', kind: 'agent', name: 'Codex', cards: 1 }], signsAs: 'code' }, 'wahss team --json');
  await wahss('team', 'add', 'person', 'Søren', '--id', 'soren');
  eq(file().includes('- **Agent codex:** Codex\n- **Person soren:** Søren\n\n## Backlog'), true, 'wahss team add --id, last in the list');
  eq((await wahss('team', 'delete', 'SØREN')).out, 'deleted\tsoren\n', 'wahss team delete, by name');

  const made = await wahss('add', 'New', '--assigned', 'CODEX');
  eq([made.code, /### New\n- \*\*Assigned:\*\* codex\n/.test(file())], [0, true], 'wahss add --assigned takes the name and stores the id');
  reset(NAMED);
  eq([(await wahss('edit', 'a:2', '--assigned', 'robin')).code, file()], [0, NAMED.replace('- **Assigned:** Codex', '- **Assigned:** human')], 'wahss edit --assigned does too');
  reset(NAMED);
  const batch = await call('POST', '/api/apply/P', { ops: [{ op: 'add', title: 'B', assigned: 'Robin' }, { op: 'edit', id: 'a:1', assigned: 'Codex' }] });
  eq([batch.status, file().includes('### B\n- **Assigned:** human\n'), file().includes('### One\nText\n- **Assigned:** codex\n')], [200, true, true], 'so does a batch');

  // Cards that already have the name by hand.
  const byHand = PLAN.replace('codex', 'robin').replace('Codex', 'Robin');
  reset(byHand);
  const took = await wahss('team', 'rename', 'human', 'Robin');
  eq([took.code, took.out, /now belong to human \(Robin\): 1 outside Done, 1 in Done/.test(took.err)], [0, 'renamed\thuman\t→ Robin\n', true], `wahss team rename says how many cards had the name (${took.err})`);
  eq((await wahss('team', 'rename', 'human', 'Bo')).code, 1, 'CONTROL and then the card with only the name stops the next one');
  eq((await wahss('team', 'rename', 'code', 'Kodaren')).err, '', 'CONTROL nothing is said when no card had it');
  reset(byHand);
  eq((await call('PATCH', '/api/team/P/human', { name: 'Robin' })).body.gained, { open: 1, done: 1 }, 'and so does the API');

  // What is refused saves nothing, and says why.
  reset(NAMED);
  for (const [args, says] of [
    [['team', 'delete', 'codex'], /1 card outside Done: "Two" \(a:2\) in backlog/], [['team', 'delete', 'code'], /has no name to delete/], [['team', 'add', 'Codex'], /team add person\|agent "Name"/], [['team', 'add', 'Codex', 'agent'], /team add person\|agent "Name"/],
    [['team', 'add', 'agent', 'Søren'], /--id/], [['team', 'add', 'agent', 'Codex', '--id'], /--id needs a value/], [['team', 'add', 'agent', 'X', '--id', ''], /--id needs a value/], [['team', 'add', 'person', 'Kim', 'Berg'], /Put the name in quotation marks/],
    [['team', 'rename', 'codex'], /team rename WHO/], [['team', 'rename', 'stina', 'X'], /nobody called "stina"/], [['team', 'delete'], /team delete WHO/], [['team', 'remove', 'codex'], /wahss team delete/], [['team', 'remove'], /wahss team delete/],
    [['team', 'add', 'agent', 'Grok', '--dry-run'], /It has no preview/], [['team', 'delete', 'codex', '--dry-run'], /It has no preview/], [['add', 'X', '--assigned', 'stina'], /It should be human, code, chat, design or codex\. To add somebody: wahss team add/],
  ] as [string[], RegExp][]) {
    const r = await wahss(...args);
    eq([r.code, says.test(r.err), file() === NAMED], [1, true, true], `refused: wahss ${args.join(' ')} (${r.err})`);
  }

  // ── The API ──
  const board = (await call('GET', '/api/board/P')).body;
  eq(board.team, [{ id: 'human', kind: 'person', name: 'Robin', builtIn: true }, ...['code', 'chat', 'design'].map(id => ({ id, kind: 'agent', name: null, builtIn: true })), { id: 'codex', kind: 'agent', name: 'Codex', builtIn: false }], 'GET /api/board has everybody');
  eq('agents' in board, false, 'GET /api/board has one list, and no names from config.json');
  eq((await call('GET', '/api/projects')).body.projects.map((p: any) => [p.name, p.team]), [['P', [{ id: 'human', kind: 'person', name: 'Robin' }, { id: 'codex', kind: 'agent', name: 'Codex' }]], ['Q', []], ['Gone', null]], 'GET /api/projects has the ones that stand in the file');
  const old = await mtime();
  const answer = await call('POST', '/api/team/P', { kind: 'person', name: 'Kim', mtime: old });
  eq([answer.status, answer.body.member, answer.body.team.length, answer.body.columns.length, answer.body.mtime > old], [200, { id: 'kim', kind: 'person', name: 'Kim', builtIn: false }, 6, 2, true], 'POST /api/team answers with the new one, the list and the columns');
  for (const [method, route, body] of [['POST', '/api/team/P', { kind: 'agent', name: 'Late', mtime: old }], ['PATCH', '/api/team/P/kim', { name: 'Late', mtime: old }]] as const) {
    const before = file();
    const r = await call(method, route, body);
    eq([r.status, typeof r.body.diskMtime, file() === before], [409, 'number', true], `${method} with an older mtime is refused`);
  }
  eq((await call('PATCH', `/api/team/P/${encodeURIComponent('Kim')}`, { name: 'Kim Berg' })).body.member?.name, 'Kim Berg', 'PATCH /api/team/P/:id takes the name too');
  eq([(await call('DELETE', '/api/team/P/kim')).status, file()], [200, NAMED], 'DELETE /api/team/P/:id, and the file is as before');
  const blocked = await call('DELETE', '/api/team/P/codex');
  eq([blocked.status, blocked.body.cards, file()], [409, [{ id: 'a:2', title: 'Two', column: 'backlog' }], NAMED], 'DELETE lists the cards that stop it');
  eq([blocked.body.code, blocked.body.params], ['team-has-cards', { id: 'codex', who: 'Codex', count: 1, cards: 'Two' }], 'and a code and the values, for the text on the board');
  eq([(await call('POST', '/api/team/Nope', { kind: 'agent', name: 'X' })).status, (await call('DELETE', '/api/team/P/constructor')).status], [404, 404], 'a project and a person that do not exist');
  // `id` is a field here. A client that sends a card back with its id must not be refused for it.
  eq((await call('PATCH', '/api/cards/P/a%3A1', { id: 'a:1', title: 'Uno' })).status, 200, 'PATCH /api/cards still takes a card with its id');

  // A paused project. The CLI waits, so the API is asked.
  reset(NAMED);
  const { body: { holder } } = await call('POST', '/api/pause/P', { ttlSeconds: 600 });
  const paused = [await call('POST', '/api/team/P', { kind: 'agent', name: 'X' }), await call('PATCH', '/api/team/P/human', { name: 'X' }), await call('DELETE', '/api/team/P/human')];
  // A batch waits in the queue, and the list may be older while the commit runs.
  const defer = (ops: unknown[]) => call('POST', '/api/apply/P', { ops }, { 'X-Wahss-Defer': '1', 'X-Wahss-Client': 'chat' });
  for (const [op, assigned, waits] of [[{ op: 'add', title: 'Q' }, 'stina', true], [{ op: 'edit', id: 'a:1' }, 'stina', true], [{ op: 'edit', id: 'a:1' }, 5, false]] as const) {
    const r = await defer([{ ...op, assigned }]);
    eq([r.status, /the file may be an older version meanwhile\. Try again after/.test(r.body.error)], [400, waits], `during a commit, ${op.op} with ${assigned}: ${r.body.error}`);
  }
  await call('DELETE', `/api/pause/P/${holder}`);
  eq([paused.map(r => [r.status, r.body.pause?.project]), file()], [Array(3).fill([423, 'P']), NAMED], 'nothing is written while the project commits');

  // Two of the ways that a file can be wrong.
  reset(NAMED.replace('Intro.', '<!-- Intro.'));
  const open = await wahss('team', 'add', 'agent', 'Grok');
  eq([open.code, /HTML comment that is never closed/.test(open.err), file()], [1, true, NAMED.replace('Intro.', '<!-- Intro.')], 'a header where the line would be hidden');
  reset(NAMED.replace('- **Agent codex:** Codex\n', '- **Agent codex:** Codex\n- **Agent codex:** Codex 2\n- **Agent Bot:** x\n'));
  const repair = await wahss('repair');
  eq([/structure\tline 6\t.*\tLine 7 has the same id/.test(repair.out), /structure\tline 8\t.*not read as one/.test(repair.out)], [true, true], `wahss repair mentions them (${repair.out})`);

  // Without the line break at the end, and with Windows line endings.
  reset(PLAN.trimEnd());
  eq([(await wahss('team', 'add', 'agent', 'Grok')).code, file()], [0, PLAN.replace('Intro.\n\n', 'Intro.\n\n- **Agent grok:** Grok\n\n')], 'a file without a line break at the end');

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
    [{ WAHSS_AGENT: 'design' }, 'design', 'a built-in agent'],
    [{ WAHSS_AGENT: 'human' }, 'code', 'nobody signs as human'],
    [{ WAHSS_AGENT: 'kim' }, 'code', 'or as another person'],
    [{ WAHSS_AGENT: 'constructor' }, 'code', 'or as somebody who is not in the list'],
    [{ WAHSS_AGENT: '\u042e\u043b\u044f' }, 'code', 'a value that is not an id, and that a header cannot have'],
  ] as [Record<string, string>, string, string][]) {
    reset(NAMED.replace('- **Agent codex:** Codex\n', '- **Agent codex:** Codex\n- **Person kim:** Kim\n'));
    const r = await wahssAs(as, 'comment', 'a:1', 'Hello');
    eq([r.code, authors(), JSON.parse((await wahssAs(as, 'team', '--json')).out).signsAs], [0, [author], author], `signed ${author}: ${what} (${r.err})`);
  }
  reset(NAMED);
  eq(/signed code\. To sign as gemini: wahss team add agent NAME --id gemini/.test((await wahssAs({ GEMINI_CLI: '1' }, 'team')).err), true, 'wahss team says how an agent that is not in the list gets its name');
  reset(NAMED.replace('- **Agent codex:** Codex', '- **Agent code:** Gemini'));
  eq(/signed code\n/.test((await wahssAs({ GEMINI_CLI: '1' }, 'team')).err), true, 'and not when the only agent has a name');
  // Both have to be in the list. Otherwise the one that is not would give `code` anyway.
  reset(NAMED.replace('- **Agent codex:** Codex\n', '- **Agent codex:** Codex\n- **Agent gemini:** Gemini\n'));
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
    const { structuredContent: { projects } } = await rpc('tools/call', { name: 'wahssboard_list_projects', arguments: {} });
    eq(projects.map((p: any) => [p.name, p.team ?? 'none']), [['P', [{ id: 'human', kind: 'person', name: 'Robin' }, { id: 'codex', kind: 'agent', name: 'Codex' }]], ['Q', 'none'], ['Gone', 'none']], 'MCP: list_projects has the people and agents');
    const { tools } = await rpc('tools/list', {});
    eq(tools.filter((t: any) => /team/.test(t.name)), [], 'MCP: no tool changes the list');
    for (const name of ['wahssboard_create_card', 'wahssboard_edit_card']) {
      const { type, description, enum: values } = tools.find((t: any) => t.name === name).inputSchema.properties.assigned;
      eq([type, values, /team from wahssboard_list_projects/.test(description)], ['string', undefined, true], `MCP: ${name} says where the people and agents are listed`);
    }

    // The first five are all that a client can send while it keeps the older schema, an enum.
    const assign = async (assigned: string) => {
      reset(NAMED);
      const made = await rpc('tools/call', { name: 'wahssboard_create_card', arguments: { project: 'P', title: 'New', assigned } });
      const edited = await rpc('tools/call', { name: 'wahssboard_edit_card', arguments: { project: 'P', id: 'a:1', assigned } });
      return { made, edited, stored: [/### New\n- \*\*Assigned:\*\* (.*)\n/, /### One\nText\n- \*\*Assigned:\*\* (.*)\n/].map(re => file().match(re)?.[1]) };
    };
    for (const [value, stored] of [['human', 'human'], ['code', 'code'], ['chat', 'chat'], ['design', 'design'], ['människa', 'human'], ['codex', 'codex'], ['Codex', 'codex'], ['Robin', 'human']]) {
      const r = await assign(value);
      eq([r.made.structuredContent?.outcome, r.edited.structuredContent?.outcome, r.stored], ['written', 'written', [stored, stored]], `MCP: assigned "${value}" is stored as ${stored}`);
    }
    const { made, edited } = await assign('stina');
    for (const [what, r] of Object.entries({ create: made, edit: edited })) {
      const says = r.content[0].text;
      eq([r.isError, /It should be human, code, chat, design or codex\. To add somebody: wahss team add person\|agent "Name"/.test(says)], [true, true], `MCP: ${what} with somebody unknown gives the server's error (${says})`);
    }
    eq(file(), NAMED, 'MCP: and nothing is saved');
    await rpc('tools/call', { name: 'wahssboard_comment_card', arguments: { project: 'P', id: 'a:1', comment: 'Hello' } });
    eq(authors(), ['codex'], 'MCP: a comment is signed with WAHSS_AGENT');
  } finally { mcp.kill(); }
} finally {
  server.kill();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nteam-e2e-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
