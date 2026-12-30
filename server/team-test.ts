// The people and agents: the list `team` in config.json (team.ts), and adding, renaming and removing
// one (team-ops.ts). Pure functions, no server. The commands, the API and the file on disk are in
// team-e2e-test.ts.
//
// Each group is one promise:
//
//   I1  The same text gives the same model on every computer, whoever is in the list.
//   I2  A change touches its own entry. Every other entry stays as it is, also one that is not read.
//   I3  No name outside the allowed characters reaches the model.
//   I4  What is written in Assigned is an id in the list, or what the card already has.
//   I5  Nobody who has cards outside Done can be removed, in any project.
//   I6  Nobody silently gets the cards of somebody else.
//   I7  No agent signs as a person.
//   I8  Nobody is removed while a project has cards for them that could not be given away.
import { parseCommentLine } from './card-comments.ts';
import { CLIENT_WRITERS } from './card-history.ts';
import { createCardCore } from './create-card.ts';
import { message } from './messages.ts';
import { parsePlan, serializePlan } from './parser.ts';
import type { Card } from './parser.ts';
import { patchCardCore } from './patch-core.ts';
import { repairPlanText } from './repair-ids.ts';
import { assigneeId, idFromName, MCP_WRITER, nameProblem, readTeam, signingAgent } from './team.ts';
import { addMember, deleteMember, reassignOpenCards, renameMember } from './team-ops.ts';
import { deleteAndGive } from './team-give.ts';
import { ProjectFileError } from './project-file.ts';
import type { AssignedCard, TeamOpDone, TeamOpFail } from './team-ops.ts';
import type { ReadVersion } from './project-file.ts';

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else { failed++; console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`); }
}

const members = (entries: unknown[]) => readTeam(entries).map(m => `${m.kind} ${m.id}${m.name === null ? '' : ` ${m.name}`}${m.builtIn ? ' *' : ''}`);
const BUILT_IN = ['person human *', 'agent code *'];
const agent = (id: string, name: string) => ({ id, kind: 'agent', name });
const person = (id: string, name: string) => ({ id, kind: 'person', name });
const [ROBIN, KIM, CODEX] = [person('human', 'Robin'), person('kim-berg', 'Kim Berg'), agent('codex', 'Codex')];
const LIST = [ROBIN, KIM, CODEX];

// Both kinds of answer in one, since the tests are not checked as strict.
type Result = { ok: boolean; } & Partial<Omit<TeamOpDone, 'ok'>> & Partial<Omit<TeamOpFail, 'ok'>>;
const add = (list: unknown[], kind: unknown, name: unknown, id?: unknown, cards: AssignedCard[] = []): Result => addMember(list, { kind, name, id }, cards);
const rename = (list: unknown[], who: unknown, name: unknown): Result => renameMember(list, who, name);
const remove = (list: unknown[], who: unknown, cards: AssignedCard[] = []): Result => deleteMember(list, who, cards);
const out = (r: Result) => (r.ok ? r.entries : `${r.status} ${r.error}`);
const refused = (r: Result, status: number, says: RegExp, label: string) => eq([r.ok ? 'done' : r.status, r.ok ? '' : says.test(r.error)], [status, true], `${label} (${r.error})`);
const cardOf = (assigned: string, column = 'backlog', project = 'P'): AssignedCard => ({ project, id: 'a:1', title: 'Card', column, assigned });

// A world of plans in memory, for `deleteAndGive`. Each project's path is its name.
type Over = { isPaused?: (project: string) => boolean; drain?: (project: string) => boolean; isLocked?: (project: string, id: string) => boolean; unreadable?: string; savedDuring?: string; full?: string; notNoted?: string; late?: AssignedCard; };
function give(who: unknown, giveTo: unknown, plans: Record<string, string | null>, { unreadable, savedDuring, full, notNoted, late, ...over }: Over = {}) {
  const files = { ...plans };
  const writes: string[] = [], logged: string[] = [], log: string[] = [];
  const run = (): Result => deleteAndGive(LIST, who, giveTo, Object.keys(plans).map(name => ({ name, path: name })), {
    isPaused: () => false, drain: () => true, isLocked: () => false, ...over,
    read(path) {
      if (path === unreadable) throw new ProjectFileError(message('file-unreadable', { path: 'PLAN.md', reason: 'EACCES' }));
      const text = files[path];
      if (path === savedDuring) files[path] = `${text}saved\n`;
      return text === null ? null : { text } as ReadVersion;
    },
    log({ project, from, to, cards }) { log.push(`${project} ${from} ${to} ${cards} ${writes.includes(project)}`); },
    replace(path, text, was) {
      if (path === full) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      if (was?.text !== files[path]) throw new ProjectFileError(message('file-changed'), 409, 1);
      files[path] = text;
      writes.push(path);
    },
    written(project, _path, cards) {
      if (project === notNoted) throw new Error('the file is gone');
      logged.push(`${project} ${cards.length}`);
    },
    // A plan that cannot be read is left out, as in index.ts.
    cards: () => [...Object.entries(files).flatMap(([project, text]) => {
      try {
        return parsePlan(text!).columns.flatMap(c => c.cards.flatMap(k => (k.assigned === null ? [] : [{ project, id: k.id, title: k.title, column: c.id, assigned: k.assigned }])));
      } catch { return []; }
    }), ...(late ? [late] : [])],
  });
  let r: Result;
  // What the log of the server gets.
  const errors: string[] = [], { error } = console;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
  try { r = run(); } catch (e) { r = { ok: false, status: 500, error: `it threw: ${(e as Error).message}` }; } finally { console.error = error; }
  return { r, files, writes, logged, log, errors };
}

/** A plan with one card that is assigned to `who`. */
const withCard = (who: string) => `# P\n\n## Backlog\n\n### Card\nText\n- **Assigned:** ${who}\n- **Id:** a:1\n`;
const only = (text: string): Card => parsePlan(text).columns[0].cards[0];

// ── What the board gets ──
// Each refusal has a code, and its text in messages.ts has every value it needs: a name or a card
// that is missing would be shown as `{who}`.
{
  const table: [string, Result, number, string][] = [
    ['an empty name', add([], 'agent', ' '), 400, 'team-name-empty'],
    ['a long name', add([], 'agent', 'x'.repeat(41)), 400, 'team-name-long'],
    ['a tag in a name', add([], 'agent', '<b>x</b>'), 400, 'team-name-signs'],
    ['a word with a meaning', rename([], 'human', 'Alla'), 400, 'team-reserved'],
    ['a name without an id', add([], 'person', 'S\u00f8ren'), 400, 'team-id-needed'],
    ['an id with a capital', add([], 'person', 'Kim', 'Kim'), 400, 'team-id-signs'],
    ['an id that is taken', add(LIST, 'agent', 'Codex'), 409, 'team-id-taken'],
    ['a name that is taken', rename(LIST, 'code', 'robin'), 409, 'team-taken'],
    ['an id that is on cards', add([], 'agent', 'Grok', undefined, [cardOf('grok')]), 409, 'team-id-on-cards'],
    ['somebody who is gone', rename([], 'grok', 'G'), 404, 'team-unknown'],
    ['the same name', rename(LIST, 'human', 'Robin'), 409, 'team-name-same'],
    ['no name to remove', remove([], 'human'), 400, 'team-no-name'],
    ['cards outside Done', remove(LIST, 'codex', [cardOf('codex')]), 409, 'team-has-cards'],
    ['the cards to the one who is removed', give('codex', 'Codex', {}).r, 400, 'team-give-same'],
    ['a project that is left', give('codex', 'code', { P: null }).r, 409, 'team-cards-left'],
  ];
  for (const [what, r, status, code] of table) {
    const text = r.code ? message(r.code, r.params).error : '';
    eq([r.status, r.code, text !== '' && !/[{}]/.test(text)], [status, code, true], `code: ${what} (${text || r.error})`);
  }
  eq(table[12][1].params, { id: 'codex', who: 'Codex', count: 1, projects: 1 }, 'code: the values say who, and how many cards in how many projects');
}

// ── I7 ──
eq(['codex', 'code', 'design', 'human', 'kim-berg', 'Codex', 'Kim Berg', 'grok', 'constructor', '', undefined, null, ['codex']].map(id => signingAgent(readTeam(LIST), id)),
  ['codex', 'code', null, null, null, null, null, null, null, null, null, null, null], 'I7: only the id of an agent in the list signs');
eq([signingAgent(readTeam([agent('human', 'Bot')]), 'human'), members([agent('human', 'Bot'), person('code', 'Robin')])], [null, BUILT_IN], 'I7: an entry cannot make human an agent, or an agent a person');

// ── I1 ──
for (const [who, id, codes] of [['human', 'human', []], ['Human', 'human', []], ['m\u00e4nniska', 'human', []], ['CODE', 'code', []], ['codex', 'codex', []], ['Codex', 'codex', []], ['constructor', 'constructor', []],
  // What nobody can have as an id: a name, a word with a meaning of its own, and other letters.
  ['Kim Berg', 'Kim Berg', ['warn-assigned']], ['Nobody', 'Nobody', ['warn-assigned']], ['ingen', 'ingen', ['warn-assigned']],
  ['ma\u0308nniska', 'ma\u0308nniska', ['warn-assigned']], ['__proto__', '__proto__', ['warn-assigned']], ['a'.repeat(33), 'a'.repeat(33), ['warn-assigned']]] as const) {
  const text = withCard(who), card = only(text);
  eq([card.assigned, card.warningCodes.map(w => w.code), serializePlan(parsePlan(text), [])], [id, codes, text.replace('** m\u00e4nniska\n', '** human\n')], `I1: Assigned ${JSON.stringify(who)}, and the file is written back as it is, except for the Swedish word`);
  eq(repairPlanText(text).structure.length, codes.length, `I1: repair says the same: ${JSON.stringify(who)}`);
}
eq(only(withCard('Kim Berg')).warnings, ['the assignee "Kim Berg" is not an id. Write the id of a person or an agent, for example human'], 'I1: the warning says what is wrong');
eq(repairPlanText('# P\n\n- **Person human:** Robin\n- **Agent Codex:** x\n\n## Backlog\n').structure, [], 'I1: text above the first column is only text');

// ── Reading ──
eq([members([]), readTeam().length], [BUILT_IN, 2], 'without a list there are the built-in ones, without names');
eq(members(LIST), ['person human Robin *', 'agent code *', 'person kim-berg Kim Berg', 'agent codex Codex'], 'the built-in ones first, then the entries in their order');
eq(members([agent('codex', 'One'), person('x', 'X'), agent('codex', 'Two')]), [...BUILT_IN, 'agent codex Two', 'person x X'], 'of two entries with the same id the last one is read');
eq(members([{ ...CODEX, color: 'red' }]), [...BUILT_IN, 'agent codex Codex'], 'an entry with a key that nobody knows is read');

// Entries that are not right.
const NOT_READ: unknown[] = [null, 5, 'codex', [], {}, { id: 'codex' }, { ...CODEX, name: undefined }, { ...CODEX, name: 5 }, { ...CODEX, kind: 'bot' }, { ...CODEX, kind: undefined },
  agent('Codex', 'Codex'), agent('3po', 'X'), agent('me', 'X'), agent('ingen', 'X'), agent('terminal', 'X'), agent('', 'X'), agent('a'.repeat(33), 'X'), agent('human', 'Bot'), person('code', 'Robin'), { ...CODEX, id: 5 }];
const BAD_NAMES = ['<img src=x onerror=alert(1)>', 'a\u202eb', 'a\u2066b', 'a\u001b[31mb', 'a\u200db', 'a\u3164', '\u3164', 'a\ufe0f', 'a\u034fb', 'x'.repeat(41), '**Robin**', '`x`', '[x](y)', '&lt;', '-x', 'a"b', 'a\u0007', 'a\u2028b', '\ud83e\udd16', '', ' '];
for (const entry of [...NOT_READ, ...BAD_NAMES.map(n => agent('codex', n))]) {
  const list = [entry, KIM], what = JSON.stringify(entry);
  eq(members(list), [...BUILT_IN, 'person kim-berg Kim Berg'], `I3: not read, and no obstacle for the others: ${what}`);
  eq([out(add(list, 'agent', 'Grok')), out(rename(list, 'kim-berg', 'Kim')), out(remove(list, 'kim-berg'))], [[entry, KIM, agent('grok', 'Grok')], [entry, person('kim-berg', 'Kim')], [entry]], `I2: it stays as it is: ${what}`);
}
for (const name of BAD_NAMES) eq([nameProblem(name) !== null, String(out(add([], 'agent', name, 'x'))).startsWith('400 '), String(out(rename([], 'code', name))).startsWith('400 ')], [true, true, true], `I3: refused when it is written too: ${JSON.stringify(name)}`);
for (const name of ['Robin', '\u00c5sa \u00d6berg', "O'Brien", 'O\u2019Brien', '3PO', 'R&D (Oslo)', '\u042e\u043b\u044f', '\u674e\u96f7', 'x'.repeat(40), 'Grok 4.1']) eq(nameProblem(name), null, `a name that works: ${name}`);
eq(nameProblem('a'.repeat(39) + 'e\u0301'), null, 'the length is counted after NFC');

// ── Who is meant ──
const MANY = [ROBIN, KIM, person('asa', '\u00c5sa \u00d6berg'), CODEX, agent('robin', 'Bot'), person('two-a', 'Same'), person('two-b', 'Same')];
for (const [who, id] of [['codex', 'codex'], ['CODEX', 'codex'], ['Kim Berg', 'kim-berg'], ['kim berg', 'kim-berg'], ['\u00c5sa \u00d6berg', 'asa'], ['A\u030asa O\u0308berg', 'asa'], ['a\u030aSA o\u0308BERG', 'asa'], ['m\u00e4nniska', 'human'], ['human', 'human'],
  // An id goes before a name: `Robin` is the name of human here, and the id of another.
  ['Robin', 'robin'], ['robin', 'robin'], ['Same', null], ['Kim', null], ['constructor', null], ['toString', null], ['', null]] as const) {
  eq(assigneeId(readTeam(MANY), who), id, `who: ${JSON.stringify(who)}`);
}

// ── I4 ──
{
  const deps: any = { columnNotFoundMsg: () => ({ error: 'x' }), sectionNotFoundMsg: () => 'x', autoArchiveOverflow: () => ({ archived: [], notices: [] }), appendEvent() {}, writerFromReq: () => 'code', finishWrite() {}, columnsToJson: (c: unknown) => c };
  const team = readTeam(MANY);
  const make = (assigned: string) => {
    const r = createCardCore({ team, path: '/x', projectName: 'P', parsed: parsePlan(withCard('code')), body: { title: 'New', assigned }, req: { headers: {} }, deps, deferWrite: true });
    return r.ok ? /### New\n(?:.*\n)*?- \*\*Assigned:\*\* (.*)\n/.exec(r.out)?.[1] : r;
  };
  const change = (assigned: unknown, was = 'code', more = {}) => {
    const parsed = parsePlan(withCard(was));
    const r = patchCardCore({ team, parsed, cardId: 'a:1', foundCard: parsed.columns[0].cards[0], body: { assigned, ...more }, projectName: 'P', deps });
    return r.ok ? /- \*\*Assigned:\*\* (.*)\n/.exec(r.out)?.[1] : r;
  };
  for (const [who, id] of [['codex', 'codex'], ['Codex', 'codex'], ['kim berg', 'kim-berg'], ['Robin', 'robin'], ['M\u00c4NNISKA', 'human'], ['A\u030asa O\u0308berg', 'asa']]) eq([make(who), change(who)], [id, id], `I4: ${who} is stored as the id, on a new card and on a changed one`);
  for (const who of ['Pelle', 'Same', 'constructor']) {
    for (const [r, what] of [[make(who), 'new'], [change(who), 'changed']] as const) {
      eq(r, { ok: false, status: 400, error: `unknown assignee '${who}'. It should be human, code, kim-berg, asa, codex, robin, two-a or two-b. To add somebody: wahss team add person|agent "Name"` }, `I4: ${who} on a ${what} card is refused, and the answer has the ids and the command`);
    }
  }
  // The card has somebody from another computer.
  eq([change('grok', 'grok'), change('Grok', 'grok', { title: 'Other' }), change('Pelle Ek', 'Pelle Ek')], ['grok', 'grok', 'Pelle Ek'], 'I4: what the card already has is accepted, also when nobody here has it');
  eq(change('', 'grok'), undefined, 'I4: and it can be cleared');
  eq((change('grok', 'grook') as { status?: number; }).status, 400, 'I4: CONTROL another unknown id is refused');
  eq(change('Kim Berg', 'Kim Berg'), 'kim-berg', 'I4: a name by hand on the card becomes the id when the field is set');
  // `bo` is somebody on another computer, and here it is the name of `bosse`.
  const parsed = parsePlan(withCard('bo'));
  const kept = patchCardCore({ team: readTeam([person('bosse', 'Bo')]), parsed, cardId: 'a:1', foundCard: parsed.columns[0].cards[0], body: { assigned: 'bo', title: 'Other' }, projectName: 'P', deps });
  eq(kept.ok && /\*\*Assigned:\*\* (.*)/.exec(kept.out)?.[1], 'bo', 'I6: an id that comes back unchanged is not taken for somebody with that name');
}

// ── The id from the name ──
for (const [name, id] of [['Kim', 'kim'], ['\u00c5sa \u00d6berg', 'asa-oberg'], ['A\u030asa', 'asa'], ['Grok 4.1', 'grok-4-1'], ["O'Brien", 'o-brien'], ['O\u2019Brien', 'o-brien'], ['S\u00f8ren', null], ['Wei\u00df', null], ['\u042e\u043b\u044f', null], ['\u674e\u96f7', null], ['3PO', null], ['Me', null], ['Ingen', null], ['All', null], ['x'.repeat(33), null], ['\u2460b', null]] as const) eq(idFromName(name), id, `the id of ${name}`);
for (const id of ['codex', 'kim-berg', 'a.b_c-9', 'a'.repeat(32)]) {
  eq([add([], 'agent', 'Somebody', id).ok, parseCommentLine(`> - **2030-01-01 10:00 ${id}:** x`)?.author, only(withCard(id)).assigned], [true, id, id], `an id that is accepted can be on a card and the author of a comment: ${id}`);
}

// ── Adding ──
eq(add(LIST, 'agent', 'Grok'), { ok: true, entries: [...LIST, agent('grok', 'Grok')], member: { id: 'grok', kind: 'agent', name: 'Grok', builtIn: false } }, 'add: last in the list');
eq(out(add([], 'person', ' A\u030asa  O\u0308berg ')), [person('asa-oberg', '\u00c5sa \u00d6berg')], 'add: the name is saved in one form of Unicode, without space around it');
eq(out(add([], 'person', 'S\u00f8ren', 'soren')), [person('soren', 'S\u00f8ren')], 'add: with an id that was chosen');
for (const [what, [kind, name, id], status, says] of [
  ['no kind', [undefined, 'Codex'], 400, /"person" or "agent"/], ['another kind', ['bot', 'Codex'], 400, /"person" or "agent"/], ['no name', ['agent', undefined], 400, /name must be a string/], ['an empty name', ['agent', '  '], 400, /cannot be empty/],
  ['a name without an id', ['person', 'S\u00f8ren'], 400, /--id/], ['a reserved id', ['person', 'Kim', 'all'], 400, /meaning of its own/], ['an id in upper case', ['person', 'Kim', 'Kim'], 400, /lower-case/], ['an id that is no string', ['person', 'Kim', 5], 400, /lower-case/], ['an empty id', ['person', 'Kim', ''], 400, /lower-case/],
  ['an id that exists', ['agent', 'Another', 'codex'], 409, /already somebody with the id "codex"[^]*rename codex/], ['a built-in id', ['agent', 'Code'], 409, /id "code"[^]*rename code/],
  ['a name that exists', ['agent', 'CODEX', 'other'], 409, /already means codex/], ['a name that is an id', ['person', 'Kim-Berg', 'x'], 409, /already means kim-berg/], ['a name that is another\'s name', ['person', 'robin', 'x'], 409, /already means human \(Robin\)/],
  ['a name with several spaces', ['person', 'Kim  Berg', 'x'], 409, /already means kim-berg/],
  ['an id that is somebody\'s name', ['agent', 'Bot', 'robin'], 409, /"robin" already means human/], ['a word for human', ['agent', 'M\u00e4nniska', 'x'], 409, /already means human/], ['a word for human, in another form of Unicode', ['agent', 'Ma\u0308nniska', 'x'], 409, /already means human/],
] as [string, unknown[], number, RegExp][]) refused(add(LIST, kind, name, id), status, says, `add, refused: ${what}`);
refused(add([person('o-brien', "O'Brien")], 'person', 'O\u2019Brien', 'x'), 409, /already means o-brien/, 'add, refused: the same name with another apostrophe');

// ── I6 ──
for (const [column, project] of [['backlog', 'P'], ['done', 'P'], ['backlog', 'Q']]) {
  const cards = [cardOf('human'), cardOf('grok', column, project)];
  const r = add([], 'agent', 'Grok', undefined, cards);
  refused(r, 409, /1 card is already assigned to "grok"[^]*--id grok/, `I6: a card in ${column} in ${project} already has the id`);
  eq(r.cards, [{ project, id: 'a:1', title: 'Card', column }], 'I6: and the answer lists it');
  const [asked, other] = [add([], 'agent', 'Grok', 'grok', cards), add([], 'agent', 'Grok', 'grok-2', cards)];
  eq([asked.ok, asked.gained, other.ok, 'gained' in other], [true, 1, true, false], 'I6: the id was asked for, which says how many cards it had, or is another');
}
refused(add([], 'agent', 'Grok', null, [cardOf('grok')]), 409, /already assigned/, 'I6: null does not ask for an id');
eq(add([], 'agent', 'Grok', undefined, [cardOf('Grok 4'), cardOf('grok-2')]).ok, true, 'I6: CONTROL other words are no obstacle');

// ── Renaming ──
eq(rename([], 'human', 'Robin'), { ok: true, entries: [ROBIN], member: { id: 'human', kind: 'person', name: 'Robin', builtIn: true } }, 'rename: a built-in one gets an entry');
eq(out(rename(LIST, 'Kim Berg', 'Kim')), [ROBIN, person('kim-berg', 'Kim'), CODEX], 'rename: only its own entry, and the id stays');
eq(out(rename([{ ...CODEX, color: 'red' }], 'codex', 'Cody')), [{ ...agent('codex', 'Cody'), color: 'red' }], 'rename: a key that nobody knows stays');
eq(out(rename([agent('codex', 'One'), agent('codex', 'Two')], 'codex', 'Three')), [agent('codex', 'Three'), agent('codex', 'Three')], 'rename: both of two entries with the id');
eq(out(rename(LIST, 'codex', 'CODEX')), [ROBIN, KIM, agent('codex', 'CODEX')], 'rename: its own id is no obstacle');
eq(rename(LIST, 'human', 'M\u00e4nniska').ok, true, 'rename: the word for human is free for human');
refused(rename(LIST, 'codex', 'Codex'), 409, /already has the name/, 'rename, refused: the same name');
refused(rename(LIST, 'codex', 'Robin'), 409, /already means human/, 'rename, refused: another\'s name');
refused(rename(LIST, 'codex', 'kim-berg'), 409, /already means kim-berg/, 'rename, refused: another\'s id');
refused(rename(LIST, 'stina', 'Stina'), 404, /nobody called "stina"[^]*human \(Robin\), code, kim-berg \(Kim Berg\)/, 'rename, refused: nobody with that name');
refused(rename(LIST, 'constructor', 'Stina'), 404, /nobody called/, 'rename, refused: constructor');
refused(rename(Array.from({ length: 30 }, (_, i) => agent(`a${i}`, `Name ${i}`)), 'x', 'Y'), 404, /a17 \(Name 17\), 12 more$/, 'the message does not have the whole of a long list');

// ── Removing, and I5 ──
eq(remove(LIST, 'codex'), { ok: true, entries: [ROBIN, KIM], member: { id: 'codex', kind: 'agent', name: 'Codex', builtIn: false } }, 'delete: only its own entry');
eq(out(remove([agent('codex', 'One'), KIM, agent('codex', 'Two')], 'codex')), [KIM], 'delete: both of two entries with the id');
eq(remove(LIST, 'human', [cardOf('human')]), { ok: true, entries: [KIM, CODEX], member: { id: 'human', kind: 'person', name: null, builtIn: true } }, 'delete: only the name of a built-in one, also when it has cards');
refused(remove(LIST, 'code'), 400, /built in and has no name/, 'delete, refused: a built-in one without a name');
for (const [column, project] of [['backlog', 'P'], ['doing', 'Q'], ['own', 'Q']]) {
  const r = remove(LIST, 'codex', [cardOf('human'), cardOf('codex', 'done'), cardOf('codex', column, project)]);
  eq([r.status, r.cards, r.error?.includes(`"Card" (a:1) in ${column} in ${project}.`)], [409, [{ project, id: 'a:1', title: 'Card', column }], true], `I5: a card in ${column} in ${project} stops it, and is listed`);
}
eq(remove(LIST, 'codex', [cardOf('codex', 'done'), cardOf('human')]).ok, true, 'I5: a card in Done does not stop it, nor somebody else\'s');
{
  const r = remove(LIST, 'codex', Array.from({ length: 12 }, () => cardOf('codex')));
  eq([/12 cards outside Done/.test(r.error ?? ''), / and 2 more\. /.test(r.error ?? ''), r.cards?.length, r.params?.count], [true, true, 12, 12], 'I5: many cards are counted, and the text has the first ones');
  eq(r.error?.endsWith('Nothing was saved. To give them to somebody: wahss team delete codex --give-to ID'), true, 'I5: and says how they are given away');
  const two = remove(LIST, 'codex', [cardOf('codex'), cardOf('codex', 'doing', 'Q'), cardOf('codex', 'own', 'Q'), cardOf('codex', 'done', 'R')]);
  eq([two.params?.count, two.params?.projects], [3, 2], 'I5: the projects are counted too, without the ones that only have cards in Done');
}

// ── Giving the cards away ──
// Every kind of line that must stay: text that looks like a field, a comment in HTML, a comment on the
// card, a heading, a card without an id, two with the same title, and a value in upper case.
const RICH = `# P

Intro with - **Assigned:** codex

## Backlog

### Heading

### Same
Text about codex
<!--
- **Assigned:** codex
-->
- **Type:** bug
- **Assigned:** codex
- **Color:** codex

> - **2030-01-01 10:00 codex:** I am codex

### Same
- **Assigned:** Codex
- **Id:** a:2

### Other's
- **Assigned:** human
- **Id:** a:3

### Nobody's
- **Id:** a:4

## Own column

#### In an own column
- **Assigned:** codex
- **Id:** a:5

## Done

### Finished
- **Assigned:** codex
- **Id:** a:6
`;
const GIVEN = RICH.replace('bug\n- **Assigned:** codex', 'bug\n- **Assigned:** kim-berg').replace('- **Assigned:** Codex', '- **Assigned:** kim-berg').replace('- **Assigned:** codex\n- **Id:** a:5', '- **Assigned:** kim-berg\n- **Id:** a:5');
{
  const r = reassignOpenCards(parsePlan(RICH), 'codex', 'kim-berg');
  eq([r.out, r.cards.length, r.twice], [GIVEN, 3, null], 'give: only the assignee of the cards outside Done is changed, and the rest is byte for byte the same');
  eq(reassignOpenCards(parsePlan(RICH), 'stina', 'kim-berg').out, RICH, 'give: CONTROL somebody without cards changes nothing');
  const twice = withCard('human').replace('- **Id:**', '- **Assigned:** codex\n- **Id:**');
  eq(reassignOpenCards(parsePlan(twice), 'codex', 'code').twice, { title: 'Card', count: 2 }, 'give: a card with the field on two lines is found');
}

const PLANS = { P: RICH, Q: withCard('codex') };
{
  const { r, files, writes, logged, log } = give('Codex', 'Kim Berg', { ...PLANS, R: withCard('human') });
  eq([r.ok, r.ok && r.entries, r.moved], [true, [ROBIN, KIM], { cards: 4, projects: 2 }], 'give: by name, and the one is removed');
  eq([files, writes, logged], [{ P: GIVEN, Q: withCard('kim-berg'), R: withCard('human') }, ['P', 'Q'], ['P 3', 'Q 1']], 'give: each project with cards is written once, and the others not at all');
  eq(log.map(l => l.replace(/[^ ,]*:same[^ ,]*/, 'same')), ['P codex kim-berg same,a:2,a:5 false', 'Q codex kim-berg a:1 false'], 'give: the log has the ids of the cards, before the file is written');
}
// What stops one project does not stop the others, and nobody is removed.
const Q_LEFT = { P: GIVEN, Q: PLANS.Q };
for (const [what, plans, over, left, files] of [
  ['a pause', PLANS, { isPaused: p => p === 'Q' }, { cards: 1, code: 'project-paused' }, Q_LEFT],
  ['a pause, and no card is seen', { ...PLANS, Q: withCard('human') }, { isPaused: p => p === 'Q' }, { cards: 0, code: 'project-paused' }, { P: GIVEN, Q: withCard('human') }],
  ['a pause, and no file', { ...PLANS, Q: null }, { isPaused: p => p === 'Q' }, { cards: null, code: 'project-paused' }, { P: GIVEN, Q: null }],
  ['a queue that is not empty', PLANS, { drain: p => p !== 'Q' }, { cards: 1, code: 'queue-not-saved' }, Q_LEFT],
  ['a locked card', PLANS, { isLocked: (p, id) => p === 'Q' && id === 'a:1' }, { cards: 1, code: 'cards-locked' }, Q_LEFT],
  ['a file that is missing', { ...PLANS, Q: null }, {}, { cards: null, code: 'plan-missing' }, { P: GIVEN, Q: null }],
  ['a file that is no plan', { ...PLANS, Q: '## Backlog\n\n## Backlog\n' }, {}, { cards: null, code: 'plan-column-twice' }, { P: GIVEN, Q: '## Backlog\n\n## Backlog\n' }],
  ['a file that cannot be read', PLANS, { unreadable: 'Q' }, { cards: null, code: 'file-unreadable' }, Q_LEFT],
  ['a field on two lines', { ...PLANS, Q: withCard('human\n- **Assigned:** codex') }, {}, { cards: 1, title: 'Card', code: 'field-twice' }, { P: GIVEN, Q: withCard('human\n- **Assigned:** codex') }],
  ['a full disk', PLANS, { full: 'Q' }, { cards: 1, code: 'plan-not-saved' }, Q_LEFT],
  ['a file that was saved meanwhile', PLANS, { savedDuring: 'Q' }, { cards: 1, code: 'file-changed' }, { P: GIVEN, Q: `${PLANS.Q}saved\n` }],
] as [string, Record<string, string | null>, Over, object, object][]) {
  // The one that is left is first in one run and last in the other.
  for (const order of [['P', 'Q'], ['Q', 'P']]) {
    const world = give('codex', 'kim-berg', Object.fromEntries(order.map(p => [p, plans[p]])), over);
    const { r } = world;
    const shown = r.left?.map(({ error: _error, params: _params, project, ...rest }) => ({ project, ...rest }));
    eq([r.ok, r.status, r.code, shown, r.moved], [false, 409, 'team-cards-left', [{ project: 'Q', ...left }], { cards: 3, projects: 1 }], `I8, ${what}: the answer says what was moved, what is left and why`);
    eq([world.files.P, world.files.Q], Object.values(files), `I8, ${what}: the other project is written, and this one is as it was`);
    eq(world.errors.map(l => /^Q: .*ENOSPC/.test(l)), what === 'a full disk' ? [true] : [], `I8, ${what}: only what nobody expected is in the log (${world.errors})`);
    eq((r.error?.split('\n').at(-1)?.match(/\bQ\b/g) ?? []).length, 1, `I8, ${what}: the line has the name of the project once (${r.error})`);
    eq([/codex \(Codex\) is still in the list\. Cards that were moved: 3 cards in 1 project\./.test(r.error ?? ''), /\n\u2022 .*\bQ\b/.test(r.error ?? ''), /[{}]/.test(r.error ?? '')], [true, true, false], `I8, ${what}: and so does the text (${r.error})`);
  }
}
{
  // The rest is taken by the next try.
  const first = give('codex', 'code', PLANS, { isPaused: p => p === 'Q' });
  const { r, files, writes } = give('codex', 'code', first.files);
  eq([r.ok, r.moved, writes, files.Q], [true, { cards: 1, projects: 1 }, ['Q'], withCard('code')], 'I8: a new try takes the rest, and does not write what is done');
}
{
  const many = `# P\n\n## Backlog\n${Array.from({ length: 7 }, (_, i) => `\n### C${i}\n- **Assigned:** codex\n- **Id:** c:${i}\n`).join('')}`;
  eq(give('codex', 'code', { P: many }, { isLocked: (_, id) => id !== 'c:0' }).r.left?.[0].params, { cards: '"C1", "C2", "C3", "C4", "C5", +1' }, 'I8: the locked cards are named, and only the first ones');
}
{
  // Another program saves a card for the one who is removed, after its project was written.
  const { r } = give('codex', 'code', PLANS, { late: cardOf('codex', 'doing', 'P') });
  eq([r.ok, r.code, r.moved, r.cards?.length], [false, 'team-has-cards', { cards: 4, projects: 2 }, 1], 'I8: a card that comes last stops the removal');
  eq([/Nothing was saved/.test(r.error ?? ''), r.error?.includes('Cards that were moved: 4 cards in 2 projects. To give them')], [false, true], `I8: and the text says what was moved (${r.error})`);
  const none = give('codex', 'code', { P: withCard('human') }, { late: cardOf('codex', 'doing', 'P') }).r;
  eq(none.error?.includes('Nothing was saved. To give them'), true, `I8: CONTROL and that nothing was saved when nothing was (${none.error})`);
}
{
  const { r, files, errors } = give('codex', 'code', PLANS, { notNoted: 'P' });
  eq([r.ok, r.moved, files.Q, errors.length], [true, { cards: 4, projects: 2 }, withCard('code'), 1], 'give: what fails after a write is only in the log, since the cards have moved');
}
for (const [what, who, to, status, says] of [
  ['the same one, by name', 'codex', 'Codex', 400, /cannot go to the one being removed/], ['somebody unknown', 'codex', 'stina', 404, /nobody called "stina"/], ['an empty receiver', 'codex', ' ', 400, /giveTo must be/],
  ['a receiver that is no string', 'codex', 5, 400, /giveTo must be/], ['a list', 'codex', ['code'], 400, /giveTo must be/], ['a built-in one', 'human', 'code', 400, /built in/], ['nobody to remove', 'stina', 'code', 404, /nobody called "stina"/],
] as [string, unknown, unknown, number, RegExp][]) {
  const { r, writes, files } = give(who, to, PLANS);
  refused(r, status, says, `give, refused: ${what}`);
  eq([writes, files], [[], PLANS], `give, refused: ${what}: no plan is written`);
}

// ── `chat` and `design` ── They were built in before, and are now added like everybody else.
{
  const [CHAT, DESIGN] = [agent('chat', 'Chat'), agent('design', 'Design')];
  // A card that has one of them, with nobody in the list.
  for (const who of ['chat', 'design', 'Chat', 'DESIGN']) {
    const text = withCard(who), card = only(text);
    eq([card.assigned, card.warnings, serializePlan(parsePlan(text), [])], [who.toLowerCase(), [], text], `chat and design: Assigned ${who} is read without a warning, and the file stays as it is`);
  }
  eq([out(add([], 'agent', 'Chat')), out(add([], 'agent', 'Design')), out(add([], 'person', 'Design'))], [[CHAT], [DESIGN], [person('design', 'Design')]], 'chat and design: the ids are made from the names');
  refused(add([], 'agent', 'Chat', undefined, [cardOf('chat')]), 409, /1 card is already assigned to "chat"[^]*--id chat/, 'chat and design: I6 is for them too');

  // A config.json from when they were built in and had a name.
  const OLD = [ROBIN, agent('chat', 'Carl'), agent('design', 'Dora')];
  eq(members(OLD), ['person human Robin *', 'agent code *', 'agent chat Carl', 'agent design Dora'], 'chat and design: an entry from before has its name');
  eq([assigneeId(readTeam(OLD), 'Carl'), signingAgent(readTeam(OLD), 'design')], ['chat', 'design'], 'chat and design: and it is found by it, and signs');
  eq([out(remove(OLD, 'chat')), out(remove(OLD, 'Dora', [cardOf('chat'), cardOf('design', 'done')]))], [[ROBIN, OLD[2]], [ROBIN, OLD[1]]], 'chat and design: they can be removed');
  refused(remove(OLD, 'chat', [cardOf('chat')]), 409, /1 card outside Done/, 'chat and design: but not with a card, as everybody else');

  // The MCP server signs as `chat`, also when nobody has added it.
  eq([MCP_WRITER, CLIENT_WRITERS.chat], ['chat', 'chat'], 'I7: the id that the MCP server signs with');
  for (const list of [[], OLD]) {
    const r = add(list, 'person', 'Chat');
    eq([r.ok, out(add(list, 'person', 'Kim', 'chat')).toString().startsWith('4')], [false, true], 'I7: no person gets the id chat');
  }
  const asPerson = add([], 'person', 'Chat');
  eq([asPerson.status, asPerson.code, asPerson.params], [400, 'team-reserved', { word: 'chat' }], `I7: and the board has a text for it (${asPerson.error})`);
  eq(members([person('chat', 'Kim')]), BUILT_IN, 'I7: nor by hand in the file');
  for (const [r, what] of [[add([], 'agent', 'Chat', 'other'), 'a new one'], [add([], 'person', 'CHAT', 'other'), 'a new person'], [rename([KIM], 'kim-berg', 'chat'), 'an old one'], [rename([], 'code', 'Chat'), 'a built-in one']] as [Result, string][]) refused(r, 409, /already means chat/, `I7: nobody else is called Chat: ${what}`);
  eq(out(rename([CHAT], 'chat', 'Carl')), [agent('chat', 'Carl')], 'CONTROL the one with the id can have any name');
  eq(out(add([], 'agent', 'Chatty')), [agent('chatty', 'Chatty')], 'CONTROL another word is free');
}

console.log(`\nteam-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
