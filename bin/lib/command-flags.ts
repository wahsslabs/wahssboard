// The options that each command uses, and how many arguments. Everything else is refused before
// anything is saved, or it would be dropped without a word: `wahss add "Title" --markdown "text"`
// made a card without the text and said that all went well, and `wahss delete ID --dry-run`
// deleted the card.
//
// NEW OPTIONS: add the option here in the same commit as the code that reads it, and in the lists
// of server/ignored-input-test.ts, which runs every command with each of its options and fails if
// one makes no difference.

const FIELDS = ['type', 'value', 'size', 'planned', 'assigned'];
const PLACE = ['column', 'position', 'section'];

export const COMMAND_FLAGS: Readonly<Record<string, readonly string[]>> = {
  add: ['title', 'body', 'body-file', ...FIELDS, ...PLACE],
  related: ['body'],
  move: [...PLACE, 'with-cards'],
  edit: [
    'title', 'body', 'body-file', 'prepend-body', 'prepend-body-file', 'append-body', 'append-body-file',
    'markdown', 'markdown-file', 'markdown-key', ...FIELDS, ...PLACE, 'with-cards',
  ],
  comment: ['file', 'edit', 'delete'],
  checklist: ['done', 'undone', 'edit', 'delete'],
  archive: [],
  delete: [],
  apply: ['check'],
  list: ['column', 'archive', 'due'],
  search: ['all-projects', 'archive'],
  show: [],
  history: ['since'],
  projects: [],
  'header add': ['column', 'position'],
  init: ['name'],
  'doc-title': ['archive'],
  pause: ['ttl'],
  resume: ['all'],
  repair: ['write'],
  'prune-archive': ['write'],
  'column add': ['before'],
  'column rename': [],
  'column delete': [],
  team: [],
  'team add': ['id'],
  'team rename': [],
  'team delete': ['give-to'],
  begin: ['reason', 'ttl', 'locker'],
  end: [],
};

// Nothing is lost when a command does not use these. --yes answers a question that is never asked.
// The lock options and --version are taken by main() before a command is chosen.
export const HARMLESS = ['project', 'json', 'no-related', 'write', 'yes'];

// These save nothing in PLAN.md, or must never stop a commit. They say what they left out and go
// on.
export const ONLY_WARN = ['related', 'list', 'search', 'show', 'history', 'projects', 'pause', 'resume', 'end'];
// These save nothing without --write.
const PREVIEWS = ['repair', 'prune-archive'];

// How many words a command takes after its name, and what to do with more. A command that is not
// here takes any number, or says itself what is wrong.
const TITLE = 'Put the title in quotation marks.';
const PROJECT = 'Choose a project with --project.';
const ONE_CARD = 'It takes one card at a time.';
const ARGUMENTS: Readonly<Record<string, readonly [number, string]>> = {
  add: [1, TITLE],
  related: [1, TITLE],
  'header add': [1, TITLE],
  'doc-title': [1, TITLE],
  'column add': [1, 'Put the name in quotation marks.'],
  'column rename': [2, 'Put the name in quotation marks.'],
  'column delete': [1, 'It takes one column at a time.'],
  // Refused and not only said, although the list saves nothing: the word is probably a change.
  team: [0, 'To change the list: wahss team add, wahss team rename or wahss team delete.'],
  'team add': [2, 'Put the name in quotation marks.'],
  'team rename': [2, 'Put the name in quotation marks.'],
  'team delete': [1, 'It takes one at a time.'],
  move: [2, 'The place goes in --position or --section.'],
  comment: [2, 'Put the text in quotation marks.'],
  checklist: [2, 'Put the text in quotation marks.'],
  edit: [1, 'A new title goes in --title, and the text in --body.'],
  archive: [1, ONE_CARD],
  delete: [1, ONE_CARD],
  begin: [1, ONE_CARD],
  show: [1, ONE_CARD],
  end: [1, ONE_CARD],
  list: [0, 'Choose a column with --column.'],
  history: [0, PROJECT],
  projects: [0, ''],
  pause: [0, PROJECT],
  resume: [0, PROJECT],
};

// Commands that make something, and where the title is among the arguments. An empty value asks
// for nothing here.
const CREATES: Readonly<Record<string, number>> = { add: 1, 'header add': 2 };
// A new card has only one kind of text.
const NEW_TEXT: Readonly<Record<string, string>> = {
  markdown: 'body', 'append-body': 'body', 'prepend-body': 'body',
  'markdown-file': 'body-file', 'append-body-file': 'body-file', 'prepend-body-file': 'body-file',
};
// The text of a comment or a step is an argument. Advice to use --body with `wahss edit` would replace
// the whole text of the card.
const ARGUMENT_TEXT: Readonly<Record<string, string>> = { comment: 'text', checklist: 'step' };
const TEXT_NAMES = ['body', 'text', 'item', 'add', 'comment', 'step', 'markdown', 'append-body', 'prepend-body'];
// The names of the fields in the API and in the file, where the option is called something else.
const OTHER_NAMES: Readonly<Record<string, string>> = { index: 'position', priority: 'value', status: 'column', text: 'body' };

/** What the parser knows and the options do not show. */
export type Parsed = {
  /** The options that were given twice with different values. */
  repeated: string[];
  /** For an option: the one before it that needs a value and got none, and how it was written itself. */
  afterValueless: Record<string, { option: string; raw: string; }>;
  /** For the place of an argument: the option just before it, which takes no value. */
  afterSwitch: Record<number, string>;
};

const bare = (w: string) => w.toLowerCase().replace(/[-_]/g, '');

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + Number(a[i - 1] !== b[j - 1]));
    row = next;
  }
  return row[b.length];
}

// The option that was probably meant, or undefined. `--appendBody` is --append-body, `--prepend` is
// the beginning of --prepend-body, and one or two letters may be wrong, if most of them are right.
function nearest(word: string, flags: readonly string[]): string | undefined {
  const w = bare(word);
  if (flags.includes(OTHER_NAMES[w])) return OTHER_NAMES[w];
  const [longer] = flags.filter(f => w.length > 2 && bare(f).startsWith(w));
  if (longer) return longer;
  const [best] = flags.map(f => ({ f, d: distance(w, bare(f)) })).sort((a, b) => a.d - b.d);
  return best && best.d <= Math.min(2, Math.floor(w.length / 3)) ? best.f : undefined;
}

/**
 * What is wrong with the options and the arguments, or null. `looksLikeCheck` knows the words for a
 * run that saves nothing. `warn`: the command saves nothing, and goes on.
 */
export function unusedInput(args: string[], opts: Record<string, unknown>, { repeated, afterValueless, afterSwitch }: Parsed, looksLikeCheck: (word: string) => boolean): { warn: boolean; error: string; } | null {
  const command = [args.slice(0, 2).join(' '), args[0]].find(c => Object.hasOwn(COMMAND_FLAGS, c));
  if (command === undefined) return null;
  const usersOf = (flag: string) => Object.keys(COMMAND_FLAGS).filter(c => COMMAND_FLAGS[c].includes(flag));
  const [most, usual] = ARGUMENTS[command] ?? [Infinity, ''];
  const left = Object.keys(opts).filter(f => f !== '_' && !COMMAND_FLAGS[command].includes(f) && !HARMLESS.includes(f)
    && !(opts[f] === '' && Object.hasOwn(CREATES, command)));
  const first = command.split(' ').length;
  const given = args.slice(first);
  const extra = given.slice(most).filter(a => a !== '');
  // `--wait 30`: the word too many, or the 30 when another word was pushed out by it.
  const switches = Object.entries(afterSwitch).filter(([at]) => Number(at) >= first + (most === Infinity && command !== 'search' ? 0 : most)
    || (extra.length > 0 && /^(\d+|true|false|yes|no)$/i.test(args[Number(at)]))).map(([, option]) => `${option} takes no value.`);
  let advice = [usual];
  if (switches.length) advice = switches;
  // Everything after a lone -- is an argument.
  else if (extra.some(a => a.startsWith('--'))) advice = ['Options go before the lone --.'];
  else if (extra.some(a => /^-./.test(a))) advice = ['Options start with two hyphens.'];
  const wantsCheck = left.some(looksLikeCheck) || (extra.length > 0 && given.some(a => a.startsWith('-') && looksLikeCheck(a)));
  // The command says itself that the title is missing, and why: `--Section` can be a title that was
  // read as an option.
  if (!wantsCheck && Object.hasOwn(CREATES, command) && args[CREATES[command]] === undefined && opts.title === undefined) return null;

  // For the text of a comment or a step.
  const word = ARGUMENT_TEXT[command];
  const textAdvice = (f: string): string | null => {
    if (!word || !TEXT_NAMES.map(bare).includes(bare(f).replace(/file$/, ''))) return null;
    if (command === 'comment' && /file$/.test(f)) return 'Use --file for a text in a file.';
    return `The text is an argument: wahss ${command} CARD-ID ${opts.edit === undefined ? '' : '--edit KEY '}"${word}".`;
  };
  const unused = left.filter(f => usersOf(f).length > 0);
  const problems: string[] = [];
  if (unused.length) {
    problems.push(`wahss ${command} does not use ${unused.map(f => `--${f}`).join(', ')}.`, ...new Set(unused.map(f => textAdvice(f) ?? (command === 'add' && NEW_TEXT[f]
      ? `Use --${NEW_TEXT[f]} for the text of a new card.`
      : `--${f} is for ${usersOf(f).map(c => `wahss ${c}`).join(', ')}.`))));
  }
  for (const f of left.filter(x => !unused.includes(x))) {
    const meant = nearest(f, [...COMMAND_FLAGS[command], 'project', 'json', 'wait', 'force', 'no-lock']);
    problems.push(`wahss ${command} has no option --${f}.`);
    if (looksLikeCheck(f)) continue;
    const text = textAdvice(f);
    if (text) problems.push(text);
    else if (meant) problems.push(`Did you mean --${meant}?`);
    else if (Object.hasOwn(COMMAND_FLAGS, f)) problems.push(`There is a command for that: wahss ${f}.`);
    else if (word && given.length < 2 && !afterValueless[f]) problems.push(`A text that starts with a hyphen goes after --: wahss ${command} CARD-ID -- "--${word}".`);
  }
  for (const f of left) {
    const before = afterValueless[f];
    if (before && COMMAND_FLAGS[command].includes(before.option)) problems.push(`If that is the value of --${before.option}, write --${before.option}=${before.raw}.`);
  }
  if (extra.length) problems.push(`wahss ${command} got more than it takes: ${extra.map(a => `"${a}"`).join(', ')}.`, ...(wantsCheck ? [] : advice.filter(Boolean)));
  else problems.push(...switches);
  if (wantsCheck) problems.push(PREVIEWS.includes(command) ? 'Without --write it only shows what it would do.' : 'It has no preview.');
  for (const f of repeated) problems.push(`--${f} is there more than once, with different values.`);
  if (problems.length === 0) return null;
  return { warn: ONLY_WARN.includes(command) || (PREVIEWS.includes(command) && opts.write === undefined), error: problems.join(' ') };
}
