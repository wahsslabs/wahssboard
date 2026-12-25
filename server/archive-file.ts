// The text of ARCHIVE.md when a card is added to it. Both ways into the archive use
// it: a card that somebody archives, and the cards that no longer fit in Done.
//
// Everything that is written here is in the user's own file. A new archive is in
// English. Archives from earlier versions are in Swedish and stay that way: the note
// after a title follows the language the file already has, so that one file never
// has both.
import { projectFileExists, readProjectFile, writeProjectFile } from './project-file.ts';
import { normalizeLineEndings } from './parser.ts';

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

/** The first lines of a new ARCHIVE.md. `format.md` shows the same text. */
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

export function appendCardToArchive(archivePath: string, projectName: string, raw: string, from: Source = undefined): void {
  const existing = projectFileExists(archivePath) ? readProjectFile(archivePath) : null;
  writeProjectFile(archivePath, addToArchive(existing, projectName, raw, from));
}
