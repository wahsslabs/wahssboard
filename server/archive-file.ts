// Which file is the archive of a project, and its text when a card is added to it. Both ways
// into the archive use it: a card that somebody archives, and the cards that no longer fit in
// Done.
//
// Everything that is written here is in the user's own file. A new archive is in
// English. Archives from earlier versions are in Swedish and stay that way: the note
// after a title follows the language the file already has, so that one file never
// has both.
import { basename, dirname, join } from 'node:path';
import { ARCHIVE_NAME, OLD_ARCHIVE_NAME, ProjectFileError, projectFileExists, readIfOrdinary, readProjectVersion, replaceProjectFile } from './project-file.ts';
import type { ReadVersion } from './project-file.ts';
import { message } from './messages.ts';
import { normalizeLineEndings } from './parser.ts';

export const isOldName = (path: string) => basename(path) === OLD_ARCHIVE_NAME;

const asLatin1 = (bytes: Buffer) => bytes.toString('latin1');
const BOM = asLatin1(Buffer.from('\ufeff'));

/**
 * Is an ARCHIVE.md ours? Other projects have a file of that name for something else. Ours always
 * has a month. The bytes are searched, so that an archive in another encoding is found too, and
 * then refused by whoever reads it, instead of getting a second one next to it.
 */
export const hasMonth = (bytes: Buffer) => /^## \d{4}-\d{2}[ \t]*$/m.test(asLatin1(bytes).replace(BOM, '').replaceAll('\0', ''));

function isOurs(old: string): boolean {
  const bytes = readIfOrdinary(old);
  return bytes !== null && hasMonth(bytes);
}

/**
 * The archive that belongs to a PLAN.md, whether it exists or not. Asked again at every use, so
 * that a new name counts at once.
 *
 * With both files there is no answer, 409: if one of them won, the cards in the other would
 * disappear from the board and the search without a word.
 */
export function archivePath(planPath: string): string {
  const folder = dirname(planPath), own = join(folder, ARCHIVE_NAME), old = join(folder, OLD_ARCHIVE_NAME);
  if (!isOurs(old)) return own;
  if (!projectFileExists(own)) return old;
  // Asked again, since the file may just have got its new name.
  if (isOurs(old)) throw new ProjectFileError(message('two-archives', { folder }), 409);
  return own;
}

type Source = { id: string; name: string } | undefined;

// The language is read from what the server wrote, never from a project's name or
// the text of a card: the end of the first line, `# Name – Arkiv`, or else a
// Swedish note after a title. An archive that starts with the introduction below
// is in English, whatever its cards say.
function isSwedish(text: string): boolean {
  const heading = /^\s*# (.*)/.exec(text)?.[1] ?? '';
  if (/^Arkiv/.test(heading.split(/\s[–—-]\s/).pop() ?? '')) return true;
  if (text.includes(`\n\n${INTRODUCTION}\n\n`)) return false;
  let code = false;
  // The first test is only for speed: without a `)` last, the second would search the whole line
  // from every note in it.
  return text.split('\n').some(line => {
    if (/^\s*(```|~~~)/.test(line)) code = !code;
    return !code && /^.*\)$/.test(line) && /^#{3,4} .*\(arkiverat utan åtgärd från .*\)$/.test(line);
  });
}

const INTRODUCTION = 'Finished cards from `PLAN.md`. Newest first.';

/** The first lines of a new archive. `format.md` shows the same text. */
export function newArchive(projectName: string): string {
  return `# ${projectName} – Archive\n\n${INTRODUCTION}\n\n---\n\n`;
}

// A card that is archived from another column than Done was never finished. The
// title says so, since it is what `wahss list --archive` shows.
function withNote(raw: string, from: Source, swedish: boolean): string {
  if (!from || from.id === 'done') return raw;
  const note = swedish ? `(arkiverat utan åtgärd från ${from.name})` : `(archived from ${from.name}, not done)`;
  // A function, since a `$` in the column's name is not a reference to a group.
  return raw.replace(/^#{3,4}\s+.*$/m, heading => `${heading} ${note}`);
}

/** `existing` is null when there is no file. `from` is the column the card left. */
export function addToArchive(existing: string | null, projectName: string, raw: string, from: Source = undefined, now = new Date()): string {
  const month = `## ${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  // The card's lines go in as they are, also its HTML comments. A closing `---`
  // does not: it separated the card from the next one in PLAN.md, and here it
  // could be taken for the line that the next month is placed after.
  //
  // Line endings are normalized as in PLAN.md. The places below are not found in
  // CRLF lines, and the month then got a second heading.
  const text = existing === null ? newArchive(projectName) : normalizeLineEndings(existing);
  const card = withNote(raw, from, isSwedish(text)).trimEnd().replace(/(?<=\n)---+$/, '').trimEnd();

  // First in this month.
  const heading = text.indexOf(`\n${month}\n`);
  if (heading !== -1) {
    const at = heading + month.length + 2;
    // Already there: the plan could not be written after an earlier attempt (index.ts, apply.ts).
    // Only with an Id, since two cards without one can be equal.
    const next = text.indexOf('\n## ', at);
    const after = `${text.slice(at, next === -1 ? undefined : next)}\n\n`.split(`\n${card}\n\n`)[1];
    // All of the card: the next one follows, or nothing. An older version can have more text.
    if (/^- \*\*Id:\*\* \S/m.test(card) && after !== undefined && /^\s*(#{3,4} |$)/.test(after)) return text;
    return `${text.slice(0, at)}\n${card}\n\n${text.slice(at).replace(/^\s+/, '')}`;
  }
  // A new month goes before the first month. Without one it goes after the
  // introduction, or last if no `---` ends it. The first `---` is not enough: in an
  // archive without that line it can be inside the text of a card.
  const block = `${month}\n\n${card}\n`;
  const firstMonth = /(^|\n)## \d{4}-\d{2}[ \t]*\n/.exec(text);
  if (firstMonth) {
    const at = firstMonth.index + firstMonth[1].length;
    return `${text.slice(0, at)}${block}\n${text.slice(at)}`;
  }
  const rule = text.indexOf('\n---\n');
  if (rule === -1) return `${text.trimEnd()}\n\n${block}`;
  const at = rule + 5;
  return `${text.slice(0, at)}\n${block}\n${text.slice(at).replace(/^\s+/, '')}`;
}

/**
 * The only way to write an archive. `path` is from `archivePath`, and `was` is what was read there,
 * or null when there was nothing.
 *
 * The file can change its name at any moment: when the user renames it, or when git switches to a
 * commit where it has the other name. Two files can then be left. Neither is removed here, since
 * the other one may be gone a moment later. The archive is read again instead, and unless it has
 * exactly this text the answer is 409. The card must not leave the plan before that.
 */
export function writeArchive(path: string, text: string, was: ReadVersion | null): void {
  replaceProjectFile(path, text, was);
  // As bytes: half of a surrogate pair is another character when it is read back.
  if (!readIfOrdinary(archivePath(path))?.equals(Buffer.from(text))) throw new ProjectFileError(message('file-changed'), 409);
}

export function appendCardToArchive(planPath: string, projectName: string, raw: string, from: Source = undefined): void {
  const path = archivePath(planPath);
  const was = readProjectVersion(path);
  writeArchive(path, addToArchive(was?.text ?? null, projectName, raw, from), was);
}
