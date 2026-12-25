// The UI's language files and the choice of language (src/i18n/, src/lib/i18n.ts).
//
// 1. en, sv and _context have the same keys, plural entries the same forms, and every key a
// description.
// 2. The same placeholders in en and sv.
// 3. Every key is used in src/, and every key that src/ calls exists.
// 4. No hard-coded text in src/: a string that is rendered (JSX text, aria-label, title,
// placeholder, confirm, setError, new Error and so on), or that reads like prose wherever it
// stands, is an error. Exceptions are in ALLOWED_TEXT with a reason. Not caught: a single
// lower-case word without å, ä or ö outside the places that render.
// 5. The choice of language, plurals, placeholders and rich() in i18n.ts.
// 6. fieldLabels.ts: the values are data, the same in both languages and exactly the ones the
// server accepts.
// 7. The server's error codes (messages.ts): the language files have exactly those, en.json
// with the server's own text, and an unknown code shows that text.
//
// No wording is written here: values are compared with the language files. Plain node, run by
// `npm run test:fast`.
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { t, tn, rich, setLanguage, getLanguage, resolveLanguage, normalizeLanguageSetting, locale } from '../src/lib/i18n.ts';
import { priorityOptions, typeOptions, priorityLabel, typeLabel } from '../src/lib/fieldLabels.ts';
import { VALID_PRIORITIES, VALID_TYPES } from './board-rules.ts';
import { readCachedLanguage, writeCachedLanguage } from '../src/lib/settings.ts';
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

// Key → string, or { one, other } for a plural entry.
type Entry = string | { one: string; other: string };
function flatten(node: Record<string, any>, prefix = '', out = new Map<string, Entry>()) {
  for (const [k, v] of Object.entries(node)) {
    const key = prefix + k;
    if (typeof v === 'string' || (v && typeof v.one === 'string' && typeof v.other === 'string' && Object.keys(v).length === 2)) out.set(key, v);
    else flatten(v, `${key}.`, out);
  }
  return out;
}
const enKeys = flatten(en);
const svKeys = flatten(sv);
const contextKeys = Object.keys(context).filter(k => k !== '_meta');

// ── 1. The same keys ──
const missingIn = (from: Iterable<string>, inside: Set<string>) => [...from].filter(k => !inside.has(k));
eq(missingIn(enKeys.keys(), new Set(svKeys.keys())), [], 'keys in en.json that are missing in sv.json');
eq(missingIn(svKeys.keys(), new Set(enKeys.keys())), [], 'keys in sv.json that are missing in en.json');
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
const forms = (v: Entry): [string, string][] => typeof v === 'string' ? [['', v]] : [['.one', v.one], ['.other', v.other]];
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

// ── 3 and 4. The source in src/ ──
const files = readdirSync(SRC, { recursive: true }).map(String).filter(f => /\.tsx?$/.test(f)).sort();
eq(files.includes('App.tsx') && files.length > 20, true, `the source files were found (${files.length})`);

// Strings that look like text but are not, per file. A line that no longer matches anything
// fails the test, so the list cannot grow old.
const ALLOWED_TEXT: [string, string, string][] = [
  ['App.tsx', 'Wahssboard', 'the brand'],
  ['App.tsx', '· Wahssboard', 'the brand in the tab\'s title'],
  ['components/Board.tsx', 'Discovery', 'column names are data'],
  ['components/Board.tsx', 'Waiting', 'column names are data'],
  ['components/Board.tsx', 'Later', 'column names are data'],
  ['components/SettingsMenu.tsx', 'Discovery', 'column names are data'],
  ['components/SettingsMenu.tsx', 'Waiting', 'column names are data'],
  ['components/SettingsMenu.tsx', 'Later', 'column names are data'],
  ['components/SettingsMenu.tsx', 'Done', 'column names are data'],
  ['components/HtmlEditor.tsx', 'B', 'the formatting button\'s sign'],
  ['components/HtmlEditor.tsx', 'I', 'the formatting button\'s sign'],
  ['components/HtmlEditor.tsx', 'U', 'the formatting button\'s sign'],
  ['components/HtmlEditor.tsx', 'S', 'the formatting button\'s sign'],
  ['lib/agents.ts', 'Code', 'an agent\'s name (a default, set in config.json)'],
  ['lib/agents.ts', 'Chat', 'an agent\'s name'],
  ['lib/agents.ts', 'Cowork', 'an agent\'s name'],
  ['lib/agents.ts', 'Design', 'an agent\'s name'],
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
// they are compared with the catalogue instead (7).
eq([...enKeys.keys()].filter(k => !literals.has(k) && !k.startsWith('serverText.')), [], 'keys that are not used in src/');
eq(hardcoded.map(h => `${h.file}:${h.line} ${JSON.stringify(h.text)}`), [], 'hard-coded text in src/');
eq(ALLOWED_TEXT.filter(([f, s]) => !allowedHits.has(`${f} ${s}`)).map(([f, s]) => `${f} ${s}`), [], 'exceptions in ALLOWED_TEXT that no longer match anything');

// ── 5. i18n.ts: choice of language, placeholders, plural ──
eq(resolveLanguage('system', ['sv-SE', 'en-US']), 'sv', 'resolveLanguage: a Swedish browser → sv');
eq(resolveLanguage('system', ['sv']), 'sv', 'resolveLanguage: sv without a region → sv');
eq(resolveLanguage('system', ['en-GB', 'sv-SE']), 'en', 'resolveLanguage: only the first language counts');
eq(resolveLanguage('system', ['de-DE']), 'en', 'resolveLanguage: another language → en');
eq(resolveLanguage('system', []), 'en', 'resolveLanguage: no language at all → en');
eq(resolveLanguage('en', ['sv-SE']), 'en', 'resolveLanguage: choosing English wins over a Swedish browser');
eq(resolveLanguage('sv', ['en-US']), 'sv', 'resolveLanguage: choosing Svenska wins over an English browser');
eq([undefined, 'fr', 'sv'].map(normalizeLanguageSetting), ['system', 'system', 'sv'], 'normalizeLanguageSetting: missing and unknown → system');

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
    eq(typeOptions().map(o => o.label), [dict.type.story, dict.type.task, dict.type.bug],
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
