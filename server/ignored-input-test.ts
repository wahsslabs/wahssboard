// Nothing that somebody sends is dropped without a word: `wahss add "Title" --markdown "text"`
// and POST /api/cards with `markdown` made a card without the text and said that it worked.
//
// Four lists say what is taken: COMMAND_FLAGS (the options of each command), WRITE_FIELDS (the
// fields of each endpoint), APPLY_OP_FIELDS (the operations of a batch) and TOOL_INPUTS (the MCP
// tools). The test goes through all of them, against a real server and the real `bin/wahss`:
//
//   1. What is in a list makes a difference: a call with it and one without give different
//      results. A new option or field needs a line in the samples below, or the test fails.
//   2. What is only in the list of another command, endpoint or operation is refused, and the file
//      is untouched. Commands that only read say so and go on.
//   3. Every option that bin/wahss.ts reads or names in its help is in COMMAND_FLAGS.
//   4. An option that no command has, and an argument too many, are refused in the same way.
//
// Starting `wahss` is what takes time, so the commands run in five queues, each with a project and
// a folder of its own.
//
// What is expected is written out here, in OPTIONS, READING and LET_THROUGH, and never taken from
// the lists that the test guards: a command that was moved to the reading ones by mistake would
// otherwise pass.

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { APPLY_OP_FIELDS } from './apply.ts';
import { FLAG_ALIASES, WRITE_FIELDS } from './write-fields.ts';
import { COMMAND_FLAGS, HARMLESS, ONLY_WARN, unusedInput } from '../bin/lib/command-flags.ts';
import { TOOL_INPUTS, buildAddOp, buildChecklistOp, buildCommentOp, buildEditOp, buildHeaderOp, buildMoveOp } from '../bin/lib/mcp-tools.ts';

const ROOT = resolve(import.meta.dirname, '..');
let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}
function truthy(v: unknown, label: string) {
  if (v) passed++; else { failed++; console.log(`FAIL  ${label}  (got ${JSON.stringify(v)})`); }
}

const [CARD, HEAD, UNDER] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
const id = (n: string) => `- **Id:** ${n}`;
const PLAN = ['# P – Plan', '', '## Backlog', '', '### Alpha', 'text', '', '- [ ] open step', '- [x] done step', '',
  '- **Planned:** 2020-01-01', id(CARD), '', '> - **2026-01-01 10:00 code:** first', '',
  '### Section A', id(HEAD), '', '### Under it', 'u', id(UNDER), '', '## Doing', '', '### Busy', '`src/lib/busy.ts` and `src/lib/queue.ts`', id('44444444-4444-4444-8444-444444444444'), '',
  '## Own', '', '## Review', '', '## Done', ''].join('\n');
// More than Done keeps, and a card without an id.
const FULL = PLAN + Array.from({ length: 45 }, (_, i) => `\n### Closed ${i}\nc\n${id(`55555555-5555-4555-8555-5555555555${10 + i}`)}\n`).join('');
const NO_ID = PLAN.replace(`${id(CARD)}\n`, '');
const ARCHIVE = '# P – Archive\n\n## 2020-01\n\n### Alpha of old\nx\n';

const dir = mkdtempSync(join(tmpdir(), 'wahss-ignored-'));
const textFile = join(dir, 'text.txt'), opsFile = join(dir, 'ops.json');
const QUEUES = ['P', 'P2', 'P3', 'P4', 'P5'];
for (const p of [...QUEUES, 'Q', 'a/new', 'b/new']) mkdirSync(join(dir, p), { recursive: true });
writeFileSync(join(dir, 'Q', 'PLAN.md'), PLAN.replaceAll('1111', '9999'));
writeFileSync(textFile, 'from a file');
const CONFIG = join(dir, 'config.json');
// Without a name for anybody.
const NOBODY = JSON.stringify({ projects: [...QUEUES.map(name => ({ name, path: join(dir, name, 'PLAN.md') })), { name: 'Q', path: join(dir, 'Q', 'PLAN.md') }] });
const SOMEBODY = JSON.stringify({ ...JSON.parse(NOBODY), team: [{ id: 'codex', kind: 'agent', name: 'Codex' }] });
writeFileSync(CONFIG, NOBODY);

const port = await new Promise<number>(r => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1', () => { const p = (probe.address() as AddressInfo).port; probe.close(() => r(p)); });
});
const url = `http://127.0.0.1:${port}`;
const env = { ...process.env, HOME: dir, WAHSS_URL: url };
const server = spawn('node', [join(ROOT, 'server/index.ts')], {
  env: { ...env, PORT: String(port), WAHSS_CONFIG: CONFIG, WAHSS_STATE_DIR: join(dir, 'logs'), XPC_SERVICE_NAME: '' }, stdio: 'ignore',
});

// Without what differs between two equal runs: made ids, and times (a time ahead is kept roughly).
const KNOWN = new Set([...FULL.matchAll(/[0-9a-f]{8}-[0-9a-f-]{27}/g)].map(m => m[0]));
const plain = (v: unknown) => JSON.stringify(v)
  .replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, x => (KNOWN.has(x) ? x : 'ID'))
  .replace(/lock_\w+|cli@\d+|"holder":"[0-9a-f]{24}"/g, 'X')
  .replace(/\b20\d\d-\d\d-\d\d \d\d:\d\d/g, 'TIME')
  .replace(/\b\d{13}(\.\d+)?\b/g, x => `T${Math.round((Number(x) - Date.now()) / 100_000)}`);

async function send(method: string, path: string, body: unknown, headers = {}) {
  const res = await fetch(url + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() as any };
}
// The people and agents are in config.json, so nothing in a project puts them back.
const sendTeam: typeof send = (...args) => { writeFileSync(CONFIG, NOBODY); return send(...args); };
// One project, with a folder and a lock of its own.
function place(name: string) {
  const folder = join(dir, name), lockFile = join(dir, `lock-${name}.json`);
  const paths = ['PLAN.md', 'PLAN-ARCHIVE.md'].map(f => join(folder, f));
  const reset = (plan = PLAN) => { writeFileSync(paths[0], plan); writeFileSync(paths[1], ARCHIVE); };
  const files = () => paths.map(p => readFileSync(p, 'utf8'));
  const locks = async () => (await (await fetch(`${url}/api/locks/${name}`)).json() as any).locks;
  const free = async () => {
    for (const l of await locks()) await fetch(`${url}/api/lock/${l.lockId}`, { method: 'DELETE' });
    await fetch(`${url}/api/pause/${name}`, { method: 'DELETE' });
    rmSync(lockFile, { force: true });
  };
  const wahss = (args: string[], cwd = folder) => new Promise<{ code: number | null; out: string; err: string; }>(done => {
    const child = spawn('node', [join(ROOT, 'bin/wahss'), ...args], { env: { ...env, WAHSS_LOCK_FILE: lockFile }, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('close', code => done({ code, out, err }));
  });
  reset();
  return { name, reset, files, locks, free, wahss };
}
type Place = ReturnType<typeof place>;
const places = QUEUES.map(place);
const { reset, files, locks, free, wahss } = places[0];

try {
  const until = Date.now() + 60_000;
  while (Date.now() < until && !(await fetch(`${url}/api/projects`).then(r => r.ok, () => false))) await new Promise(r => setTimeout(r, 50));
  const card = (await (await fetch(`${url}/api/cards/P/${CARD}`)).json()) as any;
  const [OPEN, TICKED] = card.checklist.map((i: any) => i.key);
  const COMMENT = card.comments[0].key, KEY = card.markdownKey;
  const ALPHA = card.id;

  // ── The options of the commands ──
  //
  // `base` is a command that works. A sample is the value of the option, or both commands.
  type Pair = { base: string[]; with: string[]; plan?: string; before?: (project: string) => Promise<unknown>; cwd?: [string, string]; };
  const FIELD_VALUES = { type: 'bug', value: 'high', size: 'M', planned: '2030-01-02', assigned: 'code' };
  const noText = (...args: string[]) => ({ base: args.slice(0, 2), with: args });
  writeFileSync(opsFile, JSON.stringify([{ op: 'delete', id: ALPHA }]));
  const OPTIONS: Record<string, { base: string[]; samples: Record<string, string | true | Pair>; }> = {
    add: { base: ['add', 'New'], samples: {
      title: { base: ['add'], with: ['add', '--title', 'New'] }, body: 'some text', 'body-file': textFile, ...FIELD_VALUES,
      column: 'doing', position: 'first', section: 'Section A',
    } },
    related: { base: ['related', 'Busy'], samples: { body: '`src/lib/busy.ts` and `src/lib/queue.ts`' } },
    move: { base: ['move', ALPHA, 'doing'], samples: {
      column: { base: ['move', ALPHA], with: ['move', ALPHA, '--column', 'doing'] }, position: 'last',
      section: { base: ['move', ALPHA, 'backlog'], with: ['move', ALPHA, 'backlog', '--section', 'Section A'] },
      'with-cards': { base: ['move', HEAD, 'doing'], with: ['move', HEAD, 'doing', '--with-cards'] },
    } },
    edit: { base: ['edit', ALPHA, '--title', 'Beta'], samples: {
      title: 'Gamma', body: 'x', 'body-file': textFile, 'prepend-body': 'x', 'prepend-body-file': textFile, 'append-body': 'x', 'append-body-file': textFile,
      markdown: { base: ['edit', ALPHA, '--title', 'Beta'], with: ['edit', ALPHA, '--title', 'Beta', '--markdown', 'x', '--markdown-key', KEY] },
      'markdown-file': { base: ['edit', ALPHA, '--title', 'Beta'], with: ['edit', ALPHA, '--title', 'Beta', '--markdown-file', textFile, '--markdown-key', KEY] },
      'markdown-key': { base: ['edit', ALPHA, '--markdown', 'x'], with: ['edit', ALPHA, '--markdown', 'x', '--markdown-key', KEY] },
      ...FIELD_VALUES, column: 'doing', position: 'last', section: 'Section A',
      'with-cards': { base: ['edit', HEAD, '--column', 'doing'], with: ['edit', HEAD, '--column', 'doing', '--with-cards'] },
    } },
    comment: { base: ['comment', ALPHA, 'new'], samples: {
      file: noText('comment', ALPHA, '--file', textFile), edit: COMMENT, delete: noText('comment', ALPHA, '--delete', COMMENT),
    } },
    checklist: { base: ['checklist', ALPHA, 'new'], samples: {
      done: noText('checklist', ALPHA, '--done', OPEN), undone: noText('checklist', ALPHA, '--undone', TICKED),
      edit: OPEN, delete: noText('checklist', ALPHA, '--delete', OPEN),
    } },
    archive: { base: ['archive', ALPHA], samples: {} },
    delete: { base: ['delete', ALPHA], samples: {} },
    apply: { base: ['apply', opsFile], samples: { check: true } },
    list: { base: ['list'], samples: { column: 'doing', archive: true, due: true } },
    search: { base: ['search', 'Alpha'], samples: { 'all-projects': true, archive: true } },
    show: { base: ['show', ALPHA], samples: {} },
    history: { base: ['history'], samples: { since: '2099-01-01' } },
    projects: { base: ['projects'], samples: {} },
    'header add': { base: ['header', 'add', 'H', '--column', 'backlog'], samples: {
      column: { base: ['header', 'add', 'H'], with: ['header', 'add', 'H', '--column', 'backlog'] }, position: 'first',
    } },
    init: { base: ['init', 'extra'], samples: { name: { base: ['init'], with: ['init', '--name', 'Chosen'], cwd: ['a/new', 'b/new'] } } },
    'doc-title': { base: ['doc-title', 'N'], samples: { archive: true } },
    pause: { base: ['pause'], samples: { ttl: '5' } },
    resume: { base: ['resume'], samples: { all: { base: ['resume'], with: ['resume', '--all'], before: project => send('POST', `/api/pause/${project}`, {}) } } },
    repair: { base: ['repair'], samples: { write: { base: ['repair'], with: ['repair', '--write'], plan: NO_ID } } },
    'prune-archive': { base: ['prune-archive'], samples: { write: true } },
    'column add': { base: ['column', 'add', 'New'], samples: { before: 'doing' } },
    'column rename': { base: ['column', 'rename', 'own', 'Mine'], samples: {} },
    'column delete': { base: ['column', 'delete', 'own'], samples: {} },
    team: { base: ['team'], samples: {} },
    'team add': { base: ['team', 'add', 'agent', 'Codex'], samples: { id: 'codex-2' } },
    'team rename': { base: ['team', 'rename', 'human', 'Robin'], samples: {} },
    'team delete': { base: ['team', 'delete', 'human'], samples: {
      'give-to': { base: ['team', 'delete', 'codex'], with: ['team', 'delete', 'codex', '--give-to', 'code'], plan: PLAN.replace('- **Planned:**', '- **Assigned:** codex\n- **Planned:**'), before: async () => writeFileSync(CONFIG, SOMEBODY) },
    } },
    begin: { base: ['begin', ALPHA], samples: { reason: 'why', ttl: '900', locker: 'me' } },
    end: { base: ['end'], samples: {} },
  };
  eq(Object.keys(OPTIONS).sort(), Object.keys(COMMAND_FLAGS).sort(), 'every command in COMMAND_FLAGS has a sample');
  const READING = ['related', 'list', 'search', 'show', 'history', 'projects', 'pause', 'resume', 'end'];
  const LET_THROUGH = ['project', 'json', 'no-related', 'write', 'yes'];
  eq([ONLY_WARN, HARMLESS], [READING, LET_THROUGH], 'the commands that only warn, and the options that are let through');
  // These save only with --write, and only warn without it.
  const PREVIEWS = ['repair', 'prune-archive'];
  const ALL_FLAGS = [...new Set(Object.values(OPTIONS).flatMap(o => Object.keys(o.samples)))];

  const run = async ({ reset, files, locks, free, wahss, name }: Place, args: string[], { plan, before }: Pair, cwd?: string) => {
    await free();
    reset(plan);
    if (args[0] === 'team') writeFileSync(CONFIG, NOBODY);
    await before?.(name);
    const { code, out } = await wahss(args, cwd && join(dir, cwd));
    return plain([code, out.replaceAll('b/new', 'a/new'), files(), await locks()]);
  };
  const results = new Map<string, string>();
  const tryCommand = async (at: Place, command: string) => {
    const { reset, files, locks, free, wahss } = at;
    const flags = COMMAND_FLAGS[command];
    const { base, samples } = OPTIONS[command] ?? { base: [], samples: {} };
    eq(Object.keys(samples).sort(), [...flags].sort(), `wahss ${command}: every option has a sample`);
    for (const flag of flags) {
      const s = samples[flag];
      if (s === undefined) continue;
      const pair: Pair = typeof s === 'object' ? s : { base, with: [...base, ...(s === true ? [`--${flag}`] : [`--${flag}`, s])] };
      const key = JSON.stringify([pair.base, pair.plan, pair.cwd]);
      let without = results.get(key);
      if (without === undefined) {
        without = await run(at, pair.base, pair, pair.cwd?.[0]);
        results.set(key, without);
        // Otherwise the comparison below would say nothing.
        if (!pair.cwd) eq(await run(at, pair.base, pair), without, `the same command twice gives the same result: wahss ${pair.base.join(' ')}`);
      }
      truthy(await run(at, pair.with, pair, pair.cwd?.[1]) !== without, `wahss ${command} --${flag} makes a difference`);
    }

    // Every option of the other commands at once.
    const others = ALL_FLAGS.filter(f => !Object.hasOwn(samples, f) && !LET_THROUGH.includes(f) && f !== 'check');
    const writing = PREVIEWS.includes(command) ? [...base, '--write'] : base;
    await free();
    reset();
    const r = await wahss([...writing, ...others.map(f => `--${f}=x`)]);
    if (command !== 'apply') eq(others.filter(f => !new RegExp(`does not use .*--${f}[,.]`).test(r.err)), [], `wahss ${command} names every option it does not use`);
    if (READING.includes(command)) truthy(r.code === 0 && !/Nothing was saved/.test(r.err), `wahss ${command} goes on (${r.code} ${r.err})`);
    else eq([r.code, /Nothing was saved/.test(r.err)], [1, true], `wahss ${command} refuses them (${r.err})`);
    eq([files(), await locks()], [[PLAN, ARCHIVE], []], `... and saves nothing: wahss ${command}`);

    // What no command has, and a word too many.
    const asked = [[['--nosuchoption', 'x'], /has no option --nosuchoption|unknown option --nosuchoption/], [['--dry-run'], /preview|Without --write|--check/], [['more', 'words'], /more|takes no (argument|value)/]] as [string[], RegExp][];
    await free();
    await Promise.all(asked.filter(([more]) => command !== 'search' || more[0] !== 'more').map(async ([more, says]) => {
      const { code, err } = await wahss([...writing, ...more]);
      eq([code, says.test(err)], [READING.includes(command) ? 0 : 1, true], `wahss ${command} with ${more.join(' ')} (${err})`);
    }));
    eq([files(), await locks()], [[PLAN, ARCHIVE], []], `... and saves nothing: wahss ${command}`);
    if (!PREVIEWS.includes(command)) return;
    const shown = await wahss([command, '--dry-run']);
    eq([shown.code, /Without --write/.test(shown.err), files()], [0, true, [PLAN, ARCHIVE]], `wahss ${command} --dry-run shows what it would do, as without the option`);
  };
  // These answer with what the server has of all projects, or change its file.
  const TOGETHER = ['init', 'history', 'projects', ...Object.keys(COMMAND_FLAGS).filter(c => c.startsWith('team'))];
  const waiting = Object.keys(COMMAND_FLAGS).filter(c => !TOGETHER.includes(c));
  // The ones with the most options first, so that the queues end at about the same time.
  waiting.sort((a, b) => COMMAND_FLAGS[b].length - COMMAND_FLAGS[a].length);
  await Promise.all(places.map(async (at, i) => {
    const queue = i === 0 ? TOGETHER : waiting;
    for (let c = queue.shift(); c !== undefined; c = queue.shift()) await tryCommand(at, c);
    await at.free();
    at.reset();
  }));

  // What works and loses nothing still works.
  const working = [['add', 'X', '--json', '--no-related'], ['add', 'X', '--append-body', ''], ['edit', ALPHA, '--size', '', '--write'],
    ['delete', ALPHA, '--yes'], ['add', 'X', '--titel', 'X'], ['edit', ALPHA, '--V\u00e4rde', 'high'], ['edit', ALPHA, '--Va\u0308rde', 'low'], ['archive', ALPHA, ''],
    ['edit', HEAD, '--title', 'S', '--title', 'S'], ['list', '--project', 'Q', '--project', 'P'], ['add', '--no-related', '2030'], ['comment', ALPHA, '--', '--x']];
  await Promise.all(places.map(async at => {
    for (let args = working.shift(); args !== undefined; args = working.shift()) {
      const r = await at.wahss(args);
      eq(r.code, 0, `wahss ${args.join(' ')} still works (${r.err})`);
      at.reset();
    }
  }));
  // What the parser has to notice, by the real command.
  await Promise.all(([
    [['checklist', ALPHA, '--done', OPEN, '--done', TICKED], '--done is there more than once'],
    [['edit', ALPHA, '--value', 'high', '--prio', 'low'], '--value is there more than once'],
    [['add', '--', '--verbose x', '--project', 'Q'], 'Options go before the lone --.'],
    [['add', '--title', '--x'], 'If that is the value of --title, write --title=--x.'],
    [['edit', ALPHA, '--body', '--a b'], 'Write --body="--a b".'],
    [['comment', ALPHA, '--a b'], 'wahss comment CARD-ID -- "--a b"'],
    [['edit', ALPHA, '--size', 'M', '--wait', '30'], '--wait takes no value.'],
    [['delete', '--wait', '30', ALPHA], '--wait takes no value.'],
    [['repair', '--write', 'yes'], '--write takes no value.'],
    [['apply', opsFile, '--force', 'yes'], '--force takes no value.'],
    [['edit', HEAD, '--with-cards'], 'nothing to change'],
  ] as [string[], string][]).map(async ([args, says], i) => {
    const r = await places[i % 5].wahss(args);
    eq([r.code, r.err.includes(says)], [1, true], `wahss ${args.join(' ')}: ${says} (${r.err})`);
  }));
  for (const at of places) eq(at.files(), [PLAN, ARCHIVE], `${at.name}: nothing was saved by them`);

  // The advice. Each of these left something out, and said that all went well.
  for (const [args, opts, says] of [
    [['add', 'X'], { markdown: 'x' }, 'Use --body for the text of a new card.'],
    [['add', 'X'], { 'markdown-file': 'x' }, 'Use --body-file for the text of a new card.'],
    [['move', ALPHA, 'doing'], { body: 'why' }, '--body is for wahss add, wahss related, wahss edit.'],
    [['add', 'T'], { bdy: 'text' }, 'no option --bdy. Did you mean --body?'],
    [['add', 'T'], { Body: 'x' }, 'Did you mean --body?'],
    [['add', 'T'], { xyz: '1' }, /has no option --xyz\.$/],
    [['add', 'Fixa', 'felet', 'i', 'X'], {}, 'Put the title in quotation marks.'],
    [['add', 'Dry', 'run', 'n'], {}, 'Put the title in quotation marks.'],
    [['edit', ALPHA], { title: 'B', comment: 'x' }, 'There is a command for that: wahss comment.'],
    [['edit', ALPHA], { appendBody: 'x' }, 'Did you mean --append-body?'],
    [['edit', ALPHA], { prepend: 'x' }, 'Did you mean --prepend-body?'],
    [['edit', ALPHA], { priority: 'high' }, 'Did you mean --value?'],
    [['edit', ALPHA, 'New title'], { size: 'M' }, 'A new title goes in --title'],
    [['move', ALPHA, 'doing'], { index: '2' }, 'Did you mean --position?'],
    [['move', ALPHA, 'doing', 'first'], {}, 'The place goes in --position'],
    [['delete'], { 'dry-run': ALPHA }, 'It has no preview.'],
    [['delete', ALPHA], { dryrun: true }, 'It has no preview.'],
    [['repair'], { dryrun: true, write: true }, 'Without --write it only shows'],
    [['delete', ALPHA, '-n'], {}, 'It has no preview.'],
    [['delete', '-n', ALPHA], {}, 'It has no preview.'],
    [['add'], { 'dry-run': 'T' }, 'It has no preview.'],
    [['delete', ALPHA, '-y'], {}, /"-y"\. Options start with two hyphens\.$/],
    [['archive', ALPHA, UNDER], {}, 'It takes one card at a time.'],
    [['column', 'delete', 'own', 'doing'], {}, 'It takes one column at a time.'],
    [['comment', ALPHA, 'two', 'words'], {}, 'Put the text in quotation marks.'],
    // Not --body of `wahss edit`: it replaces the whole text of the card.
    ...['body', 'text', 'item', 'add', 'comment', 'append-body', 'markdown'].flatMap(f => [
      [['comment', ALPHA], { [f]: 'x' }, new RegExp(`--${f}\\. The text is an argument: wahss comment CARD-ID "text"\\.$`)],
      [['checklist', ALPHA], { [f]: 'x' }, new RegExp(`--${f}\\. The text is an argument: wahss checklist CARD-ID "step"\\.$`)],
    ]),
    [['comment', ALPHA], { edit: 'KEY', body: 'x' }, 'wahss comment CARD-ID --edit KEY "text"'],
    [['comment', ALPHA], { 'body-file': 'x' }, /--body-file\. Use --file for a text in a file\.$/],
    [['comment', ALPHA], { x: true }, 'wahss comment CARD-ID -- "--text"'],
    [['checklist', ALPHA], { x: true }, 'wahss checklist CARD-ID -- "--step"'],
  ] as [string[], Record<string, unknown>, string | RegExp][]) {
    const got = unusedInput(args, { _: args, ...opts }, { repeated: [], afterValueless: {}, afterSwitch: {} }, w => /^-*(dry|n$)/.test(w));
    eq([got?.warn, typeof says === 'string' ? got?.error.includes(says) : says.test(got?.error ?? '')], [false, true], `wahss ${args.join(' ')} ${JSON.stringify(opts)}: ${says} (${got?.error})`);
  }

  for (const extra of [{ check: true }, { mtime: 1 }, { dryRun: true }, { 'dry-run': true }, { project: 'Q' }]) {
    reset();
    writeFileSync(opsFile, JSON.stringify({ ops: [{ op: 'delete', id: ALPHA }], ...extra }));
    const r = await wahss(['apply', opsFile]);
    eq([r.code, files()[0]], [1, PLAN], `an ops file with ${Object.keys(extra)[0]} beside ops is refused`);
  }
  writeFileSync(opsFile, JSON.stringify({ note: 'why', _note: 'x', comment: 'y', ops: [{ op: 'delete', id: ALPHA }], check: false, dryRun: false }));
  eq((await wahss(['apply', opsFile])).code, 0, 'a note in the ops file, or check: false, still works');

  // The options in the code and in the help.
  const source = readFileSync(join(ROOT, 'bin/wahss.ts'), 'utf8');
  const MAIN = ['wait', 'force', 'no-lock', 'version', 'help', 'h'];
  const known = new Set([...ALL_FLAGS, ...LET_THROUGH, ...MAIN]);
  const read = [...source.matchAll(/\bopts\.([a-z]\w*)|\bopts\['([\w-]+)'\]|Flag\(opts, '([\w-]+)'|\['([\w-]+-file|file)', '/g)].map(m => m[1] ?? m[2] ?? m[3] ?? m[4]);
  const help = [...(await wahss(['--help'])).err.matchAll(/(?<![\w-])--([a-z][a-z-]*)/g)].map(m => m[1]).filter(f => f !== 'verbose');
  const booleans = [...source.slice(source.indexOf('const BOOLEAN_FLAGS')).split(']')[0].matchAll(/'([\w-]+)'/g)].map(m => FLAG_ALIASES[m[1]] ?? m[1]);
  truthy(read.length > 60 && help.length > 60 && booleans.length > 10, `the options were found in the code and the help (${read.length}, ${help.length}, ${booleans.length})`);
  eq([...new Set([...read, ...help, ...booleans, ...Object.values(FLAG_ALIASES)])].filter(f => !known.has(f)), [], 'every option in the code and the help is in COMMAND_FLAGS');

  // ── The fields of the endpoints ──
  reset();
  const layout = (await (await fetch(`${url}/api/board/P`)).json() as any).columns.map((c: any) => ({ id: c.id, cards: c.cards.map((k: any) => ({ id: k.id })) }));
  const swapped = layout.map((c: any) => ({ ...c, cards: [...c.cards].reverse() }));
  reset(FULL);
  const fullLayout = (await (await fetch(`${url}/api/board/P`)).json() as any).columns.map((c: any) => ({ id: c.id, cards: c.cards.map((k: any) => ({ id: k.id })) }));
  type Req = { base: Record<string, any>; with: Record<string, any>; plan?: string; };
  const C = `/api/cards/P/${ALPHA}`;
  const both = (base: Record<string, any>, extra: Record<string, any>): Req => ({ base, with: { ...base, ...extra } });
  const need = (field: string, value: unknown, base: Record<string, any>): Req => ({ base, with: { ...base, [field]: value } });
  const heading = async (body: Record<string, any>) => send('PATCH', `/api/cards/P/${HEAD}`, body);
  const ENDPOINTS: Record<string, { call: (body: Record<string, any>) => Promise<{ status: number; body: any; }>; base: Record<string, any>; samples: Record<string, unknown>; pairs?: Record<string, Req>; other?: Record<string, typeof heading>; }> = {
    'board.put': { call: b => send('PUT', '/api/board/P', b), base: { columns: layout }, samples: { columns: swapped, mtime: 1 }, pairs: { skipAutoArchive: { ...both({ columns: fullLayout }, { skipAutoArchive: true }), plan: FULL } } },
    'cards.create': { call: b => send('POST', '/api/cards/P', b), base: { title: 'New' }, samples: {
      title: 'Other', description: 'x', ...FIELD_VALUES, priority: 'low', column: 'doing', position: 0, section: 'Section A', mtime: 1,
    } },
    'cards.patch': { call: b => send('PATCH', C, b), base: { title: 'Beta' }, samples: {
      title: 'Other', ...FIELD_VALUES, priority: 'low', description: 'x', appendBody: 'x', prependBody: 'x', column: 'doing', position: 3, section: 'Section A', mtime: 1,
      comment: 'x', deleteComment: COMMENT, item: 'x', deleteItem: OPEN,
    }, pairs: {
      commentKey: need('commentKey', COMMENT, { comment: 'x' }), itemKey: need('itemKey', OPEN, { item: 'x' }), itemDone: need('itemDone', true, { item: 'x' }),
      markdown: both({ title: 'Beta' }, { markdown: 'x', markdownKey: KEY }), markdownKey: need('markdownKey', KEY, { markdown: 'x' }),
      withCards: need('withCards', true, { column: 'doing' }),
    }, other: { withCards: heading } },
    'cards.archive': { call: b => send('POST', `${C}/archive`, b), base: {}, samples: { mtime: 1 } },
    'headers.create': { call: b => send('POST', '/api/headers/P', b), base: { column: 'backlog', title: 'H' }, samples: { column: 'doing', title: 'I', position: 0, mtime: 1 } },
    'columns.create': { call: b => send('POST', '/api/columns/P', b), base: { name: 'New' }, samples: { name: 'Newer', before: 'doing', mtime: 1 }, pairs: { columnId: need('columnId', 'waiting', {}) } },
    'columns.rename': { call: b => send('PATCH', '/api/columns/P/own', b), base: { name: 'New' }, samples: { name: 'Newer', mtime: 1 } },
    'team.create': { call: b => sendTeam('POST', '/api/team', b), base: { kind: 'agent', name: 'New' }, samples: { kind: 'person', name: 'Newer', id: 'another' } },
    'team.rename': { call: b => sendTeam('PATCH', '/api/team/human', b), base: { name: 'New' }, samples: { name: 'Newer' } },
    'team.delete': { call: b => { writeFileSync(CONFIG, SOMEBODY); return send('DELETE', '/api/team/codex', b); }, base: {}, samples: { giveTo: 'code' } },
    'pause.create': { call: b => send('POST', '/api/pause/P', b), base: {}, samples: { ttlSeconds: 1500, holder: 'a-holder-of-mine' } },
    'doc.title': { call: b => send('POST', '/api/doc-title/P', b), base: { title: 'N' }, samples: { title: 'O', file: 'archive', mtime: 1 } },
    'plan.create': { call: b => send('POST', '/api/plan/P', b), base: {}, samples: {} },
    'projects.create': { call: b => send('POST', '/api/projects', b), base: { dir: join(dir, 'nowhere') }, samples: { dir: join(dir, 'P'), name: '' } },
    apply: { call: b => send('POST', '/api/apply/P', b), base: { ops: [{ op: 'delete', id: ALPHA }] }, samples: { ops: [{ op: 'delete', id: UNDER }], mtime: 1, check: true } },
    repair: { call: b => send('POST', '/api/repair/P', b), base: {}, samples: { write: true }, pairs: { mtime: need('mtime', 1, { write: true }) } },
    prune: { call: b => send('POST', '/api/prune/P', b), base: {}, samples: {} },
    'lock.create': { call: b => send('POST', '/api/lock', b), base: { project: 'P', cardId: ALPHA }, samples: { project: 'Q', cardId: UNDER, locker: 'me', reason: 'why', ttlSeconds: 900 } },
    'lock.refresh': { call: async b => {
      const { body } = await send('POST', '/api/lock', { project: 'P', cardId: ALPHA });
      return send('PUT', `/api/lock/${body.lock.lockId}/refresh`, b);
    }, base: {}, samples: { ttlSeconds: 900 } },
    'ui-state.put': { call: b => send('PUT', '/api/ui-state', b), base: {}, samples: { patch: { probe: 1 } } },
  };
  eq(Object.keys(ENDPOINTS).sort(), Object.keys(WRITE_FIELDS).sort(), 'every endpoint in WRITE_FIELDS has a sample');
  const call = async (fn: (b: Record<string, any>) => Promise<unknown>, body: Record<string, any>, plan?: string) => {
    await free();
    reset(plan);
    const answer = await fn(body);
    return plain([answer, files()]);
  };
  // Names that point something out, and lose nothing where they are not read.
  const POINTERS = ['project', 'cardId', 'markdownKey', 'commentKey', 'itemKey'];
  const allFields = [...new Set([...Object.values(WRITE_FIELDS).flat(), ...Object.values(APPLY_OP_FIELDS).flat()])].filter(f => !['op', 'id', 'ref'].includes(f));
  for (const [endpoint, fields] of Object.entries(WRITE_FIELDS)) {
    const { call: fn, base, samples, pairs = {}, other = {} } = ENDPOINTS[endpoint];
    eq([...Object.keys(samples), ...Object.keys(pairs)].sort(), [...fields].sort(), `${endpoint}: every field has a sample`);
    for (const field of fields) {
      const pair = pairs[field] ?? both(base, { [field]: samples[field] });
      const by = other[field] ?? fn;
      const without = await call(by, pair.base, pair.plan);
      truthy(await call(by, pair.with, pair.plan) !== without, `${endpoint}: ${field} makes a difference`);
    }
    const without = await call(fn, base);
    for (const field of allFields.filter(f => !fields.includes(f))) {
      await free();
      reset();
      const r = await fn({ ...base, [field]: field === 'ops' ? [1] : field === 'position' ? 1 : 'x' });
      if (POINTERS.includes(field)) { eq(plain([r, files()]), without, `${endpoint}: ${field} is not read, and nothing is lost`); continue; }
      eq([r.status, r.body.unknownFields, files()], [400, [field], [PLAN, ARCHIVE]], `${endpoint}: ${field} is refused, and nothing is saved`);
    }
    for (const empty of [null, '', false]) {
      const extra = Object.fromEntries(allFields.filter(f => !fields.includes(f)).map(f => [f, empty]));
      eq(await call(fn, { ...extra, ...base }), without, `${endpoint}: fields that ask for nothing (${JSON.stringify(empty)}) are let through`);
    }
    eq(await call(fn, { ...base, removedField: 'x' }), without, `${endpoint}: a field that nobody knows is let through, for a tab with an older board`);
  }
  // A time that is not a number gave a lock of 30 seconds.
  for (const ttlSeconds of ['900', 0, -5, null, true]) {
    await free();
    for (const endpoint of ['lock.create', 'lock.refresh']) {
      const { call: fn, base } = ENDPOINTS[endpoint];
      const r = await fn({ ...base, ttlSeconds });
      eq([r.status, /must be a number/.test(r.body.error ?? '')], [400, true], `${endpoint}: ttlSeconds ${JSON.stringify(ttlSeconds)} is refused`);
      if (endpoint === 'lock.create') eq(await locks(), [], '... and no lock is made');
    }
  }
  await free();
  const created = await send('POST', '/api/cards/P', { title: 'X', markdown: 'hej' });
  truthy(/Send the text as description/.test(created.body.error), `POST /api/cards with markdown says what to use (${created.body.error})`);

  // ── The operations of a batch ──
  const opCard = { title: 'Other', body: 'x', ...FIELD_VALUES, column: 'doing', section: 'Section A' };
  const change = { ...opCard, position: 'last', index: 4, appendBody: 'x', prependBody: 'x', comment: 'x', deleteComment: COMMENT, item: 'x', deleteItem: OPEN };
  const onCard = { id: ALPHA, title: 'Beta' };
  const changePairs = {
    id: need('id', UNDER, { title: 'Beta' }), commentKey: need('commentKey', COMMENT, { id: ALPHA, comment: 'x' }),
    itemKey: need('itemKey', OPEN, { id: ALPHA, item: 'x' }), itemDone: need('itemDone', true, { id: ALPHA, item: 'x' }),
    markdown: both(onCard, { markdown: 'x', markdownKey: KEY }), markdownKey: need('markdownKey', KEY, { id: ALPHA, markdown: 'x' }),
    withCards: need('withCards', true, { id: HEAD, column: 'doing' }),
  };
  // `ref` only matters to a later operation.
  const later = [{ op: 'edit', id: '$r', title: 'By ref' }];
  const OPS: Record<string, { base: Record<string, any>; samples: Record<string, unknown>; pairs?: Record<string, Req>; after?: Record<string, unknown[]>; }> = {
    add: { base: { title: 'New' }, samples: { ...opCard, position: 'last', index: 4, ref: 'r' }, after: { ref: later } },
    edit: { base: onCard, samples: change, pairs: changePairs },
    move: { base: onCard, samples: change, pairs: changePairs },
    archive: { base: {}, samples: { id: ALPHA } },
    delete: { base: {}, samples: { id: ALPHA } },
    header: { base: { title: 'H', column: 'backlog' }, samples: { title: 'I', column: 'doing', position: 'first', index: 1, ref: 'r' }, after: { ref: later } },
  };
  eq(Object.keys(OPS).sort(), Object.keys(APPLY_OP_FIELDS).sort(), 'every operation has a sample');
  for (const [op, fields] of Object.entries(APPLY_OP_FIELDS)) {
    const { base, samples, pairs = {}, after = {} } = OPS[op];
    eq([...Object.keys(samples), ...Object.keys(pairs), 'op'].sort(), [...fields].sort(), `op ${op}: every field has a sample`);
    for (const field of fields.filter(f => f !== 'op')) {
      // A bug goes to the top by default, so that `last` and an index differ from it.
      const top = op === 'add' && ['position', 'index'].includes(field) ? { type: 'bug' } : {};
      const pair = pairs[field] ?? both({ ...base, ...top }, { [field]: samples[field] });
      const apply = (body: Record<string, any>) => send('POST', '/api/apply/P', { ops: [{ op, ...body }, ...(after[field] ?? [])] });
      truthy(await call(apply, pair.with) !== await call(apply, pair.base), `op ${op}: ${field} makes a difference`);
    }
    for (const field of allFields.filter(f => !(fields as string[]).includes(f))) {
      reset();
      const r = await send('POST', '/api/apply/P', { ops: [{ op, id: undefined, ...base, ...(op === 'archive' || op === 'delete' ? { id: ALPHA } : {}), [field]: 'x' }] });
      eq([r.status, files()], [400, [PLAN, ARCHIVE]], `op ${op}: ${field} is refused, and nothing is saved`);
    }
  }

  // ── The parameters of the MCP tools ──
  const BUILD: Record<string, ((args: Record<string, unknown>) => object | null) | null> = {
    create: buildAddOp, edit: a => buildEditOp('x', a), move: a => buildMoveOp('x', a), comment: a => buildCommentOp('x', a),
    checklist: a => buildChecklistOp('x', a), archive: null, createHeader: buildHeaderOp, deleteHeader: null,
  };
  const READS = ['show', 'list', 'search'];
  eq([...Object.keys(BUILD), ...READS].sort(), Object.keys(TOOL_INPUTS).sort(), 'every tool is in the test');
  const VALUES = ['x', 1, true];
  const allParams = [...new Set(Object.values(TOOL_INPUTS).flatMap(s => Object.keys(s.shape)))];
  for (const [tool, build] of Object.entries(BUILD)) {
    const schema = TOOL_INPUTS[tool as keyof typeof TOOL_INPUTS];
    const params = Object.keys(schema.shape);
    for (const p of params.filter(x => x !== 'project' && x !== 'id')) {
      truthy(build && VALUES.some(v => Object.hasOwn(build({ [p]: v }) ?? {}, p)), `tool ${tool}: ${p} is sent`);
    }
    for (const p of [...allParams, 'description'].filter(x => !params.includes(x))) {
      const issues = schema.safeParse({ [p]: 'x' }).error?.issues ?? [];
      truthy(issues.some(i => i.code === 'unrecognized_keys' && i.message.includes(`does not have ${p}. Nothing was saved. It takes: project,`)), `tool ${tool}: ${p} is refused, with what it takes`);
    }
  }
  truthy(TOOL_INPUTS.list.safeParse({ project: 'P', archive: true }).success, 'a tool that reads lets an unknown parameter pass');
} finally {
  if (existsSync(dir)) { server.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); }
}

console.log(`\nignored-input-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
