// The people and agents of a project: the lines in the header of PLAN.md (team.ts), and adding,
// renaming and deleting one (team-ops.ts). Pure functions, no server. The commands and the API are
// in team-e2e-test.ts.
//
// Each group is one promise:
//
//   I1  A plan without the lines is read and written exactly as before there was a list.
//   I2  A change touches its own line and at most one blank line. Every card keeps its id and text.
//   I3  A line in an HTML comment or a code block is never read.
//   I4  No name outside the allowed characters reaches the model.
//   I5  What is stored in Assigned is always an id in the list.
//   I7  Nobody who has cards outside Done can be deleted, and no card loses its assignee.
//   I8  Nobody new silently gets the cards of somebody who is gone.
//
// The last part makes headers, lists and cards at random and checks the same promises on each. They
// are the same in every run, and `node server/team-test.ts SEED` makes others.
import { existsSync, readFileSync } from 'node:fs';
import { publicDoc } from '../tools/package/public-docs.ts';
import { samplePlans } from '../tools/registry-check.ts';
import { parseCommentLine } from './card-comments.ts';
import { createCardCore } from './create-card.ts';
import { message } from './messages.ts';
import { parsePlan, serializePlan } from './parser.ts';
import type { Card, Plan } from './parser.ts';
import { patchCardCore } from './patch-core.ts';
import { repairPlanText } from './repair-ids.ts';
import { assigneeId, idFromName, nameError, readTeam, signingAgent } from './team.ts';
import { addMember, deleteMember, renameMember, __testing__ } from './team-ops.ts';
import type { TeamOpDone, TeamOpFail } from './team-ops.ts';

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}

const write = (plan: Plan) => serializePlan(plan, []);
const cards = (plan: Plan): Card[] => plan.columns.flatMap(c => c.cards);
const members = (header: string | null) => readTeam(header).map(m => `${m.kind} ${m.id}${m.name === null ? '' : ` ${m.name}`}${m.builtIn ? ' *' : ''}`);
const BUILT_IN = ['person human *', 'agent code *', 'agent chat *', 'agent design *'];
/** A plan with this header and a card that is assigned to `who`. */
const withCard = (header: string, who: string) => `${header}## Backlog\n\n### Card\nText\n- **Assigned:** ${who}\n- **Id:** a:1\n`;
const assignedOf = (header: string, who: string) => { const [k] = cards(parsePlan(withCard(header, who))); return [k.assigned, k.warningCodes.map(w => w.code)]; };

// Both kinds of answer in one, since the tests are not checked as strict.
type Result = { ok: boolean; } & Partial<Omit<TeamOpDone, 'ok'>> & Partial<Omit<TeamOpFail, 'ok'>>;
// As the server does it: the text is the serialized plan.
const op = (text: string, f: (text: string) => Result) => f(write(parsePlan(text)));
const add = (text: string, kind: unknown, name: unknown, id?: unknown) => op(text, t => addMember(t, { kind, name, id }));
const rename = (text: string, who: unknown, name: unknown) => op(text, t => renameMember(t, who, name));
const remove = (text: string, who: unknown) => op(text, t => deleteMember(t, who));
const out = (r: Result) => (r.ok ? r.out : `${r.status} ${r.error}`);
const refused = (r: Result, status: number, says: RegExp, label: string) => eq([r.ok ? 'done' : r.status, r.ok ? '' : says.test(r.error)], [status, true], `${label} (${r.ok ? r.out : r.error})`);

const HEAD = '# P\n\nIntro.\n\n';
const LIST = '- **Person human:** Robin\n- **Person kim-berg:** Kim Berg\n- **Agent codex:** Codex\n\n';

// ── What the board gets ──
// Each refusal has a code, and its text in messages.ts has every value it needs: a name or a card
// that is missing would be shown as `{who}`.
{
  const both = '- **Person human:** Robin\n- **Agent codex:** Codex\n\n';
  const table: [string, Result, number, string][] = [
    ['an empty name', add(HEAD, 'agent', ' '), 400, 'team-name-empty'],
    ['a long name', add(HEAD, 'agent', 'x'.repeat(41)), 400, 'team-name-long'],
    ['a tag in a name', add(HEAD, 'agent', '<b>x</b>'), 400, 'team-name-signs'],
    ['a word with a meaning', rename(HEAD, 'human', 'Alla'), 400, 'team-reserved'],
    ['a name without an id', add(HEAD, 'person', 'S\u00f8ren'), 400, 'team-id-needed'],
    ['an id with a capital', add(HEAD, 'person', 'Kim', 'Kim'), 400, 'team-id-signs'],
    ['an id that is taken', add(HEAD + both, 'agent', 'Codex'), 409, 'team-id-taken'],
    ['a name that is taken', rename(HEAD + both, 'code', 'robin'), 409, 'team-taken'],
    ['an id that is on cards', add(withCard(HEAD, 'grok'), 'agent', 'Grok'), 409, 'team-id-on-cards'],
    ['somebody who is gone', rename(HEAD, 'grok', 'G'), 404, 'team-unknown'],
    ['an id on two lines', rename(`${HEAD}- **Agent codex:** A\n- **Agent codex:** B\n`, 'codex', 'C'), 409, 'team-id-lines'],
    ['the same name', rename(HEAD + both, 'human', 'Robin'), 409, 'team-name-same'],
    ['no name to remove', remove(HEAD, 'human'), 400, 'team-no-name'],
    ['cards outside Done', remove(withCard(HEAD + both, 'codex'), 'codex'), 409, 'team-has-cards'],
    ['a name by hand on a card', remove(withCard(HEAD + both, 'Robin'), 'human'), 409, 'team-name-on-cards'],
    ['text below the line', remove(`${HEAD}- **Agent codex:** Codex\n  more\n`, 'codex'), 409, 'team-text-below'],
    ['a comment that is never closed', add(`${HEAD}<!-- open\n`, 'agent', 'Grok'), 400, 'team-header-open'],
  ];
  for (const [what, r, status, code] of table) {
    const text = r.code ? message(r.code, r.params).error : '';
    eq([r.status, r.code, text !== '' && !/[{}]/.test(text)], [status, code, true], `code: ${what} (${text || r.error})`);
  }
  eq(table[13][1].params, { id: 'codex', who: 'Codex', count: 1, cards: 'Card' }, 'code: the values say who and which cards');
}

// ── I6: nobody signs as a person ──
{
  const team = readTeam(HEAD + LIST);
  eq(['codex', 'code', 'design', 'human', 'kim-berg', 'Codex', 'Kim Berg', 'grok', 'constructor', '', undefined, null, ['codex']].map(id => signingAgent(team, id)),
    ['codex', 'code', 'design', null, null, null, null, null, null, null, null, null, null], 'I6: only the id of an agent in the list signs');
}

// ── I1 ──
for (const header of [null, '', '# P\n', '# P\n\nText about people.\n- **Person:** Kim\n- **Agents:** code and chat\n- a list\n']) eq(members(header), BUILT_IN, `I1: a header without the lines gives the built-in ones, without names (${JSON.stringify(header)})`);
for (const [who, id, codes] of [['human', 'human', []], ['Human', 'human', []], ['m\u00e4nniska', 'human', []], ['CODE', 'code', []], ['codex', 'codex', ['warn-assigned']], ['Robin', 'Robin', ['warn-assigned']],
  // Read as it stands before there was a list, so it still is.
  ['ma\u0308nniska', 'ma\u0308nniska', ['warn-assigned']], ['constructor', 'constructor', ['warn-assigned']], ['__proto__', '__proto__', ['warn-assigned']]] as const) {
  eq(assignedOf(HEAD, who), [id, codes], `I1: without a list, Assigned ${JSON.stringify(who)}`);
}
eq(cards(parsePlan(withCard(HEAD, 'robot')))[0].warnings, ['unknown assignee "robot". Allowed: human, code, chat, design'], 'I1: the warning says the same as before');

{
  const many = Array.from({ length: 30 }, (_, i) => `- **Agent a${i}:** Name ${i}\n`).join('');
  eq(/, a14, a15, 14 more$/.test(cards(parsePlan(withCard(`${many}\n`, 'robot')))[0].warnings[0]), true, 'the warning does not have the whole of a long list');
}

// ── Reading ──
eq(members(HEAD + LIST), ['person human Robin *', 'agent code *', 'agent chat *', 'agent design *', 'person kim-berg Kim Berg', 'agent codex Codex'], 'the built-in ones first, then the lines in the order of the file');
eq(write(parsePlan(withCard(HEAD + LIST, 'codex'))), withCard(HEAD + LIST, 'codex'), 'the lines are written back byte for byte');
eq(members('- **Agent codex:** Codex  '), [...BUILT_IN, 'agent codex Codex'], 'space at the end of the line is not part of the name');
eq(parsePlan(withCard(HEAD + LIST, 'codex').replace(/\n/g, '\r\n')).team.length, 6, 'a file with Windows line endings');
eq(parsePlan('# P\n\n- **Agent codex:** Codex\n').team.length, 5, 'a file without columns');
eq(members('- **Agent codex:** One\n- **Person x:** X\n- **Agent codex:** Two\n'), [...BUILT_IN, 'agent codex Two', 'person x X'], 'of two lines with the same id the last one is read');
eq(parsePlan(`${HEAD}## Backlog\n\n- **Agent codex:** Codex\n\n### Card\n- **Agent grok:** Grok\n`).team.length, 4, 'a line below a column heading or on a card is not in the list');

// The line is read only in its exact form. What is not read stays, and repair says so.
const NOT_READ = [
  '- **Agent Codex:** Codex', '* **Agent codex:** Codex', '  - **Agent codex:** Codex', '- **agent codex:** Codex', '- **Agent codex:**', '- **Agent codex:** ', '- **Agent 3po:** X',
  '- **Agent me:** X', '- **Agent ingen:** X', '- **Agent terminal:** X', '- **Agent human:** Bot', '- **Person code:** Robin', `- **Agent ${'a'.repeat(33)}:** X`, '- **Agent codex:**  Codex',
];
// I4: the names that a file from somebody else could try.
const BAD_NAMES = ['<img src=x onerror=alert(1)>', 'a\u202eb', 'a\u2066b', 'a\u001b[31mb', 'a\u200db', 'a\u3164', '\u3164', 'a\ufe0f', 'a\u034fb', 'x'.repeat(41), '**Robin**', '`x`', '[x](y)', '&lt;', '-x', 'a"b', 'a\u0007', 'a\u2028b', '\ud83e\udd16'];
for (const line of [...NOT_READ, ...BAD_NAMES.map(n => `- **Agent codex:** ${n}`)]) {
  const text = withCard(`${HEAD}${line}\n\n`, 'codex');
  const plan = parsePlan(text);
  eq([plan.team.length, write(plan) === text], [4, true], `I4: not read, and written back as it is: ${JSON.stringify(line)}`);
  const report = repairPlanText(text);
  eq([report.errors, report.out === text, report.structure.filter(s => s.kind === 'team-line').map(s => s.lineNo)], [[], true, [5]], `repair mentions it: ${JSON.stringify(line)}`);
}
for (const name of BAD_NAMES) eq([nameError(name) !== null, out(add(HEAD, 'agent', name, 'x')).startsWith('400 '), out(rename(HEAD, 'code', name)).startsWith('400 ')], [true, true, true], `I4: refused when it is written too: ${JSON.stringify(name)}`);
for (const name of ['Robin', '\u00c5sa \u00d6berg', "O'Brien", 'O\u2019Brien', '3PO', 'R&D (Oslo)', '\u042e\u043b\u044f', '\u674e\u96f7', 'x'.repeat(40), 'Grok 4.1']) eq(nameError(name), null, `a name that works: ${name}`);
eq(nameError('a'.repeat(39) + 'e\u0301'), null, 'the length is counted after NFC');
eq(repairPlanText(withCard(`${HEAD}The agent codex: see below. Person: Kim\n- **Person:** Kim\n- **Agents:** two\n- Person kim\n\n`, 'code')).structure, [], 'repair says nothing about other text');
{
  const twice = repairPlanText(withCard(`${HEAD}- **Agent codex:** One\n- **Agent codex:** Two\n\n`, 'codex')).structure;
  eq(twice.map(s => [s.kind, s.lineNo, /Line 6 has the same id, "codex"/.test(String((s.warnings as string[])[0]))]), [['team-line', 5, true]], 'repair mentions two lines with the same id');
}

// ── I3 ──
for (const [what, header] of [
  ['an HTML comment', `${HEAD}<!--\n- **Agent codex:** Codex\n-->\n\n`], ['a comment on the same line', `${HEAD}<!-- x\n- **Agent codex:** Codex -->\n\n`], ['a comment that is never closed', `${HEAD}<!-- x\n\n- **Agent codex:** Codex\n\n`],
  ['a code block', `${HEAD}\`\`\`\n- **Agent codex:** Codex\n\`\`\`\n\n`], ['a code block with ~', `${HEAD}~~~md\n- **Agent codex:** Codex\n~~~\n\n`],
]) {
  eq(assignedOf(header, 'codex'), ['codex', ['warn-assigned']], `I3: a line in ${what} is not read`);
  eq(repairPlanText(withCard(header, 'code')).structure.filter(s => s.kind === 'team-line'), [], `I3: and repair does not mention it, in ${what}`);
}
eq(members(`${HEAD}<!--\n\`\`\`\n-->\n- **Agent codex:** Codex\n`), [...BUILT_IN, 'agent codex Codex'], 'I3: CONTROL a fence in a comment opens no code block');
eq(members(`${HEAD}<!-- a -->\n\`\`\`\nx\n\`\`\`\n- **Agent codex:** Codex\n`), [...BUILT_IN, 'agent codex Codex'], 'I3: CONTROL a line after a closed comment and a closed code block is read');

// ── Who is meant ──
const H = `${HEAD}- **Person human:** Robin\n- **Person kim-berg:** Kim Berg\n- **Person asa:** \u00c5sa \u00d6berg\n- **Agent codex:** Codex\n- **Agent robin:** Bot\n- **Person two-a:** Same\n- **Person two-b:** Same\n\n`;
for (const [who, id] of [['codex', 'codex'], ['CODEX', 'codex'], ['Kim Berg', 'kim-berg'], ['kim berg', 'kim-berg'], ['\u00c5sa \u00d6berg', 'asa'], ['A\u030asa O\u0308berg', 'asa'], ['a\u030aSA o\u0308BERG', 'asa'], ['m\u00e4nniska', 'human'], ['human', 'human'],
  // An id goes before a name: `Robin` is the name of human here, and the id of another.
  ['Robin', 'robin'], ['robin', 'robin'], ['Same', null], ['Kim', null], ['constructor', null], ['toString', null], ['', null]] as const) {
  eq(assigneeId(parsePlan(withCard(H, 'x')).team, who), id, `who: ${JSON.stringify(who)}`);
  if (who) eq(assignedOf(H, who), [id ?? who, id ? [] : ['warn-assigned']], `who, on a card: ${JSON.stringify(who)}`);
}
eq(cards(parsePlan(withCard(H, 'Kim Berg')))[0].raw.includes('- **Assigned:** Kim Berg\n'), true, 'who: a name on a card stays in the file');

// ── I5 ──
{
  const deps: any = { columnNotFoundMsg: () => ({ error: 'x' }), sectionNotFoundMsg: () => 'x', autoArchiveOverflow: () => ({ archived: [], notices: [] }), appendEvent() {}, writerFromReq: () => 'code', finishWrite() {}, columnsToJson: (c: unknown) => c };
  const make = (assigned: string) => {
    const r = createCardCore({ path: '/x', projectName: 'P', parsed: parsePlan(withCard(H, 'code')), body: { title: 'New', assigned }, req: { headers: {} }, deps, deferWrite: true });
    return r.ok ? /### New\n(?:.*\n)*?- \*\*Assigned:\*\* (.*)\n/.exec(r.out)?.[1] : r;
  };
  const change = (assigned: string, was = 'code') => {
    const parsed = parsePlan(withCard(H, was));
    const r = patchCardCore({ parsed, cardId: 'a:1', foundCard: cards(parsed)[0], body: { assigned }, projectName: 'P', deps });
    return r.ok ? /- \*\*Assigned:\*\* (.*)\n/.exec(r.out)?.[1] : r;
  };
  for (const [who, id] of [['codex', 'codex'], ['Codex', 'codex'], ['kim berg', 'kim-berg'], ['Robin', 'robin'], ['M\u00c4NNISKA', 'human'], ['A\u030asa O\u0308berg', 'asa']]) eq([make(who), change(who)], [id, id], `I5: ${who} is stored as the id, on a new card and on a changed one`);
  eq(change('Kim Berg', 'Kim Berg'), 'kim-berg', 'I5: a name on a card becomes the id when the field is set');
  for (const who of ['Pelle', 'Same', 'constructor']) {
    for (const [r, what] of [[make(who), 'new'], [change(who), 'changed']] as const) {
      eq(r, { ok: false, status: 400, notFound: true, error: `unknown assignee '${who}'. It should be human, code, chat, design, kim-berg, asa, codex, robin, two-a or two-b. To add somebody: wahss team add person|agent "Name"` }, `I5: ${who} on a ${what} card is refused, and the answer has the ids and the command`);
    }
  }
}

// ── The example in the documentation ──
{
  const page = readFileSync(publicDoc('docs/format.md'), 'utf8').split('\n## People and agents\n')[1] ?? '';
  const [, example] = /```markdown\n([^]*?)\n```/.exec(page) ?? [];
  eq(parsePlan(example ?? '').team.filter(m => m.name !== null).map(m => `${m.kind} ${m.id} ${m.name}`), ['person human Robin', 'person kim-berg Kim Berg', 'agent codex Codex'], 'format.md: the example is read as it says');
}

// ── The id from the name ──
for (const [name, id] of [['Kim', 'kim'], ['\u00c5sa \u00d6berg', 'asa-oberg'], ['A\u030asa', 'asa'], ['Grok 4.1', 'grok-4-1'], ["O'Brien", 'o-brien'], ['O\u2019Brien', 'o-brien'], ['S\u00f8ren', null], ['Wei\u00df', null], ['\u042e\u043b\u044f', null], ['\u674e\u96f7', null], ['3PO', null], ['Me', null], ['Ingen', null], ['All', null], ['x'.repeat(33), null], ['\u2460b', null]] as const) eq(idFromName(name), id, `the id of ${name}`);
for (const id of ['codex', 'kim-berg', 'a.b_c-9', 'a'.repeat(32)]) {
  const r = add(HEAD, 'agent', 'Somebody', id);
  eq([r.ok, parseCommentLine(`> - **2030-01-01 10:00 ${id}:** x`)?.author], [true, id], `an id that is accepted can be the author of a comment: ${id}`);
}

// ── Adding ──
const COLS = '## Backlog\n\n### Card\nText\n- **Id:** a:1\n';
const LINE = '- **Agent codex:** Codex';
for (const [what, before, after] of [
  ['last in the header, with a blank line before it', `# P\n\nIntro.\n\n${COLS}`, `# P\n\nIntro.\n\n${LINE}\n\n${COLS}`],
  ['no blank line above the column', `# P\n${COLS}`, `# P\n\n${LINE}\n${COLS}`],
  ['several blank lines stay', `# P\n\n\n\n${COLS}`, `# P\n\n${LINE}\n\n\n\n${COLS}`],
  ['after the last one in the list', `# P\n\n- **Person kim:** Kim\n\nMore text.\n\n${COLS}`, `# P\n\n- **Person kim:** Kim\n${LINE}\n\nMore text.\n\n${COLS}`],
  ['after the text that belongs to the last one', `# P\n\n- **Person kim:** Kim\n  Only Mondays.\n\n  And Fridays.\n\nMore.\n\n${COLS}`, `# P\n\n- **Person kim:** Kim\n  Only Mondays.\n\n  And Fridays.\n${LINE}\n\nMore.\n\n${COLS}`],
  ['after a line that goes on without indent', `# P\n\n- **Person kim:** Kim\nwho paints\n- other\n\n${COLS}`, `# P\n\n- **Person kim:** Kim\nwho paints\n${LINE}\n- other\n\n${COLS}`],
  ['after a comment that starts in the last one', `# P\n\n- **Person kim:** Kim\n  <!--\n\nx\n-->\n\n${COLS}`, `# P\n\n- **Person kim:** Kim\n  <!--\n\nx\n-->\n${LINE}\n\n${COLS}`],
  ['above a list item directly after such a comment', `# P\n\n- **Person kim:** Kim\n  <!--\nx\n-->\n- other\n\n${COLS}`, `# P\n\n- **Person kim:** Kim\n  <!--\nx\n-->\n${LINE}\n- other\n\n${COLS}`],
  ['a comment below the last one stays below', `# P\n\n- **Person kim:** Kim\n\n<!--\nx\n-->\n\n${COLS}`, `# P\n\n- **Person kim:** Kim\n${LINE}\n\n<!--\nx\n-->\n\n${COLS}`],
  ['a file that starts with a column', COLS, `${LINE}\n\n${COLS}`],
  ['a file that starts with a blank line', `\n${COLS}`, `${LINE}\n\n${COLS}`],
  ['a byte order mark stays first', `\ufeff\n${COLS}`, `\ufeff\n\n${LINE}\n${COLS}`],
  ['a rule above the column', `# P\n\n---\n\n${COLS}`, `# P\n\n---\n\n${LINE}\n\n${COLS}`],
  ['a closed comment', `# P\n\n<!-- x -->\n\n${COLS}`, `# P\n\n<!-- x -->\n\n${LINE}\n\n${COLS}`],
  ['a list above a comment that is never closed', `# P\n\n- **Person kim:** Kim\n\n<!-- x\n\n${COLS}`, `# P\n\n- **Person kim:** Kim\n${LINE}\n\n<!-- x\n\n${COLS}`],
  ['a file without columns', '# P\n', `# P\n\n${LINE}\n`],
  ['an empty file', '', `${LINE}\n\n`],
  ['a file without a line break at the end', `# P\n\n${COLS.trimEnd()}`, `# P\n\n${LINE}\n\n${COLS}`],
] as const) {
  const r = add(before, 'agent', 'Codex');
  eq(out(r), after, `add: ${what}`);
  if (r.ok) eq([write(parsePlan(r.out)), out(remove(r.out, 'codex')).split('\n').filter(l => l.trim())], [r.out, before.split('\n').filter(l => l.trim())], `add: ${what}, read back, and deleted again`);
}
eq(out(add(HEAD + COLS, 'person', ' A\u030asa O\u0308berg ')), `${HEAD}- **Person asa-oberg:** \u00c5sa \u00d6berg\n\n${COLS}`, 'add: the name is written in one form of Unicode, without space around it');
eq(out(add(HEAD + COLS, 'person', 'S\u00f8ren', 'soren')), `${HEAD}- **Person soren:** S\u00f8ren\n\n${COLS}`, 'add: with an id that was chosen');
for (const [what, args, status, says] of [
  ['no kind', [undefined, 'Codex'], 400, /"person" or "agent"/], ['another kind', ['bot', 'Codex'], 400, /"person" or "agent"/], ['no name', ['agent', undefined], 400, /name must be a string/], ['an empty name', ['agent', '  '], 400, /cannot be empty/],
  ['a name without an id', ['person', 'S\u00f8ren'], 400, /--id/], ['a reserved id', ['person', 'Kim', 'all'], 400, /meaning of its own/], ['an id in upper case', ['person', 'Kim', 'Kim'], 400, /lower-case/], ['an id that is no string', ['person', 'Kim', 5], 400, /lower-case/], ['an empty id', ['person', 'Kim', ''], 400, /lower-case/],
  ['an id that exists', ['agent', 'Another', 'codex'], 409, /already somebody with the id "codex"[^]*rename codex/], ['a built-in id', ['agent', 'Code'], 409, /id "code"[^]*rename code/],
  ['a name that exists', ['agent', 'CODEX', 'other'], 409, /already means codex/], ['a name that is an id', ['person', 'Kim-Berg', 'x'], 409, /already means kim-berg/], ['a name that is another\'s name', ['person', 'robin', 'x'], 409, /already means human \(Robin\)/],
  ['an id that is somebody\'s name', ['agent', 'Bot', 'robin'], 409, /"robin" already means human/], ['a word for human', ['agent', 'M\u00e4nniska', 'x'], 409, /already means human/], ['a word for human, in another form of Unicode', ['agent', 'Ma\u0308nniska', 'x'], 409, /already means human/],
] as [string, unknown[], number, RegExp][]) refused(op(HEAD + LIST + COLS, t => addMember(t, { kind: args[0], name: args[1], id: args[2] })), status, says, `add, refused: ${what}`);
refused(add(`# P\n\n<!-- open\n\n${COLS}`, 'agent', 'Codex'), 400, /HTML comment that is never closed/, 'add, refused: the header has a comment that is never closed');
refused(add(`# P\n\n\`\`\`\nopen\n\n${COLS}`, 'agent', 'Codex'), 400, /a code block that is never closed/, 'add, refused: the header has a code block that is never closed');
refused(rename(`# P\n\n<!-- open\n\n${COLS}`, 'human', 'Robin'), 400, /HTML comment that is never closed/, 'rename, refused: the same for the first name of a built-in one');

// ── Renaming ──
eq(out(rename(HEAD + COLS, 'human', 'Robin')), `${HEAD}- **Person human:** Robin\n\n${COLS}`, 'rename: a built-in one gets a line');
eq(out(rename(HEAD + LIST + COLS, 'Kim Berg', 'Kim')), HEAD + LIST.replace('Kim Berg', 'Kim') + COLS, 'rename: only its own line, and the id stays');
eq(out(rename(HEAD + LIST + COLS, 'codex', 'CODEX')), HEAD + LIST.replace(' Codex', ' CODEX') + COLS, 'rename: its own id is no obstacle');
eq(rename(HEAD + LIST + COLS, 'human', 'M\u00e4nniska').ok, true, 'rename: the word for human is free for human');
refused(rename(HEAD + LIST + COLS, 'codex', 'Codex'), 409, /already has the name/, 'rename, refused: the same name');
refused(rename(HEAD + LIST + COLS, 'codex', 'Robin'), 409, /already means human/, 'rename, refused: another\'s name');
refused(rename(HEAD + LIST + COLS, 'codex', 'design'), 409, /already means design/, 'rename, refused: another\'s id');
refused(rename(HEAD + LIST + COLS, 'stina', 'Stina'), 404, /nobody called "stina"[^]*human \(Robin\), code, chat, design, kim-berg \(Kim Berg\)/, 'rename, refused: nobody with that name');
refused(rename(HEAD + LIST + COLS, 'constructor', 'Stina'), 404, /nobody called/, 'rename, refused: constructor');
const TWICE = `${HEAD}- **Agent codex:** One\n- **Agent codex:** Two\n\n${COLS}`;
refused(rename(TWICE, 'codex', 'Three'), 409, /several lines in PLAN\.md: 5, 6/, 'rename, refused: two lines with the id');
refused(remove(TWICE, 'codex'), 409, /several lines in PLAN\.md: 5, 6/, 'delete, refused: two lines with the id');

// ── Deleting, and I7 ──
eq(out(remove(HEAD + LIST + COLS, 'codex')), HEAD + LIST.replace(`${LINE}\n`, '') + COLS, 'delete: only its own line');
eq(out(remove(`${HEAD}${LINE}\n\n${COLS}`, 'codex')), HEAD + COLS, 'delete: the last one takes its blank line along');
eq(out(remove(`${LINE}\n\n${COLS}`, 'codex')), COLS, 'delete: the file starts with its column again');
eq(out(remove(`# P\n\n${LINE}\n\t\n${COLS}`, 'codex')), `# P\n\n\t\n${COLS}`, 'delete: a line with a tab is not the blank line that was added');
eq(out(remove(`# P\n${LINE}\n${COLS}`, 'codex')), `# P\n${COLS}`, 'delete: no blank line to take');
refused(remove(HEAD + LIST + COLS, 'code'), 400, /built in and has no name/, 'delete, refused: a built-in one without a name');
refused(remove(`${HEAD}- **Agent codex:** Codex\n  Only for tests.\n\n${COLS}`, 'codex'), 409, /text under this line[^]*line 6/, 'delete, refused: indented text below');
{
  const board = (column: string, who: string) => `${HEAD}${LIST}## Backlog\n\n## Doing\n\n## Own\n\n## Done\n`.replace(`## ${column}\n`, `## ${column}\n\n### Card in ${column}\nx\n- **Assigned:** ${who}\n- **Id:** a:1\n`);
  for (const column of ['Backlog', 'Doing', 'Own']) {
    for (const who of ['codex', 'Codex', 'CODEX']) {
      const r = remove(board(column, who), 'codex');
      eq([r.ok ? r.out : r.status, !r.ok && r.cards], [409, [{ id: 'a:1', title: `Card in ${column}`, column: column.toLowerCase() }]], `I7: a card in ${column} with ${who} stops it, and is listed`);
      eq(!r.ok && r.error.includes(`"Card in ${column}" (a:1) in ${column.toLowerCase()}`), true, 'I7: also in the message');
    }
  }
  const done = remove(board('Done', 'codex'), 'codex');
  eq(done.ok && cards(parsePlan(done.out)).map(k => [k.assigned, k.raw.includes('- **Assigned:** codex')]), [['codex', true]], 'I7: a card in Done does not stop it, and keeps the id');
  refused(remove(board('Backlog', 'kim-berg').replace('- **Agent codex:** Codex', '- **Agent codex:** kim-berg'), 'kim-berg'), 409, /1 card outside Done/, 'I7: the card would go to another with that name');
  eq(remove(board('Backlog', 'human'), 'human').ok, true, 'I7: the name of a built-in one can go although it has cards');
  // The card has the name and not the id, and the name is what goes.
  refused(remove(board('Backlog', 'Robin'), 'human'), 409, /have the name "Robin"[^]*Card in Backlog[^]*--assigned human/, 'I7: but not when a card has only the name');
  refused(rename(board('Doing', 'Kim Berg'), 'kim-berg', 'Kim'), 409, /have the name "Kim Berg"[^]*--assigned kim-berg/, 'I7: a new name is refused when a card has only the old one');
  eq(rename(board('Doing', 'Kim-Berg'), 'kim-berg', 'Kim').ok, true, 'I7: CONTROL a card with the id does not stop a new name');
  eq(rename(board('Done', 'Kim Berg'), 'kim-berg', 'Kim').ok, true, 'I7: nor does a card in Done');
}

// ── Names that are the same, and words that nobody can have ──
{
  const head = `${HEAD}- **Person kim-berg:** Kim Berg\n- **Person ob:** O\u2019Brien\n- **Person two:** Two  Words\n\n`;
  for (const [name, who] of [['Kim  Berg', 'kim-berg'], ["O'Brien", 'ob'], ['O\u2019BRIEN', 'ob'], ['two words', 'two']]) {
    refused(add(head + COLS, 'person', name, 'x'), 409, new RegExp(`already means ${who}`), `add, refused: ${JSON.stringify(name)} looks the same`);
    eq(assignedOf(head, name), [who, []], `on a card, ${JSON.stringify(name)} is ${who}`);
  }
  eq(out(add(HEAD + COLS, 'person', 'Kim   Berg')), `${HEAD}- **Person kim-berg:** Kim Berg\n\n${COLS}`, 'add: several spaces are written as one');
  eq(write(parsePlan(head + COLS)), head + COLS, 'a name that is written by hand stays as it is in the file');
  for (const word of ['me', 'unknown', 'terminal', 'none', 'nobody', 'all', 'you', 'unassigned', 'anyone', 'everyone', 'ingen', 'du', 'alla', 'ej tilldelad']) {
    const name = word.toUpperCase();
    if (!word.includes(' ')) refused(add(HEAD + COLS, 'person', 'Kim', word), 400, /the id .* has a meaning of its own/, `add, refused: the id ${word}`);
    refused(add(HEAD + COLS, 'person', name, 'x'), 400, /the name .* has a meaning of its own/, `add, refused: the name ${name}`);
    refused(rename(HEAD + COLS, 'human', name), 400, /the name .* has a meaning of its own/, `rename, refused: ${name}`);
    eq(members(`- **Person human:** ${name}\n`), BUILT_IN, `a line with the name ${name} is not read`);
  }
  eq(nameError('Alla Pugacheva'), null, 'CONTROL a name with such a word in it');
}
{
  const many = Array.from({ length: 30 }, (_, i) => `- **Agent a${i}:** Name ${i}\n`).join('');
  refused(rename(`${many}\n${COLS}`, 'stina', 'X'), 404, /, a15 \(Name 15\), 14 more$/, 'the answer does not have the whole of a long list');
}

// ── I8 ──
{
  const board = (who: string) => `${HEAD}## Backlog\n\n## Done\n\n### Old\nx\n- **Assigned:** ${who}\n- **Id:** a:1\n\n### Older\nx\n- **Assigned:** kim\n- **Id:** a:2\n`;
  refused(add(board('kim'), 'person', 'Kim'), 409, /^2 cards are already assigned to "kim"[^]*To give them to the new one: --id kim\. For somebody else: another name, and another id/, 'I8: the id is on cards in Done');
  refused(add(board('code'), 'person', 'Kim'), 409, /^1 card is already/, 'I8: also on one');
  eq((add(board('kim'), 'person', 'Kim') as any).cards.map((k: any) => k.id), ['a:1', 'a:2'], 'I8: and they are listed');
  refused(add(board('KIM'), 'person', 'Kim'), 409, /^2 cards/, 'I8: in upper case too');
  refused(add(board('kim'), 'person', 'Kim', 'kim2'), 409, /--id kim\. For somebody else: another name/, 'I8: with another id the name would still take them');
  refused(add(board('kim-b').replace('kim\n', 'code\n'), 'person', 'Kim B'), 409, /^1 card is already assigned to "kim-b"[^]*For somebody else: --id with another id/, 'I8: here another id is enough');
  for (const [name, id] of [['Kim', 'kim'], ['Kim B', 'kim2'], ['Stina', undefined]] as const) eq(add(board('kim'), 'person', name, id).ok, true, `I8: CONTROL ${name} ${id ?? ''} is added`);
  eq(add(board('kim-b').replace('kim\n', 'code\n'), 'person', 'Kim B', 'kb').ok, true, 'I8: CONTROL and it is');
  eq(add(board('Kim Berg').replace('kim\n', 'code\n'), 'person', 'Kim Berg').ok, true, 'I8: CONTROL a name written by hand is nobody\'s old id');
  // A new name is not refused, but the cards it takes are counted.
  const named = `${HEAD}## Backlog\n\n### A\n- **Assigned:** Robin\n\n### B\n- **Assigned:** human\n\n## Own\n\n### C\n- **Assigned:** robin\n\n### D\n- **Assigned:** Stina\n\n## Done\n\n### E\n- **Assigned:** ROBIN\n`;
  const gained = (r: Result) => (r.ok ? r.gained : r.error);
  eq(gained(rename(named, 'human', 'Robin')), { open: 2, done: 1 }, 'I8: a new name says how many cards already had it, Done by itself');
  eq(gained(rename(named, 'human', 'Bo')), { open: 0, done: 0 }, 'I8: CONTROL a name that no card has');
  eq(gained(add(named, 'person', 'Robin', 'robin')), { open: 2, done: 1 }, 'I8: add says it too');
  // A card in Done keeps the id of somebody who is gone, and that is nothing to repair.
  const warned = (column: string) => repairPlanText(withCard(HEAD, 'kim').replace('## Backlog', `## ${column}`)).structure.map(s => s.kind);
  eq([warned('Done'), warned('Doing')], [[], ['card-warnings']], 'repair says nothing about who has a card in Done');
  eq(repairPlanText(withCard(HEAD, 'kim').replace('## Backlog', '## Done').replace('Text\n', 'Text\n- **Type:** robot\n')).structure.map(s => (s.warnings as string[]).length), [1], 'repair: CONTROL the other warnings in Done');
}

// ── I2 ──
// The check before the write, with a result that is wrong. The operations never make one, so the
// check is called by itself.
{
  const before = parsePlan(HEAD + LIST + COLS);
  const check = (text: string) => { const after = parsePlan(text); return __testing__.checkResult(before, after, 'codex', before.team); };
  eq(check(HEAD + LIST + COLS), null, 'I2: CONTROL the same text passes');
  for (const [what, text] of [['another card', (HEAD + LIST + COLS).replace('Text', 'Text!')], ['another header', (HEAD + LIST + COLS).replace('Intro.', 'Intro!')], ['two blank lines more', HEAD.replace('\n\n', '\n\n\n\n') + LIST + COLS], ['another list', HEAD + LIST.replace('Robin', 'Kim') + COLS], ['another name in its own line', (HEAD + LIST + COLS).replace(' Codex', ' Other')], ['another column', (HEAD + LIST + COLS).replace('## Backlog', '## Doing')]]) {
    eq(typeof check(text), 'string', `I2: ${what} is found`);
    const [codex] = before.team.filter(m => m.id === 'codex');
    refused(__testing__.finish(before, text.split('\n'), codex, before.team, () => ''), 500, /Nothing was saved/, `I2: ${what} is never written`);
  }
}

// ── At random ──
const seed = Number(process.argv[2]) || 1;
let state = seed;
const random = () => { state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0; return state / 2 ** 32; };
const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)];
const some = <T>(list: readonly T[], max: number): T[] => Array.from({ length: Math.floor(random() * (max + 1)) }, () => pick(list));
const PIECES = ['# P', 'Text.', '', '', '---', '- a list', '  indented', '<!-- a -->', '<!--', '-->', '```', '~~~', '\ufeff', '| a | b |', '> quote', '### a heading above', '- **Files:** a.ts', '- **Typ:** bug', '- **Id:** x',
  '- **Person human:** Robin', '- **Person kim:** Kim', '- **Person kim:** Kim B', '- **Agent codex:** Codex  ', '- **Agent codex:** <b>', '- **Agent me:** Me', '- **Person asa:** A\u030asa', '- **Agent bot:** Kim', '* **Agent grok:** Grok', '- **Agent kim:** Kim',
  'title: P', '***', '===', '[r]: https://example.com "t"', '[^1]: a note', '    more of it', '````', '````md', '~~~~', '`<!--`', '<!-- a --> - b', '1. one', '   goes on', '\t', '\u00a0', '<br>', '- **Person ob:** O\u2019Brien', '- **Person ob2:** O\'Brien', '- **Person kb:** Kim  B', '- **Person human:** Du', '- **Person kim:** Kim<!--'];
// Whole blocks, which single lines seldom become.
const STARTS = [[], [], [], ['---', 'title: P', '---', ''], ['---', 'title: P', ''], ['````', '```', '- **Agent codex:** Codex', '```', '````', ''], ['~~~~', '~~~', '- **Agent codex:** Codex', '~~~~'], ['[r]: https://example.com', '- **Person kim:** Kim']];
const WHO = ['human', 'code', 'kim', 'Kim', 'codex', 'Codex', '\u00c5sa', 'asa', 'Robin', 'nobody else', 'constructor', 'KIM', 'grok', 'stina', "o'brien", 'Kim  b'];
let done = 0, runs = 0;
for (let n = 0; n < 4000 && failed < 10; n++) {
  const header = [...pick(STARTS), ...some(PIECES, 8)];
  const column = (name: string) => [`## ${name}`, ...some(['', 'text under the heading', '<!-- x -->'], 1), ...Array.from({ length: Math.floor(random() * 3) }, (_, i) => [`### ${name} ${i}`, 'text', ...some([`- **Assigned:** ${pick(WHO)}`, '- **Agent codex:** Codex', '<!--', '- [ ] item'], 2), '']).flat()];
  const text = [...header, ...column('Backlog'), ...column('Own'), ...column('Done')].join(random() < 0.1 ? '\r\n' : '\n');
  const plan = parsePlan(text);
  const start = write(plan);
  const where = `seed ${seed}, number ${n}: ${JSON.stringify(text)}`;
  if (write(parsePlan(start)) !== start) eq('changed', 'the same', `random: a second write changes nothing, ${where}`);
  let asked: string | null | undefined = null;
  const r: Result = pick<() => Result>([
    () => { asked = pick([undefined, 'grok', 'x', 'kim']); return addMember(start, { kind: pick(['person', 'agent']), name: pick(['Codex', 'Kim', 'Kim  B', "O'Brien", '\u00c5sa', 'Grok', 'Robin', 'Stina', 'Ingen', '<b>']), id: asked }); },
    () => renameMember(start, pick(WHO), pick(['Codex', 'Robin', 'Stina', 'Kim', 'Bo'])),
    () => deleteMember(start, pick(WHO)),
  ])();
  runs++;
  if (!r.ok) { if (r.status === 500) eq(r.error, 'no 500', `random: ${where}`); continue; }
  done++;
  const after = parsePlan(r.out);
  // Line by line, without asking the code that is tested: the lines of `more` that are not in
  // `fewer`, when the rest is the same and in the same order.
  const extra = (more: string[], fewer: string[]) => { const left: string[] = []; let j = 0; for (const l of more) { if (l === fewer[j]) j++; else left.push(l); } return j === fewer.length ? left : null; };
  const [a, b] = [start.split('\n'), r.out.split('\n')];
  const own = (l: string) => l.startsWith(`- **${r.member.kind === 'person' ? 'Person' : 'Agent'} ${r.member.id}:** `);
  let touched: string[] | null;
  if (a.length === b.length) touched = a.flatMap((l, i) => (l === b[i] ? [] : [l, b[i]]));
  else touched = b.length > a.length ? extra(b, a) : extra(a, b);
  if (touched === null || touched.filter(l => !own(l)).some(l => l !== '') || touched.filter(l => l === '').length > 1 || touched.filter(own).length < 1) eq(touched, 'its own line and at most one blank line', `I2, random: ${where}`);
  const identity = (p: Plan) => JSON.stringify(cards(p).map(k => [k.id, k.raw]));
  if (identity(after) !== identity(plan)) eq('changed', 'the same', `I2, random: the cards, ${where}`);
  if (write(after) !== r.out) eq('changed', 'the same', `random: the result is read back, ${where}`);
  const known = new Set(after.team.map(m => m.id));
  const lost = plan.columns.flatMap((c, i) => (c.id === 'done' ? [] : c.cards.filter((k, j) => plan.team.some(m => m.id === k.assigned) && (after.columns[i].cards[j].assigned !== k.assigned || !known.has(k.assigned as string)))));
  if (lost.length) eq(lost.map(k => k.title), [], `I7, random: ${where}`);
  // Only the words that can be an id: a name written by hand was meant for the one with that name.
  const inherited = asked === null ? [] : cards(plan).filter((k, i) => k.assigned !== null && /^[a-z][a-z0-9._-]*$/i.test(k.assigned) && !plan.team.some(m => m.id === k.assigned) && cards(after)[i].assigned === r.member.id && k.assigned.toLowerCase() !== asked);
  if (inherited.length) eq(inherited.map(k => k.title), [], `I8, random: ${where}`);
  if (after.team.some(m => nameError(m.name ?? 'x') !== null)) eq(after.team, 'only allowed names', `I4, random: ${where}`);
}
eq([runs > 3000, done > 300], [true, true], `random: enough changes were made (${done} of ${runs}, seed ${seed})`);

// The made-up plans, each with three lines more.
for (const { name, path } of samplePlans().plans.filter(p => existsSync(p.path))) {
  let text = write(parsePlan(readFileSync(path, 'utf8')));
  const before = parsePlan(text);
  for (const [kind, who, id] of [['person', 'Stina', undefined], ['agent', 'Hal', undefined], ['person', 'S\u00f8ren', 'soren']] as const) { const r = add(text, kind, who, id); eq(r.ok, true, `${name}: ${who} is added (${out(r).slice(0, 200)})`); if (r.ok) text = r.out; }
  const after = parsePlan(text);
  eq([after.team.length - before.team.length, JSON.stringify(cards(after).map(k => [k.id, k.raw])) === JSON.stringify(cards(before).map(k => [k.id, k.raw])), write(after) === text, repairPlanText(text).errors], [3, true, true, []], `${name}: read back, with the same cards`);
}

console.log(`\nteam-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
