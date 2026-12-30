// The UI's language files and the choice of language (src/i18n/, src/lib/i18n.ts).
//
// 1. Every language and _context have the same keys, and every key a description.
// 2. Every language against the English: placeholders, names that are never translated,
// plural forms, empty and untranslated texts, typography and length (problems() below).
// A file that is not in the list of languages (`language` in en.json) is a draft: what is
// left to do is printed, and fails nothing.
// 3. Every key is used in src/, and every key that src/ calls exists.
// 4. No hard-coded text in src/: a string that is rendered (JSX text, aria-label, title,
// placeholder, confirm, setError, new Error and so on), or that reads like prose wherever it
// stands, is an error. Exceptions are in ALLOWED_TEXT with a reason. Not caught: a single
// lower-case word without å, ä or ö outside the places that render.
// 5. The choice of language, plurals, placeholders and rich() in i18n.ts, and the copy of the
// choice in index.html.
// 6. fieldLabels.ts: the values are data, the same in both languages and exactly the ones the
// server accepts.
// 7. The server's error codes (messages.ts): the language files have exactly those, en.json
// with the server's own text, and an unknown code shows that text.
//
// No wording is written here: values are compared with the language files. Plain node, run by
// `npm run test:fast`.
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { t, tn, rich, setLanguage, getLanguage, resolveLanguage, normalizeLanguageSetting, locale,
  LANGUAGES, languageOptions, matchLanguage, localeOf, pluralForm } from '../src/lib/i18n.ts';
import { priorityOptions, typeOptions, priorityLabel, typeLabel } from '../src/lib/fieldLabels.ts';
import { VALID_PRIORITIES, VALID_TYPES } from './board-rules.ts';
import { readCachedLanguage, writeCachedLanguage } from '../src/lib/settings.ts';
import { genitive } from '../src/lib/team.ts';
import { sortProjects } from '../src/lib/projectTabs.ts';
import { CODES, message, textOf } from './messages.ts';
import { cardWarnings, isFileConflict, serverError, serverText } from '../src/lib/serverText.ts';

const ROOT = resolve(import.meta.dirname, '..');
const SRC = resolve(ROOT, 'src');

let failed = 0, passed = 0;
function eq(got: unknown, expected: unknown, label: string) {
  if (JSON.stringify(got) === JSON.stringify(expected)) passed++;
  else {
    failed++;
    console.log(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(got)}`);
  }
}

const read = (name: string) => JSON.parse(readFileSync(resolve(SRC, 'i18n', name), 'utf8'));
const en = read('en.json');
const sv = read('sv.json');
const context = read('_context.json');

// Key → string, or { one, other } for a plural entry. Some languages have more forms, and
// some only other, so en.json decides which entries are plural.
type Entry = string | Record<string, string>;
const PLURALS = new Set<string>();
function flatten(node: Record<string, any>, prefix = '', out = new Map<string, Entry>()) {
  for (const [k, v] of Object.entries(node)) {
    const key = prefix + k;
    if (typeof v === 'string' || PLURALS.has(key)) out.set(key, v);
    else flatten(v, `${key}.`, out);
  }
  return out;
}
(function find(node: Record<string, any>, prefix: string) {
  for (const [k, v] of Object.entries(node)) {
    if (typeof v === 'string') continue;
    if (Object.keys(v).join() === 'one,other') PLURALS.add(prefix + k);
    else find(v, `${prefix}${k}.`);
  }
})(en, '');
const enKeys = flatten(en);
const svKeys = flatten(sv);
const I18N_FILES = readdirSync(resolve(SRC, 'i18n')).filter(f => /^[a-z]+\.json$/.test(f)).map(f => f.replace('.json', '')).sort();
const contextKeys = Object.keys(context).filter(k => k !== '_meta');

// ── 1. The same keys ──
const missingIn = (from: Iterable<string>, inside: Set<string>) => [...from].filter(k => !inside.has(k));
eq(missingIn(enKeys.keys(), new Set(svKeys.keys())), [], 'keys in en.json that are missing in sv.json');
eq(missingIn(svKeys.keys(), new Set(enKeys.keys())), [], 'keys in sv.json that are missing in en.json');
eq(LANGUAGES.length, new Set(LANGUAGES).size, 'a language is listed once');
eq(LANGUAGES.filter(l => !I18N_FILES.includes(l)), [], 'languages in en.json without a file');
for (const language of LANGUAGES) {
  const keys = flatten(read(`${language}.json`));
  eq([missingIn(enKeys.keys(), new Set(keys.keys())), missingIn(keys.keys(), new Set(enKeys.keys()))], [[], []], `${language}.json: keys that are missing, and keys that en.json does not have`);
}
eq(missingIn(enKeys.keys(), new Set(contextKeys)), [], 'keys in en.json that are missing in _context.json');
eq(missingIn(contextKeys, new Set(enKeys.keys())), [], 'keys in _context.json that are missing in en.json');
eq(contextKeys.filter(k => typeof context[k].description !== 'string' || !context[k].description.trim()), [],
  'keys in _context.json without a description');
eq([...enKeys].filter(([k, v]) => svKeys.has(k) && typeof v !== typeof svKeys.get(k)).map(([k]) => k), [],
  'keys that are plural in one file but not in the other');

eq([...enKeys].filter(([, v]) => (typeof v === 'string' ? [v] : [v.one, v.other]).some(s => /[åäö]/i.test(s))).map(([k]) => k), [],
  'en.json: texts with å, ä or ö (Swedish left in the English)');

// ── 2. The same placeholders ──
const holders = (s: string) => [...new Set([...s.matchAll(/\{(\w+)\}/g)].map(m => m[1]))].sort();
const forms = (v: Entry): [string, string][] => typeof v === 'string' ? [['', v]] : Object.entries(v).map(([form, s]) => [`.${form}`, s]);
const different: string[] = [];
for (const [key, value] of enKeys) {
  const other = svKeys.get(key);
  if (other === undefined) continue;
  const svForms = new Map(forms(other));
  for (const [form, text] of forms(value)) {
    const a = holders(text), b = holders(svForms.get(form) ?? '');
    if (JSON.stringify(a) !== JSON.stringify(b)) different.push(`${key}${form}: en ${a.join(',') || '–'} / sv ${b.join(',') || '–'}`);
  }
}
eq(different, [], 'placeholders that differ between en.json and sv.json');

// Texts that are the same as in English on purpose. A line that is no longer true fails, so
// the list cannot grow old. The names of the languages, and texts with nothing but
// placeholders, need no line.
const SAME_AS_ENGLISH: Record<string, string[]> = {
  sv: ['about.version', 'agent.terminal', 'language.system', 'toolbar.filter', 'type.story', 'type.task', 'type.design', 'panel.text', 'panel.theirsText'],
  de: ['agent.terminal', 'about.version', 'panel.text', 'columnForm.name', 'columnForm.place', 'theme.system', 'language.system', 'type.story', 'type.bug', 'type.design'],
  fr: ['agent.terminal', 'about.version', 'panel.type', 'type.story', 'type.bug', 'type.design', 'panel.checklistHeading'],
  es: ['agent.terminal', 'board.errorPrefix', 'type.story', 'type.bug', 'panel.checklistHeading'],
};

// What is written the same in every language: files, commands, formats and column names.
const NAMES = /PLAN\.md|ARCHIVE\.md|Wahssboard|wahss (?:repair --write|column add|show ID|list|end)|--markdown-key|markdownKey|wahssboard_show_card|doneKeep|\b(?:Backlog|Doing|Review|Done)\b|\bHTML\b|Markdown|UTF-8|U\+202[89]|\*\*|#{3,4} |---/g;

const without = (s: string, pair: RegExp) => s.replace(pair, '');
// The signs of a language, as [what is wrong, whether the text has it].
const TYPOGRAPHY: Record<string, [string, (s: string) => boolean][]> = {
  // U+00A0 or U+202F: an ordinary space can leave the sign alone on the next line.
  fr: [
    ['no hard space before : ; ! or ?', s => /[^\u00a0\u202f?!][:;!?](?=[\s\u00a0\u202f»)]|$)/.test(s)],
    ['quotes that are not « » with hard spaces inside', s => /["“”„]|«(?![\u00a0\u202f])|(?<![\u00a0\u202f])»/.test(s)],
  ],
  es: [
    ['? without ¿', s => /[¿?]/.test(without(s, /¿[^¿?]*\?/g))],
    ['! without ¡', s => /[¡!]/.test(without(s, /¡[^¡!]*!/g))],
    ['quotes that are not « » or “ ”', s => /["„«»“”]/.test(without(s, /«[^«»]*»|“[^“”]*”/g))],
  ],
  sv: [
    ['quotes that are not ” ”', s => /["“„«»”]/.test(without(s, /”[^”]*”/g))],
  ],
  de: [
    ['quotes that are not „ “', s => /["”«»„“]/.test(without(s, /„[^„“]*“/g))],
  ],
};

// The forms that the language uses for the numbers of a board. The rest (many for a million
// in French and Spanish) may be there, but are not needed.
const neededForms = (language: string) => {
  const rules = new Intl.PluralRules(language);
  return new Set([...Array.from({ length: 1000 }, (_, n) => rules.select(n)), 'other']);
};

// The length in the interface: a number has two digits, and a name is as long as Code.
const shownLength = (s: string) => [...s.replace(/\{(count|shown|total|done)\}/g, '12').replace(/\{\w+\}/g, 'Code')].length;

// Everything that is wrong with a language, one line for each fault.
function problems(language: string, dict: Record<string, any>): string[] {
  const found: string[] = [];
  const keys = flatten(dict);
  const same = SAME_AS_ENGLISH[language] ?? [];
  const names = (s: string) => [...new Set(s.match(NAMES) ?? [])].sort().join(' ');
  for (const [key, source] of enKeys) {
    const own = keys.get(key);
    if (own === undefined) { found.push(`${key}: missing`); continue; }
    if (typeof own !== typeof source) { found.push(`${key}: plural in one file but not in the other`); continue; }
    if (typeof own !== 'string') {
      const needed = neededForms(language), possible = new Intl.PluralRules(language).resolvedOptions().pluralCategories as string[];
      for (const form of needed) if (!(form in own)) found.push(`${key}: the plural form ${form} is missing`);
      for (const form of Object.keys(own)) if (!possible.includes(form)) found.push(`${key}: the language has no plural form ${form}`);
    }
    for (const [form, text] of forms(own)) {
      const say = (fault: string) => found.push(`${key}${form}: ${fault}`);
      const english = typeof source === 'string' ? source : source[form.slice(1)] ?? source.other;
      if (!text.trim()) { say('empty'); continue; }
      const got = holders(text), expected = holders(english);
      // The form one is also for 0 in French, so there it can need the number that the
      // English one has no need of.
      const more = got.filter(h => !expected.includes(h) && !(form === '.one' && h === 'count' && holders((source as any).other).includes('count')));
      if (more.length || expected.some(h => !got.includes(h))) say(`the placeholders are ${got.join(', ') || 'none'}, not ${expected.join(', ') || 'none'}`);
      if (names(text) !== names(english)) say(`names that are never translated: "${names(text)}", not "${names(english)}"`);
      if (text !== text.trim() || / {2}/.test(text)) say('spaces too many');
      if (/\.\.\./.test(text)) say('three dots instead of …');
      for (const [fault, has] of TYPOGRAPHY[language] ?? []) if (has(text)) say(fault);
      const max = context[key]?.max_length;
      if (max && shownLength(text) > max) say(`${shownLength(text)} characters, and there is room for ${max}`);
    }
    if (language === 'en') continue;
    const equal = forms(own).some(([form, s]) => s === (typeof source === 'string' ? source : source[form.slice(1)]) && /\p{L}/u.test(s.replace(/\{\w+\}/g, '')));
    if (/^language\.(?!system$)/.test(key)) {
      if (own !== source) found.push(`${key}: the name of a language is the same in every file`);
    } else if (equal && !same.includes(key)) found.push(`${key}: the same as in English. Translate it, or add it to SAME_AS_ENGLISH in server/i18n-test.ts`);
    else if (!equal && same.includes(key)) found.push(`${key}: is in SAME_AS_ENGLISH but is not the same`);
  }
  for (const key of keys.keys()) if (!enKeys.has(key)) found.push(`${key}: is not in en.json`);
  for (const key of same) if (!enKeys.has(key)) found.push(`${key}: is in SAME_AS_ENGLISH but not in en.json`);
  return found;
}

for (const language of LANGUAGES) eq(problems(language, read(`${language}.json`)), [], `${language}.json: every text is ready to be shown`);
for (const language of I18N_FILES.filter(f => !(LANGUAGES as string[]).includes(f))) {
  const left = problems(language, read(`${language}.json`));
  console.log(`${language}.json is a draft and is not shown on the board. Faults: ${left.length}\n${left.map(l => `  ${l}\n`).join('')}`);
}

// CONTROLS: every fault is found, in one text at a time and in the languages that are planned.
{
  const set = (dict: any, key: string, value: unknown) => {
    const path = key.split('.'), last = path.pop()!;
    const node = path.reduce((n, part) => n[part], dict);
    if (value === undefined) delete node[last]; else node[last] = value;
    return dict;
  };
  // Only the faults of the key that was changed: the rest of the copy is English.
  const faults = (language: string, key: string, value: unknown) =>
    problems(language, set(structuredClone(en), key, value)).filter(p => new RegExp(`^${key}[.:]`).test(p)).map(p => p.replace(/^[^:]*: /, ''));
  const holds = (label: string, got: string[], start: string | null) =>
    eq(start === null ? got : got.map(g => g.startsWith(start)), start === null ? [] : [true], `CONTROL ${label}${start === null ? '' : ` (${got.join(' | ') || 'nothing found'})`}`);

  holds('a correct text', faults('fr', 'common.close', 'Fermer'), null);
  holds('a missing text', faults('fr', 'common.close', undefined), 'missing');
  holds('an empty text', faults('fr', 'common.close', ' '), 'empty');
  holds('an untranslated text', faults('fr', 'common.close', en.common.close), 'the same as in English');
  holds('a placeholder that is lost', faults('de', 'move.back', 'Zurück'), 'the placeholders');
  holds('a placeholder that is translated', faults('de', 'move.back', 'Zurück ({Name})'), 'the placeholders');
  holds('a file name that is translated', faults('es', 'projects.missing', 'Falta PLAN.es.md'), 'names that are never translated');
  holds('a column name that is translated', faults('es', 'settings.keepInDone', 'En Hecho'), 'names that are never translated');
  holds('the name of a language is translated', faults('de', 'language.sv', 'Schwedisch'), 'the name of a language');
  holds('a text that is too long', faults('de', 'panel.save', 'Speichervorgang'), '15 characters');
  holds('a text that has just enough room', faults('de', 'panel.save', 'Speichern!'), null);
  holds('three dots', faults('de', 'common.loading', 'Lädt...'), 'three dots');
  holds('a space at the end', faults('de', 'common.close', 'Schließen '), 'spaces');

  const cards = 'settings.cardCount';
  holds('French with one and other', faults('fr', cards, { one: '{count} carte', other: '{count} cartes' }), null);
  holds('French with many too', faults('fr', cards, { one: '{count} carte', many: '{count} de cartes', other: '{count} cartes' }), null);
  holds('a plural form that is missing', faults('fr', cards, { many: '{count} de cartes', other: '{count} cartes' }), 'the plural form one');
  holds('a plural form that German does not have', faults('de', cards, { one: '{count} Karte', few: '{count} Karten', other: '{count} Karten' }), 'the language has no plural form few');
  eq(faults('pl', cards, { one: '{count} karta', other: '{count} karty' }).map(f => f.split(' ')[3]).sort(), ['few', 'many'], 'CONTROL Polish needs few and many');
  holds('Japanese, which only has other', faults('ja', cards, { other: '{count}枚' }), null);
  holds('Japanese with one', faults('ja', cards, { one: '{count}枚', other: '{count}枚' }), 'the language has no plural form one');
  holds('text instead of plural forms', faults('fr', cards, '{count} cartes'), 'plural in one file');
  holds('the French one can say the number, since it is also for 0', faults('fr', 'headerDelete.body', { one: 'Reste : {count} carte', other: 'Restent : {count} cartes' }).filter(f => !f.startsWith('no hard')), null);

  holds('French with hard spaces', faults('fr', 'board.errorPrefix', 'Erreur\u00a0: {message}'), null);
  holds('French with a narrow hard space', faults('fr', 'comments.confirmDelete', 'Supprimer\u202f?'), null);
  holds('French with an ordinary space', faults('fr', 'comments.confirmDelete', 'Supprimer ?'), 'no hard space');
  holds('French without a space', faults('fr', 'board.errorPrefix', 'Erreur: {message}'), 'no hard space');
  holds('a time in French', faults('fr', 'common.close', 'à 12:30'), null);
  holds('English quotes in French', faults('fr', 'queue.add', 'Ajouter “{title}”'), 'quotes');
  holds('French quotes without hard spaces', faults('fr', 'queue.add', 'Ajouter «{title}»'), 'quotes');
  holds('French quotes', faults('fr', 'queue.add', 'Ajouter «\u00a0{title}\u00a0»'), null);
  holds('a Spanish question', faults('es', 'panel.confirmDiscard', 'Hay cambios. ¿Descartar?'), null);
  holds('a Spanish question without ¿', faults('es', 'panel.confirmDiscard', 'Hay cambios. Descartar?'), '? without ¿');
  holds('a Spanish exclamation without ¡', faults('es', 'common.close', 'Listo!'), '! without ¡');
  holds('straight quotes in Spanish', faults('es', 'queue.add', 'Añadir "{title}"'), 'quotes');
  holds('Swedish quotes', faults('sv', 'queue.add', 'Lägg till ”{title}”'), null);
  holds('straight quotes in Swedish', faults('sv', 'queue.add', 'Lägg till "{title}"'), 'quotes');
  holds('a Swedish quote that is never closed', faults('sv', 'queue.add', 'Lägg till ”{title}'), 'quotes');
  holds('German quotes', faults('de', 'queue.add', '„{title}“ hinzufügen'), null);
  holds('English quotes in German', faults('de', 'queue.add', '“{title}” hinzufügen'), 'quotes');
  holds('German quotes that end the wrong way', faults('de', 'queue.add', '„{title}” hinzufügen'), 'quotes');
}

// ── 3 and 4. The source in src/ ──
const files = readdirSync(SRC, { recursive: true }).map(String).filter(f => /\.tsx?$/.test(f)).sort();
eq(files.includes('App.tsx') && files.length > 20, true, `the source files were found (${files.length})`);

// Strings that look like text but are not, per file. A line that no longer matches anything
// fails the test, so the list cannot grow old.
const ALLOWED_TEXT: [string, string, string][] = [
  ['lib/settings.ts', 'Wahssboard', 'the brand, until the user has written a name'],
  ['components/Board.tsx', 'Discovery', 'column names are data'],
  ['components/Board.tsx', 'Waiting', 'column names are data'],
  ['components/Board.tsx', 'Later', 'column names are data'],
  ['components/AboutDialog.tsx', 'wahssboard.dev', 'an address'],
  ['components/AboutDialog.tsx', 'GitHub', 'a name'],
  ['components/AboutDialog.tsx', 'Wahss Labs', 'a name'],
  ['components/AboutDialog.tsx', 'Wahssboard', 'a name'],
  ['components/AboutDialog.tsx', 'a, summary, pre, button', 'a selector'],
  ['components/SettingsMenu.tsx', 'Discovery', 'column names are data'],
  ['components/SettingsMenu.tsx', 'Waiting', 'column names are data'],
  ['components/SettingsMenu.tsx', 'Later', 'column names are data'],
  ['components/SettingsMenu.tsx', 'Done', 'column names are data'],
  ['components/HtmlEditor.tsx', 'B', 'the formatting button\'s sign'],
  ['components/HtmlEditor.tsx', 'I', 'the formatting button\'s sign'],
  ['components/HtmlEditor.tsx', 'U', 'the formatting button\'s sign'],
  ['components/HtmlEditor.tsx', 'S', 'the formatting button\'s sign'],
  ['lib/team.ts', 'Code', 'an agent\'s name (the usual one, without a name in PLAN.md)'],
  ['lib/team.ts', 'Chat', 'an agent\'s name'],
  ['lib/team.ts', 'Cowork', 'an agent\'s name'],
  ['lib/team.ts', 'Design', 'an agent\'s name'],
  ['App.tsx', 'wahss init', 'a shell command'],
  ['components/ProjectMenu.tsx', 'wahss init', 'a shell command'],
  ['components/Board.tsx', 'wahss init', 'a shell command'],
  ['components/StaleServerBanner.tsx', 'wahss start', 'a shell command'],
  ['lib/useMobileUx.ts', '(pointer: coarse)', 'a media query'],
];

// Attributes whose content the user reads or hears.
const TEXT_ATTRS = new Set(['aria-label', 'aria-description', 'aria-valuetext', 'aria-placeholder', 'aria-roledescription',
  'title', 'placeholder', 'alt', 'label', 'ariaLabel']);
// Attributes whose content is never text.
const SKIP_ATTRS = /^(className|extraClass|cls|style|d|points|data-.*)$/;
// Calls and properties whose strings end up in the UI.
const TEXT_SINKS = new Set(['confirm', 'alert', 'prompt', 'setError', 'Error']);
const TEXT_PROPS = new Set(['title', 'label', 'message', 'placeholder', 'errorLabel']);
const TRANSLATE = new Set(['t', 'tn', 'rich']);
const KEY_NAMES = new Set(['Enter', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Tab',
  'AbortError', 'Content-Type', 'Cache-Control']);
const LETTER = /\p{L}/u;
const WORD = /^[(”“"'·]*\p{L}{2,}[.,:;!?…)”“"']*$/u;

// Does the string look like a sentence or a label, wherever it stands?
function prose(text: string, templatePart: boolean): boolean {
  const s = text.trim();
  if (!LETTER.test(s) || KEY_NAMES.has(s)) return false;
  if (/(?![A-Za-z])\p{L}/u.test(s)) return true;                 // å, ä, ö and so on
  if (/(^|[\s”“(])\p{Lu}\p{Ll}/u.test(s)) return true;           // A capital + a small letter
  if (/…/.test(s)) return true;
  const words = s.split(/\s+/).filter(w => WORD.test(w)).length;
  if (words >= 2) return true;
  // A single word with spaces around it is a part of a sentence that is put together.
  return words === 1 && (templatePart ? /\s/.test(text) : /^\s|\s$/.test(text));
}

type Found = { file: string; line: number; text: string };
const hardcoded: Found[] = [];
const dynamicKeys: string[] = [];
const called = new Map<string, string>();      // key → the first place that calls it
const literals = new Set<string>();
const allowedHits = new Set<string>();

const calleeName = (e: ts.Expression) => ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) ? e.name.text : '';

// Where the string ends up, read from its parents.
function place(node: ts.Node): 'skip' | 'rendered' | 'other' {
  const self = node.parent;
  if (ts.isImportDeclaration(self) || ts.isExportDeclaration(self) || ts.isLiteralTypeNode(self)) return 'skip';
  if ((ts.isPropertyAssignment(self) || ts.isPropertySignature(self)) && self.name === node) return 'skip';
  if (ts.isElementAccessExpression(self) && self.argumentExpression === node) return 'skip';
  if (ts.isCaseClause(self)) return 'skip';
  if (ts.isBinaryExpression(self) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(self.operatorToken.kind)) return 'skip';
  if (ts.isPropertyAssignment(self) && TEXT_PROPS.has(self.name.getText())) return 'rendered';
  // Up through the expression: a condition, a concatenation or a template keeps the place.
  let child: ts.Node = node;
  for (let p: ts.Node | undefined = self; p; child = p, p = p.parent) {
    if (ts.isCallExpression(p) || ts.isNewExpression(p)) {
      const name = calleeName(p.expression);
      // The key is not text; the parameters are checked like other strings.
      if (TRANSLATE.has(name)) return child === p.arguments?.[0] ? 'skip' : 'other';
      if (TEXT_SINKS.has(name)) return 'rendered';
      // The console is read by the developer, not the user.
      if (ts.isPropertyAccessExpression(p.expression) && p.expression.expression.getText() === 'console') return 'skip';
    }
    if (ts.isJsxAttribute(p)) {
      const name = p.name.getText();
      if (SKIP_ATTRS.test(name)) return 'skip';
      return TEXT_ATTRS.has(name) ? 'rendered' : 'other';
    }
    if (ts.isJsxExpression(p) && (ts.isJsxElement(p.parent) || ts.isJsxFragment(p.parent))) return 'rendered';
    if (ts.isVariableDeclaration(p) && /class|cls$/i.test(p.name.getText())) return 'skip';
    if (ts.isJsxElement(p) || ts.isBlock(p) || ts.isArrowFunction(p) || ts.isFunctionDeclaration(p)) break;
    // The condition of a ternary is not shown.
    if (ts.isConditionalExpression(p) && p.condition === child) break;
  }
  return 'other';
}

for (const file of files) {
  const source = ts.createSourceFile(file, readFileSync(resolve(SRC, file), 'utf8'), ts.ScriptTarget.Latest, true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const at = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart()).line + 1;

  function report(node: ts.Node, text: string) {
    const shown = text.replace(/\s+/g, ' ').trim();
    const allowed = ALLOWED_TEXT.find(([f, s]) => f === file && s === shown);
    if (allowed) allowedHits.add(`${file} ${shown}`);
    else hardcoded.push({ file, line: at(node), text: shown });
  }

  function check(node: ts.Node, text: string, templatePart: boolean) {
    if (!templatePart) literals.add(text);
    if (!LETTER.test(text)) return;
    const where = place(templatePart ? templateOf(node) : node);
    if (where === 'skip') return;
    // A piece of a template in a place that renders ("Error: ", " cards") is text.
    if (where === 'rendered' || prose(text, templatePart)) report(node, text);
  }
  // The place of the pieces is the whole template's.
  const templateOf = (node: ts.Node): ts.Node => ts.isTemplateHead(node) ? node.parent : node.parent.parent;

  function visit(node: ts.Node) {
    if (ts.isJsxText(node)) {
      if (LETTER.test(node.text)) report(node, node.text);
    } else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      check(node, node.text, false);
    } else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      check(node, node.text, true);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && TRANSLATE.has(node.expression.text)) {
      const arg = node.arguments[0];
      const keys = (e: ts.Expression): void => {
        if (ts.isAsExpression(e) || ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e)) keys(e.expression);
        else if (ts.isStringLiteral(e)) {
          if (!called.has(e.text)) called.set(e.text, `${file}:${at(e)}`);
        } else if (ts.isConditionalExpression(e)) { keys(e.whenTrue); keys(e.whenFalse); }
        else if (ts.isTemplateExpression(e) || ts.isBinaryExpression(e)) dynamicKeys.push(`${file}:${at(e)}`);
      };
      if (arg) keys(arg);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

eq([...called].filter(([k]) => !enKeys.has(k)).map(([k, where]) => `${k} (${where})`), [], 'keys that are called but missing in en.json');
eq(dynamicKeys, [], 'keys that are put together (write out the key, or it cannot be followed)');
// The server's codes are looked up from the value in the response (src/lib/serverText.ts), so
// they are compared with the catalogue instead (7). The names of the languages are the list
// itself (LANGUAGES).
eq([...enKeys.keys()].filter(k => !literals.has(k) && !k.startsWith('serverText.') && !(LANGUAGES as string[]).includes(k.replace('language.', ''))), [], 'keys that are not used in src/');
eq(hardcoded.map(h => `${h.file}:${h.line} ${JSON.stringify(h.text)}`), [], 'hard-coded text in src/');
eq(ALLOWED_TEXT.filter(([f, s]) => !allowedHits.has(`${f} ${s}`)).map(([f, s]) => `${f} ${s}`), [], 'exceptions in ALLOWED_TEXT that no longer match anything');

// ── 5. i18n.ts: choice of language, placeholders, plural ──
// A language that the board does not have, also when more are added.
const UNKNOWN = ['it', 'pt', 'nl', 'fi', 'tlh'].find(l => !(LANGUAGES as string[]).includes(l))!;
eq(resolveLanguage('system', ['sv-SE', 'en-US']), 'sv', 'resolveLanguage: a Swedish browser → sv');
eq(resolveLanguage('system', ['sv']), 'sv', 'resolveLanguage: sv without a region → sv');
eq(resolveLanguage('system', ['en-GB', 'sv-SE']), 'en', 'resolveLanguage: only the first language counts');
eq(resolveLanguage('system', [`${UNKNOWN}-XX`]), 'en', 'resolveLanguage: another language → en');
eq(resolveLanguage('system', []), 'en', 'resolveLanguage: no language at all → en');
eq(resolveLanguage('en', ['sv-SE']), 'en', 'resolveLanguage: choosing English wins over a Swedish browser');
eq(resolveLanguage('sv', ['en-US']), 'sv', 'resolveLanguage: choosing Svenska wins over an English browser');
eq([undefined, UNKNOWN, 'sv'].map(normalizeLanguageSetting), ['system', 'system', 'sv'], 'normalizeLanguageSetting: missing and unknown → system');

// The languages that are planned, before their files are here.
{
  const all = ['en', 'sv', 'de', 'fr', 'es'];
  eq(['de-AT', 'fr-CA', 'es-MX', 'es-419', 'DE', 'zh-Hant-TW', 'it', 'den', ''].map(tag => matchLanguage([tag, 'sv-SE'], all)),
    ['de', 'fr', 'es', 'es', 'de', 'en', 'en', 'en', 'en'], 'matchLanguage: any region, and English for a language without a file');
  eq([localeOf('de', ['en-US', 'de-AT']), localeOf('fr', ['de-AT']), localeOf('es', [])], ['de-AT', 'fr', 'es'], 'localeOf: the region of the browser, or the language alone');
  const french = { one: 'O', many: 'M', other: 'X' };
  eq([0, 1, 2, 1_000_000].map(n => pluralForm(french, n, 'fr-CA')), ['O', 'O', 'X', 'M'], 'pluralForm: French, where 0 has the form one');
  eq([0, 1, 2].map(n => pluralForm(french, n, 'de-AT')), ['X', 'O', 'X'], 'pluralForm: German');
  eq(pluralForm({ one: 'O', other: 'X' }, 1_000_000, 'es'), 'X', 'pluralForm: a form that is missing gives other');
  eq(pluralForm({ other: 'X' }, 1, 'ja'), 'X', 'pluralForm: Japanese, which only has other');
  eq(languageOptions().map(o => [o.value, o.lang]), [['system', undefined], ...LANGUAGES.map(l => [l, l])], 'languageOptions: the system first, then every language');
  eq(languageOptions().slice(1).map(o => o.label), LANGUAGES.map(l => en.language[l]), 'languageOptions: the names are the ones in en.json');

  const names = (tag: string) => sortProjects(['Zebra', 'Östersund', 'Penna'].map(name => ({ name })), tag).map(p => p.name);
  eq([names('sv-SE'), names('de-AT')], [['Penna', 'Zebra', 'Östersund'], ['Östersund', 'Penna', 'Zebra']], 'sortProjects: the order of the language');
  const before = getLanguage();
  const owner = (language: string) => { setLanguage(language as typeof before); return genitive('Code'); };
  eq(['en', 'sv', 'de', 'fr', 'es'].map(owner), ['Code’s', 'Codes', 'Code', 'Code', 'Code'], 'genitive: an ending in English and Swedish only');
  setLanguage(before);

  // index.html has a copy of the choice. The build puts the list of languages in it.
  const page = readFileSync(resolve(ROOT, 'index.html'), 'utf8');
  const script = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(s => s.includes('%LANGUAGES%'))!;
  eq(page.split('%LANGUAGES%').length, 2, 'index.html: one place for the list of languages');
  const htmlLang = (languages: string[], saved: string | null, browser: string[]) => {
    const documentElement: any = { setAttribute() {} };
    runInNewContext(script.replace('%LANGUAGES%', languages.join("', '")), {
      document: { documentElement }, navigator: { languages: browser }, window: {},
      localStorage: { getItem: (k: string) => k === 'wahss.language' ? saved : null },
    });
    return documentElement.lang;
  };
  for (const saved of [null, 'system', 'sv', 'en', 'fr']) for (const browser of [['de-AT', 'sv'], ['sv-FI'], ['it'], []]) {
    eq(htmlLang(LANGUAGES, saved, browser), resolveLanguage(saved, browser), `index.html: the same choice as resolveLanguage (${saved}, ${browser})`);
    eq(htmlLang(all, saved, browser), saved && all.includes(saved) ? saved : matchLanguage(browser, all), `index.html: with more languages (${saved}, ${browser})`);
  }
}

{
  const store = new Map<string, string>();
  const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
  eq(readCachedLanguage(storage), null, 'readCachedLanguage: an empty cache → null');
  writeCachedLanguage(storage, 'sv');
  eq(readCachedLanguage(storage), 'sv', 'writeCachedLanguage → readCachedLanguage');
  eq(readCachedLanguage(null), null, 'readCachedLanguage: no storage → null');
  eq(readCachedLanguage({ getItem() { throw new Error('blocked'); } }), null, 'readCachedLanguage: a storage that throws → null');
}

{
  const before = getLanguage();
  const plain = (s: string, params: Record<string, string>) => s.replace(/\{(\w+)\}/g, (_, n) => params[n]);
  for (const [language, dict] of [['en', en], ['sv', sv]] as const) {
    setLanguage(language);
    eq(locale().startsWith(language), true, `${language}: locale() follows the language`);
    eq(t('common.close'), dict.common.close, `${language}: t gives the file's text`);
    eq(t('board.loading', { project: 'P {count}' }), plain(dict.board.loading, { project: 'P {count}' }),
      `${language}: the placeholder is filled, and a value is not interpreted again`);
    eq(tn('move.count', 1), plain(dict.move.count.one, { count: '1' }), `${language}: tn picks one for 1`);
    eq(tn('move.count', 2), plain(dict.move.count.other, { count: '2' }), `${language}: tn picks other for 2`);
    eq(tn('move.count', 0), plain(dict.move.count.other, { count: '0' }), `${language}: tn picks other for 0`);
  }
  setLanguage(before);
}

{
  const before = getLanguage();
  const element = { toString: () => '§' };
  for (const [language, dict] of [['en', en], ['sv', sv]] as const) {
    setLanguage(language);
    const children = (node: any) => [node.props.children].flat();
    const filled = children(rich('common.ofTotal', { shown: element as any, total: 12345 }));
    eq(filled.includes(element), true, `${language}: rich inserts the element itself`);
    const num = new Intl.NumberFormat(locale(), { useGrouping: 'min2' }).format(12345);
    eq(filled.join(''), dict.common.ofTotal.replace('{shown}', '§').replace('{total}', num),
      `${language}: rich keeps the sentence and formats numbers`);
    eq(children(rich('common.ofTotal', { shown: 'a' })).join(''), dict.common.ofTotal.replace('{shown}', 'a'),
      `${language}: rich leaves a placeholder without a value`);
  }

  // ── 6. fieldLabels.ts ──
  for (const [language, dict] of [['en', en], ['sv', sv]] as const) {
    setLanguage(language);
    eq(priorityOptions().map(o => o.value), VALID_PRIORITIES, `${language}: the value options have the server's values`);
    eq(typeOptions().map(o => o.value), VALID_TYPES, `${language}: the type options have the server's values`);
    eq(priorityOptions().map(o => o.label), [dict.priority.high, dict.priority.medium, dict.priority.low],
      `${language}: the value labels come from the language file`);
    eq(typeOptions().map(o => o.label), [dict.type.story, dict.type.task, dict.type.bug, dict.type.discuss, dict.type.design],
      `${language}: the type labels come from the language file`);
    eq(VALID_PRIORITIES.map(priorityLabel), priorityOptions().map(o => o.label), `${language}: priorityLabel for every value`);
    eq(['hög', 'Medel', 'låg'].map(priorityLabel), [dict.priority.high, dict.priority.medium, dict.priority.low], `${language}: priorityLabel for the Swedish words`);
    eq(VALID_TYPES.map(typeLabel), typeOptions().map(o => o.label), `${language}: typeLabel for every value`);
    eq([priorityLabel('akut'), typeLabel('akut'), priorityLabel(null), typeLabel(undefined)], [null, null, null, null],
      `${language}: an unknown value gives null`);
  }
  setLanguage(before);
}

// ── 7. The server's error codes ──
eq([...enKeys].filter(([k]) => k.startsWith('serverText.')), CODES.map(c => [`serverText.${c}`, textOf(c)]),
  'en.json has exactly the server\'s codes, with the server\'s text');
{
  const before = getLanguage();
  const error = message('card-unknown', { id: 'k-1' });
  for (const [language, dict] of [['en', en], ['sv', sv]] as const) {
    setLanguage(language);
    eq(serverError(error), dict.serverText['card-unknown'].replace('{id}', 'k-1'), `${language}: an error is shown in the UI's language`);
    eq(serverError({ error: 'text', code: 'finns-inte' }), 'text', `${language}: an unknown code shows the server's text`);
    eq([serverError({ error: 'text' }), serverError({}), serverError(null)], ['text', '', ''], `${language}: a response without a code, without a text and without a body`);
    eq(['constructor', '__proto__', '', 'card-unknown.x', 7].map(code => serverText({ code }, 'text')), Array(5).fill('text'), `${language}: a code that is not a text in the language file`);
    eq(cardWarnings({ warnings: ['a', 'b', 'c'], warningCodes: [{ code: 'warn-id-empty' }, { code: 'ny' }] }), [dict.serverText['warn-id-empty'], 'b', 'c'],
      `${language}: the warnings are translated one by one, and one without a code stays`);
  }
  eq(cardWarnings({}), [], 'a card without warnings');
  // The panel's choice between the two versions depends on this, whatever the language.
  eq(isFileConflict({ status: 409, message: 'x', body: { ...message('file-changed'), diskMtime: 1.5 } }), true, 'the file changed meanwhile: recognised by the response');
  eq([{ status: 409, body: message('comment-unknown') }, { status: 400, body: { diskMtime: 1 } }, { status: 409 }, new Error('409 mtime'), null].map(isFileConflict),
    Array(5).fill(false), 'the file changed meanwhile: other errors are not it');
  setLanguage(before);
}

console.log(`\ni18n-test: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
